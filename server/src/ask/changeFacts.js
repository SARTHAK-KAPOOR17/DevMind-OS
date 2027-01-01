import { maskSecrets } from '../overview/secrets.js';
import { ImpactAnalyzer } from '../twin/impactAnalyzer.js';
import { getRepositoryGraph } from '../twin/impact/repositoryGraph.js';
import { findTarget, routeName } from './changeTarget.js';

/** Runs the change simulator for a question in words. Building the graph is heavy, so this runs in the code process. */
const MAX_ITEMS = 25;
const MAX_FACTS = 24;
const CODE_LINES = 80;
const RELATIONS_PER_FILE = 3;

const VERBING = { change: 'Changing', remove: 'Deleting', rename: 'Renaming' };
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const capped = (items) => ({ items: items.slice(0, MAX_ITEMS), more: Math.max(0, items.length - MAX_ITEMS) });

/** Code outside of every function has no name, only its own text. */
const nameOf = (item) => {
  if (item.kind === 'route') return routeName(item);
  if (item.kind === 'statement') return `line ${item.line}`;
  return item.kind === 'module' ? item.file : item.qualifiedName;
};

/** Any text can hold a piece of the code, so none leaves this file without its secrets hidden. */
function masked(value) {
  if (typeof value === 'string') return maskSecrets(value);
  if (Array.isArray(value)) return value.map(masked);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, masked(item)])) : value;
}

/** What the simulator is asked. `it` is enough as a description, because the target itself is given exactly. */
function requestFor(target, { operation, newName }) {
  const targetId = target.type === 'package' ? `pkg:${target.name}` : target.type === 'file' ? target.file : target.entity.id;
  if (target.line) return { targetId, changeDescription: `change line ${target.line}` };
  // Everything that imports a file under its old name fails, just as if the file were gone.
  if (operation === 'remove' || (operation === 'rename' && target.type === 'file')) return { targetId, changeDescription: 'remove the file' };
  if (operation === 'rename' && newName) return { targetId, changeDescription: `rename it to ${newName}` };
  return { targetId, changeDescription: 'change it' };
}

const describe = (target) => (target.type === 'file' ? `file \`${target.file}\`` : target.type === 'package' ? `package \`${target.name}\`` : `${target.type === 'route' ? 'endpoint' : target.entity.kind} \`${target.name}\``);

/** How an item is connected to the next one on the way to the change: "`createOrder` calls `placeOrder`". */
function relationOf(item) {
  const [step] = item.path;
  return {
    text: `\`${nameOf(item)}\` ${step.via?.description ?? 'depends on it'}`,
    from: nameOf(item),
    file: step.via?.file ?? item.file,
    line: step.via?.line ?? item.line,
    snippet: step.via?.snippet ?? '',
  };
}

/** One entry per file, with how the code in it is connected. Files that stop working come first. */
function byFile(items) {
  const files = new Map();
  for (const item of items) {
    const entry = files.get(item.file) ?? { file: item.file, isDirect: false, breaks: false, items: [] };
    entry.isDirect ||= item.impact === 'DIRECT';
    entry.breaks ||= item.effect === 'breaking';
    entry.items.push(item);
    files.set(item.file, entry);
  }
  return [...files.values()].sort((a, b) => Number(b.breaks) - Number(a.breaks) || a.items[0].depth - b.items[0].depth || (a.file < b.file ? -1 : 1));
}

function asEntry({ file, breaks, items }) {
  const relations = items.map(relationOf);
  const shown = [...new Set(relations.map(({ text }) => text))];
  const rest = shown.length - RELATIONS_PER_FILE;
  return { text: `${breaks ? '**Breaks:** ' : ''}${shown.slice(0, RELATIONS_PER_FILE).join('; ')}${rest > 0 ? `; and ${rest} more` : ''}`, file, line: relations[0].file === file ? relations[0].line : items[0].line };
}

/** The first sentences of the answer. They only hold what was counted. */
function verdictOf(target, change, { others, loadFailures, endpoints, tests, hasCode, summary }) {
  const what = `${VERBING[change.operation]} ${describe(target)}${target.line ? `, line ${target.line},` : ''}${change.newName && change.operation === 'rename' ? ` to \`${change.newName}\`` : ''}`;
  if (!hasCode) return summary;
  if (!others.length && !tests.length) return `${what} affects no other file, as far as the code shows.`;
  const direct = others.filter((file) => file.isDirect).length;
  const further = others.length - direct;
  const isOpen = change.operation === 'change';
  const sentences = [];
  if (others.length) {
    const parts = [direct && `${direct} ${direct === 1 ? 'uses' : 'use'} it directly`, further && `${further} ${further === 1 ? 'is' : 'are'} connected through other code`].filter(Boolean);
    sentences.push(`${what} ${isOpen ? 'can affect' : 'affects'} ${plural(others.length, 'other file')}: ${direct ? parts.join(' and ') : further === 1 ? 'it is connected through other code' : 'all of them are connected through other code'}.`);
  } else sentences.push(`${what} ${isOpen ? 'can only affect' : 'only affects'} ${plural(tests.length, 'test file')}.`);
  const broken = others.filter((file) => file.breaks).length;
  if (broken) sentences.push(`${broken === others.length ? (broken === 1 ? 'It stops' : 'All of them stop') : `${broken} of them ${broken === 1 ? 'stops' : 'stop'}`} working unless the code that uses it is changed too.`);
  const starts = loadFailures.filter((failure) => failure.isEntry && !failure.isTest).map((failure) => `\`${failure.file}\``);
  if (starts.length) sentences.push(`${starts.slice(0, 2).join(' and ')} can no longer be loaded, and that is where the program or a page starts.`);
  if (endpoints.length) sentences.push(`${plural(endpoints.length, 'API endpoint')} ${isOpen ? 'can be' : endpoints.length === 1 ? 'is' : 'are'} affected.`);
  if (isOpen) sentences.push('Whether something breaks depends on what you change in it.');
  const first = others.filter((file) => file.isDirect).map(({ file }) => `\`${file}\``);
  if (first.length) sentences.push(`Start with ${first.length <= 2 ? first.join(' and ') : 'the files that use it directly'}.`);
  return sentences.join(' ');
}

/** What is changed, as the first source: its own code. */
function codeOf(graph, target, changed) {
  const first = changed[0];
  const file = target.type === 'package' ? first?.file : target.file;
  if (!file) return null;
  const lines = (graph.project.sourceFile(file)?.text ?? graph.texts.get(file) ?? '').replace(/\r\n?/g, '\n').split('\n');
  const isPart = target.type !== 'file' && first;
  const start = isPart ? first.line : 1;
  const end = Math.min(isPart ? Math.max(first.endLine ?? start, start) : lines.length, start + CODE_LINES - 1);
  return { file, start, end, name: target.type === 'file' ? '' : target.name, text: lines.slice(start - 1, end).join('\n'), relation: null };
}

const asChoice = (target, { operation, newName }) => {
  const verb = { change: 'change', remove: 'delete', rename: 'rename' }[operation];
  const what = target.type === 'file' ? target.file : target.type === 'symbol' ? `\`${target.name}\` in ${target.file}` : target.name;
  return { label: target.type === 'symbol' ? `${target.name} in ${target.file}` : target.name, question: `What happens if I ${verb} ${what}${newName && operation === 'rename' ? ` to ${newName}` : ''}?` };
};

/**
 * The facts for `{ operation, phrase, newName }`: a verdict, the affected files in sections, and numbered facts for the
 * wording. Null when the phrase names no code. Without one clear target, `choices` hold the questions to pick from.
 */
export const changeFacts = (change, root) => masked(factsOf(change, root));

function factsOf(change, root) {
  const { graph } = getRepositoryGraph(root);
  const found = findTarget(graph, root, change.phrase);
  if (!found) return null;
  if (found.missing) {
    return {
      verdict: `${found.file ? `\`${found.file}\`` : 'This project'} contains nothing called \`${found.missing}\`, so there is nothing to work out.${found.similar.length ? ' Did you mean one of these?' : ' Check the spelling, or give the path of the file.'}`,
      choices: found.similar.map((target) => asChoice(target, change)),
    };
  }
  if (found.choices) {
    const more = found.count > found.choices.length ? ` Here are the first ${found.choices.length}.` : '';
    return { verdict: `${found.count} things in this project fit \`${found.name}\`. Which one do you mean?${more}`, choices: found.choices.map((target) => asChoice(target, change)) };
  }

  const { target } = found;
  const { analysis } = ImpactAnalyzer.analyzeChangeRequest(requestFor(target, change), root);
  const changed = analysis.changedEntities;
  const changedFiles = new Set(target.type === 'package' ? [] : [target.file]);
  const isPackage = target.type === 'package';
  // The files that import a package are what it is used by. The simulator counts them as the change itself.
  const importers = isPackage
    ? changed.map((entity) => ({ ...entity, impact: 'DIRECT', effect: change.operation === 'remove' ? 'breaking' : 'behavioral', depth: 1, kind: 'module', isTest: false, path: [{ name: entity.file, via: { file: entity.file, line: entity.line, description: `imports \`${target.name}\``, snippet: graph.store.snippet(entity.file, entity.line) } }, { name: target.name }] }))
    : [];
  const items = [...importers, ...analysis.direct, ...analysis.indirect];
  const files = byFile(items.filter((item) => !item.isTest));
  const others = files.filter(({ file }) => !changedFiles.has(file));
  const own = files.filter(({ file }) => changedFiles.has(file));
  const tests = byFile(items.filter((item) => item.isTest));
  const endpoints = analysis.affectedApis.filter((item) => !item.isTest);

  const section = (title, entries, text) => ({ title, ...(text ? { text } : {}), ...capped(entries) });
  const sections = [
    section('Files that use it directly', others.filter((file) => file.isDirect).map(asEntry)),
    section('Files connected through other code', others.filter((file) => !file.isDirect).map(asEntry)),
    section('In the same file', own.map(asEntry)),
    section('Affected API endpoints', endpoints.map((item) => ({ text: `\`${routeName(item)}\``, file: item.file, line: item.line }))),
    section('Tests to run', tests.map((entry) => asEntry({ ...entry, breaks: false }))),
  ].filter(({ items: entries }) => entries.length);
  const limits = [
    ...(change.operation === 'change' ? ['You did not say which lines change, so everything that depends on it is listed. For an exact result, open the file in the change simulator and edit it there.'] : []),
    ...analysis.limitations.filter(({ open, code }) => open && code !== 'UNSPECIFIED_CHANGE').map(({ message }) => message),
    'This comes from reading the code, not from running it.',
  ];
  sections.push(section('What this cannot see', limits.map((text) => ({ text }))));

  const seen = new Set();
  const facts = [codeOf(graph, target, changed)].filter(Boolean);
  for (const item of items.filter((entry) => !entry.isTest)) {
    const { text, from, file, line, snippet } = relationOf(item);
    if (seen.has(text) || facts.length > MAX_FACTS) continue;
    seen.add(text);
    facts.push({ file, start: line, end: line, name: from, text: snippet, relation: { text, from, breaks: item.effect === 'breaking' } });
  }
  return {
    verdict: verdictOf(target, change, { others, tests, endpoints, loadFailures: analysis.loadFailures ?? [], hasCode: changed.length > 0, summary: analysis.summary }),
    about: `${VERBING[change.operation]} ${describe(target)}`,
    sections,
    facts,
    affectedFiles: others.map(({ file }) => file),
  };
}
