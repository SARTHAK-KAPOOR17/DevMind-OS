import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { maskSecrets } from '../overview/secrets.js';
import { TS_EXTENSIONS, isBinary, isSecretFile, isTestFile, listProjectFiles } from '../twin/impact/sourceFiles.js';

const MAX_LINES = 60;
const OVERLAP = 10;
/** Shorter neighbours are joined, so that a two-line constant is not a passage of its own. */
const SMALL = 6;
const MAX_CHUNKS = 20_000;

const NOT_TEXT = /\.(?:png|jpe?g|gif|ico|svg|webp|avif|pdf|zip|gz|tar|7z|exe|dll|so|dylib|woff2?|ttf|otf|eot|mp[34]|mov|avi|class|pyc|db|sqlite3?|pem|key|p12|pfx|crt|csv|parquet|map|snap|backup|bak|orig)$/i;
/** Lock files, and settings of tools that say nothing about how the project works. */
const SAYS_NOTHING = /(^|\/)(?:\.(?:git|docker|npm|eslint|prettier)ignore|\.gitattributes|\.gitkeep|\.editorconfig|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|composer\.lock|Cargo\.lock|go\.sum)$|\.min\.(?:js|css)$/i;

/** How test files are named in languages the dependency graph does not read. */
const OTHER_TESTS = /_test\.go$|_(?:test|spec)\.rb$|(^|\/)spec\/|Tests?\.(?:java|kt|cs|swift|php|scala)$/;

/** Cuts a project into passages: a function, a class method, a database model, a section of a document. */
export function chunkProject(root) {
  const chunks = [];
  for (const file of listProjectFiles(root)) {
    if (isSecretFile(file) || NOT_TEXT.test(file) || SAYS_NOTHING.test(file)) continue;
    const content = fs.readFileSync(path.join(root, file));
    if (isBinary(content)) continue;
    chunks.push(...chunkFile(file, content.toString('utf-8')));
    if (chunks.length >= MAX_CHUNKS) break;
  }
  return chunks.slice(0, MAX_CHUNKS);
}

export function chunkFile(file, source) {
  const text = maskSecrets(source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  if (!text.trim()) return [];
  const lines = text.split('\n');
  const kind = isTestFile(file) || OTHER_TESTS.test(file) ? 'test' : /\.(?:md|mdx|rst|txt)$|(^|\/)(?:LICEN[CS]E|COPYING|NOTICE)$/i.test(file) ? 'document' : 'code';

  return joinSmall(split(file, text, lines))
    .flatMap((part) => cutLong(part))
    .map(({ start, end, name }) => ({ file, start: start + 1, end: end + 1, name, kind, text: lines.slice(start, end + 1).join('\n') }))
    .filter((chunk) => chunk.text.trim());
}

/** Parts are zero-based, inclusive line ranges that together cover the whole file. */
function split(file, text, lines) {
  if (TS_EXTENSIONS.test(file)) return splitScript(file, text, lines);
  if (/\.py$/i.test(file)) return splitAt(lines, (line) => /^(?:async\s+)?(?:def|class)\s+(\w+)/.exec(line)?.[1], /^(?:@|#)/);
  if (/\.prisma$/i.test(file)) return splitAt(lines, (line) => /^(?:model|enum|type|datasource|generator)\s+\w+/.exec(line)?.[0], /^\/\//);
  if (/\.(?:md|mdx)$/i.test(file)) return splitAt(lines, (line) => /^#{1,4}\s+(.+)/.exec(line)?.[1].replace(/[*_`#]/g, '').trim());
  if (/\.(?:go|rs|java|kt|cs|php|rb|swift|c|cc|cpp|h|hpp)$/i.test(file)) {
    return splitAt(lines, (line) => /^\s{0,4}(?:[\w<>[\],*&]+\s+)*(?:func|fn|fun|def|class|interface|struct|enum|trait|impl|module|function)\s+(?:\([^)]*\)\s*)?(\w+)/.exec(line)?.[1], /^\s*(?:\/\/|\/?\*|#|@)/);
  }
  return [{ start: 0, end: lines.length - 1, name: '' }];
}

function splitAt(lines, nameOf, belongsToNext) {
  const parts = [];
  let current = { start: 0, name: '' };
  let inFence = false;
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const name = inFence ? undefined : nameOf(line);
    if (!name) return;
    let start = index;
    while (belongsToNext && start - 1 > current.start && belongsToNext.test(lines[start - 1])) start--;
    if (start > current.start) parts.push({ ...current, end: start - 1 });
    current = { start, name };
  });
  parts.push({ ...current, end: lines.length - 1 });
  return parts;
}

function splitScript(file, text, lines) {
  const kind = /x$/i.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/i.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const lineOf = (position) => source.getLineAndCharacterOfPosition(position).line;
  const marks = [];

  const visit = (node, owner) => {
    const start = lineOf((ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []).find((c) => lineOf(c.pos) > lineOf(node.getFullStart()) || node.getFullStart() === 0)?.pos ?? node.getStart(source));
    const name = [owner, nameOf(node, source)].filter(Boolean).join('.');
    marks.push({ start, name });
    const isLong = lineOf(node.end) - start >= MAX_LINES / 2;
    if (isLong) for (const inner of innerParts(node)) visit(inner, name);
  };
  source.statements.forEach((statement) => visit(statement, ''));

  const parts = [];
  for (const mark of marks) {
    const last = parts.at(-1);
    if (last && mark.start <= last.start) {
      if (mark.name && !last.name.includes(mark.name)) last.name = [last.name, mark.name].filter(Boolean).join(', ');
    } else parts.push({ ...mark });
  }
  if (!parts.length) return [{ start: 0, end: lines.length - 1, name: '' }];
  parts[0].start = 0;
  return parts.map((part, index) => ({ ...part, end: (parts[index + 1]?.start ?? lines.length) - 1 }));
}

/** Members of a long class or object, and functions declared inside a long function. */
function innerParts(node) {
  if (ts.isClassDeclaration(node)) return [...node.members];
  const functions = [];
  const collect = (child) => {
    if (ts.isFunctionDeclaration(child)) functions.push(child);
    else if (ts.isVariableStatement(child) && child.declarationList.declarations.some((d) => d.initializer && isFunctionLike(d.initializer))) functions.push(child);
    else if ((ts.isPropertyAssignment(child) && isFunctionLike(child.initializer)) || ts.isMethodDeclaration(child)) functions.push(child);
    else ts.forEachChild(child, collect);
  };
  ts.forEachChild(node, collect);
  return functions;
}

const isFunctionLike = (node) =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  // useCallback(() => ...), but not items.map(() => ...)
  (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)));

function nameOf(node, source) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map((d) => d.name.getText(source)).join(', ').slice(0, 80);
  if (node.name) return node.name.getText(source);
  // router.post('/login', ...) is best known by its method and path.
  if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
    const { expression, arguments: args } = node.expression;
    if (ts.isPropertyAccessExpression(expression) && args[0] && ts.isStringLiteralLike(args[0])) return `${expression.name.text.toUpperCase()} ${args[0].text}`.slice(0, 80);
  }
  return '';
}

function joinSmall(parts) {
  const joined = [];
  for (const part of parts) {
    const last = joined.at(-1);
    const size = (range) => range.end - range.start + 1;
    if (last && (size(last) < SMALL || size(part) < SMALL) && size(last) + size(part) <= MAX_LINES / 2) {
      last.end = part.end;
      last.name = [...new Set([last.name, part.name].filter(Boolean))].join(', ');
    } else joined.push({ ...part });
  }
  return joined;
}

function cutLong(part) {
  if (part.end - part.start < MAX_LINES) return [part];
  const pieces = [];
  for (let start = part.start; ; start += MAX_LINES - OVERLAP) {
    const end = Math.min(part.end, start + MAX_LINES - 1);
    pieces.push({ ...part, start, end });
    if (end === part.end) return pieces;
  }
}
