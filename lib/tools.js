/**
 * lib/tools.js — the 8 `wp_*` tools. Transport-agnostic: callTool(ctx, name, args) -> string.
 * ctx = { store, project, hint, role, owner }  (one ctx per MCP session)
 *
 * Design rules: few tools (their schemas cost tokens in every session), compact text
 * replies, small reads (summaries by default), batched writes (one call per finished
 * unit of work), and server-side size limits that keep agents terse.
 */
import { WpError, KINDS, ALL_STATUS, RELS, applyOps, readyTasks, search, progress } from './graph.js';
import { renderBrief, renderNode, renderTaskContext, renderSearch, renderMarkdown, renderMermaid } from './render.js';
import { parseOutline } from './outline.js';
import { ConflictError } from './store.js';

export { WpError };

// ── tool definitions (kept deliberately short) ──────────────────────────────
const S = { type: 'string' };
const SA = { type: 'array', items: S };
const opSchema = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['add', 'set', 'done', 'drop', 'link'] },
    id: S, ref: S,
    kind: { type: 'string', enum: KINDS },
    title: S, summary: S, result: S, body: S,
    status: { type: 'string', enum: ALL_STATUS },
    parent: { type: ['string', 'null'] },
    deps: SA, tags: SA, files: SA, owner: S,
    supersedes: S,
    relates: { anyOf: [S, SA] },
    rel: { type: 'string', enum: RELS }, to: S
  },
  required: ['op']
};

export const TOOLS = [
  {
    name: 'wp_project',
    description: 'List, select or create the active project. No args = list. use:<name|id> selects (returns brief). create:<title> makes one. gates:[..] sets checks to run before marking tasks done.',
    inputSchema: { type: 'object', properties: { use: S, create: S, desc: S, gates: SA } }
  },
  {
    name: 'wp_brief',
    description: 'START HERE each session. Compact project state: doing, ready, waiting, open questions, recent decisions, gotchas (~400 tokens). Replaces reading any notes/plan md.',
    inputSchema: { type: 'object', properties: { budget: { type: 'integer', description: 'approx tokens, default 500' } } }
  },
  {
    name: 'wp_next',
    description: 'Next ready task plus the context to do it (finished deps, related decisions/gotchas, files). claim:true marks it doing.',
    inputSchema: { type: 'object', properties: { claim: { type: 'boolean' }, n: { type: 'integer' }, owner: S } }
  },
  {
    name: 'wp_get',
    description: 'Read node(s) by id. Summaries by default; full:true adds body; depth:1 adds children.',
    inputSchema: { type: 'object', properties: { id: { anyOf: [S, SA] }, full: { type: 'boolean' }, depth: { type: 'integer' } }, required: ['id'] }
  },
  {
    name: 'wp_search',
    description: 'Find tasks/memory by words (title, summary, tags, files, body). Returns id + snippet.',
    inputSchema: { type: 'object', properties: { q: S, kind: { type: 'string', enum: KINDS }, limit: { type: 'integer' } }, required: ['q'] }
  },
  {
    name: 'wp_write',
    description: 'Batch-write the graph; all-or-nothing and safe to retry. ops: add{kind,title,summary,parent,deps,tags,files,supersedes,relates,ref} | set{id,..fields} | done{id,result,files} | drop{id,result} | link{id,rel,to}. kinds: group task decision fact gotcha question. "$ref" points at a node added earlier in the batch. Keep text terse (title<=120, summary<=300). Call ONCE per finished unit of work.',
    inputSchema: { type: 'object', properties: { ops: { type: 'array', items: opSchema } }, required: ['ops'] }
  },
  {
    name: 'wp_plan',
    description: 'Import an outline as groups/tasks: "# group", "- task", indent = subtask, suffix [files: a,b] [after: t3|title]. chain:true makes siblings sequential. Re-running is safe (no duplicates).',
    inputSchema: { type: 'object', properties: { outline: S, chain: { type: 'boolean' }, under: S }, required: ['outline'] }
  },
  {
    name: 'wp_export',
    description: 'Render markdown or mermaid for humans/PRs. Never needed for agent memory.',
    inputSchema: { type: 'object', properties: { format: { type: 'string', enum: ['md', 'mermaid'] }, scope: S } }
  }
];

// ── helpers ─────────────────────────────────────────────────────────────────
const MAX_OUT = 12000;
const clip = (s) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT) + '\n…(truncated; narrow the request)' : s);
const clamp = (v, lo, hi, d) => { const n = Number.isFinite(+v) ? Math.trunc(+v) : d; return Math.min(hi, Math.max(lo, n)); };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';

function assertWrite(ctx) {
  if (ctx.role != null && ctx.role !== 'admin') throw new WpError("Forbidden: writes need the 'admin' role.");
}

async function activeProject(ctx) {
  if (ctx.project) return ctx.project;
  if (ctx.hint) {
    const p = await ctx.store.findProject(ctx.hint);
    if (!p) throw new WpError(`WAYPOINT_PROJECT='${ctx.hint}' not found. Call wp_project to list or create.`);
    return (ctx.project = p);
  }
  const all = await ctx.store.listProjects();
  if (all.length === 1) return (ctx.project = all[0]);
  throw new WpError(all.length
    ? 'No project selected. Call wp_project use:"<name>" (no args lists them).'
    : 'No projects yet. Call wp_project create:"<title>".');
}

/** load → compute (pure) → save, retrying if another agent grabbed the same key. */
async function mutate(ctx, project, compute) {
  for (let attempt = 0; ; attempt++) {
    const nodes = await ctx.store.loadNodes(project.id);
    const result = compute(nodes);
    try {
      await ctx.store.save(project.id, result);
      return result;
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      if (attempt >= 2) throw new WpError('Write conflict with another agent. Retry the same call.');
    }
  }
}

const readyHint = (nodes) => {
  const r = readyTasks(nodes).slice(0, 3).map((t) => t.key);
  return r.length ? `ready: ${r.join(', ')}` : 'ready: none';
};

// ── handlers ────────────────────────────────────────────────────────────────
const HANDLERS = {
  async wp_project(ctx, a) {
    const { store } = ctx;
    if (a.create !== undefined) {
      assertWrite(ctx);
      const title = String(a.create).trim();
      if (!title || title.length > 80) throw new WpError('create: title must be 1-80 chars');
      const base = slug(title);
      let name = base;
      for (let i = 2; await store.findProject(name); i++) name = `${base}-${i}`;
      ctx.project = await store.createProject({ name, title, description: String(a.desc ?? '').slice(0, 300) });
      return `Created '${name}' and selected it. Next: wp_plan (outline) or wp_write.`;
    }
    if (a.use !== undefined) {
      const p = await store.findProject(a.use);
      if (!p) throw new WpError(`No project '${a.use}'. wp_project (no args) lists them.`);
      ctx.project = p;
      return renderBrief(await store.loadNodes(p.id), p);
    }
    if (a.gates !== undefined) {
      assertWrite(ctx);
      if (!Array.isArray(a.gates) || a.gates.length > 8 || a.gates.some((g) => typeof g !== 'string' || !g.trim() || g.length > 40)) {
        throw new WpError('gates must be up to 8 short strings, e.g. ["lint","tests"]');
      }
      const p = await activeProject(ctx);
      const gates = a.gates.map((g) => g.trim());
      await store.updateProject(p.id, { gates });
      ctx.project = { ...p, gates };
      return `gates: ${gates.join(' · ') || '(none)'}`;
    }
    const all = (await store.listProjects()).slice(0, 20);
    if (!all.length) return 'No projects. wp_project create:"<title>".';
    const rows = [];
    for (const p of all) {
      const { total, done } = progress(await store.loadNodes(p.id));
      rows.push(`${p.id === ctx.project?.id ? '*' : ' '} ${p.name} — ${p.title} (${done}/${total})`);
    }
    return rows.join('\n');
  },

  async wp_brief(ctx, a) {
    const p = await activeProject(ctx);
    return renderBrief(await ctx.store.loadNodes(p.id), p, { budget: clamp(a.budget, 150, 2000, 500) });
  },

  async wp_next(ctx, a) {
    const p = await activeProject(ctx);
    const n = clamp(a.n, 1, 5, 1);
    const owner = String(a.owner || ctx.owner || 'agent').slice(0, 60);
    let nodes = await ctx.store.loadNodes(p.id);
    let picks = readyTasks(nodes).slice(0, n);
    if (!picks.length) return 'Nothing ready.\n' + renderBrief(nodes, p, { budget: 300 });

    if (a.claim) {
      assertWrite(ctx);
      const result = await mutate(ctx, p, (fresh) => {
        const ready = readyTasks(fresh).slice(0, n);
        if (!ready.length) throw new WpError('Nothing ready to claim (another agent may have just taken it).');
        picks = ready;
        return applyOps(fresh, ready.map((t) => ({ op: 'set', id: t.key, status: 'doing', owner })));
      });
      nodes = result.nodes;
    }
    const by = new Map(nodes.map((x) => [x.key, x]));
    const [first, ...rest] = picks.map((t) => by.get(t.key));
    return [renderTaskContext(first, nodes, p), ...rest.map((t) => `+ ${t.key} ${t.title}`)].join('\n');
  },

  async wp_get(ctx, a) {
    const p = await activeProject(ctx);
    const ids = [].concat(a.id ?? []).slice(0, 10);
    if (!ids.length) throw new WpError('id is required');
    const nodes = await ctx.store.loadNodes(p.id);
    const by = new Map(nodes.map((x) => [x.key, x]));
    return ids.map((id) => {
      const nd = by.get(id);
      return nd ? renderNode(nd, nodes, { full: !!a.full, depth: clamp(a.depth, 0, 1, 0) }) : `${id}: not found`;
    }).join('\n\n');
  },

  async wp_search(ctx, a) {
    const p = await activeProject(ctx);
    return renderSearch(search(await ctx.store.loadNodes(p.id), a.q, { kind: a.kind, limit: clamp(a.limit, 1, 20, 5) }));
  },

  async wp_write(ctx, a) {
    assertWrite(ctx);
    const p = await activeProject(ctx);
    const result = await mutate(ctx, p, (nodes) => applyOps(nodes, a.ops));
    return [...result.lines, readyHint(result.nodes)].join('\n');
  },

  async wp_plan(ctx, a) {
    assertWrite(ctx);
    const p = await activeProject(ctx);
    const ops = parseOutline(a.outline, { chain: !!a.chain, under: a.under || null });
    const result = await mutate(ctx, p, (nodes) => applyOps(nodes, ops, { maxOps: 500 }));
    const added = result.lines.filter((l) => l.startsWith('+')).length;
    const existed = result.lines.length - added;
    const head = `Imported ${added} new item${added === 1 ? '' : 's'}${existed ? `, ${existed} already existed` : ''}.`;
    const listing = result.lines.length <= 25 ? '\n' + result.lines.join('\n') : '';
    return `${head}${listing}\n${readyHint(result.nodes)}`;
  },

  async wp_export(ctx, a) {
    const p = await activeProject(ctx);
    const nodes = await ctx.store.loadNodes(p.id);
    return a.format === 'mermaid' ? renderMermaid(nodes, a.scope || null) : renderMarkdown(nodes, p, a.scope || null);
  }
};

export async function callTool(ctx, name, args = {}) {
  const fn = HANDLERS[name];
  if (!fn) throw new WpError(`Unknown tool '${name}'`);
  return clip(await fn(ctx, args || {}));
}
