import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RuntimeServerTokenRecord {
  service: "agent-studio";
  version: string;
  pid: number;
  port: number;
  host: string;
  token: string;
  startedAt: string;
}

export type ServerRuntimeRecord = RuntimeServerTokenRecord;

const MAX_RUNTIME_TOKEN_FILE_BYTES = 16 * 1024;

function normalizeCompare(p: string): string {
  const s = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
}

function isPathContainedIn(candidate: string, parent: string): boolean {
  const candNorm = normalizeCompare(candidate);
  const parentNorm = normalizeCompare(parent);
  if (!candNorm || !parentNorm) return false;
  return candNorm === parentNorm || candNorm.startsWith(parentNorm + "/");
}

function resolveRealSafe(p: string): string {
  try {
    return typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native(p)
      : fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function generateAuthToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function computeHealthProof(token: string, challenge: string): string {
  return crypto
    .createHmac("sha256", token)
    .update(`agent-studio-health:${challenge}`)
    .digest("hex");
}

export function verifyTokenTimingSafe(
  provided: string,
  expected: string,
): boolean {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }
  if (provided.length === 0 || expected.length === 0) {
    return false;
  }
  const hashProvided = crypto.createHash("sha256").update(provided, "utf8").digest();
  const hashExpected = crypto.createHash("sha256").update(expected, "utf8").digest();
  return (
    crypto.timingSafeEqual(hashProvided, hashExpected) &&
    provided.length === expected.length
  );
}

export function resolveTrustedAgentStudioHome(homeDir?: string): string {
  if (homeDir && homeDir.trim()) {
    return path.join(path.resolve(homeDir.trim()), ".agent-studio");
  }
  const envHome = process.env.AGENT_STUDIO_HOME?.trim();
  if (envHome && path.isAbsolute(envHome)) {
    const resolvedEnv = path.resolve(envHome);
    const cwd = process.cwd();
    const realEnv = resolveRealSafe(resolvedEnv);
    const realCwd = resolveRealSafe(cwd);
    if (
      !isPathContainedIn(resolvedEnv, cwd) &&
      !isPathContainedIn(realEnv, realCwd)
    ) {
      return resolvedEnv;
    }
  }
  return path.join(os.homedir(), ".agent-studio");
}

function assertValidPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for runtime server token: ${port}`);
  }
}

export function getRuntimeTokenPath(port: number, homeDir?: string): string {
  assertValidPort(port);
  return path.join(
    resolveTrustedAgentStudioHome(homeDir),
    "run",
    `server-${port}.json`,
  );
}

export function writeRuntimeServerToken(
  info: RuntimeServerTokenRecord,
  homeDir?: string,
): string {
  assertValidPort(info.port);
  if (info.service !== "agent-studio") {
    throw new Error("Invalid runtime token service");
  }
  if (!Number.isInteger(info.pid) || info.pid <= 0) {
    throw new Error("Invalid runtime token pid");
  }
  if (typeof info.token !== "string" || info.token.trim().length === 0) {
    throw new Error("Invalid runtime token value");
  }

  const targetPath = getRuntimeTokenPath(info.port, homeDir);
  const runDir = path.dirname(targetPath);
  const studioDir = path.dirname(runDir);

  fsSync.mkdirSync(runDir, { recursive: true, mode: 0o700 });

  for (const dir of [studioDir, runDir]) {
    try {
      const st = fsSync.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing symlinked runtime directory: ${dir}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Refusing symlinked")) {
        throw err;
      }
    }
  }

  if (process.platform !== "win32") {
    try {
      fsSync.chmodSync(runDir, 0o700);
    } catch {
      // Best-effort permission hardening
    }
  }

  const tmpName = `.server-${info.port}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(runDir, tmpName);
  const payload = JSON.stringify(info, null, 2) + "\n";

  try {
    fsSync.writeFileSync(tmpPath, payload, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    fsSync.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fsSync.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  if (process.platform !== "win32") {
    try {
      fsSync.chmodSync(targetPath, 0o600);
    } catch {
      // Best-effort permission hardening
    }
  } else {
    try {
      const username = (
        process.env.USERNAME?.trim() || os.userInfo().username
      ).trim();
      if (username && !/[\r\n\u0000]/.test(username)) {
        execFileSync(
          "icacls",
          [targetPath, "/inheritance:r", "/grant:r", `${username}:F`],
          { stdio: "ignore", windowsHide: true },
        );
      }
    } catch {
      // Best-effort Windows ACL hardening
    }
  }

  return targetPath;
}

export function readRuntimeServerToken(
  port: number,
  homeDir?: string,
): RuntimeServerTokenRecord | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  let targetPath: string;
  try {
    targetPath = getRuntimeTokenPath(port, homeDir);
  } catch {
    return null;
  }
  try {
    const st = fsSync.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    if (st.size > MAX_RUNTIME_TOKEN_FILE_BYTES) {
      return null;
    }
    const raw = fsSync.readFileSync(targetPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      rec.service !== "agent-studio" ||
      rec.port !== port ||
      typeof rec.pid !== "number" ||
      !Number.isInteger(rec.pid) ||
      rec.pid <= 0 ||
      typeof rec.token !== "string" ||
      rec.token.trim().length === 0 ||
      /\s/.test(rec.token) ||
      typeof rec.host !== "string" ||
      typeof rec.version !== "string" ||
      typeof rec.startedAt !== "string"
    ) {
      return null;
    }
    return {
      service: "agent-studio",
      version: rec.version,
      pid: rec.pid,
      port: rec.port,
      host: rec.host,
      token: rec.token,
      startedAt: rec.startedAt,
    };
  } catch {
    return null;
  }
}

export function removeRuntimeServerTokenIfOwner(
  port: number,
  pid: number,
  token: string,
  homeDir?: string,
): void {
  try {
    const existing = readRuntimeServerToken(port, homeDir);
    if (!existing) return;
    if (existing.pid !== pid || !verifyTokenTimingSafe(existing.token, token)) {
      return;
    }
    const targetPath = getRuntimeTokenPath(port, homeDir);
    fsSync.unlinkSync(targetPath);
  } catch {
    // Non-fatal cleanup
  }
}
