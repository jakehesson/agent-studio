import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentNodeSnapshot,
  NormalizedEvent,
  SessionSnapshot,
} from "../../web/src/types.js";

interface AgentContextStats {
  contextTokens: number;
  contextWindow: number;
  nominalContextWindow: number;
  reservedTokens: number;
  hasReservedCap: boolean;
  contextPercent: number;
  nominalContextPercent: number;
  reservedPercent: number;
}

interface ReconstructedSnapshot {
  agents: AgentNodeSnapshot[];
  counters?: { activeAgents: number };
}

interface WebSnapshotExports {
  calcContextPercent(contextTokens: number, contextWindow: number): number;
  getAgentContextStats(agent: AgentNodeSnapshot): AgentContextStats;
  buildSnapshot(
    events: NormalizedEvent[],
    cursorIndex: number,
    baseSnapshot?: SessionSnapshot | null
  ): ReconstructedSnapshot;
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
    if (resolveImport) {
      return resolveImport(specifier);
    }
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

const webUtils = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils.ts"
);

const webSnapshot = loadTranspiledTsModule<WebSnapshotExports>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier} in web/src/state/snapshot.ts`);
  }
);

function makeEvent(
  idx: number,
  partial: Partial<NormalizedEvent> & Pick<NormalizedEvent, "kind">
): NormalizedEvent {
  return {
    id: partial.id ?? `ev-${idx}`,
    ts: partial.ts ?? `2026-11-27T12:00:0${idx % 10}.000Z`,
    epoch: partial.epoch ?? 1795780800 + idx,
    ide: partial.ide ?? "claude-code",
    channel: partial.channel ?? "passive",
    sessionId: partial.sessionId ?? "sess-ctx",
    agentId: partial.agentId ?? "root",
    summary: partial.summary ?? partial.kind,
    ...partial,
  };
}

function makeAgent(
  overrides: Partial<AgentNodeSnapshot> = {}
): AgentNodeSnapshot {
  return {
    id: "root",
    label: "Coordinator",
    ide: "claude-code",
    status: "WORKING",
    toolCalls: 0,
    messagesSent: 0,
    messagesReceived: 0,
    ...overrides,
  };
}

describe("S1-82 web/src/state/snapshot context & usage helpers", () => {
  it("calcContextPercent handles finite, zero, negative, and non-finite edge cases", () => {
    assert.equal(webSnapshot.calcContextPercent(40_000, 200_000), 20);
    assert.equal(webSnapshot.calcContextPercent(50_000, 200_000), 25);
    assert.equal(webSnapshot.calcContextPercent(1, 1_000_000), 0.01);
    assert.equal(webSnapshot.calcContextPercent(250_000, 200_000), 100);

    // Zero / negative bounds
    assert.equal(webSnapshot.calcContextPercent(0, 200_000), 0);
    assert.equal(webSnapshot.calcContextPercent(-500, 200_000), 0);
    assert.equal(webSnapshot.calcContextPercent(100, 0), 0);
    assert.equal(webSnapshot.calcContextPercent(100, -1000), 0);

    // Non-finite inputs must never return 0.01 or NaN
    assert.equal(webSnapshot.calcContextPercent(100, Infinity), 0);
    assert.equal(webSnapshot.calcContextPercent(Infinity, 200_000), 0);
    assert.equal(webSnapshot.calcContextPercent(-Infinity, 200_000), 0);
    assert.equal(webSnapshot.calcContextPercent(NaN, 200_000), 0);
    assert.equal(webSnapshot.calcContextPercent(100, NaN), 0);
    assert.equal(webSnapshot.calcContextPercent(NaN, NaN), 0);
  });

  it("getAgentContextStats computes nominal vs usable %, reservedTokens, and <=50% reservedPercent clamping", () => {
    // 1. Standard model with no reserved cap
    const noCap = webSnapshot.getAgentContextStats(
      makeAgent({
        model: "claude-sonnet-4-6",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 80_000,
          outputTokens: 20_000,
          cachedTokens: 0,
          totalTokens: 100_000,
          contextTokens: 80_000,
          contextWindow: 200_000,
          contextPercent: 40,
        },
      })
    );
    assert.equal(noCap.hasReservedCap, false);
    assert.equal(noCap.reservedTokens, 0);
    assert.equal(noCap.reservedPercent, 0);
    assert.equal(noCap.contextPercent, 40);
    assert.equal(noCap.nominalContextPercent, 40);
    assert.equal(noCap.nominalContextWindow, 200_000);

    // 2. Moderate reserved cap (200k nominal, 160k usable -> 20% reserved)
    const moderateCap = webSnapshot.getAgentContextStats(
      makeAgent({
        model: "claude-sonnet-4-6",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 80_000,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 80_000,
          contextTokens: 80_000,
          contextWindow: 160_000,
          nominalContextWindow: 200_000,
          contextPercent: 50,
        },
      })
    );
    assert.equal(moderateCap.hasReservedCap, true);
    assert.equal(moderateCap.reservedTokens, 40_000);
    assert.equal(moderateCap.reservedPercent, 20);
    assert.equal(moderateCap.contextPercent, 50);
    assert.equal(moderateCap.nominalContextPercent, 40);

    // 3. 1M-inferred model with 128k/200k cap clamps reservedPercent at 50%
    const clamped1M = webSnapshot.getAgentContextStats(
      makeAgent({
        model: "gemini-3.1-pro",
        ide: "antigravity",
        usage: {
          model: "gemini-3.1-pro",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 64_000,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 64_000,
          contextTokens: 64_000,
          contextWindow: 128_000,
          contextPercent: 50,
        },
      })
    );
    assert.equal(clamped1M.hasReservedCap, true);
    assert.equal(clamped1M.nominalContextWindow, 1_000_000);
    assert.equal(clamped1M.reservedTokens, 872_000);
    assert.equal(clamped1M.reservedPercent, 50);
    assert.equal(clamped1M.contextPercent, 50);
    assert.equal(clamped1M.nominalContextPercent, 6.4);

    // 4. Non-finite u.contextPercent falls back cleanly to calcContextPercent
    const nonFinitePct = webSnapshot.getAgentContextStats(
      makeAgent({
        model: "claude-sonnet-4-6",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 50_000,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 50_000,
          contextTokens: 50_000,
          contextWindow: 200_000,
          contextPercent: Number.NaN,
        },
      })
    );
    assert.equal(nonFinitePct.contextPercent, 25);

    const infPct = webSnapshot.getAgentContextStats(
      makeAgent({
        model: "claude-sonnet-4-6",
        usage: {
          model: "claude-sonnet-4-6",
          modelSource: "exact",
          usageSource: "exact",
          inputTokens: 50_000,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 50_000,
          contextTokens: 50_000,
          contextWindow: 200_000,
          contextPercent: Number.POSITIVE_INFINITY,
        },
      })
    );
    assert.equal(infPct.contextPercent, 25);
  });

  it("buildSnapshot tracks non-monotonic contextTokens drop after compaction and preserves when absent or 0", () => {
    const events: NormalizedEvent[] = [
      makeEvent(0, {
        kind: "session_start",
        payload: {
          _usageDelta: {
            model: "claude-sonnet-4-6",
            usageSource: "exact",
            inputTokens: 140_000,
            outputTokens: 10_000,
            cachedTokens: 0,
            contextTokens: 150_000,
            contextWindow: 200_000,
          },
        },
      }),
      makeEvent(1, {
        kind: "assistant_turn_end",
        payload: {
          _usageDelta: {
            usageSource: "exact",
            inputTokens: 35_000,
            outputTokens: 5_000,
            cachedTokens: 0,
            contextTokens: 40_000, // compacted down from 150k -> 40k
          },
        },
      }),
      makeEvent(2, {
        kind: "tool_end",
        toolName: "read_file",
        payload: {
          _usageDelta: {
            usageSource: "exact",
            outputTokens: 500,
            contextTokens: 0, // zero contextTokens with no input/cached tokens -> preserve 40k
          },
        },
      }),
      makeEvent(3, {
        kind: "message",
        payload: {
          _usageDelta: {
            usageSource: "exact",
            outputTokens: 250, // contextTokens omitted -> preserve 40k
          },
        },
      }),
    ];

    // Before compaction (cursor 0): 150k / 200k = 75%
    const preCompact = webSnapshot.buildSnapshot(events, 0);
    const rootPre = preCompact.agents.find((a) => a.id === "root");
    assert.ok(rootPre?.usage);
    assert.equal(rootPre.usage.contextTokens, 150_000);
    assert.equal(rootPre.usage.contextPercent, 75);

    // After compaction (cursor 1): drops non-monotonically to 40k / 200k = 20%
    const postCompact = webSnapshot.buildSnapshot(events, 1);
    const rootPost = postCompact.agents.find((a) => a.id === "root");
    assert.ok(rootPost?.usage);
    assert.equal(rootPost.usage.contextTokens, 40_000);
    assert.equal(rootPost.usage.contextPercent, 20);

    // Subsequent events with contextTokens=0 or absent preserve 40k
    const preservedZero = webSnapshot.buildSnapshot(events, 2);
    const rootPreservedZero = preservedZero.agents.find((a) => a.id === "root");
    assert.ok(rootPreservedZero?.usage);
    assert.equal(rootPreservedZero.usage.contextTokens, 40_000);
    assert.equal(rootPreservedZero.usage.contextPercent, 20);

    const preservedAbsent = webSnapshot.buildSnapshot(events, 3);
    const rootPreservedAbsent = preservedAbsent.agents.find((a) => a.id === "root");
    assert.ok(rootPreservedAbsent?.usage);
    assert.equal(rootPreservedAbsent.usage.contextTokens, 40_000);
    assert.equal(rootPreservedAbsent.usage.contextPercent, 20);
  });

  it("BUG-59: buildSnapshot reverts optimistic subagent_spawn on matching error tool_end without waking DONE node", () => {
    const t0 = 1_700_000_000;
    const mk = (id: string, extra: Partial<NormalizedEvent>): NormalizedEvent => ({
      id,
      ts: new Date((extra.epoch ?? t0) * 1000).toISOString(),
      epoch: extra.epoch ?? t0,
      ide: "antigravity",
      channel: "passive",
      sessionId: "s-bug59-web",
      agentId: "root",
      kind: "tool_start",
      summary: id,
      ...extra,
    });
    const events: NormalizedEvent[] = [
      mk("w1", {
        kind: "subagent_spawn",
        targetAgentId: "frontend-engineer",
        toolCallId: "call-1",
        epoch: t0,
        summary: "Spawned FE #1",
      }),
      mk("w2", {
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "subagent_done",
        epoch: t0 + 5,
        summary: "Phase 1 complete",
      }),
      mk("w3", {
        kind: "subagent_spawn",
        targetAgentId: "frontend-engineer",
        toolCallId: "call-err",
        epoch: t0 + 15,
        summary: "Spawned BUG-58 fixer",
      }),
      mk("w4", {
        kind: "tool_end",
        toolName: "invoke_subagent",
        toolCallId: "call-err",
        epoch: t0 + 16,
        summary: "Failed: Spawn BUG-58 fixer",
        payload: { isError: true, status: "error" },
      }),
      mk("w5", {
        kind: "assistant_turn_end",
        epoch: t0 + 20,
        summary: "Fallback handled",
      }),
    ];

    const snap = webSnapshot.buildSnapshot(events, events.length - 1);
    const fe = snap.agents.find((a) => a.id === "frontend-engineer");
    assert.ok(fe);
    assert.equal(fe.status, "DONE");
    assert.equal(fe.summary, "Phase 1 complete");
    assert.equal(fe.thinkingSince, undefined);
    assert.equal(snap.counters?.activeAgents ?? 0, 0);
  });
});
