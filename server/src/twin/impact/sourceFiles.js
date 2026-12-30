import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

export const TS_EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
export const PYTHON_EXTENSIONS = /\.py$/i;
export const PRISMA_EXTENSIONS = /\.prisma$/i;
/** Languages that contain logic but that this engine has no dependency extractor for. */
export const UNSUPPORTED_EXTENSIONS = /\.(?:go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|scala|vue|svelte|sql)$/i;

const IGNORED_DIRECTORIES =
  /(^|\/)(node_modules|\.git|dist|build|\.next|coverage|venv|\.venv|__pycache__|target|vendor|\.turbo|\.output|scratch|scratch_repos)(\/|$)/i;
const GENERATED_FILES = /\.(?:min|bundle|chunk)\.[cm]?js$/i;
const MAX_FILE_SIZE = 1024 * 1024;
export const MAX_PATH_LENGTH = 4096;

export function toPosix(value) {
  return value.replace(/\\/g, '/');
}

export function git(root, args) {
  return gitBuffer(root, args)?.toString('utf-8') ?? null;
}

/**
 * Git obeys the config of the repository it finds, which can name commands to run. So it is only started on a folder
 * with a `.git`: a downloaded folder without one could itself be laid out as a repository.
 */
const hasGitFolder = (root) => fs.existsSync(path.join(root, '.git'));

export function gitBuffer(root, args) {
  if (!hasGitFolder(root)) return null;
  try {
    // -C, so that the repository is never the working directory: Windows would look there for git.exe first.
    return execFileSync('git', ['-C', root, '-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args], {
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

/** The repository root when `dir` belongs to a git checkout, otherwise `dir` itself. */
export function repositoryRoot(dir) {
  const top = git(dir, ['rev-parse', '--show-toplevel'])?.trim();
  return top ? path.resolve(top) : path.resolve(dir);
}

/** True when `root` is itself the top of a git checkout (and not just nested inside another one). */
export function isGitRoot(root) {
  const top = git(root, ['rev-parse', '--show-toplevel'])?.trim();
  return Boolean(top) && fs.realpathSync(top).toLowerCase() === fs.realpathSync(root).toLowerCase();
}

/**
 * Repository-relative paths of files that belong to the project. Git is asked first so .gitignore is honoured
 * (build output and cloned repositories must not become part of the graph); a directory walk is the fallback.
 */
export function listProjectFiles(root) {
  const usable = (relative) => {
    if (!relative || IGNORED_DIRECTORIES.test(relative) || GENERATED_FILES.test(relative)) return false;
    try {
      const stat = plainFileStat(root, relative);
      return Boolean(stat) && stat.size <= MAX_FILE_SIZE;
    } catch {
      return false;
    }
  };

  if (isGitRoot(root)) {
    const output = git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    const files = Array.from(new Set((output || '').split('\0'))).filter(usable);
    if (files.length > 0) return files.sort();
  }
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.test(relative)) walk(relative);
      } else if (usable(relative)) files.push(relative);
    }
  };
  walk('');
  return files.sort();
}

/**
 * The stats of a plain file of the project, or null. A downloaded repository may hold links to files of the server, so
 * neither the file nor a folder above it inside `root` may be one.
 */
export function plainFileStat(root, relative) {
  let current = path.resolve(root);
  let stat = null;
  for (const part of toPosix(relative).split('/')) {
    current = path.join(current, part);
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
  }
  return stat?.isFile() ? stat : null;
}

/** Git's own folder is not part of a project. Windows and macOS read more spellings as that name. */
export function isGitFolder(segment) {
  const name = segment.replace(/[\u200b-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '');
  // Not a pattern: one that trims the end takes quadratic time on a long name.
  let end = name.length;
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--;
  return /^(?:\.git|git~\d+)$/i.test(name.slice(0, end));
}

/** A path below the root, as its parts, that may be read and written. */
function isAllowedPart(relative) {
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  // On Windows `name:stream` reaches the contents of `name` by another spelling.
  if (process.platform === 'win32' && relative.includes(':')) return false;
  return !relative.split(/[\\/]/).some(isGitFolder);
}

/** The path the disk really has for it, also when its last parts do not exist yet. Null for a link to nowhere. */
function realPathOf(absolute) {
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      fs.lstatSync(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
  try {
    // The native form also writes out short Windows names.
    return path.join(fs.realpathSync.native(current), ...missing);
  } catch {
    return null;
  }
}

/** Resolves a user-supplied path inside `root`; returns null when it would escape it or reach into Git's folder. */
export function resolveInside(root, candidate) {
  // No file has a longer path, and the work below grows with the square of the length.
  if (typeof candidate !== 'string' || candidate.length > MAX_PATH_LENGTH || candidate.includes('\0')) return null;
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, candidate);
  if (!isAllowedPart(path.relative(absoluteRoot, absolute))) return null;
  // A cloned repository may contain symlinks that point outside of it, or into its Git folder.
  if (fs.existsSync(absoluteRoot)) {
    const real = realPathOf(absolute);
    if (!real || !isAllowedPart(path.relative(fs.realpathSync.native(absoluteRoot), real))) return null;
  }
  return absolute;
}

/** Files that may hold secrets and are never shown or analysed. */
export function isSecretFile(relativePath) {
  const name = path.posix.basename(toPosix(relativePath));
  return /^\.env/i.test(name) && !/\.(example|sample|template)$/i.test(name);
}

/** For a path that exists: also sees a secret file behind a link or a short Windows name. */
export function isSecretPath(absolute) {
  if (isSecretFile(absolute)) return true;
  try {
    return isSecretFile(fs.realpathSync.native(absolute));
  } catch {
    return false;
  }
}

/** File contents as text. Binary files are represented by a hash, so that a different version still compares as different. */
export function readText(absolute) {
  return decodeText(fs.readFileSync(absolute));
}

export function decodeText(content) {
  return isBinary(content) ? `<binary ${createHash('sha1').update(content).digest('hex')}>` : content.toString('utf-8');
}

export function isBinary(content) {
  return content.subarray(0, 8000).includes(0);
}

export function isTestFile(relativePath) {
  return /(^|\/)(__tests__|tests?|testing|e2e|cypress)\/|\.(test|spec|e2e|cy)\.[^/]+$|(^|\/)(?:(?:test_[^/]+|[^/]+_test)\.py|[^/]+_test\.[cm]?[jt]sx?)$/i.test(relativePath);
}
