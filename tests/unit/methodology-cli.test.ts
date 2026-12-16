import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  buildDoctorReport,
  formatDoctorText,
} from "../../src/cli/commands/doctor.js";
import { runInit } from "../../src/cli/commands/init.js";
import { runMethodologyCli } from "../../src/cli/commands/methodology.js";
import { runUpgrade } from "../../src/cli/commands/upgrade.js";
import { WorkspaceNotConfiguredError } from "../../src/board/index.js";
import { checkTeamDrift, loadTeamManifest } from "../../src/compiler/index.js";
import { serializeTeamYaml } from "../../src/schema/team.js";

describe("S1-155: Methodology CLI, Init Presets, Doctor & Upgrade Preservation", () => {
  let tmpRoot: string;
  let origHome: string | undefined;
  let origStudioHome: string | undefined;
  let origCopilotHome: string | undefined;
  let origVsCodeUserDir: string | undefined;
  const savedExitCode = process.exitCode;

  function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(tmpRoot, prefix));
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "av-meth-cli-"));
    origHome = process.env.HOME;
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    origCopilotHome = process.env.COPILOT_HOME;
    origVsCodeUserDir = process.env.VSCODE_USER_DIR;

    const fakeHome = makeTempDir("home-");
    process.env.HOME = fakeHome;
    process.env.AGENT_STUDIO_HOME = path.join(fakeHome, ".agent-studio");
    process.env.COPILOT_HOME = path.join(fakeHome, ".copilot");
    process.env.VSCODE_USER_DIR = path.join(fakeHome, "vscode-user");
    process.exitCode = undefined;
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origStudioHome;
    if (origCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = origCopilotHome;
    if (origVsCodeUserDir === undefined) delete process.env.VSCODE_USER_DIR;
    else process.env.VSCODE_USER_DIR = origVsCodeUserDir;
    process.exitCode = savedExitCode;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("supports init --arch-preset --process-preset --rigor and rejects invalid values cleanly", async () => {
    const repo = makeTempDir("init-idesign-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "idesign-svc", scripts: { test: "node --test" } }),
      "utf8",
    );

    const initRes = await runInit([
      "--project",
      repo,
      "--ides",
      "antigravity,claude-code,copilot-vscode",
      "--arch-preset",
      "idesign",
      "--process-preset",
      "idesign-project-design",
      "--rigor",
      "architectural",
      "--non-interactive",
      "--quiet",
    ]);

    assert.equal(initRes.ok, true);
    const manifest = loadTeamManifest(repo);
    assert.equal(manifest.architecture?.preset, "idesign");
    assert.equal(manifest.process?.preset, "idesign-project-design");
    assert.equal(manifest.process?.ceremonyPolicy.defaultTier, "architectural");
    assert.ok(manifest.skills.includes("skills/adr"));
    assert.ok(manifest.skills.includes("skills/volatility-audit"));
    assert.ok(
      fs.existsSync(
        path.join(repo, ".agent-team", "skills", "volatility-audit", "SKILL.md"),
      ),
    );
    assert.equal(checkTeamDrift(repo).ok, true);

    await assert.rejects(
      () =>
        runInit([
          "--project",
          repo,
          "--arch-preset",
          "invalid-preset",
          "--quiet",
        ]),
      /Invalid --arch-preset/i,
    );
    await assert.rejects(
      () =>
        runInit([
          "--project",
          repo,
          "--process-preset",
          "bad-proc",
          "--quiet",
        ]),
      /Invalid --process-preset/i,
    );
    await assert.rejects(
      () =>
        runInit([
          "--project",
          repo,
          "--rigor",
          "extreme",
          "--quiet",
        ]),
      /Invalid --rigor/i,
    );
  });

  it("lists all 6 architecture and 5 process presets via `methodology presets` without workspace config", async () => {
    const res = (await runMethodologyCli(["presets", "--json", "--quiet"])) as {
      ok: boolean;
      architecture: Array<{ id: string }>;
      process: Array<{ id: string }>;
    };

    assert.equal(res.ok, true);
    assert.equal(res.architecture.length, 6);
    assert.equal(res.process.length, 5);
    assert.deepEqual(
      res.architecture.map((p) => p.id),
      [
        "idesign",
        "clean-hexagonal",
        "modular-monolith",
        "layered",
        "vertical-slice",
        "custom",
      ],
    );
    assert.deepEqual(
      res.process.map((p) => p.id),
      [
        "idesign-project-design",
        "agile-scrum",
        "shape-up",
        "spec-lite",
        "custom",
      ],
    );

    const unconfigured = makeTempDir("unconfigured-");
    await assert.rejects(
      () => runMethodologyCli(["show", "--dir", unconfigured, "--quiet"]),
      WorkspaceNotConfiguredError,
    );
  });

  it("enforces CUSTOM_RULES_OVERWRITE_REQUIRED on `apply-preset` without --confirm and applies cleanly with --confirm --sync", async () => {
    const repo = makeTempDir("apply-preset-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "preset-app" }),
      "utf8",
    );

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--non-interactive",
      "--quiet",
    ]);

    // Apply initial preset onto unconfigured methodology manifest (idesign-project-design enables volatility-audit)
    const initialApply = (await runMethodologyCli([
      "apply-preset",
      "--dir",
      repo,
      "--arch",
      "clean-hexagonal",
      "--process",
      "idesign-project-design",
      "--rigor",
      "standard",
      "--sync",
      "--quiet",
    ])) as {
      ok: boolean;
      architecture: { preset: string };
      process: { preset: string; ceremonyPolicy: { defaultTier: string } };
      scaffoldedSkills: string[];
      compileResult?: { totalFiles: number };
    };
    assert.equal(initialApply.ok, true);
    assert.equal(initialApply.architecture.preset, "clean-hexagonal");
    assert.equal(initialApply.process.preset, "idesign-project-design");
    assert.equal(initialApply.process.ceremonyPolicy.defaultTier, "standard");
    assert.ok(
      initialApply.scaffoldedSkills.includes("skills/volatility-audit/SKILL.md"),
    );
    assert.ok(
      fs.existsSync(
        path.join(repo, ".agent-team", "skills", "volatility-audit", "SKILL.md"),
      ),
    );
    assert.ok((initialApply.compileResult?.totalFiles ?? 0) > 0);
    assert.equal(checkTeamDrift(repo).ok, true);

    // Customize structural layer + phase + add custom invariant
    const teamYamlPath = path.join(repo, ".agent-team", "team.yaml");
    const customized = loadTeamManifest(repo);
    customized.architecture!.layers[0]!.label = "Custom Driving";
    customized.architecture!.layers.push({
      id: "telemetry-bus",
      label: "Telemetry Bus",
      role: "crosscutting",
      isCrossCutting: true,
      pathPatterns: ["src/telemetry/**"],
    });
    customized.architecture!.invariants.push({
      id: "custom-zero-leak",
      severity: "P0",
      rule: "No adapter leaks.",
      enforcedBy: "code-review",
    });
    customized.process!.phases[0]!.name = "Custom Framing";
    fs.writeFileSync(teamYamlPath, serializeTeamYaml(customized), "utf8");
    const beforeYaml = fs.readFileSync(teamYamlPath, "utf8");

    // Switching without --confirm must refuse and leave team.yaml untouched
    const blocked = (await runMethodologyCli([
      "apply-preset",
      "--dir",
      repo,
      "--arch",
      "layered",
      "--process",
      "agile-scrum",
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      errorCode?: string;
      conflicts?: string[];
    };
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorCode, "CUSTOM_RULES_OVERWRITE_REQUIRED");
    assert.ok((blocked.conflicts?.length ?? 0) >= 2);
    assert.equal(process.exitCode, 1);
    assert.equal(fs.readFileSync(teamYamlPath, "utf8"), beforeYaml);

    // Reset exitCode and switch with --confirm --sync (preserves custom invariants & volatilityAudit toggle)
    process.exitCode = undefined;
    const confirmed = (await runMethodologyCli([
      "apply-preset",
      "--dir",
      repo,
      "--arch",
      "idesign",
      "--process",
      "spec-lite",
      "--confirm",
      "--sync",
      "--quiet",
    ])) as {
      ok: boolean;
      architecture: { preset: string; invariants: Array<{ id: string }> };
      process: { preset: string; volatilityAudit?: { enabled: boolean } };
      scaffoldedSkills: string[];
    };
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.architecture.preset, "idesign");
    assert.equal(confirmed.process.preset, "spec-lite");
    assert.equal(confirmed.process.volatilityAudit?.enabled, true);
    assert.ok(
      confirmed.architecture.invariants.some((inv) => inv.id === "custom-zero-leak"),
    );
    assert.equal(checkTeamDrift(repo).ok, true);

    // Reset all wipes custom invariants & resets volatilityAudit cleanly
    const resetRes = (await runMethodologyCli([
      "apply-preset",
      "--dir",
      repo,
      "--arch",
      "modular-monolith",
      "--process",
      "agile-scrum",
      "--confirm",
      "--reset-all",
      "--quiet",
    ])) as {
      ok: boolean;
      architecture: { preset: string; invariants: Array<{ id: string }> };
      process: { preset: string; volatilityAudit?: { enabled: boolean } };
    };
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.architecture.preset, "modular-monolith");
    assert.equal(resetRes.process.preset, "agile-scrum");
    assert.equal(resetRes.process.volatilityAudit?.enabled, false);
    assert.equal(
      resetRes.architecture.invariants.some((inv) => inv.id === "custom-zero-leak"),
      false,
    );
  });

  it("supports `methodology set` toggles, `show --json`, schema validation, and `--clear-arch` / `--clear-process`", async () => {
    const repo = makeTempDir("set-toggles-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "set-app" }),
      "utf8",
    );

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--non-interactive",
      "--quiet",
    ]);

    // Remove skills/adr + skills/volatility-audit to verify `set` auto-scaffolds when enabled
    fs.rmSync(path.join(repo, ".agent-team", "skills", "adr"), {
      recursive: true,
      force: true,
    });

    const setRes = (await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--rigor",
      "architectural",
      "--closed-layers",
      "false",
      "--call-chain-validation",
      "false",
      "--skip-interview-when-spec-exists",
      "false",
      "--intent-level-plans",
      "false",
      "--reverse-consistency",
      "false",
      "--adr-enabled",
      "true",
      "--adr-dir",
      "docs/decisions",
      "--volatility-audit-enabled",
      "true",
      "--fitness-mode",
      "warn",
      "--fitness-linter",
      "dependency-cruiser",
      "--fitness-cmd",
      "npx depcruise src --config .dependency-cruiser.js",
      "--fitness-baseline",
      ".dependency-cruiser-baseline.json",
      "--appmap-mode",
      "advisory",
      "--sync",
      "--quiet",
    ])) as {
      ok: boolean;
      scaffoldedSkills: string[];
      compileResult?: { totalFiles: number };
    };

    assert.equal(setRes.ok, true);
    assert.ok(setRes.scaffoldedSkills.includes("skills/adr/SKILL.md"));
    assert.ok(
      setRes.scaffoldedSkills.includes("skills/volatility-audit/SKILL.md"),
    );
    assert.ok((setRes.compileResult?.totalFiles ?? 0) > 0);
    assert.equal(checkTeamDrift(repo).ok, true);

    const showRes = (await runMethodologyCli([
      "show",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      configured: boolean;
      architecture: {
        preset: string;
        closedLayers: boolean;
        callChainValidation: boolean;
        fitnessFunctions?: {
          mode: string;
          linter: string;
          command?: string;
          baselineFile?: string;
        };
        runtimeVerification?: {
          appmap?: { enabled: boolean; mode: string };
        };
      };
      process: {
        preset: string;
        ceremonyPolicy: {
          defaultTier: string;
          skipInterviewWhenSpecExists: boolean;
          intentLevelPlansOnly: boolean;
          reverseConsistencyCheck: boolean;
        };
        adr?: { enabled: boolean; directory: string };
        volatilityAudit?: { enabled: boolean };
      };
      callRuleSummary: {
        matrix: Array<{ from: string; to: string; mode: string }>;
        selfCheckIssues: string[];
      };
    };

    assert.equal(showRes.ok, true);
    assert.equal(showRes.configured, true);
    assert.equal(showRes.architecture.preset, "modular-monolith");
    assert.equal(showRes.architecture.closedLayers, false);
    assert.equal(showRes.architecture.callChainValidation, false);
    assert.equal(showRes.architecture.fitnessFunctions?.mode, "warn");
    assert.equal(
      showRes.architecture.fitnessFunctions?.linter,
      "dependency-cruiser",
    );
    assert.equal(
      showRes.architecture.fitnessFunctions?.baselineFile,
      ".dependency-cruiser-baseline.json",
    );
    assert.equal(showRes.architecture.runtimeVerification?.appmap?.enabled, true);
    assert.equal(
      showRes.architecture.runtimeVerification?.appmap?.mode,
      "advisory",
    );
    assert.equal(showRes.process.ceremonyPolicy.defaultTier, "architectural");
    assert.equal(
      showRes.process.ceremonyPolicy.skipInterviewWhenSpecExists,
      false,
    );
    assert.equal(showRes.process.ceremonyPolicy.intentLevelPlansOnly, false);
    assert.equal(showRes.process.ceremonyPolicy.reverseConsistencyCheck, false);
    assert.equal(showRes.process.adr?.directory, "docs/decisions");
    assert.equal(showRes.process.volatilityAudit?.enabled, true);
    assert.ok(showRes.callRuleSummary.matrix.length > 0);

    // Reject path-traversal inputs before writing team.yaml
    const beforeYaml = fs.readFileSync(
      path.join(repo, ".agent-team", "team.yaml"),
      "utf8",
    );
    await assert.rejects(
      () =>
        runMethodologyCli([
          "set",
          "--dir",
          repo,
          "--adr-dir",
          "../outside",
          "--quiet",
        ]),
    );
    await assert.rejects(
      () =>
        runMethodologyCli([
          "set",
          "--dir",
          repo,
          "--fitness-baseline",
          "C:\\evil\\baseline.json",
          "--quiet",
        ]),
    );
    assert.equal(
      fs.readFileSync(path.join(repo, ".agent-team", "team.yaml"), "utf8"),
      beforeYaml,
    );

    // Clear arch & process cleanly
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--clear-arch",
      "--clear-process",
      "--sync",
      "--quiet",
    ]);
    const cleared = loadTeamManifest(repo);
    assert.equal(cleared.architecture, undefined);
    assert.equal(cleared.process, undefined);
    assert.equal(checkTeamDrift(repo).ok, true);
  });

  it("reports methodology fitness (warn + baseline vs error blocking), call-chain self-check, and isolated homeDir AppMap detection in doctor", async () => {
    const repo = makeTempDir("doctor-meth-");
    const isolatedHome = makeTempDir("isolated-home-");

    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "legacy-node-app" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, ".dependency-cruiser-baseline.json"),
      "{}\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "appmap.yml"), "name: legacy\n", "utf8");
    fs.mkdirSync(path.join(repo, "gold_traces"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "gold_traces", "manifest.yaml"),
      "version: 1\n",
      "utf8",
    );

    // Install two AppMap skills in isolatedHome and leave one missing
    for (const skill of ["appmap-review", "appmap-analyze"]) {
      const skillDir = path.join(isolatedHome, ".agents", "skills", skill);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), `# ${skill}\n`, "utf8");
    }

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--arch-preset",
      "idesign",
      "--process-preset",
      "agile-scrum",
      "--non-interactive",
      "--quiet",
    ]);

    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--fitness-mode",
      "warn",
      "--fitness-linter",
      "dependency-cruiser",
      "--fitness-baseline",
      ".dependency-cruiser-baseline.json",
      "--appmap-mode",
      "advisory",
      "--sync",
      "--quiet",
    ]);

    // Dirty legacy repo in warn + baseline mode must NOT fail doctorReport.ok
    const warnDoctor = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(warnDoctor.ok, true);
    assert.equal(warnDoctor.methodology?.configured, true);
    assert.equal(warnDoctor.methodology?.architecturePreset, "idesign");
    assert.equal(warnDoctor.methodology?.processPreset, "agile-scrum");
    assert.equal(warnDoctor.methodology?.fitness.stack, "node");
    assert.equal(warnDoctor.methodology?.fitness.mode, "warn");
    assert.equal(warnDoctor.methodology?.fitness.installed, false);
    assert.equal(warnDoctor.methodology?.fitness.configPresent, false);
    assert.equal(warnDoctor.methodology?.fitness.baselinePresent, true);
    assert.ok(
      warnDoctor.methodology?.fitness.recommendations.some(
        (r) => r.linter === "dependency-cruiser",
      ),
    );
    assert.equal(warnDoctor.methodology?.appmap.enabled, true);
    assert.equal(warnDoctor.methodology?.appmap.mode, "advisory");
    assert.equal(warnDoctor.methodology?.appmap.configPresent, true);
    assert.equal(warnDoctor.methodology?.appmap.goldTracesPresent, true);
    assert.deepEqual(warnDoctor.methodology?.appmap.skillsInstalled, [
      "appmap-review",
      "appmap-analyze",
    ]);
    assert.deepEqual(warnDoctor.methodology?.appmap.missingSkills, []);

    const doctorText = formatDoctorText(warnDoctor);
    assert.match(doctorText, /Methodology:\s+arch=idesign, process=agile-scrum/);
    assert.match(doctorText, /Fitness:\s+stack=node, warn/);
    assert.match(doctorText, /AppMap:\s+enabled=true, mode=advisory/);

    // Introduce a forbidden coreUseCase hop -> surfaces in selfCheckIssues
    const brokenManifest = loadTeamManifest(repo);
    brokenManifest.architecture!.coreUseCases.push({
      id: "illegal-skip",
      name: "Illegal Skip",
      chain: ["clients", "resources"],
    });
    fs.writeFileSync(
      path.join(repo, ".agent-team", "team.yaml"),
      serializeTeamYaml(brokenManifest),
      "utf8",
    );
    const issueDoctor = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.ok(
      issueDoctor.methodology?.selfCheckIssues.some((msg) =>
        msg.includes("clients -> resources"),
      ),
    );

    // Switch fitness to error without dependency-cruiser installed -> doctorReport.ok becomes false
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--fitness-mode",
      "error",
      "--sync",
      "--quiet",
    ]);
    const blockingDoctor = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(blockingDoctor.ok, false);

    // Install dependency-cruiser + config -> doctorReport.ok recovers to true
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "legacy-node-app",
        devDependencies: { "dependency-cruiser": "^16.0.0" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, ".dependency-cruiser.js"),
      "module.exports = { forbidden: [] };\n",
      "utf8",
    );
    const passingDoctor = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(passingDoctor.ok, true);
    assert.equal(passingDoctor.methodology?.fitness.installed, true);
    assert.equal(passingDoctor.methodology?.fitness.configPresent, true);
  });

  it("preserves customized architecture/process blocks in team.yaml and scaffolds/refreshes ADR & volatility-audit skills during upgrade", async () => {
    const repo = makeTempDir("upgrade-preserve-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "upgrade-meth-app" }),
      "utf8",
    );

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--arch-preset",
      "idesign",
      "--process-preset",
      "agile-scrum",
      "--rigor",
      "architectural",
      "--non-interactive",
      "--quiet",
    ]);

    // Customize architecture & process profiles in team.yaml and enable volatilityAudit
    const teamYamlPath = path.join(repo, ".agent-team", "team.yaml");
    const customManifest = loadTeamManifest(repo);
    customManifest.architecture!.layers.push({
      id: "custom-facade",
      label: "Custom Facade",
      role: "entry",
      isCrossCutting: false,
      pathPatterns: ["src/facade/**"],
    });
    customManifest.architecture!.callRules.push({
      from: "custom-facade",
      to: "managers",
      mode: "allowed",
    });
    customManifest.architecture!.invariants.push({
      id: "custom-tenant-isolation",
      severity: "P0",
      rule: "Every manager enforces tenant isolation.",
      enforcedBy: "code-review",
    });
    customManifest.process!.phases.push({
      id: "custom-signoff",
      name: "Custom Signoff",
      boardStage: "test",
      ownerRoles: ["code-reviewer"],
      requiredArtifacts: ["adr"],
      exitCriteria: ["Approved"],
      advisoryOnly: true,
    });
    customManifest.process!.volatilityAudit = {
      enabled: true,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    };
    fs.writeFileSync(teamYamlPath, serializeTeamYaml(customManifest), "utf8");

    // Customize skills/adr/SKILL.md — must be preserved across upgrade
    const adrSkillPath = path.join(
      repo,
      ".agent-team",
      "skills",
      "adr",
      "SKILL.md",
    );
    const customAdrContent = "---\nname: adr\ndescription: Custom ADR\n---\n\n# Custom ADR Rules\n";
    fs.writeFileSync(adrSkillPath, customAdrContent, "utf8");

    const volSkillPath = path.join(
      repo,
      ".agent-team",
      "skills",
      "volatility-audit",
      "SKILL.md",
    );
    assert.equal(fs.existsSync(volSkillPath), false);

    const upRes = await runUpgrade(["--project", repo, "--quiet"]);
    assert.equal(upRes.ok, true);
    assert.ok(upRes.addedFiles.includes("skills/volatility-audit/SKILL.md"));
    assert.ok(upRes.preservedCustomizedFiles.includes("skills/adr/SKILL.md"));
    assert.equal(fs.readFileSync(adrSkillPath, "utf8"), customAdrContent);
    assert.ok(fs.existsSync(volSkillPath));

    const afterManifest = loadTeamManifest(repo);
    assert.ok(afterManifest.skills.includes("skills/volatility-audit"));
    assert.ok(
      afterManifest.architecture?.layers.some((l) => l.id === "custom-facade"),
    );
    assert.ok(
      afterManifest.architecture?.callRules.some(
        (r) => r.from === "custom-facade" && r.to === "managers",
      ),
    );
    assert.ok(
      afterManifest.architecture?.invariants.some(
        (i) => i.id === "custom-tenant-isolation",
      ),
    );
    assert.ok(
      afterManifest.process?.phases.some((p) => p.id === "custom-signoff"),
    );
    assert.equal(checkTeamDrift(repo).ok, true);
  });
});
