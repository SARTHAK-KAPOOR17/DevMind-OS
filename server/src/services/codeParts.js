import fs from 'fs';
import { AstParser } from '../intelligence/ast/astParser.js';
import { RepoScanner } from '../intelligence/scanner/repoScanner.js';
import { isTestFile, toPosix } from '../twin/impact/sourceFiles.js';

const GENERATED = /\.(?:min|bundle|chunk)\.[cm]?js$/i;
const MAX_FILE_SIZE = 1024 * 1024;
const LISTS = ['functions', 'classes', 'interfaces', 'components', 'routes', 'models', 'controllers', 'services', 'middleware', 'hooks', 'socketEvents', 'imports', 'exports'];

function* parsed(files) {
  for (const { absolutePath, relativePath } of files) {
    const file = toPosix(relativePath);
    if (GENERATED.test(file) || isTestFile(file) || fs.statSync(absolutePath).size > MAX_FILE_SIZE) continue;
    yield { file, ...AstParser.parseFile(absolutePath) };
  }
}

/** How many functions, components, endpoints and so on a project has. Tests and generated files do not count. */
export function countSymbols(files) {
  const counts = Object.fromEntries([...LISTS.map((list) => `${list}Count`), 'astSymbolsCount'].map((name) => [name, 0]));
  for (const code of parsed(files)) {
    for (const list of LISTS) counts[`${list}Count`] += code[list].length;
    counts.astSymbolsCount += code.symbols.length;
  }
  return counts;
}

/** The parts of a project by kind, each with its place: how many there are, and the first `limit` of them. */
export function codePartsOf(root, limit = 8) {
  const kinds = {};
  for (const { file, parts } of parsed(RepoScanner.scanDirectory(root).files)) {
    for (const { kind, name, line } of parts) {
      kinds[kind] ??= { count: 0, places: [] };
      if (kinds[kind].count++ < limit) kinds[kind].places.push({ name, file, line });
    }
  }
  return kinds;
}
