/**
 * agent/graph.js
 * Model-Agnostic Agent Orchestrator Engine for Waypoint.
 *
 * Designed to give OpenCode full control over execution while maintaining
 * real-time SSE activity streams, task state tracking, and OKF knowledge integration.
 */

import Project from '../models/Project.js';
import AgentRun from '../models/AgentRun.js';
import OKFDocument from '../models/OKFDocument.js';
import { routeTaskToSkill, loadSkillManifest } from './skillRouter.js';
import { buildOKFContext } from './okf/reader.js';

import { EventEmitter } from 'events';
export const agentEvents = new EventEmitter();

/**
 * Execute an Agent Orchestration pass over target project tasks.
 * Assembles task context, applies skill routing, and logs steps real-time.
 */
export async function runAgentOrchestrator({ projectId, runId, userId = 'system', targetNodeIds = [] }) {
  const project = await Project.findById(projectId);
  if (!project) throw new Error(`Project ${projectId} not found`);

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
    await agentRun.save();
  }

  function emitStep(stepData) {
    agentRun.steps.push(stepData);
    agentRun.save().catch(() => {});
    agentEvents.emit(`run:${runId}`, { type: 'step', step: stepData });
  }

  try {
    // 1. Load OKF Knowledge Base
    emitStep({
      stepId: `step_okf_${Date.now()}`,
      agentType: 'system',
      agentRole: 'primary',
      status: 'done',
      input: { action: 'loading_okf_context' }
    });

    const okfContext = await buildOKFContext({ verifiedOnly: false, maxDocs: 8 });

    // 2. Identify Pending Tasks
    let pendingNodes = [];
    if (targetNodeIds.length > 0) {
      pendingNodes = project.nodes.filter(n => targetNodeIds.includes(n.id));
    } else {
      pendingNodes = project.nodes.filter(n =>
        n.agentAssignment?.mode === 'subagent' ||
        n.agentAssignment?.mode === 'primary' ||
        n.status === 'pending'
      );
    }

    if (pendingNodes.length === 0 && project.nodes.length > 0) {
      pendingNodes = project.nodes.filter(n => n.status !== 'done').slice(0, 5);
    }

    emitStep({
      stepId: `step_sup_${Date.now()}`,
      agentType: 'supervisor',
      agentRole: 'primary',
      status: 'done',
      input: { pendingCount: pendingNodes.length, totalNodes: project.nodes.length }
    });

    // 3. Process each task via Skill Router
    for (const node of pendingNodes) {
      let skillName = node.agentAssignment?.skillName;
      let roleMode = node.agentAssignment?.mode || 'subagent';

      if (!skillName || roleMode === 'none') {
        skillName = await routeTaskToSkill(node, project.agentConfig?.enabledSkills);
        roleMode = 'subagent';
      }

      const skillManifest = await loadSkillManifest(skillName);
      const stepId = `step_worker_${node.id}_${Date.now()}`;

      emitStep({
        stepId,
        agentType: skillName,
        agentRole: roleMode,
        skillName,
        nodeId: node.id,
        status: 'done',
        input: {
          nodeLabel: node.label,
          nodeType: node.type,
          skillManifestSummary: (skillManifest || '').substring(0, 100)
        },
        output: {
          status: 'ready_for_opencode',
          message: `Task '${node.label}' prepared for OpenCode execution using '${skillName}' skill.`
        }
      });

      // Update node assignment status
      const liveNode = project.nodes.find(n => n.id === node.id);
      if (liveNode) {
        if (liveNode.status === 'pending') liveNode.status = 'progress';
        liveNode.agentAssignment = {
          mode: roleMode,
          skillName,
          agentRunId: runId,
          agentStatus: 'done',
          agentOutput: `Task prepared for OpenCode skill (${skillName}). Ready for CLI / MCP execution.`,
          assignedAt: liveNode.agentAssignment?.assignedAt || new Date()
        };
      }
    }

    await project.save();

    agentRun.status = 'done';
    agentRun.completedAt = new Date();
    agentRun.totalMs = agentRun.completedAt.getTime() - (agentRun.startedAt?.getTime() || Date.now());
    await agentRun.save();

    agentEvents.emit(`run:${runId}`, { type: 'complete', status: 'done' });
    return agentRun;

  } catch (err) {
    agentRun.status = 'failed';
    agentRun.completedAt = new Date();
    agentRun.steps.push({
      stepId: `err_${Date.now()}`,
      agentType: 'system',
      status: 'error',
      error: err.message
    });
    await agentRun.save();
    agentEvents.emit(`run:${runId}`, { type: 'error', message: err.message });
    return agentRun;
  }
}
