# Technical Specification: Enhanced Multi-Agent Timeline & Bidirectional Sync

- **Board Item:** `S1-144` (follows approved UX prototype `S1-143`)
- **Status:** Design Specification (`design` -> `dev`)
- **Approved Interactive Prototype:** [mockup.html](file:///d:/Work/Personal/AgentVisualizer/docs/mockups/timeline-enhancement/mockup.html)

---

## 1. Goal & Non-Goals

### Goal
Upgrade Agent Studio's session timeline inside `LiveStudioView` (`web/src/views/LiveStudio.ts`) from a flat 160-tick event-index scrubber into an expandable **Multi-Agent Swimlane Drawer**, **Upgraded Compact Scrubber Bar**, and **Collapsible Mini-Pill** that enable developers to diagnose parallel execution, stalls (`>15s` idle breaks), errors, prompts, and parent-child handoffs across up to `MAX_EVENTS_PER_SESSION = 2000` events smoothly (`<16ms` per scrubbed frame).

The architecture establishes:
1. **Scoped, Eviction-Aware Backend Contracts:** Hardened workspace/IDE authorization in `GET /api/event-body` / `TelemetryAggregator.getEventBody()`, guaranteed `EventBodyStore` population for stripped `thinking_start` events, and `eventWindow` eviction metadata + deterministic `2,000`-event tail enforcement in `PushBus` and `buildSessionSnapshot()`.
2. **Pure Derived Timeline Engine (`web/src/state/timelineModel.ts`):** Zero-DOM memoized computation of per-agent state spans, priority non-drop pins + 160-bin routine density bands, parent->child handoff arcs, `Event-Index` vs `Wall-Clock` (`>15s` compressed break dividers) coordinate mapping with `O(log N)` pointer lookup, zoom/pan viewport math, dwell-capped playback timing, and search/kind filtering.
3. **Incremental Replay & `rAF` Coalescing:** Eliminating redundant per-frame `buildSnapshot()` calls and coalescing drag/scrub updates via `requestAnimationFrame` + checkpoint memoization in `web/src/state/snapshot.ts`.
4. **`event.id`-Anchored Replay & Bidirectional Sync:** Resilient cursor anchoring across ring-buffer shifts and Antigravity spawn-ID refinements, passive crosshair sync (`highlightedEventId`) vs explicit `"Scrub to here"` seeking across `ActivityFeed`, `PayloadInspector`, `BehindResponseDrawer`, and `TopologySvg`, plus lazy `/api/event-body` hydration in `PayloadInspector`.
5. **Three-Tier Foldable, Embed & WCAG AA Compliance:** Dynamic `--timeline-deck-h` layout clearing across Desktop (`>=1021px`), Galaxy Z Fold 7 Open (`640–1020px`, `horizontal-viewport-segments: 2`), Galaxy Z Fold 7 Cover (`<640px`), `embed=1`, and `mcpAppMode`, with non-hijacking keyboard shortcuts, `prefers-reduced-motion`, and `forced-colors: active`.

### Non-Goals
- Does **not** alter `UsageDashboard` (`web/src/components/UsageDashboard.ts`) aggregate time-bucket charts (`usage` view stays distinct).
- Does **not** remove `MAX_EVENTS_PER_SESSION = 2000` or stream unbounded historical session logs into browser memory.
- Does **not** break or alter the public `buildSnapshot(events, cursorIndex, baseSnapshot)` signature used by existing tests.
- Does **not** introduce external CDN assets, third-party chart libraries, or unsafe inline script/CSP violations.

---

## 2. Architecture & Module Boundaries

- **`src/telemetry/body-store.ts`, `src/telemetry/index.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/push-bus.ts`, `src/server/http-server.ts`:**
  Own bounded full-body storage (`EventBodyStore`), scope-checked body retrieval (`getEventBody`), `MAX_EVENTS_PER_SESSION = 2000` ring-buffer eviction counters, and `eventWindow` snapshot metadata.
- **`web/src/state/timelineModel.ts` (New, pure TS, zero DOM):**
  Owns derived lane/span/pin/arc models, `Event-Index` <-> `Wall-Clock` projections, binary-search lookup, dwell-capped play delay math, and filter/search indexing. Independently unit-testable under `node --test`.
- **`web/src/state/snapshot.ts`:**
  Retains `buildSnapshot()` unchanged for callers while exporting `createSnapshotMemoizer()` for checkpointed/cached cursor evaluation across 2,000 events.
- **`web/src/components/TimelineSwimlaneDrawer.ts` (New) & `web/src/components/TimelineScrubber.ts`:**
  `TimelineScrubber` owns `.timeline-deck` chrome (Notice Banner, Collapsible Mini-Pill, Compact Scrubber Bar, Play scheduler, scoped keyboard handler) and composes `TimelineSwimlaneDrawer` (toolbar, overview minimap brush, collapsible agent swimlanes, handoff SVG overlay, break dividers, playhead & passive crosshair).
- **`web/src/views/LiveStudio.ts`, `web/src/components/ActivityFeed.ts`, `web/src/components/PayloadInspector.ts`, `web/src/components/BehindResponseDrawer.ts`, `web/src/components/TopologySvg.ts`:**
  Coordinate passive crosshair highlighting vs explicit `"Scrub to here"` seeking, `rAF` replay coalescing, and lazy body hydration without coupling DOM components directly to each other.

---

## 3. Data & Backend Contracts

### 3.1 Existing Baseline Verified (`EventBodyStore`, `/api/event-body`, `app_get_event_body`)
- **`EventBodyStore` (`src/telemetry/body-store.ts`):** Already enforces `MAX_BODY_BYTES = 524_288` (512 KB UTF-8 boundary-safe truncation via `truncateUtf8Clean`), `MAX_ENTRIES = 500`, `MAX_TOTAL_BYTES = 33_554_432` (32 MB total), secret redaction (`redactSecrets`), and Map insertion-order LRU refresh on `get()`.
- **HTTP & MCP App Endpoints:**
  - `GET /api/event-body?session=<id>&event=<id>[&ide=...&project=...&workspace=...]` (`src/server/http-server.ts:3681`)
  - MCP tool `app_get_event_body` (`executeAppGetEventBodyTool` in `src/mcp/server.ts:2845`)
  - Web client `fetchEventBody()` (`web/src/api.ts:1582`), routing automatically to `app_get_event_body` when `isMcpAppTransportActive()` is true.
  - Success response: `200 { ok: true, sessionId, eventId, body, truncated, byteLength }`.
  - Missing/evicted response: `404 { ok: false, error: "Event body not found" }`.

### 3.2 Required Backend Hardening & Contract Additions

#### A. Scope Enforcement in `TelemetryAggregator.getEventBody()` (`src/telemetry/index.ts:1441`)
Currently, `getEventBody()` returns `this.bodyStore.get(sessionId, eventId)` at line 1451 **before** validating whether `sessionId` belongs to `params.workspace`, `params.ide`, or `params.project`. In multi-workspace or `embed=1` mode, a cached hit in the shared `defaultEventBodyStore` could leak across scoped workspaces if `sessionId` is guessed.

**Contract:**
1. Before returning any `bodyStore` hit (or re-parsing transcripts), when any of `params.workspace`, `params.ide` (non-`"all"`), or `params.project` (non-`"all"`) is supplied:
   - Resolve session ownership using `discoverSessions({ ide: params.ide, project: params.project, workspace: params.workspace, limit: 200 })` or cached snapshot / `pushBus` metadata for `sessionId`.
   - Enforce `pathMatchesRoot` (for `workspace`), IDE match (for `ide`, allowing `"mcp"` when paired with matching workspace), and project match (for `project`).
   - If the session does not belong to the requested scope, return `null` (server returns HTTP `404 { ok: false, error: "Event body not found" }`; HTTP route continues returning `403` if `wsParam` fails `isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)`).
2. In `http-server.ts`, when `options.extraWorkspaces` / embedded workspace scope restricts allowed roots, validate that the resolved session's `workspacePath` is also authorized by `isAuthorizedWorkspaceRoot` if `wsParam` was omitted.

#### B. Guaranteed `thinking_start` Body Capture (`src/telemetry/normalizer.ts`, adapters, `push-bus.ts`)
`normalizer.ts:50, 1509-1532` strips inline `payload.body` from `thinking_start` events beyond `MAX_THINKING_INLINE_EVENTS = 200` and sets `ev.bodyTruncated = true` + `ev.bodyLength`.

**Contract:**
- Every adapter (`antigravity.ts`, `claude-code.ts`, `copilot-vscode.ts`) and `PushBus.ingest()` (`push-bus.ts:1482-1493`) must pass `onFullBody(ev.id, safeFullBody)` / `this.bodyStore.set(...)` whenever a `thinking_start` event carries a non-empty `body`/`reasoningText` — even when `inlineBody` fit under the per-event inline threshold — so scrubbing to older `thinking_start` events (`>200` events ago) reliably hydrates via `/api/event-body`.
- Note: If `EventBodyStore` (`MAX_ENTRIES = 500`) evicted an older hook-only event with no passive transcript backing, `/api/event-body` returns `404` and the UI falls back cleanly to `ev.summary` + `"Full body evicted from 500-entry server cache"`.

#### C. Ring-Buffer Cap & `eventWindow` Metadata (`src/telemetry/push-bus.ts`, `src/telemetry/normalizer.ts`, `web/src/types.ts`)
Currently `PushBus` enforces `MAX_EVENTS_PER_SESSION = 2000` via FIFO `list.shift()` (`push-bus.ts:709, 1499`), while `buildSessionSnapshot()` does not track evicted counts or cap passive+push merges at `2000`.

**Contract:**
Add optional `eventWindow` metadata to `RichSessionSnapshot` (`src/telemetry/normalizer.ts`) and `SessionSnapshot` (`web/src/types.ts`):

```ts
export interface SessionEventWindow {
  cap: number;                 // MAX_EVENTS_PER_SESSION (2000)
  retainedCount: number;       // events.length in snapshot
  evictedCount: number;        // cumulative events dropped before oldest retained event
  oldestEventId?: string;      // events[0]?.id when retainedCount > 0
}
```

- `PushBus` tracks `private readonly evictedCounts = new Map<string, number>()` (incremented on every `list.shift()` and cleared on session removal), exposed via `getSessionEvictionMeta(sessionId): { evictedCount: number }`.
- `buildSessionSnapshot(rawEvents, opts)` receives optional `evictedBeforeSlice?: number`. If merged/deduped `events.length > MAX_EVENTS_PER_SESSION` (2000), slice the latest `2000` events (`events.slice(-MAX_EVENTS_PER_SESSION)`) and record `evictedCount = (opts.evictedBeforeSlice ?? 0) + droppedFromMerge`.
- Note on `thinking_start` stripping order: inline `MAX_THINKING_INLINE_EVENTS = 200` stripping runs **after** slicing to the 2,000-event window.

#### D. `event.id` Stability & Optimistic Spawn Refinement
- All adapters (`antigravity.ts`, `claude-code.ts`, `copilot-vscode.ts`) and `PushBus` mint IDs deterministically via `computeDeterministicEventId()` (`src/telemetry/types.ts:647`).
- **Known Edge Case (`antigravity.ts:1476`):** An optimistic `subagent_spawn` event initially lacks `resolvedChildId`; once `CREATED_SUBAGENT_RE` matches, `antigravity.ts` mutates `spawnEvent.toolCallId` to `${toolCallId}:${resolvedChildId}` and recomputes `spawnEvent.id`.
- **Contract:** The client anchors paused cursors primarily by `event.id`, plus secondary `cursorAnchorMeta`:
  ```ts
  export interface CursorAnchorMeta {
    id: string;
    epoch: number;
    agentId: string;
    kind: NormalizedEventKind;
    baseToolCallId?: string; // toolCallId before ":<childId>" suffix
  }
  ```
  If `anchor.id` is absent in the updated `events` array on the same `sessionId`, check for an optimistic spawn upgrade match (`kind === "subagent_spawn"`, `agentId === anchor.agentId`, `Math.abs(epoch - anchor.epoch) < 1`, and `toolCallId` starting with `${baseToolCallId}:`) before treating the cursor as evicted.

---

## 4. Frontend Timeline Engine & Performance Model

### 4.1 Pure Derived Model (`web/src/state/timelineModel.ts`)
Zero DOM imports. Consumed by `TimelineScrubber`, `TimelineSwimlaneDrawer`, and unit tests.

```ts
export type TimelineAxisMode = "index" | "wall";
export type TimelinePinKind = "error" | "prompt" | "handoff" | "board";
export type TimelineKindFilter = "all" | "error" | "prompt" | "handoff" | "tools";
export type TimelineSpanStatus =
  | "THINKING"
  | "WORKING"
  | "WAITING"
  | "BLOCKED"
  | "DONE"
  | "IDLE";

export interface TimelineAgentLane {
  agentId: string;
  label: string;
  parentAgentId?: string;
  depth: number;
  colorIndex: number; // deterministic index into CSS palette (--lane-color-0..7)
  firstIdx: number;
  lastIdx: number;
  spans: TimelineStateSpan[];
  pins: TimelinePin[];
}

export interface TimelineStateSpan {
  agentId: string;
  status: TimelineSpanStatus;
  startIdx: number;
  endIdx: number;          // inclusive event index where state holds until next agent transition
  startNorm: number;       // 0..1
  endNorm: number;         // 0..1
  summary: string;
  startEpoch: number;
  endEpoch: number;
}

export interface TimelinePin {
  eventId: string;
  index: number;
  agentId: string;
  pinType: TimelinePinKind;
  posNorm: number;         // 0..1
  epoch: number;
  summary: string;
}

export interface TimelineHandoffArc {
  eventId: string;
  index: number;
  fromAgentId: string;
  toAgentId: string;
  fromLaneIdx: number;
  toLaneIdx: number;
  posNorm: number;         // 0..1
}

export interface TimelineBreakDivider {
  afterIdx: number;
  rawSeconds: number;
  label: string;           // e.g. "|| 4m 12s" or "|| 28s"
  posNorm: number;         // midpoint in 0..1
}

export interface TimelineDensityBucket {
  posNorm: number;         // bucket center 0..1
  widthNorm: number;       // 1 / 160
  count: number;
  hasThinking: boolean;
  hasTool: boolean;
}

export interface TimelineProjection {
  axis: TimelineAxisMode;
  compressGaps: boolean;
  normByIndex: Float64Array; // length === events.length, monotonically non-decreasing in [0..1]
  breaks: TimelineBreakDivider[];
  totalSpan: number;
  firstEpoch: number;
  lastEpoch: number;
}

export interface TimelineModel {
  eventCount: number;
  projection: TimelineProjection;
  lanes: TimelineAgentLane[];
  pins: TimelinePin[];               // sorted by index; NEVER dropped on >160 events
  errorIndices: number[];
  promptIndices: number[];
  handoffIndices: number[];
  densityBuckets: TimelineDensityBucket[]; // <= 160 coalesced buckets for routine events
  arcs: TimelineHandoffArc[];
  indexByEventId: Map<string, number>;
}
```

#### Key Algorithms & Constants
- **Thresholds:**
  - `WALL_GAP_BREAK_SECONDS = 15`
  - `COMPRESSED_GAP_WEIGHT = 8` (visual seconds weight for collapsed `>15s` idle breaks)
  - `DENSITY_BUCKET_COUNT = 160`
  - `MIN_ZOOM_SPAN = 0.05` (max `20.0×` zoom)
- **Pin Classification (`classifyTimelineEvent`):**
  - `error`: `ev.payload?.isError === true`, `ev.payload?.status === "error"`, `ev.payload?.denied === true`, or `ev.kind === "tool_end"` with `error`/`failed` payload flag (matching `snapshot.ts`).
  - `prompt`: `ev.kind === "user_input"`, `ev.kind === "message"` with `waitingReason`/`ask_human`/`questionPrompt`, or `ev.payload?.pendingPrompt === true`.
  - `handoff`: `ev.kind === "subagent_spawn"` or `ev.kind === "subagent_done"`.
  - `board`: `ev.kind === "board_mutation"`.
  - **Invariants:** Priority pins are collected in full (zero stride dropping even at 2,000 events). Routine `tool_start`, non-error `tool_end`, `thinking_start`, and `session_start` coalesce into `densityBuckets`.
- **Per-Agent State Spans:**
  - Built in the same single `O(N)` pass over `events` using non-sticky `hasBlocker` rules (errors set `BLOCKED` or error status; `subagent_done`, `assistant_turn_end`, and non-error recovery events clear `hasBlocker`), ensuring span colors always agree with Topology node states.
  - Consecutive events for the same agent with identical `status` merge into one span unless separated by a `>15s` compressed gap.
- **Coordinate Mapping & `O(log N)` Lookup:**
  - `buildTimelineProjection(events, axis, compressGaps)` computes `Float64Array` `normByIndex`.
  - `indexFromNormalizedPos(projection, frac)`: binary search over `normByIndex` returning the nearest event index in `O(log N)` (`<= 11` comparisons at `N = 2000`), replacing the prototype's `O(N)` `.forEach` pointer scan.
- **Dwell-Capped Play Timing (`computeNextPlayDelayMs`):**
  ```ts
  export function computeNextPlayDelayMs(
    curEpoch: number,
    nextEpoch: number,
    speed: 1 | 2 | 4
  ): number {
    const dt = Math.max(1, nextEpoch - curEpoch);
    const baseDelay = dt > 15 ? 360 : Math.min(820, Math.max(240, dt * 150));
    return Math.max(110, Math.round(baseDelay / speed));
  }
  ```
  Ensures silent gaps `>15s` fast-forward in `<=360ms` at `1×` (capped `<=380ms` regardless of gap duration).
- **Filtering & Search (`computeTimelineFilterMatches`):**
  - Evaluates `kindFilter` (`all` / `error` / `prompt` / `handoff` / `tools`) and trimmed lowercase `searchQuery` against `agentId`, `agentLabel`, `kind`, `toolName`, `summary`, and inline `payload.body`/`prompt`.
  - Returns `{ active: boolean, matchedSet: Set<number>, orderedMatches: number[] }`. Non-matching pins/spans receive `.is-dim` rather than vanishing, preserving temporal context; pressing `Enter` in search cycles `orderedMatches` forward from cursor (wrapping cleanly).

### 4.2 Performance Budget (`<16ms/frame` at `N = 2000`) & Incremental Replay
Current `LiveStudioView` (`web/src/views/LiveStudio.ts`) calls `buildSnapshot()` **twice** per render pass when an agent is selected (line 612 in `renderFromCursor()` and line 717 in `resolveLiveAgent()`), and re-renders `TopologySvg`, `ActivityFeed`, `ExecutionStepsCard`, and `PayloadInspector` synchronously on every raw `pointermove`.

**Performance Contract:**
1. **Memoized `TimelineModel`:** Rebuilt only when `(events reference/signature, axisMode, compressGaps)` changes — **never** on playhead scrubbing, zoom/pan changes, search typing, or passive highlighting.
2. **Checkpoint Snapshot Memoizer (`createSnapshotMemoizer` in `web/src/state/snapshot.ts`):**
   - Keeps `buildSnapshot(events, cursorIndex, baseSnapshot)` pure and unchanged.
   - `SnapshotMemoizer.resolve(events, cursorIndex, baseSnapshot)` caches `(eventsIdentity, cursorIndex, baseSnapshotRef)` plus periodic snapshots or single-frame deduplication so `renderFromCursor()` and `resolveLiveAgent()` share the exact `ReconstructedSnapshot` instance computed once per frame.
3. **`requestAnimationFrame` Scrub Coalescing (`LiveStudioView`):**
   - On `pointerdown` / `pointermove` scrub:
     - `TimelineScrubber` updates thumb CSS `left`, fill `width`, timecode, hover tooltip, playhead line, and `aria-valuenow` **synchronously** (`<1ms` DOM style writes, zero innerHTML churn on ticks).
     - `LiveStudioView` sets `pendingScrubFrame = true` and schedules a single `requestAnimationFrame` commit (`commitScrubRender()`), throttling full `buildSnapshot` + `TopologySvg` + `ActivityFeed` + `PayloadInspector` updates to `<= 60 Hz`.
   - `TimelineScrubber` renders `.tl-ticks` and `TimelineSwimlaneDrawer` renders `.swimlanes-overlay` **only** when the derived `TimelineModel`, `zoomStart`/`zoomEnd`, `collapsedAgents`, or `filterKey` changes — moving the playhead or passive crosshair updates ONLY the lightweight `.playhead-line` / `.passive-line` `style.left` property (`<0.2ms`), avoiding full lane SVG/DOM regeneration during Play (`1x/2x/4x`) or drag scrubbing!

### 4.3 `event.id` Cursor Anchoring, Live Drift & Client Body Cache
- **Cursor State (`TimelineCursorState`):**
  ```ts
  export interface TimelineCursorState {
    liveTail: boolean;
    anchor: CursorAnchorMeta | null;
    newLiveErrorEventId: string | null;
    evictedNotice: string | null;
    lastKnownTailId: string | null;
  }
  ```
- **Live SSE Update Reconciliation (`reconcileCursorOnEventsUpdate`):**
  - If `sessionId` changed: reset `liveTail = true`, `anchor = newest`, `newLiveErrorEventId = null`, `evictedNotice = null`, `highlightedEventId = null`.
  - If `liveTail === true`: snap `cursorIndex = events.length - 1`, `anchor = metaOf(events[cursorIndex])`.
  - If `liveTail === false`:
    1. Scan for newly appended events after `lastKnownTailId`; if any has `pinType === "error"`, record the latest error ID in `newLiveErrorEventId` and announce via `aria-live="polite"`.
    2. Locate `anchor.id` in `events` (`model.indexByEventId.get(anchor.id)`), falling back to `matchOptimisticSpawnUpgrade(events, anchor)`.
    3. If found at `idx`: keep `cursorIndex = idx`, update `behind = events.length - 1 - idx`, and update `LIVE (-${behind})` pill (pulsing amber/work dot + optional new-error jump chip in Notice Banner).
    4. If **not** found and `events.length > 0`: snap safely to `cursorIndex = 0`, update `anchor = metaOf(events[0])`, and display non-blocking `evictedNotice` (`"2,000-event ring buffer trimmed oldest events; paused cursor snapped to oldest available."`) with `Dismiss` and `Jump to LIVE` actions.
- **Lazy `/api/event-body` Client Cache (`web/src/components/PayloadInspector.ts`):**
  - Maintain a bounded LRU `Map<string, EventBodyEntry>` (`MAX_INSPECTOR_BODY_CACHE = 120`, keyed `${sessionId}\0${eventId}`) + monotonic `hydrationSeq` to drop stale responses after session switches or rapid scrubbing.
  - Whenever `renderEvent(ev)` runs for an event where `ev.bodyTruncated === true` (including stripped `thinking_start` events beyond 200) or `(ev.bodyLength ?? 0) > inlineText.length`, show a lightweight `"Loading full body…"` indicator and invoke `fetchEventBody({ sessionId, eventId, ide, project, workspace })` via `getSessionContext`.
  - On `404` or network failure, cache a negative sentinel `{ unavailable: true }` for that `sessionId\0eventId` so scrolling/scrubbing never spams repeat failed requests, and keep `ev.summary` visible with a subtle `"Full body unavailable (evicted from server cache)"` note.

---

## 5. Component Boundaries & Bidirectional Sync

### 5.1 Component Tree Inside `LiveStudioView`
```text
LiveStudioView (web/src/views/LiveStudio.ts)
 ├── TopologySvg (node/edge highlight + jump-to-event)
 ├── ActivityFeed (row click -> highlightEvent; Shift+Click / dblclick / "Scrub to here" -> scrubToEvent)
 ├── PayloadInspector (event view + "Scrub to here" button + lazy fetchEventBody cache)
 ├── BehindResponseDrawer (step change -> highlightEvent; step "Scrub to here" -> scrubToEvent)
 └── TimelineScrubber (.timeline-deck, web/src/components/TimelineScrubber.ts)
      ├── Notice Banner (eviction alert + paused new-error quick-jump)
      ├── TimelineSwimlaneDrawer (web/src/components/TimelineSwimlaneDrawer.ts)
      │    ├── Resizer Grip Pill (pointer + ArrowUp/ArrowDown, 150px..420px)
      │    ├── Drawer Toolbar (Index/Wall, Compress >15s, <Err / Err>, Prompt, Handoff, Kind filter, Search, Hide)
      │    ├── Minimap Overview & Zoom/Pan Brush (- / + / Fit + Ctrl/Cmd+Wheel)
      │    └── Swimlanes Overlay (agent rails + state spans + focusable priority pins + SVG arcs + >15s breaks + playhead + passive crosshair)
      ├── Mini-Pill Bar (collapsible 1-line bar for <640px Cover & narrow embed=1)
      └── Compact Scrubber Bar (transport + slider + priority pins + density bands + passive tick + LIVE (-N) + Lanes + Mini toggle)
```

### 5.2 Bidirectional Sync Contract (`highlightedEventId` vs `scrubToEvent`)
| Source Action | Effect on `highlightedEventId` | Effect on `cursorEventId` / `liveTail` | Cross-View Side Effect |
| :--- | :--- | :--- | :--- |
| Click Feed row (`onSelectEvent`) | Sets `highlightedEventId = ev.id` (toggles off if already highlighted? No: clicking selects event in Inspector and marks passive crosshair on timeline) | **Unchanged** (preserves `LIVE` tail if live!) | Updates `PayloadInspector`, draws `.tl-passive-tick` & `.passive-line` |
| Step in `BehindResponseDrawer` (`onStepChange`) | Sets `highlightedEventId = entry.event.id` | **Unchanged** | Updates `.tl-passive-tick` & `.passive-line` |
| Click `"Scrub to here"` button (Feed row, Inspector header, BehindDrawer step) OR `Shift+Click` / `dblclick` Feed row | Sets `highlightedEventId = ev.id` | **Pauses playback**, sets `liveTail = false` (unless `idx === last`), seeks `cursorEventId = ev.id` | Replays Topology, Feed, ExecutionSteps, and Inspector to `ev.id` |
| Click Swimlane span / pin / Scrubber track | Clears or keeps `highlightedEventId` if distinct | Seeks `cursorEventId` (sets `liveTail = false` unless at tail) | Announces via `aria-live`, updates Topology/Feed/Inspector, calls `scrollToEvent` highlight if visible |
| Click `TopologySvg` node/edge jump (`onJumpToEvent`) | Sets `highlightedEventId = eventId` | **Unchanged** (unless `Shift+Click` -> `scrubToEvent`) | Scrolls & flashes target event in `ActivityFeed`, shows passive tick on timeline |

- **Note for Feed & Inspector Markup:**
  - `ActivityFeed` rows (`.ev-item` and message/milestone bubbles) expose a compact, `aria-label`ed `.scrub-to-btn` (`data-scrub-ev="${ev.id}"`, `44×44px` on `@media (pointer: coarse)` or compact icon+label pill on desktop) without disrupting row click semantics (`stopPropagation()`).
  - `PayloadInspector` header displays a `"Scrub to here"` button when inspecting a `NormalizedEvent` whose ID is not the current replay head.

---

## 6. Responsive, Embed (`embed=1` / `mcpAppMode`) & Accessibility Contracts

### 6.1 Dynamic Bottom Clearance (`--timeline-deck-h`)
Static `padding-bottom: 88px` in `.studio-workspace` (`studio.css:28`) clips the bottom of `ActivityFeed` and `TopologySvg` whenever the Swimlane Drawer opens or resizes (`150px..420px`) or when the Notice Banner appears.

**Contract:**
- `TimelineScrubber` observes `.timeline-deck` via `ResizeObserver` and writes `--timeline-deck-h: ${Math.ceil(height)}px` onto the owning `.app-shell` / `LiveStudioView` root (with safe CSS fallbacks: `76px` desktop, `68px` Tier 2, `50px` mini-pill / `112px` compact cover).
- `.studio-workspace`, `.inspector-pane`, and `html { scroll-padding-bottom }` consume `var(--timeline-deck-h, 88px)` + `var(--cover-nav-h, 0px)` + `env(safe-area-inset-bottom, 0px)`.

### 6.2 Galaxy Z Fold 7 Three-Tier & Container Rules
1. **Tier 3 — Desktop (`>= 1021px`):**
   - Full Compact Scrubber Bar (`transport | track + pins | timecode + LIVE + Lanes`).
   - Clicking `Lanes` toggles the docked resizable Swimlane Drawer (`--drawer-h`, clamped `150px..420px`, persisted in `localStorage` under `agentStudio.timeline.drawerOpen` / `drawerHeight` when not constrained by narrow viewport).
2. **Tier 2 — Z Fold 7 Open (`640px – 1020px`):**
   - `.timeline-deck` sits immediately above `.cover-bottom-nav` (`bottom: calc(var(--cover-nav-h) + env(safe-area-inset-bottom, 0px))`).
   - `.tl-hint` hidden; `Mini` collapse button hidden unless width drops below `560px` container query.
   - **Physical Hinge Alignment (`@media (horizontal-viewport-segments: 2)`):**
     - `--rail-w` is capped so the left Agent Rail (`<= env(viewport-segment-width 0 0, 50%) - 16px` or compact `120px–146px`) sits cleanly inside Segment 0, or `.drawer-toolbar` / `.minimap-row` / `.swimlanes-body` respect hinge padding so interactive lane controls never straddle the physical crease (`env(viewport-segment-left 1 0) - env(viewport-segment-right 0 0)`).
3. **Tier 1 — Z Fold 7 Cover (`< 640px`) & Narrow `embed=1` (`<= 560px`):**
   - **Default Initial State:** `miniCollapsed = true`, `drawerOpen = false`. Renders the single-line **Mini-Pill Bar** (`min-height: 50px`: Play/Pause + `LIVE (-N)` + truncated summary + `Expand` button) above bottom nav (total bottom chrome ~110px vs previous ~172-180px!).
   - Tapping `Expand` in Cover/narrow embed opens the **Bottom-Sheet Swimlane Drawer** (`max-height: 70dvh`, rounded top sheet corners, internal horizontal `role="region" tabindex="0"` scroll fallback if tracks zoom/overflow, explicit `Hide`/`Mini` buttons).
   - **Touch Ergonomics (`@media (pointer: coarse)`):** All `.tl-btn`, `.tl-chip`, `.live-pill`, `.lane-agent-btn`, `.scrub-to-btn`, and `.seg-btn` inside `.timeline-deck` enforce `min-height: 44px; min-width: 44px` (with `.lane-pin` hit target expanded via `::after` `44px` touch area so visually crisp pins remain effortless to tap).

### 6.3 `embed=1` & `mcpAppMode` Scoping
- In `embed=1` / `mcpAppMode`, `TimelineScrubber` inherits `embedScope` and `mcpAppMode`:
  - Defaults `miniCollapsed = true` when container width `< 560px` (typical VS Code/Antigravity side-panel width) and `drawerOpen = false` until expanded, keeping the workspace canvas unobstructed.
  - `fetchEventBody()` automatically calls `app_get_event_body` in `mcpAppMode` and `/api/event-body` with locked `ide` + `workspace` params in `embed=1`.
  - Zero cross-IDE or cross-workspace links or external URLs.

### 6.4 WCAG AA Keyboard, ARIA, Motion & Contrast Contracts
- **Scoped Keyboard Handler (`TimelineScrubber`):**
  - Listen on `document` `keydown`, ignore when:
    - Any `<dialog open>` is present (`Boolean(document.querySelector("dialog[open]"))`), OR `.timeline-deck` is inside `[hidden]` (user is on Usage/Team/Board/Mockups/Doctor tab!).
    - `e.ctrlKey || e.metaKey || e.altKey` (never hijack browser/IDE shortcuts).
    - `e.target` is inside `button, a, input, textarea, select, summary, details, [role="tab"], [role="button"], [role="menuitem"], [role="separator"], [contenteditable="true"]` **unless** `e.target.closest("[data-tl-track-wrap]")` (`role="slider"`).
  - Bindings:
    - `Space`: Play / Pause
    - `ArrowLeft` / `ArrowRight`: Step `-1` / `+1` (`Shift+Arrow`: step `10` events)
    - `Home` / `End`: Jump to oldest retained (`0`) / Snap to `LIVE`
    - `[` / `]`: Jump to previous / next error event
    - `l` / `L`: Snap to `LIVE`
- **ARIA Semantics:**
  - Track slider: `role="slider"`, `tabindex="0"`, `aria-valuemin="0"`, `aria-valuemax="${total - 1}"`, `aria-valuenow="${idx}"`, `aria-valuetext="Event ${idx + 1} of ${total}: ${actor}, ${summary} (${timecode})"`.
  - Pins: `<button type="button" class="lane-pin ...">` with descriptive `aria-label="${actor} ${pinType}: ${summary} at ${timecode}"` so keyboard users can Tab through priority milestones directly.
  - Drawer resizer: `role="separator"`, `aria-orientation="horizontal"`, `aria-valuemin="150"`, `aria-valuemax="420"`, `aria-valuenow`, `tabindex="0"` (`ArrowUp`/`ArrowDown` `+-24px`).
  - Status announcer: `<div class="sr-only" aria-live="polite" data-tl-sr-status>` announcing playback state changes, mode switches, live error arrivals while paused, and eviction snaps (throttled so scrubbing doesn't flood screen readers).
- **Motion & Forced Colors:**
  - `@media (prefers-reduced-motion: reduce)`: disables `.live-pill .dot` animation and `.tl-fill`, `.tl-thumb`, `.lane-span`, `.playhead-line` transitions.
  - `@media (forced-colors: active)`: explicit rules in `web/src/styles/responsive.css` / `studio.css` styling `.timeline-deck`, `.swimlane-drawer`, `.compact-bar`, `.mini-pill-bar`, `.tl-btn`, `.tl-chip`, `.tl-track`, `.tl-fill`, `.tl-thumb`, `.lane-track`, `.lane-span`, `.lane-pin`, `.playhead-line`, `.passive-line`, and `.minimap-track` with `Canvas`, `CanvasText`, `Highlight`, and `HighlightText`.

---

## 7. Edge Cases & Failure Modes

| Edge Case | Expected Behavior |
| :--- | :--- |
| **0 events (empty session)** | Mini-pill / Compact bar renders disabled transport controls (`0 / 0 events`), empty swimlane state `"Waiting for session telemetry…"`, `aria-valuemax="0"`, no `NaN%` positions. |
| **1 event session** | `normByIndex = [1]`, thumb & playhead sit at `100%`, `dt` division guards prevent `0/0`. |
| **Identical or out-of-order epochs** | `normalizer.ts` enforces monotonic `epoch` (`+0.0001`); `timelineModel.ts` clamps `dt = Math.max(0.2, ...)` in projection so `normByIndex` never goes backward or divides by zero. |
| **>2,000 events evicted while paused** | `reconcileCursorOnEventsUpdate` checks ID + optimistic spawn fallback; if missing on same `sessionId`, snaps to `events[0]` (`index = 0`), stays paused (`liveTail = false`), shows eviction banner (`eventWindow.evictedCount` if available). |
| **Antigravity optimistic `subagent_spawn` ID change** | Fallback `CursorAnchorMeta` match (`epoch`, `agentId`, `kind === "subagent_spawn"`, `baseToolCallId` prefix) updates `anchor.id` seamlessly without spurious eviction alert. |
| **`/api/event-body` 404 or scope 403** | `PayloadInspector` caches sentinel, stops retrying that `(sessionId, eventId)`, displays `ev.summary` + graceful fallback note. |
| **Rapid session switch during async fetch** | Monotonic `sessionResetSeq` discards stale `fetchEventBody` promises; `SnapshotMemoizer` clears prior session entries; `TimelineScrubber` resets zoom `0..1`, search, and `liveTail = true`. |
| **Open modal `<dialog>` (`CommReaderModal`, `Board`, `Feedback`)** | Scoped keyboard handler aborts immediately whenever `document.querySelector("dialog[open]")` is present. |
| **Ultra-narrow embed (`< 360px`) or Cover screen** | Defaults to single-line Mini-Pill (`50px`); Expand opens `70dvh` sheet with horizontal `overflow-x: auto` inside `.swimlanes-body` (`role="region" tabindex="0"`). |

---

## 8. Exclusive File Ownership (Parallel Dev Allocation)

| Workstream | Exclusive File Scope |
| :--- | :--- |
| **1. Backend Scope & Ring-Buffer Metadata** | `src/telemetry/index.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/push-bus.ts`, `src/server/http-server.ts`, `src/telemetry/adapters/antigravity.ts`, `src/telemetry/adapters/claude-code.ts`, `src/telemetry/adapters/copilot-vscode.ts` (body capture verification only), `tests/unit/event-body.test.ts`, `tests/unit/telemetry.test.ts` |
| **2. Pure Timeline Engine & Snapshot Memoizer** | `web/src/types.ts` (shared `SessionEventWindow` type), `web/src/state/timelineModel.ts`, `web/src/state/snapshot.ts`, `tests/unit/web-timeline-model.test.ts` |
| **3. Timeline UI, Drawer, Bidirectional Sync & CSS** | `web/src/components/TimelineSwimlaneDrawer.ts`, `web/src/components/TimelineScrubber.ts`, `web/src/views/LiveStudio.ts`, `web/src/components/ActivityFeed.ts`, `web/src/components/PayloadInspector.ts`, `web/src/components/BehindResponseDrawer.ts`, `web/src/components/TopologySvg.ts`, `web/src/styles/studio.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css` |
| **4. QA & Verification** | `tests/unit/` verification runs (`CP0`, `CP1`, `sync --check`), live DOM/responsive/keyboard/a11y audit via `qa-validator` |

*(Note: Workstream 2 defines `SessionEventWindow` in `web/src/types.ts` first, or Workstream 1 & 2 share only the additive optional `eventWindow?: SessionEventWindow` field cleanly without touching overlapping modules.)*

---

## 9. Concrete Verification Criteria

1. **CP0 (Backend + Unit Tests + Typecheck):**
   `npm run check && npm --prefix extension run check && npm test`
   - Unit tests in `tests/unit/event-body.test.ts` verify:
     - `GET /api/event-body` and `aggregator.getEventBody()` reject cross-workspace/cross-IDE hits even when `(sessionId, eventId)` is warm in `EventBodyStore` (returns 404).
     - `thinking_start` events beyond `MAX_THINKING_INLINE_EVENTS = 200` hydrate cleanly via `/api/event-body` and `app_get_event_body`.
     - `PushBus` + `buildSessionSnapshot()` enforce `MAX_EVENTS_PER_SESSION = 2000` and populate `eventWindow` (`cap`, `retainedCount`, `evictedCount`, `oldestEventId`).
   - Unit tests in `tests/unit/web-timeline-model.test.ts` verify:
     - Priority non-drop pins (`error`, `prompt`, `handoff`, `board`) at `N = 2000` never drop (100% retained).
     - `Wall-Clock` projection collapses `>15s` idle gaps into break dividers and toggles cleanly to linear mode.
     - `indexFromNormalizedPos()` binary search matches brute-force nearest index across uniform, clustered, and 2,000-event arrays.
     - `computeNextPlayDelayMs()` fast-forwards `>15s` gaps in `<= 380ms`.
     - `reconcileCursorOnEventsUpdate()` preserves `cursorEventId` on live appends, handles Antigravity optimistic spawn ID updates, and snaps to `0` with eviction notice when trimmed.
     - `SnapshotMemoizer` returns identical output to `buildSnapshot()` across random cursor indices on a 2,000-event fixture within `< 16ms` per frame.
2. **CP1 (Web Studio Typecheck & Vite Build):**
   `npm --prefix web run check && npm --prefix web run build`
   - Zero TypeScript errors, zero Vite/CSS minification warnings, single-file `app.html` MCP App bundle builds cleanly with zero external URLs.
3. **Compiler Sync Check:**
   `node dist/cli/index.js sync --check` passes cleanly.
4. **Interactive & Responsive Verification Matrix:**
   - Desktop (`>=1021px`), Z Fold 7 Open (`640–1020px` + dual-segment hinge alignment), Z Fold 7 Cover (`<640px` mini-pill + `70dvh` sheet + `44px` tap targets), and `embed=1` / `mcpAppMode` (default collapsed mini-pill, strict IDE/workspace isolation).
   - Keyboard: `Space` on a focused button/tab activates the button (never toggles Play); `Space` on `body`/track toggles Play; `[`/`]` steps errors; `Home`/`End`/`L` work cleanly.
   - Forced Colors (`forced-colors: active`) & Reduced Motion (`prefers-reduced-motion: reduce`) visual verification.
