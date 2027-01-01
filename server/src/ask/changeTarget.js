import fs from 'fs';
import path from 'path';
import { resolveInside } from '../twin/impact/sourceFiles.js';

/** Finds what the words of a question about a change name in the project. Nothing is guessed: see `findTarget`. */
const CODE = new Set(['function', 'component', 'hook', 'class', 'method', 'variable', 'interface', 'type', 'enum', 'model']);
const FUNCTIONS = ['function', 'component', 'hook', 'method'];
/** Words that say what kind of thing is meant. Null: any kind, and the word may be part of the name. */
const KINDS = {
  function: FUNCTIONS, method: FUNCTIONS, helper: FUNCTIONS, component: ['component', 'function', 'class'], hook: ['hook', 'function'], class: ['class', 'component'],
  interface: ['interface', 'type'], type: ['type', 'interface', 'enum'], enum: ['enum'], model: ['model', 'class'], table: ['model'], schema: null, variable: ['variable'], constant: ['variable'],
  file: 'file', module: 'file', script: 'file', package: 'package', dependency: 'package', library: 'package',
  service: null, controller: null, middleware: null, page: null, screen: null, view: null, context: null, provider: null, store: null, config: null, router: null, routes: null, util: null, utils: null, repository: null, handler: null,
  mapper: null, factory: null, manager: null, adapter: null, worker: null, client: null, parser: null, validator: null, guard: null, resolver: null, reducer: null, slice: null,
  modal: null, button: null, sidebar: null, navbar: null, header: null, footer: null, layout: null, card: null, panel: null,
};
const DETERMINER = /^(?:the|this|that|our|my|your|his|her|their|its|a|an|any|some|whole|entire|complete|existing|old|current)$/i;
const METHOD = /\b(GET|POST|PUT|PATCH|DELETE)\b/i;
const MAX_CHOICES = 8;

const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const baseOf = (file) => path.posix.basename(file);
const stemOf = (file) => baseOf(file).replace(/(?<=.)\.[^.]+$/, '');
/** `orderService`, `OrderPage`, `order_total` and `a.b` are names; `order` could be any word. */
const looksLikeCode = (word) => /[a-z\d][A-Z]|[A-Z]{2,}[a-z]|\w_\w|\$|[\w)]\.\w|\w\//.test(word) || /^[\w$]+\(\)$/.test(word);
const isTestFile = (file) => /(?:^|\/)(?:__tests__|tests?|e2e|cypress)\/|\.(?:test|spec)\.[^/]+$/.test(file);

/** How many letters differ, or 3 when it is more than two. */
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return Math.min(3, row[b.length]);
}

export const routeName = (entity) => `${entity.httpMethod} ${entity.routePaths?.[0] ?? entity.name.replace(/^\w+\s+/, '')}`;

const asFile = (file) => ({ type: 'file', file, name: file });
const asEntity = (entity) => ({ type: entity.kind === 'route' ? 'route' : 'symbol', entity, file: entity.file, name: entity.kind === 'route' ? routeName(entity) : entity.qualifiedName });

const preferSource = (list, fileOf) => {
  const source = list.filter((item) => !isTestFile(fileOf(item)));
  return source.length ? source : list;
};

/** One target, or the several to choose from. */
const decide = (targets, name) => (targets.length === 1 ? { target: targets[0] } : { choices: targets.slice(0, MAX_CHOICES), name, count: targets.length });

function filesNamed(graph, token) {
  const wanted = token.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase();
  const exact = graph.files.filter((file) => file.toLowerCase() === wanted);
  return exact.length ? exact : graph.files.filter((file) => file.toLowerCase().endsWith(`/${wanted}`));
}

function packageNamed(graph, name) {
  const wanted = name.toLowerCase();
  for (const entity of graph.store.entities.values()) {
    if (entity.kind !== 'import') continue;
    const from = entity.name.replace(/^(?:import|require|from)\s+/, '').split(/\s/)[0];
    if (from.toLowerCase() === wanted) return { target: { type: 'package', name: from } };
  }
  return null;
}

function routesAt(graph, phrase) {
  const address = /(?:^|[\s`'"])(\/[\w/:.{}*-]*)/.exec(phrase)?.[1].replace(/(.)\/$/, '$1');
  if (!address || filesNamed(graph, address).length) return null;
  const method = METHOD.exec(phrase.slice(0, phrase.indexOf(address)))?.[1].toUpperCase();
  const all = [...graph.store.entities.values()].filter((entity) => entity.kind === 'route' && !entity.isTest && (!method || entity.httpMethod === method));
  const shape = (route) => route.replace(/:\w+|\{\w+\}|<[^>]+>/g, ':');
  const exact = all.filter((entity) => entity.routePaths?.some((route) => shape(route) === shape(address)));
  const found = exact.length ? exact : all.filter((entity) => entity.routePaths?.some((route) => shape(route).endsWith(shape(address)) && address !== '/'));
  return found.length ? decide(found.map(asEntity), address) : { missing: `${method ? `${method} ` : ''}${address}`, similar: [] };
}

/** Declarations and files whose name is `words` written together: "order service" is `orderService.ts`. */
function named(graph, words, { kinds, within, loose }) {
  const joined = words.join(' ').replace(/\(\)$/, '');
  const wanted = plain(joined);
  if (!wanted) return [];
  const entities = kinds === 'file' || kinds === 'package' ? [] : (within ? graph.store.entitiesByFile.get(within) ?? [] : [...graph.store.entities.values()]).filter((entity) => CODE.has(entity.kind) && (!kinds || kinds.includes(entity.kind)));
  const isExact = (entity) => entity.name === joined || entity.qualifiedName === joined;
  let found = entities.filter(isExact);
  // What is declared inside a function is only meant when it is written exactly.
  if (!found.length && loose) found = entities.filter((entity) => (entity.qualifiedName === entity.name || entity.kind === 'method') && (plain(entity.name) === wanted || plain(entity.qualifiedName) === wanted));
  if (found.some((entity) => entity.qualifiedName === joined)) found = found.filter((entity) => entity.qualifiedName === joined);
  else if (found.some((entity) => entity.qualifiedName === entity.name)) found = found.filter((entity) => entity.qualifiedName === entity.name);
  const symbols = preferSource(found, (entity) => entity.file).map(asEntity);

  const hasFiles = !within && kinds !== 'package' && (kinds === 'file' || kinds == null) && (loose || looksLikeCode(joined));
  const files = hasFiles ? preferSource(graph.files.filter((file) => plain(stemOf(file)) === wanted), (file) => file).map(asFile) : [];
  // `requireAuth` in requireAuth.ts: the function is the answer to both.
  return symbols.length ? [...symbols, ...files.filter(({ file }) => !symbols.some((symbol) => symbol.file === file))] : files;
}

function similarTo(graph, name) {
  const wanted = plain(stemOf(name));
  if (wanted.length < 4) return [];
  const isClose = (other) => other.length >= 4 && (distance(other, wanted) <= 2 || other.includes(wanted) || (other.length >= 6 && wanted.includes(other)));
  const scored = [];
  for (const file of graph.files) if (!isTestFile(file) && isClose(plain(stemOf(file)))) scored.push([distance(plain(stemOf(file)), wanted), asFile(file)]);
  for (const entity of graph.store.entities.values()) {
    if (CODE.has(entity.kind) && !entity.isTest && entity.qualifiedName === entity.name && isClose(plain(entity.name))) scored.push([distance(plain(entity.name), wanted), asEntity(entity)]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, 4).map(([, target]) => target);
}

/**
 * `{ target }`, `{ choices, name, count }` when the words fit several things, `{ missing, similar }` when they are
 * clearly a name but the project has nothing called that, or null when they do not name code: "delete an order" is
 * about the app.
 */
export function findTarget(graph, root, phrase) {
  const route = routesAt(graph, phrase);
  if (route) return route;

  const quoted = /[`'"“]([^`'"”]+)[`'"”]/.exec(phrase)?.[1].trim();
  const tokens = phrase.replace(/[`'"“”]/g, ' ').split(/\s+/).filter(Boolean);

  // A file that is named by its path or with its ending, and maybe something inside it.
  const isPath = (token) => /\/|\.\w+$/.test(token) && !token.startsWith('@');
  const fileToken = tokens.find((token) => isPath(token) && filesNamed(graph, token).length);
  if (fileToken) {
    const files = filesNamed(graph, fileToken);
    if (files.length > 1) return decide(files.map(asFile), fileToken);
    const line = /\bline\s+(\d+)\b/i.exec(phrase)?.[1];
    if (line) return { target: { ...asFile(files[0]), line: Number(line) } };
    const inside = tokens.filter((token) => token !== fileToken && !DETERMINER.test(token) && !/^(?:in|inside|of|from|file|and)$/i.test(token));
    const names = inside.filter((token) => !(token.toLowerCase() in KINDS));
    if (names.length) {
      const found = named(graph, names, { within: files[0], loose: true });
      if (found.length === 1) return { target: found[0] };
      const missing = names.find((name) => looksLikeCode(name) && !filesNamed(graph, name).length);
      if (missing) return { missing, similar: (graph.store.entitiesByFile.get(files[0]) ?? []).filter((entity) => CODE.has(entity.kind) && entity.qualifiedName === entity.name).slice(0, 4).map(asEntity), file: files[0] };
    }
    return { target: asFile(files[0]) };
  }

  const scoped = tokens.find((token) => /^@[\w-]+\/[\w.-]+$/.test(token));
  if (scoped) return packageNamed(graph, scoped) ?? { missing: scoped, similar: [] };

  const words = tokens.filter((token) => !DETERMINER.test(token));
  const kindWords = words.filter((word) => Object.hasOwn(KINDS, word.toLowerCase()));
  const core = words.filter((word) => !kindWords.includes(word));
  if (!core.length || core.length > 6) return null;
  const kinds = kindWords.map((word) => KINDS[word.toLowerCase()]).find(Boolean) ?? null;
  const codeWord = core.find(looksLikeCode);
  // One bare word counts when it is written exactly like the code: "delete cors", but not "delete an order".
  const isBare = tokens.length === 1;
  if (!codeWord && !kindWords.length && !quoted && !isBare) return null;

  const loose = Boolean(codeWord || kindWords.length || quoted);
  const attempts = [[words, kindWords.length ? null : kinds], [core, kinds]];
  // "the return type of orderTotal": the words around a clear name say what about it changes.
  if (codeWord) attempts.push([[codeWord], null]);
  // "the Article model" can be the model `Article` and the file article.model.ts, so both count.
  if (kinds && kindWords.length) {
    const found = attempts.slice(0, 2).flatMap(([attempt, wanted]) => named(graph, attempt, { kinds: wanted, loose }));
    const symbols = found.filter(({ type }) => type !== 'file');
    const all = [...new Map([...symbols, ...found.filter(({ type, file }) => type === 'file' && !symbols.some((symbol) => symbol.file === file))].map((target) => [target.entity?.id ?? target.file, target])).values()];
    if (all.length) return decide(all, words.join(' '));
  }
  for (const [attempt, wanted] of attempts) {
    const found = named(graph, attempt, { kinds: wanted, loose });
    if (found.length) return decide(found, attempt.join(' '));
  }
  const byPackage = packageNamed(graph, codeWord ?? core.join('-'));
  if (byPackage) return byPackage;

  const name = codeWord ?? (quoted && !/\s/.test(quoted) ? quoted : null);
  if (!name) return null;
  // It is there, but it is not code that DevMind can follow, such as README.md or a folder.
  const place = resolveInside(root, name);
  if (place && fs.existsSync(place)) return null;
  return { missing: name.replace(/\(\)$/, ''), similar: similarTo(graph, name) };
}
