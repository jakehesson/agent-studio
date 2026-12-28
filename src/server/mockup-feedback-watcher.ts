import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  deriveMockupSlug,
  type MockupChatMessage,
  type MockupFeedbackEvent,
  type MockupFeedbackTrigger,
} from "../schema/mockup-chat.js";
import type { IdeSource, PendingHumanPrompt } from "../schema/telemetry.js";
import { pathMatchesRoot } from "../telemetry/adapters/project-match.js";
import { cleanHumanSummary, toIsoUtc } from "../telemetry/types.js";
import {
  assertMockupDirSafe,
  MOCKUP_FEEDBACK_FILENAME,
  readMockupChatSummary,
} from "./mockup-chat.js";
import { assertContainedRegularEntry, type MockupEntry } from "./mockups.js";

export const MAX_FEEDBACK_WATCH_HTTP_WAIT_MS = 30_000;
export const DEFAULT_FEEDBACK_WATCH_TTL_MS = 600_000;
export const MAX_FEEDBACK_WATCH_TTL_MS = 1_800_000;
export const MAX_CURSOR_SEEN_KEYS = 64;
export const SELF_WRITE_DEDUPE_TTL_MS = 5_000;
export const WATCH_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

const CURSOR_PREFIX = "mw_";
const MAX_BUFFERED_EVENTS_PER_WATCH = 40;
const MAX_WATCH_RECORDS = 128;

export interface ParsedWatchCursor {
  v: 1;
  sinceEpochMs: number;
  seenKeys: string[];
}

export type ParseWatchCursorResult =
  | { ok: true; cursor: ParsedWatchCursor }
  | { ok: false; error: string };

export interface WatchedMockupSummary {
  id: string;
  slug: string;
  unreadCount: number;
}

export interface MockupFeedbackWatchResponse {
  ok: true;
  status: "feedback_ready" | "pending" | "expired" | "canceled";
  watchId: string;
  cursor: string;
  expiresAt: string;
  events: MockupFeedbackEvent[];
  watchedMockups: WatchedMockupSummary[];
  recommendedAction: "dispatch_ux_designer" | "reattach_watch" | "complete";
}

export interface WatchScopeInput {
  watchId?: string;
  mockupId?: string;
  mockupSlug?: string;
  project?: string;
  workspace?: string;
  ide?: IdeSource;
  sinceEpochMs?: number;
  cursor?: string;
  timeoutSeconds: number;
  waitSeconds: number;
  waitMs?: number;
  autoMarkRead: boolean;
  agentId: string;
  agentLabel: string;
  sessionId?: string;
}

interface WatchSessionRecord {
  watchId: string;
  createdAtMs: number;
  expiresAtMs: number;
  mockupId?: string;
  mockupSlug?: string;
  project?: string;
  workspace?: string;
  ide?: IdeSource;
  agentId: string;
  agentLabel: string;
  sessionId?: string;
  autoMarkRead: boolean;
  sinceEpochMs: number;
  seenKeys: string[];
  bufferedEvents: Array<{
    event: MockupFeedbackEvent;
    eventKey: string;
    workspacePath?: string;
    absDir?: string;
  }>;
  canceled?: boolean;
}

interface WaiterEntry {
  id: string;
  watchId: string;
  scope: WatchSessionRecord;
  wake: () => void;
}

interface SelfWriteDedupeEntry {
  mockupId: string;
  promptId?: string;
  feedbackMtimeMs?: number;
  recordedAtMs: number;
  expiresAtMs: number;
  consumed: boolean;
}

export function encodeWatchCursor(cursor: ParsedWatchCursor): string {
  const normalized: ParsedWatchCursor = {
    v: 1,
    sinceEpochMs: Math.max(0, Math.round(cursor.sinceEpochMs)),
    seenKeys: cursor.seenKeys.slice(-MAX_CURSOR_SEEN_KEYS),
  };
  const json = JSON.stringify(normalized);
  return `${CURSOR_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
}

export function parseWatchCursor(
  rawCursor: string | undefined,
  fallbackSinceEpochMs?: number,
): ParseWatchCursorResult {
  if (!rawCursor || !rawCursor.trim()) {
    const since =
      fallbackSinceEpochMs !== undefined &&
      Number.isFinite(fallbackSinceEpochMs) &&
      fallbackSinceEpochMs >= 0
        ? Math.round(fallbackSinceEpochMs)
        : Date.now();
    return {
      ok: true,
      cursor: { v: 1, sinceEpochMs: since, seenKeys: [] },
    };
  }

  const trimmed = rawCursor.trim();
  if (!trimmed.startsWith(CURSOR_PREFIX)) {
    return { ok: false, error: "Invalid watch cursor prefix" };
  }
  const encoded = trimmed.slice(CURSOR_PREFIX.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return { ok: false, error: "Malformed watch cursor encoding" };
  }

  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Malformed watch cursor payload" };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) {
      return { ok: false, error: "Unsupported watch cursor version" };
    }
    if (
      typeof obj.sinceEpochMs !== "number" ||
      !Number.isFinite(obj.sinceEpochMs) ||
      obj.sinceEpochMs < 0
    ) {
      return { ok: false, error: "Invalid watch cursor timestamp" };
    }
    if (
      !Array.isArray(obj.seenKeys) ||
      !obj.seenKeys.every((k) => typeof k === "string" && k.length <= 256)
    ) {
      return { ok: false, error: "Invalid watch cursor seenKeys" };
    }
    return {
      ok: true,
      cursor: {
        v: 1,
        sinceEpochMs: Math.round(obj.sinceEpochMs),
        seenKeys: (obj.seenKeys as string[]).slice(-MAX_CURSOR_SEEN_KEYS),
      },
    };
  } catch {
    return { ok: false, error: "Unreadable watch cursor" };
  }
}

export function isApprovalOnlyAnswer(answerText: string): boolean {
  const normalized = answerText.trim().replace(/\s+/g, " ");
  if (!normalized) return false;
  return /^(?:approve|approved|lgtm|looks good|looks great|ship it|accept|accepted|yes|ok|okay|go ahead)[.!]?$/i.test(
    normalized,
  );
}

export function buildRelativeFeedbackPath(
  entry: MockupEntry,
  workspaceRoot?: string,
): string {
  const fbAbs = path.join(entry.abs_dir, MOCKUP_FEEDBACK_FILENAME);
  const baseRoot = workspaceRoot?.trim() || entry.scan_root;
  if (baseRoot) {
    const rel = path.relative(path.resolve(baseRoot), path.resolve(fbAbs));
    const posixRel = rel.replace(/\\/g, "/");
    if (
      posixRel &&
      !posixRel.startsWith("..") &&
      !path.posix.isAbsolute(posixRel) &&
      !/^[A-Za-z]:\//.test(posixRel)
    ) {
      return posixRel;
    }
  }
  const cleanId = entry.id.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanId && !cleanId.includes("..") && !/^[A-Za-z]:/.test(cleanId)) {
    return path.posix.join(cleanId, MOCKUP_FEEDBACK_FILENAME);
  }
  return path.posix.join(entry.slug, MOCKUP_FEEDBACK_FILENAME);
}

export async function readSafeFeedbackTail(
  entry: MockupEntry,
  maxChars = 2000,
): Promise<{ mtimeMs: number; tailPreview: string } | null> {
  try {
    const realDir = await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
    const fbPath = path.join(realDir, MOCKUP_FEEDBACK_FILENAME);
    const contained = await assertContainedRegularEntry(
      realDir,
      fbPath,
      "file",
      { maxBytes: 1024 * 1024 },
    );
    if (contained.status !== "ok") return null;
    const raw = await fs.readFile(contained.realPath, "utf8");
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const tailPreview =
      trimmed.length > maxChars ? trimmed.slice(-maxChars) : trimmed;
    return {
      mtimeMs: Math.round(contained.stat.mtimeMs),
      tailPreview,
    };
  } catch {
    return null;
  }
}

function appendSeenKey(seenKeys: string[], key: string): void {
  if (!key) return;
  const idx = seenKeys.indexOf(key);
  if (idx >= 0) {
    seenKeys.splice(idx, 1);
  }
  seenKeys.push(key);
  if (seenKeys.length > MAX_CURSOR_SEEN_KEYS) {
    seenKeys.splice(0, seenKeys.length - MAX_CURSOR_SEEN_KEYS);
  }
}

function makeFeedbackEventId(trigger: MockupFeedbackTrigger, key: string): string {
  return `mfe_${trigger}_${key.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 64)}`;
}

function isCanonicalMockupId(val: string | undefined): boolean {
  const s = val?.trim();
  if (!s) return false;
  return (
    s.includes("/") ||
    s.includes("\\") ||
    s.toLowerCase().endsWith(".html")
  );
}

export class MockupFeedbackWatchHub {
  private readonly watches = new Map<string, WatchSessionRecord>();
  private readonly waiters = new Map<string, WaiterEntry>();
  private readonly selfWriteSuppressions: SelfWriteDedupeEntry[] = [];
  private disposed = false;

  getActiveWaiterCount(): number {
    return this.waiters.size;
  }

  getActiveWorkspaces(nowMs = Date.now()): string[] {
    this.sweep(nowMs);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const waiter of this.waiters.values()) {
      const ws = waiter.scope.workspace?.trim();
      if (!ws) continue;
      const low = ws.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(ws);
    }
    for (const w of this.watches.values()) {
      if (w.canceled || nowMs >= w.expiresAtMs) continue;
      const ws = w.workspace?.trim();
      if (!ws) continue;
      const low = ws.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(ws);
    }
    return out;
  }

  getActiveWaiterCountForMockup(
    meta: {
      mockupId: string;
      slug: string;
      projectId?: string;
      absDir?: string;
      workspacePath?: string;
    },
    excludeWatchId?: string,
  ): number {
    let count = 0;
    for (const waiter of this.waiters.values()) {
      if (excludeWatchId && waiter.watchId === excludeWatchId) continue;
      if (this.matchesScope(waiter.scope, meta)) {
        count++;
      }
    }
    return count;
  }

  isWatchActive(watchId: string, nowMs = Date.now()): boolean {
    const w = this.watches.get(watchId);
    return Boolean(w && !w.canceled && nowMs < w.expiresAtMs);
  }

  getActiveWatchCount(nowMs = Date.now()): number {
    this.sweep(nowMs);
    let count = 0;
    for (const w of this.watches.values()) {
      if (!w.canceled && w.expiresAtMs > nowMs) {
        count++;
      }
    }
    return count;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const w of this.watches.values()) {
      w.canceled = true;
    }
    for (const waiter of [...this.waiters.values()]) {
      waiter.wake();
    }
    this.waiters.clear();
    this.watches.clear();
    this.selfWriteSuppressions.length = 0;
  }

  sweep(nowMs = Date.now()): void {
    for (let i = this.selfWriteSuppressions.length - 1; i >= 0; i--) {
      if (nowMs > this.selfWriteSuppressions[i]!.expiresAtMs) {
        this.selfWriteSuppressions.splice(i, 1);
      }
    }
    for (const [id, w] of this.watches.entries()) {
      if (w.canceled || nowMs >= w.expiresAtMs + 60_000) {
        this.watches.delete(id);
      }
    }
    while (this.watches.size > MAX_WATCH_RECORDS) {
      const oldest = this.watches.keys().next().value;
      if (oldest === undefined) break;
      this.watches.delete(oldest);
    }
  }

  recordSelfWriteSuppression(opts: {
    mockupId: string;
    promptId?: string;
    feedbackMtimeMs?: number;
    ttlMs?: number;
  }): void {
    const nowMs = Date.now();
    this.sweep(nowMs);
    const existing = opts.promptId
      ? this.selfWriteSuppressions.find(
          (s) =>
            s.mockupId.toLowerCase() === opts.mockupId.toLowerCase() &&
            s.promptId === opts.promptId,
        )
      : undefined;
    if (existing) {
      if (opts.feedbackMtimeMs !== undefined) {
        existing.feedbackMtimeMs = Math.round(opts.feedbackMtimeMs);
      }
      existing.expiresAtMs = Math.max(
        existing.expiresAtMs,
        nowMs + (opts.ttlMs ?? SELF_WRITE_DEDUPE_TTL_MS),
      );
      return;
    }
    this.selfWriteSuppressions.push({
      mockupId: opts.mockupId,
      ...(opts.promptId ? { promptId: opts.promptId } : {}),
      ...(opts.feedbackMtimeMs !== undefined
        ? { feedbackMtimeMs: Math.round(opts.feedbackMtimeMs) }
        : {}),
      recordedAtMs: nowMs,
      expiresAtMs: nowMs + (opts.ttlMs ?? SELF_WRITE_DEDUPE_TTL_MS),
      consumed: false,
    });
  }

  isSelfWriteSuppressed(
    mockupId: string,
    feedbackMtimeMs?: number,
    consume = true,
  ): boolean {
    const nowMs = Date.now();
    this.sweep(nowMs);
    const targetLow = mockupId.toLowerCase();
    for (const s of this.selfWriteSuppressions) {
      if (s.mockupId.toLowerCase() !== targetLow) continue;
      if (nowMs > s.expiresAtMs) continue;
      if (s.feedbackMtimeMs !== undefined && feedbackMtimeMs !== undefined) {
        if (Math.abs(s.feedbackMtimeMs - Math.round(feedbackMtimeMs)) <= 100) {
          if (consume) s.consumed = true;
          return true;
        }
        continue;
      }
      if (!s.consumed) {
        if (consume) s.consumed = true;
        return true;
      }
    }
    return false;
  }

  private matchesScope(
    scope: Pick<
      WatchSessionRecord,
      "mockupId" | "mockupSlug" | "workspace" | "project"
    >,
    meta: {
      mockupId: string;
      slug: string;
      projectId?: string;
      absDir?: string;
      workspacePath?: string;
    },
  ): boolean {
    if (scope.mockupId || scope.mockupSlug) {
      const bothCanonical =
        isCanonicalMockupId(scope.mockupId) && isCanonicalMockupId(meta.mockupId);
      if (bothCanonical) {
        if (scope.mockupId!.toLowerCase() !== meta.mockupId.toLowerCase()) {
          return false;
        }
      } else {
        const idMatch =
          Boolean(scope.mockupId) &&
          scope.mockupId!.toLowerCase() === meta.mockupId.toLowerCase();
        const slugMatch =
          Boolean(scope.mockupSlug) &&
          scope.mockupSlug!.toLowerCase() === meta.slug.toLowerCase();
        if (!idMatch && !slugMatch) return false;
      }
    }
    if (scope.workspace) {
      const targetPath = meta.absDir || meta.workspacePath;
      if (
        !targetPath ||
        (!pathMatchesRoot(targetPath, scope.workspace) &&
          !pathMatchesRoot(scope.workspace, targetPath))
      ) {
        return false;
      }
    } else if (scope.project && scope.project.toLowerCase() !== "all") {
      if (
        !meta.projectId ||
        meta.projectId.toLowerCase() !== scope.project.toLowerCase()
      ) {
        return false;
      }
    }
    return true;
  }

  emitFeedback(params: {
    event: MockupFeedbackEvent;
    eventKey: string;
    absDir?: string;
    workspacePath?: string;
  }): void {
    if (this.disposed) return;
    const { event, eventKey, absDir, workspacePath } = params;
    if (
      event.trigger === "feedback_file" &&
      this.isSelfWriteSuppressed(
        event.mockupId,
        event.feedbackDelta?.mtimeMs,
        true,
      )
    ) {
      return;
    }
    if (event.trigger === "prompt_answered" && event.answeredPrompt?.promptId) {
      this.recordSelfWriteSuppression({
        mockupId: event.mockupId,
        promptId: event.answeredPrompt.promptId,
      });
    }

    const nowMs = Date.now();
    this.sweep(nowMs);
    for (const watch of this.watches.values()) {
      if (watch.canceled || nowMs >= watch.expiresAtMs) continue;
      if (
        !this.matchesScope(watch, {
          mockupId: event.mockupId,
          slug: event.slug,
          projectId: event.projectId,
          absDir,
          workspacePath,
        })
      ) {
        continue;
      }
      if (watch.seenKeys.includes(eventKey)) continue;
      if (watch.bufferedEvents.some((b) => b.eventKey === eventKey)) continue;

      watch.bufferedEvents.push({
        event,
        eventKey,
        absDir,
        workspacePath,
      });
      if (watch.bufferedEvents.length > MAX_BUFFERED_EVENTS_PER_WATCH) {
        watch.bufferedEvents.shift();
      }
    }

    for (const waiter of [...this.waiters.values()]) {
      if (
        this.matchesScope(waiter.scope, {
          mockupId: event.mockupId,
          slug: event.slug,
          projectId: event.projectId,
          absDir,
          workspacePath,
        })
      ) {
        waiter.wake();
      }
    }
  }

  emitHumanChatFeedback(params: {
    entry: MockupEntry;
    message: MockupChatMessage;
    unreadCount: number;
  }): void {
    const { entry, message, unreadCount } = params;
    const summary = cleanHumanSummary(message.text, 240) || "New mockup feedback";
    this.emitFeedback({
      event: {
        id: makeFeedbackEventId("chat_message", message.id),
        trigger: "chat_message",
        ts: message.ts,
        epochMs: message.epochMs,
        mockupId: entry.id,
        slug: entry.slug,
        ...(entry.project ? { projectId: entry.project } : {}),
        summary,
        unreadCount,
        messages: [message],
        requiresDesignRevision: true,
      },
      eventKey: `chat:${message.id}`,
      absDir: entry.abs_dir,
      workspacePath: entry.scan_root,
    });
  }

  emitFeedbackFileDelta(params: {
    entry: MockupEntry;
    mtimeMs: number;
    tailPreview: string;
    workspaceRoot?: string;
  }): void {
    const { entry, mtimeMs, tailPreview, workspaceRoot } = params;
    const roundedMs = Math.round(mtimeMs);
    const relPath = buildRelativeFeedbackPath(entry, workspaceRoot);
    const summary =
      cleanHumanSummary(tailPreview, 240) || `Updated ${relPath}`;
    this.emitFeedback({
      event: {
        id: makeFeedbackEventId("feedback_file", `${entry.id}_${roundedMs}`),
        trigger: "feedback_file",
        ts: toIsoUtc(roundedMs / 1000),
        epochMs: roundedMs,
        mockupId: entry.id,
        slug: entry.slug,
        ...(entry.project ? { projectId: entry.project } : {}),
        summary,
        feedbackDelta: {
          path: relPath,
          mtimeMs: roundedMs,
          tailPreview: tailPreview.slice(0, 2000),
        },
        requiresDesignRevision: true,
      },
      eventKey: `fb:${entry.id}:${roundedMs}`,
      absDir: entry.abs_dir,
      workspacePath: entry.scan_root,
    });
  }

  emitPromptAnsweredFeedback(params: {
    prompt: PendingHumanPrompt;
    entry?: MockupEntry | null;
  }): void {
    const { prompt, entry } = params;
    if (!prompt.mockupId) return;
    const mockupId = entry?.id ?? prompt.mockupId;
    const slug =
      entry?.slug ?? prompt.mockupSlug ?? deriveMockupSlug(prompt.mockupId);
    const answerText = (prompt.answerText ?? "").slice(0, 8000);
    const nowMs = Date.now();
    let normalizedAnswers: Record<string, string | string[]> | undefined;
    if (prompt.answers) {
      normalizedAnswers = {};
      for (const [k, v] of Object.entries(prompt.answers)) {
        if (typeof v === "string") {
          normalizedAnswers[k] = v;
        } else if (Array.isArray(v)) {
          normalizedAnswers[k] = v.filter(
            (x): x is string => typeof x === "string",
          );
        }
      }
      if (Object.keys(normalizedAnswers).length === 0) {
        normalizedAnswers = undefined;
      }
    }
    const requiresDesignRevision = !(
      prompt.kind === "approval" && isApprovalOnlyAnswer(answerText)
    );
    this.emitFeedback({
      event: {
        id: makeFeedbackEventId("prompt_answered", prompt.id),
        trigger: "prompt_answered",
        ts: toIsoUtc(nowMs / 1000),
        epochMs: nowMs,
        mockupId,
        slug,
        ...(entry?.project ?? prompt.projectId
          ? { projectId: entry?.project ?? prompt.projectId }
          : {}),
        summary:
          cleanHumanSummary(`${prompt.title}: ${answerText}`, 240) ||
          `Prompt answered: ${prompt.title}`,
        answeredPrompt: {
          promptId: prompt.id,
          title: prompt.title,
          answerText,
          ...(normalizedAnswers ? { answers: normalizedAnswers } : {}),
          ...(prompt.agentId ? { agentId: prompt.agentId } : {}),
        },
        requiresDesignRevision,
      },
      eventKey: `ans:${prompt.id}`,
      absDir: entry?.abs_dir,
      workspacePath: entry?.scan_root ?? prompt.workspacePath,
    });
  }

  private matchesResumeScope(
    existing: WatchSessionRecord,
    scope: WatchScopeInput,
  ): boolean {
    if (scope.workspace && existing.workspace) {
      if (
        !pathMatchesRoot(scope.workspace, existing.workspace) &&
        !pathMatchesRoot(existing.workspace, scope.workspace)
      ) {
        return false;
      }
    } else if (scope.workspace && !existing.workspace) {
      return false;
    } else if (
      !scope.workspace &&
      scope.project &&
      scope.project.toLowerCase() !== "all"
    ) {
      if (
        !existing.project ||
        existing.project.toLowerCase() !== scope.project.toLowerCase()
      ) {
        return false;
      }
    }

    if (scope.mockupId) {
      if (!existing.mockupId) return false;
      if (scope.mockupId.toLowerCase() !== existing.mockupId.toLowerCase()) {
        return false;
      }
    } else if (scope.mockupSlug && existing.mockupSlug) {
      if (scope.mockupSlug.toLowerCase() !== existing.mockupSlug.toLowerCase()) {
        return false;
      }
    }

    return true;
  }

  getOrCreateWatch(
    scope: WatchScopeInput,
    cursor: ParsedWatchCursor,
    nowMs = Date.now(),
  ): { watch: WatchSessionRecord; expired: boolean } {
    this.sweep(nowMs);
    let requestedWatchId = scope.watchId;
    if (requestedWatchId && this.watches.has(requestedWatchId)) {
      const existing = this.watches.get(requestedWatchId)!;
      if (this.matchesResumeScope(existing, scope)) {
        for (const k of cursor.seenKeys) {
          appendSeenKey(existing.seenKeys, k);
        }
        existing.sinceEpochMs = Math.max(
          existing.sinceEpochMs,
          cursor.sinceEpochMs,
        );
        existing.autoMarkRead = scope.autoMarkRead;
        return {
          watch: existing,
          expired: existing.canceled || nowMs >= existing.expiresAtMs,
        };
      }
      // Scope mismatch on resume: never reuse or mutate another scope's watch
      requestedWatchId = undefined;
    }

    const ttlMs = Math.max(
      5_000,
      Math.min(
        MAX_FEEDBACK_WATCH_TTL_MS,
        Math.round((scope.timeoutSeconds ?? 600) * 1000),
      ),
    );
    const watchId =
      requestedWatchId ?? `mw_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const record: WatchSessionRecord = {
      watchId,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      ...(scope.mockupId ? { mockupId: scope.mockupId } : {}),
      ...(scope.mockupSlug ? { mockupSlug: scope.mockupSlug } : {}),
      ...(scope.project ? { project: scope.project } : {}),
      ...(scope.workspace ? { workspace: scope.workspace } : {}),
      ...(scope.ide ? { ide: scope.ide } : {}),
      agentId: scope.agentId,
      agentLabel: scope.agentLabel,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      autoMarkRead: scope.autoMarkRead,
      sinceEpochMs: cursor.sinceEpochMs,
      seenKeys: [...cursor.seenKeys].slice(-MAX_CURSOR_SEEN_KEYS),
      bufferedEvents: [],
    };
    this.watches.set(watchId, record);
    return { watch: record, expired: false };
  }

  async scanInitialEvents(
    watch: WatchSessionRecord,
    entries: ReadonlyArray<MockupEntry>,
  ): Promise<{
    events: MockupFeedbackEvent[];
    watchedMockups: WatchedMockupSummary[];
  }> {
    const events: MockupFeedbackEvent[] = [];
    const watchedMockups: WatchedMockupSummary[] = [];
    const scanBaselineEpochMs = watch.sinceEpochMs;
    let maxObservedEpochMs = scanBaselineEpochMs;

    for (const entry of entries) {
      const summary = await readMockupChatSummary(entry, { limit: 200 }).catch(
        () => null,
      );
      const unreadMsgs = (summary?.messages ?? []).filter(
        (m) =>
          m.role === "human" &&
          m.unreadByAgent &&
          !watch.seenKeys.includes(`chat:${m.id}`),
      );
      watchedMockups.push({
        id: entry.id,
        slug: entry.slug,
        unreadCount: summary?.unreadCount ?? 0,
      });
      if (unreadMsgs.length > 0) {
        const latest = unreadMsgs[unreadMsgs.length - 1]!;
        const capped = unreadMsgs.slice(-20);
        const evSummary =
          capped.length > 1
            ? `${capped.length} unread notes: ${cleanHumanSummary(latest.text, 180)}`
            : cleanHumanSummary(latest.text, 240) || "Unread mockup feedback";
        events.push({
          id: makeFeedbackEventId("chat_message", latest.id),
          trigger: "chat_message",
          ts: latest.ts,
          epochMs: latest.epochMs,
          mockupId: entry.id,
          slug: entry.slug,
          ...(entry.project ? { projectId: entry.project } : {}),
          summary: evSummary,
          unreadCount: summary?.unreadCount ?? unreadMsgs.length,
          messages: capped,
          requiresDesignRevision: true,
        });
        for (const m of unreadMsgs) {
          appendSeenKey(watch.seenKeys, `chat:${m.id}`);
        }
        maxObservedEpochMs = Math.max(maxObservedEpochMs, latest.epochMs);
        continue;
      }

      const fbTail = await readSafeFeedbackTail(entry);
      if (
        fbTail &&
        fbTail.mtimeMs > scanBaselineEpochMs &&
        !watch.seenKeys.includes(`fb:${entry.id}:${fbTail.mtimeMs}`) &&
        !this.isSelfWriteSuppressed(entry.id, fbTail.mtimeMs, false)
      ) {
        const key = `fb:${entry.id}:${fbTail.mtimeMs}`;
        const relPath = buildRelativeFeedbackPath(entry, watch.workspace);
        events.push({
          id: makeFeedbackEventId("feedback_file", `${entry.id}_${fbTail.mtimeMs}`),
          trigger: "feedback_file",
          ts: toIsoUtc(fbTail.mtimeMs / 1000),
          epochMs: fbTail.mtimeMs,
          mockupId: entry.id,
          slug: entry.slug,
          ...(entry.project ? { projectId: entry.project } : {}),
          summary:
            cleanHumanSummary(fbTail.tailPreview, 240) || `Updated ${relPath}`,
          feedbackDelta: {
            path: relPath,
            mtimeMs: fbTail.mtimeMs,
            tailPreview: fbTail.tailPreview,
          },
          requiresDesignRevision: true,
        });
        appendSeenKey(watch.seenKeys, key);
        maxObservedEpochMs = Math.max(maxObservedEpochMs, fbTail.mtimeMs);
      }
    }

    watch.sinceEpochMs = Math.max(watch.sinceEpochMs, maxObservedEpochMs);
    return { events, watchedMockups };
  }

  drainBufferedEvents(watch: WatchSessionRecord): MockupFeedbackEvent[] {
    if (watch.bufferedEvents.length === 0) return [];
    const out: MockupFeedbackEvent[] = [];
    for (const item of watch.bufferedEvents.splice(0)) {
      if (watch.seenKeys.includes(item.eventKey)) continue;
      appendSeenKey(watch.seenKeys, item.eventKey);
      watch.sinceEpochMs = Math.max(watch.sinceEpochMs, item.event.epochMs);
      out.push(item.event);
    }
    return out;
  }

  async waitForBufferedEvents(
    watch: WatchSessionRecord,
    waitMs: number,
    signal?: AbortSignal,
    onWaiterLifecycle?: (activeCount: number) => void,
  ): Promise<MockupFeedbackEvent[]> {
    const immediate = this.drainBufferedEvents(watch);
    if (immediate.length > 0) return immediate;

    const nowMs = Date.now();
    const remainingTtl = Math.max(0, watch.expiresAtMs - nowMs);
    const clampedWaitMs = Math.max(
      0,
      Math.min(
        MAX_FEEDBACK_WATCH_HTTP_WAIT_MS,
        remainingTtl,
        Number.isFinite(waitMs) ? waitMs : 0,
      ),
    );
    if (clampedWaitMs <= 0 || signal?.aborted || this.disposed || watch.canceled) {
      return [];
    }

    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      let settled = false;
      const waiterId = randomUUID();

      const cleanup = (): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.waiters.delete(waiterId);
        signal?.removeEventListener("abort", onAbort);
        onWaiterLifecycle?.(this.waiters.size);
        resolve();
      };

      const onAbort = (): void => {
        cleanup();
      };

      this.waiters.set(waiterId, {
        id: waiterId,
        watchId: watch.watchId,
        scope: watch,
        wake: () => {
          if (
            this.disposed ||
            watch.canceled ||
            watch.bufferedEvents.length > 0 ||
            Date.now() >= watch.expiresAtMs
          ) {
            cleanup();
          }
        },
      });
      onWaiterLifecycle?.(this.waiters.size);

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        cleanup();
      }, clampedWaitMs);
      timer.unref();
    });

    return this.drainBufferedEvents(watch);
  }
}
