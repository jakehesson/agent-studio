# Agent Team Page Specification (`Cycle 3` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved as-is via Mockups review (`redesign-03-team`, Rev 2, `2026-12-14T02:54:36Z`).
> **Master Baseline:** [`MASTER.md`](../MASTER.md) (**Precision Obsidian** Dark-First + **Light Paper** parity · **Signal Emerald** `#10B981` / `#047857`)
> **Interactive Reference Mockup:** [`docs/mockups/redesign-03-team/mockup.html`](../../../docs/mockups/redesign-03-team/mockup.html)
> **Source Targets for `frontend-engineer`:** `web/src/views/Team.ts`, `web/src/components/ModelIndexDialog.ts`, `web/src/components/WorkspaceOnboardingCard.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`

---

## 1. Information Architecture & Noise Reduction Contract

Cycle 3 Rev 2 replaces the legacy 3,500px vertical card/badge wall with a calm **`100dvh` 3-tab workspace** inside `.team-shell`:

1. **Compact Header (`.team-header`):**
   - Title `Agent Team` (`18px–20px`, `600`, `-0.02em`), subtle live sync status (`Synced · .agent-team/`), `Guide Notes` toggle (`aria-pressed="false"` by default), `Edit Model Index` (`Model Index` in MCP App mode), and `Refresh` button.
   - Three `role="tablist"` tabs with `border-block-end: 2px solid var(--accent)` active underline and `ArrowLeft` / `ArrowRight` keyboard switching:
     - **`Team Roster (N)`** — Default workspace landing tab.
     - **`Prompts & Skills (N)`** — Unified Master-Detail Explorer for compiled definitions and skills.
     - **`Routing & Guardrails`** — Global model routing policy, workflow lifecycle, context Smart-Zone thresholds, and `CP0`/`CP1` verification checkpoints.
2. **Hidden-by-Default Guide Notes & `?` Toggletips:**
   - Keep `.guide-callout` coaching strips **hidden by default** on initial load (aligns with Cycle 2/4/5/6 cross-cutting consensus).
   - Expose per-section `?` toggletip buttons (`aria-expanded`, hover/focus `data-tip` tooltip, click-to-expand inline callout) and the header `Guide Notes` toggle to expand/collapse all notes together.
3. **Visual & Token Conformance:**
   - Replace all legacy `#060911` / `#080d18` / `#0a0f1a` / `#0c1322` / `#141c2e` blue-cast surfaces with `MASTER.md` semantic tokens (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`, `--surface-active`).
   - Use `--radius-xs` (`4px`) for role/tier/IDE/capability tags; reserve `9999px` pill radius strictly for status dots, `.as-wait-btn`, `.as-sse-badge`, and `?` toggletips.
   - Use unified `20×20` `1.5px`-stroke inline SVGs for checks, locks, copy, refresh, sliders, search, and arrows (`aria-hidden="true"`).
   - Never disable copy buttons while showing copied feedback; update status via shared `role="status" aria-live="polite"` announcer (`\u00A0` dedup).

---

## 2. Tab 1: `Team Roster` (Calm Master-Detail Workbench)

- **Slim Top Summary Strip (`.roster-summary-strip`):** Single compact line showing `Policy: <active>`, `Questions: <Studio Direct | Native IDE>`, `Smart Zone: <= 45%`, plus quick jump buttons `+N Custom Agent ->` (jumps to Tab 2 filtered to `Project / Custom`) and `Routing Settings ->` (jumps to Tab 3).
- **Left Master Pane (`.md-master`):**
  - Search input (`Find role, capability, or ID…`) + horizontal scrollable filter chips (`All (12)`, `Reasoning`, `Balanced`, `Orch / QA / Ops`).
  - Quiet `.list-row` items limited to **4 high-signal facts** (no card badge walls or inline selects):
    1. Role Name (`UX Engineer & Designer`)
    2. Single Model Tier tag (`reasoning` / `balanced` / `fast`)
    3. Single-line resolved model preview (all enabled IDEs in standalone; locked IDE only in `embed=1`)
    4. Board role (`ux`, `design`, `qa`, `orchestrator`, etc.)
- **Right Detail Workbench (`.md-detail`):**
  - Header: Role name, `roleType`, `board: <boardRole>`, prompt file path + `~N prompt tokens`, `Customize Per-IDE…` (`Inspect Overrides…` in MCP App mode), and `Open Prompt ->` (jumps to Tab 2 or opens sheet).
  - **Model Tier & IDE Resolution:** Segmented 1-click `Model Tier` selector (`Default (<rec>)` | `Fast` | `Balanced` | `Reasoning`) + `Role Policy` `<select>`, plus a calm **aligned `.clean-table`** (`IDE Target` | `Resolved Model` | `Host Behavior`) replacing wrapped model badge soup.
  - **Capabilities & Handoffs:** Structured label-value rows with clickable `-> <agent>` handoff buttons that navigate directly to that teammate.
  - **Canonical Prompt Preview:** Scrollable `role="region" tabindex="0"` `<pre>` with `Copy Prompt`.

---

## 3. Tab 2: `Prompts & Skills` (Master-Detail File & Skill Browser)

- **Mode Switch:** Segmented toggle in `.roster-summary-strip` between `Agent Definitions (N)` and `Skills Browser (N)`.
- **Filters & Search:** Search input + single-row horizontally scrollable filter bar (`All`, `Project / Custom`, `Global`, `Canonical`, and visible IDEs for Definitions; `All`, `Core Skills`, `Workspace Skills`, `Canonical`, and visible IDEs for Skills).
- **Master List -> Detail Inspector:**
  - **Definitions:** Displays IDE badge, `Project Custom` / `Global` scope badge, copyable `source_path`, model setting, board role + token estimate, compiled tool allowlist, and formatted prompt/frontmatter preview.
  - **Skills:** Displays `Core Skill` vs `Workspace Skill` badge, IDE badge, copyable `SKILL.md` path, **`When This Skill Activates`** trigger summary, and full `SKILL.md` preview with `Copy SKILL.md`.

---

## 4. Tab 3: `Routing & Guardrails`

- **Model Routing & Host Compatibility:** `Default Routing Policy` `<select>` (`Prefer Fallback`, `Defer to Host Picker`, `Pinned Exact Models`), `Human Questions Mode` segmented control (`Studio Direct (ask_human)` vs `Native IDE`), host-adaptive checkboxes (`Respect Built-in Orchestrators (/swarm | Copilot Fusion | /model)`, `Sync IDE adapters on save`), plain-English policy explanation, `Adopt Global Catalog`, and `Inspect / Edit Model Index` (`ModelIndexDialog`).
- **Workflow Stages & Guardrails:** Visual `ready -> design -> dev -> test -> done` stage pipeline (`test`/`done` highlighted as QA gate) + checkmark list (`Read-Only Orchestrator`, `QA Gate Required`, `Board Edits Blocked`).
- **Context Smart-Zone Thresholds:** Segmented horizontal threshold bar (`<= 45%` Smart Zone, `55%` Handoff Advisory, `>= 70%` Compact Threshold) with plain-English actionable rules.
- **Verification Checkpoints (`CP0`, `CP1`):** 2-column grid with copyable `role="region" tabindex="0"` commands and `Pass criteria` notes.

---

## 5. Dialogs & Empty / Uninitialized Onboarding State

- **`ModelIndexDialog` (`<dialog closedby="any">`):** Scoped IDE tabs (`Antigravity`, `Claude Code`, `VS Code` — single locked IDE in `embed=1`), `Role Defaults`, and `Raw JSON`; workspace vs global overlay scope; tier bindings & fallback chains; catalog tier filters; read-only CLI banner in `mcpAppMode`.
- **Role Model Override Dialog (`<dialog closedby="any">`):** Per-IDE radio (`Use Tier Default` / `Custom Model` / `Omit Frontmatter`) + custom model ID input & Copilot `model-policy`.
- **`WorkspaceOnboardingCard` (`unconfigured` / `manifest_invalid` / `board_only`):** IDE selector checkboxes (or locked Host IDE chip in `embed=1`), copyable `npx agent-studio init` CLI command, artifact creation preview, Safe Merge Guarantee callout, `Set Up Workspace` Signal Emerald CTA, and `Re-check Status`.

---

## 6. Three-Tier Responsive & Accessibility Contract

| Tier / Mode | Layout & Interaction Behavior |
| :--- | :--- |
| **Desktop (`>= 1021px`)** | `.md-workspace` (`minmax(290px, 0.92fr) minmax(0, 1.38fr)`); 2-column Routing/Guardrails & Checkpoints grids. |
| **Fold 7 Open (`640px – 1020px`)** | Preserves **`1fr 16px 1fr` side-by-side Master-Detail split** inside `100dvh`; `@media (horizontal-viewport-segments: 2)` binds columns to `env(viewport-segment-width 0 0)` & `(1 0)` + physical hinge gap; 7-tab bottom nav visible. |
| **Fold 7 Cover (`< 640px`)** | Single-column master list inside `100dvh`; tapping any role, definition, or skill opens `#detailDialog` as a bottom-anchored `<dialog closedby="any">` sheet (`90dvh`, drag handle, `env(safe-area-inset-bottom)`, Safari `pointerdown`/`pointerup` light-dismiss fallback). |
| **`embed=1` & `mcpAppMode`** | ContextBar hides `#ctxProjectSelect` & Studio-only controls, showing `.as-embed-chip`; filters & resolved-IDE tables scope strictly to locked IDE; `mcpAppMode` hides `Mockups` nav and switches write controls to read-only CLI equivalents. |
| **WCAG AA / Coarse / Forced Colors** | `:focus-visible` (`--focus-ring`), `@media (prefers-reduced-motion: reduce)`, `@media (forced-colors: active)` (`Canvas`, `CanvasText`, `Highlight`), and `@media (pointer: coarse)` (`min-block-size: 44px` on all controls, tabs, filter chips, `?` tips, and list rows at bottom of stylesheet). |
