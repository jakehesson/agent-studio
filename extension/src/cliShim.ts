import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface SyncCliShimsOptions {
  sourceCliPath: string;
  agentStudioHome?: string;
  workspaceRoot?: string;
  nodeExecutable?: string;
  isElectron?: boolean;
}

export interface SyncCliShimsResult {
  ok: boolean;
  binDir: string;
  cliPath: string;
  written: string[];
  error?: string;
}

export interface EnvCollectionLike {
  prepend(variable: string, value: string): void;
}

function normalizeForComparison(p: string): string {
  const s = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(s) || process.platform === "win32"
    ? s.toLowerCase()
    : s;
}

function resolveRealSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isContainedInDir(candidate: string, parentDir: string | undefined): boolean {
  if (!parentDir || !parentDir.trim()) return false;
  const candNorm = normalizeForComparison(candidate);
  const parentNorm = normalizeForComparison(parentDir);
  if (!candNorm || !parentNorm) return false;
  if (candNorm === parentNorm || candNorm.startsWith(`${parentNorm}/`)) {
    return true;
  }
  const realCand = normalizeForComparison(resolveRealSafe(candidate));
  const realParent = normalizeForComparison(resolveRealSafe(parentDir));
  return realCand === realParent || realCand.startsWith(`${realParent}/`);
}

export function isTrustedAgentStudioHomePath(
  candidate: string | undefined,
  workspaceRoot?: string,
): candidate is string {
  if (!candidate || !candidate.trim()) return false;
  const trimmed = candidate.trim();
  if (!path.isAbsolute(trimmed)) return false;
  if (isContainedInDir(trimmed, process.cwd())) return false;
  if (workspaceRoot && isContainedInDir(trimmed, workspaceRoot)) return false;
  return true;
}

export function resolveTrustedAgentStudioHome(
  agentStudioHome?: string,
  workspaceRoot?: string,
): string {
  const explicit = agentStudioHome?.trim();
  if (explicit && isTrustedAgentStudioHomePath(explicit, workspaceRoot)) {
    return path.resolve(explicit);
  }
  const envHome = process.env.AGENT_STUDIO_HOME?.trim();
  if (envHome && isTrustedAgentStudioHomePath(envHome, workspaceRoot)) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), ".agent-studio");
}

export function resolveAgentStudioBinDir(
  agentStudioHome?: string,
  workspaceRoot?: string,
): string {
  return path.join(
    resolveTrustedAgentStudioHome(agentStudioHome, workspaceRoot),
    "bin",
  );
}

export function resolveAbsoluteNodeExecutable(opts?: {
  nodeExecutable?: string;
  isElectron?: boolean;
}): { execPath: string; isElectron: boolean } | null {
  const explicit = opts?.nodeExecutable?.trim();
  if (explicit) {
    if (path.isAbsolute(explicit) && fs.existsSync(explicit)) {
      const electronFlag =
        opts?.isElectron ?? !/node(?:\.exe)?$/i.test(path.basename(explicit));
      return { execPath: explicit, isElectron: electronFlag };
    }
    return null;
  }

  if (process.execPath && path.isAbsolute(process.execPath) && fs.existsSync(process.execPath)) {
    const isElectron =
      opts?.isElectron ??
      Boolean((process.versions as Record<string, string | undefined>).electron);
    return { execPath: process.execPath, isElectron };
  }

  const binName = process.platform === "win32" ? "node.exe" : "node";
  const rawPath = process.env.PATH ?? "";
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    const candidate = path.join(trimmed, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { execPath: candidate, isElectron: false };
      }
    } catch {
      // ignore invalid PATH entries
    }
  }
  return null;
}

function buildWindowsCmdShim(execPath: string, isElectron: boolean): string {
  if (/[\r\n\0"%]/.test(execPath)) {
    throw new Error(`Unsafe characters in Node/Electron executable path: ${execPath}`);
  }
  if (isElectron) {
    return `@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${execPath}" "%~dp0studio-cli.mjs" %*\r\n`;
  }
  return `@echo off\r\n"${execPath}" "%~dp0studio-cli.mjs" %*\r\n`;
}

function buildPosixShShim(execPath: string, isElectron: boolean): string {
  if (/[\r\n\0]/.test(execPath)) {
    throw new Error(`Unsafe characters in Node/Electron executable path: ${execPath}`);
  }
  const escaped = execPath.replace(/'/g, "'\\''");
  if (isElectron) {
    return `#!/usr/bin/env sh\nexec env ELECTRON_RUN_AS_NODE=1 '${escaped}' "$(dirname "$0")/studio-cli.mjs" "$@"\n`;
  }
  return `#!/usr/bin/env sh\nexec '${escaped}' "$(dirname "$0")/studio-cli.mjs" "$@"\n`;
}

function writeFileIfChangedAtomic(
  targetPath: string,
  nextBuf: Buffer,
  mode?: number,
): boolean {
  if (fs.existsSync(targetPath)) {
    const existingBuf = fs.readFileSync(targetPath);
    if (existingBuf.equals(nextBuf)) {
      return false;
    }
  }

  const dir = path.dirname(targetPath);
  const tmpPath = path.join(
    dir,
    `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tmpPath, nextBuf);
    if (mode !== undefined) {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {
        // best-effort chmod on non-POSIX filesystems
      }
    }
    fs.renameSync(tmpPath, targetPath);
    if (mode !== undefined) {
      try {
        fs.chmodSync(targetPath, mode);
      } catch {
        // best-effort chmod on non-POSIX filesystems
      }
    }
    return true;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export function syncCliShims(opts: SyncCliShimsOptions): SyncCliShimsResult {
  const binDir = resolveAgentStudioBinDir(opts.agentStudioHome, opts.workspaceRoot);
  const cliPath = path.join(binDir, "studio-cli.mjs");
  const written: string[] = [];

  try {
    if (!opts.sourceCliPath || !fs.existsSync(opts.sourceCliPath)) {
      return {
        ok: false,
        binDir,
        cliPath,
        written,
        error: `Source CLI bundle not found: ${opts.sourceCliPath}`,
      };
    }

    const nodeTarget = resolveAbsoluteNodeExecutable({
      nodeExecutable: opts.nodeExecutable,
      isElectron: opts.isElectron,
    });
    if (!nodeTarget) {
      return {
        ok: false,
        binDir,
        cliPath,
        written,
        error: "Unable to resolve an absolute Node.js/Electron executable path for CLI shim.",
      };
    }

    const sourceBuf = fs.readFileSync(opts.sourceCliPath);
    fs.mkdirSync(binDir, { recursive: true });

    const targets: Array<{ path: string; content: Buffer; mode?: number }> = [
      { path: cliPath, content: sourceBuf },
      {
        path: path.join(binDir, "agent-studio.cmd"),
        content: Buffer.from(
          buildWindowsCmdShim(nodeTarget.execPath, nodeTarget.isElectron),
          "utf8",
        ),
      },
      {
        path: path.join(binDir, "agent-studio"),
        content: Buffer.from(
          buildPosixShShim(nodeTarget.execPath, nodeTarget.isElectron),
          "utf8",
        ),
        mode: 0o755,
      },
    ];

    for (const target of targets) {
      if (writeFileIfChangedAtomic(target.path, target.content, target.mode)) {
        written.push(target.path);
      }
    }

    return {
      ok: true,
      binDir,
      cliPath,
      written,
    };
  } catch (err) {
    return {
      ok: false,
      binDir,
      cliPath,
      written,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function registerTerminalPath(
  envCollection: EnvCollectionLike | undefined,
  binDir: string,
): boolean {
  if (!envCollection || !binDir.trim()) {
    return false;
  }
  try {
    envCollection.prepend("PATH", `${binDir}${path.delimiter}`);
    return true;
  } catch {
    return false;
  }
}
