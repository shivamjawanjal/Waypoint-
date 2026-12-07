/**
 * lib/store.js — the persistence interface the tools talk to, plus an in-memory
 * implementation (used by tests, and handy for demos). The MongoDB implementation
 * is in lib/mongoStore.js; both expose exactly these methods:
 *
 *   listProjects()                      -> Project[]
 *   findProject(ref)                    -> Project | null     (id, name, or title)
 *   createProject({name,title,description}) -> Project
 *   updateProject(id, patch)            -> void
 *   loadNodes(projectId)                -> Node[]
 *   save(projectId, {creates, updates}) -> void   (throws ConflictError on duplicate key)
 */

export class ConflictError extends Error {}

export class MemoryStore {
  constructor() {
    this.projects = [];
    this.nodes = new Map(); // projectId -> Map(key -> node)
    this._id = 0;
  }

  async listProjects() { return this.projects.map((p) => ({ ...p })); }

  async findProject(ref) {
    if (!ref) return null;
    const r = String(ref).trim().toLowerCase();
    const p = this.projects.find((x) => x.id === ref) ||
      [...this.projects].reverse().find((x) => x.name.toLowerCase() === r || x.title.toLowerCase() === r);
    return p ? { ...p } : null;
  }

  async createProject({ name, title, description = '' }) {
    const p = { id: `p${++this._id}`, name, title, description, gates: [] };
    this.projects.push(p);
    this.nodes.set(p.id, new Map());
    return { ...p };
  }

  async updateProject(id, patch) {
    const p = this.projects.find((x) => x.id === id);
    if (p) Object.assign(p, patch);
  }

  async loadNodes(projectId) {
    return [...(this.nodes.get(projectId)?.values() ?? [])].map((n) => structuredClone(n));
  }

  async save(projectId, { creates = [], updates = [] }) {
    const m = this.nodes.get(projectId);
    for (const n of creates) if (m.has(n.key)) throw new ConflictError(`duplicate key ${n.key}`);
    for (const n of creates) m.set(n.key, structuredClone(n));
    for (const { key, set } of updates) {
      const n = m.get(key);
      if (n) Object.assign(n, structuredClone(set));
    }
  }

  async deleteProject(id) {
    this.projects = this.projects.filter((p) => p.id !== id);
    this.nodes.delete(id);
  }
}
