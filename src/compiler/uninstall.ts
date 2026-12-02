import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getRegistryPath,
  loadRegistry,
  normalizeComparePath,
  unregisterProject,
} from "../board/index.js";
import {
  INSTALL_BACKUPS_DIRNAME,
  INSTALL_MANIFEST_FILENAME,
  assertSafeRelativeKey,
  getInstallBackupsDir,
  getInstallManifestPath,
  readGlobalInstallManifestSync,
  readInstallManifestSync,
  resolveGlobalManifestPath,
  sha256FileBytes,
  type GlobalInstallManifest,
  type InstallManifest,
} from "../schema/install-manifest.js";
import { parseTeamYaml, type IdeTarget, type TeamManifest } from "../schema/team.js";
import {
  UPGRADE_STATE_FILENAME,
  readUpgradeStateSync,
  type UpgradeState,
} from "../schema/upgrade-state.js";
import { getAntigravityPluginRelDir } from "./antigravity.js";
import {
  resolveCopilotHomeDir,
  resolveEffectiveHomeDir,
  resolveVsCodeUserDir,
} from "./global-install.js";
import {
  GENERATED_MARKER_PREFIX,
  HOOK_TAG_NEEDLE,
  MANAGED_BEGIN,
  MANAGED_END,
  extractGeneratedHash,
  isManagedHookEntry,
  normalizeLf,
  sha256Hex,
  verifyGeneratedMarkdownHash,
} from "./merge.js";
import { assertContainedPath } from "./shared.js";

export type UninstallScope = "workspace" | "global" | "both";
export type BoardUninstallHandling = "auto" | "keep" | "delete";

export interface PlanUninstallOptions {
  projectRoot?: string;
  scope?: UninstallScope;
  boardHandling?: BoardUninstallHandling;
  preserveModified?: boolean;
  homeDir?: string;
  vscodeUserDir?: string;
  copilotHomeDir?: string;
}

export interface UninstallPlanItem {
  kind:
    | "delete"
    | "unmerge"
    | "restore"
    | "preserve"
    | "unregister"
    | "rmdir"
    | "manual-review";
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
  planHash: string;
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
  expectedPlanHash?: string;
  confirm: boolean;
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

export class UninstallPlanStaleError extends Error {
  readonly code = "PLAN_STALE";
  readonly plan: UninstallPlan;

  constructor(plan: UninstallPlan) {
    super(
      "Workspace state changed since uninstall preview was generated (planHash mismatch).",
    );
    this.name = "UninstallPlanStaleError";
    this.plan = plan;
  }
}

const MERGED_WORKSPACE_FILES = new Set([
  "CLAUDE.md",
  ".github/copilot-instructions.md",
  ".mcp.json",
  ".vscode/mcp.json",
  ".claude/settings.json",
  ".github/hooks/agent-studio.json",
]);

const KNOWN_SHARED_PRESERVE_ROOT_FILES = ["AGENTS.md", "GEMINI.md"];

const KNOWN_WORKSPACE_WALK_DIRS = [
  ".agent-team",
  ".agents",
  ".claude",
  ".github/agents",
  ".github/skills",
  ".github/prompts",
  ".github/instructions",
  ".github/hooks",
  ".agent-studio",
];

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function resolveRealSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function assertSafeWorkspaceRoot(projectRoot: string): string {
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
    if (cand === path.parse(cand).root) {
      throw new Error(
        `Refusing to uninstall from filesystem root: ${root}`,
      );
    }
    if (homeCandidates.has(normalizeComparePath(cand))) {
      throw new Error(
        `Refusing to run workspace uninstall on user home directory: ${root}`,
      );
    }
  }
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Workspace root does not exist or is not a directory: ${root}`);
  }
  return root;
}

function isSymlinkEscapingBase(baseDir: string, absPath: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      const code = (err as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
    }
    return true;
  }
  if (!st.isSymbolicLink()) return false;
  try {
    const rel = path.relative(baseDir, absPath);
    assertContainedPath(baseDir, rel, "uninstall target");
    return false;
  } catch {
    return true;
  }
}

function listWorkspaceFilesSafe(
  root: string,
  relDir: string,
): { files: string[]; escapingSymlinks: string[]; dirs: string[] } {
  const files: string[] = [];
  const escapingSymlinks: string[] = [];
  const dirs: string[] = [];

  const visit = (curRel: string): void => {
    const abs = path.join(root, curRel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      if (isSymlinkEscapingBase(root, abs)) {
        escapingSymlinks.push(curRel.replace(/\\/g, "/"));
        return;
      }
      try {
        st = fs.statSync(abs);
      } catch {
        escapingSymlinks.push(curRel.replace(/\\/g, "/"));
        return;
      }
    }
    if (!st.isDirectory()) return;

    const normDir = curRel.replace(/\\/g, "/");
    dirs.push(normDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = `${normDir}/${entry.name}`;
      const childAbs = path.join(root, childRel);
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) {
        if (isSymlinkEscapingBase(root, childAbs)) {
          escapingSymlinks.push(childRel);
          continue;
        }
        try {
          childStat = fs.statSync(childAbs);
        } catch {
          escapingSymlinks.push(childRel);
          continue;
        }
      }
      if (childStat.isDirectory()) {
        visit(childRel);
      } else if (childStat.isFile()) {
        files.push(childRel);
      }
    }
  };

  visit(relDir);
  return { files, escapingSymlinks, dirs };
}

type MergeAnalysis =
  | { action: "delete"; reason: string; detail?: string; userModified?: boolean }
  | {
      action: "unmerge";
      nextContent: string;
      reason: string;
      detail?: string;
      userModified?: boolean;
    }
  | { action: "preserve"; reason: string; detail?: string }
  | { action: "manual-review"; reason: string; detail?: string };

function analyzeManagedMarkdownUnmerge(raw: string): MergeAnalysis {
  const normalized = normalizeLf(raw);
  let remaining = normalized;
  let removedBlocks = 0;
  let blockModified = false;

  for (;;) {
    const beginIdx = remaining.indexOf(MANAGED_BEGIN);
    const endIdx = remaining.indexOf(MANAGED_END);

    if (beginIdx === -1 && endIdx === -1) {
      break;
    }
    if (
      (beginIdx !== -1 && endIdx === -1) ||
      (beginIdx === -1 && endIdx !== -1) ||
      endIdx < beginIdx
    ) {
      return {
        action: "manual-review",
        reason:
          "Unclosed or malformed <!-- agent-studio:begin/end --> marker; leaving untouched.",
      };
    }

    const block = remaining.slice(beginIdx, endIdx + MANAGED_END.length);
    if (!verifyGeneratedMarkdownHash(block)) {
      blockModified = true;
    }
    removedBlocks++;
    const before = remaining.slice(0, beginIdx).replace(/\n+$/, "");
    const after = remaining.slice(endIdx + MANAGED_END.length).replace(/^\n+/, "");
    remaining =
      before && after
        ? `${before}\n\n${after}\n`
        : before
          ? `${before}\n`
          : after
            ? `${after}\n`
            : "";
  }

  if (removedBlocks === 0) {
    return {
      action: "preserve",
      reason: "No <!-- agent-studio:begin/end --> managed block present.",
    };
  }

  if (remaining.trim().length === 0) {
    return {
      action: "delete",
      reason: "File contains only Agent Studio managed block.",
      userModified: blockModified || undefined,
    };
  }

  return {
    action: "unmerge",
    nextContent: remaining,
    reason: "Surgically remove <!-- agent-studio:begin/end --> block while preserving user content.",
    detail: "Strips managed block; preserves all surrounding Markdown",
    userModified: blockModified || undefined,
  };
}

function isCopilotOrClaudeStudioHookEntry(entry: unknown): boolean {
  if (isManagedHookEntry(entry)) return true;
  if (
    isPlainObject(entry) &&
    typeof entry.command === "string" &&
    entry.command.includes(HOOK_TAG_NEEDLE)
  ) {
    return true;
  }
  return false;
}

function analyzeJsonUnmerge(relPath: string, raw: string): MergeAnalysis {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      action: "manual-review",
      reason: "Malformed JSON cannot be safely unmerged; leaving untouched.",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      action: "manual-review",
      reason: "Expected JSON object at root; leaving untouched.",
    };
  }

  const clone = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
  let changed = false;
  let detail = "";

  if (relPath === ".mcp.json") {
    if (
      isPlainObject(clone.mcpServers) &&
      Object.prototype.hasOwnProperty.call(clone.mcpServers, "agent-studio")
    ) {
      delete clone.mcpServers["agent-studio"];
      if (Object.keys(clone.mcpServers).length === 0) {
        delete clone.mcpServers;
      }
      changed = true;
      detail = 'Remove mcpServers["agent-studio"]';
    }
    if (!changed) {
      return {
        action: "preserve",
        reason: 'No "agent-studio" MCP entry present.',
      };
    }
    if (Object.keys(clone).length === 0) {
      return {
        action: "delete",
        reason: "File contains only Agent Studio MCP config.",
        detail,
      };
    }
    return {
      action: "unmerge",
      nextContent: JSON.stringify(clone, null, 2) + "\n",
      reason: "Surgically remove Agent Studio MCP entry while preserving other servers.",
      detail,
    };
  }

  if (relPath === ".vscode/mcp.json") {
    if (
      isPlainObject(clone.servers) &&
      Object.prototype.hasOwnProperty.call(clone.servers, "agent-studio")
    ) {
      delete clone.servers["agent-studio"];
      if (Object.keys(clone.servers).length === 0) {
        delete clone.servers;
      }
      changed = true;
      detail = 'Remove servers["agent-studio"]';
    }
    if (
      isPlainObject(clone.mcpServers) &&
      Object.prototype.hasOwnProperty.call(clone.mcpServers, "agent-studio")
    ) {
      delete clone.mcpServers["agent-studio"];
      if (Object.keys(clone.mcpServers).length === 0) {
        delete clone.mcpServers;
      }
      changed = true;
      detail = detail ? `${detail} & mcpServers["agent-studio"]` : 'Remove mcpServers["agent-studio"]';
    }
    if (!changed) {
      return {
        action: "preserve",
        reason: 'No "agent-studio" MCP entry present.',
      };
    }
    if (Object.keys(clone).length === 0) {
      return {
        action: "delete",
        reason: "File contains only legacy Agent Studio VS Code MCP config.",
        detail,
      };
    }
    return {
      action: "unmerge",
      nextContent: JSON.stringify(clone, null, 2) + "\n",
      reason: "Surgically remove Agent Studio server entry while preserving other servers.",
      detail,
    };
  }

  if (relPath === ".claude/settings.json") {
    if (isPlainObject(clone.hooks)) {
      for (const [ev, list] of Object.entries(clone.hooks)) {
        if (!Array.isArray(list)) continue;
        const kept = list.filter((entry) => !isCopilotOrClaudeStudioHookEntry(entry));
        if (kept.length !== list.length) {
          changed = true;
        }
        if (kept.length === 0) {
          delete clone.hooks[ev];
        } else {
          clone.hooks[ev] = kept;
        }
      }
      if (Object.keys(clone.hooks).length === 0) {
        delete clone.hooks;
      }
    }
    if (!changed) {
      return {
        action: "preserve",
        reason: "No Agent Studio hook entries present.",
      };
    }
    if (Object.keys(clone).length === 0) {
      return {
        action: "delete",
        reason: "File contains only Agent Studio Claude hooks.",
        detail: "Remove Agent Studio hooks.*",
      };
    }
    return {
      action: "unmerge",
      nextContent: JSON.stringify(clone, null, 2) + "\n",
      reason: "Surgically remove Agent Studio hooks while preserving permissions & custom settings.",
      detail: "Remove hooks.* containing agent-studio hook-emit",
    };
  }

  if (relPath === ".github/hooks/agent-studio.json") {
    if (isPlainObject(clone.hooks)) {
      for (const [ev, list] of Object.entries(clone.hooks)) {
        if (!Array.isArray(list)) continue;
        const kept = list.filter((entry) => !isCopilotOrClaudeStudioHookEntry(entry));
        if (kept.length !== list.length) {
          changed = true;
        }
        if (kept.length === 0) {
          delete clone.hooks[ev];
        } else {
          clone.hooks[ev] = kept;
        }
      }
      if (Object.keys(clone.hooks).length === 0) {
        delete clone.hooks;
      }
    }
    if (clone.managedBy === "agent-studio") {
      delete clone.managedBy;
      changed = true;
    }
    if (!changed) {
      return {
        action: "preserve",
        reason: "No Agent Studio Copilot hook entries present.",
      };
    }
    const remainingKeys = Object.keys(clone);
    if (
      remainingKeys.length === 0 ||
      (remainingKeys.length === 1 && clone.version === 1)
    ) {
      return {
        action: "delete",
        reason: "File contains only Agent Studio Copilot hooks.",
        detail: "Remove Agent Studio hook config",
      };
    }
    return {
      action: "unmerge",
      nextContent: JSON.stringify(clone, null, 2) + "\n",
      reason: "Surgically remove Agent Studio Copilot hooks while preserving custom hooks.",
      detail: "Remove hooks.* containing agent-studio hook-emit",
    };
  }

  return {
    action: "preserve",
    reason: "Non-Agent-Studio JSON file.",
  };
}

function analyzeMergedWorkspaceFile(relPath: string, raw: string): MergeAnalysis {
  if (relPath === "CLAUDE.md" || relPath === ".github/copilot-instructions.md") {
    return analyzeManagedMarkdownUnmerge(raw);
  }
  return analyzeJsonUnmerge(relPath, raw);
}

function categoryForRelPath(relPath: string): UninstallPlanItem["category"] {
  if (relPath.startsWith(".agent-team/")) return "canonical";
  if (relPath === "CLAUDE.md" || relPath === ".github/copilot-instructions.md") {
    return "instructions";
  }
  if (relPath === ".mcp.json" || relPath === ".vscode/mcp.json" || relPath.endsWith("/mcp_config.json")) {
    return "mcp-config";
  }
  if (relPath === ".claude/settings.json" || relPath.startsWith(".github/hooks/")) {
    return "hooks";
  }
  if (relPath.startsWith(".agent-studio/")) return "runtime";
  if (
    relPath.startsWith(".agents/plugins/") ||
    relPath.startsWith(".claude/agents/") ||
    relPath.startsWith(".claude/skills/") ||
    relPath.startsWith(".github/agents/") ||
    relPath.startsWith(".github/skills/") ||
    relPath.startsWith(".github/prompts/")
  ) {
    return "ide-adapter";
  }
  return "pre-existing-ai";
}

function ideForRelPath(relPath: string): UninstallPlanItem["ide"] {
  if (relPath.startsWith(".agents/")) return "antigravity";
  if (relPath.startsWith(".claude/") || relPath === "CLAUDE.md") return "claude-code";
  if (relPath.startsWith(".github/") || relPath === ".vscode/mcp.json") {
    return "copilot-vscode";
  }
  if (relPath === ".mcp.json") return "shared";
  return undefined;
}

function isStandardCanonicalPath(
  relPath: string,
  manifest: TeamManifest | null,
): boolean {
  if (
    relPath === ".agent-team/team.yaml" ||
    relPath === ".agent-team/model-index.json" ||
    relPath === `.agent-team/${UPGRADE_STATE_FILENAME}` ||
    relPath === `.agent-team/${INSTALL_MANIFEST_FILENAME}` ||
    relPath.startsWith(`.agent-team/${INSTALL_BACKUPS_DIRNAME}/`) ||
    relPath.endsWith(".incoming") ||
    relPath.endsWith(".lock")
  ) {
    return true;
  }
  if (manifest) {
    for (const role of manifest.roster) {
      const promptRel = `.agent-team/${role.promptFile.replace(/\\/g, "/").replace(/^\.agent-team\//, "")}`;
      if (relPath === promptRel) return true;
    }
    for (const skill of manifest.skills) {
      const skillRel = `.agent-team/${skill.replace(/\\/g, "/").replace(/^\.agent-team\//, "")}/SKILL.md`;
      if (relPath === skillRel) return true;
    }
    return false;
  }
  return (
    /^(\.agent-team\/agents\/[^/]+\.md)$/.test(relPath) ||
    /^(\.agent-team\/skills\/[^/]+\/SKILL\.md)$/.test(relPath)
  );
}

function isStandardAntigravityPluginFile(
  relPath: string,
  pluginDir: string,
  rawText?: string,
): boolean {
  if (!relPath.startsWith(`${pluginDir}/`)) return false;
  const sub = relPath.slice(pluginDir.length + 1);
  if (sub === "plugin.json" || sub === "mcp_config.json") {
    return true;
  }
  if (
    sub === "rules/AGENTS.md" ||
    /^agents\/[^/]+\.md$/.test(sub) ||
    /^skills\/[^/]+\/SKILL\.md$/.test(sub)
  ) {
    return rawText ? rawText.includes(GENERATED_MARKER_PREFIX) : true;
  }
  return false;
}

function inspectBoardCounts(boardAbsPath: string): {
  isEmpty: boolean;
  detail: string;
} {
  try {
    const parsed = JSON.parse(fs.readFileSync(boardAbsPath, "utf8")) as {
      items?: unknown[];
      builds?: unknown[];
      testruns?: unknown[];
    };
    const itemsCount = Array.isArray(parsed.items) ? parsed.items.length : 0;
    const buildsCount = Array.isArray(parsed.builds) ? parsed.builds.length : 0;
    const testrunsCount = Array.isArray(parsed.testruns)
      ? parsed.testruns.length
      : 0;
    const isEmpty = itemsCount === 0 && buildsCount === 0 && testrunsCount === 0;
    return {
      isEmpty,
      detail: `${itemsCount} item(s), ${buildsCount} build(s), ${testrunsCount} testrun(s)`,
    };
  } catch {
    return {
      isEmpty: false,
      detail: "Unreadable or custom board JSON",
    };
  }
}

function isAgentStudioOwnedWorkspaceDir(
  relDir: string,
  projectId: string | null,
): boolean {
  if (relDir === ".agent-team" || relDir.startsWith(".agent-team/")) {
    return true;
  }
  if (relDir === ".agent-studio" || relDir.startsWith(".agent-studio/")) {
    return true;
  }
  if (projectId) {
    const pluginDir = getAntigravityPluginRelDir(projectId);
    if (relDir === pluginDir || relDir.startsWith(`${pluginDir}/`)) {
      return true;
    }
  }
  return false;
}

function planWorkspaceUninstall(
  root: string,
  options: PlanUninstallOptions,
): {
  items: UninstallPlanItem[];
  warnings: string[];
  projectId: string | null;
  hasInstallManifest: boolean;
  workspaceConfigured: boolean;
} {
  const items: UninstallPlanItem[] = [];
  const warnings: string[] = [];
  const handledPaths = new Set<string>();
  const boardHandling = options.boardHandling ?? "auto";
  const preserveModified = options.preserveModified === true;

  let installManifest: InstallManifest | null = null;
  let hasInstallManifest = false;
  const manifestPath = getInstallManifestPath(root);
  if (fs.existsSync(manifestPath)) {
    try {
      installManifest = readInstallManifestSync(root);
      hasInstallManifest = installManifest !== null;
    } catch (err) {
      warnings.push(
        `Could not parse .agent-team/.install-manifest.json (${err instanceof Error ? err.message : String(err)}); falling back to conservative legacy classification.`,
      );
    }
  }

  let teamManifest: TeamManifest | null = null;
  const teamYamlPath = path.join(root, ".agent-team", "team.yaml");
  const hasTeamYaml = fs.existsSync(teamYamlPath);
  if (hasTeamYaml) {
    try {
      teamManifest = parseTeamYaml(fs.readFileSync(teamYamlPath, "utf8"));
    } catch (err) {
      warnings.push(
        `Could not parse .agent-team/team.yaml (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  let upgradeState: UpgradeState | null = null;
  try {
    upgradeState = readUpgradeStateSync(root);
  } catch {
    upgradeState = null;
  }

  let regProjects: Array<{
    id: string;
    title: string;
    root: string;
    boardPath: string;
  }> = [];
  let defaultProject: string | undefined;
  try {
    const reg = loadRegistry();
    regProjects = Object.values(reg.projects);
    defaultProject = reg.defaultProject;
  } catch {
    regProjects = [];
  }

  const normRoot = normalizeComparePath(root);
  const matchingRegEntries = regProjects.filter(
    (p) => normalizeComparePath(p.root) === normRoot,
  );

  const projectId =
    teamManifest?.project.id ??
    installManifest?.projectId ??
    matchingRegEntries[0]?.id ??
    null;

  const boardRelPath = assertSafeRelativeKey(
    teamManifest?.workflow.boardPath ??
      matchingRegEntries[0]?.boardPath ??
      "pipeline/board.json",
  );
  const boardAbsPath = path.resolve(root, boardRelPath);
  const workspaceConfigured = Boolean(teamManifest);

  const pushItem = (item: UninstallPlanItem): void => {
    handledPaths.add(item.path);
    items.push(item);
  };

  const preExistingSet = new Set<string>(
    installManifest?.preExistingAiArtifacts ?? [],
  );

  // 1. Always inspect shared merged configs via surgical unmerge first
  for (const mergedRel of MERGED_WORKSPACE_FILES) {
    const absPath = path.join(root, mergedRel);
    if (!fs.existsSync(absPath) && !isSymlinkEscapingBase(root, absPath)) {
      continue;
    }
    if (isSymlinkEscapingBase(root, absPath)) {
      pushItem({
        kind: "manual-review",
        scope: "workspace",
        path: mergedRel,
        absPath,
        category: categoryForRelPath(mergedRel),
        ide: ideForRelPath(mergedRel),
        reason: "Symlink points outside project root or is dangling; leaving untouched.",
      });
      continue;
    }

    const raw = fs.readFileSync(absPath, "utf8");
    const analysis = analyzeMergedWorkspaceFile(mergedRel, raw);
    const wasPreExisting = preExistingSet.has(mergedRel);

    if (analysis.action === "delete") {
      pushItem({
        kind: "delete",
        scope: "workspace",
        path: mergedRel,
        absPath,
        category: categoryForRelPath(mergedRel),
        ide: ideForRelPath(mergedRel),
        reason: analysis.reason,
        ...(analysis.detail ? { detail: analysis.detail } : {}),
        ...(analysis.userModified ? { userModified: true } : {}),
        ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
      });
    } else if (analysis.action === "unmerge") {
      pushItem({
        kind: "unmerge",
        scope: "workspace",
        path: mergedRel,
        absPath,
        category: categoryForRelPath(mergedRel),
        ide: ideForRelPath(mergedRel),
        reason: analysis.reason,
        ...(analysis.detail ? { detail: analysis.detail } : {}),
        ...(analysis.userModified ? { userModified: true } : {}),
        ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
      });
    } else if (analysis.action === "manual-review") {
      pushItem({
        kind: "manual-review",
        scope: "workspace",
        path: mergedRel,
        absPath,
        category: categoryForRelPath(mergedRel),
        ide: ideForRelPath(mergedRel),
        reason: analysis.reason,
        ...(analysis.detail ? { detail: analysis.detail } : {}),
        ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
      });
    } else {
      pushItem({
        kind: "preserve",
        scope: "workspace",
        path: mergedRel,
        absPath,
        category: "pre-existing-ai",
        ide: ideForRelPath(mergedRel),
        reason: analysis.reason,
        ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
      });
    }
  }

  // 2. Agile Board handling (confirmed product decisions)
  if (fs.existsSync(boardAbsPath) || isSymlinkEscapingBase(root, boardAbsPath)) {
    if (isSymlinkEscapingBase(root, boardAbsPath)) {
      pushItem({
        kind: "manual-review",
        scope: "workspace",
        path: boardRelPath,
        absPath: boardAbsPath,
        category: "board",
        reason: "Board file is a symlink escaping project root; leaving untouched.",
      });
    } else {
      const counts = inspectBoardCounts(boardAbsPath);
      if (installManifest && installManifest.boardCreatedByAgentStudio === false) {
        pushItem({
          kind: "preserve",
          scope: "workspace",
          path: boardRelPath,
          absPath: boardAbsPath,
          category: "board",
          reason:
            "Pre-existing Agile Board before Agent Studio init; preserved untouched.",
          detail: counts.detail,
          preExistingAtInstall: true,
        });
      } else if (
        installManifest &&
        installManifest.boardCreatedByAgentStudio === true
      ) {
        if (boardHandling === "keep") {
          pushItem({
            kind: "preserve",
            scope: "workspace",
            path: boardRelPath,
            absPath: boardAbsPath,
            category: "board",
            reason: "Agile Board preserved per --keep-board.",
            detail: counts.detail,
          });
        } else {
          pushItem({
            kind: "delete",
            scope: "workspace",
            path: boardRelPath,
            absPath: boardAbsPath,
            category: "board",
            reason: counts.isEmpty
              ? "Empty Agile Board created by Agent Studio."
              : "Agile Board created by Agent Studio (pass --keep-board to preserve).",
            detail: counts.isEmpty
              ? counts.detail
              : `Non-empty board: ${counts.detail}`,
          });
        }
      } else {
        // Pre-manifest legacy workspace
        if (boardHandling === "keep") {
          pushItem({
            kind: "preserve",
            scope: "workspace",
            path: boardRelPath,
            absPath: boardAbsPath,
            category: "board",
            reason: "Agile Board preserved per --keep-board.",
            detail: counts.detail,
          });
        } else if (boardHandling === "delete") {
          pushItem({
            kind: "delete",
            scope: "workspace",
            path: boardRelPath,
            absPath: boardAbsPath,
            category: "board",
            reason: "Agile Board removed per --delete-board.",
            detail: counts.isEmpty
              ? counts.detail
              : `Non-empty board: ${counts.detail}`,
          });
        } else if (counts.isEmpty) {
          pushItem({
            kind: "delete",
            scope: "workspace",
            path: boardRelPath,
            absPath: boardAbsPath,
            category: "board",
            reason: "Empty Agile Board in pre-manifest workspace.",
            detail: counts.detail,
          });
        } else {
          pushItem({
            kind: "preserve",
            scope: "workspace",
            path: boardRelPath,
            absPath: boardAbsPath,
            category: "board",
            reason:
              "Non-empty Agile Board in pre-manifest workspace preserved by default (pass --delete-board to remove).",
            detail: counts.detail,
          });
        }
      }
    }
  }

  const boardLockRel = `${boardRelPath}.lock`;
  const boardLockAbs = path.resolve(root, boardLockRel);
  if (fs.existsSync(boardLockAbs) && !isSymlinkEscapingBase(root, boardLockAbs)) {
    pushItem({
      kind: "delete",
      scope: "workspace",
      path: boardLockRel,
      absPath: boardLockAbs,
      category: "runtime",
      reason: "Board lock file.",
    });
  }

  // 3. Manifest-backed entries (excluding merged files & board already handled)
  if (installManifest) {
    const backupsDir = getInstallBackupsDir(root);
    for (const entry of Object.values(installManifest.entries)) {
      if (handledPaths.has(entry.relPath)) continue;
      let absPath: string;
      try {
        absPath = assertContainedPath(root, entry.relPath, "install manifest entry");
      } catch {
        pushItem({
          kind: "manual-review",
          scope: "workspace",
          path: entry.relPath,
          absPath: path.resolve(root, entry.relPath),
          category: categoryForRelPath(entry.relPath),
          ide: entry.ide,
          reason: "Path fails containment or symlink safety check; leaving untouched.",
        });
        continue;
      }

      if (!fs.existsSync(absPath)) continue;
      if (isSymlinkEscapingBase(root, absPath)) {
        pushItem({
          kind: "manual-review",
          scope: "workspace",
          path: entry.relPath,
          absPath,
          category: categoryForRelPath(entry.relPath),
          ide: entry.ide,
          reason: "Symlink points outside project root; leaving untouched.",
        });
        continue;
      }

      if (entry.ownership === "forced-over-preexisting") {
        let backupAbs: string | null = null;
        if (entry.backupRelPath) {
          try {
            const candidate = assertContainedPath(
              backupsDir,
              entry.backupRelPath,
              "install backup",
            );
            if (fs.existsSync(candidate)) {
              backupAbs = candidate;
            }
          } catch {
            backupAbs = null;
          }
        }
        if (backupAbs) {
          pushItem({
            kind: "restore",
            scope: "workspace",
            path: entry.relPath,
            absPath,
            category: categoryForRelPath(entry.relPath),
            ide: entry.ide,
            reason: "Restore pre-existing AI file overwritten via --force from backup.",
            detail: `.agent-team/${INSTALL_BACKUPS_DIRNAME}/${entry.backupRelPath}`,
            preExistingAtInstall: true,
          });
        } else {
          pushItem({
            kind: "manual-review",
            scope: "workspace",
            path: entry.relPath,
            absPath,
            category: categoryForRelPath(entry.relPath),
            ide: entry.ide,
            reason:
              "Pre-existing AI file was overwritten with --force without an available backup (>256 KiB); review manually.",
            preExistingAtInstall: true,
          });
        }
        continue;
      }

      if (entry.ownership === "preserved-preexisting") {
        pushItem({
          kind: "preserve",
          scope: "workspace",
          path: entry.relPath,
          absPath,
          category: "pre-existing-ai",
          ide: entry.ide,
          reason: "Pre-existing AI artifact preserved at install time.",
          preExistingAtInstall: true,
        });
        continue;
      }

      // ownership === "created-by-agent-studio"
      const diskBytes = fs.readFileSync(absPath);
      const diskSha = sha256FileBytes(diskBytes);
      let userModified = Boolean(
        entry.lastWrittenSha256 && diskSha !== entry.lastWrittenSha256,
      );
      if (!userModified && entry.relPath.endsWith(".md") && !entry.relPath.startsWith(".agent-team/")) {
        const text = diskBytes.toString("utf8");
        if (extractGeneratedHash(text) !== null && !verifyGeneratedMarkdownHash(text)) {
          userModified = true;
        }
      }

      if (userModified && preserveModified) {
        pushItem({
          kind: "manual-review",
          scope: "workspace",
          path: entry.relPath,
          absPath,
          category: categoryForRelPath(entry.relPath),
          ide: entry.ide,
          reason:
            "Created by Agent Studio but modified after install (preserved per --preserve-modified).",
          userModified: true,
        });
      } else {
        pushItem({
          kind: "delete",
          scope: "workspace",
          path: entry.relPath,
          absPath,
          category: categoryForRelPath(entry.relPath),
          ide: entry.ide,
          reason: userModified
            ? "Created by Agent Studio (modified since install)."
            : "Created by Agent Studio.",
          ...(userModified ? { userModified: true } : {}),
        });
      }
    }
  }

  // 4. Walk known workspace AI dirs & root files for pre-manifest legacy + untracked/pre-existing AI artifacts
  for (const rootFile of KNOWN_SHARED_PRESERVE_ROOT_FILES) {
    if (handledPaths.has(rootFile)) continue;
    const absPath = path.join(root, rootFile);
    if (!fs.existsSync(absPath)) continue;
    pushItem({
      kind: "preserve",
      scope: "workspace",
      path: rootFile,
      absPath,
      category: "pre-existing-ai",
      reason: "User-authored root AI documentation file (never created by Agent Studio init/sync).",
      ...(preExistingSet.has(rootFile) ? { preExistingAtInstall: true } : {}),
    });
  }

  const walkedDirsFound = new Set<string>();
  const pluginDirRel = projectId ? getAntigravityPluginRelDir(projectId) : null;

  for (const dirRel of KNOWN_WORKSPACE_WALK_DIRS) {
    const walked = listWorkspaceFilesSafe(root, dirRel);
    for (const d of walked.dirs) walkedDirsFound.add(d);

    for (const esc of walked.escapingSymlinks) {
      if (handledPaths.has(esc)) continue;
      pushItem({
        kind: "manual-review",
        scope: "workspace",
        path: esc,
        absPath: path.join(root, esc),
        category: categoryForRelPath(esc),
        reason: "Symlink points outside project root or is dangling; leaving untouched.",
      });
    }

    for (const relPath of walked.files) {
      if (handledPaths.has(relPath)) continue;
      const absPath = path.join(root, relPath);
      const wasPreExisting = preExistingSet.has(relPath);

      if (relPath.startsWith(".agent-team/")) {
        if (
          relPath === `.agent-team/${INSTALL_MANIFEST_FILENAME}` ||
          relPath.startsWith(`.agent-team/${INSTALL_BACKUPS_DIRNAME}/`)
        ) {
          pushItem({
            kind: "delete",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "canonical",
            reason: "Agent Studio install provenance / backup metadata.",
          });
          continue;
        }

        const isKnownCanonical = isStandardCanonicalPath(relPath, teamManifest);
        const upKey = relPath.replace(/^\.agent-team\//, "");
        const upRec = upgradeState?.files?.[upKey];
        let userModified = !isKnownCanonical || Boolean(upRec?.customized);
        if (!userModified && upRec && relPath.endsWith(".md")) {
          const diskHash = sha256Hex(fs.readFileSync(absPath, "utf8"));
          if (diskHash !== upRec.stockHash) {
            userModified = true;
          }
        }

        if (userModified && preserveModified) {
          pushItem({
            kind: "manual-review",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "canonical",
            reason: isKnownCanonical
              ? "Canonical .agent-team/ file was customized (preserved per --preserve-modified)."
              : "Unrecognized extra file inside .agent-team/ (preserved per --preserve-modified).",
            userModified: true,
          });
        } else {
          pushItem({
            kind: "delete",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "canonical",
            reason: isKnownCanonical
              ? userModified
                ? "Canonical .agent-team/ file (customized)."
                : "Canonical .agent-team/ file."
              : "Unrecognized extra file inside .agent-team/.",
            ...(userModified ? { userModified: true } : {}),
          });
        }
        continue;
      }

      if (relPath.startsWith(".agent-studio/")) {
        if (relPath === ".agent-studio/telemetry.jsonl" || relPath.endsWith(".lock")) {
          pushItem({
            kind: "delete",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "runtime",
            reason: "Agent Studio local telemetry/runtime artifact.",
          });
        } else {
          pushItem({
            kind: "preserve",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "pre-existing-ai",
            reason: "Unrecognized file in .agent-studio/.",
          });
        }
        continue;
      }

      if (relPath.startsWith(".agents/")) {
        if (pluginDirRel && relPath.startsWith(`${pluginDirRel}/`)) {
          const rawText = relPath.endsWith(".md")
            ? fs.readFileSync(absPath, "utf8")
            : undefined;
          if (isStandardAntigravityPluginFile(relPath, pluginDirRel, rawText)) {
            const hashBad =
              rawText !== undefined &&
              rawText.includes(GENERATED_MARKER_PREFIX) &&
              !verifyGeneratedMarkdownHash(rawText);
            if (hashBad && preserveModified) {
              pushItem({
                kind: "manual-review",
                scope: "workspace",
                path: relPath,
                absPath,
                category: "ide-adapter",
                ide: "antigravity",
                reason:
                  "Compiled Antigravity file was manually modified (preserved per --preserve-modified).",
                userModified: true,
              });
            } else {
              pushItem({
                kind: "delete",
                scope: "workspace",
                path: relPath,
                absPath,
                category: "ide-adapter",
                ide: "antigravity",
                reason: hashBad
                  ? "Compiled Antigravity plugin file (manually modified)."
                  : "Compiled Antigravity plugin file.",
                ...(hashBad ? { userModified: true } : {}),
              });
            }
          } else {
            pushItem({
              kind: "manual-review",
              scope: "workspace",
              path: relPath,
              absPath,
              category: "ide-adapter",
              ide: "antigravity",
              reason:
                "Unrecognized extra file inside Antigravity team plugin directory; preserving for manual review.",
            });
          }
        } else {
          pushItem({
            kind: "preserve",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "pre-existing-ai",
            ide: "antigravity",
            reason: "Sibling Antigravity plugin or user .agents/ artifact.",
            ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
          });
        }
        continue;
      }

      // Shared IDE folders (.claude/*, .github/*)
      const isCompiledTargetFolder =
        relPath.startsWith(".claude/agents/") ||
        relPath.startsWith(".claude/skills/") ||
        relPath.startsWith(".github/agents/") ||
        relPath.startsWith(".github/skills/") ||
        relPath.startsWith(".github/prompts/");

      if (isCompiledTargetFolder && relPath.endsWith(".md")) {
        const rawText = fs.readFileSync(absPath, "utf8");
        if (rawText.includes(GENERATED_MARKER_PREFIX)) {
          const validHash = verifyGeneratedMarkdownHash(rawText);
          if (!validHash && preserveModified) {
            pushItem({
              kind: "manual-review",
              scope: "workspace",
              path: relPath,
              absPath,
              category: "ide-adapter",
              ide: ideForRelPath(relPath),
              reason:
                "Generated IDE adapter was manually modified (preserved per --preserve-modified).",
              userModified: true,
            });
          } else {
            pushItem({
              kind: "delete",
              scope: "workspace",
              path: relPath,
              absPath,
              category: "ide-adapter",
              ide: ideForRelPath(relPath),
              reason: validHash
                ? "Compiled Agent Studio IDE adapter file."
                : "Compiled Agent Studio IDE adapter file (SHA-256 marker mismatch / manually modified).",
              ...(!validHash ? { userModified: true } : {}),
            });
          }
        } else {
          pushItem({
            kind: "preserve",
            scope: "workspace",
            path: relPath,
            absPath,
            category: "pre-existing-ai",
            ide: ideForRelPath(relPath),
            reason:
              "Pre-existing or user-authored AI artifact without Agent Studio marker.",
            ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
          });
        }
        continue;
      }

      // Any other file in .claude/ or .github/
      pushItem({
        kind: "preserve",
        scope: "workspace",
        path: relPath,
        absPath,
        category: "pre-existing-ai",
        ide: ideForRelPath(relPath),
        reason: "Non-Agent-Studio file inside shared IDE directory.",
        ...(wasPreExisting ? { preExistingAtInstall: true } : {}),
      });
    }
  }

  // Ensure any remaining preExistingAiArtifacts still on disk are explicitly shown as preserved
  for (const preRel of installManifest?.preExistingAiArtifacts ?? []) {
    if (handledPaths.has(preRel)) continue;
    const absPath = path.join(root, preRel);
    if (!fs.existsSync(absPath)) continue;
    pushItem({
      kind: "preserve",
      scope: "workspace",
      path: preRel,
      absPath,
      category: "pre-existing-ai",
      ide: ideForRelPath(preRel),
      reason: "Pre-existing AI artifact recorded at install time.",
      preExistingAtInstall: true,
    });
  }

  // 5. Registry entry cleanup
  for (const regEntry of matchingRegEntries) {
    const clearsDefault = defaultProject === regEntry.id;
    pushItem({
      kind: "unregister",
      scope: "workspace",
      path: `projects.json#${regEntry.id}`,
      absPath: getRegistryPath(),
      category: "registry",
      reason: clearsDefault
        ? `Unregister "${regEntry.id}" from ~/.agent-studio/projects.json and clear defaultProject.`
        : `Unregister "${regEntry.id}" from ~/.agent-studio/projects.json.`,
    });
  }

  // 6. Safe empty directory cleanup (deepest-first simulation)
  const deletedAbsSet = new Set(
    items.filter((i) => i.kind === "delete").map((i) => normalizeComparePath(i.absPath)),
  );
  const candidateDirs = new Set<string>();
  for (const d of installManifest?.createdDirs ?? []) {
    candidateDirs.add(d);
  }
  for (const d of walkedDirsFound) {
    if (isAgentStudioOwnedWorkspaceDir(d, projectId)) {
      candidateDirs.add(d);
    }
  }
  if (fs.existsSync(path.join(root, ".agent-team", INSTALL_BACKUPS_DIRNAME))) {
    candidateDirs.add(`.agent-team/${INSTALL_BACKUPS_DIRNAME}`);
  }

  const sortedDirsDeepestFirst = [...candidateDirs].sort((a, b) => {
    const depthDiff = b.split("/").length - a.split("/").length;
    if (depthDiff !== 0) return depthDiff;
    return b < a ? -1 : b > a ? 1 : 0;
  });

  const rmdirAbsSet = new Set<string>();
  for (const relDir of sortedDirsDeepestFirst) {
    let absDir: string;
    try {
      absDir = assertContainedPath(root, relDir, "rmdir target");
    } catch {
      continue;
    }
    if (!fs.existsSync(absDir)) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absDir);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;

    let entries: string[];
    try {
      entries = fs.readdirSync(absDir);
    } catch {
      continue;
    }
    const willBeEmpty = entries.every((name) => {
      const childAbs = normalizeComparePath(path.join(absDir, name));
      return deletedAbsSet.has(childAbs) || rmdirAbsSet.has(childAbs);
    });
    if (willBeEmpty) {
      rmdirAbsSet.add(normalizeComparePath(absDir));
      pushItem({
        kind: "rmdir",
        scope: "workspace",
        path: relDir,
        absPath: absDir,
        category: isAgentStudioOwnedWorkspaceDir(relDir, projectId)
          ? "canonical"
          : "ide-adapter",
        reason: "Remove empty directory created by Agent Studio.",
      });
    }
  }

  return {
    items,
    warnings,
    projectId,
    hasInstallManifest,
    workspaceConfigured,
  };
}

function collectFilesInDir(dirPath: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dirPath)) return out;
  const visit = (curr: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(curr);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const next = path.join(curr, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(next);
      else if (entry.isFile()) out.push(path.resolve(next));
    }
  };
  visit(dirPath);
  return out;
}

function planGlobalUninstall(options: PlanUninstallOptions): {
  items: UninstallPlanItem[];
  warnings: string[];
} {
  const items: UninstallPlanItem[] = [];
  const warnings: string[] = [];
  const preserveModified = options.preserveModified === true;

  const { homeDir, isOverridden } = resolveEffectiveHomeDir(options.homeDir);
  const copilotHomeDir = resolveCopilotHomeDir(
    homeDir,
    options.copilotHomeDir,
  );
  const vscodeUserDir = resolveVsCodeUserDir(
    homeDir,
    isOverridden,
    options.vscodeUserDir,
  );
  const studioHome = options.homeDir?.trim()
    ? path.join(homeDir, ".agent-studio")
    : path.dirname(resolveGlobalManifestPath(options.homeDir));

  let globalManifest: GlobalInstallManifest | null = null;
  try {
    globalManifest = readGlobalInstallManifestSync(options.homeDir);
  } catch (err) {
    warnings.push(
      `Could not parse global install manifest (${err instanceof Error ? err.message : String(err)}); using conservative legacy classification.`,
    );
  }

  const seenAbs = new Set<string>();
  const pushGlobal = (item: UninstallPlanItem): void => {
    const norm = normalizeComparePath(item.absPath);
    if (seenAbs.has(norm)) return;
    seenAbs.add(norm);
    items.push(item);
  };

  // 1. Entries explicitly tracked in .global-install-manifest.json
  if (globalManifest) {
    for (const entry of Object.values(globalManifest.entries)) {
      const absPath = path.resolve(entry.absPath);
      if (!fs.existsSync(absPath)) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        pushGlobal({
          kind: "manual-review",
          scope: "global",
          path: absPath,
          absPath,
          category: "global-plugin",
          ide: entry.ide ?? "global",
          reason: "Global symlink left untouched for safety.",
        });
        continue;
      }

      const diskBytes = fs.readFileSync(absPath);
      const diskSha = sha256FileBytes(diskBytes);
      let userModified = Boolean(
        entry.lastWrittenSha256 && diskSha !== entry.lastWrittenSha256,
      );
      if (!userModified && absPath.endsWith(".md")) {
        const text = diskBytes.toString("utf8");
        if (extractGeneratedHash(text) !== null && !verifyGeneratedMarkdownHash(text)) {
          userModified = true;
        }
      }

      if (userModified && preserveModified) {
        pushGlobal({
          kind: "manual-review",
          scope: "global",
          path: absPath,
          absPath,
          category: "global-plugin",
          ide: entry.ide ?? "global",
          reason:
            "Global Agent Studio file was manually modified (preserved per --preserve-modified).",
          userModified: true,
        });
      } else {
        pushGlobal({
          kind: "delete",
          scope: "global",
          path: absPath,
          absPath,
          category: "global-plugin",
          ide: entry.ide ?? "global",
          reason: userModified
            ? `Global Agent Studio file (${entry.source}, modified since install).`
            : `Global Agent Studio file (${entry.source}).`,
          ...(userModified ? { userModified: true } : {}),
        });
      }
    }
  }

  // 2. Fallback scan of known global Antigravity plugin directory
  const agyPluginDir = path.join(
    homeDir,
    ".gemini",
    "config",
    "plugins",
    "agent-studio",
  );
  const standardAgyPluginFiles = new Set([
    "plugin.json",
    "mcp_config.json",
    "assets/logo.svg",
    "bin/agent-studio-mcp.mjs",
    "bin/app.html",
    "rules/AGENTS.md",
    "agents/team-setup.md",
    "skills/team-setup/SKILL.md",
    "skills/code-review/SKILL.md",
    "skills/architecture-review/SKILL.md",
    "skills/token-efficiency/SKILL.md",
    "skills/learn/SKILL.md",
    "skills/grill-me/SKILL.md",
    "skills/session-retrospective/SKILL.md",
  ]);
  for (const absFile of collectFilesInDir(agyPluginDir)) {
    if (seenAbs.has(normalizeComparePath(absFile))) continue;
    const rel = path.relative(agyPluginDir, absFile).replace(/\\/g, "/");
    if (standardAgyPluginFiles.has(rel)) {
      pushGlobal({
        kind: "delete",
        scope: "global",
        path: absFile,
        absPath: absFile,
        category: "global-plugin",
        ide: "antigravity",
        reason: "Global Antigravity Agent Studio plugin file.",
      });
    } else {
      pushGlobal({
        kind: "manual-review",
        scope: "global",
        path: absFile,
        absPath: absFile,
        category: "global-plugin",
        ide: "antigravity",
        reason: "Unrecognized extra file inside global Antigravity plugin directory.",
      });
    }
  }

  // 3. Fallback scan of known global Claude Code & Copilot files (marker-gated!)
  const knownGlobalMarkerCandidates: Array<{ absPath: string; ide: IdeTarget }> = [
    { absPath: path.join(homeDir, ".claude", "agents", "team-setup.md"), ide: "claude-code" },
    { absPath: path.join(homeDir, ".claude", "skills", "team-setup", "SKILL.md"), ide: "claude-code" },
    { absPath: path.join(homeDir, ".claude", "skills", "learn", "SKILL.md"), ide: "claude-code" },
    { absPath: path.join(homeDir, ".claude", "skills", "grill-me", "SKILL.md"), ide: "claude-code" },
    { absPath: path.join(homeDir, ".claude", "skills", "session-retrospective", "SKILL.md"), ide: "claude-code" },
    { absPath: path.join(copilotHomeDir, "agents", "team-setup.agent.md"), ide: "copilot-vscode" },
    { absPath: path.join(copilotHomeDir, "instructions", "team-setup.instructions.md"), ide: "copilot-vscode" },
    { absPath: path.join(copilotHomeDir, "skills", "team-setup", "SKILL.md"), ide: "copilot-vscode" },
    { absPath: path.join(copilotHomeDir, "skills", "learn", "SKILL.md"), ide: "copilot-vscode" },
    { absPath: path.join(copilotHomeDir, "skills", "grill-me", "SKILL.md"), ide: "copilot-vscode" },
    { absPath: path.join(copilotHomeDir, "skills", "session-retrospective", "SKILL.md"), ide: "copilot-vscode" },
    { absPath: path.join(vscodeUserDir, "prompts", "team-setup.agent.md"), ide: "copilot-vscode" },
    { absPath: path.join(vscodeUserDir, "prompts", "team-setup.instructions.md"), ide: "copilot-vscode" },
    { absPath: path.join(vscodeUserDir, "prompts", "learn.prompt.md"), ide: "copilot-vscode" },
    { absPath: path.join(vscodeUserDir, "prompts", "retro.prompt.md"), ide: "copilot-vscode" },
  ];

  for (const cand of knownGlobalMarkerCandidates) {
    const absPath = path.resolve(cand.absPath);
    if (seenAbs.has(normalizeComparePath(absPath))) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      pushGlobal({
        kind: "manual-review",
        scope: "global",
        path: absPath,
        absPath,
        category: "global-plugin",
        ide: cand.ide,
        reason: "Global symlink left untouched for safety.",
      });
      continue;
    }
    const rawText = fs.readFileSync(absPath, "utf8");
    if (rawText.includes(GENERATED_MARKER_PREFIX)) {
      const validHash = verifyGeneratedMarkdownHash(rawText);
      if (!validHash && preserveModified) {
        pushGlobal({
          kind: "manual-review",
          scope: "global",
          path: absPath,
          absPath,
          category: "global-plugin",
          ide: cand.ide,
          reason:
            "Global Agent Studio file was manually modified (preserved per --preserve-modified).",
          userModified: true,
        });
      } else {
        pushGlobal({
          kind: "delete",
          scope: "global",
          path: absPath,
          absPath,
          category: "global-plugin",
          ide: cand.ide,
          reason: "Global Agent Studio setup agent/skill.",
          ...(!validHash ? { userModified: true } : {}),
        });
      }
    } else {
      pushGlobal({
        kind: "preserve",
        scope: "global",
        path: absPath,
        absPath,
        category: "pre-existing-ai",
        ide: cand.ide,
        reason: "User-authored global AI file without Agent Studio marker.",
      });
    }
  }

  // 4. Global ~/.agent-studio shims, runtime & global manifest
  const studioGlobalFiles = [
    { path: path.join(studioHome, "bin", "studio-cli.mjs"), category: "global-plugin" as const, reason: "Extension CLI shim." },
    { path: path.join(studioHome, "bin", "agent-studio"), category: "global-plugin" as const, reason: "Extension CLI shim." },
    { path: path.join(studioHome, "bin", "agent-studio.cmd"), category: "global-plugin" as const, reason: "Extension CLI Windows shim." },
    { path: path.join(studioHome, "model-index.json"), category: "runtime" as const, reason: "Global Agent Studio Model Index overlay." },
    { path: path.join(studioHome, "telemetry.jsonl"), category: "runtime" as const, reason: "Global Agent Studio telemetry log." },
    { path: resolveGlobalManifestPath(options.homeDir), category: "runtime" as const, reason: "Global Agent Studio install manifest." },
  ];
  for (const gf of studioGlobalFiles) {
    const absPath = path.resolve(gf.path);
    if (seenAbs.has(normalizeComparePath(absPath))) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      pushGlobal({
        kind: "manual-review",
        scope: "global",
        path: absPath,
        absPath,
        category: gf.category,
        ide: "global",
        reason: "Global symlink left untouched for safety.",
      });
      continue;
    }
    pushGlobal({
      kind: "delete",
      scope: "global",
      path: absPath,
      absPath,
      category: gf.category,
      ide: "global",
      reason: gf.reason,
    });
  }

  // 5. Empty global dirs (only plugin/bin/createdDirs; never delete ~/.claude, ~/.gemini, $COPILOT_HOME, $VSCODE_USER_DIR)
  const protectedGlobalRoots = new Set([
    normalizeComparePath(homeDir),
    normalizeComparePath(path.join(homeDir, ".claude")),
    normalizeComparePath(path.join(homeDir, ".gemini")),
    normalizeComparePath(path.join(homeDir, ".gemini", "config")),
    normalizeComparePath(path.join(homeDir, ".gemini", "config", "plugins")),
    normalizeComparePath(copilotHomeDir),
    normalizeComparePath(vscodeUserDir),
    normalizeComparePath(path.join(vscodeUserDir, "prompts")),
  ]);

  const deletedGlobalAbs = new Set(
    items.filter((i) => i.kind === "delete").map((i) => normalizeComparePath(i.absPath)),
  );
  const candidateGlobalDirs = new Set<string>([
    ...(globalManifest?.createdDirs ?? []).map((d) => path.resolve(d)),
    path.resolve(path.join(studioHome, "bin")),
  ]);
  const walkGlobalPluginDirs = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
    } catch {
      return;
    }
    candidateGlobalDirs.add(path.resolve(dir));
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walkGlobalPluginDirs(path.join(dir, entry.name));
      }
    }
  };
  walkGlobalPluginDirs(agyPluginDir);

  const sortedGlobalDirs = [...candidateGlobalDirs]
    .filter((d) => !protectedGlobalRoots.has(normalizeComparePath(d)))
    .sort((a, b) => {
      const dDiff = b.split(path.sep).length - a.split(path.sep).length;
      if (dDiff !== 0) return dDiff;
      return b < a ? -1 : b > a ? 1 : 0;
    });

  const globalRmdirSet = new Set<string>();
  for (const absDir of sortedGlobalDirs) {
    if (!fs.existsSync(absDir)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(absDir);
    } catch {
      continue;
    }
    const willBeEmpty = entries.every((name) => {
      const childAbs = normalizeComparePath(path.join(absDir, name));
      return deletedGlobalAbs.has(childAbs) || globalRmdirSet.has(childAbs);
    });
    if (willBeEmpty) {
      globalRmdirSet.add(normalizeComparePath(absDir));
      pushGlobal({
        kind: "rmdir",
        scope: "global",
        path: absDir,
        absPath: absDir,
        category: "global-plugin",
        ide: "global",
        reason: "Remove empty global Agent Studio directory.",
      });
    }
  }

  return { items, warnings };
}

function sortPlanItemsDeterministically(items: UninstallPlanItem[]): UninstallPlanItem[] {
  const kindOrder: Record<UninstallPlanItem["kind"], number> = {
    restore: 0,
    unmerge: 1,
    delete: 2,
    unregister: 3,
    rmdir: 4,
    preserve: 5,
    "manual-review": 6,
  };
  return [...items].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
    const ko = kindOrder[a.kind] - kindOrder[b.kind];
    if (ko !== 0) return ko;
    if (a.kind === "rmdir" && b.kind === "rmdir") {
      const depthDiff =
        b.path.split(/[\\/]/).length - a.path.split(/[\\/]/).length;
      if (depthDiff !== 0) return depthDiff;
    }
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

export function planUninstall(options: PlanUninstallOptions = {}): UninstallPlan {
  const scope: UninstallScope = options.scope ?? "workspace";
  const allItems: UninstallPlanItem[] = [];
  const warnings: string[] = [];

  let resolvedRoot: string | undefined;
  let projectId: string | null = null;
  let hasInstallManifest = false;
  let workspaceConfigured = false;

  if (scope === "workspace" || scope === "both") {
    resolvedRoot = assertSafeWorkspaceRoot(options.projectRoot ?? process.cwd());
    const wsPlan = planWorkspaceUninstall(resolvedRoot, options);
    allItems.push(...wsPlan.items);
    warnings.push(...wsPlan.warnings);
    projectId = wsPlan.projectId;
    hasInstallManifest = wsPlan.hasInstallManifest;
    workspaceConfigured = wsPlan.workspaceConfigured;
  }

  if (scope === "global" || scope === "both") {
    const glPlan = planGlobalUninstall(options);
    allItems.push(...glPlan.items);
    warnings.push(...glPlan.warnings);
  }

  const items = sortPlanItemsDeterministically(allItems);

  const summary = {
    deleteCount: 0,
    unmergeCount: 0,
    restoreCount: 0,
    preserveCount: 0,
    unregisterCount: 0,
    rmdirCount: 0,
    manualReviewCount: 0,
  };

  for (const item of items) {
    switch (item.kind) {
      case "delete":
        summary.deleteCount++;
        break;
      case "unmerge":
        summary.unmergeCount++;
        break;
      case "restore":
        summary.restoreCount++;
        break;
      case "preserve":
        summary.preserveCount++;
        break;
      case "unregister":
        summary.unregisterCount++;
        break;
      case "rmdir":
        summary.rmdirCount++;
        break;
      case "manual-review":
        summary.manualReviewCount++;
        break;
    }
  }

  const canonicalHashInput = JSON.stringify({
    scope,
    projectRoot: resolvedRoot ?? null,
    items: items.map((i) => ({
      kind: i.kind,
      scope: i.scope,
      path: i.path,
      category: i.category,
      userModified: Boolean(i.userModified),
    })),
  });
  const planHash = sha256Hex(canonicalHashInput);

  return {
    ok: true,
    scope,
    ...(resolvedRoot ? { projectRoot: resolvedRoot } : {}),
    projectId,
    hasInstallManifest,
    workspaceConfigured,
    planHash,
    summary,
    items,
    warnings,
  };
}

function isRetryableFsErr(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(fn: () => T): Promise<T> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (isRetryableFsErr(err) && attempt < maxAttempts) {
        await sleep(25 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw new Error("Retry attempts exhausted");
}

export async function executeUninstall(
  options: ExecuteUninstallOptions,
): Promise<UninstallResult> {
  if (options.confirm !== true) {
    throw new Error("Uninstall requires confirm: true.");
  }

  const plan = planUninstall(options);
  if (
    options.expectedPlanHash &&
    plan.planHash !== options.expectedPlanHash
  ) {
    throw new UninstallPlanStaleError(plan);
  }

  const deleted: string[] = [];
  const unmerged: string[] = [];
  const restored: string[] = [];
  const preserved: string[] = [];
  const unregistered: string[] = [];
  const removedDirs: string[] = [];
  const manualReview: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];

  const failedBackupPaths = new Set<string>();

  // 1. Restore backups FIRST (before deleting .install-backups/)
  for (const item of plan.items.filter((i) => i.kind === "restore")) {
    if (!plan.projectRoot || !item.detail) {
      failed.push({ path: item.path, error: "Missing backup reference." });
      continue;
    }
    try {
      const targetAbs = assertContainedPath(
        plan.projectRoot,
        item.path,
        "restore target",
      );
      if (isSymlinkEscapingBase(plan.projectRoot, targetAbs)) {
        manualReview.push(item.path);
        failedBackupPaths.add(item.detail);
        continue;
      }
      const backupAbs = assertContainedPath(
        plan.projectRoot,
        item.detail,
        "backup source",
      );
      const bytes = fs.readFileSync(backupAbs);
      await withRetry(() => {
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        fs.writeFileSync(targetAbs, bytes);
      });
      restored.push(item.path);
    } catch (err) {
      failedBackupPaths.add(item.detail);
      failed.push({
        path: item.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Surgical unmerge
  for (const item of plan.items.filter((i) => i.kind === "unmerge")) {
    try {
      if (!fs.existsSync(item.absPath)) continue;
      if (
        item.scope === "workspace" &&
        plan.projectRoot &&
        (isSymlinkEscapingBase(plan.projectRoot, item.absPath) ||
          (() => {
            try {
              assertContainedPath(plan.projectRoot, item.path, "unmerge target");
              return false;
            } catch {
              return true;
            }
          })())
      ) {
        manualReview.push(item.path);
        continue;
      }
      const raw = fs.readFileSync(item.absPath, "utf8");
      const analysis = analyzeMergedWorkspaceFile(item.path, raw);
      if (analysis.action === "unmerge") {
        await withRetry(() => {
          fs.writeFileSync(item.absPath, analysis.nextContent, "utf8");
        });
        unmerged.push(item.path);
      } else if (analysis.action === "delete") {
        await withRetry(() => {
          fs.unlinkSync(item.absPath);
        });
        deleted.push(item.path);
      } else if (analysis.action === "manual-review") {
        manualReview.push(item.path);
      } else {
        preserved.push(item.path);
      }
    } catch (err) {
      failed.push({
        path: item.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. Delete files (non-lock/non-manifest first, then lock & manifest files)
  const deleteItems = plan.items.filter((i) => i.kind === "delete");
  const orderedDeletes = [
    ...deleteItems.filter(
      (i) =>
        !i.path.endsWith(".lock") &&
        !i.path.endsWith(INSTALL_MANIFEST_FILENAME) &&
        !i.path.includes(INSTALL_BACKUPS_DIRNAME),
    ),
    ...deleteItems.filter(
      (i) =>
        i.path.endsWith(".lock") ||
        i.path.endsWith(INSTALL_MANIFEST_FILENAME) ||
        i.path.includes(INSTALL_BACKUPS_DIRNAME),
    ),
  ];

  for (const item of orderedDeletes) {
    if (failedBackupPaths.has(item.path)) {
      continue;
    }
    try {
      if (!fs.existsSync(item.absPath)) continue;
      if (
        item.scope === "workspace" &&
        plan.projectRoot &&
        isSymlinkEscapingBase(plan.projectRoot, item.absPath)
      ) {
        manualReview.push(item.path);
        continue;
      }
      await withRetry(() => {
        fs.unlinkSync(item.absPath);
      });
      deleted.push(item.path);
    } catch (err) {
      failed.push({
        path: item.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4. Empty directory cleanup (deepest first)
  for (const item of plan.items.filter((i) => i.kind === "rmdir")) {
    try {
      if (!fs.existsSync(item.absPath)) continue;
      const entries = fs.readdirSync(item.absPath);
      if (entries.length > 0) continue;
      await withRetry(() => {
        fs.rmdirSync(item.absPath);
      });
      removedDirs.push(item.path);
    } catch (err) {
      failed.push({
        path: item.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 5. Unregister from ~/.agent-studio/projects.json
  const unregisterItems = plan.items.filter((i) => i.kind === "unregister");
  if (unregisterItems.length > 0 && plan.projectRoot) {
    try {
      const res = await unregisterProject(plan.projectRoot);
      for (const rem of res.removed) {
        unregistered.push(rem.id);
      }
    } catch (err) {
      for (const item of unregisterItems) {
        failed.push({
          path: item.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 6. Record preserved & manualReview items
  for (const item of plan.items) {
    if (item.kind === "preserve") preserved.push(item.path);
    if (item.kind === "manual-review") manualReview.push(item.path);
  }

  return {
    ok: failed.length === 0,
    plan,
    deleted,
    unmerged,
    restored,
    preserved,
    unregistered,
    removedDirs,
    manualReview,
    failed,
  };
}
