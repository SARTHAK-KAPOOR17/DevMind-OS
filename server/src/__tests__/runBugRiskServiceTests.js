import assert from 'assert';
import childProcess, { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { DAY, NOW, base, commit, finish, folder, git, hub, logged, names, project, publish, settled, source, temporary, test, usual, writeFiles } from './bugRiskHub.js';

const { bugRiskOf } = await import('../bugRisk/bugRiskService.js');

const files = (lines) => Object.fromEntries(names.map((name, index) => [name, source(lines + index * 3)]));
const scanned = writeFiles(path.join(temporary, 'scanned'), files(10));
let clock = NOW;
const options = { base, folder, now: () => clock };
const ask = (asked, token, more) => settled(bugRiskOf, asked, token, { ...options, ...more });

console.log('Service');
publish('shop', usual());
await test('the sample project has nothing to rank', () => {
  const answer = bugRiskOf(project('sample', scanned, { cloneUrl: '' }), undefined, options);
  assert.deepStrictEqual([answer.state, answer.files, answer.isChecking], ['sample', [], false]);
});
await test('the first answer does not wait, a later one has the files and names its project', async () => {
  const shop = project('shop', scanned);
  const started = performance.now();
  const first = bugRiskOf(shop, undefined, options);
  assert.ok(performance.now() - started < 100);
  assert.deepStrictEqual([first.version, first.state, first.isChecking, first.files], ['0.1.1', 'preparing', true, []]);
  const answer = await ask(shop);
  assert.strictEqual(answer.state, 'ready');
  assert.deepStrictEqual([first.fullName, first.scannedAt, answer.fullName, answer.scannedAt], ['me/shop', shop.analysis.scannedAt, 'me/shop', shop.analysis.scannedAt]);
  assert.ok(answer.files.length > 0 && answer.files.length <= 8);
  for (const file of answer.files) assert.deepStrictEqual(Object.keys(file), ['path', 'reasons']);
  assert.strictEqual(answer.latestCommit.message, 'Work');
  // Commits 0 to 49 are 500 to 108 days old; three are newer than the scan.
  assert.deepStrictEqual([answer.newCommits, answer.checkFailed], [3, false]);
});
await test('GitHub is looked at again after five minutes, and the old result serves meanwhile', async () => {
  commit(path.join(hub, 'me', 'shop.git'), [{ age: 1, message: 'Newest', files: { [names[3]]: source(99) } }]);
  clock += 4 * 60 * 1000;
  assert.strictEqual(bugRiskOf(project('shop', scanned), undefined, options).isChecking, false);
  clock += 2 * 60 * 1000;
  const meanwhile = bugRiskOf(project('shop', scanned), undefined, options);
  assert.deepStrictEqual([meanwhile.state, meanwhile.isChecking, meanwhile.latestCommit.message], ['ready', true, 'Work']);
  const answer = await ask(project('shop', scanned));
  assert.deepStrictEqual([answer.latestCommit.message, answer.newCommits], ['Newest', 4]);
});
await test('without new commits nothing is ranked again until a day has passed', async () => {
  const workerFile = new URL('../bugRisk/missingWorker.js', import.meta.url);
  clock += 6 * 60 * 1000;
  assert.strictEqual((await ask(project('shop', scanned), undefined, { worker: workerFile })).checkFailed, false);
  clock += DAY;
  assert.strictEqual((await ask(project('shop', scanned), undefined, { worker: workerFile })).checkFailed, true);
});
await test('after a failure the last good result stays, is marked as old, and the next try waits', async () => {
  clock += 6 * 60 * 1000;
  const before = await ask(project('shop', scanned));
  assert.strictEqual(before.checkFailed, false);
  fs.renameSync(path.join(hub, 'me', 'shop.git'), path.join(hub, 'me', 'away.git'));
  clock += 6 * 60 * 1000;
  const answer = await ask(project('shop', scanned));
  assert.deepStrictEqual([answer.state, answer.files, answer.checkedAt, answer.checkFailed], ['ready', before.files, before.checkedAt, true]);
  clock += 60 * 1000;
  assert.strictEqual(bugRiskOf(project('shop', scanned), undefined, options).isChecking, false);
  assert.ok(logged.some((line) => line.includes('me/shop could not be checked')));
});
await test('scanned files that are gone ask for a new scan', async () => {
  const gone = writeFiles(path.join(temporary, 'gone'), files(10));
  publish('cleared', usual());
  assert.strictEqual((await ask(project('cleared', gone))).state, 'ready');
  fs.rmSync(gone, { recursive: true, force: true });
  clock += 6 * 60 * 1000;
  const answer = await ask(project('cleared', gone));
  assert.deepStrictEqual([answer.state, answer.files], ['needs_scan', []]);
  assert.strictEqual((await ask(project('cleared', path.join(temporary, 'never'), { scannedAt: new Date(NOW).toISOString() }))).state, 'needs_scan');
});
await test('a commit made before the scan but pushed after it is counted', async () => {
  const late = publish('late', usual());
  const checkout = path.join(temporary, 'late-scan');
  execFileSync('git', ['clone', '-q', '--depth', '50', `${base}/me/late.git`, checkout], { stdio: 'pipe' });
  // Older than the scan of 130 days ago by its date, yet not part of it.
  commit(late, [{ age: 200, message: 'Sat on a laptop', files: { [names[2]]: source(3) } }]);
  const answer = await ask(project('late', checkout));
  assert.strictEqual(answer.newCommits, 1);
  git(checkout, ['pack-refs', '--all']);
  assert.strictEqual((await ask(project('late', checkout, { scannedAt: new Date(NOW).toISOString() }))).newCommits, 1);
});
await test('empty and too short histories are said so', async () => {
  publish('nothing');
  assert.strictEqual((await ask(project('nothing', scanned))).state, 'not_enough_history');
  publish('single', [{ age: 3, files: { 'a.js': source(1) } }]);
  assert.strictEqual((await ask(project('single', scanned))).state, 'not_enough_history');
});

console.log('Access');
/** A Git server over HTTP that lets in only who sends this token, as GitHub does with a private repository. */
const TOKEN = 'ghp_allowedallowedallowed';
const HEADER = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
const server = http.createServer((request, response) => {
  if (request.headers.authorization !== HEADER) return response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="private"' }).end();
  const [route, query = ''] = request.url.split('?');
  const backend = childProcess.spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: hub,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: route,
      QUERY_STRING: query,
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
      GIT_PROTOCOL: request.headers['git-protocol'] ?? '',
    },
  });
  request.pipe(backend.stdin);
  const chunks = [];
  backend.stdout.on('data', (chunk) => chunks.push(chunk));
  backend.on('close', () => {
    const output = Buffer.concat(chunks);
    const end = output.indexOf('\r\n\r\n');
    const headers = Object.fromEntries(output.subarray(0, end).toString().split('\r\n').map((line) => line.split(/: (.*)/).slice(0, 2)));
    const status = Number.parseInt(headers.Status ?? '200', 10);
    delete headers.Status;
    response.writeHead(status, headers).end(output.subarray(end + 4));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${server.address().port}`;
const overHttp = { base: address };
publish('private', usual());
const secretive = () => project('private', scanned);

await test('the person with access gets the files and fills the clone', async () => {
  const answer = await ask(secretive(), TOKEN, overHttp);
  assert.strictEqual(answer.state, 'ready');
  assert.ok(fs.existsSync(path.join(folder, 'me_private.git')));
});
await test('others are refused although the clone is there, and the first keeps the access', async () => {
  for (const token of ['ghp_refused', undefined]) {
    const answer = await ask(secretive(), token, overHttp);
    assert.deepStrictEqual([answer.state, answer.files, answer.latestCommit], ['unavailable', [], null], String(token));
  }
  clock += 6 * 60 * 1000;
  const answer = await ask(secretive(), TOKEN, overHttp);
  assert.deepStrictEqual([answer.state, answer.checkFailed], ['ready', false]);
});
await test('a .netrc and settings of the server machine open nothing', async () => {
  const home = writeFiles(path.join(temporary, 'operator'), {
    _netrc: `machine 127.0.0.1\nlogin x-access-token\npassword ${TOKEN}\n`,
    '.netrc': `machine 127.0.0.1\nlogin x-access-token\npassword ${TOKEN}\n`,
    '.gitconfig': `[http]\n\textraHeader = Authorization: ${HEADER}\n`,
  });
  const before = { ...process.env };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') });
  try {
    // Without the protection these do open it, so the test would notice if it were lost.
    const plain = childProcess.spawn('git', ['ls-remote', `${address}/me/private.git`], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: 'ignore' });
    assert.strictEqual(await new Promise((resolve) => plain.on('close', resolve)), 0, 'control');
    assert.strictEqual((await ask(project('private', scanned, { scannedAt: new Date(NOW).toISOString() }), undefined, overHttp)).state, 'unavailable');
  } finally {
    for (const name of ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL']) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});

server.close();
await finish();
