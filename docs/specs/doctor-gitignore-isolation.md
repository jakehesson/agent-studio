# Specification: Doctor Gitignore & Solo-Use Artifact Isolation

- **Board Item:** `S1-123` (Design) -> `S1-124` (Backend / CLI / HTTP), `S1-125` (Web Studio UI)
- **Status:** Proposed Technical Specification
- **Owner:** `architect`

---

## 1. Goal & Non-Goals

### Goal
Provide an opt-in, non-destructive **Solo-Use Artifact Isolation** workflow across both the CLI (`agent-studio doctor --gitignore ...`) and Web Studio (**Doctor** tab) so solo developers working inside team or pre-existing repositories can keep `git status` and `git diff` free of Agent Studio files without breaking shared configs, pre-existing AI files, or team-owned repositories.

### Non-Goals
1. **Never auto-mutate Git index:** Doctor must never run `git rm --cached`, `git add`, or `git commit`. It detects tracked paths read-only and generates a copyable command.
2. **Never break team-committed workflows:** Missing isolation rules must **not** cause `DoctorReport.ok` to become `false` or `agent-studio doctor` (without `--gitignore`) to exit `1`.
3. **Never alter `ensureWorkspaceGitignore()` runtime defaults:** `agent-studio init` continues calling `ensureWorkspaceGitignore()` (`# Agent Studio runtime state`), and `agent-studio uninstall` continues leaving `.gitignore` untouched. Doctor's isolation rules live in an independent delimited managed block.
4. **Never ignore root project docs (`AGENTS.md`, `GEMINI.md`):** Agent Studio never writes or owns those files; they are excluded from isolation candidates.

---

## 2. Module Boundaries & Exclusive File Ownership

Dependency direction follows `architecture-review`: `src/schema/` -> `src/compiler/` -> `src/cli/` & `src/server/`. `src/compiler/` must never import `src/cli/` or `src/server/`.

| Task / Role | Exclusive File Ownership | Responsibility |
| :--- | :--- | :--- |
| **`S1-124` (`backend-engineer`)** | `src/compiler/gitignore.ts` *(new)* | Artifact discovery, smart shared-file classification, `.gitignore`/`.git/info/exclude` target resolution, delimited block parsing/merging/removal, atomic writes + lockfile, read-only `git ls-files` inspection, `git rm --cached` formatting. |
| **`S1-124` (`backend-engineer`)** | `src/compiler/merge.ts` *(minimal export)* | Export shared `MergeAnalysis` and `analyzeMergedWorkspaceFile(relPath, raw)` (reused by both `uninstall.ts` and `gitignore.ts` without circular imports). |
| **`S1-124` (`backend-engineer`)** | `src/compiler/shared.ts` *(minimal export)* | Export shared `isSymlinkEscapingBase(baseDir, absPath)` and `listWorkspaceFilesSafe(root, relDir)` (reused by both `uninstall.ts` and `gitignore.ts`). |
| **`S1-124` (`backend-engineer`)** | `src/compiler/uninstall.ts` *(thin refactor)* | Import `analyzeMergedWorkspaceFile`, `isSymlinkEscapingBase`, `listWorkspaceFilesSafe` from `./merge.js` and `./shared.js` with zero behavior change. |
| **`S1-124` (`backend-engineer`)** | `src/cli/commands/doctor.ts`, `src/cli/index.ts` | Embed `gitignore: DoctorGitignoreReport` into `DoctorReport`, add summary line in `formatDoctorText()`, implement `--gitignore` CLI mode flags & help text. |
| **`S1-124` (`backend-engineer`)** | `src/server/http-server.ts` | Add `POST /api/doctor/gitignore/{preview,apply,remove}` with `checkPromptOrigin`, `OPTIONS` preflight allowlist, 64 KB cap, Zod validation, `isProtectedWorkspaceRoot`, and `planHash` stale detection. |
| **`S1-124` (`backend-engineer`)** | `tests/unit/doctor-gitignore.test.ts` *(new)*, `tests/unit/server.test.ts` | Unit & HTTP endpoint tests for discovery, smart classification, block edits, worktree/non-git exclude, `git ls-files`, CLI, and origin/traversal guards. |
| **`S1-125` (`frontend-engineer`)** | `web/src/types.ts`, `web/src/api.ts` | TypeScript interfaces + `fetchDoctor()` normalization for `gitignore` report + `previewDoctorGitignore()`, `applyDoctorGitignore()`, `removeDoctorGitignore()` API helpers (with `mcpTransport` guard). |
| **`S1-125` (`frontend-engineer`)** | `web/src/views/Doctor.ts` | **Git Ignore & Solo Isolation** card, target switcher, per-item category toggles, live block preview, tracked-files remediation callout, apply/remove actions, and `embed=1` scoping. |
| **`S1-125` (`frontend-engineer`)** | `web/src/styles/views.css` | Card styles, `@container gitignore`, Galaxy Z Fold 7 3-tier responsive layout (`<640px`, `640-1020px`, `>=1021px`), `@media (pointer: coarse)` `44px` hit targets, `@media (forced-colors: active)`. |
| **`S1-125` (`frontend-engineer`)** | `tests/unit/doctor-gitignore-ui.test.ts` *(new)* | Unit tests covering `fetchDoctor` normalization, `DoctorView` isolation rendering, `embed=1` filtering, `mcpTransport` read-only fallback, and `trackedPaths` warning rendering. |

---

## 3. Contracts & Schemas

### 3.1 Core TypeScript Types (`src/compiler/gitignore.ts`)

```ts
export type DoctorGitignoreTarget = "gitignore" | "exclude";

export type DoctorGitignoreCategory =
  | "exclusive"
  | "shared_owned"
  | "shared_mixed"
  | "optional_docs";

export type DoctorGitignoreStatus = "isolated" | "partial" | "not_configured";

export interface DoctorGitignoreEntry {
  /** Normalized workspace-relative ignore pattern (directories end with "/"). */
  pattern: string;
  category: DoctorGitignoreCategory;
  /** True for "exclusive" and "shared_owned"; false for "shared_mixed" and "optional_docs". */
  recommended: boolean;
  /** Default UI/CLI selection state (equals recommended). */
  selectedByDefault: boolean;
  /** Present on disk in workspace right now. */
  exists: boolean;
  /** True if pattern represents a directory (trailing "/"). */
  isDirectory: boolean;
  /** Attribution for standalone UI filtering; "workspace" for canonical/runtime/board/docs. */
  ide?: IdeTarget | "shared" | "workspace";
  /** Human-readable rationale or mixed-content warning. */
  reason: string;
  /** Extra caution note when category === "shared_mixed" or modified/escaping. */
  warning?: string;
  /** Currently included inside the active target's Doctor managed block. */
  inManagedBlock: boolean;
  /** Covered by an ignore rule in .gitignore or .git/info/exclude outside Doctor's block. */
  coveredByExistingRule: boolean;
  /** True when git ls-files reports >= 1 tracked path matching this entry. */
  tracked: boolean;
  /** Workspace-relative tracked file paths matching this pattern (sorted). */
  trackedPaths: string[];
}

export interface DoctorGitignoreGitInfo {
  gitAvailable: boolean;
  isGitRepo: boolean;
  /** Resolved git top-level working tree (may differ from projectRoot in monorepos). */
  gitTopLevel?: string;
  /** Relative POSIX prefix from gitTopLevel to projectRoot when nested ("" if same root). */
  gitSubdirPrefix?: string;
  /** True when .git/info/exclude can be targeted safely. */
  excludeAvailable: boolean;
  /** Human explanation when excludeAvailable === false or gitAvailable === false. */
  excludeDisabledReason?: string;
  /** Resolved absolute path for .git/info/exclude (only exposed locally when repo exists). */
  excludeRelDisplay: string; // e.g. ".git/info/exclude" or "<commonDir>/info/exclude"
}

export interface DoctorGitignoreTargetState {
  target: DoctorGitignoreTarget;
  exists: boolean;
  managedBlockPresent: boolean;
  malformedBlockError?: string;
  managedPatterns: string[];
}

export interface DoctorGitignoreReport {
  projectRoot: string;
  status: DoctorGitignoreStatus;
  activeTarget: DoctorGitignoreTarget | null;
  git: DoctorGitignoreGitInfo;
  targets: {
    gitignore: DoctorGitignoreTargetState;
    exclude: DoctorGitignoreTargetState;
  };
  entries: DoctorGitignoreEntry[];
  /** Union of trackedPaths across currently managed patterns (if isolated) or recommended patterns. */
  trackedPaths: string[];
  /** True if trackedPaths.length > 0. */
  hasTrackedFiles: boolean;
  /** Copyable `git rm --cached ...` command for trackedPaths, or null if none. */
  remediationCommand: string | null;
  warnings: string[];
}

export interface DoctorGitignorePreview {
  ok: true;
  target: DoctorGitignoreTarget;
  targetDisplayPath: string;
  canApply: boolean;
  blockedReason?: string;
  action: "create" | "update" | "unchanged" | "remove" | "blocked";
  planHash: string;
  entries: DoctorGitignoreEntry[];
  selectedPatterns: string[];
  managedBlockPresent: boolean;
  currentBlockPatterns: string[];
  renderedBlock: string;
  trackedPaths: string[];
  remediationCommand: string | null;
  warnings: string[];
}

export interface DoctorGitignoreApplyResult {
  ok: true;
  target: DoctorGitignoreTarget;
  targetDisplayPath: string;
  action: "created" | "updated" | "unchanged";
  changed: boolean;
  appliedPatterns: string[];
  trackedPaths: string[];
  remediationCommand: string | null;
  warnings: string[];
}

export interface DoctorGitignoreRemoveResult {
  ok: true;
  target: DoctorGitignoreTarget;
  targetDisplayPath: string;
  action: "removed" | "deleted_empty" | "unchanged";
  changed: boolean;
  removedPatterns: string[];
  warnings: string[];
}
```

### 3.2 Shared Zod Schemas (`src/compiler/gitignore.ts` / `src/server/http-server.ts`)

```ts
export const DoctorGitignoreTargetSchema = z.enum(["gitignore", "exclude"]);

export const DoctorGitignorePreviewRequestSchema = z.object({
  workspace: z.string().optional(),
  project: z.string().optional(),
  target: DoctorGitignoreTargetSchema.default("gitignore"),
  patterns: z.array(z.string().min(1)).max(500).optional(),
  includeDocs: z.boolean().default(false),
  includeShared: z.boolean().default(false),
});

export const DoctorGitignoreApplyRequestSchema = z.object({
  workspace: z.string().optional(),
  project: z.string().optional(),
  target: DoctorGitignoreTargetSchema.default("gitignore"),
  patterns: z.array(z.string().min(1)).min(1).max(500),
  expectedPlanHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export const DoctorGitignoreRemoveRequestSchema = z.object({
  workspace: z.string().optional(),
  project: z.string().optional(),
  target: DoctorGitignoreTargetSchema.default("gitignore"),
  expectedPlanHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
```

---

## 4. Artifact Discovery & Smart Classification Algorithm

All paths are validated with `assertSafeRelativeKey()` and symlink-checked via `isSymlinkEscapingBase(projectRoot, absPath)`. When a valid `team.yaml` exists, `planCompiledFiles(root, { manifest, modelIndex: deterministicModelIndex })` is used (Layer 0 + Layer 2 only for CI determinism).

### 4.1 Discovery Sources & Categories

1. **`exclusive` (`recommended: true`, `selectedByDefault: true`):**
   - `.agent-team/` (`ide: "workspace"`): included whenever `.agent-team/` exists or `manifest` is loaded. Covers `team.yaml`, `model-index.json`, `agents/*.md`, `skills/*/SKILL.md`, `.upgrade-state.json`, `.install-manifest.json`, `.install-backups/`, and `*.incoming`.
   - `.agent-studio/` (`ide: "workspace"`): always included when workspace is configured or `.agent-studio/` exists (covers `telemetry.jsonl`, locks).
   - Configured board & lock (`ide: "workspace"`): `boardRel = assertSafeRelativeKey(manifest?.workflow.boardPath ?? "pipeline/board.json")`, emit `boardRel` and `${boardRel}.lock` **unless** covered by `.agent-team/` or `.agent-studio/`.
   - Context pool & lock (`ide: "workspace"`): emit `pipeline/context-pool.json` and `pipeline/context-pool.json.lock`.
   - Antigravity plugin dir (`ide: "antigravity"`): `.agents/plugins/${projectId}-team/` when `projectId` is resolved (from `team.yaml`, `.install-manifest.json`, or `projects.json` matching root), OR any `.agents/plugins/*-team/` directory whose `rules/AGENTS.md` contains `GENERATED_MARKER_PREFIX` or `plugin.json` matches Agent Studio metadata. Never ignores unrelated `.agents/plugins/` directories.
   - Copilot hooks config (`ide: "copilot-vscode"`): `.github/hooks/agent-studio.json` whenever `copilot-vscode` is enabled in `manifest.targets` or the file exists on disk.
   - Exact IDE-specific compiled files (`ide: "claude-code" | "copilot-vscode"`):
     - Collect from the union of:
       a) `planCompiledFiles()` outputs with `kind === "generated"` under `.claude/` or `.github/` (excluding `.github/hooks/agent-studio.json` already listed),
       b) `.agent-team/.install-manifest.json` entries under `.claude/{agents,skills}/` or `.github/{agents,skills,prompts}/` where `ownership === "created-by-agent-studio"`,
       c) Bounded `listWorkspaceFilesSafe()` scan of `.claude/agents`, `.claude/skills`, `.github/agents`, `.github/skills`, `.github/prompts` for `.md` files containing `GENERATED_MARKER_PREFIX` (`<!-- GENERATED BY agent-studio sync ...`).
     - Emit **exact file patterns** (e.g., `.claude/agents/architect.md`, `.claude/skills/token-efficiency/SKILL.md`, `.github/agents/architect.agent.md`, `.github/prompts/learn.prompt.md`) — **never** `.claude/agents/` or `.github/agents/` directory wildcards, preserving any custom/team `.md` files in those folders.

2. **Smart Classification of Shared / Merged Files (`shared_owned` vs `shared_mixed`):**
   Candidate set: `CLAUDE.md` (`claude-code`), `.github/copilot-instructions.md` (`copilot-vscode`), `.mcp.json` (`shared`), `.vscode/mcp.json` (`copilot-vscode`), `.claude/settings.json` (`claude-code`).
   - Skip a shared candidate if it does **not** exist on disk AND is **not** in `plannedFiles` (for example, do not list `.vscode/mcp.json` unless it exists on disk or `workflow.copilotHarness === "legacy-local"`).
   - If the file **does not exist on disk** (pending `sync`): classify as `shared_owned` (`recommended: true`, `selectedByDefault: true`, `exists: false`).
   - If the file **exists on disk**:
     1. If escaping symlink -> `shared_mixed` (`recommended: false`, warning: `"Symlink escapes workspace root; inspect manually."`).
     2. Read `installEntry = installManifest?.entries[relPath]` and `wasPreExisting = preExistingSet.has(relPath) || installEntry?.ownership === "preserved-preexisting" || installEntry?.ownership === "forced-over-preexisting"`.
     3. Run `analysis = analyzeMergedWorkspaceFile(relPath, raw)`:
        - **`shared_owned`** (`recommended: true`, `selectedByDefault: true`) **only when** `analysis.action === "delete"` (meaning removing the Agent Studio managed block / `"agent-studio"` MCP server / `agent-studio hook-emit` entries leaves zero user content) **AND** `!wasPreExisting`.
        - Otherwise **`shared_mixed`** (`recommended: false`, `selectedByDefault: false`), with a tailored `warning`:
          - `"unmerge"` -> `"Contains non-Agent-Studio content alongside Agent Studio config; ignoring it would hide shared team configuration."`
          - `"preserve"` -> `"No Agent Studio managed markers detected; appears user-authored."`
          - `"manual-review"` -> `"Malformed markers or JSON detected; review manually before ignoring."`
          - `wasPreExisting` -> `"File existed prior to Agent Studio installation; leaving unchecked to protect pre-existing config."`

3. **`optional_docs` (`recommended: false`, `selectedByDefault: false`):**
   - Configured `manifest.project.mockupsDirs` normalized with trailing `/` (default `docs/mockups/` when absent/empty), plus `docs/sprints/`.
   - Never checked unless explicitly toggled in UI or `--include-docs` is passed in CLI.

### 4.2 Deterministic Ordering & Deduplication
Sort entries in fixed category priority (`exclusive` -> `shared_owned` -> `shared_mixed` -> `optional_docs`), then lexicographically (`a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0`). Deduplicate by `pattern`.

---

## 5. Managed Delimited Block Format, Target Resolution & Atomic Persistence

### 5.1 Delimited Block Syntax
```gitignore
# >>> agent-studio artifacts (managed by doctor) >>>
# Managed by `agent-studio doctor --gitignore` — edit via Doctor UI or re-run CLI.
.agent-team/
.agent-studio/
pipeline/board.json
pipeline/board.json.lock
pipeline/context-pool.json
pipeline/context-pool.json.lock
# <<< agent-studio artifacts <<<
```

Constants exported from `src/compiler/gitignore.ts`:
- `DOCTOR_GITIGNORE_BEGIN = "# >>> agent-studio artifacts (managed by doctor) >>>"`
- `DOCTOR_GITIGNORE_END = "# <<< agent-studio artifacts <<<"`

### 5.2 Pattern Validation (`assertSafeGitignorePattern`)
Before accepting patterns in `apply` (HTTP or programmatic):
- Reject control characters (`[\x00-\x1f\x7f]`), comments (`#...`), negation (`!...`), blank strings, `.`, `/`, `*`, `**`, `..` path segments, drive letters, and leading `\`.
- Allow optional leading `/` ONLY if internal normalization strips/checks relative path cleanly (prefer workspace-relative without leading `/`, e.g. `.agent-team/` or `CLAUDE.md`), and trailing `/` for directories.
- Validate core relative path via `assertSafeRelativeKey(pattern.replace(/\/+$/, ""))`.

### 5.3 Block Parsing, Merging & Removal Rules
1. **EOL Preservation:** Detect `eol = raw.includes("\r\n") ? "\r\n" : "\n"` (default `"\n"`). Normalize to `\n` for parsing; emit with preserved `eol`.
2. **Fail-Closed Marker Validation:** Scan lines (`line.trim()`):
   - Unclosed begin without end, orphan end without begin, end before begin, or >1 begin/end pair -> throw `DoctorGitignoreBlockError("MALFORMED_MANAGED_BLOCK", ...)` (HTTP `400`, CLI exit `1`) **without touching disk**.
3. **Non-Destructive Merge:**
   - **Block exists:** Replace strictly `[beginLine .. endLine]` inclusive with the newly rendered block; preserve all text before and after verbatim (including `# Agent Studio runtime state` added by `init`).
   - **Block absent:** Append `${eol}${eol}` (or single `${eol}` if existing text ends with one `\n`, or `""` if file does not exist / is empty) + rendered block + `${eol}`.
   - **Idempotency:** Compare normalized existing file text vs normalized candidate text; if identical, return `{ action: "unchanged", changed: false }` without writing.
4. **Clean Removal:**
   - Remove `[beginLine .. endLine]` and collapse any redundant separator blank lines immediately created by the removal, preserving surrounding content and trailing EOL.
   - If `target === "gitignore"` and `remaining.trim().length === 0`, unlink `.gitignore` (`action: "deleted_empty"`) so an empty `.gitignore` does not show up untracked in `git status`.
   - If `target === "exclude"`, **never unlink** `.git/info/exclude` (write empty or preserved header lines).
5. **External Coverage Detection (`coveredByExistingRule`):**
   - Scan non-comment lines outside the Doctor managed block in both `.gitignore` and `.git/info/exclude` (when available). Mark `coveredByExistingRule = true` if an external line matches `entry.pattern`, `entry.pattern.replace(/\/$/, "")`, or a parent directory prefix (e.g. `.agent-studio/` covers `.agent-studio/telemetry.jsonl`, or `pipeline/board.json` from `ensureWorkspaceGitignore`).

### 5.4 Git Repository & `.git/info/exclude` Resolution
Implemented in `inspectGitRepositorySync(projectRoot)`:
1. Try `execFileSync("git", ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], { cwd: root, encoding: "utf8", timeout: 3000, windowsHide: true })`.
   - Line 1: `gitTopLevel`
   - Line 2: `gitDir` (resolve against `root`)
   - Line 3: `commonGitDir` (resolve against `root`)
   - `excludePath = path.join(commonGitDir, "info", "exclude")`.
   - If `gitTopLevel` differs from `root`: compute `rel = path.relative(resolveRealSafe(gitTopLevel), resolveRealSafe(root)).replace(/\\/g, "/")`. If `rel` is non-empty and does not start with `..`, `gitSubdirPrefix = rel`.
2. **Pure-FS Fallback** (only when `git` binary throws `ENOENT` or is unavailable):
   - Walk up parent directories from `root` looking for `.git`:
     - Directory `.git` -> `gitDir = commonGitDir = path.join(dir, ".git")`.
     - File `.git` (worktree/submodule) -> parse `^gitdir:\s*(.+)$`, resolve `gitDir`, check `<gitDir>/commondir` to resolve `commonGitDir`.
3. **Nested Subdir Prefixing for `.git/info/exclude`:**
   - Because Git evaluates `.git/info/exclude` relative to `gitTopLevel`, when `gitSubdirPrefix` is non-empty, patterns stored inside `<commonGitDir>/info/exclude`'s managed block are prefixed as `/${gitSubdirPrefix}/${pattern}` (and stripped back to workspace-relative when reading `managedPatterns`!).
4. **Safety:**
   - Refuse writing `.gitignore` if `assertContainedPath(root, ".gitignore", ".gitignore")` fails or `lstatSync` is a symlink.
   - Refuse writing `excludePath` if `path.basename(excludePath) !== "exclude"` or `path.basename(path.dirname(excludePath)) !== "info"`, or if `excludePath` is a symlink.
   - Ensure `path.dirname(excludePath)` exists (`fs.mkdirSync(..., { recursive: true })`) before writing.

### 5.5 Concurrency Lock & Atomic Write
- Acquire a lockfile in `os.tmpdir()` (`agent-studio-gi-${sha256Hex(resolveRealSafe(targetPath)).slice(0, 16)}.lock`) using exclusive `wx` open, bounded retry (same pattern as `src/models/store.ts`), stale-lock recovery (`> 10_000ms`), and `finally` unlink — never leaving `.lock` files inside the repository root or `.git/info/`.
- Write atomically via same-directory temp file (`${targetPath}.${process.pid}.${rand}.tmp`) + `fs.renameSync` with Windows `EPERM`/`EACCES`/`EBUSY` retry.

---

## 6. Already-Tracked Git File Detection & Remediation

1. **Read-Only Query:**
   - Skip if `!git.gitAvailable || !git.isGitRepo`.
   - Collect candidate pathspecs (each discovered `entry.pattern` with trailing `/` stripped).
   - Batch in chunks of `<= 80` paths and execute:
     `execFileSync("git", ["ls-files", "-z", "--", ...chunk], { cwd: projectRoot, encoding: "buffer", timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })`.
   - Split buffer on `\0`, decode UTF-8, normalize `/` separators, deduplicate, and sort lexicographically.
   - Map tracked files back to each `DoctorGitignoreEntry` (`p === bare || (entry.isDirectory && p.startsWith(bare + "/"))`).
2. **Safe `git rm --cached` Command Generator (`buildGitRmCachedCommand`):**
   - Filter to **selected** entries where `entry.tracked === true`. If none, return `null`.
   - Target arguments: `entry.pattern.replace(/\/+$/, "")` (keeps directory paths concise instead of listing dozens of child files).
   - Flag `-r`: include `-r` if **any** tracked selected entry has `isDirectory === true`.
   - Always include `--` before paths:
     `git rm --cached${needsRecursive ? " -r" : ""} -- ${targets.map(quoteGitArg).join(" ")}`
   - `quoteGitArg(arg)`: unquoted when `/^[A-Za-z0-9_./:-]+$/`, otherwise double-quoted escaping `\`, `"`, `$`, and `` ` `` (safe across bash, zsh, PowerShell, and cmd).

---

## 7. CLI Flag Grammar & Output Contract

### Updated `agent-studio doctor` Signature
`agent-studio doctor [--project <id|dir>] [--json] [--quiet] [--gitignore [--target gitignore|exclude] [--dry-run] [--remove] [--include-docs] [--include-shared]]`

| Flag | Default | Behavior |
| :--- | :--- | :--- |
| `--gitignore` | `false` | Runs solo-isolation plan/apply/remove mode instead of general Doctor report. |
| `--target <gitignore\|exclude>` | `"gitignore"` | Target file (`.gitignore` or `.git/info/exclude`). Requires `--gitignore`. |
| `--dry-run` | `false` | Previews candidate entries, rendered block, action, `trackedPaths`, and `git rm --cached` without writing disk. |
| `--remove` | `false` | Removes Doctor's managed block from `--target`. Cannot be combined with `--include-docs`/`--include-shared` (or ignores them safely; warn or disallow? Disallow confusing flag combo or ignore cleanly — let's specify: `--remove` ignores `--include-docs`/`--include-shared` and removes the block, or previews removal with `--dry-run`). |
| `--include-docs` | `false` | Selects `optional_docs` entries (`docs/mockups/`, `docs/sprints/`) in addition to recommended entries. |
| `--include-shared` | `false` | Selects `shared_mixed` entries in addition to `exclusive` + `shared_owned`. Prints caution warning. |
| `--json` | `false` | Outputs structured JSON (`DoctorReport` in standard mode; `DoctorGitignorePreview` on `--dry-run`, `DoctorGitignoreApplyResult` on apply, `DoctorGitignoreRemoveResult` on `--remove`). |
| `--quiet` | `false` | Suppresses stdout while keeping exit code semantics. |

### CLI Validation & Exit Codes
- Passing `--target`, `--remove`, `--include-docs`, or `--include-shared` **without** `--gitignore`: exit `1` with clear error on stderr (`"Flags --target/--remove/--include-docs/--include-shared require --gitignore."`).
- Standard `agent-studio doctor` (without `--gitignore`):
  - Populates `report.gitignore`, prints one summary line (`Git Isolation: ...`), and **does not** alter `report.ok` or exit code based on gitignore status.
- `--gitignore` mode:
  - Exit `0` on successful dry-run, apply, unchanged no-op, or remove (even if unrelated IDE health checks have warnings, and even if `trackedPaths.length > 0` — tracked files emit a prominent advisory warning + copyable `git rm --cached` command, not an error exit).
  - Exit `1` on invalid `--target`, protected root (`/` or `$HOME`), `--target exclude` in a non-Git workspace, malformed existing managed block, or I/O error.

---

## 8. HTTP API & MCP App Contracts

### 8.1 Existing Read-Only Endpoints (Automatic Enrichment)
- `GET /api/doctor?workspace=...&project=...`: continues calling `options.doctorProvider(resolvedRoot)` (`buildDoctorReport`), returning `{ ok, nodeVersion, adapters, workspaceStatus, doctor }` where `doctor.gitignore` holds `DoctorGitignoreReport`.
- `app_get_doctor` (`src/mcp/server.ts`): continues calling `buildDoctorReport(resolvedRoot)`, returning `doctor.gitignore` in `structuredContent`. No new mutating MCP tools are added.

### 8.2 New Mutating Endpoints (`src/server/http-server.ts`)
Routes:
- `POST /api/doctor/gitignore/preview`
- `POST /api/doctor/gitignore/apply`
- `POST /api/doctor/gitignore/remove`

**Required Security Middleware on all 3 routes (plus `OPTIONS` preflight):**
1. Add `pathname.startsWith("/api/doctor/gitignore")` to the `OPTIONS` `checkPromptOrigin` CORS branch (`src/server/http-server.ts` ~line 2049).
2. Enforce `checkPromptOrigin(req, boundHost)` -> `403 { ok: false, error: "Forbidden origin" }` on failure; reply with `sendPromptJson(..., originCheck.origin)`.
3. Enforce `readJsonBody(req, MAX_PROMPT_ANSWER_BYTES)` (64 KB cap -> `413` on `PAYLOAD_TOO_LARGE`, `400` on invalid JSON).
4. Validate request payload via Zod (`400` on validation errors).
5. Resolve workspace via `resolveWorkspaceTargetRoot({ workspace, project, extraWorkspaces: options.extraWorkspaces })` and enforce `if (isProtectedWorkspaceRoot(projectRoot))` -> `400`.
6. Enforce `planHash` optimistic concurrency when `expectedPlanHash` is supplied -> `409 { ok: false, errorCode: "PLAN_STALE", preview }` if workspace files or block changed between preview and apply/remove.

**Responses:**
- `preview`: always returns `200 { ok: true, preview }` (even when `target === "exclude"` and `!isGitRepo`, setting `preview.canApply = false`, `preview.action = "blocked"`, `preview.blockedReason = "..."`).
- `apply`: returns `200 { ok: true, result, report }` (where `report` is refreshed `DoctorGitignoreReport`), or `400` (`NOT_A_GIT_REPO`, `MALFORMED_MANAGED_BLOCK`, `INVALID_PATTERN`), `409` (`PLAN_STALE`).
- `remove`: returns `200 { ok: true, result, report }`, or `400` / `409`.

---

## 9. Web Studio Doctor UI & Responsive Design (`S1-125`)

### 9.1 Component Placement & State Machine (`web/src/views/Doctor.ts`)
- Render `renderGitignoreCard(doc?.gitignore, lockedIde)` inside `.doctor-view` for `configured` and `board_only` workspaces (between `.doctor-bottom-grid` and `.reeval-card`).
- View state per `DoctorView` instance (reset/synced when `projectId` or `workspace` changes, preserved across minor re-renders):
  - `giTarget: DoctorGitignoreTarget` (defaults to `report.activeTarget ?? "gitignore"`)
  - `giSelected: Set<string>` (initialized from active `managedPatterns` if block present on `giTarget`, otherwise from `entry.selectedByDefault`)
  - `giPreview: DoctorGitignorePreview | null`
  - `giBusy: "idle" | "previewing" | "applying" | "removing"`
  - `giNotice: { kind: "ok" | "warn" | "error"; message: string } | null`
- **MCP App Mode (`mcpTransport === true`):**
  - Uses `doc.gitignore` from `app_get_doctor` in read-only mode: renders discovered entries, classification badges, `trackedPaths[]`, copyable `git rm --cached` command, and copyable CLI command (`npx agent-studio doctor --gitignore ...`). Mutating `Apply` / `Remove` buttons are disabled with inline note explaining Web Studio / CLI execution.

### 9.2 `embed=1` IDE Extension Scoping Invariant
When `embedScope.embedMode` is active (`lockedIde !== null`):
1. **Strict Workspace Scope:** All `fetchDoctor` and `/api/doctor/gitignore/*` requests pass `effectiveWorkspace` (`this.currentWorkspace || this.embedScope.lockedWorkspace`).
2. **No Cross-IDE UI Chrome:** Hide other-IDE pills (`CC`, `COPILOT`, `AGY`) on gitignore entries when `lockedIde !== null`.
3. **Complete Workspace Isolation without Cross-IDE Leakage:**
   - Any entry where `entry.exists === false` AND `entry.ide` is a different IDE (`entry.ide !== lockedIde && entry.ide !== "shared" && entry.ide !== "workspace"`) is hidden in `embed=1` mode.
   - Entries that **actually exist on disk** (including another IDE's generated files sitting in the repo) remain toggleable by file path with a neutral `Workspace Artifact` label (no other-IDE branding) so solo isolation still clears `git status` completely.

### 9.3 Galaxy Z Fold 7 Three-Tier Responsive & Accessibility Standards (`web/src/styles/views.css`)
- Card container: `.gitignore-card { container-type: inline-size; container-name: gitignore; }`
- **Tier 3 — Desktop (`>= 1021px`) & wide container (`>= 700px`):**
  - Header aligns title + isolation status badge on left, `.gitignore` / `.git/info/exclude` segmented control on right.
  - Summary KPI strip uses `grid-template-columns: repeat(4, minmax(0, 1fr))`.
- **Tier 2 — Open / Unfolded (`640px – 1020px`, ~700–840px):**
  - `@container gitignore (inline-size < 700px)` uses a `2 x 2` KPI grid (`repeat(2, minmax(0, 1fr))`) and wraps header actions cleanly without horizontal overflow.
- **Tier 1 — Closed / Cover Screen (`< 640px`, ~360–412px):**
  - Segmented target control stacks or fills `100%` width cleanly.
  - `@container gitignore (inline-size < 400px)` drops KPI strip to 2 cols or 1 col cleanly (`min-width: 0; overflow-wrap: anywhere` on patterns).
  - Preview `<pre>` and `git rm --cached` command boxes sit inside `role="region" tabindex="0"` containers with `overflow-x: auto; max-width: 100%` so long paths never push page width past `100vw`.
  - Footer `Apply` / `Remove Managed Block` buttons stack full-width below `640px`.
- **Touch, Motion & Contrast:**
  - Place `@media (pointer: coarse)` rules **after** `@media (max-width: 639px)` rules so `min-height: 44px` on checkbox rows, target buttons, preset buttons, copy buttons, and apply/remove buttons is never overridden.
  - `@media (forced-colors: active)`: add `border: 1px solid CanvasText` to `.gitignore-card`, `.gi-entry-row`, `.gi-tracked-banner`, `.gi-preview-box`, and `outline: 2px solid Highlight` on `[aria-checked="true"]` target buttons.
  - Use `role="status"` live region for apply/remove/copy announcements and native `<details>` for `optional_docs` / block preview.

---

## 10. Edge Cases & Failure Modes

| Scenario | Required Behavior |
| :--- | :--- |
| **Non-Git workspace** (`!isGitRepo`) | `.gitignore` discovery/preview/apply/remove still works; `git.excludeAvailable = false`; `--target exclude` or `POST apply/remove` fails with `400 NOT_A_GIT_REPO`; UI disables `.git/info/exclude` option with reason. |
| **Git worktree or submodule** (`.git` file with `gitdir:`) | Resolve `commonGitDir` via `git rev-parse --git-common-dir` (or FS `gitdir` + `commondir` fallback) so `.git/info/exclude` edits the true shared info/exclude file. |
| **Nested sub-project inside monorepo** | `.gitignore` uses `projectRoot`-relative patterns; `.git/info/exclude` prefixes patterns with `/${gitSubdirPrefix}/` and strips prefix when reading back. |
| **CRLF `.gitignore` on Windows** | Detect existing `\r\n` vs `\n` and preserve original EOL; idempotency check compares normalized content. |
| **Malformed/unclosed Doctor markers** | Fail closed (`MALFORMED_MANAGED_BLOCK`); never overwrite or strip surrounding user lines. |
| **Pre-existing `# Agent Studio runtime state` lines** | Preserved untouched outside Doctor's block; matching entries annotated with `coveredByExistingRule: true`. |
| **Shared `.mcp.json` / `CLAUDE.md` edited by user later** | Live `analyzeMergedWorkspaceFile` downgrades status from `shared_owned` to `shared_mixed` (`recommended: false`, warning) on next Doctor run. |
| **User custom files in `.claude/agents/` or `.github/agents/`** | Never ignored — only exact Agent Studio compiled/manifest/marker-verified files are listed. |
| **Symlink escaping `projectRoot` or symlinked `.git/info/exclude`** | Blocked via `assertContainedPath` / `lstatSync` symlink check; never written through. |
| **`git` CLI unavailable (`ENOENT`)** | Graceful degradation: `gitAvailable = false`, `trackedPaths = []`, `remediationCommand = null`, advisory warning emitted. |
| **Spaces/special chars in tracked paths** | Queried with `git ls-files -z`, quoted via `quoteGitArg`, `-r` added for directory entries, `--` placed before paths. |
| **Stale UI preview before Apply/Remove** | Server verifies `expectedPlanHash` and returns `409 PLAN_STALE` with refreshed `preview` so UI refreshes without clobbering changes. |

---

## 11. Verification & Test Plan

### Backend Unit & HTTP Tests (`S1-124`)
- `tests/unit/doctor-gitignore.test.ts`:
  1. **Artifact Discovery & Smart Classification:** exclusive vs `shared_owned` (Agent Studio-only `.mcp.json`, `CLAUDE.md`, `.claude/settings.json`) vs `shared_mixed` (multi-server `.mcp.json`, user-edited `CLAUDE.md`, custom permissions in `.claude/settings.json`) vs `optional_docs` (`docs/mockups/`, `docs/sprints/`); verify non-Studio `.claude/agents/custom.md` and `AGENTS.md`/`GEMINI.md` are **never** included.
  2. **Managed Block Idempotency & Preservation:** CRLF & LF preservation, coexisting `# Agent Studio runtime state` + custom user lines, double-apply `unchanged`, clean `--remove` preserving user rules, unlinking empty `.gitignore` vs keeping `.git/info/exclude`, fail-closed on unclosed markers.
  3. **Git Worktree, Monorepo Subdir & Non-Git Repo:** `.git/info/exclude` creation inside real Git repo + worktree (`.git` file + `commondir`), nested subdir prefixing, graceful error when not a Git repo.
  4. **Tracked File Detection (`git ls-files -z`):** staged/committed `.agent-team/team.yaml` + filename with spaces + `pipeline/board.json` -> accurate `trackedPaths[]` + properly quoted `git rm --cached -r -- ...` command (without mutating Git index!).
  5. **CLI Flags:** `doctor --gitignore --dry-run --json`, `--target exclude`, `--include-docs`, `--include-shared`, `--remove`, invalid flag combo rejection, verify plain `doctor` stays `ok: true` when not isolated.
- `tests/unit/server.test.ts`:
  - `POST /api/doctor/gitignore/{preview,apply,remove}` happy paths, `403` `Forbidden origin` check + `OPTIONS` preflight, `400` protected root (`$HOME`) & unsafe pattern (`../`, `*`, `!foo`), `409 PLAN_STALE`, `413` payload cap, `GET /api/doctor` includes `doctor.gitignore`.

### Frontend Unit Tests (`S1-125`)
- `tests/unit/doctor-gitignore-ui.test.ts`:
  - `fetchDoctor` normalizes `doctor.gitignore` into `DoctorApiResponse.gitignore`.
  - `DoctorView` renders **Git Ignore & Solo Isolation** card for configured/board-only workspaces, defaults `exclusive` + `shared_owned` checked and `shared_mixed` + `optional_docs` unchecked, displays `trackedPaths` + copyable `git rm --cached`, disables `.git/info/exclude` when `!excludeAvailable`, disables mutating buttons in `mcpTransport`, and suppresses other-IDE badges/non-existent other-IDE entries under `embed=1`.

### Required Checkpoints
- **CP0:** `npm run check && npm --prefix extension run check && npm test`
- **CP1:** `npm --prefix web run check && npm --prefix web run build`
- **Compiler Parity:** `node dist/cli/index.js sync --check` (after build if compiled CLI outputs changed)
