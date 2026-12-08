import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { mountMcpSse } from '../lib/mcpSse.js';
import { MemoryStore } from '../lib/store.js';

const SECRET = 'test-secret';
const token = (role, userId = role) => jwt.sign({ userId, name: userId, role }, SECRET, { expiresIn: '1h' });

async function boot() {
  const app = express();
  app.use(express.json());
  const store = new MemoryStore();
  const { sessions } = mountMcpSse(app, { store, jwtSecret: SECRET });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  const connect = async (tok) => {
    const client = new Client({ name: 't', version: '0' });
    await client.connect(new SSEClientTransport(new URL(`${base}/mcp/sse`), {
      requestInit: { headers: { Authorization: `Bearer ${tok}` } }
    }));
    clients.push(client);
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { text: r.content[0].text, isError: !!r.isError };
    };
    return { client, call };
  };
  const close = async () => { await Promise.allSettled(clients.map((c) => c.close())); server.closeAllConnections?.(); server.close(); };
  return { base, store, sessions, connect, close };
}

test('SSE: unauthenticated and bad-token requests are rejected', async () => {
  const { base, close } = await boot();
  try {
    assert.equal((await fetch(`${base}/mcp/sse`)).status, 401);
    assert.equal((await fetch(`${base}/mcp/sse`, { headers: { Authorization: 'Bearer nonsense' } })).status, 401);
    const wrong = jwt.sign({ userId: 'x', role: 'admin' }, 'other-secret');
    assert.equal((await fetch(`${base}/mcp/sse`, { headers: { Authorization: `Bearer ${wrong}` } })).status, 401);
    assert.equal((await fetch(`${base}/mcp/messages?sessionId=nope`, { method: 'POST' })).status, 401);
  } finally { await close(); }
});

test('SSE: admin can write, a regular user can read but is refused writes', async () => {
  const { connect, close } = await boot();
  try {
    const admin = await connect(token('admin'));
    const user = await connect(token('user'));

    assert.equal((await admin.call('wp_project', { create: 'Remote' })).isError, false);
    const w = await admin.call('wp_write', { ops: [{ op: 'add', title: 'from admin' }] });
    assert.match(w.text, /\+t1 from admin/);

    // the regular user's session picks the only project and can read
    const read = await user.call('wp_brief');
    assert.equal(read.isError, false);
    assert.match(read.text, /Remote — 0\/1 tasks done[\s\S]*t1 from admin/);

    for (const [tool, args] of [
      ['wp_write', { ops: [{ op: 'add', title: 'sneaky' }] }],
      ['wp_plan', { outline: '- sneaky' }],
      ['wp_project', { create: 'Evil' }],
      ['wp_next', { claim: true }]
    ]) {
      const r = await user.call(tool, args);
      assert.equal(r.isError, true, `${tool} must be refused`);
      assert.match(r.text, /Forbidden/);
    }
    assert.ok(!(await admin.call('wp_brief')).text.includes('sneaky'));
  } finally { await close(); }
});

test('SSE: a session cannot be driven by a different user', async () => {
  const { base, sessions, connect, close } = await boot();
  try {
    await connect(token('admin', 'alice'));
    const [sessionId] = [...sessions.keys()];
    const res = await fetch(`${base}/mcp/messages?sessionId=${sessionId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token('admin', 'mallory')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    assert.equal(res.status, 403);
  } finally { await close(); }
});

test('SSE: concurrent sessions are isolated and cleaned up on disconnect', async () => {
  const { sessions, connect, close } = await boot();
  try {
    const a = await connect(token('admin', 'a'));
    const b = await connect(token('admin', 'b'));
    assert.equal(sessions.size, 2);
    await a.call('wp_project', { create: 'A' });
    await b.call('wp_project', { create: 'B' });
    await a.call('wp_write', { ops: [{ op: 'add', title: 'only in A' }] });
    assert.ok(!(await b.call('wp_brief')).text.includes('only in A'));
    await a.client.close();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sessions.size, 1);
  } finally { await close(); }
});
