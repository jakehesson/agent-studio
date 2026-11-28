import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentNodeSnapshot,
  ModelTier,
  NormalizedEvent,
  PendingHumanPrompt,
  SessionUsageSummary,
  WorkCategoryId,
} from "../../web/src/types.js";

type UsageSortBy = "context" | "total" | "fresh" | "cost" | "credits" | "name";
type UsageStatusFilter = "all" | "active" | "done" | "blocked" | "idle";
type UsageZoneFilter = "all" | "smart" | "drift" | "compact";

interface UsageFilterSortOptions {
  sortBy?: UsageSortBy;
  statusFilter?: UsageStatusFilter;
  zoneFilter?: UsageZoneFilter;
  modelFilter?: string;
  categoryFilter?: WorkCategoryId | "all";
  searchQuery?: string;
  labelMap?: Map<string, string>;
  agentCreditsById?: Map<string, number>;
  agentCategoryById?: Map<string, WorkCategoryId>;
}

interface UsageFilterSortResult {
  agents: AgentNodeSnapshot[];
  matchingIds: Set<string>;
  rootAgentId: string | null;
  hasActiveFilters: boolean;
}

interface SessionCompletionCheckInput {
  agents: AgentNodeSnapshot[];
  events: NormalizedEvent[];
  pendingPrompts?: PendingHumanPrompt[];
  sessionCompleted?: boolean;
  isAtTail?: boolean;
}

interface CompletionContributor {
  kind: "cost" | "tokens" | "context";
  label: string;
  agentId: string;
  agentName: string;
  valueLabel: string;
}

interface SessionCompletionReport {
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
    severity: "info" | "opportunity" | "warning";
    title: string;
    recommendation: string;
  }>;
  models: Array<{
    model: string;
    agentCount: number;
    totalTokens: number;
    freshTokens: number;
    cachedTokens: number;
    sharePercent: number;
    costUsd?: number;
  }>;
  totalTokens: number;
  freshTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheHitPercent: number;
  mainContext: {
    agentId: string;
    agentName: string;
    summaryText: string;
  } | null;
  peakContext: {
    agentId: string;
    agentName: string;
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

interface BuildCompletionReportInput {
  sessionId?: string;
  agents: AgentNodeSnapshot[];
  events: NormalizedEvent[];
  sessionUsage?: SessionUsageSummary;
  labelMap?: Map<string, string>;
}

interface WebUsageReportExports {
  filterAndSortUsageAgents(
    agents: AgentNodeSnapshot[],
    opts?: UsageFilterSortOptions
  ): UsageFilterSortResult;
  isSessionCompletedForReport(input: SessionCompletionCheckInput): boolean;
  buildSessionCompletionReport(
    input: BuildCompletionReportInput
  ): SessionCompletionReport;
  formatSessionCompletionMarkdown(report: SessionCompletionReport): string;
}

const REPO_ROOT = path.resolve(process.cwd());

function loadTranspiledTsModule<T>(
  relPath: string,
  resolveImport?: (specifier: string) => unknown
): T {
  const absPath = path.join(REPO_ROOT, relPath);
  const source = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Partial<T> };
  const requireStub = (specifier: string) => {
    if (resolveImport) {
      return resolveImport(specifier);
    }
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

const webUtils = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils.ts"
);

const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier} in web/src/state/snapshot.ts`);
  }
);

const usageReport = loadTranspiledTsModule<WebUsageReportExports>(
  "web/src/state/usageReport.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "./snapshot.js") return webSnapshot;
    throw new Error(`Unexpected import ${specifier} in web/src/state/usageReport.ts`);
  }
);

function makeAgent(
  overrides: Partial<AgentNodeSnapshot> = {}
): AgentNodeSnapshot {
  return {
    id: "root",
    label: "Coordinator",
    ide: "claude-code",
    status: "DONE",
    toolCalls: 0,
    messagesSent: 0,
    messagesReceived: 0,
    ...overrides,
  };
}

function makeEvent(
  idx: number,
  partial: Partial<NormalizedEvent> & Pick<NormalizedEvent, "kind">
): NormalizedEvent {
  return {
    id: partial.id ?? `ev-${idx}`,
    ts: partial.ts ?? `2026-11-28T12:00:0${idx % 10}.000Z`,
    epoch: partial.epoch ?? 1795867200 + idx,
    ide: partial.ide ?? "claude-code",
    channel: partial.channel ?? "passive",
    sessionId: partial.sessionId ?? "sess-report",
    agentId: partial.agentId ?? "root",
    summary: partial.summary ?? partial.kind,
    ...partial,
  };
}

function makePrompt(agentId = "root"): PendingHumanPrompt {
  return {
    id: "prompt-1",
    agentId,
    agentLabel: "Coordinator",
    kind: "question",
    title: "Choose an option",
    questions: [],
    blockingToolCall: true,
  };
}

describe("S1-84 web/src/state/usageReport helpers", () => {
  it("filterAndSortUsageAgents pins Main on default context sort and lets explicit sorts order naturally", () => {
    const agents: AgentNodeSnapshot[] = [
      makeAgent({
        id: "ext:human",
        label: "User",
        nodeType: "human",
        status: "IDLE",
      }),
      makeAgent({
        id: "ext:shell",
        label: "Local Shell",
        nodeType: "external",
        status: "IDLE",
      }),
      makeAgent({
        id: "root",
        label: "Coordinator",
        status: "WORKING",
        model: "claude-opus-4-6",
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 10_000,
          outputTokens: 5_000,
          cachedTokens: 20_000,
          totalTokens: 35_000,
          contextTokens: 40_000,
          contextWindow: 200_000,
          contextPercent: 20,
          costUsd: 0.12,
        },
      }),
      makeAgent({
        id: "sub-alpha",
        label: "Alpha Reviewer",
        parentAgentId: "root",
        status: "DONE",
        model: "claude-sonnet-4-6",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 40_000,
          outputTokens: 10_000,
          cachedTokens: 60_000,
          totalTokens: 110_000,
          contextTokens: 120_000,
          contextWindow: 200_000,
          contextPercent: 60,
          costUsd: 0.45,
        },
      }),
      makeAgent({
        id: "sub-beta",
        label: "Beta Tester",
        parentAgentId: "root",
        status: "BLOCKED",
        model: "gpt-5.4",
        usage: {
          model: "gpt-5.4",
          modelSource: "exact",
          usageSource: "estimated",
          inputTokens: 70_000,
          outputTokens: 20_000,
          cachedTokens: 10_000,
          totalTokens: 100_000,
          contextTokens: 750_000,
          contextWindow: 1_000_000,
          contextPercent: 75,
          costUsd: 0.30,
        },
      }),
    ];

    const byCtx = usageReport.filterAndSortUsageAgents(agents, {
      sortBy: "context",
    });
    assert.deepEqual(
      byCtx.agents.map((a) => a.id),
      ["root", "sub-beta", "sub-alpha"]
    );
    assert.equal(byCtx.rootAgentId, "root");
    assert.equal(byCtx.hasActiveFilters, false);

    const byTotal = usageReport.filterAndSortUsageAgents(agents, {
      sortBy: "total",
    });
    assert.deepEqual(
      byTotal.agents.map((a) => a.id),
      ["sub-alpha", "sub-beta", "root"]
    );

    const byFresh = usageReport.filterAndSortUsageAgents(agents, {
      sortBy: "fresh",
    });
    assert.deepEqual(
      byFresh.agents.map((a) => a.id),
      ["sub-beta", "sub-alpha", "root"]
    );

    const byCost = usageReport.filterAndSortUsageAgents(agents, {
      sortBy: "cost",
    });
    assert.deepEqual(
      byCost.agents.map((a) => a.id),
      ["sub-alpha", "sub-beta", "root"]
    );

    const byName = usageReport.filterAndSortUsageAgents(agents, {
      sortBy: "name",
    });
    assert.deepEqual(
      byName.agents.map((a) => a.id),
      ["sub-alpha", "sub-beta", "root"]
    );
  });

  it("filterAndSortUsageAgents filters by status, zone (including usable % with reserved cap), model, and search", () => {
    const agents: AgentNodeSnapshot[] = [
      makeAgent({
        id: "root",
        label: "Coordinator",
        role: "orchestrator",
        status: "THINKING",
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 5_000,
          outputTokens: 1_000,
          cachedTokens: 0,
          totalTokens: 6_000,
          contextTokens: 30_000,
          contextWindow: 200_000,
          contextPercent: 15,
        },
      }),
      makeAgent({
        id: "fe-dev",
        label: "Frontend Engineer",
        parentAgentId: "root",
        role: "frontend",
        status: "DONE",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 20_000,
          outputTokens: 5_000,
          cachedTokens: 50_000,
          totalTokens: 75_000,
          // 70k / 160k usable = 43.75% (Drift), even though 70k / 200k nominal = 35%
          contextTokens: 70_000,
          contextWindow: 160_000,
          nominalContextWindow: 200_000,
          contextPercent: 43.8,
        },
      }),
      makeAgent({
        id: "qa-val",
        label: "QA Validator",
        parentAgentId: "root",
        role: "qa",
        status: "IDLE",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 15_000,
          outputTokens: 5_000,
          cachedTokens: 0,
          totalTokens: 20_000,
          contextTokens: 150_000,
          contextWindow: 200_000,
          contextPercent: 75,
        },
      }),
    ];

    const active = usageReport.filterAndSortUsageAgents(agents, {
      statusFilter: "active",
    });
    assert.deepEqual(active.agents.map((a) => a.id), ["root"]);
    assert.equal(active.hasActiveFilters, true);

    const drift = usageReport.filterAndSortUsageAgents(agents, {
      zoneFilter: "drift",
    });
    assert.deepEqual(drift.agents.map((a) => a.id), ["fe-dev"]);

    const compact = usageReport.filterAndSortUsageAgents(agents, {
      zoneFilter: "compact",
    });
    assert.deepEqual(compact.agents.map((a) => a.id), ["qa-val"]);

    const byModel = usageReport.filterAndSortUsageAgents(agents, {
      modelFilter: "claude-sonnet-4-6",
    });
    assert.deepEqual(
      byModel.agents.map((a) => a.id),
      ["qa-val", "fe-dev"]
    );

    const bySearch = usageReport.filterAndSortUsageAgents(agents, {
      searchQuery: "  frontend ",
    });
    assert.deepEqual(bySearch.agents.map((a) => a.id), ["fe-dev"]);
    assert.equal(bySearch.matchingIds.has("fe-dev"), true);
    assert.equal(bySearch.matchingIds.has("root"), false);
  });

  it("isSessionCompletedForReport enforces all completion predicate guards", () => {
    const doneRoot = makeAgent({ id: "root", status: "DONE" });
    const idleSub = makeAgent({ id: "sub", parentAgentId: "root", status: "IDLE" });
    const evs = [makeEvent(0, { kind: "assistant_turn_end" })];

    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [doneRoot, idleSub],
        events: evs,
        pendingPrompts: [],
        sessionCompleted: false,
        isAtTail: true,
      }),
      true
    );

    // False when no AI agents
    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [makeAgent({ id: "ext:human", nodeType: "human", status: "DONE" })],
        events: evs,
        pendingPrompts: [],
        sessionCompleted: true,
        isAtTail: true,
      }),
      false
    );

    // False when no events
    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [doneRoot],
        events: [],
        pendingPrompts: [],
        sessionCompleted: true,
        isAtTail: true,
      }),
      false
    );

    // False when pending prompt exists
    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [doneRoot],
        events: evs,
        pendingPrompts: [makePrompt()],
        sessionCompleted: true,
        isAtTail: true,
      }),
      false
    );

    // False when scrubbed away from tail
    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [doneRoot],
        events: evs,
        pendingPrompts: [],
        sessionCompleted: true,
        isAtTail: false,
      }),
      false
    );

    // False when any AI agent is THINKING / WORKING / WAITING
    for (const activeStatus of ["THINKING", "WORKING", "WAITING"] as const) {
      assert.equal(
        usageReport.isSessionCompletedForReport({
          agents: [doneRoot, makeAgent({ id: "sub", parentAgentId: "root", status: activeStatus })],
          events: evs,
          pendingPrompts: [],
          sessionCompleted: true,
          isAtTail: true,
        }),
        false
      );
    }

    // False when only IDLE and sessionCompleted is false
    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [idleSub],
        events: evs,
        pendingPrompts: [],
        sessionCompleted: false,
        isAtTail: true,
      }),
      false
    );

    // True when sessionCompleted is true even if agents are IDLE / BLOCKED
    assert.equal(
      usageReport.isSessionCompletedForReport({
        agents: [makeAgent({ id: "root", status: "BLOCKED" })],
        events: evs,
        pendingPrompts: [],
        sessionCompleted: true,
        isAtTail: true,
      }),
      true
    );
  });

  it("buildSessionCompletionReport and formatSessionCompletionMarkdown aggregate metrics, contributors, and Markdown", () => {
    const agents: AgentNodeSnapshot[] = [
      makeAgent({
        id: "root",
        label: "Coordinator",
        status: "DONE",
        toolCalls: 4,
        model: "claude-opus-4-6",
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 20_000,
          outputTokens: 5_000,
          cachedTokens: 75_000,
          totalTokens: 100_000,
          contextTokens: 50_000,
          contextWindow: 200_000,
          contextPercent: 25,
          costUsd: 0.42,
        },
      }),
      makeAgent({
        id: "be-dev",
        label: "Backend Engineer",
        parentAgentId: "root",
        status: "BLOCKED",
        toolCalls: 7,
        model: "claude-sonnet-4-6",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "estimated",
          inputTokens: 40_000,
          outputTokens: 10_000,
          cachedTokens: 150_000,
          totalTokens: 200_000,
          contextTokens: 120_000,
          contextWindow: 200_000,
          contextPercent: 60,
          costUsd: 0.28,
        },
      }),
    ];

    const events: NormalizedEvent[] = [
      makeEvent(0, { kind: "session_start", epoch: 1795867200, agentId: "root" }),
      makeEvent(1, { kind: "user_input", epoch: 1795867210, agentId: "root" }),
      makeEvent(2, { kind: "assistant_turn_end", epoch: 1795867275, agentId: "be-dev" }),
      makeEvent(3, { kind: "assistant_turn_end", epoch: 1795867325, agentId: "root" }),
    ];

    const sessionUsage: SessionUsageSummary = {
      totalTokens: 300_000,
      inputTokens: 60_000,
      outputTokens: 15_000,
      cachedTokens: 225_000,
      peakContextPercent: 60,
      peakContextAgentId: "be-dev",
      usageSource: "mixed",
      costUsd: 0.70,
      models: [
        { model: "claude-sonnet-4-6", agentCount: 1, totalTokens: 200_000, sharePercent: 66.7 },
        { model: "claude-opus-4-6", agentCount: 1, totalTokens: 100_000, sharePercent: 33.3 },
      ],
    };

    const report = usageReport.buildSessionCompletionReport({
      sessionId: "sess-123",
      agents,
      events,
      sessionUsage,
    });

    assert.equal(report.statusLabel, "Completed · 1 Blocked");
    assert.equal(report.hasBlocked, true);
    assert.equal(report.durationSeconds, 125);
    assert.equal(report.durationLabel, "2m 5s");
    assert.equal(report.turns, 2);
    assert.equal(report.totalTools, 11);
    assert.equal(report.usageSourceLabel, "Mixed");
    assert.equal(report.costLabel, "$0.70");
    assert.equal(report.freshTokens, 75_000);
    assert.equal(report.cachedTokens, 225_000);
    assert.equal(report.cacheHitPercent, 75);
    assert.equal(report.mainContext?.agentId, "root");
    assert.equal(report.mainContext?.summaryText, "50.0k / 200k · 25.0%");
    assert.equal(report.peakContext?.agentId, "be-dev");
    assert.equal(report.peakContext?.summaryText, "120.0k / 200k · 60.0%");
    assert.equal(report.smartZone.smartCount, 1);
    assert.equal(report.smartZone.driftCount, 1);
    assert.equal(report.smartZone.compactCount, 0);
    assert.deepEqual(report.agentCounts, {
      total: 2,
      done: 1,
      blocked: 1,
      idle: 0,
    });
    assert.equal(report.contributors.length, 3);
    assert.equal(report.contributors[0]?.kind, "cost");
    assert.equal(report.contributors[0]?.agentId, "root");
    assert.equal(report.contributors[1]?.kind, "tokens");
    assert.equal(report.contributors[1]?.agentId, "be-dev");
    assert.equal(report.contributors[2]?.kind, "context");
    assert.equal(report.contributors[2]?.agentId, "be-dev");

    const md = usageReport.formatSessionCompletionMarkdown(report);
    assert.match(md, /## Completed · 1 Blocked \(sess-123\)/);
    assert.match(md, /\*\*Duration:\*\* 2m 5s/);
    assert.match(md, /\*\*Total Cost:\*\* \$0\.70 \(Mixed\)/);
    assert.match(md, /\*\*Cached Tokens:\*\* 225\.0k \(75% cache hit\)/);
    assert.match(md, /\*\*Smart Zone Compliance:\*\* 1\/2 in Smart Zone \(1 Drift\)/);
    assert.match(md, /\*\*Top Cost:\*\* Coordinator \(\$0\.42\)/);
    assert.match(md, /\*\*Top Tokens:\*\* Backend Engineer \(200\.0k tok\)/);
    assert.match(md, /\*\*Peak Context:\*\* Backend Engineer \(60\.0%\)/);
  });

  it("UsageDashboard source obeys click-to-highlight and HTML escaping invariants", () => {
    const usageSrc = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/components/UsageDashboard.ts"),
      "utf8"
    );
    assert.equal(usageSrc.includes("onSelectAgent?.("), false);
    assert.equal(usageSrc.includes("onHighlightAgent?.("), true);
    assert.equal(usageSrc.includes("data-usage-copy-report"), true);
    assert.equal(usageSrc.includes('role="status"'), true);
    assert.equal(usageSrc.includes("disabled"), false);
  });

  it("filterAndSortUsageAgents supports credits sort and categoryFilter", () => {
    const agents: AgentNodeSnapshot[] = [
      makeAgent({
        id: "root",
        label: "Coordinator",
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 5_000,
          outputTokens: 1_000,
          cachedTokens: 10_000,
          totalTokens: 16_000,
          contextTokens: 15_000,
          contextWindow: 200_000,
          contextPercent: 7.5,
          credits: 12.4,
          dominantCategory: "orchestration_subagents",
        },
      }),
      makeAgent({
        id: "fe-dev",
        label: "Frontend Engineer",
        parentAgentId: "root",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 12_000,
          outputTokens: 4_000,
          cachedTokens: 30_000,
          totalTokens: 46_000,
          contextTokens: 40_000,
          contextWindow: 200_000,
          contextPercent: 20,
          credits: 28.6,
          dominantCategory: "code_editing",
        },
      }),
      makeAgent({
        id: "qa-val",
        label: "QA Validator",
        parentAgentId: "root",
        usage: {
          model: "claude-haiku-4-5",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 4_000,
          outputTokens: 500,
          cachedTokens: 5_000,
          totalTokens: 9_500,
          contextTokens: 8_000,
          contextWindow: 200_000,
          contextPercent: 4,
          costUsd: 0.05,
        },
      }),
    ];

    const byCredits = usageReport.filterAndSortUsageAgents(agents, {
      sortBy: "credits",
    });
    assert.deepEqual(
      byCredits.agents.map((a) => a.id),
      ["fe-dev", "root", "qa-val"]
    );

    const byCat = usageReport.filterAndSortUsageAgents(agents, {
      categoryFilter: "code_editing",
    });
    assert.equal(byCat.hasActiveFilters, true);
    assert.deepEqual(byCat.agents.map((a) => a.id), ["fe-dev"]);

    const byCatMap = usageReport.filterAndSortUsageAgents(agents, {
      categoryFilter: "shell_build_tests",
      agentCategoryById: new Map([["qa-val", "shell_build_tests"]]),
    });
    assert.deepEqual(byCatMap.agents.map((a) => a.id), ["qa-val"]);
  });

  it("buildSessionCompletionReport and Markdown include Credits, Top Category, Tier Split, and Top Insights from breakdown", () => {
    const agents: AgentNodeSnapshot[] = [
      makeAgent({
        id: "root",
        label: "Coordinator",
        status: "DONE",
        toolCalls: 3,
        model: "claude-opus-4-6",
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 10_000,
          outputTokens: 2_000,
          cachedTokens: 40_000,
          totalTokens: 52_000,
          contextTokens: 45_000,
          contextWindow: 200_000,
          contextPercent: 22.5,
          costUsd: 0.35,
          credits: 35,
        },
      }),
    ];
    const events: NormalizedEvent[] = [
      makeEvent(0, { kind: "user_input", epoch: 1795867200, agentId: "root" }),
      makeEvent(1, { kind: "assistant_turn_end", epoch: 1795867260, agentId: "root" }),
    ];

    const sessionUsage: SessionUsageSummary = {
      totalTokens: 52_000,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cachedTokens: 40_000,
      peakContextPercent: 22.5,
      peakContextAgentId: "root",
      usageSource: "exact",
      costUsd: 0.35,
      credits: 35,
      premiumRequests: 3,
      models: [{ model: "claude-opus-4-6", agentCount: 1, totalTokens: 52_000, sharePercent: 100 }],
      breakdown: {
        composition: {
          uncachedInputTokens: 10_000,
          cacheReadTokens: 35_000,
          cacheWriteTokens: 5_000,
          nonReasoningOutputTokens: 1_500,
          reasoningTokens: 500,
          totalTokens: 52_000,
          freshTokens: 12_000,
          cacheSplitKnown: true,
          cacheHitRate: 70,
          effectiveMultiplier: 4.33,
          reasoningSource: "exact",
        },
        byCategory: [
          {
            category: "code_editing",
            label: "Code Editing",
            attribution: "attributed",
            uncachedInputTokens: 6_000,
            cacheReadTokens: 25_000,
            cacheWriteTokens: 3_000,
            outputTokens: 1_200,
            reasoningTokens: 300,
            freshTokens: 7_200,
            totalTokens: 35_200,
            sharePercent: 67.7,
            freshSharePercent: 60,
            costUsd: 0.24,
            credits: 24,
            eventCount: 5,
            toolCalls: 3,
            errorCount: 0,
            topTools: ["edit_file"],
          },
        ],
        byAgent: [],
        byModel: [],
        byTier: [
          {
            tier: "reasoning",
            agentCount: 1,
            modelCount: 1,
            totalTokens: 52_000,
            freshTokens: 12_000,
            sharePercent: 100,
            costUsd: 0.35,
            credits: 35,
            premiumRequests: 3,
          },
        ],
        insights: [
          {
            id: "ins-info",
            severity: "info",
            title: "Info item",
            detail: "Info detail",
            recommendation: "Info rec",
            metricValue: 1,
            metricUnit: "count",
          },
          {
            id: "ins-warn",
            severity: "warning",
            title: "High reasoning share",
            detail: "Reasoning tokens high",
            recommendation: "Switch subagents to balanced tier",
            metricValue: 35,
            metricUnit: "%",
          },
        ],
        totals: {
          costUsd: 0.35,
          costSource: "exact",
          credits: 35,
          creditUnit: "compute_credits",
          creditSource: "exact",
          premiumRequests: 3,
          turns: 1,
        },
      },
    };

    const report = usageReport.buildSessionCompletionReport({
      sessionId: "sess-bd",
      agents,
      events,
      sessionUsage,
    });

    assert.equal(report.credits, 35);
    assert.equal(report.creditsLabel, "35.0 cr");
    assert.equal(report.premiumRequests, 3);
    assert.equal(report.topCategory?.category, "code_editing");
    assert.equal(report.tierSplit.length, 1);
    assert.equal(report.topInsights[0]?.id, "ins-warn");

    const md = usageReport.formatSessionCompletionMarkdown(report);
    assert.match(md, /\*\*Compute Credits:\*\* 35\.0 cr · \*\*Copilot PR:\*\* 3/);
    assert.match(md, /\*\*Top Work Category:\*\* Code Editing — 35\.2k tok \(67\.7% · 24\.0 cr\)/);
    assert.match(md, /\*\*Tier Split:\*\* reasoning: 1a · 100% \(35\.0 cr\)/);
    assert.match(md, /### Top Efficiency Insights/);
    assert.match(md, /\[warning\] \*\*High reasoning share:\*\* Switch subagents to balanced tier/);
  });
});
