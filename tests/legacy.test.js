import test from 'node:test';
import assert from 'node:assert/strict';
import { convertLegacyNodes } from '../lib/legacy.js';
import { applyOps, readyTasks, progress } from '../lib/graph.js';

const migrate = (legacy) => applyOps([], convertLegacyNodes(legacy), { maxOps: 100000 });

test('phase/milestone → groups, task/file → tasks, statuses mapped, boilerplate checklists dropped', () => {
  const r = migrate([
    { id: 'p1', parentId: null, type: 'phase', label: 'Phase 1: Setup', status: 'pending', checklist: [] },
    { id: 'm1', parentId: 'p1', type: 'milestone', label: 'Kickoff', status: 'pending',
      checklist: [{ id: 'c', text: 'Code review & merge', done: false }] },
    { id: 't1', parentId: 'm1', type: 'task', label: 'Init repo', status: 'done', notes: 'Done via cli.\nMore detail here.' },
    { id: 't2', parentId: 'm1', type: 'file', label: 'file: server.js', status: 'progress' },
    { id: 't3', parentId: 'm1', type: 'task', label: 'Write tests', status: 'pending' }
  ]);
  const by = Object.fromEntries(r.nodes.map((n) => [n.title, n]));
  assert.equal(by['Phase 1: Setup'].kind, 'group');
  assert.equal(by['Kickoff'].parent, by['Phase 1: Setup'].key);
  assert.equal(by['Init repo'].status, 'done');
  assert.equal(by['Init repo'].summary, 'Done via cli.');
  assert.match(by['Init repo'].body, /More detail here/);
  assert.equal(by['file: server.js'].status, 'doing');
  assert.deepEqual(by['file: server.js'].files, ['server.js']);
  assert.deepEqual(progress(r.nodes), { total: 3, done: 1 });
  assert.equal(r.nodes.some((n) => /Code review/.test(n.title)), false);
});

test('children listed before their parent, missing parents and cycles do not crash', () => {
  const r = migrate([
    { id: 'c', parentId: 'p', type: 'task', label: 'Child first', status: 'pending' },
    { id: 'p', parentId: null, type: 'phase', label: 'Parent', status: 'pending' },
    { id: 'o', parentId: 'ghost', type: 'task', label: 'Orphan', status: 'pending' },
    { id: 'x', parentId: 'y', type: 'task', label: 'Cycle X', status: 'pending' },
    { id: 'y', parentId: 'x', type: 'task', label: 'Cycle Y', status: 'pending' }
  ]);
  const by = Object.fromEntries(r.nodes.map((n) => [n.title, n]));
  assert.equal(by['Child first'].parent, by['Parent'].key);
  assert.equal(by['Orphan'].parent, null);
  assert.equal(r.nodes.length, 5);
});

test('overlong labels and notes are shortened, never rejected', () => {
  const r = migrate([{ id: 'a', parentId: null, type: 'task', label: 'L'.repeat(400), status: 'pending', notes: 'N'.repeat(9000) }]);
  assert.ok(r.nodes[0].title.length <= 120);
  assert.ok(r.nodes[0].summary.length <= 300);
  assert.ok(r.nodes[0].body.length <= 4000);
});

test('migrated graph is immediately usable: ready tasks are the unfinished leaves', () => {
  const r = migrate([
    { id: 'p', parentId: null, type: 'phase', label: 'P', status: 'pending' },
    { id: 'a', parentId: 'p', type: 'task', label: 'A', status: 'done' },
    { id: 'b', parentId: 'p', type: 'task', label: 'B', status: 'pending' }
  ]);
  assert.deepEqual(readyTasks(r.nodes).map((n) => n.title), ['B']);
});

test('empty legacy list produces no ops', () => {
  assert.deepEqual(convertLegacyNodes([]), []);
});
