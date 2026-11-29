import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CopilotVSCodeAdapter,
  MAX_EXECUTION_FOCUS_CHARS,
  MAX_EXECUTION_STEPS,
  MAX_EXECUTION_STEP_STATUS_CHARS,
  MAX_EXECUTION_STEP_TITLE_CHARS,
  buildSessionSnapshot,
  summarizeToolCall,
} from "../../src/telemetry/index.js";

describe("Execution steps & live focus telemetry adapter preservation (S1-93)", () => {
  let tmpDir: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-exec-steps-"));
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

  it("Antigravity: preserves update_steps array & update_focus (>200 chars) through adapter and buildSessionSnapshot", async () => {
    const brainDir = path.join(tmpDir, "brain");
    const cid = "aaaaaaaa-1111-2222-3333-444444444444";
    const tpath = path.join(
      brainDir,
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.mkdir(path.dirname(tpath), { recursive: true });

    const longFocus =
      "Implementing telemetry normalization for live execution step checklists across Antigravity, Claude Code, and VS Code Copilot adapters while preserving nested step arrays and avoiding 200-char scalar truncation in tool_start payloads. Extra detail: verifying snapshot JSON round-trip.";
    assert.ok(longFocus.length > 200 && longFocus.length <= MAX_EXECUTION_FOCUS_CHARS);

    const steps = [
      { title: "Inspect Antigravity adapter", status: "done" },
      { title: "Preserve update_steps array", status: "in_progress" },
      { title: "Check pending step", status: "pending" },
      { title: "Handle failed step", status: "failed" },
      { title: "Handle skipped step", status: "skipped" },
    ];

    const rows = [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-29T04:00:00Z",
        content: "Active Workspaces:\n- c:/Projects/DemoApp\nTrack steps cleanly",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-29T04:00:02Z",
        tool_calls: [
          {
            name: "Update_Steps",
            args: {
              steps,
            },
          },
          {
            name: "update_focus",
            args: {
              focus: JSON.stringify(longFocus),
            },
          },
          {
            name: "read_file",
            args: {
              Path: '"c:/Projects/DemoApp/src/index.ts"',
              Note: `"${"x".repeat(260)}"`,
            },
          },
        ],
      },
    ];
    await fs.writeFile(
      tpath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new AntigravityAdapter({ brainDir });
    const discovered = await adapter.discoverSessions();
    assert.equal(discovered.length, 1);

    const rawEvents = await adapter.parseSession(discovered[0]!);
    const snap = buildSessionSnapshot(rawEvents, {
      sessionId: cid,
      ide: "antigravity",
      nowEpochSec: Date.parse("2026-11-29T04:00:05Z") / 1000,
    });

    // Simulate SSE / HTTP JSON serialization round-trip
    const roundTripped = JSON.parse(JSON.stringify(snap)) as typeof snap;

    const stepsEv = roundTripped.events.find(
      (e) => e.kind === "tool_start" && e.toolName === "Update_Steps",
    );
    assert.ok(stepsEv, "expected update_steps tool_start event");
    assert.equal(stepsEv.summary, "Updated steps (1/5 done)");
    const stepsArgs = stepsEv.payload?.args as Record<string, unknown> | undefined;
    assert.ok(stepsArgs && Array.isArray(stepsArgs.steps), "payload.args.steps must be a real array");
    assert.notEqual(typeof stepsArgs.steps, "string");
    assert.deepEqual(stepsArgs.steps, steps);

    const focusEv = roundTripped.events.find(
      (e) => e.kind === "tool_start" && e.toolName === "update_focus",
    );
    assert.ok(focusEv, "expected update_focus tool_start event");
    assert.ok(focusEv.summary.startsWith("Focus: "));
    const focusArgs = focusEv.payload?.args as Record<string, unknown> | undefined;
    assert.equal(focusArgs?.focus, longFocus);

    const readEv = roundTripped.events.find(
      (e) => e.kind === "tool_start" && e.toolName === "read_file",
    );
    assert.ok(readEv, "expected read_file tool_start event");
    const readArgs = readEv.payload?.args as Record<string, unknown> | undefined;
    assert.equal(readArgs?.Path, "c:/Projects/DemoApp/src/index.ts");
    assert.equal((readArgs?.Note as string).length, 200);
  });

  it("Antigravity: caps >50 steps, oversized titles/statuses/focus, and handles stringified steps JSON", async () => {
    const brainDir = path.join(tmpDir, "brain-bounds");
    const cid = "bbbbbbbb-1111-2222-3333-444444444444";
    const tpath = path.join(
      brainDir,
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.mkdir(path.dirname(tpath), { recursive: true });

    const oversizedSteps = Array.from({ length: 65 }, (_, i) => ({
      title: `Step ${i + 1}: ${"a".repeat(300)}`,
      status: i === 0 ? "done" : `status_${"b".repeat(50)}`,
    }));
    const oversizedFocus = "f".repeat(650);

    await fs.writeFile(
      tpath,
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-29T04:05:00Z",
          content: "Active Workspaces:\n- c:/Projects/DemoApp\nStress test",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-29T04:05:02Z",
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: [
                  { title: "   ", status: "pending" },
                  "not-an-object",
                  ...oversizedSteps,
                ],
              },
            },
            {
              name: "update_steps",
              args: {
                steps: JSON.stringify(
                  JSON.stringify([
                    { title: "Stringified step", status: "in_progress" },
                  ]),
                ),
              },
            },
            {
              name: "update_focus",
              args: {
                focus: oversizedFocus,
              },
            },
          ],
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const adapter = new AntigravityAdapter({ brainDir });
    const discovered = await adapter.discoverSessions();
    const events = await adapter.parseSession(discovered[0]!);
    const snap = buildSessionSnapshot(events, {
      sessionId: cid,
      ide: "antigravity",
      nowEpochSec: Date.parse("2026-11-29T04:05:05Z") / 1000,
    });

    const stepEvents = snap.events.filter(
      (e) => e.kind === "tool_start" && e.toolName === "update_steps",
    );
    assert.equal(stepEvents.length, 2);

    const boundedSteps = (stepEvents[0]!.payload?.args as { steps: Array<{ title: string; status: string }> }).steps;
    assert.equal(boundedSteps.length, MAX_EXECUTION_STEPS);
    assert.equal(boundedSteps[0]!.title.length, MAX_EXECUTION_STEP_TITLE_CHARS);
    assert.equal(boundedSteps[0]!.status, "done");
    assert.equal(boundedSteps[1]!.status.length, MAX_EXECUTION_STEP_STATUS_CHARS);

    const stringifiedSteps = (stepEvents[1]!.payload?.args as { steps: Array<{ title: string; status: string }> }).steps;
    assert.deepEqual(stringifiedSteps, [
      { title: "Stringified step", status: "in_progress" },
    ]);

    const focusEv = snap.events.find(
      (e) => e.kind === "tool_start" && e.toolName === "update_focus",
    );
    const boundedFocus = (focusEv!.payload?.args as { focus: string }).focus;
    assert.equal(boundedFocus.length, MAX_EXECUTION_FOCUS_CHARS);
  });

  it("Claude Code: preserves TodoWrite, TaskCreate, and TaskUpdate structured inputs through buildSessionSnapshot", async () => {
    const claudeDir = path.join(tmpDir, "claude-projects");
    const projDir = path.join(claudeDir, "c--Projects-DemoApp");
    await fs.mkdir(projDir, { recursive: true });
    const sessId = "claude-steps-1";

    const todos = [
      { content: "Read schema", status: "completed" },
      {
        content: "Build checklist UI",
        status: "in_progress",
        activeForm: "Building checklist UI",
      },
      { content: "Run tests", status: "pending" },
    ];

    const rows = [
      {
        type: "user",
        uuid: "u1",
        sessionId: sessId,
        timestamp: "2026-11-29T04:10:00Z",
        cwd: "c:/Projects/DemoApp",
        message: { role: "user", content: "Track todos and tasks" },
      },
      {
        type: "assistant",
        uuid: "a1",
        sessionId: sessId,
        timestamp: "2026-11-29T04:10:02Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "call-todo-1",
              name: "TodoWrite",
              input: { todos },
            },
            {
              type: "tool_use",
              id: "call-task-create-1",
              name: "TaskCreate",
              input: {
                subject: "Verify telemetry normalizer",
                description: "Ensure structured step payloads survive snapshot normalization",
                activeForm: "Verifying telemetry normalizer",
              },
            },
            {
              type: "tool_use",
              id: "call-task-update-1",
              name: "TaskUpdate",
              input: {
                taskId: "1",
                status: "in_progress",
                subject: "Verify telemetry normalizer",
                activeForm: "Verifying telemetry normalizer",
              },
            },
          ],
        },
      },
    ];

    await fs.writeFile(
      path.join(projDir, `${sessId}.jsonl`),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new ClaudeCodeAdapter({ projectsDir: claudeDir });
    const discovered = await adapter.discoverSessions();
    assert.equal(discovered.length, 1);

    const events = await adapter.parseSession(discovered[0]!);
    const snap = JSON.parse(
      JSON.stringify(
        buildSessionSnapshot(events, {
          sessionId: sessId,
          ide: "claude-code",
          nowEpochSec: Date.parse("2026-11-29T04:10:05Z") / 1000,
        }),
      ),
    ) as ReturnType<typeof buildSessionSnapshot>;

    const todoEv = snap.events.find((e) => e.toolName === "TodoWrite");
    assert.ok(todoEv);
    assert.equal(todoEv.summary, "Updated todo list (1/3 done)");
    assert.deepEqual((todoEv.payload?.input as { todos: unknown[] }).todos, todos);

    const createEv = snap.events.find((e) => e.toolName === "TaskCreate");
    assert.ok(createEv);
    assert.equal(createEv.summary, "Created task: Verify telemetry normalizer");
    assert.deepEqual(createEv.payload?.input, {
      subject: "Verify telemetry normalizer",
      description: "Ensure structured step payloads survive snapshot normalization",
      activeForm: "Verifying telemetry normalizer",
    });

    const updateEv = snap.events.find((e) => e.toolName === "TaskUpdate");
    assert.ok(updateEv);
    assert.equal(updateEv.summary, "Updated task #1 (in_progress)");
    assert.deepEqual(updateEv.payload?.input, {
      taskId: "1",
      status: "in_progress",
      subject: "Verify telemetry normalizer",
      activeForm: "Verifying telemetry normalizer",
    });
  });

  it("VS Code Copilot: preserves manage_todo_list structured payloads across chatSessions and CLI events.jsonl", async () => {
    const storageDir = path.join(tmpDir, "vscode-storage");
    const wsDir = path.join(storageDir, "ws-todo-1");
    const chatDir = path.join(wsDir, "chatSessions");
    const copilotHomeDir = path.join(tmpDir, "copilot-home");
    const cliSessionDir = path.join(copilotHomeDir, "session-state", "cli-todo-1");

    await fs.mkdir(chatDir, { recursive: true });
    await fs.mkdir(cliSessionDir, { recursive: true });

    await fs.writeFile(
      path.join(wsDir, "workspace.json"),
      JSON.stringify({ folder: "file:///c%3A/Projects/DemoApp" }),
      "utf8",
    );

    const vscodeTodos = [
      { id: 1, title: "Inspect adapter", status: "completed", description: "Check fields" },
      { id: 2, title: "Add unit test", status: "in-progress" },
      { id: 3, title: "Run check", status: "not-started" },
    ];

    await fs.writeFile(
      path.join(chatDir, "vsc-todo-1.json"),
      JSON.stringify({
        sessionId: "vsc-todo-1",
        creationDate: Date.parse("2026-11-29T04:15:00Z"),
        lastMessageDate: Date.parse("2026-11-29T04:15:10Z"),
        requests: [
          {
            requestId: "req-1",
            timestamp: Date.parse("2026-11-29T04:15:00Z"),
            message: { text: "Update checklist" },
            modelState: { completedAt: Date.parse("2026-11-29T04:15:10Z") },
            response: [
              {
                kind: "toolInvocationSerialized",
                toolId: "manage_todo_list",
                toolCallId: "vsc-call-1",
                isComplete: true,
                invocationMessage: "Updating todo list",
                toolSpecificData: {
                  kind: "todoList",
                  todoList: vscodeTodos,
                },
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    const cliTodos = [
      { id: 1, title: "CLI step 1", status: "completed" },
      { id: 2, title: "CLI step 2", status: "in-progress" },
    ];

    await fs.writeFile(
      path.join(cliSessionDir, "events.jsonl"),
      [
        {
          type: "session.start",
          timestamp: "2026-11-29T04:20:00Z",
          data: {
            sessionId: "cli-todo-1",
            context: { cwd: "c:/Projects/DemoApp" },
          },
        },
        {
          type: "user.message",
          timestamp: "2026-11-29T04:20:01Z",
          data: { content: "Track CLI steps" },
        },
        {
          type: "tool.execution_start",
          timestamp: "2026-11-29T04:20:02Z",
          data: {
            toolName: "manage_todo_list",
            toolCallId: "cli-call-1",
            arguments: JSON.stringify({ todoList: cliTodos }),
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const adapter = new CopilotVSCodeAdapter({ storageDir, copilotHomeDir });
    const discovered = await adapter.discoverSessions();

    const vscSess = discovered.find((s) => s.sessionId === "vsc-todo-1");
    assert.ok(vscSess);
    const vscSnap = JSON.parse(
      JSON.stringify(
        buildSessionSnapshot(await adapter.parseSession(vscSess), {
          sessionId: vscSess.sessionId,
          ide: "copilot-vscode",
          nowEpochSec: Date.parse("2026-11-29T04:15:12Z") / 1000,
        }),
      ),
    ) as ReturnType<typeof buildSessionSnapshot>;

    const vscTodoEv = vscSnap.events.find(
      (e) => e.kind === "tool_start" && e.toolName === "manage_todo_list",
    );
    assert.ok(vscTodoEv);
    assert.deepEqual(
      (vscTodoEv.payload?.toolSpecificData as { todoList: unknown[] }).todoList,
      vscodeTodos,
    );

    const cliSess = discovered.find((s) => s.sessionId === "cli-todo-1");
    assert.ok(cliSess);
    const cliSnap = JSON.parse(
      JSON.stringify(
        buildSessionSnapshot(await adapter.parseSession(cliSess), {
          sessionId: cliSess.sessionId,
          ide: "copilot-vscode",
          nowEpochSec: Date.parse("2026-11-29T04:20:05Z") / 1000,
        }),
      ),
    ) as ReturnType<typeof buildSessionSnapshot>;

    const cliTodoEv = cliSnap.events.find(
      (e) => e.kind === "tool_start" && e.toolName === "manage_todo_list",
    );
    assert.ok(cliTodoEv);
    assert.equal(cliTodoEv.summary, "Updated todo list (1/2 done)");
    assert.deepEqual(
      (cliTodoEv.payload?.args as { todoList: unknown[] }).todoList,
      cliTodos,
    );

    assert.equal(summarizeToolCall("manage_todo_list", {}), "Updated todo list");
    assert.equal(
      summarizeToolCall("update_steps", {
        steps: [
          { title: "One", status: "done" },
          { title: "Two", status: "pending" },
        ],
      }),
      "Updated steps (1/2 done)",
    );
  });
});
