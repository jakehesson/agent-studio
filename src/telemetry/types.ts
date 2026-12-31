import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { extractCleanMessageText } from "./message-envelope.js";
import { redactSecrets } from "./redact.js";
export * from "./message-envelope.js";
import type {
  AgentBreakdownEntry,
  AgentEdgeSnapshot,
  AgentNodeSnapshot,
  AgentStatus,
  AgentUsageMetrics,
  BreakdownAttribution,
  CategoryUsageBucket,
  EfficiencyInsight,
  EventKind,
  IdeSource,
  MediaRef,
  MediaRefAction,
  MediaRefSource,
  MediaRefStatus,
  ModelSource,
  ModelUsageBucket,
  NormalizedEvent,
  PendingHumanPrompt,
  PendingQuestionItem,
  PendingQuestionOption,
  PromptSource,
  PromptStatus,
  ReasoningSource,
  SessionCounters,
  SessionSnapshot,
  SessionTeamRosterEntry,
  SessionUsageBreakdown,
  SessionUsageBreakdownTotals,
  SessionUsageSource,
  SessionUsageSummary,
  TierUsageBucket,
  TokenCompositionBreakdown,
  UsageSource,
  WorkCategoryId,
} from "../schema/telemetry.js";

export const MAX_EVENTS_PER_SESSION = 2000;
export const THINKING_INLINE_MAX = 800;

export type {
  AgentBreakdownEntry,
  AgentEdgeSnapshot,
  AgentNodeSnapshot,
  AgentStatus,
  AgentUsageMetrics,
  BreakdownAttribution,
  CategoryUsageBucket,
  EfficiencyInsight,
  EventKind,
  IdeSource,
  MediaRef,
  MediaRefAction,
  MediaRefSource,
  MediaRefStatus,
  ModelSource,
  ModelUsageBucket,
  NormalizedEvent,
  PendingHumanPrompt,
  PendingQuestionItem,
  PendingQuestionOption,
  PromptSource,
  PromptStatus,
  ReasoningSource,
  SessionCounters,
  SessionSnapshot,
  SessionTeamRosterEntry,
  SessionUsageBreakdown,
  SessionUsageBreakdownTotals,
  SessionUsageSource,
  SessionUsageSummary,
  TierUsageBucket,
  TokenCompositionBreakdown,
  UsageSource,
  WorkCategoryId,
};

export interface UsageDelta {
  model?: string;
  modelSource?: ModelSource;
  usageSource?: UsageSource;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  reasoningSource?: ReasoningSource;
  contextTokens?: number;
  contextWindow?: number;
  costUsd?: number;
  isTotal?: boolean;
}

export interface RawCopilotUsage {
  inTok?: number;
  outTok?: number;
  cachedTok?: number;
  contextTok?: number;
}

export interface NormalizedCopilotUsage {
  freshIn: number;
  outTok: number;
  cachedTok: number;
  turnContext?: number;
}

/**
 * Normalizes Copilot / OpenAI usage where promptTokens/inputTokens may be inclusive
 * of cachedTokens/cacheReadTokens, vs Anthropic-style raw inputTokens (< cachedTokens).
 * Leaves completionTokens-only turns (inTok === undefined && contextTok === undefined)
 * without overwriting turnContext.
 */
export function normalizeCopilotUsage(u: RawCopilotUsage): NormalizedCopilotUsage {
  const rawIn = u.inTok !== undefined ? Math.max(0, Math.round(u.inTok)) : undefined;
  const outTok = Math.max(0, Math.round(u.outTok ?? 0));
  const cachedTok = Math.max(0, Math.round(u.cachedTok ?? 0));
  const explicitCtx =
    u.contextTok !== undefined ? Math.max(0, Math.round(u.contextTok)) : undefined;

  if (rawIn !== undefined) {
    if (cachedTok > 0 && rawIn >= cachedTok) {
      return {
        freshIn: rawIn - cachedTok,
        outTok,
        cachedTok,
        turnContext: explicitCtx ?? rawIn + outTok,
      };
    }
    return {
      freshIn: rawIn,
      outTok,
      cachedTok,
      turnContext: explicitCtx ?? rawIn + cachedTok + outTok,
    };
  }

  return {
    freshIn: 0,
    outTok,
    cachedTok,
    ...(explicitCtx !== undefined ? { turnContext: explicitCtx } : {}),
  };
}

export interface ExtractedProviderUsageDetails {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cachedTokens: number;
  cacheSplitKnown: boolean;
  outputTokens: number;
  reasoningTokens?: number;
  reasoningSource?: ReasoningSource;
}

function pickFiniteNumber(
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
  keys: readonly string[],
): number | undefined {
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const k of keys) {
      const val = src[k];
      if (typeof val === "number" && Number.isFinite(val)) {
        return val;
      }
    }
  }
  return undefined;
}

function pickNestedObject(
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const k of keys) {
      const val = src[k];
      if (val && typeof val === "object" && !Array.isArray(val)) {
        return val as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

/**
 * Extracts cache read/write split vs combined cached tokens and reasoning
 * tokens (inclusive vs Gemini separate `thoughtsTokenCount`) without double-counting.
 */
export function extractProviderUsageDetails(
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
  baseOutputTokens?: number,
): ExtractedProviderUsageDetails {
  const promptDetails = pickNestedObject(sources, [
    "prompt_tokens_details",
    "promptTokensDetails",
    "input_tokens_details",
    "inputTokensDetails",
  ]);
  const completionDetails = pickNestedObject(sources, [
    "completion_tokens_details",
    "completionTokensDetails",
    "output_tokens_details",
    "outputTokensDetails",
  ]);

  const explicitRead = pickFiniteNumber(sources, [
    "cacheReadTokens",
    "cacheReadInputTokens",
    "cache_read_tokens",
    "cache_read_input_tokens",
  ]);
  const explicitWrite = pickFiniteNumber(sources, [
    "cacheWriteTokens",
    "cacheCreationInputTokens",
    "cacheCreationTokens",
    "cache_write_tokens",
    "cache_creation_tokens",
    "cache_creation_input_tokens",
  ]);
  const combinedCached =
    pickFiniteNumber(sources, [
      "cachedTokens",
      "cachedPromptTokens",
      "cached_tokens",
      "cachedContentTokenCount",
    ]) ?? pickFiniteNumber([promptDetails], ["cached_tokens", "cachedTokens"]);

  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let cachedTokens = 0;
  let cacheSplitKnown = false;

  if (explicitRead !== undefined || explicitWrite !== undefined) {
    cacheReadTokens = Math.max(0, Math.round(explicitRead ?? 0));
    cacheWriteTokens = Math.max(0, Math.round(explicitWrite ?? 0));
    cachedTokens = cacheReadTokens + cacheWriteTokens;
    cacheSplitKnown = true;
  } else if (combinedCached !== undefined) {
    cachedTokens = Math.max(0, Math.round(combinedCached));
    cacheSplitKnown = false;
  }

  const inclusiveReasoning =
    pickFiniteNumber(sources, [
      "reasoningTokens",
      "reasoning_tokens",
      "thinkingTokens",
      "thinking_tokens",
    ]) ??
    pickFiniteNumber([completionDetails], ["reasoning_tokens", "reasoningTokens"]);

  const separateThoughts = pickFiniteNumber(sources, [
    "thoughtsTokenCount",
    "thoughts_token_count",
  ]);

  const hasBaseOut =
    typeof baseOutputTokens === "number" && Number.isFinite(baseOutputTokens);
  let outputTokens = hasBaseOut ? Math.max(0, Math.round(baseOutputTokens)) : 0;
  let reasoningTokens: number | undefined;
  let reasoningSource: ReasoningSource | undefined;

  if (inclusiveReasoning !== undefined) {
    const rawR = Math.max(0, Math.round(inclusiveReasoning));
    if (hasBaseOut) {
      reasoningTokens = Math.min(outputTokens, rawR);
    } else {
      outputTokens = rawR;
      reasoningTokens = rawR;
    }
    reasoningSource = "exact";
  } else if (separateThoughts !== undefined) {
    const thoughts = Math.max(0, Math.round(separateThoughts));
    outputTokens = outputTokens + thoughts;
    reasoningTokens = thoughts;
    reasoningSource = "exact";
  }

  return {
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    cachedTokens,
    cacheSplitKnown,
    outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(reasoningSource !== undefined ? { reasoningSource } : {}),
  };
}

export type TelemetryChannel = "passive" | "hook" | "mcp";
export type LegacyAgentState =
  | "thinking"
  | "working"
  | "waiting"
  | "blocker"
  | "done"
  | "idle";
export type NodeType = "agent" | "human" | "external";

export interface EnrichedEvent extends NormalizedEvent {
  epoch: number;
  channel: TelemetryChannel;
  mergeKey?: string;
  toolCallId?: string;
  targetAgentId?: string;
  status?: "ok" | "running" | "error" | "denied";
  isSelfDaemon?: boolean;
  isError?: boolean;
  waitingReason?: "user" | "tool_approval" | "subagent";
  usageDelta?: UsageDelta;
}

export interface AdapterHealth {
  ide: IdeSource;
  status: "ok" | "degraded" | "unavailable";
  rootDir: string;
  sessionsFound: number;
  message?: string;
}

export interface DiscoveredSession {
  ide: IdeSource;
  sessionId: string;
  filePath: string;
  workspacePath?: string;
  workspaces: string[];
  projectId?: string;
  title?: string;
  mtimeMs: number;
  sizeBytes: number;
  isMultiAgent: boolean;
  status?: AgentStatus;
  waitingOn?: "user" | "tool_approval" | "subagent" | null;
  pendingQuestionCount?: number;
  waitingSummary?: string;
  isWaiting?: boolean;
  isCompleted?: boolean;
}

export interface RecentActionItem {
  ts: string;
  tool: string;
  text: string;
}

export interface RichAgentNode extends AgentNodeSnapshot {
  state: LegacyAgentState;
  nodeType: NodeType;
  isRoot: boolean;
  role: string;
  color: string;
  action: string;
  steps: number;
  ageSec: number | null;
  convId?: string;
  recentActions: RecentActionItem[];
  pendingPrompt?: PendingHumanPrompt | null;
  model?: string;
  usage?: AgentUsageMetrics;
}

export interface ActivityItem {
  id: string;
  ts: string;
  epoch: number;
  from: string;
  to: string;
  kind: string;
  title: string;
  body: string;
  bodyLength?: number;
  bodyTruncated?: boolean;
  conv?: string;
  ide: IdeSource;
  toolName?: string;
  channel: TelemetryChannel;
}

export interface SessionEventWindow {
  cap: number;
  retainedCount: number;
  evictedCount: number;
  oldestEventId?: string;
}

export interface RichSessionSnapshot extends SessionSnapshot {
  session_id: string;
  server_time: string;
  waiting_on: string | null;
  is_waiting: boolean;
  is_completed: boolean;
  is_multi_agent: boolean;
  agents: RichAgentNode[];
  edges: AgentEdgeSnapshot[];
  events: EnrichedEvent[];
  eventWindow?: SessionEventWindow;
  activity: ActivityItem[];
  edge_counts: Record<string, number>;
  counters: SessionCounters;
  usage?: SessionUsageSummary;
  definitions?: Array<{
    id: string;
    name: string;
    roleType?: string;
    boardRole?: string;
    description: string;
    model: string;
    tools?: string[];
    capabilities?: string[];
    handoffs?: string[];
    source_ide: "canonical" | "antigravity" | "claude-code" | "copilot-vscode";
    source_path: string;
    chars: number;
    est_tokens: number;
    preview: string;
  }>;
  teamRoster?: Array<{
    id: string;
    name?: string;
    role?: string;
  }>;
  modelContextWindows?: Record<string, number>;
  pendingPrompts?: PendingHumanPrompt[];
}

export interface ParseSessionOptions {
  onFullBody?: (eventId: string, body: string) => void;
}

export interface PassiveIdeAdapter {
  readonly ide: IdeSource;
  getHealth(): Promise<AdapterHealth>;
  discoverSessions(opts?: {
    limit?: number;
    workspaceRoots?: string[];
  }): Promise<DiscoveredSession[]>;
  parseSession(
    session: DiscoveredSession,
    opts?: ParseSessionOptions,
  ): Promise<EnrichedEvent[]>;
}

export const PALETTE = [
  "#a855f7", // Lead / Root (violet)
  "#ec4899", // Pink
  "#06b6d4", // Cyan
  "#3b82f6", // Blue
  "#10b981", // Emerald
  "#f59e0b", // Amber
  "#f97316", // Orange
  "#8b5cf6", // Purple
  "#14b8a6", // Teal
  "#ef4444", // Rose
] as const;

const ACRONYMS = new Set([
  "ui",
  "ux",
  "dom",
  "css",
  "qa",
  "api",
  "ops",
  "ai",
  "mcp",
  "ssh",
  "sql",
  "llm",
]);

export function isOpaqueAgentId(raw?: string): boolean {
  const s = (raw ?? "").trim();
  if (!s) return true;
  if (
    /^(?:agent-)?[0-9a-f]{8}(?:[-\s][0-9a-f]{4}){3}[-\s][0-9a-f]{12}$/i.test(s)
  ) {
    return true;
  }
  if (
    /^(?:agent-)?[0-9a-f]{8}(?:[-\s]+[0-9a-f]{4}){1,}(?:[-\s]+[0-9a-f]{1,12})?$/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/^(?:agent-)?[0-9a-f]{8,}$/i.test(s)) {
    return true;
  }
  const tokens = s
    .replace(/^agent[-_\s]+/i, "")
    .split(/[-_\s]+/)
    .filter(Boolean);
  if (
    tokens.length >= 2 &&
    tokens.every((t) => /^[0-9a-f]+$/i.test(t)) &&
    tokens.some((t) => /\d/.test(t) || t.length >= 6) &&
    tokens.join("").length >= 12
  ) {
    return true;
  }
  return false;
}

export function stripSubagentNamespacePrefix(raw: string): string {
  const s = raw.trim();
  const colonIdx = s.indexOf(":");
  if (colonIdx > 0 && colonIdx < s.length - 1) {
    const rest = s.slice(colonIdx + 1).trim();
    if (rest) return rest;
  }
  return s;
}

export function normalizeSubagentLabel(raw?: string): string {
  if (!raw) return "";
  const unprefixed = stripSubagentNamespacePrefix(raw);
  return unprefixed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function prettifyAgentLabel(rawId: string): string {
  if (!rawId) return "Agent";
  if (rawId === "root") return "Coordinator";
  if (rawId === "human" || rawId === "ext:human") return "Human";
  if (isOpaqueAgentId(rawId)) return "Subagent";
  let parts = rawId
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean);
  if (
    parts.length >= 3 &&
    ["app", "proj"].includes((parts[0] ?? "").toLowerCase())
  ) {
    parts = parts.slice(1);
  }
  const out = parts.map((p) => {
    const low = p.toLowerCase();
    if (ACRONYMS.has(low)) return low.toUpperCase();
    return p.charAt(0).toUpperCase() + p.slice(1);
  });
  const label = out.join(" ");
  if (isOpaqueAgentId(label)) return "Subagent";
  return label.length > 24 ? label.slice(0, 24) : label;
}

export const MAX_EXECUTION_STEPS = 50;
export const MAX_EXECUTION_STEP_TITLE_CHARS = 240;
export const MAX_EXECUTION_STEP_STATUS_CHARS = 32;
export const MAX_EXECUTION_FOCUS_CHARS = 500;

export interface SanitizedExecutionStep {
  title: string;
  status: string;
}

/**
 * Parses and bounds an execution step / todo array (or JSON-encoded array string)
 * into sanitized `{ title, status }` entries for telemetry payloads and summaries.
 */
export function sanitizeExecutionSteps(raw: unknown): SanitizedExecutionStep[] {
  let list: unknown[] | null = Array.isArray(raw) ? raw : null;
  if (!list && typeof raw === "string") {
    const unquoted = unquoteArg(raw).trim();
    if (unquoted.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(unquoted);
        if (Array.isArray(parsed)) {
          list = parsed;
        }
      } catch {
        // Ignore malformed JSON step arrays.
      }
    }
  }
  if (!list) return [];
  const out: SanitizedExecutionStep[] = [];
  for (const item of list) {
    if (out.length >= MAX_EXECUTION_STEPS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawTitle = unquoteArg(
      rec.title ?? rec.content ?? rec.description ?? rec.label,
    )
      .replace(/\s+/g, " ")
      .trim();
    if (!rawTitle) continue;
    const title = rawTitle.slice(0, MAX_EXECUTION_STEP_TITLE_CHARS);
    const rawStatus = unquoteArg(rec.status).trim();
    const status = (rawStatus || "pending").slice(0, MAX_EXECUTION_STEP_STATUS_CHARS);
    out.push({ title, status });
  }
  return out;
}

export function unquoteArg(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") {
    const s = val.trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
      try {
        const decoded: unknown = JSON.parse(s);
        if (typeof decoded === "string") return decoded;
      } catch {
        // Keep original string if not valid JSON string literal.
      }
    }
    return val;
  }
  return String(val);
}

export function normalizeWsPath(rawPath: string): string {
  let p = String(rawPath || "").trim();
  if (!p) return "";
  const filePrefix = /^file:\/\/(?:localhost)?\//i.exec(p);
  if (filePrefix) {
    const rest = p.slice(filePrefix[0].length);
    try {
      p = decodeURIComponent(rest);
    } catch {
      p = rest;
    }
    // On POSIX paths file:///home/foo becomes home/foo unless we keep leading / for non-drive paths
    if (!/^[a-zA-Z]:/.test(p) && !p.startsWith("/")) {
      p = "/" + p;
    }
  }
  p = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Z]:/.test(p)) {
    p = p[0]!.toLowerCase() + p.slice(1);
  }
  return p;
}

export function parseEpochSeconds(
  ts: string | number | undefined | null,
  fallbackSec?: number,
): number {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    // Convert ms epochs (> 1e11) to seconds
    return ts > 1e11 ? ts / 1000 : ts;
  }
  if (typeof ts === "string" && ts.trim()) {
    const ms = Date.parse(ts);
    if (!Number.isNaN(ms)) {
      return ms / 1000;
    }
  }
  return fallbackSec ?? Date.now() / 1000;
}

export function toIsoUtc(epochSec: number): string {
  return new Date(Math.round(epochSec * 1000)).toISOString();
}

export function computeDeterministicEventId(parts: {
  ide: IdeSource;
  sessionId: string;
  agentId: string;
  kind: EventKind;
  toolCallId?: string;
  toolName?: string;
  targetAgentId?: string;
  epoch: number;
  summary: string;
}): string {
  const hash = createHash("sha256");
  const fields = [
    parts.ide,
    parts.sessionId,
    parts.agentId,
    parts.kind,
    parts.toolCallId ?? parts.toolName ?? "",
    String(Math.floor(parts.epoch)),
    parts.summary.slice(0, 80),
    ...(parts.targetAgentId ? [parts.targetAgentId] : []),
  ];
  hash.update(fields.join("\u001f"));
  return hash.digest("hex").slice(0, 16);
}

export function computeMergeKey(ev: {
  sessionId: string;
  agentId: string;
  kind: EventKind;
  toolCallId?: string;
  toolName?: string;
  epoch: number;
}): string {
  if (ev.toolCallId && ev.toolCallId.trim()) {
    return `t1:${ev.sessionId}:${ev.agentId}:${ev.kind}:${ev.toolCallId.trim()}`;
  }
  const bucket2s = Math.floor(ev.epoch / 2);
  return `t2:${ev.sessionId}:${ev.agentId}:${ev.kind}:${ev.toolName ?? ""}:${bucket2s}`;
}

const SELF_DAEMON_PATTERNS = [
  "agent_visualizer.py",
  "agent-visualizer.py",
  "board_dashboard.py",
  "agent-studio serve",
  "dist/cli/index.js serve",
  "dist\\cli\\index.js serve",
];

export function isSelfDaemonCommand(text: string, isDaemonFlag?: unknown): boolean {
  if (isDaemonFlag === true || isDaemonFlag === "true") return true;
  const low = (text || "").toLowerCase();
  if (!low) return false;
  return SELF_DAEMON_PATTERNS.some((pat) => low.includes(pat));
}

const NEGATED_OR_ZERO_BLOCKER_RE =
  /\b(?:no|0|zero|none|without|non|not)\s+(?:(?:any|open|known|new|active|remaining|further|more|blocking|tests?|checks?)\s+){0,2}(?:blockers?|blocked|errors?|failures?|failed)\b|\b(?:blockers?|errors?|failures?|failed)\s*:\s*(?:0|zero|none|no|nil|n\/a)\b|\b(?:0|zero)\s*\/\s*\d+\s+(?:blockers?|errors?|failures?|failed)\b|\b(?:blocker|error|failure)-free\b/gi;

const HARD_BLOCKER_PATTERNS = [
  /\bblockers?\b/i,
  /\bblocked\b/i,
  /\bqa fail/i,
  /\bqa_gate_rejected\b/i,
  /\bdeadlock\b/i,
  /\bcannot proceed\b/i,
];

const CLEAR_COMPLETION_RE =
  /\b(?:complete|completed|verified|ready for|all checks passed)\b/i;

export function classifyMessage(
  sender: string,
  recipient: string,
  body: string,
  rootId: string,
  fallback: "dispatch" | "peer" | "complete" | "blocker" = "peer",
): "dispatch" | "peer" | "complete" | "blocker" {
  const low = (body || "").toLowerCase();
  const sanitized = low.replace(NEGATED_OR_ZERO_BLOCKER_RE, " ");
  if (HARD_BLOCKER_PATTERNS.some((re) => re.test(sanitized))) {
    return "blocker";
  }

  const isCompletionSummary =
    (recipient === rootId || sender !== rootId) &&
    CLEAR_COMPLETION_RE.test(low);

  if (
    !isCompletionSummary &&
    (/\bfailed\b/i.test(sanitized) || sanitized.includes("error:"))
  ) {
    return "blocker";
  }
  if (
    [
      "complete",
      "completed",
      "pass",
      "verified",
      "ready for",
      "all checks passed",
    ].some((k) => low.includes(k))
  ) {
    if (recipient === rootId || sender !== rootId) {
      return "complete";
    }
  }
  if (sender === rootId) {
    return "dispatch";
  }
  return fallback;
}

const FS_TOOL_SET = new Set([
  "read_file",
  "write_file",
  "write_to_file",
  "edit_file",
  "multi_replace_file_content",
  "replace_file_content",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "view",
  "find_by_name",
  "grep_search",
  "list_dir",
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "glob",
  "grep",
  "rg",
  "copilot_readfile",
  "copilot_applypatch",
  "copilot_createfile",
  "copilot_createdirectory",
  "copilot_findfiles",
  "copilot_findtextinfiles",
  "copilot_listdirectory",
  "copilot_getchangedfiles",
  "copilot_edit",
  "copilot_replacestring",
  "copilot_multireplacestring",
  "copilot_searchcodebase",
  "copilot_geterrors",
  "edit/editfiles",
  "edit/createfile",
  "create",
  "create_file",
  "save_image",
  "str_replace",
  "str_replace_editor",
]);

const MEDIA_TOOL_SET = new Set([
  "generate_image",
  "create_image",
  "ideogram_generate",
  "image_gen",
  "edit_image",
  "modify_image",
  "upscale_image",
  "inpaint_image",
  "save_image",
  "take_screenshot",
  "screenshot",
  "capture_screenshot",
  "browser_take_screenshot",
  "page_screenshot",
]);

const SHELL_TOOL_SET = new Set([
  "run_command",
  "send_command_input",
  "command_status",
  "manage_task",
  "bash",
  "powershell",
  "run_in_terminal",
  "execute/runinterminal",
  "send_to_terminal",
  "get_terminal_output",
]);

const WEB_TOOL_SET = new Set([
  "read_url_content",
  "search_web",
  "browser_subagent",
  "open_browser_url",
  "webfetch",
  "web_fetch",
  "websearch",
  "web_search",
  "copilot_fetchwebpage",
  "vscode_fetchwebpage_internal",
  "gemini_search_docs",
  "gemini_get_doc",
]);

const HUMAN_TOOL_SET = new Set([
  "ask_question",
  "askuserquestion",
  "ask_user",
  "vscode_askquestions",
  "ask_questions",
  "askquestions",
  "questioncarousel",
  "elicitationserialized",
  "ask_human",
  "agent_studio_ask_human",
  "mcp__agent-studio__ask_human",
  "agent-studio/ask_human",
]);

export interface ExternalToolClassification {
  id: string;
  label: string;
  role: string;
  color: string;
  nodeType: NodeType;
}

export function classifyExternalTool(
  toolName: string,
  args?: Record<string, unknown>,
): ExternalToolClassification | null {
  if (!toolName) return null;
  const low = toolName.toLowerCase();
  if (
    [
      "invoke_subagent",
      "send_message",
      "sendmessage",
      "write_agent",
      "read_agent",
      "notify_user",
      "agent",
      "task",
      "runsubagent",
      "agent/runsubagent",
    ].includes(low)
  ) {
    return null;
  }
  if (HUMAN_TOOL_SET.has(low)) {
    return {
      id: "ext:human",
      label: "Human",
      role: "User / Prompt Source",
      color: "#f59e0b",
      nodeType: "human",
    };
  }
  if (
    low === "board" ||
    low === "testrun" ||
    low.includes("agent-studio__board") ||
    low.includes("agent-studio__testrun")
  ) {
    return {
      id: "ext:board",
      label: "Agile Board MCP",
      role: "Agile Board & QA Gate",
      color: "#38bdf8",
      nodeType: "external",
    };
  }
  if (low.startsWith("mcp__") || low.startsWith("mcp_")) {
    const segs = low.startsWith("mcp__")
      ? low.slice(5).split("__")
      : low.slice(4).split("_");
    const srv = segs[0] || "server";
    return {
      id: `ext:mcp:${srv}`,
      label: `MCP: ${prettifyAgentLabel(srv)}`,
      role: "MCP External Server",
      color: "#38bdf8",
      nodeType: "external",
    };
  }
  if (
    low === "call_mcp_tool" ||
    low === "read_resource" ||
    low === "list_resources"
  ) {
    const srv = (
      unquoteArg(args?.ServerName ?? args?.serverName) || "mcp"
    )
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-");
    if (srv.includes("agent-studio")) {
      return {
        id: "ext:board",
        label: "Agile Board MCP",
        role: "Agile Board & QA Gate",
        color: "#38bdf8",
        nodeType: "external",
      };
    }
    return {
      id: `ext:mcp:${srv}`,
      label: `MCP: ${prettifyAgentLabel(srv)}`,
      role: "MCP External Server",
      color: "#38bdf8",
      nodeType: "external",
    };
  }
  if (WEB_TOOL_SET.has(low) || low.includes("chrome-devtools")) {
    return {
      id: "ext:web",
      label: "Web / Browser",
      role: "External HTTP & Browser",
      color: "#14b8a6",
      nodeType: "external",
    };
  }
  if (SHELL_TOOL_SET.has(low)) {
    return {
      id: "ext:shell",
      label: "Local Shell",
      role: "OS / Terminal Runtime",
      color: "#f97316",
      nodeType: "external",
    };
  }
  if (FS_TOOL_SET.has(low) || MEDIA_TOOL_SET.has(low)) {
    return {
      id: "ext:fs",
      label: "Workspace FS",
      role: "Local Filesystem",
      color: "#64748b",
      nodeType: "external",
    };
  }
  return null;
}

export function cleanHumanSummary(text: string, maxLen = 140): string {
  if (!text) return "";
  let s = extractCleanMessageText(unquoteArg(text).trim()).trim();
  // Strip stray unmatched leading/trailing quotes from truncated JSON args
  if (s.startsWith('"') && !s.slice(1).includes('"')) {
    s = s.slice(1);
  }
  if (s.endsWith('"') && !s.slice(0, -1).includes('"')) {
    s = s.slice(0, -1);
  }
  // Convert Markdown links [label](url) -> label, or decoded basename for empty-label links [](file:///.../foo.ts)
  s = s.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
    const trimmedLabel = (label ?? "").trim();
    if (trimmedLabel) return trimmedLabel;
    const rawTarget = (url ?? "").trim().split(/[?#]/)[0] ?? "";
    let decoded = rawTarget;
    try {
      decoded = decodeURIComponent(rawTarget);
    } catch {
      decoded = rawTarget;
    }
    const cleanPath = decoded
      .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    const base = path.posix.basename(cleanPath);
    return base || "link";
  });
  // Strip HTML tags
  s = s.replace(/<[^>]+>/g, " ");
  // Strip Markdown formatting markers (**, __, `, headings, list bullets)
  s = s
    .replace(/\*\*|__/g, "")
    .replace(/`+/g, "")
    .replace(/(^|\n)\s*#{1,6}\s+/g, "$1")
    .replace(/(^|\n)\s*[-*•]\s+/g, "$1");
  // Collapse whitespace and newlines
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;

  const budget = Math.max(12, maxLen - 1);
  const sliced = s.slice(0, budget);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut =
    lastSpace >= Math.floor(budget * 0.45) ? sliced.slice(0, lastSpace) : sliced;
  return cut.replace(/[,;:\-–—(]+$/, "").trimEnd() + "…";
}

export function parseMcpArguments(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const unquoted = unquoteArg(raw).trim();
    if (unquoted.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(unquoted);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Fallback: extract simple key:"value" pairs from truncated JSON snippets
        const fallback: Record<string, unknown> = {};
        for (const m of unquoted.matchAll(/"([a-zA-Z0-9_]+)"\s*:\s*"([^"]*)"/g)) {
          if (m[1]) fallback[m[1]] = m[2] ?? "";
        }
        return fallback;
      }
    }
  }
  return {};
}

const AGENT_STUDIO_MCP_TOOLS = new Set([
  "board",
  "testrun",
  "projects",
  "telemetry",
  "context_pool",
  "ask_human",
  "open_studio",
]);

function matchKnownMcpSuffix(low: string): string | null {
  for (const tool of AGENT_STUDIO_MCP_TOOLS) {
    if (low === tool || low.endsWith(`__${tool}`) || low.endsWith(`_${tool}`) || low.endsWith(`/${tool}`)) {
      return tool;
    }
  }
  return null;
}

export function resolveMcpToolAndArgs(
  tname: string,
  args: Record<string, unknown>,
): { mcpTool: string; mcpArgs: Record<string, unknown> } | null {
  const low = tname.toLowerCase();
  if (low === "call_mcp_tool") {
    const innerTool = unquoteArg(args.ToolName ?? args.toolName).toLowerCase();
    const innerArgs = parseMcpArguments(args.Arguments ?? args.arguments);
    return { mcpTool: innerTool, mcpArgs: innerArgs };
  }
  if (AGENT_STUDIO_MCP_TOOLS.has(low)) {
    return { mcpTool: low, mcpArgs: args };
  }
  if (low.startsWith("agent_studio_") || low.startsWith("agent-studio/")) {
    const known = matchKnownMcpSuffix(low);
    if (known) {
      return { mcpTool: known, mcpArgs: args };
    }
  }
  if (low.startsWith("mcp__") || low.startsWith("mcp_")) {
    const known = matchKnownMcpSuffix(low);
    if (known) {
      return { mcpTool: known, mcpArgs: args };
    }
    const parts = low.startsWith("mcp__") ? low.slice(5).split("__") : low.slice(4).split("_");
    const innerTool = parts[parts.length - 1] ?? "";
    return { mcpTool: innerTool || low, mcpArgs: args };
  }
  return null;
}

export function canonicalDedupToolName(toolName?: string): string {
  const low = (toolName ?? "").trim().toLowerCase();
  if (!low) return "";
  if (
    low === "read" ||
    low === "read_file" ||
    low === "view" ||
    low === "view_file" ||
    low === "copilot_readfile"
  ) {
    return "fs_read";
  }
  if (
    low === "bash" ||
    low === "powershell" ||
    low === "run_command" ||
    low === "run_in_terminal" ||
    low === "execute" ||
    low === "execute/runinterminal"
  ) {
    return "shell";
  }
  if (
    low === "edit" ||
    low === "edit_file" ||
    low === "multiedit" ||
    low === "write" ||
    low === "write_file" ||
    low === "write_to_file" ||
    low === "apply_patch" ||
    low === "create" ||
    low === "create_file" ||
    low === "save_image" ||
    low === "str_replace" ||
    low === "str_replace_editor" ||
    low === "copilot_applypatch" ||
    low === "copilot_edit" ||
    low === "copilot_replacestring" ||
    low === "copilot_multireplacestring" ||
    low === "copilot_createfile" ||
    low === "replace_file_content" ||
    low === "multi_replace_file_content" ||
    low === "edit/editfiles" ||
    low === "edit/createfile"
  ) {
    return "fs_edit";
  }
  if (
    low === "generate_image" ||
    low === "create_image" ||
    low === "ideogram_generate" ||
    low === "image_gen" ||
    low === "edit_image" ||
    low === "modify_image" ||
    low === "upscale_image" ||
    low === "inpaint_image" ||
    low === "take_screenshot" ||
    low === "screenshot" ||
    low === "capture_screenshot" ||
    low === "browser_take_screenshot" ||
    low === "page_screenshot"
  ) {
    return "media_gen";
  }
  if (
    low === "web_fetch" ||
    low === "webfetch" ||
    low === "read_url_content" ||
    low === "copilot_fetchwebpage" ||
    low === "vscode_fetchwebpage_internal"
  ) {
    return "web_fetch";
  }
  if (
    low === "grep" ||
    low === "grep_search" ||
    low === "rg" ||
    low === "copilot_findtextinfiles"
  ) {
    return "fs_search";
  }
  if (
    low === "glob" ||
    low === "find_by_name" ||
    low === "copilot_findfiles"
  ) {
    return "fs_glob";
  }
  if (
    low === "agent" ||
    low === "task" ||
    low === "invoke_subagent" ||
    low === "runsubagent" ||
    low === "agent/runsubagent"
  ) {
    return "subagent";
  }
  return low;
}

function shortSha(text: string, len = 8): string {
  return createHash("sha256").update(text).digest("hex").slice(0, len);
}

function clampToolSignature(sig: string): string {
  const clean = sig.replace(/[\r\n\t]+/g, " ").trim();
  if (clean.length <= 160) return clean;
  return `${clean.slice(0, 151)}#${shortSha(clean, 8)}`;
}

export function formatRelPathForSig(
  rawPath: string,
  workspaceRoot?: string,
): string {
  const unquoted = unquoteArg(rawPath).trim();
  if (!unquoted) return "file";
  let p = normalizeWsPath(unquoted);
  if (!p) return "file";

  if (workspaceRoot) {
    const normRoot = normalizeWsPath(workspaceRoot);
    if (normRoot) {
      const isWin = /^[a-z]:\//.test(normRoot) || /^[a-z]:\//.test(p);
      const cmpP = isWin ? p.toLowerCase() : p;
      const cmpR = isWin ? normRoot.toLowerCase() : normRoot;
      if (cmpP === cmpR) {
        p = ".";
      } else if (cmpP.startsWith(cmpR + "/")) {
        p = p.slice(normRoot.length + 1);
      }
    }
  }

  const normHome = normalizeWsPath(os.homedir());
  if (normHome) {
    const isWin = /^[a-z]:\//.test(normHome) || /^[a-z]:\//.test(p);
    const cmpP = isWin ? p.toLowerCase() : p;
    const cmpH = isWin ? normHome.toLowerCase() : normHome;
    if (cmpP === cmpH) {
      p = "~";
    } else if (cmpP.startsWith(cmpH + "/")) {
      p = "~/" + p.slice(normHome.length + 1);
    }
  }

  p = p
    .replace(/^[a-z]:\/users\/[^/]+(?=\/|$)/i, "~")
    .replace(/^\/(?:home|users)\/[^/]+(?=\/|$)/i, "~");

  if (/^(?:[a-z]:)?\//i.test(p)) {
    const segs = p.replace(/^[a-z]:/i, "").split("/").filter(Boolean);
    if (segs.length > 3) {
      p = ".../" + segs.slice(-3).join("/");
    }
  }

  if (p.length > 80) {
    p = "..." + p.slice(-77);
  }
  return p || "file";
}

function escapeRegExpForSig(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseQuestionsArrayForSig(mcpArgs: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(mcpArgs.questions)) {
    return mcpArgs.questions;
  }
  const rawJson =
    typeof mcpArgs.questionsJson === "string"
      ? mcpArgs.questionsJson
      : typeof mcpArgs.questions === "string"
        ? mcpArgs.questions
        : "";
  const trimmed = unquoteArg(rawJson).trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Ignore malformed JSON
    }
  }
  return null;
}

function computeMediaToolSig(
  toolLow: string,
  args: Record<string, unknown>,
  workspaceRoot?: string,
): string | null {
  const isImageEdit =
    toolLow === "edit_image" ||
    toolLow === "modify_image" ||
    toolLow === "upscale_image" ||
    toolLow === "inpaint_image";
  const isScreenshot =
    toolLow === "take_screenshot" ||
    toolLow === "screenshot" ||
    toolLow === "capture_screenshot" ||
    toolLow === "browser_take_screenshot" ||
    toolLow === "page_screenshot";
  const isImageGen =
    toolLow === "generate_image" ||
    toolLow === "create_image" ||
    toolLow === "ideogram_generate" ||
    toolLow === "image_gen";
  if (!isImageEdit && !isScreenshot && !isImageGen) return null;
  const verb = isImageEdit ? "edit" : isScreenshot ? "capture" : "generate";
  const rawPath = unquoteArg(
    args.output_path ??
      args.outputPath ??
      args.save_path ??
      args.savePath ??
      args.target_path ??
      args.targetPath ??
      args.TargetFile ??
      args.file_path ??
      args.filePath ??
      args.Path ??
      args.path ??
      args.filename ??
      args.fileName,
  ).trim();
  const relOrName = rawPath
    ? formatRelPathForSig(rawPath, workspaceRoot)
    : cleanHumanSummary(unquoteArg(args.ImageName ?? args.imageName), 60) ||
      "image";
  return clampToolSignature(`media:${verb}:${relOrName}`);
}

/**
 * Computes a deterministic, PII-free tool call signature (<= 160 chars) that
 * distinguishes paginated reads, distinct edit hunks, distinct shell commands,
 * and MCP operations without storing raw file contents, prompts, or secrets.
 */
export function computeToolSignature(
  tname: string,
  args: Record<string, unknown>,
  opts?: { workspaceRoot?: string },
): string | undefined {
  const cleanName = (tname ?? "").trim();
  if (!cleanName) return undefined;
  const lowTool = cleanName.toLowerCase();
  const canon = canonicalDedupToolName(cleanName);
  const safeArgs = args && typeof args === "object" ? args : {};

  // 1. MCP tools
  const mcp = resolveMcpToolAndArgs(cleanName, safeArgs);
  if (mcp) {
    const op = unquoteArg(mcp.mcpArgs.op).trim().toLowerCase();
    if (mcp.mcpTool === "ask_human") {
      const promptId = unquoteArg(
        mcp.mcpArgs.promptId ?? mcp.mcpArgs.prompt_id,
      ).trim();
      if (promptId) {
        return clampToolSignature(
          `mcp:ask_human:reattach:${promptId.slice(0, 80)}`,
        );
      }
      const qs = parseQuestionsArrayForSig(mcp.mcpArgs);
      const firstObj =
        qs && qs.length > 0 && qs[0] && typeof qs[0] === "object"
          ? (qs[0] as Record<string, unknown>)
          : undefined;
      const qDigest = shortSha(
        JSON.stringify({
          title: unquoteArg(mcp.mcpArgs.title),
          q: qs ? qs.length : 1,
          first: unquoteArg(firstObj?.header ?? firstObj?.question),
        }),
        8,
      );
      return clampToolSignature(`mcp:ask_human:ask:${qDigest}`);
    }
    if (mcp.mcpTool === "context_pool") {
      const keysStr = Array.isArray(mcp.mcpArgs.keys)
        ? mcp.mcpArgs.keys
            .map((k) => unquoteArg(k).trim())
            .filter(Boolean)
            .join(",")
        : "";
      const target =
        unquoteArg(mcp.mcpArgs.key).trim() ||
        keysStr ||
        unquoteArg(mcp.mcpArgs.mode).trim() ||
        unquoteArg(mcp.mcpArgs.pathPrefix).trim() ||
        unquoteArg(mcp.mcpArgs.sprint).trim() ||
        "all";
      return clampToolSignature(
        `mcp:context_pool:${op || "call"}:${target.toLowerCase()}`,
      );
    }
    if (mcp.mcpTool === "telemetry") {
      const effOp = op || "emit";
      const target =
        effOp === "emit" || effOp === "handoff"
          ? unquoteArg(mcp.mcpArgs.kind).trim().toLowerCase() || "message"
          : unquoteArg(mcp.mcpArgs.window).trim().toLowerCase() || "7d";
      return clampToolSignature(`mcp:telemetry:${effOp}:${target}`);
    }
    if (
      mcp.mcpTool === "board" ||
      mcp.mcpTool === "testrun" ||
      mcp.mcpTool === "open_studio" ||
      mcp.mcpTool === "projects"
    ) {
      const target =
        unquoteArg(
          mcp.mcpArgs.id ??
            mcp.mcpArgs.itemId ??
            mcp.mcpArgs.runId ??
            mcp.mcpArgs.run_id ??
            mcp.mcpArgs.mockupId ??
            mcp.mcpArgs.state ??
            mcp.mcpArgs.sprint ??
            mcp.mcpArgs.view,
        )
          .trim()
          .toLowerCase() || "all";
      return clampToolSignature(
        `mcp:${mcp.mcpTool}:${op || "call"}:${target}`,
      );
    }
    const mediaSig = computeMediaToolSig(
      mcp.mcpTool,
      mcp.mcpArgs,
      opts?.workspaceRoot,
    );
    if (mediaSig) {
      return mediaSig;
    }
    const sortedNonPiiKeys = Object.keys(mcp.mcpArgs).sort().join(",");
    return clampToolSignature(
      `mcp:${mcp.mcpTool}:${op || shortSha(sortedNonPiiKeys, 8)}`,
    );
  }

  const directMediaSig = computeMediaToolSig(
    lowTool,
    safeArgs,
    opts?.workspaceRoot,
  );
  if (directMediaSig) {
    return directMediaSig;
  }

  // 2. Reads (including str_replace_editor command=view, view_file_outline, view_code_item)
  const strReplaceCmd =
    lowTool === "str_replace_editor"
      ? unquoteArg(safeArgs.command ?? safeArgs.Command).trim().toLowerCase()
      : "";
  if (
    canon === "fs_read" ||
    lowTool === "view_file_outline" ||
    lowTool === "view_code_item" ||
    (lowTool === "str_replace_editor" && strReplaceCmd === "view")
  ) {
    const rawPath = unquoteArg(
      safeArgs.TargetFile ??
        safeArgs.Path ??
        safeArgs.file_path ??
        safeArgs.path ??
        safeArgs.filePath ??
        safeArgs.target_file ??
        safeArgs.targetFile ??
        safeArgs.uri,
    );
    const relPath = formatRelPathForSig(rawPath, opts?.workspaceRoot);
    let range = "full";
    if (lowTool === "view_file_outline") {
      range = "outline";
    } else if (lowTool === "view_code_item") {
      const itemRaw = unquoteArg(
        safeArgs.NodePath ??
          safeArgs.nodePath ??
          safeArgs.ItemName ??
          safeArgs.itemName ??
          safeArgs.symbol ??
          safeArgs.name,
      )
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_.:-]+/g, "_")
        .slice(0, 40);
      range = `item:${itemRaw || "item"}`;
    } else {
      const startVal =
        safeArgs.StartLine ??
        safeArgs.start_line ??
        safeArgs.startLine ??
        safeArgs.offset;
      const endVal =
        safeArgs.EndLine ??
        safeArgs.end_line ??
        safeArgs.endLine ??
        safeArgs.limit;
      const byteOff =
        safeArgs.ByteOffset ?? safeArgs.byte_offset ?? safeArgs.byteOffset;
      const hasStart =
        startVal !== undefined &&
        startVal !== null &&
        String(startVal).trim() !== "";
      const hasEnd =
        endVal !== undefined &&
        endVal !== null &&
        String(endVal).trim() !== "";
      const hasByte =
        byteOff !== undefined &&
        byteOff !== null &&
        String(byteOff).trim() !== "";
      if (hasStart || hasEnd) {
        const sStr = hasStart ? String(startVal).trim() : "1";
        const eStr = hasEnd ? String(endVal).trim() : "end";
        range = `${sStr}-${eStr}${hasByte ? `+b${String(byteOff).trim()}` : ""}`;
      } else if (hasByte) {
        range = `b${String(byteOff).trim()}`;
      }
    }
    return clampToolSignature(`read:${relPath}@${range}`);
  }

  // 3. Edits / Writes
  if (canon === "fs_edit") {
    const isWrite =
      lowTool === "write_file" ||
      lowTool === "write_to_file" ||
      lowTool === "write" ||
      lowTool === "create" ||
      lowTool === "create_file" ||
      lowTool === "save_image" ||
      lowTool === "copilot_createfile" ||
      lowTool === "edit/createfile" ||
      (lowTool === "str_replace_editor" && strReplaceCmd === "create");
    const verb = isWrite ? "write" : "edit";
    let rawPath = unquoteArg(
      safeArgs.TargetFile ??
        safeArgs.Path ??
        safeArgs.file_path ??
        safeArgs.path ??
        safeArgs.filePath ??
        safeArgs.target_file ??
        safeArgs.targetFile ??
        safeArgs.uri,
    );
    if (!rawPath && lowTool === "apply_patch") {
      const patchText = unquoteArg(safeArgs.patch ?? safeArgs.input);
      const m = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/i.exec(
        patchText,
      );
      if (m?.[1]) rawPath = m[1].trim();
    }
    const relPath = formatRelPathForSig(rawPath, opts?.workspaceRoot);
    const editDigest = shortSha(
      JSON.stringify({
        StartLine: safeArgs.StartLine ?? safeArgs.start_line,
        EndLine: safeArgs.EndLine ?? safeArgs.end_line,
        StartByte: safeArgs.StartByte,
        EndByte: safeArgs.EndByte,
        TargetContent: safeArgs.TargetContent,
        ReplacementContent: safeArgs.ReplacementContent,
        old_string: safeArgs.old_string ?? safeArgs.oldString,
        new_string: safeArgs.new_string ?? safeArgs.newString,
        patch: safeArgs.patch,
        content: safeArgs.content,
        CodeContent: safeArgs.CodeContent,
        Instruction: safeArgs.Instruction,
        edits: safeArgs.edits ?? safeArgs.ReplacementChunks,
      }),
      8,
    );
    return clampToolSignature(`${verb}:${relPath}#${editDigest}`);
  }

  // 4. Shell
  if (canon === "shell") {
    const rawCmd = unquoteArg(
      safeArgs.CommandLine ??
        safeArgs.command ??
        safeArgs.cmd ??
        safeArgs.script,
    ).trim();
    let safeCmd = redactSecrets(rawCmd);
    safeCmd = safeCmd.replace(/\?[^\s"'`]+/g, "");
    if (opts?.workspaceRoot) {
      const normWs = normalizeWsPath(opts.workspaceRoot);
      const variants = new Set<string>([
        opts.workspaceRoot.trim(),
        normWs,
        normWs.replace(/\//g, "\\"),
      ]);
      for (const v of variants) {
        if (!v) continue;
        safeCmd = safeCmd.replace(
          new RegExp(escapeRegExpForSig(v) + "[\\\\/]?", "gi"),
          "",
        );
      }
    }
    const homeDir = os.homedir();
    if (homeDir) {
      const normHome = normalizeWsPath(homeDir);
      for (const v of new Set([homeDir, normHome, normHome.replace(/\//g, "\\")])) {
        if (!v) continue;
        safeCmd = safeCmd.replace(
          new RegExp(escapeRegExpForSig(v), "gi"),
          "~",
        );
      }
    }
    safeCmd = safeCmd
      .replace(/[a-zA-Z]:[\\/]Users[\\/][^\\/\s"']+/gi, "~")
      .replace(/\/(?:home|users)\/[^/\s"']+/gi, "~")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    return clampToolSignature(
      `shell:${safeCmd.slice(0, 96)}#${shortSha(safeCmd, 8)}`,
    );
  }

  // 5. Searches / Listings
  if (
    canon === "fs_search" ||
    canon === "fs_glob" ||
    lowTool === "list_dir" ||
    lowTool === "copilot_listdirectory" ||
    lowTool === "copilot_searchcodebase" ||
    lowTool === "copilot_geterrors"
  ) {
    const fp =
      safeArgs.SearchPath ??
      safeArgs.DirectoryPath ??
      safeArgs.path ??
      safeArgs.dirPath ??
      safeArgs.filePath ??
      safeArgs.includePattern ??
      (Array.isArray(safeArgs.filePaths) ? safeArgs.filePaths[0] : undefined);
    const fpStr = fp !== undefined ? unquoteArg(fp).trim() : "";
    const relPathOrRoot = fpStr
      ? formatRelPathForSig(fpStr, opts?.workspaceRoot)
      : ".";
    if (lowTool === "list_dir" || lowTool === "copilot_listdirectory") {
      return clampToolSignature(`list:${relPathOrRoot}`);
    }
    const q = unquoteArg(
      safeArgs.query ??
        safeArgs.Query ??
        safeArgs.pattern ??
        safeArgs.Pattern ??
        safeArgs.regex ??
        safeArgs.includePattern ??
        "",
    );
    return clampToolSignature(`search:${relPathOrRoot}#${shortSha(q, 8)}`);
  }

  // 6. Other tools (fallback)
  const sortedKeys = Object.keys(safeArgs).sort();
  const argShape = sortedKeys
    .map((k) => {
      const v = safeArgs[k];
      return `${k}:${Array.isArray(v) ? "arr" : typeof v}`;
    })
    .join("|");
  return clampToolSignature(
    `${lowTool}:${shortSha(`${sortedKeys.join(",")}:${argShape}`, 8)}`,
  );
}

const MUTATING_BOARD_OPS = new Set(["add", "move", "note", "owner", "plan"]);
const MUTATING_TESTRUN_OPS = new Set(["start", "record", "step", "close"]);

export function isBoardMutationToolCall(
  tname: string,
  args: Record<string, unknown>,
): boolean {
  const resolved = resolveMcpToolAndArgs(tname, args);
  if (!resolved) return false;
  const op = unquoteArg(resolved.mcpArgs.op).toLowerCase();
  if (resolved.mcpTool === "board") return MUTATING_BOARD_OPS.has(op);
  if (resolved.mcpTool === "testrun") return MUTATING_TESTRUN_OPS.has(op);
  return false;
}

function formatShortFile(rawPath: string): string {
  const cleaned = unquoteArg(rawPath).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return "file";
  const base = path.posix.basename(cleaned);
  return base || "file";
}

function summarizeShellCommand(rawCmd: string): string {
  const cmd = unquoteArg(rawCmd).trim();
  const low = cmd.toLowerCase();
  if (!cmd) return "Ran command";
  if (low.includes("smoke_test.py")) return "Ran Python smoke test suite";
  if (low.includes("npm test") || low.includes("node --test")) return "Ran unit tests";
  if (low.includes("npm run check") || low.includes("tsc ")) return "Ran TypeScript typecheck";
  if (low.includes("vite build") || low.includes("npm --prefix web run build")) return "Built web app";
  if (low.includes("npm run build")) return "Built project";
  if (low.includes("py_compile")) return "Checked Python syntax";
  if (low.includes("git status")) return "Checked git status";
  if (low.includes("git diff")) return "Reviewed git diff";
  if (low.includes("tailscale serve")) return "Checked Tailscale serve status";
  // Strip noisy drive paths for cleaner display
  const stripped = cmd.replace(/[a-zA-Z]:[\\/][^\s"']+[\\/](?=[^\s"']+)/g, "");
  return `Run: ${cleanHumanSummary(stripped, 95)}`;
}

function summarizeMediaToolCall(
  toolLow: string,
  args: Record<string, unknown>,
): string | null {
  const rawTarget = unquoteArg(
    args.output_path ??
      args.outputPath ??
      args.save_path ??
      args.savePath ??
      args.target_path ??
      args.targetPath ??
      args.TargetFile ??
      args.file_path ??
      args.filePath ??
      args.Path ??
      args.path ??
      args.filename ??
      args.fileName ??
      args.ImageName ??
      args.imageName,
  ).trim();
  const label = rawTarget
    ? formatShortFile(rawTarget)
    : "image";
  if (
    toolLow === "generate_image" ||
    toolLow === "create_image" ||
    toolLow === "ideogram_generate" ||
    toolLow === "image_gen"
  ) {
    return cleanHumanSummary(`Generated ${label}`, 140);
  }
  if (
    toolLow === "edit_image" ||
    toolLow === "modify_image" ||
    toolLow === "upscale_image" ||
    toolLow === "inpaint_image"
  ) {
    return cleanHumanSummary(`Edited image ${label}`, 140);
  }
  if (
    toolLow === "take_screenshot" ||
    toolLow === "screenshot" ||
    toolLow === "capture_screenshot" ||
    toolLow === "browser_take_screenshot" ||
    toolLow === "page_screenshot"
  ) {
    return cleanHumanSummary(`Captured ${rawTarget ? formatShortFile(rawTarget) : "screenshot"}`, 140);
  }
  if (toolLow === "save_image") {
    return cleanHumanSummary(`Wrote ${label}`, 140);
  }
  return null;
}

export function summarizeToolCall(
  tname: string,
  args: Record<string, unknown>,
): string {
  const low = tname.toLowerCase();

  // 1. MCP Board / Testrun / Projects / Telemetry plain-English summaries
  const mcp = resolveMcpToolAndArgs(tname, args);
  if (mcp) {
    const op = unquoteArg(mcp.mcpArgs.op).toLowerCase();
    const itemId = unquoteArg(mcp.mcpArgs.id ?? mcp.mcpArgs.itemId);
    if (mcp.mcpTool === "board") {
      if (op === "move") {
        const state = unquoteArg(mcp.mcpArgs.state);
        const note = cleanHumanSummary(unquoteArg(mcp.mcpArgs.note), 65);
        const base = `Moved ${itemId || "item"} → ${state || "next"}`;
        return cleanHumanSummary(note ? `${base} — ${note}` : base, 140);
      }
      if (op === "add") {
        const itemType = unquoteArg(mcp.mcpArgs.type) || "item";
        const title = cleanHumanSummary(unquoteArg(mcp.mcpArgs.title), 100);
        return cleanHumanSummary(
          title ? `Added ${itemType}: ${title}` : `Added ${itemType} to board`,
          140,
        );
      }
      if (op === "status") return "Checked sprint board status";
      if (op === "next") return "Checked next ready work items";
      if (op === "show") return `Inspected work item ${itemId || ""}`.trim();
      if (op === "note") {
        const txt = cleanHumanSummary(
          unquoteArg(mcp.mcpArgs.text ?? mcp.mcpArgs.note),
          75,
        );
        return cleanHumanSummary(
          txt ? `Added note on ${itemId || "item"} — ${txt}` : `Added note on ${itemId || "item"}`,
          140,
        );
      }
      if (op === "owner") {
        const owner = unquoteArg(mcp.mcpArgs.owner);
        return `Assigned ${itemId || "item"} to ${owner || "agent"}`;
      }
      if (op === "plan") {
        const sp = unquoteArg(mcp.mcpArgs.sprint);
        return `Planned sprint ${sp || ""}`.trim();
      }
      if (op === "gate") return "Checked QA release gate";
      if (op === "report") return "Generated sprint report";
      return cleanHumanSummary(`Updated board (${op || "query"})`, 140);
    }

    if (mcp.mcpTool === "testrun") {
      const runId = unquoteArg(
        mcp.mcpArgs.run_id ?? mcp.mcpArgs.runId ?? mcp.mcpArgs.run ?? mcp.mcpArgs.id,
      );
      const cp = unquoteArg(mcp.mcpArgs.checkpoint ?? mcp.mcpArgs.cp);
      const result = unquoteArg(mcp.mcpArgs.result).toUpperCase();
      const suite = unquoteArg(mcp.mcpArgs.suite);
      if (op === "start") {
        return `Started ${suite || "smoke"} QA testrun`;
      }
      if (op === "record" || op === "step") {
        return cleanHumanSummary(
          `Recorded ${cp || "checkpoint"} ${result || "RESULT"} on ${runId || "testrun"}`,
          140,
        );
      }
      if (op === "close") {
        return `Closed QA testrun ${runId || ""}`.trim();
      }
      if (op === "list") return "Listed recent QA testruns";
      return cleanHumanSummary(`QA testrun (${op || "query"})`, 140);
    }

    if (mcp.mcpTool === "projects") {
      if (op === "register") {
        const pid = unquoteArg(mcp.mcpArgs.id ?? mcp.mcpArgs.title);
        return pid ? `Registered project ${pid}` : "Registered project";
      }
      return "Listed / checked registered projects";
    }

    if (mcp.mcpTool === "context_pool") {
      const key = unquoteArg(mcp.mcpArgs.key).trim();
      const title = unquoteArg(mcp.mcpArgs.title).trim();
      const sprint = unquoteArg(mcp.mcpArgs.sprint).trim();
      const mode = unquoteArg(mcp.mcpArgs.mode).trim();
      if (op === "pack") {
        return cleanHumanSummary(
          `Packed context pool${sprint ? ` (${sprint})` : ""}`,
          140,
        );
      }
      if (op === "get") {
        return cleanHumanSummary(`Read context pool: ${key || "entry"}`, 140);
      }
      if (op === "put") {
        return cleanHumanSummary(
          `Published context note: ${key || title || "entry"}`,
          140,
        );
      }
      if (op === "list") return "Listed context pool entries";
      if (op === "invalidate") {
        return cleanHumanSummary(
          `Invalidated context pool (${mode || "stale"})`,
          140,
        );
      }
      if (op === "prune") return "Pruned stale context pool entries";
      if (op === "stats") return "Checked context pool stats";
      return cleanHumanSummary(`Context pool (${op || "query"})`, 140);
    }

    if (mcp.mcpTool === "ask_human") {
      const promptId = unquoteArg(
        mcp.mcpArgs.promptId ?? mcp.mcpArgs.prompt_id,
      ).trim();
      if (promptId) {
        return cleanHumanSummary(
          `Re-attached ask_human (${cleanHumanSummary(promptId, 32)})`,
          140,
        );
      }
      const qs = parseQuestionsArrayForSig(mcp.mcpArgs);
      const firstQ =
        qs && qs.length > 0
          ? typeof qs[0] === "string"
            ? qs[0]
            : qs[0] && typeof qs[0] === "object"
              ? unquoteArg(
                  (qs[0] as Record<string, unknown>).question ??
                    (qs[0] as Record<string, unknown>).header ??
                    (qs[0] as Record<string, unknown>).title,
                )
              : ""
          : "";
      const qLabel = cleanHumanSummary(
        unquoteArg(mcp.mcpArgs.title) ||
          firstQ ||
          unquoteArg(
            mcp.mcpArgs.question ?? mcp.mcpArgs.prompt ?? mcp.mcpArgs.message,
          ),
        90,
      );
      return qLabel
        ? cleanHumanSummary(`Ask user: ${qLabel}`, 120)
        : "Asked user in Studio";
    }

    if (mcp.mcpTool === "open_studio") {
      const view = unquoteArg(mcp.mcpArgs.view).trim();
      const mockupId = unquoteArg(mcp.mcpArgs.mockupId).trim();
      return cleanHumanSummary(
        mockupId
          ? `Opened Studio (${view || "mockups"}: ${mockupId})`
          : `Opened Studio (${view || "topology"})`,
        140,
      );
    }

    if (mcp.mcpTool === "telemetry") {
      const sum = cleanHumanSummary(unquoteArg(mcp.mcpArgs.summary), 120);
      const window = unquoteArg(mcp.mcpArgs.window).trim();
      if (op === "insights") {
        return cleanHumanSummary(
          `Queried usage insights (${window || "7d"})`,
          140,
        );
      }
      if (op === "breakdown") {
        return cleanHumanSummary(
          `Queried token breakdown (${window || "session"})`,
          140,
        );
      }
      if (op === "retrospective") return "Loaded session retrospective";
      if (op === "handoff") {
        return cleanHumanSummary(
          sum ? `Handoff: ${sum}` : "Recorded agent handoff telemetry",
          140,
        );
      }
      return sum || "Emitted live telemetry event";
    }

    const mediaSummary = summarizeMediaToolCall(mcp.mcpTool, mcp.mcpArgs);
    if (mediaSummary) {
      return mediaSummary;
    }

    return cleanHumanSummary(`MCP: ${prettifyAgentLabel(mcp.mcpTool)}`, 140);
  }

  const directMediaSummary = summarizeMediaToolCall(low, args);
  if (directMediaSummary) {
    return directMediaSummary;
  }

  // 2. File & workspace tools
  if (low === "str_replace_editor") {
    const cmd = unquoteArg(args.command ?? args.Command).trim().toLowerCase();
    const p = unquoteArg(
      args.Path ??
        args.file_path ??
        args.path ??
        args.filePath ??
        args.target_file ??
        args.targetFile ??
        args.uri,
    );
    if (cmd === "view") return `Read ${formatShortFile(p)}`;
    if (cmd === "create") return `Wrote ${formatShortFile(p)}`;
    return `Edited ${formatShortFile(p)}`;
  }
  if (
    low === "read_file" ||
    low === "read" ||
    low === "copilot_readfile" ||
    low === "view_file" ||
    low === "view"
  ) {
    const p = unquoteArg(
      args.Path ??
        args.file_path ??
        args.path ??
        args.filePath ??
        args.target_file ??
        args.targetFile ??
        args.uri,
    );
    return `Read ${formatShortFile(p)}`;
  }
  if (
    low === "write_file" ||
    low === "write_to_file" ||
    low === "write" ||
    low === "create" ||
    low === "create_file" ||
    low === "save_image" ||
    low === "copilot_createfile" ||
    low === "edit/createfile"
  ) {
    const p = unquoteArg(
      args.TargetFile ??
        args.Path ??
        args.file_path ??
        args.path ??
        args.filePath ??
        args.target_file ??
        args.targetFile ??
        args.uri,
    );
    return `Wrote ${formatShortFile(p)}`;
  }
  if (
    low === "edit_file" ||
    low === "edit" ||
    low === "str_replace" ||
    low === "multiedit" ||
    low === "apply_patch" ||
    low === "copilot_applypatch" ||
    low === "copilot_edit" ||
    low === "copilot_replacestring" ||
    low === "copilot_multireplacestring" ||
    low === "edit/editfiles" ||
    low === "replace_file_content" ||
    low === "multi_replace_file_content"
  ) {
    let p = unquoteArg(
      args.Path ??
        args.file_path ??
        args.path ??
        args.filePath ??
        args.target_file ??
        args.targetFile ??
        args.uri,
    );
    if (!p && low === "apply_patch") {
      const patchText = unquoteArg(args.patch ?? args.input);
      const m = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/i.exec(patchText);
      if (m?.[1]) p = m[1].trim();
    }
    return `Edited ${formatShortFile(p)}`;
  }
  if (
    low === "grep_search" ||
    low === "grep" ||
    low === "rg" ||
    low === "copilot_findtextinfiles"
  ) {
    const q = cleanHumanSummary(
      unquoteArg(args.query ?? args.Query ?? args.pattern ?? args.Pattern ?? args.regex),
      60,
    );
    return q ? `Search: ${q}` : "Searched workspace text";
  }
  if (
    low === "find_by_name" ||
    low === "glob" ||
    low === "copilot_findfiles"
  ) {
    const q = unquoteArg(
      args.query ?? args.Query ?? args.pattern ?? args.Pattern ?? args.includePattern,
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    return q ? `Find files: ${q}` : "Found workspace files";
  }
  if (low === "list_dir" || low === "copilot_listdirectory") {
    const p = unquoteArg(
      args.path ?? args.dirPath ?? args.DirectoryPath ?? args.Path ?? args.filePath,
    );
    return p ? `Listed ${formatShortFile(p)}` : "Listed directory";
  }
  if (low === "copilot_searchcodebase") {
    const q = cleanHumanSummary(unquoteArg(args.query ?? args.Query), 60);
    return q ? `Codebase search: ${q}` : "Searched codebase";
  }
  if (low === "copilot_geterrors") {
    const fp =
      args.filePath ??
      args.path ??
      (Array.isArray(args.filePaths) ? args.filePaths[0] : undefined);
    const p = unquoteArg(fp);
    return p ? `Checked errors: ${formatShortFile(p)}` : "Checked workspace errors";
  }

  // 3. Shell tools
  if (
    low === "run_command" ||
    low === "bash" ||
    low === "powershell" ||
    low === "run_in_terminal" ||
    low === "execute/runinterminal"
  ) {
    const explicit = unquoteArg(args.toolSummary ?? args.description);
    if (explicit) {
      return cleanHumanSummary(`Run: ${explicit}`, 120);
    }
    return summarizeShellCommand(
      unquoteArg(args.CommandLine ?? args.command),
    );
  }

  // 4. Subagent & messaging tools
  if (
    low === "invoke_subagent" ||
    low === "agent" ||
    low === "task" ||
    low === "runsubagent" ||
    low === "agent/runsubagent"
  ) {
    const role = unquoteArg(
      args.Role ??
        args.TypeName ??
        args.subagent_type ??
        args.agent_type ??
        args.agentType ??
        args.agentName ??
        args.subAgentName ??
        args.subagentName ??
        args.name ??
        args.description,
    );
    return cleanHumanSummary(`Spawned ${role || "subagent"}`, 140);
  }
  if (HUMAN_TOOL_SET.has(low)) {
    const q = cleanHumanSummary(
      unquoteArg(args.question ?? args.prompt ?? args.message ?? args.title),
      90,
    );
    return q ? cleanHumanSummary(`Ask user: ${q}`, 120) : "Waiting for user answer";
  }
  if (
    low === "web_fetch" ||
    low === "webfetch" ||
    low === "read_url_content" ||
    low === "copilot_fetchwebpage" ||
    low === "vscode_fetchwebpage_internal"
  ) {
    const url = unquoteArg(args.url ?? args.uri ?? args.Url ?? args.URL);
    return url ? cleanHumanSummary(`Fetch ${url}`, 100) : "Fetched web page";
  }
  if (low === "send_message" || low === "sendmessage") {
    return "Sent message";
  }
  if (low === "write_agent") {
    const target = unquoteArg(
      args.agent_id ?? args.agentId ?? args.recipient ?? args.target ?? args.name,
    );
    const msg = cleanHumanSummary(unquoteArg(args.message ?? args.content ?? args.body), 80);
    return cleanHumanSummary(
      target
        ? msg
          ? `Message ${target}: ${msg}`
          : `Messaged ${target}`
        : msg
          ? `Message agent: ${msg}`
          : "Messaged subagent",
      140,
    );
  }
  if (low === "read_agent") {
    const target = unquoteArg(args.agent_id ?? args.agentId ?? args.target ?? args.name);
    return cleanHumanSummary(
      target ? `Read response from ${target}` : "Read subagent response",
      140,
    );
  }

  // 5. Copilot/Agent utility tools
  if (low === "sql") {
    const desc = cleanHumanSummary(unquoteArg(args.description ?? args.query), 80);
    return desc ? `SQL: ${desc}` : "Queried session SQL";
  }
  if (low === "skill") {
    const name = unquoteArg(args.skill ?? args.name);
    return name ? `Loaded skill: ${name}` : "Loaded skill";
  }
  if (low === "tool_search_tool") {
    const q = cleanHumanSummary(unquoteArg(args.query), 60);
    return q ? `Search tools: ${q}` : "Searched tools";
  }
  if (low === "rename_chat") {
    const title = cleanHumanSummary(unquoteArg(args.title ?? args.name), 80);
    return title ? `Renamed chat: ${title}` : "Renamed chat";
  }
  if (low === "manage_todo_list" || low === "todowrite") {
    const rawList = sanitizeExecutionSteps(args.todoList ?? args.todos);
    if (rawList.length > 0) {
      const doneCount = rawList.filter((s) => {
        const st = s.status.toLowerCase();
        return st === "done" || st === "completed" || st === "complete";
      }).length;
      return `Updated todo list (${doneCount}/${rawList.length} done)`;
    }
    return "Updated todo list";
  }
  if (low === "taskcreate") {
    const subj = cleanHumanSummary(unquoteArg(args.subject ?? args.title), 80);
    return subj ? `Created task: ${subj}` : "Created task";
  }
  if (low === "taskupdate") {
    const tid = unquoteArg(args.taskId ?? args.id).trim();
    const st = unquoteArg(args.status).trim();
    if (tid && st) return cleanHumanSummary(`Updated task #${tid} (${st})`, 100);
    if (tid) return cleanHumanSummary(`Updated task #${tid}`, 100);
    return "Updated task";
  }
  if (low === "update_steps") {
    const rawSteps = sanitizeExecutionSteps(args.steps);
    if (rawSteps.length > 0) {
      const doneCount = rawSteps.filter((s) => {
        const st = s.status.toLowerCase();
        return st === "done" || st === "completed" || st === "complete";
      }).length;
      return `Updated steps (${doneCount}/${rawSteps.length} done)`;
    }
    return "Updated steps";
  }
  if (low === "update_focus") {
    const focus = cleanHumanSummary(unquoteArg(args.focus), 80);
    return focus ? `Focus: ${focus}` : "Updated focus";
  }

  return cleanHumanSummary(`Tool: ${tname}`, 120);
}

export function matchProjectIdForWorkspace(
  workspacePath: string | undefined,
  registeredProjects: ReadonlyArray<{ id: string; root: string }>,
): string | undefined {
  if (!workspacePath) return undefined;
  const normWs = normalizeWsPath(workspacePath);
  if (!normWs) return undefined;

  // Longest-root prefix match; NEVER reverse-prefix a parent dir onto a sibling child!
  const sorted = [...registeredProjects]
    .map((p) => ({ id: p.id, root: normalizeWsPath(p.root) }))
    .filter((p) => p.root.length > 0)
    .sort((a, b) => b.root.length - a.root.length);

  for (const proj of sorted) {
    if (normWs === proj.root || normWs.startsWith(proj.root + "/")) {
      return proj.id;
    }
  }
  return undefined;
}

export function inferContextWindow(model: string, ide?: IdeSource): number {
  const low = (model || "").trim().toLowerCase();
  if (low.includes("[1m]")) return 1_000_000;
  if (!low || low === "unknown") {
    return ide === "antigravity" ? 1_000_000 : 200_000;
  }
  if (/\bmai\b/i.test(low) || /^mai[-_]/i.test(low)) {
    return 1_000_000;
  }
  if (
    low.includes("gemini") ||
    low.includes("gpt-4.1") ||
    low.includes("gpt 4.1") ||
    low.includes("gpt-5.4") ||
    low.includes("gpt 5.4") ||
    low.includes("gpt-6") ||
    low.includes("gpt 6") ||
    /claude[-_ ]?(?:opus|sonnet|haiku|fable)[-_ ]?5/.test(low)
  ) {
    return 1_000_000;
  }
  if (
    low.includes("gpt-5") ||
    low.includes("gpt 5")
  ) {
    return 400_000;
  }
  if (
    low.includes("gpt-4o") ||
    low.includes("gpt 4o") ||
    /\bo[134](?:\b|-|_)/.test(low)
  ) {
    return 128_000;
  }
  return 200_000;
}

export function lookupModelContextWindow(
  model: string,
  modelContextWindows?: Record<string, number>,
): number | undefined {
  if (!modelContextWindows || !model) return undefined;
  const low = model.trim().toLowerCase();
  if (!low || low === "unknown") return undefined;
  const direct = modelContextWindows[low];
  if (typeof direct === "number" && Number.isFinite(direct) && direct > 0) {
    return Math.round(direct);
  }
  const stripped = low.replace(/\s*\([^)]+\)\s*$/, "").trim();
  if (stripped && stripped !== low) {
    const byStripped = modelContextWindows[stripped];
    if (
      typeof byStripped === "number" &&
      Number.isFinite(byStripped) &&
      byStripped > 0
    ) {
      return Math.round(byStripped);
    }
  }
  const pretty = prettifyModelName(model).toLowerCase();
  if (pretty && pretty !== low) {
    const byPretty = modelContextWindows[pretty];
    if (typeof byPretty === "number" && Number.isFinite(byPretty) && byPretty > 0) {
      return Math.round(byPretty);
    }
  }
  return undefined;
}

const MODEL_PREFIX_RE = /^(?:copilot|models|google|anthropic|openai|azure|vertex)\//i;

export function prettifyModelName(raw: string): string {
  const trimmed = unquoteArg(raw).trim();
  if (!trimmed) return "";
  const lowRaw = trimmed.toLowerCase();
  if (lowRaw === "inherit" || lowRaw === "unknown" || lowRaw === "default") {
    return "";
  }

  // Strip provider prefixes like "copilot/claude-sonnet-4" or "models/gemini-2.5-pro"
  const stripped = trimmed.replace(MODEL_PREFIX_RE, "").trim();
  if (!stripped) return "";

  const m1m = /\s*\[1m\]\s*$/i.exec(stripped);
  const core = m1m ? stripped.slice(0, m1m.index).trim() : stripped;
  const suffix = m1m ? " [1m]" : "";
  if (!core) return "";

  // Preserve already-descriptive display names like "Gemini 4 Neon (High)"
  if (/\s/.test(core) && /[A-Z]/.test(core)) {
    return core + suffix;
  }

  const low = core.toLowerCase();
  if (low === "flash") return "Gemini Flash" + suffix;
  if (low === "flash_lite" || low === "flash-lite") {
    return "Gemini Flash Lite" + suffix;
  }
  if (low === "pro") return "Gemini Pro" + suffix;
  if (low === "haiku") return "Claude Haiku" + suffix;
  if (low === "sonnet") return "Claude Sonnet" + suffix;
  if (low === "opus") return "Claude Opus" + suffix;

  // Match Gemini tier suffix pattern e.g. "gemini-4-neon-high" -> "Gemini 4 Neon (High)"
  const geminiTierMatch = /^gemini[-_](\d+(?:\.\d+)?)[-_]([a-z0-9]+)[-_](xhigh|high|medium|low)$/i.exec(
    core,
  );
  if (geminiTierMatch?.[1] && geminiTierMatch[2] && geminiTierMatch[3]) {
    const ver = geminiTierMatch[1];
    const variant =
      geminiTierMatch[2].charAt(0).toUpperCase() +
      geminiTierMatch[2].slice(1).toLowerCase();
    const rawTier = geminiTierMatch[3].toLowerCase();
    const tier =
      rawTier === "xhigh"
        ? "XHigh"
        : rawTier.charAt(0).toUpperCase() + rawTier.slice(1);
    return `Gemini ${ver} ${variant} (${tier})${suffix}`;
  }

  // Match GPT models cleanly
  if (low.startsWith("gpt-")) {
    return "GPT-" + core.slice(4) + suffix;
  }
  if (/^o[134](?:[-_].+)?$/i.test(core)) {
    return core.replace(/_/g, "-") + suffix;
  }

  // Strip trailing YYYYMMDD snapshot date suffixes (e.g. claude-sonnet-4-5-20250929)
  const withoutDate = core.replace(/[-_]20\d{6}$/, "");

  // Convert hyphen/underscore slugs (e.g. "claude-sonnet-4" -> "Claude Sonnet 4",
  // "claude-sonnet-4-5" -> "Claude Sonnet 4.5", "gemini-2.5-flash" -> "Gemini 2.5 Flash")
  const tokens = withoutDate.split(/[-_]+/).filter(Boolean);
  const formatted: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    // Join consecutive single-digit minor version tokens with "." (e.g. ["4", "5"] -> "4.5")
    if (
      /^\d+$/.test(tok) &&
      formatted.length > 0 &&
      /^\d+$/.test(formatted[formatted.length - 1]!)
    ) {
      formatted[formatted.length - 1] = `${formatted[formatted.length - 1]}.${tok}`;
      continue;
    }
    if (/^\d+(?:\.\d+)?$/.test(tok)) {
      formatted.push(tok);
    } else {
      formatted.push(tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase());
    }
  }
  return formatted.join(" ") + suffix;
}

const RECOMMENDED_RE = /\s*\(recommended\)\s*/i;

export function normalizePendingOption(
  raw: unknown,
): PendingQuestionOption | null {
  if (typeof raw === "string") {
    const unq = unquoteArg(raw).trim();
    if (!unq) return null;
    const recommended = RECOMMENDED_RE.test(unq);
    const cleaned = unq.replace(/\s*\(recommended\)\s*/gi, " ").trim();
    return {
      label: cleaned || unq,
      ...(recommended ? { recommended: true } : {}),
    };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const rawLabel = unquoteArg(
      rec.label ?? rec.title ?? rec.value ?? rec.name ?? rec.id,
    ).trim();
    if (!rawLabel) return null;
    const recommended =
      rec.recommended === true || RECOMMENDED_RE.test(rawLabel);
    const cleaned = rawLabel.replace(/\s*\(recommended\)\s*/gi, " ").trim();
    const id =
      typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const description =
      typeof rec.description === "string" && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    return {
      ...(id ? { id } : {}),
      label: cleaned || rawLabel,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended: true } : {}),
    };
  }
  return null;
}

export function normalizePendingQuestions(
  raw: unknown,
  opts?: { defaultAllowCustomInput?: boolean },
): PendingQuestionItem[] {
  let target = raw;
  if (typeof target === "string") {
    const unq = unquoteArg(target).trim();
    if (unq.startsWith("[") || unq.startsWith("{")) {
      try {
        target = JSON.parse(unq);
      } catch {
        // Not valid JSON; treat string as single text question below.
        target = unq;
      }
    } else {
      target = unq;
    }
  }

  if (typeof target === "string") {
    const qText = target.trim();
    if (!qText) return [];
    return [
      {
        question: qText,
        type: "text",
        options: [],
        ...(opts?.defaultAllowCustomInput !== undefined
          ? { allowCustomInput: opts.defaultAllowCustomInput }
          : {}),
      },
    ];
  }

  let rawItems: unknown[] = [];
  if (Array.isArray(target)) {
    rawItems = target;
  } else if (target && typeof target === "object") {
    const obj = target as Record<string, unknown>;
    if (obj.questions !== undefined) {
      return normalizePendingQuestions(obj.questions, opts);
    }
    if (
      obj.question !== undefined ||
      obj.message !== undefined ||
      obj.prompt !== undefined ||
      obj.text !== undefined ||
      obj.title !== undefined
    ) {
      rawItems = [obj];
    }
  }

  const out: PendingQuestionItem[] = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      const qText = unquoteArg(item).trim();
      if (qText) {
        out.push({
          question: qText,
          type: "text",
          options: [],
          ...(opts?.defaultAllowCustomInput !== undefined
            ? { allowCustomInput: opts.defaultAllowCustomInput }
            : {}),
        });
      }
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;

    const msgVal =
      typeof rec.message === "object" && rec.message !== null
        ? (rec.message as Record<string, unknown>).value
        : rec.message;
    const questionText = unquoteArg(
      rec.question ?? msgVal ?? rec.prompt ?? rec.text ?? rec.title,
    ).trim();
    if (!questionText) continue;

    const rawHeader = unquoteArg(rec.header ?? rec.title).trim();
    const header =
      rawHeader && rawHeader !== questionText ? rawHeader : undefined;

    let rawOpts = rec.options ?? rec.choices;
    if (typeof rawOpts === "string") {
      const unqOpts = unquoteArg(rawOpts).trim();
      if (unqOpts.startsWith("[")) {
        try {
          rawOpts = JSON.parse(unqOpts);
        } catch {
          rawOpts = [];
        }
      }
    }
    const options: PendingQuestionOption[] = Array.isArray(rawOpts)
      ? rawOpts
          .map((o) => normalizePendingOption(o))
          .filter((o): o is PendingQuestionOption => o !== null)
      : [];

    const rawType = unquoteArg(rec.type).trim().toLowerCase();
    const isMulti =
      rawType === "multiselect" ||
      rawType === "multi_select" ||
      rec.is_multi_select === true ||
      unquoteArg(rec.is_multi_select).toLowerCase() === "true" ||
      rec.isMultiSelect === true ||
      rec.multiSelect === true;

    const type: PendingQuestionItem["type"] =
      options.length === 0 || rawType === "text" || rawType === "freeform"
        ? "text"
        : isMulti
          ? "multi_select"
          : "single_select";

    const id =
      typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const allowCustomInput =
      typeof rec.allowCustomInput === "boolean"
        ? rec.allowCustomInput
        : typeof rec.allowFreeformInput === "boolean"
          ? rec.allowFreeformInput
          : typeof rec.allow_custom_input === "boolean"
            ? rec.allow_custom_input
            : typeof rec.allow_freeform === "boolean"
              ? rec.allow_freeform
              : typeof rec.allowFreeform === "boolean"
                ? rec.allowFreeform
                : opts?.defaultAllowCustomInput;
    const defaultValue =
      typeof rec.defaultValue === "string"
        ? rec.defaultValue
        : typeof rec.default_value === "string"
          ? rec.default_value
          : undefined;

    out.push({
      ...(id ? { id } : {}),
      ...(header ? { header } : {}),
      question: questionText,
      type,
      options,
      ...(allowCustomInput !== undefined ? { allowCustomInput } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
  }

  return out;
}

export function computePendingPromptId(
  agentId: string,
  toolCallId?: string,
  eventId?: string,
): string {
  if (toolCallId && toolCallId.trim()) {
    return `prompt:${agentId}:${toolCallId.trim()}`;
  }
  return `prompt:${agentId}:${eventId ?? "pending"}`;
}

function extractRawArgsObject(
  payload: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const candidates = [
    payload.args,
    payload.input,
    payload.toolArgs,
    payload.toolInput,
    payload.toolSpecificData,
  ];
  for (const c of candidates) {
    if (c && typeof c === "object" && !Array.isArray(c)) {
      return c as Record<string, unknown>;
    }
  }
  return payload;
}

/**
 * Returns `true` when an event is a legitimate `ask_human({ promptId })`
 * 150s transport re-attach call (which must not count as repeated tool churn).
 */
export function isAskHumanReattachEvent(
  ev: Pick<EnrichedEvent, "toolName" | "toolSignature" | "summary" | "payload">,
): boolean {
  if (ev.toolSignature?.startsWith("mcp:ask_human:reattach:")) {
    return true;
  }
  if (/^re-?attached\s+ask_human\b/i.test((ev.summary ?? "").trim())) {
    return true;
  }
  const rawArgs = extractRawArgsObject(ev.payload);
  const resolved = ev.toolName
    ? resolveMcpToolAndArgs(ev.toolName, rawArgs)
    : null;
  const isAskHuman =
    resolved?.mcpTool === "ask_human" ||
    Boolean(ev.toolSignature?.startsWith("mcp:ask_human:"));
  if (!isAskHuman) return false;
  const argsObj = resolved?.mcpArgs ?? rawArgs;
  const promptId = unquoteArg(argsObj.promptId ?? argsObj.prompt_id).trim();
  const qs = parseQuestionsArrayForSig(argsObj);
  const hasQuestions = Boolean(
    (qs && qs.length > 0) ||
      unquoteArg(argsObj.question ?? argsObj.prompt).trim(),
  );
  if (promptId && !hasQuestions) {
    return true;
  }
  return /re-?attach/i.test(ev.summary ?? "");
}

/**
 * Returns `true` for state-sensitive read queries (`board status`, `board next`,
 * `git status`) whose churn epoch resets after intervening mutations or subagent turns.
 */
export function isStateQueryEvent(
  ev: Pick<EnrichedEvent, "toolSignature" | "summary">,
): boolean {
  const sig = ev.toolSignature ?? "";
  if (
    sig.startsWith("mcp:board:status") ||
    sig.startsWith("mcp:board:next") ||
    sig.startsWith("shell:git status")
  ) {
    return true;
  }
  return /^Checked (?:sprint board status|next ready work items|git status)$/i.test(
    (ev.summary ?? "").trim(),
  );
}

/**
 * Returns `true` when an event mutates board/code/subagent state and therefore
 * advances the state-query churn epoch.
 */
export function isStateMutatingTransition(
  ev: Pick<EnrichedEvent, "kind" | "toolName" | "summary" | "payload">,
): boolean {
  if (
    ev.kind === "board_mutation" ||
    ev.kind === "subagent_spawn" ||
    ev.kind === "subagent_done"
  ) {
    return true;
  }
  if (ev.kind === "tool_start" || ev.kind === "tool_end") {
    const low = (ev.toolName ?? "").trim().toLowerCase();
    if (!low) return false;
    if (low === "str_replace_editor") {
      const argsObj = extractRawArgsObject(ev.payload);
      const cmd = unquoteArg(argsObj.command ?? argsObj.Command)
        .trim()
        .toLowerCase();
      if (cmd === "view" || (!cmd && /\bview\b/i.test(ev.summary ?? ""))) {
        return false;
      }
      return true;
    }
    return (
      canonicalDedupToolName(low) === "fs_edit" ||
      low === "copilot_createdirectory" ||
      low.startsWith("edit/")
    );
  }
  return false;
}

/**
 * Computes the canonical churn signature for repeat-call detection, excluding
 * `ask_human` re-attaches (`null`) and scoping state queries to `stateEpoch`.
 */
export function getChurnSignature(
  ev: Pick<
    EnrichedEvent,
    "agentId" | "toolName" | "toolSignature" | "summary" | "payload"
  >,
  stateEpoch: number,
): string | null {
  if (isAskHumanReattachEvent(ev)) {
    return null;
  }
  const sig = ev.toolSignature?.trim();
  const base = sig
    ? `${ev.agentId}::${sig}`
    : `${ev.agentId}::${
        canonicalDedupToolName(ev.toolName) ||
        (ev.toolName ?? "").trim().toLowerCase()
      }::${(ev.summary ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ")
        .slice(0, 120)}`;
  return isStateQueryEvent(ev) ? `${base}::e${stateEpoch}` : base;
}
