import fs from "node:fs";
import path from "node:path";
import {
  WorkspaceNotConfiguredError,
  findProjectRootFromDir,
  inspectWorkspaceSetup,
  resolveProject,
} from "../../board/index.js";
import {
  assertContainedPath,
  compileTeam,
  loadTeamManifest,
  type CompileResult,
} from "../../compiler/index.js";
import { isSymlinkEscapingBase } from "../../compiler/shared.js";
import { getTeamYamlPath, withTeamYamlLock } from "../../models/store.js";
import {
  ArchitecturePresetIdSchema,
  COMPANION_CATALOG,
  CompanionIdSchema,
  FitnessLinterIdSchema,
  FitnessModeSchema,
  ProcessPresetIdSchema,
  RigorTierSchema,
  SafeRelativePosixPathSchema,
  TeamManifestSchema,
  applyArchitecturePresetToManifest,
  applyProcessPresetToManifest,
  computeCompanionContextTax,
  getArchitecturePreset,
  getProcessPreset,
  listArchitecturePresets,
  listProcessPresets,
  resolveCallRuleMode,
  validateCoreUseCaseCallChains,
  type ArchitectureCompanions,
  type ArchitectureGlossary,
  type ArchitecturePresetId,
  type ArchitectureProfile,
  type CallRuleMode,
  type CompanionId,
  type FitnessLinterId,
  type FitnessMode,
  type ProcessPresetId,
  type ProcessProfile,
  type ProcessProjectDesign,
  type RigorTier,
  type TeamManifest,
} from "../../schema/team.js";
import { detectRepoStack } from "../../templates/detect.js";
import {
  detectAppMapAvailability,
  evaluateFitnessStatus,
} from "../../templates/fitness.js";
import {
  FitnessConfigOverwriteError,
  UnsupportedCodegenStackError,
  writeFitnessConfig,
  type FitnessCodegenFormatInput,
} from "../../templates/fitness-codegen.js";
import {
  DEFAULT_GLOSSARY_MAX_BYTES,
  DEFAULT_GLOSSARY_PATH,
  inspectGlossaryStatus,
  scaffoldGlossaryIfMissing,
  type GlossaryScaffoldResult,
} from "../../templates/glossary.js";
import {
  scanArchitectureLayers,
  writeLayerBaseline,
  type WriteLayerBaselineResult,
} from "../../templates/layer-scanner.js";
import {
  renderAdrSkillTemplate,
  renderVolatilityAuditSkillTemplate,
} from "../../templates/skills.js";

export interface MethodologyCliOptions {
  quiet?: boolean;
  homeDir?: string;
  setExitCode?: boolean;
}

interface ParsedCliArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

class MethodologyConflictError extends Error {
  readonly errorCode = "CUSTOM_RULES_OVERWRITE_REQUIRED" as const;
  readonly conflicts: string[];

  constructor(conflicts: string[]) {
    super(
      `CUSTOM_RULES_OVERWRITE_REQUIRED: ${conflicts.join("; ")}. Pass --confirm to overwrite customized rules.`,
    );
    this.name = "MethodologyConflictError";
    this.conflicts = conflicts;
  }
}

function parseCliArgs(args: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eqIdx = raw.indexOf("=");
      let key: string;
      let value: string | boolean;
      if (eqIdx >= 0) {
        key = raw.slice(0, eqIdx);
        value = raw.slice(eqIdx + 1);
      } else {
        key = raw;
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i++;
        } else {
          value = true;
        }
      }
      const existing = flags[key];
      if (existing === undefined) {
        flags[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(String(value));
      } else {
        flags[key] = [String(existing), String(value)];
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function flagStr(
  flags: ParsedCliArgs["flags"],
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const v = flags[name];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length > 0) return v[v.length - 1];
    if (v === true) {
      throw new Error(`Missing value for --${name}.`);
    }
  }
  return undefined;
}

function flagStrList(
  flags: ParsedCliArgs["flags"],
  ...names: string[]
): string[] {
  const out: string[] = [];
  for (const name of names) {
    const v = flags[name];
    if (v === undefined) continue;
    if (v === true) {
      throw new Error(`Missing value for --${name}.`);
    }
    if (typeof v === "string") {
      out.push(v);
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (item === "true" && v.length === 1) {
          throw new Error(`Missing value for --${name}.`);
        }
        out.push(String(item));
      }
    }
  }
  return out;
}

function flagStrictInt(
  flags: ParsedCliArgs["flags"],
  ...names: string[]
): number | undefined {
  const raw = flagStr(flags, ...names);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer value "${raw}".`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Integer value out of range "${raw}".`);
  }
  return num;
}

function parseCompanionId(raw: string): CompanionId {
  const parsed = CompanionIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Unknown companion "${raw}". Expected one of: ${CompanionIdSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseCompanionToggleArg(raw: string): {
  id: CompanionId;
  enabled: boolean;
} {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(
      `Invalid --companion "${raw}". Expected "<id>=on|off" (e.g. --companion serena=on).`,
    );
  }
  const id = parseCompanionId(raw.slice(0, eqIdx));
  const state = raw.slice(eqIdx + 1).trim().toLowerCase();
  if (state === "on" || state === "true" || state === "1") {
    return { id, enabled: true };
  }
  if (state === "off" || state === "false" || state === "0") {
    return { id, enabled: false };
  }
  throw new Error(
    `Invalid companion state "${state}" for "${id}". Expected on or off.`,
  );
}

const VALID_CODEGEN_FORMATS: readonly FitnessCodegenFormatInput[] = [
  "auto",
  "dependency-cruiser",
  "import-linter",
  "archunit",
  "netarchtest",
];

function parseCodegenFormatFlag(raw: string): FitnessCodegenFormatInput {
  const trimmed = raw.trim() as FitnessCodegenFormatInput;
  if (!VALID_CODEGEN_FORMATS.includes(trimmed)) {
    throw new Error(
      `Invalid --format "${raw}". Expected one of: ${VALID_CODEGEN_FORMATS.join(", ")}.`,
    );
  }
  return trimmed;
}

function assertSafeProjectRelPath(
  projectRoot: string,
  relPath: string,
  label: string,
): string {
  const parsed = SafeRelativePosixPathSchema.safeParse(relPath);
  if (!parsed.success) {
    throw new Error(
      `Invalid ${label} "${relPath}": ${parsed.error.issues[0]?.message ?? "must be a safe relative POSIX path."}`,
    );
  }
  const absPath = assertContainedPath(projectRoot, parsed.data, label);
  if (isSymlinkEscapingBase(projectRoot, absPath, label)) {
    throw new Error(
      `Symlink escape blocked for ${label}: "${parsed.data}" resolves outside "${projectRoot}".`,
    );
  }
  return parsed.data;
}

function flagBoolPresence(
  flags: ParsedCliArgs["flags"],
  ...names: string[]
): boolean {
  for (const name of names) {
    const v = flags[name];
    if (v === true || v === "true" || v === "1") return true;
  }
  return false;
}

function flagStrictBool(
  flags: ParsedCliArgs["flags"],
  ...names: string[]
): boolean | undefined {
  for (const name of names) {
    const v = flags[name];
    if (v === undefined) continue;
    const raw = Array.isArray(v) ? v[v.length - 1] : v;
    if (raw === true || raw === "true" || raw === "1") return true;
    if (raw === false || raw === "false" || raw === "0") return false;
    throw new Error(
      `Invalid boolean value "${String(raw)}" for --${name}. Expected true or false.`,
    );
  }
  return undefined;
}

function resolveProjectRootArg(projectRef?: string): string {
  if (!projectRef) {
    return findProjectRootFromDir(process.cwd()) ?? path.resolve(process.cwd());
  }
  const directPath = path.resolve(projectRef);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isDirectory()) {
    return directPath;
  }
  return resolveProject(projectRef, undefined, {
    allowDefaultFallback: false,
    requireBoard: false,
  }).root;
}

function assertWorkspaceConfiguredForMethodology(projectRoot: string): void {
  const status = inspectWorkspaceSetup(projectRoot);
  if (status.state === "unconfigured" || status.state === "board_only") {
    throw new WorkspaceNotConfiguredError("WORKSPACE_NOT_CONFIGURED", status);
  }
  if (status.state === "manifest_invalid") {
    throw new WorkspaceNotConfiguredError("MANIFEST_INVALID", status);
  }
}

function parseArchPresetFlag(raw: string): ArchitecturePresetId {
  const parsed = ArchitecturePresetIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid architecture preset "${raw}". Expected one of: ${ArchitecturePresetIdSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseProcessPresetFlag(raw: string): ProcessPresetId {
  const parsed = ProcessPresetIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid process preset "${raw}". Expected one of: ${ProcessPresetIdSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseRigorFlag(raw: string): RigorTier {
  const parsed = RigorTierSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid rigor tier "${raw}". Expected one of: ${RigorTierSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseFitnessModeFlag(raw: string): FitnessMode {
  const parsed = FitnessModeSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid --fitness-mode "${raw}". Expected one of: ${FitnessModeSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseFitnessLinterFlag(raw: string): FitnessLinterId {
  const parsed = FitnessLinterIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid --fitness-linter "${raw}". Expected one of: ${FitnessLinterIdSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseAppMapModeFlag(raw: string): "off" | "advisory" | "gate" {
  const trimmed = raw.trim();
  if (trimmed === "off" || trimmed === "advisory" || trimmed === "gate") {
    return trimmed;
  }
  throw new Error(
    `Invalid --appmap-mode "${raw}". Expected one of: off, advisory, gate.`,
  );
}

function ensureSkillEntry(skills: string[], relDir: string, present: boolean): void {
  const normalized = relDir.replace(/\\/g, "/");
  const idx = skills.findIndex((s) => s.replace(/\\/g, "/") === normalized);
  if (present && idx === -1) {
    skills.push(normalized);
  } else if (!present && idx !== -1) {
    skills.splice(idx, 1);
  }
}

function syncMethodologySkillManifestEntries(
  manifest: TeamManifest,
  options?: { syncAdr?: boolean; syncVolatilityAudit?: boolean },
): { wantAdrFile: boolean; wantVolAuditFile: boolean } {
  const adrEnabled = manifest.process?.adr?.enabled;
  const volEnabled = manifest.process?.volatilityAudit?.enabled;

  let wantAdrFile = false;
  if (adrEnabled === true) {
    ensureSkillEntry(manifest.skills, "skills/adr", true);
    wantAdrFile = true;
  } else if (adrEnabled === false) {
    ensureSkillEntry(manifest.skills, "skills/adr", false);
  } else if (options?.syncAdr && manifest.process) {
    ensureSkillEntry(manifest.skills, "skills/adr", true);
    wantAdrFile = true;
  }

  let wantVolAuditFile = false;
  if (volEnabled === true) {
    ensureSkillEntry(manifest.skills, "skills/volatility-audit", true);
    wantVolAuditFile = true;
  } else if (volEnabled === false || options?.syncVolatilityAudit) {
    ensureSkillEntry(manifest.skills, "skills/volatility-audit", false);
  }

  return { wantAdrFile, wantVolAuditFile };
}

function scaffoldMissingMethodologySkillFiles(
  projectRoot: string,
  manifest: TeamManifest,
  flags: { wantAdrFile: boolean; wantVolAuditFile: boolean },
): string[] {
  const agentTeamDir = assertContainedPath(
    projectRoot,
    ".agent-team",
    ".agent-team directory",
  );
  const scaffolded: string[] = [];

  if (flags.wantAdrFile) {
    const adrRel = "skills/adr/SKILL.md";
    const adrAbs = assertContainedPath(agentTeamDir, adrRel, "ADR skill");
    if (!fs.existsSync(adrAbs)) {
      fs.mkdirSync(path.dirname(adrAbs), { recursive: true });
      fs.writeFileSync(adrAbs, renderAdrSkillTemplate(manifest), "utf8");
      scaffolded.push(adrRel);
    }
  }

  if (flags.wantVolAuditFile) {
    const volRel = "skills/volatility-audit/SKILL.md";
    const volAbs = assertContainedPath(
      agentTeamDir,
      volRel,
      "volatility-audit skill",
    );
    if (!fs.existsSync(volAbs)) {
      fs.mkdirSync(path.dirname(volAbs), { recursive: true });
      fs.writeFileSync(
        volAbs,
        renderVolatilityAuditSkillTemplate(manifest),
        "utf8",
      );
      scaffolded.push(volRel);
    }
  }

  return scaffolded;
}

function buildCallRuleSummary(arch: ArchitectureProfile): {
  defaultCallPolicy: "forbidden" | "allowed";
  closedLayers: boolean;
  matrix: Array<{ from: string; to: string; mode: CallRuleMode }>;
  selfCheckIssues: string[];
} {
  const matrix: Array<{ from: string; to: string; mode: CallRuleMode }> = [];
  for (const fromLayer of arch.layers) {
    for (const toLayer of arch.layers) {
      matrix.push({
        from: fromLayer.id,
        to: toLayer.id,
        mode: resolveCallRuleMode(arch, fromLayer.id, toLayer.id),
      });
    }
  }
  return {
    defaultCallPolicy: arch.defaultCallPolicy,
    closedLayers: arch.closedLayers,
    matrix,
    selfCheckIssues: validateCoreUseCaseCallChains(arch),
  };
}

function maybeSync(projectRoot: string, syncFlag: boolean): CompileResult | undefined {
  if (!syncFlag) return undefined;
  return compileTeam(projectRoot);
}

export async function runMethodologyCli(
  args: string[],
  options: MethodologyCliOptions = {},
): Promise<unknown> {
  const { positionals, flags } = parseCliArgs(args);
  const op = positionals[0] ?? "show";
  const asJson = flagBoolPresence(flags, "json");
  const quiet = Boolean(options.quiet || flagBoolPresence(flags, "quiet"));

  const emit = (data: unknown, textLines: string[]): unknown => {
    if (!quiet) {
      process.stdout.write(
        asJson ? JSON.stringify(data, null, 2) + "\n" : textLines.join("\n") + "\n",
      );
    }
    return data;
  };

  if (op === "presets") {
    const architecture = listArchitecturePresets();
    const processPresets = listProcessPresets();
    const payload = {
      ok: true,
      architecture,
      process: processPresets,
    };
    const lines: string[] = [
      `Architecture Presets (${architecture.length}):`,
      ...architecture.map(
        (p) =>
          `  - ${p.id} (${p.label}): ${p.description}`,
      ),
      "",
      `Process Presets (${processPresets.length}):`,
      ...processPresets.map(
        (p) =>
          `  - ${p.id} (${p.label}): ${p.description}`,
      ),
    ];
    return emit(payload, lines);
  }

  const projectRef = flagStr(flags, "dir", "project");
  const projectRoot = resolveProjectRootArg(projectRef);
  assertWorkspaceConfiguredForMethodology(projectRoot);

  switch (op) {
    case "show": {
      const manifest = loadTeamManifest(projectRoot);
      const detected = detectRepoStack(projectRoot);
      const arch = manifest.architecture ?? null;
      const proc = manifest.process ?? null;
      const callRuleSummary = arch ? buildCallRuleSummary(arch) : null;
      const fitness = evaluateFitnessStatus(
        projectRoot,
        arch?.fitnessFunctions ?? { mode: "off", linter: "auto" },
        detected.stack,
        { archLayersCount: arch?.layers.length ?? 0 },
      );
      const appmapCfg = arch?.runtimeVerification?.appmap;
      const appmap = detectAppMapAvailability(projectRoot, {
        configPath: appmapCfg?.configPath,
        goldTracesDir: appmapCfg?.goldTracesDir,
        requiredSkills: appmapCfg?.skills,
        homeDir: options.homeDir,
      });

      const payload = {
        ok: true,
        projectId: manifest.project.id,
        projectRoot,
        configured: Boolean(arch || proc),
        architecture: arch,
        process: proc,
        callRuleSummary,
        fitness,
        appmap: {
          enabled: Boolean(appmapCfg?.enabled),
          mode: appmapCfg?.mode ?? "off",
          ...appmap,
        },
      };

      const lines: string[] = [
        `Agent Studio Methodology — ${manifest.project.title} (${manifest.project.id})`,
        `  Architecture: ${arch ? `${arch.preset} (strategy=${arch.decompositionStrategy}, closedLayers=${arch.closedLayers}, layers=${arch.layers.length}, invariants=${arch.invariants.length})` : "unconfigured"}`,
        `  Process:      ${proc ? `${proc.preset} (rigor=${proc.ceremonyPolicy.defaultTier}, phases=${proc.phases.length}, adr=${proc.adr?.enabled !== false ? "on" : "off"}, volatilityAudit=${proc.volatilityAudit?.enabled ? "on" : "off"})` : "unconfigured"}`,
        `  Fitness:      stack=${fitness.stack}, mode=${fitness.configured?.mode ?? "off"}, linter=${fitness.configured?.linter ?? "auto"} (resolved=${fitness.configured?.resolvedLinter ?? "none"}, installed=${fitness.configured?.installed ?? false}, config=${fitness.configured?.configPresent ?? false})`,
        `  AppMap:       enabled=${Boolean(appmapCfg?.enabled)}, mode=${appmapCfg?.mode ?? "off"}, config=${appmap.configPresent}, goldTraces=${appmap.goldTracesPresent}, skills=${appmap.skillsInstalled.length}/${appmap.skillsInstalled.length + appmap.missingSkills.length}`,
      ];
      if (callRuleSummary && callRuleSummary.selfCheckIssues.length > 0) {
        lines.push("  Call-Chain Issues:");
        for (const issue of callRuleSummary.selfCheckIssues) {
          lines.push(`    - ${issue}`);
        }
      }
      if (fitness.recommendations.length > 0) {
        lines.push("  Fitness Recommendations:");
        for (const rec of fitness.recommendations) {
          lines.push(
            `    - ${rec.linter} (installed=${rec.installed}, config=${rec.configPresent}, recommendedMode=${rec.recommendedMode}): ${rec.recommendedCommand}`,
          );
        }
      }
      return emit(payload, lines);
    }

    case "apply-preset": {
      const archRaw = flagStr(flags, "arch", "arch-preset");
      const processRaw = flagStr(flags, "process", "process-preset");
      const rigorRaw = flagStr(flags, "rigor");
      const confirmOverwrite = flagBoolPresence(flags, "confirm");
      const resetAll = flagBoolPresence(flags, "reset-all", "resetAll");
      const syncFlag = flagBoolPresence(flags, "sync");

      if (!archRaw && !processRaw) {
        throw new Error(
          "Usage: agent-studio methodology apply-preset [--arch <id>] [--process <id>] [--rigor <tier>] [--confirm] [--reset-all] [--sync] [--dir <path>] [--json]",
        );
      }

      const archPresetId = archRaw ? parseArchPresetFlag(archRaw) : undefined;
      const processPresetId = processRaw
        ? parseProcessPresetFlag(processRaw)
        : undefined;
      const rigorTier = rigorRaw ? parseRigorFlag(rigorRaw) : undefined;

      const teamYamlPath = getTeamYamlPath(projectRoot);
      let warnings: string[] = [];
      let scaffoldedSkills: string[] = [];

      let updated: {
        architecture: ArchitectureProfile | undefined;
        process: ProcessProfile | undefined;
        skills: string[];
      };

      try {
        updated = await withTeamYamlLock(teamYamlPath, (manifest) => {
          const allConflicts: string[] = [];
          const stepWarnings: string[] = [];

          let nextArch = manifest.architecture;
          if (archPresetId) {
            const archRes = applyArchitecturePresetToManifest(
              manifest.architecture,
              archPresetId,
              { confirmOverwrite, resetAll },
            );
            if (!archRes.ok) {
              allConflicts.push(...archRes.conflicts);
            } else {
              nextArch = archRes.profile;
              stepWarnings.push(...archRes.warnings);
            }
          }

          let nextProc = manifest.process;
          if (processPresetId) {
            const procRes = applyProcessPresetToManifest(
              manifest.process,
              processPresetId,
              { confirmOverwrite, resetAll },
            );
            if (!procRes.ok) {
              allConflicts.push(...procRes.conflicts);
            } else {
              nextProc = procRes.profile;
              stepWarnings.push(...procRes.warnings);
            }
          }

          if (allConflicts.length > 0) {
            throw new MethodologyConflictError(allConflicts);
          }

          if (rigorTier) {
            if (!nextProc) {
              nextProc = getProcessPreset("agile-scrum").profile;
            }
            nextProc.ceremonyPolicy.defaultTier = rigorTier;
          }

          if (nextArch !== undefined) {
            manifest.architecture = nextArch;
          }
          if (nextProc !== undefined) {
            manifest.process = nextProc;
          }

          const skillFlags = syncMethodologySkillManifestEntries(manifest, {
            syncAdr: Boolean(processPresetId || rigorTier),
            syncVolatilityAudit: Boolean(processPresetId),
          });

          const validated = TeamManifestSchema.parse(manifest);
          scaffoldedSkills = scaffoldMissingMethodologySkillFiles(
            projectRoot,
            validated,
            skillFlags,
          );
          warnings = stepWarnings;

          return {
            architecture: validated.architecture,
            process: validated.process,
            skills: [...validated.skills],
          };
        });
      } catch (err) {
        if (err instanceof MethodologyConflictError) {
          if (options.setExitCode !== false) {
            process.exitCode = 1;
          }
          const conflictPayload = {
            ok: false,
            errorCode: err.errorCode,
            conflicts: err.conflicts,
          };
          if (!quiet) {
            if (asJson) {
              process.stdout.write(JSON.stringify(conflictPayload, null, 2) + "\n");
            } else {
              process.stderr.write(
                `[agent-studio] ${err.message}\n`,
              );
            }
          }
          return conflictPayload;
        }
        throw err;
      }

      const compileResult = maybeSync(projectRoot, syncFlag);
      const payload = {
        ok: true,
        projectRoot,
        architecture: updated.architecture ?? null,
        process: updated.process ?? null,
        skills: updated.skills,
        scaffoldedSkills,
        warnings,
        ...(compileResult ? { compileResult } : {}),
      };
      const lines = [
        `[agent-studio] Applied methodology preset(s) in ${projectRoot}`,
        ...(updated.architecture
          ? [`  Architecture: ${updated.architecture.preset}`]
          : []),
        ...(updated.process
          ? [
              `  Process:      ${updated.process.preset} (rigor=${updated.process.ceremonyPolicy.defaultTier})`,
            ]
          : []),
        ...(scaffoldedSkills.length > 0
          ? [`  Scaffolded:   ${scaffoldedSkills.join(", ")}`]
          : []),
        ...warnings.map((w) => `  Warning:      ${w}`),
        ...(compileResult
          ? [`  Synced:       ${compileResult.totalFiles} IDE files.`]
          : []),
      ];
      return emit(payload, lines);
    }

    case "set": {
      const clearArch = flagBoolPresence(flags, "clear-arch", "clearArch");
      const clearProcess = flagBoolPresence(flags, "clear-process", "clearProcess");

      const rigorRaw = flagStr(flags, "rigor");
      const closedLayers = flagStrictBool(flags, "closed-layers", "closedLayers");
      const callChainValidation = flagStrictBool(
        flags,
        "call-chain-validation",
        "callChainValidation",
      );
      const skipInterview = flagStrictBool(
        flags,
        "skip-interview-when-spec-exists",
        "skip-interview",
        "skipInterviewWhenSpecExists",
      );
      const intentPlans = flagStrictBool(
        flags,
        "intent-level-plans",
        "intent-plans",
        "intentLevelPlansOnly",
      );
      const reverseCheck = flagStrictBool(
        flags,
        "reverse-consistency",
        "reverse-check",
        "reverse-consistency-check",
        "reverseConsistencyCheck",
      );
      const adrEnabled = flagStrictBool(flags, "adr-enabled", "adrEnabled");
      const adrDir = flagStr(flags, "adr-dir", "adrDir");
      const volatilityAuditEnabled = flagStrictBool(
        flags,
        "volatility-audit-enabled",
        "volatility-audit",
        "volatilityAuditEnabled",
      );
      const fitnessModeRaw = flagStr(flags, "fitness-mode", "fitnessMode");
      const fitnessLinterRaw = flagStr(flags, "fitness-linter", "fitnessLinter");
      const fitnessCmd = flagStr(
        flags,
        "fitness-cmd",
        "fitness-command",
        "fitnessCommand",
      );
      const fitnessBaseline = flagStr(
        flags,
        "fitness-baseline",
        "fitness-baseline-file",
        "fitnessBaselineFile",
      );
      const appmapEnabled = flagStrictBool(
        flags,
        "appmap-enabled",
        "appmapEnabled",
      );
      const appmapModeRaw = flagStr(flags, "appmap-mode", "appmapMode");
      const companionEntries = flagStrList(flags, "companion").map(
        parseCompanionToggleArg,
      );
      const enableCompanions = flagStrList(
        flags,
        "enable-companion",
        "companion-enable",
        "enableCompanion",
      ).map(parseCompanionId);
      const disableCompanions = flagStrList(
        flags,
        "disable-companion",
        "companion-disable",
        "disableCompanion",
      ).map(parseCompanionId);
      const glossaryEnabled = flagStrictBool(
        flags,
        "glossary-enabled",
        "glossaryEnabled",
      );
      const glossaryPathRaw = flagStr(flags, "glossary-path", "glossaryPath");
      const glossaryMaxBytes = flagStrictInt(
        flags,
        "glossary-max-bytes",
        "glossaryMaxBytes",
      );
      const scaffoldGlossary = flagBoolPresence(
        flags,
        "scaffold-glossary",
        "scaffoldGlossary",
      );
      const projectDesignEnabled = flagStrictBool(
        flags,
        "project-design-enabled",
        "projectDesignEnabled",
      );
      const bottleneckThreshold = flagStrictInt(
        flags,
        "bottleneck-threshold",
        "bottleneckThreshold",
      );
      const syncFlag = flagBoolPresence(flags, "sync");

      const companionUpdates: Array<{ id: CompanionId; enabled: boolean }> = [
        ...companionEntries,
        ...enableCompanions.map((id) => ({ id, enabled: true })),
        ...disableCompanions.map((id) => ({ id, enabled: false })),
      ];

      const glossaryPath =
        glossaryPathRaw !== undefined
          ? assertSafeProjectRelPath(
              projectRoot,
              glossaryPathRaw,
              "glossary path",
            )
          : undefined;
      if (
        glossaryMaxBytes !== undefined &&
        (glossaryMaxBytes < 512 || glossaryMaxBytes > 32768)
      ) {
        throw new Error(
          `Invalid --glossary-max-bytes "${glossaryMaxBytes}". Expected integer between 512 and 32768.`,
        );
      }
      if (
        bottleneckThreshold !== undefined &&
        (bottleneckThreshold < 2 || bottleneckThreshold > 20)
      ) {
        throw new Error(
          `Invalid --bottleneck-threshold "${bottleneckThreshold}". Expected integer between 2 and 20.`,
        );
      }

      const hasArchMutation =
        closedLayers !== undefined ||
        callChainValidation !== undefined ||
        fitnessModeRaw !== undefined ||
        fitnessLinterRaw !== undefined ||
        fitnessCmd !== undefined ||
        fitnessBaseline !== undefined ||
        appmapEnabled !== undefined ||
        appmapModeRaw !== undefined ||
        companionUpdates.length > 0 ||
        glossaryEnabled !== undefined ||
        glossaryPath !== undefined ||
        glossaryMaxBytes !== undefined;

      const hasProcessMutation =
        rigorRaw !== undefined ||
        skipInterview !== undefined ||
        intentPlans !== undefined ||
        reverseCheck !== undefined ||
        adrEnabled !== undefined ||
        adrDir !== undefined ||
        volatilityAuditEnabled !== undefined ||
        projectDesignEnabled !== undefined ||
        bottleneckThreshold !== undefined;

      if (
        !clearArch &&
        !clearProcess &&
        !hasArchMutation &&
        !hasProcessMutation &&
        !scaffoldGlossary
      ) {
        throw new Error(
          "No methodology options specified for `set`. Pass one or more of: --rigor, --closed-layers, --call-chain-validation, --skip-interview-when-spec-exists, --intent-level-plans, --reverse-consistency, --adr-enabled, --adr-dir, --volatility-audit-enabled, --fitness-mode, --fitness-linter, --fitness-cmd, --fitness-baseline, --appmap-enabled, --appmap-mode, --companion, --enable-companion, --disable-companion, --glossary-enabled, --glossary-path, --glossary-max-bytes, --scaffold-glossary, --project-design-enabled, --bottleneck-threshold, --clear-arch, --clear-process.",
        );
      }

      if (clearArch && hasArchMutation) {
        throw new Error(
          "Cannot combine --clear-arch with architecture field updates in the same `set` call.",
        );
      }
      if (clearProcess && hasProcessMutation) {
        throw new Error(
          "Cannot combine --clear-process with process field updates in the same `set` call.",
        );
      }

      const rigorTier = rigorRaw ? parseRigorFlag(rigorRaw) : undefined;
      const fitnessMode = fitnessModeRaw
        ? parseFitnessModeFlag(fitnessModeRaw)
        : undefined;
      const fitnessLinter = fitnessLinterRaw
        ? parseFitnessLinterFlag(fitnessLinterRaw)
        : undefined;
      const appmapMode = appmapModeRaw
        ? parseAppMapModeFlag(appmapModeRaw)
        : undefined;

      const teamYamlPath = getTeamYamlPath(projectRoot);
      let scaffoldedSkills: string[] = [];

      const updated = await withTeamYamlLock(teamYamlPath, (manifest) => {
        if (clearArch) {
          delete manifest.architecture;
        } else if (hasArchMutation) {
          const arch: ArchitectureProfile =
            manifest.architecture ??
            getArchitecturePreset("modular-monolith").profile;

          if (closedLayers !== undefined) {
            arch.closedLayers = closedLayers;
          }
          if (callChainValidation !== undefined) {
            arch.callChainValidation = callChainValidation;
          }
          if (
            fitnessMode !== undefined ||
            fitnessLinter !== undefined ||
            fitnessCmd !== undefined ||
            fitnessBaseline !== undefined
          ) {
            const fitness = arch.fitnessFunctions ?? {
              mode: "off",
              linter: "auto",
            };
            if (fitnessMode !== undefined) fitness.mode = fitnessMode;
            if (fitnessLinter !== undefined) fitness.linter = fitnessLinter;
            if (fitnessCmd !== undefined) fitness.command = fitnessCmd;
            if (fitnessBaseline !== undefined) {
              fitness.baselineFile = fitnessBaseline;
            }
            arch.fitnessFunctions = fitness;
          }
          if (appmapEnabled !== undefined || appmapMode !== undefined) {
            const runtime = arch.runtimeVerification ?? {};
            const appmap = runtime.appmap ?? {
              enabled: false,
              mode: "advisory" as const,
              goldTracesDir: "gold_traces",
              configPath: "appmap.yml",
              skills: ["appmap-review", "appmap-analyze"] as const,
            };
            if (appmapMode !== undefined) {
              appmap.mode = appmapMode;
              if (appmapEnabled === undefined) {
                appmap.enabled = appmapMode !== "off";
              }
            }
            if (appmapEnabled !== undefined) {
              appmap.enabled = appmapEnabled;
            }
            runtime.appmap = {
              ...appmap,
              skills: [...appmap.skills],
            };
            arch.runtimeVerification = runtime;
          }
          if (companionUpdates.length > 0) {
            const companions: ArchitectureCompanions = {
              ...(arch.companions ?? {}),
            };
            for (const upd of companionUpdates) {
              const existing = companions[upd.id];
              companions[upd.id] = {
                ...(existing ?? {}),
                enabled: upd.enabled,
              };
            }
            arch.companions = companions;
          }
          if (
            glossaryEnabled !== undefined ||
            glossaryPath !== undefined ||
            glossaryMaxBytes !== undefined
          ) {
            const prevGlossary: ArchitectureGlossary = arch.glossary ?? {
              enabled: false,
              path: DEFAULT_GLOSSARY_PATH,
              maxBytes: DEFAULT_GLOSSARY_MAX_BYTES,
            };
            arch.glossary = {
              enabled: glossaryEnabled ?? prevGlossary.enabled,
              path: glossaryPath ?? prevGlossary.path,
              maxBytes: glossaryMaxBytes ?? prevGlossary.maxBytes,
            };
          }
          manifest.architecture = arch;
        }

        if (clearProcess) {
          delete manifest.process;
        } else if (hasProcessMutation) {
          const proc: ProcessProfile =
            manifest.process ?? getProcessPreset("agile-scrum").profile;

          if (rigorTier !== undefined) {
            proc.ceremonyPolicy.defaultTier = rigorTier;
          }
          if (skipInterview !== undefined) {
            proc.ceremonyPolicy.skipInterviewWhenSpecExists = skipInterview;
          }
          if (intentPlans !== undefined) {
            proc.ceremonyPolicy.intentLevelPlansOnly = intentPlans;
          }
          if (reverseCheck !== undefined) {
            proc.ceremonyPolicy.reverseConsistencyCheck = reverseCheck;
          }
          if (adrEnabled !== undefined || adrDir !== undefined) {
            const adr = proc.adr ?? {
              enabled: true,
              directory: "docs/adr",
              statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
              requireForRigorTiers: ["architectural"],
            };
            if (adrEnabled !== undefined) adr.enabled = adrEnabled;
            if (adrDir !== undefined) adr.directory = adrDir;
            proc.adr = adr;
          }
          if (volatilityAuditEnabled !== undefined) {
            const vol = proc.volatilityAudit ?? {
              enabled: false,
              reportMode: "ephemeral-html",
              handoffToGrillMe: true,
              includeGitChurnAnalysis: true,
            };
            vol.enabled = volatilityAuditEnabled;
            proc.volatilityAudit = vol;
          }
          if (
            projectDesignEnabled !== undefined ||
            bottleneckThreshold !== undefined
          ) {
            const prevPd: ProcessProjectDesign = proc.projectDesign ?? {
              enabled: false,
              showCriticalPath: true,
              earnedValue: true,
              bottleneckThreshold: 3,
            };
            proc.projectDesign = {
              ...prevPd,
              ...(projectDesignEnabled !== undefined
                ? { enabled: projectDesignEnabled }
                : {}),
              ...(bottleneckThreshold !== undefined
                ? { bottleneckThreshold }
                : {}),
            };
          }
          manifest.process = proc;
        }

        const skillFlags = syncMethodologySkillManifestEntries(manifest, {
          syncAdr: adrEnabled !== undefined || clearProcess,
          syncVolatilityAudit:
            volatilityAuditEnabled !== undefined || clearProcess,
        });

        const validated = TeamManifestSchema.parse(manifest);
        scaffoldedSkills = scaffoldMissingMethodologySkillFiles(
          projectRoot,
          validated,
          skillFlags,
        );

        return {
          manifest: validated,
          architecture: validated.architecture,
          process: validated.process,
          skills: [...validated.skills],
        };
      });

      const glossaryScaffold: GlossaryScaffoldResult | undefined =
        scaffoldGlossary
          ? scaffoldGlossaryIfMissing(projectRoot, updated.manifest)
          : undefined;
      const glossaryStatus =
        updated.architecture?.glossary?.enabled || scaffoldGlossary
          ? inspectGlossaryStatus(projectRoot, updated.architecture?.glossary)
          : undefined;

      const compileResult = maybeSync(projectRoot, syncFlag);
      const payload = {
        ok: true,
        projectRoot,
        architecture: updated.architecture ?? null,
        process: updated.process ?? null,
        skills: updated.skills,
        scaffoldedSkills,
        ...(glossaryScaffold ? { glossaryScaffold } : {}),
        ...(glossaryStatus ? { glossaryStatus } : {}),
        ...(compileResult ? { compileResult } : {}),
      };
      const lines = [
        `[agent-studio] Updated methodology settings in ${projectRoot}`,
        `  Architecture: ${updated.architecture ? updated.architecture.preset : "cleared/unconfigured"}`,
        `  Process:      ${updated.process ? `${updated.process.preset} (rigor=${updated.process.ceremonyPolicy.defaultTier})` : "cleared/unconfigured"}`,
        ...(scaffoldedSkills.length > 0
          ? [`  Scaffolded:   ${scaffoldedSkills.join(", ")}`]
          : []),
        ...(glossaryScaffold
          ? [
              `  Glossary:     ${glossaryScaffold.status} (${glossaryScaffold.path}, ${glossaryScaffold.bytes} B)`,
            ]
          : []),
        ...(compileResult
          ? [`  Synced:       ${compileResult.totalFiles} IDE files.`]
          : []),
      ];
      return emit(payload, lines);
    }

    case "generate-fitness": {
      const formatRaw = flagStr(flags, "format") ?? "auto";
      const format = parseCodegenFormatFlag(formatRaw);
      const outPath = flagStr(flags, "out", "out-path", "outPath");
      const dryRun = flagBoolPresence(flags, "dry-run", "dryRun");
      const force = flagBoolPresence(flags, "force");

      const manifest = loadTeamManifest(projectRoot);
      if (!manifest.architecture) {
        throw new Error(
          "No architecture profile configured in .agent-team/team.yaml. Apply an architecture preset first (e.g. 'agent-studio methodology apply-preset --arch idesign').",
        );
      }

      try {
        const result = writeFitnessConfig({
          projectRoot,
          architecture: manifest.architecture,
          format,
          ...(outPath !== undefined ? { outPath } : {}),
          dryRun,
          force,
        });
        const lines = [
          `[agent-studio] Boundary fitness config (${result.format}): ${result.status}`,
          `  Path:   ${result.outPath}`,
          `  Rules:  ${result.ruleCount} forbidden, ${result.asyncOrEventCount} async/event note(s)`,
          `  Wrote:  ${result.wrote ? "yes" : "no"}${result.conflictReason ? ` (${result.conflictReason})` : ""}`,
        ];
        return emit(result, lines);
      } catch (err) {
        if (err instanceof FitnessConfigOverwriteError) {
          if (options.setExitCode !== false) {
            process.exitCode = 1;
          }
          const conflictPayload = {
            ok: false,
            errorCode: err.errorCode,
            path: err.path,
            reason: err.reason,
            error: err.message,
          };
          if (!quiet) {
            if (asJson) {
              process.stdout.write(
                JSON.stringify(conflictPayload, null, 2) + "\n",
              );
            } else {
              process.stderr.write(`[agent-studio] ${err.message}\n`);
            }
          }
          return conflictPayload;
        }
        if (err instanceof UnsupportedCodegenStackError) {
          if (options.setExitCode !== false) {
            process.exitCode = 1;
          }
          const stackPayload = {
            ok: false,
            errorCode: err.code,
            ecosystem: err.ecosystem,
            error: err.message,
          };
          if (!quiet) {
            if (asJson) {
              process.stdout.write(
                JSON.stringify(stackPayload, null, 2) + "\n",
              );
            } else {
              process.stderr.write(`[agent-studio] ${err.message}\n`);
            }
          }
          return stackPayload;
        }
        throw err;
      }
    }

    case "scan-layers": {
      const baselineRaw = flagStr(flags, "baseline", "baseline-file", "baselineFile");
      const writeBaseline = flagBoolPresence(
        flags,
        "write-baseline",
        "writeBaseline",
      );
      const strict = flagBoolPresence(flags, "strict");

      const baselineArg =
        baselineRaw !== undefined
          ? assertSafeProjectRelPath(projectRoot, baselineRaw, "layer baseline")
          : undefined;

      const manifest = loadTeamManifest(projectRoot);
      if (!manifest.architecture) {
        throw new Error(
          "No architecture profile configured in .agent-team/team.yaml. Apply an architecture preset first.",
        );
      }

      const modeOverride: FitnessMode | undefined = strict ? "error" : undefined;
      let baselineWritten: WriteLayerBaselineResult | undefined;
      let scan;
      if (writeBaseline) {
        const rawScan = scanArchitectureLayers(
          projectRoot,
          manifest.architecture,
          {
            ignoreBaseline: true,
            ...(modeOverride ? { mode: modeOverride } : {}),
          },
        );
        baselineWritten = writeLayerBaseline(
          projectRoot,
          rawScan,
          baselineArg ?? manifest.architecture.fitnessFunctions?.baselineFile,
        );
        scan = scanArchitectureLayers(projectRoot, manifest.architecture, {
          baselineFile: baselineWritten.baselineFile,
          ...(modeOverride ? { mode: modeOverride } : {}),
        });
      } else {
        scan = scanArchitectureLayers(projectRoot, manifest.architecture, {
          ...(baselineArg ? { baselineFile: baselineArg } : {}),
          ...(modeOverride ? { mode: modeOverride } : {}),
        });
      }

      if (scan.status === "fail" && options.setExitCode !== false) {
        process.exitCode = 1;
      }

      const payload = {
        ...scan,
        projectRoot,
        scan,
        ...(baselineWritten ? { baselineWritten } : {}),
      };
      const lines = [
        `[agent-studio] Layer scan: status=${scan.status} (mode=${scan.mode})`,
        `  Scanned:    ${scan.scannedFiles} file(s), ${scan.scannedEdges} cross-file edge(s), ${scan.asyncOrEventEdges} async/event exempt`,
        `  Violations: ${scan.violations.length} unsuppressed, ${scan.baselineSuppressed} baseline-suppressed`,
        ...(baselineWritten
          ? [
              `  Baseline:   wrote ${baselineWritten.count} edge(s) to ${baselineWritten.baselineFile}`,
            ]
          : []),
        ...scan.violations
          .slice(0, 15)
          .map(
            (v) =>
              `  - [${v.fromLayer} -> ${v.toLayer}] ${v.fromFile}:${v.line} imports "${v.specifier}" (${v.toFile})`,
          ),
      ];
      return emit(payload, lines);
    }

    case "companions": {
      const manifest = loadTeamManifest(projectRoot);
      const configured = manifest.architecture?.companions ?? {};
      const contextTax = computeCompanionContextTax(
        manifest.architecture?.companions,
      );
      const payload = {
        ok: true,
        projectId: manifest.project.id,
        projectRoot,
        catalog: COMPANION_CATALOG,
        configured,
        enabledIds: contextTax.enabledIds,
        contextTax,
      };
      const lines = [
        `Agent Studio Companions — ${manifest.project.title} (${manifest.project.id})`,
        `  Context Tax: ${contextTax.level.toUpperCase()} (~${contextTax.totalEstTokens} tok/turn, ${contextTax.enabledMcpCount} MCP server(s))`,
        ...COMPANION_CATALOG.map((entry) => {
          const active = Boolean(configured[entry.id]?.enabled);
          const taxLabel =
            entry.estTokens > 0 ? `~${entry.estTokens} tok` : "0 tok";
          return `  - [${active ? "ON " : "off"}] ${entry.id} (${entry.kind}, ${taxLabel}): ${entry.description}`;
        }),
        ...contextTax.warnings.map((w) => `  Warning: ${w}`),
      ];
      return emit(payload, lines);
    }

    default:
      throw new Error(
        `Unknown methodology subcommand "${op}". Expected presets|show|apply-preset|set|generate-fitness|scan-layers|companions.`,
      );
  }
}
