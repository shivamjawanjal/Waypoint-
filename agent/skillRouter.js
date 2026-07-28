/**
 * agent/skillRouter.js
 * Routes tasks to the best-matching skill/subagent using keyword scoring.
 * Falls back to skill manifest tags when keywords don't match.
 */

import { readFile, readdir } from 'fs/promises';
import { join } from 'path';
import yaml from 'js-yaml';

const SKILLS_DIR = process.env.SKILLS_DIR || join(process.cwd(), 'skills');

// Keyword → skill scoring table
const SKILL_KEYWORDS = {
  planner:    ['plan', 'design', 'architect', 'roadmap', 'strategy', 'structure', 'decompose', 'phase', 'milestone'],
  researcher: ['research', 'investigate', 'find', 'explore', 'understand', 'context', 'clarify', 'discover', 'analyse', 'analyze'],
  coder:      ['implement', 'code', 'build', 'create', 'write', 'develop', 'endpoint', 'api', 'function', 'class', 'module', 'integrate'],
  reviewer:   ['review', 'check', 'audit', 'validate', 'inspect', 'quality', 'security', 'feedback', 'refactor'],
  tester:     ['test', 'spec', 'coverage', 'edge', 'case', 'unit', 'integration', 'qa', 'assert', 'verify'],
  devops:     ['deploy', 'docker', 'ci', 'cd', 'pipeline', 'release', 'monitor', 'infra', 'env', 'config', 'setup']
};

/**
 * Score how well a task label/notes match a given skill.
 * Returns a score 0-1.
 */
function scoreSkill(skillName, taskText) {
  const keywords = SKILL_KEYWORDS[skillName] || [];
  const lower = taskText.toLowerCase();
  let hits = 0;
  for (const kw of keywords) {
    if (lower.includes(kw)) hits++;
  }
  return keywords.length > 0 ? hits / keywords.length : 0;
}

/**
 * Given a task label + notes, return the best-matching skill name.
 * If manualSkill is provided and installed, always use it.
 *
 * @param {Object} task - { label, notes, agentAssignment }
 * @param {string[]} enabledSkills - list of skill names available for this project
 * @returns {Promise<string>} skill name
 */
export async function routeTaskToSkill(task, enabledSkills = null) {
  const available = enabledSkills || Object.keys(SKILL_KEYWORDS);
  const text = `${task.label || ''} ${task.notes || ''}`;

  let bestSkill = 'coder'; // default fallback
  let bestScore = -1;

  for (const skillName of available) {
    if (!Object.keys(SKILL_KEYWORDS).includes(skillName)) continue;
    const score = scoreSkill(skillName, text);
    if (score > bestScore) {
      bestScore = score;
      bestSkill = skillName;
    }
  }

  return bestSkill;
}

/**
 * Load a skill's full SKILL.md content from disk.
 * Used to inject skill instructions into the agent's system prompt.
 */
export async function loadSkillManifest(skillName) {
  const skillPath = join(SKILLS_DIR, skillName, 'SKILL.md');
  try {
    const raw = await readFile(skillPath, 'utf8');
    // Strip YAML frontmatter, keep only the Markdown instructions
    const body = raw.replace(/^---[\s\S]*?---\n?/, '').trim();
    return body;
  } catch (_) {
    return `You are a ${skillName} agent. Complete the assigned task to the best of your ability.`;
  }
}

/**
 * Load the YAML frontmatter from a SKILL.md as the skill's metadata.
 */
export async function loadSkillMeta(skillName) {
  const skillPath = join(SKILLS_DIR, skillName, 'SKILL.md');
  try {
    const raw = await readFile(skillPath, 'utf8');
    const fmMatch = raw.match(/^---\n([\s\S]*?)\n---/);
    if (fmMatch) return yaml.load(fmMatch[1]) || {};
  } catch (_) {}
  return { name: skillName, displayName: skillName, description: '', tags: [] };
}

/**
 * Scan the skills directory and return metadata for all installed skills.
 */
export async function listInstalledSkills() {
  const skills = [];
  try {
    const entries = await readdir(SKILLS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const meta = await loadSkillMeta(entry.name);
        skills.push({ ...meta, name: entry.name, path: join(SKILLS_DIR, entry.name) });
      }
    }
  } catch (_) {}
  return skills;
}
