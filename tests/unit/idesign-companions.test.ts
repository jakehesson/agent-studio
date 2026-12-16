import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  analyzeMergedWorkspaceFile,
  checkTeamDrift,
  compileTeam,
  planCompiledFiles,
  resolveManagedMcpCompanions,
} from "../../src/compiler/index.js";
import {
  ArchitectureCompanionsSchema,
  ArchitectureGlossarySchema,
  ArchitectureProfileSchema,
  COMPANION_CATALOG,
  CompanionIdSchema,
  FitnessLinterIdSchema,
  ProcessProfileSchema,
  ProcessProjectDesignSchema,
  TeamManifestSchema,
  applyArchitecturePresetToManifest,
  applyProcessPresetToManifest,
  computeCompanionContextTax,
  getArchitecturePreset,
  getProcessPreset,
  parseTeamYaml,
  serializeTeamYaml,
} from "../../src/schema/team.js";
import { scaffoldAgentTeam } from "../../src/templates/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const MINIMAL_TEAM_YAML = `
schemaVersion: 1
project:
  id: demo-companions
  title: Demo Companions
targets:
  - antigravity
  - claude-code
  - copilot-vscode
roster:
  - id: orchestrator
    name: Team Orchestrator
    roleType: orchestrator
    boardRole: orchestrator
    promptFile: agents/orchestrator.md
    capabilities: [read, search, delegate, ask_user, mcp_board]
skills:
  - skills/token-efficiency
`;

describe("IDesign Zero-Bloat Schema Extensions & MCP Companions (S1-163)", () => {
  describe("Backwards-compatible Layer 0 schema extensions", () => {
    it("extends FitnessLinterIdSchema with builtin-ts and keeps existing manifests unchanged", () => {
      assert.ok(FitnessLinterIdSchema.options.includes("builtin-ts"));
      assert.equal(FitnessLinterIdSchema.parse("builtin-ts"), "builtin-ts");

      const manifest = parseTeamYaml(MINIMAL_TEAM_YAML);
      assert.equal(manifest.architecture, undefined);
      assert.equal(manifest.process, undefined);
      const serialized = serializeTeamYaml(manifest);
      assert.equal(serialized.includes("projectDesign:"), false);
      assert.equal(serialized.includes("companions:"), false);
      assert.equal(serialized.includes("glossary:"), false);
      assert.deepEqual(parseTeamYaml(serialized), manifest);
    });

    it("defaults process.projectDesign.enabled to true on idesign-project-design and false on all other presets", () => {
      const idesignProc = getProcessPreset("idesign-project-design").profile;
      assert.equal(idesignProc.projectDesign?.enabled, true);
      assert.equal(idesignProc.projectDesign?.showCriticalPath, true);
      assert.equal(idesignProc.projectDesign?.earnedValue, true);
      assert.equal(idesignProc.projectDesign?.bottleneckThreshold, 3);

      for (const presetId of [
        "agile-scrum",
        "shape-up",
        "spec-lite",
        "custom",
      ] as const) {
        const proc = getProcessPreset(presetId).profile;
        assert.equal(
          proc.projectDesign?.enabled,
          false,
          `${presetId} should default projectDesign.enabled to false`,
        );
      }

      const parsedPd = ProcessProjectDesignSchema.parse({});
      assert.deepEqual(parsedPd, {
        enabled: false,
        showCriticalPath: true,
        earnedValue: true,
        bottleneckThreshold: 3,
      });

      assert.throws(() =>
        ProcessProjectDesignSchema.parse({ bottleneckThreshold: 1 }),
      );
      assert.throws(() =>
        ProcessProjectDesignSchema.parse({ bottleneckThreshold: 21 }),
      );
    });

    it("adopts target projectDesign on unmodified preset switch and preserves custom projectDesign", () => {
      const agile = getProcessPreset("agile-scrum").profile;
      const toIdesign = applyProcessPresetToManifest(
        agile,
        "idesign-project-design",
      );
      assert.equal(toIdesign.ok, true);
      if (!toIdesign.ok) return;
      assert.equal(toIdesign.profile.projectDesign?.enabled, true);

      // Customize projectDesign on agile-scrum -> preserved when switching
      const customizedAgile = getProcessPreset("agile-scrum").profile;
      customizedAgile.projectDesign = {
        enabled: true,
        showCriticalPath: false,
        earnedValue: true,
        bottleneckThreshold: 5,
      };
      const switched = applyProcessPresetToManifest(
        customizedAgile,
        "spec-lite",
      );
      assert.equal(switched.ok, true);
      if (!switched.ok) return;
      assert.deepEqual(switched.profile.projectDesign, {
        enabled: true,
        showCriticalPath: false,
        earnedValue: true,
        bottleneckThreshold: 5,
      });
    });

    it("preserves architecture.companions and architecture.glossary across preset switches", () => {
      const idesign = getArchitecturePreset("idesign").profile;
      idesign.companions = {
        appmap: { enabled: true },
        serena: { enabled: true },
      };
      idesign.glossary = {
        enabled: true,
        path: "docs/GLOSSARY.md",
        maxBytes: 4096,
      };

      const switched = applyArchitecturePresetToManifest(
        idesign,
        "clean-hexagonal",
      );
      assert.equal(switched.ok, true);
      if (!switched.ok) return;
      assert.equal(switched.profile.companions?.appmap?.enabled, true);
      assert.equal(switched.profile.companions?.serena?.enabled, true);
      assert.equal(switched.profile.glossary?.enabled, true);
      assert.equal(switched.profile.glossary?.path, "docs/GLOSSARY.md");
    });

    it("validates ArchitectureGlossarySchema traversal, bounds, and companion control characters", () => {
      const defaults = ArchitectureGlossarySchema.parse({});
      assert.deepEqual(defaults, {
        enabled: false,
        path: "docs/GLOSSARY.md",
        maxBytes: 4096,
      });

      for (const badPath of [
        "../secret.md",
        "docs/../../etc/passwd",
        "/etc/passwd",
        "C:\\Windows\\glossary.md",
        "./docs/GLOSSARY.md",
      ]) {
        assert.equal(
          ArchitectureGlossarySchema.safeParse({ path: badPath }).success,
          false,
          `glossary.path should reject: ${badPath}`,
        );
      }

      assert.equal(
        ArchitectureGlossarySchema.safeParse({ maxBytes: 256 }).success,
        false,
      );
      assert.equal(
        ArchitectureGlossarySchema.safeParse({ maxBytes: 65536 }).success,
        false,
      );

      assert.equal(
        ArchitectureCompanionsSchema.safeParse({
          serena: { enabled: true, command: "uvx\nrm -rf /" },
        }).success,
        false,
      );
      assert.equal(
        ArchitectureCompanionsSchema.safeParse({
          excalidraw: { enabled: true, args: ["ok", "bad\x00arg"] },
        }).success,
        false,
      );
      assert.equal(
        ArchitectureCompanionsSchema.safeParse({
          serena: { enabled: true, command: "   " },
        }).success,
        false,
      );
      assert.equal(
        ArchitectureCompanionsSchema.safeParse({
          serena: { enabled: true, command: "uvx\u0085evil" },
        }).success,
        false,
      );
      assert.equal(
        ArchitectureCompanionsSchema.safeParse({
          excalidraw: { enabled: true, args: ["ok", "bad\u2028line"] },
        }).success,
        false,
      );
    });
  });

  describe("COMPANION_CATALOG & computeCompanionContextTax()", () => {
    it("exports the 5 curated companions with exact kinds and token estimates", () => {
      assert.deepEqual(
        COMPANION_CATALOG.map((c) => [c.id, c.kind, c.estTokens]),
        [
          ["appmap", "skill", 0],
          ["d2", "cli", 0],
          ["serena", "mcp", 10000],
          ["excalidraw", "mcp", 4000],
          ["codescene", "mcp", 5000],
        ],
      );
      assert.deepEqual([...CompanionIdSchema.options], [
        "appmap",
        "d2",
        "serena",
        "excalidraw",
        "codescene",
      ]);
    });

    it("computes green, amber, and red thresholds accurately", () => {
      // Disabled / omitted -> green 0
      const none = computeCompanionContextTax(undefined);
      assert.equal(none.level, "green");
      assert.equal(none.enabledMcpCount, 0);
      assert.equal(none.totalEstTokens, 0);
      assert.deepEqual(none.warnings, []);

      // Skill + CLI -> green 0
      const zeroCost = computeCompanionContextTax({
        appmap: { enabled: true },
        d2: { enabled: true },
      });
      assert.equal(zeroCost.level, "green");
      assert.equal(zeroCost.enabledIds.length, 2);
      assert.equal(zeroCost.enabledMcpCount, 0);
      assert.equal(zeroCost.totalEstTokens, 0);

      // 1 heavy MCP (serena 10k <= 12k) -> green
      const oneMcp = computeCompanionContextTax({
        serena: { enabled: true },
      });
      assert.equal(oneMcp.level, "green");
      assert.equal(oneMcp.enabledMcpCount, 1);
      assert.equal(oneMcp.totalEstTokens, 10000);
      assert.deepEqual(oneMcp.warnings, []);

      // 2 MCPs (excalidraw 4k + codescene 5k = 9k <= 12k, >=2 MCP) -> amber
      const twoSmallMcps = computeCompanionContextTax({
        excalidraw: { enabled: true },
        codescene: { enabled: true },
      });
      assert.equal(twoSmallMcps.level, "amber");
      assert.equal(twoSmallMcps.enabledMcpCount, 2);
      assert.equal(twoSmallMcps.totalEstTokens, 9000);
      assert.equal(twoSmallMcps.warnings.length, 1);

      // 2 MCPs > 12k (serena + excalidraw = 14k) -> amber
      const twoLargerMcps = computeCompanionContextTax({
        serena: { enabled: true },
        excalidraw: { enabled: true },
      });
      assert.equal(twoLargerMcps.level, "amber");
      assert.equal(twoLargerMcps.enabledMcpCount, 2);
      assert.equal(twoLargerMcps.totalEstTokens, 14000);
      assert.equal(twoLargerMcps.warnings.length, 1);

      // 3 MCPs (serena + excalidraw + codescene = 19k) -> red
      const threeMcps = computeCompanionContextTax({
        serena: { enabled: true },
        excalidraw: { enabled: true },
        codescene: { enabled: true },
      });
      assert.equal(threeMcps.level, "red");
      assert.equal(threeMcps.enabledMcpCount, 3);
      assert.equal(threeMcps.totalEstTokens, 19000);
      assert.equal(threeMcps.warnings.length, 1);
    });
  });

  describe("Zero-bytes-when-disabled & clean .mcp.json sync round-trip", () => {
    it("emits byte-for-byte identical MCP & instruction files when companions are omitted or non-MCP only", () => {
      const repoBaseline = makeTempDir("av-comp-base-");
      const repoNonMcp = makeTempDir("av-comp-nonmcp-");
      scaffoldAgentTeam(repoBaseline, {
        projectId: "comp-app",
        projectTitle: "Comp App",
      });
      scaffoldAgentTeam(repoNonMcp, {
        projectId: "comp-app",
        projectTitle: "Comp App",
      });

      const baseYamlPath = path.join(repoBaseline, ".agent-team", "team.yaml");
      const baseManifest = parseTeamYaml(fs.readFileSync(baseYamlPath, "utf8"));
      baseManifest.architecture = ArchitectureProfileSchema.parse({
        preset: "idesign",
      });
      fs.writeFileSync(baseYamlPath, serializeTeamYaml(baseManifest), "utf8");

      const yamlPath = path.join(repoNonMcp, ".agent-team", "team.yaml");
      const manifest = parseTeamYaml(fs.readFileSync(yamlPath, "utf8"));
      manifest.architecture = ArchitectureProfileSchema.parse({
        preset: "idesign",
        companions: {
          appmap: { enabled: true },
          d2: { enabled: true },
          serena: { enabled: false },
        },
      });
      fs.writeFileSync(yamlPath, serializeTeamYaml(manifest), "utf8");

      compileTeam(repoBaseline);
      compileTeam(repoNonMcp);

      const agyRel = path.join(
        ".agents",
        "plugins",
        "comp-app-team",
        "mcp_config.json",
      );
      for (const rel of [
        ".mcp.json",
        agyRel,
        "CLAUDE.md",
        ".github/copilot-instructions.md",
        path.join(".agents", "plugins", "comp-app-team", "rules", "AGENTS.md"),
      ]) {
        const a = fs.readFileSync(path.join(repoBaseline, rel), "utf8");
        const b = fs.readFileSync(path.join(repoNonMcp, rel), "utf8");
        assert.equal(b, a, `Expected 0 extra bytes in ${rel}`);
      }
      assert.equal(
        fs.readFileSync(path.join(repoNonMcp, ".mcp.json"), "utf8").includes(
          "_managedBy",
        ),
        false,
      );
      assert.equal(checkTeamDrift(repoNonMcp).ok, true);
    });

    it("adds enabled MCP companions cleanly without _managedBy, detects drift on disable, and strips only managed entries", () => {
      const repo = makeTempDir("av-comp-roundtrip-");
      scaffoldAgentTeam(repo, {
        projectId: "rt-app",
        projectTitle: "RT App",
      });

      // Pre-existing user MCP server in .mcp.json
      const mcpJsonPath = path.join(repo, ".mcp.json");
      fs.writeFileSync(
        mcpJsonPath,
        JSON.stringify(
          {
            mcpServers: {
              github: { type: "stdio", command: "gh-mcp", args: [] },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const teamYamlPath = path.join(repo, ".agent-team", "team.yaml");
      const manifest = parseTeamYaml(fs.readFileSync(teamYamlPath, "utf8"));
      manifest.architecture = ArchitectureProfileSchema.parse({
        preset: "idesign",
        companions: {
          serena: { enabled: true },
        },
      });
      fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");

      const res1 = compileTeam(repo);
      assert.ok(res1.merged.includes(".mcp.json"));
      assert.equal(checkTeamDrift(repo).ok, true);

      // Idempotent second run -> 0 written/merged
      const res2 = compileTeam(repo);
      assert.deepEqual(res2.written, []);
      assert.deepEqual(res2.merged, []);

      const mcpAfterAdd = JSON.parse(
        fs.readFileSync(mcpJsonPath, "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.ok(mcpAfterAdd.mcpServers["agent-studio"]);
      assert.ok(mcpAfterAdd.mcpServers.github);
      assert.deepEqual(mcpAfterAdd.mcpServers.serena, {
        type: "stdio",
        command: "uvx",
        args: [
          "--from",
          "git+https://github.com/oraios/serena",
          "serena",
          "start-mcp-server",
          "--context",
          "ide-assistant",
        ],
        tools: ["*"],
      });
      assert.equal("_managedBy" in mcpAfterAdd.mcpServers.serena!, false);

      const agyMcpPath = path.join(
        repo,
        ".agents",
        "plugins",
        "rt-app-team",
        "mcp_config.json",
      );
      const agyMcpAfterAdd = JSON.parse(
        fs.readFileSync(agyMcpPath, "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.ok(agyMcpAfterAdd.mcpServers.serena);
      assert.equal(agyMcpAfterAdd.mcpServers.serena?.command, "uvx");

      // Disable serena in team.yaml -> checkTeamDrift detects out-of-date
      manifest.architecture.companions!.serena = { enabled: false };
      fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");

      const drift = checkTeamDrift(repo);
      assert.equal(drift.ok, false);
      assert.ok(drift.entries.some((e) => e.path === ".mcp.json"));
      assert.ok(drift.entries.some((e) => e.path.endsWith("/mcp_config.json")));

      // Re-compile -> cleanly removes serena while preserving github + agent-studio
      compileTeam(repo);
      assert.equal(checkTeamDrift(repo).ok, true);

      const mcpAfterDisable = JSON.parse(
        fs.readFileSync(mcpJsonPath, "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.ok(mcpAfterDisable.mcpServers["agent-studio"]);
      assert.ok(mcpAfterDisable.mcpServers.github);
      assert.equal(mcpAfterDisable.mcpServers.serena, undefined);

      const agyMcpAfterDisable = JSON.parse(
        fs.readFileSync(agyMcpPath, "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.ok(agyMcpAfterDisable.mcpServers["agent-studio"]);
      assert.equal(agyMcpAfterDisable.mcpServers.serena, undefined);

      // Custom command/args enable -> sync -> disable -> clean removal round-trip
      manifest.architecture.companions!.codescene = {
        enabled: true,
        command: "custom-cs",
        args: ["mcp", "--repo", "."],
      };
      fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");
      compileTeam(repo);
      assert.equal(checkTeamDrift(repo).ok, true);
      const mcpCustomAdd = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      assert.deepEqual(mcpCustomAdd.mcpServers.codescene, {
        type: "stdio",
        command: "custom-cs",
        args: ["mcp", "--repo", "."],
        tools: ["*"],
      });

      manifest.architecture.companions!.codescene = {
        enabled: false,
        command: "custom-cs",
        args: ["mcp", "--repo", "."],
      };
      fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");
      assert.equal(checkTeamDrift(repo).ok, false);
      compileTeam(repo);
      assert.equal(checkTeamDrift(repo).ok, true);
      const mcpCustomRemoved = JSON.parse(
        fs.readFileSync(mcpJsonPath, "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.equal(mcpCustomRemoved.mcpServers.codescene, undefined);
      assert.ok(mcpCustomRemoved.mcpServers.github);
    });

    it("preserves custom user MCP servers with the same key name and supports legacy .vscode/mcp.json + uninstall", () => {
      const repo = makeTempDir("av-comp-custom-");
      scaffoldAgentTeam(repo, {
        projectId: "cust-app",
        projectTitle: "Cust App",
      });

      const customSerena = {
        type: "stdio",
        command: "my-local-serena",
        args: ["--project", "."],
      };
      const mcpJsonPath = path.join(repo, ".mcp.json");
      fs.writeFileSync(
        mcpJsonPath,
        JSON.stringify({ mcpServers: { serena: customSerena } }, null, 2) + "\n",
        "utf8",
      );

      // Companions omitted / serena disabled -> custom user serena MUST survive
      compileTeam(repo);
      assert.equal(checkTeamDrift(repo).ok, true);
      const mcpAfter = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      assert.deepEqual(mcpAfter.mcpServers.serena, customSerena);
      assert.ok(mcpAfter.mcpServers["agent-studio"]);

      // Uninstall unmerge removes agent-studio + default-shaped excalidraw while preserving custom serena
      const unmergeInput = JSON.stringify(
        {
          mcpServers: {
            "agent-studio": { type: "stdio", command: "node", args: ["-e", "x"] },
            excalidraw: {
              type: "stdio",
              command: "npx",
              args: ["-y", "excalidraw-mcp"],
              tools: ["*"],
            },
            serena: customSerena,
          },
        },
        null,
        2,
      );
      const analysis = analyzeMergedWorkspaceFile(".mcp.json", unmergeInput);
      assert.equal(analysis.action, "unmerge");
      if (analysis.action !== "unmerge") return;
      const unmerged = JSON.parse(analysis.nextContent) as {
        mcpServers: Record<string, unknown>;
      };
      assert.equal(unmerged.mcpServers["agent-studio"], undefined);
      assert.equal(unmerged.mcpServers.excalidraw, undefined);
      assert.deepEqual(unmerged.mcpServers.serena, customSerena);

      // Legacy-local .vscode/mcp.json add -> remove round-trip
      const teamYamlPath = path.join(repo, ".agent-team", "team.yaml");
      const manifest = TeamManifestSchema.parse({
        ...parseTeamYaml(fs.readFileSync(teamYamlPath, "utf8")),
        architecture: {
          preset: "idesign",
          companions: { excalidraw: { enabled: true } },
        },
      });
      manifest.workflow.copilotHarness = "legacy-local";
      fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");

      compileTeam(repo);
      assert.equal(checkTeamDrift(repo).ok, true);
      const vscPath = path.join(repo, ".vscode", "mcp.json");
      const vscAdded = JSON.parse(fs.readFileSync(vscPath, "utf8")) as {
        servers: Record<string, unknown>;
      };
      assert.deepEqual(vscAdded.servers.excalidraw, {
        type: "stdio",
        command: "npx",
        args: ["-y", "excalidraw-mcp"],
      });

      manifest.architecture!.companions!.excalidraw = { enabled: false };
      fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");
      assert.equal(checkTeamDrift(repo).ok, false);

      compileTeam(repo);
      assert.equal(checkTeamDrift(repo).ok, true);
      const vscRemoved = JSON.parse(fs.readFileSync(vscPath, "utf8")) as {
        servers: Record<string, unknown>;
      };
      assert.equal(vscRemoved.servers.excalidraw, undefined);
      assert.ok(vscRemoved.servers["agent-studio"]);

      // Layer 0 + Layer 2 CI determinism check on planCompiledFiles / resolveManagedMcpCompanions
      const resolved = resolveManagedMcpCompanions(manifest, false);
      assert.deepEqual(resolved.addMcpServers, {});
      assert.ok(Array.isArray(resolved.removeMcpServerCandidates.serena));
      assert.ok(Array.isArray(resolved.removeMcpServerCandidates.excalidraw));
      assert.ok(Array.isArray(resolved.removeMcpServerCandidates.codescene));
      assert.equal(planCompiledFiles(repo).files.length > 0, true);
    });
  });
});
