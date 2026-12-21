---
name: session-retrospective
description: Analyze session telemetry vs workspace baseline, diagnose token/routing/churn/handoff bottlenecks, propose approved improvements to .agent-team/ configs and quickrefs, and persist compact retrospective learnings.
argument-hint: "[optional sessionId or focus]"
disable-model-invocation: true
---

# Session Retrospective (`/session-retrospective`)

Use `/session-retrospective [optional sessionId or focus]` at the end of a session, sprint, or milestone to evaluate quantitative telemetry against the workspace baseline, tune canonical `.agent-team/` configs and quickrefs with explicit human approval, and persist a compact retrospective record.

## 1. Gather Session + Baseline Signals (1 Call)
1. Call `telemetry` **once** with `{ op: "retrospective", project, sessionId?, baselineWindow: "7d" }` (pass `[optional sessionId or focus]` as `sessionId` when it looks like a session ID, or use it to focus diagnosis).
   - **Never** dump or scan raw JSONL session transcripts.
2. Inspect **only** the specific canonical files flagged by the packet (`.agent-team/team.yaml`, `.agent-team/model-index.json`, affected `.agent-team/agents/<role>.md`, `AGENTS.md`, or `*-quickref/SKILL.md`) using targeted symbol searches and narrow line reads.

## 2. Diagnose Top 3–5 Bottlenecks & Wins
Ground every finding in exact metrics and baseline deltas from the retrospective packet:
- **Reasoning Bleed / Tier Mismatch:** `roleComparison` entries where `tierMismatch === true` or a `reasoning` tier spent credits on routine work (`exploration_reads`, `shell_build_tests`, `board_mcp_workflow`).
- **Prompt Cache Misses:** `cacheHitRate < 40%` or negative `cacheHitDeltaPoints` vs baseline (and missed `estimatedPotentialSavingsUsd`).
- **Redundant Reads / Exploration Bloat:** `exploration_reads >= 45%` share or repeated identical file reads (`repeatBurstCount > 0`).
- **Tool Retry / 2-Strike Error Churn:** `twoStrikeViolations > 0` or elevated `errorRate` on tools such as `edit_file` or `run_command`.
- **Context Bloat & Handoff Gaps:** Agent runs reaching `>= 55%` context without `handoff` / `task_split`, or `delegation_overhead_imbalance` (high root orchestration share or trivial subagent spawns).
- **Confirmed Wins:** Call out concrete improvements vs baseline (e.g., higher cache hit rate, zero retry churn, strong Smart Zone adherence) so effective practices are reinforced.

Cross-reference `skills/learn/SKILL.md` for qualitative user corrections or repo invariants discovered during the session, and `skills/model-routing/SKILL.md` for routing policy compliance (`prefer-fallback` / `defer-to-host`, Smart Zone bounds).

## 3. Propose Surgical, Reviewable Canonical Improvements
Every proposed improvement MUST specify:
- **Evidence:** Exact metric, count, or delta from the retrospective packet.
- **Target Canonical File:** `.agent-team/agents/<role>.md`, `.agent-team/model-index.json`, `.agent-team/team.yaml`, `.agent-team/skills/*/SKILL.md`, `AGENTS.md`, or `board { op: "add" }` for an Agent Studio bug/improvement.
- **Exact Minimal Diff** (or exact `agent-studio models set-role` / `set-tier` CLI command).

Hard constraints:
- Keep quickref and skill files **`< 8 KB`**.
- Verify **zero secrets, tokens, or personal credentials**.
- **Never edit compiled IDE outputs directly** (`.agents/`, `.claude/`, `.github/`, or inside `<!-- agent-studio:begin/end -->` blocks).

## 4. Human Approval Gate (`ask_human`) & Deterministic Sync
1. Submit proposed improvements through `ask_human` before editing any file:
   - `title`: `<= 140` chars (e.g., `"Session Retrospective: Proposed Improvements"`).
   - `summary`: `<= 500` chars summarizing session delta vs baseline and top findings.
   - `kind`: `"approval"` or `"question"`, with structured `multi_select` / `single_select` items in `questions[]`, `allowCustomInput: true`, and `timeoutSeconds: 600`.
   - **Chunked Re-Attach Loop:** Whenever `ask_human` returns `status: "pending"` with a `promptId`, immediately call `ask_human({ promptId })` until `status` is `"answered"`, `"expired"`, or `"canceled"`.
   - Fall back to native ask tools or plain text **only** if `ask_human` returns `fallbackRequired: true` (`status: "unavailable"`) or `workflow.humanQuestions === "native-ide"`.
2. Apply **ONLY user-approved edits** to canonical `.agent-team/` / `AGENTS.md` sources (and file any approved Agent Studio items via `board { op: "add" }`).
3. Recompile and verify zero drift:
   - Run `agent-studio sync` (or `npx agent-studio sync`).
   - Run `agent-studio sync --check` and confirm exit code `0` (plus `npm run check` / `npm test` if templates or code were modified).

## 5. Persist Compact Retrospective Record (`docs/retrospectives/`)
1. Write `docs/retrospectives/<YYYY-MM-DD>-<session-short>.md` (**`<= 4 KB`**, max ~30 lines) containing:
   - **Session Scope & Delta vs Baseline** (session ID/IDE, tokens, credits, cache hit %, error rate vs 7d baseline)
   - **Top 3–5 Findings** (bottlenecks + confirmed wins with exact numbers)
   - **Approved Changes Applied** (canonical paths + sync status, or `"None — observation only"`)
   - **Watch Metric for Next Session**
2. Do **not** auto-load past `docs/retrospectives/*.md` files into agent system prompts; only the latest 3 one-line summaries surface on-demand via `telemetry { op: "retrospective" }` and the `Usage` tab's Retrospective History drawer.
