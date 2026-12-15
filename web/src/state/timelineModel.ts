import type {
  AgentNodeSnapshot,
  NormalizedEvent,
  NormalizedEventKind,
  SessionEventWindow,
} from "../types.js";
import { formatActorName, isErrorEvent, normalizeEpoch } from "../utils.js";

export const WALL_GAP_BREAK_SECONDS = 15;
export const COMPRESSED_GAP_WEIGHT = 8;
export const DENSITY_BUCKET_COUNT = 160;
export const MIN_ZOOM_SPAN = 0.05;
export const PLAY_GAP_MAX_DELAY_MS = 360;

export type TimelineAxisMode = "index" | "wall";
export type TimelinePinKind = "error" | "prompt" | "handoff" | "board";
export type TimelineKindFilter = "all" | "error" | "prompt" | "handoff" | "tools";
export type TimelineSpanStatus =
  | "THINKING"
  | "WORKING"
  | "WAITING"
  | "BLOCKED"
  | "DONE"
  | "IDLE";

export interface TimelineAgentLane {
  agentId: string;
  label: string;
  roleKey: string;
  roleLabel: string;
  parentAgentId?: string;
  depth: number;
  colorIndex: number;
  firstIdx: number;
  lastIdx: number;
  spans: TimelineStateSpan[];
  pins: TimelinePin[];
}

export interface TimelineRoleGroupRow {
  isRoleGroup: true;
  isRoleMember?: false;
  roleKey: string;
  roleLabel: string;
  memberAgentIds: string[];
  memberCount: number;
  expanded: boolean;
  depth: number;
  lane: TimelineAgentLane;
}

export interface TimelineRoleMemberRow {
  isRoleGroup?: false;
  isRoleMember: true;
  parentRoleKey: string;
  depth: 1;
  lane: TimelineAgentLane;
}

export type TimelineDisplayRow = TimelineRoleGroupRow | TimelineRoleMemberRow;

export interface TimelineGroupedView {
  rows: TimelineDisplayRow[];
  arcs: TimelineHandoffArc[];
}

export interface TimelineStateSpan {
  agentId: string;
  status: TimelineSpanStatus;
  startIdx: number;
  endIdx: number;
  startNorm: number;
  endNorm: number;
  summary: string;
  startEpoch: number;
  endEpoch: number;
}

export interface TimelinePin {
  eventId: string;
  index: number;
  agentId: string;
  pinType: TimelinePinKind;
  posNorm: number;
  epoch: number;
  summary: string;
}

export interface TimelineHandoffArc {
  eventId: string;
  index: number;
  fromAgentId: string;
  toAgentId: string;
  fromLaneIdx: number;
  toLaneIdx: number;
  posNorm: number;
  kind: "subagent_spawn" | "subagent_done";
}

export interface TimelineBreakDivider {
  afterIdx: number;
  rawSeconds: number;
  label: string;
  posNorm: number;
}

export interface TimelineDensityBucket {
  posNorm: number;
  widthNorm: number;
  count: number;
  hasThinking: boolean;
  hasTool: boolean;
}

export interface TimelineProjection {
  axis: TimelineAxisMode;
  compressGaps: boolean;
  normByIndex: Float64Array;
  breaks: TimelineBreakDivider[];
  totalSpan: number;
  firstEpoch: number;
  lastEpoch: number;
}

export interface TimelineModel {
  eventCount: number;
  projection: TimelineProjection;
  lanes: TimelineAgentLane[];
  pins: TimelinePin[];
  errorIndices: number[];
  promptIndices: number[];
  handoffIndices: number[];
  boardIndices: number[];
  densityBuckets: TimelineDensityBucket[];
  arcs: TimelineHandoffArc[];
  indexByEventId: Map<string, number>;
}

export interface BuildTimelineModelOptions {
  axis?: TimelineAxisMode;
  compressGaps?: boolean;
  agents?: ReadonlyArray<AgentNodeSnapshot>;
  rootAgentId?: string;
}

export interface TimelineFilterResult {
  active: boolean;
  matchedSet: Set<number>;
  orderedMatches: number[];
}

export interface CursorAnchorMeta {
  id: string;
  epoch: number;
  agentId: string;
  kind: NormalizedEventKind;
  baseToolCallId?: string;
}

export interface TimelineCursorState {
  sessionId: string;
  liveTail: boolean;
  cursorIndex: number;
  anchor: CursorAnchorMeta | null;
  newEventsCount: number;
  newErrorEventIds: string[];
  newLiveErrorEventId: string | null;
  evicted: boolean;
  evictedNotice: string | null;
  lastKnownTailId: string | null;
}

export interface ReconcileCursorInput {
  prev: TimelineCursorState;
  sessionId: string;
  events: ReadonlyArray<NormalizedEvent>;
  indexByEventId?: Map<string, number>;
  eventWindow?: SessionEventWindow;
}

const HUMAN_PROMPT_TOOLS = new Set([
  "ask_question",
  "ask_user",
  "askuserquestion",
  "vscode_askquestions",
  "questioncarousel",
  "elicitationserialized",
  "ask_human",
  "agent_studio_ask_human",
  "mcp__agent-studio__ask_human",
  "agent-studio/ask_human",
]);

function isHumanPromptToolName(toolName?: string): boolean {
  if (!toolName) return false;
  return HUMAN_PROMPT_TOOLS.has(toolName.trim().toLowerCase());
}

/**
 * Classifies a normalized event into a non-drop priority pin category, or `null`
 * for routine events that coalesce into density buckets.
 */
export function classifyTimelineEvent(
  ev: Pick<NormalizedEvent, "kind" | "toolName" | "summary" | "payload">
): TimelinePinKind | null {
  const p = ev.payload;
  const isErr =
    isErrorEvent(ev) ||
    p?.status === "error" ||
    p?.denied === true ||
    p?.failed === true;
  if (isErr) return "error";

  const isPromptMsg =
    ev.kind === "message" &&
    (Boolean(p?.waitingReason) ||
      Boolean(p?.questionPrompt) ||
      p?.ask_human === true ||
      ev.toolName?.toLowerCase().includes("ask_human") === true);

  if (
    ev.kind === "user_input" ||
    p?.pendingPrompt === true ||
    isPromptMsg ||
    (ev.kind === "tool_start" && isHumanPromptToolName(ev.toolName))
  ) {
    return "prompt";
  }

  if (ev.kind === "subagent_spawn" || ev.kind === "subagent_done") {
    return "handoff";
  }

  if (ev.kind === "board_mutation") {
    return "board";
  }

  return null;
}

export function formatBreakDividerLabel(rawSeconds: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(rawSeconds) ? rawSeconds : 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins > 0) {
    return secs > 0 ? `|| ${mins}m ${secs}s` : `|| ${mins}m`;
  }
  return `|| ${secs}s`;
}

/**
 * Computes normalized [0..1] event positions and collapsed `>15s` idle break dividers.
 */
export function buildTimelineProjection(
  events: ReadonlyArray<NormalizedEvent>,
  axis: TimelineAxisMode = "wall",
  compressGaps = true
): TimelineProjection {
  const n = events.length;
  if (n === 0) {
    return {
      axis,
      compressGaps,
      normByIndex: new Float64Array(0),
      breaks: [],
      totalSpan: 0,
      firstEpoch: 0,
      lastEpoch: 0,
    };
  }

  const firstEv = events[0]!;
  const lastEv = events[n - 1]!;
  const firstEpoch = normalizeEpoch(firstEv, 0);
  const lastEpoch = Math.max(firstEpoch, normalizeEpoch(lastEv, n - 1));

  if (n === 1) {
    return {
      axis,
      compressGaps,
      normByIndex: new Float64Array([1]),
      breaks: [],
      totalSpan: 1,
      firstEpoch,
      lastEpoch,
    };
  }

  if (axis === "index") {
    const normByIndex = new Float64Array(n);
    const denom = n - 1;
    for (let i = 0; i < n; i++) {
      normByIndex[i] = i / denom;
    }
    return {
      axis,
      compressGaps,
      normByIndex,
      breaks: [],
      totalSpan: denom,
      firstEpoch,
      lastEpoch,
    };
  }

  const mapped = new Float64Array(n);
  const rawBreaks: Array<{ afterIdx: number; rawSeconds: number; midMapped: number }> = [];
  let prevEpoch = firstEpoch;

  for (let i = 1; i < n; i++) {
    const ev = events[i]!;
    const rawEpoch = normalizeEpoch(ev, i);
    const rawDt = rawEpoch - prevEpoch;
    const dt = Math.max(0.2, Number.isFinite(rawDt) ? rawDt : 0.2);
    prevEpoch = rawEpoch >= prevEpoch ? rawEpoch : prevEpoch + 0.2;

    const prevMapped = mapped[i - 1]!;
    if (compressGaps && dt > WALL_GAP_BREAK_SECONDS) {
      rawBreaks.push({
        afterIdx: i - 1,
        rawSeconds: dt,
        midMapped: prevMapped + COMPRESSED_GAP_WEIGHT / 2,
      });
      mapped[i] = prevMapped + COMPRESSED_GAP_WEIGHT;
    } else {
      mapped[i] = prevMapped + dt;
    }
  }

  const totalSpan = Math.max(0.2, mapped[n - 1]!);
  const normByIndex = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    normByIndex[i] = mapped[i]! / totalSpan;
  }
  normByIndex[0] = 0;
  normByIndex[n - 1] = 1;

  const breaks: TimelineBreakDivider[] = rawBreaks.map((b) => ({
    afterIdx: b.afterIdx,
    rawSeconds: b.rawSeconds,
    label: formatBreakDividerLabel(b.rawSeconds),
    posNorm: b.midMapped / totalSpan,
  }));

  return {
    axis,
    compressGaps,
    normByIndex,
    breaks,
    totalSpan,
    firstEpoch,
    lastEpoch,
  };
}

/**
 * `O(log N)` binary search returning the nearest event index for a normalized `[0..1]` position.
 */
export function indexFromNormalizedPos(
  projection: TimelineProjection,
  frac: number
): number {
  const norm = projection.normByIndex;
  const n = norm.length;
  if (n === 0) return -1;
  if (n === 1) return 0;

  const target = Math.max(0, Math.min(1, Number.isFinite(frac) ? frac : 0));
  if (target <= norm[0]!) return 0;
  if (target >= norm[n - 1]!) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = norm[mid]!;
    if (val === target) return mid;
    if (val < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const right = Math.min(n - 1, Math.max(0, lo));
  const left = Math.max(0, right - 1);
  const dLeft = Math.abs(target - norm[left]!);
  const dRight = Math.abs(norm[right]! - target);
  return dLeft <= dRight ? left : right;
}

interface MutableLaneState {
  agentId: string;
  label: string;
  explicitRole?: string;
  parentAgentId?: string;
  firstIdx: number;
  lastIdx: number;
  spans: TimelineStateSpan[];
  pins: TimelinePin[];
  openToolCount: number;
  activeChildren: Set<string>;
  hasBlocker: boolean;
  waitingReason: string | null;
  reportedDone: boolean;
  lastBreakCount: number;
}

const GENERIC_ROLE_SLUGS = new Set([
  "specialist-subagent",
  "specialist",
  "specialist-agent",
  "sub-agent",
  "subagent",
  "assistant",
  "task",
  "runsubagent",
  "agent",
  "worker",
  "adhoc",
  "ad-hoc",
  "explore",
  "general-purpose",
  "general",
]);

const IDE_PREFIX_TOKENS = new Set(["ag", "cc", "gh", "vsc", "av", "vs", "mc"]);

function normRoleSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripRoleIdePrefix(slug: string): string {
  return slug.replace(/^(?:ag|cc|gh|vsc|av|vs|mc)-/, "");
}

function stripTimelineInstanceSuffix(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(
        /(?:\s+#?\d+|\s*\(\d+\)|[-_:](?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[0-9a-f]*\d)[0-9a-f]{6,}|[0-9a-f]{8,}|run[-_:]?\d+|\d+)|#\d+)$/i,
        ""
      )
      .trim();
    if (next === s || !next) break;
    s = next;
  }
  return s;
}

function isOpaqueTimelineActorId(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
    return true;
  }
  // Strip IDE prefix before stripping instance suffixes so `ag-a1b2c3d4` and `cc-12345` stay opaque
  const withoutIde = stripRoleIdePrefix(normRoleSlug(s));
  if (!withoutIde) return true;
  const stripped = stripTimelineInstanceSuffix(withoutIde);
  if (!stripped) return true;
  if (/^(?:agent-|subagent-|run-|task-)?(?:(?=[0-9a-f]*\d)[0-9a-f]{6,}|[0-9a-f]{8,})$/i.test(stripped)) {
    return true;
  }
  return /^\d+$/.test(stripped);
}

function isGenericRolePlaceholder(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const s = stripRoleIdePrefix(normRoleSlug(stripTimelineInstanceSuffix(raw)));
  return !s || GENERIC_ROLE_SLUGS.has(s);
}

function formatRoleLabel(raw: string, slug: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return formatActorName(slug);
  if (/[-_]/.test(trimmed) || trimmed === trimmed.toLowerCase()) {
    return formatActorName(slug);
  }
  return trimmed;
}

function resolveTimelineLaneRole(
  agentId: string,
  rootId: string,
  laneLabel: string,
  explicitRole?: string,
  agentSnapshot?: AgentNodeSnapshot,
  labelMap?: Map<string, string>
): { roleKey: string; roleLabel: string } {
  if (agentId === rootId) {
    return {
      roleKey: "root",
      roleLabel: laneLabel || formatActorName(agentId, labelMap, agentSnapshot?.label),
    };
  }

  const guardNonRootKey = (slug: string): string =>
    slug === "root" ? "sub:root" : slug;

  const tryCandidate = (
    raw: string | undefined | null,
    rejectGeneric: boolean
  ): { roleKey: string; roleLabel: string } | null => {
    const text = raw?.trim() ?? "";
    if (!text) return null;
    if (isOpaqueTimelineActorId(text)) return null;
    const stripped = stripTimelineInstanceSuffix(text);
    if (!stripped || isOpaqueTimelineActorId(stripped)) return null;
    if (rejectGeneric && isGenericRolePlaceholder(stripped)) return null;
    const slug = stripRoleIdePrefix(normRoleSlug(stripped));
    if (!slug || IDE_PREFIX_TOKENS.has(slug)) return null;
    const safeKey = guardNonRootKey(slug);
    return {
      roleKey: safeKey,
      roleLabel: formatRoleLabel(stripped, slug),
    };
  };

  // 1. Explicit role metadata from AgentNodeSnapshot or subagent_spawn payload
  const roleCand =
    tryCandidate(agentSnapshot?.role, true) ?? tryCandidate(explicitRole, true);
  if (roleCand) return roleCand;

  // 2. Normalized agentId (stripping trailing -1, -2, _3, #2, UUID/hex suffixes)
  const idCand = tryCandidate(agentId, true);
  if (idCand) return idCand;

  // 3. Explicit label from AgentNodeSnapshot / labelMap / event label
  const labelCand =
    tryCandidate(agentSnapshot?.label, true) ??
    tryCandidate(labelMap?.get(agentId), true) ??
    tryCandidate(laneLabel, true);
  if (labelCand) return labelCand;

  // 4. Generic non-opaque fallback (e.g. worker-1 / worker-2 when no role metadata exists)
  const genericFallback =
    tryCandidate(agentId, false) ??
    tryCandidate(agentSnapshot?.label, false) ??
    tryCandidate(laneLabel, false);
  if (genericFallback) return genericFallback;

  const fallbackSlug = guardNonRootKey(normRoleSlug(agentId) || agentId);
  return {
    roleKey: fallbackSlug,
    roleLabel: laneLabel || formatActorName(agentId, labelMap),
  };
}

function resolveRootAgentId(
  events: ReadonlyArray<NormalizedEvent>,
  options?: BuildTimelineModelOptions
): string {
  if (options?.rootAgentId) return options.rootAgentId;
  const flaggedRoot = options?.agents?.find(
    (a) => (a as AgentNodeSnapshot & { isRoot?: boolean }).isRoot
  )?.id;
  if (flaggedRoot) return flaggedRoot;

  for (const ev of events) {
    if (ev.agentId === "root" && !ev.parentAgentId) return "root";
  }
  for (const ev of events) {
    if (
      ev.agentId &&
      ev.agentId !== "human" &&
      ev.agentId !== "ext:human" &&
      !ev.agentId.startsWith("ext:") &&
      !ev.parentAgentId
    ) {
      return ev.agentId;
    }
  }
  return "root";
}

function computeAgentDepth(
  agentId: string,
  rootId: string,
  laneById: Map<string, MutableLaneState>
): number {
  if (agentId === rootId) return 0;
  let depth = 0;
  let curId: string | undefined = agentId;
  const visited = new Set<string>();
  while (curId && curId !== rootId && !visited.has(curId)) {
    visited.add(curId);
    const parentId: string | undefined = laneById.get(curId)?.parentAgentId;
    if (!parentId) return Math.max(1, depth);
    depth += 1;
    curId = parentId;
  }
  return depth;
}

/**
 * Builds the complete derived timeline model in a single `O(N)` pass over `events`.
 */
export function buildTimelineModel(
  events: ReadonlyArray<NormalizedEvent>,
  options?: BuildTimelineModelOptions
): TimelineModel {
  const axis: TimelineAxisMode = options?.axis ?? "wall";
  const compressGaps = options?.compressGaps ?? true;
  const projection = buildTimelineProjection(events, axis, compressGaps);
  const n = events.length;

  const indexByEventId = new Map<string, number>();
  const pins: TimelinePin[] = [];
  const errorIndices: number[] = [];
  const promptIndices: number[] = [];
  const handoffIndices: number[] = [];
  const boardIndices: number[] = [];

  if (n === 0) {
    return {
      eventCount: 0,
      projection,
      lanes: [],
      pins,
      errorIndices,
      promptIndices,
      handoffIndices,
      boardIndices,
      densityBuckets: [],
      arcs: [],
      indexByEventId,
    };
  }

  const rootId = resolveRootAgentId(events, options);
  const labelMap = new Map<string, string>();
  const parentSeedMap = new Map<string, string>();
  const agentSnapshotMap = new Map<string, AgentNodeSnapshot>();
  if (options?.agents) {
    for (const a of options.agents) {
      agentSnapshotMap.set(a.id, a);
      if (a.label) labelMap.set(a.id, a.label);
      if (a.parentAgentId) parentSeedMap.set(a.id, a.parentAgentId);
    }
  }

  const laneById = new Map<string, MutableLaneState>();
  const rawArcs: Array<{
    eventId: string;
    index: number;
    fromAgentId: string;
    toAgentId: string;
    posNorm: number;
    kind: "subagent_spawn" | "subagent_done";
  }> = [];

  const densityCounts = new Int32Array(DENSITY_BUCKET_COUNT);
  const densityThinking = new Uint8Array(DENSITY_BUCKET_COUNT);
  const densityTool = new Uint8Array(DENSITY_BUCKET_COUNT);

  const ensureLane = (
    agentId: string,
    idx: number,
    explicitLabel?: string,
    parentAgentId?: string,
    explicitRole?: string
  ): MutableLaneState => {
    let lane = laneById.get(agentId);
    if (!lane) {
      const resolvedParent = parentAgentId ?? parentSeedMap.get(agentId);
      const label = formatActorName(agentId, labelMap, explicitLabel);
      lane = {
        agentId,
        label,
        ...(explicitRole ? { explicitRole } : {}),
        parentAgentId: resolvedParent && resolvedParent !== agentId ? resolvedParent : undefined,
        firstIdx: idx,
        lastIdx: idx,
        spans: [],
        pins: [],
        openToolCount: 0,
        activeChildren: new Set<string>(),
        hasBlocker: false,
        waitingReason: null,
        reportedDone: false,
        lastBreakCount: 0,
      };
      laneById.set(agentId, lane);
    } else {
      if (explicitLabel && (lane.label === lane.agentId || lane.label === "Subagent")) {
        lane.label = formatActorName(agentId, labelMap, explicitLabel);
      }
      if (explicitRole && !lane.explicitRole) {
        lane.explicitRole = explicitRole;
      }
      if (parentAgentId && !lane.parentAgentId && parentAgentId !== agentId) {
        lane.parentAgentId = parentAgentId;
      }
      if (idx < lane.firstIdx) lane.firstIdx = idx;
      if (idx > lane.lastIdx) lane.lastIdx = idx;
    }
    return lane;
  };

  const pushSpan = (
    lane: MutableLaneState,
    status: TimelineSpanStatus,
    idx: number,
    posNorm: number,
    epoch: number,
    summary: string,
    breakCount: number
  ): void => {
    const prev = lane.spans[lane.spans.length - 1];
    if (prev && prev.status === status && lane.lastBreakCount === breakCount) {
      prev.endIdx = idx;
      prev.endNorm = posNorm;
      prev.endEpoch = epoch;
      if (summary) prev.summary = summary;
      lane.lastBreakCount = breakCount;
      return;
    }
    if (prev && lane.lastBreakCount === breakCount) {
      prev.endNorm = posNorm;
      prev.endEpoch = epoch;
    }
    lane.spans.push({
      agentId: lane.agentId,
      status,
      startIdx: idx,
      endIdx: idx,
      startNorm: posNorm,
      endNorm: posNorm,
      summary,
      startEpoch: epoch,
      endEpoch: epoch,
    });
    lane.lastBreakCount = breakCount;
  };

  const computeLaneStatus = (lane: MutableLaneState): TimelineSpanStatus => {
    if (lane.hasBlocker) return "BLOCKED";
    if (lane.waitingReason) return "WAITING";
    if (lane.openToolCount > 0) return "WORKING";
    if (lane.activeChildren.size > 0) return "WAITING";
    if (lane.reportedDone) return "DONE";
    return "THINKING";
  };

  const breaks = projection.breaks;
  let breakPtr = 0;

  for (let i = 0; i < n; i++) {
    const ev = events[i]!;
    indexByEventId.set(ev.id, i);
    while (breakPtr < breaks.length && breaks[breakPtr]!.afterIdx < i) {
      breakPtr += 1;
    }

    const posNorm = projection.normByIndex[i] ?? 0;
    const epoch = normalizeEpoch(ev, i);
    const actorId = ev.agentId || rootId;
    const lane = ensureLane(actorId, i, ev.agentLabel, ev.parentAgentId);

    const pinType = classifyTimelineEvent(ev);
    if (pinType) {
      const pin: TimelinePin = {
        eventId: ev.id,
        index: i,
        agentId: actorId,
        pinType,
        posNorm,
        epoch,
        summary: ev.summary || ev.kind,
      };
      pins.push(pin);
      lane.pins.push(pin);
      if (pinType === "error") errorIndices.push(i);
      else if (pinType === "prompt") promptIndices.push(i);
      else if (pinType === "handoff") handoffIndices.push(i);
      else if (pinType === "board") boardIndices.push(i);
    } else {
      const bucketIdx = Math.min(
        DENSITY_BUCKET_COUNT - 1,
        Math.max(0, Math.floor(posNorm * DENSITY_BUCKET_COUNT))
      );
      densityCounts[bucketIdx] = (densityCounts[bucketIdx] ?? 0) + 1;
      if (ev.kind === "thinking_start") {
        densityThinking[bucketIdx] = 1;
      } else if (ev.kind === "tool_start" || ev.kind === "tool_end") {
        densityTool[bucketIdx] = 1;
      }
    }

    const err = pinType === "error";
    let statusOverride: TimelineSpanStatus | null = null;

    switch (ev.kind) {
      case "session_start": {
        lane.reportedDone = false;
        statusOverride = err ? "BLOCKED" : "THINKING";
        break;
      }
      case "user_input": {
        lane.reportedDone = false;
        lane.hasBlocker = err;
        lane.waitingReason = null;
        statusOverride = err ? "BLOCKED" : "THINKING";
        break;
      }
      case "thinking_start": {
        lane.reportedDone = false;
        lane.hasBlocker = err;
        statusOverride = err ? "BLOCKED" : "THINKING";
        break;
      }
      case "tool_start": {
        const isSelfDaemon = ev.payload?.isSelfDaemon === true;
        lane.reportedDone = false;
        lane.hasBlocker = err;
        if (err) {
          statusOverride = "BLOCKED";
        } else if (isHumanPromptToolName(ev.toolName) || ev.payload?.pendingPrompt === true) {
          lane.waitingReason = "user";
          statusOverride = "WAITING";
        } else if (!isSelfDaemon) {
          lane.openToolCount += 1;
          if (ev.payload?.isConfirmed === false) {
            lane.waitingReason = "tool_approval";
            statusOverride = "WAITING";
          } else {
            statusOverride = "WORKING";
          }
        }
        break;
      }
      case "tool_end": {
        lane.openToolCount = Math.max(0, lane.openToolCount - 1);
        if (lane.waitingReason === "tool_approval") {
          lane.waitingReason = null;
        }
        if (err) {
          lane.hasBlocker = true;
          statusOverride = "BLOCKED";
        } else {
          lane.hasBlocker = false;
          statusOverride = computeLaneStatus(lane);
        }
        break;
      }
      case "subagent_spawn": {
        const childId =
          ev.targetAgentId ||
          (typeof ev.payload?.targetAgentId === "string" && ev.payload.targetAgentId) ||
          "subagent";
        const childRole =
          (typeof ev.payload?.role === "string" && ev.payload.role.trim()) ||
          (typeof ev.payload?.agentType === "string" && ev.payload.agentType.trim()) ||
          undefined;
        const childLabel =
          (typeof ev.payload?.agentLabel === "string" && ev.payload.agentLabel.trim()) ||
          childRole ||
          undefined;
        const childLane = ensureLane(childId, i, childLabel, actorId, childRole);
        childLane.reportedDone = false;
        childLane.hasBlocker = err;
        pushSpan(
          childLane,
          err ? "BLOCKED" : "THINKING",
          i,
          posNorm,
          epoch,
          ev.summary || "Spawned",
          breakPtr
        );

        if (err) {
          lane.hasBlocker = true;
          statusOverride = "BLOCKED";
        } else {
          lane.hasBlocker = false;
          lane.activeChildren.add(childId);
          statusOverride = "WAITING";
        }

        rawArcs.push({
          eventId: ev.id,
          index: i,
          fromAgentId: actorId,
          toAgentId: childId,
          posNorm,
          kind: "subagent_spawn",
        });
        break;
      }
      case "subagent_done": {
        if (!ev.targetAgentId && (actorId === "root" || actorId === rootId)) {
          break;
        }
        const doneId =
          ev.targetAgentId && ev.targetAgentId !== actorId ? ev.targetAgentId : actorId;
        const doneLane =
          doneId === actorId ? lane : ensureLane(doneId, i, undefined, actorId);
        doneLane.openToolCount = 0;
        doneLane.waitingReason = null;
        doneLane.reportedDone = true;
        if (ev.payload?.canceled === true) {
          doneLane.hasBlocker = false;
        } else {
          doneLane.hasBlocker = err;
        }
        const doneStatus: TimelineSpanStatus = doneLane.hasBlocker ? "BLOCKED" : "DONE";
        if (doneLane !== lane) {
          pushSpan(
            doneLane,
            doneStatus,
            i,
            posNorm,
            epoch,
            ev.summary || "Completed",
            breakPtr
          );
          lane.activeChildren.delete(doneId);
          statusOverride = computeLaneStatus(lane);
        } else {
          const parentId = doneLane.parentAgentId;
          if (parentId) {
            laneById.get(parentId)?.activeChildren.delete(doneId);
          }
          statusOverride = doneStatus;
        }
        break;
      }
      case "message": {
        lane.hasBlocker = err;
        if (err) {
          statusOverride = "BLOCKED";
        } else if (
          ev.payload?.pendingPrompt === true ||
          ev.payload?.waitingReason ||
          ev.payload?.questionPrompt
        ) {
          lane.waitingReason = "user";
          statusOverride = "WAITING";
        } else {
          statusOverride = "WORKING";
        }
        break;
      }
      case "board_mutation": {
        lane.hasBlocker = err;
        if (err) {
          statusOverride = "BLOCKED";
        } else {
          statusOverride = "WORKING";
        }
        break;
      }
      case "assistant_turn_end": {
        lane.openToolCount = 0;
        lane.waitingReason = null;
        lane.reportedDone = true;
        lane.hasBlocker = err;
        statusOverride = err ? "BLOCKED" : "DONE";
        if (lane.parentAgentId) {
          laneById.get(lane.parentAgentId)?.activeChildren.delete(lane.agentId);
        }
        break;
      }
    }

    pushSpan(
      lane,
      statusOverride ?? computeLaneStatus(lane),
      i,
      posNorm,
      epoch,
      ev.summary || ev.kind,
      breakPtr
    );
  }

  const orderedMutableLanes = Array.from(laneById.values()).sort((a, b) => {
    if (a.agentId === rootId && b.agentId !== rootId) return -1;
    if (b.agentId === rootId && a.agentId !== rootId) return 1;
    return a.firstIdx - b.firstIdx || a.agentId.localeCompare(b.agentId);
  });

  const laneIndexByAgentId = new Map<string, number>();
  const lanes: TimelineAgentLane[] = orderedMutableLanes.map((lane, idx) => {
    laneIndexByAgentId.set(lane.agentId, idx);
    const depth = computeAgentDepth(lane.agentId, rootId, laneById);
    const colorIndex = lane.agentId === rootId ? 0 : 1 + ((idx > 0 ? idx - 1 : 0) % 7);
    const roleMeta = resolveTimelineLaneRole(
      lane.agentId,
      rootId,
      lane.label,
      lane.explicitRole,
      agentSnapshotMap.get(lane.agentId),
      labelMap
    );
    return {
      agentId: lane.agentId,
      label: lane.label,
      roleKey: roleMeta.roleKey,
      roleLabel: roleMeta.roleLabel,
      ...(lane.parentAgentId ? { parentAgentId: lane.parentAgentId } : {}),
      depth,
      colorIndex,
      firstIdx: lane.firstIdx,
      lastIdx: lane.lastIdx,
      spans: lane.spans,
      pins: lane.pins,
    };
  });

  const arcs: TimelineHandoffArc[] = rawArcs.map((arc) => ({
    eventId: arc.eventId,
    index: arc.index,
    fromAgentId: arc.fromAgentId,
    toAgentId: arc.toAgentId,
    fromLaneIdx: laneIndexByAgentId.get(arc.fromAgentId) ?? 0,
    toLaneIdx: laneIndexByAgentId.get(arc.toAgentId) ?? 0,
    posNorm: arc.posNorm,
    kind: arc.kind,
  }));

  const widthNorm = 1 / DENSITY_BUCKET_COUNT;
  const densityBuckets: TimelineDensityBucket[] = [];
  for (let b = 0; b < DENSITY_BUCKET_COUNT; b++) {
    const count = densityCounts[b] ?? 0;
    if (count > 0) {
      densityBuckets.push({
        posNorm: (b + 0.5) * widthNorm,
        widthNorm,
        count,
        hasThinking: densityThinking[b] === 1,
        hasTool: densityTool[b] === 1,
      });
    }
  }

  return {
    eventCount: n,
    projection,
    lanes,
    pins,
    errorIndices,
    promptIndices,
    handoffIndices,
    boardIndices,
    densityBuckets,
    arcs,
    indexByEventId,
  };
}

/**
 * Collapses multi-instance agent lanes by normalized `roleKey` while preserving
 * 100% of pins, ordering merged spans, optionally expanding individual member
 * sub-lanes, and remapping SVG handoff arcs to visible row indices.
 */
export function buildRoleGroupedLanes(
  lanes: ReadonlyArray<TimelineAgentLane>,
  arcs: ReadonlyArray<TimelineHandoffArc>,
  expandedRoleKeys?: ReadonlySet<string>
): TimelineGroupedView {
  if (lanes.length === 0) {
    return { rows: [], arcs: [] };
  }

  const groupOrder: string[] = [];
  const membersByRole = new Map<string, TimelineAgentLane[]>();

  for (const lane of lanes) {
    const key = lane.roleKey || lane.agentId;
    let bucket = membersByRole.get(key);
    if (!bucket) {
      bucket = [];
      membersByRole.set(key, bucket);
      groupOrder.push(key);
    }
    bucket.push(lane);
  }

  const rows: TimelineDisplayRow[] = [];
  const rowIndexByAgentId = new Map<string, number>();

  for (const roleKey of groupOrder) {
    const members = membersByRole.get(roleKey)!;
    const first = members[0]!;
    const memberCount = members.length;

    if (memberCount === 1) {
      const rowIdx = rows.length;
      rows.push({
        isRoleGroup: true,
        roleKey,
        roleLabel: first.roleLabel || first.label,
        memberAgentIds: [first.agentId],
        memberCount: 1,
        expanded: false,
        depth: first.depth,
        lane: first,
      });
      rowIndexByAgentId.set(first.agentId, rowIdx);
      continue;
    }

    const expanded = Boolean(expandedRoleKeys?.has(roleKey));
    const mergedSpans: TimelineStateSpan[] = [];
    const mergedPins: TimelinePin[] = [];
    let firstIdx = first.firstIdx;
    let lastIdx = first.lastIdx;

    for (const m of members) {
      if (m.firstIdx < firstIdx) firstIdx = m.firstIdx;
      if (m.lastIdx > lastIdx) lastIdx = m.lastIdx;
      for (const s of m.spans) mergedSpans.push(s);
      for (const p of m.pins) mergedPins.push(p);
    }

    mergedSpans.sort(
      (a, b) =>
        a.startIdx - b.startIdx ||
        a.endIdx - b.endIdx ||
        a.agentId.localeCompare(b.agentId)
    );
    mergedPins.sort(
      (a, b) => a.index - b.index || a.eventId.localeCompare(b.eventId)
    );

    const roleLabel = first.roleLabel || first.label;
    const groupRowIdx = rows.length;
    rows.push({
      isRoleGroup: true,
      roleKey,
      roleLabel,
      memberAgentIds: members.map((m) => m.agentId),
      memberCount,
      expanded,
      depth: first.depth,
      lane: {
        agentId: `role:${roleKey}`,
        label: roleLabel,
        roleKey,
        roleLabel,
        depth: first.depth,
        colorIndex: first.colorIndex,
        firstIdx,
        lastIdx,
        spans: mergedSpans,
        pins: mergedPins,
      },
    });

    if (expanded) {
      for (const member of members) {
        const memberRowIdx = rows.length;
        rows.push({
          isRoleMember: true,
          parentRoleKey: roleKey,
          depth: 1,
          lane: member,
        });
        rowIndexByAgentId.set(member.agentId, memberRowIdx);
      }
    } else {
      for (const member of members) {
        rowIndexByAgentId.set(member.agentId, groupRowIdx);
      }
    }
  }

  const remappedArcs: TimelineHandoffArc[] = [];
  for (const arc of arcs) {
    const fromLaneIdx = rowIndexByAgentId.get(arc.fromAgentId);
    const toLaneIdx = rowIndexByAgentId.get(arc.toAgentId);
    if (fromLaneIdx === undefined || toLaneIdx === undefined) continue;
    if (fromLaneIdx === toLaneIdx) continue;
    remappedArcs.push({
      ...arc,
      fromLaneIdx,
      toLaneIdx,
    });
  }

  return {
    rows,
    arcs: remappedArcs,
  };
}

export interface TimelineModelMemoizer {
  get(
    events: ReadonlyArray<NormalizedEvent>,
    options?: BuildTimelineModelOptions
  ): TimelineModel;
  clear(): void;
}

/**
 * Caches the derived `TimelineModel` across cursor scrubs, zoom/pan, search typing,
 * and passive crosshair moves unless `(events, axis, compressGaps, rootAgentId, agents)` changes.
 */
export function createTimelineModelMemoizer(): TimelineModelMemoizer {
  let prevEvents: ReadonlyArray<NormalizedEvent> | null = null;
  let prevLen = -1;
  let prevFirstId: string | undefined;
  let prevLastId: string | undefined;
  let prevAxis: TimelineAxisMode = "wall";
  let prevCompress = true;
  let prevRootId: string | undefined;
  let prevAgents: ReadonlyArray<AgentNodeSnapshot> | undefined;
  let prevAgentsLen = -1;
  let cachedModel: TimelineModel | null = null;

  return {
    get(events, options) {
      const axis = options?.axis ?? "wall";
      const compress = options?.compressGaps ?? true;
      const rootId = options?.rootAgentId;
      const agents = options?.agents;
      const agentsLen = agents?.length ?? -1;
      const len = events.length;
      const firstId = len > 0 ? events[0]?.id : undefined;
      const lastId = len > 0 ? events[len - 1]?.id : undefined;

      if (
        cachedModel &&
        prevEvents === events &&
        prevLen === len &&
        prevFirstId === firstId &&
        prevLastId === lastId &&
        prevAxis === axis &&
        prevCompress === compress &&
        prevRootId === rootId &&
        prevAgents === agents &&
        prevAgentsLen === agentsLen
      ) {
        return cachedModel;
      }

      prevEvents = events;
      prevLen = len;
      prevFirstId = firstId;
      prevLastId = lastId;
      prevAxis = axis;
      prevCompress = compress;
      prevRootId = rootId;
      prevAgents = agents;
      prevAgentsLen = agentsLen;
      cachedModel = buildTimelineModel(events, options);
      return cachedModel;
    },
    clear() {
      prevEvents = null;
      prevLen = -1;
      prevFirstId = undefined;
      prevLastId = undefined;
      prevAgents = undefined;
      prevAgentsLen = -1;
      cachedModel = null;
    },
  };
}

/**
 * Dwell-capped Play cadence: silent `>15s` idle gaps fast-forward in `<= 360ms` at `1×`.
 */
export function computeNextPlayDelayMs(
  curEpoch: number,
  nextEpoch: number,
  speed: 1 | 2 | 4
): number {
  const rawDt =
    Number.isFinite(curEpoch) && Number.isFinite(nextEpoch)
      ? nextEpoch - curEpoch
      : 1;
  const dt = Math.max(1, rawDt);
  const baseDelay =
    dt > WALL_GAP_BREAK_SECONDS
      ? PLAY_GAP_MAX_DELAY_MS
      : Math.min(820, Math.max(240, dt * 150));
  return Math.max(110, Math.round(baseDelay / speed));
}

/**
 * Evaluates kind filter + search query across events without dropping temporal context.
 */
export function computeTimelineFilterMatches(
  events: ReadonlyArray<NormalizedEvent>,
  kindFilter: TimelineKindFilter,
  searchQuery: string,
  agentLabels?: Map<string, string>
): TimelineFilterResult {
  const q = searchQuery.trim().toLowerCase();
  const active = kindFilter !== "all" || q.length > 0;
  const matchedSet = new Set<number>();
  const orderedMatches: number[] = [];

  if (!active) {
    return { active: false, matchedSet, orderedMatches };
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (kindFilter !== "all") {
      if (kindFilter === "tools") {
        if (ev.kind !== "tool_start" && ev.kind !== "tool_end") continue;
      } else {
        const pinType = classifyTimelineEvent(ev);
        if (pinType !== kindFilter) continue;
      }
    }

    if (q) {
      const label = ev.agentLabel ?? agentLabels?.get(ev.agentId) ?? "";
      const body = typeof ev.payload?.body === "string" ? ev.payload.body : "";
      const prompt = typeof ev.payload?.prompt === "string" ? ev.payload.prompt : "";
      const hay =
        `${ev.agentId} ${label} ${ev.kind} ${ev.toolName ?? ""} ${ev.summary} ${body} ${prompt}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    matchedSet.add(i);
    orderedMatches.push(i);
  }

  return { active: true, matchedSet, orderedMatches };
}

/**
 * `O(log K)` binary search over sorted event indices for Prev/Next milestone navigation.
 */
export function findAdjacentIndex(
  indices: ReadonlyArray<number>,
  currentIndex: number,
  direction: "prev" | "next",
  wrap = true
): number {
  const len = indices.length;
  if (len === 0) return -1;

  if (direction === "next") {
    let lo = 0;
    let hi = len - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const val = indices[mid]!;
      if (val > currentIndex) {
        found = val;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (found >= 0) return found;
    return wrap ? indices[0]! : -1;
  }

  let lo = 0;
  let hi = len - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = indices[mid]!;
    if (val < currentIndex) {
      found = val;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found >= 0) return found;
  return wrap ? indices[len - 1]! : -1;
}

export type TimelineJumpTarget = "error" | "prompt" | "handoff" | "board" | "match";

export function jumpToTimelineTarget(
  model: TimelineModel,
  currentIndex: number,
  target: TimelineJumpTarget,
  direction: "prev" | "next",
  filterMatches?: ReadonlyArray<number>,
  wrap = true
): number {
  let list: ReadonlyArray<number>;
  switch (target) {
    case "error":
      list = model.errorIndices;
      break;
    case "prompt":
      list = model.promptIndices;
      break;
    case "handoff":
      list = model.handoffIndices;
      break;
    case "board":
      list = model.boardIndices;
      break;
    case "match":
      list = filterMatches ?? [];
      break;
  }
  return findAdjacentIndex(list, currentIndex, direction, wrap);
}

export function extractCursorAnchorMeta(ev: NormalizedEvent): CursorAnchorMeta {
  const rawCallId = ev.toolCallId;
  let baseToolCallId = rawCallId;
  if (
    ev.kind === "subagent_spawn" &&
    rawCallId &&
    ev.targetAgentId &&
    rawCallId.endsWith(`:${ev.targetAgentId}`)
  ) {
    baseToolCallId = rawCallId.slice(0, -(ev.targetAgentId.length + 1)) || rawCallId;
  }
  return {
    id: ev.id,
    epoch: normalizeEpoch(ev, 0),
    agentId: ev.agentId,
    kind: ev.kind,
    ...(baseToolCallId ? { baseToolCallId } : {}),
  };
}

export function createInitialCursorState(
  sessionId = "",
  events: ReadonlyArray<NormalizedEvent> = []
): TimelineCursorState {
  const lastIdx = events.length - 1;
  const tailEv = lastIdx >= 0 ? events[lastIdx] : undefined;
  return {
    sessionId,
    liveTail: true,
    cursorIndex: lastIdx,
    anchor: tailEv ? extractCursorAnchorMeta(tailEv) : null,
    newEventsCount: 0,
    newErrorEventIds: [],
    newLiveErrorEventId: null,
    evicted: false,
    evictedNotice: null,
    lastKnownTailId: tailEv?.id ?? null,
  };
}

/**
 * Matches an Antigravity optimistic `subagent_spawn` event whose deterministic `id`
 * was upgraded once `CREATED_SUBAGENT_RE` resolved the child conversation ID.
 */
export function matchOptimisticSpawnUpgrade(
  events: ReadonlyArray<NormalizedEvent>,
  anchor: CursorAnchorMeta
): number {
  if (anchor.kind !== "subagent_spawn") return -1;
  let prefixMatchIdx = -1;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.kind !== "subagent_spawn") continue;
    if (ev.agentId !== anchor.agentId) continue;
    const evEpoch = normalizeEpoch(ev, i);
    if (Math.abs(evEpoch - anchor.epoch) >= 1) continue;

    if (anchor.baseToolCallId) {
      if (ev.toolCallId === anchor.baseToolCallId) {
        return i;
      }
      if (
        prefixMatchIdx < 0 &&
        ev.toolCallId?.startsWith(`${anchor.baseToolCallId}:`)
      ) {
        prefixMatchIdx = i;
      }
    } else if (ev.targetAgentId) {
      return i;
    }
  }
  return prefixMatchIdx;
}

function findEventIndex(
  events: ReadonlyArray<NormalizedEvent>,
  eventId: string,
  indexByEventId?: Map<string, number>
): number {
  if (indexByEventId) {
    const hit = indexByEventId.get(eventId);
    if (hit !== undefined) return hit;
  }
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.id === eventId) return i;
  }
  return -1;
}

/**
 * Reconciles cursor position across SSE/snapshot updates using `event.id` anchoring,
 * Antigravity optimistic spawn-ID fallback, new-error delta tracking, and ring-buffer
 * eviction fallback.
 */
export function reconcileCursorOnEventsUpdate(
  input: ReconcileCursorInput
): TimelineCursorState {
  const { prev, sessionId, events, indexByEventId, eventWindow } = input;
  const n = events.length;

  if (prev.sessionId !== sessionId) {
    return createInitialCursorState(sessionId, events);
  }

  if (n === 0) {
    return {
      sessionId,
      liveTail: prev.liveTail,
      cursorIndex: -1,
      anchor: null,
      newEventsCount: 0,
      newErrorEventIds: [],
      newLiveErrorEventId: null,
      evicted: false,
      evictedNotice: null,
      lastKnownTailId: null,
    };
  }

  const tailIdx = n - 1;
  const tailEv = events[tailIdx]!;

  if (prev.liveTail) {
    return {
      sessionId,
      liveTail: true,
      cursorIndex: tailIdx,
      anchor: extractCursorAnchorMeta(tailEv),
      newEventsCount: 0,
      newErrorEventIds: [],
      newLiveErrorEventId: null,
      evicted: false,
      evictedNotice: null,
      lastKnownTailId: tailEv.id,
    };
  }

  // Delta tracking for newly appended events since `prev.lastKnownTailId`
  let deltaStart = n;
  if (prev.lastKnownTailId === null) {
    deltaStart = 0;
  } else {
    const prevTailIdx = findEventIndex(events, prev.lastKnownTailId, indexByEventId);
    deltaStart = prevTailIdx >= 0 ? prevTailIdx + 1 : 0;
  }

  const newEventsCount = Math.max(0, n - deltaStart);
  const newErrorEventIds: string[] = [];
  for (let i = deltaStart; i < n; i++) {
    const ev = events[i]!;
    if (classifyTimelineEvent(ev) === "error") {
      newErrorEventIds.push(ev.id);
    }
  }
  let newLiveErrorEventId: string | null = null;
  if (newErrorEventIds.length > 0) {
    newLiveErrorEventId = newErrorEventIds[newErrorEventIds.length - 1]!;
  } else if (
    prev.newLiveErrorEventId &&
    findEventIndex(events, prev.newLiveErrorEventId, indexByEventId) >= 0
  ) {
    newLiveErrorEventId = prev.newLiveErrorEventId;
  }

  if (!prev.anchor) {
    return {
      sessionId,
      liveTail: false,
      cursorIndex: 0,
      anchor: extractCursorAnchorMeta(events[0]!),
      newEventsCount,
      newErrorEventIds,
      newLiveErrorEventId,
      evicted: false,
      evictedNotice: prev.evictedNotice,
      lastKnownTailId: tailEv.id,
    };
  }

  let anchoredIdx = findEventIndex(events, prev.anchor.id, indexByEventId);
  if (anchoredIdx < 0) {
    anchoredIdx = matchOptimisticSpawnUpgrade(events, prev.anchor);
  }

  if (anchoredIdx >= 0) {
    return {
      sessionId,
      liveTail: false,
      cursorIndex: anchoredIdx,
      anchor: extractCursorAnchorMeta(events[anchoredIdx]!),
      newEventsCount,
      newErrorEventIds,
      newLiveErrorEventId,
      evicted: false,
      evictedNotice: prev.evictedNotice,
      lastKnownTailId: tailEv.id,
    };
  }

  const capLabel = eventWindow ? eventWindow.cap.toLocaleString("en-US") : "2,000";
  const evictedNotice =
    eventWindow && eventWindow.evictedCount > 0
      ? `${capLabel}-event ring buffer trimmed ${eventWindow.evictedCount.toLocaleString("en-US")} oldest events; paused cursor snapped to oldest available.`
      : `${capLabel}-event ring buffer trimmed oldest events; paused cursor snapped to oldest available.`;

  return {
    sessionId,
    liveTail: false,
    cursorIndex: 0,
    anchor: extractCursorAnchorMeta(events[0]!),
    newEventsCount,
    newErrorEventIds,
    newLiveErrorEventId,
    evicted: true,
    evictedNotice,
    lastKnownTailId: tailEv.id,
  };
}
