import http from 'http';
import client from 'prom-client';

/**
 * Numbers about how the app is doing, for Prometheus. They never contain questions, code, or names of people and
 * projects: labels only take values from short, fixed lists.
 */
export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

const registers = [registry];

const requestTime = new client.Histogram({
  name: 'devmind_http_request_duration_seconds',
  help: 'Time from a request to its answer.',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60],
  registers,
});

const requests = new client.Counter({
  name: 'devmind_http_requests_total',
  help: 'Requests by how they ended: ok, refused (the request was at fault) or failed (the server was).',
  labelNames: ['result'],
  registers,
});

const geminiTime = new client.Histogram({
  name: 'devmind_gemini_request_duration_seconds',
  help: 'Time Gemini takes, by what it was asked for and how that ended.',
  labelNames: ['purpose', 'model', 'result'],
  buckets: [0.25, 0.5, 1, 2, 4, 8, 15, 25, 30],
  registers,
});

const questions = new client.Counter({
  name: 'devmind_questions_total',
  help: 'Questions on the Ask page, by how they ended.',
  labelNames: ['outcome'],
  registers,
});

const scanTime = new client.Histogram({
  name: 'devmind_scan_duration_seconds',
  help: 'Time to download and read a repository.',
  labelNames: ['result'],
  buckets: [2, 5, 10, 20, 40, 60, 120, 300, 600],
  registers,
});

// Known from the start: Prometheus only sees a count grow, so a first error that comes out of nowhere would stay hidden.
for (const result of ['ok', 'refused', 'failed']) requests.inc({ result }, 0);
for (const outcome of ['answered', 'not_in_project', 'search_only', 'no_reply']) questions.inc({ outcome }, 0);
for (const result of ['success', 'failed']) scanTime.zero({ result });

/**
 * The route as it is written in the code, such as /api/v1/history/:id. The address itself would give every id its own
 * time series. After an error Express no longer knows where a router is mounted, so the address fills that part in.
 */
export function routeOf(req) {
  const route = req.route?.path;
  if (route === undefined) return 'unmatched';
  const address = req.originalUrl.split('?')[0].split('/').filter(Boolean);
  if (typeof route !== 'string') return `/${address.join('/')}`;
  const own = route.split('/').filter(Boolean);
  return `/${[...address.slice(0, address.length - own.length), ...own].join('/')}`;
}

export function measureRequests(req, res, next) {
  const stop = requestTime.startTimer();
  res.on('finish', () => {
    const route = routeOf(req);
    // Docker asks for this every few seconds, which would drown what people do.
    if (route.endsWith('/health')) return;
    stop({ method: req.method, route, status: res.statusCode });
    requests.inc({ result: res.statusCode >= 500 ? 'failed' : res.statusCode >= 400 ? 'refused' : 'ok' });
  });
  next();
}

const GEMINI_RESULTS = ['success', 'daily_limit', 'minute_limit', 'overloaded', 'timeout', 'error'];

export function expectGemini(purpose, model) {
  for (const result of GEMINI_RESULTS) geminiTime.zero({ purpose, model, result });
}

const geminiResult = ({ status, isDailyLimit }) =>
  isDailyLimit ? 'daily_limit' : status === 429 ? 'minute_limit' : status === 503 ? 'overloaded' : status === 504 ? 'timeout' : 'error';

/** Runs a request to Gemini and notes how long it took and how it ended. */
export async function measureGemini(purpose, model, request) {
  const stop = geminiTime.startTimer({ purpose, model });
  try {
    const response = await request();
    stop({ result: 'success' });
    return response;
  } catch (error) {
    stop({ result: geminiResult(error) });
    throw error;
  }
}

export function countQuestion({ answerable, notice }) {
  questions.inc({ outcome: notice ? 'no_reply' : answerable === null ? 'search_only' : answerable ? 'answered' : 'not_in_project' });
}

export async function measureScan(scan) {
  const stop = scanTime.startTimer();
  try {
    const analysis = await scan();
    stop({ result: 'success' });
    return analysis;
  } catch (error) {
    stop({ result: 'failed' });
    throw error;
  }
}

/** Values that are looked up whenever Prometheus asks. */
export function watch({ countClients, checkDatabase }) {
  new client.Gauge({
    name: 'devmind_live_connections',
    help: 'Browsers connected for live updates.',
    registers,
    collect() {
      this.set(countClients());
    },
  });
  new client.Gauge({
    name: 'devmind_database_up',
    help: '1 when the database answers, 0 when it does not.',
    registers,
    async collect() {
      let timer;
      const tooLate = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('No answer from the database')), 2000);
      });
      this.set(await Promise.race([checkDatabase(), tooLate]).then(() => 1, () => 0));
      clearTimeout(timer);
    },
  });
}

/** On a port of its own, which the website does not pass on, so visitors cannot read the numbers. */
export function serveMetrics(port) {
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/metrics') return res.writeHead(404).end();
    try {
      const text = await registry.metrics();
      res.writeHead(200, { 'Content-Type': registry.contentType }).end(text);
    } catch {
      res.writeHead(500).end();
    }
  });
  return server.listen(port);
}
