---
name: handoff
description: Checkpoint context-budget handoffs, inspect pending handoff/split queues via board handoff_pack, and dispatch fresh-context workers via handoff-dispatcher respecting per-IDE nesting and native compact rules.
argument-hint: "[optional itemId or queue]"
---

# Context Handoff & Dispatcher Playbook (`/handoff`)

Use `/handoff [itemId]` whenever an agent reaches the **55% Drift/Handoff threshold** (`DEFAULT_CONTEXT_THRESHOLDS`: warn `45%`, handoff `55%`, compact `70%`), `PreCompact` fires, or you want to drain `[PENDING_HANDOFF]` / `[PENDING_SPLIT]` items cleanly at 0% context.

## 1. Board-Tracked Work vs. Native `/compact`
- **Board-Tracked Work (`design` / `dev` / `test`):** Call `board { op: "handoff", itemId, kind: "fresh_context" | "task_split", summary, modifiedFiles, verifiedChecks, decisions, remainingWork, continuationBrief, targetRole?, recommendedTier?, rerouteReason?, compactFocus?, splitProposals? }` and publish reusable digests via `context_pool { op: "put", ... }`.
- **Exploratory / Non-Board Chats:** Prefer native `/compact` with an explicit preservation checklist (modified files, verified checks, key decisions, exact next step) rather than creating synthetic board handoffs.

## 2. Pack & Dispatch via `handoff-dispatcher`
1. **Queue Check:** Run `board { op: "handoff_pack" }` (no `itemId`) to list all pending handoffs and splits sorted by priority.
2. **Single-Call Dispatch Pack:** Run `board { op: "handoff_pack", itemId, ide }` to fetch the prefix-first `context_pool` pack, validated handoff brief, target role/tier, fallback `compactFocus`, and IDE-specific dispatch guidance.
3. **Split Execution (`board { op: "split" }`):** For `PENDING_SPLIT` items, atomically materialize child tasks with non-overlapping scopes before dispatching fresh workers:
   - **Vertical Tracer-Bullet Slices:** Prefer narrow, end-to-end verifiable slices sized for `<= 40%` smart zone rather than horizontal layer-only slices; schedule preparatory **prefactoring** tasks upstream in `deps` (*"make the change easy, then make the easy change"*).
   - **Expand–Contract for Wide Refactors:** When a mechanical cross-cutting refactor (rename/retype across many call sites) cannot land green as a vertical slice, split it as `expand` (add new form alongside old) -> batched `migrate` tasks (blocked by `expand`) -> `contract` (remove old form once all callers migrate).
4. **Strict Boundaries:** `handoff-dispatcher` stays read-only (no edits/shell/direct `board.json` writes), runs on `fast`/`balanced` tier (never `reasoning`), and never transitions items `test -> done`.

## 3. IDE-Specific Execution Rules
- **Antigravity:** Nested `invoke_subagent` is supported; `orchestrator` delegates pending handoffs/splits to `handoff-dispatcher`, or start a fresh top-level `handoff-dispatcher` conversation for orchestrator self-handoff. Advisories arrive via MCP/telemetry at 55% (no `PreCompact` hook).
- **Claude Code:** Flat 1-level delegation only (subagents cannot call `Agent`). Inside an active session, `handoff-dispatcher` compiles the pack/split and returns a minimal brief for a single top-level `Agent` call; for fresh sessions, run `claude --agent handoff-dispatcher`. If `PreCompact` proceeds to `/compact`, pass the `compactFocus` checklist.
- **VS Code / GitHub Copilot:** Flush active state to `board` + `context_pool` on `preCompact` before silent truncation, then transfer to top-level `handoff-dispatcher` (via chat picker or `handoffs:`) to invoke `agent` / `runSubagent`.
