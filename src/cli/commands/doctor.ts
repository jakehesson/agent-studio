import fs from "node:fs";
import path from "node:path";
import {
  getAntigravityPluginRelDir,
} from "../../compiler/antigravity.js";
import { CLAUDE_HOOK_EVENTS } from "../../compiler/claude-code.js";
import {
  COPILOT_HOOK_EVENTS_CANONICAL,
  LEGACY_COPILOT_HOOK_EVENTS,
} from "../../compiler/copilot-vscode.js";
import {
  detectInstalledIdes,
  resolveCopilotHomeDir,
  resolveEffectiveHomeDir,
  resolveVsCodeUserDir,
  type IdePresenceInfo,
} from "../../compiler/global-install.js";
import {
  applyDoctorGitignore,
  buildDoctorGitignoreReport,
  previewDoctorGitignore,
  removeDoctorGitignore,
  type DoctorGitignoreApplyResult,
  type DoctorGitignorePreview,
  type DoctorGitignoreRemoveResult,
  type DoctorGitignoreReport,
  type DoctorGitignoreTarget,
} from "../../compiler/gitignore.js";
import {
  checkTeamDrift,
  loadTeamManifest,
  planCompiledFiles,
} from "../../compiler/index.js";
import {
  HOOK_TAG_NEEDLE,
  isManagedHookEntry,
  type DriftReport,
} from "../../compiler/merge.js";
import {
  findProjectRootFromDir,
  inspectWorkspaceSetup,
  resolveProject,
  type WorkspaceSetupStatus,
} from "../../board/index.js";
import { isLegacyCopilotPickerId } from "../../models/defaults.js";
import { resolveRoleModel } from "../../models/resolve.js";
import {
  getGlobalModelIndexPath,
  getWorkspaceModelIndexPath,
  inspectModelIndexLayerSync,
  mergeModelIndexLayers,
} from "../../models/store.js";
import type {
  ModelIndexOverlay,
  ModelRoutingPolicy,
} from "../../schema/model-index.js";
import {
  computeCompanionContextTax,
  resolveCopilotHarness,
  validateCoreUseCaseCallChains,
  type ArchitecturePresetId,
  type CompanionContextTaxReport,
  type CopilotHarness,
  type FitnessLinterId,
  type FitnessMode,
  type IdeModelOverride,
  type IdeTarget,
  type ProcessPresetId,
  type TeamManifest,
} from "../../schema/team.js";
import {
  detectAppMapAvailability,
  detectFitnessEcosystem,
  evaluateFitnessStatus,
  type FitnessEcosystem,
  type FitnessRecommendation,
} from "../../templates/fitness.js";
import {
  DEFAULT_GLOSSARY_MAX_BYTES,
  DEFAULT_GLOSSARY_PATH,
  inspectGlossaryStatus,
  type GlossaryStatus,
} from "../../templates/glossary.js";
import {
  scanArchitectureLayers,
  type LayerScanReport,
} from "../../templates/layer-scanner.js";

const ALL_IDES: IdeTarget[] = ["antigravity", "claude-code", "copilot-vscode"];

export { detectInstalledIdes, type IdePresenceInfo };

export interface NodeVersionCheck {
  current: string;
  required: string;
  ok: boolean;
}

export interface AdapterHealthInfo {
  ide: IdeTarget;
  enabled: boolean;
  ok: boolean;
  fileCount: number;
  driftCount: number;
}

export interface McpConfigCheck {
  path: string;
  enabled: boolean;
  present: boolean;
  configured: boolean;
  ok: boolean;
}

export interface McpStatusReport {
  ok: boolean;
  configs: Record<IdeTarget, McpConfigCheck>;
}

export interface HookConfigCheck {
  path: string;
  enabled: boolean;
  present: boolean;
  configured: boolean;
  events: string[];
  missingEvents: string[];
  ok: boolean;
}

export interface HooksStatusReport {
  ok: boolean;
  configs: Record<"claude-code" | "copilot-vscode", HookConfigCheck>;
}

export interface ModelIndexHealthInfo {
  valid: boolean;
  policy: ModelRoutingPolicy;
  layers: {
    globalPath: string;
    globalExists: boolean;
    workspacePath: string;
    workspaceExists: boolean;
  };
  warnings: string[];
  errors: string[];
}

export interface ArchitectureReviewHealthInfo {
  codeReviewerDefined: boolean;
  codeReviewSkillPresent: boolean;
  architectureSkillPresent: boolean;
  customized: boolean;
}

export interface BuildDoctorOptions {
  homeDir?: string;
}

export interface MethodologyHealthInfo {
  configured: boolean;
  architecturePreset: ArchitecturePresetId | null;
  processPreset: ProcessPresetId | null;
  invariantsCount: number;
  selfCheckIssues: string[];
  fitness: {
    stack: FitnessEcosystem;
    mode: FitnessMode;
    linter: FitnessLinterId;
    resolvedLinter: FitnessLinterId;
    installed: boolean;
    configPresent: boolean;
    baselinePresent: boolean;
    recommendations: FitnessRecommendation[];
  };
  appmap: {
    enabled: boolean;
    mode: "off" | "advisory" | "gate";
    configPresent: boolean;
    goldTracesPresent: boolean;
    skillsInstalled: string[];
    missingSkills: string[];
  };
  builtinLayerScan?: LayerScanReport | null;
  companions?: CompanionContextTaxReport;
  glossary?: GlossaryStatus | null;
}

export interface DoctorMigrationWarning {
  id?: string;
  ide?: IdeTarget | string;
  severity?: "warn" | "info" | "error";
  path?: string;
  title?: string;
  message: string;
  fixHint?: string;
}

export interface DoctorReport {
  ok: boolean;
  workspaceStatus: WorkspaceSetupStatus;
  projectId: string | null;
  projectRoot: string;
  manifestValid: boolean;
  manifestError?: string;
  nodeVersion: NodeVersionCheck;
  ides: Record<IdeTarget, IdePresenceInfo>;
  adapters: Record<IdeTarget, AdapterHealthInfo>;
  drift: DriftReport;
  mcpStatus: McpStatusReport;
  hooksStatus: HooksStatusReport;
  modelIndex: ModelIndexHealthInfo;
  architectureReview: ArchitectureReviewHealthInfo;
  methodology?: MethodologyHealthInfo;
  migrationWarnings: DoctorMigrationWarning[];
  telemetryFallbackPath: string;
  telemetryFallbackExists: boolean;
  gitignore: DoctorGitignoreReport;
}

function checkNodeVersion(): NodeVersionCheck {
  const current = process.versions.node;
  const major = Number.parseInt(current.split(".")[0] ?? "0", 10);
  return {
    current,
    required: ">=20.0.0",
    ok: Number.isFinite(major) && major >= 20,
  };
}

function tryReadJsonObject(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasMcpEntry(
  filePath: string,
  containerKey: "mcpServers" | "servers",
): { present: boolean; configured: boolean } {
  if (!fs.existsSync(filePath)) {
    return { present: false, configured: false };
  }
  const obj = tryReadJsonObject(filePath);
  if (!obj) {
    return { present: true, configured: false };
  }
  const container = obj[containerKey];
  if (!container || typeof container !== "object" || Array.isArray(container)) {
    return { present: true, configured: false };
  }
  const entry = (container as Record<string, unknown>)["agent-studio"];
  return {
    present: true,
    configured: Boolean(entry && typeof entry === "object"),
  };
}

function inspectClaudeHooks(filePath: string): {
  present: boolean;
  events: string[];
  missingEvents: string[];
} {
  if (!fs.existsSync(filePath)) {
    return {
      present: false,
      events: [],
      missingEvents: [...CLAUDE_HOOK_EVENTS],
    };
  }
  const obj = tryReadJsonObject(filePath);
  const hooksObj =
    obj && obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks)
      ? (obj.hooks as Record<string, unknown>)
      : {};

  const events: string[] = [];
  const missingEvents: string[] = [];

  for (const eventName of CLAUDE_HOOK_EVENTS) {
    const rawList = hooksObj[eventName];
    const hasStudioHook =
      Array.isArray(rawList) &&
      rawList.some((entry) => {
        if (!entry || typeof entry !== "object") return false;
        const inner = (entry as { hooks?: unknown }).hooks;
        return (
          Array.isArray(inner) &&
          inner.some(
            (h) =>
              Boolean(h) &&
              typeof h === "object" &&
              typeof (h as { command?: unknown }).command === "string" &&
              ((h as { command: string }).command.includes(HOOK_TAG_NEEDLE)),
          )
        );
      });
    if (hasStudioHook) {
      events.push(eventName);
    } else {
      missingEvents.push(eventName);
    }
  }

  return { present: true, events, missingEvents };
}

function isCopilotStudioHookEntry(entry: unknown): boolean {
  if (isManagedHookEntry(entry)) return true;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const rec = entry as { command?: unknown; timeoutSec?: unknown; timeout?: unknown };
  const hasTimeout =
    typeof rec.timeoutSec === "number" || typeof rec.timeout === "number";
  return (
    hasTimeout &&
    typeof rec.command === "string" &&
    rec.command.includes(HOOK_TAG_NEEDLE)
  );
}

function inspectCopilotHooks(
  filePath: string,
  harness: CopilotHarness = "copilot",
): {
  present: boolean;
  events: string[];
  missingEvents: string[];
  legacyEventsFound: string[];
} {
  const expectedEvents =
    harness === "legacy-local"
      ? LEGACY_COPILOT_HOOK_EVENTS
      : COPILOT_HOOK_EVENTS_CANONICAL;

  if (!fs.existsSync(filePath)) {
    return {
      present: false,
      events: [],
      missingEvents: [...expectedEvents],
      legacyEventsFound: [],
    };
  }
  const obj = tryReadJsonObject(filePath);
  const hooksObj =
    obj && obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks)
      ? (obj.hooks as Record<string, unknown>)
      : {};

  const events: string[] = [];
  const missingEvents: string[] = [];

  for (const eventName of expectedEvents) {
    const rawList = hooksObj[eventName];
    const hasStudioHook =
      Array.isArray(rawList) &&
      rawList.some((entry) => isCopilotStudioHookEntry(entry));
    if (hasStudioHook) {
      events.push(eventName);
    } else {
      missingEvents.push(eventName);
    }
  }

  const legacyEventsFound: string[] = [];
  if (harness === "copilot") {
    for (const legacyEvent of LEGACY_COPILOT_HOOK_EVENTS) {
      const rawList = hooksObj[legacyEvent];
      if (
        Array.isArray(rawList) &&
        rawList.some((entry) => isCopilotStudioHookEntry(entry))
      ) {
        legacyEventsFound.push(legacyEvent);
      }
    }
  }

  return { present: true, events, missingEvents, legacyEventsFound };
}

function collectLegacyCopilotIdsFromLayer(
  layer: ModelIndexOverlay | null | undefined,
): string[] {
  const copilot = layer?.ides?.["copilot-vscode"];
  if (!copilot) return [];
  const found = new Set<string>();
  if (copilot.tiers) {
    for (const tier of ["fast", "balanced", "reasoning"] as const) {
      const binding = copilot.tiers[tier];
      if (!binding) continue;
      if (binding.primary && isLegacyCopilotPickerId(binding.primary)) {
        found.add(binding.primary);
      }
      for (const fb of binding.fallback ?? []) {
        if (isLegacyCopilotPickerId(fb)) {
          found.add(fb);
        }
      }
    }
  }
  for (const entry of copilot.catalog ?? []) {
    if (entry.id && isLegacyCopilotPickerId(entry.id)) {
      found.add(entry.id);
    }
  }
  return [...found];
}

function extractCopilotOverrideIds(override: IdeModelOverride | undefined): string[] {
  if (!override) return [];
  if (typeof override === "string") return [override];
  if (Array.isArray(override)) return override;
  const out: string[] = [];
  if (override.primary) out.push(override.primary);
  if (override.fallback) out.push(...override.fallback);
  return out;
}

export function buildDoctorReport(
  projectRoot: string,
  options?: BuildDoctorOptions,
): DoctorReport {
  const root = path.resolve(projectRoot);
  const workspaceStatus = inspectWorkspaceSetup(root);
  const nodeVersion = checkNodeVersion();
  const ides = detectInstalledIdes();

  let manifest: TeamManifest | null = null;
  let manifestValid = false;
  let manifestError: string | undefined;

  try {
    manifest = loadTeamManifest(root);
    manifestValid = true;
  } catch (err) {
    manifestError = err instanceof Error ? err.message : String(err);
  }

  const globalIndexPath = getGlobalModelIndexPath();
  const workspaceIndexPath = getWorkspaceModelIndexPath(root);
  const globalInspect = inspectModelIndexLayerSync(globalIndexPath);
  const workspaceInspect = inspectModelIndexLayerSync(workspaceIndexPath);

  const modelErrors: string[] = [];
  const modelWarnings: string[] = [];
  if (!globalInspect.valid) {
    modelErrors.push(
      `Invalid global model index (${globalIndexPath}): ${globalInspect.error ?? "parse error"}`,
    );
  }
  if (!workspaceInspect.valid) {
    modelErrors.push(
      `Invalid workspace model index (${workspaceIndexPath}): ${workspaceInspect.error ?? "parse error"}`,
    );
  }

  const deterministicModelIndex = mergeModelIndexLayers(
    null,
    workspaceInspect.valid ? workspaceInspect.data : null,
  );
  const runtimeModelIndex = mergeModelIndexLayers(
    globalInspect.valid ? globalInspect.data : null,
    workspaceInspect.valid ? workspaceInspect.data : null,
  );

  const enabledTargets = new Set<IdeTarget>(manifest?.targets ?? []);
  let drift: DriftReport = { ok: false, checkedCount: 0, entries: [] };
  const fileCountByIde: Record<IdeTarget, number> = {
    antigravity: 0,
    "claude-code": 0,
    "copilot-vscode": 0,
  };

  if (manifest) {
    const planned = planCompiledFiles(root, {
      manifest,
      modelIndex: deterministicModelIndex,
    });
    for (const file of planned.files) {
      const contributors =
        file.contributors && file.contributors.length > 0
          ? new Set(file.contributors)
          : [file.ide];
      for (const ide of contributors) {
        fileCountByIde[ide]++;
      }
    }
    drift = checkTeamDrift(root, {
      manifest,
      modelIndex: deterministicModelIndex,
    });
  }

  const policy: ModelRoutingPolicy =
    manifest?.workflow.modelRouting?.policy ?? "prefer-fallback";

  if (enabledTargets.has("copilot-vscode")) {
    const anyRequired =
      policy === "pinned" ||
      manifest?.workflow.modelRouting?.idePolicies?.["copilot-vscode"] ===
        "pinned" ||
      Boolean(
        manifest?.roster.some((role) => {
          const res = resolveRoleModel(
            manifest!,
            role,
            "copilot-vscode",
            runtimeModelIndex,
          );
          return !res.omit && res.copilotPolicy === "required";
        }),
      );
    if (anyRequired) {
      modelWarnings.push(
        "Copilot `model-policy: required` bypasses Copilot Fusion / Auto overrides.",
      );
    }

    if (ides["copilot-vscode"].installed) {
      const globalCopilot = globalInspect.data?.ides?.["copilot-vscode"];
      const liveEntries = (globalCopilot?.catalog ?? []).filter(
        (entry) => entry.source === "vscode-lm",
      );
      const lastSyncedMs = globalCopilot?.lastSyncedAt
        ? Date.parse(globalCopilot.lastSyncedAt)
        : Number.NaN;
      const staleSync =
        !Number.isFinite(lastSyncedMs) ||
        Date.now() - lastSyncedMs > 30 * 86_400_000;
      if (liveEntries.length === 0 || staleSync) {
        modelWarnings.push(
          "Run VS Code command 'Agent Studio: Refresh Live Model Index' to sync live Copilot models.",
        );
      }
    }

    if (manifest) {
      const copilotCatalogById = new Map(
        runtimeModelIndex.ides["copilot-vscode"].catalog.map((e) => [e.id, e]),
      );
      for (const role of manifest.roster) {
        const ids = extractCopilotOverrideIds(role.models?.["copilot-vscode"]);
        for (const modelId of ids) {
          const entry = copilotCatalogById.get(modelId);
          if (
            entry &&
            entry.source === "vscode-lm" &&
            entry.available === false
          ) {
            modelWarnings.push(
              `Role "${role.id}" references unavailable Copilot model "${modelId}" (vscode-lm live status: unavailable).`,
            );
          }
        }
      }
    }
  }

  const modelIndex: ModelIndexHealthInfo = {
    valid: modelErrors.length === 0,
    policy,
    layers: {
      globalPath: globalIndexPath,
      globalExists: globalInspect.exists,
      workspacePath: workspaceIndexPath,
      workspaceExists: workspaceInspect.exists,
    },
    warnings: modelWarnings,
    errors: modelErrors,
  };

  const adapters: Record<IdeTarget, AdapterHealthInfo> = {} as Record<
    IdeTarget,
    AdapterHealthInfo
  >;
  for (const ide of ALL_IDES) {
    const enabled = enabledTargets.has(ide);
    const driftCount = drift.entries.filter((e) => e.ide === ide).length;
    adapters[ide] = {
      ide,
      enabled,
      ok: !enabled || (manifestValid && driftCount === 0),
      fileCount: fileCountByIde[ide],
      driftCount,
    };
  }

  const projectId = manifest?.project.id ?? null;
  const agyMcpRel = projectId
    ? `${getAntigravityPluginRelDir(projectId)}/mcp_config.json`
    : ".agents/plugins/<project>-team/mcp_config.json";
  const agyMcp = projectId
    ? hasMcpEntry(path.join(root, agyMcpRel), "mcpServers")
    : { present: false, configured: false };
  const claudeMcp = hasMcpEntry(path.join(root, ".mcp.json"), "mcpServers");
  const vscodeMcp = hasMcpEntry(
    path.join(root, ".vscode", "mcp.json"),
    "servers",
  );

  const copilotHarness = resolveCopilotHarness(manifest);
  const copilotMcpPath =
    copilotHarness === "legacy-local" ? ".vscode/mcp.json" : ".mcp.json";
  const copilotMcp = copilotHarness === "legacy-local" ? vscodeMcp : claudeMcp;

  const mcpConfigs: Record<IdeTarget, McpConfigCheck> = {
    antigravity: {
      path: agyMcpRel,
      enabled: enabledTargets.has("antigravity"),
      present: agyMcp.present,
      configured: agyMcp.configured,
      ok: !enabledTargets.has("antigravity") || agyMcp.configured,
    },
    "claude-code": {
      path: ".mcp.json",
      enabled: enabledTargets.has("claude-code"),
      present: claudeMcp.present,
      configured: claudeMcp.configured,
      ok: !enabledTargets.has("claude-code") || claudeMcp.configured,
    },
    "copilot-vscode": {
      path: copilotMcpPath,
      enabled: enabledTargets.has("copilot-vscode"),
      present: copilotMcp.present,
      configured: copilotMcp.configured,
      ok: !enabledTargets.has("copilot-vscode") || copilotMcp.configured,
    },
  };
  const mcpStatus: McpStatusReport = {
    ok: Object.values(mcpConfigs).every((c) => c.ok),
    configs: mcpConfigs,
  };

  const claudeHooksInfo = inspectClaudeHooks(
    path.join(root, ".claude", "settings.json"),
  );
  const copilotHooksInfo = inspectCopilotHooks(
    path.join(root, ".github", "hooks", "agent-studio.json"),
    copilotHarness,
  );

  const hooksConfigs: Record<"claude-code" | "copilot-vscode", HookConfigCheck> =
    {
      "claude-code": {
        path: ".claude/settings.json",
        enabled: enabledTargets.has("claude-code"),
        present: claudeHooksInfo.present,
        configured: claudeHooksInfo.missingEvents.length === 0,
        events: claudeHooksInfo.events,
        missingEvents: claudeHooksInfo.missingEvents,
        ok:
          !enabledTargets.has("claude-code") ||
          claudeHooksInfo.missingEvents.length === 0,
      },
      "copilot-vscode": {
        path: ".github/hooks/agent-studio.json",
        enabled: enabledTargets.has("copilot-vscode"),
        present: copilotHooksInfo.present,
        configured: copilotHooksInfo.missingEvents.length === 0,
        events: copilotHooksInfo.events,
        missingEvents: copilotHooksInfo.missingEvents,
        ok:
          !enabledTargets.has("copilot-vscode") ||
          copilotHooksInfo.missingEvents.length === 0,
      },
    };
  const hooksStatus: HooksStatusReport = {
    ok: Object.values(hooksConfigs).every((c) => c.ok),
    configs: hooksConfigs,
  };

  const telemetryFallbackPath = path.join(root, ".agent-studio", "telemetry.jsonl");
  const telemetryFallbackExists = fs.existsSync(telemetryFallbackPath);

  const codeReviewerDefined = Boolean(
    manifest?.roster.some((r) => r.id === "code-reviewer"),
  );
  const codeReviewSkillPath = path.join(
    root,
    ".agent-team",
    "skills",
    "code-review",
    "SKILL.md",
  );
  const archSkillPath = path.join(
    root,
    ".agent-team",
    "skills",
    "architecture-review",
    "SKILL.md",
  );
  const codeReviewSkillPresent = fs.existsSync(codeReviewSkillPath);
  const architectureSkillPresent = fs.existsSync(archSkillPath);
  let architectureCustomized = false;
  if (architectureSkillPresent) {
    try {
      const archSkillContent = fs.readFileSync(archSkillPath, "utf8");
      architectureCustomized =
        !archSkillContent.includes("PENDING DEEP RESEARCH") &&
        !archSkillContent.includes("architecture-research: pending");
    } catch {
      architectureCustomized = false;
    }
  }
  const architectureReview: ArchitectureReviewHealthInfo = {
    codeReviewerDefined,
    codeReviewSkillPresent,
    architectureSkillPresent,
    customized: architectureCustomized,
  };

  const migrationWarnings: DoctorMigrationWarning[] = [];
  if (enabledTargets.has("copilot-vscode") && copilotHarness === "copilot") {
    if (vscodeMcp.configured) {
      migrationWarnings.push({
        id: "legacy-vscode-mcp",
        ide: "copilot-vscode",
        severity: "warn",
        path: ".vscode/mcp.json",
        title: "Stale .vscode/mcp.json entry",
        message:
          'Found legacy servers["agent-studio"] in .vscode/mcp.json; unified Copilot harness uses .mcp.json (mcpServers["agent-studio"]).',
        fixHint: "agent-studio upgrade",
      });
    }

    const legacyLearnPromptPath = path.join(
      root,
      ".github",
      "prompts",
      "learn.prompt.md",
    );
    if (fs.existsSync(legacyLearnPromptPath)) {
      migrationWarnings.push({
        id: "legacy-learn-prompt",
        ide: "copilot-vscode",
        severity: "warn",
        path: ".github/prompts/learn.prompt.md",
        title: "Legacy Copilot learn.prompt.md",
        message:
          "Legacy .github/prompts/learn.prompt.md is superseded by .github/skills/learn/SKILL.md in Copilot harness mode.",
        fixHint: "agent-studio upgrade",
      });
    }

    if (copilotHooksInfo.legacyEventsFound.length > 0) {
      migrationWarnings.push({
        id: "legacy-copilot-hooks",
        ide: "copilot-vscode",
        severity: "warn",
        path: ".github/hooks/agent-studio.json",
        title: "Legacy PascalCase Copilot hooks",
        message: `Found legacy PascalCase hook entries (${copilotHooksInfo.legacyEventsFound.join(", ")}) in .github/hooks/agent-studio.json; canonical Copilot harness uses camelCase events.`,
        fixHint: "agent-studio upgrade",
      });
    }

    const { homeDir, isOverridden } = resolveEffectiveHomeDir();
    const vscodeUserDir = resolveVsCodeUserDir(homeDir, isOverridden);
    const copilotHomeDir = resolveCopilotHomeDir(homeDir);
    const legacyGlobalNames = [
      "team-setup.agent.md",
      "team-setup.instructions.md",
      "learn.prompt.md",
    ];
    for (const legacyName of legacyGlobalNames) {
      const legacyGlobalPath = path.join(vscodeUserDir, "prompts", legacyName);
      if (fs.existsSync(legacyGlobalPath)) {
        migrationWarnings.push({
          id: `legacy-global-copilot-${legacyName}`,
          ide: "copilot-vscode",
          severity: "warn",
          path: legacyGlobalPath,
          title: `Legacy global VS Code prompts/${legacyName}`,
          message: `Found legacy global Copilot file (${legacyName}) in VSCodeUserDir prompts/; unified Copilot harness uses $COPILOT_HOME (${copilotHomeDir}).`,
          fixHint: "agent-studio upgrade --global",
        });
      }
    }
  }

  if (manifest) {
    const manifestLegacyIds = new Set<string>();
    for (const role of manifest.roster) {
      for (const id of extractCopilotOverrideIds(role.models?.["copilot-vscode"])) {
        if (isLegacyCopilotPickerId(id)) {
          manifestLegacyIds.add(id);
        }
      }
    }
    if (manifestLegacyIds.size > 0) {
      migrationWarnings.push({
        id: "legacy-copilot-models-team-yaml",
        ide: "copilot-vscode",
        severity: "warn",
        path: ".agent-team/team.yaml",
        title: 'Legacy "(copilot)" model IDs in team.yaml',
        message: `Found legacy "(copilot)" picker IDs in .agent-team/team.yaml: ${[...manifestLegacyIds].join(", ")}.`,
        fixHint: "agent-studio upgrade",
      });
    }
  }

  const wsLegacyIds = collectLegacyCopilotIdsFromLayer(workspaceInspect.data);
  if (wsLegacyIds.length > 0) {
    migrationWarnings.push({
      id: "legacy-copilot-models-workspace",
      ide: "copilot-vscode",
      severity: "warn",
      path: ".agent-team/model-index.json",
      title: 'Legacy "(copilot)" model IDs in workspace model index',
      message: `Found legacy "(copilot)" picker IDs in .agent-team/model-index.json: ${wsLegacyIds.join(", ")}.`,
      fixHint: "agent-studio upgrade",
    });
  }

  const globalLegacyIds = collectLegacyCopilotIdsFromLayer(globalInspect.data);
  if (globalLegacyIds.length > 0) {
    migrationWarnings.push({
      id: "legacy-copilot-models-global",
      ide: "copilot-vscode",
      severity: "warn",
      path: globalIndexPath,
      title: 'Legacy "(copilot)" model IDs in global model index',
      message: `Found legacy "(copilot)" picker IDs in ${globalIndexPath}: ${globalLegacyIds.join(", ")}.`,
      fixHint: "agent-studio upgrade --global",
    });
  }

  const emittedModifiedById = new Map<string, DoctorMigrationWarning>();
  for (const entry of drift.entries) {
    if (entry.status === "modified") {
      const warningId = `modified-compiled-${entry.path}`;
      const existing = emittedModifiedById.get(warningId);
      if (existing) {
        const existingIdes = new Set(
          String(existing.ide ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        );
        if (!existingIdes.has(entry.ide)) {
          existingIdes.add(entry.ide);
          existing.ide = [...existingIdes].join(", ");
        }
        continue;
      }
      const warning: DoctorMigrationWarning = {
        id: warningId,
        ide: entry.ide,
        severity: "warn",
        path: entry.path,
        title: "Manually modified compiled file",
        message: `${entry.path} was manually modified and is skipped by safe sync/upgrade unless --force is passed.`,
        fixHint: "agent-studio sync --force",
      };
      emittedModifiedById.set(warningId, warning);
      migrationWarnings.push(warning);
    }
  }

  const gitignore = buildDoctorGitignoreReport(root);

  const fitnessEcosystem = detectFitnessEcosystem(root);
  const fitnessConfig = manifest?.architecture?.fitnessFunctions ?? {
    mode: "off" as const,
    linter: "auto" as const,
  };
  const fitnessEval = evaluateFitnessStatus(root, fitnessConfig, undefined, {
    archLayersCount: manifest?.architecture?.layers.length ?? 0,
  });
  const fitnessConfigured = fitnessEval.configured!;

  let builtinLayerScan: LayerScanReport | null = null;
  let baselineScanError = false;
  if (
    manifest?.architecture &&
    fitnessConfigured.resolvedLinter === "builtin-ts" &&
    fitnessConfigured.mode !== "off"
  ) {
    try {
      builtinLayerScan = scanArchitectureLayers(root, manifest.architecture);
    } catch (err) {
      baselineScanError = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      migrationWarnings.push({
        id: "builtin-layer-scan-error",
        severity: fitnessConfigured.mode === "error" ? "error" : "warn",
        ...(manifest.architecture.fitnessFunctions?.baselineFile
          ? { path: manifest.architecture.fitnessFunctions.baselineFile }
          : {}),
        title: "Built-in layer import scan failed",
        message: errMsg,
        fixHint: "agent-studio methodology scan-layers --write-baseline",
      });
    }
  }

  if (builtinLayerScan && builtinLayerScan.violations.length > 0) {
    migrationWarnings.push({
      id: "builtin-layer-scan-violations",
      severity: builtinLayerScan.mode === "error" ? "error" : "warn",
      title: "Built-in layer import scan violations",
      message: `Found ${builtinLayerScan.violations.length} cross-layer import violation(s) (${builtinLayerScan.baselineSuppressed} baseline-suppressed).`,
      fixHint: "agent-studio methodology scan-layers",
    });
  }

  const builtinScanBlocking =
    Boolean(
      builtinLayerScan &&
        builtinLayerScan.mode === "error" &&
        builtinLayerScan.violations.length > 0,
    ) ||
    (baselineScanError && fitnessConfigured.mode === "error");
  const fitnessBlockingError =
    (fitnessConfigured.mode === "error" &&
      (fitnessConfigured.resolvedLinter === "none" ||
        !fitnessConfigured.installed ||
        !fitnessConfigured.configPresent)) ||
    builtinScanBlocking;

  const companionsTax = computeCompanionContextTax(
    manifest?.architecture?.companions,
  );
  if (companionsTax.level === "amber" || companionsTax.level === "red") {
    migrationWarnings.push({
      id: "companion-context-tax",
      severity: "warn",
      title: "MCP companion context tax",
      message:
        companionsTax.warnings[0] ??
        `Companion MCP context tax is ${companionsTax.level} (~${companionsTax.totalEstTokens} tokens/turn).`,
      fixHint: "agent-studio methodology companions",
    });
  }

  let glossaryStatus: GlossaryStatus | null = null;
  let glossarySecurityError = false;
  if (manifest?.architecture?.glossary?.enabled === true) {
    try {
      glossaryStatus = inspectGlossaryStatus(
        root,
        manifest.architecture.glossary,
      );
      if (
        glossaryStatus.status === "missing" ||
        glossaryStatus.status === "oversized"
      ) {
        migrationWarnings.push({
          id:
            glossaryStatus.status === "missing"
              ? "glossary-missing"
              : "glossary-oversized",
          severity: "warn",
          path: glossaryStatus.path,
          title:
            glossaryStatus.status === "missing"
              ? "Domain glossary missing"
              : "Domain glossary exceeds size cap",
          message:
            glossaryStatus.warnings[0] ??
            `Domain glossary "${glossaryStatus.path}" status is ${glossaryStatus.status}.`,
          fixHint:
            glossaryStatus.status === "missing"
              ? "agent-studio methodology set --scaffold-glossary"
              : `Trim ${glossaryStatus.path} to <= ${glossaryStatus.maxBytes} B`,
        });
      }
    } catch (err) {
      glossarySecurityError = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      glossaryStatus = {
        enabled: true,
        path: manifest.architecture.glossary.path ?? DEFAULT_GLOSSARY_PATH,
        exists: false,
        bytes: 0,
        maxBytes:
          manifest.architecture.glossary.maxBytes ?? DEFAULT_GLOSSARY_MAX_BYTES,
        status: "missing",
        warnings: [errMsg],
      };
      migrationWarnings.push({
        id: "glossary-unsafe-path",
        severity: "error",
        path: glossaryStatus.path,
        title: "Unsafe domain glossary path",
        message: errMsg,
      });
    }
  }

  const appmapCfg = manifest?.architecture?.runtimeVerification?.appmap;
  const appmapReport = detectAppMapAvailability(root, {
    configPath: appmapCfg?.configPath,
    goldTracesDir: appmapCfg?.goldTracesDir,
    requiredSkills: appmapCfg?.skills,
    homeDir: options?.homeDir,
  });

  const methodology: MethodologyHealthInfo = {
    configured: Boolean(manifest?.architecture || manifest?.process),
    architecturePreset: manifest?.architecture?.preset ?? null,
    processPreset: manifest?.process?.preset ?? null,
    invariantsCount: manifest?.architecture?.invariants.length ?? 0,
    selfCheckIssues: manifest?.architecture
      ? validateCoreUseCaseCallChains(manifest.architecture)
      : [],
    fitness: {
      stack: fitnessEcosystem,
      mode: fitnessConfigured.mode,
      linter: fitnessConfigured.linter,
      resolvedLinter: fitnessConfigured.resolvedLinter,
      installed: fitnessConfigured.installed,
      configPresent: fitnessConfigured.configPresent,
      baselinePresent: fitnessConfigured.baselinePresent,
      recommendations: fitnessEval.recommendations,
    },
    appmap: {
      enabled: Boolean(appmapCfg?.enabled),
      mode: appmapCfg?.mode ?? "off",
      configPresent: appmapReport.configPresent,
      goldTracesPresent: appmapReport.goldTracesPresent,
      skillsInstalled: [...appmapReport.skillsInstalled],
      missingSkills: [...appmapReport.missingSkills],
    },
    builtinLayerScan,
    companions: companionsTax,
    glossary: glossaryStatus,
  };

  const ok =
    nodeVersion.ok &&
    manifestValid &&
    modelIndex.valid &&
    drift.ok &&
    mcpStatus.ok &&
    hooksStatus.ok &&
    !fitnessBlockingError &&
    !glossarySecurityError;

  return {
    ok,
    workspaceStatus,
    projectId,
    projectRoot: root,
    manifestValid,
    ...(manifestError ? { manifestError } : {}),
    nodeVersion,
    ides,
    adapters,
    drift,
    mcpStatus,
    hooksStatus,
    modelIndex,
    architectureReview,
    methodology,
    migrationWarnings,
    telemetryFallbackPath,
    telemetryFallbackExists,
    gitignore,
  };
}

export type DoctorGitignoreCliResult =
  | DoctorGitignorePreview
  | DoctorGitignoreApplyResult
  | DoctorGitignoreRemoveResult;

interface ParsedDoctorArgs {
  projectRef?: string;
  json: boolean;
  quiet: boolean;
  gitignore: boolean;
  target?: DoctorGitignoreTarget;
  targetProvided: boolean;
  dryRun: boolean;
  remove: boolean;
  includeDocs: boolean;
  includeShared: boolean;
}

function parseDoctorTarget(raw: string): DoctorGitignoreTarget {
  const val = raw.trim().toLowerCase();
  if (val !== "gitignore" && val !== "exclude") {
    throw new Error(
      `Invalid --target "${raw}". Expected "gitignore" or "exclude".`,
    );
  }
  return val;
}

function parseDoctorArgs(args: string[]): ParsedDoctorArgs {
  let projectRef: string | undefined;
  let json = false;
  let quiet = false;
  let gitignore = false;
  let target: DoctorGitignoreTarget | undefined;
  let targetProvided = false;
  let dryRun = false;
  let remove = false;
  let includeDocs = false;
  let includeShared = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (token === "--json") {
      json = true;
    } else if (token === "--quiet") {
      quiet = true;
    } else if (token === "--gitignore") {
      gitignore = true;
    } else if (token === "--dry-run") {
      dryRun = true;
    } else if (token === "--remove") {
      remove = true;
    } else if (token === "--include-docs") {
      includeDocs = true;
    } else if (token === "--include-shared") {
      includeShared = true;
    } else if (token === "--target") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error(
          'Missing value for --target. Expected "gitignore" or "exclude".',
        );
      }
      target = parseDoctorTarget(args[++i]!);
      targetProvided = true;
    } else if (token.startsWith("--target=")) {
      target = parseDoctorTarget(token.slice("--target=".length));
      targetProvided = true;
    } else if (token === "--project" && args[i + 1]) {
      projectRef = args[++i];
    } else if (token.startsWith("--project=")) {
      projectRef = token.slice("--project=".length);
    }
  }

  if (
    !gitignore &&
    (targetProvided || remove || includeDocs || includeShared)
  ) {
    throw new Error(
      "Flags --target/--remove/--include-docs/--include-shared require --gitignore.",
    );
  }

  return {
    projectRef,
    json,
    quiet,
    gitignore,
    target,
    targetProvided,
    dryRun,
    remove,
    includeDocs,
    includeShared,
  };
}

function resolveProjectRootArg(projectRef?: string): string {
  if (!projectRef) {
    return findProjectRootFromDir(process.cwd()) ?? path.resolve(process.cwd());
  }
  const directPath = path.resolve(projectRef);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isDirectory()) {
    return directPath;
  }
  const resolved = resolveProject(projectRef, undefined, {
    allowDefaultFallback: false,
    requireBoard: false,
  });
  return resolved.root;
}

export function formatDoctorText(report: DoctorReport): string {
  const archRev = report.architectureReview;
  const archRevStatus = !archRev.codeReviewerDefined
    ? "NOT CONFIGURED (no code-reviewer in roster)"
    : !archRev.codeReviewSkillPresent || !archRev.architectureSkillPresent
      ? "INCOMPLETE (missing review skill)"
      : archRev.customized
        ? "OK (customized)"
        : "PENDING DEEP RESEARCH (run team-setup)";

  const lines: string[] = [];
  if (
    report.workspaceStatus.state === "unconfigured" ||
    report.workspaceStatus.state === "board_only" ||
    report.workspaceStatus.state === "manifest_invalid"
  ) {
    const label =
      report.workspaceStatus.state === "manifest_invalid"
        ? "Invalid Team Manifest"
        : "Workspace Not Set Up";
    lines.push(
      `${label}: ${report.workspaceStatus.friendlyMessage}`,
      `  Next: ${report.workspaceStatus.nextSteps[0] ?? report.workspaceStatus.initCommand}`,
      "",
    );
  }
  lines.push(
    `Agent Studio Doctor — ${report.projectId ?? path.basename(report.projectRoot)} (${report.ok ? "PASS" : "ISSUES FOUND"})`,
    `  Root:         ${report.projectRoot}`,
    `  Node:         v${report.nodeVersion.current} (${report.nodeVersion.ok ? "OK" : `requires ${report.nodeVersion.required}`})`,
    `  Manifest:     ${report.manifestValid ? "valid (.agent-team/team.yaml)" : `INVALID (${report.manifestError ?? "missing"})`}`,
    `  Drift Check:  ${report.drift.ok ? `PASS (${report.drift.checkedCount} files in sync)` : `DRIFT (${report.drift.entries.length} issue(s))`}`,
    `  MCP Configs:  ${report.mcpStatus.ok ? "OK" : "MISSING/INCOMPLETE"}`,
    `  IDE Hooks:    ${report.hooksStatus.ok ? "OK" : "MISSING/INCOMPLETE"}`,
    `  Model Index:  ${report.modelIndex.valid ? `OK (policy=${report.modelIndex.policy})` : `INVALID (${report.modelIndex.errors.length} error(s))`}`,
    `  Code Review:  ${archRevStatus}`,
    formatGitignoreSummaryLine(report.gitignore),
  );

  for (const ide of ALL_IDES) {
    const presence = report.ides[ide];
    const adapter = report.adapters[ide];
    const mcp = report.mcpStatus.configs[ide];
    lines.push(
      `  [${ide}] installed=${presence.installed ? "yes" : "no"} enabled=${adapter.enabled ? "yes" : "no"} drift=${adapter.driftCount} mcp=${mcp.configured ? "ok" : "missing"}`,
    );
  }

  for (const err of report.modelIndex.errors) {
    lines.push(`  Model Index Error: ${err}`);
  }
  for (const warn of report.modelIndex.warnings) {
    lines.push(`  Model Index Warning: ${warn}`);
  }
  if (report.migrationWarnings.length > 0) {
    lines.push("  Migration Advisories:");
    for (const mw of report.migrationWarnings) {
      const fix = mw.fixHint ? ` (fix: ${mw.fixHint})` : "";
      lines.push(`    - [${mw.ide ?? "all"}] ${mw.message}${fix}`);
    }
  }

  if (!report.drift.ok) {
    lines.push("  Drift entries:");
    for (const entry of report.drift.entries) {
      lines.push(`    - [${entry.status}] ${entry.path}: ${entry.reason}`);
    }
  }

  if (report.manifestValid) {
    lines.push(
      "  Team Audit:   Run 'agent-studio upgrade --dry-run' then invoke team-setup (Re-evaluation / Audit Mode) to audit roles, tools, modalities & contracts.",
    );
  }

  if (
    report.methodology &&
    (report.methodology.configured ||
      report.methodology.fitness.mode !== "off" ||
      report.methodology.appmap.enabled ||
      Boolean(report.methodology.companions?.enabledIds.length) ||
      Boolean(report.methodology.glossary?.enabled))
  ) {
    const m = report.methodology;
    const fitnessStatusLabel =
      m.fitness.mode === "error" &&
      (m.fitness.resolvedLinter === "none" ||
        !m.fitness.installed ||
        !m.fitness.configPresent)
        ? "ERROR (missing linter/config)"
        : `${m.fitness.mode} (linter=${m.fitness.resolvedLinter}, installed=${m.fitness.installed}, config=${m.fitness.configPresent}${m.fitness.baselinePresent ? ", baseline=present" : ""})`;
    lines.push(
      `  Methodology:  arch=${m.architecturePreset ?? "none"}, process=${m.processPreset ?? "none"}, invariants=${m.invariantsCount}, callChainIssues=${m.selfCheckIssues.length}`,
      `  Fitness:      stack=${m.fitness.stack}, ${fitnessStatusLabel}`,
      `  AppMap:       enabled=${m.appmap.enabled}, mode=${m.appmap.mode}, config=${m.appmap.configPresent}, goldTraces=${m.appmap.goldTracesPresent}, skills=${m.appmap.skillsInstalled.length}/${m.appmap.skillsInstalled.length + m.appmap.missingSkills.length}`,
    );
    if (m.builtinLayerScan) {
      lines.push(
        `  Layer Scan:   status=${m.builtinLayerScan.status}, files=${m.builtinLayerScan.scannedFiles}, edges=${m.builtinLayerScan.scannedEdges}, violations=${m.builtinLayerScan.violations.length}, suppressed=${m.builtinLayerScan.baselineSuppressed}`,
      );
    }
    if (m.companions && m.companions.enabledIds.length > 0) {
      lines.push(
        `  Companions:   enabled=[${m.companions.enabledIds.join(", ")}], mcp=${m.companions.enabledMcpCount}, estTokens=${m.companions.totalEstTokens} (${m.companions.level})`,
      );
    }
    if (m.glossary && m.glossary.enabled) {
      lines.push(
        `  Glossary:     path=${m.glossary.path}, status=${m.glossary.status}, size=${m.glossary.bytes}/${m.glossary.maxBytes}B`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

function formatGitignoreSummaryLine(gi: DoctorGitignoreReport): string {
  const managedCount = gi.activeTarget
    ? gi.targets[gi.activeTarget].managedPatterns.length
    : 0;
  const trackedSuffix = gi.hasTrackedFiles
    ? `, ${gi.trackedPaths.length} already-tracked path(s)`
    : "";
  if (gi.status === "isolated") {
    return `  Git Isolation: OK (${gi.activeTarget === "exclude" ? gi.git.excludeRelDisplay : ".gitignore"}, ${managedCount} pattern(s)${trackedSuffix})`;
  }
  if (gi.status === "partial") {
    return `  Git Isolation: PARTIAL (${gi.activeTarget === "exclude" ? gi.git.excludeRelDisplay : ".gitignore"}, ${managedCount} pattern(s)${trackedSuffix})`;
  }
  return `  Git Isolation: NOT CONFIGURED (run 'agent-studio doctor --gitignore' for solo isolation${trackedSuffix})`;
}

function formatDoctorGitignorePreviewText(
  preview: DoctorGitignorePreview,
): string {
  const lines: string[] = [
    `Agent Studio Doctor — Git Isolation Preview (${preview.targetDisplayPath})`,
    `  Action:   ${preview.action}${preview.canApply ? "" : ` (BLOCKED: ${preview.blockedReason ?? "cannot apply"})`}`,
    `  Patterns: ${preview.selectedPatterns.length}`,
  ];
  for (const pat of preview.selectedPatterns) {
    lines.push(`    - ${pat}`);
  }
  if (preview.renderedBlock) {
    lines.push("", "  Rendered block:", ...preview.renderedBlock.split("\n").map((l) => `    ${l}`));
  }
  if (preview.trackedPaths.length > 0) {
    lines.push(
      "",
      `  WARNING: ${preview.trackedPaths.length} file(s) are already tracked by Git (.gitignore does not untrack committed/staged files):`,
      ...preview.trackedPaths.slice(0, 15).map((p) => `    - ${p}`),
      ...(preview.trackedPaths.length > 15
        ? [`    ... and ${preview.trackedPaths.length - 15} more`]
        : []),
      ...(preview.remediationCommand
        ? ["", `  Run manually to untrack (keeps local files):`, `    ${preview.remediationCommand}`]
        : []),
    );
  }
  for (const w of preview.warnings) {
    lines.push(`  Warning: ${w}`);
  }
  return lines.join("\n") + "\n";
}

function formatDoctorGitignoreApplyText(
  result: DoctorGitignoreApplyResult,
): string {
  const lines: string[] = [
    `Agent Studio Doctor — Git Isolation (${result.targetDisplayPath})`,
    `  Result:   ${result.action} (${result.appliedPatterns.length} pattern(s))`,
  ];
  if (result.trackedPaths.length > 0) {
    lines.push(
      "",
      `  WARNING: ${result.trackedPaths.length} ignored path(s) remain tracked by Git:`,
      ...result.trackedPaths.slice(0, 15).map((p) => `    - ${p}`),
      ...(result.trackedPaths.length > 15
        ? [`    ... and ${result.trackedPaths.length - 15} more`]
        : []),
      ...(result.remediationCommand
        ? ["", "  Run manually to untrack (keeps local files):", `    ${result.remediationCommand}`]
        : []),
    );
  }
  for (const w of result.warnings) {
    lines.push(`  Warning: ${w}`);
  }
  return lines.join("\n") + "\n";
}

function formatDoctorGitignoreRemoveText(
  result: DoctorGitignoreRemoveResult,
): string {
  const lines: string[] = [
    `Agent Studio Doctor — Remove Git Isolation (${result.targetDisplayPath})`,
    `  Result:   ${result.action} (${result.removedPatterns.length} pattern(s) removed)`,
  ];
  for (const w of result.warnings) {
    lines.push(`  Warning: ${w}`);
  }
  return lines.join("\n") + "\n";
}

export async function runDoctor(
  args: string[],
): Promise<DoctorReport | DoctorGitignoreCliResult> {
  const parsed = parseDoctorArgs(args);
  const projectRoot = resolveProjectRootArg(parsed.projectRef);

  if (parsed.gitignore) {
    const target: DoctorGitignoreTarget = parsed.target ?? "gitignore";

    if (parsed.remove && parsed.dryRun) {
      const basePreview = previewDoctorGitignore(projectRoot, { target });
      const isBlocked = basePreview.action === "blocked";
      const removePreview: DoctorGitignorePreview = {
        ...basePreview,
        action: isBlocked
          ? "blocked"
          : basePreview.managedBlockPresent
            ? "remove"
            : "unchanged",
        canApply: isBlocked ? false : basePreview.managedBlockPresent,
        ...(isBlocked && basePreview.blockedReason
          ? { blockedReason: basePreview.blockedReason }
          : { blockedReason: undefined }),
        selectedPatterns: [],
        renderedBlock: "",
        trackedPaths: [],
        remediationCommand: null,
      };
      if (!isBlocked) {
        delete removePreview.blockedReason;
      }
      if (!parsed.quiet) {
        process.stdout.write(
          parsed.json
            ? JSON.stringify(removePreview, null, 2) + "\n"
            : formatDoctorGitignorePreviewText(removePreview),
        );
      }
      if (isBlocked) {
        throw new Error(
          removePreview.blockedReason ?? "Git isolation remove preview blocked.",
        );
      }
      return removePreview;
    }

    if (parsed.remove) {
      const result = removeDoctorGitignore(projectRoot, { target });
      if (!parsed.quiet) {
        process.stdout.write(
          parsed.json
            ? JSON.stringify(result, null, 2) + "\n"
            : formatDoctorGitignoreRemoveText(result),
        );
      }
      return result;
    }

    if (parsed.dryRun) {
      const preview = previewDoctorGitignore(projectRoot, {
        target,
        includeDocs: parsed.includeDocs,
        includeShared: parsed.includeShared,
      });
      if (!parsed.quiet) {
        process.stdout.write(
          parsed.json
            ? JSON.stringify(preview, null, 2) + "\n"
            : formatDoctorGitignorePreviewText(preview),
        );
      }
      if (!preview.canApply) {
        throw new Error(preview.blockedReason ?? "Git isolation preview blocked.");
      }
      return preview;
    }

    const result = applyDoctorGitignore(projectRoot, {
      target,
      includeDocs: parsed.includeDocs,
      includeShared: parsed.includeShared,
    });
    if (!parsed.quiet) {
      process.stdout.write(
        parsed.json
          ? JSON.stringify(result, null, 2) + "\n"
          : formatDoctorGitignoreApplyText(result),
      );
    }
    return result;
  }

  const report = buildDoctorReport(projectRoot);

  if (!parsed.quiet) {
    if (parsed.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatDoctorText(report));
    }
  }

  if (!report.ok) {
    process.exitCode = 1;
  }

  return report;
}
