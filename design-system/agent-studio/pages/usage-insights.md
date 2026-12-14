# Usage Insights Page Specification (`Cycle 2` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved as-is via Mockups review (`redesign-02-usage` v4, `2026-12-14`).
> **Master Baseline:** [`MASTER.md`](../MASTER.md) (**Precision Obsidian** Dark-First + **Light Paper** parity · **Signal Emerald** `#10B981` / `#047857`)
> **Interactive Reference Mockup:** [`docs/mockups/redesign-02-usage/mockup.html`](../../../docs/mockups/redesign-02-usage/mockup.html)
> **Source Targets for `frontend-engineer`:** `web/src/views/Usage.ts`, `web/src/components/ContextPoolPanel.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`

---

## 1. Visual & Token Conformance (Zero Drift from `MASTER.md`)

1. **Neutral Carbon & Paper Surfaces:** Replace all legacy blue-cast `#090e19`, `#070b14`, `#0a0f1a`, `#080c15`, `#0d1424`, `#0c1220`, `#1a2744`, and `#132038` surfaces in `views.css` with semantic tokens (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`, `--surface-active`).
2. **Restrained Chart Palette:** Use semantic instrument variables (`--chart-cache` emerald `#10B981`/`#059669`, `--chart-cache-write` cyan `#22D3EE`/`#0891B2`, `--chart-fresh` blue `#60A5FA`/`#0284C7`, `--chart-output` indigo `#818CF8`/`#4F46E5`, `--chart-reasoning` violet `#C084FC`/`#7C3AED`, `--chart-drift` amber `#F59E0B`/`#D97706`, `--chart-compact` rose `#F43F5E`/`#E11D48`) with hairline dashed gridlines (`--chart-grid`).
3. **De-Pilled `4px` Technical Tags & SVG Iconography:** Replace all `.pill` circles and Unicode glyphs (`↻`, `●`, `◷`, `✕`, `✓`, `⚠`, `▾`) with `--radius-xs` (`4px`) `.tag` / `.tag-ide` badges and `20×20` `1.5px` stroke `currentColor` inline SVGs (`aria-hidden="true"`).
4. **Readable Typography (`tabular-nums`):** Tables at `12.5px` (`padding: 9px 11px`), prose/callout notes at `12.5px–13.5px`, micro-caps floor at `11px`, and `--font-mono` + `font-variant-numeric: tabular-nums` on every numeric KPI, chart axis, token count, credit, USD, and delta.

---

## 2. Information Architecture & Section Order (Approved Hierarchy)

Place **Charts & Diagnostics above Shared Worker Context Pool** so visual telemetry stays above the fold:

1. **ContextBar (Non-Studio Scoping):** Hide Studio-only IDE pills & Session picker. Show `#ctxProjectSelect` in Standalone; hide it and show `.as-embed-chip` (`[Lock] [IDE] / workspace`) in `embed=1`.
2. **Usage Scope Header & Filter Toolbar (`.usage-scope-bar`):**
   - Header actions: `Guide Notes` toggle (`aria-pressed="false"` default), `Efficiency Playbook` modal trigger, `Refresh`, `History (N)`, primary Signal Emerald CTA `Run Retrospective`.
   - Filter toolbar (`role="toolbar"`): Time window (`24h`, `7d`, `30d`, `Sprint S1`, `All`), Display metric (`Credits`, `Tokens`, `%`), `Multi-agent only` toggle (`aria-pressed`), and IDE filter (`All IDEs`, `Antigravity`, `Claude Code`, `VS Code` — **hidden in `embed=1`**).
3. **Executive Efficiency Digest (`.efficiency-digest`):** Plain-English summary (`Efficiency Score · XX / 100`, cache savings in USD/%, top actionable saving opportunity, and `Inspect Top Saving` button).
4. **KPI Summary Strip (`.kpi-container`):** `@container kpis` (`5-col` -> `3-col` `< 980px` -> `2-col` with 5th spanning full width `< 540px`). Spelled-out titles (`Total Spend`, `Cache Savings`, `Smart Zone Health`, `Tool Loop Friction`, `Avg per Session`) with 1-line plain-English target caption (`.kpi-target`).
5. **Actionable Efficiency Insights Rail (`.insights-rail`):** Severity-sorted cards (`3-col` desktop -> `2-col` Fold Open -> `86%` horizontal snap cards `< 640px`) pairing **Evidence** with a dedicated **Why it helps + Next step** action box (`.insight-action-box`) and `Inspect in Retro` button.
6. **Activity & Spend Trend + Token Composition & Categories (`.split-grid-asym`):**
   - **Trend Chart:** Y-axis scale + dashed hairline gridlines + stacked `Cache Read` / `Fresh Compute` buttons + `32px` top headroom for centered floating hover/focus tooltip (`#trendTooltip`) + pinned readout bar + **`Chart | Table` segmented fallback**.
   - **Token Composition & Categories:** 5-segment stacked bar linked to interactive legend buttons (`aria-pressed`) and live **Token Explainer box** (`.comp-explainer`) explaining what the selected segment pays for and how to optimize it, followed by Work Category bars.
7. **Diagnostics Grids (`.split-grid`):**
   - **Row A (`Role Leaderboard & Tier Compliance` | `Tool Churn & 2-Strike Violations`):** Spelled-out column headers (`Configured → Used Tier`, `Turns`, `Cache %`, `Smart Zone`, `Spend`; `Tool`, `Calls / Err`, `Bursts`, `2-Strike Loops`, `Est. Waste`).
   - **Row B (`Context Health & Delegation Overhead` | `IDE Benchmark Comparison`):** Context Health expands `.is-single-col` when `IDE Benchmark Comparison` is hidden in `embed=1`.
8. **Recent Sessions & Baseline Ledger + Retrospective History (`.split-grid-asym`):** Clickable/sortable session rows (`Retro` + `Studio` actions) + expandable `docs/retrospectives/*.md` history (`<= 4 KB cap`).
9. **Shared Worker Context Pool (`ContextPoolPanel.ts`):** Docked below Sessions with a collapsible `Collapse / Expand` body and guided onboarding (see §4).

---

## 3. Hidden-by-Default Coaching Notes & Playbook UX

- **Zero Default Card Clutter:** All card-level `.guide-callout` strips MUST remain **hidden by default** (`data-guides="off"`, `data-card-guide="closed"`).
- **Per-Card `(i)` Toggletips (`.card-help-btn`):** Placed beside `.card-title` inside `position: relative` `.card-head` (so `left: 12px; max-width: calc(100% - 24px)` tooltips never clip on narrow panes). Hover/focus displays `data-tip` when `aria-expanded="false"`; clicking toggles that individual card's `.guide-callout` (`aria-expanded="true"`).
- **Global `Guide Notes` Switch & `Efficiency Playbook` Modal:** Header `Guide Notes` toggle expands/collapses all `.guide-callout` notes simultaneously; `Efficiency Playbook` opens a `<dialog closedby="any">` 4-card reference explaining **Prompt Caching (`>= 65%`, `4,096 tok` floor)**, **Smart Zone (`<= 40%` / `55%` handoff)**, **Model Tier Discipline**, and **2-Strike Error Breaker**.

---

## 4. Shared Worker Context Pool Guided Workflow (`ContextPoolPanel.ts`)

1. **Collapsible 3-Step Visual Workflow (`.pool-howto-panel`):** Explains how it works and how to utilize it via `How It Works` (`aria-expanded`) + `Hide Guide` + `Copy Agent Instruction` (`Use context_pool { op: "pack", maxTokens: 4096 } before scanning 3+ files.`):
   - **Step 1 · Agents Publish Once (SHA-256 Tracked)** (`context_pool { op: "put" }`, auto-flags `Stale` when referenced files change on disk).
   - **Step 2 · Bundle a 4,096+ Token KV Prefix** (`Build Context Pack`).
   - **Step 3 · Paste into Chat or Auto-Pull via MCP** (`Copy Pack` / `Prune Stale`).
2. **Entry Detail & Pack Builder Enhancements:**
   - Entry Detail shows explicit SHA-256 freshness explanation, `Copy MCP Get` (`context_pool { op: "get", key: "..." }`), `+ Include in Pack`, and `Open Pack Builder →`.
   - Context Pack Builder features a live **KV Prompt Cache Floor Meter** (`tokSum / 4,096` progress bar) plus a **2-column Utilization Guide** (`Option A · Manual Paste` vs `Option B · Agent Auto-Load`).

---

## 5. Accessible Tables, Dialogs, Copy Contract & Fold 7 Tiers

- **Sortable Tables (*Modern Web Guidance* `sortable-table` + `responsive-table`):** `<button type="button" class="sort-btn" aria-description="Sortable">` inside `<th scope="col" data-type="text|number">`, `aria-sort="ascending|descending"` exclusively on the active `<th>`, `Intl.Collator` / numeric `data-value` comparison, `tbody.moveBefore()` (with `appendChild` fallback), and `role="status"` live sort announcements. Below `490px` (`@container usage-card`), show `.table-sort-bar` `<select>` alongside stacked card rows (`@container (inline-size < 470px)`).
- **Copy Buttons Contract:** NEVER disable copy buttons while displaying `"Copied ✓"` feedback; set `data-copied="true"`, restore original label via `dataset.origLabel`, and announce via shared `role="status"` live region.
- **Native `<dialog closedby="any">` Sheets & Drawers:** Retrospective slide-over drawer (`min(640px, 100vw)` on Desktop/Fold Open -> `90dvh` bottom sheet `< 640px`), Context Pool mobile sheet (`< 640px`), and Efficiency Playbook modal MUST include Safari `pointerdown`/`pointerup` outside-bounds close fallback when `!("closedBy" in HTMLDialogElement.prototype)`.
- **Galaxy Z Fold 7 Three-Tier Ergonomics:**
  - **Tier 1 Cover (`< 640px`):** Single-screen `100dvh`, bottom nav (`env(safe-area-inset-bottom)`), horizontal scrollable filter strip, horizontal scroll-snap Insights carousel, stacked table cards + mobile sort selector, bottom-sheet Inspector/Retro dialogs.
  - **Tier 2 Open (`640px–1020px`):** Preserve **`1fr 1fr` side-by-side splits** across `.split-grid`, `.split-grid-asym`, `.insights-rail` (`2-col`), and `.ctxpool-workspace`, honoring `@media (horizontal-viewport-segments: 2)` (`env(viewport-segment-width ...)` + hinge gap).
  - **Tier 3 Desktop (`>= 1021px`):** Full multi-column analytics layout (`1.32fr 1fr` asymmetric trend/sessions rows + `1fr 1fr` diagnostic rows).
- **Accessibility Cascade:** Include `:focus-visible`, `@media (prefers-reduced-motion: reduce)`, `@media (forced-colors: active)`, and keep `@media (pointer: coarse)` (`min-block-size: 44px` on all buttons, toggles, sort controls, `.card-help-btn`, and bottom nav) at the bottom of `responsive.css`.
