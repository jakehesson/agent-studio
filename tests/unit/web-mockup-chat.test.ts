import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
  IdeFilter,
  IdeSource,
  MockupActivityPhase,
  MockupAgentActivity,
  MockupChatPostResponse,
  MockupChatResponse,
  MockupChatTarget,
  MockupEntry,
  MockupSseEvent,
  MockupsApiResponse,
  PendingHumanPrompt,
  SessionSnapshot,
} from "../../web/src/types.js";

interface WebApiExports {
  normalizeMockupEntry(raw: unknown): MockupEntry | null;
  normalizeMockupAgentActivity(raw: unknown): MockupAgentActivity | null;
  normalizeMockupSseEvent(raw: unknown): MockupSseEvent | null;
  fetchMockups(
    project?: string,
    selectedId?: string,
    workspace?: string,
    ide?: IdeSource | IdeFilter
  ): Promise<MockupsApiResponse>;
  fetchMockupChat(params: {
    id: string;
    project?: string;
    workspace?: string;
    ide?: IdeSource | IdeFilter;
  }): Promise<MockupChatResponse>;
  postMockupChat(body: {
    id: string;
    text: string;
    answerPromptId?: string;
  }): Promise<MockupChatPostResponse>;
}

interface WebMockupChatExports {
  isIdeAllowedInEmbed(
    itemIde: string | undefined | null,
    scopedIde: string | undefined | null
  ): boolean;
  isPromptAllowedInEmbed(prompt: PendingHumanPrompt, embedScope: EmbedScope): boolean;
  getCompletedWorkingCardCopy(effective: MockupAgentActivity): {
    title: string;
    headline: string | null;
  };
  resolvePostSendActivity(params: {
    serverActivity: MockupAgentActivity | null | undefined;
    delivery?: MockupChatPostResponse["delivery"];
    hostDelivered: boolean;
    mockupId: string;
    slug: string;
    agentId: string;
    sessionId?: string;
    ide?: IdeSource;
    nowMs?: number;
  }): MockupAgentActivity | null;
  shouldKeepOptimisticResumed(
    current: MockupAgentActivity | null,
    incoming: MockupAgentActivity | null | undefined,
    nowMs?: number
  ): boolean;
  formatElapsedDuration(ms: number): string;
  mergeScopedTargets(params: {
    availableTargets: MockupChatTarget[];
    sessions: DiscoveredSessionSummary[];
    snapshot: SessionSnapshot | null;
    embedScope: EmbedScope;
  }): MockupChatTarget[];
  resolveEffectiveActivity(
    serverActivity: MockupAgentActivity | null,
    snapshot: SessionSnapshot | null,
    activePrompt: PendingHumanPrompt | null,
    targetAgentId?: string | null,
    nowMs?: number
  ): MockupAgentActivity | null;
  mapActivityToStatusPill(
    effectiveActivity: MockupAgentActivity | null,
    connection: ConnectionState,
    targetAgentId?: string | null,
    nowMs?: number
  ): { cls: string; label: string; prefix?: string; elapsed?: string };
  MockupSessionChat: new (
    host: unknown,
    opts: {
      onCopyLink: () => void;
      onRequestPinToggle: () => void;
      onTargetSessionChange: (sessionId: string) => void;
      onAfterSend: (res: MockupChatPostResponse) => void;
      onUnreadCountChange: (count: number) => void;
      onAnnounce: (message: string) => void;
      getReplyCapabilities: () => {
        canSendMessage: boolean;
        isMcpApp: boolean;
        isEmbed: boolean;
      };
      onReplyToHost: (req: unknown) => Promise<{ ok: boolean; mode: string; message: string }>;
      onCancelPrompt: (promptId: string) => Promise<{ ok: boolean; mode: string; message: string }>;
    }
  ) => {
    setScopeAndContext(ctx: {
      project: string;
      workspace: string;
      embedScope: EmbedScope;
      connection: ConnectionState;
      snapshot: SessionSnapshot | null;
      sessions: DiscoveredSessionSummary[];
    }): void;
    setActiveMockup(
      mockup: {
        id: string;
        slug?: string;
        title: string;
        fileName: string;
        is_stub?: boolean;
        active_prompt?: PendingHumanPrompt | null;
        activity?: MockupAgentActivity | null;
        unread_count?: number;
      } | null,
      opts?: { skipFetch?: boolean; isStub?: boolean }
    ): Promise<void>;
    setIsStub(isStub: boolean): void;
    refreshChatFromServer(): Promise<void>;
    setLiveActivity(activity: MockupAgentActivity | null): void;
    setVisible(visible: boolean): void;
    onBeforeHide(): void;
    onAfterShow(): void;
    hasPendingPrompts(): boolean;
    getBoundSessionId(): string;
    getUnreadOrPendingCount(): number;
    dispose(): void;
  };
}

interface WebMockupsViewExports {
  resolveNewDraftNotification(
    prevIds: Set<string>,
    nextMockups: MockupEntry[],
    activeMockupId: string | null
  ): { autoSelectId: string | null; bannerMockup: MockupEntry | null };
  shouldAutoReloadAsset(opts: {
    autoReload: boolean;
    pinMode: boolean;
    isSameMockup: boolean;
  }): boolean;
  MockupsView: new (
    root: unknown,
    opts?: Record<string, unknown>
  ) => {
    setEmbedScope(scope: EmbedScope): void;
    setLiveContext(ctx: {
      snapshot?: SessionSnapshot | null;
      sessions?: DiscoveredSessionSummary[];
      connection?: ConnectionState;
    }): void;
    load(
      projectId: string,
      selectedId?: string,
      workspace?: string
    ): Promise<void>;
    handleMockupSseEvent(ev: MockupSseEvent): void;
    dispose(): void;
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

const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier} in web/src/state/snapshot.ts`);
  }
);
const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/feedbackUrl.ts"
);
const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/modelIndex.ts"
);
const webApi = loadTranspiledTsModule<WebApiExports>("web/src/api.ts", (specifier) => {
  if (specifier === "./state/snapshot.js") return webSnapshot;
  if (specifier === "./state/modelIndex.js") return webModelIndex;
  if (specifier === "./utils.js") return webUtils;
  if (specifier === "./utils/feedbackUrl.js") return webFeedbackUrl;
  throw new Error(`Unexpected import ${specifier} in web/src/api.ts`);
});
const webQuestionCard = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/components/QuestionCard.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "../utils/icons.js") {
      return {
        renderIcon: (name: string) => `<span data-icon="${name}" aria-hidden="true"></span>`,
        renderBrandGlyph: () => '<span data-brand-glyph aria-hidden="true"></span>',
      };
    }
    throw new Error(`Unexpected import ${specifier} in web/src/components/QuestionCard.ts`);
  }
);
const webMockupChat = loadTranspiledTsModule<WebMockupChatExports>(
  "web/src/components/MockupSessionChat.ts",
  (specifier) => {
    if (specifier === "../api.js") return webApi;
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "./QuestionCard.js") return webQuestionCard;
    throw new Error(
      `Unexpected import ${specifier} in web/src/components/MockupSessionChat.ts`
    );
  }
);
const webMockupViewports = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/mockupViewports.ts"
);
const webMockupsView = loadTranspiledTsModule<WebMockupsViewExports>(
  "web/src/views/Mockups.ts",
  (specifier) => {
    if (specifier === "../api.js") return webApi;
    if (specifier === "../components/MockupSessionChat.js") return webMockupChat;
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "../utils/mockupViewports.js") return webMockupViewports;
    if (specifier === "../utils/mockupInspector.js") {
      return {
        createMockupInspector: () => ({
          setActive() {},
          reattach() {},
          destroy() {},
        }),
      };
    }
    if (specifier === "../utils/panelResizer.js") {
      return {
        attachMockupThreePaneResizers: () => ({
          sync() {},
          destroy() {},
        }),
      };
    }
    throw new Error(`Unexpected import ${specifier} in web/src/views/Mockups.ts`);
  }
);

describe("Web Studio S1-114 Live Mockup Feedback Helpers", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  describe("normalizeMockupAgentActivity & normalizeMockupSseEvent", () => {
    it("normalizes valid activity payload including recentSteps and filters malformed steps", () => {
      const activity = webApi.normalizeMockupAgentActivity({
        mockupId: "docs/mockups/dashboard/mockup.html",
        slug: "dashboard",
        phase: "working",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        sessionId: "sess-1",
        ide: "antigravity",
        headline: "Updating responsive card grid",
        detail: "1 follow-up note queued",
        startedAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_012_345,
        lastTrigger: "prompt_answered",
        unreadCount: 1,
        recentSteps: [
          {
            id: "s1",
            ts: "2026-12-05T21:00:00.000Z",
            epochMs: 1_700_000_005_000,
            kind: "tool",
            toolName: "edit_file",
            summary: "Edited mockup.html",
            status: "ok",
          },
          {
            id: "",
            kind: "tool",
            summary: "Missing id should be dropped",
          },
        ],
      });

      assert.ok(activity);
      assert.equal(activity.phase, "working");
      assert.equal(activity.active, true);
      assert.equal(activity.agentId, "ux-designer");
      assert.equal(activity.lastTrigger, "prompt_answered");
      assert.equal(activity.recentSteps?.length, 1);
      assert.equal(activity.recentSteps?.[0]?.toolName, "edit_file");
    });

    it("rejects invalid activity payloads", () => {
      assert.equal(webApi.normalizeMockupAgentActivity(null), null);
      assert.equal(
        webApi.normalizeMockupAgentActivity({ mockupId: "m1", phase: "bogus" }),
        null
      );
      assert.equal(
        webApi.normalizeMockupAgentActivity({ phase: "working" }),
        null
      );
    });

    it("preserves activity reason and normalized activity in normalizeMockupSseEvent", () => {
      const ev = webApi.normalizeMockupSseEvent({
        type: "mockup_update",
        ts: "2026-12-05T21:00:10.000Z",
        mockupId: "m1",
        slug: "hero",
        reasons: ["asset", "activity"],
        assetMtimeMs: 12345,
        activity: {
          mockupId: "m1",
          slug: "hero",
          phase: "updated",
          active: false,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          headline: "Updated hero mockup",
          startedAtMs: 1000,
          updatedAtMs: 5000,
          assetUpdatedAtMs: 12345,
        },
      });

      assert.ok(ev);
      assert.deepEqual(ev.reasons, ["asset", "activity"]);
      assert.equal(ev.activity?.phase, "updated");
      assert.equal(ev.activity?.assetUpdatedAtMs, 12345);
    });
  });

  describe("API IDE scoping & activity hydration", () => {
    it("forwards ide param on fetchMockups and fetchMockupChat and hydrates activity", async () => {
      const requestedUrls: string[] = [];
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.startsWith("/api/mockups/chat")) {
          return new Response(
            JSON.stringify({
              ok: true,
              messages: [],
              unreadCount: 0,
              activePrompt: null,
              availableTargets: [],
              activity: {
                mockupId: "m1",
                slug: "hero",
                phase: "thinking",
                active: true,
                agentId: "ux-designer",
                agentLabel: "UX Designer",
                headline: "Reviewing layout feedback",
                startedAtMs: 1000,
                updatedAtMs: 2000,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            mockups: [
              {
                id: "m1",
                slug: "hero",
                title: "Hero",
                fileName: "mockup.html",
                activity: {
                  mockupId: "m1",
                  slug: "hero",
                  phase: "working",
                  active: true,
                  agentId: "ux-designer",
                  agentLabel: "UX Designer",
                  headline: "Editing mockup.html",
                  startedAtMs: 1000,
                  updatedAtMs: 2500,
                },
              },
            ],
            projects: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const listRes = await webApi.fetchMockups("agent-studio", "m1", "d:/repo", "antigravity");
      assert.equal(listRes.mockups[0]?.activity?.phase, "working");

      const chatRes = await webApi.fetchMockupChat({
        id: "m1",
        project: "agent-studio",
        workspace: "d:/repo",
        ide: "antigravity",
      });
      assert.equal(chatRes.activity?.phase, "thinking");
      assert.ok(requestedUrls[0]?.includes("ide=antigravity"));
      assert.ok(requestedUrls[1]?.includes("ide=antigravity"));
    });

    it("normalizes activity returned by postMockupChat", async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            delivery: "answered_prompt",
            unreadCount: 0,
            activity: {
              mockupId: "m1",
              slug: "hero",
              phase: "resumed",
              active: true,
              agentId: "ux-designer",
              agentLabel: "UX Designer",
              headline: "Reply received · Resuming turn…",
              startedAtMs: 5000,
              updatedAtMs: 5000,
              lastTrigger: "prompt_answered",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch;

      const postRes = await webApi.postMockupChat({
        id: "m1",
        text: "Option A",
        answerPromptId: "prompt-1",
      });
      assert.equal(postRes.ok, true);
      assert.equal(postRes.activity?.phase, "resumed");
      assert.equal(postRes.activity?.lastTrigger, "prompt_answered");
    });
  });

  describe("formatElapsedDuration", () => {
    it("formats elapsed milliseconds into m:ss safely", () => {
      assert.equal(webMockupChat.formatElapsedDuration(0), "0:00");
      assert.equal(webMockupChat.formatElapsedDuration(-500), "0:00");
      assert.equal(webMockupChat.formatElapsedDuration(9_400), "0:09");
      assert.equal(webMockupChat.formatElapsedDuration(65_000), "1:05");
      assert.equal(webMockupChat.formatElapsedDuration(605_000), "10:05");
    });
  });

  describe("mergeScopedTargets", () => {
    it("merges live snapshot.agents status and action into existing availableTargets entries", () => {
      const merged = webMockupChat.mergeScopedTargets({
        availableTargets: [
          {
            agentId: "ux-designer",
            agentLabel: "UX Designer",
            sessionId: "sess-1",
            ide: "antigravity",
            status: "IDLE",
            source: "chat_history",
          },
        ],
        sessions: [
          {
            sessionId: "sess-1",
            ide: "antigravity",
            workspacePath: "d:/Work/Personal/AgentVisualizer",
            status: "WORKING",
          },
        ],
        snapshot: {
          sessionId: "sess-1",
          ide: "antigravity",
          workspacePath: "d:/Work/Personal/AgentVisualizer",
          updatedAt: "2026-12-05T21:00:00.000Z",
          status: "WORKING",
          agents: [
            {
              id: "ux-designer",
              label: "UX Designer",
              ide: "antigravity",
              status: "WORKING",
              activeTool: "edit_file",
              toolCalls: 3,
              messagesSent: 1,
              messagesReceived: 1,
            },
          ],
          edges: [],
          events: [],
          counters: {
            totalEvents: 5,
            toolCalls: 3,
            messages: 2,
            boardMutations: 0,
            activeAgents: 1,
            completedAgents: 0,
          },
        },
        embedScope: {
          embedMode: true,
          lockedIde: "antigravity",
          lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
        },
      });

      assert.equal(merged.length, 1);
      assert.equal(merged[0]?.agentId, "ux-designer");
      assert.equal(merged[0]?.status, "WORKING");
      assert.equal(merged[0]?.action, "Running edit_file");
    });

    it("filters out other IDEs in embed mode", () => {
      const merged = webMockupChat.mergeScopedTargets({
        availableTargets: [
          {
            agentId: "ux-designer",
            agentLabel: "UX Designer",
            ide: "claude-code",
            status: "WORKING",
          },
          {
            agentId: "frontend-engineer",
            agentLabel: "Frontend Engineer",
            ide: "antigravity",
            status: "IDLE",
          },
        ],
        sessions: [],
        snapshot: null,
        embedScope: {
          embedMode: true,
          lockedIde: "antigravity",
          lockedWorkspace: "",
        },
      });

      assert.deepEqual(
        merged.map((t) => t.agentId),
        ["frontend-engineer"]
      );
    });
  });

  describe("resolveEffectiveActivity & mapActivityToStatusPill", () => {
    const baseSnapshot = (status: "WORKING" | "THINKING" | "DONE", lastEpochMs: number): SessionSnapshot => ({
      sessionId: "sess-1",
      ide: "antigravity",
      updatedAt: new Date(lastEpochMs).toISOString(),
      status,
      agents: [
        {
          id: "ux-designer",
          label: "UX Designer",
          ide: "antigravity",
          status,
          activeTool: status === "WORKING" ? "write_file" : undefined,
          thinkingEpoch: lastEpochMs - 4000,
          lastEpoch: lastEpochMs,
          toolCalls: 2,
          messagesSent: 1,
          messagesReceived: 1,
        },
      ],
      edges: [],
      events: [],
      counters: {
        totalEvents: 2,
        toolCalls: 2,
        messages: 1,
        boardMutations: 0,
        activeAgents: status === "DONE" ? 0 : 1,
        completedAgents: status === "DONE" ? 1 : 0,
      },
    });

    it("prioritizes active pending prompt as waiting", () => {
      const res = webMockupChat.resolveEffectiveActivity(
        {
          mockupId: "m1",
          slug: "hero",
          phase: "working",
          active: true,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          headline: "Working",
          startedAtMs: 1000,
          updatedAtMs: 2000,
        },
        baseSnapshot("WORKING", 3000),
        {
          id: "prompt-1",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "question",
          title: "Choose header variant",
          questions: [],
          blockingToolCall: true,
          status: "pending",
        },
        "ux-designer",
        5000
      );

      assert.equal(res?.phase, "waiting");
      assert.equal(res?.active, false);
      const pill = webMockupChat.mapActivityToStatusPill(res, "live", "ux-designer", 5000);
      assert.equal(pill.cls, "is-waiting");
      assert.equal(pill.label, "Waiting for your reply");
    });

    it("promotes queued/older serverActivity when live snapshot agent is newer and WORKING/THINKING", () => {
      const res = webMockupChat.resolveEffectiveActivity(
        {
          mockupId: "m1",
          slug: "hero",
          phase: "completed",
          active: false,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          sessionId: "sess-1",
          headline: "Finished previous turn",
          startedAtMs: 1000,
          updatedAtMs: 2000,
        },
        baseSnapshot("WORKING", 10_000),
        null,
        "ux-designer",
        15_000
      );

      assert.equal(res?.phase, "working");
      assert.equal(res?.active, true);
      assert.equal(res?.headline, "Running write_file");
    });

    it("does NOT revert newer server completed state when snapshot WORKING is older", () => {
      const res = webMockupChat.resolveEffectiveActivity(
        {
          mockupId: "m1",
          slug: "hero",
          phase: "completed",
          active: false,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          sessionId: "sess-1",
          headline: "Finished turn",
          startedAtMs: 1000,
          updatedAtMs: 20_000,
        },
        baseSnapshot("WORKING", 10_000),
        null,
        "ux-designer",
        25_000
      );

      assert.equal(res?.phase, "completed");
      assert.equal(res?.active, false);
    });

    it("maps all activity phases to expected status pill classes and labels", () => {
      const makeAct = (phase: MockupAgentActivity["phase"], active: boolean): MockupAgentActivity => ({
        mockupId: "m1",
        slug: "hero",
        phase,
        active,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        headline: "Headline",
        startedAtMs: 10_000,
        updatedAtMs: 15_000,
      });

      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("resumed", true), "live", "ux-designer", 14_000),
        {
          cls: "is-working",
          prefix: "@ux-designer resuming · ",
          elapsed: "0:04",
          label: "@ux-designer resuming · 0:04",
        }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("thinking", true), "live", "ux-designer", 22_000),
        {
          cls: "is-working",
          prefix: "@ux-designer thinking · ",
          elapsed: "0:12",
          label: "@ux-designer thinking · 0:12",
        }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("working", true), "live", "ux-designer", 75_000),
        {
          cls: "is-working",
          prefix: "@ux-designer working · ",
          elapsed: "1:05",
          label: "@ux-designer working · 1:05",
        }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("updated", false), "live", "ux-designer"),
        { cls: "is-updated", label: "Updated · Ready for review" }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("completed", false), "live", "ux-designer"),
        { cls: "is-updated", label: "Finished turn" }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("blocked", false), "live", "ux-designer"),
        { cls: "is-blocked", label: "Needs attention" }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("stale", false), "live", "ux-designer"),
        { cls: "is-stale", label: "No recent activity" }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("queued", false), "live", "ux-designer"),
        { cls: "is-queued", label: "Queued for next turn" }
      );
      assert.deepEqual(
        webMockupChat.mapActivityToStatusPill(makeAct("working", true), "offline", "ux-designer"),
        { cls: "is-offline", label: "Offline · saves to FEEDBACK.md" }
      );
    });
  });

  describe("isIdeAllowedInEmbed (BUG-42)", () => {
    it("allows mcp and omitted ide in embed mode while rejecting mismatched concrete host IDEs", () => {
      assert.equal(webMockupChat.isIdeAllowedInEmbed("mcp", "antigravity"), true);
      assert.equal(webMockupChat.isIdeAllowedInEmbed(undefined, "antigravity"), true);
      assert.equal(webMockupChat.isIdeAllowedInEmbed(null, "claude-code"), true);
      assert.equal(webMockupChat.isIdeAllowedInEmbed("antigravity", "antigravity"), true);
      assert.equal(webMockupChat.isIdeAllowedInEmbed("claude-code", "antigravity"), false);
      assert.equal(webMockupChat.isIdeAllowedInEmbed("copilot-vscode", "antigravity"), false);
      assert.equal(webMockupChat.isIdeAllowedInEmbed("claude-code", "all"), true);
      assert.equal(webMockupChat.isIdeAllowedInEmbed("claude-code", null), true);
    });

    it("retains mcp targets alongside matching concrete host IDE targets in mergeScopedTargets", () => {
      const merged = webMockupChat.mergeScopedTargets({
        availableTargets: [
          { agentId: "ux-designer", agentLabel: "UX Designer", ide: "mcp" },
          { agentId: "architect", agentLabel: "Architect", ide: "claude-code" },
          { agentId: "frontend-engineer", agentLabel: "Frontend", ide: "antigravity" },
        ],
        sessions: [],
        snapshot: null,
        embedScope: {
          embedMode: true,
          lockedIde: "antigravity",
          lockedWorkspace: "",
        },
      });
      assert.deepEqual(
        merged.map((t) => t.agentId),
        ["ux-designer", "frontend-engineer"]
      );
    });

    it("updates existing chat_history sessionId to live snapshot sessionId when merging live status", () => {
      const merged = webMockupChat.mergeScopedTargets({
        availableTargets: [
          {
            agentId: "ux-designer",
            agentLabel: "UX Designer",
            sessionId: "stale-old-sess",
            ide: "antigravity",
            status: "DONE",
            source: "chat_history",
          },
        ],
        sessions: [
          {
            sessionId: "live-new-sess",
            ide: "antigravity",
            workspacePath: "d:/Work/Personal/AgentVisualizer",
            status: "WORKING",
          },
        ],
        snapshot: {
          sessionId: "live-new-sess",
          ide: "antigravity",
          workspacePath: "d:/Work/Personal/AgentVisualizer",
          updatedAt: "2026-12-05T21:55:00.000Z",
          status: "WORKING",
          agents: [
            {
              id: "ux-designer",
              label: "UX Designer",
              ide: "antigravity",
              status: "WORKING",
              activeTool: "write_file",
              toolCalls: 1,
              messagesSent: 0,
              messagesReceived: 0,
            },
          ],
          edges: [],
          events: [],
          counters: {
            totalEvents: 1,
            toolCalls: 1,
            messages: 0,
            boardMutations: 0,
            activeAgents: 1,
            completedAgents: 0,
          },
        },
        embedScope: {
          embedMode: true,
          lockedIde: "antigravity",
          lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
        },
      });

      assert.equal(merged.length, 1);
      assert.equal(merged[0]?.sessionId, "live-new-sess");
      assert.equal(merged[0]?.status, "WORKING");
      assert.equal(merged[0]?.action, "Running write_file");
    });
  });

  describe("isPromptAllowedInEmbed & serverActivePrompt embed filtering (BUG-43)", () => {
    const makePrompt = (ide?: IdeSource, workspacePath?: string): PendingHumanPrompt => ({
      id: `p-${ide ?? "none"}`,
      agentId: "ux-designer",
      agentLabel: "UX Designer",
      kind: "question",
      title: "Review layout",
      questions: [],
      blockingToolCall: true,
      status: "pending",
      ...(ide ? { ide } : {}),
      ...(workspacePath ? { workspacePath } : {}),
    });

    it("allows matching host IDE, mcp, and omitted ide while rejecting mismatched concrete IDE or workspace", () => {
      const embedScope: EmbedScope = {
        embedMode: true,
        lockedIde: "antigravity",
        lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
      };

      assert.equal(webMockupChat.isPromptAllowedInEmbed(makePrompt("antigravity"), embedScope), true);
      assert.equal(webMockupChat.isPromptAllowedInEmbed(makePrompt("mcp"), embedScope), true);
      assert.equal(webMockupChat.isPromptAllowedInEmbed(makePrompt(undefined), embedScope), true);
      assert.equal(webMockupChat.isPromptAllowedInEmbed(makePrompt("claude-code"), embedScope), false);
      assert.equal(
        webMockupChat.isPromptAllowedInEmbed(makePrompt("antigravity", "d:/OtherRepo"), embedScope),
        false
      );
    });

    it("filters out mismatched concrete IDE serverActivePrompt in MockupSessionChat embed=1 mode", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;

      const createFakeEl = (): Record<string, unknown> => ({
        innerHTML: "",
        textContent: "",
        value: "",
        hidden: false,
        disabled: false,
        open: false,
        scrollHeight: 100,
        scrollTop: 0,
        clientHeight: 100,
        dataset: {},
        style: { removeProperty() {} },
        classList: { toggle() {}, add() {}, remove() {} },
        addEventListener() {},
        setAttribute() {},
        getAttribute: () => null,
        contains: () => false,
        closest: () => null,
        matches: () => false,
        focus() {},
        scrollTo() {},
        scrollIntoView() {},
        appendChild() {},
        remove() {},
        close() {},
        querySelector: () => createFakeEl(),
        querySelectorAll: () => [],
      });

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: () => createFakeEl(),
      };

      try {
        const chat = new webMockupChat.MockupSessionChat(createFakeEl(), {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({ canSendMessage: true, isMcpApp: false, isEmbed: true }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/Work/Personal/AgentVisualizer",
          embedScope: {
            embedMode: true,
            lockedIde: "antigravity",
            lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
          },
          connection: "live",
          snapshot: null,
          sessions: [],
        });

        await chat.setActiveMockup(
          {
            id: "m1",
            slug: "hero",
            title: "Hero",
            fileName: "mockup.html",
            active_prompt: makePrompt("claude-code"),
          },
          { skipFetch: true }
        );
        assert.equal(chat.getUnreadOrPendingCount(), 0);

        await chat.setActiveMockup(
          {
            id: "m2",
            slug: "hero2",
            title: "Hero 2",
            fileName: "mockup.html",
            active_prompt: makePrompt("mcp"),
          },
          { skipFetch: true }
        );
        assert.equal(chat.getUnreadOrPendingCount(), 1);
        chat.dispose();
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });
  });

  describe("getCompletedWorkingCardCopy", () => {
    const baseCompleted = (
      phase: "completed" | "updated",
      headline: string
    ): MockupAgentActivity => ({
      mockupId: "m1",
      slug: "hero",
      phase,
      active: false,
      agentId: "ux-designer",
      agentLabel: "UX Designer",
      headline,
      startedAtMs: 1000,
      updatedAtMs: 5000,
    });

    it("suppresses duplicate Finished turn subline", () => {
      assert.deepEqual(
        webMockupChat.getCompletedWorkingCardCopy(baseCompleted("completed", "Finished turn")),
        { title: "Finished turn", headline: null }
      );
      assert.deepEqual(
        webMockupChat.getCompletedWorkingCardCopy(baseCompleted("completed", "✓ Finished turn")),
        { title: "Finished turn", headline: null }
      );
    });

    it("promotes Updated mockup headline into cleanTitle on completed phase", () => {
      assert.deepEqual(
        webMockupChat.getCompletedWorkingCardCopy(
          baseCompleted("completed", "Updated mockup · Ready for review")
        ),
        { title: "Updated mockup · Ready for review", headline: null }
      );
      assert.deepEqual(
        webMockupChat.getCompletedWorkingCardCopy(
          baseCompleted("completed", "Updated mockup hero.html")
        ),
        { title: "Updated mockup · Ready for review", headline: "Updated mockup hero.html" }
      );
    });

    it("keeps distinct custom headline on completed phase and deduplicates updated phase", () => {
      assert.deepEqual(
        webMockupChat.getCompletedWorkingCardCopy(
          baseCompleted("completed", "Applied responsive grid polish")
        ),
        { title: "Finished turn", headline: "Applied responsive grid polish" }
      );
      assert.deepEqual(
        webMockupChat.getCompletedWorkingCardCopy(
          baseCompleted("updated", "Updated mockup preview · Ready for review")
        ),
        { title: "Updated mockup preview · Ready for review", headline: null }
      );
    });
  });

  describe("Smart Hybrid Send optimistic resumed helpers", () => {
    const queuedActivity: MockupAgentActivity = {
      mockupId: "m1",
      slug: "hero",
      phase: "queued",
      active: false,
      agentId: "ux-designer",
      agentLabel: "UX Designer",
      headline: "Queued in FEEDBACK.md",
      startedAtMs: 10_000,
      updatedAtMs: 10_000,
    };

    it("prefers optimistic resumed over server queued when host bridge delivered the message", () => {
      const next = webMockupChat.resolvePostSendActivity({
        serverActivity: queuedActivity,
        delivery: "queued",
        hostDelivered: true,
        mockupId: "m1",
        slug: "hero",
        agentId: "ux-designer",
        sessionId: "sess-1",
        ide: "antigravity",
        nowMs: 12_000,
      });

      assert.ok(next);
      assert.equal(next.phase, "resumed");
      assert.equal(next.active, true);
      assert.equal(next.lastTrigger, "human_message");
      assert.equal(next.headline, "Sent to @ux-designer · Waiting for turn…");
    });

    it("keeps server active working state if server already transitioned past queued", () => {
      const working: MockupAgentActivity = {
        ...queuedActivity,
        phase: "working",
        active: true,
        headline: "Editing mockup.html",
      };
      const next = webMockupChat.resolvePostSendActivity({
        serverActivity: working,
        delivery: "queued",
        hostDelivered: true,
        mockupId: "m1",
        slug: "hero",
        agentId: "ux-designer",
        nowMs: 12_000,
      });

      assert.equal(next?.phase, "working");
    });

    it("preserves optimistic resumed across refreshChatFromServer grace window when server returns queued or null", () => {
      const optimistic = webMockupChat.resolvePostSendActivity({
        serverActivity: queuedActivity,
        delivery: "queued",
        hostDelivered: true,
        mockupId: "m1",
        slug: "hero",
        agentId: "ux-designer",
        nowMs: 20_000,
      });

      assert.equal(
        webMockupChat.shouldKeepOptimisticResumed(optimistic, queuedActivity, 21_500),
        true
      );
      assert.equal(
        webMockupChat.shouldKeepOptimisticResumed(optimistic, null, 21_500),
        true
      );
      assert.equal(
        webMockupChat.shouldKeepOptimisticResumed(optimistic, queuedActivity, 23_500),
        false
      );
      assert.equal(
        webMockupChat.shouldKeepOptimisticResumed(
          optimistic,
          { ...queuedActivity, phase: "working", active: true },
          21_000
        ),
        false
      );
    });
  });

  describe("MockupSessionChat elapsedTimer cleanup", () => {
    it("clears active elapsed interval on completion, offline transition, mockup switch, and dispose", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;

      let nextIntervalId = 1;
      const activeIntervals = new Set<number>();
      const clearedIntervals: number[] = [];

      const createFakeEl = (): Record<string, unknown> => {
        const el: Record<string, unknown> = {
          innerHTML: "",
          textContent: "",
          value: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 100,
          scrollTop: 0,
          clientHeight: 100,
          dataset: {},
          style: { removeProperty() {} },
          classList: {
            toggle() {},
            add() {},
            remove() {},
          },
          addEventListener() {},
          setAttribute() {},
          getAttribute() {
            return null;
          },
          contains() {
            return false;
          },
          closest() {
            return null;
          },
          matches() {
            return false;
          },
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector: () => createFakeEl(),
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => {
          const id = nextIntervalId++;
          activeIntervals.add(id);
          return id;
        },
        clearInterval: (id: number) => {
          activeIntervals.delete(id);
          clearedIntervals.push(id);
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: () => createFakeEl(),
      };

      try {
        const host = createFakeEl();
        const chat = new webMockupChat.MockupSessionChat(host, {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({
            canSendMessage: true,
            isMcpApp: false,
            isEmbed: false,
          }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
          connection: "live",
          snapshot: null,
          sessions: [],
        });

        const workingAct: MockupAgentActivity = {
          mockupId: "m1",
          slug: "hero",
          phase: "working",
          active: true,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          headline: "Working",
          startedAtMs: Date.now() - 2000,
          updatedAtMs: Date.now(),
        };

        await chat.setActiveMockup(
          { id: "m1", slug: "hero", title: "Hero", fileName: "mockup.html", activity: workingAct },
          { skipFetch: true }
        );
        assert.equal(activeIntervals.size, 1);

        // Transitioning to offline clears timer
        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
          connection: "offline",
          snapshot: null,
          sessions: [],
        });
        assert.equal(activeIntervals.size, 0);

        // Back online restarts timer, then completion clears it
        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
          connection: "live",
          snapshot: null,
          sessions: [],
        });
        assert.equal(activeIntervals.size, 1);

        chat.setLiveActivity({
          ...workingAct,
          phase: "completed",
          active: false,
          headline: "Finished turn",
        });
        assert.equal(activeIntervals.size, 0);

        // Active again, then switching active mockup clears timer
        chat.setLiveActivity(workingAct);
        assert.equal(activeIntervals.size, 1);
        await chat.setActiveMockup(
          { id: "m2", slug: "other", title: "Other", fileName: "mockup.html", activity: null },
          { skipFetch: true }
        );
        assert.equal(activeIntervals.size, 0);

        // Active again, then dispose clears timer
        chat.setLiveActivity({ ...workingAct, mockupId: "m2", slug: "other" });
        assert.equal(activeIntervals.size, 1);
        chat.dispose();
        assert.equal(activeIntervals.size, 0);
        assert.equal(clearedIntervals.length >= 4, true);
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });
  });

  describe("S1-116 Frontend & UX Regression Checks", () => {
    it("mergeScopedTargets preserves WORKING live target status and sessionId against idle/done from another sessionId", () => {
      const merged = webMockupChat.mergeScopedTargets({
        availableTargets: [
          {
            agentId: "ux-designer",
            agentLabel: "UX Designer",
            sessionId: "sess-working",
            ide: "antigravity",
            status: "WORKING",
            action: "Editing mockup.html",
            source: "live_session",
          },
        ],
        sessions: [
          {
            sessionId: "sess-idle-other",
            ide: "antigravity",
            workspacePath: "d:/Work/Personal/AgentVisualizer",
            status: "DONE",
          },
        ],
        snapshot: {
          sessionId: "sess-idle-other",
          ide: "antigravity",
          workspacePath: "d:/Work/Personal/AgentVisualizer",
          updatedAt: "2026-12-05T22:00:00.000Z",
          status: "DONE",
          agents: [
            {
              id: "ux-designer",
              label: "UX Designer",
              ide: "antigravity",
              status: "DONE",
              summary: "Old finished turn",
              toolCalls: 1,
              messagesSent: 0,
              messagesReceived: 0,
            },
          ],
          edges: [],
          events: [],
          counters: {
            totalEvents: 1,
            toolCalls: 1,
            messages: 0,
            boardMutations: 0,
            activeAgents: 0,
            completedAgents: 1,
          },
        },
        embedScope: {
          embedMode: true,
          lockedIde: "antigravity",
          lockedWorkspace: "d:/Work/Personal/AgentVisualizer",
        },
      });

      assert.equal(merged.length, 1);
      assert.equal(merged[0]?.sessionId, "sess-working");
      assert.equal(merged[0]?.status, "WORKING");
      assert.equal(merged[0]?.action, "Editing mockup.html");
    });

    it("places .msc-prompts-slot below .msc-messages-list and above .msc-working-slot and preserves Cover scroll across hide/show", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;

      const bySelector = new Map<string, Record<string, unknown>>();
      const makeEl = (tag = "div"): Record<string, unknown> => {
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          placeholder: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 400,
          scrollTop: 360,
          clientHeight: 200,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: {
            toggle() {},
            add() {},
            remove() {},
          },
          addEventListener() {},
          setAttribute() {},
          getAttribute: () => null,
          removeAttribute() {},
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo(opts?: { top?: number }) {
            if (opts && typeof opts.top === "number") el.scrollTop = opts.top;
          },
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl());
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      try {
        const host = makeEl("aside");
        const chat = new webMockupChat.MockupSessionChat(host, {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({
            canSendMessage: true,
            isMcpApp: false,
            isEmbed: false,
          }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        const html = String(host.innerHTML);
        const msgIdx = html.indexOf('data-msc-messages');
        const promptsIdx = html.indexOf('data-msc-prompts-slot');
        const workingIdx = html.indexOf('data-msc-working-slot');
        assert.ok(msgIdx > 0 && promptsIdx > msgIdx && workingIdx > promptsIdx);

        // Verify active serverActivity.agentId takes priority in resolveAutoTarget
        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
          connection: "live",
          snapshot: {
            sessionId: "sess-ux",
            ide: "antigravity",
            workspacePath: "d:/repo",
            updatedAt: "2026-12-05T22:00:00.000Z",
            status: "IDLE",
            agents: [
              {
                id: "ux-designer",
                label: "UX Designer",
                ide: "antigravity",
                status: "IDLE",
                toolCalls: 0,
                messagesSent: 0,
                messagesReceived: 0,
              },
            ],
            edges: [],
            events: [],
            counters: {
              totalEvents: 0,
              toolCalls: 0,
              messages: 0,
              boardMutations: 0,
              activeAgents: 0,
              completedAgents: 0,
            },
          },
          sessions: [],
        });

        await chat.setActiveMockup(
          {
            id: "m1",
            slug: "hero",
            title: "Hero",
            fileName: "mockup.html",
            activity: {
              mockupId: "m1",
              slug: "hero",
              phase: "working",
              active: true,
              agentId: "architect",
              agentLabel: "Architect",
              sessionId: "sess-arch",
              headline: "Updating spec",
              startedAtMs: Date.now() - 1000,
              updatedAtMs: Date.now(),
            },
          },
          { skipFetch: true }
        );
        assert.equal(chat.getBoundSessionId(), "sess-arch");
        assert.match(String(bySelector.get("[data-msc-target-label]")?.textContent), /@architect/);

        // Verify Cover scroll preservation: near-bottom pins to new scrollHeight on show
        const streamEl = bySelector.get("[data-msc-stream]")!;
        streamEl.scrollHeight = 500;
        streamEl.clientHeight = 200;
        streamEl.scrollTop = 280; // distance from bottom = 20 < 72
        chat.setVisible(false);
        streamEl.scrollTop = 0; // browser resets scrollTop when display: none
        streamEl.scrollHeight = 760; // new card arrived while hidden
        chat.setVisible(true);
        assert.equal(streamEl.scrollTop, 760);

        // When scrolled up (not near bottom), restores exact saved scrollTop
        streamEl.scrollHeight = 760;
        streamEl.clientHeight = 200;
        streamEl.scrollTop = 120; // distance from bottom = 440 >= 72
        chat.setVisible(false);
        streamEl.scrollTop = 0;
        chat.setVisible(true);
        assert.equal(streamEl.scrollTop, 120);

        chat.dispose();
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });

    it("keeps Cover Chat working dot + SR text visible alongside unread queued notes and clears stale active_prompt on SSE transition", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;
      const origFetch = globalThis.fetch;

      const bySelector = new Map<string, Record<string, unknown>>();
      const makeEl = (tag = "div"): Record<string, unknown> => {
        const classSet = new Set<string>();
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          placeholder: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 100,
          scrollTop: 0,
          clientHeight: 100,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: {
            toggle(cls: string, force?: boolean) {
              if (force === undefined) {
                if (classSet.has(cls)) classSet.delete(cls);
                else classSet.add(cls);
              } else if (force) {
                classSet.add(cls);
              } else {
                classSet.delete(cls);
              }
            },
            add(cls: string) {
              classSet.add(cls);
            },
            remove(cls: string) {
              classSet.delete(cls);
            },
            contains(cls: string) {
              return classSet.has(cls);
            },
          },
          addEventListener() {},
          setAttribute() {},
          getAttribute: () => null,
          removeAttribute() {},
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl());
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: true }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      const workingAct: MockupAgentActivity = {
        mockupId: "m1",
        slug: "hero",
        phase: "working",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        headline: "Updating layout",
        startedAtMs: Date.now() - 2000,
        updatedAtMs: Date.now(),
        unreadCount: 2,
      };
      const pendingPrompt: PendingHumanPrompt = {
        id: "pr-1",
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        kind: "question",
        title: "Pick spacing",
        questions: [],
        blockingToolCall: true,
        status: "pending",
        ide: "antigravity",
        mockupId: "m1",
        mockupSlug: "hero",
      };

      let promptResolvedOnServer = false;
      globalThis.fetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.includes("/api/mockups/chat")) {
          return new Response(
            JSON.stringify({
              ok: true,
              messages: [],
              unreadCount: 2,
              activePrompt: promptResolvedOnServer ? null : pendingPrompt,
              availableTargets: [],
              activity: promptResolvedOnServer
                ? workingAct
                : { ...workingAct, phase: "waiting", active: false },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            mockups: [
              {
                id: "m1",
                slug: "hero",
                title: "Hero",
                fileName: "mockup.html",
                unread_count: 2,
                active_prompt: promptResolvedOnServer ? null : pendingPrompt,
                activity: promptResolvedOnServer
                  ? workingAct
                  : {
                      ...workingAct,
                      phase: "waiting",
                      active: false,
                    },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      try {
        const root = makeEl("div");
        const view = new webMockupsView.MockupsView(root);
        view.setEmbedScope({
          embedMode: false,
          lockedIde: null,
          lockedWorkspace: "",
        });
        await view.load("agent-studio", "m1", "d:/repo");
        await new Promise((r) => setTimeout(r, 0));

        // Ensure Cover template includes data-msc-working-sr inside #mk-tab-chat
        assert.ok(String(root.innerHTML).includes('data-msc-working-sr'));

        // Initially has pendingPrompt -> dot hidden, urgent badge says "pending replies"
        const workingDot = bySelector.get("[data-msc-working-dot]")!;
        const workingSr = bySelector.get("[data-msc-working-sr]")!;
        const unreadSr = bySelector.get("[data-msc-unread-sr]")!;
        assert.equal(workingDot.hidden, true);
        assert.equal(workingSr.hidden, true);
        assert.match(String(unreadSr.textContent), /pending replies/);

        // Authoritative server resolution + SSE transition -> refreshes active_prompt=null from server, shows working dot + "Agent working" SR even with unreadCount=2, and badge SR says "unread notes"
        promptResolvedOnServer = true;
        view.handleMockupSseEvent({
          type: "mockup_update",
          ts: "2026-12-05T22:01:00.000Z",
          mockupId: "m1",
          slug: "hero",
          projectId: "agent-studio",
          reasons: ["activity", "prompt"],
          unreadCount: 2,
          activity: workingAct,
        });
        await new Promise((r) => setTimeout(r, 0));

        assert.equal(workingDot.hidden, false);
        assert.equal(workingSr.hidden, false);
        assert.match(String(workingSr.textContent), /Agent working/);
        assert.match(String(unreadSr.textContent), /unread notes/);

        view.dispose();
      } finally {
        globalThis.fetch = origFetch;
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });
  });

  describe("S1-115 Stub-First Live Mockup Drafting & Incremental Preview", () => {
    it("normalizes is_stub on MockupEntry and MockupSseEvent", () => {
      const stubEntry = webApi.normalizeMockupEntry({
        id: "docs/mockups/new-flow/mockup.html",
        title: "New Flow",
        is_stub: true,
      });
      assert.equal(stubEntry?.is_stub, true);

      const normalEntry = webApi.normalizeMockupEntry({
        id: "docs/mockups/old-flow/mockup.html",
        title: "Old Flow",
      });
      assert.equal(normalEntry?.is_stub, false);

      const sseStub = webApi.normalizeMockupSseEvent({
        type: "mockup_update",
        ts: "2026-12-05T22:10:00.000Z",
        mockupId: "m-new",
        reasons: ["list", "activity"],
        is_stub: 1,
      });
      assert.equal(sseStub?.is_stub, true);

      const sseNoFlag = webApi.normalizeMockupSseEvent({
        type: "mockup_update",
        ts: "2026-12-05T22:10:01.000Z",
        mockupId: "m-new",
        reasons: ["chat"],
      });
      assert.equal(sseNoFlag?.is_stub, undefined);
    });

    it("resolveNewDraftNotification handles empty gallery, active mockup, same mockup, and non-stub files", () => {
      const stub: MockupEntry = {
        id: "m-stub",
        title: "Checkout Flow",
        fileName: "mockup.html",
        is_stub: true,
        mtimeMs: 2000,
      };
      const existing: MockupEntry = {
        id: "m1",
        title: "Dashboard",
        fileName: "mockup.html",
        is_stub: false,
        mtimeMs: 1000,
      };
      const normalNew: MockupEntry = {
        id: "m-normal",
        title: "Static Page",
        fileName: "mockup.html",
        is_stub: false,
        mtimeMs: 3000,
      };

      // Empty gallery -> autoSelectId
      assert.deepEqual(
        webMockupsView.resolveNewDraftNotification(new Set(), [stub], null),
        { autoSelectId: "m-stub", bannerMockup: null }
      );

      // Viewing another mockup -> bannerMockup, never steals selection
      const bannerRes = webMockupsView.resolveNewDraftNotification(
        new Set(["m1"]),
        [existing, stub],
        "m1"
      );
      assert.equal(bannerRes.autoSelectId, null);
      assert.equal(bannerRes.bannerMockup?.id, "m-stub");

      // Already viewing same mockup -> null/null
      assert.deepEqual(
        webMockupsView.resolveNewDraftNotification(new Set(), [stub], "m-stub"),
        { autoSelectId: null, bannerMockup: null }
      );

      // Non-stub normal file -> null/null
      assert.deepEqual(
        webMockupsView.resolveNewDraftNotification(new Set(["m1"]), [existing, normalNew], "m1"),
        { autoSelectId: null, bannerMockup: null }
      );
    });

    it("shouldAutoReloadAsset blocks reload during pinMode or manual mode", () => {
      assert.equal(
        webMockupsView.shouldAutoReloadAsset({
          autoReload: true,
          pinMode: true,
          isSameMockup: true,
        }),
        false
      );
      assert.equal(
        webMockupsView.shouldAutoReloadAsset({
          autoReload: false,
          pinMode: false,
          isSameMockup: true,
        }),
        false
      );
      assert.equal(
        webMockupsView.shouldAutoReloadAsset({
          autoReload: true,
          pinMode: false,
          isSameMockup: false,
        }),
        false
      );
      assert.equal(
        webMockupsView.shouldAutoReloadAsset({
          autoReload: true,
          pinMode: false,
          isSameMockup: true,
        }),
        true
      );
    });

    it("MockupSessionChat renders stub drafting fallback and clears cleanly when isStub flips false", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;

      const bySelector = new Map<string, Record<string, unknown>>();
      const makeEl = (tag = "div"): Record<string, unknown> => {
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          placeholder: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 200,
          scrollTop: 0,
          clientHeight: 200,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: { toggle() {}, add() {}, remove() {} },
          addEventListener() {},
          setAttribute() {},
          getAttribute: () => null,
          removeAttribute() {},
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl());
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      try {
        const host = makeEl("aside");
        const chat = new webMockupChat.MockupSessionChat(host, {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({
            canSendMessage: true,
            isMcpApp: false,
            isEmbed: false,
          }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        await chat.setActiveMockup(
          {
            id: "m-stub",
            slug: "stub-flow",
            title: "Stub Flow",
            fileName: "mockup.html",
            is_stub: true,
            activity: null,
          },
          { skipFetch: true }
        );

        const workingSlot = bySelector.get("[data-msc-working-slot]")!;
        assert.equal(workingSlot.hidden, false);
        assert.match(String(workingSlot.innerHTML), /Drafting initial mockup…/);
        assert.match(
          String(workingSlot.innerHTML),
          /Updates will stream here live as the mockup is built\./
        );

        // Flip isStub -> false with no server activity clears synthetic card cleanly
        chat.setIsStub(false);
        assert.equal(workingSlot.hidden, true);
        assert.equal(workingSlot.innerHTML, "");

        // Or flips to server "updated" activity seamlessly
        chat.setIsStub(true);
        assert.equal(workingSlot.hidden, false);
        chat.setIsStub(false);
        chat.setLiveActivity({
          mockupId: "m-stub",
          slug: "stub-flow",
          phase: "updated",
          active: false,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          headline: "Updated mockup preview",
          startedAtMs: Date.now() - 2000,
          updatedAtMs: Date.now(),
        });
        assert.equal(workingSlot.hidden, false);
        assert.match(String(workingSlot.innerHTML), /Updated mockup preview/);

        chat.dispose();
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });

    it("BUG-44: MockupSessionChat.refreshChatFromServer preserves isStub when mockup.is_stub is true and clears when false", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;
      const origFetch = globalThis.fetch;

      const bySelector = new Map<string, Record<string, unknown>>();
      const makeEl = (tag = "div"): Record<string, unknown> => {
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          placeholder: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 200,
          scrollTop: 0,
          clientHeight: 200,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: { toggle() {}, add() {}, remove() {} },
          addEventListener() {},
          setAttribute() {},
          getAttribute: () => null,
          removeAttribute() {},
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl());
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      let serverIsStub = true;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            mockup: {
              id: "m-stub-44",
              slug: "stub-44",
              title: "Stub 44",
              fileName: "mockup.html",
              is_stub: serverIsStub,
            },
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch;

      try {
        const host = makeEl("aside");
        const chat = new webMockupChat.MockupSessionChat(host, {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({
            canSendMessage: true,
            isMcpApp: false,
            isEmbed: false,
          }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        await chat.setActiveMockup(
          {
            id: "m-stub-44",
            slug: "stub-44",
            title: "Stub 44",
            fileName: "mockup.html",
            is_stub: true,
            activity: null,
          },
          { skipFetch: true }
        );

        const workingSlot = bySelector.get("[data-msc-working-slot]")!;
        assert.equal(workingSlot.hidden, false);
        assert.match(String(workingSlot.innerHTML), /Drafting initial mockup…/);

        // Server /api/mockups/chat returns mockup.is_stub: true -> preserves stub fallback
        serverIsStub = true;
        await chat.refreshChatFromServer();
        assert.equal(workingSlot.hidden, false);
        assert.match(String(workingSlot.innerHTML), /Drafting initial mockup…/);

        // Server /api/mockups/chat returns mockup.is_stub: false -> clears synthetic stub fallback
        serverIsStub = false;
        await chat.refreshChatFromServer();
        assert.equal(workingSlot.hidden, true);
        assert.equal(workingSlot.innerHTML, "");

        chat.dispose();
      } finally {
        globalThis.fetch = origFetch;
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });

    it("MockupsView renders Drafting badge, shows non-disruptive jump banner for new stub, and debounces asset reload while preserving focus", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;
      const origFetch = globalThis.fetch;

      const bySelector = new Map<string, Record<string, unknown>>();
      const listeners = new Map<string, Array<(ev?: unknown) => void>>();
      const timeouts = new Map<number, { fn: () => void; ms: number }>();
      let nextTimerId = 1;

      const makeEl = (tag = "div", selKey?: string): Record<string, unknown> => {
        const classSet = new Set<string>();
        const attrs = new Map<string, string>();
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          id: selKey === "#mscComposerInput" ? "mscComposerInput" : "",
          innerHTML: "",
          textContent: "",
          value: "",
          placeholder: "",
          src: "",
          hidden: false,
          disabled: false,
          open: false,
          isConnected: true,
          scrollHeight: 300,
          scrollTop: 140,
          clientHeight: 150,
          selectionStart: 4,
          selectionEnd: 4,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: {
            toggle(cls: string, force?: boolean) {
              if (force === undefined) {
                if (classSet.has(cls)) classSet.delete(cls);
                else classSet.add(cls);
              } else if (force) classSet.add(cls);
              else classSet.delete(cls);
            },
            add(cls: string) {
              classSet.add(cls);
            },
            remove(cls: string) {
              classSet.delete(cls);
            },
            contains(cls: string) {
              return classSet.has(cls);
            },
          },
          addEventListener(type: string, cb: (ev?: unknown) => void) {
            const key = `${selKey ?? tag}:${type}`;
            const arr = listeners.get(key) ?? [];
            arr.push(cb);
            listeners.set(key, arr);
          },
          setAttribute(k: string, v: string) {
            attrs.set(k, v);
          },
          getAttribute: (k: string) => attrs.get(k) ?? null,
          removeAttribute(k: string) {
            attrs.delete(k);
          },
          setSelectionRange(start: number, end: number) {
            el.selectionStart = start;
            el.selectionEnd = end;
          },
          contains: (other: unknown) => other === composerEl && selKey === "#mk-pane-chat",
          closest: () => null,
          matches: () => false,
          focus() {
            mockDocument.activeElement = el;
          },
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl("div", sel));
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      const composerEl = makeEl("textarea", "#mscComposerInput");
      bySelector.set("[data-msc-input]", composerEl);

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn: () => void, ms: number) => {
          const id = nextTimerId++;
          timeouts.set(id, { fn, ms });
          return id;
        },
        clearTimeout: (id: number) => {
          timeouts.delete(id);
        },
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      const mockDocument = {
        activeElement: composerEl as unknown,
        createElement: (tag: string) => makeEl(tag),
      };
      (globalThis as { document?: unknown }).document = mockDocument;

      let listStep = 1;
      globalThis.fetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.includes("/api/mockups/chat")) {
          return new Response(
            JSON.stringify({
              ok: true,
              messages: [],
              unreadCount: 0,
              activePrompt: null,
              availableTargets: [],
              activity: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        const mockups =
          listStep === 1
            ? [
                {
                  id: "m1",
                  slug: "existing",
                  title: "Existing",
                  fileName: "mockup.html",
                  mtimeMs: 1000,
                  is_stub: false,
                },
              ]
            : [
                {
                  id: "m1",
                  slug: "existing",
                  title: "Existing",
                  fileName: "mockup.html",
                  mtimeMs: 1000,
                  is_stub: false,
                },
                {
                  id: "m2",
                  slug: "draft-flow",
                  title: "Draft Flow",
                  fileName: "mockup.html",
                  mtimeMs: 2000,
                  is_stub: true,
                },
              ];
        return new Response(JSON.stringify({ mockups }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      try {
        const root = makeEl("div", "root");
        const view = new webMockupsView.MockupsView(root);
        await view.load("agent-studio", "m1", "d:/repo");

        // Trigger SSE "list" event with a new stub in gallery
        listStep = 2;
        view.handleMockupSseEvent({
          type: "mockup_update",
          ts: "2026-12-05T22:10:00.000Z",
          mockupId: "m2",
          slug: "draft-flow",
          projectId: "agent-studio",
          reasons: ["list"],
          is_stub: true,
        });
        await new Promise((r) => setTimeout(r, 15));

        const sidebarList = bySelector.get("[data-mk-sidebar-list]")!;
        assert.match(String(sidebarList.innerHTML), /mk-drafting-badge/);
        assert.match(String(sidebarList.innerHTML), /Drafting/);

        const bannerEl = bySelector.get("[data-mk-stub-banner]")!;
        const bannerTextEl = bySelector.get("[data-mk-stub-banner-text]")!;
        assert.equal(bannerEl.hidden, false);
        assert.match(String(bannerTextEl.textContent), /New draft 'Draft Flow' started/);

        // Debounced asset reload on m1 preserves composer focus & chat scrollTop
        const iframeEl = bySelector.get(".mockup-frame")!;
        const initialSrc = String(iframeEl.src);
        const streamEl = bySelector.get("[data-msc-stream]")!;
        streamEl.scrollTop = 140;
        mockDocument.activeElement = composerEl;

        view.handleMockupSseEvent({
          type: "mockup_update",
          ts: "2026-12-05T22:10:01.000Z",
          mockupId: "m1",
          slug: "existing",
          projectId: "agent-studio",
          reasons: ["asset"],
          assetMtimeMs: 5555,
        });
        // Not reloaded immediately (debounced 180ms)
        assert.equal(String(iframeEl.src), initialSrc);
        const debounceEntry = Array.from(timeouts.entries()).find(([, t]) => t.ms === 180);
        assert.ok(debounceEntry, "Expected 180ms asset debounce timer");
        debounceEntry![1].fn();
        assert.match(String(iframeEl.src), /t=5555/);

        // Simulate iframe stealing focus on load -> restored back to composerEl
        mockDocument.activeElement = iframeEl;
        streamEl.scrollTop = 0;
        for (const cb of listeners.get(".mockup-frame:load") ?? []) {
          cb();
        }
        assert.equal(mockDocument.activeElement, composerEl);
        assert.equal(streamEl.scrollTop, 140);

        // Clicking Jump to draft switches to m2 and hides banner
        for (const cb of listeners.get("[data-mk-stub-jump]:click") ?? []) {
          cb();
        }
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(bannerEl.hidden, true);
        assert.match(String(bySelector.get("[data-mockup-rev-label]")?.textContent), /Drafting live…/);

        view.dispose();
      } finally {
        globalThis.fetch = origFetch;
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });
  });

  describe("BUG-68 & S1-189 Single-Prompt Dedupe, Concurrent Working Card & Dispatcher Pill", () => {
    it("normalizes activeTool, thinkingPreview, currentStep, stepProgress, dispatcher, controls SSE, and supersededBy", () => {
      const act = webApi.normalizeMockupAgentActivity({
        mockupId: "m1",
        slug: "hero",
        phase: "thinking",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        headline: "Refining hero grid",
        startedAtMs: 1000,
        updatedAtMs: 2000,
        activeTool: "edit_file",
        thinkingPreview: "Balancing Fold 7 open split padding",
        currentStep: "Update CSS tokens",
        stepProgress: {
          done: 2,
          total: 4,
          activeLabel: "Update CSS tokens",
          items: [
            { label: "Inspect layout", status: "done" },
            { label: "Update CSS tokens", status: "in_progress" },
          ],
        },
        dispatcher: {
          state: "watching",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup Dispatcher",
          watchId: "watch-1",
          ide: "antigravity",
          updatedAtMs: 1900,
          headline: "Watching for feedback",
        },
      });
      assert.ok(act);
      assert.equal(act.activeTool, "edit_file");
      assert.equal(act.thinkingPreview, "Balancing Fold 7 open split padding");
      assert.equal(act.currentStep, "Update CSS tokens");
      assert.equal(act.stepProgress?.done, 2);
      assert.equal(act.stepProgress?.total, 4);
      assert.equal(act.stepProgress?.items?.length, 2);
      assert.equal(act.dispatcher?.state, "watching");
      assert.equal(act.dispatcher?.agentId, "mockup-dispatcher");

      const sse = webApi.normalizeMockupSseEvent({
        type: "mockup_update",
        ts: "2026-12-28T06:00:00.000Z",
        mockupId: "m1",
        slug: "hero",
        reasons: ["controls"],
        controlsMtimeMs: 987654,
      });
      assert.ok(sse);
      assert.deepEqual(sse.reasons, ["controls"]);
      assert.equal(sse.controlsMtimeMs, 987654);

      const normPrompt = (webSnapshot.normalizePendingHumanPrompt as (raw: unknown) => PendingHumanPrompt | null)({
        id: "pb_old",
        agentId: "ux-designer",
        title: "Old prompt",
        status: "canceled",
        cancelReason: "Superseded by newer prompt",
        supersededBy: "pb_new",
      });
      assert.ok(normPrompt);
      assert.equal(normPrompt.cancelReason, "Superseded by newer prompt");
      assert.equal(normPrompt.supersededBy, "pb_new");
    });

    it("dedupes stacked prompts (excludes supersededBy, prefers explicit newest match, mounts <= 1 QuestionCard)", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;

      const bySelector = new Map<string, Record<string, unknown>>();
      const appendedPrompts: unknown[] = [];
      const makeEl = (tag = "div", selKey?: string): Record<string, unknown> => {
        const classSet = new Set<string>();
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 100,
          scrollTop: 0,
          clientHeight: 100,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: {
            toggle(cls: string, force?: boolean) {
              if (force === undefined) {
                if (classSet.has(cls)) classSet.delete(cls);
                else classSet.add(cls);
              } else if (force) classSet.add(cls);
              else classSet.delete(cls);
            },
            add(cls: string) {
              classSet.add(cls);
            },
            remove(cls: string) {
              classSet.delete(cls);
            },
            contains(cls: string) {
              return classSet.has(cls);
            },
          },
          addEventListener() {},
          setAttribute() {},
          getAttribute: () => null,
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild(child: unknown) {
            if (selKey === "[data-msc-prompts-slot]") {
              appendedPrompts.push(child);
            }
          },
          remove() {
            const idx = appendedPrompts.indexOf(el);
            if (idx >= 0) appendedPrompts.splice(idx, 1);
          },
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl("div", sel));
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      try {
        const host = makeEl("div", "host");
        const chat = new webMockupChat.MockupSessionChat(host, {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({ canSendMessage: true, isMcpApp: false, isEmbed: false }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        const superseded: PendingHumanPrompt = {
          id: "pb_superseded",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "approval",
          title: "Superseded prompt",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          supersededBy: "pb_explicit_new",
          mockupId: "m1",
          mockupSlug: "hero",
          ts: "2026-12-28T06:10:00.000Z",
        };
        const heuristicNewer: PendingHumanPrompt = {
          id: "pb_heuristic",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "question",
          title: "Heuristic match for hero",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          ts: "2026-12-28T06:09:00.000Z",
        };
        const explicitOlder: PendingHumanPrompt = {
          id: "pb_explicit_old",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "approval",
          title: "Older explicit",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          mockupId: "m1",
          mockupSlug: "hero",
          ts: "2026-12-28T06:01:00.000Z",
        };
        const explicitNewest: PendingHumanPrompt = {
          id: "pb_explicit_new",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "approval",
          title: "Newest explicit approval",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          mockupId: "m1",
          mockupSlug: "hero",
          ts: "2026-12-28T06:05:00.000Z",
        };

        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
          connection: "live",
          snapshot: {
            sessionId: "s1",
            ide: "antigravity",
            updatedAt: "2026-12-28T06:10:00.000Z",
            status: "WAITING",
            agents: [],
            edges: [],
            events: [],
            pendingPrompts: [superseded, heuristicNewer, explicitOlder, explicitNewest],
            counters: {
              totalEvents: 0,
              toolCalls: 0,
              messages: 0,
              boardMutations: 0,
              activeAgents: 0,
              completedAgents: 0,
            },
          },
          sessions: [],
        });

        await chat.setActiveMockup(
          {
            id: "m1",
            slug: "hero",
            title: "Hero",
            fileName: "mockup.html",
            active_prompt: explicitOlder,
          },
          { skipFetch: true }
        );

        assert.equal(appendedPrompts.length, 1, "Must mount at most 1 QuestionCard");
        const dockTitle = bySelector.get("[data-msc-dock-title]")!;
        assert.match(String(dockTitle.textContent), /@ux-designer/);
        const promptWrap = appendedPrompts[0] as { innerHTML?: string };
        assert.match(String(promptWrap.innerHTML), /Newest explicit approval/);
        assert.doesNotMatch(String(promptWrap.innerHTML), /Superseded prompt/);
        chat.dispose();
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });

    it("renders working card concurrently with open prompt during active thinking/working and renders dispatcher pill", async () => {
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;

      const bySelector = new Map<string, Record<string, unknown>>();
      const makeEl = (tag = "div", selKey?: string): Record<string, unknown> => {
        const classSet = new Set<string>();
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 100,
          scrollTop: 0,
          clientHeight: 100,
          dataset: {},
          className: "",
          style: { removeProperty() {} },
          classList: {
            toggle(cls: string, force?: boolean) {
              if (force === undefined) {
                if (classSet.has(cls)) classSet.delete(cls);
                else classSet.add(cls);
              } else if (force) classSet.add(cls);
              else classSet.delete(cls);
            },
            add(cls: string) {
              classSet.add(cls);
            },
            remove(cls: string) {
              classSet.delete(cls);
            },
            contains(cls: string) {
              return classSet.has(cls);
            },
          },
          addEventListener() {},
          setAttribute() {},
          getAttribute: () => null,
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl("div", sel));
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      try {
        const chat = new webMockupChat.MockupSessionChat(makeEl("div"), {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({ canSendMessage: true, isMcpApp: false, isEmbed: false }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        const openPrompt: PendingHumanPrompt = {
          id: "pb_open",
          agentId: "architect",
          agentLabel: "Architect",
          kind: "question",
          title: "Confirm color token?",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          mockupId: "m1",
          mockupSlug: "hero",
          ts: "2026-12-28T06:00:00.000Z",
        };

        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: {
            embedMode: true,
            lockedIde: "antigravity",
            lockedWorkspace: "d:/repo",
          },
          connection: "live",
          snapshot: {
            sessionId: "s1",
            ide: "antigravity",
            updatedAt: "2026-12-28T06:01:00.000Z",
            status: "WORKING",
            agents: [],
            edges: [],
            events: [],
            pendingPrompts: [openPrompt],
            counters: {
              totalEvents: 0,
              toolCalls: 0,
              messages: 0,
              boardMutations: 0,
              activeAgents: 1,
              completedAgents: 0,
            },
          },
          sessions: [],
        });

        await chat.setActiveMockup(
          {
            id: "m1",
            slug: "hero",
            title: "Hero",
            fileName: "mockup.html",
            activity: {
              mockupId: "m1",
              slug: "hero",
              phase: "thinking",
              active: true,
              agentId: "ux-designer",
              agentLabel: "UX Designer",
              ide: "antigravity",
              headline: "Refining Fold 7 layout",
              startedAtMs: 1000,
              updatedAtMs: 5000,
              activeTool: "edit_file",
              thinkingPreview: "Checking contrast in light mode",
              stepProgress: { done: 1, total: 3, activeLabel: "Update CSS" },
              dispatcher: {
                state: "dispatching",
                agentId: "mockup-dispatcher",
                agentLabel: "Mockup Dispatcher",
                ide: "antigravity",
                updatedAtMs: 4900,
                headline: "Dispatching @ux-designer",
              },
            },
          },
          { skipFetch: true }
        );

        const promptDock = bySelector.get("[data-msc-prompt-dock]")!;
        const workingSlot = bySelector.get("[data-msc-working-slot]")!;
        assert.equal(promptDock.hidden, false, "Prompt dock should remain visible");
        assert.equal(workingSlot.hidden, false, "Working slot should remain visible concurrently");
        const html = String(workingSlot.innerHTML);
        assert.match(html, /msc-working-card/);
        assert.match(html, /edit_file/);
        assert.match(html, /Checking contrast in light mode/);
        assert.match(html, /role="progressbar"/);
        assert.match(html, /1\/3/);
        assert.match(html, /msc-dispatcher-pill/);
        assert.match(html, /Dispatching @ux-designer/);

        // Waiting phase with open prompt + cross-IDE dispatcher (claude-code in antigravity embed):
        // suppresses redundant waiting card AND filters out cross-IDE dispatcher pill
        chat.setLiveActivity({
          mockupId: "m1",
          slug: "hero",
          phase: "waiting",
          active: false,
          agentId: "architect",
          agentLabel: "Architect",
          ide: "antigravity",
          headline: "Waiting",
          startedAtMs: 1000,
          updatedAtMs: 6000,
          dispatcher: {
            state: "watching",
            agentId: "mockup-dispatcher",
            agentLabel: "Mockup Dispatcher",
            ide: "claude-code",
            updatedAtMs: 6000,
            headline: "Watching from another IDE",
          },
        });
        assert.equal(workingSlot.hidden, true, "Redundant waiting card + cross-IDE dispatcher must hide");

        // Same-IDE dispatcher watching while waiting -> shows dispatcher pill ONLY (no waiting card)
        chat.setLiveActivity({
          mockupId: "m1",
          slug: "hero",
          phase: "waiting",
          active: false,
          agentId: "architect",
          agentLabel: "Architect",
          ide: "antigravity",
          headline: "Waiting",
          startedAtMs: 1000,
          updatedAtMs: 7000,
          dispatcher: {
            state: "watching",
            agentId: "mockup-dispatcher",
            agentLabel: "Mockup Dispatcher",
            ide: "antigravity",
            updatedAtMs: 7000,
            headline: "Watching for feedback",
          },
        });
        assert.equal(workingSlot.hidden, false);
        const waitHtml = String(workingSlot.innerHTML);
        assert.match(waitHtml, /Watching for feedback/);
        assert.doesNotMatch(waitHtml, /msc-working-card/);

        chat.dispose();
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });

    it("preserves serverActivePrompt on thinking/working activity, handles promptTsMs===0/equal timestamps, prevents slug collision, filters foreign activity.ide in embed=1, and clamps short-pane dock", async () => {
      // 1. resolveEffectiveActivity: updatedAtMs === promptTsMs & promptTsMs === 0 with concurrent signal
      const promptTs = "2026-12-28T06:30:00.000Z";
      const equalTsRes = webMockupChat.resolveEffectiveActivity(
        {
          mockupId: "m1",
          slug: "hero",
          phase: "working",
          active: true,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          headline: "Editing CSS",
          startedAtMs: 1000,
          updatedAtMs: Date.parse(promptTs),
        },
        null,
        {
          id: "p-eq",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "question",
          title: "Pick variant",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          ts: promptTs,
        },
        "ux-designer",
        Date.parse(promptTs) + 500
      );
      assert.equal(equalTsRes?.phase, "working", "Equal updatedAtMs === promptTsMs must surface concurrent working activity");

      const zeroTsRes = webMockupChat.resolveEffectiveActivity(
        {
          mockupId: "m1",
          slug: "hero",
          phase: "thinking",
          active: true,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          headline: "Refining tokens",
          thinkingPreview: "Checking contrast",
          startedAtMs: 1000,
          updatedAtMs: 2000,
        },
        null,
        {
          id: "p-zero",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "question",
          title: "Pick variant",
          questions: [],
          blockingToolCall: true,
          status: "pending",
        },
        "ux-designer",
        3000
      );
      assert.equal(zeroTsRes?.phase, "thinking", "promptTsMs===0 with concurrent thinking signal must surface");

      // 2. MockupSessionChat harness for prompt preservation, slug non-collision, embed=1 activity.ide, and short-pane dock clamp
      const origWindow = (globalThis as { window?: unknown }).window;
      const origDocument = (globalThis as { document?: unknown }).document;
      const bySelector = new Map<string, Record<string, unknown>>();
      const cssProps = new Map<string, string>();
      const attrsBySel = new Map<string, Map<string, string>>();
      let wrapHeight = 340;
      let workingHeight = 112;

      const makeEl = (tag = "div", selKey?: string): Record<string, unknown> => {
        const classSet = new Set<string>();
        const attrs = new Map<string, string>();
        if (selKey) attrsBySel.set(selKey, attrs);
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          hidden: false,
          disabled: false,
          open: false,
          scrollHeight: 100,
          scrollTop: 0,
          clientHeight: 100,
          dataset: {},
          className: "",
          style: {
            setProperty(k: string, v: string) {
              cssProps.set(k, v);
            },
            removeProperty(k: string) {
              cssProps.delete(k);
            },
          },
          getBoundingClientRect() {
            if (selKey === "[data-msc-stream-wrap]") return { height: wrapHeight };
            if (selKey === "[data-msc-working-slot]") return { height: workingHeight };
            return { height: 240 };
          },
          classList: {
            toggle(cls: string, force?: boolean) {
              if (force === undefined) {
                if (classSet.has(cls)) classSet.delete(cls);
                else classSet.add(cls);
              } else if (force) classSet.add(cls);
              else classSet.delete(cls);
            },
            add(cls: string) {
              classSet.add(cls);
            },
            remove(cls: string) {
              classSet.delete(cls);
            },
            contains(cls: string) {
              return classSet.has(cls);
            },
          },
          addEventListener() {},
          setAttribute(k: string, v: string) {
            attrs.set(k, v);
          },
          getAttribute: (k: string) => attrs.get(k) ?? null,
          contains: () => false,
          closest: () => null,
          matches: () => false,
          focus() {},
          scrollTo() {},
          scrollIntoView() {},
          appendChild() {},
          remove() {},
          close() {},
          querySelector(sel: string) {
            if (!bySelector.has(sel)) bySelector.set(sel, makeEl("div", sel));
            return bySelector.get(sel)!;
          },
          querySelectorAll: () => [],
        };
        return el;
      };

      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as { document?: unknown }).document = {
        activeElement: null,
        createElement: (tag: string) => makeEl(tag),
      };

      try {
        const chat = new webMockupChat.MockupSessionChat(makeEl("div"), {
          onCopyLink: () => {},
          onRequestPinToggle: () => {},
          onTargetSessionChange: () => {},
          onAfterSend: () => {},
          onUnreadCountChange: () => {},
          onAnnounce: () => {},
          getReplyCapabilities: () => ({ canSendMessage: true, isMcpApp: false, isEmbed: true }),
          onReplyToHost: async () => ({ ok: true, mode: "ok", message: "ok" }),
          onCancelPrompt: async () => ({ ok: true, mode: "ok", message: "ok" }),
        });

        const promptForA: PendingHumanPrompt = {
          id: "p-a",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "question",
          title: "Prompt for mockup A",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          mockupId: "docs/mockups/a/hero.html",
          mockupSlug: "hero",
          ts: "2026-12-28T06:30:00.000Z",
        };
        const promptForB: PendingHumanPrompt = {
          id: "p-b",
          agentId: "architect",
          agentLabel: "Architect",
          kind: "question",
          title: "Prompt for mockup B",
          questions: [],
          blockingToolCall: true,
          status: "pending",
          mockupId: "docs/mockups/b/hero.html",
          mockupSlug: "hero",
          ts: "2026-12-28T06:29:00.000Z",
        };

        chat.setScopeAndContext({
          project: "agent-studio",
          workspace: "d:/repo",
          embedScope: {
            embedMode: true,
            lockedIde: "antigravity",
            lockedWorkspace: "d:/repo",
          },
          connection: "live",
          snapshot: {
            sessionId: "s1",
            ide: "antigravity",
            updatedAt: "2026-12-28T06:31:00.000Z",
            status: "WORKING",
            agents: [],
            edges: [],
            events: [],
            pendingPrompts: [promptForA],
            counters: {
              totalEvents: 0,
              toolCalls: 0,
              messages: 0,
              boardMutations: 0,
              activeAgents: 1,
              completedAgents: 0,
            },
          },
          sessions: [],
        });

        // Active mockup B (same slug 'hero', distinct canonical mockupId) must NOT match promptForA
        await chat.setActiveMockup(
          {
            id: "docs/mockups/b/hero.html",
            slug: "hero",
            title: "Hero B",
            fileName: "hero.html",
            active_prompt: promptForB,
            activity: {
              mockupId: "docs/mockups/b/hero.html",
              slug: "hero",
              phase: "working",
              active: true,
              agentId: "ux-designer",
              agentLabel: "UX Designer",
              ide: "claude-code", // Foreign IDE in antigravity embed
              headline: "Foreign IDE work",
              startedAtMs: 1000,
              updatedAtMs: 2000,
            },
          },
          { skipFetch: true }
        );

        assert.equal(chat.hasPendingPrompts(), true);
        const workingSlot = bySelector.get("[data-msc-working-slot]")!;
        assert.equal(workingSlot.hidden, true, "Foreign activity.ide must be filtered out in embed=1");

        // Switch to concurrent same-IDE thinking activity -> serverActivePrompt for B MUST remain open,
        // and short-pane dock clamp (wrapH=340, workingHeight=112) must clamp --prompt-dock-h <= 192px
        chat.setLiveActivity({
          mockupId: "docs/mockups/b/hero.html",
          slug: "hero",
          phase: "thinking",
          active: true,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          ide: "antigravity",
          headline: "Updating hero B",
          startedAtMs: 1000,
          updatedAtMs: 5000,
          stepProgress: { done: 1, total: 3, activeLabel: "Tune spacing" },
          dispatcher: {
            state: "dispatching",
            agentId: "mockup-dispatcher",
            agentLabel: "Mockup Dispatcher",
            targetAgentId: "frontend-engineer",
            ide: "antigravity",
            updatedAtMs: 5000,
            headline: "Dispatching @frontend-engineer",
          },
        });

        assert.equal(chat.hasPendingPrompts(), true, "Concurrent thinking activity must NOT clear serverActivePrompt");
        const promptDock = bySelector.get("[data-msc-prompt-dock]")!;
        assert.equal(promptDock.hidden, false);
        assert.equal(workingSlot.hidden, false);
        const workingHtml = String(workingSlot.innerHTML);
        assert.match(workingHtml, /Dispatching @frontend-engineer/);
        assert.match(workingHtml, /aria-valuetext="1 of 3: Tune spacing"/);

        const dockH = Number.parseInt(String(cssProps.get("--prompt-dock-h") ?? "0"), 10);
        assert.ok(dockH > 0 && dockH <= 192, `Expected clamped short-pane --prompt-dock-h <= 192px, got ${dockH}`);

        // Verify promptForA does NOT collide onto mockup B when promptForB is absent
        await chat.setActiveMockup(
          {
            id: "docs/mockups/b/hero.html",
            slug: "hero",
            title: "Hero B",
            fileName: "hero.html",
            active_prompt: null,
          },
          { skipFetch: true }
        );
        assert.equal(
          chat.hasPendingPrompts(),
          false,
          "Prompt with canonical mockupId 'docs/mockups/a/hero.html' must NOT match 'docs/mockups/b/hero.html' by slug"
        );

        chat.dispose();
      } finally {
        (globalThis as { window?: unknown }).window = origWindow;
        (globalThis as { document?: unknown }).document = origDocument;
      }
    });
  });
});
