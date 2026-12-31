import type {
  MediaRef,
  MediaRefStatus,
  NormalizedEvent,
} from "../types.js";

function normalizeEpoch(ev: { epoch?: number; ts?: string }, fallbackIdx: number): number {
  if (typeof ev.epoch === "number" && Number.isFinite(ev.epoch) && ev.epoch > 0) {
    return ev.epoch;
  }
  if (ev.ts) {
    const parsed = Date.parse(ev.ts);
    if (!Number.isNaN(parsed)) return parsed / 1000;
  }
  return fallbackIdx;
}

function isErrorEvent(ev: Pick<NormalizedEvent, "summary" | "payload">): boolean {
  const p = ev.payload;
  if (p) {
    if (p.isError === true || p.blocker === true) return true;
    if (p.permissionDecision === "deny") return true;
    if (typeof p.error === "string" && p.error.trim().length > 0) return true;
  }
  const up = (ev.summary ?? "").toUpperCase();
  return (
    up.includes("BLOCKER:") ||
    up.includes("QA_GATE_REJECTED") ||
    up.startsWith("ERROR:") ||
    up.includes("DENIED:")
  );
}

function humanizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^ext:mcp:/i, "MCP: ")
    .replace(/^ext:/i, "")
    .replace(/^av-/i, "");
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const low = part.toLowerCase();
      if (low === "qa" || low === "ux" || low === "ui" || low === "mcp" || low === "api") {
        return low.toUpperCase();
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

function formatActorName(
  id: string | undefined | null,
  labelMap?: Map<string, string>,
  explicitLabel?: string
): string {
  const rawId = (id ?? "").trim();
  if (explicitLabel && explicitLabel.trim() && explicitLabel.trim() !== rawId) {
    const trimmed = explicitLabel.trim();
    if (/^[a-z]{2,3}-[a-z0-9-]+$/i.test(trimmed)) {
      return humanizeSlug(trimmed);
    }
    return trimmed;
  }
  if (!rawId) return "Agent";
  const mapped = labelMap?.get(rawId);
  if (mapped && mapped.trim()) {
    return /^[a-z]{2,3}-[a-z0-9-]+$/i.test(mapped.trim())
      ? humanizeSlug(mapped.trim())
      : mapped.trim();
  }
  if (rawId === "ext:human" || rawId === "human") return "User";
  if (rawId === "ext:board") return "Agile Board";
  if (rawId === "ext:shell") return "Local Shell";
  if (rawId === "ext:fs") return "Workspace FS";
  if (rawId === "ext:web") return "Web & Docs";
  if (rawId === "root") return "Coordinator";
  return humanizeSlug(rawId);
}

export interface MediaLineageLink {
  eventId: string;
  agentLabel: string;
  toolName?: string;
  ts: string;
  rev?: number;
}

export interface MediaAssetEntry {
  mediaId: string;
  rawPath: string;
  normalizedPath?: string;
  label: string;
  mimeType?: string;
  origin: "created" | "preexisting";
  status: MediaRefStatus;
  ownerEventId: string;
  creatorId?: string;
  creatorLabel?: string;
  createdTs?: string;
  toolName?: string;
  revision: number;
  versionTag: string;
  derivedFromMediaId?: string;
  derivedFromLabel?: string;
  derivedFromOwnerEventId?: string;
  examinedBy: MediaLineageLink[];
  priorExaminations?: MediaLineageLink[];
  revisions: MediaLineageLink[];
  derivatives: MediaLineageLink[];
}

export interface BubbleMediaChip {
  kind: "examined" | "preexisting" | "updated";
  mediaId: string;
  label: string;
  rawPath: string;
  targetEventId?: string;
  rev?: number;
}

export interface BubbleMediaPlan {
  cards: MediaAssetEntry[];
  chips: BubbleMediaChip[];
}

export interface MediaEventRefItem {
  kind: "created" | "examined" | "preexisting" | "updated" | "pending";
  mediaId: string;
  label: string;
  rawPath: string;
  targetEventId?: string;
  rev?: number;
}

export interface MediaLedger {
  assetsById: Map<string, MediaAssetEntry>;
  orderedAssets: MediaAssetEntry[];
  createdAssets: MediaAssetEntry[];
  examinedRefs: BubbleMediaChip[];
  preexistingRefs: MediaAssetEntry[];
  byBubbleEventId: Map<string, BubbleMediaPlan>;
  byEventId: Map<string, MediaEventRefItem[]>;
  pendingByAgentId: Map<string, MediaAssetEntry[]>;
  createdCount: number;
  examinedCount: number;
  preexistingCount: number;
  duplicatesPrevented: number;
}

export interface MessageAttachmentLike {
  kind: "image" | "file";
  label: string;
  path?: string;
}

export interface MediaLedgerSessionMeta {
  workspacePath?: string;
  labelMap?: Map<string, string>;
  agents?: ReadonlyArray<{ id: string; label?: string }>;
  messageAttachmentsByEventId?: ReadonlyMap<string, ReadonlyArray<MessageAttachmentLike>>;
}

export interface MediaCardBatchGroup {
  mode: "empty" | "single" | "gallery";
  visibleCards: MediaAssetEntry[];
  overflowCards: MediaAssetEntry[];
  overflowCount: number;
  allCards: MediaAssetEntry[];
}

export interface BubbleChipGroups {
  inlineChips: BubbleMediaChip[];
  groupedExaminedChips: BubbleMediaChip[];
  updatedChips: BubbleMediaChip[];
  preexistingChips: BubbleMediaChip[];
}

export interface MediaLightboxSlideData {
  mediaId: string;
  label: string;
  rawPath: string;
  origin: "created" | "preexisting";
  status: MediaRefStatus;
  ownerEventId: string;
  creatorLabel: string;
  toolName?: string;
  revision: number;
  versionTag?: string;
  createdTs?: string;
  derivedFromMediaId?: string;
  derivedFromLabel?: string;
  derivedFromOwnerEventId?: string;
  examinedBy: MediaLineageLink[];
  mimeType?: string;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|avif|ico)$/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;
const HUMAN_PROMPT_TOOLS = new Set([
  "ask_question",
  "ask_user",
  "askuserquestion",
  "vscode_askquestions",
  "questioncarousel",
  "elicitationserialized",
]);

function normalizeEndpointId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  return trimmed === "human" ? "ext:human" : trimmed;
}

function isLedgerCommunicationEvent(ev: NormalizedEvent): boolean {
  if (
    ev.kind === "message" ||
    ev.kind === "user_input" ||
    ev.kind === "subagent_spawn" ||
    ev.kind === "subagent_done" ||
    ev.kind === "assistant_turn_end"
  ) {
    return true;
  }
  if (ev.kind === "tool_start") {
    const tool = (ev.toolName ?? "").toLowerCase();
    return (
      HUMAN_PROMPT_TOOLS.has(tool) ||
      tool === "write_agent" ||
      tool === "read_agent"
    );
  }
  return false;
}

function resolveTurnSpeakerId(ev: NormalizedEvent): string {
  if (ev.kind === "user_input" && ev.payload?.isHumanAnswer === true) {
    return "ext:human";
  }
  if (ev.kind === "subagent_done") {
    const childId = normalizeEndpointId(
      ev.targetAgentId && ev.targetAgentId !== ev.agentId
        ? ev.targetAgentId
        : ev.agentId
    );
    return childId || normalizeEndpointId(ev.agentId) || ev.agentId || "root";
  }
  return normalizeEndpointId(ev.agentId) || ev.agentId || "root";
}

function stripWrappingQuotes(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 2; i++) {
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith("`") && s.endsWith("`"))
    ) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function stripQueryAndHash(raw: string): string {
  const qIdx = raw.indexOf("?");
  const hIdx = raw.indexOf("#");
  const cut =
    qIdx >= 0 && hIdx >= 0
      ? Math.min(qIdx, hIdx)
      : qIdx >= 0
        ? qIdx
        : hIdx;
  return cut >= 0 ? raw.slice(0, cut) : raw;
}

function decodeFileUri(raw: string): string | null {
  let body = raw.slice(5);
  try {
    body = decodeURIComponent(body);
  } catch {
    return null;
  }
  if (body.includes("\u0000")) return null;
  if (body.startsWith("//localhost/")) {
    body = body.slice("//localhost".length);
  } else if (body.startsWith("///")) {
    body = body.slice(2);
  } else if (body.startsWith("//") && /^\/\/[a-zA-Z]:[\\/]/.test(body)) {
    body = body.slice(2);
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(body)) {
    body = body.slice(1);
  }
  return body;
}

function normalizePosixSegments(p: string, keepLeadingSlash: boolean): string {
  const parts = p.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!keepLeadingSlash) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  const joined = stack.join("/");
  if (keepLeadingSlash) return `/${joined}`;
  return joined || ".";
}

function normalizeLexicalPath(p: string): string {
  if (/^[a-zA-Z]:\//.test(p)) {
    const drive = p.slice(0, 2);
    const tail = normalizePosixSegments(p.slice(2), true);
    return `${drive}${tail}`;
  }
  if (p.startsWith("//")) {
    const rest = p.slice(2);
    const parts = rest.split("/");
    const server = parts[0] ?? "";
    const share = parts[1] ?? "";
    const tail = parts.slice(2).join("/");
    if (!server) return "/";
    const normTail = tail ? normalizePosixSegments(tail, true) : "";
    if (!share) return `//${server}`;
    return `//${server}/${share}${normTail === "/" ? "" : normTail}`;
  }
  if (p.startsWith("/")) {
    return normalizePosixSegments(p, true);
  }
  return normalizePosixSegments(p, false);
}

/**
 * Pure browser-safe path normalization matching `src/telemetry/media.ts`
 * `normalizeMediaPath` canonical key rules for source-path matching.
 */
export function normalizeClientMediaPathKey(
  rawInput: string,
  workspacePath?: string
): string | null {
  let s = stripWrappingQuotes(rawInput);
  if (!s || s.includes("\u0000")) return null;

  if (/^file:/i.test(s)) {
    const decoded = decodeFileUri(s);
    if (!decoded) return null;
    s = decoded;
  } else if (URL_SCHEME_RE.test(s) && !/^[a-zA-Z]:[\\/]/.test(s)) {
    return null;
  }

  s = stripQueryAndHash(s).trim();
  if (!s) return null;

  s = s.replace(/\\/g, "/");
  if (s.startsWith("//") && !s.startsWith("///")) {
    s = "//" + s.slice(2).replace(/\/+/g, "/");
  } else {
    s = s.replace(/\/+/g, "/");
  }

  const isWinDrive = /^[a-zA-Z]:\//.test(s);
  const isPosixAbs = s.startsWith("/") && !s.startsWith("//");
  const isUnc = s.startsWith("//");
  let normalized = s;

  if (!isWinDrive && !isPosixAbs && !isUnc && workspacePath) {
    const wsClean = stripWrappingQuotes(workspacePath)
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/\/+$/, "");
    if (wsClean) {
      normalized = `${wsClean}/${s}`;
    }
  }

  normalized = normalizeLexicalPath(normalized);
  if (/^[a-zA-Z]:\//.test(normalized) || !normalized.startsWith("/")) {
    return normalized.toLowerCase();
  }
  return normalized;
}

export function extractPathBasename(rawPath: string): string {
  const clean = stripQueryAndHash(stripWrappingQuotes(rawPath)).replace(/\\/g, "/");
  const parts = clean.split("/").filter(Boolean);
  return parts[parts.length - 1] || rawPath.trim() || "image";
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        i += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
        continue;
      }
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Synchronous dependency-free SHA-256 hex digest matching Node `crypto.createHash("sha256")`.
 */
export function sha256HexSync(input: string): string {
  const src = encodeUtf8Bytes(input);
  const bitLen = src.length * 8;
  const paddedLen = Math.ceil((src.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(src);
  buf[src.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => (n >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function computeVersionTag(ev: NormalizedEvent, rev: number): string {
  const ep = normalizeEpoch(ev, 0);
  const stamp = ep > 0 ? Math.trunc(ep) : 0;
  return stamp > 0 ? `${stamp}-r${rev}` : `r${rev}`;
}

function extractSyntheticAttachmentRefs(
  ev: NormalizedEvent,
  attachments: ReadonlyArray<MessageAttachmentLike> | undefined,
  existingRefs: ReadonlyArray<MediaRef>,
  workspacePath?: string,
  mediaIdByPathKey?: ReadonlyMap<string, string>
): MediaRef[] {
  if (!attachments || attachments.length === 0) return [];
  const seenKeys = new Set<string>();
  for (const ref of existingRefs) {
    if (ref.normalizedPath) {
      const k = normalizeClientMediaPathKey(ref.normalizedPath, workspacePath);
      if (k) seenKeys.add(k);
    }
    const rk = normalizeClientMediaPathKey(ref.rawPath, workspacePath);
    if (rk) seenKeys.add(rk);
  }

  const extras: MediaRef[] = [];
  for (const att of attachments) {
    if (att.kind !== "image") continue;
    const raw = (att.path || att.label || "").trim();
    if (!raw) continue;
    if (!IMAGE_EXT_RE.test(stripQueryAndHash(raw))) continue;
    const key = normalizeClientMediaPathKey(raw, workspacePath);
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);

    const label = att.label?.trim() || extractPathBasename(raw);
    const existingId = key ? mediaIdByPathKey?.get(key) : undefined;
    const idSeed = `${ev.sessionId || "default"}\x1f${key || label.toLowerCase()}`;
    extras.push({
      id: existingId ?? `m_${sha256HexSync(idSeed).slice(0, 16)}`,
      rawPath: raw,
      ...(key ? { normalizedPath: key } : {}),
      label,
      action: "attached",
      source: "attachment",
      status: "ready",
    });
  }
  return extras;
}

interface BufferedTurnRef {
  ref: MediaRef;
  sourceEvent: NormalizedEvent;
  order: number;
}

interface PendingToolEntry {
  actorId: string;
  toolCallId: string;
  ref: MediaRef;
  event: NormalizedEvent;
}

function isCreateOrEditAction(action: MediaRef["action"]): boolean {
  return action === "created" || action === "edited";
}

function refStatusRank(status: MediaRefStatus): number {
  switch (status) {
    case "ready":
      return 3;
    case "error":
      return 2;
    case "pending":
    default:
      return 1;
  }
}

function mergeBufferedRef(prev: MediaRef, next: MediaRef): MediaRef {
  const best = refStatusRank(next.status) >= refStatusRank(prev.status) ? next : prev;
  const other = best === next ? prev : next;
  const sourcePaths = Array.from(
    new Set([...(prev.sourcePaths ?? []), ...(next.sourcePaths ?? [])])
  ).slice(0, 8);
  return {
    ...other,
    ...best,
    normalizedPath: best.normalizedPath ?? other.normalizedPath,
    mimeType: best.mimeType ?? other.mimeType,
    toolName: best.toolName ?? other.toolName,
    toolCallId: best.toolCallId ?? other.toolCallId,
    ...(sourcePaths.length > 0 ? { sourcePaths } : {}),
  };
}

function buildLabelLookup(
  events: ReadonlyArray<NormalizedEvent>,
  meta?: MediaLedgerSessionMeta
): Map<string, string> {
  const map = new Map<string, string>();
  if (meta?.labelMap) {
    for (const [k, v] of meta.labelMap.entries()) {
      if (k && v) map.set(k, v);
    }
  }
  if (meta?.agents) {
    for (const a of meta.agents) {
      if (a.id && a.label && !map.has(a.id)) {
        map.set(a.id, a.label);
      }
    }
  }
  for (const ev of events) {
    if (ev.agentId && ev.agentLabel && !map.has(ev.agentId)) {
      map.set(ev.agentId, ev.agentLabel);
    }
  }
  return map;
}

/**
 * Pure deterministic reducer that builds the session-wide Create-Once Media Ledger
 * and Examine-Lineage map from normalized session events.
 */
export function deriveMediaLedger(
  events: ReadonlyArray<NormalizedEvent>,
  sessionMeta?: MediaLedgerSessionMeta
): MediaLedger {
  const workspacePath = sessionMeta?.workspacePath;
  const labelMap = buildLabelLookup(events, sessionMeta);

  const orderedEvents = events
    .map((ev, index) => ({
      ev,
      index,
      epoch: normalizeEpoch(ev, index),
    }))
    .sort((a, b) => (a.epoch !== b.epoch ? a.epoch - b.epoch : a.index - b.index));

  const assetsById = new Map<string, MediaAssetEntry>();
  const orderedAssets: MediaAssetEntry[] = [];
  const mediaIdByPathKey = new Map<string, string>();
  const byBubbleEventId = new Map<string, BubbleMediaPlan>();
  const byEventId = new Map<string, MediaEventRefItem[]>();
  const examinedRefs: BubbleMediaChip[] = [];
  const pendingByAgentId = new Map<string, MediaAssetEntry[]>();

  const pendingByToolCallId = new Map<string, PendingToolEntry>();
  const turnQueueByAgent = new Map<string, BufferedTurnRef[]>();

  let duplicatesPrevented = 0;

  const getOrCreateBubblePlan = (bubbleEventId: string): BubbleMediaPlan => {
    let plan = byBubbleEventId.get(bubbleEventId);
    if (!plan) {
      plan = { cards: [], chips: [] };
      byBubbleEventId.set(bubbleEventId, plan);
    }
    return plan;
  };

  const recordEventRefItem = (eventId: string, item: MediaEventRefItem): void => {
    let list = byEventId.get(eventId);
    if (!list) {
      list = [];
      byEventId.set(eventId, list);
    }
    if (
      !list.some(
        (x) =>
          x.kind === item.kind &&
          x.mediaId === item.mediaId &&
          x.targetEventId === item.targetEventId
      )
    ) {
      list.push(item);
    }
  };

  const indexAssetPathKeys = (entry: MediaAssetEntry): void => {
    if (entry.normalizedPath) {
      const nk = normalizeClientMediaPathKey(entry.normalizedPath, workspacePath);
      if (nk) mediaIdByPathKey.set(nk, entry.mediaId);
      mediaIdByPathKey.set(entry.normalizedPath, entry.mediaId);
    }
    const rk = normalizeClientMediaPathKey(entry.rawPath, workspacePath);
    if (rk) mediaIdByPathKey.set(rk, entry.mediaId);
  };

  const resolveDerivativeSource = (
    ref: MediaRef,
    selfId: string
  ): MediaAssetEntry | undefined => {
    if (!ref.sourcePaths || ref.sourcePaths.length === 0) return undefined;
    for (const rawSrc of ref.sourcePaths) {
      const key = normalizeClientMediaPathKey(rawSrc, workspacePath);
      const sourceId =
        (key ? mediaIdByPathKey.get(key) : undefined) ??
        mediaIdByPathKey.get(rawSrc);
      if (sourceId && sourceId !== selfId) {
        const candidate = assetsById.get(sourceId);
        if (candidate) return candidate;
      }
    }
    return undefined;
  };

  const upsertBufferedItem = (
    actorId: string,
    item: BufferedTurnRef,
    matchedPendingToolCallId?: string
  ): void => {
    let queue = turnQueueByAgent.get(actorId);
    if (!queue) {
      queue = [];
      turnQueueByAgent.set(actorId, queue);
    }

    if (matchedPendingToolCallId) {
      const pendingIdx = queue.findIndex(
        (q) =>
          q.ref.toolCallId === matchedPendingToolCallId &&
          q.ref.status === "pending" &&
          isCreateOrEditAction(q.ref.action)
      );
      if (pendingIdx >= 0) {
        const prev = queue[pendingIdx]!;
        const mergedSourcePaths =
          item.ref.sourcePaths && item.ref.sourcePaths.length > 0
            ? item.ref.sourcePaths
            : prev.ref.sourcePaths;
        queue[pendingIdx] = {
          ref: {
            ...item.ref,
            ...(mergedSourcePaths?.length ? { sourcePaths: mergedSourcePaths } : {}),
            toolName: item.ref.toolName ?? prev.ref.toolName,
          },
          sourceEvent: item.sourceEvent,
          order: prev.order,
        };
        return;
      }
    }

    // Intra-turn toolCallId dedup (e.g. tool_start + tool_end for same read_file)
    if (item.ref.toolCallId) {
      const sameCallIdx = queue.findIndex(
        (q) =>
          q.ref.toolCallId === item.ref.toolCallId &&
          q.ref.id === item.ref.id &&
          q.ref.action === item.ref.action
      );
      if (sameCallIdx >= 0) {
        const prev = queue[sameCallIdx]!;
        queue[sameCallIdx] = {
          ref: mergeBufferedRef(prev.ref, item.ref),
          sourceEvent:
            refStatusRank(item.ref.status) >= refStatusRank(prev.ref.status)
              ? item.sourceEvent
              : prev.sourceEvent,
          order: prev.order,
        };
        return;
      }
    }

    queue.push(item);
  };

  const processTurnBatch = (
    items: BufferedTurnRef[],
    turnAnchorId: string,
    anchorEvent: NormalizedEvent,
    speakerId: string
  ): void => {
    if (items.length === 0) return;

    // Sort within the turn so creations/edits run before examined/referenced refs
    const sorted = [...items].sort((a, b) => {
      const aPri = isCreateOrEditAction(a.ref.action) ? 0 : 1;
      const bPri = isCreateOrEditAction(b.ref.action) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.order - b.order;
    });

    const bubblePlan = getOrCreateBubblePlan(turnAnchorId);

    for (const { ref, sourceEvent } of sorted) {
      const actorDisplay = formatActorName(
        speakerId,
        labelMap,
        anchorEvent.agentLabel ?? sourceEvent.agentLabel
      );
      const ts = anchorEvent.ts || sourceEvent.ts;
      const toolName = ref.toolName ?? sourceEvent.toolName;
      const effectiveStatus: MediaRefStatus = isErrorEvent(sourceEvent)
        ? "error"
        : ref.status;

      // 1. Unresolved pending skeleton attached to bubble
      if (effectiveStatus === "pending" && isCreateOrEditAction(ref.action)) {
        if (!bubblePlan.cards.some((c) => c.mediaId === ref.id)) {
          bubblePlan.cards.push({
            mediaId: ref.id,
            rawPath: ref.rawPath,
            normalizedPath: ref.normalizedPath,
            label: ref.label || extractPathBasename(ref.rawPath),
            mimeType: ref.mimeType,
            origin: "created",
            status: "pending",
            ownerEventId: turnAnchorId,
            creatorId: speakerId,
            creatorLabel: actorDisplay,
            createdTs: ts,
            toolName,
            revision: 1,
            versionTag: "",
            examinedBy: [],
            revisions: [],
            derivatives: [],
          });
        }
        recordEventRefItem(sourceEvent.id, {
          kind: "pending",
          mediaId: ref.id,
          label: ref.label || extractPathBasename(ref.rawPath),
          rawPath: ref.rawPath,
          targetEventId: turnAnchorId,
        });
        continue;
      }

      // 2. Creation / Edit action
      if (isCreateOrEditAction(ref.action)) {
        const existing = assetsById.get(ref.id);

        if (!existing) {
          const sourceAsset = resolveDerivativeSource(ref, ref.id);
          const vTag = computeVersionTag(sourceEvent, 1);
          const entry: MediaAssetEntry = {
            mediaId: ref.id,
            rawPath: ref.rawPath,
            normalizedPath: ref.normalizedPath,
            label: ref.label || extractPathBasename(ref.rawPath),
            mimeType: ref.mimeType,
            origin: "created",
            status: effectiveStatus,
            ownerEventId: turnAnchorId,
            creatorId: speakerId,
            creatorLabel: actorDisplay,
            createdTs: ts,
            toolName,
            revision: 1,
            versionTag: vTag,
            ...(sourceAsset
              ? {
                  derivedFromMediaId: sourceAsset.mediaId,
                  derivedFromLabel: sourceAsset.label,
                }
              : {}),
            examinedBy: [],
            revisions: [
              { eventId: turnAnchorId, agentLabel: actorDisplay, toolName, ts, rev: 1 },
            ],
            derivatives: [],
          };

          assetsById.set(entry.mediaId, entry);
          orderedAssets.push(entry);
          indexAssetPathKeys(entry);

          if (sourceAsset) {
            sourceAsset.derivatives.push({
              eventId: turnAnchorId,
              agentLabel: actorDisplay,
              toolName,
              ts,
            });
          }

          bubblePlan.cards.push(entry);
          recordEventRefItem(sourceEvent.id, {
            kind: "created",
            mediaId: entry.mediaId,
            label: entry.label,
            rawPath: entry.rawPath,
            targetEventId: turnAnchorId,
          });
          continue;
        }

        // Pre-existing file overwritten in place -> promote to created at this turn
        if (existing.origin === "preexisting") {
          existing.priorExaminations = [
            ...(existing.priorExaminations ?? []),
            ...existing.examinedBy,
          ];
          existing.examinedBy = [];
          existing.origin = "created";
          existing.ownerEventId = turnAnchorId;
          existing.creatorId = speakerId;
          existing.creatorLabel = actorDisplay;
          existing.createdTs = ts;
          existing.toolName = toolName ?? existing.toolName;
          existing.status = effectiveStatus;
          existing.revision += 1;
          existing.versionTag = computeVersionTag(sourceEvent, existing.revision);
          existing.revisions.push({
            eventId: turnAnchorId,
            agentLabel: actorDisplay,
            toolName,
            ts,
            rev: existing.revision,
          });

          if (!existing.derivedFromMediaId) {
            const sourceAsset = resolveDerivativeSource(ref, existing.mediaId);
            if (sourceAsset) {
              existing.derivedFromMediaId = sourceAsset.mediaId;
              existing.derivedFromLabel = sourceAsset.label;
              sourceAsset.derivatives.push({
                eventId: turnAnchorId,
                agentLabel: actorDisplay,
                toolName,
                ts,
              });
            }
          }

          if (!bubblePlan.cards.some((c) => c.mediaId === existing.mediaId)) {
            bubblePlan.cards.push(existing);
          }
          recordEventRefItem(sourceEvent.id, {
            kind: "created",
            mediaId: existing.mediaId,
            label: existing.label,
            rawPath: existing.rawPath,
            targetEventId: turnAnchorId,
            rev: existing.revision,
          });
          continue;
        }

        // Already created -> in-place overwrite (zero duplicate card; bump revision)
        duplicatesPrevented += 1;
        existing.revision += 1;
        existing.versionTag = computeVersionTag(sourceEvent, existing.revision);
        existing.status = effectiveStatus;
        existing.revisions.push({
          eventId: turnAnchorId,
          agentLabel: actorDisplay,
          toolName,
          ts,
          rev: existing.revision,
        });

        if (
          turnAnchorId !== existing.ownerEventId &&
          !bubblePlan.chips.some(
            (c) => c.kind === "updated" && c.mediaId === existing.mediaId
          )
        ) {
          const chip: BubbleMediaChip = {
            kind: "updated",
            mediaId: existing.mediaId,
            label: existing.label,
            rawPath: existing.rawPath,
            targetEventId: existing.ownerEventId,
            rev: existing.revision,
          };
          bubblePlan.chips.push(chip);
          examinedRefs.push(chip);
        }

        recordEventRefItem(sourceEvent.id, {
          kind: "updated",
          mediaId: existing.mediaId,
          label: existing.label,
          rawPath: existing.rawPath,
          targetEventId: existing.ownerEventId,
          rev: existing.revision,
        });
        continue;
      }

      // 3. Examine / Attached / Referenced action
      const existing = assetsById.get(ref.id);

      if (existing && existing.origin === "created") {
        // Same bubble that created it -> no redundant chip
        if (existing.ownerEventId === turnAnchorId) {
          continue;
        }
        // Derivative card in this bubble already links `From <label> ↑`
        if (
          ref.action === "referenced" &&
          bubblePlan.cards.some((c) => c.derivedFromMediaId === existing.mediaId)
        ) {
          continue;
        }

        const alreadyInBubble = bubblePlan.chips.some(
          (c) =>
            (c.kind === "examined" || c.kind === "updated") &&
            c.mediaId === existing.mediaId
        );
        if (!alreadyInBubble) {
          duplicatesPrevented += 1;
          if (!existing.examinedBy.some((l) => l.eventId === turnAnchorId)) {
            existing.examinedBy.push({
              eventId: turnAnchorId,
              agentLabel: actorDisplay,
              toolName,
              ts,
            });
          }
          const chip: BubbleMediaChip = {
            kind: "examined",
            mediaId: existing.mediaId,
            label: existing.label,
            rawPath: existing.rawPath,
            targetEventId: existing.ownerEventId,
          };
          bubblePlan.chips.push(chip);
          examinedRefs.push(chip);
        }

        recordEventRefItem(sourceEvent.id, {
          kind: "examined",
          mediaId: existing.mediaId,
          label: existing.label,
          rawPath: existing.rawPath,
          targetEventId: existing.ownerEventId,
        });
        continue;
      }

      // Unseen or already preexisting -> chip-only
      let preEntry = existing;
      if (!preEntry) {
        preEntry = {
          mediaId: ref.id,
          rawPath: ref.rawPath,
          normalizedPath: ref.normalizedPath,
          label: ref.label || extractPathBasename(ref.rawPath),
          mimeType: ref.mimeType,
          origin: "preexisting",
          status: effectiveStatus,
          ownerEventId: turnAnchorId,
          creatorId: speakerId,
          creatorLabel: actorDisplay,
          createdTs: ts,
          toolName,
          revision: 1,
          versionTag: computeVersionTag(sourceEvent, 1),
          examinedBy: [],
          revisions: [],
          derivatives: [],
        };
        assetsById.set(preEntry.mediaId, preEntry);
        orderedAssets.push(preEntry);
        indexAssetPathKeys(preEntry);
      } else if (
        preEntry.ownerEventId !== turnAnchorId &&
        !preEntry.examinedBy.some((l) => l.eventId === turnAnchorId)
      ) {
        preEntry.examinedBy.push({
          eventId: turnAnchorId,
          agentLabel: actorDisplay,
          toolName,
          ts,
        });
      }

      if (
        !bubblePlan.chips.some(
          (c) => c.kind === "preexisting" && c.mediaId === preEntry.mediaId
        )
      ) {
        bubblePlan.chips.push({
          kind: "preexisting",
          mediaId: preEntry.mediaId,
          label: preEntry.label,
          rawPath: preEntry.rawPath,
          targetEventId: preEntry.ownerEventId,
        });
      }

      recordEventRefItem(sourceEvent.id, {
        kind: "preexisting",
        mediaId: preEntry.mediaId,
        label: preEntry.label,
        rawPath: preEntry.rawPath,
        targetEventId: preEntry.ownerEventId,
      });
    }
  };

  let seqOrder = 0;

  for (const { ev } of orderedEvents) {
    const baseRefs = Array.isArray(ev.mediaRefs) ? ev.mediaRefs : [];
    const attExtras = extractSyntheticAttachmentRefs(
      ev,
      sessionMeta?.messageAttachmentsByEventId?.get(ev.id),
      baseRefs,
      workspacePath,
      mediaIdByPathKey
    );
    const refs = attExtras.length > 0 ? [...baseRefs, ...attExtras] : baseRefs;
    const isComm = isLedgerCommunicationEvent(ev);

    if (!isComm) {
      const actorId = normalizeEndpointId(ev.agentId) || ev.agentId || "root";

      for (const rawRef of refs) {
        const ref: MediaRef = isErrorEvent(ev)
          ? { ...rawRef, status: "error" }
          : rawRef;
        const callId = ref.toolCallId || ev.toolCallId;

        if (
          ev.kind === "tool_start" &&
          ref.status === "pending" &&
          isCreateOrEditAction(ref.action) &&
          callId
        ) {
          const pendingRef = ref.toolCallId ? ref : { ...ref, toolCallId: callId };
          pendingByToolCallId.set(callId, {
            actorId,
            toolCallId: callId,
            ref: pendingRef,
            event: ev,
          });
          upsertBufferedItem(actorId, {
            ref: pendingRef,
            sourceEvent: ev,
            order: seqOrder++,
          });
          continue;
        }

        if (
          ev.kind === "tool_end" &&
          isCreateOrEditAction(ref.action) &&
          callId &&
          pendingByToolCallId.has(callId)
        ) {
          const pending = pendingByToolCallId.get(callId)!;
          pendingByToolCallId.delete(callId);
          const resolvedStatus: MediaRefStatus = isErrorEvent(ev)
            ? "error"
            : ref.status === "pending"
              ? "ready"
              : ref.status;
          upsertBufferedItem(
            pending.actorId,
            {
              ref: { ...ref, toolCallId: callId, status: resolvedStatus },
              sourceEvent: ev,
              order: seqOrder++,
            },
            callId
          );
          continue;
        }

        upsertBufferedItem(actorId, {
          ref,
          sourceEvent: ev,
          order: seqOrder++,
        });
      }

      // Resolve any remaining pending tool_start when matching tool_end carried no creation/edit ref
      if (ev.kind === "tool_end" && ev.toolCallId && pendingByToolCallId.has(ev.toolCallId)) {
        const pending = pendingByToolCallId.get(ev.toolCallId)!;
        pendingByToolCallId.delete(ev.toolCallId);
        const resolvedStatus: MediaRefStatus =
          !isErrorEvent(ev) && pending.ref.normalizedPath ? "ready" : "error";
        upsertBufferedItem(
          pending.actorId,
          {
            ref: { ...pending.ref, status: resolvedStatus },
            sourceEvent: ev,
            order: seqOrder++,
          },
          ev.toolCallId
        );
      }
      continue;
    }

    // Communication event closes the speaker's pending turn buffer and anchors refs
    const speakerId = resolveTurnSpeakerId(ev);
    const buffered = turnQueueByAgent.get(speakerId) ?? [];
    if (buffered.length > 0) {
      turnQueueByAgent.delete(speakerId);
    }

    const combined: BufferedTurnRef[] = [...buffered];
    for (const rawRef of refs) {
      const ref: MediaRef = isErrorEvent(ev)
        ? { ...rawRef, status: "error" }
        : rawRef;
      combined.push({
        ref,
        sourceEvent: ev,
        order: seqOrder++,
      });
    }

    processTurnBatch(combined, ev.id, ev, speakerId);
  }

  // Remaining un-flushed turn items belong to active WorkingDraftItem skeletons / draft cards
  for (const [actorId, remaining] of turnQueueByAgent.entries()) {
    if (remaining.length === 0) continue;
    const draftAnchorId = `draft:${actorId}`;
    const list: MediaAssetEntry[] = [];
    for (const { ref, sourceEvent } of remaining) {
      if (!isCreateOrEditAction(ref.action) && ref.status !== "pending") continue;
      const effectiveStatus: MediaRefStatus = isErrorEvent(sourceEvent)
        ? "error"
        : ref.status;
      const actorDisplay = formatActorName(
        actorId,
        labelMap,
        sourceEvent.agentLabel
      );
      const sourceAsset = resolveDerivativeSource(ref, ref.id);
      const entry: MediaAssetEntry = {
        mediaId: ref.id,
        rawPath: ref.rawPath,
        normalizedPath: ref.normalizedPath,
        label: ref.label || extractPathBasename(ref.rawPath),
        mimeType: ref.mimeType,
        origin: "created",
        status: effectiveStatus,
        ownerEventId: draftAnchorId,
        creatorId: actorId,
        creatorLabel: actorDisplay,
        createdTs: sourceEvent.ts,
        toolName: ref.toolName ?? sourceEvent.toolName,
        revision: 1,
        versionTag:
          effectiveStatus === "pending" ? "" : computeVersionTag(sourceEvent, 1),
        ...(sourceAsset
          ? {
              derivedFromMediaId: sourceAsset.mediaId,
              derivedFromLabel: sourceAsset.label,
            }
          : {}),
        examinedBy: [],
        revisions: [],
        derivatives: [],
      };
      if (!list.some((x) => x.mediaId === entry.mediaId)) {
        list.push(entry);
      }
      if (effectiveStatus !== "pending" && !assetsById.has(entry.mediaId)) {
        assetsById.set(entry.mediaId, entry);
        orderedAssets.push(entry);
        indexAssetPathKeys(entry);
      }
    }
    if (list.length > 0) {
      pendingByAgentId.set(actorId, list);
    }
  }

  // Drop empty bubble plans
  for (const [id, plan] of Array.from(byBubbleEventId.entries())) {
    if (plan.cards.length === 0 && plan.chips.length === 0) {
      byBubbleEventId.delete(id);
    }
  }

  const createdAssets = orderedAssets.filter((a) => a.origin === "created");
  const preexistingRefs = orderedAssets.filter((a) => a.origin === "preexisting");

  return {
    assetsById,
    orderedAssets,
    createdAssets,
    examinedRefs,
    preexistingRefs,
    byBubbleEventId,
    byEventId,
    pendingByAgentId,
    createdCount: createdAssets.length,
    examinedCount: examinedRefs.length,
    preexistingCount: preexistingRefs.length,
    duplicatesPrevented,
  };
}

/** Alias matching spec §7 test seam naming. */
export const buildMediaLedger = deriveMediaLedger;

/**
 * Splits a bubble's created media cards into single vs responsive 3-tile + `+N`
 * gallery batches per Spec §3.3.
 */
export function groupBubbleMediaCards(
  cards: ReadonlyArray<MediaAssetEntry>,
  maxVisible = 3
): MediaCardBatchGroup {
  const safeMax = Math.max(1, Math.floor(maxVisible));
  if (cards.length === 0) {
    return {
      mode: "empty",
      visibleCards: [],
      overflowCards: [],
      overflowCount: 0,
      allCards: [],
    };
  }
  if (cards.length === 1) {
    const single = cards[0]!;
    return {
      mode: "single",
      visibleCards: [single],
      overflowCards: [],
      overflowCount: 0,
      allCards: [single],
    };
  }
  const visibleCards = cards.slice(0, safeMax);
  const overflowCards = cards.slice(safeMax);
  return {
    mode: "gallery",
    visibleCards,
    overflowCards,
    overflowCount: overflowCards.length,
    allCards: [...cards],
  };
}

/**
 * Groups `examined` chips behind a collapsible summary toggle when a bubble
 * inspects `>= collapseThreshold` (default 3) already-created images.
 */
export function groupBubbleMediaChips(
  chips: ReadonlyArray<BubbleMediaChip>,
  collapseThreshold = 3
): BubbleChipGroups {
  const examined = chips.filter((c) => c.kind === "examined");
  const updatedChips = chips.filter((c) => c.kind === "updated");
  const preexistingChips = chips.filter((c) => c.kind === "preexisting");

  if (examined.length >= collapseThreshold) {
    return {
      inlineChips: [...updatedChips, ...preexistingChips],
      groupedExaminedChips: examined,
      updatedChips,
      preexistingChips,
    };
  }
  return {
    inlineChips: [...chips],
    groupedExaminedChips: [],
    updatedChips,
    preexistingChips,
  };
}

export function isTallImageDimensions(
  naturalWidth: number,
  naturalHeight: number
): boolean {
  return (
    Number.isFinite(naturalWidth) &&
    Number.isFinite(naturalHeight) &&
    naturalWidth > 0 &&
    naturalHeight > 0 &&
    naturalHeight / naturalWidth > 1.35
  );
}

export function getBubbleMediaSuppressedPaths(
  plan: BubbleMediaPlan | undefined,
  workspacePath?: string
): Set<string> {
  const suppressed = new Set<string>();
  if (!plan) return suppressed;
  for (const card of plan.cards) {
    if (card.rawPath) {
      const k = normalizeClientMediaPathKey(card.rawPath, workspacePath);
      if (k) suppressed.add(k);
      suppressed.add(card.rawPath.trim().toLowerCase());
    }
    if (card.label) suppressed.add(card.label.trim().toLowerCase());
  }
  for (const chip of plan.chips) {
    if (chip.rawPath) {
      const k = normalizeClientMediaPathKey(chip.rawPath, workspacePath);
      if (k) suppressed.add(k);
      suppressed.add(chip.rawPath.trim().toLowerCase());
    }
    if (chip.label) suppressed.add(chip.label.trim().toLowerCase());
  }
  return suppressed;
}

export function toLightboxSlideData(
  entry: MediaAssetEntry,
  ledgerOrMap?: Pick<MediaLedger, "assetsById"> | ReadonlyMap<string, MediaAssetEntry>
): MediaLightboxSlideData {
  const sourceAsset = entry.derivedFromMediaId
    ? ledgerOrMap instanceof Map
      ? ledgerOrMap.get(entry.derivedFromMediaId)
      : ledgerOrMap && "assetsById" in ledgerOrMap
        ? ledgerOrMap.assetsById.get(entry.derivedFromMediaId)
        : undefined
    : undefined;
  return {
    mediaId: entry.mediaId,
    label: entry.label,
    rawPath: entry.rawPath,
    origin: entry.origin,
    status: entry.status,
    ownerEventId: entry.ownerEventId,
    creatorLabel: entry.creatorLabel || "Agent",
    toolName: entry.toolName,
    revision: entry.revision,
    versionTag: entry.versionTag || undefined,
    createdTs: entry.createdTs,
    derivedFromMediaId: entry.derivedFromMediaId,
    derivedFromLabel: entry.derivedFromLabel,
    ...(sourceAsset?.ownerEventId
      ? { derivedFromOwnerEventId: sourceAsset.ownerEventId }
      : {}),
    examinedBy: entry.examinedBy,
    mimeType: entry.mimeType,
  };
}

export function buildLightboxSlides(
  ledger: MediaLedger,
  opts?: { bubbleEventId?: string }
): MediaLightboxSlideData[] {
  if (opts?.bubbleEventId) {
    const plan = ledger.byBubbleEventId.get(opts.bubbleEventId);
    if (plan && plan.cards.length > 0) {
      return plan.cards
        .filter((c) => c.status !== "pending")
        .map((c) => toLightboxSlideData(c, ledger));
    }
  }
  return ledger.orderedAssets
    .filter((a) => a.status !== "pending")
    .map((a) => toLightboxSlideData(a, ledger));
}
