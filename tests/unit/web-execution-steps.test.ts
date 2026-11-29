import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type { AgentNodeSnapshot, NormalizedEvent } from "../../web/src/types.js";

type ExecutionStepStatus =
  | "done"
  | "in_progress"
  | "pending"
  | "skipped"
  | "failed";

interface ExecutionStepItem {
  id?: string;
  title: string;
  status: ExecutionStepStatus;
  activeForm?: string;
  firstActiveEventId?: string;
  completedEventId?: string;
  startedEpoch?: number;
  completedEpoch?: number;
}

interface ExecutionStepsState {
  steps: ExecutionStepItem[];
  focus?: string;
  focusSinceEpoch?: number;
  updatedAtEpoch: number;
  sourceTool: string;
  agentId: string;
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  totalCount: number;
  sessionEnded?: boolean;
  isStaleEnded?: boolean;
  latestEventId?: string;
}

interface ChecklistMilestone {
  eventId: string;
  agentId: string;
  ts: string;
  epoch: number;
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  totalCount: number;
  diffSummary: string;
  diffType: "init" | "progress" | "failed" | "revised" | "completed";
  steps: ExecutionStepItem[];
  sourceTool: string;
}

interface ExecutionStepsCardOptions {
  variant: "dock" | "pinned" | "popover" | "sheet" | "inspector";
  collapsed?: boolean;
  isLive?: boolean;
  nowEpochMs?: number;
  replayLabel?: string;
  enableJump?: boolean;
  agentLabel?: string;
  agentTabs?: Array<{
    agentId: string;
    label: string;
    doneCount: number;
    totalCount: number;
    failedCount: number;
    hasInProgress: boolean;
    selected: boolean;
  }>;
  includeHeader?: boolean;
  showExpandSheetBtn?: boolean;
}

interface ChecklistMilestoneRenderOptions {
  agentLabel: string;
  timeLabel: string;
  open?: boolean;
  enableJump?: boolean;
}

interface ExecutionStepsModule {
  extractExecutionStepsByAgent(
    events: ReadonlyArray<NormalizedEvent>,
    agents?: ReadonlyArray<AgentNodeSnapshot>
  ): Map<string, ExecutionStepsState>;
  extractExecutionSteps(
    events: ReadonlyArray<NormalizedEvent>,
    agentId?: string | null,
    agents?: ReadonlyArray<AgentNodeSnapshot>
  ): ExecutionStepsState | null;
  extractChecklistMilestones(
    events: ReadonlyArray<NormalizedEvent>
  ): ChecklistMilestone[];
}

interface ExecutionStepsCardModule {
  renderExecutionStepsCardHtml(
    state: ExecutionStepsState,
    opts: ExecutionStepsCardOptions
  ): string;
  renderChecklistMilestoneHtml(
    milestone: ChecklistMilestone,
    opts: ChecklistMilestoneRenderOptions
  ): string;
  renderStepGlyphHtml(
    status: ExecutionStepItem["status"],
    frozen?: boolean
  ): string;
  formatStepTransitionAnnouncement(
    prev: ExecutionStepsState | null,
    next: ExecutionStepsState | null,
    agentLabel: string
  ): string;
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
const executionStepsMod = loadTranspiledTsModule<ExecutionStepsModule>(
  "web/src/state/executionSteps.ts"
);
const executionStepsCardMod = loadTranspiledTsModule<ExecutionStepsCardModule>(
  "web/src/components/ExecutionStepsCard.ts",
  (specifier) => {
    if (specifier === "../state/executionSteps.js") return executionStepsMod;
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier}`);
  }
);

function makeEvent(
  overrides: Partial<NormalizedEvent> & { id: string; agentId: string }
): NormalizedEvent {
  return {
    ts: "2026-11-29T14:20:00.000Z",
    epoch: 1795962000,
    ide: "antigravity",
    sessionId: "sess-1",
    kind: "tool_start",
    summary: "tool",
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<AgentNodeSnapshot> & { id: string }
): AgentNodeSnapshot {
  return {
    label: overrides.id,
    ide: "antigravity",
    status: "WORKING",
    toolCalls: 1,
    messagesSent: 0,
    messagesReceived: 0,
    ...overrides,
  };
}

describe("Web Execution Steps State & Card", () => {
  it("extracts independent checklists per agent across Antigravity, Claude Code TodoWrite, and VS Code Copilot", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-1",
        agentId: "root",
        epoch: 100,
        toolName: "update_steps",
        payload: {
          args: {
            steps: [
              { title: "Spec design", status: "done" },
              { title: "Dispatch engineers", status: "in_progress" },
            ],
          },
        },
      }),
      makeEvent({
        id: "ev-2",
        agentId: "root",
        epoch: 101,
        toolName: "update_focus",
        payload: { args: { focus: "Coordinating frontend & backend" } },
      }),
      makeEvent({
        id: "ev-3",
        agentId: "claude-sub",
        ide: "claude-code",
        epoch: 102,
        toolName: "TodoWrite",
        payload: {
          input: {
            todos: [
              {
                content: "Audit adapter serialization",
                status: "completed",
                activeForm: "Auditing adapter serialization",
              },
              {
                content: "Wire TaskUpdate handler",
                status: "in_progress",
                activeForm: "Wiring TaskUpdate handler",
              },
              {
                content: "Run unit tests",
                status: "pending",
              },
            ],
          },
        },
      }),
      makeEvent({
        id: "ev-4",
        agentId: "copilot-sub",
        ide: "copilot-vscode",
        epoch: 103,
        toolName: "manage_todo_list",
        payload: {
          args: {
            todoList: [
              { id: 1, title: "Inspect panel CSS", status: "completed" },
              { id: 2, title: "Fix light theme tokens", status: "in-progress" },
              { id: 3, title: "Verify build", status: "not-started" },
            ],
          },
        },
      }),
    ];

    const byAgent = executionStepsMod.extractExecutionStepsByAgent(events);
    assert.equal(byAgent.size, 3);

    const rootState = byAgent.get("root");
    assert.ok(rootState);
    assert.equal(rootState.doneCount, 1);
    assert.equal(rootState.totalCount, 2);
    assert.equal(rootState.focus, "Coordinating frontend & backend");
    assert.equal(rootState.sourceTool, "update_steps");

    const claudeState = byAgent.get("claude-sub");
    assert.ok(claudeState);
    assert.equal(claudeState.doneCount, 1);
    assert.equal(claudeState.totalCount, 3);
    assert.equal(claudeState.focus, "Wiring TaskUpdate handler");
    assert.equal(claudeState.sourceTool, "TodoWrite");

    const copilotState = byAgent.get("copilot-sub");
    assert.ok(copilotState);
    assert.equal(copilotState.doneCount, 1);
    assert.equal(copilotState.totalCount, 3);
    assert.equal(copilotState.steps[1]?.status, "in_progress");
    assert.equal(copilotState.steps[2]?.status, "pending");
    assert.equal(copilotState.sourceTool, "manage_todo_list");

    // Backwards-compatible single-state helper returns latest updated (copilot-sub) or specific agent
    assert.equal(executionStepsMod.extractExecutionSteps(events)?.agentId, "copilot-sub");
    assert.equal(executionStepsMod.extractExecutionSteps(events, "root")?.agentId, "root");
  });

  it("aggregates Claude Code stateful TaskCreate and TaskUpdate with status mapping and toolCallId dedup", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "tc-1-start",
        agentId: "claude-1",
        ide: "claude-code",
        epoch: 200,
        kind: "tool_start",
        toolName: "TaskCreate",
        toolCallId: "call-1",
        payload: {
          input: { subject: "Write schema parser", activeForm: "Writing schema parser" },
        },
      }),
      makeEvent({
        id: "tc-1-end",
        agentId: "claude-1",
        ide: "claude-code",
        epoch: 201,
        kind: "tool_end",
        toolName: "TaskCreate",
        toolCallId: "call-1",
        // Real Claude Code adapter emits non-sequential task IDs via payload.preview
        payload: { preview: "Task #5 created successfully: Write schema parser" },
      }),
      makeEvent({
        id: "tc-2-start",
        agentId: "claude-1",
        ide: "claude-code",
        epoch: 202,
        kind: "tool_start",
        toolName: "TaskCreate",
        toolCallId: "call-2",
        payload: { input: { subject: "Remove deprecated helper" } },
      }),
      makeEvent({
        id: "tu-1",
        agentId: "claude-1",
        ide: "claude-code",
        epoch: 205,
        kind: "tool_start",
        toolName: "TaskUpdate",
        toolCallId: "call-3",
        payload: { input: { taskId: "5", status: "in_progress" } },
      }),
      makeEvent({
        id: "tu-2",
        agentId: "claude-1",
        ide: "claude-code",
        epoch: 210,
        kind: "tool_start",
        toolName: "TaskUpdate",
        toolCallId: "call-4",
        payload: { input: { taskId: "5", status: "completed" } },
      }),
      makeEvent({
        id: "tu-3",
        agentId: "claude-1",
        ide: "claude-code",
        epoch: 211,
        kind: "tool_start",
        toolName: "TaskUpdate",
        toolCallId: "call-5",
        payload: { input: { taskId: "2", status: "deleted" } },
      }),
    ];

    const state = executionStepsMod.extractExecutionSteps(events, "claude-1");
    assert.ok(state);
    assert.equal(state.totalCount, 2);
    assert.equal(state.doneCount, 1);
    assert.equal(state.skippedCount, 1);
    assert.equal(state.steps[0]?.status, "done");
    assert.equal(state.steps[0]?.firstActiveEventId, "tu-1");
    assert.equal(state.steps[0]?.completedEventId, "tu-2");
    assert.equal(state.steps[1]?.status, "skipped");
  });

  it("calculates chronological diff milestones, plan revisions, and deterministic timeline rewind", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "m1-start",
        agentId: "fe",
        epoch: 300,
        kind: "tool_start",
        toolName: "update_steps",
        toolCallId: "u1",
        payload: {
          args: {
            steps: [
              { title: "Step A", status: "in_progress" },
              { title: "Step B", status: "pending" },
              { title: "Step C", status: "pending" },
            ],
          },
        },
      }),
      // Duplicate tool_end with same toolCallId should not create a duplicate milestone
      makeEvent({
        id: "m1-end",
        agentId: "fe",
        epoch: 300,
        kind: "tool_end",
        toolName: "update_steps",
        toolCallId: "u1",
        payload: {
          args: {
            steps: [
              { title: "Step A", status: "in_progress" },
              { title: "Step B", status: "pending" },
              { title: "Step C", status: "pending" },
            ],
          },
        },
      }),
      makeEvent({
        id: "m2",
        agentId: "fe",
        epoch: 310,
        kind: "tool_start",
        toolName: "update_steps",
        toolCallId: "u2",
        payload: {
          args: {
            steps: [
              { title: "Step A", status: "done" },
              { title: "Step B", status: "done" },
              { title: "Step C", status: "in_progress" },
            ],
          },
        },
      }),
      makeEvent({
        id: "m3",
        agentId: "fe",
        epoch: 320,
        kind: "tool_start",
        toolName: "update_steps",
        toolCallId: "u3",
        payload: {
          args: {
            steps: [
              { title: "Step A", status: "done" },
              { title: "Step B", status: "done" },
              { title: "Step C", status: "failed" },
              { title: "Step D", status: "skipped" },
            ],
          },
        },
      }),
      makeEvent({
        id: "m4",
        agentId: "fe",
        epoch: 330,
        kind: "tool_start",
        toolName: "update_steps",
        toolCallId: "u4",
        payload: {
          args: {
            steps: [
              { title: "New Step X", status: "done" },
              { title: "New Step Y", status: "in_progress" },
            ],
          },
        },
      }),
    ];

    const milestones = executionStepsMod.extractChecklistMilestones(events);
    assert.equal(milestones.length, 4);
    assert.match(milestones[0]!.diffSummary, /Plan initialized/);
    assert.match(milestones[1]!.diffSummary, /✓ \+2 done/);
    assert.match(milestones[1]!.diffSummary, /▸ Step C/);
    assert.match(milestones[2]!.diffSummary, /✕ \+1 failed/);
    assert.match(milestones[2]!.diffSummary, /⊘ \+1 skipped/);
    assert.match(milestones[3]!.diffSummary, /Plan revised \(2 steps\)/);

    // Timeline cursor rewind to index 2 (m2)
    const rewound = executionStepsMod.extractExecutionStepsByAgent(events.slice(0, 3));
    const rewoundFe = rewound.get("fe");
    assert.ok(rewoundFe);
    assert.equal(rewoundFe.doneCount, 2);
    assert.equal(rewoundFe.totalCount, 3);
    assert.equal(rewoundFe.steps[2]?.status, "in_progress");
    assert.equal(executionStepsMod.extractChecklistMilestones(events.slice(0, 3)).length, 2);
  });

  it("freezes spinner and shows calm stale note when agent finishes with unfinished steps", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-stale",
        agentId: "fe",
        epoch: 400,
        toolName: "update_steps",
        payload: {
          args: {
            steps: [
              { title: "Step 1", status: "done" },
              { title: "Step 2", status: "in_progress" },
              { title: "Step 3", status: "pending" },
            ],
          },
        },
      }),
    ];
    const agents: AgentNodeSnapshot[] = [
      makeAgent({ id: "fe", label: "Frontend", status: "DONE" }),
    ];

    const byAgent = executionStepsMod.extractExecutionStepsByAgent(events, agents);
    const st = byAgent.get("fe");
    assert.ok(st);
    assert.equal(st.sessionEnded, true);
    assert.equal(st.isStaleEnded, true);

    const html = executionStepsCardMod.renderExecutionStepsCardHtml(st, {
      variant: "dock",
      isLive: true,
      enableJump: true,
      agentLabel: "Frontend",
    });

    assert.match(html, /class="exec-step-spinner is-frozen"/);
    assert.match(html, /Session ended · 1\/3 marked done/);
  });

  it("renders semantic <ol>, aria-current=step, .sr-only status prefixes, switcher pills, popover CTA, and milestone details", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-a1",
        agentId: "fe",
        epoch: 500,
        toolName: "update_steps",
        payload: {
          args: {
            steps: [
              { title: "Build tokens", status: "done" },
              { title: "Wire popover", status: "in_progress" },
              { title: "Verify a11y", status: "pending" },
              { title: "Legacy step", status: "skipped" },
              { title: "Broken lint", status: "failed" },
            ],
          },
        },
      }),
    ];

    const st = executionStepsMod.extractExecutionSteps(events, "fe")!;
    const dockHtml = executionStepsCardMod.renderExecutionStepsCardHtml(st, {
      variant: "dock",
      isLive: true,
      enableJump: true,
      agentLabel: "Frontend",
      agentTabs: [
        {
          agentId: "root",
          label: "Coordinator",
          doneCount: 2,
          totalCount: 3,
          failedCount: 0,
          hasInProgress: true,
          selected: false,
        },
        {
          agentId: "fe",
          label: "Frontend",
          doneCount: 1,
          totalCount: 5,
          failedCount: 1,
          hasInProgress: true,
          selected: true,
        },
      ],
    });

    assert.match(dockHtml, /<ol class="exec-steps-list">/);
    assert.doesNotMatch(dockHtml, /<ul class="exec-steps-list">/);
    assert.match(dockHtml, /aria-current="step"/);
    assert.match(dockHtml, /<span class="sr-only">Completed: <\/span>/);
    assert.match(dockHtml, /<span class="sr-only">In progress: <\/span>/);
    assert.match(dockHtml, /<span class="sr-only">Pending: <\/span>/);
    assert.match(dockHtml, /<span class="sr-only">Skipped: <\/span>/);
    assert.match(dockHtml, /<span class="sr-only">Failed: <\/span>/);
    assert.match(dockHtml, /data-dock-agent="root"/);
    assert.match(dockHtml, /data-jump-step-ev="ev-a1"/);
    assert.match(dockHtml, /1 failed/);
    assert.match(dockHtml, /step-progress-segments/);

    const popHtml = executionStepsCardMod.renderExecutionStepsCardHtml(st, {
      variant: "popover",
      isLive: true,
      enableJump: true,
      agentLabel: "Frontend",
    });
    assert.match(popHtml, /data-open-thread="fe"/);
    assert.match(popHtml, /Open Thread ↗/);

    const milestones = executionStepsMod.extractChecklistMilestones(events);
    const msHtml = executionStepsCardMod.renderChecklistMilestoneHtml(milestones[0]!, {
      agentLabel: "Frontend",
      timeLabel: "14:20",
      open: false,
      enableJump: true,
    });
    assert.match(msHtml, /<details[\s\S]*class="milestone-diff"/);
    assert.match(msHtml, /data-milestone-ev-id="ev-a1"/);
    assert.match(msHtml, /Show ▾/);
  });
});
