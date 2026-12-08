import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { withFileLock, writeTextAtomic } from "../models/store.js";
import {
  MockupChatMessageSchema,
  type MockupChatDelivery,
  type MockupChatMessage,
  type MockupChatTarget,
} from "../schema/mockup-chat.js";
import type { IdeSource } from "../schema/telemetry.js";
import { pathMatchesRoot } from "../telemetry/adapters/project-match.js";
import { prettifyAgentLabel, toIsoUtc } from "../telemetry/types.js";

export const MOCKUP_CHAT_FILENAME = "CHAT.jsonl";
export const MOCKUP_FEEDBACK_FILENAME = "FEEDBACK.md";
export const MOCKUP_CHAT_LOCK_TARGET = ".mockup-chat";
export const MAX_CHAT_MESSAGES = 500;
export const MAX_CHAT_BYTES = 2 * 1024 * 1024;
export const MAX_FEEDBACK_BYTES = 1 * 1024 * 1024;
export const DEFAULT_CHAT_LIMIT = 200;

export class MockupChatSecurityError extends Error {
  readonly statusCode: 403 | 400;
  constructor(statusCode: 403 | 400, message: string) {
    super(message);
    this.name = "MockupChatSecurityError";
    this.statusCode = statusCode;
  }
}

export interface MockupChatEntryRef {
  id: string;
  slug: string;
  abs_dir: string;
  scan_root?: string;
}

export interface MockupChatSummary {
  messages: MockupChatMessage[];
  totalCount: number;
  unreadCount: number;
  hasChat: boolean;
  chatMtimeSec: number;
  lastAgentId?: string;
  lastSessionId?: string;
}

export async function assertMockupDirSafe(
  absDir: string,
  scanRoot?: string,
): Promise<string> {
  if (!absDir || absDir.includes("\u0000")) {
    throw new MockupChatSecurityError(403, "Invalid mockup directory");
  }
  const resolved = path.resolve(absDir);
  let dirLstat;
  try {
    dirLstat = await fs.lstat(resolved);
  } catch {
    throw new MockupChatSecurityError(403, "Mockup directory not accessible");
  }
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw new MockupChatSecurityError(
      403,
      "Mockup directory symlink rejected",
    );
  }
  const realDir = await fs.realpath(resolved);
  if (scanRoot) {
    const realRoot = await fs.realpath(path.resolve(scanRoot));
    if (!pathMatchesRoot(realDir, realRoot)) {
      throw new MockupChatSecurityError(
        403,
        "Mockup directory escapes scan root",
      );
    }
  }
  return realDir;
}

async function assertRegularFileOrMissing(
  filePath: string,
  realDir: string,
): Promise<import("node:fs").Stats | null> {
  let st;
  try {
    st = await fs.lstat(filePath);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new MockupChatSecurityError(
      403,
      `Symlink rejected for ${path.basename(filePath)}`,
    );
  }
  if (!st.isFile()) {
    throw new MockupChatSecurityError(
      403,
      `Expected regular file for ${path.basename(filePath)}`,
    );
  }
  const realFile = await fs.realpath(filePath);
  if (!pathMatchesRoot(realFile, realDir)) {
    throw new MockupChatSecurityError(
      403,
      `${path.basename(filePath)} escapes mockup directory`,
    );
  }
  return st;
}

function deterministicFeedbackId(ts: string, view: string, body: string): string {
  const hash = createHash("sha256")
    .update(`${ts}|${view}|${body}`)
    .digest("hex")
    .slice(0, 12);
  return `mc_fb_${hash}`;
}

export interface ParsedFeedbackBlock {
  id: string;
  ts: string;
  epochMs: number;
  view: string;
  viewport: string;
  targetAgentId?: string;
  body: string;
}

function parseViewAndTarget(rawParen: string | undefined): {
  view: string;
  viewport: string;
  targetAgentId?: string;
} {
  const view = (rawParen ?? "default").trim() || "default";
  const match = /^([^,@]+?)(?:,\s*@([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?$/.exec(
    view,
  );
  if (match) {
    return {
      view,
      viewport: match[1]!.trim() || "default",
      ...(match[2] ? { targetAgentId: match[2] } : {}),
    };
  }
  return { view, viewport: view };
}

export function parseFeedbackMarkdownBlocks(
  raw: string,
  fallbackEpochMs: number,
): ParsedFeedbackBlock[] {
  if (!raw.trim()) return [];
  const blocks: ParsedFeedbackBlock[] = [];
  const headingRe = /^##\s+([^\r\n(]+?)(?:\s*\(([^)\r\n]*)\))?\s*$/gm;
  const matches: Array<{
    index: number;
    endOfLine: number;
    tsRaw: string;
    parenRaw?: string;
  }> = [];

  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(raw)) !== null) {
    matches.push({
      index: m.index,
      endOfLine: headingRe.lastIndex,
      tsRaw: m[1]!.trim(),
      parenRaw: m[2],
    });
  }

  if (matches.length === 0) {
    const body = raw.trim();
    if (!body) return [];
    const safeMs =
      Number.isFinite(fallbackEpochMs) && fallbackEpochMs > 0
        ? Math.round(fallbackEpochMs)
        : Date.now();
    const ts = toIsoUtc(safeMs / 1000);
    return [
      {
        id: deterministicFeedbackId(ts, "default", body),
        ts,
        epochMs: safeMs,
        view: "default",
        viewport: "default",
        body,
      },
    ];
  }

  const preamble = raw.slice(0, matches[0]!.index).trim();
  if (preamble) {
    const safeMs =
      Number.isFinite(fallbackEpochMs) && fallbackEpochMs > 0
        ? Math.round(fallbackEpochMs)
        : Date.now();
    const ts = toIsoUtc(safeMs / 1000);
    blocks.push({
      id: deterministicFeedbackId(ts, "default", preamble),
      ts,
      epochMs: safeMs,
      view: "default",
      viewport: "default",
      body: preamble,
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : raw.length;
    const body = raw.slice(cur.endOfLine, nextStart).trim();
    if (!body) continue;
    const parsedMs = Date.parse(cur.tsRaw);
    const epochMs = Number.isFinite(parsedMs)
      ? Math.round(parsedMs)
      : Number.isFinite(fallbackEpochMs) && fallbackEpochMs > 0
        ? Math.round(fallbackEpochMs)
        : Date.now();
    const { view, viewport, targetAgentId } = parseViewAndTarget(cur.parenRaw);
    blocks.push({
      id: deterministicFeedbackId(cur.tsRaw, view, body),
      ts: Number.isFinite(parsedMs) ? cur.tsRaw : toIsoUtc(epochMs / 1000),
      epochMs,
      view,
      viewport,
      ...(targetAgentId ? { targetAgentId } : {}),
      body,
    });
  }

  return blocks;
}

async function readBoundedTextTail(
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

async function readChatMessagesRaw(
  chatPath: string,
  realDir: string,
): Promise<{
  messages: MockupChatMessage[];
  exists: boolean;
  mtimeMs: number;
  size: number;
}> {
  const st = await assertRegularFileOrMissing(chatPath, realDir);
  if (!st) {
    return { messages: [], exists: false, mtimeMs: 0, size: 0 };
  }
  if (st.size > MAX_CHAT_BYTES) {
    throw new MockupChatSecurityError(
      403,
      "CHAT.jsonl exceeds 2 MiB size limit",
    );
  }
  const raw = await readBoundedTextTail(chatPath, st.size, MAX_CHAT_BYTES);
  const messages: MockupChatMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsedJson: unknown = JSON.parse(trimmed);
      const parsed = MockupChatMessageSchema.safeParse(parsedJson);
      if (parsed.success) {
        messages.push(parsed.data);
      }
    } catch {
      // Skip malformed line gracefully
    }
  }
  return {
    messages,
    exists: true,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

function serializeCompactedMessages(messages: MockupChatMessage[]): {
  kept: MockupChatMessage[];
  payload: string;
} {
  let kept =
    messages.length > MAX_CHAT_MESSAGES
      ? messages.slice(-MAX_CHAT_MESSAGES)
      : [...messages];
  let lines = kept.map((m) => JSON.stringify(m));
  let payload = lines.length > 0 ? lines.join("\n") + "\n" : "";
  while (
    kept.length > 1 &&
    Buffer.byteLength(payload, "utf8") > MAX_CHAT_BYTES
  ) {
    const drop = Math.max(1, Math.floor(kept.length * 0.1));
    kept = kept.slice(drop);
    lines = kept.map((m) => JSON.stringify(m));
    payload = lines.join("\n") + "\n";
  }
  return { kept, payload };
}

function mergeFeedbackBackfill(
  entry: MockupChatEntryRef,
  chatMessages: MockupChatMessage[],
  fbRaw: string,
  fbMtimeMs: number,
): MockupChatMessage[] {
  if (!fbRaw.trim()) return chatMessages;
  const blocks = parseFeedbackMarkdownBlocks(fbRaw, fbMtimeMs);
  if (blocks.length === 0) return chatMessages;

  const existingIds = new Set(chatMessages.map((m) => m.id));
  const humanMsgs = chatMessages.filter((m) => m.role === "human");
  const merged = [...chatMessages];

  for (const b of blocks) {
    if (existingIds.has(b.id)) continue;
    const alreadySynced = humanMsgs.some(
      (m) =>
        m.text.trim() === b.body &&
        (m.ts === b.ts || Math.abs(m.epochMs - b.epochMs) <= 2000),
    );
    if (alreadySynced) continue;

    existingIds.add(b.id);
    merged.push({
      id: b.id,
      ts: b.ts,
      epochMs: b.epochMs,
      mockupId: entry.id,
      slug: entry.slug,
      role: "human",
      authorId: "human",
      authorLabel: "You",
      ...(b.targetAgentId ? { targetAgentId: b.targetAgentId } : {}),
      text: b.body,
      viewport: b.viewport,
      kind: "feedback_note",
      delivery: "logged",
      unreadByAgent: false,
    });
  }

  merged.sort((a, b) => a.epochMs - b.epochMs);
  return merged;
}

export async function readMockupChatSummary(
  entry: MockupChatEntryRef,
  options?: { limit?: number; unreadOnly?: boolean },
): Promise<MockupChatSummary> {
  const realDir = await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
  const chatPath = path.join(realDir, MOCKUP_CHAT_FILENAME);
  const fbPath = path.join(realDir, MOCKUP_FEEDBACK_FILENAME);

  const chatRes = await readChatMessagesRaw(chatPath, realDir);
  const fbStat = await assertRegularFileOrMissing(fbPath, realDir);
  let fbRaw = "";
  if (fbStat) {
    fbRaw = await readBoundedTextTail(fbPath, fbStat.size, MAX_FEEDBACK_BYTES);
  }

  const allMessages = fbStat
    ? mergeFeedbackBackfill(entry, chatRes.messages, fbRaw, fbStat.mtimeMs)
    : [...chatRes.messages].sort((a, b) => a.epochMs - b.epochMs);

  let unreadCount = 0;
  let lastAgentId: string | undefined;
  let lastSessionId: string | undefined;
  for (const m of allMessages) {
    if (m.role === "human" && m.unreadByAgent) {
      unreadCount += 1;
    }
    if (m.role === "agent") {
      lastAgentId = m.authorId;
      if (m.sessionId) lastSessionId = m.sessionId;
    } else if (m.targetAgentId && !lastAgentId) {
      lastAgentId = m.targetAgentId;
    }
    if (m.sessionId) {
      lastSessionId = m.sessionId;
    }
  }

  const filtered = options?.unreadOnly
    ? allMessages.filter((m) => m.role === "human" && m.unreadByAgent)
    : allMessages;
  const rawLimit = options?.limit ?? DEFAULT_CHAT_LIMIT;
  const clampedLimit = Math.max(1, Math.min(MAX_CHAT_MESSAGES, rawLimit));
  const messages =
    filtered.length > clampedLimit ? filtered.slice(-clampedLimit) : filtered;

  return {
    messages,
    totalCount: allMessages.length,
    unreadCount,
    hasChat: chatRes.exists && chatRes.messages.length > 0,
    chatMtimeSec: chatRes.exists ? chatRes.mtimeMs / 1000 : 0,
    ...(lastAgentId ? { lastAgentId } : {}),
    ...(lastSessionId ? { lastSessionId } : {}),
  };
}

export function createMockupChatMessageId(prefix = "mc"): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function formatFeedbackBlock(input: {
  ts: string;
  text: string;
  viewport?: string;
  targetAgentId?: string;
}): string {
  const vp =
    (input.viewport ?? "default").replace(/[\r\n]+/g, " ").trim() || "default";
  const targetSuffix = input.targetAgentId ? `, @${input.targetAgentId}` : "";
  return `\n## ${input.ts} (${vp}${targetSuffix})\n\n${input.text.trim()}\n`;
}

export interface AppendMockupChatOptions {
  appendToFeedback?: boolean;
  markPriorHumanReadByAgentId?: string;
  dedupeByPromptAndKind?: {
    promptId: string;
    kind: MockupChatMessage["kind"];
  };
}

export interface AppendMockupChatResult {
  message: MockupChatMessage;
  deduped: boolean;
  unreadCount: number;
  feedback?: string;
}

export async function appendMockupChatMessage(
  entry: MockupChatEntryRef,
  message: MockupChatMessage,
  opts?: AppendMockupChatOptions,
): Promise<AppendMockupChatResult> {
  const realDir = await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
  const lockTarget = path.join(realDir, MOCKUP_CHAT_LOCK_TARGET);

  return withFileLock(lockTarget, async () => {
    const chatPath = path.join(realDir, MOCKUP_CHAT_FILENAME);
    const fbPath = path.join(realDir, MOCKUP_FEEDBACK_FILENAME);

    const chatRes = await readChatMessagesRaw(chatPath, realDir);
    await assertRegularFileOrMissing(fbPath, realDir);

    if (opts?.dedupeByPromptAndKind) {
      const existing = chatRes.messages.find(
        (m) =>
          m.promptId === opts.dedupeByPromptAndKind!.promptId &&
          m.kind === opts.dedupeByPromptAndKind!.kind,
      );
      if (existing) {
        const unreadCount = chatRes.messages.filter(
          (m) => m.role === "human" && m.unreadByAgent,
        ).length;
        return {
          message: existing,
          deduped: true,
          unreadCount,
        };
      }
    }

    const nowIso = message.ts || toIsoUtc(Date.now() / 1000);
    let list = [...chatRes.messages];
    let needsRewrite = false;

    if (opts?.markPriorHumanReadByAgentId) {
      const readerId = opts.markPriorHumanReadByAgentId;
      list = list.map((m) => {
        if (m.role === "human" && m.unreadByAgent) {
          needsRewrite = true;
          return {
            ...m,
            unreadByAgent: false,
            readAt: nowIso,
            readByAgentId: readerId,
          };
        }
        return m;
      });
    }

    list.push(message);

    const projectedLine = JSON.stringify(message) + "\n";
    const projectedBytes =
      chatRes.size + Buffer.byteLength(projectedLine, "utf8");
    const exceedsCap =
      list.length > MAX_CHAT_MESSAGES || projectedBytes > MAX_CHAT_BYTES;

    if (needsRewrite || exceedsCap || !chatRes.exists) {
      const compacted = serializeCompactedMessages(list);
      list = compacted.kept;
      await writeTextAtomic(chatPath, compacted.payload);
    } else {
      await fs.appendFile(chatPath, projectedLine, "utf8");
    }

    let feedbackText: string | undefined;
    if (opts?.appendToFeedback) {
      const block = formatFeedbackBlock({
        ts: message.ts,
        text: message.text,
        viewport: message.viewport,
        targetAgentId: message.targetAgentId,
      });
      await fs.appendFile(fbPath, block, "utf8");
      const fbStat = await assertRegularFileOrMissing(fbPath, realDir);
      feedbackText = fbStat
        ? await readBoundedTextTail(fbPath, fbStat.size, MAX_FEEDBACK_BYTES)
        : "";
    }

    const unreadCount = list.filter(
      (m) => m.role === "human" && m.unreadByAgent,
    ).length;

    return {
      message,
      deduped: false,
      unreadCount,
      ...(feedbackText !== undefined ? { feedback: feedbackText } : {}),
    };
  });
}

export async function markMockupChatRead(
  entry: MockupChatEntryRef,
  options?: {
    agentId?: string;
    upToId?: string;
    upToEpochMs?: number;
  },
): Promise<{ markedCount: number; unreadCount: number }> {
  const realDir = await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
  const lockTarget = path.join(realDir, MOCKUP_CHAT_LOCK_TARGET);

  return withFileLock(lockTarget, async () => {
    const chatPath = path.join(realDir, MOCKUP_CHAT_FILENAME);
    const chatRes = await readChatMessagesRaw(chatPath, realDir);
    if (!chatRes.exists || chatRes.messages.length === 0) {
      return { markedCount: 0, unreadCount: 0 };
    }

    let upToIndex = chatRes.messages.length - 1;
    if (options?.upToId) {
      const idx = chatRes.messages.findIndex((m) => m.id === options.upToId);
      if (idx >= 0) {
        upToIndex = idx;
      } else {
        upToIndex = -1;
      }
    }

    const nowIso = toIsoUtc(Date.now() / 1000);
    const readerId = options?.agentId?.trim() || "agent";
    let markedCount = 0;

    const updated = chatRes.messages.map((m, idx) => {
      if (m.role !== "human" || !m.unreadByAgent) return m;
      if (idx > upToIndex) return m;
      if (
        options?.upToEpochMs !== undefined &&
        m.epochMs > options.upToEpochMs
      ) {
        return m;
      }
      markedCount += 1;
      return {
        ...m,
        unreadByAgent: false,
        readAt: nowIso,
        readByAgentId: readerId,
      };
    });

    if (markedCount > 0) {
      const compacted = serializeCompactedMessages(updated);
      await writeTextAtomic(chatPath, compacted.payload);
    }

    const unreadCount = updated.filter(
      (m) => m.role === "human" && m.unreadByAgent,
    ).length;

    return { markedCount, unreadCount };
  });
}

export function extractMentionedAgentId(
  text: string,
  availableTargets: ReadonlyArray<MockupChatTarget>,
): string | undefined {
  if (!text || availableTargets.length === 0) return undefined;
  const byLower = new Map<string, string>();
  for (const t of availableTargets) {
    const key = t.agentId.trim().toLowerCase();
    if (key && !byLower.has(key)) {
      byLower.set(key, t.agentId);
    }
  }
  const re = /(?:^|\s)@([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1]!;
    const direct = byLower.get(raw.toLowerCase());
    if (direct) return direct;
    const stripped = raw.replace(/[.,;:!?]+$/, "");
    if (stripped) {
      const matched = byLower.get(stripped.toLowerCase());
      if (matched) return matched;
    }
  }
  return undefined;
}

export function buildChatMessageRecord(input: {
  id?: string;
  epochMs?: number;
  mockupId: string;
  slug: string;
  role: "human" | "agent" | "system";
  authorId?: string;
  authorLabel?: string;
  targetAgentId?: string;
  sessionId?: string;
  ide?: IdeSource;
  text: string;
  viewport?: string;
  elementContext?: MockupChatMessage["elementContext"];
  promptId?: string;
  kind: MockupChatMessage["kind"];
  delivery?: MockupChatDelivery;
  unreadByAgent?: boolean;
  questions?: MockupChatMessage["questions"];
  answers?: MockupChatMessage["answers"];
}): MockupChatMessage {
  const epochMs = input.epochMs ?? Date.now();
  const ts = toIsoUtc(epochMs / 1000);
  const authorId =
    input.authorId?.trim() ||
    (input.role === "human"
      ? "human"
      : input.role === "system"
        ? "system"
        : "agent");
  const authorLabel =
    input.authorLabel?.trim() ||
    (input.role === "human"
      ? "You"
      : input.role === "system"
        ? "System"
        : prettifyAgentLabel(authorId));
  return {
    id: input.id ?? createMockupChatMessageId(),
    ts,
    epochMs,
    mockupId: input.mockupId,
    slug: input.slug,
    role: input.role,
    authorId,
    authorLabel,
    ...(input.targetAgentId ? { targetAgentId: input.targetAgentId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.ide ? { ide: input.ide } : {}),
    text: input.text.trim(),
    ...(input.viewport ? { viewport: input.viewport } : {}),
    ...(input.elementContext ? { elementContext: input.elementContext } : {}),
    ...(input.promptId ? { promptId: input.promptId } : {}),
    kind: input.kind,
    ...(input.delivery ? { delivery: input.delivery } : {}),
    unreadByAgent: input.unreadByAgent ?? false,
    ...(input.questions ? { questions: input.questions } : {}),
    ...(input.answers ? { answers: input.answers } : {}),
  };
}
