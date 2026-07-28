import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import Project from "./models/Project.js";
import Skill from "./models/Skill.js";
import OKFDocument from "./models/OKFDocument.js";
import AgentRun from "./models/AgentRun.js";
import { listInstalledSkills, loadSkillManifest } from "./agent/skillRouter.js";
import { readAllOKFDocuments, buildOKFContext } from "./agent/okf/reader.js";
import { parseRawPlan } from "./agent/planParser.js";

const server = new Server(
  { name: "waypoint-opencode-mcp-server", version: "3.0.0" },
  { capabilities: { tools: {} } }
);

// ─────────────────────────────────────────────────────────────────────────────
// Helper: render a project's node graph as a structured Markdown task list
// ─────────────────────────────────────────────────────────────────────────────
function graphToMarkdown(project) {
  const nodes = project.nodes || [];
  const roots = nodes.filter(n => !n.parentId);
  const STATUS_ICON = { pending: '⏳', progress: '🔄', done: '✅' };
  const TYPE_PREFIX = { phase: '#', milestone: '##', file: '###', task: '-' };

  function renderNode(node, depth = 0) {
    const icon = STATUS_ICON[node.status] || '⏳';
    const prefix = TYPE_PREFIX[node.type] || '-';
    const skillTag = node.agentAssignment?.skillName
      ? ` <!-- skill:${node.agentAssignment.skillName} -->` : '';
    const nodeIdTag = ` <!-- id:${node.id} -->`;

    let lines = [];
    if (node.type === 'phase' || node.type === 'milestone') {
      lines.push(`${'#'.repeat(Math.min(depth + 1, 4))} ${icon} ${node.label}${skillTag}${nodeIdTag}`);
    } else {
      lines.push(`${'  '.repeat(Math.max(0, depth - 1))}- [${node.status === 'done' ? 'x' : ' '}] ${node.label}${skillTag}${nodeIdTag}`);
    }

    if (node.notes) {
      lines.push(`  > ${node.notes.split('\n').join('\n  > ')}`);
    }

    if (node.checklist && node.checklist.length > 0) {
      node.checklist.forEach(c => {
        lines.push(`  ${'  '.repeat(Math.max(0, depth - 1))}- [${c.done ? 'x' : ' '}] ${c.text}`);
      });
    }

    const children = nodes.filter(n => n.parentId === node.id);
    children.forEach(child => lines.push(renderNode(child, depth + 1)));
    return lines.join('\n');
  }

  const header = [
    `# ${project.title}`,
    project.description ? `\n> ${project.description}` : '',
    project.objectives?.length
      ? `\n## Objectives\n${project.objectives.map(o => `- ${o}`).join('\n')}`
      : '',
    '\n---\n'
  ].filter(Boolean).join('\n');

  return header + roots.map(r => renderNode(r, 1)).join('\n\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: Format Kickoff Intake Answers into Markdown Specs & Graph Input
// ─────────────────────────────────────────────────────────────────────────────
function formatIntakeDocs(title, intake = {}) {
  const featuresList = Array.isArray(intake.features)
    ? intake.features.map(f => `- ${f}`).join('\n')
    : (intake.features || '- Core system implementation');

  const reqMd = `# ${title} — Verified Requirements Specification

> Formatted via Kickoff Intake Interview Protocol

## 🎯 Core Purpose & Goals
${intake.goals || 'Not specified.'}

## 👥 Target Audience & Users
${intake.targetAudience || 'General users / API consumers'}

## 🛠️ Tech Stack & Architecture
${intake.techStack || 'Node.js / Express / MongoDB'}

## ⚡ Core Features & User Workflows
${featuresList}

## 🏗️ Integrations & External Services
${intake.integrations || 'REST API / Database'}

## 🔒 Constraints & Non-Functional Boundaries
${intake.constraints || 'Standard performance & security practices.'}
`;

  const archMd = `# ${title} — System Architecture & Component Design

## 1. System Overview
${intake.goals || 'System overview.'}

## 2. Technology Stack & Dependencies
${intake.techStack || 'Node.js / MongoDB'}

## 3. Component Breakdown
${Array.isArray(intake.features) ? intake.features.map(f => `### ${f}\nComponent implementation for ${f}`).join('\n\n') : (intake.features || 'Core features')}

## 4. Boundaries & Security
${intake.constraints || 'Standard security policies.'}
`;

  const generatedPlanText = `# Phase 1: Setup & Architecture
## Milestone: Project Kickoff & Setup
- Setup ${intake.techStack || 'Tech Stack'} project structure
- Configure database & environment variables

# Phase 2: Core Feature Implementation
${Array.isArray(intake.features) ? intake.features.map(f => `## Milestone: ${f}\n- Implement ${f} backend logic\n- Build ${f} interface & integration tests`).join('\n\n') : '## Milestone: Core Implementation\n- Build core features\n- Integrate frontend & backend'}

# Phase 3: Quality Assurance & Review
## Milestone: Testing & Audit
- Write unit & integration tests
- Code review & security audit

# Phase 4: Deployment & Release
## Milestone: Deployment & Documentation
- Configure deployment pipeline & release docs
`;

  return { reqMd, archMd, generatedPlanText };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Definitions
// ─────────────────────────────────────────────────────────────────────────────
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      // ── Project tools ────────────────────────────────────────────────────
      {
        name: "list_projects",
        description: "List all projects showing IDs, slugs, titles, node counts, and md file counts.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "get_project",
        description: "Retrieve a project by ID with all nodes, status, agent assignments, objectives, and md workspace file list.",
        inputSchema: {
          type: "object",
          properties: { projectId: { type: "string", description: "MongoDB Project ID" } },
          required: ["projectId"]
        }
      },
      {
        name: "get_kickoff_questionnaire",
        description: "Retrieve standard project kickoff interview questions (goals, target users, tech stack, core features, integrations, constraints) to ask the user BEFORE building the graph.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "init_project_with_intake",
        description: "Initialize a new project with confirmed user kickoff intake requirements. Automatically creates requirements.md, architecture.md, decisions.md, notes.md, and structures all graph nodes accordingly.",
        inputSchema: {
          type: "object",
          properties: {
            name:        { type: "string", description: "Short slug (e.g. 'e-commerce-api')" },
            title:       { type: "string", description: "Human readable project title" },
            description: { type: "string", description: "Short summary" },
            intake: {
              type: "object",
              properties: {
                goals:          { type: "string", description: "Core purpose and objectives" },
                targetAudience: { type: "string", description: "Target users or API consumers" },
                techStack:      { type: "string", description: "Languages, frameworks, databases, styling tools" },
                features:       { type: "array", items: { type: "string" }, description: "List of core features and workflows" },
                integrations:   { type: "string", description: "Third-party APIs, OAuth, payment or hosting" },
                constraints:    { type: "string", description: "Boundaries, security rules, performance targets" }
              },
              required: ["goals", "techStack", "features"]
            },
            rawText: { type: "string", description: "Optional additional markdown plan text" }
          },
          required: ["name", "title", "intake"]
        }
      },
      {
        name: "create_project",
        description: "Create a new project plan. If rawText or intake is provided, it will be automatically parsed into nodes. Also creates default workspace files (requirements.md, notes.md).",
        inputSchema: {
          type: "object",
          properties: {
            name:        { type: "string", description: "Short slug (e.g. 'auth-system')" },
            title:       { type: "string", description: "Human readable title" },
            description: { type: "string", description: "Short project description" },
            objectives:  { type: "array", items: { type: "string" }, description: "List of project objectives (OKR-style)" },
            intake:      { type: "object", description: "Optional structured kickoff intake (goals, techStack, features, etc.)" },
            rawText:     { type: "string", description: "Optional raw Markdown plan to auto-structure into nodes" }
          },
          required: ["name", "title"]
        }
      },
      {
        name: "update_project",
        description: "Update project description or objectives.",
        inputSchema: {
          type: "object",
          properties: {
            projectId:   { type: "string" },
            description: { type: "string" },
            objectives:  { type: "array", items: { type: "string" } }
          },
          required: ["projectId"]
        }
      },
      {
        name: "parse_and_import_plan",
        description: "Parse raw Markdown plan text into structured nodes and import into an existing project. Also writes the raw text to requirements.md in the workspace.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            rawText:   { type: "string", description: "Raw Markdown implementation plan text" }
          },
          required: ["projectId", "rawText"]
        }
      },
      // ── Node tools ───────────────────────────────────────────────────────
      {
        name: "add_node",
        description: "Add a node (phase, milestone, file, task) to a project.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            parentId:  { type: "string", description: "Parent node ID (null for root)" },
            type:      { type: "string", enum: ["phase", "milestone", "file", "task"] },
            label:     { type: "string" },
            notes:     { type: "string" },
            checklist: { type: "array", items: { type: "string" } },
            skillName: { type: "string", description: "Skill to assign: planner, researcher, coder, reviewer, tester, devops" }
          },
          required: ["projectId", "label"]
        }
      },
      {
        name: "update_node",
        description: "Update a node's label, status, notes, or checklist.",
        inputSchema: {
          type: "object",
          properties: {
            projectId:        { type: "string" },
            nodeId:           { type: "string" },
            status:           { type: "string", enum: ["pending", "progress", "done"] },
            label:            { type: "string" },
            notes:            { type: "string" },
            checklistUpdates: {
              type: "array",
              items: { type: "object", properties: { text: { type: "string" }, done: { type: "boolean" } } }
            }
          },
          required: ["projectId", "nodeId"]
        }
      },
      {
        name: "assign_task_agent",
        description: "Assign a project node to Primary Agent or a specific Subagent skill.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId:    { type: "string" },
            mode:      { type: "string", enum: ["none", "primary", "subagent"] },
            skillName: { type: "string", description: "planner, researcher, coder, reviewer, tester, devops" }
          },
          required: ["projectId", "nodeId", "mode"]
        }
      },
      {
        name: "get_task_context",
        description: "Fetch task details, SKILL.md manifest, and OKF knowledge context for OpenCode execution.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId:    { type: "string" }
          },
          required: ["projectId", "nodeId"]
        }
      },
      {
        name: "submit_task_result",
        description: "OpenCode submits task execution results (status, notes, checklist updates, child nodes).",
        inputSchema: {
          type: "object",
          properties: {
            projectId:        { type: "string" },
            nodeId:           { type: "string" },
            status:           { type: "string", enum: ["pending", "progress", "done"] },
            notes:            { type: "string", description: "Markdown results to attach" },
            checklistUpdates: {
              type: "array",
              items: { type: "object", properties: { text: { type: "string" }, done: { type: "boolean" } } }
            },
            newChildNodes: {
              type: "array",
              items: { type: "object", properties: { label: { type: "string" }, type: { type: "string" }, recommendedSkill: { type: "string" } } }
            }
          },
          required: ["projectId", "nodeId"]
        }
      },
      // ── MD Workspace tools ───────────────────────────────────────────────
      {
        name: "list_project_files",
        description: "List all Markdown workspace files for a project (requirements.md, notes.md, graph.md, etc.).",
        inputSchema: {
          type: "object",
          properties: { projectId: { type: "string" } },
          required: ["projectId"]
        }
      },
      {
        name: "read_project_file",
        description: "Read a Markdown workspace file from a project. Use slug (e.g. 'requirements') or filename (e.g. 'requirements.md').",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            slug:      { type: "string", description: "File slug or filename (e.g. 'requirements' or 'notes.md')" }
          },
          required: ["projectId", "slug"]
        }
      },
      {
        name: "write_project_file",
        description: "Write or update a Markdown file in the project workspace. Creates it if it doesn't exist. Common files: requirements.md, notes.md, architecture.md, decisions.md, changelog.md.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            filename:  { type: "string", description: "Filename with extension (e.g. 'requirements.md', 'notes.md')" },
            content:   { type: "string", description: "Full Markdown content to write" }
          },
          required: ["projectId", "filename", "content"]
        }
      },
      {
        name: "export_graph_as_md",
        description: "Export the project's node graph as a structured Markdown task list. Also saves it as graph.md in the workspace.",
        inputSchema: {
          type: "object",
          properties: { projectId: { type: "string" } },
          required: ["projectId"]
        }
      },
      {
        name: "import_md_as_nodes",
        description: "Parse a Markdown task list and merge/replace the project graph nodes. OpenCode can write a plan in Markdown and push it as graph nodes.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            markdown:  { type: "string", description: "Markdown task list to parse into nodes" },
            mode:      { type: "string", enum: ["replace", "merge"], description: "replace: clear all nodes first. merge: append new nodes. Default: merge" }
          },
          required: ["projectId", "markdown"]
        }
      },
      // ── OKF tools ────────────────────────────────────────────────────────
      {
        name: "list_okf_documents",
        description: "List OKF knowledge documents. Filter by type or projectId.",
        inputSchema: {
          type: "object",
          properties: {
            type:      { type: "string", enum: ["concept", "schema", "runbook", "signal"] },
            projectId: { type: "string" }
          }
        }
      },
      {
        name: "read_okf_document",
        description: "Read the full content of a specific OKF document by slug.",
        inputSchema: {
          type: "object",
          properties: {
            slug:      { type: "string" },
            projectId: { type: "string" }
          },
          required: ["slug"]
        }
      },
      {
        name: "write_okf_document",
        description: "Write or update an OKF knowledge document. OpenCode uses this to document decisions, schemas, runbooks, and signals discovered while executing tasks.",
        inputSchema: {
          type: "object",
          properties: {
            title:     { type: "string" },
            type:      { type: "string", enum: ["concept", "schema", "runbook", "signal"] },
            content:   { type: "string", description: "Markdown content of the knowledge document" },
            projectId: { type: "string", description: "Scope to a project (optional — omit for global)" },
            nodeId:    { type: "string", description: "Graph node that produced this document (optional)" },
            tags:      { type: "array", items: { type: "string" } }
          },
          required: ["title", "type", "content"]
        }
      },
      // ── Skill & Agent Registry tools ─────────────────────────────────────
      {
        name: "list_skills",
        description: "List all installed skills in the Waypoint Skill Registry.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "get_skill_manifest",
        description: "Retrieve full SKILL.md manifest instructions for a specific skill.",
        inputSchema: {
          type: "object",
          properties: { skillName: { type: "string" } },
          required: ["skillName"]
        }
      },
      {
        name: "get_agent_registry",
        description: "Get the live agent registry: all agents, their assigned nodes, statuses (idle/running/done/error), and last output. Use this to see what agents are doing.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string", description: "Filter by project (optional)" },
            status:    { type: "string", enum: ["idle", "queued", "running", "done", "error"], description: "Filter by agent status (optional)" }
          }
        }
      }
    ]
  };
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool Handlers
// ─────────────────────────────────────────────────────────────────────────────
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args } = request.params;
  const requestInfo = extra && extra.requestInfo;
  const authInfo = extra && extra.authInfo;

  const enforceAuth = (requiredRole) => {
    if (requestInfo) {
      if (!authInfo) throw new Error("Authentication required for MCP session.");
      if (requiredRole && authInfo.role !== requiredRole) {
        throw new Error(`Forbidden: Role '${requiredRole}' required.`);
      }
    }
  };

  // Helper: normalize slug from filename or bare slug
  const toSlug = (str) => str.replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9-_]+/g, '-');

  // Helper: find or upsert an mdFile in a project
  const upsertMdFile = (project, slug, filename, content, author = 'opencode') => {
    let file = project.mdFiles.find(f => f.slug === slug);
    if (file) {
      file.content = content;
      file.updatedBy = author;
    } else {
      project.mdFiles.push({ slug, filename, content, createdBy: author, updatedBy: author });
    }
  };

  try {
    switch (name) {

      // ── list_projects ────────────────────────────────────────────────────
      case "list_projects": {
        enforceAuth();
        const projects = await Project.find().sort({ createdAt: -1 });
        const text = projects.map(p => {
          const done = p.nodes.filter(n => n.status === 'done').length;
          return `- **${p.title}**\n  ID: ${p._id}\n  Slug: ${p.name}\n  Nodes: ${p.nodes.length} (${done} done)\n  Files: ${p.mdFiles?.length || 0} md files`;
        }).join("\n\n") || "No projects found.";
        return { content: [{ type: "text", text }] };
      }

      // ── get_project ──────────────────────────────────────────────────────
      case "get_project": {
        enforceAuth();
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const summary = {
          _id: project._id,
          name: project.name,
          title: project.title,
          description: project.description,
          objectives: project.objectives,
          agentConfig: project.agentConfig,
          nodeCount: project.nodes.length,
          nodesByStatus: {
            pending: project.nodes.filter(n => n.status === 'pending').length,
            progress: project.nodes.filter(n => n.status === 'progress').length,
            done: project.nodes.filter(n => n.status === 'done').length
          },
          mdFiles: (project.mdFiles || []).map(f => ({ slug: f.slug, filename: f.filename, updatedBy: f.updatedBy })),
          nodes: project.nodes
        };
        return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
      }

      // ── get_kickoff_questionnaire ─────────────────────────────────────────
      case "get_kickoff_questionnaire": {
        enforceAuth();
        const questionnaire = {
          protocol: "Waypoint Project Kickoff Intake Interview",
          instructions: "Ask the user these 6 core categories to confirm requirements BEFORE building graph nodes.",
          categories: [
            { id: "goals", title: "1. Core Purpose & Goals", question: "What is the primary objective of this project? What problem does it solve?" },
            { id: "targetAudience", title: "2. Target Audience & Users", question: "Who will use this system (e.g. admins, public users, API consumers)?" },
            { id: "techStack", title: "3. Tech Stack & Tools", question: "What frameworks, languages, databases, or UI libraries should be used?" },
            { id: "features", title: "4. Core Features & Workflows", question: "What are the top 3-5 core features or user workflows required?" },
            { id: "integrations", title: "5. Integrations & Third-Party APIs", question: "What external services, OAuth providers, payment gateways, or deployment hosts are needed?" },
            { id: "constraints", title: "6. Boundaries & Non-Functionals", question: "Are there specific security rules, performance targets, or out-of-scope boundaries?" }
          ]
        };
        return { content: [{ type: "text", text: JSON.stringify(questionnaire, null, 2) }] };
      }

      // ── init_project_with_intake ──────────────────────────────────────────
      case "init_project_with_intake": {
        enforceAuth('admin');
        const { reqMd, archMd, generatedPlanText } = formatIntakeDocs(args.title, args.intake);
        const planTextToParse = args.rawText ? `${generatedPlanText}\n\n${args.rawText}` : generatedPlanText;
        const nodes = await parseRawPlan(planTextToParse);

        const objectives = (args.intake.features || []).concat(args.intake.goals ? [args.intake.goals] : []);

        const defaultFiles = [
          { slug: 'requirements', filename: 'requirements.md', content: reqMd, createdBy: 'opencode', updatedBy: 'opencode' },
          { slug: 'architecture', filename: 'architecture.md', content: archMd, createdBy: 'opencode', updatedBy: 'opencode' },
          { slug: 'notes', filename: 'notes.md', content: `# ${args.title} — Kickoff Notes\n\n- Intake confirmed on ${new Date().toLocaleDateString()}\n- Goals: ${args.intake.goals || 'Initial build'}`, createdBy: 'opencode', updatedBy: 'opencode' },
          { slug: 'decisions', filename: 'decisions.md', content: `# ${args.title} — Architecture Decisions\n\n- Tech Stack: ${args.intake.techStack || 'Default'}`, createdBy: 'opencode', updatedBy: 'opencode' }
        ];

        const project = await Project.create({
          name: args.name,
          title: args.title,
          description: args.description || args.intake.goals || '',
          objectives,
          rawText: planTextToParse,
          nodes,
          mdFiles: defaultFiles
        });

        return { content: [{ type: "text", text: `✅ Project '${project.title}' (${project._id}) created via Kickoff Intake Interview!\n  Nodes generated: ${project.nodes.length}\n  Workspace files created: requirements.md, architecture.md, notes.md, decisions.md\n  Objectives: ${objectives.length}` }] };
      }

      // ── create_project ───────────────────────────────────────────────────
      case "create_project": {
        enforceAuth('admin');
        let reqContent = args.rawText || `# ${args.title} — Requirements\n\n_Add requirements here._`;
        let archContent = `# ${args.title} — Architecture\n\n_System component design._`;
        let planToParse = args.rawText || '';

        if (args.intake) {
          const formatted = formatIntakeDocs(args.title, args.intake);
          reqContent = formatted.reqMd;
          archContent = formatted.archMd;
          planToParse = args.rawText ? `${formatted.generatedPlanText}\n\n${args.rawText}` : formatted.generatedPlanText;
        }

        const nodes = planToParse ? await parseRawPlan(planToParse) : [];
        const defaultFiles = [
          { slug: 'requirements', filename: 'requirements.md', content: reqContent, createdBy: 'system', updatedBy: 'system' },
          { slug: 'architecture', filename: 'architecture.md', content: archContent, createdBy: 'system', updatedBy: 'system' },
          { slug: 'notes', filename: 'notes.md', content: `# ${args.title} — Notes\n\n_Agent notes and decisions will appear here._`, createdBy: 'system', updatedBy: 'system' },
          { slug: 'decisions', filename: 'decisions.md', content: `# ${args.title} — Architectural Decisions\n\n_Document key decisions here._`, createdBy: 'system', updatedBy: 'system' }
        ];

        const project = await Project.create({
          name: args.name,
          title: args.title,
          description: args.description || '',
          objectives: args.objectives || [],
          rawText: planToParse,
          nodes,
          mdFiles: defaultFiles
        });

        return { content: [{ type: "text", text: `✅ Project created: ID=${project._id}\n  Nodes=${project.nodes.length}\n  Workspace files: requirements.md, architecture.md, notes.md, decisions.md` }] };
      }

      // ── update_project ───────────────────────────────────────────────────
      case "update_project": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        if (args.description !== undefined) project.description = args.description;
        if (args.objectives !== undefined) project.objectives = args.objectives;
        await project.save();
        return { content: [{ type: "text", text: `✅ Project '${project.title}' updated.` }] };
      }

      // ── parse_and_import_plan ────────────────────────────────────────────
      case "parse_and_import_plan": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const newNodes = await parseRawPlan(args.rawText);
        project.rawText = args.rawText;
        project.nodes = newNodes;
        upsertMdFile(project, 'requirements', 'requirements.md', args.rawText, 'opencode');
        await project.save();
        return { content: [{ type: "text", text: `✅ Parsed raw plan into ${newNodes.length} nodes and saved requirements.md.` }] };
      }

      // ── add_node ─────────────────────────────────────────────────────────
      case "add_node": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const nodeId = `node_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`;
        project.nodes.push({
          id: nodeId,
          parentId: args.parentId || null,
          type: args.type || 'task',
          label: args.label,
          notes: args.notes || '',
          checklist: (args.checklist || []).map((t, i) => ({ id: `chk_${Date.now()}_${i}`, text: t, done: false })),
          status: 'pending',
          agentAssignment: {
            mode: args.skillName ? 'subagent' : 'none',
            skillName: args.skillName || null,
            agentStatus: 'idle'
          }
        });
        await project.save();
        return { content: [{ type: "text", text: `✅ Node '${args.label}' (${nodeId}) added to project.` }] };
      }

      // ── update_node ──────────────────────────────────────────────────────
      case "update_node": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };
        if (args.status !== undefined) node.status = args.status;
        if (args.label !== undefined) node.label = args.label;
        if (args.notes !== undefined) node.notes = args.notes;
        if (Array.isArray(args.checklistUpdates)) {
          for (const upd of args.checklistUpdates) {
            const existing = node.checklist.find(c => c.text.toLowerCase() === upd.text.toLowerCase());
            if (existing) existing.done = upd.done;
            else node.checklist.push({ id: `chk_${Date.now()}`, text: upd.text, done: !!upd.done });
          }
        }
        await project.save();
        return { content: [{ type: "text", text: `✅ Node '${node.label}' updated.` }] };
      }

      // ── assign_task_agent ────────────────────────────────────────────────
      case "assign_task_agent": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };
        node.agentAssignment = {
          mode: args.mode,
          skillName: args.mode === 'subagent' ? (args.skillName || 'coder') : null,
          agentStatus: 'idle',
          assignedAt: new Date()
        };
        await project.save();
        return { content: [{ type: "text", text: `✅ Node '${node.label}' → mode='${args.mode}' skill='${args.skillName || 'none'}'.` }] };
      }

      // ── get_task_context ─────────────────────────────────────────────────
      case "get_task_context": {
        enforceAuth();
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };
        const skillName = node.agentAssignment?.skillName || 'coder';
        const skillManifest = await loadSkillManifest(skillName);
        const okfContext = await buildOKFContext({ verifiedOnly: false, maxDocs: 6 });
        const graphMd = graphToMarkdown(project);
        const noteFile = (project.mdFiles || []).find(f => f.slug === 'notes');
        const context = {
          projectTitle: project.title,
          description: project.description,
          objectives: project.objectives,
          node,
          assignedSkill: skillName,
          skillManifest,
          okfContext,
          projectGraph: graphMd,
          notesFile: noteFile?.content || ''
        };
        return { content: [{ type: "text", text: JSON.stringify(context, null, 2) }] };
      }

      // ── submit_task_result ───────────────────────────────────────────────
      case "submit_task_result": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };
        if (args.status) node.status = args.status;
        if (args.notes) {
          node.notes = (node.notes ? node.notes + '\n\n' : '') + `### OpenCode Output (${new Date().toISOString()}):\n${args.notes}`;
          // Also append to notes.md
          const notesFile = (project.mdFiles || []).find(f => f.slug === 'notes');
          const entry = `\n\n## ${node.label} (${new Date().toLocaleDateString()})\n${args.notes}`;
          if (notesFile) { notesFile.content += entry; notesFile.updatedBy = 'opencode'; }
          else upsertMdFile(project, 'notes', 'notes.md', `# Notes\n${entry}`, 'opencode');
        }
        if (node.agentAssignment) {
          node.agentAssignment.agentStatus = args.status === 'done' ? 'done' : 'running';
          node.agentAssignment.agentOutput = args.notes || '';
        }
        if (Array.isArray(args.checklistUpdates)) {
          for (const upd of args.checklistUpdates) {
            const existing = node.checklist.find(c => c.text.toLowerCase() === upd.text.toLowerCase());
            if (existing) existing.done = upd.done;
            else node.checklist.push({ id: `chk_${Date.now()}`, text: upd.text, done: !!upd.done });
          }
        }
        if (Array.isArray(args.newChildNodes)) {
          for (const child of args.newChildNodes) {
            const childId = `node_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`;
            project.nodes.push({
              id: childId,
              parentId: node.id,
              type: child.type || 'task',
              label: child.label,
              status: 'pending',
              agentAssignment: {
                mode: child.recommendedSkill ? 'subagent' : 'none',
                skillName: child.recommendedSkill || null,
                agentStatus: 'idle'
              }
            });
          }
        }
        await project.save();
        return { content: [{ type: "text", text: `✅ Task result submitted for '${node.label}'. Status='${node.status}'.` }] };
      }

      // ── list_project_files ───────────────────────────────────────────────
      case "list_project_files": {
        enforceAuth();
        const project = await Project.findById(args.projectId).select('title mdFiles');
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const files = project.mdFiles || [];
        if (files.length === 0) return { content: [{ type: "text", text: "No workspace files found. Use write_project_file to create one." }] };
        const text = files.map(f => `📄 ${f.filename}\n   Slug: ${f.slug}\n   By: ${f.updatedBy}\n   Size: ${f.content?.length || 0} chars`).join('\n\n');
        return { content: [{ type: "text", text: `Project: ${project.title}\n\nWorkspace Files:\n\n${text}` }] };
      }

      // ── read_project_file ────────────────────────────────────────────────
      case "read_project_file": {
        enforceAuth();
        const project = await Project.findById(args.projectId).select('mdFiles title');
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const slug = toSlug(args.slug);
        const file = (project.mdFiles || []).find(f => f.slug === slug);
        if (!file) return { isError: true, content: [{ type: "text", text: `File '${args.slug}' not found in project workspace. Use list_project_files to see available files.` }] };
        return { content: [{ type: "text", text: `# ${file.filename}\n\n${file.content}` }] };
      }

      // ── write_project_file ───────────────────────────────────────────────
      case "write_project_file": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const slug = toSlug(args.filename);
        const filename = slug + '.md';
        upsertMdFile(project, slug, filename, args.content, 'opencode');
        await project.save();
        return { content: [{ type: "text", text: `✅ Written ${filename} (${args.content.length} chars) to project workspace.` }] };
      }

      // ── export_graph_as_md ───────────────────────────────────────────────
      case "export_graph_as_md": {
        enforceAuth();
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const md = graphToMarkdown(project);
        upsertMdFile(project, 'graph', 'graph.md', md, 'system');
        await project.save();
        return { content: [{ type: "text", text: md }] };
      }

      // ── import_md_as_nodes ───────────────────────────────────────────────
      case "import_md_as_nodes": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        const newNodes = await parseRawPlan(args.markdown);
        if (args.mode === 'replace') {
          project.nodes = newNodes;
        } else {
          // merge: add only nodes whose labels don't already exist
          const existingLabels = new Set(project.nodes.map(n => n.label.toLowerCase()));
          const toAdd = newNodes.filter(n => !existingLabels.has(n.label.toLowerCase()));
          project.nodes.push(...toAdd);
        }
        upsertMdFile(project, 'requirements', 'requirements.md', args.markdown, 'opencode');
        await project.save();
        const count = args.mode === 'replace' ? newNodes.length : project.nodes.length;
        return { content: [{ type: "text", text: `✅ Imported markdown as nodes (mode=${args.mode || 'merge'}). Total nodes: ${count}.` }] };
      }

      // ── list_okf_documents ───────────────────────────────────────────────
      case "list_okf_documents": {
        enforceAuth();
        const filter = {};
        if (args.type) filter.type = args.type;
        if (args.projectId) filter.projectId = args.projectId;
        const docs = await OKFDocument.find(filter).sort({ updatedAt: -1 });
        if (!docs.length) return { content: [{ type: "text", text: "No OKF documents found." }] };
        const text = docs.map(d =>
          `[${d.type.toUpperCase()}] **${d.title}** (v${d.version || 1})\n  Slug: ${d.slug}\n  Status: ${d.status} | Agent-written: ${d.updatedByAgent}\n  Updated: ${d.updatedAt?.toISOString()?.slice(0, 10)}`
        ).join("\n\n");
        return { content: [{ type: "text", text }] };
      }

      // ── read_okf_document ────────────────────────────────────────────────
      case "read_okf_document": {
        enforceAuth();
        const filter = { slug: args.slug };
        if (args.projectId) filter.projectId = args.projectId;
        const doc = await OKFDocument.findOne(filter);
        if (!doc) return { isError: true, content: [{ type: "text", text: `OKF document '${args.slug}' not found.` }] };
        return { content: [{ type: "text", text: `# ${doc.title}\n**Type:** ${doc.type} | **Status:** ${doc.status} | **Version:** ${doc.version}\n\n${doc.content}` }] };
      }

      // ── write_okf_document ───────────────────────────────────────────────
      case "write_okf_document": {
        enforceAuth('admin');
        const slug = args.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const existing = await OKFDocument.findOne({ slug, projectId: args.projectId || null });
        const newVersion = existing ? (existing.version || 1) + 1 : 1;
        const doc = await OKFDocument.findOneAndUpdate(
          { slug, projectId: args.projectId || null },
          {
            title: args.title,
            slug,
            type: args.type,
            content: args.content,
            projectId: args.projectId || null,
            nodeId: args.nodeId || null,
            tags: args.tags || [],
            status: 'draft',
            generated: true,
            updatedByAgent: true,
            author: 'opencode',
            version: newVersion
          },
          { upsert: true, new: true }
        );
        return { content: [{ type: "text", text: `✅ OKF document '${doc.title}' saved (slug: ${doc.slug}, v${doc.version}).` }] };
      }

      // ── list_skills ──────────────────────────────────────────────────────
      case "list_skills": {
        enforceAuth();
        const diskSkills = await listInstalledSkills();
        const text = diskSkills.map(s =>
          `● **${s.displayName || s.name}** (${s.name} v${s.version || '1.0.0'})\n  Role: ${s.agentRole}\n  ${s.description}`
        ).join("\n\n") || "No skills installed.";
        return { content: [{ type: "text", text }] };
      }

      // ── get_skill_manifest ───────────────────────────────────────────────
      case "get_skill_manifest": {
        enforceAuth();
        const manifest = await loadSkillManifest(args.skillName);
        return { content: [{ type: "text", text: manifest }] };
      }

      // ── get_agent_registry ───────────────────────────────────────────────
      case "get_agent_registry": {
        enforceAuth();
        const filter = {};
        const projects = await Project.find({}).select('title name nodes');
        const agents = [];
        for (const project of projects) {
          for (const node of project.nodes) {
            const aa = node.agentAssignment;
            if (!aa || aa.mode === 'none') continue;
            if (args.projectId && String(project._id) !== args.projectId) continue;
            if (args.status && aa.agentStatus !== args.status) continue;
            agents.push({
              projectId: project._id,
              projectTitle: project.title,
              nodeId: node.id,
              nodeLabel: node.label,
              nodeStatus: node.status,
              agentMode: aa.mode,
              agentSkill: aa.skillName,
              agentStatus: aa.agentStatus,
              lastOutput: aa.agentOutput ? aa.agentOutput.slice(0, 200) + (aa.agentOutput.length > 200 ? '…' : '') : null,
              assignedAt: aa.assignedAt
            });
          }
        }
        if (!agents.length) return { content: [{ type: "text", text: "No agents currently registered." }] };
        const text = agents.map(a =>
          `[${a.agentStatus.toUpperCase()}] ${a.agentSkill || a.agentMode} → "${a.nodeLabel}"\n  Project: ${a.projectTitle} | Node: ${a.nodeId}\n  Task Status: ${a.nodeStatus}\n  ${a.lastOutput ? 'Last output: ' + a.lastOutput : '(no output yet)'}`
        ).join('\n\n');
        return { content: [{ type: "text", text: `Agent Registry (${agents.length} agents)\n\n${text}` }] };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: `Error: ${err.message}` }] };
  }
});

export default server;
