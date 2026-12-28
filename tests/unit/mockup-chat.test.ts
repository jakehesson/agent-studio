import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  initBoardFile,
  registerProject,
} from "../../src/board/index.js";
import { dispatchToolCall } from "../../src/mcp/server.js";
import { createStudioServer } from "../../src/server/http-server.js";
import {
  appendMockupChatMessage,
  buildChatMessageRecord,
  extractMentionedAgentId,
  readMockupChatSummary,
} from "../../src/server/mockup-chat.js";
import {
  MockupStubError,
  createMockupStub,
  deriveMockupSlug,
  detectMockupStub,
  resolveMockupTarget,
  type MockupEntry,
} from "../../src/server/mockups.js";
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

function parseSseMockupFrames(buffer: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const rawBlock of buffer.split(/\r?\n\r?\n/)) {
    const lines = rawBlock.split(/\r?\n/);
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    if (eventName === "mockup" && dataLines.length > 0) {
      try {
        events.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
      } catch {
        // ignore partial frame
      }
    }
  }
  return events;
}

describe("S1-111: Addressable Mockup Session Chat, Sync & SSE", () => {
  let tmpDir: string;
  let tokenHome: string;
  let projADir: string;
  let projBDir: string;
  let origHome: string | undefined;
  let origPort: string | undefined;
  let origNoHttp: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-mockup-chat-"));
    tokenHome = path.join(tmpDir, "token-home");
    origHome = process.env.AGENT_STUDIO_HOME;
    origPort = process.env.AGENT_STUDIO_PORT;
    origNoHttp = process.env.AGENT_STUDIO_MCP_NO_HTTP;
    process.env.AGENT_STUDIO_HOME = path.join(tokenHome, ".agent-studio");

    projADir = path.join(tmpDir, "repo-alpha");
    projBDir = path.join(tmpDir, "repo-beta");

    await initBoardFile(path.join(projADir, "pipeline", "board.json"), {
      projectId: "alpha",
      suites: { smoke: ["CP0"] },
    });
    await initBoardFile(path.join(projBDir, "pipeline", "board.json"), {
      projectId: "beta",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      root: projADir,
      id: "alpha",
      title: "Alpha",
      setDefault: true,
    });
    registerProject({
      root: projBDir,
      id: "beta",
      title: "Beta",
    });

    await fs.mkdir(path.join(projADir, ".agent-team", "agents"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(projADir, ".agent-team", "team.yaml"),
      [
        "schemaVersion: 1",
        "project:",
        "  id: alpha",
        "  title: Alpha",
        "  description: Alpha project",
        "  mockupsDirs: [docs/mockups]",
        "targets: [antigravity]",
        "workflow:",
        "  boardPath: pipeline/board.json",
        "  stages: [ready, design, dev, test, done]",
        "roster:",
        "  - id: ux-designer",
        "    name: UX Designer",
        "    roleType: specialist",
        "    boardRole: ux",
        "    description: Designs mockups",
        "    promptFile: agents/ux-designer.md",
        "    capabilities: [read, edit]",
        "  - id: frontend-engineer",
        "    name: Frontend Engineer",
        "    roleType: specialist",
        "    boardRole: frontend",
        "    description: Builds UI",
        "    promptFile: agents/frontend-engineer.md",
        "    capabilities: [read, edit]",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(projADir, ".agent-team", "agents", "ux-designer.md"),
      "# UX Designer\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(projADir, ".agent-team", "agents", "frontend-engineer.md"),
      "# Frontend Engineer\n",
      "utf8",
    );

    const mockA1 = path.join(projADir, "docs", "mockups", "checkout-flow");
    const mockB1 = path.join(projBDir, "docs", "mockups", "checkout-flow");
    await fs.mkdir(mockA1, { recursive: true });
    await fs.mkdir(mockB1, { recursive: true });
    await fs.writeFile(
      path.join(mockA1, "mockup.html"),
      "<!doctype html><html><body><h1>Alpha Checkout</h1></body></html>\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(mockA1, "style.css"),
      "body { color: #eee; }\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(mockB1, "mockup.html"),
      "<!doctype html><html><body><h1>Beta Checkout</h1></body></html>\n",
      "utf8",
    );
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origHome;
    if (origPort === undefined) delete process.env.AGENT_STUDIO_PORT;
    else process.env.AGENT_STUDIO_PORT = origPort;
    if (origNoHttp === undefined) delete process.env.AGENT_STUDIO_MCP_NO_HTTP;
    else process.env.AGENT_STUDIO_MCP_NO_HTTP = origNoHttp;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. resolveMockupTarget matches canonical id, rel_path, and slug with strict workspace & project scoping", async () => {
    assert.equal(deriveMockupSlug("checkout-flow/mockup.html"), "checkout-flow");
    assert.equal(deriveMockupSlug("docs/mockups/hero/mockup.html"), "hero");
    assert.equal(deriveMockupSlug("design-mockup-v2.html"), "design-mockup-v2");

    const fileA = path.join(projADir, "docs", "mockups", "checkout-flow", "mockup.html");
    const fileB = path.join(projBDir, "docs", "mockups", "checkout-flow", "mockup.html");
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now());
    await fs.utimes(fileA, older, older);
    await fs.utimes(fileB, newer, newer);

    const entries: MockupEntry[] = [
      {
        id: "alpha/checkout-flow/mockup.html",
        slug: "checkout-flow",
        project: "alpha",
        project_name: "Alpha",
        rel_path: "checkout-flow/mockup.html",
        file_path: fileA,
        abs_dir: path.dirname(fileA),
      },
      {
        id: "beta/checkout-flow/mockup.html",
        slug: "checkout-flow",
        project: "beta",
        project_name: "Beta",
        rel_path: "checkout-flow/mockup.html",
        file_path: fileB,
        abs_dir: path.dirname(fileB),
      },
    ];

    assert.equal(
      resolveMockupTarget("alpha/checkout-flow/mockup.html", entries)?.id,
      "alpha/checkout-flow/mockup.html",
    );
    assert.equal(
      resolveMockupTarget("./docs/mockups/checkout-flow/mockup.html", entries, {
        projectId: "alpha",
      })?.id,
      "alpha/checkout-flow/mockup.html",
    );
    // Disambiguates slug by highest mtime when project unspecified
    assert.equal(
      resolveMockupTarget("checkout-flow", entries)?.id,
      "beta/checkout-flow/mockup.html",
    );
    // Disambiguates slug by project preference
    assert.equal(
      resolveMockupTarget("checkout-flow", entries, { projectId: "alpha" })?.id,
      "alpha/checkout-flow/mockup.html",
    );
    // Strict workspace containment never falls back outside workspace
    assert.equal(
      resolveMockupTarget("beta/checkout-flow/mockup.html", entries, {
        workspacePath: projADir,
      }),
      null,
    );
    assert.equal(
      resolveMockupTarget("checkout-flow", entries, {
        workspacePath: projADir,
      })?.id,
      "alpha/checkout-flow/mockup.html",
    );
  });

  it("2. GET /api/mockups?workspace=<dir> strictly scopes mockups and projects for embed=1", async () => {
    const emptyDir = path.join(tmpDir, "empty-adapters");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir, projBDir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      const unscoped = (await (await fetch(`${base}/api/mockups`)).json()) as {
        mockups: Array<{ id: string; project: string; slug: string; url: string }>;
        projects: Array<{ id: string }>;
      };
      assert.equal(unscoped.mockups.length, 2);
      assert.equal(unscoped.projects.length, 2);
      assert.ok(unscoped.mockups.every((m) => m.slug === "checkout-flow" && m.url.startsWith("/api/mockup-p/")));

      const scopedA = (await (
        await fetch(`${base}/api/mockups?workspace=${encodeURIComponent(projADir)}`)
      ).json()) as {
        mockups: Array<{ id: string; project: string }>;
        projects: Array<{ id: string }>;
      };
      assert.equal(scopedA.mockups.length, 1);
      assert.equal(scopedA.mockups[0]?.project, "alpha");
      assert.deepEqual(
        scopedA.projects.map((p) => p.id),
        ["alpha"],
      );
    } finally {
      await srv.close();
    }
  });

  it("3. Bidirectional CHAT.jsonl + FEEDBACK.md sync, idempotent legacy backfill, and concurrent lock safety", async () => {
    const emptyDir = path.join(tmpDir, "empty-adapters");
    const mockDir = path.join(projADir, "docs", "mockups", "checkout-flow");
    // Pre-seed legacy FEEDBACK.md before chat exists
    await fs.writeFile(
      path.join(mockDir, "FEEDBACK.md"),
      "\n## 2026-12-01T10:00:00Z (cover)\n\nLegacy note from before chat\n",
      "utf8",
    );

    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      // Legacy backfill appears idempotently with unreadByAgent=false
      const initChat = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}`,
        )
      ).json()) as {
        ok: boolean;
        messages: Array<{ id: string; text: string; kind: string; unreadByAgent: boolean }>;
        unreadCount: number;
      };
      assert.equal(initChat.ok, true);
      assert.equal(initChat.messages.length, 1);
      assert.equal(initChat.messages[0]?.kind, "feedback_note");
      assert.match(initChat.messages[0]?.id ?? "", /^mc_fb_/);
      assert.equal(initChat.messages[0]?.unreadByAgent, false);
      assert.equal(initChat.unreadCount, 0);

      // Concurrent Promise.all posts lose zero messages and sync to FEEDBACK.md without duplicating
      const posts = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          fetch(`${base}/api/mockups/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: "checkout-flow",
              workspace: projADir,
              text: `Concurrent note #${idx}`,
              viewport: "open",
            }),
          }),
        ),
      );
      assert.ok(posts.every((r) => r.status === 201));

      // Legacy POST /api/feedback writes to both FEEDBACK.md and CHAT.jsonl
      const legacyRes = await fetch(`${base}/api/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          note: "Legacy feedback endpoint note",
          view: "desktop",
        }),
      });
      assert.equal(legacyRes.status, 200);
      const legacyJson = (await legacyRes.json()) as {
        ok: boolean;
        delivery: string;
        feedback: string;
      };
      assert.equal(legacyJson.ok, true);
      assert.equal(legacyJson.delivery, "queued");
      assert.match(legacyJson.feedback, /Legacy feedback endpoint note/);
      assert.match(legacyJson.feedback, /Concurrent note #7/);

      // Re-reading chat does not duplicate any of the 9 new messages or the 1 legacy backfill
      const afterChat = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}`,
        )
      ).json()) as {
        messages: Array<{ text: string }>;
        unreadCount: number;
      };
      assert.equal(afterChat.messages.length, 10);
      assert.equal(afterChat.unreadCount, 9);
    } finally {
      await srv.close();
    }
  });

  it("4. Enforces checkPromptOrigin (403), path traversal (403), symlink rejection (403), and 64KB body cap (413)", async () => {
    const emptyDir = path.join(tmpDir, "empty-adapters");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      // Untrusted Origin -> 403
      const evilOriginRes = await fetch(`${base}/api/mockups/chat?id=checkout-flow`, {
        headers: { Origin: "https://evil.example.com" },
      });
      assert.equal(evilOriginRes.status, 403);

      // Path traversal -> 403
      const travRes = await fetch(`${base}/api/mockups/chat?id=../secrets`, {
        method: "GET",
      });
      assert.equal(travRes.status, 403);

      // 64 KB body cap -> 413
      const bigBody = JSON.stringify({
        id: "checkout-flow",
        text: "x".repeat(70 * 1024),
      });
      const bigRes = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bigBody,
      });
      assert.equal(bigRes.status, 413);

      // Symlink rejection -> 403 (skip gracefully only if OS blocks symlink creation without privileges)
      const mockDir = path.join(projADir, "docs", "mockups", "checkout-flow");
      const targetSecret = path.join(tmpDir, "secret.txt");
      await fs.writeFile(targetSecret, "top-secret\n", "utf8");
      const symPath = path.join(mockDir, "CHAT.jsonl");
      let symlinkCreated = false;
      try {
        await fs.symlink(targetSecret, symPath, "file");
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        const symRes = await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}`,
        );
        assert.equal(symRes.status, 403);
      }
    } finally {
      await srv.close();
    }
  });

  it("5. Extracts @agent mentions (ignoring emails) and returns prioritized availableTargets", async () => {
    assert.equal(
      extractMentionedAgentId("Contact user@example.com then @ux-designer please", [
        { agentId: "ux-designer", agentLabel: "UX Designer", source: "team_roster" },
      ]),
      "ux-designer",
    );
    assert.equal(
      extractMentionedAgentId("Email me at ux-designer@example.com", [
        { agentId: "ux-designer", agentLabel: "UX Designer", source: "team_roster" },
      ]),
      undefined,
    );

    const emptyDir = path.join(tmpDir, "empty-adapters");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      // Seed an active PushBus session for projA
      srv.aggregator.ingest([
        {
          id: "ev-sess-1",
          ts: new Date().toISOString(),
          epoch: Date.now() / 1000,
          ide: "antigravity",
          channel: "mcp",
          sessionId: "sess-alpha-live",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "message",
          summary: "Working on checkout-flow",
        },
      ]);

      // Post message with email + @frontend-engineer
      const postRes = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          text: "Ignore user@example.com; @frontend-engineer tighten spacing",
        }),
      });
      assert.equal(postRes.status, 201);
      const postJson = (await postRes.json()) as {
        message: { targetAgentId?: string };
      };
      assert.equal(postJson.message.targetAgentId, "frontend-engineer");

      const getChat = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}`,
        )
      ).json()) as {
        availableTargets: Array<{ agentId: string; source: string; sessionId?: string }>;
      };
      const ids = getChat.availableTargets.map((t) => t.agentId);
      assert.ok(ids.includes("ux-designer"));
      assert.ok(ids.includes("frontend-engineer"));
      const uxTarget = getChat.availableTargets.find((t) => t.agentId === "ux-designer");
      assert.equal(uxTarget?.sessionId, "sess-alpha-live");
    } finally {
      await srv.close();
    }
  });

  it("6. Smart hybrid delivery: auto-resolves single free-text prompt, queues on approval/multi-question unless answerPromptId provided", async () => {
    const emptyDir = path.join(tmpDir, "empty-adapters");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    process.env.AGENT_STUDIO_PORT = String(port);
    delete process.env.AGENT_STUDIO_MCP_NO_HTTP;

    try {
      // 6a. Single free-text ask_human with mockupId wakes when human posts in /api/mockups/chat
      const askPromise = dispatchToolCall(
        "ask_human",
        {
          title: "Review checkout header",
          questions: [{ question: "Should the header stick on scroll?" }],
          agentId: "ux-designer",
          workspace: projADir,
          project: "alpha",
          mockupId: "checkout-flow",
          timeoutSeconds: 15,
          waitSeconds: 10,
        },
        { cwd: projADir },
      );

      // Wait until prompt is registered
      let pendingPromptId = "";
      for (let i = 0; i < 40; i++) {
        const list = srv.aggregator.promptBridge.listPending({ mockupId: "checkout-flow" });
        if (list.length > 0) {
          pendingPromptId = list[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(pendingPromptId, "Expected pending prompt bound to checkout-flow");

      const replyRes = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          text: "Yes, make it sticky at 48px",
          viewport: "cover",
        }),
      });
      assert.equal(replyRes.status, 201);
      const replyJson = (await replyRes.json()) as {
        delivery: string;
        resolvedPrompt?: { id: string; status: string };
      };
      assert.equal(replyJson.delivery, "answered_prompt");
      assert.equal(replyJson.resolvedPrompt?.id, pendingPromptId);
      assert.equal(replyJson.resolvedPrompt?.status, "answered");

      const askRes = await askPromise;
      assert.equal(askRes.isError, undefined);
      assert.equal(
        (askRes.structuredContent as Record<string, unknown>)?.status,
        "answered",
      );
      assert.equal(
        (askRes.structuredContent as Record<string, unknown>)?.answerText,
        "Yes, make it sticky at 48px",
      );

      // 6b. Multi-question / approval prompt is NOT implicitly bypassed; queues unless answerPromptId given
      const approvalCreate = await srv.aggregator.promptBridge.createPrompt({
        title: "Approve color palette",
        kind: "approval",
        questions: [
          {
            id: "q1",
            question: "Pick palette",
            type: "single_select",
            options: [{ label: "Ocean" }, { label: "Slate" }],
          },
          {
            id: "q2",
            question: "Notes",
            type: "text",
          },
        ],
        agentId: "ux-designer",
        workspacePath: projADir,
        projectId: "alpha",
        mockupId: "alpha/checkout-flow/mockup.html",
      });
      assert.equal(approvalCreate.ok, true);
      if (!approvalCreate.ok) return;

      const queuedPost = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          text: "General comment while approval is open",
        }),
      });
      assert.equal(queuedPost.status, 201);
      const queuedJson = (await queuedPost.json()) as {
        delivery: string;
        message: { unreadByAgent: boolean };
      };
      assert.equal(queuedJson.delivery, "queued");
      assert.equal(queuedJson.message.unreadByAgent, true);
      assert.equal(
        srv.aggregator.promptBridge.getPrompt(approvalCreate.prompt.id)?.status,
        "pending",
      );

      // Explicit answerPromptId + answers resolves the multi-question prompt
      const explicitPost = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          text: "Ocean",
          answerPromptId: approvalCreate.prompt.id,
          answers: { q1: "Ocean", q2: "Ship it" },
        }),
      });
      assert.equal(explicitPost.status, 201);
      const explicitJson = (await explicitPost.json()) as {
        delivery: string;
        unreadCount: number;
        resolvedPrompt?: { id: string; status: string; answers?: Record<string, unknown> };
      };
      assert.equal(explicitJson.delivery, "answered_prompt");
      assert.equal(explicitJson.unreadCount, 0);
      assert.equal(explicitJson.resolvedPrompt?.status, "answered");
      assert.deepEqual(explicitJson.resolvedPrompt?.answers, {
        q1: "Ocean",
        q2: "Ship it",
      });
    } finally {
      await srv.close();
    }
  });

  it("7. Loop speed-up: ask_human immediately delivers queued feedback for free-text, attaches unreadFeedback on approval, and /read clears unread", async () => {
    // 7a. Offline / local fallback test (AGENT_STUDIO_MCP_NO_HTTP=1)
    process.env.AGENT_STUDIO_MCP_NO_HTTP = "1";
    const mockDir = path.join(projADir, "docs", "mockups", "checkout-flow");
    const entryRef = {
      id: "alpha/checkout-flow/mockup.html",
      slug: "checkout-flow",
      abs_dir: mockDir,
      scan_root: projADir,
    };
    await appendMockupChatMessage(
      entryRef,
      buildChatMessageRecord({
        mockupId: entryRef.id,
        slug: entryRef.slug,
        role: "human",
        text: "Move CTA above the fold",
        viewport: "cover",
        kind: "chat",
        delivery: "queued",
        unreadByAgent: true,
      }),
      { appendToFeedback: true },
    );

    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty", "brain"),
      claudeDir: path.join(tmpDir, "empty", "claude"),
      vscodeDir: path.join(tmpDir, "empty", "vscode"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
    });
    agg.touchMcpAppClient();

    try {
      // Approval prompt stays pending and attaches unreadFeedback
      const approvalCall = dispatchToolCall(
        "ask_human",
        {
          kind: "approval",
          title: "Approve final layout?",
          questions: [
            {
              question: "Ready to hand off?",
              type: "single_select",
              options: [{ label: "Approve" }, { label: "Revise" }],
            },
          ],
          agentId: "ux-designer",
          workspace: projADir,
          project: "alpha",
          mockupId: "checkout-flow",
          timeoutSeconds: 10,
          waitSeconds: 5,
        },
        { aggregator: agg, cwd: projADir },
      );

      let pendingApprovalId = "";
      for (let i = 0; i < 40; i++) {
        const list = agg.promptBridge.listPending({ mockupId: "checkout-flow" });
        if (list.length > 0) {
          pendingApprovalId = list[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(pendingApprovalId);
      const pendingPrompt = agg.promptBridge.getPrompt(pendingApprovalId);
      assert.equal(pendingPrompt?.unreadFeedback?.length, 1);
      assert.equal(
        pendingPrompt?.unreadFeedback?.[0]?.text,
        "Move CTA above the fold",
      );
      agg.promptBridge.answerPrompt(pendingApprovalId, { answerText: "Approve" });
      await approvalCall;

      // Re-seed unread message and test single free-text ask_human immediate delivery
      await appendMockupChatMessage(
        entryRef,
        buildChatMessageRecord({
          mockupId: entryRef.id,
          slug: entryRef.slug,
          role: "human",
          text: "Also round the corners to 12px",
          viewport: "desktop",
          kind: "chat",
          delivery: "queued",
          unreadByAgent: true,
        }),
        { appendToFeedback: true },
      );

      const quickRes = await dispatchToolCall(
        "ask_human",
        {
          title: "Any other notes?",
          questions: [{ question: "Feedback?" }],
          agentId: "ux-designer",
          workspace: projADir,
          project: "alpha",
          mockupId: "checkout-flow",
          timeoutSeconds: 10,
        },
        { aggregator: agg, cwd: projADir },
      );
      assert.equal(quickRes.isError, undefined);
      const sc = quickRes.structuredContent as {
        status: string;
        delivery: string;
        answerText: string;
        queuedMessages: Array<{ text: string }>;
      };
      assert.equal(sc.status, "answered");
      assert.equal(sc.delivery, "queued_feedback");
      assert.match(sc.answerText, /Also round the corners to 12px/);
      assert.equal(sc.queuedMessages.length, 1);

      const afterSummary = await readMockupChatSummary(entryRef);
      assert.equal(afterSummary.unreadCount, 0);
    } finally {
      agg.dispose();
    }

    // 7b. POST /api/mockups/chat/read clears unreadCount over HTTP
    const emptyDir = path.join(tmpDir, "empty-http");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          text: "Mark me read explicitly",
        }),
      });
      const readRes = await fetch(`${base}/api/mockups/chat/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          agentId: "ux-designer",
        }),
      });
      assert.equal(readRes.status, 200);
      const readJson = (await readRes.json()) as {
        ok: boolean;
        markedCount: number;
        unreadCount: number;
      };
      assert.equal(readJson.ok, true);
      assert.equal(readJson.markedCount, 1);
      assert.equal(readJson.unreadCount, 0);
    } finally {
      await srv.close();
    }
  });

  it("8. SSE event: mockup emits scoped asset & chat notifications without leaking watchers", async () => {
    const emptyDir = path.join(tmpDir, "empty-adapters");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir, projBDir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);

    const sseA = new AbortController();
    const sseB = new AbortController();
    assert.equal(srv.getActiveMockupWatcherCount?.(), 0);
    try {
      const respA = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projADir)}`,
        { signal: sseA.signal },
      );
      const respB = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projBDir)}`,
        { signal: sseB.signal },
      );
      assert.equal(respA.status, 200);
      assert.equal(respB.status, 200);

      const readerA = respA.body!.getReader();
      const readerB = respB.body!.getReader();
      const decoder = new TextDecoder();
      let bufA = "";
      let bufB = "";
      let pendingA: ReturnType<typeof readerA.read> | null = null;
      let pendingB: ReturnType<typeof readerB.read> | null = null;

      const pumpUntil = async (
        which: "A" | "B",
        predicate: (events: Array<Record<string, unknown>>) => boolean,
        timeoutMs = 5000,
      ): Promise<Array<Record<string, unknown>>> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const currentEvents = parseSseMockupFrames(which === "A" ? bufA : bufB);
          if (predicate(currentEvents)) return currentEvents;

          const reader = which === "A" ? readerA : readerB;
          let pending = which === "A" ? pendingA : pendingB;
          if (!pending) {
            pending = reader.read();
            if (which === "A") pendingA = pending;
            else pendingB = pending;
          }

          const winner = await Promise.race([
            pending.then((res) => ({ kind: "read" as const, res })),
            new Promise<{ kind: "tick" }>((r) =>
              setTimeout(() => r({ kind: "tick" }), 100),
            ),
          ]);
          if (winner.kind === "read") {
            if (which === "A") pendingA = null;
            else pendingB = null;
            if (winner.res.value) {
              const chunk = decoder.decode(winner.res.value, { stream: true });
              if (which === "A") bufA += chunk;
              else bufB += chunk;
            }
            if (winner.res.done) break;
          }
        }
        const finalEvents = parseSseMockupFrames(which === "A" ? bufA : bufB);
        if (predicate(finalEvents)) return finalEvents;
        throw new Error(`Timed out waiting for SSE mockup event on ${which}`);
      };

      // Initial state frame settles
      await pumpUntil("A", () => bufA.includes("event: state"));
      await pumpUntil("B", () => bufB.includes("event: state"));
      assert.ok((srv.getActiveMockupWatcherCount?.() ?? 0) > 0);

      // Modify CSS asset in projA -> emits reasons: ["asset"] to client A, NOT client B
      const cssPath = path.join(projADir, "docs", "mockups", "checkout-flow", "style.css");
      const future = new Date(Date.now() + 2000);
      await fs.writeFile(cssPath, "body { color: #0ff; background: #000; }\n", "utf8");
      await fs.utimes(cssPath, future, future);

      const eventsA1 = await pumpUntil("A", (evs) =>
        evs.some(
          (e) =>
            Array.isArray(e.reasons) &&
            (e.reasons as string[]).includes("asset") &&
            e.slug === "checkout-flow",
        ),
      );
      assert.ok(eventsA1.length >= 1);

      // Chat post in projA -> emits reasons: ["chat", "feedback"] without "asset"
      await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          text: "Live SSE chat ping",
        }),
      });
      const eventsA2 = await pumpUntil("A", (evs) =>
        evs.some(
          (e) =>
            Array.isArray(e.reasons) &&
            (e.reasons as string[]).includes("chat") &&
            !(e.reasons as string[]).includes("asset"),
        ),
      );
      assert.ok(eventsA2.length >= 2);

      // Client B (scoped to projB) must NOT have received any projA mockup events
      const bEvents = parseSseMockupFrames(bufB);
      assert.equal(
        bEvents.some((e) => e.projectId === "alpha"),
        false,
      );

      sseA.abort();
      sseB.abort();
      await readerA.cancel().catch(() => undefined);
      await readerB.cancel().catch(() => undefined);

      // Wait briefly for server req.on("close") drain and verify watchers drop to 0
      for (let i = 0; i < 20; i++) {
        if (srv.getActiveMockupWatcherCount?.() === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(srv.getActiveMockupWatcherCount?.(), 0);
    } finally {
      sseA.abort();
      sseB.abort();
      await srv.close();
      assert.equal(srv.getActiveMockupWatcherCount?.(), 0);
    }
    assert.equal(fsSync.existsSync(projADir), true);
  });

  it("9. open_studio accepts view='mockups' and mockupId with deepLinkPath", async () => {
    const res = await dispatchToolCall("open_studio", {
      view: "mockups",
      project: "alpha",
      workspace: projADir,
      mockupId: "checkout-flow",
      session: "sess-mock-1",
    });
    assert.equal(res.isError, undefined);
    const sc = res.structuredContent as Record<string, unknown>;
    assert.equal(sc.view, "mockups");
    assert.equal(sc.mockupId, "checkout-flow");
    assert.equal(sc.session, "sess-mock-1");
    assert.match(String(sc.deepLinkPath), /^\/\?tab=mockups/);
    assert.match(String(sc.deepLinkPath), /mockup=checkout-flow/);
    assert.match(String(sc.deepLinkPath), /session=sess-mock-1/);
  });

  it("10. Regression: onPromptChange SSE scopes shared slug by workspace & OPTIONS preflight enforces origin guard", async () => {
    // Make projB's checkout-flow newer than projA's so an unscoped slug lookup would pick beta
    const fileA = path.join(projADir, "docs", "mockups", "checkout-flow", "mockup.html");
    const fileB = path.join(projBDir, "docs", "mockups", "checkout-flow", "mockup.html");
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now() + 2000);
    await fs.utimes(fileA, older, older);
    await fs.utimes(fileB, newer, newer);

    const emptyDir = path.join(tmpDir, "empty-reg1");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir, projBDir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    const sseA = new AbortController();
    const sseB = new AbortController();
    try {
      // P2: OPTIONS preflight on /api/mockups/chat rejects untrusted Origin
      const optEvil = await fetch(`${base}/api/mockups/chat`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      });
      assert.equal(optEvil.status, 403);

      const respA = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projADir)}`,
        { signal: sseA.signal },
      );
      const respB = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projBDir)}`,
        { signal: sseB.signal },
      );
      const readerA = respA.body!.getReader();
      const readerB = respB.body!.getReader();
      const decoder = new TextDecoder();
      let bufA = "";
      let bufB = "";
      let pendingA: ReturnType<typeof readerA.read> | null = null;
      let pendingB: ReturnType<typeof readerB.read> | null = null;

      const waitBuf = async (
        which: "A" | "B",
        check: (buf: string) => boolean,
        timeoutMs = 4000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (check(which === "A" ? bufA : bufB)) return;
          const reader = which === "A" ? readerA : readerB;
          let pending = which === "A" ? pendingA : pendingB;
          if (!pending) {
            pending = reader.read();
            if (which === "A") pendingA = pending;
            else pendingB = pending;
          }
          const winner = await Promise.race([
            pending.then((res) => ({ kind: "read" as const, res })),
            new Promise<{ kind: "tick" }>((r) => setTimeout(() => r({ kind: "tick" }), 80)),
          ]);
          if (winner.kind === "read") {
            if (which === "A") pendingA = null;
            else pendingB = null;
            if (winner.res.value) {
              const chunk = decoder.decode(winner.res.value, { stream: true });
              if (which === "A") bufA += chunk;
              else bufB += chunk;
            }
            if (winner.res.done) break;
          }
        }
        throw new Error(`Timed out waiting for SSE buffer on ${which}`);
      };

      await waitBuf("A", (b) => b.includes("event: state"));
      await waitBuf("B", (b) => b.includes("event: state"));

      // Create prompt bound to shared slug "checkout-flow" in projA
      const created = await srv.aggregator.promptBridge.createPrompt({
        title: "Check Alpha slug isolation",
        questions: [{ question: "Looks good?" }],
        agentId: "ux-designer",
        workspacePath: projADir,
        projectId: "alpha",
        mockupId: "checkout-flow",
      });
      assert.equal(created.ok, true);

      await waitBuf("A", (b) =>
        parseSseMockupFrames(b).some(
          (e) =>
            Array.isArray(e.reasons) &&
            (e.reasons as string[]).includes("prompt") &&
            e.projectId === "alpha",
        ),
      );
      // Let any potential stray event settle on B briefly, then assert B got none
      await new Promise((r) => setTimeout(r, 250));
      const bMockupEvents = parseSseMockupFrames(bufB);
      assert.equal(
        bMockupEvents.some(
          (e) =>
            e.projectId === "alpha" ||
            (Array.isArray(e.reasons) && (e.reasons as string[]).includes("prompt")),
        ),
        false,
      );

      sseA.abort();
      sseB.abort();
      await readerA.cancel().catch(() => undefined);
      await readerB.cancel().catch(() => undefined);
    } finally {
      sseA.abort();
      sseB.abort();
      await srv.close();
    }
  });

  it("11. Regression: ide-aware target collection & sessionId resolution never masks active antigravity target behind stale claude-code chat_history", async () => {
    const emptyDir = path.join(tmpDir, "empty-reg2");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      // Seed prior claude-code agent message in CHAT.jsonl
      await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          role: "agent",
          authorId: "ux-designer",
          authorLabel: "UX Designer",
          sessionId: "sess-claude-old",
          ide: "claude-code",
          text: "Initial draft from Claude Code",
        }),
      });

      // Seed active Antigravity session for ux-designer in PushBus
      srv.aggregator.ingest([
        {
          id: "ev-agy-1",
          ts: new Date().toISOString(),
          epoch: Date.now() / 1000,
          ide: "antigravity",
          channel: "mcp",
          sessionId: "sess-agy-active",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "message",
          summary: "Active Antigravity UX session",
        },
      ]);

      // GET with ?ide=antigravity surfaces active antigravity session (not stale claude-code)
      const agyTargetsRes = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=antigravity`,
        )
      ).json()) as {
        availableTargets: Array<{
          agentId: string;
          ide?: string;
          sessionId?: string;
          source: string;
        }>;
      };
      const agyUx = agyTargetsRes.availableTargets.find(
        (t) => t.agentId === "ux-designer",
      );
      assert.ok(agyUx);
      assert.equal(agyUx.ide, "antigravity");
      assert.equal(agyUx.sessionId, "sess-agy-active");
      assert.equal(agyUx.source, "active_session");

      // GET without ide filter does not hide active antigravity target behind claude-code history
      const allTargetsRes = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}`,
        )
      ).json()) as {
        availableTargets: Array<{
          agentId: string;
          ide?: string;
          sessionId?: string;
          source: string;
        }>;
      };
      assert.ok(
        allTargetsRes.availableTargets.some(
          (t) =>
            t.agentId === "ux-designer" &&
            t.ide === "antigravity" &&
            t.sessionId === "sess-agy-active",
        ),
      );

      // POST with ide="antigravity" resolves sessionId to sess-agy-active, not sess-claude-old
      const postAgy = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          ide: "antigravity",
          text: "@ux-designer refine padding",
        }),
      });
      assert.equal(postAgy.status, 201);
      const postAgyJson = (await postAgy.json()) as {
        message: { sessionId?: string; targetAgentId?: string };
      };
      assert.equal(postAgyJson.message.targetAgentId, "ux-designer");
      assert.equal(postAgyJson.message.sessionId, "sess-agy-active");
    } finally {
      await srv.close();
    }
  });

  it("12. S1-114: SSE activity stream, /read sessionId/ide binding, and embed=1 IDE scoping", async () => {
    const emptyDir = path.join(tmpDir, "empty-s114-sse");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    const sseAll = new AbortController();
    const sseCopilot = new AbortController();
    try {
      const resAll = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projADir)}`,
        { signal: sseAll.signal },
      );
      const resCopilot = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projADir)}&ide=copilot-vscode`,
        { signal: sseCopilot.signal },
      );
      const readerAll = resAll.body!.getReader();
      const readerCopilot = resCopilot.body!.getReader();
      let bufAll = "";
      let bufCopilot = "";
      const dec = new TextDecoder();

      const pumpUntil = async (
        predicate: () => boolean,
        timeoutMs = 3000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate() && Date.now() < deadline) {
          await Promise.race([
            readerAll.read().then(({ value }) => {
              if (value) bufAll += dec.decode(value, { stream: true });
            }),
            readerCopilot.read().then(({ value }) => {
              if (value) bufCopilot += dec.decode(value, { stream: true });
            }),
            new Promise((r) => setTimeout(r, 40)),
          ]);
        }
      };

      // Post a human message to queue a note
      const postQueue = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          targetAgentId: "ux-designer",
          text: "Please increase CTA contrast",
        }),
      });
      assert.equal(postQueue.status, 201);
      const postQueueJson = (await postQueue.json()) as {
        activity?: { phase: string; unreadCount?: number };
      };
      assert.equal(postQueueJson.activity?.phase, "queued");
      assert.equal(postQueueJson.activity?.unreadCount, 1);

      // Agent consumes queued note via /api/mockups/chat/read with sessionId & ide
      const readRes = await fetch(`${base}/api/mockups/chat/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          sessionId: "sess-claude-114",
          ide: "claude-code",
        }),
      });
      assert.equal(readRes.status, 200);
      const readJson = (await readRes.json()) as {
        markedCount: number;
        activity?: {
          phase: string;
          active: boolean;
          headline: string;
          sessionId?: string;
          ide?: string;
        };
      };
      assert.equal(readJson.markedCount, 1);
      assert.equal(readJson.activity?.phase, "resumed");
      assert.equal(readJson.activity?.active, true);
      assert.equal(readJson.activity?.headline, "Picked up your feedback");
      assert.equal(readJson.activity?.sessionId, "sess-claude-114");
      assert.equal(readJson.activity?.ide, "claude-code");

      // PushBus tool_start transitions bound session/agent to working & emits SSE activity
      srv.aggregator.ingest([
        {
          id: "ev-cc-tool-1",
          ts: new Date().toISOString(),
          epoch: Date.now() / 1000,
          ide: "claude-code",
          channel: "hook",
          sessionId: "sess-claude-114",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "tool_start",
          toolName: "Edit",
          toolCallId: "tc-cc-1",
          summary: "Updating CTA button contrast",
        },
      ]);

      await pumpUntil(() =>
        parseSseMockupFrames(bufAll).some(
          (ev) =>
            Array.isArray(ev.reasons) &&
            ev.reasons.includes("activity") &&
            (ev.activity as { phase?: string } | undefined)?.phase === "working",
        ),
      );

      const allEvents = parseSseMockupFrames(bufAll);
      const workingEv = allEvents.find(
        (ev) =>
          (ev.activity as { phase?: string } | undefined)?.phase === "working",
      );
      assert.ok(workingEv, "Expected SSE mockup event with working activity");
      assert.equal(
        (workingEv.activity as { headline?: string }).headline,
        "Updating CTA button contrast",
      );

      // embed=1 IDE isolation: copilot-vscode SSE client must NOT receive claude-code activity
      const copilotEvents = parseSseMockupFrames(bufCopilot);
      assert.equal(
        copilotEvents.some(
          (ev) =>
            (ev.activity as { ide?: string } | undefined)?.ide === "claude-code",
        ),
        false,
      );

      // GET /api/mockups & GET /api/mockups/chat respect ?ide= scoping for activity
      const listAll = (await (
        await fetch(
          `${base}/api/mockups?workspace=${encodeURIComponent(projADir)}`,
        )
      ).json()) as {
        selected?: { activity?: { phase?: string; ide?: string } | null };
      };
      assert.equal(listAll.selected?.activity?.phase, "working");

      const chatCopilot = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=copilot-vscode`,
        )
      ).json()) as { activity?: unknown };
      assert.equal(chatCopilot.activity, null);
    } finally {
      sseAll.abort();
      sseCopilot.abort();
      await srv.close();
    }
  });

  it("13. S1-114: collectAvailableMockupTargets exposes live RichAgentNode status instead of undefined PushBus status", async () => {
    const emptyDir = path.join(tmpDir, "empty-s114-targets");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      srv.aggregator.ingest([
        {
          id: "ev-live-status-1",
          ts: new Date().toISOString(),
          epoch: Date.now() / 1000,
          ide: "antigravity",
          channel: "mcp",
          sessionId: "sess-live-target",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "tool_start",
          toolName: "write_to_file",
          toolCallId: "tc-live-1",
          summary: "Editing mockup",
        },
      ]);

      const chatRes = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=antigravity`,
        )
      ).json()) as {
        availableTargets: Array<{
          agentId: string;
          status?: string;
          source: string;
        }>;
      };
      const uxTarget = chatRes.availableTargets.find(
        (t) => t.agentId === "ux-designer",
      );
      assert.ok(uxTarget);
      assert.equal(uxTarget.source, "active_session");
      assert.equal(uxTarget.status, "WORKING");
    } finally {
      await srv.close();
    }
  });

  it("14. S1-114: POST /api/mockups/chat answering a pending prompt returns activity.phase='resumed' and emits SSE activity", async () => {
    const emptyDir = path.join(tmpDir, "empty-s114-prompt-ans");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    const sseAbort = new AbortController();
    try {
      const sseRes = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(projADir)}`,
        { signal: sseAbort.signal },
      );
      const reader = sseRes.body!.getReader();
      let sseBuf = "";
      const dec = new TextDecoder();
      let pendingRead: ReturnType<typeof reader.read> | null = null;
      const waitSse = async (
        predicate: (buf: string) => boolean,
        timeoutMs = 3000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate(sseBuf)) return;
          if (!pendingRead) {
            pendingRead = reader.read();
          }
          const winner = await Promise.race([
            pendingRead.then((r) => ({ kind: "read" as const, r })),
            new Promise<{ kind: "tick" }>((r) =>
              setTimeout(() => r({ kind: "tick" }), 40),
            ),
          ]);
          if (winner.kind === "read") {
            pendingRead = null;
            if (winner.r.value) {
              sseBuf += dec.decode(winner.r.value, { stream: true });
            }
            if (winner.r.done) break;
          }
        }
      };

      await waitSse((b) => b.includes("event: state"));

      const createRes = await srv.aggregator.promptBridge.createPrompt({
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        kind: "question",
        title: "Approve footer spacing?",
        questions: [
          { header: "Spacing", question: "Approve?", type: "text", options: [] },
        ],
        sessionId: "sess-prompt-114",
        ide: "claude-code",
        workspacePath: projADir,
        mockupId: "alpha/checkout-flow/mockup.html",
      });
      assert.equal(createRes.ok, true);
      assert.equal(createRes.prompt.status, "pending");

      const postAns = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          promptId: createRes.prompt.id,
          ide: "claude-code",
          text: "Looks good, ship it",
        }),
      });
      assert.equal(postAns.status, 201);
      const postAnsJson = (await postAns.json()) as {
        ok: boolean;
        delivery: string;
        activity?: {
          phase?: string;
          active?: boolean;
          headline?: string;
          lastTrigger?: string;
        };
      };
      assert.equal(postAnsJson.ok, true);
      assert.equal(postAnsJson.delivery, "answered_prompt");
      assert.equal(postAnsJson.activity?.phase, "resumed");
      assert.equal(postAnsJson.activity?.active, true);
      assert.equal(postAnsJson.activity?.headline, "Resumed after your reply");
      assert.equal(postAnsJson.activity?.lastTrigger, "prompt_answered");

      await waitSse((b) =>
        parseSseMockupFrames(b).some(
          (ev) =>
            Array.isArray(ev.reasons) &&
            ev.reasons.includes("activity") &&
            (ev.activity as { phase?: string } | undefined)?.phase === "resumed",
        ),
      );
      const matchedSse = parseSseMockupFrames(sseBuf).find(
        (ev) =>
          Array.isArray(ev.reasons) &&
          ev.reasons.includes("activity") &&
          (ev.activity as { phase?: string } | undefined)?.phase === "resumed",
      );
      assert.ok(matchedSse, "Expected SSE mockup event with reasons=['activity'] and phase='resumed'");
    } finally {
      sseAbort.abort();
      await srv.close();
    }
  });

  it("15. BUG-43: GET /api/mockups & GET /api/mockups/chat scope pending prompts by ide in embed=1 while allowing mcp", async () => {
    const emptyDir = path.join(tmpDir, "empty-bug43-prompt-scope");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      const ccPrompt = await srv.aggregator.promptBridge.createPrompt({
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        kind: "question",
        title: "Claude-only prompt",
        questions: [{ question: "Proceed?", type: "text", options: [] }],
        sessionId: "sess-cc-prompt",
        ide: "claude-code",
        workspacePath: projADir,
        mockupId: "alpha/checkout-flow/mockup.html",
      });
      assert.equal(ccPrompt.ok, true);

      // Matching IDE sees active_prompt / activePrompt
      const mockupsCc = (await (
        await fetch(
          `${base}/api/mockups?workspace=${encodeURIComponent(projADir)}&ide=claude-code`,
        )
      ).json()) as {
        selected?: { active_prompt?: { id: string } | null };
      };
      assert.equal(mockupsCc.selected?.active_prompt?.id, ccPrompt.prompt.id);

      const chatCc = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=claude-code`,
        )
      ).json()) as { activePrompt?: { id: string } | null };
      assert.equal(chatCc.activePrompt?.id, ccPrompt.prompt.id);

      // Mismatched embed=1 IDE MUST NOT see claude-code prompt
      const mockupsCopilot = (await (
        await fetch(
          `${base}/api/mockups?workspace=${encodeURIComponent(projADir)}&ide=copilot-vscode`,
        )
      ).json()) as {
        selected?: { active_prompt?: { id: string } | null };
      };
      assert.equal(mockupsCopilot.selected?.active_prompt ?? null, null);

      const chatCopilot = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=copilot-vscode`,
        )
      ).json()) as { activePrompt?: { id: string } | null };
      assert.equal(chatCopilot.activePrompt, null);

      // Shared ide="mcp" prompt IS visible across embed=1 IDEs
      const mcpPrompt = await srv.aggregator.promptBridge.createPrompt({
        agentId: "architect",
        agentLabel: "Architect",
        kind: "question",
        title: "MCP shared prompt",
        questions: [{ question: "Approve?", type: "text", options: [] }],
        sessionId: "prompt-mcp-shared",
        ide: "mcp",
        workspacePath: projADir,
        mockupId: "alpha/checkout-flow/mockup.html",
      });
      assert.equal(mcpPrompt.ok, true);

      const chatCopilotWithMcp = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=copilot-vscode`,
        )
      ).json()) as { activePrompt?: { id: string; ide?: string } | null };
      assert.equal(chatCopilotWithMcp.activePrompt?.id, mcpPrompt.prompt.id);
    } finally {
      await srv.close();
    }
  });

  it("16. BUG-43: collectAvailableMockupTargets preserves active WORKING status against older DONE sessions", async () => {
    const emptyDir = path.join(tmpDir, "empty-bug43-targets");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projADir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    try {
      const nowSec = Date.now() / 1000;
      // Older DONE session + newer WORKING session for same (ux-designer, antigravity)
      srv.aggregator.ingest([
        {
          id: "ev-old-1",
          ts: new Date((nowSec - 60) * 1000).toISOString(),
          epoch: nowSec - 60,
          ide: "antigravity",
          channel: "mcp",
          sessionId: "sess-agy-old-done",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "tool_start",
          toolName: "write_to_file",
          summary: "Old draft",
        },
        {
          id: "ev-old-2",
          ts: new Date((nowSec - 50) * 1000).toISOString(),
          epoch: nowSec - 50,
          ide: "antigravity",
          channel: "mcp",
          sessionId: "sess-agy-old-done",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "subagent_done",
          summary: "Finished old draft",
        },
        {
          id: "ev-new-1",
          ts: new Date(nowSec * 1000).toISOString(),
          epoch: nowSec,
          ide: "antigravity",
          channel: "mcp",
          sessionId: "sess-agy-new-work",
          workspacePath: projADir,
          projectId: "alpha",
          agentId: "ux-designer",
          agentLabel: "UX Designer",
          kind: "tool_start",
          toolName: "write_to_file",
          summary: "Active work",
        },
      ]);

      const chatRes = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=antigravity`,
        )
      ).json()) as {
        availableTargets: Array<{
          agentId: string;
          status?: string;
          sessionId?: string;
          source: string;
        }>;
      };
      const ux = chatRes.availableTargets.find((t) => t.agentId === "ux-designer");
      assert.ok(ux);
      assert.equal(ux.source, "active_session");
      assert.equal(ux.status, "WORKING");
      assert.equal(ux.sessionId, "sess-agy-new-work");

      // POST /api/feedback without active prompt updates mockupActivity to queued
      const fbRes = await fetch(`${base}/api/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "checkout-flow",
          workspace: projADir,
          note: "Check mobile header spacing",
        }),
      });
      assert.equal(fbRes.status, 200);
      const chatAfterFb = (await (
        await fetch(
          `${base}/api/mockups/chat?id=checkout-flow&workspace=${encodeURIComponent(projADir)}&ide=antigravity`,
        )
      ).json()) as { activity?: { phase?: string; unreadCount?: number } | null };
      assert.equal(chatAfterFb.activity?.phase, "queued");
      assert.equal(chatAfterFb.activity?.unreadCount, 1);
    } finally {
      await srv.close();
    }
  });

  it("17. S1-115: createMockupStub & detectMockupStub (XSS escape, traversal rejection, idempotency)", async () => {
    await assert.rejects(
      () => createMockupStub(projADir, { slug: "../evil" }),
      (err: unknown) => err instanceof MockupStubError && err.statusCode === 403,
    );
    await assert.rejects(
      () => createMockupStub(projADir, { slug: "a/b" }),
      (err: unknown) => err instanceof MockupStubError && err.statusCode === 403,
    );
    await assert.rejects(
      () => createMockupStub(projADir, { slug: "bad$slug!" }),
      (err: unknown) => err instanceof MockupStubError && err.statusCode === 400,
    );

    const created = await createMockupStub(projADir, {
      slug: "Onboarding Flow",
      title: `Onboarding <script>alert("xss")</script>`,
      summary: `Step 1 & "2" <img onerror=1>`,
    });
    assert.equal(created.created, true);
    assert.equal(created.slug, "onboarding-flow");
    assert.equal(created.isStub, true);
    assert.equal(created.relPath, "docs/mockups/onboarding-flow/mockup.html");
    assert.equal(await detectMockupStub(created.filePath), true);

    const html = await fs.readFile(created.filePath, "utf8");
    assert.match(html, /<!-- agent-studio:stub -->/);
    assert.match(html, /data-agent-studio-stub="true"/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
    assert.match(html, /prefers-color-scheme:\s*dark/);
    assert.match(html, /prefers-reduced-motion:\s*reduce/);

    // Repeat call is idempotent & does not overwrite
    const repeat = await createMockupStub(projADir, {
      slug: "onboarding-flow",
      title: "Different Title",
    });
    assert.equal(repeat.created, false);
    assert.equal(repeat.isStub, true);

    // Replace with real HTML (no stub marker) -> detectMockupStub clears and createMockupStub never overwrites
    const realHtml = "<!doctype html><html><body><h1>Real Mockup</h1></body></html>\n";
    await fs.writeFile(created.filePath, realHtml, "utf8");
    assert.equal(await detectMockupStub(created.filePath), false);

    // Also verify data-agent-studio-stub="true" alone counts as stub
    const dataAttrOnly = path.join(projADir, "docs", "mockups", "attr-only", "mockup.html");
    await fs.mkdir(path.dirname(dataAttrOnly), { recursive: true });
    await fs.writeFile(
      dataAttrOnly,
      `<!doctype html><html lang="en" data-agent-studio-stub="true"><body>Draft</body></html>`,
      "utf8",
    );
    assert.equal(await detectMockupStub(dataAttrOnly), true);

    const noOverwrite = await createMockupStub(projADir, { slug: "onboarding-flow" });
    assert.equal(noOverwrite.created, false);
    assert.equal(noOverwrite.isStub, false);
    assert.equal(await fs.readFile(created.filePath, "utf8"), realHtml);
  });

  it("18. S1-115: POST /api/mockups/stub, open_studio(createStub), IDE SSE scoping & empty mockupsDir watch", async () => {
    const emptyProjDir = path.join(tmpDir, "repo-empty-mocks");
    await initBoardFile(path.join(emptyProjDir, "pipeline", "board.json"), {
      projectId: "empty-mocks",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      root: emptyProjDir,
      id: "empty-mocks",
      title: "Empty Mocks",
    });
    await fs.mkdir(path.join(emptyProjDir, "docs", "mockups"), { recursive: true });

    const emptyDir = path.join(tmpDir, "empty-stub-srv");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [emptyProjDir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: tokenHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const fetch = createAuthedFetch(srv.authToken);
    const prevPort = process.env.AGENT_STUDIO_PORT;
    const prevNoHttp = process.env.AGENT_STUDIO_MCP_NO_HTTP;
    process.env.AGENT_STUDIO_PORT = String(port);
    delete process.env.AGENT_STUDIO_MCP_NO_HTTP;

    const acCc = new AbortController();
    const acAgy = new AbortController();
    let ccSseBuf = "";
    let agySseBuf = "";
    const ccStream = await fetch(
      `${base}/api/stream?workspace=${encodeURIComponent(emptyProjDir)}&ide=claude-code`,
      { signal: acCc.signal },
    );
    const agyStream = await fetch(
      `${base}/api/stream?workspace=${encodeURIComponent(emptyProjDir)}&ide=antigravity`,
      { signal: acAgy.signal },
    );
    assert.equal(ccStream.status, 200);
    assert.equal(agyStream.status, 200);
    const readLoop = async (
      stream: ReadableStream<Uint8Array> | null,
      append: (chunk: string) => void,
    ): Promise<void> => {
      if (!stream) return;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          append(dec.decode(value, { stream: true }));
        }
      } catch {
        // aborted on close
      }
    };
    const ccPump = readLoop(ccStream.body, (c) => { ccSseBuf += c; });
    const agyPump = readLoop(agyStream.body, (c) => { agySseBuf += c; });

    const waitFor = async (
      pred: () => boolean,
      label: string,
      timeoutMs = 3000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      await waitFor(
        () => ccSseBuf.includes("event: state") && agySseBuf.includes("event: state"),
        "initial SSE state frames",
      );
      assert.ok(
        (srv.getActiveMockupWatcherCount?.() ?? 0) > 0,
        "Expected empty mockupsDirs to be watched on initial SSE seed",
      );

      // 1. POST /api/mockups/stub creates stub (201) + emits IDE-scoped SSE
      const postRes = await fetch(`${base}/api/mockups/stub`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: emptyProjDir,
          project: "empty-mocks",
          slug: "billing-v2",
          title: "Billing V2",
          summary: "Invoice history",
          agentId: "ux-designer",
          ide: "claude-code",
        }),
      });
      assert.equal(postRes.status, 201);
      const postJson = (await postRes.json()) as {
        ok: boolean;
        created: boolean;
        mockup: { slug: string; is_stub?: boolean };
        activity?: { phase?: string; headline?: string; ide?: string } | null;
      };
      assert.equal(postJson.ok, true);
      assert.equal(postJson.created, true);
      assert.equal(postJson.mockup.slug, "billing-v2");
      assert.equal(postJson.mockup.is_stub, true);
      assert.equal(postJson.activity?.phase, "working");
      assert.equal(postJson.activity?.headline, "Drafting initial mockup…");

      await waitFor(
        () =>
          parseSseMockupFrames(ccSseBuf).some((e) => e.slug === "billing-v2") &&
          parseSseMockupFrames(agySseBuf).some((e) => e.slug === "billing-v2"),
        "billing-v2 stub SSE frames",
      );
      const ccEvents = parseSseMockupFrames(ccSseBuf);
      const ccStubEv = ccEvents.find((e) => e.slug === "billing-v2");
      assert.ok(ccStubEv);
      assert.equal(ccStubEv.is_stub, true);
      assert.deepEqual(ccStubEv.reasons, ["list", "asset", "activity"]);
      assert.ok(ccStubEv.activity);

      // Antigravity SSE client must NOT receive claude-code activity (embed=1 IDE scoping)
      const agyEvents = parseSseMockupFrames(agySseBuf);
      const agyStubEv = agyEvents.find((e) => e.slug === "billing-v2");
      assert.ok(agyStubEv);
      assert.equal(agyStubEv.is_stub, true);
      assert.equal(agyStubEv.activity, undefined);
      assert.deepEqual(agyStubEv.reasons, ["list", "asset"]);

      // BUG-44 regression: GET /api/mockups/chat includes mockup.is_stub === true while stub, false after real HTML
      const chatStubRes = (await (
        await fetch(
          `${base}/api/mockups/chat?id=billing-v2&workspace=${encodeURIComponent(emptyProjDir)}`,
        )
      ).json()) as { ok: boolean; mockup: { is_stub?: boolean } };
      assert.equal(chatStubRes.ok, true);
      assert.equal(chatStubRes.mockup.is_stub, true);

      // 2. Idempotent repeat returns 200 and created: false
      const repeatRes = await fetch(`${base}/api/mockups/stub`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: emptyProjDir,
          project: "empty-mocks",
          slug: "billing-v2",
        }),
      });
      assert.equal(repeatRes.status, 200);
      const repeatJson = (await repeatRes.json()) as { created: boolean };
      assert.equal(repeatJson.created, false);

      // 3. open_studio({ view: "mockups", mockupId, createStub: true }) hits HTTP & returns metadata
      const mcpRes = await dispatchToolCall("open_studio", {
        view: "mockups",
        project: "empty-mocks",
        workspace: emptyProjDir,
        mockupId: "mcp-stub-flow",
        createStub: true,
        title: "MCP Stub Flow",
        agentId: "ux-designer",
        ide: "claude-code",
      });
      assert.equal(mcpRes.isError, undefined);
      const sc = mcpRes.structuredContent as Record<string, unknown>;
      assert.equal(sc.stubCreated, true);
      assert.equal(sc.isStub, true);
      assert.match(String(sc.mockupPath), /mcp-stub-flow\/mockup\.html$/);
      assert.match(String(sc.deepLinkPath), /^\/\?tab=mockups/);

      // 4. Direct native file write inside initially-empty docs/mockups triggers watcher SSE immediately
      const nativeDir = path.join(emptyProjDir, "docs", "mockups", "native-stub");
      await fs.mkdir(nativeDir, { recursive: true });
      await fs.writeFile(
        path.join(nativeDir, "mockup.html"),
        "<!-- agent-studio:stub -->\n<!doctype html><html><body>Drafting…</body></html>\n",
        "utf8",
      );
      const waitForNative = async (): Promise<Record<string, unknown> | undefined> => {
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const found = parseSseMockupFrames(ccSseBuf).find(
            (e) => e.slug === "native-stub",
          );
          if (found) return found;
          await new Promise((r) => setTimeout(r, 80));
        }
        return undefined;
      };
      const nativeEv = await waitForNative();
      assert.ok(nativeEv, "Expected native stub write to emit SSE via pre-seeded dir watcher");
      assert.equal(nativeEv.is_stub, true);
      assert.equal((nativeEv.activity as { phase?: string } | undefined)?.phase, "working");

      // Replace stub with real HTML -> is_stub flips false via SSE & GET /api/mockups/chat
      await fs.writeFile(
        path.join(nativeDir, "mockup.html"),
        "<!doctype html><html><body><h1>Real Interactive Mockup</h1></body></html>\n",
        "utf8",
      );
      const waitForReal = async (): Promise<Record<string, unknown> | undefined> => {
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const found = parseSseMockupFrames(ccSseBuf).find(
            (e) => e.slug === "native-stub" && e.is_stub === false,
          );
          if (found) return found;
          await new Promise((r) => setTimeout(r, 80));
        }
        return undefined;
      };
      const realEv = await waitForReal();
      assert.ok(realEv, "Expected replacing stub with real HTML to emit is_stub: false");

      const chatRealRes = (await (
        await fetch(
          `${base}/api/mockups/chat?id=native-stub&workspace=${encodeURIComponent(emptyProjDir)}`,
        )
      ).json()) as { ok: boolean; mockup: { is_stub?: boolean } };
      assert.equal(chatRealRes.ok, true);
      assert.equal(chatRealRes.mockup.is_stub, false);

      // 5. POST /api/mockups/stub on existing real mockup returns 200 without noisy SSE
      const sseCountBeforeRealRepeat = parseSseMockupFrames(ccSseBuf).length;
      const realRepeatRes = await fetch(`${base}/api/mockups/stub`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: emptyProjDir,
          project: "empty-mocks",
          slug: "native-stub",
        }),
      });
      assert.equal(realRepeatRes.status, 200);
      const realRepeatJson = (await realRepeatRes.json()) as {
        created: boolean;
        mockup: { is_stub?: boolean };
      };
      assert.equal(realRepeatJson.created, false);
      assert.equal(realRepeatJson.mockup.is_stub, false);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        parseSseMockupFrames(ccSseBuf).length,
        sseCountBeforeRealRepeat,
      );

      // 6. open_studio local fallback resolves existing non-standard mockup path without duplicate stub
      const nonStdFile = path.join(emptyProjDir, "design-mockup-legacy.html");
      await fs.writeFile(
        nonStdFile,
        "<!doctype html><html><body>Legacy Mockup</body></html>\n",
        "utf8",
      );
      process.env.AGENT_STUDIO_MCP_NO_HTTP = "1";
      const legacyMcpRes = await dispatchToolCall("open_studio", {
        view: "mockups",
        project: "empty-mocks",
        workspace: emptyProjDir,
        mockupId: "design-mockup-legacy",
        createStub: true,
      });
      assert.equal(legacyMcpRes.isError, undefined);
      const legacySc = legacyMcpRes.structuredContent as Record<string, unknown>;
      assert.equal(legacySc.stubCreated, false);
      assert.equal(legacySc.isStub, false);
      assert.equal(legacySc.mockupPath, "design-mockup-legacy.html");
      assert.equal(
        fsSync.existsSync(
          path.join(emptyProjDir, "docs", "mockups", "design-mockup-legacy", "mockup.html"),
        ),
        false,
      );

      // 7. S1-188: controls.json write emits reasons: ["controls"] without "asset", and PUT /api/mockups/controls emits ["list", "controls"]
      const sseCountBeforeControls = parseSseMockupFrames(ccSseBuf).length;
      await fs.writeFile(
        path.join(nativeDir, "controls.json"),
        JSON.stringify({
          schemaVersion: 1,
          title: "Preview Controls",
          controls: [{ id: "theme", label: "Theme", type: "toggle", default: false }],
        }),
        "utf8",
      );
      await waitFor(
        () =>
          parseSseMockupFrames(ccSseBuf)
            .slice(sseCountBeforeControls)
            .some(
              (e) =>
                e.slug === "native-stub" &&
                Array.isArray(e.reasons) &&
                e.reasons.includes("controls") &&
                !e.reasons.includes("asset"),
            ),
        "controls.json FS controls SSE event",
      );

      const sseCountBeforePutControls = parseSseMockupFrames(ccSseBuf).length;
      const putCtrlRes = await fetch(`${base}/api/mockups/controls`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mockupId: "native-stub",
          workspace: emptyProjDir,
          controls: {
            schemaVersion: 1,
            title: "Updated Controls",
            controls: [{ id: "dense", label: "Dense", type: "toggle", default: true }],
          },
        }),
      });
      assert.equal(putCtrlRes.status, 200);
      await waitFor(
        () =>
          parseSseMockupFrames(ccSseBuf)
            .slice(sseCountBeforePutControls)
            .some(
              (e) =>
                e.slug === "native-stub" &&
                Array.isArray(e.reasons) &&
                e.reasons.includes("controls") &&
                !e.reasons.includes("asset"),
            ),
        "PUT /api/mockups/controls SSE event",
      );
    } finally {
      acCc.abort();
      acAgy.abort();
      await Promise.allSettled([ccPump, agyPump]);
      if (prevPort === undefined) delete process.env.AGENT_STUDIO_PORT;
      else process.env.AGENT_STUDIO_PORT = prevPort;
      if (prevNoHttp === undefined) delete process.env.AGENT_STUDIO_MCP_NO_HTTP;
      else process.env.AGENT_STUDIO_MCP_NO_HTTP = prevNoHttp;
      await srv.close();
    }
  });
});
