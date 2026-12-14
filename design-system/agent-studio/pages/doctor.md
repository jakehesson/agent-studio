# Doctor & Guides Page Specification (`Cycle 6` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved as-is via Mockups review (`redesign-06-doctor`, `2026-12-14`).
> **Master Baseline:** [`MASTER.md`](../MASTER.md) (**Precision Obsidian** Dark-First + **Light Paper** parity · **Signal Emerald** `#10B981` / `#047857`)
> **Interactive Reference Mockup:** [`docs/mockups/redesign-06-doctor/mockup.html`](../../../docs/mockups/redesign-06-doctor/mockup.html)
> **Source Targets for `frontend-engineer`:** `web/src/views/Doctor.ts`, `web/src/components/IdeUsageGuides.ts`, `web/src/components/WorkspaceOnboardingCard.ts`, `web/src/components/UninstallDialog.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`

---

## 1. Visual & Token Conformance (Zero Drift from `MASTER.md`)

1. **Neutral Carbon & Paper Surfaces:** Replace all legacy blue-cast `#0b1322` / `#080c15` / `#18243d` / `#172554` surfaces in Doctor banners, telemetry path boxes, guide cards, and `.gitignore` target buttons with semantic tokens (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`).
2. **De-Pilled `4px` Technical Badges:**
   - Use `--radius-xs` (`4px`) for `.st-tag` (`HEALTHY`, `WARNINGS`, `PASS`, `WARN`, `FAIL`, `DETECTED`, `NOT FOUND`, `MANAGED`, `SHARED`) and `.tag-ide` (`AGY`, `CLAUDE`, `VSC`).
   - Active filter buttons (`.check-filter-btn[aria-pressed="true"]`), `.gi-target-btn[aria-checked="true"]`, `.guide-tab[aria-selected="true"]`, and `.guide-notes-btn[aria-pressed="true"]` pair background elevation with a `2px solid var(--accent)` bottom indicator (WCAG 1.4.1 non-color cue).
3. **Unified `20×20` `1.5px` SVG Iconography:** Replace all Unicode/emoji status glyphs (`✓`, `⚠`, `✕`, `↻`, `⚡`, `📖`, `🛡`) with inline `currentColor` SVGs (`aria-hidden="true"`).
4. **Hidden-by-Default Coaching & Toggletips (Cross-Cycle Sync):**
   - Plain-English explanation callouts (`.guidance-strip` / `.help-callout`) stay **hidden by default** on initial load to avoid clutter.
   - Expose via a header **`Guide Notes`** toggle (`aria-pressed="false"` default) and per-section `?` toggletip buttons (`aria-expanded`, hover/focus CSS `data-tip` + click-to-expand inline `.help-callout`).
5. **Typography & Numeric Alignment:** Body prose `12.5px–13.5px` (`line-height: 1.5`), monospace paths/commands `11.5px–12px` with `font-variant-numeric: tabular-nums`, and `11px` micro-caps floor.

---

## 2. Three-Tier Layout, `embed=1` & `mcpAppMode` Scoping

| Tier / Mode | Grid / Split Contract | Key Adaptations |
| :--- | :--- | :--- |
| **Desktop (`>= 1021px`)** | Top workspace header + scrollable `.view-panel.doctor-view`; 3-col `.ide-cards-grid`, 2-col `.doctor-bottom-grid`, `1.15fr 1fr` `.gi-workspace`, 3-col `.reeval-steps`, 2-col `.guide-two-col` | All cards use `min-width: 0; max-width: 100%` so long CLI snippets and paths scroll inside `.code-scroll` / `.table-scroll` (`role="region" tabindex="0"`) without page overflow |
| **Fold 7 Open (`640px – 1020px`)** | Preserve **`1fr 1fr`** side-by-side splits across `.ide-cards-grid:not(.is-single-ide)`, `.doctor-bottom-grid`, `.guide-two-col`, `.gi-workspace`, `.mi-health-layers`, `.reeval-steps`, `.woc-grid`, `.ud-toggles`; `@media (horizontal-viewport-segments: 2)` aligns gap to `calc(env(viewport-segment-left 1 0) - env(viewport-segment-right 0 0))` | Hide top `.as-primary-nav` & `.kbd-hint`; show 7-tab bottom nav; 3rd IDE card and 3rd Re-eval step wrap into left segment rather than spanning across the physical hinge |
| **Fold 7 Cover (`< 640px`)** | Single-column `1fr` card flow inside `100dvh`; 4-col `.kpi-strip`, `.gi-kpi-grid`, `.ud-summary-strip` collapse to `2×2` (`@container` + `< 640px` fallback) | Hero action buttons stack full-width; guide tabs remain single-row horizontal scroll (`overflow-x: auto`); Uninstall & Diagnostics modals dock as bottom sheets (`margin: auto 0 0 0; border-radius: 14px 14px 0 0`) |
| **`embed=1` & `mcpAppMode`** | Host-scoped single IDE (`Antigravity` / `Claude Code` / `VS Code`) | Hide `#ctxProjectSelect`, show locked `.as-embed-chip`; render single-IDE `.ide-cards-grid.is-single-ide`, filter checks/advisories/GitIgnore/Re-eval hints to host IDE, hide `PreToolUse` guardrail row when locked to Antigravity, lock `#ide-usage-guides` directly to host IDE (no tablist). In `mcpAppMode`, hide Mockups nav item and keep Git Ignore / Uninstall read-only with copyable CLI commands |

---

## 3. Core Diagnostic & Guide Modules (`Doctor.ts`)

1. **Workspace Health Banner (`.doctor-hero`):**
   - Title + semantic status tag (`HEALTHY` / `WARNINGS` / `FAIL`) + verification timestamp tag + `?` toggletip.
   - Actions: `Usage Guides` jump, `Export Report` (opens sanitized JSON diagnostics & feedback dialog), `Re-run Doctor`, danger-outline `Uninstall…`, and Signal Emerald CTA `Send Test Event` (live `sending` -> `awaiting_sse` -> `confirmed` round-trip probe banner with `role="status"`).
   - `@container doctor-hero (max-width: 560px)` shifts 4-col KPI strip (`Node Runtime`, `team.yaml`, `IDEs Detected` / `Host IDE`, `Config Drift`) to `2×2`.
2. **IDE Adapter Health Matrix (`.ide-cards-grid`):**
   - Standalone renders `Antigravity`, `Claude Code`, `GitHub Copilot / VS Code`; `embed=1` renders only the locked host IDE.
   - Displays `DETECTED` / `NOT FOUND`, `Adapter Health`, `MCP Server Wired`, `Telemetry Hooks`, tabular `Discovered Sessions`, copyable telemetry path box, drift status + one-click `Sync CLI`, and `View <IDE> Guide →`.
3. **Migration Advisories & Model Index Health:**
   - Advisories filtered by `lockedIde` with severity tag, affected file path, and copyable fix command (`npx agent-studio upgrade --dry-run`).
   - Model Index shows `Policy: prefer-fallback`, health tag, `?` toggletip, `Copy CLI` (`agent-studio models show`), and 2-col `Workspace Overlay` / `Global Overlay` status cards.
4. **Guardrails & Structured Check Ledger (`.doctor-bottom-grid`):**
   - Left: `Guardrails & Enforcement` (`Orchestrator Read-Only Tool Allowlist`, `Server-Side MCP QA Gate`, `PreToolUse / preToolUse Hook Protection` hidden when `lockedIde === "antigravity"`).
   - Right: `Structured Check Ledger` with `All | Issues (N)` filter toggle, `npx agent-studio doctor` copy button, and per-check remediation CLI copy buttons.
5. **Git Ignore & Solo-Use Isolation (`S1-125`):**
   - Target radiogroup (`.gitignore` vs `.git/info/exclude` with Arrow key support), `@container` 4->2×2 KPI strip, `Recommended | Clear` presets, categorized checkboxes (`Exclusive`, `Shared Mixed`, collapsible `<details>` `Optional Docs`), already-tracked file remediation (`git rm --cached`), live `<details open>` Managed Block Preview, and `Refresh | Remove Managed Block | Apply` bar with `role="status"` announcements.
6. **Team Re-evaluation Audit & Per-IDE Setup Guides (`IdeUsageGuides.ts`):**
   - 3-step Re-evaluation workflow (`Refresh Stock Templates`, `Run team-setup Audit Mode`, `Recompile & Verify`).
   - Accessible `role="tablist"` (`ArrowLeft`/`ArrowRight`/`Home`/`End` + single-row scroll) switching between `Antigravity`, `Claude Code`, and `GitHub Copilot / VS Code` (hidden in `embed=1`), with 2-col Setup CLI blocks, ready-to-paste prompts, scrollable Generated Files table, 4-step Sprint Loop, and Path Override troubleshooting.
7. **Unconfigured Onboarding & Uninstall Dialog (`WorkspaceOnboardingCard.ts`, `UninstallDialog.ts`):**
   - `unconfigured` / `manifest_invalid` states render IDE selector checkboxes (or locked host IDE chip), live `npx agent-studio init` CLI box, artifact preview list, `Set Up Workspace` primary CTA, and Setup Guides below.
   - `UninstallDialog` uses native `<dialog closedby="any">` (with Safari backdrop fallback + `overscroll-behavior: contain`), `Keep Agile Board` + `Global scope` toggles, 4-col summary counts, itemized `<details>` sections, safety acknowledgement checkbox, and `Cancel` (`autofocus`) / `Confirm Uninstall` actions.

---

## 4. Accessibility & Ergonomic Invariants

- **Copy Feedback (Modern Web Guidance):** Never disable copy buttons while displaying `"Copied"` feedback; update button state (`data-copied="true"` / `data-failed="true"`) and announce to a shared `role="status"` live region (`\u00A0` dedup for repeated VoiceOver reads).
- **Focus & Contrast:** `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }`.
- **Reduced Motion & Forced Colors:** Include `@media (prefers-reduced-motion: reduce)` and `@media (forced-colors: active)` (`Canvas`, `CanvasText`, `Highlight` borders/underlines).
- **Coarse Touch Targets:** Keep `@media (pointer: coarse)` at the bottom of `responsive.css` enforcing `min-block-size: 44px` on `.btn`, `.copy-btn`, `.guide-tab`, `.gi-target-btn`, `.check-filter-btn`, `.help-toggle-btn`, `.guide-notes-btn`, `.woc-ide-toggle`, and `22px × 22px` checkboxes.
