# Technical Specification: Per-Project Development Process & Architecture Profiles (`S1-151`)

- **Status:** Proposed (Design Spec)
- **Item:** `S1-151`
- **Scope:** Canonical `.agent-team/team.yaml` schema, Layer 0 preset catalog, multi-IDE compiler & skills, CLI/Doctor/fitness/AppMap diagnostics, and HTTP REST contract for Web Studio.
- **Target Version:** Next minor release (`0.x.0 -> 0.(x+1).0`, SemVer lockstep across `package.json`, `extension/package.json`, and `web/package.json`).

---

## 1. Goal, Non-Goals & Architectural Invariants

### 1.1 Goal
Enable each Agent Studio workspace to declare a canonical, version-controlled **Architecture + Development Process Profile** inline in `.agent-team/team.yaml`—covering 6 built-in architecture presets (including a pruned **IDesign Method** preset), 5 process presets, tiered engineering ceremony rigor, ADR memory, churn-targeted volatility audits, optional static fitness-function enforcement, and optional AppMap runtime call-chain verification—compiled deterministically across Antigravity, Claude Code, and VS Code Copilot and editable via CLI and Web Studio.

### 1.2 Non-Goals
- **No breaking changes to `BoardSchema` or `ALLOWED_TRANSITIONS`** (`src/schema/board.ts`, `src/board/engine.ts`): process phases map onto existing `ready -> design -> dev -> test -> done` states as advisory checklists and review gates.
- **No Löwy anti-unit-test doctrine**: the `idesign` preset explicitly **rejects** anti-unit-test guidance; unit, integration, and QA gate verification remain mandatory.
- **No unbounded repository AST parsing in `src/schema/` or `sync`**: static fitness checks run via user-configured external linters/checkpoints (`dependency-cruiser`, `import-linter`, etc.), and `detect.ts` stays bounded to root manifests and depth-1 directory listings.
- **No automatic execution of external linters or AppMap inside `agent-studio sync` or `doctor`**: `sync` stays pure Layer 0 + Layer 2 compilation; `doctor` performs bounded file/config presence checks and manifest self-validation only.

### 1.3 Conformance with Hard Repository Invariants
| Invariant (`architecture-review/SKILL.md`) | How This Spec Complies |
| :--- | :--- |
| **1. 3-Layer Orchestrator Read-Only** | `orchestrator` capabilities (`read`, `search`, `delegate`, `ask_user`, `mcp_board`) and `PreToolUse` board guards remain unchanged; methodology awareness only refines dispatch rigor. |
| **2. Canonical Source & `withTeamYamlLock`** | All mutations target `.agent-team/team.yaml` exclusively under `withTeamYamlLock` (`src/models/store.ts`), followed by `compileTeam()`. Compiled IDE files and `pipeline/board.json` are never hand-edited. |
| **3. `embed=1` Scoping** | `GET /api/team/methodology` and `PATCH /api/team/methodology` enforce `resolveModelProjectContext()` workspace authorization; Web Studio scopes requests to `lockedWorkspace`/`lockedIde`, and MCP App mode enforces read-only mutations with CLI guidance. |
| **4. Core Token-Efficiency Invariant** | `renderSharedTeamRules()` caps the compiled methodology block at `<= 1,800` chars (`~450` tokens max) and emits **0 bytes** when unconfigured. `skills/volatility-audit` writes ephemeral HTML reports instead of bloating system prompts. |
| **5. SemVer Lockstep** | Feature delivery increments minor version across `package.json`, `extension/package.json`, and `web/package.json`. |
| **6. Galaxy Z Fold 7 Three-Tier UI** | `Team` -> `Process & Architecture` sub-tab preserves `< 640px` cover, `640px–1020px` `1fr 1fr` unfolded split, `>= 1021px` desktop, `44px` coarse tap targets, and `role="region" tabindex="0"` matrix scroll containers. |
| **7. Live Execution Progress Checklist** | Retained untouched in `renderSharedTeamRules()` and `antigravity-plugin/scripts/build-plugin.mjs`. |
| **8. Cross-IDE Handoff & Nesting** | `handoff-dispatcher` and IDE delegation limits remain untouched; `src/schema/` remains side-effect-free; CI `sync --check` uses Layer 0 + Layer 2 only. |

---

## 2. Exact Zod Schema & TypeScript Contracts

New pure Layer 0 modules:
- `src/schema/methodology.ts` — Zod schemas, TypeScript types, referential-integrity validators, and `resolveCallRuleMode()`.
- `src/schema/methodology-presets.ts` — Static preset catalog (6 architecture + 5 process presets).
- `src/schema/team.ts` — Imports `ArchitectureProfileSchema` and `ProcessProfileSchema` as optional top-level keys on `TeamManifestSchema`.

### 2.1 Shared Primitives (`src/schema/methodology.ts`)
Reuse `SafeSlugSchema` and `SafeRelativePosixPathSchema` from `src/schema/team.ts` (extract shared path helpers into `src/schema/primitives.ts` if needed to avoid circular imports between `team.ts` and `methodology.ts`).

```ts
// Safe relative POSIX path or glob pattern for layer pathPatterns (max 120 chars)
export function isSafeRelativePathPattern(value: string): boolean {
  if (!value || value.length === 0 || value.length > 120) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (!/^[a-zA-Z0-9._/*?-]+$/.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  return true;
}

export const SafePathPatternSchema = z
  .string()
  .min(1)
  .max(120)
  .refine(isSafeRelativePathPattern, {
    message:
      "Path pattern must be a safe relative POSIX path/glob without '..', leading '/', drive letters, or backslashes.",
  });
```

### 2.2 Architecture Profile Schema (`src/schema/methodology.ts`)

```ts
export const ArchitecturePresetIdSchema = z.enum([
  "idesign",
  "clean-hexagonal",
  "modular-monolith",
  "layered",
  "vertical-slice",
  "custom",
]);
export type ArchitecturePresetId = z.infer<typeof ArchitecturePresetIdSchema>;

export const DecompositionStrategySchema = z.enum([
  "volatility-based",
  "domain-capability",
  "feature-slice",
  "technical-layer",
  "custom",
]);
export type DecompositionStrategy = z.infer<typeof DecompositionStrategySchema>;

export const ArchitectureLayerRoleSchema = z.enum([
  "entry",
  "orchestration",
  "domain",
  "adapter",
  "infrastructure",
  "crosscutting",
]);
export type ArchitectureLayerRole = z.infer<typeof ArchitectureLayerRoleSchema>;

export const CallRuleModeSchema = z.enum([
  "allowed",
  "async",
  "events",
  "forbidden",
]);
export type CallRuleMode = z.infer<typeof CallRuleModeSchema>;

export const ArchitectureLayerSchema = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1).max(60),
    role: ArchitectureLayerRoleSchema.default("domain"),
    rank: z.number().int().min(0).max(99).optional(),
    isCrossCutting: z.boolean().default(false),
    pathPatterns: z.array(SafePathPatternSchema).max(12).default([]),
    description: z.string().max(240).optional(),
  })
  .passthrough();
export type ArchitectureLayer = z.infer<typeof ArchitectureLayerSchema>;

export const ArchitectureCallRuleSchema = z
  .object({
    from: z.union([z.literal("*"), SafeSlugSchema]),
    to: z.union([z.literal("*"), SafeSlugSchema]),
    mode: CallRuleModeSchema,
    note: z.string().max(160).optional(),
  })
  .passthrough();
export type ArchitectureCallRule = z.infer<typeof ArchitectureCallRuleSchema>;

export const VolatilityAxisSchema = z
  .object({
    id: SafeSlugSchema,
    name: z.string().min(1).max(80),
    changeDriver: z.string().min(1).max(200),
    encapsulatedByLayer: SafeSlugSchema,
    encapsulatedModules: z.array(z.string().min(1).max(120)).max(10).default([]),
    likelihood: z.enum(["low", "medium", "high"]).default("medium"),
  })
  .passthrough();
export type VolatilityAxis = z.infer<typeof VolatilityAxisSchema>;

export const ArchitectureInvariantSeveritySchema = z.enum(["P0", "P1", "P2"]);
export type ArchitectureInvariantSeverity = z.infer<
  typeof ArchitectureInvariantSeveritySchema
>;

export const ArchitectureInvariantEnforcerSchema = z.enum([
  "code-review",
  "fitness-linter",
  "qa-gate",
  "runtime-appmap",
  "advisory",
]);

export const ArchitectureInvariantSchema = z
  .object({
    id: SafeSlugSchema,
    severity: ArchitectureInvariantSeveritySchema.default("P0"),
    rule: z.string().min(1).max(240),
    enforcedBy: ArchitectureInvariantEnforcerSchema.default("code-review"),
  })
  .passthrough();
export type ArchitectureInvariant = z.infer<typeof ArchitectureInvariantSchema>;

export const CoreUseCaseChainSchema = z
  .object({
    id: SafeSlugSchema,
    name: z.string().min(1).max(80),
    chain: z.array(SafeSlugSchema).min(2).max(12),
  })
  .passthrough();
export type CoreUseCaseChain = z.infer<typeof CoreUseCaseChainSchema>;

export const FitnessModeSchema = z.enum(["off", "warn", "error"]);
export type FitnessMode = z.infer<typeof FitnessModeSchema>;

export const FitnessLinterIdSchema = z.enum([
  "auto",
  "dependency-cruiser",
  "eslint-plugin-boundaries",
  "import-linter",
  "archunit",
  "netarchtest",
  "custom",
  "none",
]);
export type FitnessLinterId = z.infer<typeof FitnessLinterIdSchema>;

export const FitnessFunctionsConfigSchema = z
  .object({
    mode: FitnessModeSchema.default("off"),
    linter: FitnessLinterIdSchema.default("auto"),
    command: z.string().min(1).max(240).optional(),
    baselineFile: SafeRelativePosixPathSchema.optional(),
    wireIntoCheckpoint: SafeSlugSchema.optional(),
  })
  .passthrough();
export type FitnessFunctionsConfig = z.infer<
  typeof FitnessFunctionsConfigSchema
>;

export const AppMapSkillIdSchema = z.enum([
  "appmap-review",
  "appmap-analyze",
  "appmap-diagram",
]);

export const AppMapRuntimeVerificationSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(["off", "advisory", "gate"]).default("advisory"),
    goldTracesDir: SafeRelativePosixPathSchema.default("gold_traces"),
    configPath: SafeRelativePosixPathSchema.default("appmap.yml"),
    skills: z
      .array(AppMapSkillIdSchema)
      .max(5)
      .default(["appmap-review", "appmap-analyze"]),
  })
  .passthrough();

export const RuntimeVerificationConfigSchema = z
  .object({
    appmap: AppMapRuntimeVerificationSchema.optional(),
  })
  .passthrough();
export type RuntimeVerificationConfig = z.infer<
  typeof RuntimeVerificationConfigSchema
>;

export const ArchitectureProfileSchema = z
  .object({
    preset: ArchitecturePresetIdSchema.default("modular-monolith"),
    summary: z.string().max(500).optional(),
    decompositionStrategy: DecompositionStrategySchema.default("domain-capability"),
    closedLayers: z.boolean().default(true),
    callChainValidation: z.boolean().default(true),
    defaultCallPolicy: z.enum(["forbidden", "allowed"]).default("forbidden"),
    layers: z.array(ArchitectureLayerSchema).max(16).default([]),
    callRules: z.array(ArchitectureCallRuleSchema).max(128).default([]),
    volatilityAxes: z.array(VolatilityAxisSchema).max(20).default([]),
    coreUseCases: z.array(CoreUseCaseChainSchema).max(16).default([]),
    invariants: z.array(ArchitectureInvariantSchema).max(24).default([]),
    fitnessFunctions: FitnessFunctionsConfigSchema.optional(),
    runtimeVerification: RuntimeVerificationConfigSchema.optional(),
  })
  .passthrough()
  .superRefine((arch, ctx) => {
    const layerIds = new Set<string>();
    arch.layers.forEach((layer, idx) => {
      if (layerIds.has(layer.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["layers", idx, "id"],
          message: `Duplicate architecture layer id "${layer.id}".`,
        });
      }
      layerIds.add(layer.id);
    });

    const seenPairs = new Set<string>();
    arch.callRules.forEach((rule, idx) => {
      const pairKey = `${rule.from}->${rule.to}`;
      if (seenPairs.has(pairKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["callRules", idx],
          message: `Duplicate call rule "${pairKey}".`,
        });
      }
      seenPairs.add(pairKey);
      if (layerIds.size > 0) {
        if (rule.from !== "*" && !layerIds.has(rule.from)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["callRules", idx, "from"],
            message: `Unknown source layer "${rule.from}" in callRules.`,
          });
        }
        if (rule.to !== "*" && !layerIds.has(rule.to)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["callRules", idx, "to"],
            message: `Unknown target layer "${rule.to}" in callRules.`,
          });
        }
      }
    });

    if (layerIds.size > 0) {
      arch.volatilityAxes.forEach((axis, idx) => {
        if (!layerIds.has(axis.encapsulatedByLayer)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["volatilityAxes", idx, "encapsulatedByLayer"],
            message: `Volatility axis "${axis.id}" references unknown layer "${axis.encapsulatedByLayer}".`,
          });
        }
      });
      arch.coreUseCases.forEach((uc, ucIdx) => {
        uc.chain.forEach((stepLayer, stepIdx) => {
          if (!layerIds.has(stepLayer)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["coreUseCases", ucIdx, "chain", stepIdx],
              message: `Core use case "${uc.id}" references unknown layer "${stepLayer}".`,
            });
          }
        });
      });
    }

    const invIds = new Set<string>();
    arch.invariants.forEach((inv, idx) => {
      if (invIds.has(inv.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["invariants", idx, "id"],
          message: `Duplicate invariant id "${inv.id}".`,
        });
      }
      invIds.add(inv.id);
    });
  });
export type ArchitectureProfile = z.infer<typeof ArchitectureProfileSchema>;
```

#### Matrix Resolution Precedence (`resolveCallRuleMode`)
For any `(fromLayerId, toLayerId)`:
1. Exact rule `{ from: fromLayerId, to: toLayerId }`
2. Source wildcard `{ from: fromLayerId, to: "*" }`
3. Target wildcard `{ from: "*", to: toLayerId }`
4. Global wildcard `{ from: "*", to: "*" }`
5. Fallback to `arch.defaultCallPolicy` (`"forbidden"` when `closedLayers: true`, `"allowed"` when open).

Self-calls `(X, X)` follow the exact same resolution (so in `idesign`, `managers -> managers` resolves to `"async"`, while `engines -> engines` falls back to `"forbidden"`).

### 2.3 Process Profile Schema (`src/schema/methodology.ts`)

```ts
export const ProcessPresetIdSchema = z.enum([
  "idesign-project-design",
  "agile-scrum",
  "shape-up",
  "spec-lite",
  "custom",
]);
export type ProcessPresetId = z.infer<typeof ProcessPresetIdSchema>;

export const RigorTierSchema = z.enum(["trivial", "standard", "architectural"]);
export type RigorTier = z.infer<typeof RigorTierSchema>;

export const BoardAnchorStageSchema = z.enum([
  "ready",
  "design",
  "dev",
  "test",
  "done",
]);
export type BoardAnchorStage = z.infer<typeof BoardAnchorStageSchema>;

export const AdrStatusSchema = z.enum([
  "Proposed",
  "Accepted",
  "Deprecated",
  "Superseded",
]);
export type AdrStatus = z.infer<typeof AdrStatusSchema>;

export const ProcessPhaseSchema = z
  .object({
    id: SafeSlugSchema,
    name: z.string().min(1).max(60),
    boardStage: BoardAnchorStageSchema,
    ownerRoles: z.array(SafeSlugSchema).max(6).default([]),
    requiredArtifacts: z.array(z.string().min(1).max(80)).max(6).default([]),
    exitCriteria: z.array(z.string().min(1).max(160)).max(6).default([]),
    advisoryOnly: z.boolean().default(true),
  })
  .passthrough();
export type ProcessPhase = z.infer<typeof ProcessPhaseSchema>;

export const CeremonyTierRuleSchema = z
  .object({
    requireSpec: z.boolean(),
    requireCodeReview: z.boolean(),
    requireAdr: z.boolean(),
    requireQaGate: z.boolean().default(true),
  })
  .passthrough();

export const CeremonyPolicySchema = z
  .object({
    defaultTier: RigorTierSchema.default("standard"),
    skipInterviewWhenSpecExists: z.boolean().default(true),
    intentLevelPlansOnly: z.boolean().default(true),
    reverseConsistencyCheck: z.boolean().default(true),
    advisoryStageGates: z.boolean().default(true),
    tiers: z
      .object({
        trivial: CeremonyTierRuleSchema.optional(),
        standard: CeremonyTierRuleSchema.optional(),
        architectural: CeremonyTierRuleSchema.optional(),
      })
      .optional(),
  })
  .passthrough();
export type CeremonyPolicy = z.infer<typeof CeremonyPolicySchema>;

export const AdrConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    directory: SafeRelativePosixPathSchema.default("docs/adr"),
    statuses: z
      .array(AdrStatusSchema)
      .min(1)
      .default(["Proposed", "Accepted", "Deprecated", "Superseded"]),
    requireForRigorTiers: z
      .array(RigorTierSchema)
      .default(["architectural"]),
  })
  .passthrough();
export type AdrConfig = z.infer<typeof AdrConfigSchema>;

export const VolatilityAuditConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    reportMode: z.enum(["ephemeral-html", "markdown"]).default("ephemeral-html"),
    handoffToGrillMe: z.boolean().default(true),
    includeGitChurnAnalysis: z.boolean().default(true),
  })
  .passthrough();
export type VolatilityAuditConfig = z.infer<typeof VolatilityAuditConfigSchema>;

export const StandardsDiscoveryConfigSchema = z
  .object({
    mode: z
      .enum(["curated-brownfield", "greenfield-interview", "manual"])
      .default("curated-brownfield"),
    discoveredStandards: z.array(z.string().min(1).max(120)).max(24).default([]),
    specDirectory: SafeRelativePosixPathSchema.default("docs/specs"),
  })
  .passthrough();
export type StandardsDiscoveryConfig = z.infer<
  typeof StandardsDiscoveryConfigSchema
>;

export const ProcessProfileSchema = z
  .object({
    preset: ProcessPresetIdSchema.default("agile-scrum"),
    summary: z.string().max(500).optional(),
    phases: z.array(ProcessPhaseSchema).max(12).default([]),
    ceremonyPolicy: CeremonyPolicySchema.default({
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
    }),
    adr: AdrConfigSchema.optional(),
    volatilityAudit: VolatilityAuditConfigSchema.optional(),
    standardsDiscovery: StandardsDiscoveryConfigSchema.optional(),
  })
  .passthrough()
  .superRefine((proc, ctx) => {
    const phaseIds = new Set<string>();
    proc.phases.forEach((p, idx) => {
      if (phaseIds.has(p.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["phases", idx, "id"],
          message: `Duplicate process phase id "${p.id}".`,
        });
      }
      phaseIds.add(p.id);
    });
  });
export type ProcessProfile = z.infer<typeof ProcessProfileSchema>;
```

### 2.4 `TeamManifestSchema` Integration (`src/schema/team.ts`)
Add two optional fields to `TeamManifestSchema`:
```ts
export const TeamManifestSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    project: TeamProjectSchema,
    targets: z.array(IdeTargetSchema).min(1).default(["antigravity", "claude-code", "copilot-vscode"]),
    workflow: WorkflowConfigSchema.default({ /* unchanged */ }),
    roster: z.array(RosterEntrySchema).min(1),
    skills: z.array(SafeRelativePosixPathSchema).default([]),
    architecture: ArchitectureProfileSchema.optional(),
    process: ProcessProfileSchema.optional(),
  })
  .passthrough();
```
- **Deterministic Serialization:** `serializeTeamYaml` parses via `TeamManifestSchema.parse` and serializes via `stringifyYaml(validated)`. When `architecture` and `process` are `undefined`, output is unchanged.

---

## 3. Built-in Preset Catalog & Merge/Override Semantics

Layer 0 catalog exported from `src/schema/methodology-presets.ts` (zero side effects; shared between CLI, server, compiler, and Web Studio).

### 3.1 Architecture Presets (6)

| Preset ID | Label | Strategy | `closedLayers` | `callChainValidation` | Layers (rank order) | Key Call Rules & Invariants |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `idesign` | IDesign Method (Pruned) | `volatility-based` | `true` | `true` | `clients` (0, entry), `managers` (1, orchestration), `engines` (2, domain), `resource-access` (3, adapter), `resources` (4, infrastructure), `utilities` (99, crosscutting) | `clients->managers` (`allowed`), `managers->managers` (`async`), `managers->engines` (`allowed`), `managers->resource-access` (`allowed`), `engines->resource-access` (`allowed`), `resource-access->resources` (`allowed`), `*->utilities` (`allowed`), `utilities->clients\|managers\|engines\|resource-access\|resources` (`forbidden`), `resource-access\|engines->managers` (`events`), `managers->clients` (`events`). Includes `idesign-volatility-no-paralysis` (`P1`), `idesign-closed-layers` (`P0`), `idesign-call-chain-composability` (`P1`), `idesign-tests-mandatory` (`P0`, explicitly rejecting Löwy's anti-unit-test stance). |
| `clean-hexagonal` | Clean / Hexagonal (Ports & Adapters) | `domain-capability` | `true` | `true` | `driving-adapters` (0), `application` (1), `domain` (2), `driven-adapters` (3), `shared-kernel` (99, crosscutting) | `driving-adapters->application` (`allowed`), `application->domain` (`allowed`), `driven-adapters->domain` (`allowed`, Dependency Inversion), `driven-adapters->application` (`events`), `*->shared-kernel` (`allowed`), `shared-kernel->*` (`forbidden` except shared-kernel). |
| `modular-monolith` | Modular Monolith | `domain-capability` | `true` | `false` | `entrypoints` (0), `modules` (1), `infrastructure` (2), `shared-kernel` (99, crosscutting) | `entrypoints->modules` (`allowed`), `modules->modules` (`async` or public facade only), `modules->infrastructure` (`allowed`), `*->shared-kernel` (`allowed`). |
| `layered` | Classic N-Tier Layered | `technical-layer` | `true` | `false` | `presentation` (0), `application` (1), `domain` (2), `data-access` (3), `utilities` (99, crosscutting) | `presentation->application` (`allowed`), `application->domain` (`allowed`), `application->data-access` (`allowed`), `domain->data-access` (`allowed`), `*->utilities` (`allowed`). |
| `vertical-slice` | Vertical Slice Architecture | `feature-slice` | `false` | `true` | `slices` (0), `shared-domain` (1), `infrastructure` (2), `cross-cutting` (99, crosscutting) | `slices->shared-domain` (`allowed`), `slices->infrastructure` (`allowed`), `slices->slices` (`async` — no direct cross-slice coupling), `shared-domain->infrastructure` (`events`), `*->cross-cutting` (`allowed`). |
| `custom` | Custom Architecture | `custom` | `false` | `false` | `[]` (or preserved user layers) | `defaultCallPolicy: "allowed"`; user-defined layers, rules, volatility axes, and invariants. |

### 3.2 Process Presets (5)

| Preset ID | Label | Phases (`boardStage` anchor) | Default Enhancers |
| :--- | :--- | :--- | :--- |
| `idesign-project-design` | IDesign Project Design | 1. `volatility-analysis` (`ready`) → 2. `call-chain-validation` (`design`) → 3. `vertical-slice-build` (`dev`) → 4. `integration-review` (`test`) → 5. `release-close` (`done`) | `defaultTier: "standard"`, ADR enabled (`docs/adr`), `volatilityAudit.enabled: true` |
| `agile-scrum` | Agile Scrum | 1. `sprint-triage` (`ready`) → 2. `design-spec` (`design`) → 3. `sprint-dev` (`dev`) → 4. `review-qa` (`test`) → 5. `sprint-done` (`done`) | `defaultTier: "standard"`, ADR enabled, `volatilityAudit.enabled: false` |
| `shape-up` | Shape Up | 1. `shaping-appetite` (`ready`) → 2. `breadboard-spec` (`design`) → 3. `fixed-time-build` (`dev`) → 4. `cooldown-qa` (`test`) → 5. `ship` (`done`) | `defaultTier: "standard"`, ADR enabled, `volatilityAudit.enabled: false` |
| `spec-lite` | Spec-Lite (OpenSpec-inspired) | 1. `proposal` (`ready`) → 2. `spec-design` (`design`) → 3. `task-execution` (`dev`) → 4. `reverse-verify` (`test`) → 5. `archive-done` (`done`) | `defaultTier: "standard"`, `reverseConsistencyCheck: true`, `intentLevelPlansOnly: true` |
| `custom` | Custom Process | Preserved phases (or default 5-stage pass-through) | Full custom phase/ceremony configuration |

### 3.3 Tiered Rigor Defaults (`ceremonyPolicy.tiers`)
| Rigor Tier | `requireSpec` | `requireCodeReview` | `requireAdr` | `requireQaGate` |
| :--- | :--- | :--- | :--- | :--- |
| `trivial` | `false` | `false` | `false` | `true` (smoke testrun when `workflow.enforcement.qaGateRequired`) |
| `standard` | `true` | `true` | `false` | `true` |
| `architectural` | `true` | `true` | `true` | `true` |

### 3.4 Preset Switch Merge/Override Semantics
Helper `applyArchitecturePresetToManifest(current, presetId, opts)` and `applyProcessPresetToManifest(current, presetId, opts)` live in `src/schema/methodology-presets.ts`:
1. **Switching to `"custom"`:** Preserves all existing `layers`, `callRules`, `volatilityAxes`, `coreUseCases`, `invariants` (or `phases` for process), updating only `preset: "custom"`. Never drops user data.
2. **Custom Deviation Detection:** Compare `current.layers`, `current.callRules`, `current.volatilityAxes`, `current.coreUseCases` (or `current.phases`) against `getArchitecturePreset(current.preset)` / `getProcessPreset(current.preset)`. If custom structural edits exist and `opts.confirmOverwrite !== true`:
   - Reject mutation cleanly **before** writing `team.yaml` (`CUSTOM_RULES_OVERWRITE_REQUIRED` / HTTP `409` / CLI non-zero with `--confirm` hint), returning `{ conflicts: string[] }`.
3. **Preserved Non-Structural Config (`opts.resetAll !== true`):**
   - Architecture switch preserves `fitnessFunctions`, `runtimeVerification`, and custom `invariants` not matching the old preset's built-in IDs.
   - Volatility axes and `coreUseCases` whose layer IDs exist in the target preset are retained; incompatible ones are dropped and reported in `warnings[]`.
   - Process switch preserves `adr.directory`, `standardsDiscovery.discoveredStandards`, `standardsDiscovery.specDirectory`, and `volatilityAudit` settings (unless `resetAll: true`).

---

## 4. Multi-IDE Compiler & Skills Contract (`src/compiler/`, `src/templates/`)

### 4.1 Bounded `renderSharedTeamRules()` Output (`src/compiler/shared.ts`)
- **Zero-Drift Backwards Compatibility:** If `manifest.architecture` and `manifest.process` are both `undefined`, `renderSharedTeamRules()` produces **exact byte-identical output** to current behavior.
- **Strict Token Budget (`<= 1,800` chars / `~450` tokens):** When present, emit `## Architecture & Process Profile` immediately after `## Verification Checkpoints` using `sanitizeManagedMarkdownField` on all user fields:
  - **Architecture line:** preset, strategy, `closedLayers`, `callChainValidation`, compact layer chain (`rank`-sorted non-crosscutting `id`s + crosscutting `id`s).
  - **Key Call-Rule Summary:** deterministic 1-line compact summary of explicit `allowed`/`async`/`events` rules (omitting full N×N grid; directing agents to `skills/architecture-review/SKILL.md` for full matrix & volatility axes).
  - **Top P0/P1 Invariants:** sorted deterministically by `(severity, id)`, capped at **5 items** (`<= 120` chars each); if truncated, append `+N more in skills/architecture-review/SKILL.md`.
  - **Fitness & AppMap Hook (if configured/enabled):** single concise line (e.g., `Fitness: dependency-cruiser (warn)` / `AppMap Runtime Hook: advisory`).
  - **Process & Ceremony line:** preset, `defaultTier`, policy flags (`skipInterviewWhenSpecExists`, `intentLevelPlansOnly`, `reverseConsistencyCheck`, `advisoryStageGates`), ADR directory (`docs/adr`), and compact `stage:phase` map.
  - **Hard Cap Guard:** helper `truncateProfileBlock(lines, 1800)` guarantees compiled `AGENTS.md`, `CLAUDE.md`, and `.github/copilot-instructions.md` stay well within token budgets.

### 4.2 `architecture-review/SKILL.md` Rendering (`src/templates/skills.ts`)
`renderArchitectureReviewSkillTemplate(detected?: DetectedRepoInfo, manifest?: TeamManifest)`:
- Preserves existing `<!-- architecture-research: pending -->` marker and pre-scan section.
- When `manifest?.architecture` is present, renders Section 2 with:
  - Declared preset, decomposition strategy, `closedLayers`, `callChainValidation`.
  - Markdown table of declared **Layers** (`ID | Label | Role | Path Patterns`).
  - Markdown table of **Call-Rule Matrix** (`From | To | Mode | Note`).
  - **Volatility Axes** and **Core Use Cases** (if defined).
  - **Invariants (`P0/P1/P2`)** and **Fitness / AppMap Runtime Config**.

### 4.3 New Default Skills (`src/templates/skills.ts`)
1. **`skills/adr/SKILL.md` (Always included in `DEFAULT_SKILLS`)**:
   - Path pattern: `<adr.directory>/NNNN-<slug>.md` (default `docs/adr/NNNN-<slug>.md`).
   - Status lifecycle: `Proposed | Accepted | Deprecated | Superseded`.
   - Required sections: Context, Decision, Layer/Volatility Impact, Consequences, Alternatives, Supersedes/Superseded-by links.
   - Rigor gating: required for `architectural` tier; optional for `standard`; skipped for `trivial`.
2. **`skills/volatility-audit/SKILL.md` (Opt-in via `process.volatilityAudit.enabled` or `/volatility-audit`)**:
   - Frontmatter sets `disable-model-invocation: true` so it loads zero prompt context unless invoked.
   - Combines **IDesign Volatility-Based Decomposition + Closed-Layer Call-Chain Audit** with **Matt Pocock's git-churn-targeted deep-module audit** (bounded `git log --format=format: --name-only -n 100` to rank hot files, flag shallow pass-through modules, detect synchronous Manager-to-Manager coupling, and identify unencapsulated change drivers).
   - Writes a **self-contained, CSP-safe ephemeral HTML report** (inline CSS + inline SVG call-chain/churn diagram, zero external `<link>`/`<script>`) to `<mockupsDir>/volatility-audit-<YYYY-MM-DD>/mockup.html` (or `.agent-studio/reports/`), then hands off immediately to `/grill-me` (`ask_human`) rather than dumping long analysis into persistent docs.

### 4.4 Enhanced Existing Skills & Prompts (`src/templates/skills.ts`, `src/templates/prompts.ts`)
- `skills/architecture-spec`: adds rigor-tier gating (`trivial` / `standard` / `architectural`), `skipInterviewWhenSpecExists`, and `intentLevelPlansOnly` (contracts, schemas, boundaries, ACs—no speculative verbatim code dumps).
- `skills/code-review`: updates Pillar 3 to check declared layer call rules, invariants, `fitnessFunctions` status, ADR compliance, and `reverseConsistencyCheck` (spec/ADR vs. diff parity).
- `skills/team-setup`: adds **Preset Selection Wizard** (Architecture + Process preset selection via `ask_human`), **Curated Brownfield Standards Discovery** (`process.standardsDiscovery.discoveredStandards` short pointers à la `agent-os`), and **Fitness Linter Recommendation** confirmation.
- `renderOrchestratorPrompt` / `renderArchitectPrompt` / `renderCodeReviewerPrompt` / `renderQaValidatorPrompt`: inject concise conditional directives when `manifest.architecture` / `manifest.process` are defined (e.g. `orchestrator` rigor dispatch & phase checklist; `architect` ADRs & call-chain check; `code-reviewer` fitness/ADR/reverse check; `qa-validator` checkpoint-wired fitness linter & AppMap skill hook).

### 4.5 `upgrade` & `manifest` Integration
- `buildDefaultTeamManifest(projectRoot, options)` (`src/templates/manifest.ts`) accepts optional `archPreset`, `processPreset`, and `rigorTier`. When omitted, `architecture` and `process` remain `undefined` (preserving existing default scaffolding tests). Always includes `skills/adr` in default skills; registers `skills/volatility-audit` automatically when `process.volatilityAudit.enabled === true`.
- `applyTeamYamlUpgrades()` (`src/cli/commands/upgrade.ts`) **never overwrites** user `architecture` or `process` sections, and only registers newly shipped default skills (`skills/adr`; `skills/volatility-audit` only if missing and `volatilityAudit.enabled === true`).

---

## 5. CLI, Doctor, Fitness-Function & AppMap Hook Contracts (`src/cli/`)

### 5.1 `agent-studio init` Flags (`src/cli/commands/init.ts`)
- `--arch-preset <idesign|clean-hexagonal|modular-monolith|layered|vertical-slice|custom>`
- `--process-preset <idesign-project-design|agile-scrum|shape-up|spec-lite|custom>`
- `--rigor <trivial|standard|architectural>`

### 5.2 New Command: `agent-studio methodology` (`src/cli/commands/methodology.ts`)
Wired into `src/cli/index.ts` alongside `models`:
- `agent-studio methodology presets [--json]` — Lists all 6 architecture and 5 process presets (works anywhere without workspace config).
- `agent-studio methodology show [--project <id|dir>] [--json]` — Prints active `architecture` + `process` profile, resolved call-rule summary, fitness linter recommendations, and AppMap skill status.
- `agent-studio methodology apply-preset [--arch <id>] [--process <id>] [--confirm] [--sync] [--project <id|dir>] [--json]` — Applies preset(s) to `.agent-team/team.yaml` under `withTeamYamlLock`; refuses overwrite of customized structural rules unless `--confirm` is passed; runs `compileTeam()` when `--sync` is passed.
- `agent-studio methodology set [options]` — Surgical flag updates under `withTeamYamlLock` (auto-initializes `modular-monolith` / `agile-scrum` block if omitted):
  - `--rigor <trivial|standard|architectural>`
  - `--closed-layers <true|false>`
  - `--call-chain-validation <true|false>`
  - `--skip-interview <true|false>`
  - `--intent-plans <true|false>`
  - `--reverse-check <true|false>`
  - `--adr-enabled <true|false>`
  - `--adr-dir <relPosixPath>`
  - `--volatility-audit <true|false>`
  - `--fitness-mode <off|warn|error>`
  - `--fitness-linter <id>`
  - `--fitness-cmd <command>`
  - `--fitness-baseline <relPosixPath>`
  - `--appmap-enabled <true|false>`
  - `--appmap-mode <off|advisory|gate>`
  - `--sync`, `--project <id|dir>`, `--json`

### 5.3 Static Fitness-Function Detection (`src/templates/fitness.ts`)
Bounded root-only manifest/config inspection (`detectFitnessRecommendations(projectRoot, stack)`):
- **Node/TS:** `dependency-cruiser` (default recommendation for `idesign`/`clean-hexagonal`/`modular-monolith`; checks `package.json` deps + `.dependency-cruiser.*`), `eslint-plugin-boundaries` (checks `eslint` / `eslint.config.*` / `.eslintrc*`).
- **Python:** `import-linter` (checks `pyproject.toml`, `.importlinter`, `setup.cfg`).
- **Java/JVM:** `archunit` (checks `pom.xml`, `build.gradle`, `build.gradle.kts`).
- **.NET/C#:** `netarchtest` (depth-1 check for `*.csproj` / `*.sln`).
- **Warn-to-Error Legacy Mode:** `mode: "warn"` + optional `baselineFile` allows dirty brownfield repos to adopt fitness rules incrementally without blocking builds on existing debt, promoting to `"error"` once baseline debt reaches zero.

### 5.4 AppMap Runtime Verification Detection (`src/templates/fitness.ts`)
Bounded presence checks for `appmap.yml`, `gold_traces/manifest.yaml`, and installed `appmap-review`, `appmap-analyze`, `appmap-diagram` skills in workspace (`.agents/`, `.claude/`, `.github/`) or user home (`~/.agents/skills/`).

### 5.5 `DoctorReport` Extension (`src/cli/commands/doctor.ts`)
Add optional `methodology?: MethodologyHealthInfo` to `DoctorReport`:
```ts
export interface MethodologyHealthInfo {
  configured: boolean;
  architecturePreset: ArchitecturePresetId | null;
  processPreset: ProcessPresetId | null;
  invariantsCount: number;
  selfCheckIssues: string[]; // e.g., coreUseCases step violates forbidden callRule
  fitness: {
    mode: FitnessMode;
    linter: FitnessLinterId;
    installed: boolean;
    configPresent: boolean;
    baselinePresent: boolean;
    recommendations: FitnessRecommendation[];
  };
  appmap: {
    enabled: boolean;
    mode: "off" | "advisory" | "gate";
    configPresent: boolean;
    goldTracesPresent: boolean;
    skillsInstalled: string[];
    missingSkills: string[];
  };
}
```
- **Non-Blocking Rule:** Missing optional linters or AppMap never fail `doctorReport.ok` when `fitness.mode !== "error"`. Only invalid YAML/schema (`manifestValid === false`) or `fitness.mode === "error"` with missing configured linter/config raises a blocking error.

---

## 6. HTTP REST API Contract (`src/server/http-server.ts`, `web/src/api.ts`)

### 6.1 `GET /api/team` Extension (`src/telemetry/definitions.ts`, `web/src/types.ts`)
Add optional properties to `TeamDetails` / `TeamDetailsResponse` populated directly from parsed `team.yaml`:
- `architecture?: ArchitectureProfile`
- `process?: ProcessProfile`

### 6.2 `GET /api/team/methodology`
- **Auth & Scoping:** `resolveModelProjectContext(project, workspace, options.extraWorkspaces, options.allowTempWorkspaces)` (`403` on unauthorized workspace root, `404` on unknown/missing root).
- **Response (`200 OK`):**
```json
{
  "ok": true,
  "projectId": "agent-studio",
  "projectRoot": "/abs/path/to/repo",
  "configured": true,
  "architecture": { "preset": "idesign", "...": "..." },
  "process": { "preset": "idesign-project-design", "...": "..." },
  "presets": {
    "architecture": [/* all 6 full preset objects with metadata */],
    "process": [/* all 5 full preset objects with metadata */]
  },
  "recommendations": {
    "stack": "node",
    "fitness": [/* FitnessRecommendation[] */],
    "appmap": { "configPresent": false, "goldTracesPresent": false, "skillsInstalled": [] }
  }
}
```

### 6.3 `PATCH /api/team/methodology`
- **Body Limit & Parsing:** `readJsonBody(req, MAX_MODEL_BODY_BYTES)` (`512 KB`, `413` on overflow, `400` on invalid JSON/Zod failure).
- **Request Schema (`PatchTeamMethodologySchema`):**
```ts
const PatchTeamMethodologySchema = z.object({
  project: z.string().optional(),
  workspace: z.string().optional(),
  sync: z.boolean().default(true),
  applyArchitecturePreset: z
    .object({
      preset: ArchitecturePresetIdSchema,
      confirmOverwrite: z.boolean().default(false),
      resetAll: z.boolean().default(false),
    })
    .optional(),
  applyProcessPreset: z
    .object({
      preset: ProcessPresetIdSchema,
      confirmOverwrite: z.boolean().default(false),
      resetAll: z.boolean().default(false),
    })
    .optional(),
  architecture: ArchitectureProfileSchema.partial().nullable().optional(),
  process: ProcessProfileSchema.partial().nullable().optional(),
});
```
- **Execution Pipeline:**
  1. Authorize workspace & confirm `.agent-team/team.yaml` exists (`404 WORKSPACE_NOT_CONFIGURED` otherwise).
  2. Mutate inside `withTeamYamlLock(teamYamlPath, (manifest) => { ... })`:
     - Apply presets if requested (throwing `CUSTOM_RULES_OVERWRITE_REQUIRED` -> HTTP `409` with `{ ok: false, errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED", conflicts }` if unconfirmed custom rules would be discarded).
     - Merge/replace `architecture` (`null` deletes `manifest.architecture`) and `process` (`null` deletes `manifest.process`).
     - Auto-sync `"skills/adr"` and `"skills/volatility-audit"` in `manifest.skills` when enabled (scaffolding missing stock `SKILL.md` safely inside `.agent-team/skills/` via `assertContainedPath`).
     - Re-validate full `TeamManifestSchema` (`422` / `400` on Zod failure before atomic write).
  3. If `input.sync === true`: run `compileTeam(ctx.projectRoot)` (CI-deterministic Layer 0 + Layer 2).
  4. `clearTeamDetailsCache()`.
  5. Return `200 OK`: `{ ok: true, architecture, process, warnings, compileResult? }`.
- **MCP App Mode (`web/src/api.ts`):** When `mcpTransport` is active, `patchTeamMethodology()` rejects immediately with `"Methodology updates are read-only in MCP App mode. Run \`agent-studio methodology apply-preset\` or \`set\` in terminal."`

---

## 7. Edge Cases, Failure Modes & Security

1. **Malformed YAML / Schema Violations:** `parseTeamYaml` rejects invalid syntax or broken `callRules`/`volatilityAxes`/`coreUseCases` layer refs before touching `team.yaml` or compiled outputs. Inside `PATCH`, validation failure aborts `withTeamYamlLock` cleanly without partial writes.
2. **Concurrent Writes & Stale Locks:** Both CLI (`methodology`) and HTTP (`PATCH /api/team/methodology`) acquire `withTeamYamlLock` (`team.yaml.lock`), releasing in `finally` with stale-lock recovery.
3. **Preset Switch Overwrite Protection:** Switching from `custom` or modified rules without `confirmOverwrite: true` / `--confirm` returns `409 CUSTOM_RULES_OVERWRITE_REQUIRED` instead of silently wiping user layers/call rules.
4. **Dirty Legacy Repos Under Static Linters:** `fitnessFunctions.mode: "warn"` + `baselineFile` surfaces violations as advisories without breaking `doctor` or QA gates while preventing new regressions.
5. **`sync --check` Idempotency & Determinism:** Compiler sorts invariants by `(severity, id)`, phases by schema order, never reads Layer 1 (`~/.agent-studio/model-index.json`), and normalizes LF endings so double-running `sync` yields 0 changed files.
6. **Token Budget Overflow:** `renderSharedTeamRules()` truncates/summarizes profile details at `<= 1,800` chars (`~450` tokens), keeping full call matrix and volatility axes inside `skills/architecture-review/SKILL.md`.
7. **Path Traversal, Symlinks & Injection:** `SafeRelativePosixPathSchema` and `SafePathPatternSchema` forbid `..`, `\`, leading `/`, drive letters (`C:`), and control chars on Windows & POSIX. All `.agent-team/` writes pass `assertContainedPath()`. All text rendered into Markdown rules passes `sanitizeManagedMarkdownField()`.

---

## 8. Implementation Breakdown & Exclusive File Ownership

| Story | Role | Deps | Exclusive `files[]` | Key Acceptance Criteria |
| :--- | :--- | :--- | :--- | :--- |
| **Story A: Schema & Layer 0 Presets** | `backend-engineer` | `S1-151` | `src/schema/primitives.ts`, `src/schema/methodology.ts`, `src/schema/methodology-presets.ts`, `src/schema/team.ts`, `tests/unit/methodology-schema.test.ts` | Zod schemas for `architecture` + `process`; 6 arch + 5 process presets; `resolveCallRuleMode()`; preset switch conflict detection; 100% backwards-compatible `TeamManifestSchema`. |
| **Story B: Compiler, Fitness Detection & Skills** | `backend-engineer` | Story A | `src/compiler/shared.ts`, `src/templates/fitness.ts`, `src/templates/skills.ts`, `src/templates/prompts.ts`, `src/templates/manifest.ts`, `tests/unit/methodology-compiler.test.ts` | Bounded `renderSharedTeamRules()` (`<= 1,800` chars, 0 bytes when omitted); `skills/adr` + `skills/volatility-audit`; enhanced prompts & `architecture-review`; deterministic `sync --check`. |
| **Story C: CLI, Upgrade & Doctor** | `backend-engineer` | Story A, Story B | `src/cli/index.ts`, `src/cli/commands/methodology.ts`, `src/cli/commands/init.ts`, `src/cli/commands/doctor.ts`, `src/cli/commands/upgrade.ts`, `tests/unit/methodology-cli.test.ts` | `init --arch-preset --process-preset --rigor`; `methodology show\|presets\|apply-preset\|set`; `doctor.methodology` fitness & AppMap checks; non-destructive `upgrade`. |
| **Story D: HTTP REST API & Team Discovery** | `backend-engineer` | Story A, Story B | `src/telemetry/definitions.ts`, `src/server/http-server.ts`, `tests/unit/methodology-http.test.ts` | `GET /api/team` fields; `GET /api/team/methodology`; `PATCH /api/team/methodology` (`withTeamYamlLock`, `compileTeam()`, `409` conflict guard, workspace containment). |
| **Story E: Web Studio UI (`Process & Architecture`)** | `frontend-engineer` | Story D, `S1-152` | `web/src/types.ts`, `web/src/api.ts`, `web/src/views/Team.ts`, `web/src/views/TeamMethodologyPanel.ts`, `web/src/styles/team.css`, `tests/unit/methodology-web-contract.test.ts` | 4th `Team` sub-tab (`methodology`); preset switcher + confirm modal; interactive call-rule matrix; volatility/invariant/ceremony/fitness/AppMap editors; `embed=1` + Fold 7 responsive layout. |
| **Story F: Dogfood `.agent-team/` & Sync** | `backend-engineer` | Stories A–E | `.agent-team/team.yaml`, `.agent-team/skills/*`, `.agent-team/agents/*`, compiled IDE outputs via `agent-studio sync` | Optional follow-on adoption of `modular-monolith` + `agile-scrum` for `agent-studio` itself, passing `sync --check` & `doctor`. |

---

## 9. QA Verification Checklist

1. **Unit & Integration Tests (`CP0`):**
   - `tests/unit/methodology-schema.test.ts` — validates backwards compatibility (omitted `architecture`/`process`), IDesign call-rule precedence, referential-integrity failures, path traversal rejection, preset merge/conflict detection.
   - `tests/unit/methodology-compiler.test.ts` — verifies byte-identical output when unconfigured, `<= 1,800` char cap under large profiles, Markdown/HTML injection sanitization, deterministic ordering, `skills/adr` + `skills/volatility-audit` generation, and `sync --check` idempotency.
   - `tests/unit/methodology-cli.test.ts` — tests `init` preset flags, `methodology show|presets|apply-preset|set`, `upgrade` preservation of customized profiles, and `doctor.methodology` fitness/AppMap detection.
   - `tests/unit/methodology-http.test.ts` — tests `GET /api/team/methodology`, `PATCH /api/team/methodology`, `403` workspace escape, `409` custom-overwrite guard, `400`/`422` validation errors, and concurrent lock safety.
   - `tests/unit/methodology-web-contract.test.ts` — contract parity between `src/schema/methodology.ts` and `web/src/types.ts`.
2. **Full Checkpoints:**
   - `CP0`: `npm run check && npm --prefix extension run check && npm test`
   - `CP1`: `npm --prefix web run check && npm --prefix web run build`
   - Drift Check: `node dist/cli/index.js sync --check`
