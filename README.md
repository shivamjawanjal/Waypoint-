# Waypoint

**Project graph + memory for coding agents.** An MCP server and an agent skill that
replace `PLAN.md` / `NOTES.md` / `TODO.md` files.

Agents that keep project state in markdown pay twice: output tokens to write the files,
input tokens to re-read them every session. Waypoint keeps the state as a graph in
MongoDB and hands agents only the slice they need:

| Instead of… | the agent does… | cost |
|---|---|---|
| reading PLAN.md + NOTES.md | `wp_brief` | ~100 tokens |
| re-reading the plan to pick work | `wp_next claim:true` | ~20–200 tokens |
| rewriting notes after a task | one `wp_write` with done + decision + follow-ups | a few lines |
| grepping old notes | `wp_search q:"…"` | 5 one-line hits |

The 8 tool definitions cost about 900 tokens in total (the previous 23-tool server was
roughly 3.3k), and the size limits on titles/summaries keep agents terse.

## How it models a project

A flat graph of nodes with short ids (`t12`, `d3`):

- **Work:** `group`, `task`, `question` — status `todo | doing | done | dropped`
- **Memory:** `decision`, `fact`, `gotcha` — status `active | superseded`
- **Edges:** `parent` (hierarchy), `deps` (must finish first), `relates`, `supersedes`

`wp_next` returns the first task whose dependencies are done, plus those dependencies'
results, the related decisions/gotchas (linked, same group, same files, same tags) and
the files involved. Project-level `gates` (e.g. `lint`, `tests`) are shown with every
task instead of being copied onto each one.

## Tools

| Tool | Purpose |
|---|---|
| `wp_project` | list / `use` / `create` a project; set `gates` |
| `wp_brief` | session start: doing, ready, waiting, open questions, decisions, gotchas |
| `wp_next` | next ready task with its context; `claim:true` marks it `doing` |
| `wp_get` | read nodes by id (`full:true` adds body, `depth:1` adds children) |
| `wp_search` | find tasks/memory by words |
| `wp_write` | batched, all-or-nothing, retry-safe writes: `add` `set` `done` `drop` `link` |
| `wp_plan` | import an outline (`# group`, `- task`, `[files: …]`, `[after: …]`) |
| `wp_export` | render markdown or mermaid for humans — never needed for agent memory |

## Setup

```bash
npm install
cp .env.example .env        # set MONGODB_URI (Atlas) — and JWT_SECRET for the web server
npm test                    # no database needed
```

### Connect a project to Waypoint

From the project whose agents should use it:

```bash
node /path/to/waypoint/bin/init.js --project my-app      # add --dry-run to preview
```

This merges (never overwrites) into the project:

- `.mcp.json` and `opencode.json` — the Waypoint MCP server (no secrets; it reads
  `MONGODB_URI` from Waypoint's own `.env`)
- `.claude/skills/waypoint/SKILL.md` — the agent skill
- `.claude/settings.json` — a `SessionStart` hook that injects the brief, so the agent
  starts with project state already in context
- `AGENTS.md` (and `CLAUDE.md` if present) — a short pointer block

Restart the agent, then once: `wp_project create:"my-app"`.

Other MCP clients (Claude Desktop, Cursor, …): add a stdio server running
`node /absolute/path/to/mcp-stdio.js` with `WAYPOINT_PROJECT=<name>` in its environment.

## Migrating existing projects

Projects created in the old web UI keep their node tree in `Project.nodes`. Copy them
into the graph (safe to re-run; the old data is untouched):

```bash
node scripts/migrate.js            # dry run
node scripts/migrate.js --apply
```

Auto-generated per-task checklists are dropped (use `wp_project gates:[…]` instead), and
the old `requirements.md` / `notes.md` workspace files are not imported — record what still
matters as `decision` / `fact` nodes.

## Remote access (SSE)

`npm start` also serves the MCP server over SSE at `/mcp/sse` and `/mcp/messages`
(for remote or hosted agents). Every request needs a Waypoint JWT (`?token=` or
`Authorization: Bearer`). Any valid user can read; writes need the `admin` role. Each SSE
connection gets its own server instance and project selection.

## Web UI (legacy)

`npm start` → http://localhost:5000 still serves the original UI: paste an AI-generated plan,
get a mind map with status and notes, stored in Atlas. It works on the old `Project.nodes`
data and does not yet show the new graph/memory; agents' `wp_*` writes will not appear there
until the UI is updated. The server-side LangGraph supervisor (`agent/graph.js`, Gemini/Groq)
likewise still operates on the old node tree.

## Deploying

Set `MONGODB_URI`, `JWT_SECRET` (required when `NODE_ENV=production`) and `PORT`, then
`npm start` (Render, Railway, a VPS) or use `vercel.json`. SSE long-lived connections may not
suit serverless platforms; for local agents the stdio server is the simplest option.

## Tests

`npm test` runs unit tests for the graph engine, outline parser, tools, installer and
migration, plus end-to-end MCP round-trips over the SDK's in-memory transport and over
real SSE connections (including the admin-only-writes rule). The
MongoDB layer (`lib/mongoStore.js`) is a thin adapter over the same interface; the tests
use an in-memory store, so verify the Atlas path once with your own database
(see "First run" below).

## First run against Atlas (2 minutes)

```bash
node mcp-stdio.js     # should print: Waypoint MCP (stdio) ready
```

then from your agent: `wp_project create:"smoke"` → `wp_plan outline:"- a\n- b [after: a]"`
→ `wp_next claim:true` → `wp_write ops:[{"op":"done","id":"t1"}]` → `wp_brief`.
