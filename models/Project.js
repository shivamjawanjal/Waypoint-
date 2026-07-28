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
  assignedTo: { type: String, default: null },          // userId for human assignment
  completedBy:{ type: String, default: null },

  // ── Agent Assignment ──────────────────────────────────────────────────────
  // 'none'     = not assigned to any agent
  // 'primary'  = assigned to the Primary/Supervisor agent
  // 'subagent' = assigned to a named subagent skill
  agentAssignment: {
    mode:       { type: String, enum: ['none', 'primary', 'subagent'], default: 'none' },
    skillName:  { type: String, default: null },     // which skill/subagent handles this
    agentRunId: { type: String, default: null },     // last run that operated on this node
    agentStatus:{ type: String, enum: ['idle', 'queued', 'running', 'done', 'error'], default: 'idle' },
    agentOutput:{ type: String, default: null },     // last agent output text
    assignedAt: { type: Date, default: null },
    autoAssign: { type: Boolean, default: false }    // let Supervisor auto-pick skill
  }
}, { _id: false });

const ProjectSchema = new mongoose.Schema({
  name:     { type: String, required: true },
  title:    { type: String, required: true },
  provider: { type: String, enum: ['gemini', 'groq'], default: 'gemini' },
  rawText:  { type: String, default: '' },
  nodes:    { type: [NodeSchema], default: [] },

  // ── Project-level Agent Config ────────────────────────────────────────────
  agentConfig: {
    // Which model the Supervisor agent uses for this project
    model:          { type: String, default: null },        // null = use server default

    // Primary agent skill (defines the Supervisor's persona/methodology)
    primarySkill:   { type: String, default: 'planner' },

    // Auto-dispatch: when true, Supervisor auto-assigns new nodes to subagents
    autoDispatch:   { type: Boolean, default: false },

    // Whether human approval is required before agent applies changes
    requireApproval:{ type: Boolean, default: false },

    // List of skills available for subagents in this project
    enabledSkills:  { type: [String], default: ['planner', 'researcher', 'coder', 'reviewer', 'tester', 'devops'] }
  }
}, { timestamps: true });

export default mongoose.model('Project', ProjectSchema);
