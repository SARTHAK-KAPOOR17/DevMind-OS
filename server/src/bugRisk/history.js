import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * Runs git without a shell. A clone made without file contents must never download them on the way. The clone is named
 * with --git-dir: Git then never takes a repository around an invalid one, and never has it as its working directory,
 * where Windows would look for git.exe first.
 */
export function runGit(gitDirectory, args, { input, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      // The mailmap is a file in the repository, which such a clone does not have.
      [`--git-dir=${gitDirectory}`, '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'log.showSignature=false', '-c', 'log.mailmap=false', ...args],
      { encoding, maxBuffer: 512 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
    // Git can end before it has read everything. Unhandled, that error would end the whole server.
    child.stdin?.on('error', reject);
    if (input !== undefined) child.stdin?.end(input);
  });
}

const CONVENTIONAL = /^(feat|fix|bugfix|hotfix|docs?|style|refactor|perf|tests?|build|ci|chore|revert|deps)(?:\(([^)]*)\))?!?\s*:\s*(.*)$/i;
const FIX_WORDS = /\b(?:fix(?:es|ed|ing)?|bug|bugs|bugfix(?:es)?|hotfix(?:es)?|crash(?:es|ed|ing)?|regressions?|defects?)\b/i;
/** A fix of these says nothing about a fault in how the program behaves. */
const NOT_A_BUG =
  /\b(?:typos?|spelling|grammar|docs?|documentation|readme|changelog|jsdoc|docstrings?|comments?|lint(?:er|ing)?|eslint|flake8|ruff|mypy|pyright|prettier|formatting|code style|tests?|testing|flaky|ci|workflows?|types|typings?|typecheck(?:ing)?|type[- ](?:hints?|annotations?|errors?|check(?:s|ing)?|definitions?|only)|dependenc(?:y|ies)|deps|devdeps|dependabot)\b/i;
const NOT_A_BUG_SCOPE = /^(?:docs?|readme|tests?|ci|lint|types?|typings?|deps|deps-dev|dev-deps|devdeps|dependencies|build|release|style|typo|examples?|benchmarks?)$/i;

export function isFixMessage(subject) {
  const conventional = CONVENTIONAL.exec(subject.trim());
  if (!conventional) return FIX_WORDS.test(subject) && !NOT_A_BUG.test(subject) && !/^revert\b/i.test(subject);
  const [, type, scope = '', description] = conventional;
  if (!/^(?:fix|bugfix|hotfix)$/i.test(type)) return false;
  return !NOT_A_BUG_SCOPE.test(scope.trim()) && !NOT_A_BUG.test(description);
}

const seconds = (moment) => `@${Math.floor(new Date(moment).getTime() / 1000)} +0000`;

/** The commits at which a shortened history was cut off. */
async function cutOffCommits(gitDirectory) {
  const file = path.resolve((await runGit(gitDirectory, ['rev-parse', '--git-path', 'shallow'])).trim());
  return new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
}

/**
 * Commits reachable from `ref`, newest first, with the names of the files they touched. Only names are read, so this
 * works on a clone without file contents. `time` is the commit time in milliseconds. A commit without parents, or at
 * the cut of a shortened history, lists every file of the project as changed, so it is left out.
 */
export async function readCommits(gitDirectory, { ref = 'HEAD', since, until } = {}) {
  const cutOff = await cutOffCommits(gitDirectory);
  // Nobody can know it beforehand, so no commit message can pass for the start of another commit.
  const start = randomUUID();
  const output = await runGit(gitDirectory, [
    'log',
    '--no-merges',
    '--no-renames',
    '--name-only',
    '-z',
    `--format=${start}%H%x00%P%x00%ct%x00%an%x00%s%x00`,
    ...(since === undefined ? [] : [`--since=${seconds(since)}`]),
    ...(until === undefined ? [] : [`--until=${seconds(until)}`]),
    '--end-of-options',
    ref,
    '--',
  ]);
  return output
    .split(start)
    .filter(Boolean)
    .map((block) => block.split('\0'))
    .filter(([hash, parents]) => parents && !cutOff.has(hash))
    .map(([hash, , time, author, subject, ...rest]) => {
      const files = rest.map((file) => file.replace(/^\n/, '')).filter(Boolean);
      return { hash, time: Number(time) * 1000, author, subject, isFix: isFixMessage(subject), files };
    });
}
