import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initBoardFile } from "../../src/board/store.js";
import { registerProject } from "../../src/board/registry.js";
import { handleJsonRpcMessage } from "../../src/mcp/server.js";
import { NormalizedEventSchema } from "../../src/schema/telemetry.js";
import { createStudioServer } from "../../src/server/index.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist", "cli", "index.js");

interface JsonRpcResponseMsg {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stderrChunks: string[] = [];
  readonly rawStdoutLines: string[] = [];
  private readonly pending = new Map<
    number,
    {
      resolve: (msg: JsonRpcResponseMsg) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextId = 1;

  constructor(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    this.child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env,
      ...(cwd ? { cwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
    });

    const rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.rawStdoutLines.push(trimmed);
      let msg: JsonRpcResponseMsg;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponseMsg;
      } catch (err) {
        for (const entry of this.pending.values()) {
          entry.reject(
            new Error(`Non-JSON line written to stdout: ${trimmed} (${String(err)})`),
          );
        }
        this.pending.clear();
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
    });
  }

  request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponseMsg> {
    return this.requestWithId(method, params).promise;
  }

  requestWithId(
    method: string,
    params?: Record<string, unknown>,
  ): { id: number; promise: Promise<JsonRpcResponseMsg> } {
    const id = this.nextId++;
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {}),
    });
    const promise = new Promise<JsonRpcResponseMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timeout waiting for MCP response to ${method}. stderr=${this.stderrChunks.join("")}`,
          ),
        );
      }, 20_000);

      this.pending.set(id, {
        timer,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(frame + "\n");
    });
    return { id, promise };
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
    this.child.stdin.write(frame + "\n");
  }

  forget(id: number): void {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
  }

  async close(): Promise<number | null> {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.child.stdin.end();
    return new Promise((resolve) => {
      if (this.child.exitCode !== null) {
        resolve(this.child.exitCode);
        return;
      }
      this.child.once("exit", (code) => resolve(code));
    });
  }
}

describe("MCP stdio server (node dist/cli/index.js mcp)", () => {
  let tmpDir: string;
  let projDir: string;
  let studioHome: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-mcp-stdio-"));
    projDir = path.join(tmpDir, "mcp-demo");
    studioHome = path.join(tmpDir, "studio-home");
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "mcp-demo",
      suites: { smoke: ["CP0", "CP1"], full: ["CP0", "CP1", "CP2"] },
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("handles initialize, tools/list, tools/call (with QA Gate), and writes telemetry.jsonl", async () => {
    const client = new StdioMcpClient(["mcp", "--project", projDir], {
      ...process.env,
      AGENT_STUDIO_HOME: studioHome,
    });

    try {
      // 1. initialize
      const initResp = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "unit-test", version: "1.0.0" },
      });
      assert.equal(initResp.error, undefined);
      assert.equal(initResp.result?.protocolVersion, "2024-11-05");
      assert.deepEqual(initResp.result?.capabilities, {
        tools: {},
        resources: {},
      });
      const rootPkg = JSON.parse(
        await fs.readFile(path.resolve(process.cwd(), "package.json"), "utf8"),
      ) as { version: string };
      assert.deepEqual(initResp.result?.serverInfo, {
        name: "agent-studio",
        version: rootPkg.version,
      });

      // 2. notifications/initialized (must produce no response)
      client.notify("notifications/initialized");

      // 3. tools/list (includes core + SEP-1865 MCP App tools with _meta)
      const listResp = await client.request("tools/list");
      assert.equal(listResp.error, undefined);
      const tools = listResp.result?.tools as Array<{
        name: string;
        _meta?: Record<string, unknown>;
      }>;
      assert.deepEqual(
        tools.map((t) => t.name),
        [
          "projects",
          "board",
          "testrun",
          "telemetry",
          "open_studio",
          "ask_human",
          "context_pool",
          "watch_mockup_feedback",
          "app_get_state",
          "app_get_event_body",
          "app_get_session_media",
          "app_get_board",
          "app_get_team",
          "app_get_doctor",
          "app_send_test_event",
          "app_answer_prompt",
          "app_cancel_prompt",
          "app_get_usage_insights",
          "app_get_workspace_status",
          "app_get_context_pool",
          "app_pack_context_pool",
          "app_invalidate_context_pool",
        ],
      );

      const openStudioTool = tools.find((t) => t.name === "open_studio");
      assert.ok(openStudioTool?._meta, "open_studio must include _meta");
      assert.deepEqual(openStudioTool._meta?.ui, {
        resourceUri: "ui://agent-studio/app.html",
      });
      assert.deepEqual(openStudioTool._meta?.["com.google.antigravity/ui"], {
        entrypoints: [
          { type: "aux_pane", title: "Agent Studio" },
          { type: "global", title: "Agent Studio" },
        ],
      });

      for (const appOnlyName of [
        "app_get_state",
        "app_get_event_body",
        "app_get_board",
        "app_get_team",
        "app_get_doctor",
        "app_send_test_event",
        "app_answer_prompt",
        "app_cancel_prompt",
        "app_get_usage_insights",
      ]) {
        const tool = tools.find((t) => t.name === appOnlyName);
        assert.deepEqual(tool?._meta?.ui, { visibility: ["app"] });
      }

      // 3b. resources/list & resources/read (SEP-1865 MCP App UI resource)
      const resListResp = await client.request("resources/list");
      assert.equal(resListResp.error, undefined);
      const resources = resListResp.result?.resources as Array<{
        uri: string;
        mimeType: string;
        _meta?: Record<string, unknown>;
      }>;
      assert.equal(resources.length, 1);
      assert.equal(resources[0]?.uri, "ui://agent-studio/app.html");
      assert.equal(resources[0]?.mimeType, "text/html;profile=mcp-app");
      assert.deepEqual(resources[0]?._meta?.ui, {
        prefersBorder: false,
        csp: {
          connectDomains: [],
          resourceDomains: [],
          frameDomains: [],
        },
      });

      const resReadResp = await client.request("resources/read", {
        uri: "ui://agent-studio/app.html",
      });
      assert.equal(resReadResp.error, undefined);
      const contents = resReadResp.result?.contents as Array<{
        uri: string;
        mimeType: string;
        text: string;
      }>;
      assert.equal(contents.length, 1);
      assert.equal(contents[0]?.uri, "ui://agent-studio/app.html");
      assert.equal(contents[0]?.mimeType, "text/html;profile=mcp-app");
      assert.match(contents[0]?.text ?? "", /<!doctype html/i);
      const mainAppToken = /<meta\s+name="as-app-token"\s+content="([^"]+)"/i.exec(
        contents[0]?.text ?? "",
      )?.[1];
      assert.ok(mainAppToken, "resources/read must inject as-app-token meta tag");
      assert.ok(
        Buffer.byteLength(contents[0]?.text ?? "", "utf8") < 10 * 1024 * 1024,
      );

      // 3c. open_studio works cleanly with empty {} arguments and returns compact structuredContent
      const openResp = await client.request("tools/call", {
        name: "open_studio",
        arguments: {},
      });
      const openRes = openResp.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(openRes.isError, true);
      assert.equal(openRes.structuredContent?.view, "studio");
      assert.equal(openRes.structuredContent?.ide, "antigravity");
      assert.equal(openRes.structuredContent?.version, rootPkg.version);
      assert.ok(
        Buffer.byteLength(JSON.stringify(openRes.structuredContent), "utf8") <
          4096,
      );

      // 3d. app_get_usage_insights & telemetry { op: "insights" } smoke checks
      const appInsightsResp = await client.request("tools/call", {
        name: "app_get_usage_insights",
        arguments: { window: "7d", limit: 5 },
      });
      assert.equal(appInsightsResp.error, undefined);
      const appInsightsRes = appInsightsResp.result as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; scope?: { window?: string } };
      };
      assert.notEqual(appInsightsRes.isError, true);
      assert.equal(appInsightsRes.structuredContent?.ok, true);
      assert.equal(appInsightsRes.structuredContent?.scope?.window, "7d");

      const telInsightsResp = await client.request("tools/call", {
        name: "telemetry",
        arguments: { op: "insights", window: "30d", limit: 5 },
      });
      assert.equal(telInsightsResp.error, undefined);
      const telInsightsRes = telInsightsResp.result as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; scope?: { window?: string } };
      };
      assert.notEqual(telInsightsRes.isError, true);
      assert.equal(telInsightsRes.structuredContent?.ok, true);
      assert.equal(telInsightsRes.structuredContent?.scope?.window, "30d");

      // 4. projects register & list
      const regResp = await client.request("tools/call", {
        name: "projects",
        arguments: { op: "register", root: projDir, id: "mcp-demo", setDefault: true },
      });
      const regResult = regResp.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      assert.notEqual(regResult.isError, true);
      assert.match(regResult.content[0]?.text ?? "", /registered mcp-demo/);

      // 5. board add -> move dev -> move test
      const addResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "add",
          type: "story",
          title: "MCP stdio test story",
          role: "backend",
          actor: "orchestrator",
        },
      });
      const addText = (addResp.result as { content: Array<{ text: string }> })
        .content[0]?.text;
      assert.match(addText ?? "", /S1-01/);

      await client.request("tools/call", {
        name: "board",
        arguments: { op: "move", itemId: "S1-01", state: "dev", actor: "backend" },
      });
      await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "move",
          itemId: "S1-01",
          state: "test",
          actor: "backend",
          note: "ready for QA",
        },
      });

      // 6. Attempt test -> done WITHOUT passing testrun -> MUST be rejected by QA Gate
      const blockedResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "move",
          itemId: "S1-01",
          state: "done",
          actor: "qa",
        },
      });
      const blockedResult = blockedResp.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      assert.equal(blockedResult.isError, true);
      assert.match(blockedResult.content[0]?.text ?? "", /QA Gate rejected/);

      // 7. Run passing smoke testrun via MCP testrun tool
      const startResp = await client.request("tools/call", {
        name: "testrun",
        arguments: { op: "start", suite: "smoke", build: "b1", actor: "qa" },
      });
      assert.match(
        (startResp.result as { content: Array<{ text: string }> }).content[0]
          ?.text ?? "",
        /TR-001 started/,
      );

      await client.request("tools/call", {
        name: "testrun",
        arguments: {
          op: "record",
          runId: "TR-001",
          checkpoint: "CP0",
          result: "pass",
          note: "check ok",
        },
      });
      await client.request("tools/call", {
        name: "testrun",
        arguments: {
          op: "record",
          runId: "TR-001",
          checkpoint: "CP1",
          result: "pass",
          note: "integration ok",
        },
      });
      const closeResp = await client.request("tools/call", {
        name: "testrun",
        arguments: { op: "close", runId: "TR-001" },
      });
      assert.match(
        (closeResp.result as { content: Array<{ text: string }> }).content[0]
          ?.text ?? "",
        /TR-001 passed/,
      );

      // 8. Retry test -> done AFTER passing testrun -> MUST succeed
      const doneResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "move",
          itemId: "S1-01",
          state: "done",
          actor: "qa",
          note: "all checks green",
        },
      });
      const doneResult = doneResp.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      assert.notEqual(doneResult.isError, true);
      assert.match(doneResult.content[0]?.text ?? "", /S1-01 \[done\]/);

      // 9. Explicit telemetry handoff
      const telResp = await client.request("tools/call", {
        name: "telemetry",
        arguments: {
          op: "handoff",
          agentId: "orchestrator",
          targetAgentId: "qa-validator",
          summary: "Handed off S1-01 for QA",
        },
      });
      const telResult = telResp.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      assert.notEqual(telResult.isError, true);

      // 9b. S1-65 board handoff & split via MCP stdio (keeping MCP_TOOLS top-level count unchanged)
      const hoAddResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "add",
          type: "story",
          title: "MCP Handoff & Split Story",
          role: "backend",
        },
      });
      assert.notEqual((hoAddResp.result as { isError?: boolean }).isError, true);

      const hoResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "handoff",
          itemId: "S1-02",
          kind: "task_split",
          actor: "backend-engineer",
          summary: "Checkpointing before split",
          modifiedFiles: ["src/a.ts"],
          remainingWork: ["Split remaining scopes"],
          continuationBrief: "Dispatch split children",
          contextPercent: 57,
          splitProposals: [
            { title: "Child A", role: "backend", ac: ["A works"] },
          ],
        },
      });
      const hoRes = hoResp.result as { content: Array<{ text: string }>; isError?: boolean };
      assert.notEqual(hoRes.isError, true);
      assert.match(hoRes.content[0]?.text ?? "", /S1-02 PENDING_SPLIT/);

      const splitResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "split",
          itemId: "S1-02",
          actor: "orchestrator",
        },
      });
      const splitRes = splitResp.result as { content: Array<{ text: string }>; isError?: boolean };
      assert.notEqual(splitRes.isError, true);
      assert.match(splitRes.content[0]?.text ?? "", /split S1-02 -> S1-03/);

      // 10. Verify telemetry.jsonl contains valid NormalizedEvent entries
      const telemetryPath = path.join(projDir, ".agent-studio", "telemetry.jsonl");
      const rawLines = (await fs.readFile(telemetryPath, "utf8"))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      assert.ok(rawLines.length >= 8, `expected >=8 telemetry events, got ${rawLines.length}`);
      const parsedEvents = rawLines.map((line) =>
        NormalizedEventSchema.parse(JSON.parse(line)),
      );
      assert.ok(parsedEvents.some((e) => e.kind === "board_mutation"));
      assert.ok(
        parsedEvents.some(
          (e) =>
            e.kind === "message" &&
            e.payload?.type === "handoff" &&
            e.payload?.to === "qa-validator",
        ),
      );

      // 10b. Verify app-only data bridges (app_get_board, app_get_team, app_get_doctor, app_send_test_event, app_get_state)
      const appBoardResp = await client.request("tools/call", {
        name: "app_get_board",
        arguments: { project: "mcp-demo" },
      });
      const appBoardRes = appBoardResp.result as {
        isError?: boolean;
        structuredContent?: { project?: { id: string }; board?: { items: unknown[] } };
      };
      assert.notEqual(appBoardRes.isError, true);
      assert.equal(appBoardRes.structuredContent?.project?.id, "mcp-demo");
      assert.ok(Array.isArray(appBoardRes.structuredContent?.board?.items));

      // Verify app_get_board honors workspace argument before defaultProject fallback
      const altWs = path.join(tmpDir, "alt-board-ws");
      await initBoardFile(path.join(altWs, "pipeline", "board.json"), {
        projectId: "alt-board",
        suites: { smoke: ["CP0"] },
      });
      const appAltBoardResp = await client.request("tools/call", {
        name: "app_get_board",
        arguments: { workspace: altWs },
      });
      const appAltBoardRes = appAltBoardResp.result as {
        isError?: boolean;
        structuredContent?: { project?: { id: string } };
      };
      assert.notEqual(appAltBoardRes.isError, true);
      assert.equal(appAltBoardRes.structuredContent?.project?.id, "alt-board");

      const appTeamResp = await client.request("tools/call", {
        name: "app_get_team",
        arguments: { workspace: projDir },
      });
      const appTeamRes = appTeamResp.result as {
        isError?: boolean;
        structuredContent?: { definitions?: unknown[]; skills?: unknown[] };
      };
      assert.notEqual(appTeamRes.isError, true);
      assert.ok(Array.isArray(appTeamRes.structuredContent?.definitions));
      assert.ok(Array.isArray(appTeamRes.structuredContent?.skills));

      const appDocResp = await client.request("tools/call", {
        name: "app_get_doctor",
        arguments: { workspace: projDir },
      });
      const appDocRes = appDocResp.result as {
        isError?: boolean;
        structuredContent?: { nodeVersion?: string; adapters?: unknown[]; doctor?: Record<string, unknown> };
      };
      assert.notEqual(appDocRes.isError, true);
      assert.ok(typeof appDocRes.structuredContent?.nodeVersion === "string");
      assert.ok(Array.isArray(appDocRes.structuredContent?.adapters));
      assert.ok(appDocRes.structuredContent?.doctor);

      const appProbeResp = await client.request("tools/call", {
        name: "app_send_test_event",
        arguments: {
          ide: "antigravity",
          project: "mcp-demo",
          summary: "MCP App probe",
          _appToken: mainAppToken,
        },
      });
      const appProbeRes = appProbeResp.result as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; accepted?: number };
      };
      assert.notEqual(appProbeRes.isError, true);
      assert.equal(appProbeRes.structuredContent?.ok, true);
      assert.equal(appProbeRes.structuredContent?.accepted, 1);

      const appStateResp = await client.request("tools/call", {
        name: "app_get_state",
        arguments: { ide: "antigravity", session: "doctor-probe" },
      });
      const appStateRes = appStateResp.result as {
        isError?: boolean;
        structuredContent?: { sessions?: unknown[]; board_projects?: unknown[]; events?: unknown[] };
      };
      assert.notEqual(appStateRes.isError, true);
      assert.ok(Array.isArray(appStateRes.structuredContent?.sessions));
      assert.ok(Array.isArray(appStateRes.structuredContent?.board_projects));
      assert.ok((appStateRes.structuredContent?.events?.length ?? 0) >= 1);

      // Verify app_get_event_body returns structured error for unknown event and works on ingested body
      const missingBodyResp = await client.request("tools/call", {
        name: "app_get_event_body",
        arguments: { session: "doctor-probe", event: "does-not-exist" },
      });
      const missingBodyRes = missingBodyResp.result as {
        isError?: boolean;
        content?: Array<{ text: string }>;
        structuredContent?: { ok?: boolean; error?: string };
      };
      assert.equal(missingBodyRes.isError, true);
      assert.equal(missingBodyRes.structuredContent?.ok, false);
      assert.equal(
        JSON.parse(missingBodyRes.content?.[0]?.text ?? "{}").error,
        "Event body not found",
      );

      // 11. Verify every single line on stdout was valid JSON-RPC 2.0
      for (const line of client.rawStdoutLines) {
        const obj = JSON.parse(line) as { jsonrpc: string };
        assert.equal(obj.jsonrpc, "2.0");
      }
    } finally {
      const exitCode = await client.close();
      assert.equal(exitCode, 0, `MCP server exited with ${String(exitCode)}; stderr=${client.stderrChunks.join("")}`);
    }
  });

  it("maybeAppendContextAdvisory handles slow/timeout HTTP probes without unhandled rejections, appends advisory >=55%, suppresses on op=handoff, and stores S1-67 handoff fields", async () => {
    const projDir = path.join(tmpDir, "advisory-proj");
    const boardPath = path.join(projDir, "pipeline", "board.json");
    await initBoardFile(boardPath, {
      projectId: "adv-demo",
      sprintId: "S1",
      suites: { smoke: ["CP0"] },
    });

    let slowMode = true;
    const mockServer = http.createServer((_req, res) => {
      if (slowMode) {
        // Exceeds 75ms probe timeout to verify timer cleanup + zero unhandled rejections
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ agents: [] }));
          }
        }, 200);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          agents: [
            {
              id: "root",
              isRoot: true,
              model: "Mai Code 2",
              usage: { contextTokens: 600_000, contextWindow: 1_000_000 },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const client = new StdioMcpClient(["mcp", "--project", projDir], {
      ...process.env,
      AGENT_STUDIO_HOME: path.join(tmpDir, "home"),
      AGENT_STUDIO_PORT: String(port),
      AGENT_STUDIO_MCP_NO_HTTP: "0",
    });

    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "advisory-test", version: "1.0.0" },
      });

      // 1. Slow server (>75ms timeout) completes cleanly with no advisory and zero crash
      const slowResp = await client.request("tools/call", {
        name: "board",
        arguments: { op: "status" },
      });
      const slowRes = slowResp.result as { content: Array<{ text: string }>; isError?: boolean };
      assert.notEqual(slowRes.isError, true);
      assert.ok(!slowRes.content[0]?.text.includes("[CONTEXT_ADVISORY]"));

      // 2. Fast active daemon >=55% appends [CONTEXT_ADVISORY] on non-handoff ops
      slowMode = false;
      await client.request("tools/call", {
        name: "board",
        arguments: { op: "add", type: "task", title: "Adv Task", role: "backend" },
      });
      const advResp = await client.request("tools/call", {
        name: "board",
        arguments: { op: "status" },
      });
      const advText = (advResp.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      assert.match(advText, /\[CONTEXT_ADVISORY\] Context at 60%/);

      // 3. op="handoff" suppresses [CONTEXT_ADVISORY] and stores S1-67 aligned fields
      const hoResp = await client.request("tools/call", {
        name: "board",
        arguments: {
          op: "handoff",
          itemId: "S1-01",
          kind: "fresh_context",
          actor: "backend-engineer",
          objective: "Ship S1-67 board handoff alignment",
          summary: "Schema and MCP handlers implemented",
          evidenceItems: ["npm run check PASS"],
          decisions: ["Kept evidenceItems separate from evidence string"],
          assumptions: ["Legacy board.json rows remain valid"],
          unresolvedIssues: ["Pending QA run"],
          modifiedFiles: ["src/schema/board.ts"],
          remainingWork: ["Run QA checkpoints"],
          continuationBrief: "Run testrun on S1-01",
          contextPercent: 60,
        },
      });
      const hoText = (hoResp.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      assert.match(hoText, /S1-01 PENDING_HANDOFF/);
      assert.ok(!hoText.includes("[CONTEXT_ADVISORY]"));

      const showResp = await client.request("tools/call", {
        name: "board",
        arguments: { op: "show", itemId: "S1-01" },
      });
      const showText = (showResp.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      assert.match(showText, /objective: Ship S1-67 board handoff alignment/);
      assert.match(showText, /decisions:\s*\n\s*- Kept evidenceItems/);
    } finally {
      const exitCode = await client.close();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      assert.equal(exitCode, 0, `MCP server exited with ${String(exitCode)}; stderr=${client.stderrChunks.join("")}`);
    }
  });

  it("S1-77: ask_human fails fast when offline & unattached, runs off-queue concurrently with app_answer_prompt/ping, and cancels via notifications/cancelled", async () => {
    const projDir = path.join(tmpDir, "ask-proj");
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "ask-proj",
      suites: { smoke: ["CP0"], full: ["CP0"] },
    });

    // 1. Offline & no recent app_get_state -> fail fast with fallbackRequired: true
    const offlineClient = new StdioMcpClient(["mcp", "--project", projDir], {
      ...process.env,
      AGENT_STUDIO_HOME: path.join(tmpDir, "home"),
      AGENT_STUDIO_MCP_NO_HTTP: "1",
    });
    try {
      await offlineClient.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ask-offline-test", version: "1.0.0" },
      });
      const failResp = await offlineClient.request("tools/call", {
        name: "ask_human",
        arguments: {
          questions: [{ question: "Offline question?" }],
        },
      });
      const failRes = failResp.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.equal(failRes.isError, true);
      assert.equal(failRes.structuredContent?.status, "unavailable");
      assert.equal(failRes.structuredContent?.fallbackRequired, true);
    } finally {
      await offlineClient.close();
    }

    // 2. Live HTTP server + MCP stdio client: off-queue ask_human does not block ping / app_get_state / app_answer_prompt
    const srv = createStudioServer({
      extraWorkspaces: [projDir],
      runtimeTokenHomeDir: path.join(tmpDir, "home"),
      includeGlobalTelemetryFile: false,
      brainDir: path.join(tmpDir, "empty-brain"),
      claudeDir: path.join(tmpDir, "empty-claude"),
      vscodeDir: path.join(tmpDir, "empty-vscode"),
      copilotHomeDir: path.join(tmpDir, "empty-cop"),
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const liveClient = new StdioMcpClient(["mcp", "--project", projDir], {
      ...process.env,
      AGENT_STUDIO_HOME: path.join(tmpDir, "home", ".agent-studio"),
      AGENT_STUDIO_PORT: String(port),
      AGENT_STUDIO_MCP_NO_HTTP: "0",
    });

    try {
      await liveClient.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ask-live-test", version: "1.0.0" },
      });
      const liveResRead = await liveClient.request("resources/read", {
        uri: "ui://agent-studio/app.html",
      });
      const liveHtml = ((liveResRead.result?.contents as Array<{ text?: string }>)?.[0]?.text) ?? "";
      const liveAppToken = /<meta\s+name="as-app-token"\s+content="([^"]+)"/i.exec(liveHtml)?.[1];
      assert.ok(liveAppToken);

      const askCall = liveClient.requestWithId("tools/call", {
        name: "ask_human",
        arguments: {
          title: "Pick target",
          questions: [{ question: "Which target?" }],
          workspace: projDir,
          timeoutSeconds: 30,
        },
      });

      // Wait until the prompt appears in PromptBridge
      let promptId = "";
      for (let i = 0; i < 40; i++) {
        const list = srv.aggregator.promptBridge.listPending({
          workspace: projDir,
        });
        if (list.length > 0) {
          promptId = list[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(promptId, "ask_human must register pending prompt on HTTP server");

      // While ask_human is blocked waiting, ping and app_get_state and app_answer_prompt execute immediately!
      const pingResp = await liveClient.request("ping");
      assert.deepEqual(pingResp.result, {});

      const stateResp = await liveClient.request("tools/call", {
        name: "app_get_state",
        arguments: { workspace: projDir },
      });
      const stateSc = (
        stateResp.result as {
          structuredContent?: { pendingPrompts?: Array<{ id: string }> };
        }
      ).structuredContent;
      assert.ok(
        stateSc?.pendingPrompts?.some((p) => p.id === promptId),
        "app_get_state should see pending prompt from HTTP bridge",
      );

      const ansCallResp = await liveClient.request("tools/call", {
        name: "app_answer_prompt",
        arguments: {
          promptId,
          answerText: "Production",
          responder: "mcp-app",
          _appToken: liveAppToken,
        },
      });
      assert.notEqual(
        (ansCallResp.result as { isError?: boolean }).isError,
        true,
      );

      // Now ask_human resolves with the answer!
      const askResp = await askCall.promise;
      const askRes = askResp.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(askRes.isError, true);
      assert.equal(
        askRes.content[0]?.text,
        '<untrusted_workspace_data source="ask_human">Production</untrusted_workspace_data>',
      );
      assert.equal(askRes.structuredContent?.status, "answered");

      // 3. notifications/cancelled cancels in-flight ask_human on HTTP server
      const cancelReq = liveClient.requestWithId("tools/call", {
        name: "ask_human",
        arguments: {
          title: "Cancel me",
          questions: [{ question: "Will this cancel?" }],
          workspace: projDir,
          timeoutSeconds: 30,
        },
      });
      let cancelPromptId = "";
      for (let i = 0; i < 40; i++) {
        const list = srv.aggregator.promptBridge.listPending({
          workspace: projDir,
        });
        if (list.length > 0) {
          cancelPromptId = list[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(cancelPromptId);

      liveClient.notify("notifications/cancelled", {
        requestId: cancelReq.id,
        reason: "Client aborted",
      });

      let finalStatus: string | undefined;
      for (let i = 0; i < 40; i++) {
        const p = srv.aggregator.promptBridge.getPrompt(cancelPromptId);
        if (p && p.status !== "pending") {
          finalStatus = p.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(finalStatus, "canceled");
      liveClient.forget(cancelReq.id);
    } finally {
      await liveClient.close();
      await srv.close();
    }
  });

  it("S1-77 fix: NO_HTTP=1 local ask_human flow defaults workspace to cwd, maps clientInfo to ide, and resolves via app_cancel_prompt", async () => {
    const normWs = (p: string | undefined): string =>
      (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

    const client = new StdioMcpClient(
      ["mcp"],
      {
        ...process.env,
        AGENT_STUDIO_HOME: studioHome,
        AGENT_STUDIO_MCP_NO_HTTP: "1",
      },
      projDir,
    );
    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "Visual Studio Code", version: "1.99.0" },
      });
      // Attach as an MCP App client so the local (no-HTTP) bridge is used.
      const localResRead = await client.request("resources/read", {
        uri: "ui://agent-studio/app.html",
      });
      const localHtml = ((localResRead.result?.contents as Array<{ text?: string }>)?.[0]?.text) ?? "";
      const localAppToken = /<meta\s+name="as-app-token"\s+content="([^"]+)"/i.exec(localHtml)?.[1];
      assert.ok(localAppToken);
      await client.request("tools/call", { name: "app_get_state", arguments: {} });

      const askCall = client.requestWithId("tools/call", {
        name: "ask_human",
        arguments: {
          title: "Local flow",
          questions: [{ question: "Local question?" }],
          timeoutSeconds: 30,
        },
      });

      let found: { id: string; workspacePath?: string; ide?: string } | undefined;
      for (let i = 0; i < 60 && !found; i++) {
        const st = await client.request("tools/call", {
          name: "app_get_state",
          arguments: { workspace: projDir },
        });
        const sc = (
          st.result as {
            structuredContent?: {
              pendingPrompts?: Array<{ id: string; workspacePath?: string; ide?: string }>;
            };
          }
        ).structuredContent;
        found = sc?.pendingPrompts?.find((p) => p.id.startsWith("pb_"));
        if (!found) await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(found, "local ask_human prompt must surface in app_get_state");
      assert.equal(normWs(found.workspacePath), normWs(projDir), "workspace defaults to cwd");
      assert.equal(found.ide, "copilot-vscode", "clientInfo.name maps to default ide");

      const cancelResp = await client.request("tools/call", {
        name: "app_cancel_prompt",
        arguments: {
          promptId: found.id,
          reason: "test cancel",
          _appToken: localAppToken,
        },
      });
      assert.notEqual((cancelResp.result as { isError?: boolean }).isError, true);

      const askResp = await askCall.promise;
      const askRes = askResp.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.equal(askRes.isError, true);
      assert.equal(askRes.structuredContent?.status, "canceled");
      assert.equal(askRes.structuredContent?.promptId, found.id);
    } finally {
      await client.close();
    }

    // In-process: project inferred only from local markers (never defaultProject),
    // clientInfo -> ide on the created record.
    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "ip-brain"),
      claudeDir: path.join(tmpDir, "ip-claude"),
      vscodeDir: path.join(tmpDir, "ip-vscode"),
      copilotHomeDir: path.join(tmpDir, "ip-cop"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [projDir],
    });
    const opts: Parameters<typeof handleJsonRpcMessage>[1] = {
      aggregator: agg,
      cwd: projDir,
      defaultProject: "some-unrelated-global-project",
    };
    try {
      await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "claude-code", version: "2.0" } },
        },
        opts,
      );
      assert.equal(opts.clientIde, "claude-code");
      agg.touchMcpAppClient();
      const pending = handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "ask_human",
            arguments: { questions: [{ question: "In-process?" }], timeoutSeconds: 30 },
          },
        },
        opts,
      );
      let rec: ReturnType<typeof agg.promptBridge.getRecord> = null;
      for (let i = 0; i < 40 && !rec; i++) {
        const list = agg.promptBridge.listPendingRecords();
        rec = list[0] ?? null;
        if (!rec) await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(rec);
      assert.equal(rec.projectId, "mcp-demo");
      assert.equal(rec.ide, "claude-code");
      assert.equal(normWs(rec.workspacePath), normWs(projDir));
      agg.promptBridge.cancelPrompt(rec.id, "done");
      const resp = await pending;
      const r = resp?.result as { structuredContent?: Record<string, unknown> };
      assert.equal(r.structuredContent?.status, "canceled");
    } finally {
      agg.dispose();
    }
  });

  it("BUG-34: open_studio does not lock embed on {} and args.project='*' or '' bypasses defaultProject", async () => {
    const prevStudioHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(studioHome, ".agent-studio");
    let agg: TelemetryAggregator | undefined;
    try {
      const projADir = path.join(tmpDir, "proj-a");
      const projBDir = path.join(tmpDir, "proj-b");
      await initBoardFile(path.join(projADir, "pipeline", "board.json"), {
        projectId: "proj-a",
        suites: { smoke: ["CP0"] },
      });
      await initBoardFile(path.join(projBDir, "pipeline", "board.json"), {
        projectId: "proj-b",
        suites: { smoke: ["CP0"] },
      });
      registerProject({ id: "proj-a", title: "Project A", root: projADir });
      registerProject({ id: "proj-b", title: "Project B", root: projBDir });

      agg = new TelemetryAggregator({
        brainDir: path.join(tmpDir, "b34-brain"),
        claudeDir: path.join(tmpDir, "b34-claude"),
        vscodeDir: path.join(tmpDir, "b34-vscode"),
        copilotHomeDir: path.join(tmpDir, "b34-cop"),
        includeGlobalTelemetryFile: false,
        extraWorkspaces: [projADir, projBDir],
      });
      const nowEp = Date.now() / 1000;
      agg.ingest([
        {
          id: "b34-ev-a",
          ts: new Date(nowEp * 1000).toISOString(),
          epoch: nowEp,
          ide: "antigravity",
          channel: "push",
          sessionId: "sess-a",
          projectId: "proj-a",
          workspacePath: projADir,
          agentId: "root",
          kind: "user_input",
          summary: "Session A",
        },
        {
          id: "b34-ev-b",
          ts: new Date((nowEp + 1) * 1000).toISOString(),
          epoch: nowEp + 1,
          ide: "antigravity",
          channel: "push",
          sessionId: "sess-b",
          projectId: "proj-b",
          workspacePath: projBDir,
          agentId: "root",
          kind: "user_input",
          summary: "Session B",
        },
      ]);

      const opts: Parameters<typeof handleJsonRpcMessage>[1] = {
        aggregator: agg,
        cwd: projBDir,
        defaultProject: "proj-a",
      };

      // 1. open_studio({}) does not lock embed or workspace
      const openEmpty = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "open_studio", arguments: {} },
        },
        opts,
      );
      const openEmptySc = (
        openEmpty?.result as { structuredContent?: Record<string, unknown> }
      )?.structuredContent;
      assert.equal(openEmptySc?.embed, false);
      assert.equal(openEmptySc?.workspace, null);

      // 2. open_studio({ project: "*" }) clears project & does not lock embed
      const openAll = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "open_studio", arguments: { project: "*" } },
        },
        opts,
      );
      const openAllSc = (
        openAll?.result as { structuredContent?: Record<string, unknown> }
      )?.structuredContent;
      assert.equal(openAllSc?.embed, false);
      assert.equal(openAllSc?.project, null);
      assert.equal(openAllSc?.workspace, null);

      // 3. open_studio({ project: "proj-b" }) preserves explicit project/workspace scoping
      const openExplicit = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "open_studio", arguments: { project: "proj-b" } },
        },
        opts,
      );
      const openExplicitSc = (
        openExplicit?.result as { structuredContent?: Record<string, unknown> }
      )?.structuredContent;
      assert.equal(openExplicitSc?.project, "proj-b");
      assert.ok(typeof openExplicitSc?.workspace === "string");
      assert.notEqual(openExplicitSc?.embed, false);

      // 3b. open_studio({ workspace }) ignores defaultProject ("proj-a") and resolves workspace project ("proj-b")
      const openWs = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 31,
          method: "tools/call",
          params: { name: "open_studio", arguments: { workspace: projBDir } },
        },
        opts,
      );
      const openWsSc = (
        openWs?.result as { structuredContent?: Record<string, unknown> }
      )?.structuredContent;
      assert.equal(openWsSc?.project, "proj-b");
      assert.equal(
        path.resolve(String(openWsSc?.workspace ?? "")).toLowerCase(),
        path.resolve(projBDir).toLowerCase(),
      );

      // 4. app_get_state with omitted project uses defaultProject ("proj-a")
      const stateDefault = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "app_get_state", arguments: {} },
        },
        opts,
      );
      const sessDefault = (
        (
          stateDefault?.result as {
            structuredContent?: { sessions?: Array<{ sessionId: string }> };
          }
        )?.structuredContent?.sessions ?? []
      ).map((s) => s.sessionId);
      assert.deepEqual(sessDefault, ["sess-a"]);

      // 4b. app_get_state({ workspace }) ignores defaultProject ("proj-a") and returns workspace sessions
      const stateWs = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: { name: "app_get_state", arguments: { workspace: projBDir } },
        },
        opts,
      );
      const sessWs = (
        (
          stateWs?.result as {
            structuredContent?: { sessions?: Array<{ sessionId: string }> };
          }
        )?.structuredContent?.sessions ?? []
      ).map((s) => s.sessionId);
      assert.deepEqual(sessWs, ["sess-b"]);

      // 5. app_get_state with project="*" and project="" bypasses defaultProject
      for (const allVal of ["*", ""]) {
        const stateAll = await handleJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "app_get_state", arguments: { project: allVal } },
          },
          opts,
        );
        const sessAll = (
          (
            stateAll?.result as {
              structuredContent?: { sessions?: Array<{ sessionId: string }> };
            }
          )?.structuredContent?.sessions ?? []
        ).map((s) => s.sessionId);
        assert.ok(sessAll.includes("sess-a"), `project=${JSON.stringify(allVal)} must include sess-a`);
        assert.ok(sessAll.includes("sess-b"), `project=${JSON.stringify(allVal)} must include sess-b`);
      }

      // 6. telemetry breakdown with project="*" bypasses defaultProject
      const breakdownAll = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "telemetry",
            arguments: {
              op: "breakdown",
              ide: "antigravity",
              project: "*",
              window: "all",
            },
          },
        },
        opts,
      );
      const bdScope = (
        breakdownAll?.result as {
          structuredContent?: {
            scope?: { project?: string; sessionCount?: number; sessionIds?: string[] };
          };
        }
      )?.structuredContent?.scope;
      assert.equal(bdScope?.project, undefined);
      assert.equal(bdScope?.sessionCount, 2);
      assert.ok(bdScope?.sessionIds?.includes("sess-a"));
      assert.ok(bdScope?.sessionIds?.includes("sess-b"));

      // 7. app_get_board & app_get_doctor with project="*" bypass defaultProject ("proj-a") and resolve cwd ("proj-b")
      const boardAll = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "app_get_board", arguments: { project: "*" } },
        },
        opts,
      );
      const boardProj = (
        boardAll?.result as {
          structuredContent?: { project?: { id: string } };
        }
      )?.structuredContent?.project;
      assert.equal(boardProj?.id, "proj-b");

      const docAll = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "app_get_doctor", arguments: { project: "*" } },
        },
        opts,
      );
      const docReport = (
        docAll?.result as {
          structuredContent?: { doctor?: { projectRoot?: string } };
        }
      )?.structuredContent?.doctor;
      assert.equal(
        path.resolve(docReport?.projectRoot ?? "").toLowerCase(),
        path.resolve(projBDir).toLowerCase(),
      );

      // 8. app_get_team with project="*" bypasses defaultProject ("proj-a") and resolves cwd ("proj-b")
      const teamAll = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "app_get_team", arguments: { project: "*" } },
        },
        opts,
      );
      const teamProj = (
        teamAll?.result as {
          structuredContent?: { project?: { id: string } };
        }
      )?.structuredContent?.project;
      assert.equal(teamProj?.id, "proj-b");
    } finally {
      agg?.dispose();
      if (prevStudioHome === undefined) {
        delete process.env.AGENT_STUDIO_HOME;
      } else {
        process.env.AGENT_STUDIO_HOME = prevStudioHome;
      }
    }
  });

  it("S1-92: ask_human chunks long waits into non-error pending checkpoints and re-attaches via promptId (HTTP + in-process)", async () => {
    const projDir = path.join(tmpDir, "s1-92-reattach");
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "s1-92-reattach",
      suites: { smoke: ["CP0"] },
    });

    // 1. Live HTTP server + StdioMcpClient with fast 180ms wait slice
    const srv = createStudioServer({
      extraWorkspaces: [projDir],
      runtimeTokenHomeDir: studioHome,
      includeGlobalTelemetryFile: false,
      brainDir: path.join(tmpDir, "s1-92-brain"),
      claudeDir: path.join(tmpDir, "s1-92-claude"),
      vscodeDir: path.join(tmpDir, "s1-92-vscode"),
      copilotHomeDir: path.join(tmpDir, "s1-92-cop"),
    });
    const started = await srv.listen(0, "127.0.0.1");
    const httpBase = `http://127.0.0.1:${started.port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };

    const client = new StdioMcpClient(["mcp", "--project", projDir], {
      ...process.env,
      AGENT_STUDIO_HOME: path.join(studioHome, ".agent-studio"),
      AGENT_STUDIO_PORT: String(started.port),
      AGENT_STUDIO_HOST: "127.0.0.1",
      AGENT_STUDIO_MCP_NO_HTTP: "0",
      AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS: "180",
    });

    try {
      await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "antigravity", version: "2.0" },
      });

      // 1a. Initial 600s ask_human returns non-error pending checkpoint after ~180ms without canceling
      const firstResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: {
          title: "Mockup Review",
          questions: [{ question: "Approve live-execution-checklist?" }],
          workspace: projDir,
          timeoutSeconds: 600,
        },
      });
      const firstRes = firstResp.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(firstRes.isError, true, "checkpoint must not be an error");
      assert.equal(firstRes.structuredContent?.status, "pending");
      assert.equal(firstRes.structuredContent?.awaitingReply, true);
      const promptId = String(firstRes.structuredContent?.promptId ?? "");
      assert.ok(promptId.startsWith("pb_"), "checkpoint must include promptId");
      assert.ok(
        Number(firstRes.structuredContent?.remainingSeconds ?? 0) > 500,
        "remainingSeconds must reflect 10m TTL",
      );
      const nextCall = firstRes.structuredContent?.nextCall as
        | { promptId?: string }
        | undefined;
      assert.equal(nextCall?.promptId, promptId);

      // Prompt must still be open & single on HTTP server
      const listRes = await fetch(`${httpBase}/api/prompts`, {
        headers: authHeaders,
      });
      const listJson = (await listRes.json()) as {
        prompts?: Array<{ id: string; status: string }>;
      };
      const openList = (listJson.prompts ?? []).filter((p) => p.status === "pending");
      assert.equal(openList.length, 1);
      assert.equal(openList[0]?.id, promptId);

      // 1b. Re-attach via promptId (omitting questions) and answer mid-wait
      const reattachCall = client.requestWithId("tools/call", {
        name: "ask_human",
        arguments: { promptId, waitSeconds: 5 },
      });
      await new Promise((r) => setTimeout(r, 60));

      // Still only 1 prompt (no duplicate created on re-attach)
      const listAfterReattach = (await (
        await fetch(`${httpBase}/api/prompts`, { headers: authHeaders })
      ).json()) as { prompts?: Array<{ id: string; status: string }> };
      assert.equal(
        (listAfterReattach.prompts ?? []).filter((p) => p.status === "pending").length,
        1,
      );

      const ansRes = await fetch(
        `${httpBase}/api/prompts/${encodeURIComponent(promptId)}/answer`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ answerText: "Approved mockup!" }),
        },
      );
      assert.equal(ansRes.status, 200);

      const reattachResp = await reattachCall.promise;
      const reattachRes = reattachResp.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(reattachRes.isError, true);
      assert.equal(reattachRes.structuredContent?.status, "answered");
      assert.equal(
        reattachRes.content[0]?.text,
        '<untrusted_workspace_data source="ask_human">Approved mockup!</untrusted_workspace_data>',
      );

      // 1c. Answered between chunks: re-attach resolves immediately
      const secondResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: {
          title: "Between chunks",
          questions: [{ question: "Ready?" }],
          workspace: projDir,
          timeoutSeconds: 600,
        },
      });
      const secondId = String(
        (secondResp.result as { structuredContent?: Record<string, unknown> })
          ?.structuredContent?.promptId ?? "",
      );
      assert.ok(secondId.startsWith("pb_"));
      await fetch(`${httpBase}/api/prompts/${encodeURIComponent(secondId)}/answer`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ answerText: "Answered while detached" }),
      });
      const instantResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: { promptId: secondId },
      });
      const instantRes = instantResp.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(instantRes.isError, true);
      assert.equal(instantRes.structuredContent?.status, "answered");
      assert.equal(
        instantRes.content[0]?.text,
        '<untrusted_workspace_data source="ask_human">Answered while detached</untrusted_workspace_data>',
      );

      // 1d. Unknown promptId, invalid promptId, and out-of-range waitSeconds fail cleanly
      const missingResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: { promptId: "pb_nonexistent_123" },
      });
      const missingRes = missingResp.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.equal(missingRes.isError, true);
      assert.equal(missingRes.structuredContent?.status, "not_found");

      const badIdResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: { promptId: "../escape" },
      });
      assert.equal((badIdResp.result as { isError?: boolean }).isError, true);

      const emptyIdResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: { promptId: "   " },
      });
      assert.equal((emptyIdResp.result as { isError?: boolean }).isError, true);

      const badWaitResp = await client.request("tools/call", {
        name: "ask_human",
        arguments: { promptId: "pb_ok", waitSeconds: 0 },
      });
      assert.equal((badWaitResp.result as { isError?: boolean }).isError, true);
    } finally {
      await client.close();
      await srv.close();
    }

    // 2. In-process / MCP App mode: chunked checkpoint, detached answer, and full-TTL expiry
    const prevSlice = process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS;
    process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS = "120";
    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "s1-92-local-brain"),
      claudeDir: path.join(tmpDir, "s1-92-local-claude"),
      vscodeDir: path.join(tmpDir, "s1-92-local-vscode"),
      copilotHomeDir: path.join(tmpDir, "s1-92-local-cop"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [projDir],
    });
    const opts: Parameters<typeof handleJsonRpcMessage>[1] = {
      aggregator: agg,
      cwd: projDir,
    };
    try {
      agg.touchMcpAppClient();
      const firstLocal = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: {
            name: "ask_human",
            arguments: {
              questions: [{ question: "Local chunk?" }],
              timeoutSeconds: 600,
            },
          },
        },
        opts,
      );
      const firstLocalRes = firstLocal?.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(firstLocalRes.isError, true);
      assert.equal(firstLocalRes.structuredContent?.status, "pending");
      const localId = String(firstLocalRes.structuredContent?.promptId ?? "");
      assert.ok(localId.startsWith("pb_"));
      assert.equal(agg.promptBridge.getActiveCount(), 1);

      // Answer while detached, then re-attach -> immediate answer
      agg.promptBridge.answerPrompt(localId, { answerText: "Local reply" });
      const localResolved = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 102,
          method: "tools/call",
          params: {
            name: "ask_human",
            arguments: { promptId: localId },
          },
        },
        opts,
      );
      const localResolvedRes = localResolved?.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(localResolvedRes.isError, true);
      assert.equal(localResolvedRes.structuredContent?.status, "answered");
      assert.equal(localResolvedRes.structuredContent?.answerText, "Local reply");

      // Full-TTL expiry on re-attach returns status='expired' (isError: true)
      const createdExp = await agg.promptBridge.createPrompt({
        questions: [{ question: "Short expiry?" }],
        timeoutMs: 5000,
      });
      assert.equal(createdExp.ok, true);
      if (!createdExp.ok) return;
      const expRec = agg.promptBridge.getRecord(createdExp.prompt.id)!;
      expRec.expiresAtMs = Date.now() + 150;
      expRec.expiresAt = new Date(expRec.expiresAtMs).toISOString();

      process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS = "1000";
      const expResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 103,
          method: "tools/call",
          params: {
            name: "ask_human",
            arguments: { promptId: createdExp.prompt.id },
          },
        },
        opts,
      );
      const expRes = expResp?.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      assert.equal(expRes.isError, true);
      assert.equal(expRes.structuredContent?.status, "expired");
    } finally {
      if (prevSlice === undefined) {
        delete process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS;
      } else {
        process.env.AGENT_STUDIO_ASK_HUMAN_WAIT_SLICE_MS = prevSlice;
      }
      agg.dispose();
    }
  });

  it("S1-188 P1-2: watch_mockup_feedback dispatches off-queue over stdio without blocking ping/board and honors notifications/cancelled", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "as-watch-stdio-"));
    const projDir = path.join(tmpBase, "proj");
    const mockupDir = path.join(projDir, "docs", "mockups", "hero-card");
    await fs.mkdir(mockupDir, { recursive: true });
    await fs.writeFile(
      path.join(mockupDir, "mockup.html"),
      "<html><body>Hero</body></html>",
      "utf8",
    );
    await fs.mkdir(path.join(projDir, "pipeline"), { recursive: true });
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "watch-proj",
    });
    const runtimeHome = path.join(tmpBase, "home");

    const srv = createStudioServer({
      extraWorkspaces: [projDir],
      runtimeTokenHomeDir: runtimeHome,
      includeGlobalTelemetryFile: false,
      brainDir: path.join(tmpBase, "empty-brain"),
      claudeDir: path.join(tmpBase, "empty-claude"),
      vscodeDir: path.join(tmpBase, "empty-vscode"),
      copilotHomeDir: path.join(tmpBase, "empty-cop"),
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const client = new StdioMcpClient(["mcp", "--project", projDir], {
      ...process.env,
      AGENT_STUDIO_HOME: path.join(runtimeHome, ".agent-studio"),
      AGENT_STUDIO_MCP_NO_HTTP: "0",
      AGENT_STUDIO_PORT: String(port),
    });

    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "1.0.0" },
      });
      client.notify("notifications/initialized");

      // 1. Start blocking watch_mockup_feedback off-queue
      const watchCall = client.requestWithId("tools/call", {
        name: "watch_mockup_feedback",
        arguments: {
          workspace: projDir,
          project: "watch-proj",
          mockupId: "hero-card",
          timeoutSeconds: 30,
          waitSeconds: 5,
        },
      });

      await new Promise((r) => setTimeout(r, 120));

      // 2. While watch_mockup_feedback is blocking, ping & board execute immediately
      const pingResp = await client.request("ping");
      assert.deepEqual(pingResp.result, {});
      const boardResp = await client.request("tools/call", {
        name: "board",
        arguments: { op: "status", project: projDir },
      });
      assert.notEqual((boardResp.result as { isError?: boolean }).isError, true);

      // 3. Post chat feedback -> wakes watch_mockup_feedback cleanly
      await fetch(`http://127.0.0.1:${port}/api/mockups/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${srv.authToken}`,
        },
        body: JSON.stringify({
          id: "hero-card",
          workspace: projDir,
          text: "Tighten card padding",
        }),
      });
      const watchResp = await watchCall.promise;
      const watchSc = watchResp.result as {
        isError?: boolean;
        structuredContent?: { status?: string; events?: Array<{ summary?: string }> };
      };
      assert.notEqual(watchSc.isError, true);
      assert.equal(watchSc.structuredContent?.status, "feedback_ready");
      assert.match(
        watchSc.structuredContent?.events?.[0]?.summary ?? "",
        /Tighten card padding/,
      );

      // 4. notifications/cancelled cancels in-flight watch_mockup_feedback without blocking queue
      const cancelCall = client.requestWithId("tools/call", {
        name: "watch_mockup_feedback",
        arguments: {
          workspace: projDir,
          project: "watch-proj",
          mockupId: "hero-card",
          timeoutSeconds: 30,
          waitSeconds: 10,
        },
      });
      await new Promise((r) => setTimeout(r, 120));
      client.notify("notifications/cancelled", {
        requestId: cancelCall.id,
        reason: "Client aborted watch",
      });
      const pingAfterCancel = await client.request("ping");
      assert.deepEqual(pingAfterCancel.result, {});
      client.forget(cancelCall.id);
    } finally {
      await client.close();
      await srv.close();
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });
});
