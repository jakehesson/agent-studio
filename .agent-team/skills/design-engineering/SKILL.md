---
name: design-engineering
description: Craft-grade UI motion, interaction polish, edge-case UI stress testing (`break-ui`), and CLS layout-shift prevention for frontend CSS/JS and strict-CSP HTML mockups.
---

# Design Engineering (`/design-engineering`)

> Distilled from [emilkowalski/skills](https://github.com/emilkowalski/skills) (v2.1.1, MIT License, Emil Kowalski), adapted for framework-agnostic vanilla CSS/JS and strict-CSP HTML mockups.

Apply these standards when building, prototyping, or reviewing frontend UI views, interactive controls, and `docs/mockups/<slug>/mockup.html` deliverables. For copy-paste vanilla CSS/WAAPI snippets, see `references/motion-recipes.md`.

## Hard Environment Constraints
- **Vanilla CSS/JS First:** Zero framework assumptions (works in Web Components, plain HTML/CSS, React, or Svelte without React/Tailwind/Motion runtime dependencies).
- **Strict Mockup CSP:** Mockup iframes enforce `default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`. Never emit external `<link>`/`<script>` tags, Google Fonts/CDN URLs, or inline `on*=` attributes.
- **Reduced Motion Parity:** Pair non-trivial motion (`@keyframes`, `animation:`, or `transition > 150ms`) with `@media (prefers-reduced-motion: reduce)`.
- **Zero `ui-lint` Regressions:** Never write `transition: all`, animate layout properties (`width`, `height`, `top`, `left`, `margin`, `padding`), pop from `scale(0)`, or leave unguarded `:hover` lifts.

## 1. Frequency Gate & Cheapest-Tool Ladder
- **Frequency Gate (Do Not Animate Everything):**
  - **High-frequency actions** (list/row selection, tab switches, command palette filtering, typing, hover states): keep **instant** or `<= 150ms` (`100–140ms`). Repeated slow animations feel sluggish.
  - **Rare, high-ceremony transitions** (modal open, drawer reveal, onboarding step): use deliberate ease-out motion (`180–260ms`).
  - **Static data & initial paint:** Never animate initial page load or static data tables unless motion conveys spatial origin.
- **Cheapest-Tool Ladder (Pick the Lowest Rung That Works):**
  1. **CSS `transition`:** Default for state changes and hover/active feedback; naturally interruptible.
  2. **CSS `@keyframes`:** Only for multi-stop ambient loops or discrete entry/exit sequences.
  3. **Web Animations API (`element.animate()`):** Dynamic coordinates, FLIP measurements, or cancellable JS choreography.
  4. **`requestAnimationFrame`:** Last resort for continuous scroll/drag physics or canvas rendering.

## 2. Motion Physics, Curves & Input Hygiene
- **Custom Easing Curves (Skip generic `ease`):**
  - Enter/exit & popovers: `--ease-out-quint: cubic-bezier(0.22, 1, 0.36, 1)` or `--ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1)`.
  - In-place state shifts (drawers, tabs, sliding indicators): `--ease-in-out-cubic: cubic-bezier(0.65, 0, 0.35, 1)`.
- **Origin-Anchored Pop (`scale(0.9–0.97) -> 1`, NEVER `scale(0)`):**
  - Anchor `transform-origin` toward the trigger element (e.g., `top right` for a top-right menu).
  - Start popovers/menus at `opacity: 0; transform: scale(0.95)` (within `0.9–0.97`) and transition to `scale(1)`. Starting from `scale(0)` looks cartoonish and disjointed.
- **Interruptibility:** Prefer CSS transitions (or cancelled WAAPI animations) over JS `setTimeout` state machines so mid-flight reversals redirect smoothly from the current interpolated frame.
- **GPU-Composited Properties Only:** Animate `transform`, `opacity`, `clip-path`, and `filter`. Never use `transition: all` and never animate `width`, `height`, `min-*`, `max-*`, `top`, `left`, `right`, `bottom`, `margin`, or `padding`.
- **Touch & Hover Guards:**
  - Wrap hover-only visual lifts/reveals inside `@media (hover: hover) and (pointer: fine)` so touch taps never leave sticky hover states.
  - Provide crisp tactile feedback (`:active { transform: scale(0.98); }`) on press controls.

```css
:root {
  --ease-out-quint: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-in-out-cubic: cubic-bezier(0.65, 0, 0.35, 1);
}

.popover-menu {
  transform-origin: top right;
  opacity: 0;
  transform: translateY(-4px) scale(0.95);
  transition: opacity 150ms var(--ease-out-quint), transform 180ms var(--ease-out-quint);
}
.popover-menu[data-open="true"] {
  opacity: 1;
  transform: translateY(0) scale(1);
}

@media (hover: hover) and (pointer: fine) {
  .action-btn { transition: background-color 120ms ease-out, transform 120ms ease-out; }
  .action-btn:hover { background-color: var(--surface-hover); }
}
.action-btn:active { transform: scale(0.98); }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

## 3. `improve-animations` Diff Rubric
When auditing existing UI CSS or interactive transitions, check and fix in order:
1. Replace `transition: all ...` with explicit `transform`, `opacity`, `background-color`, and `border-color`.
2. Replace layout-property transitions/keyframes (`width`, `height`, `max-height`, `top`, `left`, `margin`, `padding`) with `transform: translate...` / `scale...` or instant toggle.
3. Replace `scale(0)` pops with `scale(0.95)` + `opacity: 0` + trigger-anchored `transform-origin`.
4. Trim sluggish durations (`> 260ms` on micro-interactions) down to `120–180ms` with ease-out curves.
5. Guard `:hover` transitions with `@media (hover: hover) and (pointer: fine)` and verify `@media (prefers-reduced-motion: reduce)` is present.
6. Confirm mid-transition reversal does not jump or leave orphaned backdrop/focus locks.

## 4. `break-ui` Edge-Case Stress Checklist
Before marking a UI screen or mockup ready, actively try to break it:
- [ ] **Data Extremes:** Test **0 items** (empty state with next-step CTA), **1 item** (no awkwardly stretched card/grid), and **1,000+ items** (smooth scroll, bounded container, sticky headers intact).
- [ ] **Text Overflow:** Test 120-character uninterrupted strings, paths, and URLs (`min-width: 0`, `overflow-wrap: anywhere`, `text-overflow: ellipsis` + accessible title).
- [ ] **Rapid Interaction:** Double-click / spam-click toggles and action buttons — verify no stuck overlays, duplicate side effects, or broken scroll locks.
- [ ] **Mid-Transition Toggle:** Open and immediately close drawers, popovers, or tabs mid-flight before the animation completes.
- [ ] **Viewport & 200% Zoom Matrix:** Verify across configured `project.mockupViewports` (e.g., cover `< 640px`, unfolded `640–1020px` dual-pane, desktop `>= 1021px`) plus **200% zoom** with zero horizontal page overflow.
- [ ] **Keyboard & Focus Trap:** Tab through every control; verify visible `:focus-visible` ring (including `@media (forced-colors: active)`), `Escape` dismissal, and focus restoration to the trigger.

## 5. `fix-layout-shift` (CLS) Checklist
- [ ] **Explicit Media Bounds:** Set `width`/`height` attributes or CSS `aspect-ratio` on images, SVG stages, and preview cards before load.
- [ ] **Numeric Stability:** Apply `font-variant-numeric: tabular-nums` to live counters, timestamps, progress percentages, and metric columns so live ticks never jitter sibling text.
- [ ] **Reserved Dynamic Space:** Reserve `min-height`/`width` for inline validation errors, async status banners, and skeleton loaders so content below never jumps.
- [ ] **Zero Layout-Property Animation:** Run `npx agent-studio ui-lint` and confirm zero unintended `layout-property-animation` or `transition-all` findings.
- [ ] **Scrollbar Stability:** Use `scrollbar-gutter: stable` on primary scrollports when drawer or modal toggles lock scrolling.
- [ ] **Font-Swap Neutrality (Mockups & Embedded Views):** Rely on system font stacks (`system-ui`, `-apple-system`, `Segoe UI`, monospace fallbacks) so zero late webfont swap shifts occur under strict CSP.

```css
.live-metric, .status-banner {
  font-variant-numeric: tabular-nums;
}
.status-banner {
  min-height: 2.25rem;
}
```

## 6. Anti-Rationalization Table
| Excuse | Required Standard |
| :--- | :--- |
| "I'll just use `transition: all 0.2s ease` to save typing" | List exact GPU-composited properties (`transform`, `opacity`, `background-color`, `border-color`); `transition: all` animates unintended layout properties and triggers `ui-lint`. |
| "Scaling from `scale(0)` makes the popover feel dramatic" | Use `scale(0.95)` (or `0.9–0.97`) + `opacity: 0` with trigger-anchored `transform-origin`; `scale(0)` looks cartoonish and disjointed. |
| "Hover looks great on my desktop mouse" | Guard hover-only transitions and visual lifts inside `@media (hover: hover) and (pointer: fine)` so touch taps never stick. |
| "Animating `height` or `max-height` is needed for accordions" | Avoid layout-property transitions on frequent interactions; use instant disclosure, `transform`/`clip-path`, or WAAPI where appropriate. |
| "I'll load Framer Motion or Google Fonts in the mockup" | Mockup iframes enforce `default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`; use pure vanilla CSS/JS and system font stacks only. |

## 7. Quick Verification Gate
1. Run `npx agent-studio ui-lint --warn-only --json` and fix any new `transition-all`, `layout-property-animation`, or `scale-zero-pop` warnings on touched files.
2. Verify all interactive flows at configured `project.mockupViewports` widths (`< 640px`, `640–1020px`, `>= 1021px`) plus `200%` zoom and `prefers-reduced-motion: reduce`.
3. Cross-reference `references/motion-recipes.md` for copy-paste CSP-safe CSS tokens, hover guards, and interruptible WAAPI FLIP snippets.

---
*Optional upstream pack:* For React, Next.js, Expo, or Swift projects needing framework-specific motion primitives, run `npx skills@latest add emilkowalski/skills`. MIT Attribution: Emil Kowalski (`emilkowalski/skills` v2.1.1).
