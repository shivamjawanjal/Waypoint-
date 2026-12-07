import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createWaypointServer } from '../mcpServer.js';
import { MemoryStore } from '../lib/store.js';

async function connect(store) {
  const server = createWaypointServer({ store, hint: null });
  const client = new Client({ name: 'test', version: '0' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return { client, server, call };
}

test('over real MCP: 8 tools, short instructions, small schema footprint', async () => {
  const { client } = await connect(new MemoryStore());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(),
    ['wp_brief', 'wp_export', 'wp_get', 'wp_next', 'wp_plan', 'wp_project', 'wp_search', 'wp_write']);
  const chars = JSON.stringify(tools).length;
  console.log(`tool definitions: ${tools.length} tools, ${chars} chars ≈ ${Math.round(chars / 4)} tokens`);
  assert.ok(chars < 6500, `tool schemas should stay small, got ${chars} chars`);
  assert.match(client.getInstructions(), /Start each session with wp_brief/);
});

test('over real MCP: create → plan → write → brief; errors come back as isError', async () => {
  const { call } = await connect(new MemoryStore());
  await call('wp_project', { create: 'E2E' });
  const plan = await call('wp_plan', { outline: '# Phase\n- Do thing\n- Then other [after: do thing]\n' });
  assert.equal(plan.isError, false);
  const w = await call('wp_write', { ops: [{ op: 'done', id: 't1', result: 'done it' }] });
  assert.match(w.text, /✓t1[\s\S]*ready: t2/);
  const brief = await call('wp_brief');
  assert.match(brief.text, /E2E — 1\/2 tasks done/);

  const bad = await call('wp_write', { ops: [{ op: 'done', id: 'nope' }] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^Error: op 0 \(done\)/);
});

test('sessions are isolated: two clients on one store keep separate project selection', async () => {
  const store = new MemoryStore();
  const a = await connect(store);
  const b = await connect(store);
  await a.call('wp_project', { create: 'Alpha' });
  await b.call('wp_project', { create: 'Beta' });
  await a.call('wp_write', { ops: [{ op: 'add', title: 'alpha task' }] });
  await b.call('wp_write', { ops: [{ op: 'add', title: 'beta task' }] });
  assert.match((await a.call('wp_brief')).text, /Alpha[\s\S]*alpha task/);
  assert.match((await b.call('wp_brief')).text, /Beta[\s\S]*beta task/);
  assert.ok(!(await a.call('wp_brief')).text.includes('beta task'));
});
