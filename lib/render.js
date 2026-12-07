/**
 * lib/render.js — compact text output for agents. Dense, no JSON, no decoration:
 * every character here is paid for in tokens on every call.
 */
import {
  index, byNum, num, isWork, readyTasks, blockedTasks, progress, related, childrenMap
} from './graph.js';

const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const ln = (n, max = 70) => `${n.key} ${cut(n.title, max)}`;
const more = (arr, cap) => (arr.length > cap ? ` · +${arr.length - cap} more` : '');
const gatesLine = (project) => (project?.gates?.length ? `GATES (run before done): ${project.gates.join(' · ')}` : '');

export function renderBrief(nodes, project, { budget = 500 } = {}) {
  const { total, done } = progress(nodes);
  if (!nodes.length) {
    return [`${project.title} — empty. Add work with wp_plan (outline) or wp_write (ops).`, gatesLine(project)].filter(Boolean).join('\n');
  }

  const doing = nodes.filter((n) => n.kind === 'task' && n.status === 'doing').sort(byNum);
  const ready = readyTasks(nodes);
  const blocked = blockedTasks(nodes);
  const questions = nodes.filter((n) => n.kind === 'question' && (n.status === 'todo' || n.status === 'doing')).sort(byNum);
  const decided = nodes.filter((n) => n.kind === 'decision' && n.status === 'active').sort((a, b) => num(b.key) - num(a.key));
  const watch = nodes.filter((n) => n.kind === 'gotcha' && n.status === 'active').sort((a, b) => num(b.key) - num(a.key));

  const build = (cap) => {
    const L = [`${project.title} — ${done}/${total} tasks done`];
    const g = gatesLine(project);
    if (g) L.push(g);
    if (doing.length) L.push('DOING: ' + doing.slice(0, cap.doing).map((n) => ln(n) + (n.owner ? ` (${n.owner})` : '')).join(' · ') + more(doing, cap.doing));
    if (ready.length) L.push('READY: ' + ready.slice(0, cap.ready).map((n) => ln(n)).join(' · ') + more(ready, cap.ready));
    if (blocked.length) L.push('WAITING: ' + blocked.slice(0, cap.blocked).map((b) => `${ln(b.node, 50)} ← ${b.waiting.join(',')}`).join(' · ') + more(blocked, cap.blocked));
    if (questions.length) L.push('OPEN Q: ' + questions.slice(0, cap.q).map((n) => ln(n)).join(' · ') + more(questions, cap.q));
    if (decided.length) L.push('DECIDED: ' + decided.slice(0, cap.decided).map((n) => ln(n, 60)).join(' · ') + more(decided, cap.decided));
    if (watch.length) L.push('WATCH: ' + watch.slice(0, cap.watch).map((n) => ln(n, 60)).join(' · ') + more(watch, cap.watch));
    if (!doing.length && !ready.length && !blocked.length) L.push('No open tasks.');
    return L.join('\n');
  };

  // Item caps scale with the token budget (default 500 ≈ 5 items per section), then
  // shrink further if the text still exceeds ~4 chars/token.
  const scale = Math.max(0.3, budget / 500);
  const base = { doing: 5, ready: 5, blocked: 3, q: 3, decided: 5, watch: 5 };
  let cap = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Math.max(1, Math.round(v * scale))]));
  for (let attempt = 0; ; attempt++) {
    const text = build(cap);
    if (text.length <= budget * 4 || attempt >= 4) return text;
    cap = Object.fromEntries(Object.entries(cap).map(([k, v]) => [k, k === 'doing' ? v : Math.max(1, Math.floor(v / 2))]));
  }
}

export function renderNode(n, nodes, { full = false, depth = 0 } = {}) {
  const by = index(nodes);
  const L = [`${n.key} ${n.kind} [${n.status}] ${n.title}`];
  if (n.parent) { const p = by.get(n.parent); L.push(`in: ${p ? ln(p) : n.parent}`); }
  if (n.summary) L.push(`summary: ${n.summary}`);
  if (n.result) L.push(`result: ${n.result}`);
  if (n.deps.length) L.push('deps: ' + n.deps.map((k) => `${k}(${by.get(k)?.status ?? 'missing'})`).join(', '));
  if (n.files.length) L.push(`files: ${n.files.join(', ')}`);
  if (n.tags.length) L.push(`tags: ${n.tags.join(', ')}`);
  if (n.owner) L.push(`owner: ${n.owner}`);
  const out = n.links.map((l) => `${l.rel} ${l.to}`);
  const inc = nodes.flatMap((m) => m.links.filter((l) => l.to === n.key).map((l) => `${m.key} ${l.rel} this`));
  if (out.length || inc.length) L.push(`links: ${[...out, ...inc].join(', ')}`);
  if (n.body) L.push(full ? `body:\n${n.body}` : `body: ${n.body.length} chars (full:true to read)`);
  if (depth > 0) {
    const kids = nodes.filter((c) => c.parent === n.key).sort(byNum);
    if (kids.length) L.push('children:\n' + kids.map((c) => `  ${c.key} [${c.status}] ${cut(c.title, 80)}`).join('\n'));
  }
  return L.join('\n');
}

/** Everything an agent needs to do one task, and nothing else. */
export function renderTaskContext(t, nodes, project) {
  const by = index(nodes);
  const L = [`${t.key} [${t.status}] ${t.title}`];

  const trail = [];
  let p = t.parent;
  const seen = new Set();
  while (p && !seen.has(p) && by.get(p)) { seen.add(p); trail.unshift(ln(by.get(p), 40)); p = by.get(p).parent; }
  if (trail.length) L.push(`in: ${trail.join(' > ')}`);

  if (t.summary) L.push(t.summary);
  if (t.body) L.push(cut(t.body, 1200));
  if (t.files.length) L.push(`files: ${t.files.join(', ')}`);

  const needs = t.deps.map((k) => by.get(k)).filter(Boolean);
  if (needs.length) {
    L.push('needs:');
    for (const d of needs) L.push(`  ${d.key} [${d.status}] ${cut(d.title, 60)}${d.result ? ' — ' + cut(d.result, 120) : ''}`);
  }

  const rel = related(t, nodes);
  if (rel.length) {
    L.push('memory:');
    for (const m of rel) L.push(`  ${m.key} ${m.kind}: ${cut(m.title, 70)}${m.summary ? ' — ' + cut(m.summary, 120) : ''}`);
  }
  const g = gatesLine(project);
  if (g) L.push(g);
  return L.join('\n');
}

export function renderSearch(hits) {
  if (!hits.length) return 'No matches.';
  return hits.map((n) => {
    const snip = n.summary || n.result || n.body || '';
    return `${n.key} ${n.kind}${isWork(n) ? ` [${n.status}]` : ''} ${cut(n.title, 80)}${snip ? ' — ' + cut(snip, 100) : ''}`;
  }).join('\n');
}

// ── exports (for humans, PRs, docs — never needed for agent memory) ─────────
export function renderMarkdown(nodes, project, scopeKey = null) {
  const kids = childrenMap(nodes);
  const by = index(nodes);
  const { total, done } = progress(nodes);
  const L = [`# ${project.title}`];
  if (project.description) L.push('', project.description);
  L.push('', `_${done}/${total} tasks done_`);

  const box = (n) => (n.status === 'done' ? '[x]' : n.status === 'dropped' ? '[-]' : '[ ]');
  const task = (n, depth) => {
    const pad = '  '.repeat(depth);
    L.push(`${pad}- ${box(n)} ${n.title} (${n.key})${n.status === 'doing' ? ' — in progress' : ''}${n.result ? ' — ' + n.result : ''}`);
    for (const c of (kids.get(n.key) || []).filter((x) => x.kind === 'task').sort(byNum)) task(c, depth + 1);
  };
  const group = (g, level) => {
    L.push('', `${'#'.repeat(Math.min(level, 6))} ${g.title} (${g.key})`);
    if (g.summary) L.push('', g.summary);
    const members = (kids.get(g.key) || []).sort(byNum);
    const tasks = members.filter((x) => x.kind === 'task');
    if (tasks.length) L.push('');
    tasks.forEach((t) => task(t, 0));
    members.filter((x) => x.kind === 'group').forEach((c) => group(c, level + 1));
  };

  if (scopeKey) {
    const root = by.get(scopeKey);
    if (!root) return `No node ${scopeKey}.`;
    root.kind === 'group' ? group(root, 2) : task(root, 0);
  } else {
    const roots = nodes.filter((n) => !n.parent && (n.kind === 'group' || n.kind === 'task')).sort(byNum);
    const loose = roots.filter((n) => n.kind === 'task');
    if (loose.length) { L.push(''); loose.forEach((t) => task(t, 0)); }
    roots.filter((n) => n.kind === 'group').forEach((g) => group(g, 2));
  }

  const section = (title, items) => {
    if (!items.length) return;
    L.push('', `## ${title}`, '');
    items.forEach((n) => L.push(`- **${n.title}** (${n.key})${n.summary ? ' — ' + n.summary : ''}`));
  };
  const active = (k) => nodes.filter((n) => n.kind === k && n.status === 'active').sort(byNum);
  section('Decisions', active('decision'));
  section('Gotchas', active('gotcha'));
  section('Facts', active('fact'));
  section('Open questions', nodes.filter((n) => n.kind === 'question' && n.status !== 'done' && n.status !== 'dropped').sort(byNum));
  return L.join('\n') + '\n';
}

export function renderMermaid(nodes, scopeKey = null, maxTasks = 80) {
  const by = index(nodes);
  const kids = childrenMap(nodes);
  const inScope = (n) => {
    if (!scopeKey) return true;
    let k = n.key; const seen = new Set();
    while (k && !seen.has(k)) { if (k === scopeKey) return true; seen.add(k); k = by.get(k)?.parent ?? null; }
    return false;
  };
  const tasks = nodes.filter((n) => n.kind === 'task' && n.status !== 'dropped' && inScope(n)).sort(byNum).slice(0, maxTasks);
  const taskKeys = new Set(tasks.map((t) => t.key));
  const label = (n) => cut(n.title, 40).replace(/["\n]/g, "'");
  const nearestGroup = (n) => { let p = n.parent; const seen = new Set(); while (p && !seen.has(p)) { seen.add(p); const a = by.get(p); if (a?.kind === 'group') return a.key; p = a?.parent ?? null; } return null; };

  const L = ['flowchart LR'];
  const emitTask = (t, pad) => L.push(`${pad}${t.key}["${t.key} ${label(t)}"]:::${t.status}`);
  const emitGroup = (g, pad) => {
    const mine = tasks.filter((t) => nearestGroup(t) === g.key);
    const subs = (kids.get(g.key) || []).filter((c) => c.kind === 'group' && inScope(c));
    if (!mine.length && !subs.length) return;
    L.push(`${pad}subgraph ${g.key}["${label(g)}"]`);
    mine.forEach((t) => emitTask(t, pad + '  '));
    subs.sort(byNum).forEach((s) => emitGroup(s, pad + '  '));
    L.push(`${pad}end`);
  };

  tasks.filter((t) => !nearestGroup(t)).forEach((t) => emitTask(t, '  '));
  nodes.filter((n) => n.kind === 'group' && (!n.parent || !inScope(by.get(n.parent) ?? n) || n.key === scopeKey) && inScope(n))
    .sort(byNum).forEach((g) => { if (!g.parent || g.key === scopeKey || !by.get(g.parent) || by.get(g.parent).kind !== 'group') emitGroup(g, '  '); });
  for (const t of tasks) for (const d of t.deps) if (taskKeys.has(d)) L.push(`  ${d} --> ${t.key}`);
  L.push('  classDef done fill:#d1fae5,stroke:#059669', '  classDef doing fill:#fef3c7,stroke:#d97706', '  classDef todo fill:#f3f4f6,stroke:#9ca3af');
  return L.join('\n');
}
