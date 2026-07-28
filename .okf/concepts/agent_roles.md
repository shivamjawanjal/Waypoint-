---
title: Agent Roles
type: concept
status: verified
generated: false
verified: 2026-07-28
author: waypoint-system
tags: [agents, roles, primary, subagent, supervisor]
---

# Agent Roles

Waypoint uses a **Supervisor → Worker** multi-agent architecture powered by LangGraph.

## Primary Agent (Supervisor)

The **Primary Agent** acts as the project manager. It:
- Reads the full project context (nodes, OKF documents, user instructions)
- Decomposes goals into discrete tasks
- Routes each task to the best-matching Subagent Skill
- Synthesises Worker outputs back into the project's node tree
- Handles human-in-the-loop approval gates

**Default Skill**: `planner`  
**LangGraph Node**: `supervisor`  
**Can be overridden**: Yes — any skill with `agentRole: both` can serve as Primary

## Subagent Workers

**Subagents** are specialists invoked by the Supervisor for specific task types:

| Subagent | Skill | Best For |
| :--- | :--- | :--- |
| Planner | `planner` | Task decomposition, roadmap creation |
| Researcher | `researcher` | Context gathering, OKF document creation |
| Coder | `coder` | Implementation, code generation |
| Reviewer | `reviewer` | Code review, quality checks |
| Tester | `tester` | Test suite creation, edge case analysis |
| DevOps | `devops` | Deployment configs, CI/CD pipelines |

## Assignment Modes

| Mode | Description |
| :--- | :--- |
| `none` | Node not assigned to any agent |
| `primary` | Node handled directly by the Primary/Supervisor agent |
| `subagent` | Node delegated to a named Subagent skill |

## Manual vs. Auto Assignment

- **Manual**: User explicitly selects an agent/skill per node in the UI
- **Auto-dispatch**: When enabled, the Supervisor AI picks the best skill for each unassigned node
- **Mixed**: Some nodes manually assigned, others left to Supervisor judgment

Users can **override** any auto-assignment at any time from the node detail panel.
