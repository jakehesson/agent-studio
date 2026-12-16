import {
  type ArchitectureCompanions,
  type ArchitectureLayer,
  type ArchitecturePresetId,
  type ArchitectureProfile,
  ArchitectureProfileSchema,
  type CeremonyPolicy,
  type CeremonyTierRule,
  type CompanionId,
  type CompanionKind,
  type ProcessPresetId,
  type ProcessProfile,
  ProcessProfileSchema,
  ProcessProjectDesignSchema,
  type RigorTier,
} from "./methodology.js";

export interface ArchitecturePresetDefinition {
  id: ArchitecturePresetId;
  label: string;
  description: string;
  profile: ArchitectureProfile;
}

export interface ProcessPresetDefinition {
  id: ProcessPresetId;
  label: string;
  description: string;
  profile: ProcessProfile;
}

export interface PresetApplyOptions {
  confirmOverwrite?: boolean;
  resetAll?: boolean;
}

export type ArchitecturePresetApplyResult =
  | {
      ok: true;
      profile: ArchitectureProfile;
      warnings: string[];
    }
  | {
      ok: false;
      errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED";
      conflicts: string[];
    };

export type ProcessPresetApplyResult =
  | {
      ok: true;
      profile: ProcessProfile;
      warnings: string[];
    }
  | {
      ok: false;
      errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED";
      conflicts: string[];
    };

export const DEFAULT_CEREMONY_TIERS: Record<RigorTier, CeremonyTierRule> = {
  trivial: {
    requireSpec: false,
    requireCodeReview: false,
    requireAdr: false,
    requireQaGate: true,
  },
  standard: {
    requireSpec: true,
    requireCodeReview: true,
    requireAdr: false,
    requireQaGate: true,
  },
  architectural: {
    requireSpec: true,
    requireCodeReview: true,
    requireAdr: true,
    requireQaGate: true,
  },
};

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(",")}}`;
}

const IDESIGN_PRESET: ArchitecturePresetDefinition = {
  id: "idesign",
  label: "IDesign Method (Pruned)",
  description:
    "Volatility-based decomposition with closed layers (clients -> managers -> engines -> resource-access -> resources + cross-cutting utilities), async manager-to-manager boundaries, and mandatory unit/integration tests.",
  profile: {
    preset: "idesign",
    summary:
      "Pruned IDesign Method: encapsulate axes of volatility in closed layers with composable call chains and mandatory automated tests.",
    decompositionStrategy: "volatility-based",
    closedLayers: true,
    callChainValidation: true,
    defaultCallPolicy: "forbidden",
    layers: [
      {
        id: "clients",
        label: "Clients",
        role: "entry",
        rank: 0,
        isCrossCutting: false,
        pathPatterns: ["src/clients/**", "src/api/**", "src/ui/**"],
        description:
          "Entry points (UI, HTTP/CLI controllers) initiating use cases through Managers.",
      },
      {
        id: "managers",
        label: "Managers",
        role: "orchestration",
        rank: 1,
        isCrossCutting: false,
        pathPatterns: ["src/managers/**"],
        description:
          "Use-case orchestration and workflow coordination; delegates volatile rules to Engines.",
      },
      {
        id: "engines",
        label: "Engines",
        role: "domain",
        rank: 2,
        isCrossCutting: false,
        pathPatterns: ["src/engines/**"],
        description:
          "Encapsulated business-rule and transformation volatilities behind stable contracts.",
      },
      {
        id: "resource-access",
        label: "Resource Access",
        role: "adapter",
        rank: 3,
        isCrossCutting: false,
        pathPatterns: ["src/resource-access/**", "src/repositories/**"],
        description:
          "Encapsulates storage and external integration volatility behind domain-oriented contracts.",
      },
      {
        id: "resources",
        label: "Resources",
        role: "infrastructure",
        rank: 4,
        isCrossCutting: false,
        pathPatterns: ["src/resources/**", "src/infra/**"],
        description:
          "Physical databases, message queues, external APIs, and filesystem/OS resources.",
      },
      {
        id: "utilities",
        label: "Utilities",
        role: "crosscutting",
        rank: 99,
        isCrossCutting: true,
        pathPatterns: ["src/utilities/**", "src/shared/**"],
        description:
          "Vertical cross-cutting infrastructure (logging, security, diagnostics); callable by any layer, calls none.",
      },
    ],
    callRules: [
      {
        from: "clients",
        to: "managers",
        mode: "allowed",
        note: "Entry points invoke Manager use-case boundaries.",
      },
      {
        from: "managers",
        to: "managers",
        mode: "async",
        note: "Manager-to-Manager interaction must be asynchronous/queued.",
      },
      {
        from: "managers",
        to: "engines",
        mode: "allowed",
        note: "Managers orchestrate Engines for volatile business logic.",
      },
      {
        from: "managers",
        to: "resource-access",
        mode: "allowed",
        note: "Managers may invoke Resource Access directly for simple orchestration.",
      },
      {
        from: "engines",
        to: "resource-access",
        mode: "allowed",
        note: "Engines may access data/external adapters through Resource Access.",
      },
      {
        from: "resource-access",
        to: "resources",
        mode: "allowed",
        note: "Resource Access encapsulates physical Resources.",
      },
      {
        from: "*",
        to: "utilities",
        mode: "allowed",
        note: "All layers may depend on vertical cross-cutting Utilities.",
      },
      {
        from: "utilities",
        to: "clients",
        mode: "forbidden",
        note: "Utilities must never call back into Clients.",
      },
      {
        from: "utilities",
        to: "managers",
        mode: "forbidden",
        note: "Utilities must never call back into Managers.",
      },
      {
        from: "utilities",
        to: "engines",
        mode: "forbidden",
        note: "Utilities must never call back into Engines.",
      },
      {
        from: "utilities",
        to: "resource-access",
        mode: "forbidden",
        note: "Utilities must never call back into Resource Access.",
      },
      {
        from: "utilities",
        to: "resources",
        mode: "forbidden",
        note: "Utilities must never couple directly to Resources.",
      },
      {
        from: "resource-access",
        to: "managers",
        mode: "events",
        note: "Upward notifications from Resource Access use events/callbacks only.",
      },
      {
        from: "engines",
        to: "managers",
        mode: "events",
        note: "Upward notifications from Engines use events/callbacks only.",
      },
      {
        from: "managers",
        to: "clients",
        mode: "events",
        note: "Managers push updates to Clients via events/streams only.",
      },
    ],
    volatilityAxes: [],
    coreUseCases: [
      {
        id: "primary-use-case",
        name: "Primary Closed-Layer Use Case",
        chain: ["clients", "managers", "engines", "resource-access", "resources"],
      },
    ],
    invariants: [
      {
        id: "idesign-closed-layers",
        severity: "P0",
        rule: "Enforce closed-layer boundaries (clients -> managers -> engines -> resource-access -> resources); never skip downward to resources or allow synchronous manager-to-manager calls.",
        enforcedBy: "code-review",
      },
      {
        id: "idesign-tests-mandatory",
        severity: "P0",
        rule: "Unit tests, integration tests, and QA gate verification are mandatory across all layers (explicitly rejecting Löwy's anti-unit-test stance).",
        enforcedBy: "qa-gate",
      },
      {
        id: "idesign-volatility-no-paralysis",
        severity: "P1",
        rule: "Decompose around concrete axes of volatility rather than entity nouns, avoiding analysis paralysis on trivial changes.",
        enforcedBy: "code-review",
      },
      {
        id: "idesign-call-chain-composability",
        severity: "P1",
        rule: "Validate core use-case call chains remain composable, acyclic, and aligned with declared layer boundaries.",
        enforcedBy: "code-review",
      },
    ],
  },
};

const CLEAN_HEXAGONAL_PRESET: ArchitecturePresetDefinition = {
  id: "clean-hexagonal",
  label: "Clean / Hexagonal (Ports & Adapters)",
  description:
    "Ports & Adapters with inward Dependency Inversion: driving adapters call application, application orchestrates domain, and driven adapters implement domain ports.",
  profile: {
    preset: "clean-hexagonal",
    summary:
      "Clean / Hexagonal Ports & Adapters architecture protecting a framework-free domain core via inward Dependency Inversion.",
    decompositionStrategy: "domain-capability",
    closedLayers: true,
    callChainValidation: true,
    defaultCallPolicy: "forbidden",
    layers: [
      {
        id: "driving-adapters",
        label: "Driving Adapters",
        role: "entry",
        rank: 0,
        isCrossCutting: false,
        pathPatterns: ["src/adapters/in/**", "src/api/**", "src/cli/**"],
        description: "Primary/driving adapters (HTTP, CLI, UI, queue consumers).",
      },
      {
        id: "application",
        label: "Application",
        role: "orchestration",
        rank: 1,
        isCrossCutting: false,
        pathPatterns: ["src/application/**", "src/use-cases/**"],
        description: "Application services, use-case handlers, and port definitions.",
      },
      {
        id: "domain",
        label: "Domain",
        role: "domain",
        rank: 2,
        isCrossCutting: false,
        pathPatterns: ["src/domain/**"],
        description: "Pure domain entities, value objects, policies, and domain ports.",
      },
      {
        id: "driven-adapters",
        label: "Driven Adapters",
        role: "adapter",
        rank: 3,
        isCrossCutting: false,
        pathPatterns: ["src/adapters/out/**", "src/infra/**"],
        description:
          "Secondary/driven adapters implementing domain/application ports for DBs and external APIs.",
      },
      {
        id: "shared-kernel",
        label: "Shared Kernel",
        role: "crosscutting",
        rank: 99,
        isCrossCutting: true,
        pathPatterns: ["src/shared/**"],
        description: "Shared primitives and cross-cutting helpers.",
      },
    ],
    callRules: [
      {
        from: "driving-adapters",
        to: "application",
        mode: "allowed",
        note: "Driving adapters invoke application use cases.",
      },
      {
        from: "application",
        to: "domain",
        mode: "allowed",
        note: "Application layer orchestrates domain models and policies.",
      },
      {
        from: "driven-adapters",
        to: "domain",
        mode: "allowed",
        note: "Dependency Inversion: driven adapters depend inward on domain ports.",
      },
      {
        from: "driven-adapters",
        to: "application",
        mode: "events",
        note: "Driven adapters notify application via events/ports only.",
      },
      {
        from: "*",
        to: "shared-kernel",
        mode: "allowed",
        note: "All layers may import shared-kernel primitives.",
      },
      {
        from: "shared-kernel",
        to: "driving-adapters",
        mode: "forbidden",
      },
      {
        from: "shared-kernel",
        to: "application",
        mode: "forbidden",
      },
      {
        from: "shared-kernel",
        to: "domain",
        mode: "forbidden",
      },
      {
        from: "shared-kernel",
        to: "driven-adapters",
        mode: "forbidden",
      },
    ],
    volatilityAxes: [],
    coreUseCases: [
      {
        id: "port-adapter-flow",
        name: "Driving Adapter -> Application -> Domain",
        chain: ["driving-adapters", "application", "domain"],
      },
    ],
    invariants: [
      {
        id: "hexagonal-domain-purity",
        severity: "P0",
        rule: "Domain layer must remain free of framework, transport, and persistence adapter imports.",
        enforcedBy: "code-review",
      },
      {
        id: "hexagonal-dependency-inversion",
        severity: "P0",
        rule: "Driven adapters implement inward ports; application and domain never import concrete driven adapters.",
        enforcedBy: "code-review",
      },
    ],
  },
};

const MODULAR_MONOLITH_PRESET: ArchitecturePresetDefinition = {
  id: "modular-monolith",
  label: "Modular Monolith",
  description:
    "Domain-capability modules isolated behind public facades and async cross-module events, sharing a side-effect-free shared kernel.",
  profile: {
    preset: "modular-monolith",
    summary:
      "Modular Monolith: entrypoints invoke domain modules through public boundaries; cross-module coupling stays async or facade-scoped.",
    decompositionStrategy: "domain-capability",
    closedLayers: true,
    callChainValidation: false,
    defaultCallPolicy: "forbidden",
    layers: [
      {
        id: "entrypoints",
        label: "Entrypoints",
        role: "entry",
        rank: 0,
        isCrossCutting: false,
        pathPatterns: ["src/cli/**", "src/server/**", "src/api/**"],
        description: "CLI commands, HTTP/MCP handlers, and UI entrypoints.",
      },
      {
        id: "modules",
        label: "Modules",
        role: "domain",
        rank: 1,
        isCrossCutting: false,
        pathPatterns: ["src/modules/**"],
        description: "Cohesive domain capability modules with explicit public facades.",
      },
      {
        id: "infrastructure",
        label: "Infrastructure",
        role: "infrastructure",
        rank: 2,
        isCrossCutting: false,
        pathPatterns: ["src/infra/**", "src/storage/**"],
        description: "Persistence, locks, messaging, and host adapters.",
      },
      {
        id: "shared-kernel",
        label: "Shared Kernel",
        role: "crosscutting",
        rank: 99,
        isCrossCutting: true,
        pathPatterns: ["src/schema/**", "src/shared/**"],
        description: "Side-effect-free schemas, types, and shared contracts.",
      },
    ],
    callRules: [
      {
        from: "entrypoints",
        to: "modules",
        mode: "allowed",
        note: "Entrypoints invoke module public APIs.",
      },
      {
        from: "modules",
        to: "modules",
        mode: "async",
        note: "Cross-module calls use async events or explicit public facades only.",
      },
      {
        from: "modules",
        to: "infrastructure",
        mode: "allowed",
        note: "Modules persist and integrate via infrastructure adapters.",
      },
      {
        from: "*",
        to: "shared-kernel",
        mode: "allowed",
        note: "All layers may import shared-kernel contracts.",
      },
      {
        from: "shared-kernel",
        to: "entrypoints",
        mode: "forbidden",
      },
      {
        from: "shared-kernel",
        to: "modules",
        mode: "forbidden",
      },
      {
        from: "shared-kernel",
        to: "infrastructure",
        mode: "forbidden",
      },
    ],
    volatilityAxes: [],
    coreUseCases: [
      {
        id: "module-use-case",
        name: "Entrypoint -> Module -> Infrastructure",
        chain: ["entrypoints", "modules", "infrastructure"],
      },
    ],
    invariants: [
      {
        id: "modular-public-facade",
        severity: "P0",
        rule: "Cross-module interaction uses public module facades or async events; never import another module's internal files.",
        enforcedBy: "code-review",
      },
      {
        id: "shared-kernel-side-effect-free",
        severity: "P0",
        rule: "Shared kernel schemas and contracts remain strictly free of CLI, HTTP server, or filesystem side effects.",
        enforcedBy: "code-review",
      },
    ],
  },
};

const LAYERED_PRESET: ArchitecturePresetDefinition = {
  id: "layered",
  label: "Classic N-Tier Layered",
  description:
    "Technical N-tier architecture: presentation -> application -> domain -> data-access with cross-cutting utilities.",
  profile: {
    preset: "layered",
    summary:
      "Classic N-Tier Layered architecture with strict downward dependency flow from presentation through data-access.",
    decompositionStrategy: "technical-layer",
    closedLayers: true,
    callChainValidation: false,
    defaultCallPolicy: "forbidden",
    layers: [
      {
        id: "presentation",
        label: "Presentation",
        role: "entry",
        rank: 0,
        isCrossCutting: false,
        pathPatterns: ["src/ui/**", "src/controllers/**", "src/routes/**"],
        description: "UI views, controllers, and transport routes.",
      },
      {
        id: "application",
        label: "Application",
        role: "orchestration",
        rank: 1,
        isCrossCutting: false,
        pathPatterns: ["src/services/**", "src/application/**"],
        description: "Application services and transaction boundaries.",
      },
      {
        id: "domain",
        label: "Domain",
        role: "domain",
        rank: 2,
        isCrossCutting: false,
        pathPatterns: ["src/domain/**", "src/models/**"],
        description: "Business entities, rules, and domain models.",
      },
      {
        id: "data-access",
        label: "Data Access",
        role: "adapter",
        rank: 3,
        isCrossCutting: false,
        pathPatterns: ["src/data/**", "src/repositories/**"],
        description: "Repositories, DAOs, and external data clients.",
      },
      {
        id: "utilities",
        label: "Utilities",
        role: "crosscutting",
        rank: 99,
        isCrossCutting: true,
        pathPatterns: ["src/utils/**", "src/shared/**"],
        description: "Cross-cutting utility helpers and common types.",
      },
    ],
    callRules: [
      {
        from: "presentation",
        to: "application",
        mode: "allowed",
      },
      {
        from: "application",
        to: "domain",
        mode: "allowed",
      },
      {
        from: "application",
        to: "data-access",
        mode: "allowed",
      },
      {
        from: "domain",
        to: "data-access",
        mode: "allowed",
      },
      {
        from: "*",
        to: "utilities",
        mode: "allowed",
      },
      {
        from: "utilities",
        to: "presentation",
        mode: "forbidden",
      },
      {
        from: "utilities",
        to: "application",
        mode: "forbidden",
      },
      {
        from: "utilities",
        to: "domain",
        mode: "forbidden",
      },
      {
        from: "utilities",
        to: "data-access",
        mode: "forbidden",
      },
    ],
    volatilityAxes: [],
    coreUseCases: [
      {
        id: "layered-request-flow",
        name: "Presentation -> Application -> Domain -> Data Access",
        chain: ["presentation", "application", "domain", "data-access"],
      },
    ],
    invariants: [
      {
        id: "layered-top-down",
        severity: "P0",
        rule: "Dependencies flow strictly top-down (presentation -> application -> domain -> data-access); lower layers never import upper layers.",
        enforcedBy: "code-review",
      },
    ],
  },
};

const VERTICAL_SLICE_PRESET: ArchitecturePresetDefinition = {
  id: "vertical-slice",
  label: "Vertical Slice Architecture",
  description:
    "Feature-oriented vertical slices owning end-to-end delivery over shared domain primitives and infrastructure, avoiding cross-slice coupling.",
  profile: {
    preset: "vertical-slice",
    summary:
      "Vertical Slice Architecture organizing code by feature slices with minimal cross-slice coupling.",
    decompositionStrategy: "feature-slice",
    closedLayers: false,
    callChainValidation: true,
    defaultCallPolicy: "forbidden",
    layers: [
      {
        id: "slices",
        label: "Feature Slices",
        role: "entry",
        rank: 0,
        isCrossCutting: false,
        pathPatterns: ["src/features/**", "src/slices/**"],
        description: "End-to-end feature slices (handler, validation, query/command).",
      },
      {
        id: "shared-domain",
        label: "Shared Domain",
        role: "domain",
        rank: 1,
        isCrossCutting: false,
        pathPatterns: ["src/domain/**"],
        description: "Shared domain invariants and core aggregates.",
      },
      {
        id: "infrastructure",
        label: "Infrastructure",
        role: "infrastructure",
        rank: 2,
        isCrossCutting: false,
        pathPatterns: ["src/infra/**"],
        description: "Database connections, queues, and external client adapters.",
      },
      {
        id: "cross-cutting",
        label: "Cross-Cutting",
        role: "crosscutting",
        rank: 99,
        isCrossCutting: true,
        pathPatterns: ["src/shared/**"],
        description: "Cross-cutting logging, auth, and telemetry helpers.",
      },
    ],
    callRules: [
      {
        from: "slices",
        to: "shared-domain",
        mode: "allowed",
      },
      {
        from: "slices",
        to: "infrastructure",
        mode: "allowed",
      },
      {
        from: "slices",
        to: "slices",
        mode: "async",
        note: "Avoid direct cross-slice coupling; coordinate via async events or shared abstractions.",
      },
      {
        from: "shared-domain",
        to: "infrastructure",
        mode: "events",
      },
      {
        from: "*",
        to: "cross-cutting",
        mode: "allowed",
      },
      {
        from: "cross-cutting",
        to: "slices",
        mode: "forbidden",
      },
      {
        from: "cross-cutting",
        to: "shared-domain",
        mode: "forbidden",
      },
      {
        from: "cross-cutting",
        to: "infrastructure",
        mode: "forbidden",
      },
    ],
    volatilityAxes: [],
    coreUseCases: [
      {
        id: "slice-execution",
        name: "Feature Slice -> Shared Domain",
        chain: ["slices", "shared-domain"],
      },
    ],
    invariants: [
      {
        id: "vertical-slice-isolation",
        severity: "P0",
        rule: "Feature slices remain self-contained and never import internals of sibling slices directly.",
        enforcedBy: "code-review",
      },
    ],
  },
};

const CUSTOM_ARCHITECTURE_PRESET: ArchitecturePresetDefinition = {
  id: "custom",
  label: "Custom Architecture",
  description:
    "User-defined architecture layers, call rules, volatility axes, and invariants with open default call policy.",
  profile: {
    preset: "custom",
    summary: "Custom project-specific architecture profile.",
    decompositionStrategy: "custom",
    closedLayers: false,
    callChainValidation: false,
    defaultCallPolicy: "allowed",
    layers: [],
    callRules: [],
    volatilityAxes: [],
    coreUseCases: [],
    invariants: [],
  },
};

export const ARCHITECTURE_PRESETS: readonly ArchitecturePresetDefinition[] = [
  IDESIGN_PRESET,
  CLEAN_HEXAGONAL_PRESET,
  MODULAR_MONOLITH_PRESET,
  LAYERED_PRESET,
  VERTICAL_SLICE_PRESET,
  CUSTOM_ARCHITECTURE_PRESET,
];

export const ARCHITECTURE_PRESET_CATALOG: Record<
  ArchitecturePresetId,
  ArchitecturePresetDefinition
> = {
  idesign: IDESIGN_PRESET,
  "clean-hexagonal": CLEAN_HEXAGONAL_PRESET,
  "modular-monolith": MODULAR_MONOLITH_PRESET,
  layered: LAYERED_PRESET,
  "vertical-slice": VERTICAL_SLICE_PRESET,
  custom: CUSTOM_ARCHITECTURE_PRESET,
};

export function getArchitecturePreset(
  presetId: ArchitecturePresetId,
): ArchitecturePresetDefinition {
  return cloneJson(ARCHITECTURE_PRESET_CATALOG[presetId]);
}

export function listArchitecturePresets(): ArchitecturePresetDefinition[] {
  return ARCHITECTURE_PRESETS.map((preset) => cloneJson(preset));
}

const IDESIGN_PROCESS_PRESET: ProcessPresetDefinition = {
  id: "idesign-project-design",
  label: "IDesign Project Design",
  description:
    "Volatility analysis, closed-layer call-chain validation, vertical-slice implementation, integration review, and release close with volatility audit enabled.",
  profile: {
    preset: "idesign-project-design",
    summary:
      "IDesign Project Design workflow pairing volatility decomposition and call-chain validation with vertical-slice delivery.",
    phases: [
      {
        id: "volatility-analysis",
        name: "Volatility Analysis",
        boardStage: "ready",
        ownerRoles: ["architect", "orchestrator"],
        requiredArtifacts: ["volatility-axes"],
        exitCriteria: [
          "Axes of change identified and mapped to architecture layers",
        ],
        advisoryOnly: true,
      },
      {
        id: "call-chain-validation",
        name: "Call-Chain Validation",
        boardStage: "design",
        ownerRoles: ["architect", "ux-designer"],
        requiredArtifacts: ["tech-spec", "adr"],
        exitCriteria: [
          "Core use-case call chains obey declared closed-layer rules",
        ],
        advisoryOnly: true,
      },
      {
        id: "vertical-slice-build",
        name: "Vertical Slice Build",
        boardStage: "dev",
        ownerRoles: ["backend-engineer", "frontend-engineer"],
        requiredArtifacts: ["unit-tests"],
        exitCriteria: [
          "Vertical slice implemented with mandatory unit and integration tests",
        ],
        advisoryOnly: true,
      },
      {
        id: "integration-review",
        name: "Integration Review",
        boardStage: "test",
        ownerRoles: ["code-reviewer", "qa-validator"],
        requiredArtifacts: ["code-review", "testrun"],
        exitCriteria: [
          "Layer boundaries, fitness checks, and formal QA gate passed",
        ],
        advisoryOnly: true,
      },
      {
        id: "release-close",
        name: "Release & Close",
        boardStage: "done",
        ownerRoles: ["orchestrator", "release-engineer"],
        requiredArtifacts: [],
        exitCriteria: ["Board item closed with verified testrun evidence"],
        advisoryOnly: true,
      },
    ],
    ceremonyPolicy: {
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
      tiers: cloneJson(DEFAULT_CEREMONY_TIERS),
    },
    adr: {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    },
    volatilityAudit: {
      enabled: true,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    },
    standardsDiscovery: {
      mode: "curated-brownfield",
      discoveredStandards: [],
      specDirectory: "docs/specs",
    },
    projectDesign: {
      enabled: true,
      showCriticalPath: true,
      earnedValue: true,
      bottleneckThreshold: 3,
    },
  },
};

const AGILE_SCRUM_PRESET: ProcessPresetDefinition = {
  id: "agile-scrum",
  label: "Agile Scrum",
  description:
    "Sprint triage, design spec, sprint development, review & QA gate, and sprint done mapped onto the 5-stage Agile board.",
  profile: {
    preset: "agile-scrum",
    summary:
      "Agile Scrum delivery workflow with tiered ceremony rigor, ADR governance, and mandatory QA gate.",
    phases: [
      {
        id: "sprint-triage",
        name: "Sprint Triage",
        boardStage: "ready",
        ownerRoles: ["orchestrator"],
        requiredArtifacts: ["acceptance-criteria"],
        exitCriteria: ["Item scoped with clear AC and dependencies"],
        advisoryOnly: true,
      },
      {
        id: "design-spec",
        name: "Design & Spec",
        boardStage: "design",
        ownerRoles: ["architect", "ux-designer"],
        requiredArtifacts: ["tech-spec"],
        exitCriteria: [
          "Architecture and UX contracts reviewed per rigor tier",
        ],
        advisoryOnly: true,
      },
      {
        id: "sprint-dev",
        name: "Sprint Development",
        boardStage: "dev",
        ownerRoles: ["backend-engineer", "frontend-engineer"],
        requiredArtifacts: ["unit-tests"],
        exitCriteria: ["Implementation and focused unit tests pass"],
        advisoryOnly: true,
      },
      {
        id: "review-qa",
        name: "Review & QA",
        boardStage: "test",
        ownerRoles: ["code-reviewer", "qa-validator"],
        requiredArtifacts: ["code-review", "testrun"],
        exitCriteria: ["Code review and formal QA testrun pass"],
        advisoryOnly: true,
      },
      {
        id: "sprint-done",
        name: "Sprint Done",
        boardStage: "done",
        ownerRoles: ["orchestrator"],
        requiredArtifacts: [],
        exitCriteria: ["QA gate satisfied and item marked done"],
        advisoryOnly: true,
      },
    ],
    ceremonyPolicy: {
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
      tiers: cloneJson(DEFAULT_CEREMONY_TIERS),
    },
    adr: {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    },
    volatilityAudit: {
      enabled: false,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    },
    standardsDiscovery: {
      mode: "curated-brownfield",
      discoveredStandards: [],
      specDirectory: "docs/specs",
    },
    projectDesign: {
      enabled: false,
      showCriticalPath: true,
      earnedValue: true,
      bottleneckThreshold: 3,
    },
  },
};

const SHAPE_UP_PRESET: ProcessPresetDefinition = {
  id: "shape-up",
  label: "Shape Up",
  description:
    "Appetite shaping, breadboard specification, fixed-time vertical build, cooldown & QA, and ship.",
  profile: {
    preset: "shape-up",
    summary:
      "Shape Up delivery workflow emphasizing fixed appetite shaping, breadboarding, and integrated vertical builds.",
    phases: [
      {
        id: "shaping-appetite",
        name: "Shaping & Appetite",
        boardStage: "ready",
        ownerRoles: ["orchestrator", "architect"],
        requiredArtifacts: ["pitch"],
        exitCriteria: ["Fixed appetite and de-risked boundaries defined"],
        advisoryOnly: true,
      },
      {
        id: "breadboard-spec",
        name: "Breadboard & Spec",
        boardStage: "design",
        ownerRoles: ["ux-designer", "architect"],
        requiredArtifacts: ["breadboard"],
        exitCriteria: ["Breadboard flows and data contracts settled"],
        advisoryOnly: true,
      },
      {
        id: "fixed-time-build",
        name: "Fixed-Time Build",
        boardStage: "dev",
        ownerRoles: ["backend-engineer", "frontend-engineer"],
        requiredArtifacts: ["vertical-slice"],
        exitCriteria: ["Integrated vertical slices delivered within appetite"],
        advisoryOnly: true,
      },
      {
        id: "cooldown-qa",
        name: "Cooldown & QA",
        boardStage: "test",
        ownerRoles: ["code-reviewer", "qa-validator"],
        requiredArtifacts: ["testrun"],
        exitCriteria: ["Bug bash, review, and QA gate complete"],
        advisoryOnly: true,
      },
      {
        id: "ship",
        name: "Ship",
        boardStage: "done",
        ownerRoles: ["orchestrator", "release-engineer"],
        requiredArtifacts: [],
        exitCriteria: ["Scope shipped cleanly"],
        advisoryOnly: true,
      },
    ],
    ceremonyPolicy: {
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
      tiers: cloneJson(DEFAULT_CEREMONY_TIERS),
    },
    adr: {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    },
    volatilityAudit: {
      enabled: false,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    },
    standardsDiscovery: {
      mode: "curated-brownfield",
      discoveredStandards: [],
      specDirectory: "docs/specs",
    },
    projectDesign: {
      enabled: false,
      showCriticalPath: true,
      earnedValue: true,
      bottleneckThreshold: 3,
    },
  },
};

const SPEC_LITE_PRESET: ProcessPresetDefinition = {
  id: "spec-lite",
  label: "Spec-Lite (OpenSpec-inspired)",
  description:
    "Lightweight proposal, intent-level spec design, task execution, reverse consistency verification against specs, and archive.",
  profile: {
    preset: "spec-lite",
    summary:
      "Spec-Lite workflow centered on intent-level contract specs and reverse consistency verification.",
    phases: [
      {
        id: "proposal",
        name: "Proposal",
        boardStage: "ready",
        ownerRoles: ["orchestrator"],
        requiredArtifacts: ["proposal"],
        exitCriteria: ["Intent and delta scope framed"],
        advisoryOnly: true,
      },
      {
        id: "spec-design",
        name: "Spec & Design",
        boardStage: "design",
        ownerRoles: ["architect"],
        requiredArtifacts: ["intent-spec"],
        exitCriteria: ["Intent-level contract spec approved"],
        advisoryOnly: true,
      },
      {
        id: "task-execution",
        name: "Task Execution",
        boardStage: "dev",
        ownerRoles: ["backend-engineer", "frontend-engineer"],
        requiredArtifacts: ["unit-tests"],
        exitCriteria: ["Tasks implemented with unit test coverage"],
        advisoryOnly: true,
      },
      {
        id: "reverse-verify",
        name: "Reverse Consistency Verify",
        boardStage: "test",
        ownerRoles: ["code-reviewer", "qa-validator"],
        requiredArtifacts: ["reverse-consistency-check", "testrun"],
        exitCriteria: ["Diff matches spec contracts and passes QA gate"],
        advisoryOnly: true,
      },
      {
        id: "archive-done",
        name: "Archive & Done",
        boardStage: "done",
        ownerRoles: ["orchestrator"],
        requiredArtifacts: [],
        exitCriteria: ["Spec delta archived and item closed"],
        advisoryOnly: true,
      },
    ],
    ceremonyPolicy: {
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
      tiers: cloneJson(DEFAULT_CEREMONY_TIERS),
    },
    adr: {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    },
    volatilityAudit: {
      enabled: false,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    },
    standardsDiscovery: {
      mode: "curated-brownfield",
      discoveredStandards: [],
      specDirectory: "docs/specs",
    },
    projectDesign: {
      enabled: false,
      showCriticalPath: true,
      earnedValue: true,
      bottleneckThreshold: 3,
    },
  },
};

const CUSTOM_PROCESS_PRESET: ProcessPresetDefinition = {
  id: "custom",
  label: "Custom Process",
  description:
    "Full custom phase, ceremony rigor, ADR, and standards configuration.",
  profile: {
    preset: "custom",
    summary: "Custom project-specific development process profile.",
    phases: [],
    ceremonyPolicy: {
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
      tiers: cloneJson(DEFAULT_CEREMONY_TIERS),
    },
    adr: {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    },
    volatilityAudit: {
      enabled: false,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    },
    standardsDiscovery: {
      mode: "curated-brownfield",
      discoveredStandards: [],
      specDirectory: "docs/specs",
    },
    projectDesign: {
      enabled: false,
      showCriticalPath: true,
      earnedValue: true,
      bottleneckThreshold: 3,
    },
  },
};

export const PROCESS_PRESETS: readonly ProcessPresetDefinition[] = [
  IDESIGN_PROCESS_PRESET,
  AGILE_SCRUM_PRESET,
  SHAPE_UP_PRESET,
  SPEC_LITE_PRESET,
  CUSTOM_PROCESS_PRESET,
];

export const PROCESS_PRESET_CATALOG: Record<
  ProcessPresetId,
  ProcessPresetDefinition
> = {
  "idesign-project-design": IDESIGN_PROCESS_PRESET,
  "agile-scrum": AGILE_SCRUM_PRESET,
  "shape-up": SHAPE_UP_PRESET,
  "spec-lite": SPEC_LITE_PRESET,
  custom: CUSTOM_PROCESS_PRESET,
};

export function getProcessPreset(
  presetId: ProcessPresetId,
): ProcessPresetDefinition {
  return cloneJson(PROCESS_PRESET_CATALOG[presetId]);
}

export function listProcessPresets(): ProcessPresetDefinition[] {
  return PROCESS_PRESETS.map((preset) => cloneJson(preset));
}

export function resolveCeremonyTierRule(
  ceremonyPolicy?: CeremonyPolicy | null,
  tier?: RigorTier,
): CeremonyTierRule {
  const effectiveTier = tier ?? ceremonyPolicy?.defaultTier ?? "standard";
  const override = ceremonyPolicy?.tiers?.[effectiveTier];
  if (override) {
    return cloneJson(override);
  }
  return cloneJson(DEFAULT_CEREMONY_TIERS[effectiveTier]);
}

function normalizeArchitectureForDiff(
  profile: ArchitectureProfile,
): ArchitectureProfile {
  const parsed = ArchitectureProfileSchema.safeParse(profile);
  return parsed.success ? parsed.data : profile;
}

function normalizeProcessForDiff(profile: ProcessProfile): ProcessProfile {
  const parsed = ProcessProfileSchema.safeParse(profile);
  return parsed.success ? parsed.data : profile;
}

/**
 * Compares current structural architecture fields (layers, callRules, volatilityAxes,
 * coreUseCases) against the baseline preset catalog entry for `current.preset`.
 * Returns human-readable conflict keys when custom structural edits exist.
 */
export function detectArchitecturePresetConflicts(
  current?: ArchitectureProfile | null,
): string[] {
  if (!current) return [];
  const normalized = normalizeArchitectureForDiff(current);
  const baseline = getArchitecturePreset(normalized.preset).profile;
  const conflicts: string[] = [];

  if (canonicalJson(normalized.layers) !== canonicalJson(baseline.layers)) {
    conflicts.push(
      `layers differ from preset "${normalized.preset}"`,
    );
  }
  if (
    canonicalJson(normalized.callRules) !== canonicalJson(baseline.callRules)
  ) {
    conflicts.push(
      `callRules differ from preset "${normalized.preset}"`,
    );
  }
  if (
    canonicalJson(normalized.volatilityAxes) !==
    canonicalJson(baseline.volatilityAxes)
  ) {
    conflicts.push(
      `volatilityAxes differ from preset "${normalized.preset}"`,
    );
  }
  if (
    canonicalJson(normalized.coreUseCases) !==
    canonicalJson(baseline.coreUseCases)
  ) {
    conflicts.push(
      `coreUseCases differ from preset "${normalized.preset}"`,
    );
  }

  return conflicts;
}

/**
 * Compares current process phases against the baseline preset catalog entry
 * for `current.preset`. Returns conflict descriptions when custom phase edits exist.
 */
export function detectProcessPresetConflicts(
  current?: ProcessProfile | null,
): string[] {
  if (!current) return [];
  const normalized = normalizeProcessForDiff(current);
  const baseline = getProcessPreset(normalized.preset).profile;
  const conflicts: string[] = [];

  if (canonicalJson(normalized.phases) !== canonicalJson(baseline.phases)) {
    conflicts.push(`phases differ from preset "${normalized.preset}"`);
  }

  return conflicts;
}

/**
 * Applies an architecture preset onto an existing (or absent) ArchitectureProfile
 * according to Section 3.4 merge/override semantics.
 */
export function applyArchitecturePresetToManifest(
  current: ArchitectureProfile | null | undefined,
  presetId: ArchitecturePresetId,
  opts: PresetApplyOptions = {},
): ArchitecturePresetApplyResult {
  if (presetId === "custom") {
    if (current && opts.resetAll !== true) {
      const next = ArchitectureProfileSchema.parse({
        ...cloneJson(current),
        preset: "custom",
      });
      return { ok: true, profile: next, warnings: [] };
    }
    return {
      ok: true,
      profile: getArchitecturePreset("custom").profile,
      warnings: [],
    };
  }

  if (current) {
    const conflicts = detectArchitecturePresetConflicts(current);
    if (conflicts.length > 0 && opts.confirmOverwrite !== true) {
      return {
        ok: false,
        errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED",
        conflicts,
      };
    }
  }

  const target = getArchitecturePreset(presetId).profile;
  const warnings: string[] = [];

  if (current && opts.resetAll !== true) {
    const oldBaseline = getArchitecturePreset(current.preset).profile;
    const oldInvariantIds = new Set(oldBaseline.invariants.map((inv) => inv.id));
    const oldUseCaseIds = new Set(oldBaseline.coreUseCases.map((uc) => uc.id));
    const targetLayerIds = new Set(
      target.layers.map((layer: ArchitectureLayer) => layer.id),
    );

    if (current.fitnessFunctions !== undefined) {
      target.fitnessFunctions = cloneJson(current.fitnessFunctions);
    }
    if (current.runtimeVerification !== undefined) {
      target.runtimeVerification = cloneJson(current.runtimeVerification);
    }
    if (current.companions !== undefined) {
      target.companions = cloneJson(current.companions);
    }
    if (current.glossary !== undefined) {
      target.glossary = cloneJson(current.glossary);
    }

    const targetInvariantIds = new Set(target.invariants.map((inv) => inv.id));
    for (const inv of current.invariants) {
      if (oldInvariantIds.has(inv.id) || targetInvariantIds.has(inv.id)) {
        continue;
      }
      if (target.invariants.length >= 24) {
        warnings.push(
          `Dropped custom invariant "${inv.id}": target invariants reached max capacity (24).`,
        );
        continue;
      }
      target.invariants.push(cloneJson(inv));
      targetInvariantIds.add(inv.id);
    }

    const targetAxisIds = new Set(target.volatilityAxes.map((ax) => ax.id));
    for (const axis of current.volatilityAxes) {
      if (!targetLayerIds.has(axis.encapsulatedByLayer)) {
        warnings.push(
          `Dropped volatilityAxis "${axis.id}": layer "${axis.encapsulatedByLayer}" does not exist in preset "${presetId}".`,
        );
        continue;
      }
      if (targetAxisIds.has(axis.id)) continue;
      if (target.volatilityAxes.length >= 20) {
        warnings.push(
          `Dropped volatilityAxis "${axis.id}": target volatilityAxes reached max capacity (20).`,
        );
        continue;
      }
      target.volatilityAxes.push(cloneJson(axis));
      targetAxisIds.add(axis.id);
    }

    const targetUseCaseIds = new Set(target.coreUseCases.map((uc) => uc.id));
    for (const uc of current.coreUseCases) {
      if (oldUseCaseIds.has(uc.id) || targetUseCaseIds.has(uc.id)) {
        continue;
      }
      const missingLayers = uc.chain.filter(
        (layerId) => !targetLayerIds.has(layerId),
      );
      if (missingLayers.length > 0) {
        warnings.push(
          `Dropped coreUseCase "${uc.id}": layer(s) [${missingLayers.join(", ")}] do not exist in preset "${presetId}".`,
        );
        continue;
      }
      if (target.coreUseCases.length >= 16) {
        warnings.push(
          `Dropped coreUseCase "${uc.id}": target coreUseCases reached max capacity (16).`,
        );
        continue;
      }
      target.coreUseCases.push(cloneJson(uc));
      targetUseCaseIds.add(uc.id);
    }
  }

  return {
    ok: true,
    profile: ArchitectureProfileSchema.parse(target),
    warnings,
  };
}

/**
 * Applies a process preset onto an existing (or absent) ProcessProfile
 * according to Section 3.4 merge/override semantics.
 */
export function applyProcessPresetToManifest(
  current: ProcessProfile | null | undefined,
  presetId: ProcessPresetId,
  opts: PresetApplyOptions = {},
): ProcessPresetApplyResult {
  if (presetId === "custom") {
    if (current && opts.resetAll !== true) {
      const next = ProcessProfileSchema.parse({
        ...cloneJson(current),
        preset: "custom",
      });
      return { ok: true, profile: next, warnings: [] };
    }
    return {
      ok: true,
      profile: getProcessPreset("custom").profile,
      warnings: [],
    };
  }

  if (current) {
    const conflicts = detectProcessPresetConflicts(current);
    if (conflicts.length > 0 && opts.confirmOverwrite !== true) {
      return {
        ok: false,
        errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED",
        conflicts,
      };
    }
  }

  const target = getProcessPreset(presetId).profile;
  const warnings: string[] = [];

  if (current && opts.resetAll !== true) {
    if (current.adr?.directory && target.adr) {
      target.adr.directory = current.adr.directory;
    }
    if (current.standardsDiscovery && target.standardsDiscovery) {
      target.standardsDiscovery.discoveredStandards = cloneJson(
        current.standardsDiscovery.discoveredStandards,
      );
      target.standardsDiscovery.specDirectory =
        current.standardsDiscovery.specDirectory;
    }
    if (current.volatilityAudit !== undefined) {
      target.volatilityAudit = cloneJson(current.volatilityAudit);
    }
    if (current.projectDesign !== undefined) {
      const priorBaseline = getProcessPreset(current.preset).profile.projectDesign;
      const normalizedCurrent = ProcessProjectDesignSchema.parse(
        current.projectDesign,
      );
      const normalizedBaseline = priorBaseline
        ? ProcessProjectDesignSchema.parse(priorBaseline)
        : undefined;
      if (
        !normalizedBaseline ||
        canonicalJson(normalizedCurrent) !== canonicalJson(normalizedBaseline)
      ) {
        target.projectDesign = cloneJson(current.projectDesign);
      }
    }
  }

  return {
    ok: true,
    profile: ProcessProfileSchema.parse(target),
    warnings,
  };
}

export interface CompanionCatalogEntry {
  id: CompanionId;
  label: string;
  kind: CompanionKind;
  estTokens: number;
  heavyMcp: boolean;
  mcpServerKey?: string;
  defaultCommand?: string;
  defaultArgs?: readonly string[];
  installHint: string;
  description: string;
  caveat: string;
}

export interface CompanionContextTaxReport {
  enabledIds: CompanionId[];
  enabledMcpIds: CompanionId[];
  enabledMcpCount: number;
  totalEstTokens: number;
  level: "green" | "amber" | "red";
  warnings: string[];
}

export const COMPANION_CATALOG: readonly CompanionCatalogEntry[] = [
  {
    id: "appmap",
    label: "AppMap",
    kind: "skill",
    estTokens: 0,
    heavyMcp: false,
    installHint: "npm i -g @appland/appmap (or use existing appmap-* skills)",
    description:
      "Runtime call-chain traces and behavioral review via on-demand appmap-* skills.",
    caveat: "Zero MCP overhead; runtime call-chain traces on demand.",
  },
  {
    id: "d2",
    label: "D2 Diagrams",
    kind: "cli",
    estTokens: 0,
    heavyMcp: false,
    defaultCommand: "d2",
    installHint: "brew install d2 / winget install Terrastruct.D2",
    description:
      "Declarative architecture diagram CLI invoked on demand from layer/call-chain definitions.",
    caveat: "Zero MCP overhead; text-to-diagram CLI invoked on demand.",
  },
  {
    id: "serena",
    label: "Serena LSP",
    kind: "mcp",
    estTokens: 10000,
    heavyMcp: true,
    mcpServerKey: "serena",
    defaultCommand: "uvx",
    defaultArgs: [
      "--from",
      "git+https://github.com/oraios/serena",
      "serena",
      "start-mcp-server",
      "--context",
      "ide-assistant",
    ],
    installHint:
      "uv tool install --from git+https://github.com/oraios/serena serena-agent (requires uvx)",
    description: "Semantic LSP code navigation and symbol editing MCP server.",
    caveat: "Heavy semantic LSP MCP (~10k schema tokens/turn).",
  },
  {
    id: "excalidraw",
    label: "Excalidraw",
    kind: "mcp",
    estTokens: 4000,
    heavyMcp: true,
    mcpServerKey: "excalidraw",
    defaultCommand: "npx",
    defaultArgs: ["-y", "excalidraw-mcp"],
    installHint: "npx -y excalidraw-mcp (Node.js / npx)",
    description: "Interactive architecture diagramming canvas MCP server.",
    caveat: "Diagramming canvas MCP (~4k schema tokens/turn).",
  },
  {
    id: "codescene",
    label: "CodeScene",
    kind: "mcp",
    estTokens: 5000,
    heavyMcp: true,
    mcpServerKey: "codescene",
    defaultCommand: "cs",
    defaultArgs: ["mcp"],
    installHint: "Install CodeScene CLI (cs) and authenticate",
    description:
      "Code-health, behavioral hotspot, and technical debt analysis MCP server.",
    caveat: "Code-health / hotspot MCP (~5k schema tokens/turn).",
  },
];

export const COMPANION_CATALOG_BY_ID: Record<
  CompanionId,
  CompanionCatalogEntry
> = {
  appmap: COMPANION_CATALOG[0]!,
  d2: COMPANION_CATALOG[1]!,
  serena: COMPANION_CATALOG[2]!,
  excalidraw: COMPANION_CATALOG[3]!,
  codescene: COMPANION_CATALOG[4]!,
};

/**
 * Computes estimated per-turn MCP context tax and smart-zone guardrail warnings
 * for the configured architecture companions (pure Layer 0).
 */
export function computeCompanionContextTax(
  companions?: ArchitectureCompanions | null,
): CompanionContextTaxReport {
  const enabledIds: CompanionId[] = [];
  const enabledMcpIds: CompanionId[] = [];
  let totalEstTokens = 0;

  for (const entry of COMPANION_CATALOG) {
    const cfg = companions?.[entry.id];
    if (cfg?.enabled === true) {
      enabledIds.push(entry.id);
      if (entry.kind === "mcp") {
        enabledMcpIds.push(entry.id);
      }
      totalEstTokens += entry.estTokens;
    }
  }

  const enabledMcpCount = enabledMcpIds.length;
  const warnings: string[] = [];
  let level: CompanionContextTaxReport["level"] = "green";

  if (enabledMcpCount >= 3 || totalEstTokens > 24000) {
    level = "red";
    warnings.push(
      `High per-turn MCP context tax (~${totalEstTokens} tokens across ${enabledMcpCount} MCP servers): disabling unused MCP companions protects smart-zone reasoning budget.`,
    );
  } else if (enabledMcpCount >= 2 || totalEstTokens > 12000) {
    level = "amber";
    warnings.push(
      `${enabledMcpCount} heavy MCP companion(s) enabled (~${totalEstTokens} tokens/turn): consider disabling unused MCP servers to protect smart-zone context.`,
    );
  }

  return {
    enabledIds,
    enabledMcpIds,
    enabledMcpCount,
    totalEstTokens,
    level,
    warnings,
  };
}
