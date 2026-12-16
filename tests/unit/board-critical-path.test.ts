import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  boardCriticalPath,
  computeBoardCriticalPath,
  initBoardFile,
  registerProject,
  resolveProject,
  writeBoardAtomic,
} from "../../src/board/index.js";
import { handleJsonRpcMessage } from "../../src/mcp/server.js";
import { BoardSchema, type Board, type BoardItem } from "../../src/schema/board.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist", "cli", "index.js");

function makeBoard(
  items: Array<Partial<BoardItem> & { id: string }>,
  activeSprint: string | null = "S1",
): Board {
  return BoardSchema.parse({
    project: "demo-cpm",
    milestone: { id: "M1", name: "Milestone 1", sprints: ["S1"] },
    active_sprint: activeSprint,
    sprints: {
      S1: { goal: "Sprint 1", status: "active" },
      S2: { goal: "Sprint 2", status: "planned" },
    },
    items: items.map((item) => ({
      type: "story",
      role: "backend",
      sprint: "S1",
      state: "ready",
      title: `Item ${item.id}`,
      ...item,
    })),
  });
}

describe("S1-162: Board CPM / Critical Path, Float, Bottleneck & Earned Value", () => {
  let tmpRoot: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "av-cpm-test-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmpRoot, "studio-home");
  });

  afterEach(async () => {
    if (origHome === undefined) {
      delete process.env.AGENT_STUDIO_HOME;
    } else {
      process.env.AGENT_STUDIO_HOME = origHome;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("handles an empty sprint cleanly", () => {
    const board = makeBoard([]);
    const res = computeBoardCriticalPath(board);

    assert.equal(res.ok, true);
    assert.equal(res.hasCycle, false);
    assert.deepEqual(res.cycles, []);
    assert.equal(res.sprint, "S1");
    assert.equal(res.projectDuration, 0);
    assert.equal(res.criticalPathLength, 0);
    assert.equal(res.criticalRemainingPoints, 0);
    assert.deepEqual(res.criticalPath, []);
    assert.deepEqual(res.ignoredDeps, []);
    assert.deepEqual(res.items, []);
    assert.deepEqual(res.evm, {
      plannedPoints: 0,
      earnedPoints: 0,
      inProgressPoints: 0,
      remainingPoints: 0,
      completionRatio: 1,
      spi: 1,
      criticalPathLength: 0,
      criticalRemainingPoints: 0,
      blockedCriticalCount: 0,
    });
  });

  it("computes linear chain and defaults omitted points to 1", () => {
    const board = makeBoard([
      { id: "S1-01", state: "ready" }, // omitted points -> 1
      { id: "S1-02", state: "dev", points: 3, deps: ["S1-01"] },
      { id: "S1-03", state: "blocked", points: 2, deps: ["S1-02"] },
    ]);

    const res = computeBoardCriticalPath(board);
    assert.equal(res.ok, true);
    assert.equal(res.hasCycle, false);
    assert.equal(res.projectDuration, 6);
    assert.equal(res.criticalPathLength, 6);
    assert.equal(res.criticalRemainingPoints, 6);
    assert.deepEqual(res.criticalPath, ["S1-01", "S1-02", "S1-03"]);

    const byId = new Map(res.items.map((i) => [i.id, i]));
    assert.equal(byId.get("S1-01")?.points, 1);
    assert.deepEqual(
      {
        ES: byId.get("S1-01")?.ES,
        EF: byId.get("S1-01")?.EF,
        LS: byId.get("S1-01")?.LS,
        LF: byId.get("S1-01")?.LF,
        totalFloat: byId.get("S1-01")?.totalFloat,
        isCritical: byId.get("S1-01")?.isCritical,
      },
      { ES: 0, EF: 1, LS: 0, LF: 1, totalFloat: 0, isCritical: true },
    );
    assert.deepEqual(
      {
        ES: byId.get("S1-02")?.ES,
        EF: byId.get("S1-02")?.EF,
        LS: byId.get("S1-02")?.LS,
        LF: byId.get("S1-02")?.LF,
        totalFloat: byId.get("S1-02")?.totalFloat,
        isCritical: byId.get("S1-02")?.isCritical,
      },
      { ES: 1, EF: 4, LS: 1, LF: 4, totalFloat: 0, isCritical: true },
    );
    assert.deepEqual(
      {
        ES: byId.get("S1-03")?.ES,
        EF: byId.get("S1-03")?.EF,
        LS: byId.get("S1-03")?.LS,
        LF: byId.get("S1-03")?.LF,
        totalFloat: byId.get("S1-03")?.totalFloat,
        isCritical: byId.get("S1-03")?.isCritical,
      },
      { ES: 4, EF: 6, LS: 4, LF: 6, totalFloat: 0, isCritical: true },
    );

    assert.equal(res.evm.plannedPoints, 6);
    assert.equal(res.evm.earnedPoints, 0);
    assert.equal(res.evm.inProgressPoints, 3);
    assert.equal(res.evm.remainingPoints, 6);
    assert.equal(res.evm.blockedCriticalCount, 1);
  });

  it("computes diamond DAG exact ES/EF/LS/LF/totalFloat and critical vs non-critical branches", () => {
    const board = makeBoard([
      { id: "S1-01", state: "dev", points: 2, deps: [] },
      { id: "S1-02", state: "dev", points: 5, deps: ["S1-01"] },
      { id: "S1-03", state: "ready", points: 2, deps: ["S1-01"] },
      { id: "S1-04", state: "ready", points: 3, deps: ["S1-02", "S1-03"] },
    ]);

    const res = computeBoardCriticalPath(board);
    assert.equal(res.ok, true);
    assert.equal(res.projectDuration, 10);
    assert.equal(res.criticalPathLength, 10);
    assert.deepEqual(res.criticalPath, ["S1-01", "S1-02", "S1-04"]);

    const byId = new Map(res.items.map((i) => [i.id, i]));
    assert.deepEqual(
      {
        ES: byId.get("S1-02")?.ES,
        EF: byId.get("S1-02")?.EF,
        LS: byId.get("S1-02")?.LS,
        LF: byId.get("S1-02")?.LF,
        totalFloat: byId.get("S1-02")?.totalFloat,
        isCritical: byId.get("S1-02")?.isCritical,
      },
      { ES: 2, EF: 7, LS: 2, LF: 7, totalFloat: 0, isCritical: true },
    );
    assert.deepEqual(
      {
        ES: byId.get("S1-03")?.ES,
        EF: byId.get("S1-03")?.EF,
        LS: byId.get("S1-03")?.LS,
        LF: byId.get("S1-03")?.LF,
        totalFloat: byId.get("S1-03")?.totalFloat,
        isCritical: byId.get("S1-03")?.isCritical,
      },
      { ES: 2, EF: 4, LS: 5, LF: 7, totalFloat: 3, isCritical: false },
    );
    assert.equal(byId.get("S1-01")?.downstreamCount, 2);
    assert.equal(byId.get("S1-01")?.transitiveDownstreamCount, 3);
  });

  it("handles partially completed sprints: done items contribute 0 remaining delay and full EVM earnedPoints", () => {
    const board = makeBoard([
      { id: "S1-01", state: "done", points: 3, deps: [] },
      { id: "S1-02", state: "dev", points: 4, deps: ["S1-01"] },
      { id: "S1-03", state: "test", points: 2, deps: ["S1-01"] },
      { id: "S1-04", state: "ready", points: 1, deps: ["S1-02", "S1-03"] },
    ]);

    const defaultView = computeBoardCriticalPath(board);
    assert.equal(defaultView.ok, true);
    assert.equal(defaultView.criticalPathLength, 8);
    assert.equal(defaultView.criticalRemainingPoints, 5);
    assert.equal(defaultView.projectDuration, 5);
    assert.deepEqual(defaultView.criticalPath, ["S1-02", "S1-04"]);
    assert.equal(defaultView.items.some((i) => i.id === "S1-01"), false);
    assert.deepEqual(defaultView.evm, {
      plannedPoints: 10,
      earnedPoints: 3,
      inProgressPoints: 6,
      remainingPoints: 7,
      completionRatio: 0.3,
      spi: 0.3,
      criticalPathLength: 8,
      criticalRemainingPoints: 5,
      blockedCriticalCount: 0,
    });

    const withDone = computeBoardCriticalPath(board, { includeDone: true });
    const doneNode = withDone.items.find((i) => i.id === "S1-01");
    assert.ok(doneNode);
    assert.equal(doneNode.points, 3);
    assert.equal(doneNode.remainingDuration, 0);
    assert.equal(doneNode.ES, 0);
    assert.equal(doneNode.EF, 0);
    assert.equal(doneNode.isCritical, false);
  });

  it("flags bottlenecks when direct unfinished dependents >= threshold and excludes done dependents", () => {
    const board = makeBoard([
      { id: "S1-01", state: "dev", points: 2 },
      { id: "S1-02", state: "ready", points: 1, deps: ["S1-01"] },
      { id: "S1-03", state: "ready", points: 1, deps: ["S1-01"] },
      { id: "S1-04", state: "dev", points: 1, deps: ["S1-01"] },
      { id: "S1-05", state: "done", points: 2, deps: ["S1-01"] },
      { id: "S1-06", state: "ready", points: 2, deps: ["S1-04"] },
    ]);

    const res = computeBoardCriticalPath(board);
    const root = res.items.find((i) => i.id === "S1-01");
    assert.ok(root);
    // S1-02, S1-03, S1-04 are unfinished direct dependents; S1-05 is done
    assert.equal(root.downstreamCount, 3);
    // + S1-06 transitive unfinished
    assert.equal(root.transitiveDownstreamCount, 4);
    assert.equal(root.isBottleneck, true);

    const strictThreshold = computeBoardCriticalPath(board, {
      bottleneckThreshold: 4,
    });
    assert.equal(
      strictThreshold.items.find((i) => i.id === "S1-01")?.isBottleneck,
      false,
    );
  });

  it("ignores external/missing/cross-sprint deps cleanly and records them in ignoredDeps", () => {
    const board = makeBoard([
      { id: "S1-01", state: "ready", points: 2, deps: ["MISSING-99", "S2-01"] },
      { id: "S1-02", state: "ready", points: 3, deps: ["S1-01"] },
      { id: "S2-01", sprint: "S2", state: "ready", points: 5, deps: [] },
    ]);

    const res = computeBoardCriticalPath(board, { sprint: "S1" });
    assert.equal(res.ok, true);
    assert.equal(res.projectDuration, 5);
    assert.deepEqual(res.criticalPath, ["S1-01", "S1-02"]);
    assert.deepEqual(res.ignoredDeps, ["MISSING-99", "S2-01"]);
    assert.deepEqual(
      res.items.find((i) => i.id === "S1-01")?.ignoredDeps,
      ["MISSING-99", "S2-01"],
    );
  });

  it("detects dependency cycles deterministically without hanging", () => {
    const board = makeBoard([
      { id: "S1-01", state: "dev", points: 2, deps: ["S1-02"] },
      { id: "S1-02", state: "ready", points: 3, deps: ["S1-01"] },
      { id: "S1-03", state: "done", points: 4, deps: [] },
    ]);

    const res = computeBoardCriticalPath(board);
    assert.equal(res.ok, false);
    assert.equal(res.hasCycle, true);
    assert.deepEqual(res.criticalPath, []);
    assert.equal(res.projectDuration, 0);
    assert.equal(res.cycles.length, 1);
    assert.deepEqual(res.cycles[0], ["S1-01", "S1-02", "S1-01"]);
    // EVM still reflects planned/earned points
    assert.equal(res.evm.plannedPoints, 9);
    assert.equal(res.evm.earnedPoints, 4);
    assert.equal(res.evm.remainingPoints, 5);
  });

  it("wires read-only boardCriticalPath engine, MCP board op=critical_path, app_get_board, and CLI --json", async () => {
    const projDir = path.join(tmpRoot, "cpm-proj");
    const boardPath = path.join(projDir, "pipeline", "board.json");
    await initBoardFile(boardPath, { projectId: "cpm-proj", sprintId: "S1" });

    const seededBoard = makeBoard([
      { id: "S1-01", state: "done", points: 2, deps: [] },
      { id: "S1-02", state: "dev", points: 5, deps: ["S1-01"] },
      { id: "S1-03", state: "ready", points: 1, deps: ["S1-01"] },
      { id: "S1-04", state: "ready", points: 3, deps: ["S1-02", "S1-03"] },
    ]);
    await writeBoardAtomic(boardPath, seededBoard);
    const boardBefore = await fs.readFile(boardPath, "utf8");

    registerProject({
      id: "cpm-proj",
      root: projDir,
      title: "CPM Demo",
      setDefault: true,
    });
    const project = resolveProject("cpm-proj");

    // 1. Engine direct call (read-only)
    const engineRes = await boardCriticalPath({ project });
    assert.equal(engineRes.data.ok, true);
    assert.deepEqual(engineRes.data.criticalPath, ["S1-02", "S1-04"]);
    assert.equal(engineRes.data.criticalRemainingPoints, 8);
    assert.equal(engineRes.data.evm.earnedPoints, 2);
    assert.match(engineRes.text, /Critical Path \(S1\): S1-02 -> S1-04/);

    // 2. MCP tools/list keeps existing board tool (no new top-level MCP tool) and adds op=critical_path
    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpRoot, "agg-brain"),
      claudeDir: path.join(tmpRoot, "agg-claude"),
      vscodeDir: path.join(tmpRoot, "agg-vscode"),
      copilotHomeDir: path.join(tmpRoot, "agg-cop"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [projDir],
    });
    const mcpOpts: Parameters<typeof handleJsonRpcMessage>[1] = {
      aggregator: agg,
      cwd: projDir,
      defaultProject: "cpm-proj",
    };

    try {
      const listResp = await handleJsonRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        mcpOpts,
      );
      const tools = (
        listResp?.result as {
          tools: Array<{
            name: string;
            inputSchema?: { properties?: { op?: { enum?: string[] } } };
          }>;
        }
      ).tools;
      const boardTool = tools.find((t) => t.name === "board");
      assert.ok(boardTool);
      assert.ok(
        boardTool.inputSchema?.properties?.op?.enum?.includes("critical_path"),
      );
      assert.equal(
        tools.some((t) => t.name === "critical_path" || t.name === "board_cpm"),
        false,
      );

      // 3. MCP board { op: "critical_path" }
      const callResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "critical_path",
              project: "cpm-proj",
              includeDone: true,
              bottleneckThreshold: 2,
            },
          },
        },
        mcpOpts,
      );
      const callRes = callResp?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      assert.notEqual(callRes.isError, true);
      const text = callRes.content[0]?.text ?? "";
      assert.match(text, /Critical Path \(S1\): S1-02 -> S1-04/);
      const jsonMatch = /```json\n([\s\S]+?)\n```/.exec(text);
      assert.ok(jsonMatch?.[1]);
      const parsedMcpReport = JSON.parse(jsonMatch[1]) as {
        criticalRemainingPoints: number;
        items: Array<{ id: string }>;
      };
      assert.equal(parsedMcpReport.criticalRemainingPoints, 8);
      assert.equal(parsedMcpReport.items.some((i) => i.id === "S1-01"), true);

      // 4. app_get_board omits criticalPath when projectDesign is not enabled
      const appResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "app_get_board",
            arguments: { project: "cpm-proj" },
          },
        },
        mcpOpts,
      );
      const appStructured = (
        appResp?.result as { structuredContent?: Record<string, unknown> }
      ).structuredContent;
      assert.equal(appStructured?.criticalPath, undefined);
    } finally {
      agg.dispose();
    }

    // 5. CLI `agent-studio board critical-path --json`
    const cliStdout = execFileSync(
      process.execPath,
      [
        CLI_ENTRY,
        "board",
        "critical-path",
        "--project",
        "cpm-proj",
        "--include-done",
        "--bottleneck-threshold",
        "2",
        "--json",
      ],
      {
        cwd: projDir,
        env: { ...process.env },
        encoding: "utf8",
      },
    );
    const cliParsed = JSON.parse(cliStdout) as {
      ok: boolean;
      bottleneckThreshold: number;
      criticalPath: string[];
      evm: { earnedPoints: number; plannedPoints: number };
      items: Array<{ id: string }>;
    };
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.bottleneckThreshold, 2);
    assert.deepEqual(cliParsed.criticalPath, ["S1-02", "S1-04"]);
    assert.equal(cliParsed.evm.earnedPoints, 2);
    assert.equal(cliParsed.evm.plannedPoints, 11);
    assert.equal(cliParsed.items.some((i) => i.id === "S1-01"), true);

    // Confirm board.json was never mutated
    const boardAfter = await fs.readFile(boardPath, "utf8");
    assert.equal(boardAfter, boardBefore);
  });
});
