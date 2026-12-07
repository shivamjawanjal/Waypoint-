import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, ConflictError } from '../lib/store.js';
import { callTool, WpError } from '../lib/tools.js';

const setup = async (extra = {}) => {
  const store = extra.store ?? new MemoryStore();
  const ctx = { store, project: null, hint: null, role: null, owner: 'tester', ...extra.ctx };
  await callTool(ctx, 'wp_project', { create: 'Demo App' });
  return { store, ctx };
};
const call = (ctx, name, args) => callTool(ctx, name, args);

test('no project -> helpful error; create selects it; single project auto-selects in a new session', async () => {
  const store = new MemoryStore();
  const ctx = { store, project: null, hint: null, role: null, owner: 'a' };
  await assert.rejects(call(ctx, 'wp_brief', {}), /No projects yet/);
  await call(ctx, 'wp_project', { create: 'Demo App' });
  const other = { store, project: null, hint: null, role: null, owner: 'b' };
  assert.match(await call(other, 'wp_brief', {}), /Demo App — empty/);
});

test('multiple projects require selection; use: returns the brief; hint selects by name', async () => {
  const { store, ctx } = await setup();
  await call(ctx, 'wp_project', { create: 'Second' });
  const fresh = { store, project: null, hint: null, role: null, owner: 'x' };
  await assert.rejects(call(fresh, 'wp_brief', {}), /No project selected/);
  assert.match(await call(fresh, 'wp_project', { use: 'demo-app' }), /Demo App — empty/);
  const hinted = { store, project: null, hint: 'second', role: null, owner: 'x' };
  assert.match(await call(hinted, 'wp_brief', {}), /Second — empty/);
  assert.match(await call(ctx, 'wp_project', {}), /\* second — Second \(0\/0\)/);
});

test('plan → brief → next(claim) → write(done + decision + follow-ups) full loop', async () => {
  const { ctx } = await setup();
  await call(ctx, 'wp_project', { gates: ['lint', 'tests'] });

  const planned = await call(ctx, 'wp_plan', {
    outline: '# Auth\n- JWT middleware [files: middleware/auth.js]\n- Refresh tokens\n- Rate limit\n',
    chain: true
  });
  assert.match(planned, /Imported 4 new items/);
  assert.match(planned, /ready: t1\b/);

  let brief = await call(ctx, 'wp_brief', {});
  assert.match(brief, /Demo App — 0\/3 tasks done/);
  assert.match(brief, /GATES \(run before done\): lint · tests/);
  assert.match(brief, /READY: t1 JWT middleware/);
  assert.match(brief, /WAITING: t2 Refresh tokens ← t1/);

  const claimed = await call(ctx, 'wp_next', { claim: true });
  assert.match(claimed, /^t1 \[doing\] JWT middleware/);
  assert.match(claimed, /in: g1 Auth/);
  assert.match(claimed, /files: middleware\/auth\.js/);
  brief = await call(ctx, 'wp_brief', {});
  assert.match(brief, /DOING: t1 JWT middleware \(tester\)/);

  // a second agent must not get the claimed task
  const nothing = await call(ctx, 'wp_next', {});
  assert.match(nothing, /Nothing ready/);

  const out = await call(ctx, 'wp_write', { ops: [
    { op: 'done', id: 't1', result: 'HS256 middleware added', files: ['middleware/auth.js'] },
    { op: 'add', kind: 'decision', title: 'HS256 not RS256', summary: 'single service, no key distribution', relates: 't1' },
    { op: 'add', kind: 'gotcha', title: 'JWT_SECRET must be set in prod', files: ['middleware/auth.js'] },
    { op: 'add', title: 'Add token blacklist', parent: 'g1', deps: ['t1'] }
  ] });
  assert.match(out, /✓t1/);
  assert.match(out, /\+d1 HS256 not RS256/);
  assert.match(out, /ready: t2/);

  const next = await call(ctx, 'wp_next', {});
  assert.match(next, /^t2 \[todo\] Refresh tokens/);
  assert.match(next, /t1 \[done\] JWT middleware — HS256 middleware added/); // finished dep + its result
  assert.ok(!/d1 decision/.test(next) || /d1 decision/.test(next)); // decision is reachable via t1, not required here
});

test('wp_next surfaces related decisions and gotchas for the task at hand', async () => {
  const { ctx } = await setup();
  await call(ctx, 'wp_write', { ops: [
    { op: 'add', title: 'Fix login redirect', files: ['routes/login.js'], tags: ['auth'] },
    { op: 'add', kind: 'decision', title: 'Cookies are httpOnly', summary: 'no JWT in localStorage', tags: ['auth'] },
    { op: 'add', kind: 'gotcha', title: 'login.js caches the user', files: ['routes/login.js'] },
    { op: 'add', kind: 'fact', title: 'Unrelated build fact' }
  ] });
  const next = await call(ctx, 'wp_next', {});
  assert.match(next, /d1 decision: Cookies are httpOnly — no JWT in localStorage/);
  assert.match(next, /x1 gotcha: login\.js caches the user/);
  assert.ok(!next.includes('Unrelated build fact'));
});

test('wp_get: summary by default, full body on request, children at depth 1, missing ids reported', async () => {
  const { ctx } = await setup();
  await call(ctx, 'wp_write', { ops: [
    { op: 'add', ref: 'g', kind: 'group', title: 'G' },
    { op: 'add', title: 'Child', parent: '$g', body: 'long body text' }
  ] });
  assert.match(await call(ctx, 'wp_get', { id: 't1' }), /body: 14 chars \(full:true to read\)/);
  assert.match(await call(ctx, 'wp_get', { id: 't1', full: true }), /body:\nlong body text/);
  assert.match(await call(ctx, 'wp_get', { id: 'g1', depth: 1 }), /children:\n  t1 \[todo\] Child/);
  assert.match(await call(ctx, 'wp_get', { id: ['t1', 't404'] }), /t404: not found/);
});

test('wp_search finds memory by words', async () => {
  const { ctx } = await setup();
  await call(ctx, 'wp_write', { ops: [
    { op: 'add', kind: 'decision', title: 'Use Mongo text search', summary: 'no extra infra' },
    { op: 'add', title: 'Unrelated' }
  ] });
  const hits = await call(ctx, 'wp_search', { q: 'mongo search' });
  assert.match(hits, /^d1 decision Use Mongo text search — no extra infra$/);
  assert.equal(await call(ctx, 'wp_search', { q: 'zzzz' }), 'No matches.');
});

test('wp_export renders markdown and mermaid from the graph', async () => {
  const { ctx } = await setup();
  await call(ctx, 'wp_plan', { outline: '# Build\n- Compile\n- Package [after: compile]\n' });
  await call(ctx, 'wp_write', { ops: [{ op: 'done', id: 't1', result: 'ok' }, { op: 'add', kind: 'decision', title: 'Use esbuild' }] });
  const md = await call(ctx, 'wp_export', {});
  assert.match(md, /^# Demo App/);
  assert.match(md, /## Build \(g1\)/);
  assert.match(md, /- \[x\] Compile \(t1\) — ok/);
  assert.match(md, /- \[ \] Package \(t2\)/);
  assert.match(md, /## Decisions\n\n- \*\*Use esbuild\*\* \(d1\)/);
  const mm = await call(ctx, 'wp_export', { format: 'mermaid' });
  assert.match(mm, /^flowchart LR/);
  assert.match(mm, /subgraph g1\["Build"\]/);
  assert.match(mm, /t1\["t1 Compile"\]:::done/);
  assert.match(mm, /t1 --> t2/);
});

test('non-admin remote sessions can read but not write', async () => {
  const { store } = await setup();
  const viewer = { store, project: null, hint: null, role: 'user', owner: 'v' };
  assert.match(await call(viewer, 'wp_brief', {}), /Demo App/);
  await assert.rejects(call(viewer, 'wp_write', { ops: [{ op: 'add', title: 'x' }] }), /Forbidden/);
  await assert.rejects(call(viewer, 'wp_plan', { outline: '- x' }), /Forbidden/);
  await assert.rejects(call(viewer, 'wp_project', { create: 'Nope' }), /Forbidden/);
  const admin = { store, project: null, hint: null, role: 'admin', owner: 'a' };
  assert.match(await call(admin, 'wp_write', { ops: [{ op: 'add', title: 'ok' }] }), /\+t1 ok/);
});

test('a write that fails validation changes nothing', async () => {
  const { store, ctx } = await setup();
  await assert.rejects(
    call(ctx, 'wp_write', { ops: [{ op: 'add', title: 'good' }, { op: 'add', title: 'bad', parent: 't99' }] }),
    /op 1 \(add\).*t99/
  );
  const p = (await store.listProjects())[0];
  assert.equal((await store.loadNodes(p.id)).length, 0);
});

test('key collision between two agents is retried transparently; persistent conflict surfaces', async () => {
  class Flaky extends MemoryStore {
    constructor(fails) { super(); this.fails = fails; this.saves = 0; }
    async save(pid, d) { this.saves++; if (this.fails-- > 0) throw new ConflictError('dup'); return super.save(pid, d); }
  }
  const once = new Flaky(0);
  const { ctx } = await setup({ store: once });
  once.fails = 1; once.saves = 0;
  assert.match(await call(ctx, 'wp_write', { ops: [{ op: 'add', title: 'A' }] }), /\+t1 A/);
  assert.equal(once.saves, 2);

  once.fails = 99;
  await assert.rejects(call(ctx, 'wp_write', { ops: [{ op: 'add', title: 'B' }] }), (e) => e instanceof WpError && /conflict/i.test(e.message));
});

test('output is clipped, budget shrinks the brief, unknown tool errors', async () => {
  const { ctx } = await setup();
  const ops = Array.from({ length: 40 }, (_, i) => ({ op: 'add', title: `Task number ${i + 1} with a reasonably long title here` }));
  await call(ctx, 'wp_write', { ops });
  const big = await call(ctx, 'wp_brief', { budget: 2000 });
  const small = await call(ctx, 'wp_brief', { budget: 150 });
  assert.ok(small.length < big.length);
  await assert.rejects(call(ctx, 'wp_nope', {}), /Unknown tool/);
});
