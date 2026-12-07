/**
 * lib/mongoStore.js — MongoDB (Atlas) implementation of the store interface in lib/store.js.
 * Callers connect mongoose first (server.js / mcp-stdio.js / bin/*.js do).
 */
import Project from '../models/Project.js';
import GraphNode from '../models/GraphNode.js';
import { ConflictError } from './store.js';

const PROJECT_FIELDS = 'name title description gates';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toProject = (p) => ({
  id: String(p._id), name: p.name, title: p.title, description: p.description || '', gates: p.gates || []
});

export class MongoStore {
  async listProjects() {
    const ps = await Project.find().sort({ createdAt: -1 }).limit(50).select(PROJECT_FIELDS).lean();
    return ps.map(toProject);
  }

  async findProject(ref) {
    if (!ref) return null;
    const r = String(ref).trim();
    let p = null;
    if (/^[a-f0-9]{24}$/i.test(r)) p = await Project.findById(r).select(PROJECT_FIELDS).lean();
    if (!p) {
      const ci = new RegExp(`^${escapeRe(r)}$`, 'i');
      p = await Project.findOne({ $or: [{ name: ci }, { title: ci }] }).sort({ createdAt: -1 }).select(PROJECT_FIELDS).lean();
    }
    return p ? toProject(p) : null;
  }

  async createProject({ name, title, description = '' }) {
    const p = await Project.create({ name, title, description });
    return toProject(p);
  }

  async updateProject(id, patch) {
    await Project.updateOne({ _id: id }, { $set: patch });
  }

  async loadNodes(projectId) {
    const docs = await GraphNode.find({ projectId }).select('-_id -__v -projectId -createdAt -updatedAt').lean();
    return docs.map((d) => ({ ...d, links: d.links || [], deps: d.deps || [], tags: d.tags || [], files: d.files || [] }));
  }

  async save(projectId, { creates = [], updates = [] }) {
    try {
      if (creates.length) {
        await GraphNode.insertMany(creates.map((n) => ({ ...n, projectId })), { ordered: true });
      }
    } catch (e) {
      const dup = e?.code === 11000 || e?.writeErrors?.some((w) => (w.err?.code ?? w.code) === 11000);
      if (dup) throw new ConflictError('duplicate key');
      throw e;
    }
    if (updates.length) {
      await GraphNode.bulkWrite(updates.map(({ key, set }) => ({
        updateOne: { filter: { projectId, key }, update: { $set: set } }
      })));
    }
  }

  /** Used by the smoke test to clean up after itself. */
  async deleteProject(id) {
    await GraphNode.deleteMany({ projectId: id });
    await Project.deleteOne({ _id: id });
  }
}
