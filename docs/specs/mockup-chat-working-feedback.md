# Live Agent Working Feedback in Mockup Chat — Technical Specification (S1-114)

## 1. Goal & Non-Goals

- **Goal:** Give users continuous, reliable, real-time feedback inside **Mockup Chat** (`#mk-pane-chat` / `MockupSessionChat`) whenever an AI agent is actively working on a mockup (thinking, reading/editing mockup files, running checks, picking up queued notes, or transitioning to `Waiting for reply` / `Done` / `Blocked`), so users can stay in Mockup Chat across multi-turn iterations without switching tabs to Live Studio.
- **Scope:** Works identically across **Antigravity**, **Claude Code**, and **VS Code Copilot**, in both **standalone Web Studio** and **embedded IDE extension (`embed=1`)**, and remains **project-agnostic** (supports `ux-designer`, `frontend-engineer`, `root`, or any custom agent).
- **Non-Goals:**
  - Enabling the Mockups tab in the SEP-1865 MCP App (`app.html`, where `hideMockups: true` stays enforced).
  - Adding a separate mandatory `mockup_status` MCP tool that bloats agent tool schemas (rely primarily on automatic correlation + existing `ask_human` / `telemetry` / `CHAT.jsonl` paths).
  - Hardcoding project-specific agent IDs (`ux-designer`) into backend correlation logic.

---

## 2. Current-State Architecture Map & Root Gaps

### 2.1 Existing Pipeline Components
- **Mockups Discovery & Hydration (`src/server/mockups.ts`):** `scanMockupEntries`, `resolveMockupTarget`, `hydrateMockup`, `discoverMockups`. Computes renderable `mtime` (`.html/.css/.js/.mjs/.svg`) separately from `chat_mtime` / `feedback_mtime`.
- **Mockup Chat Persistence (`src/schema/mockup-chat.ts`, `src/server/mockup-chat.ts`):** Per-mockup `CHAT.jsonl` + `FEEDBACK.md` guarded by `.mockup-chat.lock`; `readMockupChatSummary`, `appendMockupChatMessage`, `markMockupChatRead`, `extractMentionedAgentId`.
- **Prompt Bridge (`src/telemetry/prompt-bridge.ts`, `src/mcp/server.ts`, `extension/src/askHumanTool.ts`):** `PromptBridge` manages `PendingHumanPrompt` (`mockupId`, `mockupSlug`, `sessionId`, `agentId`, `ide`, `status`) and emits `"change"` (`created` | `answered` | `canceled` | `expired`). `executeAskHumanTool` supports `mockupId` + `autoConsumeQueued` (auto-reads unread notes via `GET /api/mockups/chat?unreadOnly=1` + `POST /api/mockups/chat/read`).
- **HTTP & SSE Server (`src/server/http-server.ts`):**
  - `GET /api/mockups`, `GET /api/mockups/chat`, `POST /api/mockups/chat`, `POST /api/mockups/chat/read`, `POST /api/feedback`.
  - `GET /api/stream` maintains `sseClients`, emits `event: state` (`pushStateToClient`) and `event: mockup` (`emitMockupSseEvent`, `notifyMockupChanged`, `pollMockupChanges` with `fs.watch` + `SSE_HEARTBEAT_MS = 1500`).
  - `onPromptChange` mirrors `PromptBridge` events to `CHAT.jsonl` + `notifyMockupChanged(entry.id, ["chat", "prompt"])`.
- **Telemetry Correlation (`src/telemetry/index.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/push-bus.ts`, adapters):**
  - `TelemetryAggregator` fuses `PushBus` + `AntigravityAdapter` + `ClaudeCodeAdapter` + `CopilotVSCodeAdapter`.
  - `buildSessionSnapshot` outputs `RichAgentNode` (`status`: `THINKING | WORKING | WAITING | BLOCKED | DONE | IDLE`, `activeTool`, `thinkingSince`, `lastEventAt`, `action`, `recentActions`, `waitingReason`).
- **Web UI (`web/src/app.ts`, `web/src/api.ts`, `web/src/types.ts`, `web/src/views/Mockups.ts`, `web/src/components/MockupSessionChat.ts`):**
  - `StudioStreamClient` receives `event: state` (for `App.selectedSessionId` only) and `event: mockup`.
  - `MockupsView` manages gallery sidebar, iframe preview + auto-reload, element pin mode, and embeds `MockupSessionChat`.

### 2.2 Identified Gaps Blocking Reliable Working Feedback
1. **Target Status Shadowing Bug (`web/src/components/MockupSessionChat.ts:686-708`):** `getScopedTargets()` inserts `availableTargets` (`source: "chat_history"`, `status: undefined`) into `map`, then checks `if (!map.has(key))` when iterating `this.snapshot.agents`, discarding live `WORKING`/`THINKING` statuses.
2. **Passive Sessions Missing in `collectAvailableMockupTargets` (`src/server/http-server.ts:1238-1292`):** Only `aggregator.pushBus.discoverPushSessions()` is queried; passive Antigravity, Claude Code, and VS Code Copilot sessions and per-agent snapshot statuses are omitted.
3. **Single-Session `App` Coupling:** `App.handleIncomingSnapshot` only streams `event: state` for `App.selectedSessionId`. If Mockup Chat is bound to a different active session (e.g., opened via `?tab=mockups&mockup=<slug>`), `this.snapshot` never reflects the mockup's agent.
4. **Post-Answer / Post-Pickup Blind Spot:** When a user answers `ask_human` (or `ask_human` auto-consumes queued notes via `/api/mockups/chat/read`), the `QuestionCard` disappears immediately while passive IDE logs can take 1–5s to show the agent's next row—causing status to flash back to `"Queued for next turn"`.
5. **Subagent vs. Root Attribution & Antigravity Child Discovery (`src/telemetry/adapters/antigravity.ts`):**
   - `AntigravityAdapter.discoverSessions()` (`src/telemetry/adapters/antigravity.ts:725-785`) skips `childIds` without propagating child `mtimeMs` and active `tailStatus` (`WORKING`/`THINKING`/`WAITING`) up to the parent `DiscoveredSession` (unlike `ClaudeCodeAdapter`, which already takes `Math.max(main, subagents)` mtime). Without this, `isSnapshotCacheValid` sees unchanged parent `mtimeMs` while a child `ux-designer` subagent edits `mockup.html`!
   - Also, if `ask_human` omits `agentId` (defaulting to `"root"`) while a spawned subagent works on the mockup, checking only `agentId === "root"` misses the working child.
6. **Minimal Header-Only Feedback UI:** `.msc-status` is a single small pill in `.msc-header-top` with no live activity banner, phase/tool progress, elapsed timer, preview-updated chip, completion cue, or Cover `Chat` tab activity indicator.
7. **VS Code Extension Parity Gap (`extension/src/askHumanTool.ts`, `extension/package.json`):** `agent_studio_ask_human` does not yet expose `mockupId` or `autoConsumeQueued`.

---

## 3. Contracts & Schemas

### 3.1 `MockupAgentActivity` & SSE Extensions (`src/schema/mockup-chat.ts` & `web/src/types.ts`)

```ts
export const MockupActivityStateSchema = z.enum([
  "working",
  "thinking",
  "waiting",
  "waiting_approval",
  "blocked",
  "done",
  "idle",
]);
export type MockupActivityState = z.infer<typeof MockupActivityStateSchema>;

export const MockupActivityPhaseSchema = z.enum([
  "starting",
  "thinking",
  "editing_mockup",
  "running_tool",
  "waiting_reply",
  "waiting_approval",
  "blocked",
  "done",
  "idle",
]);
export type MockupActivityPhase = z.infer<typeof MockupActivityPhaseSchema>;

export const MockupActivityStepSchema = z.object({
  ts: z.string(),
  epochMs: z.number().int().nonnegative(),
  label: z.string().min(1).max(160),
  kind: z.enum(["thinking", "tool", "asset", "prompt", "status"]),
});
export type MockupActivityStep = z.infer<typeof MockupActivityStepSchema>;

export const MockupAgentActivitySchema = z.object({
  mockupId: z.string().min(1).max(260),
  slug: z.string().min(1).max(160),
  state: MockupActivityStateSchema,
  phase: MockupActivityPhaseSchema,
  agentId: z.string().min(1).max(120).optional(),
  agentLabel: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  ide: IdeSourceSchema.optional(),
  detail: z.string().max(200).optional(),
  activeTool: z.string().max(120).optional(),
  startedAtMs: z.number().int().nonnegative().optional(),
  updatedAtMs: z.number().int().nonnegative(),
  completedAtMs: z.number().int().nonnegative().optional(),
  lastAssetUpdatedAtMs: z.number().int().nonnegative().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  recentSteps: z.array(MockupActivityStepSchema).max(5).optional(),
  source: z.enum([
    "prompt_bridge",
    "prompt_answer",
    "queued_pickup",
    "telemetry_mockup",
    "telemetry_session",
    "asset_watch",
    "idle",
  ]),
});
export type MockupAgentActivity = z.infer<typeof MockupAgentActivitySchema>;
```

- **Extend `MockupSseReason`:** `"asset" | "chat" | "feedback" | "prompt" | "list" | "activity"`.
- **Extend `MockupSseEvent`:** add optional `activity?: MockupAgentActivity`.
- **Extend `MockupChatMarkReadSchema`:** add optional `sessionId?: string` and `ide?: IdeSource`.
- **Extend `MockupChatTarget`:** add optional `activeTool?: string`, `action?: string`, `updatedAtMs?: number`.
- **Extend REST payloads:**
  - `GET /api/mockups`: `selected.activity?: MockupAgentActivity | null` and per-list-item `activity?: MockupAgentActivity | null` (lightweight summary for gallery sidebar indicators).
  - `GET /api/mockups/chat`: add `activity: MockupAgentActivity` alongside `mockup`, `messages`, `unreadCount`, `activePrompt`, `availableTargets`.
  - `POST /api/mockups/chat` (`201` response): add `activity?: MockupAgentActivity` (populated immediately when `delivery === "answered_prompt"` or bound session is active).

---

## 4. Backend Correlation, Signal Sources & Lifecycle (`src/server/mockup-activity.ts`)

### 4.1 Signal Sources & Automatic vs. Explicit Progress
- **Primary Architecture (Automatic Zero-Friction Correlation):** Do not require agents to call extra status tools. Correlate automatically across all 3 IDEs from `PromptBridge`, `/api/mockups/chat/read`, `TelemetryAggregator` snapshots (passive + `PushBus`), and `pollMockupChanges` asset mtimes.
- **Optional Lightweight Explicit Hint:** Support optional `payload.mockupId` + `payload.phase` on the existing `telemetry { op: "emit" }` MCP tool so agents wishing to announce a custom milestone can do so without adding a new MCP tool.

### 4.2 `MockupWorkIntentStore` (Grace & Streak Tracking)
Maintain a bounded in-memory map (`MAX_TRACKED_MOCKUPS = 200`) keyed by canonical `entry.id`:
- **On `PromptBridge.answerPrompt` (when `prompt.mockupId` is set):** Record `phase: "starting"`, `state: "thinking"`, `detail: "Received your reply — thinking…"`, `startedAtMs: now`, `graceExpiresAtMs: now + 20_000`, `source: "prompt_answer"`, capturing `agentId`, `agentLabel`, `sessionId`, `ide`, `workspacePath`, `projectId`.
- **On `POST /api/mockups/chat/read` (when `markedCount > 0` and `agentId` is set):** Record `phase: "starting"`, `state: "thinking"`, `detail: "Picked up your notes — starting work…"`, `startedAtMs: now`, `graceExpiresAtMs: now + 20_000`, `source: "queued_pickup"`. (Update `src/mcp/server.ts` to pass `sessionId` and `ide` in the `/api/mockups/chat/read` POST body.)
- **On `pollMockupChanges` (`reasons.includes("asset")`):** Record `lastAssetUpdatedAtMs = Math.round(fp.assetMtimeMs)` and append an `"asset"` step (`"Updated mockup files"`) to the streak's `recentSteps`.
- **Streak & Completion Retention:** Track continuous work `streakStartedAtMs` across `thinking -> running_tool -> editing_mockup` flips so the elapsed timer never resets mid-turn. Retain terminal `"done"` metadata for `COMPLETED_RETENTION_MS = 120_000` (2 minutes) and sweep expired entries alongside `PromptBridge`/SSE teardown.

### 4.3 Multi-IDE Telemetry Correlator (`correlateMockupActivity`)
Given `(entry, scope: { workspace?: string; ide?: string; project?: string }, context: { chatSummary, activePrompts, sessions, getSnapshot })`:
1. **Scoped Session Discovery:** Filter candidate sessions strictly by `workspace` (`pathMatchesRoot`) and `ide` (when `ide` is not `"all"`). Inspect only:
   - The mockup's bound session (`activePrompt?.sessionId ?? intent?.sessionId ?? chatSummary.lastSessionId`), **and**
   - Up to 3 newest active/recent workspace sessions (`status` in `WORKING | THINKING | WAITING | BLOCKED` or `mtimeMs >= now - 60_000`).
   - Use `TelemetryAggregator.getCachedOrFreshSnapshot(sess, filter)` (reusing `isSnapshotCacheValid`) so unchanged sessions hit cache in O(1).
2. **Matching Precedence (Project-Agnostic):**
   1. **Active `PromptBridge` prompt (`status === "pending"`):** Return `state: "waiting"`, `phase: "waiting_reply"`, `source: "prompt_bridge"`.
   2. **Mockup-Referencing Active Agent:** Find any `nodeType === "agent"` node in candidate snapshots whose `status` is `WORKING | THINKING | BLOCKED` AND whose open tool call / recent turn events satisfy `referencesMockup(ev, entry)` — inspecting `ev.payload?.mockupId`, `ev.payload?.args` / `input` / `toolInput` / `toolArgs` (because `summarizeToolCall` strips directory prefixes with `formatShortFile`), and `ev.summary` against `entry.id`, `entry.rel_path`, `entry.abs_dir`, or `<slug>/`. Maps `fs_edit` tools touching mockup files to `phase: "editing_mockup"` (e.g. `Editing mockup.html`), other tools to `running_tool`, `THINKING` to `thinking`, `BLOCKED` to `blocked` (`source: "telemetry_mockup"`).
   - **Antigravity Subagent Discovery Fix (`src/telemetry/adapters/antigravity.ts`):** Update `AntigravityAdapter.discoverSessions()` to propagate `max(parent.mtimeMs, child.mtimeMs)` and active child `tailStatus` (`WORKING`/`THINKING`/`BLOCKED` when parent is waiting/idle) onto the top-level parent `DiscoveredSession` so `isSnapshotCacheValid` and `discoverSessions` immediately reflect live child subagent work.
   3. **Bound Agent on Bound Session (plus Root->Child Delegation):** Look up `boundAgentId` (matching exact ID, `-N` suffix, or label) in `boundSession`. If `boundAgentId === rootId` and `root` is waiting on an active child subagent (`parentAgentId === rootId` with `WORKING | THINKING | BLOCKED`), follow the active child subagent (`source: "telemetry_session"`).
      - If matched agent has `status === "WAITING"` with `waitingReason === "tool_approval"`, return `state: "waiting_approval"`, `phase: "waiting_approval"`, `detail: "Needs tool approval in IDE"`.
   4. **Active Grace Intent:** If no active telemetry override and `now < intent.graceExpiresAtMs` (and no `DONE`/`assistant_turn_end` event occurred after `intent.startedAtMs`), return the grace intent (`state: "thinking"`, `phase: "starting"`).
   5. **Recent Completion (`done`):** If a turn/work streak for this mockup transitioned to `DONE` within `COMPLETED_RETENTION_MS` (or `lastAssetUpdatedAtMs >= streakStartedAtMs` and agent finished within 120s), return `state: "done"`, `phase: "done"`, `completedAtMs`, `detail: lastAssetUpdatedAtMs >= streakStartedAtMs ? "Finished · Mockup updated" : "Finished working"`.
   6. **Idle Fallback:** Return `state: "idle"`, `phase: "idle"`, `source: "idle"`.

### 4.4 SSE `event: mockup` Scoping & Lifecycle (`src/server/http-server.ts`)
- **Zero-Client Fast Path:** When `sseClients.size === 0`, run zero watchers and zero activity correlation polls.
- **Scoped Emit (`emitMockupSseEvent`):** Enforce `client.workspace`, `client.project`, **and `client.ide`**. If `client.ide` is set (`!== "all"`) and `event.activity?.ide` belongs to a different IDE (`!== "mcp"` and `!== client.ide`), strip `activity` from the frame (or drop the event when `reasons` is `["activity"]` only).
- **Triggers & Dedupe:** Re-evaluate mockup activities on `PromptBridge.on("change")`, `POST /api/mockups/chat/read`, `PushBus.on("ingest")` (150ms debounced), `pollMockupChanges` (`asset`), and `heartbeatTimer` (`1500ms`, guarded by `mockupActivityInFlight`). Emit `event: mockup` (`reasons: ["activity"]`) only when the non-volatile activity fingerprint changes. Clear all intent maps and `lastEmittedActivityHash` in `teardownMockupWatchers()` and `server.close()`.

---

## 5. Frontend State Machine & Responsive UI (`web/`)

### 5.1 State Machine (`web/src/state/mockupActivity.ts` + `web/src/components/MockupSessionChat.ts`)
1. **Priority Order:** `offline` -> `waiting` (inline `QuestionCard` active) -> `blocked` -> `waiting_approval` -> `working` / `thinking` (server `activity` OR live `snapshot.agents` fallback OR local `sending` state) -> `done` (recent completion, dismissible or cleared on next send) -> `queued` / `idle`.
2. **Fix `getScopedTargets()` (`MockupSessionChat.ts`):** Overlay live `status`, `activeTool`, and `sessionId` from `this.snapshot.agents` and `this.sessions` onto existing `availableTargets` entries instead of skipping `if (!map.has(key))`.
3. **Decoupled from `App.selectedSessionId`:** `MockupsView.handleMockupSseEvent(ev)` updates gallery item dots for any mockup matching `ev.mockupId`/`ev.slug` and forwards `ev.activity` directly into `sessionChat.applyServerActivity(ev.activity)` without forcing extra HTTP fetches when `reasons` is solely `["activity"]`.

### 5.2 UI Placement, Elapsed Timer & Controls
- **Docked Live Activity Banner (`.msc-activity-banner`):** Placed inside `.msc-shell` as a `flex-shrink: 0` bar directly **above `.msc-composer`** (below `.msc-stream`).
  - Stays pinned and visible even if the user scrolls up through `CHAT.jsonl` history or `FEEDBACK.md`; `hidden` (`0px`) when `state === "idle"` or `state === "waiting"`.
  - **Working / Thinking layout:** Top animated `.scan-track` hairline, pulsing state dot, agent label (`@ux-designer` / `UX Designer`), phase badge (`THINKING`, `EDITING`, `TOOL`), live `tabular-nums` elapsed timer (`0:18`, driven by a `1000ms` interval active **only** while `state` is `working | thinking` and cleared on `dispose()` / exit), concise single-line `detail` (`Editing mockup.html`), optional compact collapsible `<details>` / 2–3 recent steps chip row, and inline `"Preview updated"` pill when `lastAssetUpdatedAtMs >= startedAtMs`.
  - **Done layout:** Calm emerald check indicator, `"<Agent> finished (in 24s)"`, `"Mockup updated"` pill, `"Reload preview"` button when `autoReload === false`, `"View preview"` button on Cover (`< 640px`), and dismiss `×` button (`min-block-size: 44px` on `pointer: coarse`).
  - **Blocked / Approval layout:** Amber/rose warning bar showing `detail` (`Needs tool approval in IDE` / blocker reason) so the user knows why work paused.
- **Z Fold 7 Three-Tier & Container Ergonomics:**
  - **Cover (`< 640px`):** `#mk-tab-chat` shows `[data-msc-tab-activity-dot]` (`is-working` / `is-waiting` / `is-done`) alongside unread count so users inspecting `Canvas` immediately see when work finishes or needs reply.
  - **Unfolded (`640px–1020px`) & Desktop (`>= 1021px`):** `@container mockups-chat (inline-size < 360px)` wraps agent badge and elapsed timer cleanly without horizontal overflow.
  - **Accessibility & Theming:** Announce **only coarse semantic transitions** (`working/thinking`, `waiting`, `done`, `blocked`, `waiting_approval`) via `[data-mockups-live]` (`aria-live="polite"`); **never** put `aria-live` on the 1s timer or individual tool ticks. Support `:root[data-theme="light"]`, `@media (forced-colors: active)`, and `@media (prefers-reduced-motion: reduce)`.

---

## 6. Exclusive Parallel File Ownership

- **`backend-engineer` (`src/`, `extension/`, `tests/`):**
  - New: `src/server/mockup-activity.ts`, `tests/unit/mockup-activity.test.ts`
  - Modified: `src/schema/mockup-chat.ts`, `src/telemetry/index.ts`, `src/telemetry/adapters/antigravity.ts`, `src/server/mockups.ts`, `src/server/http-server.ts`, `src/mcp/server.ts`, `extension/package.json`, `extension/src/askHumanTool.ts`, `tests/unit/extension.test.ts`, `tests/unit/telemetry.test.ts`
- **`frontend-engineer` (`web/` + web unit tests):**
  - New: `web/src/state/mockupActivity.ts`, `tests/unit/web-mockup-activity.test.ts`
  - Modified: `web/src/types.ts`, `web/src/api.ts`, `web/src/views/Mockups.ts`, `web/src/components/MockupSessionChat.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`

---

## 7. Open Product / UX Choices (Confirm via `ask_human` Only If Ambiguous)

1. **Activity Detail Level in Mockup Chat:**
   - *Option A (Recommended):* Compact docked banner above the composer showing Agent + Phase + current tool/file + elapsed timer + collapsible 2–3 recent steps.
   - *Option B:* Append each tool step directly as bubbles in the chat timeline.
2. **Completion & Preview Refresh Cue:**
   - *Option A (Recommended):* Keep auto-reload ON and show a calm dismissible `"Done · Mockup updated"` banner (with `"View preview"` shortcut on Cover screen; never steal focus or force-switch tabs while typing).
   - *Option B:* Transient 5s toast only, or auto-switch Cover screen to `Canvas` when finished.

---

## 8. Verification Checklist

1. **Backend Unit & SSE Integration (`tests/unit/mockup-activity.test.ts`, `tests/unit/mockup-chat.test.ts`, `tests/unit/extension.test.ts`):**
   - `correlateMockupActivity` resolves active `WORKING`/`THINKING`/`BLOCKED`/`WAITING`/`DONE` across Antigravity, Claude Code, and VS Code Copilot (including Antigravity child conversation `mtimeMs`/`tailStatus` propagation, spawned subagent root->child resolution, and `ev.payload.{args,input,toolInput,toolArgs}` file-path mockup matching without hardcoded role names).
   - Post-answer (`POST /api/mockups/chat` / `POST /api/prompts/:id/answer`) and post-pickup (`POST /api/mockups/chat/read`) grace windows keep `state: "thinking"` active until telemetry takes over or grace expires.
   - `GET /api/mockups/chat` `availableTargets` merges live passive + PushBus statuses accurately.
   - `event: mockup` pushes `reasons: ["activity"]` on state/phase changes and strips/filters `activity` strictly by `client.workspace`, `client.project`, and `client.ide` (`embed=1`).
   - `server.close()` and SSE disconnect leave zero active timers/watchers/maps.
   - VS Code extension `agent_studio_ask_human` forwards `mockupId` and `autoConsumeQueued`.
2. **Frontend State & Responsive UI (`tests/unit/web-mockup-activity.test.ts`):**
   - Priority state machine (`offline > waiting > blocked > waiting_approval > working/thinking > done > idle`), `getScopedTargets()` status preservation, timer start/stop hygiene, and coarse-only `aria-live` transition strings.
   - Visual/responsive verification across Cover (`390px`), Z Fold 7 Unfolded (`780px`), Desktop (`1280px`), light theme, `forced-colors: active`, and `prefers-reduced-motion: reduce`.
3. **Required Checkpoints:**
   - `CP0`: `npm run check && npm --prefix extension run check && npm test`
   - `CP1`: `npm --prefix web run check && npm --prefix web run build`
   - `node dist/cli/index.js sync --check`
