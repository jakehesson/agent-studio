import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runHookEmit } from "../../src/cli/commands/hook-emit.js";
import { scaffoldAgentTeam } from "../../src/templates/manifest.js";

const createdDirs: string[] = [];

function makeTempWorkspace(prefix = "av-hook-guard-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  scaffoldAgentTeam(dir, {
    projectId: "demo-guard",
    projectTitle: "Demo Guard",
    targets: ["antigravity", "claude-code", "copilot-vscode"],
    force: true,
  });
  return dir;
}

function getHookStatePath(workspaceRoot: string, sessionId: string): string {
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return path.join(workspaceRoot, ".agent-studio", "hook-state", `${hash}.json`);
}

afterEach(() => {
  delete process.env.AGENT_STUDIO_HOOK_NO_HTTP;
  delete process.env.AGENT_STUDIO_HOOK_NO_TELEMETRY_FALLBACK;
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("hook-emit guardrails, workspace isolation & 2-strike breaker", () => {
  it("honors --workspace, --no-http, and AGENT_STUDIO_HOOK_NO_TELEMETRY_FALLBACK without leaking to repo cwd", async () => {
    const dir = makeTempWorkspace();
    const repoTelemetryPath = path.join(process.cwd(), ".agent-studio", "telemetry.jsonl");
    const repoBefore = fs.existsSync(repoTelemetryPath)
      ? fs.statSync(repoTelemetryPath).size
      : null;

    let fetchCalled = 0;
    const res = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: "sess-iso-1",
          tool_name: "read_file",
          tool_input: { Path: path.join(dir, "src", "a.ts"), StartLine: 1, EndLine: 40 },
        }),
        stdout: () => {},
        stderr: () => {},
        fetchImpl: async () => {
          fetchCalled++;
          return new Response("{}", { status: 200 });
        },
      },
    );

    assert.equal(fetchCalled, 0);
    assert.equal(res.deliveredVia, "file");
    assert.equal(res.event?.toolSignature, "read:src/a.ts@1-40");

    const localLog = path.join(dir, ".agent-studio", "telemetry.jsonl");
    assert.ok(fs.existsSync(localLog));
    assert.match(fs.readFileSync(localLog, "utf8"), /read:src\/a\.ts@1-40/);

    const repoAfter = fs.existsSync(repoTelemetryPath)
      ? fs.statSync(repoTelemetryPath).size
      : null;
    assert.equal(repoAfter, repoBefore);

    process.env.AGENT_STUDIO_HOOK_NO_TELEMETRY_FALLBACK = "1";
    const noFallbackRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: "sess-iso-2",
          tool_name: "read_file",
          tool_input: { Path: path.join(dir, "src", "b.ts") },
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    assert.equal(noFallbackRes.deliveredVia, "none");
  });

  it("emits 2-strike advisory on consecutive failures and resets streak on success", async () => {
    const dir = makeTempWorkspace();
    const sessionId = "sess-2strike-1";
    const statePath = getHookStatePath(dir, sessionId);

    let out1 = "";
    const fail1 = await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUseFailure", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: sessionId,
          agent_id: "backend-engineer",
          tool_name: "edit_file",
          tool_input: { Path: path.join(dir, "src", "foo.ts"), Target: "a", Replacement: "b" },
        }),
        stdout: (c) => {
          out1 += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(fail1.exitCode, 0);
    assert.equal(out1.trim(), "");
    assert.ok(fs.existsSync(statePath));
    const st1 = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      errorStreaks: Record<string, { count: number; lastSignature?: string }>;
    };
    assert.equal(st1.errorStreaks["agent-backend-engineer::fs_edit"]?.count, 1);
    assert.match(
      st1.errorStreaks["agent-backend-engineer::fs_edit"]?.lastSignature ?? "",
      /^edit:src\/foo\.ts#/,
    );

    // 2nd consecutive failure (even via PostToolUse with is_error=true and canonical tool alias `Edit`)
    let out2 = "";
    const fail2 = await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: sessionId,
          agent_id: "backend-engineer",
          tool_name: "Edit",
          tool_input: { file_path: path.join(dir, "src", "foo.ts"), old_string: "a", new_string: "b" },
          tool_response: { is_error: true },
        }),
        stdout: (c) => {
          out2 += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(fail2.exitCode, 0);
    const parsed2 = JSON.parse(out2) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    assert.equal(parsed2.hookSpecificOutput?.hookEventName, "PostToolUse");
    assert.match(
      parsed2.hookSpecificOutput?.additionalContext ?? "",
      /\[agent-studio 2-strike breaker\] Edit failed 2 consecutive times/,
    );

    // New Copilot format PostToolUseFailure emits flat { additionalContext }
    let out3 = "";
    const fail3 = await runHookEmit(
      ["--ide", "copilot-vscode", "--event", "postToolUseFailure", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          sessionId,
          agentId: "agent-backend-engineer",
          toolName: "replace_file_content",
          toolArgs: { TargetFile: path.join(dir, "src", "foo.ts") },
        }),
        stdout: (c) => {
          out3 += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(fail3.exitCode, 0);
    const parsed3 = JSON.parse(out3) as { additionalContext?: string };
    assert.match(
      parsed3.additionalContext ?? "",
      /\[agent-studio 2-strike breaker\] replace_file_content failed 3 consecutive times/,
    );

    // Successful PostToolUse clears the streak
    let outOk = "";
    await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: sessionId,
          agent_id: "backend-engineer",
          tool_name: "edit_file",
          tool_input: { Path: path.join(dir, "src", "foo.ts") },
        }),
        stdout: (c) => {
          outOk += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(outOk.trim(), "");
    const stAfterReset = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      errorStreaks: Record<string, { count: number }>;
    };
    assert.equal(stAfterReset.errorStreaks["agent-backend-engineer::fs_edit"], undefined);
  });

  it("caps stored errorStreaks keys to 64 entries", async () => {
    const dir = makeTempWorkspace();
    const sessionId = "sess-cap-64";
    const statePath = getHookStatePath(dir, sessionId);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });

    const streaks: Record<string, { count: number; updatedAtMs: number }> = {};
    for (let i = 0; i < 70; i++) {
      streaks[`root::custom_tool_${i}`] = { count: 1, updatedAtMs: 1000 + i };
    }
    fs.writeFileSync(
      statePath,
      JSON.stringify({ sessionId, updatedAtMs: 2000, errorStreaks: streaks }),
      "utf8",
    );

    await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUseFailure", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: sessionId,
          tool_name: "custom_tool_new",
          tool_input: {},
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );

    const saved = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      errorStreaks: Record<string, { count: number }>;
    };
    assert.equal(Object.keys(saved.errorStreaks).length, 64);
    assert.ok(saved.errorStreaks["root::custom_tool_new"]);
  });

  it("emits non-blocking PreToolUse verbose-test tip with 60s cooldown and preserves deny contracts", async () => {
    const dir = makeTempWorkspace();
    const sessionId = "sess-tip-1";

    // Uncapped `node --test` triggers advisory tip (non-blocking)
    let out1 = "";
    const tipRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: sessionId,
          agent_id: "backend-engineer",
          tool_name: "Bash",
          tool_input: { command: "node --test dist-test/tests/unit/a.test.js" },
        }),
        stdout: (c) => {
          out1 += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(tipRes.denied, false);
    assert.equal(tipRes.exitCode, 0);
    const parsedTip = JSON.parse(out1) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    assert.equal(parsedTip.hookSpecificOutput?.hookEventName, "PreToolUse");
    assert.match(
      parsedTip.hookSpecificOutput?.additionalContext ?? "",
      /\[agent-studio output tip\] Prefer quiet\/capped output/,
    );

    // Immediate 2nd call within 60s cooldown suppresses duplicate tip
    let out2 = "";
    await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: sessionId,
          agent_id: "backend-engineer",
          tool_name: "Bash",
          tool_input: { command: "npm test" },
        }),
        stdout: (c) => {
          out2 += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(out2.trim(), "");

    // Already-quiet command never emits tip even on fresh session
    let outQuiet = "";
    await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: "sess-tip-quiet",
          agent_id: "backend-engineer",
          tool_name: "Bash",
          tool_input: { command: "node --test --test-reporter=dot dist-test/tests/unit/a.test.js" },
        }),
        stdout: (c) => {
          outQuiet += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(outQuiet.trim(), "");

    // New Copilot preToolUse strictly never emits additionalContext
    let outCopilot = "";
    const copilotRes = await runHookEmit(
      ["--ide", "copilot-vscode", "--event", "preToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          sessionId: "sess-tip-copilot",
          agentId: "backend-engineer",
          toolName: "run_in_terminal",
          toolArgs: { command: "npm test" },
        }),
        stdout: (c) => {
          outCopilot += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(copilotRes.denied, false);
    assert.equal(outCopilot.trim(), "");

    // Orchestrator deny contract stays intact even for `npm test`
    let outOrch = "";
    const orchDeny = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--workspace", dir, "--no-http"],
      {
        stdinText: JSON.stringify({
          session_id: "sess-tip-orch",
          agent_type: "orchestrator",
          tool_name: "Bash",
          tool_input: { command: "npm test" },
        }),
        stdout: (c) => {
          outOrch += c;
        },
        stderr: () => {},
      },
    );
    assert.equal(orchDeny.denied, true);
    assert.match(outOrch, /"permissionDecision":"deny"/);
    assert.doesNotMatch(outOrch, /output tip/);
  });

  it("scripts/run-tests.mjs supports quiet dot reporter by default and verbose spec override", () => {
    const runnerPath = path.resolve("scripts", "run-tests.mjs");
    assert.ok(fs.existsSync(runnerPath));

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;

    const dotRes = spawnSync(
      process.execPath,
      [runnerPath, "handoff-dispatcher.test.js"],
      { encoding: "utf8", env: { ...cleanEnv, AGENT_STUDIO_VERBOSE_TESTS: "0" } },
    );
    assert.equal(dotRes.status, 0, dotRes.stderr);
    const dotLines = (dotRes.stdout ?? "").trim().split(/\r?\n/);
    assert.ok(dotLines.length <= 15, `expected compact dot output, got ${dotLines.length} lines`);

    const specRes = spawnSync(
      process.execPath,
      [runnerPath, "--verbose", "handoff-dispatcher.test.js"],
      { encoding: "utf8", env: cleanEnv },
    );
    assert.equal(specRes.status, 0, specRes.stderr);
    assert.match(specRes.stdout ?? "", /✔|pass/i);
  });
});
