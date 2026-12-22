import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listProjects, slugifyProjectId } from "../board/registry.js";
import { withFileLock } from "../models/store.js";
import {
  deriveMockupSlug,
  type MockupAgentActivity,
  type MockupChatMessage,
} from "../schema/mockup-chat.js";
import {
  MAX_MOCKUP_CONTROLS_BYTES,
  MockupControlsConfigSchema,
  type MockupControlsConfig,
} from "../schema/mockup-controls.js";
import { parseTeamYaml } from "../schema/team.js";
import type { PendingHumanPrompt } from "../schema/telemetry.js";
import {
  normalizeComparePath,
  pathMatchesRoot,
} from "../telemetry/adapters/project-match.js";
import { normalizeWsPath } from "../telemetry/types.js";
import {
  DEFAULT_CHAT_LIMIT,
  MAX_FEEDBACK_BYTES,
  MOCKUP_CHAT_LOCK_TARGET,
  readMockupChatSummary,
  type MockupChatSummary,
} from "./mockup-chat.js";
import { verifyTokenTimingSafe } from "./runtime-token.js";

export { deriveMockupSlug };

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-test",
  "__pycache__",
  ".venv",
  "venv",
  "bin",
  "obj",
  "build",
]);

const RENDER_ASSET_EXTS = [".css", ".js", ".mjs", ".svg"];
const STUB_READ_BYTES = 2048;
export const MOCKUP_STUB_COMMENT = "<!-- agent-studio:stub -->";
const MOCKUP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MOCKUP_CAPABILITY_TTL_MS = 15 * 60 * 1000;
export const MAX_MOCKUP_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_MOCKUP_FEEDBACK_BYTES = MAX_FEEDBACK_BYTES;
const MAX_TEAM_YAML_BYTES = 1024 * 1024;
export const MOCKUP_SAFE_ASSET_EXTS = new Set([
  ".css",
  ".js",
  ".mjs",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".json",
]);
export const STATIC_WEB_ASSET_EXTS = new Set([
  ".html",
  ".css",
  ".js",
  ".mjs",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".json",
  ".txt",
]);

export function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";
}

export type ContainedEntryStatus =
  | "ok"
  | "missing"
  | "symlink"
  | "wrong_kind"
  | "escape"
  | "too_large"
  | "error";

export type ContainedEntryResult =
  | {
      status: "ok";
      stat: fsSync.Stats;
      realPath: string;
    }
  | {
      status: Exclude<ContainedEntryStatus, "ok">;
      error?: unknown;
    };

/**
 * Verifies that `targetPath` is a non-symlink regular file or directory whose
 * resolved realpath remains contained within `baseReal` (when provided).
 */
export async function assertContainedRegularEntry(
  baseReal: string | null,
  targetPath: string,
  kind: "file" | "dir",
  options?: { maxBytes?: number },
): Promise<ContainedEntryResult> {
  let lst: fsSync.Stats;
  try {
    lst = await fs.lstat(targetPath);
  } catch (err) {
    return isEnoent(err)
      ? { status: "missing", error: err }
      : { status: "error", error: err };
  }
  if (lst.isSymbolicLink()) {
    return { status: "symlink" };
  }
  if (kind === "dir" ? !lst.isDirectory() : !lst.isFile()) {
    return { status: "wrong_kind" };
  }
  if (options?.maxBytes !== undefined && lst.size > options.maxBytes) {
    return { status: "too_large" };
  }
  let realPath: string;
  try {
    realPath = await fs.realpath(targetPath);
  } catch (err) {
    return isEnoent(err)
      ? { status: "missing", error: err }
      : { status: "error", error: err };
  }
  if (baseReal && !pathMatchesRoot(realPath, baseReal)) {
    return { status: "escape" };
  }
  return { status: "ok", stat: lst, realPath };
}

// Intentionally distinct from compiler/shared.ts resolveRealWithMissingTail:
// isProtectedWorkspaceRoot and workspace filters require a non-throwing fallback
// to the nearest resolvable ancestor when encountering dangling symlinks.
function resolveRealWithAncestorSync(targetPath: string): string {
  const realFn =
    typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native
      : fsSync.realpathSync;
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realFn(cur);
      return trailing.length > 0 ? path.join(real, ...trailing) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      trailing.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isAllowedAntigravityWorktree(
  candNorm: string,
  geminiSubtreeNorm: string,
  sensitiveSubdirSet: ReadonlySet<string>,
): boolean {
  const worktreesPrefix = `${geminiSubtreeNorm}/antigravity/worktrees/`;
  if (!candNorm.startsWith(worktreesPrefix)) {
    return false;
  }
  const rel = candNorm.slice(worktreesPrefix.length);
  if (!rel) return false;
  const segments = rel.split("/").filter(Boolean);
  // Require at least <repo>/<worktree> (depth >= 2 under worktrees/)
  if (segments.length < 2) return false;
  for (const seg of segments) {
    if (
      seg === "." ||
      seg === ".." ||
      sensitiveSubdirSet.has(seg.toLowerCase())
    ) {
      return false;
    }
  }
  return true;
}

export function isProtectedWorkspaceRoot(
  root: string,
  options?: { allowTempSubdirs?: boolean },
): boolean {
  if (!root || typeof root !== "string" || root.includes("\u0000")) {
    return true;
  }
  const trimmed = root.trim();
  if (!trimmed) return true;

  const rawPosix = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const posixSystemTrees = [
    "/bin",
    "/sbin",
    "/usr",
    "/etc",
    "/var",
    "/lib",
    "/lib64",
    "/opt",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/run",
    "/system",
    "/library",
    "/applications",
    "/private/etc",
    "/private/var",
  ];
  if (rawPosix === "" || rawPosix === "/") return true;
  if (
    /^[a-z]:\/(windows|program files( \(x86\))?|programdata)(?:\/|$)/i.test(
      rawPosix,
    )
  ) {
    return true;
  }
  if (trimmed.startsWith("/")) {
    for (const sysTree of posixSystemTrees) {
      if (rawPosix === sysTree || rawPosix.startsWith(sysTree + "/")) {
        return true;
      }
    }
  }

  const allowTempSubdirs = options?.allowTempSubdirs !== false;

  const homePaths = new Set<string>();
  const homeRawList = [
    os.homedir(),
    process.env.HOME?.trim(),
    process.env.USERPROFILE?.trim(),
  ].filter((v): v is string => Boolean(v));
  for (const h of homeRawList) {
    for (const hv of [path.resolve(h), resolveRealWithAncestorSync(h)]) {
      const norm = normalizeComparePath(hv);
      if (norm) homePaths.add(norm);
    }
  }

  const homeAncestors = new Set<string>();
  for (const hNorm of homePaths) {
    let cur = path.posix.dirname(hNorm);
    while (cur && cur !== "." && cur !== "/" && !/^[a-z]:\/?$/i.test(cur)) {
      homeAncestors.add(cur.replace(/\/+$/, ""));
      const next = path.posix.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const sensitiveSubdirs = [
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".config",
    ".kube",
    ".docker",
    ".npm",
    ".gemini",
    ".claude",
    ".vscode",
    ".agent-studio",
  ];
  const sensitiveSubdirSet = new Set(sensitiveSubdirs);
  const protectedHomeSubtrees: Array<{ sub: string; path: string }> = [];
  for (const hNorm of homePaths) {
    for (const sub of sensitiveSubdirs) {
      protectedHomeSubtrees.push({ sub, path: `${hNorm}/${sub}` });
    }
  }

  const tempRoots = new Set<string>();
  for (const t of [
    os.tmpdir(),
    process.env.TMPDIR,
    process.env.TEMP,
    process.env.TMP,
  ].filter(Boolean) as string[]) {
    tempRoots.add(normalizeComparePath(path.resolve(t)));
    tempRoots.add(normalizeComparePath(resolveRealWithAncestorSync(t)));
  }

  const isStrictTempChild = (candNorm: string): boolean => {
    if (!allowTempSubdirs) return false;
    for (const tr of tempRoots) {
      if (tr && candNorm.startsWith(tr + "/")) return true;
    }
    return false;
  };

  const winSystemRoots: string[] = [];
  const winDrive = (process.env.SystemDrive || "C:").replace(/\\+$/, "");
  for (const envVar of [
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramData,
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    `${winDrive}\\Windows`,
    `${winDrive}\\Program Files`,
    `${winDrive}\\Program Files (x86)`,
    `${winDrive}\\ProgramData`,
  ]) {
    if (envVar && envVar.trim()) {
      winSystemRoots.push(normalizeComparePath(path.resolve(envVar.trim())));
      winSystemRoots.push(
        normalizeComparePath(resolveRealWithAncestorSync(envVar.trim())),
      );
    }
  }

  const resolved = path.resolve(trimmed);
  const real = resolveRealWithAncestorSync(resolved);
  for (const rawCand of [resolved, real]) {
    const parsedRoot = normalizeComparePath(path.parse(rawCand).root);
    const cand = normalizeComparePath(rawCand);
    if (!cand || cand === parsedRoot) return true;
    if (/^\/\/[^/]+\/[^/]+$/.test(cand)) return true;

    if (homePaths.has(cand) || homeAncestors.has(cand)) return true;
    for (const entry of protectedHomeSubtrees) {
      if (cand === entry.path || cand.startsWith(entry.path + "/")) {
        // Carve out Antigravity git worktrees strictly under ~/.gemini/antigravity/worktrees/<repo>/<worktree>
        if (
          entry.sub === ".gemini" &&
          isAllowedAntigravityWorktree(cand, entry.path, sensitiveSubdirSet)
        ) {
          continue;
        }
        return true;
      }
    }
    if (tempRoots.has(cand)) return true;

    if (isStrictTempChild(cand)) {
      continue;
    }

    const candLow = cand.toLowerCase();
    for (const sysTree of posixSystemTrees) {
      if (candLow === sysTree || candLow.startsWith(sysTree + "/")) {
        return true;
      }
    }
    for (const winTree of winSystemRoots) {
      if (
        winTree &&
        (candLow === winTree.toLowerCase() ||
          candLow.startsWith(winTree.toLowerCase() + "/"))
      ) {
        return true;
      }
    }
  }

  return false;
}

export function signMockupCapabilityToken(
  secret: Buffer | string,
  mockupId: string,
  nowMs = Date.now(),
  ttlMs = MOCKUP_CAPABILITY_TTL_MS,
): string {
  const expMs = Math.max(0, Math.floor(nowMs + ttlMs));
  const expHex = expMs.toString(16);
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`mockup:${mockupId}:${expHex}`)
    .digest("base64url");
  return `${expHex}.${sig}`;
}

export function verifyMockupCapabilityToken(
  secret: Buffer | string,
  token: string,
  mockupId: string,
  nowMs = Date.now(),
): boolean {
  if (typeof token !== "string" || !token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot >= token.length - 1) return false;
  const expHex = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^[0-9a-f]{1,16}$/i.test(expHex) || !sig || sig.includes(".")) {
    return false;
  }
  const expMs = Number.parseInt(expHex, 16);
  if (!Number.isFinite(expMs) || expMs < nowMs) {
    return false;
  }
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`mockup:${mockupId}:${expHex}`)
    .digest("base64url");
  return verifyTokenTimingSafe(sig, expectedSig);
}

export function encodeMockupUrlPath(mockupId: string): string {
  return mockupId
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function buildMockupCapabilityUrl(
  secret: Buffer | string,
  mockupId: string,
  nowMs = Date.now(),
): string {
  const capToken = signMockupCapabilityToken(secret, mockupId, nowMs);
  return `/api/mockup-p/${capToken}/${encodeMockupUrlPath(mockupId)}`;
}

export class MockupStubError extends Error {
  readonly statusCode: 400 | 403;

  constructor(message: string, statusCode: 400 | 403 = 400) {
    super(message);
    this.name = "MockupStubError";
    this.statusCode = statusCode;
  }
}

export async function detectMockupStub(filePath: string): Promise<boolean> {
  let fh: fs.FileHandle | null = null;
  try {
    const lst = await fs.lstat(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    fh = await fs.open(filePath, "r");
    const buf = Buffer.allocUnsafe(STUB_READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, STUB_READ_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.toString("utf8", 0, bytesRead);
    return (
      head.includes(MOCKUP_STUB_COMMENT) ||
      /data-agent-studio-stub\s*=\s*["']true["']/i.test(head)
    );
  } catch {
    return false;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

export interface MockupEntry {
  id: string;
  slug: string;
  project: string;
  project_name: string;
  rel_path: string;
  file_path: string;
  abs_dir: string;
  scan_root?: string;
  is_stub?: boolean;
}

export interface HydratedMockup {
  id: string;
  slug: string;
  url: string;
  project: string;
  project_name: string;
  name: string;
  rel_path: string;
  abs_dir: string;
  mtime: number;
  size: number;
  is_stub?: boolean;
  has_feedback: boolean;
  feedback_mtime: number;
  has_theme_json: boolean;
  theme_meta: Record<string, unknown> | null;
  controls?: MockupControlsConfig | null;
  feedback?: string;
  has_chat: boolean;
  chat_mtime: number;
  chat_count: number;
  unread_count: number;
  last_agent_id?: string;
  last_session_id?: string;
  active_prompt?: PendingHumanPrompt | null;
  activity?: MockupAgentActivity | null;
  chat_messages?: MockupChatMessage[];
}

export interface MockupDiscoveryResult {
  mockups: HydratedMockup[];
  projects: Array<{ id: string; name: string; count: number }>;
  selected: HydratedMockup | null;
  server_time: string;
}

export async function scanRenderAssetStats(
  absDir: string,
  baseMtimeMs: number,
  baseSize: number,
  maxDepth = 2,
  verifiedRealBaseDir?: string,
): Promise<{ assetMtimeMs: number; assetSize: number }> {
  let assetMtimeMs = baseMtimeMs;
  let assetSize = baseSize;
  let realBase = verifiedRealBaseDir;
  if (!realBase) {
    const baseCheck = await assertContainedRegularEntry(null, absDir, "dir");
    if (baseCheck.status !== "ok") {
      return { assetMtimeMs, assetSize };
    }
    realBase = baseCheck.realPath;
  }

  const visit = async (curDir: string, depth: number): Promise<void> => {
    let children: fsSync.Dirent[];
    try {
      children = await fs.readdir(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of children) {
      if (ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
      const childPath = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(ent.name.toLowerCase())) {
          const subCheck = await assertContainedRegularEntry(
            realBase,
            childPath,
            "dir",
          );
          if (subCheck.status === "ok") {
            await visit(childPath, depth + 1);
          }
        }
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (RENDER_ASSET_EXTS.some((ext) => lower.endsWith(ext))) {
          const sst = await fs.lstat(childPath).catch(() => null);
          if (sst && !sst.isSymbolicLink() && sst.isFile()) {
            assetMtimeMs = Math.max(assetMtimeMs, sst.mtimeMs);
            assetSize += sst.size;
          }
        }
      }
    }
  };

  await visit(absDir, 0);
  return { assetMtimeMs, assetSize };
}

export async function readMockupThemeMeta(absDir: string): Promise<{
  hasThemeJson: boolean;
  themeMeta: Record<string, unknown> | null;
}> {
  let hasThemeJson = false;
  let themeMeta: Record<string, unknown> | null = null;
  try {
    const tjPath = path.join(absDir, "theme.json");
    const tjst = await fs.lstat(tjPath);
    if (!tjst.isSymbolicLink() && tjst.isFile()) {
      hasThemeJson = true;
      if (tjst.size <= 65536) {
        const rawTj = await fs.readFile(tjPath, "utf8");
        const parsed: unknown = JSON.parse(rawTj);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          themeMeta = parsed as Record<string, unknown>;
        }
      }
    }
  } catch {
    // no theme.json
  }
  return { hasThemeJson, themeMeta };
}

export async function readMockupControls(
  absDir: string,
): Promise<MockupControlsConfig | null> {
  try {
    const ctrlPath = path.join(absDir, "controls.json");
    const st = await fs.lstat(ctrlPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MOCKUP_CONTROLS_BYTES) {
      return null;
    }
    const raw = await fs.readFile(ctrlPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    const validated = MockupControlsConfigSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

export async function writeMockupControls(
  absDir: string,
  controls: MockupControlsConfig | null,
): Promise<{ controlsPath: string; cleared: boolean }> {
  const dirCheck = await assertContainedRegularEntry(
    null,
    path.resolve(absDir),
    "dir",
  );
  if (dirCheck.status !== "ok") {
    throw new MockupStubError("Mockup directory does not exist or is invalid.", 400);
  }
  const ctrlPath = path.join(dirCheck.realPath, "controls.json");
  try {
    const existing = await fs.lstat(ctrlPath);
    if (existing.isSymbolicLink()) {
      throw new MockupStubError("Refusing to write controls.json through symlink.", 403);
    }
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  if (controls === null) {
    try {
      await fs.unlink(ctrlPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    return { controlsPath: ctrlPath, cleared: true };
  }
  const validated = MockupControlsConfigSchema.parse(controls);
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  if (Buffer.byteLength(payload, "utf8") > MAX_MOCKUP_CONTROLS_BYTES) {
    throw new MockupStubError("controls.json exceeds 64 KB limit.", 400);
  }
  const tmpPath = `${ctrlPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, payload, "utf8");
  await fs.rename(tmpPath, ctrlPath);
  return { controlsPath: ctrlPath, cleared: false };
}

export async function readMockupDisplayName(
  entry: Pick<MockupEntry, "abs_dir" | "rel_path">,
): Promise<string> {
  const { themeMeta } = await readMockupThemeMeta(entry.abs_dir);
  return prettifyMockupName(entry.rel_path, themeMeta);
}

function prettifyMockupName(
  relPath: string,
  themeMeta: Record<string, unknown> | null,
): string {
  if (themeMeta && typeof themeMeta.name === "string" && themeMeta.name.trim()) {
    return themeMeta.name.trim();
  }
  const parts = relPath.split("/").filter(Boolean);
  const file = parts[parts.length - 1] ?? relPath;
  const base = file.replace(/\.html$/i, "");
  if (base.toLowerCase() === "mockup" && parts.length >= 2) {
    return parts[parts.length - 2]!;
  }
  return base;
}

function isMockupHtmlFile(
  fname: string,
  relParts: string[],
  isExplicitDir: boolean,
): boolean {
  const low = fname.toLowerCase();
  if (!low.endsWith(".html")) return false;
  if (low.startsWith("mockup") || low.startsWith("design-mockup")) return true;
  if (isExplicitDir && relParts.length === 0) return true;
  const lastDir = (relParts[relParts.length - 1] ?? "").toLowerCase();
  if (lastDir === "mockups") return true;
  const parentDir = (relParts[relParts.length - 2] ?? "").toLowerCase();
  if (parentDir === "themes") return true;
  return false;
}

async function isSafeScanRoot(dirPath: string): Promise<boolean> {
  const rp = path.resolve(dirPath);
  if (isProtectedWorkspaceRoot(rp)) return false;
  const res = await assertContainedRegularEntry(null, rp, "dir");
  if (res.status !== "ok") return false;
  return !isProtectedWorkspaceRoot(res.realPath);
}

function getEntryMtimeMsSync(entry: MockupEntry): number {
  try {
    const lst = fsSync.lstatSync(entry.file_path);
    if (lst.isSymbolicLink() || !lst.isFile()) return 0;
    return lst.mtimeMs;
  } catch {
    return 0;
  }
}

function disambiguateMockupCandidates(
  candidates: MockupEntry[],
  preferredProjectId?: string,
): MockupEntry | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const projLower = preferredProjectId?.trim().toLowerCase();
  let pool = candidates;
  if (projLower && projLower !== "all") {
    const projMatches = candidates.filter(
      (e) =>
        e.project.toLowerCase() === projLower ||
        e.project_name.toLowerCase() === projLower,
    );
    if (projMatches.length === 1) return projMatches[0]!;
    if (projMatches.length > 1) pool = projMatches;
  }

  return [...pool].sort((a, b) => {
    const mtDiff = getEntryMtimeMsSync(b) - getEntryMtimeMsSync(a);
    if (mtDiff !== 0) return mtDiff;
    return a.id.localeCompare(b.id);
  })[0]!;
}

export function resolveMockupTarget(
  target: string,
  entries: MockupEntry[],
  scope?: { projectId?: string; workspacePath?: string },
): MockupEntry | null {
  const rawTarget = target.trim();
  if (!rawTarget || entries.length === 0) return null;

  let pool = entries;
  const ws = scope?.workspacePath?.trim();
  if (ws) {
    const realWs = resolveRealWithAncestorSync(ws);
    pool = entries.filter(
      (e) =>
        pathMatchesRoot(e.abs_dir, ws) ||
        pathMatchesRoot(resolveRealWithAncestorSync(e.abs_dir), realWs),
    );
    if (pool.length === 0) return null;
  }

  const preferredProj = scope?.projectId?.trim();

  // 1. Exact ID
  const exactId = pool.filter((e) => e.id === rawTarget);
  if (exactId.length > 0) {
    return disambiguateMockupCandidates(exactId, preferredProj);
  }
  const lowerTarget = rawTarget.toLowerCase();
  const ciId = pool.filter((e) => e.id.toLowerCase() === lowerTarget);
  if (ciId.length > 0) {
    return disambiguateMockupCandidates(ciId, preferredProj);
  }

  // 2. Relative Path
  const norm = rawTarget.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const normStripped = norm.replace(/^docs\/mockups\//i, "");
  const normLower = norm.toLowerCase();
  const normStrippedLower = normStripped.toLowerCase();
  const relMatches = pool.filter((e) => {
    const relLow = e.rel_path.toLowerCase();
    const idLow = e.id.toLowerCase();
    return (
      relLow === normLower ||
      relLow === normStrippedLower ||
      idLow.endsWith("/" + normLower) ||
      idLow.endsWith("/" + normStrippedLower)
    );
  });
  if (relMatches.length > 0) {
    return disambiguateMockupCandidates(relMatches, preferredProj);
  }

  // 3. Slug Match
  const slugMatches = pool.filter((e) => {
    const slug = (e.slug || deriveMockupSlug(e.rel_path)).toLowerCase();
    return slug === lowerTarget;
  });
  if (slugMatches.length > 0) {
    return disambiguateMockupCandidates(slugMatches, preferredProj);
  }

  return null;
}

async function readBoundedTextTailSyncSafe(
  filePath: string,
  size: number,
  maxBytes: number,
): Promise<string> {
  if (size <= 0) return "";
  const readLen = Math.min(size, maxBytes);
  const startOffset = Math.max(0, size - readLen);
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const { bytesRead } = await fh.read(
        buf,
        totalRead,
        readLen - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return buf.toString("utf8", 0, totalRead);
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function walkMockups(
  rootDir: string,
  projectId: string,
  projectName: string,
  isExplicit: boolean,
  seenFiles: Set<string>,
  usedIds: Set<string>,
  out: MockupEntry[],
): Promise<void> {
  const maxDepth = 4;
  const rootCheck = await assertContainedRegularEntry(null, rootDir, "dir");
  if (rootCheck.status !== "ok") return;
  const realRootDir = rootCheck.realPath;

  const visit = async (curDir: string, relParts: string[]): Promise<void> => {
    const curCheck = await assertContainedRegularEntry(realRootDir, curDir, "dir");
    if (curCheck.status !== "ok") return;

    let entries;
    try {
      entries = await fs.readdir(curDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (
          relParts.length < maxDepth &&
          !ent.name.startsWith(".") &&
          !SKIP_DIRS.has(ent.name.toLowerCase())
        ) {
          await visit(path.join(curDir, ent.name), [...relParts, ent.name]);
        }
      } else if (ent.isFile()) {
        if (!isMockupHtmlFile(ent.name, relParts, isExplicit)) continue;
        const absFile = path.resolve(curDir, ent.name);
        const fileCheck = await assertContainedRegularEntry(
          realRootDir,
          absFile,
          "file",
        );
        if (fileCheck.status !== "ok") continue;
        const fkey = normalizeWsPath(absFile);
        if (seenFiles.has(fkey)) continue;
        seenFiles.add(fkey);

        const relPosix = [...relParts, ent.name].join("/");
        let mid = `${projectId}/${relPosix}`;
        let suffix = 2;
        while (usedIds.has(mid)) {
          mid = `${projectId}-${suffix}/${relPosix}`;
          suffix += 1;
        }
        usedIds.add(mid);

        out.push({
          id: mid,
          slug: deriveMockupSlug(relPosix),
          project: projectId,
          project_name: projectName,
          rel_path: relPosix,
          file_path: absFile,
          abs_dir: path.dirname(absFile),
          scan_root: rootDir,
          is_stub: await detectMockupStub(absFile),
        });
      }
    }
  };

  await visit(rootDir, []);
}

async function readTeamManifestMockupsDirs(
  rootDir: string,
  teamPath = ".agent-team/team.yaml",
): Promise<{
  resolvedRoot: string;
  realRoot: string;
  mockupsDirs: string[];
} | null> {
  try {
    const resolvedRoot = path.resolve(rootDir);
    const realRoot = await fs.realpath(resolvedRoot);
    const teamYamlPath = path.resolve(resolvedRoot, teamPath);
    if (!pathMatchesRoot(teamYamlPath, resolvedRoot)) {
      return null;
    }
    const yamlCheck = await assertContainedRegularEntry(
      realRoot,
      teamYamlPath,
      "file",
      { maxBytes: MAX_TEAM_YAML_BYTES },
    );
    if (yamlCheck.status !== "ok") {
      return null;
    }
    const raw = await fs.readFile(teamYamlPath, "utf8");
    const manifest = parseTeamYaml(raw);
    return {
      resolvedRoot,
      realRoot,
      mockupsDirs: manifest.project.mockupsDirs ?? [],
    };
  } catch {
    return null;
  }
}

async function readManifestMockupDirs(
  rootDir: string,
  teamPath = ".agent-team/team.yaml",
): Promise<string[]> {
  const loaded = await readTeamManifestMockupsDirs(rootDir, teamPath);
  if (!loaded) return [];
  const contained: string[] = [];
  for (const relMockDir of loaded.mockupsDirs) {
    const candidate = path.resolve(loaded.resolvedRoot, relMockDir);
    if (!pathMatchesRoot(candidate, loaded.resolvedRoot)) continue;
    const dirCheck = await assertContainedRegularEntry(
      loaded.realRoot,
      candidate,
      "dir",
    );
    if (dirCheck.status === "ok") {
      contained.push(candidate);
    }
  }
  return contained;
}

export async function scanMockupEntries(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
  workspace?: string;
}): Promise<MockupEntry[]> {
  const candidates: Array<{
    root: string;
    projectId: string;
    projectName: string;
    isExplicit: boolean;
  }> = [];
  const seenRoots = new Set<string>();

  const addCandidate = async (
    dir: string,
    projectId: string,
    projectName: string,
    isExplicit: boolean,
  ): Promise<void> => {
    if (!(await isSafeScanRoot(dir))) return;
    const rp = path.resolve(dir);
    const key = normalizeWsPath(rp);
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    candidates.push({
      root: rp,
      projectId: slugifyProjectId(projectId),
      projectName: projectName.trim() || path.basename(rp),
      isExplicit,
    });
  };

  const wsFilterRaw = options?.workspace?.trim();
  if (wsFilterRaw) {
    const wsRoot = path.resolve(wsFilterRaw);
    const realWsRoot = resolveRealWithAncestorSync(wsRoot);
    if (!(await isSafeScanRoot(wsRoot))) {
      return [];
    }

    for (const d of options?.extraMockupDirs ?? []) {
      const resolvedDir = path.resolve(d);
      if (
        pathMatchesRoot(resolvedDir, wsRoot) ||
        pathMatchesRoot(resolveRealWithAncestorSync(resolvedDir), realWsRoot)
      ) {
        await addCandidate(
          resolvedDir,
          path.basename(resolvedDir),
          path.basename(resolvedDir),
          true,
        );
      }
    }

    let matchedProjectForWs: { id: string; title: string } | undefined;
    for (const proj of listProjects()) {
      const realProjRoot = resolveRealWithAncestorSync(proj.root);
      const projInWs =
        pathMatchesRoot(proj.root, wsRoot) ||
        pathMatchesRoot(realProjRoot, realWsRoot);
      const wsInProj =
        pathMatchesRoot(wsRoot, proj.root) ||
        pathMatchesRoot(realWsRoot, realProjRoot);
      if (!projInWs && !wsInProj) continue;
      if (wsInProj && !matchedProjectForWs) {
        matchedProjectForWs = { id: proj.id, title: proj.title };
      }

      const mockDirs = await readManifestMockupDirs(proj.root, proj.teamPath);
      for (const resolvedMockDir of mockDirs) {
        const realMockDir = resolveRealWithAncestorSync(resolvedMockDir);
        if (
          (pathMatchesRoot(resolvedMockDir, wsRoot) ||
            pathMatchesRoot(realMockDir, realWsRoot)) &&
          (pathMatchesRoot(resolvedMockDir, proj.root) ||
            pathMatchesRoot(realMockDir, realProjRoot))
        ) {
          await addCandidate(resolvedMockDir, proj.id, proj.title, true);
        }
      }
      if (projInWs && mockDirs.length === 0) {
        await addCandidate(proj.root, proj.id, proj.title, false);
      }
    }

    const wsMockDirs = await readManifestMockupDirs(wsRoot);
    const wsProjId = matchedProjectForWs?.id ?? path.basename(wsRoot);
    const wsProjName = matchedProjectForWs?.title ?? path.basename(wsRoot);
    for (const resolvedMockDir of wsMockDirs) {
      if (
        pathMatchesRoot(resolvedMockDir, wsRoot) ||
        pathMatchesRoot(resolveRealWithAncestorSync(resolvedMockDir), realWsRoot)
      ) {
        await addCandidate(resolvedMockDir, wsProjId, wsProjName, true);
      }
    }
    if (wsMockDirs.length === 0) {
      await addCandidate(wsRoot, wsProjId, wsProjName, false);
    }

    for (const ws of options?.workspaceRoots ?? []) {
      const resolvedWs = path.resolve(ws);
      const realWs = resolveRealWithAncestorSync(resolvedWs);
      if (
        pathMatchesRoot(resolvedWs, wsRoot) ||
        pathMatchesRoot(realWs, realWsRoot)
      ) {
        const wsExtraMockDirs = await readManifestMockupDirs(resolvedWs);
        const wsExtraId = path.basename(resolvedWs);
        for (const resolvedMockDir of wsExtraMockDirs) {
          if (
            pathMatchesRoot(resolvedMockDir, wsRoot) ||
            pathMatchesRoot(resolveRealWithAncestorSync(resolvedMockDir), realWsRoot)
          ) {
            await addCandidate(resolvedMockDir, wsExtraId, wsExtraId, true);
          }
        }
        if (wsExtraMockDirs.length === 0) {
          await addCandidate(resolvedWs, wsExtraId, wsExtraId, false);
        }
      }
    }
  } else {
    for (const d of options?.extraMockupDirs ?? []) {
      await addCandidate(d, path.basename(d), path.basename(d), true);
    }

    for (const proj of listProjects()) {
      if (!(await isSafeScanRoot(proj.root))) continue;
      let realProjRoot: string;
      try {
        realProjRoot = await fs.realpath(path.resolve(proj.root));
      } catch {
        continue;
      }
      const mockDirs = await readManifestMockupDirs(proj.root, proj.teamPath);
      for (const resolvedMockDir of mockDirs) {
        try {
          const realMockDir = await fs.realpath(resolvedMockDir);
          if (
            pathMatchesRoot(resolvedMockDir, proj.root) &&
            pathMatchesRoot(realMockDir, realProjRoot)
          ) {
            await addCandidate(resolvedMockDir, proj.id, proj.title, true);
          }
        } catch {
          // ignore unresolvable dir
        }
      }
      if (mockDirs.length === 0) {
        await addCandidate(proj.root, proj.id, proj.title, false);
      }
    }

    for (const ws of options?.workspaceRoots ?? []) {
      const resolvedWs = path.resolve(ws);
      if (!(await isSafeScanRoot(resolvedWs))) continue;
      let realWsRoot: string;
      try {
        realWsRoot = await fs.realpath(resolvedWs);
      } catch {
        continue;
      }
      const wsMockDirs = await readManifestMockupDirs(resolvedWs);
      const wsId = path.basename(resolvedWs);
      for (const resolvedMockDir of wsMockDirs) {
        try {
          const realMockDir = await fs.realpath(resolvedMockDir);
          if (
            pathMatchesRoot(resolvedMockDir, resolvedWs) &&
            pathMatchesRoot(realMockDir, realWsRoot)
          ) {
            await addCandidate(resolvedMockDir, wsId, wsId, true);
          }
        } catch {
          // ignore unresolvable dir
        }
      }
      if (wsMockDirs.length === 0) {
        await addCandidate(resolvedWs, wsId, wsId, false);
      }
    }
  }

  const out: MockupEntry[] = [];
  const seenFiles = new Set<string>();
  const usedIds = new Set<string>();

  for (const c of candidates) {
    await walkMockups(
      c.root,
      c.projectId,
      c.projectName,
      c.isExplicit,
      seenFiles,
      usedIds,
      out,
    );
  }

  if (wsFilterRaw) {
    const wsRoot = path.resolve(wsFilterRaw);
    const realWsRoot = resolveRealWithAncestorSync(wsRoot);
    return out.filter(
      (e) =>
        pathMatchesRoot(e.abs_dir, wsRoot) ||
        pathMatchesRoot(resolveRealWithAncestorSync(e.abs_dir), realWsRoot),
    );
  }

  return out;
}

export async function hydrateMockup(
  entry: MockupEntry,
  includeFeedback = false,
  options?: {
    includeChat?: boolean;
    chatLimit?: number;
    activePrompt?: PendingHumanPrompt | null;
    activity?: MockupAgentActivity | null;
    capabilitySecret?: Buffer | string;
  },
): Promise<HydratedMockup | null> {
  const dirCheck = await assertContainedRegularEntry(
    null,
    path.resolve(entry.abs_dir),
    "dir",
  );
  if (dirCheck.status !== "ok") return null;
  const fileCheck = await assertContainedRegularEntry(
    dirCheck.realPath,
    path.resolve(entry.file_path),
    "file",
  );
  if (fileCheck.status !== "ok") return null;
  const st = fileCheck.stat;

  const { assetMtimeMs } = await scanRenderAssetStats(
    entry.abs_dir,
    st.mtimeMs,
    st.size,
    2,
    dirCheck.realPath,
  );
  const mtime = assetMtimeMs / 1000;

  const fbPath = path.join(entry.abs_dir, "FEEDBACK.md");
  let hasFeedback = false;
  let feedbackMtime = 0;
  let feedbackText: string | undefined;
  try {
    const fbst = await fs.lstat(fbPath);
    if (!fbst.isSymbolicLink() && fbst.isFile()) {
      hasFeedback = true;
      feedbackMtime = fbst.mtimeMs / 1000;
      if (includeFeedback) {
        feedbackText = await readBoundedTextTailSyncSafe(
          fbPath,
          fbst.size,
          MAX_MOCKUP_FEEDBACK_BYTES,
        );
      }
    }
  } catch {
    if (includeFeedback) feedbackText = "";
  }

  const { hasThemeJson, themeMeta } = await readMockupThemeMeta(entry.abs_dir);
  const controls = await readMockupControls(entry.abs_dir);

  const slug = entry.slug || deriveMockupSlug(entry.rel_path);
  const includeChatMessages = options?.includeChat ?? includeFeedback;
  let chatSummary: MockupChatSummary = {
    messages: [],
    totalCount: 0,
    unreadCount: 0,
    hasChat: false,
    chatMtimeSec: 0,
  };
  try {
    chatSummary = await readMockupChatSummary(
      {
        id: entry.id,
        slug,
        abs_dir: entry.abs_dir,
        scan_root: entry.scan_root,
      },
      { limit: options?.chatLimit ?? DEFAULT_CHAT_LIMIT },
    );
  } catch {
    // Graceful fallback if chat file is unreadable/symlinked during listing
  }

  const isStub = entry.is_stub ?? (await detectMockupStub(entry.file_path));

  const hydrated: HydratedMockup = {
    id: entry.id,
    slug,
    url: options?.capabilitySecret
      ? buildMockupCapabilityUrl(options.capabilitySecret, entry.id)
      : `/api/mockup?id=${encodeURIComponent(entry.id)}`,
    project: entry.project,
    project_name: entry.project_name,
    name: prettifyMockupName(entry.rel_path, themeMeta),
    rel_path: entry.rel_path,
    abs_dir: entry.abs_dir,
    mtime,
    size: st.size,
    is_stub: isStub,
    has_feedback: hasFeedback,
    feedback_mtime: feedbackMtime,
    has_theme_json: hasThemeJson,
    theme_meta: themeMeta,
    ...(controls ? { controls } : {}),
    has_chat: chatSummary.hasChat,
    chat_mtime: chatSummary.chatMtimeSec,
    chat_count: chatSummary.totalCount,
    unread_count: chatSummary.unreadCount,
    ...(chatSummary.lastAgentId
      ? { last_agent_id: chatSummary.lastAgentId }
      : {}),
    ...(chatSummary.lastSessionId
      ? { last_session_id: chatSummary.lastSessionId }
      : {}),
  };
  if (includeFeedback) {
    hydrated.feedback = feedbackText ?? "";
  }
  if (includeChatMessages) {
    hydrated.chat_messages = chatSummary.messages;
    hydrated.active_prompt = options?.activePrompt ?? null;
  }
  if (options?.activity !== undefined) {
    hydrated.activity = options.activity;
  }
  return hydrated;
}

async function enrichHydratedSelection(
  base: HydratedMockup,
  entry: MockupEntry,
  activePrompt: PendingHumanPrompt | null,
): Promise<HydratedMockup> {
  let feedbackText = "";
  if (base.has_feedback) {
    const fbPath = path.join(entry.abs_dir, "FEEDBACK.md");
    try {
      const fbst = await fs.lstat(fbPath);
      if (!fbst.isSymbolicLink() && fbst.isFile()) {
        feedbackText = await readBoundedTextTailSyncSafe(
          fbPath,
          fbst.size,
          MAX_MOCKUP_FEEDBACK_BYTES,
        );
      }
    } catch {
      feedbackText = "";
    }
  }
  let chatMessages: MockupChatMessage[] = [];
  if (base.has_chat) {
    try {
      const summary = await readMockupChatSummary(
        {
          id: entry.id,
          slug: base.slug,
          abs_dir: entry.abs_dir,
          scan_root: entry.scan_root,
        },
        { limit: DEFAULT_CHAT_LIMIT },
      );
      chatMessages = summary.messages;
    } catch {
      chatMessages = [];
    }
  }
  return {
    ...base,
    feedback: feedbackText,
    chat_messages: chatMessages,
    active_prompt: activePrompt,
  };
}

export async function discoverMockups(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
  workspace?: string;
  project?: string;
  ide?: string;
  selectedId?: string;
  activePrompts?: PendingHumanPrompt[];
  getActivity?: (mockupId: string, ide?: string) => MockupAgentActivity | null;
  capabilitySecret?: Buffer | string;
  prefetchedEntries?: MockupEntry[];
}): Promise<MockupDiscoveryResult> {
  const entries =
    options?.prefetchedEntries ??
    (await scanMockupEntries({
      extraMockupDirs: options?.extraMockupDirs,
      workspaceRoots: options?.workspaceRoots,
      workspace: options?.workspace,
    }));

  const projMap = new Map<string, { id: string; name: string; count: number }>();
  for (const e of entries) {
    const existing = projMap.get(e.project);
    if (existing) {
      existing.count += 1;
    } else {
      projMap.set(e.project, { id: e.project, name: e.project_name, count: 1 });
    }
  }
  const projects = [...projMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  const pf = options?.project?.trim();
  const wsScoped = Boolean(options?.workspace?.trim());
  const exactMatches =
    pf && pf.toUpperCase() !== "ALL"
      ? entries.filter(
          (e) =>
            e.project.toLowerCase() === pf.toLowerCase() ||
            e.project_name.toLowerCase() === pf.toLowerCase(),
        )
      : entries;
  // When workspace already scoped the scan (e.g. embed=1 in a worktree whose registered
  // project slug differs from .agent-team/team.yaml project.id), keep workspace items if pf has no exact match.
  const candidateEntries =
    exactMatches.length > 0 ? exactMatches : wsScoped ? entries : [];

  const selId = options?.selectedId?.trim();
  const explicitSelectedEntry = selId
    ? resolveMockupTarget(selId, entries, {
        projectId: pf,
        workspacePath: options?.workspace,
      })
    : null;

  const findActivePrompt = (entry: MockupEntry): PendingHumanPrompt | null =>
    options?.activePrompts?.find(
      (p) =>
        p.status === "pending" &&
        ((p.mockupId && p.mockupId.toLowerCase() === entry.id.toLowerCase()) ||
          (p.mockupSlug &&
            p.mockupSlug.toLowerCase() === entry.slug.toLowerCase())),
    ) ?? null;

  const preselectedId = explicitSelectedEntry
    ? explicitSelectedEntry.id
    : candidateEntries.length === 1
      ? candidateEntries[0]!.id
      : null;

  const filtered: HydratedMockup[] = [];
  const entryById = new Map<string, MockupEntry>();
  let selected: HydratedMockup | null = null;

  for (const e of candidateEntries) {
    const isPreselected = preselectedId !== null && e.id === preselectedId;
    const activity = options?.getActivity
      ? (options.getActivity(e.id, options.ide) ?? null)
      : undefined;
    const h = await hydrateMockup(e, isPreselected, {
      ...(isPreselected
        ? { includeChat: true, activePrompt: findActivePrompt(e) }
        : {}),
      ...(activity !== undefined ? { activity } : {}),
      capabilitySecret: options?.capabilitySecret,
    });
    if (h) {
      entryById.set(h.id, e);
      if (isPreselected) {
        selected = h;
        const {
          feedback: _f,
          chat_messages: _cm,
          active_prompt: _ap,
          ...listItem
        } = h;
        filtered.push(listItem);
      } else {
        filtered.push(h);
      }
    }
  }

  filtered.sort(
    (a, b) =>
      b.mtime - a.mtime ||
      a.project_name.localeCompare(b.project_name) ||
      a.rel_path.localeCompare(b.rel_path),
  );

  if (explicitSelectedEntry && !selected) {
    const activity = options?.getActivity
      ? (options.getActivity(explicitSelectedEntry.id, options.ide) ?? null)
      : undefined;
    selected = await hydrateMockup(explicitSelectedEntry, true, {
      includeChat: true,
      activePrompt: findActivePrompt(explicitSelectedEntry),
      ...(activity !== undefined ? { activity } : {}),
      capabilitySecret: options?.capabilitySecret,
    });
  }

  if (!selected && filtered[0]) {
    const top = filtered[0];
    const topEntry = entryById.get(top.id);
    if (topEntry) {
      selected = await enrichHydratedSelection(
        top,
        topEntry,
        findActivePrompt(topEntry),
      );
    }
  }

  return {
    mockups: filtered,
    projects,
    selected,
    server_time: new Date().toTimeString().slice(0, 8),
  };
}

export async function resolveMockupAsset(
  absDir: string,
  relAsset: string,
  options?: {
    allowedExts?: ReadonlySet<string>;
    maxBytes?: number;
  },
): Promise<{ status: 200 | 403 | 404; filePath?: string; size?: number }> {
  const raw = String(relAsset || "")
    .trim()
    .replace(/\\/g, "/");
  if (
    !raw ||
    raw.includes("\u0000") ||
    raw.startsWith("/") ||
    /^[A-Za-z]:/.test(raw)
  ) {
    return { status: 403 };
  }
  const parts = raw.split("/");
  if (parts.some((p) => p === ".." || p === "" || p === "." || p.startsWith("."))) {
    return { status: 403 };
  }

  const baseName = (parts[parts.length - 1] ?? "").toLowerCase();
  if (baseName === "feedback.md" || baseName === "chat.jsonl") {
    return { status: 403 };
  }

  if (options?.allowedExts) {
    const ext = path.extname(baseName).toLowerCase();
    if (!ext || !options.allowedExts.has(ext)) {
      return { status: 403 };
    }
  }

  const base = path.resolve(absDir);
  const target = path.resolve(base, raw);
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { status: 403 };
  }

  const baseRes = await assertContainedRegularEntry(null, base, "dir");
  if (baseRes.status !== "ok") {
    return {
      status:
        baseRes.status === "symlink" || baseRes.status === "wrong_kind"
          ? 403
          : 404,
    };
  }
  const maxBytes = options?.maxBytes ?? MAX_MOCKUP_ASSET_BYTES;
  const targetRes = await assertContainedRegularEntry(
    baseRes.realPath,
    target,
    "file",
    { maxBytes },
  );
  if (targetRes.status !== "ok") {
    return {
      status:
        targetRes.status === "symlink" ||
        targetRes.status === "too_large" ||
        targetRes.status === "escape"
          ? 403
          : 404,
    };
  }
  return { status: 200, filePath: target, size: targetRes.stat.size };
}

export async function appendMockupFeedback(
  absDir: string,
  input: { note: string; view?: string },
): Promise<{ path: string; feedback: string }> {
  const note = input.note.trim();
  if (!note) {
    throw new Error("Feedback note must not be empty");
  }
  const view =
    (input.view ?? "default").replace(/[\r\n]+/g, " ").trim() || "default";
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const fbPath = path.join(absDir, "FEEDBACK.md");
  const block = `\n## ${ts} (${view})\n\n${note}\n`;
  const feedback = await withFileLock(
    path.join(absDir, MOCKUP_CHAT_LOCK_TARGET),
    async () => {
      const fbCheck = await assertContainedRegularEntry(null, fbPath, "file");
      if (fbCheck.status === "symlink" || fbCheck.status === "wrong_kind") {
        throw new MockupStubError("FEEDBACK.md must not be a symlink", 403);
      }
      if (fbCheck.status === "error") {
        throw fbCheck.error;
      }
      await fs.appendFile(fbPath, block, "utf8");
      const fbStat = await fs.lstat(fbPath);
      return readBoundedTextTailSyncSafe(
        fbPath,
        fbStat.size,
        MAX_MOCKUP_FEEDBACK_BYTES,
      );
    },
  );
  return { path: fbPath, feedback };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildMockupStubHtml(opts: {
  slug: string;
  title?: string;
  summary?: string;
}): string {
  const displayTitle = opts.title?.trim() || opts.slug;
  const escapedTitle = escapeHtml(displayTitle);
  const escapedSlug = escapeHtml(opts.slug);
  const summaryText = opts.summary?.trim();
  const summaryBlock = summaryText
    ? `\n        <p class="stub-summary">${escapeHtml(summaryText)}</p>`
    : "";

  return `${MOCKUP_STUB_COMMENT}
<!doctype html>
<html lang="en" data-agent-studio-stub="true">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${escapedTitle} — Drafting Stub</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8fafc;
        --card: #ffffff;
        --border: rgba(15, 23, 42, 0.12);
        --text: #0f172a;
        --muted: #475569;
        --accent: #0284c7;
        --accent-soft: rgba(2, 132, 199, 0.12);
        --skeleton: rgba(148, 163, 184, 0.22);
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b1120;
          --card: #111827;
          --border: rgba(148, 163, 184, 0.18);
          --text: #f1f5f9;
          --muted: #94a3b8;
          --accent: #38bdf8;
          --accent-soft: rgba(56, 189, 248, 0.14);
          --skeleton: rgba(148, 163, 184, 0.16);
        }
      }
      * {
        box-sizing: border-box;
      }
      html, body {
        margin: 0;
        min-height: 100dvh;
        background: var(--bg);
        color: var(--text);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        line-height: 1.5;
      }
      .stub-shell {
        min-height: 100dvh;
        display: grid;
        place-items: center;
        padding: clamp(1rem, 4vw, 2.5rem);
      }
      .stub-card {
        width: min(640px, 100%);
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 16px;
        padding: clamp(1.25rem, 3vw, 2rem);
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
      }
      .stub-badge {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.25rem 0.7rem;
        border-radius: 999px;
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--accent);
        background: var(--accent-soft);
      }
      .stub-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: var(--accent);
        animation: stubPulse 1.6s ease-in-out infinite;
      }
      h1 {
        margin: 0.85rem 0 0.35rem;
        font-size: clamp(1.25rem, 2.5vw, 1.6rem);
        line-height: 1.25;
      }
      .stub-meta {
        margin: 0;
        font-size: 0.85rem;
        color: var(--muted);
      }
      .stub-summary {
        margin: 0.9rem 0 0;
        color: var(--text);
        font-size: 0.95rem;
      }
      .stub-hint {
        margin: 1rem 0 1.25rem;
        font-size: 0.9rem;
        color: var(--muted);
      }
      .stub-wireframe {
        display: grid;
        gap: 0.65rem;
      }
      .stub-bar {
        height: 14px;
        border-radius: 8px;
        background: var(--skeleton);
      }
      .stub-bar.wide { width: 100%; height: 42px; }
      .stub-bar.med { width: 72%; }
      .stub-bar.short { width: 46%; }
      @keyframes stubPulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.85); }
      }
      @media (prefers-reduced-motion: reduce) {
        .stub-dot {
          animation: none;
        }
      }
    </style>
  </head>
  <body>
    <main class="stub-shell">
      <section class="stub-card" aria-live="polite">
        <span class="stub-badge">
          <span class="stub-dot" aria-hidden="true"></span>
          Drafting initial mockup…
        </span>
        <h1>${escapedTitle}</h1>
        <p class="stub-meta">Slug: <code>${escapedSlug}</code></p>${summaryBlock}
        <p class="stub-hint">
          Drafting initial mockup… Stay in Mockup Chat for live updates.
        </p>
        <div class="stub-wireframe" aria-hidden="true">
          <div class="stub-bar wide"></div>
          <div class="stub-bar med"></div>
          <div class="stub-bar short"></div>
        </div>
      </section>
    </main>
  </body>
</html>
`;
}

function throwIfUnsafeStubEntry(
  res: ContainedEntryResult,
  symlinkOrWrongKindMsg: string,
  escapeMsg: string,
): void {
  if (res.status === "symlink" || res.status === "wrong_kind") {
    throw new MockupStubError(symlinkOrWrongKindMsg, 403);
  }
  if (res.status === "escape") {
    throw new MockupStubError(escapeMsg, 403);
  }
  if (res.status === "error") {
    throw res.error;
  }
}

export async function createMockupStub(
  workspaceRoot: string,
  opts: {
    slug: string;
    title?: string;
    summary?: string;
    mockupsDirs?: string[];
  },
): Promise<{
  created: boolean;
  filePath: string;
  relPath: string;
  slug: string;
  isStub: boolean;
}> {
  const rawSlug = String(opts.slug ?? "").trim();
  if (!rawSlug) {
    throw new MockupStubError("Mockup slug must not be empty", 400);
  }
  if (
    rawSlug.includes("\u0000") ||
    rawSlug.includes("..") ||
    rawSlug.includes("/") ||
    rawSlug.includes("\\") ||
    /^[A-Za-z]:/.test(rawSlug) ||
    path.isAbsolute(rawSlug)
  ) {
    throw new MockupStubError("Forbidden mockup slug path characters", 403);
  }
  const slug = rawSlug.toLowerCase().replace(/\s+/g, "-").replace(/-+/g, "-");
  if (!MOCKUP_SLUG_RE.test(slug)) {
    throw new MockupStubError(
      "Invalid mockup slug: must match ^[a-z0-9][a-z0-9_-]{0,63}$",
      400,
    );
  }

  const wsRoot = path.resolve(workspaceRoot);
  if (isProtectedWorkspaceRoot(wsRoot)) {
    throw new MockupStubError("Unsafe workspace root for mockup stub", 403);
  }

  let primaryDirConfig = opts.mockupsDirs?.[0]?.trim();
  if (!primaryDirConfig) {
    const loaded = await readTeamManifestMockupsDirs(wsRoot);
    primaryDirConfig = loaded?.mockupsDirs[0]?.trim();
  }
  const relOrPrimary = primaryDirConfig || "docs/mockups";
  if (relOrPrimary.includes("\u0000") || relOrPrimary.split(/[\\/]/).includes("..")) {
    throw new MockupStubError("Forbidden primary mockups directory", 403);
  }

  const primaryMockupsDir = path.resolve(wsRoot, relOrPrimary);
  if (!pathMatchesRoot(primaryMockupsDir, wsRoot)) {
    throw new MockupStubError(
      "Configured mockups directory escapes workspace root",
      403,
    );
  }

  const targetDir = path.resolve(primaryMockupsDir, slug);
  const targetFile = path.resolve(targetDir, "mockup.html");
  const relFromPrimary = path.relative(primaryMockupsDir, targetFile);
  if (
    !relFromPrimary ||
    relFromPrimary.startsWith("..") ||
    path.isAbsolute(relFromPrimary) ||
    !pathMatchesRoot(targetDir, primaryMockupsDir)
  ) {
    throw new MockupStubError("Mockup stub target escapes primary mockups dir", 403);
  }

  const relPath = path.relative(wsRoot, targetFile).replace(/\\/g, "/");

  // Ensure existing path segments inside workspace are not symlinks
  const realWsRoot = await fs.realpath(wsRoot).catch(() => wsRoot);
  const primaryCheck = await assertContainedRegularEntry(
    realWsRoot,
    primaryMockupsDir,
    "dir",
  );
  throwIfUnsafeStubEntry(
    primaryCheck,
    "Primary mockups directory must not be a symlink",
    "Primary mockups directory escapes workspace",
  );

  const dirCheck = await assertContainedRegularEntry(
    realWsRoot,
    targetDir,
    "dir",
  );
  throwIfUnsafeStubEntry(
    dirCheck,
    "Mockup directory must not be a symlink",
    "Mockup directory escapes primary mockups directory",
  );

  const realPrimary =
    primaryCheck.status === "ok" ? primaryCheck.realPath : null;
  const fileCheck = await assertContainedRegularEntry(
    realPrimary,
    targetFile,
    "file",
  );
  if (fileCheck.status === "ok") {
    const isStub = await detectMockupStub(targetFile);
    return {
      created: false,
      filePath: targetFile,
      relPath,
      slug,
      isStub,
    };
  }
  throwIfUnsafeStubEntry(
    fileCheck,
    "Mockup target must be a regular file",
    "Mockup file escapes primary mockups directory",
  );

  // Walk up from targetDir to nearest existing ancestor and verify realpath stays inside workspace
  let probeDir = targetDir;
  while (true) {
    const ancCheck = await assertContainedRegularEntry(
      realWsRoot,
      probeDir,
      "dir",
    );
    if (ancCheck.status === "ok") {
      break;
    }
    throwIfUnsafeStubEntry(
      ancCheck,
      "Mockup ancestor directory must not be a symlink",
      "Mockup ancestor directory escapes workspace root",
    );
    const parent = path.dirname(probeDir);
    if (parent === probeDir || !pathMatchesRoot(parent, wsRoot)) {
      throw new MockupStubError("Mockup ancestor directory escapes workspace root", 403);
    }
    probeDir = parent;
  }

  await fs.mkdir(targetDir, { recursive: true });
  const primaryAfter = await assertContainedRegularEntry(
    realWsRoot,
    primaryMockupsDir,
    "dir",
  );
  const targetDirAfter =
    primaryAfter.status === "ok"
      ? await assertContainedRegularEntry(
          primaryAfter.realPath,
          targetDir,
          "dir",
        )
      : null;
  if (
    primaryAfter.status !== "ok" ||
    !targetDirAfter ||
    targetDirAfter.status !== "ok"
  ) {
    throw new MockupStubError("Mockup directory escapes primary mockups directory", 403);
  }

  const html = buildMockupStubHtml({
    slug,
    title: opts.title,
    summary: opts.summary,
  });

  try {
    await fs.writeFile(targetFile, html, { encoding: "utf8", flag: "wx" });
    return {
      created: true,
      filePath: targetFile,
      relPath,
      slug,
      isStub: true,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      const isStub = await detectMockupStub(targetFile);
      return {
        created: false,
        filePath: targetFile,
        relPath,
        slug,
        isStub,
      };
    }
    throw err;
  }
}

export interface MockupWatchDirPlan {
  recursiveDirs: string[];
  shallowDirs: string[];
}

export async function listConfiguredMockupWatchPlan(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
  priorityWorkspaceRoots?: string[];
}): Promise<MockupWatchDirPlan> {
  const recursiveDirs: string[] = [];
  const shallowDirs: string[] = [];
  const seenRecursive = new Set<string>();
  const seenShallow = new Set<string>();

  const pushExistingDir = async (
    candidate: string,
    kind: "recursive" | "shallow",
  ): Promise<void> => {
    const resolved = path.resolve(candidate);
    const key = normalizeWsPath(resolved);
    const seen = kind === "recursive" ? seenRecursive : seenShallow;
    if (seen.has(key)) return;
    try {
      const st = await fs.stat(resolved);
      if (st.isDirectory() && (await isSafeScanRoot(resolved))) {
        seen.add(key);
        if (kind === "recursive") {
          recursiveDirs.push(resolved);
        } else {
          shallowDirs.push(resolved);
        }
      }
    } catch {
      // ignore missing
    }
  };

  const pushRootAndMockupDirs = async (
    rootDir: string,
    teamPath?: string,
  ): Promise<void> => {
    if (!(await isSafeScanRoot(rootDir))) return;
    let realRootDir: string;
    try {
      realRootDir = await fs.realpath(path.resolve(rootDir));
    } catch {
      return;
    }
    const mockDirs = await readManifestMockupDirs(rootDir, teamPath);
    const effective =
      mockDirs.length > 0
        ? mockDirs
        : [path.resolve(rootDir, "docs", "mockups")];
    for (const d of effective) {
      if (!pathMatchesRoot(d, rootDir)) continue;
      try {
        const realD = await fs.realpath(d);
        if (!pathMatchesRoot(realD, realRootDir)) continue;
      } catch {
        // ignore missing
      }
      await pushExistingDir(d, "recursive");
      // Also watch existing immediate parent (e.g. docs/) or root so creating docs/mockups/slug triggers
      const parent = path.dirname(d);
      if (pathMatchesRoot(parent, rootDir)) {
        await pushExistingDir(parent, "shallow");
      }
    }
    await pushExistingDir(rootDir, "shallow");
  };

  // Prioritize active SSE client workspace roots first
  for (const ws of options?.priorityWorkspaceRoots ?? []) {
    await pushRootAndMockupDirs(ws);
  }
  for (const d of options?.extraMockupDirs ?? []) {
    await pushExistingDir(d, "recursive");
    try {
      const children = await fs.readdir(path.resolve(d), { withFileTypes: true });
      for (const ch of children) {
        if (
          ch.isDirectory() &&
          !ch.name.startsWith(".") &&
          !SKIP_DIRS.has(ch.name.toLowerCase())
        ) {
          await pushExistingDir(path.join(d, ch.name), "shallow");
        }
      }
    } catch {
      // ignore
    }
  }
  for (const proj of listProjects()) {
    await pushRootAndMockupDirs(proj.root, proj.teamPath);
  }
  for (const ws of options?.workspaceRoots ?? []) {
    await pushRootAndMockupDirs(ws);
  }
  return { recursiveDirs, shallowDirs };
}

export async function listConfiguredMockupWatchDirs(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
}): Promise<string[]> {
  const plan = await listConfiguredMockupWatchPlan(options);
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const d of [...plan.recursiveDirs, ...plan.shallowDirs]) {
    const key = normalizeWsPath(d);
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(d);
    }
  }
  return combined;
}
