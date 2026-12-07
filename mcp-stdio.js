#!/usr/bin/env node
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createWaypointServer } from './mcpServer.js';
import { MongoStore } from './lib/mongoStore.js';

// Load .env from this repo, not from whatever directory the agent launched us in.
dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)) });

const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error('Error: MONGODB_URI is not defined (set it in the Waypoint repo .env).');
  process.exit(1);
}

mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 })
  .then(async () => {
    const server = createWaypointServer({ store: new MongoStore() });
    await server.connect(new StdioServerTransport());
    console.error('Waypoint MCP (stdio) ready');
  })
  .catch((err) => {
    console.error('MongoDB connection failed for MCP:', err.message);
    process.exit(1);
  });
