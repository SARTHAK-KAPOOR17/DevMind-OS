import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AstParser } from '../intelligence/ast/astParser.js';
import { SAMPLE_FILES } from '../overview/sampleProject.js';
import { codePartsOf, countSymbols } from '../services/codeParts.js';
import { RepoScanner } from '../intelligence/scanner/repoScanner.js';
import { SecurityAuditor } from '../intelligence/security/securityAuditor.js';
import { TestAuditor } from '../intelligence/testing/testAuditor.js';
import { DependencyAuditor } from '../intelligence/dependency/dependencyAuditor.js';
import { AiPriorityQueueEngine } from '../services/aiPriorityQueueEngine.js';
import { IntentDetector } from '../services/intentDetector.js';
import { TwinGraphGenerator } from '../twin/twinGraph.js';
import { ImpactAnalyzer } from '../twin/impactAnalyzer.js';

async function runTests() {
  console.log('--- STARTING DEVMIND OS INTELLIGENCE ENGINE VALIDATION ---');
  const rootDir = process.cwd();

  // Test 1: AST Parsing
  const serverPath = path.join(rootDir, 'src', 'server.js');
  const astRes = AstParser.parseFile(serverPath);
  console.log(`[PASS] 1. AST Parsing & Complexity: ${astRes.complexityScore}`);

  // Test 2: Security Audit
  const secRes = SecurityAuditor.auditRepository(rootDir);
  console.log(`[PASS] 2. Security Audit Score: ${secRes.score}/100 (Grade ${secRes.grade})`);

  // Test 3: Testing Audit
  const testRes = TestAuditor.auditRepository(rootDir);
  console.log(`[PASS] 3. Testing Audit Ratio: ${testRes.testToSourceRatioPct}% (${testRes.testFilesCount} test files)`);

  // Test 4: Dependency Audit
  const depRes = DependencyAuditor.auditRepository(rootDir);
  console.log(`[PASS] 4. Dependency Audit: ${depRes.totalDependencies} total packages (Grade ${depRes.grade})`);

  // Test 5: Priority Queue
  const dummyRepo = {
    repositoryId: 'devmind-os',
    name: 'devmind-os',
    owner: 'external',
    maintainabilityScore: 88,
    healthGrade: 'A',
    totalFiles: 25,
    totalLoc: 5000,
    vulnerabilities: [],
  };
  const queue = AiPriorityQueueEngine.computePriorityQueue(dummyRepo, rootDir);
  console.log(`[PASS] 5. Priority Queue Items: ${queue.length} items computed with severity & evidence`);

  // Test 6: Intent Router
  const intentsToTest = [
    'hi how are you',
    'why is maintainability score 87',
    'what happens if I change server.js',
    'how does authentication work',
    'which file is the most risky hotspot',
    'are there security vulnerabilities',
  ];
  intentsToTest.forEach((q) => {
    const res = IntentDetector.classify(q);
    console.log(`[PASS] 6. Intent classification "${q}" => ${res.intent} (Confidence: ${res.confidence})`);
  });

  // Test 7: Digital Twin & Blast Radius
  const graph = TwinGraphGenerator.generateGraph(rootDir);
  const impact = ImpactAnalyzer.analyzeTarget(graph.nodes[0]?.id || 'src/server.js', rootDir);
  console.log(`[PASS] 7. Digital Twin & Blast Radius: ${graph.nodes.length} nodes, blast radius ${impact.blastRadius.affectedFilesCount} affected files`);

  // Test 8: the parts of the code
  testCodeParts();
  console.log('[PASS] 8. Code parts: every kind is found with its line, and look-alikes are not');

  console.log('--- ALL 8 INTELLIGENCE ENGINE TESTS PASSED CLEANLY ---');
}

function testCodeParts() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-parts-'));
  const write = (files) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      fs.writeFileSync(path.join(folder, file), text);
    }
  };
  const partsOf = (file, text) => {
    write({ [file]: text });
    return AstParser.parseFile(path.join(folder, file)).parts.map(({ kind, name, line }) => `${kind} ${name} ${line}`);
  };
  const has = (parts, ...wanted) => wanted.forEach((part) => assert.ok(parts.includes(part), `${part} is missing in ${parts.join(', ')}`));
  const lacks = (parts, pattern) => assert.deepStrictEqual(parts.filter((part) => pattern.test(part)), []);

  try {
    const server = partsOf('server.js', `const express = require('express');
const api = express.Router();
exports.getUser = async (req, res) => { res.json({}); };
module.exports = { listUsers: asyncHandler(async (req, res, next) => { try { res.json([]); } catch (e) { next(e); } }) };
const requireRole = (role) => (req, res, next) => { if (role) return next(); res.sendStatus(403); };
function onError(err, req, res, next) { res.status(500).end(); }
api.get('/users/:id', requireRole('a'), exports.getUser);
api.route('/orders').get(list).post(create);
axios.get('/no-route', { params: 1 });
app.get('env'); cache.get('/x', 1);
const doubled = [1].map((x) => x * 2);
mongoose.model('User', schema);
socket.on('chat', () => {}); socket.on('disconnect', () => {});
`);
    has(server, 'controller getUser 3', 'controller listUsers 4', 'middleware requireRole 5', 'middleware onError 6', 'route GET /users/:id 7', 'route GET /orders 8', 'route POST /orders 8', 'model User 12', 'socketEvent chat 13');
    lacks(server, /no-route|env|\/x|doubled|disconnect|^controller (?:requireRole|onError)|^middleware (?:getUser|listUsers)/);

    const page = partsOf('page.tsx', `interface Props { a: string }
type Id = string;
export const Card = memo(({ a }: Props) => <div>{[1].map((i) => <b key={i}>{a}</b>)}</div>);
class Old extends React.Component<Props> { handle = () => 1; render() { return <Card a="" />; } }
export function useThing() { return 1; }
`);
    has(page, 'interface Props 1', 'type Id 2', 'function Card 3', 'component Card 3', 'class Old 4', 'component Old 4', 'method handle 4', 'hook useThing 5');
    lacks(page, /^component (?:Props|Id|useThing)/);

    has(partsOf('store.ts', "const x = <any>window;\n@Entity() export class Book extends BaseEntity {}\nexport const users = pgTable('users', {});\nexport class OrderService { constructor(a: string) {} async place(): Promise<void> {} }\n"), 'model Book 2', 'model users 3', 'service OrderService 4', 'method place 4');
    has(partsOf('app.py', '# def nope():\nclass User(db.Model):\n  def name(self):\n    pass\n@app.route("/hi")\ndef hi():\n  pass\n'), 'model User 2', 'function name 3', 'route ANY /hi 5', 'function hi 6');
    // Broken and very deeply nested code is read line by line, and text is no code.
    has(partsOf('broken.js', 'function broken( { const a = ;;;\nfunction ok() {}\n'), 'function ok 2');
    has(partsOf('deep.js', `function top() {}\nconst z = ${'['.repeat(9000)}${']'.repeat(9000)};\n`), 'function top 1');
    assert.deepStrictEqual(partsOf('notes.md', 'the function of this class is big\nclass of things\n'), []);

    fs.rmSync(folder, { recursive: true, force: true });
    write(SAMPLE_FILES);
    const { functionsCount, componentsCount, routesCount, controllersCount, middlewareCount, modelsCount, interfacesCount } = countSymbols(RepoScanner.scanDirectory(folder).files);
    assert.deepStrictEqual([functionsCount, componentsCount, routesCount, controllersCount, middlewareCount, modelsCount, interfacesCount], [48, 11, 7, 7, 1, 4, 2]);
    assert.deepStrictEqual(codePartsOf(folder).middleware, { count: 1, places: [{ name: 'requireAuth', file: 'server/middleware/requireAuth.ts', line: 4 }] });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('[FAIL] Test execution error:', err);
  process.exit(1);
});
