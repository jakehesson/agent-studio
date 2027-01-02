# Agent Studio

[![CI](https://github.com/jakehesson/agent-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/jakehesson/agent-studio/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.42.0-emerald.svg)](CHANGELOG.md)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)

> [!NOTE]
> **AI-Assisted Development Disclosure:** Agent Studio is built and maintained using AI coding agents orchestrated via Agent Studio itself (across **Antigravity**, **Claude Code**, and **GitHub Copilot / VS Code**), with human oversight and automated QA-gated verification.

**IDE-agnostic multi-agent orchestration, QA-gated Agile Board MCP, and unified live monitoring studio** for **Antigravity**, **Claude Code**, and **GitHub Copilot / VS Code**.

Author your team roster, skills, workflow guardrails, and verification checkpoints once in `.agent-team/`—compile them deterministically across every IDE with SHA-256 drift detection, enforce strict QA gates via stdio MCP + `PreToolUse` hooks, and monitor every multi-agent session live from one local Web Studio, IDE extension, or native Antigravity MCP App.

![Agent Studio Live Studio Walkthrough](docs/media/live-studio-demo.gif)

---

## Core Capabilities

1. **CLI & Cross-IDE Compiler (`init`, `sync`, `upgrade`, `uninstall`, `doctor`, `ui-lint`, `graphify`, `models`, `methodology`, `board`, `serve`, `mcp`):** Compiles a single canonical `.agent-team/` manifest (including optional per-project **Process & Architecture** profiles with 6 architecture presets, 5 process presets, tiered rigor, opt-in `--skill-packs` presets for `ui-ux-pro-max` / `impeccable-ui-lint` / `design-engineering` / `graphify-ast`, multi-file skill companion asset syncing, optional per-agent `RosterEntry.skills` scoping, and opt-in companion MCP syncing) into native plugin, subagent, skill, rule, MCP, and hook files for **Antigravity**, **Claude Code**, and **GitHub Copilot / VS Code** with non-destructive merging, safe customization-preserving upgrades (`upgrade`), provenance-tracked safe uninstall (`uninstall`, preserving pre-existing AI artifacts), opt-in solo-use `.gitignore` / `.git/info/exclude` isolation (`doctor --gitignore`), friendly unconfigured-workspace onboarding guards, static CSS/mockup linting (`ui-lint`), AST graph summarization/SVG rendering (`graphify`), and CI drift checks (`sync --check`).
2. **3-Layer Updatable Model Index & Per-Role Model Routing:** Routes `fast` / `balanced` / `reasoning` tiers and `defer-to-host` / `prefer-fallback` / `pinned` policies across Antigravity (`/swarm`), Claude Code (`/model`), and VS Code Copilot (Fusion / Auto + live `vscode.lm` catalog sync) via `.agent-team/model-index.json` and `agent-studio models`.
3. **QA-Gated Agile DevOps Board MCP, Feature Hierarchy & Handoff Dispatcher (`handoff-dispatcher`):** Manages `ready -> design -> dev -> test -> done` workflows in `pipeline/board.json` with atomic file locking (`board.json.lock`), `PreToolUse` edit guardrails, a server-enforced `testrun` gate that blocks `test -> done` transitions until checkpoints pass, first-class **`feature` swimlanes** (`board feature`) with bounded cross-session tracking, **`parent_id` Work-Item Hierarchy / `board link`** with feature inheritance, DAG **Critical Path / Float & Earned Value (`board { op: "critical_path" }`)** bottleneck telemetry, single-call `board { op: "handoff_pack" }` prefix-first continuation packs, vertical tracer-bullet slicing with upstream prefactoring and **expand–contract** decomposition for wide refactors, human-readable `"Title (<ID>)"` naming, opt-in git worktree isolation for overlapping parallel sprints, single fresh `balanced` post-review fixer dispatch, a dedicated read-only **`handoff-dispatcher`** agent (global + per-IDE) with IDE-aware hybrid handoff vs. native `/compact` advisories, and copyable resume commands inside Agile Board's Inspector.
4. **Unified Web Studio + Precision Obsidian & Light Paper Dual-Theme UI:** Single-port local studio (`8767`) built with a Precision Obsidian (dark-first) + Light Paper dual-theme design system (`data-theme` toggle, Signal Emerald accents, unified `20×20` SVG icon system, `>= 11px` floor typography, and WCAG AA / Forced Colors parity) across a redesigned `ContextBar` and all 6 main views: **Live Studio** (non-overlapping SVG topology mesh, expandable Multi-Agent Swimlane Timeline drawer with **`By Role` lane grouping** + expandable per-instance sub-lanes, compact scrubber + collapsible mini-pill with Event-Index/Wall-Clock modes, `>15s` break compression, priority pins, handoff arcs, `1×..20×` minimap zoom/pan, bidirectional feed/inspector sync, `● LIVE` pinning + `event.id`-anchored replay, activity stream with IDE/harness message envelope parsing, **Inline Image Previews & Create-Once Dedup** (`16:9` creation cards, bi-directional `Examined by` / `↑ Jump` / `↗` Lightbox chips, 3-tile + `+N` batch galleries, and native `<dialog>` `MediaLightbox` backed by `GET /api/session-media` & `app_get_session_media`), and vertically resizable **Waiting on you** prompt dock), **Usage Insights**, **Agent Team** (4-tab workbench: `Roster`, `Prompts & Skills`, `Routing & Guardrails`, and **`Process & Architecture`** with inline SVG layer diagram, interactive call-matrix, stack-native boundary codegen + zero-install `builtin-ts` layer scanner, companion MCP context-tax guard, and domain glossary scaffolding + Smart-Zone ruler), **Agile Board** (Linear-grade cards, **Feature Swimlanes**, **Grouped Column Presets**, **ADO Work-Item Grouping & Nesting** with `Nested on Story` & `Story Sub-Lanes`, **`parent_id` Hierarchy**, **Pinned Column Headers**, **Live Session Jump**, Project Design Critical Path / EVM strip, sticky Inspector with Work-Item Hierarchy, and Testrun Matrix), **Mockups Studio** (3-pane resizers, gallery search/filters, DOM Inspect pinning, per-project **Viewport & Custom Scaling** configurator across 25 Mobile/Foldable/Tablet/Handheld/Desktop form factors, Studio-hosted **Mockup Controls** bar, **Live Designer Thinking/Progress HUD**, and **Instant Hot-Reload Indicator**), and **Doctor & Guides** (Health Matrix, filterable Check Ledger, and Usage Guides tablist)—engineered for Galaxy Z Fold 7 Cover (`< 640px` 5-slot primary bottom nav + accessible `<dialog id="coverMoreSheet">` overflow menu), Unfolded Dual-Pane (`640px–1020px` with `@media (horizontal-viewport-segments: 2)` hinge alignment), and Desktop (`>= 1021px`).
5. **VS Code & Antigravity `.vsix` Extension:** Embedded Activity Bar sidebar, Status Bar telemetry pill, Command Palette onboarding, live `vscode.lm` model discovery, and full-bleed Webview Studio panel with automatic host-IDE and workspace scoping (`?embed=1`) plus daemon-friendly coexistence.
6. **Native Antigravity MCP App Plugin (SEP-1865):** Zero-HTTP-server native plugin supporting Antigravity's auxiliary side pane (`aux_pane`), left sidebar (`global`), and inline `open_studio` tool rendering over `postMessage` JSON-RPC with live theme sync.
7. **Usage Insights Tab, Smart Zone Telemetry & Session Retrospective (`/session-retrospective`):** Split architecture pairing session-only Smart Zone context pressure meters and live breakdowns in Live Studio (with deep links) with the top-level **Usage** tab (`24h`/`7d`/`30d`/`all` windows, Credits/Tokens toggle, cache savings & missed-cache potential charts placed above Context Pool, **Executive Efficiency Digest**, **Efficiency Playbook**, progressive hidden-by-default `Guide Notes` / `?` toggletips, role & model-tier leaderboard, arg-aware `toolSignature` churn & `toolCallId`-deduped error reporting, fresh-token `heavy_shell_output` thresholds & savings copy, grouped `×N` click-to-cycle affected-agent pills, context & delegation health, standalone IDE comparison, and peer-baseline `/session-retrospective` packets + retrospective history drawer).
8. **Shared Worker Context Pool & KV-Aligned Context Packs (`context_pool`):** Workspace-local, file-locked shared worker memory (`pipeline/context-pool.json`) with mtime+size+SHA-256 freshness tracking, regex secret rejection, deterministic KV-aligned `buildContextPack` prefix shaping (`stats`, `list`, `get`, `put`, `pack`, `invalidate`, `prune`), `PreToolUse` direct-edit guardrails, and a live **Context Pool** KPI & inspector panel inside Web Studio's **Usage** tab.
9. **Addressable Mockup Session Chat, Live Feedback Dispatcher & Designer HUD (`?tab=mockups&mockup=<id>&session=<sid>`):** Persistent per-mockup `CHAT.jsonl` threads bidirectionally synced with `FEEDBACK.md`, `ask_human` `mockupId` / `autoConsumeQueued` prompt binding with **single-active-prompt deduplication** (superseding prior pending prompts per canonical mockup without false `fallbackRequired` timeouts), blocking **`watch_mockup_feedback` MCP tool** (`150s` checkpoint / `600s` TTL backed by `POST /api/mockups/feedback/watch` long-polling) paired with the read-only **`mockup-dispatcher`** agent, **Live Designer Thinking/Progress HUD** (`thinkingPreview`, active tool, `update_steps` progress bar, and live dispatcher status pill shown concurrently with open prompts), **Instant Hot-Reload Indicator** (`180ms` debounced HTML reload + in-place `controls.json` hot-reload without iframe teardown), instant idempotent stub-first drafting (`open_studio` `createStub` / `POST /api/mockups/stub` / `<!-- agent-studio:stub -->`) with Gallery `"Drafting"` badges, inline `QuestionCard` review prompts, `@agent/session` smart hybrid send, Antigravity git worktree support, 3-pane split resizers, gallery search/filters, DOM Inspect element pinning, **per-project viewport & scale configuration** (`project.mockupViewports` in `.agent-team/team.yaml`, 25 built-in form factors across Mobile, Foldable, Tablet, OS-scaled Handhelds, and Desktop, portrait/landscape rotation, `Fit` / `Fit W` / `25%–200%` / custom `10%–300%` scaling, defaulting to **1080p Desktop `1920×1080`**), **Studio-hosted Mockup Controls** (`open_studio({ controls })` / `PUT /api/mockups/controls` / `<mockupDir>/controls.json`), and scoped SSE auto-reload across Web Studio and `embed=1` IDE extensions.
10. **Structured Discovery, Deep-Module Audits & Zero-Interview Specs (`/wayfinder`, `/volatility-audit`, `/architecture-spec`, `/grill-me`):**
    - **Opt-In `/wayfinder` Multi-Session Discovery Maps (`disable-model-invocation: true`):** Local-first `docs/discovery/<slug>-map.md` workflow separating `Destination`, `Notes`, `Decisions So Far` (1-line gists + pointers), `Active Decision Frontier` (`research`, `prototype`, `grilling`, `task`), `Not Yet Specified` (fog of war), and `Out of Scope`—integrated with `context_pool`, `ask_human`, and Mockups tab prototypes with zero external tracker or unmerged remote branches.
    - **Deep-Module `/volatility-audit`:** Fresh-context scanning, the **Deletion Test**, locality/test-surface & single-adapter seam heuristics (`"one adapter = hypothetical seam, two = real"`), explicit **ADR conflict callouts**, structured CSP-safe inline-`<svg>` before/after candidate cards (*mass diagram*, *layered cross-section*, *call-graph collapse*), `ask_human({ mockupId })` grilling handoff, **rejection-triggered ADRs**, optional design-it-twice for architectural refactors, and conditional `docs/GLOSSARY.md` upkeep (zero bytes when disabled).
    - **Zero-Interview `/architecture-spec` & `/grill-me`:** Tiered ceremony with **Zero-Interview Post-Discussion Synthesis**, **Test Seams & Prior Art**, trimmed decision-dense prototype snippets under `intentLevelPlansOnly` (preserving **Exclusive File Ownership**), `/wayfinder` fog-of-war pivots, and direct inline glossary handoffs via `ask_human`.

> *P.S. Old-school gamers who remember how to earn 30 extra lives might uncover something waiting inside Web Studio — no, it still won't let you bypass the QA Gate.*

---

## Visual Walkthrough & Screenshots

### Live Studio — Topology Mesh, Multi-Agent Swimlane Timeline & Activity Stream

![Live Studio Topology and Activity Stream](docs/media/live-studio.png)

### Agile Board & QA Gate (`Ready -> Design -> Dev -> Test -> Done`)

![Agile Board and QA Gate Testrun Matrix](docs/media/agile-board.png)

### Usage Insights & Session Retrospective (`Usage` Tab)

![Usage Insights and Smart Zone Dashboard](docs/media/smart-zone-usage.png)

### Agent Team & 3-Layer Model Routing

![Agent Team Roster and Model Routing](docs/media/team-model-routing.png)

### Agent Team — Process & Architecture Profiles (`IDesign` + Presets)

![Agent Team Process and Architecture Profiles](docs/media/team-process-architecture.png)

### Mockups Gallery & Addressable Session Chat

![Mockups Gallery and Addressable Session Chat](docs/media/mockups-session-chat.png)

### Doctor — Git Ignore & Solo-Use Artifact Isolation

![Doctor Git Ignore and Solo-Use Isolation](docs/media/doctor-gitignore.png)

### Galaxy Z Fold 7 Three-Tier Responsive UI

| Unfolded Dual-Pane (`640px – 1020px`) | Cover Screen (`< 640px`) |
| :---: | :---: |
| ![Galaxy Z Fold 7 Unfolded Dual-Pane](docs/media/foldable-unfolded.png) | ![Galaxy Z Fold 7 Cover Screen](docs/media/foldable-cover.png) |

---

## Quick Start

### Private GitHub Packages Install (`@jakehesson/agent-studio`)

Add the GitHub Packages registry and a `read:packages` token to `~/.npmrc`:

```ini
@jakehesson:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<GITHUB_PAT>
```

Then install or run globally (the installed CLI binary remains `agent-studio`):

```bash
npm install -g @jakehesson/agent-studio
npx @jakehesson/agent-studio --version
```

### Install & Build from Source

```bash
git clone https://github.com/jakehesson/agent-studio.git
cd agent-studio

# Install root, Web Studio (web/), and IDE extension (extension/) dependencies
npm run install:all
# Equivalent explicit commands:
# npm install && npm --prefix web install && npm --prefix extension install

npm run check
npm run build:all
npm test

# Optional: link `agent-studio` globally so external repositories can invoke it before npm publication
# (otherwise invoke `node <path-to-agent-studio>/dist/cli/index.js ...`)
npm link
```

### Initialize a Workspace & Compile IDE Adapters

> [!NOTE]
> `npx agent-studio ...` resolves locally inside a cloned `agent-studio` repository or in external repositories after `npm link` / global install of `@jakehesson/agent-studio`. In external repositories without global linking, invoke `node <path-to-agent-studio>/dist/cli/index.js ...` or `npx @jakehesson/agent-studio ...`.

```bash
# Interactive setup in any repository (scaffolds .agent-team/ + pipeline/board.json)
npx agent-studio init

# Non-interactive setup for all three IDEs
npx agent-studio init --ides antigravity,claude-code,copilot-vscode --non-interactive

# Install the global team-setup agent once for Antigravity, Claude Code, and VS Code
npx agent-studio init --global

# Recompile after editing .agent-team/ and verify zero drift
npx agent-studio sync
npx agent-studio sync --check
npx agent-studio doctor

# Safely upgrade an existing repository across Agent Studio releases
npx agent-studio upgrade --dry-run --diff
npx agent-studio upgrade
```

### Launch the Web Studio or Run Stdio MCP

```bash
# Start the unified Web Studio on http://127.0.0.1:8767
npx agent-studio serve --open

# Bind all interfaces for mobile / Galaxy Z Fold 7 / Tailscale access
npx agent-studio serve --host 0.0.0.0 --port 8767

# Start the stdio JSON-RPC 2.0 MCP server (auto-detects project from cwd)
npx agent-studio mcp
```

---

## Architecture Overview

```mermaid
flowchart LR
  Src["Canonical Source (.agent-team/team.yaml, agents, skills)"] --> Sync["CLI Compiler (agent-studio sync)"]
  Sync --> AGY["Antigravity (.agents/plugins/)"]
  Sync --> CC["Claude Code (.claude/ + .mcp.json)"]
  Sync --> VSC["VS Code Copilot (.github/ + .mcp.json)"]

  AGY --> MCP["Stdio MCP Server (agent-studio mcp)"]
  CC --> MCP
  VSC --> MCP
  CC --> Hooks["Hooks (agent-studio hook-emit)"]
  VSC --> Hooks

  MCP --> Board["Atomic Board & QA Gate (pipeline/board.json)"]
  Hooks --> Studio["Unified Server (agent-studio serve :8767)"]
  AGY -. "Passive Brain JSONL" .-> Studio
  CC -. "Passive Projects JSONL" .-> Studio
  VSC -. "Passive chatSessions & $COPILOT_HOME" .-> Studio

  Studio --> Web["Web Studio (Live, Usage, Team, Board, Mockups, Doctor)"]
  Studio --> Ext["VS Code / Antigravity Extension (.vsix)"]
  MCP --> Plugin["Antigravity MCP App Plugin (SEP-1865)"]
```

### Core Invariants
- **Single Canonical Source (`.agent-team/`):** Edit 15 canonical roles (`orchestrator`, `handoff-dispatcher`, `mockup-dispatcher`, `architect`, `ux-designer`, `backend-engineer`, `frontend-engineer`, `code-reviewer`, `vscode-copilot-specialist`, `claude-code-specialist`, `antigravity-specialist`, `qa-validator`, `release-engineer`, `model-specialist`, `team-setup`), 19 canonical skills (including multi-file companion assets such as `design-engineering/references/motion-recipes.md` and optional per-agent `RosterEntry.skills` scoping), and checkpoints once; `agent-studio sync` preserves user Markdown outside `<!-- agent-studio:begin/end -->` fences and existing MCP/hook JSON keys.
- **Defense-in-Depth Guardrails & Local Security:** Read-only `orchestrator` tool allowlists (`orchestratorReadOnly: true`), sub-200ms `PreToolUse` hooks blocking raw edits to `pipeline/board.json`, `pipeline/context-pool.json`, and `app_*` MCP tools (exit code `2`) plus `PostToolUseFailure` 2-strike circuit-breaker advisories and non-blocking verbose-test tips, mandatory HTTP/SSE `Authorization: Bearer` auth with `0600` runtime tokens and HMAC anti-squatting health proofs, isolated `sandbox="allow-scripts"` mockup previews, VS Code Workspace Trust restrictions, and server-side MCP QA Gate checks on `test -> done`.
- **Zero External Network Dependencies:** Local Node.js (`>= 20.0.0`) runtime, locked atomic `pipeline/board.json` storage, and pre-bundled static Web Studio assets (`dist/web/`).

---

## CLI Command Reference

| Command | Summary | Key Flags |
| :--- | :--- | :--- |
| `agent-studio init` | Scaffold `.agent-team/` & `pipeline/board.json` (preserving existing boards), register workspace, compile adapters, run `doctor` | `--project <dir>`, `--ides <csv>`, `--arch-preset <id>`, `--process-preset <id>`, `--rigor <tier>`, `--skill-packs <csv>`, `--global`, `--non-interactive`, `--force`, `--id`, `--title`, `--json` |
| `agent-studio sync` | Deterministically compile `.agent-team/` into enabled IDEs with non-destructive merging | `--project <id\|dir>`, `--ides <csv>`, `--force`, `--check` (CI drift gate), `--json` |
| `agent-studio upgrade` | Safely fast-forward stock `.agent-team/` templates (preserving customizations via `.upgrade-state.json`), migrate legacy Copilot configs/models, and sync adapters | `--project <id\|dir>`, `--dry-run`, `--diff`, `--write-incoming`, `--force`, `--global`, `--use-global-index`, `--json` |
| `agent-studio uninstall` | Plan and execute safe, provenance-tracked removal of Agent Studio artifacts while preserving pre-existing IDE files | `--project <id\|dir>`, `--dry-run`, `--yes`, `--keep-board`, `--delete-board`, `--global`, `--scope <workspace\|global\|all>`, `--json` |
| `agent-studio doctor` | Validate Node version, `team.yaml`, adapter drift hashes, MCP configs, IDE hooks, migration advisories, telemetry directories, and opt-in solo-use `.gitignore` / `.git/info/exclude` isolation | `--project <id\|dir>`, `--gitignore`, `--target <gitignore\|exclude>`, `--dry-run`, `--remove`, `--include-docs`, `--include-shared`, `--json` |
| `agent-studio ui-lint` | Run zero-dependency static CSS & mockup HTML lint checks (13 rules: `>= 11px` floor, CSP external-resource guards, inline handlers, focus-visible, reduced-motion, `100dvh`, `transition-all`, `layout-property-animation`, `scale-zero-pop`, `unguarded-hover`) | `--dir <path>`, `--paths <csv>`, `--mockups-only`, `--rules <csv>`, `--min-font-px <N>`, `--strict`, `--fail-on <error\|warning>`, `--warn-only`, `--json` |
| `agent-studio graphify` | Load and summarize local `graph.json` AST hubs/edges and render CSP-safe inline SVGs (`EXTRACTED` vs `INFERRED`) | `--dir <path>`, `--input <path>`, `--json`, `--svg [out]`, `--out <path>`, `--max-nodes <N>`, `--max-edges <N>`, `--title <text>` |
| `agent-studio serve` | Launch the unified single-port Web Studio (REST + SSE + static UI) | `--port 8767`, `--host 127.0.0.1`, `--open`, `--brain-dir`, `--claude-dir`, `--vscode-dir`, `--mockup-dir` |
| `agent-studio mcp` | Run the stdio JSON-RPC 2.0 MCP server (`projects`, `board`, `testrun`, `context_pool`, `telemetry`, `open_studio`, `ask_human`, `watch_mockup_feedback`) | `--project <id\|path>`, `--session-id <uuid>` |
| `agent-studio context-pool <op>` | Inspect, write, pack, invalidate, and prune the Shared Worker Context Pool (`stats`, `list`, `get`, `put`, `pack`, `invalidate`, `prune`) | `--project <id\|path>`, `--workspace <dir>`, `--budget <tokens>`, `--include-stale`, `--json` |
| `agent-studio hook-emit` | Fast IDE hook telemetry emitter, `PreToolUse` board/context-pool guardrail & `PostToolUseFailure` 2-strike circuit-breaker (`< 200ms` offline fallback) | `--ide <claude-code\|copilot-vscode>`, `--event <PreToolUse\|PostToolUse\|PostToolUseFailure\|UserPromptSubmit\|UserPromptSubmitted\|UserPromptTransformed\|PreCompact\|SubagentStart\|SubagentStop\|AgentStop\|Stop>`, `--workspace <dir>`, `--no-http`, `--port <N>` |
| `agent-studio board <op>` | Manage sprint backlog, feature swimlanes, parent links, handoff packs, critical path & lifecycle (`status`, `next`, `show`, `add`, `link`, `move`, `note`, `owner`, `handoff`, `handoff-pack`, `split`, `plan`, `critical-path`, `feature`, `gate`, `report`) | `--project <id\|path>`, `--actor <role>`, `--feature <slug>`, `--parent <id>`, `--json` |
| `agent-studio methodology <op>` | Inspect and configure per-project Process & Architecture profiles, presets, boundary codegen, layer scan, glossary & companions (`presets`, `show`, `apply-preset`, `set`, `generate-fitness`, `scan-layers`, `companions`) | `--project <id\|dir>`, `--arch <id>`, `--process <id>`, `--rigor <tier>`, `--scaffold-glossary`, `--sync`, `--json` |
| `agent-studio testrun <op>` | Run and record QA verification checkpoints (`start`, `record`, `step`, `close`, `list`) | `--project <id\|path>`, `--suite <name>`, `--json` |
| `agent-studio models <op>` | Inspect and update the 3-layer Model Index & per-role routing (`show`, `set-tier`, `set-role`, `set-policy`, `set-questions`, `upsert`, `discover`, `adopt`, `reset`) | `--project <id\|dir>`, `--ide <ide>`, `--tier <tier>`, `--sync`, `--json` |
| `agent-studio projects <op>` | Manage registered workspaces in `~/.agent-studio/projects.json` (`list`, `register`, `info`) | `--id`, `--title`, `--root`, `--default`, `--json` |

---

## Documentation Index

| Document | Description |
| :--- | :--- |
| [Day-to-Day Usage & Workflow Guide](docs/USAGE.md) | Sprint lifecycle, Orchestrator dispatch loop, three-layer QA Gate, Web Studio controls, and migrating existing boards. |
| [Multi-IDE Integration Matrix](docs/IDE_INTEGRATION.md) | Side-by-side comparison of compiled files, MCP wiring, hooks, model routing, and telemetry across all three IDEs. |
| [Antigravity Usage Guide](docs/guides/ANTIGRAVITY.md) | Plugin bootstrap, workspace reload, `orchestrator` & `team-setup` prompts, brain JSONL discovery, and troubleshooting. |
| [Claude Code Usage Guide](docs/guides/CLAUDE_CODE.md) | `.mcp.json` approval, `@team-setup` & `@orchestrator` delegation, `CLAUDE.md` managed blocks, hooks, and deduplication. |
| [GitHub Copilot / VS Code Usage Guide](docs/guides/COPILOT_VSCODE.md) | Shared `.mcp.json` startup, `.github/agents/*.agent.md` (`user-invocable` & `agent` tool), camelCase hooks, `$COPILOT_HOME`, and safe `upgrade`. |
| [VS Code & Antigravity IDE Extension (`.vsix`)](docs/IDE_EXTENSION.md) | Installing, configuring, scoping, and packaging `extension/agent-studio-<version>.vsix`. |
| [Native Antigravity MCP App Plugin](docs/ANTIGRAVITY_APP_PLUGIN.md) | Building and installing the zero-server SEP-1865 plugin (`aux_pane`, `global`, `open_studio`). |
| [AI Setup Agent & Customization Guide](docs/SETUP_AGENT.md) | Global/project onboarding and existing-team Re-evaluation / Audit Mode with `team-setup` (brownfield, greenfield, and multi-tool pipelines), customizing `.agent-team/team.yaml`, drift checks, and `doctor`. |
| [Telemetry & API Specification](docs/TELEMETRY_SPEC.md) | `NormalizedEvent` schema, passive IDE adapters, deduplication, 6-state machine, and HTTP/SSE API contracts. |
| [Enhanced Multi-Agent Timeline Spec](docs/specs/enhanced-multi-agent-timeline.md) | Multi-agent swimlane timeline, Event-Index/Wall-Clock mapping, priority pins, handoff arcs, `rAF` replay memoizer, and lazy body hydration. |
| [Model Routing & Index Spec](docs/specs/model-routing-and-index.md) | Technical specification for 3-layer `model-index.json`, per-role model policies, and host compatibility. |
| [Usage Insights & Session Retrospective Spec](docs/specs/usage-insights-and-retrospective.md) | Top-level `Usage` tab metrics, anomaly rules, peer-baseline retrospective packets, and `/session-retrospective` workflow. |
| [Workspace Guard & Safe Uninstall Spec](docs/specs/workspace-guard-and-uninstall.md) | Unconfigured-workspace onboarding guard, install provenance manifests, and two-phase safe uninstall. |
| [Doctor Gitignore & Solo-Use Isolation Spec](docs/specs/doctor-gitignore-isolation.md) | Smart artifact classification, `.gitignore` / `.git/info/exclude` managed block, read-only `git ls-files` remediation, CLI `--gitignore`, and Doctor UI card. |
| [Shared Context Pool Spec](docs/specs/shared-context-pool.md) | Technical specification for `pipeline/context-pool.json`, freshness checks, `context_pool` MCP/CLI/REST APIs, and KV-aligned Context Packs. |
| [Shared Context Pool UX Spec](docs/specs/shared-context-pool-ux.md) | Web Studio `Usage` tab Context Pool KPI strip, live inspector, pack preview drawer, and Galaxy Z Fold 7 responsive spec. |
| [Mockup Session Chat API Spec](docs/specs/mockup-session-chat-api.md) | Technical specification for `CHAT.jsonl`, bidirectional `FEEDBACK.md` sync, `ask_human` `mockupId` binding, and scoped SSE mockup reload. |
| [Mockup Session Chat UX Spec](docs/specs/mockup-session-chat-ux.md) | Three-pane Mockups workspace, inline `QuestionCard`s, iframe element pinning, deep-links, and Galaxy Z Fold 7 responsive spec. |
| [Project Process & Architecture Spec](docs/specs/project-process-architecture.md) | Canonical `.agent-team/team.yaml` architecture/process profiles, Layer 0 presets (incl. IDesign), `methodology` CLI, fitness/AppMap checks, and REST/Web Studio contracts. |
| [IDesign Zero-Bloat Additions Spec](docs/specs/idesign-zero-bloat-additions.md) | Stack-native boundary config codegen, built-in `builtin-ts` layer scanner, board CPM/EVM critical path, companion MCP context-tax guard, and domain glossary. |
| [Security Hardening Spec](docs/specs/security-hardening.md) | Five-boundary defense-in-depth security specification (Bearer auth, isolated mockup sandbox, containment, Workspace Trust, launcher/hooks). |
| [Telemetry & Efficiency Hardening Spec](docs/specs/telemetry-efficiency-hardening.md) | Arg-aware `toolSignature`, fresh-token efficiency thresholds, grouped UI agent pills, quiet `CP0` runner, and 2-strike hook guardrails. |
| [Board Feature Swimlanes & Column Presets Spec](docs/specs/board-feature-swimlanes.md) | First-class board `feature` entities, bounded session tracking, `workflow.boardColumns` grouped presets, `parent_id` hierarchy, and Swimlanes UI. |
| [Mockups Live Dispatcher & HUD Spec](docs/specs/mockups-live-dispatcher.md) | Single-active-prompt deduplication (`BUG-68`), `watch_mockup_feedback` / `mockup-dispatcher`, Live Designer HUD, and `180ms` hot-reload. |
| [Tier 1 & Tier 2 Agent Skill Upgrades Spec](docs/specs/tier1-tier2-skill-upgrades.md) | Closed-layer spec for `ui-lint`, `graphify` AST/SVG adapter, `--skill-packs` presets, skill anti-rationalization tables, and backend mockup containment cleanup. |
| [Message Image Previews Spec](docs/specs/message-image-previews.md) | Technical specification for pre-truncation `mediaRefs` extraction, create-once `mediaLedger`, `MediaLightbox`, `GET /api/session-media`, and `app_get_session_media`. |
| [Design Engineering Skills, `ui-lint` & Multi-File/Scoped Compiler Spec](docs/specs/design-engineering-skills-spec.md) | Technical specification for multi-file skill companion syncing, `RosterEntry.skills` scoping, 4 `ui-lint` motion rules, and distilled `design-engineering` skill & preset. |
| [Changelog](CHANGELOG.md) | Release history and version notes (`0.42.0`). |
| [Contributing](CONTRIBUTING.md) | Development setup, verification checkpoints, and pull request guidelines. |
| [Security Policy](SECURITY.md) | Vulnerability reporting and hardened local-first security architecture. |
| [License](LICENSE) | MIT License (`Jake Hesson`). |

---

## Local Verification

```bash
# On a fresh clone, install dependencies across root, web/, and extension/ first
npm run install:all
# Or explicitly:
# npm install && npm --prefix web install && npm --prefix extension install

# TypeScript typecheck, unit/integration tests (dot reporter by default; pass -- --verbose or AGENT_STUDIO_VERBOSE_TESTS=1 for full output), and Web Studio bundle
npm run check
npm test
npm --prefix web run check
npm --prefix web run build
node dist/cli/index.js sync --check
```

---

## Packaged Skills & Third-Party Attributions

Agent Studio ships a set of canonical cross-IDE skills (compiled into **Antigravity**, **Claude Code**, and **GitHub Copilot / VS Code** via `agent-studio init` / `sync`) and includes workspace-level skills tracked in [`skills-lock.json`](skills-lock.json). Several of these skills incorporate or adapt ideas and work from the broader AI engineering community:

| Skill | Location / Distribution | Upstream Source & Attribution | Notes / Adaptation |
| :--- | :--- | :--- | :--- |
| **`grill-me`** | Packaged stock skill (`src/templates/skills.ts`, `.agent-team/skills/grill-me/`, global install & Antigravity plugin) | Inspired by & adapted from **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (MIT License) and Antigravity's `/grill-me` workflow | Adapted for cross-IDE compilation and integrated with Agent Studio's `ask_human` MCP override, structured option recommendations, `/wayfinder` fog-of-war pivot, zero-interview `architecture-spec` & inline glossary handoff, and `PreToolUse` native-question redirect contract. |
| **`wayfinder`** | Packaged opt-in stock skill (`src/templates/skills.ts`, `.agent-team/skills/wayfinder/`, global install & Antigravity plugin; `disable-model-invocation: true`) | Inspired by & adapted from **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (`skills/engineering/wayfinder/SKILL.md`, MIT License) | Adapted as a local-first multi-session discovery map (`docs/discovery/<slug>-map.md`) integrated with `context_pool`, `ask_human`, Mockups tab prototypes, and Agent Studio's 45%/55% smart-zone thresholds with zero external tracker or unmerged remote branches. |
| **`volatility-audit`** | Packaged stock skill (`src/templates/skills.ts`, `.agent-team/skills/volatility-audit/`, global install & Antigravity plugin) | **IDesign Volatility-Based Decomposition** (Juval Löwy) + deep-module, deletion-test, visual card & rejection-ADR ideas inspired by **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (`skills/engineering/improve-codebase-architecture/SKILL.md` & `skills/engineering/codebase-design/SKILL.md`, MIT License) | Enforces mandatory unit/integration tests, fresh-context scanning, Deletion Test, locality/test-surface & single-adapter seam heuristics, explicit ADR conflict callouts, CSP-safe inline-`<svg>` before/after candidate cards, `ask_human({ mockupId })` grilling handoff, rejection-triggered ADRs, optional design-it-twice, and conditional `docs/GLOSSARY.md` upkeep. |
| **`architecture-spec`** | Packaged stock skill (`src/templates/skills.ts`, `.agent-team/skills/architecture-spec/`, global install & Antigravity plugin) | Agent Studio specification workflow + zero-interview synthesis, Test Seams & Prior Art, and trimmed prototype snippet exception inspired by **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (`skills/engineering/to-spec/SKILL.md`, MIT License) | Supports tiered ceremony, **Zero-Interview Post-Discussion Synthesis**, **Test Seams & Prior Art**, and trimmed decision-dense snippet exceptions under `intentLevelPlansOnly` while preserving **Exclusive File Ownership**. |
| **`handoff` & `orchestrator` slicing** | Packaged stock skill & agent prompt (`src/templates/skills.ts`, `src/templates/prompts.ts`, `.agent-team/skills/handoff/`, `.agent-team/agents/orchestrator.md`) | Agent Studio context-budget handoff + slicing & batching patterns inspired by **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (`skills/engineering/to-tickets/SKILL.md` & `skills/engineering/implement-spec/SKILL.md`, MIT License) | Integrates vertical tracer-bullet slicing, upstream prefactoring, **expand–contract** decomposition for wide refactors, human-readable `"Title (<ID>)"` naming, opt-in git worktree isolation for overlapping parallel sprints, and single fresh `balanced` post-review fixer dispatch. |
| **`retro`** | Workspace skill (`.agents/skills/retro/SKILL.md`, locked in [`skills-lock.json`](skills-lock.json)) | **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (`skills/engineering/retro/SKILL.md`, commit `6f7f783`, MIT License) | Used verbatim via `npx skills@latest add mattpocock/skills` for post-session engineering retrospectives and agent-environment improvements. |
| **`writing-for-agents`** | Workspace skill (`.agents/skills/writing-for-agents/SKILL.md`, locked in [`skills-lock.json`](skills-lock.json)) | **[Matt Pocock — `mattpocock/skills`](https://github.com/mattpocock/skills)** (`skills/productivity/writing-for-agents/SKILL.md`, commit `6f7f783`, MIT License) | Used verbatim via `npx skills@latest add mattpocock/skills` as the authoring reference for Agent Studio's context pointers, prompts, and skill definitions. |
| **`learn`** | Packaged stock skill (`src/templates/skills.ts`, `.agent-team/skills/learn/`, global install & Antigravity plugin) | Adapted from **Google Antigravity's `/learn`** workflow pattern | Generalized into an IDE-agnostic canonical skill that routes durable session learnings to `AGENTS.md`, `.agent-team/`, and workspace quickref skills with `agent-studio sync --check` drift verification. |
| **`ui-ux-pro-max`** | Workspace skill (`.agents/skills/ui-ux-pro-max/SKILL.md`, locked in [`skills-lock.json`](skills-lock.json)) | **[NextLevelBuilder — `nextlevelbuilder/ui-ux-pro-max-skill`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)** (MIT License) | Installed via `npx skills@latest add nextlevelbuilder/ui-ux-pro-max-skill` as the design-system, palette, typography, and UX guideline engine behind Agent Studio's Precision Obsidian & Light Paper UI (`design-system/agent-studio/MASTER.md`). |
| **`design-engineering`** | Canonical team skill (`.agent-team/skills/design-engineering/`, scoped to `ux-designer` & `frontend-engineer`) & opt-in `--skill-packs design-engineering` (`src/templates/presets.ts`) | Distilled from **[Emil Kowalski — `emilkowalski/skills`](https://github.com/emilkowalski/skills)** (`v2.1.1`, MIT License) | Adapted for framework-agnostic vanilla CSS/JS, strict mockup CSP (`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`), `break-ui`, CLS prevention, and companion `references/motion-recipes.md`. |

> [!NOTE]
> All other bundled skills (`agile-board-workflow`, `architecture-review`, `adr`, `code-review`, `ux-review`, `qa-validation`, `token-efficiency`, `model-routing`, `session-retrospective`, `team-setup`, plus opt-in `--skill-packs` `impeccable-ui-lint` and `graphify-ast` adapters) are maintained as part of Agent Studio under the [MIT License](LICENSE). Third-party skills remain subject to their respective upstream licenses.
