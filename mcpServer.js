import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOLS, callTool, WpError } from './lib/tools.js';

const INSTRUCTIONS =
  'Waypoint = this project\'s task graph + memory. Start each session with wp_brief. ' +
  'Record progress, decisions and gotchas with ONE wp_write per finished unit of work. ' +
  'Do not create PLAN/NOTES/TODO markdown files; use wp_export if a human needs a doc.';

/**
 * One server instance PER SESSION (stdio: one; SSE: one per connection).
 * The MCP SDK's Server holds a single transport, so sharing one instance across
 * SSE clients would cross their wires. Per-session also keeps the selected
 * project private to each session.
 *
 * @param {{ store: object, hint?: string }} opts
 */
export function createWaypointServer({ store, hint = process.env.WAYPOINT_PROJECT, owner = process.env.WAYPOINT_AGENT } = {}) {
  const server = new Server(
    { name: 'waypoint', version: '4.0.0' },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  );
  const ctx = { store, project: null, hint: hint || null, role: null, owner: owner || 'agent' };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    // stdio (local, trusted) has no auth info. Remote (SSE) sessions must carry a JWT:
    // any role may read, writes need 'admin' (enforced in lib/tools.js via ctx.role).
    const remote = !!(extra && (extra.requestInfo || extra.authInfo));
    if (remote) {
      if (!extra.authInfo) return { isError: true, content: [{ type: 'text', text: 'Error: authentication required' }] };
      ctx.role = extra.authInfo.role || 'user';
    }
    try {
      return { content: [{ type: 'text', text: await callTool(ctx, name, args) }] };
    } catch (err) {
      const msg = err instanceof WpError ? err.message : `internal error: ${err.message}`;
      return { isError: true, content: [{ type: 'text', text: `Error: ${msg}` }] };
    }
  });

  return server;
}

export default createWaypointServer;
