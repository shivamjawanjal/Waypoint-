import mongoose from 'mongoose';

/**
 * OKFDocument — stores a Google Open Knowledge Format (OKF) v0.2 entry.
 * Agents read AND write these documents via MCP tools.
 *
 * Categories:
 *   - concepts/   : business definitions & domain terminology
 *   - schemas/    : data structure definitions
 *   - runbooks/   : step-by-step agent procedures
 *   - signals/    : trust/provenance metadata
 */
const OKFDocumentSchema = new mongoose.Schema({
  title:     { type: String, required: true },
  slug:      { type: String, required: true },

  type:      { type: String, enum: ['concept', 'schema', 'runbook', 'signal'], required: true },

  // Optional project scope — null means global knowledge
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null, index: true },

  // Optional link to a specific graph node that produced this document
  nodeId:    { type: String, default: null },

  // Markdown body (the knowledge content agents read)
  content:   { type: String, default: '' },

  // OKF v0.2 trust signals
  generated:       { type: Boolean, default: false },   // was this AI-generated?
  verified:        { type: Boolean, default: false },   // human-verified?
  updatedByAgent:  { type: Boolean, default: false },   // was last update by an agent?
  status:          { type: String, enum: ['draft', 'verified', 'deprecated'], default: 'draft' },

  tags:      { type: [String], default: [] },
  author:    { type: String, default: 'system' },

  // File path on disk (for OKF files synced from .okf/ directory)
  filePath:  { type: String, default: null },

  // Raw YAML frontmatter (preserved for round-trip writing)
  frontmatter: { type: mongoose.Schema.Types.Mixed, default: {} },

  // Version counter — incremented on every agent write
  version: { type: Number, default: 1 },

  verifiedAt:  { type: Date, default: null },
  verifiedBy:  { type: String, default: null }
}, { timestamps: true });

// Unique slug per project (global slugs must be unique too)
OKFDocumentSchema.index({ slug: 1, projectId: 1 }, { unique: true });

export default mongoose.model('OKFDocument', OKFDocumentSchema);
