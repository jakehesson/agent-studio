import fs from "node:fs";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
} from "../compiler/shared.js";
import type { TeamManifest } from "../schema/team.js";
import type { DetectedRepoInfo } from "./detect.js";
import type { SkillTemplate } from "./skills.js";

export type SkillPackId =
  | "ui-ux-pro-max"
  | "impeccable-ui-lint"
  | "design-engineering"
  | "graphify-ast";

export const SKILL_PACK_IDS: readonly SkillPackId[] = [
  "ui-ux-pro-max",
  "impeccable-ui-lint",
  "design-engineering",
  "graphify-ast",
] as const;

export interface SkillPackSkillEntry {
  id: string;
  relDir: string;
  render: (manifest?: TeamManifest) => string;
}

export interface SkillPackDefinition {
  id: SkillPackId;
  title: string;
  description: string;
  skills: SkillPackSkillEntry[];
  signals: string[];
  notes: string[];
}

export interface SkillPackRecommendation {
  id: SkillPackId;
  matchedSignals: string[];
  reason: string;
}

const FRONTEND_FRAMEWORKS = new Set([
  "react",
  "vue",
  "svelte",
  "solidjs",
  "angular",
  "vite",
  "nextjs",
  "nuxt",
  "astro",
  "remix",
]);

const FRONTEND_TOP_DIRS = new Set(["web", "frontend", "client", "ui"]);

const CSS_PROBE_DIRS = [
  "web/src",
  "web/src/styles",
  "src/styles",
  "styles",
  "docs/mockups",
  "mockups",
] as const;

function renderUiUxProMaxSkillTemplate(manifest?: TeamManifest): string {
  const mockupDir = manifest?.project?.mockupsDirs?.[0] ?? "docs/mockups";
  return [
    "---",
    "name: ui-ux-pro-max",
    "description: Opt-in UI/UX design system, configured project viewport & scale ergonomics, WCAG AA accessibility, and CSP-safe self-contained mockup workflow.",
    "---",
    "",
    "# UI/UX Pro Max Design Pack (`/ui-ux-pro-max`)",
    "",
    "Opt-in design intelligence pack for frontend and mockup-heavy workspaces.",
    "",
    "## Core Standards",
    "1. **Configured Project Viewports & Scale Layout:**",
    "   - Read `project.mockupViewports` in `.agent-team/team.yaml` (`selected` form factors, `customPresets`, `defaultPreset`, `defaultScale`) and design/test against every configured viewport and scale.",
    "   - **Default Fallback:** When no viewports are configured or selected, target **1080p Desktop (`1920×1080`)**.",
    "   - Apply display-appropriate ergonomics (`100dvh`, `env(safe-area-inset-*)`, `44px` coarse-pointer tap targets for touch/handheld targets; `@media (horizontal-viewport-segments: 2)` when dual-pane foldable targets are configured; `@container` adaptation).",
    "2. **Typography & Touch Ergonomics:** Enforce `>= 11px` body/label floor, `40-44px` coarse-pointer tap targets, semantic CSS custom properties (`tokens.css`), and `@media (prefers-reduced-motion: reduce)` guards.",
    `3. **CSP-Safe Mockups (\`${mockupDir}/<slug>/mockup.html\`):** Zero external \`<link>\`, \`<script>\`, Google Fonts, CDN URLs, or inline \`on*=\` handlers (\`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'\`).`,
    "4. **Accessibility:** Visible `:focus-visible` outlines, WCAG AA `>= 4.5:1` text contrast, and keyboard/screen-reader parity.",
    "",
  ].join("\n");
}

function renderImpeccableUiLintSkillTemplate(): string {
  return [
    "---",
    "name: impeccable-ui-lint",
    "description: Opt-in read-only static UI & mockup CSP lint gate (`agent-studio ui-lint`) checking font-size floor, external URLs, inline handlers, focus-visible, reduced motion, and 100dvh.",
    "disable-model-invocation: true",
    "---",
    "",
    "# Impeccable Static UI Lint (`/impeccable-ui-lint`)",
    "",
    "Opt-in deterministic Node/TS static checks for workspace CSS and `docs/mockups/*/mockup.html` (zero external runtime deps, never auto-blocks edits via exit-code-2 hooks).",
    "",
    "## Usage",
    "- Check workspace UI & mockups: `npx agent-studio ui-lint`",
    "- Check mockup HTML CSP & a11y only: `npx agent-studio ui-lint --mockups-only --strict`",
    "- Machine-readable report: `npx agent-studio ui-lint --json`",
    "- Non-failing advisory run: `npx agent-studio ui-lint --warn-only`",
    "",
    "## Checked Rules",
    "- `external-resource-csp` (`error` in mockups): external `http(s)://` / `//` links, scripts, `@import`, or `url(...)`.",
    "- `inline-event-handler` (`error` in mockups): inline `onclick=` / `onchange=` / `onload=` attributes violating CSP.",
    "- `font-size-below-floor` (`warn`): CSS `font-size` in `px` `< 11px`.",
    "- `missing-focus-visible` (`warn`): `:hover`/`:focus`/`outline:none` without `:focus-visible` in scanned CSS.",
    "- `unguarded-animation` (`warn`): `@keyframes`, `animation:`, or `transition > 150ms` lacking `prefers-reduced-motion`.",
    "- `hardcoded-100vh` (`warn`): `100vh` (prefer `100dvh` for mobile/foldable browser bars).",
    "- `img-missing-alt` (`warn`) & `missing-viewport-meta` (`info`) & `raw-hex-color` (`info` outside `tokens.css`).",
    "",
  ].join("\n");
}

function renderDesignEngineeringSkillTemplate(): string {
  return [
    "---",
    "name: design-engineering",
    "description: Craft-grade UI motion, interaction polish, edge-case UI stress testing (`break-ui`), and CLS layout-shift prevention for frontend CSS/JS and strict-CSP HTML mockups.",
    "---",
    "",
    "# Design Engineering (`/design-engineering`)",
    "",
    "> Distilled from [emilkowalski/skills](https://github.com/emilkowalski/skills) (v2.1.1, MIT License, Emil Kowalski), adapted for framework-agnostic vanilla CSS/JS and strict-CSP HTML mockups.",
    "",
    "Apply these standards when building or reviewing frontend UI views, interactive controls, and `docs/mockups/<slug>/mockup.html` prototypes.",
    "",
    "## Hard Environment Constraints",
    "- **Vanilla CSS/JS first:** Zero framework assumptions (works in React, Svelte, web components, or standalone HTML/CSS).",
    "- **Strict Mockup CSP:** `default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'` — zero external `<link>`/`<script>` tags, zero Google Fonts/CDN URLs, and zero inline `on*=` attributes.",
    "- **Respect Reduced Motion:** Pair non-trivial motion (`@keyframes`, `animation:`, `transition > 150ms`) with `@media (prefers-reduced-motion: reduce)`.",
    "- **No `ui-lint` Regressions:** Avoid `transition: all`, animating layout properties (`width`, `height`, `top`, `left`, `margin`, `padding`), `scale(0)` pops, and unguarded `:hover` rules.",
    "",
    "## 1. Frequency Gate & Cheapest-Tool Ladder",
    "- **Frequency Gate (Do Not Animate Everything):**",
    "  - High-frequency actions (list selection, tab switches, command palette, typing, hover states): keep **instant** or `<= 150ms` (`100–140ms`). Repeated slow animations feel sluggish.",
    "  - Rare, high-ceremony transitions (modal open, drawer reveal, onboarding step): use deliberate ease-out motion (`180–260ms`).",
    "  - Never animate initial page load or static data tables unless motion conveys spatial origin.",
    "- **Cheapest-Tool Ladder:**",
    "  1. **CSS `transition`** (default for state changes & hover/active feedback — naturally interruptible).",
    "  2. **CSS `@keyframes`** (only for multi-stop ambient loops or discrete entry/exit sequences).",
    "  3. **Web Animations API (`element.animate()`)** (dynamic coordinates, FLIP measurements, or cancellable JS choreography).",
    "  4. **`requestAnimationFrame`** (last resort: continuous scroll/drag physics or canvas rendering).",
    "",
    "## 2. Motion Physics, Curves & Input Hygiene",
    "- **Custom Easing Curves (Skip generic `ease`):**",
    "  - UI enter/exit & popovers: `--ease-out-quint: cubic-bezier(0.22, 1, 0.36, 1)` or `--ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1)`.",
    "  - In-place state shifts (drawers, tabs, sliding indicators): `--ease-in-out-cubic: cubic-bezier(0.65, 0, 0.35, 1)`.",
    "- **Origin-Anchored Pop (`scale(0.95) -> 1`, NEVER `scale(0)`):**",
    "  - Set `transform-origin` toward the trigger button/anchor (e.g., `top right` for a top-right menu).",
    "  - Start popovers/menus at `opacity: 0; transform: scale(0.95)` (or `0.98`) and transition to `scale(1)`. Starting from `scale(0)` feels cartoonish and disjointed.",
    "- **Interruptibility:** Prefer CSS transitions over JS timers so mid-flight reversals smoothly redirect from the current interpolated frame.",
    "- **GPU-Composited Properties Only:** Animate `transform`, `opacity`, `clip-path`, and `filter` — never `transition: all` and never animate `width`, `height`, `top`, `left`, `right`, `bottom`, `margin`, or `padding` (prevents layout reflow).",
    "- **Touch & Hover Guards:**",
    "  - Wrap hover-only visual lifts/reveals inside `@media (hover: hover) and (pointer: fine)` so touch taps never leave sticky hover states.",
    "  - Use subtle tactile press feedback (`:active { transform: scale(0.98); }`) inside coarse-pointer or click controls.",
    "",
    "```css",
    ":root {",
    "  --ease-out-quint: cubic-bezier(0.22, 1, 0.36, 1);",
    "  --ease-in-out-cubic: cubic-bezier(0.65, 0, 0.35, 1);",
    "}",
    "",
    ".popover-menu {",
    "  transform-origin: top right;",
    "  opacity: 0;",
    "  transform: translateY(-4px) scale(0.95);",
    "  transition: opacity 150ms var(--ease-out-quint), transform 180ms var(--ease-out-quint);",
    "}",
    ".popover-menu[data-open=\"true\"] {",
    "  opacity: 1;",
    "  transform: translateY(0) scale(1);",
    "}",
    "",
    "@media (hover: hover) and (pointer: fine) {",
    "  .action-btn { transition: background-color 120ms ease-out, transform 120ms ease-out; }",
    "  .action-btn:hover { background-color: var(--surface-hover); }",
    "}",
    ".action-btn:active { transform: scale(0.98); }",
    "",
    "@media (prefers-reduced-motion: reduce) {",
    "  *, *::before, *::after {",
    "    animation-duration: 0.01ms !important;",
    "    animation-iteration-count: 1 !important;",
    "    transition-duration: 0.01ms !important;",
    "  }",
    "}",
    "```",
    "",
    "## 3. `improve-animations` Diff Rubric",
    "When auditing existing UI CSS or interactive transitions, check and fix in order:",
    "1. Replace `transition: all ...` with explicit `transform`, `opacity`, `background-color`, `border-color`.",
    "2. Replace layout-property transitions/keyframes (`width`, `height`, `max-height`, `top`, `left`, `margin`, `padding`) with `transform: translate...` / `scale...` or instant toggle.",
    "3. Replace `scale(0)` pops with `scale(0.95)` + `opacity: 0` + `transform-origin`.",
    "4. Trim sluggish durations (`> 260ms` on micro-interactions) to `120–180ms` with ease-out curves.",
    "5. Guard `:hover` transitions with `@media (hover: hover) and (pointer: fine)` and ensure `@media (prefers-reduced-motion: reduce)` exists.",
    "",
    "## 4. `break-ui` Edge-Case Stress Checklist",
    "Before marking a UI screen or mockup ready, actively try to break it:",
    "- [ ] **Data Extremes:** Test **0 items** (empty state with clear CTA), **1 item** (no awkward stretched grid), and **1,000+ items** (scrolling, clipping, sticky headers).",
    "- [ ] **Text Overflow:** Test 120-character uninterrupted strings/URLs (`min-width: 0`, `overflow-wrap: anywhere`, `text-overflow: ellipsis` + accessible title).",
    "- [ ] **Rapid Interaction:** Double-click / spam-click toggles and buttons mid-transition — verify no stuck overlays, duplicate requests, or broken scroll locks.",
    "- [ ] **Mid-Transition Toggle:** Open and immediately close drawers/popovers before the animation completes.",
    "- [ ] **Viewport & 200% Zoom Matrix:** Verify across configured `project.mockupViewports` (e.g., cover `< 640px`, unfolded `640–1020px` dual-pane, desktop `>= 1021px`) plus **200% browser zoom** with zero horizontal page overflow.",
    "- [ ] **Keyboard & Focus Trap:** Tab through every interactive control; verify visible `:focus-visible` ring, `Escape` dismissal, and focus restoration on close.",
    "",
    "## 5. `fix-layout-shift` (CLS) Checklist",
    "- [ ] **Explicit Media Bounds:** Set `width`/`height` attributes or CSS `aspect-ratio` on images, SVG stages, and preview cards before load.",
    "- [ ] **Numeric Stability:** Apply `font-variant-numeric: tabular-nums` to live counters, timestamps, progress percentages, and price/metric columns.",
    "- [ ] **Reserved Dynamic Space:** Reserve height/width for inline validation errors, async status banners, and skeleton loaders so content below never jumps.",
    "- [ ] **Zero Layout-Property Animation:** Confirm `npx agent-studio ui-lint` reports zero unintended `layout-property-animation` or `transition-all` regressions.",
    "- [ ] **Scrollbar Stability:** Use `scrollbar-gutter: stable` on primary scroll containers when modal/drawer toggles lock body scroll.",
    "",
    "---",
    "*Optional upstream pack:* For React, Next.js, Expo, or Swift projects needing framework-specific motion primitives, run `npx skills@latest add emilkowalski/skills`. MIT Attribution: Emil Kowalski (`emilkowalski/skills` v2.1.1).",
    "",
  ].join("\n");
}

function renderGraphifyAstSkillTemplate(): string {
  return [
    "---",
    "name: graphify-ast",
    "description: Opt-in local Graphify AST graph adapter (`agent-studio graphify`) producing hub/coupling summaries and CSP-safe inline SVG architecture diagrams from optional graph.json.",
    "disable-model-invocation: true",
    "---",
    "",
    "# Graphify AST Graph Pack (`/graphify-ast`)",
    "",
    "Consumes optional local `graph.json` (or `.graphify/graph.json`) generated externally without introducing Python or mandatory runtime dependencies.",
    "",
    "## Usage",
    "- Inspect availability, hubs & edge counts: `npx agent-studio graphify --json`",
    "- Render CSP-safe inline SVG to stdout: `npx agent-studio graphify --svg`",
    "- Write SVG file inside workspace: `npx agent-studio graphify --svg --out docs/mockups/arch-graph.svg`",
    "",
    "## Invariants",
    "- **Graceful Absence:** When `graph.json` is absent, returns `{ available: false, reason: \"missing\" }` with zero warning noise.",
    "- **Non-Color Edge Encoding:** `EXTRACTED` edges render solid (`stroke-width=\"1.6\"`); `INFERRED` edges render dashed (`stroke-dasharray=\"5 3\"`) with a visible legend.",
    "- **Strict CSP & Bounds:** Bounded (`maxNodes: 80`, `maxEdges: 200`), XML-escaped, zero `<script>`, zero `<foreignObject>`, zero external `href`.",
    "",
  ].join("\n");
}

const SKILL_PACK_CATALOG: Record<SkillPackId, SkillPackDefinition> = {
  "ui-ux-pro-max": {
    id: "ui-ux-pro-max",
    title: "UI/UX Pro Max",
    description:
      "Frontend design tokens, configured viewport & scale layout, WCAG AA accessibility, and CSP-safe self-contained mockups.",
    skills: [
      {
        id: "ui-ux-pro-max",
        relDir: "skills/ui-ux-pro-max",
        render: renderUiUxProMaxSkillTemplate,
      },
    ],
    signals: [
      "Frontend UI framework detected in dependencies (React/Vue/Svelte/Solid/Angular/Vite/Next/Nuxt/Astro/Remix)",
      "Frontend workspace directory detected (web/, frontend/, client/, ui/)",
      "Existing HTML mockup artifacts detected in mockupsDirs",
    ],
    notes: [
      "Pure Markdown guidance; zero runtime dependencies.",
      "Aligned with strict mockup iframe CSP (default-src 'none'; style-src 'unsafe-inline'; connect-src 'none').",
    ],
  },
  "impeccable-ui-lint": {
    id: "impeccable-ui-lint",
    title: "Impeccable UI Lint",
    description:
      "Opt-in read-only static UI & mockup CSP lint workflow (`agent-studio ui-lint`).",
    skills: [
      {
        id: "impeccable-ui-lint",
        relDir: "skills/impeccable-ui-lint",
        render: () => renderImpeccableUiLintSkillTemplate(),
      },
    ],
    signals: [
      "Frontend UI signals paired with CSS stylesheets or HTML mockups at depth-1",
    ],
    notes: [
      "Powered by built-in zero-dependency `agent-studio ui-lint` command.",
      "Opt-in only; never wired into exit-code-2 PostToolUse hooks.",
    ],
  },
  "design-engineering": {
    id: "design-engineering",
    title: "Design Engineering",
    description:
      "Craft-grade UI motion, interaction polish, edge-case UI stress testing (`break-ui`), and CLS layout-shift prevention.",
    skills: [
      {
        id: "design-engineering",
        relDir: "skills/design-engineering",
        render: () => renderDesignEngineeringSkillTemplate(),
      },
    ],
    signals: [
      "Frontend UI signals paired with CSS stylesheets or HTML mockups at depth-1",
    ],
    notes: [
      "Pure Markdown guidance distilled from emilkowalski/skills (MIT); zero runtime dependencies.",
      "Framework-agnostic vanilla CSS/JS aligned with strict mockup iframe CSP (default-src 'none'; style-src 'unsafe-inline'; connect-src 'none').",
      "For React/Next.js/Expo/Swift projects, optionally install upstream: npx skills@latest add emilkowalski/skills",
    ],
  },
  "graphify-ast": {
    id: "graphify-ast",
    title: "Graphify AST Architecture Graph",
    description:
      "Opt-in local `graph.json` AST hub/coupling summary & CSP-safe inline SVG renderer (`agent-studio graphify`).",
    skills: [
      {
        id: "graphify-ast",
        relDir: "skills/graphify-ast",
        render: () => renderGraphifyAstSkillTemplate(),
      },
    ],
    signals: [
      "Local graph.json or .graphify/graph.json present at project root",
      "process.volatilityAudit.enabled is true",
      "Large multi-module brownfield workspace (monorepo or >= 6 src/ modules)",
    ],
    notes: [
      "Consumes pre-generated local graph.json only; never invokes Python or network tools.",
      "Degrades gracefully when graph.json is absent.",
    ],
  },
};

export function isSkillPackId(value: string): value is SkillPackId {
  return (SKILL_PACK_IDS as readonly string[]).includes(value);
}

export function parseSkillPackIds(values: readonly string[]): SkillPackId[] {
  const seen = new Set<SkillPackId>();
  const out: SkillPackId[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const id = part.trim();
      if (!id) continue;
      if (!isSkillPackId(id)) {
        throw new Error(
          `Unknown skill pack "${id}". Expected one of: ${SKILL_PACK_IDS.join(", ")}.`,
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export function getSkillPack(id: SkillPackId): SkillPackDefinition {
  const pack = SKILL_PACK_CATALOG[id];
  if (!pack) {
    throw new Error(
      `Unknown skill pack "${String(id)}". Expected one of: ${SKILL_PACK_IDS.join(", ")}.`,
    );
  }
  return pack;
}

export function listSkillPacks(): SkillPackDefinition[] {
  return SKILL_PACK_IDS.map((id) => SKILL_PACK_CATALOG[id]);
}

export function resolveSkillPackSkills(
  packIds: readonly SkillPackId[],
  manifest?: TeamManifest,
): SkillTemplate[] {
  const seenPacks = new Set<SkillPackId>();
  const seenSkillIds = new Set<string>();
  const result: SkillTemplate[] = [];

  for (const id of packIds) {
    if (!isSkillPackId(id)) {
      throw new Error(
        `Unknown skill pack "${String(id)}". Expected one of: ${SKILL_PACK_IDS.join(", ")}.`,
      );
    }
    if (seenPacks.has(id)) continue;
    seenPacks.add(id);
    const def = SKILL_PACK_CATALOG[id];
    for (const entry of def.skills) {
      if (seenSkillIds.has(entry.id)) continue;
      seenSkillIds.add(entry.id);
      result.push({
        id: entry.id,
        relDir: entry.relDir,
        content: entry.render(manifest),
      });
    }
  }

  return result;
}

function isSafeRegularFile(root: string, relPath: string): boolean {
  try {
    const abs = assertContainedPath(root, relPath, "skill-pack signal");
    if (isSymlinkEscapingBase(root, abs, "skill-pack signal")) return false;
    const st = fs.lstatSync(abs);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function dirHasMatchingFilesDepth1(
  root: string,
  relDir: string,
  extSet: ReadonlySet<string>,
  checkSubdirMockupHtml = false,
): boolean {
  let absDir: string;
  try {
    absDir = assertContainedPath(root, relDir, "skill-pack dir signal");
    if (isSymlinkEscapingBase(root, absDir, "skill-pack dir signal")) {
      return false;
    }
    const st = fs.lstatSync(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const childAbs = path.join(absDir, entry.name);
    try {
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) continue;
      if (st.isFile() && extSet.has(path.extname(entry.name).toLowerCase())) {
        return true;
      }
      if (checkSubdirMockupHtml && st.isDirectory()) {
        const mockupHtml = path.join(childAbs, "mockup.html");
        try {
          const mSt = fs.lstatSync(mockupHtml);
          if (!mSt.isSymbolicLink() && mSt.isFile()) return true;
        } catch {
          // ignore missing
        }
      }
    } catch {
      continue;
    }
  }
  return false;
}

function countDepth1Subdirs(root: string, relDir: string): number {
  try {
    const absDir = assertContainedPath(root, relDir, "skill-pack subdir count");
    if (isSymlinkEscapingBase(root, absDir)) return 0;
    const st = fs.lstatSync(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
    return fs
      .readdirSync(absDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.isDirectory() && !e.isSymbolicLink())
      .length;
  } catch {
    return 0;
  }
}

export function detectRecommendedSkillPacks(
  projectRoot: string,
  detected: Pick<DetectedRepoInfo, "architecture" | "mockupsDirs">,
  manifest?: TeamManifest,
): SkillPackRecommendation[] {
  const root = path.resolve(projectRoot);
  const recommendations: SkillPackRecommendation[] = [];

  // 1. Frontend & Mockup signals
  const uiSignals: string[] = [];
  const matchedFrameworks = detected.architecture.frameworks.filter((f) =>
    FRONTEND_FRAMEWORKS.has(f),
  );
  if (matchedFrameworks.length > 0) {
    uiSignals.push(`frameworks:${matchedFrameworks.join(",")}`);
  }
  const matchedTopDirs = detected.architecture.topLevelDirs.filter((d) =>
    FRONTEND_TOP_DIRS.has(d),
  );
  if (matchedTopDirs.length > 0) {
    uiSignals.push(`dirs:${matchedTopDirs.join(",")}`);
  }

  const htmlExts = new Set([".html", ".htm"]);
  const hasMockups = detected.mockupsDirs.some((dir) =>
    dirHasMatchingFilesDepth1(root, dir, htmlExts, true),
  );
  if (hasMockups) {
    uiSignals.push("mockups:html");
  }

  if (uiSignals.length > 0) {
    recommendations.push({
      id: "ui-ux-pro-max",
      matchedSignals: [...uiSignals],
      reason: `Frontend UI/mockup signals detected (${uiSignals.join(", ")})`,
    });
  }

  // 2. CSS / Mockup lint signals
  const cssExts = new Set([".css"]);
  const hasCssFiles = CSS_PROBE_DIRS.some((dir) =>
    dirHasMatchingFilesDepth1(root, dir, cssExts, false),
  );
  if (uiSignals.length > 0 && (hasCssFiles || hasMockups)) {
    const lintSignals = [
      ...uiSignals,
      ...(hasCssFiles ? ["styles:css"] : []),
    ];
    recommendations.push({
      id: "impeccable-ui-lint",
      matchedSignals: lintSignals,
      reason: `Frontend CSS/mockup lint targets detected (${lintSignals.join(", ")})`,
    });
    recommendations.push({
      id: "design-engineering",
      matchedSignals: lintSignals,
      reason: `Frontend CSS/mockup design-engineering targets detected (${lintSignals.join(", ")})`,
    });
  }

  // 3. Graphify AST signals
  const graphSignals: string[] = [];
  if (isSafeRegularFile(root, "graph.json")) {
    graphSignals.push("file:graph.json");
  } else if (isSafeRegularFile(root, ".graphify/graph.json")) {
    graphSignals.push("file:.graphify/graph.json");
  }
  if (manifest?.process?.volatilityAudit?.enabled === true) {
    graphSignals.push("process:volatilityAudit");
  }
  const srcModuleCount = countDepth1Subdirs(root, "src");
  if (
    detected.architecture.topologyHints.includes("monorepo") ||
    detected.architecture.monorepoWorkspaces.length >= 2 ||
    srcModuleCount >= 6
  ) {
    graphSignals.push(
      srcModuleCount >= 6
        ? `brownfield:src-modules=${srcModuleCount}`
        : "brownfield:monorepo",
    );
  }

  if (graphSignals.length > 0) {
    recommendations.push({
      id: "graphify-ast",
      matchedSignals: graphSignals,
      reason: `Architecture/AST graph signals detected (${graphSignals.join(", ")})`,
    });
  }

  return recommendations;
}
