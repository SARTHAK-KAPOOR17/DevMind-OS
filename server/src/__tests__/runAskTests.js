import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

/** Never uses the real key: Gemini is replaced by a stand-in, so these tests cost nothing and work offline. */
Object.assign(process.env, { NODE_ENV: 'test', GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'first-model', DATABASE_URL: '', JWT_SECRET: 'test-secret' });
const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-ask-'));
process.chdir(workingDirectory);

const { default: express } = await import('express');
const { chunkFile, chunkProject } = await import('../ask/chunker.js');
const { KeywordIndex, stem, words } = await import('../ask/keywordIndex.js');
const { findPassages } = await import('../ask/search.js');
const { answerQuestion, checkCitations } = await import('../ask/answer.js');
const { passagesOf } = await import('../ask/projectIndex.js');
const { maskSecrets } = await import('../overview/secrets.js');
const { SAMPLE_FILES } = await import('../overview/sampleProject.js');
const { env } = await import('../config/env.js');
const { logger } = await import('../utils/logger.js');
const { errorHandler } = await import('../middleware/error.middleware.js');
const { default: apiRoutes } = await import('../routes/index.js');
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
    console.error(`FAIL  ${name}\n      ${error.stack}`);
  }
};

const write = (root, files) => {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
};
const project = (files) => write(fs.mkdtempSync(path.join(workingDirectory, 'project-')), files);
const sample = chunkProject(project(SAMPLE_FILES));

// ---- the stand-in for Gemini ----
const realFetch = globalThis.fetch;
let gemini = () => ({ status: 200, value: { answerable: true, answer: 'Yes [1].' } });
let sent = [];
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return realFetch(url, options);
  const call = { url: String(url), headers: options.headers, body: JSON.parse(options.body) };
  sent.push(call);
  const { status, value, raw } = gemini(call);
  const body = status === 200 ? { candidates: [{ content: { parts: [{ text: raw ?? JSON.stringify(value) }] } }] } : { error: { message: 'no' } };
  return new Response(JSON.stringify(body), { status });
};
const withGemini = async (reply, run) => {
  sent = [];
  gemini = reply;
  return run();
};

console.log('Cutting code into passages');
await test('every line of every file is in a passage, with the right numbers', () => {
  for (const [file, source] of Object.entries(SAMPLE_FILES)) {
    const lines = source.split('\n');
    const covered = new Set();
    for (const chunk of chunkFile(file, source)) {
      chunk.text.split('\n').forEach((line, index) => {
        covered.add(chunk.start + index);
        if (!line.includes('•')) assert.strictEqual(line, lines[chunk.start + index - 1], `${file}:${chunk.start + index}`);
      });
      assert.strictEqual(chunk.end - chunk.start + 1, chunk.text.split('\n').length);
    }
    lines.forEach((line, index) => assert.ok(!line.trim() || covered.has(index + 1), `${file}:${index + 1} is missing`));
  }
});
await test('functions, methods and routes give a passage its name', () => {
  const long = (name) => `  ${name}() {\n${'    work();\n'.repeat(12)}  }\n`;
  const names = chunkFile('a.ts', `class Shop {\n${long('open')}${long('close')}${long('restock')}}\n`).map((chunk) => chunk.name);
  assert.ok(names.some((name) => name.includes('Shop.close')), names.join());
  assert.ok(chunkFile('r.js', "router.post('/login', login);")[0].name.includes('POST /login'));
  assert.ok(chunkFile('m.py', `def first():\n${'    a = 1\n'.repeat(8)}\n@cached\ndef second():\n${'    b = 2\n'.repeat(8)}`).some((chunk) => chunk.name === 'second' && chunk.text.startsWith('@cached')));
});
await test('a very long function is cut into overlapping passages', () => {
  const chunks = chunkFile('a.js', `function long() {\n${'  step();\n'.repeat(200)}}`);
  assert.ok(chunks.length > 3 && chunks.every((chunk) => chunk.end - chunk.start < 60));
  assert.ok(chunks[1].start <= chunks[0].end);
});
await test('broken code, empty files and other line endings do not stop it', () => {
  assert.strictEqual(chunkFile('a.ts', '  \n').length, 0);
  assert.ok(chunkFile('a.ts', 'function ( { ] =>').length);
  assert.strictEqual(chunkFile('a.js', 'a();\r\nb();\r\n')[0].text.includes('\r'), false);
});
await test('.env files, key files, lock files and pictures are left out', () => {
  const files = new Set(chunkProject(project({ '.env': 'A=1', '.env.local': 'A=1', 'server.pem': 'x', 'package-lock.json': '{}', 'a.png': 'x', 'app.js': 'run();' })).map((chunk) => chunk.file));
  assert.deepStrictEqual([...files], ['app.js']);
});

console.log('Hiding secrets');
await test('keys and passwords are masked and lines keep their place', () => {
  const secret = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
  const text = `const a = '${secret}';\nconst dbPassword = 'hunter2hunter2';\nconst url = 'postgres://me:topsecret@host/db';\nconst b = 1;`;
  const masked = maskSecrets(text);
  for (const value of [secret, 'hunter2hunter2', 'topsecret']) assert.ok(!masked.includes(value), value);
  assert.strictEqual(masked.split('\n').length, 4);
  assert.ok(masked.includes('const b = 1;'));
});
await test('a private key over several lines is masked', () => {
  const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
  assert.ok(!maskSecrets(`-----BEGIN PRIVATE KEY-----\n${body}\n${body}\n-----END PRIVATE KEY-----`).includes(body));
});
await test('no passage sent to Gemini contains a secret of the project', async () => {
  const chunks = chunkProject(project({ 'config.js': "export const apiKey = 'abc123def456ghi789';\nexport const port = 80;" }));
  await withGemini(() => ({ status: 200, value: { answerable: true, answer: 'Port 80 [1].' } }), () => answerQuestion(chunks, 'Which apiKey and port are in config?'));
  assert.strictEqual(sent.length, 1);
  assert.ok(!JSON.stringify(sent[0].body).includes('abc123def456ghi789'));
});

console.log('Finding passages');
await test('names are split and words compared by their stem', () => {
  assert.deepStrictEqual(words('getUserById HTTP_STATUS'), ['get', 'user', 'by', 'id', 'getuserbyid', 'http', 'status', 'httpstatus']);
  for (const [one, other] of [['orders', 'order'], ['calculated', 'calculate'], ['hashing', 'hash'], ['categories', 'category']]) assert.strictEqual(stem(one), stem(other));
});
await test('different words for the same thing find the same code', async () => {
  for (const question of ['How do we sign in?', 'where is the login', 'how are users authenticated']) {
    const { passages } = await findPassages(sample, question, 5);
    assert.ok(passages.some(({ file }) => /auth/i.test(file)), question);
  }
});
await test('tests only come first when the question is about tests', async () => {
  assert.ok((await findPassages(sample, 'how is a password hashed')).passages[0].kind !== 'test');
  assert.ok((await findPassages(sample, 'which tests check the password')).passages[0].kind === 'test');
});
await test('words the project never uses are named', async () => {
  assert.deepStrictEqual((await findPassages(sample, 'Where is the Kubernetes price?')).missing, ['Kubernetes']);
});
await test('empty projects and questions of only small words give nothing', async () => {
  assert.strictEqual(new KeywordIndex([]).search('login').length, 0);
  assert.strictEqual((await findPassages(sample, 'how does it do that?')).passages.length, 0);
});
await test('a changed file is read again', () => {
  const root = project({ 'a.js': 'first();' });
  const before = passagesOf(root);
  assert.strictEqual(passagesOf(root), before);
  write(root, { 'a.js': 'second();   ' });
  assert.ok(passagesOf(root)[0].text.includes('second'));
});

console.log('Writing answers');
const question = 'How is the delivery price worked out?';
await test('an answer keeps only sources it was given', async () => {
  assert.deepStrictEqual(checkCitations('A [1, 9]. B [3][0] .', 4), { text: 'A [1]. B [3].', used: [1, 3] });
  const result = await withGemini(() => ({ status: 200, value: { answerable: true, answer: 'It is 490 [1][77].' } }), () => answerQuestion(sample, question));
  assert.deepStrictEqual([result.answerable, result.answer, result.sources.map((s) => s.number)], [true, 'It is 490 [1].', [1]]);
  assert.strictEqual(sent[0].headers['x-goog-api-key'], 'test-key');
  assert.ok(!sent[0].url.includes('test-key'));
});
await test('an answer without any source does not count as answered', async () => {
  const result = await withGemini(() => ({ status: 200, value: { answerable: true, answer: 'Trust me.' } }), () => answerQuestion(sample, question));
  assert.strictEqual(result.answerable, false);
});
await test('a busy model is replaced by the next one', async () => {
  const result = await withGemini(({ url }) => (url.includes('first-model') ? { status: 503 } : { status: 200, value: { answerable: true, answer: 'Yes [1].' } }), () => answerQuestion(sample, question));
  assert.strictEqual(sent.length, 2);
  assert.ok(result.answerable && result.model !== 'first-model');
});
await test('limits, a wrong key and unreadable replies still give the places', async () => {
  for (const [reply, calls] of [[{ status: 429 }, 3], [{ status: 403 }, 1], [{ status: 200, raw: 'not json' }, 3]]) {
    const result = await withGemini(() => reply, () => answerQuestion(sample, question));
    assert.ok(result.notice && !result.answer && result.sources.length);
    assert.strictEqual(sent.length, calls);
  }
});
await test('search only, and a server without a key, send nothing', async () => {
  const searched = await withGemini(gemini, () => answerQuestion(sample, question, { write: false }));
  assert.ok(searched.sources.length && !searched.answer && !searched.notice);
  env.GEMINI_API_KEY = '';
  const without = await answerQuestion(sample, question);
  env.GEMINI_API_KEY = 'test-key';
  assert.ok(without.notice && without.sources.length);
  assert.strictEqual(sent.length, 0);
});

console.log('Over HTTP');
const app = express();
app.use(express.json());
app.use('/api/v1', apiRoutes);
app.use(errorHandler);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const call = async (body) => {
  const response = await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/ask`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
};
await test('a visitor can ask about the sample', async () => {
  const status = await call();
  assert.deepStrictEqual([status.json.data.isSample, status.json.data.canWrite], [true, true]);
  const { status: code, json } = await withGemini(() => ({ status: 200, value: { answerable: true, answer: 'From the amount [1].' } }), () => call({ question, write: true }));
  assert.strictEqual(code, 200);
  assert.ok(json.data.answer.includes('[1]') && json.data.sources[0].text.length);
});
await test('bad questions are refused with a reason', async () => {
  for (const body of [{}, { question: 'a', write: false }, { question: 'x'.repeat(501), write: false }, { question: { a: 1 }, write: false }, { question }]) assert.strictEqual((await call(body)).status, 400);
});
await test('too many questions are stopped', async () => {
  let last;
  for (let i = 0; i < 45; i++) last = await call({ question, write: false });
  assert.strictEqual(last.status, 429);
});
server.close();

process.chdir(os.tmpdir());
fs.rmSync(workingDirectory, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
