import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, beforeEach, test } from 'node:test';
import { createWaker } from './serverWaker.js';

/** Stands for the host and the server behind it. `answer` decides what comes back. */
let answer;
let seen;
const host = createServer((request, response) => {
  seen.push(`${request.method} ${request.url}`);
  answer(request, response);
});
await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${host.address().port}`;
after(() => {
  host.closeAllConnections();
  host.close();
});

const send = (response, status, body) => {
  const isJson = typeof body === 'object';
  response.writeHead(status, { 'content-type': isJson ? 'application/json' : 'text/html' });
  response.end(isJson ? JSON.stringify(body) : body);
};
const awake = (_request, response) => send(response, 200, { ok: true });
const asleep = (_request, response) => send(response, 502, '<h1>502</h1>');
/** Asleep for the given time, then awake. */
const startsIn = (ms) => {
  const end = Date.now() + ms;
  return (...both) => (Date.now() < end ? asleep : awake)(...both);
};

/** Generous, so that a slow computer changes no result. Tests that need a short time set it. */
const TIMES = { idle: 60_000, quiet: 10_000, pause: 20, question: 10_000, limit: 20_000 };
const open = (times) => {
  const waker = createWaker(`${address}/health`, { ...TIMES, ...times });
  const messages = [];
  waker.subscribe(() => messages.push(waker.isStarting()));
  return { ...waker, messages };
};
const count = (line) => seen.filter((entry) => entry === line).length;

beforeEach(() => {
  seen = [];
  answer = awake;
});

test('a server that is awake answers at once, without a message', async () => {
  const { serverFetch, messages } = open();
  assert.equal((await serverFetch(`${address}/data`)).status, 200);
  assert.equal((await serverFetch(`${address}/data`)).status, 200);
  assert.equal((await serverFetch(`${address}/change`, { method: 'POST' })).status, 200);
  assert.equal(count('GET /health'), 1);
  assert.deepEqual(messages, []);
});

test('reading waits for a sleeping server, and the message comes and goes', async () => {
  answer = startsIn(300);
  const { serverFetch, messages } = open({ quiet: 50 });
  const answers = await Promise.all([serverFetch(`${address}/a`), serverFetch(`${address}/b`)]);
  assert.deepEqual(answers.map(({ status }) => status), [200, 200]);
  assert.deepEqual(await answers[0].json(), { ok: true });
  assert.deepEqual(messages, [true, false]);
});

test('a short wait is not worth a message', async () => {
  answer = startsIn(25);
  const { serverFetch, messages } = open();
  assert.equal((await serverFetch(`${address}/data`)).status, 200);
  assert.deepEqual(messages, []);
});

test('a change is sent once, after the server is awake', async () => {
  answer = startsIn(150);
  const { serverFetch } = open();
  assert.equal((await serverFetch(`${address}/change`, { method: 'POST' })).status, 200);
  assert.equal(count('POST /change'), 1);
  assert.equal(seen.at(-1), 'POST /change');
});

test('a change that fails on the way is never sent again', async () => {
  const { serverFetch } = open();
  await serverFetch(`${address}/data`);
  answer = asleep;
  assert.equal((await serverFetch(`${address}/change`, { method: 'POST' })).status, 502);
  assert.equal(count('POST /change'), 1);
});

test('the server is woken again after a long pause', async () => {
  const { serverFetch } = open({ idle: 50 });
  await serverFetch(`${address}/data`);
  await new Promise((resolve) => setTimeout(resolve, 80));
  answer = startsIn(100);
  assert.equal((await serverFetch(`${address}/change`, { method: 'POST' })).status, 200);
  assert.equal(count('POST /change'), 1);
});

test('the server\'s own errors are passed on at once', async () => {
  answer = (request, response) => (request.url === '/health' ? awake(request, response) : send(response, 503, { message: 'No database' }));
  const { serverFetch } = open();
  const response = await serverFetch(`${address}/data`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).message, 'No database');
  assert.equal(count('GET /data'), 1);
});

test('one address that always fails is not asked forever', async () => {
  answer = (request, response) => (request.url === '/health' ? awake : asleep)(request, response);
  const { serverFetch } = open();
  assert.equal((await serverFetch(`${address}/broken`)).status, 502);
  assert.equal(count('GET /broken'), 4);
});

test('a server that never starts ends the wait and the message', async () => {
  answer = asleep;
  const { serverFetch, messages } = open({ quiet: 50, limit: 400 });
  assert.equal((await serverFetch(`${address}/data`)).status, 502);
  assert.deepEqual(messages, [true, false]);
});

test('the message stays until the data is there, not only until the server is awake', async () => {
  const end = Date.now() + 200;
  answer = (request, response) => {
    if (Date.now() < end) asleep(request, response);
    else if (request.url === '/health') awake(request, response);
    else setTimeout(awake, 300, request, response);
  };
  const { serverFetch, ready, isStarting, messages } = open({ quiet: 50 });
  const page = serverFetch(`${address}/data`);
  await ready();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isStarting(), true);
  assert.equal((await page).status, 200);
  assert.deepEqual(messages, [true, false]);
});

test('a slow answer of a server that is awake brings no message', async () => {
  answer = (request, response) => (request.url === '/health' ? awake(request, response) : setTimeout(awake, 200, request, response));
  const { serverFetch, messages } = open({ quiet: 150 });
  await serverFetch(`${address}/warm-up`);
  messages.length = 0;
  assert.equal((await serverFetch(`${address}/data`)).status, 200);
  assert.deepEqual(messages, []);
});

test('a question that hangs is asked again', async () => {
  let hangs = 1;
  answer = (request, response) => {
    if (request.url === '/health' && hangs-- > 0) return;
    awake(request, response);
  };
  const { ready, messages } = open({ quiet: 50, question: 500 });
  await ready();
  assert.equal(count('GET /health'), 2);
  assert.deepEqual(messages, [true, false]);
});

test('without a connection it fails at once, without a message', async () => {
  const messages = [];
  const waker = createWaker('http://127.0.0.1:1/health', TIMES);
  waker.subscribe(() => messages.push(waker.isStarting()));
  await assert.rejects(waker.serverFetch('http://127.0.0.1:1/data'), TypeError);
  await assert.rejects(waker.serverFetch('http://127.0.0.1:1/change', { method: 'POST' }), TypeError);
  assert.deepEqual(messages, []);
});

test('a page that is left stops waiting', async () => {
  answer = startsIn(1000);
  const { serverFetch } = open();
  const page = new AbortController();
  setTimeout(() => page.abort(), 50);
  await assert.rejects(serverFetch(`${address}/data`, { signal: page.signal }), { name: 'AbortError' });
});
