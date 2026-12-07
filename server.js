import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';

import Project from './models/Project.js';
import User from './models/User.js';
import AgentRun from './models/AgentRun.js';
import Skill from './models/Skill.js';
import OKFDocument from './models/OKFDocument.js';

import { authenticate, requireRole, JWT_SECRET } from './middleware/auth.js';
import { createWaypointServer } from './mcpServer.js';
import { MongoStore } from './lib/mongoStore.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';

import { runAgentOrchestrator, resumeAgentRun, agentEvents } from './agent/graph.js';
import { listInstalledSkills } from './agent/skillRouter.js';
import { readAllOKFDocuments } from './agent/okf/reader.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error('Missing MONGODB_URI. Copy .env.example to .env and fill in your Atlas connection string.');
  process.exit(1);
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- Auth routes ----

app.get('/api/auth/status', async (req, res) => {
  try {
    const count = await User.countDocuments();
    res.json({
      needsSetup: count === 0,
      inviteCodeEnabled: !!process.env.INVITE_CODE
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/setup', async (req, res) => {
  try {
    const count = await User.countDocuments();
    if (count > 0) return res.status(400).json({ error: 'Admin already exists' });

    const { userId, name, password } = req.body;
    if (!userId || !name || !password) return res.status(400).json({ error: 'userId, name, and password are required' });
    if (password.length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters' });

    const user = await User.create({ userId: userId.trim(), name: name.trim(), role: 'admin', password });
    const token = jwt.sign({ userId: user.userId, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ token, user: { userId: user.userId, name: user.name, role: user.role } });
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: 'User ID already taken' });
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/signup', async (req, res) => {
  try {
    const inviteCodeConfig = process.env.INVITE_CODE;
    if (!inviteCodeConfig) {
      return res.status(403).json({ error: 'Self-registration is disabled (no invite code configured).' });
    }

    const { userId, name, password, inviteCode } = req.body;
    if (!userId || !name || !password || !inviteCode) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    if (inviteCode.trim() !== inviteCodeConfig.trim()) {
      return res.status(400).json({ error: 'Invalid invite code' });
    }

    const user = await User.create({ userId: userId.trim(), name: name.trim(), role: 'user', password });
    const token = jwt.sign({ userId: user.userId, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ token, user: { userId: user.userId, name: user.name, role: user.role } });
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: 'User ID already taken' });
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { userId, password } = req.body;
    if (!userId || !password) return res.status(400).json({ error: 'userId and password are required' });

    const user = await User.findOne({ userId: userId.trim() });
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });

    const match = await user.comparePassword(password);
    if (!match) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign({ userId: user.userId, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { userId: user.userId, name: user.name, role: user.role } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- User management (admin only) ----

app.get('/api/users', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const users = await User.find().select('-password').sort({ createdAt: -1 });
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { userId, name, role, password } = req.body;
    if (!userId || !name || !password) return res.status(400).json({ error: 'userId, name, and password are required' });

    const user = await User.create({
      userId: userId.trim(),
      name: name.trim(),
      role: role === 'admin' ? 'admin' : 'user',
      password
    });
    res.status(201).json({ userId: user.userId, name: user.name, role: user.role });
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: 'User ID already taken' });
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/users/:userId', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const target = await User.findOne({ userId: req.params.userId });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'admin') {
      const adminCount = await User.countDocuments({ role: 'admin' });
      if (adminCount <= 1) return res.status(400).json({ error: 'Cannot delete the last admin' });
    }
    await User.deleteOne({ userId: req.params.userId });
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Project routes ----

app.get('/api/projects', authenticate, async (req, res) => {
  try {
    const projects = await Project.find().sort({ createdAt: -1 });
    res.json(projects);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/projects/:id', authenticate, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Not found' });
    res.json(project);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const project = await Project.create(req.body);
    res.status(201).json(project);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/projects/:id', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const updated = await Project.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!updated) return res.status(404).json({ error: 'Not found' });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/projects/:id', authenticate, requireRole('admin'), async (req, res) => {
  try {
    await Project.findByIdAndDelete(req.params.id);
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── AGENT ORCHESTRATION ROUTES ───────────────────────────────────────────────

// Assign task node to Primary or Subagent
app.post('/api/agents/assign', authenticate, async (req, res) => {
  try {
    const { projectId, nodeId, mode, skillName } = req.body;
    if (!projectId || !nodeId || !mode) {
      return res.status(400).json({ error: 'projectId, nodeId, and mode are required' });
    }

    const project = await Project.findById(projectId);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const node = project.nodes.find(n => n.id === nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });

    node.agentAssignment = {
      mode, // 'none' | 'primary' | 'subagent'
      skillName: mode === 'subagent' ? (skillName || 'coder') : null,
      agentStatus: 'idle',
      assignedAt: new Date()
    };

    await project.save();
    res.json({ success: true, node });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Trigger a Supervisor Agent Run
app.post('/api/agents/run', authenticate, async (req, res) => {
  try {
    const { projectId, targetNodeIds } = req.body;
    if (!projectId) return res.status(400).json({ error: 'projectId is required' });

    const runId = uuidv4();
    // Fire and forget agent execution asynchronously
    runAgentOrchestrator({
      projectId,
      runId,
      userId: req.user.userId,
      targetNodeIds: targetNodeIds || []
    }).catch(console.error);

    res.json({ runId, status: 'queued', message: 'Supervisor Agent Run started' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List Agent Runs for a Project
app.get('/api/agents/runs/:projectId', authenticate, async (req, res) => {
  try {
    const runs = await AgentRun.find({ projectId: req.params.projectId }).sort({ createdAt: -1 }).limit(20);
    res.json(runs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// SSE Live Stream for an Agent Run
app.get('/api/agents/runs/:runId/stream', authenticate, (req, res) => {
  const { runId } = req.params;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const onEvent = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  agentEvents.on(`run:${runId}`, onEvent);

  req.on('close', () => {
    agentEvents.off(`run:${runId}`, onEvent);
  });
});

// Human-in-the-loop: approve / skip / cancel a paused run
app.post('/api/agents/runs/:runId/approve', authenticate, async (req, res) => {
  try {
    const { decision } = req.body; // 'Approve' | 'Skip' | 'Cancel'
    if (!decision) return res.status(400).json({ error: 'decision is required (Approve | Skip | Cancel)' });

    const agentRun = await resumeAgentRun({
      runId: req.params.runId,
      decision,
      userId: req.user.userId
    });
    res.json({ status: agentRun.status, runId: req.params.runId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── SKILL REGISTRY ROUTES ───────────────────────────────────────────────────

// List all installed skills (merges disk + MongoDB registry)
app.get('/api/skills', authenticate, async (req, res) => {
  try {
    const diskSkills = await listInstalledSkills();
    const dbSkills = await Skill.find();

    const mergedMap = new Map();
    for (const s of diskSkills) mergedMap.set(s.name, { ...s, installed: true, source: 'builtin' });
    for (const s of dbSkills) {
      mergedMap.set(s.name, { ...mergedMap.get(s.name), ...s.toObject(), installed: true });
    }

    res.json(Array.from(mergedMap.values()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Register or reload a skill
app.post('/api/skills/register', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { name, path, status } = req.body;
    const skill = await Skill.findOneAndUpdate(
      { name },
      { name, path, enabled: status !== 'disabled', installedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json(skill);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── OKF KNOWLEDGE ROUTES ───────────────────────────────────────────────────

// List OKF Documents
app.get('/api/okf', authenticate, async (req, res) => {
  try {
    const diskDocs = await readAllOKFDocuments({ type: req.query.type });
    const dbDocs = await OKFDocument.find(req.query.type ? { type: req.query.type } : {});

    // Merge disk OKF files with database OKF records
    const map = new Map();
    for (const d of diskDocs) map.set(d.filePath || d.title, d);
    for (const d of dbDocs) map.set(d.slug, { ...d.toObject(), title: d.title });

    res.json(Array.from(map.values()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify OKF Document (trust signal update)
app.post('/api/okf/verify/:id', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const doc = await OKFDocument.findByIdAndUpdate(
      req.params.id,
      { verified: true, status: 'verified', verifiedAt: new Date(), verifiedBy: req.user.userId },
      { new: true }
    );
    res.json(doc);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Write OKF document (human or API)
app.post('/api/okf', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { title, type, content, projectId, nodeId, tags } = req.body;
    if (!title || !type || !content) return res.status(400).json({ error: 'title, type, content required' });
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const existing = await OKFDocument.findOne({ slug, projectId: projectId || null });
    const newVersion = existing ? (existing.version || 1) + 1 : 1;
    const doc = await OKFDocument.findOneAndUpdate(
      { slug, projectId: projectId || null },
      { title, slug, type, content, projectId: projectId || null, nodeId: nodeId || null,
        tags: tags || [], status: 'draft', generated: false, updatedByAgent: false,
        author: req.user.userId, version: newVersion },
      { upsert: true, new: true }
    );
    res.json(doc);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── MD WORKSPACE ROUTES ─────────────────────────────────────────────────────

// List md files for a project
app.get('/api/projects/:id/files', authenticate, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id).select('title mdFiles');
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json((project.mdFiles || []).map(f => ({
      slug: f.slug, filename: f.filename, updatedBy: f.updatedBy,
      size: f.content?.length || 0, updatedAt: f.updatedAt
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get one md file
app.get('/api/projects/:id/files/:slug', authenticate, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id).select('mdFiles title');
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const slug = req.params.slug.replace(/\.md$/i, '');
    const file = (project.mdFiles || []).find(f => f.slug === slug);
    if (!file) return res.status(404).json({ error: `File '${req.params.slug}' not found` });
    res.json(file);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Write / upsert an md file
app.put('/api/projects/:id/files/:slug', authenticate, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const slug = req.params.slug.replace(/\.md$/i, '');
    const filename = slug + '.md';
    const content = req.body.content || '';
    const author = req.user.userId;
    let file = project.mdFiles.find(f => f.slug === slug);
    if (file) { file.content = content; file.updatedBy = author; }
    else project.mdFiles.push({ slug, filename, content, createdBy: author, updatedBy: author });
    await project.save();
    res.json({ slug, filename, size: content.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Export graph as md (also saves it to workspace)
app.get('/api/projects/:id/graph.md', authenticate, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const nodes = project.nodes || [];
    const STATUS_ICON = { pending: '⏳', progress: '🔄', done: '✅' };
    function renderNode(node, depth, allNodes) {
      const icon = STATUS_ICON[node.status] || '⏳';
      const skillTag = node.agentAssignment?.skillName ? ` \`[${node.agentAssignment.skillName}]\`` : '';
      const nodeIdComment = ` <!-- id:${node.id} -->`;
      let lines = [];
      if (node.type === 'phase' || node.type === 'milestone') {
        lines.push(`${'#'.repeat(Math.min(depth, 4))} ${icon} ${node.label}${skillTag}${nodeIdComment}`);
      } else {
        lines.push(`${'  '.repeat(Math.max(0, depth - 2))}- [${node.status === 'done' ? 'x' : ' '}] ${node.label}${skillTag}${nodeIdComment}`);
      }
      if (node.notes) lines.push(`  > ${node.notes.split('\n').slice(0, 2).join('\n  > ')}`);
      (node.checklist || []).forEach(c => lines.push(`  ${'  '.repeat(Math.max(0, depth - 2))}- [${c.done ? 'x' : ' '}] ${c.text}`));
      allNodes.filter(n => n.parentId === node.id).forEach(child => lines.push(renderNode(child, depth + 1, allNodes)));
      return lines.join('\n');
    }
    const roots = nodes.filter(n => !n.parentId);
    const done = nodes.filter(n => n.status === 'done').length;
    const progress = Math.round((done / Math.max(nodes.length, 1)) * 100);
    const header = `# ${project.title}\n\n> ${project.description || 'No description.'}\n\n**Progress:** ${progress}% (${done}/${nodes.length} tasks done)\n\n---\n\n`;
    const body = roots.map(r => renderNode(r, 1, nodes)).join('\n\n');
    const md = header + body;

    // Save to workspace
    let file = project.mdFiles.find(f => f.slug === 'graph');
    if (file) { file.content = md; file.updatedBy = 'system'; }
    else project.mdFiles.push({ slug: 'graph', filename: 'graph.md', content: md, createdBy: 'system', updatedBy: 'system' });
    await project.save();

    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${project.name}-graph.md"`);
      res.setHeader('Content-Type', 'text/markdown');
      return res.send(md);
    }
    res.json({ content: md, filename: `${project.name}-graph.md` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── AGENT REGISTRY ROUTE ────────────────────────────────────────────────────

app.get('/api/agents/registry', authenticate, async (req, res) => {
  try {
    const projects = await Project.find({}).select('title name nodes');
    const agents = [];
    for (const project of projects) {
      for (const node of project.nodes) {
        const aa = node.agentAssignment;
        if (!aa || aa.mode === 'none') continue;
        if (req.query.projectId && String(project._id) !== req.query.projectId) continue;
        if (req.query.status && aa.agentStatus !== req.query.status) continue;
        agents.push({
          projectId: project._id,
          projectTitle: project.title,
          projectSlug: project.name,
          nodeId: node.id,
          nodeLabel: node.label,
          nodeType: node.type,
          nodeStatus: node.status,
          agentMode: aa.mode,
          agentSkill: aa.skillName,
          agentStatus: aa.agentStatus,
          lastOutput: aa.agentOutput,
          assignedAt: aa.assignedAt
        });
      }
    }
    res.json(agents);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ---- MCP SSE Routes ----
const mcpTransports = new Map();

const authenticateMcp = (req, res, next) => {
  const authHeader = req.headers.authorization;
  const queryToken = req.query.token;
  let token = null;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (queryToken) {
    token = queryToken.trim();
  }
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    req.auth = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired JWT token' });
  }
};

const mcpStore = new MongoStore();

app.get('/mcp/sse', authenticateMcp, async (req, res) => {
  const transport = new SSEServerTransport('/mcp/messages', res);
  // One MCP server per SSE session: the SDK server holds a single transport.
  const mcp = createWaypointServer({ store: mcpStore });
  mcpTransports.set(transport.sessionId, transport);
  res.on('close', () => {
    mcpTransports.delete(transport.sessionId);
    mcp.close().catch(() => {});
  });
  await mcp.connect(transport);
});

app.post('/mcp/messages', authenticateMcp, async (req, res) => {
  const sessionId = req.query.sessionId;
  const transport = mcpTransports.get(sessionId);
  if (transport) {
    await transport.handlePostMessage(req, res, req.body);
  } else {
    res.status(400).send('Session not found');
  }
});

// Fallback: serve the SPA index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

mongoose.connect(MONGODB_URI)
  .then(() => {
    console.log('Connected to MongoDB Atlas');
    if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
      app.listen(PORT, () => console.log(`Waypoint Agent Platform running at http://localhost:${PORT}`));
    }
  })
  .catch(err => {
    console.error('MongoDB connection failed:', err.message);
    if (!process.env.VERCEL) process.exit(1);
  });

export default app;
