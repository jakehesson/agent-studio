# UX & Responsive Specification: Shared Worker Context Pool KPIs & Live Pool Inspector

- **Item:** `S1-106` (UX Design Spec) -> Implementation target `S1-109`
- **Author:** UX Engineer & Designer (`ux-designer`)
- **Partner Specs:** `docs/specs/shared-context-pool.md` (Backend/API & MCP contract), `docs/specs/usage-insights-and-retrospective.md` (`UsageView` host baseline)
- **Target Files (`web/`):**
  - `web/src/views/Usage.ts` (host placement, `embedScope` propagation, concurrent data lifecycle)
  - `web/src/components/ContextPoolPanel.ts` (recommended modular sub-controller to avoid bloating `Usage.ts`)
  - `web/src/api.ts`, `web/src/types.ts` (API client + TS mirrors of Zod payloads)
  - `web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`

---

## 1. Host Placement, Navigation & Scoping Invariants

### 1.1 Placement in `UsageView` (Zero Top-Level Tab Crowding)
- `PRIMARY_TABS` in `web/src/components/ContextBar.ts` (6 tabs) and `COVER_TABS` in `web/src/app.ts` (7 tabs on cover screen) remain **unchanged** so `< 640px` cover navigation stays within its single-row grid budget without shrinking tap labels.
- Render **Shared Worker Context Pool** as a dedicated `<section class="card ctxpool-section" aria-labelledby="ctxpool-title">` inside `.usage-view` (`web/src/views/Usage.ts`).
- **Vertical Position:** Place immediately **after** `Actionable Efficiency Insights` (`renderInsightsStripHtml`) and **before** `Activity & Spend Trend` (`renderTrendsAndCompositionHtml`).
  - **Independent Resilience:** Load `/api/context-pool` concurrently with `fetchUsageInsights` and `fetchRetrospectives` (via `Promise.allSettled` or guarded parallel promises with a dedicated `poolLoadSeq` sequence counter). If `/api/usage/insights` errors or reports `sessionCount === 0`, still render `.ctxpool-section` beneath the insights error/notice card so live pool inspection remains available.
  - **Scope Distinction Copy:** Clearly state in the section subtitle that the Context Pool tracks **live workspace shared memory (`pipeline/context-pool.json`)** independently of the Usage view's `24h / 7d / 30d / All` time window and `Multi-agent only` filters.

### 1.2 `embed=1` & `mcpAppMode` Scoping Invariant
- Mirror `UsageView.isScopedMode()` (`Boolean(this.embedScope.embedMode || this.embedScope.mcpAppMode)`) and `UsageView.getEffectiveWorkspace()` (`this.currentWorkspace || this.embedScope.lockedWorkspace || undefined`).
- Every call to:
  - `GET /api/context-pool?project=...&workspace=...&includeStale=...`
  - `POST /api/context-pool/pack`
  - `POST /api/context-pool/invalidate`
  MUST include `{ project: currentProject || undefined, workspace: effectiveWorkspace }`.
- When `isScopedMode()` is `true`:
  - Lock fetches and mutations strictly to `lockedWorkspace` / `currentProject`.
  - Display a single read-only `.pill.ok` scope badge in `.ctxpool-sub` (`Locked to <IDE> · <workspace>` using `getIdeMeta(lockedIde)` and `trunc(ws, 36)`).
  - **Never** render project selectors, IDE filter pills, or cross-workspace links inside `.ctxpool-section`.
- When standalone (`!isScopedMode()`):
  - Follow the top `ContextBar` active project/workspace cleanly without duplicating global project pickers inside the card.

---

## 2. Information Architecture & Exact DOM Specification

### 2.1 Section Skeleton (`.card.ctxpool-section`)

```html
<section class="card ctxpool-section" aria-labelledby="ctxpool-title">
  <header class="card-head ctxpool-head">
    <div class="ctxpool-title-group">
      <div class="ctxpool-title-row">
        <h2 class="card-title" id="ctxpool-title">Shared Worker Context Pool</h2>
        <span class="pill ok">12 fresh</span>
        <!-- Render only when counts.stale + counts.expired > 0 -->
        <span class="pill warn">3 stale/exp</span>
      </div>
      <p class="ctxpool-sub">
        <span>Live workspace memory (<code>pipeline/context-pool.json</code>)</span>
        <span aria-hidden="true">·</span>
        <span class="mono" title="2026-12-03T02:45:00Z">Updated 2m ago</span>
        <!-- Only when isScopedMode() -->
        <span class="pill ok" data-ctxpool-scoped-badge>Locked to Antigravity · AgentVisualizer</span>
      </p>
    </div>

    <div class="ctxpool-head-actions">
      <button type="button" class="btn-secondary btn-sm" data-pool-refresh>↻ Refresh</button>
      <button type="button" class="btn-primary btn-sm" data-pool-build-pack>Build Context Pack</button>
      <button type="button" class="btn-secondary btn-sm" data-pool-prune-stale>Prune Stale (3)</button>
      <button type="button" class="btn-danger-outline btn-sm" data-pool-clear-open>Clear Pool</button>
    </div>
  </header>

  <div class="card-body ctxpool-body">
    <!-- Single polite live announcer for non-modal action feedback (refresh, prune, invalidate, copy) -->
    <div class="sr-only" aria-live="polite" aria-atomic="true" data-pool-live></div>

    <!-- Inline action feedback / error banner (optional) -->
    <div class="issue-row info" role="status" hidden data-pool-banner></div>

    <!-- 1) 4-Card KPI Strip -->
    <div class="ctxpool-kpi-wrap">...</div>

    <!-- 2) Filter & Search Toolbar -->
    <div class="ctxpool-toolbar">...</div>

    <!-- 3) Two-Column Master-Detail Inspector -->
    <div class="ctxpool-workspace">
      <div class="ctxpool-list-pane">...</div>
      <div class="ctxpool-detail-pane">...</div>
    </div>
  </div>
</section>
```

> **Heading Hierarchy:** `UsageView` uses `<h1 id="usage-heading">` for the view title (`Usage.ts:656`). `.ctxpool-section` uses `<h2>` (`#ctxpool-title`) and `<h3>` inside sub-panes/cards so heading levels never skip. Modal `<dialog>` titles use `<h1>` (valid separate top-layer context per accessibility guidelines).

---

### 2.2 4-Card KPI Strip (`.ctxpool-kpi-wrap` -> `.ctxpool-kpi-grid`)

Reuse existing `.kpi-top`, `.kpi-val`, and `.kpi-sub` tokens from `web/src/styles/views.css`, paired with static `.ctxpool-kpi-card` containers (`cursor: default` so non-clickable KPIs do not mimic interactive Board `.kpi-card` buttons).

| Card | Top Label + Badge | Primary `.kpi-val` | `.kpi-sub` Breakdown | Warning State |
| :--- | :--- | :--- | :--- | :--- |
| **1. Pool Entries** | `Pool Entries` + `.pill.info` (`{fresh} fresh`) | `{counts.total}` | `<strong>{stale} stale</strong> · {expired} exp · {puts} puts` | — |
| **2. Cache Hit Rate** | `Pool Hit Rate` + `.pill.ok`/`.info` (`{hitRate}%` or `No reads`) | `{hits + misses > 0 ? Math.round((hits / (hits + misses)) * 100) + "%" : "—"}` | `<strong>{stats.hits} hits</strong> · {stats.misses} misses` | — |
| **3. Est. Tokens Saved** | `Tokens Saved` + `.pill.ok` (`{stats.packBuilds} packs`) | `{fmtTokens(stats.estimatedTokensSaved)}` | `<strong>{fmtTokens(freshTokensSum)}</strong> fresh pool budget` | — |
| **4. Freshness Health** | `Freshness Health` + `.pill.ok`/`.warn` (`{stale + expired} stale/exp`) | `{counts.total > 0 ? Math.round((counts.fresh / counts.total) * 100) + "%" : "—"}` | `<strong>{stats.staleInvalidations}</strong> auto-invalidations` | Add `.is-warn` when `counts.stale + counts.expired > 0` |

- **Container Query Behavior (`container: ctxpool-kpis / inline-size` on `.ctxpool-kpi-wrap`):**
  - Default (`>= 720px`): `grid-template-columns: repeat(4, minmax(0, 1fr))`
  - `@container ctxpool-kpis (inline-size < 720px)`: `grid-template-columns: repeat(2, minmax(0, 1fr))` (**2×2 grid** on Cover `< 640px`, narrow Unfolded panes, and narrow IDE sidebars)
  - `@container ctxpool-kpis (inline-size < 300px)`: `grid-template-columns: minmax(0, 1fr)`

---

### 2.3 Filter & Search Toolbar (`.ctxpool-toolbar`)

```html
<div class="ctxpool-toolbar">
  <div class="ctxpool-search-wrap">
    <label for="ctxpool-search" class="sr-only">Filter shared context pool entries</label>
    <input
      id="ctxpool-search"
      type="search"
      class="ctxpool-search-input"
      placeholder="Filter by key, title, file, tag, or item…"
      autocomplete="off"
      spellcheck="false"
      data-pool-search
    />
    <button type="button" class="btn-secondary btn-sm ctxpool-search-clear" data-pool-clear-search aria-label="Clear context pool search" hidden>✕</button>
  </div>

  <div class="ctxpool-filter-strip" role="toolbar" aria-label="Context pool filters">
    <div class="seg-group" role="group" aria-label="Filter by freshness">
      <button type="button" class="seg-btn" data-pool-freshness="all" aria-pressed="true">All (15)</button>
      <button type="button" class="seg-btn" data-pool-freshness="fresh" aria-pressed="false">Fresh (12)</button>
      <button type="button" class="seg-btn" data-pool-freshness="stale" aria-pressed="false">Stale (2)</button>
      <button type="button" class="seg-btn" data-pool-freshness="expired" aria-pressed="false">Expired (1)</button>
    </div>

    <div class="ctxpool-kind-pills" role="group" aria-label="Filter by entry kind">
      <button type="button" class="chip-toggle" data-pool-kind="all" aria-pressed="true">All kinds</button>
      <!-- Dynamically derived from entries[].kind (sorted alphabetically); NEVER hardcoded-only -->
      <button type="button" class="chip-toggle" data-pool-kind="spec" aria-pressed="false">spec</button>
    </div>

    <button
      type="button"
      class="chip-toggle"
      data-pool-include-stale
      aria-pressed="true"
    >Include stale</button>
  </div>
</div>
```

- **Note on `includeStale`:** Default `includeStale=1` (`true`) so workspace maintainers can see, inspect, and prune stale/expired entries immediately on load. Toggling `Include stale` off re-fetches `GET /api/context-pool?...&includeStale=0` (and resets `freshnessFilter` to `"all"` if `"stale"`/`"expired"` was active).

---

### 2.4 Master-Detail Workspace (`.ctxpool-workspace`)

#### Left Pane: Pool Entries List (`.ctxpool-list-pane`)
- **Selection Mini-Bar (`.ctxpool-pack-bar`):**
  - Left: status copy (`"3 checked (~2.4k tok)"` when checkboxes are ticked, or `"Auto-pack: 12 fresh entries (~9.1k tok)"` when 0 checked).
  - Right: `<button type="button" class="btn-secondary btn-sm" data-pool-select-fresh>` (`Select Fresh`) and `<button type="button" class="btn-secondary btn-sm" data-pool-clear-selection>` (`Clear` — visible only when `checkedKeys.size > 0`).
  - Desktop-only keyboard hint: `<span class="kbd-hint">Click entry to inspect · Check boxes to scope pack</span>` (hidden via `@media (max-width: 1020px)` and `@media (pointer: coarse)`).
- **Entry Rows (`<ul class="ctxpool-entry-list" aria-label="Context pool entries">`):**
  - **No nested interactive elements:** Each `<li class="ctxpool-entry-row" data-freshness="fresh|stale|expired" data-selected="true|false">` holds two **sibling** controls:
    1. `<label class="ctxpool-pack-check">` wrapping `<input type="checkbox" data-pool-check-key="${key}">` + `<span class="sr-only">Include ${title} in context pack</span>`.
    2. `<button type="button" class="ctxpool-entry-btn" data-pool-select-key="${key}" aria-pressed="${isSelected ? "true" : "false"}">`
       - **Row 1:** `<span class="ctxpool-entry-title">${title}</span>` + Freshness pill (never color-alone: `● Fresh` `.pill.ok`, `◷ Stale` `.pill.warn`, `✕ Expired` `.pill.err`, with `aria-hidden="true"` on the leading symbol) + Kind pill (`.pill.violet` / `.pill.info`).
       - **Row 2:** `<code class="ctxpool-entry-key">${key}</code>` · `<span>${fmtTokens(tokenEstimate)} tok</span>` · `<span>${hitCount} hits</span>` · `<time datetime="${updatedAt}">${relAge}</time>`
       - **Row 3 (optional tags/sprint):** Up to 3 tag pills + `+N` overflow badge, plus `itemId`/`sprint` tag if present.

#### Right Pane: Inspector / Pack Preview (`.ctxpool-detail-pane`)
- **Pane Mode Switcher (`.ctxpool-detail-head`):**
  - Segmented group (`role="group" aria-label="Inspector mode"`):
    - `<button type="button" class="seg-btn" data-pool-pane-mode="detail" aria-pressed="true|false">Entry Detail</button>`
    - `<button type="button" class="seg-btn" data-pool-pane-mode="pack" aria-pressed="true|false">Context Pack${packResult ? " ✓" : ""}</button>`
- **Mode A: `Entry Detail`:**
  - Auto-selects the first visible entry when the pool loads (so Desktop & Fold Open never display a blank detail column while entries exist).
  - Header: `<h3>` entry `title`, Copyable monospace `key` + `Copy Key` button, Freshness pill, Kind pill.
  - `.ctxpool-meta-grid` (2-col; `@container ctxpool-detail (inline-size < 360px)` collapses to 1-col):
    - `Token Estimate` (`~{tokenEstimate} tok`)
    - `Hit Count` (`{hitCount}`)
    - `Created By` (`{createdBy || "—"}`)
    - `Sprint / Item` (`{[sprint, itemId].filter(Boolean).join(" · ") || "—"}`)
    - `Updated` (`<time datetime="...">`)
    - `Expires` (`<time datetime="...">` or `"No expiry"`)
  - `Summary` block (`<p class="ctxpool-detail-summary">`, `text-wrap: pretty; overflow-wrap: break-word`).
  - `Tags` (`<ul class="ctxpool-chip-list">` if `tags.length > 0`).
  - `Referenced Files` (`<ul class="ctxpool-file-list">` with `<code class="ctxpool-file-path">` wrapping via `overflow-wrap: anywhere`).
  - Action Bar (`.ctxpool-detail-actions`):
    - `<button type="button" class="btn-secondary btn-sm" data-pool-toggle-check="${key}">{checked ? "✓ In Pack" : "+ Include in Pack"}</button>`
    - `<button type="button" class="btn-secondary btn-sm" data-pool-copy-key="${key}">Copy Key</button>`
    - `<button type="button" class="btn-danger-outline btn-sm" data-pool-invalidate-key="${key}">Invalidate Entry</button>`
- **Mode B: `Context Pack`:**
  - **Builder Controls (`.ctxpool-pack-controls`):**
    - Scope summary: `"Using N checked entries"` or `"Using all visible fresh entries"`.
    - `<label for="ctxpool-max-tokens">Budget</label>` + `<select id="ctxpool-max-tokens" class="ctxpool-budget-select" data-pool-max-tokens>` (`Auto (default)`, `1,500 tok`, `3,000 tok`, `6,000 tok`, `12,000 tok`).
    - `<label class="ctxpool-inline-check"><input type="checkbox" data-pool-pack-include-stale> Include stale</label>`
    - `<button type="button" class="btn-primary btn-sm" data-pool-build-pack>Build Pack</button>`
  - **Pack Output (when `packResult` exists):**
    - Digest & Metrics bar:
      - `<code class="pill info" title="SHA-256: ${sha256}">sha256:${sha256.slice(0, 8)}</code>`
      - `<span class="pill ok">${fmtTokens(tokenEstimate)} tok</span>`
      - `<span class="pill">${entryKeys.length} entries</span>`
      - `<button type="button" class="btn-primary btn-sm" data-pool-copy-pack>Copy Context Pack</button>` (uses `copyTextSafe(packMarkdown)` from `web/src/utils.ts`; transitions text to `Copied ✓` for 1800ms or `Copy failed` on error).
    - KV-Aligned Markdown Preview:
      - `<pre class="diff-pre ctxpool-pack-pre" role="region" tabindex="0" aria-label="Generated context pack markdown">${escHtml(packMarkdown)}</pre>`
      - `white-space: pre-wrap; overflow-wrap: anywhere;` so long paths/keys wrap cleanly without widening the pane.
  - **Initial Pre-Build State:** Explains deterministic KV-aligned Markdown packing with `sha256` digest + `"Generate Context Pack"` button.

---

### 2.5 Native `<dialog>` Bottom Sheet (Cover `< 640px`) & Destructive Confirmation Modal

Follow **Modern Web Guidance (`dialog`, `accessibility`)** and match `Usage.ts` / `Board.ts` top-layer conventions:
1. **Cover Sheet Dialog (`dialog.ctxpool-sheet-dialog`):**
   - Native `<dialog class="ctxpool-sheet-dialog" closedby="any" aria-labelledby="ctxpoolSheetTitle">`.
   - **Do NOT** add `role="dialog"`, `aria-modal`, custom focus traps, or manual `Esc` listeners; open with `showModal()` and include the pointerdown/pointerup `closedBy` fallback from `Usage.ts:404-427`.
   - Use `<h1>` (`id="ctxpoolSheetTitle"`) inside `.sheet-head`, `autofocus` on the close `<button type="button" class="sheet-close" data-pool-sheet-close aria-label="Close context pool inspector">✕</button>`.
   - Contains a segmented toggle (`Entry Detail` | `Context Pack`), `.sheet-body` (scrollable), and an inline feedback region *inside* the dialog so announcements triggered while modal (`Copy Context Pack`, `Invalidate Entry`) are never swallowed inside inert background DOM.
   - Auto-close the sheet cleanly if viewport crosses `>= 640px` (`matchMedia("(max-width: 639px)")`) so users unfolding a Galaxy Z Fold 7 transition smoothly from bottom sheet to side-by-side split.
2. **Destructive "Clear Pool" Confirmation Dialog (`dialog.ctxpool-confirm-dialog`):**
   - Triggered only by **`Clear Pool`** (`POST /api/context-pool/invalidate` with `{ mode: "all" }`).
   - Native `<dialog class="ctxpool-confirm-dialog" closedby="any" aria-labelledby="ctxpoolConfirmTitle">`:
     - `<h1 id="ctxpoolConfirmTitle">Clear Shared Context Pool?</h1>`
     - Summary showing exact impact (`"This removes all N entries (F fresh, S stale/expired) from pipeline/context-pool.json for this workspace."`).
     - `<form method="dialog" class="ctxpool-confirm-actions">` with destructive **`Clear All (N)`** positioned *first/left* or clearly separated from **`Cancel` (`autofocus`)** so accidental double-clicks/taps never land on the destructive action.
     - Reset `dialog.returnValue = ""` on `close`.

---

## 3. Complete State Matrix (Loading, Empty, Filtered-Empty, Error, Live/Mutation)

| State | Trigger | UI Rendering & Recovery CTA | A11y Semantics |
| :--- | :--- | :--- | :--- |
| **Initial Loading** | `!poolData && poolLoading` | `.ctxpool-status-box` with native `<progress class="ctxpool-progress" aria-label="Loading shared context pool">` + `"Loading shared workspace context pool…"` | Native `<progress>` (avoids verbose live-region spam) |
| **Background Refresh** | `poolData && poolLoading` | Preserve existing KPIs & entries; disable Refresh (`"Refreshing…"`), prevent layout jump | `disabled` on refresh button |
| **Empty Pool** | `poolData && counts.total === 0` | Render 4 KPIs (`0` / `—`) + `.ctxpool-empty` card explaining `pipeline/context-pool.json` & Smart Zone `<=40%` savings, plus copyable MCP `context_pool` snippet (`context_pool { op: "put", project, key, kind, title, summary }`) using `.cmd-box` + `Copy` button (`copyTextSafe`) | Clear next step + copy confirmation in `[data-pool-live]` |
| **Filtered Empty** | `counts.total > 0 && filtered.length === 0` | `"No pool entries match your active filters."` + `<button data-pool-reset-filters>Reset Filters</button>` (+ quick `"Include stale"` button if hidden) | Keyboard-focusable recovery CTA |
| **Initial Load Error** | `!poolData && poolError` | `<div class="issue-row error" role="alert">` showing error + `<button class="btn-primary btn-sm" data-pool-refresh>Retry</button>` | `role="alert"` |
| **Refresh / Mutation Error** | `poolData && poolError` | Inline `<div class="issue-row error" role="alert">` above KPIs with `Retry` / `Dismiss`, keeping stale pool data visible & copyable | `role="alert"` |
| **Mutation Success** | Prune / Invalidate / Pack / Copy | Inline `.issue-row.info` / `.ok` banner (`"Pruned 3 stale entries"`, `"Context pack ready (2.1k tok)"`) + `[data-pool-live]` text | `aria-live="polite"` |

---

## 4. Galaxy Z Fold 7 Three-Tier Responsive & CSS Specification

### 4.1 Exact CSS Rules (`web/src/styles/views.css`)

```css
/* ==========================================================================
   Shared Worker Context Pool (S1-106 / S1-109)
   ========================================================================== */
.ctxpool-head-actions {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.ctxpool-title-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.ctxpool-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.ctxpool-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--muted);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ctxpool-kpi-wrap {
  container: ctxpool-kpis / inline-size;
}

.ctxpool-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

@container ctxpool-kpis (inline-size < 720px) {
  .ctxpool-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@container ctxpool-kpis (inline-size < 300px) {
  .ctxpool-kpi-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.ctxpool-kpi-card {
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 3px;
  min-width: 0;
}

.ctxpool-kpi-card.is-warn {
  border-color: rgba(245, 158, 11, 0.48);
}

.ctxpool-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ctxpool-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 220px;
  min-width: 0;
}

.ctxpool-search-input {
  width: 100%;
  min-width: 0;
  min-block-size: var(--target-size);
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: #080c15;
  color: var(--text);
  font-size: 12px;
}

.ctxpool-filter-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.ctxpool-kind-pills {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.ctxpool-workspace {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
  gap: 12px;
  align-items: start;
  min-width: 0;
}

.ctxpool-list-pane,
.ctxpool-detail-pane {
  background: #090e19;
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
}

.ctxpool-detail-pane {
  container: ctxpool-detail / inline-size;
}

.ctxpool-pack-bar,
.ctxpool-detail-head,
.ctxpool-pack-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ctxpool-entry-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-block-size: min(500px, 56dvh);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.ctxpool-entry-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
}

.ctxpool-pack-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 4px;
  cursor: pointer;
  flex-shrink: 0;
}

.ctxpool-entry-btn {
  flex: 1 1 auto;
  min-width: 0;
  text-align: left;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: pointer;
  min-block-size: var(--target-size);
}

.ctxpool-entry-btn:hover {
  border-color: var(--border-strong);
  background: var(--panel-2);
}

.ctxpool-entry-btn[aria-pressed="true"] {
  border-color: var(--cyan);
  background: #132038;
  box-shadow: inset 3px 0 0 var(--cyan);
}

.ctxpool-entry-top,
.ctxpool-entry-meta,
.ctxpool-entry-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.ctxpool-entry-title {
  font-weight: 700;
  font-size: 12.5px;
  color: var(--text-strong);
  overflow-wrap: break-word;
  margin-inline-end: auto;
}

.ctxpool-entry-key,
.ctxpool-file-path {
  font-size: 11px;
  color: var(--sky);
  overflow-wrap: anywhere;
}

.ctxpool-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

@container ctxpool-detail (inline-size < 360px) {
  .ctxpool-meta-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.ctxpool-detail-summary {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text);
  overflow-wrap: break-word;
}

.ctxpool-pack-pre {
  max-block-size: min(360px, 46dvh);
  overflow: auto;
  overflow-wrap: anywhere;
}

/* Native <dialog> Bottom Sheet (< 640px) & Destructive Confirmation Modal */
dialog.ctxpool-sheet-dialog,
dialog.ctxpool-confirm-dialog {
  display: none;
  padding: 0;
  border: 1px solid var(--border-strong);
  background: #0c1220;
  color: var(--text);
  box-shadow: var(--shadow-elevated);
}

dialog.ctxpool-sheet-dialog {
  margin: auto 0 0 0;
  width: 100%;
  max-width: 100%;
  max-height: 88dvh;
  border-inline: none;
  border-bottom: none;
  border-radius: 16px 16px 0 0;
  flex-direction: column;
}

dialog.ctxpool-confirm-dialog {
  margin: auto;
  width: min(440px, calc(100vw - 24px));
  max-width: 100%;
  border-radius: 12px;
  flex-direction: column;
}

dialog.ctxpool-sheet-dialog[open],
dialog.ctxpool-confirm-dialog[open] {
  display: flex;
}

dialog.ctxpool-sheet-dialog:modal,
dialog.ctxpool-confirm-dialog:modal {
  overscroll-behavior: contain;
}

dialog.ctxpool-sheet-dialog::backdrop,
dialog.ctxpool-confirm-dialog::backdrop {
  background: rgba(2, 6, 16, 0.76);
  backdrop-filter: blur(3px);
  overflow: hidden;
  overscroll-behavior: contain;
}
```

### 4.2 Three-Tier Responsive Rules (`web/src/styles/responsive.css`)

1. **Tier 2 — Galaxy Z Fold 7 Open / Unfolded (`@media (max-width: 1020px) and (min-width: 640px)` + `@media (horizontal-viewport-segments: 2)`):**
   - Preserve the **`1fr 1fr` side-by-side split** (`grid-template-columns: repeat(2, minmax(0, 1fr))`) for `.ctxpool-workspace` (Left: Filterable Pool Entries list; Right: Entry Detail / Context Pack Builder).
   - **Hinge-Alignment Math Inside Padded `.card-body`:** Because `.usage-view` and `.card-body` carry symmetric horizontal padding (`12px` + `13px`), do **not** apply raw `env(viewport-segment-width 0 0)` (which assumes `0px` outer padding and would cause ~52px horizontal overflow). Instead, match the `.team-roster-grid` / `.woc-grid` pattern in `responsive.css:421-432`:
     ```css
     @media (horizontal-viewport-segments: 2) {
       .ctxpool-workspace {
         grid-template-columns: repeat(2, minmax(0, 1fr));
         gap: max(12px, calc(env(viewport-segment-left 1 0) - env(viewport-segment-right 0 0)));
       }
     }
     ```
   - Hide `.kbd-hint` (`responsive.css:267`).

2. **Tier 1 — Galaxy Z Fold 7 Closed / Cover Screen (`@media (max-width: 639px)`):**
   - Stack `.ctxpool-toolbar` with `.ctxpool-search-wrap { flex: 1 0 100%; }` and horizontal-scrolling `.ctxpool-filter-strip`:
     ```css
     .ctxpool-filter-strip {
       width: 100%;
       flex-wrap: nowrap;
       overflow-x: auto;
       scrollbar-width: none;
       scroll-snap-type: x proximity;
       padding-bottom: 2px;
     }
     .ctxpool-filter-strip::-webkit-scrollbar { display: none; }
     ```
   - Single-column `.ctxpool-workspace { grid-template-columns: minmax(0, 1fr); }`.
   - Hide inline `.ctxpool-detail-pane { display: none !important; }` (matching `.board-view [data-side-panel="inspector"]` in `responsive.css:868`); opening any entry row or `Build Context Pack` launches `<dialog class="ctxpool-sheet-dialog" closedby="any">`.
   - Let `.ctxpool-entry-list` use `max-block-size: none; overflow-y: visible;` on `< 640px` so mobile users scroll smoothly inside `.usage-view`'s single `100dvh` scroller (already clearing `--cover-nav-h` + `env(safe-area-inset-bottom)` in `responsive.css:773-780`) without nested vertical scroll traps.
   - Pad `.ctxpool-sheet-dialog .sheet-body` and `.ctxpool-confirm-actions` with `max(16px, env(safe-area-inset-bottom, 0px))`.

3. **Touch Targets (`@media (pointer: coarse)` at bottom of `web/src/styles/responsive.css`):**
   - Respect the cascade invariant at `responsive.css:1-2` by placing all coarse-pointer rules at the **bottom** of `responsive.css`:
     - `.ctxpool-head-actions button`, `.ctxpool-pack-bar button`, `.ctxpool-detail-actions button`, `.ctxpool-filter-strip button`, `.ctxpool-entry-btn`, `.ctxpool-pack-check`, `.ctxpool-search-input`, `.ctxpool-budget-select`, `dialog.ctxpool-sheet-dialog button`, `dialog.ctxpool-confirm-dialog button` -> `min-block-size: 44px; min-inline-size: 44px;`
     - `.ctxpool-search-input`, `.ctxpool-budget-select` -> `font-size: max(1rem, 1em);` (prevents mobile browser zoom on input focus).
     - `.ctxpool-inline-check` -> `min-block-size: 44px; display: inline-flex; align-items: center; gap: 8px;`

4. **Light Theme (`web/src/styles/mcp-app-theme.css`):**
   - Add `:root[data-theme="light"]` overrides for `.ctxpool-kpi-card`, `.ctxpool-list-pane`, `.ctxpool-detail-pane`, `.ctxpool-search-input`, `.ctxpool-entry-btn`, `.ctxpool-entry-btn[aria-pressed="true"]` (`background: #dbeafe; border-color: #0284c7; color: #0f172a;`), `.ctxpool-entry-key` (`#0369a1`), and `dialog.ctxpool-sheet-dialog` / `dialog.ctxpool-confirm-dialog` so Antigravity & VS Code light themes preserve `>= 4.5:1` WCAG AA contrast.

5. **Forced Colors (`@media (forced-colors: active)`) & Reduced Motion:**
   - Apply `border: 1px solid CanvasText; background: Canvas; color: CanvasText;` to `.ctxpool-kpi-card`, `.ctxpool-list-pane`, `.ctxpool-detail-pane`, `.ctxpool-entry-btn`, `dialog.ctxpool-sheet-dialog`, `dialog.ctxpool-confirm-dialog`.
   - Apply `outline: 2px solid Highlight; outline-offset: -2px;` to `.ctxpool-entry-btn[aria-pressed="true"]`, and `outline: 2px solid Highlight; outline-offset: 2px;` on `:focus-visible`.
   - Never convey freshness by color alone: pair `.pill.ok`/`.warn`/`.err` with `● Fresh`, `◷ Stale`, `✕ Expired` text labels.
   - Respect `prefers-reduced-motion: reduce` (no bouncy animations; transitions covered by `tokens.css:204-207`).

---

## 5. Implementation & Post-Dev UX Verification Checklist (`S1-109`)

1. [ ] **Host & Scoping:** Context Pool mounts inside `UsageView` (`web/src/views/Usage.ts`), loads independently of `/api/usage/insights`, passes `project` & `workspace` on every request/mutation, and hides cross-project/cross-IDE chrome in `embed=1` & `mcpAppMode`.
2. [ ] **Zero Nested Interactive Controls:** Entry checkbox `<label><input type="checkbox"></label>` and entry select `<button>` are siblings inside `<li>`, never nested.
3. [ ] **360px–412px Cover Layout:** Zero horizontal page overflow; 2×2 KPI strip; horizontally scrollable filters; entry detail & pack preview open in `<dialog class="ctxpool-sheet-dialog" closedby="any">` with `44px` coarse tap targets and `env(safe-area-inset-bottom)` clearance above `.cover-bottom-nav`.
4. [ ] **640px–1020px Fold Open:** 2-column `1fr 1fr` split (Entries list left / Inspector & Pack right) with hinge-aware gap under `@media (horizontal-viewport-segments: 2)` and zero card overflow.
5. [ ] **>= 1021px Desktop:** 4-column KPI strip, spacious master-detail inspector, `.kbd-hint` visible, one-click `Copy Context Pack` (`copyTextSafe`), `Prune Stale (M)`, and modal-confirmed `Clear Pool` (`autofocus` on Cancel).
6. [ ] **State & A11y Completeness:** Initial loading `<progress>`, empty state with copyable MCP `context_pool` snippet, filtered-empty reset CTA, `role="alert"` error recovery, `[data-theme="light"]` contrast, and `@media (forced-colors: active)` legibility verified.
