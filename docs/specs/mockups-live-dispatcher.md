# Spec: Mockups Single-Prompt Integrity, Live Designer HUD & Feedback Dispatcher

- **Items:** `BUG-68` (duplicate pending questions), `S1-188` (`mockup-dispatcher` + `watch_mockup_feedback` + live SSE + canonical rules), `S1-189` (frontend live HUD + instant hot-reload)
- **Rigor Tier:** `standard`
- **Architecture Layer Alignment:** Closed-layer `modular-monolith` (`clients -> server-cli-mcp -> compiler -> board -> templates -> telemetry -> models`, `* -> schema`). All new server coordination lives in `src/server/mockup-feedback-watcher.ts` (`server-cli-mcp`); contracts live in `src/schema/`; UI stays strictly in `web/src/`. Zero new layer edges or forbidden dependencies.

---

## 1. Goal & Non-Goals

**Goals**
1. **`BUG-68`:** Enforce at most **one pending prompt per canonical mockup** (within the same workspace/project), eliminate false `fallbackRequired: true` timeouts when the Studio HTTP server is alive, and dedupe stacked `QuestionCard`s in Mockup Chat.
2. **`S1-188`:** Add blocking MCP tool `watch_mockup_feedback` backed by event-driven HTTP long-poll `POST /api/mockups/feedback/watch`, keep FS watchers alive for headless MCP watchers, detect `controls.json` diffs, speed up active session activity reconciliation (`1.2s`), enrich `MockupAgentActivity` with live thinking/tool/step/dispatcher state, and introduce the canonical `mockup-dispatcher` agent + rules.
3. **`S1-189`:** Show live designer thinking/tool/step progress **concurrently** with open prompts, surface `mockup-dispatcher` state (`Watching for feedback` / `Dispatching @ux-designer`), add a compact Live Designer Thinking & Progress HUD on the preview stage, and hot-reload HTML (`180ms`) and `controls.json` (in-place without iframe teardown).

**Non-Goals**
- Replacing `ask_human` for direct single-round questions or breaking `PROMPT_STATUSES` enum (`pending | answered | canceled | expired`).
- Adding new `CapabilitySchema` enum values that could break pre-restart binaries reading `.agent-team/team.yaml`.
- Exposing raw long-form chain-of-thought or unredacted secrets in `thinkingPreview`.

---

## 2. `BUG-68` — Single Active Prompt per Mockup & MCP Timeout Hardening

### Verified Root Causes
- `src/telemetry/prompt-bridge.ts:475-668` (`createPromptReserved`): always creates a new `pb_<uuid>` and never supersedes existing `pending` prompts targeting the same `mockupId`.
- `src/mcp/server.ts:4597, 4970, 5028`: short probes (`500ms` re-attach, `500ms` chat unread, `1500ms` `POST /api/prompts`) abort while `src/server/http-server.ts:4531-4566` runs `resolveMockupEntryByTarget` + `readMockupChatSummary` + `createPrompt` + `await promptMirrorChain`. Exceeding `1500ms` drops into the offline path (`lines 5141-5155`) returning false `fallbackRequired: true` while the server finishes creating and mirroring the prompt.
- `src/server/http-server.ts:4462-4469`: `GET /api/prompts` omits `mockupId` query forwarding even though `PromptBridge.listPending` (`prompt-bridge.ts:83, 402-413`) supports it.
- `web/src/components/MockupSessionChat.ts:1727-1768, 2442-2519`: merges `serverActivePrompt` + all matching `snapshot.pendingPrompts` and stacks multiple `QuestionCard`s while dock header only reflects `prompts[0]`.

### 2.1 Schema Contract (`src/schema/telemetry.ts`)
Keep `PROMPT_STATUSES = ["pending", "answered", "canceled", "expired"]` unchanged. Add optional fields to `PendingHumanPromptSchema` and `PromptBridgeRecord` (forwarded by `toPendingHumanPrompt`):
```ts
cancelReason: z.string().optional(),
supersededBy: z.string().optional(),
```

### 2.2 Supersede Semantics (`src/telemetry/prompt-bridge.ts`)
1. **Canonical Match Helper (`matchesCanonicalMockup`):** Match existing `pending` record `rec` against `(targetMockupId, targetSlug, workspacePath, projectId)` when:
   - `(rec.mockupId && targetMockupId && rec.mockupId.toLowerCase() === targetMockupId.toLowerCase())` OR `(rec.mockupSlug && targetSlug && rec.mockupSlug.toLowerCase() === targetSlug.toLowerCase())`; **AND**
   - Scope matches: if both specify `workspacePath`, require `pathMatchesRoot(rec.workspacePath, workspacePath) || pathMatchesRoot(workspacePath, rec.workspacePath)`; otherwise require matching normalized `projectId` (never cross-cancel prompts sharing a slug across unrelated workspaces/projects).
2. **Synchronous Atomic Replace inside `createPromptReserved`:**
   - Before inserting the new `record` (zero `await` between cancel and insert):
     - Adjust `MAX_ACTIVE_PROMPTS` capacity check in `createPrompt` (`lines 454-466`) to subtract `willSupersedeCount` so replacing an existing mockup prompt never fails with HTTP `429` at `64/64`.
     - For each superseded `pending` record `prev`:
       - Set `prev.status = "canceled"`, `prev.supersededBy = id`, `prev.cancelReason = "Superseded by newer prompt"`, `prev.resolvedAtMs = createdAtMs`, `prev.resolvedAt = ts`.
       - Call `this.ingestTerminalToolEnd(prev, "canceled", "Superseded by newer prompt " + id)` (include `supersededBy: id` in `payload`).
       - Call `this.notifyWaiters(prev.id)` so blocked `waitForResolution` / HTTP long-polls wake immediately with `status: "canceled"` and `supersededBy: id`.
       - Emit `"change"` event `{ type: "canceled", prompt: toPendingHumanPrompt(prev), mirrorToMockupChat: createOpts?.mirrorToMockupChat ?? true, supersededBy: id }` **before** emitting `{ type: "created", ... }` so `CHAT.jsonl` stays chronological.
   - Return `supersededIds?: string[]` on `CreatePromptResult` (`{ ok: true, prompt, record, supersededIds }`).

### 2.3 HTTP & Activity Handling (`src/server/http-server.ts`)
- `GET /api/prompts` (`lines 4462-4469`): forward `mockupId: url.searchParams.get("mockupId")?.trim() || undefined` to `aggregator.promptBridge.listPending(...)`.
- `POST /api/prompts` (`lines 4567-4572`): return `{ ok: true, prompt: created.prompt, ...(created.supersededIds?.length ? { supersededIds: created.supersededIds } : {}) }`.
- `onPromptChange` (`lines 3791-3822`): when `evType === "canceled"` and `ev.supersededBy` (or `prompt.supersededBy`) is set:
  - Skip `mockupActivity.recordPromptClosed(...)` so the replacement prompt's `waiting` state is never clobbered to `idle`.
  - Mirror a concise system line to `CHAT.jsonl`: `"Superseded previous prompt: ${prompt.title}"` (`dedupeByPromptAndKind: { promptId: prompt.id, kind: "system" }`).

### 2.4 MCP Timeout & Recovery Contract (`src/mcp/server.ts`)
Define explicit constants:
- `ASK_HUMAN_CHAT_PROBE_TIMEOUT_MS = 2_500` (was `500ms`)
- `ASK_HUMAN_REATTACH_TIMEOUT_MS = 4_000` (was `500ms`)
- `ASK_HUMAN_CREATE_TIMEOUT_MS = 8_000` (was `1_500ms`)
- `ASK_HUMAN_RECOVERY_GET_TIMEOUT_MS = 3_000`

Classify fetch errors via `isHttpConnectionOfflineError(err)`: only connection-refused/reset/unreachable errors (`ECONNREFUSED`, `ECONNRESET`, `ENOTFOUND`, `EHOSTUNREACH`, or `fetch` `TypeError` with offline `cause.code`) set `httpOffline = true`. **`TimeoutError` / `AbortError` (when `options.signal` is not aborted) MUST NOT trigger `fallbackRequired: true` or create a local duplicate prompt:**
1. **`chatProbe` timeout:** skip auto-consume fast-path and proceed to `POST /api/prompts` (server still attaches `unreadFeedback`).
2. **`POST /api/prompts` timeout with `mockupId`:** perform one recovery call `GET /api/prompts?mockupId=<encoded>&workspace=<...>&project=<...>`. If a pending prompt for this mockup exists, attach to `waitForHttpPromptLoop`; otherwise return `{ ok: false, status: "timeout", retryable: true, fallbackRequired: false, reason: "Timed out waiting for Agent Studio HTTP server." }` (`isError: true`).
3. **`GET /api/prompts/:id` re-attach timeout:** retry once after `250ms`; if still timing out, return `{ ok: false, status: "timeout", retryable: true, fallbackRequired: false, promptId }`.
4. **Superseded result formatting (`formatResolvedAskHumanResult`):** when `prompt.status === "canceled" && prompt.supersededBy`, return `isError: true` with text `"Prompt superseded by ${prompt.supersededBy}; do not create a duplicate prompt."` and `structuredContent: { ok: false, status: "canceled", superseded: true, supersededBy: prompt.supersededBy, promptId: prompt.id }`.

### 2.5 Frontend Dedupe Contract (`web/src/components/MockupSessionChat.ts`)
In `getMatchingPrompts()` (`lines 1727-1768`):
- Exclude any prompt where `(p.status && p.status !== "pending")` OR `Boolean(p.supersededBy)`.
- Tag matches as `explicit` (`mockupId`/`mockupSlug` exact match) vs `heuristic` (title/summary contains slug/relPath). Prefer explicit over heuristic; within same tier sort newest-first (`Date.parse(b.ts ?? "") - Date.parse(a.ts ?? "")`, tie-break `serverActivePrompt` first).
- Return **at most 1 item** (`[winner]` or `[]`). `reconcilePrompts()` keeps existing disposal loop so superseded cards unmount immediately.

---

## 3. `S1-188` — `mockup-dispatcher`, `watch_mockup_feedback` & Live Activity SSE

### 3.1 Schema Extensions (`src/schema/mockup-chat.ts`)
1. Add `"controls"` to `MockupSseReasonSchema` and optional `controlsMtimeMs?: number` to `MockupSseEventSchema`.
2. Add strictly optional, additive fields to `MockupAgentActivitySchema`:
   ```ts
   export const MockupStepProgressItemSchema = z.object({
     label: z.string().min(1).max(200),
     status: z.enum(["pending", "in_progress", "done", "failed"]),
   });
   export const MockupStepProgressSchema = z.object({
     done: z.number().int().nonnegative(),
     total: z.number().int().nonnegative(),
     activeLabel: z.string().max(200).optional(),
     items: z.array(MockupStepProgressItemSchema).max(12).optional(),
   });
   export const MockupDispatcherStateSchema = z.object({
     state: z.enum(["idle", "watching", "dispatching"]),
     agentId: z.string().min(1),
     agentLabel: z.string().min(1),
     watchId: z.string().optional(),
     sessionId: z.string().optional(),
     ide: IdeSourceSchema.optional(),
     updatedAtMs: z.number().nonnegative(),
     headline: z.string(),
   });
   // Added as optional properties on MockupAgentActivitySchema:
   activeTool: z.string().min(1).max(120).optional(),
   thinkingPreview: z.string().max(200).optional(),
   currentStep: z.string().max(200).optional(),
   stepProgress: MockupStepProgressSchema.optional(),
   dispatcher: MockupDispatcherStateSchema.optional(),
   ```
3. Add feedback watch schemas:
   ```ts
   export const MockupFeedbackTriggerSchema = z.enum([
     "chat_message",
     "feedback_file",
     "prompt_answered",
   ]);
   export const MockupFeedbackEventSchema = z.object({
     id: z.string().min(1),
     trigger: MockupFeedbackTriggerSchema,
     ts: z.string().min(1),
     epochMs: z.number().int().nonnegative(),
     mockupId: z.string().min(1),
     slug: z.string().min(1),
     projectId: z.string().optional(),
     summary: z.string().max(240),
     unreadCount: z.number().int().nonnegative().optional(),
     messages: z.array(MockupChatMessageSchema).max(20).optional(),
     feedbackDelta: z.object({
       path: z.string(), // workspace-relative POSIX path only
       mtimeMs: z.number().nonnegative(),
       tailPreview: z.string().max(2000),
     }).optional(),
     answeredPrompt: z.object({
       promptId: z.string(),
       title: z.string(),
       answerText: z.string().max(8000),
       answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
       agentId: z.string().optional(),
     }).optional(),
     requiresDesignRevision: z.boolean(),
   });
   export const MockupFeedbackWatchRequestSchema = z.object({
     watchId: z.string().trim().min(1).max(120).optional(),
     mockupId: z.string().trim().min(1).max(260).optional(),
     project: z.string().trim().min(1).max(120).optional(),
     workspace: z.string().trim().min(1).max(1024).optional(),
     ide: IdeSourceSchema.optional(),
     sinceEpochMs: z.number().int().nonnegative().optional(),
     cursor: z.string().trim().min(1).max(4096).optional(),
     timeoutSeconds: z.number().min(5).max(1800).default(600),
     waitSeconds: z.number().min(1).max(1800).default(150),
     autoMarkRead: z.boolean().default(true),
     agentId: z.string().trim().min(1).max(120).default("mockup-dispatcher"),
     agentLabel: z.string().trim().min(1).max(120).default("Mockup Dispatcher"),
     sessionId: z.string().trim().min(1).max(256).optional(),
   });
   ```

### 3.2 Feedback Watch Hub (`src/server/mockup-feedback-watcher.ts`) & Endpoint
- **HTTP Endpoint:** `POST /api/mockups/feedback/watch` (Bearer auth + Origin check + `isAuthorizedWorkspaceRoot` returning `403` on unauthorized roots; `404` if explicit `mockupId` does not resolve inside scope; `assertMockupDirSafe` before reading `CHAT.jsonl`/`FEEDBACK.md`).
- **Single HTTP Hold Limit:** Clamp per-request wait to `MAX_HTTP_WAIT_MS = 30_000` (matching `GET /api/prompts/:id?waitMs=`). Include `waitMs?: number` on HTTP body (default `min(waitSeconds * 1000, 30_000)`).
- **Cursor Format:** `mw_<base64url(JSON)>` encoding `{ v: 1, sinceEpochMs: number, seenKeys: string[] }` (latest 64 deterministic keys: `chat:<msgId>`, `fb:<mockupId>:<mtimeMs>`, `ans:<promptId>`). Unknown/malformed cursors return `400`.
- **Event Sources (Zero Extra Polling Timers):**
  1. `POST /api/mockups/chat` (human message appended) -> `hub.emitFeedback({ trigger: "chat_message", ... })`.
  2. `pollMockupChanges` / FS watcher (`feedbackMtimeMs` delta) -> `hub.emitFeedback({ trigger: "feedback_file", ... })`.
  3. `PromptBridge` `"change"` (`evType === "answered"` with `prompt.mockupId`) -> `hub.emitFeedback({ trigger: "prompt_answered", ... })`.
- **Self-Write Suppression:** Server-mirrored `CHAT.jsonl`/`FEEDBACK.md` writes caused by answering a prompt record a short dedupe entry (`mockupId`, `promptId`, `mtimeMs`) inside `MockupFeedbackWatchHub` so one answered prompt produces **1** `prompt_answered` wake rather than 3 redundant wakes (`prompt_answered` + `chat_message` + `feedback_file`).
- **Immediate Pre-Check:** Before blocking, scan scoped mockup entries for unread human `CHAT.jsonl` messages not in `cursor.seenKeys`; if present, return `status: "feedback_ready"` immediately.
- **Response Shape:**
  ```ts
  {
    ok: true,
    status: "feedback_ready" | "pending" | "expired" | "canceled",
    watchId: string,
    cursor: string,
    expiresAt: string,
    events: MockupFeedbackEvent[],
    watchedMockups: Array<{ id: string; slug: string; unreadCount: number }>,
    recommendedAction: "dispatch_ux_designer" | "reattach_watch" | "complete",
  }
  ```
- **Auto-Mark-Read Semantics:** When `autoMarkRead` is `true` and `status === "feedback_ready"`, mark delivered `CHAT.jsonl` messages read via `markMockupChatRead` using `agentId` (`"mockup-dispatcher"`) and emit `notifyMockupChanged(..., ["chat", "activity"])`.
- **Headless Watcher Survival:** In `src/server/http-server.ts`, replace `sseClients.size === 0` early-returns in `attachWatchersForDirs` (`line 2798`), `pollMockupChanges` (`line 3002`), and watcher teardown guards with:
  ```ts
  const hasActiveMockupConsumers = (): boolean =>
    sseClients.size > 0 || feedbackWatchHub.getActiveWaiterCount() > 0;
  ```
  Attach watchers when `POST /api/mockups/feedback/watch` registers its first waiter; tear down cleanly when both `sseClients.size === 0` and `getActiveWaiterCount() === 0` (and on server `close()`).
- **MCP Tool (`watch_mockup_feedback` in `src/mcp/server.ts`):**
  - Mirror `ask_human` slicing: `timeoutSeconds` (default `600`, max `1800`), `waitSeconds` (default `150`, max `1800`), internal HTTP loop using `<= 20_000ms` slices (`pollSig = waitSlice + 5_000ms`), probe timeout `4_000ms`.
  - Checkpoint returns `{ ok: true, status: "pending", watchId, cursor, expiresAt, watchedMockups, recommendedAction: "reattach_watch" }` so the caller re-attaches without duplicating watches.
  - Offline detection follows Section 2.4 (`isHttpConnectionOfflineError`): only truly offline servers return `{ ok: false, status: "unavailable", fallbackRequired: true }`; timeouts stay retryable (`fallbackRequired: false`).
  - Pass `embed` scope (`workspace`, `project`, `ide`) strictly through from args / `options`.

### 3.3 `controls.json` Diffs & Adaptive Live Activity (`http-server.ts` + `mockup-activity.ts`)
1. **`controls.json` Fingerprint (`src/server/http-server.ts:2245-2255, 2534-2575, 3092-3143`):**
   - Add `controlsMtimeMs: number` and `controlsSize: number` to `MockupFingerprint`.
   - Stat `path.join(entry.abs_dir, "controls.json")` via `fs.lstat` (ignoring symlinks/non-files).
   - Diffing `controlsMtimeMs` or `controlsSize` pushes `"controls"` to `reasons` (NOT `"asset"` so iframe doesn't unnecessarily tear down) and includes `controlsMtimeMs` on `MockupSseEvent`.
   - Update `PUT /api/mockups/controls` (`http-server.ts:8607-8618`) to emit `reasons: ["list", "controls"]` with `controlsMtimeMs`.
2. **Adaptive Reconciliation Cadence (`src/server/http-server.ts:2279, 2325, 3180-3192`):**
   - Replace static `MOCKUP_ACTIVITY_RECONCILE_INTERVAL_MS = 5000` with:
     - `MOCKUP_ACTIVITY_RECONCILE_ACTIVE_MS = 1_200` when `hasActiveMockupConsumers()` AND any tracked mockup is active or a fresh session (< 5m) exists.
     - `MOCKUP_ACTIVITY_RECONCILE_IDLE_MS = 5_000` otherwise.
   - Lower `ACTIVE_SNAPSHOT_CACHE_TTL_MS` from `1_500` to `1_000`.
   - In `onPushIngest` (`http-server.ts:3651-3673`), when ingested events contain `thinking_start`, `tool_start`/`tool_end` touching a mockup, or checklist tools (`update_steps`, `TodoWrite`, `manage_todo_list`), schedule a `200ms` debounced `reconcileMockupSessionActivity` pass so Antigravity thinking & step progress stream within ~`400ms`.
3. **Orthogonal Live Fields (`src/server/mockup-activity.ts`):**
   - Add `recordDispatcherState(entries, state)` maintaining a parallel `dispatcherByMockup = new Map<string, MockupDispatcherState>()` merged into `getActivity()` so watching/dispatching never overwrites `@ux-designer`'s `phase`/`headline`. Clear `dispatching` once designer resumes (`working`/`thinking`/`resumed`) or watcher expires/cancels.
   - Extract `activeTool` from `matchedNode.activeTool` or latest running `tool_start`.
   - Extract `thinkingPreview` from `thinking_start` `ev.summary` sanitized via `cleanHumanSummary(..., 200)`.
   - Extract `stepProgress` and `currentStep` from `update_steps` / `TodoWrite` / `manage_todo_list` tool args using existing `sanitizeExecutionSteps` helper in `src/telemetry/types.ts` (capped at `12` items).
   - Update `cloneActivity()` and `computeActivityFingerprint()` to include all 5 new optional fields, and ensure cached snapshot polls never wipe `thinkingPreview` or `stepProgress` when `nodeLastMs <= act.updatedAtMs`.
   - Note: `recordDispatcherState` must only emit SSE when the fingerprinted `dispatcher` state actually changes (no noise).

### 3.4 Canonical Team, Compiler & `/learn` Rules Updates
- **`.agent-team/team.yaml`:** Add `mockup-dispatcher` (`roleType: "specialist"`, `boardRole: "mockup-dispatch"`, `modelTier: "balanced"`, `userInvocable: true`, `capabilities: [read, search, delegate, ask_user, mcp_board, mcp_context_pool]`, `handoffs: [ux-designer, frontend-engineer, orchestrator]`, `promptFile: agents/mockup-dispatcher.md`). Add `mockup-dispatcher` to `orchestrator.handoffs`.
- **`.agent-team/agents/mockup-dispatcher.md` (new):** Strict read-only feedback watcher & dispatcher (never edits `mockup.html`, `src/`, `web/`, or `pipeline/board.json`; never runs shell commands). Blocks on `watch_mockup_feedback` (re-attaching `watchId` + `cursor` on 150s `status: "pending"` checkpoints), deduplicates/triage-summarizes `CHAT.jsonl` / `FEEDBACK.md` / answered prompt revisions, dispatches `ux-designer` respecting IDE nesting rules (Antigravity nested `invoke_subagent`; Claude Code flat 1-level brief return or top-level `claude --agent mockup-dispatcher`; Copilot top-level chat transfer), and finishes cleanly on approval or expiry.
- **`.agent-team/agents/ux-designer.md`:** Document single-active-prompt supersede rule (never stack duplicates), emit `update_steps` progress checkpoints during drafting so the Live Designer HUD updates, and note delegation of multi-round/multi-mockup feedback watching to `mockup-dispatcher`.
- **`.agent-team/agents/orchestrator.md`:** Add `mockup-dispatcher` (`balanced` / `flash`) to roster & routing tables; delegate continuous feedback loops / multi-mockup review waves to `mockup-dispatcher` instead of polling or tying up Coordinator context.
- **`AGENTS.md`:** Update Rule 7 (Mockups Gallery & Feedback Wait) to reference single-active-prompt supersede, `watch_mockup_feedback`, and `mockup-dispatcher`; add a concise canonical **Durable Learnings (`/learn`)** note specifying that verified mockup/dispatcher conventions persist in `AGENTS.md` / quickrefs without secrets and forbid polling loops or duplicate prompt retries.
- **Compiler Parity:**
  - `src/compiler/capabilities.ts`: append `"mcp__agent-studio__watch_mockup_feedback"` under `case "ask_user"` in `mapCapabilitiesToClaudeCode` (Antigravity already sets `inheritMcp = true`; Copilot already maps `mcp_board` to `agent-studio/*`; avoids modifying `CapabilitySchema`).
  - `src/compiler/shared.ts`: update the Mockups Gallery line in `renderSharedTeamRules` to mention single-prompt supersede, `watch_mockup_feedback`, and `mockup-dispatcher`.
  - `src/templates/prompts.ts`: mirror the updated `ux-designer` + `orchestrator` guidance (and add `mockup-dispatcher` only when referenced by blueprints; keep minimal).
  - Run `npx agent-studio sync` after `.agent-team/` & `src/compiler/` edits (never hand-edit generated `.agents/`, `.claude/`, `.github/` outputs).

---

## 4. `S1-189` — Frontend Live Designer Thinking/Progress HUD & Instant Hot-Reload

### 4.1 Concurrent Working Card & Dispatcher Status (`web/src/components/MockupSessionChat.ts`)
- **Remove `prompts.length > 0` suppression** in `renderWorkingCard()` (`line 2109`):
  - Keep hidden when `!effective`, `phase === "idle"`, `phase === "queued"`, or completed card dismissed — **except** when `effective.dispatcher && effective.dispatcher.state !== "idle"`, or when `effective` is actively `thinking | working | resumed` while a prompt is open.
  - Still suppress a redundant `"waiting"` working card when an open `QuestionCard` already represents the wait.
- Render `thinkingPreview` (single concise italic/muted line), `activeTool` (monospace chip), and `stepProgress` (`done/total` slim bar + `activeLabel`) inside `.msc-working-card`.
- Render a compact `.msc-dispatcher-pill` when `effective.dispatcher?.state` is `"watching"` (`"Watching for feedback"`) or `"dispatching"` (`"Dispatching @ux-designer"`), independent of whether a `QuestionCard` is open.
- Include `activeTool`, `thinkingPreview`, `currentStep`, `stepProgress`, and `dispatcher` in `renderKey` (`lines 2125-2136`) so diffs trigger targeted DOM updates without scroll jumps.

### 4.2 Live Designer Thinking & Progress HUD & Instant Hot-Reload (`web/src/views/Mockups.ts`)
- **Reload debounce:** lower `ASSET_RELOAD_DEBOUNCE_MS` (`line 105`) from `400` to `180`.
- **In-place `controls.json` hot-reload:** in `handleMockupSseEvent` (`lines 635-771`), when `ev.reasons.includes("controls")`:
  - Call `refreshGalleryOnly()`, re-run `renderMockupControlsBar(active)`, push the updated config to the live iframe via existing `pushMockupControlsToIframe(...)` (`agent-studio:controls` CustomEvent), and pulse `.is-reloading` (`600ms` transient class cleared cleanly on dispose/timer) **without** reloading `iframe.src` unless `ev.reasons.includes("asset")` is also present.
- **Stage Live HUD (`[data-mockup-live-hud]`):** Insert a compact strip directly beneath `.mockups-stage-head` (above `.mk-controls-bar` and `.iframe-stage`), `role="status" aria-live="polite"`:
  - Hidden when active mockup has no active designer phase (`idle | waiting | queued | completed | updated`) AND `dispatcher?.state` is absent/`"idle"`.
  - Contains:
    1. Phase badge (`Thinking`, `Working`, `Resumed`, `Blocked`, `Stale`) + dot.
    2. `activeTool` monospace chip OR truncated 1-line `thinkingPreview` (`title` holds full <=200-char text).
    3. Slim determinate progress bar (`role="progressbar"`, `aria-valuenow`/`aria-valuemax`) + `done/total` + `activeLabel` when `stepProgress` exists.
    4. Dispatcher chip (`Watching for feedback` / `Dispatching @ux-designer`) when active.
    5. Subtle `.is-reloading` pulse/status flash on hot-reload of `mockup.html`, assets, or `controls.json`.
- **`embed=1` Scoping:** Filter `ev.activity?.ide` and `ev.activity?.dispatcher?.ide` using existing `isIdeAllowedInEmbed(...)` (`Mockups.ts:655`) so embedded IDE panels never leak cross-IDE activity or dispatcher status.

### 4.3 Theme Parity, Accessibility & Three-Tier Responsive Specs (`web/src/styles/views.css`, `web/src/styles/mcp-app-theme.css`)
- **WCAG AA Light + Dark Parity:** Use existing CSS variables (`--panel-2`, `--border-strong`, `--text-strong`, `--muted`, `--sky`, `--thinking`, `--thinking-bg`, `--thinking-border`, `--thinking-text`, `--human-accent`, `--step-active-bg`, `--step-active-dot`, `--step-track-bg`, `--step-failed`). Add explicit `:root[data-theme="light"]` overrides in `mcp-app-theme.css` for `.mk-live-hud`, `.msc-dispatcher-pill`, and phase/reload badges ensuring `>= 4.5:1` text contrast.
- **Reduced Motion & Forced Colors:**
  - `@media (prefers-reduced-motion: reduce)`: disable dot/border pulse animations; swap reload flash to static `"Updated"` label.
  - `@media (forced-colors: active)`: use `Canvas`, `CanvasText`, `Highlight`, `1px solid CanvasText` borders, and solid `Highlight` progress bar fill.
- **Three-Tier Responsive Layout (Galaxy Z Fold 7 + Desktop):**
  - **Desktop (`>= 1021px`):** Single horizontal row (`min-height: 32px`, `max-height: 38px`); inline progress bar (`flex: 0 0 110px`); phase + tool/`thinkingPreview` + progress + dispatcher chip all visible.
  - **Fold 7 Open (`640px – 1020px`):** Preserves existing 2-column `1fr 1fr` `100dvh` split and `@media (horizontal-viewport-segments: 2)` hinge alignment. Via `@container mockups-stage (inline-size < 560px)`, HUD wraps cleanly into max 2 compact rows (row 1: phase + tool/progress; row 2: `thinkingPreview` or dispatcher chip) with zero overflow or clipping.
  - **Fold 7 Cover (`< 640px`, ~360–412px):** Keeps single-screen `100dvh` segmented tab switcher (`Canvas` / `Chat` / `Gallery`). HUD condenses to 1 compact pill row (phase dot + label + `done/total` or `"Watching"` badge; `thinkingPreview` lives inside Chat working card). Respects `env(safe-area-inset-*)`, `scroll-padding-bottom`, and `40–44px` tap targets under `@media (pointer: coarse)`; hides desktop-only hints.

---

## 5. Exclusive File Ownership (Parallel Execution Map)

| Track | Owner | Exclusive Write Scope |
| :--- | :--- | :--- |
| **A (`BUG-68` + `S1-188`)** | `backend-engineer` | `src/schema/telemetry.ts`, `src/schema/mockup-chat.ts`, `src/telemetry/prompt-bridge.ts`, `src/server/mockup-feedback-watcher.ts` *(new)*, `src/server/mockup-activity.ts`, `src/server/http-server.ts`, `src/mcp/server.ts`, `src/compiler/capabilities.ts`, `src/compiler/shared.ts`, `src/templates/prompts.ts`, `AGENTS.md`, `.agent-team/team.yaml`, `.agent-team/agents/mockup-dispatcher.md` *(new)*, `.agent-team/agents/ux-designer.md`, `.agent-team/agents/orchestrator.md`, generated outputs via `npx agent-studio sync`, and backend tests (`tests/unit/prompt-bridge.test.ts`, `tests/unit/mockup-activity.test.ts`, `tests/unit/mockup-chat.test.ts`, `tests/unit/bug62-mcp-hardening.test.ts`, `tests/unit/mockup-feedback-watcher.test.ts` *(new)*, `tests/unit/compiler.test.ts`). |
| **B (`S1-189` + `BUG-68` UI dedupe)** | `frontend-engineer` | `web/src/types.ts`, `web/src/components/MockupSessionChat.ts`, `web/src/views/Mockups.ts`, `web/src/styles/views.css`, `web/src/styles/mcp-app-theme.css`, and frontend tests (`tests/unit/web-mockup-chat.test.ts`, `tests/unit/web-mockups.test.ts`). |

*Mirror rule:* `frontend-engineer` mirrors the exact Section 2.1 / 3.1 optional fields into `web/src/types.ts` immediately so both tracks execute in parallel with zero merge conflicts; `tests/unit/contract-parity.test.ts` validates exact parity during QA.

---

## 6. Test Seams & Verification Checklist

**Primary Test Seams (prior-art test files)**
1. **Prompt supersede & timeout recovery:** `tests/unit/prompt-bridge.test.ts` + `tests/unit/bug62-mcp-hardening.test.ts`
   - Creating prompt B for canonical `mockupId` cancels pending prompt A with `supersededBy: B`, wakes A's waiter immediately, leaves 1 pending prompt, avoids 429 at `64/64`, and never cross-cancels same-slug prompts in another workspace.
   - Slow `POST /api/prompts` (`> 1.5s`, `< 8s`) succeeds with zero `fallbackRequired: true`; simulated timeout triggers `GET /api/prompts?mockupId=...` recovery before returning `retryable: true, fallbackRequired: false`.
   - `onPromptChange` for superseded cancel does not reset `mockupActivity` from `waiting` to `idle`.
2. **Feedback watcher hub & MCP tool:** `tests/unit/mockup-feedback-watcher.test.ts` *(new)* + `tests/unit/mockup-chat.test.ts`
   - Immediate wake on unread `CHAT.jsonl`, on `FEEDBACK.md` disk change (even with `sseClients.size === 0` headless watcher), and on `prompt_answered` (suppressed duplicate mirror wakes -> exactly 1 event).
   - 150s checkpoint returns `status: "pending"` + `watchId` + `cursor`; re-attach resumes without re-delivering seen keys.
   - Security: unauthorized workspace returns `403`, wrong-workspace `mockupId` returns `404`, `feedbackDelta.path` is strictly relative POSIX, symlinked `controls.json` / `FEEDBACK.md` ignored.
3. **Live activity & `controls.json` SSE:** `tests/unit/mockup-activity.test.ts`
   - `controls.json` mtime/size delta emits `reasons: ["controls"]` (without `"asset"`) and updates fingerprint.
   - `activeTool`, `thinkingPreview` (<=200 chars), `stepProgress` (`update_steps`/`TodoWrite`), and orthogonal `dispatcher` state (`watching` / `dispatching`) survive cached snapshot polls and clear correctly.
4. **Compiler & team sync:** `tests/unit/compiler.test.ts`
   - `team.yaml` validates cleanly; `mockup-dispatcher` compiles across Antigravity, Claude Code (`mcp__agent-studio__watch_mockup_feedback`), and Copilot (`agent-studio/*`); `node dist/cli/index.js sync --check` exits 0.
5. **Frontend dedupe, HUD & responsive:** `tests/unit/web-mockup-chat.test.ts` + `tests/unit/web-mockups.test.ts`
   - `getMatchingPrompts()` returns `<= 1` prompt (prefers explicit match over heuristic, excludes `supersededBy`).
   - `renderWorkingCard()` stays visible concurrently with an open `QuestionCard` during `thinking`/`working`/`resumed` or active `dispatcher`.
   - `handleMockupSseEvent` with `reasons: ["controls"]` updates controls bar + posts `agent-studio:controls` without reloading `iframe.src`; `reasons: ["asset"]` debounces at `180ms` and toggles `.is-reloading`.
   - `embed=1` filters cross-IDE `activity`/`dispatcher` events; HUD renders across Desktop, Fold 7 Open, and Fold 7 Cover with light/dark, reduced-motion, and forced-colors styles.

**Checkpoints**
- `CP0`: `npm run check && npm test`
- `CP1`: `npm --prefix web run check && npm --prefix web run build`
- Sync check: `node dist/cli/index.js sync --check`
- Contract parity: `tests/unit/contract-parity.test.ts` passing in `CP0`
