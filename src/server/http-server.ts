import fsSync from "node:fs";
import fs from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  WorkspaceNotConfiguredError,
  boardGate,
  boardStatus,
  inspectWorkspaceSetup,
  listProjects,
  normalizeComparePath,
  readBoard,
  resolveProject,
  testrunList,
} from "../board/index.js";
import { runInit } from "../cli/commands/init.js";
import {
  DoctorGitignoreApplyRequestSchema,
  DoctorGitignoreBlockError,
  DoctorGitignorePlanStaleError,
  DoctorGitignorePreviewRequestSchema,
  DoctorGitignoreRemoveRequestSchema,
  DoctorGitignoreValidationError,
  UninstallPlanStaleError,
  applyDoctorGitignore,
  buildDoctorGitignoreReport,
  compileTeam,
  executeUninstall,
  loadTeamManifest,
  planUninstall,
  previewDoctorGitignore,
  removeDoctorGitignore,
  type CompileResult,
} from "../compiler/index.js";
import {
  applyDiscoveredModels,
  buildWorkflowRoutingSummary,
  doesGlobalDifferFromWorkspace,
  getGlobalModelIndexPath,
  getTeamYamlPath,
  getWorkspaceModelIndexPath,
  inspectModelIndexLayerSync,
  mergeModelIndexLayers,
  mergeOverlayPatch,
  resolveEffectiveModelIndex,
  resolveRoleModel,
  updateModelIndexOverlay,
  withTeamYamlLock,
  type ResolvedRoleModel,
} from "../models/index.js";
import {
  poolInvalidate,
  poolList,
  poolPack,
} from "../context-pool/index.js";
import {
  CONTEXT_POOL_ENTRY_KINDS,
  ContextPoolEntryKindSchema,
  type ContextPoolEntryKind,
} from "../schema/context-pool.js";
import {
  MockupChatMarkReadSchema,
  MockupChatPostSchema,
  MockupStubPostSchema,
  deriveMockupSlug,
  type MockupChatDelivery,
  type MockupChatMessage,
  type MockupChatTarget,
  type MockupSseEvent,
  type MockupSseReason,
} from "../schema/mockup-chat.js";
import {
  ModelCapabilityTagSchema,
  ModelIndexOverlaySchema,
  ModelRoutingPolicySchema,
  ModelTierSchema,
  type ModelIndex,
} from "../schema/model-index.js";
import {
  HumanQuestionsModeSchema,
  IdeModelOverrideSchema,
  IdeTargetSchema,
  type IdeTarget,
  type TeamManifest,
} from "../schema/team.js";
import {
  PromptBridgeAnswerSchema,
  PromptBridgeCancelSchema,
  PromptBridgeCreateSchema,
  USAGE_INSIGHTS_WINDOWS,
  type PendingHumanPrompt,
  type UsageInsightsWindow,
} from "../schema/telemetry.js";
import { pathMatchesRoot } from "../telemetry/adapters/project-match.js";
import {
  DEFAULT_INSIGHTS_LIMIT,
  DEFAULT_RETROSPECTIVE_FILES_LIMIT,
  MAX_INSIGHTS_SESSIONS,
  MAX_RETROSPECTIVE_FILES_LIMIT,
  RetrospectiveContainmentError,
  TelemetryAggregator,
  clearTeamDetailsCache,
  computeDeterministicEventId,
  discoverTeamDetailsCached,
  listRetrospectiveRecords,
  prettifyAgentLabel,
  toIsoUtc,
  type EnrichedEvent,
  type IdeSource,
  type RichSessionSnapshot,
  type TelemetryAggregatorOptions,
} from "../telemetry/index.js";
import {
  MockupActivityTracker,
  type FallbackSessionHint,
} from "./mockup-activity.js";
import {
  MockupChatSecurityError,
  appendMockupChatMessage,
  assertMockupDirSafe,
  buildChatMessageRecord,
  extractMentionedAgentId,
  markMockupChatRead,
  readMockupChatSummary,
} from "./mockup-chat.js";
import {
  MockupStubError,
  createMockupStub,
  detectMockupStub,
  discoverMockups,
  hydrateMockup,
  listConfiguredMockupWatchDirs,
  resolveMockupAsset,
  resolveMockupTarget,
  scanMockupEntries,
  type MockupEntry,
} from "./mockups.js";
import {
  FEEDBACK_BODY_MAX_BYTES,
  resolveFeedbackStatus,
  submitFeedbackGithubIssue,
  type FeedbackServerDeps,
} from "./feedback.js";

const MAX_INGEST_BODY_BYTES = 512 * 1024;
const MAX_PROMPT_ANSWER_BYTES = 64 * 1024;
const MAX_PROMPT_CANCEL_BYTES = 8 * 1024;
const MAX_MODEL_BODY_BYTES = 512 * 1024;
const MAX_CONTEXT_POOL_PACK_BYTES = 64 * 1024;
const MAX_CONTEXT_POOL_INVALIDATE_BYTES = 16 * 1024;
const SSE_DEBOUNCE_MS = 150;
const SSE_HEARTBEAT_MS = 1500;

const ContextPoolPackBodySchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  keys: z.array(z.string()).optional(),
  kinds: z.array(ContextPoolEntryKindSchema).optional(),
  tags: z.array(z.string()).optional(),
  tagMatch: z.enum(["any", "all"]).optional(),
  sprint: z.string().optional(),
  itemId: z.string().optional(),
  pathPrefix: z.string().optional(),
  maxTokens: z.number().int().min(256).max(65536).optional(),
  trackHit: z.boolean().optional(),
});

const ContextPoolInvalidateBodySchema = z
  .object({
    mode: z.enum(["key", "stale", "all"]),
    key: z.string().optional(),
    project: z.string().optional(),
    workspace: z.string().optional(),
  })
  .refine(
    (v) => v.mode !== "key" || (typeof v.key === "string" && v.key.trim().length > 0),
    { message: 'mode="key" requires a non-empty key.', path: ["key"] },
  );

const ALL_IDES: IdeTarget[] = ["antigravity", "claude-code", "copilot-vscode"];

const ModelIndexMutationSchema = z.object({
  scope: z.enum(["workspace", "global"]).default("workspace"),
  project: z.string().optional(),
  workspace: z.string().optional(),
  ide: IdeTargetSchema.optional(),
  sync: z.boolean().default(true),
  create: z.boolean().default(false),
  patch: ModelIndexOverlaySchema,
});

const DiscoverModelsPayloadSchema = z.object({
  ide: IdeTargetSchema,
  source: z.enum(["vscode-lm", "manual"]).default("vscode-lm"),
  scope: z.enum(["workspace", "global"]).default("global"),
  project: z.string().optional(),
  workspace: z.string().optional(),
  create: z.boolean().default(false),
  models: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().optional(),
      vendor: z.string().optional(),
      family: z.string().optional(),
      version: z.string().optional(),
      maxInputTokens: z.number().int().positive().optional(),
      tierHint: ModelTierSchema.optional(),
      capabilities: z.array(ModelCapabilityTagSchema).optional(),
      premiumMultiplier: z.number().nonnegative().optional(),
      notes: z.string().optional(),
    }),
  ),
});

const PatchTeamRoutingSchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  ide: IdeTargetSchema.optional(),
  sync: z.boolean().default(true),
  workflow: z
    .object({
      policy: ModelRoutingPolicySchema.optional(),
      respectBuiltInOrchestrators: z.boolean().optional(),
      allowSubagentModelHints: z.boolean().optional(),
      copilotHandoffModels: z.boolean().optional(),
      humanQuestions: HumanQuestionsModeSchema.optional(),
      idePolicies: z
        .object({
          antigravity: ModelRoutingPolicySchema.nullable().optional(),
          "claude-code": ModelRoutingPolicySchema.nullable().optional(),
          "copilot-vscode": ModelRoutingPolicySchema.nullable().optional(),
        })
        .optional(),
    })
    .optional(),
  role: z
    .object({
      id: z.string().min(1),
      modelTier: ModelTierSchema.nullable().optional(),
      modelPolicy: ModelRoutingPolicySchema.nullable().optional(),
      models: z
        .record(IdeTargetSchema, IdeModelOverrideSchema.nullable())
        .nullable()
        .optional(),
    })
    .optional(),
});

const WorkspaceInitRequestSchema = z.object({
  workspace: z.string().optional(),
  ides: z.array(IdeTargetSchema).optional(),
  projectId: z.string().optional(),
  projectTitle: z.string().optional(),
  force: z.boolean().default(false),
});

const WorkspaceUninstallPreviewSchema = z.object({
  workspace: z.string().optional(),
  project: z.string().optional(),
  scope: z.enum(["workspace", "global", "both"]).default("workspace"),
  boardHandling: z.enum(["auto", "keep", "delete"]).default("auto"),
  preserveModified: z.boolean().default(false),
});

const WorkspaceUninstallExecuteSchema = z.object({
  workspace: z.string().optional(),
  project: z.string().optional(),
  scope: z.enum(["workspace", "global", "both"]).default("workspace"),
  boardHandling: z.enum(["auto", "keep", "delete"]).default("auto"),
  preserveModified: z.boolean().default(false),
  confirm: z.boolean(),
  planHash: z.string().min(1),
});

const QUIET_SOCKET_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ERR_STREAM_DESTROYED",
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const FALLBACK_STUDIO_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>Agent Studio</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0b1020; color: #e2e8f0; display: grid; place-items: center; min-height: 100dvh; }
  main { max-width: 560px; padding: 24px; border: 1px solid #1e293b; border-radius: 12px; background: #111827; }
  h1 { margin: 0 0 8px; font-size: 1.25rem; color: #c084fc; }
  p { margin: 0 0 12px; line-height: 1.5; color: #94a3b8; }
  code { background: #1e293b; padding: 2px 6px; border-radius: 4px; color: #38bdf8; }
</style>
</head>
<body>
  <main>
    <h1>Agent Studio API Server Online</h1>
    <p>Unified single-port telemetry, Agile Board, Mockups, and Doctor endpoints are active.</p>
    <p>Static web assets (<code>dist/web/index.html</code>) are not built yet; REST &amp; SSE APIs are ready at <code>/api/sessions</code>, <code>/api/state</code>, <code>/api/stream</code>, <code>/api/board</code>, <code>/api/mockups</code>, and <code>/api/doctor</code>.</p>
  </main>
</body>
</html>
`;

export type DoctorProvider = (projectRoot?: string) => Promise<unknown>;

export interface StudioServerOptions extends TelemetryAggregatorOptions {
  host?: string;
  port?: number;
  webDir?: string;
  extraMockupDirs?: string[];
  doctorProvider?: DoctorProvider;
  aggregator?: TelemetryAggregator;
  feedbackDeps?: FeedbackServerDeps;
}

export interface StudioServerHandle {
  server: Server;
  aggregator: TelemetryAggregator;
  listen: (port?: number, host?: string) => Promise<{ host: string; port: number }>;
  close: () => Promise<void>;
  getActiveMockupWatcherCount?: () => number;
}

interface SseClient {
  res: ServerResponse;
  sessionId?: string;
  ide?: string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  lastPayloadHash: string;
  inFlight?: boolean;
}

function isQuietSocketErr(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && QUIET_SOCKET_CODES.has(code);
}

function safeWrite(res: ServerResponse, chunk: string | Buffer): boolean {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(chunk);
    return true;
  } catch (err) {
    if (!isQuietSocketErr(err)) {
      process.stderr.write(`[agent-studio serve] write error: ${String(err)}\n`);
    }
    return false;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendBytes(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: Buffer | string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function normalizeHostname(raw: string): string {
  const low = raw.trim().toLowerCase();
  return low.startsWith("[") && low.endsWith("]") ? low.slice(1, -1) : low;
}

function isLoopbackHostname(raw: string): boolean {
  const h = normalizeHostname(raw);
  return (
    h === "localhost" ||
    h === "::1" ||
    h === "127.0.0.1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

/** Extract the hostname portion (brackets stripped) of a Host header. */
function hostHeaderHostname(hostHeader: string): string {
  const low = hostHeader.trim().toLowerCase();
  if (low.startsWith("[")) {
    const end = low.indexOf("]");
    return end > 0 ? low.slice(1, end) : low;
  }
  return low.split(":")[0] ?? "";
}

function checkPromptOrigin(
  req: IncomingMessage,
  bindHost = "127.0.0.1",
): {
  allowed: boolean;
  origin?: string;
} {
  // 1. Host header guard (DNS rebinding): Host must be loopback or the
  //    configured non-loopback bind host.
  const reqHostHeader =
    typeof req.headers.host === "string"
      ? req.headers.host.trim().toLowerCase()
      : "";
  const bindName = normalizeHostname(bindHost);
  const bindIsLoopback = isLoopbackHostname(bindName);
  let hostAllowed = true;
  if (reqHostHeader) {
    const reqHostname = hostHeaderHostname(reqHostHeader);
    hostAllowed =
      isLoopbackHostname(reqHostname) ||
      (!bindIsLoopback && bindName !== "" && reqHostname === bindName);
  }
  if (!hostAllowed) {
    return { allowed: false };
  }

  // 2. Origin guard.
  const rawOrigin = req.headers.origin;
  if (!rawOrigin || typeof rawOrigin !== "string") {
    return { allowed: true };
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed) {
    return { allowed: true };
  }
  if (trimmed.toLowerCase() === "null") {
    return { allowed: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false };
  }
  if (parsed.protocol === "vscode-webview:") {
    if (
      parsed.hostname &&
      (parsed.pathname === "/" || parsed.pathname === "") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    ) {
      return { allowed: true, origin: trimmed };
    }
    return { allowed: false };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false };
  }
  if (isLoopbackHostname(parsed.hostname)) {
    return { allowed: true, origin: trimmed };
  }
  // Non-loopback Origin: only when it exactly matches the (already validated) Host.
  if (reqHostHeader && parsed.host.toLowerCase() === reqHostHeader) {
    return { allowed: true, origin: trimmed };
  }
  return { allowed: false };
}

function sendPromptJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  allowedOrigin?: string,
): void {
  const extraHeaders: Record<string, string> | undefined = allowedOrigin
    ? {
        "Access-Control-Allow-Origin": allowedOrigin,
        Vary: "Origin",
      }
    : undefined;
  sendBytes(
    res,
    status,
    "application/json; charset=utf-8",
    JSON.stringify(body),
    extraHeaders,
  );
}

function isValidPromptIdSegment(id: string): boolean {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) {
    return false;
  }
  return true;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_INGEST_BODY_BYTES,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        reject(new Error("PAYLOAD_TOO_LARGE"));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (tooLarge) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", (err) => reject(err));
  });
}

function defaultWebDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, "..", "web");
}

function parseBoolParam(val: string | null): boolean {
  if (!val) return false;
  const low = val.trim().toLowerCase();
  return low === "1" || low === "true" || low === "yes";
}

function resolveModelProjectContext(
  projectParam: string | undefined,
  workspaceParam: string | undefined,
  extraWorkspaces?: string[],
): { projectId: string | null; projectRoot: string } {
  if (workspaceParam && workspaceParam.trim()) {
    const abs = path.resolve(workspaceParam.trim());
    let projectId: string | null = null;
    try {
      projectId = loadTeamManifest(abs).project.id;
    } catch {
      projectId = null;
    }
    return { projectId, projectRoot: abs };
  }

  if (projectParam && projectParam.trim() && projectParam.trim().toLowerCase() !== "all") {
    const trimmed = projectParam.trim();
    try {
      const resolved = resolveProject(trimmed);
      return { projectId: resolved.id, projectRoot: resolved.root };
    } catch {
      const asDir = path.resolve(trimmed);
      if (fsSync.existsSync(asDir) && fsSync.statSync(asDir).isDirectory()) {
        return { projectId: path.basename(asDir), projectRoot: asDir };
      }
      throw new Error(`Project not found: ${trimmed}`);
    }
  }

  try {
    const resolved = resolveProject(undefined, undefined, {
      allowDefaultFallback: true,
      requireBoard: false,
    });
    return { projectId: resolved.id, projectRoot: resolved.root };
  } catch {
    const fallbackRoot = extraWorkspaces?.[0]
      ? path.resolve(extraWorkspaces[0])
      : process.cwd();
    return { projectId: null, projectRoot: fallbackRoot };
  }
}

function resolveWorkspaceTargetRoot(params: {
  workspace?: string | null;
  project?: string | null;
  extraWorkspaces?: string[];
}): string {
  const ws = params.workspace?.trim();
  if (ws) return path.resolve(ws);

  const proj = params.project?.trim();
  if (proj && proj.toLowerCase() !== "all") {
    try {
      return resolveProject(proj, undefined, {
        allowDefaultFallback: false,
        requireBoard: false,
      }).root;
    } catch (err) {
      const asDir = path.resolve(proj);
      if (fsSync.existsSync(asDir) && fsSync.statSync(asDir).isDirectory()) {
        return asDir;
      }
      throw err;
    }
  }

  try {
    return resolveProject(undefined, undefined, {
      allowDefaultFallback: true,
      requireBoard: false,
    }).root;
  } catch {
    if (params.extraWorkspaces?.[0]) {
      return path.resolve(params.extraWorkspaces[0]);
    }
    return process.cwd();
  }
}

function resolveRealSafe(p: string): string {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isProtectedWorkspaceRoot(root: string): boolean {
  const candidates = [path.resolve(root), resolveRealSafe(root)];
  const homeCandidates = [
    os.homedir(),
    resolveRealSafe(os.homedir()),
    ...(process.env.HOME?.trim()
      ? [process.env.HOME.trim(), resolveRealSafe(process.env.HOME.trim())]
      : []),
  ].map((h) => normalizeComparePath(h));
  const homeSet = new Set(homeCandidates);

  for (const cand of candidates) {
    if (cand === path.parse(cand).root) return true;
    if (homeSet.has(normalizeComparePath(cand))) return true;
  }
  return false;
}

function buildModelIndexSnapshot(
  projectId: string | null,
  projectRoot: string,
  ideFilter?: IdeTarget,
): {
  ok: true;
  projectId: string | null;
  projectRoot: string;
  effective: Omit<ModelIndex, "ides"> & {
    ides: Partial<ModelIndex["ides"]>;
  };
  layers: {
    globalPath: string;
    globalExists: boolean;
    globalUpdatedAt: string | null;
    workspacePath: string;
    workspaceExists: boolean;
    workspaceUpdatedAt: string | null;
    globalDiffersFromWorkspace: boolean;
  };
  routing: ReturnType<typeof buildWorkflowRoutingSummary> & {
    resolvedRoles: Array<{
      id: string;
      name: string;
      roleType: string;
      modelTier: string | null;
      modelPolicy: string | null;
      models: TeamManifest["roster"][number]["models"] | null;
      resolved: Partial<Record<IdeTarget, ResolvedRoleModel>>;
    }>;
  };
} {
  const globalPath = getGlobalModelIndexPath();
  const workspacePath = getWorkspaceModelIndexPath(projectRoot);
  const globalInspect = inspectModelIndexLayerSync(globalPath);
  const wsInspect = inspectModelIndexLayerSync(workspacePath);
  const globalOverlay = globalInspect.valid ? globalInspect.data : null;
  const wsOverlay = wsInspect.valid ? wsInspect.data : null;

  const fullEffective = mergeModelIndexLayers(globalOverlay, wsOverlay);
  const targetIdes = ideFilter ? [ideFilter] : ALL_IDES;

  let manifest: TeamManifest | null = null;
  try {
    manifest = loadTeamManifest(projectRoot);
  } catch {
    manifest = null;
  }

  const resolvedRoles = (manifest?.roster ?? []).map((role) => {
    const perIde: Partial<Record<IdeTarget, ResolvedRoleModel>> = {};
    for (const ide of targetIdes) {
      perIde[ide] = resolveRoleModel(manifest!, role, ide, fullEffective);
    }
    return {
      id: role.id,
      name: role.name,
      roleType: role.roleType,
      modelTier: role.modelTier ?? null,
      modelPolicy: role.modelPolicy ?? null,
      models: role.models ?? null,
      resolved: perIde,
    };
  });

  const filteredIdes: Partial<ModelIndex["ides"]> = ideFilter
    ? { [ideFilter]: fullEffective.ides[ideFilter] }
    : { ...fullEffective.ides };

  const summary = buildWorkflowRoutingSummary(manifest);
  const effectiveProjectId = manifest?.project.id ?? projectId;

  return {
    ok: true,
    projectId: effectiveProjectId,
    projectRoot: projectRoot.replace(/\\/g, "/"),
    effective: {
      ...fullEffective,
      ides: filteredIdes,
    },
    layers: {
      globalPath: globalPath.replace(/\\/g, "/"),
      globalExists: globalInspect.exists,
      globalUpdatedAt: globalOverlay?.updatedAt ?? null,
      workspacePath: workspacePath.replace(/\\/g, "/"),
      workspaceExists: wsInspect.exists,
      workspaceUpdatedAt: wsOverlay?.updatedAt ?? null,
      globalDiffersFromWorkspace: doesGlobalDifferFromWorkspace(
        globalOverlay,
        wsOverlay,
        ideFilter,
      ),
    },
    routing: {
      ...summary,
      resolvedRoles,
    },
  };
}

export function createStudioServer(
  options: StudioServerOptions = {},
): StudioServerHandle {
  const aggregator = options.aggregator ?? new TelemetryAggregator(options);
  const webDir = options.webDir ?? defaultWebDir();
  const extraMockupDirs = options.extraMockupDirs ?? [];
  const sseClients = new Set<SseClient>();
  let boundHost = options.host ?? "127.0.0.1";

  let debounceTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let closed = false;

  interface MockupFingerprint {
    id: string;
    slug: string;
    project: string;
    abs_dir: string;
    assetMtimeMs: number;
    assetSize: number;
    chatMtimeMs: number;
    feedbackMtimeMs: number;
    isStub: boolean;
  }

  const mockupWatchers = new Set<fsSync.FSWatcher>();
  const mockupWatchedDirs = new Set<string>();
  const mockupFingerprints = new Map<string, MockupFingerprint>();
  const mockupNotifyPending = new Map<
    string,
    {
      timer: NodeJS.Timeout;
      reasons: Set<MockupSseReason>;
      slug?: string;
      projectId?: string;
      absDir?: string;
      workspace?: string;
    }
  >();
  let mockupWatchDebounceTimer: NodeJS.Timeout | null = null;
  let mockupPollInFlight = false;
  let promptMirrorChain: Promise<void> = Promise.resolve();
  const mockupActivity = new MockupActivityTracker();
  const ACTIVE_SNAPSHOT_CACHE_TTL_MS = 1500;
  const snapshotCacheBySession = new Map<
    string,
    { mtimeMs: number; fetchedAtMs: number; snapshot: RichSessionSnapshot }
  >();
  let cachedScanEntries: { atMs: number; entries: MockupEntry[] } | null = null;

  const snapshotHasActiveState = (snapshot: RichSessionSnapshot): boolean =>
    snapshot.agents.some(
      (a) =>
        a.status === "WORKING" ||
        a.status === "THINKING" ||
        Boolean(a.activeTool),
    );

  const MAX_MOCKUP_WATCHERS = 32;
  const RENDER_ASSET_EXTS = [".css", ".js", ".mjs", ".svg"];

  const isPromptVisibleForIde = (
    prompt: { ide?: string },
    ideFilter?: string,
  ): boolean => {
    const norm = ideFilter?.trim().toLowerCase();
    if (!norm || norm === "all") return true;
    const pIde = prompt.ide?.trim().toLowerCase();
    if (!pIde || pIde === "mcp") return true;
    return pIde === norm;
  };

  const targetStatusRank = (status?: string): number => {
    switch ((status ?? "").toUpperCase()) {
      case "WORKING":
      case "THINKING":
        return 4;
      case "WAITING":
        return 3;
      case "BLOCKED":
        return 2;
      case "DONE":
      case "IDLE":
        return 1;
      default:
        return 0;
    }
  };

  const getCachedScanEntries = async (): Promise<MockupEntry[]> => {
    const nowMs = Date.now();
    if (cachedScanEntries && nowMs - cachedScanEntries.atMs < 1500) {
      return cachedScanEntries.entries;
    }
    const entries = await scanMockupEntries({
      extraMockupDirs,
      workspaceRoots: options.extraWorkspaces,
    });
    cachedScanEntries = { atMs: nowMs, entries };
    return entries;
  };

  const getSessionSnapshotCached = async (sess: {
    sessionId: string;
    mtimeMs: number;
    workspacePath?: string;
    ide?: IdeSource;
    projectId?: string;
  }): Promise<RichSessionSnapshot> => {
    const pushEvents = aggregator.pushBus.getSessionEvents(sess.sessionId);
    const lastPushMs =
      pushEvents.length > 0
        ? Math.round(pushEvents[pushEvents.length - 1]!.epoch * 1000)
        : 0;
    const effectiveMtime = Math.max(sess.mtimeMs, lastPushMs);
    const cached = snapshotCacheBySession.get(sess.sessionId);
    const nowMs = Date.now();
    const activeExpired =
      cached !== undefined &&
      snapshotHasActiveState(cached.snapshot) &&
      nowMs - cached.fetchedAtMs >= ACTIVE_SNAPSHOT_CACHE_TTL_MS;
    if (cached && cached.mtimeMs >= effectiveMtime && !activeExpired) {
      return cached.snapshot;
    }
    const { snapshot } = await aggregator.getSessionSnapshot(sess.sessionId, {
      ide: sess.ide,
      workspace: sess.workspacePath,
      project: sess.projectId,
    });
    if (snapshotCacheBySession.has(sess.sessionId)) {
      snapshotCacheBySession.delete(sess.sessionId);
    }
    snapshotCacheBySession.set(sess.sessionId, {
      mtimeMs: effectiveMtime,
      fetchedAtMs: Date.now(),
      snapshot,
    });
    while (snapshotCacheBySession.size > 50) {
      const oldest = snapshotCacheBySession.keys().next().value;
      if (oldest === undefined) break;
      snapshotCacheBySession.delete(oldest);
    }
    return snapshot;
  };

  const resolveFallbackSessionHint = async (
    workspace?: string,
    ide?: string,
    project?: string,
  ): Promise<FallbackSessionHint | null> => {
    const normIde = ide?.trim().toLowerCase();
    const discovered = await aggregator
      .discoverSessions({
        ...(workspace ? { workspace } : {}),
        ...(normIde && normIde !== "all" && normIde !== "mcp"
          ? { ide: normIde }
          : {}),
        ...(project && project.toLowerCase() !== "all" ? { project } : {}),
        limit: 10,
      })
      .catch(() => []);
    const nowMs = Date.now();
    const active = discovered
      .filter(
        (s) =>
          !s.sessionId.startsWith("prompt-") &&
          !s.sessionId.startsWith("mcp-") &&
          nowMs - s.mtimeMs <= 10 * 60_000,
      )
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (!active) return null;
    return {
      sessionId: active.sessionId,
      ide: active.ide,
    };
  };

  const resolveMockupEntryByTarget = async (
    target: string,
    scope?: { project?: string; workspace?: string },
  ): Promise<MockupEntry | null> => {
    const entries = await scanMockupEntries({
      extraMockupDirs,
      workspaceRoots: options.extraWorkspaces,
      workspace: scope?.workspace,
    });
    return resolveMockupTarget(target, entries, {
      projectId: scope?.project,
      workspacePath: scope?.workspace,
    });
  };

  const computeEntryFingerprint = async (
    entry: MockupEntry,
  ): Promise<MockupFingerprint | null> => {
    try {
      const htmlSt = await fs.stat(entry.file_path);
      if (!htmlSt.isFile()) return null;
      let assetMtimeMs = htmlSt.mtimeMs;
      let assetSize = htmlSt.size;
      const siblings = await fs
        .readdir(entry.abs_dir, { withFileTypes: true })
        .catch(() => []);
      for (const sib of siblings) {
        if (!sib.isFile()) continue;
        const low = sib.name.toLowerCase();
        if (RENDER_ASSET_EXTS.some((ext) => low.endsWith(ext))) {
          const sst = await fs
            .stat(path.join(entry.abs_dir, sib.name))
            .catch(() => null);
          if (sst) {
            assetMtimeMs = Math.max(assetMtimeMs, sst.mtimeMs);
            assetSize += sst.size;
          }
        }
      }
      const chatSt = await fs
        .stat(path.join(entry.abs_dir, "CHAT.jsonl"))
        .catch(() => null);
      const fbSt = await fs
        .stat(path.join(entry.abs_dir, "FEEDBACK.md"))
        .catch(() => null);
      const isStub = entry.is_stub ?? (await detectMockupStub(entry.file_path));
      return {
        id: entry.id,
        slug: entry.slug,
        project: entry.project,
        abs_dir: entry.abs_dir,
        assetMtimeMs,
        assetSize,
        chatMtimeMs: chatSt?.mtimeMs ?? 0,
        feedbackMtimeMs: fbSt?.mtimeMs ?? 0,
        isStub,
      };
    } catch {
      return null;
    }
  };

  const teardownMockupWatchers = (): void => {
    if (mockupWatchDebounceTimer) {
      clearTimeout(mockupWatchDebounceTimer);
      mockupWatchDebounceTimer = null;
    }
    for (const pending of mockupNotifyPending.values()) {
      clearTimeout(pending.timer);
    }
    mockupNotifyPending.clear();
    for (const w of [...mockupWatchers]) {
      try {
        w.close();
      } catch {
        // ignore watcher close errors
      }
      mockupWatchers.delete(w);
    }
    mockupWatchedDirs.clear();
    mockupFingerprints.clear();
    snapshotCacheBySession.clear();
    cachedScanEntries = null;
  };

  const removeSseClient = (client: SseClient): void => {
    sseClients.delete(client);
    if (sseClients.size === 0) {
      teardownMockupWatchers();
    }
  };

  const emitMockupSseEvent = (
    event: MockupSseEvent,
    entryAbsDir?: string,
    fallbackWorkspacePath?: string,
  ): void => {
    if (sseClients.size === 0) return;
    const serialized = JSON.stringify(event);
    const frame = `event: mockup\ndata: ${serialized}\n\n`;
    for (const client of [...sseClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        removeSseClient(client);
        continue;
      }
      if (client.workspace) {
        const targetPath = entryAbsDir || fallbackWorkspacePath;
        if (!targetPath || !pathMatchesRoot(targetPath, client.workspace)) {
          continue;
        }
      }
      if (
        client.project &&
        client.project.toLowerCase() !== "all" &&
        event.projectId &&
        event.projectId.toLowerCase() !== client.project.toLowerCase()
      ) {
        continue;
      }
      let outFrame = frame;
      const clientIde = client.ide?.trim().toLowerCase();
      if (clientIde && clientIde !== "all" && event.activity) {
        const scopedActivity = event.mockupId
          ? mockupActivity.getActivity(event.mockupId, clientIde)
          : mockupActivity.isActivityVisibleForIde(event.activity, clientIde)
            ? event.activity
            : null;
        if (!scopedActivity) {
          if (event.reasons.length === 1 && event.reasons[0] === "activity") {
            continue;
          }
          const filteredReasons = event.reasons.filter((r) => r !== "activity");
          if (filteredReasons.length === 0) continue;
          const { activity: _omit, ...rest } = event;
          outFrame = `event: mockup\ndata: ${JSON.stringify({ ...rest, reasons: filteredReasons })}\n\n`;
        }
      }
      if (!safeWrite(client.res, outFrame)) {
        removeSseClient(client);
      }
    }
  };

  const notifyMockupChanged = (
    mockupId: string,
    reasons: MockupSseReason[],
    meta?: {
      slug?: string;
      projectId?: string;
      absDir?: string;
      workspace?: string;
    },
  ): void => {
    if (sseClients.size === 0 || closed) return;
    const existing = mockupNotifyPending.get(mockupId);
    if (existing) {
      for (const r of reasons) existing.reasons.add(r);
      if (meta?.slug) existing.slug = meta.slug;
      if (meta?.projectId) existing.projectId = meta.projectId;
      if (meta?.absDir) existing.absDir = meta.absDir;
      if (meta?.workspace) existing.workspace = meta.workspace;
      return;
    }

    const reasonSet = new Set<MockupSseReason>(reasons);
    const timer = setTimeout(() => {
      const pending = mockupNotifyPending.get(mockupId);
      mockupNotifyPending.delete(mockupId);
      if (!pending || sseClients.size === 0 || closed) return;
      void (async () => {
        const entry =
          (await resolveMockupEntryByTarget(mockupId, {
            project: pending.projectId,
            workspace: pending.workspace,
          }).catch(() => null)) ?? null;
        const fp = entry ? await computeEntryFingerprint(entry) : null;
        if (fp) {
          mockupFingerprints.set(fp.id, fp);
        }
        let unreadCount: number | undefined;
        if (entry) {
          const summary = await readMockupChatSummary(entry, { limit: 1 }).catch(
            () => null,
          );
          if (summary) unreadCount = summary.unreadCount;
        }
        const activity = mockupActivity.getActivity(entry?.id ?? mockupId);
        const ev: MockupSseEvent = {
          type: "mockup_update",
          ts: toIsoUtc(Date.now() / 1000),
          mockupId: entry?.id ?? mockupId,
          slug: entry?.slug ?? pending.slug ?? deriveMockupSlug(mockupId),
          ...(entry?.project ?? pending.projectId
            ? { projectId: entry?.project ?? pending.projectId }
            : {}),
          reasons: [...pending.reasons],
          ...(entry
            ? { is_stub: Boolean(entry.is_stub) }
            : fp
              ? { is_stub: fp.isStub }
              : {}),
          ...(fp
            ? {
                assetMtimeMs: Math.round(fp.assetMtimeMs),
                chatMtimeMs: Math.round(fp.chatMtimeMs),
                feedbackMtimeMs: Math.round(fp.feedbackMtimeMs),
              }
            : {}),
          ...(unreadCount !== undefined ? { unreadCount } : {}),
          ...(activity ? { activity } : {}),
        };
        emitMockupSseEvent(
          ev,
          entry?.abs_dir ?? pending.absDir,
          pending.workspace,
        );
      })();
    }, SSE_DEBOUNCE_MS);
    timer.unref();
    mockupNotifyPending.set(mockupId, {
      timer,
      reasons: reasonSet,
      slug: meta?.slug,
      projectId: meta?.projectId,
      absDir: meta?.absDir,
      workspace: meta?.workspace,
    });
  };

  const attachWatchersForDirs = (dirs: Iterable<string>): void => {
    if (sseClients.size === 0 || closed) return;
    for (const dir of dirs) {
      if (mockupWatchers.size >= MAX_MOCKUP_WATCHERS) break;
      const resolved = path.resolve(dir);
      if (mockupWatchedDirs.has(resolved)) continue;
      try {
        const w = fsSync.watch(resolved, { persistent: false }, () => {
          if (sseClients.size === 0 || closed) return;
          if (mockupWatchDebounceTimer) return;
          mockupWatchDebounceTimer = setTimeout(() => {
            mockupWatchDebounceTimer = null;
            void pollMockupChanges(false);
          }, SSE_DEBOUNCE_MS);
          mockupWatchDebounceTimer.unref();
        });
        w.on("error", () => {
          try {
            w.close();
          } catch {
            // ignore
          }
          mockupWatchers.delete(w);
          mockupWatchedDirs.delete(resolved);
        });
        mockupWatchers.add(w);
        mockupWatchedDirs.add(resolved);
      } catch {
        // Ignore unwatched directory
      }
    }
  };

  const pollMockupChanges = async (seedOnly: boolean): Promise<void> => {
    if (sseClients.size === 0 || closed || mockupPollInFlight) return;
    mockupPollInFlight = true;
    try {
      const entries = await scanMockupEntries({
        extraMockupDirs,
        workspaceRoots: options.extraWorkspaces,
      });
      cachedScanEntries = { atMs: Date.now(), entries };
      if (sseClients.size === 0 || closed) return;

      const watchCandidates = new Set<string>();
      for (const e of entries) {
        watchCandidates.add(e.abs_dir);
        watchCandidates.add(path.dirname(e.abs_dir));
        if (e.scan_root) watchCandidates.add(e.scan_root);
      }
      const configuredWatchDirs = await listConfiguredMockupWatchDirs({
        extraMockupDirs,
        workspaceRoots: options.extraWorkspaces,
      });
      for (const d of configuredWatchDirs) {
        watchCandidates.add(d);
      }
      attachWatchersForDirs(watchCandidates);

      const nextFingerprints = new Map<string, MockupFingerprint>();
      const alreadyNotifiedIds = new Set<string>();
      for (const e of entries) {
        const fp = await computeEntryFingerprint(e);
        if (!fp) continue;
        nextFingerprints.set(fp.id, fp);
        const prev = mockupFingerprints.get(fp.id);
        if (seedOnly) continue;
        if (!prev) {
          if (fp.isStub) {
            mockupActivity.recordStubDetected(e, Date.now());
          } else {
            mockupActivity.recordAssetUpdated(e, path.basename(e.file_path));
          }
          const act = mockupActivity.getActivity(fp.id);
          alreadyNotifiedIds.add(fp.id);
          emitMockupSseEvent(
            {
              type: "mockup_update",
              ts: toIsoUtc(Date.now() / 1000),
              mockupId: fp.id,
              slug: fp.slug,
              projectId: fp.project,
              reasons: ["list", "asset", "activity"],
              is_stub: fp.isStub,
              assetMtimeMs: Math.round(fp.assetMtimeMs),
              chatMtimeMs: Math.round(fp.chatMtimeMs),
              feedbackMtimeMs: Math.round(fp.feedbackMtimeMs),
              ...(act ? { activity: act } : {}),
            },
            fp.abs_dir,
          );
          continue;
        }
        const reasons: MockupSseReason[] = [];
        if (
          fp.assetMtimeMs !== prev.assetMtimeMs ||
          fp.assetSize !== prev.assetSize ||
          fp.isStub !== prev.isStub
        ) {
          reasons.push("asset");
          if (
            mockupActivity.recordAssetUpdated(
              e,
              path.basename(e.file_path),
              Date.now(),
              { prevWasStub: prev.isStub },
            )
          ) {
            reasons.push("activity");
          }
        }
        if (fp.chatMtimeMs !== prev.chatMtimeMs) {
          reasons.push("chat");
        }
        if (fp.feedbackMtimeMs !== prev.feedbackMtimeMs) {
          reasons.push("feedback");
        }
        if (reasons.length > 0) {
          const summary = reasons.includes("chat")
            ? await readMockupChatSummary(e, { limit: 1 }).catch(() => null)
            : null;
          const act = mockupActivity.getActivity(fp.id);
          alreadyNotifiedIds.add(fp.id);
          emitMockupSseEvent(
            {
              type: "mockup_update",
              ts: toIsoUtc(Date.now() / 1000),
              mockupId: fp.id,
              slug: fp.slug,
              projectId: fp.project,
              reasons,
              is_stub: fp.isStub,
              assetMtimeMs: Math.round(fp.assetMtimeMs),
              chatMtimeMs: Math.round(fp.chatMtimeMs),
              feedbackMtimeMs: Math.round(fp.feedbackMtimeMs),
              ...(summary ? { unreadCount: summary.unreadCount } : {}),
              ...(act ? { activity: act } : {}),
            },
            fp.abs_dir,
          );
        }
      }

      if (!seedOnly) {
        for (const [prevId, prevFp] of mockupFingerprints.entries()) {
          if (!nextFingerprints.has(prevId)) {
            emitMockupSseEvent(
              {
                type: "mockup_update",
                ts: toIsoUtc(Date.now() / 1000),
                mockupId: prevFp.id,
                slug: prevFp.slug,
                projectId: prevFp.project,
                reasons: ["list"],
              },
              prevFp.abs_dir,
            );
          }
        }

        // Reconcile fresh workspace sessions + check 120s inactivity timeout
        const nowMs = Date.now();
        const FRESH_WINDOW_MS = 5 * 60_000;
        const discovered = await aggregator
          .discoverSessions({ limit: 20 })
          .catch(() => []);
        const changedFresh = discovered
          .filter((s) => {
            if (
              s.sessionId.startsWith("prompt-") ||
              s.sessionId.startsWith("mcp-")
            ) {
              return false;
            }
            if (nowMs - s.mtimeMs > FRESH_WINDOW_MS) return false;
            const cached = snapshotCacheBySession.get(s.sessionId);
            const pushEvents = aggregator.pushBus.getSessionEvents(s.sessionId);
            const lastPushMs =
              pushEvents.length > 0
                ? Math.round(pushEvents[pushEvents.length - 1]!.epoch * 1000)
                : 0;
            const effectiveMtime = Math.max(s.mtimeMs, lastPushMs);
            const activeExpired =
              cached !== undefined &&
              snapshotHasActiveState(cached.snapshot) &&
              nowMs - cached.fetchedAtMs >= ACTIVE_SNAPSHOT_CACHE_TTL_MS;
            return !cached || effectiveMtime > cached.mtimeMs || activeExpired;
          })
          .slice(0, 3);
        const snapshots: RichSessionSnapshot[] = [];
        for (const s of changedFresh) {
          const snap = await getSessionSnapshotCached(s).catch(() => null);
          if (snap) snapshots.push(snap);
        }
        for (const s of discovered) {
          if (nowMs - s.mtimeMs > FRESH_WINDOW_MS) continue;
          if (snapshots.some((sn) => sn.sessionId === s.sessionId)) continue;
          const cached = snapshotCacheBySession.get(s.sessionId);
          if (cached) snapshots.push(cached.snapshot);
        }

        const reconciledIds = mockupActivity.reconcileFromSnapshots(
          entries,
          snapshots,
          nowMs,
        );
        const staleIds = mockupActivity.checkStale(nowMs);
        const activityChangedIds = new Set([...reconciledIds, ...staleIds]);
        const entryById = new Map(entries.map((en) => [en.id, en]));
        for (const id of activityChangedIds) {
          if (alreadyNotifiedIds.has(id)) continue;
          const en = entryById.get(id);
          const act = mockupActivity.getActivity(id);
          const fp = nextFingerprints.get(id);
          emitMockupSseEvent(
            {
              type: "mockup_update",
              ts: toIsoUtc(nowMs / 1000),
              mockupId: id,
              slug: en?.slug ?? deriveMockupSlug(id),
              ...(en?.project ? { projectId: en.project } : {}),
              reasons: ["activity"],
              ...(en
                ? { is_stub: Boolean(en.is_stub) }
                : fp
                  ? { is_stub: fp.isStub }
                  : {}),
              ...(fp
                ? {
                    assetMtimeMs: Math.round(fp.assetMtimeMs),
                    chatMtimeMs: Math.round(fp.chatMtimeMs),
                    feedbackMtimeMs: Math.round(fp.feedbackMtimeMs),
                  }
                : {}),
              ...(act ? { activity: act } : {}),
            },
            en?.abs_dir,
          );
        }
      }

      mockupFingerprints.clear();
      for (const [k, v] of nextFingerprints.entries()) {
        mockupFingerprints.set(k, v);
      }
    } catch {
      // Non-fatal mockup poll error
    } finally {
      mockupPollInFlight = false;
    }
  };

  const collectAvailableMockupTargets = async (
    entry: MockupEntry,
    chatMessages: ReadonlyArray<MockupChatMessage>,
    workspaceScope?: string,
    ideFilter?: string,
  ): Promise<MockupChatTarget[]> => {
    const normIde = ideFilter?.trim().toLowerCase();
    const hasIdeFilter = Boolean(normIde && normIde !== "all");
    const targets: MockupChatTarget[] = [];
    const seenAgentIds = new Set<string>();
    const seenAgentIdeKeys = new Set<string>();
    const pushTarget = (t: MockupChatTarget): void => {
      const agentKey = t.agentId.trim().toLowerCase();
      if (!agentKey || agentKey === "human" || agentKey === "system") return;
      if (t.source === "team_roster") {
        if (seenAgentIds.has(agentKey)) return;
        seenAgentIds.add(agentKey);
        targets.push(t);
        return;
      }
      const ideKey = `${agentKey}|${(t.ide ?? "").trim().toLowerCase()}`;
      if (seenAgentIdeKeys.has(ideKey)) {
        if (t.source === "active_session") {
          const existingIdx = targets.findIndex(
            (x) =>
              x.agentId.trim().toLowerCase() === agentKey &&
              (x.ide ?? "").trim().toLowerCase() ===
                (t.ide ?? "").trim().toLowerCase(),
          );
          if (existingIdx >= 0) {
            const existing = targets[existingIdx]!;
            if (existing.source === "chat_history") {
              targets[existingIdx] = t;
            } else if (existing.source !== "pending_prompt" && t.status) {
              const newRank = targetStatusRank(t.status);
              const oldRank = targetStatusRank(existing.status);
              const canUpgradeActive =
                !existing.status ||
                (oldRank < 2 && newRank > oldRank) ||
                (Boolean(t.sessionId) &&
                  t.sessionId === existing.sessionId &&
                  newRank > oldRank);
              if (canUpgradeActive) {
                targets[existingIdx] = {
                  ...existing,
                  status: t.status,
                  ...(t.sessionId ? { sessionId: t.sessionId } : {}),
                };
              } else if (!existing.sessionId && t.sessionId) {
                targets[existingIdx] = {
                  ...existing,
                  sessionId: t.sessionId,
                };
              }
            }
          }
        }
        return;
      }
      seenAgentIdeKeys.add(ideKey);
      seenAgentIds.add(agentKey);
      targets.push(t);
    };

    // 1. Active PromptBridge prompt bound to this mockup
    const activePrompts = aggregator.promptBridge
      .listPending({
        mockupId: entry.id,
        workspace: workspaceScope,
      })
      .filter((p) => isPromptVisibleForIde(p, ideFilter));
    for (const p of activePrompts) {
      pushTarget({
        agentId: p.agentId,
        agentLabel: p.agentLabel,
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
        ...(p.ide ? { ide: p.ide } : {}),
        status: "WAITING",
        source: "pending_prompt",
      });
    }

    // 2. Recent agents/sessions in CHAT.jsonl
    for (let i = chatMessages.length - 1; i >= 0; i--) {
      const m = chatMessages[i]!;
      if (hasIdeFilter && m.ide?.toLowerCase() !== normIde) continue;
      if (m.role === "agent") {
        pushTarget({
          agentId: m.authorId,
          agentLabel: m.authorLabel,
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          ...(m.ide ? { ide: m.ide } : {}),
          source: "chat_history",
        });
      } else if (m.role === "human" && m.targetAgentId) {
        pushTarget({
          agentId: m.targetAgentId,
          agentLabel: prettifyAgentLabel(m.targetAgentId),
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          ...(m.ide ? { ide: m.ide } : {}),
          source: "chat_history",
        });
      }
    }

    // 3. Active workspace discovered sessions + live RichAgentNode statuses
    const wsRoot = workspaceScope?.trim() || entry.scan_root;
    const discoveredSessions = await aggregator
      .discoverSessions({
        ...(wsRoot ? { workspace: wsRoot } : {}),
        ...(hasIdeFilter ? { ide: normIde } : {}),
        limit: 20,
      })
      .catch(() => []);
    const activeSessions = discoveredSessions
      .filter((s) => {
        if (s.sessionId.startsWith("prompt-") || s.sessionId.startsWith("mcp-")) {
          return false;
        }
        if (hasIdeFilter && s.ide.toLowerCase() !== normIde) return false;
        if (wsRoot) {
          const allWs = [
            ...(s.workspacePath ? [s.workspacePath] : []),
            ...s.workspaces,
          ];
          const wsMatch = allWs.some(
            (w) => pathMatchesRoot(w, wsRoot) || pathMatchesRoot(wsRoot, w),
          );
          if (wsMatch) return true;
        }
        return (
          Boolean(s.projectId) &&
          s.projectId!.toLowerCase() === entry.project.toLowerCase()
        );
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const nowTargetMs = Date.now();
    for (let si = 0; si < Math.min(8, activeSessions.length); si++) {
      const s = activeSessions[si]!;
      let snapAgents: RichSessionSnapshot["agents"] | undefined;
      if (
        si < 3 &&
        (nowTargetMs - s.mtimeMs <= 10 * 60_000 || s.isMultiAgent)
      ) {
        const snap = await getSessionSnapshotCached(s).catch(() => null);
        if (snap && snap.agents.length > 0) {
          snapAgents = snap.agents;
        }
      }
      if (snapAgents && snapAgents.length > 0) {
        for (const ag of snapAgents) {
          if (
            !ag.id ||
            ag.id === "human" ||
            ag.id === "system" ||
            ag.id === "doctor"
          ) {
            continue;
          }
          pushTarget({
            agentId: ag.id,
            agentLabel: ag.label || prettifyAgentLabel(ag.id),
            sessionId: s.sessionId,
            ide: s.ide,
            status: ag.status,
            source: "active_session",
          });
        }
        continue;
      }

      const events = aggregator.pushBus.getSessionEvents(s.sessionId);
      let foundInSession = false;
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]!;
        if (
          ev.agentId &&
          ev.agentId !== "human" &&
          ev.agentId !== "system" &&
          ev.agentId !== "doctor"
        ) {
          foundInSession = true;
          pushTarget({
            agentId: ev.agentId,
            agentLabel: ev.agentLabel || prettifyAgentLabel(ev.agentId),
            sessionId: s.sessionId,
            ide: s.ide,
            ...(s.status ? { status: s.status } : {}),
            source: "active_session",
          });
        }
      }
      if (!foundInSession) {
        pushTarget({
          agentId: "root",
          agentLabel: s.title || "Main Agent",
          sessionId: s.sessionId,
          ide: s.ide,
          ...(s.status ? { status: s.status } : {}),
          source: "active_session",
        });
      }
    }

    // 4. .agent-team/team.yaml roster agents for that project/workspace
    let teamRoot: string | undefined;
    try {
      teamRoot = resolveProject(entry.project, wsRoot, {
        allowDefaultFallback: false,
        requireBoard: false,
      }).root;
    } catch {
      teamRoot = wsRoot;
    }
    if (teamRoot) {
      const team = await discoverTeamDetailsCached([teamRoot], teamRoot, 15_000).catch(
        () => null,
      );
      for (const r of team?.roster ?? []) {
        pushTarget({
          agentId: r.id,
          agentLabel: r.name || prettifyAgentLabel(r.id),
          source: "team_roster",
        });
      }
    }

    return targets;
  };

  const pushStateToClient = async (
    client: SseClient,
    force = false,
  ): Promise<void> => {
    if (client.res.writableEnded || client.res.destroyed) {
      removeSseClient(client);
      return;
    }
    if (client.inFlight) return;
    client.inFlight = true;
    try {
      const payload = await aggregator.getSessionSnapshot(client.sessionId, {
        ide: client.ide,
        project: client.project,
        workspace: client.workspace,
        multiOnly: client.multiOnly,
      });
      const fullBody = {
        ...payload.snapshot,
        sessions: payload.sessions,
        board_projects: payload.boardProjects,
      };
      // Strip volatile server_time (and per-second ageSec / empty-session updatedAt) before hashing
      const hashableBody = {
        ...fullBody,
        server_time: undefined,
        ...(payload.snapshot.events.length === 0 ? { updatedAt: undefined } : {}),
        agents: payload.snapshot.agents.map(({ ageSec: _ageSec, ...rest }) => rest),
      };
      const payloadHash = JSON.stringify(hashableBody);
      if (!force && payloadHash === client.lastPayloadHash) {
        return;
      }
      client.lastPayloadHash = payloadHash;
      const serialized = JSON.stringify(fullBody);
      if (!safeWrite(client.res, `event: state\ndata: ${serialized}\n\n`)) {
        removeSseClient(client);
      }
    } catch {
      // Non-fatal push error
    } finally {
      client.inFlight = false;
    }
  };

  const broadcastDebounced = (): void => {
    if (sseClients.size === 0) return;
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      for (const client of [...sseClients]) {
        void pushStateToClient(client, false);
      }
    }, SSE_DEBOUNCE_MS);
  };

  const onPushIngest = (events?: EnrichedEvent[]): void => {
    broadcastDebounced();
    if (!events || events.length === 0) return;
    void (async () => {
      try {
        const entries = await getCachedScanEntries();
        const changedIds = mockupActivity.ingestEvents(events, entries);
        for (const id of changedIds) {
          const en = entries.find((e) => e.id === id);
          notifyMockupChanged(id, ["activity"], {
            slug: en?.slug,
            projectId: en?.project,
            absDir: en?.abs_dir,
            workspace: en?.scan_root,
          });
        }
      } catch {
        // Non-fatal mockup activity ingest error
      }
    })();
  };
  aggregator.pushBus.on("ingest", onPushIngest);
  const onPromptChange = (ev?: {
    type?: string;
    prompt?: PendingHumanPrompt;
    mirrorToMockupChat?: boolean;
  }): void => {
    broadcastDebounced();
    const prompt = ev?.prompt;
    if (!prompt?.mockupId) return;

    const evType = ev?.type;
    const mirrorToChat = ev?.mirrorToMockupChat !== false;
    notifyMockupChanged(prompt.mockupId, ["prompt"], {
      slug: prompt.mockupSlug,
      projectId: prompt.projectId,
      workspace: prompt.workspacePath,
    });

    promptMirrorChain = promptMirrorChain
      .then(async () => {
        const entry = await resolveMockupEntryByTarget(prompt.mockupId!, {
          project: prompt.projectId,
          workspace: prompt.workspacePath,
        });
        if (!entry) return;

        const promptRec = aggregator.promptBridge.getRecord(prompt.id);

        if (evType === "created") {
          mockupActivity.recordPromptCreated(entry, prompt, {
            autoAttributed: promptRec?.autoAttributed,
          });
          notifyMockupChanged(entry.id, ["prompt", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
          if (!mirrorToChat) return;
          const text = prompt.summary
            ? `${prompt.title}\n\n${prompt.summary}`
            : prompt.title;
          const msg = buildChatMessageRecord({
            mockupId: entry.id,
            slug: entry.slug,
            role: "agent",
            authorId: prompt.agentId,
            authorLabel: prompt.agentLabel,
            sessionId: prompt.sessionId,
            ide: prompt.ide,
            text,
            promptId: prompt.id,
            kind: "prompt",
            delivery: "logged",
            unreadByAgent: false,
            questions: prompt.questions,
          });
          await appendMockupChatMessage(entry, msg, {
            dedupeByPromptAndKind: { promptId: prompt.id, kind: "prompt" },
          });
          notifyMockupChanged(entry.id, ["chat", "prompt", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
        } else if (evType === "answered") {
          const needsFallback =
            Boolean(promptRec?.autoAttributed) ||
            !prompt.sessionId ||
            prompt.sessionId.startsWith("prompt-");
          const fallback = needsFallback
            ? await resolveFallbackSessionHint(
                entry.scan_root ?? prompt.workspacePath,
                prompt.ide,
                entry.project ?? prompt.projectId,
              )
            : null;
          if (
            mockupActivity.recordPromptAnswered(
              entry,
              { ...prompt, autoAttributed: promptRec?.autoAttributed },
              fallback,
            )
          ) {
            notifyMockupChanged(entry.id, ["prompt", "activity"], {
              slug: entry.slug,
              projectId: entry.project,
              absDir: entry.abs_dir,
            });
          }
          if (!mirrorToChat) return;
          const msg = buildChatMessageRecord({
            mockupId: entry.id,
            slug: entry.slug,
            role: "human",
            authorId: "human",
            authorLabel: "You",
            targetAgentId: prompt.agentId,
            sessionId: prompt.sessionId,
            ide: prompt.ide,
            text: prompt.answerText ?? "",
            promptId: prompt.id,
            kind: "answer",
            delivery: "answered_prompt",
            unreadByAgent: false,
            answers: prompt.answers as Record<string, string | string[]> | undefined,
          });
          await appendMockupChatMessage(entry, msg, {
            appendToFeedback: true,
            markPriorHumanReadByAgentId: prompt.agentId,
            dedupeByPromptAndKind: { promptId: prompt.id, kind: "answer" },
          });
          notifyMockupChanged(entry.id, ["chat", "feedback", "prompt", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
        } else if (evType === "canceled" || evType === "expired") {
          mockupActivity.recordPromptClosed(entry, prompt, evType);
          notifyMockupChanged(entry.id, ["prompt", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
          if (!mirrorToChat) return;
          const msg = buildChatMessageRecord({
            mockupId: entry.id,
            slug: entry.slug,
            role: "system",
            authorId: "system",
            authorLabel: "System",
            targetAgentId: prompt.agentId,
            sessionId: prompt.sessionId,
            ide: prompt.ide,
            text: `Prompt ${evType}: ${prompt.title}`,
            promptId: prompt.id,
            kind: "system",
            delivery: "logged",
            unreadByAgent: false,
          });
          await appendMockupChatMessage(entry, msg, {
            dedupeByPromptAndKind: { promptId: prompt.id, kind: "system" },
          });
          notifyMockupChanged(entry.id, ["chat", "prompt", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
        }
      })
      .catch(() => {
        // Non-fatal mockup chat mirror error
      });
  };
  aggregator.promptBridge.on("change", onPromptChange);

  const findMockupById = async (id: string): Promise<MockupEntry | null> => {
    return resolveMockupEntryByTarget(id);
  };

  const serveMockupAssetOrHtml = async (
    res: ServerResponse,
    mockupId: string,
    relAsset?: string,
  ): Promise<void> => {
    const entry = await findMockupById(mockupId);
    if (!entry) {
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
      return;
    }
    if (relAsset) {
      const resolved = await resolveMockupAsset(entry.abs_dir, relAsset);
      if (resolved.status !== 200 || !resolved.filePath) {
        sendBytes(
          res,
          resolved.status,
          "text/plain; charset=utf-8",
          resolved.status === 403 ? "Forbidden" : "Not Found",
        );
        return;
      }
      const ext = path.extname(resolved.filePath).toLowerCase();
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      const data = await fs.readFile(resolved.filePath);
      sendBytes(res, 200, mime, data);
      return;
    }

    try {
      const html = await fs.readFile(entry.file_path);
      sendBytes(res, 200, "text/html; charset=utf-8", html);
    } catch {
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
    }
  };

  const serveStaticWeb = async (
    res: ServerResponse,
    pathname: string,
  ): Promise<void> => {
    const clean = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = await resolveMockupAsset(webDir, clean);
    if (resolved.status === 200 && resolved.filePath) {
      const ext = path.extname(resolved.filePath).toLowerCase();
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      const data = await fs.readFile(resolved.filePath);
      sendBytes(res, 200, mime, data);
      return;
    }

    // SPA fallback to dist/web/index.html if present
    const indexPath = path.join(webDir, "index.html");
    try {
      const html = await fs.readFile(indexPath);
      sendBytes(res, 200, "text/html; charset=utf-8", html);
      return;
    } catch {
      // Fallback placeholder shell when dist/web is not yet built
      if (pathname === "/" || !pathname.includes(".")) {
        sendBytes(res, 200, "text/html; charset=utf-8", FALLBACK_STUDIO_HTML);
        return;
      }
      sendBytes(res, 404, "text/plain; charset=utf-8", "Not Found");
    }
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    req.on("error", (err) => {
      if (!isQuietSocketErr(err)) {
        process.stderr.write(`[agent-studio serve] req error: ${String(err)}\n`);
      }
    });
    res.on("error", (err) => {
      if (!isQuietSocketErr(err)) {
        process.stderr.write(`[agent-studio serve] res error: ${String(err)}\n`);
      }
    });

    const rawPathOnly = (req.url ?? "/").split("?")[0] ?? "/";
    const reqMethodUpper = (req.method ?? "GET").toUpperCase();
    // Prompt id extracted from the RAW path (before URL normalization) so
    // dot-segments / encoded separators can never retarget another prompt.
    let rawPromptId: string | undefined;
    if (rawPathOnly.startsWith("/api/prompts/")) {
      const rawRest = rawPathOnly.slice("/api/prompts/".length);
      const lowRest = rawRest.toLowerCase();
      if (
        rawRest.includes("..") ||
        rawRest.includes("\\") ||
        lowRest.includes("%2f") ||
        lowRest.includes("%5c") ||
        lowRest.includes("%2e%2e")
      ) {
        sendPromptJson(res, 400, { ok: false, error: "Invalid prompt id" });
        return;
      }
      let rawIdSeg = rawRest;
      if (reqMethodUpper === "POST") {
        if (rawRest.endsWith("/answer")) {
          rawIdSeg = rawRest.slice(0, -"/answer".length);
        } else if (rawRest.endsWith("/cancel")) {
          rawIdSeg = rawRest.slice(0, -"/cancel".length);
        }
      }
      let decodedPromptSeg: string;
      try {
        decodedPromptSeg = decodeURIComponent(rawIdSeg);
      } catch {
        sendPromptJson(res, 400, { ok: false, error: "Malformed URL path" });
        return;
      }
      if (reqMethodUpper !== "OPTIONS") {
        if (!isValidPromptIdSegment(decodedPromptSeg)) {
          sendPromptJson(res, 400, { ok: false, error: "Invalid prompt id" });
          return;
        }
        rawPromptId = decodedPromptSeg;
      }
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed URL path" });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "OPTIONS") {
      if (
        pathname === "/api/prompts" ||
        pathname.startsWith("/api/prompts/") ||
        pathname === "/api/mockups/chat" ||
        pathname.startsWith("/api/mockups/chat/") ||
        pathname === "/api/mockups/stub" ||
        pathname === "/api/workspace/init" ||
        pathname.startsWith("/api/workspace/uninstall") ||
        pathname.startsWith("/api/doctor/gitignore")
      ) {
        const originCheck = checkPromptOrigin(req, boundHost);
        if (!originCheck.allowed) {
          sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
          return;
        }
        res.writeHead(204, {
          ...(originCheck.origin
            ? {
                "Access-Control-Allow-Origin": originCheck.origin,
                Vary: "Origin",
              }
            : {}),
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        });
        res.end();
        return;
      }
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    // 0. GET /api/health (pure in-memory liveness + workspace SSE matching)
    if (method === "GET" && pathname === "/api/health") {
      const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
      let openSseClients = 0;
      let matchingSseClients = 0;
      let wsProjectId: string | null | undefined;
      const resolveWsProjectId = (): string | null => {
        if (wsProjectId === undefined) {
          try {
            wsProjectId = workspaceParam
              ? loadTeamManifest(path.resolve(workspaceParam)).project.id
              : null;
          } catch {
            wsProjectId = null;
          }
        }
        return wsProjectId;
      };
      for (const client of sseClients) {
        if (client.res.writableEnded || client.res.destroyed) continue;
        openSseClients++;
        let matches = false;
        if (!workspaceParam) {
          matches = true;
        } else if (client.workspace) {
          matches =
            pathMatchesRoot(workspaceParam, client.workspace) ||
            pathMatchesRoot(client.workspace, workspaceParam);
        } else if (client.project && client.project.toLowerCase() !== "all") {
          const pid = resolveWsProjectId();
          matches =
            (pid !== null && client.project === pid) ||
            pathMatchesRoot(workspaceParam, client.project);
        }
        if (matches) {
          matchingSseClients++;
        }
      }
      sendJson(res, 200, {
        ok: true,
        sseClients: openSseClients,
        matchingSseClients,
        hasActiveUi: matchingSseClients > 0,
        activePromptCount: aggregator.promptBridge.getActiveCount(),
      });
      return;
    }

    // 0b. Direct Human Prompt Bridge (/api/prompts*)
    if (method === "GET" && pathname === "/api/prompts") {
      const listOriginCheck = checkPromptOrigin(req, boundHost);
      if (!listOriginCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      const prompts = aggregator.promptBridge.listPending({
        sessionId: url.searchParams.get("session")?.trim() || undefined,
        ide: url.searchParams.get("ide")?.trim() || undefined,
        project: url.searchParams.get("project")?.trim() || undefined,
        workspace: url.searchParams.get("workspace")?.trim() || undefined,
      });
      sendPromptJson(res, 200, { ok: true, prompts }, listOriginCheck.origin);
      return;
    }

    if (method === "POST" && pathname === "/api/prompts") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_INGEST_BODY_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptJson(
            res,
            413,
            { ok: false, error: "Payload exceeds 512 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }
      const parsed = PromptBridgeCreateSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; "),
          },
          originCheck.origin,
        );
        return;
      }
      let createOpts:
        | {
            resolvedMockupId?: string;
            mockupSlug?: string;
            unreadFeedback?: MockupChatMessage[];
          }
        | undefined;
      if (parsed.data.mockupId) {
        const entry = await resolveMockupEntryByTarget(parsed.data.mockupId, {
          project: parsed.data.projectId,
          workspace: parsed.data.workspacePath,
        });
        let unreadFeedback: MockupChatMessage[] | undefined;
        if (entry) {
          const unreadSummary = await readMockupChatSummary(entry, {
            unreadOnly: true,
          }).catch(() => null);
          if (unreadSummary && unreadSummary.messages.length > 0) {
            unreadFeedback = unreadSummary.messages;
          }
        }
        createOpts = {
          resolvedMockupId: entry?.id ?? parsed.data.mockupId,
          mockupSlug: entry?.slug ?? deriveMockupSlug(parsed.data.mockupId),
          ...(unreadFeedback ? { unreadFeedback } : {}),
        };
      }
      const created = await aggregator.promptBridge.createPrompt(
        parsed.data,
        createOpts,
      );
      if (!created.ok) {
        sendPromptJson(
          res,
          created.statusCode,
          { ok: false, error: created.error },
          originCheck.origin,
        );
        return;
      }
      if (created.prompt.mockupId) {
        await promptMirrorChain.catch(() => undefined);
      }
      sendPromptJson(
        res,
        201,
        { ok: true, prompt: created.prompt },
        originCheck.origin,
      );
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/prompts/")) {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      const isAnswer = pathname.endsWith("/answer");
      const isCancel = !isAnswer && pathname.endsWith("/cancel");
      if (isAnswer || isCancel) {
        const rawId = rawPromptId ?? "";
        if (!isValidPromptIdSegment(rawId)) {
          sendPromptJson(
            res,
            400,
            { ok: false, error: "Invalid prompt id" },
            originCheck.origin,
          );
          return;
        }
        const maxBytes = isAnswer
          ? MAX_PROMPT_ANSWER_BYTES
          : MAX_PROMPT_CANCEL_BYTES;
        let body: unknown;
        try {
          body = await readJsonBody(req, maxBytes);
        } catch (err) {
          const code = err instanceof Error ? err.message : "";
          if (code === "PAYLOAD_TOO_LARGE") {
            sendPromptJson(
              res,
              413,
              {
                ok: false,
                error: isAnswer
                  ? "Payload exceeds 64 KB limit"
                  : "Payload exceeds 8 KB limit",
              },
              originCheck.origin,
            );
            return;
          }
          sendPromptJson(
            res,
            400,
            { ok: false, error: "Invalid JSON payload" },
            originCheck.origin,
          );
          return;
        }

        if (isAnswer) {
          const parsed = PromptBridgeAnswerSchema.safeParse(body);
          if (!parsed.success) {
            sendPromptJson(
              res,
              400,
              {
                ok: false,
                error: parsed.error.issues
                  .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
                  .join("; "),
              },
              originCheck.origin,
            );
            return;
          }
          const result = aggregator.promptBridge.answerPrompt(
            rawId,
            parsed.data,
          );
          if (!result.ok) {
            if (result.notFound) {
              sendPromptJson(
                res,
                404,
                { ok: false, error: "Prompt not found" },
                originCheck.origin,
              );
              return;
            }
            sendPromptJson(
              res,
              409,
              {
                ok: false,
                conflict: true,
                status: result.status,
                error: `Prompt already ${result.status}`,
                prompt: result.prompt,
              },
              originCheck.origin,
            );
            return;
          }
          if (result.prompt.mockupId) {
            await promptMirrorChain.catch(() => undefined);
          }
          sendPromptJson(
            res,
            200,
            { ok: true, prompt: result.prompt },
            originCheck.origin,
          );
          return;
        }

        const parsed = PromptBridgeCancelSchema.safeParse(body);
        if (!parsed.success) {
          sendPromptJson(
            res,
            400,
            {
              ok: false,
              error: parsed.error.issues
                .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
                .join("; "),
            },
            originCheck.origin,
          );
          return;
        }
        const result = aggregator.promptBridge.cancelPrompt(
          rawId,
          parsed.data.reason,
        );
        if (!result.ok) {
          if (result.notFound) {
            sendPromptJson(
              res,
              404,
              { ok: false, error: "Prompt not found" },
              originCheck.origin,
            );
            return;
          }
          sendPromptJson(
            res,
            409,
            {
              ok: false,
              conflict: true,
              status: result.status,
              error: `Prompt already ${result.status}`,
              prompt: result.prompt,
            },
            originCheck.origin,
          );
          return;
        }
        if (result.prompt.mockupId) {
          await promptMirrorChain.catch(() => undefined);
        }
        sendPromptJson(
          res,
          200,
          { ok: true, prompt: result.prompt },
          originCheck.origin,
        );
        return;
      }
    }

    if (method === "GET" && pathname.startsWith("/api/prompts/")) {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      const rawId = rawPromptId ?? "";
      if (!isValidPromptIdSegment(rawId)) {
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Invalid prompt id" },
          originCheck.origin,
        );
        return;
      }
      const rawWait = url.searchParams.get("waitMs");
      const parsedWait = rawWait !== null ? Number.parseInt(rawWait, 10) : 0;
      const waitMs = Number.isFinite(parsedWait)
        ? Math.max(0, Math.min(30_000, parsedWait))
        : 0;
      let prompt = aggregator.promptBridge.getPrompt(rawId);
      if (!prompt) {
        sendPromptJson(
          res,
          404,
          { ok: false, error: "Prompt not found" },
          originCheck.origin,
        );
        return;
      }
      if (waitMs > 0 && prompt.status === "pending") {
        const ac = new AbortController();
        const onClose = (): void => ac.abort();
        req.on("close", onClose);
        try {
          prompt = await aggregator.promptBridge.waitForResolution(
            rawId,
            waitMs,
            ac.signal,
          );
        } finally {
          req.off("close", onClose);
        }
      }
      if (!prompt) {
        sendPromptJson(
          res,
          404,
          { ok: false, error: "Prompt not found" },
          originCheck.origin,
        );
        return;
      }
      sendPromptJson(res, 200, { ok: true, prompt }, originCheck.origin);
      return;
    }

    // 1. GET /api/sessions
    if (method === "GET" && pathname === "/api/sessions") {
      const limitParam = url.searchParams.get("limit");
      const sessions = await aggregator.discoverSessions({
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: url.searchParams.get("workspace") ?? undefined,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        limit: limitParam ? Number.parseInt(limitParam, 10) : 100,
      });
      const projects = listProjects();
      sendJson(res, 200, { sessions, projects });
      return;
    }

    // 2. GET /api/state
    if (method === "GET" && pathname === "/api/state") {
      const payload = await aggregator.getSessionSnapshot(
        url.searchParams.get("session") ?? undefined,
        {
          ide: url.searchParams.get("ide") ?? undefined,
          project: url.searchParams.get("project") ?? undefined,
          workspace: url.searchParams.get("workspace") ?? undefined,
          multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        },
      );
      sendJson(res, 200, {
        ...payload.snapshot,
        sessions: payload.sessions,
        board_projects: payload.boardProjects,
      });
      return;
    }

    // 2a. GET /api/telemetry/breakdown
    if (method === "GET" && pathname === "/api/telemetry/breakdown") {
      const rawWindow = url.searchParams.get("window")?.trim() || "session";
      if (
        rawWindow !== "session" &&
        rawWindow !== "24h" &&
        rawWindow !== "7d" &&
        rawWindow !== "all"
      ) {
        sendJson(res, 400, {
          ok: false,
          error: `Invalid window "${rawWindow}". Expected session, 24h, 7d, or all.`,
        });
        return;
      }
      const result = await aggregator.getUsageBreakdown({
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: url.searchParams.get("workspace") ?? undefined,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        sessionId:
          url.searchParams.get("session") ??
          url.searchParams.get("sessionId") ??
          undefined,
        agentId:
          url.searchParams.get("agent") ??
          url.searchParams.get("agentId") ??
          undefined,
        window: rawWindow,
      });
      sendJson(res, 200, {
        ok: true,
        ...result,
      });
      return;
    }

    // 2a-1. GET /api/usage/insights
    if (method === "GET" && pathname === "/api/usage/insights") {
      const rawWindow = url.searchParams.get("window")?.trim() || "7d";
      if (
        !(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(rawWindow)
      ) {
        sendJson(res, 400, {
          ok: false,
          error: `Invalid window "${rawWindow}". Expected 24h, 7d, 30d, or all.`,
        });
        return;
      }
      const rawLimit = url.searchParams.get("limit")?.trim();
      let limit = DEFAULT_INSIGHTS_LIMIT;
      if (rawLimit) {
        const parsedLimit = Number(rawLimit);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid limit "${rawLimit}". Expected integer between 1 and ${MAX_INSIGHTS_SESSIONS}.`,
          });
          return;
        }
        limit = Math.min(MAX_INSIGHTS_SESSIONS, Math.round(parsedLimit));
      }
      const result = await aggregator.getUsageInsights({
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: url.searchParams.get("workspace") ?? undefined,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        window: rawWindow as UsageInsightsWindow,
        limit,
      });
      sendJson(res, 200, result);
      return;
    }

    // 2a-2. GET /api/usage/retrospective
    if (method === "GET" && pathname === "/api/usage/retrospective") {
      const rawBaselineWindow =
        url.searchParams.get("baselineWindow")?.trim() ||
        url.searchParams.get("window")?.trim() ||
        "7d";
      if (
        !(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(
          rawBaselineWindow,
        )
      ) {
        sendJson(res, 400, {
          ok: false,
          error: `Invalid baselineWindow "${rawBaselineWindow}". Expected 24h, 7d, 30d, or all.`,
        });
        return;
      }
      const packet = await aggregator.getSessionRetrospective({
        sessionId:
          url.searchParams.get("session") ??
          url.searchParams.get("sessionId") ??
          undefined,
        baselineWindow: rawBaselineWindow as UsageInsightsWindow,
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: url.searchParams.get("workspace") ?? undefined,
      });
      if (!packet.ok) {
        sendJson(res, 404, packet);
        return;
      }
      sendJson(res, 200, packet);
      return;
    }

    // 2a-3. GET /api/retrospectives
    if (method === "GET" && pathname === "/api/retrospectives") {
      const projectParam = url.searchParams.get("project") ?? undefined;
      const workspaceParam = url.searchParams.get("workspace") ?? undefined;
      const requestedFile = url.searchParams.get("file") ?? undefined;
      const rawLimit = url.searchParams.get("limit")?.trim();
      let limit = DEFAULT_RETROSPECTIVE_FILES_LIMIT;
      if (rawLimit) {
        const parsedLimit = Number(rawLimit);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid limit "${rawLimit}". Expected integer between 1 and ${MAX_RETROSPECTIVE_FILES_LIMIT}.`,
          });
          return;
        }
        limit = Math.min(
          MAX_RETROSPECTIVE_FILES_LIMIT,
          Math.round(parsedLimit),
        );
      }

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveModelProjectContext(
          projectParam,
          workspaceParam,
          options.extraWorkspaces,
        );
      } catch (err) {
        sendJson(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (
        projectParam &&
        projectParam.trim() &&
        projectParam.trim().toLowerCase() !== "all" &&
        workspaceParam &&
        workspaceParam.trim()
      ) {
        try {
          const proj = resolveProject(projectParam.trim());
          if (!pathMatchesRoot(path.resolve(workspaceParam.trim()), proj.root)) {
            sendJson(res, 403, {
              ok: false,
              error: `Workspace path "${workspaceParam}" escapes project "${proj.id}".`,
            });
            return;
          }
        } catch {
          // Non-registered project id; continue with resolved workspace root.
        }
      }

      try {
        const retrospectives = await listRetrospectiveRecords(
          ctx.projectRoot,
          limit,
          requestedFile,
        );
        sendJson(res, 200, {
          ok: true,
          projectId: ctx.projectId,
          projectRoot: ctx.projectRoot,
          retrospectives,
        });
      } catch (err) {
        if (err instanceof RetrospectiveContainmentError) {
          sendJson(res, 403, {
            ok: false,
            error: err.message,
          });
          return;
        }
        throw err;
      }
      return;
    }

    // 2b. GET /api/event-body
    if (method === "GET" && pathname === "/api/event-body") {
      const session = url.searchParams.get("session")?.trim();
      const eventId = url.searchParams.get("event")?.trim();
      if (!session || !eventId) {
        sendJson(res, 400, {
          ok: false,
          error: "Missing session or event query parameter",
        });
        return;
      }
      const entry = await aggregator.getEventBody({
        sessionId: session,
        eventId,
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: url.searchParams.get("workspace") ?? undefined,
      });
      if (!entry) {
        sendJson(res, 404, {
          ok: false,
          error: "Event body not found",
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        sessionId: session,
        eventId,
        body: entry.body,
        truncated: entry.truncated,
        byteLength: entry.byteLength,
      });
      return;
    }

    // 3. GET /api/stream (SSE)
    if (method === "GET" && pathname === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      safeWrite(res, ": connected\n\n");

      const client: SseClient = {
        res,
        sessionId: url.searchParams.get("session") ?? undefined,
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: url.searchParams.get("workspace") ?? undefined,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        lastPayloadHash: "",
      };
      const wasEmpty = sseClients.size === 0;
      sseClients.add(client);

      req.on("close", () => {
        removeSseClient(client);
      });

      if (wasEmpty) {
        await pollMockupChanges(true);
      }

      await pushStateToClient(client, true);
      return;
    }

    // 4. POST /api/ingest
    if (method === "POST" && pathname === "/api/ingest") {
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_INGEST_BODY_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendJson(res, 413, { ok: false, error: "Payload exceeds 512 KB limit" });
          return;
        }
        sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }

      const items = Array.isArray(body)
        ? body
        : body &&
            typeof body === "object" &&
            Array.isArray((body as { events?: unknown }).events)
          ? ((body as { events: unknown[] }).events)
          : [body];

      try {
        const result = aggregator.ingest(items);
        const advisory = aggregator.evaluateIngestAdvisory(result.events);
        sendJson(res, 202, {
          ok: true,
          accepted: result.accepted,
          deduped: result.deduped,
          ...(advisory ? { advisory } : {}),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 5. GET /api/projects
    if (method === "GET" && pathname === "/api/projects") {
      sendJson(res, 200, { projects: listProjects() });
      return;
    }

    // 5b. GET /api/workspace/status
    if (method === "GET" && pathname === "/api/workspace/status") {
      const workspaceParam = url.searchParams.get("workspace");
      const projectParam = url.searchParams.get("project");
      const ideRaw = url.searchParams.get("ide")?.trim();
      const parsedIde = ideRaw ? IdeTargetSchema.safeParse(ideRaw) : null;
      const ide = parsedIde?.success ? parsedIde.data : undefined;

      try {
        const targetRoot = resolveWorkspaceTargetRoot({
          workspace: workspaceParam,
          project: projectParam,
          extraWorkspaces: options.extraWorkspaces,
        });
        const status = inspectWorkspaceSetup(
          targetRoot,
          ide ? { ide } : undefined,
        );
        sendJson(res, 200, { ok: true, status });
      } catch (err) {
        if (err instanceof WorkspaceNotConfiguredError) {
          sendJson(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.message,
            workspaceStatus: err.status,
          });
        } else {
          sendJson(res, 404, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    // 5c. POST /api/workspace/init
    if (method === "POST" && pathname === "/api/workspace/init") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptJson(
          res,
          msg === "PAYLOAD_TOO_LARGE" ? 413 : 400,
          {
            ok: false,
            error:
              msg === "PAYLOAD_TOO_LARGE"
                ? "Payload exceeds 64 KB limit"
                : "Invalid JSON payload",
          },
          originCheck.origin,
        );
        return;
      }

      const parsedBody = WorkspaceInitRequestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsedBody.error.issues.map((i) => i.message).join("; "),
          },
          originCheck.origin,
        );
        return;
      }

      const input = parsedBody.data;
      const targetRoot = path.resolve(
        input.workspace?.trim() ||
          options.extraWorkspaces?.[0] ||
          process.cwd(),
      );

      if (isProtectedWorkspaceRoot(targetRoot)) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            errorCode: "PROTECTED_ROOT",
            error: `Refusing to initialize protected root directory: ${targetRoot}`,
          },
          originCheck.origin,
        );
        return;
      }

      if (
        !fsSync.existsSync(targetRoot) ||
        !fsSync.statSync(targetRoot).isDirectory()
      ) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            errorCode: "INVALID_WORKSPACE",
            error: `Workspace path does not exist or is not a directory: ${targetRoot}`,
          },
          originCheck.origin,
        );
        return;
      }

      const initArgs = ["--project", targetRoot, "--non-interactive", "--quiet"];
      if (input.ides && input.ides.length > 0) {
        initArgs.push("--ides", input.ides.join(","));
      }
      if (input.projectId?.trim()) {
        initArgs.push("--id", input.projectId.trim());
      }
      if (input.projectTitle?.trim()) {
        initArgs.push("--title", input.projectTitle.trim());
      }
      if (input.force) {
        initArgs.push("--force");
      }

      try {
        const result = await runInit(initArgs, { setExitCode: false });
        clearTeamDetailsCache();
        sendPromptJson(
          res,
          200,
          {
            ok: true,
            status: inspectWorkspaceSetup(targetRoot),
            result,
          },
          originCheck.origin,
        );
      } catch (err) {
        sendPromptJson(
          res,
          500,
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          originCheck.origin,
        );
      }
      return;
    }

    // 5d. POST /api/workspace/uninstall/preview
    if (method === "POST" && pathname === "/api/workspace/uninstall/preview") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptJson(
          res,
          msg === "PAYLOAD_TOO_LARGE" ? 413 : 400,
          {
            ok: false,
            error:
              msg === "PAYLOAD_TOO_LARGE"
                ? "Payload exceeds 64 KB limit"
                : "Invalid JSON payload",
          },
          originCheck.origin,
        );
        return;
      }

      const parsedBody = WorkspaceUninstallPreviewSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsedBody.error.issues.map((i) => i.message).join("; "),
          },
          originCheck.origin,
        );
        return;
      }

      const input = parsedBody.data;
      try {
        const projectRoot =
          input.scope === "global"
            ? undefined
            : resolveWorkspaceTargetRoot({
                workspace: input.workspace,
                project: input.project,
                extraWorkspaces: options.extraWorkspaces,
              });
        const plan = planUninstall({
          projectRoot,
          scope: input.scope,
          boardHandling: input.boardHandling,
          preserveModified: input.preserveModified,
        });
        sendPromptJson(res, 200, { ok: true, plan }, originCheck.origin);
      } catch (err) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          originCheck.origin,
        );
      }
      return;
    }

    // 5e. POST /api/workspace/uninstall
    if (method === "POST" && pathname === "/api/workspace/uninstall") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptJson(
          res,
          msg === "PAYLOAD_TOO_LARGE" ? 413 : 400,
          {
            ok: false,
            error:
              msg === "PAYLOAD_TOO_LARGE"
                ? "Payload exceeds 64 KB limit"
                : "Invalid JSON payload",
          },
          originCheck.origin,
        );
        return;
      }

      const parsedBody = WorkspaceUninstallExecuteSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsedBody.error.issues.map((i) => i.message).join("; "),
          },
          originCheck.origin,
        );
        return;
      }

      const input = parsedBody.data;
      if (input.confirm !== true) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            errorCode: "CONFIRMATION_REQUIRED",
            error: "Uninstall requires confirm: true.",
          },
          originCheck.origin,
        );
        return;
      }

      try {
        const projectRoot =
          input.scope === "global"
            ? undefined
            : resolveWorkspaceTargetRoot({
                workspace: input.workspace,
                project: input.project,
                extraWorkspaces: options.extraWorkspaces,
              });
        const result = await executeUninstall({
          projectRoot,
          scope: input.scope,
          boardHandling: input.boardHandling,
          preserveModified: input.preserveModified,
          expectedPlanHash: input.planHash,
          confirm: true,
        });
        clearTeamDetailsCache();
        const workspaceStatus = projectRoot
          ? inspectWorkspaceSetup(projectRoot)
          : undefined;
        sendPromptJson(
          res,
          200,
          {
            ok: true,
            result,
            ...(workspaceStatus ? { workspaceStatus } : {}),
          },
          originCheck.origin,
        );
      } catch (err) {
        if (err instanceof UninstallPlanStaleError) {
          sendPromptJson(
            res,
            409,
            {
              ok: false,
              errorCode: "PLAN_STALE",
              error: err.message,
              plan: err.plan,
            },
            originCheck.origin,
          );
          return;
        }
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          originCheck.origin,
        );
      }
      return;
    }

    // 6. GET /api/board
    if (method === "GET" && pathname === "/api/board") {
      try {
        const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
        const projectParam = url.searchParams.get("project")?.trim() || undefined;
        const ref =
          projectParam && projectParam.toLowerCase() !== "all"
            ? projectParam
            : workspaceParam;
        const allowDefaultFallback =
          !workspaceParam && (!projectParam || projectParam.toLowerCase() === "all");
        const project = resolveProject(ref, workspaceParam, {
          allowDefaultFallback,
          requireBoard: true,
        });
        const ctx = { project };
        const [board, statusRes, gateRes, runsRes] = await Promise.all([
          readBoard(project.boardPath),
          boardStatus(ctx, {
            sprint: url.searchParams.get("sprint") ?? undefined,
            showDone: parseBoolParam(url.searchParams.get("showDone")),
          }),
          boardGate(ctx),
          testrunList(ctx, { limit: 25 }),
        ]);
        sendJson(res, 200, {
          project: {
            id: project.id,
            title: project.title,
            root: project.root,
            qaGateRequired: project.qaGateRequired,
          },
          board,
          status: statusRes.data,
          gate: gateRes.data,
          testruns: runsRes.data,
        });
      } catch (err) {
        if (err instanceof WorkspaceNotConfiguredError) {
          sendJson(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.status.friendlyMessage,
            workspaceStatus: err.status,
          });
        } else {
          sendJson(res, 404, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    // 6a. Context Pool REST API (GET /api/context-pool, POST /api/context-pool/pack, POST /api/context-pool/invalidate)
    const resolveContextPoolHttpProject = (
      projectRaw?: string | null,
      workspaceRaw?: string | null,
    ) => {
      const workspaceParam = workspaceRaw?.trim() || undefined;
      const projectParam = projectRaw?.trim() || undefined;
      const projectIsAll =
        !projectParam || projectParam.toLowerCase() === "all";
      const ref = !projectIsAll ? projectParam : workspaceParam;
      const allowDefaultFallback = !workspaceParam && projectIsAll;
      try {
        const project = resolveProject(ref, workspaceParam, {
          allowDefaultFallback,
          requireBoard: false,
        });
        if (!projectIsAll && workspaceParam) {
          if (!pathMatchesRoot(path.resolve(workspaceParam), project.root)) {
            sendJson(res, 403, {
              ok: false,
              error: `Workspace path "${workspaceParam}" escapes project "${project.id}".`,
            });
            return null;
          }
        }
        return project;
      } catch (err) {
        if (err instanceof WorkspaceNotConfiguredError) {
          sendJson(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.status.friendlyMessage,
            workspaceStatus: err.status,
          });
        } else {
          sendJson(res, 404, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return null;
      }
    };

    if (method === "GET" && pathname === "/api/context-pool") {
      const project = resolveContextPoolHttpProject(
        url.searchParams.get("project"),
        url.searchParams.get("workspace"),
      );
      if (!project) return;

      const rawKind = url.searchParams.get("kind")?.trim() || undefined;
      let kind: ContextPoolEntryKind | undefined;
      if (rawKind) {
        if (!(CONTEXT_POOL_ENTRY_KINDS as readonly string[]).includes(rawKind)) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid kind "${rawKind}". Expected one of: ${CONTEXT_POOL_ENTRY_KINDS.join(", ")}.`,
          });
          return;
        }
        kind = rawKind as ContextPoolEntryKind;
      }

      const listRes = await poolList(project.root, project.id, {
        includeStale: parseBoolParam(url.searchParams.get("includeStale")),
        kind,
        sprint: url.searchParams.get("sprint")?.trim() || undefined,
        itemId: url.searchParams.get("itemId")?.trim() || undefined,
        q: url.searchParams.get("q")?.trim() || undefined,
      });

      sendJson(res, 200, {
        ok: true,
        projectId: project.id,
        workspaceRoot: project.root,
        poolPath: listRes.poolPath,
        stats: listRes.stats,
        hitRate: listRes.hitRate,
        counts: listRes.counts,
        entries: listRes.entries,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/context-pool/pack") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_CONTEXT_POOL_PACK_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendJson(res, 413, {
            ok: false,
            error: "Payload exceeds 64 KB limit",
          });
          return;
        }
        sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }

      const parsed = ContextPoolPackBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, {
          ok: false,
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        });
        return;
      }

      const project = resolveContextPoolHttpProject(
        parsed.data.project ?? url.searchParams.get("project"),
        parsed.data.workspace ?? url.searchParams.get("workspace"),
      );
      if (!project) return;

      try {
        const packRes = await poolPack(project.root, project.id, {
          keys: parsed.data.keys,
          kinds: parsed.data.kinds,
          tags: parsed.data.tags,
          tagMatch: parsed.data.tagMatch,
          sprint: parsed.data.sprint,
          itemId: parsed.data.itemId,
          pathPrefix: parsed.data.pathPrefix,
          maxTokens: parsed.data.maxTokens,
          trackHit: parsed.data.trackHit ?? false,
        });
        sendJson(res, 200, {
          ok: true,
          projectId: project.id,
          workspaceRoot: project.root,
          ...packRes,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/context-pool/invalidate") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_CONTEXT_POOL_INVALIDATE_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendJson(res, 413, {
            ok: false,
            error: "Payload exceeds 16 KB limit",
          });
          return;
        }
        sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }

      const parsed = ContextPoolInvalidateBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, {
          ok: false,
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        });
        return;
      }

      const project = resolveContextPoolHttpProject(
        parsed.data.project ?? url.searchParams.get("project"),
        parsed.data.workspace ?? url.searchParams.get("workspace"),
      );
      if (!project) return;

      try {
        const invRes = await poolInvalidate(project.root, project.id, {
          mode: parsed.data.mode,
          key: parsed.data.key,
        });

        const ssePayload = JSON.stringify({
          projectId: project.id,
          workspaceRoot: project.root,
          mode: invRes.mode,
          removedKeys: invRes.removedKeys,
          removedCount: invRes.removedCount,
          remainingCount: invRes.remainingCount,
        });
        for (const client of [...sseClients]) {
          const matchesWs =
            !client.workspace ||
            pathMatchesRoot(client.workspace, project.root) ||
            pathMatchesRoot(project.root, client.workspace);
          const matchesProj =
            !client.project ||
            client.project.toLowerCase() === "all" ||
            client.project === project.id ||
            pathMatchesRoot(project.root, client.project);
          if (matchesWs && matchesProj) {
            if (!safeWrite(client.res, `event: context_pool\ndata: ${ssePayload}\n\n`)) {
              sseClients.delete(client);
            }
          }
        }

        const epoch = Date.now() / 1000;
        const summary = `context_pool.invalidate (${invRes.mode}): removed ${invRes.removedCount}`;
        const ev: EnrichedEvent = {
          id: computeDeterministicEventId({
            ide: "mcp",
            sessionId: "studio-ui",
            agentId: "studio-ui",
            kind: "tool_end",
            toolName: "context_pool",
            epoch,
            summary,
          }),
          ts: toIsoUtc(epoch),
          epoch,
          ide: "mcp",
          channel: "mcp",
          sessionId: "studio-ui",
          projectId: project.id,
          workspacePath: project.root,
          agentId: "studio-ui",
          kind: "tool_end",
          toolName: "context_pool",
          summary,
          payload: {
            tool: "context_pool",
            op: "invalidate",
            mode: invRes.mode,
            removedCount: invRes.removedCount,
            remainingCount: invRes.remainingCount,
          },
        };
        aggregator.ingest([ev]);

        sendJson(res, 200, {
          ok: true,
          projectId: project.id,
          workspaceRoot: project.root,
          mode: invRes.mode,
          removedKeys: invRes.removedKeys,
          removedCount: invRes.removedCount,
          remainingCount: invRes.remainingCount,
          stats: invRes.stats,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 6b. GET /api/team
    if (method === "GET" && pathname === "/api/team") {
      const projectParam = url.searchParams.get("project") ?? undefined;
      const workspaceParam = url.searchParams.get("workspace") ?? undefined;
      let resolvedRoot: string | undefined;
      if (projectParam && projectParam.toLowerCase() !== "all") {
        try {
          resolvedRoot = resolveProject(projectParam, undefined, {
            allowDefaultFallback: false,
            requireBoard: false,
          }).root;
        } catch {
          resolvedRoot = undefined;
        }
      } else if (!workspaceParam) {
        try {
          resolvedRoot = resolveProject(undefined, undefined, {
            allowDefaultFallback: true,
            requireBoard: false,
          }).root;
        } catch {
          resolvedRoot = options.extraWorkspaces?.[0] ?? process.cwd();
        }
      }
      const hasExplicitScope = Boolean(
        workspaceParam || (projectParam && projectParam.toLowerCase() !== "all"),
      );
      const primaryRoot = workspaceParam || resolvedRoot || process.cwd();
      const workspaceRoots = [
        ...(workspaceParam ? [workspaceParam] : []),
        ...(resolvedRoot ? [resolvedRoot] : []),
        ...(hasExplicitScope ? [] : (options.extraWorkspaces ?? [])),
      ];
      const details = await discoverTeamDetailsCached(
        workspaceRoots,
        primaryRoot,
        15_000,
      );
      const workspaceStatus = inspectWorkspaceSetup(primaryRoot);
      sendJson(res, 200, {
        ...details,
        workspaceStatus,
      });
      return;
    }

    // 6c. GET /api/model-index
    if (method === "GET" && pathname === "/api/model-index") {
      const rawIde = url.searchParams.get("ide")?.trim();
      let ideFilter: IdeTarget | undefined;
      if (rawIde) {
        const parsedIde = IdeTargetSchema.safeParse(rawIde);
        if (!parsedIde.success) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid ide parameter "${rawIde}".`,
          });
          return;
        }
        ideFilter = parsedIde.data;
      }

      try {
        const ctx = resolveModelProjectContext(
          url.searchParams.get("project") ?? undefined,
          url.searchParams.get("workspace") ?? undefined,
          options.extraWorkspaces,
        );
        sendJson(
          res,
          200,
          buildModelIndexSnapshot(ctx.projectId, ctx.projectRoot, ideFilter),
        );
      } catch (err) {
        sendJson(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 6d. PUT /api/model-index & PATCH /api/model-index
    if ((method === "PUT" || method === "PATCH") && pathname === "/api/model-index") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJson(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = ModelIndexMutationSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJson(res, 400, {
          ok: false,
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
        });
        return;
      }
      const input = parsedBody.data;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveModelProjectContext(
          input.project ?? url.searchParams.get("project") ?? undefined,
          input.workspace ?? url.searchParams.get("workspace") ?? undefined,
          options.extraWorkspaces,
        );
      } catch (err) {
        sendJson(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (input.scope === "workspace") {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        if (!wsStatus.hasTeamYaml && !input.create) {
          sendJson(res, 404, {
            ok: false,
            errorCode: "WORKSPACE_NOT_CONFIGURED",
            error: wsStatus.friendlyMessage,
            workspaceStatus: wsStatus,
          });
          return;
        }
      }

      const targetPath =
        input.scope === "global"
          ? getGlobalModelIndexPath()
          : getWorkspaceModelIndexPath(ctx.projectRoot);
      const nowIso = new Date().toISOString();

      await updateModelIndexOverlay(targetPath, (current) => {
        if (method === "PUT") {
          return {
            ...input.patch,
            schemaVersion: 1,
            updatedAt: nowIso,
            updatedBy: input.patch.updatedBy ?? "api",
          };
        }
        return mergeOverlayPatch(current, input.patch, "api", nowIso);
      });

      let compileResult: CompileResult | undefined;
      if (
        input.scope === "workspace" &&
        input.sync &&
        fsSync.existsSync(getTeamYamlPath(ctx.projectRoot))
      ) {
        compileResult = compileTeam(ctx.projectRoot);
      }

      clearTeamDetailsCache();
      const snapshot = buildModelIndexSnapshot(
        ctx.projectId,
        ctx.projectRoot,
        input.ide,
      );
      sendJson(res, 200, {
        ...snapshot,
        ...(compileResult ? { compileResult } : {}),
      });
      return;
    }

    // 6e. POST /api/model-index/discover
    if (method === "POST" && pathname === "/api/model-index/discover") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJson(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = DiscoverModelsPayloadSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJson(res, 400, {
          ok: false,
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
        });
        return;
      }
      const input = parsedBody.data;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveModelProjectContext(
          input.project ?? url.searchParams.get("project") ?? undefined,
          input.workspace ?? url.searchParams.get("workspace") ?? undefined,
          options.extraWorkspaces,
        );
      } catch (err) {
        sendJson(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (input.scope === "workspace") {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        if (!wsStatus.hasTeamYaml && !input.create) {
          sendJson(res, 404, {
            ok: false,
            errorCode: "WORKSPACE_NOT_CONFIGURED",
            error: wsStatus.friendlyMessage,
            workspaceStatus: wsStatus,
          });
          return;
        }
      }

      const targetPath =
        input.scope === "global"
          ? getGlobalModelIndexPath()
          : getWorkspaceModelIndexPath(ctx.projectRoot);
      const nowIso = new Date().toISOString();

      let counts = { count: 0, added: 0, updated: 0, markedUnavailable: 0 };
      await updateModelIndexOverlay(targetPath, (current) => {
        const applied = applyDiscoveredModels(current, {
          ide: input.ide,
          models: input.models,
          source: input.source,
          updatedBy: input.source === "vscode-lm" ? "vscode-lm" : "api",
          nowIso,
        });
        counts = {
          count: applied.count,
          added: applied.added,
          updated: applied.updated,
          markedUnavailable: applied.markedUnavailable,
        };
        return applied.overlay;
      });

      clearTeamDetailsCache();
      const effective = resolveEffectiveModelIndex({
        projectRoot: ctx.projectRoot,
        useGlobal: true,
        ignoreMalformedGlobal: true,
      });

      sendJson(res, 200, {
        ok: true,
        ide: input.ide,
        scope: input.scope,
        ...counts,
        effective,
      });
      return;
    }

    // 6f. PATCH /api/team/routing
    if (method === "PATCH" && pathname === "/api/team/routing") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJson(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = PatchTeamRoutingSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJson(res, 400, {
          ok: false,
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
        });
        return;
      }
      const input = parsedBody.data;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveModelProjectContext(
          input.project ?? url.searchParams.get("project") ?? undefined,
          input.workspace ?? url.searchParams.get("workspace") ?? undefined,
          options.extraWorkspaces,
        );
      } catch (err) {
        sendJson(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const teamYamlPath = getTeamYamlPath(ctx.projectRoot);
      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJson(res, 404, {
          ok: false,
          errorCode: "WORKSPACE_NOT_CONFIGURED",
          error: wsStatus.friendlyMessage,
          workspaceStatus: wsStatus,
        });
        return;
      }

      try {
        await withTeamYamlLock(teamYamlPath, (manifest) => {
          if (input.workflow) {
            const wf = input.workflow;
            if (wf.humanQuestions !== undefined) {
              manifest.workflow.humanQuestions = wf.humanQuestions;
            }
            const mr = (manifest.workflow.modelRouting ??= {
              policy: "prefer-fallback",
              respectBuiltInOrchestrators: true,
              allowSubagentModelHints: true,
              copilotHandoffModels: false,
              selectionPriority: ["accuracy", "cost", "speed"],
            });
            if (wf.policy !== undefined) {
              mr.policy = wf.policy;
            }
            if (wf.respectBuiltInOrchestrators !== undefined) {
              mr.respectBuiltInOrchestrators = wf.respectBuiltInOrchestrators;
            }
            if (wf.allowSubagentModelHints !== undefined) {
              mr.allowSubagentModelHints = wf.allowSubagentModelHints;
            }
            if (wf.copilotHandoffModels !== undefined) {
              mr.copilotHandoffModels = wf.copilotHandoffModels;
            }
            if (wf.idePolicies) {
              mr.idePolicies ??= {};
              for (const ide of ALL_IDES) {
                const pol = wf.idePolicies[ide];
                if (pol === undefined) continue;
                if (pol === null) {
                  delete mr.idePolicies[ide];
                } else {
                  mr.idePolicies[ide] = pol;
                }
              }
              if (Object.keys(mr.idePolicies).length === 0) {
                delete mr.idePolicies;
              }
            }
          }

          if (input.role) {
            const roleEntry = manifest.roster.find(
              (r) => r.id === input.role!.id,
            );
            if (!roleEntry) {
              throw new Error(`ROLE_NOT_FOUND:${input.role.id}`);
            }
            if (input.role.modelTier !== undefined) {
              if (input.role.modelTier === null) {
                delete roleEntry.modelTier;
              } else {
                roleEntry.modelTier = input.role.modelTier;
              }
            }
            if (input.role.modelPolicy !== undefined) {
              if (input.role.modelPolicy === null) {
                delete roleEntry.modelPolicy;
              } else {
                roleEntry.modelPolicy = input.role.modelPolicy;
              }
            }
            if (input.role.models !== undefined) {
              if (input.role.models === null) {
                delete roleEntry.models;
              } else {
                roleEntry.models ??= {};
                for (const ide of ALL_IDES) {
                  const val = input.role.models[ide];
                  if (val === undefined) continue;
                  if (val === null) {
                    delete roleEntry.models[ide];
                  } else {
                    roleEntry.models[ide] = val;
                  }
                }
                if (Object.keys(roleEntry.models).length === 0) {
                  delete roleEntry.models;
                }
              }
            }
          }
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("ROLE_NOT_FOUND:")) {
          sendJson(res, 404, {
            ok: false,
            error: `Role "${msg.slice("ROLE_NOT_FOUND:".length)}" not found in team.yaml`,
          });
          return;
        }
        throw err;
      }

      const compileResult = input.sync
        ? compileTeam(ctx.projectRoot)
        : undefined;
      clearTeamDetailsCache();
      const snapshot = buildModelIndexSnapshot(
        ctx.projectId,
        ctx.projectRoot,
        input.ide,
      );
      sendJson(res, 200, {
        ok: true,
        routing: snapshot.routing,
        effective: snapshot.effective,
        layers: snapshot.layers,
        ...(compileResult ? { compileResult } : {}),
      });
      return;
    }

    // 7. GET /api/mockups
    if (method === "GET" && pathname === "/api/mockups") {
      const workspaceParam = url.searchParams.get("workspace") ?? undefined;
      const projectParam = url.searchParams.get("project") ?? undefined;
      const ideParam = url.searchParams.get("ide") ?? undefined;
      const activePrompts = aggregator.promptBridge
        .listPending({
          workspace: workspaceParam,
          project: projectParam,
        })
        .filter((p) => isPromptVisibleForIde(p, ideParam));
      const result = await discoverMockups({
        extraMockupDirs,
        workspaceRoots: options.extraWorkspaces,
        workspace: workspaceParam,
        project: projectParam,
        ide: ideParam,
        selectedId: url.searchParams.get("id") ?? undefined,
        activePrompts,
        getActivity: (mockupId, ide) =>
          mockupActivity.getActivity(mockupId, ide),
      });
      sendJson(res, 200, result);
      return;
    }

    // 7b. GET /api/mockups/chat
    if (method === "GET" && pathname === "/api/mockups/chat") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      const id = url.searchParams.get("id")?.trim() ?? "";
      if (!id) {
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Missing id query parameter" },
          originCheck.origin,
        );
        return;
      }
      if (id.includes("..") || id.includes("\u0000")) {
        sendPromptJson(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }
      const project = url.searchParams.get("project")?.trim() || undefined;
      const workspace = url.searchParams.get("workspace")?.trim() || undefined;
      const ide = url.searchParams.get("ide")?.trim() || undefined;
      const unreadOnly = parseBoolParam(url.searchParams.get("unreadOnly"));
      const markRead = parseBoolParam(url.searchParams.get("markRead"));
      const agentId = url.searchParams.get("agentId")?.trim() || undefined;
      const rawLimit = url.searchParams.get("limit")?.trim();
      let limit = 200;
      if (rawLimit) {
        const parsedLimit = Number.parseInt(rawLimit, 10);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          sendPromptJson(
            res,
            400,
            { ok: false, error: "Invalid limit parameter" },
            originCheck.origin,
          );
          return;
        }
        limit = Math.min(500, parsedLimit);
      }

      const entry = await resolveMockupEntryByTarget(id, { project, workspace });
      if (!entry) {
        sendPromptJson(
          res,
          404,
          { ok: false, error: "Mockup not found" },
          originCheck.origin,
        );
        return;
      }

      try {
        await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
        if (markRead) {
          const readRes = await markMockupChatRead(entry, { agentId });
          if (readRes.markedCount > 0) {
            const fallback = await resolveFallbackSessionHint(
              workspace ?? entry.scan_root,
              ide,
              project ?? entry.project,
            );
            mockupActivity.recordQueuedConsumed(entry, {
              agentId,
              sessionId: fallback?.sessionId,
              ide: (ide as IdeSource | undefined) ?? fallback?.ide,
              count: readRes.markedCount,
            });
            notifyMockupChanged(entry.id, ["chat", "activity"], {
              slug: entry.slug,
              projectId: entry.project,
              absDir: entry.abs_dir,
            });
          }
        }
        const summary = await readMockupChatSummary(entry, {
          limit,
          unreadOnly,
        });
        const hydrated = await hydrateMockup(entry, false);
        const pending = aggregator.promptBridge
          .listPending({
            mockupId: entry.id,
            workspace,
            project,
          })
          .filter((p) => isPromptVisibleForIde(p, ide));
        const activePrompt = pending[0] ?? null;
        const availableTargets = await collectAvailableMockupTargets(
          entry,
          summary.messages,
          workspace,
          ide,
        );
        sendPromptJson(
          res,
          200,
          {
            ok: true,
            mockup: {
              id: entry.id,
              slug: entry.slug,
              name: hydrated?.name ?? entry.slug,
              project: entry.project,
              rel_path: entry.rel_path,
              mtime: hydrated?.mtime ?? 0,
              is_stub: Boolean(hydrated?.is_stub ?? entry.is_stub),
              chat_mtime: summary.chatMtimeSec,
              unread_count: summary.unreadCount,
            },
            messages: summary.messages,
            unreadCount: summary.unreadCount,
            activePrompt,
            availableTargets,
            activity: mockupActivity.getActivity(entry.id, ide),
          },
          originCheck.origin,
        );
      } catch (err) {
        if (err instanceof MockupChatSecurityError) {
          sendPromptJson(
            res,
            err.statusCode,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        throw err;
      }
      return;
    }

    // 7c. POST /api/mockups/chat
    if (method === "POST" && pathname === "/api/mockups/chat") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptJson(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }

      const parsed = MockupChatPostSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; "),
          },
          originCheck.origin,
        );
        return;
      }
      const data = parsed.data;
      if (data.id.includes("..") || data.id.includes("\u0000")) {
        sendPromptJson(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }

      const entry = await resolveMockupEntryByTarget(data.id, {
        project: data.project,
        workspace: data.workspace,
      });
      if (!entry) {
        sendPromptJson(
          res,
          404,
          { ok: false, error: "Mockup not found" },
          originCheck.origin,
        );
        return;
      }

      try {
        await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
        const existingSummary = await readMockupChatSummary(entry, {
          limit: 200,
        });
        const availableTargets = await collectAvailableMockupTargets(
          entry,
          existingSummary.messages,
          data.workspace,
          data.ide,
        );

        const role = data.role ?? "human";
        let targetAgentId = data.targetAgentId;
        if (!targetAgentId && role === "human") {
          targetAgentId = extractMentionedAgentId(data.text, availableTargets);
        }

        const pendingForMockup = aggregator.promptBridge.listPendingRecords({
          mockupId: entry.id,
          workspace: data.workspace,
          project: data.project,
        });

        const normPostIde = data.ide?.trim().toLowerCase();
        const hasPostIdeFilter = Boolean(normPostIde && normPostIde !== "all");
        let resolvedSessionId = data.sessionId;
        if (!resolvedSessionId) {
          const matchingPending = targetAgentId
            ? pendingForMockup.find(
                (r) =>
                  r.agentId.toLowerCase() === targetAgentId!.toLowerCase() &&
                  (!hasPostIdeFilter ||
                    r.ide.toLowerCase() === normPostIde ||
                    r.ide === "mcp"),
              )
            : pendingForMockup.find(
                (r) =>
                  !hasPostIdeFilter ||
                  r.ide.toLowerCase() === normPostIde ||
                  r.ide === "mcp",
              );
          if (matchingPending?.sessionId) {
            resolvedSessionId = matchingPending.sessionId;
          }
        }
        if (!resolvedSessionId) {
          for (let i = existingSummary.messages.length - 1; i >= 0; i--) {
            const m = existingSummary.messages[i]!;
            if (m.role !== "agent" || !m.sessionId) continue;
            if (hasPostIdeFilter && m.ide?.toLowerCase() !== normPostIde) {
              continue;
            }
            if (
              !targetAgentId ||
              m.authorId.toLowerCase() === targetAgentId.toLowerCase()
            ) {
              resolvedSessionId = m.sessionId;
              break;
            }
          }
        }
        if (!resolvedSessionId) {
          const targetSession = targetAgentId
            ? availableTargets.find(
                (t) =>
                  t.agentId.toLowerCase() === targetAgentId!.toLowerCase() &&
                  t.sessionId &&
                  (!hasPostIdeFilter ||
                    !t.ide ||
                    t.ide.toLowerCase() === normPostIde),
              )
            : availableTargets.find(
                (t) =>
                  t.sessionId &&
                  (!hasPostIdeFilter ||
                    !t.ide ||
                    t.ide.toLowerCase() === normPostIde),
              );
          if (targetSession?.sessionId) {
            resolvedSessionId = targetSession.sessionId;
          }
        }

        if (role === "human") {
          let delivery: MockupChatDelivery = "queued";
          let kind: MockupChatMessage["kind"] = "chat";
          let unreadByAgent = true;
          let promptId: string | undefined;
          let resolvedPrompt: PendingHumanPrompt | undefined;
          let effectiveTargetAgentId = targetAgentId;
          let effectiveSessionId = resolvedSessionId;

          if (data.answerPromptId) {
            const rec = aggregator.promptBridge.getRecord(data.answerPromptId);
            if (!rec) {
              sendPromptJson(
                res,
                404,
                { ok: false, error: "Prompt not found" },
                originCheck.origin,
              );
              return;
            }
            if (
              rec.mockupId &&
              rec.mockupId.toLowerCase() !== entry.id.toLowerCase() &&
              rec.mockupSlug?.toLowerCase() !== entry.slug.toLowerCase()
            ) {
              sendPromptJson(
                res,
                409,
                { ok: false, error: "Prompt belongs to another mockup" },
                originCheck.origin,
              );
              return;
            }
            if (
              data.workspace &&
              rec.workspacePath &&
              !pathMatchesRoot(rec.workspacePath, data.workspace)
            ) {
              sendPromptJson(
                res,
                409,
                { ok: false, error: "Prompt belongs to another workspace" },
                originCheck.origin,
              );
              return;
            }
            if (rec.status !== "pending") {
              sendPromptJson(
                res,
                409,
                {
                  ok: false,
                  conflict: true,
                  status: rec.status,
                  error: `Prompt already ${rec.status}`,
                },
                originCheck.origin,
              );
              return;
            }

            const ansRes = aggregator.promptBridge.answerPrompt(
              rec.id,
              {
                answerText: data.text,
                ...(data.answers ? { answers: data.answers } : {}),
                responder: data.authorLabel ?? "You",
              },
              { mirrorToMockupChat: false },
            );
            if (!ansRes.ok) {
              sendPromptJson(
                res,
                ansRes.notFound ? 404 : 409,
                {
                  ok: false,
                  error: ansRes.notFound
                    ? "Prompt not found"
                    : `Prompt already ${ansRes.status}`,
                },
                originCheck.origin,
              );
              return;
            }
            delivery = "answered_prompt";
            kind = "answer";
            unreadByAgent = false;
            promptId = rec.id;
            resolvedPrompt = ansRes.prompt;
            effectiveTargetAgentId = effectiveTargetAgentId ?? rec.agentId;
            effectiveSessionId = effectiveSessionId ?? rec.sessionId;
          } else {
            const candidates = targetAgentId
              ? pendingForMockup.filter(
                  (r) =>
                    r.agentId.toLowerCase() === targetAgentId!.toLowerCase(),
                )
              : pendingForMockup;
            const cand = candidates[0];
            const firstQ = cand?.questions[0];
            const isAutoResolvable = Boolean(
              cand &&
                cand.kind !== "approval" &&
                cand.questions.length === 1 &&
                firstQ &&
                (firstQ.type === "text" || firstQ.allowCustomInput !== false),
            );
            if (cand && isAutoResolvable) {
              const ansRes = aggregator.promptBridge.answerPrompt(
                cand.id,
                {
                  answerText: data.text,
                  ...(data.answers ? { answers: data.answers } : {}),
                  responder: data.authorLabel ?? "You",
                },
                { mirrorToMockupChat: false },
              );
              if (ansRes.ok) {
                delivery = "answered_prompt";
                kind = "answer";
                unreadByAgent = false;
                promptId = cand.id;
                resolvedPrompt = ansRes.prompt;
                effectiveTargetAgentId = effectiveTargetAgentId ?? cand.agentId;
                effectiveSessionId = effectiveSessionId ?? cand.sessionId;
              }
            }
          }

          const msg = buildChatMessageRecord({
            mockupId: entry.id,
            slug: entry.slug,
            role: "human",
            authorId: data.authorId ?? "human",
            authorLabel: data.authorLabel ?? "You",
            targetAgentId: effectiveTargetAgentId,
            sessionId: effectiveSessionId,
            ide: data.ide,
            text: data.text,
            viewport: data.viewport,
            elementContext: data.elementContext,
            promptId,
            kind,
            delivery,
            unreadByAgent,
            answers: data.answers,
          });

          const saved = await appendMockupChatMessage(entry, msg, {
            appendToFeedback: true,
            ...(delivery === "answered_prompt"
              ? {
                  markPriorHumanReadByAgentId:
                    effectiveTargetAgentId ?? "agent",
                }
              : {}),
          });

          if (delivery === "answered_prompt" && resolvedPrompt) {
            const promptRec = aggregator.promptBridge.getRecord(
              resolvedPrompt.id,
            );
            const needsFallback =
              Boolean(promptRec?.autoAttributed) ||
              !resolvedPrompt.sessionId ||
              resolvedPrompt.sessionId.startsWith("prompt-");
            const fallback = needsFallback
              ? await resolveFallbackSessionHint(
                  data.workspace ?? entry.scan_root,
                  data.ide ?? resolvedPrompt.ide,
                  data.project ?? entry.project,
                )
              : null;
            mockupActivity.recordPromptAnswered(
              entry,
              { ...resolvedPrompt, autoAttributed: promptRec?.autoAttributed },
              fallback,
            );
          } else {
            mockupActivity.recordHumanMessage(entry, {
              targetAgentId: effectiveTargetAgentId,
              sessionId: effectiveSessionId,
              ide: data.ide,
              unreadCount: saved.unreadCount,
            });
          }

          notifyMockupChanged(
            entry.id,
            delivery === "answered_prompt"
              ? ["chat", "feedback", "prompt", "activity"]
              : ["chat", "feedback", "activity"],
            {
              slug: entry.slug,
              projectId: entry.project,
              absDir: entry.abs_dir,
            },
          );

          sendPromptJson(
            res,
            201,
            {
              ok: true,
              delivery,
              message: saved.message,
              ...(resolvedPrompt ? { resolvedPrompt } : {}),
              unreadCount: saved.unreadCount,
              ...(saved.feedback !== undefined
                ? { feedback: saved.feedback }
                : {}),
              activity: mockupActivity.getActivity(entry.id, data.ide),
            },
            originCheck.origin,
          );
          return;
        }

        // Agent message
        const agentAuthorId = data.authorId ?? "agent";
        const msg = buildChatMessageRecord({
          mockupId: entry.id,
          slug: entry.slug,
          role: "agent",
          authorId: agentAuthorId,
          authorLabel:
            data.authorLabel ?? prettifyAgentLabel(agentAuthorId),
          targetAgentId,
          sessionId: resolvedSessionId,
          ide: data.ide,
          text: data.text,
          viewport: data.viewport,
          elementContext: data.elementContext,
          kind: "chat",
          delivery: "logged",
          unreadByAgent: false,
        });
        const saved = await appendMockupChatMessage(entry, msg, {
          appendToFeedback: false,
          ...(data.markRead !== false
            ? { markPriorHumanReadByAgentId: agentAuthorId }
            : {}),
        });
        notifyMockupChanged(entry.id, ["chat"], {
          slug: entry.slug,
          projectId: entry.project,
          absDir: entry.abs_dir,
        });
        sendPromptJson(
          res,
          201,
          {
            ok: true,
            delivery: "logged",
            message: saved.message,
            unreadCount: saved.unreadCount,
            activity: mockupActivity.getActivity(entry.id, data.ide),
          },
          originCheck.origin,
        );
      } catch (err) {
        if (err instanceof MockupChatSecurityError) {
          sendPromptJson(
            res,
            err.statusCode,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        throw err;
      }
      return;
    }

    // 7d. POST /api/mockups/chat/read
    if (method === "POST" && pathname === "/api/mockups/chat/read") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptJson(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }
      const parsed = MockupChatMarkReadSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; "),
          },
          originCheck.origin,
        );
        return;
      }
      const data = parsed.data;
      if (data.id.includes("..") || data.id.includes("\u0000")) {
        sendPromptJson(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }
      const entry = await resolveMockupEntryByTarget(data.id, {
        project: data.project,
        workspace: data.workspace,
      });
      if (!entry) {
        sendPromptJson(
          res,
          404,
          { ok: false, error: "Mockup not found" },
          originCheck.origin,
        );
        return;
      }
      try {
        const readRes = await markMockupChatRead(entry, {
          agentId: data.agentId,
          upToId: data.upToId,
          upToEpochMs: data.upToEpochMs,
        });
        if (readRes.markedCount > 0) {
          const fallback = !data.sessionId
            ? await resolveFallbackSessionHint(
                data.workspace ?? entry.scan_root,
                data.ide,
                data.project ?? entry.project,
              )
            : null;
          mockupActivity.recordQueuedConsumed(entry, {
            agentId: data.agentId,
            agentLabel: data.agentLabel,
            sessionId: data.sessionId ?? fallback?.sessionId,
            ide: data.ide ?? fallback?.ide,
            count: readRes.markedCount,
          });
          notifyMockupChanged(entry.id, ["chat", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
        }
        sendPromptJson(
          res,
          200,
          {
            ok: true,
            markedCount: readRes.markedCount,
            unreadCount: readRes.unreadCount,
            activity: mockupActivity.getActivity(entry.id, data.ide),
          },
          originCheck.origin,
        );
      } catch (err) {
        if (err instanceof MockupChatSecurityError) {
          sendPromptJson(
            res,
            err.statusCode,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        throw err;
      }
      return;
    }

    // 7e. POST /api/mockups/stub
    if (method === "POST" && pathname === "/api/mockups/stub") {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptJson(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }

      const parsed = MockupStubPostSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; "),
          },
          originCheck.origin,
        );
        return;
      }
      const data = parsed.data;
      const rawTarget = (data.slug ?? data.mockupId ?? "").trim();
      if (!rawTarget) {
        sendPromptJson(
          res,
          400,
          { ok: false, error: "Missing slug or mockupId" },
          originCheck.origin,
        );
        return;
      }
      if (rawTarget.includes("..") || rawTarget.includes("\u0000")) {
        sendPromptJson(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }

      let resolvedProject: { projectId: string | null; projectRoot: string };
      try {
        resolvedProject = resolveModelProjectContext(
          data.project,
          data.workspace,
          options.extraWorkspaces,
        );
      } catch (err) {
        sendPromptJson(
          res,
          404,
          {
            ok: false,
            error: err instanceof Error ? err.message : "Project not found",
          },
          originCheck.origin,
        );
        return;
      }

      const workspaceRoot = resolvedProject.projectRoot;
      if (isProtectedWorkspaceRoot(workspaceRoot)) {
        sendPromptJson(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
          originCheck.origin,
        );
        return;
      }

      let effectiveSlug = rawTarget;
      if (!data.slug && data.mockupId) {
        const existingEntry = await resolveMockupEntryByTarget(data.mockupId, {
          project: resolvedProject.projectId ?? data.project,
          workspace: workspaceRoot,
        });
        if (existingEntry) {
          effectiveSlug = existingEntry.slug;
        }
      }

      let mockupsDirs: string[] | undefined;
      try {
        mockupsDirs = loadTeamManifest(workspaceRoot).project.mockupsDirs;
      } catch {
        mockupsDirs = undefined;
      }

      let stubRes: Awaited<ReturnType<typeof createMockupStub>>;
      try {
        stubRes = await createMockupStub(workspaceRoot, {
          slug: effectiveSlug,
          title: data.title,
          summary: data.summary,
          mockupsDirs,
        });
      } catch (err) {
        if (err instanceof MockupStubError) {
          sendPromptJson(
            res,
            err.statusCode,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        throw err;
      }

      cachedScanEntries = null;
      let entry =
        (await resolveMockupEntryByTarget(stubRes.relPath, {
          project: resolvedProject.projectId ?? data.project,
          workspace: workspaceRoot,
        })) ??
        (await resolveMockupEntryByTarget(stubRes.slug, {
          project: resolvedProject.projectId ?? data.project,
          workspace: workspaceRoot,
        }));
      if (!entry) {
        const fallbackProj =
          resolvedProject.projectId ??
          (path.basename(workspaceRoot)
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "") ||
            "project");
        entry = {
          id: `${fallbackProj}/${stubRes.relPath}`,
          slug: stubRes.slug,
          project: fallbackProj,
          project_name: fallbackProj,
          rel_path: stubRes.relPath,
          file_path: stubRes.filePath,
          abs_dir: path.dirname(stubRes.filePath),
          scan_root: workspaceRoot,
          is_stub: stubRes.isStub,
        };
      }

      if (stubRes.created || stubRes.isStub) {
        mockupActivity.recordStubCreated(entry, {
          agentId: data.agentId,
          agentLabel: data.agentLabel,
          sessionId: data.sessionId,
          ide: data.ide,
          title: data.title,
        });
      }

      const fp = await computeEntryFingerprint(entry);
      if (fp) {
        mockupFingerprints.set(fp.id, fp);
      }
      attachWatchersForDirs([
        entry.abs_dir,
        path.dirname(entry.abs_dir),
        ...(entry.scan_root ? [entry.scan_root] : []),
      ]);

      const scopedActivity = mockupActivity.getActivity(entry.id, data.ide);
      const allActivity = mockupActivity.getActivity(entry.id);
      const hydrated = await hydrateMockup(entry, false, {
        activity: scopedActivity,
      });

      if (stubRes.created || stubRes.isStub) {
        emitMockupSseEvent(
          {
            type: "mockup_update",
            ts: toIsoUtc(Date.now() / 1000),
            mockupId: entry.id,
            slug: entry.slug,
            projectId: entry.project,
            reasons: ["list", "asset", "activity"],
            is_stub: hydrated?.is_stub ?? stubRes.isStub,
            ...(fp
              ? {
                  assetMtimeMs: Math.round(fp.assetMtimeMs),
                  chatMtimeMs: Math.round(fp.chatMtimeMs),
                  feedbackMtimeMs: Math.round(fp.feedbackMtimeMs),
                }
              : {}),
            ...(allActivity ? { activity: allActivity } : {}),
          },
          entry.abs_dir,
          workspaceRoot,
        );
      }

      sendPromptJson(
        res,
        stubRes.created ? 201 : 200,
        {
          ok: true,
          created: stubRes.created,
          mockup: hydrated,
          activity: scopedActivity,
        },
        originCheck.origin,
      );
      return;
    }

    // 8. GET /api/mockup & GET /api/mockup/*
    if (method === "GET" && pathname === "/api/mockup") {
      const id = url.searchParams.get("id") ?? "";
      const asset = url.searchParams.get("asset") ?? undefined;
      if (!id) {
        sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
        return;
      }
      await serveMockupAssetOrHtml(res, id, asset);
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/mockup/")) {
      const rest = pathname.slice("/api/mockup/".length);
      if (!rest || rest.includes("..")) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const entries = await scanMockupEntries({
        extraMockupDirs,
        workspaceRoots: options.extraWorkspaces,
      });
      // Exact match on mockup id
      const exact = entries.find((e) => e.id === rest);
      if (exact) {
        await serveMockupAssetOrHtml(res, exact.id);
        return;
      }
      // Match <id>/<asset>
      const sorted = [...entries].sort((a, b) => b.id.length - a.id.length);
      for (const e of sorted) {
        if (rest.startsWith(e.id + "/")) {
          await serveMockupAssetOrHtml(res, e.id, rest.slice(e.id.length + 1));
          return;
        }
        const parentPrefix = e.id.includes("/")
          ? e.id.slice(0, e.id.lastIndexOf("/") + 1)
          : "";
        if (parentPrefix && rest.startsWith(parentPrefix)) {
          await serveMockupAssetOrHtml(
            res,
            e.id,
            rest.slice(parentPrefix.length),
          );
          return;
        }
      }
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
      return;
    }

    // 9. POST /api/feedback
    if (method === "POST" && pathname === "/api/feedback") {
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_INGEST_BODY_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendJson(res, 413, { ok: false, error: "Payload exceeds limit" });
          return;
        }
        sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }
      const rec =
        body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const note = typeof rec.note === "string" ? rec.note.trim() : "";
      const view = typeof rec.view === "string" ? rec.view : "default";
      const workspace =
        typeof rec.workspace === "string" && rec.workspace.trim()
          ? rec.workspace.trim()
          : undefined;
      const project =
        typeof rec.project === "string" && rec.project.trim()
          ? rec.project.trim()
          : undefined;
      if (!id || !note) {
        sendJson(res, 400, { ok: false, error: "id and note are required" });
        return;
      }
      if (id.includes("..") || id.includes("\u0000")) {
        sendJson(res, 403, { ok: false, error: "Forbidden mockup target" });
        return;
      }
      const entry = await resolveMockupEntryByTarget(id, { project, workspace });
      if (!entry) {
        sendJson(res, 404, { ok: false, error: "Mockup not found" });
        return;
      }

      try {
        await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
        const pendingForMockup = aggregator.promptBridge.listPendingRecords({
          mockupId: entry.id,
          workspace,
          project,
        });
        const cand = pendingForMockup[0];
        const firstQ = cand?.questions[0];
        const isAutoResolvable = Boolean(
          cand &&
            cand.kind !== "approval" &&
            cand.questions.length === 1 &&
            firstQ &&
            (firstQ.type === "text" || firstQ.allowCustomInput !== false),
        );

        let delivery: MockupChatDelivery = "queued";
        let kind: MockupChatMessage["kind"] = "feedback_note";
        let unreadByAgent = true;
        let promptId: string | undefined;
        let targetAgentId: string | undefined;
        let sessionId: string | undefined;

        let answeredPrompt: PendingHumanPrompt | undefined;
        if (cand && isAutoResolvable) {
          const ansRes = aggregator.promptBridge.answerPrompt(
            cand.id,
            { answerText: note, responder: "You" },
            { mirrorToMockupChat: false },
          );
          if (ansRes.ok) {
            delivery = "answered_prompt";
            kind = "answer";
            unreadByAgent = false;
            promptId = cand.id;
            targetAgentId = cand.agentId;
            sessionId = cand.sessionId;
            answeredPrompt = ansRes.prompt;
          }
        }

        const msg = buildChatMessageRecord({
          mockupId: entry.id,
          slug: entry.slug,
          role: "human",
          authorId: "human",
          authorLabel: "You",
          targetAgentId,
          sessionId,
          text: note,
          viewport: view,
          promptId,
          kind,
          delivery,
          unreadByAgent,
        });
        const saved = await appendMockupChatMessage(entry, msg, {
          appendToFeedback: true,
          ...(delivery === "answered_prompt"
            ? { markPriorHumanReadByAgentId: targetAgentId ?? "agent" }
            : {}),
        });
        if (delivery === "answered_prompt" && answeredPrompt) {
          const needsFallback =
            Boolean(cand?.autoAttributed) ||
            !answeredPrompt.sessionId ||
            answeredPrompt.sessionId.startsWith("prompt-");
          const fallback = needsFallback
            ? await resolveFallbackSessionHint(
                workspace ?? entry.scan_root,
                answeredPrompt.ide,
                project ?? entry.project,
              )
            : null;
          mockupActivity.recordPromptAnswered(
            entry,
            { ...answeredPrompt, autoAttributed: cand?.autoAttributed },
            fallback,
          );
        } else {
          mockupActivity.recordHumanMessage(entry, {
            targetAgentId,
            sessionId,
            unreadCount: saved.unreadCount,
          });
        }
        notifyMockupChanged(
          entry.id,
          delivery === "answered_prompt"
            ? ["chat", "feedback", "prompt", "activity"]
            : ["chat", "feedback", "activity"],
          {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          },
        );
        sendJson(res, 200, {
          ok: true,
          id,
          feedback: saved.feedback ?? "",
          delivery,
          message: saved.message,
        });
      } catch (err) {
        if (err instanceof MockupChatSecurityError) {
          sendJson(res, err.statusCode, { ok: false, error: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    // 9b. GET /api/feedback/status
    if (method === "GET" && pathname === "/api/feedback/status") {
      const status = await resolveFeedbackStatus(options.feedbackDeps);
      sendJson(res, 200, status);
      return;
    }

    // 9c. POST /api/feedback/github-issue
    if (method === "POST" && pathname === "/api/feedback/github-issue") {
      let body: unknown;
      try {
        body = await readJsonBody(req, FEEDBACK_BODY_MAX_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendJson(res, 413, { ok: false, error: "Payload exceeds 32 KB limit" });
          return;
        }
        sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }
      const result = await submitFeedbackGithubIssue(body, options.feedbackDeps);
      sendJson(res, result.status, result.body);
      return;
    }

    // 10. GET /api/doctor
    if (method === "GET" && pathname === "/api/doctor") {
      const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
      const projectParam = url.searchParams.get("project")?.trim() || undefined;
      let resolvedRoot: string | undefined;
      if (workspaceParam) {
        resolvedRoot = path.resolve(workspaceParam);
      } else {
        try {
          resolvedRoot = resolveProject(
            projectParam && projectParam.toLowerCase() !== "all"
              ? projectParam
              : undefined,
            undefined,
            { allowDefaultFallback: true, requireBoard: false },
          ).root;
        } catch {
          resolvedRoot = projectParam ?? options.extraWorkspaces?.[0];
        }
      }

      const workspaceStatus = inspectWorkspaceSetup(
        resolvedRoot ?? options.extraWorkspaces?.[0] ?? process.cwd(),
      );
      const adapters = await aggregator.getAdaptersHealth();
      if (options.doctorProvider) {
        try {
          const custom = await options.doctorProvider(resolvedRoot);
          sendJson(res, 200, {
            ok: true,
            nodeVersion: process.version,
            adapters,
            workspaceStatus,
            doctor: custom,
          });
          return;
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            adapters,
            workspaceStatus,
          });
          return;
        }
      }

      sendJson(res, 200, {
        ok: true,
        nodeVersion: process.version,
        registeredProjects: listProjects().length,
        adapters,
        workspaceStatus,
        pushSessions: aggregator.pushBus.getAllSessionIds().length,
      });
      return;
    }

    // 11. POST /api/doctor/test-event
    if (method === "POST" && pathname === "/api/doctor/test-event") {
      let body: Record<string, unknown> = {};
      try {
        const parsed = await readJsonBody(req, MAX_INGEST_BODY_BYTES);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        // Optional body; defaults are fine.
      }

      const ideRaw = typeof body.ide === "string" ? body.ide : "mcp";
      const ide: IdeSource =
        ideRaw === "antigravity" ||
        ideRaw === "claude-code" ||
        ideRaw === "copilot-vscode" ||
        ideRaw === "mcp"
          ? ideRaw
          : "mcp";
      const sessionId =
        typeof body.sessionId === "string" && body.sessionId.trim()
          ? body.sessionId.trim()
          : "doctor-probe";
      const projectId =
        typeof body.project === "string" && body.project.trim()
          ? body.project.trim()
          : undefined;
      const epoch = Date.now() / 1000;
      const summary = "Doctor live telemetry test event";

      const testEvent: EnrichedEvent = {
        id: computeDeterministicEventId({
          ide,
          sessionId,
          agentId: "doctor",
          kind: "message",
          epoch,
          summary,
        }),
        ts: toIsoUtc(epoch),
        epoch,
        ide,
        channel: "mcp",
        sessionId,
        projectId,
        agentId: "doctor",
        agentLabel: "Doctor Probe",
        kind: "message",
        summary,
        payload: { synthetic: true, probe: true },
      };

      const result = aggregator.ingest([testEvent]);
      sendJson(res, 200, {
        ok: true,
        accepted: result.accepted,
        event: testEvent,
      });
      return;
    }

    // 11b. POST /api/doctor/gitignore/{preview,apply,remove}
    if (
      method === "POST" &&
      (pathname === "/api/doctor/gitignore/preview" ||
        pathname === "/api/doctor/gitignore/apply" ||
        pathname === "/api/doctor/gitignore/remove")
    ) {
      const originCheck = checkPromptOrigin(req, boundHost);
      if (!originCheck.allowed) {
        sendPromptJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptJson(
          res,
          msg === "PAYLOAD_TOO_LARGE" ? 413 : 400,
          {
            ok: false,
            error:
              msg === "PAYLOAD_TOO_LARGE"
                ? "Payload exceeds 64 KB limit"
                : "Invalid JSON payload",
          },
          originCheck.origin,
        );
        return;
      }

      try {
        if (pathname === "/api/doctor/gitignore/preview") {
          const parsedBody = DoctorGitignorePreviewRequestSchema.safeParse(rawBody);
          if (!parsedBody.success) {
            sendPromptJson(
              res,
              400,
              {
                ok: false,
                error: parsedBody.error.issues.map((i) => i.message).join("; "),
              },
              originCheck.origin,
            );
            return;
          }
          const input = parsedBody.data;
          const projectRoot = resolveWorkspaceTargetRoot({
            workspace: input.workspace,
            project: input.project,
            extraWorkspaces: options.extraWorkspaces,
          });
          if (isProtectedWorkspaceRoot(projectRoot)) {
            sendPromptJson(
              res,
              400,
              {
                ok: false,
                errorCode: "PROTECTED_ROOT",
                error: `Refusing to manage gitignore files on protected root: ${projectRoot}`,
              },
              originCheck.origin,
            );
            return;
          }
          const preview = previewDoctorGitignore(projectRoot, {
            target: input.target,
            patterns: input.patterns,
            includeDocs: input.includeDocs,
            includeShared: input.includeShared,
          });
          sendPromptJson(res, 200, { ok: true, preview }, originCheck.origin);
          return;
        }

        if (pathname === "/api/doctor/gitignore/apply") {
          const parsedBody = DoctorGitignoreApplyRequestSchema.safeParse(rawBody);
          if (!parsedBody.success) {
            sendPromptJson(
              res,
              400,
              {
                ok: false,
                error: parsedBody.error.issues.map((i) => i.message).join("; "),
              },
              originCheck.origin,
            );
            return;
          }
          const input = parsedBody.data;
          const projectRoot = resolveWorkspaceTargetRoot({
            workspace: input.workspace,
            project: input.project,
            extraWorkspaces: options.extraWorkspaces,
          });
          if (isProtectedWorkspaceRoot(projectRoot)) {
            sendPromptJson(
              res,
              400,
              {
                ok: false,
                errorCode: "PROTECTED_ROOT",
                error: `Refusing to manage gitignore files on protected root: ${projectRoot}`,
              },
              originCheck.origin,
            );
            return;
          }
          const result = applyDoctorGitignore(projectRoot, {
            target: input.target,
            patterns: input.patterns,
            expectedPlanHash: input.expectedPlanHash,
          });
          const report = buildDoctorGitignoreReport(projectRoot);
          sendPromptJson(
            res,
            200,
            { ok: true, result, report },
            originCheck.origin,
          );
          return;
        }

        const parsedBody = DoctorGitignoreRemoveRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          sendPromptJson(
            res,
            400,
            {
              ok: false,
              error: parsedBody.error.issues.map((i) => i.message).join("; "),
            },
            originCheck.origin,
          );
          return;
        }
        const input = parsedBody.data;
        const projectRoot = resolveWorkspaceTargetRoot({
          workspace: input.workspace,
          project: input.project,
          extraWorkspaces: options.extraWorkspaces,
        });
        if (isProtectedWorkspaceRoot(projectRoot)) {
          sendPromptJson(
            res,
            400,
            {
              ok: false,
              errorCode: "PROTECTED_ROOT",
              error: `Refusing to manage gitignore files on protected root: ${projectRoot}`,
            },
            originCheck.origin,
          );
          return;
        }
        const result = removeDoctorGitignore(projectRoot, {
          target: input.target,
          expectedPlanHash: input.expectedPlanHash,
        });
        const report = buildDoctorGitignoreReport(projectRoot);
        sendPromptJson(
          res,
          200,
          { ok: true, result, report },
          originCheck.origin,
        );
      } catch (err) {
        if (err instanceof DoctorGitignorePlanStaleError) {
          sendPromptJson(
            res,
            409,
            {
              ok: false,
              errorCode: "PLAN_STALE",
              error: err.message,
              preview: err.preview,
            },
            originCheck.origin,
          );
          return;
        }
        if (
          err instanceof DoctorGitignoreBlockError ||
          err instanceof DoctorGitignoreValidationError
        ) {
          sendPromptJson(
            res,
            400,
            {
              ok: false,
              errorCode: err.code,
              error: err.message,
            },
            originCheck.origin,
          );
          return;
        }
        sendPromptJson(
          res,
          400,
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          originCheck.origin,
        );
      }
      return;
    }

    // Reject unmatched /api/* routes as 404 JSON instead of falling through to SPA HTML
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    // 12. Static Web Studio assets (dist/web/)
    if (method === "GET") {
      await serveStaticWeb(res, pathname);
      return;
    }

    sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!isQuietSocketErr(err)) {
        process.stderr.write(
          `[agent-studio serve] unhandled error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, { ok: false, error: "Internal Server Error" });
      }
    });
  });

  server.on("clientError", (err, socket) => {
    if (!isQuietSocketErr(err) && !socket.destroyed) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    }
  });

  const listen = async (
    port = options.port ?? 8767,
    host = options.host ?? "127.0.0.1",
  ): Promise<{ host: string; port: number }> => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        boundHost = host;
        resolve();
      });
    });

    heartbeatTimer = setInterval(() => {
      void (async () => {
        await aggregator.pollPushFiles().catch(() => undefined);
        if (sseClients.size > 0) {
          await pollMockupChanges(false).catch(() => undefined);
        }
        for (const client of [...sseClients]) {
          if (!safeWrite(client.res, ": keepalive\n\n")) {
            removeSseClient(client);
            continue;
          }
          void pushStateToClient(client, false);
        }
      })();
    }, SSE_HEARTBEAT_MS);
    heartbeatTimer.unref();

    const addr = server.address();
    const actualPort =
      addr && typeof addr === "object" ? addr.port : port;
    return { host, port: actualPort };
  };

  const close = async (): Promise<void> => {
    closed = true;
    aggregator.pushBus.off("ingest", onPushIngest);
    aggregator.promptBridge.off("change", onPromptChange);
    teardownMockupWatchers();
    snapshotCacheBySession.clear();
    cachedScanEntries = null;
    mockupActivity.clear();
    aggregator.dispose();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const client of [...sseClients]) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
      sseClients.delete(client);
    }
    await promptMirrorChain.catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    snapshotCacheBySession.clear();
    cachedScanEntries = null;
    mockupActivity.clear();
  };

  return {
    server,
    aggregator,
    listen,
    close,
    getActiveMockupWatcherCount: () => mockupWatchers.size,
  };
}
