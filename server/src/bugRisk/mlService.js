import { gzipSync } from 'zlib';
import { isSourcePath } from './features.js';

/**
 * The connection to the larger model in /ml. Nothing from here is thrown or quoted: a failure is a few fixed words for
 * the operator, and the built-in model ranks instead.
 */
const REQUEST_LIMIT = 45 * 1000;
const HEALTH_LIMIT = 2 * 1000;
/** The same as in ml/devmind_ml/service.py. A larger project is not sent at all. */
const MAX_FILES = 10_000;
const MAX_BODY = 64 * 1024 * 1024;
const MAX_COMPRESSED = 16 * 1024 * 1024;
const MAX_ANSWER = 16 * 1024 * 1024;
const VERSION = /^[\w.+-]{1,20}$/;
/** 503: it is ranking another project, or still loading. 504: it ended a ranking that took too long. */
const STATUSES = { 502: 'down', 503: 'busy', 504: 'timeout' };

/** `kind` says what happened: 'down', 'timeout', 'busy' and 'failed' can pass, 'unsuitable' cannot. */
const problem = (words, kind = 'failed') => ({ problem: words, kind });

const address = (base, route) => {
  const url = new URL(route, base.endsWith('/') ? base : `${base}/`);
  if (!/^https?:$/.test(url.protocol)) throw new Error('not a web address');
  return url;
};

/** The request, with authors as numbers: the model only needs to tell them apart. */
function requestBody({ now, files, commits }) {
  const authors = new Map();
  const numberOf = (author) => authors.get(author) ?? authors.set(author, authors.size).get(author);
  return JSON.stringify({
    now,
    files: files.map(({ path, text }) => ({ path, text })),
    commits: commits.map(({ time, author, subject, isFix, files: touched }) => ({
      time,
      author: numberOf(author),
      subject,
      isFix,
      files: touched.filter(isSourcePath),
      all: touched.length,
    })),
  });
}

async function readLimited(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    // Leaving the loop also ends the download.
    if (size > MAX_ANSWER) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The answer, if it orders exactly the files that were sent. */
function fitting(text, files) {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof answer?.version !== 'string' || !VERSION.test(answer.version) || !Array.isArray(answer.files)) return null;
  if (answer.files.length !== files.length) return null;
  const waiting = new Set(files.map((file) => file.path));
  const isRanked = (file) => Number.isFinite(file?.score) && waiting.delete(file.path);
  return answer.files.every(isRanked) ? { version: answer.version, files: answer.files.map(({ path, score }) => ({ path, score })) } : null;
}

/** `{ answer }` with the files in the order of the model, or `{ problem, kind }`. */
export async function askService(base, project, { limit = REQUEST_LIMIT } = {}) {
  const { files } = project;
  const tooLarge = problem('was not asked: the project is above its limits', 'unsuitable');
  if (files.length === 0 || files.length > MAX_FILES || files.reduce((sum, file) => sum + file.text.length, 0) > MAX_BODY) return tooLarge;
  if (limit <= 0) return problem('was not asked: reading the project left no time', 'unsuitable');

  let url;
  let body;
  try {
    url = address(base, 'rank');
  } catch {
    return problem('has no usable address in ML_SERVICE_URL', 'unsuitable');
  }
  try {
    const plain = Buffer.from(requestBody(project));
    if (plain.length > MAX_BODY) return tooLarge;
    body = gzipSync(plain);
    if (body.length > MAX_COMPRESSED) return tooLarge;
  } catch {
    return tooLarge;
  }

  const signal = AbortSignal.timeout(Math.min(limit, REQUEST_LIMIT));
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body,
      signal,
      // A redirect could lead the code of a project anywhere.
      redirect: 'manual',
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return problem(`answered with status ${response.status}`, STATUSES[response.status] ?? 'failed');
    }
    const text = await readLimited(response);
    if (text === null) return problem('sent an answer that is too large');
    const answer = fitting(text, files);
    return answer ? { answer } : problem('sent an answer that does not fit the request');
  } catch {
    return signal.aborted ? problem('did not answer in time', 'timeout') : problem('could not be reached', 'down');
  }
}

/** A cheap look, so that a project is not read again for a service that is still away. */
export async function isServiceUp(base) {
  try {
    const response = await fetch(address(base, 'health'), { signal: AbortSignal.timeout(HEALTH_LIMIT), redirect: 'manual' });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}
