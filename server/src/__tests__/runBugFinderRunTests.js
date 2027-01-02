import assert from 'assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { block, fakeClock, finish, isSecondCheck, isSecondSearch, network, standIn, temporary, test, until, onTestDatabase, writeScan } from './bugFinderShared.js';

/** Runs, the store and the API. It creates and deletes accounts, so it only ever uses TEST_DATABASE_URL. */
onTestDatabase();
process.chdir(temporary);

const { prisma } = await import('../config/database.js');
const { env } = await import('../config/env.js');
const { createBugFinder } = await import('../bugFinder/runner.js');
const store = await import('../bugFinder/store.js');
const { GeminiError } = await import('../ask/gemini.js');
const { AuthService } = await import('../services/auth.service.js');
const { errorHandler } = await import('../middleware/error.middleware.js');
const { default: apiRoutes } = await import('../routes/index.js');

const stamp = Date.now();
let made = 0;
const account = () => prisma.user.create({ data: { email: `bugs-${stamp}-${made++}@test.local`, name: 'Tester' } });

const FILES = {
  'src/orders.js': `${block('create', 30, ['input.total.x = 1; // BUG_crash'])}\n${block('cancel', 20)}\n`,
  'src/users.js': `${block('login', 30, ['run(input.query); // BUG_security'])}\n`,
  'src/safe.js': `${block('safe', 12, ['guard(input); // BUG_crash REFUTE'])}\n`,
};
const RANKED = ['src/users.js', 'src/orders.js', 'src/safe.js'];
let scans = 0;
const analysisOf = (name, root) => ({
  owner: 'me',
  name,
  fullName: `me/${name}`,
  cloneUrl: 'https://github.com/me/shop.git',
  scratchDir: root,
  scannedAt: new Date(stamp + scans++ * 1000).toISOString(),
});
async function projectFor(user, files = FILES, name = 'shop') {
  const root = writeScan(user.id, 'me', name, files);
  const analysis = analysisOf(name, root);
  const row = await prisma.repositoryHistory.create({ data: { userId: user.id, fullName: analysis.fullName, repoName: name, owner: 'me', repoUrl: analysis.cloneUrl, analysisData: analysis } });
  return { historyId: row.id, userId: user.id, analysis };
}
const rescanned = (project) => ({ ...project, analysis: { ...project.analysis, scannedAt: analysisOf('x', '').scannedAt } });

/** A bug finder of its own with a signed-in person who agreed. */
async function setUp({ files, model = standIn(), ranked = RANKED } = {}) {
  const user = await account();
  const project = await projectFor(user, files);
  const events = [];
  const clock = fakeClock();
  const finder = createBugFinder({
    generate: (request) => model(request),
    clock,
    risk: () => ({ state: 'ready', files: ranked.map((file) => ({ path: file })) }),
    publish: (userId, event, data) => events.push({ userId, event, data }),
  });
  await store.saveConsent(user.id, project.historyId, true);
  const start = (which = project) => finder.start({ userId: user.id }, which);
  const done = () => finder.finished(user.id, project.historyId);
  const view = (which = project) => finder.view(user, which);
  const run = async (which = project) => {
    await start(which);
    await done();
    return view(which);
  };
  return { user, project, events, clock, finder, model, start, done, view, run };
}

console.log('A run');
await test('finds, confirms and sorts by severity, riskiest file first, with events about the project', async () => {
  const { run, events, project, user } = await setUp();
  const view = await run();
  assert.deepStrictEqual([view.state, view.basis, view.fileCount, view.progress.checked, view.progress.total, view.progress.failed], ['done', 'risk', 3, 3, 3, 0]);
  assert.deepStrictEqual(view.bugs.map((item) => [item.file, item.severity]), [['src/users.js', 'critical'], ['src/orders.js', 'serious']]);
  assert.strictEqual(view.bugs[0].line, 2);
  // The first ones are sent at once, so their order among each other is open; the plan is what counts.
  assert.strictEqual(events.find((item) => item.data.progress?.current)?.data.progress.current.file, 'src/users.js');
  assert.ok(events.every((item) => item.userId === user.id && item.data.projectId === project.historyId));
  assert.strictEqual(events.filter((item) => item.event === 'bugs:found').length, 2);
  assert.strictEqual(events.at(-1).data.state, 'done');
});
await test('only the quoted line of the code is stored', async () => {
  const { run, user } = await setUp();
  await run();
  const rows = await prisma.bugPartCheck.findMany({ where: { userId: user.id } });
  assert.strictEqual(rows.length, 3);
  assert.ok(!JSON.stringify(rows).includes('input.step'));
});
await test('unchanged parts are never sent again, not after a new scan or a restart, and results move with the lines', async () => {
  const setup = await setUp();
  const first = await setup.run();
  const sent = setup.model.requests.length;
  await setup.run(rescanned(setup.project));
  const after = createBugFinder({ generate: setup.model, publish: () => {}, risk: () => ({ state: 'ready', files: RANKED.map((file) => ({ path: file })) }) });
  await after.view(setup.user, setup.project);
  await after.finished(setup.user.id, setup.project.historyId);
  assert.strictEqual((await after.view(setup.user, setup.project)).bugs.length, 2);
  assert.strictEqual(setup.model.requests.length, sent);

  const file = path.join(setup.project.analysis.scratchDir, 'src/users.js');
  fs.writeFileSync(file, `\n\n\n${fs.readFileSync(file, 'utf8')}`);
  const moved = await setup.run(rescanned(setup.project));
  assert.strictEqual(setup.model.requests.length, sent);
  assert.deepStrictEqual([moved.bugs[0].line, moved.bugs[0].id], [first.bugs[0].line + 3, first.bugs[0].id]);
});
await test('results of parts that are gone disappear', async () => {
  const setup = await setUp();
  await setup.run();
  fs.writeFileSync(path.join(setup.project.analysis.scratchDir, 'src/users.js'), `${block('login', 8)}\n`);
  const view = await setup.run(rescanned(setup.project));
  assert.deepStrictEqual(view.bugs.map((item) => item.file), ['src/orders.js']);
  assert.strictEqual(await prisma.bugPartCheck.count({ where: { userId: setup.user.id } }), 3);
});
await test('hidden bugs stay hidden and can be brought back', async () => {
  const setup = await setUp();
  const { bugs } = await setup.run();
  await store.setHidden(setup.user.id, setup.project.historyId, bugs[0].id, true);
  const view = await setup.view();
  assert.deepStrictEqual([view.bugs.length, view.hidden.map((item) => item.id)], [1, [bugs[0].id]]);
  await store.setHidden(setup.user.id, setup.project.historyId, bugs[0].id, false);
  assert.strictEqual((await setup.view()).bugs.length, 2);
});
await test('without agreement, a key or a repository of one’s own nothing is read or sent', async () => {
  const setup = await setUp();
  await prisma.bugFinderConsent.deleteMany({ where: { userId: setup.user.id } });
  await setup.start();
  assert.strictEqual((await setup.view()).state, 'needs_consent');
  await store.saveConsent(setup.user.id, setup.project.historyId, false);
  assert.strictEqual((await setup.view()).state, 'off');
  assert.strictEqual((await setup.finder.view(null, setup.project)).state, 'signed_out');
  assert.strictEqual((await setup.view({ historyId: null, analysis: { fullName: 'sample', cloneUrl: '' } })).state, 'sample');
  assert.strictEqual((await createBugFinder({ canWrite: () => false }).view(setup.user, setup.project)).state, 'no_key');
  assert.strictEqual(setup.model.requests.length, 0);
});
await test('files that are gone ask for a new scan', async () => {
  const setup = await setUp();
  const gone = { ...setup.project, analysis: { ...setup.project.analysis, name: 'nowhere' } };
  const view = await setup.run(gone);
  assert.deepStrictEqual([view.state, setup.model.requests.length], ['needs_scan', 0]);
});

console.log('Limits, errors and stopping');
await test('after three tries a part is marked as not checked, not as clean, and tried again later', async () => {
  const model = standIn();
  let broken = true;
  model.before = ({ prompt }) => {
    if (broken && prompt.startsWith('The part: src/users.js')) throw new GeminiError(500, 'x');
  };
  const setup = await setUp({ model });
  const view = await setup.run();
  assert.deepStrictEqual([view.state, view.progress.checked, view.progress.failed, view.notChecked.map((item) => item.file)], ['done', 2, 1, ['src/users.js']]);
  assert.strictEqual(model.finds().filter((item) => item.prompt.startsWith('The part: src/users.js')).length, 6);
  assert.strictEqual(await prisma.bugPartCheck.count({ where: { userId: setup.user.id } }), 2);
  broken = false;
  const sent = model.requests.length;
  await setup.run();
  assert.strictEqual(model.requests.length, sent);
  setup.clock.advance(11 * 60 * 1000);
  const again = await setup.run();
  assert.deepStrictEqual([again.progress.failed, again.bugs.length], [0, 2]);
});
await test('when nothing can be checked the run has failed', async () => {
  const model = standIn();
  model.before = () => {
    throw new GeminiError(401, 'wrong key');
  };
  const view = await (await setUp({ model })).run();
  assert.deepStrictEqual([view.state, view.progress.failed, view.bugs], ['failed', 3, []]);
});
await test('a mistake while reading the project ends the run', async () => {
  const user = await account();
  const project = await projectFor(user);
  await store.saveConsent(user.id, project.historyId, true);
  const finder = createBugFinder({ publish: () => {}, risk: () => ({ state: 'unavailable' }), prepare: async () => {
    throw new Error('too large');
  } });
  await finder.start({ userId: user.id }, project);
  await finder.finished(user.id, project.historyId);
  assert.strictEqual((await finder.view(user, project)).state, 'failed');
});
await test('the limit per minute is waited out', async () => {
  const model = standIn();
  let limited = 2;
  model.before = () => {
    if (limited-- > 0) throw new GeminiError(429, 'x', { retryAfter: 20 });
  };
  const view = await (await setUp({ model })).run();
  assert.deepStrictEqual([view.state, view.bugs.length], ['done', 2]);
});
await test('the daily limit pauses until midnight in Los Angeles and the run goes on by itself', async () => {
  const model = standIn();
  let spent = true;
  model.before = () => {
    if (spent) throw new GeminiError(429, 'x', { isDailyLimit: true });
  };
  const setup = await setUp({ model });
  setup.clock.hold = true;
  await setup.start();
  await until(() => setup.events.some((item) => item.data.state === 'paused'), 'the pause');
  const paused = await setup.view();
  assert.deepStrictEqual([paused.state, paused.until, paused.progress.checked, paused.progress.failed], ['paused', '2026-03-03T08:00:00.000Z', 0, 0]);
  const sent = model.requests.length;
  assert.ok(sent <= 6);
  setup.clock.advance(60 * 60 * 1000);
  assert.strictEqual(model.requests.length, sent);
  spent = false;
  setup.clock.hold = false;
  setup.clock.advance(20 * 60 * 60 * 1000);
  await setup.done();
  assert.deepStrictEqual([(await setup.view()).state, (await setup.view()).bugs.length], ['done', 2]);
});
for (const [how, end] of [
  ['switching off', async ({ user, project, finder }) => {
    await store.saveConsent(user.id, project.historyId, false);
    finder.stop(user.id, project.historyId);
  }],
  ['removing the project', async ({ user, project, finder }) => {
    await prisma.repositoryHistory.delete({ where: { id: project.historyId } });
    finder.stop(user.id, project.historyId);
  }],
  ['deleting the account', ({ user }) => prisma.user.delete({ where: { id: user.id } })],
]) {
  await test(`${how} in the middle sends nothing more and keeps nothing of the run`, async () => {
    const model = standIn();
    let release;
    const held = new Promise((resolve) => (release = resolve));
    model.before = () => held;
    const setup = await setUp({ model });
    await setup.start();
    await until(() => model.requests.length === 6, 'six requests');
    const finished = setup.done();
    await end(setup);
    release();
    await finished;
    assert.strictEqual(model.requests.length, 6);
    assert.strictEqual(await prisma.bugPartCheck.count({ where: { userId: setup.user.id } }), 0);
  });
}
await test('a new scan during a run starts over and pays for no part twice', async () => {
  const model = standIn();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  model.before = () => held;
  const setup = await setUp({ model });
  await setup.start();
  await until(() => model.requests.length === 6, 'six requests');
  fs.writeFileSync(path.join(setup.project.analysis.scratchDir, 'src/safe.js'), `${block('safe', 12, ['now(input); // BUG_crash'])}\n`);
  const next = rescanned(setup.project);
  await setup.start(next);
  release();
  await setup.done();
  const view = await setup.view(next);
  assert.deepStrictEqual([view.state, view.bugs.length, view.project.scannedAt], ['done', 3, next.analysis.scannedAt]);
  for (const file of ['src/users.js', 'src/orders.js']) assert.strictEqual(model.finds().filter((item) => item.prompt.startsWith(`The part: ${file}`)).length, 2);
  assert.strictEqual(model.finds().length, 8);
});
await test('two people with the same repository see only their own', async () => {
  const one = await setUp();
  const two = await setUp({ files: { 'src/users.js': FILES['src/users.js'] } });
  const [first, second] = [await one.run(), await two.run()];
  assert.deepStrictEqual([first.bugs.length, second.bugs.length], [2, 1]);
  assert.strictEqual(second.bugs[0].id, first.bugs[0].id);
  await store.setHidden(one.user.id, one.project.historyId, first.bugs[0].id, true);
  assert.strictEqual((await two.view()).bugs.length, 1);
  assert.ok(one.events.every((item) => item.userId === one.user.id));
});

console.log('Review findings');
/** Eight files of `perFile` parts each, in the order of their risk. */
const large = (perFile) => Object.fromEntries(Array.from({ length: 8 }, (_, file) => [`src/f${file}.js`, Array.from({ length: perFile }, (_, n) => block(`g${file}_${n}`, 190)).join('\n')]));
const manyParts = async (perFile, model = standIn()) => {
  const files = large(perFile);
  return setUp({ files, ranked: Object.keys(files), model });
};
const sentParts = (model) => model.finds().map((item) => item.prompt.split('\n')[0]);
const DAY_KEY = '2026-03-02';
const used = (userId, day = DAY_KEY) => prisma.bugDayCount.findUnique({ where: { userId_day: { userId, day } } }).then((row) => row?.requests ?? 0);

await test('at most 30 parts in a run, the first ones of every file, and the next run goes on with the rest', async () => {
  const setup = await manyParts(7);
  const first = await setup.run();
  assert.deepStrictEqual([first.state, first.progress.total, first.progress.checked, first.progress.deferred], ['done', 56, 30, 26]);
  const sent = [...new Set(sentParts(setup.model))];
  assert.deepStrictEqual([sent.length, sentParts(setup.model).length], [30, 60]);
  assert.deepStrictEqual(sent.slice(0, 8).map((line) => /src\/f(\d)/.exec(line)[1]).sort(), ['0', '1', '2', '3', '4', '5', '6', '7']);
  for (let file = 0; file < 8; file++) assert.ok([3, 4].includes(sent.filter((line) => line.includes(`src/f${file}.js`)).length));
  setup.clock.advance(11 * 60 * 1000);
  const second = await setup.run();
  assert.deepStrictEqual([second.progress.checked, second.progress.deferred, new Set(sentParts(setup.model)).size, sentParts(setup.model).length], [56, 0, 56, 112]);
});
await test('at most 200 requests a day for an account, also after a restart, then it goes on by itself', async () => {
  const setup = await manyParts(1);
  await prisma.bugDayCount.create({ data: { userId: setup.user.id, day: DAY_KEY, requests: 197 } });
  setup.clock.hold = true;
  await setup.start();
  await until(() => setup.events.some((item) => item.data.state === 'paused'), 'the pause');
  const paused = await setup.view();
  assert.deepStrictEqual([paused.state, paused.reason, paused.until, setup.model.requests.length, await used(setup.user.id)], ['paused', 'account', '2026-03-03T08:00:00.000Z', 3, 200]);

  const restarted = createBugFinder({ generate: setup.model, clock: setup.clock, publish: () => {}, risk: () => ({ state: 'ready', files: [] }) });
  await restarted.resume();
  await until(async () => (await restarted.view(setup.user, setup.project)).state === 'paused', 'the pause after the restart');
  assert.strictEqual(setup.model.requests.length, 3);
  restarted.stop(setup.user.id, setup.project.historyId);
  setup.finder.stop(setup.user.id, setup.project.historyId);
});
await test('a paused run goes on after a restart without the page being opened', async () => {
  const model = standIn();
  let spent = true;
  model.before = () => {
    if (spent) throw new GeminiError(429, 'x', { isDailyLimit: true });
  };
  const setup = await setUp({ model });
  setup.clock.hold = true;
  await setup.start();
  await until(() => setup.events.some((item) => item.data.state === 'paused'), 'the pause');
  setup.clock.sleepers.length = 0;
  spent = false;
  const clock = fakeClock(setup.clock.time);
  clock.hold = true;
  const restarted = createBugFinder({ generate: model, clock, publish: () => {}, risk: () => ({ state: 'unavailable' }) });
  const sent = model.requests.length;
  await restarted.resume();
  await until(() => clock.sleepers.length === 1, 'the sleep');
  assert.strictEqual(model.requests.length, sent);
  clock.hold = false;
  clock.advance(21 * 60 * 60 * 1000);
  await restarted.finished(setup.user.id, setup.project.historyId);
  assert.strictEqual(await prisma.bugPartCheck.count({ where: { userId: setup.user.id } }), 3);
  assert.strictEqual(await prisma.bugPause.count({ where: { userId: setup.user.id } }), 0);
});
await test('every request is counted, also second ones and retries', async () => {
  const model = standIn();
  let fails = 2;
  model.before = () => {
    if (fails-- > 0) throw new GeminiError(500, 'x');
  };
  const setup = await setUp({ model });
  await setup.run();
  assert.strictEqual(await used(setup.user.id), model.requests.length);
});
await test('when the model refuses one part after the other, the run ends', async () => {
  const model = standIn();
  model.before = () => {
    if (model.requests.length > 100) throw new Error('it never ends');
    throw new GeminiError(429, 'x', { retryAfter: 1 });
  };
  const setup = await manyParts(1, model);
  const view = await setup.run();
  assert.deepStrictEqual([view.state, view.reason, view.progress.checked], ['failed', 'busy', 0]);
  assert.ok(model.requests.length <= 36, String(model.requests.length));
  assert.strictEqual(view.progress.failed + view.progress.deferred, 8);
});
await test('a refused key ends the run at once', async () => {
  const model = standIn();
  model.before = () => {
    throw new GeminiError(403, 'wrong key');
  };
  const view = await (await manyParts(1, model)).run();
  assert.deepStrictEqual([view.state, view.reason], ['failed', 'key']);
  assert.ok(model.requests.length <= 6, String(model.requests.length));
});
await test('accounts take turns, however many projects one of them has', async () => {
  const order = [];
  const [ada, bob] = [await account(), await account()];
  const projects = [];
  for (const [user, name] of [[ada, 'one'], [ada, 'two'], [ada, 'four'], [bob, 'three']]) {
    const project = await projectFor(user, Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`src/${name}${n}.js`, block(`f${n}`, 12)])), name);
    await store.saveConsent(user.id, project.historyId, true);
    projects.push([user, project]);
  }
  const held = [];
  const finder = createBugFinder({
    publish: () => {},
    risk: () => ({ state: 'unavailable' }),
    generate: async (asked) => {
      await new Promise((resolve) => held.push(resolve));
      order.push(/src\/(one|two|four|three)/.exec(asked.prompt)[1]);
      return { value: { bugs: [] } };
    },
  });
  for (const [user, project] of projects) await finder.start({ userId: user.id }, project);
  await until(() => projects.every(([user, project]) => finder.inspect(user.id, project.historyId)?.state === 'running'), 'all runs to start');
  // One answer at a time, each after the lane before it is waiting again, so that how fast the database is does not matter.
  while (order.length < 52) {
    await until(() => held.length === 6, 'six requests');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const answered = order.length;
    held.shift()();
    await until(() => order.length > answered, 'the answer');
  }
  const rest = setInterval(() => held.shift()?.(), 20);
  await Promise.all(projects.map(([user, project]) => finder.finished(user.id, project.historyId)));
  clearInterval(rest);
  assert.strictEqual(order.length, 64);
  assert.ok(order.lastIndexOf('three') < 46, order.join(' '));
});
await test('a finished run holds no code, and findings of deleted files are removed', async () => {
  const setup = await setUp();
  await setup.run();
  const run = setup.finder.inspect(setup.user.id, setup.project.historyId);
  assert.ok(run.parts.length === 3 && !JSON.stringify(run.parts).includes('input.step'));
  fs.rmSync(path.join(setup.project.analysis.scratchDir, 'src/users.js'));
  await setup.run(rescanned(setup.project));
  assert.deepStrictEqual([...new Set((await prisma.bugPartCheck.findMany({ where: { userId: setup.user.id } })).map((row) => row.file))].sort(), ['src/orders.js', 'src/safe.js']);
});
await test('a later run asks only for the verdict that is missing', async () => {
  const model = standIn();
  let broken = true;
  model.before = ({ system }) => {
    if (broken && system.startsWith('Somebody')) throw new GeminiError(500, 'x');
  };
  const setup = await setUp({ model, files: { 'src/users.js': FILES['src/users.js'] } });
  assert.strictEqual((await setup.run()).progress.failed, 1);
  broken = false;
  setup.clock.advance(11 * 60 * 1000);
  assert.strictEqual((await setup.run()).bugs.length, 1);
  assert.strictEqual(model.finds().length, 2);
});

await test('with one model out for the day the other goes on, and the parts wait with its answers', async () => {
  const model = standIn();
  let spent = true;
  model.before = ({ model: asked }) => {
    if (spent && asked === 'gemini-3.1-flash-lite') throw new GeminiError(429, 'x', { isDailyLimit: true });
  };
  const setup = await manyParts(1, model);
  setup.clock.hold = true;
  await setup.start();
  await until(() => setup.events.some((item) => item.data.state === 'paused'), 'the pause');
  const paused = await setup.view();
  assert.deepStrictEqual([paused.state, paused.reason, paused.until, paused.progress.checked, paused.progress.failed], ['paused', 'model', '2026-03-03T08:00:00.000Z', 0, 0]);
  const by = (name) => model.requests.filter((item) => item.model === name).length;
  assert.strictEqual(by('gemini-3.5-flash-lite'), 8);
  spent = false;
  const before = by('gemini-3.1-flash-lite');
  setup.clock.hold = false;
  setup.clock.advance(21 * 60 * 60 * 1000);
  await setup.done();
  assert.deepStrictEqual([(await setup.view()).progress.checked, by('gemini-3.5-flash-lite'), by('gemini-3.1-flash-lite') - before], [8, 8, 8]);
});
await test('a bug is shown only once the larger model found it too, and then at once', async () => {
  const model = standIn();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  model.before = (request) => (isSecondSearch(request) ? held : undefined);
  const setup = await setUp({ model, files: { 'src/a.js': `${block('a', 12, ['one(input); // BUG_crash', 'two(input); // BUG_security SMALL_ONLY', 'three(input); // BUG_race MISUSE'])}\n`, 'src/b.js': `${block('b', 12)}\n` } });
  await setup.start();
  await until(() => model.seconds().length === 1, 'the larger model');
  const early = await setup.view();
  assert.deepStrictEqual([early.state, early.progress.checked, early.progress.again, early.bugs, early.progress.current], ['running', 1, 1, [], null]);
  assert.ok(!setup.events.some((item) => item.event === 'bugs:found'));
  release();
  await setup.done();
  const view = await setup.view();
  assert.deepStrictEqual([view.state, view.progress.checked, view.progress.again, view.bugs.map((item) => [item.line, item.kind, item.origin])], ['done', 2, 0, [[2, 'crash', 'A request from a browser.']]]);
  assert.strictEqual(setup.events.filter((item) => item.event === 'bugs:found').length, 1);
});
await test('the larger model is only asked about parts in which something was found', async () => {
  const none = await manyParts(1);
  await none.run();
  assert.strictEqual(none.model.seconds().length, 0);
  const files = Object.fromEntries(Array.from({ length: 7 }, (_, n) => [`src/f${n}.js`, `${block(`f${n}`, 12, n < 5 ? ['go(input); // BUG_crash'] : [])}\n`]));
  const some = await setUp({ files, ranked: Object.keys(files) });
  const view = await some.run();
  assert.deepStrictEqual([view.bugs.length, view.progress.checked, some.model.seconds().length], [5, 7, 4]);
  assert.strictEqual(await used(some.user.id), some.model.requests.length);
});
await test('when the larger models are busy the run ends, shows nothing unconfirmed, and later asks only for the second look', async () => {
  const model = standIn();
  let busy = true;
  model.before = (request) => {
    if (busy && isSecondCheck(request)) throw new GeminiError(503, 'busy');
  };
  const setup = await setUp({ model });
  const view = await setup.run();
  assert.deepStrictEqual([view.state, view.reason, view.bugs, view.progress.checked, view.progress.failed], ['done', 'busy', [], 1, 2]);
  assert.deepStrictEqual([model.seconds().length, setup.clock.slept.includes(60_000)], [3, true]);
  busy = false;
  const before = model.requests.length;
  setup.clock.advance(11 * 60 * 1000);
  assert.strictEqual((await setup.run()).bugs.length, 2);
  assert.deepStrictEqual([model.requests.length - before, isSecondCheck(model.requests.at(-1))], [1, true]);
});
await test('when the larger models are out for the day the run waits, and goes on with the second look only', async () => {
  const model = standIn();
  let spent = true;
  model.before = (request) => {
    if (spent && isSecondSearch(request)) throw new GeminiError(429, 'x', { isDailyLimit: true });
  };
  const setup = await setUp({ model });
  setup.clock.hold = true;
  await setup.start();
  await until(() => setup.events.some((item) => item.data.state === 'paused'), 'the pause');
  const paused = await setup.view();
  assert.deepStrictEqual([paused.reason, paused.until, paused.progress.checked, paused.progress.again, paused.bugs], ['model', '2026-03-03T08:00:00.000Z', 1, 2, []]);
  const before = model.requests.length;
  spent = false;
  setup.clock.hold = false;
  setup.clock.advance(21 * 60 * 60 * 1000);
  await setup.done();
  assert.deepStrictEqual([(await setup.view()).bugs.length, model.requests.length - before], [2, 2]);
});
await test('switching off during the second look sends nothing more and keeps no bug', async () => {
  const model = standIn();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  model.before = (request) => (isSecondSearch(request) ? held : undefined);
  const setup = await setUp({ model });
  await setup.start();
  await until(() => model.seconds().length === 1, 'the larger model');
  const finished = setup.done();
  await store.saveConsent(setup.user.id, setup.project.historyId, false);
  setup.finder.stop(setup.user.id, setup.project.historyId);
  release();
  await finished;
  assert.strictEqual(model.seconds().length, 1);
  assert.ok((await prisma.bugPartCheck.findMany({ where: { userId: setup.user.id } })).every((row) => row.findings.length === 0));
});
await test('results kept from the first version are not shown', async () => {
  const setup = await setUp();
  const old = { offset: 0, quote: 'x', kind: 'crash', title: 'Old report', steps: ['a', 'b'], consequence: 'c', fix: '' };
  await prisma.bugPartCheck.create({ data: { userId: setup.user.id, projectId: setup.project.historyId, file: 'src/users.js', part: 'login', hash: 'a'.repeat(64), findings: [old] } });
  const view = await setup.run();
  assert.ok(view.bugs.length === 2 && view.bugs.every((item) => item.title !== 'Old report'));
  assert.strictEqual(await prisma.bugPartCheck.count({ where: { userId: setup.user.id, hash: 'a'.repeat(64) } }), 0);
});

console.log('A busy server');
await test('a run over many parts does not hold up the server', async () => {
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`src/f${index}.js`, Array.from({ length: 30 }, (_, n) => block(`g${index}_${n}`, 40)).join('\n')]));
  const setup = await setUp({ files, ranked: Object.keys(files) });
  await setup.view();
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 10);
  await setup.done();
  await setup.view();
  clearInterval(beat);
  console.log(`      ${(await setup.view()).progress.checked} parts, longest wait ${Math.round(longest)} ms`);
  assert.ok(longest < 100);
});

console.log('API');
const app = express();
app.use(cookieParser(), express.json(), express.urlencoded({ extended: true }));
app.use('/api/v1', apiRoutes);
app.use(errorHandler);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const api = async (token, route, body, type = 'application/json') => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/bugs${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token ? { Cookie: `devmind_token=${token}` } : {}), 'Content-Type': type },
    body: typeof body === 'object' ? JSON.stringify(body) : body,
  });
  return { status: response.status, ...(await response.json()) };
};
await test('signed out, without a project, consent, hiding and bad requests, through the real client', async () => {
  const model = standIn();
  network.gemini = model;
  assert.strictEqual((await api(null, '')).data.state, 'signed_out');
  assert.strictEqual((await api(null, '/consent', { projectId: 'none', enabled: true })).status, 401);
  const user = await account();
  const { accessToken } = await AuthService.createSession(user);
  assert.strictEqual((await api(accessToken, '')).data.state, 'sample');
  assert.strictEqual((await api(accessToken, '/consent', { projectId: 'none', enabled: true })).status, 409);

  const other = await account();
  const project = await projectFor(other);
  const session = (await AuthService.createSession(other)).accessToken;
  assert.strictEqual((await api(session, '')).data.state, 'needs_consent');
  assert.strictEqual((await api(session, '/consent', { projectId: project.historyId, enabled: 'yes' })).status, 400);
  assert.strictEqual((await api(session, '/consent', 'enabled=true', 'application/x-www-form-urlencoded')).status, 400);
  assert.strictEqual((await api(session, '/hide', { id: 'x', hidden: true })).status, 400);
  assert.strictEqual((await api(session, '/consent', { projectId: project?.historyId ?? 'none', enabled: true })).status, 200);
  await until(async () => (await api(session, '')).data.state === 'done', 'the run');
  const { bugs, basis, project: about } = (await api(session, '')).data;
  assert.deepStrictEqual([bugs.length, basis, about.id], [2, 'size', project.historyId]);
  assert.strictEqual((await api(session, '/hide', { projectId: project.historyId, id: bugs[0].id, hidden: true })).data.hidden.length, 1);
  assert.strictEqual((await api(session, '/consent', { projectId: project.historyId, enabled: false })).data.state, 'off');
  network.gemini = null;
});
await test('without the switch nothing starts, nothing is stored and the menu leaves the page out', async () => {
  const user = await account();
  const project = await projectFor(user);
  await store.saveConsent(user.id, project.historyId, true);
  const model = standIn();
  const finder = createBugFinder({ generate: model, clock: fakeClock(), publish: () => {}, isOn: false });
  await finder.start({ userId: user.id }, project);
  await finder.resume();
  assert.strictEqual((await finder.view(user, project)).state, 'not_here');
  assert.deepStrictEqual([finder.inspect(user.id, project.historyId), model.requests.length], [undefined, 0]);

  const { accessToken } = await AuthService.createSession(user);
  assert.strictEqual((await api(null, '/available')).data.available, true);
  env.BUG_FINDER = false;
  try {
    assert.strictEqual((await api(null, '/available')).data.available, false);
    assert.strictEqual((await api(accessToken, '/consent', { projectId: project.historyId, enabled: false })).status, 404);
    assert.strictEqual(await store.consentOf(user.id, project.historyId), true);
  } finally {
    env.BUG_FINDER = true;
  }
});
await test('a choice made for a project that is no longer the open one changes nothing', async () => {
  const user = await account();
  const older = await projectFor(user, FILES, 'older');
  const token = (await AuthService.createSession(user)).accessToken;
  assert.strictEqual((await api(token, '')).data.project.id, older.historyId);
  // Another tab opens another project.
  const newer = await projectFor(user, FILES, 'newer');
  (await import('../services/activeProject.js')).setOpenProject(user.id, newer.historyId, newer.analysis);
  const stranger = await projectFor(await account(), FILES, 'foreign');
  for (const projectId of [older.historyId, stranger.historyId, undefined]) {
    const consent = await api(token, '/consent', { projectId, enabled: true });
    const hide = await api(token, '/hide', { projectId, id: 'a'.repeat(64), hidden: true });
    assert.deepStrictEqual([consent.status, hide.status], projectId ? [409, 409] : [400, 400]);
  }
  assert.deepStrictEqual([await prisma.bugFinderConsent.count({ where: { userId: user.id } }), await prisma.hiddenBug.count({ where: { userId: user.id } })], [0, 0]);
});
await test('removing a project deletes its findings, its consent and its hidden bugs', async () => {
  const setup = await setUp();
  const { bugs } = await setup.run();
  await store.setHidden(setup.user.id, setup.project.historyId, bugs[0].id, true);
  const token = (await AuthService.createSession(setup.user)).accessToken;
  const removed = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/history/${setup.project.historyId}`, { method: 'DELETE', headers: { Cookie: `devmind_token=${token}` } });
  assert.strictEqual(removed.status, 200);
  const where = { where: { userId: setup.user.id } };
  assert.deepStrictEqual([await prisma.bugPartCheck.count(where), await prisma.bugFinderConsent.count(where), await prisma.hiddenBug.count(where)], [0, 0, 0]);
});
await test('a project is only compared when both are named by a text', async () => {
  const user = await account();
  await projectFor(user);
  const token = (await AuthService.createSession(user)).accessToken;
  const answer = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/history/compare`, { method: 'POST', headers: { Cookie: `devmind_token=${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ repoIdA: { not: '' }, repoIdB: { not: '' } }) });
  assert.strictEqual(answer.status, 400);
});

server.close();
await prisma.user.deleteMany({ where: { email: { startsWith: `bugs-${stamp}-` } } });
await prisma.$disconnect();
finish();
