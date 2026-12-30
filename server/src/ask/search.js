import { KeywordIndex } from './keywordIndex.js';

const indexes = new WeakMap();

/** The passages that fit a question best, and the words of the question that the project does not contain. */
export async function findPassages(chunks, question, limit = 8) {
  if (!indexes.has(chunks)) indexes.set(chunks, new KeywordIndex(chunks));
  const index = indexes.get(chunks);
  const passages = index.search(question, limit).map(({ chunk, score, coverage }) => ({ ...chunk, score, coverage }));
  return { passages, missing: index.unknownWords(question) };
}
