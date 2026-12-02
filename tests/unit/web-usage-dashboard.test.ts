import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentNodeSnapshot,
  NormalizedEvent,
  SessionUsageBreakdown,
  SessionUsageSummary,
  UsageBreakdownResponse,
  UsageBreakdownWindow,
} from "../../web/src/types.js";

interface WebApiExports {
  setMcpAppTransport(client: unknown): void;
  fetchUsageBreakdown(opts: {
    window: UsageBreakdownWindow;
    ide?: string;
    project?: string;
    workspace?: string;
    session?: string;
    agent?: string;
    multiOnly?: boolean;
  }): Promise<UsageBreakdownResponse>;
}

interface WebSnapshotExports {
  synthesizeSessionUsage(agents: AgentNodeSnapshot[]): SessionUsageSummary;
  buildSnapshot(
    events: NormalizedEvent[],
    cursorIndex: number
  ): { agents: AgentNodeSnapshot[]; usage: SessionUsageSummary };
}

interface WebUsageDashboardExports {
  UsageDashboard: new (container: unknown) => {
    render(opts: {
      agents: AgentNodeSnapshot[];
      sessionUsage?: SessionUsageSummary;
      sessionId?: string;
      events?: NormalizedEvent[];
      sessionCompleted?: boolean;
      isAtTail?: boolean;
      onJumpToLive?: () => void;
      onOpenUsageTab?: (opts?: { sessionId?: string; openRetro?: boolean }) => void;
      onHighlightAgent?: (id: string | null) => void;
      selectedAgentId?: string | null;
      scopeContext?: {
        ide?: string;
        project?: string;
        workspace?: string;
        embedMode?: boolean;
        mcpAppMode?: boolean;
      };
    }): void;
  };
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
const webSnapshot = loadTranspiledTsModule<WebSnapshotExports>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier} in web/src/state/snapshot.ts`);
  }
);
const webUsageReport = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/usageReport.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "./snapshot.js") return webSnapshot;
    throw new Error(`Unexpected import ${specifier} in web/src/state/usageReport.ts`);
  }
);
const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/feedbackUrl.ts"
);
const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/modelIndex.ts"
);
const webApi = loadTranspiledTsModule<WebApiExports>(
  "web/src/api.ts",
  (specifier) => {
    if (specifier === "./state/snapshot.js") return webSnapshot;
    if (specifier === "./state/modelIndex.js") return webModelIndex;
    if (specifier === "./utils.js") return webUtils;
    if (specifier === "./utils/feedbackUrl.js") return webFeedbackUrl;
    throw new Error(`Unexpected import ${specifier} in web/src/api.ts`);
  }
);
const webUsageDashboard = loadTranspiledTsModule<WebUsageDashboardExports>(
  "web/src/components/UsageDashboard.ts",
  (specifier) => {
    if (specifier === "../api.js") return webApi;
    if (specifier === "../state/snapshot.js") return webSnapshot;
    if (specifier === "../state/usageReport.js") return webUsageReport;
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier} in web/src/components/UsageDashboard.ts`);
  }
);

function makeFakeContainer(clientWidth = 720) {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  return {
    innerHTML: "",
    scrollTop: 0,
    clientWidth,
    contains: () => false,
    querySelector: () => null,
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

function sampleBreakdown(cacheSplitKnown = true): SessionUsageBreakdown {
  return {
    composition: {
      uncachedInputTokens: 20_000,
      cacheReadTokens: cacheSplitKnown ? 60_000 : 75_000,
      cacheWriteTokens: cacheSplitKnown ? 15_000 : 0,
      nonReasoningOutputTokens: 3_500,
      reasoningTokens: 1_500,
      totalTokens: 100_000,
      freshTokens: 25_000,
      cacheSplitKnown,
      cacheHitRate: 75,
      effectiveMultiplier: 4,
      reasoningSource: "exact",
    },
    byCategory: [
      {
        category: "code_editing",
        label: "Code Editing",
        attribution: "attributed",
        uncachedInputTokens: 10_000,
        cacheReadTokens: 35_000,
        cacheWriteTokens: 8_000,
        outputTokens: 2_500,
        reasoningTokens: 700,
        freshTokens: 12_500,
        totalTokens: 55_500,
        sharePercent: 55.5,
        freshSharePercent: 50,
        costUsd: 0.25,
        credits: 25,
        eventCount: 8,
        toolCalls: 6,
        errorCount: 1,
        topTools: ["edit_file", "write_file"],
      },
      {
        category: "exploration_reads",
        label: "Exploration & Reads",
        attribution: "exact",
        uncachedInputTokens: 10_000,
        cacheReadTokens: 25_000,
        cacheWriteTokens: 7_000,
        outputTokens: 2_500,
        reasoningTokens: 800,
        freshTokens: 12_500,
        totalTokens: 44_500,
        sharePercent: 44.5,
        freshSharePercent: 50,
        costUsd: 0.17,
        credits: 17,
        eventCount: 5,
        toolCalls: 4,
        errorCount: 0,
        topTools: ["read_file"],
      },
    ],
    byAgent: [
      {
        agentId: "root",
        label: "Coordinator",
        role: "Orchestrator",
        model: "claude-opus-4-6",
        tier: "reasoning",
        usageSource: "exact",
        costSource: "exact",
        uncachedInputTokens: 20_000,
        cacheReadTokens: cacheSplitKnown ? 60_000 : 75_000,
        cacheWriteTokens: cacheSplitKnown ? 15_000 : 0,
        outputTokens: 5_000,
        reasoningTokens: 1_500,
        freshTokens: 25_000,
        totalTokens: 100_000,
        sharePercent: 100,
        cacheHitRate: 75,
        costUsd: 0.42,
        credits: 42,
        premiumRequests: 6,
        toolCalls: 10,
        turns: 2,
        dominantCategory: "code_editing",
      },
    ],
    byModel: [
      {
        model: "claude-opus-4-6",
        agentCount: 1,
        totalTokens: 100_000,
        sharePercent: 100,
        tier: "reasoning",
        costUsd: 0.42,
        credits: 42,
        premiumMultiplier: 3,
        premiumRequests: 6,
      },
    ],
    byTier: [
      {
        tier: "reasoning",
        agentCount: 1,
        modelCount: 1,
        totalTokens: 100_000,
        freshTokens: 25_000,
        sharePercent: 100,
        costUsd: 0.42,
        credits: 42,
        premiumRequests: 6,
      },
    ],
    insights: [
      {
        id: "ins-1",
        severity: "info",
        title: "Minor note",
        detail: "Info detail",
        recommendation: "Info tip",
        metricValue: 1,
        metricUnit: "count",
      },
      {
        id: "ins-2",
        severity: "warning",
        title: "Heavy reasoning usage",
        detail: "100% of tokens on reasoning tier",
        recommendation: "Route routine reads to fast tier",
        metricValue: 100,
        metricUnit: "%",
        estimatedSavingsCredits: 18.5,
        affectedAgentIds: ["root"],
      },
      {
        id: "ins-3",
        severity: "opportunity",
        title: "Cache write burst",
        detail: "Cache writes exceeded 15%",
        recommendation: "Batch file reads together",
        metricValue: 15,
        metricUnit: "%",
        estimatedSavingsTokens: 8_000,
      },
    ],
    totals: {
      costUsd: 0.42,
      costSource: "exact",
      credits: 42,
      creditUnit: "compute_credits",
      creditSource: "exact",
      premiumRequests: 6,
      turns: 2,
    },
  };
}

describe("S1-78 Web UsageDashboard, api.ts, and snapshot.ts", () => {
  const origFetch = globalThis.fetch;
  const origDocument = (globalThis as { document?: unknown }).document;
  const origWindow = (globalThis as { window?: unknown }).window;
  const origCss = (globalThis as { CSS?: unknown }).CSS;

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as { document?: unknown }).document = origDocument;
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { CSS?: unknown }).CSS = origCss;
    webApi.setMcpAppTransport(null);
  });

  it("fetchUsageBreakdown forwards scope params and handles MCP App & offline errors gracefully", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          ok: true,
          scope: { window: "24h", ide: "copilot-vscode", sessionCount: 2, sessionIds: ["s1", "s2"] },
          summary: {
            totalTokens: 1000,
            inputTokens: 200,
            outputTokens: 100,
            cachedTokens: 700,
            peakContextPercent: 25,
            peakContextAgentId: "root",
            usageSource: "exact",
            models: [],
          },
          breakdown: sampleBreakdown(true),
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const okRes = await webApi.fetchUsageBreakdown({
      window: "24h",
      ide: "copilot-vscode",
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
    });
    assert.equal(okRes.ok, true);
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0]!, /\/api\/telemetry\/breakdown\?/);
    assert.match(requestedUrls[0]!, /window=24h/);
    assert.match(requestedUrls[0]!, /ide=copilot-vscode/);
    assert.match(requestedUrls[0]!, /project=agent-studio/);
    assert.match(requestedUrls[0]!, /workspace=d%3A%2FWork%2FPersonal%2FAgentVisualizer/);

    // Offline / fetch failure returns graceful ok:false without throwing
    globalThis.fetch = (async () => {
      throw new Error("Network offline");
    }) as unknown as typeof fetch;
    const offlineRes = await webApi.fetchUsageBreakdown({ window: "7d" });
    assert.equal(offlineRes.ok, false);
    assert.match(offlineRes.error ?? "", /Network offline/);

    // MCP App mode returns unavailable:true without calling fetch
    webApi.setMcpAppTransport({ callServerTool: async () => ({}) });
    const mcpRes = await webApi.fetchUsageBreakdown({ window: "all" });
    assert.equal(mcpRes.ok, false);
    assert.equal(mcpRes.unavailable, true);
  });

  it("snapshot synthesizeSessionUsage & buildSnapshot preserve granular cache/reasoning/credit fields", () => {
    const events: NormalizedEvent[] = [
      {
        id: "ev-1",
        ts: "2026-11-28T12:00:00.000Z",
        epoch: 1795867200,
        ide: "claude-code",
        sessionId: "s-1",
        agentId: "root",
        kind: "assistant_turn_end",
        summary: "Done",
        payload: {
          _usageDelta: {
            model: "claude-sonnet-4-6",
            usageSource: "exact",
            inputTokens: 1000,
            outputTokens: 400,
            cachedTokens: 3000,
            cacheReadTokens: 2500,
            cacheWriteTokens: 500,
            reasoningTokens: 120,
            reasoningSource: "exact",
            contextTokens: 4400,
            contextWindow: 200_000,
            costUsd: 0.02,
          },
        },
      },
    ];
    const snap = webSnapshot.buildSnapshot(events, 0);
    const root = snap.agents.find((a) => a.id === "root");
    assert.equal(root?.usage?.cacheReadTokens, 2500);
    assert.equal(root?.usage?.cacheWriteTokens, 500);
    assert.equal(root?.usage?.reasoningTokens, 120);
    assert.equal(root?.usage?.reasoningSource, "exact");
    assert.equal(snap.usage.cacheReadTokens, 2500);
    assert.equal(snap.usage.cacheWriteTokens, 500);
    assert.equal(snap.usage.reasoningTokens, 120);
  });

  it("UsageDashboard renders KPIs, sorted insights, 5-segment & fallback composition, narrow auto-collapse, and history scrubbing notice", () => {
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const bd = sampleBreakdown(true);
    const agents: AgentNodeSnapshot[] = [
      {
        id: "root",
        label: "Coordinator",
        role: "Orchestrator",
        ide: "copilot-vscode",
        status: "WORKING",
        model: "claude-opus-4-6",
        toolCalls: 10,
        messagesSent: 1,
        messagesReceived: 1,
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 20_000,
          outputTokens: 5_000,
          cachedTokens: 75_000,
          cacheReadTokens: 60_000,
          cacheWriteTokens: 15_000,
          reasoningTokens: 1_500,
          reasoningSource: "exact",
          tier: "reasoning",
          credits: 42,
          creditSource: "exact",
          premiumRequests: 6,
          turns: 2,
          dominantCategory: "code_editing",
          totalTokens: 100_000,
          contextTokens: 45_000,
          contextWindow: 200_000,
          contextPercent: 22.5,
          costUsd: 0.42,
        },
      },
    ];

    const summary: SessionUsageSummary = {
      totalTokens: 100_000,
      inputTokens: 20_000,
      outputTokens: 5_000,
      cachedTokens: 75_000,
      cacheReadTokens: 60_000,
      cacheWriteTokens: 15_000,
      reasoningTokens: 1_500,
      peakContextPercent: 22.5,
      peakContextAgentId: "root",
      usageSource: "exact",
      costUsd: 0.42,
      credits: 42,
      creditSource: "exact",
      premiumRequests: 6,
      models: bd.byModel,
      breakdown: bd,
    };

    const container = makeFakeContainer(720);
    const dash = new webUsageDashboard.UsageDashboard(container);
    dash.render({
      agents,
      sessionUsage: summary,
      sessionId: "sess-ui-1",
      isAtTail: true,
    });

    const html = container.innerHTML;
    assert.match(html, /42\.0 cr/);
    assert.match(html, /6 PR/);
    assert.match(html, /1R/);
    assert.match(html, /Efficiency Insights \(3\)/);
    assert.match(html, /\+1 more/);
    // Warning insight sorts first ahead of info insight
    assert.ok(html.indexOf("Heavy reasoning usage") < html.indexOf("Cache write burst"));
    assert.equal(html.includes("Minor note"), false);
    // 5-segment composition
    assert.match(html, /seg-cache-read/);
    assert.match(html, /seg-cache-write/);
    assert.match(html, /seg-reason/);
    // Work categories & Models expanded on wide pane (720px)
    assert.match(html, /id="usage-cat-body" class="usage-cat-body" >/);
    assert.match(html, /id="usage-models-body" class="usage-models-body" >/);
    assert.match(html, /Sort: Credits/);
    assert.match(html, /tier-pill tier-reasoning/);

    // cacheSplitKnown === false collapses R/W and shows note
    const bdNoSplit = sampleBreakdown(false);
    dash.render({
      agents,
      sessionUsage: { ...summary, breakdown: bdNoSplit },
      sessionId: "sess-ui-1",
      isAtTail: true,
    });
    assert.match(container.innerHTML, /Cache R\/W split unavailable/);
    assert.equal(container.innerHTML.includes("seg-cache-write"), false);

    // Narrow < 540px auto-collapses Category & Models cards
    const narrowContainer = makeFakeContainer(380);
    const narrowDash = new webUsageDashboard.UsageDashboard(narrowContainer);
    narrowDash.render({
      agents,
      sessionUsage: summary,
      sessionId: "sess-ui-2",
      isAtTail: true,
    });
    assert.match(narrowContainer.innerHTML, /id="usage-cat-body" class="usage-cat-body" hidden/);
    assert.match(narrowContainer.innerHTML, /id="usage-models-body" class="usage-models-body" hidden/);

    // History scrubbing without breakdown shows non-blocking notice + Jump to Live
    narrowDash.render({
      agents,
      sessionUsage: { ...summary, breakdown: undefined },
      sessionId: "sess-ui-2",
      isAtTail: false,
      onJumpToLive: () => {},
    });
    assert.match(
      narrowContainer.innerHTML,
      /Detailed category, credit &amp; efficiency breakdown is computed at Live Tail/
    );
    assert.match(narrowContainer.innerHTML, /Jump to Live/);

    // Switch metric mode to Credits and verify primary display updates
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-metric]"
          ? { dataset: { usageMetric: "credits" } }
          : null,
    });
    assert.match(container.innerHTML, /data-usage-metric="credits"\s+aria-pressed="true"/);

    // Single-model session renders model row as static <div> while category rows remain interactive <button>
    assert.match(html, /<div class="usage-model-row-btn is-static">/);
    assert.equal(html.includes("data-usage-model-pick"), false);
    assert.match(html, /<button[\s\S]*class="usage-cat-row[\s\S]*data-usage-category="code_editing"/);
  });

  it("UsageDashboard enforces session-only boundary (zero window fetches) and deep-links to top-level Usage tab with focus restore", () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (s: string) => s };
    let focusedSelector: string | null = null;
    const openTabTargetEl = {
      matches: (sel: string) => sel === "[data-usage-open-tab]",
      dataset: {},
      classList: { contains: () => false },
    };
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const bd = sampleBreakdown(true);
    const makeAgents = (): AgentNodeSnapshot[] => [
      {
        id: "root",
        label: "Coordinator",
        role: "Orchestrator",
        ide: "copilot-vscode",
        status: "WORKING",
        model: "claude-opus-4-6",
        toolCalls: 10,
        messagesSent: 1,
        messagesReceived: 1,
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 20_000,
          outputTokens: 5_000,
          cachedTokens: 75_000,
          totalTokens: 100_000,
          contextTokens: 45_000,
          contextWindow: 200_000,
          contextPercent: 22.5,
          costUsd: 0.42,
        },
      },
    ];

    const fetchCalls: string[] = [];
    globalThis.fetch = ((url: string) => {
      fetchCalls.push(String(url));
      return Promise.reject(new Error("UsageDashboard must not issue cross-session fetches"));
    }) as typeof fetch;

    const container = makeFakeContainer(720);
    container.contains = ((el: unknown) => el === openTabTargetEl) as unknown as () => boolean;
    container.querySelector = ((sel: string) =>
      sel === "[data-usage-open-tab]"
        ? {
            focus: () => {
              focusedSelector = sel;
            },
          }
        : null) as unknown as () => null;

    const openCalls: Array<{ sessionId?: string; openRetro?: boolean } | undefined> = [];
    const dash = new webUsageDashboard.UsageDashboard(container);
    const renderOpts = {
      agents: makeAgents(),
      sessionUsage: {
        totalTokens: 100_000,
        inputTokens: 20_000,
        outputTokens: 5_000,
        cachedTokens: 75_000,
        peakContextPercent: 22.5,
        peakContextAgentId: "root",
        usageSource: "exact" as const,
        costUsd: 0.42,
        credits: 42,
        models: bd.byModel,
        breakdown: bd,
      },
      sessionId: "sess-boundary-1",
      isAtTail: true,
      scopeContext: { ide: "copilot-vscode", project: "agent-studio" },
      onOpenUsageTab: (opts?: { sessionId?: string; openRetro?: boolean }) => {
        openCalls.push(opts);
      },
    };
    dash.render(renderOpts);

    // Session-only banner present; cross-session window buttons and fetches absent
    assert.match(container.innerHTML, /Session-only scope/);
    assert.match(container.innerHTML, /Cross-session windows \(24h \/ 7d \/ 30d \/ All\) live in the top-level Usage tab\./);
    assert.match(container.innerHTML, /data-usage-open-tab/);
    assert.match(container.innerHTML, /Explore trends in Usage Tab/);
    assert.equal(container.innerHTML.includes("data-usage-window"), false);
    assert.equal(fetchCalls.length, 0);

    // Switching scopeContext does not issue cross-session fetches
    dash.render({
      ...renderOpts,
      scopeContext: { ide: "antigravity", project: "other-proj" },
    });
    assert.equal(fetchCalls.length, 0);

    // Clicking "Explore trends in Usage Tab →" deep-links cleanly
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-open-tab]" ? { dataset: {} } : null,
    });
    assert.deepEqual(openCalls, [{ sessionId: "sess-boundary-1", openRetro: false }]);

    // Focus restore preserves focus on [data-usage-open-tab] across SSE re-renders
    (globalThis as { document?: unknown }).document = { activeElement: openTabTargetEl };
    dash.render(renderOpts);
    assert.equal(focusedSelector, "[data-usage-open-tab]");
    (globalThis as { document?: unknown }).document = { activeElement: null };
  });

  it("UsageDashboard renders completion report deep-link CTAs (Compare in Usage Tab + Run Retrospective) and clean empty state", () => {
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const bd = sampleBreakdown(true);
    const container = makeFakeContainer(720);
    const dash = new webUsageDashboard.UsageDashboard(container);
    const openCalls: Array<{ sessionId?: string; openRetro?: boolean } | undefined> = [];

    // Empty session state renders session boundary CTA cleanly
    dash.render({
      agents: [],
      sessionId: "sess-empty-1",
      isAtTail: true,
      onOpenUsageTab: (opts?: { sessionId?: string; openRetro?: boolean }) => {
        openCalls.push(opts);
      },
    });
    assert.match(container.innerHTML, /No agent token usage recorded for this session yet\./);
    assert.match(container.innerHTML, /data-usage-open-tab/);
    assert.equal(container.innerHTML.includes("data-usage-window"), false);

    // Completed session renders both Compare in Usage Tab and Run Retrospective CTAs
    dash.render({
      agents: [
        {
          id: "root",
          label: "Coordinator",
          role: "Orchestrator",
          ide: "antigravity",
          status: "DONE",
          model: "gemini-3-pro-high",
          toolCalls: 8,
          messagesSent: 1,
          messagesReceived: 1,
          usage: {
            model: "gemini-3-pro-high",
            modelSource: "exact",
            usageSource: "exact",
            inputTokens: 20_000,
            outputTokens: 5_000,
            cachedTokens: 75_000,
            totalTokens: 100_000,
            contextTokens: 30_000,
            contextWindow: 1_000_000,
            contextPercent: 3.0,
            costUsd: 0.42,
          },
        },
      ],
      sessionUsage: {
        totalTokens: 100_000,
        inputTokens: 20_000,
        outputTokens: 5_000,
        cachedTokens: 75_000,
        peakContextPercent: 3.0,
        peakContextAgentId: "root",
        usageSource: "exact",
        costUsd: 0.42,
        credits: 42,
        models: bd.byModel,
        breakdown: bd,
      },
      sessionId: "sess-complete-1",
      events: [
        {
          id: "ev-complete-1",
          ts: "2026-12-01T00:00:00.000Z",
          epoch: 1796083200,
          ide: "antigravity",
          sessionId: "sess-complete-1",
          agentId: "root",
          kind: "assistant_turn_end",
          summary: "Completed",
        },
      ],
      sessionCompleted: true,
      isAtTail: true,
      onOpenUsageTab: (opts?: { sessionId?: string; openRetro?: boolean }) => {
        openCalls.push(opts);
      },
    });

    assert.match(container.innerHTML, /Compare in Usage Tab/);
    assert.match(container.innerHTML, /data-usage-open-retro/);
    assert.match(container.innerHTML, /Run Retrospective/);

    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-open-retro]" ? { dataset: {} } : null,
    });
    assert.deepEqual(openCalls, [{ sessionId: "sess-complete-1", openRetro: true }]);
  });

  it("UsageDashboard hides 24h/7d/All window controls in mcpAppMode and handles interactive category, model pick, and model view clicks", () => {
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const bd = sampleBreakdown(true);
    bd.byModel = [
      {
        model: "claude-opus-4-6",
        agentCount: 1,
        totalTokens: 70_000,
        sharePercent: 70,
        tier: "reasoning",
        costUsd: 0.35,
        credits: 35,
      },
      {
        model: "claude-haiku-4-5",
        agentCount: 1,
        totalTokens: 30_000,
        sharePercent: 30,
        tier: "fast",
        costUsd: 0.07,
        credits: 7,
      },
    ];
    bd.byTier = [
      {
        tier: "reasoning",
        agentCount: 1,
        modelCount: 1,
        totalTokens: 70_000,
        freshTokens: 17_000,
        sharePercent: 70,
        costUsd: 0.35,
        credits: 35,
      },
      {
        tier: "fast",
        agentCount: 1,
        modelCount: 1,
        totalTokens: 30_000,
        freshTokens: 8_000,
        sharePercent: 30,
        costUsd: 0.07,
        credits: 7,
      },
    ];
    bd.byAgent = [
      ...bd.byAgent,
      {
        agentId: "worker-1",
        label: "Explorer",
        role: "Researcher",
        model: "claude-haiku-4-5",
        tier: "fast",
        usageSource: "exact",
        costSource: "exact",
        uncachedInputTokens: 5_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 2_000,
        outputTokens: 3_000,
        reasoningTokens: 0,
        freshTokens: 8_000,
        totalTokens: 30_000,
        sharePercent: 30,
        cacheHitRate: 80,
        costUsd: 0.07,
        credits: 7,
        toolCalls: 4,
        turns: 1,
        dominantCategory: "exploration_reads",
      },
    ];

    const agents: AgentNodeSnapshot[] = [
      {
        id: "root",
        label: "Coordinator",
        role: "Orchestrator",
        ide: "copilot-vscode",
        status: "WORKING",
        model: "claude-opus-4-6",
        toolCalls: 10,
        messagesSent: 1,
        messagesReceived: 1,
        usage: {
          model: "claude-opus-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 15_000,
          outputTokens: 2_000,
          cachedTokens: 53_000,
          totalTokens: 70_000,
          contextTokens: 35_000,
          contextWindow: 200_000,
          contextPercent: 17.5,
          tier: "reasoning",
          dominantCategory: "code_editing",
        },
      },
      {
        id: "worker-1",
        label: "Explorer",
        role: "Researcher",
        ide: "copilot-vscode",
        status: "DONE",
        model: "claude-haiku-4-5",
        toolCalls: 4,
        messagesSent: 1,
        messagesReceived: 1,
        usage: {
          model: "claude-haiku-4-5",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 5_000,
          outputTokens: 3_000,
          cachedTokens: 22_000,
          totalTokens: 30_000,
          contextTokens: 12_000,
          contextWindow: 200_000,
          contextPercent: 6,
          tier: "fast",
          dominantCategory: "exploration_reads",
        },
      },
    ];

    const summary: SessionUsageSummary = {
      totalTokens: 100_000,
      inputTokens: 20_000,
      outputTokens: 5_000,
      cachedTokens: 75_000,
      peakContextPercent: 17.5,
      peakContextAgentId: "root",
      usageSource: "exact",
      costUsd: 0.42,
      credits: 42,
      models: bd.byModel,
      breakdown: bd,
    };

    const container = makeFakeContainer(720);
    const dash = new webUsageDashboard.UsageDashboard(container);

    // mcpAppMode omits 24h / 7d / All window controls
    dash.render({
      agents,
      sessionUsage: summary,
      sessionId: "sess-mcp-1",
      isAtTail: true,
      scopeContext: { mcpAppMode: true },
    });
    assert.equal(container.innerHTML.includes("data-usage-window=\"24h\""), false);
    assert.equal(container.innerHTML.includes("data-usage-window=\"7d\""), false);
    assert.equal(container.innerHTML.includes("data-usage-window=\"all\""), false);
    assert.equal(container.innerHTML.includes("Aggregation window"), false);

    // Multi-model session renders interactive model pick buttons
    assert.match(container.innerHTML, /data-usage-model-pick="claude-haiku-4-5"/);

    // Click category row -> filters agent cards and marks category selected
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-category]"
          ? { dataset: { usageCategory: "exploration_reads" } }
          : null,
    });
    assert.match(container.innerHTML, /data-usage-category="exploration_reads"\s+aria-pressed="true"/);
    assert.match(container.innerHTML, /Per-Agent Usage \(1 \/ 2\)/);
    assert.match(container.innerHTML, /data-usage-clear-category/);

    // Clear category filter by clicking same category row again
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-category]"
          ? { dataset: { usageCategory: "exploration_reads" } }
          : null,
    });
    assert.match(container.innerHTML, /Per-Agent Usage \(2\)/);

    // Click model pick row -> filters agent cards to picked model
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-model-pick]"
          ? { dataset: { usageModelPick: "claude-haiku-4-5" } }
          : null,
    });
    assert.match(container.innerHTML, /data-usage-model-pick="claude-haiku-4-5"\s+aria-pressed="true"/);
    assert.match(container.innerHTML, /Per-Agent Usage \(1 \/ 2\)/);

    // Switch model view to By Tier
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-model-view]"
          ? { dataset: { usageModelView: "tier" } }
          : null,
    });
    assert.match(container.innerHTML, /data-usage-model-view="tier"\s+aria-pressed="true"/);
    assert.match(container.innerHTML, /class="usage-tier-row"/);
    assert.match(container.innerHTML, /Token share by model tier/);
  });
});
