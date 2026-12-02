import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectInstalledIdes } from "../compiler/global-install.js";
import { parseTeamYaml, type IdeTarget, type TeamManifest } from "../schema/team.js";
import { loadRegistry, type RegisteredProject } from "./registry.js";

const ALL_IDES: IdeTarget[] = ["antigravity", "claude-code", "copilot-vscode"];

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

export interface InspectWorkspaceOptions {
  ide?: IdeTarget;
}

export function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function getHomeBoundaryPaths(): Set<string> {
  const boundaries = new Set<string>();
  boundaries.add(normalizeComparePath(os.homedir()));
  const envHome = process.env.HOME?.trim();
  if (envHome) {
    boundaries.add(normalizeComparePath(envHome));
  }
  return boundaries;
}

/**
 * Bounded ancestor walk starting at `startDir`.
 * Stops before ascending into `os.homedir()` (unless `startDir` itself is `os.homedir()`),
 * preventing an unrelated `$HOME/.agent-team/` from masking an unconfigured repo.
 */
export function findProjectRootFromDir(
  startDir: string,
  registeredByRoot?: Map<string, RegisteredProject>,
): string | null {
  const resolvedStart = path.resolve(startDir);
  const startNorm = normalizeComparePath(resolvedStart);
  const homeBoundaries = getHomeBoundaryPaths();
  let current = resolvedStart;

  for (;;) {
    const currNorm = normalizeComparePath(current);
    if (currNorm !== startNorm && homeBoundaries.has(currNorm)) {
      return null;
    }

    if (
      fs.existsSync(path.join(current, ".agent-team", "team.yaml")) ||
      fs.existsSync(path.join(current, "pipeline", "board.json"))
    ) {
      return current;
    }

    const regEntry = registeredByRoot?.get(currNorm);
    if (
      regEntry &&
      fs.existsSync(path.resolve(current, regEntry.boardPath))
    ) {
      return current;
    }

    if (currNorm === startNorm && homeBoundaries.has(currNorm)) {
      return null;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function readBoardProjectIdSafe(boardAbsPath: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(boardAbsPath, "utf8")) as Record<
      string,
      unknown
    >;
    if (typeof raw.project === "string" && raw.project.trim()) {
      return raw.project.trim();
    }
  } catch {
    // Ignore unreadable or malformed board file during status probe
  }
  return null;
}

function detectRecommendedIdes(): IdeTarget[] {
  try {
    const detected = detectInstalledIdes();
    const installed = ALL_IDES.filter((ide) => detected[ide]?.installed);
    return installed.length > 0 ? installed : [...ALL_IDES];
  } catch {
    return [...ALL_IDES];
  }
}

export function inspectWorkspaceSetup(
  targetDir: string,
  options?: InspectWorkspaceOptions,
): WorkspaceSetupStatus {
  const workspaceRoot = path.resolve(targetDir);

  let registeredProjects: RegisteredProject[] = [];
  try {
    registeredProjects = Object.values(loadRegistry().projects);
  } catch {
    registeredProjects = [];
  }

  const registeredByRoot = new Map<string, RegisteredProject>();
  for (const proj of registeredProjects) {
    registeredByRoot.set(normalizeComparePath(proj.root), proj);
  }

  const matchedRoot = findProjectRootFromDir(workspaceRoot, registeredByRoot);
  const rootToInspect = matchedRoot ?? workspaceRoot;
  const matchedReg = registeredByRoot.get(normalizeComparePath(rootToInspect));

  const agentTeamDir = path.join(rootToInspect, ".agent-team");
  const hasAgentTeamDir = fs.existsSync(agentTeamDir);
  const teamYamlPath = path.join(agentTeamDir, "team.yaml");
  const hasTeamYaml = fs.existsSync(teamYamlPath);

  let manifest: TeamManifest | null = null;
  let teamYamlValid = false;
  let teamYamlError: string | undefined;

  if (hasTeamYaml) {
    try {
      const raw = fs.readFileSync(teamYamlPath, "utf8");
      manifest = parseTeamYaml(raw);
      teamYamlValid = true;
    } catch (err) {
      teamYamlValid = false;
      teamYamlError = err instanceof Error ? err.message : String(err);
    }
  }

  const boardRelPath =
    manifest?.workflow.boardPath ??
    matchedReg?.boardPath ??
    "pipeline/board.json";
  const boardPath = path.resolve(rootToInspect, boardRelPath);
  const hasBoardFile = fs.existsSync(boardPath);

  let state: WorkspaceSetupState;
  if (hasTeamYaml && teamYamlValid) {
    state = "configured";
  } else if (hasTeamYaml && !teamYamlValid) {
    state = "manifest_invalid";
  } else if (hasBoardFile) {
    state = "board_only";
  } else {
    state = "unconfigured";
  }

  const configured = state === "configured";
  const boardAvailable =
    (state === "configured" || state === "board_only") && hasBoardFile;

  const projectId =
    manifest?.project.id ??
    matchedReg?.id ??
    (hasBoardFile ? readBoardProjectIdSafe(boardPath) : null);
  const projectTitle = manifest?.project.title ?? matchedReg?.title ?? null;
  const targets = manifest?.targets ?? [];
  const recommendedIdes = detectRecommendedIdes();
  const initCommand = options?.ide
    ? `npx agent-studio init --ides ${options.ide}`
    : "npx agent-studio init";

  let friendlyMessage: string;
  let nextSteps: string[];

  if (state === "unconfigured") {
    friendlyMessage = `Workspace "${workspaceRoot}" is not yet set up for Agent Studio.`;
    nextSteps = [
      `Run "${initCommand}" inside this workspace to create .agent-team/ and pipeline/board.json.`,
      `Verify setup with "npx agent-studio doctor".`,
    ];
  } else if (state === "board_only") {
    friendlyMessage = `Workspace "${rootToInspect}" has a board file (${boardRelPath}) but is missing .agent-team/team.yaml.`;
    nextSteps = [
      `Run "${initCommand}" inside "${rootToInspect}" to scaffold .agent-team/ while preserving ${boardRelPath}.`,
      `Verify setup with "npx agent-studio doctor".`,
    ];
  } else if (state === "manifest_invalid") {
    friendlyMessage = `Workspace "${rootToInspect}" has an invalid .agent-team/team.yaml: ${teamYamlError ?? "parse error"}.`;
    nextSteps = [
      `Fix the YAML/schema error in "${teamYamlPath}" or re-initialize with "${initCommand} --force".`,
      `Verify setup with "npx agent-studio doctor".`,
    ];
  } else if (!hasBoardFile) {
    friendlyMessage = `Workspace "${rootToInspect}" is configured (.agent-team/team.yaml) but is missing ${boardRelPath}.`;
    nextSteps = [
      `Run "${initCommand}" inside "${rootToInspect}" to initialize ${boardRelPath} while preserving .agent-team/.`,
    ];
  } else {
    friendlyMessage = `Workspace "${rootToInspect}" is configured for Agent Studio (${projectId ?? path.basename(rootToInspect)}).`;
    nextSteps = [];
  }

  return {
    state,
    configured,
    boardAvailable,
    workspaceRoot,
    matchedRoot,
    hasAgentTeamDir,
    hasTeamYaml,
    teamYamlValid,
    ...(teamYamlError ? { teamYamlError } : {}),
    hasBoardFile,
    boardPath,
    isRegistered: Boolean(matchedReg),
    ...(matchedReg ? { registeredProjectId: matchedReg.id } : {}),
    projectId,
    projectTitle,
    targets,
    recommendedIdes,
    initCommand,
    nextSteps,
    friendlyMessage,
  };
}
