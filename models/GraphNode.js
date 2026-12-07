import mongoose from 'mongoose';
import { KINDS, ALL_STATUS, RELS, LIMITS } from '../lib/graph.js';

/**
 * GraphNode — one node of a project's graph/memory (task, group, decision, fact,
 * gotcha, question). One document per node, so concurrent agents never overwrite
 * each other and there is no 16 MB project-document ceiling.
 * See lib/graph.js for the rules; this file is only the persistence shape.
 */
const LinkSchema = new mongoose.Schema({
  rel: { type: String, enum: RELS, required: true },
  to:  { type: String, required: true }
}, { _id: false });

const GraphNodeSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
  key:     { type: String, required: true },               // t12, d3, g1 ...
  kind:    { type: String, enum: KINDS, required: true },
  title:   { type: String, required: true, maxlength: LIMITS.title },
  summary: { type: String, default: '', maxlength: LIMITS.summary },
  result:  { type: String, default: '', maxlength: LIMITS.result },
  body:    { type: String, default: '', maxlength: LIMITS.body },
  status:  { type: String, enum: ALL_STATUS, required: true },
  parent:  { type: String, default: null },
  deps:    { type: [String], default: [] },
  links:   { type: [LinkSchema], default: [] },
  tags:    { type: [String], default: [] },
  files:   { type: [String], default: [] },
  owner:   { type: String, default: '' },
  doneAt:  { type: Date, default: null }
}, { timestamps: true, minimize: false });

// Two agents allocating the same key collide here; the writer retries (see lib/tools.js).
GraphNodeSchema.index({ projectId: 1, key: 1 }, { unique: true });

export default mongoose.model('GraphNode', GraphNodeSchema);
