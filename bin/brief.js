#!/usr/bin/env node
/**
 * bin/brief.js — print the project brief to stdout. Used as a SessionStart hook so
 * the agent starts with project state already in context (no tool call needed).
 *
 *   node bin/brief.js --project my-app
 *
 * Must NEVER break a session: on any problem it prints nothing and exits 0.
 */
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { MongoStore } from '../lib/mongoStore.js';
import { renderBrief } from '../lib/render.js';

const quiet = () => process.exit(0);
setTimeout(quiet, 8000).unref(); // hard stop: never hang a session start

try {
  dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });
  const i = process.argv.indexOf('--project');
  const ref = (i > -1 && process.argv[i + 1]) || process.env.WAYPOINT_PROJECT;
  if (!process.env.MONGODB_URI || !ref) quiet();

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const store = new MongoStore();
  const project = await store.findProject(ref);
  if (project) {
    const brief = renderBrief(await store.loadNodes(project.id), project);
    console.log(`[Waypoint project memory — use wp_next / wp_write; do not create PLAN/NOTES md files]\n${brief}`);
  }
  await mongoose.disconnect();
} catch {
  // swallow: a missing brief is better than a broken session
}
process.exit(0);
