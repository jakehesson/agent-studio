import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { registerProject } from "../../src/board/registry.js";
import { MCP_TOOLS, dispatchToolCall } from "../../src/mcp/server.js";
import {
  SessionRetrospectivePacketSchema,
  UsageInsightsReportSchema,
  type UsageInsightsReport,
} from "../../src/schema/telemetry.js";
import { createStudioServer } from "../../src/server/http-server.js";
import {
  DEFAULT_INSIGHTS_LIMIT,
  MAX_INSIGHTS_SESSIONS,
  TelemetryAggregator,
  buildSessionSnapshot,
  computeSessionRetrospectivePacket,
  computeUsageInsightsReport,
  type EnrichedEvent,
  type RichSessionSnapshot,
} from "../../src/telemetry/index.js";

function makeEv(
  partial: Partial<EnrichedEvent> & Pick<EnrichedEvent, "kind">,
): EnrichedEvent {
  const ts = partial.ts ?? "2026-12-01T12:00:00.000Z";
  return {
    id: partial.id ?? `ev-${Math.random().toString(36).slice(2, 10)}`,
    ts,
    epoch: partial.epoch ?? Date.parse(ts) / 1000,
    ide: partial.ide ?? "antigravity",
    channel: partial.channel ?? "passive",
    sessionId: partial.sessionId ?? "sess-1",
    agentId: partial.agentId ?? "root",
    summary: partial.summary ?? partial.kind,
    ...partial,
  };
}

function makeSnapshotWithUsage(opts: {
  sessionId: string;
  ide?: EnrichedEvent["ide"];
  updatedAt?: string;
  workspacePath?: string;
  projectId?: string;
  events: EnrichedEvent[];
}): RichSessionSnapshot {
  return buildSessionSnapshot(opts.events, {
    sessionId: opts.sessionId,
    ide: opts.ide ?? "antigravity",
    workspacePath: opts.workspacePath,
    projectId: opts.projectId,
  });
}

describe("S1-97 Usage Insights & Session Retrospective Engine", () => {
  let tmpDir: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-insights-test-"));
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

  it("1. computes exact prompt cache savings and missed potential across Claude, Gemini, and Copilot models", () => {
    // Claude Sonnet 4.6: input=3/1M, cacheRead=0.3/1M -> delta=2.7/1M -> 1M cacheRead saves $2.70 (270 cr)
    const snapClaude = makeSnapshotWithUsage({
      sessionId: "cache-claude",
      ide: "claude-code",
      events: [
        makeEv({
          sessionId: "cache-claude",
          ide: "claude-code",
          kind: "assistant_turn_end",
          ts: "2026-12-01T10:00:00.000Z",
          usageDelta: {
            model: "claude-sonnet-4-6",
            inputTokens: 100_000,
            outputTokens: 10_000,
            cacheReadTokens: 1_000_000,
            cacheWriteTokens: 0,
            cachedTokens: 1_000_000,
            isTotal: true,
          },
        }),
      ],
    });

    // Gemini 3.8 Flash: input=0.3/1M, cacheRead=0.03/1M -> delta=0.27/1M -> 1M cacheRead saves $0.27 (27 cr)
    const snapGemini = makeSnapshotWithUsage({
      sessionId: "cache-gemini",
      ide: "antigravity",
      events: [
        makeEv({
          sessionId: "cache-gemini",
          ide: "antigravity",
          kind: "assistant_turn_end",
          ts: "2026-12-01T11:00:00.000Z",
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 100_000,
            outputTokens: 10_000,
            cacheReadTokens: 1_000_000,
            cacheWriteTokens: 0,
            cachedTokens: 1_000_000,
            isTotal: true,
          },
        }),
      ],
    });

    // Copilot GPT-5: input=1.25/1M, cacheRead=0.125/1M -> delta=1.125/1M -> 1M cacheRead saves $1.125 (112.5 cr)
    const snapCopilot = makeSnapshotWithUsage({
      sessionId: "cache-copilot",
      ide: "copilot-vscode",
      events: [
        makeEv({
          sessionId: "cache-copilot",
          ide: "copilot-vscode",
          kind: "assistant_turn_end",
          ts: "2026-12-01T12:00:00.000Z",
          usageDelta: {
            model: "gpt-5",
            inputTokens: 100_000,
            outputTokens: 10_000,
            cacheReadTokens: 1_000_000,
            cacheWriteTokens: 0,
            cachedTokens: 1_000_000,
            isTotal: true,
          },
        }),
      ],
    });

    const highCacheReport = computeUsageInsightsReport({
      snapshots: [snapClaude, snapGemini, snapCopilot],
      window: "7d",
    });
    UsageInsightsReportSchema.parse(highCacheReport);
    // Expected saved USD = 2.70 + 0.27 + 1.125 = 4.095 USD = 409.5 credits
    assert.ok(
      Math.abs(highCacheReport.summary.estimatedCacheSavingsUsd - 4.095) < 1e-6,
      `expected 4.095, got ${highCacheReport.summary.estimatedCacheSavingsUsd}`,
    );
    assert.equal(highCacheReport.summary.estimatedCacheSavingsCredits, 409.5);
    // cacheHitRate = 3M / 3.3M = 90.9% >= 60%, so potential savings is 0
    assert.equal(highCacheReport.summary.estimatedPotentialSavingsUsd, 0);
    assert.equal(highCacheReport.byIde.length, 3);

    // Low cache hit (<60%) surfaces missed potential savings
    const snapLowCache = makeSnapshotWithUsage({
      sessionId: "low-cache-1",
      ide: "claude-code",
      events: [
        makeEv({
          sessionId: "low-cache-1",
          ide: "claude-code",
          kind: "assistant_turn_end",
          usageDelta: {
            model: "claude-sonnet-4-6",
            inputTokens: 900_000,
            outputTokens: 10_000,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 0,
            cachedTokens: 100_000,
            isTotal: true,
          },
        }),
      ],
    });
    const lowCacheReport = computeUsageInsightsReport({
      snapshots: [snapLowCache],
      window: "7d",
    });
    assert.equal(lowCacheReport.summary.cacheHitRate, 10);
    // Target 60% of 1M = 600k -> delta 500k * 2.7/1M = $1.35
    assert.ok(
      Math.abs(lowCacheReport.summary.estimatedPotentialSavingsUsd - 1.35) < 1e-6,
    );
    assert.equal(lowCacheReport.summary.estimatedPotentialSavingsCredits, 135);
  });

  it("2. buckets 24h hourly vs 7d/30d/all daily, computes role benchmarks, tool churn & 2-strike violations, context & delegation health", () => {
    const snap1 = makeSnapshotWithUsage({
      sessionId: "multi-1",
      ide: "antigravity",
      events: [
        makeEv({
          sessionId: "multi-1",
          agentId: "root",
          kind: "user_input",
          ts: "2026-12-01T14:05:00.000Z",
          epoch: 1000,
          summary: "Coordinate task",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "root",
          kind: "subagent_spawn",
          targetAgentId: "backend-engineer",
          ts: "2026-12-01T14:06:00.000Z",
          epoch: 1060,
          summary: "Spawn backend",
        }),
        // 3 identical read_file calls -> repeatBurstCount = 1
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_start",
          toolName: "read_file",
          ts: "2026-12-01T14:07:00.000Z",
          epoch: 1120,
          summary: "Read src/a.ts lines 1-50",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_start",
          toolName: "read_file",
          ts: "2026-12-01T14:07:10.000Z",
          epoch: 1130,
          summary: "Read src/a.ts lines 1-50",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_start",
          toolName: "read_file",
          ts: "2026-12-01T14:07:20.000Z",
          epoch: 1140,
          summary: "Read src/a.ts lines 1-50",
        }),
        // 2 consecutive errors on edit_file -> twoStrikeViolations = 1
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_start",
          toolName: "edit_file",
          toolCallId: "e1",
          ts: "2026-12-01T14:08:00.000Z",
          epoch: 1180,
          summary: "Edit file attempt 1",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_end",
          toolName: "edit_file",
          toolCallId: "e1",
          isError: true,
          status: "error",
          ts: "2026-12-01T14:08:05.000Z",
          epoch: 1185,
          summary: "Edit failed",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_start",
          toolName: "edit_file",
          toolCallId: "e2",
          ts: "2026-12-01T14:08:10.000Z",
          epoch: 1190,
          summary: "Edit file attempt 2",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "tool_end",
          toolName: "edit_file",
          toolCallId: "e2",
          isError: true,
          status: "error",
          ts: "2026-12-01T14:08:15.000Z",
          epoch: 1195,
          summary: "Edit failed again",
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "backend-engineer",
          kind: "assistant_turn_end",
          ts: "2026-12-01T14:09:00.000Z",
          epoch: 1240,
          usageDelta: {
            model: "claude-opus-4-6",
            inputTokens: 4_000,
            outputTokens: 1_000,
            cachedTokens: 0,
            contextTokens: 30_000,
            contextWindow: 100_000, // 30% -> Smart Zone
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "multi-1",
          agentId: "root",
          kind: "assistant_turn_end",
          ts: "2026-12-01T14:10:00.000Z",
          epoch: 1300,
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 8_000,
            outputTokens: 1_000,
            cachedTokens: 4_000,
            contextTokens: 60_000,
            contextWindow: 100_000, // 60% -> Drift Zone
            isTotal: true,
          },
        }),
      ],
    });

    const snap2 = makeSnapshotWithUsage({
      sessionId: "single-2",
      ide: "antigravity",
      events: [
        makeEv({
          sessionId: "single-2",
          agentId: "root",
          kind: "assistant_turn_end",
          ts: "2026-12-01T15:15:00.000Z",
          epoch: 2000,
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 2_000,
            outputTokens: 500,
            cachedTokens: 2_000,
            contextTokens: 20_000,
            contextWindow: 100_000,
            isTotal: true,
          },
        }),
      ],
    });

    const hourly = computeUsageInsightsReport({
      snapshots: [snap1, snap2],
      window: "24h",
    });
    assert.equal(hourly.trends.length, 2);
    assert.equal(hourly.trends[0]!.bucketKey, "2026-12-01T14:00Z");
    assert.equal(hourly.trends[0]!.label, "14:00");
    assert.equal(hourly.trends[1]!.bucketKey, "2026-12-01T15:00Z");
    assert.equal(hourly.trends[1]!.label, "15:00");

    const daily = computeUsageInsightsReport({
      snapshots: [snap1, snap2],
      window: "7d",
    });
    assert.equal(daily.trends.length, 1);
    assert.equal(daily.trends[0]!.bucketKey, "2026-12-01");
    assert.equal(daily.trends[0]!.label, "Dec 01");
    assert.equal(daily.trends[0]!.sessionCount, 2);

    const backendRole = daily.byRole.find(
      (r) => r.agentKey === "backend-engineer",
    );
    assert.ok(backendRole);
    assert.equal(backendRole.configuredTier, "balanced");
    assert.deepEqual(backendRole.observedTiers, ["reasoning"]);
    assert.equal(backendRole.errorCount, 2);
    assert.equal(backendRole.smartZoneRatePercent, 100);

    const editChurn = daily.toolChurn.find((t) => t.toolName === "edit_file");
    assert.ok(editChurn);
    assert.equal(editChurn.calls, 2);
    assert.equal(editChurn.errors, 2);
    assert.equal(editChurn.twoStrikeViolations, 1);
    assert.ok(editChurn.estimatedWasteTokens > 0);

    const readChurn = daily.toolChurn.find((t) => t.toolName === "read_file");
    assert.ok(readChurn);
    assert.equal(readChurn.repeatBurstCount, 1);

    assert.equal(daily.contextHealth.evaluatedAgentRuns, 3);
    assert.equal(daily.contextHealth.smartZoneCount, 2);
    assert.equal(daily.contextHealth.driftZoneCount, 1);
    assert.equal(daily.contextHealth.handoffThresholdCrossings, 1);
    assert.equal(daily.delegation.multiAgentSessionCount, 1);
    assert.equal(daily.delegation.totalSubagentSpawns, 1);
  });

  it("3. evaluates all 3 new anomaly rules (trigger and non-trigger cases)", () => {
    // A. model_tier_config_mismatch: trigger vs non-trigger
    const makeRoleReasoningSnap = (sid: string, inTok: number) =>
      makeSnapshotWithUsage({
        sessionId: sid,
        events: [
          makeEv({
            sessionId: sid,
            agentId: "qa-validator",
            kind: "tool_start",
            toolName: "run_command",
            summary: "npm test",
          }),
          makeEv({
            sessionId: sid,
            agentId: "qa-validator",
            kind: "assistant_turn_end",
            usageDelta: {
              model: "claude-opus-4-1", // expensive reasoning ($15/1M in, $75/1M out)
              inputTokens: inTok,
              outputTokens: 200_000,
              cachedTokens: 0,
              isTotal: true,
            },
          }),
        ],
      });

    // Trigger: 2 runs of qa-validator (configured balanced) on reasoning with >=5k tokens & >=15 bleed credits -> warning
    const mismatchTrigger = computeUsageInsightsReport({
      snapshots: [
        makeRoleReasoningSnap("mm-1", 10_000),
        makeRoleReasoningSnap("mm-2", 10_000),
      ],
      window: "7d",
    });
    const mmInsight = mismatchTrigger.insights.find(
      (i) => i.ruleId === "model_tier_config_mismatch",
    );
    assert.ok(mmInsight, "expected model_tier_config_mismatch to trigger");
    assert.equal(mmInsight.severity, "warning");
    assert.equal(mmInsight.sessionCount, 2);

    // Non-trigger: only 1 run (below >= 2 runs)
    const mismatchSingle = computeUsageInsightsReport({
      snapshots: [makeRoleReasoningSnap("mm-single", 10_000)],
      window: "7d",
    });
    assert.ok(
      !mismatchSingle.insights.some(
        (i) => i.ruleId === "model_tier_config_mismatch",
      ),
    );

    // B. unhandled_context_drift_spike: trigger vs non-trigger
    const driftUnhandled1 = makeSnapshotWithUsage({
      sessionId: "drift-1",
      events: [
        makeEv({
          sessionId: "drift-1",
          agentId: "root",
          kind: "assistant_turn_end",
          epoch: 100,
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 5_000,
            outputTokens: 500,
            contextTokens: 75_000,
            contextWindow: 100_000, // 75% compact zone, 0 handoffs, 0 splits
            isTotal: true,
          },
        }),
      ],
    });
    const driftUnhandled2 = makeSnapshotWithUsage({
      sessionId: "drift-2",
      events: [
        makeEv({
          sessionId: "drift-2",
          agentId: "root",
          kind: "assistant_turn_end",
          epoch: 200,
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 5_000,
            outputTokens: 500,
            contextTokens: 60_000,
            contextWindow: 100_000, // 60% drift zone, 0 handoffs
            isTotal: true,
          },
        }),
      ],
    });
    const driftTrigger = computeUsageInsightsReport({
      snapshots: [driftUnhandled1, driftUnhandled2],
      window: "7d",
    });
    const driftInsight = driftTrigger.insights.find(
      (i) => i.ruleId === "unhandled_context_drift_spike",
    );
    assert.ok(driftInsight);
    assert.equal(driftInsight.severity, "warning"); // compact zone reached >70%
    assert.equal(driftTrigger.contextHealth.unhandledDriftSessions, 2);

    // Non-trigger: both sessions recorded handoffs or post-55% subagent split
    const driftHandled1 = makeSnapshotWithUsage({
      sessionId: "drift-ok-1",
      events: [
        makeEv({
          sessionId: "drift-ok-1",
          agentId: "root",
          kind: "message",
          epoch: 100,
          payload: { type: "handoff", from: "root", to: "fresh" },
          summary: "Context handoff at 55%",
        }),
        makeEv({
          sessionId: "drift-ok-1",
          agentId: "root",
          kind: "assistant_turn_end",
          epoch: 110,
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 5_000,
            outputTokens: 500,
            contextTokens: 60_000,
            contextWindow: 100_000,
            isTotal: true,
          },
        }),
      ],
    });
    const driftHandled2 = makeSnapshotWithUsage({
      sessionId: "drift-ok-2",
      events: [
        makeEv({
          sessionId: "drift-ok-2",
          agentId: "root",
          kind: "assistant_turn_end",
          epoch: 100,
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 5_000,
            outputTokens: 500,
            contextTokens: 60_000,
            contextWindow: 100_000,
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "drift-ok-2",
          agentId: "root",
          kind: "subagent_spawn",
          targetAgentId: "backend-engineer",
          epoch: 120,
          summary: "Split work after 55%",
        }),
      ],
    });
    const driftClean = computeUsageInsightsReport({
      snapshots: [driftHandled1, driftHandled2],
      window: "7d",
    });
    assert.equal(driftClean.contextHealth.unhandledDriftSessions, 0);
    assert.ok(
      !driftClean.insights.some(
        (i) => i.ruleId === "unhandled_context_drift_spike",
      ),
    );

    // C. delegation_overhead_imbalance: trigger (trivial spawns >=40% with >=4 spawns across >=2 multi sessions) vs non-trigger
    const makeTrivialMultiSnap = (sid: string) =>
      makeSnapshotWithUsage({
        sessionId: sid,
        events: [
          makeEv({
            sessionId: sid,
            agentId: "root",
            kind: "subagent_spawn",
            targetAgentId: "sub-a",
            summary: "Spawn sub-a",
          }),
          makeEv({
            sessionId: sid,
            agentId: "root",
            kind: "subagent_spawn",
            targetAgentId: "sub-b",
            summary: "Spawn sub-b",
          }),
          makeEv({
            sessionId: sid,
            agentId: "root",
            kind: "assistant_turn_end",
            usageDelta: {
              model: "gemini-3.8-flash",
              inputTokens: 4_000,
              outputTokens: 500,
              isTotal: true,
            },
          }),
          makeEv({
            sessionId: sid,
            agentId: "sub-a",
            kind: "tool_start",
            toolName: "read_file",
            summary: "Read 1",
          }),
          makeEv({
            sessionId: sid,
            agentId: "sub-a",
            kind: "assistant_turn_end",
            usageDelta: {
              model: "gemini-3.8-flash",
              inputTokens: 500,
              outputTokens: 100,
              isTotal: true,
            },
          }),
          makeEv({
            sessionId: sid,
            agentId: "sub-b",
            kind: "tool_start",
            toolName: "edit_file",
            summary: "Edit 1",
          }),
          makeEv({
            sessionId: sid,
            agentId: "sub-b",
            kind: "assistant_turn_end",
            usageDelta: {
              model: "gemini-3.8-flash",
              inputTokens: 500,
              outputTokens: 100,
              isTotal: true,
            },
          }),
        ],
      });

    const delTrigger = computeUsageInsightsReport({
      snapshots: [
        makeTrivialMultiSnap("del-1"),
        makeTrivialMultiSnap("del-2"),
      ],
      window: "7d",
    });
    assert.equal(delTrigger.delegation.multiAgentSessionCount, 2);
    assert.equal(delTrigger.delegation.totalSubagentSpawns, 4);
    assert.equal(delTrigger.delegation.trivialSubagentSpawns, 4);
    assert.ok(
      delTrigger.insights.some(
        (i) => i.ruleId === "delegation_overhead_imbalance",
      ),
    );

    // Non-trigger: cohesive subagents (>= 3 tool calls and >= 1500 fresh tokens, low orchestration share)
    const makeCohesiveMultiSnap = (sid: string) =>
      makeSnapshotWithUsage({
        sessionId: sid,
        events: [
          makeEv({
            sessionId: sid,
            agentId: "root",
            kind: "subagent_spawn",
            targetAgentId: "backend-engineer",
            summary: "Delegate feature",
          }),
          makeEv({
            sessionId: sid,
            agentId: "root",
            kind: "assistant_turn_end",
            usageDelta: {
              model: "gemini-3.8-flash",
              inputTokens: 1_000,
              outputTokens: 200,
              isTotal: true,
            },
          }),
          makeEv({
            sessionId: sid,
            agentId: "backend-engineer",
            kind: "tool_start",
            toolName: "edit_file",
            summary:
              "Implement comprehensive backend service handler and validation pipeline in src/telemetry/insights.ts",
          }),
          makeEv({
            sessionId: sid,
            agentId: "backend-engineer",
            kind: "tool_start",
            toolName: "edit_file",
            summary:
              "Add HTTP endpoint routing, parameter validation, and containment checks in src/server/http-server.ts",
          }),
          makeEv({
            sessionId: sid,
            agentId: "backend-engineer",
            kind: "tool_start",
            toolName: "edit_file",
            summary:
              "Add unit tests covering cache math, role benchmarks, and path containment in tests/unit/usage-insights.test.ts",
          }),
          makeEv({
            sessionId: sid,
            agentId: "backend-engineer",
            kind: "assistant_turn_end",
            summary: "Done",
            usageDelta: {
              model: "claude-sonnet-4-6",
              inputTokens: 8_000,
              outputTokens: 2_000,
              isTotal: true,
            },
          }),
        ],
      });
    const delClean = computeUsageInsightsReport({
      snapshots: [
        makeCohesiveMultiSnap("coh-1"),
        makeCohesiveMultiSnap("coh-2"),
      ],
      window: "7d",
    });
    assert.equal(delClean.delegation.trivialSubagentSpawns, 0);
    assert.ok(
      !delClean.insights.some(
        (i) => i.ruleId === "delegation_overhead_imbalance",
      ),
    );
  });

  it("4. enforces strict workspace/IDE/multiOnly scoping, HTTP validation, and /api/retrospectives path-containment security", async () => {
    const wsA = path.join(tmpDir, "repo-a");
    const wsB = path.join(tmpDir, "repo-b");
    const outsideDir = path.join(tmpDir, "outside");
    await fs.mkdir(path.join(wsA, ".agent-studio"), { recursive: true });
    await fs.mkdir(path.join(wsA, "docs", "retrospectives"), {
      recursive: true,
    });
    await fs.mkdir(path.join(wsB, ".agent-studio"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await fs.writeFile(
      path.join(wsA, ".agent-studio", "board.json"),
      JSON.stringify({
        projectId: "proj-a",
        title: "Proj A",
        items: [],
        sprints: [],
        testRuns: [],
      }),
      "utf8",
    );
    registerProject({ id: "proj-a", title: "Proj A", root: wsA });

    // Valid retrospective markdown + non-md file + symlink escape outside repo
    await fs.writeFile(
      path.join(wsA, "docs", "retrospectives", "2026-12-01-sess-a.md"),
      [
        "# Retrospective: sess-a",
        "- **Session ID:** `sess-a-1`",
        "- Reduced shell bloat by 40% via --quiet flags.",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(wsA, "docs", "retrospectives", "notes.txt"),
      "Should be ignored",
      "utf8",
    );
    const secretFile = path.join(outsideDir, "secret.md");
    await fs.writeFile(secretFile, "# TOP SECRET\nDO NOT LEAK", "utf8");
    try {
      await fs.symlink(
        secretFile,
        path.join(wsA, "docs", "retrospectives", "escape.md"),
      );
    } catch {
      // Symlink creation on Windows without Developer Mode may require skip of file symlink check,
      // while lexical '..' check below always executes.
    }

    const brainDir = path.join(tmpDir, "brain");
    const claudeDir = path.join(tmpDir, "claude");
    const nowMs = Date.now();

    const writeAg = async (
      cid: string,
      ws: string,
      mtimeMs: number,
      inTok: number,
    ) => {
      const p = path.join(
        brainDir,
        cid,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      await fs.mkdir(path.dirname(p), { recursive: true });
      const tsIso = new Date(mtimeMs).toISOString();
      await fs.writeFile(
        p,
        [
          {
            step_index: 0,
            type: "USER_INPUT",
            created_at: tsIso,
            content: `Active Workspaces:\n- ${ws.replace(/\\/g, "/")}\nTask`,
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: tsIso,
            model: "gemini-3.8-flash",
            content: "Done",
            usage: {
              input_tokens: inTok,
              output_tokens: 200,
              cache_read_tokens: 1000,
              cache_creation_input_tokens: 0,
            },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8",
      );
      const tSec = mtimeMs / 1000;
      await fs.utimes(p, tSec, tSec);
    };

    const sA1 = "11111111-1111-1111-1111-111111111111";
    const sA2 = "22222222-2222-2222-2222-222222222222";
    const sB1 = "33333333-3333-3333-3333-333333333333";
    await writeAg(sA1, wsA, nowMs - 20 * 60_000, 1200);
    await writeAg(sA2, wsA, nowMs - 2 * 24 * 3600_000, 2400);
    await writeAg(sB1, wsB, nowMs - 10 * 60_000, 9999);

    const aggregator = new TelemetryAggregator({
      brainDir,
      claudeDir,
      vscodeDir: path.join(tmpDir, "none-vsc"),
      copilotHomeDir: path.join(tmpDir, "none-copilot"),
      includeGlobalTelemetryFile: false,
    });

    // Make sA1 multi-agent via PushBus
    aggregator.ingest([
      {
        ide: "antigravity",
        sessionId: sA1,
        workspacePath: wsA,
        projectId: "proj-a",
        agentId: "root",
        targetAgentId: "backend-engineer",
        kind: "subagent_spawn",
        summary: "Delegate API edit to backend-engineer",
      },
      {
        ide: "antigravity",
        sessionId: sA1,
        workspacePath: wsA,
        projectId: "proj-a",
        agentId: "backend-engineer",
        parentAgentId: "root",
        kind: "tool_start",
        toolName: "edit_file",
        summary: "Edit API",
        usageDelta: {
          model: "claude-sonnet-4-6",
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 1200,
          isTotal: true,
        },
      },
    ]);

    // Also add a claude-code session in wsA to verify strict IDE isolation
    const ccProjDir = path.join(claudeDir, "proj-a-cc");
    await fs.mkdir(ccProjDir, { recursive: true });
    const ccSessId = "cc-sess-a";
    const ccFile = path.join(ccProjDir, `${ccSessId}.jsonl`);
    await fs.writeFile(
      ccFile,
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(nowMs - 5 * 60_000).toISOString(),
        cwd: wsA,
        sessionId: ccSessId,
        message: {
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Hi" }],
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            cache_read_input_tokens: 500,
          },
        },
      }) + "\n",
      "utf8",
    );

    const handle = createStudioServer({ aggregator });
    const { port } = await handle.listen(0, "127.0.0.1");

    try {
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = { Authorization: `Bearer ${handle.authToken}` };

      // 1. Invalid window -> HTTP 400
      const badWin = await fetch(`${base}/api/usage/insights?window=99d`, {
        headers: authHeaders,
      });
      assert.equal(badWin.status, 400);

      // 2. Scoped embed-style query: ide=antigravity + workspace=wsA excludes wsB AND excludes claude-code!
      const resScoped = await fetch(
        `${base}/api/usage/insights?window=7d&ide=antigravity&workspace=${encodeURIComponent(wsA)}`,
        { headers: authHeaders },
      );
      assert.equal(resScoped.status, 200);
      const scopedBody = UsageInsightsReportSchema.parse(
        await resScoped.json(),
      );
      assert.equal(scopedBody.scope.sessionCount, 2);
      assert.ok(scopedBody.scope.sessionIds.includes(sA1));
      assert.ok(scopedBody.scope.sessionIds.includes(sA2));
      assert.ok(!scopedBody.scope.sessionIds.includes(sB1));
      assert.ok(!scopedBody.scope.sessionIds.includes(ccSessId));
      assert.equal(scopedBody.byIde.length, 1);
      assert.equal(scopedBody.byIde[0]!.ide, "antigravity");

      // 3. multiOnly=true returns only sA1
      const resMulti = await fetch(
        `${base}/api/usage/insights?window=7d&ide=antigravity&workspace=${encodeURIComponent(wsA)}&multiOnly=true`,
        { headers: authHeaders },
      );
      assert.equal(resMulti.status, 200);
      const multiBody = UsageInsightsReportSchema.parse(await resMulti.json());
      assert.deepEqual(multiBody.scope.sessionIds, [sA1]);

      // 4. limit truncation check
      const resLimit = await fetch(
        `${base}/api/usage/insights?window=7d&ide=antigravity&workspace=${encodeURIComponent(wsA)}&limit=1`,
        { headers: authHeaders },
      );
      assert.equal(resLimit.status, 200);
      const limitBody = UsageInsightsReportSchema.parse(await resLimit.json());
      assert.equal(limitBody.scope.sessionCount, 1);
      assert.equal(limitBody.scope.totalMatchingSessions, 2);
      assert.equal(limitBody.scope.truncated, true);

      // 5. GET /api/usage/retrospective compares sA1 against sA2 baseline and includes priorRetrospectives
      const resRetro = await fetch(
        `${base}/api/usage/retrospective?session=${sA1}&baselineWindow=7d&ide=antigravity&workspace=${encodeURIComponent(wsA)}`,
        { headers: authHeaders },
      );
      assert.equal(resRetro.status, 200);
      const retroBody = SessionRetrospectivePacketSchema.parse(
        await resRetro.json(),
      );
      assert.equal(retroBody.session.sessionId, sA1);
      assert.equal(retroBody.baseline.sessionCount, 1);
      assert.equal(retroBody.priorRetrospectives.length, 1);
      assert.equal(
        retroBody.priorRetrospectives[0]!.fileName,
        "2026-12-01-sess-a.md",
      );

      // 6. GET /api/usage/retrospective blocks cross-workspace session leak
      const resCrossWs = await fetch(
        `${base}/api/usage/retrospective?session=${sB1}&ide=antigravity&workspace=${encodeURIComponent(wsA)}`,
        { headers: authHeaders },
      );
      assert.equal(resCrossWs.status, 404);

      // 7. GET /api/retrospectives returns safe markdown only, blocks .. traversal
      const resListRetro = await fetch(
        `${base}/api/retrospectives?project=proj-a`,
        { headers: authHeaders },
      );
      assert.equal(resListRetro.status, 200);
      const listRetroJson = (await resListRetro.json()) as {
        ok: boolean;
        retrospectives: Array<{
          fileName: string;
          summaryLine: string;
          sizeBytes?: number;
          content?: string;
        }>;
      };
      assert.equal(listRetroJson.ok, true);
      assert.equal(listRetroJson.retrospectives.length, 1);
      assert.equal(
        listRetroJson.retrospectives[0]!.fileName,
        "2026-12-01-sess-a.md",
      );
      assert.ok((listRetroJson.retrospectives[0]!.sizeBytes ?? 0) > 0);
      assert.ok(
        listRetroJson.retrospectives[0]!.content?.includes("Reduced shell bloat"),
      );
      assert.ok((listRetroJson.retrospectives[0]!.content?.length ?? 0) <= 8192);

      const resTraversal = await fetch(
        `${base}/api/retrospectives?project=proj-a&file=${encodeURIComponent("../secret.md")}`,
        { headers: authHeaders },
      );
      assert.equal(resTraversal.status, 403);

      const resSepReject = await fetch(
        `${base}/api/retrospectives?project=proj-a&file=${encodeURIComponent("sub/2026-12-01-sess-a.md")}`,
        { headers: authHeaders },
      );
      assert.equal(resSepReject.status, 403);

      const resWsEscape = await fetch(
        `${base}/api/retrospectives?project=proj-a&workspace=${encodeURIComponent(outsideDir)}`,
        { headers: authHeaders },
      );
      assert.equal(resWsEscape.status, 403);

      // 8. MCP tools: telemetry { op: "insights" }, telemetry { op: "retrospective" }, app_get_usage_insights, open_studio { view: "usage" }
      const telemetryTool = MCP_TOOLS.find((t) => t.name === "telemetry");
      assert.ok(telemetryTool);
      const opEnum = (
        telemetryTool.inputSchema.properties as Record<
          string,
          { enum?: readonly string[] }
        >
      ).op?.enum;
      assert.ok(opEnum?.includes("insights"));
      assert.ok(opEnum?.includes("retrospective"));

      const mcpInsights = await dispatchToolCall(
        "telemetry",
        {
          op: "insights",
          ide: "antigravity",
          project: "proj-a",
          window: "30d",
        },
        { cwd: wsA, aggregator },
      );
      assert.ok(!mcpInsights.isError);
      const mcpInsightsText = mcpInsights.content[0]?.text ?? "";
      assert.ok(mcpInsightsText.includes("Usage Insights (30d"));
      assert.ok(mcpInsightsText.length <= 7_200);
      const parsedMcpInsights: UsageInsightsReport =
        UsageInsightsReportSchema.parse(mcpInsights.structuredContent);
      assert.equal(parsedMcpInsights.scope.sessionCount, 2);

      const mcpRetro = await dispatchToolCall(
        "telemetry",
        {
          op: "retrospective",
          ide: "antigravity",
          project: "proj-a",
          sessionId: sA1,
          baselineWindow: "7d",
        },
        { cwd: wsA, aggregator },
      );
      assert.ok(!mcpRetro.isError);
      const mcpRetroText = mcpRetro.content[0]?.text ?? "";
      assert.ok(mcpRetroText.includes(`Session Retrospective: \`${sA1}\``));
      assert.ok(mcpRetroText.length <= 7_200);
      SessionRetrospectivePacketSchema.parse(mcpRetro.structuredContent);

      const appInsights = await dispatchToolCall(
        "app_get_usage_insights",
        {
          ide: "antigravity",
          workspace: wsA,
          window: "7d",
        },
        { cwd: wsA, aggregator },
      );
      assert.ok(!appInsights.isError);
      UsageInsightsReportSchema.parse(appInsights.structuredContent);

      const openUsage = await dispatchToolCall(
        "open_studio",
        { view: "usage", project: "proj-a" },
        { cwd: wsA, aggregator },
      );
      assert.ok(!openUsage.isError);
      assert.equal(
        (openUsage.structuredContent as { view: string }).view,
        "usage",
      );

      assert.equal(MAX_INSIGHTS_SESSIONS, 100);
      assert.equal(DEFAULT_INSIGHTS_LIMIT, 50);
    } finally {
      await handle.close();
    }
  });

  it("5. computes SessionRetrospectivePacket deltas cleanly when baseline has 0 peers", () => {
    const targetSnap = makeSnapshotWithUsage({
      sessionId: "solo-1",
      events: [
        makeEv({
          sessionId: "solo-1",
          agentId: "root",
          kind: "assistant_turn_end",
          usageDelta: {
            model: "gemini-3.8-flash",
            inputTokens: 2000,
            outputTokens: 500,
            isTotal: true,
          },
        }),
      ],
    });
    const packet = computeSessionRetrospectivePacket({
      targetSnapshot: targetSnap,
      baselineSnapshots: [],
      baselineWindow: "7d",
    });
    SessionRetrospectivePacketSchema.parse(packet);
    assert.equal(packet.baseline.sessionCount, 0);
    assert.equal(packet.deltas.creditsDeltaPercent, null);
    assert.equal(packet.deltas.tokensPerTurnDeltaPercent, null);
  });

  it("6. loads uncached sessions with bounded concurrency (batches of 4) and reuses latestSnapshots cache", async () => {
    const brainDir = path.join(tmpDir, "brain-concurrency");
    const ws = path.join(tmpDir, "repo-conc");
    await fs.mkdir(ws, { recursive: true });
    const nowMs = Date.now();
    const sessionIds: string[] = [];

    for (let i = 0; i < 9; i++) {
      const sid = `44444444-1111-1111-1111-11111111110${i}`;
      sessionIds.push(sid);
      const p = path.join(
        brainDir,
        sid,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      await fs.mkdir(path.dirname(p), { recursive: true });
      const tsIso = new Date(nowMs - (i + 1) * 60_000).toISOString();
      await fs.writeFile(
        p,
        [
          {
            step_index: 0,
            type: "USER_INPUT",
            created_at: tsIso,
            content: `Active Workspaces:\n- ${ws.replace(/\\/g, "/")}\nTask ${i}`,
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: tsIso,
            model: "gemini-3.8-flash",
            content: `Done ${i}`,
            usage: {
              input_tokens: 1000 + i * 100,
              output_tokens: 200,
              cache_read_tokens: 500,
            },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8",
      );
      const tSec = (nowMs - (i + 1) * 60_000) / 1000;
      await fs.utimes(p, tSec, tSec);
    }

    const aggregator = new TelemetryAggregator({
      brainDir,
      claudeDir: path.join(tmpDir, "none-cc"),
      vscodeDir: path.join(tmpDir, "none-vsc"),
      copilotHomeDir: path.join(tmpDir, "none-cop"),
      includeGlobalTelemetryFile: false,
    });

    const antigravityAdapter = aggregator.adapters.find(
      (a) => a.ide === "antigravity",
    )!;
    let activeParses = 0;
    let maxConcurrentParses = 0;
    let totalParseCalls = 0;
    const origParse = antigravityAdapter.parseSession.bind(antigravityAdapter);
    antigravityAdapter.parseSession = async (sess, opts) => {
      totalParseCalls += 1;
      activeParses += 1;
      maxConcurrentParses = Math.max(maxConcurrentParses, activeParses);
      try {
        await new Promise((r) => setTimeout(r, 15));
        return await origParse(sess, opts);
      } finally {
        activeParses -= 1;
      }
    };

    const first = await aggregator.getUsageInsights({
      workspace: ws,
      window: "7d",
    });
    assert.equal(first.scope.sessionCount, 9);
    assert.equal(totalParseCalls, 9);
    assert.ok(
      maxConcurrentParses <= 4 && maxConcurrentParses >= 2,
      `expected concurrency 2..4, got ${maxConcurrentParses}`,
    );

    // Second call with unchanged mtimes must reuse latestSnapshots cache (0 extra parseSession calls)
    const second = await aggregator.getUsageInsights({
      workspace: ws,
      window: "7d",
    });
    assert.equal(second.scope.sessionCount, 9);
    assert.equal(totalParseCalls, 9);
  });

  it("7. excludes synthetic doctor-probe, mcp-*, and prompt-* sessions from getUsageInsights regardless of ide", async () => {
    const ws = path.join(tmpDir, "repo-synth");
    await fs.mkdir(ws, { recursive: true });
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "none-brain"),
      claudeDir: path.join(tmpDir, "none-cc2"),
      vscodeDir: path.join(tmpDir, "none-vsc2"),
      copilotHomeDir: path.join(tmpDir, "none-cop2"),
      includeGlobalTelemetryFile: false,
    });

    aggregator.ingest([
      {
        ide: "antigravity",
        sessionId: "doctor-probe",
        workspacePath: ws,
        agentId: "doctor",
        kind: "message",
        summary: "Doctor live telemetry test event",
        payload: { synthetic: true, probe: true },
      },
      {
        ide: "antigravity",
        sessionId: "mcp-synthetic-1",
        workspacePath: ws,
        agentId: "root",
        kind: "message",
        summary: "Synthetic MCP container",
      },
      {
        ide: "antigravity",
        sessionId: "prompt-synthetic-1",
        workspacePath: ws,
        agentId: "root",
        kind: "message",
        summary: "Synthetic prompt container",
      },
      {
        ide: "antigravity",
        sessionId: "real-session-1",
        workspacePath: ws,
        agentId: "root",
        kind: "assistant_turn_end",
        summary: "Completed real task",
        usageDelta: {
          model: "gemini-3.8-flash",
          inputTokens: 1000,
          outputTokens: 200,
          isTotal: true,
        },
      },
    ]);

    const report = await aggregator.getUsageInsights({
      ide: "antigravity",
      workspace: ws,
      window: "7d",
    });
    assert.equal(report.scope.sessionCount, 1);
    assert.deepEqual(report.scope.sessionIds, ["real-session-1"]);
  });

  it("8. BUG-36: classifies Gemini 4 Hydrogen Tiered High/Xhigh and Gemini 4 Neon accurately in retrospective roleComparison", () => {
    const snap = makeSnapshotWithUsage({
      sessionId: "bug36-hydrogen-tiers",
      ide: "antigravity",
      events: [
        makeEv({
          sessionId: "bug36-hydrogen-tiers",
          agentId: "backend-engineer",
          kind: "assistant_turn_end",
          ts: "2026-12-14T04:00:00.000Z",
          usageDelta: {
            model: "Gemini 4 Hydrogen Tiered High",
            inputTokens: 4000,
            outputTokens: 600,
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "bug36-hydrogen-tiers",
          agentId: "frontend-engineer",
          kind: "assistant_turn_end",
          ts: "2026-12-14T04:01:00.000Z",
          usageDelta: {
            model: "Gemini 4 Hydrogen Tiered High",
            inputTokens: 3500,
            outputTokens: 500,
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "bug36-hydrogen-tiers",
          agentId: "ux-designer",
          kind: "assistant_turn_end",
          ts: "2026-12-14T04:02:00.000Z",
          usageDelta: {
            model: "Gemini 4 Hydrogen Tiered Xhigh",
            inputTokens: 5000,
            outputTokens: 800,
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "bug36-hydrogen-tiers",
          agentId: "code-reviewer",
          kind: "assistant_turn_end",
          ts: "2026-12-14T04:03:00.000Z",
          usageDelta: {
            model: "Gemini 4 Hydrogen Tiered Xhigh",
            inputTokens: 4500,
            outputTokens: 700,
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "bug36-hydrogen-tiers",
          agentId: "architect",
          kind: "assistant_turn_end",
          ts: "2026-12-14T04:04:00.000Z",
          usageDelta: {
            model: "Gemini 4 Neon",
            inputTokens: 3000,
            outputTokens: 400,
            isTotal: true,
          },
        }),
        makeEv({
          sessionId: "bug36-hydrogen-tiers",
          agentId: "qa-validator",
          kind: "assistant_turn_end",
          ts: "2026-12-14T04:05:00.000Z",
          usageDelta: {
            model: "Gemini 4 Hydrogen Tiered Xhigh",
            inputTokens: 2500,
            outputTokens: 300,
            isTotal: true,
          },
        }),
      ],
    });

    const packet = computeSessionRetrospectivePacket({
      targetSnapshot: snap,
      baselineSnapshots: [],
      baselineWindow: "7d",
    });
    SessionRetrospectivePacketSchema.parse(packet);

    const byRole = new Map(packet.roleComparison.map((r) => [r.role, r]));
    assert.equal(byRole.get("backend-engineer")?.observedTier, "balanced");
    assert.equal(byRole.get("backend-engineer")?.configuredTier, "balanced");
    assert.equal(byRole.get("backend-engineer")?.tierMismatch, false);

    assert.equal(byRole.get("frontend-engineer")?.observedTier, "balanced");
    assert.equal(byRole.get("frontend-engineer")?.configuredTier, "balanced");
    assert.equal(byRole.get("frontend-engineer")?.tierMismatch, false);

    assert.equal(byRole.get("ux-designer")?.observedTier, "reasoning");
    assert.equal(byRole.get("ux-designer")?.configuredTier, "reasoning");
    assert.equal(byRole.get("ux-designer")?.tierMismatch, false);

    assert.equal(byRole.get("code-reviewer")?.observedTier, "reasoning");
    assert.equal(byRole.get("code-reviewer")?.configuredTier, "reasoning");
    assert.equal(byRole.get("code-reviewer")?.tierMismatch, false);

    assert.equal(byRole.get("architect")?.observedTier, "reasoning");
    assert.equal(byRole.get("architect")?.configuredTier, "reasoning");
    assert.equal(byRole.get("architect")?.tierMismatch, false);

    // qa-validator is configured balanced but ran Tiered Xhigh (reasoning) -> true mismatch
    assert.equal(byRole.get("qa-validator")?.observedTier, "reasoning");
    assert.equal(byRole.get("qa-validator")?.configuredTier, "balanced");
    assert.equal(byRole.get("qa-validator")?.tierMismatch, true);
  });
});
