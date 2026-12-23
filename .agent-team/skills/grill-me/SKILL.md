---
name: grill-me
description: Relentlessly interview the user about every branch of a plan, architecture, or design until reaching shared understanding, routing all questions through Agent Studio's ask_human override.
argument-hint: "[topic, plan, or design to interrogate]"
---

# Plan & Design Interrogation (`/grill-me`)

Use `/grill-me [topic, plan, or design]`—or whenever asked to stress-test, interview, or grill the user on a proposal—to walk down every branch of the decision tree until shared understanding is reached and no unexamined ambiguity remains.

## 1. Mandatory `ask_human` Override Contract
When Agent Studio is active (`workflow.humanQuestions !== "native-ide"`), **ALL interview questions MUST be submitted through Agent Studio's `ask_human` override** so the user answers directly in the Studio Messages UI:
- **Antigravity:** `call_mcp_tool` with ToolName `"ask_human"` on the workspace MCP server (`<projectId>-team_agent-studio`) or the global `agent-studio_agent-studio-app` server.
- **Claude Code:** `mcp__agent-studio__ask_human`.
- **VS Code / GitHub Copilot:** `agent_studio_ask_human` (or the `agent-studio` MCP `ask_human` tool).
- **Strict Prohibition:** NEVER call native ask tools (`ask_question`, `AskUserQuestion`, `vscode_askquestions`, `ask_user`, `ask_questions`) while Agent Studio is active.
- **Subagent Rule:** If executing as a subagent without MCP tool access, request `EnableMCPTools: true` or return your structured interview questions to the Coordinator so it submits them via `ask_human`.
- **Fallback Rule:** ONLY fall back to native ask tools or plain-text chat questions if `ask_human` returns `fallbackRequired: true` (`status: "unavailable"`), the Agent Studio MCP server is offline/unconfigured, or `workflow.humanQuestions === "native-ide"`.

## 2. Inspect the Codebase First
Before asking the user anything:
1. Explore the relevant code, configs, schemas, board items, and git history for `[topic, plan, or design]`.
2. **Never ask a question the codebase already answers** (e.g., existing endpoints, schemas, test setup, file layout, or conventions).
3. Ground every interview question in concrete findings, files, and constraints you verified.

## 3. Decision-Tree Interview Loop
Walk down the decision tree systematically, resolving upstream architectural choices before dependent downstream branches:
1. **1–3 Questions Per Turn:** Group only tightly coupled decisions in a single `ask_human` call (never dump a 10-question wall).
2. **Recommend an Answer Every Time:** For every question, form a clear opinionated recommendation with a concise rationale so the user can accept or override in one click.
3. **Exact `ask_human` Payload Structure:**
   - `title`: Short branch title (`<= 140` chars, e.g. `"Grill Me: Persistence & Locking"`).
   - `summary`: Optional concise context or dependency note (`<= 500` chars).
   - `kind`: `"question"` (or `"approval"` when confirming a final plan/tradeoff).
   - `questions`: 1–3 items, each with:
     - `id`: Stable kebab/snake slug (optional).
     - `header`: Short badge/topic label (optional).
     - `question`: Focused, unambiguous question text.
     - `type`: `"single_select"` | `"multi_select"` | `"text"`.
     - `options`: `{ id?, label, description?, recommended? }[]` — mark your recommended choice with `recommended: true` and state the rationale in `description`.
     - `allowCustomInput`: `true` — always enable custom text input so the user can enter nuances or overrides in the Studio Messages UI.
     - `defaultValue`: Optional default text when `type` is `"text"`.
4. **Probe Edge Cases & Failure Modes:** After core design choices settle, explicitly interrogate failure modes, concurrency/locking, backwards compatibility, security boundaries, error handling, and verification criteria until every open branch is closed.
5. **Multi-Session Fog Pivot (`/wayfinder`):** If breadth-first interrogation reveals an initiative too large or ambiguous to resolve in one session (many dependent unknowns still in fog of war), pause deep drilling and offer to chart a local discovery map via `/wayfinder` (`skills/wayfinder`).

## 4. Decision Summary & Next Step
Once every branch of the decision tree is resolved:
1. Output a concise **Decision Summary** covering:
   - **Resolved Decisions & Rationale**
   - **Explicit Non-Goals & Constraints**
   - **Edge Cases, Failure Modes & Mitigations**
   - **Verification Criteria & Proposed Test Seams**
2. Offer (via `ask_human`) to persist the outcome by synthesizing directly into a technical spec (`skills/architecture-spec` zero-interview synthesis mode—no redundant re-interviewing), sharpening `docs/GLOSSARY.md` inline if enabled, or recording items via `agent-studio` MCP `board`.
