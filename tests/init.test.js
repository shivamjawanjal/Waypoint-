import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wp-init-'));
const run = (dir, ...args) => execFileSync('node', [INIT, '--dir', dir, ...args], { encoding: 'utf8' });
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const json = (dir, f) => JSON.parse(read(dir, f));

test('init writes MCP config, skill, hook and pointer — with no secrets', () => {
  const dir = mk();
  run(dir, '--project', 'my-app');
  const mcp = json(dir, '.mcp.json').mcpServers.waypoint;
  assert.equal(mcp.command, 'node');
  assert.equal(mcp.args[0], path.join(ROOT, 'mcp-stdio.js'));
  assert.deepEqual(mcp.env, { WAYPOINT_PROJECT: 'my-app' });
  assert.ok(!read(dir, '.mcp.json').includes('mongodb'), 'no connection string written');

  const oc = json(dir, 'opencode.json');
  assert.equal(oc.mcp.waypoint.type, 'local');
  assert.deepEqual(oc.mcp.waypoint.command, ['node', path.join(ROOT, 'mcp-stdio.js')]);

  const skill = read(dir, '.claude/skills/waypoint/SKILL.md');
  assert.match(skill, /^---\nname: waypoint/);
  assert.ok(!skill.includes('\r'), 'installed skill is normalized to LF even if the source was checked out as CRLF');
  const hook = json(dir, '.claude/settings.json').hooks.SessionStart;
  assert.equal(hook.length, 1);
  assert.match(hook[0].hooks[0].command, /brief\.js" --project my-app$/);
  assert.match(read(dir, 'AGENTS.md'), /<!-- waypoint:start -->[\s\S]*wp_brief[\s\S]*<!-- waypoint:end -->/);
  assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')), 'CLAUDE.md only touched if it already exists');
});

test('init merges into existing config and is idempotent', () => {
  const dir = mk();
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
    permissions: { allow: ['Bash(ls)'] },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] }
  }));
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# My rules\n\nBe nice.\n');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Agents\n');

  run(dir, '--project', 'a');
  const snapshot = ['.mcp.json', 'opencode.json', '.claude/settings.json', 'AGENTS.md', 'CLAUDE.md'].map((f) => read(dir, f));
  const again = run(dir, '--project', 'a');
  assert.deepEqual(['.mcp.json', 'opencode.json', '.claude/settings.json', 'AGENTS.md', 'CLAUDE.md'].map((f) => read(dir, f)), snapshot);
  assert.ok(!/ [+~] /.test(again), 'second run changes nothing');

  assert.ok(json(dir, '.mcp.json').mcpServers.other, 'existing MCP server kept');
  const s = json(dir, '.claude/settings.json');
  assert.deepEqual(s.permissions.allow, ['Bash(ls)']);
  assert.equal(s.hooks.SessionStart.length, 2, 'user hook kept + ours');
  assert.ok(read(dir, 'CLAUDE.md').startsWith('# My rules\n\nBe nice.'));
  assert.equal((read(dir, 'CLAUDE.md').match(/waypoint:start/g) || []).length, 1);

  run(dir, '--project', 'renamed');
  assert.equal(json(dir, '.claude/settings.json').hooks.SessionStart.length, 2, 'project change replaces our hook, not adds');
  assert.match(read(dir, 'AGENTS.md'), /project `renamed`/);
});

test('--dry-run writes nothing; bad input is refused with a clear message', () => {
  const dir = mk();
  const out = run(dir, '--project', 'x', '--dry-run');
  assert.match(out, /\[dry run\]/);
  assert.deepEqual(fs.readdirSync(dir), []);

  const bad = spawnSync('node', [INIT, '--dir', dir, '--project', 'bad name!'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Invalid project name/);

  fs.writeFileSync(path.join(dir, '.mcp.json'), '{ not json');
  const broken = spawnSync('node', [INIT, '--dir', dir, '--project', 'x'], { encoding: 'utf8' });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /\.mcp\.json is not valid JSON/);
  assert.equal(read(dir, '.mcp.json'), '{ not json', 'broken file left untouched');

  const self = spawnSync('node', [INIT, '--dir', ROOT, '--project', 'x'], { encoding: 'utf8' });
  assert.notEqual(self.status, 0);
});

test('brief hook is silent and exits 0 when it cannot reach a database', () => {
  const r = spawnSync('node', [path.join(ROOT, 'bin', 'brief.js'), '--project', 'nope'], {
    encoding: 'utf8', env: { ...process.env, MONGODB_URI: '' }, timeout: 15000
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
