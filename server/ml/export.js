import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { gzipSync } from 'zlib';
import { DAY, LOOK_BACK_DAYS, isSourcePath } from '../src/bugRisk/features.js';
import { readCommits, runGit } from '../src/bugRisk/history.js';
import { gitDirectoryOf, readTree, snapshotTimes, takeSnapshot } from './dataset.js';

/**
 * Writes one project for the Python training in /ml: its commits, what it looked like at each snapshot with the labels,
 * and the texts of the files. The rules for source files, fixes and labels stay in one place that way.
 *
 *   node ml/export.js <folder with the clones> <folder to write to> <owner/name>
 */
const [clones, target, project] = process.argv.slice(2);
if (!clones || !target || !project) throw new Error('Give the folder with the clones, the folder to write to and the project.');

const gitDirectory = gitDirectoryOf(clones, project);
const commits = await readCommits(gitDirectory);
const newest = Number(await runGit(gitDirectory, ['log', '-1', '--format=%ct', 'HEAD'])) * 1000;
const placeOf = new Map(commits.map((commit, index) => [commit.hash, index]));
const texts = new Map();
const snapshots = [];

for (const time of snapshotTimes(newest)) {
  const snapshot = await takeSnapshot(gitDirectory, commits, time);
  if (!snapshot) continue;
  const known = (await runGit(gitDirectory, ['rev-list', '--no-merges', snapshot.commit])).split('\n');
  const past = known.map((hash) => placeOf.get(hash)).filter((index) => index !== undefined && commits[index].time <= time && commits[index].time > time - LOOK_BACK_DAYS * DAY);
  const contents = new Map((await readTree(gitDirectory, snapshot.commit)).map((file) => [file.path, file.text]));
  const files = snapshot.files.map((file) => {
    const text = contents.get(file.path);
    const sha = createHash('sha1').update(text).digest('hex');
    texts.set(sha, text);
    return { ...file, text: sha };
  });
  snapshots.push({ time, commit: snapshot.commit, past: past.sort((a, b) => a - b), files });
}

const authors = new Map();
const numberOf = (author) => authors.get(author) ?? authors.set(author, authors.size).get(author);
const name = project.replace('/', '_');
const lines = (items) => gzipSync(items.map((item) => JSON.stringify(item)).join('\n'));
fs.mkdirSync(target, { recursive: true });
// People are only told apart, their names are not kept.
fs.writeFileSync(
  path.join(target, `${name}.commits.gz`),
  lines(commits.map(({ hash, time, author, subject, isFix, files }) => ({ hash, time, author: numberOf(author), subject, isFix, files: files.filter(isSourcePath), all: files.length })))
);
fs.writeFileSync(path.join(target, `${name}.texts.gz`), lines([...texts].map(([sha, text]) => ({ sha, text }))));
fs.writeFileSync(path.join(target, `${name}.snapshots.gz`), lines(snapshots));
console.log(`${project}: ${commits.length} commits, ${snapshots.length} snapshots, ${snapshots.reduce((sum, item) => sum + item.files.length, 0)} files, ${texts.size} texts`);
