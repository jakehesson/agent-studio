import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listProjects, resolveProject } from "../board/registry.js";
import type { ContextThresholds } from "../schema/team.js";
import {
  IMAGE_MEDIA_EXTS,
  IMAGE_MIME_BY_EXT,
  MediaRefSchema,
  type AgentStatus,
  type IdeSource,
  type MediaRef,
  type PendingHumanPrompt,
  type SessionRetrospectivePacket,
  type UsageInsightsResponse,
  type UsageInsightsWindow,
} from "../schema/telemetry.js";
import { AntigravityAdapter } from "./adapters/antigravity.js";
import { ClaudeCodeAdapter } from "./adapters/claude-code.js";
import {
  CopilotVSCodeAdapter,
  resolveCopilotHomeDir,
} from "./adapters/copilot-vscode.js";
import {
  getKnownProjects,
  normalizeComparePath,
  pathMatchesRoot,
} from "./adapters/project-match.js";
import {
  defaultEventBodyStore,
  type EventBodyEntry,
  type EventBodyStore,
} from "./body-store.js";
import {
  MAX_BREAKDOWN_SESSIONS,
  aggregateBreakdownsFromSnapshots,
} from "./breakdown.js";
import { discoverTeamDetailsCached, type TeamDetails } from "./definitions.js";
import {
  DEFAULT_INSIGHTS_LIMIT,
  INSIGHTS_CONCURRENCY,
  MAX_INSIGHTS_SESSIONS,
  buildConfiguredRoleTierMap,
  computeSessionRetrospectivePacket,
  computeUsageInsightsReport,
  listRetrospectiveRecords,
} from "./insights.js";
import {
  MAX_MEDIA_REFS_PER_EVENT,
  extractMediaRefsFromEnvelopeText,
  mergeMediaRefs,
  normalizeMediaPath,
} from "./media.js";
import {
  STALE_SESSION_SEC,
  buildSessionSnapshot,
  computeEvictedBeforeSlice,
} from "./normalizer.js";
import {
  ACTIVE_SESSION_ATTRIBUTION_WINDOW_MS,
  PromptBridge,
  promptMatchesProjectFilter,
  type PromptBridgeRecord,
} from "./prompt-bridge.js";
import {
  PushBus,
  validateTranscriptPath,
  type ContextAdvisory,
  type IngestResult,
} from "./push-bus.js";
import {
  cleanHumanSummary,
  inferContextWindow,
  lookupModelContextWindow,
  normalizePendingQuestions,
  type AdapterHealth,
  type DiscoveredSession,
  type EnrichedEvent,
  type PassiveIdeAdapter,
  type RichSessionSnapshot,
} from "./types.js";

export * from "./types.js";
export * from "./media.js";
export * from "./redact.js";
export * from "./body-store.js";
export * from "./definitions.js";
export * from "./push-bus.js";
export * from "./prompt-bridge.js";
export * from "./breakdown.js";
export * from "./insights.js";
export * from "./normalizer.js";
export { AntigravityAdapter } from "./adapters/antigravity.js";
export { ClaudeCodeAdapter } from "./adapters/claude-code.js";
export {
  CopilotVSCodeAdapter,
  reconstructVSCodeDeltaJsonl,
} from "./adapters/copilot-vscode.js";

export interface TelemetryAggregatorOptions {
  brainDir?: string;
  claudeDir?: string;
  vscodeDir?: string;
  copilotHomeDir?: string;
  extraWorkspaces?: string[];
  includeGlobalTelemetryFile?: boolean;
  adapters?: PassiveIdeAdapter[];
  bodyStore?: EventBodyStore;
}

export interface SessionQueryFilter {
  ide?: string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  limit?: number;
}

function normProjKey(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

interface ResolvedProjectFilter {
  aliases: Set<string>;
  roots: string[];
}

function buildProjectFilterCriteria(projectFilter: string): ResolvedProjectFilter {
  const aliases = new Set<string>();
  const roots: string[] = [];
  const seenRoots = new Set<string>();

  const addAlias = (val: string | undefined): void => {
    if (!val) return;
    const norm = normProjKey(val);
    if (norm) aliases.add(norm);
  };

  const addRoot = (rootPath: string | undefined): void => {
    if (!rootPath) return;
    const norm = normalizeComparePath(rootPath);
    if (norm && !seenRoots.has(norm)) {
      seenRoots.add(norm);
      roots.push(norm);
    }
    const base = path.basename(rootPath);
    addAlias(base);
  };

  addAlias(projectFilter);

  try {
    const resolved = resolveProject(projectFilter);
    addAlias(resolved.id);
    addAlias(resolved.title);
    addRoot(resolved.root);
  } catch {
    // Unknown project ID or non-path filter; fall through to known-projects scan.
  }

  const targetNorm = normProjKey(projectFilter);
  for (const kp of getKnownProjects()) {
    const kpAliases = [
      normProjKey(kp.id),
      normProjKey(kp.title),
      normProjKey(path.basename(kp.root)),
    ];
    if (kpAliases.includes(targetNorm)) {
      addAlias(kp.id);
      addAlias(kp.title);
      addRoot(kp.root);
    }
  }

  return { aliases, roots };
}

function sessionMatchesFilter(
  session: DiscoveredSession,
  filter: SessionQueryFilter,
  projectCriteria?: ResolvedProjectFilter,
): boolean {
  const ideFilter = filter.ide?.trim().toLowerCase();
  if (ideFilter && ideFilter !== "all" && session.ide.toLowerCase() !== ideFilter) {
    return false;
  }

  if (filter.multiOnly && !session.isMultiAgent) {
    return false;
  }

  const sessionWorkspaces = [
    ...(session.workspacePath ? [session.workspacePath] : []),
    ...session.workspaces,
  ].filter(Boolean);

  if (filter.workspace) {
    // Strict forward containment only (never match a parent dir onto a sibling/child target!)
    const matchesWs = sessionWorkspaces.some((w) =>
      pathMatchesRoot(w, filter.workspace!),
    );
    if (!matchesWs) return false;
  }

  const projFilter = filter.project?.trim().toLowerCase();
  if (projFilter && projFilter !== "all") {
    const criteria =
      projectCriteria ?? buildProjectFilterCriteria(filter.project!);
    const sidProjNorm = normProjKey(session.projectId ?? "");
    const aliasMatch = sidProjNorm.length > 0 && criteria.aliases.has(sidProjNorm);
    const rootMatch =
      criteria.roots.length > 0 &&
      sessionWorkspaces.some((w) =>
        criteria.roots.some((root) => pathMatchesRoot(w, root)),
      );
    if (!aliasMatch && !rootMatch) {
      return false;
    }
  }

  return true;
}

function resolveProjectRootHint(projectHint?: string): string | undefined {
  const hint = projectHint?.trim();
  if (!hint || hint.toLowerCase() === "all") return undefined;
  try {
    return resolveProject(hint).root;
  } catch {
    return undefined;
  }
}

function extractTeamRosterForSession(
  team: TeamDetails | null,
  explicitRoots: string[],
): RichSessionSnapshot["teamRoster"] {
  if (!team || !team.hasManifest || team.roster.length === 0) {
    return undefined;
  }
  if (explicitRoots.length > 0) {
    const manifestRoot = team.project.root;
    const matchesSessionRoot = explicitRoots.some((r) =>
      pathMatchesRoot(r, manifestRoot),
    );
    if (!matchesSessionRoot) {
      return undefined;
    }
  }
  return team.roster.map((r) => ({
    id: r.id,
    ...(r.name ? { name: r.name } : {}),
    ...(r.boardRole || r.roleType
      ? { role: r.boardRole || r.roleType }
      : {}),
  }));
}

export const MAX_LATEST_SNAPSHOTS = 100;
export const MAX_SESSION_MEDIA_BYTES = 10 * 1024 * 1024;
export const MAX_MCP_APP_MEDIA_BYTES = 2 * 1024 * 1024;
export const SESSION_MEDIA_ID_RE = /^m_[a-f0-9]{16}$/;
export const SESSION_MEDIA_MIME_TYPES: Readonly<Record<string, string>> =
  IMAGE_MIME_BY_EXT;

const IMAGE_MEDIA_EXT_SET = new Set<string>(IMAGE_MEDIA_EXTS);
const SAFE_ANTIGRAVITY_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SENSITIVE_MEDIA_SUBTREE_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".git",
  ".env",
]);

export type SessionMediaErrorCode =
  | "MEDIA_BAD_REQUEST"
  | "MEDIA_FORBIDDEN"
  | "MEDIA_MISSING"
  | "MEDIA_TOO_LARGE"
  | "MEDIA_INVALID_TYPE";

export interface GetSessionMediaOptions {
  sessionId: string;
  mediaId: string;
  ide?: string;
  project?: string;
  workspace?: string;
  ifNoneMatch?: string;
  maxBytes?: number;
  extraMediaRoots?: ReadonlyArray<string>;
  allowTempWorkspaces?: boolean;
  isAuthorizedWorkspace?: (workspacePath: string) => boolean;
  isProtectedWorkspace?: (workspacePath: string) => boolean;
}

export type SessionMediaResult =
  | {
      ok: true;
      sessionId: string;
      mediaId: string;
      mimeType: string;
      ext: string;
      filename: string;
      byteLength: number;
      etag: string;
      notModified?: boolean;
      bytes?: Buffer;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 413 | 415;
      code: SessionMediaErrorCode;
      error: string;
      byteLength?: number;
    };

interface ObservedMediaEntry {
  ref: MediaRef;
  workspacePath?: string;
}

interface SessionMediaCacheEntry {
  versionKey: string;
  refsById: Map<string, ObservedMediaEntry>;
}

interface AllowedMediaRoot {
  path: string;
  realPath: string;
  isUnc: boolean;
}

const MEDIA_REF_STATUS_RANK: Record<string, number> = {
  pending: 1,
  error: 2,
  ready: 3,
};

function isEnoentErr(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";
}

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
      if (parent === cur) return abs;
      trailing.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function getTempRootNorms(): Set<string> {
  const tempRoots = new Set<string>();
  for (const t of [
    os.tmpdir(),
    process.env.TMPDIR,
    process.env.TEMP,
    process.env.TMP,
  ].filter(Boolean) as string[]) {
    const n1 = normalizeComparePath(path.resolve(t));
    const n2 = normalizeComparePath(resolveRealWithAncestorSync(t));
    if (n1) tempRoots.add(n1);
    if (n2) tempRoots.add(n2);
  }
  return tempRoots;
}

function isInsideOrEqualTempRoot(targetPath: string): boolean {
  const tempRoots = getTempRootNorms();
  const cand1 = normalizeComparePath(path.resolve(targetPath));
  const cand2 = normalizeComparePath(resolveRealWithAncestorSync(targetPath));
  for (const cand of [cand1, cand2]) {
    if (!cand) continue;
    for (const tr of tempRoots) {
      if (cand === tr || cand.startsWith(tr + "/")) {
        return true;
      }
    }
  }
  return false;
}

function isExactTempRoot(targetPath: string): boolean {
  const tempRoots = getTempRootNorms();
  const cand1 = normalizeComparePath(path.resolve(targetPath));
  const cand2 = normalizeComparePath(resolveRealWithAncestorSync(targetPath));
  return tempRoots.has(cand1) || tempRoots.has(cand2);
}

function isUncMediaPath(raw: string): boolean {
  return /^(\\\\|\/\/)/.test(raw.trim());
}

function isProtectedMediaRootFallback(
  root: string,
  allowTempSubdirs = true,
): boolean {
  if (!root || typeof root !== "string" || root.includes("\u0000")) {
    return true;
  }
  const trimmed = root.trim();
  if (!trimmed) return true;
  const rawPosix = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (rawPosix === "" || rawPosix === "/") return true;
  if (
    /^[a-z]:\/(windows|program files( \(x86\))?|programdata)(?:\/|$)/i.test(
      rawPosix,
    )
  ) {
    return true;
  }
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
  if (trimmed.startsWith("/")) {
    for (const sysTree of posixSystemTrees) {
      if (rawPosix === sysTree || rawPosix.startsWith(sysTree + "/")) {
        return true;
      }
    }
  }

  const homePaths = new Set<string>();
  for (const h of [
    os.homedir(),
    process.env.HOME?.trim(),
    process.env.USERPROFILE?.trim(),
  ].filter((v): v is string => Boolean(v))) {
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
  const sensitiveSubdirs = new Set([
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
  ]);
  const protectedHomeSubtrees: Array<{ sub: string; path: string }> = [];
  for (const hNorm of homePaths) {
    for (const sub of sensitiveSubdirs) {
      protectedHomeSubtrees.push({ sub, path: `${hNorm}/${sub}` });
    }
  }
  const tempRoots = getTempRootNorms();
  const winDrive = (process.env.SystemDrive || "C:").replace(/\\+$/, "");
  const winSystemRoots: string[] = [];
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
        if (entry.sub === ".gemini") {
          const wtPrefix = `${entry.path}/antigravity/worktrees/`;
          if (cand.startsWith(wtPrefix)) {
            const segs = cand.slice(wtPrefix.length).split("/").filter(Boolean);
            if (
              segs.length >= 2 &&
              segs.every(
                (s) =>
                  s !== "." &&
                  s !== ".." &&
                  !sensitiveSubdirs.has(s.toLowerCase()),
              )
            ) {
              continue;
            }
          }
        }
        return true;
      }
    }
    if (tempRoots.has(cand)) return true;
    let isTempChild = false;
    for (const tr of tempRoots) {
      if (tr && cand.startsWith(tr + "/")) {
        isTempChild = true;
        break;
      }
    }
    if (isTempChild) {
      if (!allowTempSubdirs) return true;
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

function hasSensitiveMediaSegment(
  targetPath: string,
  rootBase?: string,
): boolean {
  const checkSegments = (p: string): boolean => {
    const segs = p.replace(/\\/g, "/").split("/").filter(Boolean);
    for (const seg of segs) {
      if (SENSITIVE_MEDIA_SUBTREE_SEGMENTS.has(seg.toLowerCase())) {
        return true;
      }
    }
    return false;
  };
  if (rootBase) {
    const rel = path.relative(rootBase, targetPath);
    if (checkSegments(rel)) return true;
  }
  return checkSegments(targetPath);
}

function sanitizeDispositionFilename(filePath: string): string {
  const base = path.basename(filePath);
  const cleaned = base
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\/:;*?<>|]/g, "_")
    .trim();
  return cleaned || "image";
}

function ifNoneMatchMatches(
  ifNoneMatchHeader: string | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader) return false;
  const normTarget = etag.replace(/^W\//i, "").trim();
  for (const part of ifNoneMatchHeader.split(",")) {
    const token = part.trim();
    if (!token || token === "*") continue;
    if (token === etag || token.replace(/^W\//i, "").trim() === normTarget) {
      return true;
    }
  }
  return false;
}

function isSafeSvgBuffer(buf: Buffer): boolean {
  if (buf.length < 4 || buf.includes(0)) return false;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return false;
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const head = text.slice(0, 65_536);
  if (/<!doctype\s+html/i.test(head) || /<html[\s>/]/i.test(head)) {
    return false;
  }
  let idx = 0;
  const len = head.length;
  while (idx < len) {
    while (idx < len && /\s/.test(head[idx]!)) idx += 1;
    if (idx >= len) return false;
    if (head.startsWith("<?", idx)) {
      const end = head.indexOf("?>", idx + 2);
      if (end < 0) return false;
      idx = end + 2;
      continue;
    }
    if (head.startsWith("<!--", idx)) {
      const end = head.indexOf("-->", idx + 4);
      if (end < 0) return false;
      idx = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(head.slice(idx, idx + 12))) {
      if (!/^<!doctype\s+svg(?:\s|>|\[)/i.test(head.slice(idx, idx + 32))) {
        return false;
      }
      const bracketOpen = head.indexOf("[", idx);
      const tagEnd = head.indexOf(">", idx);
      if (tagEnd < 0) return false;
      if (bracketOpen >= 0 && bracketOpen < tagEnd) {
        const subsetEnd = head.indexOf("]>", bracketOpen);
        if (subsetEnd < 0) return false;
        idx = subsetEnd + 2;
      } else {
        idx = tagEnd + 1;
      }
      continue;
    }
    break;
  }
  return /^<svg(?:\s|>|\/)/i.test(head.slice(idx, idx + 16));
}

function matchesExpectedImageMagic(ext: string, buf: Buffer): boolean {
  switch (ext) {
    case ".png":
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case ".jpg":
    case ".jpeg":
      return (
        buf.length >= 3 &&
        buf[0] === 0xff &&
        buf[1] === 0xd8 &&
        buf[2] === 0xff
      );
    case ".gif": {
      if (buf.length < 6) return false;
      const hdr = buf.subarray(0, 6).toString("ascii");
      return hdr === "GIF87a" || hdr === "GIF89a";
    }
    case ".webp":
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case ".ico":
      return (
        buf.length >= 4 &&
        buf[0] === 0x00 &&
        buf[1] === 0x00 &&
        buf[2] === 0x01 &&
        buf[3] === 0x00
      );
    case ".avif": {
      if (buf.length < 12) return false;
      if (buf.subarray(4, 8).toString("ascii") !== "ftyp") return false;
      const brand = buf.subarray(8, 12).toString("ascii");
      return brand === "avif" || brand === "avis" || brand === "mif1";
    }
    case ".svg":
      return isSafeSvgBuffer(buf);
    default:
      return false;
  }
}

async function verifyMediaFileContainment(
  rootPath: string,
  rootReal: string,
  matchedRootBase: string,
  targetPath: string,
  maxBytes: number,
): Promise<
  | { status: "ok"; stat: fsSync.Stats; realPath: string }
  | { status: "missing" | "forbidden" }
  | { status: "too_large"; byteLength: number }
> {
  let rootLst: fsSync.Stats;
  try {
    rootLst = await fs.lstat(rootPath);
  } catch (err) {
    return isEnoentErr(err) ? { status: "missing" } : { status: "forbidden" };
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return { status: "forbidden" };
  }

  const rel = path.relative(matchedRootBase, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { status: "forbidden" };
  }

  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    return { status: "forbidden" };
  }

  let cur = matchedRootBase;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === "." || seg === "..") {
      return { status: "forbidden" };
    }
    cur = path.join(cur, seg);
    let st: fsSync.Stats;
    try {
      st = await fs.lstat(cur);
    } catch (err) {
      return isEnoentErr(err) ? { status: "missing" } : { status: "forbidden" };
    }
    if (st.isSymbolicLink()) {
      return { status: "forbidden" };
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) {
        return { status: "forbidden" };
      }
    } else {
      if (!st.isFile()) {
        return { status: "forbidden" };
      }
      if (st.size > maxBytes) {
        return { status: "too_large", byteLength: st.size };
      }
      let realPath: string;
      try {
        realPath = await fs.realpath(cur);
      } catch (err) {
        return isEnoentErr(err)
          ? { status: "missing" }
          : { status: "forbidden" };
      }
      if (!pathMatchesRoot(realPath, rootReal)) {
        return { status: "forbidden" };
      }
      if (hasSensitiveMediaSegment(realPath, rootReal)) {
        return { status: "forbidden" };
      }
      return { status: "ok", stat: st, realPath };
    }
  }
  return { status: "forbidden" };
}

export class TelemetryAggregator {
  readonly adapters: PassiveIdeAdapter[];
  readonly pushBus: PushBus;
  readonly bodyStore: EventBodyStore;
  readonly promptBridge: PromptBridge;
  private lastMcpAppClientAtMs = 0;
  private readonly latestSnapshots = new Map<
    string,
    {
      snapshot: RichSessionSnapshot;
      contextThresholds?: ContextThresholds;
      cachedAtMs: number;
    }
  >();
  private readonly sessionMediaCache = new Map<string, SessionMediaCacheEntry>();

  private cacheSessionSnapshot(
    sessionId: string,
    snapshot: RichSessionSnapshot,
    contextThresholds?: ContextThresholds,
  ): void {
    if (!sessionId) return;
    if (this.latestSnapshots.has(sessionId)) {
      this.latestSnapshots.delete(sessionId);
    }
    this.latestSnapshots.set(sessionId, {
      snapshot,
      contextThresholds,
      cachedAtMs: Date.now(),
    });
    while (this.latestSnapshots.size > MAX_LATEST_SNAPSHOTS) {
      const oldest = this.latestSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.latestSnapshots.delete(oldest);
    }
    for (const ag of snapshot.agents) {
      if (
        typeof ag.usage?.contextTokens === "number" &&
        Number.isFinite(ag.usage.contextTokens) &&
        ag.usage.contextTokens > 0
      ) {
        this.pushBus.syncSnapshotAgentContext(
          sessionId,
          ag.id,
          ag.usage.contextTokens,
          {
            contextWindow: ag.usage.contextWindow,
            model: ag.usage.model ?? ag.model,
            ide: snapshot.ide,
          },
        );
      }
    }
  }

  constructor(options?: TelemetryAggregatorOptions) {
    this.bodyStore = options?.bodyStore ?? defaultEventBodyStore;
    this.adapters = options?.adapters ?? [
      new AntigravityAdapter({ brainDir: options?.brainDir }),
      new ClaudeCodeAdapter({ projectsDir: options?.claudeDir }),
      new CopilotVSCodeAdapter({
        storageDir: options?.vscodeDir,
        copilotHomeDir: options?.copilotHomeDir,
      }),
    ];
    this.pushBus = new PushBus({
      extraWorkspaces: options?.extraWorkspaces,
      includeGlobalTelemetryFile: options?.includeGlobalTelemetryFile,
      bodyStore: this.bodyStore,
    });
    this.promptBridge = new PromptBridge({
      pushBus: this.pushBus,
      bodyStore: this.bodyStore,
      findActiveSession: (criteria) => this.findActiveSessionForPrompt(criteria),
    });
  }

  touchMcpAppClient(): void {
    this.lastMcpAppClientAtMs = Date.now();
  }

  hasRecentMcpAppClient(windowMs = 15_000): boolean {
    return (
      this.lastMcpAppClientAtMs > 0 &&
      Date.now() - this.lastMcpAppClientAtMs <= windowMs
    );
  }

  dispose(): void {
    this.promptBridge.dispose();
  }

  private async findActiveSessionForPrompt(criteria: {
    ide?: IdeSource;
    workspacePath?: string;
    projectId?: string;
    sessionId?: string;
  }): Promise<DiscoveredSession | null> {
    await this.pushBus.pollFiles().catch(() => undefined);
    const perAdapter = await Promise.all(
      this.adapters.map((a) =>
        a
          .discoverSessions({ limit: 50 })
          .catch(() => [] as DiscoveredSession[]),
      ),
    );
    const byId = new Map<string, DiscoveredSession>();
    for (const list of perAdapter) {
      for (const s of list) {
        byId.set(s.sessionId, s);
      }
    }
    for (const ps of this.pushBus.discoverPushSessions()) {
      const existing = byId.get(ps.sessionId);
      if (existing) {
        existing.mtimeMs = Math.max(existing.mtimeMs, ps.mtimeMs);
        if (!existing.workspacePath && ps.workspacePath) {
          existing.workspacePath = ps.workspacePath;
        }
        if (!existing.projectId && ps.projectId) {
          existing.projectId = ps.projectId;
        }
      } else {
        byId.set(ps.sessionId, ps);
      }
    }

    if (criteria.sessionId) {
      return byId.get(criteria.sessionId) ?? null;
    }

    const nowMs = Date.now();
    const candidates = [...byId.values()].filter((s) => {
      if (
        s.sessionId.startsWith("mcp-") ||
        s.sessionId.startsWith("prompt-")
      ) {
        return false;
      }
      if (nowMs - s.mtimeMs > ACTIVE_SESSION_ATTRIBUTION_WINDOW_MS) {
        return false;
      }
      if (
        criteria.ide &&
        criteria.ide !== "mcp" &&
        criteria.ide !== "unknown" &&
        s.ide !== criteria.ide
      ) {
        return false;
      }
      const wss = [
        ...(s.workspacePath ? [s.workspacePath] : []),
        ...s.workspaces,
      ].filter(Boolean);
      if (criteria.workspacePath) {
        const matchesWs = wss.some(
          (w) =>
            pathMatchesRoot(w, criteria.workspacePath!) ||
            pathMatchesRoot(criteria.workspacePath!, w),
        );
        if (!matchesWs) return false;
      }
      if (criteria.projectId) {
        const matchesProj =
          s.projectId?.toLowerCase() === criteria.projectId.toLowerCase();
        if (!matchesProj && !criteria.workspacePath) return false;
      }
      return true;
    });

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0] ?? null;
  }

  ingest(rawItems: unknown[]): IngestResult {
    const mediaById = new Map<string, MediaRef[]>();
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      if (!Array.isArray(obj.mediaRefs) || obj.mediaRefs.length === 0) continue;
      if (typeof obj.id !== "string" || !obj.id.trim()) continue;
      const parsedRefs: MediaRef[] = [];
      for (const item of obj.mediaRefs) {
        const parsed = MediaRefSchema.safeParse(item);
        if (parsed.success) {
          parsedRefs.push(parsed.data);
          if (parsedRefs.length >= MAX_MEDIA_REFS_PER_EVENT) break;
        }
      }
      if (parsedRefs.length === 0) continue;
      const sid =
        typeof obj.sessionId === "string" && obj.sessionId.trim()
          ? obj.sessionId
          : "default";
      mediaById.set(`${sid}\u0000${obj.id.trim()}`, parsedRefs);
    }

    const result = this.pushBus.ingest(rawItems);
    const touched = new Set<string>();
    for (const ev of result.events) {
      const refs = mediaById.get(`${ev.sessionId}\u0000${ev.id}`);
      if (refs && refs.length > 0) {
        ev.mediaRefs = mergeMediaRefs(ev.mediaRefs, refs);
        touched.add(ev.sessionId);
      } else if (ev.mediaRefs && ev.mediaRefs.length > 0) {
        touched.add(ev.sessionId);
      }
    }
    for (const sid of touched) {
      this.sessionMediaCache.delete(sid);
    }
    return result;
  }

  getCachedAgentUsage(
    sessionId: string,
    agentId = "root",
  ): {
    contextTokens?: number;
    contextWindow?: number;
    model?: string;
    modelContextWindows?: Record<string, number>;
    contextThresholds?: ContextThresholds;
    cachedAtMs?: number;
  } | null {
    const cached = this.latestSnapshots.get(sessionId);
    if (!cached) return null;
    const targetId = agentId?.trim() || "root";
    const ag =
      cached.snapshot.agents.find((a) => a.id === targetId) ??
      (targetId === "root"
        ? cached.snapshot.agents.find((a) => a.isRoot || a.id === "root")
        : undefined);
    return {
      contextTokens: ag?.usage?.contextTokens,
      contextWindow: ag?.usage?.contextWindow,
      model: ag?.usage?.model ?? ag?.model,
      modelContextWindows: cached.snapshot.modelContextWindows,
      contextThresholds: cached.contextThresholds,
      cachedAtMs: cached.cachedAtMs,
    };
  }

  evaluateIngestAdvisory(events: EnrichedEvent[]): ContextAdvisory | null {
    let latestAdvisory: ContextAdvisory | null = null;
    for (const ev of events) {
      const cached = this.getCachedAgentUsage(ev.sessionId, ev.agentId);
      const live = this.pushBus.getAgentContextState(ev.sessionId, ev.agentId);
      const evDelta = ev.usageDelta;
      const explicitEvCtx =
        typeof evDelta?.contextTokens === "number" &&
        Number.isFinite(evDelta.contextTokens)
          ? Math.round(evDelta.contextTokens)
          : undefined;
      const evContextTokens =
        explicitEvCtx !== undefined
          ? explicitEvCtx > 0
            ? explicitEvCtx
            : undefined
          : typeof evDelta?.inputTokens === "number" &&
              (evDelta.inputTokens > 0 || (evDelta.cachedTokens ?? 0) > 0)
            ? Math.round(
                evDelta.inputTokens +
                  (evDelta.cachedTokens ?? 0) +
                  (evDelta.outputTokens ?? 0),
              )
            : undefined;
      const liveCtx =
        live && live.contextTokens > 0 ? live.contextTokens : undefined;
      const cachedCtx =
        cached?.contextTokens !== undefined && cached.contextTokens > 0
          ? cached.contextTokens
          : undefined;
      const contextTokens =
        evContextTokens ??
        (liveCtx !== undefined && cachedCtx !== undefined
          ? (live?.contextUpdatedAtMs ?? 0) >= (cached?.cachedAtMs ?? 0)
            ? liveCtx
            : cachedCtx
          : (liveCtx ?? cachedCtx ?? 0));
      const model =
        live?.model ??
        cached?.model ??
        (typeof ev.payload?.model === "string" && ev.payload.model.trim()
          ? ev.payload.model.trim()
          : undefined);
      const contextWindow =
        live?.contextWindow ??
        cached?.contextWindow ??
        (model
          ? lookupModelContextWindow(model, cached?.modelContextWindows)
          : undefined) ??
        inferContextWindow(model ?? "unknown", ev.ide);
      const rawHookEvent =
        typeof ev.payload?.hookEvent === "string" ? ev.payload.hookEvent : "";
      const isRawPreCompact =
        ev.payload?.isPreCompact === true ||
        rawHookEvent.toLowerCase() === "precompact";
      const isNewCopilotAdvisoryCarrier =
        ev.ide === "copilot-vscode" &&
        (rawHookEvent === "sessionStart" ||
          rawHookEvent === "postToolUse" ||
          rawHookEvent === "postToolUseFailure" ||
          rawHookEvent === "subagentStart" ||
          rawHookEvent === "notification");
      const hasDeferredPreCompact =
        !isRawPreCompact &&
        isNewCopilotAdvisoryCarrier &&
        this.pushBus.consumeDeferredPreCompactAdvisory(ev.sessionId, ev.agentId);
      const isPreCompact = isRawPreCompact || hasDeferredPreCompact;

      const adv = this.pushBus.evaluateContextAdvisory({
        sessionId: ev.sessionId,
        agentId: ev.agentId,
        ide: ev.ide,
        model,
        contextTokens,
        contextWindow,
        isPreCompact,
        thresholds: cached?.contextThresholds,
        modelContextWindows: cached?.modelContextWindows,
      });
      if (
        isRawPreCompact &&
        ev.ide === "copilot-vscode" &&
        rawHookEvent === "preCompact"
      ) {
        this.pushBus.markDeferredPreCompactAdvisory(ev.sessionId, ev.agentId);
      }
      if (adv) {
        latestAdvisory = adv;
      }
    }
    return latestAdvisory;
  }

  async pollPushFiles(): Promise<IngestResult> {
    return this.pushBus.pollFiles();
  }

  async getAdaptersHealth(): Promise<AdapterHealth[]> {
    return Promise.all(this.adapters.map((a) => a.getHealth()));
  }

  async discoverSessions(
    filter: SessionQueryFilter = {},
  ): Promise<DiscoveredSession[]> {
    await this.pushBus.pollFiles();

    const workspaceRoots = filter.workspace ? [filter.workspace] : undefined;
    const perAdapter = await Promise.all(
      this.adapters.map((a) =>
        a
          .discoverSessions({
            limit: filter.limit ?? 100,
            ...(workspaceRoots ? { workspaceRoots } : {}),
          })
          .catch(() => [] as DiscoveredSession[]),
      ),
    );

    const byId = new Map<string, DiscoveredSession>();
    for (const list of perAdapter) {
      for (const s of list) {
        byId.set(s.sessionId, s);
      }
    }

    // Merge active push-bus sessions (upgrading mtime / creating push-only sessions)
    for (const ps of this.pushBus.discoverPushSessions()) {
      const pushSummary = summarizePushWaiting(
        this.pushBus.getSessionEvents(ps.sessionId),
      );
      const existing = byId.get(ps.sessionId);
      if (existing) {
        const pushIsNewer = ps.mtimeMs >= existing.mtimeMs;
        existing.mtimeMs = Math.max(existing.mtimeMs, ps.mtimeMs);
        existing.isMultiAgent = existing.isMultiAgent || ps.isMultiAgent;
        if (!existing.projectId && ps.projectId) {
          existing.projectId = ps.projectId;
        }
        if (!existing.workspacePath && ps.workspacePath) {
          existing.workspacePath = ps.workspacePath;
        }
        if (pushIsNewer || !existing.waitingOn) {
          if (pushSummary.waitingOn) {
            existing.waitingOn = pushSummary.waitingOn;
            existing.pendingQuestionCount = pushSummary.pendingQuestionCount;
            existing.waitingSummary = pushSummary.waitingSummary;
            existing.status = "WAITING";
            existing.isWaiting = true;
          } else if (pushSummary.explicitlyCleared && pushIsNewer) {
            existing.waitingOn = null;
            existing.pendingQuestionCount = 0;
            delete existing.waitingSummary;
            existing.isWaiting = false;
            if (existing.status === "WAITING") {
              existing.status = pushSummary.suggestedStatus ?? "WORKING";
            }
          }
        }
      } else {
        ps.waitingOn = pushSummary.waitingOn;
        ps.pendingQuestionCount = pushSummary.pendingQuestionCount;
        if (pushSummary.waitingSummary) {
          ps.waitingSummary = pushSummary.waitingSummary;
        }
        if (pushSummary.waitingOn) {
          ps.status = "WAITING";
          ps.isWaiting = true;
        } else if (pushSummary.suggestedStatus) {
          ps.status = pushSummary.suggestedStatus;
        }
        byId.set(ps.sessionId, ps);
      }
    }

    // Decay stale passive/push sessions whose last activity exceeds STALE_SESSION_SEC
    // (e.g. abandoned or canceled ask_question / USER_INPUT transcripts with no closing row).
    // Active PromptBridge (ask_human) records are overlaid right after and remain WAITING.
    const nowMs = Date.now();
    const staleThresholdMs = STALE_SESSION_SEC * 1000;
    for (const s of byId.values()) {
      if (s.mtimeMs > 0 && nowMs - s.mtimeMs > staleThresholdMs) {
        if (
          s.status === "WAITING" ||
          s.isWaiting ||
          s.waitingOn ||
          (s.pendingQuestionCount ?? 0) > 0
        ) {
          s.status = "DONE";
          s.isCompleted = true;
          s.isWaiting = false;
          s.waitingOn = null;
          s.pendingQuestionCount = 0;
          delete s.waitingSummary;
        } else if (s.status === "WORKING" || s.status === "THINKING") {
          s.status = "DONE";
          s.isCompleted = true;
        }
      }
    }

    const activePromptRecords = this.promptBridge.listPendingRecords();
    const activeAutoPromptBySession = new Map<string, PromptBridgeRecord>();
    for (const rec of activePromptRecords) {
      if (rec.autoAttributed) {
        activeAutoPromptBySession.set(rec.sessionId, rec);
      }
      const targetSession = byId.get(rec.sessionId);
      if (targetSession) {
        targetSession.waitingOn = "user";
        targetSession.status = "WAITING";
        targetSession.isWaiting = true;
        targetSession.pendingQuestionCount = Math.max(
          targetSession.pendingQuestionCount ?? 0,
          rec.questions.length || 1,
        );
        targetSession.waitingSummary = targetSession.waitingSummary ?? rec.title;
      }
    }

    const projCriteria =
      filter.project && filter.project.trim().toLowerCase() !== "all"
        ? buildProjectFilterCriteria(filter.project)
        : undefined;
    const filtered = [...byId.values()].filter((s) => {
      if (sessionMatchesFilter(s, filter, projCriteria)) {
        return true;
      }
      const autoRec = activeAutoPromptBySession.get(s.sessionId);
      if (autoRec && autoRec.ide === "mcp") {
        // Auto-attributed MCP prompt sessions surface across active IDE embeds
        // ONLY when workspace/project filters match (preserving embed=1 isolation).
        return sessionMatchesFilter(
          s,
          { ...filter, ide: undefined },
          projCriteria,
        );
      }
      return false;
    });
    const isSyntheticMcp = (s: DiscoveredSession): boolean =>
      s.ide === "mcp" && s.sessionId.startsWith("mcp-");
    filtered.sort((a, b) => {
      const synthDiff = Number(isSyntheticMcp(a)) - Number(isSyntheticMcp(b));
      if (synthDiff !== 0) return synthDiff;
      return b.mtimeMs - a.mtimeMs;
    });
    return filtered.slice(0, filter.limit ?? 100);
  }

  private getAllowedTranscriptRoots(trustedWorkspacePath?: string): string[] {
    const roots = new Set<string>();
    const copilotAdapter = this.adapters.find(
      (a): a is CopilotVSCodeAdapter => a instanceof CopilotVSCodeAdapter,
    );
    if (copilotAdapter) {
      for (const dir of copilotAdapter.getStorageDirs()) {
        roots.add(dir);
      }
      roots.add(copilotAdapter.getCopilotHomeDir());
    }
    const antigravityAdapter = this.adapters.find(
      (a): a is AntigravityAdapter => a instanceof AntigravityAdapter,
    );
    if (antigravityAdapter) {
      roots.add(antigravityAdapter.getBrainDir());
    }
    const claudeAdapter = this.adapters.find(
      (a): a is ClaudeCodeAdapter => a instanceof ClaudeCodeAdapter,
    );
    if (claudeAdapter) {
      roots.add(claudeAdapter.getProjectsDir());
    }

    const home = os.homedir();
    roots.add(resolveCopilotHomeDir(home));
    roots.add(path.join(home, ".copilot"));
    roots.add(path.join(home, ".claude"));
    roots.add(path.join(home, ".gemini"));

    try {
      for (const proj of listProjects()) {
        if (proj.root) roots.add(proj.root);
      }
    } catch {
      // Registry unreadable; continue with configured roots.
    }
    for (const ws of this.pushBus.getExtraWorkspaces()) {
      if (ws) roots.add(ws);
    }
    if (trustedWorkspacePath && trustedWorkspacePath.trim()) {
      roots.add(trustedWorkspacePath.trim());
    }
    return [...roots];
  }

  private async loadPushTranscriptEvents(
    sessionId: string,
    opts: {
      excludeFilePath?: string;
      workspacePath?: string;
      trustedWorkspacePath?: string;
      projectId?: string;
      ide?: IdeSource;
    },
  ): Promise<EnrichedEvent[]> {
    const copilotAdapter = this.adapters.find(
      (a): a is CopilotVSCodeAdapter => a instanceof CopilotVSCodeAdapter,
    );
    if (!copilotAdapter) return [];
    const ide = opts.ide;
    if (ide && ide !== "copilot-vscode" && ide !== "unknown") {
      return [];
    }

    const allowedRoots = this.getAllowedTranscriptRoots(
      opts.trustedWorkspacePath,
    );
    const excludeNorm = opts.excludeFilePath
      ? path.resolve(opts.excludeFilePath).toLowerCase()
      : "";
    const parsedPaths = new Set<string>();
    const out: EnrichedEvent[] = [];

    const parseOne = async (
      tp: string,
      agentIdOverride?: string,
      agentLabelOverride?: string,
    ): Promise<void> => {
      const validPath = await validateTranscriptPath(tp, allowedRoots);
      if (!validPath) return;
      const low = validPath.toLowerCase();
      if (
        low === excludeNorm ||
        parsedPaths.has(low) ||
        path.basename(low) === "telemetry.jsonl"
      ) {
        return;
      }
      parsedPaths.add(low);
      const evs = await copilotAdapter
        .parseTranscriptFile(validPath, sessionId, {
          agentIdOverride,
          ...(agentLabelOverride ? { agentLabelOverride } : {}),
          workspacePath: opts.workspacePath,
          projectId: opts.projectId,
          allowedRoots,
          onFullBody: (eventId, body) => {
            this.bodyStore.set(sessionId, eventId, body);
          },
        })
        .catch(() => [] as EnrichedEvent[]);
      out.push(...evs);
    };

    const agentPaths = this.pushBus.getAgentTranscriptPaths(sessionId);
    const rootPath = agentPaths.get("root");
    if (rootPath) {
      await parseOne(rootPath, undefined);
    }
    for (const [aid, tp] of agentPaths.entries()) {
      if (aid === "root") continue;
      await parseOne(tp, aid, this.pushBus.getAgentLabel(sessionId, aid));
    }
    for (const tp of this.pushBus.getTranscriptPaths(sessionId)) {
      await parseOne(tp, undefined);
    }

    return out;
  }

  private overlayBridgePromptsOnSnapshot(
    snapshot: RichSessionSnapshot,
    filter: SessionQueryFilter,
  ): void {
    const records = this.promptBridge.listPendingRecords();
    if (records.length === 0) return;

    const ideFilter = filter.ide?.trim().toLowerCase();
    const wsFilter = filter.workspace?.trim();
    const projFilter = filter.project?.trim();

    const matchedPrompts: PendingHumanPrompt[] = [];
    for (const rec of records) {
      // Workspace isolation is enforced even for same-session prompts.
      if (wsFilter && rec.workspacePath) {
        if (!pathMatchesRoot(rec.workspacePath, wsFilter)) continue;
      }
      const sameSession =
        Boolean(snapshot.sessionId) && rec.sessionId === snapshot.sessionId;
      if (!sameSession) {
        if (!rec.autoAttributed) continue;
        // Workspace / project isolation
        if (wsFilter) {
          if (
            !rec.workspacePath ||
            !pathMatchesRoot(rec.workspacePath, wsFilter)
          ) {
            continue;
          }
        } else if (snapshot.workspacePath) {
          if (rec.workspacePath) {
            const wsMatches =
              pathMatchesRoot(rec.workspacePath, snapshot.workspacePath) ||
              pathMatchesRoot(snapshot.workspacePath, rec.workspacePath);
            if (!wsMatches) continue;
          } else if (
            !snapshot.projectId ||
            rec.projectId?.toLowerCase() !== snapshot.projectId.toLowerCase()
          ) {
            continue;
          }
        }
        if (projFilter && projFilter.toLowerCase() !== "all") {
          if (!promptMatchesProjectFilter(rec, projFilter)) {
            continue;
          }
        }
        // IDE isolation (embed=1): allow same IDE or auto-attributed MCP prompt
        if (ideFilter && ideFilter !== "all") {
          if (rec.ide.toLowerCase() !== ideFilter && rec.ide !== "mcp") {
            continue;
          }
        } else if (
          rec.ide !== "mcp" &&
          snapshot.ide !== "unknown" &&
          rec.ide !== snapshot.ide
        ) {
          continue;
        }
      }

      const prompt = this.promptBridge.getPrompt(rec.id);
      if (prompt) {
        matchedPrompts.push(prompt);
      }
    }

    if (matchedPrompts.length === 0) return;

    const byId = new Map<string, PendingHumanPrompt>();
    for (const existing of snapshot.pendingPrompts ?? []) {
      byId.set(existing.id, existing);
    }
    // Direct-reply bridge prompts supersede matching passive (transcript-
    // derived) prompts for the same agent / tool call.
    const supersedes = (
      passive: PendingHumanPrompt | undefined | null,
      mp: PendingHumanPrompt,
    ): boolean =>
      Boolean(
        passive &&
          passive.id !== mp.id &&
          !passive.directReply &&
          mp.directReply &&
          ((passive.toolCallId && passive.toolCallId === mp.toolCallId) ||
            passive.agentId === mp.agentId),
      );
    for (const mp of matchedPrompts) {
      for (const [pid, existing] of byId) {
        if (supersedes(existing, mp)) byId.delete(pid);
      }
    }
    for (const mp of matchedPrompts) {
      byId.set(mp.id, mp);
      for (const ag of snapshot.agents) {
        if (ag.pendingPrompt && supersedes(ag.pendingPrompt, mp)) {
          ag.pendingPrompt = undefined;
        }
      }
      const targetAgent =
        snapshot.agents.find((a) => a.id === mp.agentId) ??
        snapshot.agents.find((a) => a.isRoot) ??
        snapshot.agents.find((a) => a.nodeType === "agent");
      if (
        targetAgent &&
        (!targetAgent.pendingPrompt || targetAgent.pendingPrompt.id === mp.id)
      ) {
        targetAgent.pendingPrompt = mp;
        if (
          targetAgent.status !== "BLOCKED" &&
          targetAgent.status !== "WAITING"
        ) {
          targetAgent.status = "WAITING";
          targetAgent.state = "waiting";
        }
      }
    }

    snapshot.pendingPrompts = [...byId.values()];
    if (snapshot.status !== "BLOCKED") {
      snapshot.status = "WAITING";
    }
    snapshot.waitingOn = snapshot.waitingOn ?? "user";
    snapshot.waiting_on = snapshot.waiting_on ?? "user";
    snapshot.is_waiting = true;
  }

  async getSessionSnapshot(
    sessionId?: string,
    filter: SessionQueryFilter = {},
  ): Promise<{
    snapshot: RichSessionSnapshot;
    sessions: DiscoveredSession[];
    boardProjects: Array<{ id: string; title: string; root: string }>;
  }> {
    const sessions = await this.discoverSessions(filter);
    const boardProjects = listProjects().map((p) => ({
      id: p.id,
      title: p.title,
      root: p.root,
    }));

    const target = sessionId
      ? sessions.find((s) => s.sessionId === sessionId)
      : sessions[0];

    if (!target) {
      // Check if pushBus holds events for an explicitly requested sessionId
      const pushEvents = sessionId ? this.pushBus.getSessionEvents(sessionId) : [];
      const pushIde = (pushEvents[0]?.ide ?? "unknown") as IdeSource;
      const pushWs =
        pushEvents.find((e) => e.workspacePath)?.workspacePath ??
        filter.workspace;
      const pushProj = pushEvents.find((e) => e.projectId)?.projectId;
      const transcriptEvents = sessionId
        ? await this.loadPushTranscriptEvents(sessionId, {
            workspacePath: pushWs,
            projectId: pushProj,
            ide: pushIde,
          })
        : [];
      const resolvedPushProjectRoot = resolveProjectRootHint(pushProj);
      const resolvedFilterProjectRoot = resolveProjectRootHint(filter.project);
      const explicitRoots = [
        ...(pushWs ? [pushWs] : []),
        ...(resolvedPushProjectRoot ? [resolvedPushProjectRoot] : []),
        ...(filter.workspace ? [filter.workspace] : []),
        ...(resolvedFilterProjectRoot ? [resolvedFilterProjectRoot] : []),
      ];
      const fallbackRoots =
        explicitRoots.length > 0 ? explicitRoots : [process.cwd()];
      const team = await discoverTeamDetailsCached(
        fallbackRoots,
        pushWs ??
          resolvedPushProjectRoot ??
          filter.workspace ??
          resolvedFilterProjectRoot,
        15_000,
      ).catch(() => null);
      const { evictedCount } = sessionId
        ? this.pushBus.getSessionEvictionMeta(sessionId)
        : { evictedCount: 0 };
      const evictedBeforeSlice = computeEvictedBeforeSlice(
        transcriptEvents,
        pushEvents,
        evictedCount,
      );
      const snap = buildSessionSnapshot([...transcriptEvents, ...pushEvents], {
        sessionId: sessionId ?? "",
        ide: pushIde,
        projectId: pushProj,
        workspacePath: pushWs,
        evictedBeforeSlice,
        evictedBeforeSliceResolved: true,
        definitions: team?.definitions,
        modelContextWindows: team?.modelContextWindows,
      });
      if (sessionId) {
        const versionKey = this.computeMediaVersionKey(undefined, pushEvents);
        this.indexSessionMediaFromEvents(
          sessionId,
          versionKey,
          [...transcriptEvents, ...pushEvents],
          pushWs,
        );
      }
      this.overlayBridgePromptsOnSnapshot(snap, filter);
      snap.definitions = team?.definitions ?? [];
      const teamRoster = extractTeamRosterForSession(team, explicitRoots);
      if (teamRoster) {
        snap.teamRoster = teamRoster;
      }
      if (snap.sessionId) {
        this.cacheSessionSnapshot(snap.sessionId, snap, team?.contextThresholds);
      }
      return { snapshot: snap, sessions, boardProjects };
    }

    const snapshot = await this.loadSnapshotForDiscovered(target, filter);
    return { snapshot, sessions, boardProjects };
  }

  private async loadSnapshotForDiscovered(
    target: DiscoveredSession,
    filter: SessionQueryFilter,
  ): Promise<RichSessionSnapshot> {
    const adapter = this.adapters.find((a) => a.ide === target.ide);
    const passiveEvents =
      adapter && target.filePath
        ? await adapter
            .parseSession(target, {
              onFullBody: (eventId, body) => {
                this.bodyStore.set(target.sessionId, eventId, body);
              },
            })
            .catch(() => [])
        : [];
    const pushEvents = this.pushBus.getSessionEvents(target.sessionId);
    const isPassiveSession =
      Boolean(target.filePath) &&
      path.basename(target.filePath).toLowerCase() !== "telemetry.jsonl";
    const pushTranscriptEvents = await this.loadPushTranscriptEvents(
      target.sessionId,
      {
        excludeFilePath: target.filePath,
        workspacePath: target.workspacePath,
        trustedWorkspacePath: isPassiveSession
          ? target.workspacePath
          : undefined,
        projectId: target.projectId,
        ide: target.ide,
      },
    );

    const resolvedTargetProjectRoot = resolveProjectRootHint(target.projectId);
    const resolvedFilterProjectRoot = resolveProjectRootHint(filter.project);
    const explicitRoots = [
      ...(target.workspacePath ? [target.workspacePath] : []),
      ...target.workspaces,
      ...(resolvedTargetProjectRoot ? [resolvedTargetProjectRoot] : []),
      ...(filter.workspace ? [filter.workspace] : []),
      ...(resolvedFilterProjectRoot ? [resolvedFilterProjectRoot] : []),
    ];
    const sessionWorkspaces =
      explicitRoots.length > 0 ? explicitRoots : [process.cwd()];
    const team = await discoverTeamDetailsCached(
      sessionWorkspaces,
      target.workspacePath ??
        resolvedTargetProjectRoot ??
        filter.workspace ??
        resolvedFilterProjectRoot,
      15_000,
    ).catch(() => null);

    const { evictedCount } = this.pushBus.getSessionEvictionMeta(target.sessionId);
    const nonPushEvents = [...passiveEvents, ...pushTranscriptEvents];
    const allSessionEvents = [...nonPushEvents, ...pushEvents];
    this.indexSessionMediaFromEvents(
      target.sessionId,
      this.computeMediaVersionKey(target, pushEvents),
      allSessionEvents,
      target.workspacePath,
    );
    const evictedBeforeSlice = computeEvictedBeforeSlice(
      nonPushEvents,
      pushEvents,
      evictedCount,
    );
    const snapshot = buildSessionSnapshot(
      allSessionEvents,
      {
        sessionId: target.sessionId,
        ide: target.ide,
        projectId: target.projectId,
        workspacePath: target.workspacePath,
        evictedBeforeSlice,
        evictedBeforeSliceResolved: true,
        definitions: team?.definitions,
        modelContextWindows: team?.modelContextWindows,
      },
    );
    this.overlayBridgePromptsOnSnapshot(snapshot, filter);
    snapshot.definitions = team?.definitions ?? [];
    const teamRoster = extractTeamRosterForSession(team, explicitRoots);
    if (teamRoster) {
      snapshot.teamRoster = teamRoster;
    }

    // Backfill summary status on matched session entry
    target.status = snapshot.status;
    const rawWait = snapshot.waitingOn ?? null;
    target.waitingOn =
      rawWait === "user" || rawWait === "tool_approval" || rawWait === "subagent"
        ? rawWait
        : rawWait?.startsWith("subagent:")
          ? "subagent"
          : null;
    target.pendingQuestionCount = snapshot.pendingPrompts?.length ?? 0;
    target.waitingSummary = snapshot.pendingPrompts?.[0]?.title;
    target.isWaiting = snapshot.is_waiting;
    target.isCompleted = snapshot.is_completed;
    target.isMultiAgent = target.isMultiAgent || snapshot.is_multi_agent;
    if (snapshot.sessionId) {
      this.cacheSessionSnapshot(
        snapshot.sessionId,
        snapshot,
        team?.contextThresholds,
      );
    }

    return snapshot;
  }

  private isSnapshotCacheValid(sess: DiscoveredSession): RichSessionSnapshot | null {
    const cached = this.latestSnapshots.get(sess.sessionId);
    if (!cached?.snapshot.usage?.breakdown) return null;
    const pushEvents = this.pushBus.getSessionEvents(sess.sessionId);
    const lastPushEpoch =
      pushEvents.length > 0 ? pushEvents[pushEvents.length - 1]!.epoch : 0;
    const cachedLastEpoch =
      cached.snapshot.events.length > 0
        ? cached.snapshot.events[cached.snapshot.events.length - 1]!.epoch
        : 0;
    if (cached.cachedAtMs >= sess.mtimeMs && lastPushEpoch <= cachedLastEpoch) {
      return cached.snapshot;
    }
    return null;
  }

  private async loadSnapshotsWithBoundedConcurrency(
    sessions: readonly DiscoveredSession[],
    filter: SessionQueryFilter,
    concurrency = INSIGHTS_CONCURRENCY,
  ): Promise<RichSessionSnapshot[]> {
    const results = new Array<RichSessionSnapshot>(sessions.length);
    const pendingIndices: number[] = [];

    for (let i = 0; i < sessions.length; i++) {
      const sess = sessions[i]!;
      const cached = this.isSnapshotCacheValid(sess);
      if (cached) {
        results[i] = cached;
      } else {
        pendingIndices.push(i);
      }
    }

    const batchSize = Math.max(1, concurrency);
    for (let offset = 0; offset < pendingIndices.length; offset += batchSize) {
      const batch = pendingIndices.slice(offset, offset + batchSize);
      await Promise.all(
        batch.map(async (idx) => {
          results[idx] = await this.loadSnapshotForDiscovered(
            sessions[idx]!,
            filter,
          );
        }),
      );
    }

    return results;
  }

  async getUsageBreakdown(
    opts: SessionQueryFilter & {
      sessionId?: string;
      agentId?: string;
      window?: "session" | "24h" | "7d" | "all";
      nowMs?: number;
    } = {},
  ): Promise<{
    scope: {
      window: "session" | "24h" | "7d" | "all";
      ide?: string;
      project?: string;
      workspace?: string;
      sessionId?: string;
      agentId?: string;
      multiOnly?: boolean;
      sessionCount: number;
      sessionIds: string[];
    };
    summary: ReturnType<typeof aggregateBreakdownsFromSnapshots>["summary"];
    breakdown: ReturnType<typeof aggregateBreakdownsFromSnapshots>["breakdown"];
  }> {
    const windowMode = opts.window ?? "session";
    const nowMs = opts.nowMs ?? Date.now();
    const filter: SessionQueryFilter = {
      ide: opts.ide,
      project: opts.project,
      workspace: opts.workspace,
      multiOnly: opts.multiOnly,
      limit: windowMode === "session" ? 50 : 100,
    };

    let matchedSessions = await this.discoverSessions(filter);
    const reqSessionId = opts.sessionId?.trim() || undefined;
    if (reqSessionId) {
      matchedSessions = matchedSessions.filter(
        (s) => s.sessionId === reqSessionId,
      );
    }

    if (windowMode === "24h") {
      const cutoff = nowMs - 24 * 60 * 60 * 1000;
      matchedSessions = matchedSessions.filter((s) => s.mtimeMs >= cutoff);
    } else if (windowMode === "7d") {
      const cutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
      matchedSessions = matchedSessions.filter((s) => s.mtimeMs >= cutoff);
    }

    const cappedSessions =
      windowMode === "session"
        ? matchedSessions.slice(0, 1)
        : matchedSessions.slice(0, MAX_BREAKDOWN_SESSIONS);

    const snapshots: RichSessionSnapshot[] = [];
    for (const sess of cappedSessions) {
      const cached = this.isSnapshotCacheValid(sess);
      if (cached) {
        snapshots.push(cached);
      } else {
        const res = await this.getSessionSnapshot(sess.sessionId, filter);
        snapshots.push(res.snapshot);
      }
    }

    const reqAgentId = opts.agentId?.trim() || undefined;
    const { summary, breakdown } = aggregateBreakdownsFromSnapshots({
      snapshots,
      agentId: reqAgentId,
    });

    const sessionIds = cappedSessions.map((s) => s.sessionId);
    return {
      scope: {
        window: windowMode,
        ...(opts.ide ? { ide: opts.ide } : {}),
        ...(opts.project ? { project: opts.project } : {}),
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
        ...(reqSessionId
          ? { sessionId: reqSessionId }
          : sessionIds.length === 1
            ? { sessionId: sessionIds[0] }
            : {}),
        ...(reqAgentId ? { agentId: reqAgentId } : {}),
        ...(opts.multiOnly ? { multiOnly: true } : {}),
        sessionCount: snapshots.length,
        sessionIds,
      },
      summary,
      breakdown,
    };
  }

  async getUsageInsights(
    opts: SessionQueryFilter & {
      window?: UsageInsightsWindow;
      nowMs?: number;
    } = {},
  ): Promise<UsageInsightsResponse> {
    const windowMode: UsageInsightsWindow = opts.window ?? "7d";
    const nowMs = opts.nowMs ?? Date.now();
    const clampedLimit = Math.max(
      1,
      Math.min(MAX_INSIGHTS_SESSIONS, Math.round(opts.limit ?? DEFAULT_INSIGHTS_LIMIT)),
    );
    const filter: SessionQueryFilter = {
      ide: opts.ide,
      project: opts.project,
      workspace: opts.workspace,
      multiOnly: opts.multiOnly,
      limit: 500,
    };

    const allDiscovered = await this.discoverSessions(filter);
    let matchedSessions = allDiscovered.filter(
      (s) =>
        !s.sessionId.startsWith("mcp-") &&
        !s.sessionId.startsWith("prompt-") &&
        s.sessionId !== "doctor-probe",
    );

    if (windowMode === "24h") {
      const cutoff = nowMs - 24 * 60 * 60 * 1000;
      matchedSessions = matchedSessions.filter((s) => s.mtimeMs >= cutoff);
    } else if (windowMode === "7d") {
      const cutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
      matchedSessions = matchedSessions.filter((s) => s.mtimeMs >= cutoff);
    } else if (windowMode === "30d") {
      const cutoff = nowMs - 30 * 24 * 60 * 60 * 1000;
      matchedSessions = matchedSessions.filter((s) => s.mtimeMs >= cutoff);
    }

    const totalMatchingSessions = matchedSessions.length;
    const cappedSessions = matchedSessions.slice(0, clampedLimit);
    const snapshots = await this.loadSnapshotsWithBoundedConcurrency(
      cappedSessions,
      filter,
      INSIGHTS_CONCURRENCY,
    );

    const resolvedFilterProjRoot = resolveProjectRootHint(opts.project);
    const wsRoot =
      opts.workspace?.trim() ||
      resolvedFilterProjRoot ||
      cappedSessions.find((s) => s.workspacePath)?.workspacePath;
    const team = wsRoot
      ? await discoverTeamDetailsCached([wsRoot], wsRoot, 15_000).catch(
          () => null,
        )
      : null;
    const configuredRoleTiers = buildConfiguredRoleTierMap(team);
    const discoveredBySessionId = new Map(
      cappedSessions.map((s) => [s.sessionId, s]),
    );

    return computeUsageInsightsReport({
      snapshots,
      discoveredBySessionId,
      window: windowMode,
      ide: opts.ide,
      project: opts.project,
      workspace: opts.workspace,
      multiOnly: opts.multiOnly,
      totalMatchingSessions,
      configuredRoleTiers,
    });
  }

  async getSessionRetrospective(
    opts: SessionQueryFilter & {
      sessionId?: string;
      baselineWindow?: UsageInsightsWindow;
      nowMs?: number;
    } = {},
  ): Promise<SessionRetrospectivePacket | { ok: false; error: string }> {
    const baselineWindow: UsageInsightsWindow = opts.baselineWindow ?? "7d";
    const nowMs = opts.nowMs ?? Date.now();
    const filter: SessionQueryFilter = {
      ide: opts.ide,
      project: opts.project,
      workspace: opts.workspace,
      limit: 500,
    };

    const allDiscovered = await this.discoverSessions(filter);
    const nonSynthetic = allDiscovered.filter(
      (s) =>
        !s.sessionId.startsWith("mcp-") &&
        !s.sessionId.startsWith("prompt-") &&
        s.sessionId !== "doctor-probe",
    );

    const reqSessionId = opts.sessionId?.trim() || undefined;
    const targetDiscovered = reqSessionId
      ? allDiscovered.find((s) => s.sessionId === reqSessionId)
      : nonSynthetic[0];

    if (!targetDiscovered) {
      return {
        ok: false,
        error: reqSessionId
          ? `Session "${reqSessionId}" not found in current scope.`
          : "No non-synthetic sessions found in current scope.",
      };
    }

    const [targetSnapshot] = await this.loadSnapshotsWithBoundedConcurrency(
      [targetDiscovered],
      filter,
      1,
    );
    if (!targetSnapshot) {
      return {
        ok: false,
        error: `Unable to load snapshot for session "${targetDiscovered.sessionId}".`,
      };
    }

    let peerCandidates = nonSynthetic.filter(
      (s) => s.sessionId !== targetDiscovered.sessionId,
    );
    if (baselineWindow === "24h") {
      const cutoff = nowMs - 24 * 60 * 60 * 1000;
      peerCandidates = peerCandidates.filter((s) => s.mtimeMs >= cutoff);
    } else if (baselineWindow === "7d") {
      const cutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
      peerCandidates = peerCandidates.filter((s) => s.mtimeMs >= cutoff);
    } else if (baselineWindow === "30d") {
      const cutoff = nowMs - 30 * 24 * 60 * 60 * 1000;
      peerCandidates = peerCandidates.filter((s) => s.mtimeMs >= cutoff);
    }

    const cappedPeers = peerCandidates.slice(0, DEFAULT_INSIGHTS_LIMIT);
    const baselineSnapshots = await this.loadSnapshotsWithBoundedConcurrency(
      cappedPeers,
      filter,
      INSIGHTS_CONCURRENCY,
    );

    const resolvedTargetProjRoot = resolveProjectRootHint(
      targetDiscovered.projectId ?? opts.project,
    );
    const projectRoot =
      opts.workspace?.trim() ||
      targetDiscovered.workspacePath ||
      resolvedTargetProjRoot;
    const team = projectRoot
      ? await discoverTeamDetailsCached(
          [projectRoot],
          projectRoot,
          15_000,
        ).catch(() => null)
      : null;
    const configuredRoleTiers = buildConfiguredRoleTierMap(team);
    const priorRetrospectives = projectRoot
      ? await listRetrospectiveRecords(projectRoot, 3).catch(() => [])
      : [];

    const baselineDiscoveredBySessionId = new Map(
      cappedPeers.map((s) => [s.sessionId, s]),
    );

    return computeSessionRetrospectivePacket({
      targetSnapshot,
      targetDiscovered,
      baselineSnapshots,
      baselineDiscoveredBySessionId,
      baselineWindow,
      configuredRoleTiers,
      priorRetrospectives,
    });
  }

  async getEventBody(params: {
    sessionId: string;
    eventId: string;
    ide?: string;
    project?: string;
    workspace?: string;
    isAuthorizedWorkspace?: (workspacePath: string) => boolean;
  }): Promise<EventBodyEntry | null> {
    const { sessionId, eventId } = params;
    if (!sessionId || !eventId) return null;

    const workspaceFilter = params.workspace?.trim() || undefined;
    const ideFilter =
      params.ide?.trim() && params.ide.trim().toLowerCase() !== "all"
        ? params.ide.trim()
        : undefined;
    const projectFilter =
      params.project?.trim() && params.project.trim().toLowerCase() !== "all"
        ? params.project.trim()
        : undefined;
    const hasScopeConstraint = Boolean(
      workspaceFilter || ideFilter || projectFilter,
    );
    const wsAuthCheck = params.isAuthorizedWorkspace;

    if (!hasScopeConstraint && !wsAuthCheck) {
      const cached = this.bodyStore.get(sessionId, eventId);
      if (cached) return cached;
    }

    const sessions = await this.discoverSessions({
      ide: ideFilter,
      project: projectFilter,
      workspace: workspaceFilter,
      limit: 200,
    });

    let target = sessions.find((s) => s.sessionId === sessionId);
    if (
      !target &&
      ideFilter &&
      workspaceFilter &&
      ideFilter.toLowerCase() !== "mcp"
    ) {
      const mcpScoped = await this.discoverSessions({
        project: projectFilter,
        workspace: workspaceFilter,
        limit: 200,
      });
      target = mcpScoped.find(
        (s) => s.sessionId === sessionId && s.ide === "mcp",
      );
    }

    if (hasScopeConstraint && !target) {
      return null;
    }

    if (wsAuthCheck) {
      const pushEvs = this.pushBus.getSessionEvents(sessionId);
      const cachedSnap = this.latestSnapshots.get(sessionId)?.snapshot;
      const targetWorkspaces = [
        ...new Set([
          ...(target?.workspacePath ? [target.workspacePath] : []),
          ...(target?.workspaces ?? []),
          ...(cachedSnap?.workspacePath ? [cachedSnap.workspacePath] : []),
          ...pushEvs
            .map((e) => e.workspacePath)
            .filter((w): w is string => Boolean(w)),
        ]),
      ];
      if (
        targetWorkspaces.length > 0 &&
        !targetWorkspaces.every((w) => wsAuthCheck(w))
      ) {
        return null;
      }
    }

    const afterPoll = this.bodyStore.get(sessionId, eventId);
    if (afterPoll) return afterPoll;

    if (target && target.filePath) {
      const adapter = this.adapters.find((a) => a.ide === target.ide);
      if (adapter) {
        await adapter
          .parseSession(target, {
            onFullBody: (eid, body) => {
              this.bodyStore.set(target.sessionId, eid, body);
            },
          })
          .catch(() => []);
        const fromPassive = this.bodyStore.get(sessionId, eventId);
        if (fromPassive) return fromPassive;
      }
    }

    // Fallback: check push-linked transcript files (including Copilot subagent transcripts)
    const pushEvents = this.pushBus.getSessionEvents(sessionId);
    const rawParamIde =
      params.ide && params.ide !== "all" ? (params.ide as IdeSource) : undefined;
    const pushIde = (target?.ide ??
      pushEvents[0]?.ide ??
      rawParamIde ??
      "unknown") as IdeSource;
    const pushWs =
      target?.workspacePath ??
      pushEvents.find((e) => e.workspacePath)?.workspacePath ??
      params.workspace;
    const pushProj =
      target?.projectId ??
      pushEvents.find((e) => e.projectId)?.projectId ??
      params.project;
    const isPassiveSession =
      Boolean(target?.filePath) &&
      path.basename(target!.filePath).toLowerCase() !== "telemetry.jsonl";

    await this.loadPushTranscriptEvents(sessionId, {
      excludeFilePath: target?.filePath,
      workspacePath: pushWs,
      trustedWorkspacePath: isPassiveSession
        ? target!.workspacePath
        : undefined,
      projectId: pushProj,
      ide: pushIde,
    }).catch(() => []);

    return this.bodyStore.get(sessionId, eventId) ?? null;
  }

  private computeMediaVersionKey(
    target: DiscoveredSession | undefined,
    pushEvents: readonly EnrichedEvent[],
  ): string {
    const lastPushEpoch =
      pushEvents.length > 0 ? pushEvents[pushEvents.length - 1]!.epoch : 0;
    return `${target?.mtimeMs ?? 0}:${target?.filePath ?? ""}:${pushEvents.length}:${lastPushEpoch}`;
  }

  private indexSessionMediaFromEvents(
    sessionId: string,
    versionKey: string,
    events: readonly EnrichedEvent[],
    defaultWorkspacePath?: string,
  ): Map<string, ObservedMediaEntry> {
    const refsById = new Map<string, ObservedMediaEntry>();

    const recordRef = (ref: MediaRef, wsHint?: string): void => {
      if (!SESSION_MEDIA_ID_RE.test(ref.id)) return;
      const existing = refsById.get(ref.id);
      if (!existing) {
        refsById.set(ref.id, { ref, workspacePath: wsHint });
        return;
      }
      const prevRank = MEDIA_REF_STATUS_RANK[existing.ref.status] ?? 0;
      const nextRank = MEDIA_REF_STATUS_RANK[ref.status] ?? 0;
      const preferNext =
        nextRank > prevRank ||
        (nextRank === prevRank &&
          Boolean(ref.normalizedPath) &&
          !existing.ref.normalizedPath);
      if (preferNext) {
        refsById.set(ref.id, {
          ref,
          workspacePath: wsHint ?? existing.workspacePath,
        });
      } else if (!existing.workspacePath && wsHint) {
        refsById.set(ref.id, {
          ref: existing.ref,
          workspacePath: wsHint,
        });
      }
    };

    for (const ev of events) {
      const wsHint = ev.workspacePath ?? defaultWorkspacePath;
      if (ev.mediaRefs && ev.mediaRefs.length > 0) {
        for (const ref of ev.mediaRefs) {
          recordRef(ref, wsHint);
        }
      }
      if (
        (ev.kind === "user_input" || ev.kind === "message") &&
        (ev.bodyTruncated || !ev.mediaRefs || ev.mediaRefs.length === 0)
      ) {
        const bodyEntry = this.bodyStore.get(sessionId, ev.id);
        if (bodyEntry?.body) {
          const envRefs = extractMediaRefsFromEnvelopeText({
            sessionId,
            text: bodyEntry.body,
            workspacePath: wsHint,
          });
          for (const ref of envRefs) {
            recordRef(ref, wsHint);
          }
        }
      }
    }

    if (sessionId) {
      if (this.sessionMediaCache.has(sessionId)) {
        this.sessionMediaCache.delete(sessionId);
      }
      this.sessionMediaCache.set(sessionId, { versionKey, refsById });
      while (this.sessionMediaCache.size > MAX_LATEST_SNAPSHOTS) {
        const oldest = this.sessionMediaCache.keys().next().value;
        if (oldest === undefined) break;
        this.sessionMediaCache.delete(oldest);
      }
    }
    return refsById;
  }

  private async getObservedSessionMediaMap(
    sessionId: string,
    target: DiscoveredSession | undefined,
    params: { ide?: string; project?: string; workspace?: string },
  ): Promise<Map<string, ObservedMediaEntry>> {
    const pushEvents = this.pushBus.getSessionEvents(sessionId);
    const versionKey = this.computeMediaVersionKey(target, pushEvents);
    const cached = this.sessionMediaCache.get(sessionId);
    if (cached && cached.versionKey === versionKey) {
      // Refresh LRU position
      this.sessionMediaCache.delete(sessionId);
      this.sessionMediaCache.set(sessionId, cached);
      return cached.refsById;
    }

    let passiveEvents: EnrichedEvent[] = [];
    if (target && target.filePath) {
      const adapter = this.adapters.find((a) => a.ide === target.ide);
      if (adapter) {
        passiveEvents = await adapter
          .parseSession(target, {
            onFullBody: (eid, body) => {
              this.bodyStore.set(target.sessionId, eid, body);
            },
          })
          .catch(() => []);
      }
    }

    const rawParamIde =
      params.ide && params.ide !== "all" ? (params.ide as IdeSource) : undefined;
    const pushIde = (target?.ide ??
      pushEvents[0]?.ide ??
      rawParamIde ??
      "unknown") as IdeSource;
    const pushWs =
      target?.workspacePath ??
      pushEvents.find((e) => e.workspacePath)?.workspacePath ??
      params.workspace;
    const pushProj =
      target?.projectId ??
      pushEvents.find((e) => e.projectId)?.projectId ??
      params.project;
    const isPassiveSession =
      Boolean(target?.filePath) &&
      path.basename(target!.filePath).toLowerCase() !== "telemetry.jsonl";

    const pushTranscriptEvents = await this.loadPushTranscriptEvents(
      sessionId,
      {
        excludeFilePath: target?.filePath,
        workspacePath: pushWs,
        trustedWorkspacePath: isPassiveSession
          ? target!.workspacePath
          : undefined,
        projectId: pushProj,
        ide: pushIde,
      },
    ).catch(() => [] as EnrichedEvent[]);

    return this.indexSessionMediaFromEvents(
      sessionId,
      versionKey,
      [...passiveEvents, ...pushTranscriptEvents, ...pushEvents],
      pushWs,
    );
  }

  async getSessionMedia(
    options: GetSessionMediaOptions,
  ): Promise<SessionMediaResult> {
    const sessionId = options.sessionId?.trim();
    const mediaId = options.mediaId?.trim();
    if (
      !sessionId ||
      sessionId.includes("\u0000") ||
      !mediaId ||
      !SESSION_MEDIA_ID_RE.test(mediaId)
    ) {
      return {
        ok: false,
        status: 400,
        code: "MEDIA_BAD_REQUEST",
        error: "Missing or invalid session or mediaId parameter",
      };
    }

    const allowTempWorkspaces = options.allowTempWorkspaces !== false;
    const isProtected = (wsPath: string): boolean => {
      if (isExactTempRoot(wsPath)) return true;
      if (!allowTempWorkspaces && isInsideOrEqualTempRoot(wsPath)) return true;
      if (options.isProtectedWorkspace) {
        return options.isProtectedWorkspace(wsPath);
      }
      return isProtectedMediaRootFallback(wsPath, allowTempWorkspaces);
    };
    const wsAuthCheck = options.isAuthorizedWorkspace;

    const workspaceFilter = options.workspace?.trim() || undefined;
    if (workspaceFilter) {
      if (
        isProtected(workspaceFilter) ||
        (wsAuthCheck && !wsAuthCheck(workspaceFilter))
      ) {
        return {
          ok: false,
          status: 403,
          code: "MEDIA_FORBIDDEN",
          error: "Forbidden workspace root",
        };
      }
    }

    const ideFilter =
      options.ide?.trim() && options.ide.trim().toLowerCase() !== "all"
        ? options.ide.trim()
        : undefined;
    const projectFilter =
      options.project?.trim() && options.project.trim().toLowerCase() !== "all"
        ? options.project.trim()
        : undefined;

    const sessions = await this.discoverSessions({
      ide: ideFilter,
      project: projectFilter,
      workspace: workspaceFilter,
      limit: 200,
    });

    let target = sessions.find((s) => s.sessionId === sessionId);
    if (
      !target &&
      ideFilter &&
      workspaceFilter &&
      ideFilter.toLowerCase() !== "mcp"
    ) {
      const mcpScoped = await this.discoverSessions({
        project: projectFilter,
        workspace: workspaceFilter,
        limit: 200,
      });
      target = mcpScoped.find(
        (s) => s.sessionId === sessionId && s.ide === "mcp",
      );
    }

    if (!target) {
      return {
        ok: false,
        status: 404,
        code: "MEDIA_MISSING",
        error: "Session media not found",
      };
    }

    const pushEvs = this.pushBus.getSessionEvents(sessionId);
    const cachedSnap = this.latestSnapshots.get(sessionId)?.snapshot;
    const targetWorkspaces = [
      ...new Set([
        ...(target.workspacePath ? [target.workspacePath] : []),
        ...(target.workspaces ?? []),
        ...(cachedSnap?.workspacePath ? [cachedSnap.workspacePath] : []),
        ...pushEvs
          .map((e) => e.workspacePath)
          .filter((w): w is string => Boolean(w)),
      ]),
    ];

    if (
      wsAuthCheck &&
      targetWorkspaces.length > 0 &&
      !targetWorkspaces.every((w) => wsAuthCheck(w))
    ) {
      return {
        ok: false,
        status: 403,
        code: "MEDIA_FORBIDDEN",
        error: "Media belongs to an unauthorized workspace",
      };
    }

    const refsById = await this.getObservedSessionMediaMap(sessionId, target, {
      ide: ideFilter,
      project: projectFilter,
      workspace: workspaceFilter,
    });

    const observed = refsById.get(mediaId);
    if (!observed) {
      return {
        ok: false,
        status: 404,
        code: "MEDIA_MISSING",
        error: "Session media not found",
      };
    }

    let rawCandidate = observed.ref.normalizedPath ?? observed.ref.rawPath;
    if (!rawCandidate || rawCandidate.includes("\u0000")) {
      return {
        ok: false,
        status: 403,
        code: "MEDIA_FORBIDDEN",
        error: "Media path is outside allowed session roots",
      };
    }

    const baseWs =
      observed.workspacePath ??
      target.workspacePath ??
      target.workspaces[0];

    if (/^file:/i.test(rawCandidate)) {
      const decoded = normalizeMediaPath(rawCandidate, baseWs);
      if (!decoded) {
        return {
          ok: false,
          status: 403,
          code: "MEDIA_FORBIDDEN",
          error: "Media path is outside allowed session roots",
        };
      }
      rawCandidate = decoded.normalizedPath;
    }

    // Build authorized containment roots for this session
    const allowedRoots: AllowedMediaRoot[] = [];
    const seenRootKeys = new Set<string>();
    const tryAddRoot = async (
      rawRoot: string,
      opts?: { bypassProtectedCheck?: boolean },
    ): Promise<void> => {
      if (!rawRoot || rawRoot.includes("\u0000")) return;
      if (!opts?.bypassProtectedCheck && isProtected(rawRoot)) return;
      const isUnc = isUncMediaPath(rawRoot);
      const absRoot = path.resolve(rawRoot);
      try {
        const lst = await fs.lstat(absRoot);
        if (lst.isSymbolicLink() || !lst.isDirectory()) return;
        const realPath = await fs.realpath(absRoot);
        if (!opts?.bypassProtectedCheck && isProtected(realPath)) return;
        const key = normalizeComparePath(realPath);
        if (!key || seenRootKeys.has(key)) return;
        seenRootKeys.add(key);
        allowedRoots.push({ path: absRoot, realPath, isUnc });
      } catch {
        // Ignore missing/unreadable root
      }
    };

    for (const ws of targetWorkspaces) {
      if (wsAuthCheck && !wsAuthCheck(ws)) continue;
      await tryAddRoot(ws);
    }

    if (
      target.ide === "antigravity" &&
      SAFE_ANTIGRAVITY_SESSION_ID_RE.test(sessionId) &&
      sessionId !== "." &&
      sessionId !== ".." &&
      !sessionId.includes("..")
    ) {
      const agyAdapter = this.adapters.find(
        (a): a is AntigravityAdapter => a instanceof AntigravityAdapter,
      );
      const brainDir = agyAdapter?.getBrainDir();
      if (brainDir) {
        try {
          const brainLst = await fs.lstat(brainDir);
          if (!brainLst.isSymbolicLink() && brainLst.isDirectory()) {
            const brainReal = await fs.realpath(brainDir);
            const sessionBrainDir = path.join(brainDir, sessionId);
            const sessLst = await fs.lstat(sessionBrainDir);
            if (!sessLst.isSymbolicLink() && sessLst.isDirectory()) {
              const sessReal = await fs.realpath(sessionBrainDir);
              if (
                pathMatchesRoot(sessReal, brainReal) &&
                normalizeComparePath(sessReal) !==
                  normalizeComparePath(brainReal)
              ) {
                const key = normalizeComparePath(sessReal);
                if (key && !seenRootKeys.has(key)) {
                  seenRootKeys.add(key);
                  allowedRoots.push({
                    path: path.resolve(sessionBrainDir),
                    realPath: sessReal,
                    isUnc: false,
                  });
                }
              }
            }
          }
        } catch {
          // Brain dir or session dir missing/unreadable
        }
      }
    }

    for (const extra of options.extraMediaRoots ?? []) {
      await tryAddRoot(extra);
    }

    if (isUncMediaPath(rawCandidate)) {
      const candPosix = rawCandidate.replace(/\\/g, "/");
      const matchingUncRoot = allowedRoots.find(
        (r) =>
          r.isUnc &&
          (pathMatchesRoot(candPosix, r.path) ||
            pathMatchesRoot(candPosix, r.realPath)),
      );
      if (!matchingUncRoot) {
        return {
          ok: false,
          status: 403,
          code: "MEDIA_FORBIDDEN",
          error: "Media path is outside allowed session roots",
        };
      }
    }

    const isAbsLike =
      isUncMediaPath(rawCandidate) ||
      /^[a-zA-Z]:[\\/]/.test(rawCandidate) ||
      rawCandidate.startsWith("/");
    let candidateAbs: string;
    if (isAbsLike) {
      candidateAbs = path.resolve(rawCandidate);
    } else if (baseWs) {
      candidateAbs = path.resolve(baseWs, rawCandidate);
    } else {
      return {
        ok: false,
        status: 404,
        code: "MEDIA_MISSING",
        error: "Session media path could not be resolved",
      };
    }

    let matchedRoot: AllowedMediaRoot | undefined;
    let matchedBase: string | undefined;
    for (const root of allowedRoots) {
      if (pathMatchesRoot(candidateAbs, root.path)) {
        matchedRoot = root;
        matchedBase = root.path;
        break;
      }
      if (pathMatchesRoot(candidateAbs, root.realPath)) {
        matchedRoot = root;
        matchedBase = root.realPath;
        break;
      }
    }

    if (!matchedRoot || !matchedBase) {
      return {
        ok: false,
        status: 403,
        code: "MEDIA_FORBIDDEN",
        error: "Media path is outside allowed session roots",
      };
    }

    if (hasSensitiveMediaSegment(candidateAbs, matchedBase)) {
      return {
        ok: false,
        status: 403,
        code: "MEDIA_FORBIDDEN",
        error: "Access to sensitive subtree is forbidden",
      };
    }

    const ext = path.extname(candidateAbs).toLowerCase();
    const mimeType = SESSION_MEDIA_MIME_TYPES[ext];
    if (!ext || !IMAGE_MEDIA_EXT_SET.has(ext) || !mimeType) {
      return {
        ok: false,
        status: 415,
        code: "MEDIA_INVALID_TYPE",
        error: "Unsupported media type",
      };
    }

    const maxBytes = options.maxBytes ?? MAX_SESSION_MEDIA_BYTES;
    const containment = await verifyMediaFileContainment(
      matchedRoot.path,
      matchedRoot.realPath,
      matchedBase,
      candidateAbs,
      maxBytes,
    );
    if (containment.status === "missing") {
      return {
        ok: false,
        status: 404,
        code: "MEDIA_MISSING",
        error: "Session media file not found",
      };
    }
    if (containment.status === "too_large") {
      return {
        ok: false,
        status: 413,
        code: "MEDIA_TOO_LARGE",
        error: "Session media exceeds size limit",
        byteLength: containment.byteLength,
      };
    }
    if (containment.status !== "ok") {
      return {
        ok: false,
        status: 403,
        code: "MEDIA_FORBIDDEN",
        error: "Media path failed containment verification",
      };
    }

    const etag = `W/"${containment.stat.size}-${Math.trunc(containment.stat.mtimeMs)}"`;
    const filename = sanitizeDispositionFilename(containment.realPath);

    if (ifNoneMatchMatches(options.ifNoneMatch, etag)) {
      return {
        ok: true,
        sessionId,
        mediaId,
        mimeType,
        ext,
        filename,
        byteLength: containment.stat.size,
        etag,
        notModified: true,
      };
    }

    let bytes: Buffer;
    try {
      bytes = await fs.readFile(containment.realPath);
    } catch (err) {
      return {
        ok: false,
        status: isEnoentErr(err) ? 404 : 403,
        code: isEnoentErr(err) ? "MEDIA_MISSING" : "MEDIA_FORBIDDEN",
        error: isEnoentErr(err)
          ? "Session media file not found"
          : "Unable to read session media file",
      };
    }

    if (bytes.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "MEDIA_TOO_LARGE",
        error: "Session media exceeds size limit",
        byteLength: bytes.byteLength,
      };
    }

    if (!matchesExpectedImageMagic(ext, bytes)) {
      return {
        ok: false,
        status: 415,
        code: "MEDIA_INVALID_TYPE",
        error: "Media file contents do not match declared image type",
      };
    }

    return {
      ok: true,
      sessionId,
      mediaId,
      mimeType,
      ext,
      filename,
      byteLength: bytes.byteLength,
      etag,
      bytes,
    };
  }
}

function summarizePushWaiting(events: EnrichedEvent[]): {
  waitingOn: "user" | "tool_approval" | "subagent" | null;
  pendingQuestionCount: number;
  waitingSummary?: string;
  explicitlyCleared: boolean;
  suggestedStatus?: AgentStatus;
} {
  if (events.length === 0) {
    return {
      waitingOn: null,
      pendingQuestionCount: 0,
      explicitlyCleared: false,
    };
  }
  const ordered = [...events].sort((a, b) => a.epoch - b.epoch);
  interface AgentWaitEntry {
    waitingOn: "user" | "tool_approval";
    pendingCallId?: string;
    pendingToolName?: string;
    pendingQuestionCount: number;
    waitingSummary?: string;
    epoch: number;
  }
  const waitingByAgent = new Map<string, AgentWaitEntry>();
  let clearedAny = false;
  let lastRootEvent: EnrichedEvent | undefined;
  let lastAnyEvent: EnrichedEvent | undefined;

  for (const ev of ordered) {
    lastAnyEvent = ev;
    const aid = ev.agentId || "root";
    if (aid === "root") {
      lastRootEvent = ev;
    }

    if (ev.kind === "user_input" || ev.kind === "assistant_turn_end") {
      if (waitingByAgent.delete(aid)) {
        clearedAny = true;
      }
    } else if (ev.kind === "subagent_done") {
      const doneAid =
        ev.targetAgentId && ev.targetAgentId !== aid ? ev.targetAgentId : aid;
      if (waitingByAgent.delete(doneAid)) {
        clearedAny = true;
      }
    } else if (ev.kind === "tool_start" || ev.kind === "board_mutation") {
      if (!ev.isSelfDaemon && waitingByAgent.delete(aid)) {
        clearedAny = true;
      }
      if (
        (ev.waitingReason === "user" || ev.waitingReason === "tool_approval") &&
        ev.status !== "denied"
      ) {
        const qs = normalizePendingQuestions(
          ev.payload?.questions ??
            ev.payload?.args ??
            ev.payload?.input ??
            ev.payload?.toolInput,
          { defaultAllowCustomInput: true },
        );
        const summary =
          cleanHumanSummary(
            String(
              ev.payload?.promptTitle ??
                qs[0]?.header ??
                qs[0]?.question ??
                ev.summary,
            ),
            80,
          ) || ev.summary;
        waitingByAgent.set(aid, {
          waitingOn: ev.waitingReason,
          pendingCallId: ev.toolCallId,
          pendingToolName: ev.toolName,
          pendingQuestionCount: Math.max(1, qs.length),
          waitingSummary: summary,
          epoch: ev.epoch,
        });
      }
    } else if (
      ev.kind === "message" &&
      (ev.waitingReason === "user" || ev.waitingReason === "tool_approval")
    ) {
      waitingByAgent.set(aid, {
        waitingOn: ev.waitingReason,
        pendingCallId: ev.toolCallId,
        pendingToolName: ev.toolName,
        pendingQuestionCount: 1,
        waitingSummary: cleanHumanSummary(ev.summary, 80) || ev.summary,
        epoch: ev.epoch,
      });
    } else if (ev.kind === "tool_end") {
      const cur = waitingByAgent.get(aid);
      if (cur) {
        const matches =
          (cur.pendingCallId && ev.toolCallId && cur.pendingCallId === ev.toolCallId) ||
          (!cur.pendingCallId &&
            (!cur.pendingToolName || !ev.toolName || cur.pendingToolName === ev.toolName)) ||
          (!ev.toolCallId &&
            (!cur.pendingToolName || !ev.toolName || cur.pendingToolName === ev.toolName));
        if (matches) {
          waitingByAgent.delete(aid);
          clearedAny = true;
        }
      }
    }
  }

  if (waitingByAgent.size > 0) {
    const primary =
      waitingByAgent.get("root") ??
      [...waitingByAgent.values()].sort((a, b) => b.epoch - a.epoch)[0]!;
    let totalCount = 0;
    for (const w of waitingByAgent.values()) {
      totalCount += w.pendingQuestionCount;
    }
    return {
      waitingOn: primary.waitingOn,
      pendingQuestionCount: totalCount,
      ...(primary.waitingSummary ? { waitingSummary: primary.waitingSummary } : {}),
      explicitlyCleared: false,
      suggestedStatus: "WAITING",
    };
  }

  const tailEv = lastRootEvent ?? lastAnyEvent;
  let suggestedStatus: AgentStatus = "WORKING";
  if (tailEv?.kind === "assistant_turn_end") {
    suggestedStatus = "DONE";
  } else if (
    tailEv?.kind === "user_input" ||
    tailEv?.kind === "thinking_start" ||
    (tailEv?.kind === "tool_end" && !tailEv.isError)
  ) {
    suggestedStatus = "THINKING";
  } else if (tailEv?.isError || tailEv?.status === "denied") {
    suggestedStatus = "BLOCKED";
  }

  return {
    waitingOn: null,
    pendingQuestionCount: 0,
    explicitlyCleared: clearedAny,
    suggestedStatus,
  };
}
