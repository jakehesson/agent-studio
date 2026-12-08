import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assertContainedPath } from "../compiler/shared.js";
import {
  estimateCostUsd,
  resolveModelPricing,
  usdToComputeCredits,
  usdToDeciCredits,
} from "../models/pricing.js";
import {
  DEFAULT_MODEL_INDEX,
  type ModelCatalogEntry,
  type ModelIndex,
  type ModelTier,
} from "../schema/model-index.js";
import type {
  ActionableEfficiencyInsight,
  AgentBreakdownEntry,
  AgentStatus,
  ContextHealthSummary,
  DelegationEfficiencySummary,
  EfficiencyInsight,
  IdeBenchmarkEntry,
  IdeSource,
  InsightCategory,
  RecentSessionInsightRow,
  RetrospectiveBaseline,
  RetrospectiveDeltas,
  RetrospectiveRecordSummary,
  RetrospectiveRoleComparisonEntry,
  RoleBenchmarkEntry,
  SessionRetrospectivePacket,
  SessionUsageBreakdown,
  SessionUsageSource,
  ToolChurnEntry,
  UsageInsightsResponse,
  UsageInsightsScope,
  UsageInsightsSummary,
  UsageInsightsWindow,
  UsageTrendBucket,
  WorkCategoryId,
} from "../schema/telemetry.js";
import {
  aggregateBreakdownsFromSnapshots,
  classifyEventWorkCategory,
  computeEventWeight,
} from "./breakdown.js";
import type { TeamDetails } from "./definitions.js";
import type {
  DiscoveredSession,
  EnrichedEvent,
  RichAgentNode,
  RichSessionSnapshot,
} from "./types.js";

import {
  MAX_RETROSPECTIVE_FILE_BYTES,
  readBoundedRegularFile,
} from "./redact.js";

export const MAX_INSIGHTS_SESSIONS = 100;
export const DEFAULT_INSIGHTS_LIMIT = 50;
export const INSIGHTS_CONCURRENCY = 4;
export const MAX_RETROSPECTIVE_FILES_LIMIT = 50;
export const DEFAULT_RETROSPECTIVE_FILES_LIMIT = 20;

const ROUTINE_CATEGORIES = new Set<WorkCategoryId>([
  "exploration_reads",
  "shell_build_tests",
  "board_mcp_workflow",
]);

const TIER_RANK: Record<ModelTier, number> = {
  fast: 0,
  balanced: 1,
  reasoning: 2,
};

const UTC_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export class RetrospectiveContainmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetrospectiveContainmentError";
  }
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function round6(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function isErrorEvent(ev: EnrichedEvent): boolean {
  return Boolean(
    ev.isError || ev.status === "error" || ev.status === "denied",
  );
}

function normalizeChurnSignature(ev: EnrichedEvent): string {
  const tool = (ev.toolName ?? "").trim().toLowerCase();
  const sum = (ev.summary ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 120);
  return `${ev.agentId}::${tool}::${sum}`;
}

function slugifyRoleKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeRoleKey(
  agentId: string,
  label?: string,
  role?: string,
  knownRoles?: ReadonlySet<string>,
): string {
  const idSlug = slugifyRoleKey(agentId);
  if (!idSlug || idSlug === "root") return "root";

  if (knownRoles?.has(idSlug)) return idSlug;

  // Strip instance suffixes such as "qa-validator-2" or "backend-engineer-abc12"
  const stripped = idSlug.replace(/[-_](?:\d+|[0-9a-f]{4,})$/i, "");
  if (stripped && knownRoles?.has(stripped)) return stripped;

  if (label) {
    const labelSlug = slugifyRoleKey(label);
    if (labelSlug && knownRoles?.has(labelSlug)) return labelSlug;
  }
  if (role) {
    const roleSlug = slugifyRoleKey(role);
    if (roleSlug && knownRoles?.has(roleSlug)) return roleSlug;
  }

  return stripped && knownRoles?.has(stripped) ? stripped : idSlug;
}

/**
 * Builds a lookup map of configured role tiers from workspace `.agent-team/`
 * details merged over `DEFAULT_MODEL_INDEX.roleRecommendations`.
 */
export function buildConfiguredRoleTierMap(
  team?: TeamDetails | null,
): Map<string, ModelTier> {
  const tiers = new Map<string, ModelTier>();
  for (const [roleId, rec] of Object.entries(
    DEFAULT_MODEL_INDEX.roleRecommendations,
  )) {
    const key = slugifyRoleKey(roleId);
    if (key) {
      tiers.set(key, rec.tier);
    }
  }
  if (team?.roster) {
    for (const r of team.roster) {
      const key = slugifyRoleKey(r.id);
      if (!key) continue;
      const tier =
        r.modelTier ??
        r.resolvedModels?.antigravity?.tier ??
        r.resolvedModels?.["claude-code"]?.tier ??
        r.resolvedModels?.["copilot-vscode"]?.tier;
      if (tier) {
        tiers.set(key, tier);
      }
    }
  }
  return tiers;
}

function getSnapshotTimestampMs(
  snap: RichSessionSnapshot,
  discovered?: DiscoveredSession,
): number {
  const parsed = Date.parse(snap.updatedAt);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  if (discovered && Number.isFinite(discovered.mtimeMs) && discovered.mtimeMs > 0) {
    return discovered.mtimeMs;
  }
  if (snap.events.length > 0) {
    const last = snap.events[snap.events.length - 1]!.epoch;
    if (Number.isFinite(last) && last > 0) return last * 1000;
  }
  return Date.now();
}

function formatTrendBucket(
  tsMs: number,
  window: UsageInsightsWindow,
): { bucketKey: string; label: string } {
  const d = new Date(tsMs);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  if (window === "24h") {
    const hh = String(d.getUTCHours()).padStart(2, "0");
    return {
      bucketKey: `${yyyy}-${mm}-${dd}T${hh}:00Z`,
      label: `${hh}:00`,
    };
  }
  const monthLabel = UTC_MONTHS[d.getUTCMonth()] ?? "Jan";
  return {
    bucketKey: `${yyyy}-${mm}-${dd}`,
    label: `${monthLabel} ${dd}`,
  };
}

function getSnapshotBreakdown(
  snap: RichSessionSnapshot,
  modelCatalog?: readonly ModelCatalogEntry[] | ModelIndex,
): SessionUsageBreakdown {
  if (snap.usage?.breakdown) {
    return snap.usage.breakdown;
  }
  return aggregateBreakdownsFromSnapshots({
    snapshots: [snap],
    modelCatalog,
  }).breakdown;
}

function computeSessionDurationSeconds(snap: RichSessionSnapshot): number {
  if (snap.events.length < 2) return 0;
  let minEp = Infinity;
  let maxEp = -Infinity;
  for (const ev of snap.events) {
    if (Number.isFinite(ev.epoch)) {
      if (ev.epoch < minEp) minEp = ev.epoch;
      if (ev.epoch > maxEp) maxEp = ev.epoch;
    }
  }
  if (!Number.isFinite(minEp) || !Number.isFinite(maxEp) || maxEp <= minEp) {
    return 0;
  }
  return Math.max(0, Math.round(maxEp - minEp));
}

function isHandoffEvent(ev: EnrichedEvent): boolean {
  if (ev.kind === "message") {
    const pType =
      typeof ev.payload?.type === "string"
        ? ev.payload.type.trim().toLowerCase()
        : "";
    if (pType === "handoff") return true;
  }
  if (ev.kind === "board_mutation") {
    const opStr =
      typeof ev.payload?.op === "string" ? ev.payload.op : "";
    const text = `${opStr} ${ev.summary ?? ""}`.toLowerCase();
    if (/\bhandoff\b|\bsplit\b|task_split/.test(text)) {
      return true;
    }
  }
  return false;
}

function findFirstDriftCrossingEpoch(
  snap: RichSessionSnapshot,
  orderedEvents: readonly EnrichedEvent[],
): number | null {
  const defaultWindow = 200_000;
  const agentWindowById = new Map<string, number>();
  for (const ag of snap.agents) {
    if (ag.usage?.contextWindow && ag.usage.contextWindow > 0) {
      agentWindowById.set(ag.id, ag.usage.contextWindow);
    }
  }

  for (const ev of orderedEvents) {
    const explicitPct =
      typeof ev.payload?.contextPercent === "number" &&
      Number.isFinite(ev.payload.contextPercent)
        ? ev.payload.contextPercent
        : undefined;
    if (explicitPct !== undefined && explicitPct >= 55) {
      return ev.epoch;
    }
    if (ev.payload?.isPreCompact === true) {
      return ev.epoch;
    }
    const hookEv =
      typeof ev.payload?.hookEvent === "string"
        ? ev.payload.hookEvent.toLowerCase()
        : "";
    if (hookEv === "precompact") {
      return ev.epoch;
    }
    if (ev.usageDelta) {
      const win =
        (ev.usageDelta.contextWindow && ev.usageDelta.contextWindow > 0
          ? ev.usageDelta.contextWindow
          : undefined) ??
        agentWindowById.get(ev.agentId) ??
        defaultWindow;
      const ctxTok =
        typeof ev.usageDelta.contextTokens === "number" &&
        Number.isFinite(ev.usageDelta.contextTokens)
          ? ev.usageDelta.contextTokens
          : typeof ev.usageDelta.inputTokens === "number"
            ? ev.usageDelta.inputTokens +
              (ev.usageDelta.cachedTokens ?? 0) +
              (ev.usageDelta.outputTokens ?? 0)
            : 0;
      if (win > 0 && (ctxTok / win) * 100 >= 55) {
        return ev.epoch;
      }
    }
  }
  return null;
}

interface SessionDerivedAnalysis {
  snapshot: RichSessionSnapshot;
  discovered?: DiscoveredSession;
  breakdown: SessionUsageBreakdown;
  tsMs: number;
  durationSeconds: number;
  isMultiAgent: boolean;
  agentNodes: RichAgentNode[];
  toolCalls: number;
  toolErrors: number;
  peakContextPercent: number;
  handoffsRecorded: number;
  isUnhandledDrift: boolean;
  unhandledCompactZone: boolean;
  cacheSavingsUsd: number;
  potentialSavingsUsd: number;
}

interface MutableToolChurnAcc {
  toolName: string;
  category: WorkCategoryId;
  calls: number;
  errors: number;
  repeatBurstCount: number;
  twoStrikeViolations: number;
  affectedAgents: Set<string>;
  estimatedWasteTokens: number;
}

function analyzeToolChurnAcrossSessions(
  analyses: readonly SessionDerivedAnalysis[],
): ToolChurnEntry[] {
  const toolMap = new Map<string, MutableToolChurnAcc>();

  const ensureTool = (
    rawName: string,
    ev: EnrichedEvent,
  ): MutableToolChurnAcc => {
    const cleanName = rawName.trim();
    const key = cleanName.toLowerCase();
    let acc = toolMap.get(key);
    if (!acc) {
      acc = {
        toolName: cleanName,
        category: classifyEventWorkCategory(ev),
        calls: 0,
        errors: 0,
        repeatBurstCount: 0,
        twoStrikeViolations: 0,
        affectedAgents: new Set(),
        estimatedWasteTokens: 0,
      };
      toolMap.set(key, acc);
    }
    return acc;
  };

  for (const item of analyses) {
    const ordered = [...item.snapshot.events].sort((a, b) => a.epoch - b.epoch);
    const repeatCounts = new Map<string, { count: number; toolKey: string; display: string; sampleEv: EnrichedEvent; agentId: string }>();
    const consecutiveErrors = new Map<string, { count: number; violated: boolean }>();
    const seenErrorCallIds = new Set<string>();
    const startedCallIds = new Set<string>();
    const sessionToolCalls = new Map<string, number>();
    const sessionToolErrors = new Map<string, number>();
    const sessionToolRepeatBursts = new Map<string, number>();
    const sessionToolWeights = new Map<string, number>();
    let totalSessionWeight = 0;

    for (const ev of ordered) {
      if (
        ev.kind !== "tool_start" &&
        ev.kind !== "tool_end" &&
        ev.kind !== "board_mutation"
      ) {
        continue;
      }
      const rawTool = ev.toolName?.trim();
      if (!rawTool) continue;
      const key = rawTool.toLowerCase();
      const acc = ensureTool(rawTool, ev);
      const w = computeEventWeight(ev);
      sessionToolWeights.set(key, (sessionToolWeights.get(key) ?? 0) + w);
      totalSessionWeight += w;

      if (ev.kind === "tool_start" || ev.kind === "board_mutation") {
        acc.calls += 1;
        sessionToolCalls.set(key, (sessionToolCalls.get(key) ?? 0) + 1);
        if (ev.toolCallId) {
          startedCallIds.add(ev.toolCallId);
        }
        const sig = normalizeChurnSignature(ev);
        const prev = repeatCounts.get(sig);
        if (prev) {
          prev.count += 1;
        } else {
          repeatCounts.set(sig, {
            count: 1,
            toolKey: key,
            display: rawTool,
            sampleEv: ev,
            agentId: ev.agentId,
          });
        }
      }

      const isErr = isErrorEvent(ev);
      const callErrKey = ev.toolCallId
        ? `${ev.agentId}::${key}::${ev.toolCallId}`
        : undefined;
      const alreadyCountedErr =
        callErrKey !== undefined && seenErrorCallIds.has(callErrKey);

      const streakKey = `${ev.agentId}::${key}`;
      if (isErr && !alreadyCountedErr) {
        if (callErrKey) seenErrorCallIds.add(callErrKey);
        acc.errors += 1;
        acc.affectedAgents.add(ev.agentId);
        sessionToolErrors.set(key, (sessionToolErrors.get(key) ?? 0) + 1);

        if (
          ev.kind === "tool_end" &&
          (!ev.toolCallId || !startedCallIds.has(ev.toolCallId)) &&
          (sessionToolCalls.get(key) ?? 0) < (sessionToolErrors.get(key) ?? 0)
        ) {
          acc.calls += 1;
          sessionToolCalls.set(key, (sessionToolCalls.get(key) ?? 0) + 1);
        }

        const streak = consecutiveErrors.get(streakKey) ?? {
          count: 0,
          violated: false,
        };
        streak.count += 1;
        if (streak.count >= 2 && !streak.violated) {
          streak.violated = true;
          acc.twoStrikeViolations += 1;
        }
        consecutiveErrors.set(streakKey, streak);
      } else if (
        !isErr &&
        (ev.kind === "tool_end" || ev.kind === "board_mutation")
      ) {
        consecutiveErrors.delete(streakKey);
      }
    }

    for (const rep of repeatCounts.values()) {
      if (rep.count >= 3) {
        const excess = rep.count - 2;
        const acc = ensureTool(rep.display, rep.sampleEv);
        acc.repeatBurstCount += excess;
        acc.affectedAgents.add(rep.agentId);
        sessionToolRepeatBursts.set(
          rep.toolKey,
          (sessionToolRepeatBursts.get(rep.toolKey) ?? 0) + excess,
        );
      }
    }

    const sessionFresh = Math.max(
      item.breakdown.composition.freshTokens,
      item.breakdown.composition.totalTokens > 0
        ? Math.round(item.breakdown.composition.totalTokens * 0.25)
        : 0,
    );
    const totalCallsInSession = [...sessionToolCalls.values()].reduce(
      (s, n) => s + n,
      0,
    );

    for (const [key, callsInSession] of sessionToolCalls.entries()) {
      const errs = sessionToolErrors.get(key) ?? 0;
      const bursts = sessionToolRepeatBursts.get(key) ?? 0;
      const wasteCalls = errs + bursts;
      if (wasteCalls <= 0) continue;
      const acc = toolMap.get(key);
      if (!acc) continue;
      const toolWeight = sessionToolWeights.get(key) ?? 0;
      const allocatedTokens =
        totalSessionWeight > 0 && sessionFresh > 0
          ? (sessionFresh * toolWeight) / totalSessionWeight
          : totalCallsInSession > 0 && sessionFresh > 0
            ? (sessionFresh * callsInSession) / totalCallsInSession
            : wasteCalls * 400;
      const perCallTokens =
        callsInSession > 0 ? allocatedTokens / callsInSession : 400;
      acc.estimatedWasteTokens += Math.max(
        1,
        Math.round(wasteCalls * perCallTokens),
      );
    }
  }

  return [...toolMap.values()]
    .filter((t) => t.calls > 0 || t.errors > 0)
    .map((t) => {
      const calls = Math.max(t.calls, t.errors);
      return {
        toolName: t.toolName,
        category: t.category,
        calls,
        errors: t.errors,
        errorRate:
          calls > 0 ? Math.min(100, round1((t.errors / calls) * 100)) : 0,
        repeatBurstCount: t.repeatBurstCount,
        twoStrikeViolations: t.twoStrikeViolations,
        affectedAgents: [...t.affectedAgents].sort(),
        estimatedWasteTokens: t.estimatedWasteTokens,
      };
    })
    .sort(
      (a, b) =>
        b.twoStrikeViolations - a.twoStrikeViolations ||
        b.repeatBurstCount - a.repeatBurstCount ||
        b.errors - a.errors ||
        b.estimatedWasteTokens - a.estimatedWasteTokens ||
        b.calls - a.calls ||
        a.toolName.localeCompare(b.toolName),
    );
}

const BASE_RULE_META: Record<
  string,
  {
    insightCategory: InsightCategory;
    suggestedTarget: string;
    retroActionHint: string;
  }
> = {
  low_cache_hit_rate: {
    insightCategory: "cache",
    suggestedTarget: ".agent-team/rules/",
    retroActionHint:
      "Stabilize static system/workspace prefixes and avoid frequent context resets.",
  },
  high_exploration_ratio: {
    insightCategory: "context_health",
    suggestedTarget: ".agent-team/skills/token-efficiency/SKILL.md",
    retroActionHint:
      "Record verified paths in workspace quickrefs and use narrow StartLine/EndLine reads.",
  },
  heavy_shell_output: {
    insightCategory: "cost",
    suggestedTarget: ".agent-team/skills/token-efficiency/SKILL.md",
    retroActionHint:
      "Require --quiet flags and Select-Object/tail output caps on build and test runs.",
  },
  reasoning_tier_on_routine_work: {
    insightCategory: "model_routing",
    suggestedTarget: ".agent-team/model-index.json",
    retroActionHint:
      "Route routine read/search, shell, and board roles to fast or balanced tiers.",
  },
  orchestrator_context_bloat: {
    insightCategory: "delegation",
    suggestedTarget: ".agent-team/agents/orchestrator.md",
    retroActionHint:
      "Delegate exploration and implementation to scoped subagents before context builds up.",
  },
  repeated_tool_churn: {
    insightCategory: "tool_churn",
    suggestedTarget: ".agent-team/skills/token-efficiency/SKILL.md",
    retroActionHint:
      "Enforce the 2-strike error-churn breaker and reuse earlier tool output.",
  },
};

function enrichBaseInsight(
  ins: EfficiencyInsight,
  analyses: readonly SessionDerivedAnalysis[],
  toolChurn: readonly ToolChurnEntry[],
): ActionableEfficiencyInsight {
  const meta = BASE_RULE_META[ins.id] ?? {
    insightCategory: "cost" as InsightCategory,
    suggestedTarget: ".agent-team/team.yaml",
    retroActionHint: ins.recommendation,
  };
  const matchingSessions = analyses
    .filter((a) => a.breakdown.insights.some((si) => si.id === ins.id))
    .map((a) => a.snapshot.sessionId);
  const sampleIds =
    matchingSessions.length > 0
      ? matchingSessions.slice(0, 5)
      : analyses.slice(0, 5).map((a) => a.snapshot.sessionId);

  const sampleToolNames =
    ins.id === "repeated_tool_churn"
      ? toolChurn
          .filter(
            (t) =>
              t.twoStrikeViolations > 0 ||
              t.repeatBurstCount > 0 ||
              t.errors >= 2,
          )
          .slice(0, 5)
          .map((t) => t.toolName)
      : undefined;

  return {
    ...ins,
    insightCategory: meta.insightCategory,
    ruleId: ins.id,
    sessionCount: Math.max(1, matchingSessions.length),
    sampleSessionIds: sampleIds,
    ...(sampleToolNames && sampleToolNames.length > 0
      ? { sampleToolNames }
      : {}),
    suggestedTarget: meta.suggestedTarget,
    retroActionHint: meta.retroActionHint,
  };
}

function severityRank(sev: EfficiencyInsight["severity"]): number {
  if (sev === "warning") return 0;
  if (sev === "opportunity") return 1;
  return 2;
}

function buildInsightsReportFromAnalyses(params: {
  analyses: readonly SessionDerivedAnalysis[];
  window: UsageInsightsWindow;
  ide?: string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  totalMatchingSessions: number;
  configuredRoleTiers: ReadonlyMap<string, ModelTier>;
  modelCatalog?: readonly ModelCatalogEntry[] | ModelIndex;
  generatedAt?: string;
}): UsageInsightsResponse {
  const {
    analyses,
    window,
    ide,
    project,
    workspace,
    multiOnly,
    totalMatchingSessions,
    configuredRoleTiers,
    modelCatalog,
  } = params;

  const generatedAt = params.generatedAt ?? new Date().toISOString();
  const snapshots = analyses.map((a) => a.snapshot);
  const { summary: aggSummary, breakdown: aggBreakdown } =
    aggregateBreakdownsFromSnapshots({
      snapshots,
      modelCatalog,
    });

  // Compute trends, roles, IDEs, context health, delegation, and recentSessions
  const trendMap = new Map<
    string,
    {
      bucketKey: string;
      label: string;
      sessionCount: number;
      multiAgentCount: number;
      turns: number;
      totalTokens: number;
      freshTokens: number;
      uncachedInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      microUsd: number;
      deciCredits: number;
      toolCalls: number;
      toolErrors: number;
    }
  >();

  interface MutableRoleAcc {
    agentKey: string;
    label: string;
    configuredTier?: ModelTier;
    observedTiers: Set<ModelTier>;
    modelsUsed: Set<string>;
    sessionIds: Set<string>;
    turns: number;
    toolCalls: number;
    errorCount: number;
    totalTokens: number;
    freshTokens: number;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    microUsd: number;
    deciCredits: number;
    peakContextSum: number;
    runCount: number;
    smartZoneRuns: number;
    catTotals: Map<WorkCategoryId, number>;
    reasoningBleedDeciCredits: number;
    mismatchReasonRuns: number;
    mismatchReasonTokens: number;
    mismatchReasonMicroUsd: number;
    mismatchReasonDeciCredits: number;
    mismatchReasonSavMicroUsd: number;
    mismatchSessionIds: Set<string>;
  }

  const roleMap = new Map<string, MutableRoleAcc>();
  const knownRoles = new Set<string>(configuredRoleTiers.keys());

  interface MutableIdeAcc {
    ide: IdeSource;
    sessionCount: number;
    multiAgentCount: number;
    totalTokens: number;
    freshTokens: number;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    microUsd: number;
    deciCredits: number;
    toolCalls: number;
    toolErrors: number;
    evaluatedRuns: number;
    smartZoneRuns: number;
    premiumRequests?: number;
  }

  const ideMap = new Map<IdeSource, MutableIdeAcc>();

  let completedSessions = 0;
  let multiAgentSessions = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let totalDurationSeconds = 0;
  let totalSavedUsd = 0;
  let totalUncachedForPotential = 0;
  let weightedSavingsRateForUncached = 0;

  // Context health accumulators
  let evaluatedAgentRuns = 0;
  let smartZoneCount = 0;
  let driftZoneCount = 0;
  let compactZoneCount = 0;
  let handoffThresholdCrossings = 0;
  let handoffsRecorded = 0;
  let unhandledDriftSessions = 0;
  let unhandledCompactZone = false;
  const unhandledDriftSessionIds: string[] = [];
  let sumSessionPeakContext = 0;

  // Delegation accumulators
  let subagentsInMultiSessions = 0;
  let multiFreshTokens = 0;
  let multiRootFreshTokens = 0;
  let trivialSubagentSpawns = 0;
  let totalSubagentSpawns = 0;

  const recentSessions: RecentSessionInsightRow[] = [];

  for (const item of analyses) {
    const snap = item.snapshot;
    const b = item.breakdown;

    if (snap.is_completed || snap.status === "DONE") {
      completedSessions += 1;
    }
    if (item.isMultiAgent) {
      multiAgentSessions += 1;
    }
    totalToolCalls += item.toolCalls;
    totalToolErrors += item.toolErrors;
    totalDurationSeconds += item.durationSeconds;
    totalSavedUsd += item.cacheSavingsUsd;
    handoffsRecorded += item.handoffsRecorded;
    sumSessionPeakContext += item.peakContextPercent;

    if (item.isUnhandledDrift) {
      unhandledDriftSessions += 1;
      unhandledDriftSessionIds.push(snap.sessionId);
      if (item.unhandledCompactZone) {
        unhandledCompactZone = true;
      }
    }

    // Trend bucket
    const tbInfo = formatTrendBucket(item.tsMs, window);
    const tb = trendMap.get(tbInfo.bucketKey) ?? {
      bucketKey: tbInfo.bucketKey,
      label: tbInfo.label,
      sessionCount: 0,
      multiAgentCount: 0,
      turns: 0,
      totalTokens: 0,
      freshTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      microUsd: 0,
      deciCredits: 0,
      toolCalls: 0,
      toolErrors: 0,
    };
    tb.sessionCount += 1;
    if (item.isMultiAgent) tb.multiAgentCount += 1;
    tb.turns += b.totals.turns;
    tb.totalTokens += b.composition.totalTokens;
    tb.freshTokens += b.composition.freshTokens;
    tb.uncachedInputTokens += b.composition.uncachedInputTokens;
    tb.cacheReadTokens += b.composition.cacheReadTokens;
    tb.cacheWriteTokens += b.composition.cacheWriteTokens;
    tb.microUsd += Math.round(b.totals.costUsd * 1_000_000);
    tb.deciCredits += Math.round(b.totals.credits * 10);
    tb.toolCalls += item.toolCalls;
    tb.toolErrors += item.toolErrors;
    trendMap.set(tbInfo.bucketKey, tb);

    // Per-agent error counts in this session
    const agentErrorCounts = new Map<string, number>();
    const seenErrCallIds = new Set<string>();
    for (const ev of snap.events) {
      if (
        (ev.kind === "tool_start" ||
          ev.kind === "tool_end" ||
          ev.kind === "board_mutation") &&
        isErrorEvent(ev)
      ) {
        const callKey = ev.toolCallId
          ? `${ev.agentId}::${ev.toolCallId}`
          : undefined;
        if (callKey && seenErrCallIds.has(callKey)) continue;
        if (callKey) seenErrCallIds.add(callKey);
        agentErrorCounts.set(
          ev.agentId,
          (agentErrorCounts.get(ev.agentId) ?? 0) + 1,
        );
      }
    }

    const nodeById = new Map<string, RichAgentNode>(
      item.agentNodes.map((n) => [n.id, n]),
    );
    const byAgMap = new Map<string, AgentBreakdownEntry>(
      b.byAgent.map((a) => [a.agentId, a]),
    );

    if (item.isMultiAgent) {
      const subCount = item.agentNodes.filter(
        (n) => !n.isRoot && n.id !== "root",
      ).length;
      subagentsInMultiSessions += subCount;
      multiFreshTokens += b.composition.freshTokens;
    }

    // IDE accumulator
    const ideAcc = ideMap.get(snap.ide) ?? {
      ide: snap.ide,
      sessionCount: 0,
      multiAgentCount: 0,
      totalTokens: 0,
      freshTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      microUsd: 0,
      deciCredits: 0,
      toolCalls: 0,
      toolErrors: 0,
      evaluatedRuns: 0,
      smartZoneRuns: 0,
    };
    ideAcc.sessionCount += 1;
    if (item.isMultiAgent) ideAcc.multiAgentCount += 1;
    ideAcc.totalTokens += b.composition.totalTokens;
    ideAcc.freshTokens += b.composition.freshTokens;
    ideAcc.uncachedInputTokens += b.composition.uncachedInputTokens;
    ideAcc.cacheReadTokens += b.composition.cacheReadTokens;
    ideAcc.cacheWriteTokens += b.composition.cacheWriteTokens;
    ideAcc.microUsd += Math.round(b.totals.costUsd * 1_000_000);
    ideAcc.deciCredits += Math.round(b.totals.credits * 10);
    ideAcc.toolCalls += item.toolCalls;
    ideAcc.toolErrors += item.toolErrors;
    if (b.totals.premiumRequests !== undefined) {
      ideAcc.premiumRequests = round2(
        (ideAcc.premiumRequests ?? 0) + b.totals.premiumRequests,
      );
    }

    // Per-agent updates (context health, delegation, role benchmarks, cache potential)
    for (const aNode of item.agentNodes) {
      const agEntry = byAgMap.get(aNode.id);
      const modelName =
        agEntry?.model ?? aNode.usage?.model ?? aNode.model ?? "Unknown";
      const pricing = resolveModelPricing(modelName, snap.ide, modelCatalog);
      const agFresh = agEntry?.freshTokens ?? 0;
      const agTotal = agEntry?.totalTokens ?? 0;
      const agUncached = agEntry?.uncachedInputTokens ?? 0;
      const agCacheRead = agEntry?.cacheReadTokens ?? 0;
      const agCacheWrite = agEntry?.cacheWriteTokens ?? 0;
      const agMicroUsd = Math.round((agEntry?.costUsd ?? 0) * 1_000_000);
      const agDeciCredits = Math.round((agEntry?.credits ?? 0) * 10);
      const agCredits = agDeciCredits / 10;
      const agTier = agEntry?.tier ?? pricing.tier;
      const agDomCat = agEntry?.dominantCategory ?? "conversation_overhead";
      const agErrCount = agentErrorCounts.get(aNode.id) ?? 0;

      const deltaPer1M = Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M);
      totalUncachedForPotential += agUncached;
      weightedSavingsRateForUncached += (agUncached * deltaPer1M) / 1_000_000;

      // Delegation metrics
      if (item.isMultiAgent && (aNode.isRoot || aNode.id === "root")) {
        multiRootFreshTokens += agFresh;
      }
      if (!aNode.isRoot && aNode.id !== "root") {
        totalSubagentSpawns += 1;
        if (aNode.toolCalls <= 2 && agFresh < 1500) {
          trivialSubagentSpawns += 1;
        }
      }

      // Context health metrics
      const hasUsage = aNode.usage !== undefined;
      const ctxPct = aNode.usage?.contextPercent ?? 0;
      if (hasUsage) {
        evaluatedAgentRuns += 1;
        ideAcc.evaluatedRuns += 1;
        if (ctxPct <= 40) {
          smartZoneCount += 1;
          ideAcc.smartZoneRuns += 1;
        } else if (ctxPct <= 70) {
          driftZoneCount += 1;
        } else {
          compactZoneCount += 1;
        }
        if (ctxPct >= 55) {
          handoffThresholdCrossings += 1;
        }
      }

      // Role benchmark metrics
      const roleKey = normalizeRoleKey(
        aNode.id,
        aNode.label,
        aNode.role,
        knownRoles,
      );
      const configuredTier = configuredRoleTiers.get(roleKey);
      let rAcc = roleMap.get(roleKey);
      if (!rAcc) {
        rAcc = {
          agentKey: roleKey,
          label: aNode.label || roleKey,
          ...(configuredTier ? { configuredTier } : {}),
          observedTiers: new Set(),
          modelsUsed: new Set(),
          sessionIds: new Set(),
          turns: 0,
          toolCalls: 0,
          errorCount: 0,
          totalTokens: 0,
          freshTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          microUsd: 0,
          deciCredits: 0,
          peakContextSum: 0,
          runCount: 0,
          smartZoneRuns: 0,
          catTotals: new Map(),
          reasoningBleedDeciCredits: 0,
          mismatchReasonRuns: 0,
          mismatchReasonTokens: 0,
          mismatchReasonMicroUsd: 0,
          mismatchReasonDeciCredits: 0,
          mismatchReasonSavMicroUsd: 0,
          mismatchSessionIds: new Set(),
        };
        roleMap.set(roleKey, rAcc);
      }
      rAcc.observedTiers.add(agTier);
      if (modelName && modelName !== "Unknown") {
        rAcc.modelsUsed.add(modelName);
      }
      rAcc.sessionIds.add(snap.sessionId);
      rAcc.turns += agEntry?.turns ?? 0;
      rAcc.toolCalls += agEntry?.toolCalls ?? aNode.toolCalls;
      rAcc.errorCount += agErrCount;
      rAcc.totalTokens += agTotal;
      rAcc.freshTokens += agFresh;
      rAcc.uncachedInputTokens += agUncached;
      rAcc.cacheReadTokens += agCacheRead;
      rAcc.cacheWriteTokens += agCacheWrite;
      rAcc.microUsd += agMicroUsd;
      rAcc.deciCredits += agDeciCredits;
      rAcc.runCount += 1;
      rAcc.peakContextSum += ctxPct;
      if (ctxPct <= 40) {
        rAcc.smartZoneRuns += 1;
      }
      rAcc.catTotals.set(
        agDomCat,
        (rAcc.catTotals.get(agDomCat) ?? 0) + Math.max(1, agTotal),
      );
      if (agTier === "reasoning" && ROUTINE_CATEGORIES.has(agDomCat)) {
        rAcc.reasoningBleedDeciCredits += agDeciCredits;
      }
      if (
        configuredTier &&
        (configuredTier === "fast" || configuredTier === "balanced") &&
        agTier === "reasoning"
      ) {
        rAcc.mismatchReasonRuns += 1;
        rAcc.mismatchReasonTokens += agTotal;
        rAcc.mismatchReasonMicroUsd += agMicroUsd;
        rAcc.mismatchReasonDeciCredits += agDeciCredits;
        rAcc.mismatchSessionIds.add(snap.sessionId);
        const targetPricing = resolveModelPricing(
          configuredTier === "fast" ? "fast-default" : "balanced-default",
        );
        const estTargetUsd = estimateCostUsd(
          {
            uncachedInputTokens: agUncached,
            cacheReadTokens: agCacheRead,
            cacheWriteTokens: agCacheWrite,
            outputTokens: agEntry?.outputTokens ?? 0,
          },
          targetPricing,
        );
        const savMicro = Math.max(
          0,
          agMicroUsd - Math.round(estTargetUsd * 1_000_000),
        );
        rAcc.mismatchReasonSavMicroUsd += savMicro;
      }
    }

    // Handle any byAgent entries not matching an agentNode (safety)
    for (const agEntry of b.byAgent) {
      if (nodeById.has(agEntry.agentId)) continue;
      const pricing = resolveModelPricing(agEntry.model, snap.ide, modelCatalog);
      const deltaPer1M = Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M);
      totalUncachedForPotential += agEntry.uncachedInputTokens;
      weightedSavingsRateForUncached +=
        (agEntry.uncachedInputTokens * deltaPer1M) / 1_000_000;
    }

    ideMap.set(snap.ide, ideAcc);

    recentSessions.push({
      sessionId: snap.sessionId,
      ...(item.discovered?.title ? { title: item.discovered.title } : {}),
      ide: snap.ide,
      ...(snap.projectId ?? item.discovered?.projectId
        ? { projectId: snap.projectId ?? item.discovered?.projectId }
        : {}),
      ...(snap.workspacePath ?? item.discovered?.workspacePath
        ? { workspacePath: snap.workspacePath ?? item.discovered?.workspacePath }
        : {}),
      updatedAt: snap.updatedAt,
      durationSeconds: item.durationSeconds,
      status: snap.status as AgentStatus,
      isMultiAgent: item.isMultiAgent,
      agentCount: item.agentNodes.length,
      turns: b.totals.turns,
      toolCalls: item.toolCalls,
      toolErrors: item.toolErrors,
      totalTokens: b.composition.totalTokens,
      freshTokens: b.composition.freshTokens,
      cacheHitRate: b.composition.cacheHitRate,
      costUsd: b.totals.costUsd,
      credits: b.totals.credits,
      peakContextPercent: item.peakContextPercent,
      ...(b.insights[0]?.title ? { topInsightTitle: b.insights[0].title } : {}),
      insightCount: b.insights.length,
    });
  }

  // Potential cache savings when cacheHitRate < 60%
  const totalInputFootprint =
    aggBreakdown.composition.uncachedInputTokens +
    aggBreakdown.composition.cacheReadTokens +
    aggBreakdown.composition.cacheWriteTokens;
  let potentialSavingsUsd = 0;
  if (
    aggBreakdown.composition.cacheHitRate < 60 &&
    totalInputFootprint > 0
  ) {
    const deltaCacheTokens = Math.max(
      0,
      totalInputFootprint * 0.6 - aggBreakdown.composition.cacheReadTokens,
    );
    const avgRatePerToken =
      totalUncachedForPotential > 0
        ? weightedSavingsRateForUncached / totalUncachedForPotential
        : aggBreakdown.composition.cacheReadTokens > 0
          ? totalSavedUsd / aggBreakdown.composition.cacheReadTokens
          : 0;
    potentialSavingsUsd = deltaCacheTokens * avgRatePerToken;
  }

  const cleanSavedUsd = round6(Math.max(0, totalSavedUsd));
  const cleanPotentialUsd = round6(Math.max(0, potentialSavingsUsd));

  const sessionCount = analyses.length;
  const totalTurns = aggBreakdown.totals.turns;
  const toolErrorRate =
    totalToolCalls > 0
      ? Math.min(100, round1((totalToolErrors / totalToolCalls) * 100))
      : 0;

  const summary: UsageInsightsSummary = {
    sessionCount,
    completedSessions,
    multiAgentSessions,
    totalTokens: aggBreakdown.composition.totalTokens,
    freshTokens: aggBreakdown.composition.freshTokens,
    uncachedInputTokens: aggBreakdown.composition.uncachedInputTokens,
    cacheReadTokens: aggBreakdown.composition.cacheReadTokens,
    cacheWriteTokens: aggBreakdown.composition.cacheWriteTokens,
    outputTokens:
      aggBreakdown.composition.nonReasoningOutputTokens +
      aggBreakdown.composition.reasoningTokens,
    reasoningTokens: aggBreakdown.composition.reasoningTokens,
    cacheHitRate: aggBreakdown.composition.cacheHitRate,
    effectiveMultiplier: aggBreakdown.composition.effectiveMultiplier,
    totalCostUsd: aggBreakdown.totals.costUsd,
    totalCredits: aggBreakdown.totals.credits,
    costSource: aggBreakdown.totals.costSource as SessionUsageSource,
    estimatedCacheSavingsUsd: cleanSavedUsd,
    estimatedCacheSavingsCredits: usdToComputeCredits(cleanSavedUsd),
    estimatedPotentialSavingsUsd: cleanPotentialUsd,
    estimatedPotentialSavingsCredits: usdToComputeCredits(cleanPotentialUsd),
    totalTurns,
    totalToolCalls,
    totalToolErrors,
    toolErrorRate,
    avgTokensPerTurn:
      totalTurns > 0
        ? round1(aggBreakdown.composition.totalTokens / totalTurns)
        : 0,
    avgCostUsdPerSession:
      sessionCount > 0 ? round4(aggBreakdown.totals.costUsd / sessionCount) : 0,
    avgCreditsPerSession:
      sessionCount > 0 ? round2(aggBreakdown.totals.credits / sessionCount) : 0,
    avgDurationSeconds:
      sessionCount > 0 ? round1(totalDurationSeconds / sessionCount) : 0,
    ...(aggBreakdown.totals.premiumRequests !== undefined
      ? { totalPremiumRequests: aggBreakdown.totals.premiumRequests }
      : {}),
  };

  const trends: UsageTrendBucket[] = [...trendMap.values()]
    .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
    .map((tb) => {
      const inp = tb.uncachedInputTokens + tb.cacheReadTokens + tb.cacheWriteTokens;
      const costUsd = tb.microUsd / 1_000_000;
      const credits = tb.deciCredits / 10;
      return {
        bucketKey: tb.bucketKey,
        label: tb.label,
        sessionCount: tb.sessionCount,
        multiAgentCount: tb.multiAgentCount,
        turns: tb.turns,
        totalTokens: tb.totalTokens,
        freshTokens: tb.freshTokens,
        cacheReadTokens: tb.cacheReadTokens,
        cacheHitRate: inp > 0 ? round1((tb.cacheReadTokens / inp) * 100) : 0,
        costUsd,
        credits,
        avgTokensPerTurn: tb.turns > 0 ? round1(tb.totalTokens / tb.turns) : 0,
        avgCostUsdPerSession:
          tb.sessionCount > 0 ? round4(costUsd / tb.sessionCount) : 0,
        toolCalls: tb.toolCalls,
        toolErrors: tb.toolErrors,
        toolErrorRate:
          tb.toolCalls > 0
            ? Math.min(100, round1((tb.toolErrors / tb.toolCalls) * 100))
            : 0,
      };
    });

  const grandTotalTokens = aggBreakdown.composition.totalTokens;
  const byRole: RoleBenchmarkEntry[] = [...roleMap.values()]
    .map((r) => {
      const inp = r.uncachedInputTokens + r.cacheReadTokens + r.cacheWriteTokens;
      let dominantCategory: WorkCategoryId = "conversation_overhead";
      let bestCatVal = -1;
      for (const [cat, val] of r.catTotals.entries()) {
        if (val > bestCatVal) {
          bestCatVal = val;
          dominantCategory = cat;
        }
      }
      return {
        agentKey: r.agentKey,
        label: r.label,
        ...(r.configuredTier ? { configuredTier: r.configuredTier } : {}),
        observedTiers: [...r.observedTiers],
        modelsUsed: [...r.modelsUsed],
        sessionCount: r.sessionIds.size,
        turns: r.turns,
        toolCalls: r.toolCalls,
        errorCount: r.errorCount,
        errorRate:
          r.toolCalls > 0
            ? Math.min(100, round1((r.errorCount / r.toolCalls) * 100))
            : 0,
        totalTokens: r.totalTokens,
        freshTokens: r.freshTokens,
        cacheHitRate: inp > 0 ? round1((r.cacheReadTokens / inp) * 100) : 0,
        costUsd: r.microUsd / 1_000_000,
        credits: r.deciCredits / 10,
        sharePercent:
          grandTotalTokens > 0
            ? Math.min(100, round1((r.totalTokens / grandTotalTokens) * 100))
            : 0,
        avgPeakContextPercent:
          r.runCount > 0 ? Math.min(100, round1(r.peakContextSum / r.runCount)) : 0,
        smartZoneRatePercent:
          r.runCount > 0 ? round1((r.smartZoneRuns / r.runCount) * 100) : 0,
        dominantCategory,
        reasoningBleedCredits: r.reasoningBleedDeciCredits / 10,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.agentKey.localeCompare(b.agentKey));

  const byIde: IdeBenchmarkEntry[] = [...ideMap.values()]
    .map((i) => {
      const inp = i.uncachedInputTokens + i.cacheReadTokens + i.cacheWriteTokens;
      const credits = i.deciCredits / 10;
      return {
        ide: i.ide,
        sessionCount: i.sessionCount,
        multiAgentRatePercent:
          i.sessionCount > 0
            ? round1((i.multiAgentCount / i.sessionCount) * 100)
            : 0,
        totalTokens: i.totalTokens,
        freshTokens: i.freshTokens,
        cacheHitRate: inp > 0 ? round1((i.cacheReadTokens / inp) * 100) : 0,
        costUsd: i.microUsd / 1_000_000,
        credits,
        avgCreditsPerSession:
          i.sessionCount > 0 ? round2(credits / i.sessionCount) : 0,
        toolErrorRate:
          i.toolCalls > 0
            ? Math.min(100, round1((i.toolErrors / i.toolCalls) * 100))
            : 0,
        smartZoneRatePercent:
          i.evaluatedRuns > 0
            ? round1((i.smartZoneRuns / i.evaluatedRuns) * 100)
            : 0,
        ...(i.premiumRequests !== undefined
          ? { premiumRequests: i.premiumRequests }
          : {}),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.ide.localeCompare(b.ide));

  const toolChurn = analyzeToolChurnAcrossSessions(analyses);

  const contextHealth: ContextHealthSummary = {
    evaluatedAgentRuns,
    smartZoneCount,
    driftZoneCount,
    compactZoneCount,
    smartZoneAdherencePercent:
      evaluatedAgentRuns > 0
        ? round1((smartZoneCount / evaluatedAgentRuns) * 100)
        : 0,
    handoffThresholdCrossings,
    handoffsRecorded,
    unhandledDriftSessions,
    avgPeakContextPercent:
      sessionCount > 0
        ? Math.min(100, round1(sumSessionPeakContext / sessionCount))
        : 0,
  };

  // Delegation efficiency
  const catMap = new Map(aggBreakdown.byCategory.map((c) => [c.category, c]));
  const orchFresh =
    (catMap.get("orchestration_subagents")?.freshTokens ?? 0) +
    (catMap.get("conversation_overhead")?.freshTokens ?? 0);
  const orchestrationSharePercent =
    aggBreakdown.composition.freshTokens > 0
      ? Math.min(
          100,
          round1((orchFresh / aggBreakdown.composition.freshTokens) * 100),
        )
      : 0;
  const rootSharePercent =
    multiFreshTokens > 0
      ? Math.min(100, round1((multiRootFreshTokens / multiFreshTokens) * 100))
      : 0;

  const delegation: DelegationEfficiencySummary = {
    multiAgentSessionCount: multiAgentSessions,
    avgSubagentsPerMultiSession:
      multiAgentSessions > 0
        ? round1(subagentsInMultiSessions / multiAgentSessions)
        : 0,
    orchestrationSharePercent,
    rootSharePercent,
    trivialSubagentSpawns,
    totalSubagentSpawns,
  };

  // Assemble all 9 deterministic actionable efficiency insights
  const actionableInsights: ActionableEfficiencyInsight[] = aggBreakdown.insights.map(
    (ins) => enrichBaseInsight(ins, analyses, toolChurn),
  );

  // Rule 7: model_tier_config_mismatch
  const mismatchedRoles = [...roleMap.values()].filter(
    (r) => r.mismatchReasonRuns >= 2 && r.mismatchReasonTokens >= 5_000,
  );
  if (mismatchedRoles.length > 0) {
    const totalMismatchTok = mismatchedRoles.reduce(
      (s, r) => s + r.mismatchReasonTokens,
      0,
    );
    const totalBleedDeci = mismatchedRoles.reduce(
      (s, r) =>
        s +
        Math.max(r.reasoningBleedDeciCredits, r.mismatchReasonDeciCredits),
      0,
    );
    const totalSavUsd = round4(
      mismatchedRoles.reduce(
        (s, r) => s + r.mismatchReasonSavMicroUsd / 1_000_000,
        0,
      ),
    );
    const totalSavCredits = usdToDeciCredits(totalSavUsd) / 10;
    const mismatchSessSet = new Set<string>();
    for (const r of mismatchedRoles) {
      for (const sid of r.mismatchSessionIds) mismatchSessSet.add(sid);
    }
    const primaryRole = mismatchedRoles[0]!;
    actionableInsights.push({
      id: "model_tier_config_mismatch",
      ruleId: "model_tier_config_mismatch",
      insightCategory: "model_routing",
      severity: totalBleedDeci >= 150 ? "warning" : "opportunity",
      title: "Model Tier Configuration Mismatch",
      detail: `${mismatchedRoles.map((r) => `${r.agentKey} (configured: ${r.configuredTier})`).join(", ")} ran on reasoning tier ${mismatchedRoles.reduce((s, r) => s + r.mismatchReasonRuns, 0)} times (${totalMismatchTok.toLocaleString()} tokens).`,
      recommendation: `Inspect /swarm or inherit model leakage and enforce configured tier via \`agent-studio models set-role ${primaryRole.agentKey} --tier ${primaryRole.configuredTier} --sync\`.`,
      metricValue: totalMismatchTok,
      metricUnit: "tokens",
      ...(totalSavTokensEstimate(totalMismatchTok) > 0 ? {} : {}),
      ...(totalSavCredits > 0 ? { estimatedSavingsCredits: totalSavCredits } : {}),
      ...(totalSavUsd > 0 ? { estimatedSavingsUsd: totalSavUsd } : {}),
      affectedAgentIds: mismatchedRoles.map((r) => r.agentKey),
      sessionCount: mismatchSessSet.size,
      sampleSessionIds: [...mismatchSessSet].slice(0, 5),
      suggestedTarget: ".agent-team/model-index.json",
      retroActionHint: `Check /swarm or inherit leakage, or run: agent-studio models set-role ${primaryRole.agentKey} --tier ${primaryRole.configuredTier} --sync`,
    });
  }

  // Rule 8: unhandled_context_drift_spike
  const driftRatio =
    sessionCount > 0 ? unhandledDriftSessions / sessionCount : 0;
  if (
    unhandledDriftSessions >= 2 ||
    (sessionCount >= 2 && driftRatio >= 0.3 && unhandledDriftSessions >= 1)
  ) {
    const pct = round1(driftRatio * 100);
    actionableInsights.push({
      id: "unhandled_context_drift_spike",
      ruleId: "unhandled_context_drift_spike",
      insightCategory: "context_health",
      severity: unhandledCompactZone ? "warning" : "opportunity",
      title: "Unhandled Context Drift Before Handoff",
      detail: `${unhandledDriftSessions} of ${sessionCount} session(s) (${pct}%) crossed 55% context without a recorded handoff or post-drift subagent split.`,
      recommendation:
        "Trigger board { op: \"handoff\" } or task_split when an agent crosses 55% context before reaching the 70% compact zone.",
      metricValue: pct,
      metricUnit: "%",
      sessionCount: unhandledDriftSessions,
      sampleSessionIds: unhandledDriftSessionIds.slice(0, 5),
      suggestedTarget: ".agent-team/rules/",
      retroActionHint:
        "Enforce board { op: 'handoff' } / task_split at 55% before 70% compact.",
    });
  }

  // Rule 9: delegation_overhead_imbalance
  const trivialRatio =
    totalSubagentSpawns > 0 ? trivialSubagentSpawns / totalSubagentSpawns : 0;
  if (
    multiAgentSessions >= 2 &&
    (orchestrationSharePercent >= 35 ||
      (totalSubagentSpawns >= 4 && trivialRatio >= 0.4))
  ) {
    const multiIds = analyses
      .filter((a) => a.isMultiAgent)
      .map((a) => a.snapshot.sessionId)
      .slice(0, 5);
    const byOrch = orchestrationSharePercent >= 35;
    actionableInsights.push({
      id: "delegation_overhead_imbalance",
      ruleId: "delegation_overhead_imbalance",
      insightCategory: "delegation",
      severity: orchestrationSharePercent >= 50 ? "warning" : "opportunity",
      title: "High Subagent Delegation Overhead",
      detail: `Across ${multiAgentSessions} multi-agent sessions, orchestration/overhead consumed ${orchestrationSharePercent}% of fresh tokens and ${trivialSubagentSpawns}/${totalSubagentSpawns} subagents performed <= 2 tool calls.`,
      recommendation:
        "Batch cohesive work into fewer scoped subagents instead of spawning trivial subagents with <= 2 tool calls.",
      metricValue: byOrch
        ? orchestrationSharePercent
        : round1(trivialRatio * 100),
      metricUnit: "%",
      sessionCount: multiAgentSessions,
      sampleSessionIds: multiIds,
      suggestedTarget: ".agent-team/agents/orchestrator.md",
      retroActionHint:
        "Batch cohesive work into a single scoped subagent instead of spawning trivial subagents (<= 2 tool calls).",
    });
  }

  actionableInsights.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      (b.estimatedSavingsCredits ?? 0) - (a.estimatedSavingsCredits ?? 0) ||
      b.sessionCount - a.sessionCount ||
      a.id.localeCompare(b.id),
  );

  const scope: UsageInsightsScope = {
    window,
    ...(ide ? { ide } : {}),
    ...(project ? { project } : {}),
    ...(workspace ? { workspace } : {}),
    ...(multiOnly ? { multiOnly: true } : {}),
    sessionCount,
    totalMatchingSessions,
    truncated: totalMatchingSessions > sessionCount,
    sessionIds: analyses.map((a) => a.snapshot.sessionId),
    generatedAt,
  };

  return {
    ok: true,
    scope,
    summary,
    trends,
    insights: actionableInsights,
    composition: aggBreakdown.composition,
    byCategory: aggBreakdown.byCategory,
    byRole,
    byModel: aggBreakdown.byModel,
    byTier: aggBreakdown.byTier,
    byIde,
    toolChurn: toolChurn.slice(0, 25),
    contextHealth,
    delegation,
    recentSessions,
  };
}

function totalSavTokensEstimate(_tok: number): number {
  return 0;
}

export function analyzeSnapshotForInsights(
  snapshot: RichSessionSnapshot,
  discovered?: DiscoveredSession,
  modelCatalog?: readonly ModelCatalogEntry[] | ModelIndex,
): SessionDerivedAnalysis {
  const breakdown = getSnapshotBreakdown(snapshot, modelCatalog);
  const tsMs = getSnapshotTimestampMs(snapshot, discovered);
  const durationSeconds = computeSessionDurationSeconds(snapshot);
  const agentNodes = snapshot.agents.filter((a) => a.nodeType === "agent");
  const isMultiAgent = snapshot.is_multi_agent || agentNodes.length > 1;

  let toolCalls = 0;
  let toolErrors = 0;
  let handoffsRecorded = 0;
  const seenErrCallIds = new Set<string>();
  const startedCallIds = new Set<string>();
  const ordered = [...snapshot.events].sort((a, b) => a.epoch - b.epoch);

  for (const ev of ordered) {
    if (
      ev.kind === "tool_start" ||
      ev.kind === "board_mutation" ||
      ev.kind === "subagent_spawn"
    ) {
      toolCalls += 1;
      if (ev.kind === "tool_start" && ev.toolCallId) {
        startedCallIds.add(ev.toolCallId);
      }
    }
    if (
      (ev.kind === "tool_start" ||
        ev.kind === "tool_end" ||
        ev.kind === "board_mutation") &&
      isErrorEvent(ev)
    ) {
      const callKey = ev.toolCallId
        ? `${ev.agentId}::${ev.toolCallId}`
        : undefined;
      if (!callKey || !seenErrCallIds.has(callKey)) {
        if (callKey) seenErrCallIds.add(callKey);
        toolErrors += 1;
        if (
          ev.kind === "tool_end" &&
          (!ev.toolCallId || !startedCallIds.has(ev.toolCallId)) &&
          toolCalls < toolErrors
        ) {
          toolCalls += 1;
        }
      }
    }
    if (isHandoffEvent(ev)) {
      handoffsRecorded += 1;
    }
  }

  let peakContextPercent = snapshot.usage?.peakContextPercent ?? 0;
  for (const ag of agentNodes) {
    const pct = ag.usage?.contextPercent ?? 0;
    if (pct > peakContextPercent) peakContextPercent = pct;
  }

  let isUnhandledDrift = false;
  let unhandledCompactZone = false;
  if (peakContextPercent >= 55 && handoffsRecorded === 0) {
    const crossEpoch = findFirstDriftCrossingEpoch(snapshot, ordered);
    let hasPostDriftSubagentSplit = false;
    if (crossEpoch !== null) {
      hasPostDriftSubagentSplit = ordered.some(
        (ev) => ev.kind === "subagent_spawn" && ev.epoch >= crossEpoch,
      );
    } else {
      hasPostDriftSubagentSplit = ordered.some(
        (ev) => ev.kind === "subagent_spawn",
      );
    }
    if (!hasPostDriftSubagentSplit) {
      isUnhandledDrift = true;
      if (peakContextPercent > 70) {
        unhandledCompactZone = true;
      }
    }
  }

  let cacheSavingsUsd = 0;
  for (const ag of breakdown.byAgent) {
    if (ag.cacheReadTokens <= 0) continue;
    const pricing = resolveModelPricing(ag.model, snapshot.ide, modelCatalog);
    const diff = Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M);
    cacheSavingsUsd += (ag.cacheReadTokens * diff) / 1_000_000;
  }

  return {
    snapshot,
    discovered,
    breakdown,
    tsMs,
    durationSeconds,
    isMultiAgent,
    agentNodes,
    toolCalls,
    toolErrors,
    peakContextPercent,
    handoffsRecorded,
    isUnhandledDrift,
    unhandledCompactZone,
    cacheSavingsUsd,
    potentialSavingsUsd: 0,
  };
}

export function computeUsageInsightsReport(params: {
  snapshots: readonly RichSessionSnapshot[];
  discoveredBySessionId?: ReadonlyMap<string, DiscoveredSession>;
  window: UsageInsightsWindow;
  ide?: string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  totalMatchingSessions?: number;
  configuredRoleTiers?: ReadonlyMap<string, ModelTier>;
  modelCatalog?: readonly ModelCatalogEntry[] | ModelIndex;
  generatedAt?: string;
}): UsageInsightsResponse {
  const analyses = params.snapshots.map((snap) =>
    analyzeSnapshotForInsights(
      snap,
      params.discoveredBySessionId?.get(snap.sessionId),
      params.modelCatalog,
    ),
  );
  return buildInsightsReportFromAnalyses({
    analyses,
    window: params.window,
    ide: params.ide,
    project: params.project,
    workspace: params.workspace,
    multiOnly: params.multiOnly,
    totalMatchingSessions: params.totalMatchingSessions ?? analyses.length,
    configuredRoleTiers:
      params.configuredRoleTiers ?? buildConfiguredRoleTierMap(null),
    modelCatalog: params.modelCatalog,
    generatedAt: params.generatedAt,
  });
}

export function computeSessionRetrospectivePacket(params: {
  targetSnapshot: RichSessionSnapshot;
  targetDiscovered?: DiscoveredSession;
  baselineSnapshots: readonly RichSessionSnapshot[];
  baselineDiscoveredBySessionId?: ReadonlyMap<string, DiscoveredSession>;
  baselineWindow: UsageInsightsWindow;
  configuredRoleTiers?: ReadonlyMap<string, ModelTier>;
  priorRetrospectives?: readonly RetrospectiveRecordSummary[];
  modelCatalog?: readonly ModelCatalogEntry[] | ModelIndex;
}): SessionRetrospectivePacket {
  const configuredRoleTiers =
    params.configuredRoleTiers ?? buildConfiguredRoleTierMap(null);
  const knownRoles = new Set<string>(configuredRoleTiers.keys());

  const targetAnalysis = analyzeSnapshotForInsights(
    params.targetSnapshot,
    params.targetDiscovered,
    params.modelCatalog,
  );
  const targetReport = buildInsightsReportFromAnalyses({
    analyses: [targetAnalysis],
    window: params.baselineWindow,
    totalMatchingSessions: 1,
    configuredRoleTiers,
    modelCatalog: params.modelCatalog,
  });

  const peerSnapshots = params.baselineSnapshots.filter(
    (s) => s.sessionId !== params.targetSnapshot.sessionId,
  );
  const baselineReport = computeUsageInsightsReport({
    snapshots: peerSnapshots,
    discoveredBySessionId: params.baselineDiscoveredBySessionId,
    window: params.baselineWindow,
    totalMatchingSessions: peerSnapshots.length,
    configuredRoleTiers,
    modelCatalog: params.modelCatalog,
  });

  const bCount = baselineReport.summary.sessionCount;
  const baseline: RetrospectiveBaseline = {
    window: params.baselineWindow,
    sessionCount: bCount,
    avgTotalTokens:
      bCount > 0 ? Math.round(baselineReport.summary.totalTokens / bCount) : 0,
    avgFreshTokens:
      bCount > 0 ? Math.round(baselineReport.summary.freshTokens / bCount) : 0,
    avgCredits: baselineReport.summary.avgCreditsPerSession,
    avgCostUsd: baselineReport.summary.avgCostUsdPerSession,
    avgCacheHitRate: baselineReport.summary.cacheHitRate,
    avgTokensPerTurn: baselineReport.summary.avgTokensPerTurn,
    avgToolErrorRate: baselineReport.summary.toolErrorRate,
    smartZoneAdherencePercent:
      baselineReport.contextHealth.smartZoneAdherencePercent,
  };

  const sessionRow = targetReport.recentSessions[0]!;
  const targetTokensPerTurn = targetReport.summary.avgTokensPerTurn;
  const targetToolErrorRate = targetReport.summary.toolErrorRate;

  const deltas: RetrospectiveDeltas = {
    creditsDeltaPercent:
      bCount > 0 && baseline.avgCredits > 0
        ? round1(
            ((sessionRow.credits - baseline.avgCredits) / baseline.avgCredits) *
              100,
          )
        : null,
    cacheHitDeltaPoints:
      bCount > 0
        ? round1(sessionRow.cacheHitRate - baseline.avgCacheHitRate)
        : 0,
    tokensPerTurnDeltaPercent:
      bCount > 0 && baseline.avgTokensPerTurn > 0
        ? round1(
            ((targetTokensPerTurn - baseline.avgTokensPerTurn) /
              baseline.avgTokensPerTurn) *
              100,
          )
        : null,
    toolErrorDeltaPoints:
      bCount > 0
        ? round1(targetToolErrorRate - baseline.avgToolErrorRate)
        : 0,
  };

  // Per-agent error map
  const agentErrMap = new Map<string, number>();
  const seenErrIds = new Set<string>();
  for (const ev of params.targetSnapshot.events) {
    if (
      (ev.kind === "tool_start" ||
        ev.kind === "tool_end" ||
        ev.kind === "board_mutation") &&
      isErrorEvent(ev)
    ) {
      const ck = ev.toolCallId
        ? `${ev.agentId}::${ev.toolCallId}`
        : undefined;
      if (ck && seenErrIds.has(ck)) continue;
      if (ck) seenErrIds.add(ck);
      agentErrMap.set(ev.agentId, (agentErrMap.get(ev.agentId) ?? 0) + 1);
    }
  }

  const nodeById = new Map(
    targetAnalysis.agentNodes.map((n) => [n.id, n]),
  );

  const roleComparison: RetrospectiveRoleComparisonEntry[] =
    targetAnalysis.breakdown.byAgent
      .map((ag) => {
        const node = nodeById.get(ag.agentId);
        const roleKey = normalizeRoleKey(
          ag.agentId,
          ag.label,
          ag.role,
          knownRoles,
        );
        const configuredTier = configuredRoleTiers.get(roleKey);
        const tierMismatch = Boolean(
          configuredTier && TIER_RANK[ag.tier] > TIER_RANK[configuredTier],
        );
        return {
          agentId: ag.agentId,
          role: roleKey,
          model: ag.model,
          observedTier: ag.tier,
          ...(configuredTier ? { configuredTier } : {}),
          tierMismatch,
          dominantCategory: ag.dominantCategory,
          totalTokens: ag.totalTokens,
          credits: ag.credits,
          peakContextPercent: node?.usage?.contextPercent ?? 0,
          toolCalls: ag.toolCalls,
          errorCount: agentErrMap.get(ag.agentId) ?? 0,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || a.agentId.localeCompare(b.agentId));

  return {
    ok: true,
    session: sessionRow,
    baseline,
    deltas,
    sessionInsights: targetReport.insights,
    roleComparison,
    topToolChurn: targetReport.toolChurn.slice(0, 10),
    priorRetrospectives: (params.priorRetrospectives ?? []).slice(0, 3),
  };
}

const MAX_RETROSPECTIVE_CONTENT_CHARS = 8192;

function parseRetrospectiveMarkdownSummary(
  fileName: string,
  raw: string,
  mtimeIso: string,
  sizeBytes: number,
): RetrospectiveRecordSummary {
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(fileName);
  const date = dateMatch ? dateMatch[1]! : mtimeIso.slice(0, 10);
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let title: string | undefined;
  let summaryLine = "";
  let sessionId: string | undefined;

  for (const line of lines) {
    if (!title && line.startsWith("#")) {
      title = line.replace(/^#+\s*/, "").trim();
      continue;
    }
    const sessMatch = /\*\*Session(?:\s*ID)?:\*\*\s*`?([A-Za-z0-9._-]+)`?/i.exec(
      line,
    );
    if (sessMatch && !sessionId) {
      sessionId = sessMatch[1];
    }
    if (!summaryLine && !line.startsWith("#") && !line.startsWith("---")) {
      const cleaned = line
        .replace(/^[-*]\s+/, "")
        .replace(/\*\*/g, "")
        .trim();
      if (cleaned) {
        summaryLine = cleaned.slice(0, 220);
      }
    }
  }

  return {
    fileName,
    date,
    summaryLine: summaryLine || title || fileName,
    ...(title ? { title } : {}),
    ...(sessionId ? { sessionId } : {}),
    updatedAt: mtimeIso,
    sizeBytes,
    content: raw.slice(0, MAX_RETROSPECTIVE_CONTENT_CHARS),
  };
}

/**
 * Safely reads `*.md` retrospective summaries strictly contained inside
 * `<projectRoot>/docs/retrospectives/` using `assertContainedPath()`.
 */
export async function listRetrospectiveRecords(
  projectRoot: string,
  limit = DEFAULT_RETROSPECTIVE_FILES_LIMIT,
  requestedFile?: string,
): Promise<RetrospectiveRecordSummary[]> {
  const clampedLimit = Math.max(
    1,
    Math.min(MAX_RETROSPECTIVE_FILES_LIMIT, Math.round(limit)),
  );
  const resolvedRoot = path.resolve(projectRoot);
  let retroDir: string;
  try {
    retroDir = assertContainedPath(
      resolvedRoot,
      path.join("docs", "retrospectives"),
      "retrospectives directory",
    );
  } catch (err) {
    throw new RetrospectiveContainmentError(
      err instanceof Error ? err.message : String(err),
    );
  }

  const reqFileClean = requestedFile?.trim() || "";
  if (reqFileClean.length > 0) {
    if (reqFileClean.includes("/") || reqFileClean.includes("\\")) {
      throw new RetrospectiveContainmentError(
        `Invalid retrospective file "${reqFileClean}": path separators are not allowed`,
      );
    }
    try {
      assertContainedPath(
        retroDir,
        reqFileClean,
        "retrospective file",
      );
    } catch (err) {
      throw new RetrospectiveContainmentError(
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (!fsSync.existsSync(retroDir)) {
    return [];
  }

  let dirEntries: fsSync.Dirent[];
  try {
    dirEntries = await fs.readdir(retroDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const records: RetrospectiveRecordSummary[] = [];
  for (const entry of dirEntries) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    if (reqFileClean.length > 0 && entry.name !== reqFileClean) {
      continue;
    }

    let safePath: string;
    try {
      safePath = assertContainedPath(
        retroDir,
        entry.name,
        "retrospective file",
      );
    } catch {
      // Never read symlink escapes or traversal entries outside docs/retrospectives/
      continue;
    }

    try {
      const lst = await fs.lstat(safePath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_RETROSPECTIVE_FILE_BYTES) {
        continue;
      }
      const raw = await readBoundedRegularFile(safePath, MAX_RETROSPECTIVE_FILE_BYTES);
      if (raw === null) continue;
      records.push(
        parseRetrospectiveMarkdownSummary(
          entry.name,
          raw,
          lst.mtime.toISOString(),
          lst.size,
        ),
      );
    } catch {
      // Skip unreadable files
    }
  }

  records.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
      b.fileName.localeCompare(a.fileName),
  );

  return records.slice(0, clampedLimit);
}
