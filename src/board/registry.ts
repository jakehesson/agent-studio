import { randomBytes } from "node:crypto";
import fs, { constants as fsConstants } from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { assertContainedPath } from "../compiler/shared.js";
import { parseTeamYaml, type TeamManifest } from "../schema/team.js";
import {
  findProjectRootFromDir,
  inspectWorkspaceSetup,
  normalizeComparePath,
  type WorkspaceSetupStatus,
} from "./workspace-status.js";

export const RegisteredProjectSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  root: z.string().min(1),
  boardPath: z.string().min(1).default("pipeline/board.json"),
  teamPath: z.string().min(1).default(".agent-team/team.yaml"),
  registeredAt: z.string().min(1),
});
export type RegisteredProject = z.infer<typeof RegisteredProjectSchema>;

export const ProjectRegistryFileSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  defaultProject: z.string().optional(),
  projects: z.record(z.string(), RegisteredProjectSchema).default({}),
});
export type ProjectRegistryFile = z.infer<typeof ProjectRegistryFileSchema>;

export interface ResolvedProject {
  id: string;
  title: string;
  root: string;
  boardPath: string;
  teamPath: string;
  qaGateRequired: boolean;
  teamManifest: TeamManifest | null;
}

export type WorkspaceGuardCode =
  | "WORKSPACE_NOT_CONFIGURED"
  | "MANIFEST_INVALID"
  | "BOARD_MISSING"
  | "UNKNOWN_PROJECT";

export class WorkspaceNotConfiguredError extends Error {
  readonly code: WorkspaceGuardCode;
  readonly status: WorkspaceSetupStatus;

  constructor(
    code: WorkspaceGuardCode,
    status: WorkspaceSetupStatus,
    message?: string,
  ) {
    super(
      message ??
        (status.nextSteps.length > 0
          ? `${status.friendlyMessage} ${status.nextSteps[0]}`
          : status.friendlyMessage),
    );
    this.name = "WorkspaceNotConfiguredError";
    this.code = code;
    this.status = status;
  }
}

export interface ResolveProjectOptions {
  allowDefaultFallback?: boolean;
  requireBoard?: boolean;
}

export interface RegisterProjectInput {
  id?: string;
  title?: string;
  root: string;
  boardPath?: string;
  teamPath?: string;
  setDefault?: boolean;
}

export function getAgentStudioHome(): string {
  const override = process.env.AGENT_STUDIO_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".agent-studio");
}

export function getRegistryPath(): string {
  return path.join(getAgentStudioHome(), "projects.json");
}

export function slugifyProjectId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

function tryReadTeamManifest(teamYamlPath: string): TeamManifest | null {
  if (!fs.existsSync(teamYamlPath)) {
    return null;
  }
  const lst = fs.lstatSync(teamYamlPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing symlink or non-regular team manifest: ${teamYamlPath}`);
  }
  const text = fs.readFileSync(teamYamlPath, "utf8");
  return parseTeamYaml(text);
}

function inferProjectMetadata(
  rootDir: string,
  boardRelPath?: string,
  teamRelPath?: string,
): {
  id: string;
  title: string;
  boardPath: string;
  teamPath: string;
  teamManifest: TeamManifest | null;
} {
  const resolvedTeamRel = teamRelPath ?? ".agent-team/team.yaml";
  const absTeamPath = assertContainedPath(rootDir, resolvedTeamRel, "teamPath");
  const teamManifest = tryReadTeamManifest(absTeamPath);

  let inferredId: string | undefined = teamManifest?.project.id;
  let inferredTitle: string | undefined = teamManifest?.project.title;
  const inferredBoardRel =
    boardRelPath ?? teamManifest?.workflow.boardPath ?? "pipeline/board.json";
  const absBoardPath = assertContainedPath(
    rootDir,
    inferredBoardRel,
    "boardPath",
  );

  if (!inferredId || !inferredTitle) {
    const projectJsonPath = path.join(rootDir, "project.json");
    if (fs.existsSync(projectJsonPath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(projectJsonPath, "utf8"),
        ) as Record<string, unknown>;
        if (!inferredId && typeof parsed.name === "string" && parsed.name.trim()) {
          inferredId = parsed.name.trim();
        }
        if (!inferredTitle && typeof parsed.title === "string" && parsed.title.trim()) {
          inferredTitle = parsed.title.trim();
        }
      } catch {
        // Ignore malformed legacy project.json during inference.
      }
    }
  }

  if (!inferredId) {
    if (fs.existsSync(absBoardPath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(absBoardPath, "utf8"),
        ) as Record<string, unknown>;
        if (typeof parsed.project === "string" && parsed.project.trim()) {
          inferredId = parsed.project.trim();
        }
      } catch {
        // Ignore unreadable board.json during inference.
      }
    }
  }

  const dirName = path.basename(rootDir);
  const id = slugifyProjectId(inferredId ?? dirName);
  const title = inferredTitle ?? inferredId ?? dirName;

  return {
    id,
    title,
    boardPath: inferredBoardRel,
    teamPath: resolvedTeamRel,
    teamManifest,
  };
}

export function loadRegistry(): ProjectRegistryFile {
  const regPath = getRegistryPath();
  if (!fs.existsSync(regPath)) {
    return { schemaVersion: 1, projects: {} };
  }
  const raw: unknown = JSON.parse(fs.readFileSync(regPath, "utf8"));
  return ProjectRegistryFileSchema.parse(raw);
}

function isRetryableFsErr(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Brief bounded spin for Windows antivirus/watcher transient lock on atomic rename
  }
}

export function saveRegistry(registry: ProjectRegistryFile): void {
  const validated = ProjectRegistryFileSchema.parse(registry);
  const regPath = getRegistryPath();
  fs.mkdirSync(path.dirname(regPath), { recursive: true });
  const tmpPath = `${regPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(validated, null, 2) + "\n", "utf8");
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      fs.renameSync(tmpPath, regPath);
      return;
    } catch (err) {
      if (isRetryableFsErr(err) && attempt < 6) {
        sleepSync(15 * attempt);
        continue;
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }
}

async function withRegistryLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const regPath = getRegistryPath();
  const lockPath = `${regPath}.lock`;
  await fsPromises.mkdir(path.dirname(regPath), { recursive: true });

  const deadline = Date.now() + 10_000;
  let handle: fsPromises.FileHandle | null = null;
  while (handle === null) {
    try {
      handle = await fsPromises.open(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      );
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }) + "\n",
        "utf8",
      );
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "EEXIST"
      ) {
        try {
          const st = await fsPromises.stat(lockPath);
          if (Date.now() - st.mtimeMs > 30_000) {
            await fsPromises.unlink(lockPath).catch(() => undefined);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for registry lock: ${lockPath}`);
        }
        await new Promise((r) => setTimeout(r, 15));
        continue;
      }
      throw err;
    }
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => undefined);
    await fsPromises.unlink(lockPath).catch(() => undefined);
  }
}

export async function unregisterProject(
  projectIdOrRoot: string,
): Promise<{ removed: RegisteredProject[]; clearedDefault: boolean }> {
  const raw = projectIdOrRoot.trim();
  if (!raw) {
    return { removed: [], clearedDefault: false };
  }

  return withRegistryLock(() => {
    const regPath = getRegistryPath();
    if (!fs.existsSync(regPath)) {
      return { removed: [], clearedDefault: false };
    }
    const reg = loadRegistry();
    const lowerId = raw.toLowerCase();
    const normTargetRoot = normalizeComparePath(raw);

    const removed: RegisteredProject[] = [];
    const removedIds = new Set<string>();

    for (const [id, entry] of Object.entries(reg.projects)) {
      const idMatches = id === raw || id.toLowerCase() === lowerId;
      const rootMatches = normalizeComparePath(entry.root) === normTargetRoot;
      if (idMatches || rootMatches) {
        removed.push(entry);
        removedIds.add(id);
        delete reg.projects[id];
      }
    }

    let clearedDefault = false;
    if (reg.defaultProject && removedIds.has(reg.defaultProject)) {
      delete reg.defaultProject;
      clearedDefault = true;
    }

    if (removed.length > 0 || clearedDefault) {
      saveRegistry(reg);
    }

    return { removed, clearedDefault };
  });
}

export function listProjects(): RegisteredProject[] {
  const reg = loadRegistry();
  return Object.values(reg.projects).sort((a, b) => a.id.localeCompare(b.id));
}

export function registerProject(input: RegisterProjectInput): RegisteredProject {
  const root = path.resolve(input.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Project root does not exist or is not a directory: ${root}`);
  }
  const inferred = inferProjectMetadata(root, input.boardPath, input.teamPath);
  assertContainedPath(root, inferred.teamPath, "teamPath");
  assertContainedPath(root, inferred.boardPath, "boardPath");
  const id = input.id ? slugifyProjectId(input.id) : inferred.id;
  const title = input.title?.trim() || inferred.title;

  const entry: RegisteredProject = {
    id,
    title,
    root,
    boardPath: inferred.boardPath,
    teamPath: inferred.teamPath,
    registeredAt: new Date().toISOString(),
  };

  const reg = loadRegistry();
  reg.projects[id] = entry;
  if (input.setDefault || !reg.defaultProject) {
    reg.defaultProject = id;
  }
  saveRegistry(reg);
  return entry;
}

function hydrateResolvedProject(entry: {
  id: string;
  title: string;
  root: string;
  boardPath: string;
  teamPath: string;
}): ResolvedProject {
  const root = path.resolve(entry.root);
  const teamPath = assertContainedPath(root, entry.teamPath, "teamPath");
  const teamManifest = tryReadTeamManifest(teamPath);
  const effectiveBoardRel = teamManifest?.workflow.boardPath ?? entry.boardPath;
  const boardPath = assertContainedPath(root, effectiveBoardRel, "boardPath");
  const qaGateRequired = teamManifest?.workflow.enforcement.qaGateRequired ?? true;

  return {
    id: entry.id,
    title: teamManifest?.project.title ?? entry.title,
    root,
    boardPath,
    teamPath,
    qaGateRequired,
    teamManifest,
  };
}

function ensureBoardExistsIfRequired(
  resolved: ResolvedProject,
  requireBoard?: boolean,
): ResolvedProject {
  if (requireBoard && !fs.existsSync(resolved.boardPath)) {
    const status = inspectWorkspaceSetup(resolved.root);
    throw new WorkspaceNotConfiguredError(
      status.state === "manifest_invalid" ? "MANIFEST_INVALID" : "BOARD_MISSING",
      status,
    );
  }
  return resolved;
}

export function resolveProject(
  projectRef?: string,
  cwd?: string,
  options?: ResolveProjectOptions,
): ResolvedProject {
  const reg = loadRegistry();
  const ref = projectRef?.trim();
  const allowDefaultFallback = options?.allowDefaultFallback === true;
  const requireBoard = options?.requireBoard === true;

  if (ref) {
    const exact = reg.projects[ref];
    if (exact) {
      return ensureBoardExistsIfRequired(
        hydrateResolvedProject(exact),
        requireBoard,
      );
    }

    const lower = ref.toLowerCase();
    const ciMatch = Object.values(reg.projects).find(
      (p) => p.id.toLowerCase() === lower || p.title.toLowerCase() === lower,
    );
    if (ciMatch) {
      return ensureBoardExistsIfRequired(
        hydrateResolvedProject(ciMatch),
        requireBoard,
      );
    }

    const candidatePath = path.resolve(cwd ?? process.cwd(), ref);
    if (fs.existsSync(candidatePath)) {
      const stat = fs.lstatSync(candidatePath);
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        const status = inspectWorkspaceSetup(candidatePath);
        if (status.state === "unconfigured") {
          throw new WorkspaceNotConfiguredError(
            "WORKSPACE_NOT_CONFIGURED",
            status,
          );
        }
        if (status.state === "manifest_invalid" && !status.hasBoardFile) {
          throw new WorkspaceNotConfiguredError("MANIFEST_INVALID", status);
        }
        if (status.state === "configured" && !status.hasBoardFile) {
          throw new WorkspaceNotConfiguredError("BOARD_MISSING", status);
        }
        const effectiveRoot = status.matchedRoot ?? candidatePath;
        const normEffective = normalizeComparePath(effectiveRoot);
        const matchedReg = Object.values(reg.projects).find(
          (p) => normalizeComparePath(p.root) === normEffective,
        );
        if (matchedReg) {
          return ensureBoardExistsIfRequired(
            hydrateResolvedProject(matchedReg),
            requireBoard,
          );
        }
        const teamMarker = path.join(effectiveRoot, ".agent-team", "team.yaml");
        const boardMarker = path.join(effectiveRoot, "pipeline", "board.json");
        const hasSafeMarker =
          (fs.existsSync(teamMarker) && !fs.lstatSync(teamMarker).isSymbolicLink()) ||
          (fs.existsSync(boardMarker) && !fs.lstatSync(boardMarker).isSymbolicLink());
        if (!hasSafeMarker) {
          throw new WorkspaceNotConfiguredError(
            "WORKSPACE_NOT_CONFIGURED",
            status,
          );
        }
        const inferred = inferProjectMetadata(effectiveRoot);
        return ensureBoardExistsIfRequired(
          hydrateResolvedProject({
            id: inferred.id,
            title: inferred.title,
            root: effectiveRoot,
            boardPath: inferred.boardPath,
            teamPath: inferred.teamPath,
          }),
          requireBoard,
        );
      }
    }

    const known = Object.keys(reg.projects).sort().join(", ") || "none";
    const status = inspectWorkspaceSetup(path.resolve(cwd ?? process.cwd()));
    throw new WorkspaceNotConfiguredError(
      "UNKNOWN_PROJECT",
      status,
      `Unknown project "${ref}". Registered projects: ${known}. Pass a valid project ID or project directory path.`,
    );
  }

  const startDir = path.resolve(cwd ?? process.cwd());
  const registeredByRoot = new Map<string, RegisteredProject>();
  for (const proj of Object.values(reg.projects)) {
    registeredByRoot.set(normalizeComparePath(proj.root), proj);
  }
  const detectedRoot = findProjectRootFromDir(startDir, registeredByRoot);
  if (detectedRoot) {
    const matched = registeredByRoot.get(normalizeComparePath(detectedRoot));
    if (matched) {
      return ensureBoardExistsIfRequired(
        hydrateResolvedProject(matched),
        requireBoard,
      );
    }
    const inferred = inferProjectMetadata(detectedRoot);
    return ensureBoardExistsIfRequired(
      hydrateResolvedProject({
        id: inferred.id,
        title: inferred.title,
        root: detectedRoot,
        boardPath: inferred.boardPath,
        teamPath: inferred.teamPath,
      }),
      requireBoard,
    );
  }

  if (
    allowDefaultFallback &&
    reg.defaultProject &&
    reg.projects[reg.defaultProject]
  ) {
    const def = reg.projects[reg.defaultProject];
    if (def) {
      return ensureBoardExistsIfRequired(
        hydrateResolvedProject(def),
        requireBoard,
      );
    }
  }

  const status = inspectWorkspaceSetup(startDir);
  const code: WorkspaceGuardCode =
    status.state === "manifest_invalid"
      ? "MANIFEST_INVALID"
      : status.state === "configured" && !status.hasBoardFile
        ? "BOARD_MISSING"
        : "WORKSPACE_NOT_CONFIGURED";
  throw new WorkspaceNotConfiguredError(code, status);
}
