import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  WorkspaceNotConfiguredError,
  boardAdd,
  boardCriticalPath,
  boardFeature,
  boardGate,
  boardHandoff,
  boardHandoffPack,
  boardLink,
  boardMove,
  boardNext,
  boardNote,
  boardOwner,
  boardPlan,
  boardReport,
  boardShow,
  boardSplit,
  boardStatus,
  inspectWorkspaceSetup,
  listProjects,
  readBoard,
  registerProject,
  resolveBoardColumnPresets,
  resolveDefaultColumnPresetId,
  resolveProject,
  type BoardFeatureAction,
  testrunClose,
  testrunList,
  testrunRecord,
  testrunStart,
  testrunStep,
  type ResolvedProject,
} from "../board/index.js";
import { buildDoctorReport } from "../cli/commands/doctor.js";
import { loadTeamManifest } from "../compiler/index.js";
import {
  CONTEXT_POOL_INVALIDATE_MODES,
  poolGet,
  poolInvalidate,
  poolList,
  poolPack,
  poolPrune,
  poolPut,
  poolStats,
  type ContextPoolInvalidateMode,
} from "../context-pool/index.js";
import {
  CONTEXT_POOL_ENTRY_KINDS,
  ContextPoolEntryKindSchema,
  ContextPoolSecretError,
  type ContextPoolEntryKind,
} from "../schema/context-pool.js";
import {
  MockupControlsConfigSchema,
  type MockupControlsConfig,
} from "../schema/mockup-controls.js";
import { IdeTargetSchema, type IdeTarget } from "../schema/team.js";
import {
  BOARD_ITEM_TYPES,
  BOARD_STATES,
  BUG_RESOLUTIONS,
  BUG_SEVERITIES,
  FEATURE_PALETTE_COLORS,
  FEATURE_STATUSES,
  FeatureColorSchema,
  FeatureStatusSchema,
  HANDOFF_RECOMMENDED_TIERS,
  HandoffRecommendedTierSchema,
  SplitProposalSchema,
  isReservedFeatureSlug,
  type Board,
  type BoardItemType,
  type BoardState,
  type BugResolution,
  type BugSeverity,
  type FeatureColor,
  type FeatureStatus,
  type HandoffRecommendedTier,
} from "../schema/board.js";
import {
  createDeterministicEventId,
  EVENT_KINDS,
  IDE_SOURCES,
  NormalizedEventSchema,
  PromptBridgeAnswerSchema,
  PromptBridgeCancelSchema,
  PromptBridgeCreateSchema,
  USAGE_INSIGHTS_WINDOWS,
  type AgentStatus,
  type EventKind,
  type IdeSource,
  type NormalizedEvent,
  type PendingHumanPrompt,
  type SessionRetrospectivePacket,
  type UsageInsightsResponse,
  type UsageInsightsWindow,
} from "../schema/telemetry.js";
import {
  DEFAULT_CONTEXT_THRESHOLDS,
  DEFAULT_INSIGHTS_LIMIT,
  DEFAULT_PROMPT_TTL_MS,
  MAX_INSIGHTS_SESSIONS,
  MAX_MCP_APP_MEDIA_BYTES,
  SESSION_MEDIA_ID_RE,
  TelemetryAggregator,
  computeDeterministicEventId,
  discoverTeamDetailsCached,
  formatContextWindowShort,
  inferContextWindow,
  lookupModelContextWindow,
  toIsoUtc,
  type DiscoveredSession,
  type EnrichedEvent,
} from "../telemetry/index.js";
import {
  MockupFeedbackWatchRequestSchema,
  deriveMockupSlug,
  type MockupChatMessage,
  type MockupFeedbackEvent,
} from "../schema/mockup-chat.js";
import {
  appendMockupChatMessage,
  buildChatMessageRecord,
  markMockupChatRead,
  readMockupChatSummary,
} from "../server/mockup-chat.js";
import {
  MockupStubError,
  createMockupStub,
  isProtectedWorkspaceRoot,
  resolveMockupTarget,
  scanMockupEntries,
  writeMockupControls,
  type MockupEntry,
} from "../server/mockups.js";
import {
  generateAuthToken,
  readRuntimeServerToken,
  verifyTokenTimingSafe,
} from "../server/runtime-token.js";
import { pathMatchesRoot } from "../telemetry/adapters/project-match.js";

declare const __AGENT_STUDIO_VERSION__: string | undefined;

function resolveServerVersion(): string {
  if (
    typeof __AGENT_STUDIO_VERSION__ === "string" &&
    __AGENT_STUDIO_VERSION__.trim().length > 0
  ) {
    return __AGENT_STUDIO_VERSION__.trim();
  }
  const envVer = process.env.AGENT_STUDIO_VERSION?.trim();
  if (envVer) {
    return envVer;
  }
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of [
      "../../package.json",
      "../package.json",
      "../../../package.json",
    ]) {
      const candidate = path.resolve(thisDir, rel);
      if (!fsSync.existsSync(candidate)) continue;
      const parsed = JSON.parse(fsSync.readFileSync(candidate, "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (
        (parsed.name === "agent-studio" ||
          parsed.name === "agent-studio-vscode") &&
        typeof parsed.version === "string" &&
        parsed.version.trim().length > 0
      ) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Fall through to default version
  }
  return "0.41.1";
}

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MCP_APP_RESOURCE_URI = "ui://agent-studio/app.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
const MAX_MCP_APP_HTML_BYTES = 10 * 1024 * 1024;

const FALLBACK_MCP_APP_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agent Studio</title>
  <style>
    body { margin: 0; padding: 24px; font-family: var(--font-sans, system-ui, sans-serif); background: var(--color-background-primary, #0b1020); color: var(--color-text-primary, #e2e8f0); }
    .card { max-width: 560px; margin: 0 auto; padding: 20px; border-radius: 12px; border: 1px solid var(--color-border-primary, #1e293b); background: var(--color-background-secondary, #111827); }
    h1 { margin: 0 0 8px; font-size: 1.15rem; }
    p { margin: 0; line-height: 1.5; color: var(--color-text-secondary, #94a3b8); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Agent Studio MCP App</h1>
    <p>Build the MCP App UI bundle (<code>dist/mcp-app/app.html</code>) to load the full interactive topology, timeline scrubber, team roster, Agile board, and Doctor studio.</p>
  </div>
</body>
</html>
`;

export const MCP_APP_CSP = {
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  frameDomains: [] as string[],
} as const;

export const MCP_RESOURCES = [
  {
    uri: MCP_APP_RESOURCE_URI,
    name: "Agent Studio",
    description:
      "Interactive Live Multi-Agent Topology, Timeline Scrubber, Team Roster, Agile Board & Doctor UI",
    mimeType: MCP_APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
        csp: MCP_APP_CSP,
      },
    },
  },
] as const;

export interface McpSessionState {
  appToken: string;
  uiResourceServed: boolean;
}

export function createMcpSessionState(): McpSessionState {
  return {
    appToken: generateAuthToken(),
    uiResourceServed: false,
  };
}

const MUTATING_APP_TOOLS = new Set([
  "app_answer_prompt",
  "app_cancel_prompt",
  "app_invalidate_context_pool",
  "app_send_test_event",
]);

function escapeUntrustedTagClose(raw: string): string {
  return raw
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .replace(
      /<\/untrusted_workspace_data>/gi,
      "&lt;/untrusted_workspace_data&gt;",
    )
    .replace(/<untrusted_workspace_data\b/gi, "&lt;untrusted_workspace_data");
}

function wrapUntrustedWorkspaceData(source: string, raw: string): string {
  const safeSource = source.replace(/[^a-zA-Z0-9._:-]/g, "_");
  return `<untrusted_workspace_data source="${safeSource}">${escapeUntrustedTagClose(raw)}</untrusted_workspace_data>`;
}

export const MCP_SERVER_INFO: { readonly name: string; readonly version: string } = {
  name: "agent-studio",
  version: resolveServerVersion(),
};

export interface McpServerOptions {
  defaultProject?: string;
  cwd?: string;
  sessionId?: string;
  aggregator?: TelemetryAggregator;
  signal?: AbortSignal;
  /** Host IDE inferred from MCP `initialize` `clientInfo.name` (default `ide`). */
  clientIde?: IdeSource;
  /** Optional explicit HTTP Bearer token for communicating with local Studio HTTP server. */
  authToken?: string;
  /** Per-session state tracking MCP App UI token capability. */
  sessionState?: McpSessionState;
}

export function mapMcpClientNameToIde(
  name: string | undefined,
): IdeSource | undefined {
  const low = name?.trim().toLowerCase() ?? "";
  if (!low) return undefined;
  if (low.includes("antigravity")) return "antigravity";
  if (low.includes("claude")) return "claude-code";
  if (
    low.includes("copilot") ||
    low.includes("vscode") ||
    low.includes("vs code") ||
    low.includes("visual studio code")
  ) {
    return "copilot-vscode";
  }
  return undefined;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export const MCP_TOOLS = [
  {
    name: "projects",
    description:
      "List, register, or inspect projects tracked by Agent Studio (~/.agent-studio/projects.json).",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["list", "register", "info"],
          description: "Project registry operation.",
        },
        project: {
          type: "string",
          description: "Project ID or root path (for info).",
        },
        id: {
          type: "string",
          description: "Explicit project ID slug (for register).",
        },
        title: {
          type: "string",
          description: "Human-friendly project title (for register).",
        },
        root: {
          type: "string",
          description: "Project workspace root path (for register).",
        },
        boardPath: {
          type: "string",
          description: "Relative path to board.json (default pipeline/board.json).",
        },
        setDefault: {
          type: "boolean",
          description: "Set as default project in registry.",
        },
      },
      required: ["op"],
    },
  },
  {
    name: "board",
    description:
      "Project-agnostic Agile DevOps Board engine with strict server-side QA Gate enforcement on test -> done transitions.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [
            "status",
            "next",
            "show",
            "add",
            "link",
            "move",
            "note",
            "owner",
            "handoff",
            "handoff_pack",
            "split",
            "plan",
            "gate",
            "report",
            "critical_path",
            "feature",
          ],
          description: "Board operation to execute.",
        },
        project: {
          type: "string",
          description: "Project ID or directory path (optional if cwd/default resolves).",
        },
        itemId: {
          type: "string",
          description: "Item ID (e.g. S1-01, BUG-01).",
        },
        id: {
          type: "string",
          description: "Alias for itemId.",
        },
        parentId: {
          type: "string",
          description:
            "Parent item ID (e.g. parent Story) for op=add or op=link; omit or pass empty on op=link to clear.",
        },
        sprint: { type: "string", description: "Sprint ID (e.g. S1)." },
        goal: { type: "string", description: "Sprint goal (for plan)." },
        showDone: { type: "boolean", description: "Include done items in status." },
        includeDone: {
          type: "boolean",
          description: "Include done items in critical_path item list (default false).",
        },
        bottleneckThreshold: {
          type: "number",
          description:
            "Direct unfinished dependent threshold for bottleneck detection (for op=critical_path, default 3).",
        },
        role: { type: "string", description: "Agent/board role." },
        limit: { type: "number", description: "Max items to return." },
        type: {
          type: "string",
          enum: [...BOARD_ITEM_TYPES],
          description: "Item type (for add).",
        },
        title: { type: "string", description: "Item title (for add)." },
        ac: {
          type: "array",
          items: { type: "string" },
          description: "Acceptance criteria list (for add).",
        },
        deps: {
          type: "array",
          items: { type: "string" },
          description: "Dependency item IDs (for add).",
        },
        severity: {
          type: "string",
          enum: [...BUG_SEVERITIES],
          description: "Bug severity S1..S4 (for add bug).",
        },
        points: { type: "number", description: "Story points estimate." },
        repro: { type: "string", description: "Bug repro steps (for add bug)." },
        foundIn: { type: "string", description: "Build ID where bug was found." },
        suite: { type: "string", description: "Required QA suite override." },
        requiredCheckpoints: {
          type: "array",
          items: { type: "string" },
          description: "Required QA checkpoint IDs override.",
        },
        state: {
          type: "string",
          enum: [...BOARD_STATES],
          description: "Target workflow state (for move).",
        },
        actor: {
          type: "string",
          description: "Role or agent name performing the action.",
        },
        note: { type: "string", description: "Note or transition reason." },
        text: { type: "string", description: "Alias for note (for op=note)." },
        evidence: { type: "string", description: "Evidence reference or path." },
        build: { type: "string", description: "Build ID (for bug fix/close)." },
        resolution: {
          type: "string",
          enum: [...BUG_RESOLUTIONS],
          description: "Bug resolution (for closing bugs).",
        },
        overrideReason: {
          type: "string",
          description:
            "Audited override reason to bypass QA Gate on test -> done (recorded in item notes).",
        },
        owner: { type: "string", description: "Owner name (for op=owner)." },
        kind: {
          type: "string",
          enum: ["fresh_context", "task_split"],
          description: "Handoff kind (for op=handoff).",
        },
        targetRole: {
          type: "string",
          description: "Preferred target specialist role for continuation (for op=handoff).",
        },
        recommendedTier: {
          type: "string",
          enum: [...HANDOFF_RECOMMENDED_TIERS],
          description: "Recommended model tier for continuation/rerouting (for op=handoff).",
        },
        rerouteReason: {
          type: "string",
          description: "Rationale when rerouting targetRole or recommendedTier (for op=handoff).",
        },
        compactFocus: {
          type: "string",
          description: "Explicit native /compact preservation checklist fallback (for op=handoff).",
        },
        maxTokens: {
          type: "number",
          description: "Token budget for context_pool inclusion (for op=handoff_pack, default 4096).",
        },
        includeContextPool: {
          type: "boolean",
          description: "Include prefix-first context_pool pack markdown (for op=handoff_pack, default true).",
        },
        objective: {
          type: "string",
          description: "Task objective for the handoff (for op=handoff).",
        },
        summary: { type: "string", description: "Handoff or feature summary." },
        evidenceItems: {
          type: "array",
          items: { type: "string" },
          description: "Evidence items supporting completed work (for op=handoff).",
        },
        decisions: {
          type: "array",
          items: { type: "string" },
          description: "Architectural/implementation decisions made (for op=handoff).",
        },
        assumptions: {
          type: "array",
          items: { type: "string" },
          description: "Explicit assumptions carried forward (for op=handoff).",
        },
        unresolvedIssues: {
          type: "array",
          items: { type: "string" },
          description: "Open issues or risks remaining (for op=handoff).",
        },
        modifiedFiles: {
          type: "array",
          items: { type: "string" },
          description: "Modified files list (for op=handoff).",
        },
        verifiedChecks: {
          type: "array",
          items: { type: "string" },
          description: "Verified check commands/results (for op=handoff).",
        },
        remainingWork: {
          type: "array",
          items: { type: "string" },
          description: "Remaining work items (for op=handoff).",
        },
        continuationBrief: {
          type: "string",
          description: "Exact brief for the fresh-context successor (for op=handoff).",
        },
        splitProposals: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              role: { type: "string" },
              ac: { type: "array", items: { type: "string" } },
              deps: { type: "array", items: { type: "string" } },
              rationale: { type: "string" },
            },
            required: ["title", "role"],
          },
          description: "Proposed subtasks with exclusive scopes (for op=handoff kind=task_split).",
        },
        contextPercent: { type: "number", description: "Current context utilization % (for op=handoff)." },
        contextTokens: { type: "number", description: "Current context token count (for op=handoff)." },
        contextWindow: { type: "number", description: "Active context window size (for op=handoff)." },
        agentId: { type: "string", description: "Optional caller agent ID (for op=handoff)." },
        keepOwner: { type: "boolean", description: "Preserve current owner on op=handoff." },
        subtasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              role: { type: "string" },
              ac: { type: "array", items: { type: "string" } },
              deps: { type: "array", items: { type: "string" } },
              rationale: { type: "string" },
            },
            required: ["title", "role"],
          },
          description: "Subtasks to split parent item into (for op=split; defaults to handoff.split_proposals).",
        },
        blockParent: {
          type: "boolean",
          description: "Append child IDs to parent.deps on op=split (default true).",
        },
        writeFile: {
          type: "boolean",
          description: "Write docs/sprints/<sprint>-review.md (for op=report).",
        },
        feature: {
          type: "string",
          description:
            "Feature slug (kebab-case, e.g. auth-refresh) for op=add or op=feature.",
        },
        featureTitle: {
          type: "string",
          description: "Optional human-readable feature title (for op=add auto-upsert).",
        },
        featureColor: {
          type: "string",
          enum: [...FEATURE_PALETTE_COLORS],
          description: "Optional feature palette color (for op=add auto-upsert).",
        },
        featureSummary: {
          type: "string",
          description: "Optional feature summary (for op=add auto-upsert).",
        },
        action: {
          type: "string",
          enum: ["list", "create", "update", "assign", "unassign", "archive"],
          description: "Sub-action for op=feature.",
        },
        color: {
          type: "string",
          enum: [...FEATURE_PALETTE_COLORS],
          description: "Feature palette color (for op=feature create/update/assign).",
        },
        status: {
          type: "string",
          enum: [...FEATURE_STATUSES],
          description: "Feature lifecycle status (for op=feature create/update).",
        },
        itemIds: {
          type: "array",
          items: { type: "string" },
          description: "Item IDs to assign or unassign (for op=feature).",
        },
        sessionId: { type: "string", description: "Optional caller session ID for telemetry." },
        ide: {
          type: "string",
          enum: [...IDE_SOURCES],
          description: "Optional caller IDE source for telemetry.",
        },
      },
      required: ["op"],
    },
  },
  {
    name: "testrun",
    description:
      "Start, record checkpoints/steps, close, and list QA testruns required to pass the server-side QA Gate.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["start", "record", "step", "close", "list"],
          description: "Testrun operation.",
        },
        project: { type: "string", description: "Project ID or workspace path." },
        runId: { type: "string", description: "Testrun ID (e.g. TR-001)." },
        suite: { type: "string", description: "Suite name (e.g. smoke, full)." },
        build: { type: "string", description: "Build identifier." },
        actor: { type: "string", description: "QA actor name." },
        items: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of item IDs explicitly covered by this run.",
        },
        checkpoint: { type: "string", description: "Checkpoint ID (e.g. CP0)." },
        stepIndex: {
          type: "number",
          description: "0-based step index (for op=step).",
        },
        result: {
          type: "string",
          enum: ["pass", "fail", "skip"],
          description: "Checkpoint or step outcome.",
        },
        note: { type: "string", description: "Verification evidence note." },
        bug: { type: "string", description: "Associated bug ID if failed." },
        status: {
          type: "string",
          enum: ["running", "passed", "failed"],
          description: "Optional status filter (for op=list).",
        },
        limit: { type: "number", description: "Max runs to return (for op=list)." },
        sessionId: { type: "string", description: "Optional caller session ID." },
        ide: {
          type: "string",
          enum: [...IDE_SOURCES],
          description: "Optional caller IDE source.",
        },
        controls: {
          type: "object",
          description:
            "Optional Studio-hosted mockup configuration controls (variants, themes, state toggles, range sliders, hints, status badge) rendered in Agent Studio's Mockups UI chrome outside the iframe and pushed into mockup.html via data-as-ctrl-<id> attributes and the 'agent-studio:controls' window CustomEvent. Persists to <mockupDir>/controls.json so mockup.html stays pure target UI with zero embedded harness toolbars.",
          properties: {
            schemaVersion: { type: "number", enum: [1] },
            title: { type: "string" },
            subtitle: { type: "string" },
            hints: { type: "array", items: { type: "string" } },
            badge: {
              type: "object",
              properties: {
                label: { type: "string" },
                tone: { type: "string", enum: ["info", "warn", "ok", "accent"] },
              },
              required: ["label"],
            },
            controls: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string" },
                  type: { type: "string", enum: ["segmented", "select", "toggle", "range"] },
                  options: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        value: { type: "string" },
                        label: { type: "string" },
                      },
                      required: ["value", "label"],
                    },
                  },
                  default: {},
                  min: { type: "number" },
                  max: { type: "number" },
                  step: { type: "number" },
                  unit: { type: "string" },
                  attr: { type: "string" },
                  cssVar: { type: "string" },
                  shortcut: { type: "string" },
                },
                required: ["id", "label", "type", "default"],
              },
            },
          },
        },
        clearControls: {
          type: "boolean",
          description:
            "When true and mockupId is provided, removes <mockupDir>/controls.json so no Studio mockup controls bar is shown.",
        },
      },
      required: ["op"],
    },
  },
  {
    name: "telemetry",
    description:
      "Emit live normalized telemetry events or explicit agent handoffs to <projectRoot>/.agent-studio/telemetry.jsonl, or query token breakdowns (op=breakdown), cross-session efficiency insights (op=insights), and session retrospectives (op=retrospective).",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["emit", "handoff", "breakdown", "insights", "retrospective"],
          description: "Telemetry operation.",
        },
        project: { type: "string", description: "Project ID or workspace path." },
        workspace: {
          type: "string",
          description: "Workspace path filter (for op=breakdown/insights/retrospective).",
        },
        sessionId: { type: "string", description: "Session UUID or identifier." },
        ide: {
          type: "string",
          enum: [...IDE_SOURCES],
          description: "Source IDE (default mcp for emit/handoff; optional filter for breakdown/insights/retrospective).",
        },
        agentId: { type: "string", description: "Emitting or filtered agent ID/slug." },
        agentLabel: { type: "string", description: "Display label for agent." },
        parentAgentId: { type: "string", description: "Parent coordinator agent ID." },
        targetAgentId: {
          type: "string",
          description: "Target agent ID (for op=handoff).",
        },
        kind: {
          type: "string",
          enum: [...EVENT_KINDS],
          description: "Normalized event kind (for op=emit, default message).",
        },
        toolName: { type: "string", description: "Optional tool name." },
        summary: {
          type: "string",
          description: "Human-readable event summary (required for op=emit/handoff).",
        },
        payload: {
          type: "object",
          description: "Additional structured metadata.",
        },
        window: {
          type: "string",
          enum: ["session", "24h", "7d", "30d", "all"],
          description: "Aggregation window (op=breakdown: session|24h|7d|all; op=insights: 24h|7d|30d|all).",
        },
        baselineWindow: {
          type: "string",
          enum: ["24h", "7d", "30d", "all"],
          description: "Baseline comparison window (for op=retrospective, default 7d).",
        },
        multiOnly: {
          type: "boolean",
          description: "Only include multi-agent sessions (for op=breakdown/insights).",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Max sessions to aggregate (for op=insights, default 50, max 100).",
        },
      },
      required: ["op"],
    },
  },
  {
    name: "open_studio",
    title: "Agent Studio",
    description:
      "Open the interactive Agent Studio MCP App UI (Live Multi-Agent Topology, Usage Insights, Team Roster, Agile Board, and Doctor). All parameters are optional.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["studio", "usage", "team", "board", "mockups", "doctor"],
          description: "Initial view tab to focus (default studio).",
        },
        mockupId: {
          type: "string",
          description:
            "Optional mockup ID, relative path, or slug to focus when view is 'mockups'.",
        },
        project: {
          type: "string",
          description: "Optional registered project ID or workspace path.",
        },
        session: {
          type: "string",
          description: "Optional session UUID to inspect.",
        },
        workspace: {
          type: "string",
          description: "Optional workspace root path.",
        },
        createStub: {
          type: "boolean",
          description:
            "When true and mockupId is provided, idempotently create a live drafting stub at <primaryMockupsDir>/<slug>/mockup.html before focusing Mockups (never overwrites existing files).",
        },
        title: {
          type: "string",
          description: "Optional display title for the drafting stub (used when createStub=true).",
        },
        summary: {
          type: "string",
          description: "Optional short summary for the drafting stub (used when createStub=true).",
        },
        agentId: {
          type: "string",
          description: "Optional agent ID creating the stub (e.g. 'ux-designer').",
        },
        agentLabel: {
          type: "string",
          description: "Optional human-readable label for the agent creating the stub.",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID to associate with stub activity.",
        },
        ide: {
          type: "string",
          enum: [...IDE_SOURCES],
          description: "Optional caller IDE source.",
        },
        controls: {
          type: "object",
          description:
            "Optional Studio-hosted mockup configuration controls (variants, themes, state toggles, range sliders, hints, status badge) rendered in Agent Studio's Mockups UI chrome outside the iframe and pushed into mockup.html via data-as-ctrl-<id> attributes and the 'agent-studio:controls' window CustomEvent. Persists to <mockupDir>/controls.json so mockup.html stays pure target UI with zero embedded harness toolbars.",
          properties: {
            schemaVersion: { type: "number", enum: [1] },
            title: { type: "string" },
            subtitle: { type: "string" },
            hints: { type: "array", items: { type: "string" } },
            badge: {
              type: "object",
              properties: {
                label: { type: "string" },
                tone: { type: "string", enum: ["info", "warn", "ok", "accent"] },
              },
              required: ["label"],
            },
            controls: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string" },
                  type: { type: "string", enum: ["segmented", "select", "toggle", "range"] },
                  options: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        value: { type: "string" },
                        label: { type: "string" },
                      },
                      required: ["value", "label"],
                    },
                  },
                  default: {},
                  min: { type: "number" },
                  max: { type: "number" },
                  step: { type: "number" },
                  unit: { type: "string" },
                  attr: { type: "string" },
                  cssVar: { type: "string" },
                  shortcut: { type: "string" },
                },
                required: ["id", "label", "type", "default"],
              },
            },
          },
        },
        clearControls: {
          type: "boolean",
          description:
            "When true and mockupId is provided, removes <mockupDir>/controls.json so no Studio mockup controls bar is shown.",
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: MCP_APP_RESOURCE_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Agent Studio" },
          { type: "global", title: "Agent Studio" },
        ],
      },
    },
  },
  {
    name: "ask_human",
    description:
      "Ask the human user one or more structured or free-text questions directly in the Agent Studio Messages UI and wait for their reply. Long prompts (e.g. 600s / 10m) automatically checkpoint with status='pending' and promptId after waitSeconds (default 150s) to stay safely under 3-minute MCP transport caps; call ask_human again with { promptId } to keep waiting without duplicating the prompt. Falls back cleanly with fallbackRequired: true if Agent Studio UI is offline.",
    inputSchema: {
      type: "object",
      properties: {
        promptId: {
          type: "string",
          description:
            "Existing pending promptId to re-attach and keep waiting for without creating a duplicate prompt. Omit questions when re-attaching.",
        },
        title: {
          type: "string",
          description: "Short prompt title (<=140 chars).",
        },
        summary: {
          type: "string",
          description: "Optional concise context summary (<=500 chars).",
        },
        kind: {
          type: "string",
          enum: ["question", "approval"],
          description: "Prompt kind (default question).",
        },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          description:
            "1 to 10 structured or free-text questions (required when creating a new prompt unless questionsJson is supplied; omit when re-attaching via promptId). Note: if your MCP client coerces nested objects in questions[] to booleans, pass questionsJson instead.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              header: { type: "string" },
              question: { type: "string" },
              type: {
                type: "string",
                enum: ["single_select", "multi_select", "text"],
              },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                    recommended: { type: "boolean" },
                  },
                  required: ["label"],
                },
              },
              allowCustomInput: { type: "boolean" },
              defaultValue: { type: "string" },
            },
            required: ["question"],
          },
        },
        questionsJson: {
          type: "string",
          description:
            "Optional JSON-encoded array of question objects (flat string fallback when MCP clients like Antigravity call_mcp_tool coerce nested objects in questions[] to booleans). Example: '[{\"question\":\"Proceed?\",\"type\":\"single_select\",\"options\":[{\"label\":\"Yes\",\"recommended\":true}]}]'.",
        },
        agentId: { type: "string" },
        agentLabel: { type: "string" },
        sessionId: { type: "string" },
        project: { type: "string" },
        workspace: { type: "string" },
        ide: { type: "string", enum: [...IDE_SOURCES] },
        mockupId: {
          type: "string",
          description:
            "Optional mockup ID, relative path, or slug (e.g. 'my-slug' matching docs/mockups/my-slug/mockup.html) to bind this prompt to a mockup chat thread, mirror Q&A to CHAT.jsonl, and surface queued unread feedback.",
        },
        autoConsumeQueued: {
          type: "boolean",
          description:
            "Optional override for pre-existing unread human mockup chat notes (defaults to true for single free-text prompts, false for approval or multi-choice prompts).",
        },
        timeoutSeconds: {
          type: "number",
          minimum: 5,
          maximum: 1800,
          description:
            "Total prompt lifetime in seconds before expiry (default 600 = 10 minutes).",
        },
        waitSeconds: {
          type: "number",
          minimum: 1,
          maximum: 1800,
          description:
            "Max seconds this single call blocks before returning status='pending' with promptId for re-attach (default 150s to stay safely under 3-minute MCP transport caps).",
        },
      },
    },
  },
  {
    name: "context_pool",
    description:
      "Workspace-local Shared Worker Context Pool (pipeline/context-pool.json) with mtime+size+SHA-256 freshness validation, secret scanning, and deterministic KV-aligned Context Pack building.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["get", "put", "list", "pack", "invalidate", "prune", "stats"],
          description: "Context pool operation to execute.",
        },
        project: {
          type: "string",
          description: "Project ID or directory path.",
        },
        ide: {
          type: "string",
          enum: [...IDE_SOURCES],
          description: "Source IDE identifier.",
        },
        sessionId: { type: "string", description: "Optional session ID." },
        agentId: { type: "string", description: "Optional agent ID." },
        role: { type: "string", description: "Optional agent role." },
        key: { type: "string", description: "Entry key (for get/put/invalidate)." },
        keys: {
          type: "array",
          items: { type: "string" },
          description: "Filter keys (for pack).",
        },
        kind: {
          type: "string",
          enum: [...CONTEXT_POOL_ENTRY_KINDS],
          description: "Entry kind (for put/list).",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...CONTEXT_POOL_ENTRY_KINDS] },
          description: "Filter kinds (for list/pack).",
        },
        title: { type: "string", description: "Entry title (for put)." },
        summary: { type: "string", description: "Entry markdown summary (for put)." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags list (for put/list/pack).",
        },
        tagMatch: {
          type: "string",
          enum: ["any", "all"],
          description: "Tag matching mode for pack (default any).",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Workspace-relative dependency file paths (for put).",
        },
        sprint: { type: "string", description: "Sprint scope filter/tag." },
        itemId: { type: "string", description: "Board item ID filter/tag." },
        pathPrefix: {
          type: "string",
          description: "POSIX path prefix filter (for list/pack/invalidate).",
        },
        ttlSeconds: {
          type: "number",
          description: "Entry TTL in seconds (60..2592000, default 86400).",
        },
        sourceTokensEstimate: {
          type: "number",
          description: "Optional baseline source tokens for savings calculation (for put).",
        },
        includeStale: {
          type: "boolean",
          description: "Include stale/expired entries in list (default false).",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 250,
          description: "Max entries returned by list (default 50, max 250).",
        },
        maxTokens: {
          type: "number",
          minimum: 256,
          maximum: 65536,
          description: "Token budget for pack (default 4096).",
        },
        trackHit: {
          type: "boolean",
          description: "Record hits and pack build stats on pack (default true).",
        },
        mode: {
          type: "string",
          enum: [...CONTEXT_POOL_INVALIDATE_MODES],
          description: "Invalidation mode (for invalidate).",
        },
      },
      required: ["op"],
    },
  },
  {
    name: "watch_mockup_feedback",
    description:
      "Blockingly watch Agent Studio mockup feedback (CHAT.jsonl messages, FEEDBACK.md edits, and answered ask_human prompts) and return immediately when feedback arrives. Long watches (default 600s, max 1800s) checkpoint cleanly every waitSeconds (default 150s) with status='pending', watchId, and cursor so callers can re-attach without losing events or exceeding 3-minute MCP transport caps.",
    inputSchema: {
      type: "object",
      properties: {
        watchId: {
          type: "string",
          description:
            "Existing watchId returned by a pending checkpoint to resume without creating a new watch.",
        },
        mockupId: {
          type: "string",
          description:
            "Optional mockup ID, relative path, or slug to watch; omit to watch all scoped mockups in the workspace/project.",
        },
        project: { type: "string", description: "Optional project ID filter." },
        workspace: {
          type: "string",
          description: "Optional workspace root path.",
        },
        ide: {
          type: "string",
          enum: [...IDE_SOURCES],
          description: "Optional host IDE identifier.",
        },
        sinceEpochMs: {
          type: "number",
          description:
            "Optional epoch milliseconds baseline for initial FEEDBACK.md delta checks.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque mw_... cursor returned by the previous watch_mockup_feedback checkpoint or event batch.",
        },
        timeoutSeconds: {
          type: "number",
          minimum: 5,
          maximum: 1800,
          description:
            "Total watch lifetime in seconds before expiry (default 600 = 10 minutes, max 1800 = 30 minutes).",
        },
        waitSeconds: {
          type: "number",
          minimum: 1,
          maximum: 1800,
          description:
            "Max seconds this call blocks before returning status='pending' checkpoint (default 150s).",
        },
        autoMarkRead: {
          type: "boolean",
          description:
            "Automatically mark delivered unread CHAT.jsonl human messages as read (default true).",
        },
        agentId: {
          type: "string",
          description:
            "Watcher agent ID for activity attribution and read receipts (default 'mockup-dispatcher').",
        },
        agentLabel: {
          type: "string",
          description:
            "Human-readable watcher label (default 'Mockup Dispatcher').",
        },
        sessionId: { type: "string", description: "Optional session ID." },
      },
    },
  },
  {
    name: "app_get_state",
    description:
      "App-only data bridge returning live multi-agent session snapshot, discovered sessions, and registered board projects.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string" },
        ide: { type: "string" },
        project: { type: "string" },
        workspace: { type: "string" },
        multiOnly: { type: "boolean" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_event_body",
    description:
      "App-only data bridge returning the full untruncated body for a specific session event.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string" },
        event: { type: "string" },
        ide: { type: "string" },
        project: { type: "string" },
        workspace: { type: "string" },
      },
      required: ["session", "event"],
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_session_media",
    description:
      "App-only data bridge returning a bounded data: URI (<= 2 MiB) for a verified session media image.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string" },
        mediaId: { type: "string" },
        ide: { type: "string" },
        project: { type: "string" },
        workspace: { type: "string" },
      },
      required: ["session", "mediaId"],
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_board",
    description:
      "App-only data bridge returning the live Agile Board snapshot, sprint status, QA gate state, and recent testruns.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        sprint: { type: "string" },
        showDone: { type: "boolean" },
        embed: { type: "boolean" },
        ide: { type: "string" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_team",
    description:
      "App-only data bridge returning discovered agent team definitions, skills, and rules for the active workspace.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_doctor",
    description:
      "App-only data bridge returning workspace Doctor diagnostics and telemetry adapter health.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_send_test_event",
    description:
      "App-only diagnostic bridge that injects a synthetic telemetry probe event into the live aggregator.",
    inputSchema: {
      type: "object",
      properties: {
        ide: { type: "string" },
        project: { type: "string" },
        sessionId: { type: "string" },
        summary: { type: "string" },
        _appToken: {
          type: "string",
          description: "Session-scoped MCP App authorization token.",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_answer_prompt",
    description:
      "App-only data bridge submitting a user answer to a pending ask_human prompt.",
    inputSchema: {
      type: "object",
      properties: {
        promptId: { type: "string" },
        answerText: { type: "string" },
        answers: { type: "object" },
        responder: { type: "string" },
        _appToken: {
          type: "string",
          description: "Session-scoped MCP App authorization token.",
        },
      },
      required: ["promptId", "answerText"],
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_cancel_prompt",
    description:
      "App-only data bridge canceling a pending ask_human prompt.",
    inputSchema: {
      type: "object",
      properties: {
        promptId: { type: "string" },
        reason: { type: "string" },
        _appToken: {
          type: "string",
          description: "Session-scoped MCP App authorization token.",
        },
      },
      required: ["promptId"],
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_usage_insights",
    description:
      "App-only data bridge returning cross-session usage insights, trends, role/IDE benchmarks, tool churn, and context/delegation health.",
    inputSchema: {
      type: "object",
      properties: {
        window: {
          type: "string",
          enum: ["24h", "7d", "30d", "all"],
        },
        ide: { type: "string" },
        project: { type: "string" },
        workspace: { type: "string" },
        multiOnly: { type: "boolean" },
        limit: { type: "number", minimum: 1, maximum: 100 },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_workspace_status",
    description:
      "App-only data bridge returning workspace configuration and onboarding status.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_get_context_pool",
    description:
      "App-only read-only data bridge returning live Shared Worker Context Pool snapshot and freshness status.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        includeStale: { type: "boolean" },
        kind: { type: "string", enum: [...CONTEXT_POOL_ENTRY_KINDS] },
        sprint: { type: "string" },
        itemId: { type: "string" },
        q: { type: "string" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_pack_context_pool",
    description:
      "App-only data bridge building a Context Pack preview (trackHit defaults false).",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        keys: { type: "array", items: { type: "string" } },
        kinds: { type: "array", items: { type: "string", enum: [...CONTEXT_POOL_ENTRY_KINDS] } },
        tags: { type: "array", items: { type: "string" } },
        tagMatch: { type: "string", enum: ["any", "all"] },
        sprint: { type: "string" },
        itemId: { type: "string" },
        pathPrefix: { type: "string" },
        maxTokens: { type: "number", minimum: 256, maximum: 65536 },
        trackHit: { type: "boolean" },
      },
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "app_invalidate_context_pool",
    description:
      "App-only data bridge invalidating entries from the Shared Worker Context Pool.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["key", "stale", "all"] },
        key: { type: "string" },
        project: { type: "string" },
        workspace: { type: "string" },
        _appToken: {
          type: "string",
          description: "Session-scoped MCP App authorization token.",
        },
      },
      required: ["mode"],
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
] as const;

function str(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function isAllProjectsArg(val: unknown): boolean {
  if (typeof val !== "string") return false;
  const trimmed = val.trim().toLowerCase();
  return trimmed === "" || trimmed === "*" || trimmed === "all";
}

function resolveProjectArg(
  val: unknown,
  fallback?: string,
): string | undefined {
  if (isAllProjectsArg(val)) return undefined;
  return str(val) ?? fallback;
}

function strArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val.filter((v): v is string => typeof v === "string");
}

function num(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function bool(val: unknown): boolean | undefined {
  return typeof val === "boolean" ? val : undefined;
}

function asIdeTargetHint(val: unknown): IdeTarget | undefined {
  const parsed = IdeTargetSchema.safeParse(val);
  return parsed.success ? parsed.data : undefined;
}

function asIdeSource(val: unknown): IdeSource {
  if (typeof val === "string" && (IDE_SOURCES as readonly string[]).includes(val)) {
    return val as IdeSource;
  }
  return "mcp";
}

function asEventKind(val: unknown, fallback: EventKind): EventKind {
  if (typeof val === "string" && (EVENT_KINDS as readonly string[]).includes(val)) {
    return val as EventKind;
  }
  return fallback;
}

export async function appendProjectTelemetry(
  projectRoot: string,
  event: NormalizedEvent,
): Promise<void> {
  try {
    const validated = NormalizedEventSchema.parse(event);
    const telemetryPath = path.join(
      projectRoot,
      ".agent-studio",
      "telemetry.jsonl",
    );
    await fs.mkdir(path.dirname(telemetryPath), { recursive: true });
    await fs.appendFile(telemetryPath, JSON.stringify(validated) + "\n", "utf8");
  } catch {
    // Telemetry persistence is strictly best-effort and must never fail MCP tool calls.
  }
}

function buildTelemetryEvent(params: {
  project?: ResolvedProject;
  sessionId?: string;
  ide?: IdeSource;
  agentId?: string;
  agentLabel?: string;
  parentAgentId?: string;
  kind: EventKind;
  toolName?: string;
  summary: string;
  payload?: Record<string, unknown>;
}): NormalizedEvent {
  const ts = new Date().toISOString();
  const sessionId = params.sessionId || `mcp-${params.project?.id ?? "default"}`;
  const agentId = params.agentId || "mcp-agent";
  const id = createDeterministicEventId([
    ts,
    sessionId,
    agentId,
    params.kind,
    params.toolName,
    params.summary,
  ]);

  return NormalizedEventSchema.parse({
    id,
    ts,
    ide: params.ide ?? "mcp",
    sessionId,
    workspacePath: params.project?.root,
    projectId: params.project?.id,
    agentId,
    agentLabel: params.agentLabel,
    parentAgentId: params.parentAgentId,
    kind: params.kind,
    toolName: params.toolName,
    summary: params.summary,
    payload: params.payload,
  });
}

async function executeProjectsTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const op = str(args.op);
  if (op === "list") {
    const projects = listProjects();
    if (projects.length === 0) {
      return {
        content: [{ type: "text", text: "No projects registered." }],
      };
    }
    const lines = projects.map(
      (p) => `${p.id}: ${p.title} (${p.root}) [board=${p.boardPath}]`,
    );
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  if (op === "register") {
    const root = str(args.root) ?? options.cwd ?? process.cwd();
    const entry = registerProject({
      id: str(args.id),
      title: str(args.title),
      root,
      boardPath: str(args.boardPath),
      setDefault: bool(args.setDefault),
    });
    return {
      content: [
        {
          type: "text",
          text: `registered ${entry.id}: ${entry.title} (${entry.root})`,
        },
      ],
    };
  }

  if (op === "info") {
    const resolved = resolveProject(
      resolveProjectArg(args.project, options.defaultProject),
      options.cwd,
      { allowDefaultFallback: false, requireBoard: false },
    );
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              id: resolved.id,
              title: resolved.title,
              root: resolved.root,
              boardPath: resolved.boardPath,
              teamPath: resolved.teamPath,
              qaGateRequired: resolved.qaGateRequired,
              hasTeamManifest: resolved.teamManifest !== null,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: `Unknown projects op: ${String(args.op)}` }],
  };
}

async function maybeAppendContextAdvisory(params: {
  text: string;
  project?: ResolvedProject;
  sessionId?: string;
  agentId?: string;
  ide?: IdeSource;
  op?: string;
  options: McpServerOptions;
}): Promise<string> {
  if (params.op === "handoff" || params.op === "handoff_pack") {
    return params.text;
  }

  const thresholds = params.project?.teamManifest?.workflow?.contextThresholds;
  const handoffPercent =
    thresholds?.handoffPercent ?? DEFAULT_CONTEXT_THRESHOLDS.handoffPercent;
  const aid = params.agentId?.trim() || "root";

  const evaluateNumbers = (info: {
    contextTokens?: number;
    contextWindow?: number;
    model?: string;
    modelContextWindows?: Record<string, number>;
  } | null | undefined): string | null => {
    if (!info || typeof info.contextTokens !== "number" || info.contextTokens <= 0) {
      return null;
    }
    const model = info.model ?? "unknown";
    const ctxWin =
      info.contextWindow && info.contextWindow > 0
        ? info.contextWindow
        : lookupModelContextWindow(model, info.modelContextWindows) ??
          inferContextWindow(model, params.ide);
    if (ctxWin <= 0) return null;
    const pct = Math.min(100, Math.round((info.contextTokens / ctxWin) * 1000) / 10);
    if (pct < handoffPercent) return null;
    const tokLabel = `${Math.round(info.contextTokens / 1000)}k`;
    const winLabel = formatContextWindowShort(ctxWin);
    const ideCue =
      params.ide === "claude-code"
        ? " (Claude Code flat nesting: compile brief or resume via `claude --agent handoff-dispatcher`; if native `/compact` runs, preserve modified files, verified checks, and next steps.)"
        : params.ide === "copilot-vscode"
          ? " (Copilot: flush to `board` + `context_pool` before silent truncation and resume via top-level `handoff-dispatcher`.)"
          : params.ide === "antigravity"
            ? " (Antigravity: delegate follow-on dispatch/splits to `handoff-dispatcher`.)"
            : "";
    return `${params.text}\n[CONTEXT_ADVISORY] Context at ${Math.round(pct)}% (${tokLabel}/${winLabel}). Pause new exploration and call \`board { op: 'handoff', ... }\` (or \`kind: 'task_split'\`) before reaching Compact (${thresholds?.compactPercent ?? DEFAULT_CONTEXT_THRESHOLDS.compactPercent}%).${ideCue}`;
  };

  // 1. Check in-process aggregator first (0ms)
  const localAgg = params.options.aggregator ?? lazyAggregator;
  if (localAgg && params.sessionId) {
    const cached = localAgg.getCachedAgentUsage(params.sessionId, aid);
    const live = localAgg.pushBus.getAgentContextState(params.sessionId, aid);
    const mergedTokens = Math.max(
      live?.contextTokens ?? 0,
      cached?.contextTokens ?? 0,
    );
    const advisoryText = evaluateNumbers({
      contextTokens: mergedTokens,
      contextWindow: live?.contextWindow ?? cached?.contextWindow,
      model: live?.model ?? cached?.model,
      modelContextWindows: cached?.modelContextWindows,
    });
    if (advisoryText) return advisoryText;
  }

  // 2. Fast <= 80ms HTTP probe to active Studio daemon when enabled
  if (process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1") {
    const port = resolveStudioPort();
    const qs = new URLSearchParams();
    if (params.sessionId) qs.set("session", params.sessionId);
    if (params.project?.id) qs.set("project", params.project.id);
    if (params.project?.root) qs.set("workspace", params.project.root);
    const stateUrl = `http://127.0.0.1:${port}/api/state${qs.toString() ? `?${qs.toString()}` : ""}`;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fetchPromise = fetch(stateUrl, {
        headers: getStudioHttpHeaders(params.options),
        signal: AbortSignal.timeout(70),
      })
        .then(async (resp) => {
          if (!resp.ok) return null;
          return (await resp.json()) as {
            agents?: Array<{
              id?: string;
              isRoot?: boolean;
              model?: string;
              usage?: {
                contextTokens?: number;
                contextWindow?: number;
                model?: string;
              };
            }>;
            modelContextWindows?: Record<string, number>;
          };
        })
        .catch(() => null);
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 75);
      });
      const data = await Promise.race([fetchPromise, timeoutPromise]);
      if (data && Array.isArray(data.agents)) {
        const matched =
          data.agents.find((a) => a.id === aid) ??
          data.agents.find((a) => a.isRoot || a.id === "root") ??
          data.agents[0];
        const advisoryText = evaluateNumbers({
          contextTokens: matched?.usage?.contextTokens,
          contextWindow: matched?.usage?.contextWindow,
          model: matched?.usage?.model ?? matched?.model,
          modelContextWindows: data.modelContextWindows,
        });
        if (advisoryText) return advisoryText;
      }
    } catch {
      // Offline or timed out within 80ms budget; return original tool text cleanly.
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  return params.text;
}

async function executeBoardTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const op = str(args.op);
  const project = resolveProject(
    resolveProjectArg(args.project, options.defaultProject),
    options.cwd,
    { allowDefaultFallback: false, requireBoard: true },
  );
  const ctx = { project };
  const actor = str(args.actor) ?? "orchestrator";
  const ide = asIdeSource(str(args.ide) ?? options.clientIde);
  const sessionId = str(args.sessionId) ?? options.sessionId;
  const itemId = str(args.itemId) ?? str(args.id);

  let text: string;
  let isMutation = false;
  let eventPayload: Record<string, unknown> = { tool: "board", op, actor };

  switch (op) {
    case "status": {
      const res = await boardStatus(ctx, {
        sprint: str(args.sprint),
        showDone: bool(args.showDone),
      });
      text = res.text;
      break;
    }
    case "next": {
      const res = await boardNext(ctx, {
        role: str(args.role),
        limit: num(args.limit),
      });
      text = res.text;
      break;
    }
    case "show": {
      if (!itemId) throw new Error("board show requires itemId");
      const res = await boardShow(ctx, { itemId });
      text = res.text;
      eventPayload = { ...eventPayload, itemId };
      break;
    }
    case "add": {
      const type = str(args.type) as BoardItemType | undefined;
      const title = str(args.title);
      const role = str(args.role);
      if (!type || !(BOARD_ITEM_TYPES as readonly string[]).includes(type)) {
        throw new Error(`board add requires type in ${BOARD_ITEM_TYPES.join(", ")}`);
      }
      if (!title) throw new Error("board add requires title");
      if (!role) throw new Error("board add requires role");
      const res = await boardAdd(ctx, {
        type,
        title,
        role,
        sprint: str(args.sprint),
        ac: strArray(args.ac),
        deps: strArray(args.deps),
        severity: str(args.severity) as BugSeverity | undefined,
        points: num(args.points),
        actor,
        foundIn: str(args.foundIn),
        repro: str(args.repro),
        suite: str(args.suite),
        requiredCheckpoints: strArray(args.requiredCheckpoints),
        feature: str(args.feature),
        featureTitle: str(args.featureTitle),
        featureColor: str(args.featureColor)
          ? FeatureColorSchema.parse(str(args.featureColor))
          : undefined,
        featureSummary: str(args.featureSummary),
        parentId: str(args.parentId),
        sessionId,
        ide,
      });
      text = res.text;
      isMutation = true;
      eventPayload = {
        ...eventPayload,
        itemId: res.data.id,
        type: res.data.type,
        state: res.data.state,
        role: res.data.role,
        ...(res.data.feature ? { feature: res.data.feature } : {}),
        ...(res.data.parent_id ? { parentId: res.data.parent_id } : {}),
      };
      break;
    }
    case "link": {
      if (!itemId) throw new Error("board link requires itemId");
      const res = await boardLink(ctx, {
        itemId,
        parentId: str(args.parentId) ?? null,
        actor,
        sessionId,
        ide,
      });
      text = res.text;
      isMutation = true;
      eventPayload = {
        ...eventPayload,
        itemId: res.data.id,
        parentId: res.data.parent_id ?? null,
      };
      break;
    }
    case "move": {
      if (!itemId) throw new Error("board move requires itemId");
      const state = str(args.state) as BoardState | undefined;
      if (!state || !(BOARD_STATES as readonly string[]).includes(state)) {
        throw new Error(`board move requires state in ${BOARD_STATES.join(", ")}`);
      }
      const res = await boardMove(ctx, {
        itemId,
        state,
        actor,
        note: str(args.note) ?? str(args.text),
        evidence: str(args.evidence),
        build: str(args.build),
        resolution: str(args.resolution) as BugResolution | undefined,
        overrideReason: str(args.overrideReason),
        sessionId,
        ide,
      });
      text = res.text;
      isMutation = true;
      eventPayload = {
        ...eventPayload,
        itemId: res.data.item.id,
        state: res.data.item.state,
        qaGate: res.data.qaGate,
        coveringTestrun: res.data.coveringTestrun,
      };
      break;
    }
    case "note": {
      if (!itemId) throw new Error("board note requires itemId");
      const noteText = str(args.text) ?? str(args.note);
      if (!noteText) throw new Error("board note requires text or note");
      const res = await boardNote(ctx, {
        itemId,
        actor,
        text: noteText,
        evidence: str(args.evidence),
        sessionId,
        ide,
      });
      text = res.text;
      isMutation = true;
      eventPayload = { ...eventPayload, itemId };
      break;
    }
    case "owner": {
      if (!itemId) throw new Error("board owner requires itemId");
      const owner = str(args.owner);
      if (!owner) throw new Error("board owner requires owner");
      const res = await boardOwner(ctx, { itemId, owner, actor, sessionId, ide });
      text = res.text;
      isMutation = true;
      eventPayload = { ...eventPayload, itemId, owner };
      break;
    }
    case "handoff": {
      if (!itemId) throw new Error("board handoff requires itemId");
      const rawKind = str(args.kind);
      const kind =
        rawKind === "fresh_context" || rawKind === "task_split"
          ? rawKind
          : undefined;
      if (!kind) {
        throw new Error('board handoff requires kind: "fresh_context" | "task_split"');
      }
      const summary = str(args.summary);
      const continuationBrief = str(args.continuationBrief);
      if (!summary) throw new Error("board handoff requires summary");
      if (!continuationBrief) {
        throw new Error("board handoff requires continuationBrief");
      }
      const splitProposals = Array.isArray(args.splitProposals)
        ? args.splitProposals.map((p) => SplitProposalSchema.parse(p))
        : undefined;
      const contextPercent = num(args.contextPercent);
      const evidenceFallback = Array.isArray(args.evidence)
        ? strArray(args.evidence)
        : str(args.evidence)
          ? [str(args.evidence)!]
          : undefined;
      const rawTier = str(args.recommendedTier);
      const recommendedTier: HandoffRecommendedTier | undefined = rawTier
        ? HandoffRecommendedTierSchema.parse(rawTier)
        : undefined;
      const res = await boardHandoff(ctx, {
        itemId,
        kind,
        actor,
        targetRole: str(args.targetRole),
        recommendedTier,
        rerouteReason: str(args.rerouteReason),
        compactFocus: str(args.compactFocus),
        objective: str(args.objective),
        summary,
        evidence: strArray(args.evidenceItems) ?? evidenceFallback,
        decisions: strArray(args.decisions),
        assumptions: strArray(args.assumptions),
        unresolvedIssues: strArray(args.unresolvedIssues),
        modifiedFiles: strArray(args.modifiedFiles),
        verifiedChecks: strArray(args.verifiedChecks),
        remainingWork: strArray(args.remainingWork),
        continuationBrief,
        splitProposals,
        contextPercent,
        contextTokens: num(args.contextTokens),
        contextWindow: num(args.contextWindow),
        sessionId,
        ide,
        agentId: str(args.agentId),
        keepOwner: bool(args.keepOwner),
      });
      text = res.text;
      isMutation = true;
      eventPayload = {
        ...eventPayload,
        itemId: res.data.id,
        handoffKind: kind,
        ...(contextPercent !== undefined ? { contextPercent } : {}),
      };
      break;
    }
    case "handoff_pack": {
      const res = await boardHandoffPack(ctx, {
        itemId,
        sprint: str(args.sprint),
        ide: ide !== "mcp" && ide !== "unknown" ? ide : undefined,
        maxTokens: num(args.maxTokens),
        includeContextPool:
          typeof args.includeContextPool === "boolean"
            ? args.includeContextPool
            : true,
        trackHit: false,
      });
      text = res.text;
      eventPayload = {
        ...eventPayload,
        mode: res.data.mode,
        ...(res.data.mode === "item"
          ? {
              itemId: res.data.item.id,
              targetRole: res.data.targetRole,
              recommendedTier: res.data.recommendedTier,
              contextPoolEntries: res.data.contextPoolEntries,
            }
          : { pendingCount: res.data.pending.length }),
      };
      break;
    }
    case "split": {
      if (!itemId) throw new Error("board split requires itemId");
      const subtasks = Array.isArray(args.subtasks)
        ? args.subtasks.map((p) => SplitProposalSchema.parse(p))
        : undefined;
      const blockParent =
        typeof args.blockParent === "boolean" ? args.blockParent : true;
      const res = await boardSplit(ctx, {
        itemId,
        actor,
        subtasks,
        blockParent,
        sessionId,
        ide,
      });
      text = res.text;
      isMutation = true;
      eventPayload = {
        ...eventPayload,
        itemId: res.data.parent.id,
        childIds: res.data.children.map((c) => c.id),
      };
      break;
    }
    case "plan": {
      const sprint = str(args.sprint);
      if (!sprint) throw new Error("board plan requires sprint");
      const res = await boardPlan(ctx, { sprint, goal: str(args.goal) });
      text = res.text;
      isMutation = true;
      eventPayload = { ...eventPayload, sprint };
      break;
    }
    case "gate": {
      const res = await boardGate(ctx);
      text = res.text;
      eventPayload = { ...eventPayload, passed: res.data.passed };
      break;
    }
    case "report": {
      const res = await boardReport(ctx, {
        sprint: str(args.sprint),
        writeFile: bool(args.writeFile),
      });
      text = res.text;
      eventPayload = { ...eventPayload, sprint: res.data.sprint };
      break;
    }
    case "critical_path": {
      const res = await boardCriticalPath(ctx, {
        sprint: str(args.sprint),
        includeDone: bool(args.includeDone),
        bottleneckThreshold: num(args.bottleneckThreshold),
      });
      text = `${res.text}\n\n\`\`\`json\n${JSON.stringify(res.data, null, 2)}\n\`\`\``;
      eventPayload = {
        ...eventPayload,
        sprint: res.data.sprint,
        hasCycle: res.data.hasCycle,
        criticalRemainingPoints: res.data.criticalRemainingPoints,
      };
      break;
    }
    case "feature": {
      const actionRaw = str(args.action) ?? "list";
      const validActions: readonly BoardFeatureAction[] = [
        "list",
        "create",
        "update",
        "assign",
        "unassign",
        "archive",
      ];
      if (!(validActions as readonly string[]).includes(actionRaw)) {
        throw new Error(
          `board feature requires action in ${validActions.join(", ")}`,
        );
      }
      const action = actionRaw as BoardFeatureAction;
      const colorRaw = str(args.color) ?? str(args.featureColor);
      const statusRaw = str(args.status);
      const res = await boardFeature(ctx, {
        action,
        feature: str(args.feature),
        title: str(args.title) ?? str(args.featureTitle),
        color: colorRaw ? FeatureColorSchema.parse(colorRaw) : undefined,
        summary: str(args.summary) ?? str(args.featureSummary),
        status: statusRaw ? FeatureStatusSchema.parse(statusRaw) : undefined,
        itemId,
        itemIds: strArray(args.itemIds),
        actor,
        sessionId,
        ide,
      });
      text = res.text;
      isMutation = action !== "list";
      eventPayload = {
        ...eventPayload,
        action,
        ...(str(args.feature) ? { feature: str(args.feature) } : {}),
      };
      break;
    }
    default:
      throw new Error(`Unknown board op: ${String(args.op)}`);
  }

  const event = buildTelemetryEvent({
    project,
    sessionId,
    ide,
    agentId: actor,
    kind: isMutation ? "board_mutation" : "tool_end",
    toolName: "board",
    summary: `board.${op}: ${text.split("\n")[0] ?? ""}`,
    payload: eventPayload,
  });
  await appendProjectTelemetry(project.root, event);

  const finalText = await maybeAppendContextAdvisory({
    text,
    project,
    sessionId,
    agentId: str(args.agentId) ?? actor,
    ide,
    op,
    options,
  });

  return { content: [{ type: "text", text: finalText }] };
}

async function executeTestrunTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const op = str(args.op);
  const project = resolveProject(
    resolveProjectArg(args.project, options.defaultProject),
    options.cwd,
    { allowDefaultFallback: false, requireBoard: true },
  );
  const ctx = { project };
  const actor = str(args.actor) ?? "qa";
  const ide = asIdeSource(args.ide);
  const sessionId = str(args.sessionId) ?? options.sessionId;

  let text: string;
  let isMutation = false;
  let eventPayload: Record<string, unknown> = { tool: "testrun", op, actor };

  switch (op) {
    case "start": {
      const suite = str(args.suite);
      if (!suite) throw new Error("testrun start requires suite");
      const res = await testrunStart(ctx, {
        suite,
        build: str(args.build),
        actor,
        items: strArray(args.items),
      });
      text = res.text;
      isMutation = true;
      eventPayload = { ...eventPayload, runId: res.data.id, suite };
      break;
    }
    case "record": {
      const runId = str(args.runId);
      const checkpoint = str(args.checkpoint);
      const result = str(args.result);
      if (!runId || !checkpoint) {
        throw new Error("testrun record requires runId and checkpoint");
      }
      if (result !== "pass" && result !== "fail" && result !== "skip") {
        throw new Error("testrun record requires result: pass | fail | skip");
      }
      const res = await testrunRecord(ctx, {
        runId,
        checkpoint,
        result,
        note: str(args.note),
        bug: str(args.bug),
      });
      text = res.text;
      isMutation = true;
      eventPayload = { ...eventPayload, runId, checkpoint, result };
      break;
    }
    case "step": {
      const runId = str(args.runId);
      const checkpoint = str(args.checkpoint);
      const stepIndex = num(args.stepIndex);
      const result = str(args.result);
      if (!runId || !checkpoint || stepIndex === undefined) {
        throw new Error("testrun step requires runId, checkpoint, and stepIndex");
      }
      if (result !== "pass" && result !== "fail" && result !== "skip") {
        throw new Error("testrun step requires result: pass | fail | skip");
      }
      const res = await testrunStep(ctx, {
        runId,
        checkpoint,
        stepIndex,
        result,
        note: str(args.note),
      });
      text = res.text;
      isMutation = true;
      eventPayload = { ...eventPayload, runId, checkpoint, stepIndex, result };
      break;
    }
    case "close": {
      const runId = str(args.runId);
      if (!runId) throw new Error("testrun close requires runId");
      const res = await testrunClose(ctx, { runId });
      text = res.text;
      isMutation = true;
      eventPayload = {
        ...eventPayload,
        runId,
        status: res.data.testrun.status,
      };
      break;
    }
    case "list": {
      const statusRaw = str(args.status);
      const statusFilter =
        statusRaw === "running" ||
        statusRaw === "passed" ||
        statusRaw === "failed"
          ? statusRaw
          : undefined;
      const res = await testrunList(ctx, {
        limit: num(args.limit),
        suite: str(args.suite),
        status: statusFilter,
      });
      text = res.text;
      break;
    }
    default:
      throw new Error(`Unknown testrun op: ${String(args.op)}`);
  }

  const event = buildTelemetryEvent({
    project,
    sessionId,
    ide,
    agentId: actor,
    kind: isMutation ? "board_mutation" : "tool_end",
    toolName: "testrun",
    summary: `testrun.${op}: ${text.split("\n")[0] ?? ""}`,
    payload: eventPayload,
  });
  await appendProjectTelemetry(project.root, event);

  const finalText = await maybeAppendContextAdvisory({
    text,
    project,
    sessionId,
    agentId: str(args.agentId) ?? actor,
    ide,
    op,
    options,
  });

  return { content: [{ type: "text", text: finalText }] };
}

function formatBreakdownMarkdown(result: {
  scope: {
    window: string;
    sessionCount: number;
    sessionIds: string[];
    agentId?: string;
  };
  summary: {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    usageSource: string;
  };
  breakdown: {
    composition: {
      uncachedInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      nonReasoningOutputTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      freshTokens: number;
      cacheHitRate: number;
      effectiveMultiplier: number;
    };
    byCategory: Array<{
      label: string;
      totalTokens: number;
      sharePercent: number;
      credits: number;
      costUsd: number;
    }>;
    byAgent: Array<{
      agentId: string;
      label: string;
      model: string;
      tier: string;
      totalTokens: number;
      credits: number;
      costUsd: number;
    }>;
    insights: Array<{
      severity: string;
      title: string;
      recommendation: string;
    }>;
    totals: {
      costUsd: number;
      costSource: string;
      credits: number;
      premiumRequests?: number;
      turns: number;
    };
  };
}): string {
  const { scope, breakdown } = result;
  const c = breakdown.composition;
  const t = breakdown.totals;
  const lines: string[] = [
    `## Token & Credit Breakdown (${scope.window}, ${scope.sessionCount} session${scope.sessionCount === 1 ? "" : "s"}${scope.agentId ? `, agent: ${scope.agentId}` : ""})`,
    "",
    `- **Total Tokens:** ${c.totalTokens.toLocaleString()} (${c.freshTokens.toLocaleString()} fresh, ${c.effectiveMultiplier}x context multiplier)`,
    `- **Composition:** ${c.uncachedInputTokens.toLocaleString()} uncached in | ${c.cacheReadTokens.toLocaleString()} cache read | ${c.cacheWriteTokens.toLocaleString()} cache write | ${c.nonReasoningOutputTokens.toLocaleString()} output | ${c.reasoningTokens.toLocaleString()} reasoning (${c.cacheHitRate}% cache hit rate)`,
    `- **Cost & Credits:** $${t.costUsd.toFixed(4)} USD (${t.costSource}) · **${t.credits.toFixed(1)} compute credits**${t.premiumRequests !== undefined ? ` · ${t.premiumRequests} Copilot premium requests` : ""} · ${t.turns} turns`,
  ];

  if (breakdown.byCategory.length > 0) {
    lines.push("", "### Top Work Categories");
    for (const cat of breakdown.byCategory.slice(0, 5)) {
      lines.push(
        `- **${cat.label}:** ${cat.totalTokens.toLocaleString()} tok (${cat.sharePercent}%) · ${cat.credits.toFixed(1)} cr ($${cat.costUsd.toFixed(4)})`,
      );
    }
  }

  if (breakdown.byAgent.length > 0) {
    lines.push("", "### Agents");
    for (const ag of breakdown.byAgent.slice(0, 6)) {
      lines.push(
        `- **${ag.label}** (\`${ag.agentId}\`, ${ag.model} [${ag.tier}]): ${ag.totalTokens.toLocaleString()} tok · ${ag.credits.toFixed(1)} cr`,
      );
    }
  }

  if (breakdown.insights.length > 0) {
    lines.push("", "### Efficiency Insights");
    for (const ins of breakdown.insights) {
      lines.push(`- [${ins.severity}] **${ins.title}:** ${ins.recommendation}`);
    }
  }

  return lines.join("\n");
}

const MAX_TELEMETRY_MD_CHARS = 7_000;

function capTelemetryMarkdown(lines: string[]): string {
  const joined = lines.join("\n");
  if (joined.length <= MAX_TELEMETRY_MD_CHARS) return joined;
  return `${joined.slice(0, MAX_TELEMETRY_MD_CHARS - 20).trimEnd()}\n\n…(truncated)`;
}

function formatUsageInsightsMarkdown(report: UsageInsightsResponse): string {
  const { scope, summary, contextHealth, delegation } = report;
  const lines: string[] = [
    `## Usage Insights (${scope.window}, ${scope.sessionCount}${scope.truncated ? `/${scope.totalMatchingSessions}` : ""} session${scope.sessionCount === 1 ? "" : "s"})`,
    "",
    `- **Tokens & Cache:** ${summary.totalTokens.toLocaleString()} total (${summary.freshTokens.toLocaleString()} fresh) · ${summary.cacheHitRate}% cache hit · saved **$${summary.estimatedCacheSavingsUsd.toFixed(4)}** (${summary.estimatedCacheSavingsCredits.toFixed(1)} cr)${summary.estimatedPotentialSavingsUsd > 0 ? ` · missed potential $${summary.estimatedPotentialSavingsUsd.toFixed(4)}` : ""}`,
    `- **Spend & Activity:** $${summary.totalCostUsd.toFixed(4)} USD (${summary.costSource}) · **${summary.totalCredits.toFixed(1)} cr** (${summary.avgCreditsPerSession.toFixed(1)} cr/sess) · ${summary.totalTurns} turns · ${summary.totalToolCalls} tool calls (${summary.toolErrorRate}% error rate)`,
    `- **Context & Delegation:** ${contextHealth.smartZoneAdherencePercent}% Smart Zone (<=40%) · ${contextHealth.handoffsRecorded} handoffs · ${contextHealth.unhandledDriftSessions} unhandled drift sessions · ${delegation.multiAgentSessionCount} multi-agent (${delegation.orchestrationSharePercent}% orch share, ${delegation.trivialSubagentSpawns}/${delegation.totalSubagentSpawns} trivial spawns)`,
  ];

  if (report.insights.length > 0) {
    lines.push("", "### Top Efficiency Insights");
    for (const ins of report.insights.slice(0, 6)) {
      lines.push(
        `- [${ins.severity}] **${ins.title}** (\`${ins.ruleId}\`, ${ins.sessionCount} sess): ${ins.recommendation}`,
      );
    }
  }

  if (report.byRole.length > 0) {
    lines.push("", "### Top Roles");
    for (const r of report.byRole.slice(0, 5)) {
      const cfg = r.configuredTier ? ` vs cfg:${r.configuredTier}` : "";
      lines.push(
        `- **${r.agentKey}** [${r.observedTiers.join(",")}${cfg}]: ${r.totalTokens.toLocaleString()} tok · ${r.credits.toFixed(1)} cr · ${r.avgPeakContextPercent}% avg peak ctx · ${r.errorRate}% err`,
      );
    }
  }

  if (report.toolChurn.length > 0) {
    const churning = report.toolChurn
      .filter((t) => t.twoStrikeViolations > 0 || t.repeatBurstCount > 0 || t.errors > 0)
      .slice(0, 5);
    if (churning.length > 0) {
      lines.push("", "### Top Tool Churn");
      for (const tc of churning) {
        lines.push(
          `- \`${tc.toolName}\`: ${tc.calls} calls · ${tc.errors} errs (${tc.errorRate}%) · ${tc.repeatBurstCount} bursts · ${tc.twoStrikeViolations} 2-strike violations`,
        );
      }
    }
  }

  return capTelemetryMarkdown(lines);
}

function formatDeltaPct(val: number | null): string {
  if (val === null) return "n/a";
  return `${val >= 0 ? "+" : ""}${val}%`;
}

function formatDeltaPts(val: number): string {
  return `${val >= 0 ? "+" : ""}${val} pts`;
}

function formatRetrospectiveMarkdown(packet: SessionRetrospectivePacket): string {
  const { session, baseline, deltas } = packet;
  const lines: string[] = [
    `## Session Retrospective: \`${session.sessionId}\` (${session.ide})`,
    "",
    `- **Session:** ${session.totalTokens.toLocaleString()} tok (${session.freshTokens.toLocaleString()} fresh) · **${session.credits.toFixed(1)} cr** ($${session.costUsd.toFixed(4)}) · ${session.cacheHitRate}% cache hit · ${session.peakContextPercent}% peak ctx · ${session.toolCalls} calls (${session.toolErrors} errs)`,
    `- **Baseline (${baseline.window}, ${baseline.sessionCount} peers):** avg ${baseline.avgCredits.toFixed(1)} cr (${formatDeltaPct(deltas.creditsDeltaPercent)}) · ${baseline.avgCacheHitRate}% cache (${formatDeltaPts(deltas.cacheHitDeltaPoints)}) · ${baseline.avgTokensPerTurn} tok/turn (${formatDeltaPct(deltas.tokensPerTurnDeltaPercent)}) · ${baseline.avgToolErrorRate}% err (${formatDeltaPts(deltas.toolErrorDeltaPoints)})`,
  ];

  if (packet.sessionInsights.length > 0) {
    lines.push("", "### Session Findings");
    for (const ins of packet.sessionInsights.slice(0, 5)) {
      lines.push(
        `- [${ins.severity}] **${ins.title}** (\`${ins.ruleId}\`): ${ins.detail} Target: \`${ins.suggestedTarget ?? ".agent-team/"}\``,
      );
    }
  }

  if (packet.roleComparison.length > 0) {
    lines.push("", "### Role Comparison (Top 5)");
    for (const rc of packet.roleComparison.slice(0, 5)) {
      const mismatchTag = rc.tierMismatch
        ? ` **MISMATCH (cfg: ${rc.configuredTier})**`
        : rc.configuredTier
          ? ` (cfg: ${rc.configuredTier})`
          : "";
      lines.push(
        `- **${rc.role}** (\`${rc.agentId}\`): ${rc.model} [${rc.observedTier}]${mismatchTag} · ${rc.credits.toFixed(1)} cr · ${rc.peakContextPercent}% ctx · ${rc.errorCount}/${rc.toolCalls} err`,
      );
    }
  }

  if (packet.topToolChurn.length > 0) {
    lines.push("", "### Top Tool Churn (Top 5)");
    for (const tc of packet.topToolChurn.slice(0, 5)) {
      lines.push(
        `- \`${tc.toolName}\`: ${tc.calls} calls · ${tc.errors} errs · ${tc.repeatBurstCount} bursts · ${tc.twoStrikeViolations} 2-strike`,
      );
    }
  }

  if (packet.priorRetrospectives.length > 0) {
    lines.push("", "### Prior Retrospectives (Latest 3)");
    for (const pr of packet.priorRetrospectives.slice(0, 3)) {
      lines.push(
        `- **${pr.date}** (\`${pr.fileName}\`): ${wrapUntrustedWorkspaceData("retrospective", pr.summaryLine)}`,
      );
    }
  }

  return capTelemetryMarkdown(lines);
}

async function executeTelemetryTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const op = str(args.op);
  if (op === "breakdown") {
    const rawWindow = str(args.window) ?? "session";
    if (
      rawWindow !== "session" &&
      rawWindow !== "24h" &&
      rawWindow !== "7d" &&
      rawWindow !== "all"
    ) {
      throw new Error(
        `Invalid window "${rawWindow}". Expected session, 24h, 7d, or all.`,
      );
    }
    const workspaceFilter = str(args.workspace);
    const projectFilter = resolveProjectArg(
      args.project,
      !workspaceFilter ? options.defaultProject : undefined,
    );
    const ideFilter = str(args.ide);
    const sessionFilter = str(args.sessionId);
    const agentFilter = str(args.agentId);
    const multiOnly =
      typeof args.multiOnly === "boolean" ? args.multiOnly : undefined;

    const aggregator = options.aggregator ?? getMcpAggregator();
    const result = await aggregator.getUsageBreakdown({
      ide: ideFilter,
      project: projectFilter,
      workspace: workspaceFilter,
      sessionId: sessionFilter,
      agentId: agentFilter,
      window: rawWindow,
      multiOnly,
    });
    const structuredContent: Record<string, unknown> = {
      ok: true,
      ...result,
    };
    return {
      content: [{ type: "text", text: formatBreakdownMarkdown(result) }],
      structuredContent,
    };
  }

  if (op === "insights") {
    const rawWindow = str(args.window) ?? "7d";
    if (!(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(rawWindow)) {
      throw new Error(
        `Invalid window "${rawWindow}". Expected 24h, 7d, 30d, or all.`,
      );
    }
    const workspaceFilter = str(args.workspace);
    const projectFilter = resolveProjectArg(
      args.project,
      !workspaceFilter ? options.defaultProject : undefined,
    );
    const ideFilter = str(args.ide);
    const multiOnly =
      typeof args.multiOnly === "boolean" ? args.multiOnly : undefined;
    const rawLimit = num(args.limit);
    const limit =
      rawLimit !== undefined
        ? Math.max(1, Math.min(MAX_INSIGHTS_SESSIONS, Math.round(rawLimit)))
        : DEFAULT_INSIGHTS_LIMIT;

    const aggregator = options.aggregator ?? getMcpAggregator();
    const report = await aggregator.getUsageInsights({
      ide: ideFilter,
      project: projectFilter,
      workspace: workspaceFilter,
      window: rawWindow as UsageInsightsWindow,
      multiOnly,
      limit,
    });
    return {
      content: [{ type: "text", text: formatUsageInsightsMarkdown(report) }],
      structuredContent: report as unknown as Record<string, unknown>,
    };
  }

  if (op === "retrospective") {
    const rawBaselineWindow =
      str(args.baselineWindow) ?? str(args.window) ?? "7d";
    if (
      !(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(
        rawBaselineWindow,
      )
    ) {
      throw new Error(
        `Invalid baselineWindow "${rawBaselineWindow}". Expected 24h, 7d, 30d, or all.`,
      );
    }
    const workspaceFilter = str(args.workspace);
    const projectFilter = resolveProjectArg(
      args.project,
      !workspaceFilter ? options.defaultProject : undefined,
    );
    const ideFilter = str(args.ide);
    const sessionFilter = str(args.sessionId);

    const aggregator = options.aggregator ?? getMcpAggregator();
    const packet = await aggregator.getSessionRetrospective({
      ide: ideFilter,
      project: projectFilter,
      workspace: workspaceFilter,
      sessionId: sessionFilter,
      baselineWindow: rawBaselineWindow as UsageInsightsWindow,
    });
    if (!packet.ok || !("session" in packet)) {
      const errMsg =
        "error" in packet ? packet.error : "Unable to build retrospective";
      return {
        isError: true,
        content: [{ type: "text", text: errMsg }],
        structuredContent: packet as unknown as Record<string, unknown>,
      };
    }
    return {
      content: [{ type: "text", text: formatRetrospectiveMarkdown(packet) }],
      structuredContent: packet as unknown as Record<string, unknown>,
    };
  }

  const summary = str(args.summary);
  if (!summary) {
    throw new Error("telemetry requires non-empty summary");
  }

  let project: ResolvedProject | undefined;
  try {
    project = resolveProject(
      resolveProjectArg(args.project, options.defaultProject),
      options.cwd,
    );
  } catch {
    project = undefined;
  }

  const ide = asIdeSource(args.ide);
  const sessionId = str(args.sessionId) ?? options.sessionId;
  const agentId = str(args.agentId) ?? "orchestrator";
  const targetAgentId = str(args.targetAgentId);
  const basePayload =
    args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
      ? (args.payload as Record<string, unknown>)
      : {};

  let kind: EventKind;
  let payload: Record<string, unknown>;

  if (op === "handoff") {
    kind = "message";
    payload = {
      ...basePayload,
      type: "handoff",
      from: agentId,
      to: targetAgentId ?? "unknown",
    };
  } else if (op === "emit") {
    kind = asEventKind(args.kind, "message");
    payload = basePayload;
  } else {
    throw new Error(`Unknown telemetry op: ${String(args.op)}`);
  }

  const event = buildTelemetryEvent({
    project,
    sessionId,
    ide,
    agentId,
    agentLabel: str(args.agentLabel),
    parentAgentId: str(args.parentAgentId),
    kind,
    toolName: str(args.toolName) ?? "telemetry",
    summary,
    payload,
  });

  const targetRoot = project?.root ?? options.cwd ?? process.cwd();
  await appendProjectTelemetry(targetRoot, event);

  const finalText = await maybeAppendContextAdvisory({
    text: `emitted ${event.kind} (${event.id}): ${event.summary}`,
    project,
    sessionId,
    agentId,
    ide,
    op,
    options,
  });

  return {
    content: [
      {
        type: "text",
        text: finalText,
      },
    ],
  };
}

let lazyAggregator: TelemetryAggregator | null = null;

function getMcpAggregator(): TelemetryAggregator {
  if (!lazyAggregator) {
    lazyAggregator = new TelemetryAggregator();
  }
  return lazyAggregator;
}

export function injectAppTokenMeta(html: string, appToken: string): string {
  const metaTag = `<meta name="as-app-token" content="${appToken}">`;
  const headOpenMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headOpenMatch) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    return `${html.slice(0, insertAt)}\n  ${metaTag}${html.slice(insertAt)}`;
  }
  const headCloseMatch = /<\/head>/i.exec(html);
  if (headCloseMatch) {
    return `${html.slice(0, headCloseMatch.index)}  ${metaTag}\n${html.slice(headCloseMatch.index)}`;
  }
  return `${metaTag}\n${html}`;
}

async function readMcpAppHtml(): Promise<string> {
  const candidates: Array<{ path: string; explicitEnv: boolean }> = [];
  const envHtml = process.env.AGENT_STUDIO_APP_HTML?.trim();
  if (envHtml) {
    if (envHtml.includes("\u0000") || !/\.html?$/i.test(envHtml)) {
      throw new Error(
        "AGENT_STUDIO_APP_HTML must point to a regular .html file.",
      );
    }
    candidates.push({ path: path.resolve(envHtml), explicitEnv: true });
  }
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of [
    path.join(thisDir, "app.html"),
    path.resolve(thisDir, "../../dist/mcp-app/app.html"),
    path.resolve(thisDir, "../../../dist/mcp-app/app.html"),
  ]) {
    candidates.push({ path: rel, explicitEnv: false });
  }

  let html = FALLBACK_MCP_APP_HTML;
  for (const candidate of candidates) {
    let lst: fsSync.Stats;
    try {
      lst = await fs.lstat(candidate.path);
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      ) {
        continue;
      }
      if (candidate.explicitEnv) throw err;
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(
        `Refusing symlink or non-regular MCP App HTML: ${candidate.path}`,
      );
    }
    if (lst.size > MAX_MCP_APP_HTML_BYTES) {
      throw new Error(
        `MCP App HTML exceeds 10 MiB limit (${lst.size} bytes).`,
      );
    }
    html = await fs.readFile(candidate.path, "utf8");
    break;
  }

  const sizeBytes = Buffer.byteLength(html, "utf8");
  if (sizeBytes > MAX_MCP_APP_HTML_BYTES) {
    throw new Error(
      `MCP App HTML exceeds 10 MiB limit (${sizeBytes} bytes).`,
    );
  }
  return html;
}

async function executeOpenStudioTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const rawView = str(args.view);
  const view =
    rawView === "studio" ||
    rawView === "usage" ||
    rawView === "team" ||
    rawView === "board" ||
    rawView === "mockups" ||
    rawView === "doctor"
      ? rawView
      : "studio";
  const allProjectsRequested = isAllProjectsArg(args.project);
  const explicitProjectArg = allProjectsRequested ? undefined : str(args.project);
  const explicitWorkspaceArg = str(args.workspace);
  const hasExplicitScope =
    explicitProjectArg !== undefined || explicitWorkspaceArg !== undefined;

  let resolvedProjectId: string | undefined = allProjectsRequested
    ? undefined
    : explicitProjectArg ??
      (!explicitWorkspaceArg ? options.defaultProject : undefined);
  let resolvedWorkspace: string | undefined = explicitWorkspaceArg;

  if (hasExplicitScope && (!resolvedProjectId || !resolvedWorkspace)) {
    try {
      const proj = resolveProject(
        resolvedProjectId,
        resolvedWorkspace ?? options.cwd,
      );
      resolvedProjectId = resolvedProjectId ?? proj.id;
      resolvedWorkspace = resolvedWorkspace ?? proj.root;
    } catch {
      // Optional — studio opens cleanly even with {} and no workspace
    }
  }

  const session = str(args.session);
  const mockupId = str(args.mockupId);
  const createStub = bool(args.createStub) ?? false;
  const explicitIde = args.ide !== undefined ? asIdeSource(args.ide) : undefined;
  const effectiveIde = explicitIde ?? options.clientIde;
  const effectiveSessionId = session ?? str(args.sessionId) ?? options.sessionId;

  let stubMeta:
    | {
        stubCreated: boolean;
        mockupPath: string;
        isStub: boolean;
      }
    | undefined;
  let effectiveMockupId = mockupId;

  if (createStub && !mockupId) {
    const errText = "open_studio with createStub=true requires a non-empty mockupId.";
    return {
      isError: true,
      content: [{ type: "text", text: errText }],
      structuredContent: { ok: false, error: errText },
    };
  }

  if (createStub && mockupId) {
    if (!resolvedWorkspace) {
      try {
        const proj = resolveProject(
          resolvedProjectId,
          options.cwd,
        );
        resolvedProjectId = resolvedProjectId ?? proj.id;
        resolvedWorkspace = proj.root;
      } catch {
        resolvedWorkspace = options.cwd ?? process.cwd();
      }
    }

    const stubTargetWs = resolvedWorkspace ?? options.cwd ?? process.cwd();
    if (isProtectedWorkspaceRoot(stubTargetWs)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Refusing mockup stub creation in protected workspace root: ${stubTargetWs}`,
          },
        ],
      };
    }
    const realFn =
      typeof fsSync.realpathSync.native === "function"
        ? fsSync.realpathSync.native
        : fsSync.realpathSync;
    let realTargetWs: string;
    try {
      realTargetWs = realFn(path.resolve(stubTargetWs));
    } catch {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Workspace directory does not exist for mockup stub creation: ${stubTargetWs}`,
          },
        ],
      };
    }
    const allowedByCwd = options.cwd
      ? (() => {
          try {
            return pathMatchesRoot(
              realTargetWs,
              realFn(path.resolve(options.cwd)),
            );
          } catch {
            return false;
          }
        })()
      : false;
    const allowedByRegistered = listProjects().some((p) => {
      try {
        return pathMatchesRoot(
          realTargetWs,
          realFn(path.resolve(p.root)),
        );
      } catch {
        return false;
      }
    });
    const teamMarker = path.join(realTargetWs, ".agent-team", "team.yaml");
    const boardMarker = path.join(realTargetWs, "pipeline", "board.json");
    const hasWorkspaceMarker =
      (fsSync.existsSync(teamMarker) &&
        !fsSync.lstatSync(teamMarker).isSymbolicLink()) ||
      (fsSync.existsSync(boardMarker) &&
        !fsSync.lstatSync(boardMarker).isSymbolicLink());
    if (!allowedByCwd && !allowedByRegistered && !hasWorkspaceMarker) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Refusing mockup stub creation outside configured/registered workspace: ${stubTargetWs}`,
          },
        ],
      };
    }

    const verifyStubFileOnDisk = (
      targetWsReal: string,
      relPath: string,
    ): { ok: true; absPath: string } | { ok: false; reason: string } => {
      if (!relPath || relPath.includes("\u0000")) {
        return { ok: false, reason: "empty or invalid mockupPath" };
      }
      const absCandidate = path.resolve(targetWsReal, relPath);
      if (!pathMatchesRoot(absCandidate, targetWsReal)) {
        return { ok: false, reason: "mockupPath escapes workspace root" };
      }
      let lstat: fsSync.Stats;
      try {
        lstat = fsSync.lstatSync(absCandidate);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `file missing on disk (${msg})` };
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return {
          ok: false,
          reason: "target is a symlink or not a regular file",
        };
      }
      if (lstat.size <= 0) {
        return { ok: false, reason: "stub file on disk is empty (0 bytes)" };
      }
      try {
        const realFile = realFn(absCandidate);
        if (!pathMatchesRoot(realFile, targetWsReal)) {
          return { ok: false, reason: "resolved file escapes workspace root" };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `realpath verification failed (${msg})` };
      }
      return { ok: true, absPath: absCandidate };
    };

    const title = str(args.title);
    const summary = str(args.summary);
    const agentId = str(args.agentId);
    const agentLabel = str(args.agentLabel);
    const useHttp =
      process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator;

    let handledByHttp = false;
    if (useHttp) {
      const probe = createCombinedSignal(options.signal, 1500);
      try {
        const res = await fetch(`${getStudioHttpBaseUrl()}/api/mockups/stub`, {
          method: "POST",
          headers: getStudioHttpHeaders(options, {
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({
            ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
            ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
            mockupId,
            ...(title ? { title } : {}),
            ...(summary ? { summary } : {}),
            ...(agentId ? { agentId } : {}),
            ...(agentLabel ? { agentLabel } : {}),
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            ...(effectiveIde ? { ide: effectiveIde } : {}),
          }),
          signal: probe.signal,
        });
        if (res.status === 400 || res.status === 403) {
          const errJson = (await res.json().catch(() => ({}))) as { error?: string };
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: errJson.error ?? `Stub creation rejected (${res.status})`,
              },
            ],
          };
        }
        if (res.ok) {
          const json = (await res.json().catch(() => ({}))) as {
            created?: boolean;
            mockup?: { id?: string; rel_path?: string; is_stub?: boolean };
          };
          const relPath =
            json.mockup?.rel_path ??
            `docs/mockups/${deriveMockupSlug(mockupId)}/mockup.html`;
          if (json.mockup?.id) {
            effectiveMockupId = json.mockup.id;
          }
          stubMeta = {
            stubCreated: Boolean(json.created),
            mockupPath: relPath,
            isStub: Boolean(json.mockup?.is_stub ?? json.created),
          };
          handledByHttp = true;
        }
      } catch {
        // HTTP offline -> fall back to local stub creation
      } finally {
        probe.cleanup();
      }
      if (handledByHttp && stubMeta) {
        const httpDiskCheck = verifyStubFileOnDisk(
          realTargetWs,
          stubMeta.mockupPath,
        );
        if (!httpDiskCheck.ok) {
          // HTTP server may be bound to another workspace or skipped disk write;
          // fall back to local stub creation in realTargetWs.
          handledByHttp = false;
          stubMeta = undefined;
          effectiveMockupId = mockupId;
        }
      }
    }

    if (!handledByHttp) {
      const targetWorkspace = resolvedWorkspace ?? options.cwd ?? process.cwd();
      let mockupsDirs: string[] | undefined;
      try {
        mockupsDirs = loadTeamManifest(targetWorkspace).project.mockupsDirs;
      } catch {
        mockupsDirs = undefined;
      }
      try {
        if (!mockupId.includes("..") && !mockupId.includes("\u0000")) {
          const entries = await scanMockupEntries({
            workspace: targetWorkspace,
          }).catch(() => []);
          const existingEntry = resolveMockupTarget(mockupId, entries, {
            projectId: resolvedProjectId,
            workspacePath: targetWorkspace,
          });
          if (existingEntry) {
            effectiveMockupId = existingEntry.id;
            stubMeta = {
              stubCreated: false,
              mockupPath: existingEntry.rel_path,
              isStub: Boolean(existingEntry.is_stub),
            };
          }
        }
        if (!stubMeta) {
          const stubRes = await createMockupStub(targetWorkspace, {
            slug: mockupId,
            ...(title ? { title } : {}),
            ...(summary ? { summary } : {}),
            mockupsDirs,
          });
          stubMeta = {
            stubCreated: stubRes.created,
            mockupPath: stubRes.relPath,
            isStub: stubRes.isStub,
          };
        }
      } catch (err) {
        if (err instanceof MockupStubError) {
          return {
            isError: true,
            content: [{ type: "text", text: err.message }],
            structuredContent: {
              ok: false,
              error: err.message,
              workspace: resolvedWorkspace ?? realTargetWs,
              mockupId,
            },
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to create mockup stub for "${mockupId}" in ${targetWorkspace}: ${msg}`,
            },
          ],
          structuredContent: {
            ok: false,
            error: `Failed to create mockup stub for "${mockupId}": ${msg}`,
            workspace: resolvedWorkspace ?? realTargetWs,
            mockupId,
          },
        };
      }
    }

    const diskCheck = stubMeta
      ? verifyStubFileOnDisk(realTargetWs, stubMeta.mockupPath)
      : { ok: false as const, reason: "stub metadata was not produced" };
    if (!diskCheck.ok) {
      const errText = `Mockup stub verification failed on disk for "${mockupId}" in ${realTargetWs}: ${diskCheck.reason}`;
      return {
        isError: true,
        content: [{ type: "text", text: errText }],
        structuredContent: {
          ok: false,
          error: errText,
          workspace: resolvedWorkspace ?? realTargetWs,
          mockupId,
        },
      };
    }
  }

  // Optional Studio-hosted Mockup Controls (persisted to <mockupDir>/controls.json)
  let controlsMeta:
    | { controlsApplied: boolean; controlsCleared?: boolean; controlsCount: number }
    | undefined;
  const rawControls = args.controls;
  const clearControls = bool(args.clearControls) ?? false;
  if ((rawControls !== undefined || clearControls) && !effectiveMockupId) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "open_studio with controls or clearControls requires a non-empty mockupId.",
        },
      ],
      structuredContent: {
        ok: false,
        error: "open_studio with controls or clearControls requires a non-empty mockupId.",
      },
    };
  }
  if ((rawControls !== undefined || clearControls) && effectiveMockupId) {
    let parsedControls: MockupControlsConfig | null = null;
    if (!clearControls) {
      const check = MockupControlsConfigSchema.safeParse(rawControls);
      if (!check.success) {
        const msg = check.error.issues
          .map((i) => `${i.path.join(".") || "controls"}: ${i.message}`)
          .join("; ");
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid mockup controls: ${msg}` }],
          structuredContent: { ok: false, error: `Invalid mockup controls: ${msg}` },
        };
      }
      parsedControls = check.data;
    }

    let controlsSavedViaHttp = false;
    try {
      const httpBase = getStudioHttpBaseUrl();
      const ctrlHeaders: Record<string, string> = {
        "Content-Type": "application/json",
      };
      const tok = readRuntimeServerToken(resolveStudioPort())?.token;
      if (tok) ctrlHeaders.Authorization = `Bearer ${tok}`;
      const resp = await fetch(`${httpBase}/api/mockups/controls`, {
        method: "PUT",
        headers: ctrlHeaders,
        body: JSON.stringify({
          mockupId: effectiveMockupId,
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
          ...(clearControls ? { clear: true } : { controls: parsedControls }),
        }),
      });
      if (resp.ok) {
        controlsSavedViaHttp = true;
      }
    } catch {
      // Fall back to direct disk write if HTTP server is offline
    }

    if (!controlsSavedViaHttp) {
      const targetWorkspace = resolvedWorkspace ?? options.cwd ?? process.cwd();
      const entries = await scanMockupEntries({ workspace: targetWorkspace }).catch(
        () => [],
      );
      const targetEntry = resolveMockupTarget(effectiveMockupId, entries, {
        projectId: resolvedProjectId,
        workspacePath: targetWorkspace,
      });
      if (!targetEntry) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot configure controls: mockup "${effectiveMockupId}" was not found. Pass createStub: true or create the mockup file first.`,
            },
          ],
          structuredContent: {
            ok: false,
            error: `Mockup "${effectiveMockupId}" not found for controls configuration.`,
          },
        };
      }
      await writeMockupControls(targetEntry.abs_dir, clearControls ? null : parsedControls);
    }

    controlsMeta = {
      controlsApplied: true,
      ...(clearControls ? { controlsCleared: true } : {}),
      controlsCount: clearControls ? 0 : (parsedControls?.controls.length ?? 0),
    };
  }

  let deepLinkPath: string | undefined;
  if (view === "mockups") {
    const sp = new URLSearchParams();
    sp.set("tab", "mockups");
    if (resolvedProjectId) sp.set("project", resolvedProjectId);
    if (resolvedWorkspace) sp.set("workspace", resolvedWorkspace);
    if (effectiveMockupId) sp.set("mockup", effectiveMockupId);
    if (session) sp.set("session", session);
    deepLinkPath = `/?${sp.toString()}`;
  }

  const deepLinkUrl = deepLinkPath
    ? `${getStudioHttpBaseUrl()}${deepLinkPath}`
    : undefined;

  const structuredContent: Record<string, unknown> = {
    view,
    project: resolvedProjectId ?? null,
    session: session ?? null,
    workspace: resolvedWorkspace ?? null,
    mockupId: effectiveMockupId ?? null,
    ...(deepLinkPath ? { deepLinkPath, url: deepLinkUrl } : {}),
    ...(stubMeta ? stubMeta : {}),
    ...(controlsMeta ? controlsMeta : {}),
    ...(hasExplicitScope ? {} : { embed: false }),
    ide: explicitIde ?? "antigravity",
    version: MCP_SERVER_INFO.version,
  };

  const parts = [`Opened Agent Studio (view=${view}`];
  if (resolvedProjectId) parts.push(`project=${resolvedProjectId}`);
  if (effectiveMockupId) parts.push(`mockup=${effectiveMockupId}`);
  if (session) parts.push(`session=${session}`);
  if (stubMeta) {
    parts.push(`stubCreated=${stubMeta.stubCreated}`);
    parts.push(`mockupPath=${stubMeta.mockupPath}`);
    parts.push(`isStub=${stubMeta.isStub}`);
  }
  if (controlsMeta) {
    parts.push(
      controlsMeta.controlsCleared
        ? "controlsCleared=true"
        : `controlsCount=${controlsMeta.controlsCount}`,
    );
  }
  const summaryText = deepLinkUrl
    ? `${parts.join(", ")}) -> ${deepLinkUrl}`
    : `${parts.join(", ")}).`;

  return {
    content: [{ type: "text", text: summaryText }],
    structuredContent,
  };
}

async function executeAppGetStateTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  aggregator.touchMcpAppClient();
  const ide = str(args.ide);
  const workspace = str(args.workspace);
  const project = resolveProjectArg(
    args.project,
    !workspace ? options.defaultProject : undefined,
  );
  const session = str(args.session);
  const multiOnly = bool(args.multiOnly);

  const payload = await aggregator.getSessionSnapshot(session, {
    ide,
    project,
    workspace,
    multiOnly,
  });

  const snapshot: Record<string, unknown> = { ...payload.snapshot };

  if (process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator) {
    try {
      const qs = new URLSearchParams();
      if (ide) qs.set("ide", ide);
      if (project) qs.set("project", project);
      if (workspace) qs.set("workspace", workspace);
      const res = await fetch(
        `${getStudioHttpBaseUrl()}/api/prompts?${qs.toString()}`,
        {
          headers: getStudioHttpHeaders(options),
          signal: AbortSignal.timeout(80),
        },
      );
      if (res.ok) {
        const data = (await res.json()) as { prompts?: PendingHumanPrompt[] };
        const httpPrompts = Array.isArray(data.prompts) ? data.prompts : [];
        if (httpPrompts.length > 0) {
          const existing = Array.isArray(snapshot.pendingPrompts)
            ? [...(snapshot.pendingPrompts as PendingHumanPrompt[])]
            : [];
          const byId = new Map(existing.map((p) => [p.id, p]));
          const snapSid =
            typeof snapshot.sessionId === "string" ? snapshot.sessionId : "";
          for (const hp of httpPrompts) {
            if (
              !hp.sessionId ||
              !snapSid ||
              hp.sessionId === snapSid ||
              hp.sessionId.startsWith("prompt-")
            ) {
              byId.set(hp.id, hp);
            }
          }
          if (byId.size > 0) {
            const merged = [...byId.values()];
            snapshot.pendingPrompts = merged;
            if (snapshot.status !== "BLOCKED") {
              snapshot.status = "WAITING";
            }
            snapshot.waitingOn = snapshot.waitingOn ?? "user";
            snapshot.waiting_on = snapshot.waiting_on ?? "user";
            snapshot.is_waiting = true;
            if (Array.isArray(payload.snapshot.agents)) {
              const agents = payload.snapshot.agents.map((a) => ({ ...a }));
              const httpIds = new Set(httpPrompts.map((p) => p.id));
              for (const prompt of merged) {
                if (!httpIds.has(prompt.id)) continue;
                const targetAg =
                  agents.find((a) => a.id === prompt.agentId) ??
                  agents.find((a) => a.isRoot);
                if (
                  targetAg &&
                  (!targetAg.pendingPrompt ||
                    targetAg.pendingPrompt.id === prompt.id ||
                    (!targetAg.pendingPrompt.directReply && prompt.directReply))
                ) {
                  targetAg.pendingPrompt = prompt;
                  if (
                    targetAg.status !== "BLOCKED" &&
                    targetAg.status !== "WAITING"
                  ) {
                    targetAg.status = "WAITING";
                    targetAg.state = "waiting";
                  }
                }
              }
              snapshot.agents = agents;
            }
          }
        }
      }
    } catch {
      // HTTP server offline or timed out within 80ms; return local state cleanly.
    }
  }

  let statusRoot = workspace ?? options.cwd ?? process.cwd();
  if (!workspace && project) {
    try {
      statusRoot = resolveProject(project, options.cwd, {
        allowDefaultFallback: true,
        requireBoard: false,
      }).root;
    } catch {
      statusRoot = options.cwd ?? process.cwd();
    }
  }
  const ideHint = asIdeTargetHint(options.clientIde);
  const workspaceStatus = inspectWorkspaceSetup(
    statusRoot,
    ideHint ? { ide: ideHint } : undefined,
  );

  const structuredContent: Record<string, unknown> = {
    ...snapshot,
    sessions: payload.sessions,
    board_projects: payload.boardProjects,
    workspaceStatus,
  };

  return {
    content: [
      {
        type: "text",
        text: `Loaded state for session ${payload.snapshot.sessionId || "none"} (${payload.sessions.length} session(s)).`,
      },
    ],
    structuredContent,
  };
}

async function executeAppGetEventBodyTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const session = str(args.session);
  const eventId = str(args.event);
  if (!session || !eventId) {
    const errPayload: Record<string, unknown> = {
      ok: false,
      error: "Missing session or event query parameter",
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(errPayload) }],
      structuredContent: errPayload,
    };
  }

  const aggregator = options.aggregator ?? getMcpAggregator();
  const entry = await aggregator.getEventBody({
    sessionId: session,
    eventId,
    ide: str(args.ide),
    project: resolveProjectArg(args.project, options.defaultProject),
    workspace: str(args.workspace),
  });

  if (!entry) {
    const errPayload: Record<string, unknown> = {
      ok: false,
      error: "Event body not found",
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(errPayload) }],
      structuredContent: errPayload,
    };
  }

  const payload: Record<string, unknown> = {
    ok: true,
    sessionId: session,
    eventId,
    body: entry.body,
    truncated: entry.truncated,
    byteLength: entry.byteLength,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

async function executeAppGetSessionMediaTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const session = str(args.session);
  const mediaId = str(args.mediaId);
  if (!session || !mediaId || !SESSION_MEDIA_ID_RE.test(mediaId)) {
    const errPayload: Record<string, unknown> = {
      ok: false,
      code: "MEDIA_BAD_REQUEST",
      error: "Missing or invalid session or mediaId parameter",
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(errPayload) }],
      structuredContent: errPayload,
    };
  }

  const wsParam = str(args.workspace);
  if (wsParam && isProtectedWorkspaceRoot(wsParam)) {
    const errPayload: Record<string, unknown> = {
      ok: false,
      code: "MEDIA_FORBIDDEN",
      error: "Forbidden workspace root",
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(errPayload) }],
      structuredContent: errPayload,
    };
  }

  const aggregator = options.aggregator ?? getMcpAggregator();
  const result = await aggregator.getSessionMedia({
    sessionId: session,
    mediaId,
    ide: str(args.ide),
    project: resolveProjectArg(args.project, options.defaultProject),
    workspace: wsParam,
    maxBytes: MAX_MCP_APP_MEDIA_BYTES,
    isProtectedWorkspace: (wsPath: string) => isProtectedWorkspaceRoot(wsPath),
  });

  if (!result.ok) {
    const errPayload: Record<string, unknown> =
      result.code === "MEDIA_TOO_LARGE"
        ? {
            ok: false,
            code: "MEDIA_TOO_LARGE_FOR_MCP_APP",
            byteLength: result.byteLength ?? 0,
            error: "Session media exceeds 2 MiB MCP App inline limit",
          }
        : {
            ok: false,
            code: result.code,
            error: result.error,
          };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(errPayload) }],
      structuredContent: errPayload,
    };
  }

  const dataUrl = `data:${result.mimeType};base64,${result.bytes!.toString("base64")}`;
  const payload: Record<string, unknown> = {
    ok: true,
    sessionId: result.sessionId,
    mediaId: result.mediaId,
    mimeType: result.mimeType,
    byteLength: result.byteLength,
    dataUrl,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export interface FeatureActiveSession {
  sessionId: string;
  ide: IdeSource;
  status: AgentStatus;
  title?: string;
  isWaiting?: boolean;
  waitingOn?: string | null;
  isCompleted?: boolean;
  updatedAt?: string;
  isLive: boolean;
}

export async function buildActiveSessionsByFeature(params: {
  board: Board;
  projectRoot: string;
  aggregator?: TelemetryAggregator;
  effectiveIde?: string;
  strictScope?: boolean;
}): Promise<Record<string, FeatureActiveSession[]>> {
  const features = params.board.features;
  if (!features || Object.keys(features).length === 0) {
    return {};
  }

  const featureSessionIds = new Map<string, string[]>();
  const allReferencedIds = new Set<string>();
  for (const [slug, feat] of Object.entries(features)) {
    if (!Object.hasOwn(features, slug) || isReservedFeatureSlug(slug)) {
      continue;
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    if (feat.last_session_id?.trim()) {
      const sid = feat.last_session_id.trim();
      seen.add(sid);
      ids.push(sid);
      allReferencedIds.add(sid);
    }
    for (const ref of feat.sessions ?? []) {
      const sid = ref.session_id?.trim();
      if (sid && !seen.has(sid)) {
        seen.add(sid);
        ids.push(sid);
        allReferencedIds.add(sid);
      }
    }
    if (ids.length > 0) {
      featureSessionIds.set(slug, ids);
    }
  }

  if (allReferencedIds.size === 0 || !params.aggregator) {
    return {};
  }

  const normalizedIde = params.effectiveIde?.trim().toLowerCase();
  const ideFilter =
    normalizedIde && normalizedIde !== "all" ? normalizedIde : undefined;
  const STRICT_HOST_IDES = new Set([
    "antigravity",
    "claude-code",
    "copilot-vscode",
  ]);
  if (
    params.strictScope &&
    (!ideFilter || !STRICT_HOST_IDES.has(ideFilter))
  ) {
    return {};
  }

  const discovered = await params.aggregator.discoverSessions({
    workspace: params.projectRoot,
    ...(ideFilter ? { ide: ideFilter } : {}),
    limit: 100,
  });

  const byId = new Map<string, DiscoveredSession>();
  for (const s of discovered) {
    if (
      params.strictScope &&
      ideFilter &&
      s.ide.toLowerCase() !== ideFilter.toLowerCase()
    ) {
      continue;
    }
    if (params.strictScope) {
      const workspaces = [
        ...(s.workspacePath ? [s.workspacePath] : []),
        ...(s.workspaces ?? []),
      ].filter(Boolean);
      const wsMatches = workspaces.some((w) =>
        pathMatchesRoot(w, params.projectRoot),
      );
      if (!wsMatches) {
        continue;
      }
    }
    byId.set(s.sessionId, s);
  }

  const resultAcc = Object.create(null) as Record<
    string,
    FeatureActiveSession[]
  >;
  for (const [slug, ids] of featureSessionIds.entries()) {
    if (isReservedFeatureSlug(slug)) continue;
    const matched: FeatureActiveSession[] = [];
    for (const sid of ids) {
      const s = byId.get(sid);
      if (!s) continue;
      const status: AgentStatus = s.status ?? "IDLE";
      const statusLow = status.toLowerCase();
      const isLive =
        !s.isCompleted && statusLow !== "idle" && statusLow !== "done";
      const updatedAt =
        typeof s.mtimeMs === "number" && s.mtimeMs > 0
          ? new Date(s.mtimeMs).toISOString()
          : undefined;
      matched.push({
        sessionId: s.sessionId,
        ide: s.ide,
        status,
        ...(s.title ? { title: s.title } : {}),
        ...(s.isWaiting !== undefined ? { isWaiting: s.isWaiting } : {}),
        ...(s.waitingOn !== undefined ? { waitingOn: s.waitingOn } : {}),
        ...(s.isCompleted !== undefined ? { isCompleted: s.isCompleted } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        isLive,
      });
    }
    if (matched.length > 0) {
      matched.sort((a, b) => {
        const liveDiff = Number(b.isLive) - Number(a.isLive);
        if (liveDiff !== 0) return liveDiff;
        return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
      });
      Object.defineProperty(resultAcc, slug, {
        value: matched,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { ...resultAcc };
}

async function executeAppGetBoardTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const workspaceParam = str(args.workspace);
  const projectParam = resolveProjectArg(args.project, undefined);
  const ref =
    projectParam ??
    workspaceParam ??
    (isAllProjectsArg(args.project) ? undefined : options.defaultProject);
  const project = resolveProject(ref, workspaceParam ?? options.cwd, {
    allowDefaultFallback: false,
    requireBoard: true,
  });
  const ctx = { project };
  const [board, statusRes, gateRes, runsRes] = await Promise.all([
    readBoard(project.boardPath),
    boardStatus(ctx, {
      sprint: str(args.sprint),
      showDone: bool(args.showDone),
    }),
    boardGate(ctx),
    testrunList(ctx, { limit: 25 }),
  ]);

  const projectDesignCfg = (
    project.teamManifest?.process as
      | { projectDesign?: { enabled?: boolean } }
      | undefined
  )?.projectDesign;
  const criticalPathRes =
    projectDesignCfg?.enabled === true
      ? await boardCriticalPath(ctx, {
          sprint: str(args.sprint),
          includeDone: bool(args.showDone),
        })
      : undefined;

  const embedRequested = bool(args.embed) === true;
  const rawIde = str(args.ide) ?? options.clientIde;
  const effectiveIde =
    rawIde && rawIde !== "mcp" && rawIde !== "unknown"
      ? rawIde
      : undefined;
  const activeSessionsByFeature = await buildActiveSessionsByFeature({
    board,
    projectRoot: project.root,
    aggregator: options.aggregator,
    effectiveIde,
    strictScope: embedRequested || Boolean(effectiveIde),
  });
  const columnPresets = resolveBoardColumnPresets(project.teamManifest);
  const defaultColumnPreset = resolveDefaultColumnPresetId(
    project.teamManifest,
  );

  const structuredContent: Record<string, unknown> = {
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
    ...(criticalPathRes ? { criticalPath: criticalPathRes.data } : {}),
  };

  return {
    content: [
      {
        type: "text",
        text: `Loaded Agile Board for ${project.id} (${board.items.length} item(s)).`,
      },
    ],
    structuredContent,
  };
}

async function executeAppGetTeamTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const workspaceParam = str(args.workspace);
  const projectParam = resolveProjectArg(
    args.project,
    !workspaceParam ? options.defaultProject : undefined,
  );
  let resolvedRoot: string | undefined;

  if (projectParam) {
    try {
      resolvedRoot = resolveProject(projectParam, options.cwd).root;
    } catch {
      resolvedRoot = undefined;
    }
  } else if (!workspaceParam) {
    try {
      resolvedRoot = resolveProject(undefined, options.cwd).root;
    } catch {
      resolvedRoot = options.cwd ?? process.cwd();
    }
  }

  const primaryRoot = workspaceParam ?? resolvedRoot ?? options.cwd ?? process.cwd();
  const workspaceRoots = [
    ...(workspaceParam ? [workspaceParam] : []),
    ...(resolvedRoot ? [resolvedRoot] : []),
  ];

  const details = await discoverTeamDetailsCached(
    workspaceRoots,
    primaryRoot,
    15_000,
  );
  const ideHint = asIdeTargetHint(options.clientIde);
  const workspaceStatus = inspectWorkspaceSetup(
    primaryRoot,
    ideHint ? { ide: ideHint } : undefined,
  );

  return {
    content: [
      {
        type: "text",
        text: `Loaded team roster (${details.definitions.length} agent(s), ${details.skills.length} skill(s)).`,
      },
    ],
    structuredContent: {
      ...(details as unknown as Record<string, unknown>),
      workspaceStatus,
    },
  };
}

async function executeAppGetDoctorTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  const projectParam = resolveProjectArg(args.project, options.defaultProject);
  const workspaceParam = str(args.workspace);
  let resolvedRoot = workspaceParam;

  if (!resolvedRoot) {
    try {
      resolvedRoot = resolveProject(projectParam, options.cwd).root;
    } catch {
      resolvedRoot = options.cwd ?? process.cwd();
    }
  }

  const [adapters, report] = await Promise.all([
    aggregator.getAdaptersHealth(),
    Promise.resolve(buildDoctorReport(resolvedRoot)),
  ]);

  const structuredContent: Record<string, unknown> = {
    ok: report.ok,
    nodeVersion: process.version,
    adapters,
    workspaceStatus: report.workspaceStatus,
    doctor: report,
  };

  return {
    content: [
      {
        type: "text",
        text: `Doctor report for ${report.projectId ?? resolvedRoot}: ${report.ok ? "PASS" : "ISSUES"}.`,
      },
    ],
    structuredContent,
  };
}

async function executeAppGetWorkspaceStatusTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const workspaceParam = str(args.workspace);
  const projectParam = resolveProjectArg(args.project, undefined);
  let targetRoot = options.cwd ?? process.cwd();

  if (workspaceParam) {
    targetRoot = path.resolve(workspaceParam);
  } else if (projectParam) {
    try {
      targetRoot = resolveProject(projectParam, options.cwd, {
        allowDefaultFallback: false,
        requireBoard: false,
      }).root;
    } catch {
      targetRoot = path.resolve(options.cwd ?? process.cwd(), projectParam);
    }
  } else if (!isAllProjectsArg(args.project) && options.defaultProject) {
    try {
      targetRoot = resolveProject(options.defaultProject, options.cwd, {
        allowDefaultFallback: false,
        requireBoard: false,
      }).root;
    } catch {
      targetRoot = options.cwd ?? process.cwd();
    }
  }

  const ideHint = asIdeTargetHint(options.clientIde);
  const status = inspectWorkspaceSetup(
    targetRoot,
    ideHint ? { ide: ideHint } : undefined,
  );

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(status, null, 2),
      },
    ],
    structuredContent: status as unknown as Record<string, unknown>,
  };
}

async function executeAppSendTestEventTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  const ideRaw = str(args.ide);
  const ide: IdeSource =
    ideRaw === "antigravity" ||
    ideRaw === "claude-code" ||
    ideRaw === "copilot-vscode" ||
    ideRaw === "mcp"
      ? ideRaw
      : "antigravity";
  const sessionId = str(args.sessionId) ?? "doctor-probe";
  const projectId = resolveProjectArg(args.project, options.defaultProject);
  const summary = str(args.summary) ?? "Doctor live telemetry test event";
  const epoch = Date.now() / 1000;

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
  const structuredContent: Record<string, unknown> = {
    ok: true,
    accepted: result.accepted,
    event: testEvent,
  };

  return {
    content: [
      {
        type: "text",
        text: `Injected synthetic test event (accepted=${result.accepted}).`,
      },
    ],
    structuredContent,
  };
}

async function executeAppGetUsageInsightsTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  aggregator.touchMcpAppClient();
  const rawWindow = str(args.window) ?? "7d";
  if (!(USAGE_INSIGHTS_WINDOWS as readonly string[]).includes(rawWindow)) {
    throw new Error(
      `Invalid window "${rawWindow}". Expected 24h, 7d, 30d, or all.`,
    );
  }
  const ide = str(args.ide);
  const workspace = str(args.workspace);
  const project = resolveProjectArg(
    args.project,
    !workspace ? options.defaultProject : undefined,
  );
  const multiOnly = bool(args.multiOnly);
  const rawLimit = num(args.limit);
  const limit =
    rawLimit !== undefined
      ? Math.max(1, Math.min(MAX_INSIGHTS_SESSIONS, Math.round(rawLimit)))
      : DEFAULT_INSIGHTS_LIMIT;

  const report = await aggregator.getUsageInsights({
    ide,
    project,
    workspace,
    window: rawWindow as UsageInsightsWindow,
    multiOnly,
    limit,
  });

  return {
    content: [
      {
        type: "text",
        text: formatUsageInsightsMarkdown(report),
      },
    ],
    structuredContent: report as unknown as Record<string, unknown>,
  };
}

function classifyContextPoolErrorCode(err: unknown): string {
  if (err instanceof ContextPoolSecretError) {
    return err.code;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes("Path traversal blocked") ||
    msg.includes("Symlink escape blocked") ||
    msg.includes("Unsafe control characters") ||
    msg.includes("escapes project root")
  ) {
    return "PATH_CONTAINMENT_VIOLATION";
  }
  return "INVALID_ARGUMENT";
}

function contextPoolErrorResult(err: unknown): McpToolCallResult {
  const message = err instanceof Error ? err.message : String(err);
  const errorCode = classifyContextPoolErrorCode(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: {
      ok: false,
      errorCode,
      message,
      ...(err instanceof ContextPoolSecretError
        ? { ruleId: err.ruleId, field: err.field }
        : {}),
    },
  };
}

async function emitContextPoolTelemetry(params: {
  project: ResolvedProject;
  op: string;
  summary: string;
  metrics?: Record<string, unknown>;
  args: Record<string, unknown>;
  options: McpServerOptions;
}): Promise<void> {
  try {
    const event = buildTelemetryEvent({
      project: params.project,
      sessionId: str(params.args.sessionId) ?? params.options.sessionId,
      ide: asIdeSource(params.args.ide),
      agentId: str(params.args.agentId) ?? str(params.args.role) ?? "mcp-agent",
      kind: "tool_end",
      toolName: "context_pool",
      summary: params.summary,
      payload: {
        tool: "context_pool",
        op: params.op,
        ...(params.metrics ?? {}),
      },
    });
    await appendProjectTelemetry(params.project.root, event);

    if (params.options.aggregator) {
      try {
        params.options.aggregator.ingest([event]);
      } catch {
        // Best-effort live aggregator push
      }
    } else if (process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1") {
      void fetch(`${getStudioHttpBaseUrl()}/api/ingest`, {
        method: "POST",
        headers: getStudioHttpHeaders(params.options, {
          "Content-Type": "application/json",
        }),
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(75),
      }).catch(() => undefined);
    }
  } catch {
    // Telemetry emission must never fail context_pool operations.
  }
}

function parseKindArg(raw: unknown): ContextPoolEntryKind | undefined {
  const s = str(raw);
  if (!s) return undefined;
  return ContextPoolEntryKindSchema.parse(s);
}

function parseKindsArg(raw: unknown): ContextPoolEntryKind[] | undefined {
  const arr = strArray(raw);
  if (!arr || arr.length === 0) return undefined;
  return arr.map((k) => ContextPoolEntryKindSchema.parse(k));
}

async function executeContextPoolTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const op = str(args.op);
  const project = resolveProject(
    resolveProjectArg(args.project, options.defaultProject),
    options.cwd,
    { allowDefaultFallback: false, requireBoard: false },
  );

  try {
    switch (op) {
      case "get": {
        const key = str(args.key);
        if (!key) throw new Error("context_pool get requires key.");
        const res = await poolGet(project.root, project.id, key);
        const text =
          res.hit && res.entry
            ? wrapUntrustedWorkspaceData(
                "context-pool",
                `HIT [${res.entry.kind}] ${res.entry.key} — ${res.entry.title}\n\n${res.entry.summary}`,
              )
            : `MISS (${res.status}): ${key}${res.reason ? ` — ${res.reason}` : ""}`;
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.get ${key}: ${res.hit ? "hit" : res.status}`,
          metrics: { key, hit: res.hit, status: res.status },
          args,
          options,
        });
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      case "put": {
        const key = str(args.key);
        const kind = parseKindArg(args.kind);
        const title = str(args.title);
        const summary = typeof args.summary === "string" ? args.summary : undefined;
        if (!key || !kind || !title || !summary || !summary.trim()) {
          throw new Error(
            "context_pool put requires key, kind, title, and summary.",
          );
        }
        const res = await poolPut(project.root, project.id, {
          key,
          kind,
          title,
          summary,
          tags: strArray(args.tags),
          files: strArray(args.files),
          sprint: str(args.sprint),
          itemId: str(args.itemId),
          ttlSeconds: num(args.ttlSeconds),
          sourceTokensEstimate: num(args.sourceTokensEstimate),
          createdBy: {
            ...(str(args.agentId) ? { agentId: str(args.agentId) } : {}),
            ...(str(args.role) ? { role: str(args.role) } : {}),
            ide: asIdeSource(args.ide),
            ...(str(args.sessionId) ?? options.sessionId
              ? { sessionId: str(args.sessionId) ?? options.sessionId }
              : {}),
          },
        });
        const text = `${res.replaced ? "Updated" : "Stored"} ${res.entry.key} (${res.entry.kind}, ${res.entry.tokenEstimate} tok, files=${res.entry.files.length})`;
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.put ${res.entry.key} (${res.entry.tokenEstimate} tok)`,
          metrics: {
            key: res.entry.key,
            kind: res.entry.kind,
            tokenEstimate: res.entry.tokenEstimate,
            replaced: res.replaced,
          },
          args,
          options,
        });
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      case "list": {
        const res = await poolList(project.root, project.id, {
          kind: parseKindArg(args.kind),
          kinds: parseKindsArg(args.kinds),
          tags: strArray(args.tags),
          sprint: str(args.sprint),
          itemId: str(args.itemId),
          pathPrefix: str(args.pathPrefix),
          includeStale: bool(args.includeStale) ?? false,
          limit: num(args.limit) ?? 50,
        });
        const text =
          res.entries.length === 0
            ? `No matching entries (${res.counts.total} total).`
            : wrapUntrustedWorkspaceData(
                "context-pool",
                res.entries
                  .map(
                    (e) =>
                      `[${e.freshness}] (${e.kind}) ${e.key} — ${e.title} (${e.tokenEstimate} tok)`,
                  )
                  .join("\n"),
              );
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.list: ${res.entries.length} entries`,
          metrics: { count: res.entries.length, total: res.counts.total },
          args,
          options,
        });
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      case "pack": {
        const rawTagMatch = str(args.tagMatch);
        const tagMatch =
          rawTagMatch === "all" || rawTagMatch === "any" ? rawTagMatch : undefined;
        const res = await poolPack(project.root, project.id, {
          keys: strArray(args.keys),
          kinds: parseKindsArg(args.kinds),
          tags: strArray(args.tags),
          tagMatch,
          sprint: str(args.sprint),
          itemId: str(args.itemId),
          pathPrefix: str(args.pathPrefix),
          maxTokens: num(args.maxTokens),
          trackHit: bool(args.trackHit) ?? true,
        });
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.pack: ${res.entryCount} entries (${res.tokenEstimate} tok, sha=${res.sha256.slice(0, 8)})`,
          metrics: {
            entryCount: res.entryCount,
            tokenEstimate: res.tokenEstimate,
            sha256: res.sha256,
            skippedStaleCount: res.skippedStaleKeys.length,
          },
          args,
          options,
        });
        return {
          content: [{ type: "text", text: res.packMarkdown }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      case "invalidate": {
        const rawMode = str(args.mode);
        const mode = (rawMode ?? (str(args.key) ? "key" : undefined)) as
          | ContextPoolInvalidateMode
          | undefined;
        if (!mode) {
          throw new Error("context_pool invalidate requires mode or key.");
        }
        const res = await poolInvalidate(project.root, project.id, {
          mode,
          key: str(args.key),
          pathPrefix: str(args.pathPrefix),
          sprint: str(args.sprint),
          itemId: str(args.itemId),
        });
        const text = `Invalidated ${res.removedCount} entries (mode=${res.mode}, remaining=${res.remainingCount}).`;
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.invalidate (${res.mode}): removed ${res.removedCount}`,
          metrics: {
            mode: res.mode,
            removedCount: res.removedCount,
            remainingCount: res.remainingCount,
          },
          args,
          options,
        });
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      case "prune": {
        const res = await poolPrune(project.root, project.id);
        const text = `Pruned ${res.removedCount} stale/expired entries (remaining=${res.remainingCount}).`;
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.prune: removed ${res.removedCount}`,
          metrics: {
            removedCount: res.removedCount,
            remainingCount: res.remainingCount,
          },
          args,
          options,
        });
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      case "stats": {
        const res = await poolStats(project.root, project.id);
        const text = `Context Pool (${res.projectId}): ${res.counts.fresh} fresh, ${res.counts.stale} stale, ${res.counts.expired} expired (${res.counts.total}/${res.maxEntries}); hits=${res.stats.hits}, misses=${res.stats.misses}, savedTokens=${res.stats.estimatedTokensSaved}`;
        await emitContextPoolTelemetry({
          project,
          op,
          summary: `context_pool.stats: ${res.counts.total} entries`,
          metrics: {
            total: res.counts.total,
            fresh: res.counts.fresh,
            hits: res.stats.hits,
            estimatedTokensSaved: res.stats.estimatedTokensSaved,
          },
          args,
          options,
        });
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ok: true,
            op,
            ...res,
            projectId: project.id,
            workspaceRoot: project.root,
          },
        };
      }

      default:
        throw new Error(`Unknown context_pool op: ${String(args.op)}`);
    }
  } catch (err) {
    if (err instanceof WorkspaceNotConfiguredError) {
      throw err;
    }
    return contextPoolErrorResult(err);
  }
}

function resolveAppContextPoolProject(
  args: Record<string, unknown>,
  options: McpServerOptions,
): ResolvedProject {
  const workspaceParam = str(args.workspace);
  const projectParam = resolveProjectArg(args.project, undefined);
  const ref =
    projectParam ??
    workspaceParam ??
    (isAllProjectsArg(args.project) ? undefined : options.defaultProject);
  const project = resolveProject(ref, workspaceParam ?? options.cwd, {
    allowDefaultFallback: false,
    requireBoard: false,
  });
  if (projectParam && workspaceParam) {
    if (!pathMatchesRoot(path.resolve(workspaceParam), project.root)) {
      throw new Error(
        `Workspace path "${workspaceParam}" escapes project "${project.id}".`,
      );
    }
  }
  return project;
}

async function executeAppGetContextPoolTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  aggregator.touchMcpAppClient();
  const project = resolveAppContextPoolProject(args, options);
  const res = await poolList(project.root, project.id, {
    includeStale: bool(args.includeStale) ?? false,
    kind: parseKindArg(args.kind),
    sprint: str(args.sprint),
    itemId: str(args.itemId),
    q: str(args.q),
  });
  const payload = {
    ok: true,
    projectId: project.id,
    workspaceRoot: project.root,
    poolPath: res.poolPath,
    stats: res.stats,
    hitRate: res.hitRate,
    counts: res.counts,
    entries: res.entries,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

async function executeAppPackContextPoolTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  aggregator.touchMcpAppClient();
  const project = resolveAppContextPoolProject(args, options);
  const rawTagMatch = str(args.tagMatch);
  const tagMatch =
    rawTagMatch === "all" || rawTagMatch === "any" ? rawTagMatch : undefined;
  const res = await poolPack(project.root, project.id, {
    keys: strArray(args.keys),
    kinds: parseKindsArg(args.kinds),
    tags: strArray(args.tags),
    tagMatch,
    sprint: str(args.sprint),
    itemId: str(args.itemId),
    pathPrefix: str(args.pathPrefix),
    maxTokens: num(args.maxTokens),
    trackHit: bool(args.trackHit) ?? false,
  });
  const payload = {
    ok: true,
    projectId: project.id,
    workspaceRoot: project.root,
    ...res,
  };
  return {
    content: [{ type: "text", text: res.packMarkdown }],
    structuredContent: payload,
  };
}

async function executeAppInvalidateContextPoolTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const aggregator = options.aggregator ?? getMcpAggregator();
  aggregator.touchMcpAppClient();
  const project = resolveAppContextPoolProject(args, options);
  const mode = str(args.mode);
  if (mode !== "key" && mode !== "stale" && mode !== "all") {
    throw new Error(
      `Invalid mode "${String(args.mode)}". Expected key, stale, or all.`,
    );
  }
  const res = await poolInvalidate(project.root, project.id, {
    mode,
    key: str(args.key),
  });
  const payload = {
    ok: true,
    projectId: project.id,
    workspaceRoot: project.root,
    ...res,
  };
  return {
    content: [
      {
        type: "text",
        text: `Invalidated ${res.removedCount} entries (mode=${res.mode}, remaining=${res.remainingCount}).`,
      },
    ],
    structuredContent: payload,
  };
}

function resolveStudioPort(): number {
  const raw = process.env.AGENT_STUDIO_PORT?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return 8767;
}

function getStudioHttpBaseUrl(): string {
  return `http://127.0.0.1:${resolveStudioPort()}`;
}

function getStudioHttpHeaders(
  options?: Pick<McpServerOptions, "authToken">,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token =
    options?.authToken?.trim() ||
    process.env.AGENT_STUDIO_TOKEN?.trim() ||
    readRuntimeServerToken(resolveStudioPort())?.token;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function createCombinedSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  const onAbort = (): void => {
    ac.abort(parentSignal?.reason ?? "aborted");
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      ac.abort(parentSignal.reason ?? "aborted");
    } else {
      parentSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      ac.abort("timeout");
    }, timeoutMs);
    timer.unref();
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      parentSignal?.removeEventListener("abort", onAbort);
    },
  };
}

function formatResolvedAskHumanResult(
  prompt: PendingHumanPrompt,
): McpToolCallResult {
  if (prompt.status === "answered") {
    const answerText = prompt.answerText ?? "";
    const structuredContent: Record<string, unknown> = {
      ok: true,
      status: "answered",
      promptId: prompt.id,
      answerText,
      ...(prompt.answers !== undefined ? { answers: prompt.answers } : {}),
      ...(prompt.mockupId ? { mockupId: prompt.mockupId } : {}),
      ...(prompt.unreadFeedback?.length
        ? { unreadFeedback: prompt.unreadFeedback }
        : {}),
    };
    return {
      content: [
        {
          type: "text",
          text: wrapUntrustedWorkspaceData("ask_human", answerText),
        },
      ],
      structuredContent,
    };
  }
  const status = prompt.status ?? "canceled";
  if (status === "canceled" && prompt.supersededBy) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Prompt superseded by ${prompt.supersededBy}; do not create a duplicate prompt.`,
        },
      ],
      structuredContent: {
        ok: false,
        status: "canceled",
        superseded: true,
        supersededBy: prompt.supersededBy,
        promptId: prompt.id,
      },
    };
  }
  const msg = `Human prompt ${status} (promptId=${prompt.id}).`;
  return {
    isError: true,
    content: [{ type: "text", text: msg }],
    structuredContent: {
      ok: false,
      status,
      promptId: prompt.id,
    },
  };
}

function formatQueuedMockupFeedbackResult(opts: {
  mockupId: string;
  slug: string;
  queuedMessages: MockupChatMessage[];
}): McpToolCallResult {
  const formattedQueuedSummary = opts.queuedMessages
    .map((m) => {
      const meta = [m.viewport, m.elementContext?.selector]
        .filter(Boolean)
        .join(", ");
      return meta ? `[${meta}] ${m.text}` : m.text;
    })
    .join("\n\n");
  return {
    content: [
      {
        type: "text",
        text: wrapUntrustedWorkspaceData("mockup-chat", formattedQueuedSummary),
      },
    ],
    structuredContent: {
      ok: true,
      status: "answered",
      delivery: "queued_feedback",
      mockupId: opts.mockupId,
      slug: opts.slug,
      answerText: formattedQueuedSummary,
      queuedMessages: opts.queuedMessages,
    },
  };
}

async function resolveLocalMockupForAskHuman(
  mockupId: string,
  workspace: string | undefined,
  projectId: string | undefined,
): Promise<MockupEntry | null> {
  const entries = await scanMockupEntries({
    workspaceRoots: workspace ? [workspace] : undefined,
    workspace,
  });
  return resolveMockupTarget(mockupId, entries, {
    projectId,
    workspacePath: workspace,
  });
}

async function cancelHttpPromptBestEffort(
  baseUrl: string,
  promptId: string,
  reason: string,
  options?: McpServerOptions,
): Promise<void> {
  try {
    await fetch(`${baseUrl}/api/prompts/${encodeURIComponent(promptId)}/cancel`, {
      method: "POST",
      headers: getStudioHttpHeaders(options, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ reason }),
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Best-effort cancel when HTTP server is offline or unreachable.
  }
}

function inferLocalProjectId(workspace: string): string | undefined {
  const root = path.resolve(workspace);
  if (fsSync.existsSync(path.join(root, ".agent-team", "team.yaml"))) {
    try {
      const id = loadTeamManifest(root).project.id;
      if (id?.trim()) return id.trim();
    } catch {
      // fall through to board.json
    }
  }
  const boardPath = path.join(root, "pipeline", "board.json");
  if (fsSync.existsSync(boardPath)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(boardPath, "utf8")) as {
        project?: unknown;
      };
      if (typeof parsed.project === "string" && parsed.project.trim()) {
        return parsed.project.trim();
      }
    } catch {
      // ignore malformed board
    }
  }
  return undefined;
}

const DEFAULT_ASK_HUMAN_WAIT_SLICE_SECONDS = 150;
const MIN_ASK_HUMAN_WAIT_SLICE_MS = 50;
const MAX_ASK_HUMAN_WAIT_SLICE_MS = 1_800_000;
const PENDING_CHECKPOINT_EXPIRY_BUFFER_MS = 500;
const ASK_HUMAN_PROMPT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const ASK_HUMAN_CHAT_PROBE_TIMEOUT_MS = 2_500;
export const ASK_HUMAN_REATTACH_TIMEOUT_MS = 4_000;
export const ASK_HUMAN_CREATE_TIMEOUT_MS = 8_000;
export const ASK_HUMAN_RECOVERY_GET_TIMEOUT_MS = 3_000;
const WATCH_MOCKUP_PROBE_TIMEOUT_MS = 4_000;

const OFFLINE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ECONNABORTED",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function isTimeoutOrAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? String((err as { name?: unknown }).name) : "";
  if (name === "TimeoutError" || name === "AbortError") return true;
  const code = "code" in err ? String((err as { code?: unknown }).code) : "";
  return code === "ABORT_ERR";
}

function getErrorCodeRecursive(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== "object" || depth > 3) return undefined;
  const rec = err as { code?: unknown; cause?: unknown };
  if (typeof rec.code === "string" && rec.code) return rec.code;
  if (rec.cause) return getErrorCodeRecursive(rec.cause, depth + 1);
  return undefined;
}

export function isHttpConnectionOfflineError(err: unknown): boolean {
  if (isTimeoutOrAbortError(err)) return false;
  const code = getErrorCodeRecursive(err);
  if (code && OFFLINE_ERROR_CODES.has(code)) return true;
  if (err instanceof TypeError) {
    const cause = (err as { cause?: unknown }).cause;
    if (isTimeoutOrAbortError(cause)) return false;
    return code ? OFFLINE_ERROR_CODES.has(code) : true;
  }
  return false;
}

function resolveAskHumanWaitSliceMs(waitSecondsArg: number | undefined): number {
  if (waitSecondsArg !== undefined && Number.isFinite(waitSecondsArg)) {
    const ms = Math.round(waitSecondsArg * 1000);
    return Math.max(
      MIN_ASK_HUMAN_WAIT_SLICE_MS,
      Math.min(MAX_ASK_HUMAN_WAIT_SLICE_MS, ms),
    );
  }
  const envMsRaw = Number(process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS);
  if (Number.isFinite(envMsRaw) && envMsRaw > 0) {
    return Math.max(
      MIN_ASK_HUMAN_WAIT_SLICE_MS,
      Math.min(MAX_ASK_HUMAN_WAIT_SLICE_MS, Math.round(envMsRaw)),
    );
  }
  return DEFAULT_ASK_HUMAN_WAIT_SLICE_SECONDS * 1000;
}

function resolvePromptDeadlineMs(
  prompt: PendingHumanPrompt,
  fallbackMs: number,
): number {
  const parsed = prompt.expiresAt ? Date.parse(prompt.expiresAt) : NaN;
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function formatPendingAskHumanCheckpoint(
  prompt: PendingHumanPrompt,
  waitSliceMs: number,
): McpToolCallResult {
  const expiresAtMs = prompt.expiresAt ? Date.parse(prompt.expiresAt) : NaN;
  const remainingSeconds = Number.isFinite(expiresAtMs)
    ? Math.max(1, Math.ceil((expiresAtMs - Date.now()) / 1000))
    : undefined;
  const sliceSec = Math.max(1, Math.round(waitSliceMs / 1000));
  const nextWaitSeconds =
    remainingSeconds !== undefined
      ? Math.max(1, Math.min(sliceSec, remainingSeconds))
      : sliceSec;
  const remText =
    remainingSeconds !== undefined ? `, ~${remainingSeconds}s remaining` : "";
  const text =
    `Still waiting for human reply (promptId=${prompt.id}${remText}). ` +
    `The prompt remains open in Agent Studio Messages. ` +
    `Call ask_human again with {"promptId":"${prompt.id}"} to re-attach and keep waiting until answered or expired.`;
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      ok: true,
      status: "pending",
      awaitingReply: true,
      promptId: prompt.id,
      ...(prompt.expiresAt ? { expiresAt: prompt.expiresAt } : {}),
      ...(remainingSeconds !== undefined ? { remainingSeconds } : {}),
      nextCall: {
        promptId: prompt.id,
        waitSeconds: nextWaitSeconds,
      },
    },
  };
}

async function waitForHttpPromptLoop(opts: {
  baseUrl: string;
  promptId: string;
  initialPrompt: PendingHumanPrompt;
  promptDeadlineMs: number;
  callDeadlineMs: number;
  waitSliceMs: number;
  signal?: AbortSignal;
  options?: McpServerOptions;
}): Promise<McpToolCallResult> {
  const {
    baseUrl,
    promptId,
    promptDeadlineMs,
    callDeadlineMs,
    waitSliceMs,
    signal,
    options,
  } = opts;
  let latestPrompt = opts.initialPrompt;

  while (latestPrompt.status === "pending") {
    if (signal?.aborted) {
      await cancelHttpPromptBestEffort(baseUrl, promptId, "cancelled", options);
      return {
        isError: true,
        content: [{ type: "text", text: `Prompt canceled (promptId=${promptId}).` }],
        structuredContent: { ok: false, status: "canceled", promptId },
      };
    }
    const now = Date.now();
    const remainingPromptMs = promptDeadlineMs - now;
    if (remainingPromptMs <= 0) {
      await cancelHttpPromptBestEffort(baseUrl, promptId, "timeout", options);
      return {
        isError: true,
        content: [{ type: "text", text: `Prompt expired (promptId=${promptId}).` }],
        structuredContent: { ok: false, status: "expired", promptId },
      };
    }
    const remainingCallMs = callDeadlineMs - now;
    if (remainingCallMs <= 0 && remainingPromptMs > PENDING_CHECKPOINT_EXPIRY_BUFFER_MS) {
      return formatPendingAskHumanCheckpoint(latestPrompt, waitSliceMs);
    }

    const effectiveRemaining =
      remainingCallMs > 0 ? remainingCallMs : remainingPromptMs;
    const waitSlice = Math.min(20_000, Math.max(50, effectiveRemaining));
    const pollSig = createCombinedSignal(signal, waitSlice + 5_000);
    try {
      const pollRes = await fetch(
        `${baseUrl}/api/prompts/${encodeURIComponent(promptId)}?waitMs=${waitSlice}`,
        {
          headers: getStudioHttpHeaders(options),
          signal: pollSig.signal,
        },
      );
      if (pollRes.status === 404) {
        return {
          isError: true,
          content: [{ type: "text", text: `Prompt ${promptId} not found.` }],
          structuredContent: { ok: false, status: "not_found", promptId },
        };
      }
      if (pollRes.ok) {
        const pollJson = (await pollRes.json()) as {
          prompt?: PendingHumanPrompt;
        };
        if (pollJson.prompt) {
          latestPrompt = pollJson.prompt;
        }
      }
    } catch {
      if (signal?.aborted) {
        await cancelHttpPromptBestEffort(baseUrl, promptId, "cancelled", options);
        return {
          isError: true,
          content: [{ type: "text", text: `Prompt canceled (promptId=${promptId}).` }],
          structuredContent: { ok: false, status: "canceled", promptId },
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      pollSig.cleanup();
    }
  }

  return formatResolvedAskHumanResult(latestPrompt);
}

async function waitForLocalPromptLoop(opts: {
  aggregator: TelemetryAggregator;
  promptId: string;
  initialPrompt: PendingHumanPrompt;
  promptDeadlineMs: number;
  callDeadlineMs: number;
  waitSliceMs: number;
  signal?: AbortSignal;
}): Promise<McpToolCallResult> {
  const {
    aggregator,
    promptId,
    promptDeadlineMs,
    callDeadlineMs,
    waitSliceMs,
    signal,
  } = opts;
  let latestPrompt: PendingHumanPrompt | null = opts.initialPrompt;

  while (latestPrompt && latestPrompt.status === "pending") {
    if (signal?.aborted) {
      aggregator.promptBridge.cancelPrompt(promptId, "cancelled");
      return {
        isError: true,
        content: [{ type: "text", text: `Prompt canceled (promptId=${promptId}).` }],
        structuredContent: { ok: false, status: "canceled", promptId },
      };
    }
    const now = Date.now();
    const remainingPromptMs = promptDeadlineMs - now;
    if (remainingPromptMs <= 0) {
      aggregator.promptBridge.cancelPrompt(promptId, "timeout");
      return {
        isError: true,
        content: [{ type: "text", text: `Prompt expired (promptId=${promptId}).` }],
        structuredContent: { ok: false, status: "expired", promptId },
      };
    }
    const remainingCallMs = callDeadlineMs - now;
    if (remainingCallMs <= 0 && remainingPromptMs > PENDING_CHECKPOINT_EXPIRY_BUFFER_MS) {
      return formatPendingAskHumanCheckpoint(latestPrompt, waitSliceMs);
    }

    const effectiveRemaining =
      remainingCallMs > 0 ? remainingCallMs : remainingPromptMs;
    const waitSlice = Math.min(20_000, Math.max(50, effectiveRemaining));
    latestPrompt = await aggregator.promptBridge.waitForResolution(
      promptId,
      waitSlice,
      signal,
    );
  }

  if (!latestPrompt) {
    return {
      isError: true,
      content: [{ type: "text", text: `Prompt ${promptId} not found.` }],
      structuredContent: { ok: false, status: "not_found", promptId },
    };
  }
  if (latestPrompt.status === "answered" && latestPrompt.mockupId) {
    const entry = await resolveLocalMockupForAskHuman(
      latestPrompt.mockupId,
      latestPrompt.workspacePath,
      undefined,
    ).catch(() => null);
    if (entry) {
      const msg = buildChatMessageRecord({
        mockupId: entry.id,
        slug: entry.slug,
        role: "human",
        authorId: "human",
        authorLabel: "You",
        targetAgentId: latestPrompt.agentId,
        sessionId: latestPrompt.sessionId,
        ide: latestPrompt.ide,
        text: latestPrompt.answerText ?? "",
        promptId: latestPrompt.id,
        kind: "answer",
        delivery: "answered_prompt",
        unreadByAgent: false,
        answers: latestPrompt.answers as Record<string, string | string[]> | undefined,
      });
      await appendMockupChatMessage(entry, msg, {
        appendToFeedback: true,
        markPriorHumanReadByAgentId: latestPrompt.agentId,
        dedupeByPromptAndKind: { promptId: latestPrompt.id, kind: "answer" },
      }).catch(() => undefined);
    }
  }
  return formatResolvedAskHumanResult(latestPrompt);
}

async function executeAskHumanReattach(
  promptId: string,
  waitSliceMs: number,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  if (!ASK_HUMAN_PROMPT_ID_RE.test(promptId) || promptId.includes("..")) {
    return {
      isError: true,
      content: [{ type: "text", text: `Invalid promptId: ${promptId}` }],
      structuredContent: { ok: false, error: "Invalid promptId" },
    };
  }

  const callStartedAt = Date.now();
  const useHttp =
    process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator;

  if (useHttp) {
    const baseUrl = getStudioHttpBaseUrl();
    const fetchReattachOnce = async (): Promise<Response> => {
      const probeSig = createCombinedSignal(
        options.signal,
        ASK_HUMAN_REATTACH_TIMEOUT_MS,
      );
      try {
        return await fetch(
          `${baseUrl}/api/prompts/${encodeURIComponent(promptId)}`,
          {
            headers: getStudioHttpHeaders(options),
            signal: probeSig.signal,
          },
        );
      } finally {
        probeSig.cleanup();
      }
    };

    let firstRes: Response | null = null;
    let httpOffline = false;
    try {
      firstRes = await fetchReattachOnce();
    } catch (err) {
      if (options.signal?.aborted) {
        await cancelHttpPromptBestEffort(baseUrl, promptId, "cancelled", options);
        return {
          isError: true,
          content: [{ type: "text", text: `Prompt canceled (promptId=${promptId}).` }],
          structuredContent: { ok: false, status: "canceled", promptId },
        };
      }
      if (isHttpConnectionOfflineError(err)) {
        httpOffline = true;
      } else {
        await new Promise((r) => setTimeout(r, 250));
        try {
          firstRes = await fetchReattachOnce();
        } catch (retryErr) {
          if (options.signal?.aborted) {
            await cancelHttpPromptBestEffort(
              baseUrl,
              promptId,
              "cancelled",
              options,
            );
            return {
              isError: true,
              content: [{ type: "text", text: `Prompt canceled (promptId=${promptId}).` }],
              structuredContent: { ok: false, status: "canceled", promptId },
            };
          }
          if (isHttpConnectionOfflineError(retryErr)) {
            httpOffline = true;
          } else {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Timed out waiting for Agent Studio HTTP server.",
                },
              ],
              structuredContent: {
                ok: false,
                status: "timeout",
                retryable: true,
                fallbackRequired: false,
                promptId,
              },
            };
          }
        }
      }
    }

    if (!httpOffline && firstRes) {
      if (firstRes.status === 404) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Prompt ${promptId} not found (it may have expired or been canceled).`,
            },
          ],
          structuredContent: { ok: false, status: "not_found", promptId },
        };
      }
      let firstJson: { ok?: boolean; error?: string; prompt?: PendingHumanPrompt } = {};
      try {
        firstJson = (await firstRes.json()) as typeof firstJson;
      } catch {
        firstJson = {};
      }
      if (!firstRes.ok || !firstJson.prompt) {
        const errMsg =
          firstJson.error || `HTTP ${firstRes.status} loading prompt ${promptId}`;
        return {
          isError: true,
          content: [{ type: "text", text: errMsg }],
          structuredContent: {
            ok: false,
            statusCode: firstRes.status,
            error: errMsg,
            promptId,
          },
        };
      }

      const prompt = firstJson.prompt;
      if (prompt.status !== "pending") {
        return formatResolvedAskHumanResult(prompt);
      }

      const promptDeadlineMs = resolvePromptDeadlineMs(
        prompt,
        callStartedAt + waitSliceMs,
      );
      const callDeadlineMs = Math.min(
        promptDeadlineMs,
        callStartedAt + waitSliceMs,
      );
      return await waitForHttpPromptLoop({
        baseUrl,
        promptId,
        initialPrompt: prompt,
        promptDeadlineMs,
        callDeadlineMs,
        waitSliceMs,
        signal: options.signal,
        options,
      });
    }
  }

  const aggregator = options.aggregator ?? getMcpAggregator();
  const existing = aggregator.promptBridge.getPrompt(promptId);
  if (!existing) {
    if (!aggregator.hasRecentMcpAppClient(15_000)) {
      const reason =
        "Agent Studio server is offline and no active MCP App client is attached; fall back to your native ask-user tool.";
      return {
        isError: true,
        content: [{ type: "text", text: reason }],
        structuredContent: {
          ok: false,
          status: "unavailable",
          fallbackRequired: true,
          reason,
          promptId,
        },
      };
    }
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Prompt ${promptId} not found (it may have expired or been canceled).`,
        },
      ],
      structuredContent: { ok: false, status: "not_found", promptId },
    };
  }

  if (existing.status !== "pending") {
    return formatResolvedAskHumanResult(existing);
  }

  const promptDeadlineMs = resolvePromptDeadlineMs(
    existing,
    callStartedAt + waitSliceMs,
  );
  const callDeadlineMs = Math.min(promptDeadlineMs, callStartedAt + waitSliceMs);
  return await waitForLocalPromptLoop({
    aggregator,
    promptId,
    initialPrompt: existing,
    promptDeadlineMs,
    callDeadlineMs,
    waitSliceMs,
    signal: options.signal,
  });
}

type AskHumanQuestionsParseResult =
  | { ok: true; questions: unknown }
  | { ok: false; error: string; remediation?: string };

function resolveAskHumanQuestions(
  args: Record<string, unknown>,
): AskHumanQuestionsParseResult {
  if (args.questionsJson !== undefined) {
    if (typeof args.questionsJson !== "string") {
      return {
        ok: false,
        error:
          "questionsJson must be a JSON-encoded string array of question objects",
      };
    }
    const rawJson = args.questionsJson.trim();
    if (rawJson.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: `questionsJson is not valid JSON (${msg})`,
          remediation:
            'Pass questionsJson as a valid JSON-encoded array of question objects, e.g. \'[{"question":"Proceed?"}]\'.',
        };
      }
      if (!Array.isArray(parsed)) {
        return {
          ok: false,
          error:
            "questionsJson must decode to a JSON array of question objects",
          remediation:
            'Pass questionsJson as a JSON-encoded array, e.g. \'[{"question":"Proceed?"}]\'.',
        };
      }
      return { ok: true, questions: parsed };
    }
    if (args.questions === undefined) {
      return {
        ok: false,
        error: "questionsJson must not be empty when questions is omitted",
      };
    }
  }

  if (typeof args.questions === "string") {
    const raw = args.questions.trim();
    if (!raw) {
      return {
        ok: false,
        error: "questions string must not be empty",
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `questions string is not valid JSON (${msg})`,
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        error:
          "questions string must decode to a JSON array of question objects",
      };
    }
    return { ok: true, questions: parsed };
  }

  if (typeof args.questions === "boolean") {
    return {
      ok: false,
      error:
        "Nested objects in questions[] were coerced to primitives by the MCP client; pass questionsJson as a JSON-encoded string array instead (or relay via orchestrator).",
      remediation:
        "Use questionsJson (JSON-encoded string array) instead of nested objects in questions[], or return your questions to the orchestrator to invoke ask_human.",
    };
  }

  if (Array.isArray(args.questions)) {
    const hasCoercedQuestion = args.questions.some(
      (q) => q === null || typeof q !== "object" || Array.isArray(q),
    );
    const hasCoercedOption = args.questions.some(
      (q) =>
        q !== null &&
        typeof q === "object" &&
        !Array.isArray(q) &&
        Array.isArray((q as Record<string, unknown>).options) &&
        ((q as Record<string, unknown>).options as unknown[]).some(
          (o) => o === null || typeof o !== "object" || Array.isArray(o),
        ),
    );
    if (hasCoercedQuestion || hasCoercedOption) {
      return {
        ok: false,
        error:
          "Nested objects in questions[] were coerced to primitives by the MCP client; pass questionsJson as a JSON-encoded string array instead (or relay via orchestrator).",
        remediation:
          "Pass questionsJson as a JSON-encoded string array instead of questions[], or relay your questions via the orchestrator.",
      };
    }
  }

  return { ok: true, questions: args.questions };
}

async function executeAskHumanTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  let waitSecondsArg: number | undefined;
  if (args.waitSeconds !== undefined) {
    const parsedWait = num(args.waitSeconds);
    if (parsedWait === undefined || parsedWait < 1 || parsedWait > 1800) {
      const errText = "waitSeconds: must be a number between 1 and 1800";
      return {
        isError: true,
        content: [{ type: "text", text: `Invalid ask_human arguments: ${errText}` }],
        structuredContent: { ok: false, error: errText },
      };
    }
    waitSecondsArg = parsedWait;
  }
  const waitSliceMs = resolveAskHumanWaitSliceMs(waitSecondsArg);
  if (args.promptId !== undefined) {
    const reattachPromptId =
      typeof args.promptId === "string" ? args.promptId.trim() : "";
    return await executeAskHumanReattach(reattachPromptId, waitSliceMs, options);
  }

  const resolvedQuestions = resolveAskHumanQuestions(args);
  if (!resolvedQuestions.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Invalid ask_human arguments: ${resolvedQuestions.error}`,
        },
      ],
      structuredContent: {
        ok: false,
        error: resolvedQuestions.error,
        ...(resolvedQuestions.remediation
          ? { remediation: resolvedQuestions.remediation }
          : {}),
      },
    };
  }

  const timeoutSeconds = num(args.timeoutSeconds);
  const rawTimeoutMs =
    timeoutSeconds !== undefined
      ? Math.round(timeoutSeconds * 1000)
      : DEFAULT_PROMPT_TTL_MS;
  const workspaceArg = str(args.workspace) ?? options.cwd ?? process.cwd();
  const explicitProject = str(args.project);
  const resolvedWorkspace = workspaceArg;
  // Only infer a project from local workspace markers — never the global
  // defaultProject (which may belong to an unrelated repo).
  const projectArg =
    explicitProject ?? inferLocalProjectId(resolvedWorkspace);

  const mockupIdArg = str(args.mockupId);
  const autoConsumeArg =
    typeof args.autoConsumeQueued === "boolean"
      ? args.autoConsumeQueued
      : undefined;

  const parsedInput = PromptBridgeCreateSchema.safeParse({
    ...(str(args.title) ? { title: str(args.title) } : {}),
    ...(str(args.summary) ? { summary: str(args.summary) } : {}),
    ...(args.kind === "question" || args.kind === "approval"
      ? { kind: args.kind }
      : {}),
    questions: resolvedQuestions.questions,
    ...(str(args.agentId) ? { agentId: str(args.agentId) } : {}),
    ...(str(args.agentLabel) ? { agentLabel: str(args.agentLabel) } : {}),
    ...(str(args.sessionId) ?? options.sessionId
      ? { sessionId: str(args.sessionId) ?? options.sessionId }
      : {}),
    ...(resolvedWorkspace ? { workspacePath: resolvedWorkspace } : {}),
    ...(projectArg ? { projectId: projectArg } : {}),
    ...(args.ide !== undefined &&
    (IDE_SOURCES as readonly string[]).includes(String(args.ide))
      ? { ide: args.ide as IdeSource }
      : options.clientIde
        ? { ide: options.clientIde }
        : {}),
    ...(mockupIdArg ? { mockupId: mockupIdArg } : {}),
    ...(autoConsumeArg !== undefined
      ? { autoConsumeQueued: autoConsumeArg }
      : {}),
    toolName: "ask_human",
    promptSource: "studio-mcp",
    timeoutMs: rawTimeoutMs,
  });

  if (!parsedInput.success) {
    const errText = parsedInput.error.issues
      .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
      .join("; ");
    return {
      isError: true,
      content: [{ type: "text", text: `Invalid ask_human arguments: ${errText}` }],
      structuredContent: { ok: false, error: errText },
    };
  }

  const input = parsedInput.data;
  const firstQ = input.questions[0];
  const isSingleFreeText =
    input.kind !== "approval" &&
    input.questions.length === 1 &&
    firstQ !== undefined &&
    (firstQ.type === undefined || firstQ.type === "text");
  const effectiveAutoConsume =
    input.autoConsumeQueued !== undefined
      ? input.autoConsumeQueued
      : isSingleFreeText;

  const callStartedAt = Date.now();
  const fallbackDeadlineMs = callStartedAt + input.timeoutMs;
  const useHttp =
    process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator;

  if (useHttp) {
    const baseUrl = getStudioHttpBaseUrl();

    if (input.mockupId && effectiveAutoConsume) {
      const chatProbe = createCombinedSignal(
        options.signal,
        ASK_HUMAN_CHAT_PROBE_TIMEOUT_MS,
      );
      let chatRes: Response | null = null;
      let chatHttpOffline = false;
      try {
        const qs = new URLSearchParams();
        qs.set("id", input.mockupId);
        qs.set("unreadOnly", "1");
        if (resolvedWorkspace) qs.set("workspace", resolvedWorkspace);
        if (projectArg) qs.set("project", projectArg);
        chatRes = await fetch(`${baseUrl}/api/mockups/chat?${qs.toString()}`, {
          headers: getStudioHttpHeaders(options),
          signal: chatProbe.signal,
        });
      } catch (err) {
        if (isHttpConnectionOfflineError(err)) {
          chatHttpOffline = true;
        }
      } finally {
        chatProbe.cleanup();
      }

      if (!chatHttpOffline && chatRes && chatRes.ok) {
        const chatJson = (await chatRes.json().catch(() => ({}))) as {
          mockup?: { id?: string; slug?: string };
          messages?: MockupChatMessage[];
        };
        const unread = (chatJson.messages ?? []).filter(
          (m) => m.role === "human" && m.unreadByAgent,
        );
        const resolvedId = chatJson.mockup?.id ?? input.mockupId;
        const resolvedSlug =
          chatJson.mockup?.slug ?? deriveMockupSlug(resolvedId);
        if (unread.length > 0) {
          const lastEpochMs = unread[unread.length - 1]!.epochMs;
          await fetch(`${baseUrl}/api/mockups/chat/read`, {
            method: "POST",
            headers: getStudioHttpHeaders(options, {
              "Content-Type": "application/json",
            }),
            body: JSON.stringify({
              id: resolvedId,
              ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
              ...(projectArg ? { project: projectArg } : {}),
              agentId: input.agentId ?? "agent",
              ...(input.agentLabel ? { agentLabel: input.agentLabel } : {}),
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              ...(input.ide ? { ide: input.ide } : {}),
              upToEpochMs: lastEpochMs,
            }),
            signal: AbortSignal.timeout(1000),
          }).catch(() => undefined);
          return formatQueuedMockupFeedbackResult({
            mockupId: resolvedId,
            slug: resolvedSlug,
            queuedMessages: unread,
          });
        }
      }
    }

    const createProbe = createCombinedSignal(
      options.signal,
      ASK_HUMAN_CREATE_TIMEOUT_MS,
    );
    let createRes: Response | null = null;
    let createErr: unknown = null;
    let httpOffline = false;
    try {
      createRes = await fetch(`${baseUrl}/api/prompts`, {
        method: "POST",
        headers: getStudioHttpHeaders(options, {
          "Content-Type": "application/json",
        }),
        body: JSON.stringify(input),
        signal: createProbe.signal,
      });
    } catch (err) {
      createErr = err;
      if (isHttpConnectionOfflineError(err)) {
        httpOffline = true;
      }
    } finally {
      createProbe.cleanup();
    }

    if (options.signal?.aborted) {
      // If the POST already landed, best-effort cancel the orphaned prompt.
      if (!httpOffline && createRes && createRes.ok) {
        try {
          const orphan = (await createRes.json()) as {
            prompt?: { id?: unknown };
          };
          const orphanId =
            typeof orphan.prompt?.id === "string" ? orphan.prompt.id : undefined;
          if (orphanId) {
            await cancelHttpPromptBestEffort(baseUrl, orphanId, "cancelled", options);
          }
        } catch {
          // ignore unreadable body
        }
      }
      return {
        isError: true,
        content: [{ type: "text", text: "ask_human cancelled before submission." }],
        structuredContent: { ok: false, status: "canceled" },
      };
    }

    if (createErr && !httpOffline) {
      if (input.mockupId) {
        const recProbe = createCombinedSignal(
          options.signal,
          ASK_HUMAN_RECOVERY_GET_TIMEOUT_MS,
        );
        try {
          const qs = new URLSearchParams();
          qs.set("mockupId", input.mockupId);
          if (resolvedWorkspace) qs.set("workspace", resolvedWorkspace);
          if (projectArg) qs.set("project", projectArg);
          const recRes = await fetch(`${baseUrl}/api/prompts?${qs.toString()}`, {
            headers: getStudioHttpHeaders(options),
            signal: recProbe.signal,
          });
          if (recRes.ok) {
            const recJson = (await recRes.json().catch(() => ({}))) as {
              prompts?: PendingHumanPrompt[];
            };
            const recovered = (recJson.prompts ?? []).find(
              (p) =>
                p.status === "pending" &&
                !p.supersededBy &&
                (p.mockupId?.toLowerCase() === input.mockupId!.toLowerCase() ||
                  p.mockupSlug?.toLowerCase() ===
                    deriveMockupSlug(input.mockupId!).toLowerCase()),
            );
            if (recovered) {
              const promptDeadlineMs = resolvePromptDeadlineMs(
                recovered,
                fallbackDeadlineMs,
              );
              const callDeadlineMs = Math.min(
                promptDeadlineMs,
                Date.now() + waitSliceMs,
              );
              return await waitForHttpPromptLoop({
                baseUrl,
                promptId: recovered.id,
                initialPrompt: recovered,
                promptDeadlineMs,
                callDeadlineMs,
                waitSliceMs,
                signal: options.signal,
                options,
              });
            }
          }
        } catch {
          // Fall through to retryable timeout result (never fallbackRequired: true)
        } finally {
          recProbe.cleanup();
        }
      }
      const timeoutReason = "Timed out waiting for Agent Studio HTTP server.";
      return {
        isError: true,
        content: [{ type: "text", text: timeoutReason }],
        structuredContent: {
          ok: false,
          status: "timeout",
          retryable: true,
          fallbackRequired: false,
          reason: timeoutReason,
        },
      };
    }

    if (!httpOffline && createRes) {
      let createJson: { ok?: boolean; error?: string; prompt?: PendingHumanPrompt } = {};
      try {
        createJson = (await createRes.json()) as typeof createJson;
      } catch {
        createJson = {};
      }
      if (!createRes.ok || !createJson.prompt) {
        const errMsg =
          createJson.error || `HTTP ${createRes.status} creating prompt`;
        return {
          isError: true,
          content: [{ type: "text", text: errMsg }],
          structuredContent: {
            ok: false,
            statusCode: createRes.status,
            error: errMsg,
          },
        };
      }

      const promptDeadlineMs = resolvePromptDeadlineMs(
        createJson.prompt,
        fallbackDeadlineMs,
      );
      const callDeadlineMs = Math.min(
        promptDeadlineMs,
        Date.now() + waitSliceMs,
      );
      return await waitForHttpPromptLoop({
        baseUrl,
        promptId: createJson.prompt.id,
        initialPrompt: createJson.prompt,
        promptDeadlineMs,
        callDeadlineMs,
        waitSliceMs,
        signal: options.signal,
        options,
      });
    }
  }

  // HTTP offline (or AGENT_STUDIO_MCP_NO_HTTP=1 / injected aggregator)
  let localMockupEntry: MockupEntry | null = null;
  let localUnreadFeedback: MockupChatMessage[] = [];
  if (input.mockupId) {
    localMockupEntry = await resolveLocalMockupForAskHuman(
      input.mockupId,
      resolvedWorkspace,
      projectArg,
    ).catch(() => null);
    if (localMockupEntry) {
      const unreadSummary = await readMockupChatSummary(localMockupEntry, {
        unreadOnly: true,
      }).catch(() => null);
      localUnreadFeedback = unreadSummary?.messages ?? [];
      if (localUnreadFeedback.length > 0 && effectiveAutoConsume) {
        const lastEpochMs =
          localUnreadFeedback[localUnreadFeedback.length - 1]!.epochMs;
        await markMockupChatRead(localMockupEntry, {
          agentId: input.agentId ?? "agent",
          upToEpochMs: lastEpochMs,
        }).catch(() => undefined);
        return formatQueuedMockupFeedbackResult({
          mockupId: localMockupEntry.id,
          slug: localMockupEntry.slug,
          queuedMessages: localUnreadFeedback,
        });
      }
    }
  }

  const aggregator = options.aggregator ?? getMcpAggregator();
  if (!aggregator.hasRecentMcpAppClient(15_000)) {
    const reason =
      "Agent Studio server is offline and no active MCP App client is attached; fall back to your native ask-user tool.";
    return {
      isError: true,
      content: [{ type: "text", text: reason }],
      structuredContent: {
        ok: false,
        status: "unavailable",
        fallbackRequired: true,
        reason,
      },
    };
  }

  const created = await aggregator.promptBridge.createPrompt(
    input,
    input.mockupId
      ? {
          resolvedMockupId: localMockupEntry?.id ?? input.mockupId,
          mockupSlug:
            localMockupEntry?.slug ?? deriveMockupSlug(input.mockupId),
          ...(localUnreadFeedback.length > 0
            ? { unreadFeedback: localUnreadFeedback }
            : {}),
        }
      : undefined,
  );
  if (!created.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: created.error }],
      structuredContent: {
        ok: false,
        statusCode: created.statusCode,
        error: created.error,
      },
    };
  }

  if (localMockupEntry) {
    const promptMsg = buildChatMessageRecord({
      mockupId: localMockupEntry.id,
      slug: localMockupEntry.slug,
      role: "agent",
      authorId: created.prompt.agentId,
      authorLabel: created.prompt.agentLabel,
      sessionId: created.prompt.sessionId,
      ide: created.prompt.ide,
      text: created.prompt.summary
        ? `${created.prompt.title}\n\n${created.prompt.summary}`
        : created.prompt.title,
      promptId: created.prompt.id,
      kind: "prompt",
      delivery: "logged",
      unreadByAgent: false,
      questions: created.prompt.questions,
    });
    await appendMockupChatMessage(localMockupEntry, promptMsg, {
      dedupeByPromptAndKind: { promptId: created.prompt.id, kind: "prompt" },
    }).catch(() => undefined);
  }

  const promptDeadlineMs = resolvePromptDeadlineMs(
    created.prompt,
    fallbackDeadlineMs,
  );
  const callDeadlineMs = Math.min(promptDeadlineMs, Date.now() + waitSliceMs);
  return await waitForLocalPromptLoop({
    aggregator,
    promptId: created.prompt.id,
    initialPrompt: created.prompt,
    promptDeadlineMs,
    callDeadlineMs,
    waitSliceMs,
    signal: options.signal,
  });
}

function formatWatchFeedbackReadyResult(body: {
  watchId: string;
  cursor: string;
  expiresAt: string;
  events: MockupFeedbackEvent[];
  watchedMockups: Array<{ id: string; slug: string; unreadCount: number }>;
  recommendedAction: string;
}): McpToolCallResult {
  const lines = body.events.map((ev) => {
    if (ev.trigger === "prompt_answered" && ev.answeredPrompt) {
      return `[${ev.slug}] Prompt answered (${ev.answeredPrompt.title}): ${ev.answeredPrompt.answerText}`;
    }
    if (ev.trigger === "feedback_file" && ev.feedbackDelta) {
      return `[${ev.slug}] Feedback file updated (${ev.feedbackDelta.path}): ${ev.feedbackDelta.tailPreview}`;
    }
    const msgsText = (ev.messages ?? [])
      .map((m) => {
        const meta = [m.viewport, m.elementContext?.selector]
          .filter(Boolean)
          .join(", ");
        return meta ? `[${meta}] ${m.text}` : m.text;
      })
      .join(" | ");
    return `[${ev.slug}] Chat feedback: ${msgsText || ev.summary}`;
  });
  return {
    content: [
      {
        type: "text",
        text: wrapUntrustedWorkspaceData("mockup-feedback", lines.join("\n\n")),
      },
    ],
    structuredContent: {
      ok: true,
      status: "feedback_ready",
      watchId: body.watchId,
      cursor: body.cursor,
      expiresAt: body.expiresAt,
      events: body.events,
      watchedMockups: body.watchedMockups,
      recommendedAction: body.recommendedAction,
    },
  };
}

async function executeWatchMockupFeedbackTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const parsed = MockupFeedbackWatchRequestSchema.safeParse(args);
  if (!parsed.success) {
    const errText = parsed.error.issues
      .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
      .join("; ");
    return {
      isError: true,
      content: [
        { type: "text", text: `Invalid watch_mockup_feedback arguments: ${errText}` },
      ],
      structuredContent: { ok: false, error: errText },
    };
  }

  const input = parsed.data;
  const resolvedWorkspace = input.workspace ?? options.cwd ?? process.cwd();
  const resolvedProject =
    input.project ?? inferLocalProjectId(resolvedWorkspace);
  const resolvedIde = input.ide ?? options.clientIde;
  const resolvedSessionId = input.sessionId ?? options.sessionId;
  const waitSliceMs = resolveAskHumanWaitSliceMs(
    args.waitSeconds !== undefined ? input.waitSeconds : undefined,
  );
  const timeoutMs = Math.round(input.timeoutSeconds * 1000);
  const callStartedAt = Date.now();
  const watchDeadlineMs = callStartedAt + timeoutMs;
  const callDeadlineMs = Math.min(watchDeadlineMs, callStartedAt + waitSliceMs);

  const useHttp =
    process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator;

  if (!useHttp) {
    const reason =
      "Agent Studio HTTP server is offline; cannot watch live mockup feedback.";
    return {
      isError: true,
      content: [{ type: "text", text: reason }],
      structuredContent: {
        ok: false,
        status: "unavailable",
        fallbackRequired: true,
        reason,
      },
    };
  }

  const baseUrl = getStudioHttpBaseUrl();
  let currentWatchId = input.watchId;
  let currentCursor = input.cursor;
  let effectiveDeadlineMs = watchDeadlineMs;

  while (true) {
    if (options.signal?.aborted) {
      return {
        isError: true,
        content: [{ type: "text", text: "watch_mockup_feedback canceled." }],
        structuredContent: {
          ok: false,
          status: "canceled",
          ...(currentWatchId ? { watchId: currentWatchId } : {}),
          ...(currentCursor ? { cursor: currentCursor } : {}),
        },
      };
    }

    const now = Date.now();
    const remainingWatchMs = effectiveDeadlineMs - now;
    const remainingCallMs = callDeadlineMs - now;
    const effectiveRemaining =
      remainingCallMs > 0 ? remainingCallMs : Math.max(0, remainingWatchMs);
    const waitSlice = Math.min(
      20_000,
      Math.max(50, effectiveRemaining > 0 ? effectiveRemaining : 50),
    );
    const probeTimeoutMs = Math.max(
      WATCH_MOCKUP_PROBE_TIMEOUT_MS,
      waitSlice + 5_000,
    );
    const pollSig = createCombinedSignal(options.signal, probeTimeoutMs);

    let res: Response;
    try {
      res = await fetch(`${baseUrl}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: getStudioHttpHeaders(options, {
          "Content-Type": "application/json",
        }),
        body: JSON.stringify({
          ...(currentWatchId ? { watchId: currentWatchId } : {}),
          ...(input.mockupId ? { mockupId: input.mockupId } : {}),
          ...(resolvedProject ? { project: resolvedProject } : {}),
          ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
          ...(resolvedIde ? { ide: resolvedIde } : {}),
          ...(input.sinceEpochMs !== undefined
            ? { sinceEpochMs: input.sinceEpochMs }
            : {}),
          ...(currentCursor ? { cursor: currentCursor } : {}),
          timeoutSeconds: input.timeoutSeconds,
          waitSeconds: Math.max(1, Math.ceil(waitSlice / 1000)),
          waitMs: waitSlice,
          autoMarkRead: input.autoMarkRead,
          agentId: input.agentId,
          agentLabel: input.agentLabel,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        }),
        signal: pollSig.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: "watch_mockup_feedback canceled." }],
          structuredContent: {
            ok: false,
            status: "canceled",
            ...(currentWatchId ? { watchId: currentWatchId } : {}),
            ...(currentCursor ? { cursor: currentCursor } : {}),
          },
        };
      }
      if (isHttpConnectionOfflineError(err)) {
        const reason =
          "Agent Studio HTTP server is offline; cannot watch live mockup feedback.";
        return {
          isError: true,
          content: [{ type: "text", text: reason }],
          structuredContent: {
            ok: false,
            status: "unavailable",
            fallbackRequired: true,
            reason,
          },
        };
      }
      const timeoutReason =
        "Timed out waiting for Agent Studio HTTP server while watching mockup feedback.";
      return {
        isError: true,
        content: [{ type: "text", text: timeoutReason }],
        structuredContent: {
          ok: false,
          status: "timeout",
          retryable: true,
          fallbackRequired: false,
          reason: timeoutReason,
          ...(currentWatchId ? { watchId: currentWatchId } : {}),
          ...(currentCursor ? { cursor: currentCursor } : {}),
        },
      };
    } finally {
      pollSig.cleanup();
    }

    const resJson = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      status?: "feedback_ready" | "pending" | "expired" | "canceled";
      watchId?: string;
      cursor?: string;
      expiresAt?: string;
      events?: MockupFeedbackEvent[];
      watchedMockups?: Array<{ id: string; slug: string; unreadCount: number }>;
      recommendedAction?: string;
    };

    if (!res.ok) {
      const errMsg =
        resJson.error || `HTTP ${res.status} watching mockup feedback`;
      return {
        isError: true,
        content: [{ type: "text", text: errMsg }],
        structuredContent: {
          ok: false,
          statusCode: res.status,
          error: errMsg,
        },
      };
    }

    if (resJson.watchId) currentWatchId = resJson.watchId;
    if (resJson.cursor) currentCursor = resJson.cursor;
    if (resJson.expiresAt) {
      const parsedExp = Date.parse(resJson.expiresAt);
      if (Number.isFinite(parsedExp)) effectiveDeadlineMs = parsedExp;
    }

    if (resJson.status === "feedback_ready" && Array.isArray(resJson.events)) {
      return formatWatchFeedbackReadyResult({
        watchId: currentWatchId ?? "",
        cursor: currentCursor ?? "",
        expiresAt: resJson.expiresAt ?? "",
        events: resJson.events,
        watchedMockups: resJson.watchedMockups ?? [],
        recommendedAction:
          resJson.recommendedAction ?? "dispatch_ux_designer",
      });
    }

    if (resJson.status === "expired" || resJson.status === "canceled") {
      return {
        content: [
          {
            type: "text",
            text: `Mockup feedback watch ${resJson.status} (watchId=${currentWatchId ?? ""}).`,
          },
        ],
        structuredContent: {
          ok: true,
          status: resJson.status,
          watchId: currentWatchId ?? "",
          cursor: currentCursor ?? "",
          ...(resJson.expiresAt ? { expiresAt: resJson.expiresAt } : {}),
          events: [],
          watchedMockups: resJson.watchedMockups ?? [],
          recommendedAction: resJson.recommendedAction ?? "complete",
        },
      };
    }

    // status === "pending"
    const nowAfter = Date.now();
    if (
      nowAfter >= callDeadlineMs &&
      effectiveDeadlineMs - nowAfter > PENDING_CHECKPOINT_EXPIRY_BUFFER_MS
    ) {
      const watchIdOut = currentWatchId ?? "";
      const cursorOut = currentCursor ?? "";
      return {
        content: [
          {
            type: "text",
            text:
              `Still watching mockup feedback (watchId=${watchIdOut}). ` +
              `Call watch_mockup_feedback again with {"watchId":"${watchIdOut}","cursor":"${cursorOut}"} to keep watching without missing events.`,
          },
        ],
        structuredContent: {
          ok: true,
          status: "pending",
          watchId: watchIdOut,
          cursor: cursorOut,
          ...(resJson.expiresAt ? { expiresAt: resJson.expiresAt } : {}),
          watchedMockups: resJson.watchedMockups ?? [],
          recommendedAction: "reattach_watch",
        },
      };
    }
  }
}

async function executeAppAnswerPromptTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const promptId = str(args.promptId);
  if (!promptId) {
    return {
      isError: true,
      content: [{ type: "text", text: "Missing promptId" }],
      structuredContent: { ok: false, error: "Missing promptId" },
    };
  }
  const parsed = PromptBridgeAnswerSchema.safeParse({
    answerText: args.answerText,
    ...(args.answers !== undefined ? { answers: args.answers } : {}),
    ...(str(args.responder) ? { responder: str(args.responder) } : {}),
  });
  if (!parsed.success) {
    const errMsg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
      .join("; ");
    return {
      isError: true,
      content: [{ type: "text", text: errMsg }],
      structuredContent: { ok: false, error: errMsg },
    };
  }

  const useHttp =
    process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator;
  if (useHttp) {
    try {
      const res = await fetch(
        `${getStudioHttpBaseUrl()}/api/prompts/${encodeURIComponent(promptId)}/answer`,
        {
          method: "POST",
          headers: getStudioHttpHeaders(options, {
            "Content-Type": "application/json",
          }),
          body: JSON.stringify(parsed.data),
          signal: AbortSignal.timeout(1000),
        },
      );
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (res.status !== 404) {
        if (res.ok) {
          return {
            content: [{ type: "text", text: `Answered prompt ${promptId}.` }],
            structuredContent: { ok: true, prompt: data.prompt },
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                typeof data.error === "string"
                  ? data.error
                  : `HTTP ${res.status} answering prompt`,
            },
          ],
          structuredContent: { ok: false, ...data },
        };
      }
    } catch {
      // HTTP offline; fall back to local promptBridge.
    }
  }

  const aggregator = options.aggregator ?? getMcpAggregator();
  const res = aggregator.promptBridge.answerPrompt(promptId, parsed.data);
  if (!res.ok) {
    if (res.notFound) {
      return {
        isError: true,
        content: [{ type: "text", text: "Prompt not found" }],
        structuredContent: { ok: false, error: "Prompt not found" },
      };
    }
    return {
      isError: true,
      content: [{ type: "text", text: `Prompt already ${res.status}` }],
      structuredContent: {
        ok: false,
        conflict: true,
        status: res.status,
        error: `Prompt already ${res.status}`,
        prompt: res.prompt,
      },
    };
  }
  return {
    content: [{ type: "text", text: `Answered prompt ${promptId}.` }],
    structuredContent: { ok: true, prompt: res.prompt },
  };
}

async function executeAppCancelPromptTool(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpToolCallResult> {
  const promptId = str(args.promptId);
  if (!promptId) {
    return {
      isError: true,
      content: [{ type: "text", text: "Missing promptId" }],
      structuredContent: { ok: false, error: "Missing promptId" },
    };
  }
  const parsed = PromptBridgeCancelSchema.safeParse({
    ...(str(args.reason) ? { reason: str(args.reason) } : {}),
  });
  if (!parsed.success) {
    const errMsg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
      .join("; ");
    return {
      isError: true,
      content: [{ type: "text", text: errMsg }],
      structuredContent: { ok: false, error: errMsg },
    };
  }

  const useHttp =
    process.env.AGENT_STUDIO_MCP_NO_HTTP !== "1" && !options.aggregator;
  if (useHttp) {
    try {
      const res = await fetch(
        `${getStudioHttpBaseUrl()}/api/prompts/${encodeURIComponent(promptId)}/cancel`,
        {
          method: "POST",
          headers: getStudioHttpHeaders(options, {
            "Content-Type": "application/json",
          }),
          body: JSON.stringify(parsed.data),
          signal: AbortSignal.timeout(1000),
        },
      );
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (res.status !== 404) {
        if (res.ok) {
          return {
            content: [{ type: "text", text: `Canceled prompt ${promptId}.` }],
            structuredContent: { ok: true, prompt: data.prompt },
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                typeof data.error === "string"
                  ? data.error
                  : `HTTP ${res.status} canceling prompt`,
            },
          ],
          structuredContent: { ok: false, ...data },
        };
      }
    } catch {
      // HTTP offline; fall back to local promptBridge.
    }
  }

  const aggregator = options.aggregator ?? getMcpAggregator();
  const res = aggregator.promptBridge.cancelPrompt(promptId, parsed.data.reason);
  if (!res.ok) {
    if (res.notFound) {
      return {
        isError: true,
        content: [{ type: "text", text: "Prompt not found" }],
        structuredContent: { ok: false, error: "Prompt not found" },
      };
    }
    return {
      isError: true,
      content: [{ type: "text", text: `Prompt already ${res.status}` }],
      structuredContent: {
        ok: false,
        conflict: true,
        status: res.status,
        error: `Prompt already ${res.status}`,
        prompt: res.prompt,
      },
    };
  }
  return {
    content: [{ type: "text", text: `Canceled prompt ${promptId}.` }],
    structuredContent: { ok: true, prompt: res.prompt },
  };
}

export async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  options: McpServerOptions = {},
): Promise<McpToolCallResult> {
  if (MUTATING_APP_TOOLS.has(name)) {
    const sessionState = options.sessionState;
    const providedToken =
      typeof args._appToken === "string" ? args._appToken.trim() : "";
    const authorized =
      Boolean(sessionState?.uiResourceServed) &&
      providedToken.length > 0 &&
      verifyTokenTimingSafe(providedToken, sessionState!.appToken);
    if (!authorized) {
      const errMsg = `Unauthorized: ${name} requires a valid _appToken from an active MCP App session (resources/read).`;
      return {
        isError: true,
        content: [{ type: "text", text: errMsg }],
        structuredContent: {
          ok: false,
          errorCode: "APP_TOKEN_UNAUTHORIZED",
          error: errMsg,
        },
      };
    }
  }

  try {
    switch (name) {
      case "projects":
        return await executeProjectsTool(args, options);
      case "board":
        return await executeBoardTool(args, options);
      case "testrun":
        return await executeTestrunTool(args, options);
      case "telemetry":
        return await executeTelemetryTool(args, options);
      case "open_studio":
        return await executeOpenStudioTool(args, options);
      case "ask_human":
        return await executeAskHumanTool(args, options);
      case "watch_mockup_feedback":
        return await executeWatchMockupFeedbackTool(args, options);
      case "context_pool":
        return await executeContextPoolTool(args, options);
      case "app_get_state":
        return await executeAppGetStateTool(args, options);
      case "app_get_event_body":
        return await executeAppGetEventBodyTool(args, options);
      case "app_get_session_media":
        return await executeAppGetSessionMediaTool(args, options);
      case "app_get_board":
        return await executeAppGetBoardTool(args, options);
      case "app_get_team":
        return await executeAppGetTeamTool(args, options);
      case "app_get_doctor":
        return await executeAppGetDoctorTool(args, options);
      case "app_send_test_event":
        return await executeAppSendTestEventTool(args, options);
      case "app_answer_prompt":
        return await executeAppAnswerPromptTool(args, options);
      case "app_cancel_prompt":
        return await executeAppCancelPromptTool(args, options);
      case "app_get_usage_insights":
        return await executeAppGetUsageInsightsTool(args, options);
      case "app_get_workspace_status":
        return await executeAppGetWorkspaceStatusTool(args, options);
      case "app_get_context_pool":
        return await executeAppGetContextPoolTool(args, options);
      case "app_pack_context_pool":
        return await executeAppPackContextPoolTool(args, options);
      case "app_invalidate_context_pool":
        return await executeAppInvalidateContextPoolTool(args, options);
      default:
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
        };
    }
  } catch (err) {
    if (err instanceof WorkspaceNotConfiguredError) {
      const text = [
        err.status.friendlyMessage,
        ...err.status.nextSteps,
      ].join("\n");
      return {
        isError: true,
        content: [{ type: "text", text }],
        structuredContent: {
          ok: false,
          errorCode: err.code,
          message: err.status.friendlyMessage,
          workspaceStatus: err.status,
        },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    // Best-effort telemetry for rejected QA gate / tool errors when project resolves
    if (name === "board" || name === "testrun") {
      try {
        const project = resolveProject(
          resolveProjectArg(args.project, options.defaultProject),
          options.cwd,
        );
        const event = buildTelemetryEvent({
          project,
          sessionId: str(args.sessionId) ?? options.sessionId,
          ide: asIdeSource(args.ide),
          agentId: str(args.actor) ?? "mcp-agent",
          kind: "tool_end",
          toolName: name,
          summary: `${name}.${str(args.op) ?? "unknown"} error: ${message}`,
          payload: {
            tool: name,
            op: str(args.op),
            isError: true,
            error: message,
          },
        });
        await appendProjectTelemetry(project.root, event);
      } catch {
        // Ignore telemetry failure on error path.
      }
    }
    return {
      isError: true,
      content: [{ type: "text", text: message }],
    };
  }
}

export async function handleJsonRpcMessage(
  msg: JsonRpcRequest,
  options: McpServerOptions = {},
): Promise<JsonRpcResponse | null> {
  const hasId = msg.id !== undefined;
  const id = msg.id ?? null;

  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  // Notifications have no id and must not receive a response.
  if (!hasId) {
    return null;
  }

  switch (msg.method) {
    case "initialize": {
      const requestedVersion =
        msg.params && typeof msg.params.protocolVersion === "string"
          ? msg.params.protocolVersion
          : MCP_PROTOCOL_VERSION;
      const clientInfo =
        msg.params &&
        typeof msg.params.clientInfo === "object" &&
        msg.params.clientInfo !== null
          ? (msg.params.clientInfo as { name?: unknown })
          : undefined;
      const clientIde = mapMcpClientNameToIde(
        typeof clientInfo?.name === "string" ? clientInfo.name : undefined,
      );
      if (clientIde) {
        options.clientIde = clientIde;
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            requestedVersion === MCP_PROTOCOL_VERSION
              ? requestedVersion
              : MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: MCP_SERVER_INFO,
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "resources/list":
      return {
        jsonrpc: "2.0",
        id,
        result: { resources: MCP_RESOURCES },
      };

    case "resources/read": {
      const params = msg.params ?? {};
      const uri = typeof params.uri === "string" ? params.uri : "";
      if (uri !== MCP_APP_RESOURCE_URI) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Unknown resource URI: ${uri || "(empty)"}`,
          },
        };
      }
      try {
        const rawHtml = await readMcpAppHtml();
        const sessionState = options.sessionState;
        const html = sessionState
          ? injectAppTokenMeta(rawHtml, sessionState.appToken)
          : rawHtml;
        if (sessionState) {
          sessionState.uiResourceServed = true;
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: MCP_APP_RESOURCE_URI,
                mimeType: MCP_APP_MIME_TYPE,
                text: html,
                _meta: {
                  ui: {
                    prefersBorder: false,
                    csp: MCP_APP_CSP,
                  },
                },
              },
            ],
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };

    case "tools/call": {
      const params = msg.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs =
        params.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing tool name in tools/call" },
        };
      }

      const result = await dispatchToolCall(toolName, toolArgs, options);
      return {
        jsonrpc: "2.0",
        id,
        result,
      };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      };
  }
}

export async function startMcpStdioServer(
  options: McpServerOptions = {},
): Promise<void> {
  const sessionOptions: McpServerOptions = {
    ...options,
    sessionState: options.sessionState ?? createMcpSessionState(),
  };
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let queue: Promise<void> = Promise.resolve();
  const inFlightRequests = new Map<string, AbortController>();
  const activeTasks = new Set<Promise<void>>();
  let stdinClosed = false;

  const writeLine = (payload: unknown): void => {
    process.stdout.write(JSON.stringify(payload) + "\n");
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      queue = queue.then(() => {
        writeLine({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${errMsg}` },
        });
      });
      return;
    }

    if (parsed.method === "notifications/cancelled") {
      const reqId = parsed.params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const ac = inFlightRequests.get(String(reqId));
        if (ac) {
          ac.abort(
            typeof parsed.params?.reason === "string"
              ? parsed.params.reason
              : "cancelled",
          );
        }
      }
      return;
    }

    const offQueueToolName =
      parsed.method === "tools/call" &&
      (parsed.params?.name === "ask_human" ||
        parsed.params?.name === "watch_mockup_feedback") &&
      parsed.id !== undefined
        ? parsed.params.name
        : null;

    if (offQueueToolName) {
      const reqKey = String(parsed.id);
      const ac = new AbortController();
      inFlightRequests.set(reqKey, ac);
      const outerSignal = options.signal;
      const onOuterAbort = (): void => {
        ac.abort(outerSignal?.reason ?? "aborted");
      };
      if (outerSignal) {
        if (outerSignal.aborted) {
          onOuterAbort();
        } else {
          outerSignal.addEventListener("abort", onOuterAbort, { once: true });
        }
      }
      const meta =
        parsed.params &&
        typeof parsed.params._meta === "object" &&
        parsed.params._meta !== null &&
        !Array.isArray(parsed.params._meta)
          ? (parsed.params._meta as Record<string, unknown>)
          : undefined;
      const progressToken =
        meta &&
        (typeof meta.progressToken === "string" ||
          typeof meta.progressToken === "number")
          ? meta.progressToken
          : undefined;
      let progressTick = 0;
      const progressMsg =
        offQueueToolName === "watch_mockup_feedback"
          ? "Watching for mockup feedback in Agent Studio…"
          : "Waiting for user answer in Agent Studio…";
      const progressTimer =
        progressToken !== undefined
          ? setInterval(() => {
              if (ac.signal.aborted || stdinClosed) return;
              progressTick++;
              writeLine({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: progressTick,
                  message: progressMsg,
                },
              });
            }, 20_000)
          : null;
      progressTimer?.unref();

      const task = (async () => {
        try {
          const resp = await handleJsonRpcMessage(parsed, {
            ...sessionOptions,
            signal: ac.signal,
          });
          if (resp !== null && !ac.signal.aborted && !stdinClosed) {
            writeLine(resp);
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[agent-studio mcp] internal error: ${errMsg}\n`);
          if (!ac.signal.aborted && !stdinClosed) {
            writeLine({
              jsonrpc: "2.0",
              id: parsed.id ?? null,
              error: { code: -32603, message: `Internal error: ${errMsg}` },
            });
          }
        } finally {
          if (progressTimer) {
            clearInterval(progressTimer);
          }
          outerSignal?.removeEventListener("abort", onOuterAbort);
          inFlightRequests.delete(reqKey);
        }
      })();
      activeTasks.add(task);
      void task.finally(() => {
        activeTasks.delete(task);
      });
      return;
    }

    queue = queue.then(async () => {
      try {
        const resp = await handleJsonRpcMessage(parsed, sessionOptions);
        if (resp !== null) {
          writeLine(resp);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[agent-studio mcp] internal error: ${errMsg}\n`);
        if (parsed.id !== undefined) {
          writeLine({
            jsonrpc: "2.0",
            id: parsed.id ?? null,
            error: { code: -32603, message: `Internal error: ${errMsg}` },
          });
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => {
      stdinClosed = true;
      for (const ac of inFlightRequests.values()) {
        ac.abort("stdin_closed");
      }
      Promise.allSettled([queue, ...activeTasks]).finally(() => {
        if (lazyAggregator) {
          lazyAggregator.dispose();
          lazyAggregator = null;
        }
        resolve();
      });
    });
  });
}
