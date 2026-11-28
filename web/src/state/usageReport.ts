import type {
  AgentNodeSnapshot,
  EfficiencyInsight,
  ModelTier,
  NormalizedEvent,
  PendingHumanPrompt,
  SessionUsageSummary,
  WorkCategoryId,
} from "../types.js";
import {
  fmtContextWindow,
  fmtDuration,
  fmtTokens,
  fmtUsd,
  formatActorName,
  getContextZone,
} from "../utils.js";
import {
  getAgentContextStats,
  synthesizeSessionUsage,
  type AgentContextStats,
} from "./snapshot.js";

export type UsageSortBy = "context" | "total" | "fresh" | "cost" | "credits" | "name";
export type UsageStatusFilter = "all" | "active" | "done" | "blocked" | "idle";
export type UsageZoneFilter = "all" | "smart" | "drift" | "compact";

export interface UsageFilterSortOptions {
  sortBy?: UsageSortBy;
  statusFilter?: UsageStatusFilter;
  zoneFilter?: UsageZoneFilter;
  modelFilter?: string;
  categoryFilter?: WorkCategoryId | "all";
  searchQuery?: string;
  labelMap?: Map<string, string>;
  statsById?: Map<string, AgentContextStats>;
  agentCreditsById?: Map<string, number>;
  agentCategoryById?: Map<string, WorkCategoryId>;
}

export interface UsageFilterSortResult {
  agents: AgentNodeSnapshot[];
  matchingIds: Set<string>;
  rootAgentId: string | null;
  hasActiveFilters: boolean;
}

export interface SessionCompletionCheckInput {
  agents: AgentNodeSnapshot[];
  events: NormalizedEvent[];
  pendingPrompts?: PendingHumanPrompt[];
  sessionCompleted?: boolean;
  isAtTail?: boolean;
}

export interface CompletionModelBreakdown {
  model: string;
  agentCount: number;
  totalTokens: number;
  freshTokens: number;
  cachedTokens: number;
  sharePercent: number;
  costUsd?: number;
}

export interface CompletionContributor {
  kind: "cost" | "tokens" | "context";
  label: string;
  agentId: string;
  agentName: string;
  valueLabel: string;
}

export interface SessionCompletionReport {
  sessionId?: string;
  statusLabel: string;
  hasBlocked: boolean;
  durationSeconds: number;
  durationLabel: string;
  turns: number;
  totalTools: number;
  usageSource: "exact" | "estimated" | "mixed";
  usageSourceLabel: string;
  costUsd?: number;
  costLabel: string;
  credits?: number;
  creditsLabel: string;
  premiumRequests?: number;
  topCategory: {
    category: WorkCategoryId;
    label: string;
    totalTokens: number;
    sharePercent: number;
    credits: number;
  } | null;
  tierSplit: Array<{
    tier: ModelTier;
    agentCount: number;
    sharePercent: number;
    credits: number;
    totalTokens: number;
  }>;
  topInsights: Array<{
    id: string;
    severity: EfficiencyInsight["severity"];
    title: string;
    recommendation: string;
  }>;
  models: CompletionModelBreakdown[];
  totalTokens: number;
  freshTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheHitPercent: number;
  mainContext: {
    agentId: string;
    agentName: string;
    contextTokens: number;
    nominalContextWindow: number;
    contextWindow: number;
    nominalContextPercent: number;
    contextPercent: number;
    hasReservedCap: boolean;
    zoneLabel: string;
    zoneCssClass: "ok" | "warn" | "err";
    summaryText: string;
  } | null;
  peakContext: {
    agentId: string;
    agentName: string;
    contextTokens: number;
    nominalContextWindow: number;
    nominalContextPercent: number;
    contextPercent: number;
    zoneLabel: string;
    zoneCssClass: "ok" | "warn" | "err";
    summaryText: string;
  } | null;
  smartZone: {
    smartCount: number;
    driftCount: number;
    compactCount: number;
    totalAgents: number;
    summaryText: string;
  };
  agentCounts: {
    total: number;
    done: number;
    blocked: number;
    idle: number;
  };
  contributors: CompletionContributor[];
}

export interface BuildCompletionReportInput {
  sessionId?: string;
  agents: AgentNodeSnapshot[];
  events: NormalizedEvent[];
  sessionUsage?: SessionUsageSummary;
  labelMap?: Map<string, string>;
  statsById?: Map<string, AgentContextStats>;
}

function isAiAgent(a: AgentNodeSnapshot): boolean {
  return (a.nodeType ?? "agent") === "agent" && a.id !== "ext:human";
}

function findRootAgent(aiAgents: AgentNodeSnapshot[]): AgentNodeSnapshot | null {
  return aiAgents.find((a) => a.id === "root" || !a.parentAgentId) ?? null;
}

function matchesStatusFilter(
  agent: AgentNodeSnapshot,
  statusFilter: UsageStatusFilter
): boolean {
  if (statusFilter === "all") return true;
  if (statusFilter === "active") {
    return (
      agent.status === "THINKING" ||
      agent.status === "WORKING" ||
      agent.status === "WAITING"
    );
  }
  if (statusFilter === "done") return agent.status === "DONE";
  if (statusFilter === "blocked") return agent.status === "BLOCKED";
  if (statusFilter === "idle") return agent.status === "IDLE";
  return true;
}

function getFreshTokens(a: AgentNodeSnapshot): number {
  return (a.usage?.inputTokens ?? 0) + (a.usage?.outputTokens ?? 0);
}

export function filterAndSortUsageAgents(
  agents: AgentNodeSnapshot[],
  opts: UsageFilterSortOptions = {}
): UsageFilterSortResult {
  const aiAgents = agents.filter(isAiAgent);
  const rootAgent = findRootAgent(aiAgents);
  const rootAgentId = rootAgent?.id ?? null;

  const sortBy: UsageSortBy = opts.sortBy ?? "context";
  const statusFilter: UsageStatusFilter = opts.statusFilter ?? "all";
  const zoneFilter: UsageZoneFilter = opts.zoneFilter ?? "all";
  const modelFilter = opts.modelFilter ?? "all";
  const categoryFilter = opts.categoryFilter ?? "all";
  const q = (opts.searchQuery ?? "").trim().toLowerCase();

  const getStats = (a: AgentNodeSnapshot): AgentContextStats =>
    opts.statsById?.get(a.id) ?? getAgentContextStats(a);

  const filtered = aiAgents.filter((a) => {
    if (!matchesStatusFilter(a, statusFilter)) return false;
    if (zoneFilter !== "all") {
      const zone = getContextZone(getStats(a).contextPercent).id;
      if (zone !== zoneFilter) return false;
    }
    if (modelFilter !== "all") {
      const modelName = a.usage?.model || a.model || "Unknown";
      if (modelName !== modelFilter) return false;
    }
    if (categoryFilter !== "all") {
      const domCat = a.usage?.dominantCategory ?? opts.agentCategoryById?.get(a.id);
      if (domCat !== categoryFilter) return false;
    }
    if (q.length > 0) {
      const displayName = formatActorName(a.id, opts.labelMap, a.label).toLowerCase();
      const rawId = a.id.toLowerCase();
      const rawLabel = (a.label ?? "").toLowerCase();
      const role = (a.role ?? "").toLowerCase();
      const model = (a.usage?.model || a.model || "").toLowerCase();
      if (
        !displayName.includes(q) &&
        !rawId.includes(q) &&
        !rawLabel.includes(q) &&
        !role.includes(q) &&
        !model.includes(q)
      ) {
        return false;
      }
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    const sa = getStats(a);
    const sb = getStats(b);
    const aTotal = a.usage?.totalTokens ?? 0;
    const bTotal = b.usage?.totalTokens ?? 0;
    const aFresh = getFreshTokens(a);
    const bFresh = getFreshTokens(b);

    if (sortBy === "context") {
      const aIsMain = rootAgentId !== null && a.id === rootAgentId;
      const bIsMain = rootAgentId !== null && b.id === rootAgentId;
      if (aIsMain !== bIsMain) return aIsMain ? -1 : 1;
      const ctxDiff = sb.contextPercent - sa.contextPercent;
      if (ctxDiff !== 0) return ctxDiff;
      const tokDiff = bTotal - aTotal;
      if (tokDiff !== 0) return tokDiff;
      return bFresh - aFresh;
    }

    if (sortBy === "total") {
      const tokDiff = bTotal - aTotal;
      if (tokDiff !== 0) return tokDiff;
      const freshDiff = bFresh - aFresh;
      if (freshDiff !== 0) return freshDiff;
      const ctxDiff = sb.contextPercent - sa.contextPercent;
      if (ctxDiff !== 0) return ctxDiff;
    } else if (sortBy === "fresh") {
      const freshDiff = bFresh - aFresh;
      if (freshDiff !== 0) return freshDiff;
      const tokDiff = bTotal - aTotal;
      if (tokDiff !== 0) return tokDiff;
      const ctxDiff = sb.contextPercent - sa.contextPercent;
      if (ctxDiff !== 0) return ctxDiff;
    } else if (sortBy === "cost") {
      const aCost =
        typeof a.usage?.costUsd === "number" && Number.isFinite(a.usage.costUsd)
          ? a.usage.costUsd
          : -1;
      const bCost =
        typeof b.usage?.costUsd === "number" && Number.isFinite(b.usage.costUsd)
          ? b.usage.costUsd
          : -1;
      if (bCost !== aCost) return bCost - aCost;
      const tokDiff = bTotal - aTotal;
      if (tokDiff !== 0) return tokDiff;
      const freshDiff = bFresh - aFresh;
      if (freshDiff !== 0) return freshDiff;
    } else if (sortBy === "credits") {
      const resolveCredits = (ag: AgentNodeSnapshot): number => {
        if (typeof ag.usage?.credits === "number" && Number.isFinite(ag.usage.credits)) {
          return ag.usage.credits;
        }
        const fromMap = opts.agentCreditsById?.get(ag.id);
        if (typeof fromMap === "number" && Number.isFinite(fromMap)) {
          return fromMap;
        }
        if (typeof ag.usage?.costUsd === "number" && Number.isFinite(ag.usage.costUsd)) {
          return ag.usage.costUsd * 100;
        }
        return -1;
      };
      const aCr = resolveCredits(a);
      const bCr = resolveCredits(b);
      if (bCr !== aCr) return bCr - aCr;
      const tokDiff = bTotal - aTotal;
      if (tokDiff !== 0) return tokDiff;
      const freshDiff = bFresh - aFresh;
      if (freshDiff !== 0) return freshDiff;
    }

    const nameA = formatActorName(a.id, opts.labelMap, a.label);
    const nameB = formatActorName(b.id, opts.labelMap, b.label);
    const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: "base" });
    if (cmp !== 0) return cmp;
    return a.id.localeCompare(b.id);
  });

  const matchingIds = new Set(sorted.map((a) => a.id));
  const hasActiveFilters =
    statusFilter !== "all" ||
    zoneFilter !== "all" ||
    modelFilter !== "all" ||
    categoryFilter !== "all" ||
    q.length > 0;

  return {
    agents: sorted,
    matchingIds,
    rootAgentId,
    hasActiveFilters,
  };
}

export function isSessionCompletedForReport(
  input: SessionCompletionCheckInput
): boolean {
  const aiAgents = input.agents.filter(isAiAgent);
  const events = input.events ?? [];
  const pendingPrompts = input.pendingPrompts ?? [];
  const isAtTail = input.isAtTail === true;
  const sessionCompleted = Boolean(input.sessionCompleted);

  return (
    aiAgents.length > 0 &&
    events.length > 0 &&
    pendingPrompts.length === 0 &&
    isAtTail &&
    !aiAgents.some(
      (a) =>
        a.status === "THINKING" || a.status === "WORKING" || a.status === "WAITING"
    ) &&
    (sessionCompleted || aiAgents.some((a) => a.status === "DONE"))
  );
}

function extractEventEpochSeconds(ev: NormalizedEvent): number | null {
  if (typeof ev.epoch === "number" && Number.isFinite(ev.epoch) && ev.epoch > 0) {
    return ev.epoch > 1e12 ? ev.epoch / 1000 : ev.epoch;
  }
  if (ev.ts) {
    const parsed = Date.parse(ev.ts);
    if (!Number.isNaN(parsed)) return parsed / 1000;
  }
  return null;
}

function computeSessionDurationSeconds(events: NormalizedEvent[]): number {
  let minSec = Infinity;
  let maxSec = -Infinity;
  for (const ev of events) {
    const sec = extractEventEpochSeconds(ev);
    if (sec === null) continue;
    if (sec < minSec) minSec = sec;
    if (sec > maxSec) maxSec = sec;
  }
  if (!Number.isFinite(minSec) || !Number.isFinite(maxSec)) return 0;
  return Math.max(0, Math.round(maxSec - minSec));
}

function computeSessionTurns(
  aiAgents: AgentNodeSnapshot[],
  events: NormalizedEvent[]
): number {
  const eventsByAgent = new Map<string, NormalizedEvent[]>();
  let totalTurnEnds = 0;
  let totalUserInputs = 0;

  for (const ev of events) {
    if (ev.kind === "assistant_turn_end") totalTurnEnds += 1;
    if (ev.kind === "user_input") totalUserInputs += 1;
    if (!ev.agentId) continue;
    let list = eventsByAgent.get(ev.agentId);
    if (!list) {
      list = [];
      eventsByAgent.set(ev.agentId, list);
    }
    list.push(ev);
  }

  let agentTurnsSum = 0;
  for (const a of aiAgents) {
    const agEvs = eventsByAgent.get(a.id) ?? [];
    const turnEnds = agEvs.filter((e) => e.kind === "assistant_turn_end").length;
    const userIns = agEvs.filter((e) => e.kind === "user_input").length;
    const turns =
      turnEnds > 0 || userIns > 0
        ? Math.max(turnEnds, userIns)
        : (a.steps ?? 0) > 0 || a.toolCalls > 0
          ? 1
          : 0;
    agentTurnsSum += turns;
  }

  return Math.max(agentTurnsSum, totalTurnEnds, totalUserInputs);
}

export function buildSessionCompletionReport(
  input: BuildCompletionReportInput
): SessionCompletionReport {
  const aiAgents = input.agents.filter(isAiAgent);
  const summary = input.sessionUsage ?? synthesizeSessionUsage(aiAgents);
  const getStats = (a: AgentNodeSnapshot): AgentContextStats =>
    input.statsById?.get(a.id) ?? getAgentContextStats(a);

  const done = aiAgents.filter((a) => a.status === "DONE").length;
  const blocked = aiAgents.filter((a) => a.status === "BLOCKED").length;
  const idle = aiAgents.filter((a) => a.status === "IDLE").length;

  const hasBlocked = blocked > 0;
  const statusLabel = hasBlocked
    ? `Completed · ${blocked} Blocked`
    : "Session Complete";

  const durationSeconds = computeSessionDurationSeconds(input.events);
  const durationLabel = fmtDuration(durationSeconds);
  const turns = computeSessionTurns(aiAgents, input.events);
  const totalTools = aiAgents.reduce((s, a) => s + (a.toolCalls || 0), 0);

  const usageSourceLabel =
    summary.usageSource === "exact"
      ? "Exact"
      : summary.usageSource === "mixed"
        ? "Mixed"
        : "Estimated";

  // Aggregate cost & per-model breakdown from agents
  const modelMap = new Map<
    string,
    {
      agentCount: number;
      totalTokens: number;
      freshTokens: number;
      cachedTokens: number;
      costSum: number;
      hasCost: boolean;
    }
  >();
  let agentCostSum = 0;
  let hasAnyAgentCost = false;

  for (const a of aiAgents) {
    const u = a.usage;
    const modelName = u?.model || a.model || "Unknown";
    const total = u?.totalTokens ?? 0;
    const fresh = (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0);
    const cached = u?.cachedTokens ?? 0;
    const cost =
      typeof u?.costUsd === "number" && Number.isFinite(u.costUsd)
        ? u.costUsd
        : undefined;
    if (cost !== undefined) {
      agentCostSum += cost;
      hasAnyAgentCost = true;
    }
    const prev = modelMap.get(modelName);
    if (prev) {
      prev.agentCount += 1;
      prev.totalTokens += total;
      prev.freshTokens += fresh;
      prev.cachedTokens += cached;
      if (cost !== undefined) {
        prev.costSum += cost;
        prev.hasCost = true;
      }
    } else {
      modelMap.set(modelName, {
        agentCount: 1,
        totalTokens: total,
        freshTokens: fresh,
        cachedTokens: cached,
        costSum: cost ?? 0,
        hasCost: cost !== undefined,
      });
    }
  }

  const totalTokens = summary.totalTokens;
  const freshTokens = summary.inputTokens + summary.outputTokens;
  const cachedTokens = summary.cachedTokens;
  const cacheHitPercent =
    totalTokens > 0 ? Math.round((cachedTokens / totalTokens) * 100) : 0;

  const costUsd =
    typeof summary.costUsd === "number" && Number.isFinite(summary.costUsd)
      ? summary.costUsd
      : hasAnyAgentCost
        ? Math.round(agentCostSum * 10000) / 10000
        : undefined;
  const costLabel =
    costUsd !== undefined && costUsd > 0
      ? fmtUsd(costUsd)
      : costUsd === 0
        ? "$0.00"
        : "—";

  const models: CompletionModelBreakdown[] =
    modelMap.size > 0
      ? Array.from(modelMap.entries())
          .map(([model, b]) => ({
            model,
            agentCount: b.agentCount,
            totalTokens: b.totalTokens,
            freshTokens: b.freshTokens,
            cachedTokens: b.cachedTokens,
            sharePercent:
              totalTokens > 0
                ? Math.round((b.totalTokens / totalTokens) * 1000) / 10
                : aiAgents.length > 0
                  ? Math.round((b.agentCount / aiAgents.length) * 1000) / 10
                  : 0,
            ...(b.hasCost ? { costUsd: Math.round(b.costSum * 10000) / 10000 } : {}),
          }))
          .sort(
            (a, b) =>
              b.totalTokens - a.totalTokens ||
              (b.costUsd ?? 0) - (a.costUsd ?? 0) ||
              b.agentCount - a.agentCount
          )
      : summary.models.map((m) => ({
          model: m.model,
          agentCount: m.agentCount,
          totalTokens: m.totalTokens,
          freshTokens: 0,
          cachedTokens: 0,
          sharePercent: m.sharePercent,
        }));

  // Context Health & Smart Zone compliance
  const rootAgent = findRootAgent(aiAgents);
  const byContextDesc = [...aiAgents].sort((a, b) => {
    const sa = getStats(a);
    const sb = getStats(b);
    return (
      sb.contextPercent - sa.contextPercent ||
      sb.contextTokens - sa.contextTokens ||
      (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0)
    );
  });

  const peakAgent =
    (summary.peakContextAgentId
      ? aiAgents.find((a) => a.id === summary.peakContextAgentId)
      : undefined) ??
    byContextDesc[0] ??
    null;

  const mainContext = (() => {
    if (!rootAgent) return null;
    const st = getStats(rootAgent);
    const zone = getContextZone(st.contextPercent);
    const agentName = formatActorName(rootAgent.id, input.labelMap, rootAgent.label);
    const ratio =
      st.nominalContextWindow > 0
        ? `${fmtTokens(st.contextTokens)} / ${fmtContextWindow(st.nominalContextWindow)} · `
        : "";
    return {
      agentId: rootAgent.id,
      agentName,
      contextTokens: st.contextTokens,
      nominalContextWindow: st.nominalContextWindow,
      contextWindow: st.contextWindow,
      nominalContextPercent: st.nominalContextPercent,
      contextPercent: st.contextPercent,
      hasReservedCap: st.hasReservedCap,
      zoneLabel: zone.label,
      zoneCssClass: zone.cssClass,
      summaryText: `${ratio}${st.nominalContextPercent.toFixed(1)}%`,
    };
  })();

  const peakContext = (() => {
    if (!peakAgent) return null;
    const st = getStats(peakAgent);
    const zone = getContextZone(st.contextPercent);
    const agentName = formatActorName(peakAgent.id, input.labelMap, peakAgent.label);
    const ratio =
      st.nominalContextWindow > 0
        ? `${fmtTokens(st.contextTokens)} / ${fmtContextWindow(st.nominalContextWindow)} · `
        : "";
    return {
      agentId: peakAgent.id,
      agentName,
      contextTokens: st.contextTokens,
      nominalContextWindow: st.nominalContextWindow,
      nominalContextPercent: st.nominalContextPercent,
      contextPercent: st.contextPercent,
      zoneLabel: zone.label,
      zoneCssClass: zone.cssClass,
      summaryText: `${ratio}${st.nominalContextPercent.toFixed(1)}%`,
    };
  })();

  let smartCount = 0;
  let driftCount = 0;
  let compactCount = 0;
  for (const a of aiAgents) {
    const z = getContextZone(getStats(a).contextPercent).id;
    if (z === "smart") smartCount += 1;
    else if (z === "drift") driftCount += 1;
    else compactCount += 1;
  }
  const nonSmartParts: string[] = [];
  if (driftCount > 0) nonSmartParts.push(`${driftCount} Drift`);
  if (compactCount > 0) nonSmartParts.push(`${compactCount} Compact`);
  const smartSummaryText =
    `${smartCount}/${aiAgents.length} in Smart Zone` +
    (nonSmartParts.length > 0 ? ` (${nonSmartParts.join(", ")})` : "");

  // Top Contributors
  const contributors: CompletionContributor[] = [];

  const topCostAgent = [...aiAgents]
    .filter((a) => typeof a.usage?.costUsd === "number" && a.usage.costUsd > 0)
    .sort(
      (a, b) =>
        (b.usage?.costUsd ?? 0) - (a.usage?.costUsd ?? 0) ||
        (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0)
    )[0];
  if (topCostAgent && topCostAgent.usage?.costUsd) {
    contributors.push({
      kind: "cost",
      label: "Top Cost",
      agentId: topCostAgent.id,
      agentName: formatActorName(topCostAgent.id, input.labelMap, topCostAgent.label),
      valueLabel: fmtUsd(topCostAgent.usage.costUsd),
    });
  }

  const topTokensAgent = [...aiAgents].sort(
    (a, b) =>
      (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0) ||
      getFreshTokens(b) - getFreshTokens(a)
  )[0];
  if (topTokensAgent) {
    contributors.push({
      kind: "tokens",
      label: "Top Tokens",
      agentId: topTokensAgent.id,
      agentName: formatActorName(
        topTokensAgent.id,
        input.labelMap,
        topTokensAgent.label
      ),
      valueLabel: `${fmtTokens(topTokensAgent.usage?.totalTokens ?? 0)} tok`,
    });
  }

  if (peakAgent && peakContext) {
    contributors.push({
      kind: "context",
      label: "Peak Context",
      agentId: peakAgent.id,
      agentName: peakContext.agentName,
      valueLabel: `${peakContext.nominalContextPercent.toFixed(1)}%`,
    });
  }

  const bd = summary.breakdown;
  const credits =
    typeof bd?.totals.credits === "number" && Number.isFinite(bd.totals.credits)
      ? bd.totals.credits
      : typeof summary.credits === "number" && Number.isFinite(summary.credits)
        ? summary.credits
        : costUsd !== undefined
          ? Math.round(costUsd * 1000) / 10
          : undefined;
  const creditsLabel =
    credits !== undefined ? `${credits.toFixed(1)} cr` : "—";
  const premiumRequests =
    typeof bd?.totals.premiumRequests === "number" && Number.isFinite(bd.totals.premiumRequests)
      ? bd.totals.premiumRequests
      : typeof summary.premiumRequests === "number" && Number.isFinite(summary.premiumRequests)
        ? summary.premiumRequests
        : undefined;

  const activeTopCat = (bd?.byCategory ?? []).find(
    (c) => c.totalTokens > 0 || c.eventCount > 0
  );
  const topCategory = activeTopCat
    ? {
        category: activeTopCat.category,
        label: activeTopCat.label,
        totalTokens: activeTopCat.totalTokens,
        sharePercent: activeTopCat.sharePercent,
        credits: activeTopCat.credits,
      }
    : null;

  const tierSplit = (bd?.byTier ?? [])
    .filter((t) => t.agentCount > 0 || t.totalTokens > 0)
    .map((t) => ({
      tier: t.tier,
      agentCount: t.agentCount,
      sharePercent: t.sharePercent,
      credits: t.credits,
      totalTokens: t.totalTokens,
    }));

  const sevRank: Record<EfficiencyInsight["severity"], number> = {
    warning: 0,
    opportunity: 1,
    info: 2,
  };
  const topInsights = [...(bd?.insights ?? [])]
    .sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3))
    .slice(0, 2)
    .map((ins) => ({
      id: ins.id,
      severity: ins.severity,
      title: ins.title,
      recommendation: ins.recommendation,
    }));

  return {
    sessionId: input.sessionId,
    statusLabel,
    hasBlocked,
    durationSeconds,
    durationLabel,
    turns,
    totalTools,
    usageSource: summary.usageSource,
    usageSourceLabel,
    costUsd,
    costLabel,
    credits,
    creditsLabel,
    ...(premiumRequests !== undefined ? { premiumRequests } : {}),
    topCategory,
    tierSplit,
    topInsights,
    models,
    totalTokens,
    freshTokens,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cachedTokens,
    cacheHitPercent,
    mainContext,
    peakContext,
    smartZone: {
      smartCount,
      driftCount,
      compactCount,
      totalAgents: aiAgents.length,
      summaryText: smartSummaryText,
    },
    agentCounts: {
      total: aiAgents.length,
      done,
      blocked,
      idle,
    },
    contributors,
  };
}

export function formatSessionCompletionMarkdown(
  report: SessionCompletionReport
): string {
  const lines: string[] = [];
  const sessionSuffix = report.sessionId ? ` (${report.sessionId})` : "";
  lines.push(`## ${report.statusLabel}${sessionSuffix}`);
  lines.push(
    `**Duration:** ${report.durationLabel} · **Turns:** ${report.turns} · **Tool Calls:** ${report.totalTools} · **Source:** ${report.usageSourceLabel}`
  );
  lines.push("");

  lines.push("### Cost & Breakdown");
  lines.push(`- **Total Cost:** ${report.costLabel} (${report.usageSourceLabel})`);
  if (report.credits !== undefined) {
    const prPart =
      report.premiumRequests !== undefined
        ? ` · **Copilot PR:** ${report.premiumRequests}`
        : "";
    lines.push(`- **Compute Credits:** ${report.creditsLabel}${prPart}`);
  }
  if (report.topCategory) {
    lines.push(
      `- **Top Work Category:** ${report.topCategory.label} — ${fmtTokens(report.topCategory.totalTokens)} tok (${report.topCategory.sharePercent.toFixed(1)}% · ${report.topCategory.credits.toFixed(1)} cr)`
    );
  }
  if (report.tierSplit.length > 0) {
    const tierParts = report.tierSplit.map(
      (t) =>
        `${t.tier}: ${t.agentCount}a · ${t.sharePercent.toFixed(0)}% (${t.credits.toFixed(1)} cr)`
    );
    lines.push(`- **Tier Split:** ${tierParts.join(" | ")}`);
  }
  if (report.models.length > 0) {
    for (const m of report.models) {
      const costPart =
        typeof m.costUsd === "number" && m.costUsd > 0 ? ` · ${fmtUsd(m.costUsd)}` : "";
      lines.push(
        `- **${m.model}:** ${m.agentCount} ${m.agentCount === 1 ? "agent" : "agents"} · ${fmtTokens(m.totalTokens)} tok (${m.sharePercent.toFixed(0)}%)${costPart}`
      );
    }
  }
  lines.push("");

  lines.push("### Token Efficiency");
  lines.push(
    `- **Fresh Tokens:** ${fmtTokens(report.freshTokens)} (${fmtTokens(report.inputTokens)} in / ${fmtTokens(report.outputTokens)} out)`
  );
  lines.push(
    `- **Cached Tokens:** ${fmtTokens(report.cachedTokens)} (${report.cacheHitPercent}% cache hit)`
  );
  lines.push(`- **Total Tokens:** ${fmtTokens(report.totalTokens)}`);
  lines.push("");

  lines.push("### Context Health");
  if (report.mainContext) {
    lines.push(
      `- **Main Agent (${report.mainContext.agentName}):** ${report.mainContext.summaryText} (${report.mainContext.zoneLabel})`
    );
  }
  if (report.peakContext) {
    lines.push(
      `- **Peak Context (${report.peakContext.agentName}):** ${report.peakContext.summaryText} (${report.peakContext.zoneLabel})`
    );
  }
  lines.push(`- **Smart Zone Compliance:** ${report.smartZone.summaryText}`);
  lines.push("");

  lines.push("### Agents & Activity");
  lines.push(
    `- **Agents (${report.agentCounts.total}):** ${report.agentCounts.done} Done · ${report.agentCounts.blocked} Blocked · ${report.agentCounts.idle} Idle`
  );
  lines.push(
    `- **Models Active:** ${report.models.length} · **Turns:** ${report.turns} · **Tool Calls:** ${report.totalTools}`
  );

  if (report.topInsights.length > 0) {
    lines.push("");
    lines.push("### Top Efficiency Insights");
    for (const ins of report.topInsights) {
      lines.push(`- [${ins.severity}] **${ins.title}:** ${ins.recommendation}`);
    }
  }

  if (report.contributors.length > 0) {
    lines.push("");
    lines.push("### Top Contributors");
    for (const c of report.contributors) {
      lines.push(`- **${c.label}:** ${c.agentName} (${c.valueLabel})`);
    }
  }

  return lines.join("\n");
}
