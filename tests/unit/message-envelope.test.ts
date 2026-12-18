import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runHookEmit } from "../../src/cli/commands/hook-emit.js";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CopilotVSCodeAdapter,
  EventBodyStore,
  PushBus,
  cleanHumanSummary,
  extractCleanMessageText,
  hasVisibleMessageMeta,
  parseMessageEnvelope,
} from "../../src/telemetry/index.js";

describe("S1-173: Message Envelope Parser & Telemetry Integration", () => {
  let tmpDir: string;
  let origHome: string | undefined;
  let origUserProfile: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-studio-s1-173-"));
    origHome = process.env.HOME;
    origUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
  });

  afterEach(async () => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("parses plain text and unknown HTML/JSX tags without altering them", () => {
    const plain = "  Fix the button\n\nwith exact spacing  ";
    const resPlain = parseMessageEnvelope(plain);
    assert.equal(resPlain.hadEnvelope, false);
    assert.equal(resPlain.body, plain);
    assert.equal(resPlain.meta, undefined);
    assert.equal(hasVisibleMessageMeta(resPlain.meta), false);

    const jsx = "Render <div><Button variant=\"primary\" /><T>ok</T></div> when a < b.";
    const resJsx = parseMessageEnvelope(jsx);
    assert.equal(resJsx.hadEnvelope, false);
    assert.equal(resJsx.body, jsx);
    assert.equal(resJsx.meta, undefined);
  });

  it("protects tags inside fenced code blocks and inline backticks", () => {
    const raw = [
      "<USER_REQUEST>",
      "Please keep `<USER_SETTINGS_CHANGE>` inline and this block:",
      "```xml",
      "<USER_REQUEST>inner literal</USER_REQUEST>",
      "<system-reminder>do not strip</system-reminder>",
      "```",
      "~~~html",
      "<ADDITIONAL_METADATA>keep me</ADDITIONAL_METADATA>",
      "~~~",
      "</USER_REQUEST>",
      "<system-reminder>real harness reminder</system-reminder>",
    ].join("\n");

    const res = parseMessageEnvelope(raw);
    assert.equal(res.hadEnvelope, true);
    assert.ok(res.body.includes("`<USER_SETTINGS_CHANGE>`"));
    assert.ok(res.body.includes("<USER_REQUEST>inner literal</USER_REQUEST>"));
    assert.ok(res.body.includes("<system-reminder>do not strip</system-reminder>"));
    assert.ok(res.body.includes("<ADDITIONAL_METADATA>keep me</ADDITIONAL_METADATA>"));
    assert.ok(!res.body.includes("real harness reminder"));
    assert.deepEqual(res.meta?.strippedTags, ["system-reminder", "user_request"]);
    assert.equal(hasVisibleMessageMeta(res.meta), false);
  });

  it("parses Antigravity USER_REQUEST, ADDITIONAL_METADATA (time + uploaded images), and USER_SETTINGS_CHANGE", () => {
    const raw = [
      "<USER_REQUEST>",
      "Investigate the broken messages view shown in this screenshot.",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-18T01:55:08-05:00.",
      "The user has uploaded 2 image(s):",
      "- C:\\Users\\alice\\AppData\\Local\\Temp\\media_123.png",
      "- /tmp/screenshots/console_error.webp",
      "You can embed this image in an artifact if you need the USER to review it.",
      "Custom workspace note: branch=main",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");

    const res = parseMessageEnvelope(raw);
    assert.equal(res.hadEnvelope, true);
    assert.equal(
      res.body,
      "Investigate the broken messages view shown in this screenshot.",
    );
    assert.equal(hasVisibleMessageMeta(res.meta), true);
    assert.deepEqual(res.meta?.settingsChanges, [
      {
        setting: "Model Selection",
        from: "None",
        to: "Gemini 4 Neon (XHigh)",
      },
    ]);
    assert.deepEqual(res.meta?.attachments, [
      {
        kind: "image",
        label: "media_123.png",
        path: "C:\\Users\\alice\\AppData\\Local\\Temp\\media_123.png",
      },
      {
        kind: "image",
        label: "console_error.webp",
        path: "/tmp/screenshots/console_error.webp",
      },
    ]);
    assert.deepEqual(res.meta?.notes, [
      {
        kind: "metadata",
        label: "Metadata",
        text: "Custom workspace note: branch=main",
      },
    ]);
    assert.deepEqual(res.meta?.strippedTags, [
      "additional_metadata",
      "user_request",
      "user_settings_change",
    ]);
  });

  it("handles multiple USER_REQUEST blocks, unclosed/truncated wrappers, and Antigravity SYSTEM_MESSAGE preamble", () => {
    const multi = [
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-12-18T01:55:08Z sender=parent-1 priority=HIGH content=Finish S1-173 cleanly.",
      "</SYSTEM_MESSAGE>",
      "<USER_REQUEST>First instruction</USER_REQUEST>",
      "<USER_REQUEST>Second instruction",
      "<USER_SETTINGS_CHANGE>",
      'The user changed setting "Model Selection" from Claude 4.5 Sonnet to Claude 4.6 Opus (High). No need to comment on this change if the user doesn\'t ask about it.',
    ].join("\n");

    const res = parseMessageEnvelope(multi);
    assert.equal(res.hadEnvelope, true);
    assert.equal(res.body, "First instruction\n\nSecond instruction");
    assert.deepEqual(res.meta?.settingsChanges, [
      {
        setting: "Model Selection",
        from: "Claude 4.5 Sonnet",
        to: "Claude 4.6 Opus (High)",
      },
    ]);
    assert.deepEqual(res.meta?.notes, [
      {
        kind: "system",
        label: "System message",
        text: "Finish S1-173 cleanly.",
      },
    ]);
    assert.ok(res.meta?.strippedTags?.includes("system_message"));
    assert.ok(res.meta?.strippedTags?.includes("user_request"));
    assert.ok(res.meta?.strippedTags?.includes("user_settings_change"));
  });

  it("extracts Antigravity editor/workspace hints and suppresses boilerplate", () => {
    const raw = [
      "<USER_INFORMATION>OS: Windows</USER_INFORMATION>",
      "<ENVIRONMENT_DETAILS>Shell: powershell</ENVIRONMENT_DETAILS>",
      "<ACTIVE_EDITOR>",
      "Active File: d:\\Work\\Personal\\AgentVisualizer\\src\\telemetry\\message-envelope.ts",
      "</ACTIVE_EDITOR>",
      "<USER_REQUEST>Add unit tests</USER_REQUEST>",
    ].join("\n");

    const res = parseMessageEnvelope(raw);
    assert.equal(res.body, "Add unit tests");
    assert.deepEqual(res.meta?.contextItems, [
      {
        kind: "editor",
        label: "Editor: message-envelope.ts",
        detail: "d:\\Work\\Personal\\AgentVisualizer\\src\\telemetry\\message-envelope.ts",
      },
    ]);
    assert.equal(res.meta?.notes, undefined);
  });

  it("parses Claude Code slash commands, command output, caveat, system-reminder, IDE context, and task-notification", () => {
    const cmdRaw = [
      "<command-message>team-setup</command-message>",
      "<command-name>team-setup</command-name>",
      "<command-args>--check</command-args>",
      "<local-command-caveat>Caveat: local command output</local-command-caveat>",
      "<local-command-stdout>All checks passed.</local-command-stdout>",
      "<local-command-stderr>Minor warning</local-command-stderr>",
    ].join("\n");

    const resCmd = parseMessageEnvelope(cmdRaw);
    assert.equal(resCmd.hadEnvelope, true);
    assert.equal(resCmd.body, "/team-setup --check");
    assert.deepEqual(resCmd.meta?.slashCommand, {
      name: "/team-setup",
      args: "--check",
    });
    assert.deepEqual(resCmd.meta?.notes, [
      {
        kind: "command_output",
        label: "Command output",
        text: "All checks passed.",
      },
      {
        kind: "command_error",
        label: "Command error",
        text: "Minor warning",
      },
    ]);
    assert.ok(!resCmd.meta?.notes?.some((n) => n.text.includes("Caveat:")));

    const ctxRaw = [
      "<ide_opened_file>The user opened the file /repo/src/server/index.ts in the IDE.</ide_opened_file>",
      "<ide_selection>Selected lines 10-15 from /repo/web/App.tsx</ide_selection>",
      "<system-reminder>Do not mention this.</system-reminder>",
      "Audit the startup sequence",
    ].join("\n");

    const resCtx = parseMessageEnvelope(ctxRaw);
    assert.equal(resCtx.body, "Audit the startup sequence");
    assert.deepEqual(resCtx.meta?.contextItems, [
      {
        kind: "opened_file",
        label: "Opened: index.ts",
        detail: "/repo/src/server/index.ts",
      },
      {
        kind: "selection",
        label: "Selection: App.tsx",
        detail: "Selected lines 10-15 from /repo/web/App.tsx",
      },
    ]);
    assert.equal(resCtx.meta?.notes, undefined);

    const taskRaw = [
      "<task-notification>",
      "<task-id>task-42</task-id>",
      "<status>completed</status>",
      "<summary>Build succeeded</summary>",
      "<result>0 errors in 1.2s</result>",
      "</task-notification>",
    ].join("\n");

    const resTask = parseMessageEnvelope(taskRaw);
    assert.equal(resTask.body, "Build succeeded (completed)");
    assert.deepEqual(resTask.meta?.contextItems, [
      {
        kind: "task",
        label: "Build succeeded (completed)",
        detail: "id: task-42 · status: completed",
      },
    ]);
    assert.deepEqual(resTask.meta?.notes, [
      {
        kind: "task_result",
        label: "Task result",
        text: "0 errors in 1.2s",
      },
    ]);
  });

  it("parses VS Code / Copilot attachments, editorContext, current_file, selection, and reminderInstructions", () => {
    const raw = [
      "<attachments>",
      '<attachment id="a1" filePath="c:\\repo\\src\\app.ts" name="app.ts">ignored</attachment>',
      '<attachment filePath="/tmp/ui-bug.png" />',
      "</attachments>",
      "<editorContext>",
      '<current_file path="src/server/routes.ts" />',
      "<selection>app.get('/api/health', handler)</selection>",
      "</editorContext>",
      "<reminderInstructions>Follow TypeScript strict mode.</reminderInstructions>",
      "<workspace_info>root=/repo</workspace_info>",
      "Fix the health route",
    ].join("\n");

    const res = parseMessageEnvelope(raw);
    assert.equal(res.hadEnvelope, true);
    assert.equal(res.body, "Fix the health route");
    assert.deepEqual(res.meta?.attachments, [
      { kind: "file", label: "app.ts", path: "c:\\repo\\src\\app.ts" },
      { kind: "image", label: "ui-bug.png", path: "/tmp/ui-bug.png" },
    ]);
    assert.deepEqual(res.meta?.contextItems, [
      {
        kind: "editor",
        label: "Editor: routes.ts",
        detail: "src/server/routes.ts",
      },
      {
        kind: "selection",
        label: "Selection: app.get('/api/health', handler)",
        detail: "app.get('/api/health', handler)",
      },
    ]);
  });

  it("enforces non-empty fallbacks when body outside wrappers is empty", () => {
    const onlySettings =
      "<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Auto to Gemini 4 Neon.</USER_SETTINGS_CHANGE>";
    assert.equal(
      extractCleanMessageText(onlySettings),
      "Model Selection: Auto → Gemini 4 Neon",
    );

    const onlyNote =
      "<local-command-stdout>Directory is clean.</local-command-stdout>";
    const resNote = parseMessageEnvelope(onlyNote);
    assert.equal(resNote.body, "Directory is clean.");
    assert.equal(resNote.meta?.notes, undefined);

    const onlyAttachment =
      '<attachments><attachment filePath="/tmp/diagram.svg" /></attachments>';
    assert.equal(extractCleanMessageText(onlyAttachment), "Attached diagram.svg");
  });

  it("cleanHumanSummary strips envelope metadata before summarizing", () => {
    const raw = [
      "<ADDITIONAL_METADATA>The current local time is: 2026-12-18T00:00:00Z.</ADDITIONAL_METADATA>",
      "<USER_REQUEST>Explain why the **timeline** scrubber jumps</USER_REQUEST>",
    ].join("\n");
    assert.equal(
      cleanHumanSummary(raw, 130),
      "Explain why the timeline scrubber jumps",
    );
  });

  it("AntigravityAdapter extracts clean body/summary/title, messageMeta, bodyTruncated=false, and preserves MODEL_SELECTION_RE", async () => {
    const agConvId = "11111111-2222-3333-4444-555555555555";
    const brainDir = path.join(tmpDir, ".gemini", "antigravity", "brain");
    const logDir = path.join(brainDir, agConvId, ".system_generated", "logs");
    await fs.mkdir(logDir, { recursive: true });
    const pbPath = path.join(logDir, "transcript.jsonl");

    const hugeFiller = "x".repeat(2000);
    const wrappedContent = [
      "<USER_REQUEST>",
      "Fix the card title truncation bug",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-18T01:55:08Z.",
      "The user has uploaded 1 image(s):",
      "- /tmp/card-bug.png",
      `Extra detail: ${hugeFiller}`,
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh). No need to comment on this change if the user doesn't ask about it.",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");

    const rows = [
      {
        type: "USER_INPUT",
        created_at: "2026-12-18T01:55:08Z",
        content: wrappedContent,
      },
      {
        type: "GENERIC",
        created_at: "2026-12-18T01:55:10Z",
        content: "Done fixing the card title.",
      },
    ];
    await fs.writeFile(
      pbPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new AntigravityAdapter({
      brainDir,
    });
    const sessions = await adapter.discoverSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.title, "Fix the card title truncation bug");

    const fullBodies = new Map<string, string>();
    const events = await adapter.parseSession(sessions[0]!, {
      onFullBody: (id, body) => fullBodies.set(id, body),
    });

    const userEv = events.find((e) => e.kind === "user_input");
    assert.ok(userEv, "Expected user_input event");
    assert.equal(userEv.summary, "Human: Fix the card title truncation bug");
    assert.equal(userEv.payload?.body, "Fix the card title truncation bug");
    assert.equal(userEv.bodyTruncated, false);
    assert.equal(
      userEv.bodyLength,
      "Fix the card title truncation bug".length,
    );
    assert.equal(
      fullBodies.get(userEv.id),
      "Fix the card title truncation bug",
    );

    const meta = userEv.payload?.messageMeta as {
      settingsChanges?: Array<{ setting: string; from?: string; to: string }>;
      attachments?: Array<{ kind: string; label: string }>;
    };
    assert.deepEqual(meta?.settingsChanges, [
      {
        setting: "Model Selection",
        from: "None",
        to: "Gemini 4 Neon (XHigh)",
      },
    ]);
    assert.equal(meta?.attachments?.[0]?.label, "card-bug.png");

    // Ensure MODEL_SELECTION_RE still updated model on the session!
    const modelEv = events.find((e) => e.usageDelta?.model);
    assert.ok(modelEv?.usageDelta?.model?.includes("Gemini 4 Neon"));
  });

  it("ClaudeCodeAdapter & CopilotVSCodeAdapter extract clean prompts, titles, and messageMeta", async () => {
    const ws = path.join(tmpDir, "repo");
    await fs.mkdir(ws, { recursive: true });

    // Claude Code transcript
    const claudeProj = path.join(tmpDir, ".claude", "projects", "test-proj");
    await fs.mkdir(claudeProj, { recursive: true });
    const claudeFile = path.join(claudeProj, "claude-sess-1.jsonl");
    const claudeRows = [
      {
        type: "user",
        timestamp: "2026-12-18T02:00:00Z",
        cwd: ws,
        message: {
          content:
            "<ide_opened_file>The user opened the file /repo/src/index.ts in the IDE.</ide_opened_file>\n<system-reminder>Ignore</system-reminder>\nRefactor telemetry",
        },
      },
    ];
    await fs.writeFile(
      claudeFile,
      claudeRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const claudeAdapter = new ClaudeCodeAdapter({
      projectsDir: path.join(tmpDir, ".claude", "projects"),
    });
    const claudeSessions = await claudeAdapter.discoverSessions();
    assert.equal(claudeSessions.length, 1);
    assert.equal(claudeSessions[0]!.title, "Refactor telemetry");
    const claudeEvents = await claudeAdapter.parseSession(claudeSessions[0]!);
    const claudeUser = claudeEvents.find((e) => e.kind === "user_input");
    assert.equal(claudeUser?.payload?.body, "Refactor telemetry");
    assert.equal(claudeUser?.summary, "Human: Refactor telemetry");
    assert.equal(
      (
        claudeUser?.payload?.messageMeta as {
          contextItems?: Array<{ label: string }>;
        }
      )?.contextItems?.[0]?.label,
      "Opened: index.ts",
    );

    // Copilot VS Code transcript
    const copilotDir = path.join(tmpDir, ".copilot", "session-state", "cp-1");
    await fs.mkdir(copilotDir, { recursive: true });
    const cpEventsFile = path.join(copilotDir, "events.jsonl");
    const cpRows = [
      {
        type: "session.start",
        timestamp: "2026-12-18T02:05:00Z",
        data: { sessionId: "cp-1", cwd: ws },
      },
      {
        type: "user.message",
        timestamp: "2026-12-18T02:05:01Z",
        data: {
          content:
            '<attachments><attachment filePath="/repo/shot.png" /></attachments><reminderInstructions>Rules</reminderInstructions>Check the header alignment',
        },
      },
    ];
    await fs.writeFile(
      cpEventsFile,
      cpRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const cpAdapter = new CopilotVSCodeAdapter({
      storageDir: path.join(tmpDir, "vscode"),
      copilotHomeDir: path.join(tmpDir, ".copilot"),
    });
    const cpSessions = await cpAdapter.discoverSessions();
    assert.equal(cpSessions.length, 1);
    assert.equal(cpSessions[0]!.title, "Check the header alignment");
    const cpEvents = await cpAdapter.parseSession(cpSessions[0]!);
    const cpUser = cpEvents.find((e) => e.kind === "user_input");
    assert.equal(cpUser?.payload?.body, "Check the header alignment");
    assert.equal(cpUser?.summary, "Human: Check the header alignment");
    assert.equal(
      (
        cpUser?.payload?.messageMeta as {
          attachments?: Array<{ label: string; kind: string }>;
        }
      )?.attachments?.[0]?.label,
      "shot.png",
    );
  });

  it("hook-emit and PushBus parse userPromptSubmitted envelopes and redact secrets inside messageMeta", async () => {
    const ws = path.join(tmpDir, "ws");
    await fs.mkdir(ws, { recursive: true });
    const fakeSecret = "ghp_1234567890abcdef1234567890abcdef1234";
    const stdinPayload = JSON.stringify({
      session_id: "hook-s1",
      cwd: ws,
      hook_event_name: "UserPromptSubmit",
      prompt: [
        "<USER_REQUEST>Deploy the release</USER_REQUEST>",
        `<ADDITIONAL_METADATA>Note with token ${fakeSecret}</ADDITIONAL_METADATA>`,
      ].join("\n"),
    });

    const hookRes = await runHookEmit(
      ["--ide", "claude-code", "--no-http"],
      { stdinText: stdinPayload, stdout: () => {}, stderr: () => {} },
    );

    assert.equal(hookRes.exitCode, 0);
    assert.ok(hookRes.event);
    assert.equal(hookRes.event.summary, "Human: Deploy the release");
    assert.equal(hookRes.event.payload?.body, "Deploy the release");
    const hookMeta = hookRes.event.payload?.messageMeta as {
      notes?: Array<{ text: string }>;
    };
    assert.ok(hookMeta?.notes?.[0]?.text.includes("[REDACTED]"));
    assert.ok(!hookMeta?.notes?.[0]?.text.includes(fakeSecret));

    // Also verify PushBus.ingest parses unparsed raw user_input and redacts messageMeta
    const bodyStore = new EventBodyStore();
    const bus = new PushBus({ bodyStore });
    const ingestRes = bus.ingest([
      {
        ide: "antigravity",
        sessionId: "raw-push-1",
        agentId: "root",
        kind: "user_input",
        summary: "Human: raw",
        payload: {
          body: [
            "<USER_REQUEST>Check auth</USER_REQUEST>",
            `<USER_SETTINGS_CHANGE>The user changed setting \`API_KEY\` from old to ${fakeSecret}.</USER_SETTINGS_CHANGE>`,
          ].join("\n"),
        },
      },
    ]);
    assert.equal(ingestRes.accepted, 1);
    const ingested = ingestRes.events[0]!;
    assert.equal(ingested.summary, "Human: Check auth");
    assert.equal(ingested.payload?.body, "Check auth");
    assert.equal(bodyStore.get("raw-push-1", ingested.id)?.body, "Check auth");
    const pushMeta = ingested.payload?.messageMeta as {
      settingsChanges?: Array<{ to: string }>;
    };
    assert.equal(pushMeta?.settingsChanges?.[0]?.to, "[REDACTED]");
  });

  it("completes in linear time on pathological unclosed tags and backticks", () => {
    const pathological =
      "<USER_REQUEST>".repeat(5000) + "`".repeat(5000) + "hello";
    const start = performance.now();
    const res = parseMessageEnvelope(pathological);
    const elapsedMs = performance.now() - start;
    assert.ok(res.body.includes("hello"));
    assert.ok(elapsedMs < 250, `Expected <250ms, took ${elapsedMs.toFixed(1)}ms`);
  });
});
