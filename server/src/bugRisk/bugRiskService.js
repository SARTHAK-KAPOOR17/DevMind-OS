import { createHash } from 'crypto';
import fs from 'fs';
import { projectDirectory } from '../services/activeProject.js';
import { logger } from '../utils/logger.js';
import { assessInWorker } from './assess.js';
import { DAY } from './features.js';
import { withHistory } from './liveHistory.js';
import { isServiceUp } from './mlService.js';

/** The built-in model. A ranking by the model service carries its own version. */
const VERSION = '0.1.1';
const CHECK_EVERY = 5 * 60 * 1000;
const MAX_RESULTS = 1000;

const results = new Map();

const EMPTY = { files: [], checkedAt: null, latestCommit: null, newCommits: null, checkFailed: false };

/**
 * Set when the service hung or was away. Until then no project waits for it, or every ranking would be held up in turn.
 * After that /health and one ranking try it, while the other projects still do without.
 */
let pause = null;
const isPaused = (now) => pause !== null && (pause.isTrying || now < pause.until);
const pauseFrom = (now) => ({ until: now + CHECK_EVERY, isTrying: false });

/**
 * Whether a result of the built-in model should give way to one of the model service. After an outage that is at the
 * next check. A service that keeps failing for this project is asked less and less often.
 */
const isDueAgain = async (ranked, url, now) => ranked.retryAt !== undefined && now >= ranked.retryAt && !isPaused(now) && isServiceUp(url);

async function rankAgain(entry, head, input, url, clock, options) {
  let service;
  let trial;
  // Decided when the thread starts: what happened while this project waited for its turn counts.
  const prepare = async () => {
    if (url && !isPaused(clock())) {
      trial = pause;
      if (trial) trial.isTrying = true;
      if (!trial || (await isServiceUp(url))) service = { url, limit: options.mlLimit };
      else pause = pauseFrom(clock());
    }
    // The token stays here: the worker only reads what is on this disk.
    return { ...input, now: clock(), service };
  };
  const onResult = ({ problem, version }) => {
    if (problem?.kind === 'down' || problem?.kind === 'timeout') pause = pauseFrom(clock());
    // It answered, so it is there.
    else if (version || (problem && problem.kind !== 'unsuitable')) pause = null;
  };
  let result;
  try {
    result = await assessInWorker(prepare, { ...options, onResult });
  } finally {
    if (trial) trial.isTrying = false;
  }
  const { problem, ...found } = result;
  if (problem) logger.warn(`[BugRisk] The model service ${problem.words}. The built-in model ranked instead.`);

  const before = entry.ranked?.failures ?? 0;
  const wasSkipped = url && !service;
  const failures = wasSkipped ? before : ['failed', 'timeout'].includes(problem?.kind) ? before + 1 : 0;
  const canRetry = wasSkipped || (problem && problem.kind !== 'unsuitable');
  const retryAt = canRetry ? clock() + CHECK_EVERY * (2 ** Math.max(0, failures - 1) - 1) : undefined;
  entry.ranked = { head, at: clock(), found, failures, retryAt };
  return found;
}

/** The folder of the scan, or null when its files are no longer on the server. */
function scannedFolder(project) {
  try {
    return projectDirectory(project);
  } catch {
    return null;
  }
}

async function check(entry, project, { token, ...options }) {
  const clock = options.now ?? Date.now;
  const { owner, name, fullName, scannedAt } = project.analysis;
  const root = scannedFolder(project);
  try {
    if (!root) {
      entry.answer = { ...EMPTY, state: 'needs_scan' };
      return;
    }
    const found = await withHistory(owner, name, { ...options, token, now: clock() }, async ({ directory, since, head }) => {
      const url = process.env.ML_SERVICE_URL;
      // The same commits and the same scan rank the same, except that the weight of a change fades from day to day.
      const { ranked } = entry;
      if (ranked?.head === head && clock() - ranked.at < DAY && !(await isDueAgain(ranked, url, clock()))) return ranked.found;
      return rankAgain(entry, head, { directory, since, root, scannedAt }, url, clock, options);
    });
    entry.answer = { ...EMPTY, ...(found.isShort ? { state: 'not_enough_history' } : found), checkedAt: new Date(clock()).toISOString() };
  } catch (error) {
    logger.warn(`[BugRisk] ${fullName} could not be checked: ${error.message}`);
    // The files can go while they are being read. Otherwise the last good result stays, marked as old.
    if (!fs.existsSync(root)) entry.answer = { ...EMPTY, state: 'needs_scan' };
    else if (entry.answer.checkedAt) entry.answer = { ...entry.answer, checkFailed: true };
    else entry.answer = { ...EMPTY, state: 'unavailable' };
  } finally {
    entry.checkedOn = clock();
    entry.isChecking = false;
  }
}

/** Forgets the results used longest ago. One that is being checked stays, or the next request would start over. */
function forgetOldest(limit) {
  for (const [key, entry] of results) {
    if (results.size <= limit) return;
    if (!entry.isChecking) results.delete(key);
  }
}

/**
 * Where a bug fix is likely next in the open project, from the history GitHub has now. Answers at once: looking at
 * GitHub happens behind it, and the next request sees what it found. `options` are for tests.
 */
export function bugRiskOf(project, token, options = {}) {
  const { analysis } = project;
  const about = { version: VERSION, fullName: analysis.fullName, scannedAt: analysis.scannedAt };
  if (!analysis.cloneUrl || analysis.overview?.isSample) return { ...about, state: 'sample', ...EMPTY, isChecking: false };

  // A result is only shown to someone with the same repository, the same scan of it and the same way into GitHub.
  const who = token ? createHash('sha256').update(token).digest('hex') : '';
  const key = [project.userId, analysis.owner, analysis.name, analysis.scannedAt, who].join(' ').toLowerCase();
  const entry = results.get(key) ?? { answer: { ...EMPTY, state: 'preparing' }, checkedOn: -DAY, isChecking: false };
  results.delete(key);
  results.set(key, entry);

  if (!entry.isChecking && (options.now ?? Date.now)() - entry.checkedOn >= CHECK_EVERY) {
    entry.isChecking = true;
    // Started after this answer has gone out, so that even the first quick steps do not hold it up.
    setImmediate(() => check(entry, project, { ...options, token }));
  }
  forgetOldest(options.maxResults ?? MAX_RESULTS);
  return { ...about, ...entry.answer, isChecking: entry.isChecking };
}
