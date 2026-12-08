import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type * as AskHumanModule from "../../extension/src/askHumanTool.js";

const REPO_ROOT = path.resolve(process.cwd());
const EXT_ROOT = path.join(REPO_ROOT, "extension");

function createVscodeMock() {
  class MockLanguageModelTextPart {
    public readonly value: string;
    constructor(value: string) {
      this.value = value;
    }
  }

  class MockLanguageModelToolResult {
    public readonly content: unknown[];
    constructor(content: unknown[]) {
      this.content = content;
    }
  }

  class MockDisposable {
    private readonly fn: () => void;
    constructor(fn: () => void) {
      this.fn = fn;
    }
    dispose(): void {
      this.fn();
    }
  }

  return {
    LanguageModelTextPart: MockLanguageModelTextPart,
    LanguageModelToolResult: MockLanguageModelToolResult,
    Disposable: MockDisposable,
  };
}

function loadAskHumanModule(
  vscodeMock: ReturnType<typeof createVscodeMock> = createVscodeMock(),
): typeof AskHumanModule {
  const srcPath = path.join(EXT_ROOT, "src", "askHumanTool.ts");
  const source = fs.readFileSync(srcPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const localRequire = createRequire(srcPath);
  const customRequire = (id: string) => {
    if (id === "vscode") return vscodeMock;
    return localRequire(id);
  };
  const mod = { exports: {} as Partial<typeof AskHumanModule> };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, customRequire);
  return mod.exports as typeof AskHumanModule;
}

function createMockCancellationToken() {
  let cancelled = false;
  const listeners = new Set<() => void>();
  const token = {
    get isCancellationRequested(): boolean {
      return cancelled;
    },
    onCancellationRequested(cb: () => void) {
      listeners.add(cb);
      return {
        dispose() {
          listeners.delete(cb);
        },
      };
    },
  };
  return {
    token: token as unknown as import("vscode").CancellationToken,
    cancel() {
      cancelled = true;
      for (const cb of [...listeners]) cb();
    },
  };
}

function createMockTransport(overrides?: {
  ide?: "antigravity" | "copilot-vscode";
  workspaceRoot?: string;
  projectId?: string;
  localBaseUrl?: string;
}): AskHumanModule.AskHumanServerTransport {
  const localBaseUrl = overrides?.localBaseUrl ?? "http://127.0.0.1:8767";
  return {
    async ensureRunning() {
      return { online: true, localBaseUrl };
    },
    getLocalBaseUrl() {
      return localBaseUrl;
    },
    getAuthHeaders() {
      return { Authorization: "Bearer test-mockup-token" };
    },
    detectHostIde() {
      return overrides?.ide ?? "copilot-vscode";
    },
    getPrimaryWorkspaceRoot() {
      return overrides && "workspaceRoot" in overrides
        ? overrides.workspaceRoot
        : "d:/Work/DemoProject";
    },
    detectWorkspaceProjectId() {
      return overrides && "projectId" in overrides
        ? overrides.projectId
        : "demo-project";
    },
  };
}

function createMockOutput() {
  const lines: string[] = [];
  return {
    output: {
      appendLine(line: string) {
        lines.push(line);
      },
    },
    lines,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function extractResultText(result: { content: unknown[] } | null | undefined): string {
  assert.ok(result && Array.isArray(result.content));
  const first = result.content[0] as { value?: string } | undefined;
  assert.ok(first && typeof first.value === "string");
  return first.value;
}

function parseTrailingJsonBlock(text: string): Record<string, unknown> {
  const match = /```json\s*([\s\S]*?)```/m.exec(text);
  assert.ok(match, `Expected trailing json fence in:\n${text}`);
  return JSON.parse(match[1]!) as Record<string, unknown>;
}

describe("Extension ask_human mockup chat binding & autoConsumeQueued (S1-114)", () => {
  it("declares mockupId and autoConsumeQueued on agent_studio_ask_human in extension/package.json", () => {
    const pkgPath = path.join(EXT_ROOT, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      contributes?: {
        languageModelTools?: Array<{
          name?: string;
          inputSchema?: {
            properties?: Record<string, { type?: string; description?: string }>;
          };
        }>;
      };
    };

    const entry = pkg.contributes?.languageModelTools?.find(
      (t) => t.name === "agent_studio_ask_human",
    );
    assert.ok(entry, "Expected agent_studio_ask_human tool contribution");
    const props = entry.inputSchema?.properties ?? {};
    assert.equal(props.mockupId?.type, "string");
    assert.match(props.mockupId?.description ?? "", /mockup/i);
    assert.equal(props.autoConsumeQueued?.type, "boolean");
    assert.match(props.autoConsumeQueued?.description ?? "", /unread/i);
  });

  it("buildAskHumanCreatePayload forwards normalized mockupId and autoConsumeQueued and rejects invalid types", () => {
    const mod = loadAskHumanModule();
    const baseCtx = {
      ide: "copilot-vscode" as const,
      workspacePath: "d:/Work/DemoProject",
      projectId: "demo-project",
    };

    const okRes = mod.buildAskHumanCreatePayload(
      {
        questions: [{ question: "Feedback?", type: "text", options: [] }],
        mockupId: "  landing-v2  ",
        autoConsumeQueued: false,
      },
      baseCtx,
    );
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.payload.mockupId, "landing-v2");
      assert.equal(okRes.payload.autoConsumeQueued, false);
    }

    const blankRes = mod.buildAskHumanCreatePayload(
      {
        questions: [{ question: "Feedback?", type: "text", options: [] }],
        mockupId: "   ",
      },
      baseCtx,
    );
    assert.equal(blankRes.ok, true);
    if (blankRes.ok) {
      assert.equal("mockupId" in blankRes.payload, false);
      assert.equal("autoConsumeQueued" in blankRes.payload, false);
    }

    const badMockupId = mod.buildAskHumanCreatePayload(
      {
        questions: [{ question: "Feedback?", type: "text", options: [] }],
        mockupId: 42,
      },
      baseCtx,
    );
    assert.equal(badMockupId.ok, false);

    const badAutoConsume = mod.buildAskHumanCreatePayload(
      {
        questions: [{ question: "Feedback?", type: "text", options: [] }],
        autoConsumeQueued: "true",
      },
      baseCtx,
    );
    assert.equal(badAutoConsume.ok, false);
  });

  it("auto-consumes unread queued mockup chat notes on single free-text prompts and marks them read with sessionId & ide", async () => {
    const mod = loadAskHumanModule();
    const transport = createMockTransport({
      ide: "copilot-vscode",
      workspaceRoot: "d:/Work/DemoProject",
      projectId: "demo-project",
    });
    const { output } = createMockOutput();
    const ctrl = createMockCancellationToken();

    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const handler = mod.createAskHumanToolHandler(transport, output, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        calls.push({ url, method, body });

        if (url.includes("/api/mockups/chat?") && method === "GET") {
          return jsonResponse(200, {
            ok: true,
            mockup: {
              id: "docs/mockups/landing-v2/mockup.html",
              slug: "landing-v2",
            },
            messages: [
              {
                id: "m1",
                role: "human",
                text: "Increase header contrast",
                epochMs: 1700000001000,
                unreadByAgent: true,
                viewport: "desktop",
                elementContext: { selector: "header.hero" },
              },
              {
                id: "m2",
                role: "human",
                text: "Tighten card padding",
                epochMs: 1700000002000,
                unreadByAgent: true,
              },
            ],
          });
        }

        if (url.endsWith("/api/mockups/chat/read") && method === "POST") {
          return jsonResponse(200, { ok: true, markedCount: 2, unreadCount: 0 });
        }

        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    const result = await handler.invoke(
      {
        input: {
          title: "Review landing-v2 mockup",
          questions: [{ question: "Any design adjustments?", type: "text", options: [] }],
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          sessionId: "sess-copilot-99",
          mockupId: "landing-v2",
        },
        toolInvocationToken: undefined,
      } as unknown as import("vscode").LanguageModelToolInvocationOptions<AskHumanModule.AskHumanToolInput>,
      ctrl.token,
    );

    assert.equal(calls.length, 2);
    const getCall = calls[0]!;
    assert.equal(getCall.method, "GET");
    const parsedUrl = new URL(getCall.url);
    assert.equal(parsedUrl.pathname, "/api/mockups/chat");
    assert.equal(parsedUrl.searchParams.get("id"), "landing-v2");
    assert.equal(parsedUrl.searchParams.get("unreadOnly"), "1");
    assert.equal(parsedUrl.searchParams.get("workspace"), "d:/Work/DemoProject");
    assert.equal(parsedUrl.searchParams.get("project"), "demo-project");

    const readCall = calls[1]!;
    assert.equal(readCall.method, "POST");
    assert.deepEqual(readCall.body, {
      id: "docs/mockups/landing-v2/mockup.html",
      workspace: "d:/Work/DemoProject",
      project: "demo-project",
      agentId: "ux-designer",
      agentLabel: "UX Designer",
      sessionId: "sess-copilot-99",
      ide: "copilot-vscode",
      upToEpochMs: 1700000002000,
    });

    const text = extractResultText(result);
    assert.ok(text.includes("[desktop, header.hero] Increase header contrast"));
    assert.ok(text.includes("Tighten card padding"));
    const json = parseTrailingJsonBlock(text);
    assert.equal(json.ok, true);
    assert.equal(json.status, "answered");
    assert.equal(json.delivery, "queued_feedback");
    assert.equal(json.mockupId, "docs/mockups/landing-v2/mockup.html");
    assert.equal(json.slug, "landing-v2");
    assert.equal((json.queuedMessages as unknown[]).length, 2);
  });

  it("forwards mockupId to /api/prompts when no unread mockup notes exist", async () => {
    const mod = loadAskHumanModule();
    const transport = createMockTransport();
    const { output } = createMockOutput();
    const ctrl = createMockCancellationToken();

    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const handler = mod.createAskHumanToolHandler(transport, output, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        calls.push({ url, method, body });

        if (url.includes("/api/mockups/chat?") && method === "GET") {
          return jsonResponse(200, {
            ok: true,
            mockup: { id: "docs/mockups/landing-v2/mockup.html", slug: "landing-v2" },
            messages: [],
          });
        }
        if (url.endsWith("/api/prompts") && method === "POST") {
          return jsonResponse(201, {
            ok: true,
            prompt: {
              id: "prm-mockup-1",
              status: "pending",
              mockupId: "docs/mockups/landing-v2/mockup.html",
            },
          });
        }
        if (url.includes("/api/prompts/prm-mockup-1") && method === "GET") {
          return jsonResponse(200, {
            ok: true,
            prompt: {
              id: "prm-mockup-1",
              status: "answered",
              answerText: "Looks good, ship it!",
              answers: { q1: "Looks good, ship it!" },
              mockupId: "docs/mockups/landing-v2/mockup.html",
            },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    const result = await handler.invoke(
      {
        input: {
          questions: [{ question: "Any feedback?", type: "text", options: [] }],
          sessionId: "sess-1",
          mockupId: "landing-v2",
        },
        toolInvocationToken: undefined,
      } as unknown as import("vscode").LanguageModelToolInvocationOptions<AskHumanModule.AskHumanToolInput>,
      ctrl.token,
    );

    assert.equal(calls.length, 3);
    assert.equal(calls[1]?.method, "POST");
    assert.equal(calls[1]?.body?.mockupId, "landing-v2");
    assert.equal(calls[1]?.body?.sessionId, "sess-1");

    const json = parseTrailingJsonBlock(extractResultText(result));
    assert.equal(json.status, "answered");
    assert.equal(json.answerText, "Looks good, ship it!");
    assert.equal(json.mockupId, "docs/mockups/landing-v2/mockup.html");
  });

  it("skips auto-consume when autoConsumeQueued is false or kind is approval, and preserves unreadFeedback", async () => {
    const mod = loadAskHumanModule();
    const transport = createMockTransport();
    const { output } = createMockOutput();
    const ctrl = createMockCancellationToken();

    const unreadMsg = {
      id: "m-unread",
      role: "human",
      text: "Check mobile spacing too",
      epochMs: 1700000005000,
      unreadByAgent: true,
      viewport: "mobile",
    };

    // Case 1: kind = "approval" (default autoConsumeQueued = false)
    const approvalCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const approvalHandler = mod.createAskHumanToolHandler(transport, output, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        approvalCalls.push({ url, method, body });

        if (url.endsWith("/api/prompts") && method === "POST") {
          return jsonResponse(201, {
            ok: true,
            prompt: {
              id: "prm-approval-1",
              status: "pending",
              mockupId: "docs/mockups/landing-v2/mockup.html",
              unreadFeedback: [unreadMsg],
            },
          });
        }
        if (url.includes("/api/prompts/prm-approval-1") && method === "GET") {
          return jsonResponse(200, {
            ok: true,
            prompt: {
              id: "prm-approval-1",
              status: "answered",
              answerText: "Approved",
              answers: { approve: "Approve" },
              mockupId: "docs/mockups/landing-v2/mockup.html",
              unreadFeedback: [unreadMsg],
            },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    const approvalRes = await approvalHandler.invoke(
      {
        input: {
          kind: "approval",
          title: "Approve mockup?",
          questions: [
            {
              question: "Approve final layout?",
              type: "single_select",
              options: [{ label: "Approve", recommended: true }, { label: "Revise" }],
            },
          ],
          mockupId: "landing-v2",
        },
        toolInvocationToken: undefined,
      } as unknown as import("vscode").LanguageModelToolInvocationOptions<AskHumanModule.AskHumanToolInput>,
      ctrl.token,
    );

    assert.equal(approvalCalls.some((c) => c.url.includes("/api/mockups/chat")), false);
    assert.equal(approvalCalls[0]?.body?.mockupId, "landing-v2");
    const approvalText = extractResultText(approvalRes);
    assert.ok(approvalText.includes("Queued Mockup Feedback:"));
    assert.ok(approvalText.includes("[mobile] Check mobile spacing too"));
    const approvalJson = parseTrailingJsonBlock(approvalText);
    assert.equal(approvalJson.mockupId, "docs/mockups/landing-v2/mockup.html");
    assert.equal((approvalJson.unreadFeedback as unknown[]).length, 1);

    // Case 2: single free-text with explicit autoConsumeQueued: false
    const optOutCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const optOutHandler = mod.createAskHumanToolHandler(transport, output, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        optOutCalls.push({ url, method, body });

        if (url.endsWith("/api/prompts") && method === "POST") {
          return jsonResponse(201, {
            ok: true,
            prompt: { id: "prm-optout-1", status: "answered", answerText: "Done" },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    await optOutHandler.invoke(
      {
        input: {
          questions: [{ question: "Anything else?", type: "text", options: [] }],
          mockupId: "landing-v2",
          autoConsumeQueued: false,
        },
        toolInvocationToken: undefined,
      } as unknown as import("vscode").LanguageModelToolInvocationOptions<AskHumanModule.AskHumanToolInput>,
      ctrl.token,
    );

    assert.equal(optOutCalls.length, 1);
    assert.equal(optOutCalls[0]?.body?.mockupId, "landing-v2");
    assert.equal(optOutCalls[0]?.body?.autoConsumeQueued, false);
  });

  it("honors explicit autoConsumeQueued: true even on approval prompts", async () => {
    const mod = loadAskHumanModule();
    const transport = createMockTransport();
    const { output } = createMockOutput();
    const ctrl = createMockCancellationToken();

    const calls: string[] = [];
    const authHeadersSeen: Array<string | undefined> = [];
    const handler = mod.createAskHumanToolHandler(transport, output, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = init?.headers as Record<string, string> | undefined;
        authHeadersSeen.push(headers?.Authorization);
        calls.push(`${method} ${new URL(url).pathname}`);
        if (url.includes("/api/mockups/chat?") && method === "GET") {
          return jsonResponse(200, {
            ok: true,
            mockup: { id: "docs/mockups/demo/mockup.html", slug: "demo" },
            messages: [
              {
                id: "m1",
                role: "human",
                text: "Use pill badges",
                epochMs: 1700000010000,
                unreadByAgent: true,
              },
            ],
          });
        }
        if (url.endsWith("/api/mockups/chat/read") && method === "POST") {
          return jsonResponse(200, { ok: true, markedCount: 1, unreadCount: 0 });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      },
    });

    const res = await handler.invoke(
      {
        input: {
          kind: "approval",
          questions: [
            {
              question: "Approve?",
              type: "single_select",
              options: [{ label: "Yes" }],
            },
          ],
          mockupId: "demo",
          autoConsumeQueued: true,
        },
        toolInvocationToken: undefined,
      } as unknown as import("vscode").LanguageModelToolInvocationOptions<AskHumanModule.AskHumanToolInput>,
      ctrl.token,
    );

    assert.deepEqual(calls, ["GET /api/mockups/chat", "POST /api/mockups/chat/read"]);
    assert.deepEqual(authHeadersSeen, [
      "Bearer test-mockup-token",
      "Bearer test-mockup-token",
    ]);
    const json = parseTrailingJsonBlock(extractResultText(res));
    assert.equal(json.delivery, "queued_feedback");
    assert.equal(json.slug, "demo");
  });
});
