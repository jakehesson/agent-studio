import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { loadRegistry, normalizeComparePath } from "../board/index.js";
import {
  getWorkspaceModelIndexPath,
  inspectModelIndexLayerSync,
  mergeModelIndexLayers,
} from "../models/store.js";
import {
  assertSafeRelativeKey,
  readInstallManifestSync,
  type InstallManifest,
} from "../schema/install-manifest.js";
import type { IdeTarget, TeamManifest } from "../schema/team.js";
import { getAntigravityPluginRelDir } from "./antigravity.js";
import { loadTeamManifest, planCompiledFiles } from "./plan.js";
import {
  GENERATED_MARKER_PREFIX,
  analyzeMergedWorkspaceFile,
  normalizeLf,
  sha256Hex,
  type ExpectedFile,
} from "./merge.js";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
  listWorkspaceFilesSafe,
  resolveRealWithMissingTail,
} from "./shared.js";

export const DOCTOR_GITIGNORE_BEGIN =
  "# >>> agent-studio artifacts (managed by doctor) >>>";
export const DOCTOR_GITIGNORE_END = "# <<< agent-studio artifacts <<<";
export const DOCTOR_GITIGNORE_HEADER_COMMENT =
  "# Managed by `agent-studio doctor --gitignore` — edit via Doctor UI or re-run CLI.";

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
  /** Relative display label for .git/info/exclude. */
  excludeRelDisplay: string;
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

export class DoctorGitignoreBlockError extends Error {
  readonly code: "MALFORMED_MANAGED_BLOCK";

  constructor(code: "MALFORMED_MANAGED_BLOCK", message: string) {
    super(message);
    this.name = "DoctorGitignoreBlockError";
    this.code = code;
  }
}

export class DoctorGitignoreValidationError extends Error {
  readonly code:
    | "INVALID_PATTERN"
    | "NOT_A_GIT_REPO"
    | "PROTECTED_ROOT"
    | "SYMLINK_BLOCKED";

  constructor(
    code:
      | "INVALID_PATTERN"
      | "NOT_A_GIT_REPO"
      | "PROTECTED_ROOT"
      | "SYMLINK_BLOCKED",
    message: string,
  ) {
    super(message);
    this.name = "DoctorGitignoreValidationError";
    this.code = code;
  }
}

export class DoctorGitignorePlanStaleError extends Error {
  readonly code = "PLAN_STALE";
  readonly preview: DoctorGitignorePreview;

  constructor(preview: DoctorGitignorePreview) {
    super(
      "Workspace artifacts or ignore target changed since preview was generated (planHash mismatch).",
    );
    this.name = "DoctorGitignorePlanStaleError";
    this.preview = preview;
  }
}

const CATEGORY_ORDER: Record<DoctorGitignoreCategory, number> = {
  exclusive: 0,
  shared_owned: 1,
  shared_mixed: 2,
  optional_docs: 3,
};

const SHARED_CANDIDATES: ReadonlyArray<{
  pattern: string;
  ide: IdeTarget | "shared";
}> = [
  { pattern: "CLAUDE.md", ide: "claude-code" },
  { pattern: ".github/copilot-instructions.md", ide: "copilot-vscode" },
  { pattern: ".mcp.json", ide: "shared" },
  { pattern: ".vscode/mcp.json", ide: "copilot-vscode" },
  { pattern: ".claude/settings.json", ide: "claude-code" },
];

const IDE_COMPILED_SCAN_DIRS: ReadonlyArray<{
  relDir: string;
  ide: "claude-code" | "copilot-vscode";
}> = [
  { relDir: ".claude/agents", ide: "claude-code" },
  { relDir: ".claude/skills", ide: "claude-code" },
  { relDir: ".github/agents", ide: "copilot-vscode" },
  { relDir: ".github/skills", ide: "copilot-vscode" },
  { relDir: ".github/prompts", ide: "copilot-vscode" },
];

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lstatSyncSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      ((err as { code?: unknown }).code === "ENOENT" ||
        (err as { code?: unknown }).code === "ENOTDIR")
    ) {
      return null;
    }
    throw err;
  }
}

function resolveRealSafe(p: string): string {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isProtectedRoot(projectRoot: string): boolean {
  const root = path.resolve(projectRoot);
  const realRoot = resolveRealSafe(root);
  const homeCandidates = new Set<string>([
    normalizeComparePath(os.homedir()),
    normalizeComparePath(resolveRealSafe(os.homedir())),
    ...(process.env.HOME?.trim()
      ? [
          normalizeComparePath(process.env.HOME.trim()),
          normalizeComparePath(resolveRealSafe(process.env.HOME.trim())),
        ]
      : []),
  ]);

  for (const cand of [root, realRoot]) {
    if (cand === path.parse(cand).root) return true;
    if (homeCandidates.has(normalizeComparePath(cand))) return true;
  }
  return false;
}

export function assertSafeWorkspaceProjectRoot(projectRoot: string): string {
  const root = path.resolve(projectRoot);
  if (isProtectedRoot(root)) {
    throw new DoctorGitignoreValidationError(
      "PROTECTED_ROOT",
      `Refusing to manage gitignore files on protected root directory: ${root}`,
    );
  }
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new DoctorGitignoreValidationError(
      "PROTECTED_ROOT",
      `Workspace root does not exist or is not a directory: ${root}`,
    );
  }
  return root;
}

/**
 * Validates and normalizes an ignore pattern to workspace-relative form.
 * Rejects control characters, comments, negation, wildcards (`*`/`?`),
 * traversal (`..`), drive letters, leading backslashes, `.`, and `/`.
 */
export function assertSafeGitignorePattern(rawPattern: string): string {
  if (typeof rawPattern !== "string") {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      "Gitignore pattern must be a string.",
    );
  }
  if (/[\x00-\x1f\x7f]/.test(rawPattern)) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Gitignore pattern contains control characters: ${JSON.stringify(rawPattern)}`,
    );
  }
  const trimmed = rawPattern.trim();
  if (!trimmed) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      "Gitignore pattern cannot be blank.",
    );
  }
  if (trimmed.startsWith("#") || trimmed.startsWith("!")) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Gitignore comments and negation patterns are not allowed: ${rawPattern}`,
    );
  }
  if (trimmed.startsWith("\\")) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Gitignore pattern must not start with backslash: ${rawPattern}`,
    );
  }
  if (trimmed.includes("*") || trimmed.includes("?")) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Wildcard gitignore patterns are not allowed: ${rawPattern}`,
    );
  }
  if (/^[A-Za-z]:/.test(trimmed)) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Gitignore pattern must not contain drive letters: ${rawPattern}`,
    );
  }

  const unrooted = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  if (!unrooted || unrooted === "." || unrooted === "/") {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Invalid gitignore pattern: ${rawPattern}`,
    );
  }
  const isDir = unrooted.endsWith("/");
  const coreRaw = unrooted.replace(/\/+$/, "");
  if (!coreRaw) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      `Invalid gitignore pattern: ${rawPattern}`,
    );
  }

  let safeCore: string;
  try {
    safeCore = assertSafeRelativeKey(coreRaw);
  } catch (err) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      err instanceof Error ? err.message : String(err),
    );
  }

  return isDir ? `${safeCore}/` : safeCore;
}

const SLEEP_SAB = new SharedArrayBuffer(4);
const SLEEP_VIEW = new Int32Array(SLEEP_SAB);

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_VIEW, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback if Atomics.wait is disallowed on main thread
    }
  }
}

function isErrno(err: unknown, ...codes: string[]): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

function withTempTargetLockSync<T>(targetPath: string, fn: () => T): T {
  const realTarget = normalizeComparePath(resolveRealWithMissingTail(targetPath));
  const lockName = `agent-studio-gi-${sha256Hex(realTarget).slice(0, 16)}.lock`;
  const lockPath = path.join(os.tmpdir(), lockName);
  const timeoutMs = 5_000;
  const staleMs = 10_000;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      );
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      const winPending =
        process.platform === "win32" && isErrno(err, "EPERM", "EBUSY");
      if (!isErrno(err, "EEXIST") && !winPending) {
        throw err;
      }
      if (winPending) {
        if (Date.now() >= deadline) throw err;
        sleepSync(15);
        continue;
      }
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
          try {
            fs.renameSync(lockPath, stalePath);
            let renamedStat: fs.Stats | null = null;
            try {
              renamedStat = fs.statSync(stalePath);
            } catch {
              renamedStat = null;
            }
            if (renamedStat && Date.now() - renamedStat.mtimeMs <= staleMs) {
              try {
                fs.linkSync(stalePath, lockPath);
              } catch {
                // Another process already re-acquired lockPath
              }
            }
            try {
              fs.unlinkSync(stalePath);
            } catch {
              // Ignore cleanup failure
            }
            continue;
          } catch (renameErr) {
            if (isErrno(renameErr, "ENOENT")) continue;
          }
        }
      } catch (statErr) {
        if (isErrno(statErr, "ENOENT")) continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for gitignore lock (${lockPath}).`);
      }
      sleepSync(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Best-effort unlock
    }
  }
}

function writeTextAtomicSync(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        if (isErrno(err, "EPERM", "EACCES", "EBUSY") && attempt < 6) {
          sleepSync(15 * attempt);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

interface InternalGitInfo extends DoctorGitignoreGitInfo {
  excludePath?: string;
}

function findGitDirViaFsFallback(root: string): {
  gitTopLevel: string;
  gitDir: string;
  commonGitDir: string;
} | null {
  let curr = resolveRealSafe(root);
  while (true) {
    const dotGit = path.join(curr, ".git");
    const st = lstatSyncSafe(dotGit);
    if (st) {
      if (st.isDirectory()) {
        return {
          gitTopLevel: curr,
          gitDir: dotGit,
          commonGitDir: dotGit,
        };
      }
      if (st.isFile()) {
        try {
          const text = fs.readFileSync(dotGit, "utf8");
          const match = text.match(/^gitdir:\s*(.+)$/im);
          if (match?.[1]) {
            const gitDir = path.resolve(curr, match[1].trim());
            const gitDirStat = lstatSyncSafe(gitDir);
            if (!gitDirStat || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
              return null;
            }
            let commonGitDir = gitDir;
            const commonDirFile = path.join(gitDir, "commondir");
            const commonFileStat = lstatSyncSafe(commonDirFile);
            if (commonFileStat) {
              if (commonFileStat.isSymbolicLink() || !commonFileStat.isFile()) {
                return null;
              }
              const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
              if (relCommon) {
                commonGitDir = path.resolve(gitDir, relCommon);
              }
            }
            const commonDirStat = lstatSyncSafe(commonGitDir);
            if (
              !commonDirStat ||
              commonDirStat.isSymbolicLink() ||
              !commonDirStat.isDirectory()
            ) {
              return null;
            }
            const hasHead = lstatSyncSafe(path.join(commonGitDir, "HEAD"))?.isFile() ?? false;
            if (path.basename(commonGitDir) !== ".git" && !hasHead) {
              return null;
            }
            try {
              assertContainedPath(commonGitDir, "info/exclude", "git info/exclude");
            } catch {
              return null;
            }
            return {
              gitTopLevel: curr,
              gitDir,
              commonGitDir,
            };
          }
        } catch {
          return null;
        }
      }
    }
    const parent = path.dirname(curr);
    if (parent === curr) return null;
    curr = parent;
  }
}

function buildGitSubdirAndExcludeDisplay(
  root: string,
  gitTopLevel: string,
  commonGitDir: string,
): {
  gitSubdirPrefix: string;
  excludePath: string;
  excludeRelDisplay: string;
  excludeAvailable: boolean;
  excludeDisabledReason?: string;
} {
  const realRoot = resolveRealSafe(root);
  const realTop = resolveRealSafe(gitTopLevel);
  const relSubdir = path.relative(realTop, realRoot).replace(/\\/g, "/");
  const gitSubdirPrefix =
    relSubdir &&
    relSubdir !== "." &&
    !relSubdir.startsWith("..") &&
    !path.isAbsolute(relSubdir)
      ? relSubdir
      : "";

  const excludePath = path.join(commonGitDir, "info", "exclude");
  const realCommonGitDir = resolveRealSafe(commonGitDir);
  const realExcludeRel = path
    .relative(realRoot, path.join(realCommonGitDir, "info", "exclude"))
    .replace(/\\/g, "/");
  const excludeRelDisplay =
    realExcludeRel === ".git/info/exclude"
      ? ".git/info/exclude"
      : `${path.posix.join(path.basename(commonGitDir) || ".git", "info", "exclude")}`;

  if (
    path.basename(excludePath) !== "exclude" ||
    path.basename(path.dirname(excludePath)) !== "info"
  ) {
    return {
      gitSubdirPrefix,
      excludePath,
      excludeRelDisplay,
      excludeAvailable: false,
      excludeDisabledReason: "Resolved exclude path failed structural validation.",
    };
  }

  const commonDirStat = lstatSyncSafe(commonGitDir);
  if (
    !commonDirStat ||
    commonDirStat.isSymbolicLink() ||
    !commonDirStat.isDirectory()
  ) {
    return {
      gitSubdirPrefix,
      excludePath,
      excludeRelDisplay,
      excludeAvailable: false,
      excludeDisabledReason: `Refusing to use symlinked or invalid Git common directory: ${excludeRelDisplay}.`,
    };
  }

  const infoDirStat = lstatSyncSafe(path.join(commonGitDir, "info"));
  if (infoDirStat && (infoDirStat.isSymbolicLink() || !infoDirStat.isDirectory())) {
    return {
      gitSubdirPrefix,
      excludePath,
      excludeRelDisplay,
      excludeAvailable: false,
      excludeDisabledReason: `Refusing to traverse symlinked .git/info directory.`,
    };
  }

  try {
    assertContainedPath(commonGitDir, "info/exclude", "git info/exclude");
  } catch {
    return {
      gitSubdirPrefix,
      excludePath,
      excludeRelDisplay,
      excludeAvailable: false,
      excludeDisabledReason: "Resolved exclude path escapes Git common directory.",
    };
  }

  const st = lstatSyncSafe(excludePath);
  if (st?.isSymbolicLink()) {
    return {
      gitSubdirPrefix,
      excludePath,
      excludeRelDisplay,
      excludeAvailable: false,
      excludeDisabledReason: `Refusing to edit symlinked ${excludeRelDisplay}.`,
    };
  }

  return {
    gitSubdirPrefix,
    excludePath,
    excludeRelDisplay,
    excludeAvailable: true,
  };
}

export function inspectGitRepositorySync(
  projectRoot: string,
): InternalGitInfo {
  const root = path.resolve(projectRoot);
  try {
    const out = execFileSync(
      "git",
      ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 3) {
      const gitTopLevel = path.resolve(root, lines[0]!);
      const commonGitDir = path.resolve(root, lines[2]!);
      const details = buildGitSubdirAndExcludeDisplay(
        root,
        gitTopLevel,
        commonGitDir,
      );
      return {
        gitAvailable: true,
        isGitRepo: true,
        gitTopLevel,
        gitSubdirPrefix: details.gitSubdirPrefix,
        excludeAvailable: details.excludeAvailable,
        ...(details.excludeDisabledReason
          ? { excludeDisabledReason: details.excludeDisabledReason }
          : {}),
        excludeRelDisplay: details.excludeRelDisplay,
        excludePath: details.excludePath,
      };
    }
  } catch (err) {
    if (isErrno(err, "ENOENT")) {
      const fallback = findGitDirViaFsFallback(root);
      if (!fallback) {
        return {
          gitAvailable: false,
          isGitRepo: false,
          excludeAvailable: false,
          excludeDisabledReason:
            "Git CLI is unavailable and no .git repository was found.",
          excludeRelDisplay: ".git/info/exclude",
        };
      }
      const details = buildGitSubdirAndExcludeDisplay(
        root,
        fallback.gitTopLevel,
        fallback.commonGitDir,
      );
      return {
        gitAvailable: false,
        isGitRepo: true,
        gitTopLevel: fallback.gitTopLevel,
        gitSubdirPrefix: details.gitSubdirPrefix,
        excludeAvailable: details.excludeAvailable,
        excludeDisabledReason:
          details.excludeDisabledReason ??
          "Git CLI unavailable; tracked-file detection disabled.",
        excludeRelDisplay: details.excludeRelDisplay,
        excludePath: details.excludePath,
      };
    }
    return {
      gitAvailable: true,
      isGitRepo: false,
      excludeAvailable: false,
      excludeDisabledReason: "Workspace is not inside a Git repository.",
      excludeRelDisplay: ".git/info/exclude",
    };
  }

  return {
    gitAvailable: true,
    isGitRepo: false,
    excludeAvailable: false,
    excludeDisabledReason: "Workspace is not inside a Git repository.",
    excludeRelDisplay: ".git/info/exclude",
  };
}

function encodePatternForTarget(
  pattern: string,
  target: DoctorGitignoreTarget,
  gitSubdirPrefix: string,
): string {
  if (target === "exclude" && gitSubdirPrefix) {
    return `/${gitSubdirPrefix}/${pattern}`;
  }
  return pattern;
}

function decodePatternFromTarget(
  line: string,
  target: DoctorGitignoreTarget,
  gitSubdirPrefix: string,
): string {
  let clean = line.trim();
  if (target === "exclude" && gitSubdirPrefix) {
    const rootedPrefix = `/${gitSubdirPrefix}/`;
    const barePrefix = `${gitSubdirPrefix}/`;
    if (clean.startsWith(rootedPrefix)) {
      clean = clean.slice(rootedPrefix.length);
    } else if (clean.startsWith(barePrefix)) {
      clean = clean.slice(barePrefix.length);
    }
  }
  if (clean.startsWith("/")) {
    clean = clean.slice(1);
  }
  return clean;
}

interface ParsedTargetFile {
  exists: boolean;
  raw: string;
  eol: "\r\n" | "\n";
  lines: string[];
  managedBlockPresent: boolean;
  beginLine: number;
  endLine: number;
  malformedBlockError?: string;
  managedPatterns: string[];
  externalLines: string[];
}

function parseTargetFile(
  filePath: string | undefined,
  target: DoctorGitignoreTarget,
  gitSubdirPrefix: string,
): ParsedTargetFile {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      exists: false,
      raw: "",
      eol: "\n",
      lines: [],
      managedBlockPresent: false,
      beginLine: -1,
      endLine: -1,
      managedPatterns: [],
      externalLines: [],
    };
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const eol: "\r\n" | "\n" = raw.includes("\r\n") ? "\r\n" : "\n";
  const normalized = normalizeLf(raw);
  const lines = normalized.split("\n");

  const beginIndices: number[] = [];
  const endIndices: number[] = [];
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed === DOCTOR_GITIGNORE_BEGIN) beginIndices.push(idx);
    else if (trimmed === DOCTOR_GITIGNORE_END) endIndices.push(idx);
  });

  if (beginIndices.length === 0 && endIndices.length === 0) {
    const externalLines = lines
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("!"));
    return {
      exists: true,
      raw,
      eol,
      lines,
      managedBlockPresent: false,
      beginLine: -1,
      endLine: -1,
      managedPatterns: [],
      externalLines,
    };
  }

  if (
    beginIndices.length !== 1 ||
    endIndices.length !== 1 ||
    endIndices[0]! <= beginIndices[0]!
  ) {
    const errMsg =
      "Malformed Doctor managed gitignore markers detected (unclosed, duplicate, or out-of-order markers). Repair manually before modifying.";
    const externalLines = lines
      .map((l) => l.trim())
      .filter(
        (l) =>
          l.length > 0 &&
          !l.startsWith("#") &&
          !l.startsWith("!") &&
          l !== DOCTOR_GITIGNORE_BEGIN &&
          l !== DOCTOR_GITIGNORE_END,
      );
    return {
      exists: true,
      raw,
      eol,
      lines,
      managedBlockPresent: false,
      beginLine: -1,
      endLine: -1,
      malformedBlockError: errMsg,
      managedPatterns: [],
      externalLines,
    };
  }

  const beginLine = beginIndices[0]!;
  const endLine = endIndices[0]!;
  const managedSeen = new Set<string>();
  const managedPatterns: string[] = [];
  for (let i = beginLine + 1; i < endLine; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const decoded = decodePatternFromTarget(trimmed, target, gitSubdirPrefix);
    if (decoded && !managedSeen.has(decoded)) {
      managedSeen.add(decoded);
      managedPatterns.push(decoded);
    }
  }

  const externalLines: string[] = [];
  lines.forEach((line, idx) => {
    if (idx >= beginLine && idx <= endLine) return;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) return;
    externalLines.push(trimmed);
  });

  return {
    exists: true,
    raw,
    eol,
    lines,
    managedBlockPresent: true,
    beginLine,
    endLine,
    managedPatterns,
    externalLines,
  };
}

function renderManagedBlockLines(
  patterns: readonly string[],
  target: DoctorGitignoreTarget,
  gitSubdirPrefix: string,
): string[] {
  const body = patterns.map((p) =>
    encodePatternForTarget(p, target, gitSubdirPrefix),
  );
  return [DOCTOR_GITIGNORE_BEGIN, DOCTOR_GITIGNORE_HEADER_COMMENT, ...body, DOCTOR_GITIGNORE_END];
}

function applyManagedBlockContent(
  parsed: ParsedTargetFile,
  patterns: readonly string[],
  target: DoctorGitignoreTarget,
  gitSubdirPrefix: string,
): { nextContent: string; renderedBlock: string; unchanged: boolean } {
  if (parsed.malformedBlockError) {
    throw new DoctorGitignoreBlockError(
      "MALFORMED_MANAGED_BLOCK",
      parsed.malformedBlockError,
    );
  }

  const blockLines = renderManagedBlockLines(patterns, target, gitSubdirPrefix);
  const renderedBlock = blockLines.join("\n");

  let nextLf: string;
  if (parsed.managedBlockPresent) {
    const before = parsed.lines.slice(0, parsed.beginLine);
    const after = parsed.lines.slice(parsed.endLine + 1);
    const assembled = [...before, ...blockLines, ...after].join("\n");
    nextLf = assembled.endsWith("\n") ? assembled : `${assembled}\n`;
  } else {
    const existingLf = normalizeLf(parsed.raw);
    if (!parsed.exists || existingLf.trim().length === 0) {
      nextLf = `${renderedBlock}\n`;
    } else {
      const trimmedEnd = existingLf.replace(/\n+$/, "");
      nextLf = `${trimmedEnd}\n\n${renderedBlock}\n`;
    }
  }

  const unchanged = parsed.exists && normalizeLf(parsed.raw) === nextLf;
  const nextContent =
    parsed.eol === "\r\n" ? nextLf.replace(/\n/g, "\r\n") : nextLf;

  return { nextContent, renderedBlock, unchanged };
}

function removeManagedBlockContent(parsed: ParsedTargetFile): {
  nextContent: string;
  unchanged: boolean;
} {
  if (parsed.malformedBlockError) {
    throw new DoctorGitignoreBlockError(
      "MALFORMED_MANAGED_BLOCK",
      parsed.malformedBlockError,
    );
  }
  if (!parsed.exists || !parsed.managedBlockPresent) {
    return { nextContent: parsed.raw, unchanged: true };
  }

  const beforeText = parsed.lines
    .slice(0, parsed.beginLine)
    .join("\n")
    .replace(/\n+$/, "");
  const afterText = parsed.lines
    .slice(parsed.endLine + 1)
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");

  let nextLf = "";
  if (beforeText && afterText) {
    nextLf = `${beforeText}\n\n${afterText}\n`;
  } else if (beforeText) {
    nextLf = `${beforeText}\n`;
  } else if (afterText) {
    nextLf = `${afterText}\n`;
  }

  const nextContent =
    parsed.eol === "\r\n" ? nextLf.replace(/\n/g, "\r\n") : nextLf;
  return { nextContent, unchanged: false };
}

function isRuleCoveringPattern(
  pattern: string,
  externalLines: ReadonlyArray<{ line: string; target: DoctorGitignoreTarget }>,
  gitSubdirPrefix: string,
): boolean {
  const pBare = pattern.replace(/\/+$/, "");
  for (const { line, target } of externalLines) {
    let norm = line.trim();
    if (!norm || norm.startsWith("#") || norm.startsWith("!")) continue;
    if (target === "exclude" && gitSubdirPrefix) {
      const rootedPrefix = `/${gitSubdirPrefix}/`;
      const barePrefix = `${gitSubdirPrefix}/`;
      if (norm.startsWith(rootedPrefix)) {
        norm = norm.slice(rootedPrefix.length);
      } else if (norm.startsWith(barePrefix)) {
        norm = norm.slice(barePrefix.length);
      }
    }
    if (norm.startsWith("/")) {
      norm = norm.slice(1);
    }
    const ruleBare = norm.replace(/\/+$/, "");
    if (!ruleBare) continue;
    if (ruleBare === pBare) return true;
    if (pBare.startsWith(`${ruleBare}/`)) return true;
  }
  return false;
}

function discoverAntigravityPluginDirs(
  root: string,
  projectId: string | null,
  manifest: TeamManifest | null,
  installManifest: InstallManifest | null,
  warnings: string[],
): string[] {
  const dirs = new Set<string>();
  const expectedDir = projectId ? getAntigravityPluginRelDir(projectId) : null;

  if (expectedDir) {
    const absExpected = path.join(root, expectedDir);
    const hasManifestEntry = Boolean(
      installManifest &&
        Object.keys(installManifest.entries).some((k) =>
          k.startsWith(`${expectedDir}/`),
        ),
    );
    const enabledInManifest = Boolean(
      manifest?.targets.includes("antigravity"),
    );
    if (
      enabledInManifest ||
      hasManifestEntry ||
      lstatSyncSafe(absExpected) !== null
    ) {
      dirs.add(expectedDir);
    }
  }

  const pluginsBaseAbs = path.join(root, ".agents", "plugins");
  if (lstatSyncSafe(pluginsBaseAbs) !== null) {
    if (isSymlinkEscapingBase(root, pluginsBaseAbs)) {
      warnings.push("Skipping escaping symlink at .agents/plugins.");
    } else {
      try {
        const dirents = fs.readdirSync(pluginsBaseAbs, { withFileTypes: true });
        for (const d of dirents) {
          if (!d.name.endsWith("-team")) continue;
          const relDir = `.agents/plugins/${d.name}`;
          const absDir = path.join(root, relDir);
          if (isSymlinkEscapingBase(root, absDir)) {
            warnings.push(`Skipping escaping symlink at ${relDir}.`);
            continue;
          }
          let isDir = false;
          try {
            isDir = fs.statSync(absDir).isDirectory();
          } catch {
            continue;
          }
          if (!isDir) continue;

          if (relDir === expectedDir) {
            dirs.add(relDir);
            continue;
          }

          let matchesStudio = false;
          const rulesPath = path.join(absDir, "rules", "AGENTS.md");
          if (
            fs.existsSync(rulesPath) &&
            !isSymlinkEscapingBase(root, rulesPath)
          ) {
            try {
              if (
                fs
                  .readFileSync(rulesPath, "utf8")
                  .includes(GENERATED_MARKER_PREFIX)
              ) {
                matchesStudio = true;
              }
            } catch {
              // Ignore unreadable file
            }
          }
          if (!matchesStudio) {
            const pluginJsonPath = path.join(absDir, "plugin.json");
            if (
              fs.existsSync(pluginJsonPath) &&
              !isSymlinkEscapingBase(root, pluginJsonPath)
            ) {
              try {
                const parsed = JSON.parse(
                  fs.readFileSync(pluginJsonPath, "utf8"),
                ) as Record<string, unknown>;
                if (
                  typeof parsed.description === "string" &&
                  parsed.description.toLowerCase().includes("agent-studio")
                ) {
                  matchesStudio = true;
                }
              } catch {
                // Ignore malformed JSON
              }
            }
          }
          if (matchesStudio) {
            dirs.add(relDir);
          }
        }
      } catch {
        // Ignore unreadable .agents/plugins
      }
    }
  }

  return [...dirs].sort(cmpLex);
}

function queryTrackedGitPaths(
  root: string,
  entries: DoctorGitignoreEntry[],
  git: DoctorGitignoreGitInfo,
  warnings: string[],
): void {
  if (!git.gitAvailable || !git.isGitRepo || entries.length === 0) return;

  const pathspecs = [
    ...new Set(entries.map((e) => e.pattern.replace(/\/+$/, ""))),
  ].filter(Boolean);
  const allTracked = new Set<string>();

  for (let i = 0; i < pathspecs.length; i += 80) {
    const chunk = pathspecs.slice(i, i + 80);
    try {
      const buf = execFileSync("git", ["ls-files", "-z", "--", ...chunk], {
        cwd: root,
        encoding: "buffer",
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const decoded = buf.toString("utf8");
      for (const rawPath of decoded.split("\0")) {
        if (!rawPath) continue;
        allTracked.add(rawPath.replace(/\\/g, "/"));
      }
    } catch (err) {
      warnings.push(
        `Unable to inspect git tracked status for ignore candidates (${err instanceof Error ? err.message : String(err)}).`,
      );
      break;
    }
  }

  if (allTracked.size === 0) return;
  const sortedTracked = [...allTracked].sort(cmpLex);

  for (const entry of entries) {
    const bare = entry.pattern.replace(/\/+$/, "");
    const matched = sortedTracked.filter(
      (p) => p === bare || (entry.isDirectory && p.startsWith(`${bare}/`)),
    );
    entry.trackedPaths = matched;
    entry.tracked = matched.length > 0;
  }
}

export function quoteGitArg(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) {
    return arg;
  }
  const escaped = arg
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
  return `"${escaped}"`;
}

export function buildGitRmCachedCommand(
  entries: ReadonlyArray<
    Pick<DoctorGitignoreEntry, "pattern" | "isDirectory" | "tracked">
  >,
): string | null {
  const tracked = entries.filter((e) => e.tracked);
  if (tracked.length === 0) return null;

  const targets: string[] = [];
  const seen = new Set<string>();
  let needsRecursive = false;
  for (const entry of tracked) {
    const bare = entry.pattern.replace(/\/+$/, "");
    if (!bare || seen.has(bare)) continue;
    seen.add(bare);
    targets.push(bare);
    if (entry.isDirectory) {
      needsRecursive = true;
    }
  }

  if (targets.length === 0) return null;
  return `git rm --cached${needsRecursive ? " -r" : ""} -- ${targets.map(quoteGitArg).join(" ")}`;
}

interface DiscoveredCandidate {
  pattern: string;
  category: DoctorGitignoreCategory;
  recommended: boolean;
  selectedByDefault: boolean;
  exists: boolean;
  isDirectory: boolean;
  ide: IdeTarget | "shared" | "workspace";
  reason: string;
  warning?: string;
}

function discoverWorkspaceCandidates(
  root: string,
  warnings: string[],
): {
  candidates: DiscoveredCandidate[];
  manifest: TeamManifest | null;
} {
  let installManifest: InstallManifest | null = null;
  try {
    installManifest = readInstallManifestSync(root);
  } catch {
    installManifest = null;
  }

  let manifest: TeamManifest | null = null;
  try {
    manifest = loadTeamManifest(root);
  } catch {
    manifest = null;
  }

  let projectId: string | null =
    manifest?.project.id ?? installManifest?.projectId ?? null;
  if (!projectId) {
    try {
      const reg = loadRegistry();
      const normRoot = normalizeComparePath(root);
      const match = Object.values(reg.projects).find(
        (p) => normalizeComparePath(p.root) === normRoot,
      );
      projectId = match?.id ?? null;
    } catch {
      projectId = null;
    }
  }

  let plannedFiles: ExpectedFile[] = [];
  if (manifest) {
    try {
      const wsInspect = inspectModelIndexLayerSync(
        getWorkspaceModelIndexPath(root),
      );
      const deterministicModelIndex = mergeModelIndexLayers(
        null,
        wsInspect.valid ? wsInspect.data : null,
      );
      plannedFiles = planCompiledFiles(root, {
        manifest,
        modelIndex: deterministicModelIndex,
      }).files;
    } catch {
      plannedFiles = [];
    }
  }

  const plannedByPath = new Map<string, ExpectedFile>();
  for (const pf of plannedFiles) {
    plannedByPath.set(pf.relPath.replace(/\\/g, "/"), pf);
  }

  const candidateMap = new Map<string, DiscoveredCandidate>();
  const addCandidate = (item: DiscoveredCandidate): void => {
    const existing = candidateMap.get(item.pattern);
    if (
      !existing ||
      CATEGORY_ORDER[item.category] < CATEGORY_ORDER[existing.category]
    ) {
      candidateMap.set(item.pattern, item);
    }
  };

  const pathExistsOnDisk = (relPath: string): boolean => {
    const abs = path.join(root, relPath);
    return lstatSyncSafe(abs) !== null;
  };

  const workspaceConfigured =
    manifest !== null ||
    installManifest !== null ||
    pathExistsOnDisk(".agent-team") ||
    pathExistsOnDisk(".agent-studio") ||
    pathExistsOnDisk("pipeline/board.json");

  // 1. Exclusive workspace canonical & runtime entries
  if (manifest !== null || pathExistsOnDisk(".agent-team")) {
    addCandidate({
      pattern: ".agent-team/",
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(".agent-team"),
      isDirectory: true,
      ide: "workspace",
      reason:
        "Canonical Agent Studio team manifest, role prompts, skills, and install metadata.",
    });
  }

  if (workspaceConfigured) {
    addCandidate({
      pattern: ".agent-studio/",
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(".agent-studio"),
      isDirectory: true,
      ide: "workspace",
      reason:
        "Local Agent Studio runtime telemetry, logs, and temporary install state.",
    });

    let boardRel = "pipeline/board.json";
    try {
      boardRel = assertSafeRelativeKey(
        manifest?.workflow.boardPath ?? "pipeline/board.json",
      );
    } catch {
      boardRel = "pipeline/board.json";
    }
    if (
      !boardRel.startsWith(".agent-team/") &&
      !boardRel.startsWith(".agent-studio/")
    ) {
      addCandidate({
        pattern: boardRel,
        category: "exclusive",
        recommended: true,
        selectedByDefault: true,
        exists: pathExistsOnDisk(boardRel),
        isDirectory: false,
        ide: "workspace",
        reason: "Local Agile board state file.",
      });
      const boardLockRel = `${boardRel}.lock`;
      addCandidate({
        pattern: boardLockRel,
        category: "exclusive",
        recommended: true,
        selectedByDefault: true,
        exists: pathExistsOnDisk(boardLockRel),
        isDirectory: false,
        ide: "workspace",
        reason: "Agile board concurrency lockfile.",
      });
    }

    const poolRel = "pipeline/context-pool.json";
    const poolLockRel = "pipeline/context-pool.json.lock";
    addCandidate({
      pattern: poolRel,
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(poolRel),
      isDirectory: false,
      ide: "workspace",
      reason: "Shared worker context pool cache.",
    });
    addCandidate({
      pattern: poolLockRel,
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(poolLockRel),
      isDirectory: false,
      ide: "workspace",
      reason: "Shared worker context pool concurrency lockfile.",
    });
  }

  // 2. Antigravity plugin dir(s)
  for (const agyDir of discoverAntigravityPluginDirs(
    root,
    projectId,
    manifest,
    installManifest,
    warnings,
  )) {
    let norm: string;
    try {
      norm = `${assertSafeRelativeKey(agyDir)}/`;
    } catch {
      warnings.push(`Skipping unsafe Antigravity plugin directory path: ${agyDir}`);
      continue;
    }
    addCandidate({
      pattern: norm,
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(agyDir),
      isDirectory: true,
      ide: "antigravity",
      reason: "Generated Antigravity team plugin directory.",
    });
  }

  // 3. Copilot hooks config
  const copilotHookRel = ".github/hooks/agent-studio.json";
  if (
    manifest?.targets.includes("copilot-vscode") ||
    pathExistsOnDisk(copilotHookRel)
  ) {
    addCandidate({
      pattern: copilotHookRel,
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(copilotHookRel),
      isDirectory: false,
      ide: "copilot-vscode",
      reason: "Generated GitHub Copilot telemetry hook configuration.",
    });
  }

  // 4. Exact IDE-specific generated files (.claude/* and .github/*)
  const compiledRelPaths = new Map<string, "claude-code" | "copilot-vscode">();

  for (const pf of plannedFiles) {
    if (pf.kind !== "generated") continue;
    let norm: string;
    try {
      norm = assertSafeRelativeKey(pf.relPath);
    } catch {
      continue;
    }
    if (norm === copilotHookRel) continue;
    if (norm.startsWith(".claude/")) {
      compiledRelPaths.set(norm, "claude-code");
    } else if (norm.startsWith(".github/")) {
      compiledRelPaths.set(norm, "copilot-vscode");
    }
  }

  if (installManifest) {
    for (const [relKey, entry] of Object.entries(installManifest.entries)) {
      if (entry.ownership !== "created-by-agent-studio") continue;
      let norm: string;
      try {
        norm = assertSafeRelativeKey(relKey);
      } catch {
        continue;
      }
      if (
        norm.startsWith(".claude/agents/") ||
        norm.startsWith(".claude/skills/")
      ) {
        compiledRelPaths.set(norm, "claude-code");
      } else if (
        norm.startsWith(".github/agents/") ||
        norm.startsWith(".github/skills/") ||
        norm.startsWith(".github/prompts/")
      ) {
        compiledRelPaths.set(norm, "copilot-vscode");
      }
    }
  }

  for (const scan of IDE_COMPILED_SCAN_DIRS) {
    const walked = listWorkspaceFilesSafe(root, scan.relDir);
    for (const esc of walked.escapingSymlinks) {
      warnings.push(`Skipped escaping symlink during artifact scan: ${esc}`);
    }
    for (const fileRel of walked.files) {
      if (!fileRel.endsWith(".md")) continue;
      const abs = path.join(root, fileRel);
      try {
        const raw = fs.readFileSync(abs, "utf8");
        if (raw.includes(GENERATED_MARKER_PREFIX)) {
          compiledRelPaths.set(assertSafeRelativeKey(fileRel), scan.ide);
        }
      } catch {
        // Ignore unreadable file
      }
    }
  }

  for (const [relPath, ide] of compiledRelPaths.entries()) {
    addCandidate({
      pattern: relPath,
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: pathExistsOnDisk(relPath),
      isDirectory: false,
      ide,
      reason: `Agent Studio compiled ${ide === "claude-code" ? "Claude Code" : "Copilot"} artifact.`,
    });
  }

  // 5. Smart classification of shared / merged files
  const preExistingSet = new Set(installManifest?.preExistingAiArtifacts ?? []);
  for (const cand of SHARED_CANDIDATES) {
    const relPath = cand.pattern;
    const absPath = path.join(root, relPath);
    const exists = pathExistsOnDisk(relPath);
    const inPlanned = plannedByPath.has(relPath);
    if (!exists && !inPlanned) continue;

    if (!exists) {
      addCandidate({
        pattern: relPath,
        category: "shared_owned",
        recommended: true,
        selectedByDefault: true,
        exists: false,
        isDirectory: false,
        ide: cand.ide,
        reason: "Will be created solely for Agent Studio on next sync.",
      });
      continue;
    }

    if (isSymlinkEscapingBase(root, absPath)) {
      addCandidate({
        pattern: relPath,
        category: "shared_mixed",
        recommended: false,
        selectedByDefault: false,
        exists: true,
        isDirectory: false,
        ide: cand.ide,
        reason: "Shared configuration symlink escapes workspace root.",
        warning: "Symlink escapes workspace root; inspect manually.",
      });
      continue;
    }

    const installEntry = installManifest?.entries[relPath];
    const wasPreExisting =
      preExistingSet.has(relPath) ||
      installEntry?.ownership === "preserved-preexisting" ||
      installEntry?.ownership === "forced-over-preexisting";

    let raw = "";
    try {
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      addCandidate({
        pattern: relPath,
        category: "shared_mixed",
        recommended: false,
        selectedByDefault: false,
        exists: true,
        isDirectory: false,
        ide: cand.ide,
        reason: "Unreadable shared configuration file.",
        warning: "File could not be read; inspect manually before ignoring.",
      });
      continue;
    }

    const analysis = analyzeMergedWorkspaceFile(relPath, raw);
    if (analysis.action === "delete" && !wasPreExisting) {
      addCandidate({
        pattern: relPath,
        category: "shared_owned",
        recommended: true,
        selectedByDefault: true,
        exists: true,
        isDirectory: false,
        ide: cand.ide,
        reason: analysis.reason,
      });
      continue;
    }

    let warning: string;
    if (analysis.action === "unmerge") {
      warning =
        "Contains non-Agent-Studio content alongside Agent Studio config; ignoring it would hide shared team configuration.";
    } else if (analysis.action === "preserve") {
      warning =
        "No Agent Studio managed markers detected; appears user-authored.";
    } else if (analysis.action === "manual-review") {
      warning =
        "Malformed markers or JSON detected; review manually before ignoring.";
    } else {
      warning =
        "File existed prior to Agent Studio installation; leaving unchecked to protect pre-existing config.";
    }

    addCandidate({
      pattern: relPath,
      category: "shared_mixed",
      recommended: false,
      selectedByDefault: false,
      exists: true,
      isDirectory: false,
      ide: cand.ide,
      reason: analysis.reason,
      warning,
    });
  }

  // 6. Optional docs (unchecked by default)
  const rawMockupDirs =
    manifest?.project.mockupsDirs && manifest.project.mockupsDirs.length > 0
      ? manifest.project.mockupsDirs
      : ["docs/mockups"];
  const optionalDirSet = new Set<string>();
  for (const dir of rawMockupDirs) {
    try {
      optionalDirSet.add(`${assertSafeRelativeKey(dir)}/`);
    } catch {
      // Skip invalid mockup dir
    }
  }
  optionalDirSet.add("docs/sprints/");

  for (const optPattern of [...optionalDirSet].sort(cmpLex)) {
    const bare = optPattern.replace(/\/+$/, "");
    addCandidate({
      pattern: optPattern,
      category: "optional_docs",
      recommended: false,
      selectedByDefault: false,
      exists: pathExistsOnDisk(bare),
      isDirectory: true,
      ide: "workspace",
      reason:
        optPattern === "docs/sprints/"
          ? "Optional generated sprint retrospectives and reports directory."
          : "Optional UI/UX mockups and feedback directory.",
    });
  }

  const candidates = [...candidateMap.values()].sort((a, b) => {
    const catDiff = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category];
    if (catDiff !== 0) return catDiff;
    return cmpLex(a.pattern, b.pattern);
  });

  return { candidates, manifest };
}

interface BuiltGitignoreState {
  report: DoctorGitignoreReport;
  gitInternal: InternalGitInfo;
  gitignorePath: string;
  parsedGitignore: ParsedTargetFile;
  parsedExclude: ParsedTargetFile;
}

function buildInternalState(projectRoot: string): BuiltGitignoreState {
  const root = path.resolve(projectRoot);
  const warnings: string[] = [];
  const gitInternal = inspectGitRepositorySync(root);

  if (!gitInternal.gitAvailable && gitInternal.isGitRepo) {
    warnings.push(
      "Git CLI was not found on PATH; tracked-file detection is unavailable.",
    );
  }

  const gitignorePath = path.join(root, ".gitignore");
  const gitignoreIsSymlink = Boolean(
    lstatSyncSafe(gitignorePath)?.isSymbolicLink(),
  );
  const gitignoreSymlinkEscapes = isSymlinkEscapingBase(root, gitignorePath);
  const gitignoreSymlinkBlocked = gitignoreIsSymlink || gitignoreSymlinkEscapes;
  if (gitignoreSymlinkBlocked) {
    warnings.push("Refusing to read or modify symlinked .gitignore.");
  }

  const parsedGitignore = gitignoreSymlinkBlocked
    ? {
        exists: true,
        raw: "",
        eol: "\n" as const,
        lines: [],
        managedBlockPresent: false,
        beginLine: -1,
        endLine: -1,
        malformedBlockError: gitignoreSymlinkEscapes
          ? "Symlink at .gitignore escapes workspace root."
          : "Refusing to read or modify symlinked .gitignore.",
        managedPatterns: [],
        externalLines: [],
      }
    : parseTargetFile(gitignorePath, "gitignore", "");

  const excludeSymlinkBlocked = Boolean(
    gitInternal.excludePath &&
      lstatSyncSafe(gitInternal.excludePath)?.isSymbolicLink(),
  );
  if (excludeSymlinkBlocked) {
    warnings.push(
      `Refusing to read or modify symlinked ${gitInternal.excludeRelDisplay}.`,
    );
  }

  const parsedExclude = excludeSymlinkBlocked
    ? {
        exists: true,
        raw: "",
        eol: "\n" as const,
        lines: [],
        managedBlockPresent: false,
        beginLine: -1,
        endLine: -1,
        malformedBlockError:
          gitInternal.excludeDisabledReason ??
          `Refusing to read or modify symlinked ${gitInternal.excludeRelDisplay}.`,
        managedPatterns: [],
        externalLines: [],
      }
    : !gitInternal.excludeAvailable
      ? {
          exists: false,
          raw: "",
          eol: "\n" as const,
          lines: [],
          managedBlockPresent: false,
          beginLine: -1,
          endLine: -1,
          managedPatterns: [],
          externalLines: [],
        }
      : parseTargetFile(
          gitInternal.excludePath,
          "exclude",
          gitInternal.gitSubdirPrefix ?? "",
        );

  if (parsedGitignore.malformedBlockError) {
    warnings.push(`.gitignore: ${parsedGitignore.malformedBlockError}`);
  }
  if (parsedExclude.malformedBlockError) {
    warnings.push(
      `${gitInternal.excludeRelDisplay}: ${parsedExclude.malformedBlockError}`,
    );
  }

  const activeTarget: DoctorGitignoreTarget | null =
    parsedGitignore.managedBlockPresent
      ? "gitignore"
      : parsedExclude.managedBlockPresent
        ? "exclude"
        : null;

  if (
    parsedGitignore.managedBlockPresent &&
    parsedExclude.managedBlockPresent
  ) {
    warnings.push(
      `Doctor managed blocks exist in both .gitignore and ${gitInternal.excludeRelDisplay}; consider removing one.`,
    );
  }

  const activeManagedSet = new Set<string>([
    ...parsedGitignore.managedPatterns,
    ...parsedExclude.managedPatterns,
  ]);

  const externalRules: Array<{ line: string; target: DoctorGitignoreTarget }> = [
    ...parsedGitignore.externalLines.map((line) => ({
      line,
      target: "gitignore" as const,
    })),
    ...parsedExclude.externalLines.map((line) => ({
      line,
      target: "exclude" as const,
    })),
  ];

  const { candidates } = discoverWorkspaceCandidates(root, warnings);
  const entries: DoctorGitignoreEntry[] = candidates.map((cand) => ({
    ...cand,
    inManagedBlock: activeManagedSet.has(cand.pattern),
    coveredByExistingRule: isRuleCoveringPattern(
      cand.pattern,
      externalRules,
      gitInternal.gitSubdirPrefix ?? "",
    ),
    tracked: false,
    trackedPaths: [],
  }));

  queryTrackedGitPaths(root, entries, gitInternal, warnings);

  const recommendedEntries = entries.filter((e) => e.recommended);
  let status: DoctorGitignoreStatus;
  if (activeTarget === null) {
    status = "not_configured";
  } else if (
    recommendedEntries.every(
      (e) => e.inManagedBlock || e.coveredByExistingRule,
    )
  ) {
    status = "isolated";
  } else {
    status = "partial";
  }

  const relevantForTracked =
    activeTarget !== null
      ? entries.filter((e) => e.inManagedBlock)
      : recommendedEntries;
  const trackedSet = new Set<string>();
  for (const e of relevantForTracked) {
    for (const p of e.trackedPaths) {
      trackedSet.add(p);
    }
  }
  const trackedPaths = [...trackedSet].sort(cmpLex);
  const hasTrackedFiles = trackedPaths.length > 0;
  const remediationCommand = buildGitRmCachedCommand(relevantForTracked);

  const { excludePath: _omitExcludePath, ...publicGit } = gitInternal;

  const report: DoctorGitignoreReport = {
    projectRoot: root,
    status,
    activeTarget,
    git: publicGit,
    targets: {
      gitignore: {
        target: "gitignore",
        exists: parsedGitignore.exists,
        managedBlockPresent: parsedGitignore.managedBlockPresent,
        ...(parsedGitignore.malformedBlockError
          ? { malformedBlockError: parsedGitignore.malformedBlockError }
          : {}),
        managedPatterns: parsedGitignore.managedPatterns,
      },
      exclude: {
        target: "exclude",
        exists: parsedExclude.exists,
        managedBlockPresent: parsedExclude.managedBlockPresent,
        ...(parsedExclude.malformedBlockError
          ? { malformedBlockError: parsedExclude.malformedBlockError }
          : {}),
        managedPatterns: parsedExclude.managedPatterns,
      },
    },
    entries,
    trackedPaths,
    hasTrackedFiles,
    remediationCommand,
    warnings,
  };

  return {
    report,
    gitInternal,
    gitignorePath,
    parsedGitignore,
    parsedExclude,
  };
}

function computePlanHash(
  state: BuiltGitignoreState,
  target: DoctorGitignoreTarget,
): string {
  const parsed =
    target === "gitignore" ? state.parsedGitignore : state.parsedExclude;
  const targetContentSha = parsed.exists
    ? sha256Hex(parsed.raw)
    : "<missing>";
  return sha256Hex(
    JSON.stringify({
      target,
      targetContentSha,
      gitSubdirPrefix: state.gitInternal.gitSubdirPrefix ?? "",
      entries: state.report.entries.map((e) => ({
        pattern: e.pattern,
        category: e.category,
        exists: e.exists,
        inManagedBlock: e.inManagedBlock,
        coveredByExistingRule: e.coveredByExistingRule,
      })),
    }),
  );
}

function resolveSelectedPatterns(
  entries: DoctorGitignoreEntry[],
  options: {
    patterns?: string[];
    includeDocs?: boolean;
    includeShared?: boolean;
  },
): string[] {
  if (options.patterns !== undefined) {
    const orderByPattern = new Map<string, number>();
    entries.forEach((e, idx) => orderByPattern.set(e.pattern, idx));
    const seen = new Set<string>();
    const validated: string[] = [];
    for (const raw of options.patterns) {
      const norm = assertSafeGitignorePattern(raw);
      if (!seen.has(norm)) {
        seen.add(norm);
        validated.push(norm);
      }
    }
    return validated.sort((a, b) => {
      const idxA = orderByPattern.get(a);
      const idxB = orderByPattern.get(b);
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
      if (idxA !== undefined) return -1;
      if (idxB !== undefined) return 1;
      return cmpLex(a, b);
    });
  }

  return entries
    .filter((e) => {
      if (e.selectedByDefault) return true;
      if (options.includeDocs && e.category === "optional_docs") return true;
      if (options.includeShared && e.category === "shared_mixed") return true;
      return false;
    })
    .map((e) => e.pattern);
}

function assertWritableTarget(
  state: BuiltGitignoreState,
  target: DoctorGitignoreTarget,
): string {
  if (target === "gitignore") {
    const st = lstatSyncSafe(state.gitignorePath);
    if (st?.isSymbolicLink()) {
      throw new DoctorGitignoreValidationError(
        "SYMLINK_BLOCKED",
        "Refusing to write to symlinked .gitignore.",
      );
    }
    assertContainedPath(
      state.report.projectRoot,
      ".gitignore",
      ".gitignore target",
    );
    return state.gitignorePath;
  }

  if (!state.gitInternal.isGitRepo) {
    throw new DoctorGitignoreValidationError(
      "NOT_A_GIT_REPO",
      state.gitInternal.excludeDisabledReason ??
        "Workspace is not inside a Git repository.",
    );
  }
  if (!state.gitInternal.excludeAvailable || !state.gitInternal.excludePath) {
    throw new DoctorGitignoreValidationError(
      "SYMLINK_BLOCKED",
      state.gitInternal.excludeDisabledReason ??
        `Cannot write ${state.gitInternal.excludeRelDisplay}.`,
    );
  }
  return state.gitInternal.excludePath;
}

export function buildDoctorGitignoreReport(
  projectRoot: string,
): DoctorGitignoreReport {
  const root = path.resolve(projectRoot);
  return buildInternalState(root).report;
}

export function previewDoctorGitignore(
  projectRoot: string,
  options?: {
    target?: DoctorGitignoreTarget;
    patterns?: string[];
    includeDocs?: boolean;
    includeShared?: boolean;
  },
): DoctorGitignorePreview {
  const root = assertSafeWorkspaceProjectRoot(projectRoot);
  const target: DoctorGitignoreTarget = options?.target ?? "gitignore";
  const state = buildInternalState(root);
  const parsed =
    target === "gitignore" ? state.parsedGitignore : state.parsedExclude;
  const targetDisplayPath =
    target === "gitignore"
      ? ".gitignore"
      : state.gitInternal.excludeRelDisplay;
  const planHash = computePlanHash(state, target);

  const selectedPatterns = resolveSelectedPatterns(state.report.entries, {
    patterns: options?.patterns,
    includeDocs: options?.includeDocs,
    includeShared: options?.includeShared,
  });

  const selectedSet = new Set(selectedPatterns);
  const selectedEntries = state.report.entries.filter((e) =>
    selectedSet.has(e.pattern),
  );
  const trackedSet = new Set<string>();
  for (const entry of selectedEntries) {
    for (const tp of entry.trackedPaths) {
      trackedSet.add(tp);
    }
  }
  const trackedPaths = [...trackedSet].sort(cmpLex);
  const remediationCommand = buildGitRmCachedCommand(selectedEntries);
  const warnings = [...state.report.warnings];

  const hasSharedMixed = selectedEntries.some(
    (e) => e.category === "shared_mixed",
  );
  if (hasSharedMixed) {
    warnings.push(
      "Selection includes shared_mixed file(s) containing non-Agent-Studio configuration.",
    );
  }

  const subdirPrefix =
    target === "exclude" ? (state.gitInternal.gitSubdirPrefix ?? "") : "";
  const renderedBlock =
    selectedPatterns.length > 0
      ? renderManagedBlockLines(selectedPatterns, target, subdirPrefix).join(
          "\n",
        )
      : "";

  let canApply = true;
  let blockedReason: string | undefined;
  let action: DoctorGitignorePreview["action"] = "update";

  if (target === "exclude" && !state.gitInternal.excludeAvailable) {
    canApply = false;
    blockedReason =
      state.gitInternal.excludeDisabledReason ??
      "Git exclude target is unavailable.";
    action = "blocked";
  } else if (
    target === "gitignore" &&
    lstatSyncSafe(state.gitignorePath)?.isSymbolicLink()
  ) {
    canApply = false;
    blockedReason = "Refusing to modify symlinked .gitignore.";
    action = "blocked";
  } else if (parsed.malformedBlockError) {
    canApply = false;
    blockedReason = parsed.malformedBlockError;
    action = "blocked";
  } else if (selectedPatterns.length === 0) {
    canApply = false;
    action = parsed.managedBlockPresent ? "remove" : "unchanged";
    blockedReason = "Select at least one pattern to ignore.";
  } else {
    const merged = applyManagedBlockContent(
      parsed,
      selectedPatterns,
      target,
      subdirPrefix,
    );
    if (!parsed.exists) {
      action = "create";
    } else if (merged.unchanged) {
      action = "unchanged";
    } else {
      action = "update";
    }
  }

  return {
    ok: true,
    target,
    targetDisplayPath,
    canApply,
    ...(blockedReason ? { blockedReason } : {}),
    action,
    planHash,
    entries: state.report.entries,
    selectedPatterns,
    managedBlockPresent: parsed.managedBlockPresent,
    currentBlockPatterns: parsed.managedPatterns,
    renderedBlock,
    trackedPaths,
    remediationCommand,
    warnings,
  };
}

export function applyDoctorGitignore(
  projectRoot: string,
  options?: {
    target?: DoctorGitignoreTarget;
    patterns?: string[];
    includeDocs?: boolean;
    includeShared?: boolean;
    expectedPlanHash?: string;
  },
): DoctorGitignoreApplyResult {
  const root = assertSafeWorkspaceProjectRoot(projectRoot);
  const target: DoctorGitignoreTarget = options?.target ?? "gitignore";
  const initialState = buildInternalState(root);
  const targetPath = assertWritableTarget(initialState, target);

  const selectedPatterns = resolveSelectedPatterns(initialState.report.entries, {
    patterns: options?.patterns,
    includeDocs: options?.includeDocs,
    includeShared: options?.includeShared,
  });

  if (selectedPatterns.length === 0) {
    throw new DoctorGitignoreValidationError(
      "INVALID_PATTERN",
      "At least one pattern must be selected to apply gitignore isolation.",
    );
  }

  const targetDisplayPath =
    target === "gitignore"
      ? ".gitignore"
      : initialState.gitInternal.excludeRelDisplay;
  const subdirPrefix =
    target === "exclude"
      ? (initialState.gitInternal.gitSubdirPrefix ?? "")
      : "";

  const writeOutcome = withTempTargetLockSync(targetPath, () => {
    if (options?.expectedPlanHash) {
      const lockedState = buildInternalState(root);
      const currentHash = computePlanHash(lockedState, target);
      if (currentHash !== options.expectedPlanHash) {
        throw new DoctorGitignorePlanStaleError(
          previewDoctorGitignore(root, {
            target,
            patterns: options.patterns,
            includeDocs: options.includeDocs,
            includeShared: options.includeShared,
          }),
        );
      }
    }

    const freshParsed = parseTargetFile(targetPath, target, subdirPrefix);
    const { nextContent, unchanged } = applyManagedBlockContent(
      freshParsed,
      selectedPatterns,
      target,
      subdirPrefix,
    );
    if (unchanged) {
      return { action: "unchanged" as const, changed: false };
    }
    const existed = freshParsed.exists;
    writeTextAtomicSync(targetPath, nextContent);
    return {
      action: existed ? ("updated" as const) : ("created" as const),
      changed: true,
    };
  });

  const selectedSet = new Set(selectedPatterns);
  const selectedEntries = initialState.report.entries.filter((e) =>
    selectedSet.has(e.pattern),
  );
  const trackedSet = new Set<string>();
  for (const entry of selectedEntries) {
    for (const tp of entry.trackedPaths) {
      trackedSet.add(tp);
    }
  }
  const trackedPaths = [...trackedSet].sort(cmpLex);
  const remediationCommand = buildGitRmCachedCommand(selectedEntries);
  const warnings = [...initialState.report.warnings];
  if (selectedEntries.some((e) => e.category === "shared_mixed")) {
    warnings.push(
      "Applied shared_mixed file(s) containing non-Agent-Studio configuration.",
    );
  }

  return {
    ok: true,
    target,
    targetDisplayPath,
    action: writeOutcome.action,
    changed: writeOutcome.changed,
    appliedPatterns: selectedPatterns,
    trackedPaths,
    remediationCommand,
    warnings,
  };
}

export function removeDoctorGitignore(
  projectRoot: string,
  options?: {
    target?: DoctorGitignoreTarget;
    expectedPlanHash?: string;
  },
): DoctorGitignoreRemoveResult {
  const root = assertSafeWorkspaceProjectRoot(projectRoot);
  const target: DoctorGitignoreTarget = options?.target ?? "gitignore";
  const initialState = buildInternalState(root);
  const targetPath = assertWritableTarget(initialState, target);

  const targetDisplayPath =
    target === "gitignore"
      ? ".gitignore"
      : initialState.gitInternal.excludeRelDisplay;
  const subdirPrefix =
    target === "exclude"
      ? (initialState.gitInternal.gitSubdirPrefix ?? "")
      : "";

  const outcome = withTempTargetLockSync(targetPath, () => {
    if (options?.expectedPlanHash) {
      const lockedState = buildInternalState(root);
      const currentHash = computePlanHash(lockedState, target);
      if (currentHash !== options.expectedPlanHash) {
        throw new DoctorGitignorePlanStaleError(
          previewDoctorGitignore(root, { target }),
        );
      }
    }

    const freshParsed = parseTargetFile(targetPath, target, subdirPrefix);
    const removedPatterns = [...freshParsed.managedPatterns];
    const { nextContent, unchanged } = removeManagedBlockContent(freshParsed);
    if (unchanged) {
      return {
        action: "unchanged" as const,
        changed: false,
        removedPatterns: [] as string[],
      };
    }

    if (target === "gitignore" && nextContent.trim().length === 0) {
      fs.unlinkSync(targetPath);
      return {
        action: "deleted_empty" as const,
        changed: true,
        removedPatterns,
      };
    }

    writeTextAtomicSync(targetPath, nextContent);
    return {
      action: "removed" as const,
      changed: true,
      removedPatterns,
    };
  });

  return {
    ok: true,
    target,
    targetDisplayPath,
    action: outcome.action,
    changed: outcome.changed,
    removedPatterns: outcome.removedPatterns,
    warnings: [...initialState.report.warnings],
  };
}
