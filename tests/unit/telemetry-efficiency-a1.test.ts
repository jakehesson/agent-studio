import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { NormalizedEventSchema } from "../../src/schema/telemetry.js";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CopilotVSCodeAdapter,
  buildSessionSnapshot,
  canonicalDedupToolName,
  coerceToEnrichedEvent,
  computeToolSignature,
  computeUsageInsightsReport,
  deduplicateEvents,
  getChurnSignature,
  isAskHumanReattachEvent,
  isStateMutatingTransition,
  isStateQueryEvent,
  summarizeToolCall,
  type EnrichedEvent,
} from "../../src/telemetry/index.js";

function makeEv(
  partial: Partial<EnrichedEvent> & Pick<EnrichedEvent, "kind">,
): EnrichedEvent {
  const ts = partial.ts ?? "2026-12-10T12:00:00.000Z";
  return {
    id: partial.id ?? `ev-${Math.random().toString(36).slice(2, 10)}`,
    ts,
    epoch: partial.epoch ?? Date.parse(ts) / 1000,
    ide: partial.ide ?? "antigravity",
    channel: partial.channel ?? "passive",
    sessionId: partial.sessionId ?? "sess-a1",
    agentId: partial.agentId ?? "root",
    summary: partial.summary ?? partial.kind,
    ...partial,
  };
}

describe("S1-168 Telemetry Efficiency Hardening (Track A1)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-a1-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. NormalizedEventSchema accepts optional toolSignature <= 160 chars and canonicalDedupToolName maps execute -> shell", () => {
    const valid = NormalizedEventSchema.parse({
      id: "ev-1",
      ts: "2026-12-10T12:00:00.000Z",
      ide: "antigravity",
      sessionId: "s-1",
      agentId: "root",
      kind: "tool_start",
      toolName: "read_file",
      toolSignature: "read:src/index.ts@1-50",
      summary: "Read index.ts",
    });
    assert.equal(valid.toolSignature, "read:src/index.ts@1-50");

    assert.throws(() =>
      NormalizedEventSchema.parse({
        id: "ev-2",
        ts: "2026-12-10T12:00:00.000Z",
        ide: "antigravity",
        sessionId: "s-1",
        agentId: "root",
        kind: "tool_start",
        toolSignature: "x".repeat(161),
        summary: "Too long",
      }),
    );

    assert.equal(canonicalDedupToolName("execute"), "shell");
    assert.equal(canonicalDedupToolName("execute/runInTerminal"), "shell");
  });

  it("2. computeToolSignature produces distinct PII-free signatures <= 160 chars across reads, edits, shell, search & MCP", () => {
    const ws = path.join(tmpDir, "repo");

    // Paginated read slices
    const r1 = computeToolSignature(
      "read_file",
      { Path: path.join(ws, "src", "foo.ts"), StartLine: 1, EndLine: 50 },
      { workspaceRoot: ws },
    );
    const r2 = computeToolSignature(
      "read_file",
      { Path: path.join(ws, "src", "foo.ts"), StartLine: 51, EndLine: 100 },
      { workspaceRoot: ws },
    );
    const r3 = computeToolSignature(
      "read_file",
      { Path: path.join(ws, "src", "foo.ts"), StartLine: 51, EndLine: 100, ByteOffset: 4096 },
      { workspaceRoot: ws },
    );
    const rOutline = computeToolSignature(
      "view_file_outline",
      { Path: path.join(ws, "src", "foo.ts") },
      { workspaceRoot: ws },
    );
    const rItem = computeToolSignature(
      "view_code_item",
      { Path: path.join(ws, "src", "foo.ts"), NodePath: "MyClass.run" },
      { workspaceRoot: ws },
    );
    const rView = computeToolSignature(
      "str_replace_editor",
      { command: "view", path: path.join(ws, "src", "foo.ts"), start_line: 10, end_line: 20 },
      { workspaceRoot: ws },
    );

    assert.equal(r1, "read:src/foo.ts@1-50");
    assert.equal(r2, "read:src/foo.ts@51-100");
    assert.equal(r3, "read:src/foo.ts@51-100+b4096");
    assert.equal(rOutline, "read:src/foo.ts@outline");
    assert.equal(rItem, "read:src/foo.ts@item:myclass.run");
    assert.equal(rView, "read:src/foo.ts@10-20");
    assert.notEqual(r1, r2);
    assert.notEqual(r2, r3);

    // Distinct edit hunks on same file, zero raw content leaked
    const secretBody = "TOP_SECRET_FILE_BODY_SHOULD_NOT_APPEAR";
    const e1 = computeToolSignature(
      "edit_file",
      {
        Path: path.join(ws, "src", "foo.ts"),
        TargetContent: `${secretBody}_A`,
        ReplacementContent: "updatedA",
      },
      { workspaceRoot: ws },
    );
    const e2 = computeToolSignature(
      "edit_file",
      {
        Path: path.join(ws, "src", "foo.ts"),
        TargetContent: `${secretBody}_B`,
        ReplacementContent: "updatedB",
      },
      { workspaceRoot: ws },
    );
    const w1 = computeToolSignature(
      "write_file",
      { Path: path.join(ws, "src", "new.ts"), CodeContent: secretBody },
      { workspaceRoot: ws },
    );
    assert.ok(e1?.startsWith("edit:src/foo.ts#"));
    assert.ok(e2?.startsWith("edit:src/foo.ts#"));
    assert.ok(w1?.startsWith("write:src/new.ts#"));
    assert.notEqual(e1, e2);
    assert.ok(e1 && !e1.includes(secretBody));
    assert.ok(w1 && !w1.includes(secretBody));

    // Distinct shell commands & secret masking + query stripping + <= 160 cap
    const sGitStat = computeToolSignature("run_command", { CommandLine: "git diff --stat" });
    const sGitFoo = computeToolSignature("run_command", { CommandLine: "git diff -- src/foo.ts" });
    const sTest1 = computeToolSignature("execute", { command: "node --test dist-test/a.test.js" });
    const sTest2 = computeToolSignature("execute", { command: "node --test dist-test/b.test.js" });
    assert.notEqual(sGitStat, sGitFoo);
    assert.notEqual(sTest1, sTest2);

    const sSecret = computeToolSignature("run_command", {
      CommandLine: `curl -H "Authorization: Bearer supersecretvalue12345678" "https://api.example.com/v1/items?token=leak123&x=1" && echo ${"a".repeat(220)}`,
    });
    assert.ok(sSecret);
    assert.ok(sSecret.length <= 160);
    assert.ok(!sSecret.includes("supersecretvalue12345678"));
    assert.ok(!sSecret.includes("leak123"));

    // Home path stripped to ~/...
    const homeFile = path.join(os.homedir(), ".gemini", "notes.md");
    const rHome = computeToolSignature("read_file", { Path: homeFile });
    assert.equal(rHome, "read:~/.gemini/notes.md@full");

    // MCP signatures
    const mcpReattach = computeToolSignature("call_mcp_tool", {
      ToolName: "ask_human",
      Arguments: { promptId: "prompt-123" },
    });
    const mcpAsk = computeToolSignature("ask_human", {
      title: "Approve plan",
      questions: [{ header: "Scope", question: "Secret body prompt text?" }],
    });
    assert.equal(mcpReattach, "mcp:ask_human:reattach:prompt-123");
    assert.ok(mcpAsk?.startsWith("mcp:ask_human:ask:"));
    assert.ok(mcpAsk && !mcpAsk.includes("Secret body prompt text?"));

    const mcpPool = computeToolSignature("context_pool", { op: "put", key: "check-s1-168" });
    assert.equal(mcpPool, "mcp:context_pool:put:check-s1-168");
  });

  it("3. summarizeToolCall renders human-readable labels for context_pool, ask_human, open_studio, and telemetry", () => {
    assert.equal(
      summarizeToolCall("context_pool", { op: "pack", sprint: "S1" }),
      "Packed context pool (S1)",
    );
    assert.equal(
      summarizeToolCall("mcp__agent-studio__context_pool", { op: "get", key: "spec-s1" }),
      "Read context pool: spec-s1",
    );
    assert.equal(
      summarizeToolCall("call_mcp_tool", {
        ToolName: "context_pool",
        Arguments: { op: "put", key: "check-s1-168" },
      }),
      "Published context note: check-s1-168",
    );
    assert.equal(
      summarizeToolCall("ask_human", { promptId: "p-abc-123" }),
      "Re-attached ask_human (p-abc-123)",
    );
    assert.equal(
      summarizeToolCall("ask_human", {
        title: "Review design",
        questions: [{ question: "Proceed?" }],
      }),
      "Ask user: Review design",
    );
    assert.equal(
      summarizeToolCall("open_studio", { view: "mockups", mockupId: "usage-pills" }),
      "Opened Studio (mockups: usage-pills)",
    );
    assert.equal(
      summarizeToolCall("telemetry", { op: "insights", window: "30d" }),
      "Queried usage insights (30d)",
    );
    assert.equal(
      summarizeToolCall("telemetry", { op: "breakdown", window: "session" }),
      "Queried token breakdown (session)",
    );
    assert.equal(
      summarizeToolCall("telemetry", { op: "retrospective" }),
      "Loaded session retrospective",
    );
    assert.equal(
      summarizeToolCall("telemetry", { op: "handoff", summary: "Checkpointed S1-168" }),
      "Handoff: Checkpointed S1-168",
    );
  });

  it("4. PushBus coercion, normalizer merge, and all 3 passive adapters propagate toolSignature", async () => {
    // PushBus + Normalizer
    const hookEv = coerceToEnrichedEvent({
      ide: "claude-code",
      channel: "hook",
      sessionId: "merge-s1",
      agentId: "root",
      kind: "tool_start",
      toolName: "read_file",
      toolCallId: "tc-1",
      toolSignature: "read:src/app.ts@1-50",
      summary: "Read app.ts",
    });
    const passiveEv = coerceToEnrichedEvent({
      ide: "claude-code",
      channel: "passive",
      sessionId: "merge-s1",
      agentId: "root",
      kind: "tool_start",
      toolName: "read_file",
      toolCallId: "tc-1",
      summary: "Read app.ts",
    });
    assert.equal(hookEv.toolSignature, "read:src/app.ts@1-50");
    const merged = deduplicateEvents([hookEv, passiveEv]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.toolSignature, "read:src/app.ts@1-50");

    // AntigravityAdapter
    const brainDir = path.join(tmpDir, "brain");
    const agCid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const agPath = path.join(brainDir, agCid, ".system_generated", "logs", "transcript.jsonl");
    await fs.mkdir(path.dirname(agPath), { recursive: true });
    await fs.writeFile(
      agPath,
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-10T10:00:00Z",
          content: "Active Workspaces:\n- c:/Work/Demo\nCheck",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-10T10:00:01Z",
          tool_calls: [
            {
              name: "read_file",
              args: { Path: "c:/Work/Demo/src/a.ts", StartLine: 1, EndLine: 20 },
            },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          created_at: "2026-12-10T10:00:02Z",
          status: "DONE",
          content: "file contents",
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const agAdapter = new AntigravityAdapter({ brainDir });
    const [agSess] = await agAdapter.discoverSessions();
    assert.ok(agSess);
    const agEvents = await agAdapter.parseSession(agSess);
    const agStart = agEvents.find((e) => e.kind === "tool_start");
    const agEnd = agEvents.find((e) => e.kind === "tool_end");
    assert.equal(agStart?.toolSignature, "read:src/a.ts@1-20");
    assert.equal(agEnd?.toolSignature, "read:src/a.ts@1-20");

    // ClaudeCodeAdapter
    const claudeDir = path.join(tmpDir, "claude");
    const claudeProj = path.join(claudeDir, "C--Work-Demo");
    const claudeSid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    await fs.mkdir(claudeProj, { recursive: true });
    await fs.writeFile(
      path.join(claudeProj, `${claudeSid}.jsonl`),
      [
        {
          type: "user",
          uuid: "u1",
          sessionId: claudeSid,
          cwd: "C:\\Work\\Demo",
          timestamp: "2026-12-10T10:05:00Z",
          message: { role: "user", content: "Inspect" },
        },
        {
          type: "assistant",
          uuid: "a1",
          sessionId: claudeSid,
          timestamp: "2026-12-10T10:05:01Z",
          message: {
            id: "m1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              {
                type: "tool_use",
                id: "call-1",
                name: "Read",
                input: { file_path: "C:\\Work\\Demo\\src\\b.ts", offset: 10, limit: 30 },
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "u2",
          sessionId: claudeSid,
          timestamp: "2026-12-10T10:05:02Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const claudeAdapter = new ClaudeCodeAdapter({ projectsDir: claudeDir });
    const [cSess] = await claudeAdapter.discoverSessions();
    assert.ok(cSess);
    const cEvents = await claudeAdapter.parseSession(cSess);
    const cStart = cEvents.find((e) => e.kind === "tool_start");
    const cEnd = cEvents.find((e) => e.kind === "tool_end");
    assert.equal(cStart?.toolSignature, "read:src/b.ts@10-30");
    assert.equal(cEnd?.toolSignature, "read:src/b.ts@10-30");

    // CopilotVSCodeAdapter (chatSessions toolInvocationSerialized + textEditGroup)
    const vscDir = path.join(tmpDir, "vscode");
    const wsDir = path.join(vscDir, "ws1");
    await fs.mkdir(path.join(wsDir, "chatSessions"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, "workspace.json"),
      JSON.stringify({ folder: "file:///c%3A/Work/Demo" }),
      "utf8",
    );
    const ms = Date.parse("2026-12-10T10:10:00Z");
    await fs.writeFile(
      path.join(wsDir, "chatSessions", "vsc-sig.json"),
      JSON.stringify({
        sessionId: "vsc-sig",
        creationDate: ms,
        requests: [
          {
            requestId: "req-1",
            timestamp: ms,
            modelId: "copilot/claude-sonnet-4.6",
            message: { text: "Edit file" },
            response: [
              {
                kind: "toolInvocationSerialized",
                toolId: "copilot_readFile",
                toolCallId: "tc-vsc-1",
                isComplete: true,
                invocationMessage: "Read src/c.ts",
                toolSpecificData: { filePath: "c:\\Work\\Demo\\src\\c.ts", startLine: 1, endLine: 40 },
              },
              {
                kind: "textEditGroup",
                uri: "file:///c%3A/Work/Demo/src/c.ts",
              },
            ],
            modelState: { value: 1, completedAt: ms + 1000 },
          },
        ],
      }),
      "utf8",
    );
    const vscAdapter = new CopilotVSCodeAdapter({ storageDir: vscDir });
    const [vSess] = await vscAdapter.discoverSessions();
    assert.ok(vSess);
    const vEvents = await vscAdapter.parseSession(vSess);
    const readStart = vEvents.find((e) => e.kind === "tool_start" && e.toolName === "copilot_readFile");
    const readEnd = vEvents.find((e) => e.kind === "tool_end" && e.toolName === "copilot_readFile");
    const editStart = vEvents.find((e) => e.kind === "tool_start" && e.toolName === "copilot_edit");
    assert.equal(readStart?.toolSignature, "read:src/c.ts@1-40");
    assert.equal(readEnd?.toolSignature, "read:src/c.ts@1-40");
    assert.equal(editStart?.toolSignature, "edit:src/c.ts");
  });

  it("5. repeated_tool_churn excludes ask_human re-attaches, resets state queries across mutations, and deduplicates errors by toolCallId", () => {
    const t0 = 1_700_000_000;
    const events: EnrichedEvent[] = [
      // 4 paginated read_file calls -> distinct toolSignatures -> NO churn
      ...[1, 51, 101, 151].map((start, i) =>
        makeEv({
          id: `pag-${i}`,
          epoch: t0 + i,
          kind: "tool_start",
          toolName: "read_file",
          toolSignature: `read:src/big.ts@${start}-${start + 49}`,
          summary: "Read big.ts",
        }),
      ),
      // 5 ask_human re-attaches -> excluded (null churn sig) -> NO churn
      ...Array.from({ length: 5 }, (_, i) =>
        makeEv({
          id: `reatt-${i}`,
          epoch: t0 + 10 + i,
          kind: "tool_start",
          toolName: "ask_human",
          toolSignature: "mcp:ask_human:reattach:prompt-99",
          summary: "Re-attached ask_human (prompt-99)",
        }),
      ),
      // 4 board status checks separated by mutations & subagent turns -> 4 distinct epochs -> NO churn
      makeEv({
        id: "bs-1",
        epoch: t0 + 20,
        kind: "tool_start",
        toolName: "board",
        toolSignature: "mcp:board:status:all",
        summary: "Checked sprint board status",
      }),
      makeEv({
        id: "mut-1",
        epoch: t0 + 21,
        kind: "board_mutation",
        toolName: "board",
        toolSignature: "mcp:board:move:s1-1",
        summary: "Moved S1-1 -> dev",
      }),
      makeEv({
        id: "bs-2",
        epoch: t0 + 22,
        kind: "tool_start",
        toolName: "board",
        toolSignature: "mcp:board:status:all",
        summary: "Checked sprint board status",
      }),
      makeEv({
        id: "sub-1",
        epoch: t0 + 23,
        kind: "subagent_spawn",
        targetAgentId: "backend-engineer",
        summary: "Spawned backend-engineer",
      }),
      makeEv({
        id: "bs-3",
        epoch: t0 + 24,
        kind: "tool_start",
        toolName: "board",
        toolSignature: "mcp:board:status:all",
        summary: "Checked sprint board status",
      }),
      makeEv({
        id: "edit-1",
        epoch: t0 + 25,
        kind: "tool_start",
        toolName: "edit_file",
        toolSignature: "edit:src/a.ts#12345678",
        summary: "Edited a.ts",
      }),
      makeEv({
        id: "bs-4",
        epoch: t0 + 26,
        kind: "tool_start",
        toolName: "board",
        toolSignature: "mcp:board:status:all",
        summary: "Checked sprint board status",
      }),
      // 2 paired failing edit_file calls (4 error events, 2 distinct toolCallIds) -> errorCount = 2 (< 3 threshold, NO repeated_tool_churn)
      makeEv({
        id: "err-1-start",
        epoch: t0 + 30,
        kind: "tool_start",
        toolName: "edit_file",
        toolCallId: "call-err-1",
        toolSignature: "edit:src/b.ts#11111111",
        isError: true,
        status: "error",
        summary: "Edited b.ts",
      }),
      makeEv({
        id: "err-1-end",
        epoch: t0 + 31,
        kind: "tool_end",
        toolName: "edit_file",
        toolCallId: "call-err-1",
        toolSignature: "edit:src/b.ts#11111111",
        isError: true,
        status: "error",
        summary: "Failed: Edited b.ts",
      }),
      makeEv({
        id: "err-2-start",
        epoch: t0 + 32,
        kind: "tool_start",
        toolName: "edit_file",
        toolCallId: "call-err-2",
        toolSignature: "edit:src/b.ts#22222222",
        isError: true,
        status: "error",
        summary: "Edited b.ts",
      }),
      makeEv({
        id: "err-2-end",
        epoch: t0 + 33,
        kind: "tool_end",
        toolName: "edit_file",
        toolCallId: "call-err-2",
        toolSignature: "edit:src/b.ts#22222222",
        isError: true,
        status: "error",
        summary: "Failed: Edited b.ts",
      }),
      makeEv({
        id: "turn-end",
        epoch: t0 + 40,
        kind: "assistant_turn_end",
        summary: "Done",
        usageDelta: {
          model: "claude-sonnet-4.6",
          inputTokens: 1_000,
          outputTokens: 200,
          cacheReadTokens: 10_000,
          cachedTokens: 10_000,
          isTotal: true,
        },
      }),
    ];

    const snap = buildSessionSnapshot(events, {
      sessionId: "no-false-churn",
      ide: "antigravity",
    });
    const breakdown = snap.usage?.breakdown;
    assert.ok(breakdown);
    assert.ok(
      !breakdown.insights.some((ins) => ins.id === "repeated_tool_churn"),
      "should not flag repeated_tool_churn on paginated reads, ask_human re-attaches, post-mutation status checks, or 2 deduped toolCallId failures",
    );
    const codeCat = breakdown.byCategory.find((c) => c.category === "code_editing");
    assert.equal(codeCat?.errorCount, 2);

    // Cross-session insights also excludes ask_human re-attaches and respects state epochs
    const report = computeUsageInsightsReport({ snapshots: [snap], window: "7d" });
    assert.equal(report.toolChurn.find((t) => t.toolName === "read_file")?.repeatBurstCount, 0);
    assert.equal(report.toolChurn.find((t) => t.toolName === "ask_human")?.repeatBurstCount, 0);
    assert.equal(report.toolChurn.find((t) => t.toolName === "board")?.repeatBurstCount, 0);
    assert.equal(report.toolChurn.find((t) => t.toolName === "edit_file")?.errors, 2);

    // 4 consecutive git status checks WITH NO intervening mutation MUST still trigger repeated_tool_churn
    const unmutatedChecks = Array.from({ length: 4 }, (_, i) =>
      makeEv({
        id: `gs-${i}`,
        epoch: t0 + i,
        kind: "tool_start",
        toolName: "run_command",
        toolSignature: "shell:git status#abcdef12",
        summary: "Checked git status",
      }),
    );
    const churnSnap = buildSessionSnapshot(unmutatedChecks, {
      sessionId: "unmutated-status-churn",
      ide: "claude-code",
    });
    assert.ok(
      churnSnap.usage?.breakdown?.insights.some((i) => i.id === "repeated_tool_churn"),
    );

    // Direct helper unit assertions
    assert.equal(
      isAskHumanReattachEvent(
        makeEv({
          kind: "tool_start",
          toolName: "ask_human",
          toolSignature: "mcp:ask_human:reattach:p1",
        }),
      ),
      true,
    );
    assert.equal(
      isAskHumanReattachEvent(
        makeEv({
          kind: "tool_start",
          toolName: "ask_human",
          toolSignature: "mcp:ask_human:ask:12345678",
          summary: "Ask user: Proceed?",
        }),
      ),
      false,
    );
    assert.equal(
      isStateQueryEvent(
        makeEv({
          kind: "tool_start",
          toolSignature: "mcp:board:next:all",
          summary: "Checked next ready work items",
        }),
      ),
      true,
    );
    assert.equal(
      isStateMutatingTransition(
        makeEv({ kind: "tool_start", toolName: "str_replace_editor", payload: { command: "view" } }),
      ),
      false,
    );
    assert.equal(
      isStateMutatingTransition(
        makeEv({ kind: "tool_start", toolName: "str_replace_editor", payload: { command: "str_replace" } }),
      ),
      true,
    );
    assert.equal(
      getChurnSignature(
        makeEv({
          kind: "tool_start",
          agentId: "root",
          toolName: "ask_human",
          toolSignature: "mcp:ask_human:reattach:p1",
        }),
        3,
      ),
      null,
    );
    assert.equal(
      getChurnSignature(
        makeEv({
          kind: "tool_start",
          agentId: "root",
          toolName: "board",
          toolSignature: "mcp:board:status:all",
          summary: "Checked sprint board status",
        }),
        3,
      ),
      "root::mcp:board:status:all::e3",
    );
  });

  it("6. heavy_shell_output calibrates strictly on freshTokens and freshSharePercent", () => {
    const t0 = 1_700_000_000;
    // 30,000 fresh tokens on shell across 2 calls -> warning vs opportunity
    const events: EnrichedEvent[] = [
      makeEv({ id: "u1", epoch: t0, kind: "user_input", summary: "Run full test" }),
      makeEv({
        id: "sh1",
        epoch: t0 + 1,
        kind: "tool_start",
        toolName: "run_command",
        summary: `Run npm test ${"a".repeat(300)}`,
      }),
      makeEv({
        id: "sh2",
        epoch: t0 + 2,
        kind: "tool_start",
        toolName: "run_command",
        summary: `Run tsc ${"b".repeat(300)}`,
      }),
      makeEv({
        id: "end",
        epoch: t0 + 3,
        kind: "assistant_turn_end",
        summary: "Done",
        usageDelta: {
          model: "claude-sonnet-4.6",
          inputTokens: 16_000,
          outputTokens: 4_000,
          cacheReadTokens: 40_000,
          cachedTokens: 40_000,
          isTotal: true,
        },
      }),
    ];
    const snap = buildSessionSnapshot(events, {
      sessionId: "shell-fresh-warn",
      ide: "claude-code",
    });
    const ins = snap.usage?.breakdown?.insights.find(
      (i) => i.id === "heavy_shell_output",
    );
    assert.ok(ins);
    assert.equal(ins.severity, "warning");
    assert.equal(ins.metricUnit, "%");
    assert.ok(ins.estimatedSavingsTokens && ins.estimatedSavingsTokens > 0);
    const shellBucket = snap.usage?.breakdown?.byCategory.find(
      (c) => c.category === "shell_build_tests",
    );
    assert.ok(shellBucket);
    assert.equal(
      ins.estimatedSavingsTokens,
      Math.round(shellBucket.freshTokens * 0.4),
    );
  });
});
