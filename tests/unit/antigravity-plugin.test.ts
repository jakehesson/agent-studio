import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(process.cwd());
const BUILD_SCRIPT = path.join(
  REPO_ROOT,
  "antigravity-plugin",
  "scripts",
  "build-plugin.mjs",
);

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

describe("Native Antigravity MCP App Plugin Packager", () => {
  it("builds and installs a schema-compliant Antigravity plugin bundle with standalone MCP binary", () => {
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as { version: string };

    const tmpInstallDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "av-agy-plugin-"),
    );
    const tmpStudioHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "av-agy-studio-home-"),
    );

    try {
      execFileSync(
        process.execPath,
        [BUILD_SCRIPT, "--install-dir", tmpInstallDir],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...process.env,
            AGENT_STUDIO_HOME: tmpStudioHome,
          },
        },
      );

      // 1. Validate plugin.json strict schema (only allowed top-level fields)
      const pluginJsonPath = path.join(tmpInstallDir, "plugin.json");
      assert.ok(fs.existsSync(pluginJsonPath), "Missing plugin.json");
      const pluginJson = JSON.parse(
        fs.readFileSync(pluginJsonPath, "utf8"),
      ) as Record<string, unknown>;

      for (const key of Object.keys(pluginJson)) {
        assert.ok(
          ALLOWED_PLUGIN_JSON_KEYS.has(key),
          `Disallowed top-level key in plugin.json: ${key}`,
        );
      }
      assert.equal(pluginJson.name, "agent-studio");
      assert.equal(pluginJson.displayName, "Agent Studio");
      assert.equal(pluginJson.version, rootPkg.version);
      assert.equal(pluginJson.logo, "assets/logo.svg");
      assert.ok(
        Array.isArray(pluginJson.suggestedPrompts) &&
          pluginJson.suggestedPrompts.length === 3,
        "plugin.json should include 3 suggestedPrompts",
      );

      // 2. Validate mcp_config.json uses ${PLUGIN_ROOT} and prefixed server name
      const mcpConfigPath = path.join(tmpInstallDir, "mcp_config.json");
      assert.ok(fs.existsSync(mcpConfigPath), "Missing mcp_config.json");
      const mcpConfig = JSON.parse(
        fs.readFileSync(mcpConfigPath, "utf8"),
      ) as {
        mcpServers: Record<
          string,
          { command: string; args: string[]; env?: Record<string, string> }
        >;
      };
      const serverEntry = mcpConfig.mcpServers["agent-studio-app"];
      assert.ok(
        serverEntry,
        'mcp_config.json must declare prefixed server "agent-studio-app"',
      );
      assert.equal(serverEntry.command, "node");
      assert.deepEqual(serverEntry.args, [
        "${PLUGIN_ROOT}/bin/agent-studio-mcp.mjs",
        "mcp",
      ]);
      assert.equal(
        serverEntry.env?.AGENT_STUDIO_APP_HTML,
        "${PLUGIN_ROOT}/bin/app.html",
      );
      assert.equal(serverEntry.env?.AGENT_STUDIO_DATA_DIR, undefined);

      // 3. Validate bundled assets, agents, skills, and plain-Markdown rules
      const expectedFiles = [
        "assets/logo.svg",
        "bin/agent-studio-mcp.mjs",
        "bin/app.html",
        "agents/team-setup.md",
        "agents/handoff-dispatcher.md",
        "skills/team-setup/SKILL.md",
        "skills/handoff/SKILL.md",
        "skills/token-efficiency/SKILL.md",
        "skills/code-review/SKILL.md",
        "skills/architecture-review/SKILL.md",
        "skills/learn/SKILL.md",
        "skills/grill-me/SKILL.md",
        "skills/wayfinder/SKILL.md",
        "rules/AGENTS.md",
      ];
      for (const rel of expectedFiles) {
        const abs = path.join(tmpInstallDir, rel);
        assert.ok(fs.existsSync(abs), `Missing packaged plugin file: ${rel}`);
      }

      const rulesText = fs.readFileSync(
        path.join(tmpInstallDir, "rules", "AGENTS.md"),
        "utf8",
      );
      assert.ok(
        !rulesText.trimStart().startsWith("---"),
        "rules/AGENTS.md must be plain Markdown without YAML frontmatter",
      );
      assert.ok(rulesText.includes("Token & Context Discipline"));
      assert.match(rulesText, /Cap shell & test output/);
      assert.match(rulesText, /Zero redundant calls & error-churn breaker/);
      assert.match(rulesText, /No reasoning tier on routine work/);

      const bundledLearnText = fs.readFileSync(
        path.join(tmpInstallDir, "skills", "learn", "SKILL.md"),
        "utf8",
      );
      assert.ok(bundledLearnText.includes("name: learn"));
      assert.ok(!bundledLearnText.includes("disable-slash-command"));

      const bundledGrillMeText = fs.readFileSync(
        path.join(tmpInstallDir, "skills", "grill-me", "SKILL.md"),
        "utf8",
      );
      assert.ok(bundledGrillMeText.includes("name: grill-me"));
      assert.ok(bundledGrillMeText.includes("ask_human"));
      assert.ok(bundledGrillMeText.includes("fallbackRequired: true"));

      const bundledWayfinderText = fs.readFileSync(
        path.join(tmpInstallDir, "skills", "wayfinder", "SKILL.md"),
        "utf8",
      );
      assert.ok(bundledWayfinderText.includes("name: wayfinder"));
      assert.match(bundledWayfinderText, /disable-model-invocation:\s*true/);
      assert.ok(bundledWayfinderText.includes("docs/discovery/"));

      const htmlText = fs.readFileSync(
        path.join(tmpInstallDir, "bin", "app.html"),
        "utf8",
      );
      assert.match(htmlText, /<!doctype html/i);

      // 4. Verify bundled bin/agent-studio-mcp.mjs runs standalone and reports exact version
      const binPath = path.join(tmpInstallDir, "bin", "agent-studio-mcp.mjs");
      const versionOut = execFileSync(process.execPath, [binPath, "--version"], {
        cwd: tmpInstallDir,
        encoding: "utf8",
        timeout: 10_000,
      }).trim();
      assert.equal(versionOut, rootPkg.version);

      // 5. Refuse to overwrite symlinks inside destRoot
      const outsideTarget = path.join(tmpStudioHome, "outside.txt");
      fs.writeFileSync(outsideTarget, "do-not-overwrite", "utf8");
      const symlinkedPluginJson = path.join(tmpInstallDir, "plugin.json");
      fs.unlinkSync(symlinkedPluginJson);
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideTarget, symlinkedPluginJson, "file");
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        assert.throws(() =>
          execFileSync(
            process.execPath,
            [BUILD_SCRIPT, "--install-dir", tmpInstallDir],
            {
              cwd: REPO_ROOT,
              encoding: "utf8",
              timeout: 30_000,
              env: {
                ...process.env,
                AGENT_STUDIO_HOME: tmpStudioHome,
              },
            },
          ),
        );
      }
    } finally {
      fs.rmSync(tmpInstallDir, { recursive: true, force: true });
      fs.rmSync(tmpStudioHome, { recursive: true, force: true });
    }
  });
});
