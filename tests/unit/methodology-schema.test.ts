import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ARCHITECTURE_PRESETS,
  ArchitectureProfileSchema,
  PROCESS_PRESETS,
  ProcessProfileSchema,
  SafePathPatternSchema,
  SafeRelativePosixPathSchema,
  TeamManifestSchema,
  applyArchitecturePresetToManifest,
  applyProcessPresetToManifest,
  detectArchitecturePresetConflicts,
  detectProcessPresetConflicts,
  getArchitecturePreset,
  getProcessPreset,
  isSafeRelativePathPattern,
  isSafeRelativePosixPath,
  parseTeamYaml,
  resolveCallRuleMode,
  resolveCeremonyTierRule,
  serializeTeamYaml,
  validateCoreUseCaseCallChains,
} from "../../src/schema/index.js";

const BASE_TEAM_YAML = `
schemaVersion: 1
project:
  id: demo-app
  title: Demo App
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

describe("Methodology Schema & Layer 0 Presets", () => {
  describe("Backwards compatibility on TeamManifestSchema", () => {
    it("parses and round-trips team.yaml without architecture or process keys", () => {
      const manifest = parseTeamYaml(BASE_TEAM_YAML);
      assert.equal(manifest.architecture, undefined);
      assert.equal(manifest.process, undefined);

      const serialized = serializeTeamYaml(manifest);
      assert.equal(serialized.includes("architecture:"), false);
      assert.equal(serialized.includes("process:"), false);
      assert.deepEqual(parseTeamYaml(serialized), manifest);
    });

    it("parses and round-trips team.yaml with inline architecture and process profiles", () => {
      const base = parseTeamYaml(BASE_TEAM_YAML);
      const idesign = getArchitecturePreset("idesign").profile;
      const idesignProc = getProcessPreset("idesign-project-design").profile;

      const withMethodology = TeamManifestSchema.parse({
        ...base,
        architecture: idesign,
        process: idesignProc,
      });

      const yamlOut = serializeTeamYaml(withMethodology);
      const reparsed = parseTeamYaml(yamlOut);
      assert.equal(reparsed.architecture?.preset, "idesign");
      assert.equal(reparsed.process?.preset, "idesign-project-design");
      assert.deepEqual(reparsed.architecture, withMethodology.architecture);
      assert.deepEqual(reparsed.process, withMethodology.process);
    });
  });

  describe("Safe relative POSIX paths and path patterns", () => {
    it("accepts valid relative POSIX paths and glob patterns", () => {
      for (const valid of [
        "docs/adr",
        "src/managers/**",
        "src/engines/*.ts",
        "packages/*/src/domain/**",
        "app/feature_1-v2.tsx",
      ]) {
        assert.equal(isSafeRelativePathPattern(valid), true, valid);
        assert.equal(SafePathPatternSchema.safeParse(valid).success, true, valid);
      }
      assert.equal(isSafeRelativePosixPath("gold_traces/manifest.yaml"), true);
      assert.equal(SafeRelativePosixPathSchema.safeParse("appmap.yml").success, true);
    });

    it("rejects traversal, Windows paths, leading slashes, control chars, and oversized patterns", () => {
      const invalidCases = [
        "",
        "..",
        "../secret",
        "src/../etc/passwd",
        "./src",
        "src/./a",
        "/etc/passwd",
        "src\\managers\\**",
        "C:foo",
        "C:/Windows/System32",
        "src/\x00evil",
        "src/\nevil",
        "src//double",
        "src/trailing/",
        "src/bad space/**",
        "a".repeat(121),
      ];
      for (const bad of invalidCases) {
        assert.equal(isSafeRelativePathPattern(bad), false, `pattern should fail: ${bad}`);
        assert.equal(SafePathPatternSchema.safeParse(bad).success, false, `schema should fail: ${bad}`);
      }
      for (const badPath of ["../x", "/abs", "D:\\win", "a\x1fb", "./rel"]) {
        assert.equal(isSafeRelativePosixPath(badPath), false, badPath);
        assert.equal(SafeRelativePosixPathSchema.safeParse(badPath).success, false, badPath);
      }
    });
  });

  describe("Built-in 6 Architecture + 5 Process Preset Catalog", () => {
    it("defines all 6 architecture presets with valid schemas and valid coreUseCase chains", () => {
      const expectedIds = [
        "idesign",
        "clean-hexagonal",
        "modular-monolith",
        "layered",
        "vertical-slice",
        "custom",
      ];
      assert.deepEqual(
        ARCHITECTURE_PRESETS.map((p) => p.id),
        expectedIds,
      );

      for (const preset of ARCHITECTURE_PRESETS) {
        const parsed = ArchitectureProfileSchema.parse(preset.profile);
        assert.equal(parsed.preset, preset.id);
        const chainIssues = validateCoreUseCaseCallChains(parsed);
        assert.deepEqual(
          chainIssues,
          [],
          `Preset ${preset.id} had invalid coreUseCases: ${chainIssues.join("; ")}`,
        );
      }
    });

    it("enforces pruned IDesign preset contracts including mandatory tests", () => {
      const idesign = getArchitecturePreset("idesign").profile;
      assert.equal(idesign.decompositionStrategy, "volatility-based");
      assert.equal(idesign.closedLayers, true);
      assert.equal(idesign.callChainValidation, true);
      assert.deepEqual(
        idesign.layers.map((l) => l.id),
        ["clients", "managers", "engines", "resource-access", "resources", "utilities"],
      );
      const utilities = idesign.layers.find((l) => l.id === "utilities");
      assert.equal(utilities?.isCrossCutting, true);

      const testInvariant = idesign.invariants.find(
        (inv) => inv.id === "idesign-tests-mandatory",
      );
      assert.ok(testInvariant);
      assert.equal(testInvariant.severity, "P0");
      assert.equal(testInvariant.enforcedBy, "qa-gate");

      // Mutating a cloned preset does not mutate catalog
      idesign.layers.push({
        id: "extra",
        label: "Extra",
        role: "domain",
        isCrossCutting: false,
        pathPatterns: [],
      });
      assert.equal(getArchitecturePreset("idesign").profile.layers.length, 6);
    });

    it("defines all 5 process presets anchored to board stages and rigor defaults", () => {
      const expectedIds = [
        "idesign-project-design",
        "agile-scrum",
        "shape-up",
        "spec-lite",
        "custom",
      ];
      assert.deepEqual(
        PROCESS_PRESETS.map((p) => p.id),
        expectedIds,
      );

      for (const preset of PROCESS_PRESETS) {
        const parsed = ProcessProfileSchema.parse(preset.profile);
        assert.equal(parsed.preset, preset.id);
        if (preset.id !== "custom") {
          assert.deepEqual(
            parsed.phases.map((ph) => ph.boardStage),
            ["ready", "design", "dev", "test", "done"],
          );
        }
      }

      const idesignProc = getProcessPreset("idesign-project-design").profile;
      assert.equal(idesignProc.volatilityAudit?.enabled, true);

      const trivial = resolveCeremonyTierRule(idesignProc.ceremonyPolicy, "trivial");
      assert.equal(trivial.requireSpec, false);
      assert.equal(trivial.requireCodeReview, false);
      assert.equal(trivial.requireQaGate, true);

      const architectural = resolveCeremonyTierRule(
        idesignProc.ceremonyPolicy,
        "architectural",
      );
      assert.equal(architectural.requireAdr, true);
    });
  });

  describe("resolveCallRuleMode() precedence & IDesign matrix", () => {
    it("resolves exact > source-wildcard > target-wildcard > global-wildcard > defaultCallPolicy", () => {
      const profile = ArchitectureProfileSchema.parse({
        preset: "custom",
        closedLayers: true,
        defaultCallPolicy: "forbidden",
        layers: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
          { id: "d", label: "D" },
        ],
        callRules: [
          { from: "*", to: "*", mode: "events" },
          { from: "*", to: "c", mode: "async" },
          { from: "b", to: "*", mode: "forbidden" },
          { from: "b", to: "c", mode: "allowed" },
        ],
      });

      // 1. Exact rule wins over (b, *) and (*, c)
      assert.equal(resolveCallRuleMode(profile, "b", "c"), "allowed");
      // 2. Source wildcard (b, *) wins over (*, d) and (*, *)
      assert.equal(resolveCallRuleMode(profile, "b", "d"), "forbidden");
      // 3. Target wildcard (*, c) wins over (*, *)
      assert.equal(resolveCallRuleMode(profile, "a", "c"), "async");
      // 4. Global wildcard (*, *) wins over fallback
      assert.equal(resolveCallRuleMode(profile, "a", "d"), "events");

      // 5. Fallback when no wildcard matches
      const noWildcards = ArchitectureProfileSchema.parse({
        preset: "custom",
        closedLayers: true,
        defaultCallPolicy: "forbidden",
        layers: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        callRules: [],
      });
      assert.equal(resolveCallRuleMode(noWildcards, "a", "b"), "forbidden");
    });

    it("enforces IDesign closed layers, async M2M, events upward, and utilities isolation", () => {
      const idesign = getArchitecturePreset("idesign").profile;
      assert.equal(resolveCallRuleMode(idesign, "clients", "managers"), "allowed");
      assert.equal(resolveCallRuleMode(idesign, "clients", "engines"), "forbidden");
      assert.equal(resolveCallRuleMode(idesign, "managers", "managers"), "async");
      assert.equal(resolveCallRuleMode(idesign, "engines", "engines"), "forbidden");
      assert.equal(resolveCallRuleMode(idesign, "managers", "engines"), "allowed");
      assert.equal(resolveCallRuleMode(idesign, "engines", "resource-access"), "allowed");
      assert.equal(resolveCallRuleMode(idesign, "resource-access", "resources"), "allowed");
      assert.equal(resolveCallRuleMode(idesign, "resources", "resource-access"), "forbidden");
      assert.equal(resolveCallRuleMode(idesign, "engines", "managers"), "events");
      assert.equal(resolveCallRuleMode(idesign, "managers", "clients"), "events");
      assert.equal(resolveCallRuleMode(idesign, "clients", "utilities"), "allowed");
      assert.equal(resolveCallRuleMode(idesign, "utilities", "utilities"), "allowed");
      assert.equal(resolveCallRuleMode(idesign, "utilities", "managers"), "forbidden");
      assert.equal(resolveCallRuleMode(idesign, "utilities", "resources"), "forbidden");
    });
  });

  describe("Referential integrity & bounded array caps", () => {
    it("rejects duplicate layer ids, invariant ids, phase ids, and call rule pairs", () => {
      assert.throws(() =>
        ArchitectureProfileSchema.parse({
          layers: [
            { id: "api", label: "API" },
            { id: "api", label: "API Duplicate" },
          ],
        }),
      );

      assert.throws(() =>
        ArchitectureProfileSchema.parse({
          layers: [{ id: "api", label: "API" }],
          invariants: [
            { id: "inv-1", rule: "Rule A" },
            { id: "inv-1", rule: "Rule B" },
          ],
        }),
      );

      assert.throws(() =>
        ArchitectureProfileSchema.parse({
          layers: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          callRules: [
            { from: "a", to: "b", mode: "allowed" },
            { from: "a", to: "b", mode: "forbidden" },
          ],
        }),
      );

      assert.throws(() =>
        ProcessProfileSchema.parse({
          phases: [
            { id: "p1", name: "Phase 1", boardStage: "ready" },
            { id: "p1", name: "Phase 1 Dup", boardStage: "dev" },
          ],
        }),
      );
    });

    it("rejects unknown layer references in callRules, volatilityAxes, and coreUseCases", () => {
      assert.throws(() =>
        ArchitectureProfileSchema.parse({
          layers: [{ id: "api", label: "API" }],
          callRules: [{ from: "api", to: "ghost", mode: "allowed" }],
        }),
      );

      assert.throws(() =>
        ArchitectureProfileSchema.parse({
          layers: [{ id: "api", label: "API" }],
          volatilityAxes: [
            {
              id: "v1",
              name: "Pricing",
              changeDriver: "Tax rules",
              encapsulatedByLayer: "engines",
            },
          ],
        }),
      );

      assert.throws(() =>
        ArchitectureProfileSchema.parse({
          layers: [
            { id: "clients", label: "Clients" },
            { id: "managers", label: "Managers" },
          ],
          coreUseCases: [
            {
              id: "uc-1",
              name: "Checkout",
              chain: ["clients", "managers", "missing-layer"],
            },
          ],
        }),
      );
    });

    it("enforces bounded array caps and detects forbidden coreUseCase hops", () => {
      const tooManyLayers = Array.from({ length: 17 }, (_, i) => ({
        id: `layer-${i}`,
        label: `Layer ${i}`,
      }));
      assert.throws(() =>
        ArchitectureProfileSchema.parse({ layers: tooManyLayers }),
      );

      const idesign = getArchitecturePreset("idesign").profile;
      idesign.coreUseCases.push({
        id: "bad-skip",
        name: "Bad Skip",
        chain: ["clients", "resources"],
      });
      const issues = validateCoreUseCaseCallChains(idesign);
      assert.equal(issues.length, 1);
      assert.match(issues[0] ?? "", /clients -> resources/);
    });
  });

  describe("Preset materialization & custom-rule overwrite protection", () => {
    it("switches unmodified presets cleanly and preserves non-structural settings", () => {
      const current = getArchitecturePreset("idesign").profile;
      current.fitnessFunctions = {
        mode: "warn",
        linter: "dependency-cruiser",
        baselineFile: ".dependency-cruiser-baseline.json",
      };
      current.invariants.push({
        id: "custom-no-eval",
        severity: "P0",
        rule: "Never use eval()",
        enforcedBy: "code-review",
      });

      assert.deepEqual(detectArchitecturePresetConflicts(current), []);

      const result = applyArchitecturePresetToManifest(
        current,
        "clean-hexagonal",
      );
      assert.equal(result.ok, true);
      if (!result.ok) return;

      assert.equal(result.profile.preset, "clean-hexagonal");
      assert.equal(result.profile.fitnessFunctions?.mode, "warn");
      assert.ok(
        result.profile.invariants.some((inv) => inv.id === "custom-no-eval"),
      );
      // Old idesign built-in invariants should not leak into clean-hexagonal
      assert.equal(
        result.profile.invariants.some((inv) => inv.id === "idesign-closed-layers"),
        false,
      );
    });

    it("blocks overwrite of customized structural rules unless confirmOverwrite is true", () => {
      const current = getArchitecturePreset("idesign").profile;
      current.volatilityAxes.push({
        id: "billing-provider",
        name: "Billing Provider",
        changeDriver: "Payment gateway vendor swaps",
        encapsulatedByLayer: "resource-access",
        encapsulatedModules: ["StripeAdapter"],
        likelihood: "high",
      });
      current.coreUseCases.push({
        id: "billing-flow",
        name: "Billing Flow",
        chain: ["clients", "managers", "resource-access"],
      });

      const conflicts = detectArchitecturePresetConflicts(current);
      assert.ok(conflicts.length >= 2);

      const blocked = applyArchitecturePresetToManifest(current, "layered");
      assert.equal(blocked.ok, false);
      if (blocked.ok) return;
      assert.equal(blocked.errorCode, "CUSTOM_RULES_OVERWRITE_REQUIRED");
      assert.ok(blocked.conflicts.length >= 2);

      // Switching with confirmOverwrite: true proceeds and warns on dropped incompatible items
      const confirmed = applyArchitecturePresetToManifest(current, "layered", {
        confirmOverwrite: true,
      });
      assert.equal(confirmed.ok, true);
      if (!confirmed.ok) return;
      assert.equal(confirmed.profile.preset, "layered");
      assert.equal(confirmed.profile.volatilityAxes.length, 0);
      assert.equal(confirmed.warnings.length, 2);
      assert.match(confirmed.warnings[0] ?? "", /billing-provider/);
    });

    it("retains compatible volatilityAxes and preserves all data when switching to custom", () => {
      const current = getArchitecturePreset("clean-hexagonal").profile;
      current.volatilityAxes.push({
        id: "pricing-rules",
        name: "Pricing Rules",
        changeDriver: "Discount policies",
        encapsulatedByLayer: "domain",
        encapsulatedModules: ["PricingPolicy"],
        likelihood: "medium",
      });

      // Switching to custom preserves everything without overwrite conflict
      const toCustom = applyArchitecturePresetToManifest(current, "custom");
      assert.equal(toCustom.ok, true);
      if (!toCustom.ok) return;
      assert.equal(toCustom.profile.preset, "custom");
      assert.equal(toCustom.profile.layers.length, 5);
      assert.equal(toCustom.profile.volatilityAxes.length, 1);

      // Switching clean-hexagonal -> layered with confirmOverwrite retains "domain" volatilityAxis
      const toLayered = applyArchitecturePresetToManifest(current, "layered", {
        confirmOverwrite: true,
      });
      assert.equal(toLayered.ok, true);
      if (!toLayered.ok) return;
      assert.equal(toLayered.profile.volatilityAxes.length, 1);
      assert.equal(toLayered.profile.volatilityAxes[0]?.id, "pricing-rules");
      assert.deepEqual(toLayered.warnings, []);
    });

    it("detects process phase conflicts and preserves ADR/standards/volatilityAudit settings on switch", () => {
      const proc = getProcessPreset("agile-scrum").profile;
      if (proc.adr) proc.adr.directory = "docs/decisions";
      if (proc.standardsDiscovery) {
        proc.standardsDiscovery.discoveredStandards = ["docs/standards/api.md"];
      }
      if (proc.volatilityAudit) proc.volatilityAudit.enabled = true;

      // Unmodified phases -> clean switch
      assert.deepEqual(detectProcessPresetConflicts(proc), []);
      const switched = applyProcessPresetToManifest(proc, "spec-lite");
      assert.equal(switched.ok, true);
      if (!switched.ok) return;
      assert.equal(switched.profile.preset, "spec-lite");
      assert.equal(switched.profile.adr?.directory, "docs/decisions");
      assert.deepEqual(switched.profile.standardsDiscovery?.discoveredStandards, [
        "docs/standards/api.md",
      ]);
      assert.equal(switched.profile.volatilityAudit?.enabled, true);

      // Modify phases -> triggers CUSTOM_RULES_OVERWRITE_REQUIRED unless confirmed
      switched.profile.phases[0]!.name = "Custom Intake";
      const blocked = applyProcessPresetToManifest(
        switched.profile,
        "shape-up",
      );
      assert.equal(blocked.ok, false);
      if (blocked.ok) return;
      assert.equal(blocked.errorCode, "CUSTOM_RULES_OVERWRITE_REQUIRED");
      assert.equal(blocked.conflicts.length, 1);

      const reset = applyProcessPresetToManifest(switched.profile, "shape-up", {
        confirmOverwrite: true,
        resetAll: true,
      });
      assert.equal(reset.ok, true);
      if (!reset.ok) return;
      assert.equal(reset.profile.adr?.directory, "docs/adr");
      assert.equal(reset.profile.volatilityAudit?.enabled, false);
    });
  });
});
