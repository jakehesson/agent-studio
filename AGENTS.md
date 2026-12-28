# Agent Studio — Workspace Guidelines

This repository hosts **Agent Studio** (`agent-studio`) — the IDE-agnostic multi-agent orchestration CLI, QA-gated Agile Board MCP server, Web Studio UI, VS Code / Antigravity extension, and native Antigravity MCP App.

## Architecture & Key Files
- `src/` — Core Node/TS CLI (`agent-studio`), stdio MCP server (`projects`, `board`, `testrun`, `telemetry`, `open_studio`), `.agent-team/` multi-IDE compiler (`antigravity`, `claude-code`, `copilot-vscode`), 3-layer Model Index (`src/models/`), and hybrid telemetry aggregator.
- `web/` — Unified Vite Web Studio & single-file SEP-1865 MCP App (`app.html`) with Galaxy Z Fold 7 three-tier responsive layout.
- `extension/` — Thin VS Code / Antigravity `.vsix` extension with automatic host-IDE and workspace scoping (`embed=1`).
- `antigravity-plugin/` — Native Antigravity MCP App plugin packager (`~/.gemini/config/plugins/agent-studio/`).
- `.agent-team/` — Canonical team manifest (`team.yaml`), model index (`model-index.json`), agent prompts, and portable skills compiled via `npx agent-studio sync`.
- `pipeline/board.example.json` — Example Agile Board schema file (local `pipeline/board.json` is gitignored and managed only via `agent-studio` MCP or `npx agent-studio board`).

## Development Rules
1. **Follow the Agile Board**: Track all work via the `agent-studio` MCP (`board` / `testrun` tools) or `npx agent-studio board`. Never hand-edit `pipeline/board.json`.
2. Keep telemetry and session discovery **project-agnostic** (discover agents dynamically; never hardcode project-specific agent names).
3. Run Agent Studio verification checks (`npm run check && npm test`, `npm --prefix web run check && npm --prefix web run build`, and `node dist/cli/index.js sync --check`) before finishing changes.
4. **IDE Extension Scoping Invariant**:
   - When running inside the IDE extension (`embed=1`), detect the host IDE (`antigravity` vs `copilot-vscode` from `vscode.env.appName`) and primary open workspace root, and scope **all** views, API calls, Sidebar items, and Status Bar counts strictly to that **host IDE** and **current workspace**.
   - Hide cross-IDE and cross-project UI chrome in embedded extension mode (multi-project switcher, other-IDE pills, other-IDE Doctor cards & Usage Guides, other-IDE Team definitions/skills).
   - Keep full multi-IDE + multi-project switching intact when running as the standalone Web Studio (`agent-studio serve` in a browser without `embed=1`).
5. **Core Token-Efficiency Invariant**:
   - Every Agent Studio blueprint (`src/templates/`), compiled IDE team rules block (`renderSharedTeamRules`), and onboarded `.agent-team/` repository must include **Token & Context Discipline** as an always-on core rule and **`skills/token-efficiency/SKILL.md`** as a core skill for all agents across Antigravity, Claude Code, and GitHub Copilot / VS Code.
6. **SemVer Versioning Invariant**:
   - Bump minor (`0.x.0 -> 0.(x+1).0`) when features are added; bump patch (`0.x.y -> 0.x.(y+1)`) for standalone bug-fix releases.
   - Keep `"version"` synchronized in lockstep across `package.json`, `extension/package.json`, and `web/package.json`.
   - Derive the packaged VSIX filename dynamically from `extension/package.json`'s `version` (`agent-studio-<version>.vsix`).
7. **Mockups Gallery & Feedback Wait Invariant**:
   - All UI/UX mockups and interactive HTML prototypes MUST be written into the project's configured `mockupsDirs` (`docs/mockups/<slug>/mockup.html` so each mockup gets its own isolated `FEEDBACK.md`, or `docs/mockups/<slug>.html`) so they appear automatically in Agent Studio's **Mockups** tab — never solely inside conversation artifact directories.
   - Never forbid `ux-designer` (or any designer subagent) from writing to `docs/mockups/` or calling `ask_human`; after publishing a mockup, the designer MUST prompt the human via `ask_human` with `timeoutSeconds: 600` (wait up to **10 minutes**) to review the mockup in the **Mockups** tab. Each canonical mockup allows at most **one** active pending prompt (calling `ask_human({ mockupId })` supersedes any prior pending prompt for that mockup; never stack duplicates across retries). Whenever `ask_human` returns `status: "pending"` with a `promptId` (chunked 150s checkpoint to stay under 3-minute MCP transport caps), immediately re-attach via `ask_human({ promptId })` until `answered`, `expired`, or `canceled`, and incorporate feedback from `ask_human` or `FEEDBACK.md` before finishing.
   - For continuous multi-round or multi-mockup feedback loops, use `mockup-dispatcher` + the blocking `watch_mockup_feedback` MCP tool (150s checkpoint with `watchId` + `cursor`) rather than polling loops.
8. **Live Execution Progress Checklist Invariant**:
   - Every compiled IDE team rules block (`renderSharedTeamRules` in `src/compiler/shared.ts`) and the global Antigravity plugin rules (`antigravity-plugin/scripts/build-plugin.mjs`) must instruct agents to emit and maintain their host checklist tool (`update_steps` in Antigravity, `TodoWrite`/`TaskCreate`+`TaskUpdate` in Claude Code, `manage_todo_list` in VS Code Copilot) on multi-step (`>= 3` phase) tasks so Agent Studio renders live session progress bars across all projects.
9. **Durable Learnings (`/learn`)**:
   - Persist verified mockup, dispatcher, and workflow conventions directly in `AGENTS.md` / quickrefs without storing secrets; never poll `FEEDBACK.md` or `board` in a loop, and never issue duplicate `ask_human` prompts when `status: "timeout"` is retryable or superseded.
