/**
 * agent/planParser.js
 * Model-agnostic parser for structuring raw Markdown implementation plans
 * into Waypoint Node trees without requiring external LLM API calls.
 */

import { routeTaskToSkill } from './skillRouter.js';

/**
 * Parse raw markdown plan text into structured nodes (Phase → Milestone → File/Task)
 * and generate default quality checklist items for each task.
 *
 * @param {string} rawText - Raw implementation plan text
 * @returns {Promise<Array>} Array of Node objects
 */
export async function parseRawPlan(rawText = '') {
  if (!rawText.trim()) return [];

  const lines = rawText.split('\n');
  const nodes = [];
  
  let currentPhaseId = null;
  let currentMilestoneId = null;
  let currentTaskId = null;
  
  let count = 1;

  function genId(prefix) {
    return `${prefix}_${Date.now()}_${count++}_${Math.random().toString(36).substr(2, 4)}`;
  }

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Heading 1 or Phase: # Phase 1: ... or Phase 1: ...
    if (/^(#\s+|phase\s+\d+|step\s+\d+)/i.test(trimmed)) {
      const label = trimmed.replace(/^#+\s*/, '').trim();
      currentPhaseId = genId('phase');
      currentMilestoneId = null;
      currentTaskId = null;

      nodes.push({
        id: currentPhaseId,
        parentId: null,
        type: 'phase',
        label,
        status: 'pending',
        notes: '',
        checklist: [],
        agentAssignment: { mode: 'primary', skillName: 'planner', agentStatus: 'idle' }
      });
      continue;
    }

    // Heading 2 or Milestone: ## Milestone ... or Milestone ...
    if (/^(##\s+|milestone\s+\d+|epic\s+:)/i.test(trimmed)) {
      const label = trimmed.replace(/^#+\s*/, '').trim();
      currentMilestoneId = genId('ms');
      currentTaskId = null;

      nodes.push({
        id: currentMilestoneId,
        parentId: currentPhaseId,
        type: 'milestone',
        label,
        status: 'pending',
        notes: '',
        checklist: [
          { id: genId('chk'), text: 'Define requirements & inputs', done: false },
          { id: genId('chk'), text: 'Implementation & unit testing', done: false },
          { id: genId('chk'), text: 'Code review & merge', done: false }
        ],
        agentAssignment: { mode: 'none', skillName: null, agentStatus: 'idle' }
      });
      continue;
    }

    // Heading 3 or Bullet task: ### ... or - ... or * ... or 1. ...
    if (/^(###+\s+|[-*]\s+|\d+\.\s+)/.test(trimmed)) {
      const label = trimmed.replace(/^(###+\s+|[-*]\s+|\d+\.\s+)/, '').replace(/^\[[ xX]\]\s*/, '').trim();
      if (!label) continue;

      const isFile = /\.(js|ts|jsx|tsx|py|css|html|json|md|sql|yml|yaml|sh)$/i.test(label) || /^file:/i.test(label);
      const parentId = currentMilestoneId || currentPhaseId || null;
      const taskId = genId(isFile ? 'file' : 'task');

      const recommendedSkill = await routeTaskToSkill({ label, notes: '' });

      nodes.push({
        id: taskId,
        parentId,
        type: isFile ? 'file' : 'task',
        label,
        status: 'pending',
        notes: '',
        checklist: [
          { id: genId('chk'), text: 'Lint & type check', done: false },
          { id: genId('chk'), text: 'Write unit tests', done: false },
          { id: genId('chk'), text: 'Audit edge cases & security', done: false }
        ],
        agentAssignment: {
          mode: 'subagent',
          skillName: recommendedSkill,
          agentStatus: 'idle'
        }
      });
      continue;
    }
  }

  // Fallback: if no headings were matched, create a simple task node per non-empty line
  if (nodes.length === 0) {
    const rootId = genId('phase');
    nodes.push({
      id: rootId,
      parentId: null,
      type: 'phase',
      label: 'Main Phase',
      status: 'pending',
      notes: '',
      checklist: [],
      agentAssignment: { mode: 'primary', skillName: 'planner', agentStatus: 'idle' }
    });

    const nonBlank = lines.map(l => l.trim()).filter(Boolean);
    for (const item of nonBlank.slice(0, 15)) {
      const recommendedSkill = await routeTaskToSkill({ label: item, notes: '' });
      nodes.push({
        id: genId('task'),
        parentId: rootId,
        type: 'task',
        label: item.length > 80 ? item.substring(0, 77) + '...' : item,
        status: 'pending',
        notes: '',
        checklist: [
          { id: genId('chk'), text: 'Lint & tests', done: false },
          { id: genId('chk'), text: 'Review & verify', done: false }
        ],
        agentAssignment: {
          mode: 'subagent',
          skillName: recommendedSkill,
          agentStatus: 'idle'
        }
      });
    }
  }

  return nodes;
}
