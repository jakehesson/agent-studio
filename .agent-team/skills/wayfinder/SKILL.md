---
name: wayfinder
description: Opt-in multi-session discovery map for large, ambiguous initiatives (fog of war) — tracks decisions, research, prototypes, and grilling frontiers locally via docs/discovery/ and context_pool until ready for architecture-spec.
argument-hint: "[loose idea or docs/discovery/<slug>-map.md]"
disable-model-invocation: true
---

# Wayfinder — Multi-Session Discovery Map (`/wayfinder`)

Use `/wayfinder [loose idea or map path]` **only** when an initiative is too large or ambiguous for a single `/grill-me` session and downstream questions are still hidden in **fog of war**.

## Core Principles
1. **Plan Decisions, Don't Implement:** Wayfinder resolves open architectural/product decisions until the route to the destination is clear; it does **not** ship production code. Once the frontier and fog are clear, hand off cleanly to `skills/architecture-spec` (zero-interview synthesis) and `board { op: "add" }`.
2. **Bailout When There Is No Fog:** If initial breadth-first `/grill-me` shows the work fits comfortably in one session with clear scope, **do not create a map**—proceed directly to `/grill-me` or `skills/architecture-spec`.
3. **Local-First, Zero-Bloat Storage (No External Tracker or Throwaway Git Branches):**
   - Store the canonical map at `docs/discovery/<slug>-map.md` (and detailed decision notes at `docs/discovery/<slug>/<id>-<topic>.md` when needed), optionally mirroring a compact index via `context_pool { op: "put", kind: "architecture_note", ... }`.
   - **Never** push unmerged `research/*` git branches and **never** force pure discovery questions through QA-gated `board.json` `test -> done` transitions.
   - **Never** auto-inject `docs/discovery/` files into `AGENTS.md` or routine agent system prompts—load only the low-res map on demand and zoom into linked decision notes only when relevant.
4. **Refer by Name:** Always reference maps and decision tickets by human-readable title + ID (e.g., `Auth Session Model (D-02)`) in narration and `ask_human` prompts—never opaque walls of bare IDs.
5. **Mandatory `ask_human` Contract:** Route all HITL questions and confirmations through Agent Studio's `ask_human` MCP override (never native ask tools or plain-text yes/no prompts).

## Map Layout (`docs/discovery/<slug>-map.md`)
Keep the map compact so every fresh session orients cheaply:
- **`## Destination`:** 1–2 lines defining what reaching the end of discovery produces (e.g., locked spec + ADR + sprint breakdown). Fixes scope.
- **`## Notes`:** Domain constraints, standing skills/invariants to consult, and key workspace references.
- **`## Decisions So Far`:** One-line gist + clickable link per resolved decision (`- [Title (D-01)](./<slug>/D-01-topic.md): <one-line answer>`). Single source of truth—never duplicate full detail in the map.
- **`## Active Decision Frontier`:** Open decision tickets with ID, Title, Type (`research | prototype | grilling | task`), `Blocked by`, and status (`open | claimed`). A ticket is on the **frontier** when all blockers are resolved.
- **`## Not Yet Specified` (Fog of War):** Coarse in-scope areas that cannot yet be phrased as sharp questions because they depend on open decisions. Do not pre-slice fog prematurely; graduate patches into sharp tickets only once upstream answers clear them.
- **`## Out of Scope`:** Work explicitly ruled beyond the destination (plus any mis-scoped ticket closed with a 1-line rationale). Never graduates and never appears in `Decisions So Far`.

## Decision Ticket Types
- **`research` (AFK):** Spawn a read-only `research` subagent (`fast`/`balanced` tier) to inspect repo code, configs, or docs and publish findings to `context_pool` / `docs/discovery/<slug>/D-NN-*.md`. Usually blocks a downstream `grilling` ticket.
- **`prototype` (HITL):** Delegate to `ux-designer` to publish a CSP-safe `docs/mockups/<slug>/mockup.html` and iterate via `ask_human({ mockupId })` (`timeoutSeconds: 600` with chunked re-attach). Link the mockup path on resolution.
- **`grilling` (HITL):** Run `/grill-me` via `ask_human` (1–3 opinionated questions per turn). The agent never answers HITL decisions on the user's behalf.
- **`task` (HITL or AFK):** Non-deliverable prerequisite required strictly to unblock a decision (e.g., inspect a sample payload or verify an external API capability).

## Two Modes
### Mode A — Chart the Map (Loose Idea)
1. Run breadth-first `/grill-me` via `ask_human` to lock **Destination** first, then fan out across open unknowns without going deep on any one branch.
2. If no fog remains, stop and pivot directly to `skills/architecture-spec`.
3. Write `docs/discovery/<slug>-map.md` with sharp initial tickets + `Blocked by` edges and coarse fog in `Not Yet Specified`.
4. Optionally fire parallel read-only AFK `research` subagents for unblocked `research` tickets; then stop (charting is one session's work).

### Mode B — Work the Frontier (Existing Map)
1. Load only the low-res map (`docs/discovery/<slug>-map.md`) and identify the next unblocked frontier ticket (or the ticket named by the user).
2. Zoom on demand into linked `Decisions So Far` notes or `context_pool` entries needed for that ticket.
3. Resolve the ticket according to its type (`research`, `prototype`, `grilling`, `task`).
4. Record full findings/rationale in `docs/discovery/<slug>/D-NN-<topic>.md` (and `context_pool` if reusable), add a 1-line gist to `Decisions So Far`, remove it from `Active Decision Frontier`, graduate newly sharpened fog into fresh tickets, and move any out-of-scope discoveries to `Out of Scope`.
5. Pause after resolving a HITL decision (or whenever approaching the **45% warn / 55% handoff** context threshold) so the next session starts clean at 0% context. When `Active Decision Frontier` and `Not Yet Specified` are both empty, offer zero-interview synthesis into `skills/architecture-spec` via `ask_human`.
