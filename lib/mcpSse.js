/**
 * lib/mcpSse.js — remote MCP over SSE (/mcp/sse + /mcp/messages), mounted on an Express app.
 * Every request needs a Waypoint JWT (Authorization: Bearer … or ?token=…).
 * Any valid user can read; writes need the 'admin' role (enforced in mcpServer.js).
 * Each SSE connection gets its own MCP server instance, and only the user who opened a
 * session may post to it.
 */
import jwt from 'jsonwebtoken';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createWaypointServer } from '../mcpServer.js';

export function mountMcpSse(app, { store, jwtSecret }) {
  const sessions = new Map(); // sessionId -> { transport, userId }

  const authenticate = (req, res, next) => {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim()
      : typeof req.query.token === 'string' ? req.query.token.trim() : null;
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    try {
      const decoded = jwt.verify(token, jwtSecret);
      req.user = decoded;
      req.auth = decoded; // the MCP SDK forwards this as extra.authInfo
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired JWT token' });
    }
  };

  app.get('/mcp/sse', authenticate, async (req, res) => {
    const transport = new SSEServerTransport('/mcp/messages', res);
    const mcp = createWaypointServer({ store, owner: req.user.name || req.user.userId });
    sessions.set(transport.sessionId, { transport, userId: req.user.userId });
    res.on('close', () => {
      sessions.delete(transport.sessionId);
      mcp.close().catch(() => {});
    });
    await mcp.connect(transport);
  });

  app.post('/mcp/messages', authenticate, async (req, res) => {
    const s = sessions.get(String(req.query.sessionId));
    if (!s) return res.status(400).send('Session not found');
    if (s.userId !== req.user.userId) return res.status(403).send('Session belongs to another user');
    await s.transport.handlePostMessage(req, res, req.body);
  });

  return { sessions };
}
