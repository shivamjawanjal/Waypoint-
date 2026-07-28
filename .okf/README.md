---
title: OKF Knowledge Index
type: index
status: verified
generated: false
verified: 2026-07-28
author: waypoint-system
tags: [index, navigation, okf]
---

# Waypoint Open Knowledge Format (OKF) v0.2

This directory contains the structured knowledge base that Waypoint's AI agents consume before executing tasks. All documents follow **Google OKF v0.2** — Markdown files with YAML frontmatter trust signals.

## Knowledge Map

| Type | Directory | Contents |
| :--- | :--- | :--- |
| `concept` | `concepts/` | Business definitions, domain terminology, agent roles |
| `schema` | `schemas/` | Data structure definitions for projects, nodes, skills |
| `runbook` | `runbooks/` | Step-by-step agent procedures and methodologies |
| `signal` | `signals/` | Trust metadata, provenance, and verification rules |

## OKF v0.2 Trust Signals

Every document must include these frontmatter fields:

```yaml
generated: false    # Was this created by an AI? (true/false)
verified: false     # Has a human reviewed this? (true/false)
status: draft       # draft | verified | deprecated
```

## How Agents Use This Knowledge

1. Before a run, the **Supervisor** reads all `verified` documents for the project scope.
2. Each **Subagent Worker** reads documents tagged for its domain before executing.
3. Agents can create new `draft` OKF documents during runs — these appear in the OKF Browser in the UI.
4. Humans review and verify agent-generated documents via the OKF Browser panel.

## Directory Index

- [Agent Roles](concepts/agent_roles.md)
- [Project Structure](concepts/project_structure.md)
- [Node Schema](schemas/node_schema.md)
- [Skill Schema](schemas/skill_schema.md)
- [Task Decomposition Runbook](runbooks/task_decomposition.md)
- [Skill Assignment Runbook](runbooks/skill_assignment.md)
- [Trust Signals Reference](signals/trust_signals.md)
