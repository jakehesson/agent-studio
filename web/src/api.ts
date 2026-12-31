import type {
  ArchitectureProfile,
  BoardApiResponse,
  BoardColumnPreset,
  BoardCriticalPathReport,
  BoardCriticalPathResponse,
  BoardData,
  BoardFeature,
  BoardItem,
  BoardUninstallHandling,
  CheckStatus,
  ConnectionState,
  ContextPackRequest,
  ContextPackResult,
  ContextPoolInvalidateRequest,
  ContextPoolInvalidateResult,
  ContextPoolResponse,
  DoctorApiResponse,
  DoctorCheckItem,
  DoctorGitignoreApplyResponse,
  DoctorGitignoreApplyResult,
  DoctorGitignorePreview,
  DoctorGitignoreRemoveResponse,
  DoctorGitignoreRemoveResult,
  DoctorGitignoreReport,
  DoctorGitignoreTarget,
  DoctorMigrationWarning,
  FeatureActiveSession,
  FeedbackStatusResponse,
  FeedbackSubmissionPayload,
  FeedbackSubmitResult,
  FitnessCodegenFormatInput,
  FitnessConfigOverwriteError as FitnessConfigOverwriteErrorResponse,
  FitnessMode,
  GlossaryScaffoldResult,
  GlossaryStatus,
  HostIde,
  IdeFilter,
  IdeHealthCard,
  IdeModelOverride,
  IdeSource,
  LayerScanReport,
  MethodologyConflictResponse,
  MockupActivityPhase,
  MockupActivityStep,
  MockupAgentActivity,
  MockupDispatcherLifecycleState,
  MockupDispatcherState,
  MockupStepProgress,
  MockupStepProgressItem,
  MockupStepProgressStatus,
  MockupChatMessage,
  MockupChatPostResponse,
  MockupChatReadResponse,
  MockupChatResponse,
  MockupChatTarget,
  MockupElementContext,
  MockupEntry,
  MockupSseEvent,
  MockupSseReason,
  MockupsApiResponse,
  ModelCapabilityTag,
  ModelIndex,
  ModelIndexOverlay,
  ModelIndexView,
  ModelRoutingPolicy,
  ModelTier,
  PatchTeamMethodologyRequest,
  PatchTeamMethodologyResponse,
  PendingHumanPrompt,
  ProcessProfile,
  PromptStatus,
  RegisteredProject,
  RetrospectiveHistoryResponse,
  SessionRetrospectivePacket,
  SessionSnapshot,
  SessionsResponse,
  TeamDetailsResponse,
  TeamMethodologyResponse,
  TestrunRecord,
  UninstallExecuteResponse,
  UninstallPlan,
  UninstallScope,
  UsageBreakdownResponse,
  UsageBreakdownWindow,
  UsageInsightsResponse,
  UsageInsightsWindow,
  WorkflowModelRouting,
  WorkspaceInitRequest,
  WorkspaceInitResponse,
  WorkspaceSetupStatus,
  WriteFitnessConfigResult,
} from "./types.js";
import {
  normalizePendingHumanPrompt,
  normalizeServerSnapshot,
} from "./state/snapshot.js";
import {
  normalizeModelIndexHealth,
  normalizeModelIndexView,
  normalizeWorkflowRouting,
  synthesizeModelIndexViewFromTeam,
} from "./state/modelIndex.js";
import { normalizeStatus } from "./utils.js";
import {
  buildPrefilledIssueUrl,
  FEEDBACK_GITHUB_OWNER,
  FEEDBACK_GITHUB_REPO,
  FEEDBACK_NEW_ISSUE_URL,
  isAllowedFeedbackIssueUrl,
  isAllowedFeedbackNewIssueUrl,
  sanitizeClientDiagnostics,
} from "./utils/feedbackUrl.js";

export interface McpToolCallResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}

export interface McpAppClientLike {
  callServerTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<McpToolCallResult>;
  openLink?: (params: { url: string }) => Promise<{ isError?: boolean }>;
}

let mcpTransport: McpAppClientLike | null = null;
const MCP_MAX_CONCURRENT = 2;
let mcpInFlight = 0;
const mcpWaitQueue: Array<() => void> = [];

export const STUDIO_AUTH_STORAGE_KEY = "agentStudio:authToken";
let memoryStudioAuthToken: string | null = null;
const studioAuthRequiredListeners = new Set<() => void>();

export interface HostParentBridgeLike {
  isTrustedHostParentEvent(event: MessageEvent): boolean;
  postToHostParent(message: unknown): boolean;
}

let registeredHostParentBridge: HostParentBridgeLike | null = null;
let fallbackPinnedParentOrigin: string | null = null;
const VSCODE_WEBVIEW_ORIGIN_RE = /^vscode-webview:\/\/[a-z0-9._-]+$/i;
const VSCODE_CDN_WEBVIEW_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.vscode-cdn\.net$/i;

function isValidWebviewParentOrigin(
  origin: string | null | undefined
): origin is string {
  return (
    typeof origin === "string" &&
    (VSCODE_WEBVIEW_ORIGIN_RE.test(origin) ||
      VSCODE_CDN_WEBVIEW_ORIGIN_RE.test(origin))
  );
}

export function setHostParentBridge(bridge: HostParentBridgeLike | null): void {
  registeredHostParentBridge = bridge;
}

function resolveFallbackParentOrigin(): string | null {
  if (fallbackPinnedParentOrigin) return fallbackPinnedParentOrigin;
  if (typeof window === "undefined" || !window.parent || window.parent === window) {
    return null;
  }
  try {
    const sp = new URLSearchParams(window.location?.search ?? "");
    const rawParent = sp.get("parentOrigin")?.trim();
    if (rawParent) {
      let origin = rawParent;
      try {
        origin = new URL(rawParent).origin;
      } catch {
        // Keep raw if already an origin
      }
      if (isValidWebviewParentOrigin(origin)) {
        fallbackPinnedParentOrigin = origin;
        return fallbackPinnedParentOrigin;
      }
    }
  } catch {
    // Ignore
  }
  if (typeof document !== "undefined" && document.referrer) {
    try {
      const refOrigin = new URL(document.referrer).origin;
      const selfOrigin = window.location?.origin;
      if (
        isValidWebviewParentOrigin(refOrigin) ||
        (selfOrigin && selfOrigin !== "null" && refOrigin === selfOrigin)
      ) {
        fallbackPinnedParentOrigin = refOrigin;
        return fallbackPinnedParentOrigin;
      }
    } catch {
      // Ignore
    }
  }
  return null;
}

function isTrustedParentMessage(event: MessageEvent): boolean {
  if (registeredHostParentBridge) {
    return registeredHostParentBridge.isTrustedHostParentEvent(event);
  }
  if (typeof window === "undefined" || !window.parent || window.parent === window) {
    return false;
  }
  if (event.source !== window.parent) return false;
  const expected = resolveFallbackParentOrigin();
  if (expected) return event.origin === expected;
  if (isValidWebviewParentOrigin(event.origin)) {
    fallbackPinnedParentOrigin = event.origin;
    return true;
  }
  return false;
}

function postMessageToHostParent(message: unknown): boolean {
  if (registeredHostParentBridge) {
    return registeredHostParentBridge.postToHostParent(message);
  }
  if (typeof window === "undefined" || !window.parent || window.parent === window) {
    return false;
  }
  const targetOrigin = resolveFallbackParentOrigin();
  if (!targetOrigin) return false;
  window.parent.postMessage(message, targetOrigin);
  return true;
}

export function getStudioAuthToken(): string | null {
  if (memoryStudioAuthToken) return memoryStudioAuthToken;
  if (typeof window !== "undefined") {
    try {
      const stored = window.sessionStorage?.getItem(STUDIO_AUTH_STORAGE_KEY)?.trim();
      if (stored) {
        memoryStudioAuthToken = stored;
        return stored;
      }
    } catch {
      // Ignore storage access errors in opaque/restricted contexts
    }
  }
  return null;
}

export function setStudioAuthToken(token: string): void {
  const clean = token.trim();
  if (!clean) {
    clearStudioAuthToken();
    return;
  }
  memoryStudioAuthToken = clean;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage?.setItem(STUDIO_AUTH_STORAGE_KEY, clean);
    } catch {
      // Ignore storage access errors
    }
  }
}

export function clearStudioAuthToken(): void {
  memoryStudioAuthToken = null;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage?.removeItem(STUDIO_AUTH_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }
}

export function onStudioAuthRequired(cb: () => void): () => void {
  studioAuthRequiredListeners.add(cb);
  return () => {
    studioAuthRequiredListeners.delete(cb);
  };
}

function notifyStudioAuthRequired(): void {
  for (const cb of studioAuthRequiredListeners) {
    try {
      cb();
    } catch {
      // Isolate listener errors
    }
  }
}

export function bootstrapAuthTokenFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const rawHash = window.location?.hash ?? "";
  if (rawHash.startsWith("#") && rawHash.length > 1) {
    try {
      const params = new URLSearchParams(rawHash.slice(1));
      const hashToken = params.get("token");
      if (hashToken !== null) {
        const clean = hashToken.trim();
        if (clean) {
          setStudioAuthToken(clean);
        }
        params.delete("token");
        const remaining = params.toString();
        const nextUrl = `${window.location.pathname}${window.location.search}${remaining ? `#${remaining}` : ""}`;
        try {
          window.history.replaceState(null, "", nextUrl);
        } catch {
          // Ignore SecurityError in opaque frames
        }
        return clean || null;
      }
    } catch {
      // Ignore malformed hash params
    }
  }
  return getStudioAuthToken();
}

export async function verifyStudioAuthToken(
  token: string
): Promise<{ ok: boolean; error?: string }> {
  const clean = token.trim();
  if (!clean) {
    return { ok: false, error: "Please enter a Studio access token." };
  }
  try {
    const res = await fetch("/api/auth/verify", {
      method: "POST",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${clean}`,
      },
    });
    const text = await res.text().catch(() => "");
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = asRecord(JSON.parse(text));
      } catch {
        parsed = {};
      }
    }
    if (res.ok && parsed.ok !== false) {
      return { ok: true };
    }
    if (res.status === 401) {
      return {
        ok: false,
        error: "Invalid access token. Check the token printed by agent-studio serve.",
      };
    }
    if (res.status === 429) {
      return {
        ok: false,
        error: "Too many failed attempts. Please wait a moment and try again.",
      };
    }
    const errMsg =
      typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : `Verification failed (HTTP ${res.status} ${res.statusText}).`;
    return { ok: false, error: errMsg };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Unable to reach Studio server.",
    };
  }
}

const MUTATING_APP_TOOLS = new Set([
  "app_answer_prompt",
  "app_cancel_prompt",
  "app_invalidate_context_pool",
  "app_send_test_event",
]);

export function getMcpAppToken(): string | undefined {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") {
    return undefined;
  }
  const token = document
    .querySelector('meta[name="as-app-token"]')
    ?.getAttribute("content")
    ?.trim();
  return token || undefined;
}

function attachMcpAppTokenIfNeeded(
  toolName: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (!MUTATING_APP_TOOLS.has(toolName) || args._appToken !== undefined) {
    return args;
  }
  const token = getMcpAppToken();
  return token ? { ...args, _appToken: token } : args;
}

function withStudioAuthHeaders(
  baseHeaders: Record<string, string>,
  extraHeaders?: HeadersInit
): Record<string, string> {
  const merged: Record<string, string> = { ...baseHeaders };
  if (extraHeaders) {
    if (typeof Headers !== "undefined" && extraHeaders instanceof Headers) {
      extraHeaders.forEach((v, k) => {
        merged[k] = v;
      });
    } else if (Array.isArray(extraHeaders)) {
      for (const [k, v] of extraHeaders) {
        merged[k] = v;
      }
    } else {
      Object.assign(merged, extraHeaders);
    }
  }
  const hasAuth = Object.keys(merged).some((k) => k.toLowerCase() === "authorization");
  if (!hasAuth && !mcpTransport) {
    const token = getStudioAuthToken();
    if (token) {
      merged.Authorization = `Bearer ${token}`;
    }
  }
  return merged;
}

export function setMcpAppTransport(client: McpAppClientLike | null): void {
  mcpTransport = client;
}

export function isMcpAppTransportActive(): boolean {
  return mcpTransport !== null;
}

export async function withMcpConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquireMcpSlot();
  try {
    return await fn();
  } finally {
    releaseMcpSlot();
  }
}

function cleanArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v !== undefined && v !== null && v !== "") {
      out[k] = v;
    }
  }
  return out;
}

/**
 * In MCP App calls, an explicit empty string (`""`) means "All Projects" and must be
 * sent as `"*"` rather than stripped by `cleanArgs`, so the server does not fall back
 * to `options.defaultProject`.
 */
function mcpProjectArg(project?: string): string | undefined {
  if (project === "") return "*";
  return project;
}

async function acquireMcpSlot(): Promise<void> {
  if (mcpInFlight < MCP_MAX_CONCURRENT) {
    mcpInFlight += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    mcpWaitQueue.push(() => {
      mcpInFlight += 1;
      resolve();
    });
  });
}

function releaseMcpSlot(): void {
  mcpInFlight = Math.max(0, mcpInFlight - 1);
  const next = mcpWaitQueue.shift();
  if (next) next();
}

function extractMcpPayload<T>(res: McpToolCallResult, toolName: string): T {
  const textBlocks = (res.content ?? [])
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text ?? "");
  const combinedText = textBlocks.join("\n").trim();

  if (res.isError) {
    throw new Error(combinedText || `MCP tool ${toolName} returned an error`);
  }
  if (res.structuredContent !== undefined && res.structuredContent !== null) {
    return res.structuredContent as T;
  }
  if (combinedText) {
    try {
      return JSON.parse(combinedText) as T;
    } catch {
      return { ok: true, message: combinedText } as unknown as T;
    }
  }
  return {} as T;
}

async function callMcpToolJson<T>(
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const client = mcpTransport;
  if (!client) {
    throw new Error(`MCP App transport is not initialized (tool: ${name})`);
  }
  await acquireMcpSlot();
  try {
    const res = await client.callServerTool({
      name,
      arguments: cleanArgs(attachMcpAppTokenIfNeeded(name, args)),
    });
    return extractMcpPayload<T>(res, name);
  } finally {
    releaseMcpSlot();
  }
}

async function callMcpToolAllowStructuredError<T>(
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const client = mcpTransport;
  if (!client) {
    throw new Error(`MCP App transport is not initialized (tool: ${name})`);
  }
  await acquireMcpSlot();
  try {
    const res = await client.callServerTool({
      name,
      arguments: cleanArgs(attachMcpAppTokenIfNeeded(name, args)),
    });
    if (res.isError) {
      if (res.structuredContent !== undefined && res.structuredContent !== null) {
        return res.structuredContent as T;
      }
      const textBlocks = (res.content ?? [])
        .filter((c) => c && c.type === "text" && typeof c.text === "string")
        .map((c) => c.text ?? "");
      const combinedText = textBlocks.join("\n").trim();
      throw new Error(combinedText || `MCP tool ${toolNameOrFallback(name)} returned an error`);
    }
    return extractMcpPayload<T>(res, name);
  } finally {
    releaseMcpSlot();
  }
}

function toolNameOrFallback(name: string): string {
  return name || "tool";
}

function qs(params: Record<string, string | undefined | null | boolean>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    cache: "no-store",
    ...init,
    headers: withStudioAuthHeaders({ Accept: "application/json" }, init?.headers),
  });
  if (res.status === 401) {
    clearStudioAuthToken();
    notifyStudioAuthRequired();
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 160)}` : ""}`);
  }
  return (await res.json()) as T;
}

async function fetchJsonAllowStatuses<T>(
  url: string,
  allowedErrorStatuses: number[],
  init?: RequestInit
): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    cache: "no-store",
    ...init,
    headers: withStudioAuthHeaders({ Accept: "application/json" }, init?.headers),
  });
  if (res.status === 401) {
    clearStudioAuthToken();
    notifyStudioAuthRequired();
  }
  const text = await res.text().catch(() => "");
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!res.ok && !allowedErrorStatuses.includes(res.status)) {
    const rec = asRecord(parsed);
    const msg =
      typeof rec.error === "string" && rec.error.trim()
        ? rec.error.trim()
        : text
          ? text.slice(0, 180)
          : `${res.status} ${res.statusText}`;
    throw new Error(msg);
  }
  if (parsed && typeof parsed === "object") {
    return { status: res.status, data: parsed as T };
  }
  return {
    status: res.status,
    data: { ok: res.ok, error: text || res.statusText } as unknown as T,
  };
}

const VALID_HOST_IDES = new Set<HostIde>(["antigravity", "claude-code", "copilot-vscode"]);

export function normalizeWorkspaceSetupStatus(raw: unknown): WorkspaceSetupStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const state =
    r.state === "configured" ||
    r.state === "board_only" ||
    r.state === "manifest_invalid" ||
    r.state === "unconfigured"
      ? r.state
      : undefined;
  if (!state) return undefined;

  const filterIdes = (arr: unknown): HostIde[] =>
    Array.isArray(arr)
      ? arr.filter((x): x is HostIde => typeof x === "string" && VALID_HOST_IDES.has(x as HostIde))
      : [];

  return {
    state,
    configured: typeof r.configured === "boolean" ? r.configured : state === "configured",
    boardAvailable:
      typeof r.boardAvailable === "boolean"
        ? r.boardAvailable
        : state === "configured" || state === "board_only",
    workspaceRoot: typeof r.workspaceRoot === "string" ? r.workspaceRoot : "",
    matchedRoot: typeof r.matchedRoot === "string" ? r.matchedRoot : null,
    hasAgentTeamDir: Boolean(r.hasAgentTeamDir),
    hasTeamYaml: Boolean(r.hasTeamYaml),
    teamYamlValid: Boolean(r.teamYamlValid),
    teamYamlError: typeof r.teamYamlError === "string" ? r.teamYamlError : undefined,
    hasBoardFile: Boolean(r.hasBoardFile),
    boardPath: typeof r.boardPath === "string" ? r.boardPath : "pipeline/board.json",
    isRegistered: Boolean(r.isRegistered),
    registeredProjectId:
      typeof r.registeredProjectId === "string" ? r.registeredProjectId : undefined,
    projectId: typeof r.projectId === "string" ? r.projectId : null,
    projectTitle: typeof r.projectTitle === "string" ? r.projectTitle : null,
    targets: filterIdes(r.targets),
    recommendedIdes: filterIdes(r.recommendedIdes),
    initCommand:
      typeof r.initCommand === "string" && r.initCommand.trim()
        ? r.initCommand
        : "npx agent-studio init",
    nextSteps: Array.isArray(r.nextSteps)
      ? r.nextSteps.filter((s): s is string => typeof s === "string")
      : [],
    friendlyMessage:
      typeof r.friendlyMessage === "string"
        ? r.friendlyMessage
        : "Workspace is not yet set up for Agent Studio.",
  };
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function normalizeProjectEntry(raw: unknown): RegisteredProject | null {
  const rec = asRecord(raw);
  const id = typeof rec.id === "string" ? rec.id : "";
  if (!id) return null;
  return {
    id,
    title: typeof rec.title === "string" ? rec.title : undefined,
    name: typeof rec.name === "string" ? rec.name : undefined,
    rootPath:
      typeof rec.rootPath === "string"
        ? rec.rootPath
        : typeof rec.root === "string"
          ? rec.root
          : undefined,
    path: typeof rec.path === "string" ? rec.path : undefined,
    boardPath: typeof rec.boardPath === "string" ? rec.boardPath : undefined,
  };
}

export async function fetchSessions(opts: {
  ide?: IdeFilter;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  limit?: number;
}): Promise<SessionsResponse> {
  const data = mcpTransport
    ? await callMcpToolJson<Record<string, unknown>>("app_get_state", {
        ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
        project: mcpProjectArg(opts.project),
        workspace: opts.workspace,
        multiOnly: opts.multiOnly ? true : undefined,
      })
    : await fetchJson<Record<string, unknown>>(
        `/api/sessions${qs({
          ide: opts.ide && opts.ide !== "all" ? opts.ide : "all",
          project: opts.project || undefined,
          workspace: opts.workspace || undefined,
          multiOnly: opts.multiOnly ? "true" : undefined,
          limit: String(opts.limit ?? 100),
        })}`
      );
  const rawSessions = Array.isArray(data.sessions) ? data.sessions : [];
  const sessions = rawSessions.map((s) => {
    const r = asRecord(s);
    return {
      sessionId: typeof r.sessionId === "string" ? r.sessionId : "",
      ide: (typeof r.ide === "string" ? r.ide : "unknown") as IdeSource,
      projectId: typeof r.projectId === "string" ? r.projectId : undefined,
      workspacePath: typeof r.workspacePath === "string" ? r.workspacePath : undefined,
      title: typeof r.title === "string" ? r.title : undefined,
      status: normalizeStatus(typeof r.status === "string" ? r.status : undefined),
      waitingOn: typeof r.waitingOn === "string" ? r.waitingOn : null,
      isWaiting: Boolean(r.isWaiting),
      isCompleted: Boolean(r.isCompleted),
      isMultiAgent: Boolean(r.isMultiAgent),
      agentCount: typeof r.agentCount === "number" ? r.agentCount : undefined,
      updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : undefined,
      mtimeMs: typeof r.mtimeMs === "number" ? r.mtimeMs : undefined,
    };
  });

  const rawProjects = Array.isArray(data.projects)
    ? data.projects
    : Array.isArray(data.board_projects)
      ? data.board_projects
      : Array.isArray(data.boardProjects)
        ? data.boardProjects
        : [];
  const projects = rawProjects
    .map(normalizeProjectEntry)
    .filter((p): p is RegisteredProject => p !== null);

  return { sessions, projects };
}

export async function fetchState(opts: {
  session?: string;
  ide?: IdeFilter;
  project?: string;
  workspace?: string;
}): Promise<SessionSnapshot> {
  const raw = mcpTransport
    ? await callMcpToolJson<unknown>("app_get_state", {
        session: opts.session,
        ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
        project: mcpProjectArg(opts.project),
        workspace: opts.workspace,
      })
    : await fetchJson<unknown>(
        `/api/state${qs({
          session: opts.session || undefined,
          ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
          project: opts.project || undefined,
          workspace: opts.workspace || undefined,
        })}`
      );
  return normalizeServerSnapshot(raw);
}

function emptyBreakdownResponse(
  opts: {
    window: UsageBreakdownWindow;
    ide?: string;
    project?: string;
    workspace?: string;
    session?: string;
    agent?: string;
    multiOnly?: boolean;
  },
  error: string,
  unavailable = false
): UsageBreakdownResponse {
  return {
    ok: false,
    unavailable,
    error,
    scope: {
      window: opts.window,
      ...(opts.ide && opts.ide !== "all" ? { ide: opts.ide } : {}),
      ...(opts.project ? { project: opts.project } : {}),
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      ...(opts.session ? { sessionId: opts.session } : {}),
      ...(opts.agent ? { agentId: opts.agent } : {}),
      ...(opts.multiOnly ? { multiOnly: true } : {}),
      sessionCount: 0,
      sessionIds: [],
    },
    summary: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      peakContextPercent: 0,
      peakContextAgentId: null,
      usageSource: "estimated",
      models: [],
    },
    breakdown: {
      composition: {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        nonReasoningOutputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        freshTokens: 0,
        cacheSplitKnown: false,
        cacheHitRate: 0,
        effectiveMultiplier: 1,
        reasoningSource: "none",
      },
      byCategory: [],
      byAgent: [],
      byModel: [],
      byTier: [],
      insights: [],
      totals: {
        costUsd: 0,
        costSource: "estimated",
        credits: 0,
        creditUnit: "compute_credits",
        creditSource: "estimated",
        turns: 0,
      },
    },
  };
}

export async function fetchUsageBreakdown(opts: {
  window: UsageBreakdownWindow;
  ide?: IdeFilter | string;
  project?: string;
  workspace?: string;
  session?: string;
  agent?: string;
  multiOnly?: boolean;
}): Promise<UsageBreakdownResponse> {
  if (mcpTransport) {
    return emptyBreakdownResponse(
      opts,
      "Cross-session window aggregation (24h / 7d / All) requires the Agent Studio HTTP server; Session view uses live MCP telemetry.",
      true
    );
  }
  try {
    const raw = await fetchJson<UsageBreakdownResponse>(
      `/api/telemetry/breakdown${qs({
        window: opts.window,
        ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
        project: opts.project || undefined,
        workspace: opts.workspace || undefined,
        session: opts.session || undefined,
        agent: opts.agent || undefined,
        multiOnly: opts.multiOnly ? "true" : undefined,
      })}`
    );
    return raw;
  } catch (err) {
    return emptyBreakdownResponse(
      opts,
      err instanceof Error ? err.message : "Failed to load telemetry breakdown"
    );
  }
}

function emptyUsageInsightsResponse(
  opts: {
    window?: UsageInsightsWindow;
    ide?: string;
    project?: string;
    workspace?: string;
    multiOnly?: boolean;
  },
  error: string,
  unavailable = false
): UsageInsightsResponse {
  return {
    ok: false,
    unavailable,
    error,
    scope: {
      window: opts.window ?? "7d",
      ...(opts.ide && opts.ide !== "all" ? { ide: opts.ide } : {}),
      ...(opts.project ? { project: opts.project } : {}),
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      ...(opts.multiOnly ? { multiOnly: true } : {}),
      sessionCount: 0,
      totalMatchingSessions: 0,
      truncated: false,
      sessionIds: [],
      generatedAt: new Date().toISOString(),
    },
    summary: {
      sessionCount: 0,
      completedSessions: 0,
      multiAgentSessions: 0,
      totalTokens: 0,
      freshTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheHitRate: 0,
      effectiveMultiplier: 1,
      totalCostUsd: 0,
      totalCredits: 0,
      costSource: "estimated",
      estimatedCacheSavingsUsd: 0,
      estimatedCacheSavingsCredits: 0,
      estimatedPotentialSavingsUsd: 0,
      estimatedPotentialSavingsCredits: 0,
      totalTurns: 0,
      totalToolCalls: 0,
      totalToolErrors: 0,
      toolErrorRate: 0,
      avgTokensPerTurn: 0,
      avgCostUsdPerSession: 0,
      avgCreditsPerSession: 0,
      avgDurationSeconds: 0,
    },
    trends: [],
    insights: [],
    composition: {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      nonReasoningOutputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      freshTokens: 0,
      cacheSplitKnown: false,
      cacheHitRate: 0,
      effectiveMultiplier: 1,
      reasoningSource: "none",
    },
    byCategory: [],
    byRole: [],
    byModel: [],
    byTier: [],
    byIde: [],
    toolChurn: [],
    contextHealth: {
      evaluatedAgentRuns: 0,
      smartZoneCount: 0,
      driftZoneCount: 0,
      compactZoneCount: 0,
      smartZoneAdherencePercent: 0,
      handoffThresholdCrossings: 0,
      handoffsRecorded: 0,
      unhandledDriftSessions: 0,
      avgPeakContextPercent: 0,
    },
    delegation: {
      multiAgentSessionCount: 0,
      avgSubagentsPerMultiSession: 0,
      orchestrationSharePercent: 0,
      rootSharePercent: 0,
      trivialSubagentSpawns: 0,
      totalSubagentSpawns: 0,
    },
    recentSessions: [],
  };
}

export async function fetchUsageInsights(opts: {
  window?: UsageInsightsWindow;
  ide?: IdeFilter | string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  limit?: number;
}): Promise<UsageInsightsResponse> {
  const windowVal = opts.window ?? "7d";
  try {
    const raw = mcpTransport
      ? await callMcpToolJson<UsageInsightsResponse>("app_get_usage_insights", {
          window: windowVal,
          ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
          project: mcpProjectArg(opts.project),
          workspace: opts.workspace,
          multiOnly: opts.multiOnly ? true : undefined,
          limit: typeof opts.limit === "number" ? opts.limit : undefined,
        })
      : await fetchJson<UsageInsightsResponse>(
          `/api/usage/insights${qs({
            window: windowVal,
            ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
            project: opts.project || undefined,
            workspace: opts.workspace || undefined,
            multiOnly: opts.multiOnly ? "true" : undefined,
            limit:
              typeof opts.limit === "number" && Number.isFinite(opts.limit)
                ? String(opts.limit)
                : undefined,
          })}`
        );
    if (!raw || typeof raw !== "object" || raw.ok === false) {
      return emptyUsageInsightsResponse(
        opts,
        (raw && typeof raw.error === "string" && raw.error) ||
          "Usage insights endpoint returned an error.",
        Boolean(raw?.unavailable)
      );
    }
    return raw;
  } catch (err) {
    return emptyUsageInsightsResponse(
      opts,
      err instanceof Error ? err.message : "Failed to load usage insights"
    );
  }
}

export async function fetchSessionRetrospective(opts: {
  sessionId?: string;
  baselineWindow?: UsageInsightsWindow;
  ide?: IdeFilter | string;
  project?: string;
  workspace?: string;
}): Promise<SessionRetrospectivePacket> {
  const fallbackSessionId = opts.sessionId || "latest";
  const makeError = (error: string, unavailable = false): SessionRetrospectivePacket => ({
    ok: false,
    unavailable,
    error,
    session: {
      sessionId: fallbackSessionId,
      ide: (opts.ide && opts.ide !== "all" ? opts.ide : "unknown") as IdeSource,
      updatedAt: new Date().toISOString(),
      durationSeconds: 0,
      status: "DONE",
      isMultiAgent: false,
      agentCount: 0,
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      totalTokens: 0,
      freshTokens: 0,
      cacheHitRate: 0,
      costUsd: 0,
      credits: 0,
      peakContextPercent: 0,
      insightCount: 0,
    },
    baseline: {
      window: opts.baselineWindow ?? "7d",
      sessionCount: 0,
      avgTotalTokens: 0,
      avgFreshTokens: 0,
      avgCredits: 0,
      avgCostUsd: 0,
      avgCacheHitRate: 0,
      avgTokensPerTurn: 0,
      avgToolErrorRate: 0,
      smartZoneAdherencePercent: 0,
    },
    deltas: {
      creditsDeltaPercent: null,
      cacheHitDeltaPoints: 0,
      tokensPerTurnDeltaPercent: null,
      toolErrorDeltaPoints: 0,
    },
    sessionInsights: [],
    roleComparison: [],
    topToolChurn: [],
    priorRetrospectives: [],
  });

  if (mcpTransport) {
    return makeError(
      "Detailed retrospective packet requires the Agent Studio HTTP server; showing MCP App baseline preview.",
      true
    );
  }

  try {
    const raw = await fetchJson<SessionRetrospectivePacket>(
      `/api/usage/retrospective${qs({
        session: opts.sessionId || undefined,
        baselineWindow: opts.baselineWindow ?? "7d",
        ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
        project: opts.project || undefined,
        workspace: opts.workspace || undefined,
      })}`
    );
    if (!raw || typeof raw !== "object" || raw.ok === false) {
      return makeError(
        (raw && typeof raw.error === "string" && raw.error) ||
          "Unable to load session retrospective packet."
      );
    }
    return raw;
  } catch (err) {
    return makeError(
      err instanceof Error ? err.message : "Failed to load session retrospective"
    );
  }
}

export async function fetchRetrospectives(opts: {
  project?: string;
  workspace?: string;
  limit?: number;
}): Promise<RetrospectiveHistoryResponse> {
  if (mcpTransport) {
    return { ok: true, retrospectives: [], files: [] };
  }
  try {
    const raw = await fetchJson<RetrospectiveHistoryResponse>(
      `/api/retrospectives${qs({
        project: opts.project || undefined,
        workspace: opts.workspace || undefined,
        limit:
          typeof opts.limit === "number" && Number.isFinite(opts.limit)
            ? String(opts.limit)
            : undefined,
      })}`
    );
    const list = Array.isArray(raw?.retrospectives)
      ? raw.retrospectives
      : Array.isArray(raw?.files)
        ? raw.files
        : [];
    return {
      ok: raw?.ok !== false,
      ...(raw?.projectId !== undefined ? { projectId: raw.projectId } : {}),
      ...(typeof raw?.projectRoot === "string" ? { projectRoot: raw.projectRoot } : {}),
      retrospectives: list,
      files: list,
      ...(typeof raw?.error === "string" ? { error: raw.error } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      retrospectives: [],
      files: [],
      error: err instanceof Error ? err.message : "Failed to load retrospective history",
    };
  }
}

/* ---------- Shared Worker Context Pool API (S1-106 / S1-109) ---------- */

function emptyContextPoolResponse(
  opts: { project?: string; workspace?: string },
  error: string,
  unavailable = false
): ContextPoolResponse {
  return {
    ok: false,
    unavailable,
    error,
    projectId: opts.project || "",
    workspaceRoot: opts.workspace || "",
    poolPath: "pipeline/context-pool.json",
    stats: {
      puts: 0,
      hits: 0,
      misses: 0,
      staleInvalidations: 0,
      packBuilds: 0,
      estimatedTokensSaved: 0,
      lastUpdatedAt: "",
    },
    hitRate: 0,
    counts: { total: 0, fresh: 0, stale: 0, expired: 0 },
    entries: [],
  };
}

export async function fetchContextPool(opts: {
  project?: string;
  workspace?: string;
  includeStale?: boolean;
  kind?: string;
  sprint?: string;
  itemId?: string;
  q?: string;
}): Promise<ContextPoolResponse> {
  const includeStale = opts.includeStale !== false;
  try {
    const raw = mcpTransport
      ? await callMcpToolJson<ContextPoolResponse>("app_get_context_pool", {
          project: mcpProjectArg(opts.project),
          workspace: opts.workspace,
          includeStale,
          kind: opts.kind && opts.kind !== "all" ? opts.kind : undefined,
          sprint: opts.sprint,
          itemId: opts.itemId,
          q: opts.q,
        })
      : await fetchJson<ContextPoolResponse>(
          `/api/context-pool${qs({
            project: opts.project || undefined,
            workspace: opts.workspace || undefined,
            includeStale: includeStale ? "1" : "0",
            kind: opts.kind && opts.kind !== "all" ? opts.kind : undefined,
            sprint: opts.sprint || undefined,
            itemId: opts.itemId || undefined,
            q: opts.q || undefined,
          })}`
        );

    if (!raw || typeof raw !== "object" || raw.ok === false) {
      return emptyContextPoolResponse(
        opts,
        (raw && typeof raw.error === "string" && raw.error) ||
          "Shared context pool endpoint returned an error.",
        Boolean(raw?.unavailable)
      );
    }

    const entries = Array.isArray(raw.entries) ? raw.entries : [];
    const counts = raw.counts ?? {
      total: entries.length,
      fresh: entries.filter((e) => e.freshness === "fresh").length,
      stale: entries.filter((e) => e.freshness === "stale").length,
      expired: entries.filter((e) => e.freshness === "expired").length,
    };
    const stats = raw.stats ?? {
      puts: 0,
      hits: 0,
      misses: 0,
      staleInvalidations: 0,
      packBuilds: 0,
      estimatedTokensSaved: 0,
      lastUpdatedAt: "",
    };
    return {
      ...raw,
      ok: true,
      projectId: typeof raw.projectId === "string" ? raw.projectId : opts.project || "",
      workspaceRoot:
        typeof raw.workspaceRoot === "string" ? raw.workspaceRoot : opts.workspace || "",
      poolPath: typeof raw.poolPath === "string" ? raw.poolPath : "pipeline/context-pool.json",
      stats,
      hitRate: typeof raw.hitRate === "number" && Number.isFinite(raw.hitRate) ? raw.hitRate : 0,
      counts,
      entries,
    };
  } catch (err) {
    return emptyContextPoolResponse(
      opts,
      err instanceof Error ? err.message : "Failed to load shared context pool"
    );
  }
}

export async function buildContextPoolPack(
  payload: ContextPackRequest
): Promise<ContextPackResult> {
  const trackHit = payload.trackHit ?? false;
  if (mcpTransport) {
    const raw = await callMcpToolAllowStructuredError<ContextPackResult>(
      "app_pack_context_pool",
      {
        project: mcpProjectArg(payload.project),
        workspace: payload.workspace,
        keys: payload.keys,
        kinds: payload.kinds,
        tags: payload.tags,
        tagMatch: payload.tagMatch,
        sprint: payload.sprint,
        itemId: payload.itemId,
        pathPrefix: payload.pathPrefix,
        maxTokens: payload.maxTokens,
        trackHit,
      }
    );
    if (!raw || raw.ok === false) {
      throw new Error(raw?.error || "Failed to build context pack.");
    }
    return raw;
  }

  const { status, data } = await fetchJsonAllowStatuses<ContextPackResult>(
    "/api/context-pool/pack",
    [400, 403, 404],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...payload,
        project: payload.project || undefined,
        workspace: payload.workspace || undefined,
        trackHit,
      }),
    }
  );
  if (status >= 400 || data.ok === false) {
    throw new Error(data.error || `Failed to build context pack (HTTP ${status}).`);
  }
  return data;
}

export async function invalidateContextPool(
  payload: ContextPoolInvalidateRequest
): Promise<ContextPoolInvalidateResult> {
  if (mcpTransport) {
    const raw = await callMcpToolAllowStructuredError<ContextPoolInvalidateResult>(
      "app_invalidate_context_pool",
      {
        mode: payload.mode,
        key: payload.key,
        project: mcpProjectArg(payload.project),
        workspace: payload.workspace,
      }
    );
    if (!raw || raw.ok === false) {
      throw new Error(raw?.error || "Failed to update shared context pool.");
    }
    return raw;
  }

  const { status, data } = await fetchJsonAllowStatuses<ContextPoolInvalidateResult>(
    "/api/context-pool/invalidate",
    [400, 403, 404],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: payload.mode,
        ...(payload.key ? { key: payload.key } : {}),
        ...(payload.project ? { project: payload.project } : {}),
        ...(payload.workspace ? { workspace: payload.workspace } : {}),
      }),
    }
  );
  if (status >= 400 || data.ok === false) {
    throw new Error(data.error || `Failed to update shared context pool (HTTP ${status}).`);
  }
  return data;
}

export function extractMcpResultPayload<T>(
  res: McpToolCallResult,
  toolName: string
): T {
  return extractMcpPayload<T>(res, toolName);
}

export function cleanMcpArgs(
  args: Record<string, unknown>
): Record<string, unknown> {
  return cleanArgs(args);
}

export interface AnswerPendingPromptPayload {
  answerText: string;
  answers?: Record<string, string | string[]>;
  responder?: string;
}

export interface PromptResolutionResult {
  ok: boolean;
  conflict?: boolean;
  notFound?: boolean;
  status?: PromptStatus;
  prompt?: PendingHumanPrompt | null;
  error?: string;
}

function normalizePromptStatusValue(raw: unknown): PromptStatus | undefined {
  if (
    raw === "pending" ||
    raw === "answered" ||
    raw === "canceled" ||
    raw === "expired"
  ) {
    return raw;
  }
  return undefined;
}

function parseMcpResolutionResult(
  res: McpToolCallResult,
  defaultStatus: PromptStatus
): PromptResolutionResult {
  const textBlocks = (res.content ?? [])
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text ?? "");
  const combinedText = textBlocks.join("\n").trim();

  let rec = asRecord(res.structuredContent);
  if (Object.keys(rec).length === 0 && combinedText) {
    try {
      rec = asRecord(JSON.parse(combinedText));
    } catch {
      // Non-JSON text
    }
  }

  const errText =
    typeof rec.error === "string" && rec.error
      ? rec.error
      : combinedText || undefined;
  const status = normalizePromptStatusValue(rec.status);
  const conflict =
    rec.conflict === true ||
    /already\s+resolved|conflict|\b409\b/i.test(errText ?? "");
  const notFound =
    rec.notFound === true || /\b404\b|not\s+found/i.test(errText ?? "");

  if (res.isError || rec.ok === false || conflict) {
    return {
      ok: false,
      ...(conflict ? { conflict: true } : {}),
      ...(notFound ? { notFound: true } : {}),
      ...(status ? { status } : {}),
      ...(rec.prompt !== undefined
        ? { prompt: normalizePendingHumanPrompt(rec.prompt) }
        : {}),
      error: conflict
        ? errText || "Already resolved"
        : errText || "Prompt resolution failed",
    };
  }

  return {
    ok: true,
    status: status ?? defaultStatus,
    ...(rec.prompt !== undefined
      ? { prompt: normalizePendingHumanPrompt(rec.prompt) }
      : {}),
  };
}

async function resolvePromptViaTransport(
  toolName: "app_answer_prompt" | "app_cancel_prompt",
  httpPath: string,
  args: Record<string, unknown>,
  defaultStatus: PromptStatus
): Promise<PromptResolutionResult> {
  if (mcpTransport) {
    const client = mcpTransport;
    try {
      const res = await withMcpConcurrencySlot(() =>
        client.callServerTool({
          name: toolName,
          arguments: cleanArgs(attachMcpAppTokenIfNeeded(toolName, args)),
        })
      );
      return parseMcpResolutionResult(res, defaultStatus);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const conflict = /already\s+resolved|conflict|\b409\b/i.test(msg);
      return {
        ok: false,
        ...(conflict ? { conflict: true } : {}),
        error: conflict ? "Already resolved" : msg,
      };
    }
  }

  try {
    const res = await fetch(httpPath, {
      method: "POST",
      cache: "no-store",
      headers: withStudioAuthHeaders({
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(cleanArgs(args)),
    });
    if (res.status === 401) {
      clearStudioAuthToken();
      notifyStudioAuthRequired();
    }
    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const status = normalizePromptStatusValue(raw.status);
    const prompt =
      raw.prompt !== undefined ? normalizePendingHumanPrompt(raw.prompt) : undefined;
    const rawError = typeof raw.error === "string" && raw.error ? raw.error : undefined;

    if (res.status === 409) {
      return {
        ok: false,
        conflict: true,
        ...(status ? { status } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        error: rawError || "Already resolved",
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        notFound: true,
        ...(status ? { status } : {}),
        error: rawError || "Prompt not found or already resolved",
      };
    }
    if (!res.ok || raw.ok === false) {
      return {
        ok: false,
        ...(status ? { status } : {}),
        error: rawError || `HTTP ${res.status} ${res.statusText}`.trim(),
      };
    }

    return {
      ok: true,
      status: status ?? defaultStatus,
      ...(prompt !== undefined ? { prompt } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function answerPendingPrompt(
  promptId: string,
  payload: AnswerPendingPromptPayload
): Promise<PromptResolutionResult> {
  const cleanId = promptId.trim();
  if (!cleanId) {
    return { ok: false, error: "Missing prompt ID" };
  }
  const cleanAnswer = payload.answerText.trim();
  if (!cleanAnswer) {
    return { ok: false, error: "Answer text cannot be empty" };
  }
  return resolvePromptViaTransport(
    "app_answer_prompt",
    `/api/prompts/${encodeURIComponent(cleanId)}/answer`,
    {
      promptId: cleanId,
      answerText: cleanAnswer,
      ...(payload.answers && Object.keys(payload.answers).length > 0
        ? { answers: payload.answers }
        : {}),
      ...(payload.responder ? { responder: payload.responder } : {}),
    },
    "answered"
  );
}

export async function cancelPendingPrompt(
  promptId: string,
  reason?: string
): Promise<PromptResolutionResult> {
  const cleanId = promptId.trim();
  if (!cleanId) {
    return { ok: false, error: "Missing prompt ID" };
  }
  return resolvePromptViaTransport(
    "app_cancel_prompt",
    `/api/prompts/${encodeURIComponent(cleanId)}/cancel`,
    {
      promptId: cleanId,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
    },
    "canceled"
  );
}

export interface EventBodyResult {
  ok: boolean;
  sessionId?: string;
  eventId?: string;
  body?: string;
  truncated?: boolean;
  byteLength?: number;
  error?: string;
}

export async function fetchEventBody(params: {
  sessionId: string;
  eventId: string;
  ide?: string;
  project?: string;
  workspace?: string;
}): Promise<EventBodyResult> {
  try {
    const raw = isMcpAppTransportActive()
      ? await callMcpToolJson<Record<string, unknown>>("app_get_event_body", {
          session: params.sessionId,
          event: params.eventId,
          ide: params.ide && params.ide !== "all" ? params.ide : undefined,
          project: mcpProjectArg(params.project),
          workspace: params.workspace,
        })
      : await fetchJson<Record<string, unknown>>(
          `/api/event-body${qs({
            session: params.sessionId,
            event: params.eventId,
            ide: params.ide && params.ide !== "all" ? params.ide : undefined,
            project: params.project || undefined,
            workspace: params.workspace || undefined,
          })}`
        );

    const ok = raw.ok !== false;
    if (!ok) {
      return {
        ok: false,
        sessionId: typeof raw.sessionId === "string" ? raw.sessionId : params.sessionId,
        eventId: typeof raw.eventId === "string" ? raw.eventId : params.eventId,
        error: typeof raw.error === "string" && raw.error ? raw.error : "Unable to load full message body",
      };
    }

    return {
      ok: true,
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : params.sessionId,
      eventId: typeof raw.eventId === "string" ? raw.eventId : params.eventId,
      body: typeof raw.body === "string" ? raw.body : undefined,
      truncated: typeof raw.truncated === "boolean" ? raw.truncated : undefined,
      byteLength: typeof raw.byteLength === "number" ? raw.byteLength : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      sessionId: params.sessionId,
      eventId: params.eventId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/* ---------- Session Media LRU Cache & Serving Client ---------- */

export type SessionMediaErrorCode =
  | "MEDIA_BAD_REQUEST"
  | "MEDIA_UNAUTHORIZED"
  | "MEDIA_FORBIDDEN"
  | "MEDIA_MISSING"
  | "MEDIA_TOO_LARGE"
  | "MEDIA_TOO_LARGE_FOR_MCP_APP"
  | "MEDIA_INVALID_TYPE"
  | "MEDIA_FETCH_ERROR"
  | "NOT_FOUND";

export interface SessionMediaFetchOptions {
  sessionId: string;
  mediaId: string;
  versionTag?: string;
  ide?: string;
  project?: string;
  workspace?: string;
}

export interface SessionMediaResult {
  ok: boolean;
  url?: string;
  mimeType?: string;
  byteLength?: number;
  code?: SessionMediaErrorCode | string;
  error?: string;
  cached?: boolean;
}

interface SessionMediaCacheEntry {
  key: string;
  sessionId: string;
  mediaId: string;
  versionTag: string;
  url: string;
  isObjectUrl: boolean;
  mimeType?: string;
  byteLength: number;
}

interface SessionMediaNegativeEntry {
  sessionId: string;
  code: string;
  error: string;
  expiresAt: number;
}

export const SESSION_MEDIA_CACHE_MAX_ENTRIES = 64;
export const SESSION_MEDIA_CACHE_MAX_BYTES = 48 * 1024 * 1024;
export const SESSION_MEDIA_NEGATIVE_TTL_MS = 20_000;
const SESSION_MEDIA_NEGATIVE_MAX_ENTRIES = 256;
const SAFE_DATA_IMAGE_URI_RE = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i;

const sessionMediaCache = new Map<string, SessionMediaCacheEntry>();
const sessionMediaNegativeCache = new Map<string, SessionMediaNegativeEntry>();
const sessionMediaInFlight = new Map<string, Promise<SessionMediaResult>>();
const sessionMediaEpochBySession = new Map<string, number>();
let sessionMediaRevokeEpoch = 0;
let sessionMediaGlobalEpoch = 0;
let sessionMediaTotalBytes = 0;

function makeSessionMediaCacheKey(
  sessionId: string,
  mediaId: string,
  versionTag?: string
): string {
  return `${sessionId}\x1f${mediaId}\x1f${versionTag ?? ""}`;
}

function getSessionMediaEpoch(sessionId: string): number {
  return Math.max(
    sessionMediaGlobalEpoch,
    sessionMediaEpochBySession.get(sessionId) ?? 0
  );
}

function revokeEntryObjectUrl(entry: SessionMediaCacheEntry): void {
  if (entry.isObjectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // Ignore revoke errors on invalid/non-browser URLs
    }
  }
}

function evictSessionMediaEntry(key: string, entry: SessionMediaCacheEntry): void {
  sessionMediaCache.delete(key);
  sessionMediaTotalBytes = Math.max(0, sessionMediaTotalBytes - entry.byteLength);
  revokeEntryObjectUrl(entry);
}

function storeSessionMediaEntry(entry: SessionMediaCacheEntry): void {
  // Replace any prior versionTag entries for the same (sessionId, mediaId)
  for (const [k, existing] of sessionMediaCache.entries()) {
    if (existing.sessionId === entry.sessionId && existing.mediaId === entry.mediaId) {
      evictSessionMediaEntry(k, existing);
    }
  }
  sessionMediaNegativeCache.delete(entry.key);

  if (entry.byteLength <= SESSION_MEDIA_CACHE_MAX_BYTES) {
    while (
      sessionMediaCache.size >= SESSION_MEDIA_CACHE_MAX_ENTRIES ||
      sessionMediaTotalBytes + entry.byteLength > SESSION_MEDIA_CACHE_MAX_BYTES
    ) {
      const oldestKey = sessionMediaCache.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const oldest = sessionMediaCache.get(oldestKey);
      if (!oldest) {
        sessionMediaCache.delete(oldestKey);
        continue;
      }
      evictSessionMediaEntry(oldestKey, oldest);
    }
    sessionMediaCache.set(entry.key, entry);
    sessionMediaTotalBytes += entry.byteLength;
  } else {
    revokeEntryObjectUrl(entry);
  }
}

function storeSessionMediaNegative(
  key: string,
  sessionId: string,
  code: string,
  error: string
): void {
  if (sessionMediaNegativeCache.size >= SESSION_MEDIA_NEGATIVE_MAX_ENTRIES) {
    const oldestKey = sessionMediaNegativeCache.keys().next().value as string | undefined;
    if (oldestKey) sessionMediaNegativeCache.delete(oldestKey);
  }
  sessionMediaNegativeCache.set(key, {
    sessionId,
    code,
    error,
    expiresAt: Date.now() + SESSION_MEDIA_NEGATIVE_TTL_MS,
  });
}

export function describeSessionMediaError(code?: string, fallback?: string): string {
  switch (code) {
    case "MEDIA_MISSING":
    case "NOT_FOUND":
      return "File moved or removed from workspace";
    case "MEDIA_FORBIDDEN":
      return "Outside allowed workspace root";
    case "MEDIA_TOO_LARGE":
      return "Exceeds 10 MiB preview limit";
    case "MEDIA_TOO_LARGE_FOR_MCP_APP":
      return "Exceeds 2 MiB MCP App inline limit";
    case "MEDIA_INVALID_TYPE":
      return "Unsupported or invalid image";
    case "MEDIA_UNAUTHORIZED":
      return "Authentication required";
    default:
      return fallback?.trim() || "Preview unavailable";
  }
}

export function getCachedSessionMediaResult(opts: {
  sessionId: string;
  mediaId: string;
  versionTag?: string;
}): SessionMediaResult | null {
  if (!opts.sessionId || !opts.mediaId) return null;
  const key = makeSessionMediaCacheKey(opts.sessionId, opts.mediaId, opts.versionTag);
  const hit = sessionMediaCache.get(key);
  if (hit) {
    // Refresh LRU order
    sessionMediaCache.delete(key);
    sessionMediaCache.set(key, hit);
    return {
      ok: true,
      url: hit.url,
      mimeType: hit.mimeType,
      byteLength: hit.byteLength,
      cached: true,
    };
  }
  const neg = sessionMediaNegativeCache.get(key);
  if (neg) {
    if (neg.expiresAt > Date.now()) {
      return {
        ok: false,
        code: neg.code,
        error: neg.error,
        cached: true,
      };
    }
    sessionMediaNegativeCache.delete(key);
  }
  return null;
}

export function getCachedSessionMediaUrl(opts: {
  sessionId: string;
  mediaId: string;
  versionTag?: string;
}): string | null {
  const res = getCachedSessionMediaResult(opts);
  return res?.ok && res.url ? res.url : null;
}

export function invalidateSessionMediaEntry(opts: {
  sessionId: string;
  mediaId: string;
  versionTag?: string;
  code?: string;
  error?: string;
}): void {
  const sessionId = opts.sessionId.trim();
  const mediaId = opts.mediaId.trim();
  if (!sessionId || !mediaId) return;
  const versionTag = opts.versionTag?.trim() ?? "";
  const key = makeSessionMediaCacheKey(sessionId, mediaId, versionTag);
  const existing = sessionMediaCache.get(key);
  if (existing) {
    evictSessionMediaEntry(key, existing);
  }
  const code = opts.code?.trim() || "MEDIA_INVALID_TYPE";
  const error = describeSessionMediaError(code, opts.error);
  storeSessionMediaNegative(key, sessionId, code, error);
}

export function revokeSessionMediaCache(sessionId?: string): void {
  if (!sessionId) {
    sessionMediaRevokeEpoch += 1;
    sessionMediaGlobalEpoch = sessionMediaRevokeEpoch;
    sessionMediaEpochBySession.clear();
    for (const entry of sessionMediaCache.values()) {
      revokeEntryObjectUrl(entry);
    }
    sessionMediaCache.clear();
    sessionMediaNegativeCache.clear();
    sessionMediaInFlight.clear();
    sessionMediaTotalBytes = 0;
    return;
  }

  sessionMediaRevokeEpoch += 1;
  sessionMediaEpochBySession.set(sessionId, sessionMediaRevokeEpoch);
  for (const [k, entry] of Array.from(sessionMediaCache.entries())) {
    if (entry.sessionId === sessionId) {
      evictSessionMediaEntry(k, entry);
    }
  }
  for (const [k, neg] of Array.from(sessionMediaNegativeCache.entries())) {
    if (neg.sessionId === sessionId) {
      sessionMediaNegativeCache.delete(k);
    }
  }
  const prefix = `${sessionId}\x1f`;
  for (const k of Array.from(sessionMediaInFlight.keys())) {
    if (k.startsWith(prefix)) {
      sessionMediaInFlight.delete(k);
    }
  }
}

function mapHttpStatusToMediaCode(status: number): SessionMediaErrorCode {
  switch (status) {
    case 400:
      return "MEDIA_BAD_REQUEST";
    case 401:
      return "MEDIA_UNAUTHORIZED";
    case 403:
      return "MEDIA_FORBIDDEN";
    case 404:
      return "MEDIA_MISSING";
    case 413:
      return "MEDIA_TOO_LARGE";
    case 415:
      return "MEDIA_INVALID_TYPE";
    default:
      return "MEDIA_FETCH_ERROR";
  }
}

function isTerminalNegativeMediaCode(code: string): boolean {
  return (
    code === "MEDIA_BAD_REQUEST" ||
    code === "MEDIA_FORBIDDEN" ||
    code === "MEDIA_MISSING" ||
    code === "MEDIA_TOO_LARGE" ||
    code === "MEDIA_TOO_LARGE_FOR_MCP_APP" ||
    code === "MEDIA_INVALID_TYPE" ||
    code === "NOT_FOUND"
  );
}

export async function fetchSessionMediaBlobUrl(
  opts: SessionMediaFetchOptions
): Promise<SessionMediaResult> {
  const sessionId = opts.sessionId.trim();
  const mediaId = opts.mediaId.trim();
  const versionTag = opts.versionTag?.trim() ?? "";

  if (!sessionId || !mediaId) {
    return {
      ok: false,
      code: "MEDIA_BAD_REQUEST",
      error: "Missing sessionId or mediaId",
    };
  }

  const cached = getCachedSessionMediaResult({ sessionId, mediaId, versionTag });
  if (cached) return cached;

  const key = makeSessionMediaCacheKey(sessionId, mediaId, versionTag);
  const existingPromise = sessionMediaInFlight.get(key);
  if (existingPromise) {
    return existingPromise;
  }

  const epochAtStart = getSessionMediaEpoch(sessionId);

  let task: Promise<SessionMediaResult> | null = null;
  task = (async (): Promise<SessionMediaResult> => {
    try {
      if (isMcpAppTransportActive()) {
        const raw = await callMcpToolAllowStructuredError<Record<string, unknown>>(
          "app_get_session_media",
          {
            sessionId,
            session: sessionId,
            mediaId,
            ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
            project: mcpProjectArg(opts.project),
            workspace: opts.workspace,
          }
        );

        if (raw.ok === false) {
          const code =
            typeof raw.code === "string" && raw.code.trim()
              ? raw.code.trim()
              : "MEDIA_MISSING";
          const error = describeSessionMediaError(
            code,
            typeof raw.error === "string" ? raw.error : undefined
          );
          if (epochAtStart === getSessionMediaEpoch(sessionId) && isTerminalNegativeMediaCode(code)) {
            storeSessionMediaNegative(key, sessionId, code, error);
          }
          return {
            ok: false,
            code,
            error,
            ...(typeof raw.byteLength === "number" ? { byteLength: raw.byteLength } : {}),
            ...(typeof raw.bytes === "number" ? { byteLength: raw.bytes } : {}),
          };
        }

        const rawUri =
          typeof raw.dataUrl === "string"
            ? raw.dataUrl
            : typeof raw.dataUri === "string"
              ? raw.dataUri
              : "";
        if (!rawUri || !SAFE_DATA_IMAGE_URI_RE.test(rawUri)) {
          const code = "MEDIA_INVALID_TYPE";
          const error = describeSessionMediaError(code);
          if (epochAtStart === getSessionMediaEpoch(sessionId)) {
            storeSessionMediaNegative(key, sessionId, code, error);
          }
          return { ok: false, code, error };
        }

        const byteLength =
          typeof raw.byteLength === "number" && Number.isFinite(raw.byteLength)
            ? raw.byteLength
            : typeof raw.bytes === "number" && Number.isFinite(raw.bytes)
              ? raw.bytes
              : rawUri.length;
        const mimeType = typeof raw.mimeType === "string" ? raw.mimeType : undefined;

        if (epochAtStart === getSessionMediaEpoch(sessionId)) {
          storeSessionMediaEntry({
            key,
            sessionId,
            mediaId,
            versionTag,
            url: rawUri,
            isObjectUrl: false,
            mimeType,
            byteLength,
          });
        }
        return {
          ok: true,
          url: rawUri,
          mimeType,
          byteLength,
          cached: false,
        };
      }

      const url = `/api/session-media${qs({
        session: sessionId,
        mediaId,
        ide: opts.ide && opts.ide !== "all" ? opts.ide : undefined,
        project: opts.project || undefined,
        workspace: opts.workspace || undefined,
        v: versionTag || undefined,
      })}`;

      const res = await fetch(url, {
        method: "GET",
        cache: "no-cache",
        headers: withStudioAuthHeaders({ Accept: "image/*, application/json" }),
      });

      if (res.status === 401) {
        clearStudioAuthToken();
        notifyStudioAuthRequired();
        return {
          ok: false,
          code: "MEDIA_UNAUTHORIZED",
          error: describeSessionMediaError("MEDIA_UNAUTHORIZED"),
        };
      }

      if (!res.ok) {
        let code: string = mapHttpStatusToMediaCode(res.status);
        let serverMsg: string | undefined;
        const ct = (res.headers.get("Content-Type") ?? "").toLowerCase();
        if (ct.includes("application/json")) {
          try {
            const parsed = asRecord(await res.json());
            if (typeof parsed.code === "string" && parsed.code.trim()) {
              code = parsed.code.trim();
            }
            if (typeof parsed.error === "string" && parsed.error.trim()) {
              serverMsg = parsed.error.trim();
            }
          } catch {
            // Ignore malformed error JSON
          }
        }
        const error = describeSessionMediaError(code, serverMsg);
        if (
          epochAtStart === getSessionMediaEpoch(sessionId) &&
          (isTerminalNegativeMediaCode(code) ||
            res.status === 400 ||
            res.status === 403 ||
            res.status === 404 ||
            res.status === 413 ||
            res.status === 415)
        ) {
          storeSessionMediaNegative(key, sessionId, code, error);
        }
        return { ok: false, code, error };
      }

      const blob = await res.blob();
      if (!blob || blob.size <= 0) {
        const code = "MEDIA_INVALID_TYPE";
        const error = describeSessionMediaError(code);
        if (epochAtStart === getSessionMediaEpoch(sessionId)) {
          storeSessionMediaNegative(key, sessionId, code, error);
        }
        return { ok: false, code, error };
      }

      if (blob.size > SESSION_MEDIA_CACHE_MAX_BYTES) {
        const code = "MEDIA_TOO_LARGE";
        const error = describeSessionMediaError(code);
        if (epochAtStart === getSessionMediaEpoch(sessionId)) {
          storeSessionMediaNegative(key, sessionId, code, error);
        }
        return { ok: false, code, error };
      }

      const mimeType = blob.type || res.headers.get("Content-Type") || undefined;
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return {
          ok: false,
          code: "MEDIA_FETCH_ERROR",
          error: "Object URL creation is unavailable in this environment",
        };
      }

      const blobUrl = URL.createObjectURL(blob);
      if (epochAtStart !== getSessionMediaEpoch(sessionId)) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // Ignore
        }
        return {
          ok: false,
          code: "MEDIA_FETCH_ERROR",
          error: "Session media cache was reset",
        };
      }

      storeSessionMediaEntry({
        key,
        sessionId,
        mediaId,
        versionTag,
        url: blobUrl,
        isObjectUrl: true,
        mimeType,
        byteLength: blob.size,
      });

      return {
        ok: true,
        url: blobUrl,
        mimeType,
        byteLength: blob.size,
        cached: false,
      };
    } catch (err) {
      return {
        ok: false,
        code: "MEDIA_FETCH_ERROR",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (sessionMediaInFlight.get(key) === task) {
        sessionMediaInFlight.delete(key);
      }
    }
  })();

  sessionMediaInFlight.set(key, task);
  return task;
}

const UNSAFE_DICT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
]);

function copyOwnFeatures(raw: unknown): Record<string, BoardFeature> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: Record<string, BoardFeature> = {};
  for (const key of Object.keys(rec)) {
    if (UNSAFE_DICT_KEYS.has(key.toLowerCase())) continue;
    const val = rec[key];
    if (val && typeof val === "object" && !Array.isArray(val)) {
      out[key] = val as BoardFeature;
    }
  }
  return out;
}

function copyOwnActiveSessionsByFeature(
  raw: unknown
): Record<string, FeatureActiveSession[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: Record<string, FeatureActiveSession[]> = {};
  for (const key of Object.keys(rec)) {
    if (UNSAFE_DICT_KEYS.has(key.toLowerCase())) continue;
    const val = rec[key];
    if (Array.isArray(val)) {
      out[key] = val as FeatureActiveSession[];
    }
  }
  return out;
}

export async function fetchBoard(opts: {
  project?: string;
  workspace?: string;
  sprint?: string;
  showDone?: boolean;
  embed?: boolean;
  ide?: IdeFilter | HostIde | null;
}): Promise<BoardApiResponse> {
  let raw: Record<string, unknown>;
  let httpStatus = 200;
  if (mcpTransport) {
    raw = await callMcpToolAllowStructuredError<Record<string, unknown>>("app_get_board", {
      project: mcpProjectArg(opts.project),
      workspace: opts.workspace,
      sprint: opts.sprint,
      showDone: opts.showDone,
      ...(opts.embed ? { embed: true } : {}),
      ...(opts.ide ? { ide: opts.ide } : {}),
    });
  } else {
    const res = await fetchJsonAllowStatuses<Record<string, unknown>>(
      `/api/board${qs({
        project: opts.project || undefined,
        workspace: opts.workspace || undefined,
        sprint: opts.sprint || undefined,
        showDone: opts.showDone ? "true" : undefined,
        embed: opts.embed ? "1" : undefined,
        ide: opts.ide || undefined,
      })}`,
      [404]
    );
    raw = res.data;
    httpStatus = res.status;
  }

  const workspaceStatus = normalizeWorkspaceSetupStatus(raw.workspaceStatus);
  const errorCode = typeof raw.errorCode === "string" ? raw.errorCode : undefined;
  const friendlyErr =
    typeof raw.error === "string"
      ? raw.error
      : typeof raw.message === "string"
        ? raw.message
        : workspaceStatus?.friendlyMessage;

  if (
    httpStatus === 404 ||
    errorCode === "WORKSPACE_NOT_CONFIGURED" ||
    errorCode === "MANIFEST_INVALID" ||
    errorCode === "BOARD_MISSING" ||
    (raw.ok === false && !raw.board)
  ) {
    return {
      ok: false,
      project: typeof raw.project === "string" ? raw.project : workspaceStatus?.projectId ?? undefined,
      projects: [],
      board: null,
      openBugs: [],
      errorCode: errorCode ?? (httpStatus === 404 ? "WORKSPACE_NOT_CONFIGURED" : undefined),
      workspaceStatus,
      error: friendlyErr,
    };
  }

  // Backend returns project as `{ id, title, root, qaGateRequired }` or string
  const projObj = asRecord(raw.project);
  const projectId =
    typeof raw.project === "string"
      ? raw.project
      : typeof projObj.id === "string"
        ? projObj.id
        : undefined;

  const projects: RegisteredProject[] = [];
  if (Array.isArray(raw.projects)) {
    for (const p of raw.projects) {
      const norm = normalizeProjectEntry(p);
      if (norm) projects.push(norm);
    }
  } else if (projectId) {
    projects.push({
      id: projectId,
      title: typeof projObj.title === "string" ? projObj.title : projectId,
      rootPath: typeof projObj.root === "string" ? projObj.root : undefined,
    });
  }

  const rawBoard = raw.board ? asRecord(raw.board) : null;
  let board: BoardData | null = null;
  if (rawBoard) {
    const rawItems = Array.isArray(rawBoard.items) ? (rawBoard.items as BoardItem[]) : [];
    const rawTestrunsFromBoard = Array.isArray(rawBoard.testruns)
      ? (rawBoard.testruns as TestrunRecord[])
      : [];
    const runsContainer = asRecord(raw.testruns);
    const rawTestrunsFromApi = Array.isArray(raw.testruns)
      ? (raw.testruns as TestrunRecord[])
      : Array.isArray(runsContainer.testruns)
        ? (runsContainer.testruns as TestrunRecord[])
        : [];
    const testruns =
      rawTestrunsFromBoard.length > 0 ? rawTestrunsFromBoard : rawTestrunsFromApi;

    const features = copyOwnFeatures(rawBoard.features);

    board = {
      project:
        typeof rawBoard.project === "string" ? rawBoard.project : projectId,
      milestone: rawBoard.milestone
        ? (rawBoard.milestone as BoardData["milestone"])
        : undefined,
      active_sprint:
        typeof rawBoard.active_sprint === "string" ? rawBoard.active_sprint : null,
      sprints: rawBoard.sprints
        ? (rawBoard.sprints as BoardData["sprints"])
        : undefined,
      suites: rawBoard.suites
        ? (rawBoard.suites as BoardData["suites"])
        : undefined,
      ...(features ? { features } : {}),
      items: rawItems,
      testruns,
    };
  }

  const statusRec = asRecord(raw.status);
  const counts =
    raw.counts && typeof raw.counts === "object"
      ? (raw.counts as Record<string, number>)
      : statusRec.counts && typeof statusRec.counts === "object"
        ? (statusRec.counts as Record<string, number>)
        : undefined;

  const openBugsFromApi = Array.isArray(raw.openBugs)
    ? (raw.openBugs as BoardItem[])
    : Array.isArray(statusRec.open_bugs)
      ? (statusRec.open_bugs as BoardItem[])
      : board
        ? board.items.filter((it) => it.type === "bug" && it.state !== "done")
        : [];

  const gateRec = asRecord(raw.gate);
  const qaGate =
    raw.qaGate && typeof raw.qaGate === "object"
      ? (raw.qaGate as BoardApiResponse["qaGate"])
      : {
          required:
            typeof projObj.qaGateRequired === "boolean"
              ? projObj.qaGateRequired
              : true,
          passedCount:
            typeof gateRec.passed === "number" ? gateRec.passed : undefined,
          blockedItems: Array.isArray(gateRec.blocked)
            ? (gateRec.blocked as string[])
            : undefined,
        };

  const criticalPath =
    raw.criticalPath && typeof raw.criticalPath === "object"
      ? (raw.criticalPath as BoardCriticalPathReport)
      : undefined;

  const columnPresets = Array.isArray(raw.columnPresets)
    ? (raw.columnPresets as BoardColumnPreset[])
    : undefined;
  const defaultColumnPreset =
    typeof raw.defaultColumnPreset === "string" && raw.defaultColumnPreset.trim()
      ? raw.defaultColumnPreset.trim()
      : undefined;
  const activeSessionsByFeature = copyOwnActiveSessionsByFeature(
    raw.activeSessionsByFeature
  );

  return {
    ok: raw.ok !== false,
    project: projectId,
    projects,
    board,
    counts,
    openBugs: openBugsFromApi,
    qaGate,
    ...(criticalPath ? { criticalPath } : {}),
    ...(columnPresets ? { columnPresets } : {}),
    ...(defaultColumnPreset ? { defaultColumnPreset } : {}),
    ...(activeSessionsByFeature ? { activeSessionsByFeature } : {}),
    ...(workspaceStatus ? { workspaceStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    error: typeof raw.error === "string" ? raw.error : undefined,
  };
}

function emptyBoardCriticalPathReport(sprint: string | null = null): BoardCriticalPathReport {
  return {
    ok: true,
    sprint,
    hasCycle: false,
    cycles: [],
    bottleneckThreshold: 3,
    projectDuration: 0,
    criticalPathLength: 0,
    criticalRemainingPoints: 0,
    criticalPath: [],
    ignoredDeps: [],
    items: [],
    evm: {
      plannedPoints: 0,
      earnedPoints: 0,
      inProgressPoints: 0,
      remainingPoints: 0,
      completionRatio: 0,
      spi: 0,
      criticalPathLength: 0,
      criticalRemainingPoints: 0,
      blockedCriticalCount: 0,
    },
  };
}

export async function getBoardCriticalPath(
  opts: {
    project?: string;
    workspace?: string;
    sprint?: string;
    includeDone?: boolean;
    bottleneckThreshold?: number;
    embed?: boolean;
    fallbackReport?: BoardCriticalPathReport | null;
  } = {}
): Promise<BoardCriticalPathResponse> {
  if (mcpTransport) {
    if (opts.fallbackReport) {
      return {
        ok: true,
        projectId: opts.project ?? null,
        sprint: opts.fallbackReport.sprint,
        projectDesignEnabled: true,
        report: opts.fallbackReport,
      };
    }
    const raw = await callMcpToolAllowStructuredError<Record<string, unknown>>(
      "app_get_board",
      {
        project: mcpProjectArg(opts.project),
        workspace: opts.workspace,
        sprint: opts.sprint,
        showDone: opts.includeDone ?? true,
      }
    );
    const projObj = asRecord(raw.project);
    const projectId =
      typeof raw.project === "string"
        ? raw.project
        : typeof projObj.id === "string"
          ? projObj.id
          : opts.project ?? null;
    const rawCp =
      raw.criticalPath && typeof raw.criticalPath === "object"
        ? (raw.criticalPath as BoardCriticalPathReport)
        : null;
    if (rawCp) {
      return {
        ok: true,
        projectId,
        sprint: rawCp.sprint ?? opts.sprint ?? null,
        projectDesignEnabled: true,
        report: rawCp,
      };
    }
    return {
      ok: true,
      projectId,
      sprint: opts.sprint ?? null,
      projectDesignEnabled: false,
      report: emptyBoardCriticalPathReport(opts.sprint ?? null),
    };
  }
  return fetchJson<BoardCriticalPathResponse>(
    `/api/board/critical-path${qs({
      project: opts.project || undefined,
      workspace: opts.workspace || undefined,
      sprint: opts.sprint || undefined,
      includeDone: opts.includeDone ? "1" : undefined,
      bottleneckThreshold:
        opts.bottleneckThreshold !== undefined
          ? String(opts.bottleneckThreshold)
          : undefined,
      embed: opts.embed ? "1" : undefined,
    })}`
  );
}

function deriveClientMockupSlug(relOrFile: string): string {
  const norm = relOrFile.replace(/\\/g, "/").trim();
  const parts = norm.split("/").filter(Boolean);
  const base = parts[parts.length - 1] ?? "";
  if (base.toLowerCase() === "mockup.html" && parts.length >= 2) {
    return parts[parts.length - 2] ?? base;
  }
  return base.replace(/\.html$/i, "") || norm || "mockup";
}

function normalizeMockupElementContext(raw: unknown): MockupElementContext | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const selector = typeof r.selector === "string" && r.selector.trim() ? r.selector.trim() : undefined;
  const tag = typeof r.tag === "string" && r.tag.trim() ? r.tag.trim() : undefined;
  const textPreview =
    typeof r.textPreview === "string" && r.textPreview.trim() ? r.textPreview.trim() : undefined;
  let rect: MockupElementContext["rect"];
  if (r.rect && typeof r.rect === "object" && !Array.isArray(r.rect)) {
    const rc = r.rect as Record<string, unknown>;
    if (
      typeof rc.x === "number" &&
      Number.isFinite(rc.x) &&
      typeof rc.y === "number" &&
      Number.isFinite(rc.y) &&
      typeof rc.width === "number" &&
      Number.isFinite(rc.width) &&
      typeof rc.height === "number" &&
      Number.isFinite(rc.height)
    ) {
      rect = {
        x: rc.x,
        y: rc.y,
        width: Math.max(0, rc.width),
        height: Math.max(0, rc.height),
      };
    }
  }
  if (!selector && !tag && !textPreview && !rect) return undefined;
  return {
    ...(selector ? { selector } : {}),
    ...(tag ? { tag } : {}),
    ...(textPreview ? { textPreview } : {}),
    ...(rect ? { rect } : {}),
  };
}

function normalizeMockupChatMessage(raw: unknown): MockupChatMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id : "";
  const text = typeof r.text === "string" ? r.text : "";
  if (!id || !text) return null;
  const role: MockupChatMessage["role"] =
    r.role === "agent" || r.role === "system" ? r.role : "human";
  const kind: MockupChatMessage["kind"] =
    r.kind === "prompt" ||
    r.kind === "answer" ||
    r.kind === "feedback_note" ||
    r.kind === "system"
      ? r.kind
      : "chat";
  const delivery: MockupChatMessage["delivery"] =
    r.delivery === "answered_prompt" || r.delivery === "queued" || r.delivery === "logged"
      ? r.delivery
      : undefined;
  const epochMs =
    typeof r.epochMs === "number" && Number.isFinite(r.epochMs)
      ? Math.max(0, Math.round(r.epochMs))
      : typeof r.ts === "string"
        ? Date.parse(r.ts) || 0
        : 0;
  return {
    id,
    ts: typeof r.ts === "string" ? r.ts : new Date(epochMs).toISOString(),
    epochMs,
    mockupId: typeof r.mockupId === "string" ? r.mockupId : "",
    slug: typeof r.slug === "string" ? r.slug : "",
    role,
    authorId: typeof r.authorId === "string" ? r.authorId : role,
    authorLabel: typeof r.authorLabel === "string" ? r.authorLabel : role === "human" ? "You" : "Agent",
    ...(typeof r.targetAgentId === "string" && r.targetAgentId
      ? { targetAgentId: r.targetAgentId }
      : {}),
    ...(typeof r.sessionId === "string" && r.sessionId ? { sessionId: r.sessionId } : {}),
    ...(typeof r.ide === "string" && r.ide ? { ide: r.ide as IdeSource } : {}),
    text,
    ...(typeof r.viewport === "string" && r.viewport ? { viewport: r.viewport } : {}),
    ...(normalizeMockupElementContext(r.elementContext)
      ? { elementContext: normalizeMockupElementContext(r.elementContext) }
      : {}),
    ...(typeof r.promptId === "string" && r.promptId ? { promptId: r.promptId } : {}),
    kind,
    ...(delivery ? { delivery } : {}),
    unreadByAgent: Boolean(r.unreadByAgent),
    ...(typeof r.readAt === "string" ? { readAt: r.readAt } : {}),
    ...(typeof r.readByAgentId === "string" ? { readByAgentId: r.readByAgentId } : {}),
    ...(Array.isArray(r.questions) ? { questions: r.questions as MockupChatMessage["questions"] } : {}),
    ...(r.answers && typeof r.answers === "object" && !Array.isArray(r.answers)
      ? { answers: r.answers as Record<string, string | string[]> }
      : {}),
  };
}

const VALID_MOCKUP_ACTIVITY_PHASES = new Set<MockupActivityPhase>([
  "idle",
  "queued",
  "resumed",
  "thinking",
  "working",
  "waiting",
  "updated",
  "completed",
  "blocked",
  "stale",
]);

const VALID_MOCKUP_STEP_KINDS = new Set<MockupActivityStep["kind"]>([
  "thought",
  "tool",
  "asset",
  "status",
]);

const VALID_MOCKUP_STEP_STATUSES = new Set<NonNullable<MockupActivityStep["status"]>>([
  "running",
  "ok",
  "error",
]);

const VALID_MOCKUP_TRIGGERS = new Set<
  NonNullable<MockupAgentActivity["lastTrigger"]>
>([
  "prompt_answered",
  "queued_consumed",
  "human_message",
  "file_activity",
  "telemetry",
]);

function normalizeMockupActivityStep(raw: unknown): MockupActivityStep | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const summary = typeof r.summary === "string" ? r.summary.trim() : "";
  if (!id || !summary) return null;
  const kindRaw = typeof r.kind === "string" ? r.kind : "";
  if (!VALID_MOCKUP_STEP_KINDS.has(kindRaw as MockupActivityStep["kind"])) return null;
  const epochMs =
    typeof r.epochMs === "number" && Number.isFinite(r.epochMs)
      ? Math.max(0, Math.round(r.epochMs))
      : typeof r.ts === "string"
        ? Date.parse(r.ts) || 0
        : 0;
  const statusRaw = typeof r.status === "string" ? r.status : "";
  const status = VALID_MOCKUP_STEP_STATUSES.has(
    statusRaw as NonNullable<MockupActivityStep["status"]>
  )
    ? (statusRaw as MockupActivityStep["status"])
    : undefined;
  return {
    id,
    ts: typeof r.ts === "string" ? r.ts : new Date(epochMs).toISOString(),
    epochMs,
    kind: kindRaw as MockupActivityStep["kind"],
    ...(typeof r.toolName === "string" && r.toolName.trim()
      ? { toolName: r.toolName.trim() }
      : {}),
    summary,
    ...(status ? { status } : {}),
  };
}

const VALID_STEP_PROGRESS_STATUSES = new Set<MockupStepProgressStatus>([
  "pending",
  "in_progress",
  "done",
  "failed",
]);

const VALID_DISPATCHER_STATES = new Set<MockupDispatcherLifecycleState>([
  "idle",
  "watching",
  "dispatching",
]);

function normalizeMockupStepProgress(raw: unknown): MockupStepProgress | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.done !== "number" || !Number.isFinite(r.done)) return undefined;
  if (typeof r.total !== "number" || !Number.isFinite(r.total)) return undefined;
  const done = Math.max(0, Math.trunc(r.done));
  const total = Math.max(0, Math.trunc(r.total));
  const activeLabel =
    typeof r.activeLabel === "string" && r.activeLabel.trim()
      ? r.activeLabel.trim().slice(0, 200)
      : undefined;
  const items: MockupStepProgressItem[] | undefined = Array.isArray(r.items)
    ? r.items
        .slice(0, 12)
        .map((item): MockupStepProgressItem | null => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return null;
          const it = item as Record<string, unknown>;
          const label = typeof it.label === "string" ? it.label.trim().slice(0, 200) : "";
          const statusRaw = typeof it.status === "string" ? it.status.trim() : "";
          if (!label || !VALID_STEP_PROGRESS_STATUSES.has(statusRaw as MockupStepProgressStatus)) {
            return null;
          }
          return { label, status: statusRaw as MockupStepProgressStatus };
        })
        .filter((item): item is MockupStepProgressItem => item !== null)
    : undefined;
  return {
    done,
    total,
    ...(activeLabel ? { activeLabel } : {}),
    ...(items && items.length > 0 ? { items } : {}),
  };
}

function normalizeMockupDispatcherState(raw: unknown): MockupDispatcherState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const stateRaw = typeof r.state === "string" ? r.state.trim() : "";
  if (!VALID_DISPATCHER_STATES.has(stateRaw as MockupDispatcherLifecycleState)) return undefined;
  const agentId = typeof r.agentId === "string" ? r.agentId.trim() : "";
  if (!agentId) return undefined;
  const agentLabel =
    typeof r.agentLabel === "string" && r.agentLabel.trim() ? r.agentLabel.trim() : agentId;
  const updatedAtMs =
    typeof r.updatedAtMs === "number" && Number.isFinite(r.updatedAtMs)
      ? Math.max(0, Math.round(r.updatedAtMs))
      : 0;
  return {
    state: stateRaw as MockupDispatcherLifecycleState,
    agentId,
    agentLabel,
    ...(typeof r.targetAgentId === "string" && r.targetAgentId.trim()
      ? { targetAgentId: r.targetAgentId.trim() }
      : {}),
    ...(typeof r.watchId === "string" && r.watchId.trim() ? { watchId: r.watchId.trim() } : {}),
    ...(typeof r.sessionId === "string" && r.sessionId.trim()
      ? { sessionId: r.sessionId.trim() }
      : {}),
    ...(typeof r.ide === "string" && r.ide.trim() ? { ide: r.ide.trim() as IdeSource } : {}),
    updatedAtMs,
    headline: typeof r.headline === "string" ? r.headline : "",
  };
}

export function normalizeMockupAgentActivity(raw: unknown): MockupAgentActivity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const mockupId = typeof r.mockupId === "string" ? r.mockupId.trim() : "";
  const slug = typeof r.slug === "string" ? r.slug.trim() : "";
  const phaseRaw = typeof r.phase === "string" ? r.phase.trim() : "";
  if ((!mockupId && !slug) || !VALID_MOCKUP_ACTIVITY_PHASES.has(phaseRaw as MockupActivityPhase)) {
    return null;
  }
  const agentId =
    typeof r.agentId === "string" && r.agentId.trim() ? r.agentId.trim() : "ux-designer";
  const agentLabel =
    typeof r.agentLabel === "string" && r.agentLabel.trim() ? r.agentLabel.trim() : agentId;
  const startedAtMs =
    typeof r.startedAtMs === "number" && Number.isFinite(r.startedAtMs)
      ? Math.max(0, Math.round(r.startedAtMs))
      : 0;
  const updatedAtMs =
    typeof r.updatedAtMs === "number" && Number.isFinite(r.updatedAtMs)
      ? Math.max(0, Math.round(r.updatedAtMs))
      : startedAtMs;
  const triggerRaw = typeof r.lastTrigger === "string" ? r.lastTrigger.trim() : "";
  const lastTrigger = VALID_MOCKUP_TRIGGERS.has(
    triggerRaw as NonNullable<MockupAgentActivity["lastTrigger"]>
  )
    ? (triggerRaw as MockupAgentActivity["lastTrigger"])
    : undefined;
  const recentSteps = Array.isArray(r.recentSteps)
    ? r.recentSteps
        .map(normalizeMockupActivityStep)
        .filter((s): s is MockupActivityStep => s !== null)
    : undefined;
  const activeTool =
    typeof r.activeTool === "string" && r.activeTool.trim()
      ? r.activeTool.trim().slice(0, 120)
      : undefined;
  const thinkingPreview =
    typeof r.thinkingPreview === "string" && r.thinkingPreview.trim()
      ? r.thinkingPreview.trim().slice(0, 200)
      : undefined;
  const currentStep =
    typeof r.currentStep === "string" && r.currentStep.trim()
      ? r.currentStep.trim().slice(0, 200)
      : undefined;
  const stepProgress = normalizeMockupStepProgress(r.stepProgress);
  const dispatcher = normalizeMockupDispatcherState(r.dispatcher);

  return {
    mockupId,
    slug,
    phase: phaseRaw as MockupActivityPhase,
    active: Boolean(r.active),
    agentId,
    agentLabel,
    ...(typeof r.sessionId === "string" && r.sessionId.trim()
      ? { sessionId: r.sessionId.trim() }
      : {}),
    ...(typeof r.ide === "string" && r.ide.trim() ? { ide: r.ide.trim() as IdeSource } : {}),
    headline: typeof r.headline === "string" ? r.headline : "",
    ...(typeof r.detail === "string" && r.detail ? { detail: r.detail } : {}),
    startedAtMs,
    updatedAtMs,
    ...(lastTrigger ? { lastTrigger } : {}),
    ...(typeof r.pendingReplyAtMs === "number" && Number.isFinite(r.pendingReplyAtMs)
      ? { pendingReplyAtMs: Math.max(0, Math.round(r.pendingReplyAtMs)) }
      : {}),
    ...(typeof r.unreadCount === "number" && Number.isFinite(r.unreadCount)
      ? { unreadCount: Math.max(0, Math.round(r.unreadCount)) }
      : {}),
    ...(recentSteps ? { recentSteps } : {}),
    ...(typeof r.assetUpdatedAtMs === "number" && Number.isFinite(r.assetUpdatedAtMs)
      ? { assetUpdatedAtMs: Math.max(0, Math.round(r.assetUpdatedAtMs)) }
      : {}),
    ...(typeof r.isStale === "boolean" ? { isStale: r.isStale } : {}),
    ...(activeTool ? { activeTool } : {}),
    ...(thinkingPreview ? { thinkingPreview } : {}),
    ...(currentStep ? { currentStep } : {}),
    ...(stepProgress ? { stepProgress } : {}),
    ...(dispatcher ? { dispatcher } : {}),
  };
}

function normalizeMockupChatTarget(raw: unknown): MockupChatTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const agentId = typeof r.agentId === "string" ? r.agentId.trim() : "";
  if (!agentId) return null;
  return {
    agentId,
    agentLabel:
      typeof r.agentLabel === "string" && r.agentLabel.trim() ? r.agentLabel.trim() : agentId,
    ...(typeof r.sessionId === "string" && r.sessionId ? { sessionId: r.sessionId } : {}),
    ...(typeof r.ide === "string" && r.ide ? { ide: r.ide as IdeSource } : {}),
    ...(typeof r.status === "string" && r.status ? { status: r.status } : {}),
    ...(typeof r.action === "string" && r.action ? { action: r.action } : {}),
    ...(typeof r.source === "string" && r.source ? { source: r.source } : {}),
  };
}

export function normalizeMockupEntry(raw: unknown): MockupEntry | null {
  const r = asRecord(raw);
  const id = typeof r.id === "string" ? r.id : "";
  if (!id) return null;

  const relPath =
    typeof r.relPath === "string"
      ? r.relPath
      : typeof r.rel_path === "string"
        ? r.rel_path
        : "";
  const fileName =
    typeof r.fileName === "string"
      ? r.fileName
      : relPath.split("/").pop() || id;
  const title =
    typeof r.title === "string"
      ? r.title
      : typeof r.name === "string"
        ? r.name
        : fileName;
  const projectId =
    typeof r.projectId === "string"
      ? r.projectId
      : typeof r.project === "string"
        ? r.project
        : undefined;
  const mtimeMs =
    typeof r.mtimeMs === "number"
      ? r.mtimeMs
      : typeof r.mtime === "number"
        ? r.mtime > 1e12
          ? r.mtime
          : Math.round(r.mtime * 1000)
        : undefined;
  const slug =
    typeof r.slug === "string" && r.slug.trim()
      ? r.slug.trim()
      : deriveClientMockupSlug(relPath || fileName);
  const activePrompt =
    r.active_prompt === null
      ? null
      : r.active_prompt !== undefined
        ? normalizePendingHumanPrompt(r.active_prompt)
        : undefined;
  const chatMessages = Array.isArray(r.chat_messages)
    ? r.chat_messages
        .map(normalizeMockupChatMessage)
        .filter((m): m is MockupChatMessage => m !== null)
    : undefined;
  const activity =
    r.activity === null
      ? null
      : r.activity !== undefined
        ? normalizeMockupAgentActivity(r.activity)
        : undefined;

  return {
    id,
    slug,
    title,
    projectId,
    fileName,
    relPath: relPath || undefined,
    mtimeMs,
    ...(typeof r.url === "string" ? { url: r.url } : {}),
    ...(typeof r.feedback === "string" ? { feedback: r.feedback } : {}),
    ...(typeof r.has_chat === "boolean" ? { has_chat: r.has_chat } : {}),
    ...(typeof r.chat_mtime === "number" ? { chat_mtime: r.chat_mtime } : {}),
    ...(typeof r.chat_count === "number" ? { chat_count: r.chat_count } : {}),
    ...(typeof r.unread_count === "number" ? { unread_count: r.unread_count } : {}),
    is_stub: Boolean(r.is_stub),
    ...(typeof r.last_agent_id === "string" ? { last_agent_id: r.last_agent_id } : {}),
    ...(typeof r.last_session_id === "string" ? { last_session_id: r.last_session_id } : {}),
    ...(activePrompt !== undefined ? { active_prompt: activePrompt } : {}),
    ...(chatMessages !== undefined ? { chat_messages: chatMessages } : {}),
    ...(activity !== undefined ? { activity } : {}),
    ...(r.controls && typeof r.controls === "object"
      ? { controls: r.controls as MockupEntry["controls"] }
      : {}),
  };
}

export async function fetchMockups(
  project?: string,
  selectedId?: string,
  workspace?: string,
  ide?: IdeSource | IdeFilter
): Promise<MockupsApiResponse> {
  const data = await fetchJson<Record<string, unknown>>(
    `/api/mockups${qs({
      project: project || undefined,
      id: selectedId || undefined,
      workspace: workspace || undefined,
      ide: ide && ide !== "all" ? ide : undefined,
    })}`
  );

  const selectedRec = data.selected ? normalizeMockupEntry(data.selected) : null;
  const rawList = Array.isArray(data.mockups) ? data.mockups : [];
  const mockups = rawList
    .map(normalizeMockupEntry)
    .filter((m): m is MockupEntry => m !== null)
    .map((m) =>
      selectedRec && m.id === selectedRec.id
        ? { ...m, ...selectedRec }
        : m
    );

  const rawProjects = Array.isArray(data.projects) ? data.projects : [];
  const projects = rawProjects
    .map(normalizeProjectEntry)
    .filter((p): p is RegisteredProject => p !== null);

  const viewports =
    data.viewports && typeof data.viewports === "object"
      ? (data.viewports as MockupsApiResponse["viewports"])
      : undefined;
  const viewportsWritable =
    typeof data.viewportsWritable === "boolean"
      ? data.viewportsWritable
      : undefined;

  return {
    mockups,
    projects,
    ...(viewports ? { viewports } : {}),
    ...(viewportsWritable !== undefined ? { viewportsWritable } : {}),
  };
}

export async function fetchMockupViewports(params?: {
  project?: string;
  workspace?: string;
  embed?: boolean;
}): Promise<import("./types.js").MockupViewportsApiResponse> {
  return fetchJson<import("./types.js").MockupViewportsApiResponse>(
    `/api/mockups/viewports${qs({
      project: params?.project || undefined,
      workspace: params?.workspace || undefined,
      embed: params?.embed ? "1" : undefined,
    })}`
  );
}

export async function patchMockupViewports(body: {
  project?: string;
  workspace?: string;
  embed?: boolean;
  selected?: string[];
  defaultPreset?: string;
  defaultScale?: import("./types.js").MockupViewportScale;
  customPresets?: import("./types.js").MockupViewportPreset[];
  reset?: boolean;
}): Promise<import("./types.js").MockupViewportsApiResponse> {
  const { embed, ...payload } = body;
  return fetchJson<import("./types.js").MockupViewportsApiResponse>(
    `/api/mockups/viewports${qs({
      project: body.project || undefined,
      workspace: body.workspace || undefined,
      embed: embed ? "1" : undefined,
    })}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
}

export async function postMockupFeedback(payload: {
  id: string;
  note: string;
  view?: string;
}): Promise<{
  ok: boolean;
  id?: string;
  feedback?: string;
  delivery?: string;
  message?: MockupChatMessage;
}> {
  return fetchJson("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function fetchMockupChat(params: {
  id: string;
  project?: string;
  workspace?: string;
  ide?: IdeSource | IdeFilter;
  limit?: number;
  unreadOnly?: boolean;
  markRead?: boolean;
  agentId?: string;
}): Promise<MockupChatResponse> {
  const data = await fetchJson<Record<string, unknown>>(
    `/api/mockups/chat${qs({
      id: params.id,
      project: params.project || undefined,
      workspace: params.workspace || undefined,
      ide: params.ide && params.ide !== "all" ? params.ide : undefined,
      limit: params.limit !== undefined ? String(params.limit) : undefined,
      unreadOnly: params.unreadOnly ? "1" : undefined,
      agentId: params.agentId || undefined,
    })}`
  );

  let unreadCount = typeof data.unreadCount === "number" ? data.unreadCount : 0;
  if (params.markRead) {
    try {
      const readRes = await markMockupChatRead({
        id: params.id,
        project: params.project,
        workspace: params.workspace,
        agentId: params.agentId,
      });
      unreadCount = readRes.unreadCount;
    } catch {
      // Non-fatal if mark-read fails
    }
  }

  const messages = Array.isArray(data.messages)
    ? data.messages
        .map(normalizeMockupChatMessage)
        .filter((m): m is MockupChatMessage => m !== null)
    : [];
  const availableTargets = Array.isArray(data.availableTargets)
    ? data.availableTargets
        .map(normalizeMockupChatTarget)
        .filter((t): t is MockupChatTarget => t !== null)
    : [];
  const activePrompt = data.activePrompt
    ? normalizePendingHumanPrompt(data.activePrompt)
    : null;
  const mockup = data.mockup ? normalizeMockupEntry(data.mockup) ?? undefined : undefined;
  const activity =
    data.activity === null
      ? null
      : data.activity !== undefined
        ? normalizeMockupAgentActivity(data.activity)
        : undefined;

  return {
    ok: data.ok !== false,
    mockup,
    messages,
    unreadCount,
    activePrompt,
    availableTargets,
    ...(activity !== undefined ? { activity } : {}),
  };
}

export async function postMockupChat(body: {
  id: string;
  text: string;
  project?: string;
  workspace?: string;
  ide?: IdeSource;
  role?: "human" | "agent";
  targetAgentId?: string;
  sessionId?: string;
  viewport?: string;
  elementContext?: MockupElementContext;
  answerPromptId?: string;
  answers?: Record<string, string | string[]>;
}): Promise<MockupChatPostResponse> {
  const { status, data } = await fetchJsonAllowStatuses<Record<string, unknown>>(
    "/api/mockups/chat",
    [404, 409],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  if (status === 404 || status === 409 || data.ok === false) {
    return {
      ok: false,
      conflict: status === 409,
      notFound: status === 404,
      status: normalizePromptStatusValue(data.status),
      error: typeof data.error === "string" ? data.error : `HTTP ${status}`,
    };
  }
  const delivery: MockupChatPostResponse["delivery"] =
    data.delivery === "answered_prompt" || data.delivery === "queued" || data.delivery === "logged"
      ? data.delivery
      : undefined;
  const activity =
    data.activity === null
      ? null
      : data.activity !== undefined
        ? normalizeMockupAgentActivity(data.activity)
        : undefined;
  return {
    ok: true,
    delivery,
    message: data.message ? normalizeMockupChatMessage(data.message) ?? undefined : undefined,
    resolvedPrompt:
      data.resolvedPrompt === null
        ? null
        : data.resolvedPrompt
          ? normalizePendingHumanPrompt(data.resolvedPrompt)
          : undefined,
    unreadCount: typeof data.unreadCount === "number" ? data.unreadCount : undefined,
    feedback: typeof data.feedback === "string" ? data.feedback : undefined,
    ...(activity !== undefined ? { activity } : {}),
  };
}

export async function markMockupChatRead(body: {
  id: string;
  project?: string;
  workspace?: string;
  agentId?: string;
  upToId?: string;
  upToEpochMs?: number;
}): Promise<MockupChatReadResponse> {
  const data = await fetchJson<Record<string, unknown>>("/api/mockups/chat/read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    ok: data.ok !== false,
    markedCount: typeof data.markedCount === "number" ? data.markedCount : 0,
    unreadCount: typeof data.unreadCount === "number" ? data.unreadCount : 0,
  };
}

const KNOWN_IDES: Array<{ id: IdeSource; name: string }> = [
  { id: "antigravity", name: "Antigravity" },
  { id: "claude-code", name: "Claude Code" },
  { id: "copilot-vscode", name: "GitHub Copilot / VS Code" },
];

function mapTelemetryAdapterStatus(rawStatus: unknown): CheckStatus {
  if (rawStatus === "ok" || rawStatus === "pass") return "pass";
  if (rawStatus === "degraded" || rawStatus === "warn") return "warn";
  if (rawStatus === "unavailable" || rawStatus === "fail") return "fail";
  return "unknown";
}

export async function fetchTeam(opts: {
  project?: string;
  workspace?: string;
}): Promise<TeamDetailsResponse> {
  let raw: Record<string, unknown>;
  if (mcpTransport) {
    raw = await callMcpToolAllowStructuredError<Record<string, unknown>>("app_get_team", {
      project: mcpProjectArg(opts.project),
      workspace: opts.workspace,
    });
  } else {
    const res = await fetchJsonAllowStatuses<Record<string, unknown>>(
      `/api/team${qs({
        project: opts.project || undefined,
        workspace: opts.workspace || undefined,
      })}`,
      [404]
    );
    raw = res.data;
  }
  const proj = asRecord(raw.project);
  const wf = asRecord(raw.workflow);
  const enf = asRecord(wf.enforcement);
  const workspaceStatus = normalizeWorkspaceSetupStatus(raw.workspaceStatus);
  const errorCode = typeof raw.errorCode === "string" ? raw.errorCode : undefined;
  const errorMsg =
    typeof raw.error === "string"
      ? raw.error
      : typeof raw.message === "string"
        ? raw.message
        : undefined;

  return {
    project: {
      id: typeof proj.id === "string" ? proj.id : opts.project || workspaceStatus?.projectId || "workspace",
      title:
        typeof proj.title === "string"
          ? proj.title
          : typeof proj.id === "string"
            ? proj.id
            : workspaceStatus?.projectTitle || "Agent Team",
      description: typeof proj.description === "string" ? proj.description : "",
      root: typeof proj.root === "string" ? proj.root : workspaceStatus?.workspaceRoot || "",
    },
    hasManifest: Boolean(raw.hasManifest),
    targets: Array.isArray(raw.targets)
      ? raw.targets.filter((t): t is string => typeof t === "string")
      : [],
    workflow: {
      boardPath:
        typeof wf.boardPath === "string" ? wf.boardPath : "pipeline/board.json",
      stages: Array.isArray(wf.stages)
        ? wf.stages.filter((s): s is string => typeof s === "string")
        : ["ready", "design", "dev", "test", "done"],
      enforcement: {
        orchestratorReadOnly: enf.orchestratorReadOnly !== false,
        qaGateRequired: enf.qaGateRequired !== false,
        blockDirectBoardEdits: enf.blockDirectBoardEdits !== false,
      },
      suites:
        wf.suites && typeof wf.suites === "object"
          ? (wf.suites as Record<string, string[]>)
          : {},
      checkpoints:
        wf.checkpoints && typeof wf.checkpoints === "object"
          ? (wf.checkpoints as TeamDetailsResponse["workflow"]["checkpoints"])
          : {},
    },
    roster: Array.isArray(raw.roster)
      ? (raw.roster as TeamDetailsResponse["roster"])
      : [],
    skills: Array.isArray(raw.skills)
      ? (raw.skills as TeamDetailsResponse["skills"])
      : [],
    definitions: Array.isArray(raw.definitions)
      ? (raw.definitions as TeamDetailsResponse["definitions"])
      : [],
    modelRouting:
      raw.modelRouting && typeof raw.modelRouting === "object"
        ? normalizeWorkflowRouting(raw.modelRouting)
        : undefined,
    modelIndexSummary:
      raw.modelIndexSummary && typeof raw.modelIndexSummary === "object"
        ? (raw.modelIndexSummary as TeamDetailsResponse["modelIndexSummary"])
        : undefined,
    ...(raw.architecture && typeof raw.architecture === "object"
      ? { architecture: raw.architecture as ArchitectureProfile }
      : {}),
    ...(raw.process && typeof raw.process === "object"
      ? { process: raw.process as ProcessProfile }
      : {}),
    ...(workspaceStatus ? { workspaceStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMsg ? { error: errorMsg } : {}),
    server_time:
      typeof raw.server_time === "string"
        ? raw.server_time
        : new Date().toISOString(),
  };
}

export async function fetchModelIndex(opts: {
  project?: string;
  workspace?: string;
  ide?: HostIde | null;
} = {}): Promise<ModelIndexView> {
  if (mcpTransport) {
    const team = await fetchTeam({
      project: opts.project,
      workspace: opts.workspace,
    });
    return synthesizeModelIndexViewFromTeam(team);
  }
  const raw = await fetchJson<Record<string, unknown>>(
    `/api/model-index${qs({
      project: opts.project || undefined,
      workspace: opts.workspace || undefined,
      ide: opts.ide || undefined,
    })}`
  );
  return normalizeModelIndexView(raw);
}

export async function putModelIndex(payload: {
  scope?: "workspace" | "global";
  project?: string;
  workspace?: string;
  sync?: boolean;
  create?: boolean;
  patch: ModelIndexOverlay;
}): Promise<ModelIndexView> {
  if (mcpTransport) {
    throw new Error(
      "Model Index writes are read-only in MCP App mode. Run `agent-studio models set-tier ...` in terminal."
    );
  }
  const raw = await fetchJson<Record<string, unknown>>("/api/model-index", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return normalizeModelIndexView(raw);
}

export async function patchModelIndex(payload: {
  scope?: "workspace" | "global";
  project?: string;
  workspace?: string;
  sync?: boolean;
  create?: boolean;
  patch: ModelIndexOverlay;
}): Promise<ModelIndexView> {
  if (mcpTransport) {
    throw new Error(
      "Model Index writes are read-only in MCP App mode. Run `agent-studio models upsert ...` in terminal."
    );
  }
  const raw = await fetchJson<Record<string, unknown>>("/api/model-index", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return normalizeModelIndexView(raw);
}

export async function discoverModelIndex(payload: {
  ide: HostIde;
  source?: "vscode-lm" | "manual";
  scope?: "global" | "workspace";
  project?: string;
  workspace?: string;
  models: Array<{
    id: string;
    label?: string;
    vendor?: string;
    family?: string;
    maxInputTokens?: number;
    tierHint?: ModelTier;
    capabilities?: ModelCapabilityTag[];
  }>;
}): Promise<{
  ok: boolean;
  count: number;
  added: number;
  updated: number;
  effective?: ModelIndex;
}> {
  if (mcpTransport) {
    throw new Error(
      "Model discovery requires HTTP Studio or CLI (`agent-studio models discover`)."
    );
  }
  return fetchJson("/api/model-index/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function patchTeamRouting(payload: {
  project?: string;
  workspace?: string;
  sync?: boolean;
  workflow?: Partial<WorkflowModelRouting> & {
    humanQuestions?: "studio-mcp" | "native-ide";
  };
  role?: {
    id: string;
    modelTier?: ModelTier | null;
    modelPolicy?: ModelRoutingPolicy | null;
    models?: Partial<Record<HostIde, IdeModelOverride | null>>;
  };
}): Promise<{
  ok: boolean;
  routing?: ModelIndexView["routing"];
  compileResult?: unknown;
}> {
  if (mcpTransport) {
    throw new Error(
      "Routing updates are read-only in MCP App mode. Run `agent-studio models set-policy` or `set-role`."
    );
  }
  return fetchJson("/api/team/routing", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export class MethodologyConflictError extends Error {
  public readonly status = 409;
  public readonly errorCode = "CUSTOM_RULES_OVERWRITE_REQUIRED" as const;
  public readonly conflicts: string[];

  constructor(message: string, conflicts: string[]) {
    super(
      message ||
        "Customized architecture or process rules would be overwritten by this preset."
    );
    this.name = "MethodologyConflictError";
    this.conflicts = Array.isArray(conflicts) ? [...conflicts] : [];
  }
}

export function isMethodologyConflictError(
  err: unknown
): err is MethodologyConflictError {
  if (err instanceof MethodologyConflictError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  return (
    rec.errorCode === "CUSTOM_RULES_OVERWRITE_REQUIRED" &&
    Array.isArray(rec.conflicts)
  );
}

export async function getTeamMethodology(
  opts: {
    project?: string;
    workspace?: string;
    embed?: boolean;
  } = {}
): Promise<TeamMethodologyResponse> {
  if (mcpTransport) {
    const team = await fetchTeam({
      project: opts.project,
      workspace: opts.workspace,
    });
    const emptyAppMap = {
      configPresent: false,
      configPath: "appmap.yml",
      goldTracesPresent: false,
      goldTracesDir: "gold_traces",
      skillsInstalled: [],
      missingSkills: ["appmap-review", "appmap-analyze", "appmap-diagram"] as const,
      skillLocations: {},
    };
    return {
      ok: true,
      projectId: team.project.id || opts.project || null,
      projectRoot: team.project.root || opts.workspace || "",
      workspaceRoot: team.project.root || opts.workspace || "",
      configured: team.hasManifest,
      architecture: team.architecture ?? null,
      process: team.process ?? null,
      presets: {
        architecture: [],
        process: [],
      },
      fitness: {
        stack: "generic",
        recommendations: [],
      },
      appmap: {
        ...emptyAppMap,
        missingSkills: [...emptyAppMap.missingSkills],
      },
      companions: {
        catalog: [],
        configured: team.architecture?.companions ?? {},
        contextTax: {
          enabledIds: [],
          enabledMcpIds: [],
          enabledMcpCount: 0,
          totalEstTokens: 0,
          level: "green",
          warnings: [],
        },
      },
      glossaryStatus: {
        enabled: Boolean(team.architecture?.glossary?.enabled),
        path: team.architecture?.glossary?.path ?? "docs/GLOSSARY.md",
        exists: false,
        bytes: 0,
        maxBytes: team.architecture?.glossary?.maxBytes ?? 4096,
        status: team.architecture?.glossary?.enabled ? "missing" : "disabled",
        warnings: [],
      },
      builtinLayerScan: null,
      builtinLayerScanError: null,
      recommendations: {
        stack: "generic",
        fitness: [],
        appmap: {
          ...emptyAppMap,
          missingSkills: [...emptyAppMap.missingSkills],
        },
      },
      callChainValidation: {
        ok: true,
        enabled: Boolean(team.architecture?.callChainValidation),
        issues: [],
      },
      compiledPreview: {
        markdown: "",
        chars: 0,
        estTokens: 0,
        maxChars: 1800,
      },
    };
  }
  return fetchJson<TeamMethodologyResponse>(
    `/api/team/methodology${qs({
      project: opts.project || undefined,
      workspace: opts.workspace || undefined,
      embed: opts.embed ? "1" : undefined,
    })}`
  );
}

export async function patchTeamMethodology(
  payload: PatchTeamMethodologyRequest,
  opts: {
    project?: string;
    workspace?: string;
    embed?: boolean;
  } = {}
): Promise<PatchTeamMethodologyResponse> {
  if (mcpTransport) {
    throw new Error(
      "Methodology updates are read-only in MCP App mode. Run `agent-studio methodology apply-preset` or `set` in terminal."
    );
  }
  const body: PatchTeamMethodologyRequest = {
    ...payload,
    ...(payload.project === undefined && opts.project
      ? { project: opts.project }
      : {}),
    ...(payload.workspace === undefined && opts.workspace
      ? { workspace: opts.workspace }
      : {}),
  };
  const url = `/api/team/methodology${qs({
    embed: opts.embed ? "1" : undefined,
  })}`;
  const { status, data } = await fetchJsonAllowStatuses<
    PatchTeamMethodologyResponse | MethodologyConflictResponse
  >(url, [409], {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (
    status === 409 ||
    (data as MethodologyConflictResponse).errorCode ===
      "CUSTOM_RULES_OVERWRITE_REQUIRED"
  ) {
    const conflictData = data as MethodologyConflictResponse;
    throw new MethodologyConflictError(
      conflictData.error || "Customized rules require confirmation to overwrite.",
      Array.isArray(conflictData.conflicts) ? conflictData.conflicts : []
    );
  }
  return data as PatchTeamMethodologyResponse;
}

export class FitnessConfigOverwriteError extends Error {
  public readonly status = 409;
  public readonly errorCode = "FITNESS_CONFIG_OVERWRITE_REQUIRED" as const;
  public readonly path: string;
  public readonly reason: string;

  constructor(message: string, targetPath: string, reason: string) {
    super(
      message ||
        `Fitness config "${targetPath || "target"}" requires explicit overwrite confirmation.`
    );
    this.name = "FitnessConfigOverwriteError";
    this.path = targetPath || "";
    this.reason = reason || "";
  }
}

export function isFitnessConfigOverwriteError(
  err: unknown
): err is FitnessConfigOverwriteError {
  if (err instanceof FitnessConfigOverwriteError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  return (
    rec.errorCode === "FITNESS_CONFIG_OVERWRITE_REQUIRED" &&
    typeof rec.path === "string"
  );
}

export async function generateFitnessConfig(
  payload: {
    project?: string;
    workspace?: string;
    format?: FitnessCodegenFormatInput;
    outPath?: string;
    dryRun?: boolean;
    force?: boolean;
    confirmOverwrite?: boolean;
  },
  opts: {
    project?: string;
    workspace?: string;
    embed?: boolean;
  } = {}
): Promise<WriteFitnessConfigResult> {
  if (mcpTransport) {
    throw new Error(
      "Boundary linter config generation is read-only in MCP App mode. Run `agent-studio methodology generate-fitness` in terminal."
    );
  }
  const body = {
    ...payload,
    ...(payload.project === undefined && opts.project
      ? { project: opts.project }
      : {}),
    ...(payload.workspace === undefined && opts.workspace
      ? { workspace: opts.workspace }
      : {}),
  };
  const url = `/api/team/methodology/generate-fitness${qs({
    embed: opts.embed ? "1" : undefined,
  })}`;
  const { status, data } = await fetchJsonAllowStatuses<
    WriteFitnessConfigResult | FitnessConfigOverwriteErrorResponse
  >(url, [409], {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (
    status === 409 ||
    (data as FitnessConfigOverwriteErrorResponse).errorCode ===
      "FITNESS_CONFIG_OVERWRITE_REQUIRED"
  ) {
    const errData = data as FitnessConfigOverwriteErrorResponse;
    throw new FitnessConfigOverwriteError(
      errData.error ||
        `Existing file "${errData.path}" would be overwritten.`,
      errData.path || "",
      errData.reason || "Existing unmanaged or modified file"
    );
  }
  return data as WriteFitnessConfigResult;
}

export async function runLayerScan(
  payload: {
    project?: string;
    workspace?: string;
    baselineFile?: string;
    writeBaseline?: boolean;
    mode?: FitnessMode;
  } = {},
  opts: {
    project?: string;
    workspace?: string;
    embed?: boolean;
  } = {}
): Promise<{
  ok: boolean;
  scan: LayerScanReport;
  baselineWritten?: {
    baselineFile: string;
    baselinePath: string;
    absPath: string;
    count: number;
  };
}> {
  if (mcpTransport) {
    if (payload.writeBaseline) {
      throw new Error(
        "Writing layer scan baselines is read-only in MCP App mode. Run `agent-studio methodology scan-layers --write-baseline` in terminal."
      );
    }
    throw new Error(
      "On-demand layer scan requires HTTP Studio or CLI (`agent-studio methodology scan-layers`)."
    );
  }
  const body = {
    ...payload,
    ...(payload.project === undefined && opts.project
      ? { project: opts.project }
      : {}),
    ...(payload.workspace === undefined && opts.workspace
      ? { workspace: opts.workspace }
      : {}),
  };
  return fetchJson(
    `/api/team/methodology/scan-layers${qs({
      embed: opts.embed ? "1" : undefined,
    })}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
}

export async function scaffoldGlossary(
  payload: {
    project?: string;
    workspace?: string;
    force?: boolean;
    path?: string;
  } = {},
  opts: {
    project?: string;
    workspace?: string;
    embed?: boolean;
  } = {}
): Promise<{
  ok: boolean;
  result: GlossaryScaffoldResult;
  glossaryStatus: GlossaryStatus;
}> {
  if (mcpTransport) {
    throw new Error(
      "Glossary scaffolding is read-only in MCP App mode. Run `agent-studio methodology set --glossary-enabled true --scaffold-glossary` in terminal."
    );
  }
  const body = {
    ...payload,
    ...(payload.project === undefined && opts.project
      ? { project: opts.project }
      : {}),
    ...(payload.workspace === undefined && opts.workspace
      ? { workspace: opts.workspace }
      : {}),
  };
  return fetchJson(
    `/api/team/methodology/scaffold-glossary${qs({
      embed: opts.embed ? "1" : undefined,
    })}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
}

function inferMigrationWarningIde(text: string): IdeSource | undefined {
  const low = text.toLowerCase();
  if (
    low.includes("copilot") ||
    low.includes(".vscode/mcp.json") ||
    low.includes(".github/") ||
    low.includes("vscodeuserdir") ||
    low.includes("pascalcase") ||
    low.includes("learn.prompt.md") ||
    low.includes("$copilot_home") ||
    low.includes(".copilot")
  ) {
    return "copilot-vscode";
  }
  if (
    low.includes("claude-code") ||
    low.includes("claude code") ||
    low.includes(".claude/") ||
    low.includes("claude.md")
  ) {
    return "claude-code";
  }
  if (
    low.includes("antigravity") ||
    low.includes(".agents/plugins") ||
    low.includes(".gemini/")
  ) {
    return "antigravity";
  }
  return undefined;
}

function normalizeDoctorMigrationWarnings(
  rawWarnings: unknown
): DoctorMigrationWarning[] | undefined {
  if (!Array.isArray(rawWarnings)) return undefined;
  const out: DoctorMigrationWarning[] = [];
  for (const item of rawWarnings) {
    if (typeof item === "string") {
      const msg = item.trim();
      if (!msg) continue;
      const ide = inferMigrationWarningIde(msg);
      out.push({
        severity: "warn",
        ...(ide ? { ide } : {}),
        message: msg,
      });
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const rawMsg =
        typeof rec.message === "string"
          ? rec.message
          : typeof rec.detail === "string"
            ? rec.detail
            : typeof rec.summary === "string"
              ? rec.summary
              : typeof rec.warning === "string"
                ? rec.warning
                : typeof rec.text === "string"
                  ? rec.text
                  : "";
      const message = rawMsg.trim();
      if (!message) continue;
      const sev =
        rec.severity === "error" || rec.severity === "info" || rec.severity === "warn"
          ? rec.severity
          : "warn";
      const pathVal =
        typeof rec.path === "string" && rec.path.trim()
          ? rec.path.trim()
          : typeof rec.file === "string" && rec.file.trim()
            ? rec.file.trim()
            : undefined;
      const fixVal =
        typeof rec.fixHint === "string" && rec.fixHint.trim()
          ? rec.fixHint.trim()
          : typeof rec.fix === "string" && rec.fix.trim()
            ? rec.fix.trim()
            : undefined;
      const explicitIde =
        typeof rec.ide === "string" && rec.ide.trim() ? rec.ide.trim() : undefined;
      const inferredIde = explicitIde ?? inferMigrationWarningIde(`${pathVal ?? ""} ${message}`);
      out.push({
        ...(typeof rec.id === "string" && rec.id.trim() ? { id: rec.id.trim() } : {}),
        ...(inferredIde ? { ide: inferredIde } : {}),
        severity: sev,
        ...(pathVal ? { path: pathVal } : {}),
        ...(typeof rec.title === "string" && rec.title.trim() ? { title: rec.title.trim() } : {}),
        message,
        ...(fixVal ? { fixHint: fixVal } : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

export async function fetchDoctor(
  project?: string,
  workspace?: string
): Promise<DoctorApiResponse> {
  const raw = mcpTransport
    ? await callMcpToolJson<Record<string, unknown>>("app_get_doctor", {
        project: mcpProjectArg(project),
        workspace,
      })
    : await fetchJson<Record<string, unknown>>(
        `/api/doctor${qs({
          project: project || undefined,
          workspace: workspace || undefined,
        })}`
      );

  const workspaceStatus = normalizeWorkspaceSetupStatus(raw.workspaceStatus);

  const gitignore = normalizeDoctorGitignoreReport(raw.gitignore);

  // If server already returns canonical DoctorApiResponse with ides[] array, preserve it
  if (Array.isArray(raw.ides) && !raw.doctor) {
    const { gitignore: _ignoredGitignore, ...out } = raw as unknown as DoctorApiResponse;
    const mi = normalizeModelIndexHealth(raw.modelIndex);
    const migrationWarnings = normalizeDoctorMigrationWarnings(raw.migrationWarnings);
    return {
      ...out,
      ...(mi ? { modelIndex: mi } : {}),
      ...(migrationWarnings ? { migrationWarnings } : {}),
      ...(gitignore ? { gitignore } : {}),
      ...(workspaceStatus ? { workspaceStatus } : {}),
    };
  }

  const doc = asRecord(raw.doctor);
  const hasDoc = Object.keys(doc).length > 0;

  // Live passive adapter health array from `aggregator.getAdaptersHealth()`
  const liveAdapterMap = new Map<string, Record<string, unknown>>();
  if (Array.isArray(raw.adapters)) {
    for (const a of raw.adapters) {
      const rec = asRecord(a);
      if (typeof rec.ide === "string") liveAdapterMap.set(rec.ide, rec);
    }
  }

  const docIdes = asRecord(doc.ides);
  const docAdapters = asRecord(doc.adapters);
  const docDrift = asRecord(doc.drift);
  const rawDriftEntries = Array.isArray(docDrift.entries) ? docDrift.entries : [];
  const docMcp = asRecord(doc.mcpStatus);
  const docMcpConfigs = asRecord(docMcp.configs);
  const docHooks = asRecord(doc.hooksStatus);
  const docHookConfigs = asRecord(docHooks.configs);
  const docNode = asRecord(doc.nodeVersion);

  const driftFiles = rawDriftEntries.map((entry) => {
    const e = asRecord(entry);
    return {
      file:
        typeof e.path === "string"
          ? e.path
          : typeof e.file === "string"
            ? e.file
            : "unknown",
      status: typeof e.status === "string" ? e.status : "drifted",
      ide: typeof e.ide === "string" ? e.ide : undefined,
      reason: typeof e.reason === "string" ? e.reason : undefined,
    };
  });

  const ides: IdeHealthCard[] = KNOWN_IDES.map(({ id, name }) => {
    const presence = asRecord(docIdes[id]);
    const compAdapter = asRecord(docAdapters[id]);
    const liveAdapter = liveAdapterMap.get(id) ?? {};
    const mcpCfg = asRecord(docMcpConfigs[id]);
    const hookCfg = asRecord(docHookConfigs[id]);

    const ideDrifts = driftFiles
      .filter((d) => d.ide === id)
      .map((d) => d.file);

    const liveStatus = mapTelemetryAdapterStatus(liveAdapter.status);
    const detected =
      typeof presence.installed === "boolean"
        ? presence.installed
        : liveStatus === "pass" ||
          (typeof liveAdapter.sessionsFound === "number" &&
            liveAdapter.sessionsFound > 0);

    const enabled =
      typeof compAdapter.enabled === "boolean" ? compAdapter.enabled : undefined;

    let adapterStatus: CheckStatus = liveStatus;
    if (hasDoc && typeof compAdapter.ok === "boolean") {
      if (!compAdapter.ok) adapterStatus = "warn";
      else if (liveStatus === "fail") {
        adapterStatus = detected ? "warn" : "unknown";
      } else {
        adapterStatus = "pass";
      }
    }

    const telemetryPath =
      typeof presence.telemetryDir === "string"
        ? presence.telemetryDir
        : typeof liveAdapter.rootDir === "string"
          ? liveAdapter.rootDir
          : undefined;

    const telemetryReachable =
      typeof presence.telemetryDirExists === "boolean"
        ? presence.telemetryDirExists
        : liveStatus === "pass";

    return {
      ide: id,
      name,
      detected,
      enabled,
      adapterStatus,
      configDrift: ideDrifts,
      mcpConfigured: Boolean(mcpCfg.configured),
      hooksConfigured:
        id === "antigravity" ? false : Boolean(hookCfg.configured),
      telemetryPath,
      telemetryReachable,
      sessionCount:
        typeof liveAdapter.sessionsFound === "number"
          ? liveAdapter.sessionsFound
          : undefined,
      fileCount:
        typeof compAdapter.fileCount === "number"
          ? compAdapter.fileCount
          : undefined,
      details:
        typeof liveAdapter.message === "string"
          ? liveAdapter.message
          : undefined,
    };
  });

  const checks: DoctorCheckItem[] = [];

  // Node runtime check
  const nodeCurrent =
    typeof docNode.current === "string"
      ? `v${docNode.current.replace(/^v/, "")}`
      : typeof raw.nodeVersion === "string"
        ? raw.nodeVersion
        : undefined;
  if (nodeCurrent) {
    const nodeOk = typeof docNode.ok === "boolean" ? docNode.ok : true;
    checks.push({
      id: "node-version",
      label: "Node.js Runtime",
      status: nodeOk ? "pass" : "fail",
      detail: `${nodeCurrent} (required ${typeof docNode.required === "string" ? docNode.required : ">=20.0.0"})`,
    });
  }

  // team.yaml manifest check
  const teamYamlValid =
    typeof doc.manifestValid === "boolean"
      ? doc.manifestValid
      : typeof raw.teamYamlValid === "boolean"
        ? raw.teamYamlValid
        : false;
  if (hasDoc) {
    checks.push({
      id: "team-manifest",
      label: "Canonical Manifest (.agent-team/team.yaml)",
      status: teamYamlValid ? "pass" : "warn",
      detail: teamYamlValid
        ? `Valid manifest for project ${typeof doc.projectId === "string" ? doc.projectId : "(workspace)"}`
        : typeof doc.manifestError === "string"
          ? doc.manifestError
          : "Manifest not initialized yet",
      fixHint: teamYamlValid ? undefined : "agent-studio init",
    });

    // Drift summary check
    const driftOk = docDrift.ok === true;
    const checkedCount =
      typeof docDrift.checkedCount === "number" ? docDrift.checkedCount : 0;
    checks.push({
      id: "adapter-drift",
      label: "Compiled IDE Adapter Drift",
      status: driftOk ? "pass" : "warn",
      detail: driftOk
        ? `${checkedCount} generated file(s) in sync`
        : `${driftFiles.length} file(s) drifted from .agent-team/`,
      fixHint: driftOk ? undefined : "agent-studio sync",
    });

    // MCP config check
    const mcpOk = docMcp.ok === true;
    checks.push({
      id: "mcp-wiring",
      label: "MCP Server Configuration",
      status: mcpOk ? "pass" : "warn",
      detail: mcpOk
        ? "agent-studio MCP configured for all enabled IDE targets"
        : "One or more enabled IDEs are missing agent-studio MCP entries",
      fixHint: mcpOk ? undefined : "agent-studio sync",
    });

    // IDE Hooks check
    const hooksOk = docHooks.ok === true;
    checks.push({
      id: "ide-hooks",
      label: "Telemetry & Guardrail Hooks",
      status: hooksOk ? "pass" : "warn",
      detail: hooksOk
        ? "Claude Code & VS Code hooks registered"
        : "Missing hook events for one or more enabled IDEs",
      fixHint: hooksOk ? undefined : "agent-studio sync",
    });
  }

  // Passive telemetry adapter checks
  for (const [ideId, adapter] of liveAdapterMap.entries()) {
    const st = mapTelemetryAdapterStatus(adapter.status);
    const count = typeof adapter.sessionsFound === "number" ? adapter.sessionsFound : 0;
    const rootDir = typeof adapter.rootDir === "string" ? adapter.rootDir : "";
    checks.push({
      id: `telemetry-${ideId}`,
      label: `Passive Adapter (${ideId})`,
      status: st,
      detail:
        typeof adapter.message === "string" && adapter.message
          ? `${adapter.message} (${count} sessions)`
          : `${count} session(s) discovered in ${rootDir || "default path"}`,
    });
  }

  const migrationWarnings = normalizeDoctorMigrationWarnings(
    doc.migrationWarnings ?? raw.migrationWarnings
  );
  const resolvedGitignore = normalizeDoctorGitignoreReport(
    doc.gitignore ?? raw.gitignore
  );

  return {
    ok: hasDoc ? Boolean(doc.ok) : Boolean(raw.ok),
    project:
      typeof doc.projectId === "string"
        ? doc.projectId
        : typeof raw.project === "string"
          ? raw.project
          : project,
    nodeVersion: nodeCurrent,
    teamYamlValid,
    ides,
    checks,
    guardrails: {
      orchestratorReadOnly: teamYamlValid,
      qaGateRequired: true,
      blockDirectBoardEdits: hasDoc ? docHooks.ok === true : true,
    },
    driftFiles,
    ...(migrationWarnings ? { migrationWarnings } : {}),
    modelIndex: normalizeModelIndexHealth(doc.modelIndex ?? raw.modelIndex),
    ...(resolvedGitignore ? { gitignore: resolvedGitignore } : {}),
    ...(workspaceStatus ? { workspaceStatus } : {}),
    timestamp:
      typeof raw.timestamp === "string"
        ? raw.timestamp
        : new Date().toISOString(),
  };
}

function normalizeDoctorGitignoreReport(raw: unknown): DoctorGitignoreReport | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (
    !Array.isArray(r.entries) ||
    !r.git ||
    typeof r.git !== "object" ||
    Array.isArray(r.git) ||
    !r.targets ||
    typeof r.targets !== "object" ||
    Array.isArray(r.targets)
  ) {
    return undefined;
  }
  return raw as DoctorGitignoreReport;
}

function normalizeDoctorGitignorePreview(raw: unknown): DoctorGitignorePreview | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.entries) || typeof r.planHash !== "string") {
    return undefined;
  }
  return raw as DoctorGitignorePreview;
}

export async function previewDoctorGitignore(payload: {
  workspace?: string;
  project?: string;
  target?: DoctorGitignoreTarget;
  patterns?: string[];
  includeDocs?: boolean;
  includeShared?: boolean;
}): Promise<DoctorGitignorePreview> {
  if (mcpTransport) {
    throw new Error(
      "Interactive .gitignore preview requires the Web Studio or CLI (`npx agent-studio doctor --gitignore --dry-run`)."
    );
  }
  const { status: httpStatus, data } = await fetchJsonAllowStatuses<Record<string, unknown>>(
    "/api/doctor/gitignore/preview",
    [400, 403],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  if (httpStatus >= 400 || data.ok === false) {
    const errText =
      typeof data.error === "string" && data.error.trim()
        ? data.error.trim()
        : `Failed to preview .gitignore rules (HTTP ${httpStatus}).`;
    throw new Error(errText);
  }
  const preview = normalizeDoctorGitignorePreview(data.preview ?? data);
  if (!preview) {
    throw new Error("Server returned an invalid .gitignore preview.");
  }
  return preview;
}

async function mutateDoctorGitignore<TResult>(
  endpoint: "/api/doctor/gitignore/apply" | "/api/doctor/gitignore/remove",
  payload: Record<string, unknown>,
  fallbackLabel: string
): Promise<{
  ok: boolean;
  result?: TResult;
  report?: DoctorGitignoreReport;
  preview?: DoctorGitignorePreview;
  errorCode?: string;
  error?: string;
}> {
  const { status: httpStatus, data } = await fetchJsonAllowStatuses<Record<string, unknown>>(
    endpoint,
    [400, 403, 409],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );

  const errorCode = typeof data.errorCode === "string" ? data.errorCode : undefined;
  const preview = normalizeDoctorGitignorePreview(data.preview);
  const report = normalizeDoctorGitignoreReport(data.report);

  if (httpStatus === 409 || errorCode === "PLAN_STALE") {
    return {
      ok: false,
      errorCode: "PLAN_STALE",
      preview,
      report,
      error:
        typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : "Workspace artifacts or ignore target changed since preview was generated. Review the refreshed preview and retry.",
    };
  }

  if (httpStatus >= 400 || data.ok === false) {
    return {
      ok: false,
      errorCode,
      preview,
      report,
      error:
        typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : `${fallbackLabel} failed (HTTP ${httpStatus}).`,
    };
  }

  return {
    ok: true,
    result: data.result as TResult | undefined,
    report,
    preview,
  };
}

export async function applyDoctorGitignore(payload: {
  workspace?: string;
  project?: string;
  target?: DoctorGitignoreTarget;
  patterns: string[];
  expectedPlanHash?: string;
}): Promise<DoctorGitignoreApplyResponse> {
  if (mcpTransport) {
    return {
      ok: false,
      error:
        "Applying .gitignore rules is disabled in MCP App mode. Run `npx agent-studio doctor --gitignore` in your terminal.",
    };
  }
  return mutateDoctorGitignore<DoctorGitignoreApplyResult>(
    "/api/doctor/gitignore/apply",
    payload,
    "Applying .gitignore rules"
  );
}

export async function removeDoctorGitignore(payload: {
  workspace?: string;
  project?: string;
  target?: DoctorGitignoreTarget;
  expectedPlanHash?: string;
}): Promise<DoctorGitignoreRemoveResponse> {
  if (mcpTransport) {
    return {
      ok: false,
      error:
        "Removing managed .gitignore blocks is disabled in MCP App mode. Run `npx agent-studio doctor --gitignore --remove` in your terminal.",
    };
  }
  return mutateDoctorGitignore<DoctorGitignoreRemoveResult>(
    "/api/doctor/gitignore/remove",
    payload,
    "Removing managed .gitignore block"
  );
}

/* ---------- Workspace Setup Guard & Safe Uninstall APIs (S1-100, S1-101) ---------- */

export async function fetchWorkspaceStatus(opts: {
  project?: string;
  workspace?: string;
} = {}): Promise<WorkspaceSetupStatus> {
  const raw = mcpTransport
    ? await callMcpToolAllowStructuredError<Record<string, unknown>>(
        "app_get_workspace_status",
        {
          project: mcpProjectArg(opts.project),
          workspace: opts.workspace,
        }
      )
    : (
        await fetchJsonAllowStatuses<Record<string, unknown>>(
          `/api/workspace/status${qs({
            project: opts.project || undefined,
            workspace: opts.workspace || undefined,
          })}`,
          [404]
        )
      ).data;

  const normalized = normalizeWorkspaceSetupStatus(raw.status ?? raw.workspaceStatus ?? raw);
  if (normalized) return normalized;

  return {
    state: "unconfigured",
    configured: false,
    boardAvailable: false,
    workspaceRoot: opts.workspace ?? "",
    matchedRoot: null,
    hasAgentTeamDir: false,
    hasTeamYaml: false,
    teamYamlValid: false,
    hasBoardFile: false,
    boardPath: "pipeline/board.json",
    isRegistered: false,
    projectId: null,
    projectTitle: null,
    targets: [],
    recommendedIdes: ["antigravity", "claude-code", "copilot-vscode"],
    initCommand: "npx agent-studio init",
    nextSteps: [
      "Run `npx agent-studio init` inside this workspace.",
      "Verify setup with `npx agent-studio doctor`.",
    ],
    friendlyMessage: "Workspace is not yet set up for Agent Studio.",
  };
}

export async function initWorkspace(
  payload: WorkspaceInitRequest
): Promise<WorkspaceInitResponse> {
  if (mcpTransport) {
    throw new Error(
      "Workspace initialization cannot run directly over the MCP App bridge. Run `npx agent-studio init` in your terminal or ask the team-setup agent."
    );
  }
  const { status: httpStatus, data } = await fetchJsonAllowStatuses<Record<string, unknown>>(
    "/api/workspace/init",
    [400, 403, 404, 409],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  const wsStatus = normalizeWorkspaceSetupStatus(data.status ?? data.workspaceStatus);
  if (httpStatus >= 400 || data.ok === false) {
    const errText =
      typeof data.error === "string" && data.error.trim()
        ? data.error.trim()
        : `Workspace initialization failed (HTTP ${httpStatus}).`;
    throw new Error(errText);
  }
  if (!wsStatus) {
    throw new Error("Workspace initialized, but server did not return workspace status.");
  }
  return {
    ok: true,
    status: wsStatus,
    result: data.result,
  };
}

export async function previewWorkspaceUninstall(payload: {
  workspace?: string;
  project?: string;
  scope?: UninstallScope;
  boardHandling?: BoardUninstallHandling;
  preserveModified?: boolean;
}): Promise<UninstallPlan> {
  if (mcpTransport) {
    throw new Error(
      "Interactive uninstall preview requires the Web Studio or CLI (`npx agent-studio uninstall --dry-run`)."
    );
  }
  const { status: httpStatus, data } = await fetchJsonAllowStatuses<Record<string, unknown>>(
    "/api/workspace/uninstall/preview",
    [400, 403, 404],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  if (httpStatus >= 400 || data.ok === false) {
    const errText =
      typeof data.error === "string" && data.error.trim()
        ? data.error.trim()
        : `Failed to preview uninstall plan (HTTP ${httpStatus}).`;
    throw new Error(errText);
  }
  const plan = (data.plan ?? data) as unknown as UninstallPlan;
  if (!plan || !Array.isArray(plan.items)) {
    throw new Error("Server returned an invalid uninstall preview plan.");
  }
  return plan;
}

export async function executeWorkspaceUninstall(payload: {
  workspace?: string;
  project?: string;
  scope?: UninstallScope;
  boardHandling?: BoardUninstallHandling;
  preserveModified?: boolean;
  confirm: true;
  planHash: string;
}): Promise<UninstallExecuteResponse> {
  if (mcpTransport) {
    throw new Error(
      "Uninstall execution is disabled in MCP App mode. Run `npx agent-studio uninstall` in your terminal."
    );
  }
  const { status: httpStatus, data } = await fetchJsonAllowStatuses<Record<string, unknown>>(
    "/api/workspace/uninstall",
    [400, 403, 404, 409],
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );

  const errorCode = typeof data.errorCode === "string" ? data.errorCode : undefined;
  const workspaceStatus = normalizeWorkspaceSetupStatus(
    data.workspaceStatus ?? data.status
  );
  const plan =
    data.plan && typeof data.plan === "object"
      ? (data.plan as UninstallPlan)
      : undefined;

  if (httpStatus === 409 || errorCode === "PLAN_STALE") {
    return {
      ok: false,
      errorCode: "PLAN_STALE",
      plan,
      workspaceStatus,
      error:
        typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : "Workspace files changed since the preview was generated. Review the refreshed plan and re-confirm.",
    };
  }

  if (httpStatus >= 400 || data.ok === false) {
    return {
      ok: false,
      errorCode,
      plan,
      workspaceStatus,
      error:
        typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : `Uninstall failed (HTTP ${httpStatus}).`,
    };
  }

  return {
    ok: true,
    result: data.result as UninstallExecuteResponse["result"],
    workspaceStatus,
    plan,
  };
}

export async function postDoctorTestEvent(payload: {
  project?: string;
  ide?: IdeSource;
  summary?: string;
}): Promise<{
  ok: boolean;
  accepted?: number;
  deduped?: number;
  eventId?: string;
  message?: string;
}> {
  const raw = mcpTransport
    ? await callMcpToolJson<Record<string, unknown>>("app_send_test_event", {
        ide: payload.ide ?? "antigravity",
        project: mcpProjectArg(payload.project),
        summary: payload.summary ?? "Doctor live telemetry test event",
      })
    : await fetchJson<Record<string, unknown>>("/api/doctor/test-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...payload,
          project: payload.project || undefined,
        }),
      });
  const ev = asRecord(raw.event);
  const eventId =
    typeof ev.id === "string"
      ? ev.id
      : typeof raw.eventId === "string"
        ? raw.eventId
        : undefined;
  return {
    ok: raw.ok !== false,
    accepted: typeof raw.accepted === "number" ? raw.accepted : undefined,
    deduped: typeof raw.deduped === "number" ? raw.deduped : undefined,
    eventId,
    message: typeof raw.message === "string" ? raw.message : undefined,
  };
}

/* ---------- In-App GitHub Feedback API & Bridges (S1-57) ---------- */

function createFeedbackRequestId(): string {
  return `fb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function requestExtensionFeedbackBridge<T extends Record<string, unknown>>(
  requestType: string,
  responseType: string,
  extraPayload: Record<string, unknown>,
  timeoutMs: number
): Promise<T | null> {
  if (typeof window === "undefined" || window.parent === window) {
    return Promise.resolve(null);
  }
  const requestId = createFeedbackRequestId();
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timer);
    };
    const onMessage = (event: MessageEvent) => {
      if (!isTrustedParentMessage(event)) return;
      const data = asRecord(event.data);
      if (data.type !== responseType || data.requestId !== requestId) return;
      if (settled) return;
      settled = true;
      cleanup();
      resolve(data as T);
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, timeoutMs);

    window.addEventListener("message", onMessage);
    postMessageToHostParent({
      type: requestType,
      requestId,
      ...extraPayload,
    });
  });
}

export async function fetchFeedbackStatus(
  embedMode: boolean
): Promise<FeedbackStatusResponse> {
  const lockedRepo = `${FEEDBACK_GITHUB_OWNER}/${FEEDBACK_GITHUB_REPO}`;
  const defaultOffline: FeedbackStatusResponse = {
    ok: true,
    repo: lockedRepo,
    directAvailable: false,
    method: "none",
    newIssueUrl: FEEDBACK_NEW_ISSUE_URL,
  };

  if (mcpTransport) {
    return defaultOffline;
  }

  if (embedMode && typeof window !== "undefined" && window.parent !== window) {
    const bridge = await requestExtensionFeedbackBridge<{
      githubAuthAvailable?: boolean;
      accountLabel?: string;
    }>("agentStudio:feedbackStatusRequest", "agentStudio:feedbackStatus", {}, 1500);

    if (bridge && bridge.githubAuthAvailable === true) {
      return {
        ok: true,
        repo: lockedRepo,
        directAvailable: true,
        method: "vscode-github",
        accountLabel:
          typeof bridge.accountLabel === "string" ? bridge.accountLabel : undefined,
        newIssueUrl: FEEDBACK_NEW_ISSUE_URL,
      };
    }
  }

  try {
    const raw = await fetchJson<Record<string, unknown>>("/api/feedback/status");
    const methodRaw = raw.method;
    const method: FeedbackStatusResponse["method"] =
      methodRaw === "github-token" || methodRaw === "gh-cli"
        ? methodRaw
        : "none";
    const directAvailable = Boolean(raw.directAvailable) && method !== "none";
    return {
      ok: raw.ok !== false,
      repo: lockedRepo,
      directAvailable,
      method,
      newIssueUrl: FEEDBACK_NEW_ISSUE_URL,
      appVersion: typeof raw.appVersion === "string" ? raw.appVersion : undefined,
    };
  } catch {
    return defaultOffline;
  }
}

export async function submitFeedbackIssue(
  payload: FeedbackSubmissionPayload,
  opts: {
    embedMode: boolean;
    preferredMethod?: FeedbackStatusResponse["method"];
  }
): Promise<FeedbackSubmitResult> {
  const sanitized: FeedbackSubmissionPayload = {
    category: payload.category,
    title: payload.title.trim().slice(0, 200),
    description: payload.description.trim().slice(0, 4000),
    includeDiagnostics: Boolean(payload.includeDiagnostics),
    diagnostics: payload.includeDiagnostics
      ? sanitizeClientDiagnostics(payload.diagnostics)
      : undefined,
  };
  const clientFallback = buildPrefilledIssueUrl(sanitized).url;

  if (mcpTransport) {
    return {
      ok: false,
      mode: "fallback",
      prefillUrl: clientFallback,
      reason: "Direct API submission is unavailable in MCP App mode.",
    };
  }

  if (
    opts.embedMode &&
    opts.preferredMethod === "vscode-github" &&
    typeof window !== "undefined" &&
    window.parent !== window
  ) {
    const bridge = await requestExtensionFeedbackBridge<{
      ok?: boolean;
      mode?: string;
      issueUrl?: string;
      issueNumber?: number;
      fallbackUrl?: string;
      reason?: string;
    }>(
      "agentStudio:submitFeedback",
      "agentStudio:submitFeedbackResult",
      { payload: sanitized },
      25_000
    );

    if (!bridge) {
      return {
        ok: false,
        mode: "fallback",
        prefillUrl: clientFallback,
        reason: "Extension host feedback bridge did not respond in time.",
      };
    }

    if (
      bridge.ok === true &&
      bridge.mode === "created" &&
      typeof bridge.issueUrl === "string" &&
      isAllowedFeedbackIssueUrl(bridge.issueUrl)
    ) {
      return {
        ok: true,
        mode: "created",
        issueUrl: bridge.issueUrl,
        issueNumber:
          typeof bridge.issueNumber === "number" ? bridge.issueNumber : undefined,
      };
    }

    const safeFallback =
      typeof bridge.fallbackUrl === "string" &&
      isAllowedFeedbackNewIssueUrl(bridge.fallbackUrl)
        ? bridge.fallbackUrl
        : clientFallback;

    return {
      ok: false,
      mode: "fallback",
      prefillUrl: safeFallback,
      reason:
        typeof bridge.reason === "string" && bridge.reason
          ? bridge.reason
          : "GitHub sign-in was cancelled or unavailable.",
    };
  }

  try {
    const raw = await fetchJson<Record<string, unknown>>("/api/feedback/github-issue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sanitized),
    });

    if (
      raw.mode === "created" &&
      typeof raw.issueUrl === "string" &&
      isAllowedFeedbackIssueUrl(raw.issueUrl)
    ) {
      return {
        ok: true,
        mode: "created",
        issueUrl: raw.issueUrl,
        issueNumber:
          typeof raw.issueNumber === "number" ? raw.issueNumber : undefined,
      };
    }

    const safeFallback =
      typeof raw.prefillUrl === "string" && isAllowedFeedbackNewIssueUrl(raw.prefillUrl)
        ? raw.prefillUrl
        : clientFallback;

    return {
      ok: false,
      mode: "fallback",
      prefillUrl: safeFallback,
      reason:
        typeof raw.reason === "string" && raw.reason
          ? raw.reason
          : "Direct submission unavailable; use the pre-filled GitHub link.",
    };
  } catch (err) {
    return {
      ok: false,
      mode: "fallback",
      prefillUrl: clientFallback,
      reason:
        err instanceof Error
          ? err.message
          : "Unable to submit directly to GitHub Issues.",
    };
  }
}

export async function openFeedbackExternalUrl(
  rawUrl: string,
  embedMode: boolean
): Promise<boolean> {
  if (!isAllowedFeedbackNewIssueUrl(rawUrl) && !isAllowedFeedbackIssueUrl(rawUrl)) {
    return false;
  }

  if (
    embedMode &&
    typeof window !== "undefined" &&
    window.parent !== window &&
    (isAllowedFeedbackNewIssueUrl(rawUrl) || isAllowedFeedbackIssueUrl(rawUrl))
  ) {
    postMessageToHostParent({
      type: "agentStudio:openFeedbackUrl",
      url: rawUrl,
    });
    return true;
  }

  if (mcpTransport?.openLink) {
    try {
      const res = await mcpTransport.openLink({ url: rawUrl });
      if (!res?.isError) return true;
    } catch {
      // Fall back to window.open below
    }
  }

  const win = window.open(rawUrl, "_blank", "noopener,noreferrer");
  return win !== null;
}

/**
 * Opens an external HTTPS URL across all three Agent Studio runtimes:
 * - Embedded VS Code / Antigravity extension (`embed=1`): forwards via postMessage to `vscode.env.openExternal`
 * - Native Antigravity MCP App (`app.html`): calls `mcpTransport.openLink`
 * - Standalone browser: `window.open(..., "_blank", "noopener,noreferrer")`
 */
export async function openExternalUrl(
  rawUrl: string,
  embedMode: boolean
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  const safeUrl = parsed.toString();

  if (embedMode && typeof window !== "undefined" && window.parent !== window) {
    postMessageToHostParent({
      type: "agentStudio:openExternalUrl",
      url: safeUrl,
    });
    return true;
  }

  if (mcpTransport?.openLink) {
    try {
      const res = await mcpTransport.openLink({ url: safeUrl });
      if (!res?.isError) return true;
    } catch {
      // Fall back to window.open below
    }
  }

  const win = window.open(safeUrl, "_blank", "noopener,noreferrer");
  return win !== null;
}

export interface StreamOptions {
  session?: string;
  ide?: IdeFilter;
  project?: string;
  workspace?: string;
  onState: (snapshot: SessionSnapshot) => void;
  onStatus: (state: ConnectionState) => void;
  onMockup?: (event: MockupSseEvent) => void;
}

export function normalizeMockupSseEvent(raw: unknown): MockupSseEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const validReasons = new Set<MockupSseReason>([
    "asset",
    "controls",
    "chat",
    "feedback",
    "prompt",
    "list",
    "activity",
  ]);
  const reasons = Array.isArray(r.reasons)
    ? r.reasons.filter(
        (x): x is MockupSseReason => typeof x === "string" && validReasons.has(x as MockupSseReason)
      )
    : [];
  if (reasons.length === 0) return null;
  const activity =
    r.activity !== undefined ? normalizeMockupAgentActivity(r.activity) ?? undefined : undefined;
  return {
    type: "mockup_update",
    ts: typeof r.ts === "string" ? r.ts : new Date().toISOString(),
    ...(typeof r.mockupId === "string" ? { mockupId: r.mockupId } : {}),
    ...(typeof r.slug === "string" ? { slug: r.slug } : {}),
    ...(typeof r.projectId === "string" ? { projectId: r.projectId } : {}),
    reasons,
    ...(typeof r.assetMtimeMs === "number" ? { assetMtimeMs: r.assetMtimeMs } : {}),
    ...(typeof r.controlsMtimeMs === "number" ? { controlsMtimeMs: r.controlsMtimeMs } : {}),
    ...(typeof r.chatMtimeMs === "number" ? { chatMtimeMs: r.chatMtimeMs } : {}),
    ...(typeof r.feedbackMtimeMs === "number" ? { feedbackMtimeMs: r.feedbackMtimeMs } : {}),
    ...(typeof r.unreadCount === "number" ? { unreadCount: r.unreadCount } : {}),
    ...(r.is_stub !== undefined ? { is_stub: Boolean(r.is_stub) } : {}),
    ...(activity ? { activity } : {}),
  };
}

export class StudioStreamClient {
  private abortController: AbortController | null = null;
  private streamAttemptId = 0;
  private retryTimer: number | null = null;
  private pollTimer: number | null = null;
  private pollInFlight = false;
  private retryDelayMs = 1000;
  private closed = false;
  private started = false;
  private opts: StreamOptions;
  private onVisibilityChange: () => void;

  constructor(opts: StreamOptions) {
    this.opts = opts;
    this.onVisibilityChange = () => {
      if (!this.closed && this.started && isMcpAppTransportActive() && !document.hidden) {
        void this.pollMcpOnce();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  public connect(): void {
    this.closed = false;
    this.started = true;
    this.openTransport();
  }

  public getSession(): string | undefined {
    return this.opts.session;
  }

  public updateParams(params: {
    session?: string;
    ide?: IdeFilter;
    project?: string;
    workspace?: string;
  }): void {
    const unchanged =
      this.opts.session === params.session &&
      this.opts.ide === params.ide &&
      this.opts.project === params.project &&
      this.opts.workspace === params.workspace;
    this.opts.session = params.session;
    this.opts.ide = params.ide;
    this.opts.project = params.project;
    this.opts.workspace = params.workspace;
    if (this.started && !unchanged) {
      this.reconnectNow();
    }
  }

  public reconnectNow(): void {
    this.clearTimers();
    this.abortSocket();
    this.retryDelayMs = 1000;
    if (!this.closed && this.started) {
      this.openTransport();
    }
  }

  public dispose(): void {
    this.closed = true;
    this.started = false;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.clearTimers();
    this.abortSocket();
  }

  private abortSocket(): void {
    this.streamAttemptId += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  private clearTimers(): void {
    if (this.retryTimer != null) {
      globalThis.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pollTimer != null) {
      globalThis.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private openTransport(): void {
    if (this.closed) return;
    if (isMcpAppTransportActive()) {
      this.startMcpPolling();
    } else {
      this.openSocket();
    }
  }

  private startMcpPolling(): void {
    this.clearTimers();
    this.opts.onStatus("connecting");
    void this.pollMcpOnce();
    this.pollTimer = globalThis.setInterval(() => {
      if (this.closed || document.hidden || this.pollInFlight) return;
      void this.pollMcpOnce();
    }, 2500) as unknown as number;
  }

  private async pollMcpOnce(): Promise<void> {
    if (this.closed || this.pollInFlight || !isMcpAppTransportActive()) return;
    this.pollInFlight = true;
    try {
      const snapshot = await fetchState({
        session: this.opts.session,
        ide: this.opts.ide,
        project: this.opts.project,
        workspace: this.opts.workspace,
      });
      if (!this.closed) {
        this.opts.onStatus("live");
        this.opts.onState(snapshot);
      }
    } catch {
      if (!this.closed) {
        this.opts.onStatus("reconnecting");
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  private openSocket(): void {
    if (this.closed) return;
    this.abortSocket();
    const attemptId = this.streamAttemptId;
    const ac = new AbortController();
    this.abortController = ac;
    this.opts.onStatus("connecting");

    const url = `/api/stream${qs({
      session: this.opts.session || undefined,
      ide: this.opts.ide && this.opts.ide !== "all" ? this.opts.ide : undefined,
      project: this.opts.project || undefined,
      workspace: this.opts.workspace || undefined,
    })}`;

    void this.runFetchStream(url, ac, attemptId);
  }

  private dispatchSseFrame(eventType: string, rawData: string): void {
    if (eventType === "mockup") {
      if (this.opts.onMockup) {
        try {
          const parsed = normalizeMockupSseEvent(JSON.parse(rawData));
          if (parsed) this.opts.onMockup(parsed);
        } catch {
          // Ignore malformed mockup SSE frame
        }
      }
      return;
    }

    if (eventType === "state" || (eventType === "message" && rawData.trim().startsWith("{"))) {
      try {
        const parsed = JSON.parse(rawData) as unknown;
        const snapshot = normalizeServerSnapshot(parsed);
        this.retryDelayMs = 1000;
        this.opts.onStatus("live");
        this.opts.onState(snapshot);
      } catch {
        // Ignore malformed keepalive or partial frames
      }
    }
  }

  private processSseFramesFromBuffer(buffer: string, flushEnd: boolean): string {
    // Normalize CRLF -> LF, keeping a trailing CR if another LF chunk may follow
    let normalized = buffer.replace(/\r\n/g, "\n");
    if (flushEnd) {
      normalized = normalized.replace(/\r/g, "\n");
    } else if (normalized.endsWith("\r")) {
      const head = normalized.slice(0, -1).replace(/\r/g, "\n");
      normalized = `${head}\r`;
    } else {
      normalized = normalized.replace(/\r/g, "\n");
    }

    const parts = normalized.split("\n\n");
    const remainder = flushEnd ? "" : (parts.pop() ?? "");

    for (const block of parts) {
      if (!block.trim()) continue;
      const lines = block.split("\n");
      let eventType = "message";
      const dataLines: string[] = [];
      let hasData = false;

      for (const line of lines) {
        if (!line || line.startsWith(":")) continue;
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        const rawVal = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;

        if (field === "event") {
          eventType = val || "message";
        } else if (field === "data") {
          dataLines.push(val);
          hasData = true;
        }
      }

      if (hasData) {
        this.dispatchSseFrame(eventType, dataLines.join("\n"));
      }
    }

    return remainder;
  }

  private scheduleReconnect(attemptId: number): void {
    if (this.closed || attemptId !== this.streamAttemptId) return;
    this.opts.onStatus("reconnecting");
    this.clearTimers();
    this.retryTimer = globalThis.setTimeout(() => {
      if (this.closed || attemptId !== this.streamAttemptId) return;
      this.retryDelayMs = Math.min(10000, Math.round(this.retryDelayMs * 1.6));
      this.openSocket();
    }, this.retryDelayMs) as unknown as number;
  }

  private async runFetchStream(
    url: string,
    ac: AbortController,
    attemptId: number
  ): Promise<void> {
    try {
      const headers = withStudioAuthHeaders({
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const res = await fetch(url, {
        method: "GET",
        cache: "no-store",
        headers,
        signal: ac.signal,
      });

      if (this.closed || attemptId !== this.streamAttemptId || ac.signal.aborted) {
        return;
      }

      if (res.status === 401) {
        this.clearTimers();
        this.abortController = null;
        clearStudioAuthToken();
        this.opts.onStatus("offline");
        notifyStudioAuthRequired();
        return;
      }

      if (!res.ok || !res.body) {
        throw new Error(`SSE stream HTTP ${res.status} ${res.statusText}`.trim());
      }

      this.retryDelayMs = 1000;
      this.opts.onStatus("live");

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (!this.closed && attemptId === this.streamAttemptId && !ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          this.processSseFramesFromBuffer(buffer, true);
          break;
        }
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          buffer = this.processSseFramesFromBuffer(buffer, false);
        }
      }

      if (!this.closed && attemptId === this.streamAttemptId && !ac.signal.aborted) {
        this.scheduleReconnect(attemptId);
      }
    } catch {
      if (this.closed || attemptId !== this.streamAttemptId || ac.signal.aborted) {
        return;
      }
      if (this.abortController === ac) {
        this.abortController = null;
      }
      this.scheduleReconnect(attemptId);
    }
  }
}
