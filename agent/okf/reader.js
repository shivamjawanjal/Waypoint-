/**
 * agent/okf/reader.js
 * Reads Google OKF v0.2 documents from disk (.okf/ directory)
 * and from MongoDB, returning structured context for agents.
 */

import { readFile, readdir, stat } from 'fs/promises';
import { join, extname } from 'path';
import yaml from 'js-yaml';

const OKF_DIR = process.env.OKF_DIR || join(process.cwd(), '.okf');

/**
 * Parse a single OKF Markdown file into a structured object.
 * YAML frontmatter is extracted and the rest is the body.
 */
export async function parseOKFFile(filePath) {
  const raw = await readFile(filePath, 'utf8');
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!fmMatch) {
    return { frontmatter: {}, content: raw, filePath };
  }
  let frontmatter = {};
  try {
    frontmatter = yaml.load(fmMatch[1]) || {};
  } catch (_) {
    frontmatter = {};
  }
  return {
    frontmatter,
    content: fmMatch[2].trim(),
    filePath,
    title: frontmatter.title || '',
    type: frontmatter.type || 'concept',
    status: frontmatter.status || 'draft',
    generated: frontmatter.generated || false,
    verified: frontmatter.verified || false,
    tags: frontmatter.tags || []
  };
}

/**
 * Recursively scan the .okf/ directory and return all parsed OKF documents.
 * Optionally filter by type: 'concept' | 'schema' | 'runbook' | 'signal'
 */
export async function readAllOKFDocuments({ type = null, verifiedOnly = false } = {}) {
  const docs = [];

  async function scan(dir) {
    let entries;
    try { entries = await readdir(dir); } catch (_) { return; }
    for (const entry of entries) {
      const full = join(dir, entry);
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      if (info.isDirectory()) {
        await scan(full);
      } else if (extname(entry) === '.md') {
        const doc = await parseOKFFile(full).catch(() => null);
        if (!doc) continue;
        if (type && doc.type !== type) continue;
        if (verifiedOnly && doc.status !== 'verified') continue;
        docs.push(doc);
      }
    }
  }

  await scan(OKF_DIR);
  return docs;
}

/**
 * Build a concise context string from OKF documents for injection into agent prompts.
 * Includes only title + first paragraph of each document to save tokens.
 */
export async function buildOKFContext({ type = null, verifiedOnly = true, maxDocs = 10 } = {}) {
  const docs = await readAllOKFDocuments({ type, verifiedOnly });
  const limited = docs.slice(0, maxDocs);
  if (limited.length === 0) return '';

  const lines = ['## Project Knowledge Base (OKF)\n'];
  for (const doc of limited) {
    const firstPara = doc.content.split('\n\n')[0].replace(/^#+\s+/, '').trim();
    lines.push(`**[${doc.type.toUpperCase()}] ${doc.title}**`);
    lines.push(firstPara);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Read a specific OKF document by title (case-insensitive fuzzy match).
 */
export async function readOKFByTitle(title) {
  const docs = await readAllOKFDocuments();
  const lower = title.toLowerCase();
  return docs.find(d => d.title.toLowerCase().includes(lower)) || null;
}
