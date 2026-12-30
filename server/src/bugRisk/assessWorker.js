import fs from 'fs';
import path from 'path';
import { parentPort, workerData } from 'worker_threads';
import { isSecretFile, listProjectFiles, readText } from '../twin/impact/sourceFiles.js';
import { isSourcePath } from './features.js';
import { readCommits, runGit } from './history.js';
import { askService } from './mlService.js';
import { describeProject, orderFiles } from './predict.js';

/**
 * Reading a large project takes seconds, so it happens in a thread of its own and the server keeps answering. It only
 * reads: the clone of the history, and the folder of the scan, from which nothing is run.
 */
const SHOWN = 8;
/** The thread is ended after two minutes. A request to the model service is over well before, or not started. */
const ASK_BEFORE = 100 * 1000;
const started = performance.now();

/**
 * The files as the project was last scanned. A link in a repository must not lead the reading somewhere else on this
 * server, so neither a file nor any folder above it may be one. Each folder is looked at once.
 */
function scannedFiles(root) {
  const real = fs.realpathSync(root);
  const folders = new Map([['.', true]]);
  const isLink = (relative) => fs.lstatSync(path.join(real, relative)).isSymbolicLink();
  const isPlain = (folder) => {
    if (!folders.has(folder)) folders.set(folder, isPlain(path.posix.dirname(folder)) && !isLink(folder));
    return folders.get(folder);
  };
  return listProjectFiles(real)
    .filter((file) => isSourcePath(file) && !isSecretFile(file) && isPlain(path.posix.dirname(file)) && !isLink(file))
    .map((file) => ({ path: file, text: readText(path.join(real, file)) }));
}

/** The commit the scanned folder is at, read from its files. Null when it was not downloaded with Git. */
function scannedCommit(root) {
  const read = (file) => {
    try {
      return fs.readFileSync(path.join(root, '.git', file), 'utf8').trim();
    } catch {
      return '';
    }
  };
  const head = read('HEAD');
  const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
  const found = ref && !ref.includes('..') ? read(ref) || new RegExp(`^([0-9a-f]+) ${ref.replaceAll('.', '\\.')}$`, 'm').exec(read('packed-refs'))?.[1] : head;
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(found) ? found : null;
}

/** Counting from the scanned commit also finds commits made before the scan and pushed after it. */
async function countNewer(directory, root, scannedAt) {
  const count = async (...range) => Number(await runGit(directory, ['rev-list', '--count', ...range]));
  const commit = scannedCommit(root);
  if (commit) {
    try {
      return await count(`${commit}..HEAD`);
    } catch {
      // The history does not reach back to it, or it was rewritten away.
    }
  }
  return count(`--since=${scannedAt}`, 'HEAD');
}

/** The order of the model service for the same files and commits, or why there is none. */
async function asked(service, described, files) {
  if (!service || !described.enoughHistory) return {};
  const ranked = new Set(described.files.map((file) => file.path));
  const sent = { now: described.moment, files: files.filter((file) => ranked.has(file.path)), commits: described.commits };
  const limit = Math.min(service.limit ?? Infinity, ASK_BEFORE - (performance.now() - started));
  return askService(service.url, sent, { limit });
}

async function assess({ directory, since, root, scannedAt, now, service }) {
  const [hash, seconds, message] = (await runGit(directory, ['log', '-1', '--format=%H%x00%ct%x00%s', 'HEAD'])).trim().split('\0');
  const files = scannedFiles(root);
  const described = describeProject({ files, commits: await readCommits(directory), since, now });
  const { answer, problem, kind } = await asked(service, described, files);
  const ranking = orderFiles(described, answer);
  return {
    ...(answer && { version: answer.version }),
    ...(problem && { problem: { words: problem, kind } }),
    state: ranking.enoughHistory ? 'ready' : 'not_enough_history',
    files: ranking.enoughHistory
      ? ranking.files.filter((file) => file.level !== 'low').slice(0, SHOWN).map(({ path: file, reasons }) => ({ path: file, reasons }))
      : [],
    latestCommit: { hash: hash.slice(0, 7), message: message.slice(0, 140), date: new Date(Number(seconds) * 1000).toISOString() },
    newCommits: await countNewer(directory, root, scannedAt),
  };
}

parentPort.postMessage(await assess(workerData));
