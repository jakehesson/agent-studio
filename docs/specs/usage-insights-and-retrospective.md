# Technical Specification: Usage Insights Dashboard & Session Retrospective Skill

- **Item:** `S1-95`
- **Status:** Design Specification (`design -> ux / dev`)
- **Author:** System Architect (`architect`)
- **Scope:** Separate active-session telemetry (Live Studio) from cross-session analytics (new top-level `Usage` tab), build an actionable Agent Studio Efficiency Insights dashboard, and ship a portable `session-retrospective` skill + MCP `telemetry` extensions.

---

## 0. Goals & Non-Goals

### Goals
1. **Clean Boundary Between Live Monitoring & Cross-Session Analytics:** Keep Live Studio strictly focused on the selected active session; move all cross-session windowing (`24h` / `7d` / `30d` / `All`), historical trends, and multi-session benchmarks into a new top-level `Usage` tab (`PrimaryView = "usage"`).
2. **Actionable Agent Studio Efficiency Insights:** Transform raw adapter + PushBus telemetry into concrete, deterministic efficiency signals (cache savings, reasoning bleed, tool failure/retry churn, Smart Zone & handoff compliance, subagent delegation overhead, per-role & per-IDE comparisons).
3. **Strict `embed=1` Scoping Invariant:** Enforce host-IDE + current-workspace locking across `/api/usage/*`, `UsageView`, and retrospective guidance when `embed=1`, while preserving full multi-IDE / multi-project switching in standalone Web Studio (`agent-studio serve`).
4. **End-of-Session Learning Loop (`session-retrospective`):** Provide an MCP-backed retrospective workflow so agents and users can compare a finished session against workspace baselines, propose surgical edits to `.agent-team/` prompts/routing/skills/quickrefs via `ask_human`, recompile with `agent-studio sync`, and persist compact learnings in `docs/retrospectives/`.

### Non-Goals
- No autonomous background modification of `.agent-team/` files without explicit human approval (`ask_human`).
- No per-line billing invoices from external provider APIs; costs use existing exact provider fields (`costUsd`) or `resolveModelPricing()` (`1 compute credit = $0.01 USD`).
- No breaking changes to `GET /api/telemetry/breakdown`, `telemetry { op: "breakdown" }`, or `tests/unit/usage-breakdown.test.ts`.
- No edits to deprecated `agent_visualizer.py`.

---

## 1. Live Studio vs. Top-Level `Usage` Tab Boundary

### 1.1 UI Inventory & Migration Matrix

| Surface / File | Current Behavior | Target Ownership | Action Required |
| :--- | :--- | :--- | :--- |
| `web/src/components/UsageDashboard.ts` (`WINDOW_LABELS`, `windowScope`, `windowResults`, `ensureWindowBreakdown`, `renderWindowedView`, window buttons `24h`/`7d`/`All`) | Renders a `Session \| 24h \| 7d \| All` switcher inside Live Studio's Activity Feed `Usage` sub-tab and fetches cross-session `/api/telemetry/breakdown`. | **Moves to top-level `Usage` tab** (`web/src/views/Usage.ts`) | Remove `24h` / `7d` / `All` window controls, `windowResults` cache, `ensureWindowBreakdown()`, and `renderWindowedView()` from `UsageDashboard.ts`. Lock `UsageDashboard` strictly to `window = "session"` live data. Add a compact `"Explore trends in Usage Tab →"` action link. |
| `web/src/components/UsageDashboard.ts` (Session KPIs, `Smart Zone Window` track, `renderCompositionCardHtml`, `renderCategoryCardHtml`, `renderModelsAndTiersCardHtml`, `Per-Agent Usage` list, `renderCompletionReportHtml`) | Renders active-session tokens, credits, Smart Zone markers, category/model filtering, and session completion report. | **Stays in Live Studio** (`ActivityFeed` `Usage` sub-tab, session-only) | Keep active-session monitoring, agent highlighting (`onHighlightAgent`), filter/sort toolbar, glossary (`?`), `historyNoticeHtml` ("Jump to Live"), and `renderCompletionReportHtml` (add `"Run Retrospective"` / `"Compare in Usage Tab"` action buttons). |
| `web/src/components/ActivityFeed.ts` (`FILTER_TABS`, `filter === "usage"`, `decorateUsageCards`, `scopeContext`) | Hosts `UsageDashboard` inside `[data-feed-list]` and builds `scopeContext` for cross-session fetches. | **Stays in Live Studio** (simplified) | Keep `"usage"` in `FILTER_TABS` as a session-only telemetry panel; drop cross-session `scopeContext` parameters (`embedMode`/`mcpAppMode` only needed if keeping deep-link context) and pass an `onOpenUsageTab?: (opts?: { sessionId?: string }) => void` callback. |
| `web/src/components/TopologySvg.ts` (`summary-strip` KPIs: `Agents`, `Active`, `Tool Calls`, `Messages`) | Displays live session node topology and session KPIs. | **Stays in Live Studio** | No change. |
| `web/src/components/PayloadInspector.ts` | Displays selected agent's live tokens, model pill, and context % / window bar. | **Stays in Live Studio** | No change. |
| `web/src/components/ContextBar.ts` (`PRIMARY_TABS`), `web/src/app.ts` (`COVER_TABS`, `PrimaryView`, `CoverPane`) | 5 primary tabs (`Live Studio`, `Team`, `Agile Board`, `Mockups`, `Doctor`); 6 cover tabs (`Studio`, `Feed`, `Team`, `Board`, `Mockups`, `Doctor`). | **Extended for Top-Level `Usage` Tab** | Add `{ id: "usage", label: "Usage" }` right after `studio` in `PRIMARY_TABS` (6 tabs) and `COVER_TABS` (`Studio`, `Feed`, `Usage`, `Team`, `Board`, `Mockups`, `Doctor` — 7 tabs, 6 when `hideMockups`). |
| `web/src/styles/base.css` (`.app-shell:not([data-active-view="studio"]) .ide-pills, .session-picker`) | Automatically hides single-session picker and Studio IDE pills on non-`studio` tabs. | **Reused by `Usage` tab** | `Usage` view renders its own cross-session scope toolbar (Window, Multi-agent toggle, standalone IDE/Project filter) inside `[data-panel="usage"]`. |
| `web/src/styles/responsive.css` (`.cover-bottom-nav`) | Hardcodes `repeat(6, minmax(0, 1fr))` (and `repeat(5, ...)` for `data-hide-mockups="1"`). | **Updated for `Usage` tab** | Update to `repeat(7, minmax(0, 1fr))` and `repeat(6, minmax(0, 1fr))` under `[data-hide-mockups="1"]` (or `grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr)`), verifying `>= 44px` coarse tap targets and zero label clipping at `360px`–`412px`. |
| `extension/src/scoping.ts` (`StudioView`), `extension/src/extension.ts`, `extension/package.json` | Supports `"studio" | "board" | "team" | "mockups" | "doctor"`. | **Extended for `Usage` tab** | Add `"usage"` to `StudioView` and register `agentStudio.openUsage` command + view-URL support. |
| `src/mcp/server.ts` (`open_studio`), `web/src/mcp-app-entry.ts` | `open_studio.view` allows `["studio", "team", "board", "doctor"]`. | **Extended for `Usage` tab** | Add `"usage"` to `open_studio.view` enum and `mcp-app-entry.ts` `initialView` allow-list. |

### 1.2 Top-Level Navigation & View Registration
- `PrimaryView = "studio" | "usage" | "team" | "board" | "mockups" | "doctor"`
- `CoverPane = "studio" | "feed" | "usage" | "team" | "board" | "mockups" | "doctor"`
- URL state (`restoreFromUrl` / `syncUrlState` in `web/src/app.ts`): recognizes `?view=usage`.
- Deep-linking: clicking `"Compare in Usage Tab"` or `"Run Retrospective"` in Live Studio switches `app.setView("usage")` and optionally focuses a session in `UsageView` (e.g., opening the Retrospective Drawer pre-populated for `sessionId`). Conversely, clicking any session in `UsageView`'s Recent Sessions table offers `"Inspect in Live Studio"` (`setView("studio")` + `selectSession(sessionId)`).

---

## 2. Usage Insights Dashboard Architecture & Data Contracts

### 2.1 Backend Data Contracts (`src/schema/telemetry.ts` & `web/src/types.ts`)

All new response payloads MUST be validated by Zod schemas in `src/schema/telemetry.ts` and mirrored cleanly in `web/src/types.ts`.

```ts
export type UsageInsightsWindow = "24h" | "7d" | "30d" | "all";
export type InsightCategory =
  | "cache"
  | "model_routing"
  | "context_health"
  | "tool_churn"
  | "delegation"
  | "cost";

export interface UsageInsightsScope {
  window: UsageInsightsWindow;
  ide?: string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  sessionCount: number;        // sessions included in aggregation (<= limit, default 50, max 100)
  totalMatchingSessions: number;
  truncated: boolean;
  sessionIds: string[];
  generatedAt: string;         // ISO-8601 UTC
}

export interface UsageInsightsSummary {
  sessionCount: number;
  completedSessions: number;
  multiAgentSessions: number;
  totalTokens: number;
  freshTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheHitRate: number;        // 0..100
  effectiveMultiplier: number;
  totalCostUsd: number;
  totalCredits: number;
  costSource: SessionUsageSource;
  estimatedCacheSavingsUsd: number;
  estimatedCacheSavingsCredits: number;
  estimatedPotentialSavingsUsd: number;
  estimatedPotentialSavingsCredits: number;
  totalTurns: number;
  totalToolCalls: number;
  totalToolErrors: number;
  toolErrorRate: number;       // 0..100
  avgTokensPerTurn: number;
  avgCostUsdPerSession: number;
  avgCreditsPerSession: number;
  avgDurationSeconds: number;
  totalPremiumRequests?: number;
}

export interface UsageTrendBucket {
  bucketKey: string;           // YYYY-MM-DD (7d/30d/all) or YYYY-MM-DDTHH:00Z (24h)
  label: string;               // Display label e.g. "Dec 01" or "14:00"
  sessionCount: number;
  multiAgentCount: number;
  turns: number;
  totalTokens: number;
  freshTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  avgTokensPerTurn: number;
  avgCostUsdPerSession: number;
  toolCalls: number;
  toolErrors: number;
  toolErrorRate: number;
}

export interface RoleBenchmarkEntry {
  agentKey: string;            // normalized agentId / role slug (e.g. "backend-engineer", "root")
  label: string;
  configuredTier?: ModelTier;  // from .agent-team/team.yaml or DEFAULT_MODEL_INDEX
  observedTiers: ModelTier[];
  modelsUsed: string[];
  sessionCount: number;
  turns: number;
  toolCalls: number;
  errorCount: number;
  errorRate: number;
  totalTokens: number;
  freshTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  sharePercent: number;
  avgPeakContextPercent: number;
  smartZoneRatePercent: number; // % of agent runs <= 40% context
  dominantCategory: WorkCategoryId;
  reasoningBleedCredits: number; // credits spent on reasoning tier during routine categories
}

export interface IdeBenchmarkEntry {
  ide: IdeSource;
  sessionCount: number;
  multiAgentRatePercent: number;
  totalTokens: number;
  freshTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  avgCreditsPerSession: number;
  toolErrorRate: number;
  smartZoneRatePercent: number;
  premiumRequests?: number;
}

export interface ToolChurnEntry {
  toolName: string;
  category: WorkCategoryId;
  calls: number;
  errors: number;
  errorRate: number;
  repeatBurstCount: number;    // calls exceeding >=3 identical repeats in a session
  twoStrikeViolations: number; // >=2 consecutive errors on same agent+tool without recovery
  affectedAgents: string[];
  estimatedWasteTokens: number;
}

export interface ContextHealthSummary {
  evaluatedAgentRuns: number;
  smartZoneCount: number;      // <= 40%
  driftZoneCount: number;      // > 40% and <= 70%
  compactZoneCount: number;    // > 70%
  smartZoneAdherencePercent: number;
  handoffThresholdCrossings: number; // runs >= 55% usable context
  handoffsRecorded: number;          // telemetry handoff / board handoff / split events
  unhandledDriftSessions: number;    // sessions >= 55% with 0 handoffs & 0 subagent splits
  avgPeakContextPercent: number;
}

export interface DelegationEfficiencySummary {
  multiAgentSessionCount: number;
  avgSubagentsPerMultiSession: number;
  orchestrationSharePercent: number; // (orchestration_subagents + conversation_overhead) / freshTokens
  rootSharePercent: number;          // root fresh tokens / total fresh tokens in multi-agent sessions
  trivialSubagentSpawns: number;     // subagents with <= 2 toolCalls AND < 1500 freshTokens
  totalSubagentSpawns: number;
}

export interface ActionableEfficiencyInsight extends EfficiencyInsight {
  insightCategory: InsightCategory;
  ruleId: string;
  sessionCount: number;
  sampleSessionIds: string[];
  sampleToolNames?: string[];
  suggestedTarget?: string;    // e.g. ".agent-team/model-index.json", ".agent-team/agents/qa-validator.md"
  retroActionHint?: string;
}

export interface RecentSessionInsightRow {
  sessionId: string;
  title?: string;
  ide: IdeSource;
  projectId?: string;
  workspacePath?: string;
  updatedAt: string;
  durationSeconds: number;
  status: AgentStatus;
  isMultiAgent: boolean;
  agentCount: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  totalTokens: number;
  freshTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  peakContextPercent: number;
  topInsightTitle?: string;
  insightCount: number;
}

export interface UsageInsightsResponse {
  ok: boolean;
  scope: UsageInsightsScope;
  summary: UsageInsightsSummary;
  trends: UsageTrendBucket[];
  insights: ActionableEfficiencyInsight[];
  composition: TokenCompositionBreakdown;
  byCategory: CategoryUsageBucket[];
  byRole: RoleBenchmarkEntry[];
  byModel: ModelUsageBucket[];
  byTier: TierUsageBucket[];
  byIde: IdeBenchmarkEntry[];      // Empty or single-IDE in embed=1 mode
  toolChurn: ToolChurnEntry[];
  contextHealth: ContextHealthSummary;
  delegation: DelegationEfficiencySummary;
  recentSessions: RecentSessionInsightRow[];
  unavailable?: boolean;
  error?: string;
}
```

### 2.2 HTTP & MCP Transport Endpoints

| Transport | Route / Tool | Query / Args | Notes |
| :--- | :--- | :--- | :--- |
| HTTP `GET` | `/api/usage/insights` | `window` (`24h\|7d\|30d\|all`, default `7d`), `ide`, `project`, `workspace`, `multiOnly` (`true\|false`), `limit` (`1..100`, default `50`) | Rejects invalid `window` with HTTP `400`. Uses `TelemetryAggregator.getUsageInsights(...)`. |
| HTTP `GET` | `/api/usage/retrospective` | `session` / `sessionId` (optional; defaults to latest non-synthetic session in scope), `baselineWindow` (`24h\|7d\|30d\|all`, default `7d`), `ide`, `project`, `workspace` | Returns `SessionRetrospectivePacket` comparing target session vs baseline + configured `.agent-team/` role tiers. |
| HTTP `GET` | `/api/retrospectives` | `project`, `workspace`, `limit` (`1..50`, default `20`) | Safely reads `docs/retrospectives/*.md` inside resolved project root using `assertContainedPath()`. Never traverses outside repo or symlinks. |
| MCP App Tool | `app_get_usage_insights` | Same filter args as `/api/usage/insights` | Added to `src/mcp/server.ts` so SEP-1865 MCP App (`mcpTransport` in `web/src/api.ts`) renders the `Usage` tab without HTTP. |
| MCP Agent Tool | `telemetry` (`op: "insights"` \| `"retrospective"`) | Existing `telemetry` schema + `window` adds `"30d"`, plus `baselineWindow` and `limit` | Returns concise Markdown (`<= 1,800` tokens) + `structuredContent` for agents & skills. |

### 2.3 Grounded Efficiency Signals & Deterministic Anomaly Rules

Every calculation uses `src/models/pricing.ts` (`resolveModelPricing`, `estimateCostUsd`) and `src/telemetry/breakdown.ts` (`classifyEventWorkCategory`, `detectEfficiencyInsights`):

1. **Prompt Cache Savings (`estimatedCacheSavingsUsd`):**
   - For each model bucket: `savedUsd = cacheReadTokens * Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M) / 1_000_000`.
   - Surfaces real value saved by prompt caching alongside missed potential (`estimatedPotentialSavingsUsd`) when `cacheHitRate < 60%`.
2. **Existing 6 Rules (Reused & Aggregated):**
   - `low_cache_hit_rate` (`cacheHitRate < 40%` with `>= 10k` input footprint; `warning` if `< 15%`)
   - `high_exploration_ratio` (`exploration_reads >= 45%` share with `>= 4` calls or `>= 5k` tokens; `warning` if `>= 65%`)
   - `heavy_shell_output` (`shell_build_tests >= 35%` share or `>= 50k` tokens; `warning` if `>= 55%` or `>= 100k`)
   - `reasoning_tier_on_routine_work` (`tier === "reasoning"` with `dominantCategory` in `{exploration_reads, shell_build_tests, board_mcp_workflow}`)
   - `orchestrator_context_bloat` (`root` context `>= 50%` or `>= 65%` share in multi-agent session; `warning` if `>= 65%` context or `>= 80%` share)
   - `repeated_tool_churn` (`>= 4` identical tool+summary calls or `>= 3` errors on same agent+tool)
3. **3 New Cross-Session / Agent-Studio Rules (in `src/telemetry/insights.ts`):**
   - `model_tier_config_mismatch`:
     - **Trigger:** For any role present in `.agent-team/team.yaml` / `DEFAULT_MODEL_INDEX` with `configuredTier` (`fast` or `balanced`), `>= 2` runs in window used a higher observed tier (`reasoning`), consuming `>= 5,000` tokens.
     - **Severity:** `warning` if `reasoningBleedCredits >= 15`, else `opportunity`.
     - **Action:** Suggest checking `/swarm` / `inherit` leakage or running `agent-studio models set-role <role> --tier <tier> --sync`.
   - `unhandled_context_drift_spike`:
     - **Trigger:** `>= 2` sessions (or `>= 30%` of evaluated sessions with `>= 2` sessions) reached `peakContextPercent >= 55%` with `0` recorded handoffs (`kind === "message"` with `payload.type === "handoff"` or `board_mutation` containing `handoff`/`split`) and `0` child subagent spawns after crossing `55%`.
     - **Severity:** `warning` if any session reached `> 70%` compact zone, else `opportunity`.
     - **Action:** Enforce `board { op: "handoff" }` / `task_split` at `55%` before `70%` compact.
   - `delegation_overhead_imbalance`:
     - **Trigger:** Multi-agent sessions `>= 2` AND (`orchestrationSharePercent >= 35%` OR `trivialSubagentSpawns / totalSubagentSpawns >= 0.4` with `totalSubagentSpawns >= 4`).
     - **Severity:** `opportunity` (`warning` if `orchestrationSharePercent >= 50%`).
     - **Action:** Batch cohesive work into a single scoped subagent instead of spawning trivial subagents (`<= 2` tool calls).

### 2.4 IDE Extension Scoping Invariant (`embed=1`)
- **Frontend (`web/src/views/Usage.ts` + `web/src/app.ts`):**
  - `UsageView` implements `setEmbedScope(scope: EmbedScope)` identically to `TeamView` and `DoctorView`.
  - When `scope.embedMode === true`:
    - Every request to `/api/usage/insights`, `/api/usage/retrospective`, and `/api/retrospectives` **MUST** include `ide = scope.lockedIde`, `workspace = scope.lockedWorkspace`, and `project = selectedProject || undefined`.
    - Cross-IDE filter pills (`All | Antigravity | Claude Code | VS Code`) and the `By IDE Comparison` card/table are hidden (`hidden` / not rendered); replaced by a single host-IDE scope pill matching `ContextBar`.
    - Retrospective command hints show only the host IDE's command/skill syntax (Antigravity skill/workflow vs Copilot chat skill vs Claude Code `/session-retrospective`).
  - When `scope.mcpAppMode === true`:
    - `lockedIde = "antigravity"`; hides other-IDE controls and routes queries through `app_get_usage_insights`.
  - When standalone Web Studio (`embedMode === false && mcpAppMode === false`):
    - Exposes full IDE filter (`All | Antigravity | Claude Code | VS Code`), Project selector (in `ContextBar`), and full `By IDE Comparison` panel.
- **Extension (`extension/src/`):**
  - Update `StudioView` in `extension/src/scoping.ts` to include `"usage"`.
  - Register `agentStudio.openUsage` in `extension/src/extension.ts` and `extension/package.json` using `openView("usage")` so `buildScopedViewUrl` passes `?embed=1&ide=<hostIde>&workspace=<root>&view=usage`.

### 2.5 Performance, Caching & Bounded Concurrency
- `TelemetryAggregator.getUsageInsights()` reuses `this.latestSnapshots` whenever `cachedAtMs >= sess.mtimeMs && lastPushEpoch <= cachedLastEpoch`.
- Uncached session parsing runs in bounded batches of `4` concurrent `getSessionSnapshot` calls (never unbounded `Promise.all` across 100+ files).
- Default `limit = 50` (hard-capped at `100` via `MAX_INSIGHTS_SESSIONS = 100`); `scope.truncated = totalMatchingSessions > cappedSessions.length` surfaces clearly in UI so users understand sample size.
- `GET /api/retrospectives` validates project root via `resolveProject()` and reads only `*.md` files directly inside `<projectRoot>/docs/retrospectives/` checked with `assertContainedPath()` (reusing `src/compiler/shared.ts` containment helper).

---

## 3. Session Retrospective Skill (`session-retrospective`)

### 3.1 Placement & Cross-IDE Compilation
- **Canonical Repo Source:** `.agent-team/skills/session-retrospective/SKILL.md`, registered in `.agent-team/team.yaml` (`skills: [..., "skills/session-retrospective"]`).
- **Core Stock Template (`src/templates/`):**
  - Add `"session-retrospective"` to `getDefaultSkills()` in `src/templates/skills.ts` and `"skills/session-retrospective"` to `buildDefaultTeamManifest()` in `src/templates/manifest.ts` so every `agent-studio init` / `agent-studio upgrade` project automatically receives it.
  - Compiles via `agent-studio sync` to:
    - **Antigravity:** `.agents/plugins/<id>-team/skills/session-retrospective/SKILL.md`
    - **Claude Code:** `.claude/skills/session-retrospective/SKILL.md`
    - **VS Code Copilot:** `.github/skills/session-retrospective/SKILL.md` (plus `.github/prompts/retro.prompt.md` when `copilotHarness === "legacy-local"`, following `renderCopilotLearnPrompt` pattern in `src/compiler/copilot-vscode.ts`).
- **Frontmatter:**
  ```yaml
  ---
  name: session-retrospective
  description: Analyze session telemetry vs workspace baseline, diagnose token/routing/churn/handoff bottlenecks, propose approved improvements to .agent-team/ configs and quickrefs, and persist compact retrospective learnings.
  argument-hint: "[optional sessionId or focus]"
  ---
  ```
  - Note: Leaving `disable-model-invocation` unset/false allows both explicit user slash invocation (`/session-retrospective`) AND end-of-session / sprint-review invocation by `orchestrator` or `architect`, while **Step 4 strictly gates any file edit on `ask_human` approval**.

### 3.2 MCP `telemetry` Tool Extensions (`src/mcp/server.ts`)

Extend `telemetry` tool schema (`op: ["emit", "handoff", "breakdown", "insights", "retrospective"]`):
- **`op: "insights"`:** Accepts `{ project?, workspace?, ide?, window?: "24h"|"7d"|"30d"|"all", multiOnly?, limit? }`. Calls `aggregator.getUsageInsights(...)` and returns compact Markdown (`summary`, `insights`, `top roles`, `tool churn`, `context/delegation health`) + `structuredContent`.
- **`op: "retrospective"`:** Accepts `{ project?, workspace?, ide?, sessionId?, baselineWindow?: "24h"|"7d"|"30d"|"all" }`. Calls `aggregator.getSessionRetrospective(...)` returning `SessionRetrospectivePacket`:

```ts
export interface SessionRetrospectivePacket {
  ok: boolean;
  session: RecentSessionInsightRow;
  baseline: {
    window: UsageInsightsWindow;
    sessionCount: number;
    avgTotalTokens: number;
    avgFreshTokens: number;
    avgCredits: number;
    avgCostUsd: number;
    avgCacheHitRate: number;
    avgTokensPerTurn: number;
    avgToolErrorRate: number;
    smartZoneAdherencePercent: number;
  };
  deltas: {
    creditsDeltaPercent: number | null;
    cacheHitDeltaPoints: number;
    tokensPerTurnDeltaPercent: number | null;
    toolErrorDeltaPoints: number;
  };
  sessionInsights: ActionableEfficiencyInsight[];
  roleComparison: Array<{
    agentId: string;
    role: string;
    model: string;
    observedTier: ModelTier;
    configuredTier?: ModelTier;
    tierMismatch: boolean;
    dominantCategory: WorkCategoryId;
    totalTokens: number;
    credits: number;
    peakContextPercent: number;
    toolCalls: number;
    errorCount: number;
  }>;
  topToolChurn: ToolChurnEntry[];
  priorRetrospectives: Array<{
    fileName: string;
    date: string;
    summaryLine: string;
  }>; // capped at latest 3 entries
}
```

- **Token Budget Cap:** `formatRetrospectiveMarkdown()` MUST stay concise (`<= 1,800` tokens / top 5 roles / top 5 churning tools / top 3 prior retro pointers) so running a retrospective does not push the active agent out of the Smart Zone.

### 3.3 Structured 5-Step Retrospective Playbook (`SKILL.md`)

1. **Gather Session + Baseline Signals (1 Call):**
   - Call `telemetry { op: "retrospective", project, sessionId?, baselineWindow: "7d" }` (only one MCP call; do NOT dump raw JSONL transcripts).
   - Inspect only the flagged canonical files (`.agent-team/team.yaml`, `.agent-team/model-index.json`, affected `.agent-team/agents/<role>.md`, `AGENTS.md`, or `*-quickref/SKILL.md`) using narrow line reads.
2. **Diagnose Top 3–5 Bottlenecks & Wins:**
   - Ground every item in exact numbers from the packet:
     - **Reasoning Bleed / Tier Mismatch:** `roleComparison` entries where `tierMismatch === true` or `reasoning` tier spent credits on `exploration_reads` / `shell_build_tests` / `board_mcp_workflow`.
     - **Prompt Cache Misses:** `cacheHitRate < 40%` or negative `cacheHitDeltaPoints` vs baseline.
     - **Redundant Reads / Exploration Bloat:** `exploration_reads >= 45%` or repeated identical file reads (`repeatBurstCount`).
     - **Tool Retry / Error Churn:** `twoStrikeViolations > 0` or high `errorRate` tools (`edit_file`, `run_command`).
     - **Context Bloat & Handoff Gaps:** agents `>= 55%` without `handoff` / `task_split`, or `delegation_overhead_imbalance`.
     - **Confirmed Wins:** highlight improvements vs baseline (e.g., cache hit gain, zero retry churn) so effective habits are preserved.
   - Cross-reference `skills/learn/SKILL.md` for qualitative user corrections or repo invariants discovered in the session, and `skills/model-routing/SKILL.md` for routing policy compliance.
3. **Propose Surgical, Reviewable Canonical Improvements:**
   - Each proposal MUST specify: **Evidence** (metric + delta), **Target Canonical File** (`.agent-team/agents/<role>.md`, `.agent-team/model-index.json`, `.agent-team/team.yaml`, `.agent-team/skills/*/SKILL.md`, `AGENTS.md`, or `board { op: "add" }` for an Agent Studio bug/improvement), and **Exact Minimal Diff** (or `agent-studio models ...` command).
   - Hard constraints: quickref/skill files `< 8 KB`; zero secrets/credentials; never edit compiled `.agents/`, `.claude/`, or `.github/` outputs directly.
4. **Human Approval Gate (`ask_human`) & Deterministic Sync:**
   - Present proposed changes via `ask_human` (`title <= 140`, `summary <= 500`, structured `multi_select` / `single_select` questions per proposal group, `allowCustomInput: true`, `timeoutSeconds: 600` with `promptId` re-attach loop).
   - Apply ONLY user-approved edits to canonical `.agent-team/` / `AGENTS.md` sources.
   - Run `agent-studio sync` and verify `agent-studio sync --check` exits `0` (plus `npm run check` / `npm test` if code or templates were modified).
5. **Persist Compact Retrospective Record (`docs/retrospectives/`):**
   - Write `docs/retrospectives/<YYYY-MM-DD>-<session-short>.md` (`<= 4 KB`, max ~30 lines: Session Scope & Delta vs Baseline, Top 3–5 Findings, Approved Changes Applied, Watch Metric for Next Session).
   - Never auto-load all past `docs/retrospectives/*.md` files into agent system prompts; only the latest 3 one-line summaries surface on-demand in `telemetry { op: "retrospective" }` and in the `Usage` tab's Retrospective History drawer.

### 3.4 Relationship to `learn`, `token-efficiency`, and `model-routing`
- `token-efficiency` defines always-on execution guardrails.
- `model-routing` defines the 3-layer Model Index & decision rules.
- `learn` captures *qualitative* codebase/user knowledge.
- `session-retrospective` closes the *quantitative telemetry feedback loop* using MCP telemetry + baseline deltas to tune team prompts, routing tiers, and quickrefs over time.

---

## 4. Implementation Breakdown & Verification Plan

### 4.1 Disjoint Subtask Split for `dev`
1. **UX Design & Interactive Mockup (`ux-designer` — still in `design` stage before `dev`):**
   - Scope: `docs/mockups/usage-insights-dashboard/mockup.html`
   - Must validate Desktop (`>= 1021px`), Galaxy Z Fold 7 Open (`640px–1020px`, `1fr 1fr` + hinge awareness), Fold Cover (`< 640px`, 7-item bottom nav + single-screen `100dvh` scroll + bottom sheet), WCAG AA contrast, `embed=1` scoped preview state, and Retrospective Drawer / one-click prompt UX via `ask_human`.
2. **Backend Telemetry Insights, Retrospective Engine & Endpoints (`backend-engineer`):**
   - Exclusive scope: `src/schema/telemetry.ts`, `src/telemetry/insights.ts`, `src/telemetry/index.ts`, `src/server/http-server.ts`, `src/mcp/server.ts`, `tests/unit/usage-insights.test.ts`
   - Preserve backwards compatibility on `/api/telemetry/breakdown` and `tests/unit/usage-breakdown.test.ts`.
3. **Retrospective Skill & Core Template Sync (`backend-engineer` — sequential or separate task):**
   - Exclusive scope: `.agent-team/skills/session-retrospective/SKILL.md`, `.agent-team/team.yaml`, `src/templates/skills.ts`, `src/templates/manifest.ts`, `src/compiler/copilot-vscode.ts` (if adding `retro.prompt.md`), `src/compiler/global-install.ts`, `tests/unit/templates-retrospective.test.ts`, plus `node dist/cli/index.js sync`.
4. **Frontend Top-Level `Usage` Tab, Live Studio Boundary & Extension Support (`frontend-engineer`):**
   - Exclusive scope: `web/src/types.ts`, `web/src/api.ts`, `web/src/app.ts`, `web/src/mcp-app-entry.ts`, `web/src/components/ContextBar.ts`, `web/src/components/ActivityFeed.ts`, `web/src/components/UsageDashboard.ts`, `web/src/views/Usage.ts`, `web/src/styles/{base.css,views.css,responsive.css,mcp-app-theme.css}`, `extension/src/{scoping.ts,extension.ts}`, `extension/package.json`, `tests/unit/usage-boundary.test.ts`.

### 4.2 Acceptance & QA Verification Criteria
1. **Unit & Integration Tests (`CP0`: `npm run check && npm --prefix extension run check && npm test`):**
   - `tests/unit/usage-breakdown.test.ts`: 100% existing tests continue passing unchanged.
   - `tests/unit/usage-insights.test.ts`:
     - Exact cache savings math (`estimatedCacheSavingsUsd` / `credits`) across Claude, Gemini, Copilot models.
     - Time-series bucketing (`24h` hourly vs `7d`/`30d`/`all` daily), role benchmarks, tool churn & 2-strike detection, context drift handoff compliance, delegation overhead ratio.
     - All 3 new anomaly rules trigger and non-trigger cases.
     - Strict `embed=1` / workspace / IDE / `multiOnly` filtering on `/api/usage/insights` and `/api/usage/retrospective` (no cross-workspace or cross-IDE leakage).
     - Path-containment security test on `/api/retrospectives` (rejects `..` / symlink escapes outside `docs/retrospectives/`).
     - MCP `telemetry { op: "insights" }` and `telemetry { op: "retrospective" }` + `app_get_usage_insights` + `open_studio { view: "usage" }` schema & markdown cap verification.
   - `tests/unit/templates-retrospective.test.ts`:
     - `scaffoldAgentTeam()` includes `skills/session-retrospective/SKILL.md` and compiles cleanly across Antigravity, Claude Code, and Copilot; `node dist/cli/index.js sync --check` exits `0`.
2. **Web Studio & Responsive Build (`CP1`: `npm --prefix web run check && npm --prefix web run build`):**
   - `UsageDashboard.ts` contains zero cross-session window buttons (`24h`/`7d`/`All`) or `renderWindowedView()` logic inside Live Studio.
   - `UsageView` renders cleanly in standalone mode, `embed=1` mode (hiding IDE filter pills, `By IDE Comparison`, and cross-project UI), and `mcpAppMode` (`app_get_usage_insights`).
   - Galaxy Z Fold 7 responsive check across `< 640px` (7-button bottom nav fits cleanly with `>= 44px` tap targets), `640px–1020px` (`1fr 1fr` + hinge gutters), and `>= 1021px` desktop with zero horizontal overflow.
