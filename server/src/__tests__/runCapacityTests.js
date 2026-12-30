import assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

/**
 * What keeps a small server alive: code is read in a process of its own, within limits. It creates and deletes
 * accounts, so it only ever uses TEST_DATABASE_URL. Repositories on this disk stand in for GitHub.
 */
if (!process.env.TEST_DATABASE_URL) {
  console.error('Set TEST_DATABASE_URL to an empty PostgreSQL database that may be overwritten.');
  process.exit(1);
}

const workingDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-capacity-')));
const server = path.join(workingDirectory, 'server');
const hub = path.join(workingDirectory, 'hub');
for (const directory of [server, hub]) fs.mkdirSync(directory);
process.chdir(server);

Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL,
  NODE_ENV: 'test',
  PORT: '0',
  METRICS_PORT: '',
  TRUST_PROXY: '1',
  GEMINI_API_KEY: '',
  JWT_SECRET: 'test-access-secret',
  REFRESH_TOKEN_SECRET: 'test-refresh-secret',
  FRONTEND_URL: 'http://web.test/',
  CORS_ORIGIN: 'http://web.test',
  // Below 1024, so the small-server rules apply.
  SCAN_MEMORY_MB: '512',
  MAX_REPOSITORY_MB: '5',
  SCANS_PER_HOUR: '5',
});

const realFetch = globalThis.fetch;
/** What GitHub says about a repository, by name. A function is asked and may take its time, null is unknown to it. */
const metadata = new Map();
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, options);
  const name = /^https:\/\/api\.github\.com\/repos\/me\/([\w-]+)$/.exec(String(url))?.[1];
  if (!metadata.has(name)) return new Response('[]', { status: 500 });
  const answer = metadata.get(name);
  return new Response(JSON.stringify(typeof answer === 'function' ? await answer() : answer), { status: answer === null ? 404 : 200 });
};

const src = new URL('../', import.meta.url);
const { env } = await import('../config/env.js');
// Only the code process could read this now: the server has read its settings already.
fs.writeFileSync(path.join(server, '.env'), 'ONLY_IN_DOTENV=1\n');
const { logger } = await import('../utils/logger.js');
for (const level of ['info', 'warn', 'error', 'debug', 'http']) logger[level] = () => {};
console.warn = console.error = () => {};

const { alone, codeProcess, endCodeProcess, inCodeProcess } = await import('../codeProcess/client.js');
const { assessInWorker } = await import('../bugRisk/assess.js');
const { getRepositoryGraph } = await import('../twin/impact/repositoryGraph.js');
const { ImpactAnalyzer, TargetResolutionError } = await import('../twin/impactAnalyzer.js');
const { ChangeInputError } = await import('../twin/impact/changeImpact.js');
const { TwinGraphGenerator } = await import('../twin/twinGraph.js');
const { buildOverview } = await import('../overview/buildOverview.js');
const { passagesOf } = await import('../ask/projectIndex.js');
const { connectedPassages } = await import('../ask/connections.js');
const { buildSample, savedSample, saveSample } = await import('../services/sampleAnalysis.js');
const { openProjectOf } = await import('../services/activeProject.js');
const { GithubIngestionService } = await import('../services/githubIngestionService.js');

const realScript = codeProcess.script;
const log = path.join(workingDirectory, 'log.txt');
const readLog = () => fs.readFileSync(log, 'utf8').trim().split('\n');
const script = (name, text) => {
  const file = path.join(workingDirectory, name);
  fs.writeFileSync(file, text);
  return file;
};
/** Puts another script in the place of the code process, or the real one back. */
async function swapScript(file) {
  await endCodeProcess();
  codeProcess.script = file ?? realScript;
}
async function memory(megabytes) {
  await endCodeProcess();
  env.SCAN_MEMORY_MB = megabytes;
}

/** A stand-in that does as it is told and writes down what it did. */
const standIn = script('stand-in.mjs', `
  import fs from 'fs';
  const log = ${JSON.stringify(log)};
  process.on('message', ({ task, args: [value, wait = 0] }) => {
    fs.appendFileSync(log, 'start ' + value + '\\n');
    if (task === 'crash') process.exit(7);
    if (task === 'stuck') for (;;);
    setTimeout(() => {
      fs.appendFileSync(log, 'end ' + value + '\\n');
      process.send({ result: task === 'pid' ? process.pid : value });
    }, wait);
  });
  process.on('disconnect', () => process.exit(0));
`);

/** Many files whose types depend on each other: its graph needs far more than 64 MB. */
function heavyFiles() {
  const files = {};
  for (let i = 0; i < 200; i++) {
    const before = i ? `import { ${Array.from({ length: 40 }, (_, j) => `f${i - 1}_${j}`).join(', ')} } from './m${i - 1}';\n` : '';
    files[`src/m${i}.ts`] = before + Array.from({ length: 40 }, (_, j) => `export interface T${i}_${j} { a: string; next?: T${i}_${j}[] }\nexport function f${i}_${j}(x: T${i}_${j}) { return ${i ? `f${i - 1}_${j}(x as any)` : 'x.a'}; }`).join('\n');
  }
  return files;
}

const APP = {
  'package.json': '{ "name": "shop", "dependencies": { "express": "4" } }',
  'src/price.js': 'export function total(prices) {\n  return prices.reduce((sum, price) => sum + price, 0);\n}\n',
  'src/main.js': "import { total } from './price.js';\nexport function run() {\n  return total([1, 2]);\n}\n",
};

function folder(name, files) {
  const root = path.join(workingDirectory, name);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const small = folder('small', APP);
const heavy = folder('heavy', heavyFiles());

function publish(name, files) {
  const repository = path.join(hub, 'me', `${name}.git`);
  fs.mkdirSync(repository, { recursive: true });
  const git = (args, input) => execFileSync('git', ['-C', repository, ...args], { input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  git(['init', '--bare', '-q', '-b', 'main']);
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const who = `Ada <a@example.com> ${Math.floor(Date.now() / 1000)} +0000`;
  const changes = Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`).join('');
  git(['fast-import', '--quiet'], `commit refs/heads/main\nauthor ${who}\ncommitter ${who}\n${data('Work')}${changes}\n`);
}

/** Times differ between two runs of the same work. */
const timeless = (value) => {
  if (Array.isArray(value)) return value.map(timeless);
  if (value?.constructor !== Object) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/(Ms|At|^time)$/.test(key)).map(([key, item]) => [key, timeless(item)]));
};
const same = (actual, expected) => assert.deepStrictEqual(timeless(actual), timeless(expected));
const caught = (work) => work.then(() => assert.fail('it did not fail'), (error) => error);
const tooLarge = (error) => {
  assert.strictEqual(error.statusCode, 413, error.message);
  assert.strictEqual(error.code, 'PROJECT_TOO_LARGE');
  return true;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tests = [];
const test = (name, run) => tests.push([name, run]);

test('two first requests at once build the sample once, in the code process', async () => {
  await swapScript(script('counting.mjs', `
    import fs from 'fs';
    import ${JSON.stringify(new URL('codeProcess/child.js', src).href)};
    process.on('message', ({ task }) => fs.appendFileSync(${JSON.stringify(log)}, task + '\\n'));
  `));
  const [first, second] = await Promise.all([openProjectOf(), openProjectOf()]);
  assert.strictEqual(first, second);
  assert.strictEqual(first.analysis.fullName.length > 0, true);
  assert.deepStrictEqual(readLog(), ['sample']);
  await swapScript();
});

test('a saved sample is the same as a fresh one, with its files and today\'s dates', () => {
  const directory = path.join(workingDirectory, 'saved-sample');
  const file = path.join(workingDirectory, 'sample.json');
  saveSample(directory, file);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const day = 86_400_000;
  const old = JSON.stringify({ ...saved, savedAt: saved.savedAt - 30 * day }).replace(/"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/g, (_, date) => JSON.stringify(new Date(Date.parse(date) - 30 * day)));
  fs.writeFileSync(file, old);
  fs.rmSync(directory, { recursive: true });
  const minutes = (value) => JSON.stringify(value).replace(/"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/g, (_, date) => Math.round(Date.parse(date) / 600_000));
  assert.strictEqual(minutes(savedSample(directory, file)), minutes(saved.analysis));
  assert.ok(fs.existsSync(path.join(directory, 'package.json')), 'its files are missing');
  assert.strictEqual(savedSample(path.join(workingDirectory, 'elsewhere'), file), null);
  assert.strictEqual(savedSample(directory, path.join(workingDirectory, 'none.json')), null);
});

test('the process gives the same results as the server itself would', async () => {
  const root = path.join(workingDirectory, 'sample');
  const sample = buildSample(root);
  same(await inCodeProcess('sample', [root]), sample);
  const about = { name: 'demo', fullName: 'me/demo', url: null, branch: 'main', scannedAt: '2026-01-01T00:00:00.000Z', isSample: false };
  same(await inCodeProcess('overview', [root, about]), buildOverview(root, about));
  same(await inCodeProcess('twinGraph', [root]), TwinGraphGenerator.generateGraph(root));

  const file = 'server/services/stockService.ts';
  const before = fs.readFileSync(path.join(root, file), 'utf8');
  const changes = [{ path: file, before, after: before.replace(/export (async )?function (\w+)/, 'export $1function $2Renamed') }];
  assert.notStrictEqual(changes[0].after, before);
  same(await inCodeProcess('fileChanges', [changes, root, 'edit']), ImpactAnalyzer.analyzeFileChanges(changes, root, 'edit'));
  const described = { changeDescription: 'rename function placeOrder to submitOrder' };
  same(await inCodeProcess('changeRequest', [described, root]), ImpactAnalyzer.analyzeChangeRequest(described, root));

  const chunks = passagesOf(root);
  const found = chunks.filter((chunk) => chunk.name.includes('placeOrder'));
  const connected = connectedPassages(root, chunks, found, 4);
  assert.ok(connected.length > 0);
  same(await inCodeProcess('connections', [root, found.map(({ file, start, end }) => ({ file, start, end })), 4]), connected);
});

test('errors of a task arrive as the same kind', async () => {
  const unknown = { changeDescription: 'rename function doesNotExist to other' };
  const resolved = await caught(inCodeProcess('changeRequest', [unknown, small]));
  assert.ok(resolved instanceof TargetResolutionError, resolved.message);
  assert.deepStrictEqual(resolved.failure, (await caught((async () => ImpactAnalyzer.analyzeChangeRequest(unknown, small))())).failure);
  // Only the server itself throws this one today, so a stand-in sends it.
  await swapScript(script('errors.mjs', `
    process.on('message', ({ task }) => process.send({ error: { type: task, message: 'no', statusCode: 409, errors: [], stack: '' } }));
    process.on('disconnect', () => process.exit(0));
  `));
  assert.ok((await caught(inCodeProcess('ChangeInputError'))) instanceof ChangeInputError);
  const refused = await caught(inCodeProcess('ApiError'));
  assert.deepStrictEqual([refused.constructor.name, refused.statusCode, refused.message], ['ApiError', 409, 'no']);
  await swapScript();
});

test('the code process gets no secrets, and its own memory limit', async () => {
  await swapScript(script('environment.mjs', `
    import v8 from 'v8';
    process.on('message', async () => {
      // Even where there is a .env file, this process must not read it.
      process.chdir(${JSON.stringify(server)});
      const { env } = await import(${JSON.stringify(new URL('config/env.js', src).href)});
      process.send({ result: { names: Object.keys(process.env), secret: env.JWT_SECRET + env.DATABASE_URL, heap: v8.getHeapStatistics().heap_size_limit / 1048576 } });
    });
    process.on('disconnect', () => process.exit(0));
  `));
  process.env.NODE_OPTIONS = '--max-old-space-size=3000';
  const seen = await inCodeProcess('environment');
  delete process.env.NODE_OPTIONS;
  for (const name of ['DATABASE_URL', 'TEST_DATABASE_URL', 'JWT_SECRET', 'REFRESH_TOKEN_SECRET', 'NODE_OPTIONS', 'ONLY_IN_DOTENV']) assert.ok(!seen.names.includes(name), name);
  assert.strictEqual(seen.secret, '');
  assert.ok(seen.heap < 1000, `${seen.heap} MB`);
  await swapScript();
});

test('a project that needs more memory fails as too large, and the next job works', async () => {
  await memory(64);
  const first = caught(inCodeProcess('changeRequest', [{ changeDescription: 'remove src/m1.ts', fileName: 'src/m1.ts' }, heavy]));
  const next = inCodeProcess('twinGraph', [small]);
  tooLarge(await first);
  assert.ok((await next).nodes.length > 0);
  await memory(512);
});

test('a job that takes too long is ended, and one that crashes is an ordinary failure', async () => {
  await swapScript(standIn);
  const stuck = caught(inCodeProcess('stuck', ['stuck'], { timeLimit: 500 }));
  const crashed = caught(inCodeProcess('crash', ['crash']));
  const next = inCodeProcess('echo', ['next']);
  tooLarge(await stuck);
  const error = await crashed;
  assert.ok(!error.statusCode && /code 7/.test(error.message), error.message);
  assert.strictEqual(await next, 'next');
  await swapScript();
});

test('at most 20 jobs wait, the next one is refused at once', async () => {
  await swapScript(standIn);
  const accepted = Array.from({ length: 21 }, (_, index) => inCodeProcess('echo', [index, index ? 0 : 300]));
  const refused = await Promise.race([caught(inCodeProcess('echo', ['one too many'])), sleep(100).then(() => null)]);
  assert.strictEqual(refused?.statusCode, 503);
  assert.strictEqual((await Promise.all(accepted)).length, 21);
  await swapScript();
});

test('what runs alone, such as ranking on a small server, never overlaps a job and finds no code process', async () => {
  await swapScript(standIn);
  fs.rmSync(log, { force: true });
  const pid = await inCodeProcess('pid', ['a']);
  const isRunning = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  assert.ok(isRunning());
  const first = inCodeProcess('echo', ['b', 200]);
  const own = alone(async () => {
    assert.ok(!isRunning(), 'the code process is still there');
    fs.appendFileSync(log, 'start alone\n');
    await sleep(200);
    fs.appendFileSync(log, 'end alone\n');
  });
  const ranking = assessInWorker({}, {
    worker: pathToFileURL(script('ranking.mjs', `
      import fs from 'fs';
      import { parentPort } from 'worker_threads';
      const log = ${JSON.stringify(log)};
      fs.appendFileSync(log, 'start ranking\\n');
      setTimeout(() => { fs.appendFileSync(log, 'end ranking\\n'); parentPort.postMessage({}); }, 200);
    `)),
  });
  const last = inCodeProcess('echo', ['c']);
  await Promise.all([first, own, ranking, last]);
  const order = readLog().slice(2);
  assert.strictEqual(order.length, 8, order.join());
  for (let index = 0; index < order.length; index += 2) assert.strictEqual(order[index + 1], order[index].replace('start', 'end'), order.join());
  await swapScript();
});

test('a test script or the server is not kept running by the code process', () => {
  const file = script('once.mjs', `
    import { inCodeProcess } from ${JSON.stringify(new URL('codeProcess/client.js', src).href)};
    inCodeProcess('twinGraph', [${JSON.stringify(small)}]).then((graph) => console.log('nodes', graph.nodes.length > 0));
  `);
  const run = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30_000 });
  assert.strictEqual(run.status, 0, `${run.signal} ${run.stderr}`);
  assert.match(run.stdout, /nodes true/);
});

test('a small server makes room for the graph of another project before it builds it', () => {
  const other = folder('other', APP);
  getRepositoryGraph(small);
  assert.strictEqual(getRepositoryGraph(small).reused, true);
  const read = fs.readFileSync;
  let keptWhileBuilding;
  fs.readFileSync = (file, ...rest) => {
    if (keptWhileBuilding === undefined && String(file).startsWith(other)) {
      fs.readFileSync = read;
      keptWhileBuilding = getRepositoryGraph(small).reused;
    }
    return read(file, ...rest);
  };
  try {
    getRepositoryGraph(other);
  } finally {
    fs.readFileSync = read;
  }
  assert.strictEqual(keptWhileBuilding, false);
});

// From here on through the real server.
const { prisma } = await import('../config/database.js');
let address;

let visitors = 0;
class Browser {
  cookies = new Map();
  ip = `10.1.0.${++visitors}`;
  async request(method, route, body) {
    const response = await realFetch(`http://${address}${route.startsWith('/auth') ? '' : '/api/v1'}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '), 'X-Forwarded-For': this.ip },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
      this.cookies.set(name, value);
    }
    return { status: response.status, json: await response.json().catch(() => null) };
  }
  get = (route) => this.request('GET', route);
  post = (route, body = {}) => this.request('POST', route, body);
}

async function signUp() {
  const browser = new Browser();
  const result = await browser.post('/auth/register', { name: 'Person', email: `person${visitors}@example.test`, password: 'correct horse' });
  assert.strictEqual(result.status, 201, JSON.stringify(result.json));
  return Object.assign(browser, { id: result.json.data.id });
}

async function scanEnd(browser) {
  for (let tries = 0; tries < 1200; tries++) {
    const state = (await browser.get('/github/debug-state')).json.data;
    if ((state.finished || state.failed) && !GithubIngestionService.isScanning(browser.id)) return state;
    await sleep(50);
  }
  throw new Error('The scan did not end');
}
async function scan(browser, repo) {
  const started = await browser.post('/github/select-repo', { owner: 'me', repo });
  assert.strictEqual(started.status, 202, JSON.stringify(started.json));
  return scanEnd(browser);
}
const folderOf = (browser, repo) => path.join(server, 'scratch', 'repos', browser.id, 'me', repo);

test('a scan goes through the code process and shows each stage', async () => {
  const ada = await signUp();
  const state = await scan(ada, 'shop');
  assert.ok(state.finished, state.lastError);
  assert.deepStrictEqual(state.logs.filter((entry) => entry.status === 'success').map((entry) => entry.stageNumber), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.strictEqual(state.scannedFiles, 3);
  assert.strictEqual((await ada.get('/github/active-repo')).json.data.fullName, 'me/shop');
});

test('a project too large to read fails with a clear sentence, leaves no folder, and the open one stays', async () => {
  const ada = await signUp();
  await scan(ada, 'shop');
  await memory(64);
  const state = await scan(ada, 'heavy');
  await memory(512);
  assert.ok(state.failed);
  assert.match(state.lastError, /^This project is too large for this server\./);
  assert.strictEqual(state.logs.find((entry) => entry.status === 'failed').stageNumber, state.currentStageNumber);
  assert.ok(!fs.existsSync(folderOf(ada, 'heavy')), 'the folder is still there');
  assert.strictEqual((await ada.get('/github/active-repo')).json.data.fullName, 'me/shop');
});

test('a repository larger than the limit is refused before it is downloaded', async () => {
  const ada = await signUp();
  metadata.set('big', { name: 'big', full_name: 'me/big', owner: { login: 'me' }, size: 6 * 1024 });
  const state = await scan(ada, 'big');
  assert.match(state.lastError ?? '', /6 MB.*at most 5 MB/);
  assert.strictEqual(state.currentStageNumber, 3);
  assert.ok(!fs.existsSync(folderOf(ada, 'big')), 'it was downloaded');
});

test('a repository GitHub does not know ends the scan at once', async () => {
  const ada = await signUp();
  metadata.set('gone', null);
  const state = await scan(ada, 'gone');
  assert.match(state.lastError ?? '', /not found on GitHub/);
  assert.strictEqual(state.currentStageNumber, 3);
});

test('a second scan of the same account is refused while one runs', async () => {
  const ada = await signUp();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  metadata.set('shop', async () => {
    await held;
    return { name: 'shop', full_name: 'me/shop', owner: { login: 'me' }, size: 1 };
  });
  assert.strictEqual((await ada.post('/github/select-repo', { owner: 'me', repo: 'shop' })).status, 202);
  const second = await ada.post('/github/select-repo', { owner: 'me', repo: 'shop' });
  const third = await ada.post('/intelligence/scan', { repositoryId: 'shop', repoUrl: 'https://github.com/me/shop' });
  release();
  metadata.delete('shop');
  await scanEnd(ada);
  assert.deepStrictEqual([second.status, third.status], [409, 409]);
  assert.match(second.json.message, /already running/);
  assert.strictEqual((await ada.post('/github/select-repo', { owner: 'me', repo: 'shop' })).status, 202);
  await scanEnd(ada);
});

test('a scan that fails unexpectedly does not count as running', async () => {
  // No folder can be made for such an id, which no stage expects.
  await assert.rejects(GithubIngestionService.analyzeAndSelectRepository('me', 'shop', undefined, 'not an id'), /belongs to an account/);
  assert.strictEqual(GithubIngestionService.isScanning('not an id'), false);
  assert.strictEqual(GithubIngestionService.getScanState('not an id').failed, true);
});

test('scans are limited per account, simulations per visitor', async () => {
  const [ada, eve] = [await signUp(), await signUp()];
  eve.ip = ada.ip;
  const statuses = [];
  for (let index = 0; index < 6; index++) statuses.push((await ada.post('/github/select-repo', {})).status);
  assert.deepStrictEqual(statuses, [400, 400, 400, 400, 400, 429]);
  const refused = await ada.post('/intelligence/scan', {});
  assert.strictEqual(refused.status, 429);
  assert.match(refused.json.message, /Try again later/);
  assert.strictEqual((await eve.post('/github/select-repo', {})).status, 400);

  const visitor = new Browser();
  for (let index = 0; index < 60; index++) assert.strictEqual((await visitor.post('/twin/simulate')).status, 400);
  assert.strictEqual((await visitor.post('/twin/simulate')).status, 429);
  assert.strictEqual((await visitor.post('/twin/generate-fix')).status, 429);
});

await prisma.user.deleteMany();
await prisma.organization.deleteMany();
const { io } = await import('../server.js');
for (let tries = 0; !io.httpServer?.listening; tries++) {
  assert.ok(tries < 500, 'the server did not start');
  await sleep(20);
}
address = `127.0.0.1:${io.httpServer.address().port}`;
publish('shop', APP);
publish('big', APP);
publish('heavy', heavyFiles());
GithubIngestionService.cloneBase = pathToFileURL(hub).href;

console.log('Capacity');
const only = process.argv[2];
let failed = 0;
let ran = 0;
for (const [name, run] of tests) {
  if (only && !name.includes(only)) continue;
  ran++;
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ ${name}\n      ${String(error.message).split('\n').slice(0, 8).join('\n      ')}`);
    await swapScript();
    await memory(512);
  }
}
await prisma.user.deleteMany();
await prisma.organization.deleteMany();
await prisma.$disconnect();
await endCodeProcess();
process.chdir(os.tmpdir());
try {
  fs.rmSync(workingDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (error) {
  console.log(`      the temporary folder stayed: ${error.code}`);
}
console.log(failed ? `${failed} of ${ran} failed` : `All ${ran} capacity tests passed`);
process.exit(failed ? 1 : 0);
