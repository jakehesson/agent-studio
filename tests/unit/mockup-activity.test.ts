import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  DISPATCHER_STALE_TTL_MS,
  doesPathMatchMockupEntry,
  extractRawToolArgPaths,
  MAX_DISPATCHER_ENTRIES,
  MAX_TRACKED_MOCKUPS,
  MockupActivityTracker,
  STALE_WORK_MS,
  THINKING_SLOW_MS,
} from "../../src/server/mockup-activity.js";
import type { MockupEntry } from "../../src/server/mockups.js";
import type { PendingHumanPrompt } from "../../src/schema/telemetry.js";
import { AntigravityAdapter } from "../../src/telemetry/adapters/antigravity.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";
import type {
  EnrichedEvent,
  RichAgentNode,
  RichSessionSnapshot,
} from "../../src/telemetry/types.js";

function makeEntry(
  slug: string,
  root = "/repo/alpha",
  project = "alpha",
): MockupEntry {
  const absDir = path.posix.join(root, "docs", "mockups", slug);
  return {
    id: `${project}:docs/mockups/${slug}/mockup.html`,
    slug,
    project,
    project_name: project,
    rel_path: `docs/mockups/${slug}/mockup.html`,
    file_path: path.posix.join(absDir, "mockup.html"),
    abs_dir: absDir,
    scan_root: root,
  };
}

function makePrompt(
  overrides: Partial<PendingHumanPrompt> = {},
): PendingHumanPrompt {
  return {
    id: "prm-1",
    toolCallId: "tc-ask-1",
    toolName: "ask_human",
    agentId: "ux-designer",
    agentLabel: "UX Designer",
    kind: "question",
    title: "Review spacing",
    questions: [
      { header: "Spacing", question: "Looks good?", type: "text", options: [] },
    ],
    ts: "2026-12-05T10:00:00.000Z",
    blockingToolCall: false,
    directReply: true,
    promptSource: "studio-mcp",
    status: "pending",
    expiresAt: "2026-12-05T10:10:00.000Z",
    sessionId: "sess-1",
    ide: "claude-code",
    mockupId: "alpha:docs/mockups/alpha-view/mockup.html",
    mockupSlug: "alpha-view",
    ...overrides,
  };
}

function makeEvent(overrides: Partial<EnrichedEvent> = {}): EnrichedEvent {
  return {
    id: `ev-${Math.random().toString(36).slice(2, 8)}`,
    ts: "2026-12-05T10:00:00.000Z",
    epoch: 1796464800,
    ide: "claude-code",
    channel: "hook",
    sessionId: "sess-1",
    workspacePath: "/repo/alpha",
    projectId: "alpha",
    agentId: "ux-designer",
    agentLabel: "UX Designer",
    kind: "tool_start",
    toolName: "Write",
    summary: "Editing mockup.html",
    ...overrides,
  };
}

function makeRichNode(overrides: Partial<RichAgentNode> = {}): RichAgentNode {
  return {
    id: "ux-designer",
    label: "UX Designer",
    ide: "antigravity",
    role: "specialist",
    status: "WORKING",
    state: "working",
    nodeType: "agent",
    isRoot: false,
    color: "#38bdf8",
    action: "Editing mockup.html",
    steps: 1,
    toolCalls: 1,
    messagesSent: 0,
    messagesReceived: 0,
    ageSec: 1,
    recentActions: [],
    ...overrides,
  };
}

function makeSnapshot(
  agents: RichAgentNode[],
  events: EnrichedEvent[] = [],
  overrides: Partial<RichSessionSnapshot> = {},
): RichSessionSnapshot {
  return {
    sessionId: "sess-1",
    session_id: "sess-1",
    ide: "antigravity",
    workspacePath: "/repo/alpha",
    projectId: "alpha",
    server_time: "10:00:00",
    updatedAt: "2026-12-05T10:00:00.000Z",
    status: agents[0]?.status ?? "WORKING",
    waitingOn: null,
    waiting_on: null,
    is_waiting: false,
    is_completed: false,
    is_multi_agent: agents.length > 1,
    agents,
    edges: [],
    events,
    activity: [],
    edge_counts: {},
    counters: {
      totalEvents: events.length,
      toolCalls: 1,
      messages: 0,
      boardMutations: 0,
      activeAgents: agents.filter((a) => a.status !== "DONE").length,
      completedAgents: agents.filter((a) => a.status === "DONE").length,
    },
    ...overrides,
  };
}

describe("S1-114: MockupActivityTracker & Antigravity subagent rollup", () => {
  let tmpDir: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-mockup-act-"));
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

  it("1. transitions through prompt created -> answered -> working -> asset -> completed", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");
    const prompt = makePrompt();

    assert.equal(tracker.recordPromptCreated(entry, prompt, { nowMs: 1_000 }), true);
    let act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "waiting");
    assert.equal(act.active, false);
    assert.equal(act.agentId, "ux-designer");

    // Prompt answered immediately enters resumed
    assert.equal(tracker.recordPromptAnswered(entry, prompt, null, 2_000), true);
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "resumed");
    assert.equal(act.active, true);
    assert.equal(act.headline, "Resumed after your reply");
    assert.equal(act.lastTrigger, "prompt_answered");
    assert.equal(act.startedAtMs, 2_000);

    // PushBus tool_start + tool_end
    const changedWork = tracker.ingestEvents(
      [
        makeEvent({
          id: "e1",
          kind: "tool_start",
          toolName: "Edit",
          toolCallId: "tc-1",
          summary: "Updating CSS grid",
        }),
      ],
      [entry],
      3_000,
    );
    assert.deepEqual(changedWork, [entry.id]);
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "working");
    assert.equal(act.active, true);
    assert.equal(act.recentSteps?.some((s) => s.id === "tc-1" && s.status === "running"), true);

    tracker.ingestEvents(
      [
        makeEvent({
          id: "e2",
          kind: "tool_end",
          toolName: "Edit",
          toolCallId: "tc-1",
          status: "ok",
          summary: "Updated CSS grid",
        }),
      ],
      [entry],
      3_500,
    );
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.recentSteps?.find((s) => s.id === "tc-1")?.status, "ok");

    // Asset updated while active keeps active=true and records asset step
    assert.equal(tracker.recordAssetUpdated(entry, "mockup.html", 4_000), true);
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "working");
    assert.equal(act.active, true);
    assert.equal(act.assetUpdatedAtMs, 4_000);
    assert.equal(act.recentSteps?.some((s) => s.kind === "asset" && s.summary === "Updated mockup.html"), true);

    // Bound subagent finishes -> "Updated mockup · Ready for review"
    const changedDone = tracker.ingestEvents(
      [
        makeEvent({
          id: "e3",
          kind: "subagent_done",
          agentId: "ux-designer",
        }),
      ],
      [entry],
      5_000,
    );
    assert.deepEqual(changedDone, [entry.id]);
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "completed");
    assert.equal(act.active, false);
    assert.equal(act.headline, "Updated mockup · Ready for review");
  });

  it("2. rebinds auto-attributed / synthetic prompt-<id> prompts to fallback active workspace session", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");
    const prompt = makePrompt({
      id: "prm-auto",
      sessionId: "prompt-prm-auto",
      ide: "mcp",
    });

    tracker.recordPromptCreated(entry, prompt, {
      nowMs: 1_000,
      autoAttributed: true,
    });
    tracker.recordPromptAnswered(
      entry,
      { ...prompt, autoAttributed: true },
      { sessionId: "sess-real-ws", ide: "antigravity" },
      2_000,
    );

    const act = tracker.getActivity(entry.id)!;
    assert.equal(act.sessionId, "sess-real-ws");
    assert.equal(act.ide, "antigravity");
    assert.equal(act.phase, "resumed");
  });

  it("3. handles queued messages while idle vs while active, and queued consumption", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");

    // Idle -> queued
    tracker.recordHumanMessage(
      entry,
      { targetAgentId: "ux-designer", unreadCount: 1 },
      1_000,
    );
    let act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "queued");
    assert.equal(act.active, false);
    assert.equal(act.unreadCount, 1);

    // Queued consumed -> resumed
    tracker.recordQueuedConsumed(
      entry,
      {
        agentId: "ux-designer",
        sessionId: "sess-2",
        ide: "antigravity",
        count: 1,
      },
      2_000,
    );
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "resumed");
    assert.equal(act.active, true);
    assert.equal(act.headline, "Picked up your feedback");
    assert.equal(act.lastTrigger, "queued_consumed");

    // Human note while already active -> keeps active=true and sets pendingReplyAtMs + detail
    tracker.recordHumanMessage(
      entry,
      { targetAgentId: "ux-designer", unreadCount: 2 },
      3_000,
    );
    act = tracker.getActivity(entry.id)!;
    assert.equal(act.phase, "resumed");
    assert.equal(act.active, true);
    assert.equal(act.pendingReplyAtMs, 3_000);
    assert.equal(act.unreadCount, 2);
    assert.equal(act.detail, "2 notes queued while working");
  });

  it("4. cold-start raw tool argument path match isolates sibling mockups", () => {
    const tracker = new MockupActivityTracker();
    const alpha = makeEntry("alpha");
    const alpha2 = makeEntry("alpha-2");
    const beta = makeEntry("beta");
    const entries = [alpha, alpha2, beta];

    const changed = tracker.ingestEvents(
      [
        makeEvent({
          id: "e-cold-1",
          sessionId: "sess-cold",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "write_to_file",
          payload: {
            toolArgs: {
              TargetFile: "/repo/alpha/docs/mockups/alpha/styles.css",
            },
          },
        }),
      ],
      entries,
      1_000,
    );

    assert.deepEqual(changed, [alpha.id]);
    assert.equal(tracker.getActivity(alpha.id)?.phase, "working");
    assert.equal(tracker.getActivity(alpha2.id), null);
    assert.equal(tracker.getActivity(beta.id), null);

    // Patch payload with relative path matches beta only
    const changedPatch = tracker.ingestEvents(
      [
        makeEvent({
          id: "e-cold-2",
          sessionId: "sess-cold-b",
          agentId: "frontend-engineer",
          kind: "tool_start",
          toolName: "apply_patch",
          payload: {
            toolInput: {
              patch: "*** Update File: docs/mockups/beta/mockup.html\n@@\n+<div>hi</div>",
            },
          },
        }),
      ],
      entries,
      2_000,
    );

    assert.deepEqual(changedPatch, [beta.id]);
    assert.equal(tracker.getActivity(beta.id)?.agentId, "frontend-engineer");
    assert.equal(tracker.getActivity(alpha.id)?.agentId, "ux-designer");
  });

  it("5. multi-subagent isolation: root assistant_turn_end waits for active children & subagent_done only completes bound subagent", () => {
    const tracker = new MockupActivityTracker();
    const rootMockup = makeEntry("root-view");
    const uxMockup = makeEntry("ux-view");
    const entries = [rootMockup, uxMockup];

    // Bind rootMockup to root and uxMockup to ux-designer in same session
    tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-r1",
          sessionId: "sess-multi",
          agentId: "root",
          kind: "tool_start",
          payload: { args: { file_path: rootMockup.file_path } },
        }),
        makeEvent({
          id: "ev-spawn",
          sessionId: "sess-multi",
          agentId: "root",
          targetAgentId: "ux-designer",
          kind: "subagent_spawn",
        }),
        makeEvent({
          id: "ev-u1",
          sessionId: "sess-multi",
          agentId: "ux-designer",
          kind: "tool_start",
          payload: { args: { file_path: uxMockup.file_path } },
        }),
      ],
      entries,
      1_000,
    );

    // Unbound sibling subagent_done must NOT complete ux-designer or root
    const siblingChanged = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-other-done",
          sessionId: "sess-multi",
          agentId: "backend-engineer",
          kind: "subagent_done",
        }),
      ],
      entries,
      2_000,
    );
    assert.deepEqual(siblingChanged, []);
    assert.equal(tracker.getActivity(uxMockup.id)?.phase, "working");

    // assistant_turn_end on root while ux-designer is still active must NOT complete root
    const prematureRootEnd = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-root-turn-1",
          sessionId: "sess-multi",
          agentId: "root",
          kind: "assistant_turn_end",
        }),
      ],
      entries,
      3_000,
    );
    assert.equal(prematureRootEnd.includes(rootMockup.id), false);
    assert.equal(tracker.getActivity(rootMockup.id)?.phase, "working");

    // ux-designer finishes -> uxMockup completes, rootMockup stays working
    const uxDone = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-ux-done",
          sessionId: "sess-multi",
          agentId: "ux-designer",
          kind: "subagent_done",
        }),
      ],
      entries,
      4_000,
    );
    assert.deepEqual(uxDone, [uxMockup.id]);
    assert.equal(tracker.getActivity(uxMockup.id)?.phase, "completed");
    assert.equal(tracker.getActivity(uxMockup.id)?.headline, "Finished turn");
    assert.equal(tracker.getActivity(rootMockup.id)?.phase, "working");

    // Now root assistant_turn_end completes rootMockup
    const rootDone = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-root-turn-2",
          sessionId: "sess-multi",
          agentId: "root",
          kind: "assistant_turn_end",
        }),
      ],
      entries,
      5_000,
    );
    assert.deepEqual(rootDone, [rootMockup.id]);
    assert.equal(tracker.getActivity(rootMockup.id)?.phase, "completed");

    // Fingerprint deduplication: repeating identical events returns 0 changes
    const repeat = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-root-turn-3",
          sessionId: "sess-multi",
          agentId: "root",
          kind: "assistant_turn_end",
        }),
      ],
      entries,
      6_000,
    );
    assert.deepEqual(repeat, []);
  });

  it("6. reconcileFromSnapshots maps THINKING->Still thinking (45s), BLOCKED, WAITING (mockup-scoped), DONE & checkStale (120s)", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");
    const otherEntry = makeEntry("other-view");
    const t0 = 100_000;

    // Bind via prompt answer first
    const prompt = makePrompt({
      sessionId: "sess-1",
      ide: "antigravity",
    });
    tracker.recordPromptCreated(entry, prompt, { nowMs: t0 - 1_000 });
    tracker.recordPromptAnswered(entry, prompt, null, t0);

    // Stale cached DONE snapshot from BEFORE prompt answer must NOT overwrite "resumed"
    const staleSnap = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "DONE",
        lastEventAt: new Date(t0 - 500).toISOString(),
      }),
    ]);
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [staleSnap], t0 + 500),
      [],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "resumed");

    // THINKING at t0 + 1000 -> "Thinking…"
    const thinkStart = t0 + 1_000;
    const thinkSnap = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "THINKING",
        thinkingSince: new Date(thinkStart).toISOString(),
        lastEventAt: new Date(thinkStart).toISOString(),
      }),
    ]);
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [thinkSnap], thinkStart + 1_000),
      [entry.id],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "thinking");
    assert.equal(tracker.getActivity(entry.id)?.headline, "Thinking…");

    // Unchanged poll before 45s -> 0 changes
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [thinkSnap], thinkStart + 10_000),
      [],
    );

    // After 45s silent -> "Still thinking…"
    assert.deepEqual(
      tracker.reconcileFromSnapshots(
        [entry],
        [thinkSnap],
        thinkStart + THINKING_SLOW_MS + 1_000,
      ),
      [entry.id],
    );
    assert.equal(tracker.getActivity(entry.id)?.headline, "Still thinking…");

    // Before 120s -> not stale
    assert.deepEqual(tracker.checkStale(thinkStart + STALE_WORK_MS - 1), []);
    assert.equal(tracker.getActivity(entry.id)?.phase, "thinking");

    // At 120s -> stale
    assert.deepEqual(tracker.checkStale(thinkStart + STALE_WORK_MS), [entry.id]);
    const staleAct = tracker.getActivity(entry.id)!;
    assert.equal(staleAct.phase, "stale");
    assert.equal(staleAct.active, false);
    assert.equal(staleAct.isStale, true);
    assert.equal(staleAct.headline, "No recent agent activity");

    // WAITING for another mockup must NOT mark entry as waiting
    const waitOtherSnap = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "WAITING",
        pendingPrompt: makePrompt({
          mockupId: otherEntry.id,
          mockupSlug: otherEntry.slug,
        }),
      }),
    ]);
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [waitOtherSnap], thinkStart + 130_000),
      [],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "stale");

    // BLOCKED transitions cleanly
    const blockedSnap = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "BLOCKED",
        action: "Command approval required",
      }),
    ]);
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [blockedSnap], thinkStart + 131_000),
      [entry.id],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "blocked");
    assert.equal(tracker.getActivity(entry.id)?.active, false);
  });

  it("7. embed=1 ide scoping filters mismatched IDEs while allowing mcp/autoAttributed", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");

    tracker.ingestEvents(
      [
        makeEvent({
          id: "e-claude",
          ide: "claude-code",
          kind: "tool_start",
          payload: { args: { file_path: entry.file_path } },
        }),
      ],
      [entry],
      1_000,
    );

    assert.ok(tracker.getActivity(entry.id, "claude-code"));
    assert.ok(tracker.getActivity(entry.id, "all"));
    assert.ok(tracker.getActivity(entry.id));
    assert.equal(tracker.getActivity(entry.id, "antigravity"), null);

    // MCP auto-attributed prompt IS visible in embed=1
    const mcpPrompt = makePrompt({
      id: "prm-mcp",
      ide: "mcp",
      sessionId: "prompt-prm-mcp",
    });
    tracker.recordPromptCreated(entry, mcpPrompt, {
      nowMs: 2_000,
      autoAttributed: true,
    });
    assert.ok(tracker.getActivity(entry.id, "antigravity"));
    assert.ok(tracker.getActivity(entry.id, "copilot-vscode"));
  });

  it("8. AntigravityAdapter.discoverSessions propagates child mtimeMs & active tailStatus and busts snapshot cache", async () => {
    const brainDir = path.join(tmpDir, "brain");
    const wsDir = path.join(tmpDir, "repo-alpha");
    await fs.mkdir(wsDir, { recursive: true });

    const rootCid = "11111111-1111-4111-8111-111111111111";
    const childCid = "22222222-2222-4222-8222-222222222222";
    const rootTranscript = path.join(
      brainDir,
      rootCid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const childTranscript = path.join(
      brainDir,
      childCid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.mkdir(path.dirname(rootTranscript), { recursive: true });
    await fs.mkdir(path.dirname(childTranscript), { recursive: true });

    const now = Date.now();
    const rootOldDate = new Date(now - 60_000);
    const childFirstDate = new Date(now - 30_000);
    const childNewDate = new Date(now - 1_000);

    await fs.writeFile(
      rootTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: rootOldDate.toISOString(),
          content: `Active Workspaces: ${wsDir.replace(/\\/g, "/")}\nBuild mockup`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: rootOldDate.toISOString(),
          content: `Created the following subagent: {"conversationId":"${childCid}"}`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.utimes(rootTranscript, rootOldDate, rootOldDate);

    await fs.writeFile(
      childTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: childFirstDate.toISOString(),
          content: `[Message] sender=${rootCid} content=You are **ux-designer**. Build mockup.`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: childFirstDate.toISOString(),
          content: "Initial child draft done",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.utimes(childTranscript, childFirstDate, childFirstDate);

    const adapter = new AntigravityAdapter({ brainDir });
    const agg = new TelemetryAggregator({
      brainDir,
      claudeDir: path.join(tmpDir, "empty-claude"),
      vscodeDir: path.join(tmpDir, "empty-vscode"),
      includeGlobalTelemetryFile: false,
      adapters: [adapter],
    });

    // Warm snapshot cache at childFirstDate
    const firstDiscovered = await agg.discoverSessions({ limit: 10 });
    assert.equal(firstDiscovered.length, 1);
    assert.equal(firstDiscovered[0]!.sessionId, rootCid);
    assert.ok(
      Math.abs(firstDiscovered[0]!.mtimeMs - childFirstDate.getTime()) < 1500,
    );
    assert.equal(firstDiscovered[0]!.status, "DONE");

    const snap1 = await agg.getSessionSnapshot(rootCid);
    assert.equal(snap1.snapshot.status, "DONE");

    // Now ONLY the child transcript gets a new active WORKING tool call while root stays untouched
    await fs.appendFile(
      childTranscript,
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: childNewDate.toISOString(),
        tool_calls: [
          {
            name: "write_to_file",
            args: { TargetFile: path.join(wsDir, "docs/mockups/a/mockup.html") },
          },
        ],
      }) + "\n",
      "utf8",
    );
    await fs.utimes(childTranscript, childNewDate, childNewDate);

    const secondDiscovered = await agg.discoverSessions({ limit: 10 });
    assert.equal(secondDiscovered.length, 1);
    assert.equal(secondDiscovered[0]!.status, "WORKING");
    assert.equal(secondDiscovered[0]!.isCompleted, false);
    assert.ok(secondDiscovered[0]!.mtimeMs > firstDiscovered[0]!.mtimeMs);

    // Snapshot cache is busted and re-parsed snapshot reflects child's new WORKING state
    const snap2 = await agg.getSessionSnapshot(rootCid);
    assert.equal(snap2.snapshot.status, "WORKING");
    assert.ok(snap2.snapshot.events.length > snap1.snapshot.events.length);
  });

  it("9. BUG-41: stale historical DONE/BLOCKED/WAITING snapshots (including nodeLastMs === 0) do not overwrite queued, updated, or resumed", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");
    const t0 = 200_000;

    // 1) "queued" with unreadCount > 0 survives stale DONE, BLOCKED, and nodeLastMs === 0
    tracker.recordHumanMessage(
      entry,
      { targetAgentId: "ux-designer", sessionId: "sess-1", unreadCount: 1 },
      t0,
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "queued");

    const staleDoneZero = makeSnapshot([
      makeRichNode({ id: "ux-designer", status: "DONE" }),
    ]);
    const staleDoneRecent = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "DONE",
        lastEventAt: new Date(t0 - 1_000).toISOString(),
      }),
    ]);
    const staleBlockedAfterZero = makeSnapshot([
      makeRichNode({ id: "ux-designer", status: "BLOCKED", action: "Old error" }),
    ]);
    const newerDoneWhileUnread = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "DONE",
        lastEventAt: new Date(t0 + 1_000).toISOString(),
      }),
    ]);

    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [staleDoneZero], t0 + 1_500),
      [],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "queued");

    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [staleDoneRecent], t0 + 1_600),
      [],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "queued");

    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [staleBlockedAfterZero], t0 + 1_700),
      [],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "queued");

    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [newerDoneWhileUnread], t0 + 1_800),
      [],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "queued");

    // 2) "updated" survives stale DONE/BLOCKED (including nodeLastMs === 0)
    const updTracker = new MockupActivityTracker();
    updTracker.ingestEvents(
      [
        makeEvent({
          id: "ev-bind",
          sessionId: "sess-1",
          agentId: "ux-designer",
          kind: "tool_start",
          payload: { args: { file_path: entry.file_path } },
        }),
        makeEvent({
          id: "ev-end",
          sessionId: "sess-1",
          agentId: "ux-designer",
          kind: "subagent_done",
        }),
      ],
      [entry],
      t0 - 5_000,
    );
    updTracker.recordAssetUpdated(entry, "mockup.html", t0);
    assert.equal(updTracker.getActivity(entry.id)?.phase, "updated");

    assert.deepEqual(
      updTracker.reconcileFromSnapshots([entry], [staleDoneZero], t0 + 500),
      [],
    );
    assert.deepEqual(
      updTracker.reconcileFromSnapshots([entry], [staleDoneRecent], t0 + 600),
      [],
    );
    assert.deepEqual(
      updTracker.reconcileFromSnapshots([entry], [staleBlockedAfterZero], t0 + 700),
      [],
    );
    assert.equal(updTracker.getActivity(entry.id)?.phase, "updated");

    // 3) "resumed" survives stale BLOCKED and nodeLastMs === 0, then fresh post-reply WORKING -> DONE works
    const resTracker = new MockupActivityTracker();
    const prompt = makePrompt({ sessionId: "sess-1", ide: "antigravity" });
    resTracker.recordPromptCreated(entry, prompt, { nowMs: t0 - 2_000 });
    resTracker.recordPromptAnswered(entry, prompt, null, t0);
    assert.equal(resTracker.getActivity(entry.id)?.phase, "resumed");

    assert.deepEqual(
      resTracker.reconcileFromSnapshots([entry], [staleDoneZero], t0 + 300),
      [],
    );
    assert.deepEqual(
      resTracker.reconcileFromSnapshots([entry], [staleBlockedAfterZero], t0 + 400),
      [],
    );
    assert.deepEqual(
      resTracker.reconcileFromSnapshots(
        [entry],
        [
          makeSnapshot([
            makeRichNode({
              id: "ux-designer",
              status: "BLOCKED",
              lastEventAt: new Date(t0 - 500).toISOString(),
            }),
          ]),
        ],
        t0 + 500,
      ),
      [],
    );
    assert.equal(resTracker.getActivity(entry.id)?.phase, "resumed");

    // Fresh post-reply WORKING -> DONE advances normally
    const workSnap = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "WORKING",
        activeTool: "Edit",
        lastEventAt: new Date(t0 + 1_000).toISOString(),
      }),
    ]);
    assert.deepEqual(
      resTracker.reconcileFromSnapshots([entry], [workSnap], t0 + 1_200),
      [entry.id],
    );
    assert.equal(resTracker.getActivity(entry.id)?.phase, "working");

    const freshDoneSnap = makeSnapshot([
      makeRichNode({
        id: "ux-designer",
        status: "DONE",
        lastEventAt: new Date(t0 + 2_000).toISOString(),
      }),
    ]);
    assert.deepEqual(
      resTracker.reconcileFromSnapshots([entry], [freshDoneSnap], t0 + 2_200),
      [entry.id],
    );
    assert.equal(resTracker.getActivity(entry.id)?.phase, "completed");
  });

  it("10. BUG-42: concrete IDE binding resets sticky autoAttributed and isolates embed=1 visibility", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");

    // Start with auto-attributed MCP prompt (visible to all embed=1 IDEs while ide="mcp")
    const mcpPrompt = makePrompt({
      id: "prm-sticky",
      ide: "mcp",
      sessionId: "prompt-prm-sticky",
    });
    tracker.recordPromptCreated(entry, mcpPrompt, {
      nowMs: 1_000,
      autoAttributed: true,
    });
    assert.ok(tracker.getActivity(entry.id, "antigravity"));
    assert.ok(tracker.getActivity(entry.id, "copilot-vscode"));

    // Answering via concrete claude-code fallback session MUST clear autoAttributed
    tracker.recordPromptAnswered(
      entry,
      { ...mcpPrompt, autoAttributed: true },
      { sessionId: "sess-cc-real", ide: "claude-code", agentId: "ux-designer" },
      2_000,
    );
    assert.ok(tracker.getActivity(entry.id, "claude-code"));
    assert.equal(tracker.getActivity(entry.id, "antigravity"), null);
    assert.equal(tracker.getActivity(entry.id, "copilot-vscode"), null);

    // Even isActivityVisibleForIde called directly with stale autoAttributed=true must NOT leak concrete IDE
    const act = tracker.getActivity(entry.id)!;
    assert.equal(
      tracker.isActivityVisibleForIde(act, "antigravity", true),
      false,
    );
    assert.equal(
      tracker.isActivityVisibleForIde(act, "copilot-vscode", true),
      false,
    );
    assert.equal(
      tracker.isActivityVisibleForIde(act, "claude-code", true),
      true,
    );

    // Concrete binding via ingestEvents after autoAttributed MCP prompt also isolates
    const entry2 = makeEntry("beta-view");
    const mcpPrompt2 = makePrompt({
      id: "prm-sticky-2",
      ide: "mcp",
      sessionId: "prompt-prm-sticky-2",
      mockupId: entry2.id,
      mockupSlug: entry2.slug,
    });
    tracker.recordPromptCreated(entry2, mcpPrompt2, {
      nowMs: 3_000,
      autoAttributed: true,
    });
    tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-cc-rebind",
          ide: "claude-code",
          sessionId: "sess-cc-2",
          agentId: "ux-designer",
          kind: "tool_start",
          payload: { args: { file_path: entry2.file_path } },
        }),
      ],
      [entry2],
      4_000,
    );
    assert.ok(tracker.getActivity(entry2.id, "claude-code"));
    assert.equal(tracker.getActivity(entry2.id, "antigravity"), null);
    assert.equal(tracker.getActivity(entry2.id, "copilot-vscode"), null);
  });

  it("11. doesPathMatchMockupEntry enforces Windows backslashes, sibling isolation, and rejects relative false positives", () => {
    // Explicit mockupsDirs scan_root (rel_path lacks docs/mockups/ prefix)
    const explicitSubdirEntry: MockupEntry = {
      id: "alpha/alpha/mockup.html",
      slug: "alpha",
      project: "alpha",
      project_name: "alpha",
      rel_path: "alpha/mockup.html",
      file_path: "C:\\repo\\alpha\\docs\\mockups\\alpha\\mockup.html",
      abs_dir: "C:\\repo\\alpha\\docs\\mockups\\alpha",
      scan_root: "C:\\repo\\alpha\\docs\\mockups",
    };
    const siblingSubdirEntry: MockupEntry = {
      id: "alpha/alpha-2/mockup.html",
      slug: "alpha-2",
      project: "alpha",
      project_name: "alpha",
      rel_path: "alpha-2/mockup.html",
      file_path: "C:\\repo\\alpha\\docs\\mockups\\alpha-2\\mockup.html",
      abs_dir: "C:\\repo\\alpha\\docs\\mockups\\alpha-2",
      scan_root: "C:\\repo\\alpha\\docs\\mockups",
    };
    const flatHtmlEntry: MockupEntry = {
      id: "alpha/dashboard.html",
      slug: "dashboard",
      project: "alpha",
      project_name: "alpha",
      rel_path: "dashboard.html",
      file_path: "C:\\repo\\alpha\\docs\\mockups\\dashboard.html",
      abs_dir: "C:\\repo\\alpha\\docs\\mockups",
      scan_root: "C:\\repo\\alpha\\docs\\mockups",
    };

    // Windows backslashes + workspace resolution
    assert.equal(
      doesPathMatchMockupEntry(
        "docs\\mockups\\alpha\\styles.css",
        explicitSubdirEntry,
        "C:\\repo\\alpha",
      ),
      true,
    );
    assert.equal(
      doesPathMatchMockupEntry(
        "docs\\mockups\\alpha-2\\styles.css",
        explicitSubdirEntry,
        "C:\\repo\\alpha",
      ),
      false,
    );
    assert.equal(
      doesPathMatchMockupEntry(
        "docs\\mockups\\alpha-2\\styles.css",
        siblingSubdirEntry,
        "C:\\repo\\alpha",
      ),
      true,
    );
    assert.equal(
      doesPathMatchMockupEntry(
        "C:\\REPO\\ALPHA\\docs\\mockups\\alpha\\Mockup.HTML",
        explicitSubdirEntry,
        "C:\\repo\\alpha",
      ),
      true,
    );

    // Without eventWorkspace: valid prefixed paths match, bare/unrelated paths do NOT false-match
    assert.equal(
      doesPathMatchMockupEntry("docs/mockups/alpha/mockup.html", explicitSubdirEntry),
      true,
    );
    assert.equal(
      doesPathMatchMockupEntry("docs\\mockups\\alpha\\styles.css", explicitSubdirEntry),
      true,
    );
    assert.equal(
      doesPathMatchMockupEntry("docs/mockups/dashboard.html", flatHtmlEntry),
      true,
    );
    assert.equal(
      doesPathMatchMockupEntry("src/alpha/foo.ts", explicitSubdirEntry),
      false,
    );
    assert.equal(
      doesPathMatchMockupEntry("src\\alpha\\foo.ts", explicitSubdirEntry),
      false,
    );
    assert.equal(
      doesPathMatchMockupEntry("dist/dashboard.html", flatHtmlEntry),
      false,
    );
    assert.equal(
      doesPathMatchMockupEntry("dashboard.html", flatHtmlEntry),
      false,
    );
    assert.equal(
      doesPathMatchMockupEntry("docs/mockups/alpha-2/mockup.html", explicitSubdirEntry),
      false,
    );
  });

  it("12. bounds tracked records to MAX_TRACKED_MOCKUPS by evicting oldest non-active entries first", () => {
    const tracker = new MockupActivityTracker();
    const activeEntry = makeEntry("active-keep");
    tracker.recordPromptCreated(
      activeEntry,
      makePrompt({
        id: "prm-keep",
        mockupId: activeEntry.id,
        mockupSlug: activeEntry.slug,
      }),
      { nowMs: 1 },
    );
    tracker.recordPromptAnswered(
      activeEntry,
      makePrompt({
        id: "prm-keep",
        mockupId: activeEntry.id,
        mockupSlug: activeEntry.slug,
      }),
      null,
      2,
    );

    for (let i = 0; i < MAX_TRACKED_MOCKUPS + 10; i++) {
      const e = makeEntry(`m-${i}`);
      tracker.recordHumanMessage(
        e,
        { targetAgentId: "ux-designer", unreadCount: 1 },
        1_000 + i,
      );
    }

    assert.ok(tracker.getActivity(activeEntry.id), "active record should not be evicted");
    assert.equal(tracker.getActivity(makeEntry("m-0").id), null);
    assert.ok(tracker.getActivity(makeEntry(`m-${MAX_TRACKED_MOCKUPS + 9}`).id));
  });

  it("13. BUG-43: ignores host-prefixed ask_human tools without promptId and completes bound subagent via subagent_done.targetAgentId", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");

    // Bind mockup to ux-designer in sess-host
    tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-bind-ux",
          sessionId: "sess-host",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "Edit",
          payload: { args: { file_path: entry.file_path } },
        }),
      ],
      [entry],
      1_000,
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "working");

    // Host-prefixed ask_human tools without promptId MUST NOT enter working or add steps
    const askChanged = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-ask-vscode",
          sessionId: "sess-host",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "agent_studio_ask_human",
        }),
        makeEvent({
          id: "ev-ask-claude",
          sessionId: "sess-host",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "mcp__agent-studio__ask_human",
        }),
        makeEvent({
          id: "ev-ask-native",
          sessionId: "sess-host",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "AskUserQuestion",
        }),
      ],
      [entry],
      2_000,
    );
    assert.deepEqual(askChanged, []);
    assert.equal(
      tracker
        .getActivity(entry.id)
        ?.recentSteps?.some((s) => s.toolName?.includes("ask")),
      false,
    );

    // subagent_done with agentId="root" and targetAgentId="ux-designer" completes bound subagent
    const doneChanged = tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-sub-done-target",
          sessionId: "sess-host",
          agentId: "root",
          targetAgentId: "ux-designer",
          kind: "subagent_done",
        }),
      ],
      [entry],
      3_000,
    );
    assert.deepEqual(doneChanged, [entry.id]);
    assert.equal(tracker.getActivity(entry.id)?.phase, "completed");
  });

  it("14. BUG-43: reconcileFromSnapshots delegates root to active child and maps waitingReason='tool_approval' to blocked", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");
    const t0 = 50_000;

    // Bind to root
    tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-root-init",
          sessionId: "sess-deleg",
          agentId: "root",
          kind: "tool_start",
          payload: { args: { file_path: entry.file_path } },
        }),
      ],
      [entry],
      t0,
    );

    // Root is DONE while child ux-designer touching entry is WORKING -> must surface working
    const delegSnap = makeSnapshot(
      [
        makeRichNode({
          id: "root",
          isRoot: true,
          status: "DONE",
          lastEventAt: new Date(t0 + 500).toISOString(),
        }),
        makeRichNode({
          id: "ux-designer",
          status: "WORKING",
          activeTool: "write_to_file",
          lastEventAt: new Date(t0 + 1_000).toISOString(),
        }),
      ],
      [
        makeEvent({
          id: "ev-child-edit",
          sessionId: "sess-deleg",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "write_to_file",
          payload: { args: { file_path: entry.file_path } },
        }),
      ],
      { sessionId: "sess-deleg" },
    );

    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [delegSnap], t0 + 1_200),
      [entry.id],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "working");
    assert.equal(tracker.getActivity(entry.id)?.headline, "Running write_to_file");

    // waitingReason === "tool_approval" -> phase: "blocked", headline: "Waiting for tool approval"
    const approvalSnap = makeSnapshot(
      [
        makeRichNode({
          id: "root",
          isRoot: true,
          status: "WAITING",
          action: "Waiting for tool approval",
          lastEventAt: new Date(t0 + 2_000).toISOString(),
        }),
      ],
      [
        makeEvent({
          id: "ev-wait-tool",
          sessionId: "sess-deleg",
          agentId: "root",
          kind: "tool_start",
          waitingReason: "tool_approval",
        }),
      ],
      { sessionId: "sess-deleg", waitingOn: "tool_approval", waiting_on: "tool_approval" },
    );

    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [approvalSnap], t0 + 2_200),
      [entry.id],
    );
    const blockedAct = tracker.getActivity(entry.id)!;
    assert.equal(blockedAct.phase, "blocked");
    assert.equal(blockedAct.active, false);
    assert.equal(blockedAct.headline, "Waiting for tool approval");
  });

  it("15. BUG-43: extractRawToolArgPaths extracts Copilot toolSpecificData, textEditGroup, and nested uri shapes", () => {
    const entry = makeEntry("alpha-view");
    const ev1 = makeEvent({
      id: "ev-cop-1",
      ide: "copilot-vscode",
      payload: {
        toolSpecificData: {
          uri: { fsPath: "/repo/alpha/docs/mockups/alpha-view/styles.css" },
        },
      },
    });
    assert.deepEqual(extractRawToolArgPaths(ev1), [
      "/repo/alpha/docs/mockups/alpha-view/styles.css",
    ]);

    const ev2 = makeEvent({
      id: "ev-cop-2",
      ide: "copilot-vscode",
      payload: {
        textEditGroup: [
          { uri: { path: "/repo/alpha/docs/mockups/alpha-view/mockup.html" } },
          { uri: "file:///repo/alpha/docs/mockups/alpha-view/extra.js" },
        ],
      },
    });
    assert.deepEqual(extractRawToolArgPaths(ev2), [
      "/repo/alpha/docs/mockups/alpha-view/mockup.html",
      "file:///repo/alpha/docs/mockups/alpha-view/extra.js",
    ]);

    const tracker = new MockupActivityTracker();
    const changed = tracker.ingestEvents([ev1], [entry], 1_000);
    assert.deepEqual(changed, [entry.id]);
    assert.equal(tracker.getActivity(entry.id)?.phase, "working");
  });

  it("16. BUG-43: AntigravityAdapter.discoverSessions retains older parent beyond limit+10 when child transcript updated recently", async () => {
    const brainDir = path.join(tmpDir, "brain-cap");
    const wsDir = path.join(tmpDir, "repo-cap");
    await fs.mkdir(wsDir, { recursive: true });

    const now = Date.now();
    const rootCid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const childCid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    // Create 15 newer unrelated top-level conversations (with limit=2 -> limit+10=12)
    for (let i = 0; i < 15; i++) {
      const cid = `cccccccc-0000-4000-8000-${String(i).padStart(12, "0")}`;
      const p = path.join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl");
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(
        p,
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: new Date(now - (i + 5) * 1_000).toISOString(),
          content: `Active Workspaces: ${wsDir.replace(/\\/g, "/")}\nUnrelated ${i}`,
        }) + "\n",
        "utf8",
      );
      const dt = new Date(now - (i + 5) * 1_000);
      await fs.utimes(p, dt, dt);
    }

    // Older parent transcript (oldest mtime, beyond index 12)
    const rootPath = path.join(brainDir, rootCid, ".system_generated", "logs", "transcript.jsonl");
    await fs.mkdir(path.dirname(rootPath), { recursive: true });
    const oldDate = new Date(now - 120_000);
    await fs.writeFile(
      rootPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: oldDate.toISOString(),
          content: `Active Workspaces: ${wsDir.replace(/\\/g, "/")}\nParent mockup task`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: oldDate.toISOString(),
          content: `Created the following subagent: {"conversationId":"${childCid}"}`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.utimes(rootPath, oldDate, oldDate);

    // Very fresh child transcript referencing sender=rootCid
    const childPath = path.join(brainDir, childCid, ".system_generated", "logs", "transcript.jsonl");
    await fs.mkdir(path.dirname(childPath), { recursive: true });
    const freshDate = new Date(now - 500);
    await fs.writeFile(
      childPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: freshDate.toISOString(),
          content: `[Message] sender=${rootCid} content=You are **ux-designer**.`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: freshDate.toISOString(),
          tool_calls: [{ name: "write_to_file", args: { TargetFile: "docs/mockups/a/mockup.html" } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.utimes(childPath, freshDate, freshDate);

    const adapter = new AntigravityAdapter({ brainDir });
    const sessions = await adapter.discoverSessions({ limit: 2, workspaceRoots: [wsDir] });
    const foundParent = sessions.find((s) => s.sessionId === rootCid);
    assert.ok(foundParent, "Older parent with recently active child must be retained");
    assert.equal(foundParent.status, "WORKING");
  });

  it("17. BUG-43/S1-116: file:// URIs, files/edits arrays, generic WAITING guard, approval prompt, opaque agent-* matching, and child BLOCKED rollup", async () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("alpha-view");
    const winEntry: MockupEntry = {
      id: "alpha:docs/mockups/win-view/mockup.html",
      slug: "win-view",
      project: "alpha",
      project_name: "alpha",
      rel_path: "docs/mockups/win-view/mockup.html",
      file_path: "D:/Work/alpha/docs/mockups/win-view/mockup.html",
      abs_dir: "D:/Work/alpha/docs/mockups/win-view",
      scan_root: "D:/Work/alpha",
    };

    // file:// URI prefix stripping & files/edits extraction
    const fileUriEv = makeEvent({
      id: "ev-files-edits",
      ide: "copilot-vscode",
      payload: {
        toolSpecificData: {
          files: [{ uri: { external: "file:///repo/alpha/docs/mockups/alpha-view/mockup.html?v=2#L1" } }],
          edits: [{ path: "file:///d%3A/Work/alpha/docs/mockups/win-view/mockup.html" }],
        },
      },
    });
    const extracted = extractRawToolArgPaths(fileUriEv);
    assert.equal(extracted.length, 2);
    assert.equal(doesPathMatchMockupEntry(extracted[0]!, entry), true);
    assert.equal(doesPathMatchMockupEntry(extracted[1]!, winEntry), true);

    // Claude Code opaque agent-* matching via agentLabel / role
    tracker.recordHumanMessage(
      entry,
      {
        targetAgentId: "ux-designer",
        targetAgentLabel: "UX Designer",
        sessionId: "sess-cc-opaque",
        ide: "claude-code",
        unreadCount: 1,
      },
      10_000,
    );
    const opaqueSnap = makeSnapshot(
      [
        makeRichNode({
          id: "agent-a5f42f7",
          label: "UX Designer",
          role: "ux-designer",
          ide: "claude-code",
          status: "WORKING",
          activeTool: "Edit",
          lastEventAt: new Date(11_000).toISOString(),
        }),
      ],
      [],
      { sessionId: "sess-cc-opaque", ide: "claude-code" },
    );
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [opaqueSnap], 11_200),
      [entry.id],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "working");
    assert.equal(tracker.getActivity(entry.id)?.headline, "Running Edit");

    // Generic 12s inactivity WAITING (pendingPrompt == null) MUST NOT display "Waiting for your feedback"
    const genericWaitSnap = makeSnapshot(
      [
        makeRichNode({
          id: "agent-a5f42f7",
          label: "UX Designer",
          role: "ux-designer",
          ide: "claude-code",
          status: "WAITING",
          pendingPrompt: null,
          lastEventAt: new Date(25_000).toISOString(),
        }),
      ],
      [],
      { sessionId: "sess-cc-opaque", ide: "claude-code" },
    );
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [genericWaitSnap], 25_200),
      [],
    );
    assert.notEqual(tracker.getActivity(entry.id)?.headline, "Waiting for your feedback");

    // pendingPrompt.kind === "approval" -> phase: "blocked", headline: "Waiting for tool approval"
    const kindApprovalSnap = makeSnapshot(
      [
        makeRichNode({
          id: "agent-a5f42f7",
          label: "UX Designer",
          role: "ux-designer",
          ide: "claude-code",
          status: "WAITING",
          pendingPrompt: makePrompt({
            id: "prm-appr-1",
            kind: "approval",
            title: "Approve shell command",
            mockupId: entry.id,
            mockupSlug: entry.slug,
          }),
          lastEventAt: new Date(26_000).toISOString(),
        }),
      ],
      [],
      { sessionId: "sess-cc-opaque", ide: "claude-code" },
    );
    assert.deepEqual(
      tracker.reconcileFromSnapshots([entry], [kindApprovalSnap], 26_200),
      [entry.id],
    );
    assert.equal(tracker.getActivity(entry.id)?.phase, "blocked");
    assert.equal(tracker.getActivity(entry.id)?.headline, "Waiting for tool approval");

    // clear() resets tracked state
    tracker.clear();
    assert.equal(tracker.getActivity(entry.id), null);

    // Antigravity child BLOCKED rollup to parent DiscoveredSession
    const brainDir = path.join(tmpDir, "brain-blocked");
    const wsDir = path.join(tmpDir, "repo-blocked");
    await fs.mkdir(wsDir, { recursive: true });
    const now = Date.now();
    const rootCid = "11111111-1111-4111-8111-111111111111";
    const childCid = "22222222-2222-4222-8222-222222222222";
    const rootPath = path.join(brainDir, rootCid, ".system_generated", "logs", "transcript.jsonl");
    const childPath = path.join(brainDir, childCid, ".system_generated", "logs", "transcript.jsonl");
    await fs.mkdir(path.dirname(rootPath), { recursive: true });
    await fs.mkdir(path.dirname(childPath), { recursive: true });
    await fs.writeFile(
      rootPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: new Date(now - 10_000).toISOString(),
          content: `Active Workspaces: ${wsDir.replace(/\\/g, "/")}\nCheck child error`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: new Date(now - 9_000).toISOString(),
          content: `Created the following subagent: {"conversationId":"${childCid}"}`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      childPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: new Date(now - 2_000).toISOString(),
          content: `[Message] sender=${rootCid} content=Subagent task`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          created_at: new Date(now - 1_000).toISOString(),
          status: "ERROR",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const adapter = new AntigravityAdapter({ brainDir });
    const sessions = await adapter.discoverSessions({ limit: 5, workspaceRoots: [wsDir] });
    const parent = sessions.find((s) => s.sessionId === rootCid);
    assert.ok(parent);
    assert.equal(parent.status, "BLOCKED");
    assert.equal(parent.isCompleted, false);
  });

  it("S1-115: recordStubCreated, recordStubDetected, IDE scoping, and stub -> real transition", () => {
    const tracker = new MockupActivityTracker();
    const stubEntry: MockupEntry = { ...makeEntry("billing-v2"), is_stub: true };

    // 1. recordStubCreated binds concrete host IDE cleanly with zero autoAttributed leak
    assert.equal(
      tracker.recordStubCreated(stubEntry, {
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        sessionId: "sess-cc-stub",
        ide: "claude-code",
        title: "Billing V2",
        nowMs: 10_000,
      }),
      true,
    );
    const createdAct = tracker.getActivity(stubEntry.id, "claude-code");
    assert.ok(createdAct);
    assert.equal(createdAct.phase, "working");
    assert.equal(createdAct.active, true);
    assert.equal(createdAct.headline, "Drafting initial mockup…");
    assert.equal(createdAct.detail, "Billing V2");
    assert.equal(createdAct.ide, "claude-code");
    assert.equal(createdAct.recentSteps?.at(-1)?.summary, "Created draft stub");
    // Hidden from other concrete host IDE
    assert.equal(tracker.getActivity(stubEntry.id, "antigravity"), null);

    // 2. Stub -> real transition via recordAssetChanged updates step & detail
    const realEntry: MockupEntry = { ...stubEntry, is_stub: false };
    assert.equal(tracker.recordAssetChanged(realEntry, 12_000), true);
    const transitionedAct = tracker.getActivity(stubEntry.id, "claude-code");
    assert.ok(transitionedAct);
    assert.equal(transitionedAct.headline, "Updated mockup preview");
    assert.equal(transitionedAct.detail, "Mockup draft ready");
    assert.equal(transitionedAct.recentSteps?.at(-1)?.summary, "Updated mockup preview");

    // 3. recordStubDetected seeds calm working state on cold start
    const nativeStub: MockupEntry = { ...makeEntry("native-draft"), is_stub: true };
    assert.equal(tracker.recordStubDetected(nativeStub, 20_000), true);
    const detectedAct = tracker.getActivity(nativeStub.id);
    assert.ok(detectedAct);
    assert.equal(detectedAct.phase, "working");
    assert.equal(detectedAct.active, true);
    assert.equal(detectedAct.headline, "Drafting initial mockup…");

    // 4. recordStubDetected does NOT clobber richer active telemetry
    const richStub: MockupEntry = { ...makeEntry("rich-draft"), is_stub: true };
    tracker.ingestEvents(
      [
        makeEvent({
          ide: "antigravity",
          sessionId: "sess-rich-1",
          agentId: "ux-designer",
          toolName: "write_to_file",
          summary: "Streaming header layout",
          payload: { toolInput: { TargetFile: richStub.file_path } },
        }),
      ],
      [richStub],
      30_000,
    );
    assert.equal(tracker.recordStubDetected(richStub, 30_500), false);
    const richAct = tracker.getActivity(richStub.id, "antigravity");
    assert.ok(richAct);
    assert.equal(richAct.headline, "Streaming header layout");
  });

  it("S1-188: extracts activeTool, thinkingPreview, stepProgress, orthogonal dispatcher state, and preserves on cached polls", () => {
    const tracker = new MockupActivityTracker();
    const entry = makeEntry("hud-live");

    // 1. Dispatcher watching state does not clobber idle/designer headline
    const dispWatchIds = tracker.recordDispatcherState([entry], {
      state: "watching",
      agentId: "mockup-dispatcher",
      agentLabel: "Mockup Dispatcher",
      watchId: "mw_test1",
      ide: "antigravity",
      updatedAtMs: 1_000,
      headline: "Watching for feedback",
    });
    assert.deepEqual(dispWatchIds, [entry.id]);
    // Unchanged state does not re-emit
    assert.deepEqual(
      tracker.recordDispatcherState([entry], {
        state: "watching",
        agentId: "mockup-dispatcher",
        agentLabel: "Mockup Dispatcher",
        watchId: "mw_test1",
        ide: "antigravity",
        updatedAtMs: 1_500,
        headline: "Watching for feedback",
      }),
      [],
    );

    const watchAct = tracker.getActivity(entry.id, "antigravity");
    assert.ok(watchAct);
    assert.equal(watchAct.phase, "idle");
    assert.equal(watchAct.dispatcher?.state, "watching");
    assert.equal(watchAct.dispatcher?.headline, "Watching for feedback");
    // IDE filter hides cross-IDE dispatcher state
    const otherIdeWatch = tracker.getActivity(entry.id, "claude-code");
    assert.equal(otherIdeWatch, null);

    // 2. Dispatching state -> cleared automatically when designer resumes working/thinking
    tracker.recordDispatcherState([entry], {
      state: "dispatching",
      agentId: "mockup-dispatcher",
      agentLabel: "Mockup Dispatcher",
      watchId: "mw_test1",
      ide: "antigravity",
      updatedAtMs: 2_000,
      headline: "Dispatching @ux-designer",
    });

    const longThought = "Analyzing mobile cover layout spacing ".repeat(10);
    tracker.ingestEvents(
      [
        makeEvent({
          id: "ev-think-hud",
          ide: "antigravity",
          sessionId: "sess-hud",
          agentId: "ux-designer",
          kind: "thinking_start",
          summary: longThought,
          payload: { toolInput: { TargetFile: entry.file_path } },
        }),
        makeEvent({
          id: "ev-tool-hud",
          ide: "antigravity",
          sessionId: "sess-hud",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "write_file",
          payload: { toolInput: { TargetFile: entry.file_path } },
        }),
        makeEvent({
          id: "ev-steps-hud",
          ide: "antigravity",
          sessionId: "sess-hud",
          agentId: "ux-designer",
          kind: "tool_start",
          toolName: "update_steps",
          payload: {
            args: {
              steps: [
                { title: "Audit viewport contrast", status: "done" },
                { title: "Refine Fold 7 Open grid", status: "in_progress" },
                { title: "Publish & ask review", status: "pending" },
              ],
            },
          },
        }),
      ],
      [entry],
      3_000,
    );

    const liveAct = tracker.getActivity(entry.id, "antigravity");
    assert.ok(liveAct);
    assert.equal(liveAct.dispatcher, undefined, "dispatching cleared on designer activity");
    assert.equal(liveAct.activeTool, "update_steps");
    assert.ok(liveAct.thinkingPreview && liveAct.thinkingPreview.length <= 200);
    assert.equal(liveAct.stepProgress?.done, 1);
    assert.equal(liveAct.stepProgress?.total, 3);
    assert.equal(liveAct.stepProgress?.activeLabel, "Refine Fold 7 Open grid");
    assert.equal(liveAct.currentStep, "Refine Fold 7 Open grid");

    // 3. Cached snapshot poll with older nodeLastMs must NOT wipe thinkingPreview or stepProgress
    const staleSnap: RichSessionSnapshot = {
      sessionId: "sess-hud",
      session_id: "sess-hud",
      ide: "antigravity",
      updatedAt: new Date(2_500).toISOString(),
      server_time: new Date(2_500).toISOString(),
      status: "WORKING",
      waiting_on: null,
      is_waiting: false,
      is_completed: false,
      is_multi_agent: false,
      agents: [
        {
          id: "ux-designer",
          label: "UX Designer",
          ide: "antigravity",
          status: "WORKING",
          state: "working",
          nodeType: "agent",
          isRoot: false,
          role: "ux",
          color: "#a855f7",
          action: "Editing",
          activeTool: "edit_file",
          lastEventAt: new Date(2_500).toISOString(),
          steps: 1,
          ageSec: 1,
          recentActions: [],
          toolCalls: 1,
          messagesSent: 0,
          messagesReceived: 0,
        },
      ],
      edges: [],
      events: [],
      activity: [],
      edge_counts: {},
      counters: {
        totalEvents: 1,
        toolCalls: 1,
        messages: 0,
        boardMutations: 0,
        activeAgents: 1,
        completedAgents: 0,
      },
    };
    tracker.reconcileFromSnapshots([entry], [staleSnap], 3_500);
    const afterPoll = tracker.getActivity(entry.id, "antigravity");
    assert.ok(afterPoll);
    assert.ok(afterPoll.thinkingPreview, "thinkingPreview preserved on stale poll");
    assert.equal(afterPoll.stepProgress?.total, 3, "stepProgress preserved on stale poll");
  });

  it("23. S1-188 P2: bounds dispatcherByMockup (<=100), expires stale watching/dispatching, and derives slug from parent dir", () => {
    const tracker = new MockupActivityTracker();
    const nowMs = Date.now();

    // 1. Orphaned dispatcher state for .../mockup.html derives slug from parent dir, never "mockup.html"
    const v1Entry = makeEntry("v1-card");
    tracker.recordDispatcherState([v1Entry], {
      state: "watching",
      agentId: "mockup-dispatcher",
      agentLabel: "Mockup Dispatcher",
      watchId: "mw_1",
      updatedAtMs: nowMs,
      headline: "Watching",
    });
    // Clear tracked record to simulate orphaned dispatcher entry
    const trackerAny = tracker as unknown as { records: Map<string, unknown> };
    trackerAny.records.clear();
    const orphanAct = tracker.getActivity(v1Entry.id);
    assert.ok(orphanAct);
    assert.equal(orphanAct.slug, "v1-card");
    assert.notEqual(orphanAct.slug, "mockup.html");

    // 2. Stale TTL expiry drops old dispatcher entry on checkStale(nowMs) / subsequent prune
    const staleEntry = makeEntry("stale-disp");
    tracker.recordDispatcherState([staleEntry], {
      state: "dispatching",
      agentId: "mockup-dispatcher",
      agentLabel: "Mockup Dispatcher",
      watchId: "mw_stale",
      updatedAtMs: nowMs - DISPATCHER_STALE_TTL_MS - 1_000,
      headline: "Stale dispatch",
    });
    tracker.checkStale(nowMs);
    assert.equal(tracker.getActivity(staleEntry.id)?.dispatcher, undefined);

    // 3. Bounding <= MAX_DISPATCHER_ENTRIES (100)
    for (let i = 0; i < MAX_DISPATCHER_ENTRIES + 15; i++) {
      const e = makeEntry(`bound-${i}`);
      tracker.recordDispatcherState([e], {
        state: "watching",
        agentId: "mockup-dispatcher",
        agentLabel: "Mockup Dispatcher",
        watchId: `mw_${i}`,
        updatedAtMs: nowMs + i,
        headline: "Watching",
      });
    }
    const dispMap = (tracker as unknown as { dispatcherByMockup: Map<string, unknown> }).dispatcherByMockup;
    assert.ok(dispMap.size <= MAX_DISPATCHER_ENTRIES, `expected <= ${MAX_DISPATCHER_ENTRIES}, got ${dispMap.size}`);
  });
});
