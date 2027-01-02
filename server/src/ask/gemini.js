import { env } from '../config/env.js';
import { expectGemini, measureGemini } from '../monitoring/metrics.js';
import { logger } from '../utils/logger.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
/** Tried in this order when the chosen model is overloaded or gone. */
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const ANSWER_TIMEOUT = 25_000;

export class GeminiError extends Error {
  constructor(status, message, { retryAfter = 0, isDailyLimit = false } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.isDailyLimit = isDailyLimit;
  }
}

export const hasGemini = () => Boolean(env.GEMINI_API_KEY);

export async function callGemini(model, method, body, timeout) {
  let response;
  try {
    response = await fetch(`${BASE}/${model}:${method}`, {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    if (response.ok) return await response.json();
  } catch (error) {
    throw new GeminiError(error.name === 'TimeoutError' ? 504 : 502, error.name === 'TimeoutError' ? 'Gemini took too long to answer.' : 'Gemini could not be reached.');
  }
  const { error } = await response.json().catch(() => ({}));
  const details = error?.details ?? [];
  throw new GeminiError(response.status, error?.message ?? `Gemini answered with status ${response.status}.`, {
    retryAfter: Number.parseFloat(details.find((detail) => detail.retryDelay)?.retryDelay) || 0,
    isDailyLimit: details.some((detail) => detail.violations?.some(({ quotaId }) => /PerDay/i.test(quotaId))),
  });
}

/**
 * What the failures of all the models that were tried mean together. The limit of the day is only reached when it is
 * for every one of them. Otherwise the ones at their daily limit do not count: they name waits of many hours.
 */
function overall(failures) {
  if (failures.every((failure) => failure.isDailyLimit)) return failures.at(-1);
  const others = failures.filter((failure) => !failure.isDailyLimit);
  const limited = others.filter((failure) => failure.status === 429);
  if (!limited.length) return others.at(-1);
  const named = limited.map((failure) => failure.retryAfter).filter(Boolean);
  return new GeminiError(429, limited[0].message, { retryAfter: named.length ? Math.min(...named) : 0 });
}

/**
 * Asks for an answer in the shape of `schema`; moves on to the next model when one is busy. `models` replaces the usual
 * ones, `thinking` is how hard the model thinks first ('high'), `timeout` how long one model may take.
 */
export async function generateJson({ system, prompt, schema, maxTokens = 1500, models, thinking, timeout = ANSWER_TIMEOUT }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, maxOutputTokens: maxTokens, responseMimeType: 'application/json', responseJsonSchema: schema, ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}) },
  };
  const failures = [];
  for (const model of new Set(models ?? [env.GEMINI_MODEL, ...FALLBACK_MODELS])) {
    try {
      const result = await measureGemini('answer', model, () => callGemini(model, 'generateContent', body, timeout));
      const text = (result.candidates?.[0]?.content?.parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? '').join('');
      return { model, value: JSON.parse(text) };
    } catch (error) {
      const failure = error instanceof GeminiError ? error : new GeminiError(502, 'Gemini sent an answer that could not be read.');
      failures.push(failure);
      logger.warn(`[Ask] ${model}: ${failure.status} ${failure.message.split('\n')[0]}`);
      // A wrong key or a refused request will not get better with another model.
      if ([400, 401, 403].includes(failure.status)) break;
    }
  }
  throw overall(failures);
}

export const EMBEDDING_MODEL = 'gemini-embedding-2';
/** Enough to tell passages of one project apart, at a quarter of the full size. The model returns them normalised. */
export const DIMENSIONS = 768;

expectGemini('answer', env.GEMINI_MODEL);
expectGemini('embedding', EMBEDDING_MODEL);

/** One vector per text. This model takes the kind of text as a prefix; see passageText and questionText. */
export async function embed(texts, timeout = 30_000) {
  const body = { requests: texts.map((text) => ({ model: `models/${EMBEDDING_MODEL}`, content: { parts: [{ text }] }, outputDimensionality: DIMENSIONS })) };
  const { embeddings } = await measureGemini('embedding', EMBEDDING_MODEL, () => callGemini(EMBEDDING_MODEL, 'batchEmbedContents', body, timeout));
  if (embeddings?.length !== texts.length) throw new GeminiError(502, 'Gemini sent the wrong number of vectors.');
  return embeddings.map(({ values }) => Float32Array.from(values));
}

export const passageText = ({ file, name, text }) => `title: ${file}${name ? `, ${name}` : ''} | text: ${text}`.slice(0, 12_000);
export const questionText = (question) => `task: code retrieval | query: ${question}`;
