#!/usr/bin/env node
/**
 * scripts/migrate.js — copy v2 Project.nodes into the new graph (GraphNode).
 *
 *   node scripts/migrate.js            # dry run: shows what would be imported
 *   node scripts/migrate.js --apply    # actually write
 *
 * Safe to re-run: projects that already have graph nodes are skipped. The legacy
 * nodes (used by the web UI) are left untouched.
 */
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import Project from '../models/Project.js';
import GraphNode from '../models/GraphNode.js';
import { applyOps } from '../lib/graph.js';
import { convertLegacyNodes } from '../lib/legacy.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });
const apply = process.argv.includes('--apply');

if (!process.env.MONGODB_URI) { console.error('MONGODB_URI is not set (.env).'); process.exit(1); }
await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });

let imported = 0;
for (const p of await Project.find().select('name title nodes').lean()) {
  const legacy = p.nodes || [];
  if (!legacy.length) continue;
  if (await GraphNode.exists({ projectId: p._id })) { console.log(`skip   ${p.name}: already has graph nodes`); continue; }
  try {
    const result = applyOps([], convertLegacyNodes(legacy), { maxOps: 100000 });
    console.log(`${apply ? 'import' : 'would '} ${p.name}: ${legacy.length} legacy nodes -> ${result.creates.length} graph nodes`);
    if (apply) await GraphNode.insertMany(result.creates.map((n) => ({ ...n, projectId: p._id })), { ordered: true });
    imported++;
  } catch (e) {
    console.error(`FAIL   ${p.name}: ${e.message}`);
  }
}
console.log(apply ? `Done. ${imported} project(s) imported.` : `Dry run. Re-run with --apply to import ${imported} project(s).`);
await mongoose.disconnect();
