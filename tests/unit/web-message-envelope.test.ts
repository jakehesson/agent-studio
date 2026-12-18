import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type { AgentNodeSnapshot, NormalizedEvent } from "../../web/src/types.js";
import type {
  MessageEnvelopeMeta,
  MessageSettingChange,
  ParsedMessageEnvelope,
  ResolvedMessageDisplay,
} from "../../web/src/utils/messageEnvelope.js";

interface MessageEnvelopeExports {
  parseMessageEnvelope(raw: string): ParsedMessageEnvelope;
  coerceMessageMeta(raw: unknown): MessageEnvelopeMeta | undefined;
  resolveMessageDisplay(rawText: string, payloadMeta?: unknown): ResolvedMessageDisplay;
  formatSettingChipLabel(change: MessageSettingChange): {
    shortLabel: string;
    tooltip: string;
  };
  hasClosedUserRequestTag(raw: string): boolean;
}

interface SmsMessageItem {
  kind: "message";
  event: NormalizedEvent;
  fullMarkdownText: string;
  messageMeta?: MessageEnvelopeMeta;
  replyToQuote?: string;
}

interface TopologyGroupingExports {
  extractSmsStreamWithMeta(opts: {
    events: NormalizedEvent[];
    agents: AgentNodeSnapshot[];
    thread: { key: "all"; kind: "all"; label: string; route: string };
  }): { entries: Array<SmsMessageItem | { kind: "tool_burst" }> };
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
    if (resolveImport) return resolveImport(specifier);
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
const messageEnvelope = loadTranspiledTsModule<MessageEnvelopeExports>(
  "web/src/utils/messageEnvelope.ts"
);
const topologyGrouping = loadTranspiledTsModule<TopologyGroupingExports>(
  "web/src/state/topologyGrouping.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "../utils/messageEnvelope.js") return messageEnvelope;
    throw new Error(`Unexpected import ${specifier}`);
  }
);

describe("Message Envelope Parser & UI Integration", () => {
  it("parses Antigravity USER_SETTINGS_CHANGE, USER_REQUEST, and ADDITIONAL_METADATA cleanly", () => {
    const raw = [
      "The user's message is:",
      "<USER_SETTINGS_CHANGE>",
      "The user's settings have changed:",
      "- Model Selection: None -> Gemini 4 Neon (XHigh)",
      "No need to comment on this unless relevant. If reporting what model you are, refer to Gemini 4.",
      "</USER_SETTINGS_CHANGE>",
      "<USER_REQUEST>",
      "Fix the Fold 7 split-screen layout in Messages.",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-18 01:55:00 UTC.",
      "The user has uploaded an image (path: C:\\Users\\alice\\.gemini\\antigravity\\brain\\abc\\media_123.png)",
      "Custom workspace note: testing dark/light parity",
      "</ADDITIONAL_METADATA>",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, "Fix the Fold 7 split-screen layout in Messages.");
    assert.deepEqual(parsed.meta?.settingsChanges, [
      {
        setting: "Model Selection",
        from: "None",
        to: "Gemini 4 Neon (XHigh)",
      },
    ]);
    assert.deepEqual(parsed.meta?.attachments, [
      {
        kind: "image",
        label: "media_123.png",
        path: "C:\\Users\\alice\\.gemini\\antigravity\\brain\\abc\\media_123.png",
      },
    ]);
    assert.equal(parsed.meta?.notes?.length, 1);
    assert.equal(parsed.meta?.notes?.[0]?.kind, "metadata");
    assert.equal(
      parsed.meta?.notes?.[0]?.text,
      "Custom workspace note: testing dark/light parity"
    );
    assert.ok(!parsed.meta?.notes?.[0]?.text.includes("local time"));
    assert.equal(messageEnvelope.hasClosedUserRequestTag(raw), true);
  });

  it("formats setting chip labels concisely with full from -> to tooltip", () => {
    const modelChip = messageEnvelope.formatSettingChipLabel({
      setting: "Model Selection",
      from: "None",
      to: "Gemini 4 Neon (XHigh)",
    });
    assert.equal(modelChip.shortLabel, "Model: Gemini 4 Neon (XHigh)");
    assert.equal(
      modelChip.tooltip,
      "Model Selection: None → Gemini 4 Neon (XHigh)"
    );

    const otherChip = messageEnvelope.formatSettingChipLabel({
      setting: "Planning Mode",
      to: "Fast",
    });
    assert.equal(otherChip.shortLabel, "Planning Mode: Fast");
    assert.equal(otherChip.tooltip, "Planning Mode: Fast");
  });

  it("parses Claude Code slash commands, outputs, IDE context, and task notifications", () => {
    const raw = [
      "<ide_opened_file>The user opened the file d:\\Work\\Personal\\AgentVisualizer\\.agent-team\\team.yaml in the IDE.</ide_opened_file>",
      "<ide_selection>line 12-18 in team.yaml</ide_selection>",
      "<command-name>/team-setup</command-name>",
      "<command-message>team-setup</command-message>",
      "<command-args>--check</command-args>",
      "<local-command-stdout>All 3 IDE targets verified.</local-command-stdout>",
      "<local-command-stderr>Warning: deprecated alias</local-command-stderr>",
      "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these.</local-command-caveat>",
      "<system-reminder>Remember to update board via MCP.</system-reminder>",
      "<task-notification><task-id>t1</task-id><status>completed</status><summary>Compiled check</summary><result>0 errors</result></task-notification>",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, "/team-setup --check");
    assert.deepEqual(parsed.meta?.slashCommand, {
      name: "/team-setup",
      args: "--check",
    });
    assert.equal(parsed.meta?.contextItems?.length, 3);
    assert.equal(parsed.meta?.contextItems?.[0]?.label, "Opened: team.yaml");
    assert.equal(parsed.meta?.contextItems?.[1]?.kind, "selection");
    assert.equal(parsed.meta?.contextItems?.[2]?.label, "Task: Compiled check");
    assert.deepEqual(
      parsed.meta?.notes?.map((n) => [n.kind, n.label, n.text]),
      [
        ["command_output", "Command output", "All 3 IDE targets verified."],
        ["command_error", "Command error", "Warning: deprecated alias"],
        ["system", "System reminder", "Remember to update board via MCP."],
        ["task_result", "Task result", "0 errors"],
      ]
    );
  });

  it("parses Copilot VS Code attachments, editorContext, workspace_info, and reminderInstructions", () => {
    const raw = [
      '<attachments><attachment id="a1" filePath="src/server/api.ts" name="api.ts" /><attachment id="a2" path="/tmp/shot.webp" /></attachments>',
      "<editorContext>Active file: web/src/components/ActivityFeed.ts</editorContext>",
      "<workspace_info>Workspace: d:\\Work\\Personal\\AgentVisualizer</workspace_info>",
      "<reminderInstructions>Keep embed=1 scoped.</reminderInstructions>",
      "Please inspect the API route.",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, "Please inspect the API route.");
    assert.deepEqual(parsed.meta?.attachments, [
      { kind: "file", label: "api.ts", path: "src/server/api.ts" },
      { kind: "image", label: "shot.webp", path: "/tmp/shot.webp" },
    ]);
    assert.equal(parsed.meta?.contextItems?.[0]?.label, "Editor: ActivityFeed.ts");
    assert.equal(parsed.meta?.contextItems?.[1]?.label, "Workspace: AgentVisualizer");
    assert.equal(parsed.meta?.notes, undefined);
  });

  it("never strips HTML/JSX or tags inside fenced code blocks and inline backticks", () => {
    const raw = [
      "Render `<USER_REQUEST>inline</USER_REQUEST>` inside `<Button>Click</Button>`:",
      "```xml",
      "<USER_REQUEST>Do not strip fenced example</USER_REQUEST>",
      "<system-reminder>Keep fenced reminder</system-reminder>",
      "```",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, false);
    assert.equal(parsed.body, raw);
    assert.equal(messageEnvelope.hasClosedUserRequestTag(raw), false);
  });

  it("handles truncated trailing known tags and merges backend payload.messageMeta without duplicates", () => {
    const raw = [
      "<USER_SETTINGS_CHANGE>",
      "- Model Selection: None -> Gemini 4 Neon (XHigh)",
      "</USER_SETTINGS_CHANGE>",
      "<USER_REQUEST>Short prompt</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The user has uploaded an image (path: /tmp/screenshot.png)",
      "Tail note truncated mid-stream",
    ].join("\n");

    const backendMeta: MessageEnvelopeMeta = {
      hadEnvelope: true,
      settingsChanges: [
        { setting: "Model Selection", from: "None", to: "Gemini 4 Neon (XHigh)" },
      ],
      attachments: [
        { kind: "image", label: "screenshot.png", path: "/tmp/screenshot.png" },
      ],
      contextItems: [{ kind: "workspace", label: "Workspace: AgentVisualizer" }],
    };

    const resolved = messageEnvelope.resolveMessageDisplay(raw, backendMeta);
    assert.equal(resolved.parsedFromRaw, true);
    assert.equal(resolved.text, "Short prompt");
    assert.equal(resolved.meta?.settingsChanges?.length, 1);
    assert.equal(resolved.meta?.attachments?.length, 1);
    assert.equal(resolved.meta?.contextItems?.length, 1);
    assert.equal(resolved.meta?.notes?.[0]?.text, "Tail note truncated mid-stream");
    assert.equal(messageEnvelope.hasClosedUserRequestTag(raw), true);
  });

  it("returns non-empty body when an envelope contains only metadata or XSS-like strings", () => {
    const raw =
      "<USER_SETTINGS_CHANGE>- Model Selection: <script>alert(1)</script> -> Gemini 4</USER_SETTINGS_CHANGE>";
    const resolved = messageEnvelope.resolveMessageDisplay(raw, { invalid: 123 });
    assert.equal(resolved.parsedFromRaw, true);
    assert.equal(
      resolved.text,
      "Model Selection: <script>alert(1)</script> → Gemini 4"
    );
    assert.equal(
      resolved.meta?.settingsChanges?.[0]?.from,
      "<script>alert(1)</script>"
    );
  });

  it("integrates with extractSmsStreamWithMeta to keep fullMarkdownText clean and populate messageMeta", () => {
    const agents: AgentNodeSnapshot[] = [
      {
        id: "root",
        label: "Coordinator",
        ide: "antigravity",
        status: "WORKING",
        toolCalls: 0,
        messagesSent: 1,
        messagesReceived: 1,
      },
    ];
    const events: NormalizedEvent[] = [
      {
        id: "ev-user-1",
        ts: "2026-12-18T01:55:00.000Z",
        epoch: 1_797_645_300_000,
        ide: "antigravity",
        sessionId: "sess-1",
        agentId: "ext:human",
        targetAgentId: "root",
        kind: "user_input",
        summary: "Inspect message envelopes",
        payload: {
          body: [
            "<USER_SETTINGS_CHANGE>",
            "- Model Selection: None -> Gemini 4 Neon (XHigh)",
            "</USER_SETTINGS_CHANGE>",
            "<USER_REQUEST>",
            "Inspect message envelopes",
            "</USER_REQUEST>",
            "<ADDITIONAL_METADATA>",
            "The current local time is: 2026-12-18 01:55:00 UTC.",
            "The user has uploaded an image (path: C:\\media\\capture.png)",
            "</ADDITIONAL_METADATA>",
          ].join("\n"),
        },
      },
    ];

    const res = topologyGrouping.extractSmsStreamWithMeta({
      events,
      agents,
      thread: {
        key: "all",
        kind: "all",
        label: "All Session Messages",
        route: "All Session Messages",
      },
    });

    assert.equal(res.entries.length, 1);
    const msg = res.entries[0] as SmsMessageItem;
    assert.equal(msg.kind, "message");
    assert.equal(msg.fullMarkdownText, "Inspect message envelopes");
    assert.equal(
      msg.messageMeta?.settingsChanges?.[0]?.to,
      "Gemini 4 Neon (XHigh)"
    );
    assert.equal(msg.messageMeta?.attachments?.[0]?.label, "capture.png");
  });

  it("handles multi-line Antigravity uploaded-image boilerplate without leaking notes", () => {
    const raw = [
      "<USER_REQUEST>Review the layout</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-18 02:00:00 UTC.",
      "The user has uploaded 1 image(s):",
      "- C:/Users/alice/media.png",
      "You can embed this image in an artifact using standard markdown.",
      "</ADDITIONAL_METADATA>",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, "Review the layout");
    assert.deepEqual(parsed.meta?.attachments, [
      { kind: "image", label: "media.png", path: "C:/Users/alice/media.png" },
    ]);
    assert.equal(parsed.meta?.notes, undefined);
  });

  it("promotes note-only <local-command-stdout> to body without duplicating in meta.notes", () => {
    const raw = "<local-command-stdout>Tests passed: 14/14</local-command-stdout>";
    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, "Tests passed: 14/14");
    assert.equal(parsed.meta?.notes, undefined);
  });

  it("returns non-empty fallback body for boilerplate-only <reminderInstructions>", () => {
    const raw = "<reminderInstructions>Follow workspace rules.</reminderInstructions>";
    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, raw);
    assert.equal(parsed.meta?.notes, undefined);
  });

  it("separates unclosed <USER_REQUEST> cleanly when followed by <USER_SETTINGS_CHANGE>", () => {
    const raw = [
      "<USER_REQUEST>Check the responsive split view",
      "<USER_SETTINGS_CHANGE>",
      "- Model Selection: None -> Gemini 4 Neon (XHigh)",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.hadEnvelope, true);
    assert.equal(parsed.body, "Check the responsive split view");
    assert.deepEqual(parsed.meta?.settingsChanges, [
      {
        setting: "Model Selection",
        from: "None",
        to: "Gemini 4 Neon (XHigh)",
      },
    ]);
  });

  it("extracts content=... from [Message] inside <SYSTEM_MESSAGE>", () => {
    const raw = [
      "<USER_REQUEST>Proceed</USER_REQUEST>",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-12-18T02:00:00Z sender=root priority=HIGH content=Approved expanded scope",
      "</SYSTEM_MESSAGE>",
    ].join("\n");

    const parsed = messageEnvelope.parseMessageEnvelope(raw);
    assert.equal(parsed.body, "Proceed");
    assert.equal(parsed.meta?.notes?.[0]?.label, "System message");
    assert.equal(parsed.meta?.notes?.[0]?.text, "Approved expanded scope");
  });
});
