/**
 * lib/outline.js — tiny, deterministic outline → ops parser for wp_plan.
 * No LLM call. An agent writes ~1 line per task instead of a plan document.
 *
 *   # Group                       → group (more # = nested group)
 *   - Task [files: a.js, b.js]    → task; indent a bullet to make a subtask
 *   - Task [after: t3, Other task]→ depends on node id or an earlier title (substring)
 *   - [x] Task                    → already done
 *   plain text under an item      → that item's summary
 */
import { WpError, LIMITS } from './graph.js';

const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const KEY_RE = /^[gtdfxq]\d+$/;

export function parseOutline(text, { chain = false, under = null } = {}) {
  const lines = String(text ?? '').replace(/\r/g, '').replace(/\t/g, '  ').split('\n');
  const ops = [];
  const titles = []; // { lower, ref } of items defined so far, for [after: title]
  const groupStack = []; // { level, ref }
  let bulletStack = []; // { indent, ref }
  const lastSibling = new Map(); // parent ref|'root' -> ref of last task (for chain)
  let last = null;
  let inFence = false;
  let n = 0;

  const makeOp = (kind, rawTitle, parent) => {
    const ref = `n${++n}`;
    let title = rawTitle.trim();
    let summary = '';
    if (title.length > LIMITS.title) { summary = cut(title, LIMITS.summary); title = cut(title, LIMITS.title); }
    const op = { op: 'add', ref, kind, title };
    if (summary) op.summary = summary;
    if (parent) op.parent = parent;
    ops.push(op);
    titles.push({ lower: title.toLowerCase(), ref });
    last = op;
    return op;
  };

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    if (/^\s*```/.test(raw)) { inFence = !inFence; return; }
    if (inFence || !raw.trim()) return;

    const heading = raw.match(/^(#{1,6})\s+(.*\S)\s*$/);
    if (heading) {
      const level = heading[1].length;
      while (groupStack.length && groupStack[groupStack.length - 1].level >= level) groupStack.pop();
      const parent = groupStack.length ? '$' + groupStack[groupStack.length - 1].ref : under;
      const op = makeOp('group', heading[2].replace(/:\s*$/, ''), parent);
      groupStack.push({ level, ref: op.ref });
      bulletStack = [];
      return;
    }

    const bullet = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*\S)\s*$/);
    if (bullet) {
      const indent = bullet[1].length;
      while (bulletStack.length && bulletStack[bulletStack.length - 1].indent >= indent) bulletStack.pop();
      const parent = bulletStack.length
        ? '$' + bulletStack[bulletStack.length - 1].ref
        : groupStack.length ? '$' + groupStack[groupStack.length - 1].ref : under;

      let text = bullet[3];
      let status = null;
      const box = text.match(/^\[([ xX])\]\s*(.*)$/);
      if (box) { status = box[1].toLowerCase() === 'x' ? 'done' : null; text = box[2]; }

      const tags = {};
      let m;
      while ((m = text.match(/\s*\[(files|tags|after):\s*([^\]]*)\]\s*$/i))) {
        tags[m[1].toLowerCase()] = m[2].split(',').map((s) => s.trim()).filter(Boolean);
        text = text.slice(0, m.index);
      }
      if (!text.trim()) throw new WpError(`outline line ${lineNo}: empty task title`);

      const op = makeOp('task', text, parent);
      if (status) op.status = status;
      if (tags.files?.length) op.files = tags.files;
      if (tags.tags?.length) op.tags = tags.tags;

      const deps = [];
      for (const tok of tags.after || []) {
        if (KEY_RE.test(tok)) { deps.push(tok); continue; }
        const lower = tok.toLowerCase();
        const earlier = titles.slice(0, -1);
        const hit = earlier.find((t) => t.lower === lower) || earlier.find((t) => t.lower.includes(lower));
        if (!hit) throw new WpError(`outline line ${lineNo}: [after: ${tok}] matches no earlier item`);
        deps.push('$' + hit.ref);
      }
      if (chain) {
        const pk = parent || 'root';
        const prev = lastSibling.get(pk);
        if (prev && !deps.includes('$' + prev)) deps.push('$' + prev);
        lastSibling.set(pk, op.ref);
      }
      if (deps.length) op.deps = deps;
      bulletStack.push({ indent, ref: op.ref });
      return;
    }

    // Plain text → summary of the item above (kept short).
    if (last) {
      const t = raw.trim().replace(/^>\s*/, '');
      const joined = last.summary ? `${last.summary} ${t}` : t;
      if (joined.length <= LIMITS.summary) last.summary = joined;
    }
  });

  if (!ops.length) throw new WpError('outline has no headings or bullets (use "# Group" and "- task")');
  return ops;
}
