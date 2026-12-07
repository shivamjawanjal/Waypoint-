import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOutline } from '../lib/outline.js';
import { applyOps, readyTasks, WpError } from '../lib/graph.js';

const plan = (text, opts) => applyOps([], parseOutline(text, opts), { maxOps: 500 });
const titles = (r) => r.nodes.map((n) => `${n.key}:${n.title}`);

test('headings become nested groups, bullets become tasks under them', () => {
  const r = plan(`
# Backend
## Auth
- JWT middleware [files: middleware/auth.js]
- Login route
## Data
- User model
# Frontend
- Login form
`);
  const by = Object.fromEntries(r.nodes.map((n) => [n.title, n]));
  assert.equal(by['Auth'].parent, by['Backend'].key);
  assert.equal(by['JWT middleware'].parent, by['Auth'].key);
  assert.deepEqual(by['JWT middleware'].files, ['middleware/auth.js']);
  assert.equal(by['Login form'].parent, by['Frontend'].key);
  assert.equal(by['Frontend'].parent, null);
});

test('indented bullets are subtasks; checkbox [x] marks done', () => {
  const r = plan(`
- Parent task
  - Child one
  - [x] Child two
`);
  const by = Object.fromEntries(r.nodes.map((n) => [n.title, n]));
  assert.equal(by['Child one'].parent, by['Parent task'].key);
  assert.equal(by['Child two'].status, 'done');
});

test('chain:true makes siblings sequential; default leaves them parallel', () => {
  const text = '# G\n- One\n- Two\n- Three\n';
  const chained = plan(text, { chain: true });
  assert.deepEqual(readyTasks(chained.nodes).map((n) => n.title), ['One']);
  const free = plan(text);
  assert.deepEqual(readyTasks(free.nodes).map((n) => n.title), ['One', 'Two', 'Three']);
});

test('[after: ...] resolves by earlier title substring or existing id', () => {
  const r = plan('- Set up DB\n- Seed data [after: set up db]\n- Ship [after: t1]\n');
  const by = Object.fromEntries(r.nodes.map((n) => [n.title, n]));
  assert.deepEqual(by['Seed data'].deps, [by['Set up DB'].key]);
  assert.deepEqual(by['Ship'].deps, ['t1']);
  assert.throws(() => plan('- A\n- B [after: nothing here]\n'), (e) => e instanceof WpError && /matches no earlier item/.test(e.message));
});

test('plain text lines under an item become its summary; code fences are ignored', () => {
  const r = plan('- Add cache\nUse an LRU with 500 entries.\n```\n- not a task\n```\n- Next\n');
  assert.equal(r.nodes.find((n) => n.title === 'Add cache').summary, 'Use an LRU with 500 entries.');
  assert.ok(!r.nodes.some((n) => n.title === 'not a task'));
});

test('very long titles are shortened into title+summary instead of failing', () => {
  const long = 'x'.repeat(200);
  const r = plan(`- ${long}\n`);
  assert.ok(r.nodes[0].title.length <= 120);
  assert.ok(r.nodes[0].summary.length > 0);
});

test('re-importing the same outline creates no duplicates; empty outline errors', () => {
  const text = '# G\n- A\n- B\n';
  const first = plan(text);
  const again = applyOps(first.nodes, parseOutline(text), { maxOps: 500 });
  assert.equal(again.creates.length, 0);
  assert.throws(() => parseOutline('just words'), /no headings or bullets/);
});

test('`under` attaches top-level items to an existing node', () => {
  const base = applyOps([], [{ op: 'add', kind: 'group', title: 'Existing' }]).nodes;
  const r = applyOps(base, parseOutline('- New task\n', { under: 'g1' }), { maxOps: 500 });
  assert.equal(r.creates[0].parent, 'g1');
});
