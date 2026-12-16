# Technical Specification: Zero-Bloat, User-Configurable IDesign Additions (`S1-159`)

- **Status:** Proposed (Design Spec)
- **Item:** `S1-159` (Covers `S1-160`, `S1-161`, `S1-162`, `S1-163`, `S1-164`)
- **Scope:** Backwards-compatible methodology schema extensions, stack-native boundary config codegen, built-in zero-install layer import scanner, board CPM / critical path & earned-value analyzer, user-configurable companion registry with `.mcp.json` sync & context-tax guard, optional on-demand domain glossary, and Web Studio UI integrations.
- **Target Version:** Next minor release (`0.x.0 -> 0.(x+1).0`, SemVer lockstep across `package.json`, `extension/package.json`, and `web/package.json`).

---

## 1. Goal, Non-Goals & Zero-Bloat Invariants

### 1.1 Goal
Deliver the five user-selected, high-leverage **IDesign & Project Design** capabilities—static boundary enforcement (both config codegen and built-in zero-install scanning), DAG Critical Path / Float / Earned Value telemetry on the Agile Board, a curated companion registry with MCP context-tax guardrails, and an optional on-demand domain glossary—strictly as **opt-in, zero-bloat** extensions to `.agent-team/team.yaml` and existing `agent-studio` surfaces.

### 1.2 Non-Goals
- **No new MCP servers or top-level MCP tools** for CPM, boundary codegen, layer scanning, or glossary lookups (`S1-162` extends the existing `board` MCP tool with `op: "critical_path"`).
- **No AST compiler dependencies** (no `typescript` compiler API, `ts-morph`, or Babel dependencies added to `package.json` for `builtin-ts`; scanning uses bounded pure-Node static import parsing).
- **No automatic execution of external linters or external companion CLIs inside `agent-studio sync` or `doctor`** (`doctor` runs only our bounded pure-Node `builtin-ts` scanner when explicitly selected via `linter: "builtin-ts"` and `mode !== "off"`).
- **No auto-injection of `docs/GLOSSARY.md` contents** into `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, or routine agent prompts.
- **No breaking changes to `BoardSchema` item fields or `ALLOWED_TRANSITIONS`** (`src/schema/board.ts`, `src/board/engine.ts`).

### 1.3 Zero-Bytes-When-Disabled & Hard Repository Invariants
| Invariant | Verification / Enforcement Mechanism |
| :--- | :--- |
| **Zero-Bytes-When-Disabled** | When `linter !== "builtin-ts"`, `process.projectDesign?.enabled !== true`, all `architecture.companions` are disabled/omitted, and `architecture.glossary?.enabled !== true`: `renderSharedTeamRules()`, `renderMethodologyRulesSection()`, `.mcp.json`, `mcp_config.json`, `.vscode/mcp.json`, and all `agents/*.md` emit **0 extra bytes** and existing `agent-studio` `.agent-team/team.yaml` passes `sync --check` with **0 drift**. |
| **1. 3-Layer Orchestrator Read-Only** | No edits to `orchestrator` capabilities or `PreToolUse` board guards; `board { op: "critical_path" }` is strictly read-only. |
| **2. Atomic Locks & Canonical Source** | All `.agent-team/team.yaml` edits acquire `withTeamYamlLock()` (`src/models/store.ts`); compiled outputs and `pipeline/board.json` are never hand-edited. |
| **3. `embed=1` Scoping & MCP App Read-Only** | Every new REST endpoint (`POST /api/team/methodology/generate-fitness`, `POST /api/team/methodology/scan-layers`, `POST /api/team/methodology/scaffold-glossary`, `GET /api/board/critical-path`) validates workspace containment via `resolveMethodologyProjectContext()` or `resolveProject()` + `assertAuthorizedWorkspaceRoot()`. MCP App remains read-only (`mcpTransport` blocks mutations with CLI guidance). |
| **4. Core Token-Efficiency Invariant** | `renderMethodologyRulesSection()` keeps its `METHODOLOGY_PROFILE_MAX_CHARS = 1800` hard cap; disabled MCP companions consume `0` tool-schema tokens; glossary emits at most a 1-line pointer when enabled. |
| **5. CI Determinism (Layer 0 + Layer 2 only)** | `compileTeam()`, `planCompiledFiles()`, and `checkTeamDrift()` read only Layer 0 (`COMPANION_CATALOG`) and Layer 2 (`.agent-team/team.yaml`, `model-index.json`) — never Layer 1 global index or workspace source code. |
| **6. Path & Symlink Containment** | All user-supplied output paths, baseline files, scanned source files, and glossary paths validate via `SafeRelativePosixPathSchema` + `assertContainedPath()` + `!isSymlinkEscapingBase()`. |
| **7. Fold 7 Three-Tier Responsive UI** | Board CPM/EVM strip and Team companion/fitness/glossary cards obey `< 640px` (`100dvh` segmented views), `640px–1020px` (`1fr 1fr` + hinge gap), `>= 1021px` desktop, `@container` KPI wrapping, `44px` coarse tap targets, and Light/Dark WCAG AA. |
| **8. SemVer Lockstep & Live Checklist** | Live checklist invariant in `renderSharedTeamRules()` remains untouched; feature release bumps minor version in lockstep across `package.json`, `extension/package.json`, and `web/package.json`. |

---

## 2. Unified Backwards-Compatible Schema Extensions

Target files: `src/schema/methodology.ts` and `src/schema/methodology-presets.ts` (re-exported via `src/schema/team.ts`). All new fields are `.optional()` on existing profiles so existing `.agent-team/team.yaml` files parse identically with zero unintended drift.

### 2.1 `FitnessLinterIdSchema` (`src/schema/methodology.ts`)
Extend the enum with `"builtin-ts"`:
```ts
export const FitnessLinterIdSchema = z.enum([
  "auto",
  "builtin-ts",
  "dependency-cruiser",
  "eslint-plugin-boundaries",
  "import-linter",
  "archunit",
  "netarchtest",
  "custom",
  "none",
]);
```
- Note: `evaluateFitnessStatus()` (`src/templates/fitness.ts`) MUST keep `"auto"` resolving to stack-native external linters (`dependency-cruiser`, etc.) first so existing `doctor` / `methodology-cli` / `methodology-http` expectations remain 100% preserved. `"builtin-ts"` is selected explicitly via `linter: "builtin-ts"` (and listed as an always-available zero-install option in UI/recommendations).

### 2.2 `ProcessProjectDesignSchema` (`src/schema/methodology.ts`)
```ts
export const ProcessProjectDesignSchema = z
  .object({
    enabled: z.boolean().default(false),
    showCriticalPath: z.boolean().default(true),
    earnedValue: z.boolean().default(true),
    bottleneckThreshold: z.number().int().min(2).max(20).default(3),
  })
  .passthrough();
export type ProcessProjectDesign = z.infer<typeof ProcessProjectDesignSchema>;
```
Add `projectDesign: ProcessProjectDesignSchema.optional()` to `ProcessProfileSchema`.
- **Preset defaults (`src/schema/methodology-presets.ts`):**
  - `idesign-project-design`: `{ enabled: true, showCriticalPath: true, earnedValue: true, bottleneckThreshold: 3 }`
  - `agile-scrum`, `shape-up`, `spec-lite`, `custom`: `{ enabled: false, showCriticalPath: true, earnedValue: true, bottleneckThreshold: 3 }`
- **Preset switching (`applyProcessPresetToManifest`):** When `current && opts.resetAll !== true`, preserve `current.projectDesign` ONLY if `current.projectDesign` differs from the prior preset's baseline `projectDesign`; otherwise adopt the target preset's `projectDesign` (so switching `agile-scrum -> idesign-project-design` enables Project Design unless customized).

### 2.3 `ArchitectureCompanionsSchema` & `COMPANION_CATALOG`
In `src/schema/methodology.ts`:
```ts
export const CompanionIdSchema = z.enum([
  "appmap",
  "d2",
  "serena",
  "excalidraw",
  "codescene",
]);
export type CompanionId = z.infer<typeof CompanionIdSchema>;

export const CompanionKindSchema = z.enum(["skill", "cli", "mcp"]);
export type CompanionKind = z.infer<typeof CompanionKindSchema>;

const SafeCompanionTextSchema = z
  .string()
  .min(1)
  .max(240)
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v), {
    message: "Companion command/arg must not contain control characters.",
  });

export const CompanionToggleSchema = z
  .object({
    enabled: z.boolean().default(false),
    command: SafeCompanionTextSchema.optional(),
    args: z.array(SafeCompanionTextSchema).max(24).optional(),
  })
  .passthrough();
export type CompanionToggle = z.infer<typeof CompanionToggleSchema>;

export const ArchitectureCompanionsSchema = z
  .object({
    appmap: CompanionToggleSchema.optional(),
    d2: CompanionToggleSchema.optional(),
    serena: CompanionToggleSchema.optional(),
    excalidraw: CompanionToggleSchema.optional(),
    codescene: CompanionToggleSchema.optional(),
  })
  .passthrough();
export type ArchitectureCompanions = z.infer<typeof ArchitectureCompanionsSchema>;
```
In `src/schema/methodology-presets.ts` (Layer 0 static catalog + pure tax calculator):
```ts
export interface CompanionCatalogEntry {
  id: CompanionId;
  label: string;
  kind: CompanionKind;
  estTokens: number; // Estimated per-turn tool-schema token tax
  heavyMcp: boolean; // True when kind === "mcp"
  mcpServerKey?: string;
  defaultCommand?: string;
  defaultArgs?: readonly string[];
  installHint: string;
  description: string;
  caveat: string;
}

export interface CompanionContextTaxReport {
  enabledIds: CompanionId[];
  enabledMcpIds: CompanionId[];
  enabledMcpCount: number;
  totalEstTokens: number;
  level: "green" | "amber" | "red";
  warnings: string[];
}
```
Catalog defaults:
| `id` | `kind` | `estTokens` | `defaultCommand` / `defaultArgs` | Caveat |
| :--- | :--- | ---: | :--- | :--- |
| `appmap` | `"skill"` | `0` | — (uses existing `appmap-*` skills) | Zero MCP overhead; runtime call-chain traces on demand |
| `d2` | `"cli"` | `0` | — (`d2` CLI) | Zero MCP overhead; text-to-diagram CLI invoked on demand |
| `serena` | `"mcp"` | `10000` | `uvx` `["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server", "--context", "ide-assistant"]` | Heavy semantic LSP MCP (~10k schema tokens/turn) |
| `excalidraw` | `"mcp"` | `4000` | `npx` `["-y", "excalidraw-mcp"]` | Diagramming canvas MCP (~4k schema tokens/turn) |
| `codescene` | `"mcp"` | `5000` | `cs` `["mcp"]` | Code-health / hotspot MCP (~5k schema tokens/turn) |

`computeCompanionContextTax(companions?: ArchitectureCompanions | null)` rules:
- `enabledMcpCount === 0` or (`enabledMcpCount <= 1 && totalEstTokens <= 12000`) -> `level = "green"`, `warnings = []`.
- `enabledMcpCount === 2` or (`totalEstTokens > 12000 && totalEstTokens <= 24000`) -> `level = "amber"`, warning advising disabling unused MCP servers to protect smart-zone context.
- `enabledMcpCount >= 3` or `totalEstTokens > 24000` -> `level = "red"`, strong warning flagging high per-turn context tax risk.

### 2.4 `ArchitectureGlossarySchema` (`src/schema/methodology.ts`)
```ts
export const ArchitectureGlossarySchema = z
  .object({
    enabled: z.boolean().default(false),
    path: SafeRelativePosixPathSchema.default("docs/GLOSSARY.md"),
    maxBytes: z.number().int().min(512).max(32768).default(4096),
  })
  .passthrough();
export type ArchitectureGlossary = z.infer<typeof ArchitectureGlossarySchema>;
```
Add `companions: ArchitectureCompanionsSchema.optional()` and `glossary: ArchitectureGlossarySchema.optional()` to `ArchitectureProfileSchema`.
In `applyArchitecturePresetToManifest()` (`opts.resetAll !== true`), preserve `current.companions` and `current.glossary` alongside `fitnessFunctions` and `runtimeVerification`.

---

## 3. Contract 1 (`S1-160`) — Boundary Linter Config Codegen

- **Module:** `src/templates/fitness-codegen.ts` (Layer: `templates`).
- **Supported Formats:** `"auto" | "dependency-cruiser" | "import-linter" | "archunit" | "netarchtest"`.
  - `"auto"` resolves via `detectFitnessEcosystem(projectRoot)`:
    - `"node"` -> `"dependency-cruiser"` (default out: `.dependency-cruiser.cjs`)
    - `"python"` -> `"import-linter"` (default out: `.importlinter`)
    - `"java"` -> `"archunit"` (default out: `src/test/java/ArchitectureBoundaryTest.java`)
    - `"dotnet"` -> `"netarchtest"` (default out: `ArchitectureBoundaryTests.cs`)
    - `"rust" | "go" | "generic"` -> throw structured error (`UNSUPPORTED_CODEGEN_STACK`) asking for explicit `--format`.

### 3.1 Deterministic Rule Compilation
1. Sort `arch.layers` deterministically (`isCrossCutting`, `rank ?? 50`, lexicographical `id`), filtering to layers with non-empty `pathPatterns`.
2. For each ordered pair `(fromLayer, toLayer)`:
   - When `fromLayer.id === toLayer.id`: emit a forbidden rule **only** if an explicit `{ from: id, to: id, mode: "forbidden" }` rule exists in `arch.callRules`.
   - When `fromLayer.id !== toLayer.id`: evaluate `mode = resolveCallRuleMode(arch, fromLayer.id, toLayer.id)`.
   - `"forbidden"` -> emit boundary rule (`severity = arch.fitnessFunctions?.mode === "error" ? "error" : "warn"`).
   - `"async"` / `"events"` -> emit deterministic descriptive comment (never a failing `forbidden` rule) preserving the declared `rule.note`.
3. **Target Generators:**
   - **`.dependency-cruiser.cjs`:** Pure CommonJS `module.exports = { forbidden: [...], options: { doNotFollow: { path: "node_modules" } } }`. Glob patterns in `pathPatterns` compile deterministically to anchored regex strings (`globToRegexSource()`). If `fitnessFunctions?.baselineFile` is set, header documents `npx depcruise src --config <out> --ignore-known <baselineFile>`.
   - **`.importlinter`:** INI with `[importlinter]` + `root_packages` (derived from layer `pathPatterns` top-level package segments) + deterministic `[importlinter:contract:agent_studio_<idx>]` `type = forbidden` blocks with `source_modules` & `forbidden_modules`.
   - **`ArchitectureBoundaryTest.java` (`ArchUnit` JUnit 5):** `@AnalyzeClasses` + `@ArchTest` `public static final ArchRule` definitions using `noClasses().that().resideInAnyPackage(...).should().dependOnClassesThat().resideInAnyPackage(...)`.
   - **`ArchitectureBoundaryTests.cs` (`NetArchTest`):** Deterministic `Types.InCurrentDomain().That().ResideInNamespace(...) .ShouldNot().HaveDependencyOnAny(...)` rule stubs.

### 3.2 Managed Marker, Conflict Guard & Containment
- Every generated config starts with a language-appropriate marker + SHA-256 hash over the canonical body:
  - JS/Java/C#: `// GENERATED BY agent-studio methodology generate-fitness — hash:sha256:<hex>`
  - INI (`.importlinter`): `# GENERATED BY agent-studio methodology generate-fitness — hash:sha256:<hex>`
- Output path validation: `SafeRelativePosixPathSchema` -> `assertContainedPath(projectRoot, outRelPath, "fitness config")` -> `!isSymlinkEscapingBase(projectRoot, absOut)`.
- **Conflict Guard:** If `absOut` already exists and differs from generated content:
  - Verify embedded `hash:sha256:<hex>` against actual file body. If marker is missing OR hash mismatches (hand-edited), abort unless `force === true` (`--force` / `confirmOverwrite: true`):
    - CLI throws / exits `1` with `FITNESS_CONFIG_OVERWRITE_REQUIRED`.
    - REST returns HTTP `409` `{ ok: false, errorCode: "FITNESS_CONFIG_OVERWRITE_REQUIRED", path: outRelPath, reason }`.
- `dryRun: true` returns `{ ok: true, format, outPath, content, status: "preview" | "conflict", ruleCount }` without writing disk.
- **Surfaces:**
  - **CLI:** `agent-studio methodology generate-fitness [--format auto|dependency-cruiser|import-linter|archunit|netarchtest] [--out <relpath>] [--dry-run] [--force] [--dir <path>] [--json]`
  - **REST:** `POST /api/team/methodology/generate-fitness` (`{ project?, workspace?, format?, outPath?, dryRun?, confirmOverwrite? }`) with `embed=1` workspace scoping; returns `200` on write/preview or `409` on overwrite conflict.
  - **Web UI:** `Generate Config` action inside `TeamMethodologyPanel` (`Fitness Functions` card), prompting confirmation on `409` and disabled in MCP App mode.

---

## 4. Contract 2 (`S1-161`) — Built-In Zero-Install Layer Import Scanner

- **Module:** `src/templates/layer-scanner.ts` (Layer: `templates`, zero external npm dependencies).

### 4.1 Bounded Discovery & Symlink Containment
- Traversal caps: `maxFiles = 5000`, `maxDepth = 16`, `maxFileBytes = 512 * 1024`. Returns `truncated: true` if any cap is exceeded rather than hanging or OOMing.
- Ignored directories: `node_modules`, `.git`, `dist`, `dist-test`, `out`, `build`, `target`, `coverage`, `.next`, `.turbo`, `.agent-team`, `.agents`, `.claude`, `.github`, `.agent-studio`, and any dot-prefixed directory.
- Symlinks: Inspect entries with `fs.lstatSync()`; skip all symlinks (`skippedSymlinks++`) and validate every file path via `assertContainedPath(projectRoot, relPosix, "layer scanner")` + `!isSymlinkEscapingBase()`.
- Supported source extensions: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`.

### 4.2 Layer Mapping & Static Import Resolution
- Compile `arch.layers[].pathPatterns` into deterministic matchers. When a file matches multiple layers, assign the **most specific** layer (longest non-wildcard literal prefix -> lowest `rank ?? 50` -> lexicographical `id`). Unmatched files (e.g., standalone tests/scripts outside declared layers) are skipped cleanly.
- Strip comments (`/* ... */` and `// ...`, preserving string literals) before extracting static specifiers from:
  - `import ... from "<spec>"` / `import "<spec>"` (including `import type`, tagged with `isTypeOnly: boolean`)
  - `export ... from "<spec>"`
  - `require("<spec>")` and static literal `import("<spec>")`
- Ignore bare package/builtin imports (`node:*`, `zod`, `@scope/pkg`).
- Resolve relative specifiers (`./`, `../`) against `path.posix.dirname(fromFile)` using `NodeNext`-compatible lookup:
  1. Exact match in scanned index.
  2. `.js`/`.jsx`/`.mjs`/`.cjs` -> `.ts`/`.tsx`/`.mts`/`.cts` rewrite.
  3. Probing `.ts`, `.tsx`, `.mts`, `.js`, `.jsx`, `.mjs`, `/index.ts`, `/index.tsx`, `/index.js`, `/index.mjs`.
  - Reject any resolved path escaping `projectRoot`.

### 4.3 Rule Evaluation, Baseline Suppression & Return Shape
- Skip intra-layer imports (`fromLayer === toLayer`) unless `arch.callRules` explicitly declares `{ from: layerId, to: layerId, mode: "forbidden" }`.
- Evaluate `mode = resolveCallRuleMode(arch, fromLayer, toLayer)`:
  - `"allowed"` -> pass.
  - `"async" | "events"` -> exempt from violations; increment `asyncOrEventEdges`.
  - `"forbidden"` -> construct canonical `edgeKey = "${fromFile}->${toFile}"`. Check `baselineFile` (if configured, validated via `assertContainedPath` + `!isSymlinkEscapingBase`, parsed as `{ version?: number, allowedViolations: string[] }`). If present in `allowedViolations`, increment `baselineSuppressed`; otherwise append to `violations[]`.
- **Return Contract (`LayerScanReport`):**
  ```ts
  export interface LayerScanViolation {
    edgeKey: string; // "fromFile->toFile"
    fromFile: string;
    toFile: string;
    fromLayer: string;
    toLayer: string;
    specifier: string;
    line: number;
    isTypeOnly: boolean;
  }

  export interface LayerScanReport {
    ok: boolean; // false only when mode === "error" && violations.length > 0
    mode: FitnessMode;
    scannedFiles: number;
    scannedEdges: number;
    asyncOrEventEdges: number;
    baselineSuppressed: number;
    skippedSymlinks: number;
    truncated: boolean;
    baselineFile?: string;
    violations: LayerScanViolation[];
    status: "pass" | "warn" | "fail";
  }
  ```
- **Surfaces:**
  - `src/templates/fitness.ts`: `evaluateFitnessStatus()` resolves `"builtin-ts"` to `{ installed: true, configPresent: archLayersCount > 0 }`.
  - `src/cli/commands/methodology.ts`: `agent-studio methodology scan-layers [--write-baseline] [--strict] [--dir <path>] [--json]` (`--write-baseline` writes `baselineFile ?? ".agent-studio-layer-baseline.json"` atomically under `assertContainedPath`).
  - `src/cli/commands/doctor.ts`: When `fitnessFunctions.linter === "builtin-ts"` and `mode !== "off"`, runs `scanLayerImports(root, manifest.architecture)` and populates `methodology.fitness.scanSummary`; sets `fitnessBlockingError = true` only when `mode === "error" && scan.violations.length > 0`.
  - `src/server/http-server.ts`: `GET /api/team/methodology` includes `fitness.scanSummary` when `linter === "builtin-ts"` & `mode !== "off"`; `POST /api/team/methodology/scan-layers` triggers an on-demand scan (with optional `writeBaseline: true` blocked in MCP App mode).

---

## 5. Contract 3 (`S1-162`) — Board CPM / Critical Path, Float & Earned Value

- **Module:** `src/board/critical-path.ts` (Layer: `board`, pure analyzer over `Board` importing only `../schema/board.js`).

### 5.1 Graph Scoping, Cycle Detection & CPM / EVM Math
1. **Scope Filtering:** Filter `board.items` to `sprint` (`opts.sprint ?? board.active_sprint`), or all items if no sprint is active. Ignore dependency IDs pointing outside the scoped item set (list in `ignoredDeps[]`).
2. **Effective Points & Remaining Duration:**
   - `plannedDuration(item) = (typeof item.points === "number" && Number.isFinite(item.points) && item.points > 0) ? item.points : 1`
   - `remainingDuration(item) = item.state === "done" ? 0 : plannedDuration(item)` (already-completed items contribute `0` remaining delay to forward/backward schedule passes so remaining critical path reflects actual uncompleted blockers).
3. **Kahn's Topological Sort + Cycle Detection:**
   - Build deterministic DAG edges `depId -> itemId` (lexicographically sorted queue).
   - If `topoOrder.length < scopedItems.length`, run deterministic DFS over remaining nodes to extract concrete `cycles: string[][]` and return `{ ok: false, hasCycle: true, cycles, criticalPath: [], items: [...], evm }`, never hanging or throwing.
4. **Forward & Backward Passes (when acyclic):**
   - **Forward:** `ES[u] = max(0, ...preds.map(p => EF[p]))`, `EF[u] = ES[u] + remainingDuration(u)`.
   - `criticalRemainingPoints = max(0, ...items.map(u => EF[u]))`.
   - **Backward:** `LF[u] = succs.length ? min(...succs.map(s => LS[s])) : criticalRemainingPoints`, `LS[u] = LF[u] - remainingDuration(u)`.
   - `totalFloat = LS[u] - ES[u]`.
   - `isCritical = totalFloat === 0 && item.state !== "done" && criticalRemainingPoints > 0`.
   - `downstreamCount`: count of **direct unfinished dependent items** in scope (`dep.state !== "done"` referencing `item.id`), plus `transitiveDownstreamCount` (all reachable unfinished descendants).
   - `isBottleneck = item.state !== "done" && downstreamCount >= bottleneckThreshold` (default `3`, or `manifest.process?.projectDesign?.bottleneckThreshold`).
   - Reconstruct deterministic `criticalPath: string[]` (lexicographically tied longest `ES -> EF` chain of critical items).
5. **Earned Value (`EVM`):**
   - `plannedPoints`: sum of `plannedDuration` across all scoped items.
   - `earnedPoints`: sum of `plannedDuration` for `state === "done"`.
   - `inProgressPoints`: sum of `plannedDuration` for `state` in `["design", "dev", "test"]`.
   - `remainingPoints`: `plannedPoints - earnedPoints`.
   - `completionRatio` & `spi`: `plannedPoints > 0 ? round4(earnedPoints / plannedPoints) : 1`.
   - `criticalPathLength`: full planned-duration longest path (points) across the sprint DAG; `criticalRemainingPoints`: remaining critical path length (points).

### 5.2 Surfaces (Zero New MCP Servers)
- **Board Engine (`src/board/engine.ts`):** `boardCriticalPath(ctx, opts?: { sprint?: string; includeDone?: boolean; bottleneckThreshold?: number })` reading `board.json` read-only via `readBoard()`.
- **Existing MCP `board` tool (`src/mcp/server.ts`):** Add `"critical_path"` to `board` tool `op` enum (plus optional `includeDone` / `bottleneckThreshold` or reuse `limit` — specifically add optional `includeDone` boolean property on `board` inputSchema; reads `team.yaml` `process.projectDesign.bottleneckThreshold` if present, defaulting to `3`).
- **Existing MCP App (`app_get_board`):** Attach optional `criticalPath` summary when `process.projectDesign?.enabled === true` so MCP App remains read-only and offline-safe.
- **CLI (`src/cli/index.ts`):** `agent-studio board critical-path [--sprint <id>] [--include-done] [--threshold <n>] [--json]`
- **REST (`src/server/http-server.ts`):** `GET /api/board/critical-path?project=...&workspace=...&sprint=...&includeDone=...&threshold=...&embed=1` (scoped identically to `GET /api/board`).
- **Web UI (`web/src/views/AgileBoard.ts` & `web/src/views/TeamMethodologyPanel.ts`):**
  - `TeamMethodologyPanel`: `Project Design (CPM & Earned Value)` toggle + `showCriticalPath` / `earnedValue` / `bottleneckThreshold` controls inside the Process card (disabled in MCP App).
  - `AgileBoardView`: Only shown when `process.projectDesign?.enabled === true` (0 clutter by default!). Renders a collapsible **CPM & Earned Value Strip** (`@container` 4-col -> 2x2 on narrow panes; `Planned`, `Earned`, `Remaining`, `SPI / %`, `Critical Path`, `Bottlenecks`) + cycle alert banner if `hasCycle` + `CP` / `Float: Np` / `Bottleneck` badges on Kanban/List items + filter pill (`Critical Path`) obeying Fold 7 (`<640px`, `640-1020px`, `>=1021px`), `embed=1`, and WCAG AA contrast.

---

## 6. Contract 4 (`S1-163`) — Companion Registry & MCP Context-Tax Guard

- **Module:** `src/compiler/mcp-companions.ts` (Layer: `compiler`).

### 6.1 Deterministic `.mcp.json` / IDE MCP Sync & Removal
- **`resolveManagedMcpCompanions(manifest, includeCopilotTools)`** reads `manifest.architecture?.companions` (Layer 2 ONLY — zero Layer 1 reads!) and `COMPANION_CATALOG` (Layer 0):
  - Returns `{ addMcpServers, addLegacyServers, removeMcpServerCandidates, removeLegacyServerCandidates }`:
    - For each companion where `kind === "mcp"`:
      - If `cfg?.enabled === true`: add `[mcpServerKey]: { type: "stdio", command: cfg.command ?? entry.defaultCommand, args: [...(cfg.args ?? entry.defaultArgs)], ...(includeCopilotTools ? { tools: ["*"] } : {}) }`.
      - If `!cfg?.enabled`: register candidate Agent-Studio-generated shapes (`default` with & without `tools: ["*"]`, plus custom `cfg?.command`/`cfg?.args` if present in `team.yaml`) in `removeMcpServerCandidates[mcpServerKey]`.
- **Clean `.mcp.json` Merge (`src/compiler/merge.ts`):**
  - Extend `JsonMergePatch` with:
    - `removeMcpServersIfMatch?: Record<string, unknown[]>`
    - `removeServersIfMatch?: Record<string, unknown[]>`
  - **CRITICAL:** Do NOT inject `_managedBy` properties into `.mcp.json` server entries (avoids strict IDE JSON schema rejection and guarantees 0 extra bytes when disabled). Instead, `mergeJsonKeyScoped()` deletes `result.mcpServers[key]` ONLY when its `stableStringify()` equals one of the known Agent-Studio-generated candidate shapes in `removeMcpServersIfMatch[key]`. Pre-existing user-authored MCP servers (including custom user `"serena"` setups) are preserved untouched!
  - `coalesceExpectedFiles()` merges `removeMcpServersIfMatch` / `removeServersIfMatch` deterministically across `claude-code` and `copilot-vscode`.
  - When all MCP companions are disabled and absent from `.mcp.json`, `mergeJsonKeyScoped()` modifies **0 bytes** and `checkTeamDrift()` (`sync --check`) passes with 0 drift.
  - When a previously synced MCP companion is toggled OFF in `team.yaml`, `sync --check` immediately flags `.mcp.json` as `out-of-date`, and `agent-studio sync` cleanly strips that managed key back to 0 extra bytes.
  - `analyzeJsonUnmerge()` (`uninstall`) removes `"agent-studio"` plus any catalog companion matching its Agent-Studio-managed shapes while preserving custom user servers.
  - Antigravity (`src/compiler/antigravity.ts`) includes enabled MCP companions in `${pluginDir}/mcp_config.json`, and legacy Copilot (`.vscode/mcp.json`) receives `addLegacyServers` / `removeServersIfMatch`.

### 6.2 Doctor, CLI & UI Surfaces
- **CLI (`src/cli/commands/methodology.ts`):** `agent-studio methodology set --companion <id>=on|off [--companion <id>=on|off] [--sync]` (or `--companion-enable <id>` / `--companion-disable <id>`).
- **Doctor (`src/cli/commands/doctor.ts`):** Evaluates `computeCompanionContextTax(manifest?.architecture?.companions)` plus pure PATH `statSync` binary presence checks (never spawning user command strings!) and optional `.mcp.json` presence check for enabled MCP companions; appends `methodology.companions` (`enabled`, `contextTax`, `availability`) and prints a compact `Companions:` line when any companion is enabled (0 extra Doctor noise when all disabled).
- **REST & Web UI (`TeamMethodologyPanel`):** `GET /api/team/methodology` includes `companions: { catalog: COMPANION_CATALOG, configured, contextTax, availability }`. `Team > Process & Architecture` renders a **Companions & Context Tax** card showing each companion's kind badge (`CLI`/`Skill` `0 tok` vs `MCP` `~Nk tok`), install hint, caveat, toggle switch, and live `green / amber / red` Context Tax meter (`>= 2` heavy MCPs warning banner). Read-only in MCP App mode.

---

## 7. Contract 5 (`S1-164`) — Optional Domain Glossary

- **Schema:** `architecture.glossary?: { enabled: boolean; path: SafeRelativePosixPath /* "docs/GLOSSARY.md" */; maxBytes: number /* 4096 */ }`.
- **Zero-Bytes-When-Disabled:** When `architecture.glossary?.enabled !== true`, `renderMethodologyRulesSection()`, `renderArchitectPrompt()`, `renderCodeReviewerPrompt()`, and `renderTeamSetupPrompt()` emit **0 extra bytes**, and `doctor` ignores `docs/GLOSSARY.md`.
- **When `enabled === true`:**
  - `renderMethodologyRulesSection()` appends only a compact 1-line pointer inside `Verification Hooks` (`Glossary: \`<path>\` (<= <KB>KB, on-demand)`), strictly honoring `METHODOLOGY_PROFILE_MAX_CHARS = 1800`. **Never** embeds glossary file contents!
  - `renderArchitectPrompt()` and `renderCodeReviewerPrompt()` add a 1-line instruction to consult `<path>` on-demand during `design` / code review for canonical domain terms (never loaded on unrelated coding turns).
  - `renderTeamSetupSkillTemplate()` / `renderTeamSetupPrompt()` document optional `--glossary-enabled` scaffolding.
  - **Template Helper (`src/templates/glossary.ts`):**
    - `renderGlossaryTemplate(manifest)`: crisp Markdown starter (`# Domain Glossary — <Title>`, `> Keep <= 4 KB`, Term / Definition / Layer Owner table), `< 600` bytes.
    - `inspectGlossaryStatus(projectRoot, glossaryConfig)`: validates `SafeRelativePosixPathSchema` + `assertContainedPath(root, relPath)` + `!isSymlinkEscapingBase()`, returns `{ enabled, path, maxBytes, exists, bytes, withinCap, symlinkEscaped }`.
- **CLI, Doctor, REST & UI:**
  - CLI `methodology set --glossary-enabled <true|false> [--glossary-path <relpath>] [--glossary-max-bytes <n>] [--scaffold-glossary] [--sync]`.
  - `doctor`: when `glossary.enabled === true`, checks `inspectGlossaryStatus()`, attaches `methodology.glossary`, and emits advisory warning if missing or `bytes > maxBytes` (does not fail `doctor.ok` for docs warnings, keeps hard security failure if path/symlink escapes).
  - REST: `GET /api/team/methodology` includes `glossaryStatus`; `PATCH /api/team/methodology` edits `architecture.glossary`; `POST /api/team/methodology/scaffold-glossary` creates the starter template safely (409 `GLOSSARY_EXISTS` if already present unless `overwrite: false` is respected cleanly, never clobbering existing docs).
  - Web UI (`TeamMethodologyPanel`): toggle + path input + live `bytes / 4096 B` badge + `Scaffold Glossary` button (disabled in MCP App mode).

---

## 8. Wave Implementation Order & Exclusive File Ownership

To eliminate merge conflicts across shared touchpoints (`src/schema/methodology.ts`, `src/cli/commands/methodology.ts`, `src/cli/commands/doctor.ts`, `src/server/http-server.ts`, and `web/`), execute in **4 clean waves**:

| Wave | Scope / Story | Exclusive Write Ownership | Depends On |
| :--- | :--- | :--- | :--- |
| **Wave 1 (Schema Foundation)** | Unified Section 2 schemas + `COMPANION_CATALOG` + `computeCompanionContextTax` + preset defaults | `src/schema/methodology.ts`, `src/schema/methodology-presets.ts`, `tests/unit/idesign-additions-schema.test.ts` | `S1-159` |
| **Wave 2 (5 Parallel Core Modules)** | `S1-160` codegen<br>`S1-161` scanner<br>`S1-162` CPM engine<br>`S1-163` companion compiler<br>`S1-164` glossary helper/prompts | `S1-160`: `src/templates/fitness-codegen.ts`, `tests/unit/fitness-codegen.test.ts`<br>`S1-161`: `src/templates/layer-scanner.ts`, `tests/unit/layer-scanner.test.ts`<br>`S1-162`: `src/board/critical-path.ts`, `tests/unit/board-critical-path.test.ts`<br>`S1-163`: `src/compiler/mcp-companions.ts`, `src/compiler/merge.ts`, `src/compiler/claude-code.ts`, `src/compiler/copilot-vscode.ts`, `src/compiler/antigravity.ts`, `tests/unit/mcp-companions.test.ts`<br>`S1-164`: `src/templates/glossary.ts`, `src/compiler/shared.ts`, `src/templates/prompts.ts`, `src/templates/skills.ts`, `tests/unit/glossary-methodology.test.ts` | Wave 1 |
| **Wave 3 (CLI, Doctor, Board & HTTP Wiring)** | **Track 3A (Board):** `S1-162` engine/MCP/CLI<br>**Track 3B (Fitness/Methodology CLI & Doctor):** `S1-160`+`S1-161`+`S1-163`+`S1-164`<br>**Track 3C (HTTP REST):** All 5 contracts | **3A:** `src/board/engine.ts`, `src/mcp/server.ts`, `src/cli/index.ts` (board cmd)<br>**3B:** `src/templates/fitness.ts`, `src/cli/commands/methodology.ts`, `src/cli/commands/doctor.ts`, `tests/unit/idesign-additions-cli-doctor.test.ts`<br>**3C (after 3A/3B or parallel with interfaces):** `src/server/http-server.ts`, `tests/unit/idesign-additions-http.test.ts` | Wave 2 (Track 3C runs after 3A+3B or imports their frozen signatures) |
| **Wave 4 (Web Studio UI)** | Consolidated Frontend UI across Team & Board tabs | `web/src/types.ts`, `web/src/api.ts`, `web/src/views/TeamMethodologyPanel.ts`, `web/src/views/AgileBoard.ts`, `web/src/styles/team.css`, `web/src/styles/board.css`, `tests/unit/idesign-additions-web-contract.test.ts` | Wave 3C |

> **Orchestrator Scheduling Note:** All 5 core algorithm tracks in **Wave 2** touch **100% disjoint files** and can run concurrently at full speed once Wave 1 lands. Splitting Wave 1 (Schema Foundation) and Wave 4 (Frontend UI) or sequencing Wave 3B/3C prevents parallel engineers from colliding on `http-server.ts`, `doctor.ts`, `methodology.ts`, and `TeamMethodologyPanel.ts`.

---

## 9. QA Verification Checklist

### 9.1 Required Automated Unit & Integration Tests
1. `tests/unit/idesign-additions-schema.test.ts`:
   - `FitnessLinterIdSchema` accepts `"builtin-ts"`; `"auto"` resolution unchanged; existing `team.yaml` parses identically.
   - `ProcessProjectDesignSchema` defaults (`true` on `idesign-project-design`, `false` on `agile-scrum` / `shape-up` / `spec-lite` / `custom`); preset switch preservation.
   - `ArchitectureCompanionsSchema` validation, control-char rejection, `computeCompanionContextTax()` (`green` 0–1 MCP, `amber` >=2 MCP / >12k tok, `red` >=3 MCP / >24k tok).
   - `ArchitectureGlossarySchema` rejects traversal (`../secret`, `/etc/passwd`, `C:\...`), validates `maxBytes` bounds.
2. `tests/unit/fitness-codegen.test.ts` (`S1-160`):
   - Deterministic `.dependency-cruiser.cjs`, `.importlinter`, `ArchUnit`, `NetArchTest` generation from `idesign` preset; wildcard precedence; `async`/`events` non-blocking comments; `warn` vs `error` severity; `dryRun`; `409` / CLI error on hand-edited file without `--force`; path traversal & symlink escape rejection; 0 extra bytes in `AGENTS.md`.
3. `tests/unit/layer-scanner.test.ts` (`S1-161`):
   - Detects forbidden layer imports (including TS `.js -> .ts` and `/index.ts`), exempts `async` and `events`, handles intra-layer self-imports, filters `baselineFile` suppression, honors `warn` vs `error` mode, rejects symlink escapes, enforces file-count/size bounds, and achieves 0 false positives on valid calls.
4. `tests/unit/board-critical-path.test.ts` (`S1-162`):
   - Exact forward/backward `ES/EF/LS/LF/totalFloat`, `isCritical`, `isBottleneck` (`downstreamCount >= 3`), `EVM` (`plannedPoints`, `earnedPoints`, `inProgressPoints`, `remainingPoints`, `completionRatio`/`spi`), omitted `points` defaulting to `1`, `done` items contributing `0` remaining delay, external/cross-sprint dep filtering, deterministic cycle detection (`hasCycle: true`, non-empty `cycles[]`), and `board { op: "critical_path" }` MCP/CLI execution.
5. `tests/unit/mcp-companions.test.ts` (`S1-163`):
   - **0-byte disabled parity** across `.mcp.json`, `mcp_config.json`, `.vscode/mcp.json`, `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`.
   - Clean add/remove `.mcp.json` round-trip (`serena` enabled -> `sync` -> `sync --check` OK -> disabled -> `sync --check` detects drift -> `sync` removes only `serena` while preserving unrelated user `"github"` and custom user-authored servers).
   - Clean `uninstall` unmerge and `doctor` context-tax warnings.
6. `tests/unit/glossary-methodology.test.ts` (`S1-164`):
   - **0-byte disabled parity**; 1-line pointer within 1,800-char ceiling when enabled (never inlining file body); template scaffolding; `doctor` missing/`<= 4 KB` vs `> 4 KB` warning diagnostics; traversal/symlink rejection.
7. `tests/unit/idesign-additions-http.test.ts` & `tests/unit/idesign-additions-web-contract.test.ts`:
   - REST `generate-fitness`, `scan-layers`, `scaffold-glossary`, `GET /api/board/critical-path`, `embed=1` scoping, `403` workspace escape rejection, `409` overwrite guard, and MCP App read-only enforcement.

### 9.2 Mandatory Repository Checkpoints
- **CP0:** `npm run check && npm --prefix extension run check && npm test`
- **CP1:** `npm --prefix web run check && npm --prefix web run build`
- **Sync Drift:** `node dist/cli/index.js sync --check` (0 unintended drift on `agent-studio`)
- **Doctor:** `node dist/cli/index.js doctor --json` (`ok === true`)
