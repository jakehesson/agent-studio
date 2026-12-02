# Spec: Unconfigured-Workspace Guard & Safe Uninstall Pathway (`S1-100`, `S1-101`)

## 1. Goal & Non-Goals

### Goal
- **`S1-100` (Friendly Unconfigured-Workspace Error & Onboarding State):** Detect unconfigured workspaces (missing `.agent-team/team.yaml` or unregistered/uninitialized directory) uniformly across CLI, MCP server, HTTP API, Web Studio (standalone + `embed=1`), MCP App, and VS Code/Antigravity extension—replacing raw `ENOENT` / `board.json missing` / `404` failures and silent `defaultProject` leaks with friendly, actionable onboarding guidance (`agent-studio init` or one-click setup).
- **`S1-101` (Safe Uninstall Pathway with Pre-Existing AI Artifact Preservation & Pre-Execution Review):** Track Agent Studio-created, merged, and pre-existing AI artifacts at `init`/`sync`/global-install time (with conservative deterministic fallback for pre-manifest installs), compute an itemized `UninstallPlan`, present the exact changes for human review and explicit confirmation before execution, cleanly unmerge shared configs, preserve all pre-existing AI artifacts untouched, and unregister the workspace from `~/.agent-studio/projects.json`.

### Non-Goals
- Do **not** alter `antigravity`, `claude-code`, or `copilot-vscode` runtime enforcement invariants (`orchestratorReadOnly`, `PreToolUse` deny semantics, `embed=1` host-IDE/workspace scoping, or CI determinism of `sync --check`).
- Do **not** blindly delete shared directories (`.agents/`, `.claude/`, `.github/`, `.vscode/`) or non-Agent-Studio files such as root `AGENTS.md`, `docs/mockups/`, `docs/retrospectives/`, or user-authored prompts/skills/MCP servers/hooks.
- Do **not** execute destructive file deletions from any non-interactive CLI call without `--yes`, or from HTTP without origin validation and two-phase `planHash` confirmation.

---

## 2. Codebase Survey Summary

### 2.1 Current Unconfigured-Workspace Gaps
| Surface | File(s) | Current Behavior in Unconfigured Workspace |
| :--- | :--- | :--- |
| **Registry / Core** | `src/board/registry.ts` | When `projectRef` is omitted (`board`, `testrun`, `GET /api/board`), `resolveProject()` fails `findProjectRootFromDir()` and **silently falls back to `reg.defaultProject`**, operating on an unrelated repository's board. If no default exists, throws `"Could not resolve project... Register a project with 'agent-studio projects register'"`. If `projectRef` is an unconfigured directory, hydrates a missing `pipeline/board.json` path and later fails with `"board.json missing: <path>"`. |
| **CLI** | `src/cli/index.ts`, `sync.ts`, `upgrade.ts`, `doctor.ts`, `models.ts` | `sync` and `upgrade` throw `"Missing canonical team manifest..."` (no `--json` error envelope). `board` / `testrun` silently hit `defaultProject` or throw `board.json missing`. `models set-role` throws raw `ENOENT`; `models set-tier --scope workspace` creates a stray `.agent-team/model-index.json` without `team.yaml`. `doctor` prints `INVALID` without a clear top-level setup banner. |
| **MCP Server** | `src/mcp/server.ts` | `board`, `testrun`, `app_get_board` return `{ isError: true }` with `"board.json missing: ..."`. Without `--project`, `board`/`testrun` can fall back to `defaultProject`. `app_get_team` returns `hasManifest: false` + global definitions. |
| **HTTP & Web Studio** | `src/server/http-server.ts`, `web/src/views/*.ts` | `GET /api/board` returns HTTP 404 (`"board.json missing: ..."`); `AgileBoardView` shows an error screen. `TeamView` shows `DISCOVERED ONLY` + 0 roster (while `PATCH /api/team/routing` returns 404). `DoctorView` shows `PENDING` and broken checks. `LiveStudioView` shows empty topology with no onboarding cue. No `/api/workspace/status` or `/api/workspace/init` endpoint exists. |
| **Extension** | `extension/src/extension.ts`, `serverManager.ts`, `statusBar.ts`, `webviewProvider.ts` | When `detectWorkspaceProjectId()` returns `undefined`, `StatusBarManager` and `StudioSidebarProvider` call `/api/board` with **no `?project=` and no `?workspace=`**, leaking `defaultProject`'s board into the sidebar & status bar. `syncWorkspace` / `runDoctor` run CLI and display generic failure toasts. |

### 2.2 Complete Artifact Inventory Created / Modified by Agent Studio
1. **Workspace Scope (`<projectRoot>`):**
   - **Canonical (`.agent-team/`):** `team.yaml`, `model-index.json`, `.upgrade-state.json`, `.install-manifest.json` (new), `.install-backups/*` (new, `--force` overwrites only), `agents/*.md`, `skills/*/SKILL.md`, `**/*.incoming`, `*.lock`.
   - **Antigravity (`.agents/plugins/<projectId>-team/`):** `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `agents/<role>.md`, `skills/<skill>/SKILL.md` *(all `generated` with SHA-256 marker on Markdown)*.
   - **Claude Code:** `.claude/agents/<role>.md` (`generated`), `.claude/skills/<skill>/SKILL.md` (`generated`), `CLAUDE.md` (`managed-markdown` block `<!-- agent-studio:begin/end -->`), `.mcp.json` (`json-merge` `mcpServers["agent-studio"]`), `.claude/settings.json` (`json-merge` `hooks.<CLAUDE_HOOK_EVENTS>` with `"agent-studio hook-emit"`).
   - **GitHub Copilot / VS Code:** `.github/agents/<role>.agent.md` (`generated`), `.github/skills/<skill>/SKILL.md` (`generated`), `.github/copilot-instructions.md` (`managed-markdown`), `.mcp.json` (`copilot` harness `json-merge` `mcpServers["agent-studio"]`) or `.vscode/mcp.json` (`legacy-local` `json-merge` `servers["agent-studio"]`), `.github/hooks/agent-studio.json` (`json-merge` `{ version: 1, hooks }` / legacy `managedBy`), legacy `.github/prompts/{learn,retro}.prompt.md` (`generated`).
   - **Board & Runtime:** `<boardPath>` (default `pipeline/board.json`, created only if absent at `init`) + `pipeline/board.json.lock`, `.agent-studio/telemetry.jsonl` (created by offline `hook-emit` / MCP telemetry).
   - **Never created by `init`/`sync` (always preserve unless explicitly user-selected):** root `AGENTS.md`, `docs/mockups/**`, `docs/retrospectives/*.md`, `docs/sprints/*.md`, non-Agent-Studio files in `.agents/`, `.claude/`, `.github/`, `.vscode/`.
2. **Global / User-Home Scope (`$HOME`, `$AGENT_STUDIO_HOME`, `$COPILOT_HOME`, `$VSCODE_USER_DIR`):**
   - `~/.agent-studio/projects.json` (workspace registration entry + `defaultProject`), `~/.agent-studio/model-index.json`, `~/.agent-studio/telemetry.jsonl`, `~/.agent-studio/bin/{studio-cli.mjs,agent-studio,agent-studio.cmd}` (extension CLI shims), `~/.agent-studio/.global-install-manifest.json` (new).
   - `~/.gemini/config/plugins/agent-studio/**` (`global-install.ts` + `antigravity-plugin/scripts/build-plugin.mjs --install`).
   - `~/.claude/agents/team-setup.md` and `~/.claude/skills/{team-setup,learn,grill-me,session-retrospective}/SKILL.md`.
   - `$COPILOT_HOME/{agents/team-setup.agent.md,instructions/team-setup.instructions.md,skills/*/SKILL.md}` and legacy `$VSCODE_USER_DIR/prompts/{team-setup.agent.md,team-setup.instructions.md,learn.prompt.md,retro.prompt.md}`.

---

## 3. Contracts & Schemas

### 3.1 Unified Workspace Status Detection (`src/board/workspace-status.ts`)
Create a shared, side-effect-free inspection module (`inspectWorkspaceSetup(targetDir, options?)`) imported by CLI, MCP, HTTP server, and Extension-facing APIs:

```ts
export type WorkspaceSetupState =
  | "configured"        // .agent-team/team.yaml exists and parses cleanly
  | "board_only"        // pipeline/board.json exists, .agent-team/team.yaml missing
  | "manifest_invalid"  // .agent-team/team.yaml exists, YAML/Zod parse error
  | "unconfigured";     // neither .agent-team/team.yaml nor pipeline/board.json found

export interface WorkspaceSetupStatus {
  state: WorkspaceSetupState;
  configured: boolean;           // true only when state === "configured"
  boardAvailable: boolean;       // true when configured || board_only (and board file exists)
  workspaceRoot: string;         // normalized resolved directory requested
  matchedRoot: string | null;    // matched project root (exact or bounded ancestor)
  hasAgentTeamDir: boolean;
  hasTeamYaml: boolean;
  teamYamlValid: boolean;
  teamYamlError?: string;
  hasBoardFile: boolean;
  boardPath: string;             // resolved absolute board path
  isRegistered: boolean;
  registeredProjectId?: string;
  projectId: string | null;
  projectTitle: string | null;
  targets: IdeTarget[];
  recommendedIdes: IdeTarget[];  // installed IDEs detected, fallback all 3
  initCommand: string;           // e.g. `npx agent-studio init`
  nextSteps: string[];
  friendlyMessage: string;
}
```

#### Bounded Ancestor Walk & `resolveProject()` Update (`src/board/registry.ts`)
- **Bounded ancestor check:** `findProjectRootFromDir(startDir)` must stop before ascending into `os.homedir()` (unless `startDir` itself is `os.homedir()`), preventing an unrelated `$HOME/.agent-team/` from masking an unconfigured repo.
- **`WorkspaceNotConfiguredError`:** Add typed error class in `src/board/registry.ts`:
  ```ts
  export type WorkspaceGuardCode =
    | "WORKSPACE_NOT_CONFIGURED"
    | "MANIFEST_INVALID"
    | "BOARD_MISSING"
    | "UNKNOWN_PROJECT";

  export class WorkspaceNotConfiguredError extends Error {
    readonly code: WorkspaceGuardCode;
    readonly status: WorkspaceSetupStatus;
  }
  ```
- **`resolveProject(projectRef?, cwd?, options?: { allowDefaultFallback?: boolean })`:**
  - When `projectRef` is omitted (`undefined`):
    1. Walk ancestors via `findProjectRootFromDir(startDir)` (bounded). If found, resolve project as today.
    2. Only fall back to `reg.defaultProject` when `options?.allowDefaultFallback === true` (used exclusively by standalone multi-project Web Studio / MCP `app_get_state` when no `workspace` is requested, preserving `BUG-34` behavior).
    3. Otherwise throw `WorkspaceNotConfiguredError` (`code: "WORKSPACE_NOT_CONFIGURED"`, friendly message: `Workspace "<startDir>" is not yet set up for Agent Studio. Run "npx agent-studio init" inside this workspace to create .agent-team/ and pipeline/board.json.`).
  - When `projectRef` is a directory path (e.g., extension `--project <workspaceRoot>` or `--workspace <dir>`):
    - If neither `.agent-team/team.yaml` nor `pipeline/board.json` exists inside it, throw `WorkspaceNotConfiguredError("WORKSPACE_NOT_CONFIGURED")` rather than letting `readBoard()` throw raw `board.json missing`.
    - If `.agent-team/team.yaml` exists and `board.json` is missing (`state === "configured"` but `!hasBoardFile`), throw `WorkspaceNotConfiguredError("BOARD_MISSING")` recommending `agent-studio init` (which preserves `.agent-team/` and initializes `board.json`) or `board` repair.

---

### 3.2 `S1-100`: Friendly Error & Onboarding Contracts Across Surfaces

#### A. CLI (`src/cli/`)
- Add shared helper `formatWorkspaceGuardError(err, opts: { command: string; json?: boolean; ide?: IdeTarget })`:
  - Catches `WorkspaceNotConfiguredError` in `board`, `testrun`, `sync`, `upgrade`, `models`, `projects info` (never raw stack traces or `ENOENT`).
  - **Human output (stderr):** Clear multi-line box/banner:
    - What happened (`Workspace "<dir>" is not yet set up for Agent Studio.`)
    - Why (`Missing .agent-team/team.yaml and pipeline/board.json.`)
    - Next steps (`1. Run: npx agent-studio init` / `2. Verify: npx agent-studio doctor`).
  - **`--json` output (stdout):** Valid JSON `{ ok: false, errorCode, message, status: WorkspaceSetupStatus, nextSteps }` with exit code `1`.
- **`models` guard (`src/cli/commands/models.ts`):**
  - `set-tier --scope workspace`, `discover --scope workspace`, `adopt`, `reset`, `set-role`, `set-policy`, `set-questions` must inspect workspace first; if `state === "unconfigured"`, emit `WorkspaceNotConfiguredError` instead of throwing `ENOENT` on `team.yaml` or creating a stray `.agent-team/model-index.json`. (`--scope global` and `show --layer built-in|global` remain allowed without a workspace.)
- **`doctor` (`src/cli/commands/doctor.ts`):**
  - Add `workspaceStatus: WorkspaceSetupStatus` to `DoctorReport`. When `state === "unconfigured"`, `formatDoctorText()` leads with a clear `"Workspace Not Set Up"` notice + `npx agent-studio init` hint instead of noisy drift/missing-hook cascades.

#### B. MCP Server (`src/mcp/server.ts`)
- **`board`, `testrun`, `projects (op: "info")`, `app_get_board`:**
  - Call `resolveProject(..., { allowDefaultFallback: false })` whenever `options.cwd` or `args.workspace` is present (preserve `options.defaultProject` when explicitly configured via `--project <id>` and `args.project` is omitted, per `BUG-34` tests; if `options.defaultProject` is a directory path that is unconfigured, `resolveProject` throws `WorkspaceNotConfiguredError`).
  - Format `WorkspaceNotConfiguredError` cleanly:
    - `isError: true`
    - `content: [{ type: "text", text }]` with friendly message + `npx agent-studio init` command
    - `structuredContent: { ok: false, errorCode, message, workspaceStatus }` (used by MCP App `app.html` to render the onboarding card instead of an error screen!).
- **`app_get_team`, `app_get_doctor`, `app_get_state`:**
  - Include `workspaceStatus: WorkspaceSetupStatus` in `structuredContent` when `workspace` or `cwd` resolves to a directory, so `app.html` knows immediately if the active workspace is unconfigured without extra concurrent calls.
- **`app_get_workspace_status` (new internal MCP App tool):**
  - Input: `{ project?: string, workspace?: string }`. Returns `WorkspaceSetupStatus` JSON.

#### C. HTTP Server (`src/server/http-server.ts`)
- **`GET /api/workspace/status?workspace=...&project=...`:**
  - Resolves target root (`workspace` query -> `resolveProject(project)` -> `options.extraWorkspaces[0]` -> `process.cwd()`).
  - Returns HTTP `200` with `{ ok: true, status: WorkspaceSetupStatus }`.
- **`POST /api/workspace/init`:**
  - Origin-checked via `checkPromptOrigin(req, boundHost)` (returns `403` on invalid origin).
  - Body schema (`WorkspaceInitRequestSchema`):
    ```ts
    {
      workspace?: string;
      ides?: IdeTarget[];       // defaults to detected installed IDEs or host IDE in embed mode
      projectId?: string;
      projectTitle?: string;
      force?: boolean;          // default false
    }
    ```
  - Rejects `workspace` equal to `/` or `os.homedir()`, or missing non-directory paths (`400`/`403`).
  - Runs `runInit(["--project", root, "--ides", ..., "--non-interactive", "--quiet"])`, clears `clearTeamDetailsCache()`, and returns `200` `{ ok: true, status: inspectWorkspaceSetup(root), result }`.
- **Existing endpoints:**
  - `GET /api/board`: Pass `{ allowDefaultFallback: !workspaceParam && !projectParam }`. When `WorkspaceNotConfiguredError` occurs, return HTTP `404` `{ ok: false, errorCode: err.code, error: err.status.friendlyMessage, workspaceStatus: err.status }` (no raw `board.json missing` path leak in message body!).
  - `GET /api/team` & `GET /api/doctor`: Include `workspaceStatus: WorkspaceSetupStatus` alongside existing fields (non-breaking additive field!).
  - `PUT|PATCH /api/model-index`, `POST /api/model-index/discover` (`scope: "workspace"`), `PATCH /api/team/routing`: Return `404` with `{ ok: false, errorCode: "WORKSPACE_NOT_CONFIGURED", error: status.friendlyMessage, workspaceStatus: status }`.

#### D. VS Code / Antigravity Extension (`extension/src/`)
- **`ServerManager.getWorkspaceSetupProbe()` / `fetchWorkspaceStatus()`:**
  - Queries `/api/workspace/status?workspace=<normalizedRoot>` when online, with fast local fallback inspecting `.agent-team/team.yaml` and `pipeline/board.json` when offline.
- **Fix `StatusBarManager.poll()` & `StudioSidebarProvider.refresh()` scoping leak:**
  - **Never** fetch `/api/board` with empty query params when `detectWorkspaceProjectId()` is `undefined`! Always pass `?workspace=${encodeURIComponent(normalizedWorkspaceRoot)}` (or skip `/api/board` entirely when workspace is unconfigured).
  - When workspace is unconfigured:
    - `StatusBarManager` displays `$(sparkle) Agent Studio (Setup)` with warning-free neutral styling and tooltip `"Workspace <label> is not yet set up for Agent Studio. Click to onboard or open Studio."`
    - `StudioSidebarProvider` renders a top **Workspace Onboarding** card (`"<label> is not yet set up for Agent Studio"`, scoped strictly to `hostIdeName` + `workspaceLabel`), primary CTA `"Onboard Workspace (Init & Sync)"` (`agentStudio.initWorkspace`), and hides/de-emphasizes `Agile Board (— · No board loaded)`, `Sync IDE Adapters`, and `Run Doctor Check` until configured.
- **Friendly command guards (`extension/src/extension.ts`):**
  - `agentStudio.syncWorkspace` and `agentStudio.runDoctor` check `inspectLocalWorkspaceConfigured(workspaceRoot)` before invoking CLI; if unconfigured, show info/warning toast `"Workspace '<label>' is not yet set up for Agent Studio."` with `"Onboard Workspace"` button triggering `agentStudio.initWorkspace`.

#### E. Web Studio & MCP App (`web/src/`)
- **New `WorkspaceOnboardingCard` component (`web/src/components/WorkspaceOnboardingCard.ts`):**
  - Used by `AgileBoardView`, `TeamView`, `DoctorView`, and as a dismissible/contextual empty banner in `LiveStudioView` when `workspaceStatus.state === "unconfigured"` or `"manifest_invalid"` (or `"board_only"` in `TeamView`/`AgileBoardView`).
  - **IDE Extension Scoping Invariant (`embed=1`):** When `embedMode && lockedIde`, mention **only** `lockedIde` (`Antigravity` or `VS Code`) and `lockedWorkspace`—no cross-IDE pills or other-IDE artifact previews. In standalone mode (`!embedMode`), allow selecting target IDEs (`antigravity`, `claude-code`, `copilot-vscode`).
  - **Actionable CTAs:**
    - In Extension (`embed=1`) or Standalone Web Studio: primary **"Set Up Workspace"** button (invokes `POST /api/workspace/init` or extension command bridge `agentStudio:initWorkspace` and reloads active view on success) + copyable CLI command (`npx agent-studio init` or host-scoped `--ides`).
    - In MCP App (`mcpAppMode`): shows the copyable CLI command + instruction to ask `team-setup` to onboard (no unconfirmed silent HTTP write).
- **Galaxy Z Fold 7 Three-Tier Responsive Rules:**
  - Cover (`< 640px`): Single-column `100dvh`-safe card, `44px` tap targets on `@media (pointer: coarse)`, `role="region" tabindex="0"` horizontally scrollable CLI code box, `env(safe-area-inset-bottom)` clearance above bottom nav.
  - Fold Open (`640px – 1020px`): 2-column `1fr 1fr` grid (Left: Status & Setup CTA; Right: Files & guardrails to be created), honoring `@media (horizontal-viewport-segments: 2)` with `env(viewport-segment-left/right ...)` crease gap.
  - Desktop (`>= 1021px`): Centered studio card (`max-width: 880px`) with 2-column internal split.

---

### 3.3 `S1-101`: Safe Uninstall Pathway, Provenance Manifest & Pre-Execution Review

#### A. Install Provenance Schema (`src/schema/install-manifest.ts`)
Introduce `.agent-team/.install-manifest.json` (workspace) and `~/.agent-studio/.global-install-manifest.json` (machine-local global):

```ts
export const ManagedOwnershipSchema = z.enum([
  "created-by-agent-studio",   // Absent before install; safe to delete
  "merged-into-existing",      // Existed before install; unmerge Agent Studio section/keys
  "preserved-preexisting",     // Existed before install; Agent Studio left untouched
  "forced-over-preexisting",   // Existed before install; overwritten via --force (restore from backup if present)
]);

export const InstallManifestEntrySchema = z.object({
  relPath: z.string().min(1),  // Validated safe POSIX path (assertSafeRelativeKey)
  ownership: ManagedOwnershipSchema,
  source: z.enum(["scaffold", "compiler", "board", "runtime", "global"]),
  ide: IdeTargetSchema.optional(),
  preExistingSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  lastWrittenSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  backupRelPath: z.string().optional(), // Relative to .agent-team/.install-backups/ (only for forced overwrites <= 256 KiB)
});

export const InstallManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  agentStudioVersion: z.string().min(1),
  projectId: z.string().min(1),
  boardCreatedByAgentStudio: z.boolean(),
  preExistingAiArtifacts: z.array(z.string()).default([]), // POSIX paths present at install time
  createdDirs: z.array(z.string()).default([]),            // POSIX dirs created by Agent Studio
  entries: z.record(z.string(), InstallManifestEntrySchema).default({}),
});
```

- **CI Determinism:** Omit volatile timestamps (`installedAt` / `updatedAt`) from `.agent-team/.install-manifest.json` and sort `entries`, `preExistingAiArtifacts`, and `createdDirs` lexicographically so repeated `init`/`sync` runs produce **0-byte diffs** when nothing changes.
- **Pre-Install Snapshot (`snapshotPreExistingAiArtifacts(projectRoot)`):**
  - Runs at the start of `scaffoldAgentTeam()` (and backfills safely during `compileTeam()` if `.install-manifest.json` is absent).
  - Bounds scan strictly to known AI paths in `projectRoot` (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.mcp.json`, `.vscode/mcp.json`, `.github/{copilot-instructions.md,agents/**,skills/**,prompts/**,instructions/**,hooks/**}`, `.claude/**`, `.agents/**`, `.agent-team/**`, `pipeline/board.json`, `.agent-studio/**`), skipping symlinks outside `projectRoot`.
  - Records every pre-existing AI file in `preExistingAiArtifacts`, records pre-existing directories so `createdDirs` only lists directories Agent Studio actually creates, and records `boardCreatedByAgentStudio: !fs.existsSync(boardAbsPath)`.
  - If `--force` is passed on `init` or `sync` and would overwrite a pre-existing non-Agent-Studio file (`<= 256 KiB`), saves its original bytes under `.agent-team/.install-backups/<sha256>` and records `ownership: "forced-over-preexisting"` + `backupRelPath`.
- **Global Manifest (`~/.agent-studio/.global-install-manifest.json`):**
  - Updated by `installGlobalSetupAgent()` and `antigravity-plugin/scripts/build-plugin.mjs --install` so global uninstall distinguishes Agent Studio global files from pre-existing files in `~/.claude/`, `$COPILOT_HOME/`, `$VSCODE_USER_DIR/prompts/`, and `~/.gemini/config/plugins/`.

#### B. Pre-Manifest Legacy Fallback Classification
When uninstalling a workspace created before `S1-101` (no `.agent-team/.install-manifest.json`):
1. **Canonical `.agent-team/`:** Files matching `team.yaml`, `model-index.json`, `.upgrade-state.json`, `roster[].promptFile`, `skills[]/SKILL.md`, `*.incoming`, `*.lock` -> `delete` (flag any unrecognized extra file or customized file from `.upgrade-state.json` with `userModified: true` in review).
2. **Antigravity Plugin (`.agents/plugins/<projectId>-team/`):** Standard compiled files (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `agents/*.md`, `skills/*/SKILL.md` with marker or matching manifest) -> `delete`. Any extra unknown file -> `preserve` + `manual-review`. Never touch sibling plugins or `.agents/{rules,agents,skills}/`.
3. **Shared IDE Files (`.claude/agents/*`, `.claude/skills/*`, `.github/agents/*`, `.github/skills/*`, `.github/prompts/*`):**
   - Contains `GENERATED_MARKER_PREFIX` (`<!-- GENERATED BY agent-studio sync ... -->`):
     - Hash valid (`verifyGeneratedMarkdownHash === true`) -> `delete`.
     - Hash mismatch (`verifyGeneratedMarkdownHash === false`) -> `delete` with `userModified: true` warning (or `manual-review` when `--preserve-modified` is set).
   - **No** `GENERATED_MARKER_PREFIX` -> **`preserve`** ("Pre-existing or user-authored AI artifact without Agent Studio marker").
4. **Merged Files (`CLAUDE.md`, `.github/copilot-instructions.md`, `.mcp.json`, `.vscode/mcp.json`, `.claude/settings.json`, `.github/hooks/agent-studio.json`):**
   - Always run **surgical unmerge** (never delete non-Agent-Studio content!).
   - If surgical unmerge yields empty Markdown (after stripping `<!-- agent-studio:begin/end -->`) or empty JSON `{}` (or `{ version: 1 }` for `.github/hooks/agent-studio.json`) -> `delete`; otherwise -> `unmerge` (keeps file with user content intact).
   - If JSON is malformed or `<!-- agent-studio:begin -->` lacks closing `<!-- agent-studio:end -->` -> **`manual-review`** (untouched).
5. **Board (`pipeline/board.json`):**
   - If `installManifest.boardCreatedByAgentStudio === false` -> **`preserve`** always.
   - If `boardCreatedByAgentStudio === true` and board is empty (`items.length === 0 && builds.length === 0 && testruns.length === 0`) -> `delete`.
   - If non-empty (or pre-manifest legacy): controlled by `boardHandling: "auto" | "keep" | "delete"` (default `"keep"` for non-empty boards unless user opts in via `--delete-board` or UI checkbox; exact behavior highlighted in review).
6. **Runtime & Registry:**
   - `.agent-studio/telemetry.jsonl`, `*.lock` -> `delete`.
   - Matching entry in `~/.agent-studio/projects.json` -> `unregister` (and clear `defaultProject` if it pointed to this project).
7. **Pre-existing & Non-Agent-Studio AI Artifacts (`AGENTS.md`, `GEMINI.md`, other `.claude/**`, `.github/**`, `.agents/**`):**
   - Explicitly listed under **`preserve`** in the plan so the user reviews the guarantee before confirming.

#### C. `UninstallPlan` & `UninstallResult` Contracts (`src/compiler/uninstall.ts`)
```ts
export type UninstallScope = "workspace" | "global" | "both";
export type BoardUninstallHandling = "auto" | "keep" | "delete";

export interface PlanUninstallOptions {
  projectRoot?: string;
  scope?: UninstallScope;             // default "workspace"
  boardHandling?: BoardUninstallHandling; // default "auto"
  preserveModified?: boolean;         // if true, put user-modified generated files into manual-review instead of delete
}

export interface UninstallPlanItem {
  kind: "delete" | "unmerge" | "restore" | "preserve" | "unregister" | "rmdir" | "manual-review";
  scope: "workspace" | "global";
  path: string;
  absPath: string;
  category:
    | "canonical"
    | "ide-adapter"
    | "mcp-config"
    | "hooks"
    | "instructions"
    | "board"
    | "runtime"
    | "registry"
    | "global-plugin"
    | "pre-existing-ai";
  ide?: IdeTarget | "shared" | "global";
  reason: string;
  detail?: string;
  userModified?: boolean;
  preExistingAtInstall?: boolean;
}

export interface UninstallPlan {
  ok: boolean;
  scope: UninstallScope;
  projectRoot?: string;
  projectId: string | null;
  hasInstallManifest: boolean;
  workspaceConfigured: boolean;
  planHash: string; // SHA-256 of canonical sorted plan items
  summary: {
    deleteCount: number;
    unmergeCount: number;
    restoreCount: number;
    preserveCount: number;
    unregisterCount: number;
    rmdirCount: number;
    manualReviewCount: number;
  };
  items: UninstallPlanItem[];
  warnings: string[];
}

export interface ExecuteUninstallOptions extends PlanUninstallOptions {
  expectedPlanHash?: string; // Mandatory when called via HTTP; throws PLAN_STALE on mismatch
  confirm: boolean;          // Must be true
}

export interface UninstallResult {
  ok: boolean;
  plan: UninstallPlan;
  deleted: string[];
  unmerged: string[];
  restored: string[];
  preserved: string[];
  unregistered: string[];
  removedDirs: string[];
  manualReview: string[];
  failed: Array<{ path: string; error: string }>;
}
```

#### D. CLI, HTTP, Extension & Web UI Review UX
1. **CLI (`agent-studio uninstall`):**
   - Flags: `--project <id|dir>`, `--scope <workspace|global|both>`, `--global` (alias: adds global scope), `--dry-run`, `--yes` / `-y`, `--keep-board`, `--delete-board`, `--preserve-modified`, `--json`.
   - **Pre-execution review output:** Prints grouped itemized sections (`Delete`, `Unmerge / Restore`, `Unregister`, `Preserve Untouched`, `Manual Review / Warnings`) with exact paths, affected keys/blocks, and modification warnings.
   - **Confirmation gate:**
     - `--dry-run`: prints plan (or JSON) and exits `0` with zero side effects.
     - Interactive TTY without `--yes`: prints plan and prompts `Proceed with uninstall? [y/N]: `; cancels cleanly with exit `0` unless user enters `y` or `yes`.
     - Non-TTY without `--yes`: prints plan + refusal message (`"Pass --yes to execute or --dry-run to preview."`) and exits `1` without touching disk.
2. **HTTP Endpoints (`src/server/http-server.ts`):**
   - `POST /api/workspace/uninstall/preview` (origin-checked): body `{ workspace?, project?, scope?, boardHandling?, preserveModified? }` -> returns `200` `{ ok: true, plan: UninstallPlan }`.
   - `POST /api/workspace/uninstall` (origin-checked): body `{ workspace?, project?, scope?, boardHandling?, preserveModified?, confirm: true, planHash: string }` -> recomputes fresh `UninstallPlan`, verifies `freshPlan.planHash === input.planHash` (else `409` `{ ok: false, errorCode: "PLAN_STALE", plan: freshPlan }`), executes uninstall, clears `clearTeamDetailsCache()`, and returns `200` `{ ok: true, result, workspaceStatus }`.
3. **Web Studio (`web/src/components/UninstallDialog.ts`, wired from `DoctorView`):**
   - Button `"Uninstall Agent Studio…"` shown in `DoctorView` only when `workspaceStatus.configured` (or `board_only`).
   - Dialog fetches `preview`, renders itemized plan grouped by action (`Will Remove`, `Will Cleanly Unmerge / Restore`, `Will Preserve Untouched`, `Manual Review`), shows scope/board toggles (re-fetching preview on toggle so `planHash` stays current), and requires checking explicit review acknowledgment before enabling **"Confirm Uninstall"**.
   - On completion, refreshes `App` views so UI transitions smoothly to `S1-100` onboarding state.
   - Follows Galaxy Z Fold 7 responsive design: native `<dialog closedby="any">`, full-width bottom sheet on `< 640px`, 2-column crease-aware split on `640px – 1020px`, `44px` coarse tap targets, and `embed=1` IDE scoping.
4. **Extension (`agentStudio.uninstallWorkspace`):**
   - Runs `uninstall --dry-run --json --project <root>` via CLI, opens a readable Markdown preview tab (`"Agent Studio Uninstall Preview"`) listing every file to delete/unmerge/preserve, prompts via modal confirmation (`"Confirm Uninstall"`), then executes `uninstall --yes --json --project <root>`, refreshes sidebar & status bar, and shows summary toast.

---

## 4. Edge Cases, Security & Failure Modes
1. **Path traversal & root guard:** Reject `projectRoot === path.parse(projectRoot).root` or `os.homedir()` for workspace uninstall. All manifest keys and relative targets pass `assertContainedPath(projectRoot, relPath)`. Symlinks pointing outside `projectRoot` are never followed or deleted remotely (flagged in `manualReview`).
2. **File locking & Windows `EBUSY`/`EPERM`:** Acquire `projects.json` lock/atomic temp+rename (`unregisterProject`). Clean `.lock` files inside `.agent-team/` and `pipeline/board.json.lock` *after* mutations, using retry-with-backoff on `EPERM`/`EBUSY`. If a running daemon/IDE holds an open lock (e.g., global `antigravity-plugin/bin/agent-studio-mcp.mjs`), record in `UninstallResult.failed` and continue remaining items without leaving corrupt JSON.
3. **Post-install edits to shared files:** Never overwrite post-install edits to `CLAUDE.md`, `.mcp.json`, or `.claude/settings.json` with a stale install-time backup; always apply surgical unmerge, reserving backup restoration strictly for `forced-over-preexisting` files.
4. **Corrupt JSON or unclosed Markdown markers:** Never truncate or overwrite malformed `.mcp.json`/`.claude/settings.json` or unclosed `<!-- agent-studio:begin -->` blocks; classify as `manual-review` with exact remediation details.
5. **Empty directory cleanup:** Remove a directory (`rmdir`) **only** if empty AND either listed in `createdDirs` or owned solely by Agent Studio (`.agent-team/**`, `.agents/plugins/<id>-team/**`, `.agent-studio/`). Pre-existing `.github/`, `.claude/`, `.vscode/`, `.agents/` remain intact even if empty when `preExistingAiArtifacts` or pre-install directory checks recorded them.
6. **Two-phase HTTP safety:** `POST /api/workspace/uninstall` refuses requests without `confirm: true`, valid origin (`checkPromptOrigin`), and matching `planHash` (`409 PLAN_STALE`).

---

## 5. Exclusive File Ownership & Implementation Split

| Stream | Owner | Exclusive File Scope |
| :--- | :--- | :--- |
| **1. Core Guard, Provenance & Uninstall Engine** | `backend-engineer` | `src/schema/install-manifest.ts`, `src/schema/index.ts`, `src/board/workspace-status.ts`, `src/board/registry.ts`, `src/board/index.ts`, `src/templates/manifest.ts`, `src/compiler/index.ts`, `src/compiler/global-install.ts`, `src/compiler/uninstall.ts`, `antigravity-plugin/scripts/build-plugin.mjs` |
| **2. CLI, MCP & HTTP Server** | `backend-engineer` | `src/cli/index.ts`, `src/cli/commands/sync.ts`, `src/cli/commands/upgrade.ts`, `src/cli/commands/doctor.ts`, `src/cli/commands/models.ts`, `src/cli/commands/uninstall.ts`, `src/mcp/server.ts`, `src/server/http-server.ts` |
| **3. Web Studio & Responsive Onboarding/Uninstall UI** | `frontend-engineer` (partnering with `ux-designer` if mockup review requested) | `web/src/types.ts`, `web/src/api.ts`, `web/src/app.ts`, `web/src/components/WorkspaceOnboardingCard.ts`, `web/src/components/UninstallDialog.ts`, `web/src/views/AgileBoard.ts`, `web/src/views/Team.ts`, `web/src/views/Doctor.ts`, `web/src/views/LiveStudio.ts`, `web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css` |
| **4. VS Code / Antigravity Extension** | `backend-engineer` or dedicated extension task (after Stream 1 & 2 contracts land) | `extension/package.json`, `extension/src/extension.ts`, `extension/src/serverManager.ts`, `extension/src/statusBar.ts`, `extension/src/webviewProvider.ts` |

---

## 6. Verification Checklist (`QA`)

### Automated Unit & Integration Tests (`tests/unit/`)
1. **`workspace-status-and-guard.test.ts`:**
   - Detects `unconfigured`, `board_only`, `manifest_invalid`, and `configured` states accurately; bounded ancestor walk does not escape into `$HOME`.
   - `resolveProject()` does NOT silently fall back to `defaultProject` for `board`/`testrun` CLI & workspace-scoped API calls when `allowDefaultFallback` is false, while preserving `BUG-34` MCP `defaultProject` and `project: "*"` behavior.
   - CLI `sync`, `upgrade`, `board`, `testrun`, `models set-role/set-tier --scope workspace` emit friendly onboarding messages & structured `--json` errors with zero raw `ENOENT` or stray `.agent-team/` creation.
   - MCP `board`, `testrun`, `app_get_board` return friendly `WORKSPACE_NOT_CONFIGURED` `structuredContent` + text.
   - HTTP `/api/workspace/status`, `/api/board`, `/api/team`, `/api/doctor` handle unconfigured workspaces cleanly; `POST /api/workspace/init` initializes workspace and rejects invalid origins (`403`) or `$HOME` (`400`).
2. **`uninstall-pathway.test.ts`:**
   - **Clean install -> uninstall:** `init` creates `.install-manifest.json`; `uninstall --yes` removes all `.agent-team/`, `.agents/plugins/<id>-team/`, `.claude/`, `.github/`, `.mcp.json`, `.agent-studio/telemetry.jsonl`, empty created dirs, and unregisters project from `projects.json`.
   - **Pre-existing AI artifacts -> install -> uninstall:** Repo starts with custom `AGENTS.md`, `CLAUDE.md`, `.mcp.json` (with `github` server), `.claude/settings.json` (with `permissions` + custom hook), `.claude/agents/custom.md`, `.claude/skills/deploy/SKILL.md`, `.github/copilot-instructions.md`, `.github/agents/custom.agent.md`, `.agents/plugins/other-plugin/plugin.json`, and pre-existing `pipeline/board.json`. After `init` + `sync` + `uninstall --yes`: every pre-existing file & custom entry is byte-preserved, managed blocks/entries are surgically unmerged, and post-install edits to `CLAUDE.md` / `.mcp.json` are preserved.
   - **`--force` overwrite -> uninstall:** Pre-existing file overwritten by `--force` is restored from `.install-backups/`.
   - **Pre-manifest legacy workspace -> uninstall:** Workspace without `.install-manifest.json` deletes verified `GENERATED BY agent-studio sync` files, unmerges shared files, preserves unmarked files, and flags malformed JSON / unclosed markers under `manualReview`.
   - **Pre-execution confirmation & safety:** `--dry-run` mutates 0 bytes; non-TTY without `--yes` refuses to execute; HTTP `POST /api/workspace/uninstall` rejects missing `confirm` or stale `planHash` (`409`).
   - **Global uninstall (`--global`):** Removes only Agent Studio global plugin/skills/bin files while preserving unrelated user files in `~/.claude/`, `$COPILOT_HOME`, and `~/.gemini/config/plugins/`.
3. **Extension & Web Tests:**
   - `StatusBarManager` and `StudioSidebarProvider` do not leak `defaultProject` board when current workspace is unconfigured; render scoped onboarding state.
   - Check Galaxy Z Fold 7 responsive rendering (`< 640px`, `640px–1020px`, `>= 1021px`) for `WorkspaceOnboardingCard` and `UninstallDialog` (including Forced Colors & `embed=1` scoping).

### Required Checkpoints
- **CP0:** `npm run check && npm --prefix extension run check && npm test`
- **CP1:** `npm --prefix web run check && npm --prefix web run build`
- **Sync Check:** `node dist/cli/index.js sync --check`
