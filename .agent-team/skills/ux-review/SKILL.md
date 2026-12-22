---
name: ux-review
description: Audit UI usability, layout/overflow integrity, accessibility (WCAG AA / Forced Colors), empty/error states, and responsive ergonomics across configured project viewports and scales alongside frontend implementation.
---

# UX Review & Usability Engineering Skill

## When to Use
Use before and after UI changes to partner with `frontend-engineer` on usability, layout resilience, accessibility, and responsive ergonomics.

## Usability & Layout Integrity Checklist
1. **No Clipping or Scroll Traps:** Verify flex/grid children set `min-width: 0` / `min-height: 0` where needed, `100dvh` shells never clip sticky/bottom bars, and wide diagrams/tables scroll inside their own `role="region" tabindex="0"` container.
2. **Visual Hierarchy & Clarity:** Primary actions are immediately distinguishable; typography enforces a `>= 11px` readable floor, active nav states use non-color indicators (`2px` accent border + `aria-current="page"`), and badges/spacing remain scannable without clutter.
3. **Complete UI States:** Every view provides clear loading, empty (with next-step CTA), error (with recovery action), and live/offline feedback states.
4. **Accessibility (WCAG AA):** Sufficient color contrast, semantic `<nav>` + `<section>` landmarks (never pair `role="tabpanel"` onto page views driven by `aria-current="page"` nav links), non-disabled copy buttons (`data-copied="true"` + live status announcement), logical Tab order with `:focus-visible` outlines, `@media (prefers-reduced-motion: reduce)`, and `@media (forced-colors: active)` legibility.
5. **Configured Project Viewports & Scale Ergonomics:**
   - Read `project.mockupViewports` in `.agent-team/team.yaml` (`selected`, `customPresets`, `defaultPreset`, `defaultScale`) and verify every configured form factor and scale.
   - **Default Fallback:** If no viewports are configured or selected for the project, test at **1080p Desktop (`1920×1080`)**.
   - Match ergonomics to the configured display targets: `100dvh`, `env(safe-area-inset-*)`, and `44px` `@media (pointer: coarse)` tap targets for touch/mobile/handheld form factors; `@media (horizontal-viewport-segments: 2)` when dual-pane foldable targets are configured; `@container` widget adaptation across panes.
6. **Standalone Web vs. Embedded IDE Extension Scoping:**
   - In **embedded IDE extension mode (`embed=1`)**, scope all views, sessions, sidebar items, and status bar counters strictly to the detected **host IDE** (`antigravity` or `copilot-vscode`) and **current workspace**, hiding cross-IDE and cross-project UI chrome (multi-project switcher, other-IDE filter pills, other-IDE Doctor cards/usage guides, and other-IDE Team definitions/skills).
   - In **standalone Web Studio mode** (browser without `embed=1`), preserve full multi-IDE and multi-project switching across all registered workspaces.

## Design Vocabulary (`critique`, `audit`, `polish`, `harden`, `quieter`) & WebPerf / A11y
- **Review Modes:** Use **`critique`** (hierarchy, rhythm, affordance, user flow), **`audit`** (systematic `a11y` / responsive / state gaps), **`polish`** (spacing, alignment, micro-copy), **`harden`** (overflow, long labels, edge states, `forced-colors`), and **`quieter`** (restraint—strip decorative badges, competing borders, and visual noise).
- **WebPerf & A11y (`a11y` / `webperf`):** Reserve explicit media dimensions/aspect-ratios to prevent **CLS**, gate heavy off-screen panels with `content-visibility: auto` + `contain-intrinsic-size`, enforce keyboard `:focus-visible` rings, and honor `prefers-reduced-motion: reduce`.

## Anti-Rationalization Table
| Excuse | Required Rule |
| :--- | :--- |
| "Looks fine in my browser window" | Test every viewport & scale configured in `project.mockupViewports` (defaulting to **1080p Desktop `1920×1080`** when unconfigured); never skip configured targets. |
| "Tiny 9–10px label saves space" | Enforce the `>= 11px` floor; fix hierarchy or density with `quieter` restraint instead of shrinking text. |
| "Color alone shows the active/error state" | Pair color with `2px` border, `aria-current="page"`, icon, or text label so color-blind & Forced Colors users see it. |
| "Overflow is minor / only on long names" | `harden` flex/grid containers with `min-width: 0` and scrollable `role="region" tabindex="0"` wrappers—zero clipping. |
| "Quick Google Fonts CDN link makes the mockup prettier" | Mockup iframes enforce strict CSP (`default-src 'none'`); external links fail/block—use system font stacks & inline SVGs only. |

## Mockup Delivery & 10-Minute Feedback Loop
1. **Stub-First Live Drafting:** Before writing full HTML, immediately create a draft stub via `open_studio({ view: "mockups", mockupId: "<slug>", createStub: true, title: "...", summary: "...", agentId: "ux-designer" })` (or write a minimal `<!-- agent-studio:stub -->` file to `<mockupsDir>/<slug>/mockup.html`) so the draft appears in the Mockups gallery right away and the user can stay in Mockup Chat.
2. **Stream Incremental Edits to the Mockups Feature:** Write incremental HTML updates to `<mockupsDir>/<slug>/mockup.html` (default: `docs/mockups/<slug>/mockup.html`, configured in `.agent-team/team.yaml` under `project.mockupsDirs`), removing `<!-- agent-studio:stub -->` and `data-agent-studio-stub="true"` once real interactive HTML is written. Using a per-mockup subdirectory keeps each mockup's `FEEDBACK.md` isolated and lets Agent Studio's Mockups tab auto-discover it by folder name.
3. **Include Configured Viewports, Studio-Hosted Controls & CSP-Safe Tokens:** Verify zero external CDN/Google Fonts `<link>` tags (strict iframe CSP: `default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`)—use local/system font stacks and inline SVGs—keep `mockup.html` pure target UI by declaring all variant/theme/state switches via `open_studio({ view: "mockups", mockupId: "<slug>", controls: { ... } })` (consumed via `data-as-ctrl-<id>` / `agent-studio:controls` event) rather than embedding harness toolbars inside the mockup, and test across the project's configured `project.mockupViewports` presets and scale (defaulting to **1080p Desktop `1920×1080`** when unconfigured).
4. **Wait Up to 10 Minutes for Human Feedback:** Immediately after writing the real interactive mockup, invoke `ask_human` with `mockupId: "<slug>"`, `agentId: "ux-designer"`, and `timeoutSeconds: 600` (10 minutes):
   - Name the mockup as shown in Agent Studio's **Mockups** tab and include any structured design trade-off questions (`questions[]`).
   - Invite the user to leave notes either in the Mockups Session Chat / feedback panel (`CHAT.jsonl` / `FEEDBACK.md`) or in the `ask_human` reply (any pre-queued unread notes are delivered automatically without polling loops).
   - **Chunked Re-Attach Loop:** `ask_human` returns a non-error `status: "pending"` checkpoint with `promptId` after `waitSeconds` (default `150s`) to stay safely under 3-minute MCP transport caps without closing the prompt. Whenever `status: "pending"` is returned, immediately call `ask_human({ promptId })` (omitting `questions`) to keep waiting until `status` is `"answered"`, `"expired"`, or `"canceled"`.
5. **Incorporate Feedback & Iterate:** Never poll `FEEDBACK.md` in a loop while waiting on `ask_human`. Upon receiving a reply (or before wrapping up), check the delivered notes / read `<mockupsDir>/<slug>/FEEDBACK.md` once if needed, incorporate all feedback into `mockup.html`, and confirm approval before handing off to `architect` / `frontend-engineer`. If `ask_human` times out after 10 minutes with no reply, leave the mockup published in `docs/mockups/` and report the pending review status cleanly.

## UX Sign-Off Procedure
1. Record prioritized findings (P0 blocker / P1 polish / P2 nice-to-have) with exact viewport widths and actionable fixes.
2. Partner with `frontend-engineer` to verify fixes cleanly without regressions.
3. Post a concise UX sign-off note on the board item via MCP `board { op: "note" }`.
