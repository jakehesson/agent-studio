---
name: agile-board-workflow
description: Manage sprints, backlog items, bugs, and QA-gated lifecycle transitions via the agent-studio MCP server.
---

# Agile Board Workflow

## Core Invariants
1. **Single Source of Truth:** Track all sprint work in `pipeline/board.json` exclusively through the `agent-studio` MCP (`board`, `testrun`, `projects`) or `agent-studio board ...` CLI.
2. **Never Hand-Edit `board.json`:** Direct edits bypass atomic locking, audit notes, and QA gate enforcement (and are blocked by `PreToolUse` hooks).
3. **Lifecycle Stages:** `ready -> design -> dev -> test -> done`.
4. **QA Gate:** Moving an item `test -> done` is rejected by the MCP server unless a closed, passing `testrun` covers its required suite.

## Standard Operations
- Inspect sprint status: `board { op: "status" }`
- Find next unblocked item: `board { op: "next" }`
- Inspect item details: `board { op: "show", itemId: "<ID>" }`
- Add work or bug: `board { op: "add", type: "task|story|bug", title: "...", role: "...", feature: "<slug>" }` (optional `feature` auto-upserts in `board.features` with deterministic color; optional `featureTitle`, `featureColor`, `featureSummary`)
- **Work-item hierarchy (`parent_id`):** Pass `parentId` on `board { op: "add" }` to attach a Task/Bug/Spike under a parent Story (auto-inherits `parent.feature` when `feature` is omitted).
  Use `board { op: "link", itemId: "<ID>", parentId: "<PARENT_ID>" }` to group/reparent existing Tasks/Bugs/Spikes under parent Stories (ADO PBI hierarchy; omit `parentId` or pass `--clear` in CLI to unlink).
- Record progress note: `board { op: "note", itemId: "<ID>", text: "..." }`
- Checkpoint context handoff: `board { op: "handoff", itemId: "<ID>", kind: "fresh_context|task_split", summary: "...", modifiedFiles: [...], remainingWork: [...], continuationBrief: "..." }`
- Execute orchestrator split: `board { op: "split", itemId: "<ID>" }` (creates child tasks from `split_proposals` and sets `split_from`)
- Transition state: `board { op: "move", itemId: "<ID>", state: "design|dev|test|done" }`
- Manage features: `board { op: "feature", action: "list|create|update|assign|unassign|archive", feature: "<slug>" }` (`archive` preserves items)
- Check release gate: `board { op: "gate" }`

## Feature Swimlanes & Column Presets
- **Tagging & Split Inheritance:** Pass a shared kebab-case `feature` slug on `board { op: "add" }` (or `board { op: "feature", action: "create" | "assign" }`) to group multi-item initiatives into Feature Swimlanes; `board { op: "split" }` inherits `parent.feature` automatically.
- **Cross-Session Tracking:** Mutating ops (`add`, `move`, `note`, `owner`, `handoff`, `split`, `feature`) record `sessionId`/`ide` into the feature's `sessions[]` ring buffer (max 20) for Live Studio jump links in Swimlanes.
- **Custom Column Presets (`workflow.boardColumns`):** Optionally define visual-only column presets (`defaultPreset`, `presets[]` with 1-level `children` groups or leaf `states`) in `.agent-team/team.yaml` without altering lifecycle states or the QA Gate.

## Context Handoff vs. Native Compact
- **Board-Tracked Work (`design` / `dev` / `test`):** Prefer structured `board { op: "handoff" }` (paired with `context_pool { op: "put" }` / `op: "pack"`) at the **55% context threshold** (`DEFAULT_CONTEXT_THRESHOLDS`: warn `45%`, handoff `55%`, compact `70%`). Always populate `modifiedFiles`, `verifiedChecks`, `decisions`, `remainingWork`, and `continuationBrief` (plus `splitProposals` for `kind: "task_split"`) so the replacement worker starts cleanly at 0% context without prose drift.
- **Exploratory / Non-Board Sessions:** Native `/compact` is preferred for short, interactive, non-board chat threads where preserving live thread continuity matters more than a 0%-context reset. When `PreCompact` fires on active work, preserve exact modified files, verified checks, decisions, and next steps in compact instructions (or flush to `board` + `context_pool` first).
- **Handoff Dispatch & IDE Nesting Rules:**
  - Any dedicated handoff dispatcher/preparer role must run on `fast`/`balanced` tier (never `reasoning`), remain strictly read-only, and never bypass the QA gate (`test -> done`).
  - **Antigravity:** Supports nested `invoke_subagent` (autonomous subagent dispatch or top-level fresh conversation); relies on MCP/telemetry advisories rather than a `PreCompact` hook.
  - **Claude Code:** Flat 1-level delegation only (subagents cannot call `Agent`); use a `fast` subagent for checkpoint validation/`split`/brief prep or a top-level resume session (`claude --agent ...`), and pair `PreCompact` with board-derived `/compact` focus hints.
  - **VS Code / GitHub Copilot:** Flush state to `board.json` + `context_pool` on `preCompact` before silent truncation, and use top-level chat `handoffs:` transfers when delegating to a fresh dispatcher/role.
