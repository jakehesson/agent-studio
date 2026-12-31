import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  WorkspaceNotConfiguredError,
  boardCriticalPath,
  boardGate,
  boardStatus,
  inspectWorkspaceSetup,
  listProjects,
  normalizeComparePath,
  readBoard,
  resolveBoardColumnPresets,
  resolveDefaultColumnPresetId,
  resolveProject,
  testrunList,
} from "../board/index.js";
import { buildActiveSessionsByFeature } from "../mcp/server.js";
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
  assertContainedPath,
  isSymlinkEscapingBase,
  renderMethodologyRulesSection,
} from "../compiler/shared.js";
import {
  detectAppMapAvailability,
  evaluateFitnessStatus,
} from "../templates/fitness.js";
import {
  FitnessConfigOverwriteError,
  UnsupportedCodegenStackError,
  writeFitnessConfig,
} from "../templates/fitness-codegen.js";
import {
  DEFAULT_GLOSSARY_MAX_BYTES,
  DEFAULT_GLOSSARY_PATH,
  inspectGlossaryStatus,
  scaffoldGlossaryIfMissing,
  type GlossaryStatus,
} from "../templates/glossary.js";
import {
  scanArchitectureLayers,
  writeLayerBaseline,
  type LayerScanReport,
} from "../templates/layer-scanner.js";
import {
  renderAdrSkillTemplate,
  renderVolatilityAuditSkillTemplate,
} from "../templates/skills.js";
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
  MockupFeedbackWatchRequestSchema,
  MockupStubPostSchema,
  deriveMockupSlug,
  type MockupChatDelivery,
  type MockupChatMessage,
  type MockupChatTarget,
  type MockupFeedbackEvent,
  type MockupSseEvent,
  type MockupSseReason,
} from "../schema/mockup-chat.js";
import {
  MockupControlsConfigSchema,
  type MockupControlsConfig,
} from "../schema/mockup-controls.js";
import {
  ProjectMockupViewportsSchema,
  resolveProjectMockupViewports,
  type ProjectMockupViewports,
  type ResolvedProjectMockupViewports,
} from "../schema/mockup-viewports.js";
import {
  ModelCapabilityTagSchema,
  ModelIndexOverlaySchema,
  ModelRoutingPolicySchema,
  ModelTierSchema,
  type ModelIndex,
} from "../schema/model-index.js";
import {
  AdrConfigSchema,
  AdrStatusSchema,
  AppMapRuntimeVerificationSchema,
  AppMapSkillIdSchema,
  ArchitectureCallRuleSchema,
  ArchitectureCompanionsSchema,
  ArchitectureGlossarySchema,
  ArchitectureInvariantSchema,
  ArchitectureLayerSchema,
  ArchitecturePresetIdSchema,
  ArchitectureProfileSchema,
  COMPANION_CATALOG,
  CeremonyPolicySchema,
  CeremonyTierRuleSchema,
  CompanionToggleSchema,
  CoreUseCaseChainSchema,
  DecompositionStrategySchema,
  FitnessFunctionsConfigSchema,
  FitnessLinterIdSchema,
  FitnessModeSchema,
  HumanQuestionsModeSchema,
  IdeModelOverrideSchema,
  IdeTargetSchema,
  ProcessPhaseSchema,
  ProcessPresetIdSchema,
  ProcessProfileSchema,
  ProcessProjectDesignSchema,
  RigorTierSchema,
  SafeRelativePosixPathSchema,
  SafeSlugSchema,
  StandardsDiscoveryConfigSchema,
  TeamManifestSchema,
  VolatilityAuditConfigSchema,
  VolatilityAxisSchema,
  applyArchitecturePresetToManifest,
  applyProcessPresetToManifest,
  computeCompanionContextTax,
  getArchitecturePreset,
  getProcessPreset,
  listArchitecturePresets,
  listProcessPresets,
  validateCoreUseCaseCallChains,
  type ArchitectureProfile,
  type IdeTarget,
  type ProcessProfile,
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
  SESSION_MEDIA_ID_RE,
  SESSION_MEDIA_MIME_TYPES,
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
  MAX_MOCKUP_ASSET_BYTES,
  MOCKUP_SAFE_ASSET_EXTS,
  MockupStubError,
  STATIC_WEB_ASSET_EXTS,
  assertContainedRegularEntry,
  createMockupStub,
  detectMockupStub,
  discoverMockups,
  hydrateMockup,
  isProtectedWorkspaceRoot,
  listConfiguredMockupWatchPlan,
  readMockupDisplayName,
  resolveMockupAsset,
  resolveMockupTarget,
  scanMockupEntries,
  scanRenderAssetStats,
  verifyMockupCapabilityToken,
  writeMockupControls,
  type MockupEntry,
} from "./mockups.js";
import {
  FEEDBACK_BODY_MAX_BYTES,
  FEEDBACK_GITHUB_ISSUE_RATE_LIMIT,
  FEEDBACK_GITHUB_ISSUE_RATE_WINDOW_MS,
  FEEDBACK_NOTE_RATE_LIMIT,
  FEEDBACK_NOTE_RATE_WINDOW_MS,
  MockupFeedbackNoteSchema,
  createSlidingWindowRateLimiter,
  getAgentStudioVersion,
  resolveFeedbackStatus,
  submitFeedbackGithubIssue,
  type FeedbackServerDeps,
} from "./feedback.js";
import {
  MAX_FEEDBACK_WATCH_HTTP_WAIT_MS,
  MockupFeedbackWatchHub,
  WATCH_ID_RE,
  encodeWatchCursor,
  parseWatchCursor,
  readSafeFeedbackTail,
} from "./mockup-feedback-watcher.js";
import {
  computeHealthProof,
  generateAuthToken,
  removeRuntimeServerTokenIfOwner,
  verifyTokenTimingSafe,
  writeRuntimeServerToken,
} from "./runtime-token.js";

export { isProtectedWorkspaceRoot };

const MAX_INGEST_BODY_BYTES = 512 * 1024;
const MAX_PROMPT_ANSWER_BYTES = 64 * 1024;
const MAX_PROMPT_CANCEL_BYTES = 8 * 1024;
const MAX_MODEL_BODY_BYTES = 512 * 1024;
const MAX_CONTEXT_POOL_PACK_BYTES = 64 * 1024;
const MAX_CONTEXT_POOL_INVALIDATE_BYTES = 16 * 1024;
const MAX_AUTH_VERIFY_BYTES = 4 * 1024;
const MAX_SSE_CLIENTS = 32;
const AUTH_FAIL_RATE_LIMIT = 20;
const AUTH_FAIL_RATE_WINDOW_MS = 60 * 1000;
const SSE_DEBOUNCE_MS = 150;
const SSE_HEARTBEAT_MS = 1500;
const STUDIO_CSP_HTML =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net; object-src 'none'; base-uri 'self'; form-action 'self'";
const VSCODE_WEBVIEW_ORIGIN_RE =
  /^(?:vscode-webview:\/\/[a-z0-9._-]+|https:\/\/[a-z0-9-]+\.vscode-cdn\.net)$/i;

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
        .partialRecord(IdeTargetSchema, IdeModelOverrideSchema.nullable())
        .nullable()
        .optional(),
    })
    .optional(),
});

const FitnessFunctionsPatchSchema = z
  .object({
    mode: FitnessModeSchema.optional(),
    linter: FitnessLinterIdSchema.optional(),
    command: z.string().min(1).max(240).nullable().optional(),
    baselineFile: SafeRelativePosixPathSchema.nullable().optional(),
    wireIntoCheckpoint: SafeSlugSchema.nullable().optional(),
  })
  .passthrough();

const AppMapRuntimeVerificationPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(["off", "advisory", "gate"]).optional(),
    goldTracesDir: SafeRelativePosixPathSchema.optional(),
    configPath: SafeRelativePosixPathSchema.optional(),
    skills: z.array(AppMapSkillIdSchema).max(5).optional(),
  })
  .passthrough();

const RuntimeVerificationPatchSchema = z
  .object({
    appmap: AppMapRuntimeVerificationPatchSchema.nullable().optional(),
  })
  .passthrough();

const CompanionTogglePatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    command: CompanionToggleSchema.shape.command,
    args: CompanionToggleSchema.shape.args,
  })
  .passthrough();

const ArchitectureCompanionsPatchSchema = z
  .object({
    appmap: CompanionTogglePatchSchema.nullable().optional(),
    d2: CompanionTogglePatchSchema.nullable().optional(),
    serena: CompanionTogglePatchSchema.nullable().optional(),
    excalidraw: CompanionTogglePatchSchema.nullable().optional(),
    codescene: CompanionTogglePatchSchema.nullable().optional(),
  })
  .passthrough();

const ArchitectureGlossaryPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    path: SafeRelativePosixPathSchema.optional(),
    maxBytes: z.number().int().min(512).max(32768).optional(),
  })
  .passthrough();

const ArchitectureProfilePatchSchema = z
  .object({
    preset: ArchitecturePresetIdSchema.optional(),
    summary: z.string().max(500).nullable().optional(),
    decompositionStrategy: DecompositionStrategySchema.optional(),
    closedLayers: z.boolean().optional(),
    callChainValidation: z.boolean().optional(),
    defaultCallPolicy: z.enum(["forbidden", "allowed"]).optional(),
    layers: z.array(ArchitectureLayerSchema).max(16).optional(),
    callRules: z.array(ArchitectureCallRuleSchema).max(128).optional(),
    volatilityAxes: z.array(VolatilityAxisSchema).max(20).optional(),
    coreUseCases: z.array(CoreUseCaseChainSchema).max(16).optional(),
    invariants: z.array(ArchitectureInvariantSchema).max(24).optional(),
    fitnessFunctions: FitnessFunctionsPatchSchema.nullable().optional(),
    runtimeVerification: RuntimeVerificationPatchSchema.nullable().optional(),
    companions: ArchitectureCompanionsPatchSchema.nullable().optional(),
    glossary: ArchitectureGlossaryPatchSchema.nullable().optional(),
  })
  .passthrough();

const CeremonyPolicyPatchSchema = z
  .object({
    defaultTier: RigorTierSchema.optional(),
    skipInterviewWhenSpecExists: z.boolean().optional(),
    intentLevelPlansOnly: z.boolean().optional(),
    reverseConsistencyCheck: z.boolean().optional(),
    advisoryStageGates: z.boolean().optional(),
    tiers: z
      .object({
        trivial: CeremonyTierRuleSchema.nullable().optional(),
        standard: CeremonyTierRuleSchema.nullable().optional(),
        architectural: CeremonyTierRuleSchema.nullable().optional(),
      })
      .optional(),
  })
  .passthrough();

const AdrConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    directory: SafeRelativePosixPathSchema.optional(),
    statuses: z.array(AdrStatusSchema).min(1).optional(),
    requireForRigorTiers: z.array(RigorTierSchema).optional(),
  })
  .passthrough();

const VolatilityAuditPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    reportMode: z.enum(["ephemeral-html", "markdown"]).optional(),
    handoffToGrillMe: z.boolean().optional(),
    includeGitChurnAnalysis: z.boolean().optional(),
  })
  .passthrough();

const StandardsDiscoveryPatchSchema = z
  .object({
    mode: z
      .enum(["curated-brownfield", "greenfield-interview", "manual"])
      .optional(),
    discoveredStandards: z.array(z.string().min(1).max(120)).max(24).optional(),
    specDirectory: SafeRelativePosixPathSchema.optional(),
  })
  .passthrough();

const ProcessProjectDesignPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    showCriticalPath: z.boolean().optional(),
    earnedValue: z.boolean().optional(),
    bottleneckThreshold: z.number().int().min(2).max(20).optional(),
  })
  .passthrough();

const ProcessProfilePatchSchema = z
  .object({
    preset: ProcessPresetIdSchema.optional(),
    summary: z.string().max(500).nullable().optional(),
    phases: z.array(ProcessPhaseSchema).max(12).optional(),
    ceremonyPolicy: CeremonyPolicyPatchSchema.optional(),
    adr: AdrConfigPatchSchema.nullable().optional(),
    volatilityAudit: VolatilityAuditPatchSchema.nullable().optional(),
    standardsDiscovery: StandardsDiscoveryPatchSchema.nullable().optional(),
    projectDesign: ProcessProjectDesignPatchSchema.nullable().optional(),
  })
  .passthrough();

const GenerateFitnessRequestSchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  format: z
    .enum([
      "auto",
      "dependency-cruiser",
      "import-linter",
      "archunit",
      "netarchtest",
    ])
    .default("auto"),
  outPath: z.string().min(1).max(260).optional(),
  dryRun: z.boolean().default(false),
  force: z.boolean().default(false),
  confirmOverwrite: z.boolean().optional(),
});

const ScanLayersRequestSchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  baselineFile: z.string().min(1).max(260).optional(),
  writeBaseline: z.boolean().default(false),
  mode: FitnessModeSchema.optional(),
});

const ScaffoldGlossaryRequestSchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  force: z.boolean().default(false),
  path: z.string().min(1).max(260).optional(),
});

const PatchTeamMethodologySchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  sync: z.boolean().default(true),
  applyArchitecturePreset: z
    .object({
      preset: ArchitecturePresetIdSchema,
      confirmOverwrite: z.boolean().default(false),
      resetAll: z.boolean().default(false),
    })
    .optional(),
  applyProcessPreset: z
    .object({
      preset: ProcessPresetIdSchema,
      confirmOverwrite: z.boolean().default(false),
      resetAll: z.boolean().default(false),
    })
    .optional(),
  architecture: ArchitectureProfilePatchSchema.nullable().optional(),
  process: ProcessProfilePatchSchema.nullable().optional(),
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
  authToken?: string;
  runtimeTokenHomeDir?: string;
  persistRuntimeToken?: boolean;
  allowTempWorkspaces?: boolean;
  onShutdownRequested?: () => void | Promise<void>;
}

export interface StudioServerHandle {
  server: Server;
  aggregator: TelemetryAggregator;
  authToken: string;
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

function corsHeaders(allowedOrigin?: string): Record<string, string> {
  return allowedOrigin
    ? {
        "Access-Control-Allow-Origin": allowedOrigin,
        Vary: "Origin",
      }
    : {};
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  if (status === 413) {
    res.once("finish", () => {
      try {
        const req = (res as ServerResponse & { req?: IncomingMessage }).req;
        if (req && !req.destroyed) req.destroy();
      } catch {
        // ignore
      }
    });
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(status === 413 ? { Connection: "close" } : {}),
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
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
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

export function isLoopbackHost(raw: string): boolean {
  return isLoopbackHostname(raw);
}

interface ParsedHostHeader {
  hostname: string;
  port: number | null;
  isIpv6: boolean;
  isIpv4: boolean;
}

/** Parse and strictly validate an HTTP Host header value (host/IPv4/bracketed-IPv6 + optional 1..65535 port). */
function parseHostHeader(rawHost: string): ParsedHostHeader | null {
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/[\u0000-\u001f\u007f\s@/\\<>"'`;,?#]/.test(trimmed)) return null;

  let hostPart = "";
  let portStr: string | null = null;
  let isIpv6 = false;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    hostPart = trimmed.slice(1, closeIdx).toLowerCase();
    if (!net.isIPv6(hostPart)) return null;
    isIpv6 = true;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return null;
      portStr = rest.slice(1);
      if (!portStr) return null;
    }
  } else {
    if (trimmed.includes("[") || trimmed.includes("]")) return null;
    const firstColon = trimmed.indexOf(":");
    if (firstColon >= 0) {
      if (trimmed.indexOf(":", firstColon + 1) >= 0) return null;
      hostPart = trimmed.slice(0, firstColon).toLowerCase();
      portStr = trimmed.slice(firstColon + 1);
      if (!portStr) return null;
    } else {
      hostPart = trimmed.toLowerCase();
    }
  }

  if (!hostPart || hostPart.length > 253) return null;

  let isIpv4 = false;
  if (!isIpv6) {
    if (/^\d+(?:\.\d+)*$/.test(hostPart)) {
      if (!net.isIPv4(hostPart)) return null;
      isIpv4 = true;
    } else {
      if (
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
          hostPart,
        )
      ) {
        return null;
      }
      const lastDot = hostPart.lastIndexOf(".");
      if (lastDot >= 0 && /^\d+$/.test(hostPart.slice(lastDot + 1))) {
        return null;
      }
    }
  }

  let port: number | null = null;
  if (portStr !== null) {
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const parsedPort = Number.parseInt(portStr, 10);
    if (
      !Number.isInteger(parsedPort) ||
      parsedPort < 1 ||
      parsedPort > 65535 ||
      String(parsedPort) !== portStr
    ) {
      return null;
    }
    port = parsedPort;
  }

  return { hostname: hostPart, port, isIpv6, isIpv4 };
}

function isValidHostHeader(
  reqHostHeader: string,
  bindHost: string,
  actualPort?: number,
  req?: IncomingMessage,
): boolean {
  if (!reqHostHeader) return false;
  const parsed = parseHostHeader(reqHostHeader);
  if (!parsed) return false;

  const bindName = normalizeHostname(bindHost);
  const bindIsLoopback = isLoopbackHostname(bindName);
  const bindIsWildcard = bindName === "0.0.0.0" || bindName === "::";

  if (bindIsLoopback) {
    if (!isLoopbackHostname(parsed.hostname)) return false;
  } else if (!bindIsWildcard) {
    if (!isLoopbackHostname(parsed.hostname) && parsed.hostname !== bindName) {
      return false;
    }
  }

  if (actualPort !== undefined && actualPort > 0) {
    const xfProto =
      typeof req?.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"].trim().toLowerCase()
        : "";
    const isProxyHttps = xfProto === "https";
    if (parsed.port !== null) {
      if (parsed.port === actualPort) return true;
      if (
        !bindIsLoopback &&
        (parsed.port === 80 || parsed.port === 443) &&
        (isProxyHttps || actualPort === 80 || actualPort === 443)
      ) {
        return true;
      }
      if (
        bindIsLoopback &&
        (parsed.port === 80 || parsed.port === 443) &&
        (actualPort === 80 || actualPort === 443)
      ) {
        return true;
      }
      return false;
    }
    if (actualPort === 80 || actualPort === 443) return true;
    if (!bindIsLoopback && isProxyHttps) return true;
    return false;
  }

  return true;
}

function computePreviewOrigin(
  reqHostHeader: string,
  bindHost: string,
  actualPort: number,
  req: IncomingMessage,
): string {
  const safePort =
    Number.isInteger(actualPort) && actualPort >= 1 && actualPort <= 65535
      ? actualPort
      : 8767;
  const trimmedHost = reqHostHeader.trim();
  const hostOk =
    trimmedHost.length > 0 &&
    isValidHostHeader(trimmedHost.toLowerCase(), bindHost, safePort, req);
  const parsedHost = hostOk ? parseHostHeader(trimmedHost) : null;

  const bindNorm = normalizeHostname(bindHost);
  const fallbackHostname =
    isLoopbackHostname(bindNorm) || bindNorm === "0.0.0.0"
      ? "127.0.0.1"
      : bindNorm === "::"
        ? "[::1]"
        : bindNorm.includes(":")
          ? `[${bindNorm}]`
          : bindNorm;
  const fallbackHost = `${fallbackHostname}:${safePort}`;

  let safeHost = fallbackHost;
  if (parsedHost) {
    const formattedHostname = parsedHost.isIpv6
      ? `[${parsedHost.hostname}]`
      : parsedHost.hostname;
    safeHost =
      parsedHost.port !== null
        ? `${formattedHostname}:${parsedHost.port}`
        : formattedHostname;
  }

  const xfProto =
    typeof req.headers["x-forwarded-proto"] === "string"
      ? req.headers["x-forwarded-proto"].trim().toLowerCase()
      : "";
  const isTls = Boolean(
    (req.socket as { encrypted?: boolean } | undefined)?.encrypted ||
      (!isLoopbackHostname(bindNorm) && xfProto === "https"),
  );
  return `${isTls ? "https" : "http"}://${safeHost}`;
}

function findMostSpecificParentMockupMatches(
  sortedEntries: MockupEntry[],
  rest: string,
): Array<{ entry: MockupEntry; parentPrefix: string }> {
  const matches = sortedEntries
    .map((entry) => ({
      entry,
      parentPrefix: entry.id.includes("/")
        ? entry.id.slice(0, entry.id.lastIndexOf("/") + 1)
        : "",
    }))
    .filter((m) => m.parentPrefix.length > 0 && rest.startsWith(m.parentPrefix))
    .sort((a, b) => b.parentPrefix.length - a.parentPrefix.length);
  if (matches.length === 0) return [];
  const bestLen = matches[0]!.parentPrefix.length;
  return matches.filter((m) => m.parentPrefix.length === bestLen);
}

function isVsCodeWebviewOrigin(origin?: string): boolean {
  return Boolean(origin && VSCODE_WEBVIEW_ORIGIN_RE.test(origin));
}

function isSameOriginUrl(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function isSecFetchSiteBlocked(
  req: IncomingMessage,
  validatedOrigin?: string,
  isAuthenticated = false,
  pathname = "",
  method = "",
  servedOrigin?: string,
): boolean {
  const raw = req.headers["sec-fetch-site"];
  if (typeof raw !== "string") return false;
  const sfs = raw.trim().toLowerCase();
  if (!sfs || sfs === "same-origin" || sfs === "same-site" || sfs === "none") {
    return false;
  }
  if (sfs !== "cross-site") {
    return false;
  }
  if (isVsCodeWebviewOrigin(validatedOrigin)) {
    return false;
  }
  if (isAuthenticated) {
    return false;
  }
  if (
    method === "POST" &&
    pathname === "/api/auth/verify" &&
    isSameOriginUrl(validatedOrigin, servedOrigin)
  ) {
    return false;
  }
  return true;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string") return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m) return null;
  const tok = m[1]?.trim() ?? "";
  return tok.length > 0 ? tok : null;
}

function checkPromptOrigin(
  req: IncomingMessage,
  bindHost = "127.0.0.1",
  actualPort?: number,
): {
  allowed: boolean;
  origin?: string;
} {
  const reqHostHeader =
    typeof req.headers.host === "string"
      ? req.headers.host.trim().toLowerCase()
      : "";
  if (!isValidHostHeader(reqHostHeader, bindHost, actualPort, req)) {
    return { allowed: false };
  }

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
  if (VSCODE_WEBVIEW_ORIGIN_RE.test(trimmed)) {
    return { allowed: true, origin: trimmed };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false };
  }
  if (isLoopbackHostname(parsed.hostname)) {
    return { allowed: true, origin: trimmed };
  }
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
  sendJson(res, status, body, corsHeaders(allowedOrigin));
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
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        settled = true;
        try {
          req.pause();
        } catch {
          // ignore
        }
        const timer = setTimeout(() => {
          try {
            if (!req.destroyed) req.destroy();
          } catch {
            // ignore
          }
        }, 500);
        timer.unref();
        reject(new Error("PAYLOAD_TOO_LARGE"));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (tooLarge || settled) return;
      settled = true;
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

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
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

function resolveRealSafe(p: string): string {
  const realFn =
    typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native
      : fsSync.realpathSync;
  const abs = path.resolve(p);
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

class WorkspaceUnauthorizedError extends Error {
  readonly statusCode = 403;
  constructor(message = "Workspace path is not authorized") {
    super(message);
    this.name = "WorkspaceUnauthorizedError";
  }
}

function isNonSymlinkRegularFileWithin(baseDir: string, relParts: string[]): boolean {
  const realFn =
    typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native
      : fsSync.realpathSync;
  try {
    const baseLst = fsSync.lstatSync(baseDir);
    if (baseLst.isSymbolicLink() || !baseLst.isDirectory()) return false;
    const realBase = realFn(baseDir);
    let cur = baseDir;
    for (let i = 0; i < relParts.length; i++) {
      cur = path.join(cur, relParts[i]!);
      const st = fsSync.lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (i < relParts.length - 1) {
        if (!st.isDirectory()) return false;
      } else {
        if (!st.isFile()) return false;
      }
    }
    const realTarget = realFn(cur);
    return pathMatchesRoot(realTarget, realBase);
  } catch {
    return false;
  }
}

function isInitializedWorkspaceRoot(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  return (
    isNonSymlinkRegularFileWithin(resolved, [".agent-team", "team.yaml"]) ||
    isNonSymlinkRegularFileWithin(resolved, ["pipeline", "board.json"])
  );
}

function isAuthorizedWorkspaceRoot(
  targetPath: string,
  opts?: { extraWorkspaces?: string[]; allowTempWorkspaces?: boolean },
): boolean {
  const allowTempSubdirs = opts?.allowTempWorkspaces !== false;
  if (isProtectedWorkspaceRoot(targetPath, { allowTempSubdirs })) {
    return false;
  }
  const realTarget = resolveRealSafe(targetPath);
  if (isProtectedWorkspaceRoot(realTarget, { allowTempSubdirs })) {
    return false;
  }

  for (const extra of opts?.extraWorkspaces ?? []) {
    const realExtra = resolveRealSafe(extra);
    if (pathMatchesRoot(realTarget, realExtra)) {
      return true;
    }
  }

  try {
    for (const proj of listProjects()) {
      const realProj = resolveRealSafe(proj.root);
      if (pathMatchesRoot(realTarget, realProj)) {
        return true;
      }
    }
  } catch {
    // ignore registry errors
  }

  if (isInitializedWorkspaceRoot(realTarget)) {
    return true;
  }

  return false;
}

function assertAuthorizedWorkspaceRoot(
  targetPath: string,
  opts?: { extraWorkspaces?: string[]; allowTempWorkspaces?: boolean },
): string {
  const resolved = path.resolve(targetPath);
  if (!isAuthorizedWorkspaceRoot(resolved, opts)) {
    throw new WorkspaceUnauthorizedError(
      "Workspace root is protected or not an authorized project workspace",
    );
  }
  return resolved;
}

function resolveModelProjectContext(
  projectParam: string | undefined,
  workspaceParam: string | undefined,
  extraWorkspaces?: string[],
  allowTempWorkspaces?: boolean,
): { projectId: string | null; projectRoot: string } {
  const authOpts = { extraWorkspaces, allowTempWorkspaces };
  if (workspaceParam && workspaceParam.trim()) {
    const abs = assertAuthorizedWorkspaceRoot(workspaceParam.trim(), authOpts);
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
      assertAuthorizedWorkspaceRoot(resolved.root, authOpts);
      return { projectId: resolved.id, projectRoot: resolved.root };
    } catch (err) {
      if (err instanceof WorkspaceUnauthorizedError) throw err;
      const asDir = path.resolve(trimmed);
      if (fsSync.existsSync(asDir) && fsSync.statSync(asDir).isDirectory()) {
        assertAuthorizedWorkspaceRoot(asDir, authOpts);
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
  allowTempWorkspaces?: boolean;
}): string {
  const authOpts = {
    extraWorkspaces: params.extraWorkspaces,
    allowTempWorkspaces: params.allowTempWorkspaces,
  };
  const ws = params.workspace?.trim();
  if (ws) return assertAuthorizedWorkspaceRoot(ws, authOpts);

  const proj = params.project?.trim();
  if (proj && proj.toLowerCase() !== "all") {
    try {
      const root = resolveProject(proj, undefined, {
        allowDefaultFallback: false,
        requireBoard: false,
      }).root;
      return assertAuthorizedWorkspaceRoot(root, authOpts);
    } catch (err) {
      if (err instanceof WorkspaceUnauthorizedError) throw err;
      const asDir = path.resolve(proj);
      if (fsSync.existsSync(asDir) && fsSync.statSync(asDir).isDirectory()) {
        return assertAuthorizedWorkspaceRoot(asDir, authOpts);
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

function buildMockupCspHeader(previewOrigin: string): string {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${previewOrigin} 'unsafe-inline'`,
    `style-src ${previewOrigin} 'unsafe-inline'`,
    `img-src ${previewOrigin} data: blob:`,
    `font-src ${previewOrigin} data:`,
    `media-src ${previewOrigin} data: blob:`,
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    `base-uri ${previewOrigin}`,
    "frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net",
  ].join("; ");
}

function injectMockupBridgeScript(
  htmlRaw: Buffer | string,
  previewOrigin: string,
): string {
  const html = typeof htmlRaw === "string" ? htmlRaw : htmlRaw.toString("utf8");
  const safeOriginLiteral = JSON.stringify(previewOrigin).replace(
    /</g,
    "\\u003c",
  );
  const bridgeScript = `<script id="as-mockup-bridge">
(function(){
  if (!window.parent || window.parent === window) return;
  var TARGET_ORIGIN = ${safeOriginLiteral};
  var STYLE_ID = "as-pin-inspector-style";
  var HOVER_ATTR = "data-as-pin-hover";
  var ACTIVE_ATTR = "data-as-pin-active";
  var pinActive = false;
  var hoveredEl = null;
  var scrollRaf = 0;

  function post(msg) {
    try { window.parent.postMessage(msg, TARGET_ORIGIN); } catch (e) {}
  }
  function sanitizeIdent(raw) {
    return String(raw || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  }
  function extractContext(el) {
    var tag = String(el.tagName || "div").toLowerCase().slice(0, 32);
    var selector = tag;
    var rawId = el.getAttribute && el.getAttribute("id");
    if (rawId) {
      var cleanId = sanitizeIdent(rawId.trim());
      if (cleanId) selector += "#" + cleanId;
    }
    var cls = [];
    if (el.classList) {
      for (var i = 0; i < el.classList.length && cls.length < 2; i++) {
        var c = sanitizeIdent(el.classList[i]);
        if (c && c.indexOf("as-pin-") !== 0) cls.push(c);
      }
    }
    if (cls.length) selector += "." + cls.join(".");
    var rawText = el.innerText || el.textContent || (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title"))) || "";
    var collapsed = String(rawText).replace(/\\s+/g, " ").trim();
    var textPreview = collapsed.length > 48 ? collapsed.slice(0, 47).trimEnd() + "…" : collapsed;
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    return {
      selector: selector.slice(0, 256),
      tag: tag,
      textPreview: textPreview || undefined,
      rect: {
        x: Math.round(r.left || 0),
        y: Math.round(r.top || 0),
        width: Math.max(0, Math.round(r.width || 0)),
        height: Math.max(0, Math.round(r.height || 0))
      }
    };
  }
  function clearHover() {
    if (hoveredEl) {
      try { hoveredEl.removeAttribute(HOVER_ATTR); } catch (e) {}
      hoveredEl = null;
    }
  }
  function onPointerMove(e) {
    if (!pinActive) return;
    var t = e.target instanceof Element ? e.target : null;
    if (!t || t === document.documentElement || t === document.body) {
      clearHover();
      return;
    }
    if (t !== hoveredEl) {
      clearHover();
      hoveredEl = t;
      try { hoveredEl.setAttribute(HOVER_ATTR, "1"); } catch (err) {}
    }
  }
  function onClick(e) {
    if (!pinActive) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    var t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    var ctx = extractContext(t);
    clearHover();
    post({ type: "as:mockup:pinSelect", context: ctx });
  }
  function onKeyDown(e) {
    if (!pinActive) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      clearHover();
      post({ type: "as:mockup:pinCancel" });
    }
  }
  function setPinActive(next) {
    var active = Boolean(next);
    if (active === pinActive) return;
    pinActive = active;
    if (pinActive) {
      if (!document.getElementById(STYLE_ID)) {
        var st = document.createElement("style");
        st.id = STYLE_ID;
        st.textContent = "html[" + ACTIVE_ATTR + '=\\"1\\"], html[' + ACTIVE_ATTR + '=\\"1\\"] * { cursor: crosshair !important; } [' + HOVER_ATTR + '=\\"1\\"] { outline: 2px solid #06b6d4 !important; outline-offset: 2px !important; background-color: rgba(6, 182, 212, 0.08) !important; }';
        (document.head || document.documentElement).appendChild(st);
      }
      document.documentElement.setAttribute(ACTIVE_ATTR, "1");
      document.addEventListener("pointermove", onPointerMove, true);
      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKeyDown, true);
    } else {
      clearHover();
      document.removeEventListener("pointermove", onPointerMove, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.documentElement.removeAttribute(ACTIVE_ATTR);
      var stEl = document.getElementById(STYLE_ID);
      if (stEl) stEl.remove();
    }
  }
  window.addEventListener("message", function(event) {
    if (event.source !== window.parent || event.origin !== TARGET_ORIGIN) return;
    var d = event.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "as:mockup:scrollTo") {
      window.scrollTo(Number(d.x) || 0, Number(d.y) || 0);
    } else if (d.type === "as:mockup:pinSetActive") {
      setPinActive(Boolean(d.active));
    } else if (d.type === "as:mockup:setControls") {
      var vals = d.values && typeof d.values === "object" ? d.values : {};
      var attrs = d.attrs && typeof d.attrs === "object" ? d.attrs : {};
      var cssVars = d.cssVars && typeof d.cssVars === "object" ? d.cssVars : {};
      var units = d.units && typeof d.units === "object" ? d.units : {};
      var root = document.documentElement;
      if (root) {
        var keys = Object.keys(vals);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          var v = vals[k];
          var strVal = String(v);
          var defaultAttr = "data-as-ctrl-" + String(k).toLowerCase().replace(/[^a-z0-9-]/g, "-");
          try { root.setAttribute(defaultAttr, strVal); } catch (e) {}
          var customAttr = attrs[k];
          if (typeof customAttr === "string" && /^data-[a-z][a-z0-9-]{0,48}$/.test(customAttr)) {
            try { root.setAttribute(customAttr, strVal); } catch (e) {}
          }
          var cv = cssVars[k];
          if (typeof cv === "string" && /^--[a-zA-Z0-9_-]{1,48}$/.test(cv)) {
            var u = typeof units[k] === "string" ? units[k] : "";
            try { root.style.setProperty(cv, strVal + u); } catch (e) {}
          }
        }
      }
      try { window.__AGENT_STUDIO_CONTROLS__ = vals; } catch (e) {}
      try {
        window.dispatchEvent(new CustomEvent("agent-studio:controls", {
          detail: { values: vals, changedId: d.changedId || null }
        }));
      } catch (e) {}
    }
  });
  window.addEventListener("scroll", function() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(function() {
      scrollRaf = 0;
      post({
        type: "as:mockup:scroll",
        x: Math.round(window.scrollX || document.documentElement.scrollLeft || 0),
        y: Math.round(window.scrollY || document.documentElement.scrollTop || 0)
      });
    });
  }, { passive: true });
  function notifyReady() { post({ type: "as:mockup:ready" }); }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", notifyReady, { once: true });
  } else {
    notifyReady();
  }
})();
</script>`;
  let lastBodyIdx = -1;
  const bodyCloseRe = /<\/body\s*>/gi;
  let bodyMatch: RegExpExecArray | null;
  while ((bodyMatch = bodyCloseRe.exec(html)) !== null) {
    lastBodyIdx = bodyMatch.index;
  }
  if (lastBodyIdx >= 0) {
    return `${html.slice(0, lastBodyIdx)}${bridgeScript}\n${html.slice(lastBodyIdx)}`;
  }
  return `${html}\n${bridgeScript}`;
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

const METHODOLOGY_PREVIEW_MAX_CHARS = 1800;

class PresetOverwriteConflictError extends Error {
  readonly conflicts: string[];
  constructor(conflicts: string[]) {
    super(
      `Preset change would overwrite customized rules: ${conflicts.join("; ")}`,
    );
    this.name = "PresetOverwriteConflictError";
    this.conflicts = conflicts;
  }
}

const FORBIDDEN_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeJsonValue<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_MERGE_KEYS.has(k) || v === undefined) continue;
    out[k] = sanitizeJsonValue(v);
  }
  return out as T;
}

function clonePlainJson<T>(value: T): T {
  return sanitizeJsonValue(JSON.parse(JSON.stringify(value)) as T);
}

function resolveMethodologyProjectContext(params: {
  rawProject?: string;
  rawWorkspace?: string;
  embedFlag: boolean;
  extraWorkspaces?: string[];
  allowTempWorkspaces?: boolean;
}): { projectId: string | null; projectRoot: string } {
  const trimmedProject = params.rawProject?.trim();
  const normalizedProject =
    trimmedProject && trimmedProject.toLowerCase() !== "all"
      ? trimmedProject
      : undefined;
  const trimmedWorkspace = params.rawWorkspace?.trim() || undefined;

  const embedPrimary =
    params.embedFlag && params.extraWorkspaces?.[0]
      ? path.resolve(params.extraWorkspaces[0])
      : undefined;

  const effectiveWorkspace =
    trimmedWorkspace ??
    (embedPrimary && !normalizedProject ? embedPrimary : undefined);

  const ctx = resolveModelProjectContext(
    normalizedProject,
    effectiveWorkspace,
    params.extraWorkspaces,
    params.allowTempWorkspaces,
  );

  if (normalizedProject && trimmedWorkspace) {
    let matchedRegistered = false;
    try {
      const proj = resolveProject(normalizedProject, undefined, {
        allowDefaultFallback: false,
        requireBoard: false,
      });
      matchedRegistered = true;
      if (
        !pathMatchesRoot(
          resolveRealSafe(path.resolve(trimmedWorkspace)),
          resolveRealSafe(proj.root),
        )
      ) {
        throw new WorkspaceUnauthorizedError(
          `Workspace path "${trimmedWorkspace}" escapes project "${proj.id}".`,
        );
      }
    } catch (err) {
      if (err instanceof WorkspaceUnauthorizedError) throw err;
      if (!matchedRegistered) {
        const asDir = path.resolve(normalizedProject);
        if (
          fsSync.existsSync(asDir) &&
          fsSync.statSync(asDir).isDirectory() &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(trimmedWorkspace)),
            resolveRealSafe(asDir),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace path "${trimmedWorkspace}" escapes project "${normalizedProject}".`,
          );
        }
      }
    }
  }

  if (
    embedPrimary &&
    !pathMatchesRoot(
      resolveRealSafe(path.resolve(ctx.projectRoot)),
      resolveRealSafe(embedPrimary),
    )
  ) {
    throw new WorkspaceUnauthorizedError(
      `Workspace "${ctx.projectRoot}" is outside embedded workspace scope.`,
    );
  }

  return ctx;
}

function mergeArchitectureProfilePatch(
  current: ArchitectureProfile | undefined,
  patch: z.infer<typeof ArchitectureProfilePatchSchema>,
): ArchitectureProfile {
  const base: Record<string, unknown> = current
    ? clonePlainJson(current as Record<string, unknown>)
    : clonePlainJson(
        getArchitecturePreset(patch.preset ?? "custom")
          .profile as Record<string, unknown>,
      );

  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(k) || v === undefined) continue;
    if (k === "summary") {
      if (v === null) {
        delete base.summary;
      } else {
        base.summary = v;
      }
      continue;
    }
    if (k === "fitnessFunctions") {
      if (v === null) {
        delete base.fitnessFunctions;
      } else {
        const prevFit =
          base.fitnessFunctions && typeof base.fitnessFunctions === "object"
            ? (base.fitnessFunctions as Record<string, unknown>)
            : {};
        const nextFit: Record<string, unknown> = { ...prevFit };
        for (const [fk, fv] of Object.entries(v as Record<string, unknown>)) {
          if (FORBIDDEN_MERGE_KEYS.has(fk) || fv === undefined) continue;
          if (fv === null) {
            delete nextFit[fk];
          } else {
            nextFit[fk] = clonePlainJson(fv);
          }
        }
        base.fitnessFunctions = nextFit;
      }
      continue;
    }
    if (k === "runtimeVerification") {
      if (v === null) {
        delete base.runtimeVerification;
      } else {
        const prevRv =
          base.runtimeVerification && typeof base.runtimeVerification === "object"
            ? (base.runtimeVerification as Record<string, unknown>)
            : {};
        const nextRv: Record<string, unknown> = { ...prevRv };
        for (const [rk, rvVal] of Object.entries(v as Record<string, unknown>)) {
          if (FORBIDDEN_MERGE_KEYS.has(rk) || rvVal === undefined) continue;
          if (rk === "appmap") {
            if (rvVal === null) {
              delete nextRv.appmap;
            } else {
              const prevAm =
                nextRv.appmap && typeof nextRv.appmap === "object"
                  ? (nextRv.appmap as Record<string, unknown>)
                  : {};
              nextRv.appmap = {
                ...prevAm,
                ...clonePlainJson(rvVal as Record<string, unknown>),
              };
            }
          } else {
            nextRv[rk] = clonePlainJson(rvVal);
          }
        }
        base.runtimeVerification = nextRv;
      }
      continue;
    }
    if (k === "companions") {
      if (v === null) {
        delete base.companions;
      } else {
        const prevComp =
          base.companions && typeof base.companions === "object"
            ? (base.companions as Record<string, unknown>)
            : {};
        const nextComp: Record<string, unknown> = { ...prevComp };
        for (const [ck, cv] of Object.entries(v as Record<string, unknown>)) {
          if (FORBIDDEN_MERGE_KEYS.has(ck) || cv === undefined) continue;
          if (cv === null) {
            delete nextComp[ck];
          } else if (typeof cv === "object" && !Array.isArray(cv)) {
            const prevEntry =
              nextComp[ck] && typeof nextComp[ck] === "object"
                ? (nextComp[ck] as Record<string, unknown>)
                : {};
            nextComp[ck] = {
              ...prevEntry,
              ...clonePlainJson(cv as Record<string, unknown>),
            };
          } else {
            nextComp[ck] = clonePlainJson(cv);
          }
        }
        base.companions = ArchitectureCompanionsSchema.parse(nextComp);
      }
      continue;
    }
    if (k === "glossary") {
      if (v === null) {
        delete base.glossary;
      } else {
        const prevGlossary =
          base.glossary && typeof base.glossary === "object"
            ? (base.glossary as Record<string, unknown>)
            : {};
        const nextGlossary = {
          ...prevGlossary,
          ...clonePlainJson(v as Record<string, unknown>),
        };
        base.glossary = ArchitectureGlossarySchema.parse(nextGlossary);
      }
      continue;
    }
    base[k] = clonePlainJson(v);
  }

  return ArchitectureProfileSchema.parse(base);
}

function mergeProcessProfilePatch(
  current: ProcessProfile | undefined,
  patch: z.infer<typeof ProcessProfilePatchSchema>,
): ProcessProfile {
  const base: Record<string, unknown> = current
    ? clonePlainJson(current as Record<string, unknown>)
    : clonePlainJson(
        getProcessPreset(patch.preset ?? "agile-scrum")
          .profile as Record<string, unknown>,
      );

  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(k) || v === undefined) continue;
    if (k === "summary") {
      if (v === null) {
        delete base.summary;
      } else {
        base.summary = v;
      }
      continue;
    }
    if (k === "ceremonyPolicy") {
      const prevCp =
        base.ceremonyPolicy && typeof base.ceremonyPolicy === "object"
          ? (base.ceremonyPolicy as Record<string, unknown>)
          : {};
      const nextCp: Record<string, unknown> = { ...prevCp };
      for (const [ck, cv] of Object.entries(v as Record<string, unknown>)) {
        if (FORBIDDEN_MERGE_KEYS.has(ck) || cv === undefined) continue;
        if (ck === "tiers" && cv && typeof cv === "object") {
          const prevTiers =
            nextCp.tiers && typeof nextCp.tiers === "object"
              ? (nextCp.tiers as Record<string, unknown>)
              : {};
          const nextTiers: Record<string, unknown> = { ...prevTiers };
          for (const [tk, tv] of Object.entries(cv as Record<string, unknown>)) {
            if (FORBIDDEN_MERGE_KEYS.has(tk) || tv === undefined) continue;
            if (tv === null) {
              delete nextTiers[tk];
            } else {
              nextTiers[tk] = clonePlainJson(tv);
            }
          }
          if (Object.keys(nextTiers).length > 0) {
            nextCp.tiers = nextTiers;
          } else {
            delete nextCp.tiers;
          }
        } else {
          nextCp[ck] = clonePlainJson(cv);
        }
      }
      base.ceremonyPolicy = nextCp;
      continue;
    }
    if (
      k === "adr" ||
      k === "volatilityAudit" ||
      k === "standardsDiscovery" ||
      k === "projectDesign"
    ) {
      if (v === null) {
        delete base[k];
      } else {
        const prevSub =
          base[k] && typeof base[k] === "object"
            ? (base[k] as Record<string, unknown>)
            : {};
        const merged = {
          ...prevSub,
          ...clonePlainJson(v as Record<string, unknown>),
        };
        base[k] =
          k === "projectDesign"
            ? ProcessProjectDesignSchema.parse(merged)
            : merged;
      }
      continue;
    }
    base[k] = clonePlainJson(v);
  }

  return ProcessProfileSchema.parse(base);
}

function syncMethodologySkillsInManifest(
  projectRoot: string,
  manifest: TeamManifest,
  processCleared: boolean,
): void {
  const skillsSet = new Set(manifest.skills);

  if (manifest.process) {
    const adrEnabled = manifest.process.adr?.enabled !== false;
    if (adrEnabled) {
      skillsSet.add("skills/adr");
    } else {
      skillsSet.delete("skills/adr");
    }

    const volatilityEnabled = manifest.process.volatilityAudit?.enabled === true;
    if (volatilityEnabled) {
      skillsSet.add("skills/volatility-audit");
    } else {
      skillsSet.delete("skills/volatility-audit");
    }
  } else if (processCleared) {
    skillsSet.delete("skills/volatility-audit");
  }

  manifest.skills = Array.from(skillsSet);
  // Validate complete manifest atomically before scaffolding any missing stock skill files
  TeamManifestSchema.parse(manifest);

  if (skillsSet.has("skills/adr")) {
    const adrSkillPath = assertContainedPath(
      projectRoot,
      ".agent-team/skills/adr/SKILL.md",
      "adr skill",
    );
    if (!fsSync.existsSync(adrSkillPath)) {
      fsSync.mkdirSync(path.dirname(adrSkillPath), { recursive: true });
      fsSync.writeFileSync(
        adrSkillPath,
        renderAdrSkillTemplate(manifest),
        "utf8",
      );
    }
  }

  if (skillsSet.has("skills/volatility-audit")) {
    const volSkillPath = assertContainedPath(
      projectRoot,
      ".agent-team/skills/volatility-audit/SKILL.md",
      "volatility-audit skill",
    );
    if (!fsSync.existsSync(volSkillPath)) {
      fsSync.mkdirSync(path.dirname(volSkillPath), { recursive: true });
      fsSync.writeFileSync(
        volSkillPath,
        renderVolatilityAuditSkillTemplate(manifest),
        "utf8",
      );
    }
  }
}

function buildMethodologySnapshot(
  projectId: string | null,
  projectRoot: string,
  preloadedManifest?: TeamManifest | null,
) {
  const normalizedRoot = projectRoot.replace(/\\/g, "/");
  const teamYamlPath = assertContainedPath(
    projectRoot,
    ".agent-team/team.yaml",
    "team.yaml",
  );
  let manifest: TeamManifest | null = preloadedManifest ?? null;
  let configured = false;

  if (manifest) {
    configured = true;
  } else if (fsSync.existsSync(teamYamlPath)) {
    manifest = loadTeamManifest(projectRoot);
    configured = true;
  }

  const architecture = manifest?.architecture ?? null;
  const processProfile = manifest?.process ?? null;
  const fitness = evaluateFitnessStatus(
    projectRoot,
    architecture?.fitnessFunctions,
    undefined,
    { archLayersCount: architecture?.layers.length ?? 0 },
  );
  const appmapCfg = architecture?.runtimeVerification?.appmap;
  const appmap = detectAppMapAvailability(
    projectRoot,
    appmapCfg
      ? {
          configPath: appmapCfg.configPath,
          goldTracesDir: appmapCfg.goldTracesDir,
          requiredSkills: appmapCfg.skills,
        }
      : undefined,
  );

  const companions = {
    catalog: COMPANION_CATALOG,
    configured: architecture?.companions ?? {},
    contextTax: computeCompanionContextTax(architecture?.companions),
  };

  let glossaryStatus: GlossaryStatus;
  try {
    glossaryStatus = inspectGlossaryStatus(projectRoot, architecture?.glossary);
  } catch (err) {
    glossaryStatus = {
      enabled: Boolean(architecture?.glossary?.enabled),
      path: architecture?.glossary?.path ?? DEFAULT_GLOSSARY_PATH,
      exists: false,
      bytes: 0,
      maxBytes:
        architecture?.glossary?.maxBytes ?? DEFAULT_GLOSSARY_MAX_BYTES,
      status: "missing",
      warnings: [err instanceof Error ? err.message : String(err)],
    };
  }

  let builtinLayerScan: LayerScanReport | null = null;
  let builtinLayerScanError: string | null = null;
  if (
    architecture &&
    fitness.configured?.resolvedLinter === "builtin-ts" &&
    fitness.configured.mode !== "off"
  ) {
    try {
      builtinLayerScan = scanArchitectureLayers(projectRoot, architecture);
    } catch (err) {
      builtinLayerScan = null;
      builtinLayerScanError =
        err instanceof Error ? err.message : String(err);
    }
  }

  const callChainIssues = architecture
    ? validateCoreUseCaseCallChains(architecture)
    : [];
  const callChainValidation = {
    ok: callChainIssues.length === 0,
    enabled: Boolean(architecture?.callChainValidation),
    issues: callChainIssues,
  };

  const previewMarkdown = manifest
    ? renderMethodologyRulesSection(manifest)
    : "";
  const previewChars = previewMarkdown.length;
  const compiledPreview = {
    markdown: previewMarkdown,
    chars: previewChars,
    estTokens: previewChars > 0 ? Math.max(1, Math.ceil(previewChars / 4)) : 0,
    maxChars: METHODOLOGY_PREVIEW_MAX_CHARS,
  };

  return {
    ok: true as const,
    projectId: manifest?.project.id ?? projectId,
    projectRoot: normalizedRoot,
    workspaceRoot: normalizedRoot,
    configured,
    architecture,
    process: processProfile,
    presets: {
      architecture: listArchitecturePresets(),
      process: listProcessPresets(),
    },
    fitness,
    appmap,
    companions,
    glossaryStatus,
    builtinLayerScan,
    builtinLayerScanError,
    recommendations: {
      stack: fitness.stack,
      fitness: fitness.recommendations,
      appmap,
    },
    callChainValidation,
    compiledPreview,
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
  let writtenTokenPort: number | null = null;

  const envToken = process.env.AGENT_STUDIO_TOKEN?.trim();
  const validEnvToken =
    envToken && envToken.length >= 32 && !/\s/.test(envToken)
      ? envToken
      : undefined;
  const authToken =
    options.authToken && options.authToken.trim().length > 0
      ? options.authToken.trim()
      : (validEnvToken ?? generateAuthToken());
  const mockupCapSecret = crypto.randomBytes(32);
  const authFailLimiter = createSlidingWindowRateLimiter(
    AUTH_FAIL_RATE_LIMIT,
    AUTH_FAIL_RATE_WINDOW_MS,
  );
  const feedbackGithubLimiter =
    options.feedbackDeps?.rateLimiter ??
    createSlidingWindowRateLimiter(
      FEEDBACK_GITHUB_ISSUE_RATE_LIMIT,
      FEEDBACK_GITHUB_ISSUE_RATE_WINDOW_MS,
    );
  const feedbackNoteLimiter = createSlidingWindowRateLimiter(
    FEEDBACK_NOTE_RATE_LIMIT,
    FEEDBACK_NOTE_RATE_WINDOW_MS,
  );
  const wsAuthOpts = {
    extraWorkspaces: options.extraWorkspaces,
    allowTempWorkspaces: options.allowTempWorkspaces,
  };

  let debounceTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let closed = false;
  let shutdownRequested = false;

  interface MockupFingerprint {
    id: string;
    slug: string;
    project: string;
    abs_dir: string;
    assetMtimeMs: number;
    assetSize: number;
    controlsMtimeMs: number;
    controlsSize: number;
    chatMtimeMs: number;
    feedbackMtimeMs: number;
    isStub: boolean;
  }

  const mockupWatchers = new Set<fsSync.FSWatcher>();
  const mockupWatchedDirs = new Set<string>();
  const mockupRecursiveWatchedDirs = new Set<string>();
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
  let mockupReconcileDebounceTimer: NodeJS.Timeout | null = null;
  let mockupPollInFlight = false;
  let mockupPollPending = false;
  let lastMockupActivityReconcileAtMs = 0;
  let mockupActivityReconcileInFlight = false;
  let promptMirrorChain: Promise<void> = Promise.resolve();
  const mockupActivity = new MockupActivityTracker();
  let pendingFeedbackWatchCount = 0;
  const feedbackWatchHub = new MockupFeedbackWatchHub();
  const hasActiveMockupConsumers = (): boolean =>
    sseClients.size > 0 ||
    feedbackWatchHub.getActiveWaiterCount() > 0 ||
    pendingFeedbackWatchCount > 0;
  const ACTIVE_SNAPSHOT_CACHE_TTL_MS = 1000;
  const snapshotCacheBySession = new Map<
    string,
    { mtimeMs: number; fetchedAtMs: number; snapshot: RichSessionSnapshot }
  >();
  const SCAN_CACHE_TTL_MS = 2500;
  let scanCacheGen = 0;
  const scanCacheByKey = new Map<
    string,
    { atMs: number; entries: MockupEntry[] }
  >();
  const scanInFlightByKey = new Map<
    string,
    { gen: number; promise: Promise<MockupEntry[]> }
  >();
  const AVAILABLE_TARGETS_CACHE_TTL_MS = 2500;
  let availableTargetsCacheGen = 0;
  const availableTargetsCache = new Map<
    string,
    { atMs: number; targets: MockupChatTarget[] }
  >();
  const availableTargetsInFlight = new Map<
    string,
    { gen: number; promise: Promise<MockupChatTarget[]> }
  >();
  let discoveredSessionTargetsCacheGen = 0;
  const discoveredSessionTargetsCache = new Map<
    string,
    { atMs: number; targets: MockupChatTarget[] }
  >();
  const discoveredSessionTargetsInFlight = new Map<
    string,
    { gen: number; promise: Promise<MockupChatTarget[]> }
  >();

  const snapshotHasActiveState = (snapshot: RichSessionSnapshot): boolean =>
    snapshot.agents.some(
      (a) =>
        a.status === "WORKING" ||
        a.status === "THINKING" ||
        Boolean(a.activeTool),
    );

  const MAX_MOCKUP_WATCHERS = 128;
  const SUPPORTS_RECURSIVE_WATCH =
    process.platform === "win32" || process.platform === "darwin";
  const MOCKUP_ACTIVITY_RECONCILE_ACTIVE_MS = 1_200;
  const MOCKUP_ACTIVITY_RECONCILE_IDLE_MS = 5_000;
  const PUSH_RECONCILE_DEBOUNCE_MS = 200;
  const LINUX_NESTED_SKIP_DIRS = new Set([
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

  const invalidateAvailableTargetsCache = (): void => {
    availableTargetsCacheGen += 1;
    availableTargetsCache.clear();
    availableTargetsInFlight.clear();
  };

  const invalidateDiscoveredSessionTargetsCache = (): void => {
    discoveredSessionTargetsCacheGen += 1;
    discoveredSessionTargetsCache.clear();
    discoveredSessionTargetsInFlight.clear();
  };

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

  const makeScanCacheKey = (workspace?: string): string => {
    const wsNorm = workspace?.trim()
      ? normalizeComparePath(path.resolve(workspace.trim()))
      : "*";
    const extraNorm = (options.extraWorkspaces ?? [])
      .map((w) => normalizeComparePath(path.resolve(w)))
      .sort();
    return JSON.stringify([wsNorm, extraNorm]);
  };

  const setScanCacheEntry = (key: string, entries: MockupEntry[]): void => {
    scanCacheByKey.set(key, { atMs: Date.now(), entries });
    while (scanCacheByKey.size > 32) {
      const oldest = scanCacheByKey.keys().next().value;
      if (oldest === undefined) break;
      scanCacheByKey.delete(oldest);
    }
  };

  const invalidateScanCache = (): void => {
    scanCacheGen += 1;
    scanCacheByKey.clear();
    scanInFlightByKey.clear();
  };

  const getCachedScanEntries = async (
    workspace?: string,
    scanOpts?: { forceRefresh?: boolean },
  ): Promise<MockupEntry[]> => {
    const key = makeScanCacheKey(workspace);
    const nowMs = Date.now();
    if (!scanOpts?.forceRefresh) {
      const cached = scanCacheByKey.get(key);
      if (cached && nowMs - cached.atMs < SCAN_CACHE_TTL_MS) {
        return cached.entries;
      }
      const existingFlight = scanInFlightByKey.get(key);
      if (existingFlight && existingFlight.gen === scanCacheGen) {
        return existingFlight.promise;
      }
    }
    const capturedGen = scanCacheGen;
    const promise = (async () => {
      const entries = await scanMockupEntries({
        extraMockupDirs,
        workspaceRoots: options.extraWorkspaces,
        ...(workspace?.trim() ? { workspace: workspace.trim() } : {}),
      });
      if (capturedGen === scanCacheGen) {
        setScanCacheEntry(key, entries);
      }
      return entries;
    })().finally(() => {
      if (scanInFlightByKey.get(key)?.promise === promise) {
        scanInFlightByKey.delete(key);
      }
    });
    scanInFlightByKey.set(key, { gen: capturedGen, promise });
    return promise;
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
    const entries = await getCachedScanEntries(scope?.workspace);
    const hit = resolveMockupTarget(target, entries, {
      projectId: scope?.project,
      workspacePath: scope?.workspace,
    });
    if (hit) return hit;
    const freshEntries = await getCachedScanEntries(scope?.workspace, {
      forceRefresh: true,
    });
    return resolveMockupTarget(target, freshEntries, {
      projectId: scope?.project,
      workspacePath: scope?.workspace,
    });
  };

  const computeEntryFingerprint = async (
    entry: MockupEntry,
    opts?: { refreshStub?: boolean; realBaseDir?: string },
  ): Promise<MockupFingerprint | null> => {
    try {
      const htmlSt = await fs.lstat(entry.file_path);
      if (htmlSt.isSymbolicLink() || !htmlSt.isFile()) return null;
      const { assetMtimeMs, assetSize } = await scanRenderAssetStats(
        entry.abs_dir,
        htmlSt.mtimeMs,
        htmlSt.size,
        2,
        opts?.realBaseDir,
      );
      const ctrlSt = await fs
        .lstat(path.join(entry.abs_dir, "controls.json"))
        .catch(() => null);
      const controlsValid = Boolean(
        ctrlSt && !ctrlSt.isSymbolicLink() && ctrlSt.isFile(),
      );
      const chatSt = await fs
        .lstat(path.join(entry.abs_dir, "CHAT.jsonl"))
        .catch(() => null);
      const fbSt = await fs
        .lstat(path.join(entry.abs_dir, "FEEDBACK.md"))
        .catch(() => null);
      const isStub = opts?.refreshStub
        ? await detectMockupStub(entry.file_path)
        : (entry.is_stub ?? (await detectMockupStub(entry.file_path)));
      return {
        id: entry.id,
        slug: entry.slug,
        project: entry.project,
        abs_dir: entry.abs_dir,
        assetMtimeMs,
        assetSize,
        controlsMtimeMs: controlsValid ? ctrlSt!.mtimeMs : 0,
        controlsSize: controlsValid ? ctrlSt!.size : 0,
        chatMtimeMs:
          chatSt && !chatSt.isSymbolicLink() && chatSt.isFile()
            ? chatSt.mtimeMs
            : 0,
        feedbackMtimeMs:
          fbSt && !fbSt.isSymbolicLink() && fbSt.isFile() ? fbSt.mtimeMs : 0,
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
    if (mockupReconcileDebounceTimer) {
      clearTimeout(mockupReconcileDebounceTimer);
      mockupReconcileDebounceTimer = null;
    }
    mockupPollPending = false;
    lastMockupActivityReconcileAtMs = 0;
    mockupActivityReconcileInFlight = false;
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
    mockupRecursiveWatchedDirs.clear();
    mockupFingerprints.clear();
    snapshotCacheBySession.clear();
    invalidateScanCache();
    invalidateAvailableTargetsCache();
    invalidateDiscoveredSessionTargetsCache();
  };

  const removeSseClient = (client: SseClient): void => {
    sseClients.delete(client);
    if (!hasActiveMockupConsumers()) {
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
      let workspaceMatched = false;
      if (client.workspace) {
        const targetPath = entryAbsDir || fallbackWorkspacePath;
        if (!targetPath || !pathMatchesRoot(targetPath, client.workspace)) {
          continue;
        }
        workspaceMatched = true;
      }
      if (
        !workspaceMatched &&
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
        let scopedActivity: typeof event.activity | null;
        if (event.mockupId) {
          scopedActivity = mockupActivity.getActivity(event.mockupId, clientIde);
        } else if (
          mockupActivity.isActivityVisibleForIde(event.activity, clientIde)
        ) {
          const dispIde = event.activity.dispatcher?.ide?.trim().toLowerCase();
          if (
            event.activity.dispatcher &&
            dispIde &&
            dispIde !== "mcp" &&
            dispIde !== clientIde
          ) {
            const { dispatcher: _omitDisp, ...restAct } = event.activity;
            scopedActivity = restAct;
          } else {
            scopedActivity = event.activity;
          }
        } else {
          scopedActivity = null;
        }
        if (!scopedActivity) {
          if (event.reasons.length === 1 && event.reasons[0] === "activity") {
            continue;
          }
          const filteredReasons = event.reasons.filter((r) => r !== "activity");
          if (filteredReasons.length === 0) continue;
          const { activity: _omit, ...rest } = event;
          outFrame = `event: mockup\ndata: ${JSON.stringify({ ...rest, reasons: filteredReasons })}\n\n`;
        } else {
          outFrame = `event: mockup\ndata: ${JSON.stringify({ ...event, activity: scopedActivity })}\n\n`;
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
                controlsMtimeMs: Math.round(fp.controlsMtimeMs),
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

  const getActiveAuthorizedSseWorkspaces = (): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const client of sseClients) {
      if (client.res.writableEnded || client.res.destroyed) continue;
      const ws = client.workspace?.trim();
      if (!ws || !isAuthorizedWorkspaceRoot(ws, wsAuthOpts)) continue;
      const resolved = path.resolve(ws);
      const norm = normalizeComparePath(resolved);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(resolved);
    }
    return out;
  };

  const getActiveAuthorizedWatchWorkspaces = (): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const wsRaw of feedbackWatchHub.getActiveWorkspaces()) {
      const ws = wsRaw.trim();
      if (!ws || !isAuthorizedWorkspaceRoot(ws, wsAuthOpts)) continue;
      const resolved = path.resolve(ws);
      const norm = normalizeComparePath(resolved);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(resolved);
    }
    return out;
  };

  const getMergedWatchWorkspaceRoots = (
    activeSseWorkspaces: ReadonlyArray<string>,
  ): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const ws of [...activeSseWorkspaces, ...(options.extraWorkspaces ?? [])]) {
      const resolved = path.resolve(ws);
      const norm = normalizeComparePath(resolved);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(resolved);
    }
    return out;
  };

  const isCoveredByRecursiveWatcher = (resolvedDir: string): boolean => {
    if (!SUPPORTS_RECURSIVE_WATCH) return false;
    for (const rw of mockupRecursiveWatchedDirs) {
      if (pathMatchesRoot(resolvedDir, rw)) {
        return true;
      }
    }
    return false;
  };

  const attachWatchersForDirs = (
    dirs: Iterable<string>,
    recursive = false,
  ): void => {
    if (!hasActiveMockupConsumers() || closed) return;
    const useRecursive = recursive && SUPPORTS_RECURSIVE_WATCH;
    const onWatchEvent = (): void => {
      if (!hasActiveMockupConsumers() || closed) return;
      invalidateScanCache();
      if (mockupPollInFlight) {
        mockupPollPending = true;
      }
      if (mockupWatchDebounceTimer) {
        clearTimeout(mockupWatchDebounceTimer);
      }
      mockupWatchDebounceTimer = setTimeout(() => {
        mockupWatchDebounceTimer = null;
        void pollMockupChanges(false);
      }, SSE_DEBOUNCE_MS);
      mockupWatchDebounceTimer.unref();
    };
    for (const dir of dirs) {
      if (mockupWatchers.size >= MAX_MOCKUP_WATCHERS) break;
      const resolved = path.resolve(dir);
      if (mockupWatchedDirs.has(resolved)) continue;
      if (isCoveredByRecursiveWatcher(resolved)) continue;

      let w: fsSync.FSWatcher | null = null;
      let attachedRecursive = false;
      if (useRecursive) {
        try {
          w = fsSync.watch(
            resolved,
            { persistent: false, recursive: true },
            onWatchEvent,
          );
          attachedRecursive = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
          if (code === "ENOSPC" || code === "EMFILE") {
            break;
          }
          // Fall back to non-recursive watch without adding to mockupRecursiveWatchedDirs
        }
      }
      if (!w) {
        try {
          w = fsSync.watch(resolved, { persistent: false }, onWatchEvent);
          attachedRecursive = false;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
          if (code === "ENOSPC" || code === "EMFILE") {
            break;
          }
          continue;
        }
      }

      const watcher = w;
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        mockupWatchers.delete(watcher);
        mockupWatchedDirs.delete(resolved);
        mockupRecursiveWatchedDirs.delete(resolved);
      });
      mockupWatchers.add(watcher);
      mockupWatchedDirs.add(resolved);
      if (attachedRecursive) {
        mockupRecursiveWatchedDirs.add(resolved);
      }
    }
  };

  const collectLinuxNestedAssetDirs = async (
    baseDir: string,
  ): Promise<string[]> => {
    const nested: string[] = [];
    const walk = async (curDir: string, depth: number): Promise<void> => {
      if (depth >= 2) return;
      const children = await fs
        .readdir(curDir, { withFileTypes: true })
        .catch(() => []);
      for (const ch of children) {
        if (!ch.isDirectory() || ch.isSymbolicLink()) continue;
        if (
          ch.name.startsWith(".") ||
          LINUX_NESTED_SKIP_DIRS.has(ch.name.toLowerCase())
        ) {
          continue;
        }
        const sub = path.join(curDir, ch.name);
        nested.push(sub);
        await walk(sub, depth + 1);
      }
    };
    await walk(baseDir, 0);
    return nested;
  };

  const reconcileMockupSessionActivity = async (
    entries: MockupEntry[],
    fingerprintsSnapshot: Map<string, MockupFingerprint>,
    alreadyNotifiedIds: Set<string>,
  ): Promise<void> => {
    if (
      !hasActiveMockupConsumers() ||
      closed ||
      mockupActivityReconcileInFlight
    ) {
      return;
    }
    mockupActivityReconcileInFlight = true;
    lastMockupActivityReconcileAtMs = Date.now();
    try {
      const nowMs = Date.now();
      const FRESH_WINDOW_MS = 5 * 60_000;
      const discovered = await aggregator
        .discoverSessions({ limit: 20 })
        .catch(() => []);
      if (!hasActiveMockupConsumers() || closed) return;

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
      if (!hasActiveMockupConsumers() || closed) return;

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
        const fp = fingerprintsSnapshot.get(id);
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
                  controlsMtimeMs: Math.round(fp.controlsMtimeMs),
                  chatMtimeMs: Math.round(fp.chatMtimeMs),
                  feedbackMtimeMs: Math.round(fp.feedbackMtimeMs),
                }
              : {}),
            ...(act ? { activity: act } : {}),
          },
          en?.abs_dir,
        );
      }
    } catch {
      // Non-fatal mockup activity reconcile error
    } finally {
      mockupActivityReconcileInFlight = false;
    }
  };

  const pollMockupChanges = async (seedOnly: boolean): Promise<void> => {
    if (!hasActiveMockupConsumers() || closed) return;
    if (mockupPollInFlight) {
      if (!seedOnly) {
        mockupPollPending = true;
      }
      return;
    }
    mockupPollInFlight = true;
    mockupPollPending = false;
    const pollStartScanGen = scanCacheGen;
    try {
      const activeSseWorkspaces = getActiveAuthorizedSseWorkspaces();
      const activeWatchWorkspaces = getActiveAuthorizedWatchWorkspaces();
      const priorityWorkspaces = [
        ...activeSseWorkspaces,
        ...activeWatchWorkspaces,
      ];
      const mergedWorkspaceRoots =
        getMergedWatchWorkspaceRoots(priorityWorkspaces);
      const entries = await scanMockupEntries({
        extraMockupDirs,
        workspaceRoots: mergedWorkspaceRoots,
      });
      if (!hasActiveMockupConsumers() || closed) return;

      if (seedOnly) {
        for (const e of entries) {
          if (mockupFingerprints.has(e.id)) continue;
          const fp = await computeEntryFingerprint(e);
          if (!hasActiveMockupConsumers() || closed) return;
          if (fp && !mockupFingerprints.has(fp.id)) {
            mockupFingerprints.set(fp.id, fp);
          }
        }
        if (
          activeSseWorkspaces.length === 0 &&
          pollStartScanGen === scanCacheGen
        ) {
          setScanCacheEntry(makeScanCacheKey(undefined), entries);
        }
      }

      const watchPlan = await listConfiguredMockupWatchPlan({
        extraMockupDirs,
        workspaceRoots: mergedWorkspaceRoots,
        priorityWorkspaceRoots: priorityWorkspaces,
      });
      if (!hasActiveMockupConsumers() || closed) return;
      attachWatchersForDirs(watchPlan.recursiveDirs, true);

      const activeEntryDirs: string[] = [];
      const otherEntryDirs: string[] = [];
      const parentAndRootDirs: string[] = [];
      for (const e of entries) {
        const isPriority = priorityWorkspaces.some((ws) =>
          pathMatchesRoot(e.abs_dir, ws),
        );
        if (isPriority) {
          activeEntryDirs.push(e.abs_dir);
        } else {
          otherEntryDirs.push(e.abs_dir);
        }
        parentAndRootDirs.push(path.dirname(e.abs_dir));
        if (e.scan_root) parentAndRootDirs.push(e.scan_root);
      }
      attachWatchersForDirs(activeEntryDirs, true);
      attachWatchersForDirs(otherEntryDirs, true);
      attachWatchersForDirs(parentAndRootDirs, false);
      attachWatchersForDirs(watchPlan.shallowDirs, false);
      if (!SUPPORTS_RECURSIVE_WATCH) {
        for (const dir of [...activeEntryDirs, ...otherEntryDirs]) {
          if (mockupWatchers.size >= MAX_MOCKUP_WATCHERS) break;
          const nestedDirs = await collectLinuxNestedAssetDirs(dir);
          attachWatchersForDirs(nestedDirs, false);
        }
      }
      if (seedOnly) return;

      const nextFingerprints = new Map<string, MockupFingerprint>();
      const alreadyNotifiedIds = new Set<string>();
      let detectedFilesystemChange = false;
      for (const e of entries) {
        const fp = await computeEntryFingerprint(e);
        if (!fp) continue;
        nextFingerprints.set(fp.id, fp);
        const prev = mockupFingerprints.get(fp.id);
        if (!prev) {
          detectedFilesystemChange = true;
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
              controlsMtimeMs: Math.round(fp.controlsMtimeMs),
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
        if (
          fp.controlsMtimeMs !== prev.controlsMtimeMs ||
          fp.controlsSize !== prev.controlsSize
        ) {
          reasons.push("controls");
        }
        if (fp.chatMtimeMs !== prev.chatMtimeMs) {
          reasons.push("chat");
        }
        if (fp.feedbackMtimeMs !== prev.feedbackMtimeMs) {
          reasons.push("feedback");
          if (fp.feedbackMtimeMs > 0) {
            const fbTail = await readSafeFeedbackTail(e).catch(() => null);
            if (fbTail) {
              const fbWsRoot =
                mergedWorkspaceRoots.find((ws) =>
                  pathMatchesRoot(e.abs_dir, ws),
                ) ?? e.scan_root;
              feedbackWatchHub.emitFeedbackFileDelta({
                entry: e,
                mtimeMs: fbTail.mtimeMs,
                tailPreview: fbTail.tailPreview,
                workspaceRoot: fbWsRoot,
              });
            }
          }
        }
        if (reasons.length > 0) {
          detectedFilesystemChange = true;
          if (reasons.includes("chat")) {
            invalidateAvailableTargetsCache();
          }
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
              controlsMtimeMs: Math.round(fp.controlsMtimeMs),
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
            detectedFilesystemChange = true;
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
      }

      if (detectedFilesystemChange) {
        invalidateScanCache();
      } else if (
        activeSseWorkspaces.length === 0 &&
        pollStartScanGen === scanCacheGen
      ) {
        setScanCacheEntry(makeScanCacheKey(undefined), entries);
      }

      mockupFingerprints.clear();
      for (const [k, v] of nextFingerprints.entries()) {
        mockupFingerprints.set(k, v);
      }

      if (!seedOnly) {
        const nowMs = Date.now();
        const hasFreshActive =
          hasActiveMockupConsumers() &&
          (entries.some((e) => Boolean(mockupActivity.getActivity(e.id)?.active)) ||
            aggregator.pushBus
              .discoverPushSessions()
              .some((s) => nowMs - s.mtimeMs < 5 * 60_000));
        const reconcileIntervalMs = hasFreshActive
          ? MOCKUP_ACTIVITY_RECONCILE_ACTIVE_MS
          : MOCKUP_ACTIVITY_RECONCILE_IDLE_MS;
        if (
          !mockupActivityReconcileInFlight &&
          nowMs - lastMockupActivityReconcileAtMs >= reconcileIntervalMs
        ) {
          void reconcileMockupSessionActivity(
            entries,
            new Map(nextFingerprints),
            alreadyNotifiedIds,
          );
        }
      }
    } catch {
      // Non-fatal mockup poll error
    } finally {
      mockupPollInFlight = false;
      if (mockupPollPending && hasActiveMockupConsumers() && !closed) {
        mockupPollPending = false;
        queueMicrotask(() => {
          if (hasActiveMockupConsumers() && !closed) {
            void pollMockupChanges(false);
          }
        });
      }
    }
  };

  const seedWorkspaceMockups = async (workspacePath: string): Promise<void> => {
    if (!hasActiveMockupConsumers() || closed) return;
    if (!isAuthorizedWorkspaceRoot(workspacePath, wsAuthOpts)) return;
    try {
      const resolvedWs = path.resolve(workspacePath);
      const entries = await scanMockupEntries({
        extraMockupDirs,
        workspaceRoots: [resolvedWs],
        workspace: resolvedWs,
      });
      if (!hasActiveMockupConsumers() || closed) return;
      for (const e of entries) {
        if (mockupFingerprints.has(e.id)) continue;
        const fp = await computeEntryFingerprint(e);
        if (!hasActiveMockupConsumers() || closed) return;
        if (fp && !mockupFingerprints.has(fp.id)) {
          mockupFingerprints.set(fp.id, fp);
        }
      }
      const watchPlan = await listConfiguredMockupWatchPlan({
        priorityWorkspaceRoots: [resolvedWs],
      });
      if (!hasActiveMockupConsumers() || closed) return;
      attachWatchersForDirs(watchPlan.recursiveDirs, true);
      attachWatchersForDirs(
        entries.map((e) => e.abs_dir),
        true,
      );
      attachWatchersForDirs(
        entries.flatMap((e) => [
          path.dirname(e.abs_dir),
          ...(e.scan_root ? [e.scan_root] : []),
        ]),
        false,
      );
      attachWatchersForDirs(watchPlan.shallowDirs, false);
      if (!SUPPORTS_RECURSIVE_WATCH) {
        for (const e of entries) {
          if (mockupWatchers.size >= MAX_MOCKUP_WATCHERS) break;
          const nestedDirs = await collectLinuxNestedAssetDirs(e.abs_dir);
          attachWatchersForDirs(nestedDirs, false);
        }
      }
    } catch {
      // Non-fatal workspace seed error
    }
  };

  const collectDiscoveredSessionTargets = async (
    wsRoot: string | undefined,
    projectId: string,
    normIde: string | undefined,
    hasIdeFilter: boolean,
  ): Promise<MockupChatTarget[]> => {
    const sessKey = JSON.stringify([
      wsRoot ? normalizeComparePath(path.resolve(wsRoot)) : "",
      projectId.toLowerCase(),
      normIde ?? "",
    ]);
    const nowMs = Date.now();
    const cached = discoveredSessionTargetsCache.get(sessKey);
    if (cached && nowMs - cached.atMs < AVAILABLE_TARGETS_CACHE_TTL_MS) {
      return cached.targets;
    }
    const existingFlight = discoveredSessionTargetsInFlight.get(sessKey);
    if (existingFlight && existingFlight.gen === discoveredSessionTargetsCacheGen) {
      return existingFlight.promise;
    }
    const capturedGen = discoveredSessionTargetsCacheGen;
    const promise = (async () => {
      const out: MockupChatTarget[] = [];
      const discoveredSessions = await aggregator
        .discoverSessions({
          ...(wsRoot ? { workspace: wsRoot } : {}),
          ...(hasIdeFilter ? { ide: normIde } : {}),
          limit: 20,
        })
        .catch(() => []);
      const activeSessions = discoveredSessions
        .filter((s) => {
          if (
            s.sessionId.startsWith("prompt-") ||
            s.sessionId.startsWith("mcp-")
          ) {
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
            s.projectId!.toLowerCase() === projectId.toLowerCase()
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
            out.push({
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
            out.push({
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
          out.push({
            agentId: "root",
            agentLabel: s.title || "Main Agent",
            sessionId: s.sessionId,
            ide: s.ide,
            ...(s.status ? { status: s.status } : {}),
            source: "active_session",
          });
        }
      }
      if (capturedGen === discoveredSessionTargetsCacheGen) {
        discoveredSessionTargetsCache.set(sessKey, {
          atMs: Date.now(),
          targets: out,
        });
        while (discoveredSessionTargetsCache.size > 50) {
          const oldest = discoveredSessionTargetsCache.keys().next().value;
          if (oldest === undefined) break;
          discoveredSessionTargetsCache.delete(oldest);
        }
      }
      return out;
    })().finally(() => {
      if (discoveredSessionTargetsInFlight.get(sessKey)?.promise === promise) {
        discoveredSessionTargetsInFlight.delete(sessKey);
      }
    });
    discoveredSessionTargetsInFlight.set(sessKey, {
      gen: capturedGen,
      promise,
    });
    return promise;
  };

  const collectAvailableMockupTargetsUncached = async (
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

    // 3. Active workspace discovered sessions + live RichAgentNode statuses (cached briefly)
    const wsRoot = workspaceScope?.trim() || entry.scan_root;
    const sessionTargets = await collectDiscoveredSessionTargets(
      wsRoot,
      entry.project,
      normIde,
      hasIdeFilter,
    );
    for (const st of sessionTargets) {
      pushTarget(st);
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
      const team = await discoverTeamDetailsCached(
        [teamRoot],
        teamRoot,
        15_000,
      ).catch(() => null);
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

  const collectAvailableMockupTargets = async (
    entry: MockupEntry,
    chatMessages: ReadonlyArray<MockupChatMessage>,
    workspaceScope?: string,
    ideFilter?: string,
  ): Promise<MockupChatTarget[]> => {
    const cacheKey = JSON.stringify([
      entry.id,
      workspaceScope?.trim()
        ? normalizeComparePath(path.resolve(workspaceScope.trim()))
        : "",
      ideFilter?.trim().toLowerCase() ?? "",
    ]);
    const nowMs = Date.now();
    const cached = availableTargetsCache.get(cacheKey);
    if (cached && nowMs - cached.atMs < AVAILABLE_TARGETS_CACHE_TTL_MS) {
      return cached.targets;
    }
    const existingFlight = availableTargetsInFlight.get(cacheKey);
    if (existingFlight && existingFlight.gen === availableTargetsCacheGen) {
      return existingFlight.promise;
    }
    const capturedGen = availableTargetsCacheGen;
    const promise = collectAvailableMockupTargetsUncached(
      entry,
      chatMessages,
      workspaceScope,
      ideFilter,
    )
      .then((targets) => {
        if (capturedGen === availableTargetsCacheGen) {
          availableTargetsCache.set(cacheKey, { atMs: Date.now(), targets });
          while (availableTargetsCache.size > 50) {
            const oldest = availableTargetsCache.keys().next().value;
            if (oldest === undefined) break;
            availableTargetsCache.delete(oldest);
          }
        }
        return targets;
      })
      .finally(() => {
        if (availableTargetsInFlight.get(cacheKey)?.promise === promise) {
          availableTargetsInFlight.delete(cacheKey);
        }
      });
    availableTargetsInFlight.set(cacheKey, { gen: capturedGen, promise });
    return promise;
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

  const isMockupReconcileRelevantEvent = (ev: EnrichedEvent): boolean => {
    if (ev.kind === "thinking_start") return true;
    const tLow = (ev.toolName ?? "").trim().toLowerCase();
    if (
      tLow === "update_steps" ||
      tLow === "todowrite" ||
      tLow === "manage_todo_list"
    ) {
      return true;
    }
    return ev.kind === "tool_start" || ev.kind === "tool_end";
  };

  const onPushIngest = (events?: EnrichedEvent[]): void => {
    broadcastDebounced();
    invalidateAvailableTargetsCache();
    invalidateDiscoveredSessionTargetsCache();
    if (!events || events.length === 0) return;
    if (!hasActiveMockupConsumers() || closed) return;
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
        if (
          hasActiveMockupConsumers() &&
          !closed &&
          events.some(isMockupReconcileRelevantEvent)
        ) {
          if (mockupReconcileDebounceTimer) {
            clearTimeout(mockupReconcileDebounceTimer);
          }
          mockupReconcileDebounceTimer = setTimeout(() => {
            mockupReconcileDebounceTimer = null;
            if (!hasActiveMockupConsumers() || closed) return;
            void reconcileMockupSessionActivity(
              entries,
              new Map(mockupFingerprints),
              new Set(changedIds),
            );
          }, PUSH_RECONCILE_DEBOUNCE_MS);
          mockupReconcileDebounceTimer.unref();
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
    supersededBy?: string;
  }): void => {
    broadcastDebounced();
    invalidateAvailableTargetsCache();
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
          feedbackWatchHub.recordSelfWriteSuppression({
            mockupId: entry.id,
            promptId: prompt.id,
          });
          feedbackWatchHub.emitPromptAnsweredFeedback({ prompt, entry });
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
          const fbStatAfter = await fs
            .lstat(path.join(entry.abs_dir, "FEEDBACK.md"))
            .catch(() => null);
          if (fbStatAfter && !fbStatAfter.isSymbolicLink() && fbStatAfter.isFile()) {
            feedbackWatchHub.recordSelfWriteSuppression({
              mockupId: entry.id,
              promptId: prompt.id,
              feedbackMtimeMs: fbStatAfter.mtimeMs,
            });
          }
          notifyMockupChanged(entry.id, ["chat", "feedback", "prompt", "activity"], {
            slug: entry.slug,
            projectId: entry.project,
            absDir: entry.abs_dir,
          });
        } else if (evType === "canceled" || evType === "expired") {
          const isSuperseded =
            evType === "canceled" &&
            Boolean(ev?.supersededBy || prompt.supersededBy);
          if (!isSuperseded) {
            mockupActivity.recordPromptClosed(entry, prompt, evType);
          }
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
            text: isSuperseded
              ? `Superseded previous prompt: ${prompt.title}`
              : `Prompt ${evType}: ${prompt.title}`,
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

  const getActualPort = (): number => {
    const addr = server.address();
    return addr && typeof addr === "object" ? addr.port : (options.port ?? 8767);
  };

  const getPreviewOrigin = (req: IncomingMessage): string => {
    const reqHostHeader =
      typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    return computePreviewOrigin(reqHostHeader, boundHost, getActualPort(), req);
  };

  type MockupPathLookup =
    | { kind: "exact"; entry: MockupEntry }
    | { kind: "asset"; entry: MockupEntry; relAsset: string }
    | {
        kind: "parent_matches";
        matches: Array<{ entry: MockupEntry; parentPrefix: string }>;
      }
    | { kind: "none" };

  const matchMockupPathInEntries = (
    entries: MockupEntry[],
    rest: string,
  ): MockupPathLookup => {
    const exact = entries.find((e) => e.id === rest);
    if (exact) return { kind: "exact", entry: exact };

    const sorted = [...entries].sort((a, b) => b.id.length - a.id.length);
    for (const e of sorted) {
      if (rest.startsWith(e.id + "/")) {
        return {
          kind: "asset",
          entry: e,
          relAsset: rest.slice(e.id.length + 1),
        };
      }
    }

    const parentMatches = findMostSpecificParentMockupMatches(sorted, rest);
    if (parentMatches.length > 0) {
      return { kind: "parent_matches", matches: parentMatches };
    }
    return { kind: "none" };
  };

  const findEntryForMockupPath = async (
    rest: string,
  ): Promise<MockupPathLookup> => {
    const cached = await getCachedScanEntries();
    const hit = matchMockupPathInEntries(cached, rest);
    if (hit.kind !== "none") return hit;

    const nowMs = Date.now();
    for (const cachedWs of scanCacheByKey.values()) {
      if (nowMs - cachedWs.atMs >= SCAN_CACHE_TTL_MS) continue;
      const wsHit = matchMockupPathInEntries(cachedWs.entries, rest);
      if (wsHit.kind !== "none") return wsHit;
    }

    const priorityWorkspaces = [
      ...getActiveAuthorizedSseWorkspaces(),
      ...getActiveAuthorizedWatchWorkspaces(),
    ];
    if (priorityWorkspaces.length > 0) {
      const freshWithSse = await scanMockupEntries({
        extraMockupDirs,
        workspaceRoots: getMergedWatchWorkspaceRoots(priorityWorkspaces),
      });
      return matchMockupPathInEntries(freshWithSse, rest);
    }
    const fresh = await getCachedScanEntries(undefined, { forceRefresh: true });
    return matchMockupPathInEntries(fresh, rest);
  };

  const serveMockupAssetOrHtml = async (
    res: ServerResponse,
    target: string | MockupEntry,
    previewOrigin: string,
    relAsset?: string,
  ): Promise<void> => {
    const entry =
      typeof target === "string" ? await findMockupById(target) : target;
    if (!entry) {
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
      return;
    }
    if (relAsset) {
      const resolved = await resolveMockupAsset(entry.abs_dir, relAsset, {
        allowedExts: MOCKUP_SAFE_ASSET_EXTS,
        maxBytes: MAX_MOCKUP_ASSET_BYTES,
      });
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
      sendBytes(res, 200, mime, data, {
        "Access-Control-Allow-Origin": "*",
      });
      return;
    }

    try {
      const lst = await fs.lstat(entry.file_path);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      if (lst.size > MAX_MOCKUP_ASSET_BYTES) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Mockup too large");
        return;
      }
      const realDir = await fs.realpath(entry.abs_dir);
      const realFile = await fs.realpath(entry.file_path);
      if (!pathMatchesRoot(realFile, realDir)) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const rawHtml = await fs.readFile(entry.file_path, "utf8");
      const injected = injectMockupBridgeScript(rawHtml, previewOrigin);
      sendBytes(res, 200, "text/html; charset=utf-8", injected, {
        "Content-Security-Policy": buildMockupCspHeader(previewOrigin),
      });
    } catch {
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
    }
  };

  const serveStaticWeb = async (
    res: ServerResponse,
    pathname: string,
  ): Promise<void> => {
    const clean = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = await resolveMockupAsset(webDir, clean, {
      allowedExts: STATIC_WEB_ASSET_EXTS,
      maxBytes: MAX_MOCKUP_ASSET_BYTES,
    });
    if (resolved.status === 200 && resolved.filePath) {
      const ext = path.extname(resolved.filePath).toLowerCase();
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      const data = await fs.readFile(resolved.filePath);
      sendBytes(
        res,
        200,
        mime,
        data,
        ext === ".html"
          ? { "Content-Security-Policy": STUDIO_CSP_HTML }
          : undefined,
      );
      return;
    }

    // SPA fallback to dist/web/index.html if present
    const indexPath = path.join(webDir, "index.html");
    try {
      const lst = await fs.lstat(indexPath);
      if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= MAX_MOCKUP_ASSET_BYTES) {
        const html = await fs.readFile(indexPath);
        sendBytes(res, 200, "text/html; charset=utf-8", html, {
          "Content-Security-Policy": STUDIO_CSP_HTML,
        });
        return;
      }
    } catch {
      // Fallback placeholder shell when dist/web is not yet built
    }
    if (pathname === "/" || !pathname.includes(".")) {
      sendBytes(res, 200, "text/html; charset=utf-8", FALLBACK_STUDIO_HTML, {
        "Content-Security-Policy": STUDIO_CSP_HTML,
      });
      return;
    }
    sendBytes(res, 404, "text/plain; charset=utf-8", "Not Found");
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

    const actualPort = getActualPort();

    // Isolated signed capability mockup preview route (/api/mockup-p/<capToken>/*)
    // Allows opaque sandbox origin (`Origin: null`) & iframe loads, guarded by Host + signed capToken.
    if (pathname.startsWith("/api/mockup-p/")) {
      const reqHostHeader =
        typeof req.headers.host === "string"
          ? req.headers.host.trim().toLowerCase()
          : "";
      if (!isValidHostHeader(reqHostHeader, boundHost, actualPort, req)) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end();
        return;
      }
      if (method !== "GET") {
        sendBytes(res, 405, "text/plain; charset=utf-8", "Method Not Allowed");
        return;
      }
      const rawAfterPrefix = rawPathOnly.slice("/api/mockup-p/".length);
      const rawLow = rawAfterPrefix.toLowerCase();
      if (
        rawAfterPrefix.includes("..") ||
        rawAfterPrefix.includes("\\") ||
        rawLow.includes("%5c") ||
        rawLow.includes("%2e%2e")
      ) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const afterPrefix = pathname.slice("/api/mockup-p/".length);
      const slashIdx = afterPrefix.indexOf("/");
      if (slashIdx <= 0) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const capToken = afterPrefix.slice(0, slashIdx);
      const rest = afterPrefix.slice(slashIdx + 1);
      if (!rest || rest.includes("..") || rest.includes("\u0000")) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }

      const previewOrigin = getPreviewOrigin(req);
      const lookup = await findEntryForMockupPath(rest);

      if (lookup.kind === "exact") {
        if (
          !verifyMockupCapabilityToken(
            mockupCapSecret,
            capToken,
            lookup.entry.id,
          )
        ) {
          sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
          return;
        }
        await serveMockupAssetOrHtml(res, lookup.entry, previewOrigin);
        return;
      }

      if (lookup.kind === "asset") {
        if (
          !verifyMockupCapabilityToken(
            mockupCapSecret,
            capToken,
            lookup.entry.id,
          )
        ) {
          sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
          return;
        }
        await serveMockupAssetOrHtml(
          res,
          lookup.entry,
          previewOrigin,
          lookup.relAsset,
        );
        return;
      }

      if (lookup.kind === "parent_matches") {
        for (const m of lookup.matches) {
          if (
            verifyMockupCapabilityToken(mockupCapSecret, capToken, m.entry.id)
          ) {
            await serveMockupAssetOrHtml(
              res,
              m.entry,
              previewOrigin,
              rest.slice(m.parentPrefix.length),
            );
            return;
          }
        }
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
      return;
    }

    const originCheck = checkPromptOrigin(req, boundHost, actualPort);
    const sendApiJson = (
      targetRes: ServerResponse,
      status: number,
      body: unknown,
      extraHeaders?: Record<string, string>,
    ): void => {
      sendJson(targetRes, status, body, {
        ...corsHeaders(originCheck.origin),
        ...extraHeaders,
      });
    };
    const sendJsonScoped = sendApiJson;
    const sendPromptScoped = (
      targetRes: ServerResponse,
      status: number,
      body: unknown,
      _allowedOrigin?: string,
    ): void => {
      sendApiJson(targetRes, status, body);
    };

    const isApiRoute = pathname === "/api" || pathname.startsWith("/api/");

    if (method === "OPTIONS") {
      if (!originCheck.allowed || isSecFetchSiteBlocked(req, originCheck.origin)) {
        sendApiJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      res.writeHead(204, {
        ...corsHeaders(originCheck.origin),
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, X-Studio-Challenge",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return;
    }

    if (!originCheck.allowed) {
      if (isApiRoute) {
        sendApiJson(res, 403, { ok: false, error: "Forbidden origin" });
      } else {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
      }
      return;
    }

    const providedBearer = extractBearerToken(req);
    const isAuthenticated =
      providedBearer !== null &&
      verifyTokenTimingSafe(providedBearer, authToken);

    if (
      isApiRoute &&
      isSecFetchSiteBlocked(
        req,
        originCheck.origin,
        isAuthenticated,
        pathname,
        method,
        method === "POST" && pathname === "/api/auth/verify"
          ? getPreviewOrigin(req)
          : undefined,
      )
    ) {
      sendApiJson(res, 403, { ok: false, error: "Forbidden cross-site request" });
      return;
    }

    // 0. GET /api/health (dual-tier: minimal public liveness vs authenticated challenge proof + telemetry)
    if (method === "GET" && pathname === "/api/health") {
      const version = getAgentStudioVersion();
      if (!isAuthenticated) {
        sendJsonScoped(res, 200, {
          ok: true,
          service: "agent-studio",
          version,
          authRequired: true,
        });
        return;
      }

      const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (
        workspaceParam &&
        isProtectedWorkspaceRoot(workspaceParam, {
          allowTempSubdirs: options.allowTempWorkspaces !== false,
        })
      ) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: "Forbidden protected workspace root",
        });
        return;
      }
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
      const rawChallenge = req.headers["x-studio-challenge"];
      const challenge =
        typeof rawChallenge === "string" ? rawChallenge.trim() : "";
      const proof =
        challenge.length > 0 && challenge.length <= 256
          ? computeHealthProof(authToken, challenge)
          : undefined;

      sendJsonScoped(res, 200, {
        ok: true,
        service: "agent-studio",
        version,
        authRequired: true,
        authVerified: true,
        ...(proof ? { proof } : {}),
        sseClients: openSseClients,
        matchingSseClients,
        hasActiveUi: matchingSseClients > 0,
        activePromptCount: aggregator.promptBridge.getActiveCount(),
      });
      return;
    }

    // 0a. POST /api/auth/verify
    if (method === "POST" && pathname === "/api/auth/verify") {
      const remoteKey = req.socket.remoteAddress || "unknown";
      if (authFailLimiter.isLimited(remoteKey)) {
        sendJsonScoped(res, 429, {
          ok: false,
          error: "Too many authentication attempts",
        });
        return;
      }

      let candidate = providedBearer ?? "";
      if (!candidate) {
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_AUTH_VERIFY_BYTES);
        } catch (err) {
          const code = err instanceof Error ? err.message : "";
          if (code === "PAYLOAD_TOO_LARGE") {
            sendJsonScoped(res, 413, {
              ok: false,
              error: "Payload exceeds 4 KB limit",
            });
            return;
          }
          sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
          return;
        }
        if (
          body &&
          typeof body === "object" &&
          !Array.isArray(body) &&
          typeof (body as { token?: unknown }).token === "string"
        ) {
          candidate = (body as { token: string }).token.trim();
        }
      }

      if (!candidate || !verifyTokenTimingSafe(candidate, authToken)) {
        authFailLimiter.record(remoteKey);
        sendJsonScoped(
          res,
          401,
          { ok: false, error: "Unauthorized" },
          { "WWW-Authenticate": "Bearer" },
        );
        return;
      }

      sendJsonScoped(res, 200, { ok: true });
      return;
    }

    // Mandatory Bearer auth gate for all other /api/* routes
    // (legacy GET /api/mockup* may also present a valid ?cap=<capToken> query param)
    const legacyMockupCap =
      method === "GET" &&
      (pathname === "/api/mockup" || pathname.startsWith("/api/mockup/"))
        ? url.searchParams.get("cap")?.trim()
        : undefined;
    if (isApiRoute && !isAuthenticated && !legacyMockupCap) {
      sendJsonScoped(
        res,
        401,
        { ok: false, error: "Unauthorized" },
        { "WWW-Authenticate": "Bearer" },
      );
      return;
    }

    // 0a-2. POST /api/shutdown (loopback-only authenticated graceful shutdown)
    if (method === "POST" && pathname === "/api/shutdown") {
      if (!isLoopbackHost(boundHost)) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: "Shutdown endpoint is restricted to loopback servers",
        });
        return;
      }

      sendJsonScoped(res, 200, { ok: true, shuttingDown: true });

      if (!shutdownRequested && !closed) {
        shutdownRequested = true;
        let triggered = false;
        const invokeShutdown = (): void => {
          if (triggered) return;
          triggered = true;
          setImmediate(() => {
            if (options.onShutdownRequested) {
              void Promise.resolve(options.onShutdownRequested()).catch(
                () => undefined,
              );
            } else {
              void close();
            }
          });
        };
        res.once("finish", invokeShutdown);
        res.once("close", invokeShutdown);
      }
      return;
    }

    // 0b. Direct Human Prompt Bridge (/api/prompts*)
    if (method === "GET" && pathname === "/api/prompts") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendPromptScoped(res, 403, {
          ok: false,
          error: "Forbidden workspace root",
        });
        return;
      }
      const prompts = aggregator.promptBridge.listPending({
        sessionId: url.searchParams.get("session")?.trim() || undefined,
        ide: url.searchParams.get("ide")?.trim() || undefined,
        project: wsParam
          ? undefined
          : url.searchParams.get("project")?.trim() || undefined,
        workspace: wsParam,
        mockupId: url.searchParams.get("mockupId")?.trim() || undefined,
      });
      sendPromptScoped(res, 200, { ok: true, prompts }, originCheck.origin);
      return;
    }

    if (method === "POST" && pathname === "/api/prompts") {
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_INGEST_BODY_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptScoped(
            res,
            413,
            { ok: false, error: "Payload exceeds 512 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }
      const parsed = PromptBridgeCreateSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptScoped(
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
      if (
        parsed.data.workspacePath &&
        !isAuthorizedWorkspaceRoot(parsed.data.workspacePath, wsAuthOpts)
      ) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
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
        sendPromptScoped(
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
      sendPromptScoped(
        res,
        201,
        {
          ok: true,
          prompt: created.prompt,
          ...(created.supersededIds?.length
            ? { supersededIds: created.supersededIds }
            : {}),
        },
        originCheck.origin,
      );
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/prompts/")) {
      const isAnswer = pathname.endsWith("/answer");
      const isCancel = !isAnswer && pathname.endsWith("/cancel");
      if (isAnswer || isCancel) {
        const rawId = rawPromptId ?? "";
        if (!isValidPromptIdSegment(rawId)) {
          sendPromptScoped(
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
            sendPromptScoped(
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
          sendPromptScoped(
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
            sendPromptScoped(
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
              sendPromptScoped(
                res,
                404,
                { ok: false, error: "Prompt not found" },
                originCheck.origin,
              );
              return;
            }
            sendPromptScoped(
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
          sendPromptScoped(
            res,
            200,
            { ok: true, prompt: result.prompt },
            originCheck.origin,
          );
          return;
        }

        const parsed = PromptBridgeCancelSchema.safeParse(body);
        if (!parsed.success) {
          sendPromptScoped(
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
            sendPromptScoped(
              res,
              404,
              { ok: false, error: "Prompt not found" },
              originCheck.origin,
            );
            return;
          }
          sendPromptScoped(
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
        sendPromptScoped(
          res,
          200,
          { ok: true, prompt: result.prompt },
          originCheck.origin,
        );
        return;
      }
    }

    if (method === "GET" && pathname.startsWith("/api/prompts/")) {
      const rawId = rawPromptId ?? "";
      if (!isValidPromptIdSegment(rawId)) {
        sendPromptScoped(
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
        sendPromptScoped(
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
        sendPromptScoped(
          res,
          404,
          { ok: false, error: "Prompt not found" },
          originCheck.origin,
        );
        return;
      }
      sendPromptScoped(res, 200, { ok: true, prompt }, originCheck.origin);
      return;
    }

    // 1. GET /api/sessions
    if (method === "GET" && pathname === "/api/sessions") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const limitParam = url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 100;
      const clampedLimit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(500, parsedLimit))
        : 100;
      const sessions = await aggregator.discoverSessions({
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: wsParam,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        limit: clampedLimit,
      });
      const projects = listProjects();
      sendJsonScoped(res, 200, { sessions, projects });
      return;
    }

    // 2. GET /api/state
    if (method === "GET" && pathname === "/api/state") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const payload = await aggregator.getSessionSnapshot(
        url.searchParams.get("session") ?? undefined,
        {
          ide: url.searchParams.get("ide") ?? undefined,
          project: url.searchParams.get("project") ?? undefined,
          workspace: wsParam,
          multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        },
      );
      sendJsonScoped(res, 200, {
        ...payload.snapshot,
        sessions: payload.sessions,
        board_projects: payload.boardProjects,
      });
      return;
    }

    // 2a. GET /api/telemetry/breakdown
    if (method === "GET" && pathname === "/api/telemetry/breakdown") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const rawWindow = url.searchParams.get("window")?.trim() || "session";
      if (
        rawWindow !== "session" &&
        rawWindow !== "24h" &&
        rawWindow !== "7d" &&
        rawWindow !== "all"
      ) {
        sendJsonScoped(res, 400, {
          ok: false,
          error: `Invalid window "${rawWindow}". Expected session, 24h, 7d, or all.`,
        });
        return;
      }
      const result = await aggregator.getUsageBreakdown({
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: wsParam,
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
      sendJsonScoped(res, 200, {
        ok: true,
        ...result,
      });
      return;
    }

    // 2a-1. GET /api/usage/insights
    if (method === "GET" && pathname === "/api/usage/insights") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const rawWindow = url.searchParams.get("window")?.trim() || "7d";
      if (
        !(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(rawWindow)
      ) {
        sendJsonScoped(res, 400, {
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
          sendJsonScoped(res, 400, {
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
        workspace: wsParam,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        window: rawWindow as UsageInsightsWindow,
        limit,
      });
      sendJsonScoped(res, 200, result);
      return;
    }

    // 2a-2. GET /api/usage/retrospective
    if (method === "GET" && pathname === "/api/usage/retrospective") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const rawBaselineWindow =
        url.searchParams.get("baselineWindow")?.trim() ||
        url.searchParams.get("window")?.trim() ||
        "7d";
      if (
        !(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(
          rawBaselineWindow,
        )
      ) {
        sendJsonScoped(res, 400, {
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
        workspace: wsParam,
      });
      if (!packet.ok) {
        sendJsonScoped(res, 404, packet);
        return;
      }
      sendJsonScoped(res, 200, packet);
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
          sendJsonScoped(res, 400, {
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
          options.allowTempWorkspaces,
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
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
            sendJsonScoped(res, 403, {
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
        sendJsonScoped(res, 200, {
          ok: true,
          projectId: ctx.projectId,
          projectRoot: ctx.projectRoot,
          retrospectives,
        });
      } catch (err) {
        if (err instanceof RetrospectiveContainmentError) {
          sendJsonScoped(res, 403, {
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
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const session = url.searchParams.get("session")?.trim();
      const eventId = url.searchParams.get("event")?.trim();
      if (!session || !eventId) {
        sendJsonScoped(res, 400, {
          ok: false,
          error: "Missing session or event query parameter",
        });
        return;
      }
      const hasWorkspacePolicy =
        Boolean(options.extraWorkspaces && options.extraWorkspaces.length > 0) ||
        options.allowTempWorkspaces === false;
      const entry = await aggregator.getEventBody({
        sessionId: session,
        eventId,
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: wsParam,
        ...(!wsParam && hasWorkspacePolicy
          ? {
              isAuthorizedWorkspace: (wsPath: string) =>
                isAuthorizedWorkspaceRoot(wsPath, wsAuthOpts),
            }
          : {}),
      });
      if (!entry) {
        sendJsonScoped(res, 404, {
          ok: false,
          error: "Event body not found",
        });
        return;
      }
      sendJsonScoped(res, 200, {
        ok: true,
        sessionId: session,
        eventId,
        body: entry.body,
        truncated: entry.truncated,
        byteLength: entry.byteLength,
      });
      return;
    }

    // 2c. GET /api/session-media
    if (method === "GET" && pathname === "/api/session-media") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, {
          ok: false,
          code: "MEDIA_FORBIDDEN",
          error: "Forbidden workspace root",
        });
        return;
      }
      const session = url.searchParams.get("session")?.trim();
      const mediaId = url.searchParams.get("mediaId")?.trim();
      if (!session || !mediaId || !SESSION_MEDIA_ID_RE.test(mediaId)) {
        sendJsonScoped(res, 400, {
          ok: false,
          code: "MEDIA_BAD_REQUEST",
          error: "Missing or invalid session or mediaId query parameter",
        });
        return;
      }
      const hasWorkspacePolicy =
        Boolean(options.extraWorkspaces && options.extraWorkspaces.length > 0) ||
        options.allowTempWorkspaces === false;
      const ifNoneMatchHeader = req.headers["if-none-match"];
      const ifNoneMatch = Array.isArray(ifNoneMatchHeader)
        ? ifNoneMatchHeader.join(",")
        : ifNoneMatchHeader;

      const result = await aggregator.getSessionMedia({
        sessionId: session,
        mediaId,
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: wsParam,
        ifNoneMatch,
        allowTempWorkspaces: options.allowTempWorkspaces,
        isProtectedWorkspace: (wsPath: string) =>
          isProtectedWorkspaceRoot(wsPath, {
            allowTempSubdirs: options.allowTempWorkspaces !== false,
          }),
        ...(hasWorkspacePolicy
          ? {
              isAuthorizedWorkspace: (wsPath: string) =>
                isAuthorizedWorkspaceRoot(wsPath, wsAuthOpts),
            }
          : {}),
      });

      if (!result.ok) {
        sendJsonScoped(res, result.status, {
          ok: false,
          code: result.code,
          error: result.error,
        });
        return;
      }

      const safeMime =
        SESSION_MEDIA_MIME_TYPES[result.ext] ?? result.mimeType;
      const mediaHeaders: Record<string, string> = {
        ...corsHeaders(originCheck.origin),
        "Content-Type": safeMime,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `inline; filename="${result.filename}"`,
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, no-cache",
        ETag: result.etag,
      };

      if (result.notModified) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(304, mediaHeaders);
          res.end();
        }
        return;
      }

      sendBytes(res, 200, safeMime, result.bytes!, mediaHeaders);
      return;
    }

    // 3. GET /api/stream (SSE)
    if (method === "GET" && pathname === "/api/stream") {
      const wsParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (wsParam && !isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      for (const existing of [...sseClients]) {
        if (existing.res.writableEnded || existing.res.destroyed) {
          removeSseClient(existing);
        }
      }
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendJsonScoped(res, 503, {
          ok: false,
          error: "SSE client limit reached",
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net",
        ...corsHeaders(originCheck.origin),
      });
      safeWrite(res, ": connected\n\n");

      const client: SseClient = {
        res,
        sessionId: url.searchParams.get("session") ?? undefined,
        ide: url.searchParams.get("ide") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        workspace: wsParam,
        multiOnly: parseBoolParam(url.searchParams.get("multiOnly")),
        lastPayloadHash: "",
      };
      const wasEmpty = sseClients.size === 0;
      const hadWorkspaceSeeded =
        !wsParam ||
        [...sseClients].some(
          (c) =>
            !c.res.writableEnded &&
            !c.res.destroyed &&
            c.workspace &&
            (pathMatchesRoot(wsParam, c.workspace) ||
              pathMatchesRoot(c.workspace, wsParam)),
        );
      sseClients.add(client);

      req.on("close", () => {
        removeSseClient(client);
      });

      if (wasEmpty) {
        await pollMockupChanges(true);
      } else if (!hadWorkspaceSeeded && wsParam) {
        await seedWorkspaceMockups(wsParam);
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
          sendJsonScoped(res, 413, { ok: false, error: "Payload exceeds 512 KB limit" });
          return;
        }
        sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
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
        sendJsonScoped(res, 202, {
          ok: true,
          accepted: result.accepted,
          deduped: result.deduped,
          ...(advisory ? { advisory } : {}),
        });
      } catch (err) {
        sendJsonScoped(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 5. GET /api/projects
    if (method === "GET" && pathname === "/api/projects") {
      sendJsonScoped(res, 200, { projects: listProjects() });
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
        let targetRoot: string;
        if (workspaceParam && workspaceParam.trim()) {
          targetRoot = path.resolve(workspaceParam.trim());
          if (
            isProtectedWorkspaceRoot(targetRoot, {
              allowTempSubdirs: options.allowTempWorkspaces !== false,
            })
          ) {
            sendJsonScoped(res, 403, {
              ok: false,
              error: "Forbidden protected workspace root",
            });
            return;
          }
          try {
            const lst = fsSync.lstatSync(targetRoot);
            if (lst.isSymbolicLink()) {
              sendJsonScoped(res, 403, {
                ok: false,
                error: "Symlinked workspace root is forbidden",
              });
              return;
            }
          } catch {
            // Let inspectWorkspaceSetup handle non-existent directories
          }
        } else {
          targetRoot = resolveWorkspaceTargetRoot({
            project: projectParam,
            extraWorkspaces: options.extraWorkspaces,
            allowTempWorkspaces: options.allowTempWorkspaces,
          });
        }
        const status = inspectWorkspaceSetup(
          targetRoot,
          ide ? { ide } : undefined,
        );
        sendJsonScoped(res, 200, { ok: true, status });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
        } else if (err instanceof WorkspaceNotConfiguredError) {
          sendJsonScoped(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.message,
            workspaceStatus: err.status,
          });
        } else {
          sendJsonScoped(res, 404, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    // 5c. POST /api/workspace/init
    if (method === "POST" && pathname === "/api/workspace/init") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptScoped(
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
        sendPromptScoped(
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

      if (
        isProtectedWorkspaceRoot(targetRoot, {
          allowTempSubdirs: options.allowTempWorkspaces !== false,
        })
      ) {
        sendPromptScoped(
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

      try {
        const lst = fsSync.lstatSync(targetRoot);
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          sendPromptScoped(
            res,
            403,
            {
              ok: false,
              errorCode: "INVALID_WORKSPACE",
              error: "Workspace root must be a real non-symlink directory",
            },
            originCheck.origin,
          );
          return;
        }
      } catch {
        sendPromptScoped(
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
        sendPromptScoped(
          res,
          200,
          {
            ok: true,
            status: inspectWorkspaceSetup(targetRoot),
            result,
          },
          originCheck.origin,
        );
      } catch {
        sendPromptScoped(
          res,
          500,
          {
            ok: false,
            error: "Workspace initialization failed",
          },
          originCheck.origin,
        );
      }
      return;
    }

    // 5d. POST /api/workspace/uninstall/preview
    if (method === "POST" && pathname === "/api/workspace/uninstall/preview") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptScoped(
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
        sendPromptScoped(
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
                allowTempWorkspaces: options.allowTempWorkspaces,
              });
        const plan = planUninstall({
          projectRoot,
          scope: input.scope,
          boardHandling: input.boardHandling,
          preserveModified: input.preserveModified,
        });
        sendPromptScoped(res, 200, { ok: true, plan }, originCheck.origin);
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendPromptScoped(
            res,
            403,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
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
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptScoped(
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
        sendPromptScoped(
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
        sendPromptScoped(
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
                allowTempWorkspaces: options.allowTempWorkspaces,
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
        sendPromptScoped(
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
        if (err instanceof WorkspaceUnauthorizedError) {
          sendPromptScoped(
            res,
            403,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        if (err instanceof UninstallPlanStaleError) {
          sendPromptScoped(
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
        sendPromptScoped(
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
        const embedFlag = url.searchParams.get("embed") === "1";
        const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
        const projectParam = url.searchParams.get("project")?.trim() || undefined;
        const ideParam = url.searchParams.get("ide")?.trim() || undefined;
        const normalizedIdeParam = ideParam?.toLowerCase();
        const isAllowedHostIde =
          normalizedIdeParam === "antigravity" ||
          normalizedIdeParam === "claude-code" ||
          normalizedIdeParam === "copilot-vscode";
        const effectiveIde = embedFlag
          ? isAllowedHostIde
            ? normalizedIdeParam
            : undefined
          : normalizedIdeParam && normalizedIdeParam !== "all"
            ? ideParam
            : undefined;
        if (workspaceParam && !isAuthorizedWorkspaceRoot(workspaceParam, wsAuthOpts)) {
          sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
          return;
        }
        const embedPrimary =
          embedFlag && options.extraWorkspaces?.[0]
            ? path.resolve(options.extraWorkspaces[0])
            : undefined;
        if (
          embedPrimary &&
          workspaceParam &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(workspaceParam)),
            resolveRealSafe(embedPrimary),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace "${workspaceParam}" is outside embedded workspace scope.`,
          );
        }
        const effectiveWorkspace =
          workspaceParam ??
          (embedPrimary &&
          (!projectParam || projectParam.toLowerCase() === "all")
            ? embedPrimary
            : undefined);
        const ref =
          projectParam && projectParam.toLowerCase() !== "all"
            ? projectParam
            : effectiveWorkspace;
        const allowDefaultFallback =
          !effectiveWorkspace &&
          (!projectParam || projectParam.toLowerCase() === "all");
        const project = resolveProject(ref, effectiveWorkspace, {
          allowDefaultFallback,
          requireBoard: true,
        });
        assertAuthorizedWorkspaceRoot(project.root, wsAuthOpts);
        if (
          workspaceParam &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(workspaceParam)),
            resolveRealSafe(project.root),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace path "${workspaceParam}" does not match project "${project.id}".`,
          );
        }
        if (
          embedPrimary &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(project.root)),
            resolveRealSafe(embedPrimary),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace "${project.root}" is outside embedded workspace scope.`,
          );
        }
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
        const activeSessionsByFeature =
          embedFlag && !effectiveIde
            ? {}
            : await buildActiveSessionsByFeature({
                board,
                projectRoot: project.root,
                aggregator,
                effectiveIde,
                strictScope: embedFlag,
              });
        const columnPresets = resolveBoardColumnPresets(project.teamManifest);
        const defaultColumnPreset = resolveDefaultColumnPresetId(
          project.teamManifest,
        );
        sendJsonScoped(res, 200, {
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
          columnPresets,
          defaultColumnPreset,
          activeSessionsByFeature,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
        } else if (err instanceof WorkspaceNotConfiguredError) {
          sendJsonScoped(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.status.friendlyMessage,
            workspaceStatus: err.status,
          });
        } else {
          sendJsonScoped(res, 404, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    // 6.1 GET /api/board/critical-path
    if (method === "GET" && pathname === "/api/board/critical-path") {
      try {
        const embedFlag = url.searchParams.get("embed") === "1";
        const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
        const projectParam = url.searchParams.get("project")?.trim() || undefined;
        const sprintParam = url.searchParams.get("sprint")?.trim() || undefined;
        const includeDone = parseBoolParam(url.searchParams.get("includeDone"));
        const thresholdRaw =
          url.searchParams.get("bottleneckThreshold") ??
          url.searchParams.get("threshold");
        let bottleneckThreshold: number | undefined;
        if (thresholdRaw !== null && thresholdRaw.trim() !== "") {
          const trimmedThreshold = thresholdRaw.trim();
          if (!/^\d+$/.test(trimmedThreshold)) {
            sendJsonScoped(res, 400, {
              ok: false,
              errorCode: "VALIDATION_ERROR",
              error:
                "Invalid bottleneckThreshold: expected integer between 2 and 20.",
            });
            return;
          }
          const n = Number(trimmedThreshold);
          if (!Number.isInteger(n) || n < 2 || n > 20) {
            sendJsonScoped(res, 400, {
              ok: false,
              errorCode: "VALIDATION_ERROR",
              error:
                "Invalid bottleneckThreshold: expected integer between 2 and 20.",
            });
            return;
          }
          bottleneckThreshold = n;
        }

        if (
          workspaceParam &&
          !isAuthorizedWorkspaceRoot(workspaceParam, wsAuthOpts)
        ) {
          sendJsonScoped(res, 403, {
            ok: false,
            error: "Forbidden workspace root",
          });
          return;
        }

        const embedPrimary =
          embedFlag && options.extraWorkspaces?.[0]
            ? path.resolve(options.extraWorkspaces[0])
            : undefined;

        if (
          embedPrimary &&
          workspaceParam &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(workspaceParam)),
            resolveRealSafe(embedPrimary),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace "${workspaceParam}" is outside embedded workspace scope.`,
          );
        }

        const effectiveWorkspace =
          workspaceParam ??
          (embedPrimary &&
          (!projectParam || projectParam.toLowerCase() === "all")
            ? embedPrimary
            : undefined);

        const ref =
          projectParam && projectParam.toLowerCase() !== "all"
            ? projectParam
            : effectiveWorkspace;
        const allowDefaultFallback =
          !effectiveWorkspace &&
          (!projectParam || projectParam.toLowerCase() === "all");

        const project = resolveProject(ref, effectiveWorkspace, {
          allowDefaultFallback,
          requireBoard: true,
        });
        assertAuthorizedWorkspaceRoot(project.root, wsAuthOpts);

        if (
          workspaceParam &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(workspaceParam)),
            resolveRealSafe(project.root),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace path "${workspaceParam}" does not match project "${project.id}".`,
          );
        }
        if (
          embedPrimary &&
          !pathMatchesRoot(
            resolveRealSafe(path.resolve(project.root)),
            resolveRealSafe(embedPrimary),
          )
        ) {
          throw new WorkspaceUnauthorizedError(
            `Workspace "${project.root}" is outside embedded workspace scope.`,
          );
        }

        const cpmRes = await boardCriticalPath(
          { project },
          {
            sprint: sprintParam,
            includeDone,
            ...(bottleneckThreshold !== undefined
              ? { bottleneckThreshold }
              : {}),
          },
        );
        const projectDesignEnabled = Boolean(
          project.teamManifest?.process?.projectDesign?.enabled,
        );
        sendJsonScoped(res, 200, {
          ok: true,
          projectId: project.id,
          sprint: cpmRes.data.sprint,
          projectDesignEnabled,
          report: cpmRes.data,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
        } else if (err instanceof WorkspaceNotConfiguredError) {
          sendJsonScoped(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.status.friendlyMessage,
            workspaceStatus: err.status,
          });
        } else {
          sendJsonScoped(res, 404, {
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
      if (workspaceParam && !isAuthorizedWorkspaceRoot(workspaceParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: "Forbidden workspace root",
        });
        return null;
      }
      const projectIsAll =
        !projectParam || projectParam.toLowerCase() === "all";
      const ref = !projectIsAll ? projectParam : workspaceParam;
      const allowDefaultFallback = !workspaceParam && projectIsAll;
      try {
        const project = resolveProject(ref, workspaceParam, {
          allowDefaultFallback,
          requireBoard: false,
        });
        assertAuthorizedWorkspaceRoot(project.root, wsAuthOpts);
        if (!projectIsAll && workspaceParam) {
          if (!pathMatchesRoot(path.resolve(workspaceParam), project.root)) {
            sendJsonScoped(res, 403, {
              ok: false,
              error: `Workspace path "${workspaceParam}" escapes project "${project.id}".`,
            });
            return null;
          }
        }
        return project;
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
        } else if (err instanceof WorkspaceNotConfiguredError) {
          sendJsonScoped(res, 404, {
            ok: false,
            errorCode: err.code,
            error: err.status.friendlyMessage,
            workspaceStatus: err.status,
          });
        } else {
          sendJsonScoped(res, 404, {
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
          sendJsonScoped(res, 400, {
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

      sendJsonScoped(res, 200, {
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
          sendJsonScoped(res, 413, {
            ok: false,
            error: "Payload exceeds 64 KB limit",
          });
          return;
        }
        sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }

      const parsed = ContextPoolPackBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJsonScoped(res, 400, {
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
        sendJsonScoped(res, 200, {
          ok: true,
          projectId: project.id,
          workspaceRoot: project.root,
          ...packRes,
        });
      } catch (err) {
        sendJsonScoped(res, 400, {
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
          sendJsonScoped(res, 413, {
            ok: false,
            error: "Payload exceeds 16 KB limit",
          });
          return;
        }
        sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }

      const parsed = ContextPoolInvalidateBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJsonScoped(res, 400, {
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

        sendJsonScoped(res, 200, {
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
        sendJsonScoped(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 6b. GET /api/team
    if (method === "GET" && pathname === "/api/team") {
      const embedFlag = url.searchParams.get("embed") === "1";
      const projectParam = url.searchParams.get("project") ?? undefined;
      const workspaceParam = url.searchParams.get("workspace") ?? undefined;
      if (workspaceParam && !isAuthorizedWorkspaceRoot(workspaceParam, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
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
        if (embedFlag && options.extraWorkspaces?.[0]) {
          resolvedRoot = options.extraWorkspaces[0];
        } else {
          try {
            resolvedRoot = resolveProject(undefined, undefined, {
              allowDefaultFallback: true,
              requireBoard: false,
            }).root;
          } catch {
            resolvedRoot = options.extraWorkspaces?.[0] ?? process.cwd();
          }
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
      sendJsonScoped(res, 200, {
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
          sendJsonScoped(res, 400, {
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
          options.allowTempWorkspaces,
        );
        sendJsonScoped(
          res,
          200,
          buildModelIndexSnapshot(ctx.projectId, ctx.projectRoot, ideFilter),
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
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
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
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
        sendJsonScoped(res, 400, {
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
          options.allowTempWorkspaces,
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (input.scope === "workspace") {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        if (!wsStatus.hasTeamYaml && !input.create) {
          sendJsonScoped(res, 404, {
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
      sendJsonScoped(res, 200, {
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
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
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
        sendJsonScoped(res, 400, {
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
          options.allowTempWorkspaces,
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (input.scope === "workspace") {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        if (!wsStatus.hasTeamYaml && !input.create) {
          sendJsonScoped(res, 404, {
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

      sendJsonScoped(res, 200, {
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
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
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
        sendJsonScoped(res, 400, {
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
          options.allowTempWorkspaces,
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const teamYamlPath = getTeamYamlPath(ctx.projectRoot);
      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJsonScoped(res, 404, {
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
          sendJsonScoped(res, 404, {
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
      sendJsonScoped(res, 200, {
        ok: true,
        routing: snapshot.routing,
        effective: snapshot.effective,
        layers: snapshot.layers,
        ...(compileResult ? { compileResult } : {}),
      });
      return;
    }

    // 6g. GET /api/team/methodology
    if (method === "GET" && pathname === "/api/team/methodology") {
      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project") ?? undefined;
      const queryWorkspace = url.searchParams.get("workspace") ?? undefined;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveMethodologyProjectContext({
          rawProject: queryProject,
          rawWorkspace: queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      try {
        const snapshot = buildMethodologySnapshot(
          ctx.projectId,
          ctx.projectRoot,
        );
        sendJsonScoped(res, 200, snapshot);
      } catch (err) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "INVALID_TEAM_MANIFEST",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 6h. PATCH /api/team/methodology
    if (method === "PATCH" && pathname === "/api/team/methodology") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = PatchTeamMethodologySchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "VALIDATION_ERROR",
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
          issues: parsedBody.error.issues,
        });
        return;
      }
      const input = parsedBody.data;

      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project") ?? undefined;
      const queryWorkspace = url.searchParams.get("workspace") ?? undefined;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveMethodologyProjectContext({
          rawProject: input.project ?? queryProject,
          rawWorkspace: input.workspace ?? queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let teamYamlPath: string;
      try {
        teamYamlPath = assertContainedPath(
          ctx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
      } catch (err) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJsonScoped(res, 404, {
          ok: false,
          errorCode: "WORKSPACE_NOT_CONFIGURED",
          error: wsStatus.friendlyMessage,
          workspaceStatus: wsStatus,
        });
        return;
      }

      let updatedManifest: TeamManifest;
      const warnings: string[] = [];
      try {
        updatedManifest = await withTeamYamlLock(teamYamlPath, (manifest) => {
          const allConflicts: string[] = [];
          const archApply = input.applyArchitecturePreset
            ? applyArchitecturePresetToManifest(
                manifest.architecture,
                input.applyArchitecturePreset.preset,
                {
                  confirmOverwrite:
                    input.applyArchitecturePreset.confirmOverwrite,
                  resetAll: input.applyArchitecturePreset.resetAll,
                },
              )
            : null;
          if (archApply && !archApply.ok) {
            allConflicts.push(...archApply.conflicts);
          }

          const procApply = input.applyProcessPreset
            ? applyProcessPresetToManifest(
                manifest.process,
                input.applyProcessPreset.preset,
                {
                  confirmOverwrite: input.applyProcessPreset.confirmOverwrite,
                  resetAll: input.applyProcessPreset.resetAll,
                },
              )
            : null;
          if (procApply && !procApply.ok) {
            allConflicts.push(...procApply.conflicts);
          }

          if (allConflicts.length > 0) {
            throw new PresetOverwriteConflictError(allConflicts);
          }

          if (archApply && archApply.ok) {
            manifest.architecture = archApply.profile;
            warnings.push(...archApply.warnings);
          }
          if (procApply && procApply.ok) {
            manifest.process = procApply.profile;
            warnings.push(...procApply.warnings);
          }

          if (input.architecture !== undefined) {
            if (input.architecture === null) {
              delete manifest.architecture;
            } else {
              manifest.architecture = mergeArchitectureProfilePatch(
                manifest.architecture,
                input.architecture,
              );
            }
          }

          let processCleared = false;
          if (input.process !== undefined) {
            if (input.process === null) {
              delete manifest.process;
              processCleared = true;
            } else {
              manifest.process = mergeProcessProfilePatch(
                manifest.process,
                input.process,
              );
            }
          }

          syncMethodologySkillsInManifest(
            ctx.projectRoot,
            manifest,
            processCleared,
          );
          return clonePlainJson(manifest);
        });
      } catch (err) {
        if (err instanceof PresetOverwriteConflictError) {
          sendJsonScoped(res, 409, {
            ok: false,
            errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED",
            error: err.message,
            conflicts: err.conflicts,
          });
          return;
        }
        if (err instanceof z.ZodError) {
          sendJsonScoped(res, 422, {
            ok: false,
            errorCode: "VALIDATION_ERROR",
            error: err.issues.map((i) => i.message).join("; "),
            issues: err.issues,
          });
          return;
        }
        if (
          err instanceof Error &&
          (err.name === "YAMLParseError" ||
            err.name === "YAMLSemanticError" ||
            err.name === "YAMLError")
        ) {
          sendJsonScoped(res, 422, {
            ok: false,
            errorCode: "INVALID_TEAM_MANIFEST",
            error: err.message,
          });
          return;
        }
        throw err;
      }

      const compileResult = input.sync
        ? compileTeam(ctx.projectRoot)
        : undefined;
      clearTeamDetailsCache();
      const snapshot = buildMethodologySnapshot(
        ctx.projectId,
        ctx.projectRoot,
        updatedManifest,
      );

      sendJsonScoped(res, 200, {
        ok: true,
        projectId: snapshot.projectId,
        projectRoot: snapshot.projectRoot,
        workspaceRoot: snapshot.workspaceRoot,
        configured: snapshot.configured,
        architecture: snapshot.architecture,
        process: snapshot.process,
        warnings,
        fitness: snapshot.fitness,
        appmap: snapshot.appmap,
        companions: snapshot.companions,
        glossaryStatus: snapshot.glossaryStatus,
        builtinLayerScan: snapshot.builtinLayerScan,
        builtinLayerScanError: snapshot.builtinLayerScanError,
        callChainValidation: snapshot.callChainValidation,
        compiledPreview: snapshot.compiledPreview,
        ...(compileResult ? { compileResult } : {}),
      });
      return;
    }

    // 6i. POST /api/team/methodology/generate-fitness
    if (
      method === "POST" &&
      pathname === "/api/team/methodology/generate-fitness"
    ) {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = GenerateFitnessRequestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "VALIDATION_ERROR",
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
          issues: parsedBody.error.issues,
        });
        return;
      }
      const input = parsedBody.data;
      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project") ?? undefined;
      const queryWorkspace = url.searchParams.get("workspace") ?? undefined;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveMethodologyProjectContext({
          rawProject: input.project ?? queryProject,
          rawWorkspace: input.workspace ?? queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let teamYamlPath: string;
      try {
        teamYamlPath = assertContainedPath(
          ctx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
      } catch (err) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJsonScoped(res, 404, {
          ok: false,
          errorCode: "WORKSPACE_NOT_CONFIGURED",
          error: wsStatus.friendlyMessage,
          workspaceStatus: wsStatus,
        });
        return;
      }

      let manifest: TeamManifest;
      try {
        manifest = loadTeamManifest(ctx.projectRoot);
      } catch (err) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "INVALID_TEAM_MANIFEST",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!manifest.architecture) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "ARCHITECTURE_NOT_CONFIGURED",
          error: "No architecture profile configured in .agent-team/team.yaml.",
        });
        return;
      }

      try {
        const result = writeFitnessConfig({
          projectRoot: ctx.projectRoot,
          architecture: manifest.architecture,
          format: input.format,
          ...(input.outPath !== undefined ? { outPath: input.outPath } : {}),
          dryRun: input.dryRun,
          force: input.force || Boolean(input.confirmOverwrite),
        });
        sendJsonScoped(res, 200, result);
      } catch (err) {
        if (err instanceof FitnessConfigOverwriteError) {
          sendJsonScoped(res, 409, {
            ok: false,
            errorCode: err.errorCode,
            path: err.path,
            reason: err.reason,
            error: err.message,
          });
          return;
        }
        if (err instanceof UnsupportedCodegenStackError) {
          sendJsonScoped(res, 422, {
            ok: false,
            errorCode: err.code,
            ecosystem: err.ecosystem,
            error: err.message,
          });
          return;
        }
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "INVALID_PATH",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 6j. POST /api/team/methodology/scan-layers
    if (method === "POST" && pathname === "/api/team/methodology/scan-layers") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = ScanLayersRequestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "VALIDATION_ERROR",
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
          issues: parsedBody.error.issues,
        });
        return;
      }
      const input = parsedBody.data;
      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project") ?? undefined;
      const queryWorkspace = url.searchParams.get("workspace") ?? undefined;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveMethodologyProjectContext({
          rawProject: input.project ?? queryProject,
          rawWorkspace: input.workspace ?? queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let teamYamlPath: string;
      try {
        teamYamlPath = assertContainedPath(
          ctx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
      } catch (err) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJsonScoped(res, 404, {
          ok: false,
          errorCode: "WORKSPACE_NOT_CONFIGURED",
          error: wsStatus.friendlyMessage,
          workspaceStatus: wsStatus,
        });
        return;
      }

      let manifest: TeamManifest;
      try {
        manifest = loadTeamManifest(ctx.projectRoot);
      } catch (err) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "INVALID_TEAM_MANIFEST",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!manifest.architecture) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "ARCHITECTURE_NOT_CONFIGURED",
          error: "No architecture profile configured in .agent-team/team.yaml.",
        });
        return;
      }

      let safeBaselineFile: string | undefined;
      if (input.baselineFile !== undefined) {
        const parsedRel = SafeRelativePosixPathSchema.safeParse(
          input.baselineFile,
        );
        if (!parsedRel.success) {
          sendJsonScoped(res, 400, {
            ok: false,
            errorCode: "INVALID_PATH",
            error: `Invalid baselineFile "${input.baselineFile}": ${parsedRel.error.issues[0]?.message ?? "invalid path"}`,
          });
          return;
        }
        try {
          const abs = assertContainedPath(
            ctx.projectRoot,
            parsedRel.data,
            "layer baseline",
          );
          if (isSymlinkEscapingBase(ctx.projectRoot, abs, "layer baseline")) {
            throw new Error(
              `Symlink escape blocked for layer baseline: "${parsedRel.data}"`,
            );
          }
        } catch (err) {
          sendJsonScoped(res, 400, {
            ok: false,
            errorCode: "INVALID_PATH",
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        safeBaselineFile = parsedRel.data;
      }

      try {
        if (input.writeBaseline) {
          const rawScan = scanArchitectureLayers(
            ctx.projectRoot,
            manifest.architecture,
            {
              ignoreBaseline: true,
              ...(input.mode ? { mode: input.mode } : {}),
            },
          );
          const baselineWritten = writeLayerBaseline(
            ctx.projectRoot,
            rawScan,
            safeBaselineFile ??
              manifest.architecture.fitnessFunctions?.baselineFile,
          );
          const scan = scanArchitectureLayers(
            ctx.projectRoot,
            manifest.architecture,
            {
              baselineFile: baselineWritten.baselineFile,
              ...(input.mode ? { mode: input.mode } : {}),
            },
          );
          sendJsonScoped(res, 200, { ok: true, scan, baselineWritten });
          return;
        }

        const scan = scanArchitectureLayers(
          ctx.projectRoot,
          manifest.architecture,
          {
            ...(safeBaselineFile ? { baselineFile: safeBaselineFile } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
          },
        );
        sendJsonScoped(res, 200, { ok: true, scan });
      } catch (err) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "INVALID_PATH",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 6k. POST /api/team/methodology/scaffold-glossary
    if (
      method === "POST" &&
      pathname === "/api/team/methodology/scaffold-glossary"
    ) {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const parsedBody = ScaffoldGlossaryRequestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "VALIDATION_ERROR",
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
          issues: parsedBody.error.issues,
        });
        return;
      }
      const input = parsedBody.data;
      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project") ?? undefined;
      const queryWorkspace = url.searchParams.get("workspace") ?? undefined;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveMethodologyProjectContext({
          rawProject: input.project ?? queryProject,
          rawWorkspace: input.workspace ?? queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let teamYamlPath: string;
      try {
        teamYamlPath = assertContainedPath(
          ctx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
      } catch (err) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJsonScoped(res, 404, {
          ok: false,
          errorCode: "WORKSPACE_NOT_CONFIGURED",
          error: wsStatus.friendlyMessage,
          workspaceStatus: wsStatus,
        });
        return;
      }

      let manifest: TeamManifest;
      try {
        manifest = loadTeamManifest(ctx.projectRoot);
      } catch (err) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "INVALID_TEAM_MANIFEST",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      try {
        const result = scaffoldGlossaryIfMissing(ctx.projectRoot, manifest, {
          force: input.force,
          ...(input.path !== undefined ? { path: input.path } : {}),
        });
        const glossaryStatus = inspectGlossaryStatus(ctx.projectRoot, {
          enabled: manifest.architecture?.glossary?.enabled ?? true,
          path:
            input.path ??
            manifest.architecture?.glossary?.path ??
            DEFAULT_GLOSSARY_PATH,
          maxBytes:
            manifest.architecture?.glossary?.maxBytes ??
            DEFAULT_GLOSSARY_MAX_BYTES,
        });
        sendJsonScoped(res, 200, { ok: true, result, glossaryStatus });
      } catch (err) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "INVALID_PATH",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 7. GET /api/mockups
    if (method === "GET" && pathname === "/api/mockups") {
      const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
      if (
        workspaceParam &&
        !isAuthorizedWorkspaceRoot(workspaceParam, wsAuthOpts)
      ) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const projectParam = url.searchParams.get("project") ?? undefined;
      const ideParam = url.searchParams.get("ide") ?? undefined;
      const selectedIdParam = url.searchParams.get("id") ?? undefined;
      let prefetchedEntries = await getCachedScanEntries(workspaceParam);
      if (
        selectedIdParam?.trim() &&
        !resolveMockupTarget(selectedIdParam, prefetchedEntries, {
          projectId: projectParam,
          workspacePath: workspaceParam,
        })
      ) {
        prefetchedEntries = await getCachedScanEntries(workspaceParam, {
          forceRefresh: true,
        });
      }
      const activePrompts = aggregator.promptBridge
        .listPending({
          workspace: workspaceParam,
          project: workspaceParam ? undefined : projectParam,
        })
        .filter((p) => isPromptVisibleForIde(p, ideParam));
      const result = await discoverMockups({
        extraMockupDirs,
        workspaceRoots: options.extraWorkspaces,
        workspace: workspaceParam,
        project: projectParam,
        ide: ideParam,
        selectedId: selectedIdParam,
        activePrompts,
        getActivity: (mockupId, ide) =>
          mockupActivity.getActivity(mockupId, ide),
        capabilitySecret: mockupCapSecret,
        prefetchedEntries,
      });
      let resolvedViewports: ResolvedProjectMockupViewports =
        resolveProjectMockupViewports(undefined, "default");
      let viewportsWritable = false;
      try {
        const vpCtx = resolveMethodologyProjectContext({
          rawProject: projectParam,
          rawWorkspace: workspaceParam,
          embedFlag: url.searchParams.get("embed") === "1",
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
        const vpTeamYaml = assertContainedPath(
          vpCtx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
        if (fsSync.existsSync(vpTeamYaml)) {
          viewportsWritable = true;
          const manifest = loadTeamManifest(vpCtx.projectRoot);
          resolvedViewports = resolveProjectMockupViewports(
            manifest.project.mockupViewports,
            manifest.project.mockupViewports ? "team-yaml" : "default",
          );
        }
      } catch {
        // Fallback to default viewport catalog if project is not registered or team.yaml is absent
      }
      sendJsonScoped(res, 200, {
        ...result,
        viewports: resolvedViewports,
        viewportsWritable,
      });
      return;
    }

    // 7b. GET /api/mockups/chat (read-only; markRead happens solely via POST /api/mockups/chat/read)
    if (method === "GET" && pathname === "/api/mockups/chat") {
      const id = url.searchParams.get("id")?.trim() ?? "";
      if (!id) {
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Missing id query parameter" },
          originCheck.origin,
        );
        return;
      }
      if (id.includes("..") || id.includes("\u0000")) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }
      const project = url.searchParams.get("project")?.trim() || undefined;
      const workspace = url.searchParams.get("workspace")?.trim() || undefined;
      if (workspace && !isAuthorizedWorkspaceRoot(workspace, wsAuthOpts)) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
          originCheck.origin,
        );
        return;
      }
      const ide = url.searchParams.get("ide")?.trim() || undefined;
      const unreadOnly = parseBoolParam(url.searchParams.get("unreadOnly"));
      const rawLimit = url.searchParams.get("limit")?.trim();
      let limit = 200;
      if (rawLimit) {
        const parsedLimit = Number.parseInt(rawLimit, 10);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          sendPromptScoped(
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
        sendPromptScoped(
          res,
          404,
          { ok: false, error: "Mockup not found" },
          originCheck.origin,
        );
        return;
      }

      try {
        const realDir = await assertMockupDirSafe(
          entry.abs_dir,
          entry.scan_root,
        );
        const fileCheck = await assertContainedRegularEntry(
          realDir,
          entry.file_path,
          "file",
        );
        if (fileCheck.status === "symlink" || fileCheck.status === "escape") {
          throw new MockupChatSecurityError(
            403,
            "Mockup file containment check failed",
          );
        }
        const summary = await readMockupChatSummary(entry, {
          limit,
          unreadOnly,
        });
        const [fp, displayName] = await Promise.all([
          fileCheck.status === "ok"
            ? computeEntryFingerprint(entry, {
                refreshStub: true,
                realBaseDir: realDir,
              })
            : Promise.resolve(null),
          readMockupDisplayName(entry),
        ]);
        const pending = aggregator.promptBridge
          .listPending({
            mockupId: entry.id,
            workspace,
            project: workspace ? undefined : project,
          })
          .filter((p) => isPromptVisibleForIde(p, ide));
        const activePrompt = pending[0] ?? null;
        const availableTargets = await collectAvailableMockupTargets(
          entry,
          summary.messages,
          workspace,
          ide,
        );
        sendPromptScoped(
          res,
          200,
          {
            ok: true,
            mockup: {
              id: entry.id,
              slug: entry.slug,
              name: displayName,
              project: entry.project,
              rel_path: entry.rel_path,
              mtime: fp ? fp.assetMtimeMs / 1000 : 0,
              is_stub: Boolean(fp ? fp.isStub : entry.is_stub),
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
          sendPromptScoped(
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
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptScoped(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }

      const parsed = MockupChatPostSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptScoped(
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
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }
      if (
        data.workspace &&
        !isAuthorizedWorkspaceRoot(data.workspace, wsAuthOpts)
      ) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
          originCheck.origin,
        );
        return;
      }

      const entry = await resolveMockupEntryByTarget(data.id, {
        project: data.project,
        workspace: data.workspace,
      });
      if (!entry) {
        sendPromptScoped(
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
          project: data.workspace ? undefined : data.project,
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
              sendPromptScoped(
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
              sendPromptScoped(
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
              sendPromptScoped(
                res,
                409,
                { ok: false, error: "Prompt belongs to another workspace" },
                originCheck.origin,
              );
              return;
            }
            if (rec.status !== "pending") {
              sendPromptScoped(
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
              sendPromptScoped(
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

          if (delivery === "answered_prompt" && resolvedPrompt) {
            feedbackWatchHub.recordSelfWriteSuppression({
              mockupId: entry.id,
              promptId: resolvedPrompt.id,
            });
          }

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
            const fbStatAfter = await fs
              .lstat(path.join(entry.abs_dir, "FEEDBACK.md"))
              .catch(() => null);
            if (fbStatAfter && !fbStatAfter.isSymbolicLink() && fbStatAfter.isFile()) {
              feedbackWatchHub.recordSelfWriteSuppression({
                mockupId: entry.id,
                promptId: resolvedPrompt.id,
                feedbackMtimeMs: fbStatAfter.mtimeMs,
              });
            }
          }
          invalidateScanCache();
          invalidateAvailableTargetsCache();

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
            feedbackWatchHub.emitHumanChatFeedback({
              entry,
              message: saved.message,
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

          sendPromptScoped(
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
        invalidateScanCache();
        invalidateAvailableTargetsCache();
        notifyMockupChanged(entry.id, ["chat"], {
          slug: entry.slug,
          projectId: entry.project,
          absDir: entry.abs_dir,
        });
        sendPromptScoped(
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
          sendPromptScoped(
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
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptScoped(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }
      const parsed = MockupChatMarkReadSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptScoped(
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
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }
      if (
        data.workspace &&
        !isAuthorizedWorkspaceRoot(data.workspace, wsAuthOpts)
      ) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
          originCheck.origin,
        );
        return;
      }
      const entry = await resolveMockupEntryByTarget(data.id, {
        project: data.project,
        workspace: data.workspace,
      });
      if (!entry) {
        sendPromptScoped(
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
          invalidateScanCache();
          invalidateAvailableTargetsCache();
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
        sendPromptScoped(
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
          sendPromptScoped(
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

    // 7d-bis. POST /api/mockups/feedback/watch — blocking feedback & answer watcher
    if (method === "POST" && pathname === "/api/mockups/feedback/watch") {
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptScoped(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }

      const HttpWatchBodySchema = MockupFeedbackWatchRequestSchema.extend({
        waitMs: z
          .number()
          .finite()
          .min(0)
          .max(MAX_FEEDBACK_WATCH_HTTP_WAIT_MS)
          .optional(),
      });
      const parsed = HttpWatchBodySchema.safeParse(body);
      if (!parsed.success) {
        sendPromptScoped(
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
      if (
        data.watchId &&
        (!WATCH_ID_RE.test(data.watchId) || data.watchId.includes(".."))
      ) {
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Invalid watchId" },
          originCheck.origin,
        );
        return;
      }
      if (
        data.mockupId &&
        (data.mockupId.includes("..") || data.mockupId.includes("\u0000"))
      ) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden mockup target" },
          originCheck.origin,
        );
        return;
      }
      if (
        data.workspace &&
        !isAuthorizedWorkspaceRoot(data.workspace, wsAuthOpts)
      ) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
          originCheck.origin,
        );
        return;
      }

      const cursorParsed = parseWatchCursor(data.cursor, data.sinceEpochMs);
      if (!cursorParsed.ok) {
        sendPromptScoped(
          res,
          400,
          { ok: false, error: cursorParsed.error },
          originCheck.origin,
        );
        return;
      }

      let scopedEntries: MockupEntry[] = [];
      if (data.mockupId) {
        const entry = await resolveMockupEntryByTarget(data.mockupId, {
          project: data.project,
          workspace: data.workspace,
        });
        if (!entry) {
          sendPromptScoped(
            res,
            404,
            { ok: false, error: `Mockup not found: ${data.mockupId}` },
            originCheck.origin,
          );
          return;
        }
        try {
          await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
        } catch (err) {
          const status = err instanceof MockupChatSecurityError ? err.statusCode : 403;
          sendPromptScoped(
            res,
            status,
            { ok: false, error: err instanceof Error ? err.message : "Forbidden" },
            originCheck.origin,
          );
          return;
        }
        scopedEntries = [entry];
      } else {
        const allEntries = await getCachedScanEntries(data.workspace);
        scopedEntries = allEntries.filter((e) => {
          if (data.workspace) {
            const target = e.abs_dir || e.scan_root;
            if (!target || !pathMatchesRoot(target, data.workspace)) {
              return false;
            }
          } else if (data.project && data.project.toLowerCase() !== "all") {
            if (e.project.toLowerCase() !== data.project.toLowerCase()) {
              return false;
            }
          }
          return true;
        });
      }

      const singleEntry = scopedEntries.length === 1 ? scopedEntries[0] : undefined;
      const { watch, expired } = feedbackWatchHub.getOrCreateWatch(
        {
          ...data,
          ...(singleEntry
            ? { mockupId: singleEntry.id, mockupSlug: singleEntry.slug }
            : {}),
        },
        cursorParsed.cursor,
      );

      const getClearableDispatcherEntries = (): MockupEntry[] =>
        scopedEntries.filter((e) => {
          if (
            feedbackWatchHub.getActiveWaiterCountForMockup(
              {
                mockupId: e.id,
                slug: e.slug,
                projectId: e.project,
                absDir: e.abs_dir,
                workspacePath: e.scan_root,
              },
              watch.watchId,
            ) > 0
          ) {
            return false;
          }
          const curDispWatchId = mockupActivity.getActivity(e.id)?.dispatcher?.watchId;
          if (
            curDispWatchId &&
            curDispWatchId !== watch.watchId &&
            feedbackWatchHub.isWatchActive(curDispWatchId)
          ) {
            return false;
          }
          return true;
        });

      if (expired) {
        const clearedIds = mockupActivity.recordDispatcherState(
          getClearableDispatcherEntries(),
          null,
        );
        for (const id of clearedIds) {
          const en = scopedEntries.find((e) => e.id === id);
          notifyMockupChanged(id, ["activity"], {
            slug: en?.slug,
            projectId: en?.project,
            absDir: en?.abs_dir,
            workspace: en?.scan_root,
          });
        }
        sendPromptScoped(
          res,
          200,
          {
            ok: true,
            status: "expired",
            watchId: watch.watchId,
            cursor: encodeWatchCursor({
              v: 1,
              sinceEpochMs: watch.sinceEpochMs,
              seenKeys: watch.seenKeys,
            }),
            expiresAt: toIsoUtc(watch.expiresAtMs / 1000),
            events: [],
            watchedMockups: scopedEntries.map((e) => ({
              id: e.id,
              slug: e.slug,
              unreadCount: 0,
            })),
            recommendedAction: "complete",
          },
          originCheck.origin,
        );
        return;
      }

      const emitDispatcherActivityChanges = (ids: string[]): void => {
        for (const id of ids) {
          const en = scopedEntries.find((e) => e.id === id);
          notifyMockupChanged(id, ["activity"], {
            slug: en?.slug,
            projectId: en?.project,
            absDir: en?.abs_dir,
            workspace: en?.scan_root,
          });
        }
      };

      emitDispatcherActivityChanges(
        mockupActivity.recordDispatcherState(scopedEntries, {
          state: "watching",
          agentId: data.agentId,
          agentLabel: data.agentLabel,
          watchId: watch.watchId,
          ...(data.sessionId ? { sessionId: data.sessionId } : {}),
          ...(data.ide ? { ide: data.ide } : {}),
          updatedAtMs: Date.now(),
          headline: "Watching for feedback",
        }),
      );

      const initialScan = await feedbackWatchHub.scanInitialEvents(
        watch,
        scopedEntries,
      );
      const preBuffered = feedbackWatchHub.drainBufferedEvents(watch);
      let events: MockupFeedbackEvent[] = [...initialScan.events];
      for (const ev of preBuffered) {
        if (!events.some((e) => e.id === ev.id)) {
          events.push(ev);
        }
      }

      const requestedWaitMs =
        data.waitMs !== undefined
          ? data.waitMs
          : Math.min(
              MAX_FEEDBACK_WATCH_HTTP_WAIT_MS,
              Math.round(data.waitSeconds * 1000),
            );
      let clientAborted = false;

      if (events.length === 0 && requestedWaitMs > 0) {
        const ac = new AbortController();
        const onClose = (): void => {
          clientAborted = true;
          ac.abort();
        };
        const onResClose = (): void => {
          if (!res.writableEnded) onClose();
        };
        res.on("close", onResClose);
        pendingFeedbackWatchCount++;
        try {
          if (
            !res.writableEnded &&
            !res.destroyed &&
            !ac.signal.aborted &&
            !closed
          ) {
            if (data.workspace) {
              await seedWorkspaceMockups(data.workspace);
            } else if (mockupWatchers.size === 0) {
              await pollMockupChanges(true);
            }
          }
          if (res.writableEnded || res.destroyed || ac.signal.aborted) {
            clientAborted = true;
          } else if (!closed) {
            const waited = await feedbackWatchHub.waitForBufferedEvents(
              watch,
              requestedWaitMs,
              ac.signal,
              (activeCount) => {
                if (activeCount === 0 && !hasActiveMockupConsumers()) {
                  teardownMockupWatchers();
                }
              },
            );
            for (const ev of waited) {
              if (!events.some((e) => e.id === ev.id)) {
                events.push(ev);
              }
            }
          }
        } finally {
          pendingFeedbackWatchCount = Math.max(
            0,
            pendingFeedbackWatchCount - 1,
          );
          res.off("close", onResClose);
          if (!hasActiveMockupConsumers()) {
            teardownMockupWatchers();
          }
        }
      }

      if (events.length > 0) {
        const watchedMap = new Map(
          initialScan.watchedMockups.map((w) => [w.id, { ...w }]),
        );
        if (data.autoMarkRead) {
          const maxChatEpochByMockup = new Map<string, number>();
          for (const ev of events) {
            if (ev.trigger !== "chat_message" || !ev.messages?.length) continue;
            const latestMs = Math.max(...ev.messages.map((m) => m.epochMs));
            const prev = maxChatEpochByMockup.get(ev.mockupId) ?? 0;
            if (latestMs > prev) maxChatEpochByMockup.set(ev.mockupId, latestMs);
          }
          for (const [mId, upToEpochMs] of maxChatEpochByMockup.entries()) {
            const targetEntry = scopedEntries.find((e) => e.id === mId);
            if (!targetEntry) continue;
            const readRes = await markMockupChatRead(targetEntry, {
              agentId: data.agentId,
              upToEpochMs,
            }).catch(() => null);
            if (readRes) {
              const wm = watchedMap.get(mId);
              if (wm) wm.unreadCount = readRes.unreadCount;
              notifyMockupChanged(targetEntry.id, ["chat", "activity"], {
                slug: targetEntry.slug,
                projectId: targetEntry.project,
                absDir: targetEntry.abs_dir,
              });
            }
          }
        }

        const requiresRevision = events.some((e) => e.requiresDesignRevision);
        const affectedEntries = scopedEntries.filter((e) =>
          events.some((ev) => ev.mockupId === e.id),
        );
        if (requiresRevision && affectedEntries.length > 0) {
          emitDispatcherActivityChanges(
            mockupActivity.recordDispatcherState(affectedEntries, {
              state: "dispatching",
              agentId: data.agentId,
              agentLabel: data.agentLabel,
              watchId: watch.watchId,
              ...(data.sessionId ? { sessionId: data.sessionId } : {}),
              ...(data.ide ? { ide: data.ide } : {}),
              updatedAtMs: Date.now(),
              headline: "Dispatching @ux-designer",
            }),
          );
        } else {
          emitDispatcherActivityChanges(
            mockupActivity.recordDispatcherState(scopedEntries, null),
          );
        }

        sendPromptScoped(
          res,
          200,
          {
            ok: true,
            status: "feedback_ready",
            watchId: watch.watchId,
            cursor: encodeWatchCursor({
              v: 1,
              sinceEpochMs: watch.sinceEpochMs,
              seenKeys: watch.seenKeys,
            }),
            expiresAt: toIsoUtc(watch.expiresAtMs / 1000),
            events,
            watchedMockups: [...watchedMap.values()],
            recommendedAction: requiresRevision
              ? "dispatch_ux_designer"
              : "complete",
          },
          originCheck.origin,
        );
        return;
      }

      const nowMs = Date.now();
      const status = clientAborted
        ? "canceled"
        : nowMs >= watch.expiresAtMs
          ? "expired"
          : "pending";
      if (status !== "pending") {
        emitDispatcherActivityChanges(
          mockupActivity.recordDispatcherState(
            getClearableDispatcherEntries(),
            null,
          ),
        );
      }
      sendPromptScoped(
        res,
        200,
        {
          ok: true,
          status,
          watchId: watch.watchId,
          cursor: encodeWatchCursor({
            v: 1,
            sinceEpochMs: watch.sinceEpochMs,
            seenKeys: watch.seenKeys,
          }),
          expiresAt: toIsoUtc(watch.expiresAtMs / 1000),
          events: [],
          watchedMockups: initialScan.watchedMockups,
          recommendedAction: status === "pending" ? "reattach_watch" : "complete",
        },
        originCheck.origin,
      );
      return;
    }

    // 7e. POST /api/mockups/stub
    if (method === "POST" && pathname === "/api/mockups/stub") {
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendPromptScoped(
            res,
            413,
            { ok: false, error: "Payload exceeds 64 KB limit" },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Invalid JSON payload" },
          originCheck.origin,
        );
        return;
      }

      const parsed = MockupStubPostSchema.safeParse(body);
      if (!parsed.success) {
        sendPromptScoped(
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
        sendPromptScoped(
          res,
          400,
          { ok: false, error: "Missing slug or mockupId" },
          originCheck.origin,
        );
        return;
      }
      if (rawTarget.includes("..") || rawTarget.includes("\u0000")) {
        sendPromptScoped(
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
          options.allowTempWorkspaces,
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendPromptScoped(
            res,
            403,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        sendPromptScoped(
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
      if (
        isProtectedWorkspaceRoot(workspaceRoot, {
          allowTempSubdirs: options.allowTempWorkspaces !== false,
        })
      ) {
        sendPromptScoped(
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
          sendPromptScoped(
            res,
            err.statusCode,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        throw err;
      }

      invalidateScanCache();
      invalidateAvailableTargetsCache();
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
      const stubParentDir = path.dirname(entry.abs_dir);
      const recursiveStubDirs =
        entry.scan_root &&
        normalizeComparePath(stubParentDir) !== normalizeComparePath(entry.scan_root)
          ? [stubParentDir, entry.abs_dir]
          : [entry.abs_dir];
      attachWatchersForDirs(recursiveStubDirs, true);
      attachWatchersForDirs(
        [stubParentDir, ...(entry.scan_root ? [entry.scan_root] : [])],
        false,
      );

      const scopedActivity = mockupActivity.getActivity(entry.id, data.ide);
      const allActivity = mockupActivity.getActivity(entry.id);
      const hydrated = await hydrateMockup(entry, false, {
        activity: scopedActivity,
        capabilitySecret: mockupCapSecret,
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
                  controlsMtimeMs: Math.round(fp.controlsMtimeMs),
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

      sendPromptScoped(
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

    // 7f. GET /api/mockups/viewports — resolved per-project viewport presets & default scale
    if (method === "GET" && pathname === "/api/mockups/viewports") {
      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project")?.trim() || undefined;
      const queryWorkspace = url.searchParams.get("workspace")?.trim() || undefined;
      try {
        const ctx = resolveMethodologyProjectContext({
          rawProject: queryProject,
          rawWorkspace: queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
        const teamYamlPath = assertContainedPath(
          ctx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
        const teamYamlExists = fsSync.existsSync(teamYamlPath);
        if (!teamYamlExists) {
          sendJsonScoped(res, 200, {
            ok: true,
            projectId: ctx.projectId,
            workspaceRoot: ctx.projectRoot,
            writable: false,
            teamYamlExists: false,
            viewports: resolveProjectMockupViewports(undefined, "default"),
          });
          return;
        }
        const manifest = loadTeamManifest(ctx.projectRoot);
        sendJsonScoped(res, 200, {
          ok: true,
          projectId: ctx.projectId ?? manifest.project.id,
          workspaceRoot: ctx.projectRoot,
          writable: true,
          teamYamlExists: true,
          viewports: resolveProjectMockupViewports(
            manifest.project.mockupViewports,
            manifest.project.mockupViewports ? "team-yaml" : "default",
          ),
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 200, {
          ok: true,
          projectId: queryProject ?? null,
          workspaceRoot: null,
          writable: false,
          teamYamlExists: false,
          viewports: resolveProjectMockupViewports(undefined, "default"),
        });
      }
      return;
    }

    // 7g. PATCH /api/mockups/viewports — persist per-project viewport configuration to .agent-team/team.yaml
    if (method === "PATCH" && pathname === "/api/mockups/viewports") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds 512 KB limit"
              : "Invalid JSON payload",
        });
        return;
      }

      const PatchMockupViewportsSchema = z.object({
        project: z.string().trim().min(1).optional(),
        workspace: z.string().trim().min(1).optional(),
        selected: ProjectMockupViewportsSchema.shape.selected,
        defaultPreset: ProjectMockupViewportsSchema.shape.defaultPreset,
        defaultScale: ProjectMockupViewportsSchema.shape.defaultScale,
        customPresets: ProjectMockupViewportsSchema.shape.customPresets,
        reset: z.boolean().optional(),
      });
      const parsedBody = PatchMockupViewportsSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendJsonScoped(res, 400, {
          ok: false,
          errorCode: "VALIDATION_ERROR",
          error: parsedBody.error.issues.map((i) => i.message).join("; "),
          issues: parsedBody.error.issues,
        });
        return;
      }
      const input = parsedBody.data;
      const embedFlag = url.searchParams.get("embed") === "1";
      const queryProject = url.searchParams.get("project")?.trim() || undefined;
      const queryWorkspace = url.searchParams.get("workspace")?.trim() || undefined;

      let ctx: { projectId: string | null; projectRoot: string };
      try {
        ctx = resolveMethodologyProjectContext({
          rawProject: input.project ?? queryProject,
          rawWorkspace: input.workspace ?? queryWorkspace,
          embedFlag,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendJsonScoped(res, 403, { ok: false, error: err.message });
          return;
        }
        sendJsonScoped(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let teamYamlPath: string;
      try {
        teamYamlPath = assertContainedPath(
          ctx.projectRoot,
          ".agent-team/team.yaml",
          "team.yaml",
        );
      } catch (err) {
        sendJsonScoped(res, 403, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (!fsSync.existsSync(teamYamlPath)) {
        const wsStatus = inspectWorkspaceSetup(ctx.projectRoot);
        sendJsonScoped(res, 404, {
          ok: false,
          errorCode: "WORKSPACE_NOT_CONFIGURED",
          error: wsStatus.friendlyMessage,
          workspaceStatus: wsStatus,
        });
        return;
      }

      try {
        const updatedManifest = await withTeamYamlLock(
          teamYamlPath,
          (manifest) => {
            if (input.reset) {
              const nextProject = { ...manifest.project };
              delete nextProject.mockupViewports;
              return {
                ...manifest,
                project: nextProject,
              };
            }
            const prev = manifest.project.mockupViewports ?? {};
            const nextConfig: ProjectMockupViewports = ProjectMockupViewportsSchema.parse({
              ...(input.selected !== undefined
                ? { selected: input.selected }
                : prev.selected !== undefined
                  ? { selected: prev.selected }
                  : {}),
              ...(input.defaultPreset !== undefined
                ? { defaultPreset: input.defaultPreset }
                : prev.defaultPreset !== undefined
                  ? { defaultPreset: prev.defaultPreset }
                  : {}),
              ...(input.defaultScale !== undefined
                ? { defaultScale: input.defaultScale }
                : prev.defaultScale !== undefined
                  ? { defaultScale: prev.defaultScale }
                  : {}),
              ...(input.customPresets !== undefined
                ? { customPresets: input.customPresets }
                : prev.customPresets !== undefined
                  ? { customPresets: prev.customPresets }
                  : {}),
            });
            return {
              ...manifest,
              project: {
                ...manifest.project,
                mockupViewports: nextConfig,
              },
            };
          },
        );
        sendJsonScoped(res, 200, {
          ok: true,
          projectId: ctx.projectId ?? updatedManifest.project.id,
          workspaceRoot: ctx.projectRoot,
          writable: true,
          teamYamlExists: true,
          viewports: resolveProjectMockupViewports(
            updatedManifest.project.mockupViewports,
            updatedManifest.project.mockupViewports ? "team-yaml" : "default",
          ),
        });
      } catch (err) {
        sendJsonScoped(res, 422, {
          ok: false,
          errorCode: "INVALID_TEAM_MANIFEST",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 7h. PUT /api/mockups/controls — write or clear per-mockup controls.json sidecar
    if (method === "PUT" && pathname === "/api/mockups/controls") {
      if (!originCheck.allowed) {
        sendPromptScoped(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_MODEL_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptScoped(
          res,
          msg === "PAYLOAD_TOO_LARGE" ? 413 : 400,
          {
            ok: false,
            error:
              msg === "PAYLOAD_TOO_LARGE"
                ? "Payload exceeds 512 KB limit"
                : "Invalid JSON payload",
          },
          originCheck.origin,
        );
        return;
      }

      const PutMockupControlsSchema = z.object({
        mockupId: z.string().trim().min(1).max(260),
        project: z.string().trim().min(1).optional(),
        workspace: z.string().trim().min(1).optional(),
        controls: MockupControlsConfigSchema.nullable().optional(),
        clear: z.boolean().optional(),
      });
      const parsedBody = PutMockupControlsSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        sendPromptScoped(
          res,
          400,
          {
            ok: false,
            errorCode: "VALIDATION_ERROR",
            error: parsedBody.error.issues.map((i) => i.message).join("; "),
            issues: parsedBody.error.issues,
          },
          originCheck.origin,
        );
        return;
      }

      const input = parsedBody.data;
      if (
        input.workspace &&
        !isAuthorizedWorkspaceRoot(input.workspace, wsAuthOpts)
      ) {
        sendPromptScoped(
          res,
          403,
          { ok: false, error: "Forbidden workspace root" },
          originCheck.origin,
        );
        return;
      }

      const entry = await resolveMockupEntryByTarget(input.mockupId, {
        project: input.project,
        workspace: input.workspace,
      });
      if (!entry) {
        sendPromptScoped(
          res,
          404,
          { ok: false, error: `Mockup not found: ${input.mockupId}` },
          originCheck.origin,
        );
        return;
      }

      const nextControls: MockupControlsConfig | null = input.clear
        ? null
        : (input.controls ?? null);
      try {
        const writeRes = await writeMockupControls(entry.abs_dir, nextControls);
        const ctrlSt = writeRes.cleared
          ? null
          : await fs
              .lstat(path.join(entry.abs_dir, "controls.json"))
              .catch(() => null);
        const controlsValid = Boolean(
          ctrlSt && !ctrlSt.isSymbolicLink() && ctrlSt.isFile(),
        );
        const controlsMtimeMs = controlsValid
          ? Math.round(ctrlSt!.mtimeMs)
          : 0;
        const existingFp = mockupFingerprints.get(entry.id);
        if (existingFp) {
          existingFp.controlsMtimeMs = controlsValid ? ctrlSt!.mtimeMs : 0;
          existingFp.controlsSize = controlsValid ? ctrlSt!.size : 0;
        }
        invalidateScanCache();
        emitMockupSseEvent(
          {
            type: "mockup_update",
            ts: toIsoUtc(Date.now() / 1000),
            mockupId: entry.id,
            slug: entry.slug,
            projectId: entry.project,
            reasons: ["list", "controls"],
            controlsMtimeMs,
          },
          entry.abs_dir,
          input.workspace,
        );
        sendPromptScoped(
          res,
          200,
          {
            ok: true,
            mockupId: entry.id,
            cleared: writeRes.cleared,
            controls: nextControls,
          },
          originCheck.origin,
        );
      } catch (err) {
        const status = err instanceof MockupStubError ? err.statusCode : 500;
        sendPromptScoped(
          res,
          status,
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          originCheck.origin,
        );
      }
      return;
    }

    // 8. Legacy GET /api/mockup & GET /api/mockup/* (requires Bearer auth or ?cap=, enforced with CSP sandbox + bridge)
    if (method === "GET" && pathname === "/api/mockup") {
      const id = url.searchParams.get("id") ?? "";
      const asset = url.searchParams.get("asset") ?? undefined;
      if (!id) {
        if (!isAuthenticated) {
          sendJsonScoped(
            res,
            401,
            { ok: false, error: "Unauthorized" },
            { "WWW-Authenticate": "Bearer" },
          );
          return;
        }
        sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
        return;
      }
      const resolvedEntry = await findMockupById(id);
      if (!isAuthenticated) {
        if (
          !resolvedEntry ||
          !legacyMockupCap ||
          !verifyMockupCapabilityToken(
            mockupCapSecret,
            legacyMockupCap,
            resolvedEntry.id,
          )
        ) {
          sendJsonScoped(
            res,
            401,
            { ok: false, error: "Unauthorized" },
            { "WWW-Authenticate": "Bearer" },
          );
          return;
        }
      }
      if (!resolvedEntry) {
        sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
        return;
      }
      await serveMockupAssetOrHtml(
        res,
        resolvedEntry,
        getPreviewOrigin(req),
        asset,
      );
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/mockup/")) {
      const rest = pathname.slice("/api/mockup/".length);
      if (!rest || rest.includes("..")) {
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const previewOrigin = getPreviewOrigin(req);
      const lookup = await findEntryForMockupPath(rest);
      if (lookup.kind === "exact") {
        if (
          !isAuthenticated &&
          (!legacyMockupCap ||
            !verifyMockupCapabilityToken(
              mockupCapSecret,
              legacyMockupCap,
              lookup.entry.id,
            ))
        ) {
          sendJsonScoped(
            res,
            401,
            { ok: false, error: "Unauthorized" },
            { "WWW-Authenticate": "Bearer" },
          );
          return;
        }
        await serveMockupAssetOrHtml(res, lookup.entry, previewOrigin);
        return;
      }
      if (lookup.kind === "asset") {
        if (
          !isAuthenticated &&
          (!legacyMockupCap ||
            !verifyMockupCapabilityToken(
              mockupCapSecret,
              legacyMockupCap,
              lookup.entry.id,
            ))
        ) {
          sendJsonScoped(
            res,
            401,
            { ok: false, error: "Unauthorized" },
            { "WWW-Authenticate": "Bearer" },
          );
          return;
        }
        await serveMockupAssetOrHtml(
          res,
          lookup.entry,
          previewOrigin,
          lookup.relAsset,
        );
        return;
      }
      if (lookup.kind === "parent_matches") {
        for (const m of lookup.matches) {
          if (isAuthenticated) {
            await serveMockupAssetOrHtml(
              res,
              m.entry,
              previewOrigin,
              rest.slice(m.parentPrefix.length),
            );
            return;
          }
          if (
            legacyMockupCap &&
            verifyMockupCapabilityToken(
              mockupCapSecret,
              legacyMockupCap,
              m.entry.id,
            )
          ) {
            await serveMockupAssetOrHtml(
              res,
              m.entry,
              previewOrigin,
              rest.slice(m.parentPrefix.length),
            );
            return;
          }
        }
        if (!isAuthenticated) {
          sendJsonScoped(
            res,
            401,
            { ok: false, error: "Unauthorized" },
            { "WWW-Authenticate": "Bearer" },
          );
          return;
        }
        sendBytes(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      if (!isAuthenticated) {
        sendJsonScoped(
          res,
          401,
          { ok: false, error: "Unauthorized" },
          { "WWW-Authenticate": "Bearer" },
        );
        return;
      }
      sendBytes(res, 404, "text/plain; charset=utf-8", "Mockup Not Found");
      return;
    }

    // 9. POST /api/feedback
    if (method === "POST" && pathname === "/api/feedback") {
      if (!feedbackNoteLimiter.checkAndConsume("feedback-note")) {
        sendJsonScoped(res, 429, {
          ok: false,
          error: "Rate limit exceeded; please try again later",
        });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "PAYLOAD_TOO_LARGE") {
          sendJsonScoped(res, 413, { ok: false, error: "Payload exceeds 64 KB limit" });
          return;
        }
        sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }
      const rawRec =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const rawId = typeof rawRec.id === "string" ? rawRec.id.trim() : "";
      const rawNote = typeof rawRec.note === "string" ? rawRec.note.trim() : "";
      if (!rawId || !rawNote) {
        sendJsonScoped(res, 400, { ok: false, error: "id and note are required" });
        return;
      }
      const parsedNote = MockupFeedbackNoteSchema.safeParse(body);
      if (!parsedNote.success) {
        sendJsonScoped(res, 400, {
          ok: false,
          error: parsedNote.error.issues.map((i) => i.message).join("; "),
        });
        return;
      }
      const { id, note, view, workspace, project } = parsedNote.data;
      if (id.includes("..") || id.includes("\u0000")) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden mockup target" });
        return;
      }
      if (workspace && !isAuthorizedWorkspaceRoot(workspace, wsAuthOpts)) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
      const entry = await resolveMockupEntryByTarget(id, { project, workspace });
      if (!entry) {
        sendJsonScoped(res, 404, { ok: false, error: "Mockup not found" });
        return;
      }

      try {
        await assertMockupDirSafe(entry.abs_dir, entry.scan_root);
        const pendingForMockup = aggregator.promptBridge.listPendingRecords({
          mockupId: entry.id,
          workspace,
          project: workspace ? undefined : project,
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
        invalidateScanCache();
        invalidateAvailableTargetsCache();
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
        sendJsonScoped(res, 200, {
          ok: true,
          id,
          feedback: saved.feedback ?? "",
          delivery,
          message: saved.message,
        });
      } catch (err) {
        if (err instanceof MockupChatSecurityError) {
          sendJsonScoped(res, err.statusCode, { ok: false, error: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    // 9b. GET /api/feedback/status
    if (method === "GET" && pathname === "/api/feedback/status") {
      const status = await resolveFeedbackStatus(options.feedbackDeps);
      sendJsonScoped(res, 200, status);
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
          sendJsonScoped(res, 413, { ok: false, error: "Payload exceeds 32 KB limit" });
          return;
        }
        sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }
      const result = await submitFeedbackGithubIssue(body, {
        ...options.feedbackDeps,
        rateLimiter: feedbackGithubLimiter,
      });
      sendJsonScoped(res, result.status, result.body);
      return;
    }

    // 10. GET /api/doctor
    if (method === "GET" && pathname === "/api/doctor") {
      const workspaceParam = url.searchParams.get("workspace")?.trim() || undefined;
      const projectParam = url.searchParams.get("project")?.trim() || undefined;
      if (
        workspaceParam &&
        !isAuthorizedWorkspaceRoot(workspaceParam, wsAuthOpts)
      ) {
        sendJsonScoped(res, 403, { ok: false, error: "Forbidden workspace root" });
        return;
      }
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
          sendJsonScoped(res, 200, {
            ok: true,
            nodeVersion: process.version,
            adapters,
            workspaceStatus,
            doctor: custom,
          });
          return;
        } catch {
          sendJsonScoped(res, 500, {
            ok: false,
            error: "Doctor check failed",
            adapters,
            workspaceStatus,
          });
          return;
        }
      }

      sendJsonScoped(res, 200, {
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
        } else {
          sendJsonScoped(res, 400, { ok: false, error: "Invalid JSON payload" });
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendJsonScoped(res, msg === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          ok: false,
          error:
            msg === "PAYLOAD_TOO_LARGE"
              ? "Payload exceeds body size limit"
              : "Invalid JSON payload",
        });
        return;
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
      sendJsonScoped(res, 200, {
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
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req, MAX_PROMPT_ANSWER_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        sendPromptScoped(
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
            sendPromptScoped(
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
          if (
            input.workspace &&
            isProtectedWorkspaceRoot(input.workspace, {
              allowTempSubdirs: options.allowTempWorkspaces !== false,
            })
          ) {
            sendPromptScoped(
              res,
              400,
              {
                ok: false,
                errorCode: "PROTECTED_ROOT",
                error: `Refusing to manage gitignore files on protected root: ${input.workspace}`,
              },
              originCheck.origin,
            );
            return;
          }
          const projectRoot = resolveWorkspaceTargetRoot({
            workspace: input.workspace,
            project: input.project,
            extraWorkspaces: options.extraWorkspaces,
            allowTempWorkspaces: options.allowTempWorkspaces,
          });
          if (
            isProtectedWorkspaceRoot(projectRoot, {
              allowTempSubdirs: options.allowTempWorkspaces !== false,
            })
          ) {
            sendPromptScoped(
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
          sendPromptScoped(res, 200, { ok: true, preview }, originCheck.origin);
          return;
        }

        if (pathname === "/api/doctor/gitignore/apply") {
          const parsedBody = DoctorGitignoreApplyRequestSchema.safeParse(rawBody);
          if (!parsedBody.success) {
            sendPromptScoped(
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
          if (
            input.workspace &&
            isProtectedWorkspaceRoot(input.workspace, {
              allowTempSubdirs: options.allowTempWorkspaces !== false,
            })
          ) {
            sendPromptScoped(
              res,
              400,
              {
                ok: false,
                errorCode: "PROTECTED_ROOT",
                error: `Refusing to manage gitignore files on protected root: ${input.workspace}`,
              },
              originCheck.origin,
            );
            return;
          }
          const projectRoot = resolveWorkspaceTargetRoot({
            workspace: input.workspace,
            project: input.project,
            extraWorkspaces: options.extraWorkspaces,
            allowTempWorkspaces: options.allowTempWorkspaces,
          });
          if (
            isProtectedWorkspaceRoot(projectRoot, {
              allowTempSubdirs: options.allowTempWorkspaces !== false,
            })
          ) {
            sendPromptScoped(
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
          sendPromptScoped(
            res,
            200,
            { ok: true, result, report },
            originCheck.origin,
          );
          return;
        }

        const parsedBody = DoctorGitignoreRemoveRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          sendPromptScoped(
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
        if (
          input.workspace &&
          isProtectedWorkspaceRoot(input.workspace, {
            allowTempSubdirs: options.allowTempWorkspaces !== false,
          })
        ) {
          sendPromptScoped(
            res,
            400,
            {
              ok: false,
              errorCode: "PROTECTED_ROOT",
              error: `Refusing to manage gitignore files on protected root: ${input.workspace}`,
            },
            originCheck.origin,
          );
          return;
        }
        const projectRoot = resolveWorkspaceTargetRoot({
          workspace: input.workspace,
          project: input.project,
          extraWorkspaces: options.extraWorkspaces,
          allowTempWorkspaces: options.allowTempWorkspaces,
        });
        if (
          isProtectedWorkspaceRoot(projectRoot, {
            allowTempSubdirs: options.allowTempWorkspaces !== false,
          })
        ) {
          sendPromptScoped(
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
        sendPromptScoped(
          res,
          200,
          { ok: true, result, report },
          originCheck.origin,
        );
      } catch (err) {
        if (err instanceof WorkspaceUnauthorizedError) {
          sendPromptScoped(
            res,
            403,
            { ok: false, error: err.message },
            originCheck.origin,
          );
          return;
        }
        if (err instanceof DoctorGitignorePlanStaleError) {
          sendPromptScoped(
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
          sendPromptScoped(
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
        sendPromptScoped(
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
      sendJsonScoped(res, 404, { ok: false, error: "Not found" });
      return;
    }

    // 12. Static Web Studio assets (dist/web/)
    if (method === "GET") {
      await serveStaticWeb(res, pathname);
      return;
    }

    sendJsonScoped(res, 405, { ok: false, error: "Method Not Allowed" });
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
        if (hasActiveMockupConsumers()) {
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
    if (
      options.persistRuntimeToken !== false &&
      actualPort >= 1 &&
      actualPort <= 65535
    ) {
      writeRuntimeServerToken(
        {
          service: "agent-studio",
          version: getAgentStudioVersion(),
          pid: process.pid,
          port: actualPort,
          host,
          token: authToken,
          startedAt: new Date().toISOString(),
        },
        options.runtimeTokenHomeDir,
      );
      writtenTokenPort = actualPort;
    }
    return { host, port: actualPort };
  };

  const close = async (): Promise<void> => {
    closed = true;
    if (writtenTokenPort !== null) {
      removeRuntimeServerTokenIfOwner(
        writtenTokenPort,
        process.pid,
        authToken,
        options.runtimeTokenHomeDir,
      );
      writtenTokenPort = null;
    }
    aggregator.pushBus.off("ingest", onPushIngest);
    aggregator.promptBridge.off("change", onPromptChange);
    feedbackWatchHub.dispose();
    teardownMockupWatchers();
    snapshotCacheBySession.clear();
    invalidateScanCache();
    invalidateAvailableTargetsCache();
    invalidateDiscoveredSessionTargetsCache();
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
    invalidateScanCache();
    invalidateAvailableTargetsCache();
    invalidateDiscoveredSessionTargetsCache();
    mockupActivity.clear();
  };

  return {
    server,
    aggregator,
    authToken,
    listen,
    close,
    getActiveMockupWatcherCount: () => mockupWatchers.size,
  };
}
