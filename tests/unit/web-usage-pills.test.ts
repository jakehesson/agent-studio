import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentNodeSnapshot,
  EmbedScope,
  RetrospectiveHistoryResponse,
  SessionRetrospectivePacket,
  SessionUsageBreakdown,
  SessionUsageSummary,
  UsageInsightsResponse,
} from "../../web/src/types.js";

interface GroupedInsightAgentPill {
  key: string;
  label: string;
  agentIds: string[];
  count: number;
  title: string;
  ariaLabel: string;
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
    if (resolveImport) return resolveImport(specifier);
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

interface WebUtilsExports {
  groupAffectedAgentsForInsight(
    affectedAgentIds: readonly string[] | undefined,
    agents?: ReadonlyArray<{ id: string; label?: string }>,
    labelMap?: Map<string, string>
  ): GroupedInsightAgentPill[];
  formatActorName(
    id: string | undefined | null,
    labelMap?: Map<string, string>,
    explicitLabel?: string
  ): string;
}

const webUtils = loadTranspiledTsModule<WebUtilsExports>("web/src/utils.ts");
const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier}`);
  }
);
const webUsageReport = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/usageReport.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "./snapshot.js") return webSnapshot;
    throw new Error(`Unexpected import ${specifier}`);
  }
);
const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/feedbackUrl.ts"
);
const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/modelIndex.ts"
);
const webApi = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/api.ts",
  (specifier) => {
    if (specifier === "./state/snapshot.js") return webSnapshot;
    if (specifier === "./state/modelIndex.js") return webModelIndex;
    if (specifier === "./utils.js") return webUtils;
    if (specifier === "./utils/feedbackUrl.js") return webFeedbackUrl;
    throw new Error(`Unexpected import ${specifier}`);
  }
);
const webUsageDashboard = loadTranspiledTsModule<{
  UsageDashboard: new (container: unknown) => {
    render(opts: Record<string, unknown>): void;
  };
}>("web/src/components/UsageDashboard.ts", (specifier) => {
  if (specifier === "../state/snapshot.js") return webSnapshot;
  if (specifier === "../state/usageReport.js") return webUsageReport;
  if (specifier === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${specifier}`);
});
const webContextPoolPanel = loadTranspiledTsModule<{
  ContextPoolPanel: new () => {
    getElement(): { innerHTML: string };
    mountInto(placeholder: unknown): void;
    setEmbedScope(scope: EmbedScope): void;
    load(projectId: string, workspace?: string): Promise<void>;
    refresh(): Promise<void>;
    dispose(): void;
  };
}>("web/src/components/ContextPoolPanel.ts", (specifier) => {
  if (specifier === "../api.js") return webApi;
  if (specifier === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${specifier}`);
});
const webUsageView = loadTranspiledTsModule<{
  UsageView: new (root: unknown, cb?: Record<string, unknown>) => {
    setEmbedScope(scope: EmbedScope): void;
    load(
      projectId: string,
      workspace?: string,
      opts?: { focusSessionId?: string; openRetro?: boolean }
    ): Promise<void>;
    dispose(): void;
  };
}>("web/src/views/Usage.ts", (specifier) => {
  if (specifier === "../api.js") return webApi;
  if (specifier === "../components/ContextPoolPanel.js") return webContextPoolPanel;
  if (specifier === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${specifier}`);
});

const origFetch = globalThis.fetch;
const origDocument = (globalThis as { document?: unknown }).document;
const origWindow = (globalThis as { window?: unknown }).window;
const origCss = (globalThis as { CSS?: unknown }).CSS;

afterEach(() => {
  globalThis.fetch = origFetch;
  (globalThis as { document?: unknown }).document = origDocument;
  (globalThis as { window?: unknown }).window = origWindow;
  (globalThis as { CSS?: unknown }).CSS = origCss;
});

function makeAgent(id: string, label: string): AgentNodeSnapshot {
  return {
    id,
    label,
    role: label,
    ide: "antigravity",
    status: "WORKING",
    model: "gemini-4-hydrogen",
    toolCalls: 4,
    messagesSent: 1,
    messagesReceived: 1,
    usage: {
      model: "gemini-4-hydrogen",
      modelSource: "exact",
      usageSource: "exact",
      inputTokens: 4_000,
      outputTokens: 1_000,
      cachedTokens: 2_000,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      reasoningSource: "none",
      tier: "balanced",
      credits: 4,
      creditSource: "exact",
      turns: 1,
      dominantCategory: "code_editing",
      totalTokens: 7_000,
      contextTokens: 7_000,
      contextWindow: 200_000,
      contextPercent: 3.5,
      costUsd: 0.04,
    },
  };
}

function makeFakeDashboardContainer(clientWidth = 720) {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  let focusedSelector: string | null = null;
  let activeEl: Record<string, unknown> | null = null;
  return {
    innerHTML: "",
    scrollTop: 0,
    clientWidth,
    contains: () => true,
    setActiveEl(el: Record<string, unknown> | null) {
      activeEl = el;
      (globalThis as { document?: unknown }).document = { activeElement: activeEl };
    },
    getFocusedSelector() {
      return focusedSelector;
    },
    querySelector(sel: string) {
      if (sel.includes("data-usage-agent-group")) {
        return {
          focus() {
            focusedSelector = sel;
          },
        };
      }
      return null;
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    emitClick(fakeTarget: Record<string, unknown>) {
      for (const fn of listeners.get("click") ?? []) {
        fn({ target: fakeTarget });
      }
    },
  };
}

describe("S1-169 Web UI Grouped Insight Agent Pills & Theme/Responsive Parity", () => {
  it("groupAffectedAgentsForInsight collapses colliding labels, preserves order, and builds accessible labels", () => {
    const agents = [
      { id: "backend-engineer", label: "Backend Engineer" },
      { id: "backend-engineer-2", label: "Backend Engineer" },
      { id: "backend-engineer-5", label: "Backend Engineer" },
      { id: "qa-validator", label: "QA Validator" },
    ];
    const labelMap = new Map<string, string>([
      ["backend-engineer", "Backend Engineer"],
      ["backend-engineer-2", "Backend Engineer"],
      ["backend-engineer-5", "Backend Engineer"],
      ["qa-validator", "QA Validator"],
    ]);

    const grouped = webUtils.groupAffectedAgentsForInsight(
      [
        "backend-engineer",
        "backend-engineer-2",
        "qa-validator",
        "backend-engineer-2", // duplicate raw ID ignored
        "backend-engineer-5",
        "  ", // blank ignored
      ],
      agents,
      labelMap
    );

    assert.equal(grouped.length, 2);
    assert.deepEqual(grouped[0], {
      key: "backend engineer",
      label: "Backend Engineer",
      agentIds: ["backend-engineer", "backend-engineer-2", "backend-engineer-5"],
      count: 3,
      title: "Backend Engineer ×3: backend-engineer, backend-engineer-2, backend-engineer-5",
      ariaLabel:
        "Backend Engineer, 3 instances (backend-engineer, backend-engineer-2, backend-engineer-5)",
    });
    assert.deepEqual(grouped[1], {
      key: "qa validator",
      label: "QA Validator",
      agentIds: ["qa-validator"],
      count: 1,
      title: "QA Validator (qa-validator)",
      ariaLabel: "QA Validator (qa-validator)",
    });
    assert.deepEqual(webUtils.groupAffectedAgentsForInsight([]), []);
    assert.deepEqual(webUtils.groupAffectedAgentsForInsight(undefined), []);
  });

  it("UsageDashboard renders grouped pills, cycles agentIds on click, clears on final click, and restores focus", () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (s: string) => s };
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const agents = [
      makeAgent("backend-engineer", "Backend Engineer"),
      makeAgent("backend-engineer-2", "Backend Engineer"),
      makeAgent("backend-engineer-5", "Backend Engineer"),
      makeAgent("qa-validator", "QA Validator"),
    ];
    const breakdown: SessionUsageBreakdown = {
      composition: {
        uncachedInputTokens: 16_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        nonReasoningOutputTokens: 3_000,
        reasoningTokens: 1_000,
        totalTokens: 28_000,
        freshTokens: 19_000,
        cacheSplitKnown: true,
        cacheHitRate: 28.6,
        effectiveMultiplier: 1.47,
        reasoningSource: "exact",
      },
      byCategory: [],
      byAgent: [],
      byModel: [],
      byTier: [],
      totals: {
        costUsd: 0.16,
        costSource: "exact",
        credits: 16,
        creditUnit: "compute_credits",
        creditSource: "exact",
        turns: 1,
      },
      insights: [
        {
          id: "shell-1",
          severity: "warning",
          title: "Heavy shell output",
          detail: "Shell, build & test commands account for 62% of fresh tokens (12,000 fresh / 18,000 total across 4 calls).",
          recommendation: "Cap build and test output with --quiet or tail.",
          metricValue: 62,
          metricUnit: "%",
          estimatedSavingsTokens: 4_800,
          estimatedSavingsCredits: 1.8,
          affectedAgentIds: [
            "backend-engineer",
            "backend-engineer-2",
            "backend-engineer-5",
            "qa-validator",
          ],
        },
      ],
    };
    const summary: SessionUsageSummary = {
      totalTokens: 28_000,
      inputTokens: 16_000,
      outputTokens: 4_000,
      cachedTokens: 8_000,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      reasoningTokens: 1_000,
      peakContextPercent: 14,
      peakContextAgentId: "backend-engineer",
      usageSource: "exact",
      costUsd: 0.16,
      credits: 16,
      creditSource: "exact",
      models: [],
      breakdown,
    };

    const container = makeFakeDashboardContainer(720);
    const dash = new webUsageDashboard.UsageDashboard(container);
    const highlighted: Array<string | null> = [];
    let selectedAgentId: string | null = null;

    const renderWithSelection = (sel: string | null) => {
      selectedAgentId = sel;
      dash.render({
        agents,
        sessionUsage: summary,
        sessionId: "sess-pills-1",
        isAtTail: true,
        selectedAgentId,
        onHighlightAgent: (id: string | null) => {
          highlighted.push(id);
          renderWithSelection(id);
        },
      });
    };

    renderWithSelection(null);
    assert.match(container.innerHTML, /<span class="usage-insight-agent-label">Backend Engineer<\/span> <span class="usage-insight-agent-count" aria-hidden="true">&times;3<\/span>/);
    assert.match(container.innerHTML, /data-usage-insight-id="shell-1"/);
    assert.match(container.innerHTML, /data-usage-agent-group="backend-engineer,backend-engineer-2,backend-engineer-5"/);
    assert.match(container.innerHTML, /data-usage-agent-id="backend-engineer"/);
    assert.match(container.innerHTML, /aria-label="Backend Engineer, 3 instances \(backend-engineer, backend-engineer-2, backend-engineer-5\)"/);
    assert.match(container.innerHTML, /Estimated savings on fresh \(uncached\) token spend/);
    assert.match(container.innerHTML, /<span class="usage-insight-agent-label">QA Validator<\/span><\/button>/);

    // Cycle clicks: null -> backend-engineer -> backend-engineer-2 -> backend-engineer-5 -> null
    const clickGroupPill = (currentNextTarget: string) => {
      const btnStub = {
        dataset: {
          usageInsightId: "shell-1",
          usageAgentId: currentNextTarget,
          usageAgentGroup: "backend-engineer,backend-engineer-2,backend-engineer-5",
        },
        classList: { contains: (c: string) => c === "usage-insight-agent-pill" },
        matches: () => false,
        closest: (sel: string) => (sel === "[data-usage-agent-id]" ? btnStub : null),
      };
      container.setActiveEl(btnStub);
      container.emitClick(btnStub);
    };

    clickGroupPill("backend-engineer");
    assert.equal(selectedAgentId, "backend-engineer");
    assert.match(container.innerHTML, /1\/3: backend-engineer/);
    assert.match(container.innerHTML, /data-usage-agent-id="backend-engineer-2"[\s\S]*?data-usage-agent-group="backend-engineer,backend-engineer-2,backend-engineer-5"/);

    clickGroupPill("backend-engineer-2");
    assert.equal(selectedAgentId, "backend-engineer-2");
    assert.match(container.innerHTML, /title="Backend Engineer ×3 \(2\/3: backend-engineer-2\): backend-engineer, backend-engineer-2, backend-engineer-5"/);
    assert.match(container.innerHTML, /aria-label="Backend Engineer, 3 instances, 2\/3: backend-engineer-2 \(backend-engineer, backend-engineer-2, backend-engineer-5\)"/);
    assert.match(container.innerHTML, /data-usage-agent-id="backend-engineer-5"[\s\S]*?data-usage-agent-group="backend-engineer,backend-engineer-2,backend-engineer-5"/);

    clickGroupPill("backend-engineer-5");
    assert.equal(selectedAgentId, "backend-engineer-5");
    assert.match(container.innerHTML, /3\/3: backend-engineer-5/);
    assert.match(container.innerHTML, /data-usage-agent-id=""\s+data-usage-agent-group="backend-engineer,backend-engineer-2,backend-engineer-5"\s+aria-pressed="true"/);

    // Final click clears selection even when data-usage-agent-id="" and restores focus to exact insight pill
    clickGroupPill("");
    assert.equal(selectedAgentId, null);
    assert.deepEqual(highlighted, [
      "backend-engineer",
      "backend-engineer-2",
      "backend-engineer-5",
      null,
    ]);
    assert.equal(
      container.getFocusedSelector(),
      '.usage-insight-agent-pill[data-usage-insight-id="shell-1"][data-usage-agent-group="backend-engineer,backend-engineer-2,backend-engineer-5"]'
    );
  });

  it("UsageView renders grouped static agent tags in Insights cards and Retrospective dialog within embed=1 scope", async () => {
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 820,
    };

    const retroDialogStub = {
      open: false,
      className: "",
      innerHTML: "",
      setAttribute: () => {},
      addEventListener: () => {},
      remove: () => {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    (globalThis as { document?: unknown }).document = {
      activeElement: null,
      body: { appendChild: () => {} },
      createElement: (tag: string) =>
        tag === "dialog"
          ? retroDialogStub
          : {
              className: "",
              innerHTML: "",
              dataset: {},
              setAttribute: () => {},
              addEventListener: () => {},
              querySelector: () => null,
              querySelectorAll: () => [],
            },
    };

    const insightsPayload: UsageInsightsResponse = {
      ok: true,
      scope: {
        window: "7d",
        ide: "antigravity",
        workspace: "/repo/a",
        multiOnly: false,
        sessionCount: 2,
        totalMatchingSessions: 2,
        truncated: false,
        sessionIds: ["sess-ag-1", "sess-ag-2"],
        generatedAt: new Date().toISOString(),
      },
      summary: {
        sessionCount: 2,
        completedSessions: 2,
        multiAgentSessions: 2,
        totalTokens: 40_000,
        freshTokens: 20_000,
        uncachedInputTokens: 16_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 0,
        outputTokens: 4_000,
        reasoningTokens: 1_000,
        cacheHitRate: 50,
        effectiveMultiplier: 2,
        totalCostUsd: 0.4,
        totalCredits: 40,
        costSource: "exact",
        estimatedCacheSavingsCredits: 12,
        estimatedCacheSavingsUsd: 0.12,
        estimatedPotentialSavingsCredits: 4,
        estimatedPotentialSavingsUsd: 0.04,
        avgCreditsPerSession: 20,
        avgCostUsdPerSession: 0.2,
        avgTokensPerTurn: 4_000,
        avgDurationSeconds: 120,
        totalTurns: 10,
        totalToolCalls: 16,
        totalToolErrors: 1,
        toolErrorRate: 5,
      },
      trends: [],
      insights: [
        {
          id: "ins-shell-1",
          insightCategory: "cost",
          ruleId: "heavy_shell_output",
          severity: "warning",
          title: "Heavy shell output",
          detail: "Shell, build & test commands account for 55% of fresh tokens (11,000 fresh / 19,000 total across 6 calls).",
          recommendation: "Use --test-reporter=dot or tail.",
          metricValue: 55,
          metricUnit: "%",
          estimatedSavingsTokens: 4_400,
          estimatedSavingsCredits: 1.5,
          sessionCount: 1,
          sampleSessionIds: ["sess-ag-1"],
          affectedAgentIds: [
            "backend-engineer",
            "backend-engineer-2",
            "backend-engineer-5",
            "qa-validator",
          ],
        },
      ],
      composition: {
        uncachedInputTokens: 16_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 0,
        nonReasoningOutputTokens: 3_000,
        reasoningTokens: 1_000,
        totalTokens: 40_000,
        freshTokens: 20_000,
        cacheSplitKnown: true,
        cacheHitRate: 50,
        effectiveMultiplier: 2,
        reasoningSource: "exact",
      },
      byCategory: [],
      byRole: [
        {
          agentKey: "backend-engineer",
          label: "Backend Engineer",
          observedTiers: ["balanced"],
          modelsUsed: ["gemini-4-hydrogen"],
          sessionCount: 2,
          turns: 8,
          toolCalls: 12,
          errorCount: 1,
          errorRate: 8,
          totalTokens: 30_000,
          freshTokens: 15_000,
          cacheHitRate: 50,
          costUsd: 0.3,
          credits: 30,
          sharePercent: 75,
          avgPeakContextPercent: 18,
          smartZoneRatePercent: 100,
          dominantCategory: "shell_build_tests",
          reasoningBleedCredits: 0,
        },
        {
          agentKey: "qa-validator",
          label: "QA Validator",
          observedTiers: ["balanced"],
          modelsUsed: ["gemini-4-hydrogen"],
          sessionCount: 1,
          turns: 2,
          toolCalls: 4,
          errorCount: 0,
          errorRate: 0,
          totalTokens: 10_000,
          freshTokens: 5_000,
          cacheHitRate: 50,
          costUsd: 0.1,
          credits: 10,
          sharePercent: 25,
          avgPeakContextPercent: 10,
          smartZoneRatePercent: 100,
          dominantCategory: "shell_build_tests",
          reasoningBleedCredits: 0,
        },
      ],
      byModel: [],
      byTier: [],
      byIde: [],
      toolChurn: [],
      contextHealth: {
        evaluatedAgentRuns: 4,
        smartZoneCount: 4,
        driftZoneCount: 0,
        compactZoneCount: 0,
        smartZoneAdherencePercent: 100,
        handoffThresholdCrossings: 0,
        handoffsRecorded: 0,
        unhandledDriftSessions: 0,
        avgPeakContextPercent: 18,
      },
      delegation: {
        multiAgentSessionCount: 2,
        avgSubagentsPerMultiSession: 1.5,
        orchestrationSharePercent: 20,
        rootSharePercent: 20,
        trivialSubagentSpawns: 0,
        totalSubagentSpawns: 3,
      },
      recentSessions: [],
    };

    const retroPacket: SessionRetrospectivePacket = {
      ok: true,
      session: {
        sessionId: "sess-ag-1",
        title: "Scoped AG Session",
        ide: "antigravity",
        updatedAt: new Date().toISOString(),
        durationSeconds: 120,
        status: "DONE",
        isMultiAgent: true,
        agentCount: 4,
        turns: 10,
        toolCalls: 16,
        toolErrors: 1,
        totalTokens: 40_000,
        freshTokens: 20_000,
        cacheHitRate: 50,
        costUsd: 0.4,
        credits: 40,
        peakContextPercent: 18,
        insightCount: 1,
      },
      baseline: {
        window: "7d",
        sessionCount: 2,
        avgTotalTokens: 20_000,
        avgFreshTokens: 10_000,
        avgCredits: 20,
        avgCostUsd: 0.2,
        avgCacheHitRate: 50,
        avgTokensPerTurn: 4_000,
        avgToolErrorRate: 5,
        smartZoneAdherencePercent: 100,
      },
      deltas: {
        creditsDeltaPercent: 0,
        cacheHitDeltaPoints: 0,
        tokensPerTurnDeltaPercent: 0,
        toolErrorDeltaPoints: 0,
      },
      sessionInsights: insightsPayload.insights,
      roleComparison: [
        {
          agentId: "backend-engineer",
          role: "Backend Engineer",
          model: "gemini-4-hydrogen",
          observedTier: "balanced",
          tierMismatch: false,
          dominantCategory: "shell_build_tests",
          totalTokens: 30_000,
          credits: 30,
          peakContextPercent: 18,
          toolCalls: 12,
          errorCount: 1,
        },
        {
          agentId: "backend-engineer-2",
          role: "Backend Engineer",
          model: "gemini-4-hydrogen",
          observedTier: "balanced",
          tierMismatch: false,
          dominantCategory: "shell_build_tests",
          totalTokens: 10_000,
          credits: 10,
          peakContextPercent: 12,
          toolCalls: 4,
          errorCount: 0,
        },
      ],
      topToolChurn: [],
      priorRetrospectives: [],
    };

    const retroHist: RetrospectiveHistoryResponse = { ok: true, retrospectives: [] };

    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("/api/usage/insights")) {
        return new Response(JSON.stringify(insightsPayload), { status: 200 });
      }
      if (url.includes("/api/usage/retrospective")) {
        return new Response(JSON.stringify(retroPacket), { status: 200 });
      }
      if (url.includes("/api/retrospectives")) {
        return new Response(JSON.stringify(retroHist), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, entries: [] }), { status: 200 });
    }) as typeof fetch;

    const root = {
      innerHTML: "",
      addEventListener: () => {},
      querySelector: (sel: string) => (sel === "dialog.retro-dialog" ? retroDialogStub : null),
      querySelectorAll: () => [],
    };
    const view = new webUsageView.UsageView(root);
    view.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "/repo/a",
    });

    await view.load("agent-studio", "/repo/a", {
      focusSessionId: "sess-ag-1",
      openRetro: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.ok(
      seenUrls.some(
        (u) => u.includes("ide=antigravity") && u.includes("workspace=%2Frepo%2Fa")
      )
    );
    assert.equal(root.innerHTML.includes('data-usage-insights-ide="claude-code"'), false);
    assert.match(
      root.innerHTML,
      /<span class="usage-insight-agent-tag" title="Backend Engineer ×3: backend-engineer, backend-engineer-2, backend-engineer-5"><span class="usage-insight-agent-label">Backend Engineer<\/span> <span class="usage-insight-agent-count" aria-hidden="true">&times;3<\/span><span class="sr-only">, 3 instances \(backend-engineer, backend-engineer-2, backend-engineer-5\)<\/span><\/span>/
    );
    assert.equal(/class="usage-insight-agent-tag"[^>]*aria-label=/.test(root.innerHTML), false);
    assert.match(
      root.innerHTML,
      /<span class="usage-insight-agent-tag" title="QA Validator \(qa-validator\)"><span class="usage-insight-agent-label">QA Validator<\/span><span class="sr-only"> \(qa-validator\)<\/span><\/span>/
    );
    assert.match(
      retroDialogStub.innerHTML,
      /<span class="usage-insight-agent-tag"[^>]*><span class="usage-insight-agent-label">Backend Engineer<\/span> <span class="usage-insight-agent-count" aria-hidden="true">&times;3<\/span><span class="sr-only">, 3 instances \(backend-engineer, backend-engineer-2, backend-engineer-5\)<\/span><\/span>/
    );
    assert.equal(/class="usage-insight-agent-tag"[^>]*aria-label=/.test(retroDialogStub.innerHTML), false);

    // Metric mode "tokens" uses "fresh" copy on savings chip
    const usageSrc = fs.readFileSync(path.join(REPO_ROOT, "web/src/views/Usage.ts"), "utf8");
    assert.match(usageSrc, /Save ~\$\{fmtTokens\(ins\.estimatedSavingsTokens\)\} fresh/);
    view.dispose();
  });

  it("CSS sheets define grouped pill count tokens, light-theme WCAG AA overrides, Fold 7 3-tier breakpoints, coarse targets, and Forced Colors", () => {
    const baseCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/base.css"), "utf8");
    const viewsCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/views.css"), "utf8");
    const lightCss = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/styles/mcp-app-theme.css"),
      "utf8"
    );

    assert.match(baseCss, /\.usage-insight-agent-label\s*\{[\s\S]*?text-overflow:\s*ellipsis/);
    assert.match(baseCss, /\.usage-insight-agent-count\s*\{[\s\S]*?flex:\s*0 0 auto/);
    assert.match(baseCss, /\.usage-insight-agent-count\s*\{[\s\S]*?font-size:\s*0\.6875rem/);
    assert.match(baseCss, /@media \(pointer:\s*coarse\)[\s\S]*?\.usage-insight-agent-pill[\s\S]*?min-block-size:\s*44px/);
    assert.match(baseCss, /@media \(forced-colors:\s*active\)[\s\S]*?\.usage-insight-agent-count/);
    assert.match(baseCss, /@media \(forced-colors:\s*active\)[\s\S]*?\.usage-insight-agent-pill\.selected\s*\{[\s\S]*?outline-offset:\s*-2px/);

    assert.match(viewsCss, /@media \(max-width:\s*639px\)[\s\S]*?\.insights-rail/);
    assert.match(viewsCss, /@media \(min-width:\s*640px\) and \(max-width:\s*1020px\)[\s\S]*?\.insights-rail/);
    assert.match(viewsCss, /@media \(horizontal-viewport-segments:\s*2\)[\s\S]*?viewport-segment-left 1 0/);
    assert.match(viewsCss, /\.insight-savings\s*\{[\s\S]*?color:\s*var\(--status-live-fg\)/);

    assert.match(lightCss, /:root\[data-theme="light"\] \.usage-insight-agent-count\s*\{/);
    assert.match(
      lightCss,
      /:root\[data-theme="light"\] \.usage-insight-agent-pill\.selected \.usage-insight-agent-count\s*\{/
    );
  });
});
