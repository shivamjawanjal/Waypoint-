import mongoose from 'mongoose';

/**
 * AgentRun — records a single orchestration run of the LangGraph Supervisor
 * graph for a given project. Each node transition is stored as a "step" in
 * the log array so the UI can replay the entire run.
 */
const AgentStepSchema = new mongoose.Schema({
  stepId:    { type: String, required: true },          // uuid
  agentType: { type: String, required: true },           // 'supervisor' | 'planner' | 'coder' | ...
  agentRole: { type: String, enum: ['primary', 'subagent'], default: 'subagent' },
  skillName: { type: String, default: null },            // which skill this worker used
  nodeId:    { type: String, default: null },            // project node this step operated on
  input:     { type: mongoose.Schema.Types.Mixed },      // what the agent received
  output:    { type: mongoose.Schema.Types.Mixed },      // what the agent produced
  tokens:    { type: Number, default: 0 },
  durationMs:{ type: Number, default: 0 },
  status:    { type: String, enum: ['running', 'done', 'error', 'awaiting_approval'], default: 'running' },
  error:     { type: String, default: null },
  timestamp: { type: Date, default: Date.now }
}, { _id: false });

const AgentRunSchema = new mongoose.Schema({
  projectId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
  runId:        { type: String, required: true, unique: true },  // uuid for SSE channel
  status:       { type: String, enum: ['queued', 'running', 'awaiting_approval', 'done', 'failed', 'cancelled'], default: 'queued' },
  triggeredBy:  { type: String, default: 'user' },              // userId or 'mcp' or 'auto'
  model:        { type: String, default: 'gemini-2.5-flash' },
  steps:        { type: [AgentStepSchema], default: [] },

  // Which nodes/tasks this run was scoped to (null = all project nodes)
  scopedNodeIds:{ type: [String], default: [] },

  // LangGraph checkpoint — serialised state so the run can be resumed
  checkpoint:   { type: mongoose.Schema.Types.Mixed, default: null },

  // Human-in-the-loop: pending decision
  pendingApproval: {
    stepId:  { type: String, default: null },
    prompt:  { type: String, default: null },
    options: { type: [String], default: [] }
  },

  totalTokens:  { type: Number, default: 0 },
  totalMs:      { type: Number, default: 0 },
  startedAt:    { type: Date, default: null },
  completedAt:  { type: Date, default: null }
}, { timestamps: true });

export default mongoose.model('AgentRun', AgentRunSchema);
