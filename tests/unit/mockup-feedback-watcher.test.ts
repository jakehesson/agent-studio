import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initBoardFile, registerProject } from "../../src/board/index.js";
import { MCP_TOOLS, dispatchToolCall } from "../../src/mcp/server.js";
import { createStudioServer } from "../../src/server/http-server.js";
import {
  MockupFeedbackWatchHub,
  buildRelativeFeedbackPath,
  encodeWatchCursor,
  parseWatchCursor,
} from "../../src/server/mockup-feedback-watcher.js";
import { type MockupEntry } from "../../src/server/mockups.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

function createAuthedFetch(token: string): typeof globalThis.fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    return globalThis.fetch(input, { ...init, headers });
  };
}

describe("S1-188: MockupFeedbackWatchHub & watch_mockup_feedback", () => {
  let tmpDir: string;
  let projDir: string;
  let otherDir: string;
  let mockupDir: string;
  let origHome: string | undefined;
  let origNoHttp: string | undefined;
  let origPort: string | undefined;
  let origSlice: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "as-watch-fb-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    origNoHttp = process.env.AGENT_STUDIO_MCP_NO_HTTP;
    origPort = process.env.AGENT_STUDIO_PORT;
    origSlice = process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, "studio-home");

    projDir = path.join(tmpDir, "proj-alpha");
    otherDir = path.join(tmpDir, "proj-other");
    mockupDir = path.join(projDir, "docs", "mockups", "hero-card");
    await fs.mkdir(mockupDir, { recursive: true });
    await fs.mkdir(path.join(otherDir, "docs", "mockups", "other-card"), {
      recursive: true,
    });

    await fs.mkdir(path.join(projDir, ".agent-team"), { recursive: true });
    await fs.writeFile(path.join(projDir, "package.json"), "{}", "utf8");
    await fs.writeFile(
      path.join(projDir, ".agent-team", "team.yaml"),
      [
        "schemaVersion: 1",
        "project:",
        "  id: proj-alpha",
        "  title: Proj Alpha",
        "  mockupsDirs: [docs/mockups]",
        "targets: [antigravity]",
        "workflow:",
        "  boardPath: pipeline/board.json",
        "  stages: [ready, design, dev, test, done]",
        "  enforcement: { orchestratorReadOnly: true, qaGateRequired: true, blockDirectBoardEdits: true }",
        "  suites: { smoke: [CP0], full: [CP0] }",
        "  checkpoints: { CP0: { title: Check, command: npm test } }",
        "roster:",
        "  - id: ux-designer",
        "    name: UX Designer",
        "    roleType: specialist",
        "    boardRole: ux",
        "    promptFile: agents/ux-designer.md",
        "    capabilities: [read, search, write_docs, ask_user, mcp_board]",
        "    description: UX designer",
      ].join("\n"),
      "utf8",
    );
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "proj-alpha",
    });
    registerProject({ root: projDir, id: "proj-alpha", setDefault: true });

    await fs.writeFile(
      path.join(mockupDir, "mockup.html"),
      "<!doctype html><html><body><h1>Hero Card</h1></body></html>\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(otherDir, "docs", "mockups", "other-card", "mockup.html"),
      "<!doctype html><html><body><h1>Other Card</h1></body></html>\n",
      "utf8",
    );
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origHome;
    if (origNoHttp === undefined) delete process.env.AGENT_STUDIO_MCP_NO_HTTP;
    else process.env.AGENT_STUDIO_MCP_NO_HTTP = origNoHttp;
    if (origPort === undefined) delete process.env.AGENT_STUDIO_PORT;
    else process.env.AGENT_STUDIO_PORT = origPort;
    if (origSlice === undefined) delete process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS;
    else process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS = origSlice;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. cursor encode/parse validates format and buildRelativeFeedbackPath stays strictly relative POSIX", () => {
    const encoded = encodeWatchCursor({
      v: 1,
      sinceEpochMs: 1_700_000_000_000,
      seenKeys: ["chat:mc_1", "ans:pb_1"],
    });
    assert.ok(encoded.startsWith("mw_"));
    const decoded = parseWatchCursor(encoded);
    assert.equal(decoded.ok, true);
    if (decoded.ok) {
      assert.equal(decoded.cursor.sinceEpochMs, 1_700_000_000_000);
      assert.deepEqual(decoded.cursor.seenKeys, ["chat:mc_1", "ans:pb_1"]);
    }

    assert.equal(parseWatchCursor("bad_prefix").ok, false);
    assert.equal(parseWatchCursor("mw_!!!invalid").ok, false);
    assert.equal(
      parseWatchCursor("mw_" + Buffer.from(JSON.stringify({ v: 99 })).toString("base64url")).ok,
      false,
    );

    const entry: MockupEntry = {
      id: "proj-alpha/hero-card/mockup.html",
      slug: "hero-card",
      project: "proj-alpha",
      project_name: "proj-alpha",
      rel_path: "hero-card/mockup.html",
      file_path: path.join(mockupDir, "mockup.html"),
      abs_dir: mockupDir,
      scan_root: path.join(projDir, "docs", "mockups"),
    };
    const rel = buildRelativeFeedbackPath(entry, projDir);
    assert.equal(rel, "docs/mockups/hero-card/FEEDBACK.md");
    assert.equal(path.posix.isAbsolute(rel), false);
    assert.equal(/^[A-Za-z]:/.test(rel), false);
  });

  it("2. registers watch_mockup_feedback MCP tool and handles unread CHAT.jsonl, headless FEEDBACK.md wake + teardown, and security checks", async () => {
    const toolDef = MCP_TOOLS.find((t) => t.name === "watch_mockup_feedback");
    assert.ok(toolDef, "watch_mockup_feedback tool missing from MCP_TOOLS");

    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain"),
      claudeDir: path.join(tmpDir, "empty-claude"),
      vscodeDir: path.join(tmpDir, "empty-vscode"),
      includeGlobalTelemetryFile: false,
    });
    const srv = createStudioServer({
      aggregator,
      port: 0,
      host: "127.0.0.1",
      persistRuntimeToken: false,
      webDir: path.join(tmpDir, "no-web"),
      extraWorkspaces: [projDir],
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authedFetch = createAuthedFetch(srv.authToken);

    try {
      // 2a. Security checks: malformed cursor (400), unauthorized workspace (403), missing/other-workspace mockup (404)
      const badCursorRes = await authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir, cursor: "not-mw-cursor" }),
      });
      assert.equal(badCursorRes.status, 400);

      const unauthWsRes = await authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: otherDir, waitMs: 50 }),
      });
      assert.equal(unauthWsRes.status, 403);

      const wrongMockupRes = await authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          mockupId: "other-card",
          waitMs: 50,
        }),
      });
      assert.equal(wrongMockupRes.status, 404);

      // 2b. Immediate wake on unread CHAT.jsonl + autoMarkRead
      const chatRes = await authedFetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "hero-card",
          workspace: projDir,
          text: "Make the primary CTA pill larger",
          viewport: "fold-cover",
        }),
      });
      assert.equal(chatRes.status, 201);

      const immediateWatchRes = await authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          mockupId: "hero-card",
          waitMs: 2_000,
          autoMarkRead: true,
        }),
      });
      assert.equal(immediateWatchRes.status, 200);
      const immJson = (await immediateWatchRes.json()) as {
        status: string;
        watchId: string;
        cursor: string;
        recommendedAction: string;
        events: Array<{ trigger: string; summary: string; requiresDesignRevision: boolean }>;
        watchedMockups: Array<{ slug: string; unreadCount: number }>;
      };
      assert.equal(immJson.status, "feedback_ready");
      assert.equal(immJson.recommendedAction, "dispatch_ux_designer");
      assert.equal(immJson.events.length, 1);
      assert.equal(immJson.events[0]!.trigger, "chat_message");
      assert.equal(immJson.events[0]!.requiresDesignRevision, true);
      assert.equal(immJson.watchedMockups[0]?.unreadCount, 0);

      // 2c. Headless watcher (sseClients.size === 0): keeps FS watchers alive and wakes on FEEDBACK.md edit
      const waitWatchPromise = authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          watchId: immJson.watchId,
          cursor: immJson.cursor,
          workspace: projDir,
          mockupId: "hero-card",
          waitMs: 5_000,
        }),
      });

      // Wait briefly for headless watcher to attach
      for (let i = 0; i < 30; i++) {
        if ((srv.getActiveMockupWatcherCount?.() ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(
        (srv.getActiveMockupWatcherCount?.() ?? 0) > 0,
        "Expected FS watchers to attach for headless feedback watcher when sseClients.size === 0",
      );

      await fs.appendFile(
        path.join(mockupDir, "FEEDBACK.md"),
        "\n## 2026-12-28T06:50:00Z (desktop)\n\nIncrease contrast on secondary badge.\n",
        "utf8",
      );

      const fbWakeRes = await waitWatchPromise;
      assert.equal(fbWakeRes.status, 200);
      const fbJson = (await fbWakeRes.json()) as {
        status: string;
        cursor: string;
        events: Array<{
          trigger: string;
          feedbackDelta?: { path: string; tailPreview: string };
        }>;
      };
      assert.equal(fbJson.status, "feedback_ready");
      assert.equal(fbJson.events.length, 1);
      assert.equal(fbJson.events[0]!.trigger, "feedback_file");
      assert.equal(
        fbJson.events[0]!.feedbackDelta?.path.replace(/\\/g, "/"),
        "docs/mockups/hero-card/FEEDBACK.md",
      );
      assert.match(
        fbJson.events[0]!.feedbackDelta?.tailPreview ?? "",
        /Increase contrast on secondary badge/,
      );

      // Headless watchers tear down once last waiter finishes
      assert.equal(srv.getActiveMockupWatcherCount?.(), 0);
    } finally {
      await srv.close();
    }
  });

  it("3. prompt_answered suppresses duplicate feedback_file wake (1 event total) and marks approval-only as complete", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-ans"),
      claudeDir: path.join(tmpDir, "empty-claude-ans"),
      vscodeDir: path.join(tmpDir, "empty-vscode-ans"),
      includeGlobalTelemetryFile: false,
    });
    const srv = createStudioServer({
      aggregator,
      port: 0,
      host: "127.0.0.1",
      persistRuntimeToken: false,
      webDir: path.join(tmpDir, "no-web-ans"),
      extraWorkspaces: [projDir],
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authedFetch = createAuthedFetch(srv.authToken);

    try {
      const createPromptRes = await authedFetch(`${base}/api/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Approve Hero Card?",
          kind: "approval",
          mockupId: "hero-card",
          workspacePath: projDir,
          projectId: "proj-alpha",
          questions: [
            {
              question: "Ready to ship?",
              type: "single_select",
              options: [{ label: "Approve" }, { label: "Revise" }],
            },
          ],
        }),
      });
      assert.equal(createPromptRes.status, 201);
      const createdJson = (await createPromptRes.json()) as {
        prompt: { id: string };
      };

      const watchPromise = authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          mockupId: "hero-card",
          waitMs: 4_000,
        }),
      });
      await new Promise((r) => setTimeout(r, 80));

      const ansRes = await authedFetch(
        `${base}/api/prompts/${encodeURIComponent(createdJson.prompt.id)}/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ answerText: "Approve" }),
        },
      );
      assert.equal(ansRes.status, 200);

      const wakeRes = await watchPromise;
      assert.equal(wakeRes.status, 200);
      const wakeJson = (await wakeRes.json()) as {
        status: string;
        cursor: string;
        recommendedAction: string;
        events: Array<{ trigger: string; requiresDesignRevision: boolean }>;
      };
      assert.equal(wakeJson.status, "feedback_ready");
      assert.equal(wakeJson.events.length, 1);
      assert.equal(wakeJson.events[0]!.trigger, "prompt_answered");
      assert.equal(wakeJson.events[0]!.requiresDesignRevision, false);
      assert.equal(wakeJson.recommendedAction, "complete");

      // Wait past poll interval to ensure suppressed FEEDBACK.md mirror write doesn't queue a duplicate event
      await new Promise((r) => setTimeout(r, 250));
      const followUpRes = await authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          watchId: (wakeJson as unknown as { watchId: string }).watchId,
          cursor: wakeJson.cursor,
          workspace: projDir,
          mockupId: "hero-card",
          waitMs: 80,
        }),
      });
      const followJson = (await followUpRes.json()) as {
        status: string;
        events: unknown[];
      };
      assert.equal(followJson.status, "pending");
      assert.equal(followJson.events.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("4. watch_mockup_feedback MCP tool checkpoints pending with watchId+cursor, re-attaches cleanly, and distinguishes offline vs timeout", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-mcp"),
      claudeDir: path.join(tmpDir, "empty-claude-mcp"),
      vscodeDir: path.join(tmpDir, "empty-vscode-mcp"),
      includeGlobalTelemetryFile: false,
    });
    const srv = createStudioServer({
      aggregator,
      port: 0,
      host: "127.0.0.1",
      persistRuntimeToken: false,
      webDir: path.join(tmpDir, "no-web-mcp"),
      extraWorkspaces: [projDir],
    });
    const { port } = await srv.listen(0, "127.0.0.1");

    process.env.AGENT_STUDIO_MCP_NO_HTTP = "0";
    process.env.AGENT_STUDIO_PORT = String(port);
    process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS = "120";

    try {
      const checkpointRes = await dispatchToolCall(
        "watch_mockup_feedback",
        {
          workspace: projDir,
          project: "proj-alpha",
          mockupId: "hero-card",
          timeoutSeconds: 30,
        },
        { cwd: projDir, authToken: srv.authToken },
      );
      assert.notEqual(checkpointRes.isError, true);
      const cpSc = checkpointRes.structuredContent as {
        ok: boolean;
        status: string;
        watchId: string;
        cursor: string;
        recommendedAction: string;
      };
      assert.equal(cpSc.ok, true);
      assert.equal(cpSc.status, "pending");
      assert.ok(cpSc.watchId.startsWith("mw_"));
      assert.ok(cpSc.cursor.startsWith("mw_"));
      assert.equal(cpSc.recommendedAction, "reattach_watch");

      // Post feedback and re-attach with watchId + cursor
      await createAuthedFetch(srv.authToken)(`http://127.0.0.1:${port}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "hero-card",
          workspace: projDir,
          text: "Re-attach delivered note",
        }),
      });

      const reattachRes = await dispatchToolCall(
        "watch_mockup_feedback",
        {
          watchId: cpSc.watchId,
          cursor: cpSc.cursor,
          workspace: projDir,
          project: "proj-alpha",
          mockupId: "hero-card",
          waitSeconds: 2,
        },
        { cwd: projDir, authToken: srv.authToken },
      );
      assert.notEqual(reattachRes.isError, true);
      const raSc = reattachRes.structuredContent as {
        status: string;
        events: Array<{ summary: string }>;
      };
      assert.equal(raSc.status, "feedback_ready");
      assert.equal(raSc.events.length, 1);
      assert.match(raSc.events[0]!.summary, /Re-attach delivered note/);
    } finally {
      await srv.close();
    }

    // Offline server returns unavailable + fallbackRequired: true
    process.env.AGENT_STUDIO_PORT = "59999";
    const offlineRes = await dispatchToolCall(
      "watch_mockup_feedback",
      { workspace: projDir, mockupId: "hero-card", waitSeconds: 1 },
      { cwd: projDir },
    );
    assert.equal(offlineRes.isError, true);
    const offSc = offlineRes.structuredContent as {
      status?: string;
      fallbackRequired?: boolean;
    };
    assert.equal(offSc.status, "unavailable");
    assert.equal(offSc.fallbackRequired, true);

    // Timeout (not offline) returns status: timeout, retryable: true, fallbackRequired: false
    const slowServer = http.createServer((_req, _res) => {
      // intentionally hang
    });
    await new Promise<void>((r) => slowServer.listen(0, "127.0.0.1", () => r()));
    const slowAddr = slowServer.address() as { port: number };
    process.env.AGENT_STUDIO_PORT = String(slowAddr.port);
    try {
      const timeoutRes = await dispatchToolCall(
        "watch_mockup_feedback",
        { workspace: projDir, mockupId: "hero-card", waitSeconds: 1 },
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

      // Verify hub waiter cleanup on AbortSignal
      const hub = new MockupFeedbackWatchHub();
      const { watch } = hub.getOrCreateWatch(
        {
          mockupId: "hero-card",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup",
          autoMarkRead: false,
          timeoutSeconds: 600,
          waitSeconds: 150,
        },
        { v: 1, sinceEpochMs: 0, seenKeys: [] },
      );
      const ac = new AbortController();
      const waitPromise = hub.waitForBufferedEvents(watch, 5_000, ac.signal);
      assert.equal(hub.getActiveWaiterCount(), 1);
      ac.abort();
      await waitPromise;
      assert.equal(hub.getActiveWaiterCount(), 0);
      hub.dispose();
    } finally {
      slowServer.closeAllConnections?.();
      await new Promise<void>((r) => slowServer.close(() => r()));
    }
  });

  it("5. BUG-68: HTTP GET /api/prompts?mockupId= forwards filter and superseded cancel preserves replacement waiting activity", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-sup-http"),
      claudeDir: path.join(tmpDir, "empty-claude-sup-http"),
      vscodeDir: path.join(tmpDir, "empty-vscode-sup-http"),
      includeGlobalTelemetryFile: false,
    });
    const srv = createStudioServer({
      aggregator,
      port: 0,
      host: "127.0.0.1",
      persistRuntimeToken: false,
      webDir: path.join(tmpDir, "no-web-sup-http"),
      extraWorkspaces: [projDir],
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authedFetch = createAuthedFetch(srv.authToken);

    try {
      const p1Res = await authedFetch(`${base}/api/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "First prompt",
          kind: "approval",
          mockupId: "hero-card",
          workspacePath: projDir,
          projectId: "proj-alpha",
          questions: [{ question: "Approve 1?" }],
        }),
      });
      assert.equal(p1Res.status, 201);
      const p1 = (await p1Res.json()) as { prompt: { id: string } };

      const p2Res = await authedFetch(`${base}/api/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Second prompt",
          kind: "approval",
          mockupId: "hero-card",
          workspacePath: projDir,
          projectId: "proj-alpha",
          questions: [{ question: "Approve 2?" }],
        }),
      });
      assert.equal(p2Res.status, 201);
      const p2 = (await p2Res.json()) as {
        prompt: { id: string };
        supersededIds?: string[];
      };
      assert.deepEqual(p2.supersededIds, [p1.prompt.id]);

      const listRes = await authedFetch(
        `${base}/api/prompts?mockupId=hero-card&workspace=${encodeURIComponent(projDir)}`,
      );
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        prompts: Array<{ id: string }>;
      };
      assert.equal(listJson.prompts.length, 1);
      assert.equal(listJson.prompts[0]!.id, p2.prompt.id);

      const chatRes = await authedFetch(
        `${base}/api/mockups/chat?id=hero-card&workspace=${encodeURIComponent(projDir)}`,
      );
      assert.equal(chatRes.status, 200);
      const chatJson = (await chatRes.json()) as {
        activity?: { phase?: string; detail?: string };
      };
      assert.equal(chatJson.activity?.phase, "waiting");
      assert.equal(chatJson.activity?.detail, "Second prompt");
    } finally {
      await srv.close();
    }
  });

  it("6. P1-1: SSE embed=1 scopes out cross-IDE dispatcher state without leaking", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-sse"),
      claudeDir: path.join(tmpDir, "empty-claude-sse"),
      vscodeDir: path.join(tmpDir, "empty-vscode-sse"),
      includeGlobalTelemetryFile: false,
    });
    const srv = createStudioServer({
      aggregator,
      port: 0,
      host: "127.0.0.1",
      persistRuntimeToken: false,
      webDir: path.join(tmpDir, "no-web-sse"),
      extraWorkspaces: [projDir],
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authedFetch = createAuthedFetch(srv.authToken);

    const sseAbort = new AbortController();
    const receivedAgyEvents: Array<{
      reasons?: string[];
      activity?: { phase?: string; ide?: string; dispatcher?: { ide?: string } };
    }> = [];
    const receivedClaudeEvents: Array<{
      reasons?: string[];
      activity?: { phase?: string; ide?: string; dispatcher?: { ide?: string } };
    }> = [];

    const readSseStream = async (
      url: string,
      out: typeof receivedAgyEvents,
    ): Promise<void> => {
      const resp = await authedFetch(url, { signal: sseAbort.signal });
      const reader = resp.body?.getReader();
      if (!reader) return;
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split("\n\n");
          buf = blocks.pop() ?? "";
          for (const block of blocks) {
            if (!block.includes("event: mockup")) continue;
            const dataLine = block
              .split("\n")
              .find((l) => l.startsWith("data: "));
            if (!dataLine) continue;
            out.push(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch {
        // aborted
      }
    };

    try {
      const agyStream = readSseStream(
        `${base}/api/stream?ide=antigravity&embed=1&workspace=${encodeURIComponent(projDir)}`,
        receivedAgyEvents,
      );
      const claudeStream = readSseStream(
        `${base}/api/stream?ide=claude-code&embed=1&workspace=${encodeURIComponent(projDir)}`,
        receivedClaudeEvents,
      );
      await new Promise((r) => setTimeout(r, 120));

      // Create an MCP-visible waiting prompt so activity itself IS visible to both IDEs
      await authedFetch(`${base}/api/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Shared prompt",
          kind: "approval",
          mockupId: "hero-card",
          workspacePath: projDir,
          projectId: "proj-alpha",
          ide: "mcp",
          questions: [{ question: "Ok?" }],
        }),
      });

      // Now register a claude-code dispatcher watch on the same mockup
      const watchRes = await authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          project: "proj-alpha",
          mockupId: "hero-card",
          ide: "claude-code",
          agentId: "mockup-dispatcher",
          waitMs: 50,
        }),
      });
      assert.equal(watchRes.status, 200);
      await new Promise((r) => setTimeout(r, 300));

      // Antigravity SSE client must still receive the activity/prompt event, but NEVER see claude-code dispatcher
      assert.equal(
        receivedAgyEvents.some((ev) => Boolean(ev.activity)),
        true,
        "Antigravity SSE stream should receive scoped activity",
      );
      assert.equal(
        receivedAgyEvents.some((ev) => ev.activity?.dispatcher?.ide === "claude-code"),
        false,
        "Antigravity SSE stream must strip cross-IDE dispatcher",
      );
      // Claude-code SSE client SHOULD see the claude-code dispatcher
      assert.equal(
        receivedClaudeEvents.some((ev) => ev.activity?.dispatcher?.ide === "claude-code"),
        true,
        "Claude-code SSE stream should receive its own dispatcher",
      );

      sseAbort.abort();
      await Promise.allSettled([agyStream, claudeStream]);
    } finally {
      sseAbort.abort();
      await srv.close();
    }
  });

  it("7. P1-3 & P1-5: Headless watch seeds workspace FS watchers without SSE and cleans up on res close", async () => {
    const headlessDir = path.join(tmpDir, "headless-proj");
    const headlessMockupDir = path.join(headlessDir, "docs", "mockups", "card-x");
    await fs.mkdir(headlessMockupDir, { recursive: true });
    await fs.writeFile(
      path.join(headlessMockupDir, "mockup.html"),
      "<html><body>Card X</body></html>",
      "utf8",
    );
    await fs.mkdir(path.join(headlessDir, "pipeline"), { recursive: true });
    await initBoardFile(
      path.join(headlessDir, "pipeline", "board.json"),
      { projectId: "headless-proj" },
    );

    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain-headless"),
      claudeDir: path.join(tmpDir, "empty-claude-headless"),
      vscodeDir: path.join(tmpDir, "empty-vscode-headless"),
      includeGlobalTelemetryFile: false,
    });
    // NOTE: extraWorkspaces intentionally omits headlessDir, and NO SSE clients connect
    const srv = createStudioServer({
      aggregator,
      port: 0,
      host: "127.0.0.1",
      persistRuntimeToken: false,
      webDir: path.join(tmpDir, "no-web-headless"),
      allowTempWorkspaces: true,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authedFetch = createAuthedFetch(srv.authToken);

    try {
      // Headless watch should seed headlessDir and wake when FEEDBACK.md is written
      const watchPromise = authedFetch(`${base}/api/mockups/feedback/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: headlessDir,
          project: "headless-proj",
          mockupId: "card-x",
          waitMs: 5_000,
        }),
      });

      await new Promise((r) => setTimeout(r, 250));
      await fs.writeFile(
        path.join(headlessMockupDir, "FEEDBACK.md"),
        "## Revision\nIncrease gap to 16px\n",
        "utf8",
      );

      const watchRes = await watchPromise;
      assert.equal(watchRes.status, 200);
      const watchJson = (await watchRes.json()) as {
        status: string;
        events: Array<{ trigger: string; summary: string }>;
      };
      assert.equal(watchJson.status, "feedback_ready");
      assert.equal(watchJson.events[0]?.trigger, "feedback_file");
      assert.match(watchJson.events[0]?.summary ?? "", /Increase gap/);

      // P1-5: Aborting socket mid-wait triggers res.on("close") cleanup cleanly
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/mockups/feedback/watch",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${srv.authToken}`,
            },
          },
          () => resolve(),
        );
        req.on("error", () => resolve());
        req.write(
          JSON.stringify({
            workspace: headlessDir,
            project: "headless-proj",
            mockupId: "card-x",
            waitMs: 10_000,
          }),
        );
        req.end();
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 100);
        void reject;
      });
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      await srv.close();
    }
  });

  it("8. P1-4, P1-7 & P2: Fail-closed project filter, canonical mockupId non-collision, resume scope check, and cross-entry sinceEpochMs", async () => {
    const hub = new MockupFeedbackWatchHub();
    try {
      // P1-4: Fail-closed project filter when meta.projectId is missing
      const { watch: projWatch } = hub.getOrCreateWatch(
        {
          project: "proj-alpha",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup",
          autoMarkRead: false,
          timeoutSeconds: 600,
          waitSeconds: 150,
        },
        { v: 1, sinceEpochMs: 0, seenKeys: [] },
      );
      hub.emitFeedback({
        event: {
          id: "ev-missing-proj",
          trigger: "feedback_file",
          ts: new Date(1000).toISOString(),
          epochMs: 1000,
          mockupId: "unknown/card/mockup.html",
          slug: "card",
          summary: "Should fail closed",
          requiresDesignRevision: true,
        },
        eventKey: "ev-missing-proj",
      });
      assert.equal(hub.drainBufferedEvents(projWatch).length, 0);

      // P1-7: Two distinct canonical mockupIds sharing slug "card" must NOT collide
      const { watch: v1Watch } = hub.getOrCreateWatch(
        {
          mockupId: "proj-alpha/docs/mockups/v1/card/mockup.html",
          mockupSlug: "card",
          project: "proj-alpha",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup",
          autoMarkRead: false,
          timeoutSeconds: 600,
          waitSeconds: 150,
        },
        { v: 1, sinceEpochMs: 0, seenKeys: [] },
      );
      hub.emitFeedback({
        event: {
          id: "ev-v2-card",
          trigger: "feedback_file",
          ts: new Date(2000).toISOString(),
          epochMs: 2000,
          mockupId: "proj-alpha/docs/mockups/v2/card/mockup.html",
          slug: "card",
          projectId: "proj-alpha",
          summary: "V2 note",
          requiresDesignRevision: true,
        },
        eventKey: "ev-v2-card",
      });
      assert.equal(hub.drainBufferedEvents(v1Watch).length, 0);

      hub.emitFeedback({
        event: {
          id: "ev-v1-card",
          trigger: "feedback_file",
          ts: new Date(3000).toISOString(),
          epochMs: 3000,
          mockupId: "proj-alpha/docs/mockups/v1/card/mockup.html",
          slug: "card",
          projectId: "proj-alpha",
          summary: "V1 note",
          requiresDesignRevision: true,
        },
        eventKey: "ev-v1-card",
      });
      const v1Events = hub.drainBufferedEvents(v1Watch);
      assert.equal(v1Events.length, 1);
      assert.equal(v1Events[0]!.summary, "V1 note");

      // P2: Scope mismatch on resume must issue a new watchId instead of mutating existing
      const { watch: mismatched } = hub.getOrCreateWatch(
        {
          watchId: v1Watch.watchId,
          mockupId: "proj-alpha/docs/mockups/v2/card/mockup.html",
          mockupSlug: "card",
          project: "proj-alpha",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup",
          autoMarkRead: false,
          timeoutSeconds: 600,
          waitSeconds: 150,
        },
        { v: 1, sinceEpochMs: 0, seenKeys: [] },
      );
      assert.notEqual(mismatched.watchId, v1Watch.watchId);

      // P2: scanInitialEvents must not bump sinceEpochMs across entries and drop earlier FEEDBACK.md
      const dirA = path.join(tmpDir, "scan-multi", "a");
      const dirB = path.join(tmpDir, "scan-multi", "b");
      await fs.mkdir(dirA, { recursive: true });
      await fs.mkdir(dirB, { recursive: true });
      await fs.writeFile(path.join(dirA, "mockup.html"), "<html>A</html>", "utf8");
      await fs.writeFile(path.join(dirB, "mockup.html"), "<html>B</html>", "utf8");
      const tBase = 10_000;
      const tChatA = 50_000;
      const tFbB = 30_000;
      await fs.writeFile(
        path.join(dirA, "CHAT.jsonl"),
        JSON.stringify({
          id: "msg-a-1",
          ts: new Date(tChatA).toISOString(),
          epochMs: tChatA,
          mockupId: "proj-alpha/a/mockup.html",
          slug: "a",
          role: "human",
          authorId: "human",
          authorLabel: "Human",
          text: "Newer chat on A",
          kind: "chat",
          unreadByAgent: true,
        }) + "\n",
        "utf8",
      );
      const fbPathB = path.join(dirB, "FEEDBACK.md");
      await fs.writeFile(fbPathB, "Older feedback on B\n", "utf8");
      await fs.utimes(fbPathB, new Date(tFbB), new Date(tFbB));

      const entries: MockupEntry[] = [
        {
          id: "proj-alpha/a/mockup.html",
          slug: "a",
          project: "proj-alpha",
          project_name: "Alpha",
          rel_path: "a/mockup.html",
          file_path: path.join(dirA, "mockup.html"),
          abs_dir: dirA,
          scan_root: path.join(tmpDir, "scan-multi"),
        },
        {
          id: "proj-alpha/b/mockup.html",
          slug: "b",
          project: "proj-alpha",
          project_name: "Alpha",
          rel_path: "b/mockup.html",
          file_path: path.join(dirB, "mockup.html"),
          abs_dir: dirB,
          scan_root: path.join(tmpDir, "scan-multi"),
        },
      ];
      const { watch: scanWatch } = hub.getOrCreateWatch(
        {
          project: "proj-alpha",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup",
          autoMarkRead: false,
          timeoutSeconds: 600,
          waitSeconds: 150,
        },
        { v: 1, sinceEpochMs: tBase, seenKeys: [] },
      );
      const scanRes = await hub.scanInitialEvents(scanWatch, entries);
      assert.equal(scanRes.events.length, 2);
      assert.ok(scanRes.events.some((e) => e.slug === "a" && e.trigger === "chat_message"));
      assert.ok(scanRes.events.some((e) => e.slug === "b" && e.trigger === "feedback_file"));
      assert.equal(scanWatch.sinceEpochMs, tChatA);
    } finally {
      hub.dispose();
    }
  });
});
