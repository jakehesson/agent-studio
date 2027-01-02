# Changelog

All notable changes to **Agent Studio** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.42.0] - 2027-01-01

### Added
- **Multi-File Skill Sync & Per-Agent `RosterEntry.skills` Scoping (`S1-206`, `S1-207`):**
  - Added safe, deterministic multi-file companion asset loading (`LoadedSkillAsset` in `src/compiler/shared.ts`) with extension allowlisting (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.css`, `.html`, `.svg`), symlink/NUL-byte/size (`256 KiB`)/count (`32`)/depth (`3`) containment bounds, Windows CRLF/LF SHA-256 tamper guarding, `--ides`-scoped stale companion cleanup with parent-segment symlink rejection (`cleanedStale` in `src/compiler/plan.ts` & `src/cli/commands/sync.ts`), and CI-safe `checkTeamDrift` verification (`src/compiler/index.ts`).
  - Added optional, backward-compatible `RosterEntry.skills?: string[]` scoping in `src/schema/team.ts` across all 3 IDE compilers (`src/compiler/{antigravity,claude-code,copilot-vscode}.ts`), auto-including core `token-efficiency`, preserving native Claude Code YAML `skills:` frontmatter, and rendering managed Antigravity/Copilot `## Assigned Skills` sections (`tests/unit/compiler.test.ts`).
- **Design Engineering `ui-lint` Motion Rules & Opt-In `design-engineering` Skill Pack (`S1-208`):**
  - Expanded `src/templates/ui-lint.ts` from 9 to 13 static rules with `transition-all`, `layout-property-animation`, `scale-zero-pop`, and `unguarded-hover` (calibrated with zero `error`-severity baseline regressions in `tests/unit/ui-lint.test.ts`).
  - Added the opt-in MIT-attributed `design-engineering` `skillPack` preset (adapted from `emilkowalski/skills` v2.1.1, Emil Kowalski) in `src/templates/presets.ts` and verified in `tests/unit/skill-presets.test.ts`.
- **Scoped `design-engineering` Team Skill & Motion Recipes (`S1-209`):**
  - Authored `.agent-team/skills/design-engineering/SKILL.md` and companion `.agent-team/skills/design-engineering/references/motion-recipes.md`, scoped exclusively via `RosterEntry.skills` to `ux-designer` and `frontend-engineer` in `.agent-team/team.yaml` and synced across all 3 IDE targets (`113` compiled files in sync).

### Changed
- **Pre-Release Model Index Audit (`2026-12-31`):**
  - Audited Layer 0/2 model catalogs (`model-specialist`), confirming `2026-12-31T00:00:00.000Z` timestamp parity across Layer 0/2, zero drift across Antigravity/Claude Code/VS Code Copilot, `inferContextWindow` parity, and passing model/pricing/parity tests.
- **Session Retrospective Workflow Refinements (`7379082a`):**
  - Added large JSON CLI stdout summarization guidance to `.agent-team/skills/token-efficiency/SKILL.md` (keeping `< 8 KB`), added the Non-Web Diff `CP1` Fast Path to `.agent-team/agents/qa-validator.md`, filed `BUG-75`, and re-synced compiled IDE outputs (`113` files).
- **Documentation & SemVer Lockstep:**
  - Updated `README.md` (`0.42.0` badge, 19 canonical skills, `design-engineering` skill & opt-in pack attribution, 13 `ui-lint` rules, multi-file skill sync & per-agent `RosterEntry.skills` scoping, and `docs/specs/design-engineering-skills-spec.md` index entry), confirmed zero user-visible `web/` or `extension/src/` UI/UX changes (`docs/media/*` unchanged), and bumped `0.42.0` across `package.json`, `web/package.json`, `extension/package.json`, `src/mcp/server.ts`, `extension/src/mcpProvider.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `SECURITY.md` (`0.42.x`).

## [0.41.1] - 2027-01-01

### Changed
- **Subagent Lifecycle Cleanup Guardrail (`S1-204`):**
  - Added the **Subagent Lifecycle Cleanup (`manage_subagents`)** rule across orchestrator prompt templates (`src/templates/prompts.ts`), compiled shared team rules (`src/compiler/shared.ts` Rule 15), Antigravity global plugin rules (`antigravity-plugin/scripts/build-plugin.mjs` Rule 15), canonical `.agent-team/agents/orchestrator.md`, and compiled IDE sync outputs so orchestrators and coordinators immediately terminate completed subagents via `manage_subagents({ Action: "kill" | "kill_all" })` after integrating results/edits, eliminating lingering idle or stuck `waiting_for_dependents` subagents.

### Fixed
- **Compiler Regression Coverage (`S1-204`):**
  - Added unit regression coverage in `tests/unit/compiler.test.ts` verifying all compiled IDE targets retain the Subagent Lifecycle Cleanup rule (`TR-188`).

## [0.41.0] - 2026-12-31

### Added
- **Inline Image Previews on Initial Creation in Messages (`S1-197`–`S1-202`):**
  - Added pure Layer 0 image media contract (`MediaRefSchema`, `IMAGE_MEDIA_EXTS`, `IMAGE_MIME_BY_EXT`) in `src/schema/telemetry.ts` and pre-truncation `mediaRefs` extraction (`src/telemetry/media.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/push-bus.ts`) across **Antigravity**, **Claude Code**, **VS Code Copilot**, and `hook-emit` (`src/cli/commands/hook-emit.ts`), preserving full paths prior to 200/300/400-char arg/output sanitizers and merging across hook/passive channels.
  - Added pure `deriveMediaLedger` & `groupBubbleMediaCards` / `groupBubbleMediaChips` (`web/src/state/mediaLedger.ts`) implementing **Card + Examine Lineage** create-once deduplication: newly created images render an inline `16:9` media card once inside the creating agent's bubble with bi-directional `Examined by` lineage chips, subsequent examinations render compact non-duplicating `↑ Jump` + `↗` Lightbox chips, pre-existing repo images stay chip-only with dashed `Preview ↗` triggers, and multi-image batches render a 3-tile + `+N` overflow gallery (with `16:9` `tool_start` pending skeletons, graceful missing-file fallbacks, and tall-image `Expand full height` clamping).
  - Added native `<dialog closedby="any">` **`MediaLightbox`** (`web/src/components/MediaLightbox.ts`) with multi-slide carousel navigation, actual-size zoom toggle, copyable path & creation metadata, `Jump to message` / `Examined by` lineage navigation, and **Web Studio + SEP-1865 MCP App** light/dark parity (`web/src/styles/{studio,responsive,mcp-app-theme}.css`), plus bounded LRU `blob:` URL caching and flicker-free SSE DOM patching in `web/src/api.ts`, `web/src/components/ActivityFeed.ts`, and `web/src/views/LiveStudio.ts`.
  - Added **`app_get_session_media`** MCP App tool (`src/mcp/server.ts`, `MAX_MCP_APP_MEDIA_BYTES = 2 MiB` base64 `data:` bridge) and unit test suites (`tests/unit/{media-extraction,media-ledger,session-media-endpoint}.test.ts`).

### Changed
- **Model Index Audit & Pricing Catalog Alignment (`2026-12-31`):**
  - Audited Layer 0/2 model catalogs (`src/schema/model-index.ts`, `.agent-team/model-index.json`, `src/models/{defaults,pricing}.ts`, `web/src/components/ModelIndexEvidence.ts`, and compiled IDE outputs) and added **`claude-opus-5.6`**, **`claude-sonnet-5.6`**, **`claude-fable-5.2`**, **`gpt-6.1-terra`**, and **`gpt-6-luna`**, updated Copilot `balanced`/`reasoning` primaries (`claude-sonnet-5.6` / `claude-opus-5.6`), and aligned pricing & evidence parity (`tests/unit/model-routing.test.ts`).
- **Retrospective Workflow Guardrails & Compiled IDE Sync:**
  - Updated `.agent-team/agents/{orchestrator,ux-designer,frontend-engineer,backend-engineer}.md` per session retrospective `6273951a` to forward `context_pool` diff/line-range digests into UX audits, enforce `container-type: inline-size` shrink-to-fit protection, avoid invalid Vite `--logLevel` flags, and verify `tests/unit/mcp-stdio.test.ts` `tools/list` parity (`107` compiled files in sync across Antigravity, Claude Code, and VS Code Copilot).
- **Documentation, Media Refresh & SemVer Lockstep:**
  - Updated `README.md` (`0.41.0` badge, Inline Image Previews capability summary, and spec index), refreshed sanitized `docs/media/{live-studio,foldable-unfolded,foldable-cover}.png` screenshots showcasing Messages inline image cards and deduped examine chips, and bumped `0.41.0` across `package.json`, `web/package.json`, `extension/package.json`, `src/mcp/server.ts`, `extension/src/mcpProvider.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `SECURITY.md` (`0.41.x`).

### Fixed
- **Outbound Bubble Shrinking, Light Mode Specificity, Lightbox Zoom Scroll & SSE Focus Recovery:**
  - Protected outbound human/agent message bubbles against `container-type: inline-size` zero-width shrinking, fixed `:where(:root[data-theme="light"])` CSS specificity in `web/src/styles/mcp-app-theme.css`, fixed Lightbox zoomed-image overflow scrolling and keyboard/SSE focus recovery in `web/src/components/MediaLightbox.ts` and `web/src/components/ActivityFeed.ts`.
  - **`BUG-72` & `BUG-74`:** Added `app_get_session_media` to `tests/unit/mcp-stdio.test.ts` expected MCP tool list and aligned `.agent-team/agents/ux-designer.md` CSP guardrail phrasing with `src/templates/prompts.ts` (`TR-185`, `TR-187`).

### Security
- **Authenticated & Root-Contained Session Media Endpoint (`GET /api/session-media`):**
  - Added Bearer-authenticated `GET /api/session-media` (`src/server/http-server.ts`, `src/telemetry/index.ts`) resolving opaque `mediaId` tokens via an indexed session-media registry with `assertContainedRegularEntry` symlink/root containment, sensitive-file denylist checks (`.env*`, `.pem`, `.key`, `id_rsa`, credentials), magic-byte validation, `X-Content-Type-Options: nosniff`, `sandbox` CSP for `.svg` responses, `ETag` / `If-None-Match` (`304`) caching, and strict `embed=1` host-IDE + workspace scoping.

## [0.40.0] - 2026-12-28

### Added
- **Board Feature Swimlanes, Grouped Column Presets & ADO Work-Item Hierarchy (`S1-186`, `S1-190`–`S1-196`):**
  - Added first-class `feature` entities (`BoardFeatureSchema`, `normalizeFeatureSlug`, `deriveFeatureTitle`, `pickDeterministicFeatureColor`, bounded `sessions` ring buffer) and `parent_id` hierarchy links in `src/schema/board.ts` and `src/board/engine.ts`, with `board feature` (`list|create|update|assign|unassign|archive`), `board link`, `--feature` / `--parent` flags, feature inheritance across `split`/`add`, and cross-session `buildActiveSessionsByFeature` enrichment in `GET /api/board` and SEP-1865 `app_get_board`.
  - Added configurable `workflow.boardColumns` presets (`grouped` and `classic` built-ins plus custom 1-level column groups in `src/schema/team.ts` and `src/board/columns.ts`).
  - Upgraded `web/src/views/AgileBoard.ts`, `web/src/views/boardSwimlanes.ts`, and `web/src/styles/board.css` with **Feature Swimlanes**, **Grouped Column Presets**, **ADO Work-Item Grouping & Nesting** (`Nested on Story` & `Story Sub-Lanes`), **Pinned Column Headers**, **Live Session Jump** pills, and parent/child Work-Item Hierarchy in the right Inspector (with WCAG AA, Forced Colors, and Fold 7 responsiveness).
- **Mockups Live Feedback Dispatcher & Thinking/Progress HUD (`S1-187`, `S1-188`, `S1-189`):**
  - Added `MockupFeedbackWatchHub` (`src/server/mockup-feedback-watcher.ts`), `POST /api/mockups/feedback/watch` (30s long-poll, `mw_` cursor, self-write suppression), and blocking `watch_mockup_feedback` MCP tool (`150s` checkpoint / `600s` TTL in `src/mcp/server.ts`), plus `controls.json` FS fingerprint/SSE reload and adaptive `1.2s`/`5s` activity reconciliation in `src/server/mockup-activity.ts`.
  - Registered the dedicated read-only **`mockup-dispatcher`** role (`.agent-team/agents/mockup-dispatcher.md`, `src/compiler/`, and all 3 IDE adapters) and updated `ux-designer` / workflow rules.
  - Upgraded `web/src/views/Mockups.ts` and `web/src/components/MockupSessionChat.ts` with concurrent working + prompt cards, dispatcher status pill (`Watching for feedback` / `Dispatching @ux-designer`), compact **Live Designer Thinking & Progress HUD** (`[data-mockup-live-hud]`), and **Instant Hot-Reload Indicator** (`180ms` debounced HTML reload + in-place `controls.json` updates without iframe teardown).

### Changed
- **Model Index Audit & `roleRecommendations` Alignment (`2026-12-28`):**
  - Audited Layer 0/2 model catalogs (`src/schema/model-index.ts`, `src/models/defaults.ts`, `.agent-team/model-index.json`, `web/src/state/modelIndex.ts`) and added explicit `balanced`-tier `roleRecommendations` for `handoff-dispatcher`, `mockup-dispatcher`, `release-engineer`, and `model-specialist` plus `mockup-dispatch` handling in `defaultTierForRoleType`, verified by `tests/unit/model-routing.test.ts`.
- **Retrospective Workflow Refinements & Compiled IDE Sync:**
  - Refined `.agent-team/agents/code-reviewer.md` and `.agent-team/skills/token-efficiency/SKILL.md` for compound read-only shell probes and single-read canonical agent definitions (`107` files in sync across Antigravity, Claude Code, and VS Code Copilot).
- **Documentation, Media Refresh & SemVer Lockstep:**
  - Updated `README.md` (`0.40.0` badge, Agile Board Swimlanes/Column Presets/ADO Hierarchy, `watch_mockup_feedback`/`mockup-dispatcher`/Live Designer HUD, 15 roles / 18 skills, and spec links), refreshed sanitized `docs/media/agile-board.png` and `docs/media/mockups-session-chat.png`, and bumped `0.40.0` across `package.json`, `web/package.json`, `extension/package.json`, `src/mcp/server.ts`, `extension/src/mcpProvider.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `SECURITY.md` (`0.40.x`).

### Fixed
- **Single Active Mockup Prompt Deduplication & Timeout Recovery (`BUG-68`):**
  - Updated `PromptBridge.createPromptReserved` (`src/telemetry/prompt-bridge.ts`) to atomically supersede prior `pending` prompts targeting the same canonical mockup within the same workspace/project, hardened `ask_human` HTTP timeouts & `GET /api/prompts?mockupId=` recovery in `src/mcp/server.ts` (eliminating false `fallbackRequired: true` duplicates), and deduplicated `MockupSessionChat` active prompts.

### Security
- **Dependabot Dependency & Zod v4 Compatibility Updates (`BUG-45`, `BUG-46`, `BUG-47`, `BUG-48`, `BUG-49`):**
  - Upgraded root `zod` to `^4.6.7` (`zod@4.6.7` with Zod v4 `z.record(z.string(), z.unknown())` compatibility in `src/server/feedback.ts`), pinned `web/package-lock.json` `cross-spawn@7.1.2`, and added `extension/package.json` `overrides` for `glob@^14.0.6` (`glob@14.0.9`) and `minimatch@^11.0.8` (`minimatch@11.0.28`), verified by QA `TR-183`.

## [0.39.0] - 2026-12-22

### Added
- **Opt-In `/wayfinder` Multi-Session Discovery Map Skill (`S1-185`):**
  - Added `renderWayfinderSkillTemplate()` in `src/templates/skills.ts`, registered `skills/wayfinder` (`disable-model-invocation: true`) in `src/templates/manifest.ts`, `.agent-team/skills/wayfinder/SKILL.md`, `.agent-team/team.yaml`, `src/compiler/global-install.ts` (Antigravity, Claude Code, and Copilot), and `antigravity-plugin/scripts/build-plugin.mjs`.
  - Provides a local-first, zero-bloat discovery map (`docs/discovery/<slug>-map.md`) separating **Decisions So Far** (1-line gists + pointers), **Active Decision Frontier** (`research`, `prototype`, `grilling`, `task`), **Not Yet Specified** (fog of war), and **Out of Scope**, integrated with `context_pool`, `ask_human`, and Mockups tab prototypes without external issue trackers or unmerged remote branches.
  - Added unit tests in `tests/unit/compiler.test.ts`, `tests/unit/glossary-templates.test.ts`, and `tests/unit/antigravity-plugin.test.ts` verifying `disable-model-invocation: true` preservation across all 3 IDE adapters, `< 8 KB` skill budgets, global install, Antigravity plugin bundling, and zero-bytes-when-disabled glossary parity.

### Changed
- **Deep-Module Heuristics & CSP-Safe Visual Cards in `volatility-audit`:**
  - Upgraded `renderVolatilityAuditSkillTemplate()` (`src/templates/skills.ts`) and `.agent-team/skills/volatility-audit/SKILL.md` with fresh-context scanning, the **Deletion Test**, locality/test-surface & single-adapter seam heuristics, explicit **ADR conflict callouts**, structured CSP-safe inline-`<svg>` before/after candidate cards (*mass diagram*, *layered cross-section*, *call-graph collapse*), `ask_human({ mockupId })` grilling handoff, **rejection-triggered ADRs**, optional design-it-twice for `architectural` refactors, and conditional `docs/GLOSSARY.md` upkeep (preserving zero-bytes-when-disabled).
- **Zero-Interview Synthesis & Test Seams in `architecture-spec` and `grill-me`:**
  - Synced `.agent-team/skills/architecture-spec/SKILL.md` with `renderArchitectureSpecSkillTemplate()` and added **Zero-Interview Post-Discussion Synthesis**, **Test Seams & Prior Art**, and a trimmed decision-dense snippet exception under `intentLevelPlansOnly` while preserving **Exclusive File Ownership**.
  - Updated `grill-me` (`src/templates/skills.ts` and `.agent-team/skills/grill-me/SKILL.md`) with a `/wayfinder` fog-of-war pivot and direct zero-interview `architecture-spec` / inline glossary handoff via `ask_human`.
- **Vertical Tracer-Bullet Slicing, Expand–Contract Refactors & Worktree Guidance in `orchestrator` and `handoff`:**
  - Updated `renderOrchestratorPrompt()` (`src/templates/prompts.ts`), `.agent-team/agents/orchestrator.md`, and `handoff` (`src/templates/skills.ts`, `.agent-team/skills/handoff/SKILL.md`) with vertical slice + upstream prefactoring rules, **expand–contract** decomposition for wide refactors, human-readable `"Title (<ID>)"` naming, opt-in git worktree isolation for overlapping parallel sprints only, and single fresh `balanced` post-review fixer dispatch.
  - Re-synced compiled IDE artifacts (`104` files in sync across Antigravity, Claude Code, and VS Code Copilot).
- **Model Index Audit, Media Check & SemVer Lockstep:**
  - Model index audited (`2026-12-22`) — Layer 0/Layer 2 catalogs and `inferContextWindow` parity are up to date; no UI/UX changes so `docs/media/` screenshots remain unchanged.
  - Bumped `0.39.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.39.x`).

### Fixed
- **Test Harness & Adapter Count Parity:**
  - Updated `tests/unit/security-web.test.ts` (`MockupsView` harness) to supply `../utils/mockupViewports.js` and updated `tests/unit/upgrade.test.ts` expected default `copilot-vscode` adapter file count (`27`) for the new `skills/wayfinder` stock skill.

## [0.38.0] - 2026-12-22

### Added
- **Per-Project Mockup Viewport Configuration & Form Factor Catalog:**
  - Added `project.mockupViewports` schema (`selected`, `defaultPreset`, `defaultScale`, `customPresets`) in `src/schema/mockup-viewports.ts` and `src/schema/team.ts`, persisted atomically to `.agent-team/team.yaml` via `GET /api/mockups/viewports` and `PATCH /api/mockups/viewports` (with `localStorage` fallback when a project has no `team.yaml`), plus `viewports` enrichment on `GET /api/mockups`.
  - Shipped a 25-device built-in form factor catalog across **Mobile**, **Foldable**, **Tablet**, **Handheld** (Steam Deck / OLED, ROG Ally / X 150% OS & 1080p, Legion Go 200% & 150% OS, Nintendo Switch, Switch 2, PlayStation Portal), and **Desktop**, with OS-scaled logical CSS viewports and `@DPR` density tags.
- **Mockups Stage Viewport Switcher, Rotation & Custom Scaling Controls:**
  - Added dynamic per-project preset toolbar, portrait/landscape rotation toggle, `Fit` (contain) & `Fit W` (fit width) modes, quick scale chips (`25%`–`200%`), `-`/`+` step controls, range slider, custom `10%–300%` percentage input, exact-footprint scaled iframe wrapper, and a native `<dialog closedby="any">` **Project Viewports** configurator in `web/src/views/Mockups.ts`, `web/src/utils/mockupViewports.ts`, `web/src/styles/mockups.css`, and `web/src/styles/responsive.css`.
  - Added unit tests in `tests/unit/mockup-viewports.test.ts` covering schema validation, `team.yaml` round-tripping, `1080p` desktop default fallback, `Fit` vs `Fit W` scaling, and rotation.
- **Studio-Hosted Mockup Controls via MCP (`open_studio({ controls })`):**
  - Added `src/schema/mockup-controls.ts`, symlink-safe atomic `<mockupDir>/controls.json` persistence in `src/server/mockups.ts`, `PUT /api/mockups/controls` with live SSE broadcast in `src/server/http-server.ts`, and `controls` / `clearControls` parameters on the `open_studio` MCP tool (`src/mcp/server.ts`).
  - Extended `injectMockupBridgeScript` to push `as:mockup:setControls` updates into mockup iframes (`data-as-ctrl-<id>`, custom `attr`/`cssVar`, `window.__AGENT_STUDIO_CONTROLS__`, and `agent-studio:controls` CustomEvent) and rendered a Studio-hosted `.mk-controls-bar` outside the iframe in `web/src/views/Mockups.ts` so `mockup.html` stays pure target UI.
  - Updated `ux-designer` and `ux-review` agent definitions/templates and added unit tests in `tests/unit/mockup-controls.test.ts`.

### Changed
- **Display-Agnostic Agent Definitions & 1080p Desktop Default:**
  - Removed hardcoded display assumptions from `.agent-team/` agent definitions, skills, and `src/templates/` scaffold generators (`ux-designer`, `frontend-engineer`, `code-reviewer`, `orchestrator`, `ux-review`, `architecture-review`, `ui-ux-pro-max`); agents now design and verify against each project's configured `project.mockupViewports` form factors and scale, defaulting to **1080p Desktop (`1920×1080`)** when nothing is configured/selected.
  - Re-synced compiled IDE artifacts (`101` files in sync across Antigravity, Claude Code, and VS Code Copilot).
- **SemVer Lockstep:**
  - Bumped `0.38.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.38.x`).

## [0.37.1] - 2026-12-21

### Fixed
- **Backend Mockup Scan Caching, Serving Performance & Auto-Reload (`BUG-65`):**
  - Added cached mockup scan/hydration in `src/server/mockups.ts` (`readTeamManifestMockupsDirs` + per-target hydration cache), eliminated double-scan serving in `src/server/http-server.ts`, switched chat target resolution to lightweight metadata lookups, fingerprinted depth-2 mockup assets, and fixed workspace-scoped SSE + recursive `fs.watch` auto-reload reliability.
- **Frontend Optimistic Mockup Switching & Reconnect Token Refresh (`BUG-66`):**
  - Updated `web/src/views/Mockups.ts` with 0ms optimistic mockup switching guarded by `loadSeq` cancellation, worktree-aware SSE reload acceptance, and automatic `capToken` refresh on SSE reconnect after connection drops.
  - Added unit tests in `tests/unit/mockups.test.ts` and `tests/unit/web-mockups.test.ts`.

### Changed
- **Model Index Audit & SemVer Lockstep:**
  - Model index audited by `model-specialist` — up to date (`2026-12-21`).
  - Bumped `0.37.1` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `README.md` (`SECURITY.md` lists `0.37.x`).

## [0.37.0] - 2026-12-20

### Added
- **Static UI Lint CLI & Engine (`agent-studio ui-lint`):**
  - Added zero-dependency static CSS and mockup HTML linter (`src/templates/ui-lint.ts`, `src/cli/commands/ui-lint.ts`, registered in `src/cli/index.ts`) supporting `--dir`/`--project`, `--paths`, `--mockups-only`, `--rules`, `--min-font-px`, `--strict`, `--fail-on`, `--warn-only`, and `--json`, with symlink containment checks (`assertContainedPath`, `isSymlinkEscapingBase`).
- **Opt-In Graphify AST Adapter & CSP-Safe SVG Renderer (`agent-studio graphify`):**
  - Added zero-dependency `graph.json` loader/validator and CSP-safe inline SVG renderer (`EXTRACTED` vs `INFERRED` edge styling) in `src/templates/graphify.ts` and `src/cli/commands/graphify.ts` (`--dir`, `--input`, `--json`, `--svg [out]`, `--out`, `--max-nodes`, `--max-edges`, `--title`).
- **Opt-In `team-setup` Skill-Pack Presets:**
  - Added `src/templates/presets.ts` and wired `--skill-packs` / `--skill-pack` (`ui-ux-pro-max`, `impeccable-ui-lint`, `graphify-ast`) into `src/templates/detect.ts`, `src/templates/manifest.ts`, `src/templates/index.ts`, and `src/cli/commands/init.ts`.
- **Galaxy Z Fold 7 Cover 5-Slot Nav, Accessible More Sheet & Visual Verification:**
  - Added `web/src/state/coverNav.ts` and updated `web/src/app.ts`, `web/src/utils/icons.ts`, and Web Studio stylesheets to render a `<= 5`-slot `< 640px` Fold 7 Cover bottom nav (`Studio`, `Feed`, `Board`, `Usage`, `More`) paired with an accessible `<dialog id="coverMoreSheet">` (`Team`, `Mockups`, `Doctor`) with `Escape` focus restoration, `aria-expanded`/`aria-current` state management, `data-hide-mockups` / `embed=1` parity, and `>= 44px` touch targets.
  - Added opt-in Playwright verification harness `scripts/verify-fold7-visual.mjs` (`npm --prefix web run verify:fold7`) and unit tests in `tests/unit/{cover-nav,ui-lint,graphify,skill-presets,mockups}.test.ts`.
- **Specifications & Session Retrospective:**
  - Added [`docs/specs/tier1-tier2-skill-upgrades.md`](docs/specs/tier1-tier2-skill-upgrades.md) and recorded session retrospective learnings (`2026-12-20-ba5f4a20`).

### Changed
- **Skill, Rule & Prompt Upgrades:**
  - Added rule `#14` (*Simplicity first & surgical changes*) in `renderSharedTeamRules()` (`src/compiler/shared.ts`).
  - Added anti-rationalization tables, `a11y`/`webperf` checks, and Impeccable review vocabulary across `ux-review`, `code-review`, and `qa-validation` (`src/templates/skills.ts` and `.agent-team/skills/`).
  - Audited and applied `disable-model-invocation: true` across manual/high-side-effect skills (`team-setup`, `session-retrospective`, `release-management`, `learn`, `volatility-audit`).
  - Reinforced `ui-ux-pro-max` CSP and vanilla-CSS guardrails in `ux-designer` (`src/templates/prompts.ts` and `.agent-team/agents/ux-designer.md`), and applied retrospective improvements to `.agent-team/agents/{ux-designer,orchestrator,backend-engineer}.md` (`101` files in sync across Antigravity, Claude Code, and VS Code Copilot).
- **Web Studio Typography, Contrast & Backend Cleanup:**
  - Raised all 165 `< 11px` CSS `font-size` declarations across `web/src/styles/{base,mcp-app-theme,mockups,responsive,studio,team,views}.css` to `>= 11px`, cleaned up Ponytail CSS debt, and fixed Light Mode `>= 4.5:1` contrast and `@media (forced-colors: active)` focus-ring precedence.
  - Consolidated safe entry containment and manifest mockup-dir parsing in `src/server/mockups.ts` (`assertContainedRegularEntry`, `readTeamManifestMockupsDirs`).
- **Model Index Audit & SemVer Lockstep:**
  - Model index audited by `model-specialist` — up to date (`2026-12-20`).
  - Bumped `0.37.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, `SECURITY.md` (`0.37.x`), and refreshed `docs/media/foldable-cover.png` & `docs/media/foldable-unfolded.png`.

## [0.36.0] - 2026-12-20

### Added
- **Model Index Evidence & Charts Page:**
  - Added an **Evidence & Charts** tab (`web/src/components/ModelIndexEvidence.ts`, wired into `web/src/components/ModelIndexDialog.ts` and styled in `web/src/styles/team.css`) inside the Model Index Inspector & Editor modal.
  - Displays a `@container`-responsive KPI summary strip (active models, 1M+ context share, accuracy leader, routing priority & update date), a collapsible **How Scores & Routing Decisions Are Calculated** methodology rubric, IDE/tier/deprecated filter controls (automatically hiding multi-IDE pills in `embed=1` mode), an inline SVG **Accuracy vs. Speed Pareto Frontier** scatter plot, ranked accuracy/cost comparison bars, per-IDE tier binding decision cards ("why chosen" rationale + evidence links), and a sortable sticky-header **Model Evidence & Capabilities Matrix** (`aria-sort`, `role="region" tabindex="0"`, `Catalog` vs. `Heuristic` provenance tags, per-model score explanations, verified `https://` provider evidence links, light/dark WCAG AA, `@media (forced-colors: active)`, `44px` coarse-pointer targets, and Galaxy Z Fold 7 three-tier responsive layout).
  - Added optional `scoreRationale` and `https://`-validated `evidenceLinks` fields to `ModelCatalogEntrySchema` (`src/schema/model-index.ts`, `web/src/types.ts`, `web/src/state/modelIndex.ts`) and unit tests in `tests/unit/web-model-evidence.test.ts`.
- **Model Index Specialist Agent & Pre-Release Audit Handoff:**
  - Added `model-specialist` (`.agent-team/agents/model-specialist.md`, registered in `.agent-team/team.yaml` and `.agent-team/model-index.json`) to own cross-provider model research, Layer 0/2 model index & pricing maintenance, and direct pre-release model index audits with `release-engineer`.
  - Updated `.agent-team/agents/release-engineer.md` and `.agent-team/skills/release-management/SKILL.md` (Step 0) to require a pre-release Model Index Audit & Review via `model-specialist` before every release, and synced all 3 IDE adapters (`101` files in sync).

### Changed
- **SemVer Lockstep & Documentation:**
  - Bumped `0.36.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.36.x`).

## [0.35.1] - 2026-12-20

### Added
- **2026-12 Model Index Refresh (Gemini 4 Helium, Claude 5.5, GPT-6):**
  - Added **Gemini 4 Helium** (`gemini-4-helium`, 1M context, balanced coding & parallel subagent successor to Hydrogen) to Layer 0 (`src/schema/model-index.ts`) and Layer 2 (`.agent-team/model-index.json`) catalogs across Antigravity and GitHub Copilot.
  - Added **Claude 5.5** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` in Claude Code; `claude-opus-5.5`, `claude-sonnet-5.5`, `claude-haiku-5.5` in Copilot), **Gemini 4** (`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-helium`, `gemini-4-hydrogen`), and **GPT-6** (`gpt-6.3-astra`, `gpt-6.2-sol`) with 1M context windows to built-in and workspace catalogs.
  - Added published API pricing rates in `src/models/pricing.ts` for Gemini 4 (Carbon $4/$20, Neon $3/$15, Helium & Hydrogen $1.50/$7.50), Claude 5.5 (Opus $4/$20, Sonnet $2/$10, Haiku $0.10/$0.50), and GPT-6 (Astra $8/$40, Sol $2/$10).

### Changed
- **Tier Routing, Heuristics & Context Windows:**
  - Promoted `gemini-4-carbon` from `balanced` to `reasoning` (flagship heavy reasoning) and marked `gemini-4-argon` as `deprecated: true` (routes to Gemini 4 Carbon).
  - Updated workspace Antigravity `balanced` tier to `gemini-4-helium` (with `gemini-4-hydrogen` fallback), Antigravity `reasoning` fallback to include `gemini-4-carbon`, Claude Code family aliases to 1M context, and Copilot default tiers to `claude-opus-5.5` / `claude-sonnet-5.5` / `gemini-4-hydrogen`.
  - Updated `inferModelTier`, `inferModelCapabilities`, `accuracyScore`, and `defaultCostMultiplier` in `src/models/defaults.ts`, aligned `inferContextWindow` across `src/telemetry/types.ts` and `web/src/state/snapshot.ts` (1M context for Claude 5.x and GPT-6), and added `xhigh` suffix formatting in `prettifyModelName`.
  - Re-synced `.agent-team/` across Antigravity, Claude Code, and VS Code Copilot (`98` files in sync) and updated unit tests in `tests/unit/{model-routing,usage-breakdown,telemetry,contract-parity}.test.ts`.
- **SemVer Lockstep & Documentation:**
  - Bumped `0.35.1` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `README.md`.

## [0.35.0] - 2026-12-17

### Added
- **IDE & Harness Message Envelope Parser (`S1-173`):**
  - Added linear-time (`O(n)`), code-fence- and inline-code-aware allowlisted envelope parsing in `src/telemetry/message-envelope.ts` (`parseMessageEnvelope`, `extractCleanMessageText`, `MessageEnvelopeMeta`) supporting **Antigravity** (`<USER_REQUEST>`, `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, `<EPHEMERAL_MESSAGE>`, `<SYSTEM_MESSAGE>`, `<USER_INFORMATION>`, `<ACTIVE_EDITOR>`, `<WORKSPACE_CONTEXT>`), **Claude Code** (`<command-name>`/`<command-message>`/`<command-args>`, `<local-command-stdout>`/`<stderr>`/`<caveat>`, `<ide_opened_file>`, `<ide_selection>`, `<system-reminder>`, `<task-notification>`), and **VS Code / GitHub Copilot** (`<attachments>`/`<attachment>`, `<editorContext>`, `<context>`, `<current_file>`, `<selection>`, `<reminderInstructions>`, `<workspace_info>`, `<environment_info>`).
  - Preserves raw HTML/JSX and fenced/inline code blocks, handles truncated/unclosed trailing tags cleanly, falls back safely so note-only or pure-boilerplate envelopes never collapse to empty strings, and redacts secrets on `payload.messageMeta`.
  - Added unit and adapter integration tests in `tests/unit/message-envelope.test.ts` and compiled frontend tests in `tests/unit/web-message-envelope.test.ts`.

### Changed
- **Human-Readable Telemetry Summaries, Adapter Titles & Hook Prompts (`S1-173`):**
  - Wired `parseMessageEnvelope` / `extractCleanMessageText` into `cleanHumanSummary` (`src/telemetry/types.ts`), `AntigravityAdapter` (`src/telemetry/adapters/antigravity.ts`, preserving raw `MODEL_SELECTION_RE` detection), `ClaudeCodeAdapter` (`src/telemetry/adapters/claude-code.ts`), `CopilotVSCodeAdapter` (`src/telemetry/adapters/copilot-vscode.ts`), and `hook-emit` / `PushBus` (`src/cli/commands/hook-emit.ts`, `src/telemetry/push-bus.ts`) so `payload.body`, `fullBody`, `summary`, session titles, and `bodyTruncated` reflect clean human text alongside bounded `payload.messageMeta`.
- **Messages View Envelope Rendering & Compact Metadata Chips (`S1-174`):**
  - Added `web/src/utils/messageEnvelope.ts` (`resolveMessageDisplay`) and updated `web/src/state/topologyGrouping.ts` (`SmsMessageItem`), `web/src/components/ActivityFeed.ts`, `web/src/styles/studio.css`, and `web/src/styles/mcp-app-theme.css` (plus `tests/unit/web-sms-stream.test.ts` and `tests/unit/web-working-drafts.test.ts`) to strip legacy/live harness XML from **Messages** bubbles and `/api/event-body` expansions, compute `Show more/less` clamping on clean text, render compact scannable metadata chips (settings/model changes, attachments, slash commands, IDE context), and provide an accessible collapsible notes drawer (`role="region"`, `tabindex="0"`, `aria-controls`) with WCAG AA light/dark contrast, `@media (forced-colors: active)`, `44px` coarse-pointer hit targets, and Galaxy Z Fold 7 three-tier wrapping.
- **SemVer Lockstep & Documentation:**
  - Bumped `0.35.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.35.x`).

## [0.34.0] - 2026-12-16

### Added
- **Telemetry Efficiency Hardening Specification (`S1-167`):**
  - Added [`docs/specs/telemetry-efficiency-hardening.md`](docs/specs/telemetry-efficiency-hardening.md) detailing arg-aware PII-free `toolSignature` computation, fresh-token efficiency thresholds, grouped UI agent pills, quiet `CP0` execution, and 2-strike hook guardrails.
- **Arg-Aware `toolSignature` & State-Reset Efficiency Tracking (`S1-168`):**
  - Added optional `NormalizedEventSchema.toolSignature` (`<= 160` chars, PII-free & secret-redacted) in `src/schema/telemetry.ts` (`web/src/types.ts` parity), implemented `computeToolSignature()`, `isAskHumanReattachEvent()`, `isStateQueryEvent()`, `isStateMutatingTransition()`, and `getChurnSignature()` in `src/telemetry/types.ts`, and propagated `toolSignature` across `antigravity`, `claude-code`, `copilot-vscode`, `normalizer.ts`, and `push-bus.ts`.
  - Added unit test suites `tests/unit/telemetry-efficiency-a1.test.ts`, `tests/unit/web-usage-pills.test.ts`, `tests/unit/hook-emit-guardrails.test.ts`, and `tests/unit/bug62-mcp-hardening.test.ts`.
- **Quiet Unit Test Runner & 2-Strike Hook Guardrails (`S1-170`):**
  - Added `scripts/run-tests.mjs` (`--test-reporter=dot` default with `--verbose` / `AGENT_STUDIO_VERBOSE_TESTS=1` override and positional file filters) wired into `package.json` `scripts.test`.
  - Added atomic symlink-safe per-session `PostToolUseFailure` 2-strike circuit-breaker advisories (`<workspaceRoot>/.agent-studio/hook-state/<sha256>.json`, 64-key cap, 24h pruning, success reset) and non-blocking `PreToolUse` verbose-test tips in `src/cli/commands/hook-emit.ts`.

### Changed
- **Grouped Efficiency Insights Agent Pills & Fresh-Token Reporting (`S1-168`, `S1-169`):**
  - Updated `src/telemetry/breakdown.ts` and `src/telemetry/insights.ts` to prefer `toolSignature`, exclude legitimate `ask_human({ promptId })` re-attaches, reset read churn across mutating state epochs, deduplicate error counts by `toolCallId`, and evaluate `heavy_shell_output` against fresh (uncached) tokens (`freshTokens` / `freshSharePercent`).
  - Added `groupAffectedAgentsForInsight()` (`web/src/utils.ts`) and updated `web/src/components/UsageDashboard.ts`, `web/src/views/Usage.ts`, and `web/src/styles/{base,views,mcp-app-theme}.css` to render grouped `×N` agent pills with click-to-cycle step state, insight-scoped focus restore, `.sr-only` accessibility, WCAG AA light/dark & Forced Colors parity, Galaxy Z Fold 7 three-tier support, and `Save ~<N> fresh` copy.
- **Deduplicated `CP0` & Multi-IDE Sync (`S1-170`):**
  - Streamlined `CP0` to `npm run check && npm test` across `.agent-team/team.yaml`, `.agent-team/agents/{backend-engineer,code-reviewer,qa-validator}.md`, `AGENTS.md`, and compiled IDE adapters (`98` synced files).
- **SemVer Lockstep & Documentation:**
  - Bumped `0.34.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.34.x`).

### Fixed
- **`hook-emit` `--workspace` & `--no-http` Isolation (`S1-170`):**
  - Fixed `src/cli/commands/hook-emit.ts` to honor `--workspace` and `--no-http` (`AGENT_STUDIO_HOOK_NO_HTTP=1`, `AGENT_STUDIO_HOOK_NO_TELEMETRY_FALLBACK=1`), eliminating test-time `execute`/`Edit` error leakage into the repository's `.agent-studio/telemetry.jsonl`.
- **`ask_human` Boolean Coercion & `open_studio` Antigravity Stub Verification (`BUG-62`):**
  - Added `questionsJson` fallback and actionable boolean-coercion remediation errors in `resolveAskHumanQuestions()` (`src/mcp/server.ts`), and enabled `open_studio({ createStub: true })` for Antigravity with mandatory `mockupId` validation and symlink-safe `verifyStubFileOnDisk()` verification.
- **Model Index `withFileLock` Stale-Lock Reclaim & Unlock Race (`BUG-63`):**
  - Hardened `withFileLock()` in `src/models/store.ts` with token-owned lock release (`releaseOwnedLockFile`), atomic `tryAcquireExclusiveLockFile`, and Windows transient-error unlink retries to prevent TOCTOU stale-lock reclaim and late-unlock races under parallel writes (matching `BUG-61`).

## [0.33.0] - 2026-12-15

### Added
- **Per-Project Process & Architecture Profiles (`S1-151`–`S1-158`):**
  - Added canonical `ArchitectureProfile` & `ProcessProfile` Zod schemas and Layer 0 preset catalog (`src/schema/{methodology,methodology-presets,primitives,team}.ts`) featuring 6 architecture presets (`idesign`, `clean-hexagonal`, `modular-monolith`, `layered`, `vertical-slice`, `custom`), 5 process presets (`idesign-project-design`, `agile-scrum`, `shape-up`, `spec-lite`, `custom`), and tiered ceremony rigor (`trivial`, `standard`, `architectural`) with zero-bloat defaults.
  - Added `agent-studio methodology` CLI (`presets`, `show`, `apply-preset`, `set`, `generate-fitness`, `scan-layers`, `companions`) in `src/cli/commands/methodology.ts` (`src/cli/index.ts`), `--arch-preset` / `--process-preset` flags on `agent-studio init` (`src/cli/commands/init.ts`), and static fitness / AppMap presence diagnostics in `agent-studio doctor` (`src/templates/fitness.ts`, `src/cli/commands/doctor.ts`).
  - Added bundled `adr` (`docs/adr/NNNN-<slug>.md`) and `volatility-audit` skills (`src/templates/{skills,prompts,manifest}.ts`, `.agent-team/skills/{adr,volatility-audit}/SKILL.md`) plus `GET / PATCH /api/team/methodology` (`src/server/http-server.ts`, `src/telemetry/definitions.ts`).
  - Added the **Process & Architecture** workbench sub-tab inside Web Studio's **Agent Team** view (`web/src/views/Team.ts`, `web/src/views/TeamMethodologyPanel.ts`, `web/src/styles/{views,responsive,mcp-app-theme}.css`) with inline SVG layer diagrams, interactive call-matrix editing, preset switching, `embed=1` scoping, read-only MCP App CLI guidance, and Galaxy Z Fold 7 three-tier responsive support.
- **Zero-Bloat IDesign Additions (`S1-159`–`S1-166`):**
  - **Boundary Linter Config Codegen (`S1-160`):** Added `src/templates/fitness-codegen.ts` and `POST /api/team/methodology/generate-fitness` to compile architecture layer call rules into stack-native configs (`dependency-cruiser`, `import-linter`, `archunit`, `netarchtest`) with managed markers and path containment.
  - **Built-In Zero-Install Layer Import Scanner (`S1-161`):** Added `src/templates/layer-scanner.ts` (`fitness.linter: "builtin-ts"`), `POST /api/team/methodology/scan-layers`, and bounded `doctor` diagnostics for zero-dependency static layer-boundary checking with baseline suppression.
  - **Agile Board Critical Path, Float & Earned Value (`S1-162`):** Added `src/board/critical-path.ts`, MCP `board { op: "critical_path" }` (`src/mcp/server.ts`), CLI `agent-studio board critical-path`, `GET /api/board/critical-path`, and the Project Design CPM/EVM strip (critical-path chain, slack/float, SPI / completion ratio, and bottleneck alerts) in `web/src/views/AgileBoard.ts`.
  - **Companion Registry & MCP Context-Tax Guard (`S1-163`):** Added `COMPANION_CATALOG` (`appmap`, `d2`, `serena`, `excalidraw`, `codescene`) and `src/compiler/mcp-companions.ts` to deterministically sync/prune opt-in companion MCP entries across `.mcp.json`, `.vscode/mcp.json`, and Antigravity `mcp_config.json` with zero schema-token tax when disabled.
  - **Optional On-Demand Domain Glossary (`S1-164`):** Added `src/templates/glossary.ts` and `POST /api/team/methodology/scaffold-glossary` to scaffold `docs/GLOSSARY.md` with at most a 1-line pointer when enabled.

### Changed
- **Token-Capped Multi-IDE Methodology Compilation & Upgrade Preservation (`S1-153`–`S1-155`):**
  - Updated `src/compiler/{shared,index,antigravity,claude-code,copilot-vscode,merge}.ts` to emit a token-capped (`<= 1,800` chars, `0` bytes when unconfigured) `Process & Architecture` rules block across Antigravity, Claude Code, and VS Code Copilot, and updated `src/cli/commands/upgrade.ts` to preserve user methodology profiles across upgrades.
- **SemVer Lockstep & Documentation:**
  - Bumped `0.33.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.33.x`), refreshed `docs/media/team-model-routing.png` and `docs/media/agile-board.png`, and added `docs/media/team-process-architecture.png`.

## [0.32.0] - 2026-12-15

### Added
- **Cross-IDE `handoff-dispatcher` Agent & `/handoff` Skill (`S1-150`):**
  - Added a dedicated, strictly read-only **`handoff-dispatcher`** role (with backwards-compatible `isHandoffRole()` recognition for `roleType: "handoff"` or `boardRole: "handoff"` / `id: "handoff-dispatcher"`) and bundled **`skills/handoff/SKILL.md`** across default team templates (`src/templates/{manifest,prompts,skills}.ts`), global IDE installation (`src/compiler/global-install.ts` for Antigravity, Claude Code, and VS Code / GitHub Copilot), the native Antigravity MCP App plugin (`antigravity-plugin/scripts/build-plugin.mjs`), and Agent Studio's canonical `.agent-team/` roster.
  - Enforced read-only capability stripping (`edit`/`write_docs`/`edit_tests`/`shell`) in `src/compiler/capabilities.ts`, `mainAgent: true` in Antigravity (`src/compiler/antigravity.ts`), `user-invocable: true` + `handoff.prompt.md` (`legacy-local`) in Copilot (`src/compiler/copilot-vscode.ts`, `src/compiler/index.ts`), balanced model tier defaults (`src/models/defaults.ts`), and `PreToolUse` / `preToolUse` hook containment in `src/cli/commands/hook-emit.ts`.
- **Single-Call `board { op: "handoff_pack" }` & Extended `ContextHandoffSchema` (`S1-150`):**
  - Extended `ContextHandoffSchema` (`src/schema/board.ts`) with optional `target_role`, `recommended_tier`, `reroute_reason`, and `compact_focus`, and added non-breaking `[HANDOFF_COMPLETENESS_WARNING]` alerts in `boardHandoff()` (`src/board/engine.ts`) when `modifiedFiles`, `verifiedChecks`, or `remainingWork` are omitted during `dev`/`test`.
  - Added `boardHandoffPack()` exposed via MCP `board { op: "handoff_pack" }` (`src/mcp/server.ts`) and CLI `agent-studio board handoff-pack` (`src/cli/index.ts`) supporting both pending handoff/split queue inspection (omitting `itemId`) and single-item prefix-first `context_pool` + checkpoint + fallback `compactFocus` + per-IDE dispatch packs.
- **Agile Board `Resume via handoff-dispatcher` Inspector Actions (`S1-150`):**
  - Updated `web/src/views/AgileBoard.ts`, `web/src/types.ts`, and `web/src/styles/board.css` to surface `target_role`, `recommended_tier`, `reroute_reason`, `compact_focus`, and one-click copyable `handoff-dispatcher` resume commands (scoped strictly to the host IDE in `embed=1`, showing Antigravity, Claude Code, and VS Code Copilot in standalone Web Studio, with `44px` coarse touch targets and `@media (forced-colors: active)` support).

### Changed
- **IDE-Aware & Board-Aware Hybrid Context Advisories:**
  - Upgraded `buildContextAdvisoryMessage()` (`src/telemetry/push-bus.ts`) and hook/MCP advisory call sites (`src/cli/commands/hook-emit.ts`, `src/mcp/server.ts`) to guide non-board exploratory sessions toward structured native `/compact` while routing board-tracked work to `board { op: "handoff" }` + `handoff-dispatcher` with per-IDE nesting awareness (Antigravity nested `invoke_subagent`, Claude Code flat 1-level delegation + `PreCompact` preservation focus + `claude --agent handoff-dispatcher`, and Copilot `preCompact` state flushing before silent truncation).
- **Canonical Team Memory & Cross-IDE Learnings:**
  - Persisted cross-IDE handoff, subagent-nesting, and native-compact invariants across `.agent-team/skills/{platform-validation,agile-board-workflow,architecture-review}/SKILL.md`, `.agent-team/agents/orchestrator.md`, and `src/compiler/shared.ts` (Rule #12), and added comprehensive unit tests in `tests/unit/handoff-dispatcher.test.ts`.
- **SemVer Lockstep & Documentation:**
  - Bumped `0.32.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.32.x`), and refreshed `docs/media/agile-board.png`.

## [0.31.0] - 2026-12-14

### Added
- **Enhanced Multi-Agent Swimlane Timeline & Bidirectional Sync (`S1-143`–`S1-148`):**
  - Added an expandable, vertically resizable **Multi-Agent Swimlane Drawer** (`web/src/components/TimelineSwimlaneDrawer.ts`, `web/src/state/timelineModel.ts`), upgraded compact scrubber bar, and collapsible mini-pill (`web/src/components/TimelineScrubber.ts`).
  - Added **Event-Index** (default) and toggleable **Wall-Clock** coordinate modes with `>15s` compressed hatched idle-break dividers and dwell-capped playback (`1×` / `2×` / `4×`), non-drop priority pins (`error`, `prompt`, `handoff`, `board`) + 160-bin coalesced density bands + SVG parent-to-child handoff arcs, Prev/Next priority jump chips, kind filters, and a `1×..20×` interactive minimap zoom/pan brush with inline dim-to-match search.
  - Added passive crosshair highlight + explicit `"Scrub to here"` (`Shift+Click` / double-click) bidirectional sync across `ActivityFeed`, `PayloadInspector`, `BehindResponseDrawer`, and `TopologySvg`, plus lazy `/api/event-body` 120-entry LRU hydration in `PayloadInspector`.
  - Added `event.id` + optimistic spawn cursor anchoring with `LIVE (+N)` / eviction notices and `eventWindow` (`MAX_EVENTS_PER_SESSION = 2000`) metadata across `PushBus` and `buildSessionSnapshot()` (`src/telemetry/{push-bus,normalizer,types}.ts`, `web/src/types.ts`).
  - Added full Galaxy Z Fold 7 three-tier responsive support (`horizontal-viewport-segments: 2`, Cover mini-pill + bottom sheet, `44px` coarse-pointer targets), `embed=1` layout clearing, MCP App Light Mode, `prefers-reduced-motion`, and `forced-colors` support (`web/src/styles/{studio,responsive,mcp-app-theme}.css`).
- **Group Lanes by Role (`S1-149`):**
  - Added a persisted **`By Role`** toggle in the Swimlane Drawer toolbar (`web/src/components/TimelineSwimlaneDrawer.ts`, `web/src/state/timelineModel.ts`) that merges multi-instance subagents (aligned with Topology role grouping, keeping `root` isolated) into role swimlanes with `×N` badges, keyboard-accessible expand/collapse disclosure chevrons revealing indented per-instance sub-lanes, and remapped SVG handoff arcs across Desktop, Galaxy Z Fold 7 Open/Cover, `embed=1`, Light Mode, and Forced Colors (`web/src/styles/{studio,responsive,mcp-app-theme}.css`).

### Changed
- **Replay Performance, Thinking Capture & Workflow Prompts:**
  - Added `createSnapshotMemoizer()` checkpointed replay and `requestAnimationFrame` scrub coalescing in `LiveStudioView` (`web/src/state/snapshot.ts`, `web/src/views/LiveStudio.ts`) to eliminate duplicate `buildSnapshot()` evaluations during rapid scrubbing.
  - Guaranteed `EventBodyStore` capture for `thinking_start` bodies across adapters (`src/telemetry/adapters/antigravity.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/push-bus.ts`).
  - Added scoped non-hijacking keyboard shortcuts (`Space`, `ArrowLeft`/`ArrowRight`, `Home`/`End`, `[`/`]`, `L`) and updated `ux-designer`, `qa-validator`, and `frontend-engineer` prompts (plus compiled IDE adapters).
- **SemVer Lockstep & Documentation:**
  - Bumped `0.31.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.31.x`), and refreshed `docs/media/*` Live Studio & foldable visuals.

### Security
- **Scoped `/api/event-body` Cache Authorization (`TelemetryAggregator.getEventBody`):**
  - Hardened `TelemetryAggregator.getEventBody()` (`src/telemetry/index.ts`) and `GET /api/event-body` (`src/server/http-server.ts`) to validate `workspace`, `ide`, and `project` ownership and `isAuthorizedWorkspaceRoot` unconditionally before returning warm `EventBodyStore` cache hits (`tests/unit/event-body.test.ts`).

## [0.30.1] - 2026-12-14

### Fixed
- **Live Session Progress Bar Checklist Compliance (Cross-IDE & Global Antigravity Plugin):**
  - Added the **Live Execution Progress Checklist** guardrail to `renderSharedTeamRules` (`src/compiler/shared.ts`) so compiled rules across Antigravity (`.agents/plugins/*/rules/AGENTS.md`), Claude Code (`CLAUDE.md`), and VS Code Copilot (`.github/copilot-instructions.md`) require agents to emit and maintain host checklists (`update_steps`, `TodoWrite`/`TaskCreate`+`TaskUpdate`, `manage_todo_list`) on multi-step (`>= 3` phase) tasks.
  - Added rule #14 (`Live execution progress (\`update_steps\`)`) to the global Antigravity plugin rules (`antigravity-plugin/scripts/build-plugin.mjs` → `~/.gemini/config/plugins/agent-studio/rules/AGENTS.md`) so Antigravity sessions across all projects render live session progress bars even in repos without `.agent-team/`.
  - Recorded the **Live Execution Progress Checklist Invariant** in `AGENTS.md` and `.agent-team/skills/architecture-review/SKILL.md`, re-synced all IDE adapters, and added regression coverage in `tests/unit/templates-retrospective.test.ts`.

### Changed
- **SemVer Lockstep & Documentation:**
  - Bumped `0.30.1` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `README.md`.

## [0.30.0] - 2026-12-13

### Added
- **UI/UX Pro Max Design System & Approved 6-Page Specs (`S1-134`):**
  - Installed `nextlevelbuilder/ui-ux-pro-max-skill` (`.agents/skills/ui-ux-pro-max/`, `skills-lock.json`) and authored the canonical design system (`design-system/agent-studio/MASTER.md`), per-page specs (`design-system/agent-studio/pages/{live-studio,usage-insights,agent-team,agile-board,mockups,doctor}.md`), and 7 interactive reference mockups (`docs/mockups/redesign-00..06/mockup.html`).
- **Precision Obsidian & Light Paper Dual-Theme Redesign (`S1-136`–`S1-142`):**
  - **Foundation (`S1-136`):** Implemented Precision Obsidian (dark-first) + Light Paper (`[data-theme="light"]`) dual-theme tokens (`web/src/styles/tokens.css`, `web/src/utils/theme.ts`), Signal Emerald accents, a unified `20×20` `1.5px` SVG icon system (`web/src/utils/icons.ts`), modular per-view CSS architecture, and the redesigned `ContextBar` shell (`web/src/components/ContextBar.ts`).
  - **Live Studio (`S1-137`):** Redesigned Topology mesh, Activity Feed, Timeline Scrubber, Payload Inspector, Behind-Response Drawer, and a vertically resizable **Waiting on you** prompt dock (`web/src/components/{TopologySvg,ActivityFeed,TimelineScrubber,PayloadInspector,BehindResponseDrawer,QuestionCard}.ts`).
  - **Usage Insights (`S1-138`):** Placed Usage & Cache charts above the Context Pool section, added the **Executive Efficiency Digest** and **Efficiency Playbook**, and introduced progressive hidden-by-default `Guide Notes` / `?` toggletips (`web/src/views/Usage.ts`, `web/src/components/ContextPoolPanel.ts`, `web/src/styles/usage.css`).
  - **Agent Team (`S1-139`):** Built a calm 3-tab workbench (`Roster`, `Routing & Models`, `Rules & Skills`) with a Smart-Zone ruler and refreshed `ModelIndexDialog` (`web/src/views/Team.ts`, `web/src/components/ModelIndexDialog.ts`, `web/src/styles/team.css`).
  - **Agile Board (`S1-140`):** Delivered Linear-grade Kanban cards, a sticky item Inspector, and a Testrun Matrix (`web/src/views/AgileBoard.ts`, `web/src/styles/board.css`).
  - **Mockups Studio (`S1-141`):** Implemented a 3-pane workspace with clean split resizers, gallery search/filters, DOM Inspect element pinning, and redesigned `MockupSessionChat` (`web/src/views/Mockups.ts`, `web/src/components/MockupSessionChat.ts`, `web/src/styles/mockups.css`).
  - **Doctor & Guides (`S1-142`):** Added a Health Matrix, filterable Check Ledger, and Usage Guides tablist (`web/src/views/Doctor.ts`, `web/src/styles/doctor.css`), maintaining Galaxy Z Fold 7 three-tier responsive ergonomics and WCAG AA / Forced Colors support across all views.

### Changed
- **`/learn` Core Blueprint & Skill Propagation (`S1-135`):**
  - Propagated parallel UX peer-sync, CSP safety, and token-efficiency learnings across `src/templates/{prompts,skills}.ts`, `.agent-team/`, and compiled Antigravity, Claude Code, and GitHub Copilot / VS Code targets (plus `tests/unit/compiler.test.ts`).
- **SemVer Lockstep & Documentation:**
  - Bumped `0.30.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.30.x`).

### Fixed
- **`BUG-55` (Antigravity Git Worktree Mockup Root):** Carved out `~/.gemini/antigravity/worktrees/<repo>/<worktree>` in `isProtectedWorkspaceRoot` (`src/server/mockups.ts`, `tests/unit/security-http-mockups.test.ts`) so worktree mockups load cleanly.
- **`BUG-56` (Workspace-Scoped Mockup & Prompt Resolution):** Preserved workspace-scoped mockups and pending prompt auto-resolution when a manifest's `project.id` differs from the registered worktree slug (`src/server/mockups.ts`, `src/server/http-server.ts`).
- **`BUG-57` (Scoped Mockups Prompt-Dock CSS):** Scoped `web/src/styles/mockups.css` prompt-dock rules strictly under `.msc-shell` to prevent cross-view CSS leakage.
- **`BUG-58` (Agile Board Select Bubbling & Focused Control Protection):** Stopped Role/Sprint `<select>` click bubbling in `web/src/views/AgileBoard.ts` and deferred SSE/background re-renders while interactive controls hold focus (`web/src/views/{AgileBoard,Usage,Team,Doctor}.ts`, `web/src/components/ContextBar.ts`).
- **`BUG-59` (Failed Subagent Telemetry Isolation):** Prevented failed `invoke_subagent` calls from reactivating idle sibling subagents (`src/telemetry/adapters/{antigravity,claude-code}.ts`, `src/telemetry/normalizer.ts`, `web/src/state/snapshot.ts`).
- **`BUG-36` (Gemini 4 Hydrogen Tier Classification):** Classified `Gemini 4 Hydrogen Tiered High` as `balanced` and `Xhigh` / `Neon` as `reasoning` (`src/models/{defaults,pricing}.ts`, `src/schema/model-index.ts`, `web/src/state/modelIndex.ts`).
- **`BUG-60` (Windows 8.3 Short-Path Canonicalization):** Canonicalized filesystem roots and containment comparisons using `realpathSync.native` (`src/server/{mockups,http-server,runtime-token}.ts`, `src/compiler/{gitignore,shared,uninstall}.ts`, `src/mcp/server.ts`) so Windows 8.3 short paths (e.g., `RUNNER~1` in `os.tmpdir()`) resolve consistently across CI and local worktrees.

## [0.29.2] - 2026-12-13

### Fixed
- **`BUG-50` (Electron Workbench CSP `frame-ancestors` & Iframe Readiness):**
  - Added `vscode-file:` and `https://*.vscode-cdn.net` to `frame-ancestors` in `STUDIO_CSP_HTML`, mockup preview CSP, and `/api/stream` (`src/server/http-server.ts`) plus `https://<id>.vscode-cdn.net` webview origin parity (`src/server/http-server.ts`, `web/src/utils/hostBridge.ts`, `web/src/api.ts`), unblocking Antigravity IDE and desktop VS Code Electron webviews.
  - Updated `StudioPanel` (`extension/src/webviewProvider.ts`) and `web/src/app.ts` to wait for a verified `agentStudio:frameReady` / `agentStudio:*` message before hiding the loading overlay so CSP-blocked frames preserve the 5-second fallback instead of rendering a blank panel.
- **`BUG-54` (Embedded `StudioPanel` `Sec-Fetch-Site: cross-site` Fix):**
  - Updated `isSecFetchSiteBlocked` (`src/server/http-server.ts`) so Bearer-authenticated same-origin iframe `GET`/SSE (omitted `Origin`) and `POST`/`PUT`/`PATCH` (`Origin: base`) calls inside `StudioPanel`, plus same-origin `POST /api/auth/verify`, succeed after `checkPromptOrigin` validates `Host`/`Origin`, fixing `CONNECTING` loops and empty session lists in IDE webviews while keeping unauthenticated cross-site probes and evil `Origin` headers `403` blocked.
- **`BUG-53` (Automatic Stale Daemon Replacement & Working Loopback Restart):**
  - Added loopback-only Bearer-authenticated `POST /api/shutdown` (`src/server/http-server.ts`, `src/cli/commands/serve.ts`) and updated `ServerManager` (`extension/src/serverManager.ts`) so `ensureRunning()` detects stale local loopback daemons (`version-mismatch` or `startedAt < studio-cli.mjs mtimeMs`) and automatically replaces them on reload, and `Agent Studio: Restart Server` cleanly restarts attached local loopback `"external"` daemons (with HMAC-verified `SIGTERM` fallback for legacy `<= 0.29.1` daemons, leaving remote `externalUrl` servers and untrusted workspaces untouched).
- **`BUG-51` (Seamless Loopback Browser Auth & Unlock Guidance):**
  - Added `appendLoopbackAuthFragment` (`extension/src/webviewProvider.ts`, `extension/src/extension.ts`) so trusted loopback launches via `Agent Studio: Open in Browser` and panel/sidebar buttons append `#token=<token>` (never non-loopback `externalUrl`, query strings, or MCP `open_studio`), printed clickable `#token=` URLs on loopback `agent-studio serve`, and updated Unlock Studio guidance (`web/src/app.ts`).
- **`BUG-52` (Test Isolation):**
  - Isolated `AGENT_STUDIO_HOME` in the `BUG-34` test inside `tests/unit/mcp-stdio.test.ts` so `npm test` does not read host `~/.agent-studio/projects.json`.

### Added
- **`Agent Studio: Copy Access Token` Command (`BUG-51`):**
  - Added the trust-gated `agentStudio.copyAccessToken` command (`extension/package.json`, `extension/src/extension.ts`) to copy the active runtime Bearer token to the clipboard for browser Unlock Studio recovery.

### Changed
- **SemVer Lockstep & Documentation:**
  - Bumped `0.29.2` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `README.md`.

## [0.29.1] - 2026-12-08

### Security
- **HTTP/SSE Bearer Auth, Anti-Squatting & Origin Hardening (`S1-127`, `S1-128`):**
  - Enforced mandatory `Authorization: Bearer <token>` (`crypto.timingSafeEqual`) across all `/api/*` REST and SSE routes, leaving only minimal liveness metadata on unauthenticated `GET /api/health` (`src/server/http-server.ts`).
  - Added 256-bit CSPRNG runtime token persistence (`~/.agent-studio/run/server-<port>.json`, `0600` + Windows `icacls` user-only ACLs, symlink refusal) and HMAC-SHA256 `X-Studio-Challenge` daemon identity verification to prevent local port squatting (`src/server/runtime-token.ts`, `extension/src/serverManager.ts`, `src/cli/commands/hook-emit.ts`).
  - Eliminated wildcard `Access-Control-Allow-Origin: *` from API/SSE routes; enforced strict `Host`, `Origin`, `Sec-Fetch-Site`, `CSP` (`frame-ancestors 'self' vscode-webview:`), `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` headers; migrated Web Studio SSE from `EventSource` to `fetch()` `ReadableStream` with `#token=` `sessionStorage` bootstrap and a responsive **Unlock Studio** modal (`web/src/api.ts`, `web/src/app.ts`, `web/src/main.ts`, `web/src/utils/hostBridge.ts`).
- **Isolated Opaque-Sandbox Mockup Preview (`S1-129`):**
  - Replaced same-origin mockup iframe loading with short-lived HMAC capability URLs (`/api/mockup-p/<capToken>/<id>`) under `Content-Security-Policy: sandbox allow-scripts; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'` and `<iframe sandbox="allow-scripts">`, paired with an exact-origin `postMessage` bridge (`as-mockup-bridge`) for element pinning and scroll persistence, `lstat` symlink refusal, `10 MiB` asset caps, and a safe static asset extension allowlist (`src/server/mockups.ts`, `src/server/http-server.ts`, `web/src/views/Mockups.ts`, `web/src/utils/mockupInspector.ts`).
- **Telemetry, Context Pool & MCP Hardening (`S1-130`, `S1-131`):**
  - Added shared secret redaction (`src/telemetry/redact.ts`) across telemetry adapters, `EventBodyStore`, and expanded `CONTEXT_POOL_SECRET_RULES` (`src/schema/context-pool.ts`), plus bounded `lstat` reads in `src/telemetry/body-store.ts` and `src/telemetry/adapters/claude-code.ts`.
  - Fixed prototype-pollution risks (`__proto__`/`constructor`/`prototype` filtering) in VS Code delta JSONL reconstruction (`src/telemetry/adapters/copilot-vscode.ts`) and non-destructive merge helpers (`src/compiler/merge.ts`), and replaced exponential-backtracking HTML-comment regex parsing in `src/telemetry/adapters/antigravity.ts` with `O(n)` linear scanning.
  - Added `<untrusted_workspace_data>` prompt-injection framing across Context Pool `packMarkdown`, retrospectives, `CHAT.jsonl`/`FEEDBACK.md`, and `ask_human` outputs (`src/context-pool/pack.ts`, `src/server/mockup-chat.ts`, `src/server/feedback.ts`, `src/telemetry/insights.ts`).
  - Hardened the SEP-1865 MCP App (`src/mcp/server.ts`) with per-session CSPRNG `_appToken` validation on mutating `app_*` tools, `_meta.ui.csp` lockdown, and strict containment on `board report`, `workflow.boardPath`, `project.mockupsDirs`, and `agent-studio init` (`src/board/engine.ts`, `src/board/registry.ts`, `src/cli/commands/init.ts`).
- **VS Code / Antigravity Extension Trust & Isolation (`S1-132`):**
  - Declared `untrustedWorkspaces: "limited"` and `"scope": "application"` for `agentStudio.host` and `agentStudio.externalUrl` (`extension/package.json`), added minimal spawn environment allowlisting (`agentStudio.inheritGithubToken` opt-in), CSPRNG webview nonces, pinned `frame-src`, live `StudioPanel` token synchronization, sidebar command allowlisting, `fs.realpathSync` file-link containment, and hardened `cliShim` resolution (`extension/src/extension.ts`, `extension/src/serverManager.ts`, `extension/src/webviewProvider.ts`, `extension/src/fileLinkBridge.ts`, `extension/src/cliShim.ts`).
- **Portable Launcher, Compiler, Hooks & Security Policy (`S1-126`, `S1-133`):**
  - Hardened `src/compiler/launcher.ts` to pin `@jakehesson/agent-studio`, drop `cwd/node_modules/.bin` precedence, reject relative or CWD-contained `AGENT_STUDIO_HOME`, and eliminate `cmd.exe /d /s /c` invocations.
  - Hardened `src/compiler/shared.ts`, `src/compiler/uninstall.ts`, `src/compiler/global-install.ts`, and `antigravity-plugin/scripts/build-plugin.mjs` against `<!-- agent-studio:begin/end -->` delimiter injection, symlinked install destinations, and unvalidated manifest path deletes.
  - Updated `src/cli/commands/hook-emit.ts` to authenticate `<1ms` local ingest with the runtime Bearer token, block `PreToolUse` agent calls to `app_*` MCP tools, and tighten shell-write/symlink/subdirectory-CWD guardrails on `pipeline/board.json` and `pipeline/context-pool.json`.
  - Documented the five-boundary security architecture in `SECURITY.md` and `docs/specs/security-hardening.md`, backed by `37` new security regression tests (`tests/unit/security-*.test.ts`).

### Changed
- **Workflow Rules, Docs & SemVer Lockstep:**
  - Updated `.agent-team/agents/orchestrator.md`, `.agent-team/skills/token-efficiency/SKILL.md` (plus compiled IDE adapters), and `docs/guides/ANTIGRAVITY.md` with scoped `@jakehesson/agent-studio` examples, `context_pool` discipline, and retrospective token-efficiency rules.
  - Bumped `0.29.1` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.29.x`).

## [0.29.0] - 2026-12-07

### Added
- **Doctor Git Ignore & Solo-Use Artifact Isolation (`S1-123`–`S1-125`):**
  - Added smart artifact discovery and classification (`exclusive`, `shared_owned`, `shared_mixed`, `optional_docs`) in `src/compiler/gitignore.ts`, reusing `analyzeMergedWorkspaceFile` (`src/compiler/merge.ts`) and symlink-safe directory traversal (`src/compiler/shared.ts`), while keeping `AGENTS.md` / `GEMINI.md` and runtime `.gitignore` defaults intact.
  - Added non-destructive, atomic delimited-block management for `.gitignore` and local-only `.git/info/exclude` (including git worktree common-dir resolution and lockfile protection), plus read-only `git ls-files` tracked-file detection and copyable `git rm --cached` remediation.
  - Added `agent-studio doctor --gitignore` CLI workflow (`--target gitignore|exclude`, `--dry-run`, `--remove`, `--include-docs`, `--include-shared`) and embedded `DoctorReport.gitignore` diagnostics (`src/cli/commands/doctor.ts`, `src/cli/index.ts`).
  - Added `POST /api/doctor/gitignore/{preview,apply,remove}` REST endpoints (`src/server/http-server.ts`) with `planHash` stale-plan detection, Zod validation, and unit/integration test coverage (`tests/unit/doctor-gitignore.test.ts`, `tests/unit/doctor-gitignore-ui.test.ts`, `tests/unit/server.test.ts`).
  - Added the **Git Ignore & Solo-Use Isolation** card to the Web Studio & IDE Extension Doctor view (`web/src/views/Doctor.ts`, `web/src/api.ts`, `web/src/types.ts`, `web/src/styles/views.css`, `web/src/styles/mcp-app-theme.css`) with target switcher, category toggles, amber mixed-content & tracked-file banners, live block preview, MCP App Light Mode support, strict `embed=1` host-IDE scoping, and Galaxy Z Fold 7 responsive/a11y layout.

### Changed
- **Team Prompts & Token-Efficiency Workflow Refinements:**
  - Updated `.agent-team/agents/{frontend-engineer,orchestrator,qa-validator}.md` and `.agent-team/skills/token-efficiency/SKILL.md` (plus compiled IDE adapters across Antigravity, Claude Code, and GitHub Copilot / VS Code) with Agent Studio UI invariants (Light Mode parity, `embed=1` scoping, Fold 7/a11y, stateful tests), review-before-QA dispatch ordering, compound CP0/CP1 QA gate runs, and windowed reads / `>= 60s` blocking waits.
- **SemVer Lockstep & Documentation:**
  - Bumped `0.29.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.29.x`).

### Security
- **Origin, Containment & Read-Only Git Guards:**
  - `POST /api/doctor/gitignore/{preview,apply,remove}` enforces `checkPromptOrigin` loopback/origin validation, `OPTIONS` CORS preflight allowlisting, 64 KB body size caps, `isProtectedWorkspaceRoot` checks, symlink-escape containment checks, and strictly read-only `git ls-files` inspection without ever auto-mutating the Git index.

## [0.28.0] - 2026-12-07

### Added
- **Dedicated Re-evaluation / Audit Mode for Existing Team Upgrades:**
  - Upgraded `.agent-team/agents/team-setup.md`, `.agent-team/skills/team-setup/SKILL.md`, and the stock template generators (`src/templates/prompts.ts`, `src/templates/skills.ts`) used by `agent-studio init` and `agent-studio init --global`, plus compiled IDE adapters across Antigravity, Claude Code, and GitHub Copilot / VS Code and parity tests (`tests/unit/compiler.test.ts`).
  - Added an explicit **Re-evaluation / Audit Mode** branch (when `.agent-team/team.yaml` already exists) alongside Brownfield and Greenfield modes in Step 1b, presenting a concrete **keep / prune / add / update** diff via `ask_human` in Step 2 before modifying `.agent-team/`.
  - Instructed existing teams to **skip `agent-studio init`** in Step 3 and run `agent-studio upgrade --dry-run` + `agent-studio upgrade` (preserving `pipeline/board.json` and customized `.agent-team/*.md` prompts), and added **Step 4d (Safe Role Pruning & Board Hygiene)** to check/reassign active `pipeline/board.json` assignees via the MCP `board` tool, update `team.yaml` (`roster` + `orchestrator.handoffs`) and `.agent-team/model-index.json` in lockstep, and remove orphaned `.agent-team/agents/<removed-role>.md` files before running `agent-studio sync`.
- **Doctor Screen & CLI Re-evaluation / Audit Mode Instructions:**
  - Added the **Team Re-evaluation & Upgrade Audit** card (`buildReevaluationInstructions` / `renderTeamReevaluationCard`) to the Web Studio & IDE Extension Doctor screen (`web/src/views/Doctor.ts`) with a 3-step copyable workflow (`upgrade` → `team-setup` Audit Mode → `sync && doctor`), strict `embed=1` host-IDE scoping, accessible live-region copy status announcements, an expandable `<details>` audit checklist, and Galaxy Z Fold 7 three-tier responsive, `pointer: coarse`, `forced-colors`, and light-theme styling (`web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`).
  - Added a dedicated **"Re-evaluate & audit an existing team"** prompt card to all three IDE Usage Guides (`web/src/components/IdeUsageGuides.ts`) and a `Team Audit` hint line to CLI `agent-studio doctor` output (`src/cli/commands/doctor.ts`).

### Changed
- **SemVer Lockstep & Documentation:**
  - Bumped `0.28.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.28.x`).

## [0.27.0] - 2026-12-06

### Added
- **Greenfield & Multi-Tool Pipeline Onboarding for `team-setup`:**
  - Upgraded `.agent-team/agents/team-setup.md`, `.agent-team/skills/team-setup/SKILL.md`, and the stock template generators (`src/templates/prompts.ts`, `src/templates/skills.ts`) used by `agent-studio init` and `agent-studio init --global`, along with compiled IDE adapters across Antigravity, Claude Code, and GitHub Copilot / VS Code and unit test parity checks (`tests/unit/compiler.test.ts`).
  - **Greenfield vs. Brownfield Mode (Step 1b):** Retains read-only `research` subagent architectural surveys for brownfield repos (`5+` source files) and skips codebase surveys on empty / `< 5`-file greenfield repos to capture target architecture, inputs/outputs, invariants, and domain stack via `ask_human` in Step 2.
  - **External Tooling, Runtime & Modality Audit (Step 1d):** Inventories non-standard CLIs (e.g., Blender, FFmpeg, Meshroom/COLMAP), cloud REST APIs, MCP servers, local hardware constraints (e.g., GPU/VRAM), and required model modalities before staffing.
  - **Evidence-Gated Role Sizing, Pruning & Multimodal Routing (Step 2):** Starts from the core control plane (`orchestrator`, `code-reviewer`, `qa-validator`), justifies every added specialist by tool, modality, or verification boundary, prunes irrelevant default web roles (`ux-designer`, `frontend-engineer`, `backend-engineer`), and flags vision/multimodal specialists in `model-index.json` / `modelTier` routing.
  - **Artifact Handoff Contracts, Domain QA Gates & HITL Playbooks (Step 2 & Step 4c):** Extends `workflow.checkpoints` beyond unit tests/linters to domain and physical-world thresholds, requires specialist prompts to declare exact **Inputs & Outputs**, **Tool Bindings**, and **When Blocked / Fallbacks** (`ask_human` pause conditions), and generates a shared `.agent-team/skills/pipeline-contracts/SKILL.md` for multi-artifact pipelines referenced by `orchestrator` and `qa-validator`.

### Changed
- **SemVer Lockstep & Documentation:**
  - Bumped `0.27.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.27.x`).

## [0.26.0] - 2026-12-05

### Added
- **Live UX Agent Working Feedback in Mockup Chat (`S1-114`, `S1-116`, `BUG-41`–`BUG-43`):**
  - Added `MockupActivityTracker` (`src/server/mockup-activity.ts`) and typed activity contracts (`src/schema/mockup-chat.ts`) delivering real-time working, thinking, tool-progress, waiting-for-approval, and elapsed-time updates over SSE `event: mockup` and `GET /api/mockups` / `GET /api/mockups/chat` across **Antigravity**, **Claude Code**, and **VS Code Copilot** (with child transcript rollup in `src/telemetry/adapters/antigravity.ts`, `toolSpecificData`/`uri` path extraction in `src/telemetry/adapters/copilot-vscode.ts`, and host-prefixed `ask_human` / `subagent_done` normalization).
  - Added the live working activity card in **Mockup Chat** (`web/src/components/MockupSessionChat.ts`, `web/src/views/Mockups.ts`, `web/src/api.ts`, `web/src/types.ts`) with accessible `aria-live` announcements, Cover-screen working indicator, `.msc-prompts-slot` positioning directly above the working card, and Galaxy Z Fold 7 three-tier responsive, `forced-colors`, and `prefers-reduced-motion` styling (`web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`).
  - Added `mockupId` and `autoConsumeQueued` schema/handler parity to VS Code's `agent_studio_ask_human` tool (`extension/package.json`, `extension/src/askHumanTool.ts`), backed by `tests/unit/extension-ask-human-mockup.test.ts`, `tests/unit/mockup-activity.test.ts`, and `tests/unit/web-mockup-chat.test.ts` (`docs/specs/mockup-chat-working-feedback.md`).
- **Stub-First Live Mockup Drafting & Incremental Preview (`S1-115`, `BUG-44`):**
  - Added instant idempotent stub creation (`POST /api/mockups/stub`, `open_studio({ view: "mockups", mockupId, createStub: true })`, and `<!-- agent-studio:stub -->` / `data-agent-studio-stub="true"` detection) with ancestor symlink containment, `is_stub` propagation on `GET /api/mockups` and `GET /api/mockups/chat`, and pre-seeded empty `mockupsDirs` watchers (`src/server/mockups.ts`, `src/server/http-server.ts`, `src/mcp/server.ts`).
  - Added Gallery `"Drafting"` badges, non-disruptive `"New draft started · Jump"` banners, and 400ms debounced incremental preview reloads paused during element pin placement while preserving `#mscComposerInput` focus and scroll position (`web/src/views/Mockups.ts`, `web/src/components/MockupSessionChat.ts`).
  - Updated `.agent-team/agents/ux-designer.md`, `.agent-team/skills/ux-review/SKILL.md`, `src/templates/prompts.ts`, `src/templates/skills.ts`, and compiled IDE outputs to document the Stub-First Live Drafting workflow.

### Fixed
- **Mockup Chat Scoping, Reconciliation & Stub State (`BUG-41`–`BUG-44`):**
  - Prevented `MockupActivityTracker.reconcileFromSnapshots` from overwriting `queued` or `updated` mockup states with stale `DONE`/`WAITING`/`BLOCKED` snapshots (`BUG-41`).
  - Cleared sticky `autoAttributed` flags on concrete host IDE bindings and enforced strict `embed=1` IDE/workspace scoping across REST endpoints, `PromptBridge.listPending()`, `serverActivePrompt`, and `MockupSessionChat` SSE updates (`BUG-42`, `BUG-43`).
  - Preserved newer `WORKING`/`THINKING` target status over older `DONE` sessions in `collectAvailableMockupTargets` and `mergeScopedTargets`, and included `mockup.is_stub` in `GET /api/mockups/chat` responses (`BUG-43`, `BUG-44`).

### Changed
- **SemVer Lockstep & Documentation:**
  - Bumped `0.26.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.26.x`).

## [0.25.0] - 2026-12-02

### Added
- **Addressable Mockup Session Chat & Live Iteration (`S1-111`, `S1-112`):**
  - Added persistent per-mockup chat thread storage (`CHAT.jsonl` with `.mockup-chat.lock` atomic file locking, 500-message / 2 MB compaction, `@agent` mention extraction, and bidirectional `FEEDBACK.md` sync + idempotent `mc_fb_*` legacy backfill) in `src/schema/mockup-chat.ts` and `src/server/mockup-chat.ts`, backed by `tests/unit/mockup-chat.test.ts` and `docs/specs/mockup-session-chat-api.md`.
  - Extended `ask_human`, `open_studio` (`view: "mockups"`, `mockupId`, `deepLinkPath`), `PromptBridge`, and telemetry schemas (`src/schema/telemetry.ts`, `src/telemetry/prompt-bridge.ts`, `src/mcp/server.ts`) with `mockupId` / slug binding, `autoConsumeQueued` immediate `queued_feedback` delivery, and `unreadFeedback` attachments.
  - Added `resolveMockupTarget` / `deriveMockupSlug` (`src/server/mockups.ts`), REST endpoints (`GET/POST /api/mockups/chat`, `POST /api/mockups/chat/read`, unified smart-delivery `POST /api/feedback`), `ide`-aware `collectAvailableMockupTargets`, and workspace/project-scoped SSE `event: mockup` live-reload broadcasts (`src/server/http-server.ts`).
  - Launched the **Mockup Session Chat** workspace (`web/src/components/MockupSessionChat.ts`, `web/src/utils/mockupInspector.ts`, `web/src/views/Mockups.ts`, `web/src/utils/panelResizer.ts`, `docs/specs/mockup-session-chat-ux.md`) featuring URL deep-linking (`?tab=mockups&mockup=<id>&session=<sid>` + Copy Link), `@agent/session` target selection, inline `ask_human` `QuestionCard`s, viewport presets (`390px` / `780px` / `100%`), same-origin iframe element pinning, auto-reload revision detection, and Galaxy Z Fold 7 three-tier responsive layouts (`<640px` segmented tabs, `640px–1020px` `1fr 1fr` hinge-aligned split, `>=1021px` 3-pane resizable studio).

### Changed
- **Mockups Workspace Scoping, Templates & SemVer Lockstep:**
  - Fixed `GET /api/mockups` workspace query forwarding and `scanMockupEntries` containment (`src/server/mockups.ts`, `src/server/http-server.ts`) and added `mockupId` deep-link support in `extension/src/scoping.ts` (`tests/unit/extension.test.ts`) while keeping `hideMockups: true` enforced in the SEP-1865 MCP App.
  - Updated `.agent-team/agents/ux-designer.md`, `.agent-team/skills/ux-review/SKILL.md`, `src/compiler/shared.ts`, `src/templates/prompts.ts`, `src/templates/skills.ts`, and compiled IDE outputs to support addressable `mockupId` review loops.
  - Bumped `0.25.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.25.x`), and added `docs/media/mockups-session-chat.png`.

### Security
- **Mockup Chat Containment & Origin Hardening (`S1-111`):**
  - Enforced `lstat` symlink checks on `FEEDBACK.md` and `theme.json`, `realpath` directory containment on `CHAT.jsonl` / `FEEDBACK.md`, `checkPromptOrigin` on `OPTIONS` preflight for `/api/mockups/chat*`, and workspace-scoped SSE `event: mockup` frame filtering (`src/server/mockups.ts`, `src/server/http-server.ts`).

## [0.24.0] - 2026-12-02

### Added
- **Shared Worker Context Pool & KV-Aligned Context Packs (`S1-106`, `S1-107`, `S1-108`, `S1-109`):**
  - Added workspace-local shared memory schema, secret rejection guards, key normalization, and token/savings estimators (`src/schema/context-pool.ts`, `docs/specs/shared-context-pool.md`) plus atomic file-locked storage (`pipeline/context-pool.json`), mtime+size+SHA-256 freshness evaluation, deterministic KV-aligned `buildContextPack` rendering, and pool operations (`src/context-pool/`).
  - Added the `context_pool` stdio MCP tool (`stats`, `list`, `get`, `put`, `pack`, `invalidate`, `prune`) and MCP App bridges (`app_get_context_pool`, `app_pack_context_pool`, `app_invalidate_context_pool`) in `src/mcp/server.ts`, the `agent-studio context-pool` CLI (`src/cli/commands/context-pool.ts`, `src/cli/index.ts`), and `/api/context-pool`, `/api/context-pool/pack`, and `/api/context-pool/invalidate` REST endpoints (`src/server/http-server.ts`).
  - Extended `PreToolUse` guardrails (`src/cli/commands/hook-emit.ts`) to block direct edits to `pipeline/context-pool.json`, scaffolded `pipeline/context-pool.json` in `init` `.gitignore` rules (`src/cli/commands/init.ts`), and updated multi-IDE compiler permissions, KV-aligned prefix-shaping rules, templates, Antigravity plugin rules, and `.agent-team/` outputs (`src/compiler/`, `src/templates/`, `antigravity-plugin/scripts/build-plugin.mjs`, `.agent-team/`), backed by `tests/unit/context-pool.test.ts` and `tests/unit/compiler-context-pool.test.ts`.
  - Added the **Shared Worker Context Pool** KPI strip, live pool inspector, KV-aligned pack preview drawer, freshness filtering, and invalidation controls (`web/src/components/ContextPoolPanel.ts`, `docs/specs/shared-context-pool-ux.md`) inside Web Studio's **Usage** tab (`web/src/views/Usage.ts`) with strict `embed=1` and MCP App scoping.

### Changed
- **Documentation & SemVer Lockstep:**
  - Bumped `0.24.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.24.x`).
  - Refreshed `README.md` and `docs/media/smart-zone-usage.png` to document and showcase the Shared Worker Context Pool.

## [0.23.1] - 2026-12-02

### Changed
- **Token-Efficiency Playbook & SemVer Lockstep:**
  - Refined Section 6 of the canonical `token-efficiency` skill (`src/templates/skills.ts` and compiled `token-efficiency/SKILL.md` outputs) with guidance on reactive/blocking waits, batching and silencing `ask_human` `promptId` checkpoints, and avoiding heavy-context prompt-cache cliffs.
  - Bumped `0.23.1` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `README.md`.

### Fixed
- **Completed Subagents Stuck as `BLOCKED` (`BUG-40`):**
  - Reset `hasBlocker = false` on non-error terminal transitions (`subagent_done`, `msgClass === "complete"`, and `assistant_turn_end`) in `buildSessionSnapshot` (`src/telemetry/normalizer.ts`) while preserving `hasBlocker = true` when `ev.isError`, `ev.status === "error"`, or `ev.payload?.isError === true`, preventing completed subagents from remaining stuck as `BLOCKED` in `ACTIVE / WORKING`.
  - Updated `classifyMessage` (`src/telemetry/types.ts`) to strip negated and zero-count phrases (`no blockers`, `0 failed`, `0 errors`, `blocker-free`, etc.) before matching hard blocker patterns, added regression tests in `tests/unit/telemetry.test.ts`, and documented the invariant in `.agent-team/skills/architecture-review/SKILL.md` and compiled IDE outputs.

## [0.23.0] - 2026-12-01

### Added
- **Agile Board UX/UI Polish (`S1-102`):**
  - Added search/filtering toolbar with Reset & `aria-live` match counter, Sprint `<select>` & clickable QA Gate pill, story-point velocity bar, interactive KPI strip with `@container kpis` responsive grids, conditional `Blocked` column, Done-column compaction (>8 items), keyboard focus preservation + `Esc` inspector dismissal, Prev/Next & clickable dependency links, collapsible `<details>` handoff brief, and sticky desktop side rail (`web/src/views/AgileBoard.ts`, `docs/mockups/agile-board-ux/mockup.html`).
  - Refined WCAG AA light-mode & `forced-colors` contrast, `44px` `pointer: coarse` tap targets, and Galaxy Z Fold 7 three-tier ergonomics (`1fr 1fr` hinge-aligned `horizontal-viewport-segments: 2` + Focus Lane / All Cols + Cover `<640px` sub-tabs and native `<dialog closedby="any">` bottom sheet in `web/src/styles/base.css`, `web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`).
- **Studio Lore (`S1-103`):**
  - Added a classic controller-era secret somewhere in Web Studio (text inputs and modifier chords safely ignored; `prefers-reduced-motion` respected; zero QA gates bypassed), backed by unit tests (`tests/unit/konami.test.ts`).

### Changed
- **Documentation & SemVer Lockstep:**
  - Added a cheeky non-spoilery nod in `README.md` and bumped `0.23.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.23.x`).

## [0.22.0] - 2026-12-01

### Added
- **Top-Level Usage Insights Tab & Session Retrospective Engine (`S1-97`, `S1-98`, `S1-99`):**
  - Added the backend Usage Insights & Session Retrospective engine (`src/telemetry/insights.ts`, `src/schema/telemetry.ts`, `src/telemetry/index.ts`) computing cache savings & missed-cache potential, UTC hourly/daily `24h` / `7d` / `30d` / `all` trend buckets, role & model-tier benchmarks against `.agent-team/` & `DEFAULT_MODEL_INDEX`, tool churn & 2-strike rule-violation tracking, context & delegation health summaries, 9 deterministic efficiency anomaly rules, peer-baseline session retrospective packets, and path-contained `docs/retrospectives/*.md` discovery (`assertContainedPath`).
  - Exposed `GET /api/usage/insights`, `GET /api/usage/retrospective`, and `GET /api/retrospectives` (`src/server/http-server.ts`), plus MCP `telemetry` (`op: "insights" | "retrospective"`), `app_get_usage_insights`, and `open_studio` `view: "usage"` (`src/mcp/server.ts`).
  - Launched the top-level **Usage** tab (`web/src/views/Usage.ts`, `docs/specs/usage-insights-and-retrospective.md`, `docs/mockups/usage-insights-dashboard/mockup.html`) defaulting to `7d` + Credits with Scope Toolbar, KPI Strip, Actionable Insights, Trends & Composition, Role Leaderboard & Tool Churn, Context & Delegation Health, standalone IDE Comparison, Recent Sessions + Retrospective History, native `<dialog>` Retrospective Drawer, 7-tab cover navigation, Galaxy Z Fold 7 three-tier responsive ergonomics, and strict `embed=1` / MCP App scoping (`extension/src/scoping.ts`, `extension/src/extension.ts`, `web/src/mcp-app-entry.ts`), while trimming `UsageDashboard.ts` & `ActivityFeed.ts` in Live Studio to strictly session-only telemetry with deep links to the Usage tab.
  - Authored and packaged the canonical `session-retrospective` skill (`.agent-team/skills/session-retrospective/SKILL.md`, `src/templates/skills.ts`, `src/templates/manifest.ts`, `src/compiler/copilot-vscode.ts` `retro.prompt.md`, and compiled IDE adapters) with automated unit coverage in `tests/unit/usage-insights.test.ts`, `tests/unit/usage-boundary.test.ts`, and `tests/unit/templates-retrospective.test.ts`.
- **Friendly Unconfigured-Workspace Guard & Onboarding (`S1-100`):**
  - Added unified workspace setup inspection (`inspectWorkspaceSetup`, `WorkspaceNotConfiguredError` in `src/board/workspace-status.ts`, `src/board/registry.ts`, `src/cli/commands/guard.ts`, `docs/specs/workspace-guard-and-uninstall.md`) replacing silent default-project fallbacks and cryptic `ENOENT` crashes across CLI commands, stdio MCP (`src/mcp/server.ts`), HTTP endpoints (`src/server/http-server.ts`), Web Studio (`web/src/components/WorkspaceOnboardingCard.ts`, `web/src/views/LiveStudio.ts`, `web/src/views/AgileBoard.ts`, `web/src/views/Team.ts`, `web/src/views/Doctor.ts`), and the VS Code / Antigravity extension (`extension/src/statusBar.ts`, `extension/src/webviewProvider.ts`, `extension/src/extension.ts`, `extension/src/serverManager.ts`), backed by `tests/unit/workspace-status-and-guard.test.ts`.
- **Safe Uninstall Pathway with Pre-Existing AI Artifact Preservation (`S1-101`):**
  - Added install-time provenance manifests (`.agent-team/.install-manifest.json` and `~/.agent-studio/.global-install-manifest.json` in `src/schema/install-manifest.ts`, `src/compiler/provenance.ts`, `src/compiler/index.ts`, `src/compiler/global-install.ts`, `antigravity-plugin/scripts/build-plugin.mjs`) and `.install-backups/` snapshots for `--force` overwrites.
  - Implemented `planUninstall` & `executeUninstall` (`src/compiler/uninstall.ts`) with two-phase `planHash` confirmation, pre-manifest fallback classification, surgical unmerging of `CLAUDE.md`, `.mcp.json`, `.claude/settings.json`, `.github/copilot-instructions.md`, and `.github/hooks/agent-studio.json`, and itemized pre-execution review (`--dry-run`, `--yes`, `--keep-board`, `--delete-board`, `--global`, `--scope`) across `agent-studio uninstall` (`src/cli/commands/uninstall.ts`), HTTP APIs, Web Studio (`web/src/components/UninstallDialog.ts`), and the IDE extension (`extension/src/uninstallPreview.ts`, `extension/package.json`), backed by `tests/unit/uninstall-pathway.test.ts`.

### Changed
- **Documentation & SemVer Lockstep:**
  - Updated `README.md` with third-party skill attributions (`skills-lock.json`, `retro`, `writing-for-agents`, `learn`, `grill-me`) and bumped `0.22.0` across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, lockfiles, `README.md`, and `SECURITY.md` (`0.22.x`).

### Removed
- **Legacy Python Fallback (`agent_visualizer.py` & `tests/smoke_test.py`):**
  - Removed the deprecated Python visualizer (`agent_visualizer.py`) and smoke suite (`tests/smoke_test.py`), along with Python setup/smoke steps in `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `CONTRIBUTING.md`, `README.md`, `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/USAGE.md`, `docs/TELEMETRY_SPEC.md`, and `docs/DIRECT_HUMAN_ANSWERING_SPEC.md`.

## [0.21.1] - 2026-11-29

### Changed
- **Core Team Prompts, Compiler Rules & Standalone Plugin Token-Efficiency Optimization:**
  - Tightened shared rules (`renderSharedTeamRules` in `src/compiler/shared.ts`), standalone Antigravity plugin rules (`TOKEN_EFFICIENCY_RULES` in `antigravity-plugin/scripts/build-plugin.mjs`), stock role prompts (`backend-engineer`, `frontend-engineer`, `code-reviewer`, `qa-validator` in `src/templates/prompts.ts`), and core skills (`token-efficiency`, `code-review`, `qa-validation` in `src/templates/skills.ts`) to mandate quiet/concise flags, combined tail pipes (`2>&1 | Select-Object -Last 60` / `tail -n 60`), targeted single-file test runs during iteration, and `git diff --stat` before detailed diffs.
  - Added the always-on **Zero redundant calls & error-churn breaker** rule and Section 6 in `token-efficiency` enforcing session tool-result reuse, no polling loops on `board`/`FEEDBACK.md`/subagents, and a 2-strike root-cause pause before retrying failed calls or commands.
  - Updated `renderSharedTeamRules`, `orchestrator`, `architect`, `model-routing`, and `token-efficiency` (plus compiled `.agent-team/`, `.agents/`, `.claude/`, `.github/`, and `CLAUDE.md` outputs and tests in `tests/unit/compiler.test.ts` and `tests/unit/antigravity-plugin.test.ts`) so routine QA checkpoints (`qa-validator`), board/MCP workflows, shell runs, and read/search exploration route to `balanced`/`fast` compiled roster agents instead of inheriting a Coordinator's `reasoning` model.
- **SemVer Lockstep:**
  - Bumped version to `0.21.1` across `package.json`, `web/package.json`, `extension/package.json`, `src/mcp/server.ts`, `extension/src/mcpProvider.ts`, `web/src/mcp-app-entry.ts`, lockfiles, and `README.md`.

## [0.21.0] - 2026-11-28

### Added
- **Live Execution Step Checklist Across Messages & Visual Topology (`S1-93`):**
  - Integrated live execution step checklists into the Messages stream (`web/src/components/ActivityFeed.ts`, `web/src/components/ExecutionStepsCard.ts`, `web/src/state/executionSteps.ts`, `web/src/views/LiveStudio.ts`) with a collapsible Live Dock below filters, multi-agent switcher pills, auto-collapsed inline diff milestones (surfaced even when raw tool steps are hidden), Working Draft live step badges, and one-click jump-to-turn navigation.
  - Integrated live step progress into Visual Topology (`web/src/components/TopologySvg.ts`) with Grouped `.topo-step-pill` strips, Radial Mesh segmented outer progress arcs and `.mesh-step-chip` badges, hinge-safe `[popover="auto"]` step popovers and Cover `<dialog>` bottom sheets, Timeline Scrubber replay, and dark/light/forced-colors/reduced-motion plus Galaxy Z Fold 7 three-tier responsive ergonomics (`web/src/styles/studio.css`, `web/src/styles/mcp-app-theme.css`, `web/src/styles/responsive.css`, `web/src/styles/tokens.css`).
  - Added Antigravity `update_steps` / `update_focus`, VS Code Copilot `manage_todo_list`, and Claude Code `TaskCreate` / `TaskUpdate` `payload.preview` telemetry normalization (`src/telemetry/adapters/antigravity.ts`, `src/telemetry/adapters/copilot-vscode.ts`, `src/telemetry/types.ts`), backed by `docs/mockups/live-execution-checklist/mockup.html`, `tests/unit/execution-steps-telemetry.test.ts`, and `tests/unit/web-execution-steps.test.ts`.
- **`ask_human` 150s Chunked Wait & `promptId` Re-Attach (`S1-92`):**
  - Added 150-second chunked wait checkpoints returning `status: "pending"` with a `promptId` (`src/mcp/server.ts`, `tests/unit/mcp-stdio.test.ts`), enabling `ask_human` to span full 10-minute human review loops without exceeding 3-minute MCP transport caps.
- **Mockups Gallery & 10-Minute Designer Feedback Wait Workflow:**
  - Added workspace Rule #8 in `AGENTS.md` and updated `ux-designer`, `ux-review`, and core templates/compiler shared rules (`src/templates/manifest.ts`, `src/templates/prompts.ts`, `src/templates/skills.ts`, `src/compiler/shared.ts`, `.agent-team/`, `.agents/`, `.claude/`, `.github/`, `CLAUDE.md`) so UI mockups publish to `docs/mockups/<slug>/mockup.html` and wait via chunked `ask_human` (`timeoutSeconds: 600` + `promptId` re-attach).

### Changed
- **Release & Policy Lockstep:**
  - Updated `SECURITY.md` supported versions table to include `0.21.x` and synced `0.21.0` version references across `package.json`, `web/package.json`, `extension/package.json`, `extension/src/mcpProvider.ts`, `src/mcp/server.ts`, `web/src/mcp-app-entry.ts`, and `README.md`.

### Fixed
- **Prompt Expiry Clamping, HTTP Shutdown & Stale Spinner Guards (`S1-92`, `S1-93`):**
  - Clamped `PromptBridge.waitForResolution` (`src/telemetry/prompt-bridge.ts`) to prompt expiration boundaries and added `server.closeIdleConnections?.()` in `src/server/http-server.ts` so idle keep-alive sockets close cleanly on shutdown.
  - Froze active step spinners on stale or ended runs in Visual Topology and Execution Steps views so completed or disconnected agents no longer animate indefinitely.

## [0.20.0] - 2026-11-28

### Added
- **VS Code Pending-Approval Detection, Native Chat Jump Links & Toast Notifications (`S1-89`):**
  - Broadened `CopilotVSCodeAdapter` (`src/telemetry/adapters/copilot-vscode.ts`) and `buildSessionSnapshot` (`src/telemetry/normalizer.ts`, `src/schema/telemetry.ts`) to detect unconfirmed VS Code `chatSessions` tool invocations (`isConfirmed: false`, object pending states, and `confirmationMessages` / `presentation: "confirmation"`), explicit `permission.requested` / `tool.confirmation_requested` events, and stalled Copilot CLI `events.jsonl` tool calls likely paused at VS Code's native `Allow Once / Skip` gate (`likelyApproval: true`, without falsely flagging already-confirmed running tools).
  - Added the `agentStudio:focusNativeChat` webview bridge and `agentStudio.focusNativeChat` command (`extension/src/webviewProvider.ts`, `extension/src/extension.ts`, `extension/package.json`) invoking `workbench.action.chat.open` (with fallback to `workbench.panel.chat.view.copilot.focus`).
  - Added deduplicated VS Code warning toast notifications in `StatusBarManager` (`extension/src/statusBar.ts`) with **`Open Native Chat`** and **`Open Studio`** action buttons, configurable via `agentStudio.notifyOnPendingApproval` (default `true`).
  - Added one-click **`Jump to Native Chat`** buttons to pending approval banners (`web/src/components/ActivityFeed.ts`) and inline native blocking approval cards (`web/src/components/QuestionCard.ts`), plus accessible `role="status"` live announcements, touch-friendly `42px` coarse-pointer targets (`web/src/styles/studio.css`), and browser tab title alerts (`(!) Approval Needed — Agent Studio`) in `web/src/app.ts`.

### Changed
- **README AI-Assisted Development Disclosure:**
  - Added an AI-assisted development disclosure section to `README.md`.

## [0.19.1] - 2026-11-28

### Added
- **Visual Walkthrough & Media Showcase (`S1-87`):**
  - Added high-resolution screenshots and an animated walkthrough GIF under `docs/media/` (`live-studio-demo.gif`, `live-studio.png`, `agile-board.png`, `smart-zone-usage.png`, `team-model-routing.png`, `foldable-unfolded.png`, `foldable-cover.png`) embedded in `README.md`.
- **`install:all` Convenience Script (`S1-87`):**
  - Added `"install:all"` to root `package.json` (`npm install && npm --prefix web install && npm --prefix extension install`) so fresh clones install all workspace subpackages in a single command.

### Changed
- **Documentation & CLI Reference Sync (`S1-87`):**
  - Synced `README.md` Core Invariants (`code-reviewer` role) and CLI reference tables (`agent-studio mcp` with `open_studio` / `ask_human`, `hook-emit` lifecycle events, `board` `handoff` / `split` subcommands, `models` `set-questions`, and external-repo `npx` resolution note).

### Fixed
- **Fresh-Clone Local Build Instructions (`S1-87`):**
  - Updated `README.md` Install & Build from Source and Local Verification sections to include `web/` and `extension/` dependency installation via `npm run install:all` prior to `npm run check` and `npm run build:all`.

## [0.19.0] - 2026-11-28

### Added
- **Token & Credit Breakdown Usage Dashboard (`S1-78`):**
  - Upgraded the Usage tab (`web/src/components/UsageDashboard.ts`, `web/src/state/snapshot.ts`, `web/src/state/usageReport.ts`, `web/src/api.ts`, `web/src/types.ts`) with granular 5-segment token composition (uncached input, cache read, cache write, non-reasoning output, reasoning), 8 work-category attributions, model & tier (`fast` / `balanced` / `reasoning`) breakdown views, normalized compute credits (`1 cr = $0.01 USD`), and Copilot premium request tracking.
  - Added deterministic Efficiency Insights callouts with clickable `affectedAgentIds` focus chips, `[Session | 24h | 7d | All]` window aggregation via `GET /api/telemetry/breakdown` (respecting `embed=1` host-IDE and workspace scoping, with MCP App session-only guard and out-of-order request cancellation), and narrow-viewport auto-collapse plus Galaxy Z Fold 7 responsive & high-contrast styling (`web/src/styles/base.css`, `web/src/styles/mcp-app-theme.css`).
  - Extended Session Completion Report & Markdown export with Credits, Top Category, Tier Split, and Top Insight, backed by design mockup `docs/mockups/s1-78-usage-panel.html` and unit tests in `tests/unit/usage-report.test.ts` and `tests/unit/web-usage-dashboard.test.ts`.
- **Structured `ask_human` Formatting & Interactive Specialist Design Rules:**
  - Added the `Format ask_human for Human Consumption` rule to compiled shared team rules (`src/compiler/shared.ts`, `tests/unit/compiler.test.ts`) requiring short `title` / `summary`, structured `questions[]` (`single_select`, `multi_select`, `text`), and `allowCustomInput: true`.
  - Enabled `ask_user` / `ask_human` interactive design sessions for `ux-designer` and direct specialist-human iteration guidance in `.agent-team/` and compiled IDE adapters.

## [0.18.0] - 2026-11-28

### Added
- **Live Working-Draft Cards in Messages View (`S1-85`):**
  - Added live working-draft cards for active `THINKING` / `WORKING` agents in the Messages stream (`ActivityFeed.ts`, `topologyGrouping.ts`), with smooth morphing into final responses, silent-finish fade-out, and a scrolled-up unread pill.
  - Added unit coverage in `tests/unit/web-working-drafts.test.ts` and design mockup `docs/mockups/messages-working-draft-cards.html`.
- **Live Execution Steps Checklist Widget (`S1-86`):**
  - Added a live Execution Steps checklist widget (`web/src/components/ExecutionStepsCard.ts`, `web/src/state/executionSteps.ts`) surfaced in both the Activity stream and Payload Inspector / Behind-This-Response drawer, backed by `tests/unit/execution-steps.test.ts`.
- **Cross-IDE `grill-me` Skill Packaging (`S1-83`):**
  - Packaged the `grill-me` skill across `.agent-team/skills/grill-me/`, compiled IDE targets (`.agents/plugins/agent-studio-team/`, `.claude/`, `.github/`), global Antigravity plugin installer (`src/compiler/global-install.ts`, `antigravity-plugin/scripts/build-plugin.mjs`), and canonical templates (`src/templates/manifest.ts`, `src/templates/skills.ts`), routing all interview questions through Agent Studio's `ask_human` override.

### Fixed
- **Antigravity Project Switching & Session Discovery (`BUG-34`):**
  - Fixed Antigravity project switching in the MCP App (`src/mcp/server.ts`, `web/src/api.ts`, `web/src/app.ts`) and hardened `AntigravityAdapter` session discovery and workspace path matching (`src/telemetry/adapters/antigravity.ts`, `src/telemetry/adapters/project-match.ts`), backed by expanded tests in `tests/unit/mcp-stdio.test.ts` and `tests/unit/chat-and-prompts.test.ts`.
- **Stale `WAITING` Session Decay & Abandoned Pending Prompts:**
  - Automatically decay stale `WAITING` sessions and clear abandoned pending `ask_human` prompts (`src/telemetry/index.ts`, `src/telemetry/normalizer.ts`, `tests/unit/telemetry.test.ts`).

## [0.17.0] - 2026-11-27

### Added
- **Usage Tab Context Window & Smart Zone UX (`S1-82`):**
  - Added paired nominal vs. usable context window resolution (`getAgentContextStats` in `web/src/state/snapshot.ts`) with a hatched reserved-capacity cap indicator (`.ctx-reserved-cap`) so displayed ratios align with VS Code native chat (e.g., `/ 1M`) while Smart Zone thresholds track usable capacity.
  - Distinguished **Main Context** (root agent) vs. **Peak Subagent** in the Usage KPI strip without truncation in narrow sidebars.
  - Upgraded the Context Smart Zone bar with keyboard- and touch-accessible `<button>` markers (`>= 40px` coarse tap targets), distinct Main Session marker styling, vertical overlap staggering, and clickable summary pills.
- **Usage Tab Highlighting, Filtering & Session Completion Report (`S1-84`):**
  - Added non-destructive Usage tab click-to-highlight (`onHighlightAgent` in `UsageDashboard.ts` / `ActivityFeed.ts`, `allowInspectorInUsage` in `LiveStudio.ts`) so clicking Smart Zone markers, agent cards, or completion report chips highlights the agent across Topology and Feed without opening the Payload Inspector drawer (while keeping Payload Inspector openable from Feed/Topology clicks).
  - Added a responsive sorting & filtering toolbar (`filterAndSortUsageAgents` in `web/src/state/usageReport.ts`) with IME-safe search, sort modes (`Context %`, `Total tokens`, `Fresh tokens`, `Cost`, `Name`), status/Smart Zone filter chips, model dropdown, Clear Filters action, and `44px` touch / `forced-colors` accessibility.
  - Added a collapsible **Session Completion Report** (`isSessionCompletedForReport`, `buildSessionCompletionReport`, `formatSessionCompletionMarkdown`) with duration, turns/tools, cost & usage source breakdown (`Exact`/`Mixed`/`~Est.`), Main vs. Peak Context, Smart Zone summary, clickable Top Contributors, and one-click **Copy Markdown** export, backed by `tests/unit/usage-report.test.ts`.

### Changed
- **Per-Agent Usage Cards & Responsive Accessibility (`S1-82`):**
  - Pinned the Main Session card first, removed the redundant cache pill, enabled a 2-column desktop `@container` card grid, and enforced Galaxy Z Fold 7 three-tier responsive and `forced-colors` high-contrast support.

### Fixed
- **VS Code Context Usage Telemetry Accuracy (`S1-82`):**
  - Fixed `CopilotVSCodeAdapter` multi-round `lastTurnContext` selection when final rounds omit context counts and refined partial `events.jsonl` `cumulativeFallback` gating (`!hasIncrementalInput` with `Math.max` preservation for output and reasoning tokens).
  - Fixed non-monotonic `contextTokens` updates across `PushBus` (`syncSnapshotAgentContext`, `contextUpdatedAtMs`), `TelemetryAggregator` (`getCachedAgentUsage`), and `web/src/state/snapshot.ts` (`buildSnapshot`), backed by unit tests in `tests/unit/telemetry.test.ts` and `tests/unit/usage-snapshot.test.ts`.

## [0.16.0] - 2026-11-26

### Added
- **Canonical `ask_human` Templates & Orchestrator `humanQuestions` Toggle (`S1-81`):**
  - Added `workflow.humanQuestions: "studio-mcp" | "native-ide"` (defaulting to `"studio-mcp"`) across `WorkflowConfigSchema`, `.agent-team/team.yaml`, and blueprint templates (`src/templates/`), branching compiled shared team rules and orchestrator prompts across Antigravity, Claude Code, and VS Code Copilot.
  - Added a **Human Questions** pill toggle (`Studio Direct (ask_human)` vs `Native IDE`) in the Web Studio Team view, `PATCH /api/team/routing`, and `agent-studio models set-questions <studio-mcp|native-ide> [--sync]`, plus `hook-emit` `preToolUse` bypass when set to `native-ide`.
- **Messages Stream Redesign & Behind-This-Response Drawer (`S1-76`):**
  - Added paired human question reply bubbles (`You Answered Question`), multi-line inline Markdown previews with `Show more / Show less`, and the `Behind this response` side-sheet drawer (`BehindResponseDrawer`) showing chronological thoughts and tool steps with Galaxy Z Fold 7 cover and unfolded hinge layouts.
- **Horizontally Resizable Main Panels (`S1-79`):**
  - Added accessible pointer and keyboard (`role="separator"`, Arrow keys, Home/End, double-click reset) horizontal split resizing (`web/src/utils/panelResizer.ts`) with `localStorage` persistence across Live Studio, Agile Board, Mockups, and CommReader while preserving Galaxy Z Fold 7 cover and unfolded layouts.

### Changed
- **Drop Redundant Chat Feature & Hide Payload Inspector on Messages (`S1-80`):**
  - Removed the redundant Agent Chat drawer/pane (`AgentChatDrawer`, `AgentChatPane`, `/api/chat`, `/api/sessions/:id/chat`, `app_get_chat`, `openChat`) across Web Studio, IDE extension, and MCP server while preserving all `Messages` and `ask_human` Q&A flows.
  - Hidden the Payload Inspector pane on the `Messages` screen across desktop, unfolded foldable, and cover viewports so the conversation stream has full width.
- **Antigravity `ask_human` Guardrail & Native Card Copy (`BUG-32`):**
  - Hardened shared team rules and orchestrator/team-setup prompts to strictly mandate `call_mcp_tool ask_human` (with subagent `EnableMCPTools: true` or coordinator relay) rather than falling back to native `ask_question`, and updated native `QuestionCard` button copy to `Copy & Focus IDE to Answer`.

### Fixed
- **Unmatched `/api/*` 404 JSON Guard (`BUG-33`):**
  - Returned HTTP `404` JSON for unmatched `GET /api/*` routes (including removed `/api/chat` and `/api/sessions/:id/chat`) before the SPA HTML fallback (`serveStaticWeb`).

## [0.15.0] - 2026-11-26

> Released with the QA gate overridden at the user's request (QA rerun skipped).

### Added
- **Direct In-Messages-UI Human Answering (`S1-77`):**
  - Added the Studio-owned `ask_human` MCP tool and the VS Code `agent_studio_ask_human` Language Model tool, so agents can ask questions that the user answers directly in Agent Studio.
  - Added **Send Answer** and a two-step **Cancel** in the Messages tab and Chat Drawer.
  - Added the `PromptBridge` with HTTP routes `/api/prompts*` and `/api/health`, a docked prompt tray with multi-prompt tabs, and MCP App `app_answer_prompt` / `app_cancel_prompt`.
  - Added a fail-open `preToolUse` redirect of `vscode_askQuestions` to `ask_human` when Studio is open on that workspace (opt out with `AGENT_STUDIO_DISABLE_ASK_REDIRECT=1`).
  - Added a shared team rule preferring `ask_human`.

### Changed
- Antigravity `notify_user(BlockedOnUser)` is no longer treated as `blockingToolCall`.
- `ask_human` runs off the serial MCP queue with progress keepalives and cancellation.
- `team-setup` on Antigravity now inherits MCP.
- A server bound to `0.0.0.0` rejects non-loopback `Host` headers on `/api/prompts*`.

### Fixed
- Removed the duplicate passive Copilot "Copy & Focus IDE" card for `ask_human`.
- Fixed light-theme `.btn-secondary:hover` contrast.
- Fixed the prompt tray clipping on short screens.
- Cards now lock after a remote answer, cancel, or expiry.
- Prompts are no longer hidden when a session has no agents.

### Security
- Added a Host/Origin guard on `/api/prompts*` against DNS rebinding, with no wildcard CORS.
- Added strict `vscode-webview://` origin validation.
- Prompt IDs reject raw `..` and encoded traversal.
- Active and terminal prompt counts are bounded.

## [0.14.0] - 2026-11-26

### Added
- **VS Code Copilot Harness Conformance (`S1-68`, `S1-69`, `S1-70`):**
  - Added `workflow.copilotHarness: "copilot" | "legacy-local"` support, portable tool aliases (`read`, `search`, `edit`, `execute`, `agent`), and `user-invocable` / `disable-model-invocation` frontmatter across compiled `.github/agents/*.agent.md` files.
  - Coalesced root `.mcp.json` across `claude-code` and `copilot-vscode` (`type: "stdio"` + `tools: ["*"]`), expanded `.github/hooks/agent-studio.json` to all 10 canonical camelCase `json-merge` hooks, and added `$COPILOT_HOME` global install, agent/skill definition discovery, and workspace-scoped `$COPILOT_HOME/session-state/*/events.jsonl` passive telemetry discovery.
- **Durable Customization-Preserving `agent-studio upgrade` (`S1-71`, `S1-72`):**
  - Added `agent-studio upgrade` (`--dry-run`, `--diff`, `--write-incoming`, `--force`, `--global`) backed by deterministic git-committed `.agent-team/.upgrade-state.json` (`src/schema/upgrade-state.ts`, `src/cli/commands/upgrade.ts`).
  - Added structured `migrationWarnings` to `agent-studio doctor` and the Web Studio Doctor card with `embed=1` IDE scoping and Galaxy Z Fold 7 three-tier responsive layout.

### Changed
- **Safe `agent-studio sync` & Legacy Cleanup:**
  - Updated `agent-studio sync [--force]` to preserve user-modified or unmarked generated Markdown files and perform surgical legacy cleanup (removing `.vscode/mcp.json` `servers["agent-studio"]` and SHA-256-verified `.github/prompts/learn.prompt.md` / `<VSCodeUserDir>/prompts/*`).
- **Runtime Copilot Model IDs & Hook Output Formats:**
  - Updated `DEFAULT_MODEL_INDEX`, `extension/src/modelSync.ts`, and Web Studio to runtime Copilot model IDs (`claude-sonnet-4.6`, `claude-opus-4.6`, `gpt-5.4`, etc.) with deterministic compile-time `LEGACY_COPILOT_MODEL_ALIASES` normalization that preserves custom/BYOK IDs.
  - Set `disable-model-invocation: true` on `skills/learn/SKILL.md` and updated `hook-emit` to emit top-level JSON (`permissionDecision`, `additionalContext`) for camelCase Copilot events while preserving `hookSpecificOutput` for `claude-code` and legacy PascalCase Copilot.

### Fixed
- **Subagent Correlation, Doctor Deduplication & Upgrade Locking (`S1-73`, `BUG-28`, `BUG-29`, `BUG-30`):**
  - Fixed label-only `subagentStart` + UUID `subagentStop` correlation and out-of-order label backfill with bounded LRU correlation maps in `PushBus` and `src/telemetry/normalizer.ts`.
  - Coalesced `doctor` `fileCount` reporting, deduplicated `migrationWarnings`, added atomic `upgrade` locking, eliminated first-run `model-index.json` churn, and fixed a stale-lockfile unlink TOCTOU race in `src/models/store.ts`.
  - Fixed comma-separated `warning.ide` filtering in `web/src/views/Doctor.ts` for strict `embed=1` IDE isolation.

### Security
- **Path Containment, Fail-Closed `preToolUse` & Telemetry Symlink Guards:**
  - Enforced path traversal and symlink containment (`SafeSlugSchema`, `SafeRelativePosixPathSchema`, `UpgradeStateKeySchema`, `assertContainedPath`) across `team.yaml`, `.upgrade-state.json`, `upgrade.ts`, and `src/compiler/{shared,index}.ts`.
  - Hardened `hook-emit` `preToolUse` (`create`, `str_replace`, `str_replace_editor` with `command === "view"` awareness, `apply_patch`, `multiedit`, `TargetFile`, >256KB & malformed JSON fail-closed, `execute`/`shell`/`terminal` board-write detection, and `"Team Orchestrator"` roster name matching) plus symlink/realpath containment and a 64KB `workspace.yaml` cap in `CopilotVSCodeAdapter.discoverSessions()`.

## [0.13.0] - 2026-11-26

### Added
- **Agent Chat Slide-Out Drawer & Waiting-for-Human-Choice Flow (`S1-66`):**
  - Added on-demand full chat extraction (`GET /api/chat`, `GET /api/sessions/:id/chat`, and MCP `app_get_chat`) across Antigravity (`ask_question` / `notify_user`), Claude Code (`AskUserQuestion`), and VS Code / Copilot (`questionCarousel` / `vscode_askQuestions` / elicitation) with `PendingHumanPrompt` correlation and answered/canceled suppression.
  - Added `AgentChatDrawer` (`<dialog>` slide-out with Galaxy Z Fold 7 three-tier & hinge-aware styling) and interactive `QuestionCard` answer flow (extension `postMessage` reply bridge, MCP App `sendMessage`, and clipboard fallback) alongside waiting-for-response indicators across `TopologySvg`, `ContextBar`, `ActivityFeed`, and Extension Status Bar / Sidebar.
- **DevOps Item-Driven Context-Threshold Handoff & Task Splitting (`S1-65`):**
  - Added `ContextHandoffSchema` plus `board op=handoff` and `board op=split` operations (`src/board/engine.ts`, `src/schema/board.ts`, `src/mcp/server.ts`) with cycle/duplicate dependency guards, 3-channel context advisories (`55%` Handoff / `PreCompact` via hooks, telemetry, and MCP board guidance), updated core team rules/prompts across all compiled IDE adapters, and `AgileBoard` / `UsageDashboard` handoff UI.

### Changed
- **Evidence-Based Model Routing & Orchestrator Prompt (`S1-67`):**
  - Upgraded `model-routing` skill (`src/templates/skills.ts`, `.agent-team/skills/model-routing/SKILL.md`) and `orchestrator` prompt (`src/templates/prompts.ts`, `.agent-team/agents/orchestrator.md`) with 10 ordered routing rules, the `expected_cost` formula (`initial_cost + retry_probability * retry_cost + review_cost`), 11 rerouting triggers, structured JSON decision contract, anti-over-delegation guardrails, and `ContextHandoffSchema` alignment (`decisions`, `assumptions`, `unresolved_issues`).

### Fixed
- **Accurate Model Context Windows in VS Code Telemetry (`BUG-26`):**
  - Implemented 4-tier `contextWindow` resolution across backend telemetry, `model-index.json`, extension live `vscode.lm` catalog sync, and Web Studio Smart Zone calculations, adding `1M` context window parity for MAI (`mai-*`) and GPT-4.1/5.4 models plus Copilot Auto version and subagent propagation.
- **Model Selection Ranking & Legacy Default Removal (`BUG-27`):**
  - Enforced `Accuracy -> Cost -> Speed` ranking across built-in model catalogs, role tier assignments (`orchestrator` / `qa-validator` set to `balanced`), live model sync, and cross-IDE `deferToHostOrchestrator` handling so compiled agents no longer default to outdated models such as Claude Haiku 4.5.

## [0.12.0] - 2026-11-25

### Added
- **Team-Agent Grouped Topology Visual (`S1-59`, `S1-64`):**
  - Added an auto-smart `[Grouped | Mesh]` layout toggle and `[Basic | Detailed]` detail switch in `web/src/components/TopologySvg.ts` backed by `web/src/state/topologyGrouping.ts`.
  - Organized **Grouped** mode into three clear swimlanes (Human, Coordinator, and Team-Agent clusters with per-run sub-rows, tool badges, cross-swimlane cluster splitting when a team member spans Active and Completed swimlanes, and external target chips) and added Radial Ring **Mesh** layout with cross-agent peer arcs, Galaxy Z Fold 7 three-tier responsive styling, and SEP-1865 MCP App parity (`docs/mockups/agent-mesh-grouped-and-sms.html`).
- **Clickable Message Counts, Consolidated Tools & Unified SMS Conversation Stream (`S1-60`, `S1-62`, `S1-63`, `S1-64`):**
  - Unified agent/human message events into an SMS-style conversation stream inside the `Messages` tab (`web/src/components/ActivityFeed.ts`, `web/src/views/LiveStudio.ts`) featuring team-member accent color alignment on SMS bubbles, sticky Run-Filter pills, `CommReaderModal` full-body hydration, and smart auto-scroll.
  - Consolidated the `Tools` tab into `Messages` as compact Workspace FS / Local Shell pill chips with bounded `220px` scrollable drawers.
  - Added clickable connector-line `[N msg]` pills, per-agent/per-run message badges, and footer `Messages` KPI jumps that navigate directly into the filtered thread.
- **Backend Full-Body Hydration & `teamRoster` Snapshot Metadata (`S1-61`, `S1-63`):**
  - Preserved and exposed full untruncated message/event bodies (`src/telemetry/types.ts`, `src/schema/telemetry.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/push-bus.ts`, `src/telemetry/adapters/copilot-vscode.ts`, `src/cli/commands/hook-emit.ts`) with unit coverage in `tests/unit/event-body.test.ts` and Markdown/inspector support (`web/src/utils/markdown.ts`, `web/src/components/PayloadInspector.ts`).
  - Added `teamRoster` discovery metadata to `RichSessionSnapshot` in `src/telemetry/index.ts` and `src/telemetry/definitions.ts` for Grouped topology role resolution.
- **In-App GitHub Feedback Modal & Release Guardrails (`S1-57`, `S1-58`):**
  - Added the in-app GitHub Issues feedback modal across Web Studio, MCP App, and VS Code/Antigravity extension (`FeedbackDialog`, `ContextBar`, server/extension feedback handlers), `scripts/check-version-lockstep.mjs` integrated into `npm run check`, contract parity tests, and Vite `__APP_VERSION__` defines.
  - Added pre-push local Antigravity MCP App plugin (`--install`) and `.vsix` extension installation steps to the `release-management` skill and `release-engineer` agent.

### Fixed
- **Antigravity Canonical Team Roster Discovery (`BUG-25`, `S1-63`):**
  - Fixed Antigravity team roster discovery with `file://` URI decoding, ancestor `.agent-team/team.yaml` walk-up, multi-line `Active Workspaces:` parsing, and `"Specialist Subagent"` placeholder guards across `src/telemetry/adapters/antigravity.ts`, `src/telemetry/definitions.ts`, and `src/telemetry/index.ts`.
- **Messages Stream, `#msg` Filtering & Tool Drawer Layout (`BUG-23`, `BUG-24`):**
  - Fixed stacked flat-feed rendering in `Messages`, strict `#msg` line-endpoint filtering, and `.tool-burst-card` `0px` collapse across `web/src/components/ActivityFeed.ts`, `web/src/styles/studio.css`, and `web/src/styles/mcp-app-theme.css`.
- **Copilot Subagent UUID Display Names (`BUG-21`):**
  - Fixed VS Code / Copilot subagent UUID fragments rendering as mesh agent names by resolving readable subagent names across `CopilotVSCodeAdapter`, `PushBus`, and `src/telemetry/normalizer.ts` (`tests/unit/telemetry.test.ts`).
- **Live Refresh Scroll & `<details>` Stability (`BUG-22`):**
  - Preserved `<details>` open/closed state and container/`<pre>` scroll positions in `web/src/components/PayloadInspector.ts` and prevented live SSE/polling refreshes from jumping scroll position in `ActivityFeed`.

## [0.11.1] - 2026-11-25

### Fixed
- **Live SSE Test Reliability (`tests/unit/server.test.ts`):**
  - Reused `pendingRead` across 100ms timer ticks in the live SSE `readUntil` helper to eliminate a `ReadableStreamDefaultReader.read()` race where abandoned concurrent reads could swallow SSE chunks under CI load.
- Includes all **0.11.0** improvements: VS Code / Copilot & GitHub Enterprise feed parity (`S1-56`) and token/context usage accuracy (`BUG-20`).

## [0.11.0] - 2026-11-25

### Added
- **VS Code / Copilot & GitHub Enterprise Session Parity (`S1-56`):**
  - Added human-readable hook feed summaries (`summarizeToolCall`) in `src/cli/commands/hook-emit.ts` across `PreToolUse`, `PostToolUse`, and `PostToolUseFailure`, promoted `write_agent` / `read_agent` to `message` edges, and guarded against `agent_id === sessionId` / `parent_agent_id === sessionId` creating phantom UUID nodes.
  - Expanded VS Code / Copilot tool classification and summary coverage (`src/telemetry/types.ts`, `web/src/utils.ts`) for `powershell`, `view`, `rg`, `glob`, `apply_patch`, `sql`, `skill`, `tool_search_tool`, `rename_chat`, `copilot_*` tools, `manage_todo_list`, and slash-prefixed tool IDs, plus empty-label Markdown link basename extraction (`[](file:///...)` -> basename).
  - Enriched `CopilotVSCodeAdapter` (`src/telemetry/adapters/copilot-vscode.ts`) passive session and transcript feed text using `thinking.generatedTitle`, `textEditGroup.uri`, `turnText` completion summaries, and `assistant.message` prose + `toolRequests` extraction (suppressing duplicate `"Turn completed"` rows).
  - Added canonical Tier-2 cross-channel tool-alias deduplication (`canonicalDedupToolName`) and namespace-stripped subagent label reconciliation (`normalizeSubagentLabel`, e.g. `VS Code Synced Data:break-glass` -> `BreakGlass`) in `src/telemetry/normalizer.ts`.

### Fixed
- **VS Code / Copilot Token Usage & Context Window Accuracy (`BUG-20`):**
  - Added `normalizeCopilotUsage()` across `CopilotVSCodeAdapter` and `hook-emit.ts` to subtract inclusive `cachedTokens` from OpenAI/Copilot `promptTokens`/`inputTokens` while preserving Anthropic raw usage and preventing `completionTokens`-only turns from overwriting `lastTurnContext`.
  - Separated incremental usage rows from cumulative `session.usage_checkpoint` / `session.shutdown` checkpoints in `events.jsonl` parsing to eliminate checkpoint double-counting.
  - Propagated explicit IDE `selectedModel.metadata.maxInputTokens` / `tokenLimit` via `UsageDelta.contextWindow`, aligned `inferContextWindow(model, ide)` across backend and frontend (`400_000` for GPT-5 / GPT-6), replaced cumulative fallback context estimation with active-turn non-cumulative estimation, and aligned Peak Context KPI display in `web/src/components/UsageDashboard.ts`.

## [0.10.0] - 2026-11-25

### Added
- **Cross-IDE `/learn` Skill for Durable Session Knowledge Capture (`S1-55`):**
  - Added the canonical `learn` skill (`src/templates/skills.ts`, `src/templates/manifest.ts`, `.agent-team/skills/learn/SKILL.md`) to extract durable session takeaways (user corrections, bug root causes, invariants, repeated workflows), deduplicate against existing docs, enforce `< 8 KB` / zero-secret caps, and confirm surgical edits before running `agent-studio sync` + `sync --check`.
  - Compiled `/learn` across all three supported IDEs: Antigravity (`.agents/plugins/*/skills/learn/SKILL.md` and `antigravity-plugin/scripts/build-plugin.mjs`), Claude Code (`.claude/skills/learn/SKILL.md`), and VS Code / GitHub Copilot (`.github/skills/learn/SKILL.md` plus `.github/prompts/learn.prompt.md` generated by `renderCopilotLearnPrompt` in `src/compiler/copilot-vscode.ts`).
  - Added `learn` skill and Copilot `learn.prompt.md` installation to `installGlobalSetupAgent` (`src/compiler/global-install.ts`) and unit coverage in `tests/unit/compiler.test.ts` and `tests/unit/antigravity-plugin.test.ts`.

## [0.9.1] - 2026-11-25

### Fixed
- **VS Code Copilot Telemetry Accuracy, Subagent Deduplication & Live Status (`BUG-19`):**
  - Eliminated inflated `User` prompt counts and spurious `User -> subagent` edges by coercing subagent `UserPromptSubmit` hook events (`subagentId !== "root"`, parent-re-homed events, and orphan-migrated events) into `thinking_start` instead of `user_input`.
  - Fixed duplicate subagent nodes between passive `chatSessions`/transcripts and live hooks by clamping `isComplete: true` session completion epochs, improving `subagentToParent` orphan migration and UUID-only matching, and preserving readable subagent identities across adapters and `PushBus`.
  - Collapsed split root UUID nodes into the canonical `Coordinator` node in `buildSnapshot()` and `normalizer.ts`.
  - Fixed `WORKING` `activeTool` status labels to display readable tool names instead of raw `call_...` tool-call IDs.

## [0.9.0] - 2026-11-25

### Added
- **Permanent Platform Validation Specialist Agents (`S1-52`):**
  - Added read-only `vscode-copilot-specialist`, `claude-code-specialist`, and `antigravity-specialist` agents plus the shared `platform-validation` skill synced across Antigravity, Claude Code, and GitHub Copilot / VS Code.
- **VS Code Copilot Discovery, Transcripts & Hooks:**
  - Added multi-variant VS Code storage discovery (`Code`, `Code - Insiders`, `VSCodium`), `GitHub.copilot-chat/transcripts/*.jsonl` parsing with `(mtimeMs, sizeBytes)` caching, and `PushBus` hook `transcript_path` / `agent_transcript_path` enrichment.
  - Added `SessionStart`, `UserPromptSubmit`, and `PreCompact` hooks for VS Code Copilot (`.github/hooks/agent-studio.json`) and `PostToolUseFailure` hook for Claude Code (`.claude/settings.json`).
  - Added VS Code extension sidebar session deep-linking (`?session=<id>`) and webview panel session preservation on reveal.

### Changed
- **Passive Transcript Live Streaming & Cross-Adapter Improvements:**
  - Added passive transcript live streaming over SSE (`heartbeatTimer` polling with per-client `inFlight` guard and volatile-field hash stripping) so Antigravity, Claude Code, and VS Code passive updates stream live without manual refresh.
  - Updated `AntigravityAdapter` for full-file cached discovery beyond 32 KB (`isMultiAgent`, `file:///` `workspaceUris`, tail `status`), `deferToHostOrchestrator` emitting `model: inherit` on `orchestrator.md`, and removed deprecated `MultiEdit` from Claude Code compiled agent tools.
  - Switched to non-monotonic `lastTurnContext` tracking across all three adapters so context compaction (`/compact`) drops displayed occupancy accurately, and added `[1m]` and IDE-aware context window inference.

### Fixed
- **VS Code Copilot Session Correlation & Ghost Node Elimination (`BUG-16`):**
  - Added `PushBus` `subagentToParent` re-homing (including out-of-order orphan migration), fixed `SubagentStart`/`SubagentStop` actor (`root`) vs `targetAgentId` & `agent_type` preservation, and prevented `PreToolUse`/`PostToolUse` `Agent`/`Task` without `targetAgentId` from spawning ghost nodes or marking Coordinator `DONE`.
  - Pinned Live Studio SSE `stream.updateParams({ session })` with mismatched-session frame drop guards and eliminated phantom `subagent-<hash>` ghost cards using server-authoritative live tail.
- **VS Code Copilot Context, Token & Model Tracking (`BUG-17`):**
  - Hydrated real usage, model, and subagent metadata from VS Code transcripts and `toolCallRounds`, fixed `root -> orchestrator` definition model fallback, improved fallback token estimation and `peakContextPercent` reporting, and fixed `CopilotVSCodeAdapter` `subagent.*` self-loop edges.
- **Claude Code & Antigravity Telemetry Accuracy:**
  - Fixed Claude Code streaming assistant `message.id` usage deduplication (eliminating 3x–5x token inflation), `PreToolUse` deny exit code (`0` with JSON on stdout), `subagents/agent-*.jsonl` correlation and `mtimeMs` inclusion, hyphenated workspace matching, and MCP App multi-IDE filtering.
  - Fixed Antigravity `openToolCalls` desync on `invoke_subagent`/`send_message`/`notify_user`, parallel `pendingSpawns` correlation, `manage_subagents` cancel handling, and decimal `MODEL_SELECTION_RE` truncation.

### Security
- **Hardened `transcriptPath` / `agentTranscriptPath` Ingestion (`BUG-18`):**
  - Enforced strict syntactic checks (rejecting null bytes, control chars, UNC/device prefixes, `..` traversal, relative paths, non-`.jsonl`, and `telemetry.jsonl`), `lstat`/`realpath` containment via `path.relative` against server-trusted roots only, a 20 MB file size cap, and a 64 paths/session `PushBus` cap.

## [0.8.2] - 2026-11-25

### Added
- **Private GitHub Packages Publishing (`S1-51`):**
  - Configured `@jakehesson/agent-studio` (`publishConfig` for `https://npm.pkg.github.com`) while preserving the `agent-studio` CLI bin name.
  - Added automated private `npm publish` step to `.github/workflows/release.yml` and documented installation/auth setup in `README.md`.

### Fixed
- **Cross-Platform CI & Launcher Hardening (`BUG-15` / `S1-51`):**
  - Used `#!/bin/sh` in the POSIX PATH-fallback mock (`tests/unit/compiler.test.ts`) so Linux CI tests pass even when `/usr/bin` is stripped from `PATH`.
  - Increased `tests/unit/mcp-stdio.test.ts` timeout to `20_000 ms` for reliable CI execution.
  - Stripped `Path` / `PATH` case variants on Windows in launcher unit tests (`tests/unit/compiler.test.ts`, `tests/unit/extension.test.ts`) and added `SystemRoot\System32\cmd.exe` fallback in `src/compiler/launcher.ts`.

### Changed
- **Web Studio & Sidebar UI Copy (`S1-51`):**
  - Updated all remaining CLI command hints across `web/src/` (`api.ts`, `IdeUsageGuides.ts`, `ModelIndexDialog.ts`, `AgileBoard.ts`, `Doctor.ts`, `Team.ts`) from `npx agent-studio` to `agent-studio`.

## [0.8.1] - 2026-11-25

### Fixed
- **VSIX-Only Machine CLI/Hook/MCP Execution (`BUG-14`):**
  - Eliminated `npm E404` errors (`npx agent-studio`) on VSIX-only / non-npm-published machines where the extension is installed without a global npm install.
  - **Extension Auto-Shim (`extension/src/cliShim.ts`, `extension/src/extension.ts`):** VS Code / Antigravity extension activation now atomically syncs the bundled `studio-cli.mjs` and cross-platform `agent-studio` / `agent-studio.cmd` shims to `~/.agent-studio/bin/` and prepends that directory to integrated terminal `PATH`.
  - **Portable Hook & MCP Launcher (`src/compiler/launcher.ts`):** Compiled Copilot, Claude Code, and Antigravity hooks and MCP configs (`.github/hooks/agent-studio.json`, `.claude/settings.json`, `.mcp.json`, `.vscode/mcp.json`, `.agents/plugins/*/mcp_config.json`) now use a portable `node -e` launcher resolving `~/.agent-studio/bin/studio-cli.mjs`, local `node_modules/.bin`, or `PATH` (preserving `HOOK_TAG_NEEDLE` and failing open on hooks).

### Changed
- **Templates & Skills (`src/templates/prompts.ts`, `src/templates/skills.ts`):**
  - Updated `team-setup` prompts, skills, and generated IDE adapters to prefer `agent-studio` / `~/.agent-studio/bin` instead of raw `npx agent-studio`.

## [0.8.0] - 2026-11-25

### Added
- **First-Class `code-reviewer` Agent (`S1-49`):**
  - Registered `code-reviewer` (`roleType: specialist`, `boardRole: review`, `modelTier: reasoning`) in `.agent-team/team.yaml`, compiled IDE adapters (Antigravity, Claude Code, GitHub Copilot / VS Code), and orchestrator handoff workflows (`src/templates/manifest.ts`, `src/templates/prompts.ts`, `src/schema/model-index.ts`, `src/models/defaults.ts`).
- **Universal `code-review` & Repo-Specific `architecture-review` Skills:**
  - Added the 5-pillar `code-review` skill (syntax/types, security, architecture conformance, performance/concurrency, test coverage) and repo-tailored `architecture-review` skill (`src/templates/skills.ts`, `.agent-team/skills/`), bundled into the Antigravity MCP App plugin (`antigravity-plugin/scripts/build-plugin.mjs`).
- **Architectural Research Detection & `team-setup` Enhancement:**
  - Added `detectProjectArchitecture` (`src/templates/detect.ts`) to inspect repository topology hints, frameworks, state management, concurrency signals, API boundaries, storage signals, monorepo workspaces, and CI workflows.
  - Enhanced `team-setup` prompts and skills to run deep architectural research tasks tailoring `architecture-review` and `code-reviewer` to repository invariants, module boundaries, and concurrency contracts.

### Changed
- **`init` & `doctor` Architecture Diagnostics:**
  - Updated `agent-studio init` (`src/cli/commands/init.ts`) to surface detected architectural topology and frameworks during scaffolding.
  - Updated `agent-studio doctor` (`src/cli/commands/doctor.ts`) with `architectureReview` health checks reporting `code-reviewer` roster registration, review skill presence, and deep architectural research customization status.

## [0.7.0] - 2026-11-24

### Added
- **Project & Custom Agent Visibility in Web Studio Team Tab (`S1-47`):**
  - Surfaced project-specific and custom (non-roster) agents alongside team roster and global agents in the Web Studio Team tab (`web/src/views/Team.ts`) with `Project Agent`, `Team Roster`, and `Global` scope badges.
  - Added dedicated `Project / Custom` and `Global` scope filter chips plus quick-jump summary pills while preserving `embed=1` host-IDE scoping and Galaxy Z Fold 7 three-tier responsive and forced-colors accessibility ergonomics (`web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`).

### Fixed
- **Frontmatter-less Generated Markdown Drift Check (`BUG-12`):**
  - Fixed `verifyGeneratedMarkdownHash` (`src/compiler/merge.ts`, `tests/unit/compiler.test.ts`) newline handling on frontmatter-less generated markdown files (such as `rules/AGENTS.md`) so unmodified files verify cleanly and outdated files report `out-of-date` rather than false `modified (SHA-256 marker mismatch)` drift.

## [0.6.0] - 2026-11-25

### Added
- **Formatted Communication Reader Modal & Full-Body Telemetry (`S1-45`):**
  - Added bounded in-memory `EventBodyStore` (`src/telemetry/body-store.ts`) and full untruncated message/prompt body capture across Antigravity, Claude Code, and VS Code Copilot telemetry adapters, exposed on demand via `GET /api/event-body` and MCP `app_get_event_body` while keeping SSE/state payloads lightweight.
  - Added dedicated `<dialog closedby="any">` `CommReaderModal` (`web/src/components/CommReaderModal.ts`) accessible from 1-click **Read** buttons in `ActivityFeed` and **Reader View** in `PayloadInspector`, featuring ~92vw × 90dvh desktop sizing with a 1-click Fullscreen toggle (auto-fullscreen on Fold/Mobile) and Galaxy Z Fold 7 three-tier responsive ergonomics.
  - Added zero-dependency, XSS-safe GFM Markdown renderer (`web/src/utils/markdown.ts`) supporting headings, emphasis, horizontal rules, lists/task lists, blockquotes, scrollable tables, fenced code blocks with language pills and per-block Copy buttons, sticky Table of Contents for 2+ headings, Formatted/Raw toggle, Copy Markdown, and a collapsible Raw JSON drawer.
  - Added safe link handling (`https://` in new tab with `noopener noreferrer`; styled `file://` chips) and an IDE Extension `postMessage` file-link bridge (`extension/src/fileLinkBridge.ts`, `extension/src/webviewProvider.ts`) to open workspace/agent files in `ViewColumn.Beside` (`preserveFocus: true`) with line selection.

## [0.5.0] - 2026-11-25

### Added
- **3-Layer Updatable Model Index & Per-Role Model Routing:**
  - Added canonical + global + workspace-override `model-index.json` schema (`src/schema/model-index.ts`, `src/models/`), `agent-studio models` CLI subcommands (`show`, `discover`, `set-tier`, `set-policy`, `reset`), and REST endpoints (`/api/model-index`, `/api/model-index/discover`, `/api/team/routing`).
  - Added `modelRouting` policies (`prefer-fallback`, `defer-to-host`, `pinned`) and per-role `modelTier` / `modelPolicy` / `models` overrides in `.agent-team/team.yaml`, compiled safely across Antigravity (`/swarm` compatible), Claude Code, and GitHub Copilot / VS Code (Fusion/Auto compatible).
  - Added Model Index Inspector & Editor dialog, Role Overrides modal, and live `vscode.lm` catalog discovery (`extension/src/modelSync.ts`).
- **Open-Source Release Hygiene & CI/CD:**
  - Added MIT `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, GitHub issue/PR templates, `pipeline/board.example.json`, and sanitized `tests/fixtures/legacy-board.json`.
  - Added cross-platform GitHub Actions workflows (`.github/workflows/ci.yml` on Ubuntu & Windows, `.github/workflows/release.yml` publishing `.vsix` and Antigravity plugin `.zip` assets).

### Changed
- **Portable Compiler MCP Configs:** Emitted `["-y", "agent-studio", "mcp"]` (without machine-specific `--project <absPath>`) across Antigravity `mcp_config.json`, Claude Code `.mcp.json`, and VS Code `.vscode/mcp.json`, letting `resolveProject()` auto-detect from `cwd`.

## [0.4.0] - 2026-11-25

### Added
- **Per-Agent Token, Context Smart Zone & Model Usage Telemetry:**
  - Extracted exact API input/output/cache tokens (Claude Code & VS Code Copilot) and estimated prompt/completion/context window metrics (Antigravity) per agent and session total in `/api/state`, `/api/stream`, and `app_get_state`.
  - Added a visual **Usage** tab alongside the Live Activity Stream displaying session KPIs (total tokens, peak context %, active models, estimated cost) and per-agent context window meters across standalone Web Studio, VS Code VSIX, and Antigravity MCP App.

## [0.3.0] - 2026-11-24

### Added
- **Native Antigravity MCP App Plugin (`antigravity-plugin/`):**
  - Packaged a zero-HTTP-server Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, bundled CLI binary, and single-file SEP-1865 `app.html` with `aux_pane` + `global` + `open_studio` tool support).

## [0.2.0] - 2026-11-24

### Added
- **VS Code & Antigravity `.vsix` Extension (`extension/`):**
  - Added thin extension with Activity Bar sidebar, Status Bar indicator, embedded Web Studio panel, and automatic host-IDE + primary workspace scoping (`embed=1`).
  - Added core 10-point **Token & Context Discipline** always-on rules and portable `skills/token-efficiency/SKILL.md` across all compiled IDEs.
  - Added dynamic SemVer VSIX packaging (`agent-studio-<version>.vsix`).

## [0.1.0] - 2026-11-24

### Added
- **Core CLI, Locked Agile Board & Stdio MCP Server (`src/`):**
  - Implemented `agent-studio` CLI (`init`, `sync`, `doctor`, `serve`, `mcp`, `board`, `testrun`, `projects`, `hook-emit`).
  - Implemented atomic `pipeline/board.json.lock` mutations and server-side QA Gate (`test -> done` requires a closed, passing testrun).
  - Implemented `.agent-team/` 3-IDE compiler (`antigravity`, `claude-code`, `copilot-vscode`), hybrid telemetry aggregator (`hook-emit` + transcript parsing), and unified single-port Vite Web Studio (`web/`) with Galaxy Z Fold 7 three-tier responsive layout and UX Designer role.
