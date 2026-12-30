import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { DAY, FEATURES, LOOK_BACK_DAYS, MEASURED, describeFiles, isSourcePath } from '../src/bugRisk/features.js';
import { readCommits, runGit } from '../src/bugRisk/history.js';

export const HORIZON_DAYS = 180;
export const MAX_SNAPSHOTS = 8;
const MAX_FILES_PER_LABEL_COMMIT = 20;
const ENOUGH = { files: 20, positives: 5, commits: 30 };

/** Times in the past to look from, each with a full horizon of known future behind it. */
export const snapshotTimes = (newest) => Array.from({ length: MAX_SNAPSHOTS }, (_, index) => newest - (index + 1) * HORIZON_DAYS * DAY);

/** The source files and their text as they were in one commit. Contents the clone does not have are skipped. */
export async function readTree(gitDirectory, commit) {
  const listing = await runGit(gitDirectory, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const entries = listing
    .split('\0')
    .map((line) => /^100\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line))
    .filter((match) => match && isSourcePath(match[2]))
    .map(([, sha, file]) => ({ sha, path: file }));
  if (entries.length === 0) return [];
  const output = await runGit(gitDirectory, ['cat-file', '--batch'], { input: entries.map(({ sha }) => `${sha}\n`).join(''), encoding: 'buffer' });
  const files = [];
  let at = 0;
  for (const entry of entries) {
    const end = output.indexOf('\n', at);
    const [, type, size] = output.toString('utf8', at, end).split(' ');
    at = end + 1;
    if (type !== 'blob') continue;
    files.push({ path: entry.path, text: output.toString('utf8', at, at + Number(size)) });
    at += Number(size) + 1;
  }
  return files;
}

/** Files that a bug fix touched after `time`, up to the horizon. */
export function fixedAfter(commits, time, known) {
  const files = new Set();
  for (const commit of commits) {
    if (!commit.isFix || known.has(commit.hash) || commit.time <= time || commit.time > time + HORIZON_DAYS * DAY) continue;
    const touched = commit.files.filter(isSourcePath);
    if (touched.length <= MAX_FILES_PER_LABEL_COMMIT) touched.forEach((file) => files.add(file));
  }
  return files;
}

/** One project as it looked at one time. Nothing after `time` can reach the features. */
export async function takeSnapshot(gitDirectory, commits, time) {
  const commit = (await runGit(gitDirectory, ['rev-list', '-1', '--first-parent', `--before=@${Math.floor(time / 1000)} +0000`, 'HEAD'])).trim();
  if (!commit) return null;
  const known = new Set((await runGit(gitDirectory, ['rev-list', commit])).split('\n'));
  const past = commits.filter((item) => known.has(item.hash) && item.time <= time);
  if (past.filter((item) => item.time > time - LOOK_BACK_DAYS * DAY).length < ENOUGH.commits) return null;
  const described = describeFiles({ files: await readTree(gitDirectory, commit), commits: past, now: time });
  const fixed = fixedAfter(commits, time, known);
  const files = described.map((file) => ({
    path: file.path,
    ranks: FEATURES.map((name) => file.ranks[name]),
    raw: MEASURED.map((name) => file.raw[name]),
    label: fixed.has(file.path) ? 1 : 0,
  }));
  if (files.length < ENOUGH.files || files.reduce((sum, file) => sum + file.label, 0) < ENOUGH.positives) return null;
  return { time, commit, files };
}

export const gitDirectoryOf = (folder, project) => path.join(folder, `${project.replace('/', '_')}.git`);

/** Changes whenever the code that makes the data does, so an old cache is never used by mistake. */
const codeVersion = () => {
  const hash = createHash('sha1');
  for (const file of ['../src/bugRisk/history.js', '../src/bugRisk/features.js', '../src/twin/impact/sourceFiles.js', './dataset.js']) {
    hash.update(fs.readFileSync(new URL(file, import.meta.url)));
  }
  return hash.digest('hex');
};

export async function buildProject(folder, project) {
  const gitDirectory = gitDirectoryOf(folder, project);
  if (!fs.existsSync(gitDirectory)) throw new Error(`${gitDirectory} is missing`);
  const head = (await runGit(gitDirectory, ['rev-parse', 'HEAD'])).trim();
  const version = `${codeVersion()} ${head}`;
  const cache = path.join(folder, 'bugrisk-cache', `${project.replace('/', '_')}.json`);
  if (fs.existsSync(cache)) {
    const stored = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (stored.version === version) return stored;
  }
  const commits = await readCommits(gitDirectory);
  const newest = Number(await runGit(gitDirectory, ['log', '-1', '--format=%ct', 'HEAD'])) * 1000;
  const snapshots = [];
  for (const time of snapshotTimes(newest)) {
    const snapshot = await takeSnapshot(gitDirectory, commits, time);
    if (snapshot) snapshots.push(snapshot);
  }
  const built = { version, project, head, snapshots };
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(built));
  return built;
}
