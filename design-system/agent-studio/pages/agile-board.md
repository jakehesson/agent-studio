# Agile Board Page Specification (`Cycle 4` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved via Mockups review (`redesign-04-board`, `2026-12-14`, Incorporating Cycle 2 `Guide Notes` / `?` toggletip hidden-by-default alignment).
> **Master Baseline:** [`MASTER.md`](../MASTER.md) (**Precision Obsidian** Dark-First + **Light Paper** parity · **Signal Emerald** `#10B981` / `#047857`)
> **Interactive Reference Mockup:** [`docs/mockups/redesign-04-board/mockup.html`](../../../docs/mockups/redesign-04-board/mockup.html)
> **Source Targets for `frontend-engineer`:** `web/src/views/AgileBoard.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/components/WorkspaceOnboardingCard.ts`

---

## 1. Visual & Token Conformance (Zero Drift from `MASTER.md`)

1. **Neutral Carbon & Paper Surfaces:** Replace legacy `--panel` / `--panel-elevated` blue-cast tones with `MASTER.md` tokens (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`, `--surface-active`, `--border`, `--border-strong`).
2. **De-Pilled Technical Badges:**
   - Use `--radius-xs` (`4px`) for `.qa-gate-btn`, `.board-filter-chip`, `.stage-jump-btn`, `.k-type-tag`, `.k-pts`, `.k-owner`, `.k-ac-chip`, `.dep-tag`, `.sev-badge`, `.handoff-badge`, `.qa-chip`, `.state-tag`, and `.cp-badge`.
   - Reserve `--radius-pill` (`9999px`) strictly for shell `.as-sse-badge`, `.as-wait-btn`, and circular status dots (`.dot-swatch`).
3. **Unified `20×20` `1.5px` SVG Iconography:** Replace all Unicode board glyphs (`🛡`, `↻`, `●`, `⌕`, `✕`, `←`, `→`, `↳`, `✓`, `↗`) with `currentColor` inline `<svg aria-hidden="true">` icons.
4. **Typography & Micro-Caps Floor:** Enforce `>= 11px` floor on all technical tags, column counters, and table headers (`--font-mono` + `tabular-nums` for IDs, points, severity counts, and testrun IDs), and `12.5px–13px` readable comfort for card titles, acceptance criteria, notes, handoff prose, and tables.

---

## 2. Three-Tier Layout & `embed=1` Scoping

| Tier / Breakpoint | Grid / Split Contract | Key Adaptations |
| :--- | :--- | :--- |
| **Desktop (`>= 1021px`)** | `minmax(340px, var(--board-left, 0.63fr)) 10px minmax(300px, var(--board-right, 0.37fr))` | Draggable hairline `.panel-resizer` (`0.42–0.75`); sticky right rail (`max-height: min(690px, calc(100dvh - 180px))`) displaying stacked **Inspector**, **Open Bugs**, and **Testrun Checkpoint Matrix** cards |
| **Fold 7 Open (`640px – 1020px`)** | **Preserve `1fr 16px 1fr` side-by-side split** inside `100dvh`; `@media (horizontal-viewport-segments: 2)` binds columns to `env(viewport-segment-width 0 0)` & `(1 0)` + hinge gap | Hide `.as-primary-nav` & `.panel-resizer`; show 7-tab `.as-cover-bottom-nav` (`Board` active); right rail switches via `role="tablist"` (`Inspector \| Bugs (N) \| QA (N)`); left Kanban exposes `Focus Lane \| All Cols` toggle (`focus` default) |
| **Fold 7 Cover (`< 640px`)** | Single-pane `100dvh` switched via `role="tablist"` (`Board (N) \| Bugs (N) \| QA Runs (N)`) | Hide `.board-side-col` inline Inspector; tapping any card, list row, or bug opens native `<dialog closedby="any">` **Bottom Sheet** (`86dvh` max, drag handle, `Prev`/`Next`, Safari `pointerdown`/`pointerup` backdrop fallback, focus restoration on close) |
| **`embed=1` & Non-Studio Scoping** | Project/Workspace scoped | Hide Studio-only IDE pills & Session picker on Agile Board; in `embed=1` hide `#ctxProjectSelect` and display locked `.as-embed-chip` (`[Lock] [IDE] / workspace`) |

---

## 3. Sprint Header, Velocity & Adaptive KPI Strip

- **Sprint Header (`.board-header`):**
  - Milestone `<h1>`, interactive **QA Gate** button (`data-quick-filter="qa_blocked"`, `aria-pressed`, shield SVG + `QA Gate: N Blocked in Test` or `Clear`), `#boardSprintSelect` (`Sprint S1 (Active)`, closed sprints, `All Sprints`), latest build tag, sprint goal prose, **`Guide Notes`** toggle (`aria-pressed="false"` default), **`Refresh`**, and **`Live Studio`** Signal Emerald CTA (`.btn-primary`).
- **Sprint Velocity Track:**
  - Mono readout (`donePts / totalPts pts (pct%)` + `doneTotal done · active open`), semantic paired-color legend (`Done`, `Test`, `Dev`, `Design`, `Blocked` in expanded `pts`), and multi-segment horizontal bar (`--status-live-dot`, `--status-work-dot`, `--status-dev-dot`, `--status-think-dot`, `--status-idle-dot`, `--status-err-dot`).
- **Adaptive KPI Strip (`.kpi-container`, `container: kpis / inline-size`):**
  - 4 cards (`5` when handoffs exist): `In Progress` (`dev`/`design` count + `pts`), `In QA / Test` (warning highlight when `qaBlockedCount > 0`), `Done`, `Open Bugs` (`S1 · S2 · S3` mono breakdown), and `Handoff / Split`.
  - `@container kpis`: `< 720px` wraps 5-card grid to `3-col`; `< 460px` collapses cleanly to `2×2` (`kpi-card-handoff` spans `1 / -1`).
  - Active KPI state uses `--surface-active` + `2px solid var(--accent)` bottom indicator via `::after`.

---

## 4. Filter Toolbar, Lifecycle Lanes & Kanban / List Views

- **Filter Toolbar (`.board-toolbar`, `role="search"`):**
  - Search input (`#boardSearchInput` matching ID, title, role, type, `@owner`, deps) with SVG clear button.
  - Horizontal snap-scrollable quick filter chips (`All`, `Bugs (N)`, `Handoffs (N)`, `QA-Blocked (N)`, `Blocked (N)` when present, `Backlog (N)`, `Done (N)`).
  - `#boardTypeSelect` (`All Types`, `Story`, `Task`, `Bug`, `Spike`) + `#boardRoleSelect` (`All Roles` + discovered roles).
  - Contextual `role="status" aria-live="polite"` readout (`"14 of 18 items"`) + `Reset` button when filtered.
- **Lane Bar (`.board-lane-bar`):**
  - Horizontal stage jump chips (`Backlog` when shown, `Ready`, `Design`, `In Dev`, `In QA / Test`, `Blocked`, `Done`) with dot swatch + count.
  - `Focus Lane | All Cols` toggle (Tier 1 & Tier 2) + **`Kanban | List`** layout toggle (`role="group"`).
- **Kanban Cards (`.k-card`):**
  - `3px` type-coded left rail (`bug` red, `story` emerald, `task` sky, `spike` violet).
  - Top row: tabular mono ID, `4px` type tag, severity tag (`S1`–`S4`), `Handoff`/`Split` flag, `QA: Blocked`/`QA: Ready` chip, right-aligned `N pts`.
  - Title (`13px`, `line-height: 1.42`) + meta row (`role`, `@owner`, `N AC`, `split_from` / `deps`).
  - `Done` column caps compact view (`DONE_COMPACT_LIMIT`) with dashed expand button (`Show N earlier done items`); `Backlog` column supports header collapse toggle.
- **List View (`.issue-list-table`):**
  - Scrollable `role="region" tabindex="0"` semantic table (`ID`, `Title`, `Stage`, `Flags`, `Owner`, `Pts`) syncing selection with the Inspector / Cover Bottom Sheet.

---

## 5. Inspector, Open Bugs, Testruns & Toggleable Coaching

- **Item Inspector:**
  - Header (`ID · TYPE` + `Prev` / `Next` / `Close` icon buttons), state/points/severity/QA Gate badges, title, 2-col metadata grid (`Role`, `Owner`, `Sprint`, `Suite`), clickable `Split from` & `Depends on` jump buttons (`revealItemForFocus` auto-expands `done`/`backlog` & focuses target lane), **Required Verification Checkpoints** strip (`CP0`, `CP1`, `CP2` pass/fail/pending), expandable **Context Handoff / Split Brief** (`<details open>` with actor, context %, objective, summary, continuation brief, decisions, unresolved issues crimson callout, modified files, verified checks, remaining work, and split proposal cards), **Acceptance Criteria Checklist**, and reverse-chronological **Notes Timeline**.
- **Open Bugs Panel:** Severity-sorted (`S1 -> S4`), header severity summary (`S1 · S2 · S3`), clickable rows with `aria-pressed`.
- **Testrun Checkpoint Matrix:** Semantic `<table>` inside `role="region" tabindex="0"` with sticky column & row headers (`Run`, `Suite`, `Status`, `CP0`, `CP1`, `CP2`); clicking a run highlights linked items in a detail card below.
- **Hidden-by-Default Coaching Contract (Cycle 2 Cross-Cutting Sync):**
  - All coaching notes (`.board-coach-panel`, `.panel-takeaway`) are **hidden by default** on initial load to keep workspaces crisp.
  - Revealed either globally via the header **`Guide Notes`** toggle (`aria-pressed="false"` default) or per section via `?` / `(i)` toggletip buttons (`aria-expanded`, native `title` hover/focus hint + click-to-expand inline callout) on **Context Handoff** and **Testrun Checkpoint Matrix**.
- **Empty / Onboarding State:** Clean `.view-empty-card` with `npx agent-studio init` guidance and primary recovery CTA (`WorkspaceOnboardingCard` integration).

---

## 6. Accessibility & Ergonomic Invariants

- WAI-ARIA `role="tablist"` keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`) on Cover sub-tabs and Fold Open side-tabs; `Escape` closes inline Inspector (or `<dialog>`).
- `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }`
- `@media (prefers-reduced-motion: reduce)` collapses transitions/animations.
- `@media (forced-colors: active)` enforces `1px solid CanvasText` boundaries and `Highlight` focus/active indicators (`aria-current="page"`, `aria-selected="true"`, `aria-pressed="true"`).
- `@media (pointer: coarse)` MUST remain at the bottom of `responsive.css` enforcing `min-block-size: 44px` on all controls, filter chips, stage jumps, bug rows, and `.tip-toggle-btn`.
