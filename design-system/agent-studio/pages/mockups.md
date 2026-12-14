# Mockups Studio Page Specification (`Cycle 5` · **APPROVED AS-IS**)

> **Approval Status:** Human-approved as-is via Mockups review (`redesign-05-mockups`, `2026-12-14`, prompt `pb_ae3cbcb8eeee`).
> **Master Baseline:** [`MASTER.md`](../MASTER.md) (**Precision Obsidian** Dark-First + **Light Paper** parity · **Signal Emerald** `#10B981` / `#047857`)
> **Interactive Reference Mockup:** [`docs/mockups/redesign-05-mockups/mockup.html`](../../../docs/mockups/redesign-05-mockups/mockup.html)
> **Source Targets for `frontend-engineer`:** `web/src/views/Mockups.ts`, `web/src/components/MockupSessionChat.ts`, `web/src/components/QuestionCard.ts`, `web/src/utils/mockupInspector.ts`, `web/src/utils/panelResizer.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`

---

## 1. Visual & Token Conformance (Zero Drift from `MASTER.md`)

1. **Eliminate Navy Surface Drift:** Replace all hardcoded blue-cast dark colors in `views.css` (`#090e19`, `#05070c`, `#0f172a`, `#0d1424`, `#060911`, `#0a0f1a`, `#172554`, `#1e2d4d`) with `MASTER.md` semantic tokens (`--bg`, `--surface-sunken`, `--surface-1`, `--surface-2`, `--surface-3`, `--surface-elevated`, `--surface-active`). Preview `.iframe-stage` uses the subtle dot-grid backdrop (`radial-gradient(var(--canvas-dot) 1px, transparent 1px)` over `--surface-sunken`).
2. **De-Pilled `4px` Technical Tags:**
   - Use `--radius-xs` (`4px`) for `.tech-tag` (`Drafting`, `Ready`, `Prompt`, `Durable Log`, project chips), `.msc-address-pill`, `.msc-ctx-tag`, `.msc-chip` (pinned element context), and `.g-chip` filter chips.
   - Reserve `--radius-pill` (`9999px`) strictly for `.mk-dot`, `.msc-status`, `.msc-rev-pill`, and live/waiting status dots.
3. **Active Control Underlines (WCAG 1.4.1):** Pair active `aria-pressed="true"` / `aria-selected="true"` states on `.g-chip`, `.msc-seg-btn`, `.qc-step-tab`, and `.cover-subtab-btn` with `border-block-end: 2px solid var(--accent)`.
4. **Unified `20×20` `1.5px` Inline SVG Iconography:** Replace all Unicode glyphs (`↻`, `⟨`, `◫`, `⌖`, `↗`, `✕`, `▾`, `▸`, `✓`) with `currentColor` inline SVGs (`aria-hidden="true"`).
5. **Typography & Tabular Numbers:** Enforce `11px` micro-caps minimum floor and `12.5px–13.5px` body/message/option sizing (`.msc-msg-body: 13px`, `.qc-title: 13px`, `.qc-opt: 12.5px`), using `--font-mono` + `font-variant-numeric: tabular-nums` on `#mockup/<slug>`, element bounding rects (`248×680`), viewport widths (`390px`, `780px`, `100%`), elapsed timers, and timestamps.

---

## 2. Three-Tier Responsive Architecture & `embed=1` / `mcpAppMode` Scoping

| Tier / Mode | Layout & Split Contract | Key Behaviors |
| :--- | :--- | :--- |
| **Desktop (`>= 1021px`)** | 3-pane grid: `minmax(200px, var(--mockups-sidebar, 248px)) 10px minmax(300px, 1fr) 10px minmax(320px, var(--mockups-chat, 410px))` | Collapsible Gallery (`data-gallery-collapsed="true"` reveals `Gallery (N)` trigger in stage head); two `10px` vertical resizers (`[data-resizer="mockups-sidebar"]`, `[data-resizer="mockups-chat"]`) with clean `4px × 28px` grip pills (zero text labels) |
| **Fold 7 Open (`640px – 1020px`)** | **Preserve `1fr 1fr` split** (Preview Canvas left / Session Chat right) inside `100dvh`; `@media (horizontal-viewport-segments: 2)` binds columns to `env(viewport-segment-width 0 0)` & `(1 0)` + hinge gap | Hide Gallery sidebar & desktop resizers; expose `Gallery (N)` button opening native `<dialog closedby="any">` picker; hide `.kbd-hint`; bottom navigation bar visible |
| **Fold 7 Cover (`< 640px`)** | Single-screen `100dvh` (`data-cover-pane="canvas" \| "chat" \| "gallery"`) | Top 3-tab `.mockups-cover-tabs` (`Canvas \| Chat [N] \| Gallery (N)`); horizontally scrollable preset bar; `Inspect` / Pin element auto-switches `Canvas -> Chat` on selection; `To:` target picker opens `<dialog closedby="any">` bottom sheet (with Safari `pointerdown`/`pointerup` fallback) |
| **`embed=1` & `mcpAppMode`** | Scoped single-IDE / single-workspace | Hide `#ctxProjectSelect` & Studio-only IDE pills / Session picker; show locked `.as-embed-chip` (`[Lock] [IDE] / workspace`); filter gallery mockups & chat targets to locked IDE/workspace; hide project chips inside `.mockup-item`; in `mcpAppMode` hide Mockups nav tab entirely |

---

## 3. Gallery Sidebar (`Mockups.ts`)

- **Header & Controls:** `Mockups (N)` count, `Refresh` button, and `Collapse` toggle (`aria-expanded`).
- **Search & Status Filter Bar:** Compact search input (`Filter mockups…`) plus horizontally scrollable status filter chips (`All`, `Waiting`, `Drafting`) with `2px solid var(--accent)` active bottom border.
- **Listbox Rows (`.mockup-item`, `role="option"`):**
  - `3px` left semantic rail (`--accent` when `aria-selected="true"`; `--status-work-dot` when `hasPendingPrompt`).
  - Title + status indicators (`Drafting` tag when `is_stub`, waiting dot for pending prompt, unread note count tag, or `Ready` tag).
  - Meta row with project tag (hidden in `embed=1`) + monospace relative file path.
- **New-Draft Notification Banner (`.mk-stub-banner`):** Full-width row above panes (`grid-column: 1 / -1`) announcing new live drafts with `Jump to draft` primary button and `Dismiss`.
- **Empty State:** Bordered Precision Obsidian card (`No HTML Mockups Found`) explaining `docs/mockups/<slug>/mockup.html` (`mockupsDirs` in `.agent-team/team.yaml`) + `open_studio({ view: "mockups", createStub: true })` hint and `Refresh Gallery` CTA.

---

## 4. Preview Canvas Stage (`Mockups.ts` + `mockupInspector.ts`)

- **Stage Header (`role="toolbar"`):**
  - Left: `Gallery (N)` modal trigger (when sidebar collapsed or Fold Open), active slug title (`text-overflow: ellipsis`), `Auto-reload` / `Drafting live…` / `Manual hold` toggle (`aria-pressed`), and `New revision · Reload` button when updates arrive while paused/inspecting.
  - Right (`@container mockups-stage (inline-size < 560px)` compacts labels to `390px | 780px | 100%` and hides secondary action labels):
    - Viewport preset switcher (`390px Fold Cover` / `780px Fold Open` / `100% Desktop`), rendering a center fold-crease guide inside `780px Fold Open` mode.
    - `Inspect` (DOM Element Picker toggle, `aria-pressed`), `Copy Path` (never disabled during copied state; uses `data-copied="true"` + shared `role="status"` announcement), `Reload`, and `Open Raw` (`isSafeMockupPreviewUrl` guarded).
- **DOM Element Inspector (`mockupInspector.ts`):**
  - Activating `Inspect` reveals `.mockups-pin-banner` (`Escape` cancels and restores focus) and enables hover bounding-box HUD + click-to-pin `{ selector, tag, textPreview, rect }` directly into Session Chat chips.
- **Security Fallback:** `.mockup-stage-fallback` card (`role="alert"`) with `Retry` CTA whenever a URL fails validation.

---

## 5. Session Chat Rail, Hidden-by-Default Guidance & Docked QuestionCard (`MockupSessionChat.ts` + `QuestionCard.ts`)

- **Header:** `#mockup/<slug>` address pill, non-disabled `Copy Link` button (`data-copied="true"` + live status), live status pill (`Waiting for your reply` / `@agent working · M:SS` / `Updated · Ready for review` / `Offline · saves to FEEDBACK.md`), `To:` target selector (`[popover="auto"]` on Desktop/Open, `<dialog closedby="any">` bottom sheet on Cover), `Stream | FEEDBACK.md` segmented tabs (`2px` `--accent` underline), and compact `?` workflow-help toggle (`aria-expanded="false"`).
- **Hidden-by-Default Coaching (Synced Across Cycles 2/4/5/6):** Both the `?` workflow guide (`#helpGuideCallout`) and the `FEEDBACK.md` `"What this helps you do"` callout stay **hidden by default** on initial load and toggle cleanly via dedicated `?` buttons (`aria-expanded`).
- **Stream & Working Card:** Chronological `CHAT.jsonl` + `FEEDBACK.md` bubbles (human bubbles right-accented `--accent`; agent bubbles left-accented `--focus-ring`) with viewport, `@target`, element selector context tags, and delivery badges (`Answered prompt`, `Sent to @agent`, `Queued in FEEDBACK.md`, `Read by agent`), plus live Working Activity Card with collapsible `Recent steps (N)`.
- **Docked Resizable & Tabbed QuestionCard (`Cycle 1` Pattern Kept):**
  - Rendered inside `.sms-prompt-dock` between `.msc-stream` and `.msc-composer` (`flex: 1 1 0; min-height: 76px; overflow-y: auto` on `.msc-stream`).
  - Clean `10px` (`22px` coarse) horizontal `#promptResizer` (`role="separator"`, centered grip pill ONLY — zero noisy labels) supporting pointer drag, `ArrowUp`/`ArrowDown`, `Home`/`End`, and `dblclick` up to `82%–86%` height.
  - Pinned `.qc-dock-head` (`Collapse` + `Expand/Restore`), single-row scrollable `role="tablist"` `.qc-step-bar` (`1. Header ✓`, ... + `n/m answered`), internally scrolling `.qc-scroll-body`, and pinned `.qc-foot-actions` (`Send Answer`, `← Prev`, `Next →`).
- **Composer:** Removable pinned element chips, `@mention` autocomplete listbox (`role="listbox"`, `aria-activedescendant`), IME-safe Enter-to-submit textarea, `[Viewport]` context attach toggle, `Pin Element` mirror button, desktop-only `.kbd-hint`, and Signal Emerald `Send` CTA.

---

## 6. Accessibility & Ergonomic Invariants

- `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }`
- `@media (prefers-reduced-motion: reduce)` collapses transitions and pulse animations.
- `@media (forced-colors: active)` enforces `1px solid CanvasText` boundaries, `Highlight` focus/active borders, and visible resizer grip pills (`ButtonBorder` -> `Highlight`).
- `@media (pointer: coarse)` stays at the bottom of `responsive.css` enforcing `min-block-size: 44px` on all gallery items, filter chips, stage controls, preset buttons, QuestionCard tabs, and `22px` height / `±14px` hit target on resizers.
