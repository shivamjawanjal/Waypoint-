---
name: waypoint
description: Use for any project that has the Waypoint MCP server (wp_* tools). Read project state at the start of a session, track tasks, and record decisions and gotchas in Waypoint instead of writing PLAN.md, NOTES.md, TODO.md or similar markdown files.
---

# Waypoint — project graph + memory

Waypoint holds this project's tasks and memory as a graph in a database. It replaces
PLAN/NOTES/TODO/DECISIONS markdown files: writing those costs output tokens, and
re-reading them costs input tokens every session.

## Every session
1. `wp_brief` first (skip if a "[Waypoint project memory …]" block is already in context).
2. `wp_next claim:true` to take the next ready task. It returns the task plus finished
   dependencies, related decisions/gotchas and files — usually all you need.
3. Need more? `wp_get id:"t5"` (add `full:true` for the body) or `wp_search q:"…"`.
   Search before asking the user something that may already be decided.

## While working
- Make **one `wp_write` call per finished unit of work**, not one per thought.
  Batch everything: done + result, new decisions/gotchas, follow-up tasks.
- Run the project's GATES (shown in brief/next) before marking a task done.
- Plan large work with `wp_plan`: an outline, one line per task.
  ```
  # Auth
  - JWT middleware [files: middleware/auth.js]
  - Refresh tokens [after: JWT middleware]
  ```

## What to record (and what not to)
Record only what **cannot be recovered from the code or git history**:

| kind | use for | example |
|---|---|---|
| `decision` | a choice and its reason | "HS256 not RS256 — single service" |
| `gotcha` | a trap that will bite again | "login.js caches the user; invalidate on role change" |
| `fact` | non-obvious project truth | "prod DB is on Atlas M0, 512MB cap" |
| `question` | blocked on the user | "Do we need refresh-token rotation?" |

Do **not** record: what a diff already shows, step-by-step narration, file contents,
or anything you can read from the repo. If a decision is replaced, add the new one with
`supersedes:"d3"` instead of editing history.

## Writing style
- `title` ≤ 120 chars, `summary` ≤ 300, `result` ≤ 300. The server rejects longer text on
  purpose: say it in one line. Put long detail in `body` only when it truly helps later.
- Use `$ref` to link nodes created in the same batch:
  `{"op":"add","ref":"a","title":"…"}` then `{"op":"add","title":"…","deps":["$a"]}`.

## Example: finishing a task
```json
{"ops":[
 {"op":"done","id":"t12","result":"HS256 middleware + tests","files":["middleware/auth.js"]},
 {"op":"add","kind":"decision","title":"HS256 not RS256","summary":"single service, no key distribution","relates":"t12"},
 {"op":"add","kind":"gotcha","title":"JWT_SECRET must be set in prod","files":["middleware/auth.js"]},
 {"op":"add","title":"Token blacklist","parent":"g1","deps":["t12"]}
]}
```

## Rules
- Never create PLAN.md / NOTES.md / TODO.md / DECISIONS.md. If a human needs a document,
  `wp_export` renders one (markdown or mermaid) on demand.
- If `wp_*` tools are unavailable, say so and ask the user before falling back to md files.
- Don't re-read the whole graph. `wp_brief` and `wp_next` are the compact views.
