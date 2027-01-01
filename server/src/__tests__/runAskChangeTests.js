import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

/** Questions about a change in Ask. Gemini is replaced by a stand-in, so these tests cost nothing and work offline. */
Object.assign(process.env, { NODE_ENV: 'test', GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'first-model', DATABASE_URL: '', JWT_SECRET: 'test-secret' });
const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-change-'));
process.chdir(workingDirectory);

const { default: express } = await import('express');
const { intentOf } = await import('../ask/intent.js');
const { changeIn } = await import('../ask/changeQuestion.js');
const { changeFacts } = await import('../ask/changeFacts.js');
const { onlyFacts } = await import('../ask/changeAnswer.js');
const { ImpactAnalyzer } = await import('../twin/impactAnalyzer.js');
const { SAMPLE_FILES } = await import('../overview/sampleProject.js');
const { errorHandler } = await import('../middleware/error.middleware.js');
const { default: apiRoutes } = await import('../routes/index.js');
const { endCodeProcess } = await import('../codeProcess/client.js');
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
    console.error(`FAIL  ${name}\n      ${error.stack}`);
  }
};
const project = (files) => {
  const root = fs.mkdtempSync(path.join(workingDirectory, 'project-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
};
const sample = project(SAMPLE_FILES);
const factsFor = (question, root = sample) => changeFacts(changeIn(question), root);
const filesIn = (facts, title) => facts.sections.find((part) => part.title === title)?.items.map(({ file }) => file).sort() ?? [];
const ORDERS = 'server/services/orderService.ts';

console.log('Recognising the question');
await test('many ways to ask what a change leads to', () => {
  const asked = {
    'What happens if I change server/services/orderService.ts?': ['change', ORDERS],
    'what if I delete cancelOrder': ['remove', 'cancelOrder'],
    'What will break if we remove the order service?': ['remove', 'the order service'],
    'is it safe to delete priceService.ts?': ['remove', 'priceService.ts'],
    'can I safely remove `cors`?': ['remove', '`cors`'],
    'What is the impact of changing the Order model?': ['change', 'the Order model'],
    'If I change orderTotal, what breaks?': ['change', 'orderTotal'],
    'which files are affected by changing requireAuth': ['change', 'requireAuth'],
    'what happens when orderService.ts is deleted': ['remove', 'orderService.ts'],
    'what depends on priceService.ts': ['change', 'priceService.ts'],
    'What happens if I change POST /api/orders?': ['change', 'POST /api/orders'],
    'what happens if i update OrdersPage.tsx to use hooks?': ['change', 'OrdersPage.tsx'],
    'deleting stockService.ts will break what?': ['remove', 'stockService.ts'],
  };
  for (const [question, [operation, phrase]] of Object.entries(asked)) {
    const { kind, change } = intentOf(question);
    assert.deepStrictEqual([kind, change?.operation, change?.phrase], ['change', operation, phrase], question);
  }
  assert.strictEqual(changeIn('what if I rename cancelOrder to voidOrder?').newName, 'voidOrder');
  assert.strictEqual(changeIn('what if I rename orderService.ts to orders.ts?').newName, 'orders.ts');
});
await test('questions about how something works or is done stay ordinary', () => {
  for (const question of ['What happens when someone places an order?', 'How do I change my password?', 'Where do I change the delivery price?', 'What is JWT authentication?', 'Why does it fail if I change priceService.ts?', 'what should I do if I change priceService.ts', 'what happens if the payment fails?', 'How can I delete an order?', 'What happens if I']) {
    assert.strictEqual(intentOf(question).kind, 'question', question);
  }
});
await test('long and odd messages are read quickly', () => {
  const started = performance.now();
  for (const text of ['if i change '.repeat(40), `if ${'a '.repeat(240)}`, `what if I delete ${'x'.repeat(480)}`, 'if I will will will '.repeat(25), '`'.repeat(500), `if I rename ${'a to '.repeat(95)}`]) {
    const change = changeIn(text.slice(0, 500));
    if (change) changeFacts(change, sample);
  }
  assert.ok(performance.now() - started < 4000, `${Math.round(performance.now() - started)} ms`);
});

console.log('Finding what is meant');
const aboutOf = (question, root) => factsFor(question, root)?.about ?? null;
await test('files, functions, models, endpoints and pages, by name or in words', () => {
  const meant = {
    'What if I delete orderService.ts': `Deleting file \`${ORDERS}\``,
    'what if I delete the order service': `Deleting file \`${ORDERS}\``,
    'what if I change the order controller': 'Changing file `server/controllers/orderController.ts`',
    'what if I change the login page': 'Changing component `LoginPage`',
    'what if I change requireAuth': 'Changing function `requireAuth`',
    'what if I change requireAuth()': 'Changing function `requireAuth`',
    'what if I change the return type of orderTotal': 'Changing function `orderTotal`',
    'what if I change placeOrder in orderService.ts': 'Changing function `placeOrder`',
    'what if I change line 20 of orderService.ts': `Changing file \`${ORDERS}\``,
    'what if I change the Order model': 'Changing model `Order`',
    'what if I change GET /api/books/:id': 'Changing endpoint `GET /api/books/:id`',
    'what if I remove express': 'Deleting package `express`',
  };
  for (const [question, about] of Object.entries(meant)) assert.strictEqual(aboutOf(question), about, question);
});
await test('what the app does with an order is not a change of the code', () => {
  for (const question of ['what happens if I delete an order?', 'What happens if I change my profile?', 'what happens if I update the cart?', 'what if I delete the account', 'what if I change a function', 'what if I delete server']) assert.strictEqual(factsFor(question), null, question);
});
await test('several matches are offered to choose from, and each choice leads to one', () => {
  const { choices, verdict } = factsFor('what happens if I change /api/orders?');
  assert.ok(verdict.startsWith('2 things') && choices.length === 2);
  assert.deepStrictEqual(choices.map(({ question }) => aboutOf(question)), ['Changing endpoint `GET /api/orders`', 'Changing endpoint `POST /api/orders`']);
  const root = project({ 'a/index.js': 'export const run = () => 1;\n', 'b/index.js': 'export const run = () => 2;\n', 'main.js': "import { run } from './a/index.js';\nrun();\n" });
  assert.deepStrictEqual(factsFor('what if I delete index.js', root).choices.map(({ question }) => aboutOf(question, root)), ['Deleting file `a/index.js`', 'Deleting file `b/index.js`']);
  for (const { question, label } of factsFor('what if I delete run()', root).choices) assert.ok(aboutOf(question, root).endsWith('`run`') && label.startsWith('run in '), question);
});
await test('a name the project does not have is said to be missing, with close ones', () => {
  const typo = factsFor('what if I delete ordrService.ts?');
  assert.ok(typo.verdict.includes('nothing called `ordrService.ts`') && typo.choices[0].question.includes(ORDERS) && !typo.sections);
  assert.ok(factsFor('what if I change fooBar in orderService.ts').verdict.startsWith(`\`${ORDERS}\` contains nothing called \`fooBar\``));
  assert.deepStrictEqual(factsFor('can I delete @foo/bar?').choices, []);
  for (const file of ['../../etc/passwd.txt', '/etc/passwd.txt']) assert.ok(!factsFor(`what if I delete ${file}`)?.sections, file);
});

console.log('The affected files');
await test('they are exactly those of the change simulator', () => {
  const same = (question, request) => {
    const { blastRadius } = ImpactAnalyzer.analyzeChangeRequest(request, sample);
    const isTest = (file) => /__tests__/.test(file);
    const facts = factsFor(question);
    assert.deepStrictEqual(filesIn(facts, 'Files that use it directly'), blastRadius.directImpactFiles.filter((file) => !isTest(file)).sort(), question);
    assert.deepStrictEqual(filesIn(facts, 'Files connected through other code'), blastRadius.indirectImpactFiles.filter((file) => !isTest(file)).sort(), question);
  };
  same(`What happens if I change ${ORDERS}?`, { fileName: ORDERS, changeDescription: `change file ${ORDERS}` });
  same('what if I delete priceService.ts', { fileName: 'server/services/priceService.ts', changeDescription: 'delete file server/services/priceService.ts' });
  same('what if I delete cancelOrder', { fileName: ORDERS, symbol: 'cancelOrder', changeDescription: 'delete it' });
  same('what if I rename cancelOrder to voidOrder', { changeDescription: 'rename function cancelOrder to voidOrder' });
  same('what if I remove express', { targetId: 'pkg:express', changeDescription: 'remove package express' });
});
await test('who calls what is told in the right direction, at the right line', () => {
  const facts = factsFor(`What happens if I change ${ORDERS}?`);
  const [entry] = facts.sections[0].items.filter(({ file }) => file.endsWith('stockService.ts'));
  assert.strictEqual(entry.text, '`returnToStock` calls `cancelOrder`');
  assert.ok(SAMPLE_FILES[entry.file].split('\n')[entry.line - 1].includes('cancelOrder('));
  assert.ok(!JSON.stringify(facts.sections).includes('reserveStock'));
});
await test('the first sentences count what is listed', () => {
  const change = factsFor(`What happens if I change ${ORDERS}?`);
  assert.ok(change.verdict.includes('can affect 7 other files: 2 use it directly and 5 are connected') && change.verdict.includes('2 API endpoints can be'), change.verdict);
  const removed = factsFor('what if I delete priceService.ts');
  assert.ok(removed.verdict.includes('`server/index.ts` can no longer be loaded') && removed.verdict.includes('Start with `server/services/orderService.ts`.'), removed.verdict);
  assert.deepStrictEqual(filesIn(removed, 'Tests to run'), ['server/__tests__/priceService.test.ts']);
  const root = project({ 'lonely.js': 'export function lonelyThing() {\n  return 1;\n}\n', 'other.js': 'console.log(1);\n' });
  assert.ok(factsFor('what if I delete lonelyThing', root).verdict.includes('affects no other file'));
});
await test('long lists are cut and say how much is left', () => {
  const users = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`src/user${index}.js`, "import { sharedThing } from './shared.js';\nsharedThing();\n"]));
  const facts = factsFor('what if I change sharedThing', project({ 'src/shared.js': 'export function sharedThing() {\n  return 1;\n}\n', ...users }));
  assert.deepStrictEqual([facts.sections[0].items.length, facts.sections[0].more], [25, 15]);
  assert.ok(facts.verdict.includes('40 other files') && facts.facts.length <= 25);
});
await test('no secret of the project is in the facts', () => {
  const key = 'ghp_' + 'a1B2'.repeat(9);
  const root = project({ 'src/api.js': `const token = '${key}';\nexport function sendMail(to) {\n  return fetch('https://x.test', { headers: { token: '${key}' } });\n}\n`, 'src/main.js': `import { sendMail } from './api.js';\nsendMail('${key}');\n` });
  for (const question of ['what if I change src/api.js', 'what if I delete sendMail', `what if I delete \`${key}\``]) assert.ok(!JSON.stringify(factsFor(question, root)).includes(key), question);
  assert.strictEqual(factsFor('what if I change src/api.js', root).sections[0].items[0].text, '`line 2` calls `sendMail`');
});

console.log('Putting it into words');
const FACTS = [
  { file: 'a.ts', name: '', text: 'export function cancelOrder(orderId) { return save(orderId); }', relation: null },
  { file: 'stock.ts', name: 'returnToStock', text: 'await cancelOrder(orderId);', relation: { text: '`returnToStock` calls `cancelOrder`', from: 'returnToStock', to: 'cancelOrder' } },
  { file: 'stock.ts', name: 'reserveStock', text: 'x', relation: { text: '`reserveStock` calls `update`', from: 'reserveStock', to: 'update' } },
  { file: 'routes.ts', name: 'POST /api/orders', text: 'router.post()', relation: { text: '`POST /api/orders` is handled by `createOrder`', from: 'POST /api/orders', to: 'createOrder' } },
];
await test('statements that agree with their facts stay', () => {
  for (const [text, facts] of [['It cancels an order.', [1]], ['`returnToStock` calls `cancelOrder`, so returns stop working.', [2]], ['`cancelOrder` is called by `returnToStock`.', [2]], ['`POST /api/orders` is handled by `createOrder`.', [4]]]) assert.strictEqual(onlyFacts([{ text, facts }], FACTS).length, 1, text);
});
await test('invented, turned round, unsupported and reassuring statements go', () => {
  const wrong = [
    ['`reserveStock` calls `cancelOrder`.', [2, 3]], ['`cancelOrder` calls `returnToStock`.', [2]], ['`returnToStock` is called by `cancelOrder`.', [2]], ['`createOrder` is handled by `POST /api/orders`.', [4]],
    ['`payInvoice` stops working.', [1]], ['payInvoice stops working.', [1]], ['It also changes other/file.ts.', [1]], ['It affects 12 files.', [1]], ['This change is safe.', [1]], ['Nothing else is affected, so no impact.', [1]], ['It cancels an order.', []], ['It cancels an order.', [9]], ['It cancels an order.', undefined],
  ];
  for (const [text, facts] of wrong) assert.strictEqual(onlyFacts([{ text, facts }], FACTS).length, 0, text);
  for (const statements of [null, 'x', [{}], [{ text: 5, facts: ['1'] }]]) assert.deepStrictEqual(onlyFacts(statements, FACTS), []);
});

console.log('Over HTTP');
const realFetch = globalThis.fetch;
let sent = [];
let reply = () => ({ status: 429 });
globalThis.fetch = async (_url, options) => {
  const body = JSON.parse(options.body);
  if (body.requests) return new Response('{}', { status: 429 });
  sent.push(body);
  const { status, value } = reply(body);
  return new Response(JSON.stringify(status === 200 ? { candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] } : { error: { message: 'no' } }), { status });
};
const app = express();
app.use(express.json());
app.use('/api/v1', apiRoutes);
app.use(errorHandler);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const ask = async (question, more = {}, answer = () => ({ status: 429 })) => {
  sent = [];
  reply = answer;
  const response = await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question, write: true, ...more }) });
  assert.strictEqual(response.status, 200);
  return (await response.json()).data;
};
const says = (...statements) => () => ({ status: 200, value: { statements } });
await test('the files are the same with Gemini, without it, and when it does not answer', async () => {
  const question = `What happens if I change ${ORDERS}?`;
  const off = await ask(question, { write: false });
  assert.deepStrictEqual([off.kind, sent.length, off.sources, off.notice], ['change', 0, [], null]);
  const silent = await ask(question);
  assert.ok(silent.notice && silent.answer === off.answer);
  const full = await ask(question, {}, says({ text: 'It finds, places and cancels orders.', facts: [1] }, { text: '`reserveStock` calls `cancelOrder`.', facts: [1, 2] }));
  assert.ok(full.answer.startsWith(off.answer) && full.answer.includes('cancels orders [1].') && !full.answer.includes('reserveStock'));
  assert.deepStrictEqual([full.sources.map(({ file, number }) => [file, number]), full.model], [[[ORDERS, 1]], 'first-model']);
  assert.deepStrictEqual([silent.report, full.report, full.affectedFiles.length], [off.report, off.report, 7]);
});
await test('"it" is what was asked about before, also without Gemini', async () => {
  const history = [{ question: 'What happens if I change orderTotal?', answer: 'x' }];
  const follow = await ask('and what if I delete it?', { write: false, history });
  assert.strictEqual(follow.understoodAs, 'and what if I delete orderTotal?');
  assert.ok(follow.answer.startsWith('Deleting function `orderTotal`'));
  assert.strictEqual((await ask('and what if I delete it?', { write: false })).kind, 'question');
});
await test('a choice and a question about the app are answered as what they are', async () => {
  const choice = await ask('What if I change /api/orders?');
  assert.deepStrictEqual([choice.kind, choice.answerable, choice.choices.length, sent.length], ['change', false, 2, 0]);
  const ordinary = await ask('What happens if I delete an order?', { write: false });
  assert.ok(ordinary.kind === 'question' && ordinary.sources.length);
});
server.close();
await endCodeProcess();

process.chdir(os.tmpdir());
fs.rmSync(workingDirectory, { recursive: true, force: true, maxRetries: 3 });
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
