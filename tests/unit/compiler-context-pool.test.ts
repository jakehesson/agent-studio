import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import { runInit } from "../../src/cli/commands/init.js";
import { runUninstall } from "../../src/cli/commands/uninstall.js";
import {
  checkTeamDrift,
  compileTeam,
  mapCapabilitiesToAntigravity,
  mapCapabilitiesToClaudeCode,
  mapCapabilitiesToCopilotVsCode,
} from "../../src/compiler/index.js";
import { renderSharedTeamRules, splitFrontmatter } from "../../src/compiler/shared.js";
import { readInstallManifestSync } from "../../src/schema/install-manifest.js";
import { CapabilitySchema } from "../../src/schema/team.js";
import {
  buildDefaultTeamManifest,
  DEFAULT_WORKSPACE_GITIGNORE_ENTRIES,
  ensureWorkspaceGitignore,
  getDefaultSkills,
  renderArchitectPrompt,
  renderBackendEngineerPrompt,
  renderCodeReviewerPrompt,
  renderFrontendEngineerPrompt,
  renderOrchestratorPrompt,
  renderQaValidatorPrompt,
  scaffoldAgentTeam,
} from "../../src/templates/index.js";

const REPO_ROOT = path.resolve(process.cwd());
const tempDirs: string[] = [];
const savedEnv = {
  AGENT_STUDIO_HOME: process.env.AGENT_STUDIO_HOME,
  COPILOT_HOME: process.env.COPILOT_HOME,
  HOME: process.env.HOME,
  VSCODE_USER_DIR: process.env.VSCODE_USER_DIR,
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnvVar(
  key: "AGENT_STUDIO_HOME" | "COPILOT_HOME" | "HOME" | "VSCODE_USER_DIR",
  val: string | undefined,
): void {
  if (val === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = val;
  }
}

afterEach(() => {
  process.exitCode = 0;
  restoreEnvVar("AGENT_STUDIO_HOME", savedEnv.AGENT_STUDIO_HOME);
  restoreEnvVar("COPILOT_HOME", savedEnv.COPILOT_HOME);
  restoreEnvVar("HOME", savedEnv.HOME);
  restoreEnvVar("VSCODE_USER_DIR", savedEnv.VSCODE_USER_DIR);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Compiler, Templates & .gitignore Context Pool Contract (S1-108)", () => {
  it("supports mcp_context_pool capability across Claude Code, Copilot, and Antigravity", () => {
    assert.equal(CapabilitySchema.parse("mcp_context_pool"), "mcp_context_pool");

    // Claude Code: mcp_board includes context_pool; mcp_context_pool emits context_pool cleanly
    const ccBoard = mapCapabilitiesToClaudeCode(["read", "mcp_board"]);
    assert.ok(ccBoard.includes("mcp__agent-studio__board"));
    assert.ok(ccBoard.includes("mcp__agent-studio__projects"));
    assert.ok(ccBoard.includes("mcp__agent-studio__context_pool"));

    const ccPoolOnly = mapCapabilitiesToClaudeCode(["read", "mcp_context_pool"]);
    assert.deepEqual(ccPoolOnly, ["Read", "mcp__agent-studio__context_pool"]);

    const ccBoth = mapCapabilitiesToClaudeCode(["mcp_board", "mcp_context_pool"]);
    assert.equal(
      ccBoth.filter((t) => t === "mcp__agent-studio__context_pool").length,
      1,
    );

    // Copilot / VS Code: mcp_board -> agent-studio/*, mcp_context_pool -> agent-studio/context_pool
    assert.ok(
      mapCapabilitiesToCopilotVsCode(["mcp_board"]).includes("agent-studio/*"),
    );
    assert.ok(
      mapCapabilitiesToCopilotVsCode(["mcp_context_pool"]).includes(
        "agent-studio/context_pool",
      ),
    );
    assert.ok(
      mapCapabilitiesToCopilotVsCode(["mcp_context_pool"], {
        harness: "legacy-local",
      }).includes("agent-studio/context_pool"),
    );

    // Antigravity: mcp_context_pool sets inheritMcp = true
    const agyPool = mapCapabilitiesToAntigravity(["read", "mcp_context_pool"]);
    assert.equal(agyPool.inheritMcp, true);
    assert.deepEqual(agyPool.tools, ["read_file"]);
  });

  it("renders Shared Worker Context Pool rules with Layer 0 + Layer 2 determinism", () => {
    const repo = makeTempDir("av-cp-rules-");
    const { manifest } = buildDefaultTeamManifest(repo, {
      projectId: "pool-app",
      projectTitle: "Pool App",
    });

    // Write a fake runtime context-pool.json and verify it never leaks into compiled rules
    fs.mkdirSync(path.join(repo, "pipeline"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "pipeline", "context-pool.json"),
      JSON.stringify({ secretRuntimeMarker: "NEVER_LEAK_INTO_COMPILED_RULES" }),
      "utf8",
    );

    const rules1 = renderSharedTeamRules(manifest);
    const rules2 = renderSharedTeamRules(manifest);
    assert.equal(rules1, rules2);
    assert.match(rules1, /Shared Worker Context Pool/);
    assert.match(rules1, /pipeline\/context-pool\.json/);
    assert.match(rules1, /context_pool \{ op: "pack" \}/);
    assert.match(rules1, /context_pool \{ op: "put"/);
    assert.doesNotMatch(rules1, /NEVER_LEAK_INTO_COMPILED_RULES/);

    scaffoldAgentTeam(repo, { projectId: "pool-app", projectTitle: "Pool App" });
    const firstCompile = compileTeam(repo);
    assert.ok(firstCompile.written.length > 0);
    const secondCompile = compileTeam(repo);
    assert.equal(secondCompile.written.length, 0);
    assert.equal(secondCompile.merged.length, 0);

    const ccBackend = fs.readFileSync(
      path.join(repo, ".claude", "agents", "backend-engineer.md"),
      "utf8",
    );
    const ccFm = parseYaml(splitFrontmatter(ccBackend).frontmatter ?? "") as {
      tools: string[];
    };
    assert.ok(ccFm.tools.includes("mcp__agent-studio__context_pool"));
  });

  it("ensureWorkspaceGitignore and runInit manage .gitignore idempotently and never strip on uninstall", async () => {
    const fakeHome = makeTempDir("av-gi-home-");
    process.env.HOME = fakeHome;
    process.env.AGENT_STUDIO_HOME = path.join(fakeHome, ".agent-studio");

    // Case 1: Pre-existing .gitignore preserves custom user rules and appends only missing entries
    const repoExisting = makeTempDir("av-gi-existing-");
    const existingGitignore = "node_modules/\ndist/\npipeline/board.json\n";
    fs.writeFileSync(path.join(repoExisting, ".gitignore"), existingGitignore, "utf8");

    const firstPass = ensureWorkspaceGitignore(repoExisting);
    assert.equal(firstPass.created, false);
    assert.equal(firstPass.updated, true);
    assert.deepEqual(firstPass.addedEntries, [
      "pipeline/context-pool.json",
      ".agent-studio/",
      ".agent-team/.install-manifest.json",
    ]);

    const afterFirst = fs.readFileSync(path.join(repoExisting, ".gitignore"), "utf8");
    assert.ok(afterFirst.startsWith("node_modules/\ndist/\npipeline/board.json\n"));
    for (const entry of DEFAULT_WORKSPACE_GITIGNORE_ENTRIES) {
      assert.ok(afterFirst.includes(entry), `Missing ${entry} in .gitignore`);
    }

    const secondPass = ensureWorkspaceGitignore(repoExisting);
    assert.equal(secondPass.created, false);
    assert.equal(secondPass.updated, false);
    assert.deepEqual(secondPass.addedEntries, []);
    assert.equal(
      fs.readFileSync(path.join(repoExisting, ".gitignore"), "utf8"),
      afterFirst,
    );

    // runInit must not overwrite existing .gitignore or claim ownership for deletion
    await runInit(["--project", repoExisting, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    const manifestExisting = readInstallManifestSync(repoExisting);
    assert.ok(manifestExisting);
    assert.equal(manifestExisting.entries[".gitignore"], undefined);

    await runUninstall(["--project", repoExisting, "--yes", "--quiet"]);
    const afterUninstallExisting = fs.readFileSync(
      path.join(repoExisting, ".gitignore"),
      "utf8",
    );
    assert.equal(afterUninstallExisting, afterFirst);

    // Case 2: Absent .gitignore is created and tracked in .install-manifest.json
    const repoFresh = makeTempDir("av-gi-fresh-");
    await runInit(["--project", repoFresh, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    const freshGitignore = fs.readFileSync(path.join(repoFresh, ".gitignore"), "utf8");
    for (const entry of DEFAULT_WORKSPACE_GITIGNORE_ENTRIES) {
      assert.ok(freshGitignore.includes(entry));
    }
    const manifestFresh = readInstallManifestSync(repoFresh);
    assert.ok(manifestFresh);
    assert.equal(
      manifestFresh.entries[".gitignore"]?.ownership,
      "created-by-agent-studio",
    );

    // Re-running init keeps .gitignore byte-identical
    await runInit(["--project", repoFresh, "--ides", "claude-code", "--non-interactive", "--quiet"]);
    assert.equal(
      fs.readFileSync(path.join(repoFresh, ".gitignore"), "utf8"),
      freshGitignore,
    );
  });

  it("includes KV prefix-shaping & context_pool guidance in templates, plugin build, and repo sync", () => {
    const repo = makeTempDir("av-tmpl-cp-");
    const { manifest, detected } = buildDefaultTeamManifest(repo, {
      projectId: "tmpl-app",
      projectTitle: "Template App",
    });

    const skills = getDefaultSkills(detected);
    const tokenEff = skills.find((s) => s.id === "token-efficiency");
    assert.ok(tokenEff);
    assert.match(tokenEff.content, /Shared Worker Context Pool & KV-Aligned Packs/);
    assert.match(tokenEff.content, /maxTokens: 4096/);
    assert.match(tokenEff.content, /1–2s/);

    const orchPrompt = renderOrchestratorPrompt(manifest);
    assert.match(orchPrompt, /context_pool/);
    assert.match(orchPrompt, /packMarkdown/);
    assert.match(orchPrompt, /1–2s/);

    for (const prompt of [
      renderArchitectPrompt(manifest),
      renderBackendEngineerPrompt(manifest),
      renderFrontendEngineerPrompt(manifest),
      renderCodeReviewerPrompt(manifest, detected),
      renderQaValidatorPrompt(manifest),
    ]) {
      assert.match(prompt, /context_pool/);
    }

    // Verify plugin packager embeds Shared Worker Context Pool rules in rules/AGENTS.md
    const tmpPluginDir = makeTempDir("av-plugin-cp-");
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "antigravity-plugin", "scripts", "build-plugin.mjs"),
        "--install-dir",
        tmpPluginDir,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    const pluginRules = fs.readFileSync(
      path.join(tmpPluginDir, "rules", "AGENTS.md"),
      "utf8",
    );
    assert.match(pluginRules, /Shared Worker Context Pool/);
    assert.match(pluginRules, /pipeline\/context-pool\.json/);

    // Verify canonical .agent-team/ in this workspace has zero drift
    const drift = checkTeamDrift(REPO_ROOT);
    assert.equal(drift.ok, true, `Unexpected drift: ${JSON.stringify(drift)}`);
  });
});
