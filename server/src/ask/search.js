import { GeminiError } from './gemini.js';
import { KeywordIndex } from './keywordIndex.js';
import { meaningIndexOf } from './meaningIndex.js';

const keywordIndexes = new WeakMap();
/** How deep both lists are read, and how much being further down costs (reciprocal rank fusion). */
const DEPTH = 40;
const RANK_OFFSET = 10;
const MEANING_WEIGHT = 2;

const keywordIndexOf = (chunks) => {
  if (!keywordIndexes.has(chunks)) keywordIndexes.set(chunks, new KeywordIndex(chunks));
  return keywordIndexes.get(chunks);
};

/**
 * The passages that fit a question best. `byMeaning` also compares what question and code mean, which sends both to
 * Gemini; `patience` is how long to wait for a project that is read for the first time.
 */
export async function findPassages(chunks, question, limit = 8, { byMeaning = false, patience = 0 } = {}) {
  const keywords = keywordIndexOf(chunks);
  const byWord = keywords.search(question, DEPTH);
  const missing = keywords.unknownWords(question);
  const wordsOnly = (reading = null) => ({ passages: byWord.slice(0, limit).map(({ chunk }) => ({ ...chunk })), missing, usedMeaning: false, reading });
  if (!byMeaning) return wordsOnly();

  const index = meaningIndexOf(chunks);
  if (!index.isReady && !index.failure) {
    index.hurry(byWord.map(({ chunk }) => chunk));
    await Promise.race([index.building, new Promise((resolve) => setTimeout(resolve, patience))]);
  }
  const reading = index.isReady ? null : { done: index.done, total: chunks.length };
  if (!index.done) return wordsOnly(reading);

  let similar;
  try {
    similar = await index.search(question, DEPTH);
  } catch (error) {
    if (!(error instanceof GeminiError)) throw error;
    return wordsOnly(reading);
  }
  const scores = new Map();
  const add = (list, weight) => list.forEach(({ chunk }, rank) => scores.set(chunk, (scores.get(chunk) ?? 0) + weight / (RANK_OFFSET + rank)));
  add(byWord, 1);
  // While only a part has been read, its best match may still be a poor one, so it counts for less.
  add(similar, (MEANING_WEIGHT * index.done) / chunks.length);
  const passages = [...scores]
    .map(([chunk, score]) => ({ chunk, score: score * keywords.kindFactor(chunk, question) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ chunk }) => ({ ...chunk }));
  return { passages, missing, usedMeaning: true, reading };
}
