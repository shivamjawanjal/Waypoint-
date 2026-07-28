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
import mcpServer from './mcpServer.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';

import { runAgentOrchestrator, agentEvents } from './agent/graph.js';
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

app.get('/mcp/sse', authenticateMcp, async (req, res) => {
  const transport = new SSEServerTransport('/mcp/messages', res);
  mcpTransports.set(transport.sessionId, transport);
  res.on('close', () => { mcpTransports.delete(transport.sessionId); });
  await mcpServer.connect(transport);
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
