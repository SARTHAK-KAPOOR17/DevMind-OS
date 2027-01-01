import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

/**
 * Never uses the real key: Gemini is replaced by a stand-in, so these tests cost nothing and work offline.
 * With TEST_DATABASE_URL, a database that may be overwritten, they also check how vectors are stored.
 */
const hasDatabase = Boolean(process.env.TEST_DATABASE_URL);
Object.assign(process.env, { NODE_ENV: 'test', GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'first-model', DATABASE_URL: process.env.TEST_DATABASE_URL ?? '', JWT_SECRET: 'test-secret' });
const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-ask-'));
process.chdir(workingDirectory);

const { default: express } = await import('express');
const { chunkFile, chunkProject } = await import('../ask/chunker.js');
const { KeywordIndex, stem, words } = await import('../ask/keywordIndex.js');
const { findPassages } = await import('../ask/search.js');
const { answerQuestion, checkStatements } = await import('../ask/answer.js');
const { MeaningIndex, meaningIndexOf } = await import('../ask/meaningIndex.js');
const { connectedPassages } = await import('../ask/connections.js');
const { prisma } = await import('../config/database.js');
const { passagesOf } = await import('../ask/projectIndex.js');
const { intentOf } = await import('../ask/intent.js');
const { buildReport, factsOf } = await import('../ask/report.js');
const { buildOverview } = await import('../overview/buildOverview.js');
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
const says = (text, passages = [1], answerable = true) => ({ status: 200, value: { answerable, statements: [{ text, passages, item: false }] } });
let gemini = () => says('Yes.');
let sent = [];
let embedded = [];
let embedStatus = () => 200;
/** Stands in for meaning: texts about the same idea point in the same direction, whatever words they use. */
const IDEAS = [/password|credential|hash/i, /deliver|shipping|parcel/i, /stock|copies/i, /csv|spreadsheet/i];
const vectorOf = (text) => {
  const values = new Array(768).fill(0);
  IDEAS.forEach((idea, index) => (values[index] = idea.test(text) ? 1 : 0));
  values[IDEAS.length] = 0.2;
  const length = Math.hypot(...values);
  return values.map((value) => value / length);
};
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return realFetch(url, options);
  const call = { url: String(url), headers: options.headers, body: JSON.parse(options.body) };
  if (call.url.endsWith(':batchEmbedContents')) {
    const texts = call.body.requests.map((request) => request.content.parts[0].text);
    embedded.push(texts);
    const status = embedStatus(texts);
    if (status !== 200) return new Response(JSON.stringify({ error: { message: 'no', details: [{ violations: [{ quotaId: 'RequestsPerDay' }] }] } }), { status });
    return new Response(JSON.stringify({ embeddings: texts.map((text) => ({ values: vectorOf(text) })) }));
  }
  sent.push(call);
  const { status, value, raw } = gemini(call);
  const body = status === 200 ? { candidates: [{ content: { parts: [{ text: raw ?? JSON.stringify(value) }] } }] } : { error: { message: 'no' } };
  return new Response(JSON.stringify(body), { status });
};
const withGemini = async (reply, run) => {
  sent = [];
  embedded = [];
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
await test('tests are recognised in every language', () => {
  for (const file of ['a.test.js', 'tests/a.py', 'users/unit_test.go', 'spec/user_spec.rb', 'src/UserServiceTest.java', 'UserTests.cs']) assert.strictEqual(chunkFile(file, 'x')[0].kind, 'test', file);
  for (const file of ['contest.go', 'src/latest.js', 'Attestation.java', 'src/inspector.rb']) assert.strictEqual(chunkFile(file, 'x')[0].kind, 'code', file);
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
  await withGemini(() => says('Port 80.'), () => answerQuestion(chunks, 'Which apiKey and port are in config?'));
  assert.ok(sent.length === 1 && embedded.length === 2);
  assert.ok(!JSON.stringify([sent[0].body, embedded]).includes('abc123def456ghi789'));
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
  assert.deepStrictEqual((await findPassages(sample, 'How is the delivery price worked out?')).missing, []);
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

console.log('Finding by meaning');
await test('code is found without sharing a single word with the question', async () => {
  const words = await findPassages(sample, 'How heavy may a parcel be?', 5);
  assert.ok(!words.passages.some(({ file }) => file.includes('priceService')));
  const meaning = await findPassages(sample, 'How heavy may a parcel be?', 5, { byMeaning: true, patience: 5_000 });
  assert.ok(meaning.usedMeaning && meaning.passages.some(({ file }) => file.includes('priceService')));
});
await test('a project is read only once, and questions and code are marked as such', async () => {
  embedded = [];
  await findPassages(sample, 'How heavy may a parcel be?', 5, { byMeaning: true });
  await findPassages(sample, 'Who brings the parcel?', 5, { byMeaning: true });
  assert.deepStrictEqual(embedded, [['task: code retrieval | query: Who brings the parcel?']]);
  const index = new MeaningIndex(chunkFile('src/a.js', 'function one() {}'));
  index.start();
  await index.building;
  assert.strictEqual(embedded[1][0], 'title: src/a.js, one | text: function one() {}');
});
await test('a used up daily limit keeps what is there and the search goes on', async () => {
  const chunks = chunkProject(project(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.js`, `export function part${i}() { return 'stock ${i}'; }`]))));
  let calls = 0;
  embedStatus = (texts) => (texts.length > 1 && ++calls > 1 ? 429 : 200);
  const index = meaningIndexOf(chunks);
  await index.building;
  assert.deepStrictEqual([index.isReady, index.done, index.failure.isDailyLimit], [false, 40, true]);
  const result = await findPassages(chunks, 'how many copies', 5, { byMeaning: true });
  embedStatus = () => 200;
  assert.deepStrictEqual([result.usedMeaning, result.reading], [true, { done: 40, total: 60 }]);
});
await test('a barely started index does not push better word matches aside', async () => {
  const filler = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`a${i}.js`, `export function filler${i}() { return 'stock ${i}'; }`]));
  const chunks = chunkProject(project({ ...filler, 'z.js': 'export function checkSignature(token) { return verify(token); }' }));
  let calls = 0;
  embedStatus = (texts) => (texts.length > 1 && ++calls > 1 ? 429 : 200);
  await meaningIndexOf(chunks).building;
  const { passages, usedMeaning } = await findPassages(chunks, 'Where is checkSignature?', 5, { byMeaning: true });
  embedStatus = () => 200;
  assert.deepStrictEqual([usedMeaning, passages[0].file], [true, 'z.js']);
});
await test('passages that look promising are read first', () => {
  const chunks = chunkProject(project(Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`f${i}.js`, `run(${i});`]))));
  const index = new MeaningIndex(chunks);
  index.hashes = chunks.map((_, id) => `h${id}`);
  index.queue = new Map(index.hashes.map((hash) => [hash, true]));
  index.hurry([chunks[80], chunks[85]]);
  assert.deepStrictEqual([[...index.queue.keys()].slice(0, 3), index.queue.size], [['h80', 'h85', 'h0'], 90]);
});
if (hasDatabase) {
  await test('vectors are stored, and only changed code is read again', async () => {
    await prisma.codeEmbedding.deleteMany();
    const files = { 'a.js': 'export function hashPassword() {}', 'b.js': 'export function deliver() {}' };
    const read = async (content) => {
      embedded = [];
      const index = new MeaningIndex(chunkProject(project(content)));
      index.start();
      await index.building;
      assert.ok(index.isReady, index.failure?.stack);
      return [embedded.flat().length, index];
    };
    const [first, before] = await read(files);
    const [again, after] = await read(files);
    const [changed] = await read({ ...files, 'b.js': 'export function deliverFast() {}' });
    assert.deepStrictEqual([first, again, changed], [2, 0, 1]);
    assert.deepStrictEqual(after.vectors, before.vectors);
    await prisma.codeEmbedding.updateMany({ data: { usedAt: new Date('2020-01-01') } });
    await read({ 'c.js': 'export const c = 1;' });
    assert.strictEqual(await prisma.codeEmbedding.count(), 1);
  });
}

console.log('Following the dependency graph');
await test('the code a match calls, and the code that calls it, comes along', () => {
  const root = project(SAMPLE_FILES);
  const chunks = chunkProject(root);
  const found = chunks.filter((chunk) => chunk.name.includes('placeOrder'));
  const connected = connectedPassages(root, chunks, found, 6);
  const files = connected.map((passage) => passage.file);
  assert.ok(files.includes('server/services/stockService.ts') && files.includes('server/controllers/orderController.ts'), files.join());
  assert.ok(connected.every((passage) => passage.link && !found.some((other) => other.file === passage.file && other.start === passage.start)));
  assert.ok(connectedPassages(root, chunks, found, 2).length === 2);
});
await test('a project without a graph still gets an answer', () => {
  assert.deepStrictEqual(connectedPassages(path.join(workingDirectory, 'missing'), sample, sample.slice(0, 1), 3), []);
});

console.log('Writing answers');
const question = 'How is the delivery price worked out?';
const given = [{ file: 'a.js', name: 'one', text: 'function one() { return total; }' }, { file: 'b.js', name: 'two', text: 'const two = 2;' }];
const checked = (statements, answerable = true) => checkStatements({ answerable, statements }, given);
await test('only statements with a real source are kept', () => {
  assert.deepStrictEqual(checked([{ text: 'It is a total.', passages: [1, 9] }, { text: 'Trust me.', passages: [] }, { text: 'Also two', passages: [2, 2] }]), { text: 'It is a total [1]. Also two [2]', used: [1, 2] });
  assert.deepStrictEqual(checked([{ text: 'Trust me.', passages: [77] }]), { text: '', used: [] });
});
await test('statements with invented names are dropped', () => {
  assert.strictEqual(checked([{ text: '`one` returns it.', passages: [1] }, { text: '`magicHelper` does the rest.', passages: [1] }]).text, '`one` returns it [1].');
});
await test('lists keep their introduction, and an introduction without a list goes', () => {
  assert.strictEqual(checked([{ text: 'Two steps:', passages: [] }, { text: 'First.', passages: [1], item: true }, { text: 'Second.', passages: [2], item: true }]).text, 'Two steps:\n- First [1].\n- Second [2].');
  assert.strictEqual(checked([{ text: 'It works.', passages: [1] }, { text: 'Steps:', passages: [], item: true }]).text.includes('Steps'), false);
});
await test('odd replies do not break it', () => {
  for (const statements of [undefined, null, 'x', [{}], [{ text: 5, passages: ['1'] }]]) assert.strictEqual(checkStatements({ answerable: true, statements }, given).used.length, 0);
});
await test('an answer comes with its sources, and the key stays out of the address', async () => {
  const result = await withGemini(() => says('It is 490.', [1, 77]), () => answerQuestion(sample, question));
  assert.deepStrictEqual([result.answerable, result.answer, result.sources.map((s) => s.number)], [true, 'It is 490 [1].', [1]]);
  assert.strictEqual(sent[0].headers['x-goog-api-key'], 'test-key');
  assert.ok(!sent[0].url.includes('test-key'));
});
await test('without a source, or when Gemini says so, it does not count as answered', async () => {
  assert.strictEqual((await withGemini(() => says('Trust me.', []), () => answerQuestion(sample, question))).answerable, false);
  const refused = await withGemini(() => says('There are no payments.', [], false), () => answerQuestion(sample, 'How do payments work?'));
  assert.deepStrictEqual([refused.answerable, refused.answer], [false, 'There are no payments.']);
});
await test('a follow-up question is understood from the conversation', async () => {
  const history = [{ question, answer: 'With deliveryPrice.' }];
  const reply = ({ body }) => (body.systemInstruction.parts[0].text.includes('new question') ? { status: 200, value: { question: 'Where is deliveryPrice called?' } } : says('In orderTotal.'));
  const result = await withGemini(reply, () => answerQuestion(sample, 'And where is it called?', { history }));
  assert.deepStrictEqual([result.question, result.understoodAs], ['And where is it called?', 'Where is deliveryPrice called?']);
  assert.ok(sent[1].body.contents[0].parts[0].text.startsWith('Question: Where is deliveryPrice called?'));
});
await test('a busy model is replaced by the next one', async () => {
  const result = await withGemini(({ url }) => (url.includes('first-model') ? { status: 503 } : says('Yes.')), () => answerQuestion(sample, question));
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
await test('search only, and a server without a key, send nothing at all', async () => {
  const fresh = chunkProject(project(SAMPLE_FILES));
  const searched = await withGemini(gemini, () => answerQuestion(fresh, question, { write: false, history: [{ question, answer: 'x' }] }));
  assert.ok(searched.sources.length && !searched.answer && !searched.notice);
  env.GEMINI_API_KEY = '';
  const without = await answerQuestion(fresh, question);
  env.GEMINI_API_KEY = 'test-key';
  assert.ok(without.notice && without.sources.length);
  assert.strictEqual(sent.length + embedded.length, 0);
});

console.log('Small talk and the report');
await test('only a whole message of small talk is small talk', () => {
  const chat = ['hi', 'Hi!', 'hiii', 'Hello there 👋', 'hi how are you?', 'hey bro, how are you doing today?', 'what can you do?', 'Who are you', 'thank you so much', 'ok thanks bye', 'good morning', "what's up", 'I am fine', 'namaste'];
  const questions = [
    'hi, how does login work?', 'What does this project do?', 'what is JWT authentication?', 'where is hello printed?', 'help me fix the cart', 'thanks, and where is the cart stored?', 'who are the users?',
    'how is it going to the database?', 'what is up with checkout', 'are you using redis?', '???', 'Wie geht das Anmelden?',
  ];
  for (const text of chat) assert.strictEqual(intentOf(text).kind, 'chat', text);
  for (const text of questions) assert.strictEqual(intentOf(text).kind, 'question', text);
});
await test('a report is written for the whole project, not for a part of it', () => {
  const reports = ['Explain everything about this project', 'explain everything', 'Give me a full overview of this project', 'Summarize the whole codebase', 'describe the complete architecture of this project', 'Can you please explain the entire project to me?', 'tell me everything about this repo'];
  const questions = ['Explain everything about the login', 'explain the complete login flow of this project', 'summarize the order service', 'show all routes of this project', 'how is the report created?', 'explain the report', 'what is this function'];
  for (const text of reports) assert.strictEqual(intentOf(text).kind, 'report', text);
  for (const text of questions) assert.strictEqual(intentOf(text).kind, 'question', text);
});
const reportOf = (files) => {
  const root = project(files);
  const report = buildReport(buildOverview(root, { name: 'x', fullName: 'x', url: null, branch: 'main', scannedAt: new Date().toISOString(), isSample: false }), factsOf(root));
  return { root, report, texts: report.flatMap((part) => [part.text, ...part.items.map((item) => item.text)]).join('\n') };
};
await test('every place in the report is a line that exists, and shows what is said', () => {
  const { root, report, texts } = reportOf(SAMPLE_FILES);
  const lineAt = (item) => fs.readFileSync(path.join(root, item.file), 'utf-8').split('\n')[(item.line ?? 1) - 1];
  for (const item of report.flatMap((part) => part.items)) if (item.file) assert.notStrictEqual(lineAt(item), undefined, item.text);
  const itemsOf = (title) => report.find((part) => part.title === title).items;
  for (const item of itemsOf('Data')) assert.ok(lineAt(item).startsWith(`model ${/\*\*(\w+)/.exec(item.text)[1]}`));
  assert.ok(lineAt(itemsOf('What it is')[0]).startsWith('A small online bookshop.'));
  for (const text of ['npm run server', 'JWT_SECRET', 'POST /api/orders', 'CheckoutPage', 'API endpoints: 7', 'React components: 11', 'Database models: 4']) assert.ok(texts.includes(text), text);
});
await test('a report hides secrets and copes with almost nothing', () => {
  const key = 'ghp_' + 'a1B2'.repeat(9);
  const { texts } = reportOf({ 'package.json': JSON.stringify({ description: `Sends mail with ${key} every day`, scripts: { start: `TOKEN=${key} node index.js`, odd: 5 } }), 'index.js': 'run();\n' });
  assert.ok(texts.includes('npm run start') && !texts.includes(key));
  for (const files of [{ 'README.md': '' }, { 'README.md': '# Only a title\n<p align="center">\n<img src="x">\n</p>\n' }, { 'package.json': '{ broken', 'a.py': 'x = 1\n' }, { 'package.json': 'null' }]) assert.ok(reportOf(files).report.length);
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
  const { status: code, json } = await withGemini(() => says('From the amount.'), () => call({ question, write: true, history: [] }));
  assert.strictEqual(code, 200);
  assert.ok(json.data.answer.includes('[1]') && json.data.sources[0].text.length);
});
await test('small talk is answered without a search or the AI model', async () => {
  const { status, json } = await withGemini(gemini, () => call({ question: 'hi how are you?', write: true }));
  assert.deepStrictEqual([status, json.data.kind, sent.length + embedded.length], [200, 'chat', 0]);
  assert.ok(json.data.answer.includes('bookshop'));
});
await test('the report comes with an introduction, and without one when the AI model is off or silent', async () => {
  const ask = (write) => call({ question: 'Explain everything about this project', write });
  const { json: full } = await withGemini(() => says('A bookshop.'), () => ask(true));
  assert.ok(full.data.kind === 'report' && full.data.answer.includes('[1]') && full.data.sources.length && full.data.report.length > 5);
  const { json: silent } = await withGemini(() => ({ status: 429 }), () => ask(true));
  assert.ok(silent.data.notice && !silent.data.answer && !silent.data.sources.length);
  const { json: off } = await withGemini(gemini, () => ask(false));
  assert.strictEqual(sent.length + embedded.length, 0);
  assert.deepStrictEqual([off.data.answer, off.data.notice, off.data.report], [null, null, full.data.report]);
});
await test('the details of a file are its own, and a file that does not exist has none', async () => {
  const details = (file) => realFetch(`http://127.0.0.1:${server.address().port}/api/v1/intelligence/file-inspection?filePath=${encodeURIComponent(file)}`);
  const { data } = await (await details('server/services/orderService.ts')).json();
  assert.deepStrictEqual([data.path, data.dependentsCount, data.dependenciesCount], ['server/services/orderService.ts', 2, 4]);
  for (const file of ['does/not/exist.ts', '']) assert.strictEqual((await details(file)).status, 404);
});
await test('bad questions are refused with a reason', async () => {
  for (const body of [{}, { question: 'a', write: false }, { question: 'x'.repeat(501), write: false }, { question: { a: 1 }, write: false }, { question }, { question, write: true, history: 'x' }]) assert.strictEqual((await call(body)).status, 400);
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
