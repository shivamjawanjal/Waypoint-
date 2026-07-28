---
title: Task Decomposition Runbook
type: runbook
status: verified
generated: false
verified: 2026-07-28
author: waypoint-system
tags: [supervisor, decomposition, planning, runbook]
---

# Task Decomposition Runbook

This runbook defines how the Supervisor agent should decompose a project into workable tasks.

## Step 1: Read Project Context

Before decomposing, always read:
1. `project.rawText` — the original AI-generated plan
2. Existing `project.nodes` — to avoid duplicating work already done
3. OKF concepts and schemas relevant to the project type
4. Any node notes left by previous agent runs

## Step 2: Identify the Decomposition Level

Based on the project's current state:
- **Empty project** (no nodes): Create full hierarchy from scratch
- **Has phases only**: Decompose each phase into milestones
- **Has milestones**: Decompose each milestone into file/task nodes
- **Has tasks**: Refine unclear tasks, identify missing steps

## Step 3: Apply the Hierarchy

```
Project
└── Phase (top-level grouping, e.g., "Phase 1: Authentication")
    └── Milestone (deliverable, e.g., "Auth API Complete")
        ├── File (a specific file to create/modify)
        └── Task (a specific action or decision)
```

**Rules:**
- Max 5 phases per project
- Max 7 milestones per phase
- Max 10 tasks per milestone
- Every task must have a clear, actionable label

## Step 4: Recommend Skill Assignments

For each task node, recommend a skill based on:

| Task Keyword | Recommended Skill |
| :--- | :--- |
| research, investigate, clarify, understand | `researcher` |
| implement, create, build, write code, add endpoint | `coder` |
| review, check, audit, validate | `reviewer` |
| test, spec, coverage, edge case | `tester` |
| deploy, docker, ci/cd, pipeline, configure | `devops` |
| plan, roadmap, strategy, design | `planner` |

## Step 5: Set Priority and Dependencies

- Mark tasks as **high priority** if they block other tasks
- Note explicit dependencies in node notes: `"Depends on: <nodeId>"`
- Tasks that can run in parallel should have the same parent and no cross-dependencies

## Step 6: Validate Output

Before finalising the decomposition:
- [ ] Every node has a non-empty label
- [ ] No duplicate node IDs
- [ ] No orphan nodes (all have valid parentId or are root-level)
- [ ] At least one task per milestone
- [ ] Skill recommendations provided for all task-type nodes
