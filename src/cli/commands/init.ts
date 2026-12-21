import fs from "node:fs";
import path from "node:path";
import {
  registerProject,
  type RegisteredProject,
} from "../../board/registry.js";
import { initBoardFile } from "../../board/store.js";
import {
  installGlobalSetupAgent,
  detectInstalledIdes,
  type GlobalInstallResult,
} from "../../compiler/global-install.js";
import { compileTeam, type CompileResult } from "../../compiler/index.js";
import { assertContainedPath } from "../../compiler/shared.js";
import {
  assertSafeRelativeKey,
  readInstallManifestSync,
  sha256FileBytes,
  writeInstallManifestSync,
} from "../../schema/install-manifest.js";
import {
  ArchitecturePresetIdSchema,
  IdeTargetSchema,
  ProcessPresetIdSchema,
  RigorTierSchema,
  type ArchitecturePresetId,
  type IdeTarget,
  type ProcessPresetId,
  type RigorTier,
} from "../../schema/team.js";
import { isProtectedWorkspaceRoot } from "../../server/mockups.js";
import {
  ensureWorkspaceGitignore,
  scaffoldAgentTeam,
  type ScaffoldTeamResult,
} from "../../templates/manifest.js";
import {
  parseSkillPackIds,
  type SkillPackId,
} from "../../templates/presets.js";
import {
  buildDoctorReport,
  type DoctorReport,
} from "./doctor.js";

const ALL_IDES: IdeTarget[] = ["antigravity", "claude-code", "copilot-vscode"];

export interface InitCommandResult {
  ok: boolean;
  globalResult?: GlobalInstallResult;
  projectRoot?: string;
  targets?: IdeTarget[];
  scaffold?: ScaffoldTeamResult;
  boardCreated?: boolean;
  boardPreserved?: boolean;
  registeredProject?: RegisteredProject;
  compileResult?: CompileResult;
  doctorReport?: DoctorReport;
}

function parseIdeList(raw: string): IdeTarget[] {
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("Expected at least one IDE target for --ides.");
  }
  return tokens.map((token) => IdeTargetSchema.parse(token));
}

function parseArchitecturePreset(raw: string): ArchitecturePresetId {
  const parsed = ArchitecturePresetIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid --arch-preset "${raw}". Expected one of: ${ArchitecturePresetIdSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseProcessPreset(raw: string): ProcessPresetId {
  const parsed = ProcessPresetIdSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid --process-preset "${raw}". Expected one of: ${ProcessPresetIdSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function parseRigorTier(raw: string): RigorTier {
  const parsed = RigorTierSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new Error(
      `Invalid --rigor "${raw}". Expected one of: ${RigorTierSchema.options.join(", ")}.`,
    );
  }
  return parsed.data;
}

function requireFlagValue(flag: string, next: string | undefined): string {
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return next;
}

function parseInitArgs(args: string[]): {
  projectDir?: string;
  ides?: IdeTarget[];
  global: boolean;
  nonInteractive: boolean;
  force: boolean;
  id?: string;
  title?: string;
  archPreset?: ArchitecturePresetId;
  processPreset?: ProcessPresetId;
  rigorTier?: RigorTier;
  skillPacks?: SkillPackId[];
  json: boolean;
  quiet: boolean;
} {
  let projectDir: string | undefined;
  let ides: IdeTarget[] | undefined;
  let global = false;
  let nonInteractive = false;
  let force = false;
  let id: string | undefined;
  let title: string | undefined;
  let archPreset: ArchitecturePresetId | undefined;
  let processPreset: ProcessPresetId | undefined;
  let rigorTier: RigorTier | undefined;
  const rawSkillPacks: string[] = [];
  let json = false;
  let quiet = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (token === "--global") {
      global = true;
    } else if (token === "--non-interactive") {
      nonInteractive = true;
    } else if (token === "--force") {
      force = true;
    } else if (token === "--json") {
      json = true;
    } else if (token === "--quiet") {
      quiet = true;
    } else if (token === "--project" && args[i + 1]) {
      projectDir = args[++i];
    } else if (token.startsWith("--project=")) {
      projectDir = token.slice("--project=".length);
    } else if (token === "--ides" && args[i + 1]) {
      ides = parseIdeList(args[++i]!);
    } else if (token.startsWith("--ides=")) {
      ides = parseIdeList(token.slice("--ides=".length));
    } else if (token === "--id" && args[i + 1]) {
      id = args[++i];
    } else if (token.startsWith("--id=")) {
      id = token.slice("--id=".length);
    } else if (token === "--title" && args[i + 1]) {
      title = args[++i];
    } else if (token.startsWith("--title=")) {
      title = token.slice("--title=".length);
    } else if (token === "--arch-preset") {
      archPreset = parseArchitecturePreset(requireFlagValue("--arch-preset", args[++i]));
    } else if (token.startsWith("--arch-preset=")) {
      archPreset = parseArchitecturePreset(token.slice("--arch-preset=".length));
    } else if (token === "--process-preset") {
      processPreset = parseProcessPreset(requireFlagValue("--process-preset", args[++i]));
    } else if (token.startsWith("--process-preset=")) {
      processPreset = parseProcessPreset(token.slice("--process-preset=".length));
    } else if (token === "--rigor") {
      rigorTier = parseRigorTier(requireFlagValue("--rigor", args[++i]));
    } else if (token.startsWith("--rigor=")) {
      rigorTier = parseRigorTier(token.slice("--rigor=".length));
    } else if (token === "--skill-packs" || token === "--skill-pack") {
      rawSkillPacks.push(requireFlagValue(token, args[++i]));
    } else if (token.startsWith("--skill-packs=")) {
      const val = token.slice("--skill-packs=".length);
      if (!val.trim()) throw new Error("Missing value for --skill-packs=.");
      rawSkillPacks.push(val);
    } else if (token.startsWith("--skill-pack=")) {
      const val = token.slice("--skill-pack=".length);
      if (!val.trim()) throw new Error("Missing value for --skill-pack=.");
      rawSkillPacks.push(val);
    }
  }

  const skillPacks =
    rawSkillPacks.length > 0 ? parseSkillPackIds(rawSkillPacks) : undefined;

  return {
    projectDir,
    ides,
    global,
    nonInteractive,
    force,
    id,
    title,
    archPreset,
    processPreset,
    rigorTier,
    ...(skillPacks && skillPacks.length > 0 ? { skillPacks } : {}),
    json,
    quiet,
  };
}

function resolveAutoTargets(explicitIdes?: IdeTarget[]): IdeTarget[] {
  if (explicitIdes && explicitIdes.length > 0) {
    return explicitIdes;
  }
  const detected = detectInstalledIdes();
  const installed = ALL_IDES.filter((ide) => detected[ide].installed);
  return installed.length > 0 ? installed : [...ALL_IDES];
}

export async function runInit(
  args: string[],
  options?: { setExitCode?: boolean },
): Promise<InitCommandResult> {
  const parsed = parseInitArgs(args);
  const targets = resolveAutoTargets(parsed.ides);

  let globalResult: GlobalInstallResult | undefined;
  if (parsed.global) {
    globalResult = installGlobalSetupAgent({
      ides: parsed.ides ?? [...ALL_IDES],
    });
    if (!parsed.projectDir) {
      const result: InitCommandResult = {
        ok: true,
        globalResult,
        targets: globalResult.targets,
      };
      if (!parsed.quiet) {
        if (parsed.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else {
          process.stdout.write(
            `[agent-studio] Installed global team-setup agent/skills into ${globalResult.homeDir} (${globalResult.installedFiles.length} files).\n`,
          );
        }
      }
      return result;
    }
  }

  const projectRoot = path.resolve(parsed.projectDir ?? process.cwd());
  if (isProtectedWorkspaceRoot(projectRoot)) {
    throw new Error(
      `Refusing to initialize Agent Studio inside protected system or home directory: ${projectRoot}`,
    );
  }
  fs.mkdirSync(projectRoot, { recursive: true });

  const scaffold = scaffoldAgentTeam(projectRoot, {
    projectId: parsed.id,
    projectTitle: parsed.title,
    targets,
    force: parsed.force,
    ...(parsed.archPreset ? { archPreset: parsed.archPreset } : {}),
    ...(parsed.processPreset ? { processPreset: parsed.processPreset } : {}),
    ...(parsed.rigorTier ? { rigorTier: parsed.rigorTier } : {}),
    ...(parsed.skillPacks ? { skillPacks: parsed.skillPacks } : {}),
  });

  const boardRelPath = assertSafeRelativeKey(scaffold.manifest.workflow.boardPath);
  const boardAbsPath = assertContainedPath(
    projectRoot,
    boardRelPath,
    "boardPath",
  );
  let boardLstat: fs.Stats | null = null;
  try {
    boardLstat = fs.lstatSync(boardAbsPath);
  } catch (err) {
    if (
      !(
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      )
    ) {
      throw err;
    }
  }
  if (boardLstat) {
    if (boardLstat.isSymbolicLink()) {
      throw new Error(
        `Refusing to access symlinked board file: ${boardAbsPath}`,
      );
    }
    if (!boardLstat.isFile()) {
      throw new Error(
        `Refusing to use non-file board path: ${boardAbsPath}`,
      );
    }
  }
  const boardDirExistedBefore = fs.existsSync(path.dirname(boardAbsPath));
  let boardCreated = false;
  let boardPreserved = false;

  if (boardLstat) {
    boardPreserved = true;
  } else {
    await initBoardFile(boardAbsPath, {
      projectId: scaffold.manifest.project.id,
      milestoneName: `${scaffold.manifest.project.title} — Initial Milestone`,
      suites: scaffold.manifest.workflow.suites,
    });
    boardCreated = true;
  }

  const gitignoreResult = ensureWorkspaceGitignore(projectRoot);

  try {
    const installManifest = readInstallManifestSync(projectRoot);
    if (installManifest) {
      if (gitignoreResult.created && !installManifest.entries[".gitignore"]) {
        const gitignoreBytes = fs.readFileSync(gitignoreResult.path);
        installManifest.entries[".gitignore"] = {
          relPath: ".gitignore",
          ownership: "created-by-agent-studio",
          source: "scaffold",
          lastWrittenSha256: sha256FileBytes(gitignoreBytes),
        };
      }
      if (boardCreated) {
        const boardBytes = fs.readFileSync(boardAbsPath);
        installManifest.entries[boardRelPath] = {
          relPath: boardRelPath,
          ownership: "created-by-agent-studio",
          source: "board",
          lastWrittenSha256: sha256FileBytes(boardBytes),
        };
        if (!boardDirExistedBefore) {
          const boardDirRel = path.posix.dirname(boardRelPath);
          if (boardDirRel && boardDirRel !== ".") {
            installManifest.createdDirs.push(boardDirRel);
          }
        }
      } else if (!installManifest.entries[boardRelPath]) {
        const boardBytes = fs.readFileSync(boardAbsPath);
        installManifest.entries[boardRelPath] = {
          relPath: boardRelPath,
          ownership: "preserved-preexisting",
          source: "board",
          preExistingSha256: sha256FileBytes(boardBytes),
        };
      }
      writeInstallManifestSync(projectRoot, installManifest);
    }
  } catch {
    // Non-fatal if manifest update encounters an unexpected error
  }

  const registeredProject = registerProject({
    id: scaffold.manifest.project.id,
    title: scaffold.manifest.project.title,
    root: projectRoot,
    boardPath: scaffold.manifest.workflow.boardPath,
    teamPath: ".agent-team/team.yaml",
  });

  const compileResult = compileTeam(projectRoot, {
    ides: parsed.ides,
    force: parsed.force,
  });
  const doctorReport = buildDoctorReport(projectRoot);

  const result: InitCommandResult = {
    ok: doctorReport.ok,
    ...(globalResult ? { globalResult } : {}),
    projectRoot,
    targets: compileResult.targets,
    scaffold,
    boardCreated,
    boardPreserved,
    registeredProject,
    compileResult,
    doctorReport,
  };

  if (!parsed.quiet) {
    if (parsed.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      const boardSummary = boardPreserved
        ? `preserved existing ${scaffold.manifest.workflow.boardPath}`
        : `initialized ${scaffold.manifest.workflow.boardPath}`;
      const arch = scaffold.detected.architecture;
      const archParts: string[] = [];
      if (arch.topologyHints.length > 0) {
        archParts.push(arch.topologyHints.join(", "));
      }
      if (arch.frameworks.length > 0) {
        archParts.push(`frameworks=${arch.frameworks.join(", ")}`);
      }
      const archSummary =
        (archParts.length > 0 ? archParts.join(" · ") : "unknown") +
        " (run team-setup for deep architectural research)";
      const profileSummary =
        scaffold.manifest.architecture || scaffold.manifest.process
          ? [
              `  Profile:  arch=${scaffold.manifest.architecture?.preset ?? "none"} process=${scaffold.manifest.process?.preset ?? "none"} rigor=${scaffold.manifest.process?.ceremonyPolicy?.defaultTier ?? "standard"}`,
            ]
          : [];
      process.stdout.write(
        [
          `[agent-studio] Initialized ${scaffold.manifest.project.title} (${scaffold.manifest.project.id})`,
          `  Stack:    ${scaffold.detected.stack}`,
          `  Arch:     ${archSummary}`,
          ...profileSummary,
          `  Targets:  ${compileResult.targets.join(", ")}`,
          `  Board:    ${boardSummary}`,
          `  Scaffold: ${scaffold.created.length} created, ${scaffold.skipped.length} preserved`,
          `  Sync:     ${compileResult.written.length} written, ${compileResult.merged.length} merged, ${compileResult.unchanged.length} unchanged`,
          `  Doctor:   ${doctorReport.ok ? "PASS" : "ISSUES FOUND"}`,
        ].join("\n") + "\n",
      );
    }
  }

  if (!doctorReport.ok && options?.setExitCode !== false) {
    process.exitCode = 1;
  }

  return result;
}
