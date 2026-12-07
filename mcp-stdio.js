#!/usr/bin/env node
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

// Load .env from this repo, not from whatever directory the agent launched us in.
dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)) });
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import server from "./mcpServer.js";

const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error("Error: MONGODB_URI is not defined in environment.");
  process.exit(1);
}

mongoose.connect(MONGODB_URI)
  .then(async () => {
    console.error("Connected to MongoDB Atlas for MCP STDIO Transport");
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Waypoint MCP Server running via STDIO transport");
  })
  .catch(err => {
    console.error("MongoDB connection failed for MCP:", err.message);
    process.exit(1);
  });
