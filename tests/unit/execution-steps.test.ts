import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { summarizeToolCall } from "../../src/telemetry/types.js";
import {
  extractExecutionSteps,
  formatStepElapsed,
} from "../../web/src/state/executionSteps.js";
import type { NormalizedEvent } from "../../web/src/types.js";

function makeEvent(
  overrides: Partial<NormalizedEvent> & { id: string; epoch: number }
): NormalizedEvent {
  return {
    ts: new Date(overrides.epoch * 1000).toISOString(),
    ide: "antigravity",
    sessionId: "sess-1",
    agentId: "root",
    kind: "tool_start",
    summary: "",
    ...overrides,
  };
}

describe("Execution Steps extraction & tool summaries", () => {
  it("extracts Antigravity update_steps and update_focus", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "e1",
        epoch: 1000,
        toolName: "update_steps",
        payload: {
          args: {
            steps: [
              { title: "Inspect project layouts", status: "done" },
              { title: "Write READMEs", status: "in_progress" },
              { title: "Initialize git repos", status: "pending" },
            ],
          },
        },
      }),
      makeEvent({
        id: "e2",
        epoch: 1020,
        toolName: "update_focus",
        payload: {
          args: { focus: "Editing .gitignore" },
        },
      }),
    ];

    const state = extractExecutionSteps(events);
    assert.ok(state);
    assert.equal(state.sourceTool, "update_steps");
    assert.equal(state.doneCount, 1);
    assert.equal(state.totalCount, 3);
    assert.equal(state.steps[1]?.status, "in_progress");
    assert.equal(state.focus, "Editing .gitignore");
    assert.equal(state.focusSinceEpoch, 1020);
  });

  it("extracts Claude Code TodoWrite with activeForm focus fallback", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "c1",
        epoch: 2000,
        ide: "claude-code",
        toolName: "TodoWrite",
        payload: {
          input: {
            todos: [
              { content: "Parse schema", status: "completed" },
              {
                content: "Build checklist card",
                status: "in_progress",
                activeForm: "Building checklist card",
              },
              { content: "Run tests", status: "pending" },
            ],
          },
        },
      }),
    ];

    const state = extractExecutionSteps(events);
    assert.ok(state);
    assert.equal(state.sourceTool, "TodoWrite");
    assert.equal(state.doneCount, 1);
    assert.equal(state.totalCount, 3);
    assert.equal(state.steps[0]?.status, "done");
    assert.equal(state.focus, "Building checklist card");
  });

  it("extracts VS Code Copilot manage_todo_list and respects agentId filter", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "v1",
        epoch: 3000,
        ide: "copilot-vscode",
        agentId: "sub-1",
        toolName: "manage_todo_list",
        payload: {
          args: {
            todoList: [
              { title: "Check adapter", status: "completed" },
              { title: "Add unit test", status: "in-progress" },
              { title: "Verify build", status: "not-started" },
            ],
          },
        },
      }),
    ];

    assert.equal(extractExecutionSteps(events, "root"), null);
    const subState = extractExecutionSteps(events, "sub-1");
    assert.ok(subState);
    assert.equal(subState.sourceTool, "manage_todo_list");
    assert.equal(subState.doneCount, 1);
    assert.equal(subState.steps[1]?.status, "in_progress");
    assert.equal(subState.steps[2]?.status, "pending");
  });

  it("summarizes update_steps and update_focus cleanly and formats elapsed time", () => {
    assert.equal(
      summarizeToolCall("update_steps", {
        steps: [
          { title: "A", status: "done" },
          { title: "B", status: "in_progress" },
        ],
      }),
      "Updated steps (1/2 done)"
    );
    assert.equal(
      summarizeToolCall("update_focus", { focus: "Editing .gitignore" }),
      "Focus: Editing .gitignore"
    );
    assert.equal(formatStepElapsed(1000, 1136_000), "2m 16s");
  });
});
