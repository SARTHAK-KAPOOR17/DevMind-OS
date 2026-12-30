import fs from 'fs';
import { FEATURES } from '../src/bugRisk/features.js';
import { crossValidate, loadProjects, table } from './evaluate.js';
import { L2, fit } from './learn.js';
import { PROJECTS } from './projects.js';

const VERSION = '0.1.0';
const MODEL_FILE = new URL('../src/bugRisk/model.json', import.meta.url);

const projects = await loadProjects(process.argv[2], PROJECTS.training);
const { model: validated, rules, bestRule } = await crossValidate(projects);
const model = fit(projects);
const snapshots = projects.flatMap((project) => project.snapshots);
fs.writeFileSync(
  MODEL_FILE,
  `${JSON.stringify(
    {
      version: VERSION,
      features: FEATURES,
      l2: L2,
      ...model,
      trainingProjects: projects.map(({ project, head }) => ({ project, head })),
      snapshots: snapshots.length,
      files: snapshots.reduce((sum, snapshot) => sum + snapshot.files.length, 0),
      crossValidation: {
        bestRule: bestRule.name,
        results: Object.fromEntries([validated, ...rules].map(({ name, mean }) => [name, mean])),
      },
    },
    null,
    2
  )}\n`
);
console.log(table([validated, ...rules]));
console.log(FEATURES.map((name, index) => `${name.padEnd(18)}${model.weights[index].toFixed(3)}`).join('\n'));
