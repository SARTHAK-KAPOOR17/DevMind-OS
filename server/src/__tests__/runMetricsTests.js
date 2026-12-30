import assert from 'assert';

/** No database and no real key: Gemini is replaced by a stand-in. */
Object.assign(process.env, { NODE_ENV: 'test', GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'first-model', DATABASE_URL: '', JWT_SECRET: 'test-secret' });

const { default: express } = await import('express');
const { countQuestion, measureRequests, measureScan, registry, serveMetrics, watch } = await import('../monitoring/metrics.js');
const { embed, generateJson } = await import('../ask/gemini.js');
const { errorHandler } = await import('../middleware/error.middleware.js');
const { logger } = await import('../utils/logger.js');
logger.silent = true;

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

/** The value of the one series with these labels, or null when it does not exist. */
async function valueOf(metric, labels, part = '') {
  const { values } = await registry.getSingleMetric(metric).get();
  return values.find((entry) => (entry.metricName ?? metric) === `${metric}${part}` && Object.entries(labels).every(([key, value]) => String(entry.labels[key]) === String(value)))?.value ?? null;
}

const listen = (server) => new Promise((resolve) => server.on('listening', () => resolve(`http://127.0.0.1:${server.address().port}`)));

const history = express.Router();
history.get('/', (_req, res) => res.json([]));
history.get('/select/:id', (_req, res) => res.json({}));
history.get('/broken/:id', (_req, _res, next) => next(new Error('Broken on purpose')));
const app = express();
app.use(measureRequests);
app.use('/api/v1/history', history);
app.get(['/health', '/api/health'], (_req, res) => res.json({}));
app.use(errorHandler);
const appServer = app.listen(0);
const website = await listen(appServer);

const REQUESTS = 'devmind_http_request_duration_seconds';
const GEMINI = 'devmind_gemini_request_duration_seconds';

console.log('Requests');
await test('requests are counted under the route in the code, not the address', async () => {
  await fetch(`${website}/api/v1/history/select/one?token=private`);
  await fetch(`${website}/api/v1/history/select/two`);
  await fetch(`${website}/api/v1/history`);
  assert.strictEqual(await valueOf(REQUESTS, { method: 'GET', route: '/api/v1/history/select/:id', status: 200 }, '_count'), 2);
  assert.strictEqual(await valueOf(REQUESTS, { route: '/api/v1/history', status: 200 }, '_count'), 1);
});
await test('a failing request keeps its route', async () => {
  await fetch(`${website}/api/v1/history/broken/secret-id`);
  assert.strictEqual(await valueOf(REQUESTS, { route: '/api/v1/history/broken/:id', status: 500 }, '_count'), 1);
});
await test('unknown addresses share one series', async () => {
  await fetch(`${website}/wp-login.php`);
  await fetch(`${website}/.env`);
  assert.strictEqual(await valueOf(REQUESTS, { route: 'unmatched', status: 404 }, '_count'), 2);
});
await test('the first error is visible, because counting starts at 0', async () => {
  for (const [result, count] of [['ok', 3], ['refused', 2], ['failed', 1]]) assert.strictEqual(await valueOf('devmind_http_requests_total', { result }), count, result);
  assert.strictEqual(await valueOf(GEMINI, { purpose: 'embedding', result: 'daily_limit' }, '_count'), 0);
});
await test('health checks are left out', async () => {
  await fetch(`${website}/api/health`);
  await fetch(`${website}/health`);
  assert.ok(!(await registry.metrics()).includes('route="/api/health"') && !(await registry.metrics()).includes('route="/health"'));
});

console.log('Gemini');
const realFetch = globalThis.fetch;
const geminiAnswers = async (status, body, run) => {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status });
  try {
    return await run().catch((error) => error);
  } finally {
    globalThis.fetch = realFetch;
  }
};
const ask = () => generateJson({ system: 's', prompt: 'my private question', schema: {} });
await test('answers and embeddings are told apart', async () => {
  const reply = await geminiAnswers(200, { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }, ask);
  assert.deepStrictEqual(reply, { model: 'first-model', value: { ok: true } });
  await geminiAnswers(200, { embeddings: [{ values: [1, 0] }] }, () => embed(['text']));
  assert.strictEqual(await valueOf(GEMINI, { purpose: 'answer', model: 'first-model', result: 'success' }, '_count'), 1);
  assert.strictEqual(await valueOf(GEMINI, { purpose: 'embedding', result: 'success' }, '_count'), 1);
});
await test('limits and failures are told apart, and still reach the caller', async () => {
  const daily = { error: { message: 'Quota', details: [{ violations: [{ quotaId: 'EmbedRequestsPerDayPerUser' }] }] } };
  const error = await geminiAnswers(429, daily, () => embed(['text']));
  assert.deepStrictEqual([error.status, error.isDailyLimit], [429, true]);
  await geminiAnswers(429, {}, () => embed(['text']));
  await geminiAnswers(503, {}, () => embed(['text']));
  await geminiAnswers(400, {}, () => embed(['text']));
  for (const result of ['daily_limit', 'minute_limit', 'overloaded', 'error']) assert.strictEqual(await valueOf(GEMINI, { purpose: 'embedding', result }, '_count'), 1, result);
});

console.log('Questions and scans');
await test('questions are counted by how they ended', async () => {
  assert.strictEqual(await valueOf('devmind_questions_total', { outcome: 'answered' }), 0);
  countQuestion({ answerable: true, notice: null });
  countQuestion({ answerable: false, notice: null });
  countQuestion({ answerable: null, notice: null });
  countQuestion({ answerable: null, notice: 'The AI model did not answer.' });
  for (const outcome of ['answered', 'not_in_project', 'search_only', 'no_reply']) assert.strictEqual(await valueOf('devmind_questions_total', { outcome }), 1, outcome);
});
await test('scans are timed, and a failed one still fails', async () => {
  assert.strictEqual(await measureScan(async () => 'analysis'), 'analysis');
  await assert.rejects(measureScan(async () => { throw new Error('No such repository'); }), /No such repository/);
  for (const result of ['success', 'failed']) assert.strictEqual(await valueOf('devmind_scan_duration_seconds', { result }, '_count'), 1, result);
});

console.log('What Prometheus reads');
let databaseAnswers = true;
watch({ countClients: () => 3, checkDatabase: async () => { if (!databaseAnswers) throw new Error('down'); } });
const metricsServer = serveMetrics(0);
const metrics = await listen(metricsServer);
await test('connections and the state of the database are looked up each time', async () => {
  const before = await (await fetch(`${metrics}/metrics`)).text();
  databaseAnswers = false;
  const after = await (await fetch(`${metrics}/metrics`)).text();
  assert.match(before, /^devmind_live_connections 3$/m);
  assert.match(before, /^devmind_database_up 1$/m);
  assert.match(after, /^devmind_database_up 0$/m);
});
await test('nothing private is in the numbers', async () => {
  const text = await (await fetch(`${metrics}/metrics`)).text();
  for (const secret of ['private', 'secret-id', 'test-key', 'wp-login', 'my private question']) assert.ok(!text.includes(secret), secret);
});
await test('only /metrics is served there, and the website does not have it', async () => {
  assert.strictEqual((await fetch(`${metrics}/`)).status, 404);
  assert.strictEqual((await fetch(`${website}/metrics`)).status, 404);
});

appServer.close();
metricsServer.close();
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
