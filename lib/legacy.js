/**
 * lib/legacy.js — convert a v2 Project.nodes tree (phase/milestone/file/task with
 * pending|progress|done) into wp_write ops. Pure; used by scripts/migrate.js.
 *
 * Dropped on purpose: the auto-generated boilerplate checklists ("Lint & type
 * check", ...) — those belong in project `gates`, not on every node.
 */
import { LIMITS } from './graph.js';

const STATUS = { pending: 'todo', progress: 'doing', done: 'done' };
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function convertLegacyNodes(legacy = []) {
  const byId = new Map(legacy.map((n) => [n.id, n]));
  const ordered = [];
  const state = new Map(); // id -> 1 visiting, 2 done

  // Parents before children, tolerant of cycles and missing parents.
  const visit = (n) => {
    if (state.get(n.id) === 2) return;
    if (state.get(n.id) === 1) return;
    state.set(n.id, 1);
    const p = n.parentId && byId.get(n.parentId);
    if (p) visit(p);
    state.set(n.id, 2);
    ordered.push(n);
  };
  legacy.forEach(visit);

  const emitted = new Set();
  const ops = [];
  for (const n of ordered) {
    const label = String(n.label || '').trim() || '(untitled)';
    const notes = String(n.notes || '').trim();
    const op = {
      op: 'add',
      ref: n.id,
      kind: n.type === 'phase' || n.type === 'milestone' ? 'group' : 'task',
      title: cut(label, LIMITS.title)
    };
    if (label.length > LIMITS.title) op.summary = cut(label, LIMITS.summary);
    if (n.parentId && emitted.has(n.parentId)) op.parent = '$' + n.parentId;
    if (STATUS[n.status] && STATUS[n.status] !== 'todo') op.status = STATUS[n.status];
    if (n.type === 'file' && label.length <= LIMITS.file) op.files = [label.replace(/^file:\s*/i, '')];
    if (notes) {
      if (!op.summary) op.summary = cut(notes.split('\n')[0], LIMITS.summary);
      if (notes.length > op.summary.length) op.body = cut(notes, LIMITS.body);
    }
    ops.push(op);
    emitted.add(n.id);
  }
  return ops;
}
