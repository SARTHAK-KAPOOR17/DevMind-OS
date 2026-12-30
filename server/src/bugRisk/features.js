import path from 'path';
import { isTestFile } from '../twin/impact/sourceFiles.js';

export const DAY = 24 * 60 * 60 * 1000;
export const LOOK_BACK_DAYS = 730;
export const RECENT_DAYS = 90;
/** A commit that touches more files than this says little about any single one of them. */
export const MAX_FILES_PER_COMMIT = 30;

/** What the model sees. */
export const FEATURES = ['commits', 'weightedChanges', 'lines', 'complexity'];
/** What is measured: the above, and the counts that reasons and the simple rules need. */
export const MEASURED = [...FEATURES, 'recentCommits', 'fixes'];
const SOURCE_EXTENSIONS = /\.(?:js|jsx|ts|tsx|mjs|cjs|py|go|java|kt|rb|php|cs|rs|swift|vue|svelte)$/i;
const OTHER_TESTS = /_test\.(?:go|rb)$|_spec\.rb$|(^|\/)spec\/.*\.rb$|(?:Test|Tests|IT|Spec)\.(?:java|kt|cs|php|swift)$|(^|\/)(?:__mocks__\/|conftest\.py$)/;
const VENDORED = /(^|\/)(?:node_modules|vendor|third_party|thirdparty|bower_components|dist|build|\.yarn|\.next|coverage|venv|\.venv|site-packages)\//i;
const GENERATED_PATH = /(^|\/)(?:__generated__|generated|migrations)\/|\.(?:min|bundle|chunk)\.[cm]?js$|\.(?:generated|gen)\.[^/]+$|_(?:pb2|pb2_grpc|generated)\.py$|\.pb(?:\.gw)?\.go$|(^|\/)zz_generated[^/]*$|_generated\.go$/i;
const DECLARATIONS = /\.d(?:\.[a-z]+)?\.[cm]?ts$/i;
const CONFIGURATION = /\.(?:config|conf|workspace)\.[cm]?[jt]s$|^\.[^/]*rc\.[cm]?js$|^(?:setup|conf|gulpfile|gruntfile)\.(?:py|[cm]?js|ts)$/i;
const GENERATED_HEADER = /@generated\b|\bcode generated\b.*\bdo not edit\b|\bauto-?generated\b.*\bdo not (?:edit|modify)\b/i;
const MINIFIED_LINE = 5000;
const MINIFIED_AVERAGE = 200;
/** A generator says so at the very top. Looking no further keeps the search quick whatever the file holds. */
const HEADER_LENGTH = 2000;

/** Whether the name alone says this is code people write, as opposed to tests, build output or settings. */
export function isSourcePath(file) {
  return (
    SOURCE_EXTENSIONS.test(file) &&
    !isTestFile(file) &&
    !OTHER_TESTS.test(file) &&
    !VENDORED.test(file) &&
    !GENERATED_PATH.test(file) &&
    !DECLARATIONS.test(file) &&
    !CONFIGURATION.test(path.posix.basename(file))
  );
}

function isWritten(text, lines) {
  if (text.length / lines.length > MINIFIED_AVERAGE || lines.some((line) => line.length > MINIFIED_LINE)) return false;
  return !GENERATED_HEADER.test(text.slice(0, HEADER_LENGTH).split('\n', 5).join('\n'));
}

const BRANCHES = /\b(?:if|elif|for|foreach|while|case|catch|except|rescue|when|unless|select)\b|&&|\|\||\?\?/g;
const COMMENT = /^(?:\/\/|#|\/\*|\*)/;

/** Branches weigh more the deeper they sit. Indentation shows the depth in every language without parsing it. */
export function measureComplexity(lines) {
  const indents = lines.map((line) => /^[ \t]*/.exec(line)[0].replace(/\t/g, '    ').length);
  const steps = indents.filter((indent, index) => indent >= 2 && lines[index].trim() && !COMMENT.test(lines[index].trim())).sort((a, b) => a - b);
  // One level is the smallest indent that is in common use.
  const unit = steps.length ? Math.min(8, steps[Math.floor(steps.length / 10)]) : 4;
  return lines.reduce((total, line, index) => {
    const code = line.trim();
    if (COMMENT.test(code)) return total;
    return total + (code.match(BRANCHES)?.length ?? 0) * (1 + Math.floor(indents[index] / unit));
  }, 0);
}

/** Position of each value among all of them, from 0 to 1. Equal values share the average place. */
export function percentileRanks(values) {
  const known = [...values].sort((a, b) => a - b);
  const places = new Map();
  for (let start = 0, end = 0; start < known.length; start = end) {
    while (end < known.length && known[end] === known[start]) end++;
    places.set(known[start], known.length > 1 ? (start + end - 1) / 2 / (known.length - 1) : 0.5);
  }
  return values.map((value) => places.get(value));
}

/**
 * One entry per source file with its raw values and their rank within the project. Commits after `now` are ignored,
 * so the same call describes the past as it looked then. The age of a file is left out on purpose: the app reads a
 * shortened history, where every old file would seem young.
 */
export function describeFiles({ files, commits, now = Date.now() }) {
  const moment = new Date(now).getTime();
  const described = [];
  for (const { path: file, text } of files) {
    if (!isSourcePath(file) || !text || text.includes('\0')) continue;
    const lines = text.replace(/\n$/, '').split('\n');
    if (isWritten(text, lines)) described.push({ path: file, lines: lines.length, complexity: measureComplexity(lines) });
  }

  const history = new Map(described.map((file) => [file.path, []]));
  for (const commit of commits) {
    if (commit.time > moment || commit.time <= moment - LOOK_BACK_DAYS * DAY) continue;
    const touched = commit.files.filter(isSourcePath);
    if (touched.length > MAX_FILES_PER_COMMIT) continue;
    const change = { age: (moment - commit.time) / DAY, isFix: commit.isFix };
    for (const file of touched) history.get(file)?.push(change);
  }

  const raw = described.map((file) => ({ ...measureChanges(history.get(file.path)), lines: file.lines, complexity: file.complexity }));
  const columns = new Map(FEATURES.map((name) => [name, percentileRanks(raw.map((values) => values[name]))]));
  return described.map((file, index) => ({
    path: file.path,
    raw: raw[index],
    ranks: Object.fromEntries(FEATURES.map((name) => [name, columns.get(name)[index]])),
  }));
}

function measureChanges(changes) {
  return {
    commits: changes.length,
    // A change counts half as much after three months.
    weightedChanges: changes.reduce((sum, change) => sum + 0.5 ** (change.age / RECENT_DAYS), 0),
    recentCommits: changes.filter((change) => change.age <= RECENT_DAYS).length,
    fixes: changes.filter((change) => change.isFix).length,
  };
}
