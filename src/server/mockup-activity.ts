import path from "node:path";
import type {
  MockupActivityPhase,
  MockupActivityStep,
  MockupActivityTrigger,
  MockupAgentActivity,
} from "../schema/mockup-chat.js";
import type {
  IdeSource,
  PendingHumanPrompt,
} from "../schema/telemetry.js";
import {
  normalizeComparePath,
  pathMatchesRoot,
} from "../telemetry/adapters/project-match.js";
import {
  normalizeWsPath,
  prettifyAgentLabel,
  toIsoUtc,
  type EnrichedEvent,
  type RichAgentNode,
  type RichSessionSnapshot,
} from "../telemetry/types.js";
import type { MockupEntry } from "./mockups.js";

export const STALE_WORK_MS = 120_000;
export const THINKING_SLOW_MS = 45_000;
export const MAX_RECENT_STEPS = 8;
export const MAX_TRACKED_MOCKUPS = 200;

function isConcreteHostIde(ide: IdeSource | undefined): boolean {
  return (
    ide === "antigravity" ||
    ide === "claude-code" ||
    ide === "copilot-vscode"
  );
}

function isAskHumanToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const low = toolName.trim().toLowerCase();
  if (!low) return false;
  if (
    low === "ask_human" ||
    low === "agent_studio_ask_human" ||
    low === "askuserquestion" ||
    low === "ask_question"
  ) {
    return true;
  }
  return (
    low.endsWith("__ask_human") ||
    low.endsWith(":ask_human") ||
    low.endsWith("/ask_human") ||
    low.endsWith("_ask_human")
  );
}

function isToolApprovalWaiting(
  node: RichAgentNode,
  snap: RichSessionSnapshot,
): boolean {
  if (node.status !== "WAITING") return false;
  if ((node as { waitingReason?: string }).waitingReason === "tool_approval") {
    return true;
  }
  if (
    snap.waitingOn === "tool_approval" ||
    snap.waiting_on === "tool_approval"
  ) {
    return true;
  }
  const actLow = (node.action || "").toLowerCase();
  if (
    actLow.includes("waiting for tool approval") ||
    actLow.includes("pending approval")
  ) {
    return true;
  }
  const nodeIdLow = node.id.toLowerCase();
  for (let i = snap.events.length - 1; i >= 0; i--) {
    const ev = snap.events[i]!;
    if ((ev.agentId || "root").toLowerCase() === nodeIdLow) {
      if (ev.waitingReason === "tool_approval") return true;
      break;
    }
  }
  return false;
}

const TOOL_ARG_PATH_KEYS = [
  "TargetFile",
  "AbsolutePath",
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "uri",
  "patch",
] as const;

interface MockupBinding {
  agentId: string;
  agentLabel: string;
  sessionId?: string;
  ide?: IdeSource;
  autoAttributed?: boolean;
}

interface MockupActivityInternal {
  activity: MockupAgentActivity;
  binding: MockupBinding;
  lastFingerprint: string;
  lastPromptId?: string;
  lastAnsweredPromptId?: string;
  wasStub?: boolean;
}

export interface FallbackSessionHint {
  sessionId?: string;
  ide?: IdeSource;
  agentId?: string;
  agentLabel?: string;
}

function cloneActivity(act: MockupAgentActivity): MockupAgentActivity {
  return {
    ...act,
    ...(act.recentSteps
      ? { recentSteps: act.recentSteps.map((s) => ({ ...s })) }
      : {}),
  };
}

function isSyntheticSessionId(sessionId: string | undefined): boolean {
  if (!sessionId) return true;
  return sessionId.startsWith("prompt-") || sessionId.startsWith("mcp-");
}

function parseEpochMs(isoOrMs: string | number | undefined): number | undefined {
  if (typeof isoOrMs === "number" && Number.isFinite(isoOrMs)) {
    return isoOrMs;
  }
  if (typeof isoOrMs === "string" && isoOrMs.trim()) {
    const ms = Date.parse(isoOrMs);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function computeActivityFingerprint(act: MockupAgentActivity): string {
  return JSON.stringify({
    mockupId: act.mockupId,
    slug: act.slug,
    phase: act.phase,
    active: act.active,
    agentId: act.agentId,
    agentLabel: act.agentLabel,
    sessionId: act.sessionId ?? "",
    ide: act.ide ?? "",
    headline: act.headline,
    detail: act.detail ?? "",
    startedAtMs: act.startedAtMs,
    lastTrigger: act.lastTrigger ?? "",
    pendingReplyAtMs: act.pendingReplyAtMs ?? 0,
    unreadCount: act.unreadCount ?? 0,
    assetUpdatedAtMs: act.assetUpdatedAtMs ?? 0,
    isStale: Boolean(act.isStale),
    steps: (act.recentSteps ?? []).map((s) => ({
      id: s.id,
      kind: s.kind,
      toolName: s.toolName ?? "",
      summary: s.summary,
      status: s.status ?? "",
    })),
  });
}

function extractPathsFromPatchText(rawPatch: string): string[] {
  const out: string[] = [];
  if (!rawPatch.includes("\n")) {
    const trimmed = rawPatch.trim();
    if (trimmed) out.push(trimmed);
    return out;
  }
  for (const m of rawPatch.matchAll(
    /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)$/gm,
  )) {
    if (m[1]?.trim()) out.push(m[1].trim());
  }
  for (const m of rawPatch.matchAll(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\r\n\t]+)$/gm)) {
    const cand = m[1]?.trim();
    if (cand && cand !== "/dev/null") out.push(cand);
  }
  return out;
}

function isOpaqueClaudeAgentId(id: string | undefined): boolean {
  const low = (id ?? "").trim().toLowerCase();
  return low.startsWith("agent-") || low.startsWith("sidechain-");
}

function normalizeAgentMatchKey(val: string | undefined): string {
  if (!val) return "";
  return val
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function agentNodesMatchBinding(
  binding: { agentId: string; agentLabel?: string },
  candidate: { id?: string; label?: string; role?: string },
): boolean {
  const bIdLow = binding.agentId.trim().toLowerCase();
  const cIdLow = (candidate.id ?? "").trim().toLowerCase();
  if (!bIdLow || !cIdLow) return false;
  if (bIdLow === cIdLow) return true;
  if (!isOpaqueClaudeAgentId(cIdLow) && !isOpaqueClaudeAgentId(bIdLow)) {
    return false;
  }
  const bKeys = new Set(
    [
      normalizeAgentMatchKey(binding.agentId),
      normalizeAgentMatchKey(binding.agentLabel),
    ].filter(Boolean),
  );
  const cKeys = [
    normalizeAgentMatchKey(candidate.id),
    normalizeAgentMatchKey(candidate.label),
    normalizeAgentMatchKey(candidate.role),
  ].filter(Boolean);
  return cKeys.some((k) => bKeys.has(k));
}

function stripFileUriPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  const withoutHashQuery = trimmed.split(/[?#]/)[0] ?? trimmed;
  let decoded = withoutHashQuery;
  try {
    decoded = decodeURIComponent(withoutHashQuery);
  } catch {
    // keep raw if malformed URI encoding
  }
  let stripped = decoded.replace(/^file:\/\/(?:localhost)?/i, "");
  if (/^\/[a-zA-Z]:[\\/]/.test(stripped)) {
    stripped = stripped.slice(1);
  }
  return stripped;
}

function pushUriLikeValue(val: unknown, out: string[]): void {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) return;
  const obj = val as Record<string, unknown>;
  for (const key of ["fsPath", "path", "filePath", "file_path", "external"] as const) {
    const s = obj[key];
    if (typeof s === "string" && s.trim()) {
      out.push(s.trim());
    }
  }
}

function extractPathsFromObject(
  obj: Record<string, unknown>,
  out: string[],
  depth = 0,
): void {
  if (depth > 3) return;
  for (const k of TOOL_ARG_PATH_KEYS) {
    const raw = obj[k];
    if (k === "patch") {
      if (typeof raw === "string" && raw.trim()) {
        out.push(...extractPathsFromPatchText(raw));
      }
      continue;
    }
    if (k === "uri") {
      pushUriLikeValue(raw, out);
      continue;
    }
    if (typeof raw === "string" && raw.trim()) {
      out.push(raw.trim());
    }
  }
  for (const extraKey of ["fsPath", "external"] as const) {
    const raw = obj[extraKey];
    if (typeof raw === "string" && raw.trim()) {
      out.push(raw.trim());
    }
  }
  if (obj.file !== undefined) {
    pushUriLikeValue(obj.file, out);
  }
  for (const arrKey of ["textEditGroup", "files", "edits", "uris"] as const) {
    const val = obj[arrKey];
    if (Array.isArray(val)) {
      for (const item of val.slice(0, 50)) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          extractPathsFromObject(item as Record<string, unknown>, out, depth + 1);
        } else {
          pushUriLikeValue(item, out);
        }
      }
    } else if (val && typeof val === "object") {
      extractPathsFromObject(val as Record<string, unknown>, out, depth + 1);
    }
  }
}

export function extractRawToolArgPaths(ev: EnrichedEvent): string[] {
  const payload = ev.payload;
  if (!payload || typeof payload !== "object") return [];
  const containers: Array<Record<string, unknown>> = [];
  for (const key of [
    "toolInput",
    "args",
    "input",
    "toolArgs",
    "toolSpecificData",
  ] as const) {
    const val = payload[key];
    if (val && typeof val === "object" && !Array.isArray(val)) {
      containers.push(val as Record<string, unknown>);
    }
  }
  if (
    payload.textEditGroup !== undefined ||
    payload.uri !== undefined ||
    payload.files !== undefined ||
    payload.edits !== undefined ||
    payload.uris !== undefined ||
    payload.file !== undefined
  ) {
    containers.push(payload);
  }
  if (containers.length === 0) return [];

  const paths: string[] = [];
  for (const obj of containers) {
    extractPathsFromObject(obj, paths);
  }
  return [...new Set(paths)];
}

function deriveEntryWorkspaceRel(entry: MockupEntry): {
  wsRelFile: string;
  wsRelDir: string;
} {
  const entryRel = normalizeComparePath(entry.rel_path).replace(/^\.\//, "");
  if (!entryRel) return { wsRelFile: "", wsRelDir: "" };
  const isSubdirMockup =
    path.posix.basename(normalizeWsPath(entry.file_path)).toLowerCase() ===
    "mockup.html";
  const normScan = entry.scan_root ? normalizeComparePath(entry.scan_root) : "";
  const scanParts = normScan
    .split("/")
    .filter((seg) => Boolean(seg) && !/^[a-z]:$/i.test(seg));

  let prefix = "";
  const last = scanParts[scanParts.length - 1]?.toLowerCase() ?? "";
  const prev = scanParts[scanParts.length - 2]?.toLowerCase() ?? "";

  if (last === "mockups" || last === "mocks") {
    prefix =
      scanParts.length >= 2 &&
      (prev === "docs" || prev === "design" || prev === "ui" || prev === "web")
        ? scanParts.slice(-2).join("/")
        : scanParts.slice(-1).join("/");
  } else if (
    normScan &&
    (!entryRel.includes("/") ||
      (isSubdirMockup &&
        !entryRel.startsWith("docs/") &&
        !entryRel.startsWith("mockups/") &&
        entryRel.split("/").length <= 2))
  ) {
    if (
      scanParts.length >= 2 &&
      (prev === "docs" || prev === "design" || prev === "ui")
    ) {
      prefix = scanParts.slice(-2).join("/");
    } else if (scanParts.length >= 1) {
      prefix = scanParts.slice(-1).join("/");
    }
  } else if (
    !normScan &&
    (!entryRel.includes("/") ||
      (!entryRel.startsWith("docs/") &&
        !entryRel.startsWith("mockups/") &&
        entryRel.split("/").length <= 2))
  ) {
    const absParts = normalizeComparePath(entry.abs_dir)
      .split("/")
      .filter((seg) => Boolean(seg) && !/^[a-z]:$/i.test(seg));
    const takeCount = isSubdirMockup ? 3 : 2;
    if (absParts.length >= takeCount) {
      const derivedDir = absParts.slice(-takeCount).join("/");
      const fileName = path.posix.basename(entryRel);
      return {
        wsRelFile: `${derivedDir}/${fileName}`,
        wsRelDir: derivedDir,
      };
    }
  }

  const wsRelFile = prefix ? `${prefix}/${entryRel}` : entryRel;
  const wsRelDir = path.posix.dirname(wsRelFile);
  return { wsRelFile, wsRelDir };
}

export function doesPathMatchMockupEntry(
  rawPath: string,
  entry: MockupEntry,
  eventWorkspace?: string,
): boolean {
  if (eventWorkspace && entry.scan_root) {
    const wsMatch =
      pathMatchesRoot(eventWorkspace, entry.scan_root) ||
      pathMatchesRoot(entry.scan_root, eventWorkspace);
    if (!wsMatch) return false;
  }

  const cleaned = normalizeWsPath(stripFileUriPrefix(rawPath))
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
  if (!cleaned) return false;

  const isSubdirMockup =
    path.posix.basename(normalizeWsPath(entry.file_path)).toLowerCase() ===
    "mockup.html";
  const isAbs = /^[a-z]:\//i.test(cleaned) || cleaned.startsWith("/");

  if (isAbs) {
    const normCand = normalizeComparePath(cleaned);
    const normFile = normalizeComparePath(entry.file_path);
    if (normCand === normFile) return true;
    if (isSubdirMockup) {
      return pathMatchesRoot(cleaned, entry.abs_dir);
    }
    return false;
  }

  if (eventWorkspace) {
    const normWs = normalizeWsPath(eventWorkspace)
      .replace(/\/+/g, "/")
      .replace(/\/+$/, "");
    const resolved = /^[a-z]:\//i.test(normWs)
      ? path.win32.resolve(normWs, cleaned)
      : path.posix.resolve(normWs, cleaned);
    const normCand = normalizeComparePath(resolved);
    const normFile = normalizeComparePath(entry.file_path);
    if (normCand === normFile) return true;
    if (isSubdirMockup) {
      return pathMatchesRoot(resolved, entry.abs_dir);
    }
    return false;
  }

  const isWinCase =
    process.platform === "win32" ||
    /^[a-z]:\//i.test(normalizeWsPath(entry.file_path));
  const normRel = (p: string): string => {
    const n = normalizeComparePath(p).replace(/^\.\//, "");
    return isWinCase ? n.toLowerCase() : n;
  };

  const relCand = normRel(cleaned);
  if (!relCand) return false;

  const { wsRelFile: rawWsRelFile, wsRelDir: rawWsRelDir } =
    deriveEntryWorkspaceRel(entry);
  const wsRelFile = normRel(rawWsRelFile);
  const wsRelDir = normRel(rawWsRelDir);
  if (!wsRelFile) return false;

  if (relCand === wsRelFile || relCand.endsWith("/" + wsRelFile)) {
    return true;
  }
  if (
    isSubdirMockup &&
    wsRelDir &&
    wsRelDir !== "." &&
    wsRelDir.includes("/") &&
    wsRelDir !== "mockups" &&
    !wsRelDir.endsWith("/mockups")
  ) {
    return (
      relCand === wsRelDir ||
      relCand.startsWith(wsRelDir + "/") ||
      relCand.includes("/" + wsRelDir + "/")
    );
  }
  return false;
}

function eventTouchesMockupEntry(ev: EnrichedEvent, entry: MockupEntry): boolean {
  const paths = extractRawToolArgPaths(ev);
  if (paths.length === 0) return false;
  return paths.some((p) => doesPathMatchMockupEntry(p, entry, ev.workspacePath));
}

function buildStepSummaryFromEvent(ev: EnrichedEvent): string {
  const s = ev.summary?.trim();
  if (s) return s;
  if (ev.toolName) return `Running ${ev.toolName}`;
  return ev.kind === "thinking_start" ? "Thinking…" : "Working";
}

function summarizeWorkingHeadline(ev: EnrichedEvent): string {
  if (ev.summary?.trim()) return ev.summary.trim();
  if (ev.toolName?.trim()) return `Running ${ev.toolName.trim()}`;
  return "Working on mockup";
}

function appendCappedStep(
  steps: MockupActivityStep[],
  next: MockupActivityStep,
): MockupActivityStep[] {
  const existingIdx = steps.findIndex((s) => s.id === next.id);
  const copy = [...steps];
  if (existingIdx >= 0) {
    copy[existingIdx] = next;
  } else {
    copy.push(next);
  }
  if (copy.length > MAX_RECENT_STEPS) {
    return copy.slice(copy.length - MAX_RECENT_STEPS);
  }
  return copy;
}

export class MockupActivityTracker {
  private readonly records = new Map<string, MockupActivityInternal>();
  private readonly activeSubagentsBySession = new Map<string, Set<string>>();

  clear(): void {
    this.records.clear();
    this.activeSubagentsBySession.clear();
  }

  private pruneStaleAndIdle(nowMs = Date.now()): void {
    const STALE_RECORD_TTL_MS = 60 * 60_000;
    if (this.records.size > 100) {
      for (const [id, rec] of this.records.entries()) {
        if (this.records.size <= 100) break;
        const act = rec.activity;
        if (
          !act.active &&
          act.phase !== "waiting" &&
          act.phase !== "queued" &&
          nowMs - act.updatedAtMs > STALE_RECORD_TTL_MS
        ) {
          this.records.delete(id);
        }
      }
    }
    while (this.activeSubagentsBySession.size > 100) {
      const oldest = this.activeSubagentsBySession.keys().next().value;
      if (oldest === undefined) break;
      this.activeSubagentsBySession.delete(oldest);
    }
  }

  private evictIfNeeded(): void {
    while (this.records.size >= MAX_TRACKED_MOCKUPS) {
      let victimId: string | undefined;
      let oldestNonActiveMs = Infinity;
      let oldestAnyId: string | undefined;
      let oldestAnyMs = Infinity;
      for (const [id, rec] of this.records.entries()) {
        const t = rec.activity.updatedAtMs;
        if (!rec.activity.active && t < oldestNonActiveMs) {
          oldestNonActiveMs = t;
          victimId = id;
        }
        if (t < oldestAnyMs) {
          oldestAnyMs = t;
          oldestAnyId = id;
        }
      }
      const toDelete = victimId ?? oldestAnyId;
      if (!toDelete) break;
      this.records.delete(toDelete);
    }
  }

  private getOrCreateInternal(
    entry: MockupEntry,
    nowMs: number,
  ): MockupActivityInternal {
    const existing = this.records.get(entry.id);
    if (existing) {
      existing.activity.slug = entry.slug;
      return existing;
    }
    this.evictIfNeeded();
    const activity: MockupAgentActivity = {
      mockupId: entry.id,
      slug: entry.slug,
      phase: "idle",
      active: false,
      agentId: "agent",
      agentLabel: "Agent",
      headline: "Idle",
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
      recentSteps: [],
    };
    const rec: MockupActivityInternal = {
      activity,
      binding: {
        agentId: "agent",
        agentLabel: "Agent",
      },
      lastFingerprint: computeActivityFingerprint(activity),
      ...(entry.is_stub !== undefined ? { wasStub: Boolean(entry.is_stub) } : {}),
    };
    this.records.set(entry.id, rec);
    return rec;
  }

  private commitFingerprint(rec: MockupActivityInternal): boolean {
    const nextFp = computeActivityFingerprint(rec.activity);
    if (nextFp === rec.lastFingerprint) {
      return false;
    }
    rec.lastFingerprint = nextFp;
    return true;
  }

  private applyBindingToActivity(
    rec: MockupActivityInternal,
    binding: Partial<MockupBinding>,
  ): void {
    if (binding.agentId && binding.agentId.trim()) {
      rec.binding.agentId = binding.agentId.trim();
      rec.activity.agentId = rec.binding.agentId;
    }
    if (binding.agentLabel && binding.agentLabel.trim()) {
      rec.binding.agentLabel = binding.agentLabel.trim();
      rec.activity.agentLabel = rec.binding.agentLabel;
    } else if (binding.agentId && binding.agentId.trim()) {
      const label = prettifyAgentLabel(binding.agentId.trim());
      rec.binding.agentLabel = label;
      rec.activity.agentLabel = label;
    }
    if (binding.sessionId !== undefined) {
      rec.binding.sessionId = binding.sessionId || undefined;
      if (rec.binding.sessionId) {
        rec.activity.sessionId = rec.binding.sessionId;
      } else {
        delete rec.activity.sessionId;
      }
    }
    if (binding.ide !== undefined) {
      rec.binding.ide = binding.ide;
      if (binding.ide) {
        rec.activity.ide = binding.ide;
      } else {
        delete rec.activity.ide;
      }
      if (isConcreteHostIde(binding.ide)) {
        rec.binding.autoAttributed = false;
      }
    }
    if (binding.autoAttributed !== undefined) {
      rec.binding.autoAttributed = isConcreteHostIde(rec.binding.ide)
        ? false
        : binding.autoAttributed;
    }
  }

  isActivityVisibleForIde(
    activity: MockupAgentActivity,
    ideFilter?: string,
    _autoAttributed?: boolean,
  ): boolean {
    const norm = ideFilter?.trim().toLowerCase();
    if (!norm || norm === "all") return true;
    const actIde = activity.ide?.trim().toLowerCase();
    if (!actIde || actIde === "mcp") return true;
    return actIde === norm;
  }

  getActivity(
    mockupId: string,
    ideFilter?: string,
  ): MockupAgentActivity | null {
    const rec = this.records.get(mockupId);
    if (!rec) return null;
    if (
      !this.isActivityVisibleForIde(
        rec.activity,
        ideFilter,
        rec.binding.autoAttributed,
      )
    ) {
      return null;
    }
    return cloneActivity(rec.activity);
  }

  recordPromptCreated(
    entry: MockupEntry,
    prompt: PendingHumanPrompt,
    opts?: { nowMs?: number; autoAttributed?: boolean },
  ): boolean {
    const nowMs = opts?.nowMs ?? Date.now();
    const rec = this.getOrCreateInternal(entry, nowMs);
    rec.lastPromptId = prompt.id;
    this.applyBindingToActivity(rec, {
      agentId: prompt.agentId || "agent",
      agentLabel: prompt.agentLabel || prettifyAgentLabel(prompt.agentId || "agent"),
      sessionId: prompt.sessionId,
      ide: prompt.ide,
      autoAttributed: opts?.autoAttributed,
    });
    const act = rec.activity;
    act.phase = "waiting";
    act.active = false;
    act.headline = "Waiting for your feedback";
    act.detail = prompt.title;
    act.startedAtMs = nowMs;
    act.updatedAtMs = nowMs;
    act.lastTrigger = "telemetry";
    act.isStale = false;
    act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
      id: `prompt-wait-${prompt.id}`,
      ts: toIsoUtc(nowMs / 1000),
      epochMs: nowMs,
      kind: "status",
      summary: `Waiting: ${prompt.title}`.slice(0, 120),
      status: "running",
    });
    return this.commitFingerprint(rec);
  }

  recordPromptAnswered(
    entry: MockupEntry,
    prompt: PendingHumanPrompt & { autoAttributed?: boolean },
    fallbackSession?: FallbackSessionHint | null,
    nowMs = Date.now(),
  ): boolean {
    const rec = this.getOrCreateInternal(entry, nowMs);
    if (rec.lastAnsweredPromptId === prompt.id && rec.activity.phase === "resumed") {
      return false;
    }
    rec.lastAnsweredPromptId = prompt.id;
    rec.lastPromptId = prompt.id;

    const useFallback =
      Boolean(fallbackSession?.sessionId) &&
      (Boolean(prompt.autoAttributed) ||
        Boolean(rec.binding.autoAttributed) ||
        isSyntheticSessionId(prompt.sessionId));

    const resolvedSessionId = useFallback
      ? fallbackSession!.sessionId
      : prompt.sessionId;
    const resolvedIde = useFallback
      ? (fallbackSession?.ide ?? prompt.ide)
      : prompt.ide;
    const resolvedAgentId =
      (useFallback ? fallbackSession?.agentId : undefined) ||
      prompt.agentId ||
      rec.binding.agentId ||
      "agent";
    const resolvedAgentLabel =
      (useFallback ? fallbackSession?.agentLabel : undefined) ||
      prompt.agentLabel ||
      prettifyAgentLabel(resolvedAgentId);

    this.applyBindingToActivity(rec, {
      agentId: resolvedAgentId,
      agentLabel: resolvedAgentLabel,
      sessionId: resolvedSessionId,
      ide: resolvedIde,
      autoAttributed: isConcreteHostIde(resolvedIde)
        ? false
        : Boolean(prompt.autoAttributed || rec.binding.autoAttributed),
    });

    const act = rec.activity;
    act.phase = "resumed";
    act.active = true;
    act.headline = "Resumed after your reply";
    delete act.detail;
    delete act.pendingReplyAtMs;
    act.unreadCount = 0;
    act.startedAtMs = nowMs;
    act.updatedAtMs = nowMs;
    act.lastTrigger = "prompt_answered";
    act.isStale = false;
    act.recentSteps = appendCappedStep(
      (act.recentSteps ?? []).map((s) =>
        s.id === `prompt-wait-${prompt.id}` ? { ...s, status: "ok" as const } : s,
      ),
      {
        id: `prompt-ans-${prompt.id}`,
        ts: toIsoUtc(nowMs / 1000),
        epochMs: nowMs,
        kind: "status",
        summary: "Resumed after your reply",
        status: "ok",
      },
    );
    return this.commitFingerprint(rec);
  }

  recordPromptClosed(
    entry: MockupEntry,
    prompt: PendingHumanPrompt,
    kind: "canceled" | "expired",
    nowMs = Date.now(),
  ): boolean {
    const rec = this.getOrCreateInternal(entry, nowMs);
    const act = rec.activity;
    if (act.phase !== "waiting" && rec.lastPromptId !== prompt.id) {
      return false;
    }
    act.phase = "idle";
    act.active = false;
    act.headline = kind === "expired" ? "Prompt expired" : "Prompt canceled";
    delete act.detail;
    act.updatedAtMs = nowMs;
    act.lastTrigger = "telemetry";
    act.isStale = false;
    act.recentSteps = (act.recentSteps ?? []).map((s) =>
      s.id === `prompt-wait-${prompt.id}`
        ? { ...s, status: "error" as const }
        : s,
    );
    return this.commitFingerprint(rec);
  }

  recordQueuedConsumed(
    entry: MockupEntry,
    info: {
      agentId?: string;
      agentLabel?: string;
      sessionId?: string;
      ide?: IdeSource;
      count: number;
    },
    nowMs = Date.now(),
  ): boolean {
    const rec = this.getOrCreateInternal(entry, nowMs);
    const agentId = info.agentId?.trim() || rec.binding.agentId || "agent";
    const agentLabel =
      info.agentLabel?.trim() ||
      (info.agentId?.trim()
        ? prettifyAgentLabel(info.agentId.trim())
        : rec.binding.agentLabel) ||
      prettifyAgentLabel(agentId);

    this.applyBindingToActivity(rec, {
      agentId,
      agentLabel,
      ...(info.sessionId !== undefined ? { sessionId: info.sessionId } : {}),
      ...(info.ide !== undefined ? { ide: info.ide } : {}),
      ...(isConcreteHostIde(info.ide) ? { autoAttributed: false } : {}),
    });

    const act = rec.activity;
    const count = Math.max(1, info.count);
    const stepSummary =
      count > 1 ? `Picked up ${count} queued notes` : "Picked up queued note";
    act.phase = "resumed";
    act.active = true;
    act.headline = "Picked up your feedback";
    act.detail = stepSummary;
    act.startedAtMs = nowMs;
    act.updatedAtMs = nowMs;
    act.lastTrigger = "queued_consumed";
    act.unreadCount = 0;
    delete act.pendingReplyAtMs;
    act.isStale = false;
    act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
      id: `queued-read-${nowMs}`,
      ts: toIsoUtc(nowMs / 1000),
      epochMs: nowMs,
      kind: "status",
      summary: stepSummary,
      status: "ok",
    });
    return this.commitFingerprint(rec);
  }

  recordHumanMessage(
    entry: MockupEntry,
    info: {
      targetAgentId?: string;
      targetAgentLabel?: string;
      sessionId?: string;
      ide?: IdeSource;
      unreadCount: number;
    },
    nowMs = Date.now(),
  ): boolean {
    const rec = this.getOrCreateInternal(entry, nowMs);
    const agentId =
      info.targetAgentId?.trim() || rec.binding.agentId || "agent";
    const agentLabel =
      info.targetAgentLabel?.trim() ||
      (info.targetAgentId?.trim()
        ? prettifyAgentLabel(info.targetAgentId.trim())
        : rec.binding.agentLabel) ||
      prettifyAgentLabel(agentId);

    this.applyBindingToActivity(rec, {
      agentId,
      agentLabel,
      ...(info.sessionId ? { sessionId: info.sessionId } : {}),
      ...(info.ide ? { ide: info.ide } : {}),
    });

    const act = rec.activity;
    const unread = Math.max(0, info.unreadCount);
    const noteText =
      unread > 1
        ? `${unread} notes queued while working`
        : "New note queued while working";

    act.pendingReplyAtMs = nowMs;
    act.unreadCount = unread;
    act.updatedAtMs = nowMs;
    act.lastTrigger = "human_message";
    act.isStale = false;

    if (act.active && (act.phase === "resumed" || act.phase === "thinking" || act.phase === "working")) {
      act.detail = noteText;
    } else {
      act.phase = "queued";
      act.active = false;
      act.headline =
        unread > 1
          ? `${unread} notes queued for agent`
          : "Note queued for agent";
      act.detail = "Will be delivered on next agent check";
      act.startedAtMs = nowMs;
    }
    return this.commitFingerprint(rec);
  }

  recordStubCreated(
    entry: MockupEntry,
    opts?: {
      agentId?: string;
      agentLabel?: string;
      sessionId?: string;
      ide?: IdeSource;
      title?: string;
      nowMs?: number;
    },
  ): boolean {
    const nowMs = opts?.nowMs ?? Date.now();
    const rec = this.getOrCreateInternal(entry, nowMs);
    rec.wasStub = true;
    const agentId =
      opts?.agentId?.trim() ||
      (rec.binding.agentId !== "agent" ? rec.binding.agentId : "agent");
    const agentLabel =
      opts?.agentLabel?.trim() ||
      (opts?.agentId?.trim()
        ? prettifyAgentLabel(opts.agentId.trim())
        : rec.binding.agentLabel) ||
      prettifyAgentLabel(agentId);

    this.applyBindingToActivity(rec, {
      agentId,
      agentLabel,
      ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts?.ide !== undefined ? { ide: opts.ide } : {}),
      autoAttributed: false,
    });

    const act = rec.activity;
    act.phase = "working";
    act.active = true;
    act.headline = "Drafting initial mockup…";
    act.detail = opts?.title?.trim() || entry.slug;
    act.startedAtMs = nowMs;
    act.updatedAtMs = nowMs;
    act.assetUpdatedAtMs = nowMs;
    act.lastTrigger = "file_activity";
    act.isStale = false;
    act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
      id: `stub-create-${nowMs}`,
      ts: toIsoUtc(nowMs / 1000),
      epochMs: nowMs,
      kind: "asset",
      summary: "Created draft stub",
      status: "ok",
    });
    return this.commitFingerprint(rec);
  }

  recordStubDetected(entry: MockupEntry, nowMs = Date.now()): boolean {
    const existing = this.records.get(entry.id);
    if (existing) {
      existing.wasStub = true;
      if (
        existing.activity.active ||
        existing.activity.phase === "waiting" ||
        existing.activity.phase === "queued" ||
        (existing.activity.recentSteps?.length ?? 0) > 0
      ) {
        return false;
      }
    }
    const rec = this.getOrCreateInternal(entry, nowMs);
    rec.wasStub = true;
    const act = rec.activity;
    act.phase = "working";
    act.active = true;
    act.headline = "Drafting initial mockup…";
    act.detail = entry.slug;
    act.startedAtMs = nowMs;
    act.updatedAtMs = nowMs;
    act.assetUpdatedAtMs = nowMs;
    act.lastTrigger = "file_activity";
    act.isStale = false;
    act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
      id: `stub-detect-${nowMs}`,
      ts: toIsoUtc(nowMs / 1000),
      epochMs: nowMs,
      kind: "asset",
      summary: "Created draft stub",
      status: "ok",
    });
    return this.commitFingerprint(rec);
  }

  recordAssetUpdated(
    entry: MockupEntry,
    filename?: string,
    nowMs = Date.now(),
    opts?: { prevWasStub?: boolean },
  ): boolean {
    const rec = this.getOrCreateInternal(entry, nowMs);
    const act = rec.activity;
    const prevWasStub = opts?.prevWasStub ?? rec.wasStub ?? false;
    const isNowStub = Boolean(entry.is_stub);
    const transitionedFromStub = prevWasStub && !isNowStub;
    rec.wasStub = isNowStub;

    const stepSummary = transitionedFromStub
      ? "Updated mockup preview"
      : filename
        ? `Updated ${filename}`
        : "Updated mockup preview";

    act.assetUpdatedAtMs = nowMs;
    act.updatedAtMs = nowMs;
    act.isStale = false;
    act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
      id: `asset-${nowMs}-${filename ?? "preview"}`,
      ts: toIsoUtc(nowMs / 1000),
      epochMs: nowMs,
      kind: "asset",
      summary: stepSummary,
      status: "ok",
    });

    if (transitionedFromStub) {
      if (!act.active && act.phase !== "waiting") {
        act.phase = "updated";
        act.active = false;
        act.headline = "Updated mockup preview";
        act.detail = "Mockup draft ready";
        act.lastTrigger = "file_activity";
        if (!act.startedAtMs) {
          act.startedAtMs = nowMs;
        }
      } else if (act.active) {
        if (act.headline === "Drafting initial mockup…") {
          act.headline = "Updated mockup preview";
        }
        act.detail = "Mockup draft ready";
      }
    } else if (!act.active && act.phase !== "waiting") {
      act.phase = "updated";
      act.active = false;
      act.headline = "Updated mockup preview";
      delete act.detail;
      act.lastTrigger = "file_activity";
      if (!act.startedAtMs) {
        act.startedAtMs = nowMs;
      }
    }
    return this.commitFingerprint(rec);
  }

  recordAssetChanged(
    entry: MockupEntry,
    nowMs = Date.now(),
    opts?: { filename?: string; prevWasStub?: boolean },
  ): boolean {
    return this.recordAssetUpdated(entry, opts?.filename, nowMs, {
      prevWasStub: opts?.prevWasStub,
    });
  }

  private trackSubagentLifecycle(ev: EnrichedEvent): void {
    if (!ev.sessionId) return;
    if (ev.kind === "subagent_spawn") {
      const childId = ev.targetAgentId?.trim();
      if (childId && childId !== "root") {
        let set = this.activeSubagentsBySession.get(ev.sessionId);
        if (!set) {
          while (this.activeSubagentsBySession.size >= 100) {
            const oldest = this.activeSubagentsBySession.keys().next().value;
            if (oldest === undefined) break;
            this.activeSubagentsBySession.delete(oldest);
          }
          set = new Set<string>();
          this.activeSubagentsBySession.set(ev.sessionId, set);
        }
        set.add(childId.toLowerCase());
      }
      return;
    }
    if (ev.kind === "subagent_done") {
      const set = this.activeSubagentsBySession.get(ev.sessionId);
      if (set) {
        if (ev.agentId) set.delete(ev.agentId.toLowerCase());
        if (ev.targetAgentId) set.delete(ev.targetAgentId.toLowerCase());
        if (set.size === 0) {
          this.activeSubagentsBySession.delete(ev.sessionId);
        }
      }
      return;
    }
    if (ev.agentId && ev.agentId !== "root" && (ev.kind === "tool_start" || ev.kind === "thinking_start")) {
      let set = this.activeSubagentsBySession.get(ev.sessionId);
      if (!set) {
        while (this.activeSubagentsBySession.size >= 100) {
          const oldest = this.activeSubagentsBySession.keys().next().value;
          if (oldest === undefined) break;
          this.activeSubagentsBySession.delete(oldest);
        }
        set = new Set<string>();
        this.activeSubagentsBySession.set(ev.sessionId, set);
      }
      set.add(ev.agentId.toLowerCase());
    }
  }

  ingestEvents(
    events: ReadonlyArray<EnrichedEvent>,
    entries: ReadonlyArray<MockupEntry>,
    nowMs = Date.now(),
  ): string[] {
    if (events.length === 0 || entries.length === 0) return [];
    const changedIds = new Set<string>();
    const entryById = new Map(entries.map((e) => [e.id, e]));

    for (const ev of events) {
      this.trackSubagentLifecycle(ev);
      if (ev.isSelfDaemon) continue;
      // PromptBridge / host ask_human synthetic events are handled via recordPromptCreated / recordPromptAnswered
      if (isAskHumanToolName(ev.toolName) || ev.payload?.promptId !== undefined) {
        continue;
      }

      const evAgent = (ev.agentId || "root").trim();
      const evAgentLow = evAgent.toLowerCase();
      const evTargetLow = ev.targetAgentId?.trim().toLowerCase();
      const isSubagentLifecycle =
        ev.kind === "subagent_done" || ev.kind === "subagent_spawn";
      const subjectAgent =
        isSubagentLifecycle && ev.targetAgentId?.trim()
          ? ev.targetAgentId.trim()
          : evAgent;
      const subjectLabel =
        isSubagentLifecycle && ev.targetAgentId?.trim()
          ? typeof ev.payload?.agentLabel === "string"
            ? ev.payload.agentLabel
            : undefined
          : ev.agentLabel;
      const matchedEntryIds = new Set<string>();

      // 1. Bound session + agent match
      for (const [id, rec] of this.records.entries()) {
        if (!entryById.has(id)) continue;
        const b = rec.binding;
        if (!b.sessionId || b.sessionId !== ev.sessionId) continue;
        const bAgentLow = b.agentId.toLowerCase();
        if (
          bAgentLow === "agent" ||
          bAgentLow === evAgentLow ||
          (isSubagentLifecycle &&
            evTargetLow !== undefined &&
            bAgentLow === evTargetLow) ||
          agentNodesMatchBinding(b, { id: subjectAgent, label: subjectLabel })
        ) {
          matchedEntryIds.add(id);
        }
      }

      // 2. Cold-start (or cross-agent) raw tool argument path match
      for (const entry of entries) {
        if (matchedEntryIds.has(entry.id)) continue;
        if (eventTouchesMockupEntry(ev, entry)) {
          matchedEntryIds.add(entry.id);
        }
      }

      for (const id of matchedEntryIds) {
        const entry = entryById.get(id);
        if (!entry) continue;
        const rec = this.getOrCreateInternal(entry, nowMs);
        const act = rec.activity;

        // Bind session & agent on cold-start or placeholder binding
        if (
          !rec.binding.sessionId ||
          isSyntheticSessionId(rec.binding.sessionId) ||
          rec.binding.agentId === "agent"
        ) {
          this.applyBindingToActivity(rec, {
            agentId: subjectAgent,
            agentLabel: subjectLabel || prettifyAgentLabel(subjectAgent),
            sessionId: ev.sessionId,
            ide: ev.ide,
            ...(isConcreteHostIde(ev.ide) ? { autoAttributed: false } : {}),
          });
        } else if (
          isConcreteHostIde(ev.ide) &&
          (!rec.binding.ide ||
            rec.binding.ide === "mcp" ||
            rec.binding.autoAttributed)
        ) {
          this.applyBindingToActivity(rec, {
            ide: ev.ide,
            autoAttributed: false,
          });
        }

        const stepEpochMs =
          ev.epoch > 0 ? Math.round(ev.epoch * 1000) : nowMs;
        const stepId = ev.toolCallId || ev.id;

        if (ev.kind === "tool_start") {
          const wasActive = act.active;
          act.phase = "working";
          act.active = true;
          act.headline = summarizeWorkingHeadline(ev);
          if (!wasActive) {
            act.startedAtMs = nowMs;
          }
          act.updatedAtMs = nowMs;
          act.lastTrigger = "telemetry";
          act.isStale = false;
          act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
            id: stepId,
            ts: ev.ts || toIsoUtc(nowMs / 1000),
            epochMs: stepEpochMs,
            kind: "tool",
            ...(ev.toolName ? { toolName: ev.toolName } : {}),
            summary: buildStepSummaryFromEvent(ev),
            status: "running",
          });
        } else if (ev.kind === "tool_end") {
          const steps = [...(act.recentSteps ?? [])];
          const isErr =
            Boolean(ev.isError) ||
            ev.status === "error" ||
            ev.status === "denied";
          const nextStatus: "ok" | "error" = isErr ? "error" : "ok";
          let idx = ev.toolCallId
            ? steps.findIndex((s) => s.id === ev.toolCallId)
            : -1;
          if (idx < 0 && ev.toolName) {
            for (let i = steps.length - 1; i >= 0; i--) {
              if (
                steps[i]!.toolName === ev.toolName &&
                steps[i]!.status === "running"
              ) {
                idx = i;
                break;
              }
            }
          }
          if (idx >= 0) {
            steps[idx] = {
              ...steps[idx]!,
              status: nextStatus,
              ...(ev.summary?.trim() ? { summary: ev.summary.trim() } : {}),
            };
            act.recentSteps = steps;
          } else {
            act.recentSteps = appendCappedStep(steps, {
              id: stepId,
              ts: ev.ts || toIsoUtc(nowMs / 1000),
              epochMs: stepEpochMs,
              kind: "tool",
              ...(ev.toolName ? { toolName: ev.toolName } : {}),
              summary: buildStepSummaryFromEvent(ev),
              status: nextStatus,
            });
          }
          act.updatedAtMs = nowMs;
          act.lastTrigger = "telemetry";
          act.isStale = false;
        } else if (ev.kind === "thinking_start") {
          if (act.phase !== "waiting") {
            const wasActive = act.active;
            act.phase = "thinking";
            act.active = true;
            act.headline = "Thinking…";
            if (!wasActive) act.startedAtMs = nowMs;
            act.updatedAtMs = nowMs;
            act.lastTrigger = "telemetry";
            act.isStale = false;
            act.recentSteps = appendCappedStep(act.recentSteps ?? [], {
              id: stepId,
              ts: ev.ts || toIsoUtc(nowMs / 1000),
              epochMs: stepEpochMs,
              kind: "thought",
              summary: ev.summary?.trim() || "Thinking…",
              status: "ok",
            });
          }
        } else if (ev.kind === "subagent_done") {
          // ONLY complete for bound subagent (not root)
          const boundLow = rec.binding.agentId.toLowerCase();
          const targetLow = ev.targetAgentId?.trim().toLowerCase();
          if (
            boundLow !== "root" &&
            boundLow !== "agent" &&
            (boundLow === evAgentLow ||
              (targetLow !== undefined && boundLow === targetLow) ||
              agentNodesMatchBinding(rec.binding, {
                id: subjectAgent,
                label: subjectLabel,
              }))
          ) {
            this.markCompleted(act, nowMs);
          }
        } else if (ev.kind === "assistant_turn_end") {
          // ONLY complete for bound root when no active child subagents remain
          const activeKids =
            this.activeSubagentsBySession.get(ev.sessionId)?.size ?? 0;
          if (
            (rec.binding.agentId.toLowerCase() === "root" ||
              rec.binding.agentId.toLowerCase() === "agent") &&
            activeKids === 0
          ) {
            this.markCompleted(act, nowMs);
          }
        }

        if (this.commitFingerprint(rec)) {
          changedIds.add(id);
        }
      }
    }

    this.pruneStaleAndIdle(nowMs);
    return [...changedIds];
  }

  private markCompleted(act: MockupAgentActivity, nowMs: number): void {
    act.phase = "completed";
    act.active = false;
    act.headline =
      act.assetUpdatedAtMs !== undefined && act.assetUpdatedAtMs >= act.startedAtMs
        ? "Updated mockup · Ready for review"
        : "Finished turn";
    delete act.detail;
    act.updatedAtMs = nowMs;
    act.lastTrigger = "telemetry";
    act.isStale = false;
    if (act.recentSteps && act.recentSteps.length > 0) {
      act.recentSteps = act.recentSteps.map((s) =>
        s.status === "running" ? { ...s, status: "ok" as const } : s,
      );
    }
  }

  reconcileFromSnapshots(
    entries: ReadonlyArray<MockupEntry>,
    snapshots: ReadonlyArray<RichSessionSnapshot>,
    nowMs = Date.now(),
  ): string[] {
    if (entries.length === 0 || snapshots.length === 0) return [];
    const changedIds: string[] = [];
    const snapById = new Map(snapshots.map((s) => [s.sessionId, s]));

    for (const entry of entries) {
      const existingRec = this.records.get(entry.id);
      let matchedSnap: RichSessionSnapshot | undefined;
      let matchedNode: RichAgentNode | undefined;

      if (
        existingRec?.binding.sessionId &&
        !isSyntheticSessionId(existingRec.binding.sessionId)
      ) {
        matchedSnap = snapById.get(existingRec.binding.sessionId);
        if (matchedSnap) {
          const targetIdLow = existingRec.binding.agentId.toLowerCase();
          if (targetIdLow && targetIdLow !== "agent") {
            matchedNode =
              matchedSnap.agents.find(
                (a) => a.id.toLowerCase() === targetIdLow,
              ) ??
              matchedSnap.agents.find((a) =>
                agentNodesMatchBinding(existingRec.binding, {
                  id: a.id,
                  label: a.label,
                  role: a.role,
                }),
              );
          }
          if (!matchedNode) {
            // Check if any event in this snapshot touched this mockup
            for (let i = matchedSnap.events.length - 1; i >= 0; i--) {
              const ev = matchedSnap.events[i]!;
              if (eventTouchesMockupEntry(ev, entry)) {
                const evAid = (ev.agentId || "root").trim();
                matchedNode =
                  matchedSnap.agents.find(
                    (a) => a.id.toLowerCase() === evAid.toLowerCase(),
                  ) ??
                  matchedSnap.agents.find((a) =>
                    agentNodesMatchBinding(
                      { agentId: evAid, agentLabel: ev.agentLabel },
                      { id: a.id, label: a.label, role: a.role },
                    ),
                  );
                if (matchedNode) break;
              }
            }
          }
          if (!matchedNode && matchedSnap.agents.length === 1) {
            matchedNode = matchedSnap.agents[0];
          }
        }
      }

      // Cold-start snapshot correlation by tool-path match or pending prompt for this mockup
      if (!matchedNode) {
        for (const snap of snapshots) {
          if (entry.scan_root && snap.workspacePath) {
            const wsOk =
              pathMatchesRoot(snap.workspacePath, entry.scan_root) ||
              pathMatchesRoot(entry.scan_root, snap.workspacePath);
            if (!wsOk) continue;
          }
          const pendingForEntry = snap.pendingPrompts?.find(
            (p) =>
              p.status === "pending" &&
              ((p.mockupId && p.mockupId.toLowerCase() === entry.id.toLowerCase()) ||
                (p.mockupSlug &&
                  p.mockupSlug.toLowerCase() === entry.slug.toLowerCase())),
          );
          if (pendingForEntry) {
            matchedSnap = snap;
            matchedNode =
              snap.agents.find(
                (a) =>
                  a.id.toLowerCase() === pendingForEntry.agentId.toLowerCase(),
              ) ??
              snap.agents.find((a) =>
                agentNodesMatchBinding(
                  {
                    agentId: pendingForEntry.agentId,
                    agentLabel: pendingForEntry.agentLabel,
                  },
                  { id: a.id, label: a.label, role: a.role },
                ),
              ) ??
              (snap.agents.length === 1 ? snap.agents[0] : undefined);
            if (matchedNode) break;
          }
          for (let i = snap.events.length - 1; i >= 0; i--) {
            const ev = snap.events[i]!;
            if (eventTouchesMockupEntry(ev, entry)) {
              matchedSnap = snap;
              const evAid = (ev.agentId || "root").trim();
              matchedNode =
                snap.agents.find(
                  (a) => a.id.toLowerCase() === evAid.toLowerCase(),
                ) ??
                snap.agents.find((a) =>
                  agentNodesMatchBinding(
                    { agentId: evAid, agentLabel: ev.agentLabel },
                    { id: a.id, label: a.label, role: a.role },
                  ),
                ) ??
                (snap.agents.length === 1 ? snap.agents[0] : undefined);
              if (matchedNode) break;
            }
          }
          if (matchedNode) break;
        }
      }

      if (!matchedSnap || !matchedNode) continue;

      // When bound to "root" and root is not directly working/prompting, delegate to an active child subagent
      let isDelegatedChild = false;
      if (
        (matchedNode.id.toLowerCase() === "root" || matchedNode.isRoot) &&
        matchedNode.status !== "WORKING" &&
        matchedNode.status !== "THINKING" &&
        !matchedNode.pendingPrompt
      ) {
        const activeChildren = matchedSnap.agents.filter(
          (a) =>
            !a.isRoot &&
            a.id.toLowerCase() !== "root" &&
            a.nodeType === "agent" &&
            (a.status === "WORKING" ||
              a.status === "THINKING" ||
              a.status === "WAITING"),
        );
        if (activeChildren.length > 0) {
          let delegated: RichAgentNode | undefined;
          for (const child of activeChildren) {
            const p = child.pendingPrompt;
            if (
              p &&
              ((p.mockupId && p.mockupId.toLowerCase() === entry.id.toLowerCase()) ||
                (p.mockupSlug &&
                  p.mockupSlug.toLowerCase() === entry.slug.toLowerCase()))
            ) {
              delegated = child;
              break;
            }
          }
          if (!delegated) {
            for (let i = matchedSnap.events.length - 1; i >= 0; i--) {
              const ev = matchedSnap.events[i]!;
              const cid = (ev.agentId || "").trim();
              if (!cid || cid.toLowerCase() === "root") continue;
              const child = activeChildren.find(
                (a) =>
                  a.id.toLowerCase() === cid.toLowerCase() ||
                  agentNodesMatchBinding(
                    { agentId: cid, agentLabel: ev.agentLabel },
                    { id: a.id, label: a.label, role: a.role },
                  ),
              );
              if (child && eventTouchesMockupEntry(ev, entry)) {
                delegated = child;
                break;
              }
            }
          }
          if (!delegated && activeChildren.length === 1) {
            delegated = activeChildren[0];
          }
          if (delegated) {
            matchedNode = delegated;
            isDelegatedChild = true;
          }
        }
      }

      const rec = this.getOrCreateInternal(entry, nowMs);
      const act = rec.activity;

      // Update binding if cold-start or placeholder
      if (
        !rec.binding.sessionId ||
        isSyntheticSessionId(rec.binding.sessionId) ||
        rec.binding.agentId === "agent"
      ) {
        this.applyBindingToActivity(rec, {
          agentId: matchedNode.id,
          agentLabel: matchedNode.label || prettifyAgentLabel(matchedNode.id),
          sessionId: matchedSnap.sessionId,
          ide: matchedSnap.ide,
          ...(isConcreteHostIde(matchedSnap.ide)
            ? { autoAttributed: false }
            : {}),
        });
      } else if (
        isConcreteHostIde(matchedSnap.ide) &&
        (!rec.binding.ide ||
          rec.binding.ide === "mcp" ||
          rec.binding.autoAttributed)
      ) {
        this.applyBindingToActivity(rec, {
          ide: matchedSnap.ide,
          autoAttributed: false,
        });
      }

      const nodeLastMs =
        parseEpochMs(matchedNode.lastEventAt) ??
        (matchedSnap.events.length > 0
          ? Math.round(
              matchedSnap.events[matchedSnap.events.length - 1]!.epoch * 1000,
            )
          : 0);

      // Guard against stale historical snapshots overwriting fresh queued/updated/resumed state
      const isHistoricalStatus =
        matchedNode.status === "DONE" ||
        matchedNode.status === "WAITING" ||
        matchedNode.status === "BLOCKED";
      const isActiveNodeStatus =
        matchedNode.status === "WORKING" || matchedNode.status === "THINKING";

      if (act.phase === "queued") {
        const queuedRefMs = Math.max(act.updatedAtMs, act.pendingReplyAtMs ?? 0);
        if (
          isHistoricalStatus &&
          ((act.unreadCount ?? 0) > 0 ||
            nodeLastMs === 0 ||
            nodeLastMs <= queuedRefMs)
        ) {
          continue;
        }
        if (isActiveNodeStatus && nodeLastMs > 0 && nodeLastMs <= queuedRefMs) {
          continue;
        }
      } else if (act.phase === "updated") {
        if (
          isHistoricalStatus &&
          (nodeLastMs === 0 || nodeLastMs <= act.updatedAtMs)
        ) {
          continue;
        }
        if (
          isActiveNodeStatus &&
          nodeLastMs > 0 &&
          nodeLastMs <= act.updatedAtMs
        ) {
          continue;
        }
      } else if (act.phase === "resumed") {
        if (
          isHistoricalStatus &&
          (nodeLastMs === 0 || nodeLastMs <= act.startedAtMs)
        ) {
          continue;
        }
        if (
          isActiveNodeStatus &&
          nodeLastMs > 0 &&
          nodeLastMs <= act.startedAtMs
        ) {
          continue;
        }
      }

      const nextPhase = this.mapNodeStatusToPhase(
        matchedNode,
        matchedSnap,
        entry,
      );
      if (!nextPhase) continue;

      if (isDelegatedChild) {
        act.agentId = matchedNode.id;
        act.agentLabel = matchedNode.label || prettifyAgentLabel(matchedNode.id);
      } else {
        act.agentId = rec.binding.agentId;
        act.agentLabel = rec.binding.agentLabel;
      }

      const prevPhase = act.phase;
      const prevUpdated = act.updatedAtMs;
      const isActivePhase = nextPhase === "working" || nextPhase === "thinking";
      if (!act.active && isActivePhase) {
        act.startedAtMs = nowMs;
      }

      act.phase = nextPhase;
      act.active = isActivePhase;
      act.isStale = false;
      act.lastTrigger = "telemetry";

      const effectiveActivityMs =
        nodeLastMs > 0 ? nodeLastMs : prevPhase !== nextPhase ? nowMs : prevUpdated;

      if (nextPhase === "working") {
        act.headline = matchedNode.activeTool
          ? `Running ${matchedNode.activeTool}`
          : matchedNode.action?.trim() || "Working on mockup";
        act.updatedAtMs = Math.max(prevUpdated, effectiveActivityMs);
      } else if (nextPhase === "thinking") {
        const thinkingSince =
          parseEpochMs(matchedNode.thinkingSince) ??
          (nodeLastMs > 0 ? nodeLastMs : act.startedAtMs);
        act.headline =
          nowMs - thinkingSince >= THINKING_SLOW_MS
            ? "Still thinking…"
            : "Thinking…";
        act.updatedAtMs = Math.max(prevUpdated, effectiveActivityMs);
      } else if (nextPhase === "blocked") {
        act.headline =
          isToolApprovalWaiting(matchedNode, matchedSnap) ||
          matchedNode.pendingPrompt?.kind === "approval"
            ? "Waiting for tool approval"
            : matchedNode.action?.trim() || "Blocked";
        act.updatedAtMs = Math.max(prevUpdated, effectiveActivityMs);
      } else if (nextPhase === "waiting") {
        act.headline = "Waiting for your feedback";
        if (matchedNode.pendingPrompt?.title) {
          act.detail = matchedNode.pendingPrompt.title;
        }
        act.updatedAtMs = Math.max(prevUpdated, effectiveActivityMs);
      } else if (nextPhase === "completed") {
        this.markCompleted(act, nowMs);
      }

      // Sync recentActions from snapshot without overwriting asset steps
      if (matchedNode.recentActions && matchedNode.recentActions.length > 0) {
        let steps = [...(act.recentSteps ?? [])];
        for (const ra of matchedNode.recentActions.slice(-4)) {
          const stepId = `snap-${matchedNode.id}-${ra.ts}-${ra.tool}`;
          steps = appendCappedStep(steps, {
            id: stepId,
            ts: ra.ts || toIsoUtc(nowMs / 1000),
            epochMs: parseEpochMs(ra.ts) ?? nowMs,
            kind: "tool",
            ...(ra.tool ? { toolName: ra.tool } : {}),
            summary: ra.text || ra.tool || "Tool step",
            status: nextPhase === "working" && ra.tool === matchedNode.activeTool ? "running" : "ok",
          });
        }
        act.recentSteps = steps;
      }

      if (this.commitFingerprint(rec)) {
        changedIds.push(entry.id);
      }
    }

    this.pruneStaleAndIdle(nowMs);
    return changedIds;
  }

  private mapNodeStatusToPhase(
    node: RichAgentNode,
    snap: RichSessionSnapshot,
    entry: MockupEntry,
  ): MockupActivityPhase | null {
    switch (node.status) {
      case "WORKING":
        return "working";
      case "THINKING":
        return "thinking";
      case "BLOCKED":
        return "blocked";
      case "WAITING": {
        if (
          isToolApprovalWaiting(node, snap) ||
          node.pendingPrompt?.kind === "approval"
        ) {
          return "blocked";
        }
        const promptMockupId = node.pendingPrompt?.mockupId;
        const promptMockupSlug = node.pendingPrompt?.mockupSlug;
        if (promptMockupId || promptMockupSlug) {
          const matchesId =
            promptMockupId?.toLowerCase() === entry.id.toLowerCase();
          const matchesSlug =
            promptMockupSlug?.toLowerCase() === entry.slug.toLowerCase();
          if (!matchesId && !matchesSlug) return null;
          return "waiting";
        }
        const snapPrompt = snap.pendingPrompts?.find(
          (p) =>
            p.status === "pending" &&
            ((p.mockupId && p.mockupId.toLowerCase() === entry.id.toLowerCase()) ||
              (p.mockupSlug &&
                p.mockupSlug.toLowerCase() === entry.slug.toLowerCase())),
        );
        if (snapPrompt) return "waiting";
        if (node.pendingPrompt) {
          const anyOtherMockupPrompt = snap.pendingPrompts?.some(
            (p) =>
              p.status === "pending" &&
              Boolean(p.mockupId || p.mockupSlug) &&
              p.mockupId?.toLowerCase() !== entry.id.toLowerCase() &&
              p.mockupSlug?.toLowerCase() !== entry.slug.toLowerCase(),
          );
          return anyOtherMockupPrompt ? null : "waiting";
        }
        // Do not falsely show "Waiting for your feedback" on generic 12s inactivity WAITING when pendingPrompt == null
        return null;
      }
      case "DONE":
        return "completed";
      default:
        return null;
    }
  }

  checkStale(nowMs = Date.now()): string[] {
    const changedIds: string[] = [];
    for (const [id, rec] of this.records.entries()) {
      const act = rec.activity;
      if (
        !act.active ||
        (act.phase !== "resumed" &&
          act.phase !== "thinking" &&
          act.phase !== "working")
      ) {
        continue;
      }
      const lastActivityMs = Math.max(
        act.updatedAtMs,
        act.assetUpdatedAtMs ?? 0,
      );
      if (nowMs - lastActivityMs >= STALE_WORK_MS) {
        act.phase = "stale";
        act.active = false;
        act.isStale = true;
        act.headline = "No recent agent activity";
        act.updatedAtMs = nowMs;
        if (this.commitFingerprint(rec)) {
          changedIds.push(id);
        }
      }
    }
    this.pruneStaleAndIdle(nowMs);
    return changedIds;
  }
}
