import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type * as ScopingModule from "../../extension/src/scoping.js";
import type {
  AgentNodeSnapshot,
  ContextPackRequest,
  ContextPackResult,
  ContextPoolInvalidateRequest,
  ContextPoolInvalidateResult,
  ContextPoolResponse,
  EmbedScope,
  NormalizedEvent,
  RetrospectiveHistoryResponse,
  SessionRetrospectivePacket,
  UsageInsightsResponse,
} from "../../web/src/types.js";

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

const webUtils = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils.ts"
);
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
const webApi = loadTranspiledTsModule<{
  setMcpAppTransport(client: unknown): void;
  fetchUsageInsights(opts: Record<string, unknown>): Promise<UsageInsightsResponse>;
  fetchSessionRetrospective(opts: Record<string, unknown>): Promise<SessionRetrospectivePacket>;
  fetchRetrospectives(opts: Record<string, unknown>): Promise<RetrospectiveHistoryResponse>;
  fetchContextPool(opts: Record<string, unknown>): Promise<ContextPoolResponse>;
  buildContextPoolPack(payload: ContextPackRequest): Promise<ContextPackResult>;
  invalidateContextPool(
    payload: ContextPoolInvalidateRequest
  ): Promise<ContextPoolInvalidateResult>;
}>("web/src/api.ts", (specifier) => {
  if (specifier === "./state/snapshot.js") return webSnapshot;
  if (specifier === "./state/modelIndex.js") return webModelIndex;
  if (specifier === "./utils.js") return webUtils;
  if (specifier === "./utils/feedbackUrl.js") return webFeedbackUrl;
  throw new Error(`Unexpected import ${specifier}`);
});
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
const extScoping = loadTranspiledTsModule<typeof ScopingModule>(
  "extension/src/scoping.ts"
);

function makeFakeContainer(clientWidth = 960) {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  return {
    innerHTML: "",
    scrollTop: 0,
    clientWidth,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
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

function makeSampleAgents(): AgentNodeSnapshot[] {
  return [
    {
      id: "root",
      label: "Coordinator",
      ide: "antigravity",
      status: "DONE",
      toolCalls: 4,
      messagesSent: 1,
      messagesReceived: 1,
      usage: {
        model: "gemini-3-flash",
        modelSource: "exact",
        usageSource: "exact",
        inputTokens: 8_000,
        outputTokens: 1_500,
        cachedTokens: 16_000,
        totalTokens: 25_500,
        contextTokens: 20_000,
        contextWindow: 200_000,
        contextPercent: 10,
        costUsd: 0.08,
      },
    },
  ];
}

function makeSampleInsights(overrides?: Partial<UsageInsightsResponse>): UsageInsightsResponse {
  return {
    ok: true,
    scope: {
      window: "7d",
      sessionCount: 4,
      totalMatchingSessions: 4,
      truncated: false,
      sessionIds: ["sess-1", "sess-2"],
      generatedAt: "2026-12-01T12:00:00Z",
    },
    summary: {
      sessionCount: 4,
      completedSessions: 4,
      multiAgentSessions: 2,
      totalTokens: 400_000,
      freshTokens: 120_000,
      uncachedInputTokens: 100_000,
      cacheReadTokens: 280_000,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningTokens: 5_000,
      cacheHitRate: 70,
      effectiveMultiplier: 3.33,
      totalCostUsd: 1.2,
      totalCredits: 120,
      costSource: "exact",
      estimatedCacheSavingsUsd: 0.65,
      estimatedCacheSavingsCredits: 65,
      estimatedPotentialSavingsUsd: 0.15,
      estimatedPotentialSavingsCredits: 15,
      totalTurns: 16,
      totalToolCalls: 44,
      totalToolErrors: 2,
      toolErrorRate: 4.5,
      avgTokensPerTurn: 25_000,
      avgCostUsdPerSession: 0.3,
      avgCreditsPerSession: 30,
      avgDurationSeconds: 180,
    },
    trends: [
      {
        bucketKey: "2026-12-01",
        label: "Dec 01",
        sessionCount: 4,
        multiAgentCount: 2,
        turns: 16,
        totalTokens: 400_000,
        freshTokens: 120_000,
        cacheReadTokens: 280_000,
        cacheHitRate: 70,
        costUsd: 1.2,
        credits: 120,
        avgTokensPerTurn: 25_000,
        avgCostUsdPerSession: 0.3,
        toolCalls: 44,
        toolErrors: 2,
        toolErrorRate: 4.5,
      },
    ],
    insights: [
      {
        id: "ins-bleed",
        insightCategory: "model_routing",
        ruleId: "model_tier_config_mismatch",
        severity: "warning",
        title: "qa-validator ran reasoning tier on shell checks",
        detail: "Configured balanced but inherited reasoning tier.",
        recommendation: "Set qa-validator tier to balanced.",
        metricValue: 2,
        metricUnit: "count",
        estimatedSavingsCredits: 24,
        sessionCount: 2,
        sampleSessionIds: ["sess-1"],
        suggestedTarget: ".agent-team/model-index.json",
      },
    ],
    composition: {
      uncachedInputTokens: 100_000,
      cacheReadTokens: 280_000,
      cacheWriteTokens: 0,
      nonReasoningOutputTokens: 15_000,
      reasoningTokens: 5_000,
      totalTokens: 400_000,
      freshTokens: 120_000,
      cacheSplitKnown: true,
      cacheHitRate: 70,
      effectiveMultiplier: 3.33,
      reasoningSource: "exact",
    },
    byCategory: [
      {
        category: "code_editing",
        label: "Code Editing",
        attribution: "attributed",
        uncachedInputTokens: 60_000,
        cacheReadTokens: 180_000,
        cacheWriteTokens: 0,
        outputTokens: 12_000,
        reasoningTokens: 2_000,
        freshTokens: 72_000,
        totalTokens: 252_000,
        sharePercent: 63,
        freshSharePercent: 60,
        costUsd: 0.75,
        credits: 75,
        eventCount: 20,
        toolCalls: 18,
        errorCount: 0,
        topTools: ["edit_file"],
      },
    ],
    byRole: [
      {
        agentKey: "qa-validator",
        label: "QA Validator",
        configuredTier: "balanced",
        observedTiers: ["reasoning"],
        modelsUsed: ["claude-opus-4-6"],
        sessionCount: 2,
        turns: 6,
        toolCalls: 14,
        errorCount: 1,
        errorRate: 7.1,
        totalTokens: 120_000,
        freshTokens: 40_000,
        cacheHitRate: 66.7,
        costUsd: 0.45,
        credits: 45,
        sharePercent: 37.5,
        avgPeakContextPercent: 34,
        smartZoneRatePercent: 100,
        dominantCategory: "shell_build_tests",
        reasoningBleedCredits: 24,
      },
    ],
    byModel: [],
    byTier: [],
    byIde: [
      {
        ide: "antigravity",
        sessionCount: 3,
        multiAgentRatePercent: 66.7,
        totalTokens: 300_000,
        freshTokens: 90_000,
        cacheHitRate: 70,
        costUsd: 0.9,
        credits: 90,
        avgCreditsPerSession: 30,
        toolErrorRate: 3.2,
        smartZoneRatePercent: 100,
      },
      {
        ide: "copilot-vscode",
        sessionCount: 1,
        multiAgentRatePercent: 0,
        totalTokens: 100_000,
        freshTokens: 30_000,
        cacheHitRate: 70,
        costUsd: 0.3,
        credits: 30,
        avgCreditsPerSession: 30,
        toolErrorRate: 8,
        smartZoneRatePercent: 100,
      },
    ],
    toolChurn: [
      {
        toolName: "run_command",
        category: "shell_build_tests",
        calls: 20,
        errors: 2,
        errorRate: 10,
        repeatBurstCount: 1,
        twoStrikeViolations: 1,
        affectedAgents: ["qa-validator"],
        estimatedWasteTokens: 4_000,
      },
    ],
    contextHealth: {
      evaluatedAgentRuns: 6,
      smartZoneCount: 5,
      driftZoneCount: 1,
      compactZoneCount: 0,
      smartZoneAdherencePercent: 83.3,
      handoffThresholdCrossings: 1,
      handoffsRecorded: 1,
      unhandledDriftSessions: 0,
      avgPeakContextPercent: 29,
    },
    delegation: {
      multiAgentSessionCount: 2,
      avgSubagentsPerMultiSession: 2,
      orchestrationSharePercent: 14,
      rootSharePercent: 45,
      trivialSubagentSpawns: 0,
      totalSubagentSpawns: 4,
    },
    recentSessions: [
      {
        sessionId: "sess-1",
        title: "S1-98 Usage Tab",
        ide: "antigravity",
        projectId: "agent-studio",
        updatedAt: "2026-12-01T12:00:00Z",
        durationSeconds: 180,
        status: "DONE",
        isMultiAgent: true,
        agentCount: 3,
        turns: 8,
        toolCalls: 22,
        toolErrors: 1,
        totalTokens: 200_000,
        freshTokens: 60_000,
        cacheHitRate: 70,
        costUsd: 0.6,
        credits: 60,
        peakContextPercent: 34,
        topInsightTitle: "qa-validator ran reasoning tier on shell checks",
        insightCount: 1,
      },
    ],
    ...overrides,
  };
}

describe("S1-98 Live Studio boundary, Usage tab, and extension scoping", () => {
  const origFetch = globalThis.fetch;
  const origDocument = (globalThis as { document?: unknown }).document;
  const origWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as { document?: unknown }).document = origDocument;
    (globalThis as { window?: unknown }).window = origWindow;
    webApi.setMcpAppTransport(null);
  });

  it("1. UsageDashboard removes cross-session 24h/7d/All window controls and adds deep-link CTA + retrospective actions", () => {
    (globalThis as { document?: unknown }).document = { activeElement: null };
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
    };

    const openedCalls: Array<{ sessionId?: string; openRetro?: boolean } | undefined> = [];
    const container = makeFakeContainer(720);
    const dash = new webUsageDashboard.UsageDashboard(container);
    const events: NormalizedEvent[] = [
      {
        id: "ev-1",
        ts: "2026-12-01T12:00:00Z",
        epoch: 1000,
        ide: "antigravity",
        sessionId: "sess-live-1",
        agentId: "root",
        kind: "assistant_turn_end",
        summary: "Completed",
      },
    ];

    dash.render({
      agents: makeSampleAgents(),
      sessionId: "sess-live-1",
      events,
      sessionCompleted: true,
      isAtTail: true,
      onOpenUsageTab: (opts?: { sessionId?: string; openRetro?: boolean }) => {
        openedCalls.push(opts);
      },
    });

    assert.equal(container.innerHTML.includes("data-usage-window="), false);
    assert.equal(container.innerHTML.includes("Aggregation window"), false);
    assert.match(container.innerHTML, /Session Only/);
    assert.match(container.innerHTML, /Explore trends in Usage Tab/);
    assert.match(container.innerHTML, /data-usage-open-tab/);
    assert.match(container.innerHTML, /Compare in Usage Tab/);
    assert.match(container.innerHTML, /Run Retrospective/);

    container.emitClick({
      closest: (sel: string) => (sel === "[data-usage-open-tab]" ? { dataset: {} } : null),
    });
    container.emitClick({
      closest: (sel: string) => (sel === "[data-usage-open-retro]" ? { dataset: {} } : null),
    });

    assert.deepEqual(openedCalls, [
      { sessionId: "sess-live-1", openRetro: false },
      { sessionId: "sess-live-1", openRetro: true },
    ]);

    const src = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/components/UsageDashboard.ts"),
      "utf8"
    );
    assert.equal(src.includes("WINDOW_LABELS"), false);
    assert.equal(src.includes("renderWindowedView"), false);
    assert.equal(src.includes("ensureWindowBreakdown"), false);
  });

  it("2. UsageView defaults to 7d + Credits, enforces embed=1 scoping, and routes MCP App via app_get_usage_insights", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      if (String(url).startsWith("/api/retrospectives")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            ok: true,
            projectId: "agent-studio",
            projectRoot: "d:/Work/Personal/AgentVisualizer",
            retrospectives: [
              {
                fileName: "2026-12-01-s1-98.md",
                date: "2026-12-01",
                summaryLine: "Locked qa-validator off reasoning tier.",
                sizeBytes: 1200,
                content: "# Retro S1-98",
              },
            ],
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => makeSampleInsights(),
      } as unknown as Response;
    }) as typeof fetch;

    const root = makeFakeContainer(1280);
    const view = new webUsageView.UsageView(root);
    await view.load("agent-studio");

    assert.ok(requestedUrls.some((u) => u.includes("/api/usage/insights?") && u.includes("window=7d")));
    assert.match(root.innerHTML, /data-usage-insights-window="7d"[\s\S]*?aria-pressed="true"/);
    assert.match(root.innerHTML, /data-usage-insights-metric="credits"[\s\S]*?aria-pressed="true"/);
    assert.match(root.innerHTML, /IDE Benchmark Comparison/);
    assert.match(root.innerHTML, /data-usage-ide="all"/);
    assert.match(root.innerHTML, /role="region" tabindex="0"/);
    assert.match(root.innerHTML, /2026-12-01-s1-98\.md/);

    // Switch to embed=1 scoped mode (VS Code Copilot + workspace)
    requestedUrls.length = 0;
    view.setEmbedScope({
      embedMode: true,
      lockedIde: "copilot-vscode",
      lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
    });
    await view.load("agent-studio", "d:/Work/Personal/AgentVisualizer");

    const insightsReq = requestedUrls.find((u) => u.startsWith("/api/usage/insights"));
    assert.ok(insightsReq);
    assert.match(insightsReq, /ide=copilot-vscode/);
    assert.match(insightsReq, /workspace=d%3A%2FWork%2FPersonal%2FAgentVisualizer/);
    assert.equal(root.innerHTML.includes("IDE Benchmark Comparison"), false);
    assert.equal(root.innerHTML.includes("data-usage-ide="), false);
    assert.match(root.innerHTML, /is-single-col/);
    assert.match(root.innerHTML, /data-usage-scoped-badge/);
    assert.match(root.innerHTML, /Locked to VS Code/);

    // MCP App mode calls app_get_usage_insights without fetch
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    webApi.setMcpAppTransport({
      callServerTool: async (params: { name: string; arguments?: Record<string, unknown> }) => {
        mcpCalls.push({ name: params.name, args: params.arguments ?? {} });
        return { structuredContent: makeSampleInsights() };
      },
    });
    const mcpRes = await webApi.fetchUsageInsights({
      window: "7d",
      ide: "antigravity",
      project: "",
      workspace: "d:/Work/Personal/AgentVisualizer",
    });
    assert.equal(mcpRes.ok, true);
    assert.equal(mcpCalls.length, 1);
    assert.equal(mcpCalls[0]!.name, "app_get_usage_insights");
    assert.equal(mcpCalls[0]!.args.window, "7d");
    assert.equal(mcpCalls[0]!.args.ide, "antigravity");
    assert.equal(mcpCalls[0]!.args.project, "*");
  });

  it("3. Extension scoping, package.json, ContextBar, app.ts, and mcp-app-entry.ts support Usage view", () => {
    const view: ScopingModule.StudioView = "usage";
    const url = extScoping.buildScopedViewUrl({
      baseUrl: "http://127.0.0.1:8767/",
      view,
      projectId: "agent-studio",
      embed: true,
      hostIde: "antigravity",
      workspaceRoot: "d:\\Work\\Personal\\AgentVisualizer\\",
    });
    assert.equal(
      url,
      "http://127.0.0.1:8767/?embed=1&ide=antigravity&workspace=d%3A%2FWork%2FPersonal%2FAgentVisualizer&view=usage&project=agent-studio"
    );

    const extPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "extension/package.json"), "utf8")
    ) as { contributes?: { commands?: Array<{ command: string }> } };
    assert.ok(
      extPkg.contributes?.commands?.some((c) => c.command === "agentStudio.openUsage")
    );

    const extSrc = fs.readFileSync(
      path.join(REPO_ROOT, "extension/src/extension.ts"),
      "utf8"
    );
    assert.match(extSrc, /agentStudio\.openUsage/);

    const ctxSrc = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/components/ContextBar.ts"),
      "utf8"
    );
    assert.match(ctxSrc, /\{ id: "usage", label: "Usage" \}/);
    assert.match(ctxSrc, /aria-current/);

    const appSrc = fs.readFileSync(path.join(REPO_ROOT, "web/src/app.ts"), "utf8");
    const coverNavSrc = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/state/coverNav.ts"),
      "utf8"
    );
    assert.match(appSrc, /COVER_TABS/);
    assert.match(appSrc, /data-panel="usage"/);
    assert.match(coverNavSrc, /id:\s*"usage"[\s\S]*?label:\s*"Usage"[\s\S]*?icon:\s*"usage"/);

    const mcpEntrySrc = fs.readFileSync(
      path.join(REPO_ROOT, "web/src/mcp-app-entry.ts"),
      "utf8"
    );
    assert.match(mcpEntrySrc, /pendingDirective\.view === "usage"/);
  });

  it("4. fetchRetrospectives parses server retrospectives array and handles errors gracefully", async () => {
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          ok: true,
          projectId: "agent-studio",
          projectRoot: "/repo",
          retrospectives: [
            {
              fileName: "2026-12-01-s1-98.md",
              date: "2026-12-01",
              summaryLine: "Reduced churn by 50%.",
              sizeBytes: 512,
              content: "## Summary\nReduced churn.",
            },
          ],
        }),
      }) as unknown as Response) as typeof fetch;

    const okRes = await webApi.fetchRetrospectives({
      project: "agent-studio",
      limit: 5,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.projectId, "agent-studio");
    assert.equal(okRes.retrospectives.length, 1);
    assert.equal(okRes.retrospectives[0]!.fileName, "2026-12-01-s1-98.md");
    assert.equal(okRes.retrospectives[0]!.content, "## Summary\nReduced churn.");

    globalThis.fetch = (async () => {
      throw new Error("Network down");
    }) as unknown as typeof fetch;
    const errRes = await webApi.fetchRetrospectives({ project: "agent-studio" });
    assert.equal(errRes.ok, false);
    assert.deepEqual(errRes.retrospectives, []);
    assert.match(errRes.error ?? "", /Network down/);
  });

  it("5. UsageView opens retrospective drawer (including fallback), preserves copy focus, and honors focusSessionId", async () => {
    const dlgListeners = new Map<string, Array<(ev: unknown) => void>>();
    const copyBtnEl = {
      dataset: { retroCopyCmd: "/session-retrospective sess-1" },
      textContent: "Copy",
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      removeAttribute(k: string) {
        this.attrs.delete(k);
      },
      closest(sel: string) {
        return sel === "[data-retro-copy-cmd]" ? copyBtnEl : null;
      },
    };
    const fakeDialog = {
      className: "",
      open: false,
      innerHTML: "",
      setAttribute() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      remove() {},
      querySelector(sel: string) {
        return sel === "[data-retro-copy-cmd]" ? copyBtnEl : null;
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = dlgListeners.get(type) ?? [];
        list.push(fn);
        dlgListeners.set(type, list);
      },
    };

    const origNav = (globalThis as { navigator?: unknown }).navigator;
    const origCss = (globalThis as { CSS?: unknown }).CSS;
    try {
      (globalThis as { CSS?: unknown }).CSS = { escape: (s: string) => s };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => (tag === "dialog" ? fakeDialog : {}),
        body: { appendChild: () => {} },
      };
      (globalThis as { window?: unknown }).window = {
        isSecureContext: true,
        matchMedia: () => ({ matches: false }),
        setTimeout: () => 1,
        clearTimeout: () => {},
      };
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { clipboard: { writeText: async () => {} } },
      });

      globalThis.fetch = (async (url: string) => {
        if (String(url).startsWith("/api/usage/retrospective")) {
          return {
            ok: false,
            status: 503,
            statusText: "Unavailable",
            text: async () => "Backend offline",
          } as unknown as Response;
        }
        if (String(url).startsWith("/api/retrospectives")) {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({
              ok: true,
              retrospectives: [],
            }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => makeSampleInsights(),
        } as unknown as Response;
      }) as typeof fetch;

      const root = makeFakeContainer(1200);
      const view = new webUsageView.UsageView(root);

      // 1. focusSessionId without openRetro highlights row
      await view.load("agent-studio", undefined, {
        focusSessionId: "sess-1",
        openRetro: false,
      });
      assert.match(root.innerHTML, /class="is-focused-row" data-session-row="sess-1"/);

      // 2. openRetrospective falls back cleanly when /api/usage/retrospective fails
      await view.load("agent-studio", undefined, {
        focusSessionId: "sess-1",
        openRetro: true,
      });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(fakeDialog.open, true);
      assert.match(fakeDialog.innerHTML, /Session Retrospective/);
      assert.match(fakeDialog.innerHTML, /\/session-retrospective sess-1/);

      // 3. Copy button updates textContent in-place without overwriting dialog innerHTML
      const beforeHtml = fakeDialog.innerHTML;
      for (const fn of dlgListeners.get("click") ?? []) {
        fn({ target: copyBtnEl });
      }
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(copyBtnEl.textContent, "Copied ✓");
      assert.equal(fakeDialog.innerHTML, beforeHtml);
      view.dispose();
    } finally {
      if (origNav === undefined) {
        delete (globalThis as { navigator?: unknown }).navigator;
      } else {
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: origNav,
        });
      }
      (globalThis as { CSS?: unknown }).CSS = origCss;
    }
  });

  it("6. UsageView handles empty & error states and escapes XSS payloads in sessionId, title, toolName, and summaryLine", async () => {
    // Error state
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 500,
        statusText: "Server Error",
        text: async () => "Boom",
      }) as unknown as Response) as typeof fetch;

    const rootErr = makeFakeContainer(1024);
    const errView = new webUsageView.UsageView(rootErr);
    await errView.load("agent-studio");
    assert.match(rootErr.innerHTML, /Usage Insights Unavailable/);
    assert.match(rootErr.innerHTML, /data-usage-refresh/);

    // Empty state + XSS escaping
    const xssInsights = makeSampleInsights({
      summary: {
        ...makeSampleInsights().summary,
        sessionCount: 0,
      },
      toolChurn: [
        {
          toolName: '<img src=x onerror="alert(1)">',
          category: "shell_build_tests",
          calls: 2,
          errors: 2,
          errorRate: 100,
          repeatBurstCount: 1,
          twoStrikeViolations: 1,
          affectedAgents: ["root"],
          estimatedWasteTokens: 100,
        },
      ],
      recentSessions: [
        {
          sessionId: 'sess"><script>alert(1)</script>',
          title: '<script>evilTitle()</script>',
          ide: "antigravity",
          updatedAt: "2026-12-01T12:00:00Z",
          durationSeconds: 10,
          status: "DONE",
          isMultiAgent: false,
          agentCount: 1,
          turns: 1,
          toolCalls: 1,
          toolErrors: 0,
          totalTokens: 100,
          freshTokens: 100,
          cacheHitRate: 0,
          costUsd: 0.01,
          credits: 1,
          peakContextPercent: 10,
          insightCount: 0,
        },
      ],
    });

    globalThis.fetch = (async (url: string) => {
      if (String(url).startsWith("/api/retrospectives")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            ok: true,
            retrospectives: [
              {
                fileName: "2026-12-01-xss.md",
                date: "2026-12-01",
                summaryLine: '<svg onload="alert(2)">',
                sizeBytes: 120,
              },
            ],
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => xssInsights,
      } as unknown as Response;
    }) as typeof fetch;

    const rootEmpty = makeFakeContainer(1024);
    const emptyView = new webUsageView.UsageView(rootEmpty);
    await emptyView.load("agent-studio");

    assert.match(rootEmpty.innerHTML, /No sessions matched this window/);
    assert.equal(rootEmpty.innerHTML.includes("<script>"), false);
    assert.equal(rootEmpty.innerHTML.includes("<img src=x"), false);
    assert.equal(rootEmpty.innerHTML.includes("<svg onload"), false);
    assert.match(rootEmpty.innerHTML, /&lt;script&gt;evilTitle\(\)&lt;\/script&gt;/);
    assert.match(rootEmpty.innerHTML, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
    assert.match(rootEmpty.innerHTML, /&lt;svg onload=&quot;alert\(2\)&quot;&gt;/);
  });
});

function makeSampleContextPool(overrides?: Partial<ContextPoolResponse>): ContextPoolResponse {
  return {
    ok: true,
    projectId: "agent-studio",
    workspaceRoot: "d:/Work/Personal/AgentVisualizer",
    poolPath: "pipeline/context-pool.json",
    stats: {
      puts: 4,
      hits: 6,
      misses: 2,
      staleInvalidations: 1,
      packBuilds: 2,
      estimatedTokensSaved: 4800,
      lastUpdatedAt: "2026-12-03T02:45:00Z",
    },
    hitRate: 0.75,
    counts: { total: 1, fresh: 1, stale: 0, expired: 0 },
    entries: [
      {
        key: "arch/context-pool",
        kind: "architecture_note",
        title: "Context Pool Contract",
        summary: "Deterministic KV-aligned context pack contract.",
        tags: ["s1-106", "kv-cache"],
        files: [
          {
            path: "docs/specs/shared-context-pool.md",
            mtimeMs: 1700000000000,
            size: 2048,
            sha256: "a".repeat(64),
          },
        ],
        sprint: "S1",
        itemId: "S1-109",
        createdBy: {
          agentId: "frontend-1",
          role: "frontend-engineer",
          ide: "antigravity",
        },
        createdAt: "2026-12-03T02:00:00Z",
        updatedAt: "2026-12-03T02:40:00Z",
        expiresAt: "2026-12-04T02:40:00Z",
        tokenEstimate: 320,
        sourceTokensEstimate: 1200,
        hitCount: 3,
        freshness: "fresh",
        savedTokensPerHit: 880,
      },
    ],
    ...overrides,
  };
}

describe("S1-109 Shared Worker Context Pool API, MCP App parity & embed=1 scoping", () => {
  const origFetch = globalThis.fetch;
  const origDocument = (globalThis as { document?: unknown }).document;
  const origWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as { document?: unknown }).document = origDocument;
    (globalThis as { window?: unknown }).window = origWindow;
    webApi.setMcpAppTransport(null);
  });

  it("1. fetchContextPool, buildContextPoolPack, and invalidateContextPool pass project & workspace over HTTP and MCP App", async () => {
    const httpCalls: Array<{ url: string; method: string; body?: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      httpCalls.push({ url: String(url), method, body });

      if (String(url).startsWith("/api/context-pool/pack")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () =>
            JSON.stringify({
              ok: true,
              schemaVersion: 1,
              sha256: "b".repeat(64),
              packMarkdown: "## Shared Workspace Context Pack",
              entryKeys: ["arch/context-pool"],
              entryCount: 1,
              skippedStaleKeys: [],
              omittedOverBudgetKeys: [],
              tokenEstimate: 4200,
              maxTokens: 4096,
              meetsGeminiImplicitCacheFloor: true,
            }),
        } as unknown as Response;
      }

      if (String(url).startsWith("/api/context-pool/invalidate")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () =>
            JSON.stringify({
              ok: true,
              mode: "stale",
              removedKeys: ["old/digest"],
              removedCount: 1,
              remainingCount: 1,
            }),
        } as unknown as Response;
      }

      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => makeSampleContextPool(),
      } as unknown as Response;
    }) as typeof fetch;

    const getRes = await webApi.fetchContextPool({
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
      includeStale: true,
    });
    assert.equal(getRes.ok, true);
    assert.equal(getRes.counts.total, 1);

    const packRes = await webApi.buildContextPoolPack({
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
      keys: ["arch/context-pool"],
      maxTokens: 4096,
    });
    assert.equal(packRes.meetsGeminiImplicitCacheFloor, true);

    const invRes = await webApi.invalidateContextPool({
      mode: "stale",
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
    });
    assert.equal(invRes.removedCount, 1);

    assert.equal(httpCalls.length, 3);
    assert.match(httpCalls[0]!.url, /^\/api\/context-pool\?/);
    assert.match(httpCalls[0]!.url, /project=agent-studio/);
    assert.match(httpCalls[0]!.url, /workspace=d%3A%2FWork%2FPersonal%2FAgentVisualizer/);
    assert.equal(httpCalls[1]!.method, "POST");
    assert.deepEqual(httpCalls[1]!.body, {
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
      keys: ["arch/context-pool"],
      maxTokens: 4096,
      trackHit: false,
    });
    assert.equal(httpCalls[2]!.method, "POST");
    assert.deepEqual(httpCalls[2]!.body, {
      mode: "stale",
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
    });

    // MCP App parity
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    webApi.setMcpAppTransport({
      callServerTool: async (params: { name: string; arguments?: Record<string, unknown> }) => {
        mcpCalls.push({ name: params.name, args: params.arguments ?? {} });
        if (params.name === "app_pack_context_pool") {
          return {
            structuredContent: {
              ok: true,
              schemaVersion: 1,
              sha256: "c".repeat(64),
              packMarkdown: "## Pack",
              entryKeys: ["arch/context-pool"],
              entryCount: 1,
              skippedStaleKeys: [],
              omittedOverBudgetKeys: [],
              tokenEstimate: 512,
              maxTokens: 4096,
              meetsGeminiImplicitCacheFloor: false,
            },
          };
        }
        if (params.name === "app_invalidate_context_pool") {
          return {
            structuredContent: {
              ok: true,
              mode: "key",
              removedKeys: ["arch/context-pool"],
              removedCount: 1,
              remainingCount: 0,
            },
          };
        }
        return { structuredContent: makeSampleContextPool() };
      },
    });

    await webApi.fetchContextPool({
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
    });
    await webApi.buildContextPoolPack({
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
      maxTokens: 4096,
    });
    await webApi.invalidateContextPool({
      mode: "key",
      key: "arch/context-pool",
      project: "agent-studio",
      workspace: "d:/Work/Personal/AgentVisualizer",
    });

    assert.deepEqual(
      mcpCalls.map((c) => c.name),
      ["app_get_context_pool", "app_pack_context_pool", "app_invalidate_context_pool"]
    );
    assert.equal(mcpCalls[0]!.args.workspace, "d:/Work/Personal/AgentVisualizer");
    assert.equal(mcpCalls[1]!.args.trackHit, false);
    assert.equal(mcpCalls[2]!.args.key, "arch/context-pool");
  });

  it("2. UsageView & ContextPoolPanel scope context-pool fetches to lockedWorkspace under embed=1 and render no cross-project/IDE switchers", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      if (String(url).startsWith("/api/context-pool")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => makeSampleContextPool(),
        } as unknown as Response;
      }
      if (String(url).startsWith("/api/retrospectives")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ ok: true, retrospectives: [] }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => makeSampleInsights(),
      } as unknown as Response;
    }) as typeof fetch;

    // Minimal DOM slot container supporting querySelector/innerHTML for ContextPoolPanel
    const slots = new Map<string, { innerHTML: string; hidden: boolean; textContent: string }>();
    const makeSlot = (name: string) => {
      const s = {
        innerHTML: "",
        hidden: false,
        textContent: "",
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      slots.set(name, s);
      return s;
    };
    const headSlot = makeSlot("head");
    const bannerSlot = makeSlot("banner");
    const kpiSlot = makeSlot("kpi");
    const toolbarSlot = makeSlot("toolbar");
    const filterStripSlot = makeSlot("filter-strip");
    const workspaceSlot = makeSlot("workspace");
    const liveSlot = makeSlot("live");

    const sectionEl = {
      className: "",
      innerHTML: "",
      setAttribute() {},
      addEventListener() {},
      querySelector: (sel: string) => {
        if (sel === "[data-pool-head-slot]") return headSlot;
        if (sel === "[data-pool-banner-slot]") return bannerSlot;
        if (sel === "[data-pool-kpi-slot]") return kpiSlot;
        if (sel === "[data-pool-toolbar]") return toolbarSlot;
        if (sel === "[data-pool-filter-strip]") return filterStripSlot;
        if (sel === "[data-pool-workspace-slot]") return workspaceSlot;
        if (sel === "[data-pool-live]") return liveSlot;
        return null;
      },
      querySelectorAll: () => [],
    };

    const fakeDialog = {
      className: "",
      open: false,
      innerHTML: "",
      setAttribute() {},
      addEventListener() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      remove() {},
      querySelector: () => null,
    };

    (globalThis as { document?: unknown }).document = {
      activeElement: null,
      createElement: (tag: string) =>
        tag === "section" ? sectionEl : tag === "dialog" ? fakeDialog : {},
      body: { appendChild: () => {} },
    };

    const root = makeFakeContainer(1200);
    const view = new webUsageView.UsageView(root);
    view.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
    });
    await view.load("agent-studio");
    await new Promise((r) => setTimeout(r, 0));

    const poolReq = requestedUrls.find((u) => u.startsWith("/api/context-pool?"));
    assert.ok(poolReq);
    assert.match(poolReq, /project=agent-studio/);
    assert.match(poolReq, /workspace=d%3A%2FWork%2FPersonal%2FAgentVisualizer/);

    assert.match(headSlot.innerHTML, /data-ctxpool-scoped-badge/);
    assert.match(headSlot.innerHTML, /Locked to Antigravity/);
    assert.equal(headSlot.innerHTML.includes("data-usage-ide"), false);
    assert.equal(filterStripSlot.innerHTML.includes("data-usage-ide"), false);

    assert.match(workspaceSlot.innerHTML, /frontend-1 · frontend-engineer · Antigravity/);
    assert.match(workspaceSlot.innerHTML, /docs\/specs\/shared-context-pool\.md/);
    assert.equal(workspaceSlot.innerHTML.includes("[object Object]"), false);

    view.dispose();
  });
});
