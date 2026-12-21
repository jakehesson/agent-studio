# Technical Spec — Tier 1 & Tier 2 Agent Skill Upgrades

- **Board Items:** `S1-175` (design), `S1-176` (Tier 1 skills/compiler/blueprints), `S1-177` (Tier 2 UI Lint, Graphify AST, presets), `S1-179` (Tier 2 backend debt pass)
- **Status:** Draft (ready for engineering upon UX companion spec alignment)
- **Companion UX Spec:** Owns Fold 7 cover bottom nav (`T1.1`, `<= 5` primary tabs + More sheet, `>= 11px` floor, `data-hide-mockups` / `embed=1` parity) and opt-in Playwright visual verification (`T2.2`).

## 1. Goal & Non-Goals

**Goal:** Specify closed-layer module placement, compiler frontmatter contracts, zero-dep opt-in tooling (`ui-lint`, Graphify AST adapter + inline SVG, skill-pack presets), and low-risk backend debt cleanup for `S1-176`, `S1-177`, and `S1-179`.

**Non-Goals:**
- Adding mandatory runtime npm dependencies or network calls.
- Changing `compileTeam` / `sync` / `doctor` away from deterministic Layer 0 + Layer 2 merging (never read Layer 1 in CI).
- Adding blocking Claude Code exit-code-2 `PostToolUse` hooks (`buildClaudeCodeHooks()` in `src/compiler/claude-code.ts` remains unchanged).
- Modifying `signMockupCapabilityToken`, `verifyMockupCapabilityToken`, mockup CSP headers, `FEEDBACK.md`/`CHAT.jsonl` 403 guards, or `flag: "wx"` atomic stub creation.
- Modifying `src/schema/team.ts` (`manifest.skills` is already `SafeRelativePosixPathSchema[]` and supports opt-in pack skills with zero schema migration).

## 2. Closed-Layer Placement & Ownership

All additions obey `.agent-team/team.yaml` (`clients -> server-cli-mcp -> compiler -> templates/board -> telemetry -> models`, `* -> schema`; forbidden: `compiler -> server-cli-mcp`, `schema -> *`, `clients -> src/*`).

| File | Layer | Owner | Allowed Imports | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `src/compiler/shared.ts` | `compiler` | `S1-176` | existing | Add Karpathy/Ponytail *Simplicity First / Surgical Changes* rule in `renderSharedTeamRules()`. |
| `src/templates/prompts.ts` | `templates` | `S1-176` | existing | Add CSP + vanilla-CSS guardrails in `renderUxDesignerPrompt()`. |
| `src/templates/skills.ts` | `templates` | `S1-176` / `S1-179` | existing | Anti-rationalization tables, a11y/webperf, Impeccable vocabulary (`ux-review`, `code-review`, `qa-validation`); S1-179 helper dedup. |
| `.agent-team/agents/ux-designer.md`, `.agent-team/skills/*/SKILL.md` | config | `S1-176` | n/a | Mirror prompt/skill upgrades & audited `disable-model-invocation: true`, then run `agent-studio sync`. |
| `src/templates/ui-lint.ts` *(new)* | `templates` | `S1-177` | `node:fs`, `node:path`, `compiler/shared.ts` | Zero-dep read-only static CSS & mockup HTML linter (`templates -> compiler` allowed). |
| `src/templates/graphify.ts` *(new)* | `templates` | `S1-177` | `node:fs`, `node:path`, `compiler/shared.ts` | Zero-dep `graph.json` loader/validator + CSP-safe inline SVG renderer (`EXTRACTED` vs `INFERRED`). |
| `src/templates/presets.ts` *(new)* | `templates` | `S1-177` | `detect.ts`, `compiler/shared.ts` | Opt-in skill-pack catalog, signal detector & `SKILL.md` renderers. |
| `src/templates/detect.ts` | `templates` | `S1-177` | `presets.ts` | Expose `recommendedSkillPacks` on `DetectedRepoInfo` (additive field, bounded depth-1). |
| `src/templates/manifest.ts` | `templates` | `S1-177` | `presets.ts` | Optional `skillPacks?: SkillPackId[]` on `BuildManifestOptions` (default omitted => lean). |
| `src/templates/index.ts` | `templates` | `S1-177` | `./ui-lint.js`, `./graphify.js`, `./presets.js` | Re-export new template modules. |
| `src/cli/commands/ui-lint.ts` *(new)* | `server-cli-mcp` | `S1-177` | `templates/ui-lint.ts`, `compiler/shared.ts` | Thin CLI adapter for `agent-studio ui-lint` (`server-cli-mcp -> templates` allowed). |
| `src/cli/commands/graphify.ts` *(new, optional thin CLI)* | `server-cli-mcp` | `S1-177` | `templates/graphify.ts` | CLI adapter for `agent-studio graphify` (renders SVG or JSON summary for `volatility-audit` / `team-setup`). |
| `src/cli/commands/init.ts` | `server-cli-mcp` | `S1-177` | `templates/presets.ts` | Parse `--skill-packs <csv>` / `--skill-pack <id>` and forward to `scaffoldAgentTeam`. |
| `src/cli/index.ts` | `server-cli-mcp` | `S1-177` | `commands/ui-lint.ts`, `commands/graphify.ts` | Register `ui-lint` (and `graphify`) in `main()` and `printHelp()`. |
| `src/server/mockups.ts` | `server-cli-mcp` | `S1-179` | existing + `compiler/shared.ts`, `board/registry.ts` | Safe path/symlink/`team.yaml`/ENOENT debt cleanup (`server-cli-mcp -> compiler` allowed). |

## 3. Tier 1 — Compiler Frontmatter & Prompt Contracts (`S1-176`)

### 3.1 Compiler `disable-model-invocation: true` Verification
Verified directly against all three compilers:
- `loadManifestSkills()` (`src/compiler/shared.ts:260-292`) calls `splitFrontmatter()` (`shared.ts:23-38`), preserving the YAML block between opening `---\n` and closing `\n---\n` **verbatim** (LF-normalized, trimmed) without re-parsing or reordering keys.
- `compileAntigravity()` (`src/compiler/antigravity.ts:134-147`) -> `${pluginDir}/skills/${skill.id}/SKILL.md`: writes `skill.frontmatter` verbatim via `wrapGeneratedMarkdown(skill.body, fm)`.
- `compileClaudeCode()` (`src/compiler/claude-code.ts:103-116`) -> `.claude/skills/${skill.id}/SKILL.md`: writes `skill.frontmatter` verbatim via `wrapGeneratedMarkdown(skill.body, fm)`.
- `compileCopilotVsCode()` (`src/compiler/copilot-vscode.ts:251-288`) -> `.github/skills/${skill.id}/SKILL.md`: writes `skill.frontmatter` verbatim via `wrapGeneratedMarkdown(skill.body, fm)`.
- **Legacy-local Copilot caveat (`copilot-vscode.ts:132-181, 264-287`):** Under `harness === "legacy-local"`, `learn.prompt.md`, `retro.prompt.md`, and `handoff.prompt.md` intentionally re-serialize only `{ description, agent: "agent" }` (slash-invoked prompts, not auto-loaded skills). Default `copilot` harness omits `.prompt.md` files; preserve this behavior (`tests/unit/compiler.test.ts:523-563, 1486, 1701`).
- **Hash / `sync --check` invariant:** `wrapGeneratedMarkdown()` (`src/compiler/merge.ts:39-53`) hashes `---\n${cleanFm}\n---\n\n${cleanBody}\n`. Do **not** YAML round-trip `skill.frontmatter` inside `loadManifestSkills()`. Always run `npx agent-studio sync` in the same change before `sync --check`.

### 3.2 `disable-model-invocation: true` Skill Audit Table

| Classification | Skills | Rationale |
| :--- | :--- | :--- |
| Already `true` | `learn`, `volatility-audit` | Explicit user-triggered write/audit commands. |
| Set `true` in `S1-176` | `team-setup`, `session-retrospective` (and workspace-local `release-management`) | High-side-effect / release / retro workflows; must not auto-fire unprompted. |
| Keep unset (auto-eligible) | `agile-board-workflow`, `architecture-spec`, `architecture-review`, `adr`, `ux-review`, `code-review`, `qa-validation`, `token-efficiency`, `model-routing`, `handoff`, `grill-me`, `platform-validation` | Core specialist guidance or workflow skills invoked programmatically (`volatility-audit` hands off to `grill-me`). |

### 3.3 Core Rules & Prompt Additions
- **`src/compiler/shared.ts` (`renderSharedTeamRules`):** Append one concise numbered rule (rule `14`) in `Token & Context Discipline (Core — All Agents)` for *Simplicity First / Surgical Changes* (minimum viable diff, reuse existing helpers before creating new abstractions, no speculative fallbacks or unrelated drive-by refactors, keep changes strictly scoped to acceptance criteria). Keep wording compact to avoid per-session prompt bloat.
- **`src/templates/skills.ts` + `.agent-team/skills/`:**
  - `ux-review`: Add compact anti-rationalization table (excuse -> rule for clipping, `< 11px`, color-only state, skipped Fold 7 widths, external CDN), a11y/webperf checks (CLS, `content-visibility`, `:focus-visible`, `prefers-reduced-motion`), and Impeccable design vocabulary (hierarchy, rhythm, restraint, affordance).
  - `code-review`: Add anti-rationalization table (excuse -> rule for skipped tests, swallowed errors, speculative abstractions, unverified mocks).
  - `qa-validation`: Add anti-rationalization table (excuse -> rule for "looks fine visually", skipped failing checkpoint, partial diff verification, unclosed testruns).
- **`src/templates/prompts.ts` + `.agent-team/agents/ux-designer.md`:** Reinforce vanilla-CSS-first preference (tokens/container queries/`100dvh` over heavy frameworks) and mockup iframe CSP safety (`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'` — zero external `<link>`, `<script>`, Google Fonts, or CDN URLs). Keep `AGENTS.md` core token-efficiency & live-checklist invariants intact.

## 4. Tier 2 — Productized Tooling Contracts (`S1-177`)

### 4.1 Static UI Lint Engine (`src/templates/ui-lint.ts` + `src/cli/commands/ui-lint.ts`)

Read-only, zero-dependency, regex/line-scanner engine. Opt-in only (never wired into `PostToolUse` exit-code-2 hooks or default `CP0`/`CP1`).

```ts
export type UiLintSeverity = "error" | "warn" | "info";
export type UiLintRuleId =
  | "font-size-below-floor"
  | "external-resource-csp"
  | "inline-event-handler"
  | "missing-focus-visible"
  | "unguarded-animation"
  | "hardcoded-100vh"
  | "missing-viewport-meta"
  | "img-missing-alt";

export interface UiLintFinding {
  ruleId: UiLintRuleId;
  severity: UiLintSeverity;
  file: string; // POSIX workspace-relative path
  line: number; // 1-indexed
  column: number; // 1-indexed
  message: string;
  snippet: string; // capped at 160 chars
}

export interface UiLintOptions {
  paths?: string[]; // relative files/dirs; default: ["web/src", "docs/mockups"] (only existing)
  mockupsOnly?: boolean; // limit to docs/mockups/**/*.html (or manifest mockupsDirs)
  rules?: UiLintRuleId[]; // optional allowlist
  minFontPx?: number; // default: 11
  maxFiles?: number; // default: 250
  maxFileBytes?: number; // default: 1_048_576 (1 MiB)
}

export interface UiLintReport {
  schemaVersion: 1;
  projectRoot: string;
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  summary: { errors: number; warnings: number; infos: number };
  findings: UiLintFinding[];
}

export function runUiLint(projectRoot: string, options?: UiLintOptions): UiLintReport;
```

**Default Rule Severities & Heuristics:**
- `external-resource-csp` (`error` in mockup HTML, `warn` in CSS): `<link href="https://...">`, `<script src="http(s)://...">`, `@import url("http(s)://...")`, `fonts.googleapis.com` / `fonts.gstatic.com`, external `url(https://...)`.
- `inline-event-handler` (`error` in mockup HTML): `on(click|change|input|submit|keydown|load|error)=` attributes violating strict CSP.
- `font-size-below-floor` (`warn`): CSS `font-size` in `px` `< minFontPx` (default `11`), ignoring `0px` and comments.
- `missing-focus-visible` (`warn`): Stylesheet declares `:hover` or `outline:\s*none`/`0` without any `:focus-visible` rule in the scanned set.
- `unguarded-animation` (`warn`): `animation:`/`@keyframes` or non-trivial `transition:` (> `150ms`) when the file has no `prefers-reduced-motion` block.
- `hardcoded-100vh` (`warn`): `100vh` (suggest `100dvh` for foldable/mobile browser bars).
- `missing-viewport-meta` (`info` in mockup HTML): HTML lacks `<meta name="viewport"...>`.
- `img-missing-alt` (`warn` in mockup HTML): `<img ...>` without `alt=`.

**CLI Contract (`agent-studio ui-lint`):**
- Flags: `--project <dir>`, `--paths <csv>`, `--mockups-only`, `--rules <csv>`, `--min-font-px <n>`, `--json`, `--strict` (warnings fail), `--warn-only` (always exit `0`).
- Exit codes: `0` (clean, or `--warn-only`), `1` (findings meeting failure threshold: `errors > 0`, or `warnings > 0` with `--strict`), `1` on invalid CLI args/unsafe path. **Never** emit exit code `2`.
- Security: Use `assertContainedPath()` and `lstatSync` symlink refusal; skip `node_modules`, `.git`, `dist`, `dist-test`, `build`, dotfiles, and files exceeding `maxFileBytes`; strip comment spans before matching so commented examples don't false-positive.

### 4.2 Graphify AST Adapter & CSP-Safe Inline SVG (`src/templates/graphify.ts`)

Consumes optional local `graph.json` produced externally (never invokes Python/Graphify network tools). Missing `graph.json` returns `{ available: false, reason: "missing" }` cleanly.

```ts
export type GraphEdgeKind = "EXTRACTED" | "INFERRED";

export interface GraphifyNode {
  id: string;
  label: string;
  group?: string;
  file?: string;
  layer?: string;
}

export interface GraphifyEdge {
  source: string;
  target: string;
  relation?: string;
  kind: GraphEdgeKind; // normalized; defaults to "INFERRED" if ambiguous/missing
  confidence?: number; // 0..1 optional
}

export interface GraphifyLoadResult {
  available: boolean;
  reason?: "missing" | "too_large" | "invalid_json" | "invalid_schema" | "unsafe_path";
  sourcePath?: string;
  nodes: GraphifyNode[];
  edges: GraphifyEdge[];
  summary: {
    totalNodes: number;
    totalEdges: number;
    extractedEdges: number;
    inferredEdges: number;
    groups: string[];
  };
}

export interface GraphifySvgOptions {
  width?: number; // default: 960
  maxNodes?: number; // default: 80
  maxEdges?: number; // default: 200
  title?: string;
}

export function loadGraphifyJson(
  projectRoot: string,
  relPath?: string, // default candidates: ["graph.json", ".graphify/graph.json"]
  options?: { maxBytes?: number }, // default: 5_242_880 (5 MiB)
): GraphifyLoadResult;

export function renderGraphifySvg(
  graph: GraphifyLoadResult,
  options?: GraphifySvgOptions,
): string;
```

**CSP & Accessibility Contract for `renderGraphifySvg()`:**
- Pure deterministic inline `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="..." viewBox="...">` with `<title>`, `<desc>`, and inline `<style>` only. Zero `<script>`, `<foreignObject>`, external `href`, or network references.
- Escape every dynamic string (`&`, `<`, `>`, `"`, `'`) via local pure `escapeXml()`.
- **Non-color encoding:** `EXTRACTED` edges use solid stroke (`stroke-width="1.6"`); `INFERRED` edges use dashed stroke (`stroke-dasharray="5 3"`, `opacity="0.72"`) + visible legend distinguishing *Extracted (solid)* vs *Inferred (dashed)*.
- **Bounded layout:** Deterministic grouped layered columns (sorted by `group ?? layer ?? "default"`, then code-unit `id`); cap at `maxNodes`/`maxEdges` and render an overflow summary badge (`+N nodes / +M edges omitted`).
- **Integration:** Update `renderVolatilityAuditSkillTemplate()` (`src/templates/skills.ts`) and `renderTeamSetupSkillTemplate()` to check for optional `graph.json` via `agent-studio graphify --json` (or `--svg <out>`), embedding the SVG inside the ephemeral `volatility-audit-<date>/mockup.html` when available and degrading gracefully with zero warning noise when absent.
- **Optional thin CLI (`agent-studio graphify`):** Flags `--project <dir>`, `--input <relPath>`, `--svg <outRelPath>`, `--json`, `--max-nodes <n>`, `--max-edges <n>`. Refuses symlink/escaping `--input` and `--svg` targets via `assertContainedPath()`.

### 4.3 Opt-In `team-setup` Skill-Pack Presets (`src/templates/presets.ts`)

```ts
export type SkillPackId =
  | "ui-ux-pro-max"
  | "impeccable-ui-lint"
  | "graphify-ast";

export interface SkillPackDefinition {
  id: SkillPackId;
  title: string;
  description: string;
  skills: Array<{ id: string; relDir: string; render: (manifest?: TeamManifest) => string }>;
  signals: string[]; // human-readable detection rationale
}

export interface SkillPackRecommendation {
  id: SkillPackId;
  matchedSignals: string[];
  reason: string;
}

export const SKILL_PACK_IDS: readonly SkillPackId[];
export function getSkillPack(id: SkillPackId): SkillPackDefinition;
export function detectRecommendedSkillPacks(
  projectRoot: string,
  detected: DetectedRepoInfo,
): SkillPackRecommendation[];
export function resolveSkillPackSkills(
  packIds: readonly SkillPackId[],
  manifest?: TeamManifest,
): SkillTemplate[];
```

**Detection Signals (bounded depth-1, zero FS recursion, deterministic CI):**
- `ui-ux-pro-max`: `detected.architecture.frameworks` contains frontend UI framework (`react|vue|svelte|solidjs|angular|vite|nextjs|nuxt|astro|remix`) OR `detected.architecture.topLevelDirs` contains `web|frontend|client|ui` OR `detected.mockupsDirs.length > 0` with existing files.
- `impeccable-ui-lint`: same frontend/mockup signals plus presence of `.css` files at depth-1 of `web/src/` or `docs/mockups/`.
- `graphify-ast`: `graph.json` or `.graphify/graph.json` exists at root, OR `manifest.process?.volatilityAudit?.enabled === true`.

**Lean Default & CI Determinism Invariants:**
- When `options?.skillPacks` is omitted or empty, `buildDefaultTeamManifest()` and `getDefaultSkills()` emit the **exact** existing default set (zero bloat for backend/CLI repos).
- `init` adds `--skill-packs <csv>` (repeatable `--skill-pack <id>`); unknown IDs throw a clear validation error. Selected packs append their `skills/<id>` entries to `manifest.skills` (deduplicated, stable order) and scaffold their `SKILL.md` files with `disable-model-invocation: true` on pack-specific audit workflows where appropriate.
- `team-setup` skill reports `detected.recommendedSkillPacks` and asks before opting in (never silently mutates existing repos).

## 5. Tier 2 — Backend Debt Pass Targets (`S1-179`)

Strictly refactor-only: preserve HTTP status codes, SSE broadcasts, CSP headers, `MOCKUP_SLUG_RE`, token signing/verification, `FEEDBACK.md`/`CHAT.jsonl` 403 guards, and `flag: "wx"` atomic creation.

1. **`src/server/mockups.ts:455-463` — Duplicate `slugifyProject()`:** Evaluate replacing with `slugifyProjectId` from `../board/registry.js` (already imported at line 6). *Edge-case guard:* preserve underscore (`_`) retention and `"project"` fallback — if `slugifyProjectId` strips `_`, parameterize or keep a 1-line tested wrapper; do not break existing mockup IDs.
2. **`src/server/mockups.ts:84-107` — Duplicate `realpathNativeSync()` / `resolveRealWithAncestorSync()`:** Compare with `resolveRealWithMissingTail()` in `src/compiler/shared.ts:60-95` (`server-cli-mcp -> compiler` allowed). *Edge-case guard:* `resolveRealWithMissingTail` throws on dangling symlinks whereas `isProtectedWorkspaceRoot` requires non-throwing fallback; either add an opt-in `{ onDanglingSymlink: "throw" | "preserve" }` option in `compiler/shared.ts` (default `"throw"`) or isolate a single shared helper in `compiler/shared.ts`.
3. **`src/server/mockups.ts:500-505, 651-664, 736-760, 1255-1272, 1562-1641` — Repeated symlink + realpath containment boilerplate:** Consolidate 7+ repeated `lstat` -> `isSymbolicLink` -> `isDirectory`/`isFile` -> `realpath` -> `pathMatchesRoot` blocks into one internal helper `assertContainedRegularEntry(baseReal, targetPath, kind: "file" | "dir")` returning discriminated status (`"ok" | "missing" | "symlink" | "wrong_kind" | "escape" | "error"`). Map cleanly to existing `false` / `403` / `404` / `MockupStubError(403)` contracts.
4. **`src/server/mockups.ts:1520-1532` — Unguarded `.agent-team/team.yaml` read in `createMockupStub()`:** Extract shared `readTeamManifestMockupsDirs(wsRoot, teamPath)` reusing the symlink + regular-file + `<= 1 MiB` check from `readManifestMockupDirs()` (`mockups.ts:729-768`), removing the unguarded direct `fs.readFile`.
5. **`src/server/mockups.ts:1299-1302, 1571-1574, 1581-1584, 1604-1607, 1622-1625` — Repeated `ENOENT` error guard & `src/templates/skills.ts` helper dedup:** Add tiny `isEnoent(err)` helper in `mockups.ts`. In `src/templates/skills.ts`, extract pure local helpers `formatSkillFrontmatter({ name, description, disableModelInvocation })`, `codeCell(val)`, and `tableCell(val)` to eliminate repeated `sanitizeManagedMarkdownField(..., { inlineCode: true, tableCell: true })` and frontmatter string-array boilerplate (zero output diff on unchanged templates).

## 6. Edge Cases & Verification Checklist

- **Layer & CI determinism:** Verify `node dist/cli/index.js sync --check` exits `0` after compiling `.agent-team/` into `.claude/`, `.github/`, and plugin outputs. Verify zero new Layer 1 reads in `compileTeam`, `sync`, `doctor`, or `presets.ts`.
- **Frontmatter preservation:** Unit assertions in `tests/unit/compiler.test.ts` verifying `disable-model-invocation: true` is preserved byte-for-byte in Antigravity, Claude Code, and Copilot `SKILL.md` outputs (and remains intentionally omitted from `legacy-local` `.prompt.md`).
- **New unit tests:**
  - `tests/unit/ui-lint.test.ts` — all 8 rule IDs, comment stripping, symlink/escape refusal, `maxFileBytes`/`maxFiles` bounds, `--strict`/`--warn-only` exit codes (`0`/`1`, never `2`).
  - `tests/unit/graphify.test.ts` — missing `graph.json` graceful fallback, `EXTRACTED` vs `INFERRED` non-color SVG attributes, XSS/XML escaping (`<script>`, quotes, `&`), node/edge overflow cap, symlink/size refusal.
  - `tests/unit/skill-presets.test.ts` — signal detection per pack, lean default manifest invariance when omitted, explicit `--skill-packs` deduplication & invalid ID error.
  - Existing regressions: `tests/unit/security-http-mockups.test.ts`, `tests/unit/mockup-chat.test.ts`, `tests/unit/templates-retrospective.test.ts`, `tests/unit/compiler.test.ts`.
- **Required Checkpoints:**
  - `CP0`: `npm run check && npm test`
  - `CP1`: `npm --prefix web run check && npm --prefix web run build`
  - Sync parity: `node dist/cli/index.js sync --check`
  - Fitness/layer boundary check: confirm zero forbidden imports across `src/templates/{ui-lint,graphify,presets}.ts`, `src/cli/commands/{ui-lint,graphify}.ts`, and `src/server/mockups.ts`.
