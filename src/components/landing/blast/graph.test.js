import assert from 'node:assert/strict';
import test from 'node:test';
import { affectedBy, createGraph } from './graph.js';

const graph = createGraph();
const find = (name) => graph.files.findIndex((file) => file.name === name);
const namesAfter = (name) => [...affectedBy(graph, find(name)).keys()].map((index) => graph.files[index].name);

test('the project has 208 files with different names', () => {
  assert.equal(graph.files.length, 208);
  assert.equal(new Set(graph.files.map((file) => file.name)).size, 208);
});

test('the project is the same on every visit', () => {
  assert.deepEqual(createGraph(), graph);
});

test('a change reaches the files that use it, also through others', () => {
  assert.deepEqual(namesAfter('CommentList.jsx'), ['CommentPage.jsx']);
  assert.deepEqual(namesAfter('CommentCard.jsx'), ['CommentList.jsx', 'CommentPage.jsx']);
  assert.deepEqual(namesAfter('CommentPage.jsx'), []);
  const http = namesAfter('http.js');
  assert.equal(http.length, 80);
  assert.ok(!http.some((name) => name.endsWith('.service.js')));
});

test('the steps are the shortest way', () => {
  const steps = affectedBy(graph, find('http.js'));
  assert.equal(steps.get(find('useOrder.js')), 1);
  assert.equal(steps.get(find('OrderList.jsx')), 2);
  assert.equal(steps.get(find('OrderPage.jsx')), 3);
});

test('no file reaches itself', () => {
  graph.files.forEach((_, index) => {
    const reached = new Set();
    const queue = [...graph.usedBy[index]];
    while (queue.length > 0) {
      const next = queue.pop();
      assert.notEqual(next, index, graph.files[index].name);
      if (reached.has(next)) continue;
      reached.add(next);
      queue.push(...graph.usedBy[next]);
    }
  });
});

test('every file has a place in all three pictures', () => {
  for (const file of graph.files) {
    for (const place of [file.cluster, file.curtain, file.field]) {
      assert.equal(place.length, 3);
      assert.ok(place.every(Number.isFinite), file.name);
    }
  }
});
