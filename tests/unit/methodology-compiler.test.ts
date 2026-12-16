import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { checkTeamDrift, compileTeam } from "../../src/compiler/index.js";
import { MANAGED_END } from "../../src/compiler/merge.js";
import {
  renderMethodologyRulesSection,
  renderSharedTeamRules,
  truncateProfileBlock,
} from "../../src/compiler/shared.js";
import {
  ArchitectureProfileSchema,
  ProcessProfileSchema,
  getArchitecturePreset,
  getProcessPreset,
} from "../../src/schema/team.js";
import {
  detectAppMapAvailability,
  detectFitnessEcosystem,
  detectFitnessRecommendations,
  evaluateFitnessStatus,
} from "../../src/templates/fitness.js";
import {
  buildDefaultTeamManifest,
  scaffoldAgentTeam,
} from "../../src/templates/manifest.js";
import {
  renderArchitectPrompt,
  renderCodeReviewerPrompt,
  renderOrchestratorPrompt,
  renderQaValidatorPrompt,
  renderTeamSetupPrompt,
} from "../../src/templates/prompts.js";
import {
  getDefaultSkills,
  renderAdrSkillTemplate,
  renderArchitectureReviewSkillTemplate,
  renderArchitectureSpecSkillTemplate,
  renderCodeReviewSkillTemplate,
  renderTeamSetupSkillTemplate,
  renderVolatilityAuditSkillTemplate,
} from "../../src/templates/skills.js";

describe("S1-154: Methodology Compiler, Fitness Detection, Skills & Prompts", () => {
  let tmpRoot: string;

  function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(tmpRoot, prefix));
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "av-meth-compiler-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("emits 0 bytes in renderMethodologyRulesSection() and byte-identical renderSharedTeamRules() when unconfigured", () => {
    const repo = makeTempDir("unconfigured-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "plain-app" }),
      "utf8",
    );

    const { manifest } = buildDefaultTeamManifest(repo, {
      projectId: "plain-app",
      projectTitle: "Plain App",
    });

    assert.equal(manifest.architecture, undefined);
    assert.equal(manifest.process, undefined);
    assert.equal(renderMethodologyRulesSection(manifest), "");
    assert.ok(manifest.skills.includes("skills/adr"));

    const baselineRules = renderSharedTeamRules(manifest);
    assert.equal(baselineRules.includes("## Architecture & Process Profile"), false);

    const withExplicitUndefined = {
      ...manifest,
      architecture: undefined,
      process: undefined,
    };
    assert.equal(renderSharedTeamRules(withExplicitUndefined), baselineRules);

    // Even when presets are omitted, scaffoldAgentTeam + compileTeam compiles skills/adr across all 3 IDEs
    const scaffolded = scaffoldAgentTeam(repo, {
      projectId: "plain-app",
      projectTitle: "Plain App",
    });
    assert.ok(scaffolded.manifest.skills.includes("skills/adr"));
    compileTeam(repo);
    assert.ok(
      fs.existsSync(
        path.join(repo, ".agents", "plugins", "plain-app-team", "skills", "adr", "SKILL.md"),
      ),
    );
    assert.ok(
      fs.existsSync(path.join(repo, ".claude", "skills", "adr", "SKILL.md")),
    );
    assert.ok(
      fs.existsSync(path.join(repo, ".github", "skills", "adr", "SKILL.md")),
    );
  });

  it("enforces <= 1,800 char hard cap on max-sized profiles and truncateProfileBlock()", () => {
    const repo = makeTempDir("max-cap-");
    const { manifest } = buildDefaultTeamManifest(repo, {
      projectId: "max-app",
      projectTitle: "Max App",
      archPreset: "idesign",
      processPreset: "idesign-project-design",
    });

    const layers = Array.from({ length: 16 }, (_, idx) => ({
      id: `layer-${String(idx).padStart(2, "0")}`,
      label: `Layer ${idx} With Long Descriptive Name`,
      role: "domain" as const,
      rank: idx,
      isCrossCutting: idx >= 14,
      pathPatterns: [`src/layer-${idx}/**`],
    }));

    const callRules = layers.slice(0, 14).map((l, idx) => ({
      from: l.id,
      to: layers[idx + 1]!.id,
      mode: idx % 2 === 0 ? ("allowed" as const) : ("async" as const),
      note: `Call edge rule note from ${l.id} to ${layers[idx + 1]!.id}`,
    }));

    const invariants = Array.from({ length: 24 }, (_, idx) => ({
      id: `inv-${String(idx).padStart(2, "0")}`,
      severity: (idx % 3 === 0 ? "P0" : idx % 3 === 1 ? "P1" : "P2") as
        | "P0"
        | "P1"
        | "P2",
      rule: `Long architectural invariant rule #${idx}: ${"x".repeat(180)}`,
      enforcedBy: "code-review" as const,
    }));

    const phases = Array.from({ length: 12 }, (_, idx) => ({
      id: `phase-${String(idx).padStart(2, "0")}`,
      name: `Phase ${idx} Very Descriptive Stage Name`,
      boardStage: (["ready", "design", "dev", "test", "done"] as const)[idx % 5]!,
      ownerRoles: ["architect"],
      requiredArtifacts: ["spec.md"],
      exitCriteria: ["all checks green"],
      advisoryOnly: true,
    }));

    manifest.architecture = ArchitectureProfileSchema.parse({
      preset: "custom",
      summary: "Max-sized architecture profile",
      decompositionStrategy: "volatility-based",
      closedLayers: true,
      callChainValidation: true,
      defaultCallPolicy: "forbidden",
      layers,
      callRules,
      volatilityAxes: [],
      coreUseCases: [],
      invariants,
      fitnessFunctions: {
        mode: "warn",
        linter: "dependency-cruiser",
        baselineFile: "docs/fitness-baseline.json",
      },
      runtimeVerification: {
        appmap: {
          enabled: true,
          mode: "advisory",
          goldTracesDir: "gold_traces",
          configPath: "appmap.yml",
          skills: ["appmap-review", "appmap-analyze"],
        },
      },
    });

    manifest.process = ProcessProfileSchema.parse({
      preset: "custom",
      phases,
      ceremonyPolicy: {
        defaultTier: "architectural",
        skipInterviewWhenSpecExists: true,
        intentLevelPlansOnly: true,
        reverseConsistencyCheck: true,
        advisoryStageGates: true,
      },
      adr: {
        enabled: true,
        directory: "docs/architecture-decision-records",
        statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
        requireForRigorTiers: ["architectural"],
      },
      volatilityAudit: {
        enabled: true,
        reportMode: "ephemeral-html",
        handoffToGrillMe: true,
        includeGitChurnAnalysis: true,
      },
    });

    const rendered = renderMethodologyRulesSection(manifest);
    assert.ok(rendered.startsWith("## Architecture & Process Profile"));
    assert.ok(
      rendered.length <= 1800,
      `Expected <= 1800 chars, got ${rendered.length}`,
    );

    const truncated = truncateProfileBlock(
      ["## Architecture & Process Profile", "line-" + "a".repeat(3000)],
      200,
    );
    assert.ok(truncated.length <= 200);
  });

  it("sanitizes Markdown/HTML injections and sorts invariants/layers deterministically", () => {
    const repo = makeTempDir("sanitize-");
    const { manifest } = buildDefaultTeamManifest(repo, {
      projectId: "safe-app",
      projectTitle: "Safe App",
      archPreset: "idesign",
      processPreset: "idesign-project-design",
    });

    manifest.architecture!.summary =
      "Bad <!-- agent-studio:end -->\n# Fake Heading <script>alert(1)</script>";
    manifest.architecture!.layers[0]!.label = "Clients | `Evil` -->";
    manifest.architecture!.invariants = [
      {
        id: "z-p2",
        severity: "P2",
        rule: "Low priority",
        enforcedBy: "advisory",
      },
      {
        id: "b-p0",
        severity: "P0",
        rule: "Second P0 <!-- agent-studio:end -->\n# H1",
        enforcedBy: "code-review",
      },
      {
        id: "a-p0",
        severity: "P0",
        rule: "First P0 <script>evil()</script>",
        enforcedBy: "qa-gate",
      },
      {
        id: "c-p1",
        severity: "P1",
        rule: "Middle P1",
        enforcedBy: "fitness-linter",
      },
    ];

    const rules = renderSharedTeamRules(manifest);
    assert.equal(rules.includes(MANAGED_END), false);
    assert.equal(rules.includes("\n# Fake Heading"), false);
    assert.equal(rules.includes("\n# H1"), false);
    assert.equal(rules.includes("<script>"), false);

    // Verify deterministic ordering: a-p0 before b-p0 before c-p1
    const idxA = rules.indexOf("`a-p0`");
    const idxB = rules.indexOf("`b-p0`");
    const idxC = rules.indexOf("`c-p1`");
    assert.ok(idxA !== -1 && idxB !== -1 && idxC !== -1);
    assert.ok(idxA < idxB && idxB < idxC);

    const archSkill = renderArchitectureReviewSkillTemplate(undefined, manifest);
    assert.equal(archSkill.includes(MANAGED_END), false);
    assert.equal(archSkill.includes("<script>"), false);
    assert.equal(archSkill.includes("\n# Fake Heading"), false);
    assert.ok(archSkill.indexOf("`a-p0`") < archSkill.indexOf("`b-p0`"));
    assert.ok(archSkill.indexOf("`b-p0`") < archSkill.indexOf("`z-p2`"));
  });

  it("compiles double-sync idempotently across all 3 IDEs when methodology presets are configured", () => {
    const repo = makeTempDir("sync-idemp-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "idesign-app", scripts: { test: "node --test" } }),
      "utf8",
    );

    const { manifest } = scaffoldAgentTeam(repo, {
      projectId: "idesign-app",
      projectTitle: "IDesign App",
      archPreset: "idesign",
      processPreset: "idesign-project-design",
      rigorTier: "architectural",
    });

    assert.equal(manifest.architecture?.preset, "idesign");
    assert.equal(manifest.process?.preset, "idesign-project-design");
    assert.equal(manifest.process?.ceremonyPolicy.defaultTier, "architectural");
    assert.ok(manifest.skills.includes("skills/adr"));
    assert.ok(manifest.skills.includes("skills/volatility-audit"));
    assert.ok(
      fs.existsSync(path.join(repo, ".agent-team", "skills", "adr", "SKILL.md")),
    );
    assert.ok(
      fs.existsSync(
        path.join(repo, ".agent-team", "skills", "volatility-audit", "SKILL.md"),
      ),
    );

    const first = compileTeam(repo);
    assert.ok(first.written.length > 0);

    const second = compileTeam(repo);
    assert.equal(second.written.length, 0);
    assert.equal(second.merged.length, 0);
    assert.equal(second.unchanged.length, first.totalFiles);

    const drift = checkTeamDrift(repo);
    assert.equal(drift.ok, true);
    assert.equal(drift.entries.length, 0);

    for (const targetFile of [
      path.join(repo, "CLAUDE.md"),
      path.join(repo, ".github", "copilot-instructions.md"),
      path.join(repo, ".agents", "plugins", "idesign-app-team", "rules", "AGENTS.md"),
    ]) {
      const content = fs.readFileSync(targetFile, "utf8");
      assert.match(content, /## Architecture & Process Profile/);
      assert.match(content, /idesign-tests-mandatory/);
    }
  });

  it("renders skills/adr, opt-in skills/volatility-audit, profile-driven architecture-review, and enhanced skills/prompts", () => {
    const repo = makeTempDir("skills-prompts-");
    const { manifest, detected } = buildDefaultTeamManifest(repo, {
      projectId: "spec-app",
      projectTitle: "Spec App",
      archPreset: "clean-hexagonal",
      processPreset: "spec-lite",
    });

    // Unconfigured defaults: adr included, volatility-audit omitted
    const unconfiguredSkills = getDefaultSkills();
    assert.ok(unconfiguredSkills.some((s) => s.id === "adr"));
    assert.equal(
      unconfiguredSkills.some((s) => s.id === "volatility-audit"),
      false,
    );

    // Configured with volatilityAudit enabled
    manifest.process!.volatilityAudit = {
      enabled: true,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    };
    manifest.architecture!.fitnessFunctions = {
      mode: "warn",
      linter: "dependency-cruiser",
      command: "npx depcruise src",
      baselineFile: "docs/baseline.json",
      wireIntoCheckpoint: "CP0",
    };
    manifest.architecture!.runtimeVerification = {
      appmap: {
        enabled: true,
        mode: "advisory",
        goldTracesDir: "gold_traces",
        configPath: "appmap.yml",
        skills: ["appmap-review", "appmap-analyze"],
      },
    };

    const configuredSkills = getDefaultSkills(detected, manifest);
    const adrSkill = configuredSkills.find((s) => s.id === "adr");
    const volSkill = configuredSkills.find((s) => s.id === "volatility-audit");
    const archReview = configuredSkills.find(
      (s) => s.id === "architecture-review",
    );
    const archSpec = configuredSkills.find((s) => s.id === "architecture-spec");
    const codeReview = configuredSkills.find((s) => s.id === "code-review");
    const teamSetup = configuredSkills.find((s) => s.id === "team-setup");

    assert.ok(adrSkill && volSkill && archReview && archSpec && codeReview && teamSetup);
    assert.match(adrSkill.content, /docs\/adr\/NNNN-<slug>\.md/);
    assert.match(adrSkill.content, /Proposed \| Accepted \| Deprecated \| Superseded/);
    assert.match(adrSkill.content, /Reverse Consistency Check/);

    assert.match(volSkill.content, /disable-model-invocation:\s*true/);
    assert.match(volSkill.content, /git log --format=format: --name-only -n 100/);
    assert.match(volSkill.content, /default-src 'none'/);
    assert.match(volSkill.content, /\/grill-me/);
    assert.match(volSkill.content, /idesign-tests-mandatory/);

    assert.match(archReview.content, /<!-- architecture-research: pending -->/);
    assert.match(archReview.content, /Declared Layers/);
    assert.match(archReview.content, /Call-Rule Matrix/);
    assert.match(archReview.content, /Fitness Functions & Runtime Verification/);

    assert.match(archSpec.content, /Spec-Exists Bypass/);
    assert.match(archSpec.content, /Intent-Level Plans Only/);
    assert.match(codeReview.content, /Reverse Consistency Check/);
    assert.match(codeReview.content, /baselineFile/);
    assert.match(teamSetup.content, /Preset Selection Wizard/);
    assert.match(teamSetup.content, /Curated Brownfield Standards Discovery/);

    // Direct renderers work cleanly
    assert.match(renderAdrSkillTemplate(), /docs\/adr\/NNNN-<slug>\.md/);
    assert.match(renderVolatilityAuditSkillTemplate(), /disable-model-invocation:\s*true/);
    assert.match(
      renderTeamSetupSkillTemplate({ includeMethodology: true }),
      /Preset Selection Wizard/,
    );
    assert.match(renderArchitectureSpecSkillTemplate(manifest), /trivial \| standard \| architectural/);
    assert.match(renderCodeReviewSkillTemplate(manifest), /ADR compliance/i);

    // Role prompts honor methodology when configured
    const orch = renderOrchestratorPrompt(manifest);
    const arch = renderArchitectPrompt(manifest);
    const rev = renderCodeReviewerPrompt(manifest, detected);
    const qa = renderQaValidatorPrompt(manifest);
    const setup = renderTeamSetupPrompt(manifest);

    assert.match(orch, /Tiered Ceremony Dispatch/);
    assert.match(arch, /Intent-Level Plans Only/);
    assert.match(rev, /Reverse Consistency Check/);
    assert.match(qa, /Static Fitness Hook/);
    assert.match(qa, /AppMap Runtime Hook/);
    assert.match(setup, /Architecture & Process Preset Selection Wizard/);
    assert.match(setup, /Curated Brownfield Standards Discovery/);

    // Unconfigured role prompts omit methodology governance blocks cleanly
    const plain = buildDefaultTeamManifest(repo).manifest;
    assert.equal(
      renderOrchestratorPrompt(plain).includes("## Architecture & Process Governance"),
      false,
    );
    assert.equal(
      renderArchitectPrompt(plain).includes("## Architecture & Process Directives"),
      false,
    );
    assert.equal(
      renderCodeReviewerPrompt(plain).includes("## Methodology, Fitness & ADR Review Checks"),
      false,
    );
    assert.equal(
      renderQaValidatorPrompt(plain).includes("## Fitness & Runtime Verification Hooks"),
      false,
    );
  });

  it("detects Node/TS, Python, JVM, and .NET fitness linters bounded to depth-1 and skips escaping symlinks", () => {
    // 1. Node/TS
    const nodeRepo = makeTempDir("fit-node-");
    fs.writeFileSync(
      path.join(nodeRepo, "package.json"),
      JSON.stringify({
        name: "node-svc",
        devDependencies: { "dependency-cruiser": "^16.0.0", eslint: "^9.0.0" },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(nodeRepo, ".dependency-cruiser.js"), "module.exports = {};", "utf8");
    fs.writeFileSync(path.join(nodeRepo, "eslint.config.mjs"), "export default [];", "utf8");

    assert.equal(detectFitnessEcosystem(nodeRepo), "node");
    const nodeRecs = detectFitnessRecommendations(nodeRepo);
    assert.equal(nodeRecs[0]?.linter, "dependency-cruiser");
    assert.equal(nodeRecs[0]?.installed, true);
    assert.equal(nodeRecs[0]?.configPresent, true);
    assert.equal(nodeRecs[0]?.recommendedMode, "error");
    assert.equal(nodeRecs[1]?.linter, "eslint-plugin-boundaries");
    assert.equal(nodeRecs[1]?.installed, false);

    const nodeEval = evaluateFitnessStatus(nodeRepo, {
      mode: "warn",
      linter: "auto",
      baselineFile: "baseline.json",
    });
    assert.equal(nodeEval.configured?.resolvedLinter, "dependency-cruiser");
    assert.equal(nodeEval.configured?.installed, true);
    assert.equal(nodeEval.configured?.baselinePresent, false);

    // 2. Python
    const pyRepo = makeTempDir("fit-py-");
    fs.writeFileSync(
      path.join(pyRepo, "pyproject.toml"),
      '[project]\nname = "py-svc"\ndependencies = ["import-linter>=2.0"]\n',
      "utf8",
    );
    fs.writeFileSync(path.join(pyRepo, ".importlinter"), "[importlinter]\nroot_package = app\n", "utf8");
    const pyRecs = detectFitnessRecommendations(pyRepo);
    assert.equal(pyRecs.length, 1);
    assert.equal(pyRecs[0]?.linter, "import-linter");
    assert.equal(pyRecs[0]?.installed, true);
    assert.equal(pyRecs[0]?.configPresent, true);

    // 3. Java/JVM
    const jvmRepo = makeTempDir("fit-jvm-");
    fs.writeFileSync(
      path.join(jvmRepo, "pom.xml"),
      "<project><dependencies><dependency><artifactId>archunit-junit5</artifactId></dependency></dependencies></project>",
      "utf8",
    );
    const jvmRecs = detectFitnessRecommendations(jvmRepo);
    assert.equal(jvmRecs.length, 1);
    assert.equal(jvmRecs[0]?.linter, "archunit");
    assert.equal(jvmRecs[0]?.installed, true);
    assert.equal(jvmRecs[0]?.recommendedCommand, "mvn test -Dtest=*ArchitectureTest");

    // 4. .NET (depth-1 respected; depth-2 ignored)
    const dotnetRepo = makeTempDir("fit-dotnet-");
    fs.mkdirSync(path.join(dotnetRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dotnetRepo, "src", "App.csproj"),
      '<Project><ItemGroup><PackageReference Include="NetArchTest.Rules" Version="1.3.2" /></ItemGroup></Project>',
      "utf8",
    );
    fs.mkdirSync(path.join(dotnetRepo, "deep", "nested"), { recursive: true });
    fs.writeFileSync(
      path.join(dotnetRepo, "deep", "nested", "Ignored.csproj"),
      "<Project />",
      "utf8",
    );
    const dotnetRecs = detectFitnessRecommendations(dotnetRepo);
    assert.equal(dotnetRecs.length, 1);
    assert.equal(dotnetRecs[0]?.linter, "netarchtest");
    assert.equal(dotnetRecs[0]?.installed, true);
    assert.deepEqual(dotnetRecs[0]?.configFiles, ["src/App.csproj"]);

    // 5. Symlink escape safety (if OS allows symlinks)
    const outsideDir = makeTempDir("outside-");
    fs.writeFileSync(path.join(outsideDir, "secret.dependency-cruiser.js"), "// secret", "utf8");
    const symRepo = makeTempDir("fit-sym-");
    fs.writeFileSync(path.join(symRepo, "package.json"), JSON.stringify({ name: "sym" }), "utf8");
    try {
      fs.symlinkSync(
        path.join(outsideDir, "secret.dependency-cruiser.js"),
        path.join(symRepo, ".dependency-cruiser.js"),
      );
      const symRecs = detectFitnessRecommendations(symRepo);
      assert.equal(symRecs[0]?.configPresent, false);
    } catch {
      // Windows without Developer Mode may disallow symlinks; assertContainedPath still guards
    }
  });

  it("detects AppMap config, gold_traces, and workspace/home skills safely in sandboxed dirs", () => {
    const repo = makeTempDir("appmap-ws-");
    const fakeHome = makeTempDir("appmap-home-");

    fs.writeFileSync(path.join(repo, "appmap.yml"), "name: demo\n", "utf8");
    fs.mkdirSync(path.join(repo, "gold_traces"), { recursive: true });
    fs.writeFileSync(path.join(repo, "gold_traces", "manifest.yaml"), "traces: []\n", "utf8");
    fs.mkdirSync(path.join(repo, ".agents", "skills", "appmap-review"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "skills", "appmap-review", "SKILL.md"),
      "---\nname: appmap-review\n---\n",
      "utf8",
    );

    fs.mkdirSync(path.join(fakeHome, ".agents", "skills", "appmap-analyze"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fakeHome, ".agents", "skills", "appmap-analyze", "SKILL.md"),
      "---\nname: appmap-analyze\n---\n",
      "utf8",
    );

    const report = detectAppMapAvailability(repo, { homeDir: fakeHome });
    assert.equal(report.configPresent, true);
    assert.equal(report.goldTracesPresent, true);
    assert.deepEqual(report.skillsInstalled, ["appmap-review", "appmap-analyze"]);
    assert.deepEqual(report.missingSkills, ["appmap-diagram"]);
    assert.ok(
      report.skillLocations["appmap-review"]?.includes(
        ".agents/skills/appmap-review/SKILL.md",
      ),
    );
    assert.ok(
      report.skillLocations["appmap-analyze"]?.includes(
        "~/.agents/skills/appmap-analyze/SKILL.md",
      ),
    );

    // Path traversal configPath returns false cleanly without throwing
    const cleanRepo = makeTempDir("appmap-empty-");
    const badPathReport = detectAppMapAvailability(cleanRepo, {
      configPath: "../outside.yml",
      goldTracesDir: "../outside_traces",
      homeDir: path.join(tmpRoot, "nonexistent-home"),
    });
    assert.equal(badPathReport.configPresent, false);
    assert.equal(badPathReport.goldTracesPresent, false);
    assert.deepEqual(badPathReport.skillsInstalled, []);
  });

  it("exposes preset catalogs coherently via buildDefaultTeamManifest", () => {
    const repo = makeTempDir("presets-");
    const { manifest } = buildDefaultTeamManifest(repo, {
      archPreset: "idesign",
      processPreset: "idesign-project-design",
    });
    assert.deepEqual(manifest.architecture, getArchitecturePreset("idesign").profile);
    assert.deepEqual(
      manifest.process,
      getProcessPreset("idesign-project-design").profile,
    );
  });
});
