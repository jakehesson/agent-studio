# Live Studio Page Specification (`Cycle 1` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved via Mockups review (`redesign-01-live-studio`, `2026-12-14`).
> **Master Baseline:** [`MASTER.md`](../MASTER.md) (**Precision Obsidian** Dark-First + **Light Paper** parity · **Signal Emerald** `#10B981` / `#047857`)
> **Interactive Reference Mockup:** [`docs/mockups/redesign-01-live-studio/mockup.html`](../../../docs/mockups/redesign-01-live-studio/mockup.html)
> **Source Targets for `frontend-engineer`:** `web/src/views/LiveStudio.ts`, `web/src/components/TopologySvg.ts`, `web/src/components/ActivityFeed.ts`, `web/src/components/ExecutionStepsCard.ts`, `web/src/components/QuestionCard.ts`, `web/src/components/PayloadInspector.ts`, `web/src/components/BehindResponseDrawer.ts`, `web/src/components/TimelineScrubber.ts`, `web/src/utils/panelResizer.ts`, `web/src/styles/studio.css`, `web/src/styles/responsive.css`

---

## 1. Visual & Token Conformance (Zero Drift from `MASTER.md`)

1. **Neutral Carbon & Paper Surfaces:** Replace all `#07090f` / `#090e19` / `#0d1424` / `#141c2e` blue-cast surfaces and radial-gradient blobs with semantic tokens (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`, `--surface-active`). Topology stage uses subtle dot-grid (`radial-gradient(var(--canvas-dot) 1px, transparent 1px)` over `--surface-sunken`).
2. **De-Pilled Technical Badges:**
   - Use `--radius-xs` (`4px`) for `.st-tag` (agent/event states), `.tier-tag` (model/tier/question type), `.tag-ide` (`AGY`/`CLAUDE`/`VSC`), and `.f-chip` filter chips.
   - Reserve `--radius-pill` (`9999px`) strictly for `.as-sse-badge`, `.as-wait-btn`, `.live-pill`, and circular status dots.
3. **Unified `20×20` `1.5px` SVG Iconography:** Replace all Unicode symbols (`⏮ ◀ ▶ ⏸ ▶|`, `▾`, `▸`, `⤢`, `✕`, `↺`, `●`, `🔌 📋 🌐 ⚡ 📁`) with `currentColor` inline SVGs (`aria-hidden="true"`).
4. **Numeric Alignment:** Use `--font-mono` + `font-variant-numeric: tabular-nums` on timecodes, context %, token counts, tool/message counts, and KPI strips.

---

## 2. Three-Tier Layout & `embed=1` Scoping

| Tier / Breakpoint | Grid / Split Contract | Key Adaptations |
| :--- | :--- | :--- |
| **Desktop (`>= 1021px`)** | `minmax(280px, var(--studio-left, 1.32fr)) 10px minmax(310px, 1fr)` (with Behind Drawer: 3-pane `1.05fr / 10px / 1fr / 10px / 340px`) | Draggable hairline resizers; inline `42%` Payload Inspector; keyboard hints visible in Scrubber |
| **Fold 7 Open (`640px – 1020px`)** | **Preserve `1fr 16px 1fr` side-by-side split** inside `100dvh`; `@media (horizontal-viewport-segments: 2)` binds columns to `env(viewport-segment-width 0 0)` & `(1 0)` + hinge gap | Hide top `.as-primary-nav` & `.tl-kbd-hint`; show 7-tab bottom nav; `BehindResponseDrawer` overlays left Topology pane (`width: calc(50% - 18px)`) so Messages + QuestionCard stay visible on right segment |
| **Fold 7 Cover (`< 640px`)** | Single-pane `100dvh` (`data-cover-pane="topology" \| "feed"`) | Hide `.topo-legend`, `.tl-timecode`, `.stream-inspector-slot`; expose `← Topology` back button in Stream head; open Inspector, Checklist Expand, and Session Picker in `<dialog closedby="any">` bottom sheets (with Safari pointerdown/pointerup fallback); `BehindResponseDrawer` docks as bottom sheet (`max-height: 78%`) |
| **`embed=1` & `mcpAppMode`** | Scoped single-IDE / single-workspace | Hide `#ctxProjectSelect` & `.ide-pills`; show locked `.as-embed-chip` (`[Lock] [IDE] / workspace`); in `mcpAppMode` also hide Mockups tab & bottom-nav item |

---

## 3. Agent Topology Pane (`TopologySvg.ts`)

- **Header:** Title + paired dot+text Status Legend (`Thinking`, `Working`, `Waiting`, `Blocked`, `Done`) + `Basic | Detailed` detail switch (visible in Grouped mode) + `Grouped | Mesh` mode switch + `Reset Auto` (when manually overridden) + Mesh Zoom toolbar (`role="toolbar"` `+` / `−` / `Fit` + zoom % readout) + `Clear Filter` when filtered.
- **Filter Strip:** Single horizontal scrollable row (`overflow-x: auto; scrollbar-width: none; scroll-snap-type: x proximity`) with `All Nodes`, `Active & Waiting (N)`, `Completed (N)`, and clickable External Systems / MCP pills (`agent-studio MCP`, `Workspace Files`, `Shell / Build`, `Agile Board`).
- **Node Card Anatomy (Grouped):**
  - `3px` semantic left rail (`--rail-color`), clickable agent name button (`aria-pressed`), `4px` model/tier + status tags, truncated summary line.
  - **Context Window Micro-Meter:** Displays `CTX XX.X%` and `used / window` with tick markers at **`40%` (Smart Zone limit)**, **`55%` (Handoff advisory)**, and **`70%` (Compact threshold)** (`--zone-smart`, `--zone-drift`, `--zone-compact`).
  - `Detailed` sub-run list, clickable `Live Steps` pill (`done/total` + segmented bar), tool/msg counters, `[N msg]` thread launcher, `Needs Input` jump button (when `pendingPrompt`), and IDE badge.
  - Orthogonal SVG bus connectors (`#groupedBusSvg`) wiring Root Orchestrator -> Active/Completed cards.
- **Mesh View:** Concentric Core / Active / Standby rings with pan gesture (`pointerdown/move/up`), zoom (`viewBox` scaling), curved cross-agent peer comms arcs, clickable `[N msg]` pills, and step-ring progress segments.
- **Empty / Disconnected Overlay:** Clean bordered empty card with `Load / Reconnect` and `Doctor → Send Test Event` recovery buttons.
- **Bottom KPI Strip:** `@container pane (inline-size < 430px)` converts `4-col` (`Agents`, `Active`, `Tool Calls`, clickable `Messages →`) into a `2×2` grid.

---

## 4. Activity Stream, Checklist & Resizable Tabbed `Waiting on you` Dock

- **Stream Controls:** `Summary | Detailed` verbosity toggle, live event counter, pending prompt alert banner (`#pendingBar`, hidden when viewing `Messages`), single-row `role="tablist"` filters (`All`, `Messages [N]`, `Board`, `Errors`, `Usage`) with `2px` `--accent` underline (`aria-selected="true"`), and dismissible active-agent filter banner.
- **Execution Checklist Dock (`ExecutionStepsCard`):** Collapsible card (`aria-expanded`) with multi-agent horizontal switcher, segmented progress bar, SVG status icons (`done`, pulsing `in_progress`, `pending`, `failed`), `Expand` modal trigger, and click-to-jump event linkage.
- **Messages (`SMS`) + Resizable & Tabbed `Waiting on you` Dock (`ActivityFeed.ts` + `QuestionCard.ts`):**
  - `.sms-wrap` uses `flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;` with `.sms-stream` (`flex: 1 1 0; min-height: 64px; overflow-y: auto`) above `.sms-prompt-dock`.
  - **Vertical Resize Handle (`#promptResizer`):** Clean `10px` (`22px` under `@media (pointer: coarse)`) horizontal separator (`role="separator"`, `aria-orientation="horizontal"`, `tabindex="0"`) with centered `38px × 4px` grip pill ONLY (**no text hints or pixel readout noise on the resize bar**).
    - Pointer drag (`setPointerCapture`) adjusts `--prompt-dock-h` from `minH: 136px` up to `maxH: Math.max(240, Math.round(wrapH * 0.86))` (`86%` of `.sms-wrap`).
    - Keyboard support: `ArrowUp` / `ArrowDown` (`±24px`, `Shift ±64px`), `Home` (maximize to `86%`), `End` (reset to `~265px` default); `dblclick` toggles maximize/restore.
    - Persist user-resized height in `sessionStorage` (`agent-studio:sms-prompt-h`) across SSE snapshot updates.
  - **Pinned Dock Header & Footer:** `.qc-dock-head` (`Waiting on you · <agent> · N questions`, collapse toggle `aria-expanded`, `Expand / Restore` button `aria-pressed`) and `.qc-foot-actions` (`Send Answer`, `← Prev`, `Next →`, `Cancel`, live status) stay pinned and clickable while `.qc-scroll-body` scrolls internally (`overscroll-behavior: contain`).
  - **Horizontal Tabbed Multi-Question List (`.qc-step-bar`):** Preserve horizontal `role="tablist"` question tabs (`1. Header ✓`, `2. Header`, ... + `n/m answered` counter) with `overflow-x: auto; scrollbar-width: none; scroll-snap-type: x proximity;` and `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard switching so users switch questions horizontally and resize vertically to read long options without clipping.

---

## 5. Payload Inspector, Behind Trace & Docked Timeline Scrubber

- **Payload Inspector:** Compact `empty` bar when idle; expands inline (`42%` height) on Desktop/Fold Open or opens `<dialog closedby="any">` bottom sheet on Fold Cover (`< 640px`), preserving `<details>` expansion and scroll position across live updates.
- **Behind This Response Drawer:** 3rd split column on Desktop (`has-behind-drawer`), left-pane overlay on Fold Open, bottom sheet on Fold Cover.
- **Docked Timeline Scrubber (`.timeline-bar`):** `role="region"` fixed footer with `role="group"` transport (`Home`, `Prev`, `Play/Pause` solid Signal Emerald CTA, `Next`, `1×/2×/4×`), `role="slider"` track with kind-colored event ticks and amber history state when scrubbed behind tail, desktop-only keyboard hint (`Space · ←/→ · Home · L`, hidden `<= 1020px`), tabular timecode + event index (hidden `< 640px`), and `LIVE` / `LIVE (-N)` snap pill.

---

## 6. Accessibility & Ergonomic Invariants

- `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }`
- `@media (prefers-reduced-motion: reduce)` collapses transitions/animations.
- `@media (forced-colors: active)` enforces `1px solid CanvasText` boundaries and `Highlight` focus/active underlines (`aria-current="page"`, `aria-selected="true"`, `.prompt-resizer-pill`).
- `@media (pointer: coarse)` MUST remain at the bottom of `responsive.css` enforcing `min-block-size: 44px` on all interactive controls, question tabs, and timeline buttons.
