import assert from 'assert';
import http from 'http';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { block, finish, standIn, temporary, test, until, onTestDatabase, writeScan } from './bugFinderShared.js';

/** The live connection. It creates and deletes accounts, so it only ever uses TEST_DATABASE_URL. */
onTestDatabase();
process.chdir(temporary);

const { prisma } = await import('../config/database.js');
const { attachLive } = await import('../live/socket.js');
const { publish } = await import('../live/events.js');
const { AuthService } = await import('../services/auth.service.js');
const { createBugFinder } = await import('../bugFinder/runner.js');
const store = await import('../bugFinder/store.js');
const { hashToken } = await import('../utils/secrets.js');
const { default: authRoutes } = await import('../routes/auth.routes.js');

const app = express();
app.use(cookieParser(), express.json());
app.use('/auth', authRoutes);
const server = http.createServer(app);
const io = attachLive(server, { checkEvery: 100 });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const stamp = Date.now();
let made = 0;
async function signedIn() {
  const user = await prisma.user.create({ data: { email: `live-${stamp}-${made++}@test.local`, name: 'Tester' } });
  return { user, ...(await AuthService.createSession(await prisma.user.findUnique({ where: { id: user.id } }))), id: user.id };
}

/** Just enough of the Socket.IO protocol to set the cookie and the origin, which a browser does by itself. */
function connect({ token, origin = 'http://web.test' } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`, { headers: { ...(origin ? { Origin: origin } : {}), ...(token ? { Cookie: `devmind_token=${token}` } : {}) } });
  const client = { events: [], closed: false, ready: null, socket };
  client.opened = new Promise((resolve) => {
    socket.onmessage = ({ data }) => {
      if (data.startsWith('0')) socket.send('40');
      else if (data === '2') socket.send('3');
      else if (data.startsWith('41')) socket.close();
      else if (data.startsWith('42')) {
        const [name, payload] = JSON.parse(data.slice(2));
        if (name === 'live:ready') {
          client.ready = payload;
          resolve(true);
        } else if (name.startsWith('bugs:')) client.events.push({ name, ...payload });
      }
    };
    socket.onclose = () => {
      client.closed = true;
      resolve(false);
    };
    socket.onerror = () => {};
  });
  client.send = (name, data) => socket.send(`42${JSON.stringify([name, data])}`);
  return client;
}
const open = async (options) => {
  const client = connect(options);
  assert.ok(await client.opened, 'not connected');
  return client;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

const ada = await signedIn();
const bob = await signedIn();

console.log('Live connection');
await test('without a sign-in a socket joins no room, and nobody can choose one', async () => {
  const stranger = await open();
  const forged = await open({ token: jwt.sign({ userId: ada.id, sessionId: 'x' }, 'wrong') });
  assert.deepStrictEqual([stranger.ready.signedIn, forged.ready.signedIn], [false, false]);
  for (const name of ['join_project', 'join_repo_scan', 'join']) stranger.send(name, `user:${ada.id}`);
  await settle();
  publish(ada.id, 'bugs:found', { bugs: [1] });
  await settle();
  assert.deepStrictEqual([stranger.events, forged.events], [[], []]);
  stranger.socket.close();
  forged.socket.close();
});
await test('a foreign origin is turned away, by any transport', async () => {
  for (const origin of ['https://evil.example', 'http://web.test.evil.example', 'null']) {
    const client = connect({ token: ada.accessToken, origin });
    assert.strictEqual(await client.opened, false, origin);
    const polled = await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: origin } });
    assert.strictEqual(polled.status, 403, origin);
  }
});
await test('one account never receives the events of another', async () => {
  const [first, second] = [await open({ token: ada.accessToken }), await open({ token: bob.accessToken })];
  publish(ada.id, 'bugs:state', { projectId: 'p', state: 'done' });
  await until(() => first.events.length === 1, 'the event');
  await settle();
  assert.deepStrictEqual(second.events, []);
  first.socket.close();
  second.socket.close();
});
await test('a socket ends when its sign-in expires', async () => {
  const session = await prisma.session.findFirst({ where: { userId: ada.id } });
  const token = jwt.sign({ userId: ada.id, sessionId: session.id }, process.env.JWT_SECRET, { expiresIn: 2 });
  const client = await open({ token });
  assert.ok(client.ready.signedIn);
  await until(() => client.closed, 'the end');
  const again = await open({ token });
  assert.strictEqual(again.ready.signedIn, false);
  again.socket.close();
});
await test('signing out ends the sockets of that sign-in at once, and only those', async () => {
  const other = await AuthService.createSession(ada.user);
  const [out, stays] = [await open({ token: other.accessToken }), await open({ token: ada.accessToken })];
  await fetch(`http://127.0.0.1:${port}/auth/logout`, { method: 'POST', headers: { Cookie: `refresh_token=${other.refreshToken}` } });
  await until(() => out.closed, 'the end');
  publish(ada.id, 'bugs:state', { state: 'done' });
  await until(() => stays.events.length === 1, 'the event');
  assert.deepStrictEqual(out.events, []);
  stays.socket.close();
});
await test('a sign-in ended in some other way is noticed', async () => {
  const session = await AuthService.createSession(bob.user);
  const client = await open({ token: session.accessToken });
  await prisma.session.updateMany({ where: { refreshToken: hashToken(session.refreshToken) }, data: { isRevoked: true } });
  await until(() => client.closed, 'the end');
});
await test('what happened while a page was not connected is all there over HTTP', async () => {
  const root = writeScan(ada.id, 'me', 'live', { 'src/a.js': `${block('a', 12, ['x.y = 1; // BUG_crash'])}\n` });
  const analysis = { owner: 'me', name: 'live', fullName: 'me/live', cloneUrl: 'https://github.com/me/live.git', scratchDir: root, scannedAt: new Date().toISOString() };
  const row = await prisma.repositoryHistory.create({ data: { userId: ada.id, fullName: 'me/live', repoName: 'live', owner: 'me', repoUrl: analysis.cloneUrl, analysisData: analysis } });
  await store.saveConsent(ada.id, row.id, true);
  const finder = createBugFinder({ generate: standIn(), risk: () => ({ state: 'ready', files: [{ path: 'src/a.js' }] }) });
  const project = { historyId: row.id, analysis };
  await finder.start({ userId: ada.id }, project);
  await finder.finished(ada.id, row.id);
  const late = await open({ token: ada.accessToken });
  await settle();
  assert.deepStrictEqual(late.events, []);
  const view = await finder.view(ada.user, project);
  assert.deepStrictEqual([view.state, view.bugs.length], ['done', 1]);
  late.socket.close();
});

io.close();
await prisma.user.deleteMany({ where: { email: { startsWith: `live-${stamp}-` } } });
await prisma.$disconnect();
finish();
