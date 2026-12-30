import assert from 'assert';
import childProcess from 'child_process';
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import path from 'path';
import { pathToFileURL } from 'url';
import threads from 'worker_threads';
import { base, finish, folder, names, project, publish, source, temporary, test, usual, writeFiles } from './bugRiskHub.js';

/** Counts the Git processes and worker threads alive at the same time. */
const count = { git: 0, mostGit: 0, workers: 0, mostWorkers: 0 };
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = realSpawn(...args);
  count.mostGit = Math.max(count.mostGit, ++count.git);
  child.on('exit', () => count.git--);
  return child;
};
threads.Worker = class extends threads.Worker {
  constructor(...args) {
    super(...args);
    count.mostWorkers = Math.max(count.mostWorkers, ++count.workers);
    this.on('exit', () => count.workers--);
  }
};
syncBuiltinESMExports();

const { bugRiskOf } = await import('../bugRisk/bugRiskService.js');
const { assessInWorker } = await import('../bugRisk/assess.js');

const scanned = writeFiles(path.join(temporary, 'scanned'), Object.fromEntries(names.map((name, index) => [name, source(10 + index * 3)])));
const options = { base, folder };

/** Asks for all of them over and over, as their pages would, until none is being checked. */
async function askAll(projects, more) {
  for (let tries = 0; tries < 600; tries++) {
    const answers = projects.map((item) => bugRiskOf(item, undefined, { ...options, ...more }));
    if (answers.every((answer) => !answer.isChecking)) return answers;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The checks did not end');
}

console.log('Load');
const original = publish('p0', usual());
const many = Array.from({ length: 30 }, (_, index) => {
  if (index) fs.cpSync(original, path.join(path.dirname(original), `p${index}.git`), { recursive: true });
  return project(`p${index}`, scanned);
});
await test('thirty projects at once all get ready, with few processes', async () => {
  const answers = await askAll(many);
  assert.deepStrictEqual(answers.map((answer) => answer.state), many.map(() => 'ready'));
  assert.ok(count.mostGit <= 6, `${count.mostGit} Git processes`);
  assert.strictEqual(count.mostWorkers, 2);
});
await test('a result being checked is never thrown out, however many there are', async () => {
  const some = many.slice(0, 6).map((item) => ({ ...item, analysis: { ...item.analysis, scannedAt: new Date().toISOString() } }));
  let answers;
  for (let tries = 0; tries < 600; tries++) {
    answers = some.map((item) => bugRiskOf(item, undefined, { ...options, maxResults: 2 }));
    // Once a check is over its result may be forgotten, and is then simply asked for again.
    if (answers.some((answer) => answer.state === 'ready')) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(answers.some((answer) => answer.state === 'ready'), 'nobody got a result');
});

const paths = Array.from({ length: 3000 }, (_, index) => `src/part${index % 60}/file${index}.js`);
publish('large', [
  { age: 700, files: Object.fromEntries(paths.map((file, index) => [file, source(5 + (index % 40))])) },
  ...Array.from({ length: 60 }, (_, index) => ({ age: 400 - index * 6, message: index % 5 === 0 ? 'fix: wrong total' : 'Work', files: { [paths[index % 25]]: source(index + 8) } })),
]);
const large = writeFiles(path.join(temporary, 'large'), Object.fromEntries(paths.map((file, index) => [file, source(5 + (index % 40))])));
await test('the server keeps answering while a large project is assessed', async () => {
  // Longest time between two turns of the event loop, beyond the wait asked for.
  let last = performance.now();
  let longest = 0;
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last - 10);
    last = performance.now();
  }, 10);
  const [answer] = await askAll([project('large', large)]);
  clearInterval(beat);
  assert.strictEqual(answer.state, 'ready');
  assert.ok(longest < 100, `blocked for ${Math.round(longest)} ms`);
});

console.log('Workers');
const workerFile = (name, code) => {
  fs.writeFileSync(path.join(temporary, name), code);
  return pathToFileURL(path.join(temporary, name));
};
await test('a worker that dies is an ordinary failure', async () => {
  await assert.rejects(assessInWorker({}, { worker: workerFile('exit.mjs', 'process.exit(3);') }), /code 3/);
  await assert.rejects(assessInWorker({}, { worker: workerFile('throw.mjs', "throw new Error('Broken on purpose');") }), /Broken on purpose/);
  await assert.rejects(assessInWorker({}, { worker: workerFile('full.mjs', 'const kept = []; for (;;) kept.push(new Array(1e5).fill(1.5));'), memoryLimit: 64 }), /memory/i);
  await assert.rejects(assessInWorker({}, { worker: workerFile('stuck.mjs', 'for (;;);'), assessLimit: 200 }), /took longer/);
  const [answer] = await askAll([project('p1', scanned, { scannedAt: new Date(0).toISOString() })], { worker: workerFile('dies.mjs', 'process.exit(1);') });
  assert.strictEqual(answer.state, 'unavailable');
  assert.strictEqual(count.workers, 0);
});
await test('a project too large to rank does not have its history downloaded again', async () => {
  const mark = path.join(folder, 'me_p2.git', 'mark');
  fs.writeFileSync(mark, '');
  const [answer] = await askAll([project('p2', scanned, { scannedAt: new Date(0).toISOString() })], { worker: workerFile('endless.mjs', 'for (;;);'), assessLimit: 200 });
  assert.strictEqual(answer.state, 'unavailable');
  assert.ok(fs.existsSync(mark), 'the clone was replaced');
});

await finish();
