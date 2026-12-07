import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOps, readyTasks, blockedTasks, related, search, progress, WpError
} from '../lib/graph.js';

const apply = (nodes, ops, opts) => applyOps(nodes, ops, opts);
const build = (ops) => apply([], ops).nodes;

test('add allocates short keys per kind and supports $refs in one batch', () => {
  const r = apply([], [
    { op: 'add', ref: 'g', kind: 'group', title: 'Auth' },
    { op: 'add', ref: 'a', title: 'JWT middleware', parent: '$g' },
    { op: 'add', title: 'Refresh tokens', parent: '$g', deps: ['$a'] },
    { op: 'add', kind: 'decision', title: 'HS256 not RS256', summary: 'single service' }
  ]);
  assert.deepEqual(r.creates.map((n) => n.key), ['g1', 't1', 't2', 'd1']);
  assert.equal(r.creates[2].deps[0], 't1');
  assert.equal(r.creates[1].parent, 'g1');
});

test('add is idempotent: same kind+title+parent is reused, not duplicated', () => {
  const first = build([{ op: 'add', title: 'Write tests' }]);
  const again = apply(first, [{ op: 'add', title: 'write TESTS' }]);
  assert.equal(again.creates.length, 0);
  assert.match(again.lines[0], /already exists/);
});

test('batch is all-or-nothing and errors name the op index', () => {
  const nodes = build([{ op: 'add', title: 'A' }]);
  assert.throws(
    () => apply(nodes, [{ op: 'add', title: 'B' }, { op: 'done', id: 't99' }]),
    (e) => e instanceof WpError && /op 1 \(done\).*t99/.test(e.message)
  );
});

test('unknown fields are rejected so agent typos do not silently vanish', () => {
  assert.throws(() => apply([], [{ op: 'add', title: 'x', sumary: 'typo' }]), /no field 'sumary'/);
});

test('size limits reject instead of truncating', () => {
  assert.throws(() => apply([], [{ op: 'add', title: 'x'.repeat(121) }]), /title is 121 chars/);
  assert.throws(() => apply([], [{ op: 'add', title: 'x', summary: 'y'.repeat(301) }]), /summary is 301/);
});

test('ready = todo leaf tasks whose deps (and ancestors deps) are done', () => {
  let nodes = build([
    { op: 'add', ref: 'a', title: 'A' },
    { op: 'add', ref: 'b', title: 'B', deps: ['$a'] },
    { op: 'add', ref: 'c', title: 'C', deps: ['$b'] }
  ]);
  assert.deepEqual(readyTasks(nodes).map((n) => n.key), ['t1']);
  assert.deepEqual(blockedTasks(nodes).map((b) => [b.node.key, b.waiting]), [['t2', ['t1']], ['t3', ['t2']]]);
  nodes = apply(nodes, [{ op: 'done', id: 't1', result: 'ok' }]).nodes;
  assert.deepEqual(readyTasks(nodes).map((n) => n.key), ['t2']);
});

test('a task with open subtasks is not ready; subtasks inherit parent deps', () => {
  const nodes = build([
    { op: 'add', ref: 'pre', title: 'Pre' },
    { op: 'add', ref: 'p', title: 'Parent', deps: ['$pre'] },
    { op: 'add', title: 'Child', parent: '$p' }
  ]);
  assert.deepEqual(readyTasks(nodes).map((n) => n.key), ['t1']); // Child waits on Parent's dep, Parent has open child
  const after = apply(nodes, [{ op: 'done', id: 't1' }]).nodes;
  assert.deepEqual(readyTasks(after).map((n) => n.key), ['t3']);
});

test('dropped tasks and dropped groups do not block or appear as ready', () => {
  let nodes = build([
    { op: 'add', ref: 'g', kind: 'group', title: 'Old' },
    { op: 'add', title: 'In old group', parent: '$g' },
    { op: 'add', ref: 'x', title: 'X' },
    { op: 'add', title: 'After X', deps: ['$x'] }
  ]);
  nodes = apply(nodes, [{ op: 'drop', id: 'g1' }]).nodes;
  assert.deepEqual(readyTasks(nodes).map((n) => n.key), ['t2'], 'task inside a dropped group is not ready');
  const unblocked = apply(nodes, [{ op: 'drop', id: 't2' }]).nodes;
  assert.deepEqual(readyTasks(unblocked).map((n) => n.key), ['t3'], 'a dropped dependency no longer blocks');
});

test('dependency cycles and self/parent deps are rejected', () => {
  const nodes = build([{ op: 'add', title: 'A' }, { op: 'add', title: 'B', deps: ['t1'] }]);
  assert.throws(() => apply(nodes, [{ op: 'set', id: 't1', deps: ['t2'] }]), /cycle/);
  assert.throws(() => apply(nodes, [{ op: 'set', id: 't1', deps: ['t1'] }]), /itself/);
  const kids = build([{ op: 'add', ref: 'p', title: 'P' }, { op: 'add', title: 'C', parent: '$p' }]);
  assert.throws(() => apply(kids, [{ op: 'set', id: 't2', deps: ['t1'] }]), /own parent/);
  assert.throws(() => apply(kids, [{ op: 'set', id: 't1', parent: 't2' }]), /cycle/);
});

test('supersede marks the old decision superseded and links it', () => {
  const nodes = build([{ op: 'add', kind: 'decision', title: 'Use RS256' }]);
  const r = apply(nodes, [{ op: 'add', kind: 'decision', title: 'Use HS256', supersedes: 'd1' }]);
  const old = r.nodes.find((n) => n.key === 'd1');
  assert.equal(old.status, 'superseded');
  assert.deepEqual(r.creates[0].links, [{ rel: 'supersedes', to: 'd1' }]);
  const mixed = build([{ op: 'add', title: 'Task' }, { op: 'add', kind: 'decision', title: 'D' }]);
  assert.throws(
    () => apply(mixed, [{ op: 'add', kind: 'decision', title: 'New', supersedes: 't1' }]),
    /only decision\/fact\/gotcha/
  );
});

test('status rules by kind; done sets doneAt; leaving done clears it', () => {
  const t = new Date('2026-01-01T00:00:00Z');
  let nodes = build([{ op: 'add', title: 'A' }, { op: 'add', kind: 'fact', title: 'F' }]);
  assert.throws(() => apply(nodes, [{ op: 'set', id: 't1', status: 'active' }]), /invalid for task/);
  assert.throws(() => apply(nodes, [{ op: 'done', id: 'f1' }]), /only group\/task\/question/);
  nodes = apply(nodes, [{ op: 'done', id: 't1', result: 'shipped', files: ['a.js'] }], { now: t }).nodes;
  const n = nodes.find((x) => x.key === 't1');
  assert.equal(n.status, 'done');
  assert.equal(n.doneAt, t);
  assert.deepEqual(n.files, ['a.js']);
  nodes = apply(nodes, [{ op: 'done', id: 't1', files: ['b.js', 'a.js'] }]).nodes;
  assert.deepEqual(nodes.find((x) => x.key === 't1').files, ['a.js', 'b.js']); // union, no dupes
  nodes = apply(nodes, [{ op: 'set', id: 't1', status: 'todo' }]).nodes;
  assert.equal(nodes.find((x) => x.key === 't1').doneAt, null);
});

test('updates are minimal diffs (only changed fields)', () => {
  const nodes = build([{ op: 'add', title: 'A', summary: 's' }]);
  const r = apply(nodes, [{ op: 'set', id: 't1', status: 'doing', owner: 'claude' }]);
  assert.deepEqual(r.updates, [{ key: 't1', set: { status: 'doing', owner: 'claude' } }]);
  const noop = apply(nodes, [{ op: 'set', id: 't1', summary: 's' }]);
  assert.equal(noop.updates.length, 0);
});

test('related() surfaces linked, same-group, same-file and same-tag memory, skipping superseded', () => {
  const nodes = build([
    { op: 'add', ref: 'g', kind: 'group', title: 'Auth' },
    { op: 'add', ref: 't', title: 'Refresh', parent: '$g', files: ['auth.js'], tags: ['jwt'] },
    { op: 'add', kind: 'decision', title: 'In group', parent: '$g' },
    { op: 'add', kind: 'gotcha', title: 'Same file', files: ['auth.js'] },
    { op: 'add', kind: 'fact', title: 'Same tag', tags: ['jwt'] },
    { op: 'add', kind: 'fact', title: 'Unrelated' },
    { op: 'add', kind: 'decision', title: 'Linked', relates: '$t' },
    { op: 'add', kind: 'decision', title: 'Stale', parent: '$g' }
  ]);
  const withStale = apply(nodes, [{ op: 'drop', id: 'd3' }]).nodes;
  const titles = related(withStale.find((n) => n.key === 't1'), withStale).map((n) => n.title);
  assert.ok(titles.includes('Linked') && titles.includes('In group') && titles.includes('Same file') && titles.includes('Same tag'));
  assert.ok(!titles.includes('Unrelated') && !titles.includes('Stale'));
  assert.equal(titles[0], 'Linked'); // strongest signal first
});

test('search scores title > body, ignores superseded/dropped, filters by kind', () => {
  const nodes = build([
    { op: 'add', title: 'Rate limiting', summary: 'per-IP' },
    { op: 'add', title: 'Misc', body: 'mentions rate limiting once' },
    { op: 'add', kind: 'decision', title: 'Rate limit window' },
    { op: 'add', title: 'Rate old' }
  ]);
  const live = apply(nodes, [{ op: 'drop', id: 't3' }]).nodes;
  assert.deepEqual(search(live, 'rate limiting').map((n) => n.key), ['t1', 'd1', 't2']);
  assert.deepEqual(search(live, 'rate', { kind: 'decision' }).map((n) => n.key), ['d1']);
  assert.throws(() => search(live, '  '), /at least one word/);
});

test('progress counts tasks only, excluding dropped', () => {
  const nodes = build([
    { op: 'add', kind: 'group', title: 'G' }, { op: 'add', title: 'A' }, { op: 'add', title: 'B' }, { op: 'add', title: 'C' }
  ]);
  const n2 = apply(nodes, [{ op: 'done', id: 't1' }, { op: 'drop', id: 't3' }]).nodes;
  assert.deepEqual(progress(n2), { total: 2, done: 1 });
});
