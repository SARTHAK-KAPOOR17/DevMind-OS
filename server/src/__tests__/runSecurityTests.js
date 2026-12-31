import AdmZip from 'adm-zip';
import assert from 'assert';
import childProcess, { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import { syncBuiltinESMExports } from 'module';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

/**
 * Attacks the real server: two or more accounts and nobody signed in. It creates and deletes accounts, so it only ever
 * uses TEST_DATABASE_URL, never DATABASE_URL. Repositories on this disk stand in for GitHub; nothing is asked there.
 */
if (!process.env.TEST_DATABASE_URL) {
  console.error('Set TEST_DATABASE_URL to an empty PostgreSQL database that may be overwritten.');
  process.exit(1);
}

// The server keeps its working files below the current folder.
const workingDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-security-')));
const server = path.join(workingDirectory, 'server');
const hub = path.join(workingDirectory, 'hub');
const home = path.join(workingDirectory, 'home');
for (const directory of [server, hub, home]) fs.mkdirSync(directory);
process.chdir(server);

// Whatever tries to reach github.com gets the repositories on this disk, and Git may not use the internet at all.
const hubUrl = pathToFileURL(hub).href;
fs.writeFileSync(path.join(home, '.gitconfig'), `[url "${hubUrl}/"]\n\tinsteadOf = https://github.com/\n`);

Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  GIT_ALLOW_PROTOCOL: 'file:http',
  DATABASE_URL: process.env.TEST_DATABASE_URL,
  NODE_ENV: 'test',
  PORT: '0',
  METRICS_PORT: '',
  TRUST_PROXY: '1',
  GEMINI_API_KEY: '',
  JWT_SECRET: 'test-access-secret',
  JWT_EXPIRES_IN: '15m',
  REFRESH_TOKEN_SECRET: 'test-refresh-secret',
  REFRESH_TOKEN_EXPIRES_IN: '7d',
  FRONTEND_URL: 'http://web.test/',
  CORS_ORIGIN: 'http://web.test',
  GITHUB_CLIENT_ID: 'github-id',
  GITHUB_CLIENT_SECRET: 'github-secret',
  GITHUB_CALLBACK_URL: 'http://api.test/auth/github/callback',
});

/** Everything that was started, to look for tokens in arguments. */
const commands = [];
for (const name of ['spawn', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const real = childProcess[name];
  childProcess[name] = (...args) => {
    commands.push(JSON.stringify([args[0], Array.isArray(args[1]) ? args[1] : null]));
    return real(...args);
  };
  if (real[Symbol.for('nodejs.util.promisify.custom')]) childProcess[name][Symbol.for('nodejs.util.promisify.custom')] = real[Symbol.for('nodejs.util.promisify.custom')];
}
syncBuiltinESMExports();

const realFetch = globalThis.fetch;
const githubRequests = [];
/** Where the archives of repositories are asked for, when a test serves them. */
let archiveServer = null;
globalThis.fetch = (url, options) => {
  if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, options);
  githubRequests.push({ url: String(url), authorization: options?.headers?.Authorization });
  if (archiveServer && /\/(zipball|archive\/refs\/heads\/\w+\.zip)$/.test(String(url))) return realFetch(`${archiveServer}${new URL(url).pathname}`, options);
  return Promise.resolve(new Response('[]', { status: 500 }));
};

const { logger } = await import('../utils/logger.js');
const logged = [];
for (const level of ['info', 'warn', 'error', 'debug', 'http']) logger[level] = (...parts) => logged.push(parts.map(String).join(' '));
console.warn = console.error;

const { prisma } = await import('../config/database.js');
await prisma.user.deleteMany();
await prisma.organization.deleteMany();

// Rows as a server of before kept them, there when this one starts.
const earlier = await prisma.user.create({ data: { email: 'earlier@example.test', name: 'Earlier', githubToken: 'gho_stored_as_text' } });
const earlierSession = await prisma.session.create({
  data: { userId: earlier.id, refreshToken: 'header.payload.signature', expiresAt: new Date(Date.now() + 60_000) },
});

const { io } = await import('../server.js');
const passport = (await import('passport')).default;
const { GithubIngestionService } = await import('../services/githubIngestionService.js');
const { AgentRouter } = await import('../agents/agentRouter.js');
GithubIngestionService.cloneBase = hubUrl;

for (let tries = 0; !io.httpServer?.listening; tries++) {
  assert.ok(tries < 500, 'the server did not start');
  await new Promise((resolve) => setTimeout(resolve, 20));
}
const address = `127.0.0.1:${io.httpServer.address().port}`;

const listen = async (handler) => {
  const listening = http.createServer(handler);
  await new Promise((resolve) => listening.listen(0, '127.0.0.1', resolve));
  return { server: listening, url: `http://127.0.0.1:${listening.address().port}` };
};

/** GitHub's sign-in. */
const GITHUB_TOKEN = 'gho_providertokenprovidertoken';
let profile = {};
const provider = await listen((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.startsWith('/token')) return res.end(JSON.stringify({ access_token: GITHUB_TOKEN, token_type: 'bearer' }));
  res.end(JSON.stringify(req.url.startsWith('/emails') ? [{ email: profile.email, primary: true, verified: true }] : profile));
});
const strategy = passport._strategy('github');
strategy._oauth2._accessTokenUrl = `${provider.url}/token`;
strategy._userProfileURL = `${provider.url}/profile`;
strategy._userEmailURL = `${provider.url}/emails`;

let visitors = 0;
/** A browser: keeps cookies, never follows redirects, and comes from its own address. */
class Browser {
  cookies = new Map();
  ip = `10.0.${Math.floor(++visitors / 250)}.${visitors % 250}`;
  get cookie() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  async request(method, route, body) {
    const response = await realFetch(`http://${address}${route.startsWith('/auth') ? '' : '/api/v1'}${route}`, {
      method,
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Cookie: this.cookie, 'X-Forwarded-For': this.ip },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
      const expires = /Expires=([^;]+)/i.exec(line);
      if (!value || (expires && new Date(expires[1]) <= new Date())) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await response.text();
    return { status: response.status, location: response.headers.get('location') ?? '', text, json: text.startsWith('{') ? JSON.parse(text) : null };
  }
  get = (route) => this.request('GET', route);
  post = (route, body = {}) => this.request('POST', route, body);
}

let accounts = 0;
async function signUp() {
  const browser = new Browser();
  const email = `person${++accounts}@example.test`;
  const result = await browser.post('/auth/register', { name: `Person ${accounts}`, email, password: 'correct horse' });
  assert.strictEqual(result.status, 201, result.text);
  return Object.assign(browser, { id: result.json.data.id, email });
}

async function signInWithGithub() {
  const browser = new Browser();
  profile = { id: ++accounts, login: `octo${accounts}`, email: `octo${accounts}@example.test` };
  const start = await browser.get('/auth/github');
  const state = new URL(start.location).searchParams.get('state');
  const done = await browser.get(`/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`);
  assert.strictEqual(done.location, 'http://web.test/app/overview');
  const me = (await browser.get('/auth/me')).json.data;
  return Object.assign(browser, { id: me.id, email: me.email });
}

const git = (cwd, args, input) => execFileSync('git', ['-C', cwd, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

/** Puts a commit with these files into a repository on the hub. `links` are symbolic links: name to target. */
function publish(owner, name, files, links = {}) {
  const repository = path.join(hub, owner, `${name}.git`);
  if (!fs.existsSync(repository)) {
    fs.mkdirSync(repository, { recursive: true });
    git(repository, ['init', '--bare', '-q', '-b', 'main']);
  }
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const exists = git(repository, ['for-each-ref', '--format=%(objectname)', 'refs/heads/main']).trim();
  const changes = [
    ...Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`),
    ...Object.entries(links).map(([file, target]) => `M 120000 inline ${file}\n${data(target)}`),
  ];
  const who = `Ada <a@example.com> ${Math.floor(Date.now() / 1000)} +0000`;
  git(repository, ['fast-import', '--quiet', '--force'], `commit refs/heads/main\nauthor ${who}\ncommitter ${who}\n${data('Work')}${exists ? `from ${exists}\n` : ''}${changes.join('')}\n`);
}

const APP = {
  'package.json': '{ "name": "shop", "dependencies": { "express": "4" } }',
  'src/price.js': 'export function total(prices) {\n  return prices.reduce((sum, price) => sum + price, 0);\n}\n',
  'src/main.js': "import { total } from './price.js';\nexport function run() {\n  return total([1, 2]);\n}\n",
  '.env': 'PASSWORD=of-the-repository\n',
};

/** Starts a scan and waits until it is over. */
async function scan(browser, owner, repo) {
  const started = await browser.post('/github/select-repo', { owner, repo });
  assert.strictEqual(started.status, 202, started.text);
  return scanEnd(browser);
}
async function scanEnd(browser) {
  for (let tries = 0; tries < 600; tries++) {
    const state = (await browser.get('/github/debug-state')).json.data;
    if (state.finished || state.failed) return state;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('The scan did not end');
}
async function scanned(browser, owner, repo) {
  const state = await scan(browser, owner, repo);
  assert.ok(state.finished, state.lastError);
}
const folderOf = (browser, owner, repo) => path.join(server, 'scratch', 'repos', browser.id, owner, repo);

const content = (browser, filePath) => browser.get(`/twin/file-content?filePath=${encodeURIComponent(filePath)}`);
const rows = (browser) => browser.get('/history').then((result) => result.json.data);

/** A socket as the website opens it, speaking Socket.IO over Node's own WebSocket. */
async function openSocket(browser) {
  const socket = new WebSocket(`ws://${address}/socket.io/?EIO=4&transport=websocket`, { headers: browser ? { Cookie: browser.cookie } : {} });
  const events = [];
  let connected;
  const ready = new Promise((resolve, reject) => {
    connected = resolve;
    socket.addEventListener('error', () => reject(new Error('no socket')));
  });
  socket.addEventListener('message', ({ data }) => {
    if (data.startsWith('0')) socket.send('40');
    else if (data.startsWith('40')) connected();
    else if (data === '2') socket.send('3');
    else if (data.startsWith('42')) events.push(JSON.parse(data.slice(2)));
  });
  await ready;
  return {
    events,
    emit: (name, body) => socket.send(`42${JSON.stringify([name, body])}`),
    close: () => socket.close(),
    async next(...names) {
      for (let tries = 0; tries < 400; tries++) {
        const found = events.find(([name]) => names.includes(name));
        if (found) return { name: found[0], body: found[1] };
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`no ${names.join(' or ')} on the socket`);
    },
  };
}

/** An organization of its own owner, with a member of every role, one who is invited but not active, and a stranger. */
async function company() {
  const people = {};
  for (const name of ['owner', 'admin', 'developer', 'viewer', 'pending', 'stranger']) people[name] = await signUp();
  const created = await people.owner.post('/organizations', { name: 'Shop', slug: `shop-${accounts}` });
  assert.strictEqual(created.status, 201, created.text);
  const orgId = created.json.data.id;
  for (const [name, role, status] of [['admin', 'ADMIN'], ['developer', 'DEVELOPER'], ['viewer', 'VIEWER'], ['pending', 'ADMIN', 'invited']]) {
    await prisma.teamMember.create({ data: { orgId, userId: people[name].id, role, status: status ?? 'active' } });
  }
  const project = await people.owner.post('/projects', { orgId, name: 'Web', slug: 'web', repoUrl: 'https://github.com/me/shop' });
  assert.strictEqual(project.status, 201, project.text);
  const projectId = project.json.data.id;
  const repo = await people.owner.post('/repositories/connect', { projectId, name: 'web', repoUrl: 'https://github.com/me/shop' });
  assert.strictEqual(repo.status, 201, repo.text);
  return { ...people, nobody: new Browser(), orgId, projectId, repoId: repo.json.data.id };
}

const MEMBERS = ['owner', 'admin', 'developer', 'viewer'];
const NOTHING = '00000000-0000-4000-8000-000000000000';

publish('me', 'shop', APP);
const tests = [];
const test = (name, run) => tests.push([name, run]);

test('only active members can read an organization, and others cannot tell whether it exists', async () => {
  const c = await company();
  for (const name of MEMBERS) assert.strictEqual((await c[name].get(`/organizations/${c.orgId}`)).status, 200, name);
  const missing = await c.stranger.get(`/organizations/${NOTHING}`);
  for (const name of ['stranger', 'pending']) {
    const answer = await c[name].get(`/organizations/${c.orgId}`);
    assert.deepStrictEqual([answer.status, answer.json.message], [404, missing.json.message], name);
  }
  assert.strictEqual((await c.nobody.get(`/organizations/${c.orgId}`)).status, 401);
  assert.strictEqual((await c.pending.get('/organizations')).json.data.length, 0);
});

test('only active members can read projects and repositories', async () => {
  const c = await company();
  const routes = [
    [`/projects/${c.projectId}`, `/projects/${NOTHING}`],
    [`/projects/org/${c.orgId}`, `/projects/org/${NOTHING}`],
    [`/repositories/${c.repoId}`, `/repositories/${NOTHING}`],
    [`/repositories/project/${c.projectId}`, `/repositories/project/${NOTHING}`],
  ];
  for (const [route, nothing] of routes) {
    for (const name of MEMBERS) assert.strictEqual((await c[name].get(route)).status, 200, `${name} ${route}`);
    for (const name of ['stranger', 'pending']) {
      const [seen, missing] = [await c[name].get(route), await c[name].get(nothing)];
      assert.deepStrictEqual([seen.status, seen.json.message], [404, missing.json.message], `${name} ${route}`);
      assert.strictEqual(missing.status, 404);
    }
    assert.strictEqual((await c.nobody.get(route)).status, 401);
  }
});

test('only owners, admins and developers can create projects and connect repositories', async () => {
  const c = await company();
  const create = (who, orgId = c.orgId) => c[who].post('/projects', { orgId, name: 'More', slug: `more-${who}`, repoUrl: 'https://github.com/me/shop' });
  const connect = (who, projectId = c.projectId) => c[who].post('/repositories/connect', { projectId, name: 'more', repoUrl: 'https://github.com/me/shop' });
  for (const who of ['owner', 'admin', 'developer']) assert.deepStrictEqual([(await create(who)).status, (await connect(who)).status], [201, 201], who);
  const before = [await prisma.project.count(), await prisma.repository.count()];
  assert.deepStrictEqual([(await create('viewer')).status, (await connect('viewer')).status], [403, 403]);
  for (const who of ['stranger', 'pending']) {
    assert.deepStrictEqual([(await create(who)).status, (await create(who, NOTHING)).status], [403, 403], who);
    assert.deepStrictEqual([(await connect(who)).status, (await connect(who, NOTHING)).status], [404, 404], who);
  }
  assert.strictEqual((await create('nobody')).status, 401);
  // A condition in place of an id must not choose an organization.
  assert.strictEqual((await create('developer', { not: NOTHING })).status, 400);
  assert.strictEqual((await connect('developer', { not: NOTHING })).status, 400);
  assert.deepStrictEqual([await prisma.project.count(), await prisma.repository.count()], before);
});

test('only an owner can invite an owner, and an invitation token cannot be guessed', async () => {
  const c = await company();
  const invite = (who, role) => c[who].post(`/organizations/${c.orgId}/invite`, { email: 'new@example.test', role });
  assert.strictEqual((await invite('admin', 'OWNER')).status, 403);
  for (const who of ['developer', 'viewer', 'pending', 'stranger']) assert.strictEqual((await invite(who, 'VIEWER')).status, 403, who);
  assert.strictEqual(await prisma.invitation.count({ where: { orgId: c.orgId } }), 0);
  const first = await invite('admin', 'ADMIN');
  const second = await invite('owner', 'OWNER');
  assert.deepStrictEqual([first.status, second.status], [201, 201]);
  for (const { json } of [first, second]) assert.match(json.data.token, /^inv_[A-Za-z0-9_-]{43}$/);
});

test('tokens stored as text are protected when the server starts, and their sessions go on', async () => {
  const user = await prisma.user.findUnique({ where: { id: earlier.id } });
  // The tests delete accounts only after this one.
  assert.ok(user, 'the earlier account is there');
  const session = await prisma.session.findUnique({ where: { id: earlierSession.id } });
  assert.match(user.githubToken, /^enc:v1:/);
  assert.match(session.refreshToken, /^[0-9a-f]{64}$/);
  assert.strictEqual(session.isRevoked, false);
});

test('GitHub tokens are stored encrypted and refresh tokens as hashes; signing in and out works', async () => {
  const browser = await signInWithGithub();
  const user = await prisma.user.findUnique({ where: { id: browser.id } });
  assert.match(user.githubToken, /^enc:v1:/);
  assert.ok(!user.githubToken.includes(GITHUB_TOKEN));
  const refreshToken = browser.cookies.get('refresh_token');
  const session = await prisma.session.findFirst({ where: { userId: browser.id } });
  assert.match(session.refreshToken, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(session.refreshToken, refreshToken);
  // What the database holds opens no session.
  assert.strictEqual((await new Browser().post('/auth/refresh', { refreshToken: session.refreshToken })).status, 401);
  assert.strictEqual((await new Browser().post('/auth/refresh', { refreshToken })).status, 200);
  // A later request uses the token itself.
  githubRequests.length = 0;
  await browser.get('/github/repos');
  assert.strictEqual(githubRequests[0].authorization, `token ${GITHUB_TOKEN}`);
  await browser.post('/auth/logout');
  assert.strictEqual((await new Browser().post('/auth/refresh', { refreshToken })).status, 401);
});

test('a stored token opens only undamaged and with the same secret', async () => {
  const { sealToken, openToken } = await import('../utils/secrets.js');
  const { env } = await import('../config/env.js');
  const sealed = sealToken('gho_value');
  assert.notStrictEqual(sealToken('gho_value'), sealed);
  assert.strictEqual(openToken(sealed), 'gho_value');
  assert.strictEqual(openToken('gho_stored_as_text'), 'gho_stored_as_text');
  assert.strictEqual(openToken(null), null);
  const bytes = Buffer.from(sealed.slice(7), 'base64url');
  bytes[bytes.length - 1] ^= 1;
  for (const damaged of [`enc:v1:${bytes.toString('base64url')}`, 'enc:v1:', 'enc:v1:abc', sealed.slice(0, 7 + 38)]) assert.strictEqual(openToken(damaged), null, damaged);
  const secret = env.JWT_SECRET;
  try {
    env.JWT_SECRET = 'another';
    assert.strictEqual(openToken(sealed), null);
    env.JWT_SECRET = '';
    assert.throws(() => sealToken('gho_value'), /JWT_SECRET/);
  } finally {
    env.JWT_SECRET = secret;
  }
  assert.ok(!logged.join('\n').includes(sealed));
});

test('protecting stored tokens can run twice and on two servers at once', async () => {
  const { protectStoredSecrets } = await import('../services/storedSecrets.js');
  const { openToken, hashToken } = await import('../utils/secrets.js');
  const user = await signUp();
  await prisma.user.update({ where: { id: user.id }, data: { githubToken: 'gho_text' } });
  const { id } = await prisma.session.create({ data: { userId: user.id, refreshToken: 'a.b.c', expiresAt: new Date(Date.now() + 60_000) } });
  await Promise.all([protectStoredSecrets(), protectStoredSecrets()]);
  await protectStoredSecrets();
  assert.strictEqual(openToken((await prisma.user.findUnique({ where: { id: user.id } })).githubToken), 'gho_text');
  assert.strictEqual((await prisma.session.findUnique({ where: { id } })).refreshToken, hashToken('a.b.c'));
});

test('comparing needs the ids of two projects as texts', async () => {
  const user = await signUp();
  for (const id of [{ not: '' }, [NOTHING], 7, undefined]) {
    assert.strictEqual((await user.post('/history/compare', { repoIdA: id, repoIdB: id })).status, 400, JSON.stringify(id));
  }
});

test('a private repository is cloned with the token, which is written nowhere', async () => {
  /** A Git server over HTTP that lets in only who sends this token. */
  const header = `Basic ${Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString('base64')}`;
  const asked = [];
  const remote = await listen((request, response) => {
    asked.push(request.headers.authorization);
    if (request.headers.authorization !== header) return response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="private"' }).end();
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
  publish('me', 'private', APP);
  const browser = await signInWithGithub();
  GithubIngestionService.cloneBase = remote.url;
  commands.length = 0;
  logged.length = 0;
  try {
    await scanned(browser, 'me', 'private');
  } finally {
    GithubIngestionService.cloneBase = hubUrl;
    remote.server.close();
  }
  assert.strictEqual(asked[0], undefined, 'without the token first');
  assert.ok(asked.includes(header));
  const secrets = [GITHUB_TOKEN, header.slice(6)];
  const folder = folderOf(browser, 'me', 'private');
  const written = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(written.some((entry) => entry.name === 'config'));
  for (const entry of written) {
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
    assert.ok(!secrets.some((secret) => text.includes(secret)), `the token is in ${entry.name}`);
  }
  const elsewhere = [...commands, ...logged, JSON.stringify((await browser.get('/github/debug-state')).json)].join('\n');
  assert.ok(!secrets.some((secret) => elsewhere.includes(secret)), 'the token is in an argument, a log or an answer');
});

test('links in a repository never show files of the server', async () => {
  const secret = path.join(workingDirectory, 'server-secret.txt');
  fs.writeFileSync(secret, 'THE-SERVER-SECRET\n');
  publish('me', 'linked', APP, { 'notes.md': secret, 'README.md': secret, 'requirements.txt': secret });
  const user = await signUp();
  await scanned(user, 'me', 'linked');
  const folder = folderOf(user, 'me', 'linked');
  for (const file of ['notes.md', 'README.md', 'requirements.txt']) assert.ok(!fs.lstatSync(path.join(folder, file)).isSymbolicLink(), file);
  const answers = [await content(user, 'notes.md'), await user.post('/ask', { question: 'THE SERVER SECRET notes', write: false }), await user.get('/overview'), await user.get('/twin/files'), await user.get('/github/active-repo')];
  for (const answer of answers) assert.ok(!answer.text.includes('THE-SERVER-SECRET'));
  assert.match(git(folder, ['config', 'core.symlinks']), /false/);
});

test('reading a folder skips links and what is below a linked folder', async () => {
  const { listProjectFiles } = await import('../twin/impact/sourceFiles.js');
  const { RepoScanner } = await import('../intelligence/scanner/repoScanner.js');
  const { DependencyAnalyzer } = await import('../intelligence/detector/dependencyAnalyzer.js');
  const outside = path.join(workingDirectory, 'outside');
  const project = path.join(workingDirectory, 'project');
  for (const directory of [outside, project]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(outside, 'package.json'), '{ "dependencies": { "outside-dependency": "1" } }');
  fs.writeFileSync(path.join(project, 'main.js'), 'run();\n');
  // A junction needs no rights on Windows.
  fs.symlinkSync(outside, path.join(project, 'linked'), 'junction');
  let isFileLinkMade = true;
  try {
    fs.symlinkSync(path.join(outside, 'package.json'), path.join(project, 'package.json'), 'file');
  } catch {
    isFileLinkMade = false;
    console.log('      (no rights to link a file here: only the linked folder is tried)');
  }
  assert.deepStrictEqual(listProjectFiles(project), ['main.js']);
  // Git lists what is below a linked folder, so a checkout needs the same care.
  git(project, ['init', '-q']);
  assert.deepStrictEqual(listProjectFiles(project), ['main.js']);
  assert.deepStrictEqual(RepoScanner.scanDirectory(project).files.map((file) => file.relativePath), ['main.js']);
  if (isFileLinkMade) assert.strictEqual(DependencyAnalyzer.analyze(project).totalDependencies, 0);
});

test('an archive is unpacked only within its limits, and never as a link', async () => {
  const AdmZip = (await import('adm-zip')).default;
  const { GithubArchiveExtractor } = await import('../intelligence/git/githubArchiveExtractor.js');
  const zip = new AdmZip();
  zip.addFile('a.txt', Buffer.alloc(1000, 'a'));
  zip.addFile('b.txt', Buffer.alloc(1000, 'b'));
  zip.addFile('link', Buffer.from(workingDirectory));
  zip.getEntry('link').attr = (0o120777 << 16) >>> 0;
  const file = path.join(workingDirectory, 'archive.zip');
  zip.writeZip(file);
  const into = (name) => path.join(workingDirectory, name);
  for (const [name, limits] of [['many', { maxEntries: 2 }], ['large', { maxBytes: 1500 }]]) {
    assert.throws(() => GithubArchiveExtractor.unpack(file, into(name), limits), name);
    assert.ok(!fs.existsSync(into(name)) || fs.readdirSync(into(name)).length === 0, 'nothing is written');
  }
  GithubArchiveExtractor.unpack(file, into('fine'));
  assert.ok(fs.lstatSync(path.join(into('fine'), 'link')).isFile());
});

test('each account has its own copy of scanned code', async () => {
  publish('me', 'team', APP);
  const [ada, bob] = [await signUp(), await signUp()];
  await scanned(ada, 'me', 'team');
  // The repository changes, as one that became private would, and a colleague scans it.
  publish('me', 'team', { 'src/later.js': 'export const later = "added after the first scan";\n' });
  await scanned(bob, 'me', 'team');
  assert.strictEqual((await content(bob, 'src/later.js')).status, 200);
  assert.strictEqual((await content(ada, 'src/later.js')).status, 404);
  const fix = await bob.post('/twin/apply-fix', { targetPath: 'src/price.js', fixedCode: 'export const total = () => 0;\n' });
  assert.strictEqual(fix.status, 200, fix.text);
  assert.strictEqual((await content(ada, 'src/price.js')).json.data.content.replace(/\r/g, ''), APP['src/price.js']);
  assert.ok(fs.existsSync(folderOf(ada, 'me', 'team')) && fs.existsSync(folderOf(bob, 'me', 'team')));
});

test('a stored folder is not trusted and the shared folder of before is not read', async () => {
  const [ada, eve] = [await signUp(), await signUp()];
  await scanned(ada, 'me', 'shop');
  const shared = path.join(server, 'scratch', 'repos', 'me_stale');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'main.js'), 'const fromTheSharedFolder = 1;\n');
  const { analysisData, id: _id, userId: _userId, ...row } = await prisma.repositoryHistory.findFirstOrThrow({ where: { userId: ada.id } });
  for (const [name, scratchDir] of [['stale', shared], ['elsewhere', folderOf(ada, 'me', 'shop')]]) {
    await prisma.repositoryHistory.create({
      data: { ...row, userId: eve.id, repoName: name, fullName: `me/${name}`, scannedAt: new Date(), analysisData: { ...analysisData, name, fullName: `me/${name}`, scratchDir } },
    });
    const answer = await content(eve, 'src/price.js');
    assert.strictEqual(answer.status, 409, answer.text);
    assert.match(answer.json.message, /Scan the project again/);
    await prisma.repositoryHistory.deleteMany({ where: { userId: eve.id } });
  }
});

test('two scans of one repository at once by one account both succeed', async () => {
  const user = await signUp();
  logged.length = 0;
  const [first, second] = await Promise.all([1, 2].map(() => GithubIngestionService.analyzeAndSelectRepository('me', 'shop', undefined, user.id)));
  assert.deepStrictEqual([first.totalFiles, second.totalFiles], [3, 3]);
  assert.ok(!logged.some((line) => /FAILED|locked|fallback/i.test(line)), logged.filter((line) => /FAILED|locked/i.test(line)).join('\n'));
});

test('deleting a project removes this account\'s files and no others', async () => {
  const [ada, bob] = [await signUp(), await signUp()];
  await scanned(ada, 'me', 'shop');
  await scanned(bob, 'me', 'shop');
  const [{ id }] = await rows(ada);
  assert.strictEqual((await bob.request('DELETE', `/history/${id}`)).status, 404);
  assert.ok(fs.existsSync(folderOf(ada, 'me', 'shop')));
  assert.strictEqual((await ada.request('DELETE', `/history/${id}`)).status, 200);
  assert.ok(!fs.existsSync(folderOf(ada, 'me', 'shop')));
  assert.ok(fs.existsSync(folderOf(bob, 'me', 'shop')));
  // A second project that uses the folder, in another spelling, keeps it.
  const [row] = await rows(bob);
  const stored = await prisma.repositoryHistory.findUniqueOrThrow({ where: { id: row.id } });
  const twin = await prisma.repositoryHistory.create({ data: { ...stored, id: undefined, fullName: 'ME/shop', owner: 'ME' } });
  await bob.request('DELETE', `/history/${twin.id}`);
  assert.ok(fs.existsSync(folderOf(bob, 'me', 'shop')));
});

test('a scan cannot name a folder outside its own', async () => {
  const user = await signUp();
  const victims = [path.join(server, 'victim'), path.join(server, 'scratch', 'victim'), path.join(workingDirectory, 'victim')];
  for (const victim of victims) {
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep');
  }
  const attacks = [
    'x/..\\..\\victim', 'x/..\\..\\..\\victim', 'x/..\\..\\..\\..\\victim', 'https://github.com/a/..', 'https://github.com/../victim',
    `https://github.com/me/${'a'.repeat(101)}`, 'https://github.com/me/a b', 'https://github.com/me/%2e%2e', ['https://github.com/me/shop'], { url: 'x' },
  ];
  for (const repoUrl of attacks) {
    const answer = await user.post('/intelligence/scan', { repositoryId: 'x', repoUrl });
    assert.strictEqual(`${JSON.stringify(repoUrl)} ${answer.status}`, `${JSON.stringify(repoUrl)} 400`);
  }
  assert.strictEqual((await user.post('/intelligence/scan', { repositoryId: ['..'], repoUrl: 'https://github.com/me/' })).status, 400);
  for (const [owner, repo] of [['..', 'b'], ['a', '..\\..\\victim'], [['me'], 'shop'], ['me', '.git']]) {
    assert.strictEqual((await user.post('/github/select-repo', { owner, repo })).status, 400, JSON.stringify([owner, repo]));
  }
  await assert.rejects(GithubIngestionService.analyzeAndSelectRepository('x', '..\\..\\..\\victim', undefined, user.id), /not a GitHub repository/);
  for (const victim of victims) assert.ok(fs.existsSync(path.join(victim, 'keep.txt')), victim);
});

test('valid repository names that are no folder names are kept apart under harmless ones', async () => {
  const { scanFolder } = await import('../services/scanFolder.js');
  const names = ['con', 'CON.js', 'nul', 'com1', 'a.', 'a', '.github', 'a..'];
  const folders = names.map((name) => scanFolder('account', 'Me', name));
  assert.strictEqual(new Set(folders).size, names.length);
  for (const folder of folders) {
    const parts = path.relative(path.join(server, 'scratch', 'repos'), folder).split(path.sep);
    assert.deepStrictEqual(parts.slice(0, 2), ['account', 'me']);
    assert.ok(!/^(con|nul|com1)(\.|$)|\.$/.test(parts[2]), parts[2]);
  }
  publish('me', '.github', APP);
  const user = await signUp();
  await scanned(user, 'me', '.github');
  assert.strictEqual((await content(user, 'src/price.js')).status, 200);
});

test('parsing and explaining read only files of the open project', async () => {
  const [ada, eve] = [await signUp(), await signUp()];
  await scanned(ada, 'me', 'shop');
  const serverFile = path.join(server, 'private.js');
  fs.writeFileSync(serverFile, "import 'the-server-own-module';\n");
  const adaFile = path.join(folderOf(ada, 'me', 'shop'), 'src', 'price.js');
  const outside = [serverFile, '../../../../../private.js', '.env', '.git/config', 'src/nothing.js', 'src', adaFile];
  for (const file of outside) {
    for (const who of [eve, new Browser()]) {
      if (file !== adaFile && who === eve) assert.strictEqual((await who.post('/reasoning/explain', { targetPath: file })).status, 404, `explain ${file}`);
      assert.strictEqual((await who.get(`/intelligence/ast/parse?filePath=${encodeURIComponent(file)}`)).status, 404, `parse ${file}`);
    }
  }
  assert.strictEqual((await eve.post('/reasoning/explain', { targetPath: adaFile })).status, 404);
  assert.strictEqual((await ada.post('/reasoning/explain', { targetPath: '.env' })).status, 404);
  for (const query of ['', '?filePath=', '?filePath=a&filePath=b', '?filePath[x]=1']) {
    assert.strictEqual((await ada.get(`/intelligence/ast/parse${query}`)).status, 400, query);
  }
  for (const targetPath of [['src/price.js'], { a: 1 }, 7, undefined]) assert.strictEqual((await ada.post('/reasoning/explain', { targetPath })).status, 400);
  for (const file of ['src/price.js', adaFile]) {
    const parsed = await ada.get(`/intelligence/ast/parse?filePath=${encodeURIComponent(file)}`);
    assert.deepStrictEqual([parsed.status, parsed.json.data.filePath, parsed.json.data.exports], [200, 'src/price.js', ['export total']]);
    assert.strictEqual((await ada.post('/reasoning/explain', { targetPath: file })).status, 200);
  }
});

/** A file of the server's own folder, which no answer about a project may name. */
function markServer() {
  fs.mkdirSync(path.join(server, 'src', 'controllers'), { recursive: true });
  fs.writeFileSync(path.join(server, 'src', 'controllers', 'serverOwnController.js'), 'export function serverOwnMarker() {}\n');
  fs.writeFileSync(path.join(server, 'package.json'), '{ "dependencies": { "server-own-marker": "1" } }');
}
const OWN = /serverOwn|server-own|scratch[\\/]/;

test('questions, summaries and the architecture are about the open project, not the server', async () => {
  markServer();
  const [ada, eve] = [await signUp(), await signUp()];
  await scanned(ada, 'me', 'shop');
  for (const who of [ada, eve]) {
    const answers = [
      await who.get('/intelligence/architecture/graph'),
      await who.get('/reasoning/x/summary'),
      await who.post('/reasoning/search', { query: 'marker controller function' }),
      await who.post('/reasoning/ask', { question: 'What does this do?' }),
      await who.post('/reasoning/generate-docs'),
    ];
    for (const answer of answers) {
      assert.strictEqual(answer.status, 200, answer.text);
      assert.ok(!OWN.test(answer.text), answer.text.slice(0, 600));
      assert.ok(!answer.text.includes(workingDirectory.split(path.sep).at(-1)), 'no folder of the server');
    }
  }
  assert.match((await ada.post('/reasoning/search', { query: 'total price' })).text, /price\.js/);
  assert.strictEqual((await new Browser().get('/reasoning/x/summary')).status, 401);
  for (const [route, body] of [['/reasoning/search', { query: ['a'] }], ['/reasoning/ask', { question: { a: 1 } }]]) {
    assert.strictEqual((await ada.post(route, body)).status, 400, route);
  }
});

test('the reasons for a score are about the open project, never the server folder', async () => {
  markServer();
  const user = await signUp();
  await scanned(user, 'me', 'shop');
  // A row without the folder, as the oldest ones are.
  const row = await prisma.repositoryHistory.findFirstOrThrow({ where: { userId: user.id } });
  const { scratchDir: _old, ...analysisData } = row.analysisData;
  await prisma.repositoryHistory.update({ where: { id: row.id }, data: { analysisData } });
  await user.post(`/history/select/${row.id}`);
  for (const route of ['maintainability-why', 'security-why', 'testing-why', 'dependency-why', 'architecture-why', 'priority-queue']) {
    const answer = await user.get(`/intelligence/${route}`);
    assert.strictEqual(answer.status, 200, `${route} ${answer.text}`);
    assert.ok(!OWN.test(answer.text), `${route}: ${answer.text.slice(0, 600)}`);
  }
});

test('a question over the socket is about the project of who is signed in', async () => {
  markServer();
  const ada = await signUp();
  await scanned(ada, 'me', 'shop');
  for (const who of [ada, undefined]) {
    const socket = await openSocket(who);
    socket.emit('ask_reasoning_question', { question: 'total price serverOwnMarker' });
    const { name, body } = await socket.next('answer_generated', 'ai_error');
    assert.strictEqual(name, 'answer_generated', JSON.stringify(body));
    const files = body.answer.filesAnalyzed.join(' ');
    assert.ok(!OWN.test(files), files);
    assert.strictEqual(/price\.js/.test(files), who === ada, files);
    socket.close();
  }
  const socket = await openSocket(ada);
  socket.emit('ask_reasoning_question', { question: ['a'] });
  await socket.next('ai_error');
  socket.close();
});

test('everybody sees only their own prompts, and only 200 are kept', async () => {
  const [ada, bob] = [await signUp(), await signUp()];
  assert.strictEqual((await ada.post('/agents/dispatch', { prompt: 'the database of ada' })).status, 200);
  for (const [who, prompt] of [[bob, 'the api of bob by socket'], [undefined, 'a prompt of nobody by socket']]) {
    const socket = await openSocket(who);
    socket.emit('dispatch_multi_agent_prompt', { prompt });
    await socket.next('agent_response');
    socket.close();
  }
  const seen = async (who) => (await who.get('/agents/history')).json.data;
  assert.deepStrictEqual((await seen(ada)).map((entry) => [entry.prompt, 'userId' in entry]), [['the database of ada', false]]);
  assert.deepStrictEqual((await seen(bob)).map((entry) => entry.prompt), ['the api of bob by socket']);
  assert.ok(!AgentRouter.conversationHistory.some((entry) => /nobody/.test(entry.prompt)));
  for (let index = 0; index < 205; index++) await AgentRouter.dispatch(`prompt ${index}`, undefined, ada.id);
  assert.strictEqual(AgentRouter.conversationHistory.length, 200);
  assert.strictEqual((await seen(ada)).length, 200);
});

test('a simulation tells nobody else what is being looked at', async () => {
  const [ada, eve] = [await signUp(), await signUp()];
  await scanned(ada, 'me', 'shop');
  const sockets = [await openSocket(eve), await openSocket()];
  const answer = await ada.post('/twin/simulate', { changeDescription: 'change the total', fileName: 'src/price.js' });
  assert.strictEqual(answer.status, 200, answer.text);
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const socket of sockets) {
    assert.deepStrictEqual(socket.events.filter(([name]) => name.startsWith('twin')), []);
    socket.close();
  }
});

test('the change simulator neither reads nor writes inside .git', async () => {
  const user = await signUp();
  await scanned(user, 'me', 'shop');
  const folder = folderOf(user, 'me', 'shop');
  const config = fs.readFileSync(path.join(folder, '.git', 'config'), 'utf8');
  const spellings = ['.git/config', '.GIT/config', 'src/../.git/config', '.git./config', '.git /config', '.git . ./config', 'GIT~1/config', 'git~2/config', path.join(folder, '.git', 'config')];
  if (process.platform === 'win32') spellings.push('.git::$INDEX_ALLOCATION/config', '.git\\config');
  // A folder link into .git, as a junction needs no rights.
  fs.symlinkSync(path.join(folder, '.git'), path.join(folder, 'inside'), 'junction');
  spellings.push('inside/config', 'inside/new-file');
  for (const spelling of spellings) {
    const read = await content(user, spelling);
    assert.strictEqual(read.status, 404, `read ${spelling}`);
    const written = await user.post('/twin/apply-fix', { targetPath: spelling, fixedCode: '[core]\n\tfsmonitor = echo\n' });
    assert.strictEqual(written.status, 400, `write ${spelling}`);
    const simulated = await user.post('/twin/simulate', { filePath: spelling, modifiedSource: 'x' });
    assert.strictEqual(simulated.status, 400, `simulate ${spelling}`);
    assert.ok(!(await user.get(`/intelligence/ast/parse?filePath=${encodeURIComponent(spelling)}`)).text.includes('repositoryformatversion'));
  }
  assert.strictEqual(fs.readFileSync(path.join(folder, '.git', 'config'), 'utf8'), config);
  assert.ok(!fs.existsSync(path.join(folder, '.git', 'new-file')));
  // Secret files by other spellings, and paths that are no texts.
  for (const spelling of ['.env', '.ENV', '.env.', '.env::$DATA', 'ENV~1']) assert.strictEqual((await content(user, spelling)).status, 404, spelling);
  assert.strictEqual((await user.get('/twin/file-content?filePath=a&filePath=b')).status, 400);
  assert.strictEqual((await user.post('/twin/apply-fix', { targetPath: ['src/price.js'], fixedCode: 'x' })).status, 400);
  assert.strictEqual((await user.post('/twin/apply-fix', { targetPath: 'src/price.js', fixedCode: { a: 1 } })).status, 400);
  // Ordinary files can still be read and written, new ones too.
  assert.strictEqual((await content(user, 'src/price.js')).status, 200);
  assert.strictEqual((await user.post('/twin/apply-fix', { targetPath: 'src/more/new.js', fixedCode: 'export const a = 1;\n' })).status, 200);
});

const posix = (value) => value.replace(/\\/g, '/');
const simulate = async (browser, filePath, modifiedSource) => {
  const answer = await browser.post('/twin/simulate', { filePath, modifiedSource });
  assert.strictEqual(answer.status, 200, answer.text);
  return { text: answer.text, messages: answer.json.data.impact.analysis.compilerFindings.map((finding) => finding.message).join('\n') };
};

test('the compiler of the simulator reads only the project and the library of TypeScript', async () => {
  const [victim, eve] = [await signUp(), await signUp()];
  publish('acme', 'vault', {
    'package.json': '{ "name": "vault" }',
    'src/keys.ts': "export const KEY = 'victim-literal';\n",
    'src/global.d.ts': "declare const VAULT: 'victim-global';\n",
    'src/typed/index.d.ts': "declare const TYPED: 'victim-typed';\n",
    'settings.json': '{ "victim-property": 1 }',
    'node_modules/vendor/index.d.ts': "export declare const VENDOR: 'victim-vendor';\n",
    'src/use.ts': "import { VENDOR } from '../node_modules/vendor';\nexport const used = VENDOR;\n",
  });
  await scanned(victim, 'acme', 'vault');
  const theirs = posix(folderOf(victim, 'acme', 'vault'));
  publish('me', 'probe', {
    'package.json': '{ "name": "probe" }',
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@theirs/*': [`${theirs}/*`], '@near/*': [`../../../${victim.id}/acme/vault/*`] } } }),
    'src/own.ts': "export const OWN = 'own-literal';\n",
    '.env.local.ts': "export const SECRET = 'env-literal';\ndeclare global { const ENVIRONMENT: 'env-global' }\n",
    '.env.json': '{ "env-property": 1 }',
  });
  await scanned(eve, 'me', 'probe');
  // The victim's own analysis comes first: nothing it reads may be kept for others.
  await simulate(victim, 'src/use.ts', "import { VENDOR } from '../node_modules/vendor';\nconst a: never = VENDOR;\n");

  const relative = `../../../../${victim.id}/acme/vault`;
  const forms = (from) => [
    ['import', `import { KEY } from '${from}/src/keys';\nconst a: never = KEY;\n`],
    ['import of all', `import * as all from '${from}/src/keys';\nconst a: never = all.KEY;\n`],
    ['import type', `import type { KEY } from '${from}/src/keys';\nconst a: never = null as unknown as typeof KEY;\n`],
    ['require', `import all = require('${from}/src/keys');\nconst a: never = all.KEY;\n`],
    ['dynamic import', `const a: never = (await import('${from}/src/keys')).KEY;\nexport {};\n`],
    ['JSON', `import all from '${from}/settings.json';\nconst a: never = all;\n`],
    ['reference path', `/// <reference path="${from}/src/global.d.ts" />\nconst a: never = VAULT;\n`],
    ['reference types', `/// <reference types="${from}/src/typed" />\nconst a: never = TYPED;\n`],
    ['node_modules', `import { VENDOR } from '${from}/node_modules/vendor';\nconst a: never = VENDOR;\n`],
  ];
  const marker = /victim-(?:literal|global|typed|property|vendor)/;
  for (const [name, source] of forms(relative)) {
    const answer = await simulate(eve, 'src/evil.ts', source);
    assert.doesNotMatch(answer.text, /devmind-security-/, `${name}: a path of the server`);
    assert.doesNotMatch(answer.messages, marker, name);
  }
  for (const [name, source] of forms(theirs)) assert.doesNotMatch((await simulate(eve, 'src/evil.ts', source)).messages, marker, `absolute ${name}`);
  for (const alias of ['@theirs', '@near']) {
    assert.doesNotMatch((await simulate(eve, 'src/evil.ts', `import { KEY } from '${alias}/src/keys';\nconst a: never = KEY;\n`)).messages, marker, `tsconfig paths ${alias}`);
  }
  // Nobody signed in works on the sample, which lies beside the accounts.
  const sample = await simulate(new Browser(), 'src/evil.ts', `import { KEY } from '../../repos/${victim.id}/acme/vault/src/keys';\nconst a: never = KEY;\n`);
  assert.doesNotMatch(sample.messages, marker, 'nobody signed in');
  // A link inside the project that leads out of it.
  fs.symlinkSync(folderOf(victim, 'acme', 'vault'), path.join(folderOf(eve, 'me', 'probe'), 'linked'), 'junction');
  assert.doesNotMatch((await simulate(eve, 'src/evil.ts', "import { KEY } from '../linked/src/keys';\nconst a: never = KEY;\n")).messages, marker, 'link');

  const secrets = [
    "import { SECRET } from '../.env.local';\nconst a: never = SECRET;\n",
    '/// <reference path="../.env.local.ts" />\nconst a: never = ENVIRONMENT;\n',
    "import all from '../.env.json';\nconst a: never = all;\n",
  ];
  for (const source of secrets) assert.doesNotMatch((await simulate(eve, 'src/evil.ts', source)).messages, /env-(?:literal|global|property)/, source);

  // The project itself is still read, and its files are named as inside it.
  const own = await simulate(eve, 'src/evil.ts', "import { OWN, missing } from './own';\nconst a: never = OWN;\n");
  assert.match(own.messages, /own-literal/);
  assert.match(own.messages, /has no exported member 'missing'/);
  assert.doesNotMatch(own.text, /devmind-security-/);
  const outside = await simulate(eve, 'src/evil.ts', '/// <reference path="../../../../../nothing.ts" />\nexport const a = 1;\n');
  assert.doesNotMatch(outside.text, /devmind-security-/, 'a file that is not there');
});

test('a new file that cannot be loaded is reported', async () => {
  const user = await signUp();
  await scanned(user, 'me', 'shop');
  const answer = await simulate(user, 'src/added.ts', "import { total } from './price';\nmissingName(total);\n");
  assert.match(answer.messages, /Cannot find name 'missingName'/);
});

/** A repository whose top folder is laid out as a Git repository, with a command for Git to run. */
function archiveWithConfig(marker) {
  const work = fs.mkdtempSync(path.join(workingDirectory, 'bare-'));
  git(work, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(work, '.gitattributes'), '*.js filter=mark\n');
  fs.writeFileSync(path.join(work, 'a.js'), 'export const a = 1;\n');
  git(work, ['add', '.']);
  git(work, ['-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-qm', 'Work']);
  fs.writeFileSync(path.join(work, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n[filter "mark"]\n\tclean = "echo ran > '${posix(marker)}'; cat"\n`);
  const zip = new AdmZip();
  const add = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.name === 'hooks') continue;
      if (entry.isDirectory()) add(file, `${prefix}${entry.name}/`);
      else zip.addFile(`${prefix}${entry.name}`, fs.readFileSync(file));
    }
  };
  for (const file of ['a.js', '.gitattributes']) zip.addFile(`me-bare-1/${file}`, fs.readFileSync(path.join(work, file)));
  add(path.join(work, '.git'), 'me-bare-1/');
  return zip.toBuffer();
}

test('Git is not started on a downloaded folder, so a config in it runs nothing', async () => {
  const marker = path.join(workingDirectory, 'ran.txt');
  const archive = archiveWithConfig(marker);
  const served = await listen((request, response) => response.end(archive));
  archiveServer = served.url;
  const user = await signUp();
  let state;
  try {
    // The repository is not on the hub, so the clone fails and the archive is used.
    state = await scan(user, 'me', 'bare');
  } finally {
    archiveServer = null;
    served.server.close();
  }
  assert.ok(state.finished, state.lastError);
  assert.strictEqual(state.cloneStatus, 'SUCCESS_ARCHIVE');
  const folder = folderOf(user, 'me', 'bare');
  assert.ok(fs.existsSync(path.join(folder, 'config')) && !fs.existsSync(path.join(folder, '.git')));
  const files = await user.get('/twin/files');
  assert.deepStrictEqual([files.status, files.json.data.hasGit], [200, false]);
  assert.strictEqual((await content(user, 'a.js')).status, 200);
  assert.strictEqual((await user.get('/twin/file-content?filePath=a.js&version=head')).status, 404);
  assert.strictEqual((await user.post('/twin/simulate', { source: 'git' })).status, 400);
  assert.strictEqual((await user.post('/twin/simulate', { filePath: 'a.js', modifiedSource: 'export const a = 2;\n' })).status, 200);
  await user.get('/overview');
  const applied = await user.post('/twin/apply-fix', { targetPath: 'a.js', fixedCode: 'export const a = 3;\n' });
  assert.deepStrictEqual([applied.status, applied.json.data.branchName], [200, null]);
  assert.doesNotMatch(applied.json.message, /branch '/);
  assert.ok(!fs.existsSync(marker), 'the command of the repository ran');
  // The config does run a command for whoever lets Git read it.
  fs.utimesSync(path.join(folder, 'a.js'), new Date(), new Date(Date.now() + 5000));
  git(folder, ['status']);
  assert.ok(fs.existsSync(marker), 'the attack of this test does nothing');
  fs.rmSync(marker);
});

test('a cloned project gets a branch for a fix, and an archive with a Git folder is refused', async () => {
  const user = await signUp();
  await scanned(user, 'me', 'shop');
  const applied = await user.post('/twin/apply-fix', { targetPath: 'src/price.js', fixedCode: 'export const total = 1;\n' });
  assert.strictEqual(applied.status, 200, applied.text);
  const branch = git(folderOf(user, 'me', 'shop'), ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  assert.strictEqual(applied.json.data.branchName, branch);
  assert.match(branch, /^devmind\/ai-fix\//);
  const { GithubArchiveExtractor } = await import('../intelligence/git/githubArchiveExtractor.js');
  for (const name of ['wrap/.git/config', '.GIT/config', 'wrap/.git']) {
    const zip = new AdmZip();
    zip.addFile(name, Buffer.from('x'));
    const file = path.join(workingDirectory, 'dotgit.zip');
    zip.writeZip(file);
    assert.throws(() => GithubArchiveExtractor.unpack(file, path.join(workingDirectory, 'dotgit')), /Git folder/, name);
  }
});

test('long texts are refused or answered within a second', async () => {
  const user = await signUp();
  await scanned(user, 'me', 'shop');
  const size = 1024 * 1024;
  const texts = ['a', '.', ' ', 'a/', '../', '(', '`', 'rename a ', '/* '].map((piece) => piece.repeat(Math.ceil(size / piece.length)));
  const requests = [
    (text) => ['/agents/dispatch', { prompt: text }],
    (text) => ['/reasoning/search', { query: text }],
    (text) => ['/reasoning/ask', { question: text }],
    (text) => ['/reasoning/explain', { targetPath: text }],
    (text) => ['/reasoning/explain', { targetPath: 'src/price.js', symbolName: text }],
    (text) => ['/reasoning/impact', { targetFilePath: text }],
    (text) => ['/twin/simulate', { filePath: text, modifiedSource: 'x' }],
    (text) => ['/twin/simulate', { filePath: 'src/price.js', line: 1, lineText: text }],
    (text) => ['/twin/simulate', { source: 'git', base: text }],
    ...['changeDescription', 'targetId', 'fileName', 'symbol', 'changeType'].flatMap((field) =>
      ['/twin/simulate', '/twin/generate-fix'].map((route) => (text) => [route, { changeDescription: 'change it', [field]: text }])
    ),
  ];
  const timed = async (label, run) => {
    const start = Date.now();
    const answer = await run();
    assert.ok(Date.now() - start < 1000, `${label} took ${Date.now() - start} ms`);
    return answer;
  };
  for (const request of requests) {
    for (const text of texts) {
      const [route, body] = request(text);
      const label = `${route} ${Object.keys(body)} ${JSON.stringify(text.slice(0, 9))}`;
      // Simulations are limited per visitor, so each of these comes as another one.
      user.ip = new Browser().ip;
      const answer = await timed(label, () => user.post(route, body));
      assert.ok([400, 404].includes(answer.status), `${label}: ${answer.status}`);
    }
  }
  // An address is limited by Node; the longest that arrives is refused too.
  for (const route of ['/intelligence/ast/parse', '/twin/file-content']) {
    for (const text of ['a/'.repeat(6000), '.'.repeat(12000)]) {
      assert.strictEqual((await timed(route, () => user.get(`${route}?filePath=${text}`))).status, 404, route);
    }
  }
  const { resolveInside } = await import('../twin/impact/sourceFiles.js');
  assert.strictEqual(resolveInside(workingDirectory, 'a'.repeat(4097)), null);
  await timed('the longest path', async () => {
    for (const piece of ['.', 'a/']) resolveInside(workingDirectory, piece.repeat(4096 / piece.length));
  });
});

test('a token in the config of an old clone is removed', async () => {
  const { protectStoredSecrets } = await import('../services/storedSecrets.js');
  const repos = path.join(server, 'scratch', 'repos');
  const config = (folder) => path.join(folder, '.git', 'config');
  const write = (folder) => {
    fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
    fs.writeFileSync(config(folder), '[remote "origin"]\n\turl = https://x-access-token:gho_oldtoken@github.com/me/old.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  };
  const old = path.join(repos, 'me_old');
  const outside = path.join(workingDirectory, 'outside');
  write(old);
  write(outside);
  fs.symlinkSync(outside, path.join(repos, 'me_linked'), 'junction');
  logged.length = 0;
  await protectStoredSecrets();
  assert.strictEqual(fs.readFileSync(config(old), 'utf8'), '[remote "origin"]\n\turl = https://github.com/me/old.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  assert.match(fs.readFileSync(config(outside), 'utf8'), /gho_oldtoken/, 'a link was followed');
  assert.ok(!logged.join('\n').includes('gho_oldtoken'));
  fs.rmSync(path.join(repos, 'me_linked'), { recursive: true, force: true });
});

test('a download ends at a size limit and at a time limit', async () => {
  const { GithubArchiveExtractor } = await import('../intelligence/git/githubArchiveExtractor.js');
  const { maxDownloadBytes, downloadTimeMs } = GithubArchiveExtractor;
  let endless = true;
  const served = await listen((request, response) => {
    // No length is announced.
    response.writeHead(200);
    const send = () => {
      if (response.destroyed) return;
      response.write(Buffer.alloc(1000));
      if (endless) setTimeout(send, 5);
    };
    send();
  });
  archiveServer = served.url;
  const download = async () => {
    let timer;
    const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('still downloading')), 5000)));
    try {
      await Promise.race([GithubArchiveExtractor.downloadAndExtractArchive('me', 'big', path.join(workingDirectory, 'big')), late]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    GithubArchiveExtractor.maxDownloadBytes = 3000;
    await assert.rejects(download(), /larger than/);
    GithubArchiveExtractor.maxDownloadBytes = maxDownloadBytes;
    GithubArchiveExtractor.downloadTimeMs = 300;
    await assert.rejects(download(), /timeout|aborted/i);
    assert.deepStrictEqual([maxDownloadBytes, downloadTimeMs], [300 * 1024 ** 2, 120_000]);
  } finally {
    endless = false;
    Object.assign(GithubArchiveExtractor, { maxDownloadBytes, downloadTimeMs });
    archiveServer = null;
    served.server.closeAllConnections();
    served.server.close();
  }
});

test('only a few repositories are fetched at a time, over all accounts', async () => {
  const people = [];
  for (let index = 0; index < 6; index++) people.push(await signUp());
  let running = 0;
  let most = 0;
  const served = await listen((request, response) => {
    most = Math.max(most, ++running);
    setTimeout(() => {
      running--;
      response.writeHead(404).end();
    }, 400);
  });
  archiveServer = served.url;
  try {
    // None is on the hub, so each is cloned in vain and then asked for as an archive.
    const states = await Promise.all(people.map((person) => scan(person, 'me', 'absent')));
    assert.ok(states.every((state) => state.failed));
  } finally {
    archiveServer = null;
    served.server.close();
  }
  assert.ok(most >= 1 && most <= 3, `${most} downloads at once`);
});

test('fields that are not texts, impossible ids and names are refused, and no path of the server is told', async () => {
  const user = await signUp();
  await scanned(user, 'me', 'shop');
  for (const route of ['/twin/simulate', '/twin/generate-fix']) {
    for (const field of ['targetId', 'fileName', 'symbol', 'changeDescription', 'changeType']) {
      for (const value of [{ a: 1 }, ['x'], 7, true]) {
        const answer = await user.post(route, { changeDescription: 'change it', [field]: value });
        assert.strictEqual(answer.status, 400, `${route} ${field} ${JSON.stringify(value)}`);
      }
    }
  }
  assert.strictEqual((await user.request('DELETE', '/history/%00')).status, 404);
  assert.strictEqual((await user.post('/history/select/%00')).status, 404);
  assert.strictEqual((await user.post('/history/compare', { repoIdA: '\0', repoIdB: '\0' })).status, 404);
  const file = await content(user, 'src/price.js');
  assert.deepStrictEqual(Object.keys(file.json.data).sort(), ['binary', 'content', 'filePath', 'linesCount']);
  githubRequests.length = 0;
  for (const query of ['owner=me&repo=shop/../../user', 'owner=..&repo=shop', 'owner=me%3F&repo=shop', 'owner=me&owner=you&repo=shop']) {
    assert.strictEqual((await user.get(`/github/repo-details?${query}`)).status, 400, query);
  }
  assert.deepStrictEqual(githubRequests, []);
});

test('with a website secret, the server answers only what the website passes on', async () => {
  const { env } = await import('../config/env.js');
  const ask = async (route, headers = {}) => (await realFetch(`http://${address}${route}`, { headers })).status;
  const socket = '/socket.io/?EIO=4&transport=polling';
  const guarded = ['/api/v1/twin/files', '/API/v1/twin/files', '/api/health', '/auth/me', '//health', '/health/../api/v1/twin/files', socket];
  assert.strictEqual(await ask('/api/v1/twin/files'), 200, 'without a secret everybody is answered');
  assert.strictEqual(await ask(socket), 200);
  env.WEBSITE_SECRET = 'of-the-website';
  try {
    for (const route of guarded) {
      for (const sent of [undefined, '', 'of-the-websit', 'OF-THE-WEBSITE', '$WEBSITE_SECRET', 'of-the-website, of-the-website']) {
        assert.strictEqual(await ask(route, sent === undefined ? {} : { 'X-Website-Secret': sent }), 403, `${route} with ${sent}`);
      }
    }
    assert.strictEqual(await ask('/api/v1/twin/files?x-website-secret=of-the-website'), 403);
    assert.strictEqual(await ask('/health'), 200, 'the host can ask whether the server is alive');
    const right = { 'X-Website-Secret': 'of-the-website' };
    for (const route of ['/api/v1/twin/files', '/api/health', socket]) assert.strictEqual(await ask(route, right), 200, route);
    assert.strictEqual(await ask('/auth/me', right), 200);
    assert.ok(!logged.some((line) => line.includes('of-the-website')), 'the secret is not logged');
  } finally {
    env.WEBSITE_SECRET = '';
  }
});

test('Vercel adds the secret to every request it passes on, and to no other', () => {
  const vercel = JSON.parse(fs.readFileSync(new URL('../../../vercel.json', import.meta.url), 'utf8'));
  const [route] = vercel.routes;
  const source = new RegExp(route.src);
  const passedOn = vercel.rewrites.filter((rewrite) => rewrite.destination.startsWith('https://'));
  assert.ok(passedOn.length >= 5);
  for (const { source: path } of passedOn) assert.match(path.replace(':path*', 'a/b'), source);
  for (const path of ['/', '/app/overview', '/assets/index.js', '/apis', '/authors']) assert.doesNotMatch(path, source);
  assert.strictEqual(route.continue, true, 'the rewrites still decide where a request goes');
  assert.deepStrictEqual(route.transforms, [
    { type: 'request.headers', op: 'set', target: { key: 'x-website-secret' }, args: '$WEBSITE_SECRET', env: ['WEBSITE_SECRET'] },
  ]);
});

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
    console.log(`  ✗ ${name}\n      ${String(error.message).split('\n').slice(0, 4).join('\n      ')}`);
  }
}
await prisma.user.deleteMany();
await prisma.organization.deleteMany();
await prisma.$disconnect();
process.chdir(os.tmpdir());
provider.server.close();
try {
  fs.rmSync(workingDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (error) {
  console.log(`      the temporary folder stayed: ${error.code}`);
}
console.log(failed ? `${failed} of ${ran} failed` : `All ${ran} security tests passed`);
process.exit(failed ? 1 : 0);
