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
      isAtTail?: boolean;
      onJumpToLive?: () => void;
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

  it("UsageDashboard handles windowed mode (24h/7d/all), empty, error + Retry, focus restore, and static rows", async () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (s: string) => s };
    let focusedSelector: string | null = null;
    const retryTargetEl = {
      matches: (sel: string) => sel === "[data-usage-window-retry]",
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

    const pendingQueue: Array<{
      url: string;
      resolve: (res: Response) => void;
    }> = [];
    globalThis.fetch = ((url: string) =>
      new Promise<Response>((resolve) => {
        pendingQueue.push({ url: String(url), resolve });
      })) as typeof fetch;

    const container = makeFakeContainer(720);
    container.contains = ((el: unknown) => el === retryTargetEl) as unknown as () => boolean;
    container.querySelector = ((sel: string) =>
      sel === "[data-usage-window-retry]"
        ? {
            focus: () => {
              focusedSelector = sel;
            },
          }
        : null) as unknown as () => null;

    const dash = new webUsageDashboard.UsageDashboard(container);
    const renderOpts = {
      agents: makeAgents(),
      sessionId: "sess-win-1",
      isAtTail: true,
      scopeContext: { ide: "copilot-vscode", project: "agent-studio" },
    };
    dash.render(renderOpts);

    // 1. Switch to 24h -> loading state while fetch is pending
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-window]" ? { dataset: { usageWindow: "24h" } } : null,
    });
    assert.equal(pendingQueue.length, 1);
    assert.match(pendingQueue[0]!.url, /window=24h/);
    assert.match(container.innerHTML, /aria-busy="true"/);
    assert.match(container.innerHTML, /Aggregating 24h telemetry/);

    // Resolve 24h with 2 sessions -> loaded view with static category & model rows
    pendingQueue.shift()!.resolve({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        ok: true,
        scope: { window: "24h", ide: "copilot-vscode", project: "agent-studio", sessionCount: 2, sessionIds: ["s1", "s2"] },
        summary: {
          totalTokens: 100_000,
          inputTokens: 20_000,
          outputTokens: 5_000,
          cachedTokens: 75_000,
          peakContextPercent: 22.5,
          peakContextAgentId: "root",
          usageSource: "exact",
          costUsd: 0.42,
          credits: 42,
          models: bd.byModel,
        },
        breakdown: bd,
      }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));

    assert.match(container.innerHTML, /Scope: 24h · 2 sessions · copilot-vscode · agent-studio/);
    assert.match(container.innerHTML, /<div class="usage-cat-row is-static">/);
    assert.match(container.innerHTML, /<div class="usage-model-row-btn is-static">/);
    assert.equal(container.innerHTML.includes("data-usage-category"), false);
    assert.equal(container.innerHTML.includes("data-usage-model-pick"), false);

    // 2. Switch to 7d -> empty sessionCount === 0
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-window]" ? { dataset: { usageWindow: "7d" } } : null,
    });
    assert.equal(pendingQueue.length, 1);
    pendingQueue.shift()!.resolve({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        ok: true,
        scope: { window: "7d", ide: "copilot-vscode", project: "agent-studio", sessionCount: 0, sessionIds: [] },
        summary: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          peakContextPercent: 0,
          usageSource: "estimated",
          models: [],
        },
        breakdown: bd,
      }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));
    assert.match(container.innerHTML, /No sessions found in the 7d window for this scope\./);

    // 3. Switch to all -> error state + Retry button + focus restore + Retry click recovery
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-window]" ? { dataset: { usageWindow: "all" } } : null,
    });
    assert.equal(pendingQueue.length, 1);
    pendingQueue.shift()!.resolve({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      text: async () => JSON.stringify({ ok: false, error: "Telemetry backend busy" }),
      json: async () => ({ ok: false, error: "Telemetry backend busy" }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));
    assert.match(container.innerHTML, /usage-window-error/);
    assert.match(container.innerHTML, /Telemetry backend busy/);
    assert.match(container.innerHTML, /data-usage-window-retry/);

    // Simulate active focus on Retry during an SSE re-render -> focus restored to Retry button
    (globalThis as { document?: unknown }).document = { activeElement: retryTargetEl };
    dash.render(renderOpts);
    assert.equal(focusedSelector, "[data-usage-window-retry]");
    (globalThis as { document?: unknown }).document = { activeElement: null };

    // Click Retry -> shows loading state, then resolves to loaded view
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-window-retry]" ? { dataset: {} } : null,
    });
    assert.equal(pendingQueue.length, 1);
    assert.match(pendingQueue[0]!.url, /window=all/);
    assert.match(container.innerHTML, /Aggregating All telemetry/);
    pendingQueue.shift()!.resolve({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        ok: true,
        scope: { window: "all", ide: "copilot-vscode", project: "agent-studio", sessionCount: 5, sessionIds: ["s1"] },
        summary: {
          totalTokens: 100_000,
          inputTokens: 20_000,
          outputTokens: 5_000,
          cachedTokens: 75_000,
          peakContextPercent: 22.5,
          peakContextAgentId: "root",
          usageSource: "exact",
          models: bd.byModel,
        },
        breakdown: bd,
      }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));
    assert.match(container.innerHTML, /Scope: All · 5 sessions/);
  });

  it("UsageDashboard cancels/ignores superseded out-of-order window fetches on scope switches (A -> B -> A)", async () => {
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const bd = sampleBreakdown(true);
    const pending: Array<{ url: string; resolve: (r: Response) => void }> = [];
    globalThis.fetch = ((url: string) =>
      new Promise<Response>((resolve) => {
        pending.push({ url: String(url), resolve });
      })) as typeof fetch;

    const makeOkResponse = (project: string, sessionCount: number) =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          ok: true,
          scope: { window: "24h", project, sessionCount, sessionIds: ["s1"] },
          summary: {
            totalTokens: 100_000,
            inputTokens: 20_000,
            outputTokens: 5_000,
            cachedTokens: 75_000,
            peakContextPercent: 22.5,
            usageSource: "exact",
            models: bd.byModel,
          },
          breakdown: bd,
        }),
      }) as unknown as Response;

    const container = makeFakeContainer(720);
    const dash = new webUsageDashboard.UsageDashboard(container);
    const baseOpts = {
      agents: [],
      sessionId: "sess-race-1",
      isAtTail: true,
    };

    // Start in 24h on scope A
    dash.render({ ...baseOpts, scopeContext: { project: "proj-a" } });
    container.emitClick({
      closest: (sel: string) =>
        sel === "[data-usage-window]" ? { dataset: { usageWindow: "24h" } } : null,
    });
    assert.equal(pending.length, 1);
    assert.match(pending[0]!.url, /project=proj-a/);

    // Switch to scope B before A#1 resolves
    dash.render({ ...baseOpts, scopeContext: { project: "proj-b" } });
    assert.equal(pending.length, 2);
    assert.match(pending[1]!.url, /project=proj-b/);

    // Switch back to scope A before either resolves -> dispatches A#3 (not stuck in loading)
    dash.render({ ...baseOpts, scopeContext: { project: "proj-a" } });
    assert.equal(pending.length, 3);
    assert.match(pending[2]!.url, /project=proj-a/);
    assert.match(container.innerHTML, /Aggregating 24h telemetry/);

    // Resolve stale A#1 (error!) and stale B#2 -> active A#3 must remain loading, not overwritten
    pending[0]!.resolve({
      ok: false,
      status: 500,
      statusText: "Err",
      text: async () => JSON.stringify({ ok: false, error: "Stale failure" }),
      json: async () => ({ ok: false, error: "Stale failure" }),
    } as unknown as Response);
    pending[1]!.resolve(makeOkResponse("proj-b", 99));
    await new Promise((r) => setTimeout(r, 0));
    assert.match(container.innerHTML, /Aggregating 24h telemetry/);
    assert.equal(container.innerHTML.includes("Stale failure"), false);
    assert.equal(container.innerHTML.includes("99 sessions"), false);

    // Resolve active A#3 -> renders fresh A data
    pending[2]!.resolve(makeOkResponse("proj-a", 7));
    await new Promise((r) => setTimeout(r, 0));
    assert.match(container.innerHTML, /Scope: 24h · 7 sessions · proj-a/);

    // Also verify A -> B -> (A resolves while on B) -> A does not leave A stuck loading
    dash.render({ ...baseOpts, scopeContext: { project: "proj-c" } });
    assert.equal(pending.length, 4);
    dash.render({ ...baseOpts, scopeContext: { project: "proj-d" } });
    assert.equal(pending.length, 5);
    // Resolve C while D is active -> C entry is cleaned up
    pending[3]!.resolve(makeOkResponse("proj-c", 3));
    await new Promise((r) => setTimeout(r, 0));
    // Switch back to C -> triggers a new fetch C#6 cleanly
    dash.render({ ...baseOpts, scopeContext: { project: "proj-c" } });
    assert.equal(pending.length, 6);
    pending[5]!.resolve(makeOkResponse("proj-c", 4));
    await new Promise((r) => setTimeout(r, 0));
    assert.match(container.innerHTML, /Scope: 24h · 4 sessions · proj-c/);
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
