import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initBoardFile, registerProject } from "../../src/board/index.js";
import { runHookEmit } from "../../src/cli/commands/hook-emit.js";
import { PendingHumanPromptSchema } from "../../src/schema/telemetry.js";
import { createStudioServer } from "../../src/server/index.js";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CopilotVSCodeAdapter,
  TelemetryAggregator,
  buildSessionSnapshot,
  type EnrichedEvent,
} from "../../src/telemetry/index.js";
import { isCopilotToolAwaitingConfirmation } from "../../src/telemetry/adapters/copilot-vscode.js";

describe("S1-66: Pending Human Prompts & Waiting Detection", () => {
  let tmpDir: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-chat-prompts-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, "studio-home");
  });

  afterEach(async () => {
    if (origHome === undefined) {
      delete process.env.AGENT_STUDIO_HOME;
    } else {
      process.env.AGENT_STUDIO_HOME = origHome;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("Antigravity: parses ask_question (single + multi-select + Recommended), notify_user BlockedOnUser, and full chat incl. pre-tool content & subagent chat", async () => {
    const brainDir = path.join(tmpDir, "brain");
    const rootCid = "11111111-aaaa-bbbb-cccc-111111111111";
    const childCid = "22222222-aaaa-bbbb-cccc-222222222222";

    const mkLog = async (cid: string, rows: unknown[]): Promise<void> => {
      const p = path.join(
        brainDir,
        cid,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(
        p,
        rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
        "utf8",
      );
    };

    const bigOutput = "L".repeat(2000);
    await mkLog(rootCid, [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-26T10:00:00Z",
        content: "Active Workspaces:\n- c:/Projects/ChatApp\nImplement chat drawer",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T10:00:02Z",
        thinking: "I should read the schema first and delegate backend work.",
        content: "Reading schema and delegating backend tasks.",
        tool_calls: [
          {
            name: "view_file",
            args: { AbsolutePath: '"c:/Projects/ChatApp/src/schema.ts"' },
          },
          {
            name: "invoke_subagent",
            args: {
              TypeName: '"backend-engineer"',
              Role: '"Backend Engineer"',
              Prompt: '"Build /api/chat endpoint"',
            },
          },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T10:00:03Z",
        content: bigOutput,
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T10:00:04Z",
        content: `Created the following subagent: {"conversationId": "${childCid}"}`,
      },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T10:00:10Z",
        content: "I have two questions before continuing.",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: JSON.stringify([
                {
                  question: "Which transport should we prefer?",
                  options: ["SSE (Recommended)", "WebSocket", "Long polling"],
                  is_multi_select: false,
                },
                {
                  question: "Which IDEs should be enabled?",
                  options: ["Antigravity", "Claude Code", "VS Code Copilot"],
                  is_multi_select: true,
                },
              ]),
            },
          },
        ],
      },
    ]);

    await mkLog(childCid, [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-26T10:00:05Z",
        content: `[Message] sender=${rootCid} content=Build /api/chat endpoint`,
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T10:00:07Z",
        thinking: "Checking http-server.ts routes.",
        content: "Adding /api/chat handler.",
        tool_calls: [
          {
            name: "send_message",
            args: {
              Recipient: `"${rootCid}"`,
              Message: '"API route implemented."',
            },
          },
        ],
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T10:00:08Z",
        content: "Backend complete.",
      },
    ]);

    const adapter = new AntigravityAdapter({ brainDir });
    const discovered = await adapter.discoverSessions();
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]?.waitingOn, "user");
    assert.equal(discovered[0]?.pendingQuestionCount, 2);
    assert.ok(discovered[0]?.waitingSummary?.includes("Which transport"));

    const events = await adapter.parseSession(discovered[0]!);
    const snap = buildSessionSnapshot(events, {
      sessionId: rootCid,
      ide: "antigravity",
      nowEpochSec: Date.parse("2026-11-26T10:00:15Z") / 1000,
    });

    assert.equal(snap.status, "WAITING");
    assert.equal(snap.waitingOn, "user");
    assert.equal(snap.pendingPrompts?.length, 1);
    const rootNode = snap.agents.find((a) => a.id === "root");
    const prompt = rootNode?.pendingPrompt;
    assert.ok(prompt);
    PendingHumanPromptSchema.parse(prompt);
    assert.equal(prompt.kind, "question");
    assert.equal(prompt.blockingToolCall, true);
    assert.equal(prompt.questions.length, 2);
    assert.equal(prompt.questions[0]?.type, "single_select");
    assert.equal(prompt.questions[0]?.allowCustomInput, true);
    assert.deepEqual(prompt.questions[0]?.options, [
      { label: "SSE", recommended: true },
      { label: "WebSocket" },
      { label: "Long polling" },
    ]);
    assert.equal(prompt.questions[1]?.type, "multi_select");
    assert.deepEqual(prompt.options, [
      { label: "SSE", recommended: true },
      { label: "WebSocket" },
      { label: "Long polling" },
    ]);

    // notify_user with BlockedOnUser: "true" -> waitingReason: "user" + single text question
    const notifyCid = "33333333-aaaa-bbbb-cccc-333333333333";
    await mkLog(notifyCid, [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-26T10:05:00Z",
        content: "Review plan",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T10:05:02Z",
        tool_calls: [
          {
            name: "notify_user",
            args: {
              Message: '"Please approve the implementation plan in plan.md."',
              BlockedOnUser: '"true"',
            },
          },
        ],
      },
    ]);
    const notifySessions = await adapter.discoverSessions();
    const notifyDisc = notifySessions.find((s) => s.sessionId === notifyCid)!;
    assert.equal(notifyDisc.waitingOn, "user");
    assert.equal(notifyDisc.pendingQuestionCount, 1);
    const notifySnap = buildSessionSnapshot(await adapter.parseSession(notifyDisc), {
      sessionId: notifyCid,
      ide: "antigravity",
      nowEpochSec: Date.parse("2026-11-26T10:05:05Z") / 1000,
    });
    assert.equal(notifySnap.status, "WAITING");
    assert.equal(notifySnap.waitingOn, "user");
    const nPrompt = notifySnap.agents.find((a) => a.id === "root")?.pendingPrompt;
    assert.ok(nPrompt);
    assert.equal(nPrompt.kind, "question");
    assert.equal(nPrompt.blockingToolCall, false);
    assert.equal(nPrompt.questions[0]?.type, "text");
    assert.match(nPrompt.questions[0]?.question ?? "", /approve the implementation plan/i);
  });

  it("Claude Code: AskUserQuestion normalization, hook-emit PreToolUse fix, and full chat extraction", async () => {
    const claudeDir = path.join(tmpDir, "claude-projects");
    const projFolder = path.join(claudeDir, "C--Projects-DemoApp");
    const sessId = "cccc1111-2222-3333-4444-555566667777";
    await fs.mkdir(path.join(projFolder, sessId, "subagents"), { recursive: true });

    const mainRows = [
      {
        type: "user",
        uuid: "u1",
        sessionId: sessId,
        cwd: "C:\\Projects\\DemoApp",
        timestamp: "2026-11-26T11:00:00Z",
        message: { role: "user", content: "Inspect auth and ask about token TTL" },
      },
      {
        type: "assistant",
        uuid: "a1",
        sessionId: sessId,
        timestamp: "2026-11-26T11:00:01Z",
        message: {
          id: "msg_1",
          role: "assistant",
          stop_reason: null,
          content: [{ type: "thinking", thinking: "Need to inspect auth.ts first" }],
        },
      },
      {
        type: "assistant",
        uuid: "a2",
        sessionId: sessId,
        timestamp: "2026-11-26T11:00:02Z",
        message: {
          id: "msg_1",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            { type: "text", text: "Checking auth.ts and spawning reviewer." },
            {
              type: "tool_use",
              id: "tu_read",
              name: "Read",
              input: { file_path: "src/auth.ts" },
            },
            {
              type: "tool_use",
              id: "tu_agent",
              name: "Agent",
              input: {
                subagent_type: "reviewer",
                name: "Code Reviewer",
                prompt: "Audit token TTL",
              },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "u2",
        sessionId: sessId,
        timestamp: "2026-11-26T11:00:05Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_read",
              content: [{ type: "text", text: "export const TTL = 3600;" }],
            },
            {
              type: "tool_result",
              tool_use_id: "tu_agent",
              content: "Verified TTL usage.",
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "a3",
        sessionId: sessId,
        timestamp: "2026-11-26T11:00:06Z",
        message: {
          id: "msg_2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_ask",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    header: "Token TTL",
                    question: "Which session TTL should we configure?",
                    multiSelect: false,
                    options: [
                      { label: "1 hour", description: "Default security posture" },
                      { label: "24 hours", description: "Longer convenience" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    ];
    await fs.writeFile(
      path.join(projFolder, `${sessId}.jsonl`),
      mainRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const subRows = [
      {
        type: "user",
        uuid: "su0",
        sessionId: sessId,
        timestamp: "2026-11-26T11:00:03Z",
        message: { role: "user", content: "Audit token TTL" },
      },
      {
        type: "assistant",
        uuid: "sa1",
        sessionId: sessId,
        timestamp: "2026-11-26T11:00:04Z",
        message: {
          id: "smsg_1",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "TTL is currently 3600s." }],
        },
      },
    ];
    await fs.writeFile(
      path.join(projFolder, sessId, "subagents", "agent-rev1.jsonl"),
      subRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new ClaudeCodeAdapter({ projectsDir: claudeDir });
    const discovered = await adapter.discoverSessions();
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]?.waitingOn, "user");
    assert.equal(discovered[0]?.pendingQuestionCount, 1);
    assert.equal(discovered[0]?.waitingSummary, "Token TTL");

    const snap = buildSessionSnapshot(await adapter.parseSession(discovered[0]!), {
      sessionId: sessId,
      ide: "claude-code",
      nowEpochSec: Date.parse("2026-11-26T11:00:08Z") / 1000,
    });
    const prompt = snap.agents.find((a) => a.id === "root")?.pendingPrompt;
    assert.ok(prompt);
    assert.equal(prompt.title, "Token TTL");
    assert.equal(prompt.questions[0]?.type, "single_select");
    assert.equal(prompt.questions[0]?.allowCustomInput, true);
    assert.equal(prompt.questions[0]?.options[0]?.description, "Default security posture");

    // hook-emit PreToolUse fix for AskUserQuestion / ask_question / vscode_askQuestions / ask_questions
    const hookDir = path.join(tmpDir, "hook-proj");
    await fs.mkdir(hookDir, { recursive: true });
    for (const toolName of [
      "AskUserQuestion",
      "ask_question",
      "vscode_askQuestions",
      "ask_questions",
    ]) {
      const hookRes = await runHookEmit(
        ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", hookDir],
        {
          stdinText: JSON.stringify({
            session_id: `hook-${toolName}`,
            tool_name: toolName,
            tool_use_id: `call-${toolName}`,
            tool_input: {
              questions: [
                {
                  question: `Confirm ${toolName}?`,
                  options: [{ label: "Yes" }, { label: "No" }],
                },
              ],
            },
          }),
          fetchImpl: (async () => {
            throw new Error("offline");
          }) as typeof fetch,
        },
      );
      assert.equal(hookRes.event?.kind, "tool_start");
      assert.equal(hookRes.event?.waitingReason, "user");
      const hookSnap = buildSessionSnapshot([hookRes.event!], {
        sessionId: `hook-${toolName}`,
        ide: "claude-code",
      });
      assert.equal(hookSnap.status, "WAITING");
      assert.equal(hookSnap.waitingOn, "user");
      assert.equal(
        hookSnap.pendingPrompts?.[0]?.questions[0]?.question,
        `Confirm ${toolName}?`,
      );
    }
  });

  it("VS Code Copilot: questionCarousel open vs suppressed, vscode_askQuestions merge, approval kind, events.jsonl ask_questions, and chat extraction", async () => {
    const storageDir = path.join(tmpDir, "vscode-storage");
    const wsHash = path.join(storageDir, "ws1");
    const chatDir = path.join(wsHash, "chatSessions");
    const transcriptsDir = path.join(wsHash, "GitHub.copilot-chat", "transcripts");
    await fs.mkdir(chatDir, { recursive: true });
    await fs.mkdir(transcriptsDir, { recursive: true });
    await fs.writeFile(
      path.join(wsHash, "workspace.json"),
      JSON.stringify({ folder: "file:///c%3A/Projects/VscChat" }),
      "utf8",
    );

    const baseMs = Date.parse("2026-11-26T12:00:00Z");

    // 1. Open vscode_askQuestions + merged questionCarousel
    const mergedSession = {
      sessionId: "vsc-merged-open",
      creationDate: baseMs,
      requests: [
        {
          requestId: "r1",
          timestamp: baseMs,
          message: { text: "Configure database in [](file:///c%3A/Projects/VscChat/db.ts)" },
          response: [
            { kind: "thinking", value: "Checking DB options" },
            { kind: "markdownContent", value: "Please pick a database engine." },
            {
              kind: "toolInvocationSerialized",
              toolId: "vscode_askQuestions",
              toolCallId: "ask-1",
              isComplete: false,
              invocationMessage: "Ask DB choice",
            },
            {
              kind: "questionCarousel",
              toolCallId: "ask-1",
              questions: [
                {
                  id: "q-db",
                  title: "Database",
                  message: "Which DB engine?",
                  type: "singleSelect",
                  allowFreeformInput: true,
                  options: [
                    { id: "pg", label: "Postgres (Recommended)", value: "postgres" },
                    { id: "sq", label: "SQLite", value: "sqlite" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    await fs.writeFile(
      path.join(chatDir, "vsc-merged-open.json"),
      JSON.stringify(mergedSession),
      "utf8",
    );

    // 2. Answered/suppressed questionCarousel variants (isUsed, data, preceded by complete ask, followed by response/completedAt)
    const suppressedSession = {
      sessionId: "vsc-suppressed",
      creationDate: baseMs + 10_000,
      requests: [
        {
          requestId: "rs1",
          timestamp: baseMs + 10_000,
          message: { text: "Run migration" },
          response: [
            {
              kind: "toolInvocationSerialized",
              toolId: "vscode_askQuestions",
              toolCallId: "ask-done",
              isComplete: true,
              pastTenseMessage: "Answered",
            },
            {
              kind: "questionCarousel",
              isUsed: true,
              data: { q1: "yes" },
              questions: [{ message: "Proceed?", type: "singleSelect", options: [{ label: "Yes" }] }],
            },
            {
              kind: "questionCarousel",
              questions: [{ message: "Trailing response follows", type: "text" }],
            },
            {
              kind: "markdownContent",
              value: "Migration completed.",
            },
          ],
          modelState: { value: 1, completedAt: baseMs + 15_000 },
        },
      ],
    };
    await fs.writeFile(
      path.join(chatDir, "vsc-suppressed.json"),
      JSON.stringify(suppressedSession),
      "utf8",
    );

    // 3. Approval pending (toolInvocationSerialized isComplete:false && isConfirmed:false)
    const approvalSession = {
      sessionId: "vsc-approval",
      creationDate: baseMs + 20_000,
      requests: [
        {
          requestId: "ra1",
          timestamp: baseMs + 20_000,
          message: { text: "Deploy build" },
          response: [
            {
              kind: "toolInvocationSerialized",
              toolId: "run_in_terminal",
              toolCallId: "term-approve-1",
              isComplete: false,
              isConfirmed: false,
              invocationMessage: "Run npm run deploy?",
            },
          ],
        },
      ],
    };
    await fs.writeFile(
      path.join(chatDir, "vsc-approval.json"),
      JSON.stringify(approvalSession),
      "utf8",
    );

    // 4. transcripts/events.jsonl with ask_questions + tool.execution_complete
    const trEventsPath = path.join(transcriptsDir, "tr-ask.jsonl");
    const trRows = [
      {
        type: "session.start",
        timestamp: "2026-11-26T12:01:00Z",
        data: { sessionId: "vsc-tr-ask" },
      },
      {
        type: "user.message",
        timestamp: "2026-11-26T12:01:01Z",
        data: { content: "Check [](file:///c%3A/Projects/VscChat/index.ts)" },
      },
      {
        type: "assistant.message",
        timestamp: "2026-11-26T12:01:02Z",
        data: {
          reasoningText: "Need user confirmation",
          content: "Asking confirmation now.",
          toolRequests: [
            {
              toolCallId: "tr-ask-1",
              name: "ask_questions",
              arguments: {
                questions: [
                  {
                    question: "Overwrite config.json?",
                    type: "singleSelect",
                    options: [{ label: "Overwrite" }, { label: "Keep" }],
                  },
                ],
              },
            },
          ],
        },
      },
    ];
    await fs.writeFile(
      trEventsPath,
      trRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new CopilotVSCodeAdapter({ storageDir });
    const discovered = await adapter.discoverSessions();

    const dMerged = discovered.find((s) => s.sessionId === "vsc-merged-open")!;
    assert.equal(dMerged.waitingOn, "user");
    assert.equal(dMerged.pendingQuestionCount, 1);

    const dSuppressed = discovered.find((s) => s.sessionId === "vsc-suppressed")!;
    assert.equal(dSuppressed.waitingOn, null);
    assert.equal(dSuppressed.pendingQuestionCount, 0);

    const dApproval = discovered.find((s) => s.sessionId === "vsc-approval")!;
    assert.equal(dApproval.waitingOn, "tool_approval");
    assert.equal(dApproval.pendingQuestionCount, 1);

    const dTrAsk = discovered.find((s) => s.sessionId === "vsc-tr-ask")!;
    assert.equal(dTrAsk.waitingOn, "user");

    // Verify merged prompt
    const mergedSnap = buildSessionSnapshot(await adapter.parseSession(dMerged), {
      sessionId: "vsc-merged-open",
      ide: "copilot-vscode",
      nowEpochSec: (baseMs + 3000) / 1000,
    });
    assert.equal(mergedSnap.status, "WAITING");
    assert.equal(mergedSnap.pendingPrompts?.length, 1);
    const mergedPrompt = mergedSnap.pendingPrompts![0]!;
    assert.equal(mergedPrompt.toolCallId, "ask-1");
    assert.equal(mergedPrompt.questions[0]?.question, "Which DB engine?");
    assert.equal(mergedPrompt.questions[0]?.type, "single_select");
    assert.equal(mergedPrompt.questions[0]?.allowCustomInput, true);
    assert.deepEqual(mergedPrompt.questions[0]?.options[0], {
      id: "pg",
      label: "Postgres",
      recommended: true,
    });

    // Verify suppressed snapshot stays DONE with 0 pendingPrompts
    const supSnap = buildSessionSnapshot(await adapter.parseSession(dSuppressed), {
      sessionId: "vsc-suppressed",
      ide: "copilot-vscode",
      nowEpochSec: (baseMs + 16_000) / 1000,
    });
    assert.equal(supSnap.status, "DONE");
    assert.equal(supSnap.waitingOn, null);
    assert.equal(supSnap.pendingPrompts?.length ?? 0, 0);

    // Verify approval snapshot
    const appSnap = buildSessionSnapshot(await adapter.parseSession(dApproval), {
      sessionId: "vsc-approval",
      ide: "copilot-vscode",
      nowEpochSec: (baseMs + 22_000) / 1000,
    });
    assert.equal(appSnap.status, "WAITING");
    assert.equal(appSnap.waitingOn, "tool_approval");
    assert.equal(appSnap.pendingPrompts?.[0]?.kind, "approval");

    // Verify events.jsonl ask_questions clears on tool.execution_complete
    const trOpenSnap = buildSessionSnapshot(await adapter.parseSession(dTrAsk), {
      sessionId: "vsc-tr-ask",
      ide: "copilot-vscode",
      nowEpochSec: Date.parse("2026-11-26T12:01:05Z") / 1000,
    });
    assert.equal(trOpenSnap.status, "WAITING");
    assert.equal(trOpenSnap.pendingPrompts?.[0]?.questions[0]?.question, "Overwrite config.json?");

    await fs.appendFile(
      trEventsPath,
      JSON.stringify({
        type: "tool.execution_complete",
        timestamp: "2026-11-26T12:01:10Z",
        data: { toolCallId: "tr-ask-1", toolName: "ask_questions", success: true },
      }) + "\n",
      "utf8",
    );
    const trClosedSnap = buildSessionSnapshot(await adapter.parseSession(dTrAsk), {
      sessionId: "vsc-tr-ask",
      ide: "copilot-vscode",
      nowEpochSec: Date.parse("2026-11-26T12:01:11Z") / 1000,
    });
    assert.equal(trClosedSnap.waitingOn, null);
    assert.equal(trClosedSnap.pendingPrompts?.length ?? 0, 0);

    // Root guard on parseTranscriptFile
    const outsidePath = path.join(tmpDir, "outside-secret.jsonl");
    await fs.writeFile(outsidePath, JSON.stringify({ type: "user.message", data: { content: "secret" } }) + "\n", "utf8");
    const blocked = await adapter.parseTranscriptFile(outsidePath, "vsc-tr-ask");
    assert.deepEqual(blocked, []);
  });

  it("Normalizer: pendingPrompt open/clear lifecycle across root & subagents and mismatch tool_end safety", () => {
    const t0 = 1_795_100_000;
    const mk = (partial: Partial<EnrichedEvent> & Pick<EnrichedEvent, "id" | "agentId" | "kind" | "epoch" | "summary">): EnrichedEvent => ({
      ts: new Date(partial.epoch * 1000).toISOString(),
      ide: "antigravity",
      channel: "passive",
      sessionId: "norm-sess",
      ...partial,
    });

    // Root opens prompt ask-r, unrelated tool_end tool-other must NOT clear ask-r; subagent opens ask-s
    const snap1 = buildSessionSnapshot(
      [
        mk({ id: "e1", agentId: "root", kind: "tool_start", toolName: "read_file", toolCallId: "t-other", epoch: t0, summary: "Read a.ts" }),
        mk({
          id: "e2",
          agentId: "root",
          kind: "tool_start",
          toolName: "ask_question",
          toolCallId: "ask-r",
          epoch: t0 + 1,
          summary: "Root question",
          waitingReason: "user",
          payload: {
            questions: [{ question: "Root Q?", type: "single_select", options: [{ label: "A", recommended: true }] }],
          },
        }),
        mk({ id: "e3", agentId: "root", kind: "tool_end", toolName: "read_file", toolCallId: "t-other", epoch: t0 + 2, summary: "Done read" }),
        mk({
          id: "e4",
          agentId: "backend",
          parentAgentId: "root",
          kind: "tool_start",
          toolName: "ask_question",
          toolCallId: "ask-s",
          epoch: t0 + 3,
          summary: "Sub question",
          waitingReason: "user",
          payload: { args: { question: "Sub Q?" } },
        }),
      ],
      { sessionId: "norm-sess", ide: "antigravity", nowEpochSec: t0 + 5 },
    );
    assert.equal(snap1.pendingPrompts?.length, 2);
    assert.equal(snap1.agents.find((a) => a.id === "root")?.pendingPrompt?.toolCallId, "ask-r");
    assert.deepEqual(snap1.agents.find((a) => a.id === "root")?.pendingPrompt?.options, [
      { label: "A", recommended: true },
    ]);
    assert.equal(snap1.agents.find((a) => a.id === "backend")?.pendingPrompt?.toolCallId, "ask-s");

    // Self-daemon tool_start must NOT clear root pendingPrompt; matching tool_end clears root; subagent_done clears backend
    const snap2 = buildSessionSnapshot(
      [
        mk({
          id: "e2",
          agentId: "root",
          kind: "tool_start",
          toolName: "ask_question",
          toolCallId: "ask-r",
          epoch: t0 + 1,
          summary: "Root question",
          waitingReason: "user",
        }),
        mk({
          id: "e2b",
          agentId: "root",
          kind: "tool_start",
          toolName: "run_command",
          toolCallId: "daemon-1",
          epoch: t0 + 2,
          summary: "agent-studio serve",
          isSelfDaemon: true,
        }),
        mk({
          id: "e4",
          agentId: "backend",
          parentAgentId: "root",
          kind: "tool_start",
          toolName: "ask_question",
          toolCallId: "ask-s",
          epoch: t0 + 3,
          summary: "Sub question",
          waitingReason: "user",
        }),
        mk({ id: "e5", agentId: "root", kind: "tool_end", toolName: "ask_question", toolCallId: "ask-r", epoch: t0 + 4, summary: "Answered" }),
        mk({ id: "e6", agentId: "backend", parentAgentId: "root", kind: "subagent_done", targetAgentId: "backend", epoch: t0 + 5, summary: "Done" }),
      ],
      { sessionId: "norm-sess", ide: "antigravity", nowEpochSec: t0 + 6 },
    );
    assert.equal(snap2.pendingPrompts?.length, 0);
    assert.equal(snap2.agents.find((a) => a.id === "root")?.pendingPrompt, null);
    assert.equal(snap2.agents.find((a) => a.id === "backend")?.pendingPrompt, null);
  });

  it("HTTP /api/sessions waiting metadata and removed /api/chat routes return 404", async () => {
    const projDir = path.join(tmpDir, "demo-proj");
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "demo-proj",
    });
    registerProject({ root: projDir, id: "demo-proj", title: "Demo Proj", setDefault: true });

    const claudeDir = path.join(tmpDir, "claude-http");
    const folder = path.join(claudeDir, "demo-proj-enc");
    await fs.mkdir(folder, { recursive: true });
    const sessId = "eeee1111-2222-3333-4444-555566667777";
    const rows = [
      {
        type: "user",
        uuid: "u1",
        cwd: projDir,
        timestamp: "2026-11-26T13:00:00Z",
        message: { role: "user", content: "Message 1" },
      },
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-11-26T13:00:01Z",
        message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Message 2" }] },
      },
      {
        type: "assistant",
        uuid: "a3",
        timestamp: "2026-11-26T13:00:04Z",
        message: {
          id: "m3",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_ask_http",
              name: "AskUserQuestion",
              input: { question: "Ship now?" },
            },
          ],
        },
      },
    ];
    await fs.writeFile(
      path.join(folder, `${sessId}.jsonl`),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain"),
      claudeDir,
      vscodeDir: path.join(tmpDir, "empty-vsc"),
      extraWorkspaces: [projDir],
      includeGlobalTelemetryFile: false,
    });

    const srv = createStudioServer({
      aggregator,
      webDir: path.join(tmpDir, "empty-web"),
      extraWorkspaces: [projDir],
      includeGlobalTelemetryFile: false,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated request rejected with 401
      const unauthedResp = await fetch(
        `${base}/api/sessions?workspace=${encodeURIComponent(projDir)}`,
      );
      assert.equal(unauthedResp.status, 401);

      const authHeaders = { Authorization: `Bearer ${srv.authToken}` };

      // /api/sessions carries waitingOn & pendingQuestionCount & waitingSummary
      const listResp = await fetch(
        `${base}/api/sessions?workspace=${encodeURIComponent(projDir)}`,
        { headers: authHeaders },
      );
      assert.equal(listResp.status, 200);
      const listData = (await listResp.json()) as {
        sessions: Array<{
          sessionId: string;
          waitingOn?: string | null;
          pendingQuestionCount?: number;
          waitingSummary?: string;
        }>;
      };
      const claudeEntry = listData.sessions.find((s) => s.sessionId === sessId);
      assert.equal(claudeEntry?.waitingOn, "user");
      assert.equal(claudeEntry?.pendingQuestionCount, 1);
      assert.equal(claudeEntry?.waitingSummary, "Ship now?");

      // Removed Chat endpoints must return 404 JSON (never fall through to SPA HTML)
      for (const removedUrl of [
        `${base}/api/chat?session=${sessId}&workspace=${encodeURIComponent(projDir)}`,
        `${base}/api/sessions/${sessId}/chat?workspace=${encodeURIComponent(projDir)}`,
      ]) {
        const res = await fetch(removedUrl, { headers: authHeaders });
        assert.equal(res.status, 404, `Expected 404 for ${removedUrl}`);
        assert.match(res.headers.get("content-type") ?? "", /application\/json/i);
        const body = (await res.json()) as { ok: boolean; error: string };
        assert.equal(body.ok, false);
        assert.equal(body.error, "Not found");
      }
    } finally {
      await srv.close();
    }
  });

  it("Review fixes: per-agent PushBus waiting & status clear, canceled Copilot approval, Copilot child transcript aliases & ask_questions dedup, Antigravity ask_question prune, Claude streaming dedup & tool_result tailStatus", async () => {
    // 1. PushBus per-agent waiting isolation + clearing stale status: "WAITING" on passive session
    const claudeDir = path.join(tmpDir, "claude-rev");
    const claudeProj = path.join(claudeDir, "rev-proj");
    await fs.mkdir(claudeProj, { recursive: true });
    const claudeSid = "rev-claude-1";
    const claudeFile = path.join(claudeProj, `${claudeSid}.jsonl`);
    await fs.writeFile(
      claudeFile,
      [
        {
          type: "user",
          uuid: "u1",
          cwd: tmpDir,
          timestamp: "2026-11-26T14:00:00Z",
          message: { role: "user", content: "Deploy?" },
        },
        {
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-11-26T14:00:01Z",
          message: {
            id: "m1",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "ask-cc-1",
                name: "AskUserQuestion",
                input: { question: "Proceed with deploy?" },
              },
            ],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "no-brain"),
      claudeDir,
      vscodeDir: path.join(tmpDir, "no-vsc"),
      includeGlobalTelemetryFile: false,
    });

    // Subagent emits tool_start and subagent_done while root is waiting via PushBus
    const baseSec = Date.now() / 1000 + 10;
    agg.ingest([
      {
        sessionId: claudeSid,
        ide: "claude-code",
        agentId: "root",
        kind: "tool_start",
        toolName: "AskUserQuestion",
        toolCallId: "ask-cc-1",
        summary: "Asked user",
        waitingReason: "user",
        epoch: baseSec,
      },
      {
        sessionId: claudeSid,
        ide: "claude-code",
        agentId: "sub-worker",
        parentAgentId: "root",
        kind: "tool_start",
        toolName: "Read",
        toolCallId: "sub-read-1",
        summary: "Read file",
        epoch: baseSec + 1,
      },
      {
        sessionId: claudeSid,
        ide: "claude-code",
        agentId: "sub-worker",
        parentAgentId: "root",
        kind: "subagent_done",
        targetAgentId: "sub-worker",
        summary: "Worker done",
        epoch: baseSec + 2,
      },
    ]);

    let sessions = await agg.discoverSessions();
    let cs = sessions.find((s) => s.sessionId === claudeSid)!;
    assert.equal(cs.waitingOn, "user", "subagent activity must NOT clear root waitingOn");
    assert.equal(cs.status, "WAITING");

    // Now root's matching tool_end arrives -> clears waitingOn AND stale status: "WAITING"
    agg.ingest([
      {
        sessionId: claudeSid,
        ide: "claude-code",
        agentId: "root",
        kind: "tool_end",
        toolName: "AskUserQuestion",
        toolCallId: "ask-cc-1",
        summary: "Answered",
        epoch: baseSec + 3,
      },
    ]);
    sessions = await agg.discoverSessions();
    cs = sessions.find((s) => s.sessionId === claudeSid)!;
    assert.equal(cs.waitingOn, null);
    assert.equal(cs.isWaiting, false);
    assert.notEqual(cs.status, "WAITING", "clearing waiting via PushBus must also clear status=WAITING");

    // 2. Claude Code: streaming chunk dedup & tool_result clearing discovery tailStatus
    await fs.writeFile(
      claudeFile,
      [
        {
          type: "user",
          uuid: "u1",
          cwd: tmpDir,
          timestamp: "2026-11-26T14:00:00Z",
          message: { role: "user", content: "Check files" },
        },
        {
          type: "assistant",
          uuid: "a1a",
          timestamp: "2026-11-26T14:00:01Z",
          message: {
            id: "stream_msg",
            role: "assistant",
            stop_reason: null,
            content: [
              { type: "thinking", thinking: "Step 1" },
              { type: "text", text: "Checking" },
            ],
          },
        },
        {
          type: "assistant",
          uuid: "a1b",
          timestamp: "2026-11-26T14:00:02Z",
          message: {
            id: "stream_msg",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "thinking", thinking: "Step 1" },
              { type: "text", text: "Checking config.ts now." },
              { type: "tool_use", id: "ask-cc-2", name: "AskUserQuestion", input: { question: "Keep?" } },
            ],
          },
        },
        {
          type: "user",
          uuid: "u2",
          timestamp: "2026-11-26T14:00:04Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "ask-cc-2", content: "Yes" }],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const claudeAdapter = new ClaudeCodeAdapter({ projectsDir: claudeDir });
    const ccDisc = await claudeAdapter.discoverSessions();
    assert.equal(ccDisc[0]?.waitingOn, null);
    assert.notEqual(ccDisc[0]?.status, "WAITING", "tool_result answering AskUserQuestion clears tailStatus");

    // 3. Copilot: canceled toolInvocationSerialized approval + child transcript ask_questions dedup + completed ask/carousel merge
    const storageDir = path.join(tmpDir, "vsc-rev");
    const wsHash = path.join(storageDir, "ws-rev");
    const chatDir = path.join(wsHash, "chatSessions");
    const transcriptsDir = path.join(wsHash, "GitHub.copilot-chat", "transcripts");
    await fs.mkdir(chatDir, { recursive: true });
    await fs.mkdir(transcriptsDir, { recursive: true });
    await fs.writeFile(
      path.join(wsHash, "workspace.json"),
      JSON.stringify({ folder: "file:///c%3A/Projects/RevApp" }),
      "utf8",
    );
    const nowMs = Date.now();
    await fs.writeFile(
      path.join(chatDir, "vsc-canceled.json"),
      JSON.stringify({
        sessionId: "vsc-canceled",
        creationDate: nowMs,
        requests: [
          {
            requestId: "rc1",
            timestamp: nowMs,
            isCanceled: true,
            message: { text: "Run build" },
            response: [
              {
                kind: "toolInvocationSerialized",
                toolId: "run_in_terminal",
                toolCallId: "tc-canceled",
                isComplete: false,
                isConfirmed: false,
                invocationMessage: "Run build?",
              },
            ],
          },
        ],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(chatDir, "vsc-child-chat.json"),
      JSON.stringify({
        sessionId: "vsc-child-chat",
        creationDate: nowMs + 1000,
        requests: [
          {
            requestId: "rcc1",
            timestamp: nowMs + 1000,
            message: { text: "Delegate to QA" },
            response: [
              {
                kind: "toolInvocationSerialized",
                toolId: "agent/runSubagent",
                toolCallId: "sub-call-1",
                isComplete: true,
                toolSpecificData: { agentName: "QA Reviewer" },
              },
              {
                kind: "toolInvocationSerialized",
                toolId: "vscode_askQuestions",
                toolCallId: "ask-complete-1",
                isComplete: true,
                pastTenseMessage: "Answered",
              },
              {
                kind: "questionCarousel",
                toolCallId: "ask-complete-1",
                isUsed: true,
                questions: [{ message: "Ship?", type: "singleSelect", options: [{ label: "Yes" }] }],
              },
            ],
            modelState: { value: 1, completedAt: nowMs + 5000 },
          },
        ],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(transcriptsDir, "child-uuid-99.jsonl"),
      [
        {
          type: "session.start",
          timestamp: "2026-11-26T14:05:00Z",
          data: {
            sessionId: "child-uuid-99",
            parentSessionId: "vsc-child-chat",
            agentName: "QA Reviewer",
          },
        },
        {
          type: "user.message",
          timestamp: "2026-11-26T14:05:01Z",
          data: { content: "Verify endpoints" },
        },
        {
          type: "assistant.message",
          timestamp: "2026-11-26T14:05:02Z",
          data: {
            content: "Asking confirmation.",
            toolRequests: [
              {
                toolCallId: "ask-tr-dup",
                name: "ask_questions",
                arguments: { questions: [{ question: "Proceed?" }] },
              },
            ],
          },
        },
        {
          type: "tool.execution_start",
          timestamp: "2026-11-26T14:05:03Z",
          data: {
            toolCallId: "ask-tr-dup",
            toolName: "ask_questions",
            arguments: { questions: [{ question: "Proceed?" }] },
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const vscAgg = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "no-brain"),
      claudeDir: path.join(tmpDir, "no-claude"),
      vscodeDir: storageDir,
      includeGlobalTelemetryFile: false,
    });
    // Simulate hook subagent reconciliation onto UUID hId = "hook-sub-uuid-1"
    vscAgg.ingest([
      {
        sessionId: "vsc-child-chat",
        ide: "copilot-vscode",
        agentId: "root",
        targetAgentId: "hook-sub-uuid-1",
        kind: "subagent_spawn",
        toolName: "Agent",
        epoch: (nowMs + 1500) / 1000,
        summary: "Spawned QA Reviewer",
        payload: { agentLabel: "QA Reviewer" },
      },
      {
        sessionId: "vsc-child-chat",
        ide: "copilot-vscode",
        agentId: "hook-sub-uuid-1",
        parentAgentId: "root",
        kind: "subagent_done",
        targetAgentId: "hook-sub-uuid-1",
        summary: "Done",
        epoch: (nowMs + 4000) / 1000,
        payload: { agentLabel: "QA Reviewer" },
      },
    ]);

    const vscCanceledSnap = (await vscAgg.getSessionSnapshot("vsc-canceled")).snapshot;
    assert.notEqual(vscCanceledSnap.status, "WAITING", "canceled approval request must NOT stay WAITING");
    assert.equal(vscCanceledSnap.pendingPrompts?.length ?? 0, 0);

    const vscChildSnap = (await vscAgg.getSessionSnapshot("vsc-child-chat")).snapshot;
    assert.equal(
      vscChildSnap.pendingPrompts?.filter((p) => p.agentId === "root").length ?? 0,
      0,
      "completed vscode_askQuestions + questionCarousel should remain closed",
    );

    // 4. Antigravity: pruneStaleNotify prunes ask_question symmetrically so later run_command's GENERIC closes run_command, not ask_question
    const agyBrain = path.join(tmpDir, "agy-prune-brain");
    const agyCid = "44444444-aaaa-bbbb-cccc-444444444444";
    const agyPath = path.join(agyBrain, agyCid, ".system_generated", "logs", "transcript.jsonl");
    await fs.mkdir(path.dirname(agyPath), { recursive: true });
    await fs.writeFile(
      agyPath,
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-26T14:10:00Z",
          content: "Start",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T14:10:01Z",
          tool_calls: [
            {
              name: "ask_question",
              args: { questions: [{ question: "Continue?", options: ["Yes"] }] },
            },
          ],
        },
        // No GENERIC row for ask_question; user replied directly with USER_INPUT
        {
          step_index: 2,
          type: "USER_INPUT",
          created_at: "2026-11-26T14:10:05Z",
          content: "Yes, run tests",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T14:10:06Z",
          content: "Running tests.",
          tool_calls: [
            { name: "run_command", args: { CommandLine: '"npm test"' } },
          ],
        },
        {
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-26T14:10:08Z",
          content: "All 110 tests passed",
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const agyAdapter = new AntigravityAdapter({ brainDir: agyBrain });
    const [agyDisc] = await agyAdapter.discoverSessions();
    assert.ok(agyDisc);
    const agyEvents = await agyAdapter.parseSession(agyDisc);
    const toolEnd = agyEvents.find((e) => e.kind === "tool_end");
    assert.equal(toolEnd?.toolName, "run_command", "GENERIC must close run_command rather than stale ask_question");
    assert.match(String(toolEnd?.payload?.outputPreview ?? ""), /All 110 tests passed/);
  });

  it("S1-76: extracts human question replies (Antigravity Path A+B, Claude AskUserQuestion, Copilot events+chatSessions) and bounded self-thoughts (isThought, <= 800 inline + EventBodyStore)", async () => {
    const longThink = "THOUGHT_START " + "T".repeat(950) + " THOUGHT_END";
    const longAnswer = "ANS_START " + "A".repeat(1600) + " ANS_END";

    // 1. Antigravity Path A (GENERIC answer), Path B (USER_INPUT answer), and PLANNER_RESPONSE thinking
    const agyBrain = path.join(tmpDir, "s176-agy-brain");
    const agyCid = "55555555-aaaa-bbbb-cccc-555555555555";
    await fs.mkdir(path.join(agyBrain, agyCid, ".system_generated", "logs"), {
      recursive: true,
    });
    const agyRows = [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-26T15:00:00Z",
        content: "Start S1-76",
      },
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-26T15:00:01Z",
        content: "Incoming wake message",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T15:00:02Z",
        thinking: longThink,
        content: "Asking Path A question.",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: [{ question: "Which mode should we use?", options: ["Fast", "Safe"] }],
            },
          },
        ],
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T15:00:04Z",
        content: JSON.stringify({ answers: { "Which mode should we use?": longAnswer } }),
      },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T15:00:06Z",
        tool_calls: [
          {
            name: "notify_user",
            args: { Message: '"Approve deploy?"', BlockedOnUser: '"true"' },
          },
        ],
      },
      {
        step_index: 5,
        type: "USER_INPUT",
        created_at: "2026-11-26T15:00:08Z",
        content: "Approved, deploy now",
      },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T15:00:10Z",
        thinking: "Finalizing without tools.",
        content: "Deployment completed.",
      },
    ];
    await fs.writeFile(
      path.join(agyBrain, agyCid, ".system_generated", "logs", "transcript.jsonl"),
      agyRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const agyAdapter = new AntigravityAdapter({ brainDir: agyBrain });
    const [agyDisc] = await agyAdapter.discoverSessions();
    assert.ok(agyDisc);
    const agyBodies = new Map<string, string>();
    const agyEvents = await agyAdapter.parseSession(agyDisc, {
      onFullBody: (id, body) => agyBodies.set(id, body),
    });

    const agyThoughts = agyEvents.filter((e) => e.kind === "thinking_start");
    const sysThought = agyThoughts.find((e) => e.summary.includes("Incoming wake"));
    assert.ok(sysThought);
    assert.equal(sysThought.payload?.isThought, undefined, "SYSTEM_MESSAGE thinking_start must not set isThought");

    const plannerThoughts = agyThoughts.filter((e) => e.payload?.isThought === true);
    assert.equal(plannerThoughts.length, 2, "emits isThought for PLANNER_RESPONSE with and without tool_calls");
    assert.equal(String(plannerThoughts[0]!.payload?.body).length, 800);
    assert.equal(plannerThoughts[0]!.bodyTruncated, true);
    assert.equal(agyBodies.get(plannerThoughts[0]!.id), longThink);
    const firstAskStart = agyEvents.find((e) => e.kind === "tool_start" && e.toolName === "ask_question")!;
    assert.ok(plannerThoughts[0]!.epoch < firstAskStart.epoch, "thinking_start precedes row tool calls");

    const agyAnswers = agyEvents.filter(
      (e) => e.kind === "user_input" && e.payload?.isHumanAnswer === true,
    );
    assert.equal(agyAnswers.length, 2, "captures both Path A GENERIC and Path B USER_INPUT human answers");
    const pathAAns = agyAnswers[0]!;
    assert.equal(pathAAns.toolCallId, `${firstAskStart.toolCallId}:answer`);
    assert.equal(pathAAns.payload?.questionToolCallId, firstAskStart.toolCallId);
    assert.match(String(pathAAns.payload?.questionPrompt), /Which mode/);
    assert.equal(String(pathAAns.payload?.body).length, 1400);
    assert.equal(pathAAns.bodyTruncated, true);
    assert.ok(agyBodies.get(pathAAns.id)?.includes(longAnswer));

    const notifyEv = agyEvents.find((e) => e.kind === "message" && e.toolName === "notify_user")!;
    const pathBAns = agyAnswers[1]!;
    assert.equal(pathBAns.toolCallId, `${notifyEv.toolCallId}:answer`);
    assert.equal(pathBAns.payload?.questionToolCallId, notifyEv.toolCallId);
    assert.match(String(pathBAns.payload?.questionPrompt), /Approve deploy/);
    assert.equal(pathBAns.payload?.body, "Approved, deploy now");

    const agySnap = buildSessionSnapshot(agyEvents, {
      sessionId: agyCid,
      ide: "antigravity",
      nowEpochSec: Date.parse("2026-11-26T15:00:12Z") / 1000,
    });
    assert.equal(agySnap.waitingOn, null);
    assert.equal(agySnap.pendingPrompts?.length ?? 0, 0);

    // 2. Claude Code: AskUserQuestion tool_result + thinking block cap
    const ccDir = path.join(tmpDir, "s176-claude");
    const ccProj = path.join(ccDir, "C--Projects-S176");
    const ccSid = "dddd1111-2222-3333-4444-555566667777";
    await fs.mkdir(ccProj, { recursive: true });
    const ccRows = [
      {
        type: "user",
        uuid: "cu0",
        sessionId: ccSid,
        cwd: "C:\\Projects\\S176",
        timestamp: "2026-11-26T15:10:00Z",
        message: { role: "user", content: "Check options" },
      },
      {
        type: "assistant",
        uuid: "ca1",
        sessionId: ccSid,
        timestamp: "2026-11-26T15:10:01Z",
        message: {
          id: "cmsg1",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: longThink },
            {
              type: "tool_use",
              id: "cc-ask-1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Pick deployment target?",
                    options: [{ label: "Staging" }, { label: "Production" }],
                  },
                ],
              },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "cu1",
        sessionId: ccSid,
        timestamp: "2026-11-26T15:10:05Z",
        toolUseResult: { answers: { "Pick deployment target?": "Staging" } },
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "cc-ask-1",
              content: "User answered Staging",
            },
          ],
        },
      },
    ];
    await fs.writeFile(
      path.join(ccProj, `${ccSid}.jsonl`),
      ccRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const ccAdapter = new ClaudeCodeAdapter({ projectsDir: ccDir });
    const [ccDisc] = await ccAdapter.discoverSessions();
    assert.ok(ccDisc);
    const ccBodies = new Map<string, string>();
    const ccEvents = await ccAdapter.parseSession(ccDisc, {
      onFullBody: (id, body) => ccBodies.set(id, body),
    });
    const ccThought = ccEvents.find((e) => e.kind === "thinking_start")!;
    assert.equal(ccThought.payload?.isThought, true);
    assert.equal(String(ccThought.payload?.body).length, 800);
    assert.equal(ccThought.bodyTruncated, true);
    assert.equal(ccBodies.get(ccThought.id), longThink);

    const ccAns = ccEvents.find(
      (e) => e.kind === "user_input" && e.payload?.isHumanAnswer === true,
    )!;
    assert.ok(ccAns);
    assert.equal(ccAns.toolCallId, "cc-ask-1:answer");
    assert.equal(ccAns.payload?.questionToolCallId, "cc-ask-1");
    assert.match(String(ccAns.payload?.questionPrompt), /Pick deployment target/);
    assert.match(String(ccAns.payload?.body), /Staging/);
    const ccSnap = buildSessionSnapshot(ccEvents, {
      sessionId: ccSid,
      ide: "claude-code",
      nowEpochSec: Date.parse("2026-11-26T15:10:06Z") / 1000,
    });
    assert.equal(ccSnap.waitingOn, null);
    assert.equal(ccSnap.pendingPrompts?.length ?? 0, 0);

    // 3. VS Code Copilot: events.jsonl + chatSessions
    const vscStorage = path.join(tmpDir, "s176-vsc");
    const vscWs = path.join(vscStorage, "ws1");
    const vscChatDir = path.join(vscWs, "chatSessions");
    const vscTrDir = path.join(vscWs, "GitHub.copilot-chat", "transcripts");
    await fs.mkdir(vscChatDir, { recursive: true });
    await fs.mkdir(vscTrDir, { recursive: true });
    await fs.writeFile(
      path.join(vscWs, "workspace.json"),
      JSON.stringify({ folder: "file:///c%3A/Projects/S176Vsc" }),
      "utf8",
    );

    const chatMs = Date.parse("2026-11-26T15:20:00Z");
    await fs.writeFile(
      path.join(vscChatDir, "vsc-s176-chat.json"),
      JSON.stringify({
        sessionId: "vsc-s176-chat",
        creationDate: chatMs,
        requests: [
          {
            requestId: "vr1",
            timestamp: chatMs,
            message: { text: "Configure S1-76" },
            response: [
              { kind: "thinking", value: longThink },
              {
                kind: "toolInvocationSerialized",
                toolId: "vscode_askQuestions",
                toolCallId: "vsc-ask-c1",
                isComplete: true,
                pastTenseMessage: "Answered",
              },
              {
                kind: "questionCarousel",
                data: { "Which region?": "us-east-1" },
                questions: [{ message: "Which region?", type: "singleSelect", options: [{ label: "us-east-1" }] }],
              },
              {
                kind: "questionCarousel",
                toolCallId: "vsc-car-2",
                isUsed: true,
                pastTenseMessage: "User chose dark mode",
                questions: [{ message: "Theme?", type: "text" }],
              },
            ],
            modelState: { completedAt: chatMs + 5000 },
          },
        ],
      }),
      "utf8",
    );

    await fs.writeFile(
      path.join(vscTrDir, "tr-s176.jsonl"),
      [
        {
          type: "session.start",
          timestamp: "2026-11-26T15:25:00Z",
          data: { sessionId: "vsc-s176-tr" },
        },
        {
          type: "user.message",
          timestamp: "2026-11-26T15:25:01Z",
          data: { content: "Ask via events.jsonl" },
        },
        {
          type: "assistant.message",
          timestamp: "2026-11-26T15:25:02Z",
          data: {
            reasoningText: longThink,
            content: "Checking with user before running.",
            toolRequests: [
              {
                toolCallId: "vsc-tr-ask-1",
                name: "ask_questions",
                arguments: {
                  questions: [{ question: "Proceed with cleanup?" }],
                },
              },
            ],
          },
        },
        {
          type: "tool.execution_complete",
          timestamp: "2026-11-26T15:25:06Z",
          data: {
            toolCallId: "vsc-tr-ask-1",
            toolName: "ask_questions",
            success: true,
            result: { content: JSON.stringify({ answers: { "Proceed with cleanup?": "Yes, delete temp files" } }) },
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const vscAdapter = new CopilotVSCodeAdapter({ storageDir: vscStorage });
    const vscDisc = await vscAdapter.discoverSessions();

    const chatSess = vscDisc.find((s) => s.sessionId === "vsc-s176-chat")!;
    const chatBodies = new Map<string, string>();
    const chatEvs = await vscAdapter.parseSession(chatSess, {
      onFullBody: (id, body) => chatBodies.set(id, body),
    });
    const chatThink = chatEvs.find((e) => e.kind === "thinking_start")!;
    assert.equal(chatThink.payload?.isThought, true);
    assert.equal(String(chatThink.payload?.body).length, 800);
    assert.equal(chatBodies.get(chatThink.id), longThink);
    const chatAns = chatEvs.filter(
      (e) => e.kind === "user_input" && e.payload?.isHumanAnswer === true,
    );
    assert.equal(chatAns.length, 2);
    assert.match(String(chatAns[0]!.payload?.body), /us-east-1/);
    assert.equal(chatAns[1]!.payload?.body, "User chose dark mode");

    const trSess = vscDisc.find((s) => s.sessionId === "vsc-s176-tr")!;
    const trBodies = new Map<string, string>();
    const trEvs = await vscAdapter.parseSession(trSess, {
      onFullBody: (id, body) => trBodies.set(id, body),
    });
    const trReasoning = trEvs.find(
      (e) => e.kind === "thinking_start" && e.payload?.isThought === true,
    )!;
    assert.ok(trReasoning);
    assert.equal(String(trReasoning.payload?.body).length, 800);
    assert.equal(trBodies.get(trReasoning.id), longThink);
    const trProse = trEvs.find(
      (e) => e.kind === "thinking_start" && e.payload?.isPreToolProse === true,
    )!;
    assert.ok(trProse);
    const trAns = trEvs.find(
      (e) => e.kind === "user_input" && e.payload?.isHumanAnswer === true,
    )!;
    assert.ok(trAns);
    assert.equal(trAns.toolCallId, "vsc-tr-ask-1:answer");
    assert.equal(trAns.payload?.questionToolCallId, "vsc-tr-ask-1");
    assert.match(String(trAns.payload?.body), /Yes, delete temp files/);
  });

  it("S1-77: hook-emit preToolUse redirects vscode_askquestions only when /api/health hasActiveUi === true, fails open offline, never redirects ask_human, and sets blockingToolCall: false on notify_user", async () => {
    const wsDir = path.join(tmpDir, "hook-redirect-ws");
    await fs.mkdir(wsDir, { recursive: true });
    let capturedStdout = "";
    const ingestCalls: unknown[] = [];

    // 1. Offline / failed health probe -> fails open (not denied)
    const offlineFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const offlineRes = await runHookEmit(
      ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cop-redir-1",
          tool_name: "vscode_askquestions",
          tool_use_id: "tc-1",
          tool_input: { questions: [{ question: "Proceed?" }] },
        }),
        stdout: (s) => {
          capturedStdout += s;
        },
        stderr: () => {},
        fetchImpl: offlineFetch,
      },
    );
    assert.equal(offlineRes.denied, false);
    assert.equal(offlineRes.exitCode, 0);

    // 2. Health probe returns hasActiveUi: false -> fails open
    const noUiRes = await runHookEmit(
      ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cop-redir-2",
          tool_name: "vscode_askquestions",
          tool_use_id: "tc-2",
          tool_input: { questions: [{ question: "Proceed?" }] },
        }),
        stdout: () => {},
        stderr: () => {},
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          if (u.includes("/api/health")) {
            return new Response(
              JSON.stringify({ ok: true, hasActiveUi: false }),
              { status: 200 },
            );
          }
          if (u.includes("/api/ingest") && init?.body) {
            ingestCalls.push(JSON.parse(String(init.body)));
          }
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }) as typeof fetch,
      },
    );
    assert.equal(noUiRes.denied, false);

    // 3. Health probe returns hasActiveUi: true -> denies vscode_askquestions with redirect guidance
    capturedStdout = "";
    const activeUiFetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      if (u.includes("/api/health")) {
        return new Response(
          JSON.stringify({ ok: true, hasActiveUi: true }),
          { status: 200 },
        );
      }
      if (u.includes("/api/ingest") && init?.body) {
        ingestCalls.push(JSON.parse(String(init.body)));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    }) as typeof fetch;

    const redirectRes = await runHookEmit(
      ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cop-redir-3",
          tool_name: "vscode_askquestions",
          tool_use_id: "tc-3",
          tool_input: { questions: [{ question: "Proceed?" }] },
        }),
        stdout: (s) => {
          capturedStdout += s;
        },
        stderr: () => {},
        fetchImpl: activeUiFetch,
      },
    );
    assert.equal(redirectRes.denied, true);
    assert.match(capturedStdout, /agent_studio_ask_human/);
    assert.equal(redirectRes.event?.waitingReason, undefined);

    // 4. AGENT_STUDIO_DISABLE_ASK_REDIRECT=1 disables redirect
    const prevDisable = process.env.AGENT_STUDIO_DISABLE_ASK_REDIRECT;
    process.env.AGENT_STUDIO_DISABLE_ASK_REDIRECT = "1";
    try {
      const disabledRes = await runHookEmit(
        ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", wsDir],
        {
          stdinText: JSON.stringify({
            session_id: "cop-redir-4",
            tool_name: "vscode_askquestions",
            tool_use_id: "tc-4",
            tool_input: { questions: [{ question: "Proceed?" }] },
          }),
          stdout: () => {},
          stderr: () => {},
          fetchImpl: activeUiFetch,
        },
      );
      assert.equal(disabledRes.denied, false);
    } finally {
      if (prevDisable === undefined) {
        delete process.env.AGENT_STUDIO_DISABLE_ASK_REDIRECT;
      } else {
        process.env.AGENT_STUDIO_DISABLE_ASK_REDIRECT = prevDisable;
      }
    }

    // 4b. workflow.humanQuestions === "native-ide" prevents redirect even when active UI is present
    const nativeWsDir = path.join(tmpDir, "ws-native-ide");
    await fs.mkdir(path.join(nativeWsDir, ".agent-team"), { recursive: true });
    await fs.writeFile(
      path.join(nativeWsDir, ".agent-team", "team.yaml"),
      `schemaVersion: 1
project:
  id: native-test
  title: Native Test
  description: Test
targets: [copilot-vscode]
workflow:
  humanQuestions: native-ide
roster:
  - id: orchestrator
    name: Orchestrator
    roleType: orchestrator
    boardRole: orchestrator
    promptFile: agents/orchestrator.md
    capabilities: [read]
skills: []
`,
      "utf8",
    );
    const nativeHookRes = await runHookEmit(
      ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", nativeWsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cop-redir-native",
          tool_name: "vscode_askquestions",
          tool_use_id: "tc-native",
          tool_input: { questions: [{ question: "Proceed?" }] },
        }),
        stdout: () => {},
        stderr: () => {},
        fetchImpl: activeUiFetch,
      },
    );
    assert.equal(nativeHookRes.denied, false);

    // 5. Never redirect ask_human or agent_studio_ask_human even when active UI is present
    for (const toolName of ["ask_human", "agent_studio_ask_human"]) {
      const keepRes = await runHookEmit(
        ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", wsDir],
        {
          stdinText: JSON.stringify({
            session_id: "cop-redir-5",
            tool_name: toolName,
            tool_use_id: `tc-${toolName}`,
            tool_input: { questions: [{ question: "Direct?" }] },
          }),
          stdout: () => {},
          stderr: () => {},
          fetchImpl: activeUiFetch,
        },
      );
      assert.equal(keepRes.denied, false, `${toolName} must never be redirected`);
    }

    // 6. notify_user BlockedOnUser sets blockingToolCall: false
    const notifyRes = await runHookEmit(
      ["--ide", "antigravity", "--event", "preToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "agy-notify-1",
          tool_name: "notify_user",
          tool_use_id: "tc-notify-1",
          tool_input: {
            Message: "Please review plan",
            BlockedOnUser: true,
          },
        }),
        stdout: () => {},
        stderr: () => {},
        fetchImpl: offlineFetch,
      },
    );
    assert.equal(notifyRes.denied, false);
    assert.equal(notifyRes.event?.waitingReason, "user");
    assert.equal(notifyRes.event?.payload?.blockingToolCall, false);
  });

  it("S1-83: hook-emit preToolUse redirects native question tools across Claude Code, Copilot, and Antigravity when hasActiveUi === true", async () => {
    const wsDir = path.join(tmpDir, "hook-redirect-parity-ws");
    await fs.mkdir(wsDir, { recursive: true });
    const activeUiFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/api/health")) {
        return new Response(
          JSON.stringify({ ok: true, hasActiveUi: true }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    }) as typeof fetch;

    // 1. Claude Code AskUserQuestion -> exit 0 + hookSpecificOutput deny redirecting to mcp__agent-studio__ask_human
    let ccStdout = "";
    const ccRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cc-redir-1",
          tool_name: "AskUserQuestion",
          tool_use_id: "tc-cc-ask",
          tool_input: { questions: [{ question: "Choose architecture?" }] },
        }),
        stdout: (s) => {
          ccStdout += s;
        },
        stderr: () => {},
        fetchImpl: activeUiFetch,
      },
    );
    assert.equal(ccRes.denied, true);
    assert.equal(ccRes.exitCode, 0);
    assert.equal(ccRes.event?.waitingReason, undefined);
    const ccDenyJson = JSON.parse(ccStdout.trim()) as {
      hookSpecificOutput?: {
        hookEventName?: string;
        permissionDecision?: string;
        permissionDecisionReason?: string;
      };
    };
    assert.equal(ccDenyJson.hookSpecificOutput?.hookEventName, "PreToolUse");
    assert.equal(ccDenyJson.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(
      ccDenyJson.hookSpecificOutput?.permissionDecisionReason ?? "",
      /mcp__agent-studio__ask_human/,
    );

    // 2. Copilot ask_user / ask_questions (new camelCase preToolUse format) -> exit 0 + top-level deny
    for (const copTool of ["ask_user", "ask_questions"]) {
      let copStdout = "";
      const copRes = await runHookEmit(
        ["--ide", "copilot-vscode", "--event", "preToolUse", "--cwd", wsDir],
        {
          stdinText: JSON.stringify({
            sessionId: `cop-redir-${copTool}`,
            toolName: copTool,
            toolCallId: `tc-${copTool}`,
            toolArgs: { question: "Pick one?" },
          }),
          stdout: (s) => {
            copStdout += s;
          },
          stderr: () => {},
          fetchImpl: activeUiFetch,
        },
      );
      assert.equal(copRes.denied, true);
      assert.equal(copRes.exitCode, 0);
      assert.equal(copRes.event?.waitingReason, undefined);
      const copDenyJson = JSON.parse(copStdout.trim()) as {
        permissionDecision?: string;
        permissionDecisionReason?: string;
      };
      assert.equal(copDenyJson.permissionDecision, "deny");
      assert.match(copDenyJson.permissionDecisionReason ?? "", /agent_studio_ask_human/);
    }

    // 3. Antigravity ask_question -> exit 2 + hookSpecificOutput deny redirecting to ask_human
    let agyStdout = "";
    const agyRes = await runHookEmit(
      ["--ide", "antigravity", "--event", "preToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "agy-redir-1",
          tool_name: "ask_question",
          tool_use_id: "tc-agy-ask",
          tool_input: { question: "Confirm branch?" },
        }),
        stdout: (s) => {
          agyStdout += s;
        },
        stderr: () => {},
        fetchImpl: activeUiFetch,
      },
    );
    assert.equal(agyRes.denied, true);
    assert.equal(agyRes.exitCode, 2);
    assert.equal(agyRes.event?.waitingReason, undefined);
    const agyDenyJson = JSON.parse(agyStdout.trim()) as {
      hookSpecificOutput?: {
        permissionDecision?: string;
        permissionDecisionReason?: string;
      };
    };
    assert.equal(agyDenyJson.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(agyDenyJson.hookSpecificOutput?.permissionDecisionReason ?? "", /ask_human/);

    // 4. mcp__agent-studio__ask_human must NEVER be redirected
    const ccAskHumanRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", wsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cc-redir-keep",
          tool_name: "mcp__agent-studio__ask_human",
          tool_use_id: "tc-cc-mcp-ask",
          tool_input: { questions: [{ question: "Direct?" }] },
        }),
        stdout: () => {},
        stderr: () => {},
        fetchImpl: activeUiFetch,
      },
    );
    assert.equal(ccAskHumanRes.denied, false);

    // 5. workflow.humanQuestions === "native-ide" prevents redirect for Claude Code & Antigravity too
    const nativeWsDir = path.join(tmpDir, "hook-redirect-parity-native");
    await fs.mkdir(path.join(nativeWsDir, ".agent-team"), { recursive: true });
    await fs.writeFile(
      path.join(nativeWsDir, ".agent-team", "team.yaml"),
      `schemaVersion: 1
project:
  id: native-parity
  title: Native Parity
  description: Test
targets: [antigravity, claude-code, copilot-vscode]
workflow:
  humanQuestions: native-ide
roster:
  - id: orchestrator
    name: Orchestrator
    roleType: orchestrator
    boardRole: orchestrator
    promptFile: agents/orchestrator.md
    capabilities: [read]
skills: []
`,
      "utf8",
    );
    const nativeCcRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", nativeWsDir],
      {
        stdinText: JSON.stringify({
          session_id: "cc-native-1",
          tool_name: "AskUserQuestion",
          tool_use_id: "tc-cc-native",
          tool_input: { questions: [{ question: "Native?" }] },
        }),
        stdout: () => {},
        stderr: () => {},
        fetchImpl: activeUiFetch,
      },
    );
    assert.equal(nativeCcRes.denied, false);
  });

  it("S1-77 fix: passive Copilot ask_human emits no blocking prompt, and a direct-reply bridge prompt supersedes matching passive prompts", async () => {
    const ws = path.join(tmpDir, "cop-direct-ws");
    await fs.mkdir(ws, { recursive: true });
    const copHome = path.join(tmpDir, "cop-direct-home");
    const sessDir = path.join(copHome, "session-state", "cop-direct");
    await fs.mkdir(sessDir, { recursive: true });
    await fs.writeFile(path.join(sessDir, "workspace.yaml"), `cwd: ${ws}\n`, "utf8");
    const nowIso = new Date().toISOString();
    await fs.writeFile(
      path.join(sessDir, "events.jsonl"),
      [
        {
          type: "tool.execution_start",
          timestamp: nowIso,
          data: {
            toolCallId: "tc-direct-1",
            toolName: "agent_studio_ask_human",
            arguments: { questions: [{ question: "Direct ask?" }] },
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
      "utf8",
    );

    // Adapter alone: Studio's own ask tool is NOT a passive blocking prompt.
    const adapter = new CopilotVSCodeAdapter({
      storageDir: path.join(tmpDir, "cop-direct-storage"),
      copilotHomeDir: copHome,
    });
    const disc = await adapter.discoverSessions();
    const matched = disc.find((s) => s.sessionId === "cop-direct");
    assert.ok(matched);
    assert.equal(matched.pendingQuestionCount ?? 0, 0);

    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "cd-brain"),
      claudeDir: path.join(tmpDir, "cd-claude"),
      vscodeDir: path.join(tmpDir, "cd-vscode"),
      copilotHomeDir: copHome,
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [ws],
    });
    try {
      const before = await agg.getSessionSnapshot("cop-direct", {
        ide: "copilot-vscode",
        workspace: ws,
      });
      assert.ok(
        !(before.snapshot.pendingPrompts ?? []).some((p) => p.blockingToolCall),
        "no passive blockingToolCall prompt for agent_studio_ask_human",
      );

      // Inject a passive (transcript-derived) prompt on root, then create the bridge prompt.
      const nowSec = Date.now() / 1000;
      agg.ingest([
        {
          id: "ev-passive-ask",
          ts: new Date(nowSec * 1000).toISOString(),
          epoch: nowSec,
          ide: "copilot-vscode",
          sessionId: "cop-direct",
          workspacePath: ws,
          agentId: "root",
          kind: "tool_start",
          toolName: "vscode_askQuestions",
          toolCallId: "tc-passive-1",
          targetAgentId: "human",
          waitingReason: "user",
          status: "running",
          summary: "Passive question",
          payload: {
            questions: [{ question: "Passive?" }],
            promptKind: "question",
            blockingToolCall: true,
          },
        },
      ]);
      const created = await agg.promptBridge.createPrompt({
        questions: [{ question: "Direct ask?" }],
        sessionId: "cop-direct",
        workspacePath: ws,
        ide: "copilot-vscode",
        agentId: "root",
        toolCallId: "tc-direct-1",
        toolName: "agent_studio_ask_human",
        promptSource: "studio-vscode-lm",
        timeoutMs: 600_000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      const after = await agg.getSessionSnapshot("cop-direct", {
        ide: "copilot-vscode",
        workspace: ws,
      });
      const prompts = after.snapshot.pendingPrompts ?? [];
      assert.equal(prompts.length, 1, JSON.stringify(prompts.map((p) => p.id)));
      assert.equal(prompts[0]?.id, created.prompt.id);
      assert.equal(prompts[0]?.directReply, true);
      const root = after.snapshot.agents.find((a) => a.isRoot);
      assert.equal(root?.pendingPrompt?.id, created.prompt.id);
      for (const ag of after.snapshot.agents) {
        assert.ok(
          !ag.pendingPrompt || ag.pendingPrompt.directReply,
          `agent ${ag.id} must not keep a superseded passive prompt`,
        );
      }
    } finally {
      agg.dispose();
    }
  });

  it("S1-89: CopilotVSCodeAdapter & Normalizer detect object/confirmationMessages approvals and stalled Copilot CLI terminal approvals without false positives on confirmed tools", async () => {
    // 1. Broadened chatSessions confirmation helper
    assert.equal(
      isCopilotToolAwaitingConfirmation({ isComplete: false, isConfirmed: false }, false),
      true,
    );
    assert.equal(
      isCopilotToolAwaitingConfirmation({ isComplete: false, isConfirmed: { type: 0 } }, false),
      true,
    );
    assert.equal(
      isCopilotToolAwaitingConfirmation({ isComplete: false, isConfirmed: { type: 1 } }, false),
      false,
    );
    assert.equal(
      isCopilotToolAwaitingConfirmation(
        { isComplete: false, confirmationMessages: { title: "Run in terminal?" } },
        false,
      ),
      true,
    );
    assert.equal(
      isCopilotToolAwaitingConfirmation(
        { isComplete: true, confirmationMessages: { title: "Run in terminal?" } },
        false,
      ),
      false,
    );

    // 2. Copilot CLI events.jsonl stalled unstarted toolRequests -> waitingOn: "tool_approval" & likelyApproval: true
    const storageDir = path.join(tmpDir, "vsc-stalled");
    const wsHash = path.join(storageDir, "hash-stalled");
    const transcriptsDir = path.join(wsHash, "GitHub.copilot-chat", "transcripts");
    await fs.mkdir(transcriptsDir, { recursive: true });
    await fs.writeFile(
      path.join(wsHash, "workspace.json"),
      JSON.stringify({ folder: "file:///c%3A/Projects/StalledApp" }),
      "utf8",
    );

    const nowMs = Date.now();
    const reqTs = new Date(nowMs - 6_000).toISOString();
    const trFile = path.join(transcriptsDir, "tr-stalled.jsonl");
    await fs.writeFile(
      trFile,
      [
        {
          type: "session.start",
          timestamp: new Date(nowMs - 10_000).toISOString(),
          data: { sessionId: "vsc-stalled-term" },
        },
        {
          type: "user.message",
          timestamp: new Date(nowMs - 8_000).toISOString(),
          data: { content: "Inventory agent-team and github files" },
        },
        {
          type: "assistant.message",
          timestamp: reqTs,
          data: {
            content: "Let me inspect the files.",
            toolRequests: [
              {
                toolCallId: "call-term-1",
                name: "run_in_terminal",
                arguments: {
                  command: "Get-Content .agent-team/team.yaml",
                  description: "Inventory agent-team and github files",
                },
              },
            ],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const adapter = new CopilotVSCodeAdapter({ storageDir });
    const discovered = await adapter.discoverSessions();
    const sess = discovered.find((s) => s.sessionId === "vsc-stalled-term");
    assert.ok(sess, "Expected stalled Copilot transcript session to be discovered");
    assert.equal(sess!.waitingOn, "tool_approval");
    assert.equal(sess!.pendingQuestionCount, 1);
    assert.match(sess!.waitingSummary ?? "", /Check VS Code Chat/);

    const events = await adapter.parseSession(sess!);
    const snap = buildSessionSnapshot(events, {
      sessionId: "vsc-stalled-term",
      ide: "copilot-vscode",
      nowEpochSec: nowMs / 1000,
    });
    assert.equal(snap.status, "WAITING");
    assert.equal(snap.waitingOn, "tool_approval");
    assert.equal(snap.pendingPrompts?.length, 1);
    assert.equal(snap.pendingPrompts?.[0]?.kind, "approval");
    assert.equal(snap.pendingPrompts?.[0]?.likelyApproval, true);
    assert.equal(snap.pendingPrompts?.[0]?.blockingToolCall, true);

    // 3. Once tool.execution_complete arrives, likelyApproval clears cleanly
    await fs.appendFile(
      trFile,
      JSON.stringify({
        type: "tool.execution_complete",
        timestamp: new Date(nowMs - 1_000).toISOString(),
        data: { toolCallId: "call-term-1", toolName: "run_in_terminal", success: true },
      }) + "\n",
      "utf8",
    );
    const snapAfter = buildSessionSnapshot(await adapter.parseSession(sess!), {
      sessionId: "vsc-stalled-term",
      ide: "copilot-vscode",
      nowEpochSec: nowMs / 1000,
    });
    assert.equal(snapAfter.waitingOn, null);
    assert.equal(snapAfter.pendingPrompts?.length ?? 0, 0);

    // 4. Already-confirmed running tool (isConfirmed: true) must NOT trigger likelyApproval
    const t0 = nowMs / 1000 - 15;
    const confirmedSnap = buildSessionSnapshot(
      [
        {
          id: "ev-conf-1",
          ts: new Date(t0 * 1000).toISOString(),
          epoch: t0,
          ide: "copilot-vscode",
          channel: "passive",
          sessionId: "vsc-confirmed-run",
          agentId: "root",
          kind: "tool_start",
          toolName: "run_in_terminal",
          toolCallId: "call-confirmed",
          summary: "Running npm test",
          payload: { isConfirmed: true },
        },
      ],
      {
        sessionId: "vsc-confirmed-run",
        ide: "copilot-vscode",
        nowEpochSec: nowMs / 1000,
      },
    );
    assert.equal(confirmedSnap.status, "WORKING");
    assert.equal(confirmedSnap.waitingOn, null);
    assert.equal(confirmedSnap.pendingPrompts?.length ?? 0, 0);
  });
});
