# Spec: First-Class Board Features, Swimlanes & Grouped Column Presets

- **Items:** `S1-190` (Spec), `S1-191` (Backend/Schema/MCP/CLI), `S1-192` (Web Studio UI), `S1-193` (Compiler/Templates/Sync)
- **Rigor Tier:** `standard`
- **Design Inputs:** Locked `/grill-me` decisions + approved UX mockup v4 (`docs/mockups/board-feature-swimlanes/mockup.html`, `docs/mockups/board-feature-swimlanes/controls.json`)
- **Mode:** Zero-interview synthesis (all decisions approved; no open UX interviews)

---

## 1. Goal, Non-Goals & Acceptance Outcomes

**Goals**
1. Add first-class `feature` entities to `pipeline/board.json` (`BoardSchema.features` + `BoardItemSchema.feature`) with automatic bounded cross-session tracking (`sessions` ring buffer, max 20).
2. Add pure, visual-only state-to-column mapping presets (`grouped` and `classic` built-ins, plus optional custom 1-level presets in `.agent-team/team.yaml` under `workflow.boardColumns`) without changing the 7 canonical engine states or QA gate.
3. Enrich `GET /api/board` and SEP-1865 `app_get_board` with `columnPresets`, `defaultColumnPreset`, and `embed=1`-scoped `activeSessionsByFeature`.
4. Add `feature` support to MCP `board` (`op: "add"` auto-upsert + new `op: "feature"` with `list | create | update | assign | unassign | archive`) and CLI (`agent-studio board feature ...` + `--feature`).
5. Implement the approved v4 unified Swimlanes/Kanban/List board UI in `web/` with a strict bounded flex scroll chain (pinned `z-index: 6` column headers), compact header toggle, shared Column Preset selector, Fold 7 Open/Cover ergonomics, WCAG AA/Forced Colors parity, and live-session jump.
6. Update orchestrator/workflow guidance templates and `.agent-team/` so multi-item initiatives are grouped under `feature` slugs.

**Non-Goals**
- Modifying `BOARD_STATES` (`backlog | ready | design | dev | test | blocked | done`), `ALLOWED_TRANSITIONS`, or server-side `QaGateError` enforcement.
- Recursive (>1-level) column nesting in `workflow.boardColumns`.
- Deleting items when archiving a feature, or persisting `Unassigned / General` into `board.features`.
- Adding drag-and-drop mutation endpoints or breaking any existing `board` MCP/CLI response shape.

---

## 2. Layer & Call-Chain Alignment

Verified against `.agent-team/team.yaml` (`closedLayers: true`):

- **`schema` (`src/schema/board.ts`, `src/schema/team.ts`)** — Layer 0 pure Zod schemas, slug normalization, and palette/status enums. Zero FS, server, CLI, or telemetry imports.
- **`board` (`src/board/columns.ts`, `src/board/engine.ts`)** — Domain layer. `columns.ts` imports **only** `../schema/board.js` and `../schema/team.js`. `engine.ts` continues to acquire atomic locks via `withBoardLock` (`src/board/store.ts`). **Forbidden:** `src/board/**` MUST NOT import `src/telemetry/**`, `src/server/**`, or `src/mcp/**`.
- **`server-cli-mcp` (`src/server/http-server.ts`, `src/mcp/server.ts`, `src/cli/index.ts`)** — Joins `board.features` with `TelemetryAggregator.discoverSessions(...)` to populate `activeSessionsByFeature` (allowed edges: `server-cli-mcp -> board`, `server-cli-mcp -> telemetry`).
- **`templates` & `compiler` (`src/templates/skills.ts`, `src/templates/prompts.ts`)** — Updates workflow guidance blueprints only; zero dependency on `src/server/**` or `src/telemetry/**`.
- **`clients` (`web/**`)** — Mirroring TS types in `web/src/types.ts` and pure client view helpers in `web/src/views/boardSwimlanes.ts`. Zero imports from `src/`. Talks exclusively via `/api/board` HTTP or SEP-1865 `app_get_board`.

---

## 3. Data Contracts & Schemas

### 3.1 Feature Data Model (`src/schema/board.ts`)

```ts
export const FEATURE_PALETTE_COLORS = [
  "emerald",
  "cobalt",
  "coral",
  "violet",
  "amber",
  "teal",
  "indigo",
  "rose",
] as const;
export const FeatureColorSchema = z.enum(FEATURE_PALETTE_COLORS);
export type FeatureColor = z.infer<typeof FeatureColorSchema>;

export const FEATURE_STATUSES = [
  "active",
  "planned",
  "completed",
  "archived",
] as const;
export const FeatureStatusSchema = z.enum(FEATURE_STATUSES);
export type FeatureStatus = z.infer<typeof FeatureStatusSchema>;

export const MAX_FEATURE_SESSIONS = 20;

export const FeatureSlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: "Feature slug must be lowercase kebab-case (a-z, 0-9, '-').",
  });

export const FeatureSessionRefSchema = z
  .object({
    session_id: z.string().min(1),
    ide: z.string().min(1).optional(),
    actor: z.string().min(1).optional(),
    first_seen_at: z.string().min(1),
    last_seen_at: z.string().min(1),
  })
  .passthrough();
export type FeatureSessionRef = z.infer<typeof FeatureSessionRefSchema>;

export const BoardFeatureSchema = z
  .object({
    slug: FeatureSlugSchema,
    title: z.string().min(1),
    color: FeatureColorSchema,
    status: FeatureStatusSchema.default("active"),
    summary: z.string().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    last_session_id: z.string().nullable().optional(),
    last_active_at: z.string().nullable().optional(),
    sessions: z.array(FeatureSessionRefSchema).default([]),
  })
  .passthrough();
export type BoardFeature = z.infer<typeof BoardFeatureSchema>;
```

Pure helper exports in `src/schema/board.ts`:
- `normalizeFeatureSlug(raw: string): string` — trims, lowercases, replaces runs of non-`[a-z0-9]` with `-`, strips leading/trailing `-`, truncates to 64 chars (trimming trailing `-`), throws if empty.
- `deriveFeatureTitle(slug: string): string` — title-cases hyphenated segments (e.g., `"auth-refresh-v2"` -> `"Auth Refresh V2"`).
- `pickDeterministicFeatureColor(slug: string, existing?: Record<string, BoardFeature>): FeatureColor` — hashes `slug` (stable FNV-1a or char-sum mod 8); if `existing` leaves unused palette colors, picks the first unused starting from hash index so sibling features stay visually distinct.

Additive optional fields (100% backwards-compatible with existing `board.json`):
- `BoardItemSchema`: add `feature: FeatureSlugSchema.nullable().optional()`.
- `BoardSchema`: add `features: z.record(z.string(), BoardFeatureSchema).optional()`.
- Note: `slate` is reserved exclusively for the virtual `Unassigned / General` swimlane in CSS and is **not** an assignable `FeatureColor`.

### 3.2 Column Presets Schema (`src/schema/team.ts`)

Add optional `boardColumns` to `WorkflowConfigSchema`:

```ts
export const BoardLeafColumnSchema = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1),
    dot: z.string().min(1).optional(), // hex or curated semantic token name; UI validates strictly
    states: z.array(BoardStateSchema).min(1),
  })
  .passthrough();
export type BoardLeafColumn = z.infer<typeof BoardLeafColumnSchema>;

export const BoardColumnGroupSchema = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1),
    children: z.array(BoardLeafColumnSchema).min(1), // strictly 1-level grouping
  })
  .passthrough();
export type BoardColumnGroup = z.infer<typeof BoardColumnGroupSchema>;

export const BoardColumnEntrySchema = z.union([
  BoardColumnGroupSchema,
  BoardLeafColumnSchema,
]);
export type BoardColumnEntry = z.infer<typeof BoardColumnEntrySchema>;

export const BoardColumnPresetSchema = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1),
    description: z.string().optional(),
    showBacklogByDefault: z.boolean().default(true),
    columns: z.array(BoardColumnEntrySchema).min(1),
  })
  .passthrough()
  .superRefine((preset, ctx) => {
    const seen = new Set<string>();
    for (const entry of preset.columns) {
      const leaves = "children" in entry ? entry.children : [entry];
      for (const leaf of leaves) {
        if (seen.has(leaf.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate leaf column id "${leaf.id}" in preset "${preset.id}"`,
          });
        }
        seen.add(leaf.id);
      }
    }
  });
export type BoardColumnPreset = z.infer<typeof BoardColumnPresetSchema>;

export const WorkflowBoardColumnsSchema = z
  .object({
    defaultPreset: SafeSlugSchema.optional(),
    presets: z.array(BoardColumnPresetSchema).default([]),
  })
  .passthrough();
export type WorkflowBoardColumns = z.infer<typeof WorkflowBoardColumnsSchema>;
```

Note: `BoardStateSchema` is imported directly from `./board.js` (same `schema` layer, no cycle because `board.ts` does not import `team.ts`). Add `boardColumns: WorkflowBoardColumnsSchema.optional()` to `WorkflowConfigSchema`.

### 3.3 Column Presets & Safe Resolution (`src/board/columns.ts`)

Built-in presets (always returned first, never shadowed unless user defines a distinct ID; custom presets sharing a built-in ID are ignored with a console/diagnostic warning or appended only under distinct IDs — **prefer:** built-ins `grouped` and `classic` are immutable and always available; custom presets with matching ID are renamed/skipped so built-in contracts never break):

1. **`grouped`** (default in `swimlanes`, `showBacklogByDefault: true`):
   - Leaf `backlog` ("Backlog") -> `["backlog", "ready"]`
   - Group `in-progress` ("In Progress"):
     - Leaf `plan` ("Plan") -> `["design"]`
     - Leaf `dev` ("Dev") -> `["dev"]`
     - Leaf `test` ("Test") -> `["test"]`
   - Leaf `done` ("Done") -> `["done"]`
2. **`classic`** (default in `kanban`, `showBacklogByDefault: false`):
   - 7 flat leaves: `backlog` (`["backlog"]`), `ready` (`["ready"]`), `design` (`["design"]`), `dev` (`["dev"]`), `test` (`["test"]`), `blocked` (`["blocked"]`), `done` (`["done"]`).

Pure exports:
- `BUILTIN_BOARD_COLUMN_PRESETS: readonly BoardColumnPreset[]`
- `flattenPresetLeaves(preset: BoardColumnPreset): BoardLeafColumn[]`
- `resolveBoardColumnPresets(manifest?: TeamManifest | null): BoardColumnPreset[]`
- `resolveDefaultColumnPresetId(manifest?: TeamManifest | null): string` (returns `manifest?.workflow.boardColumns?.defaultPreset` if present in resolved list, else `"grouped"`).
- `resolveItemColumnId(item: Pick<BoardItem, "state" | "blocked_from">, preset: BoardColumnPreset): string`

**Safe State Resolution Invariant (Zero Vanished Items):**
1. Build `stateToLeafId` map across `flattenPresetLeaves(preset)` (first leaf declaring a state wins).
2. If `item.state !== "blocked"` and `stateToLeafId.has(item.state)`, return it.
3. If `item.state === "blocked"`:
   - If `stateToLeafId.has("blocked")` (e.g., `classic`), return that column.
   - Otherwise, if `item.blocked_from && item.blocked_from !== "blocked" && stateToLeafId.has(item.blocked_from)`, return it (UI renders inline `Blocked` badge).
   - Otherwise fall back in order: `stateToLeafId.get("ready") ?? stateToLeafId.get("dev") ?? stateToLeafId.get("backlog") ?? leaves[0].id`.
4. Any remaining unmapped state falls back to `item.state === "done" ? leaves[leaves.length - 1].id : leaves[0].id`.

### 3.4 Engine Mutations & Cross-Session Ring Buffer (`src/board/engine.ts`)

Internal helper (called strictly inside `withBoardLock` callbacks):
- `upsertFeature(board, slug, defaults?: { title?; color?; summary?; status?; now? }): BoardFeature`
- `recordFeatureSessionActivity(board, slug, meta: { sessionId?: string; ide?: IdeSource | string; actor?: string; now?: string }): void`:
  - No-op if `!slug` or `!board.features?.[slug]`.
  - Always updates `feature.updated_at = now`.
  - If `meta.sessionId?.trim()`:
    - Updates `feature.last_session_id = sid`, `feature.last_active_at = now`.
    - Dedups `feature.sessions` by `session_id`: updates existing entry (`last_seen_at`, optional `ide`/`actor`) preserving `first_seen_at`, or inserts new entry.
    - Sorts descending by `last_seen_at` and trims to `MAX_FEATURE_SESSIONS` (20).

Wire optional `sessionId?: string` and `ide?: IdeSource` on `AddItemInput`, `MoveItemInput`, `NoteItemInput`, `OwnerItemInput`, `SplitItemInput`, `FeatureOpInput`:
- **`boardAdd`:** accepts optional `feature`, `featureTitle`, `featureColor`, `featureSummary`. Normalizes `feature`; if provided, auto-upserts `board.features[slug]`, sets `item.feature = slug`, and calls `recordFeatureSessionActivity`.
- **`boardMove`:** if `item.feature`, calls `recordFeatureSessionActivity`.
- **`boardNote`:** if `item.feature`, calls `recordFeatureSessionActivity`.
- **`boardOwner`:** if `item.feature`, calls `recordFeatureSessionActivity`.
- **`boardHandoff`:** already accepts `sessionId`; if `item.feature`, calls `recordFeatureSessionActivity` using `opts.sessionId ?? item.handoff.session_id`.
- **`boardSplit`:** children inherit `parent.feature` (when set); calls `recordFeatureSessionActivity`.
- **`boardFeature(ctx, opts)`** — new exported function:
  - `action: "list"` (read-only via `readBoard`, no lock needed): returns `{ features: Array<BoardFeature & { counts: Record<BoardState, number>; total: number; sprints: string[] }>, unassignedCount: number }`.
  - `action: "create"` (locked): requires `feature`; throws if slug already exists; validates/defaults `title`, `color`, `status` (default `"active"`), `summary`.
  - `action: "update"` (locked): requires existing `feature`; updates supplied `title`, `color`, `summary`, `status`.
  - `action: "assign"` (locked): accepts `feature` + `itemIds?: string[]` / `itemId?: string`; auto-upserts feature if new; sets `item.feature = slug` on all resolved items (fails atomically if any ID is missing).
  - `action: "unassign"` (locked): accepts `itemIds?: string[]` / `itemId?: string`; deletes `item.feature` on all resolved items.
  - `action: "archive"` (locked): requires existing `feature`; sets `status = "archived"`, keeps all items intact, emits warning string listing unfinished count if `> 0`.

### 3.5 MCP Tool & CLI Surface

**`src/mcp/server.ts` — `board` tool:**
- Add `"feature"` to `op` enum.
- Add optional properties: `feature` (string), `featureTitle` (string), `featureColor` (enum `FEATURE_PALETTE_COLORS`), `featureSummary` (string), `action` (`"list" | "create" | "update" | "assign" | "unassign" | "archive"`), `color` (enum `FEATURE_PALETTE_COLORS`), `status` (enum `FEATURE_STATUSES`), `itemIds` (`string[]`).
- Pass `sessionId` and `ide` into all mutating `board*` calls (`add`, `move`, `note`, `owner`, `split`, `feature`).
- `op: "feature"` sets `isMutation = action !== "list"` for telemetry emission.
- Existing ops and response text formats stay 100% backwards-compatible.

**`src/cli/index.ts`:**
- `agent-studio board add ... [--feature <slug>] [--feature-title <text>] [--feature-color <color>] [--feature-summary <text>]`
- `agent-studio board feature <list|create|update|assign|unassign|archive> [--feature <slug>] [--title <text>] [--color <color>] [--summary <text>] [--status <status>] [--items id1,id2] [--id <itemId>] [--json]`

### 3.6 Enriched Wire Payload (`GET /api/board` & `app_get_board`)

New additive top-level fields on both `GET /api/board` (`src/server/http-server.ts`) and `app_get_board` (`src/mcp/server.ts`):

```ts
export interface FeatureActiveSession {
  sessionId: string;
  ide: IdeSource;
  status: AgentStatus;
  title?: string;
  isWaiting?: boolean;
  waitingOn?: string | null;
  isCompleted?: boolean;
  updatedAt?: string;
  isLive: boolean; // !isCompleted && status !== "idle" && status !== "done"
}

// Added to BoardApiResponse (optional for backwards compatibility):
columnPresets?: BoardColumnPreset[];
defaultColumnPreset?: string;
activeSessionsByFeature?: Record<string, FeatureActiveSession[]>;
```

Correlation rule (executed in `server-cli-mcp`, never in `src/board/`):
1. Collect all referenced `session_id`s from `board.features[slug].sessions` and `last_session_id`.
2. Skip `discoverSessions(...)` if `board.features` is empty or has no referenced session IDs.
3. Call `aggregator.discoverSessions({ workspace: project.root, ide: effectiveIde, limit: 100 })` where `effectiveIde` is strictly enforced in `embed=1` mode (HTTP query `ide` when locked) or `options.clientIde` in `app_get_board` when present.
4. Build `Map<sessionId, DiscoveredSessionSummary>` (filtering out any session whose workspace does not match `project.root` in `embed=1`), then map each feature slug to matching `FeatureActiveSession[]` sorted `isLive` desc -> `updatedAt` desc.
5. In `app_get_board`, if `options.aggregator` is undefined, return `activeSessionsByFeature: {}`.

### 3.7 Web Studio UI Contract (`web/`)

**View modes & persisted state (`localStorage`, wrapped in try/catch for restricted iframes/MCP App):**
- `ViewMode = "swimlanes" | "kanban" | "list"` (default `"swimlanes"`).
- Keys scoped conservatively:
  - `agent-studio.board.viewMode` -> `"swimlanes" | "kanban" | "list"`
  - `agent-studio.board.columnPreset` -> preset ID (shared across `swimlanes` and `kanban`; defaults to `"grouped"` in swimlanes and `"classic"` in kanban until user picks explicitly)
  - `agent-studio.board.headerCompact` -> `"1" | "0"`
  - `agent-studio.board.collapsedLanes.<projectId>` -> JSON `string[]` of collapsed feature slugs (plus `"__unassigned__"`).
  - `agent-studio.board.expandedDoneCells.<projectId>` -> in-memory `Set<string>` (`<slug>:<colId>`) — no need to bloat `localStorage`.

**CSS & Bounded Scroll Chain (Critical v4 Fix):**
Note: `web/src/styles/base.css:18-37` already locks `.app-shell` to `height: 100dvh; display: flex; flex-direction: column;` and `.view-host` / `.view-panel` to `flex: 1; min-height: 0;`. Therefore `.board-view` MUST use `flex: 1; min-height: 0; height: 100%; overflow: hidden;` (NOT literal `height: 100dvh`, which would overflow below `.context-bar`!).
- `.board-view` (`flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;`)
  - `.board-header` (`flex-shrink: 0;` — `#headerCompactBtn` toggles `.is-compact`, collapsing velocity bar + KPI strip into inline `.compact-vel-pill`)
  - `.board-split` (`flex: 1; min-height: 0; overflow: hidden; display: grid;`)
    - `.board-main-col` (`min-height: 0; overflow: hidden; display: flex; flex-direction: column;`)
      - `.board-lane-bar` (`flex-shrink: 0;` — View switcher, shared Column Preset selector, Feature Focus filter, Expand All / Collapse All)
      - `#boardCanvas` (`flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column;`)
        - `.swimlane-scroll` | `.kanban-scroll` | `.list-scroll` (`flex: 1; min-height: 0; overflow: auto; position: relative;`)
    - `.board-side-col` (`min-height: 0; overflow: hidden; display: flex; flex-direction: column; position: static;` — pinned `.side-sub-tabs` & `.panel-head`, scrollable `.panel-body` with `flex: 1; min-height: 0; overflow-y: auto;`)
- **Pinned headers & unified backdrop layers:**
  - `.board-column-backdrop` (`z-index: 0`) fused flush below sticky `.matrix-head` (`position: sticky; top: 0; z-index: 6; background: var(--bg);`).
  - `.swimlane-rows` (`z-index: 2`) with continuous `2.5px` colored feature divider lines and translucent header ribbons (`color-mix(in srgb, var(--lane-color) 7.5%, transparent)`).
  - `.issue-table thead th` (`position: sticky; top: 0; z-index: 6; background: var(--bg);`).
  - Passive scroll listener sets `data-scrolled="true"` on scroll container when `scrollTop > 2` for Dark/Light subtle bottom shadow; preserves `scrollTop`/`scrollLeft` across in-place re-renders (resets on view/preset/sprint change).
- **8-Color Feature Palette + Slate (`web/src/styles/board.css`, Dark & Light parity, WCAG AA):**
  - Assignable tokens: `--feat-emerald`, `--feat-cobalt`, `--feat-coral`, `--feat-violet`, `--feat-amber`, `--feat-teal`, `--feat-indigo`, `--feat-rose` (each with `-fg`, `-tint`, `-card` variants in `:root` Dark and `:root[data-theme="light"]`).
  - Reserved virtual lane token: `--feat-slate` for `Unassigned / General`.
- **Smart Lane Ordering (`web/src/views/boardSwimlanes.ts`):**
  1. **Active:** has `isLive` session OR any item in `design | dev | test | blocked` (sort: live first -> blocked first -> newest `last_active_at` -> title asc).
  2. **Planned:** unfinished items in `backlog | ready` only, or explicit `status === "planned"`.
  3. **Completed:** all items `done` (`>= 1` item) or explicit `status === "completed"` — **auto-collapsed** until user toggles; renders green progress pill.
  4. **Archived:** hidden unless `showArchived` toggle is enabled (or rendered collapsed below Completed when focused).
  5. **Virtual `Unassigned / General` (`__unassigned__`):** always last, `--feat-slate`.
- **Cell & Header Ergonomics:**
  - `SWIMLANE_DONE_COMPACT_LIMIT = 3` (keep `DONE_COMPACT_LIMIT = 8` in Kanban) with `Show N earlier done` per-cell button.
  - Cross-sprint `+N in other sprints` pill when filtered to a single sprint.
  - Parent column whitespace gutters: `20px` Desktop, `16px` Fold 7 Open (`640px–1020px`).
  - Live session pill calls `onJumpToLiveStudio(projectId, sessionId)` (optional 2nd arg added backwards-compatibly to `AgileBoardCallbacks` in `AgileBoard.ts` and wired in `web/src/app.ts`).
  - Fold 7 Open (`640px–1020px`) & `@media (horizontal-viewport-segments: 2)`: preserve `1fr 1fr` split aligned to `env(viewport-segment-width ...)`.
  - Fold 7 Cover (`<640px`): stacked Feature Accordions inside `.swimlane-scroll` with `scroll-padding-bottom` clearing bottom nav (`env(safe-area-inset-bottom)`), Item Inspector in existing `<dialog class="board-sheet-dialog">`.
  - Coarse pointer (`@media (pointer: coarse)`): `44px` minimum tap targets; hide desktop keyboard hints on touch/narrow; `@media (forced-colors: active)` fallback outlines.
  - Fallback preset copy: if an older server omits `columnPresets`, `boardSwimlanes.ts` falls back to local `grouped` and `classic` definitions so UI remains functional.

---

## 4. Concurrency, Locking & Security Invariants

1. **Atomic Locking:** Every mutating feature op (`boardAdd`, `boardMove`, `boardNote`, `boardOwner`, `boardHandoff`, `boardSplit`, `boardFeature` write actions) executes inside `withBoardLock` with release-in-`finally` and stale-lock recovery. Never read-modify-write `board.json` outside `withBoardLock`.
2. **Strict `embed=1` Scoping:** `GET /api/board` MUST adopt the same `embedFlag` + `embedPrimary` + `isAuthorizedWorkspaceRoot` + `pathMatchesRoot` checks already used by `GET /api/board/critical-path` (`src/server/http-server.ts:5791-5858`). `activeSessionsByFeature` MUST NEVER leak sessions from another IDE or workspace when `embed=1`.
3. **XSS & CSS Injection Prevention:** Escape all feature titles, summaries, slugs, session titles, and column labels via `escHtml()`. Map `feature.color` strictly through an allowlisted dictionary to `var(--feat-<token>)`; validate custom `leaf.dot` against `/^#[0-9a-fA-F]{3,8}$/` or known semantic CSS tokens — never interpolate arbitrary strings into `style="..."`.
4. **QA Gate & State Isolation:** `workflow.boardColumns` and `board.features` are strictly orthogonal to `ALLOWED_TRANSITIONS` and `QaGateError`. No `test -> done` bypass is introduced.
5. **Concurrent-Session Safety:** Multiple files (`src/mcp/server.ts`, `src/server/http-server.ts`, `src/templates/prompts.ts`, `.agent-team/agents/orchestrator.md`, `.agent-team/team.yaml`, `web/src/types.ts`, `web/src/styles/responsive.css`) may have concurrent edits from the `mockups-live-dispatcher` wave. All edits to those files MUST be minimal, surgical hunks touching only board/feature lines.

---

## 5. Exclusive File Ownership (Disjoint Write Scopes)

| Item | Role | Exclusive Files |
| :--- | :--- | :--- |
| **`S1-191`** | `backend-engineer` | `src/schema/board.ts`, `src/schema/team.ts`, `src/board/columns.ts` _(new)_, `src/board/engine.ts`, `src/board/index.ts`, `src/server/http-server.ts` _(surgical `/api/board` hunk only)_, `src/mcp/server.ts` _(surgical `board` + `app_get_board` hunks only)_, `src/cli/index.ts`, `tests/unit/board-features.test.ts` _(new)_ |
| **`S1-192`** | `frontend-engineer` | `web/src/types.ts` _(surgical `Board*` hunks only)_, `web/src/views/boardSwimlanes.ts` _(new)_, `web/src/views/AgileBoard.ts`, `web/src/app.ts` _(surgical `onJumpToLiveStudio` hunk only)_, `web/src/styles/board.css`, `web/src/styles/responsive.css` _(surgical `.board-*` hunks only)_, `tests/unit/web-board-swimlanes.test.ts` _(new)_ |
| **`S1-193`** | `backend-engineer` / `release-engineer` | `.agent-team/skills/agile-board-workflow/SKILL.md`, `.agent-team/agents/orchestrator.md` _(surgical board dispatch hunk)_, `src/templates/skills.ts` _(surgical `agile-board-workflow` hunk)_, `src/templates/prompts.ts` _(surgical `renderOrchestratorPrompt` hunk)_, plus regenerated outputs from `node dist/cli/index.js sync` |

**Sequencing:**
- `S1-191` and `S1-192` may run in parallel once this spec is published (zero overlapping files; `S1-192` consumes the locked wire types above).
- `S1-193` should run **after** any concurrent `mockups-live-dispatcher` sync completes to avoid regenerating overlapping `.agents/` / `.claude/` / `.github/` files.

---

## 6. Test Seams & Prior Art

Note: `scripts/run-tests.mjs` discovers compiled tests strictly under `dist-test/tests/unit/*.test.js`, so unit tests MUST live in `tests/unit/`.

1. **Backend / Engine / MCP / CLI / HTTP Seam — `tests/unit/board-features.test.ts`**
   - *Prior art:* `tests/unit/board-critical-path.test.ts` (uses `os.tmpdir()` + `AGENT_STUDIO_HOME`, `initBoardFile`, `registerProject`, `handleJsonRpcMessage`, `execFileSync` on `dist/cli/index.js`).
   - Covers through public interfaces only:
     - `BoardSchema` backwards compatibility (legacy board without `features` / `item.feature`) and slug/color helpers (`normalizeFeatureSlug`, `deriveFeatureTitle`, `pickDeterministicFeatureColor`).
     - `TeamManifestSchema` parsing valid `workflow.boardColumns` and rejecting duplicate leaf IDs or empty `states`.
     - `resolveItemColumnId` invariant: `blocked` renders under `blocked_from` in `grouped`, in own column in `classic`, and falls back safely when `blocked_from` is missing/unmapped so zero items vanish.
     - `boardAdd` auto-upsert + `boardFeature` (`list`, `create`, `update`, `assign`, `unassign`, `archive` preserving items) + `boardSplit` inheriting `parent.feature`.
     - Cross-session ring buffer dedup & max-20 cap across `add`/`move`/`note`/`owner`/`handoff`/`split`.
     - MCP `board { op: "add", feature }` + `board { op: "feature", ... }` + `app_get_board` enriched payload (`columnPresets`, `defaultColumnPreset`, `activeSessionsByFeature`).
     - CLI `board add --feature` + `board feature list/create/assign/archive --json`.
     - QA gate remains enforced on `test -> done` regardless of feature or custom column preset.
     - `embed=1` scoping check ensuring `GET /api/board` rejects unauthorized workspaces (`403`) and never includes cross-IDE sessions in `activeSessionsByFeature`.
2. **Frontend Logic & Responsive Contract Seam — `tests/unit/web-board-swimlanes.test.ts`**
   - *Prior art:* `tests/unit/methodology-web-contract.test.ts` / `tests/unit/cover-nav.test.ts`.
   - Covers:
     - Pure helpers in `web/src/views/boardSwimlanes.ts`: smart lane ordering (Active -> Planned -> Completed auto-collapsed -> Unassigned last), per-cell Done cap (`3`), cross-sprint count (`+N in other sprints`), safe column fallback when `columnPresets` absent, XSS escaping & palette allowlist.
     - CSS contract assertions on `web/src/styles/board.css` & `responsive.css`: bounded flex chain (`.board-view` `overflow: hidden`, `.swimlane-scroll` / `.kanban-scroll` / `.list-scroll` `overflow: auto`), sticky `.matrix-head` & `.issue-table thead th` at `z-index: 6`, `data-scrolled="true"` shadow, 8 `--feat-*` tokens + `--feat-slate` in Dark & Light, Fold 7 Open `1fr 1fr` + `horizontal-viewport-segments: 2`, Cover `<640px` + `scroll-padding-bottom`, coarse `44px` tap targets.

---

## 7. Verification Checklist (`qa-validator`)

- [ ] **CP0:** `npm run check && npm test` passes (includes `tests/unit/board-features.test.ts` and `tests/unit/web-board-swimlanes.test.ts`).
- [ ] **CP1:** `npm --prefix web run check && npm --prefix web run build` passes.
- [ ] **Sync Drift (`S1-193`):** `node dist/cli/index.js sync --check` exits 0 with zero drift (double-run idempotent).
- [ ] **Scroll Header Pin:** Scrolling vertically in Swimlanes, Kanban, and List keeps `.matrix-head` / `thead th` pinned at `top: 0` over `.swimlane-rows` and `.board-column-backdrop` with subtle `data-scrolled="true"` shadow.
- [ ] **Responsive Matrix:** Verified at Desktop (`1920x1080`), Fold 7 Open (`~768x900` 2-col split + `16px` gutters), and Fold 7 Cover (`~390x844` stacked accordions + `<dialog>` sheet, zero horizontal page overflow).
- [ ] **Scoping & A11y:** `embed=1` hides cross-project chrome and scopes `activeSessionsByFeature` to host IDE + workspace; WCAG AA contrast verified in Dark & Light themes.
