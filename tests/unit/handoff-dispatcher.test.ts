import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  boardAdd,
  boardHandoff,
  boardHandoffPack,
  boardMove,
  boardShow,
  type BoardEngineContext,
} from "../../src/board/engine.js";
import { createDefaultBoard, writeBoardAtomic } from "../../src/board/store.js";
import { runHookEmit } from "../../src/cli/commands/hook-emit.js";
import {
  installGlobalSetupAgent,
  planCompiledFiles,
} from "../../src/compiler/index.js";
import { poolPut } from "../../src/context-pool/engine.js";
import { buildContextAdvisoryMessage } from "../../src/telemetry/push-bus.js";
import { scaffoldAgentTeam } from "../../src/templates/manifest.js";

function makeBoardCtx(prefix = "av-handoff-disp-"): {
  dir: string;
  ctx: BoardEngineContext;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const boardPath = path.join(dir, "pipeline", "board.json");
  const board = createDefaultBoard({
    projectId: "demo-handoff",
  });
  fs.mkdirSync(path.dirname(boardPath), { recursive: true });
  fs.writeFileSync(boardPath, JSON.stringify(board, null, 2), "utf8");
  const ctx: BoardEngineContext = {
    project: {
      id: "demo-handoff",
      title: "Demo Handoff",
      root: dir,
      boardPath,
      teamPath: path.join(dir, ".agent-team", "team.yaml"),
      qaGateRequired: true,
      teamManifest: null,
    },
  };
  return { dir, ctx };
}

describe("Handoff Dispatcher — Board Engine & Handoff Pack", () => {
  it("records extended handoff fields, emits completeness warnings, and builds prefix-first handoff_pack", async () => {
    const { dir, ctx } = makeBoardCtx();
    try {
      const added = await boardAdd(ctx, {
        type: "story",
        role: "backend",
        title: "Refactor auth token refresh",
        ac: ["Keep refresh atomic", "Add regression tests"],
      });
      const itemId = added.data.id;
      await boardMove(ctx, { itemId, state: "dev", actor: "orchestrator" });

      // Incomplete dev handoff triggers non-breaking completeness warnings
      const incomplete = await boardHandoff(ctx, {
        itemId,
        kind: "fresh_context",
        actor: "backend-engineer",
        summary: "Started token refresh refactor",
        continuationBrief: "Finish refresh lock and tests",
      });
      assert.ok(incomplete.warnings && incomplete.warnings.length >= 3);
      assert.match(incomplete.text, /\[HANDOFF_COMPLETENESS_WARNING\]/);

      // Complete handoff with routing metadata & compact focus produces zero warnings
      const complete = await boardHandoff(ctx, {
        itemId,
        kind: "fresh_context",
        actor: "backend-engineer",
        targetRole: "backend-engineer",
        recommendedTier: "balanced",
        rerouteReason: "Fresh context after 58% drift threshold",
        compactFocus: "Preserve src/auth/refresh.ts lock ordering + unit tests",
        objective: "Finish atomic token refresh",
        summary: "Implemented lock skeleton; tests remaining",
        decisions: ["Use single-flight promise map per tenant"],
        modifiedFiles: ["src/auth/refresh.ts"],
        verifiedChecks: ["npm run check: pass"],
        remainingWork: ["Add unit test for concurrent refresh"],
        continuationBrief:
          "Add concurrent refresh regression test in tests/unit/refresh.test.ts and run npm test.",
        contextPercent: 58.2,
      });
      assert.equal(complete.warnings, undefined);
      assert.equal(complete.data.handoff?.target_role, "backend-engineer");
      assert.equal(complete.data.handoff?.recommended_tier, "balanced");
      assert.equal(
        complete.data.handoff?.compact_focus,
        "Preserve src/auth/refresh.ts lock ordering + unit tests",
      );

      // boardShow surfaces the extended fields
      const shown = await boardShow(ctx, { itemId });
      assert.match(shown.text, /target_role: backend-engineer/);
      assert.match(shown.text, /recommended_tier: balanced/);
      assert.match(shown.text, /compact_focus: Preserve src\/auth\/refresh\.ts/);

      // Seed a fresh context_pool entry to verify prefix-first assembly
      fs.mkdirSync(path.join(dir, "src", "auth"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "auth", "refresh.ts"),
        "export const refresh = () => true;\n",
        "utf8",
      );
      await poolPut(dir, "demo-handoff", {
        key: "auth-refresh-digest",
        kind: "file_digest",
        title: "Auth Refresh Module Digest",
        summary: "Single-flight refresh lock lives in src/auth/refresh.ts",
        files: ["src/auth/refresh.ts"],
        itemId,
        sprint: "S1",
      });

      // Queue mode (no itemId) lists pending handoffs
      const queue = await boardHandoffPack(ctx, {});
      assert.equal(queue.data.mode, "queue");
      assert.equal(queue.data.pending.length, 1);
      assert.equal(queue.data.pending[0]?.itemId, itemId);
      assert.equal(queue.data.pending[0]?.nextOp, "handoff_pack");
      assert.match(queue.text, /pending_handoffs: 1/);

      // Targeted item mode puts context_pool pack prefix-first and includes IDE guidance
      const ccPack = await boardHandoffPack(ctx, {
        itemId,
        ide: "claude-code",
      });
      assert.equal(ccPack.data.mode, "item");
      assert.equal(ccPack.data.contextPoolEntries, 1);
      const poolIdx = ccPack.text.indexOf("Shared Workspace Context Pack");
      const handoffIdx = ccPack.text.indexOf("Handoff Dispatch Pack");
      assert.ok(poolIdx >= 0 && handoffIdx > poolIdx, "context_pool must be prefix-first");
      assert.match(ccPack.text, /Flat 1-level delegation only/);
      assert.match(ccPack.text, /claude --agent handoff-dispatcher/);
      assert.match(
        ccPack.text,
        /Preserve src\/auth\/refresh\.ts lock ordering \+ unit tests/,
      );

      const agyPack = await boardHandoffPack(ctx, {
        itemId,
        ide: "antigravity",
      });
      assert.equal(agyPack.data.mode, "item");
      assert.match(agyPack.data.ideGuidance, /Nested subagent dispatch is supported/);

      const copilotPack = await boardHandoffPack(ctx, {
        itemId,
        ide: "copilot-vscode",
      });
      assert.equal(copilotPack.data.mode, "item");
      assert.match(copilotPack.data.ideGuidance, /silent truncation/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects boardHandoffPack when targeted item has no handoff record", async () => {
    const { dir, ctx } = makeBoardCtx();
    try {
      const added = await boardAdd(ctx, {
        type: "task",
        role: "backend",
        title: "Uncheckpointed task",
      });
      await assert.rejects(
        () => boardHandoffPack(ctx, { itemId: added.data.id }),
        /has no handoff record/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Handoff Dispatcher — Hybrid IDE-Aware Context Advisories", () => {
  it("guides non-board exploratory sessions to native /compact instead of board handoff", () => {
    const msg = buildContextAdvisoryMessage({
      band: "compact",
      contextPercent: 72,
      contextWindow: 200_000,
      handoffPercent: 55,
      isPreCompact: true,
      ide: "claude-code",
      hasActiveBoardItem: false,
      compactFocusHint: "Keep API contract notes",
    });
    assert.match(msg, /non-board session/);
    assert.match(msg, /native `\/compact`/);
    assert.match(msg, /Keep API contract notes/);
    assert.ok(!msg.includes("board { op: 'handoff'"));
  });

  it("emits IDE-specific guidance for Antigravity, Claude Code PreCompact, and Copilot", () => {
    const agy = buildContextAdvisoryMessage({
      band: "handoff",
      contextPercent: 56,
      contextWindow: 1_000_000,
      handoffPercent: 55,
      ide: "antigravity",
    });
    assert.match(agy, /handoff-dispatcher/);
    assert.match(agy, /invoke_subagent/);

    const cc = buildContextAdvisoryMessage({
      band: "compact",
      contextPercent: 74,
      contextWindow: 200_000,
      handoffPercent: 55,
      isPreCompact: true,
      ide: "claude-code",
      compactFocusHint: "Keep S1-150 modifiedFiles",
    });
    assert.match(cc, /PreCompact/);
    assert.match(cc, /claude --agent handoff-dispatcher/);
    assert.match(cc, /Keep S1-150 modifiedFiles/);

    const copilot = buildContextAdvisoryMessage({
      band: "compact",
      contextPercent: 71,
      contextWindow: 128_000,
      handoffPercent: 55,
      isPreCompact: true,
      ide: "copilot-vscode",
    });
    assert.match(copilot, /silent truncation/);
    assert.match(copilot, /context_pool/);
  });
});

describe("Handoff Dispatcher — Read-Only Hook Enforcement & Multi-IDE Compilation", () => {
  it("denies edit/shell tools for handoff-dispatcher via PreToolUse hook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "av-handoff-hook-"));
    const repoTelemetryPath = path.join(process.cwd(), ".agent-studio", "telemetry.jsonl");
    const repoTelemetryBefore = fs.existsSync(repoTelemetryPath)
      ? fs.statSync(repoTelemetryPath).size
      : null;
    try {
      scaffoldAgentTeam(dir, {
        projectId: "demo-hook",
        projectTitle: "Demo Hook",
        targets: ["antigravity", "claude-code", "copilot-vscode"],
        force: true,
      });

      let fetchCalls = 0;
      let stdoutText = "";
      const res = await runHookEmit(
        [
          "--ide",
          "claude-code",
          "--event",
          "PreToolUse",
          "--workspace",
          dir,
          "--no-http",
        ],
        {
          stdinText: JSON.stringify({
            session_id: "sess-hd-1",
            agent_type: "handoff-dispatcher",
            tool_name: "Edit",
            tool_input: { file_path: path.join(dir, "src", "app.ts") },
          }),
          stdout: (c) => {
            stdoutText += c;
          },
          stderr: () => {},
          fetchImpl: async () => {
            fetchCalls++;
            throw new Error("offline");
          },
        },
      );
      assert.equal(res.denied, true);
      assert.equal(res.exitCode, 0);
      assert.equal(res.deliveredVia, "file");
      assert.match(stdoutText, /"permissionDecision":"deny"/);
      assert.match(stdoutText, /Handoff Dispatcher is read-only/);

      // Shell tool also denied
      const bashRes = await runHookEmit(
        [
          "--ide",
          "copilot-vscode",
          "--event",
          "preToolUse",
          "--workspace",
          dir,
          "--no-http",
        ],
        {
          stdinText: JSON.stringify({
            sessionId: "sess-hd-2",
            agentName: "Handoff Dispatcher",
            toolName: "execute",
            toolArgs: { command: "rm -rf ." },
          }),
          stdout: () => {},
          stderr: () => {},
          fetchImpl: async () => {
            fetchCalls++;
            throw new Error("offline");
          },
        },
      );
      assert.equal(bashRes.denied, true);
      assert.equal(bashRes.deliveredVia, "file");

      // PreCompact emits Claude Code flat-nesting + compact focus advisory
      let preCompactOut = "";
      const pcRes = await runHookEmit(
        [
          "--ide",
          "claude-code",
          "--event",
          "PreCompact",
          "--workspace",
          dir,
          "--no-http",
        ],
        {
          stdinText: JSON.stringify({
            session_id: "sess-hd-3",
            agent_id: "backend-engineer",
          }),
          stdout: (c) => {
            preCompactOut += c;
          },
          stderr: () => {},
          fetchImpl: async () => {
            fetchCalls++;
            throw new Error("offline");
          },
        },
      );
      assert.equal(pcRes.denied, false);
      assert.equal(pcRes.deliveredVia, "file");
      assert.match(preCompactOut, /claude --agent handoff-dispatcher/);

      // --no-http skips HTTP entirely and --workspace isolates telemetry fallback to `dir`
      assert.equal(fetchCalls, 0);
      const isolatedTelemetryPath = path.join(dir, ".agent-studio", "telemetry.jsonl");
      assert.ok(fs.existsSync(isolatedTelemetryPath));
      const lines = fs
        .readFileSync(isolatedTelemetryPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { sessionId?: string });
      assert.deepEqual(
        lines.map((l) => l.sessionId),
        ["sess-hd-1", "sess-hd-2", "sess-hd-3"],
      );

      const repoTelemetryAfter = fs.existsSync(repoTelemetryPath)
        ? fs.statSync(repoTelemetryPath).size
        : null;
      assert.equal(repoTelemetryAfter, repoTelemetryBefore);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles roleType='handoff' as read-only across all 3 IDEs and installs globally", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "av-handoff-compile-"));
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "av-handoff-home-"));
    try {
      const { manifest } = scaffoldAgentTeam(dir, {
        projectId: "demo-hd",
        projectTitle: "Demo HD",
        targets: ["antigravity", "claude-code", "copilot-vscode"],
        force: true,
      });

      // Even if edit/shell were mistakenly added to handoff-dispatcher, compiler strips them
      const hd = manifest.roster.find((r) => r.id === "handoff-dispatcher");
      assert.ok(hd, "default manifest must include handoff-dispatcher");
      assert.equal(hd.boardRole, "handoff");
      hd.capabilities.push("edit", "shell");

      const compiled = planCompiledFiles(dir, { manifest }).files;
      const agyAgent = compiled.find((f) =>
        f.relPath.endsWith("/agents/handoff-dispatcher.md"),
      );
      const ccAgent = compiled.find(
        (f) => f.relPath === ".claude/agents/handoff-dispatcher.md",
      );
      const ghAgent = compiled.find(
        (f) => f.relPath === ".github/agents/handoff-dispatcher.agent.md",
      );
      assert.ok(
        agyAgent?.kind === "generated" &&
          ccAgent?.kind === "generated" &&
          ghAgent?.kind === "generated",
      );

      // Antigravity: mainAgent=true, subagent=true, invoke_subagent present, no edit/shell
      assert.match(agyAgent.content, /mainAgent: true/);
      assert.match(agyAgent.content, /invoke_subagent/);
      assert.ok(!agyAgent.content.includes("run_command"));
      assert.ok(!agyAgent.content.includes("edit_file"));

      // Claude Code: Agent + board/context_pool present, no Edit/Write/Bash
      assert.match(ccAgent.content, /- Agent/);
      assert.match(ccAgent.content, /mcp__agent-studio__board/);
      assert.match(ccAgent.content, /mcp__agent-studio__context_pool/);
      assert.ok(!ccAgent.content.includes("- Edit"));
      assert.ok(!ccAgent.content.includes("- Bash"));

      // Copilot: user-invocable: true, agent + agent-studio/*, no edit/execute
      assert.match(ghAgent.content, /user-invocable: true/);
      assert.match(ghAgent.content, /- agent\b/);
      assert.ok(!ghAgent.content.includes("- edit\b"));
      assert.ok(!ghAgent.content.includes("- execute\b"));

      // Global install ships handoff-dispatcher + skills/handoff for all 3 IDEs
      const globalRes = installGlobalSetupAgent({
        homeDir,
        ides: ["antigravity", "claude-code", "copilot-vscode"],
      });
      const relNorm = globalRes.installedFiles.map((p) => p.replace(/\\/g, "/"));
      assert.ok(
        relNorm.some((p) =>
          p.endsWith("/.gemini/config/plugins/agent-studio/agents/handoff-dispatcher.md"),
        ),
      );
      assert.ok(
        relNorm.some((p) =>
          p.endsWith("/.gemini/config/plugins/agent-studio/skills/handoff/SKILL.md"),
        ),
      );
      assert.ok(
        relNorm.some((p) => p.endsWith("/.claude/agents/handoff-dispatcher.md")),
      );
      assert.ok(
        relNorm.some((p) => p.endsWith("/.claude/skills/handoff/SKILL.md")),
      );
      assert.ok(
        relNorm.some((p) =>
          p.endsWith("/.copilot/agents/handoff-dispatcher.agent.md"),
        ),
      );
      assert.ok(
        relNorm.some((p) => p.endsWith("/.copilot/skills/handoff/SKILL.md")),
      );

      // Ensure writeBoardAtomic stays cleanly importable if needed
      assert.equal(typeof writeBoardAtomic, "function");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
