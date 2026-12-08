#!/usr/bin/env node
/**
 * bin/init.js — wire Waypoint into a project so its agents use it from the first session.
 *
 *   cd /path/to/your/project
 *   node /path/to/waypoint/bin/init.js --project my-app [--dry-run]
 *
 * Writes (merging, never clobbering, safe to re-run):
 *   .mcp.json                      Waypoint MCP server (Claude Code, Cursor, …)
 *   opencode.json                  Waypoint MCP server (OpenCode)
 *   .claude/skills/waypoint/       the agent skill
 *   .claude/settings.json          SessionStart hook that injects the brief
 *   AGENTS.md / CLAUDE.md          a short pointer block (between markers)
 *
 * No secrets are written: the MCP server reads MONGODB_URI from Waypoint's own .env.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const WAYPOINT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : undefined; };
const dry = flag('--dry-run');
const target = path.resolve(opt('--dir') || process.cwd());
const project = opt('--project') || path.basename(target).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

if (target === WAYPOINT) {
  console.error('Run this from the project you want to connect, not from the Waypoint repo.');
  process.exit(1);
}
if (!/^[a-z0-9][a-z0-9_-]*$/i.test(project)) {
  console.error(`Invalid project name '${project}'. Use --project <letters/digits/-/_>.`);
  process.exit(1);
}

const mcpEntry = path.join(WAYPOINT, 'mcp-stdio.js');
const briefEntry = path.join(WAYPOINT, 'bin', 'brief.js');
const q = (p) => `"${p}"`;
const log = [];

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  try { return raw.trim() ? JSON.parse(raw) : {}; }
  catch { throw new Error(`${path.relative(target, file)} is not valid JSON; fix or remove it, then re-run.`); }
}
function write(file, content, note) {
  const rel = path.relative(target, file) || file;
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) { log.push(`  = ${rel} (up to date)`); return; }
  log.push(`  ${fs.existsSync(file) ? '~' : '+'} ${rel}${note ? ' — ' + note : ''}`);
  if (dry) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const json = (o) => JSON.stringify(o, null, 2) + '\n';

try {
  // 1. MCP config (Claude Code / Cursor style)
  const mcpFile = path.join(target, '.mcp.json');
  const mcp = readJson(mcpFile);
  mcp.mcpServers = { ...mcp.mcpServers, waypoint: { command: 'node', args: [mcpEntry], env: { WAYPOINT_PROJECT: project } } };
  write(mcpFile, json(mcp), 'MCP server');

  // 2. OpenCode config
  const ocFile = path.join(target, 'opencode.json');
  const oc = readJson(ocFile);
  oc.$schema ||= 'https://opencode.ai/config.json';
  oc.mcp = { ...oc.mcp, waypoint: { type: 'local', command: ['node', mcpEntry], enabled: true, environment: { WAYPOINT_PROJECT: project } } };
  write(ocFile, json(oc), 'MCP server');

  // 3. Skill
  // Normalize to LF: on Windows git may have checked the source out with CRLF.
  const skillSrc = fs.readFileSync(path.join(WAYPOINT, 'skills', 'waypoint', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  write(path.join(target, '.claude', 'skills', 'waypoint', 'SKILL.md'), skillSrc, 'agent skill');

  // 4. SessionStart hook (merged; replaces only our own previous entry)
  const setFile = path.join(target, '.claude', 'settings.json');
  const settings = readJson(setFile);
  const command = `node ${q(briefEntry)} --project ${project}`;
  const mine = (h) => (h.hooks || []).some((x) => typeof x.command === 'string' && x.command.includes('brief.js') && x.command.includes(WAYPOINT));
  const others = (settings.hooks?.SessionStart || []).filter((h) => !mine(h));
  settings.hooks = { ...settings.hooks, SessionStart: [...others, { hooks: [{ type: 'command', command }] }] };
  write(setFile, json(settings), 'SessionStart brief hook');

  // 5. Pointer block in AGENTS.md (+ CLAUDE.md if present)
  const START = '<!-- waypoint:start -->', END = '<!-- waypoint:end -->';
  const block = `${START}
## Project memory (Waypoint)
Tasks, decisions and gotchas live in Waypoint (MCP tools \`wp_*\`, project \`${project}\`), not in markdown files.
- Start with \`wp_brief\`; take work with \`wp_next claim:true\`.
- Record progress with ONE \`wp_write\` per finished unit of work.
- Do not create PLAN.md / NOTES.md / TODO.md / DECISIONS.md.
${END}`;
  const targets = ['AGENTS.md', ...(fs.existsSync(path.join(target, 'CLAUDE.md')) ? ['CLAUDE.md'] : [])];
  for (const name of targets) {
    const f = path.join(target, name);
    const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const re = new RegExp(`${START}[\\s\\S]*?${END}`);
    const next = re.test(cur) ? cur.replace(re, block) : (cur ? cur.replace(/\s*$/, '\n\n') : '') + block + '\n';
    write(f, next, 'pointer block');
  }
} catch (e) {
  console.error(`waypoint init: ${e.message}`);
  process.exit(1);
}

console.log(`${dry ? '[dry run] ' : ''}Waypoint → ${target}  (project: ${project})\n${log.join('\n')}`);
console.log(`\nNext: make sure ${path.join(WAYPOINT, '.env')} has MONGODB_URI, then in your agent run:\n  wp_project create:"${project}"   (once)\nand restart the agent so it picks up the MCP server and skill.`);
