import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initBoardFile, registerProject } from "../../src/board/index.js";
import {
  MCP_TOOLS,
  createMcpSessionState,
  dispatchToolCall,
} from "../../src/mcp/server.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

describe("BUG-62: MCP ask_human questionsJson & open_studio createStub hardening", () => {
  let tmpDir: string;
  let projDir: string;
  let origHome: string | undefined;
  let origNoHttp: string | undefined;
  let origPort: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "as-bug62-mcp-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    origNoHttp = process.env.AGENT_STUDIO_MCP_NO_HTTP;
    origPort = process.env.AGENT_STUDIO_PORT;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, "studio-home");
    process.env.AGENT_STUDIO_MCP_NO_HTTP = "1";

    projDir = path.join(tmpDir, "workspace");
    await fs.mkdir(projDir, { recursive: true });
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "bug62-proj",
    });
    registerProject({ root: projDir, id: "bug62-proj", setDefault: true });
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origHome;
    if (origNoHttp === undefined) delete process.env.AGENT_STUDIO_MCP_NO_HTTP;
    else process.env.AGENT_STUDIO_MCP_NO_HTTP = origNoHttp;
    if (origPort === undefined) delete process.env.AGENT_STUDIO_PORT;
    else process.env.AGENT_STUDIO_PORT = origPort;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. ask_human schema exposes optional questionsJson string property", () => {
    const askDef = MCP_TOOLS.find((t) => t.name === "ask_human");
    assert.ok(askDef, "ask_human missing from MCP_TOOLS");
    const props = askDef.inputSchema?.properties as
      | Record<string, { type?: string; description?: string }>
      | undefined;
    assert.equal(props?.questionsJson?.type, "string");
    assert.match(props?.questionsJson?.description ?? "", /JSON-encoded/i);
  });

  it("2. ask_human parses questionsJson (and overrides coerced questions[]) cleanly", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain"),
      claudeDir: path.join(tmpDir, "empty-claude"),
      vscodeDir: path.join(tmpDir, "empty-vscode"),
      includeGlobalTelemetryFile: false,
    });
    const sessionState = createMcpSessionState();
    sessionState.uiResourceServed = true;
    aggregator.touchMcpAppClient();
    const mcpOpts = { cwd: projDir, aggregator, sessionState };

    try {
      const questionsPayload = [
        {
          id: "q1",
          header: "Layout",
          question: "Which layout tier should we prioritize?",
          type: "single_select",
          options: [
            { label: "Fold 7 Open", description: "2-col split", recommended: true },
            { label: "Desktop", description: "3-col workspace" },
          ],
          allowCustomInput: true,
        },
      ];
      const askPromise = dispatchToolCall(
        "ask_human",
        {
          title: "Pick layout",
          questions: [true], // Antigravity coerced questions[] alongside valid questionsJson
          questionsJson: JSON.stringify(questionsPayload),
          workspace: projDir,
          ide: "antigravity",
          timeoutSeconds: 10,
        },
        mcpOpts,
      );

      let promptId = "";
      for (let i = 0; i < 40; i++) {
        const pending = aggregator.promptBridge.listPending({ workspace: projDir });
        if (pending.length > 0) {
          promptId = pending[0]!.id;
          assert.equal(pending[0]!.questions.length, 1);
          assert.equal(pending[0]!.questions[0]!.options?.length, 2);
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(promptId, "Expected ask_human prompt to be registered");

      const ansRes = await dispatchToolCall(
        "app_answer_prompt",
        {
          promptId,
          answerText: "Fold 7 Open",
          answers: { q1: "Fold 7 Open" },
          _appToken: sessionState.appToken,
        },
        mcpOpts,
      );
      assert.notEqual(ansRes.isError, true);

      const askRes = await askPromise;
      assert.notEqual(askRes.isError, true);
      assert.match(askRes.content[0]?.text ?? "", /Fold 7 Open/);
    } finally {
      aggregator.dispose();
    }
  });

  it("3. ask_human parses stringified questions array and rejects malformed questionsJson", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-str"),
      claudeDir: path.join(tmpDir, "empty-claude-str"),
      vscodeDir: path.join(tmpDir, "empty-vscode-str"),
      includeGlobalTelemetryFile: false,
    });
    const sessionState = createMcpSessionState();
    sessionState.uiResourceServed = true;
    aggregator.touchMcpAppClient();
    const mcpOpts = { cwd: projDir, aggregator, sessionState };

    try {
      const badJsonRes = await dispatchToolCall(
        "ask_human",
        {
          title: "Bad JSON",
          questionsJson: "{not-valid-json",
          workspace: projDir,
        },
        mcpOpts,
      );
      assert.equal(badJsonRes.isError, true);
      assert.match(badJsonRes.content[0]?.text ?? "", /^Invalid ask_human arguments:/);
      assert.match(badJsonRes.content[0]?.text ?? "", /not valid JSON/i);

      const nonArrayRes = await dispatchToolCall(
        "ask_human",
        {
          title: "Non-array JSON",
          questionsJson: JSON.stringify({ question: "Not an array" }),
          workspace: projDir,
        },
        mcpOpts,
      );
      assert.equal(nonArrayRes.isError, true);
      assert.match(nonArrayRes.content[0]?.text ?? "", /JSON array/i);

      const askPromise = dispatchToolCall(
        "ask_human",
        {
          title: "Stringified array",
          questions: JSON.stringify([{ question: "Confirm?" }]),
          workspace: projDir,
          timeoutSeconds: 10,
        },
        mcpOpts,
      );
      let promptId = "";
      for (let i = 0; i < 40; i++) {
        const pending = aggregator.promptBridge.listPending({ workspace: projDir });
        if (pending.length > 0) {
          promptId = pending[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(promptId);
      await dispatchToolCall(
        "app_answer_prompt",
        {
          promptId,
          answerText: "Confirmed",
          _appToken: sessionState.appToken,
        },
        mcpOpts,
      );
      const done = await askPromise;
      assert.notEqual(done.isError, true);
      assert.match(done.content[0]?.text ?? "", /Confirmed/);
    } finally {
      aggregator.dispose();
    }
  });

  it("4. ask_human returns actionable questionsJson remediation when client coerces questions[] or options[] to booleans", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-coerce"),
      claudeDir: path.join(tmpDir, "empty-claude-coerce"),
      vscodeDir: path.join(tmpDir, "empty-vscode-coerce"),
      includeGlobalTelemetryFile: false,
    });
    const mcpOpts = { cwd: projDir, aggregator };

    try {
      for (const payload of [
        { title: "Coerced top-level", questions: [true] },
        {
          title: "Coerced nested option",
          questions: [{ question: "Pick one", type: "single_select", options: [true, false] }],
        },
        { title: "Coerced array itself", questions: true },
      ]) {
        const res = await dispatchToolCall(
          "ask_human",
          { ...payload, workspace: projDir },
          mcpOpts,
        );
        assert.equal(res.isError, true);
        const text = res.content[0]?.text ?? "";
        assert.match(text, /^Invalid ask_human arguments:/);
        assert.match(text, /coerced to primitives/i);
        assert.match(text, /questionsJson/);
        const sc = res.structuredContent as { ok?: boolean; remediation?: string };
        assert.equal(sc.ok, false);
        assert.match(sc.remediation ?? "", /questionsJson/);
      }
    } finally {
      aggregator.dispose();
    }
  });

  it("5. open_studio(createStub: true) creates & verifies stub on disk for Antigravity and errors cleanly without mockupId or on write failure", async () => {
    // 5a. Missing mockupId with createStub=true returns explicit error instead of silent URL
    const noMockupRes = await dispatchToolCall(
      "open_studio",
      {
        view: "mockups",
        workspace: projDir,
        createStub: true,
        ide: "antigravity",
      },
      { cwd: projDir },
    );
    assert.equal(noMockupRes.isError, true);
    assert.match(noMockupRes.content[0]?.text ?? "", /requires a non-empty mockupId/i);

    // 5b. Antigravity createStub creates file on disk and verifies non-empty stub
    const okRes = await dispatchToolCall(
      "open_studio",
      {
        view: "mockups",
        workspace: projDir,
        mockupId: "antigravity-card-flow",
        createStub: true,
        title: "Card Flow",
        ide: "antigravity",
      },
      { cwd: projDir },
    );
    assert.notEqual(okRes.isError, true);
    const okSc = okRes.structuredContent as {
      stubCreated?: boolean;
      isStub?: boolean;
      mockupPath?: string;
      url?: string;
    };
    assert.equal(okSc.stubCreated, true);
    assert.equal(okSc.isStub, true);
    assert.equal(okSc.mockupPath, "docs/mockups/antigravity-card-flow/mockup.html");
    assert.ok(okSc.url && okSc.url.includes("tab=mockups"));
    const diskPath = path.join(projDir, "docs", "mockups", "antigravity-card-flow", "mockup.html");
    const stat = await fs.stat(diskPath);
    assert.ok(stat.isFile() && stat.size > 0);

    // 5c. Write/verification failure surfaces explicit isError instead of misleading URL
    const blockedTarget = path.join(projDir, "docs", "mockups", "blocked-stub", "mockup.html");
    await fs.mkdir(blockedTarget, { recursive: true });
    const failRes = await dispatchToolCall(
      "open_studio",
      {
        view: "mockups",
        workspace: projDir,
        mockupId: "blocked-stub",
        createStub: true,
        ide: "antigravity",
      },
      { cwd: projDir },
    );
    assert.equal(failRes.isError, true);
    assert.equal((failRes.structuredContent as { url?: string } | undefined)?.url, undefined);
  });

  it("6. open_studio(createStub: true) falls back to local disk creation and verifies if HTTP stub response does not materialize file in workspace", async () => {
    const mockServer = http.createServer((req, res) => {
      if (req.url === "/api/mockups/stub" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            created: false,
            mockup: {
              id: "other-ws/docs/mockups/http-phantom/mockup.html",
              rel_path: "docs/mockups/http-phantom/mockup.html",
              is_stub: true,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === "object");

    process.env.AGENT_STUDIO_MCP_NO_HTTP = "0";
    process.env.AGENT_STUDIO_PORT = String(addr.port);

    try {
      const res = await dispatchToolCall(
        "open_studio",
        {
          view: "mockups",
          workspace: projDir,
          mockupId: "http-phantom",
          createStub: true,
          ide: "antigravity",
        },
        { cwd: projDir },
      );
      assert.notEqual(res.isError, true);
      const sc = res.structuredContent as {
        stubCreated?: boolean;
        mockupPath?: string;
      };
      assert.equal(sc.stubCreated, true);
      assert.equal(sc.mockupPath, "docs/mockups/http-phantom/mockup.html");
      const diskPath = path.join(projDir, "docs", "mockups", "http-phantom", "mockup.html");
      const stat = await fs.stat(diskPath);
      assert.ok(stat.isFile() && stat.size > 0);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it("7. BUG-68: slow POST /api/prompts (>1.5s, <8s) succeeds without false fallbackRequired", async () => {
    const mockDir = path.join(projDir, "docs", "mockups", "slow-card");
    await fs.mkdir(mockDir, { recursive: true });
    await fs.writeFile(
      path.join(mockDir, "mockup.html"),
      "<!doctype html><html><body>Slow</body></html>",
      "utf8",
    );

    const mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/mockups/chat" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, mockup: { id: "bug62-proj/slow-card/mockup.html", slug: "slow-card" }, messages: [] }));
        return;
      }
      if (url.pathname === "/api/prompts" && req.method === "POST") {
        setTimeout(() => {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              prompt: {
                id: "pb_slow_ok",
                agentId: "ux-designer",
                agentLabel: "UX Designer",
                kind: "approval",
                title: "Slow create",
                questions: [{ question: "Approve?", type: "single_select", options: [{ label: "Yes" }] }],
                blockingToolCall: false,
                status: "pending",
                mockupId: "bug62-proj/slow-card/mockup.html",
                mockupSlug: "slow-card",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            }),
          );
        }, 1_800);
        return;
      }
      if (url.pathname === "/api/prompts/pb_slow_ok" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            prompt: {
              id: "pb_slow_ok",
              agentId: "ux-designer",
              agentLabel: "UX Designer",
              kind: "approval",
              title: "Slow create",
              questions: [{ question: "Approve?", type: "single_select", options: [{ label: "Yes" }] }],
              blockingToolCall: false,
              status: "answered",
              answerText: "Approved",
              mockupId: "bug62-proj/slow-card/mockup.html",
              mockupSlug: "slow-card",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === "object");

    process.env.AGENT_STUDIO_MCP_NO_HTTP = "0";
    process.env.AGENT_STUDIO_PORT = String(addr.port);

    try {
      const res = await dispatchToolCall(
        "ask_human",
        {
          title: "Slow create",
          kind: "approval",
          mockupId: "slow-card",
          workspace: projDir,
          questionsJson: JSON.stringify([
            { question: "Approve?", type: "single_select", options: [{ label: "Yes" }] },
          ]),
        },
        { cwd: projDir },
      );
      assert.notEqual(res.isError, true);
      const sc = res.structuredContent as { status?: string; fallbackRequired?: boolean };
      assert.equal(sc.status, "answered");
      assert.equal(sc.fallbackRequired, undefined);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it("8. BUG-68: superseded prompt returns structured superseded error instead of duplicating", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-sup"),
      claudeDir: path.join(tmpDir, "empty-claude-sup"),
      vscodeDir: path.join(tmpDir, "empty-vscode-sup"),
      includeGlobalTelemetryFile: false,
    });
    const sessionState = createMcpSessionState();
    sessionState.uiResourceServed = true;
    aggregator.touchMcpAppClient();
    const mcpOpts = { cwd: projDir, aggregator, sessionState };

    try {
      const firstPromise = dispatchToolCall(
        "ask_human",
        {
          title: "Prompt 1",
          kind: "approval",
          mockupId: "card-sup",
          workspace: projDir,
          questionsJson: JSON.stringify([{ question: "Approve 1?" }]),
          timeoutSeconds: 30,
        },
        mcpOpts,
      );

      let firstId = "";
      for (let i = 0; i < 40; i++) {
        const pending = aggregator.promptBridge.listPending({ workspace: projDir });
        if (pending.length > 0) {
          firstId = pending[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(firstId);

      const secondPromise = dispatchToolCall(
        "ask_human",
        {
          title: "Prompt 2",
          kind: "approval",
          mockupId: "card-sup",
          workspace: projDir,
          questionsJson: JSON.stringify([{ question: "Approve 2?" }]),
          timeoutSeconds: 30,
        },
        mcpOpts,
      );

      const firstRes = await firstPromise;
      assert.equal(firstRes.isError, true);
      const firstSc = firstRes.structuredContent as {
        status?: string;
        superseded?: boolean;
        supersededBy?: string;
      };
      assert.equal(firstSc.status, "canceled");
      assert.equal(firstSc.superseded, true);
      assert.ok(firstSc.supersededBy);

      const secondId = firstSc.supersededBy!;
      await dispatchToolCall(
        "app_answer_prompt",
        {
          promptId: secondId,
          answerText: "Approved 2",
          _appToken: sessionState.appToken,
        },
        mcpOpts,
      );
      const secondRes = await secondPromise;
      assert.notEqual(secondRes.isError, true);
      assert.match(secondRes.content[0]?.text ?? "", /Approved 2/);
    } finally {
      aggregator.dispose();
    }
  });

  it("9. BUG-68: TimeoutError on POST /api/prompts triggers GET recovery and never returns fallbackRequired: true", async () => {
    process.env.AGENT_STUDIO_MCP_NO_HTTP = "0";
    process.env.AGENT_STUDIO_PORT = "58767";
    const origFetch = globalThis.fetch;

    try {
      // 9a. Timeout on POST + recovery GET returns no pending prompt -> retryable timeout, fallbackRequired: false
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/api/mockups/chat")) {
          return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
        }
        if (url.endsWith("/api/prompts")) {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }
        if (url.includes("/api/prompts?mockupId=")) {
          return new Response(JSON.stringify({ ok: true, prompts: [] }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof globalThis.fetch;

      const timeoutRes = await dispatchToolCall(
        "ask_human",
        {
          title: "Timeout test",
          kind: "approval",
          mockupId: "timeout-card",
          workspace: projDir,
          questionsJson: JSON.stringify([{ question: "Approve?" }]),
        },
        { cwd: projDir },
      );
      assert.equal(timeoutRes.isError, true);
      const tSc = timeoutRes.structuredContent as {
        status?: string;
        retryable?: boolean;
        fallbackRequired?: boolean;
      };
      assert.equal(tSc.status, "timeout");
      assert.equal(tSc.retryable, true);
      assert.equal(tSc.fallbackRequired, false);

      // 9b. Timeout on POST + recovery GET finds created prompt -> attaches to wait loop cleanly
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/api/mockups/chat")) {
          return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
        }
        if (url.endsWith("/api/prompts")) {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }
        if (url.includes("/api/prompts?mockupId=")) {
          return new Response(
            JSON.stringify({
              ok: true,
              prompts: [
                {
                  id: "pb_rec_1",
                  agentId: "ux-designer",
                  agentLabel: "UX Designer",
                  kind: "approval",
                  title: "Recovered",
                  questions: [{ question: "Approve?", type: "single_select", options: [{ label: "Yes" }] }],
                  blockingToolCall: false,
                  status: "pending",
                  mockupId: "timeout-card",
                  mockupSlug: "timeout-card",
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/prompts/pb_rec_1")) {
          return new Response(
            JSON.stringify({
              ok: true,
              prompt: {
                id: "pb_rec_1",
                agentId: "ux-designer",
                agentLabel: "UX Designer",
                kind: "approval",
                title: "Recovered",
                questions: [{ question: "Approve?", type: "single_select", options: [{ label: "Yes" }] }],
                blockingToolCall: false,
                status: "answered",
                answerText: "Recovered Yes",
                mockupId: "timeout-card",
              },
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof globalThis.fetch;

      const recRes = await dispatchToolCall(
        "ask_human",
        {
          title: "Recovered test",
          kind: "approval",
          mockupId: "timeout-card",
          workspace: projDir,
          questionsJson: JSON.stringify([{ question: "Approve?" }]),
        },
        { cwd: projDir },
      );
      assert.notEqual(recRes.isError, true);
      assert.match(recRes.content[0]?.text ?? "", /Recovered Yes/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
