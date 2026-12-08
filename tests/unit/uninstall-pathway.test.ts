import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  boardAdd,
  initBoardFile,
  listProjects,
  loadRegistry,
  resolveProject,
} from "../../src/board/index.js";
import { runInit } from "../../src/cli/commands/init.js";
import { runUninstall } from "../../src/cli/commands/uninstall.js";
import {
  compileTeam,
  executeUninstall,
  installGlobalSetupAgent,
  planUninstall,
} from "../../src/compiler/index.js";
import {
  getInstallManifestPath,
  readGlobalInstallManifestSync,
  readInstallManifestSync,
} from "../../src/schema/install-manifest.js";
import { createStudioServer } from "../../src/server/http-server.js";

describe("Safe uninstall pathway, provenance manifest & pre-execution review (S1-101)", () => {
  let tmpRoot: string;
  let origStudioHome: string | undefined;
  let origHome: string | undefined;
  let origCopilotHome: string | undefined;
  let origVsCodeUserDir: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "av-uninstall-"));
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    origHome = process.env.HOME;
    origCopilotHome = process.env.COPILOT_HOME;
    origVsCodeUserDir = process.env.VSCODE_USER_DIR;

    const homeDir = path.join(tmpRoot, "home");
    process.env.HOME = homeDir;
    process.env.AGENT_STUDIO_HOME = path.join(homeDir, ".agent-studio");
    process.env.COPILOT_HOME = path.join(homeDir, ".copilot");
    process.env.VSCODE_USER_DIR = path.join(tmpRoot, "vscode-user");
    await fs.mkdir(homeDir, { recursive: true });
  });

  afterEach(async () => {
    if (origStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origStudioHome;

    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;

    if (origCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = origCopilotHome;

    if (origVsCodeUserDir === undefined) delete process.env.VSCODE_USER_DIR;
    else process.env.VSCODE_USER_DIR = origVsCodeUserDir;

    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("clean install -> deterministic manifest -> default deletes created board (even non-empty) unless --keep-board", async () => {
    const repo = path.join(tmpRoot, "clean-app");
    await fs.mkdir(repo, { recursive: true });

    await runInit(["--project", repo, "--non-interactive", "--quiet"]);

    // Verify deterministic .install-manifest.json and 0-byte diff on re-sync
    const manifestPath = getInstallManifestPath(repo);
    const manifestBefore = await fs.readFile(manifestPath, "utf8");
    const parsedManifest = readInstallManifestSync(repo);
    assert.ok(parsedManifest);
    assert.equal(parsedManifest.boardCreatedByAgentStudio, true);
    assert.equal(
      parsedManifest.entries["pipeline/board.json"]?.ownership,
      "created-by-agent-studio",
    );
    compileTeam(repo);
    const manifestAfter = await fs.readFile(manifestPath, "utf8");
    assert.equal(manifestAfter, manifestBefore);

    // Add a board item so pipeline/board.json is non-empty
    const proj = resolveProject(repo);
    await boardAdd(
      { project: proj },
      { type: "task", title: "Sample item", role: "backend" },
    );

    // Also simulate runtime telemetry file
    await fs.mkdir(path.join(repo, ".agent-studio"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".agent-studio", "telemetry.jsonl"),
      '{"id":"ev1"}\n',
      "utf8",
    );

    // Preview plan reports non-empty board counts and marks board as delete by default
    const plan = planUninstall({ projectRoot: repo });
    const boardPlanItem = plan.items.find((i) => i.path === "pipeline/board.json");
    assert.ok(boardPlanItem);
    assert.equal(boardPlanItem.kind, "delete");
    assert.match(boardPlanItem.detail ?? "", /1 item\(s\)/);

    // --keep-board preserves pipeline/board.json in preview
    const keepPlan = planUninstall({ projectRoot: repo, boardHandling: "keep" });
    const keepBoardItem = keepPlan.items.find((i) => i.path === "pipeline/board.json");
    assert.equal(keepBoardItem?.kind, "preserve");

    // Clean single-IDE (claude-code) install produces 0 bogus manual-review items
    const singleIdeRepo = path.join(tmpRoot, "single-ide-clean");
    await fs.mkdir(singleIdeRepo, { recursive: true });
    await runInit(["--project", singleIdeRepo, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    const singlePlan = planUninstall({ projectRoot: singleIdeRepo });
    assert.equal(singlePlan.summary.manualReviewCount, 0);
    assert.deepEqual(
      singlePlan.items.filter((i) => i.kind === "manual-review"),
      [],
    );
    await runUninstall(["--project", singleIdeRepo, "--yes", "--quiet"]);

    // Execute uninstall with default boardHandling -> removes everything and unregisters
    const res = await runUninstall(["--project", repo, "--yes", "--quiet"]);
    assert.equal(res.ok, true);
    assert.ok(res.result);
    assert.equal(res.result.failed.length, 0);
    assert.ok(res.result.deleted.includes("pipeline/board.json"));
    assert.ok(res.result.deleted.includes(".mcp.json"));
    assert.ok(res.result.deleted.includes(".agent-studio/telemetry.jsonl"));
    assert.ok(res.result.unregistered.includes(parsedManifest.projectId));

    for (const removedRel of [
      ".agent-team",
      ".agents",
      ".claude",
      ".github",
      ".mcp.json",
      "CLAUDE.md",
      "pipeline/board.json",
      ".agent-studio",
    ]) {
      await assert.rejects(() => fs.stat(path.join(repo, removedRel)));
    }

    assert.equal(listProjects().length, 0);
    assert.equal(loadRegistry().defaultProject, undefined);
  });

  it("preserves all pre-existing AI artifacts, custom board, and post-install edits via surgical unmerge", async () => {
    const repo = path.join(tmpRoot, "preexisting-app");
    await fs.mkdir(path.join(repo, ".claude", "agents"), { recursive: true });
    await fs.mkdir(path.join(repo, ".claude", "skills", "deploy"), { recursive: true });
    await fs.mkdir(path.join(repo, ".github", "agents"), { recursive: true });
    await fs.mkdir(path.join(repo, ".agents", "plugins", "other-plugin"), {
      recursive: true,
    });

    const agentsMd = "# Repo Instructions\n\nKeep me byte-identical.\n";
    const origClaudeMd = "# My Claude Rules\n\nAlways write tests.\n";
    const origCopilotInstr = "# Copilot Notes\n\nFollow repo conventions.\n";
    const origMcp = JSON.stringify(
      { mcpServers: { github: { command: "npx", args: ["-y", "gh-mcp"] } } },
      null,
      2,
    ) + "\n";
    const origClaudeSettings = JSON.stringify(
      {
        permissions: { allow: ["Bash(npm test)"] },
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo custom-hook" }] },
          ],
        },
      },
      null,
      2,
    ) + "\n";
    const customClaudeAgent = "---\nname: custom\n---\n\nCustom agent prompt.\n";
    const customSkill = "---\nname: deploy\n---\n\nDeploy workflow.\n";
    const customCopilotAgent = "---\nname: Custom\n---\n\nCustom copilot agent.\n";
    const siblingPlugin = '{"name":"other-plugin"}\n';

    await fs.writeFile(path.join(repo, "AGENTS.md"), agentsMd, "utf8");
    await fs.writeFile(path.join(repo, "CLAUDE.md"), origClaudeMd, "utf8");
    await fs.writeFile(
      path.join(repo, ".github", "copilot-instructions.md"),
      origCopilotInstr,
      "utf8",
    );
    await fs.writeFile(path.join(repo, ".mcp.json"), origMcp, "utf8");
    await fs.writeFile(
      path.join(repo, ".claude", "settings.json"),
      origClaudeSettings,
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, ".claude", "agents", "custom.md"),
      customClaudeAgent,
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, ".claude", "skills", "deploy", "SKILL.md"),
      customSkill,
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, ".github", "agents", "custom.agent.md"),
      customCopilotAgent,
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, ".agents", "plugins", "other-plugin", "plugin.json"),
      siblingPlugin,
      "utf8",
    );

    // Pre-existing board before init
    await initBoardFile(path.join(repo, "pipeline", "board.json"), {
      projectId: "preexisting-app",
    });

    await runInit(["--project", repo, "--non-interactive", "--quiet"]);
    compileTeam(repo);

    const manifest = readInstallManifestSync(repo);
    assert.ok(manifest);
    assert.equal(manifest.boardCreatedByAgentStudio, false);
    assert.ok(manifest.preExistingAiArtifacts.includes("AGENTS.md"));
    assert.ok(manifest.preExistingAiArtifacts.includes(".claude/agents/custom.md"));
    assert.equal(manifest.entries["CLAUDE.md"]?.ownership, "merged-into-existing");
    assert.equal(manifest.entries[".mcp.json"]?.ownership, "merged-into-existing");

    // Simulate post-install user edits to CLAUDE.md and .mcp.json
    const currentClaude = await fs.readFile(path.join(repo, "CLAUDE.md"), "utf8");
    await fs.writeFile(
      path.join(repo, "CLAUDE.md"),
      `${currentClaude}\n## Post-Install Section\n\nKeep this post-install note!\n`,
      "utf8",
    );
    const currentMcp = JSON.parse(
      await fs.readFile(path.join(repo, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    currentMcp.mcpServers.postgres = { command: "npx", args: ["-y", "pg-mcp"] };
    await fs.writeFile(
      path.join(repo, ".mcp.json"),
      JSON.stringify(currentMcp, null, 2) + "\n",
      "utf8",
    );

    // Uninstall (even if --delete-board is passed, pre-existing board must remain preserved)
    const res = await runUninstall([
      "--project",
      repo,
      "--delete-board",
      "--yes",
      "--quiet",
    ]);
    assert.equal(res.ok, true);
    assert.ok(res.result);
    assert.equal(res.result.failed.length, 0);

    // Pre-existing files preserved byte-for-byte
    assert.equal(await fs.readFile(path.join(repo, "AGENTS.md"), "utf8"), agentsMd);
    assert.equal(
      await fs.readFile(path.join(repo, ".claude", "agents", "custom.md"), "utf8"),
      customClaudeAgent,
    );
    assert.equal(
      await fs.readFile(
        path.join(repo, ".claude", "skills", "deploy", "SKILL.md"),
        "utf8",
      ),
      customSkill,
    );
    assert.equal(
      await fs.readFile(
        path.join(repo, ".github", "agents", "custom.agent.md"),
        "utf8",
      ),
      customCopilotAgent,
    );
    assert.equal(
      await fs.readFile(
        path.join(repo, ".agents", "plugins", "other-plugin", "plugin.json"),
        "utf8",
      ),
      siblingPlugin,
    );
    await fs.stat(path.join(repo, "pipeline", "board.json"));

    // Surgically unmerged CLAUDE.md keeps pre-existing AND post-install text without managed block
    const unmergedClaude = await fs.readFile(path.join(repo, "CLAUDE.md"), "utf8");
    assert.match(unmergedClaude, /Always write tests/);
    assert.match(unmergedClaude, /Keep this post-install note/);
    assert.doesNotMatch(unmergedClaude, /agent-studio:begin/);

    // Surgically unmerged .github/copilot-instructions.md
    const unmergedCopilot = await fs.readFile(
      path.join(repo, ".github", "copilot-instructions.md"),
      "utf8",
    );
    assert.match(unmergedCopilot, /Follow repo conventions/);
    assert.doesNotMatch(unmergedCopilot, /agent-studio:begin/);

    // Surgically unmerged .mcp.json keeps github and postgres, removes agent-studio
    const unmergedMcp = JSON.parse(
      await fs.readFile(path.join(repo, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    assert.ok(unmergedMcp.mcpServers.github);
    assert.ok(unmergedMcp.mcpServers.postgres);
    assert.equal(unmergedMcp.mcpServers["agent-studio"], undefined);

    // Surgically unmerged .claude/settings.json keeps permissions & custom hook
    const unmergedSettings = JSON.parse(
      await fs.readFile(path.join(repo, ".claude", "settings.json"), "utf8"),
    ) as { permissions?: unknown; hooks?: { PreToolUse?: Array<{ hooks?: Array<{ command?: string }> }> } };
    assert.ok(unmergedSettings.permissions);
    assert.equal(unmergedSettings.hooks?.PreToolUse?.length, 1);
    assert.equal(
      unmergedSettings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command,
      "echo custom-hook",
    );

    // Agent Studio's own directories were removed
    await assert.rejects(() => fs.stat(path.join(repo, ".agent-team")));
    await assert.rejects(() =>
      fs.stat(path.join(repo, ".agents", "plugins", "preexisting-app-team")),
    );
  });

  it("restores pre-existing files overwritten via --force from .install-backups/", async () => {
    const repo = path.join(tmpRoot, "force-restore");
    await fs.mkdir(path.join(repo, ".claude", "agents"), { recursive: true });
    const origOrchestrator = "# My Hand-Crafted Orchestrator\n\nDo not lose me!\n";
    const orchPath = path.join(repo, ".claude", "agents", "orchestrator.md");
    await fs.writeFile(orchPath, origOrchestrator, "utf8");

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--force",
      "--non-interactive",
      "--quiet",
    ]);

    const manifest = readInstallManifestSync(repo);
    assert.ok(manifest);
    const entry = manifest.entries[".claude/agents/orchestrator.md"];
    assert.equal(entry?.ownership, "forced-over-preexisting");
    assert.ok(entry?.backupRelPath);
    assert.notEqual(await fs.readFile(orchPath, "utf8"), origOrchestrator);

    const res = await runUninstall(["--project", repo, "--yes", "--quiet"]);
    assert.equal(res.ok, true);
    assert.ok(res.result?.restored.includes(".claude/agents/orchestrator.md"));
    assert.equal(await fs.readFile(orchPath, "utf8"), origOrchestrator);
    await assert.rejects(() => fs.stat(path.join(repo, ".agent-team")));
  });

  it("handles pre-manifest legacy workspaces, malformed JSON, unclosed markers, --preserve-modified & non-empty board", async () => {
    const repo = path.join(tmpRoot, "legacy-ws");
    await fs.mkdir(repo, { recursive: true });
    await runInit(["--project", repo, "--ides", "claude-code", "--non-interactive", "--quiet"]);

    // Add an item so board is non-empty
    const proj = resolveProject(repo);
    await boardAdd(
      { project: proj },
      { type: "task", title: "Legacy board item", role: "backend" },
    );

    // Strip .install-manifest.json to simulate pre-S1-101 legacy workspace
    await fs.rm(getInstallManifestPath(repo), { force: true });

    // Create malformed .mcp.json, unclosed marker in CLAUDE.md, modified generated file, and unmarked file
    await fs.writeFile(path.join(repo, ".mcp.json"), "{ invalid json", "utf8");
    await fs.writeFile(
      path.join(repo, "CLAUDE.md"),
      "# Header\n<!-- agent-studio:begin -->\nUnclosed block\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, ".claude", "agents", "architect.md"),
      (await fs.readFile(path.join(repo, ".claude", "agents", "architect.md"), "utf8")) +
        "\nUser edited this generated file.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, ".claude", "agents", "unmarked.md"),
      "# Unmarked user file\n",
      "utf8",
    );

    const preview = planUninstall({ projectRoot: repo, preserveModified: true });
    assert.equal(preview.hasInstallManifest, false);

    const byPath = new Map(preview.items.map((i) => [i.path, i]));
    assert.equal(byPath.get(".mcp.json")?.kind, "manual-review");
    assert.equal(byPath.get("CLAUDE.md")?.kind, "manual-review");
    assert.equal(byPath.get(".claude/agents/architect.md")?.kind, "manual-review");
    assert.equal(byPath.get(".claude/agents/backend-engineer.md")?.kind, "delete");
    assert.equal(byPath.get(".claude/agents/unmarked.md")?.kind, "preserve");
    // Pre-manifest non-empty board defaults to preserve under "auto"
    assert.equal(byPath.get("pipeline/board.json")?.kind, "preserve");

    const res = await executeUninstall({
      projectRoot: repo,
      preserveModified: true,
      confirm: true,
    });
    assert.equal(res.ok, true);
    assert.equal(await fs.readFile(path.join(repo, ".mcp.json"), "utf8"), "{ invalid json");
    assert.match(
      await fs.readFile(path.join(repo, "CLAUDE.md"), "utf8"),
      /Unclosed block/,
    );
    await fs.stat(path.join(repo, ".claude", "agents", "architect.md"));
    await fs.stat(path.join(repo, ".claude", "agents", "unmarked.md"));
    await fs.stat(path.join(repo, "pipeline", "board.json"));
    await assert.rejects(() =>
      fs.stat(path.join(repo, ".claude", "agents", "backend-engineer.md")),
    );
  });

  it("enforces --dry-run, non-TTY refusal, interactive prompt cancel, and HTTP two-phase planHash", async () => {
    const repo = path.join(tmpRoot, "confirm-gates");
    await fs.mkdir(repo, { recursive: true });
    await runInit(["--project", repo, "--ides", "claude-code", "--non-interactive", "--quiet"]);

    // 1. --dry-run mutates 0 bytes
    const dryRes = await runUninstall(["--project", repo, "--dry-run", "--quiet"]);
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    await fs.stat(path.join(repo, ".agent-team", "team.yaml"));
    assert.equal(listProjects().length, 1);

    // 2. Non-TTY without --yes refuses cleanly
    const nonTtyRes = await runUninstall(["--project", repo, "--quiet"], {
      isTty: false,
      setExitCode: false,
    });
    assert.equal(nonTtyRes.ok, false);
    assert.equal(nonTtyRes.aborted, true);
    await fs.stat(path.join(repo, ".agent-team", "team.yaml"));

    // 3. Interactive TTY decline cancels cleanly
    const cancelRes = await runUninstall(["--project", repo, "--quiet"], {
      isTty: true,
      promptConfirm: async () => false,
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.aborted, true);
    await fs.stat(path.join(repo, ".agent-team", "team.yaml"));

    // 4. HTTP preview + stale planHash (409) + valid execute (200)
    const studio = createStudioServer({
      brainDir: path.join(tmpRoot, "u-brain"),
      claudeDir: path.join(tmpRoot, "u-claude"),
      vscodeDir: path.join(tmpRoot, "u-vscode"),
      copilotHomeDir: path.join(tmpRoot, "u-copilot"),
      includeGlobalTelemetryFile: false,
      extraWorkspaces: [repo],
    });
    const addr = await studio.listen(0, "127.0.0.1");
    const base = `http://${addr.host}:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${studio.authToken}` };

    try {
      const previewRes = await fetch(`${base}/api/workspace/uninstall/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ workspace: repo }),
      });
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as {
        ok: boolean;
        plan: { planHash: string };
      };
      assert.equal(previewJson.ok, true);
      assert.ok(previewJson.plan.planHash);

      // Untrusted origin -> 403
      const evilRes = await fetch(`${base}/api/workspace/uninstall`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          ...authHeaders,
        },
        body: JSON.stringify({
          workspace: repo,
          confirm: true,
          planHash: previewJson.plan.planHash,
        }),
      });
      assert.equal(evilRes.status, 403);

      // Missing confirm: true -> 400
      const noConfirmRes = await fetch(`${base}/api/workspace/uninstall`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          workspace: repo,
          confirm: false,
          planHash: previewJson.plan.planHash,
        }),
      });
      assert.equal(noConfirmRes.status, 400);

      // Stale planHash -> 409 PLAN_STALE
      const staleRes = await fetch(`${base}/api/workspace/uninstall`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          workspace: repo,
          confirm: true,
          planHash: "0".repeat(64),
        }),
      });
      assert.equal(staleRes.status, 409);
      const staleJson = (await staleRes.json()) as { errorCode: string };
      assert.equal(staleJson.errorCode, "PLAN_STALE");

      // Valid execute -> 200 and transitions workspaceStatus to unconfigured
      const execRes = await fetch(`${base}/api/workspace/uninstall`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          workspace: repo,
          confirm: true,
          planHash: previewJson.plan.planHash,
        }),
      });
      assert.equal(execRes.status, 200);
      const execJson = (await execRes.json()) as {
        ok: boolean;
        workspaceStatus: { state: string };
      };
      assert.equal(execJson.ok, true);
      assert.equal(execJson.workspaceStatus.state, "unconfigured");
    } finally {
      await studio.close();
    }
  });

  it("global uninstall removes only Agent Studio global artifacts and preserves unrelated global user files", async () => {
    const homeDir = process.env.HOME!;
    const copilotHome = process.env.COPILOT_HOME!;
    const vscodeUser = process.env.VSCODE_USER_DIR!;

    // Pre-existing unrelated global user files
    const userClaudeAgent = path.join(homeDir, ".claude", "agents", "my-global.md");
    const userCopilotAgent = path.join(copilotHome, "agents", "custom.agent.md");
    const siblingAgyPlugin = path.join(
      homeDir,
      ".gemini",
      "config",
      "plugins",
      "other-plugin",
      "plugin.json",
    );
    await fs.mkdir(path.dirname(userClaudeAgent), { recursive: true });
    await fs.mkdir(path.dirname(userCopilotAgent), { recursive: true });
    await fs.mkdir(path.dirname(siblingAgyPlugin), { recursive: true });
    await fs.writeFile(userClaudeAgent, "# User global claude agent\n", "utf8");
    await fs.writeFile(userCopilotAgent, "# User global copilot agent\n", "utf8");
    await fs.writeFile(siblingAgyPlugin, '{"name":"other-plugin"}\n', "utf8");

    // Install Agent Studio global files
    const globalRes = installGlobalSetupAgent({
      homeDir,
      copilotHomeDir: copilotHome,
      vscodeUserDir: vscodeUser,
    });
    assert.ok(globalRes.installedFiles.length > 0);
    const gm = readGlobalInstallManifestSync(homeDir);
    assert.ok(gm);
    assert.ok(Object.keys(gm.entries).length > 0);

    // Workspace-only uninstall must NOT touch global files
    const repo = path.join(tmpRoot, "ws-only-check");
    await fs.mkdir(repo, { recursive: true });
    await runInit(["--project", repo, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    await runUninstall(["--project", repo, "--yes", "--quiet"]);
    await fs.stat(path.join(homeDir, ".claude", "agents", "team-setup.md"));

    // Explicit --scope global uninstall removes Agent Studio global files and keeps user global files
    const unRes = await runUninstall(["--scope", "global", "--yes", "--quiet"], {
      homeDir,
      copilotHomeDir: copilotHome,
      vscodeUserDir: vscodeUser,
    });
    assert.equal(unRes.ok, true);
    assert.equal(unRes.result?.failed.length, 0);

    await assert.rejects(() =>
      fs.stat(path.join(homeDir, ".claude", "agents", "team-setup.md")),
    );
    await assert.rejects(() =>
      fs.stat(path.join(copilotHome, "agents", "team-setup.agent.md")),
    );
    await assert.rejects(() =>
      fs.stat(path.join(homeDir, ".gemini", "config", "plugins", "agent-studio")),
    );

    // Unrelated global files remain untouched
    assert.equal(
      await fs.readFile(userClaudeAgent, "utf8"),
      "# User global claude agent\n",
    );
    assert.equal(
      await fs.readFile(userCopilotAgent, "utf8"),
      "# User global copilot agent\n",
    );
    assert.equal(
      await fs.readFile(siblingAgyPlugin, "utf8"),
      '{"name":"other-plugin"}\n',
    );
  });
});
