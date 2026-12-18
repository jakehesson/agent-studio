import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentNodeSnapshot,
  NormalizedEvent,
} from "../../web/src/types.js";

type WorkingDraftVisualState =
  | "thinking"
  | "still-thinking"
  | "working"
  | "waiting"
  | "blocked";

interface BehindThoughtStep {
  kind: "thought";
  epoch: number;
  ts: string;
  timeLabel: string;
  text: string;
  event: NormalizedEvent;
  durationLabel?: string;
}

interface BehindToolStep {
  kind: "tool";
  epoch: number;
  ts: string;
  timeLabel: string;
  toolName: string;
  summary: string;
  status: "running" | "ok" | "error" | "denied";
  durationSec?: number;
  durationLabel?: string;
  inputPreview?: string;
  outputPreview?: string;
  event: NormalizedEvent;
  endEvent?: NormalizedEvent;
}

type BehindStep = BehindThoughtStep | BehindToolStep;

interface BehindSummary {
  thoughtCount: number;
  toolCount: number;
  durationLabel?: string;
}

interface SmsMessageItem {
  kind: "message";
  event: NormalizedEvent;
  dir: "inbound" | "outbound";
  fromLabel: string;
  roleBadge: string;
  routeLabel: string;
  timeLabel: string;
  text: string;
  fullMarkdownText: string;
  tools: string[];
  toolGroups: unknown[];
  runId?: string;
  hasFullBody: boolean;
  accentColor: string;
  behindSteps: BehindStep[];
  behindSummary: BehindSummary;
}

interface SmsStreamResult {
  entries: unknown[];
  hiddenBurstCount: number;
  hiddenToolCount: number;
  hiddenBackgroundAgents: string[];
}

type ThreadSelection =
  | {
      key: "all";
      kind: "all";
      label: string;
      route: string;
    }
  | {
      key: string;
      kind: "cluster";
      clusterId: string;
      agentIds: string[];
      runId?: string;
      label: string;
      route: string;
    }
  | {
      key: string;
      kind: "agent";
      agentId: string;
      label: string;
      route: string;
    };

interface WorkingDraftItem {
  kind: "working_draft";
  agentId: string;
  agentLabel: string;
  roleBadge: string;
  status: AgentNodeSnapshot["status"];
  visualState: WorkingDraftVisualState;
  isLongSilentThink: boolean;
  startedEpochMs: number;
  lastEventEpochMs: number;
  elapsedSec: number;
  toolCount: number;
  activeLine: string;
  accentColor: string;
  behindSteps: BehindStep[];
  behindSummary: BehindSummary;
}

interface WorkingDraftTransitionDiff {
  silentFinishedAgentIds: string[];
  morphedAgentIds: string[];
}

interface WorkingDraftExports {
  WORKING_DRAFT_SILENT_THINK_THRESHOLD_MS: number;
  isActiveWorkingAgentStatus(status: AgentNodeSnapshot["status"]): boolean;
  resolveWorkingDraftVisualState(
    status: AgentNodeSnapshot["status"],
    lastEventEpochMs: number,
    nowMs: number
  ): { visualState: WorkingDraftVisualState; isLongSilentThink: boolean };
  extractSmsStreamWithMeta(opts: {
    events: NormalizedEvent[];
    agents: AgentNodeSnapshot[];
    thread: ThreadSelection;
  }): SmsStreamResult;
  extractWorkingDrafts(opts: {
    agents: AgentNodeSnapshot[];
    events: NormalizedEvent[];
    thread: ThreadSelection;
    nowMs?: number;
  }): WorkingDraftItem[];
  diffWorkingDraftTransitions(opts: {
    prevDraftAgentIds: Iterable<string>;
    nextDrafts: WorkingDraftItem[];
    agents: AgentNodeSnapshot[];
    prevMessageIds: Iterable<string>;
    nextMessages: SmsMessageItem[];
  }): WorkingDraftTransitionDiff;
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

const webUtils = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils.ts"
);
const webMessageEnvelope = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/messageEnvelope.ts"
);

const topologyGrouping = loadTranspiledTsModule<WorkingDraftExports>(
  "web/src/state/topologyGrouping.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "../utils/messageEnvelope.js") return webMessageEnvelope;
    throw new Error(`Unexpected import ${specifier}`);
  }
);

const ALL_THREAD: ThreadSelection = {
  key: "all",
  kind: "all",
  label: "All Session Messages",
  route: "All Session Messages",
};

describe("Live Working Draft Cards Helpers", () => {
  it("filters strictly to active AI agent statuses and excludes DONE/IDLE/human/external", () => {
    const nowMs = 1_795_720_000_000;
    const agents: AgentNodeSnapshot[] = [
      { id: "ext:human", label: "You", nodeType: "human", ide: "antigravity", status: "WAITING", toolCalls: 0, messagesSent: 1, messagesReceived: 1 },
      { id: "root", label: "Coordinator", ide: "antigravity", status: "THINKING", thinkingEpoch: nowMs - 10_000, lastEpoch: nowMs - 10_000, toolCalls: 1, messagesSent: 1, messagesReceived: 1 },
      { id: "fe-1", label: "frontend-engineer", parentAgentId: "root", ide: "antigravity", status: "WORKING", activeTool: "edit_file", thinkingEpoch: nowMs - 18_000, lastEpoch: nowMs - 2_000, toolCalls: 4, messagesSent: 0, messagesReceived: 1 },
      { id: "be-1", label: "backend-engineer", parentAgentId: "root", ide: "antigravity", status: "WAITING", thinkingEpoch: nowMs - 25_000, lastEpoch: nowMs - 5_000, toolCalls: 2, messagesSent: 0, messagesReceived: 1 },
      { id: "qa-1", label: "qa-validator", parentAgentId: "root", ide: "antigravity", status: "BLOCKED", thinkingEpoch: nowMs - 30_000, lastEpoch: nowMs - 8_000, toolCalls: 3, messagesSent: 0, messagesReceived: 1 },
      { id: "arch-done", label: "architect", parentAgentId: "root", ide: "antigravity", status: "DONE", toolCalls: 5, messagesSent: 1, messagesReceived: 1 },
      { id: "idle-1", label: "reviewer", parentAgentId: "root", ide: "antigravity", status: "IDLE", toolCalls: 0, messagesSent: 0, messagesReceived: 0 },
    ];

    const drafts = topologyGrouping.extractWorkingDrafts({
      agents,
      events: [],
      thread: ALL_THREAD,
      nowMs,
    });

    assert.deepEqual(
      drafts.map((d) => [d.agentId, d.visualState]),
      [
        ["root", "thinking"],
        ["fe-1", "working"],
        ["be-1", "waiting"],
        ["qa-1", "blocked"],
      ]
    );
    assert.equal(drafts[1]!.elapsedSec, 18);
    assert.equal(drafts[1]!.toolCount, 4);
    assert.match(drafts[1]!.activeLine, /edit_file/);
  });

  it("scopes drafts to selected agent, cluster, and specific runId", () => {
    const nowMs = 1_795_720_000_000;
    const agents: AgentNodeSnapshot[] = [
      { id: "root", label: "Coordinator", ide: "antigravity", status: "WORKING", lastEpoch: nowMs, toolCalls: 1, messagesSent: 0, messagesReceived: 0 },
      { id: "fe-run1", label: "frontend #1", parentAgentId: "root", ide: "antigravity", status: "WORKING", lastEpoch: nowMs, toolCalls: 2, messagesSent: 0, messagesReceived: 0 },
      { id: "fe-run2", label: "frontend #2", parentAgentId: "root", ide: "antigravity", status: "THINKING", lastEpoch: nowMs, toolCalls: 1, messagesSent: 0, messagesReceived: 0 },
      { id: "be-run1", label: "backend #1", parentAgentId: "root", ide: "antigravity", status: "WORKING", lastEpoch: nowMs, toolCalls: 3, messagesSent: 0, messagesReceived: 0 },
    ];

    const clusterAllRuns = topologyGrouping.extractWorkingDrafts({
      agents,
      events: [],
      thread: {
        key: "cluster:fe",
        kind: "cluster",
        clusterId: "cluster:fe",
        agentIds: ["fe-run1", "fe-run2"],
        label: "Frontend",
        route: "Coordinator ↔ Frontend",
      },
      nowMs,
    });
    assert.deepEqual(
      clusterAllRuns.map((d) => d.agentId),
      ["fe-run1", "fe-run2"]
    );

    const singleRun = topologyGrouping.extractWorkingDrafts({
      agents,
      events: [],
      thread: {
        key: "cluster:fe",
        kind: "cluster",
        clusterId: "cluster:fe",
        agentIds: ["fe-run1", "fe-run2"],
        runId: "fe-run2",
        label: "Frontend",
        route: "Coordinator ↔ Frontend",
      },
      nowMs,
    });
    assert.deepEqual(
      singleRun.map((d) => d.agentId),
      ["fe-run2"]
    );

    const agentScoped = topologyGrouping.extractWorkingDrafts({
      agents,
      events: [],
      thread: {
        key: "agent:be-run1",
        kind: "agent",
        agentId: "be-run1",
        label: "backend #1",
        route: "backend #1",
      },
      nowMs,
    });
    assert.deepEqual(
      agentScoped.map((d) => d.agentId),
      ["be-run1"]
    );
  });

  it("shifts THINKING to calm amber 'still-thinking' at >= 45s without affecting WORKING", () => {
    assert.equal(topologyGrouping.WORKING_DRAFT_SILENT_THINK_THRESHOLD_MS, 45_000);
    const lastEventMs = 1_795_720_000_000;

    const underThreshold = topologyGrouping.resolveWorkingDraftVisualState(
      "THINKING",
      lastEventMs,
      lastEventMs + 44_999
    );
    assert.equal(underThreshold.visualState, "thinking");
    assert.equal(underThreshold.isLongSilentThink, false);

    const atThreshold = topologyGrouping.resolveWorkingDraftVisualState(
      "THINKING",
      lastEventMs,
      lastEventMs + 45_000
    );
    assert.equal(atThreshold.visualState, "still-thinking");
    assert.equal(atThreshold.isLongSilentThink, true);

    const workingLong = topologyGrouping.resolveWorkingDraftVisualState(
      "WORKING",
      lastEventMs,
      lastEventMs + 90_000
    );
    assert.equal(workingLong.visualState, "working");
    assert.equal(workingLong.isLongSilentThink, false);
  });

  it("captures post-message pending tools & thoughts for in-flight drawer inspection", () => {
    const baseEpoch = 1_795_720_000;
    const agents: AgentNodeSnapshot[] = [
      {
        id: "fe-1",
        label: "frontend-engineer",
        ide: "antigravity",
        status: "WORKING",
        thinkingEpoch: baseEpoch + 20,
        lastEpoch: baseEpoch + 25,
        toolCalls: 5,
        messagesSent: 1,
        messagesReceived: 0,
      },
    ];
    const events: NormalizedEvent[] = [
      {
        id: "ev-t0",
        ts: new Date((baseEpoch + 1) * 1000).toISOString(),
        epoch: baseEpoch + 1,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "fe-1",
        kind: "tool_start",
        toolName: "read_file",
        summary: "Earlier turn file read",
      },
      {
        id: "ev-msg1",
        ts: new Date((baseEpoch + 10) * 1000).toISOString(),
        epoch: baseEpoch + 10,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "fe-1",
        targetAgentId: "root",
        kind: "message",
        summary: "Earlier reply",
      },
      {
        id: "ev-th1",
        ts: new Date((baseEpoch + 21) * 1000).toISOString(),
        epoch: baseEpoch + 21,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "fe-1",
        kind: "thinking_start",
        summary: "Checking responsive breakpoints",
      },
      {
        id: "ev-t1",
        ts: new Date((baseEpoch + 23) * 1000).toISOString(),
        epoch: baseEpoch + 23,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "fe-1",
        kind: "tool_start",
        toolCallId: "tc-1",
        toolName: "rg",
        summary: "rg \"extractSmsStream\" web/src/state/",
      },
    ];

    const drafts = topologyGrouping.extractWorkingDrafts({
      agents,
      events,
      thread: ALL_THREAD,
      nowMs: (baseEpoch + 38) * 1000,
    });

    assert.equal(drafts.length, 1);
    const fe = drafts[0]!;
    assert.equal(fe.toolCount, 1);
    assert.equal(fe.behindSteps.length, 2);
    assert.equal(fe.behindSummary.thoughtCount, 1);
    assert.equal(fe.behindSummary.toolCount, 1);
    assert.match(fe.activeLine, /rg/);
  });

  it("distinguishes reply morph vs silent finish in diffWorkingDraftTransitions", () => {
    const baseEpoch = 1_795_720_000;
    const prevDraftIds = ["fe-1", "qa-1", "be-1"];
    const nextAgents: AgentNodeSnapshot[] = [
      { id: "fe-1", label: "frontend", ide: "antigravity", status: "DONE", toolCalls: 2, messagesSent: 1, messagesReceived: 0 },
      { id: "qa-1", label: "qa", ide: "antigravity", status: "IDLE", toolCalls: 1, messagesSent: 0, messagesReceived: 0 },
      { id: "be-1", label: "backend", ide: "antigravity", status: "WORKING", toolCalls: 1, messagesSent: 0, messagesReceived: 0 },
    ];
    const nextDrafts = topologyGrouping.extractWorkingDrafts({
      agents: nextAgents,
      events: [],
      thread: ALL_THREAD,
      nowMs: (baseEpoch + 10) * 1000,
    });

    const msgFromFe: SmsMessageItem = {
      kind: "message",
      event: {
        id: "ev-reply-fe",
        ts: new Date((baseEpoch + 9) * 1000).toISOString(),
        epoch: baseEpoch + 9,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "fe-1",
        targetAgentId: "root",
        kind: "message",
        summary: "Done implementing draft cards",
      },
      dir: "inbound",
      fromLabel: "frontend",
      roleBadge: "Subagent",
      routeLabel: "frontend → root",
      timeLabel: "10:00",
      text: "Done implementing draft cards",
      fullMarkdownText: "Done implementing draft cards",
      tools: [],
      toolGroups: [],
      hasFullBody: false,
      accentColor: "#06b6d4",
      behindSteps: [],
      behindSummary: { thoughtCount: 0, toolCount: 0 },
    };

    const diff = topologyGrouping.diffWorkingDraftTransitions({
      prevDraftAgentIds: prevDraftIds,
      nextDrafts,
      agents: nextAgents,
      prevMessageIds: [],
      nextMessages: [msgFromFe],
    });

    assert.deepEqual(diff.morphedAgentIds, ["fe-1"]);
    assert.deepEqual(diff.silentFinishedAgentIds, ["qa-1"]);
  });

  it("classifies parent-emitted subagent_done (agentId='root', runId=childId) as morph and ignores subagent_spawn", () => {
    const baseEpoch = 1_795_720_000;
    const prevDraftIds = ["child-1", "child-2"];
    const nextAgents: AgentNodeSnapshot[] = [
      { id: "root", label: "Coordinator", ide: "antigravity", status: "WORKING", toolCalls: 2, messagesSent: 2, messagesReceived: 0 },
      { id: "child-1", label: "backend-engineer", parentAgentId: "root", ide: "antigravity", status: "DONE", toolCalls: 3, messagesSent: 0, messagesReceived: 1 },
      { id: "child-2", label: "qa-validator", parentAgentId: "root", ide: "antigravity", status: "IDLE", toolCalls: 0, messagesSent: 0, messagesReceived: 0 },
    ];
    const nextDrafts = topologyGrouping.extractWorkingDrafts({
      agents: nextAgents,
      events: [],
      thread: ALL_THREAD,
      nowMs: (baseEpoch + 20) * 1000,
    });

    const parentDoneMsg: SmsMessageItem = {
      kind: "message",
      event: {
        id: "ev-subagent-done-1",
        ts: new Date((baseEpoch + 19) * 1000).toISOString(),
        epoch: baseEpoch + 19,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "root",
        targetAgentId: "child-1",
        kind: "subagent_done",
        summary: "backend-engineer completed API endpoint",
      },
      dir: "outbound",
      fromLabel: "Coordinator",
      roleBadge: "Orchestrator · DONE",
      routeLabel: "Coordinator → backend-engineer",
      timeLabel: "10:00",
      text: "backend-engineer completed API endpoint",
      fullMarkdownText: "backend-engineer completed API endpoint",
      tools: [],
      toolGroups: [],
      runId: "child-1",
      hasFullBody: false,
      accentColor: "#a855f7",
      behindSteps: [],
      behindSummary: { thoughtCount: 0, toolCount: 0 },
    };

    const parentSpawnMsg: SmsMessageItem = {
      kind: "message",
      event: {
        id: "ev-subagent-spawn-2",
        ts: new Date((baseEpoch + 15) * 1000).toISOString(),
        epoch: baseEpoch + 15,
        ide: "antigravity",
        sessionId: "s1",
        agentId: "root",
        targetAgentId: "child-2",
        kind: "subagent_spawn",
        summary: "Dispatched qa-validator",
      },
      dir: "outbound",
      fromLabel: "Coordinator",
      roleBadge: "Orchestrator · DISPATCH",
      routeLabel: "Coordinator → qa-validator",
      timeLabel: "10:00",
      text: "Dispatched qa-validator",
      fullMarkdownText: "Dispatched qa-validator",
      tools: [],
      toolGroups: [],
      runId: "child-2",
      hasFullBody: false,
      accentColor: "#a855f7",
      behindSteps: [],
      behindSummary: { thoughtCount: 0, toolCount: 0 },
    };

    const diff = topologyGrouping.diffWorkingDraftTransitions({
      prevDraftAgentIds: prevDraftIds,
      nextDrafts,
      agents: nextAgents,
      prevMessageIds: [],
      nextMessages: [parentSpawnMsg, parentDoneMsg],
    });

    assert.deepEqual(diff.morphedAgentIds, ["child-1"]);
    assert.deepEqual(diff.silentFinishedAgentIds, ["child-2"]);
  });
});
