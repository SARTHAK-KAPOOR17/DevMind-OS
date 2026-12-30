import fs from 'fs';
import { pathToFileURL } from 'url';
import { scoreRow } from '../src/bugRisk/model.js';
import { loadModel } from '../src/bugRisk/predict.js';
import { L2 } from './learn.js';
import { MEASURES, RULES, average, measureProject } from './metrics.js';
import { inParallel } from './parallel.js';
import { PROJECTS } from './projects.js';

const RESAMPLES = 10000;

export async function loadProjects(folder, names) {
  if (!folder || !fs.existsSync(folder)) throw new Error('Give the folder that holds the clones as the first argument.');
  const projects = await inParallel('build', names, { folder });
  const empty = projects.filter((project) => project.snapshots.length === 0);
  if (empty.length) console.log(`No usable snapshot: ${empty.map((project) => project.project).join(', ')}`);
  return projects.filter((project) => project.snapshots.length > 0);
}

const bestOf = (results) => results.reduce((best, item) => (item.mean.ap > best.mean.ap ? item : best));
const summarise = (name, perProject) => ({ name, perProject, mean: average(perProject) });
const judgeRules = (projects) => Object.entries(RULES).map(([name, score]) => summarise(name, projects.map((project) => measureProject(project, score))));

/** Leave one project out: every number comes from a model that has not seen the project it is judged on. */
export async function crossValidate(projects) {
  const answers = await inParallel('holdOut', projects.map((_, held) => held), { projects });
  const model = summarise(`logistic l2=${L2}`, answers);
  const rules = judgeRules(projects);
  return { model, rules, bestRule: bestOf(rules) };
}

const HEADINGS = { ap: 'avg precision', auc: 'ROC AUC', top20: 'in top 20% files', precision10: 'precision@10', lines20: 'in 20% of lines' };

export function table(rows) {
  const line = (first, cells) => `${first.padEnd(30)}${cells.map((cell) => cell.padStart(18)).join('')}`;
  return [line('', MEASURES.map((name) => HEADINGS[name])), ...rows.map(({ name, mean }) => line(name, MEASURES.map((key) => mean[key].toFixed(3))))].join('\n');
}

function perProjectTable(projects, columns) {
  const line = (cells) => cells.map((cell, index) => (index ? cell.padStart(24) : cell.padEnd(34))).join('');
  return [
    line(['average precision', 'snapshots', ...columns.map((item) => item.name)]),
    ...projects.map((project, row) => line([project.project, String(project.snapshots.length), ...columns.map((item) => item.perProject[row].ap.toFixed(3))])),
  ].join('\n');
}

/** Mean difference over projects, with the middle 95% of what resampling the projects gives. */
export function bootstrap(differences, seed = 17) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const means = Array.from({ length: RESAMPLES }, () => mean(differences.map(() => differences[Math.floor(next() * differences.length)]))).sort((a, b) => a - b);
  return { mean: mean(differences), low: means[Math.floor(0.025 * RESAMPLES)], high: means[Math.ceil(0.975 * RESAMPLES) - 1] };
}

function compare(model, rule) {
  const differences = model.perProject.map((result, index) => result.ap - rule.perProject[index].ap);
  const { mean, low, high } = bootstrap(differences);
  const won = differences.filter((value) => value > 0).length;
  return `Against "${rule.name}": ${mean.toFixed(3)} average precision, 95% interval ${low.toFixed(3)} to ${high.toFixed(3)}, better in ${won} of ${differences.length} projects`;
}

const compareAll = (model, rules) => rules.map((rule) => compare(model, rule)).join('\n');

async function onTraining(folder) {
  const projects = await loadProjects(folder, PROJECTS.training);
  const { model, rules, bestRule } = await crossValidate(projects);
  console.log(`\nLeave one project out, ${projects.length} training projects\n\n${table([model, ...rules])}\n`);
  console.log(`${perProjectTable(projects, [model, bestRule])}\n`);
  console.log(compareAll(model, rules));
}

async function onUnseen(folder, set) {
  const saved = loadModel();
  const projects = await loadProjects(folder, PROJECTS[set]);
  const own = summarise(`model ${saved.version}`, projects.map((project) => measureProject(project, (file) => scoreRow(saved, file.ranks))));
  const rules = judgeRules(projects);
  // The rule to beat was picked on the training projects, not on these.
  const rival = rules.find((rule) => rule.name === saved.crossValidation.bestRule);
  console.log(`\n${projects.length} ${set} projects\n\n${table([own, ...rules])}\n\n${perProjectTable(projects, [own, rival])}\n`);
  console.log(`Best rule in training: "${rival.name}"\n${compareAll(own, rules)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const folder = args.find((arg) => !arg.startsWith('--'));
  const set = ['test', 'confirmation'].find((name) => args.includes(`--${name}`));
  await (set ? onUnseen(folder, set) : onTraining(folder));
}
