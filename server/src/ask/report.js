import path from 'path';
import { inCodeProcess } from '../codeProcess/client.js';
import { listOf, plural } from '../overview/format.js';
import { maskSecrets } from '../overview/secrets.js';
import { codePartsOf } from '../services/codeParts.js';
import { listProjectFiles, readText } from '../twin/impact/sourceFiles.js';
import { answerQuestion } from './answer.js';
import { passagesOf } from './projectIndex.js';

const MAX_ITEMS = 12;
const MAX_COMMANDS = 10;
/** What a project is for stands at the start of its README. */
const README_START = 20_000;
const INTRODUCTION = 'What is this project for, who uses it, and what can they do with it?';

/** What the overview does not hold, read from the files. Runs in the code process. */
export function factsOf(root) {
  const files = listProjectFiles(root);
  const read = (file) => readText(path.join(root, file));
  const described = () => {
    try {
      const { description } = JSON.parse(read('package.json'));
      return typeof description === 'string' && description.trim().split(/\s+/).length >= 3 ? { text: maskSecrets(description.trim()).slice(0, 600), file: 'package.json' } : null;
    } catch {
      return null;
    }
  };
  const readme = files.find((file) => /^readme(?:\.(?:md|txt|rst))?$/i.test(file));
  const commands = files
    .filter((file) => /^(?:[^/]+\/)?package\.json$/.test(file))
    .sort((a, b) => a.split('/').length - b.split('/').length)
    .flatMap((file) => {
      try {
        const folder = path.posix.dirname(file);
        return Object.entries(JSON.parse(read(file)).scripts ?? {})
          .filter(([name, script]) => typeof script === 'string' && !/^(?:pre|post)/.test(name))
          .map(([name, script]) => ({ text: `\`npm ${folder === '.' ? '' : `--prefix ${folder} `}run ${name}\`: ${maskSecrets(script).slice(0, 160)}`, file }));
      } catch {
        return [];
      }
    });
  const compose = files.find((file) => /^(?:docker-)?compose\.ya?ml$/.test(file));
  if (compose) commands.push({ text: '`docker compose up`: starts everything in containers', file: compose });
  const about = (files.includes('package.json') ? described() : null) ?? (readme ? firstParagraph(read(readme).slice(0, README_START), readme) : null);
  return { about, commands, parts: codePartsOf(root) };
}

/** The first text of a README that describes the project. Text after the installation starts is about other things. */
function firstParagraph(text, file) {
  // Comments and tags go, but the line breaks inside them stay, so that the numbers of the lines are right.
  const lines = text.replace(/<!--[\s\S]*?-->|<\/?[a-z][^>]*>/gi, (tag) => tag.replace(/[^\n]/g, '')).split('\n').map((line) => line.trim());
  let isCode = false;
  for (let index = 0; index < lines.length; index++) {
    if (/^(?:```|~~~)/.test(lines[index])) isCode = !isCode;
    if (isCode) continue;
    if (/^#+\s.*\b(?:install|installation|getting started|quick ?start|usage|set ?up|run|running|sponsors?|contents)\b/i.test(lines[index])) return null;
    if (/^(?:$|[#>|*+=`~!-]|\[!?\[|\d+\.|\.\.)/.test(lines[index])) continue;
    let end = index;
    while (lines[end + 1] && !/^(?:[#>|=]|```|---)/.test(lines[end + 1])) end++;
    const paragraph = lines.slice(index, end + 1).join(' ').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
    if (paragraph.split(' ').length >= 5 && /[.!?]$/.test(paragraph)) return { text: maskSecrets(paragraph).slice(0, 600), file, line: index + 1 };
    index = end;
  }
  return null;
}

const ACCESS = { checked: 'needs sign-in', inside: 'its code looks at who is signed in', public: 'usually open to everybody', open: 'no sign-in check found' };
const PARTS = [
  ['route', 'API endpoints'], ['controller', 'Functions that answer requests'], ['middleware', 'Middleware'], ['component', 'React components'], ['hook', 'React hooks'],
  ['model', 'Database models'], ['class', 'Classes'], ['interface', 'Interfaces'], ['function', 'Functions'], ['method', 'Methods'], ['socketEvent', 'Live messages'],
];

const section = (title, text, items = [], hidden = 0) => ({ title, text: text || null, items: items.slice(0, MAX_ITEMS), more: Math.max(0, items.length - MAX_ITEMS) + hidden });

/** A report on the whole project. Every line comes from its files, so it is the same with and without the AI model. */
export function buildReport(overview, { about, commands, parts }) {
  const { architecture, featureMap, health } = overview;
  const layerOf = new Map(architecture.layers.flatMap((layer) => layer.boxes.map((box) => [box.id, layer.title])));
  const between = new Map();
  for (const { from, to, count } of architecture.links) {
    const [user, used] = [layerOf.get(from), layerOf.get(to)];
    if (user && used && user !== used) between.set(`${user} → ${used}`, (between.get(`${user} → ${used}`) ?? 0) + count);
  }
  const uses = featureMap.features.flatMap((feature) => feature.uses.map((use) => ({ ...use, feature: feature.name })));
  const weak = health.checks.filter((check) => check.status === 'bad' || check.status === 'warning').sort((a, b) => b.maxPoints - b.points - (a.maxPoints - a.points));

  // An endpoint is known by its full address, which the file it stands in does not show.
  const examplesOf = (kind) => (kind === 'route' && featureMap.source === 'requests' ? uses.map((use) => `${use.method} ${use.path}`) : parts[kind].places.map(({ name }) => name)).slice(0, 4);

  return [
    section('What it is', overview.summary, [
      ...(about ? [about] : []),
      ...(overview.stack.length ? [{ text: `Built with ${listOf(overview.stack)}.` }] : []),
      { text: `${overview.facts.map(({ label, value }) => `${label}: ${typeof value === 'number' ? value.toLocaleString('en-US') : value}`).join(' · ')}` },
    ]),
    section('How to run it', commands.length ? null : 'No start commands were found.', commands.slice(0, MAX_COMMANDS), Math.max(0, commands.length - MAX_COMMANDS)),
    section('Settings it needs', null, architecture.settings.map(({ name, files }) => ({ text: `\`${name}\``, file: files[0] }))),
    section('How it is built', 'From what people see down to the data. The folders of each layer:', architecture.layers.map((layer) => ({
      text: `**${layer.title}**: ${layer.boxes.slice(0, 5).map((box) => `${box.folder || box.name} (${plural(box.count, box.unit)})`).join(', ')}${layer.boxes.length > 5 ? ` and ${layer.boxes.length - 5} more` : ''}`,
    }))),
    section('How the layers use each other', null, [...between].sort((a, b) => b[1] - a[1]).map(([pair, count]) => ({ text: `${pair}: ${plural(count, 'connection')}` }))),
    section('Screens', null, architecture.screens.map(({ path: address, component, file, guard, requests }) => ({
      text: `\`${address}\` shows ${component}${guard ? `, protected by ${guard}` : ''}${requests.length ? `, and calls ${requests.slice(0, 4).map((request) => `\`${request}\``).join(', ')}${requests.length > 4 ? ` and ${requests.length - 4} more` : ''}` : ''}`,
      file,
    }))),
    section(featureMap.source === 'requests' ? 'What it can do' : 'Main parts', null, uses.map((use) => ({
      text: `**${use.feature}**: \`${`${use.method} ${use.path}`.trim()}\`${use.data?.length ? `, works with ${listOf(use.data)}` : ''}${ACCESS[use.access] ? `, ${ACCESS[use.access]}` : ''}`,
      file: use.file,
      line: use.line,
    }))),
    section('Data', null, architecture.tables.map(({ name, file, line, fields, moreFields, links }) => ({
      text: `**${name}**: ${fields.map((field) => field.name).join(', ')}${moreFields ? ` and ${moreFields} more` : ''}${links.length ? `. Belongs with ${listOf([...new Set(links.map((link) => link.to))])}` : ''}`,
      file,
      line,
    }))),
    section('Live messages', null, architecture.messages.map(({ name }) => ({ text: `\`${name}\`` }))),
    section('Parts of the code', 'Tests are not counted.', PARTS.filter(([kind]) => parts[kind]).map(([kind, label]) => ({
      text: `**${label}: ${parts[kind].count.toLocaleString('en-US')}**, for example ${examplesOf(kind).map((name) => `\`${name}\``).join(', ')}`,
      file: parts[kind].places[0].file,
      line: parts[kind].places[0].line,
    }))),
    section('Health', health.score === null ? 'There is not enough code to grade.' : `Grade ${health.grade}, ${health.score} of 100 points. ${health.verdict.title}.`, [
      ...(health.verdict?.reasons ?? []).map((text) => ({ text })),
      ...weak.map((check) => ({ text: `**${check.label}**: ${check.measured}`, file: check.places[0]?.file, line: check.places[0]?.line })),
    ]),
    section('Files to handle with care', null, overview.riskyFiles.map(({ path: file, reasons }) => ({ text: listOf(reasons), file }))),
    section('What this report cannot see', overview.limits.join(' ')),
  ].filter(({ text, items }) => text || items.length);
}

/** Kept with the overview of a scan, so that only its first report has to read the code. */
const known = new WeakMap();
function knownFacts(root, overview) {
  if (!known.has(overview)) {
    const facts = inCodeProcess('reportFacts', [root]);
    known.set(overview, facts);
    facts.catch(() => known.delete(overview));
  }
  return known.get(overview);
}

/** With `write`, the AI model adds an introduction from the best passages. Without it, nothing leaves the server. */
export async function reportAnswer(root, overview, question, { write }) {
  const introduction = write ? answerQuestion(passagesOf(root), INTRODUCTION, { root, write }) : null;
  const [facts, written] = await Promise.all([knownFacts(root, overview), introduction]);
  const hasText = Boolean(written?.answer && written.answerable);
  return {
    question,
    understoodAs: null,
    answer: hasText ? written.answer : null,
    answerable: write ? true : null,
    sources: hasText ? written.sources : [],
    missing: [],
    model: hasText ? written.model : null,
    notice: write && written.notice ? 'The AI model could not write an introduction this time. The report below comes from the code itself.' : null,
    reading: hasText ? written.reading : null,
    report: buildReport(overview, facts),
  };
}
