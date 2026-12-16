import { z } from "zod";
import {
  SafePathPatternSchema,
  SafeRelativePosixPathSchema,
  SafeSlugSchema,
} from "./primitives.js";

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
export type ArchitectureInvariantEnforcer = z.infer<
  typeof ArchitectureInvariantEnforcerSchema
>;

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
  "builtin-ts",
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
export type AppMapSkillId = z.infer<typeof AppMapSkillIdSchema>;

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
export type AppMapRuntimeVerification = z.infer<
  typeof AppMapRuntimeVerificationSchema
>;

export const RuntimeVerificationConfigSchema = z
  .object({
    appmap: AppMapRuntimeVerificationSchema.optional(),
  })
  .passthrough();
export type RuntimeVerificationConfig = z.infer<
  typeof RuntimeVerificationConfigSchema
>;

export const CompanionIdSchema = z.enum([
  "appmap",
  "d2",
  "serena",
  "excalidraw",
  "codescene",
]);
export type CompanionId = z.infer<typeof CompanionIdSchema>;

export const CompanionKindSchema = z.enum(["skill", "cli", "mcp"]);
export type CompanionKind = z.infer<typeof CompanionKindSchema>;

const SafeCompanionTextSchema = z
  .string()
  .min(1)
  .max(240)
  .refine((v) => !/[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(v), {
    message: "Companion command/arg must not contain control characters.",
  });

const SafeCompanionCommandSchema = SafeCompanionTextSchema.refine(
  (v) => v.trim().length > 0,
  {
    message: "Companion command must not be blank or whitespace-only.",
  },
);

export const CompanionToggleSchema = z
  .object({
    enabled: z.boolean().default(false),
    command: SafeCompanionCommandSchema.optional(),
    args: z.array(SafeCompanionTextSchema).max(24).optional(),
  })
  .passthrough();
export type CompanionToggle = z.infer<typeof CompanionToggleSchema>;

export const ArchitectureCompanionsSchema = z
  .object({
    appmap: CompanionToggleSchema.optional(),
    d2: CompanionToggleSchema.optional(),
    serena: CompanionToggleSchema.optional(),
    excalidraw: CompanionToggleSchema.optional(),
    codescene: CompanionToggleSchema.optional(),
  })
  .passthrough();
export type ArchitectureCompanions = z.infer<
  typeof ArchitectureCompanionsSchema
>;

export const ArchitectureGlossarySchema = z
  .object({
    enabled: z.boolean().default(false),
    path: SafeRelativePosixPathSchema.default("docs/GLOSSARY.md"),
    maxBytes: z.number().int().min(512).max(32768).default(4096),
  })
  .passthrough();
export type ArchitectureGlossary = z.infer<typeof ArchitectureGlossarySchema>;

export const ArchitectureProfileSchema = z
  .object({
    preset: ArchitecturePresetIdSchema.default("modular-monolith"),
    summary: z.string().max(500).optional(),
    decompositionStrategy:
      DecompositionStrategySchema.default("domain-capability"),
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
    companions: ArchitectureCompanionsSchema.optional(),
    glossary: ArchitectureGlossarySchema.optional(),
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

/**
 * Resolves the effective call-rule mode for (fromLayerId -> toLayerId) using strict precedence:
 * 1. Exact rule { from: fromLayerId, to: toLayerId }
 * 2. Source wildcard { from: fromLayerId, to: "*" }
 * 3. Target wildcard { from: "*", to: toLayerId }
 * 4. Global wildcard { from: "*", to: "*" }
 * 5. Fallback to arch.defaultCallPolicy ("forbidden" when closedLayers !== false, else "allowed").
 */
export function resolveCallRuleMode(
  arch: Pick<ArchitectureProfile, "callRules" | "defaultCallPolicy"> &
    Partial<Pick<ArchitectureProfile, "closedLayers">>,
  fromLayerId: string,
  toLayerId: string,
): CallRuleMode {
  let sourceWildcard: CallRuleMode | undefined;
  let targetWildcard: CallRuleMode | undefined;
  let globalWildcard: CallRuleMode | undefined;

  for (const rule of arch.callRules) {
    if (rule.from === fromLayerId && rule.to === toLayerId) {
      return rule.mode;
    }
    if (rule.from === fromLayerId && rule.to === "*") {
      sourceWildcard ??= rule.mode;
    } else if (rule.from === "*" && rule.to === toLayerId) {
      targetWildcard ??= rule.mode;
    } else if (rule.from === "*" && rule.to === "*") {
      globalWildcard ??= rule.mode;
    }
  }

  if (sourceWildcard) return sourceWildcard;
  if (targetWildcard) return targetWildcard;
  if (globalWildcard) return globalWildcard;
  return (
    arch.defaultCallPolicy ??
    (arch.closedLayers === false ? "allowed" : "forbidden")
  );
}

/**
 * Validates that every consecutive hop in each declared coreUseCase chain resolves
 * to a non-forbidden call mode under the profile's callRules & defaultCallPolicy.
 */
export function validateCoreUseCaseCallChains(
  arch: Pick<
    ArchitectureProfile,
    "coreUseCases" | "callRules" | "defaultCallPolicy"
  > &
    Partial<Pick<ArchitectureProfile, "closedLayers">>,
): string[] {
  const issues: string[] = [];
  for (const uc of arch.coreUseCases) {
    for (let i = 0; i < uc.chain.length - 1; i += 1) {
      const from = uc.chain[i];
      const to = uc.chain[i + 1];
      if (!from || !to) continue;
      const mode = resolveCallRuleMode(arch, from, to);
      if (mode === "forbidden") {
        issues.push(
          `Core use case "${uc.id}" hop "${from} -> ${to}" resolves to forbidden.`,
        );
      }
    }
  }
  return issues;
}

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
export type CeremonyTierRule = z.infer<typeof CeremonyTierRuleSchema>;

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
    reportMode: z
      .enum(["ephemeral-html", "markdown"])
      .default("ephemeral-html"),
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
    discoveredStandards: z
      .array(z.string().min(1).max(120))
      .max(24)
      .default([]),
    specDirectory: SafeRelativePosixPathSchema.default("docs/specs"),
  })
  .passthrough();
export type StandardsDiscoveryConfig = z.infer<
  typeof StandardsDiscoveryConfigSchema
>;

export const ProcessProjectDesignSchema = z
  .object({
    enabled: z.boolean().default(false),
    showCriticalPath: z.boolean().default(true),
    earnedValue: z.boolean().default(true),
    bottleneckThreshold: z.number().int().min(2).max(20).default(3),
  })
  .passthrough();
export type ProcessProjectDesign = z.infer<typeof ProcessProjectDesignSchema>;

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
    projectDesign: ProcessProjectDesignSchema.optional(),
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
