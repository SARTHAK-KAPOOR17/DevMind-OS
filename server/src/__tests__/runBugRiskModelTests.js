import assert from 'assert';
import { execFileSync, spawn, spawnSync } from 'child_process';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { gunzipSync, gzipSync } from 'zlib';
import { DAY, NOW, base, commit, finish, folder, hub, logged, names, project, publish, settled, source, temporary, test, usual, writeFiles } from './bugRiskHub.js';

const { bugRiskOf } = await import('../bugRisk/bugRiskService.js');
const { askService, isServiceUp } = await import('../bugRisk/mlService.js');
const { describeProject, orderFiles, rankFiles } = await import('../bugRisk/predict.js');

/** A stand-in for the model service. `behaviour` answers POST /rank, and `seen` keeps what came. */
let behaviour;
let healthy = true;
const seen = [];
const send = (response, status, body, headers) => response.writeHead(status, headers).end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
/** Ranks by path from the end of the alphabet, unlike anything the built-in model would do. */
const backwards = (sent) => ({
  version: '0.3.0',
  files: sent.files.map((file) => file.path).sort().reverse().map((file, index, all) => ({ path: file, score: (all.length - index) / all.length })),
});
const answering = (change = (answer) => answer) => (sent, response) => send(response, 200, change(backwards(sent)));
const server = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    if (request.url === '/health') return send(response, healthy ? 200 : 503, {});
    const raw = Buffer.concat(chunks);
    const text = request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString() : raw.toString();
    const got = { method: request.method, url: request.url, headers: request.headers, text, sent: text ? JSON.parse(text) : null };
    seen.push(got);
    behaviour(got.sent, response, got);
  });
});
const listen = (port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const stop = () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
await listen();
const PORT = server.address().port;
const URL_OF_SERVICE = `http://127.0.0.1:${PORT}`;

const small = {
  now: NOW,
  files: [{ path: 'a.js', text: 'const a = 1;' }, { path: 'b.js', text: 'const b = 2;' }, { path: 'c.js', text: 'const c = 3;' }],
  commits: [
    { time: NOW - DAY, author: 'Grace Hopper', subject: 'fix: a', isFix: true, files: ['a.js', 'README.md'] },
    { time: NOW - 2 * DAY, author: 'Ada Lovelace', subject: 'Work', isFix: false, files: ['b.js'] },
    { time: NOW - 3 * DAY, author: 'Grace Hopper', subject: 'Work', isFix: false, files: ['c.js', 'a.test.js'] },
  ],
};
const ask = (how, more, url = URL_OF_SERVICE) => {
  behaviour = how;
  return askService(url, { ...small, ...more?.project }, more);
};
/** A failure is words for the log, never anything the project or the service holds. */
const refused = async (how, words, more, url) => {
  const result = await ask(how, more, url);
  assert.strictEqual(result.answer, undefined, JSON.stringify(result));
  assert.match(result.problem, words);
  assert.doesNotMatch(result.problem, /a\.js|const|Grace/);
  return result;
};

console.log('Request');
await test('the answer orders the files, and authors go as numbers', async () => {
  seen.length = 0;
  const { answer } = await ask(answering());
  assert.deepStrictEqual([answer.version, answer.files.map((file) => file.path)], ['0.3.0', ['c.js', 'b.js', 'a.js']]);
  const [{ method, url, headers, text, sent }] = seen;
  assert.deepStrictEqual([method, url, headers['content-encoding'], headers['content-type']], ['POST', '/rank', 'gzip', 'application/json']);
  assert.strictEqual(headers.authorization, undefined);
  assert.strictEqual(headers.cookie, undefined);
  assert.deepStrictEqual(Object.keys(sent), ['now', 'files', 'commits']);
  assert.deepStrictEqual(sent.commits.map((item) => item.author), [0, 1, 0]);
  assert.doesNotMatch(text, /Grace|Ada Lovelace/);
  assert.deepStrictEqual(sent.commits.map((item) => [item.files, item.all]), [[['a.js'], 2], [['b.js'], 1], [['c.js'], 2]]);
});
await test('an address with a path keeps it', async () => {
  seen.length = 0;
  await ask(answering(), undefined, `${URL_OF_SERVICE}/models/`);
  await ask(answering(), undefined, `${URL_OF_SERVICE}/models`);
  assert.deepStrictEqual(seen.map((item) => item.url), ['/models/rank', '/models/rank']);
});
await test('emoji and Windows line ends arrive as they are, in paths and in text', async () => {
  const files = [{ path: 'src/🚀 lancé.js', text: 'const 🚀 = "é";\r\nif (🚀) {}\r\n' }, { path: 'src/b.js', text: '\u2028\u2029"\\\r\n' }];
  seen.length = 0;
  const { answer } = await ask(answering(), { project: { files, commits: [{ ...small.commits[0], subject: 'fix: 🐛 crash', files: [files[0].path] }] } });
  assert.deepStrictEqual(seen[0].sent.files, files);
  assert.deepStrictEqual([seen[0].sent.commits[0].subject, seen[0].sent.commits[0].files], ['fix: 🐛 crash', [files[0].path]]);
  assert.deepStrictEqual(answer.files.map((file) => file.path), [files[0].path, files[1].path]);
});
await test('a project above the limits of the service is not sent', async () => {
  seen.length = 0;
  const many = Array.from({ length: 10_001 }, (_, index) => ({ path: `f${index}.js`, text: 'x' }));
  const text = 'x'.repeat(1024 * 1024);
  const heavy = Array.from({ length: 65 }, (_, index) => ({ path: `f${index}.js`, text }));
  for (const files of [many, heavy, []]) {
    const result = await refused(answering(), /above its limits/, { project: { files } });
    assert.strictEqual(result.kind, 'unsuitable');
  }
  assert.strictEqual(seen.length, 0);
  await refused(answering(), /no time/, { limit: -5 });
  await refused(answering(), /usable address/, undefined, 'ml:8000');
  await refused(answering(), /usable address/, undefined, 'not an address');
});

console.log('Failures');
await test('a refused connection', async () => {
  const gone = http.createServer();
  await new Promise((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${gone.address().port}`;
  await new Promise((resolve) => gone.close(resolve));
  assert.strictEqual((await refused(answering(), /could not be reached/, undefined, url)).kind, 'down');
  assert.strictEqual(await isServiceUp(url), false);
});
await test('no answer, and an answer that never ends, are given up in time', async () => {
  for (const how of [() => {}, (sent, response) => response.writeHead(200).write('{"version":"0.3.0","files":[')]) {
    const started = performance.now();
    assert.strictEqual((await refused(how, /did not answer in time/, { limit: 500 })).kind, 'timeout');
    assert.ok(performance.now() - started < 5000);
  }
  const trickle = (sent, response) => {
    response.writeHead(200);
    const timer = setInterval(() => response.write(' '), 100);
    response.on('close', () => clearInterval(timer));
  };
  await refused(trickle, /did not answer in time/, { limit: 500 });
});
await test('a connection cut in the middle of the answer', async () => {
  await refused((sent, response) => {
    response.writeHead(200, { 'Content-Length': 1000 }).write('{"version"');
    setTimeout(() => response.destroy(), 50);
  }, /could not be reached/);
});
await test('error statuses, and which of them mean that the service is away', async () => {
  for (const [status, kind] of [[400, 'failed'], [404, 'failed'], [413, 'failed'], [500, 'failed'], [502, 'down'], [503, 'busy'], [504, 'timeout'], [201, 'failed']]) {
    const result = await refused((sent, response) => send(response, status, { error: 'const a = 1;' }), new RegExp(`status ${status}`));
    assert.strictEqual(result.kind, kind, String(status));
  }
});
await test('a redirect is not followed', async () => {
  seen.length = 0;
  for (const status of [301, 302, 307, 308]) {
    await refused((sent, response) => send(response, status, '', { Location: `${URL_OF_SERVICE}/elsewhere` }), new RegExp(`status ${status}`));
  }
  assert.deepStrictEqual(seen.map((item) => item.url), ['/rank', '/rank', '/rank', '/rank']);
});
await test('an answer that does not fit', async () => {
  const text = (body) => (sent, response) => send(response, 200, body);
  const files = (change) => answering((answer) => ({ ...answer, files: change(answer.files) }));
  const first = (change) => files(([head, ...rest]) => [{ ...head, ...change }, ...rest]);
  const cases = {
    html: text('<!DOCTYPE html><p>const a = 1;</p>'),
    empty: text(''),
    nothing: text('null'),
    list: text('[]'),
    cut: text('{"version":"0.3.0"'),
    'no version': answering(({ files: all }) => ({ files: all })),
    'odd version': answering((answer) => ({ ...answer, version: 'const a = 1;' })),
    'no list': answering((answer) => ({ ...answer, files: {} })),
    missing: files((all) => all.slice(1)),
    extra: files((all) => [...all, { path: 'd.js', score: 0 }]),
    duplicate: files(([head, , last]) => [head, head, last]),
    wrong: first({ path: 'd.js' }),
    'no entry': files(([, ...rest]) => [null, ...rest]),
    'string score': first({ score: '1' }),
    'no score': first({ score: undefined }),
    'null score': first({ score: null }),
    'NaN score': text('{"version":"0.3.0","files":[{"path":"a.js","score":NaN},{"path":"b.js","score":1},{"path":"c.js","score":1}]}'),
    'endless score': text('{"version":"0.3.0","files":[{"path":"a.js","score":1e999},{"path":"b.js","score":1},{"path":"c.js","score":1}]}'),
  };
  for (const [name, how] of Object.entries(cases)) {
    const result = await ask(how);
    assert.strictEqual(result.answer, undefined, name);
    assert.match(result.problem, /does not fit/, name);
  }
});
await test('an answer that is too large, also when it was small on the way', async () => {
  const huge = Buffer.alloc(20 * 1024 * 1024, ' ');
  await refused((sent, response) => send(response, 200, huge), /too large/);
  await refused((sent, response) => send(response, 200, gzipSync(huge), { 'Content-Encoding': 'gzip' }), /too large/);
});

console.log('Ranking');
const written = (index) => ({ path: `src/f${String(index).padStart(2, '0')}.js`, text: source(3 + index) });
const tens = Array.from({ length: 30 }, (_, index) => written(index));
const history = (days) =>
  Array.from({ length: 60 }, (_, index) => ({ time: NOW - (days * index) / 60 * DAY, author: 'Ada', subject: 'Work', isFix: index % 5 === 0, files: [tens[index % 9].path] }));
await test('levels follow the order of the service, and a file without commits is never high', () => {
  const described = describeProject({ files: tens, commits: history(400), now: NOW });
  const built = orderFiles(described);
  assert.deepStrictEqual(built, rankFiles({ files: tens, commits: history(400), now: NOW }));
  const answer = backwards({ files: tens });
  const ranked = orderFiles(described, answer);
  assert.deepStrictEqual([ranked.version, ranked.enoughHistory], ['0.3.0', built.enoughHistory]);
  assert.deepStrictEqual(ranked.files.map((file) => file.path), answer.files.map((file) => file.path));
  assert.deepStrictEqual(ranked.files.map((file) => file.score), answer.files.map((file) => file.score));
  // f29 and f28 were never changed, so the first places of the service give no 'high' here.
  assert.deepStrictEqual(ranked.files.slice(0, 4).map((file) => file.level), ['medium', 'medium', 'medium', 'medium']);
  assert.deepStrictEqual(ranked.files.map((file) => file.level).slice(9), Array(21).fill('low'));
  for (const file of ranked.files) assert.deepStrictEqual(file.reasons, built.files.find((other) => other.path === file.path).reasons);
});
await test('the service gets the commits the built-in model counts, also when a short history is cut to months', () => {
  // 200 days are called 6 months: the last weeks before that are not counted by either model.
  const described = describeProject({ files: tens, commits: history(400), since: NOW - 200 * DAY, now: NOW });
  const oldest = Math.min(...described.commits.map((item) => item.time));
  assert.ok(NOW - oldest <= 6 * 30.44 * DAY);
  assert.deepStrictEqual(described.commits, history(400).filter((item) => item.time >= NOW - 6 * 30.44 * DAY));
  const long = describeProject({ files: tens, commits: history(1000), since: NOW - 900 * DAY, now: NOW });
  assert.deepStrictEqual(long.commits, history(1000).filter((item) => item.time >= NOW - 730 * DAY));
});

console.log('In the app');
const scanned = writeFiles(path.join(temporary, 'scanned'), {
  ...Object.fromEntries(names.map((name, index) => [name, source(10 + index * 3)])),
  'src/empty.js': '',
  'src/a.test.js': source(3),
  'README.md': 'words',
});
let clock = NOW;
const options = { base, folder, now: () => clock };
const later = () => (clock += 6 * 60 * 1000);
const riskOf = (name, more) => settled(bugRiskOf, project(name, scanned), undefined, { ...options, ...more });
const last = () => names.slice().sort().reverse();
const shown = (answer) => answer.files.map((file) => file.path);
const serviceLines = () => logged.filter((line) => line.includes('model service'));

await test('without ML_SERVICE_URL the built-in model ranks and nothing is asked', async () => {
  delete process.env.ML_SERVICE_URL;
  publish('off', usual());
  seen.length = 0;
  behaviour = answering();
  const answer = await riskOf('off');
  assert.deepStrictEqual([answer.state, answer.version], ['ready', '0.1.1']);
  assert.deepStrictEqual([seen.length, serviceLines().length], [0, 0]);
});
await test('with it the service orders the files, and its version is shown', async () => {
  process.env.ML_SERVICE_URL = URL_OF_SERVICE;
  publish('on', usual());
  seen.length = 0;
  behaviour = answering();
  const answer = await riskOf('on');
  assert.deepStrictEqual([answer.state, answer.version], ['ready', '0.3.0']);
  // 24 files: 3 are high and 5 medium, and these 8 are shown.
  assert.deepStrictEqual(shown(answer), last().slice(0, 8));
  assert.deepStrictEqual(Object.keys(answer).sort(), ['checkFailed', 'checkedAt', 'files', 'fullName', 'isChecking', 'latestCommit', 'newCommits', 'scannedAt', 'state', 'version']);
  const [{ sent, text }] = seen;
  assert.deepStrictEqual(sent.files.map((file) => file.path).sort(), names.slice().sort());
  assert.doesNotMatch(text, /me\/on|a@example|"Ada"/);
  assert.ok(sent.commits.length > 30 && sent.commits.every((item) => item.author === 0));
  assert.strictEqual(serviceLines().length, 0);
  later();
  assert.strictEqual((await riskOf('on')).version, '0.3.0');
  assert.strictEqual(seen.length, 1, 'kept for a day');
});
await test('too little history is not sent', async () => {
  publish('short', [{ age: 3, files: { 'a.js': source(1) } }]);
  seen.length = 0;
  assert.strictEqual((await riskOf('short')).state, 'not_enough_history');
  assert.strictEqual(seen.length, 0);
});
await test('a failure shows the built-in ranking, with one line that quotes nothing', async () => {
  delete process.env.ML_SERVICE_URL;
  publish('plain', usual());
  const builtIn = shown(await riskOf('plain'));
  process.env.ML_SERVICE_URL = URL_OF_SERVICE;
  const failures = {
    broken: (sent, response) => send(response, 500, sent.files[0].text),
    html: (sent, response) => send(response, 200, `<html>${sent.files[0].text}</html>`),
    hanging: () => {},
  };
  for (const [name, how] of Object.entries(failures)) {
    publish(name, usual());
    behaviour = how;
    logged.length = 0;
    const answer = await riskOf(name, { mlLimit: 1000 });
    assert.deepStrictEqual([answer.state, answer.version, answer.checkFailed, shown(answer)], ['ready', '0.1.1', false, builtIn], name);
    assert.strictEqual(logged.length, 1, name);
    assert.doesNotMatch(logged[0], /const|value0|src\/|file\d/, name);
  }
});
await test('after a hang no project waits for the service, and then one ranking tries it', async () => {
  // The pause of the test before has to end first.
  later();
  behaviour = answering();
  publish('first', usual());
  assert.strictEqual((await riskOf('first')).version, '0.3.0');
  for (const name of ['h1', 'h2', 'h3', 'h4']) publish(name, usual());
  behaviour = () => {};
  seen.length = 0;
  logged.length = 0;
  // Two are ranked at once and both ask. The third starts after their time is up, and does not.
  const together = await Promise.all(['h1', 'h2', 'h3'].map((name) => riskOf(name, { mlLimit: 1000 })));
  assert.deepStrictEqual([together.map((answer) => answer.version), seen.length, serviceLines().length], [['0.1.1', '0.1.1', '0.1.1'], 2, 2]);
  const started = performance.now();
  assert.strictEqual((await riskOf('h4', { mlLimit: 30_000 })).version, '0.1.1');
  assert.ok(performance.now() - started < 10_000);
  assert.strictEqual(seen.length, 2);

  // The pause is over: the service still hangs, and only one of two projects tries it.
  later();
  await Promise.all(['h1', 'h2'].map((name) => riskOf(name, { mlLimit: 1000 })));
  assert.strictEqual(seen.length, 3);

  // Over again, but /health is not well: nothing is sent.
  later();
  healthy = false;
  assert.strictEqual((await riskOf('h3')).version, '0.1.1');
  assert.strictEqual(seen.length, 3);
  healthy = true;
  behaviour = answering();
  later();
  for (const name of ['h3', 'h4', 'h1']) assert.strictEqual((await riskOf(name)).version, '0.3.0', name);
});
await test('a busy service is asked again at the next check, and no other project is held back', async () => {
  publish('waiting', usual());
  publish('other', usual());
  behaviour = (sent, response) => send(response, 503, {});
  assert.strictEqual((await riskOf('waiting')).version, '0.1.1');
  behaviour = answering();
  assert.strictEqual((await riskOf('other')).version, '0.3.0');
  later();
  assert.strictEqual((await riskOf('waiting')).version, '0.3.0');
});
await test('after an outage the next check replaces the built-in ranking, and a service that is away is only asked how it is', async () => {
  publish('outage', usual());
  await stop();
  logged.length = 0;
  assert.strictEqual((await riskOf('outage')).version, '0.1.1');
  assert.strictEqual(serviceLines().length, 1);
  // A worker that does not exist would mark the check as failed: nothing is ranked again while the service is away.
  const missing = { worker: new URL('../bugRisk/missingWorker.js', import.meta.url) };
  for (let check = 0; check < 3; check++) {
    later();
    const answer = await riskOf('outage', missing);
    assert.deepStrictEqual([answer.version, answer.checkFailed], ['0.1.1', false]);
  }
  await listen(PORT);
  behaviour = answering();
  healthy = false;
  later();
  assert.strictEqual((await riskOf('outage', missing)).checkFailed, false);
  healthy = true;
  later();
  assert.strictEqual((await riskOf('outage')).version, '0.3.0');
  assert.strictEqual(serviceLines().length, 1);
});
await test('a service that is well and keeps failing for a project is asked less and less often', async () => {
  publish('stubborn', usual());
  behaviour = (sent, response) => send(response, 500, '');
  seen.length = 0;
  const asked = [];
  for (let check = 0; check < 16; check++) {
    const before = seen.length;
    assert.strictEqual((await riskOf('stubborn')).version, '0.1.1');
    if (seen.length > before) asked.push(check);
    later();
  }
  // Checks are 6 minutes apart here, and the pauses double: none, 5, 15, 35 and 75 minutes.
  assert.deepStrictEqual(asked, [0, 1, 2, 5, 11]);
  behaviour = answering();
  clock += DAY;
  assert.strictEqual((await riskOf('stubborn')).version, '0.3.0');
});
await test('a new commit is ranked by whoever is there', async () => {
  commit(path.join(hub, 'me', 'on.git'), [{ age: 1, message: 'Newest', files: { [names[3]]: source(99) } }]);
  behaviour = (sent, response) => send(response, 500, '');
  later();
  assert.strictEqual((await riskOf('on')).version, '0.1.1');
  behaviour = answering();
  later();
  assert.strictEqual((await riskOf('on')).version, '0.3.0');
});

await stop();

console.log('With the real service');
/** A Python that has what the service needs, or null. */
const ml = fileURLToPath(new URL('../../../ml/', import.meta.url));
const python = [process.env.ML_PYTHON, path.join(ml, '.venv', 'Scripts', 'python.exe'), path.join(ml, '.venv', 'bin', 'python'), 'python3', 'python']
  .filter(Boolean)
  .find((command) => spawnSync(command, ['-c', 'import devmind_ml.service, uvicorn'], { cwd: ml, stdio: 'ignore', timeout: 60_000 }).status === 0);
if (!python) console.log('  skipped: no Python with the packages of ml/requirements.txt');
else {
  await test('a tiny saved model, loaded by the real service and asked by the app', async () => {
    const saved = path.join(temporary, 'model');
    const make = `
import sys, numpy as np, lightgbm as lgb
from devmind_ml.predictor import save
use = ["rank_lines", "rank_commits", "log_fixes"]
data = np.random.default_rng(0).random((500, 3))
model = lgb.train({"objective": "binary", "verbose": -1, "num_threads": 2}, lgb.Dataset(data, (data[:, 0] > 0.5).astype(int), feature_name=use), 5)
save(sys.argv[1], "0.3.0-test", use, [model], {})`;
    execFileSync(python, ['-c', make, saved], { cwd: ml, stdio: 'pipe' });
    await listen();
    const port = server.address().port;
    await stop();
    const child = spawn(python, ['-m', 'uvicorn', 'devmind_ml.service:app', '--port', String(port)], { cwd: ml, env: { ...process.env, MODEL_DIR: saved }, stdio: 'ignore' });
    try {
      const url = `http://127.0.0.1:${port}`;
      for (let tries = 0; tries < 120 && !(await isServiceUp(url)); tries++) await new Promise((resolve) => setTimeout(resolve, 500));
      const files = names.map((name, index) => ({ path: name.replace('file', 'é🚀 '), text: source(index + 1).replaceAll('\n', '\r\n') }));
      const { answer, problem } = await askService(url, { now: NOW, files, commits: [{ time: NOW - DAY, author: 'Ada', subject: 'fix: 🐛', isFix: true, files: [files[0].path] }] });
      assert.strictEqual(problem, undefined);
      assert.strictEqual(answer.version, '0.3.0-test');
      assert.deepStrictEqual(answer.files.map((file) => file.path).sort(), files.map((file) => file.path).sort());
    } finally {
      child.kill();
      await new Promise((resolve) => child.on('close', resolve));
    }
  });
}
await finish();
