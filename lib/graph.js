/**
 * lib/graph.js — pure project-graph logic. No DB, no I/O, fully unit-testable.
 *
 * A project is a flat list of nodes. Each node is one of:
 *   work   : group | task | question   (status: todo | doing | done | dropped)
 *   memory : decision | fact | gotcha  (status: active | superseded)
 * Edges live on the node: `parent` (hierarchy), `deps` (must finish first),
 * `links` (relates / supersedes). Keys are short ("t12", "d3") to save tokens.
 */

export class WpError extends Error {}

export const KINDS = ['group', 'task', 'decision', 'fact', 'gotcha', 'question'];
export const PREFIX = { group: 'g', task: 't', decision: 'd', fact: 'f', gotcha: 'x', question: 'q' };
export const WORK_KINDS = ['group', 'task', 'question'];
export const MEMORY_KINDS = ['decision', 'fact', 'gotcha'];
export const WORK_STATUS = ['todo', 'doing', 'done', 'dropped'];
export const MEMORY_STATUS = ['active', 'superseded'];
export const ALL_STATUS = [...WORK_STATUS, ...MEMORY_STATUS];
export const RELS = ['relates', 'supersedes'];

export const LIMITS = {
  title: 120, summary: 300, result: 300, body: 4000,
  tags: 8, tag: 30, files: 12, file: 200, deps: 12, owner: 60, ops: 50
};

const KEY_RE = /^[gtdfxq]\d+$/;

export const isWork = (n) => WORK_KINDS.includes(n.kind);
export const isMemory = (n) => MEMORY_KINDS.includes(n.kind);
export const num = (key) => parseInt(String(key).slice(1), 10) || 0;
export const byNum = (a, b) => num(a.key) - num(b.key);
export const index = (nodes) => new Map(nodes.map((n) => [n.key, n]));

export function newNode(kind, key) {
  return {
    key, kind, title: '', summary: '', result: '', body: '',
    status: WORK_KINDS.includes(kind) ? 'todo' : 'active',
    parent: null, deps: [], links: [], tags: [], files: [], owner: '', doneAt: null
  };
}

/** Allocates the next free key per kind, e.g. t13. Race-safe via the unique index + retry. */
export function keyAllocator(nodes) {
  const max = {};
  for (const n of nodes) max[n.key[0]] = Math.max(max[n.key[0]] || 0, num(n.key));
  return (kind) => {
    const p = PREFIX[kind];
    max[p] = (max[p] || 0) + 1;
    return p + max[p];
  };
}

// ── validation helpers ──────────────────────────────────────────────────────
function str(v, max, field, { required = false } = {}) {
  if (v === undefined || v === null) {
    if (required) throw new WpError(`${field} is required`);
    return '';
  }
  if (typeof v !== 'string') throw new WpError(`${field} must be a string`);
  const s = v.trim();
  if (required && !s) throw new WpError(`${field} is required`);
  if (s.length > max) {
    throw new WpError(`${field} is ${s.length} chars (max ${max}). Shorten it: memory is for terse facts, not prose.`);
  }
  return s;
}

function list(v, maxItems, maxLen, field) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new WpError(`${field} must be an array of strings`);
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string' || !x.trim()) throw new WpError(`${field} must contain non-empty strings`);
    const s = x.trim();
    if (s.length > maxLen) throw new WpError(`${field} item too long (max ${maxLen}): ${s.slice(0, 20)}…`);
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > maxItems) throw new WpError(`${field} has ${out.length} items (max ${maxItems})`);
  return out;
}

function setStatus(n, status, now) {
  const allowed = isWork(n) ? WORK_STATUS : MEMORY_STATUS;
  if (!allowed.includes(status)) {
    throw new WpError(`status '${status}' invalid for ${n.kind} (use ${allowed.join('|')})`);
  }
  n.status = status;
  n.doneAt = status === 'done' ? now : null;
}

function isDescendant(cur, ancestorKey, nodeKey) {
  const seen = new Set();
  let k = nodeKey;
  while (k && !seen.has(k)) {
    if (k === ancestorKey) return true;
    seen.add(k);
    k = cur.get(k)?.parent ?? null;
  }
  return false;
}

function hasDepCycle(cur, start) {
  const seen = new Set();
  const stack = [...(cur.get(start)?.deps ?? [])];
  while (stack.length) {
    const k = stack.pop();
    if (k === start) return true;
    if (seen.has(k)) continue;
    seen.add(k);
    stack.push(...(cur.get(k)?.deps ?? []));
  }
  return false;
}

// ── ops ─────────────────────────────────────────────────────────────────────
const ALLOWED = {
  add: ['ref', 'kind', 'title', 'summary', 'result', 'body', 'status', 'parent', 'deps', 'tags', 'files', 'supersedes', 'relates'],
  set: ['id', 'title', 'summary', 'result', 'body', 'status', 'parent', 'deps', 'tags', 'files', 'owner'],
  done: ['id', 'result', 'files'],
  drop: ['id', 'result'],
  link: ['id', 'rel', 'to']
};
const DIFF_FIELDS = ['title', 'summary', 'result', 'body', 'status', 'parent', 'deps', 'links', 'tags', 'files', 'owner', 'doneAt'];

/**
 * Apply a batch of ops to a node list. All-or-nothing: any invalid op throws and
 * nothing is returned. Retrying the same batch is safe (add is de-duplicated by
 * kind+title+parent; set/done/drop/link are idempotent).
 *
 * @returns {{ creates: object[], updates: {key:string,set:object}[], lines: string[], refs: object, nodes: object[] }}
 */
export function applyOps(nodes, ops, { now = new Date(), maxOps = LIMITS.ops } = {}) {
  if (!Array.isArray(ops) || ops.length === 0) throw new WpError('ops must be a non-empty array');
  if (ops.length > maxOps) throw new WpError(`too many ops (${ops.length}, max ${maxOps}); split the batch`);

  const orig = index(nodes);
  const cur = new Map(nodes.map((n) => [n.key, structuredClone(n)]));
  const created = [];
  const refs = new Map();
  const alloc = keyAllocator(nodes);
  const lines = [];

  const resolve = (v, field) => {
    if (typeof v !== 'string') return v;
    if (v.startsWith('$')) {
      const k = refs.get(v.slice(1));
      if (!k) throw new WpError(`${field}: unknown ref ${v} (it must be added earlier in the same batch)`);
      return k;
    }
    return v;
  };
  const need = (key, field = 'id') => {
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new WpError(`${field}: '${key}' is not a node id (like t12)`);
    const n = cur.get(key);
    if (!n) throw new WpError(`${field}: no node '${key}'`);
    return n;
  };
  const checkParent = (key, selfKey = null) => {
    const p = need(key, 'parent');
    if (p.kind !== 'group' && p.kind !== 'task') throw new WpError(`parent: '${key}' is a ${p.kind}; parents must be group or task`);
    if (selfKey && isDescendant(cur, selfKey, key)) throw new WpError(`parent: would create a cycle (${selfKey} ↔ ${key})`);
  };
  const resolveDeps = (self, raw) => {
    const deps = list(raw, LIMITS.deps, 12, 'deps').map((d) => resolve(d, 'deps'));
    for (const d of deps) {
      const dn = need(d, 'deps');
      if (!isWork(dn)) throw new WpError(`deps: '${d}' is a ${dn.kind}; only group/task/question can be dependencies`);
      if (self && (d === self.key || isDescendant(cur, d, self.key))) {
        throw new WpError(`deps: ${self.key} cannot depend on itself or its own parent (${d})`);
      }
    }
    return deps;
  };

  ops.forEach((op, i) => {
    try {
      if (!op || typeof op !== 'object') throw new WpError('each op must be an object');
      const allowed = ALLOWED[op.op];
      if (!allowed) throw new WpError(`unknown op '${op.op}' (use add|set|done|drop|link)`);
      for (const k of Object.keys(op)) {
        if (k !== 'op' && !allowed.includes(k)) {
          throw new WpError(`'${op.op}' has no field '${k}' (allowed: ${allowed.join(', ')})`);
        }
      }

      switch (op.op) {
        case 'add': {
          const kind = op.kind ?? 'task';
          if (!KINDS.includes(kind)) throw new WpError(`kind '${kind}' invalid (use ${KINDS.join('|')})`);
          const title = str(op.title, LIMITS.title, 'title', { required: true });
          const parent = op.parent == null ? null : resolve(op.parent, 'parent');
          if (parent) checkParent(parent);

          const dupe = [...cur.values()].find((n) =>
            n.kind === kind && n.parent === parent && n.title.toLowerCase() === title.toLowerCase() &&
            n.status !== 'dropped' && n.status !== 'superseded');
          if (dupe) {
            if (op.ref) refs.set(op.ref, dupe.key);
            lines.push(`=${dupe.key} ${dupe.title} (already exists)`);
            break;
          }

          const n = newNode(kind, alloc(kind));
          n.title = title;
          n.summary = str(op.summary, LIMITS.summary, 'summary');
          n.result = str(op.result, LIMITS.result, 'result');
          n.body = str(op.body, LIMITS.body, 'body');
          if (op.status !== undefined) setStatus(n, op.status, now);
          n.parent = parent;
          n.deps = resolveDeps(n, op.deps);
          n.tags = list(op.tags, LIMITS.tags, LIMITS.tag, 'tags');
          n.files = list(op.files, LIMITS.files, LIMITS.file, 'files');

          if (op.supersedes !== undefined) {
            const old = need(resolve(op.supersedes, 'supersedes'), 'supersedes');
            if (isWork(old)) throw new WpError(`supersedes: '${old.key}' is a ${old.kind}; only decision/fact/gotcha can be superseded`);
            old.status = 'superseded';
            n.links.push({ rel: 'supersedes', to: old.key });
          }
          if (op.relates !== undefined) {
            for (const r of [].concat(op.relates)) {
              const t = need(resolve(r, 'relates'), 'relates');
              if (!n.links.some((l) => l.rel === 'relates' && l.to === t.key)) n.links.push({ rel: 'relates', to: t.key });
            }
          }
          cur.set(n.key, n);
          created.push(n.key);
          if (op.ref) refs.set(op.ref, n.key);
          lines.push(`+${n.key} ${n.title}`);
          break;
        }

        case 'set': {
          const n = need(resolve(op.id, 'id'));
          if ('title' in op) n.title = str(op.title, LIMITS.title, 'title', { required: true });
          if ('summary' in op) n.summary = str(op.summary, LIMITS.summary, 'summary');
          if ('result' in op) n.result = str(op.result, LIMITS.result, 'result');
          if ('body' in op) n.body = str(op.body, LIMITS.body, 'body');
          if ('status' in op) setStatus(n, op.status, now);
          if ('parent' in op) {
            const p = op.parent === null ? null : resolve(op.parent, 'parent');
            if (p) checkParent(p, n.key);
            n.parent = p;
          }
          if ('deps' in op) {
            n.deps = resolveDeps(n, op.deps);
            if (hasDepCycle(cur, n.key)) throw new WpError(`deps: would create a dependency cycle at ${n.key}`);
          }
          if ('tags' in op) n.tags = list(op.tags, LIMITS.tags, LIMITS.tag, 'tags');
          if ('files' in op) n.files = list(op.files, LIMITS.files, LIMITS.file, 'files');
          if ('owner' in op) n.owner = str(op.owner, LIMITS.owner, 'owner');
          lines.push(`~${n.key}`);
          break;
        }

        case 'done': {
          const n = need(resolve(op.id, 'id'));
          if (!isWork(n)) throw new WpError(`${n.key} is a ${n.kind}; only group/task/question can be done`);
          setStatus(n, 'done', now);
          if ('result' in op) n.result = str(op.result, LIMITS.result, 'result');
          if (op.files !== undefined) {
            n.files = list([...n.files, ...list(op.files, LIMITS.files, LIMITS.file, 'files')], LIMITS.files, LIMITS.file, 'files');
          }
          lines.push(`✓${n.key}`);
          break;
        }

        case 'drop': {
          const n = need(resolve(op.id, 'id'));
          setStatus(n, isWork(n) ? 'dropped' : 'superseded', now);
          if ('result' in op) n.result = str(op.result, LIMITS.result, 'result');
          lines.push(`-${n.key}`);
          break;
        }

        case 'link': {
          const n = need(resolve(op.id, 'id'));
          if (!RELS.includes(op.rel)) throw new WpError(`rel '${op.rel}' invalid (use ${RELS.join('|')})`);
          const t = need(resolve(op.to, 'to'), 'to');
          if (op.rel === 'supersedes') {
            if (isWork(t)) throw new WpError(`supersedes: '${t.key}' is a ${t.kind}; only decision/fact/gotcha can be superseded`);
            t.status = 'superseded';
          }
          if (!n.links.some((l) => l.rel === op.rel && l.to === t.key)) n.links.push({ rel: op.rel, to: t.key });
          lines.push(`~${n.key} ${op.rel} ${t.key}`);
          break;
        }
      }
    } catch (e) {
      if (e instanceof WpError) throw new WpError(`op ${i} (${op?.op ?? '?'}): ${e.message}`);
      throw e;
    }
  });

  const creates = created.map((k) => cur.get(k));
  const updates = [];
  for (const [key, n] of cur) {
    if (created.includes(key)) continue;
    const o = orig.get(key);
    const set = {};
    for (const f of DIFF_FIELDS) if (JSON.stringify(n[f]) !== JSON.stringify(o[f])) set[f] = n[f];
    if (Object.keys(set).length) updates.push({ key, set });
  }
  return { creates, updates, lines, refs: Object.fromEntries(refs), nodes: [...cur.values()] };
}

// ── queries ─────────────────────────────────────────────────────────────────
const closed = (n) => n.status === 'done' || n.status === 'dropped';

export function childrenMap(nodes) {
  const m = new Map();
  for (const n of nodes) if (n.parent) {
    if (!m.has(n.parent)) m.set(n.parent, []);
    m.get(n.parent).push(n);
  }
  return m;
}

/** Unmet deps of a node and all its ancestors; `dropped` if an ancestor was dropped. */
function gate(n, by) {
  const waiting = new Set();
  let dropped = false;
  const add = (x) => { for (const k of x.deps) { const d = by.get(k); if (d && !closed(d)) waiting.add(k); } };
  add(n);
  const seen = new Set();
  let p = n.parent;
  while (p && !seen.has(p)) {
    seen.add(p);
    const a = by.get(p);
    if (!a) break;
    if (a.status === 'dropped') dropped = true;
    add(a);
    p = a.parent;
  }
  return { waiting: [...waiting], dropped };
}

const hasOpenChildTask = (n, kids) => (kids.get(n.key) || []).some((c) => c.kind === 'task' && !closed(c));

export function readyTasks(nodes) {
  const by = index(nodes), kids = childrenMap(nodes);
  return nodes
    .filter((n) => n.kind === 'task' && n.status === 'todo' && !hasOpenChildTask(n, kids))
    .filter((n) => { const g = gate(n, by); return !g.dropped && g.waiting.length === 0; })
    .sort(byNum);
}

export function blockedTasks(nodes) {
  const by = index(nodes), kids = childrenMap(nodes);
  const out = [];
  for (const n of nodes.slice().sort(byNum)) {
    if (n.kind !== 'task' || n.status !== 'todo' || hasOpenChildTask(n, kids)) continue;
    const g = gate(n, by);
    if (!g.dropped && g.waiting.length) out.push({ node: n, waiting: g.waiting });
  }
  return out;
}

export function progress(nodes) {
  const tasks = nodes.filter((n) => n.kind === 'task' && n.status !== 'dropped');
  return { total: tasks.length, done: tasks.filter((n) => n.status === 'done').length };
}

/** Memory (decision/fact/gotcha) and open questions relevant to a node. */
export function related(node, nodes, cap = 5) {
  const by = index(nodes);
  const ancestors = new Set();
  let p = node.parent;
  while (p && !ancestors.has(p)) { ancestors.add(p); p = by.get(p)?.parent ?? null; }
  const score = new Map();
  const bump = (k, v) => score.set(k, (score.get(k) || 0) + v);

  for (const m of nodes) {
    if (m.key === node.key || m.status === 'superseded' || m.status === 'dropped' || m.status === 'done') continue;
    const memoryOrQuestion = isMemory(m) || m.kind === 'question';
    if (!memoryOrQuestion) continue;
    if (m.links.some((l) => l.to === node.key) || node.links.some((l) => l.to === m.key)) bump(m.key, 4);
    if (m.parent === node.key) bump(m.key, 3);
    else if (m.parent && ancestors.has(m.parent)) bump(m.key, 2);
    if (m.files.some((f) => node.files.includes(f))) bump(m.key, 2);
    if (m.tags.some((t) => node.tags.includes(t))) bump(m.key, 1);
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || num(b[0]) - num(a[0]))
    .slice(0, cap)
    .map(([k]) => by.get(k));
}

export function search(nodes, q, { kind, limit = 5 } = {}) {
  const terms = String(q || '').toLowerCase().split(/[^a-z0-9_./-]+/).filter((t) => t.length > 1);
  if (!terms.length) throw new WpError('q needs at least one word');
  const W = [['title', 3], ['tags', 2], ['files', 2], ['summary', 2], ['result', 1], ['body', 1]];
  const hits = [];
  for (const n of nodes) {
    if (kind && n.kind !== kind) continue;
    if (n.status === 'dropped' || n.status === 'superseded') continue;
    let s = 0;
    for (const t of terms) {
      for (const [f, w] of W) {
        const v = Array.isArray(n[f]) ? n[f].join(' ') : n[f] || '';
        if (v.toLowerCase().includes(t)) { s += w; break; }
      }
    }
    if (s > 0) hits.push([n, s]);
  }
  hits.sort((a, b) => b[1] - a[1] || num(b[0].key) - num(a[0].key));
  return hits.slice(0, Math.min(Math.max(1, limit), 20)).map(([n]) => n);
}
