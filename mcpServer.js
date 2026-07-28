import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import Project from "./models/Project.js";
import Skill from "./models/Skill.js";
import OKFDocument from "./models/OKFDocument.js";
import { listInstalledSkills, loadSkillManifest } from "./agent/skillRouter.js";
import { readAllOKFDocuments, buildOKFContext } from "./agent/okf/reader.js";
import { parseRawPlan } from "./agent/planParser.js";

const server = new Server(
  {
    name: "waypoint-opencode-mcp-server",
    version: "2.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// 1. Tool definitions for OpenCode
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "list_projects",
        description: "List all projects in Waypoint showing project IDs, slugs, titles, and node counts.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "get_project",
        description: "Retrieve a project by ID with all its nodes, status, and agent assignments.",
        inputSchema: {
          type: "object",
          properties: { projectId: { type: "string", description: "MongoDB Project ID" } },
          required: ["projectId"]
        }
      },
      {
        name: "create_project",
        description: "Create a new project plan. If rawText is provided, it will be automatically parsed into nodes.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short identifier/slug (e.g. 'auth-system')" },
            title: { type: "string", description: "Human readable title" },
            rawText: { type: "string", description: "Optional raw Markdown plan text to auto-structure" }
          },
          required: ["name", "title"]
        }
      },
      {
        name: "parse_and_import_plan",
        description: "Parse raw Markdown plan text into structured nodes and import into an existing project.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string", description: "MongoDB Project ID" },
            rawText: { type: "string", description: "Raw Markdown implementation plan text" }
          },
          required: ["projectId", "rawText"]
        }
      },
      {
        name: "add_node",
        description: "Add a node (phase, milestone, file, task) to a project.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            parentId: { type: "string", description: "Parent node ID (null for root)" },
            type: { type: "string", enum: ["phase", "milestone", "file", "task"] },
            label: { type: "string", description: "Node title/label" },
            skillName: { type: "string", description: "Optional skill to assign (e.g. 'coder', 'researcher', 'reviewer', 'tester', 'devops')" }
          },
          required: ["projectId", "label"]
        }
      },
      {
        name: "update_node",
        description: "Update a node's label, status, notes, or assignment.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId: { type: "string" },
            status: { type: "string", enum: ["pending", "progress", "done"] },
            label: { type: "string" },
            notes: { type: "string" }
          },
          required: ["projectId", "nodeId"]
        }
      },
      {
        name: "assign_task_agent",
        description: "Assign a project node/task to Primary Agent or a specific Subagent skill.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId: { type: "string" },
            mode: { type: "string", enum: ["none", "primary", "subagent"] },
            skillName: { type: "string", description: "Subagent skill: planner, researcher, coder, reviewer, tester, devops" }
          },
          required: ["projectId", "nodeId", "mode"]
        }
      },
      {
        name: "get_task_context",
        description: "Fetch task details, SKILL.md manifest, and Google OKF context for OpenCode execution.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId: { type: "string" }
          },
          required: ["projectId", "nodeId"]
        }
      },
      {
        name: "submit_task_result",
        description: "OpenCode submits task execution results (status, notes, completed checklist items, child nodes, OKF docs).",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId: { type: "string" },
            status: { type: "string", enum: ["pending", "progress", "done"] },
            notes: { type: "string", description: "Markdown results to attach to the node" },
            checklistUpdates: {
              type: "array",
              items: {
                type: "object",
                properties: { text: { type: "string" }, done: { type: "boolean" } }
              }
            },
            newChildNodes: {
              type: "array",
              items: {
                type: "object",
                properties: { label: { type: "string" }, type: { type: "string" }, recommendedSkill: { type: "string" } }
              }
            }
          },
          required: ["projectId", "nodeId"]
        }
      },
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
        name: "list_okf_documents",
        description: "List Google OKF knowledge documents (concepts, schemas, runbooks, signals).",
        inputSchema: {
          type: "object",
          properties: { type: { type: "string", enum: ["concept", "schema", "runbook", "signal"] } }
        }
      },
      {
        name: "add_okf_document",
        description: "Add or update a Google OKF knowledge document.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            type: { type: "string", enum: ["concept", "schema", "runbook", "signal"] },
            content: { type: "string", description: "Markdown knowledge content" },
            projectId: { type: "string" }
          },
          required: ["title", "type", "content"]
        }
      }
    ]
  };
});

// 2. Handle tool invocations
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

  try {
    switch (name) {
      case "list_projects": {
        enforceAuth();
        const projects = await Project.find().sort({ createdAt: -1 });
        const text = projects.map(p =>
          `- ID: ${p._id}\n  Slug: ${p.name}\n  Title: ${p.title}\n  Nodes: ${p.nodes.length}`
        ).join("\n\n") || "No projects found.";
        return { content: [{ type: "text", text }] };
      }

      case "get_project": {
        enforceAuth();
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };
        return { content: [{ type: "text", text: JSON.stringify(project.toObject(), null, 2) }] };
      }

      case "create_project": {
        enforceAuth('admin');
        const nodes = args.rawText ? await parseRawPlan(args.rawText) : [];
        const project = await Project.create({
          name: args.name,
          title: args.title,
          rawText: args.rawText || '',
          nodes
        });
        return { content: [{ type: "text", text: `Project created: ID=${project._id}, Nodes=${project.nodes.length}` }] };
      }

      case "parse_and_import_plan": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };

        const newNodes = await parseRawPlan(args.rawText);
        project.rawText = args.rawText;
        project.nodes = newNodes;
        await project.save();

        return { content: [{ type: "text", text: `Successfully parsed raw plan into ${newNodes.length} nodes for project ${project._id}.` }] };
      }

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
          status: 'pending',
          agentAssignment: {
            mode: args.skillName ? 'subagent' : 'none',
            skillName: args.skillName || null,
            agentStatus: 'idle'
          }
        });
        await project.save();
        return { content: [{ type: "text", text: `Node '${args.label}' (${nodeId}) added to project ${args.projectId}.` }] };
      }

      case "update_node": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };

        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };

        if (args.status) node.status = args.status;
        if (args.label) node.label = args.label;
        if (args.notes !== undefined) node.notes = args.notes;

        await project.save();
        return { content: [{ type: "text", text: `Node '${node.label}' (${args.nodeId}) updated.` }] };
      }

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
        return { content: [{ type: "text", text: `Assigned node '${node.label}' to mode='${args.mode}' skill='${args.skillName || 'none'}'.` }] };
      }

      case "get_task_context": {
        enforceAuth();
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };

        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };

        const skillName = node.agentAssignment?.skillName || 'coder';
        const skillManifest = await loadSkillManifest(skillName);
        const okfContext = await buildOKFContext({ verifiedOnly: false, maxDocs: 6 });

        const taskContext = {
          projectTitle: project.title,
          node,
          assignedSkill: skillName,
          skillManifest,
          okfContext
        };
        return { content: [{ type: "text", text: JSON.stringify(taskContext, null, 2) }] };
      }

      case "submit_task_result": {
        enforceAuth('admin');
        const project = await Project.findById(args.projectId);
        if (!project) return { isError: true, content: [{ type: "text", text: `Project ${args.projectId} not found.` }] };

        const node = project.nodes.find(n => n.id === args.nodeId);
        if (!node) return { isError: true, content: [{ type: "text", text: `Node ${args.nodeId} not found.` }] };

        if (args.status) node.status = args.status;
        if (args.notes) node.notes = (node.notes ? node.notes + '\n\n' : '') + '### OpenCode Output:\n' + args.notes;

        if (Array.isArray(args.checklistUpdates)) {
          for (const update of args.checklistUpdates) {
            const existing = node.checklist.find(c => c.text.toLowerCase() === update.text.toLowerCase());
            if (existing) existing.done = update.done;
            else node.checklist.push({ id: `chk_${Date.now()}`, text: update.text, done: !!update.done });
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
        return { content: [{ type: "text", text: `Task result submitted for '${node.label}'. Status='${node.status}'.` }] };
      }

      case "list_skills": {
        enforceAuth();
        const diskSkills = await listInstalledSkills();
        const text = diskSkills.map(s =>
          `● ${s.displayName || s.name} (${s.name} v${s.version || '1.0.0'})\n  Role: ${s.agentRole}\n  Description: ${s.description}`
        ).join("\n\n") || "No skills installed.";
        return { content: [{ type: "text", text }] };
      }

      case "get_skill_manifest": {
        enforceAuth();
        const manifest = await loadSkillManifest(args.skillName);
        return { content: [{ type: "text", text: manifest }] };
      }

      case "list_okf_documents": {
        enforceAuth();
        const docs = await readAllOKFDocuments({ type: args.type });
        const text = docs.map(d =>
          `[${d.type.toUpperCase()}] ${d.title}\n  Path: ${d.filePath}\n  Status: ${d.status}`
        ).join("\n\n") || "No OKF documents found.";
        return { content: [{ type: "text", text }] };
      }

      case "add_okf_document": {
        enforceAuth('admin');
        const slug = args.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const doc = await OKFDocument.findOneAndUpdate(
          { slug },
          {
            title: args.title,
            slug,
            type: args.type,
            content: args.content,
            projectId: args.projectId || null,
            status: 'draft',
            generated: true,
            author: 'opencode'
          },
          { upsert: true, new: true }
        );
        return { content: [{ type: "text", text: `OKF document '${doc.title}' created (${doc._id}).` }] };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: `Error: ${err.message}` }] };
  }
});

export default server;
