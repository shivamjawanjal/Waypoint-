import mongoose from 'mongoose';

const ChecklistItemSchema = new mongoose.Schema({
  id:   { type: String, required: true },
  text: { type: String, required: true },
  done: { type: Boolean, default: false }
}, { _id: false });

const NodeSchema = new mongoose.Schema({
  id:       { type: String, required: true },
  parentId: { type: String, default: null },
  type:     { type: String, enum: ['phase', 'milestone', 'file', 'task'], default: 'task' },
  label:    { type: String, required: true },
  status:   { type: String, enum: ['pending', 'progress', 'done'], default: 'pending' },
  checklist:  { type: [ChecklistItemSchema], default: [] },
  notes:      { type: String, default: '' },
  collapsed:  { type: Boolean, default: false },
  assignedTo: { type: String, default: null },
  completedBy:{ type: String, default: null },

  // ── Agent Assignment ──────────────────────────────────────────────────────
  agentAssignment: {
    mode:       { type: String, enum: ['none', 'primary', 'subagent'], default: 'none' },
    skillName:  { type: String, default: null },
    agentRunId: { type: String, default: null },
    agentStatus:{ type: String, enum: ['idle', 'queued', 'running', 'done', 'error'], default: 'idle' },
    agentOutput:{ type: String, default: null },
    assignedAt: { type: Date, default: null },
    autoAssign: { type: Boolean, default: false }
  }
}, { _id: false });

// ── MD Workspace File ─────────────────────────────────────────────────────────
// Each project has a virtual workspace of named .md files stored in MongoDB.
// LEGACY (v2): the MCP server no longer reads or writes these; agent memory is the
// GraphNode collection (wp_* tools). Kept so existing data and the web UI keep working.
const MdFileSchema = new mongoose.Schema({
  slug:      { type: String, required: true },   // e.g. 'requirements', 'notes', 'graph'
  filename:  { type: String, required: true },   // e.g. 'requirements.md'
  content:   { type: String, default: '' },
  createdBy: { type: String, default: 'system' }, // userId or 'opencode'
  updatedBy: { type: String, default: 'system' }
}, { _id: false, timestamps: true });

const ProjectSchema = new mongoose.Schema({
  name:        { type: String, required: true },
  title:       { type: String, required: true },
  description: { type: String, default: '' },
  objectives:  { type: [String], default: [] },  // project-level objectives (OKR-style)
  rawText:     { type: String, default: '' },

  // Quality gates agents run before marking a task done (e.g. ['lint', 'tests']).
  // Shown in wp_brief / wp_next. The graph itself lives in the GraphNode collection.
  gates:       { type: [String], default: [] },

  // LEGACY (v2) node tree — still read by the web UI. New agent work uses GraphNode.
  nodes:       { type: [NodeSchema], default: [] },

  // ── MD Workspace ─────────────────────────────────────────────────────────
  // Array of md files owned by this project — writable by OpenCode via MCP.
  mdFiles: { type: [MdFileSchema], default: [] },

  // ── Project-level Agent Config ────────────────────────────────────────────
  agentConfig: {
    primarySkill:    { type: String, default: 'planner' },
    autoDispatch:    { type: Boolean, default: false },
    requireApproval: { type: Boolean, default: false },
    enabledSkills:   { type: [String], default: ['planner', 'researcher', 'coder', 'reviewer', 'tester', 'devops'] }
  }
}, { timestamps: true });

export default mongoose.model('Project', ProjectSchema);
