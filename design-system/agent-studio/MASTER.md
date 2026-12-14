# Agent Studio — Master Design System (`Cycle 0` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved as-is via Mockups review (`redesign-00-design-system`, `2026-12-14T01:53:56Z`). Locked baseline for Cycles 1–6 (`Live Studio -> Usage Insights -> Agent Team -> Agile Board -> Mockups -> Doctor`).
> **Aesthetic Direction:** **Precision Obsidian** (Dark-First) + **Light Paper** (Dual Theme Parity) · **Signal Emerald** (`#10B981`) default accent
> **Design Grounding:** `ui-ux-pro-max` (*Developer Tool / IDE*, *Minimalism & Swiss Style*, *Developer Mono*) + *Modern Web Guidance* (`color`, `dark-mode`, `tabs`, `toolbar`, `accessibility`).
> **Interactive Reference Mockup:** [`docs/mockups/redesign-00-design-system/mockup.html`](../../docs/mockups/redesign-00-design-system/mockup.html)

---

## 1. Anti-AI-Slop Guardrails (Strictly Enforced Across Cycles 1–6)

1. **Eliminate generic navy + purple/cyan neon gradients:** Never use `#07090f` / `#0e131f` / `#141c2e` blue-cast backgrounds, `#a855f7 -> #06b6d4` brand gradients, violet drop-shadow glows, or `#2563eb -> #4f46e5` gradient CTAs.
2. **Eliminate ad-hoc hex surface drift:** Use ONLY semantic CSS custom properties (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`) so Dark Precision (`data-theme="dark"`) and Light Paper (`data-theme="light"`) stay 100% unified.
3. **Eliminate "pill soup":** Use crisp `--radius-xs` (`4px`) technical tags for agent states and IDE badges. Reserve `9999px` pill radius strictly for live telemetry dots (`as-sse-badge`), active `waiting` prompt alerts, and circular indicators.
4. **Eliminate Unicode / emoji UI icons:** Replace all Unicode glyphs (`◈ ☰ ▤ ◎ ▦ ◫ ✚`, arrows, emojis) with the unified `1.5px` stroke `20×20` inline SVG icon set (§5).
5. **Eliminate header tagline noise:** Keep the `ContextBar` top row clean (`[Brand Mark + Agent Studio]` | `[Primary Nav]` | `[Waiting + Theme + Feedback + SSE Live]`), with zero marketing subtitle lines.
6. **Clean AT semantics:** Primary navigation uses `<nav>` with `<button type="button" aria-current="page">` (NEVER pair `role="tabpanel"` onto page views; use `<section class="view-panel">`).

---

## 2. Exact CSS Custom Properties (Copy Directly into Cycles 1–6)

Declare `<meta name="color-scheme" content="dark light" />` and `<html data-theme="dark" data-accent="emerald">`.

```css
:root {
  color-scheme: dark light;

  /* Typography Stacks (CSP & Offline Safe) */
  --font-sans: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --font-mono: "JetBrains Mono", "Cascadia Code", "Fira Code", ui-monospace, SFMono-Regular, Consolas, monospace;

  /* Spacing & Radii */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;

  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --radius-sheet: 14px;
  --radius-pill: 9999px;

  --target-size: 32px;   /* Raised to 44px inside @media (pointer: coarse) */
  --target-touch: 44px;

  /* Dark Precision Surface Ramp (True Neutral Carbon) */
  --bg: #090B0E;
  --surface-sunken: #060709;
  --surface-1: #101318;
  --surface-2: #171B22;
  --surface-3: #1E242E;
  --surface-elevated: #14181F;
  --surface-active: #1D2530;

  --border-subtle: #1E242D;
  --border: #28303D;
  --border-strong: #626E82; /* Verified 3.35:1 on --surface-2 (WCAG 1.4.11) */

  --text-primary: #EDF1F7;   /* 16.42:1 on --surface-1 */
  --text-secondary: #C3CCD9; /* 11.49:1 on --surface-1 */
  --text-muted: #8C96A6;     /* 6.23:1 on --surface-1, 5.78:1 on --surface-2 */
  --text-inverse: #031A11;

  /* Signal Emerald Accent (Default — solid high-contrast CTA, zero gradient) */
  --accent: #10B981;
  --accent-hover: #059669;
  --accent-ink: #031A11;     /* 7.14:1 on #10B981 */
  --accent-text: #34D399;    /* 9.68:1 on --surface-1 */
  --accent-subtle: rgba(16, 185, 129, 0.14);
  --accent-border: rgba(16, 185, 129, 0.42);
  --focus-ring: #38BDF8;     /* 8.69:1 on --surface-1 */

  /* Semantic Status Tokens */
  --status-live-fg: #6EE7B7;    --status-live-bg: rgba(16, 185, 129, 0.14);  --status-live-border: rgba(16, 185, 129, 0.42);  --status-live-dot: #10B981;
  --status-work-fg: #FDE68A;    --status-work-bg: rgba(245, 158, 11, 0.14);  --status-work-border: rgba(245, 158, 11, 0.42);  --status-work-dot: #F59E0B;
  --status-think-fg: #E9D5FF;   --status-think-bg: rgba(168, 85, 247, 0.16); --status-think-border: rgba(192, 132, 252, 0.42); --status-think-dot: #C084FC;
  --status-wait-fg: #67E8F9;    --status-wait-bg: rgba(6, 182, 212, 0.14);   --status-wait-border: rgba(34, 211, 238, 0.42);   --status-wait-dot: #22D3EE;
  --status-err-fg: #FDA4AF;     --status-err-bg: rgba(244, 63, 94, 0.16);    --status-err-border: rgba(251, 113, 133, 0.45);   --status-err-dot: #F43F5E;
  --status-idle-fg: #9BA5B4;    --status-idle-bg: rgba(148, 163, 184, 0.12); --status-idle-border: rgba(148, 163, 184, 0.28);  --status-idle-dot: #64748B;

  /* IDE Source Identity Chips */
  --ide-agy-fg: #D8B4FE;    --ide-agy-bg: rgba(168, 85, 247, 0.14);    --ide-agy-border: rgba(192, 132, 252, 0.36);
  --ide-claude-fg: #FDBA74; --ide-claude-bg: rgba(249, 115, 22, 0.14); --ide-claude-border: rgba(251, 146, 60, 0.38);
  --ide-vsc-fg: #7DD3FC;    --ide-vsc-bg: rgba(56, 189, 248, 0.14);    --ide-vsc-border: rgba(56, 189, 248, 0.36);

  --shadow-popover: 0 14px 36px rgba(0, 0, 0, 0.55);
  --scrollbar-thumb: #353F4F;
  --scrollbar-track: #090B0E;
}

/* Optional Accent A/B Candidate: Blueprint Cobalt */
:root[data-accent="cobalt"] {
  --accent: #2563EB;        /* 5.17:1 with #FFFFFF */
  --accent-hover: #1D4ED8;
  --accent-ink: #FFFFFF;
  --accent-text: #60A5FA;
  --accent-subtle: rgba(37, 99, 235, 0.16);
  --accent-border: rgba(96, 165, 250, 0.46);
}

/* Light Paper Theme Parity */
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #F6F7F9;
  --surface-sunken: #ECEFF4;
  --surface-1: #FFFFFF;
  --surface-2: #EFF2F6;
  --surface-3: #E4E8F0;
  --surface-elevated: #FFFFFF;
  --surface-active: #E8EEF6;

  --border-subtle: #E2E6EE;
  --border: #CBD2DE;
  --border-strong: #7A8599; /* Verified 3.31:1 on --surface-2, 3.72:1 on --surface-1 */

  --text-primary: #0F141C;   /* 18.47:1 on --surface-1 */
  --text-secondary: #3B4454; /* 9.81:1 on --surface-1 */
  --text-muted: #5A6475;     /* 5.98:1 on --surface-1, 5.32:1 on --surface-2 */
  --text-inverse: #FFFFFF;

  --accent: #047857;         /* 5.48:1 with #FFFFFF */
  --accent-hover: #065F46;
  --accent-ink: #FFFFFF;
  --accent-text: #047857;
  --accent-subtle: #ECFDF5;
  --accent-border: #6EE7B7;
  --focus-ring: #0369A1;     /* 5.93:1 on --surface-1 */

  --status-live-fg: #065F46;  --status-live-bg: #ECFDF5;  --status-live-border: #6EE7B7;  --status-live-dot: #059669;
  --status-work-fg: #92400E;  --status-work-bg: #FFFBEB;  --status-work-border: #FCD34D;  --status-work-dot: #D97706;
  --status-think-fg: #5B21B6; --status-think-bg: #F5F3FF; --status-think-border: #C4B5FD; --status-think-dot: #7C3AED;
  --status-wait-fg: #155E75;  --status-wait-bg: #ECFEFF;  --status-wait-border: #67E8F9;  --status-wait-dot: #0891B2;
  --status-err-fg: #9F1239;   --status-err-bg: #FFF1F2;   --status-err-border: #FDA4AF;   --status-err-dot: #E11D48;
  --status-idle-fg: #475569;  --status-idle-bg: #F1F5F9;  --status-idle-border: #CBD5E1;  --status-idle-dot: #64748B;

  --ide-agy-fg: #6D28D9;    --ide-agy-bg: #F5F3FF;    --ide-agy-border: #C4B5FD;
  --ide-claude-fg: #9A3412; --ide-claude-bg: #FFF7ED; --ide-claude-border: #FDBA74;
  --ide-vsc-fg: #0369A1;    --ide-vsc-bg: #F0F9FF;    --ide-vsc-border: #7DD3FC;

  --shadow-popover: 0 12px 32px rgba(15, 20, 28, 0.14);
  --scrollbar-thumb: #B0B8C7;
  --scrollbar-track: #ECEFF4;
}
```

---

## 3. Typography & CSP-Safe Font Rules

- **Mockup Iframe CSP Rule (`buildMockupCspHeader`):** `docs/mockups/*/mockup.html` runs under `default-src 'none'; style-src ... 'unsafe-inline'; font-src ... data:; connect-src 'none'`. **NEVER** add `<link href="https://fonts.googleapis.com/...">` inside `mockup.html` files — rely on `--font-sans` and `--font-mono` local/system font stacks so zero console CSP errors occur! (For production `web/` Vite builds in later dev implementation, `@fontsource/ibm-plex-sans` and `@fontsource/jetbrains-mono` may be bundled locally.)
- **Scale & Numeric Alignment:**
  - View Heading: `20px` (`1.25rem`), weight `600`, tracking `-0.02em`
  - Shell Brand / Modal Title: `14.5px`, weight `600`, tracking `-0.015em`
  - Card / Pane Title: `12.5px–13px`, weight `600`
  - Body / Feed Prose: `13.5px`, weight `400`, `line-height: 1.5`
  - Compact Controls / Tabs: `12.5px`, weight `500/600`
  - Telemetry / Tables / KPIs: `--font-mono` + `font-variant-numeric: tabular-nums`
  - Micro Caps Floor: `11px`, weight `600`, `letter-spacing: 0.04em`, uppercase (NEVER `< 11px` for readable copy)

---

## 4. WCAG AA & Accessibility Contract

- **Verified Contrast Matrix:**
  - Dark `--text-primary` (`#EDF1F7`) on `--bg` / `--surface-1` / `--surface-2`: `17.38:1` / `16.42:1` / `15.23:1`
  - Dark `--text-muted` (`#8C96A6`) on `--surface-1` / `--surface-2`: `6.23:1` / `5.78:1`
  - Light `--text-primary` (`#0F141C`) on `--bg` / `--surface-1`: `17.23:1` / `18.47:1`
  - Light `--text-muted` (`#5A6475`) on `--surface-1` / `--surface-2`: `5.98:1` / `5.32:1`
  - Control boundaries (`--border-strong`): `3.35:1` (Dark), `3.31:1` (Light) — passes WCAG 1.4.11 (`>= 3:1`)
  - All status tags pass `>= 6.8:1` text-on-tinted-bg in both themes.
- **Visible Focus:** `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }`
- **Non-Color Indicators (WCAG 1.4.1):** Active desktop nav tab uses `border-block-end: 2px solid var(--accent)`; active Fold/Cover bottom nav uses `border-block-start: 2px solid var(--accent)` + `aria-current="page"`; status tags pair hue with dot + explicit uppercase label.
- **Reduced Motion & Forced Colors:** Include `@media (prefers-reduced-motion: reduce)` and `@media (forced-colors: active)` (`Canvas`, `CanvasText`, `Highlight`) in every mockup & view stylesheet.

---

## 5. Unified Inline SVG Icon System (`viewBox="0 0 20 20"`, `stroke-width="1.5"`)

Standard wrapper: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">...</svg>`

| Icon Name | SVG Inner Geometry | Replaces |
| :--- | :--- | :--- |
| `studio` | `<circle cx="10" cy="5" r="2"/><circle cx="5" cy="14.5" r="2"/><circle cx="15" cy="14.5" r="2"/><path d="M8.9 6.7L6.1 12.8M11.1 6.7l2.8 6.1M7 14.5h6"/>` | `◈` |
| `feed` | `<path d="M4 5.5h12M4 10h9M4 14.5h11"/>` | `☰` |
| `usage` | `<path d="M3.5 16.5h13"/><path d="M6 16.5V11M10 16.5V6.5M14 16.5V9"/>` | `▤` |
| `team` | `<circle cx="8" cy="7" r="2.5"/><path d="M3.5 16c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4"/><circle cx="14.2" cy="8" r="2"/><path d="M13.5 12.4c1.8.3 3 1.6 3 3.6"/>` | `◎` |
| `board` | `<rect x="3" y="3.5" width="14" height="13" rx="2"/><path d="M7.6 3.5v13M12.4 3.5v13M7.6 9.5h4.8"/>` | `▦` |
| `mockups` | `<rect x="3" y="3.5" width="14" height="13" rx="2"/><path d="M8.5 3.5v13M3 7.5h5.5"/>` | `◫` |
| `doctor` | `<path d="M10 3.2l5.5 2.2v4.4c0 3.6-2.3 6.2-5.5 7-3.2-.8-5.5-3.4-5.5-7V5.4L10 3.2z"/><path d="M6.8 10h1.6l1.1-2.1 1.4 4.2 1-2.1h1.5"/>` | `✚` |

---

## 6. Functional & Galaxy Z Fold 7 Three-Tier Responsive Rules

Every mockup in Cycles 1–6 MUST preserve and showcase:
1. **`embed=1` & `mcpAppMode` Scoping:**
   - Standalone: Project select + IDE segmented pills (`All`, `Antigravity`, `Claude Code`, `VS Code`) + Session picker + Mockups tab.
   - `embed=1`: Hide `#ctxProjectSelect` & `.ide-pills`; show locked `.as-embed-chip` (`[Lock] [IDE] / workspace`).
   - `mcpAppMode`: Also hide `Mockups` tab & bottom-nav item.
   - Non-Studio views (`Usage`, `Team`, `Board`, `Mockups`, `Doctor`): Hide Studio-only IDE pills & Session picker.
2. **Tier 1 — Fold 7 Cover / Compact (`< 640px`, 390px):**
   - Single-screen `100dvh`, top `.as-primary-nav` hidden, 7-tab `.as-cover-bottom-nav` (`min-block-size: 44px`, `env(safe-area-inset-bottom)`), native `<dialog closedby="any">` bottom sheets (with Safari click-backdrop fallback), horizontal scrollable filter bars (`overflow-x: auto`), `scroll-padding-bottom`.
3. **Tier 2 — Fold 7 Open / Unfolded (`640px – 1020px`, 768px):**
   - **Preserve `1fr 1fr` side-by-side split** inside `100dvh` (never collapse to 1 column!).
   - Support `@media (horizontal-viewport-segments: 2)` with `env(viewport-segment-width ...)` and `calc(env(viewport-segment-left 1 0) - env(viewport-segment-right 0 0))` hinge gap alignment.
   - Hide desktop keyboard hints (`.sim-kbd-strip`, `.kbd-hint`).
4. **Tier 3 — Desktop (`>= 1021px`):**
   - Full multi-column studio workspace with top primary nav, split-pane resizer hairlines, and keyboard hints.
5. **Component Ergonomics:**
   - Use CSS `@container` queries inside `.pane` / `.card` (e.g., 4-col KPI strip -> 2×2 below `460px`).
   - Enforce `min-block-size: 44px` inside `@media (pointer: coarse)` at the bottom of stylesheets.
   - Interactive mockups MUST include a top preview toolbar with **Theme (`Dark Precision` / `Light Paper`)**, **Viewport Tier (`Desktop` / `Fold Open 768` / `Fold Cover 390`)**, and **Scope (`Standalone` / `Embed=1`)** toggles where applicable!

---

## 7. Cycle 1–6 Page Redesign Slugs

- **Cycle 1 (`redesign-01-live-studio`):** Agent Topology + Activity Feed + Execution Checklist + QuestionCard + Timeline Scrubber
- **Cycle 2 (`redesign-02-usage-insights`):** Efficiency Strip + 5-Segment Token Composition + Model/Tier Economics + Category Breakdown + Retrospectives
- **Cycle 3 (`redesign-03-agent-team`):** Team Roster Cards + Model Index Routing Matrix + Verification Checkpoints + Context Pool Inspector
- **Cycle 4 (`redesign-04-agile-board`):** Sprint Header + KPI Strip + Filterable Kanban Lanes + Inspector / Bugs / QA Gate Split
- **Cycle 5 (`redesign-05-mockups`):** Mockup Gallery Sidebar + Interactive Preview Stage + Session Chat & Target Picker
- **Cycle 6 (`redesign-06-doctor`):** IDE Health Cards (`embed=1` single-IDE vs standalone 3-IDE) + Setup / Re-evaluation Wizard + Uninstall Flows
