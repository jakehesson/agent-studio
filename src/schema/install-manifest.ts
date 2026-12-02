import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { IdeTargetSchema } from "./team.js";
import { resolveAgentStudioVersion } from "./upgrade-state.js";

export const INSTALL_MANIFEST_FILENAME = ".install-manifest.json";
export const INSTALL_BACKUPS_DIRNAME = ".install-backups";
export const GLOBAL_INSTALL_MANIFEST_FILENAME = ".global-install-manifest.json";
export const MAX_INSTALL_BACKUP_BYTES = 256 * 1024;

export function assertSafeRelativeKey(relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("Install manifest key must be a non-empty relative path.");
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    throw new Error(
      `Install manifest key contains unsafe control characters: ${JSON.stringify(relPath)}`,
    );
  }
  if (relPath.startsWith("/") || relPath.startsWith("\\")) {
    throw new Error(`Install manifest key must be relative, got: ${relPath}`);
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    throw new Error(
      `Install manifest key must not contain a drive letter: ${relPath}`,
    );
  }

  const slashNormalized = relPath.replace(/\\/g, "/");
  const rawSegments = slashNormalized.split("/");
  if (rawSegments.some((seg) => seg === "..")) {
    throw new Error(
      `Install manifest key must not contain '..' segments: ${relPath}`,
    );
  }

  const stripped = slashNormalized.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (
    !stripped ||
    stripped.startsWith("/") ||
    /^[A-Za-z]:/.test(stripped)
  ) {
    throw new Error(`Invalid install manifest key: ${relPath}`);
  }

  const finalSegments = stripped.split("/");
  if (
    finalSegments.some((seg) => seg.length === 0 || seg === "." || seg === "..")
  ) {
    throw new Error(
      `Invalid path segments in install manifest key: ${relPath}`,
    );
  }

  return stripped;
}

export const SafeRelativeKeySchema = z
  .string()
  .min(1)
  .superRefine((key, ctx) => {
    try {
      assertSafeRelativeKey(key);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

export const ManagedOwnershipSchema = z.enum([
  "created-by-agent-studio",
  "merged-into-existing",
  "preserved-preexisting",
  "forced-over-preexisting",
]);
export type ManagedOwnership = z.infer<typeof ManagedOwnershipSchema>;

export const InstallManifestSourceSchema = z.enum([
  "scaffold",
  "compiler",
  "board",
  "runtime",
  "global",
]);
export type InstallManifestSource = z.infer<typeof InstallManifestSourceSchema>;

export const InstallManifestEntrySchema = z.object({
  relPath: SafeRelativeKeySchema,
  ownership: ManagedOwnershipSchema,
  source: InstallManifestSourceSchema,
  ide: IdeTargetSchema.optional(),
  preExistingSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  lastWrittenSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  backupRelPath: z.string().min(1).optional(),
});
export type InstallManifestEntry = z.infer<typeof InstallManifestEntrySchema>;

export const InstallManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  agentStudioVersion: z.string().min(1),
  projectId: z.string().min(1),
  boardCreatedByAgentStudio: z.boolean(),
  preExistingAiArtifacts: z.array(SafeRelativeKeySchema).default([]),
  createdDirs: z.array(SafeRelativeKeySchema).default([]),
  entries: z.record(SafeRelativeKeySchema, InstallManifestEntrySchema).default({}),
});
export type InstallManifest = z.infer<typeof InstallManifestSchema>;

export const GlobalInstallManifestEntrySchema = z.object({
  absPath: z.string().min(1),
  ownership: ManagedOwnershipSchema,
  source: z.enum([
    "global-setup",
    "antigravity-plugin",
    "extension-shim",
    "runtime",
  ]),
  ide: IdeTargetSchema.optional(),
  preExistingSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  lastWrittenSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type GlobalInstallManifestEntry = z.infer<
  typeof GlobalInstallManifestEntrySchema
>;

export const GlobalInstallManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  agentStudioVersion: z.string().min(1),
  createdDirs: z.array(z.string().min(1)).default([]),
  entries: z.record(z.string().min(1), GlobalInstallManifestEntrySchema).default({}),
});
export type GlobalInstallManifest = z.infer<typeof GlobalInstallManifestSchema>;

export function sha256FileBytes(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortInstallManifest(manifest: InstallManifest): InstallManifest {
  const validated = InstallManifestSchema.parse(manifest);
  const preExistingAiArtifacts = [
    ...new Set(validated.preExistingAiArtifacts.map(assertSafeRelativeKey)),
  ].sort(cmpLex);
  const createdDirs = [
    ...new Set(validated.createdDirs.map(assertSafeRelativeKey)),
  ].sort(cmpLex);

  const sortedEntries = Object.entries(validated.entries)
    .map(([k, v]) => {
      const normKey = assertSafeRelativeKey(k);
      const normEntry: InstallManifestEntry = {
        relPath: normKey,
        ownership: v.ownership,
        source: v.source,
        ...(v.ide ? { ide: v.ide } : {}),
        ...(v.preExistingSha256 ? { preExistingSha256: v.preExistingSha256 } : {}),
        ...(v.lastWrittenSha256 ? { lastWrittenSha256: v.lastWrittenSha256 } : {}),
        ...(v.backupRelPath ? { backupRelPath: v.backupRelPath } : {}),
      };
      return [normKey, normEntry] as const;
    })
    .sort(([a], [b]) => cmpLex(a, b));

  const entries: Record<string, InstallManifestEntry> = {};
  for (const [k, v] of sortedEntries) {
    entries[k] = v;
  }

  return {
    schemaVersion: 1,
    agentStudioVersion: validated.agentStudioVersion,
    projectId: validated.projectId,
    boardCreatedByAgentStudio: validated.boardCreatedByAgentStudio,
    preExistingAiArtifacts,
    createdDirs,
    entries,
  };
}

export function serializeInstallManifest(manifest: InstallManifest): string {
  return JSON.stringify(sortInstallManifest(manifest), null, 2) + "\n";
}

export function parseInstallManifest(raw: string): InstallManifest {
  const parsed: unknown = JSON.parse(raw);
  return sortInstallManifest(InstallManifestSchema.parse(parsed));
}

export function getInstallManifestPath(projectRoot: string): string {
  return path.resolve(projectRoot, ".agent-team", INSTALL_MANIFEST_FILENAME);
}

export function getInstallBackupsDir(projectRoot: string): string {
  return path.resolve(projectRoot, ".agent-team", INSTALL_BACKUPS_DIRNAME);
}

export function readInstallManifestSync(
  projectRoot: string,
): InstallManifest | null {
  const filePath = getInstallManifestPath(projectRoot);
  if (!fs.existsSync(filePath)) return null;
  return parseInstallManifest(fs.readFileSync(filePath, "utf8"));
}

function isRetryableFsErr(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Bounded spin for transient Windows rename locks
  }
}

function writeAtomicSync(filePath: string, payload: string): boolean {
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
      if (existing === payload.replace(/\r\n/g, "\n")) {
        return false;
      }
    } catch {
      // Rewrite if unreadable
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, payload, "utf8");
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return true;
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
  return true;
}

export function writeInstallManifestSync(
  projectRoot: string,
  manifest: InstallManifest,
): boolean {
  const filePath = getInstallManifestPath(projectRoot);
  const serialized = serializeInstallManifest(manifest);
  return writeAtomicSync(filePath, serialized);
}

export function createEmptyInstallManifest(params: {
  projectId: string;
  boardCreatedByAgentStudio: boolean;
  preExistingAiArtifacts?: string[];
  createdDirs?: string[];
  agentStudioVersion?: string;
}): InstallManifest {
  return sortInstallManifest({
    schemaVersion: 1,
    agentStudioVersion: params.agentStudioVersion ?? resolveAgentStudioVersion(),
    projectId: params.projectId,
    boardCreatedByAgentStudio: params.boardCreatedByAgentStudio,
    preExistingAiArtifacts: params.preExistingAiArtifacts ?? [],
    createdDirs: params.createdDirs ?? [],
    entries: {},
  });
}

export function resolveGlobalManifestPath(explicitHome?: string): string {
  if (explicitHome?.trim()) {
    return path.join(
      path.resolve(explicitHome.trim()),
      ".agent-studio",
      GLOBAL_INSTALL_MANIFEST_FILENAME,
    );
  }
  const studioHome = process.env.AGENT_STUDIO_HOME?.trim();
  if (studioHome) {
    return path.join(path.resolve(studioHome), GLOBAL_INSTALL_MANIFEST_FILENAME);
  }
  const envHome = process.env.HOME?.trim();
  const homeDir = envHome ? path.resolve(envHome) : os.homedir();
  return path.join(homeDir, ".agent-studio", GLOBAL_INSTALL_MANIFEST_FILENAME);
}

export function sortGlobalInstallManifest(
  manifest: GlobalInstallManifest,
): GlobalInstallManifest {
  const validated = GlobalInstallManifestSchema.parse(manifest);
  const createdDirs = [
    ...new Set(validated.createdDirs.map((d) => path.resolve(d))),
  ].sort(cmpLex);

  const sortedEntries = Object.entries(validated.entries)
    .map(([k, v]) => {
      const normAbs = path.resolve(k);
      const entry: GlobalInstallManifestEntry = {
        absPath: path.resolve(v.absPath || normAbs),
        ownership: v.ownership,
        source: v.source,
        ...(v.ide ? { ide: v.ide } : {}),
        ...(v.preExistingSha256 ? { preExistingSha256: v.preExistingSha256 } : {}),
        ...(v.lastWrittenSha256 ? { lastWrittenSha256: v.lastWrittenSha256 } : {}),
      };
      return [normAbs, entry] as const;
    })
    .sort(([a], [b]) => cmpLex(a, b));

  const entries: Record<string, GlobalInstallManifestEntry> = {};
  for (const [k, v] of sortedEntries) {
    entries[k] = v;
  }

  return {
    schemaVersion: 1,
    agentStudioVersion: validated.agentStudioVersion,
    createdDirs,
    entries,
  };
}

export function readGlobalInstallManifestSync(
  explicitHome?: string,
): GlobalInstallManifest | null {
  const filePath = resolveGlobalManifestPath(explicitHome);
  if (!fs.existsSync(filePath)) return null;
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return sortGlobalInstallManifest(GlobalInstallManifestSchema.parse(parsed));
}

export function writeGlobalInstallManifestSync(
  manifest: GlobalInstallManifest,
  explicitHome?: string,
): boolean {
  const filePath = resolveGlobalManifestPath(explicitHome);
  const serialized =
    JSON.stringify(sortGlobalInstallManifest(manifest), null, 2) + "\n";
  return writeAtomicSync(filePath, serialized);
}
