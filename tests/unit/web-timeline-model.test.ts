import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentEdgeSnapshot,
  AgentNodeSnapshot,
  NormalizedEvent,
  NormalizedEventKind,
  SessionCounters,
  SessionEventWindow,
  SessionSnapshot,
  SessionUsageSummary,
} from "../../web/src/types.js";

type TimelineAxisMode = "index" | "wall";
type TimelinePinKind = "error" | "prompt" | "handoff" | "board";
type TimelineKindFilter = "all" | "error" | "prompt" | "handoff" | "tools";
type TimelineSpanStatus = "THINKING" | "WORKING" | "WAITING" | "BLOCKED" | "DONE" | "IDLE";

interface TimelineStateSpan {
  agentId: string;
  status: TimelineSpanStatus;
  startIdx: number;
  endIdx: number;
  startNorm: number;
  endNorm: number;
  summary: string;
  startEpoch: number;
  endEpoch: number;
}

interface TimelinePin {
  eventId: string;
  index: number;
  agentId: string;
  pinType: TimelinePinKind;
  posNorm: number;
  epoch: number;
  summary: string;
}

interface TimelineAgentLane {
  agentId: string;
  label: string;
  roleKey: string;
  roleLabel: string;
  parentAgentId?: string;
  depth: number;
  colorIndex: number;
  firstIdx: number;
  lastIdx: number;
  spans: TimelineStateSpan[];
  pins: TimelinePin[];
}

interface TimelineRoleGroupRow {
  isRoleGroup: true;
  isRoleMember?: false;
  roleKey: string;
  roleLabel: string;
  memberAgentIds: string[];
  memberCount: number;
  expanded: boolean;
  depth: number;
  lane: TimelineAgentLane;
}

interface TimelineRoleMemberRow {
  isRoleGroup?: false;
  isRoleMember: true;
  parentRoleKey: string;
  depth: 1;
  lane: TimelineAgentLane;
}

type TimelineDisplayRow = TimelineRoleGroupRow | TimelineRoleMemberRow;

interface TimelineGroupedView {
  rows: TimelineDisplayRow[];
  arcs: TimelineHandoffArc[];
}

interface TimelineHandoffArc {
  eventId: string;
  index: number;
  fromAgentId: string;
  toAgentId: string;
  fromLaneIdx: number;
  toLaneIdx: number;
  posNorm: number;
  kind: "subagent_spawn" | "subagent_done";
}

interface TimelineBreakDivider {
  afterIdx: number;
  rawSeconds: number;
  label: string;
  posNorm: number;
}

interface TimelineDensityBucket {
  posNorm: number;
  widthNorm: number;
  count: number;
  hasThinking: boolean;
  hasTool: boolean;
}

interface TimelineProjection {
  axis: TimelineAxisMode;
  compressGaps: boolean;
  normByIndex: Float64Array;
  breaks: TimelineBreakDivider[];
  totalSpan: number;
  firstEpoch: number;
  lastEpoch: number;
}

interface TimelineModel {
  eventCount: number;
  projection: TimelineProjection;
  lanes: TimelineAgentLane[];
  pins: TimelinePin[];
  errorIndices: number[];
  promptIndices: number[];
  handoffIndices: number[];
  boardIndices: number[];
  densityBuckets: TimelineDensityBucket[];
  arcs: TimelineHandoffArc[];
  indexByEventId: Map<string, number>;
}

interface CursorAnchorMeta {
  id: string;
  epoch: number;
  agentId: string;
  kind: NormalizedEventKind;
  baseToolCallId?: string;
}

interface TimelineCursorState {
  sessionId: string;
  liveTail: boolean;
  cursorIndex: number;
  anchor: CursorAnchorMeta | null;
  newEventsCount: number;
  newErrorEventIds: string[];
  newLiveErrorEventId: string | null;
  evicted: boolean;
  evictedNotice: string | null;
  lastKnownTailId: string | null;
}

interface TimelineModelModule {
  DENSITY_BUCKET_COUNT: number;
  buildTimelineProjection(
    events: ReadonlyArray<NormalizedEvent>,
    axis?: TimelineAxisMode,
    compressGaps?: boolean
  ): TimelineProjection;
  indexFromNormalizedPos(projection: TimelineProjection, frac: number): number;
  buildTimelineModel(
    events: ReadonlyArray<NormalizedEvent>,
    options?: {
      axis?: TimelineAxisMode;
      compressGaps?: boolean;
      agents?: ReadonlyArray<AgentNodeSnapshot>;
      rootAgentId?: string;
    }
  ): TimelineModel;
  buildRoleGroupedLanes(
    lanes: ReadonlyArray<TimelineAgentLane>,
    arcs: ReadonlyArray<TimelineHandoffArc>,
    expandedRoleKeys?: ReadonlySet<string>
  ): TimelineGroupedView;
  createTimelineModelMemoizer(): {
    get(
      events: ReadonlyArray<NormalizedEvent>,
      options?: {
        axis?: TimelineAxisMode;
        compressGaps?: boolean;
        agents?: ReadonlyArray<AgentNodeSnapshot>;
        rootAgentId?: string;
      }
    ): TimelineModel;
    clear(): void;
  };
  computeNextPlayDelayMs(
    curEpoch: number,
    nextEpoch: number,
    speed: 1 | 2 | 4
  ): number;
  computeTimelineFilterMatches(
    events: ReadonlyArray<NormalizedEvent>,
    kindFilter: TimelineKindFilter,
    searchQuery: string,
    agentLabels?: Map<string, string>
  ): { active: boolean; matchedSet: Set<number>; orderedMatches: number[] };
  jumpToTimelineTarget(
    model: TimelineModel,
    currentIndex: number,
    target: "error" | "prompt" | "handoff" | "board" | "match",
    direction: "prev" | "next",
    filterMatches?: ReadonlyArray<number>,
    wrap?: boolean
  ): number;
  extractCursorAnchorMeta(ev: NormalizedEvent): CursorAnchorMeta;
  createInitialCursorState(
    sessionId?: string,
    events?: ReadonlyArray<NormalizedEvent>
  ): TimelineCursorState;
  reconcileCursorOnEventsUpdate(input: {
    prev: TimelineCursorState;
    sessionId: string;
    events: ReadonlyArray<NormalizedEvent>;
    indexByEventId?: Map<string, number>;
    eventWindow?: SessionEventWindow;
  }): TimelineCursorState;
}

interface ReconstructedSnapshot {
  agents: AgentNodeSnapshot[];
  edges: AgentEdgeSnapshot[];
  counters: SessionCounters;
  usage: SessionUsageSummary;
  activeEvent: NormalizedEvent | null;
}

interface SnapshotModule {
  normalizeServerSnapshot(raw: unknown): SessionSnapshot;
  buildSnapshot(
    events: NormalizedEvent[],
    cursorIndex: number,
    baseSnapshot?: SessionSnapshot | null
  ): ReconstructedSnapshot;
  createSnapshotMemoizer(options?: {
    checkpointStride?: number;
    maxCachedResults?: number;
  }): {
    resolve(
      events: NormalizedEvent[],
      cursorIndex: number,
      baseSnapshot?: SessionSnapshot | null
    ): ReconstructedSnapshot;
    clear(): void;
  };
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
const timelineModelMod = loadTranspiledTsModule<TimelineModelModule>(
  "web/src/state/timelineModel.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier}`);
  }
);
const snapshotMod = loadTranspiledTsModule<SnapshotModule>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier}`);
  }
);

function makeEvent(
  overrides: Partial<NormalizedEvent> & { id: string; agentId: string }
): NormalizedEvent {
  return {
    ts: "2026-12-15T04:00:00.000Z",
    epoch: 1797307200,
    ide: "antigravity",
    sessionId: "sess-timeline-1",
    kind: "tool_start",
    summary: "tool",
    ...overrides,
  };
}

function make2000EventFixture(): {
  events: NormalizedEvent[];
  expectedErrors: number;
  expectedPrompts: number;
  expectedHandoffs: number;
  expectedBoards: number;
} {
  const baseEpoch = 1797307200;
  const events: NormalizedEvent[] = [];
  let expectedErrors = 0;
  let expectedPrompts = 0;
  let expectedHandoffs = 0;
  let expectedBoards = 0;
  let curEpoch = baseEpoch;

  for (let i = 0; i < 2000; i++) {
    // Include periodic >15s idle breaks and tight 0.5s bursts
    curEpoch += i % 250 === 0 && i > 0 ? 42 : 0.5;
    const agentId =
      i % 5 === 0
        ? "root"
        : i % 5 === 1 || i % 5 === 2
          ? "frontend-engineer"
          : "backend-engineer";

    if (i === 0) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId: "root",
          kind: "user_input",
          epoch: curEpoch,
          summary: "Build timeline engine",
        })
      );
      expectedPrompts += 1;
      continue;
    }

    if (i === 4 || i === 100 || i === 500 || i === 1200) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId: "root",
          targetAgentId: i % 8 === 0 ? "backend-engineer" : "frontend-engineer",
          kind: "subagent_spawn",
          toolCallId: `spawn-${i}`,
          epoch: curEpoch,
          summary: `Dispatch agent at ${i}`,
        })
      );
      expectedHandoffs += 1;
      continue;
    }

    if (i % 80 === 7) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId,
          kind: "tool_end",
          toolName: "run_command",
          epoch: curEpoch,
          summary: `Command failed at ${i}`,
          payload: { isError: true, error: "exit code 1" },
        })
      );
      expectedErrors += 1;
    } else if (i % 140 === 11) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId: "root",
          kind: "user_input",
          epoch: curEpoch,
          summary: `Follow-up prompt ${i}`,
        })
      );
      expectedPrompts += 1;
    } else if (i % 180 === 13) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId: "root",
          kind: "board_mutation",
          toolName: "board",
          epoch: curEpoch,
          summary: `Board update ${i}`,
        })
      );
      expectedBoards += 1;
    } else if (i % 200 === 19) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId,
          kind: "subagent_done",
          epoch: curEpoch,
          summary: `Subagent done ${i}`,
        })
      );
      expectedHandoffs += 1;
    } else if (i % 3 === 0) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId,
          kind: "thinking_start",
          epoch: curEpoch,
          summary: `Thinking step ${i}`,
        })
      );
    } else if (i % 3 === 1) {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId,
          kind: "tool_start",
          toolName: "read_file",
          toolCallId: `tc-${i}`,
          epoch: curEpoch,
          summary: `Read file ${i}`,
        })
      );
    } else {
      events.push(
        makeEvent({
          id: `ev-${i}`,
          agentId,
          kind: "tool_end",
          toolName: "read_file",
          toolCallId: `tc-${i - 1}`,
          epoch: curEpoch,
          summary: `Done: read_file ${i}`,
          payload: { routineEnd: true },
        })
      );
    }
  }

  return {
    events,
    expectedErrors,
    expectedPrompts,
    expectedHandoffs,
    expectedBoards,
  };
}

function bruteForceNearestIndex(norm: Float64Array, frac: number): number {
  if (norm.length === 0) return -1;
  if (norm.length === 1) return 0;
  const clamped = Math.max(0, Math.min(1, frac));
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < norm.length; i++) {
    const d = Math.abs(norm[i]! - clamped);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

describe("timelineModel.ts pure engine", () => {
  it("handles 0-event and 1-event edge cases without NaN", () => {
    const empty = timelineModelMod.buildTimelineModel([]);
    assert.equal(empty.eventCount, 0);
    assert.equal(empty.lanes.length, 0);
    assert.equal(empty.pins.length, 0);
    assert.equal(empty.projection.normByIndex.length, 0);
    assert.equal(timelineModelMod.indexFromNormalizedPos(empty.projection, 0.5), -1);

    const singleEv = makeEvent({ id: "only-1", agentId: "root", kind: "session_start" });
    const single = timelineModelMod.buildTimelineModel([singleEv]);
    assert.equal(single.eventCount, 1);
    assert.equal(single.projection.normByIndex.length, 1);
    assert.equal(single.projection.normByIndex[0], 1);
    assert.equal(timelineModelMod.indexFromNormalizedPos(single.projection, 0.1), 0);
    assert.equal(timelineModelMod.indexFromNormalizedPos(single.projection, 1), 0);
    assert.equal(single.lanes.length, 1);
    assert.equal(single.lanes[0]?.agentId, "root");
  });

  it("retains 100% of priority pins and coalesces routine events into <=160 density buckets at N=2000", () => {
    const fixture = make2000EventFixture();
    const model = timelineModelMod.buildTimelineModel(fixture.events, {
      axis: "wall",
      compressGaps: true,
    });

    const totalPriority =
      fixture.expectedErrors +
      fixture.expectedPrompts +
      fixture.expectedHandoffs +
      fixture.expectedBoards;

    assert.equal(model.eventCount, 2000);
    assert.equal(model.pins.length, totalPriority);
    assert.equal(model.errorIndices.length, fixture.expectedErrors);
    assert.equal(model.promptIndices.length, fixture.expectedPrompts);
    assert.equal(model.handoffIndices.length, fixture.expectedHandoffs);
    assert.equal(model.boardIndices.length, fixture.expectedBoards);

    // Ensure pins are strictly sorted by index and zero-dropped
    for (let i = 1; i < model.pins.length; i++) {
      assert.ok(model.pins[i]!.index > model.pins[i - 1]!.index);
    }

    assert.ok(model.densityBuckets.length > 0);
    assert.ok(model.densityBuckets.length <= timelineModelMod.DENSITY_BUCKET_COUNT);
    const bucketedRoutineCount = model.densityBuckets.reduce((sum, b) => sum + b.count, 0);
    assert.equal(bucketedRoutineCount, 2000 - totalPriority);
  });

  it("builds ordered collapsible lanes, non-sticky state spans, break-splits, and handoff arcs", () => {
    const base = 1797307200;
    const events: NormalizedEvent[] = [
      makeEvent({ id: "e0", agentId: "root", kind: "user_input", epoch: base, summary: "Start" }),
      makeEvent({
        id: "e1",
        agentId: "root",
        targetAgentId: "frontend-engineer",
        kind: "subagent_spawn",
        toolCallId: "call-fe",
        epoch: base + 1,
        summary: "Spawn frontend",
      }),
      makeEvent({
        id: "e2",
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "thinking_start",
        epoch: base + 2,
        summary: "Plan UI",
      }),
      makeEvent({
        id: "e3",
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "tool_end",
        toolName: "run_command",
        epoch: base + 3,
        summary: "Typecheck failed",
        payload: { isError: true },
      }),
      makeEvent({
        id: "e4",
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "tool_start",
        toolName: "edit_file",
        epoch: base + 4,
        summary: "Fix error",
      }),
      // >15s idle break before next thinking event
      makeEvent({
        id: "e5",
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "thinking_start",
        epoch: base + 35,
        summary: "Verify fix",
      }),
      makeEvent({
        id: "e6",
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "thinking_start",
        epoch: base + 36,
        summary: "Still verifying",
      }),
      makeEvent({
        id: "e7",
        agentId: "frontend-engineer",
        parentAgentId: "root",
        kind: "subagent_done",
        epoch: base + 37,
        summary: "Completed",
      }),
    ];

    const model = timelineModelMod.buildTimelineModel(events, {
      axis: "wall",
      compressGaps: true,
    });

    assert.equal(model.lanes.length, 2);
    assert.equal(model.lanes[0]?.agentId, "root");
    assert.equal(model.lanes[0]?.colorIndex, 0);
    assert.equal(model.lanes[0]?.depth, 0);
    assert.equal(model.lanes[1]?.agentId, "frontend-engineer");
    assert.equal(model.lanes[1]?.parentAgentId, "root");
    assert.equal(model.lanes[1]?.depth, 1);
    assert.equal(model.lanes[1]?.colorIndex, 1);

    // Non-sticky BLOCKED at e3 recovers to WORKING at e4, then THINKING at e5..e6 (merged), then DONE at e7
    const feSpans = model.lanes[1]!.spans;
    assert.deepEqual(
      feSpans.map((s) => s.status),
      ["THINKING", "BLOCKED", "WORKING", "THINKING", "DONE"]
    );
    const mergedAfterBreak = feSpans[3]!;
    assert.equal(mergedAfterBreak.startIdx, 5);
    assert.equal(mergedAfterBreak.endIdx, 6);

    assert.equal(model.arcs.length, 1);
    assert.deepEqual(model.arcs[0], {
      eventId: "e1",
      index: 1,
      fromAgentId: "root",
      toAgentId: "frontend-engineer",
      fromLaneIdx: 0,
      toLaneIdx: 1,
      posNorm: model.projection.normByIndex[1],
      kind: "subagent_spawn",
    });

    // Break divider created for >15s jump between e4 and e5
    assert.equal(model.projection.breaks.length, 1);
    assert.equal(model.projection.breaks[0]?.afterIdx, 4);
    assert.equal(model.projection.breaks[0]?.label, "|| 31s");
  });

  it("normalizes lane roleKey/roleLabel and groups multi-instance lanes via buildRoleGroupedLanes (S1-149)", () => {
    const base = 1797308000;
    const agents: AgentNodeSnapshot[] = [
      {
        id: "root",
        label: "Coordinator",
        ide: "antigravity",
        status: "WORKING",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "frontend-engineer-1",
        label: "Frontend Engineer #1",
        parentAgentId: "root",
        ide: "antigravity",
        status: "WORKING",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "frontend-engineer_2",
        label: "Frontend Engineer #2",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "ag-opaque-deadbeef",
        label: "Frontend Engineer #3",
        role: "frontend-engineer",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "qa-validator#1",
        label: "QA Validator",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "sub-root-1",
        label: "Root Helper",
        role: "root",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      },
    ];

    const events: NormalizedEvent[] = [
      makeEvent({ id: "g0", agentId: "root", kind: "user_input", epoch: base, summary: "Kickoff" }),
      makeEvent({
        id: "g1",
        agentId: "root",
        targetAgentId: "frontend-engineer-1",
        kind: "subagent_spawn",
        epoch: base + 1,
        summary: "Spawn FE 1",
      }),
      makeEvent({
        id: "g2",
        agentId: "frontend-engineer-1",
        parentAgentId: "root",
        kind: "tool_start",
        toolName: "edit_file",
        epoch: base + 2,
        summary: "Edit styles",
      }),
      makeEvent({
        id: "g3",
        agentId: "root",
        targetAgentId: "frontend-engineer_2",
        kind: "subagent_spawn",
        epoch: base + 3,
        summary: "Spawn FE 2",
      }),
      makeEvent({
        id: "g4",
        agentId: "frontend-engineer_2",
        parentAgentId: "root",
        kind: "tool_end",
        toolName: "run_command",
        epoch: base + 4,
        summary: "Build failed",
        payload: { isError: true },
      }),
      makeEvent({
        id: "g5",
        agentId: "frontend-engineer-1",
        targetAgentId: "ag-opaque-deadbeef",
        kind: "subagent_spawn",
        epoch: base + 5,
        summary: "Intra-role handoff to FE 3",
      }),
      makeEvent({
        id: "g6",
        agentId: "root",
        targetAgentId: "qa-validator#1",
        kind: "subagent_spawn",
        epoch: base + 6,
        summary: "Spawn QA",
      }),
      makeEvent({
        id: "g7",
        agentId: "root",
        targetAgentId: "sub-root-1",
        kind: "subagent_spawn",
        epoch: base + 7,
        summary: "Spawn sub-root helper",
      }),
    ];

    const model = timelineModelMod.buildTimelineModel(events, {
      axis: "index",
      compressGaps: false,
      agents,
      rootAgentId: "root",
    });

    assert.equal(model.lanes.length, 6);
    assert.equal(model.lanes[0]?.roleKey, "root");
    assert.equal(model.lanes[1]?.roleKey, "frontend-engineer");
    assert.equal(model.lanes[1]?.roleLabel, "Frontend Engineer");
    assert.equal(model.lanes[2]?.roleKey, "frontend-engineer");
    assert.equal(model.lanes[3]?.roleKey, "frontend-engineer");
    assert.equal(model.lanes[4]?.roleKey, "qa-validator");
    assert.equal(model.lanes[4]?.roleLabel, "QA Validator");
    // Root keeps dedicated "root" key separate from any subagent
    assert.notEqual(model.lanes[5]?.roleKey, "root");

    // Collapsed view: 4 rows (root, frontend-engineer x3, qa-validator x1, sub:root x1)
    const collapsed = timelineModelMod.buildRoleGroupedLanes(model.lanes, model.arcs);
    assert.equal(collapsed.rows.length, 4);

    const feGroup = collapsed.rows[1]!;
    assert.equal(feGroup.isRoleGroup, true);
    if (feGroup.isRoleGroup) {
      assert.equal(feGroup.roleKey, "frontend-engineer");
      assert.equal(feGroup.memberCount, 3);
      assert.deepEqual(feGroup.memberAgentIds, [
        "frontend-engineer-1",
        "frontend-engineer_2",
        "ag-opaque-deadbeef",
      ]);
      assert.equal(feGroup.expanded, false);
      assert.equal(feGroup.lane.colorIndex, model.lanes[1]!.colorIndex);
      // 100% non-drop pins retained across all 3 members (g4 error + g5 intra-role spawn)
      assert.deepEqual(
        feGroup.lane.pins.map((p) => p.eventId),
        ["g4", "g5"]
      );
      assert.ok(feGroup.lane.spans.length >= 4);
    }

    // Intra-role self-arc g5 (FE1 -> FE3) is omitted when collapsed; cross-row arcs remap cleanly
    assert.equal(
      collapsed.arcs.some((a) => a.eventId === "g5"),
      false,
      "omits degenerate collapsed intra-role self-arc"
    );
    assert.deepEqual(
      collapsed.arcs.map((a) => ({ id: a.eventId, from: a.fromLaneIdx, to: a.toLaneIdx })),
      [
        { id: "g1", from: 0, to: 1 },
        { id: "g3", from: 0, to: 1 },
        { id: "g6", from: 0, to: 2 },
        { id: "g7", from: 0, to: 3 },
      ]
    );

    // Expanded view for frontend-engineer + qa-validator (singleton should NOT emit child row!)
    const expanded = timelineModelMod.buildRoleGroupedLanes(
      model.lanes,
      model.arcs,
      new Set(["frontend-engineer", "qa-validator"])
    );
    // Rows: 0:root, 1:FE group, 2:FE1, 3:FE2, 4:FE3, 5:QA singleton, 6:sub-root singleton
    assert.equal(expanded.rows.length, 7);
    assert.equal(expanded.rows[1]?.isRoleGroup, true);
    if (expanded.rows[1]?.isRoleGroup) {
      assert.equal(expanded.rows[1].expanded, true);
    }
    assert.equal(expanded.rows[2]?.isRoleMember, true);
    assert.equal(expanded.rows[3]?.isRoleMember, true);
    assert.equal(expanded.rows[4]?.isRoleMember, true);
    if (expanded.rows[2]?.isRoleMember) {
      assert.equal(expanded.rows[2].parentRoleKey, "frontend-engineer");
      assert.equal(expanded.rows[2].depth, 1);
      assert.equal(expanded.rows[2].lane.agentId, "frontend-engineer-1");
    }
    assert.equal(expanded.rows[5]?.isRoleGroup, true);
    if (expanded.rows[5]?.isRoleGroup) {
      assert.equal(expanded.rows[5].memberCount, 1);
      assert.equal(expanded.rows[5].expanded, false);
    }

    // Arcs remap to exact member row indices and intra-role arc g5 (FE1@2 -> FE3@4) reappears!
    assert.deepEqual(
      expanded.arcs.map((a) => ({ id: a.eventId, from: a.fromLaneIdx, to: a.toLaneIdx })),
      [
        { id: "g1", from: 0, to: 2 },
        { id: "g3", from: 0, to: 3 },
        { id: "g5", from: 2, to: 4 },
        { id: "g6", from: 0, to: 5 },
        { id: "g7", from: 0, to: 6 },
      ]
    );
  });

  it("does not collapse IDE-prefixed opaque IDs (ag-a1b2c3d4, cc-12345) into bare 'ag' or 'cc' (S1-149)", () => {
    const base = 1797308500;
    const agents: AgentNodeSnapshot[] = [
      {
        id: "root",
        label: "Coordinator",
        ide: "antigravity",
        status: "WORKING",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "ag-a1b2c3d4",
        label: "Frontend Engineer",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "ag-99887766",
        label: "Frontend Engineer #2",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "cc-12345",
        label: "Backend Engineer",
        parentAgentId: "root",
        ide: "claude-code",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "cc-67890",
        label: "cc-67890",
        parentAgentId: "root",
        ide: "claude-code",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
    ];

    const events: NormalizedEvent[] = [
      makeEvent({ id: "op0", agentId: "root", kind: "user_input", epoch: base }),
      makeEvent({ id: "op1", agentId: "ag-a1b2c3d4", parentAgentId: "root", kind: "tool_start", epoch: base + 1 }),
      makeEvent({ id: "op2", agentId: "ag-99887766", parentAgentId: "root", kind: "tool_start", epoch: base + 2 }),
      makeEvent({ id: "op3", agentId: "cc-12345", parentAgentId: "root", kind: "tool_start", epoch: base + 3 }),
      makeEvent({ id: "op4", agentId: "cc-67890", parentAgentId: "root", kind: "tool_start", epoch: base + 4 }),
      makeEvent({ id: "op5", agentId: "ag-deadbeef", parentAgentId: "root", kind: "tool_start", epoch: base + 5 }),
    ];

    const model = timelineModelMod.buildTimelineModel(events, {
      axis: "index",
      compressGaps: false,
      agents,
      rootAgentId: "root",
    });

    const byId = new Map(model.lanes.map((l) => [l.agentId, l]));
    assert.equal(byId.get("ag-a1b2c3d4")?.roleKey, "frontend-engineer");
    assert.equal(byId.get("ag-99887766")?.roleKey, "frontend-engineer");
    assert.equal(byId.get("cc-12345")?.roleKey, "backend-engineer");
    assert.notEqual(byId.get("ag-a1b2c3d4")?.roleKey, "ag");
    assert.notEqual(byId.get("cc-12345")?.roleKey, "cc");
    // Unlabeled opaque IDs retain distinct fallback roleKeys rather than collapsing into "ag" / "cc"
    assert.equal(byId.get("cc-67890")?.roleKey, "cc-67890");
    assert.equal(byId.get("ag-deadbeef")?.roleKey, "ag-deadbeef");

    const grouped = timelineModelMod.buildRoleGroupedLanes(model.lanes, model.arcs);
    // Rows: root, frontend-engineer (x2), backend-engineer (x1), cc-67890 (x1), ag-deadbeef (x1)
    assert.equal(grouped.rows.length, 5);
    const feGroup = grouped.rows.find((r) => r.isRoleGroup && r.roleKey === "frontend-engineer");
    assert.ok(feGroup && feGroup.isRoleGroup);
    assert.equal(feGroup.memberCount, 2);
  });

  it("matches O(log N) indexFromNormalizedPos with brute-force across index, compressed wall, and linear wall", () => {
    const { events } = make2000EventFixture();
    const modes: Array<{ axis: "index" | "wall"; compressGaps: boolean }> = [
      { axis: "index", compressGaps: false },
      { axis: "wall", compressGaps: true },
      { axis: "wall", compressGaps: false },
    ];

    for (const mode of modes) {
      const proj = timelineModelMod.buildTimelineProjection(
        events,
        mode.axis,
        mode.compressGaps
      );
      if (mode.axis === "wall" && mode.compressGaps) {
        assert.ok(proj.breaks.length >= 7);
      } else {
        assert.equal(proj.breaks.length, 0);
      }

      // Monotonicity check
      for (let i = 1; i < proj.normByIndex.length; i++) {
        assert.ok(proj.normByIndex[i]! >= proj.normByIndex[i - 1]!);
      }

      for (let step = 0; step <= 50; step++) {
        const frac = step / 50;
        const fast = timelineModelMod.indexFromNormalizedPos(proj, frac);
        const brute = bruteForceNearestIndex(proj.normByIndex, frac);
        assert.equal(
          fast,
          brute,
          `Mismatch at frac=${frac} for ${mode.axis}/compress=${mode.compressGaps}`
        );
      }
    }

    // Out-of-order / identical epochs stay monotonic in wall projection
    const sameEpochEvents = [
      makeEvent({ id: "s0", agentId: "root", epoch: 1000 }),
      makeEvent({ id: "s1", agentId: "root", epoch: 1000 }),
      makeEvent({ id: "s2", agentId: "root", epoch: 995 }),
    ];
    const monoProj = timelineModelMod.buildTimelineProjection(sameEpochEvents, "wall", true);
    assert.ok(monoProj.normByIndex[0]! < monoProj.normByIndex[1]!);
    assert.ok(monoProj.normByIndex[1]! < monoProj.normByIndex[2]!);
    assert.equal(monoProj.normByIndex[2], 1);
  });

  it("caps playback delay at <=360ms across >15s gaps and scales by 1x/2x/4x", () => {
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 101, 1), 240);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 103, 1), 450);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 110, 1), 820);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 120, 1), 360);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 4000, 1), 360);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 4000, 2), 180);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, 4000, 4), 110);
  });

  it("computes kind/search filter matches and Prev/Next jump targets", () => {
    const events = [
      makeEvent({ id: "m0", agentId: "root", kind: "user_input", summary: "Fix login CSS" }),
      makeEvent({ id: "m1", agentId: "root", kind: "tool_start", toolName: "read_file", summary: "Read auth.ts" }),
      makeEvent({
        id: "m2",
        agentId: "fe",
        kind: "tool_end",
        toolName: "run_command",
        summary: "Build failed",
        payload: { isError: true, body: "Missing CSS token" },
      }),
      makeEvent({ id: "m3", agentId: "root", kind: "subagent_spawn", targetAgentId: "fe", summary: "Spawn fe" }),
      makeEvent({ id: "m4", agentId: "fe", kind: "tool_end", summary: "Second error", payload: { denied: true } }),
    ];
    const model = timelineModelMod.buildTimelineModel(events);

    const errMatch = timelineModelMod.computeTimelineFilterMatches(events, "error", "");
    assert.equal(errMatch.active, true);
    assert.deepEqual(errMatch.orderedMatches, [2, 4]);

    const bodyMatch = timelineModelMod.computeTimelineFilterMatches(events, "all", "missing css token");
    assert.deepEqual(bodyMatch.orderedMatches, [2]);

    assert.equal(timelineModelMod.jumpToTimelineTarget(model, 0, "error", "next"), 2);
    assert.equal(timelineModelMod.jumpToTimelineTarget(model, 2, "error", "next"), 4);
    assert.equal(timelineModelMod.jumpToTimelineTarget(model, 4, "error", "next"), 2);
    assert.equal(timelineModelMod.jumpToTimelineTarget(model, 2, "error", "prev"), 4);
    assert.equal(timelineModelMod.jumpToTimelineTarget(model, 0, "handoff", "next"), 3);
  });

  it("reconciles paused cursor by event.id, handles Antigravity optimistic spawn upgrades, and detects eviction", () => {
    const base = 1797307200;
    const ev0 = makeEvent({ id: "ev-0", agentId: "root", kind: "user_input", epoch: base, summary: "Go" });
    const spawnOpt = makeEvent({
      id: "spawn-opt-id",
      agentId: "root",
      kind: "subagent_spawn",
      toolCallId: "tc-spawn-42",
      epoch: base + 2,
      summary: "Spawn worker",
    });
    const ev2 = makeEvent({ id: "ev-2", agentId: "root", kind: "thinking_start", epoch: base + 3, summary: "Wait" });

    // Start paused at spawnOpt
    let cursor = timelineModelMod.createInitialCursorState("sess-1", [ev0, spawnOpt, ev2]);
    cursor = {
      ...cursor,
      liveTail: false,
      cursorIndex: 1,
      anchor: timelineModelMod.extractCursorAnchorMeta(spawnOpt),
    };

    // 1. Live append with error event + Antigravity spawn ID refinement
    const spawnUpgraded = makeEvent({
      id: "spawn-resolved-id",
      agentId: "root",
      targetAgentId: "frontend-engineer",
      kind: "subagent_spawn",
      toolCallId: "tc-spawn-42",
      epoch: base + 2,
      summary: "Spawn worker",
    });
    const ev3Err = makeEvent({
      id: "ev-3-err",
      agentId: "frontend-engineer",
      kind: "tool_end",
      epoch: base + 5,
      summary: "Lint error",
      payload: { isError: true },
    });

    const afterUpgrade = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: cursor,
      sessionId: "sess-1",
      events: [ev0, spawnUpgraded, ev2, ev3Err],
    });
    assert.equal(afterUpgrade.liveTail, false);
    assert.equal(afterUpgrade.cursorIndex, 1);
    assert.equal(afterUpgrade.anchor?.id, "spawn-resolved-id");
    assert.equal(afterUpgrade.evicted, false);
    assert.equal(afterUpgrade.newEventsCount, 1);
    assert.deepEqual(afterUpgrade.newErrorEventIds, ["ev-3-err"]);
    assert.equal(afterUpgrade.newLiveErrorEventId, "ev-3-err");

    // 2. Also verify `${baseToolCallId}:${childId}` mutated toolCallId form
    const spawnMutatedCall = makeEvent({
      id: "spawn-mutated-id",
      agentId: "root",
      targetAgentId: "frontend-engineer",
      kind: "subagent_spawn",
      toolCallId: "tc-spawn-42:frontend-engineer",
      epoch: base + 2.2,
      summary: "Spawn worker",
    });
    const afterMutated = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: cursor,
      sessionId: "sess-1",
      events: [ev0, spawnMutatedCall, ev2],
    });
    assert.equal(afterMutated.cursorIndex, 1);
    assert.equal(afterMutated.evicted, false);

    // 3. Ring-buffer eviction when anchored event is trimmed
    const eventWindow: SessionEventWindow = {
      cap: 2000,
      retainedCount: 2,
      evictedCount: 15,
      oldestEventId: "ev-2",
    };
    const afterEvict = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: afterUpgrade,
      sessionId: "sess-1",
      events: [ev2, ev3Err],
      eventWindow,
    });
    assert.equal(afterEvict.liveTail, false);
    assert.equal(afterEvict.cursorIndex, 0);
    assert.equal(afterEvict.anchor?.id, "ev-2");
    assert.equal(afterEvict.evicted, true);
    assert.ok(afterEvict.evictedNotice?.includes("15"));

    // 4. Session switch resets to liveTail=true at tail
    const afterSwitch = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: afterEvict,
      sessionId: "sess-2",
      events: [ev0, ev2],
    });
    assert.equal(afterSwitch.sessionId, "sess-2");
    assert.equal(afterSwitch.liveTail, true);
    assert.equal(afterSwitch.cursorIndex, 1);
    assert.equal(afterSwitch.evicted, false);
    assert.equal(afterSwitch.newLiveErrorEventId, null);
  });

  it("stays anchored on spawn #2 when 2 parallel multi-colon Antigravity spawns occur within <1s", () => {
    const base = 1797307200;
    const ev0 = makeEvent({ id: "ev-0", agentId: "root", kind: "user_input", epoch: base, summary: "Swarm" });
    const spawn1Opt = makeEvent({
      id: "opt-spawn-1",
      agentId: "root",
      targetAgentId: "frontend-engineer",
      kind: "subagent_spawn",
      toolCallId: "cid-abc:4:0:invoke_subagent",
      epoch: base + 1.0,
      summary: "Spawn frontend",
    });
    const spawn2Opt = makeEvent({
      id: "opt-spawn-2",
      agentId: "root",
      targetAgentId: "backend-engineer",
      kind: "subagent_spawn",
      toolCallId: "cid-abc:4:1:invoke_subagent",
      epoch: base + 1.2,
      summary: "Spawn backend",
    });

    const initialEvents = [ev0, spawn1Opt, spawn2Opt];
    const cursor = {
      ...timelineModelMod.createInitialCursorState("sess-swarm", initialEvents),
      liveTail: false,
      cursorIndex: 2,
      anchor: timelineModelMod.extractCursorAnchorMeta(spawn2Opt),
    };
    assert.equal(cursor.anchor?.baseToolCallId, "cid-abc:4:1:invoke_subagent");

    // Upgrade both optimistic spawn IDs (and verify exact toolCallId match stays on spawn #2)
    const spawn1Upgraded = makeEvent({
      id: "resolved-spawn-1",
      agentId: "root",
      targetAgentId: "conv-fe-1",
      kind: "subagent_spawn",
      toolCallId: "cid-abc:4:0:invoke_subagent",
      epoch: base + 1.05,
      summary: "Spawn frontend",
    });
    const spawn2Upgraded = makeEvent({
      id: "resolved-spawn-2",
      agentId: "root",
      targetAgentId: "conv-be-2",
      kind: "subagent_spawn",
      toolCallId: "cid-abc:4:1:invoke_subagent",
      epoch: base + 1.25,
      summary: "Spawn backend",
    });

    const afterExactUpgrade = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: cursor,
      sessionId: "sess-swarm",
      events: [ev0, spawn1Upgraded, spawn2Upgraded],
    });
    assert.equal(afterExactUpgrade.cursorIndex, 2);
    assert.equal(afterExactUpgrade.anchor?.id, "resolved-spawn-2");
    assert.equal(afterExactUpgrade.evicted, false);

    // Also verify suffixed `${toolCallId}:${targetAgentId}` upgrade keeps anchor on spawn #2
    const spawn2Suffixed = makeEvent({
      id: "resolved-spawn-2-suffixed",
      agentId: "root",
      targetAgentId: "conv-be-2",
      kind: "subagent_spawn",
      toolCallId: "cid-abc:4:1:invoke_subagent:conv-be-2",
      epoch: base + 1.3,
      summary: "Spawn backend",
    });
    const afterSuffixedUpgrade = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: afterExactUpgrade,
      sessionId: "sess-swarm",
      events: [ev0, spawn1Upgraded, spawn2Suffixed],
    });
    assert.equal(afterSuffixedUpgrade.cursorIndex, 2);
    assert.equal(afterSuffixedUpgrade.anchor?.id, "resolved-spawn-2-suffixed");
    // Stripping trailing :conv-be-2 preserves the multi-colon baseToolCallId
    assert.equal(
      afterSuffixedUpgrade.anchor?.baseToolCallId,
      "cid-abc:4:1:invoke_subagent"
    );
  });

  it("ignores root subagent_done without targetAgentId and clears hasBlocker across non-error recovery events", () => {
    const base = 1797307200;
    const events: NormalizedEvent[] = [
      makeEvent({ id: "r0", agentId: "root", kind: "user_input", epoch: base, summary: "Start" }),
      // 1. Error puts root in BLOCKED
      makeEvent({
        id: "r1",
        agentId: "root",
        kind: "tool_end",
        epoch: base + 1,
        summary: "Tool error",
        payload: { isError: true },
      }),
      // 2. Non-error thinking_start clears blocker; subsequent isSelfDaemon tool_start stays THINKING
      makeEvent({
        id: "r2",
        agentId: "root",
        kind: "thinking_start",
        epoch: base + 2,
        summary: "Recover thinking",
      }),
      makeEvent({
        id: "r3",
        agentId: "root",
        kind: "tool_start",
        toolName: "update_steps",
        epoch: base + 3,
        summary: "Progress tick",
        payload: { isSelfDaemon: true },
      }),
      // 3. Error again -> non-error message clears blocker -> isSelfDaemon stays WORKING/non-BLOCKED
      makeEvent({
        id: "r4",
        agentId: "root",
        kind: "message",
        epoch: base + 4,
        summary: "Error note",
        payload: { isError: true },
      }),
      makeEvent({
        id: "r5",
        agentId: "root",
        kind: "message",
        epoch: base + 5,
        summary: "Normal message",
      }),
      // 4. Error again -> non-error board_mutation clears blocker -> isSelfDaemon stays non-BLOCKED
      makeEvent({
        id: "r6",
        agentId: "root",
        kind: "board_mutation",
        epoch: base + 6,
        summary: "Board error",
        payload: { isError: true },
      }),
      makeEvent({
        id: "r7",
        agentId: "root",
        kind: "board_mutation",
        epoch: base + 7,
        summary: "Board ok",
      }),
      // 5. Error again -> non-error subagent_spawn clears blocker -> child subagent_done does NOT leak BLOCKED back
      makeEvent({
        id: "r8",
        agentId: "root",
        kind: "tool_end",
        epoch: base + 8,
        summary: "Pre-spawn err",
        payload: { isError: true },
      }),
      makeEvent({
        id: "r9",
        agentId: "root",
        targetAgentId: "worker-1",
        kind: "subagent_spawn",
        epoch: base + 9,
        summary: "Spawn worker",
      }),
      // 6. Spurious root subagent_done without targetAgentId must NOT mark root DONE
      makeEvent({
        id: "r10",
        agentId: "root",
        kind: "subagent_done",
        epoch: base + 10,
        summary: "Spurious root subagent_done",
      }),
      makeEvent({
        id: "r11",
        agentId: "root",
        targetAgentId: "worker-1",
        kind: "subagent_done",
        epoch: base + 11,
        summary: "Worker completed",
      }),
    ];

    const model = timelineModelMod.buildTimelineModel(events, {
      axis: "index",
      compressGaps: false,
    });
    const rootLane = model.lanes.find((l) => l.agentId === "root");
    assert.ok(rootLane);
    const statuses = rootLane.spans.map((s) => s.status);
    // Notice r2->r3: THINKING, r4: BLOCKED, r5: WORKING, r6: BLOCKED, r7: WORKING, r8: BLOCKED, r9..r10: WAITING (NOT DONE!), r11: THINKING (NOT BLOCKED!)
    assert.deepEqual(statuses, [
      "THINKING",
      "BLOCKED",
      "THINKING",
      "BLOCKED",
      "WORKING",
      "BLOCKED",
      "WORKING",
      "BLOCKED",
      "WAITING",
      "THINKING",
    ]);
    assert.ok(!statuses.includes("DONE"));
  });

  it("memoizer invalidates on agents array identity change, cursor clears evicted live error ID, and play delay guards non-finite epochs", () => {
    const ev0 = makeEvent({ id: "a0", agentId: "fe", kind: "thinking_start", epoch: 100 });
    const events = [ev0];
    const memo = timelineModelMod.createTimelineModelMemoizer();

    const agentsV1: AgentNodeSnapshot[] = [
      {
        id: "fe",
        label: "Frontend v1",
        ide: "antigravity",
        status: "THINKING",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      } as AgentNodeSnapshot,
    ];
    const agentsV2: AgentNodeSnapshot[] = [
      {
        ...agentsV1[0]!,
        label: "Frontend v2",
      },
    ];

    const m1 = memo.get(events, { agents: agentsV1 });
    const m1Cached = memo.get(events, { agents: agentsV1 });
    assert.equal(m1, m1Cached);
    assert.equal(m1.lanes[0]?.label, "Frontend v1");

    const m2 = memo.get(events, { agents: agentsV2 });
    assert.notEqual(m1, m2);
    assert.equal(m2.lanes[0]?.label, "Frontend v2");

    // Non-finite epoch guards
    assert.equal(timelineModelMod.computeNextPlayDelayMs(NaN, 105, 1), 240);
    assert.equal(timelineModelMod.computeNextPlayDelayMs(100, Infinity, 2), 120);

    // Clear newLiveErrorEventId when that error event is no longer retained
    const errEv = makeEvent({
      id: "err-evict-me",
      agentId: "fe",
      kind: "tool_end",
      epoch: 102,
      payload: { isError: true },
    });
    const laterEv = makeEvent({
      id: "ok-tail",
      agentId: "fe",
      kind: "thinking_start",
      epoch: 104,
    });
    let cursor = {
      ...timelineModelMod.createInitialCursorState("sess-err", [ev0]),
      liveTail: false,
      cursorIndex: 0,
    };
    cursor = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: cursor,
      sessionId: "sess-err",
      events: [ev0, errEv],
    });
    assert.equal(cursor.newLiveErrorEventId, "err-evict-me");

    const afterErrEvicted = timelineModelMod.reconcileCursorOnEventsUpdate({
      prev: cursor,
      sessionId: "sess-err",
      events: [ev0, laterEv],
    });
    assert.equal(afterErrEvicted.newLiveErrorEventId, null);
  });
});

describe("snapshot.ts createSnapshotMemoizer", () => {
  it("matches buildSnapshot() output identically across random indices, appends, and clear()", () => {
    const { events } = make2000EventFixture();
    const baseSnapshot: SessionSnapshot = {
      sessionId: "sess-timeline-1",
      ide: "antigravity",
      updatedAt: "2026-12-15T04:00:00.000Z",
      status: "WORKING",
      agents: [
        {
          id: "root",
          label: "Coordinator",
          ide: "antigravity",
          status: "WORKING",
          toolCalls: 0,
          messagesSent: 0,
          messagesReceived: 0,
        } as AgentNodeSnapshot,
      ],
      edges: [],
      events,
      counters: {
        totalEvents: events.length,
        toolCalls: 0,
        messages: 0,
        boardMutations: 0,
        activeAgents: 1,
        completedAgents: 0,
      },
    };

    const memoizer = snapshotMod.createSnapshotMemoizer();
    const testIndices = [0, 1, 127, 128, 255, 512, 999, 1534, 1999, 127, -5, 99999];

    for (const idx of testIndices) {
      const expected = snapshotMod.buildSnapshot(events, idx, baseSnapshot);
      const actual = memoizer.resolve(events, idx, baseSnapshot);
      assert.deepEqual(actual, expected, `Snapshot mismatch at cursor ${idx}`);
    }

    // Same-frame cache hit returns exact same object reference
    const firstCall = memoizer.resolve(events, 777, baseSnapshot);
    const secondCall = memoizer.resolve(events, 777, baseSnapshot);
    assert.equal(firstCall, secondCall);

    // Pure append updates tail cleanly
    const appendedEvents = [
      ...events,
      makeEvent({
        id: "ev-2000",
        agentId: "root",
        kind: "assistant_turn_end",
        epoch: 1797309999,
        summary: "All done",
      }),
    ];
    assert.deepEqual(
      memoizer.resolve(appendedEvents, 2000, baseSnapshot),
      snapshotMod.buildSnapshot(appendedEvents, 2000, baseSnapshot)
    );
    assert.deepEqual(
      memoizer.resolve(appendedEvents, 1999, baseSnapshot),
      snapshotMod.buildSnapshot(appendedEvents, 1999, baseSnapshot)
    );

    memoizer.clear();
    assert.deepEqual(
      memoizer.resolve([], 0, baseSnapshot),
      snapshotMod.buildSnapshot([], 0, baseSnapshot)
    );
  });

  it("scrubs 60 frames over 2,000 events well under 16ms/frame", () => {
    const { events } = make2000EventFixture();
    const memoizer = snapshotMod.createSnapshotMemoizer();

    // Warm initial live-tail state (builds checkpoints)
    memoizer.resolve(events, 1999, null);

    const probeIndices: number[] = [];
    for (let f = 0; f < 60; f++) {
      // Mix backward drags, forward playback steps, and random jumps
      const idx =
        f < 20
          ? 1999 - f * 45
          : f < 40
            ? 500 + (f - 20) * 3
            : (f * 317) % 2000;
      probeIndices.push(idx);
    }

    const t0 = performance.now();
    for (const idx of probeIndices) {
      memoizer.resolve(events, idx, null);
    }
    const elapsedMs = performance.now() - t0;
    const avgMsPerFrame = elapsedMs / probeIndices.length;

    assert.ok(
      avgMsPerFrame < 16,
      `Expected <16ms/frame for 2000-event scrubbing, got ${avgMsPerFrame.toFixed(2)}ms/frame`
    );
  });

  it("normalizeServerSnapshot preserves valid eventWindow and safely ignores malformed eventWindow", () => {
    const valid = snapshotMod.normalizeServerSnapshot({
      sessionId: "sess-win",
      ide: "antigravity",
      status: "WORKING",
      events: [],
      agents: [],
      edges: [],
      eventWindow: {
        cap: 2000,
        retainedCount: 350,
        evictedCount: 42,
        oldestEventId: "ev-43",
      },
    });
    assert.deepEqual(valid.eventWindow, {
      cap: 2000,
      retainedCount: 350,
      evictedCount: 42,
      oldestEventId: "ev-43",
    });

    const validNoOldest = snapshotMod.normalizeServerSnapshot({
      sessionId: "sess-win-2",
      ide: "antigravity",
      status: "IDLE",
      events: [],
      eventWindow: {
        cap: 2000,
        retainedCount: 0,
        evictedCount: 0,
      },
    });
    assert.deepEqual(validNoOldest.eventWindow, {
      cap: 2000,
      retainedCount: 0,
      evictedCount: 0,
    });

    for (const badWindow of [
      null,
      "invalid",
      [],
      { cap: -1, retainedCount: 10, evictedCount: 0 },
      { cap: Number.NaN, retainedCount: 10, evictedCount: 0 },
      { cap: 2000, retainedCount: "10", evictedCount: 0 },
      { cap: 2000, retainedCount: 10 },
    ]) {
      const normalized = snapshotMod.normalizeServerSnapshot({
        sessionId: "sess-bad",
        ide: "antigravity",
        status: "IDLE",
        events: [],
        eventWindow: badWindow,
      });
      assert.equal(normalized.eventWindow, undefined);
    }
  });
});
