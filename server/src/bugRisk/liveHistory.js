import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';
import { isTooLarge } from './assess.js';
import { DAY } from './features.js';
import { gitEnvironment } from './gitEnvironment.js';
import { limiter } from './limiter.js';

/**
 * One clone per repository that holds its recent history and no file contents, kept up to date with GitHub. Git is
 * always told where the clone is with --git-dir: it then never looks for one elsewhere, such as around a damaged clone,
 * and never has a repository as its working directory.
 */
const GITHUB = 'https://github.com';
/** A little more than the model looks back, so that its two years are always complete. */
export const HISTORY_DAYS = 760;
const UNUSED_DAYS = 30;
const MAX_BYTES = 2 * 1024 ** 3;
/** Every fetch adds a pack, and reading gets slower with each one. */
const MAX_PACKS = 50;
const CLONE_LIMIT = 4 * 60 * 1000;
const COMMAND_LIMIT = 60 * 1000;
const NOTHING_NEW_ENOUGH = /no commits selected for shallow requests|error processing shallow info/i;
const NAME = /^[\w.-]+$/;

const queues = new Map();
const repacking = new Map();
/** All Git work of this feature, so that many people at once do not start a process each. */
const gitPlace = limiter(6);
const downloadPlace = limiter(2);
let sweptAt = 0;
let sweeping = null;

const isName = (part) => typeof part === 'string' && NAME.test(part) && !/^\.+$/.test(part);

/** Runs one job at a time for each key, in the order they were asked for. */
export function inTurn(key, job) {
  const run = (queues.get(key) ?? Promise.resolve()).then(job);
  const done = run.catch(() => {}).finally(() => queues.get(key) === done && queues.delete(key));
  queues.set(key, done);
  return run;
}

/** Ends Git together with the helpers it started for the connection. */
function stopTree(child) {
  if (process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

const git = (args, { base = GITHUB, token, limit = COMMAND_LIMIT } = {}) => gitPlace(async () => run(args, await gitEnvironment(base, token), limit));

export function run(args, env, limit, binary = 'git') {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'core.askPass=', ...args], {
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', (text) => (output += text));
    child.stderr.setEncoding('utf8').on('data', (text) => (errors = (errors + text).slice(-4000)));
    let isLate = false;
    let timer = setTimeout(() => {
      isLate = true;
      stopTree(child);
      // Normally the end of the process is waited for, so that its files are free again.
      timer = setTimeout(() => reject(new Error('git did not stop')), 5000);
    }, limit);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`git could not be started: ${error.code}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (isLate) return reject(new Error(`git took longer than ${limit / 1000} seconds`));
      if (code === 0) return resolve(output.trim());
      const fatal = errors.split('\n').filter((line) => /^(?:fatal|error):/.test(line));
      reject(new Error((fatal.join(' ') || `git ended with code ${code}`).slice(0, 300)));
    });
  });
}

/**
 * The branch and commit GitHub has now. Without a token first: most repositories are public, and a token is only shown
 * where it is needed. Asking is also what proves that this person may read the repository.
 */
async function lookUp(url, base, token) {
  const ask = (withToken) => git(['ls-remote', '--symref', url, 'HEAD'], { base, token: withToken });
  let used;
  let answer;
  try {
    answer = await ask();
  } catch (error) {
    if (!token) throw error;
    used = token;
    answer = await ask(token);
  }
  return { branch: /^ref: (\S+)\tHEAD$/m.exec(answer)?.[1], head: /^([0-9a-f]{40,64})\tHEAD$/m.exec(answer)?.[1], token: used };
}

const read = (directory, ...args) => git([`--git-dir=${directory}`, ...args]);

/** The commit the clone is at, or null when it is missing, broken or follows something else. */
async function localHead(directory, url, branch) {
  if (!fs.existsSync(directory)) return null;
  try {
    const [from, follows, head] = await Promise.all([
      read(directory, 'config', '--get', 'remote.origin.url'),
      read(directory, 'symbolic-ref', 'HEAD'),
      read(directory, 'rev-parse', '--verify', 'HEAD^{commit}'),
    ]);
    return from === url && follows === branch ? head : null;
  } catch {
    return null;
  }
}

const remove = (directory) => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

/** Under a temporary name until it is complete, so a broken download never counts as a history. */
async function download(directory, url, since, { cloneLimit = CLONE_LIMIT, ...options }) {
  const temporary = `${directory}.tmp-${randomUUID()}`;
  try {
    await downloadPlace(() =>
      git(['clone', '--bare', '--single-branch', '--no-tags', '--filter=blob:none', `--shallow-since=${since}`, '--', url, temporary], { ...options, limit: cloneLimit })
    );
    return temporary;
  } catch (error) {
    await remove(temporary);
    throw error;
  }
}

async function swapIn(temporary, directory) {
  try {
    await remove(directory);
    await fs.promises.rename(temporary, directory);
  } finally {
    await remove(temporary);
  }
}

const clone = async (directory, url, since, options) => swapIn(await download(directory, url, since, options), directory);

const fetchNew = (directory, branch, since, options) =>
  downloadPlace(() =>
    git([`--git-dir=${directory}`, 'fetch', '--filter=blob:none', '--no-tags', `--shallow-since=${since}`, 'origin', `+${branch}:${branch}`], options)
  );

/** Where the known history starts: the cut of a shortened history, otherwise the first commit. */
async function knownSince(directory, cut) {
  if (fs.existsSync(path.join(directory, 'shallow'))) return cut;
  const firsts = await read(directory, 'log', '--max-parents=0', '--format=%ct', 'HEAD');
  return Math.min(...firsts.split('\n').map((seconds) => Number(seconds) * 1000));
}

const inUse = (directory) => queues.has(directory) || repacking.has(directory);

async function sizeOf(directory) {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => []);
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) return sizeOf(file);
      return (await fs.promises.stat(file).catch(() => null))?.size ?? 0;
    })
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

const lastUse = async (directory) => (await fs.promises.stat(directory).catch(() => null))?.mtimeMs;

/** In its turn, and only if nobody has used it since it was chosen. */
const removeHistory = (directory, used) => inTurn(directory, async () => (await lastUse(directory)) === used && remove(directory)).catch(() => {});

/**
 * Removes histories nobody asked about for a month and what interrupted downloads left behind, then those unused the
 * longest until all together fit in the space allowed. One that is in use stays.
 */
export async function removeUnused(folder, now = Date.now(), maxBytes = MAX_BYTES) {
  const names = await fs.promises.readdir(folder).catch(() => []);
  const kept = [];
  for (const name of names) {
    const [, key, temporary] = /^(.+\.git)(\.tmp-.+)?$/.exec(name) ?? [];
    if (!key) continue;
    const directory = path.join(folder, name);
    const used = (await lastUse(directory)) ?? now;
    const isBusy = inUse(path.join(folder, key));
    if (!isBusy && now - used > (temporary ? DAY / 24 : UNUSED_DAYS * DAY)) await removeHistory(directory, used);
    else if (!temporary) kept.push({ directory, used, size: await sizeOf(directory) });
  }
  let total = kept.reduce((sum, history) => sum + history.size, 0);
  for (const { directory, used, size } of kept.sort((a, b) => a.used - b.used)) {
    if (total <= maxBytes) break;
    if (inUse(directory)) continue;
    await removeHistory(directory, used);
    total -= size;
  }
}

function tidy(folder, now, maxBytes) {
  sweeping ??= removeUnused(folder, now, maxBytes)
    .catch(() => {})
    .finally(() => (sweeping = null));
}

/** Clones a history with many packs again, next to the old one, which stays readable until the new one is complete. */
async function repack(directory, url, since, options) {
  if (repacking.has(directory)) return;
  const packs = await fs.promises.readdir(path.join(directory, 'objects', 'pack')).catch(() => []);
  if (packs.filter((name) => name.endsWith('.pack')).length <= (options.maxPacks ?? MAX_PACKS)) return;
  const job = download(directory, url, since, options)
    .then((temporary) => inTurn(directory, () => swapIn(temporary, directory)))
    .catch((error) => logger.warn(`[BugRisk] A history could not be packed again: ${error.message}`))
    .finally(() => repacking.delete(directory));
  repacking.set(directory, job);
}

/** Lets tests wait for what happens in the background. */
export const settleBackground = () => Promise.all([...repacking.values(), sweeping]);

/**
 * Brings the clone of a repository up to date and lets `visit` read it before anything else touches it. Answers
 * { isShort: true } when GitHub has nothing recent enough. Throws when GitHub or the repository cannot be read.
 */
export async function withHistory(owner, name, settings, visit) {
  const { token, base = GITHUB, folder = path.resolve(process.cwd(), 'scratch', 'histories'), now = Date.now(), cloneLimit, maxPacks, maxBytes } = settings;
  if (!isName(owner) || !isName(name)) throw new Error('That is not a repository on GitHub.');
  // GitHub does not tell upper from lower case, and neither does the Windows disk.
  const [who, what] = [owner.toLowerCase(), name.toLowerCase()];
  const url = `${base}/${who}/${what}.git`;
  const directory = path.resolve(folder, `${who}_${what}.git`);
  if (now - sweptAt > DAY) {
    sweptAt = now;
    tidy(path.resolve(folder), now, maxBytes);
  }
  return inTurn(directory, async () => {
    const remote = await lookUp(url, base, token);
    if (!remote.head || !remote.branch) return { isShort: true };
    const options = { base, token: remote.token, cloneLimit, maxPacks };
    const cut = now - HISTORY_DAYS * DAY;
    const since = new Date(cut).toISOString();
    await fs.promises.mkdir(path.dirname(directory), { recursive: true });

    let hasDownloaded = false;
    const update = async (from) => {
      hasDownloaded = from !== remote.head;
      if (from === null) return clone(directory, url, since, options);
      if (from === remote.head) return;
      try {
        await fetchNew(directory, remote.branch, since, options);
      } catch (error) {
        if (NOTHING_NEW_ENOUGH.test(error.message)) throw error;
        await clone(directory, url, since, options);
      }
    };
    const open = async () => visit({ directory, head: remote.head, since: await knownSince(directory, cut) });

    try {
      const local = await localHead(directory, url, remote.branch);
      await update(local);
      let result;
      try {
        result = await open();
      } catch (error) {
        if (local === null || isTooLarge(error)) throw error;
        // Damage that the first look did not show.
        await clone(directory, url, since, options);
        result = await open();
      }
      const time = new Date(now);
      await fs.promises.utimes(directory, time, time);
      await repack(directory, url, since, options);
      if (hasDownloaded) tidy(path.resolve(folder), now, maxBytes);
      return result;
    } catch (error) {
      if (!NOTHING_NEW_ENOUGH.test(error.message)) throw error;
      await remove(directory);
      return { isShort: true };
    }
  });
}
