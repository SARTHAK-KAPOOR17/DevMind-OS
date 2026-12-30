import assert from 'assert';
import childProcess, { execFileSync } from 'child_process';
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { DAY, FEATURES, describeFiles, isSourcePath, percentileRanks } from '../bugRisk/features.js';
import { isFixMessage, readCommits, runGit } from '../bugRisk/history.js';
import { loadModel, rankFiles } from '../bugRisk/predict.js';
import { scoreRow } from '../bugRisk/model.js';
import { takeSnapshot } from '../../ml/dataset.js';
import { fitLogistic, trainingRows } from '../../ml/learn.js';
import { measure } from '../../ml/metrics.js';

let passed = 0;
const failed = [];
const test = async (name, run) => {
  try {
    await run();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
};

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bugrisk-'));
const START = Date.UTC(2024, 0, 1);
const day = (number) => START + number * DAY;

const git = (cwd, args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

/** A bare repository whose commits are written in one go, each on the given day. `from` and `merge` name earlier marks. */
function makeRepository(name, commits) {
  const directory = path.join(temporary, name);
  git(temporary, ['init', '--bare', '-q', '-b', 'main', directory]);
  append(directory, commits);
  return directory;
}

function append(directory, commits, parent) {
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const stream = commits.map((commit, index) => {
    const who = `${commit.author ?? 'Ada'} <a@example.com> ${day(commit.day) / 1000} +0000`;
    return [
      `commit refs/heads/${commit.branch ?? 'main'}\n`,
      commit.mark ? `mark :${commit.mark}\n` : '',
      `author ${who}\ncommitter ${who}\n`,
      data(commit.message),
      commit.from ? `from :${commit.from}\n` : index === 0 && parent ? `from ${parent}\n` : '',
      commit.merge ? `merge :${commit.merge}\n` : '',
      Object.entries(commit.files ?? {}).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`).join(''),
      '\n',
    ].join('');
  });
  git(directory, ['fast-import', '--quiet'], stream.join(''));
}

const code = (version, lines = 5) => Array.from({ length: lines }, (_, index) => `const value${index} = ${version};`).join('\n');

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

console.log('Messages');
await test('bug fixes are recognised', () => {
  for (const subject of [
    'fix(router): keep an empty segment of a route (#5766)',
    'fix!: drop the socket after a timeout',
    'Fixed a crash when the header is missing',
    'Fix Update Notice banner',
    'res.send: fix ETag for empty bodies',
    'Hotfix for the login loop',
    'Regression in cookie parsing',
    'Closes a bug with repeated query parameters',
  ]) assert.ok(isFixMessage(subject), subject);
});
await test('other work, and fixes of things that are not bugs, are not', () => {
  for (const subject of [
    'fix(docs): update links to use https',
    'fix(deps): qs@^6.14.0',
    'fix: typo in the README',
    'Fix lint errors',
    'fix flaky test on Windows',
    'fix(types): export ParsedJSONValue',
    'fix: type errors with TypeScript 6',
    'chore: fix typo',
    'docs: explain the crash handler',
    'ci: fix the release workflow',
    'feat: add a debug prefix',
    'Revert "fix(proxy): keep the body readable"',
    'Add fixtures for the parser',
  ]) assert.ok(!isFixMessage(subject), subject);
});

console.log('History');
const odd = makeRepository('odd', [
  { day: 0, mark: 1, message: 'Start', files: { 'start.js': code(0) } },
  { day: 1, mark: 2, message: 'Add files with odd names', files: { 'src/my file.js': code(1), 'src/übersicht.js': code(1) } },
  { day: 2, mark: 3, branch: 'side', from: 2, message: 'fix: crash on empty input', files: { 'src/my file.js': code(2) } },
  { day: 3, mark: 4, message: 'Other work', files: { 'start.js': code(3) } },
  { day: 4, from: 4, merge: 3, message: 'Merge the fix', files: { 'src/my file.js': code(2) } },
]);
await test('names with spaces and umlauts survive, merges and the first commit are left out', async () => {
  const commits = await readCommits(odd);
  assert.deepStrictEqual(commits.map((commit) => commit.files), [['start.js'], ['src/my file.js'], ['src/my file.js', 'src/übersicht.js']]);
  assert.deepStrictEqual(commits.map((commit) => commit.isFix), [false, true, false]);
  assert.deepStrictEqual([commits[1].time, commits[1].author, commits[1].subject], [day(2), 'Ada', 'fix: crash on empty input']);
});
await test('since and until cut the history', async () => {
  const commits = await readCommits(odd, { since: day(2), until: day(2) });
  assert.deepStrictEqual(commits.map((commit) => commit.subject), ['fix: crash on empty input']);
});
await test('the cut of a shallow clone does not look like a change to every file', async () => {
  const full = makeRepository('full', [
    { day: 0, message: 'Start', files: { 'a.js': code(0), 'b.js': code(0), 'c.js': code(0) } },
    ...[1, 2, 3].map((number) => ({ day: number, message: `Change ${number}`, files: { 'a.js': code(number) } })),
  ]);
  const shallow = path.join(temporary, 'shallow');
  git(temporary, ['clone', '-q', '--bare', '--depth', '2', pathToFileURL(full).href, shallow]);
  assert.ok(git(shallow, ['log', '--name-only', '--format=']).includes('c.js'), 'Git itself lists every file at the cut');
  assert.deepStrictEqual((await readCommits(shallow)).map((commit) => [commit.subject, commit.files]), [['Change 3', ['a.js']]]);
});

await test('a message made to look like the start of another commit hides nothing', async () => {
  const forged = makeRepository('forged', [
    { day: 0, message: 'Start', files: { 'a.js': code(0) } },
    { day: 1, message: `\x01\x01${'a'.repeat(40)}`, files: { 'a.js': code(1) } },
    { day: 2, message: 'fix: crash', files: { 'a.js': code(2) } },
  ]);
  assert.deepStrictEqual((await readCommits(forged)).map((commit) => commit.files), [['a.js'], ['a.js']]);
});
await test('a git that ends early is an error, not a crash', async () => {
  const plain = path.join(temporary, 'plain');
  fs.mkdirSync(plain);
  await assert.rejects(runGit(plain, ['cat-file', '--batch'], { input: `${'0'.repeat(40)}\n`.repeat(200000) }));
  await assert.rejects(runGit(path.join(temporary, 'missing'), ['status']));
});
await test('git is never started inside the repository', async () => {
  const real = childProcess.execFile;
  const calls = [];
  childProcess.execFile = (file, args, options, done) => {
    calls.push({ args, options });
    return real(file, args, options, done);
  };
  syncBuiltinESMExports();
  try {
    await readCommits(odd);
    await takeSnapshot(odd, await readCommits(odd), day(10));
  } finally {
    childProcess.execFile = real;
    syncBuiltinESMExports();
  }
  assert.ok(calls.length >= 3);
  for (const { args, options } of calls) assert.deepStrictEqual([options.cwd, args[0]], [undefined, `--git-dir=${odd}`]);
});

console.log('Features');
await test('equal values share the average rank', () => {
  assert.deepStrictEqual(percentileRanks([10, 20, 20, 30]), [0, 0.5, 0.5, 1]);
  assert.deepStrictEqual(percentileRanks([0, 0, 0, 9]), [1 / 3, 1 / 3, 1 / 3, 1]);
  assert.deepStrictEqual(percentileRanks([4]), [0.5]);
});
await test('only source files are described', () => {
  for (const file of ['src/a.ts', 'lib/b.py', 'pkg/c.go', 'App.vue', 'src/settings.py']) assert.ok(isSourcePath(file), file);
  for (const file of [
    'README.md', 'test/a.js', 'src/a.test.ts', 'pkg/a_test.go', 'src/FooTest.java', 'spec/a_spec.rb', 'tests/x.py', 'conftest.py',
    'types/a.d.ts', 'vite.config.ts', '.eslintrc.cjs', 'vendor/a.go', 'node_modules/a/index.js', 'dist/a.js', 'a.min.js', 'api/a_pb2.py', 'app/migrations/0001.py',
  ]) assert.ok(!isSourcePath(file), file);
  const described = describeFiles({
    files: [{ path: 'gen.go', text: '// Code generated by protoc. DO NOT EDIT.\npackage a' }, { path: 'packed.js', text: 'var a=1;'.repeat(2000) }, { path: 'kept.js', text: code(1) }],
    commits: [],
  });
  assert.deepStrictEqual(described.map((file) => file.path), ['kept.js']);
});
await test('a huge line is dealt with quickly', () => {
  const huge = ['code generated '.repeat(70000), `// auto-generated ${'x'.repeat(1024 * 1024)}`, `${' '.repeat(1024 * 1024)}if`];
  const started = performance.now();
  for (const text of huge) assert.deepStrictEqual(describeFiles({ files: [{ path: 'a.js', text }], commits: [] }), []);
  // Short lines around it bring the average down, so only the longest-line check stands in the way.
  describeFiles({ files: [{ path: 'a.js', text: `${'x\n'.repeat(20000)}${huge[0]}` }], commits: [] });
  assert.ok(performance.now() - started < 500, `${Math.round(performance.now() - started)} ms`);
});
const commit = (number, files, more = {}) => ({ hash: String(number), time: day(number), author: 'Ada', subject: '', isFix: false, files, ...more });
const pair = [{ path: 'a.js', text: 'if (a) {\n  for (;;) {\n    if (b && c) {}\n  }\n}' }, { path: 'b.js', text: code(1) }];
await test('commits after the chosen time, older than two years or touching many files do not count', () => {
  const past = [commit(500, ['a.js', 'b.js']), commit(890, ['a.js'], { isFix: true })];
  const noise = [
    commit(1, ['a.js']),
    commit(895, ['a.js', ...Array.from({ length: 30 }, (_, index) => `many${index}.js`)]),
    commit(901, ['a.js', 'b.js'], { isFix: true }),
  ];
  const [a, b] = describeFiles({ files: pair, commits: [...past, ...noise], now: day(900) });
  assert.deepStrictEqual(describeFiles({ files: pair, commits: past, now: day(900) }), [a, b]);
  assert.deepStrictEqual([a.raw.commits, a.raw.recentCommits, a.raw.fixes], [2, 1, 1]);
  near(a.raw.weightedChanges, 0.5 ** (400 / 90) + 0.5 ** (10 / 90));
  assert.deepStrictEqual([a.raw.lines, a.raw.complexity, b.raw.complexity], [5, 1 + 2 + 3 + 3, 0]);
  assert.deepStrictEqual([a.ranks.commits, b.ranks.commits], [1, 0]);
  assert.deepStrictEqual(Object.keys(a.ranks), FEATURES);
});

console.log('Snapshots');
const names = Array.from({ length: 22 }, (_, index) => `src/file${index}.js`);
const busy = makeRepository('busy', [
  { day: 0, message: 'Start', files: Object.fromEntries(names.map((name) => [name, code(0)])) },
  ...Array.from({ length: 40 }, (_, index) => ({ day: index + 1, message: 'Work', files: { [names[index % 8]]: code(index + 1) } })),
  ...names.slice(0, 5).map((name, index) => ({ day: 60 + index, message: 'fix: wrong total', files: { [name]: code(100) } })),
]);
await test('nothing from after the snapshot reaches its features, only its labels', async () => {
  const before = await takeSnapshot(busy, await readCommits(busy), day(50));
  assert.deepStrictEqual(before.files.filter((file) => file.label).map((file) => file.path).sort(), names.slice(0, 5));
  const head = git(busy, ['rev-parse', 'main']).trim();
  append(busy, Array.from({ length: 10 }, (_, index) => ({ day: 70 + index, author: 'Zed', message: 'fix: crash', files: { [names[20]]: code(index, 500), [names[21]]: code(index), 'src/new.js': code(1) } })), head);
  const after = await takeSnapshot(busy, await readCommits(busy), day(50));
  assert.strictEqual(after.commit, before.commit);
  assert.deepStrictEqual(after.files.map(({ label, ...file }) => file), before.files.map(({ label, ...file }) => file));
  assert.strictEqual(after.files.filter((file) => file.label).length, 7);
});

console.log('Ranking');
const many = Array.from({ length: 30 }, (_, index) => ({ path: `src/m${String(index).padStart(2, '0')}.js`, text: code(1, 10 + index) }));
many.push({ path: 'src/hot.js', text: code(1, 620) }, { path: 'src/old.js', text: code(1, 3000) });
const work = [
  ...Array.from({ length: 30 }, (_, index) => commit(600 + index, [many[index].path])),
  ...Array.from({ length: 14 }, (_, index) => commit(880 + index, ['src/hot.js'], { isFix: index >= 9 })),
];
const twoYears = { files: many, commits: work, since: day(100), now: day(900) };
await test('too little history is said so', () => {
  assert.strictEqual(rankFiles(twoYears).enoughHistory, true);
  assert.strictEqual(rankFiles({ ...twoYears, commits: work.slice(0, 29) }).enoughHistory, false);
  assert.strictEqual(rankFiles({ ...twoYears, files: many.slice(0, 19) }).enoughHistory, false);
  assert.strictEqual(rankFiles({ ...twoYears, commits: work.map((item) => ({ ...item, isFix: false })) }).enoughHistory, false);
  const recent = work.map((item, index) => ({ ...item, time: day(899 - index) }));
  assert.strictEqual(rankFiles({ ...twoYears, commits: recent, since: day(721) }).enoughHistory, false);
  assert.strictEqual(rankFiles({ ...twoYears, commits: recent, since: day(720) }).enoughHistory, true);
});
const hotIn = (more) => rankFiles({ ...twoYears, ...more }).files.find((file) => file.path === 'src/hot.js');
await test('the busy file comes first, with real numbers as reasons', () => {
  const { version, files } = rankFiles(twoYears);
  assert.strictEqual(version, '0.1.0');
  const hot = hotIn();
  assert.strictEqual(hot.level, 'high');
  assert.deepStrictEqual([...hot.reasons].sort(), ['620 lines', 'changed 14 times in 2 years, 5 times to fix a bug', 'changed 14 times in the last 90 days']);
  assert.ok(files.every((file, index) => index === 0 || file.score <= files[index - 1].score));
  assert.deepStrictEqual(['high', 'medium', 'low'].map((level) => files.filter((file) => file.level === level).length), [4, 7, 21]);
});
await test('a shorter history is named, and the counts are those of the period named', () => {
  // 7 months and a little: the commit from the little is older than the period named, so it is not counted.
  const commits = [...work, commit(682, ['src/hot.js'])];
  assert.ok(hotIn({ commits, since: day(680) }).reasons.includes('changed 14 times in the last 7 months, 5 times to fix a bug'));
  assert.ok(hotIn({ commits, since: day(100) }).reasons.includes('changed 15 times in 2 years, 5 times to fix a bug'));
  const short = hotIn({ since: day(880) }).reasons;
  assert.ok(short.includes('changed 14 times in the last 20 days, 5 times to fix a bug') && short.includes('changed 14 times in the last 20 days'), short.join('; '));
});
await test('a file nobody touched in two years is never high', () => {
  const model = { ...loadModel(), intercept: 0, mean: FEATURES.map(() => 0.5), scale: FEATURES.map(() => 1), weights: FEATURES.map((name) => (name === 'lines' ? 5 : 0)) };
  const [first] = rankFiles({ ...twoYears, model }).files;
  assert.deepStrictEqual([first.path, first.level, first.reasons], ['src/old.js', 'medium', ['3000 lines']]);
});

console.log('Learning and measuring');
const example = [
  { snapshots: [{ files: Array.from({ length: 200 }, (_, index) => ({ ranks: FEATURES.map((_, j) => ((index * (j + 3)) % 200) / 199), label: index % 3 === 0 ? 1 : 0 })) }] },
];
await test('training gives the same model every time', () => {
  const rows = trainingRows(example);
  const model = fitLogistic(rows);
  assert.deepStrictEqual(model, fitLogistic(rows));
  assert.ok(rows.rows.every((row) => Number.isFinite(scoreRow(model, row))));
});
await test('the measures match values worked out by hand', () => {
  const result = measure([0.9, 0.8, 0.7, 0.6], [1, 0, 1, 0], [10, 10, 10, 70]);
  near(result.ap, (1 + 2 / 3) / 2);
  near(result.auc, 3 / 4);
  near(result.top20, 1 / 2);
  near(result.precision10, 2 / 4);
  near(result.lines20, 1 / 2);
});
await test('tied scores give the average over their orders', () => {
  const result = measure([1, 1], [0, 1], [30, 10]);
  near(result.ap, 0.75);
  near(result.auc, 0.5);
  near(result.top20, 0.5);
  near(result.lines20, 0.2);
});

fs.rmSync(temporary, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
