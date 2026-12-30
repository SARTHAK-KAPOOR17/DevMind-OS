/** What the live bug-risk tests share: repositories on this disk that stand in for GitHub. */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

/** No database, no real key and no GitHub. */
Object.assign(process.env, { NODE_ENV: 'test', GEMINI_API_KEY: 'test-key', DATABASE_URL: '', JWT_SECRET: 'test-secret' });
const { logger } = await import('../utils/logger.js');
const { scanFolder } = await import('../services/scanFolder.js');

export const logged = [];
for (const level of ['info', 'warn', 'error']) logger[level] = (message) => logged.push(String(message));

let passed = 0;
const failed = [];
export const test = async (name, run) => {
  try {
    await run();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
};

export const DAY = 24 * 60 * 60 * 1000;
export const NOW = Date.now();
export const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bugrisk-live-'));
// The server keeps the files of a scan below the current folder.
process.chdir(temporary);
export const hub = path.join(temporary, 'hub');
export const folder = path.join(temporary, 'histories');
export const base = pathToFileURL(hub).href;
export const git = (cwd, args, input) => execFileSync('git', ['-C', cwd, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

export const names = Array.from({ length: 24 }, (_, index) => `src/file${index}.js`);
export const source = (lines) => Array.from({ length: lines }, (_, index) => `const value${index} = ${index};`).join('\n');

/** Adds commits, each made so many days ago, to the branch of a repository on the hub. */
export function commit(repository, commits, { branch = 'main', from } = {}) {
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const exists = from ?? git(repository, ['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`]);
  const stream = commits.map(({ age, message = 'Work', files }, index) => {
    const who = `Ada <a@example.com> ${Math.floor((NOW - age * DAY) / 1000)} +0000`;
    const changes = Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`);
    return [`commit refs/heads/${branch}\n`, `author ${who}\ncommitter ${who}\n`, data(message), index === 0 && exists ? `from ${exists}\n` : '', ...changes, '\n'].join('');
  });
  git(repository, ['fast-import', '--quiet', '--force'], stream.join(''));
}

export function publish(name, commits = []) {
  const repository = path.join(hub, 'me', `${name}.git`);
  fs.mkdirSync(repository, { recursive: true });
  git(repository, ['init', '--bare', '-q', '-b', 'main']);
  git(repository, ['config', 'uploadpack.allowFilter', 'true']);
  if (commits.length) commit(repository, commits);
  return repository;
}

/** Old history, then enough recent work for a ranking. */
export const usual = () => [
  { age: 1200, files: Object.fromEntries(names.map((name, index) => [name, source(5 + index)])) },
  { age: 900, files: { [names[0]]: source(6) } },
  ...Array.from({ length: 50 }, (_, index) => ({ age: 500 - index * 8, message: index % 6 === 0 ? 'fix: wrong total' : 'Work', files: { [names[index % 9]]: source(index + 7) } })),
];

export function writeFiles(root, files) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

/** A scanned project of one account, whose folder leads to `files`. */
export function project(name, files, more = {}) {
  const link = scanFolder('tester', 'me', name);
  if (!fs.lstatSync(link, { throwIfNoEntry: false })) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(files, link, 'junction');
  }
  return {
    userId: 'tester',
    analysis: { owner: 'me', name, fullName: `me/${name}`, cloneUrl: `https://github.com/me/${name}.git`, scannedAt: new Date(NOW - 130 * DAY).toISOString(), ...more },
  };
}

/** Asks until the check behind the answer has ended. */
export async function settled(bugRiskOf, asked, token, options) {
  for (let tries = 0; tries < 1200; tries++) {
    const answer = bugRiskOf(asked, token, options);
    if (!answer.isChecking) return answer;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('The check did not end');
}

export async function finish() {
  process.chdir(os.tmpdir());
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log(`\n${passed} passed, ${failed.length} failed`);
  process.exit(failed.length ? 1 : 0);
}
