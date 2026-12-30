import { createHash } from 'crypto';
import { prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { EMBEDDING_MODEL, GeminiError, embed, passageText, questionText } from './gemini.js';

const BATCH = 40;
const ATTEMPTS = 8;
const LONGEST_WAIT = 65_000;
/** After the first "too many requests": two batches a minute, which leaves room in the free 100 for people's questions. */
const SLOW_PAUSE = 30_000;
/** After a failure, such as a used up daily limit, building goes on with the first question after this time. */
const TRY_AGAIN_AFTER = 15 * 60 * 1000;
/** Vectors nobody asked for in this time are thrown away. */
const KEEP_FOR = 90 * 24 * 60 * 60 * 1000;

const IS_LOGIC = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|scala|c|cc|cpp|h|hpp|vue|svelte|prisma|sql)$/i;

const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
const indexes = new WeakMap();

/**
 * Finds passages by what they mean. A vector is stored under the hash of its text, so a new scan only pays for the
 * passages that changed. Building goes on in the background, and what is there can be searched already.
 */
export class MeaningIndex {
  constructor(chunks) {
    this.chunks = chunks;
    this.vectors = new Array(chunks.length).fill(null);
    this.done = 0;
    this.isReady = false;
    this.failure = null;
    this.failedAt = 0;
    this.isSlow = false;
    this.queue = new Map();
  }

  start() {
    this.failure = null;
    this.building = this.build().catch((error) => {
      this.failure = error;
      this.failedAt = Date.now();
      logger.warn(`[Ask] ${this.chunks.length - this.done} passages are not read by meaning yet: ${error.message.split('\n')[0]}`);
    });
  }

  async build() {
    if (!this.places) {
      this.places = new Map();
      this.hashes = this.chunks.map((chunk, id) => {
        const text = passageText(chunk);
        const hash = createHash('sha256').update(text).digest('hex');
        if (!this.places.has(hash)) this.places.set(hash, { text, ids: [] });
        this.places.get(hash).ids.push(id);
        return hash;
      });
      const stored = await load([...this.places.keys()]);
      for (const [hash, vector] of stored) this.put(hash, vector);
      // Code explains a project better than its tests and texts do, so it goes first.
      const urgency = ({ kind, file }) => (kind === 'test' ? 3 : kind === 'document' ? 2 : IS_LOGIC.test(file) ? 0 : 1);
      const missing = this.chunks.map((chunk, id) => [urgency(chunk), this.hashes[id]]).filter(([, hash]) => !stored.has(hash));
      this.queue = new Map(missing.sort(([a], [b]) => a - b).map(([, hash]) => [hash, true]));
    }
    while (this.queue.size) {
      const batch = [...this.queue.keys()].slice(0, BATCH);
      const vectors = await this.patiently(() => embed(batch.map((hash) => this.places.get(hash).text)));
      batch.forEach((hash, index) => {
        this.put(hash, vectors[index]);
        this.queue.delete(hash);
      });
      await save(batch.map((hash, index) => [hash, vectors[index]]));
      if (this.isSlow && this.queue.size) await wait(SLOW_PAUSE);
    }
    this.isReady = true;
  }

  put(hash, vector) {
    for (const id of this.places.get(hash).ids) this.vectors[id] = vector;
    this.done += this.places.get(hash).ids.length;
  }

  /** Reads these passages next: a question is being asked for which they look promising. */
  hurry(chunks) {
    if (!this.queue.size) return;
    const wanted = new Set(chunks);
    const first = this.hashes.filter((hash, id) => wanted.has(this.chunks[id]) && this.queue.has(hash));
    this.queue = new Map([...first, ...this.queue.keys()].map((hash) => [hash, true]));
  }

  async search(question, limit) {
    const wanted = await vectorOfQuestion(question);
    const found = [];
    this.vectors.forEach((vector, id) => vector && found.push({ chunk: this.chunks[id], similarity: dot(wanted, vector) }));
    return found.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
  }

  /** The free tier allows only so much a minute, so a refusal means waiting, not giving up. */
  async patiently(run) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const isTemporary = error instanceof GeminiError && [429, 500, 502, 503, 504].includes(error.status) && !error.isDailyLimit;
        if (!isTemporary || attempt === ATTEMPTS) throw error;
        if (error.status === 429) this.isSlow = true;
        await wait(error.retryAfter ? Math.min(LONGEST_WAIT, error.retryAfter * 1000 + 500) : Math.min(LONGEST_WAIT, 1_000 * 2 ** attempt));
      }
    }
  }
}

/** Questions that were asked before, such as the examples on the page, are answered without another call. */
const questions = new Map();
const MAX_QUESTIONS = 500;

async function vectorOfQuestion(question) {
  const text = questionText(question);
  if (!questions.has(text)) {
    const [vector] = await embed([text], 8_000);
    questions.set(text, vector);
    if (questions.size > MAX_QUESTIONS) questions.delete(questions.keys().next().value);
  }
  return questions.get(text);
}

/** The index of these passages. The first call starts building it. */
export function meaningIndexOf(chunks) {
  let index = indexes.get(chunks);
  if (!index) {
    index = new MeaningIndex(chunks);
    indexes.set(chunks, index);
    index.start();
  } else if (index.failure && Date.now() - index.failedAt > TRY_AGAIN_AFTER) index.start();
  return index;
}

const dot = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};

// Without a database the index still works, it just has to be built again after a restart.
async function load(hashes) {
  const found = new Map();
  try {
    for (let start = 0; start < hashes.length; start += 5_000) {
      const rows = await prisma.codeEmbedding.findMany({ where: { model: EMBEDDING_MODEL, hash: { in: hashes.slice(start, start + 5_000) } } });
      for (const { hash, vector } of rows) found.set(hash, new Float32Array(new Uint8Array(vector).buffer));
    }
    if (found.size) await prisma.codeEmbedding.updateMany({ where: { model: EMBEDDING_MODEL, hash: { in: [...found.keys()].slice(0, 30_000) } }, data: { usedAt: new Date() } });
    await prisma.codeEmbedding.deleteMany({ where: { usedAt: { lt: new Date(Date.now() - KEEP_FOR) } } });
  } catch (error) {
    logger.warn(`[Ask] Stored vectors are not available: ${error.message.split('\n').at(-1)}`);
  }
  return found;
}

async function save(entries) {
  try {
    await prisma.codeEmbedding.createMany({
      data: entries.map(([hash, vector]) => ({ hash, model: EMBEDDING_MODEL, vector: Buffer.from(vector.buffer) })),
      skipDuplicates: true,
    });
  } catch (error) {
    logger.warn(`[Ask] Vectors could not be stored: ${error.message.split('\n').at(-1)}`);
  }
}
