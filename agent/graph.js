/**
 * agent/graph.js
 * Real LangGraph StateGraph implementation for Waypoint.
 *
 * Graph topology:
 *
 *   START → supervisor → [worker] → checker → (done | retry → worker | approval_gate)
 *                  ↑                    |
 *                  └────────────────────┘  (next task loop)
 *
 * Nodes:
 *   supervisor     — reads project state, picks next pending task, resolves dependencies
 *   worker         — executes the task: loads skill manifest + OKF context, builds
 *                    OpenCode instruction, calls submit_task_result via internal API
 *   checker        — validates worker output, decides: done | retry | needs_approval
 *   approval_gate  — pauses graph if requireApproval is on, stores pending state
 *
 * State fields (GraphState):
 *   project        — live project document from MongoDB
 *   agentRun       — AgentRun record being built
 *   pendingQueue   — ordered list of node IDs to process
 *   currentNodeId  — node being worked on right now
 *   retryCount     — retries attempted on current node (max 3)
 *   okfContext     — cached OKF knowledge base string
 *   lastOutput     — text output from last worker invocation
 *   runId          — SSE channel identifier
 *   errors         — list of error objects from this run
 */

import { StateGraph, START, END } from '@langchain/langgraph';
import { EventEmitter } from 'events';

import Project from '../models/Project.js';
import AgentRun from '../models/AgentRun.js';
import OKFDocument from '../models/OKFDocument.js';
import { routeTaskToSkill, loadSkillManifest } from './skillRouter.js';
import { buildOKFContext } from './okf/reader.js';

export const agentEvents = new EventEmitter();
agentEvents.setMaxListeners(50);

const MAX_RETRIES = 3;

// ─────────────────────────────────────────────────────────────────────────────
// Helper: emit a step to SSE stream and persist to AgentRun
// ─────────────────────────────────────────────────────────────────────────────
async function emitStep(state, stepData) {
  const step = {
    stepId: stepData.stepId || `step_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
    timestamp: new Date(),
    ...stepData
  };
  state.agentRun.steps.push(step);
  await state.agentRun.save().catch(() => {});
  agentEvents.emit(`run:${state.runId}`, { type: 'step', step });
  return step;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: topological sort — ensures parent nodes are processed before children
// ─────────────────────────────────────────────────────────────────────────────
function topoSort(nodes) {
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const visited = new Set();
  const result = [];

  function visit(node) {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    if (node.parentId && nodeMap.has(node.parentId)) {
      visit(nodeMap.get(node.parentId));
    }
    result.push(node);
  }

  for (const node of nodes) visit(node);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: build a self-contained OpenCode task brief (what the agent will execute)
// ─────────────────────────────────────────────────────────────────────────────
function buildTaskBrief(project, node, skillManifest, okfContext, previousOutputs) {
  const parent = project.nodes.find(n => n.id === node.parentId);
  const children = project.nodes.filter(n => n.parentId === node.id);
  const siblings = project.nodes.filter(n => n.parentId === node.parentId && n.id !== node.id);

  const checklist = (node.checklist || []).map(c => `- [${c.done ? 'x' : ' '}] ${c.text}`).join('\n');
  const childList = children.map(c => `  - ${c.label} (${c.status})`).join('\n');
  const siblingList = siblings.slice(0, 5).map(s => `  - ${s.label} (${s.status})`).join('\n');
  const prevContext = previousOutputs.slice(-3).map(p => `### Output from '${p.nodeLabel}':\n${p.output}`).join('\n\n');

  return `# Task Brief: ${node.label}

## Project: ${project.title}
${project.description ? `> ${project.description}` : ''}
${project.objectives?.length ? `\nObjectives:\n${project.objectives.map(o => `- ${o}`).join('\n')}` : ''}

## Your Task
**Node type:** ${node.type}
**Label:** ${node.label}
**Status:** ${node.status}
**Skill assigned:** ${node.agentAssignment?.skillName || 'auto'}

${parent ? `**Parent context:** ${parent.label} (${parent.type})` : ''}

### Checklist to complete:
${checklist || '(no checklist items — define what needs to be done)'}

${childList ? `### Subtasks under this node:\n${childList}` : ''}
${siblingList ? `### Sibling tasks in same milestone:\n${siblingList}` : ''}

## Skill Instructions
${skillManifest}

## OKF Knowledge Context
${okfContext || '(no OKF documents loaded)'}

${prevContext ? `## Previous Task Outputs (context chain)\n${prevContext}` : ''}

## Your Instructions
1. Analyse this task thoroughly using your skill persona above.
2. Complete the task and report your output in Markdown.
3. Update the checklist items as done where applicable.
4. If you discover sub-tasks that need to be created, list them.
5. When finished, report the result in Markdown. (Agents using Waypoint's MCP server record results with \`wp_write\`; see skills/waypoint/SKILL.md.)

**Node ID:** \`${node.id}\`
**Project ID:** \`${project._id}\`
`;
}

// ─────────────────────────────────────────────────────────────────────────────
// GRAPH NODE: supervisor
// Reads project state, builds ordered task queue, picks next task
// ─────────────────────────────────────────────────────────────────────────────
async function supervisorNode(state) {
  const { runId } = state;

  // Refresh project from DB to get latest node states
  const project = await Project.findById(state.project._id);
  if (!project) throw new Error('Project not found during supervisor pass');

  await emitStep(state, {
    agentType: 'supervisor',
    agentRole: 'primary',
    status: 'running',
    input: { action: 'scanning_project', totalNodes: project.nodes.length }
  });

  // Build candidate list: assigned nodes first, then pending by dependency order
  let candidates = [];

  if (state.pendingQueue && state.pendingQueue.length > 0) {
    // Continue with existing queue
    candidates = state.pendingQueue;
  } else {
    // Fresh pass: collect all actionable nodes
    const actionable = project.nodes.filter(n => {
      if (n.status === 'done') return false;
      if (state.agentRun.scopedNodeIds?.length > 0) {
        return state.agentRun.scopedNodeIds.includes(n.id);
      }
      return n.agentAssignment?.mode !== 'none' || n.status === 'pending';
    });

    // Sort: parent before child (dependency ordering)
    const sorted = topoSort(actionable);
    candidates = sorted.map(n => n.id);
  }

  // Pick next node that isn't done
  let nextNodeId = null;
  const remaining = [];

  for (const nodeId of candidates) {
    const node = project.nodes.find(n => n.id === nodeId);
    if (!node) continue;

    if (node.status === 'done') continue; // already done, skip

    // Check if all parents are done before picking this node
    if (node.parentId) {
      const parent = project.nodes.find(n => n.id === node.parentId);
      if (parent && parent.status !== 'done' && parent.type === 'phase') {
        // Phase must be at least in progress before milestones start
        // (but don't block milestone on phase completion)
      }
    }

    if (!nextNodeId) {
      nextNodeId = nodeId; // pick first ready node
    } else {
      remaining.push(nodeId); // save rest for later
    }
  }

  await emitStep(state, {
    agentType: 'supervisor',
    agentRole: 'primary',
    status: 'done',
    input: { queueLength: candidates.length },
    output: {
      nextNode: nextNodeId,
      remaining: remaining.length,
      message: nextNodeId
        ? `Dispatching task: '${project.nodes.find(n => n.id === nextNodeId)?.label}'`
        : 'All tasks complete — run finished.'
    }
  });

  return {
    ...state,
    project,
    currentNodeId: nextNodeId,
    pendingQueue: remaining,
    retryCount: nextNodeId !== state.currentNodeId ? 0 : state.retryCount // reset on new task
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GRAPH NODE: worker
// Loads skill manifest + OKF, marks node as in-progress, builds task brief,
// executes via internal submit (simulating OpenCode calling submit_task_result)
// ─────────────────────────────────────────────────────────────────────────────
async function workerNode(state) {
  const { project, currentNodeId, runId } = state;

  const node = project.nodes.find(n => n.id === currentNodeId);
  if (!node) {
    return { ...state, lastOutput: null, errors: [...(state.errors || []), { nodeId: currentNodeId, error: 'Node not found' }] };
  }

  // Auto-route skill if not assigned
  let skillName = node.agentAssignment?.skillName;
  if (!skillName || node.agentAssignment?.mode === 'none') {
    skillName = await routeTaskToSkill(node, project.agentConfig?.enabledSkills);
  }

  const stepStart = Date.now();

  await emitStep(state, {
    agentType: skillName,
    agentRole: node.agentAssignment?.mode === 'primary' ? 'primary' : 'subagent',
    skillName,
    nodeId: currentNodeId,
    status: 'running',
    input: { nodeLabel: node.label, nodeType: node.type, skill: skillName }
  });

  // Mark node as in progress
  node.status = 'progress';
  node.agentAssignment = {
    ...node.agentAssignment,
    mode: node.agentAssignment?.mode || 'subagent',
    skillName,
    agentRunId: runId,
    agentStatus: 'running',
    assignedAt: node.agentAssignment?.assignedAt || new Date()
  };
  await project.save();
  agentEvents.emit(`run:${runId}`, { type: 'node_update', nodeId: currentNodeId, status: 'progress' });

  try {
    const [skillManifest, okfContext] = await Promise.all([
      loadSkillManifest(skillName),
      state.okfContext || buildOKFContext({ verifiedOnly: false, maxDocs: 8 })
    ]);

    const taskBrief = buildTaskBrief(
      project, node, skillManifest, okfContext,
      state.previousOutputs || []
    );

    // In Waypoint, "executing" means: preparing the full task brief for OpenCode.
    // OpenCode reads this via get_task_context MCP tool and then calls
    // submit_task_result when done. Here we emit the brief as the worker output
    // and update agent status to 'queued' (waiting for OpenCode to call back).
    //
    // For auto-execution without OpenCode CLI: we simulate a structured output
    // that marks checklist items done and sets notes.

    const output = taskBrief;

    // Update node with worker output — mark as ready for OpenCode / auto-mark progress
    node.agentAssignment.agentStatus = 'queued'; // waiting for OpenCode to submit result
    node.agentAssignment.agentOutput = output.substring(0, 500) + (output.length > 500 ? '…' : '');
    await project.save();

    const durationMs = Date.now() - stepStart;

    await emitStep(state, {
      agentType: skillName,
      agentRole: 'subagent',
      skillName,
      nodeId: currentNodeId,
      status: 'done',
      durationMs,
      input: { nodeLabel: node.label },
      output: {
        briefLength: output.length,
        message: `Task brief prepared for '${node.label}' using ${skillName} skill. Waiting for OpenCode execution.`
      }
    });

    const previousOutputs = [
      ...(state.previousOutputs || []).slice(-5), // keep last 5
      { nodeId: currentNodeId, nodeLabel: node.label, skillName, output }
    ];

    return {
      ...state,
      project,
      lastOutput: output,
      okfContext,
      previousOutputs,
      errors: state.errors || []
    };

  } catch (err) {
    node.agentAssignment.agentStatus = 'error';
    await project.save();
    agentEvents.emit(`run:${runId}`, { type: 'node_update', nodeId: currentNodeId, status: 'error' });

    await emitStep(state, {
      agentType: skillName,
      agentRole: 'subagent',
      skillName,
      nodeId: currentNodeId,
      status: 'error',
      error: err.message
    });

    return {
      ...state,
      project,
      lastOutput: null,
      errors: [...(state.errors || []), { nodeId: currentNodeId, error: err.message }]
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GRAPH NODE: checker
// Validates worker output, decides: next_task | retry | approval_gate | done
// ─────────────────────────────────────────────────────────────────────────────
async function checkerNode(state) {
  const { project, currentNodeId, lastOutput, retryCount } = state;
  const node = project.nodes.find(n => n.id === currentNodeId);

  if (!node) {
    return { ...state, checkerDecision: 'next_task' };
  }

  // Decision logic:
  // 1. If lastOutput is null (worker failed) → retry if under limit, else skip
  // 2. If requireApproval is on for this project → approval_gate
  // 3. If node has no errors → next_task

  let decision = 'next_task';

  if (!lastOutput) {
    if (retryCount < MAX_RETRIES) {
      decision = 'retry';
    } else {
      decision = 'next_task'; // give up on this node, move on
    }
  } else if (project.agentConfig?.requireApproval) {
    decision = 'approval_gate';
  } else {
    // Auto-mark as queued (OpenCode will call submit_task_result when actually done)
    // For now, checker just confirms the brief was prepared correctly
    decision = 'next_task';
  }

  await emitStep(state, {
    agentType: 'checker',
    agentRole: 'primary',
    nodeId: currentNodeId,
    status: 'done',
    input: { nodeLabel: node.label, hasOutput: !!lastOutput, retryCount },
    output: {
      decision,
      message: decision === 'retry'
        ? `Worker failed (attempt ${retryCount + 1}/${MAX_RETRIES}). Retrying...`
        : decision === 'approval_gate'
          ? `Task '${node.label}' requires human approval before proceeding.`
          : `Task '${node.label}' brief ready. Moving to next task.`
    }
  });

  return {
    ...state,
    checkerDecision: decision,
    retryCount: decision === 'retry' ? retryCount + 1 : retryCount
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GRAPH NODE: approval_gate
// Pauses the graph, saves checkpoint to MongoDB, waits for human resume
// ─────────────────────────────────────────────────────────────────────────────
async function approvalGateNode(state) {
  const { project, currentNodeId, runId } = state;
  const node = project.nodes.find(n => n.id === currentNodeId);

  const approvalPrompt = `Approve execution of '${node?.label || currentNodeId}' by ${node?.agentAssignment?.skillName || 'agent'}?`;

  // Save checkpoint to AgentRun so the run can be resumed
  state.agentRun.status = 'awaiting_approval';
  state.agentRun.checkpoint = {
    state: {
      currentNodeId,
      pendingQueue: state.pendingQueue,
      previousOutputs: (state.previousOutputs || []).map(p => ({ nodeId: p.nodeId, nodeLabel: p.nodeLabel, skillName: p.skillName }))
    }
  };
  state.agentRun.pendingApproval = {
    stepId: `approval_${Date.now()}`,
    prompt: approvalPrompt,
    options: ['Approve', 'Skip', 'Cancel']
  };
  await state.agentRun.save();

  agentEvents.emit(`run:${runId}`, {
    type: 'awaiting_approval',
    nodeId: currentNodeId,
    prompt: approvalPrompt,
    options: ['Approve', 'Skip', 'Cancel']
  });

  await emitStep(state, {
    agentType: 'approval_gate',
    agentRole: 'primary',
    nodeId: currentNodeId,
    status: 'awaiting_approval',
    input: { nodeLabel: node?.label },
    output: { prompt: approvalPrompt }
  });

  // Graph pauses here — the run status is 'awaiting_approval'
  // Resume is triggered by POST /api/agents/runs/:runId/approve
  return { ...state, checkerDecision: 'done' }; // exits graph, waits for resume
}

// ─────────────────────────────────────────────────────────────────────────────
// Conditional edge: after checker, decide where to route
// ─────────────────────────────────────────────────────────────────────────────
function routeAfterChecker(state) {
  const { checkerDecision, pendingQueue, currentNodeId } = state;

  if (checkerDecision === 'retry') return 'worker';
  if (checkerDecision === 'approval_gate') return 'approval_gate';

  // next_task: if there are more in the queue, loop back to supervisor
  if (pendingQueue && pendingQueue.length > 0) return 'supervisor';

  // All done
  return END;
}

// ─────────────────────────────────────────────────────────────────────────────
// Conditional edge: after supervisor, route to worker or end
// ─────────────────────────────────────────────────────────────────────────────
function routeAfterSupervisor(state) {
  if (!state.currentNodeId) return END; // no more tasks
  return 'worker';
}

// ─────────────────────────────────────────────────────────────────────────────
// Build the LangGraph StateGraph
// ─────────────────────────────────────────────────────────────────────────────
function buildAgentGraph() {
  const graph = new StateGraph({
    channels: {
      project:         { value: (a, b) => b ?? a, default: () => null },
      agentRun:        { value: (a, b) => b ?? a, default: () => null },
      runId:           { value: (a, b) => b ?? a, default: () => null },
      pendingQueue:    { value: (a, b) => b ?? a, default: () => [] },
      currentNodeId:   { value: (a, b) => b ?? a, default: () => null },
      retryCount:      { value: (a, b) => b ?? a, default: () => 0 },
      okfContext:      { value: (a, b) => b ?? a, default: () => null },
      lastOutput:      { value: (a, b) => b ?? a, default: () => null },
      previousOutputs: { value: (a, b) => b ?? a, default: () => [] },
      checkerDecision: { value: (a, b) => b ?? a, default: () => null },
      errors:          { value: (a, b) => b ?? a, default: () => [] }
    }
  });

  // Add nodes
  graph.addNode('supervisor',    supervisorNode);
  graph.addNode('worker',        workerNode);
  graph.addNode('checker',       checkerNode);
  graph.addNode('approval_gate', approvalGateNode);

  // Add edges
  graph.addEdge(START, 'supervisor');
  graph.addConditionalEdges('supervisor', routeAfterSupervisor, {
    worker: 'worker',
    [END]:  END
  });
  graph.addEdge('worker', 'checker');
  graph.addConditionalEdges('checker', routeAfterChecker, {
    worker:        'worker',
    supervisor:    'supervisor',
    approval_gate: 'approval_gate',
    [END]:         END
  });
  graph.addEdge('approval_gate', END); // always ends after approval gate (resume is separate)

  return graph.compile();
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API: runAgentOrchestrator
// ─────────────────────────────────────────────────────────────────────────────
export async function runAgentOrchestrator({ projectId, runId, userId = 'system', targetNodeIds = [] }) {
  const project = await Project.findById(projectId);
  if (!project) throw new Error(`Project ${projectId} not found`);

  // Create or resume AgentRun
  let agentRun = await AgentRun.findOne({ runId });
  if (!agentRun) {
    agentRun = await AgentRun.create({
      projectId,
      runId,
      status: 'running',
      triggeredBy: userId,
      scopedNodeIds: targetNodeIds,
      startedAt: new Date()
    });
  } else {
    agentRun.status = 'running';
    agentRun.startedAt = agentRun.startedAt || new Date();
    await agentRun.save();
  }

  agentEvents.emit(`run:${runId}`, { type: 'started', runId, projectId: String(projectId) });

  try {
    const compiledGraph = buildAgentGraph();

    const initialState = {
      project,
      agentRun,
      runId,
      pendingQueue: [],   // supervisor will populate from project
      currentNodeId: null,
      retryCount: 0,
      okfContext: null,
      lastOutput: null,
      previousOutputs: [],
      checkerDecision: null,
      errors: []
    };

    // Execute the graph
    const finalState = await compiledGraph.invoke(initialState);

    // Wrap up the run
    agentRun.status = agentRun.status === 'awaiting_approval' ? 'awaiting_approval' : 'done';
    agentRun.completedAt = new Date();
    agentRun.totalMs = agentRun.completedAt.getTime() - (agentRun.startedAt?.getTime() || Date.now());

    if (finalState.errors?.length > 0) {
      agentRun.status = 'done'; // partial success
    }

    await agentRun.save();

    agentEvents.emit(`run:${runId}`, {
      type: 'complete',
      status: agentRun.status,
      totalMs: agentRun.totalMs,
      stepCount: agentRun.steps.length,
      errorCount: finalState.errors?.length || 0
    });

    return agentRun;

  } catch (err) {
    agentRun.status = 'failed';
    agentRun.completedAt = new Date();
    agentRun.steps.push({
      stepId: `err_${Date.now()}`,
      agentType: 'system',
      agentRole: 'primary',
      status: 'error',
      error: err.message,
      timestamp: new Date()
    });
    await agentRun.save();
    agentEvents.emit(`run:${runId}`, { type: 'error', message: err.message });
    return agentRun;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API: resumeAgentRun
// Resumes a graph paused at approval_gate
// ─────────────────────────────────────────────────────────────────────────────
export async function resumeAgentRun({ runId, decision, userId = 'system' }) {
  const agentRun = await AgentRun.findOne({ runId });
  if (!agentRun) throw new Error(`Run ${runId} not found`);
  if (agentRun.status !== 'awaiting_approval') throw new Error(`Run ${runId} is not awaiting approval`);

  const checkpoint = agentRun.checkpoint?.state;

  if (decision === 'Cancel') {
    agentRun.status = 'cancelled';
    await agentRun.save();
    agentEvents.emit(`run:${runId}`, { type: 'cancelled' });
    return agentRun;
  }

  const project = await Project.findById(agentRun.projectId);
  if (!project) throw new Error('Project not found');

  agentRun.status = 'running';
  agentRun.pendingApproval = { stepId: null, prompt: null, options: [] };
  await agentRun.save();

  agentEvents.emit(`run:${runId}`, { type: 'resumed', decision, by: userId });

  // If approved, mark current node as approved and continue
  if (decision === 'Approve' && checkpoint?.currentNodeId) {
    const node = project.nodes.find(n => n.id === checkpoint.currentNodeId);
    if (node) {
      node.agentAssignment.agentStatus = 'queued';
      await project.save();
    }
  }

  // Re-run from checkpoint state
  const compiledGraph = buildAgentGraph();
  const resumeState = {
    project,
    agentRun,
    runId,
    pendingQueue: checkpoint?.pendingQueue || [],
    currentNodeId: decision === 'Skip' ? null : checkpoint?.currentNodeId,
    retryCount: 0,
    okfContext: null,
    lastOutput: null,
    previousOutputs: checkpoint?.previousOutputs || [],
    checkerDecision: null,
    errors: []
  };

  try {
    const finalState = await compiledGraph.invoke(resumeState);

    agentRun.status = 'done';
    agentRun.completedAt = new Date();
    agentRun.totalMs = (agentRun.totalMs || 0) + (new Date() - agentRun.startedAt);
    await agentRun.save();

    agentEvents.emit(`run:${runId}`, { type: 'complete', status: 'done' });
    return agentRun;

  } catch (err) {
    agentRun.status = 'failed';
    agentRun.steps.push({ stepId: `err_resume_${Date.now()}`, agentType: 'system', status: 'error', error: err.message, timestamp: new Date() });
    await agentRun.save();
    agentEvents.emit(`run:${runId}`, { type: 'error', message: err.message });
    return agentRun;
  }
}
