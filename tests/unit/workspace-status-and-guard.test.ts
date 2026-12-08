import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  WorkspaceNotConfiguredError,
  initBoardFile,
  inspectWorkspaceSetup,
  listProjects,
  loadRegistry,
  registerProject,
  resolveProject,
  unregisterProject,
} from "../../src/board/index.js";
import { buildDoctorReport } from "../../src/cli/commands/doctor.js";
import { formatWorkspaceGuardError } from "../../src/cli/commands/guard.js";
import { runInit } from "../../src/cli/commands/init.js";
import { runModelsCli } from "../../src/cli/commands/models.js";
import { runSync } from "../../src/cli/commands/sync.js";
import { runUpgrade } from "../../src/cli/commands/upgrade.js";
import { handleJsonRpcMessage } from "../../src/mcp/server.js";
import { createStudioServer } from "../../src/server/http-server.js";
import { TelemetryAggregator } from "../../src/telemetry/index.js";

describe("Workspace status inspection, guardrails & onboarding APIs (S1-100)", () => {
  let tmpRoot: string;
  let origStudioHome: string | undefined;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "av-ws-guard-"));
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    origHome = process.env.HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmpRoot, "studio-home");
    process.env.HOME = path.join(tmpRoot, "user-home");
    await fs.mkdir(process.env.HOME, { recursive: true });
  });

  afterEach(async () => {
    if (origStudioHome === undefined) {
      delete process.env.AGENT_STUDIO_HOME;
    } else {
      process.env.AGENT_STUDIO_HOME = origStudioHome;
    }
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("inspectWorkspaceSetup classifies unconfigured, board_only, manifest_invalid, configured, and bounds ancestor walk before HOME", async () => {
    const emptyRepo = path.join(tmpRoot, "empty-repo");
    await fs.mkdir(emptyRepo, { recursive: true });

    const sUnconf = inspectWorkspaceSetup(emptyRepo);
    assert.equal(sUnconf.state, "unconfigured");
    assert.equal(sUnconf.configured, false);
    assert.equal(sUnconf.boardAvailable, false);
    assert.equal(sUnconf.matchedRoot, null);
    assert.match(sUnconf.friendlyMessage, /not yet set up/i);

    // Put a decoy .agent-team/team.yaml inside HOME and verify a subdir inside HOME does not escape into it
    const decoyHomeTeam = path.join(process.env.HOME!, ".agent-team");
    await fs.mkdir(decoyHomeTeam, { recursive: true });
    await fs.writeFile(
      path.join(decoyHomeTeam, "team.yaml"),
      "schemaVersion: 1\nproject:\n  id: decoy\n  title: Decoy\n",
      "utf8",
    );
    const repoInsideHome = path.join(process.env.HOME!, "projects", "unconfigured-sub");
    await fs.mkdir(repoInsideHome, { recursive: true });
    const boundedStatus = inspectWorkspaceSetup(repoInsideHome);
    assert.equal(boundedStatus.state, "unconfigured");
    assert.equal(boundedStatus.matchedRoot, null);

    // board_only
    const boardOnlyDir = path.join(tmpRoot, "board-only");
    await initBoardFile(path.join(boardOnlyDir, "pipeline", "board.json"), {
      projectId: "board-only",
    });
    const sBoardOnly = inspectWorkspaceSetup(boardOnlyDir);
    assert.equal(sBoardOnly.state, "board_only");
    assert.equal(sBoardOnly.configured, false);
    assert.equal(sBoardOnly.boardAvailable, true);
    assert.equal(sBoardOnly.projectId, "board-only");

    // manifest_invalid
    const invalidDir = path.join(tmpRoot, "invalid-manifest");
    await fs.mkdir(path.join(invalidDir, ".agent-team"), { recursive: true });
    await fs.writeFile(
      path.join(invalidDir, ".agent-team", "team.yaml"),
      "schemaVersion: 999\nnot_valid: true\n",
      "utf8",
    );
    const sInvalid = inspectWorkspaceSetup(invalidDir);
    assert.equal(sInvalid.state, "manifest_invalid");
    assert.equal(sInvalid.configured, false);
    assert.equal(sInvalid.teamYamlValid, false);
    assert.ok(sInvalid.teamYamlError);

    // configured (and nested ancestor match)
    const configuredDir = path.join(tmpRoot, "configured-app");
    await runInit(["--project", configuredDir, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    const nestedDir = path.join(configuredDir, "src", "deep");
    await fs.mkdir(nestedDir, { recursive: true });
    const sConfigured = inspectWorkspaceSetup(nestedDir);
    assert.equal(sConfigured.state, "configured");
    assert.equal(sConfigured.configured, true);
    assert.equal(sConfigured.boardAvailable, true);
    assert.equal(sConfigured.matchedRoot, path.resolve(configuredDir));
    assert.equal(sConfigured.isRegistered, true);
  });

  it("resolveProject disables silent defaultProject fallback by default and unregisterProject cleans registry", async () => {
    const defaultProjDir = path.join(tmpRoot, "default-proj");
    await runInit(["--project", defaultProjDir, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    registerProject({ id: "default-proj", root: defaultProjDir, setDefault: true });

    const unconfiguredDir = path.join(tmpRoot, "unrelated-unconfigured");
    await fs.mkdir(unconfiguredDir, { recursive: true });

    // Omitted projectRef in unconfigured cwd must NOT leak defaultProject
    assert.throws(
      () => resolveProject(undefined, unconfiguredDir),
      (err: unknown) =>
        err instanceof WorkspaceNotConfiguredError &&
        err.code === "WORKSPACE_NOT_CONFIGURED",
    );

    // Explicit allowDefaultFallback=true preserves defaultProject fallback
    const fallbackResolved = resolveProject(undefined, unconfiguredDir, {
      allowDefaultFallback: true,
    });
    assert.equal(fallbackResolved.id, "default-proj");

    // Explicit directory path to unconfigured dir throws WORKSPACE_NOT_CONFIGURED
    assert.throws(
      () => resolveProject(unconfiguredDir),
      (err: unknown) =>
        err instanceof WorkspaceNotConfiguredError &&
        err.code === "WORKSPACE_NOT_CONFIGURED",
    );

    // Configured team.yaml with deleted board.json throws BOARD_MISSING
    const noBoardDir = path.join(tmpRoot, "no-board");
    await runInit(["--project", noBoardDir, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    await fs.rm(path.join(noBoardDir, "pipeline", "board.json"));
    assert.throws(
      () => resolveProject(noBoardDir),
      (err: unknown) =>
        err instanceof WorkspaceNotConfiguredError &&
        err.code === "BOARD_MISSING",
    );

    // unregisterProject removes entry and clears defaultProject
    const unreg = await unregisterProject(defaultProjDir);
    assert.equal(unreg.removed.length, 1);
    assert.equal(unreg.clearedDefault, true);
    assert.equal(loadRegistry().defaultProject, undefined);
    assert.ok(!listProjects().some((p) => p.id === "default-proj"));
  });

  it("CLI commands guard unconfigured workspaces cleanly without stray files or raw ENOENT", async () => {
    const unconfDir = path.join(tmpRoot, "cli-unconf");
    await fs.mkdir(unconfDir, { recursive: true });

    await assert.rejects(
      () => runSync(["--project", unconfDir, "--quiet"]),
      (err: unknown) => err instanceof WorkspaceNotConfiguredError,
    );
    await assert.rejects(
      () => runUpgrade(["--project", unconfDir, "--quiet"]),
      (err: unknown) => err instanceof WorkspaceNotConfiguredError,
    );

    for (const modelArgs of [
      ["set-tier", "claude-code", "balanced", "claude-sonnet-4-6", "--scope", "workspace", "--project", unconfDir, "--quiet"],
      ["set-role", "backend-engineer", "--tier", "reasoning", "--project", unconfDir, "--quiet"],
      ["set-policy", "pinned", "--project", unconfDir, "--quiet"],
      ["set-questions", "native-ide", "--project", unconfDir, "--quiet"],
      ["adopt", "--project", unconfDir, "--quiet"],
      ["reset", "--scope", "workspace", "--project", unconfDir, "--quiet"],
    ]) {
      await assert.rejects(
        () => runModelsCli(modelArgs),
        (err: unknown) => err instanceof WorkspaceNotConfiguredError,
      );
    }

    // Verify no stray .agent-team/model-index.json was created
    await assert.rejects(() => fs.stat(path.join(unconfDir, ".agent-team")));

    // Global scope & show remain allowed without workspace
    const showRes = (await runModelsCli(["show", "--layer", "built-in", "--project", unconfDir, "--quiet"])) as { ok: boolean };
    assert.equal(showRes.ok, true);
    const globalTierRes = (await runModelsCli([
      "set-tier",
      "claude-code",
      "fast",
      "claude-haiku-4-5",
      "--scope",
      "global",
      "--project",
      unconfDir,
      "--quiet",
    ])) as { ok: boolean };
    assert.equal(globalTierRes.ok, true);

    // Doctor includes workspaceStatus
    const docReport = buildDoctorReport(unconfDir);
    assert.equal(docReport.workspaceStatus.state, "unconfigured");

    // Formatter output check
    try {
      resolveProject(unconfDir);
      assert.fail("Expected WorkspaceNotConfiguredError");
    } catch (err) {
      assert.ok(err instanceof WorkspaceNotConfiguredError);
      const formatted = formatWorkspaceGuardError(err, {
        command: "board",
        json: true,
        ide: "claude-code",
      });
      assert.match(formatted.text, /Workspace Not Set Up/);
      assert.match(formatted.text, /npx agent-studio init --ides claude-code/);
      assert.equal(formatted.jsonPayload.ok, false);
      assert.equal(formatted.jsonPayload.errorCode, "WORKSPACE_NOT_CONFIGURED");
    }

    // End-to-end CLI subprocess check with --json on dist/cli/index.js
    const cliEntry = path.resolve(process.cwd(), "dist", "cli", "index.js");
    for (const cliArgs of [
      [cliEntry, "sync", "--json"],
      [cliEntry, "board", "status", "--json"],
      [cliEntry, "models", "set-tier", "claude-code", "fast", "claude-haiku-4-5", "--scope", "workspace", "--json"],
    ]) {
      const proc = spawnSync(process.execPath, cliArgs, {
        cwd: unconfDir,
        encoding: "utf8",
        env: { ...process.env },
      });
      assert.equal(proc.status, 1, `Expected exit code 1 for ${cliArgs.join(" ")}`);
      const parsed = JSON.parse(proc.stdout) as {
        ok: boolean;
        errorCode: string;
        status: { state: string };
      };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.errorCode, "WORKSPACE_NOT_CONFIGURED");
      assert.equal(parsed.status.state, "unconfigured");
    }
  });

  it("MCP server returns friendly WORKSPACE_NOT_CONFIGURED structuredContent & workspaceStatus", async () => {
    const unconfDir = path.join(tmpRoot, "mcp-unconf");
    await fs.mkdir(unconfDir, { recursive: true });

    const agg = new TelemetryAggregator({
      brainDir: path.join(tmpRoot, "brain"),
      claudeDir: path.join(tmpRoot, "claude"),
      vscodeDir: path.join(tmpRoot, "vscode"),
      copilotHomeDir: path.join(tmpRoot, "copilot"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [unconfDir],
    });
    const opts = { aggregator: agg, cwd: unconfDir };

    try {
      for (const call of [
        { name: "board", arguments: { op: "status" } },
        { name: "testrun", arguments: { op: "list" } },
        { name: "app_get_board", arguments: { workspace: unconfDir } },
      ]) {
        const resp = await handleJsonRpcMessage(
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: call },
          opts,
        );
        const res = resp?.result as {
          isError?: boolean;
          content?: Array<{ text: string }>;
          structuredContent?: { ok?: boolean; errorCode?: string; workspaceStatus?: { state: string } };
        };
        assert.equal(res.isError, true);
        assert.equal(res.structuredContent?.ok, false);
        assert.equal(res.structuredContent?.errorCode, "WORKSPACE_NOT_CONFIGURED");
        assert.equal(res.structuredContent?.workspaceStatus?.state, "unconfigured");
        assert.match(res.content?.[0]?.text ?? "", /npx agent-studio init/);
      }

      const wsResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "app_get_workspace_status", arguments: { workspace: unconfDir } },
        },
        opts,
      );
      const wsSc = (wsResp?.result as { structuredContent?: { state?: string; configured?: boolean } })
        ?.structuredContent;
      assert.equal(wsSc?.state, "unconfigured");
      assert.equal(wsSc?.configured, false);

      const teamResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "app_get_team", arguments: { workspace: unconfDir } },
        },
        opts,
      );
      const teamSc = (teamResp?.result as { structuredContent?: { workspaceStatus?: { state: string } } })
        ?.structuredContent;
      assert.equal(teamSc?.workspaceStatus?.state, "unconfigured");

      const docResp = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "app_get_doctor", arguments: { workspace: unconfDir } },
        },
        opts,
      );
      const docSc = (docResp?.result as { structuredContent?: { workspaceStatus?: { state: string } } })
        ?.structuredContent;
      assert.equal(docSc?.workspaceStatus?.state, "unconfigured");
    } finally {
      agg.dispose();
    }
  });

  it("HTTP server exposes /api/workspace/status, /api/workspace/init, and guards unconfigured routes", async () => {
    const unconfDir = path.join(tmpRoot, "http-unconf");
    await fs.mkdir(unconfDir, { recursive: true });

    const studio = createStudioServer({
      brainDir: path.join(tmpRoot, "h-brain"),
      claudeDir: path.join(tmpRoot, "h-claude"),
      vscodeDir: path.join(tmpRoot, "h-vscode"),
      copilotHomeDir: path.join(tmpRoot, "h-copilot"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [unconfDir],
      doctorProvider: async (root) => buildDoctorReport(root ?? unconfDir),
    });
    const addr = await studio.listen(0, "127.0.0.1");
    const base = `http://${addr.host}:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${studio.authToken}` };

    try {
      // GET /api/workspace/status
      const statusRes = await fetch(
        `${base}/api/workspace/status?workspace=${encodeURIComponent(unconfDir)}`,
        { headers: authHeaders },
      );
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as { ok: boolean; status: { state: string } };
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.status.state, "unconfigured");

      // GET /api/board -> 404 with workspaceStatus and no raw board.json missing leak
      const boardRes = await fetch(
        `${base}/api/board?workspace=${encodeURIComponent(unconfDir)}`,
        { headers: authHeaders },
      );
      assert.equal(boardRes.status, 404);
      const boardJson = (await boardRes.json()) as {
        ok: boolean;
        errorCode: string;
        error: string;
        workspaceStatus: { state: string };
      };
      assert.equal(boardJson.ok, false);
      assert.equal(boardJson.errorCode, "WORKSPACE_NOT_CONFIGURED");
      assert.equal(boardJson.workspaceStatus.state, "unconfigured");
      assert.doesNotMatch(boardJson.error, /board\.json missing/);

      // GET /api/team & /api/doctor include workspaceStatus
      const teamJson = (await (
        await fetch(`${base}/api/team?workspace=${encodeURIComponent(unconfDir)}`, {
          headers: authHeaders,
        })
      ).json()) as { workspaceStatus: { state: string } };
      assert.equal(teamJson.workspaceStatus.state, "unconfigured");

      const docJson = (await (
        await fetch(`${base}/api/doctor?workspace=${encodeURIComponent(unconfDir)}`, {
          headers: authHeaders,
        })
      ).json()) as { workspaceStatus: { state: string } };
      assert.equal(docJson.workspaceStatus.state, "unconfigured");

      // PATCH /api/team/routing -> 404 WORKSPACE_NOT_CONFIGURED
      const routingRes = await fetch(`${base}/api/team/routing`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          workspace: unconfDir,
          workflow: { policy: "pinned" },
        }),
      });
      assert.equal(routingRes.status, 404);
      const routingJson = (await routingRes.json()) as { errorCode: string };
      assert.equal(routingJson.errorCode, "WORKSPACE_NOT_CONFIGURED");

      // POST /api/workspace/init rejects untrusted origin (403)
      const evilRes = await fetch(`${base}/api/workspace/init`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          ...authHeaders,
        },
        body: JSON.stringify({ workspace: unconfDir }),
      });
      assert.equal(evilRes.status, 403);

      // POST /api/workspace/init rejects os.homedir() (400)
      const homeRes = await fetch(`${base}/api/workspace/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ workspace: os.homedir() }),
      });
      assert.equal(homeRes.status, 400);

      // POST /api/workspace/init initializes workspace (200)
      const initRes = await fetch(`${base}/api/workspace/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          workspace: unconfDir,
          ides: ["claude-code"],
        }),
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        ok: boolean;
        status: { state: string; configured: boolean; hasBoardFile: boolean };
      };
      assert.equal(initJson.ok, true);
      assert.equal(initJson.status.state, "configured");
      assert.equal(initJson.status.configured, true);
      assert.equal(initJson.status.hasBoardFile, true);
    } finally {
      await studio.close();
    }
  });
});
