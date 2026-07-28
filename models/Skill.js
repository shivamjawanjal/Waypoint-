import mongoose from 'mongoose';

/**
 * Skill — represents a registered agent skill in the Waypoint skill registry.
 * Compatible with the OpenCode SKILL.md standard:
 *   skills/<name>/SKILL.md  (YAML frontmatter + Markdown instructions)
 */
const SkillSchema = new mongoose.Schema({
  name:        { type: String, required: true, unique: true, trim: true },
  displayName: { type: String, required: true },
  description: { type: String, required: true },
  version:     { type: String, default: '1.0.0' },

  // 'primary' = this skill defines a Primary Agent role
  // 'subagent' = this skill defines a Subagent role
  // 'both' = can be used as either
  agentRole:   { type: String, enum: ['primary', 'subagent', 'both'], default: 'subagent' },

  // Tags/capabilities this skill advertises (used by the SkillRouter for matching)
  tags:        { type: [String], default: [] },

  // Source: 'builtin' | 'local' | 'registry' | url
  source:      { type: String, default: 'builtin' },

  // Absolute path to the skill directory on disk
  path:        { type: String, required: true },

  // The full parsed SKILL.md content
  manifest:    { type: String, default: '' },

  // Whether this skill is currently active
  enabled:     { type: Boolean, default: true },

  // Any extra config (model overrides, tool access, etc.)
  config:      { type: mongoose.Schema.Types.Mixed, default: {} },

  installedAt: { type: Date, default: Date.now }
}, { timestamps: true });

export default mongoose.model('Skill', SkillSchema);
