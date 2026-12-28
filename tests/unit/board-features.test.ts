import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  BUILTIN_BOARD_COLUMN_PRESETS,
  QaGateError,
  boardAdd,
  boardFeature,
  boardHandoff,
  boardLink,
  boardMove,
  boardNote,
  boardOwner,
  boardShow,
  boardSplit,
  initBoardFile,
  readBoard,
  registerProject,
  resolveBoardColumnPresets,
  resolveDefaultColumnPresetId,
  resolveItemColumnId,
  resolveProject,
  testrunClose,
  testrunRecord,
  testrunStart,
} from "../../src/board/index.js";
import { handleJsonRpcMessage } from "../../src/mcp/server.js";
import {
  BoardFeatureSchema,
  BoardItemSchema,
  BoardSchema,
  FEATURE_PALETTE_COLORS,
  FeatureSlugSchema,
  MAX_FEATURE_SESSIONS,
  deriveFeatureTitle,
  normalizeFeatureSlug,
  pickDeterministicFeatureColor,
} from "../../src/schema/board.js";
import { TeamManifestSchema, parseTeamYaml } from "../../src/schema/team.js";
import { createStudioServer } from "../../src/server/index.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist", "cli", "index.js");

function authedFetch(
  token: string,
  input: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(input, { ...init, headers });
}

describe("S1-191: First-Class Board Features, Column Presets & Session Correlation", () => {
  let tmpRoot: string;
  let origHome: string | undefined;
  let origStudioHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "av-feat-test-"));
    origHome = process.env.HOME;
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmpRoot, "studio-home");
  });

  afterEach(async () => {
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    if (origStudioHome === undefined) {
      delete process.env.AGENT_STUDIO_HOME;
    } else {
      process.env.AGENT_STUDIO_HOME = origStudioHome;
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("validates BoardSchema backwards compatibility and feature slug/title/color helpers", () => {
    // Legacy board without features or item.feature parses cleanly
    const legacy = BoardSchema.parse({
      project: "legacy",
      milestone: { id: "M1", name: "M1", sprints: ["S1"] },
      active_sprint: "S1",
      items: [
        {
          id: "S1-01",
          type: "story",
          role: "backend",
          sprint: "S1",
          state: "ready",
          title: "Legacy task",
        },
      ],
    });
    assert.equal(legacy.features, undefined);
    assert.equal(legacy.items[0]?.feature, undefined);

    assert.equal(normalizeFeatureSlug("  Auth Refresh_v2! "), "auth-refresh-v2");
    assert.equal(normalizeFeatureSlug("---a--b---"), "a-b");
    assert.equal(normalizeFeatureSlug("x".repeat(80)).length, 64);
    assert.throws(() => normalizeFeatureSlug("   ---   "));

    // Reserved prototype keys rejected by FeatureSlugSchema & normalizeFeatureSlug without touching Object.prototype
    const reservedSlugs = [
      "constructor",
      "prototype",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ];
    for (const bad of reservedSlugs) {
      assert.equal(FeatureSlugSchema.safeParse(bad).success, false);
      assert.throws(() => normalizeFeatureSlug(bad));
    }
    assert.equal(Object.hasOwn(Object.prototype, "slug"), false);
    assert.equal(typeof globalThis.Object, "function");

    assert.equal(deriveFeatureTitle("auth-refresh-v2"), "Auth Refresh V2");

    // Deterministic color, never slate, avoids sibling collisions
    const c1 = pickDeterministicFeatureColor("auth-refresh");
    assert.ok(FEATURE_PALETTE_COLORS.includes(c1));
    assert.notEqual(c1 as string, "slate");

    const existing: Record<string, ReturnType<typeof BoardFeatureSchema.parse>> =
      {};
    for (const [idx, color] of FEATURE_PALETTE_COLORS.slice(0, 7).entries()) {
      const slug = `feat-${idx}`;
      existing[slug] = BoardFeatureSchema.parse({
        slug,
        title: slug,
        color,
      });
    }
    const unused = FEATURE_PALETTE_COLORS[7];
    assert.equal(pickDeterministicFeatureColor("auth-refresh", existing), unused);
  });

  it("validates workflow.boardColumns schema and rejects duplicate leaf IDs", () => {
    const valid = parseTeamYaml(`
schemaVersion: 1
project:
  id: demo
  title: Demo
workflow:
  boardColumns:
    defaultPreset: custom-flow
    presets:
      - id: custom-flow
        label: Custom Flow
        showBacklogByDefault: false
        columns:
          - id: intake
            label: Intake
            states: [backlog, ready]
          - id: build
            label: Build
            children:
              - id: design
                label: Spec
                states: [design]
              - id: impl
                label: Impl
                states: [dev, test]
          - id: shipped
            label: Shipped
            states: [done]
roster:
  - id: orchestrator
    name: Orchestrator
    roleType: orchestrator
    boardRole: orchestrator
    promptFile: .agent-team/agents/orchestrator.md
`);
    assert.equal(valid.workflow.boardColumns?.defaultPreset, "custom-flow");
    assert.equal(valid.workflow.boardColumns?.presets.length, 1);

    // Reject duplicate leaf ID across flat + grouped children
    assert.throws(
      () =>
        TeamManifestSchema.parse({
          schemaVersion: 1,
          project: { id: "demo", title: "Demo" },
          workflow: {
            boardColumns: {
              presets: [
                {
                  id: "bad-preset",
                  label: "Bad",
                  columns: [
                    { id: "dev", label: "Dev", states: ["ready"] },
                    {
                      id: "grp",
                      label: "Group",
                      children: [
                        { id: "dev", label: "Dev Dup", states: ["dev"] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
          roster: [
            {
              id: "orchestrator",
              name: "Orchestrator",
              roleType: "orchestrator",
              boardRole: "orchestrator",
              promptFile: ".agent-team/agents/orchestrator.md",
            },
          ],
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Duplicate leaf column id") &&
        err.message.includes("dev"),
    );

    // Reject empty states on leaf column
    assert.throws(() =>
      TeamManifestSchema.parse({
        schemaVersion: 1,
        project: { id: "demo", title: "Demo" },
        workflow: {
          boardColumns: {
            presets: [
              {
                id: "empty-states",
                label: "Empty",
                columns: [{ id: "col", label: "Col", states: [] }],
              },
            ],
          },
        },
        roster: [
          {
            id: "orchestrator",
            name: "Orchestrator",
            roleType: "orchestrator",
            boardRole: "orchestrator",
            promptFile: ".agent-team/agents/orchestrator.md",
          },
        ],
      }),
    );

    // Reject leaf column with children: [] so union discrimination cannot fall through and drop it
    assert.throws(() =>
      TeamManifestSchema.parse({
        schemaVersion: 1,
        project: { id: "demo", title: "Demo" },
        workflow: {
          boardColumns: {
            presets: [
              {
                id: "mixed-leaf",
                label: "Mixed Leaf",
                columns: [
                  { id: "dev", label: "Dev", states: ["dev"], children: [] },
                ],
              },
            ],
          },
        },
        roster: [
          {
            id: "orchestrator",
            name: "Orchestrator",
            roleType: "orchestrator",
            boardRole: "orchestrator",
            promptFile: ".agent-team/agents/orchestrator.md",
          },
        ],
      }),
    );
  });

  it("resolves built-in and custom column presets and guarantees zero vanished items", () => {
    // Closed-layer check: src/board/columns.ts imports only src/schema/*
    const colSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "board", "columns.ts"),
      "utf8",
    );
    const importMatches = [...colSrc.matchAll(/from\s+["']([^"']+)["']/g)].map(
      (m) => m[1],
    );
    assert.ok(importMatches.length > 0);
    for (const imp of importMatches) {
      assert.match(imp!, /^\.\.\/schema\/(board|team)\.js$/);
    }

    const grouped = BUILTIN_BOARD_COLUMN_PRESETS.find((p) => p.id === "grouped")!;
    const classic = BUILTIN_BOARD_COLUMN_PRESETS.find((p) => p.id === "classic")!;
    assert.equal(grouped.showBacklogByDefault, true);
    assert.equal(classic.showBacklogByDefault, false);

    // Custom preset shadowing built-in ID is ignored; distinct ID is appended
    const manifest = parseTeamYaml(`
schemaVersion: 1
project:
  id: demo
  title: Demo
workflow:
  boardColumns:
    defaultPreset: custom-qa
    presets:
      - id: grouped
        label: Shadow Attempt
        columns:
          - id: only
            label: Only
            states: [ready]
      - id: Grouped
        label: Case Shadow Attempt
        columns:
          - id: only2
            label: Only2
            states: [ready]
      - id: custom-qa
        label: Custom QA
        columns:
          - id: queue
            label: Queue
            states: [ready]
          - id: qa
            label: QA
            states: [test]
          - id: finished
            label: Finished
            states: [done]
roster:
  - id: orchestrator
    name: Orchestrator
    roleType: orchestrator
    boardRole: orchestrator
    promptFile: .agent-team/agents/orchestrator.md
`);
    const presets = resolveBoardColumnPresets(manifest);
    assert.deepEqual(
      presets.map((p) => p.id),
      ["grouped", "classic", "custom-qa"],
    );
    assert.equal(presets[0]?.label, "Grouped");
    assert.equal(resolveDefaultColumnPresetId(manifest), "custom-qa");
    assert.equal(resolveDefaultColumnPresetId(null), "grouped");

    // Blocked item placement invariants
    assert.equal(
      resolveItemColumnId({ state: "blocked", blocked_from: "dev" }, classic),
      "blocked",
    );
    assert.equal(
      resolveItemColumnId({ state: "blocked", blocked_from: "dev" }, grouped),
      "dev",
    );
    assert.equal(
      resolveItemColumnId({ state: "blocked", blocked_from: "design" }, grouped),
      "plan",
    );
    assert.equal(
      resolveItemColumnId({ state: "blocked", blocked_from: null }, grouped),
      "backlog",
    );

    // Custom preset lacking backlog/dev/design falls back safely for unmapped states
    const customQa = presets.find((p) => p.id === "custom-qa")!;
    assert.equal(
      resolveItemColumnId({ state: "blocked", blocked_from: "dev" }, customQa),
      "queue",
    );
    assert.equal(
      resolveItemColumnId({ state: "design", blocked_from: null }, customQa),
      "queue",
    );
    assert.equal(
      resolveItemColumnId({ state: "done", blocked_from: null }, customQa),
      "finished",
    );
  });

  it("supports boardAdd upsert, boardSplit inheritance, boardFeature CRUD, 20-session ring buffer, and QA gate", async () => {
    const projDir = path.join(tmpRoot, "feat-proj");
    const boardPath = path.join(projDir, "pipeline", "board.json");
    await initBoardFile(boardPath, {
      projectId: "feat-proj",
      sprintId: "S1",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      id: "feat-proj",
      root: projDir,
      title: "Feature Proj",
      setDefault: true,
    });
    const project = resolveProject("feat-proj");
    const ctx = { project };

    // 1. boardAdd auto-upserts feature and records initial session
    const added = await boardAdd(ctx, {
      type: "story",
      title: "Refresh Token Rotation",
      role: "backend",
      feature: "Auth Refresh",
      featureSummary: "Rotate refresh tokens safely",
      sessionId: "sess-01",
      ide: "antigravity",
      actor: "orchestrator",
    });
    assert.equal(added.data.feature, "auth-refresh");
    const shown = await boardShow(ctx, { itemId: added.data.id });
    assert.match(shown.text, /feature: auth-refresh/);

    // 2. boardSplit inherits parent.feature
    const splitRes = await boardSplit(ctx, {
      itemId: added.data.id,
      actor: "orchestrator",
      sessionId: "sess-02",
      ide: "claude-code",
      subtasks: [
        { title: "Token store", role: "backend", ac: [] },
        { title: "UI logout hook", role: "frontend", ac: [] },
      ],
    });
    assert.equal(splitRes.data.children.length, 2);
    for (const child of splitRes.data.children) {
      assert.equal(child.feature, "auth-refresh");
    }

    // 3. Move, note, owner, handoff update session ring buffer & preserve QA Gate
    const c1 = splitRes.data.children[0]!;
    await boardOwner(ctx, {
      itemId: c1.id,
      owner: "backend-engineer",
      sessionId: "sess-03",
      ide: "antigravity",
    });
    await boardMove(ctx, {
      itemId: c1.id,
      state: "dev",
      actor: "backend-engineer",
      sessionId: "sess-03",
      ide: "antigravity",
    });
    await boardNote(ctx, {
      itemId: c1.id,
      actor: "backend-engineer",
      text: "Implemented token table",
      sessionId: "sess-04",
      ide: "antigravity",
    });
    await boardMove(ctx, {
      itemId: c1.id,
      state: "test",
      actor: "backend-engineer",
      note: "Ready for QA",
      sessionId: "sess-04",
      ide: "antigravity",
    });
    await boardHandoff(ctx, {
      itemId: c1.id,
      kind: "fresh_context",
      actor: "backend-engineer",
      summary: "Handoff to QA",
      continuationBrief: "Run smoke CP0",
      sessionId: "sess-05",
      ide: "antigravity",
    });

    // QA gate still rejects test -> done without passing testrun
    await assert.rejects(
      () =>
        boardMove(ctx, {
          itemId: c1.id,
          state: "done",
          actor: "qa-validator",
        }),
      QaGateError,
    );

    // Passing testrun unblocks test -> done
    const run = await testrunStart(ctx, { suite: "smoke", build: "b1" });
    await testrunRecord(ctx, {
      runId: run.data.id,
      checkpoint: "CP0",
      result: "pass",
    });
    await testrunClose(ctx, { runId: run.data.id });
    await boardMove(ctx, {
      itemId: c1.id,
      state: "done",
      actor: "qa-validator",
      sessionId: "sess-06",
      ide: "antigravity",
    });

    // 4. Ring buffer dedup & max-20 cap
    for (let i = 7; i <= 25; i++) {
      await boardNote(ctx, {
        itemId: c1.id,
        actor: "backend-engineer",
        text: `Ping ${i}`,
        sessionId: `sess-${String(i).padStart(2, "0")}`,
        ide: "antigravity",
      });
    }
    // Re-touch sess-01 so it is promoted without duplicating
    await boardNote(ctx, {
      itemId: c1.id,
      actor: "backend-engineer",
      text: "Re-touch sess-01",
      sessionId: "sess-01",
      ide: "antigravity",
    });
    const afterRing = await readBoard(boardPath);
    const authFeat = afterRing.features?.["auth-refresh"];
    assert.ok(authFeat);
    assert.equal(authFeat.sessions.length, MAX_FEATURE_SESSIONS);
    assert.equal(authFeat.last_session_id, "sess-01");
    assert.equal(
      authFeat.sessions.filter((s) => s.session_id === "sess-01").length,
      1,
    );

    // 5. boardFeature CRUD
    const createdFeat = await boardFeature(ctx, {
      action: "create",
      feature: "billing-v2",
      title: "Billing V2",
      color: "cobalt",
      status: "planned",
    });
    assert.equal(
      (createdFeat.data as { feature: { slug: string } }).feature.slug,
      "billing-v2",
    );
    await assert.rejects(() =>
      boardFeature(ctx, { action: "create", feature: "billing-v2" }),
    );

    await boardFeature(ctx, {
      action: "update",
      feature: "billing-v2",
      title: "Billing Engine V2",
      status: "active",
      summary: "Stripe sync",
    });

    // Atomic assign failure when one ID does not exist
    const unassignedItem = await boardAdd(ctx, {
      type: "task",
      title: "Invoice PDF",
      role: "backend",
    });
    await assert.rejects(() =>
      boardFeature(ctx, {
        action: "assign",
        feature: "billing-v2",
        itemIds: [unassignedItem.data.id, "S1-999"],
      }),
    );
    const afterFailedAssign = await readBoard(boardPath);
    assert.equal(
      afterFailedAssign.items.find((i) => i.id === unassignedItem.data.id)
        ?.feature,
      undefined,
    );

    // Successful assign + unassign + archive preserving items
    await boardFeature(ctx, {
      action: "assign",
      feature: "billing-v2",
      itemIds: [unassignedItem.data.id],
    });
    const listRes = await boardFeature(ctx, { action: "list" });
    const listData = listRes.data as {
      features: Array<{
        slug: string;
        total: number;
        counts: Record<string, number>;
      }>;
      unassignedCount: number;
    };
    const billingEntry = listData.features.find((f) => f.slug === "billing-v2");
    assert.equal(billingEntry?.total, 1);
    assert.equal(listData.unassignedCount, 0);

    const archiveRes = await boardFeature(ctx, {
      action: "archive",
      feature: "billing-v2",
    });
    assert.ok(archiveRes.warnings && archiveRes.warnings.length === 1);
    assert.match(archiveRes.warnings[0]!, /1 unfinished item/);

    await boardFeature(ctx, {
      action: "unassign",
      itemId: unassignedItem.data.id,
    });
    const afterUnassign = await readBoard(boardPath);
    assert.equal(
      afterUnassign.items.find((i) => i.id === unassignedItem.data.id)?.feature,
      undefined,
    );
    assert.equal(afterUnassign.features?.["billing-v2"]?.status, "archived");

    // Reserved prototype slugs rejected by boardAdd & boardFeature without mutating globalThis.Object
    for (const bad of ["constructor", "prototype", "__proto__"]) {
      await assert.rejects(() =>
        boardAdd(ctx, {
          type: "task",
          title: `Bad feature ${bad}`,
          role: "backend",
          feature: bad,
        }),
      );
      await assert.rejects(() =>
        boardFeature(ctx, {
          action: "create",
          feature: bad,
        }),
      );
    }
    assert.equal(Object.hasOwn(Object.prototype, "slug"), false);
    assert.equal(Object.hasOwn(Object.prototype, "sessions"), false);
    assert.equal(typeof globalThis.Object, "function");

    // boardFeature update & archive edge cases
    await assert.rejects(() =>
      boardFeature(ctx, {
        action: "update",
        feature: "does-not-exist",
        title: "Nope",
      }),
    );
    await assert.rejects(() =>
      boardFeature(ctx, {
        action: "update",
        feature: "billing-v2",
        title: "   ",
      }),
    );
    const updatedRes = await boardFeature(ctx, {
      action: "update",
      feature: "billing-v2",
      color: "rose",
      status: "completed",
      summary: "   ",
    });
    const updatedFeat = (
      updatedRes.data as { feature: { color: string; status: string; summary?: string } }
    ).feature;
    assert.equal(updatedFeat.color, "rose");
    assert.equal(updatedFeat.status, "completed");
    assert.equal(updatedFeat.summary, undefined);

    await assert.rejects(() =>
      boardFeature(ctx, {
        action: "archive",
        feature: "does-not-exist",
      }),
    );
    const cleanArchiveRes = await boardFeature(ctx, {
      action: "archive",
      feature: "billing-v2",
    });
    assert.equal(
      (cleanArchiveRes.data as { unfinishedCount: number }).unfinishedCount,
      0,
    );
    assert.equal(cleanArchiveRes.warnings, undefined);
  });

  it("wires MCP board op=feature, app_get_board, CLI parity, and embed=1 HTTP session scoping", async () => {
    const projDir = path.join(tmpRoot, "mcp-http-proj");
    const otherProjDir = path.join(tmpRoot, "other-proj");
    const outsideDir = path.join(tmpRoot, "outside-proj");
    await fsp.mkdir(projDir, { recursive: true });
    await fsp.mkdir(otherProjDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    const boardPath = path.join(projDir, "pipeline", "board.json");
    await initBoardFile(boardPath, { projectId: "mcp-http-proj", sprintId: "S1" });
    registerProject({
      id: "mcp-http-proj",
      root: projDir,
      title: "MCP HTTP Proj",
      setDefault: true,
    });

    await initBoardFile(path.join(otherProjDir, "pipeline", "board.json"), {
      projectId: "other-proj",
      sprintId: "S1",
    });
    registerProject({
      id: "other-proj",
      root: otherProjDir,
      title: "Other Proj",
      setDefault: false,
    });

    // Seed synthetic sessions in project + foreign IDE + foreign workspace via TelemetryAggregator push files
    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpRoot, "agg-brain"),
      claudeDir: path.join(tmpRoot, "agg-claude"),
      vscodeDir: path.join(tmpRoot, "agg-vscode"),
      copilotHomeDir: path.join(tmpRoot, "agg-cop"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [projDir, otherProjDir],
    });
    const mcpOpts: Parameters<typeof handleJsonRpcMessage>[1] = {
      aggregator: agg,
      cwd: projDir,
      defaultProject: "mcp-http-proj",
      clientIde: "antigravity",
    };

    try {
      // 1. tools/list includes op=feature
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
      assert.ok(boardTool?.inputSchema?.properties?.op?.enum?.includes("feature"));

      // 2. MCP board op=add with feature + sessionId + ide
      const addResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "add",
              project: "mcp-http-proj",
              type: "story",
              title: "Swimlane Board",
              role: "frontend",
              feature: "swimlanes",
              featureColor: "emerald",
              sessionId: "ag-live-1",
              ide: "antigravity",
            },
          },
        },
        mcpOpts,
      );
      assert.notEqual(
        (addResp?.result as { isError?: boolean }).isError,
        true,
      );

      // 3. MCP board op=feature create + list (explicit ide + fallback to options.clientIde when ide omitted)
      const featCreateResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "feature",
              action: "create",
              project: "mcp-http-proj",
              feature: "cli-sync",
              title: "CLI Sync",
              color: "violet",
              sessionId: "cc-live-1",
              ide: "claude-code",
            },
          },
        },
        mcpOpts,
      );
      assert.notEqual(
        (featCreateResp?.result as { isError?: boolean }).isError,
        true,
      );

      // Feature linked to foreign-ws-1 (omitting ide falls back to clientIde="antigravity")
      const foreignFeatResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 31,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "feature",
              action: "create",
              project: "mcp-http-proj",
              feature: "foreign-ws-feat",
              title: "Foreign WS Feat",
              sessionId: "foreign-ws-1",
            },
          },
        },
        mcpOpts,
      );
      assert.notEqual(
        (foreignFeatResp?.result as { isError?: boolean }).isError,
        true,
      );
      const boardAfterFallback = await readBoard(boardPath);
      assert.equal(
        boardAfterFallback.features?.["foreign-ws-feat"]?.sessions?.[0]?.ide,
        "antigravity",
      );

      // Seed telemetry.jsonl events so TelemetryAggregator discovers ag-live-1 (antigravity, projDir),
      // cc-live-1 (claude-code, projDir), and foreign-ws-1 (antigravity, otherProjDir)
      const projTelDir = path.join(projDir, ".agent-studio");
      const otherProjTelDir = path.join(otherProjDir, ".agent-studio");
      await fsp.mkdir(projTelDir, { recursive: true });
      await fsp.mkdir(otherProjTelDir, { recursive: true });
      const nowStr = new Date().toISOString();
      await fsp.writeFile(
        path.join(projTelDir, "telemetry.jsonl"),
        [
          JSON.stringify({
            id: "ev-1",
            ts: nowStr,
            ide: "antigravity",
            sessionId: "ag-live-1",
            workspacePath: projDir,
            projectId: "mcp-http-proj",
            agentId: "orchestrator",
            kind: "thinking_start",
            summary: "Working on swimlanes",
          }),
          JSON.stringify({
            id: "ev-2",
            ts: nowStr,
            ide: "claude-code",
            sessionId: "cc-live-1",
            workspacePath: projDir,
            projectId: "mcp-http-proj",
            agentId: "orchestrator",
            kind: "thinking_start",
            summary: "Working on cli-sync",
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      await fsp.writeFile(
        path.join(otherProjTelDir, "telemetry.jsonl"),
        JSON.stringify({
          id: "ev-foreign-1",
          ts: nowStr,
          ide: "antigravity",
          sessionId: "foreign-ws-1",
          workspacePath: otherProjDir,
          projectId: "other-proj",
          agentId: "orchestrator",
          kind: "thinking_start",
          summary: "Working in other workspace",
        }) + "\n",
        "utf8",
      );

      const allDiscovered = await agg.discoverSessions({
        ide: "antigravity",
        limit: 100,
      });
      assert.ok(
        allDiscovered.some((s) => s.sessionId === "foreign-ws-1"),
        "foreign-ws-1 must be discoverable globally before workspace scoping",
      );

      // 4. app_get_board without aggregator returns activeSessionsByFeature: {}
      const appNoAggResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "app_get_board",
            arguments: { project: "mcp-http-proj" },
          },
        },
        { cwd: projDir, defaultProject: "mcp-http-proj" },
      );
      const noAggSc = (
        appNoAggResp?.result as { structuredContent?: Record<string, unknown> }
      ).structuredContent!;
      assert.deepEqual(noAggSc.activeSessionsByFeature, {});
      assert.equal(noAggSc.defaultColumnPreset, "grouped");
      assert.ok(Array.isArray(noAggSc.columnPresets));

      // 5. app_get_board with clientIde="antigravity" scopes activeSessionsByFeature strictly to antigravity
      const appScopedResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "app_get_board",
            arguments: { project: "mcp-http-proj" },
          },
        },
        mcpOpts,
      );
      const scopedSc = (
        appScopedResp?.result as {
          structuredContent?: {
            activeSessionsByFeature?: Record<
              string,
              Array<{ sessionId: string; ide: string; isLive: boolean }>
            >;
          };
        }
      ).structuredContent!;
      assert.equal(
        scopedSc.activeSessionsByFeature?.["swimlanes"]?.[0]?.sessionId,
        "ag-live-1",
      );
      assert.equal(
        scopedSc.activeSessionsByFeature?.["swimlanes"]?.[0]?.isLive,
        true,
      );
      // claude-code session AND foreign workspace session must NOT leak when clientIde is antigravity
      assert.equal(scopedSc.activeSessionsByFeature?.["cli-sync"], undefined);
      assert.equal(
        scopedSc.activeSessionsByFeature?.["foreign-ws-feat"],
        undefined,
      );
    } finally {
      agg.dispose();
    }

    // 6. CLI `board add --feature` & `board feature list --json` (when dist is built)
    if (fs.existsSync(CLI_ENTRY)) {
      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          "board",
          "add",
          "--project",
          "mcp-http-proj",
          "--type",
          "task",
          "--title",
          "CLI Feature Item",
          "--role",
          "backend",
          "--feature",
          "cli-sync",
        ],
        { cwd: projDir, env: { ...process.env }, encoding: "utf8" },
      );

      const featListOut = execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          "board",
          "feature",
          "list",
          "--project",
          "mcp-http-proj",
          "--json",
        ],
        { cwd: projDir, env: { ...process.env }, encoding: "utf8" },
      );
      const featListJson = JSON.parse(featListOut) as {
        features: Array<{ slug: string; total: number }>;
      };
      assert.equal(
        featListJson.features.find((f) => f.slug === "cli-sync")?.total,
        1,
      );
    }

    // 7. HTTP GET /api/board + embed=1 scoping (403 on cross-workspace & strict IDE session filter)
    const server = createStudioServer({
      port: 0,
      brainDir: path.join(tmpRoot, "srv-brain"),
      claudeDir: path.join(tmpRoot, "srv-claude"),
      vscodeDir: path.join(tmpRoot, "srv-vscode"),
      webDir: path.join(tmpRoot, "srv-web"),
      extraWorkspaces: [projDir, otherProjDir],
      includeGlobalTelemetryFile: false,
    });
    const { port } = await server.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    try {
      const boardRes = await authedFetch(
        server.authToken,
        `${base}/api/board?workspace=${encodeURIComponent(projDir)}&embed=1&ide=antigravity`,
      );
      assert.equal(boardRes.status, 200);
      const boardJson = (await boardRes.json()) as {
        defaultColumnPreset?: string;
        columnPresets?: Array<{ id: string }>;
        activeSessionsByFeature?: Record<
          string,
          Array<{ sessionId: string; ide: string; isLive: boolean }>
        >;
      };
      assert.equal(boardJson.defaultColumnPreset, "grouped");
      assert.deepEqual(
        boardJson.columnPresets?.map((p) => p.id),
        ["grouped", "classic"],
      );
      assert.equal(
        boardJson.activeSessionsByFeature?.["swimlanes"]?.[0]?.sessionId,
        "ag-live-1",
      );
      assert.equal(boardJson.activeSessionsByFeature?.["cli-sync"], undefined);
      assert.equal(
        boardJson.activeSessionsByFeature?.["foreign-ws-feat"],
        undefined,
      );

      // embed=1 with omitted ide OR ide=all OR non-host ide must fail closed with {}
      for (const query of [
        `workspace=${encodeURIComponent(projDir)}&embed=1`,
        `workspace=${encodeURIComponent(projDir)}&embed=1&ide=all`,
        `workspace=${encodeURIComponent(projDir)}&embed=1&ide=mcp`,
      ]) {
        const failClosedRes = await authedFetch(
          server.authToken,
          `${base}/api/board?${query}`,
        );
        assert.equal(failClosedRes.status, 200);
        const failClosedJson = (await failClosedRes.json()) as {
          activeSessionsByFeature?: Record<string, unknown>;
        };
        assert.deepEqual(failClosedJson.activeSessionsByFeature, {});
      }

      // embed=1 rejects switching to otherProjDir or unauthorized outsideDir
      const embedEscapeRes = await authedFetch(
        server.authToken,
        `${base}/api/board?workspace=${encodeURIComponent(otherProjDir)}&embed=1`,
      );
      assert.equal(embedEscapeRes.status, 403);

      const outsideRes = await authedFetch(
        server.authToken,
        `${base}/api/board?workspace=${encodeURIComponent(outsideDir)}`,
      );
      assert.equal(outsideRes.status, 403);
    } finally {
      await server.close();
    }
  });
});

describe("S1-196: Work-Item parent_id Hierarchy, boardLink, MCP & CLI", () => {
  let tmpRoot: string;
  let origHome: string | undefined;
  let origStudioHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "av-parent-test-"));
    origHome = process.env.HOME;
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmpRoot, "studio-home");
  });

  afterEach(async () => {
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    if (origStudioHome === undefined) {
      delete process.env.AGENT_STUDIO_HOME;
    } else {
      process.env.AGENT_STUDIO_HOME = origStudioHome;
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("validates parent_id Zod schema round-trip and backwards compatibility", () => {
    const base = {
      id: "S1-02",
      type: "task",
      role: "backend",
      sprint: "S1",
      state: "ready",
      title: "Child task",
    };

    const withoutParent = BoardItemSchema.parse(base);
    assert.equal(withoutParent.parent_id, undefined);

    const withParent = BoardItemSchema.parse({ ...base, parent_id: "S1-01" });
    assert.equal(withParent.parent_id, "S1-01");

    const withNullParent = BoardItemSchema.parse({ ...base, parent_id: null });
    assert.equal(withNullParent.parent_id, null);

    assert.equal(
      BoardItemSchema.safeParse({ ...base, parent_id: "" }).success,
      false,
    );
  });

  it("supports boardAdd({ parentId }) feature inheritance, boardLink attach/reparent/clear, cycle rejection, and boardShow", async () => {
    const projDir = path.join(tmpRoot, "proj");
    await fsp.mkdir(projDir, { recursive: true });
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "parent-proj",
      sprintId: "S1",
    });
    registerProject({
      id: "parent-proj",
      title: "Parent Proj",
      root: projDir,
    });
    const ctx = {
      project: resolveProject("parent-proj", undefined, {
        allowDefaultFallback: false,
        requireBoard: true,
      }),
    };

    // Unknown parent fails clearly
    await assert.rejects(
      () =>
        boardAdd(ctx, {
          type: "task",
          title: "Orphan",
          role: "backend",
          parentId: "S1-99",
        }),
      /No item "S1-99"/i,
    );

    const storyA = (
      await boardAdd(ctx, {
        type: "story",
        title: "Story A",
        role: "backend",
        feature: "auth-flow",
        sessionId: "sess-a1",
        ide: "antigravity",
      })
    ).data;
    const storyB = (
      await boardAdd(ctx, {
        type: "story",
        title: "Story B",
        role: "frontend",
        feature: "ui-shell",
      })
    ).data;

    // boardAdd with parentId inherits parent.feature and records session activity
    const childTask = (
      await boardAdd(ctx, {
        type: "task",
        title: "Task under Story A",
        role: "backend",
        parentId: storyA.id.toLowerCase(),
        sessionId: "sess-child-1",
        ide: "antigravity",
      })
    ).data;
    assert.equal(childTask.parent_id, storyA.id);
    assert.equal(childTask.feature, "auth-flow");

    // Explicit feature overrides parent.feature
    const explicitFeatTask = (
      await boardAdd(ctx, {
        type: "bug",
        severity: "S2",
        title: "Bug with explicit feature",
        role: "backend",
        parentId: storyA.id,
        feature: "billing",
      })
    ).data;
    assert.equal(explicitFeatTask.parent_id, storyA.id);
    assert.equal(explicitFeatTask.feature, "billing");

    // boardShow displays parent_id
    const shown = await boardShow(ctx, { itemId: childTask.id });
    assert.match(shown.text, new RegExp(`parent_id: ${storyA.id}`));

    // boardLink attach, reparent, and clear
    const standalone = (
      await boardAdd(ctx, {
        type: "spike",
        title: "Standalone Spike",
        role: "architect",
        feature: "auth-flow",
      })
    ).data;
    const linked = (
      await boardLink(ctx, {
        itemId: standalone.id,
        parentId: storyA.id,
        actor: "architect",
        sessionId: "sess-link-1",
        ide: "antigravity",
      })
    ).data;
    assert.equal(linked.parent_id, storyA.id);
    assert.ok(linked.notes?.some((n) => n.includes(`linked parent_id=${storyA.id}`)));

    const reparented = (
      await boardLink(ctx, {
        itemId: standalone.id,
        parentId: storyB.id,
        actor: "orchestrator",
      })
    ).data;
    assert.equal(reparented.parent_id, storyB.id);

    const cleared = (
      await boardLink(ctx, {
        itemId: standalone.id,
        parentId: null,
        actor: "orchestrator",
      })
    ).data;
    assert.equal(cleared.parent_id, null);
    assert.ok(cleared.notes?.some((n) => n.includes("cleared parent_id")));
    const shownCleared = await boardShow(ctx, { itemId: standalone.id });
    assert.equal(shownCleared.text.includes("parent_id:"), false);

    // Self-parent rejection
    await assert.rejects(
      () => boardLink(ctx, { itemId: storyA.id, parentId: storyA.id }),
      /cannot be its own parent/i,
    );

    // 3-node cycle rejection: C -> B -> A, then reject A -> C
    const nodeA = (
      await boardAdd(ctx, { type: "task", title: "Node A", role: "backend" })
    ).data;
    const nodeB = (
      await boardAdd(ctx, {
        type: "task",
        title: "Node B",
        role: "backend",
        parentId: nodeA.id,
      })
    ).data;
    const nodeC = (
      await boardAdd(ctx, {
        type: "task",
        title: "Node C",
        role: "backend",
        parentId: nodeB.id,
      })
    ).data;
    await assert.rejects(
      () => boardLink(ctx, { itemId: nodeA.id, parentId: nodeC.id }),
      /Cycle detected/i,
    );

    // Implicit split_from cycle rejection: splitChild.split_from = nodeC, reject nodeA -> splitChild
    const splitRes = await boardSplit(ctx, {
      itemId: nodeC.id,
      actor: "orchestrator",
      subtasks: [{ title: "Split sub", role: "backend", ac: [] }],
      blockParent: false,
    });
    const splitChild = splitRes.data.children[0]!;
    await assert.rejects(
      () => boardLink(ctx, { itemId: nodeA.id, parentId: splitChild.id }),
      /Cycle detected/i,
    );

    const boardAfter = await readBoard(ctx.project.boardPath);
    assert.ok(
      boardAfter.features?.["auth-flow"]?.sessions.some(
        (s) => s.session_id === "sess-child-1" || s.session_id === "sess-link-1",
      ),
    );
  });

  it("handles MCP board add/link, app_get_board embed=true fail-closed, and CLI --parent / link", async () => {
    const projDir = path.join(tmpRoot, "mcp-cli-proj");
    await fsp.mkdir(projDir, { recursive: true });
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "mcp-cli-proj",
      sprintId: "S1",
    });
    registerProject({
      id: "mcp-cli-proj",
      title: "MCP CLI Proj",
      root: projDir,
    });

    const agBrainDir = path.join(tmpRoot, "ag-brain");
    const agSessionDir = path.join(agBrainDir, "ag-live-1");
    await fsp.mkdir(agSessionDir, { recursive: true });
    await fsp.writeFile(
      path.join(agSessionDir, "task.md"),
      "# Live\n<!-- workspace: " + projDir + " -->\n",
      "utf8",
    );
    const agg = new TelemetryAggregator({
      brainDir: agBrainDir,
      claudeDir: path.join(tmpRoot, "claude"),
      vscodeDir: path.join(tmpRoot, "vscode"),
      includeGlobalTelemetryFile: false,
    });

    try {
      const agMcpOpts = {
        cwd: projDir,
        defaultProject: "mcp-cli-proj",
        aggregator: agg,
        clientIde: "antigravity" as const,
        sessionId: "ag-live-1",
      };

      // MCP board add Story + Child Task with parentId
      const addStory = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "add",
              project: "mcp-cli-proj",
              type: "story",
              title: "Parent Story",
              role: "backend",
              feature: "hierarchy",
            },
          },
        },
        agMcpOpts,
      );
      assert.ok(!(addStory?.result as { isError?: boolean }).isError);

      const addChild = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "add",
              project: "mcp-cli-proj",
              type: "task",
              title: "MCP Child Task",
              role: "backend",
              parentId: "S1-01",
            },
          },
        },
        agMcpOpts,
      );
      assert.ok(!(addChild?.result as { isError?: boolean }).isError);

      // MCP board link attach & clear
      const addStandalone = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "add",
              project: "mcp-cli-proj",
              type: "bug",
              severity: "S2",
              title: "Standalone Bug",
              role: "backend",
            },
          },
        },
        agMcpOpts,
      );
      assert.ok(!(addStandalone?.result as { isError?: boolean }).isError);

      const linkResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "link",
              project: "mcp-cli-proj",
              itemId: "BUG-01",
              parentId: "S1-01",
            },
          },
        },
        agMcpOpts,
      );
      assert.ok(!(linkResp?.result as { isError?: boolean }).isError);
      let board = await readBoard(path.join(projDir, "pipeline", "board.json"));
      assert.equal(board.items.find((i) => i.id === "S1-02")?.parent_id, "S1-01");
      assert.equal(board.items.find((i) => i.id === "S1-02")?.feature, "hierarchy");
      assert.equal(board.items.find((i) => i.id === "BUG-01")?.parent_id, "S1-01");

      const unlinkResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "board",
            arguments: {
              op: "link",
              project: "mcp-cli-proj",
              itemId: "BUG-01",
            },
          },
        },
        agMcpOpts,
      );
      assert.ok(!(unlinkResp?.result as { isError?: boolean }).isError);
      board = await readBoard(path.join(projDir, "pipeline", "board.json"));
      assert.equal(board.items.find((i) => i.id === "BUG-01")?.parent_id, null);

      // app_get_board embed=true must fail closed when host IDE is missing/"mcp"/"unknown"
      for (const clientIde of [undefined, "mcp" as const, "unknown" as const]) {
        const failClosedResp = await handleJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: {
              name: "app_get_board",
              arguments: {
                project: "mcp-cli-proj",
                embed: true,
              },
            },
          },
          {
            cwd: projDir,
            defaultProject: "mcp-cli-proj",
            aggregator: agg,
            ...(clientIde ? { clientIde } : {}),
          },
        );
        const sc = (
          failClosedResp?.result as {
            structuredContent?: { activeSessionsByFeature?: Record<string, unknown> };
          }
        ).structuredContent!;
        assert.deepEqual(sc.activeSessionsByFeature, {});
      }

      // app_get_board embed=true with explicit valid ide="antigravity" scopes to antigravity
      const explicitIdeResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "app_get_board",
            arguments: {
              project: "mcp-cli-proj",
              embed: true,
              ide: "antigravity",
            },
          },
        },
        {
          cwd: projDir,
          defaultProject: "mcp-cli-proj",
          aggregator: agg,
          clientIde: "mcp",
        },
      );
      const explicitSc = (
        explicitIdeResp?.result as {
          structuredContent?: {
            activeSessionsByFeature?: Record<string, Array<{ sessionId: string }>>;
          };
        }
      ).structuredContent!;
      assert.equal(
        explicitSc.activeSessionsByFeature?.["hierarchy"]?.[0]?.sessionId,
        "ag-live-1",
      );
    } finally {
      agg.dispose();
    }

    // CLI board add --parent & board link <itemId> <parentId|--clear>
    if (fs.existsSync(CLI_ENTRY)) {
      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          "board",
          "add",
          "--project",
          "mcp-cli-proj",
          "--type",
          "task",
          "--title",
          "CLI Child Task",
          "--role",
          "frontend",
          "--parent",
          "S1-01",
        ],
        { cwd: projDir, env: { ...process.env }, encoding: "utf8" },
      );

      let board = await readBoard(path.join(projDir, "pipeline", "board.json"));
      const cliChild = board.items.find((i) => i.title === "CLI Child Task");
      assert.equal(cliChild?.parent_id, "S1-01");
      assert.equal(cliChild?.feature, "hierarchy");

      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          "board",
          "link",
          "BUG-01",
          "S1-01",
          "--project",
          "mcp-cli-proj",
        ],
        { cwd: projDir, env: { ...process.env }, encoding: "utf8" },
      );
      board = await readBoard(path.join(projDir, "pipeline", "board.json"));
      assert.equal(board.items.find((i) => i.id === "BUG-01")?.parent_id, "S1-01");

      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          "board",
          "link",
          "BUG-01",
          "--clear",
          "--project",
          "mcp-cli-proj",
        ],
        { cwd: projDir, env: { ...process.env }, encoding: "utf8" },
      );
      board = await readBoard(path.join(projDir, "pipeline", "board.json"));
      assert.equal(board.items.find((i) => i.id === "BUG-01")?.parent_id, null);
    }
  });
});
