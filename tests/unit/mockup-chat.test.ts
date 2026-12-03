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
  deriveMockupSlug,
  resolveMockupTarget,
  type MockupEntry,
} from "../../src/server/mockups.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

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
  let projADir: string;
  let projBDir: string;
  let origHome: string | undefined;
  let origPort: string | undefined;
  let origNoHttp: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-mockup-chat-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    origPort = process.env.AGENT_STUDIO_PORT;
    origNoHttp = process.env.AGENT_STUDIO_MCP_NO_HTTP;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, "studio-home");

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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    try {
      const unscoped = (await (await fetch(`${base}/api/mockups`)).json()) as {
        mockups: Array<{ id: string; project: string; slug: string; url: string }>;
        projects: Array<{ id: string }>;
      };
      assert.equal(unscoped.mockups.length, 2);
      assert.equal(unscoped.projects.length, 2);
      assert.ok(unscoped.mockups.every((m) => m.slug === "checkout-flow" && m.url.includes("/api/mockup?id=")));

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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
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
});
