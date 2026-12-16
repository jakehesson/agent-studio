import {
  generateFitnessConfig,
  getTeamMethodology,
  isFitnessConfigOverwriteError,
  isMethodologyConflictError,
  patchTeamMethodology,
  runLayerScan,
  scaffoldGlossary,
} from "../api.js";
import type {
  ArchitectureCallRule,
  ArchitectureCompanions,
  ArchitectureGlossary,
  ArchitectureInvariant,
  ArchitectureInvariantEnforcer,
  ArchitectureInvariantSeverity,
  ArchitectureLayer,
  ArchitecturePresetDefinition,
  ArchitecturePresetId,
  ArchitectureProfile,
  ArchitectureProfilePatch,
  CallRuleMode,
  CompanionCatalogEntry,
  CompanionContextTax,
  CompanionId,
  CompiledMethodologyPreview,
  EmbedScope,
  FitnessCodegenFormatInput,
  FitnessFunctionsPatch,
  FitnessLinterId,
  FitnessMode,
  GlossaryStatus,
  LayerScanReport,
  PatchTeamMethodologyRequest,
  ProcessPresetDefinition,
  ProcessPresetId,
  ProcessProfile,
  ProcessProjectDesign,
  RigorTier,
  StandardsDiscoveryMode,
  TeamDetailsResponse,
  TeamMethodologyResponse,
  VolatilityAxis,
  WriteFitnessConfigResult,
} from "../types.js";
import { copyTextSafe, escHtml, getIdeMeta, trunc } from "../utils.js";
import { renderIcon } from "../utils/icons.js";

export const CALL_RULE_ORDER: readonly CallRuleMode[] = [
  "allowed",
  "async",
  "events",
  "forbidden",
];

export const METHODOLOGY_PREVIEW_MAX_CHARS = 1800;

export const CALL_RULE_META: Record<
  CallRuleMode,
  { label: string; short: string; symbol: string; cls: string; desc: string }
> = {
  allowed: {
    label: "Allowed (Direct Sync)",
    short: "ALLOW",
    symbol: "✓",
    cls: "rule-allowed",
    desc: "Direct synchronous dependency call permitted.",
  },
  async: {
    label: "Async / Pub-Sub",
    short: "ASYNC",
    symbol: "⇄",
    cls: "rule-async",
    desc: "Queued or asynchronous event bus invocation only.",
  },
  events: {
    label: "Events / Callbacks",
    short: "EVENT",
    symbol: "⤴",
    cls: "rule-events",
    desc: "Upward notification via callback, observer, or event.",
  },
  forbidden: {
    label: "Forbidden",
    short: "DENY",
    symbol: "✕",
    cls: "rule-forbidden",
    desc: "Blocked dependency boundary; static linter & review fail.",
  },
};

export const RIGOR_TIER_META: Record<
  RigorTier,
  {
    label: string;
    requireSpec: boolean;
    requireCodeReview: boolean;
    requireAdr: boolean;
    requireQaGate: boolean;
    summary: string;
  }
> = {
  trivial: {
    label: "Trivial",
    requireSpec: false,
    requireCodeReview: false,
    requireAdr: false,
    requireQaGate: true,
    summary: "Copy, styles, typo, or single-file fix",
  },
  standard: {
    label: "Standard",
    requireSpec: true,
    requireCodeReview: true,
    requireAdr: false,
    requireQaGate: true,
    summary: "Feature work inside existing boundaries",
  },
  architectural: {
    label: "Architectural",
    requireSpec: true,
    requireCodeReview: true,
    requireAdr: true,
    requireQaGate: true,
    summary: "New layer boundary, schema, or cross-IDE flow",
  },
};

const DEFAULT_CEREMONY_TIERS: NonNullable<ProcessProfile["ceremonyPolicy"]["tiers"]> = {
  trivial: {
    requireSpec: RIGOR_TIER_META.trivial.requireSpec,
    requireCodeReview: RIGOR_TIER_META.trivial.requireCodeReview,
    requireAdr: RIGOR_TIER_META.trivial.requireAdr,
    requireQaGate: RIGOR_TIER_META.trivial.requireQaGate,
  },
  standard: {
    requireSpec: RIGOR_TIER_META.standard.requireSpec,
    requireCodeReview: RIGOR_TIER_META.standard.requireCodeReview,
    requireAdr: RIGOR_TIER_META.standard.requireAdr,
    requireQaGate: RIGOR_TIER_META.standard.requireQaGate,
  },
  architectural: {
    requireSpec: RIGOR_TIER_META.architectural.requireSpec,
    requireCodeReview: RIGOR_TIER_META.architectural.requireCodeReview,
    requireAdr: RIGOR_TIER_META.architectural.requireAdr,
    requireQaGate: RIGOR_TIER_META.architectural.requireQaGate,
  },
};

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

export function computeCompanionContextTax(
  companions?: ArchitectureCompanions | null,
  catalog: readonly CompanionCatalogEntry[] = COMPANION_CATALOG
): CompanionContextTax {
  const effectiveCatalog = catalog.length > 0 ? catalog : COMPANION_CATALOG;
  const enabledIds: CompanionId[] = [];
  const enabledMcpIds: CompanionId[] = [];
  let totalEstTokens = 0;

  for (const entry of effectiveCatalog) {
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
  let level: CompanionContextTax["level"] = "green";

  if (enabledMcpCount >= 3 || totalEstTokens > 24000) {
    level = "red";
    warnings.push(
      `High per-turn MCP context tax (~${totalEstTokens} tokens across ${enabledMcpCount} MCP servers): disabling unused MCP companions protects smart-zone reasoning budget.`
    );
  } else if (enabledMcpCount >= 2 || totalEstTokens > 12000) {
    level = "amber";
    warnings.push(
      `${enabledMcpCount} heavy MCP companion(s) enabled (~${totalEstTokens} tokens/turn): consider disabling unused MCP servers to protect smart-zone context.`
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

export const FITNESS_LINTER_OPTIONS: ReadonlyArray<{
  id: FitnessLinterId;
  label: string;
}> = [
  { id: "auto", label: "Auto-detect stack linter" },
  { id: "builtin-ts", label: "Built-in TS/JS Layer Scanner (Zero-Install)" },
  { id: "dependency-cruiser", label: "dependency-cruiser (Node / TS)" },
  { id: "eslint-plugin-boundaries", label: "eslint-plugin-boundaries (JS / TS)" },
  { id: "import-linter", label: "import-linter (Python)" },
  { id: "archunit", label: "ArchUnit (Java / JVM)" },
  { id: "netarchtest", label: "NetArchTest (.NET)" },
  { id: "custom", label: "Custom Shell Linter" },
  { id: "none", label: "None (Prompt Rules Only)" },
];

const FALLBACK_ARCH_PRESETS: readonly ArchitecturePresetDefinition[] = [
  {
    id: "idesign",
    label: "IDesign Method (Pruned)",
    description:
      "Volatility-based decomposition with closed layers (clients -> managers -> engines -> resource-access -> resources + utilities) and mandatory unit/integration tests.",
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
          description: "Entry points initiating use cases through Managers.",
        },
        {
          id: "managers",
          label: "Managers",
          role: "orchestration",
          rank: 1,
          isCrossCutting: false,
          pathPatterns: ["src/managers/**"],
          description: "Use-case orchestration and workflow coordination.",
        },
        {
          id: "engines",
          label: "Engines",
          role: "domain",
          rank: 2,
          isCrossCutting: false,
          pathPatterns: ["src/engines/**"],
          description: "Encapsulated business-rule and transformation volatilities.",
        },
        {
          id: "resource-access",
          label: "Resource Access",
          role: "adapter",
          rank: 3,
          isCrossCutting: false,
          pathPatterns: ["src/resource-access/**", "src/repositories/**"],
          description: "Storage and external integration volatility adapters.",
        },
        {
          id: "resources",
          label: "Resources",
          role: "infrastructure",
          rank: 4,
          isCrossCutting: false,
          pathPatterns: ["src/resources/**", "src/infra/**"],
          description: "Physical databases, queues, external APIs, and OS resources.",
        },
        {
          id: "utilities",
          label: "Utilities",
          role: "crosscutting",
          rank: 99,
          isCrossCutting: true,
          pathPatterns: ["src/utilities/**", "src/shared/**"],
          description: "Cross-cutting infrastructure callable by any layer.",
        },
      ],
      callRules: [
        { from: "clients", to: "managers", mode: "allowed" },
        { from: "managers", to: "managers", mode: "async" },
        { from: "managers", to: "engines", mode: "allowed" },
        { from: "managers", to: "resource-access", mode: "allowed" },
        { from: "engines", to: "resource-access", mode: "allowed" },
        { from: "resource-access", to: "resources", mode: "allowed" },
        { from: "*", to: "utilities", mode: "allowed" },
        { from: "utilities", to: "clients", mode: "forbidden" },
        { from: "utilities", to: "managers", mode: "forbidden" },
        { from: "utilities", to: "engines", mode: "forbidden" },
        { from: "utilities", to: "resource-access", mode: "forbidden" },
        { from: "utilities", to: "resources", mode: "forbidden" },
        { from: "resource-access", to: "managers", mode: "events" },
        { from: "engines", to: "managers", mode: "events" },
        { from: "managers", to: "clients", mode: "events" },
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
  },
  {
    id: "clean-hexagonal",
    label: "Clean / Hexagonal (Ports & Adapters)",
    description:
      "Ports & Adapters with inward Dependency Inversion protecting a framework-free domain core.",
    profile: {
      preset: "clean-hexagonal",
      summary:
        "Clean / Hexagonal Ports & Adapters architecture protecting a framework-free domain core.",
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
        },
        {
          id: "application",
          label: "Application",
          role: "orchestration",
          rank: 1,
          isCrossCutting: false,
          pathPatterns: ["src/application/**", "src/use-cases/**"],
        },
        {
          id: "domain",
          label: "Domain",
          role: "domain",
          rank: 2,
          isCrossCutting: false,
          pathPatterns: ["src/domain/**"],
        },
        {
          id: "driven-adapters",
          label: "Driven Adapters",
          role: "adapter",
          rank: 3,
          isCrossCutting: false,
          pathPatterns: ["src/adapters/out/**", "src/infra/**"],
        },
        {
          id: "shared-kernel",
          label: "Shared Kernel",
          role: "crosscutting",
          rank: 99,
          isCrossCutting: true,
          pathPatterns: ["src/shared/**"],
        },
      ],
      callRules: [
        { from: "driving-adapters", to: "application", mode: "allowed" },
        { from: "application", to: "domain", mode: "allowed" },
        { from: "driven-adapters", to: "domain", mode: "allowed" },
        { from: "driven-adapters", to: "application", mode: "events" },
        { from: "*", to: "shared-kernel", mode: "allowed" },
        { from: "shared-kernel", to: "driving-adapters", mode: "forbidden" },
        { from: "shared-kernel", to: "application", mode: "forbidden" },
        { from: "shared-kernel", to: "domain", mode: "forbidden" },
        { from: "shared-kernel", to: "driven-adapters", mode: "forbidden" },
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
  },
  {
    id: "modular-monolith",
    label: "Modular Monolith",
    description:
      "Domain-capability modules isolated behind public facades and async cross-module events.",
    profile: {
      preset: "modular-monolith",
      summary:
        "Modular Monolith: entrypoints invoke domain modules through public boundaries; cross-module coupling stays async.",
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
        },
        {
          id: "modules",
          label: "Modules",
          role: "domain",
          rank: 1,
          isCrossCutting: false,
          pathPatterns: ["src/modules/**"],
        },
        {
          id: "infrastructure",
          label: "Infrastructure",
          role: "infrastructure",
          rank: 2,
          isCrossCutting: false,
          pathPatterns: ["src/infra/**", "src/storage/**"],
        },
        {
          id: "shared-kernel",
          label: "Shared Kernel",
          role: "crosscutting",
          rank: 99,
          isCrossCutting: true,
          pathPatterns: ["src/schema/**", "src/shared/**"],
        },
      ],
      callRules: [
        { from: "entrypoints", to: "modules", mode: "allowed" },
        { from: "modules", to: "modules", mode: "async" },
        { from: "modules", to: "infrastructure", mode: "allowed" },
        { from: "*", to: "shared-kernel", mode: "allowed" },
        { from: "shared-kernel", to: "entrypoints", mode: "forbidden" },
        { from: "shared-kernel", to: "modules", mode: "forbidden" },
        { from: "shared-kernel", to: "infrastructure", mode: "forbidden" },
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
  },
  {
    id: "layered",
    label: "Classic N-Tier Layered",
    description:
      "Technical N-tier architecture: presentation -> application -> domain -> data-access with utilities.",
    profile: {
      preset: "layered",
      summary:
        "Classic N-Tier Layered architecture with strict downward dependency flow.",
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
          pathPatterns: ["src/ui/**", "src/controllers/**"],
        },
        {
          id: "application",
          label: "Application",
          role: "orchestration",
          rank: 1,
          isCrossCutting: false,
          pathPatterns: ["src/services/**", "src/application/**"],
        },
        {
          id: "domain",
          label: "Domain",
          role: "domain",
          rank: 2,
          isCrossCutting: false,
          pathPatterns: ["src/domain/**", "src/models/**"],
        },
        {
          id: "data-access",
          label: "Data Access",
          role: "adapter",
          rank: 3,
          isCrossCutting: false,
          pathPatterns: ["src/data/**", "src/repositories/**"],
        },
        {
          id: "utilities",
          label: "Utilities",
          role: "crosscutting",
          rank: 99,
          isCrossCutting: true,
          pathPatterns: ["src/utils/**", "src/shared/**"],
        },
      ],
      callRules: [
        { from: "presentation", to: "application", mode: "allowed" },
        { from: "application", to: "domain", mode: "allowed" },
        { from: "application", to: "data-access", mode: "allowed" },
        { from: "domain", to: "data-access", mode: "allowed" },
        { from: "*", to: "utilities", mode: "allowed" },
        { from: "utilities", to: "presentation", mode: "forbidden" },
        { from: "utilities", to: "application", mode: "forbidden" },
        { from: "utilities", to: "domain", mode: "forbidden" },
        { from: "utilities", to: "data-access", mode: "forbidden" },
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
  },
  {
    id: "vertical-slice",
    label: "Vertical Slice Architecture",
    description:
      "Feature-oriented vertical slices owning end-to-end delivery over shared domain and infrastructure.",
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
        },
        {
          id: "shared-domain",
          label: "Shared Domain",
          role: "domain",
          rank: 1,
          isCrossCutting: false,
          pathPatterns: ["src/domain/**"],
        },
        {
          id: "infrastructure",
          label: "Infrastructure",
          role: "infrastructure",
          rank: 2,
          isCrossCutting: false,
          pathPatterns: ["src/infra/**"],
        },
        {
          id: "cross-cutting",
          label: "Cross-Cutting",
          role: "crosscutting",
          rank: 99,
          isCrossCutting: true,
          pathPatterns: ["src/shared/**"],
        },
      ],
      callRules: [
        { from: "slices", to: "shared-domain", mode: "allowed" },
        { from: "slices", to: "infrastructure", mode: "allowed" },
        { from: "slices", to: "slices", mode: "async" },
        { from: "shared-domain", to: "infrastructure", mode: "events" },
        { from: "*", to: "cross-cutting", mode: "allowed" },
        { from: "cross-cutting", to: "slices", mode: "forbidden" },
        { from: "cross-cutting", to: "shared-domain", mode: "forbidden" },
        { from: "cross-cutting", to: "infrastructure", mode: "forbidden" },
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
  },
  {
    id: "custom",
    label: "Custom Architecture",
    description:
      "User-defined architecture layers, call rules, volatility axes, and invariants.",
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
  },
];

const FALLBACK_PROCESS_PRESETS: readonly ProcessPresetDefinition[] = [
  {
    id: "idesign-project-design",
    label: "IDesign Project Design",
    description:
      "Volatility analysis, call-chain validation, vertical-slice build, integration review, and release close.",
    profile: {
      preset: "idesign-project-design",
      summary:
        "IDesign Project Design workflow pairing volatility decomposition with vertical-slice delivery.",
      phases: [
        {
          id: "volatility-analysis",
          name: "Volatility Analysis",
          boardStage: "ready",
          ownerRoles: ["architect", "orchestrator"],
          requiredArtifacts: ["volatility-axes"],
          exitCriteria: ["Axes of change mapped to layers"],
          advisoryOnly: true,
        },
        {
          id: "call-chain-validation",
          name: "Call-Chain Validation",
          boardStage: "design",
          ownerRoles: ["architect", "ux-designer"],
          requiredArtifacts: ["tech-spec", "adr"],
          exitCriteria: ["Core use-case call chains obey declared rules"],
          advisoryOnly: true,
        },
        {
          id: "vertical-slice-build",
          name: "Vertical Slice Build",
          boardStage: "dev",
          ownerRoles: ["backend-engineer", "frontend-engineer"],
          requiredArtifacts: ["unit-tests"],
          exitCriteria: ["Vertical slice implemented with unit tests"],
          advisoryOnly: true,
        },
        {
          id: "integration-review",
          name: "Integration Review",
          boardStage: "test",
          ownerRoles: ["code-reviewer", "qa-validator"],
          requiredArtifacts: ["code-review", "testrun"],
          exitCriteria: ["Layer boundaries and QA gate passed"],
          advisoryOnly: true,
        },
        {
          id: "release-close",
          name: "Release & Close",
          boardStage: "done",
          ownerRoles: ["orchestrator", "release-engineer"],
          requiredArtifacts: [],
          exitCriteria: ["Board item closed with testrun evidence"],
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
  },
  {
    id: "agile-scrum",
    label: "Agile Scrum",
    description:
      "Sprint triage, design spec, sprint development, review & QA gate, and sprint done.",
    profile: {
      preset: "agile-scrum",
      summary: "Agile Scrum delivery workflow with tiered ceremony rigor.",
      phases: [
        {
          id: "sprint-triage",
          name: "Sprint Triage",
          boardStage: "ready",
          ownerRoles: ["orchestrator"],
          requiredArtifacts: ["acceptance-criteria"],
          exitCriteria: ["Item scoped with AC"],
          advisoryOnly: true,
        },
        {
          id: "design-spec",
          name: "Design & Spec",
          boardStage: "design",
          ownerRoles: ["architect", "ux-designer"],
          requiredArtifacts: ["tech-spec"],
          exitCriteria: ["Contracts reviewed per rigor tier"],
          advisoryOnly: true,
        },
        {
          id: "sprint-dev",
          name: "Sprint Development",
          boardStage: "dev",
          ownerRoles: ["backend-engineer", "frontend-engineer"],
          requiredArtifacts: ["unit-tests"],
          exitCriteria: ["Implementation and unit tests pass"],
          advisoryOnly: true,
        },
        {
          id: "review-qa",
          name: "Review & QA",
          boardStage: "test",
          ownerRoles: ["code-reviewer", "qa-validator"],
          requiredArtifacts: ["code-review", "testrun"],
          exitCriteria: ["Code review and QA testrun pass"],
          advisoryOnly: true,
        },
        {
          id: "sprint-done",
          name: "Sprint Done",
          boardStage: "done",
          ownerRoles: ["orchestrator"],
          requiredArtifacts: [],
          exitCriteria: ["Item marked done"],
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
  },
  {
    id: "shape-up",
    label: "Shape Up",
    description:
      "Appetite shaping, breadboard specification, fixed-time build, cooldown QA, and ship.",
    profile: {
      preset: "shape-up",
      summary: "Shape Up workflow emphasizing fixed appetite shaping and breadboarding.",
      phases: [
        {
          id: "shaping-appetite",
          name: "Shaping & Appetite",
          boardStage: "ready",
          ownerRoles: ["orchestrator", "architect"],
          requiredArtifacts: ["pitch"],
          exitCriteria: ["Appetite and boundaries defined"],
          advisoryOnly: true,
        },
        {
          id: "breadboard-spec",
          name: "Breadboard & Spec",
          boardStage: "design",
          ownerRoles: ["ux-designer", "architect"],
          requiredArtifacts: ["breadboard"],
          exitCriteria: ["Breadboard flows settled"],
          advisoryOnly: true,
        },
        {
          id: "fixed-time-build",
          name: "Fixed-Time Build",
          boardStage: "dev",
          ownerRoles: ["backend-engineer", "frontend-engineer"],
          requiredArtifacts: ["vertical-slice"],
          exitCriteria: ["Vertical slices delivered"],
          advisoryOnly: true,
        },
        {
          id: "cooldown-qa",
          name: "Cooldown & QA",
          boardStage: "test",
          ownerRoles: ["code-reviewer", "qa-validator"],
          requiredArtifacts: ["testrun"],
          exitCriteria: ["QA gate complete"],
          advisoryOnly: true,
        },
        {
          id: "ship",
          name: "Ship",
          boardStage: "done",
          ownerRoles: ["orchestrator"],
          requiredArtifacts: [],
          exitCriteria: ["Scope shipped"],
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
  },
  {
    id: "spec-lite",
    label: "Spec-Lite (OpenSpec-inspired)",
    description:
      "Proposal, intent-level spec design, task execution, reverse consistency verify, and archive.",
    profile: {
      preset: "spec-lite",
      summary: "Spec-Lite workflow centered on intent-level contract specs.",
      phases: [
        {
          id: "proposal",
          name: "Proposal",
          boardStage: "ready",
          ownerRoles: ["orchestrator"],
          requiredArtifacts: ["proposal"],
          exitCriteria: ["Delta scope framed"],
          advisoryOnly: true,
        },
        {
          id: "spec-design",
          name: "Spec & Design",
          boardStage: "design",
          ownerRoles: ["architect"],
          requiredArtifacts: ["intent-spec"],
          exitCriteria: ["Contract spec approved"],
          advisoryOnly: true,
        },
        {
          id: "task-execution",
          name: "Task Execution",
          boardStage: "dev",
          ownerRoles: ["backend-engineer", "frontend-engineer"],
          requiredArtifacts: ["unit-tests"],
          exitCriteria: ["Tasks implemented"],
          advisoryOnly: true,
        },
        {
          id: "reverse-verify",
          name: "Reverse Consistency Verify",
          boardStage: "test",
          ownerRoles: ["code-reviewer", "qa-validator"],
          requiredArtifacts: ["reverse-consistency-check", "testrun"],
          exitCriteria: ["Diff matches spec contracts"],
          advisoryOnly: true,
        },
        {
          id: "archive-done",
          name: "Archive & Done",
          boardStage: "done",
          ownerRoles: ["orchestrator"],
          requiredArtifacts: [],
          exitCriteria: ["Spec delta archived"],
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
  },
  {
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
  },
];

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function slugifyId(raw: string, fallbackPrefix: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `${fallbackPrefix}-${Date.now().toString(36)}`;
}

const SAFE_LAYER_ROLES: ReadonlySet<string> = new Set([
  "entry",
  "orchestration",
  "domain",
  "adapter",
  "infrastructure",
  "crosscutting",
]);

function escapeCssAttrValue(raw: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(raw);
  }
  return raw.replace(/["\\]/g, "\\$&");
}

const PA_SCROLL_SELECTORS = [
  ".pa-shell",
  ".pa-onboarding-scroll",
  ".pa-workspace",
  ".pa-pane-left",
  ".pa-pane-right",
  ".pa-matrix-scroll",
  ".pa-svg-wrap",
] as const;

function captureScrollPositions(
  root: HTMLElement
): Array<{ selector: string; top: number; left: number }> {
  const out: Array<{ selector: string; top: number; left: number }> = [];
  for (const selector of PA_SCROLL_SELECTORS) {
    const el = root.querySelector<HTMLElement>(selector);
    if (el && (el.scrollTop || el.scrollLeft)) {
      out.push({ selector, top: el.scrollTop, left: el.scrollLeft });
    }
  }
  return out;
}

function restoreScrollPositions(
  root: HTMLElement,
  saved: Array<{ selector: string; top: number; left: number }>
): void {
  for (const item of saved) {
    const el = root.querySelector<HTMLElement>(item.selector);
    if (el) {
      el.scrollTop = item.top;
      el.scrollLeft = item.left;
    }
  }
}

export function nextCallRuleMode(current: CallRuleMode): CallRuleMode {
  const idx = CALL_RULE_ORDER.indexOf(current);
  return CALL_RULE_ORDER[(idx + 1) % CALL_RULE_ORDER.length] ?? "allowed";
}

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
  toLayerId: string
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

export function setExactCallRuleOnProfile(
  arch: ArchitectureProfile,
  fromId: string,
  toId: string,
  mode: CallRuleMode
): ArchitectureCallRule[] {
  const next = arch.callRules.map((r) => ({ ...r }));
  const existing = next.find((r) => r.from === fromId && r.to === toId);
  if (existing) {
    existing.mode = mode;
  } else {
    next.push({ from: fromId, to: toId, mode });
  }
  return next;
}

export function evaluateUseCaseCallChains(
  arch: Pick<
    ArchitectureProfile,
    "coreUseCases" | "callRules" | "defaultCallPolicy" | "callChainValidation"
  > &
    Partial<Pick<ArchitectureProfile, "closedLayers">>
): {
  ok: boolean;
  enabled: boolean;
  issues: string[];
  perUseCase: Array<{
    id: string;
    name: string;
    chain: string[];
    ok: boolean;
    issues: string[];
  }>;
} {
  const allIssues: string[] = [];
  const perUseCase = (arch.coreUseCases ?? []).map((uc) => {
    const ucIssues: string[] = [];
    for (let i = 0; i < uc.chain.length - 1; i += 1) {
      const from = uc.chain[i];
      const to = uc.chain[i + 1];
      if (!from || !to) continue;
      const mode = resolveCallRuleMode(arch, from, to);
      if (mode === "forbidden") {
        const msg = `Core use case "${uc.id}" hop "${from} -> ${to}" resolves to forbidden.`;
        ucIssues.push(`${from} -> ${to} is forbidden`);
        allIssues.push(msg);
      }
    }
    return {
      id: uc.id,
      name: uc.name,
      chain: [...uc.chain],
      ok: ucIssues.length === 0,
      issues: ucIssues,
    };
  });
  return {
    ok: allIssues.length === 0,
    enabled: Boolean(arch.callChainValidation),
    issues: allIssues,
    perUseCase,
  };
}

export function getOrderedArchitectureLayers(
  layers: readonly ArchitectureLayer[]
): {
  primary: ArchitectureLayer[];
  crossCutting: ArchitectureLayer[];
  all: ArchitectureLayer[];
} {
  const sorted = [...layers].sort((a, b) => {
    if (a.isCrossCutting !== b.isCrossCutting) {
      return a.isCrossCutting ? 1 : -1;
    }
    const rankDiff = (a.rank ?? 50) - (b.rank ?? 50);
    return rankDiff !== 0 ? rankDiff : a.id.localeCompare(b.id);
  });
  const primary = sorted.filter((l) => !l.isCrossCutting);
  const crossCutting = sorted.filter((l) => l.isCrossCutting);
  return { primary, crossCutting, all: [...primary, ...crossCutting] };
}

function sanitizeInlineMd(raw: string): string {
  return String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[`<>]/g, "")
    .trim();
}

export function buildCompiledPreviewDraft(
  arch: ArchitectureProfile | null,
  proc: ProcessProfile | null
): CompiledMethodologyPreview {
  if (!arch && !proc) {
    return {
      markdown: "",
      chars: 0,
      estTokens: 0,
      maxChars: METHODOLOGY_PREVIEW_MAX_CHARS,
    };
  }

  const lines: string[] = ["## Architecture & Process Profile"];

  if (arch) {
    const { primary, crossCutting } = getOrderedArchitectureLayers(arch.layers);
    const layerSummaryParts: string[] = [];
    if (primary.length > 0) {
      layerSummaryParts.push(
        primary.map((l) => `\`${sanitizeInlineMd(l.id)}\``).join(" -> ")
      );
    }
    if (crossCutting.length > 0) {
      layerSummaryParts.push(
        `(+ ${crossCutting.map((l) => `\`${sanitizeInlineMd(l.id)}\``).join(", ")})`
      );
    }
    const layerSummary =
      layerSummaryParts.length > 0
        ? ` — Layers: ${layerSummaryParts.join(" ")}`
        : "";
    lines.push(
      `- **Architecture:** \`${sanitizeInlineMd(arch.preset)}\` (strategy: \`${sanitizeInlineMd(arch.decompositionStrategy)}\`, closedLayers: \`${arch.closedLayers}\`, callChainValidation: \`${arch.callChainValidation}\`)${layerSummary}`
    );

    const activeRules = [...arch.callRules]
      .filter((r) => r.mode !== "forbidden")
      .sort(
        (a, b) =>
          a.from.localeCompare(b.from) ||
          a.to.localeCompare(b.to) ||
          a.mode.localeCompare(b.mode)
      );
    if (activeRules.length > 0) {
      const shown = activeRules
        .slice(0, 8)
        .map(
          (r) =>
            `\`${sanitizeInlineMd(r.from)}->${sanitizeInlineMd(r.to)}\` (${sanitizeInlineMd(r.mode)})`
        );
      const overflow =
        activeRules.length > 8 ? ` (+${activeRules.length - 8} more)` : "";
      lines.push(
        `- **Key Call Rules:** ${shown.join(", ")}${overflow}; full matrix & volatility axes in \`skills/architecture-review/SKILL.md\`.`
      );
    } else if (arch.layers.length > 0) {
      lines.push(
        "- **Call Matrix & Volatility Axes:** See `skills/architecture-review/SKILL.md`."
      );
    }

    const sevRank: Record<ArchitectureInvariantSeverity, number> = {
      P0: 0,
      P1: 1,
      P2: 2,
    };
    const sortedInvs = [...arch.invariants].sort(
      (a, b) => sevRank[a.severity] - sevRank[b.severity] || a.id.localeCompare(b.id)
    );
    const priorityInvs = sortedInvs.filter(
      (inv) => inv.severity === "P0" || inv.severity === "P1"
    );
    const topSource = priorityInvs.length > 0 ? priorityInvs : sortedInvs;
    const topInvs = topSource.slice(0, 5);
    if (topInvs.length > 0) {
      lines.push("- **Top Invariants:**");
      for (const inv of topInvs) {
        const ruleText = sanitizeInlineMd(inv.rule);
        const clipped =
          ruleText.length > 120
            ? `${ruleText.slice(0, 117).trimEnd()}...`
            : ruleText;
        lines.push(
          `  - \`[${inv.severity}]\` \`${sanitizeInlineMd(inv.id)}\` (\`${sanitizeInlineMd(inv.enforcedBy)}\`): ${clipped}`
        );
      }
      if (sortedInvs.length > topInvs.length) {
        lines.push(
          `  - _+${sortedInvs.length - topInvs.length} more in \`skills/architecture-review/SKILL.md\`._`
        );
      }
    }

    const fit = arch.fitnessFunctions;
    const appmap = arch.runtimeVerification?.appmap;
    if (
      (fit && fit.mode !== "off") ||
      (appmap && appmap.enabled && appmap.mode !== "off")
    ) {
      const parts: string[] = [];
      if (fit && fit.mode !== "off") {
        parts.push(
          `Fitness: \`${sanitizeInlineMd(fit.linter)}\` (${sanitizeInlineMd(fit.mode)})`
        );
      }
      if (appmap && appmap.enabled && appmap.mode !== "off") {
        parts.push(`AppMap Runtime Hook: \`${sanitizeInlineMd(appmap.mode)}\``);
      }
      lines.push(`- **Verification:** ${parts.join(" | ")}`);
    }
    if (arch.glossary?.enabled) {
      const gPath = sanitizeInlineMd(arch.glossary.path || "docs/GLOSSARY.md");
      const maxBytes = arch.glossary.maxBytes ?? 4096;
      lines.push(
        `- **Domain Glossary:** \`${gPath}\` (read on-demand in \`design\`/review; keep <= ${maxBytes} B)`
      );
    }
  }

  if (proc) {
    const cp = proc.ceremonyPolicy;
    const adrDir = proc.adr?.enabled !== false ? proc.adr?.directory || "docs/adr" : "off";
    const vol = proc.volatilityAudit?.enabled ? "on" : "off";
    const pd = proc.projectDesign?.enabled ? " | projectDesign=`on`" : "";
    lines.push(
      `- **Process:** \`${sanitizeInlineMd(proc.preset)}\` | defaultTier=\`${cp.defaultTier}\` | skipInterview=\`${cp.skipInterviewWhenSpecExists}\` | intentPlans=\`${cp.intentLevelPlansOnly}\` | reverseCheck=\`${cp.reverseConsistencyCheck}\` | advisoryGates=\`${cp.advisoryStageGates}\` | ADR=\`${sanitizeInlineMd(adrDir)}\` | volatilityAudit=\`${vol}\`${pd}`
    );
    if (proc.phases.length > 0) {
      lines.push(
        `- **Stage Map:** ${proc.phases
          .map((p) => `${p.boardStage}:\`${sanitizeInlineMd(p.id)}\``)
          .join(" -> ")}`
      );
    }
  }

  let markdown = lines.join("\n");
  if (markdown.length > METHODOLOGY_PREVIEW_MAX_CHARS) {
    const suffix = "- _Full profile in `skills/architecture-review/SKILL.md`._";
    const kept = [...lines];
    while (kept.length > 1) {
      kept.pop();
      const candidate = `${kept.join("\n")}\n${suffix}`;
      if (candidate.length <= METHODOLOGY_PREVIEW_MAX_CHARS) {
        markdown = candidate;
        break;
      }
    }
    if (markdown.length > METHODOLOGY_PREVIEW_MAX_CHARS) {
      markdown = `${markdown.slice(0, METHODOLOGY_PREVIEW_MAX_CHARS - 3).trimEnd()}...`;
    }
  }

  const chars = markdown.length;
  return {
    markdown,
    chars,
    estTokens: chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 0,
    maxChars: METHODOLOGY_PREVIEW_MAX_CHARS,
  };
}

export function buildYamlPreviewLines(
  projectId: string,
  arch: ArchitectureProfile | null,
  proc: ProcessProfile | null
): Array<{ cls: "diff-ctx" | "diff-add"; text: string }> {
  const lines: Array<{ cls: "diff-ctx" | "diff-add"; text: string }> = [
    { cls: "diff-ctx", text: "schemaVersion: 1" },
    { cls: "diff-ctx", text: `project: { id: ${projectId || "workspace"} }` },
  ];
  if (arch) {
    const { all } = getOrderedArchitectureLayers(arch.layers);
    lines.push(
      { cls: "diff-add", text: "architecture:" },
      { cls: "diff-add", text: `  preset: ${arch.preset}` },
      { cls: "diff-add", text: `  decompositionStrategy: ${arch.decompositionStrategy}` },
      { cls: "diff-add", text: `  closedLayers: ${arch.closedLayers}` },
      { cls: "diff-add", text: `  callChainValidation: ${arch.callChainValidation}` },
      { cls: "diff-add", text: `  defaultCallPolicy: ${arch.defaultCallPolicy}` },
      { cls: "diff-add", text: `  layers: [${all.map((l) => l.id).join(", ")}]` },
      { cls: "diff-add", text: `  callRules: (${arch.callRules.length} rules)` },
      { cls: "diff-add", text: `  volatilityAxes: (${arch.volatilityAxes.length} defined)` },
      { cls: "diff-add", text: `  coreUseCases: (${arch.coreUseCases.length} chains)` },
      { cls: "diff-add", text: `  invariants: (${arch.invariants.length} active)` }
    );
    if (arch.fitnessFunctions) {
      lines.push({
        cls: "diff-add",
        text: `  fitnessFunctions: { mode: ${arch.fitnessFunctions.mode}, linter: ${arch.fitnessFunctions.linter}${arch.fitnessFunctions.baselineFile ? `, baselineFile: "${arch.fitnessFunctions.baselineFile}"` : ""} }`,
      });
    }
    if (arch.runtimeVerification?.appmap) {
      const am = arch.runtimeVerification.appmap;
      lines.push({
        cls: "diff-add",
        text: `  runtimeVerification: { appmap: { enabled: ${am.enabled}, mode: ${am.mode} } }`,
      });
    }
    if (arch.companions) {
      const enabledCompanions = (Object.keys(arch.companions) as CompanionId[]).filter(
        (id) => arch.companions?.[id]?.enabled
      );
      if (enabledCompanions.length > 0) {
        lines.push({
          cls: "diff-add",
          text: `  companions: [${enabledCompanions.join(", ")}]`,
        });
      }
    }
    if (arch.glossary) {
      lines.push({
        cls: "diff-add",
        text: `  glossary: { enabled: ${arch.glossary.enabled}, path: "${arch.glossary.path}", maxBytes: ${arch.glossary.maxBytes} }`,
      });
    }
  }
  if (proc) {
    lines.push(
      { cls: "diff-add", text: "process:" },
      { cls: "diff-add", text: `  preset: ${proc.preset}` },
      { cls: "diff-add", text: "  ceremonyPolicy:" },
      { cls: "diff-add", text: `    defaultTier: ${proc.ceremonyPolicy.defaultTier}` },
      {
        cls: "diff-add",
        text: `    skipInterviewWhenSpecExists: ${proc.ceremonyPolicy.skipInterviewWhenSpecExists}`,
      },
      {
        cls: "diff-add",
        text: `    intentLevelPlansOnly: ${proc.ceremonyPolicy.intentLevelPlansOnly}`,
      },
      {
        cls: "diff-add",
        text: `    reverseConsistencyCheck: ${proc.ceremonyPolicy.reverseConsistencyCheck}`,
      },
      {
        cls: "diff-add",
        text: `    advisoryStageGates: ${proc.ceremonyPolicy.advisoryStageGates}`,
      }
    );
    if (proc.adr) {
      lines.push({
        cls: "diff-add",
        text: `  adr: { enabled: ${proc.adr.enabled}, directory: "${proc.adr.directory}" }`,
      });
    }
    if (proc.volatilityAudit) {
      lines.push({
        cls: "diff-add",
        text: `  volatilityAudit: { enabled: ${proc.volatilityAudit.enabled}, reportMode: "${proc.volatilityAudit.reportMode}" }`,
      });
    }
    if (proc.standardsDiscovery) {
      lines.push({
        cls: "diff-add",
        text: `  standardsDiscovery: { mode: "${proc.standardsDiscovery.mode}", specDirectory: "${proc.standardsDiscovery.specDirectory}" }`,
      });
    }
    if (proc.projectDesign) {
      lines.push({
        cls: "diff-add",
        text: `  projectDesign: { enabled: ${proc.projectDesign.enabled}, showCriticalPath: ${proc.projectDesign.showCriticalPath}, earnedValue: ${proc.projectDesign.earnedValue}, bottleneckThreshold: ${proc.projectDesign.bottleneckThreshold} }`,
      });
    }
  }
  return lines;
}

export function getSaveAndSyncLabel(embedScope: EmbedScope): string {
  if (embedScope.embedMode && embedScope.lockedIde) {
    return `Save & Sync ${getIdeMeta(embedScope.lockedIde).label}`;
  }
  return "Save & Sync All IDEs";
}

export function getScopedTargetDesc(embedScope: EmbedScope): string {
  if (embedScope.embedMode && embedScope.lockedIde) {
    return `Scoped to ${getIdeMeta(embedScope.lockedIde).label}`;
  }
  return "PATCH /api/team/methodology · All IDEs";
}

function defaultProcessProfile(preset: ProcessPresetId = "agile-scrum"): ProcessProfile {
  const found =
    FALLBACK_PROCESS_PRESETS.find((p) => p.id === preset) ??
    FALLBACK_PROCESS_PRESETS[1]!;
  return cloneJson(found.profile);
}

function defaultArchProfile(preset: ArchitecturePresetId = "idesign"): ArchitectureProfile {
  const found =
    FALLBACK_ARCH_PRESETS.find((p) => p.id === preset) ??
    FALLBACK_ARCH_PRESETS[0]!;
  return cloneJson(found.profile);
}

function canonicalStr(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalStr).join(",")}]`;
  const rec = v as Record<string, unknown>;
  return `{${Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalStr(rec[k])}`)
    .join(",")}}`;
}

export interface TeamMethodologyPanelOptions {
  onSaved?: () => void | Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

export class TeamMethodologyPanel {
  private container: HTMLElement | null = null;
  private onSaved?: () => void | Promise<void>;
  private onDirtyChange?: (dirty: boolean) => void;

  private projectId = "";
  private workspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
  };
  private team: TeamDetailsResponse | null = null;
  private showGuides = false;

  private snapshot: TeamMethodologyResponse | null = null;
  private draftArch: ArchitectureProfile | null = null;
  private draftProc: ProcessProfile | null = null;
  private pendingArchPreset: ArchitecturePresetId | null = null;
  private pendingProcPreset: ProcessPresetId | null = null;
  private dirtyCount = 0;

  private loading = false;
  private saving = false;
  private loadSeq = 0;
  private errorMsg: string | null = null;
  private statusToast: { kind: "ok" | "error" | "info"; text: string } | null = null;

  private coverPane: "overview" | "layers" | "process" = "overview";
  private selectedLayer: string | null = null;
  private previewTab: "yaml" | "rules" | "rest" = "yaml";
  private expandedTips = new Set<string>();
  private useCasesOpen = true;
  private onboardingArchPreset: ArchitecturePresetId = "idesign";
  private onboardingProcPreset: ProcessPresetId = "idesign-project-design";
  private confirmedLocalOverwrite = false;
  private confirmedLocalResetAll = false;

  private conflictModalState: {
    title: string;
    conflicts: string[];
    kind: "local" | "server";
    targetArchPreset?: ArchitecturePresetId;
    targetProcPreset?: ProcessPresetId;
    syncOnConfirm?: boolean;
  } | null = null;

  private latestLayerScan: LayerScanReport | null = null;
  private latestLayerScanError: string | null = null;
  private latestGlossaryStatus: GlossaryStatus | null = null;
  private layerScanBusy = false;
  private codegenBusy = false;
  private glossaryBusy = false;
  private codegenFormat: FitnessCodegenFormatInput = "auto";
  private lastCodegenResult: WriteFitnessConfigResult | null = null;
  private codegenOverwriteState: {
    format: FitnessCodegenFormatInput;
    path: string;
    reason: string;
  } | null = null;

  private dialog: HTMLDialogElement | null = null;
  private copyTimers = new WeakMap<HTMLButtonElement, number>();
  private onDocumentClick: ((ev: MouseEvent) => void) | null = null;
  private onDocumentKeyDown: ((ev: KeyboardEvent) => void) | null = null;

  constructor(opts?: TeamMethodologyPanelOptions) {
    this.onSaved = opts?.onSaved;
    this.onDirtyChange = opts?.onDirtyChange;
    if (typeof document !== "undefined" && document.body) {
      this.onDocumentClick = (ev: MouseEvent) => {
        if (this.expandedTips.size === 0) return;
        const target = ev.target as Element | null;
        if (target?.closest?.(".as-guide-callout")) return;
        this.expandedTips.clear();
        this.render();
      };
      this.onDocumentKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && this.expandedTips.size > 0) {
          this.expandedTips.clear();
          this.render();
        }
      };
      document.addEventListener?.("click", this.onDocumentClick);
      document.addEventListener?.("keydown", this.onDocumentKeyDown);

      const dlg = document.createElement("dialog");
      dlg.className = "pa-dialog";
      dlg.setAttribute("closedby", "any");
      dlg.setAttribute("aria-labelledby", "paDialogTitle");
      dlg.innerHTML = `
        <div class="pa-dlg-shell">
          <div class="sheet-handle" aria-hidden="true"></div>
          <div class="pa-dlg-head">
            <h1 id="paDialogTitle">Methodology Details</h1>
            <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-dlg-close aria-label="Close dialog">Close</button>
          </div>
          <div class="pa-dlg-body" data-pa-dlg-body></div>
        </div>
      `;
      document.body.appendChild(dlg);
      this.dialog = dlg;

      if (
        typeof HTMLDialogElement !== "undefined" &&
        !("closedBy" in HTMLDialogElement.prototype)
      ) {
        let pressedOutside = false;
        const outside = (e: PointerEvent): boolean => {
          const r = dlg.getBoundingClientRect();
          return (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          );
        };
        dlg.addEventListener("pointerdown", (e) => {
          pressedOutside = outside(e);
        });
        dlg.addEventListener("pointerup", (e) => {
          if (pressedOutside && outside(e)) dlg.close();
          pressedOutside = false;
        });
      }

      dlg.addEventListener("close", () => {
        dlg.returnValue = "";
        this.conflictModalState = null;
        this.codegenOverwriteState = null;
      });
      dlg.querySelector("[data-pa-dlg-close]")?.addEventListener("click", () => {
        dlg.close();
      });
    }
  }

  public dispose(): void {
    this.loadSeq += 1;
    if (typeof document !== "undefined") {
      if (this.onDocumentClick) {
        document.removeEventListener?.("click", this.onDocumentClick);
        this.onDocumentClick = null;
      }
      if (this.onDocumentKeyDown) {
        document.removeEventListener?.("keydown", this.onDocumentKeyDown);
        this.onDocumentKeyDown = null;
      }
    }
    if (this.dialog) {
      if (this.dialog.open) this.dialog.close();
      this.dialog.remove();
      this.dialog = null;
    }
    this.container = null;
  }

  public getConflictModalState(): TeamMethodologyPanel["conflictModalState"] {
    return this.conflictModalState;
  }

  public getCodegenOverwriteState(): TeamMethodologyPanel["codegenOverwriteState"] {
    return this.codegenOverwriteState;
  }

  public isDirty(): boolean {
    return this.dirtyCount > 0;
  }

  public isFormControlFocused(): boolean {
    if (typeof document === "undefined" || !this.container) return false;
    const active = document.activeElement as { tagName?: string } | null;
    if (!active || !this.container.contains(active as Node)) return false;
    const tag = typeof active.tagName === "string" ? active.tagName.toUpperCase() : "";
    return tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA";
  }

  public setContext(ctx: {
    projectId: string;
    workspace: string;
    team: TeamDetailsResponse | null;
    embedScope: EmbedScope;
    showGuides: boolean;
  }): void {
    const scopeChanged =
      ctx.projectId !== this.projectId || ctx.workspace !== this.workspace;
    this.projectId = ctx.projectId;
    this.workspace = ctx.workspace;
    this.team = ctx.team;
    this.embedScope = { ...ctx.embedScope };
    this.showGuides = ctx.showGuides;

    if (scopeChanged) {
      this.loadSeq += 1;
      this.snapshot = null;
      this.draftArch = ctx.team?.architecture ? cloneJson(ctx.team.architecture) : null;
      this.draftProc = ctx.team?.process ? cloneJson(ctx.team.process) : null;
      this.pendingArchPreset = null;
      this.pendingProcPreset = null;
      this.confirmedLocalOverwrite = false;
      this.confirmedLocalResetAll = false;
      this.dirtyCount = 0;
      this.errorMsg = null;
      this.statusToast = null;
      this.selectedLayer = null;
      this.conflictModalState = null;
      this.latestLayerScan = null;
      this.latestLayerScanError = null;
      this.latestGlossaryStatus = null;
      this.lastCodegenResult = null;
      this.codegenOverwriteState = null;
    }
  }

  public async load(force = false): Promise<void> {
    if (!force && this.snapshot && this.dirtyCount > 0) {
      return;
    }
    const seq = ++this.loadSeq;
    const effectiveWorkspace =
      this.workspace || this.embedScope.lockedWorkspace || undefined;
    if (!this.snapshot) {
      this.loading = true;
      this.errorMsg = null;
      this.render();
    }

    try {
      const snap = await getTeamMethodology({
        project: this.projectId || undefined,
        workspace: effectiveWorkspace,
        embed: this.embedScope.embedMode,
      });
      if (seq !== this.loadSeq) return;
      this.snapshot = snap;
      this.errorMsg = null;
      if (force || this.dirtyCount === 0) {
        this.syncDraftFromSnapshot(snap);
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        this.render();
      }
    }
  }

  public mount(container: HTMLElement): void {
    this.container = container;
    this.render();
  }

  private syncDraftFromSnapshot(snap: TeamMethodologyResponse): void {
    this.draftArch = snap.architecture ? cloneJson(snap.architecture) : null;
    this.draftProc = snap.process ? cloneJson(snap.process) : null;
    this.pendingArchPreset = null;
    this.pendingProcPreset = null;
    this.confirmedLocalOverwrite = false;
    this.confirmedLocalResetAll = false;
    this.dirtyCount = 0;
    this.selectedLayer = null;
    this.latestLayerScan = snap.builtinLayerScan ?? null;
    this.latestLayerScanError = snap.builtinLayerScanError ?? null;
    this.latestGlossaryStatus = snap.glossaryStatus ?? null;
    this.lastCodegenResult = null;
    this.codegenOverwriteState = null;
    this.onDirtyChange?.(false);
  }

  private markDirty(): void {
    this.dirtyCount += 1;
    this.onDirtyChange?.(true);
  }

  private getArchPresets(): ArchitecturePresetDefinition[] {
    const list = this.snapshot?.presets?.architecture;
    return list && list.length > 0 ? list : [...FALLBACK_ARCH_PRESETS];
  }

  private getProcPresets(): ProcessPresetDefinition[] {
    const list = this.snapshot?.presets?.process;
    return list && list.length > 0 ? list : [...FALLBACK_PROCESS_PRESETS];
  }

  private isCoverViewport(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 639px)").matches
    );
  }

  private isTipVisible(key: string): boolean {
    return this.showGuides || this.expandedTips.has(key);
  }

  private detectArchStructuralConflicts(arch: ArchitectureProfile | null): string[] {
    if (!arch) return [];
    const baseline =
      this.getArchPresets().find((p) => p.id === arch.preset)?.profile ??
      defaultArchProfile(arch.preset);
    const normLayers = (layers: ArchitectureLayer[]) =>
      layers.map((l) => ({
        id: l.id,
        label: l.label,
        role: l.role,
        rank: l.rank ?? 0,
        isCrossCutting: Boolean(l.isCrossCutting),
        pathPatterns: l.pathPatterns ?? [],
      }));
    const normRules = (rules: ArchitectureCallRule[]) =>
      rules.map((r) => ({ from: r.from, to: r.to, mode: r.mode }));
    const conflicts: string[] = [];
    if (canonicalStr(normLayers(arch.layers)) !== canonicalStr(normLayers(baseline.layers))) {
      conflicts.push(`layers differ from preset "${arch.preset}"`);
    }
    if (canonicalStr(normRules(arch.callRules)) !== canonicalStr(normRules(baseline.callRules))) {
      conflicts.push(`callRules differ from preset "${arch.preset}"`);
    }
    if (
      canonicalStr(arch.volatilityAxes) !== canonicalStr(baseline.volatilityAxes)
    ) {
      conflicts.push(`volatilityAxes differ from preset "${arch.preset}"`);
    }
    if (canonicalStr(arch.coreUseCases) !== canonicalStr(baseline.coreUseCases)) {
      conflicts.push(`coreUseCases differ from preset "${arch.preset}"`);
    }
    return conflicts;
  }

  private detectProcStructuralConflicts(proc: ProcessProfile | null): string[] {
    if (!proc) return [];
    const baseline =
      this.getProcPresets().find((p) => p.id === proc.preset)?.profile ??
      defaultProcessProfile(proc.preset);
    const conflicts: string[] = [];
    if (canonicalStr(proc.phases) !== canonicalStr(baseline.phases)) {
      conflicts.push(`phases differ from preset "${proc.preset}"`);
    }
    return conflicts;
  }

  private applyArchPresetLocally(
    targetId: ArchitecturePresetId,
    mode: "replace" | "reset-all" | "customize"
  ): void {
    const presetDef =
      this.getArchPresets().find((p) => p.id === targetId) ??
      FALLBACK_ARCH_PRESETS.find((p) => p.id === targetId);
    if (!presetDef) return;

    if (mode === "customize" && this.draftArch) {
      this.draftArch.preset = "custom";
      this.pendingArchPreset = "custom";
      this.markDirty();
      this.statusToast = {
        kind: "info",
        text: 'Forked current customized rules into preset "custom".',
      };
      this.render();
      return;
    }

    const next = cloneJson(presetDef.profile);
    if (mode !== "reset-all" && this.draftArch) {
      if (this.draftArch.fitnessFunctions) {
        next.fitnessFunctions = cloneJson(this.draftArch.fitnessFunctions);
      }
      if (this.draftArch.runtimeVerification) {
        next.runtimeVerification = cloneJson(this.draftArch.runtimeVerification);
      }
      if (this.draftArch.companions) {
        next.companions = cloneJson(this.draftArch.companions);
      }
      if (this.draftArch.glossary) {
        next.glossary = cloneJson(this.draftArch.glossary);
      }
      const nextLayerIds = new Set(next.layers.map((l) => l.id));
      const compatAxes = this.draftArch.volatilityAxes.filter((ax) =>
        nextLayerIds.has(ax.encapsulatedByLayer)
      );
      if (compatAxes.length > 0) {
        next.volatilityAxes = cloneJson(compatAxes);
      }
      const oldPresetBuiltInIds = new Set(
        (
          this.getArchPresets().find((p) => p.id === this.draftArch?.preset)
            ?.profile.invariants ?? []
        ).map((i) => i.id)
      );
      const customInvs = this.draftArch.invariants.filter(
        (i) => !oldPresetBuiltInIds.has(i.id)
      );
      for (const ci of customInvs) {
        if (!next.invariants.some((ni) => ni.id === ci.id)) {
          next.invariants.push(cloneJson(ci));
        }
      }
    }

    this.draftArch = next;
    this.pendingArchPreset = targetId;
    this.selectedLayer = null;
    this.markDirty();
    this.statusToast = {
      kind: "info",
      text: `Staged "${presetDef.label}" architecture preset. Save & Sync to apply to .agent-team/team.yaml.`,
    };
    this.render();
  }

  private applyProcPresetLocally(
    targetId: ProcessPresetId,
    mode: "replace" | "reset-all"
  ): void {
    const presetDef =
      this.getProcPresets().find((p) => p.id === targetId) ??
      FALLBACK_PROCESS_PRESETS.find((p) => p.id === targetId);
    if (!presetDef) return;

    const next = cloneJson(presetDef.profile);
    if (mode !== "reset-all" && this.draftProc) {
      if (this.draftProc.adr && next.adr) {
        next.adr.directory = this.draftProc.adr.directory;
      }
      if (this.draftProc.standardsDiscovery && next.standardsDiscovery) {
        next.standardsDiscovery = cloneJson(this.draftProc.standardsDiscovery);
      }
      if (this.draftProc.volatilityAudit) {
        next.volatilityAudit = cloneJson(this.draftProc.volatilityAudit);
      }
      if (this.draftProc.projectDesign !== undefined) {
        const priorBaseline =
          (
            this.getProcPresets().find((p) => p.id === this.draftProc?.preset)
              ?.profile ?? defaultProcessProfile(this.draftProc.preset)
          ).projectDesign;
        const normPd = (pd: ProcessProjectDesign) => ({
          enabled: Boolean(pd.enabled),
          showCriticalPath: pd.showCriticalPath !== false,
          earnedValue: pd.earnedValue !== false,
          bottleneckThreshold: pd.bottleneckThreshold ?? 3,
        });
        if (
          !priorBaseline ||
          canonicalStr(normPd(this.draftProc.projectDesign)) !==
            canonicalStr(normPd(priorBaseline))
        ) {
          next.projectDesign = cloneJson(this.draftProc.projectDesign);
        }
      }
    }

    this.draftProc = next;
    this.pendingProcPreset = targetId;
    this.markDirty();
    this.statusToast = {
      kind: "info",
      text: `Staged "${presetDef.label}" process preset. Save & Sync to apply.`,
    };
    this.render();
  }

  private buildPatchPayload(opts?: {
    sync?: boolean;
    confirmOverwrite?: boolean;
    resetAll?: boolean;
  }): PatchTeamMethodologyRequest {
    const confirmOverwrite =
      opts?.confirmOverwrite ?? this.confirmedLocalOverwrite;
    const resetAll = opts?.resetAll ?? this.confirmedLocalResetAll;
    const payload: PatchTeamMethodologyRequest = {
      project: this.projectId || undefined,
      workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
      sync: opts?.sync ?? true,
    };

    if (this.pendingArchPreset) {
      payload.applyArchitecturePreset = {
        preset: this.pendingArchPreset,
        confirmOverwrite: Boolean(confirmOverwrite),
        resetAll: Boolean(resetAll),
      };
    }
    if (this.pendingProcPreset) {
      payload.applyProcessPreset = {
        preset: this.pendingProcPreset,
        confirmOverwrite: Boolean(confirmOverwrite),
        resetAll: Boolean(resetAll),
      };
    }

    if (!resetAll) {
      if (this.draftArch) {
        const archCopy = cloneJson(this.draftArch) as unknown as ArchitectureProfilePatch;
        if (archCopy.fitnessFunctions) {
          const ff: FitnessFunctionsPatch = { ...archCopy.fitnessFunctions };
          if (!ff.command) ff.command = null;
          if (!ff.baselineFile) ff.baselineFile = null;
          if (!ff.wireIntoCheckpoint) ff.wireIntoCheckpoint = null;
          archCopy.fitnessFunctions = ff;
        }
        payload.architecture = archCopy;
      }
      if (this.draftProc) {
        payload.process = cloneJson(this.draftProc);
      }
    }

    return payload;
  }

  public async saveChanges(
    sync: boolean,
    opts?: { confirmOverwrite?: boolean; resetAll?: boolean }
  ): Promise<void> {
    if (this.saving) return;
    if (this.embedScope.mcpAppMode) {
      this.statusToast = {
        kind: "error",
        text: "Methodology updates are read-only in MCP App mode. Run `agent-studio methodology apply-preset` or `set` in terminal.",
      };
      this.render();
      return;
    }

    this.saving = true;
    this.dialog
      ?.querySelectorAll<HTMLButtonElement>("[data-pa-conflict-action]")
      .forEach((b) => {
        b.disabled = true;
      });
    this.statusToast = {
      kind: "info",
      text: sync
        ? "Saving methodology to .agent-team/team.yaml & syncing IDEs…"
        : "Saving methodology to .agent-team/team.yaml…",
    };
    this.render();

    try {
      const payload = this.buildPatchPayload({
        sync,
        confirmOverwrite: opts?.confirmOverwrite,
        resetAll: opts?.resetAll,
      });
      const res = await patchTeamMethodology(payload, {
        project: this.projectId || undefined,
        workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
        embed: this.embedScope.embedMode,
      });
      this.conflictModalState = null;
      if (this.dialog?.open) this.dialog.close();

      if (this.snapshot) {
        this.snapshot = {
          ...this.snapshot,
          configured: res.configured,
          architecture: res.architecture,
          process: res.process,
          fitness: res.fitness,
          appmap: res.appmap,
          ...(res.companions ? { companions: res.companions } : {}),
          ...(res.glossaryStatus ? { glossaryStatus: res.glossaryStatus } : {}),
          ...(res.builtinLayerScan !== undefined
            ? { builtinLayerScan: res.builtinLayerScan }
            : {}),
          ...(res.builtinLayerScanError !== undefined
            ? { builtinLayerScanError: res.builtinLayerScanError }
            : {}),
          callChainValidation: res.callChainValidation,
          compiledPreview: res.compiledPreview,
        };
      }
      this.latestLayerScan =
        res.builtinLayerScan !== undefined
          ? res.builtinLayerScan
          : this.latestLayerScan;
      this.latestLayerScanError =
        res.builtinLayerScanError !== undefined
          ? res.builtinLayerScanError
          : this.latestLayerScanError;
      if (res.glossaryStatus) {
        this.latestGlossaryStatus = res.glossaryStatus;
      }
      this.draftArch = res.architecture ? cloneJson(res.architecture) : null;
      this.draftProc = res.process ? cloneJson(res.process) : null;
      this.pendingArchPreset = null;
      this.pendingProcPreset = null;
      this.confirmedLocalOverwrite = false;
      this.confirmedLocalResetAll = false;
      this.dirtyCount = 0;
      this.onDirtyChange?.(false);

      const warnText =
        res.warnings && res.warnings.length > 0
          ? ` Warnings: ${res.warnings.join("; ")}`
          : "";
      const targetDesc = sync
        ? getSaveAndSyncLabel(this.embedScope).replace("Save & Sync ", "")
        : ".agent-team/team.yaml";
      this.statusToast = {
        kind: "ok",
        text: `Saved & ${sync ? `synced ${targetDesc}` : "updated manifest"} (${res.compiledPreview.chars}/${res.compiledPreview.maxChars} chars, ~${res.compiledPreview.estTokens} tok).${warnText}`,
      };
      await this.onSaved?.();
    } catch (err) {
      if (isMethodologyConflictError(err)) {
        this.statusToast = null;
        this.openConflictDialog({
          title: "Confirm Preset Overwrite (409 Conflict)",
          conflicts: err.conflicts,
          kind: "server",
          targetArchPreset: this.pendingArchPreset ?? undefined,
          targetProcPreset: this.pendingProcPreset ?? undefined,
          syncOnConfirm: sync,
        });
      } else {
        this.conflictModalState = null;
        if (this.dialog?.open) this.dialog.close();
        this.statusToast = {
          kind: "error",
          text: err instanceof Error ? err.message : String(err),
        };
      }
    } finally {
      this.saving = false;
      this.dialog
        ?.querySelectorAll<HTMLButtonElement>("[data-pa-conflict-action]")
        .forEach((b) => {
          b.disabled = false;
        });
      this.render();
    }
  }

  private async initializeFromOnboarding(
    archPreset: ArchitecturePresetId,
    procPreset: ProcessPresetId
  ): Promise<void> {
    if (this.saving || this.embedScope.mcpAppMode) return;
    this.saving = true;
    this.statusToast = {
      kind: "info",
      text: `Initializing ${archPreset} + ${procPreset} profile…`,
    };
    this.render();
    try {
      const res = await patchTeamMethodology(
        {
          project: this.projectId || undefined,
          workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
          sync: true,
          applyArchitecturePreset: { preset: archPreset, confirmOverwrite: false },
          applyProcessPreset: { preset: procPreset, confirmOverwrite: false },
        },
        {
          project: this.projectId || undefined,
          workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
          embed: this.embedScope.embedMode,
        }
      );
      if (this.snapshot) {
        this.snapshot = {
          ...this.snapshot,
          configured: res.configured,
          architecture: res.architecture,
          process: res.process,
          fitness: res.fitness,
          appmap: res.appmap,
          ...(res.companions ? { companions: res.companions } : {}),
          ...(res.glossaryStatus ? { glossaryStatus: res.glossaryStatus } : {}),
          ...(res.builtinLayerScan !== undefined
            ? { builtinLayerScan: res.builtinLayerScan }
            : {}),
          ...(res.builtinLayerScanError !== undefined
            ? { builtinLayerScanError: res.builtinLayerScanError }
            : {}),
          callChainValidation: res.callChainValidation,
          compiledPreview: res.compiledPreview,
        };
      }
      this.latestLayerScan = res.builtinLayerScan ?? null;
      this.latestLayerScanError = res.builtinLayerScanError ?? null;
      this.latestGlossaryStatus = res.glossaryStatus ?? null;
      this.draftArch = res.architecture ? cloneJson(res.architecture) : null;
      this.draftProc = res.process ? cloneJson(res.process) : null;
      this.dirtyCount = 0;
      this.onDirtyChange?.(false);
      this.statusToast = {
        kind: "ok",
        text: `Initialized "${archPreset}" + "${procPreset}" and synced IDE rules.`,
      };
      await this.onSaved?.();
    } catch (err) {
      this.statusToast = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private openConflictDialog(state: NonNullable<TeamMethodologyPanel["conflictModalState"]>): void {
    this.conflictModalState = state;
    if (!this.dialog) return;

    const titleEl = this.dialog.querySelector<HTMLElement>("#paDialogTitle");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-pa-dlg-body]");
    if (titleEl) titleEl.textContent = state.title;
    if (!bodyEl) return;

    const targetLabel = [
      state.targetArchPreset ? `arch=${state.targetArchPreset}` : "",
      state.targetProcPreset ? `process=${state.targetProcPreset}` : "",
    ]
      .filter(Boolean)
      .join(", ");

    const conflictsList =
      state.conflicts.length > 0
        ? `<ul class="pa-conflict-list">${state.conflicts.map((c) => `<li>${escHtml(c)}</li>`).join("")}</ul>`
        : `<p class="muted">Custom rules differ from the current preset baseline.</p>`;

    bodyEl.innerHTML = `
      <div class="pa-confirm-banner" role="alert">
        <div>
          <strong>CUSTOM_RULES_OVERWRITE_REQUIRED</strong>
          ${targetLabel ? `<span class="muted"> — target: <code>${escHtml(targetLabel)}</code></span>` : ""}
        </div>
        <p style="margin:0;">Applying a preset replaces customized structural definitions. Review conflicts below:</p>
        ${conflictsList}
      </div>
      <div class="pa-confirm-actions">
        <button type="button" class="as-btn" data-pa-conflict-action="cancel" autofocus>Cancel</button>
        ${
          state.kind === "local" && state.targetArchPreset
            ? `<button type="button" class="as-btn" data-pa-conflict-action="customize">Fork as Custom (Keep Edits)</button>`
            : ""
        }
        <button type="button" class="as-btn as-btn--primary" data-pa-conflict-action="overwrite">Confirm Overwrite</button>
        <button type="button" class="as-btn as-btn--danger" data-pa-conflict-action="reset-all">Reset All</button>
      </div>
    `;

    bodyEl
      .querySelectorAll<HTMLButtonElement>("[data-pa-conflict-action]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const action = btn.dataset.paConflictAction;
          if (!action || action === "cancel") {
            this.dialog?.close();
            return;
          }
          if (state.kind === "local") {
            this.dialog?.close();
            if (action === "customize" && state.targetArchPreset) {
              this.applyArchPresetLocally(state.targetArchPreset, "customize");
            } else if (state.targetArchPreset) {
              this.confirmedLocalOverwrite = true;
              this.confirmedLocalResetAll = action === "reset-all";
              this.applyArchPresetLocally(
                state.targetArchPreset,
                action === "reset-all" ? "reset-all" : "replace"
              );
            } else if (state.targetProcPreset) {
              this.confirmedLocalOverwrite = true;
              this.confirmedLocalResetAll = action === "reset-all";
              this.applyProcPresetLocally(
                state.targetProcPreset,
                action === "reset-all" ? "reset-all" : "replace"
              );
            }
            return;
          }

          // Server 409 retry with confirmOverwrite: true
          const syncFlag = state.syncOnConfirm ?? true;
          const resetAll = action === "reset-all";
          void this.saveChanges(syncFlag, {
            confirmOverwrite: true,
            resetAll,
          });
        });
      });

    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  private openRulePickerSheet(fromId: string, toId: string): void {
    if (!this.dialog || !this.draftArch) return;
    const current = resolveCallRuleMode(this.draftArch, fromId, toId);
    const titleEl = this.dialog.querySelector<HTMLElement>("#paDialogTitle");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-pa-dlg-body]");
    if (titleEl) titleEl.textContent = `Call Rule: ${fromId} -> ${toId}`;
    if (!bodyEl) return;

    bodyEl.innerHTML = `
      <p class="muted" style="margin:0;">Select <code>CallRuleMode</code> from <strong>${escHtml(fromId)}</strong> to <strong>${escHtml(toId)}</strong>:</p>
      <div class="pa-list-stack">
        ${CALL_RULE_ORDER.map((rKey) => {
          const m = CALL_RULE_META[rKey];
          const tagCls =
            rKey === "allowed"
              ? "as-tag--live"
              : rKey === "async"
                ? "as-tag--wait"
                : rKey === "events"
                  ? "as-tag--think"
                  : "as-tag--err";
          return `
            <button type="button" class="pa-preset-btn" data-pa-pick-rule="${escHtml(rKey)}" aria-pressed="${current === rKey ? "true" : "false"}">
              <span class="pa-preset-name">
                <span>${m.symbol} ${escHtml(m.label)}</span>
                <span class="as-tag ${tagCls}">${escHtml(m.short)}</span>
              </span>
              <span class="pa-preset-sub">${escHtml(m.desc)}</span>
            </button>
          `;
        }).join("")}
      </div>
    `;

    bodyEl
      .querySelectorAll<HTMLButtonElement>("[data-pa-pick-rule]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const chosen = btn.dataset.paPickRule as CallRuleMode | undefined;
          this.dialog?.close();
          if (chosen && this.draftArch) {
            this.draftArch.callRules = setExactCallRuleOnProfile(
              this.draftArch,
              fromId,
              toId,
              chosen
            );
            this.markDirty();
            this.render(
              `[data-pa-matrix-from="${escapeCssAttrValue(fromId)}"][data-pa-matrix-to="${escapeCssAttrValue(toId)}"]`
            );
          }
        });
      });

    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  private openFullPreviewDialog(): void {
    if (!this.dialog) return;
    const compiled = buildCompiledPreviewDraft(this.draftArch, this.draftProc);
    const yamlLines = buildYamlPreviewLines(
      this.projectId || this.snapshot?.projectId || "workspace",
      this.draftArch,
      this.draftProc
    );
    const payloadText = JSON.stringify(
      this.buildPatchPayload({ sync: true }),
      null,
      2
    );
    const titleEl = this.dialog.querySelector<HTMLElement>("#paDialogTitle");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-pa-dlg-body]");
    if (titleEl) titleEl.textContent = "Compiled Output & YAML Diff Preview";
    if (!bodyEl) return;

    bodyEl.innerHTML = `
      <div class="pa-item-row">
        <strong>.agent-team/team.yaml</strong>
        <div class="pa-code-box" role="region" tabindex="0" aria-label="team.yaml diff preview">
          <pre>${yamlLines
            .map(
              (l) =>
                `<span class="${l.cls}">${l.cls === "diff-add" ? "+ " : "  "}${escHtml(l.text)}</span>`
            )
            .join("")}</pre>
        </div>
      </div>
      <div class="pa-item-row">
        <strong>Compiled Profile (${compiled.chars}/${compiled.maxChars} chars · ~${compiled.estTokens} tok)</strong>
        <div class="pa-code-box" role="region" tabindex="0" aria-label="Compiled AGENTS.md rules preview">
          <pre>${escHtml(compiled.markdown || "(No methodology profile configured)")}</pre>
        </div>
      </div>
      <div class="pa-item-row">
        <strong>PATCH /api/team/methodology Payload</strong>
        <div class="pa-code-box" role="region" tabindex="0" aria-label="REST PATCH payload preview">
          <pre>${escHtml(payloadText)}</pre>
        </div>
      </div>
    `;
    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  private openCodegenOverwriteDialog(
    format: FitnessCodegenFormatInput,
    targetPath: string,
    reason: string
  ): void {
    this.codegenOverwriteState = { format, path: targetPath, reason };
    if (!this.dialog) return;

    const titleEl = this.dialog.querySelector<HTMLElement>("#paDialogTitle");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-pa-dlg-body]");
    if (titleEl) titleEl.textContent = "Confirm Linter Config Overwrite (409)";
    if (!bodyEl) return;

    bodyEl.innerHTML = `
      <div class="pa-confirm-banner" role="alert">
        <div><strong>FITNESS_CONFIG_OVERWRITE_REQUIRED</strong></div>
        <p style="margin:0;">Target path: <code>${escHtml(targetPath)}</code></p>
        <p style="margin:0;">${escHtml(reason || "An unmanaged or modified configuration already exists at this path.")}</p>
      </div>
      <div class="pa-confirm-actions">
        <button type="button" class="as-btn" data-pa-codegen-cancel autofocus>Cancel</button>
        <button type="button" class="as-btn as-btn--danger" data-pa-codegen-force>Overwrite (--force)</button>
      </div>
    `;

    bodyEl.querySelector("[data-pa-codegen-cancel]")?.addEventListener("click", () => {
      this.dialog?.close();
    });
    const forceBtn = bodyEl.querySelector<HTMLButtonElement>("[data-pa-codegen-force]");
    forceBtn?.addEventListener("click", () => {
      forceBtn.disabled = true;
      void this.handleGenerateFitnessConfig({ format, dryRun: false, force: true });
    });

    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  private openCodegenPreviewDialog(res: WriteFitnessConfigResult): void {
    if (!this.dialog) return;
    const titleEl = this.dialog.querySelector<HTMLElement>("#paDialogTitle");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-pa-dlg-body]");
    if (titleEl) titleEl.textContent = `Generated ${res.format} Preview`;
    if (!bodyEl) return;

    bodyEl.innerHTML = `
      <div class="pa-item-row">
        <div class="pa-item-top">
          <div class="pa-item-badges">
            <strong><code>${escHtml(res.outPath)}</code></strong>
            <span class="as-tag as-tag--accent">${escHtml(res.format)}</span>
            <span class="as-tag">${res.ruleCount} forbidden · ${res.asyncOrEventCount} async/event</span>
          </div>
          <span class="muted mono" style="font-size:11px;">sha256:${escHtml(res.hash.slice(0, 12))}</span>
        </div>
        <div class="pa-code-box" role="region" tabindex="0" aria-label="Generated boundary linter config preview">
          <pre>${escHtml(res.content)}</pre>
        </div>
      </div>
      <div class="pa-confirm-actions">
        <button type="button" class="as-btn" data-pa-codegen-preview-close autofocus>Close</button>
        ${
          !this.embedScope.mcpAppMode
            ? `<button type="button" class="as-btn as-btn--primary" data-pa-codegen-preview-write>Write Config</button>`
            : ""
        }
      </div>
    `;

    bodyEl
      .querySelector("[data-pa-codegen-preview-close]")
      ?.addEventListener("click", () => {
        this.dialog?.close();
      });
    bodyEl
      .querySelector("[data-pa-codegen-preview-write]")
      ?.addEventListener("click", () => {
        this.dialog?.close();
        void this.handleGenerateFitnessConfig({
          format: res.format,
          dryRun: false,
          force: false,
        });
      });

    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  private getCompanionCatalog(): readonly CompanionCatalogEntry[] {
    const snapCatalog = this.snapshot?.companions?.catalog;
    return snapCatalog && snapCatalog.length > 0 ? snapCatalog : COMPANION_CATALOG;
  }

  private getEffectiveGlossaryConfig(): ArchitectureGlossary {
    return (
      this.draftArch?.glossary ?? {
        enabled: false,
        path: "docs/GLOSSARY.md",
        maxBytes: 4096,
      }
    );
  }

  private computeDraftGlossaryStatus(): GlossaryStatus {
    const cfg = this.getEffectiveGlossaryConfig();
    const snap = this.latestGlossaryStatus;
    if (!cfg.enabled) {
      return {
        enabled: false,
        path: cfg.path || "docs/GLOSSARY.md",
        exists: snap?.exists ?? false,
        bytes: snap?.bytes ?? 0,
        maxBytes: cfg.maxBytes || 4096,
        status: "disabled",
        warnings: [],
      };
    }
    if (snap && snap.path === cfg.path) {
      const status = !snap.exists
        ? "missing"
        : snap.bytes > (cfg.maxBytes || 4096)
          ? "oversized"
          : "ok";
      return {
        ...snap,
        enabled: true,
        maxBytes: cfg.maxBytes || 4096,
        status,
      };
    }
    return {
      enabled: true,
      path: cfg.path || "docs/GLOSSARY.md",
      exists: false,
      bytes: 0,
      maxBytes: cfg.maxBytes || 4096,
      status: "missing",
      warnings: [],
    };
  }

  private getEffectiveProjectDesignConfig(): ProcessProjectDesign {
    return (
      this.draftProc?.projectDesign ?? {
        enabled: false,
        showCriticalPath: true,
        earnedValue: true,
        bottleneckThreshold: 3,
      }
    );
  }

  private async handleRunLayerScan(writeBaseline: boolean): Promise<void> {
    if (this.layerScanBusy || this.embedScope.mcpAppMode) return;
    const seq = this.loadSeq;
    const fitnessCfg = this.draftArch?.fitnessFunctions;
    this.layerScanBusy = true;
    this.statusToast = {
      kind: "info",
      text: writeBaseline
        ? "Scanning architecture layers & writing baseline…"
        : "Running built-in TS/JS layer scan…",
    };
    this.render();
    try {
      const res = await runLayerScan(
        {
          baselineFile: fitnessCfg?.baselineFile,
          writeBaseline,
          mode: fitnessCfg?.mode,
        },
        {
          project: this.projectId || undefined,
          workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
          embed: this.embedScope.embedMode,
        }
      );
      if (seq !== this.loadSeq) return;
      this.latestLayerScan = res.scan;
      this.latestLayerScanError = null;
      if (writeBaseline && res.baselineWritten?.baselineFile && this.draftArch) {
        this.draftArch.fitnessFunctions ??= { mode: "warn", linter: "builtin-ts" };
        if (
          this.draftArch.fitnessFunctions.baselineFile !==
          res.baselineWritten.baselineFile
        ) {
          this.draftArch.fitnessFunctions.baselineFile =
            res.baselineWritten.baselineFile;
          this.markDirty();
        }
      }
      this.statusToast = {
        kind: res.scan.violations.length === 0 ? "ok" : "info",
        text: writeBaseline
          ? `Wrote layer baseline (${res.baselineWritten?.count ?? 0} entries) -> ${res.baselineWritten?.baselineFile ?? "baseline"}; ${res.scan.violations.length} active violation(s).`
          : `Layer scan ${res.scan.status.toUpperCase()}: ${res.scan.violations.length} violation(s) across ${res.scan.scannedFiles} files (${res.scan.baselineSuppressed} suppressed).`,
      };
    } catch (err) {
      if (seq !== this.loadSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.latestLayerScanError = msg;
      this.statusToast = { kind: "error", text: msg };
    } finally {
      this.layerScanBusy = false;
      if (seq === this.loadSeq) {
        this.render(
          writeBaseline ? "[data-pa-write-layer-baseline]" : "[data-pa-run-layer-scan]"
        );
      }
    }
  }

  private async handleGenerateFitnessConfig(opts: {
    format: FitnessCodegenFormatInput;
    dryRun: boolean;
    force: boolean;
  }): Promise<void> {
    if (this.codegenBusy || this.embedScope.mcpAppMode) return;
    const seq = this.loadSeq;
    this.codegenBusy = true;
    this.statusToast = {
      kind: "info",
      text: opts.dryRun
        ? `Previewing boundary linter config (${opts.format})…`
        : `Generating boundary linter config (${opts.format})…`,
    };
    this.render();
    try {
      const res = await generateFitnessConfig(
        {
          format: opts.format,
          dryRun: opts.dryRun,
          force: opts.force,
          confirmOverwrite: opts.force,
        },
        {
          project: this.projectId || undefined,
          workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
          embed: this.embedScope.embedMode,
        }
      );
      if (seq !== this.loadSeq) return;
      this.codegenOverwriteState = null;
      if (this.dialog?.open && !opts.dryRun) {
        this.dialog.close();
      }
      this.lastCodegenResult = res;
      if (opts.dryRun) {
        this.statusToast = null;
        this.openCodegenPreviewDialog(res);
      } else {
        this.statusToast = {
          kind: "ok",
          text: `Boundary config ${res.status}: ${res.outPath} (${res.ruleCount} forbidden rules, ${res.asyncOrEventCount} async/event).`,
        };
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (isFitnessConfigOverwriteError(err)) {
        this.statusToast = null;
        this.openCodegenOverwriteDialog(opts.format, err.path, err.reason);
      } else {
        if (this.dialog?.open) this.dialog.close();
        this.statusToast = {
          kind: "error",
          text: err instanceof Error ? err.message : String(err),
        };
      }
    } finally {
      this.codegenBusy = false;
      if (seq === this.loadSeq) {
        this.render(
          this.dialog?.open
            ? undefined
            : opts.dryRun
              ? "[data-pa-codegen-preview]"
              : "[data-pa-codegen-write]"
        );
      }
    }
  }

  private async handleScaffoldGlossary(): Promise<void> {
    if (this.glossaryBusy || this.embedScope.mcpAppMode) return;
    const seq = this.loadSeq;
    const cfg = this.getEffectiveGlossaryConfig();
    this.glossaryBusy = true;
    this.statusToast = {
      kind: "info",
      text: `Scaffolding ${cfg.path || "docs/GLOSSARY.md"}…`,
    };
    this.render();
    try {
      const res = await scaffoldGlossary(
        { path: cfg.path || "docs/GLOSSARY.md" },
        {
          project: this.projectId || undefined,
          workspace: this.workspace || this.embedScope.lockedWorkspace || undefined,
          embed: this.embedScope.embedMode,
        }
      );
      if (seq !== this.loadSeq) return;
      this.latestGlossaryStatus = res.glossaryStatus;
      if (this.snapshot) {
        this.snapshot.glossaryStatus = res.glossaryStatus;
      }
      this.statusToast = {
        kind: "ok",
        text:
          res.result.status === "skipped_exists"
            ? `Glossary already exists at ${res.result.path} (${res.result.bytes} B).`
            : `Scaffolded glossary at ${res.result.path} (${res.result.bytes} B).`,
      };
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.statusToast = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.glossaryBusy = false;
      if (seq === this.loadSeq) {
        this.render("[data-pa-scaffold-glossary]");
      }
    }
  }

  private renderToastHtml(): string {
    if (!this.statusToast) return "";
    return `
      <div class="team-status-toast ${this.statusToast.kind === "error" ? "is-error" : this.statusToast.kind === "info" ? "is-info" : ""}" role="status" aria-live="polite">
        <span class="team-status-toast-msg">
          ${renderIcon(
            this.statusToast.kind === "error"
              ? "warning"
              : this.statusToast.kind === "ok"
                ? "check"
                : "info",
            { size: 14 }
          )}
          <span>${escHtml(this.statusToast.text)}</span>
        </span>
        <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-dismiss-toast>Dismiss</button>
      </div>
    `;
  }

  private updateDraftMetricsDom(): void {
    const root = this.container;
    if (!root) return;
    const compiled = buildCompiledPreviewDraft(this.draftArch, this.draftProc);
    const tokenPct = Math.min(
      100,
      Math.round((compiled.chars / METHODOLOGY_PREVIEW_MAX_CHARS) * 100)
    );
    const yamlLines = buildYamlPreviewLines(
      this.projectId || this.snapshot?.projectId || "workspace",
      this.draftArch,
      this.draftProc
    );

    const summaryBudget = root.querySelector<HTMLElement>("[data-pa-summary-budget]");
    if (summaryBudget) {
      summaryBudget.textContent = `~${compiled.estTokens} / 450 tok`;
    }

    const dirtyTag = root.querySelector<HTMLElement>("[data-pa-dirty-tag]");
    if (dirtyTag) {
      dirtyTag.className = `as-tag ${this.dirtyCount > 0 ? "as-tag--work" : "as-tag--live"}`;
      dirtyTag.textContent =
        this.dirtyCount > 0
          ? `Unsaved draft (${this.dirtyCount})`
          : "Synced · .agent-team/team.yaml";
    }

    const discardBtn = root.querySelector<HTMLButtonElement>("[data-pa-discard]");
    if (discardBtn) {
      discardBtn.disabled = this.dirtyCount === 0 || this.saving;
    }

    const previewBudget = root.querySelector<HTMLElement>("[data-pa-preview-budget]");
    if (previewBudget) {
      previewBudget.className = `as-tag ${compiled.chars > 1650 ? "as-tag--work" : "as-tag--live"}`;
      previewBudget.textContent = `${compiled.chars}/${compiled.maxChars} chars (~${compiled.estTokens} tok)`;
    }

    const previewBar = root.querySelector<HTMLElement>("[data-pa-preview-bar]");
    if (previewBar) {
      previewBar.className = `pa-token-fill ${compiled.chars > 1650 ? "is-warn" : ""}`;
      previewBar.style.width = `${tokenPct}%`;
    }

    const previewTok = root.querySelector<HTMLElement>("[data-pa-preview-token-lbl]");
    if (previewTok) {
      previewTok.textContent = `~${compiled.estTokens} tok`;
    }

    const glossaryStatusEl = root.querySelector<HTMLElement>("[data-pa-glossary-status-pill]");
    if (glossaryStatusEl) {
      const gs = this.computeDraftGlossaryStatus();
      glossaryStatusEl.className = `pa-glossary-pill is-${gs.status}`;
      glossaryStatusEl.textContent = gs.exists
        ? `${gs.status} · ${gs.bytes} / ${gs.maxBytes} B`
        : gs.status;
    }

    const previewBox = root.querySelector<HTMLElement>("[data-pa-preview-box]");
    if (previewBox) {
      previewBox.innerHTML =
        this.previewTab === "yaml"
          ? `<pre>${yamlLines.map((l) => `<span class="${l.cls}">${l.cls === "diff-add" ? "+ " : "  "}${escHtml(l.text)}</span>`).join("")}</pre>`
          : this.previewTab === "rules"
            ? `<pre>${escHtml(compiled.markdown || "(No methodology profile configured)")}</pre>`
            : `<pre>${escHtml(JSON.stringify(this.buildPatchPayload({ sync: true }), null, 2))}</pre>`;
    }
  }

  private renderLayerSvg(arch: ArchitectureProfile): string {
    const { primary, crossCutting, all } = getOrderedArchitectureLayers(arch.layers);
    if (all.length === 0) {
      return `<div class="muted" style="font-size:12px;">No layers declared in this custom architecture yet.</div>`;
    }
    const cross = crossCutting[0] ?? null;
    const activeLayer = this.selectedLayer;
    const W = 540;
    const layerW = cross ? 368 : 498;
    const startX = 16;
    const rowH = 44;
    const rowGap = 12;
    const topPad = 14;
    const rowsCount = Math.max(primary.length, 1);
    const totalH = topPad * 2 + rowsCount * rowH + Math.max(0, rowsCount - 1) * rowGap;

    const nodePos: Record<
      string,
      { x: number; y: number; w: number; h: number; cx: number; cy: number }
    > = {};

    const boxesSvg = primary
      .map((layer, idx) => {
        const y = topPad + idx * (rowH + rowGap);
        nodePos[layer.id] = {
          x: startX,
          y,
          w: layerW,
          h: rowH,
          cx: startX + layerW / 2,
          cy: y + rowH / 2,
        };
        const isSel = activeLayer === layer.id;
        const dimmed =
          Boolean(activeLayer) &&
          !isSel &&
          resolveCallRuleMode(arch, activeLayer!, layer.id) === "forbidden";
        const safeRole = SAFE_LAYER_ROLES.has(layer.role) ? layer.role : "domain";
        const safeRank = Number.isFinite(Number(layer.rank)) ? Number(layer.rank) : idx;
        const fill = `var(--role-${safeRole}-bg, var(--surface-2))`;
        const stroke = isSel
          ? "var(--focus-ring)"
          : `var(--role-${safeRole}-bd, var(--border-strong))`;
        return `
          <g class="pa-layer-box" tabindex="0" role="button" aria-label="Inspect ${escHtml(layer.label)} (${escHtml(safeRole)})" aria-pressed="${isSel ? "true" : "false"}" data-pa-svg-layer="${escHtml(layer.id)}" opacity="${dimmed ? "0.52" : "1"}">
            <rect x="${startX}" y="${y}" width="${layerW}" height="${rowH}" rx="7" fill="${fill}" stroke="${stroke}" stroke-width="${isSel ? "2.4" : "1.35"}" />
            <text x="${startX + 12}" y="${y + 18}" fill="var(--text-primary)" font-size="13" font-weight="700" font-family="var(--font-sans)">${escHtml(layer.label)}</text>
            <text x="${startX + 12}" y="${y + 33}" fill="var(--text-secondary)" font-size="10.8" font-family="var(--font-sans)">${escHtml(trunc(layer.description || safeRole, 54))}</text>
            <text x="${startX + layerW - 10}" y="${y + 18}" text-anchor="end" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">rank ${escHtml(String(safeRank))}</text>
          </g>
        `;
      })
      .join("");

    let crossSvg = "";
    if (cross) {
      const ux = startX + layerW + 18;
      const uw = W - ux - 14;
      const uh = rowsCount * rowH + Math.max(0, rowsCount - 1) * rowGap;
      nodePos[cross.id] = {
        x: ux,
        y: topPad,
        w: uw,
        h: uh,
        cx: ux + uw / 2,
        cy: topPad + uh / 2,
      };
      const isSel = activeLayer === cross.id;
      crossSvg = `
        <g class="pa-layer-box" tabindex="0" role="button" aria-label="Inspect ${escHtml(cross.label)} cross-cutting layer" aria-pressed="${isSel ? "true" : "false"}" data-pa-svg-layer="${escHtml(cross.id)}">
          <rect x="${ux}" y="${topPad}" width="${uw}" height="${uh}" rx="8" fill="var(--role-crosscutting-bg)" stroke="${isSel ? "var(--focus-ring)" : "var(--role-crosscutting-bd)"}" stroke-width="${isSel ? "2.4" : "1.4"}" stroke-dasharray="5 3" />
          <text x="${ux + uw / 2}" y="${topPad + 28}" text-anchor="middle" fill="var(--text-primary)" font-size="13" font-weight="700" font-family="var(--font-sans)">${escHtml(cross.label)}</text>
          <text x="${ux + uw / 2}" y="${topPad + 47}" text-anchor="middle" fill="var(--text-secondary)" font-size="10.5" font-family="var(--font-sans)">Cross-Cutting</text>
          <text x="${ux + uw / 2}" y="${topPad + 63}" text-anchor="middle" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">rank ${escHtml(String(Number.isFinite(Number(cross.rank)) ? Number(cross.rank) : 99))}</text>
        </g>
      `;
    }

    const arcs: string[] = [];
    all.forEach((fromLayer, fi) => {
      all.forEach((toLayer, ti) => {
        if (fromLayer.id === toLayer.id) return;
        const mode = resolveCallRuleMode(arch, fromLayer.id, toLayer.id);
        const show = activeLayer
          ? fromLayer.id === activeLayer
          : mode !== "forbidden";
        if (!show || (!activeLayer && mode === "forbidden")) return;
        const p1 = nodePos[fromLayer.id];
        const p2 = nodePos[toLayer.id];
        if (!p1 || !p2) return;

        let color = "var(--status-live-dot)";
        let dash = "";
        let marker = "url(#paArrowAllow)";
        if (mode === "async") {
          color = "var(--status-wait-dot)";
          dash = "5 4";
          marker = "url(#paArrowAsync)";
        } else if (mode === "events") {
          color = "var(--status-think-dot)";
          dash = "2 3";
          marker = "url(#paArrowEvent)";
        } else if (mode === "forbidden") {
          color = "var(--status-err-dot)";
          dash = "3 3";
          marker = "url(#paArrowDeny)";
        }

        if (cross && toLayer.id === cross.id) {
          arcs.push(
            `<line x1="${p1.x + p1.w}" y1="${p1.cy}" x2="${p2.x - 3}" y2="${p1.cy}" stroke="${color}" stroke-width="${activeLayer ? 2 : 1.4}" stroke-dasharray="${dash}" marker-end="${marker}" opacity="${activeLayer ? 0.95 : 0.7}" />`
          );
        } else if (cross && fromLayer.id === cross.id) {
          arcs.push(
            `<line x1="${p1.x}" y1="${p2.cy}" x2="${p2.x + p2.w + 3}" y2="${p2.cy}" stroke="${color}" stroke-width="1.8" stroke-dasharray="${dash}" marker-end="${marker}" opacity="0.9" />`
          );
        } else {
          const adj = Math.abs(ti - fi) === 1;
          if (adj && ti > fi) {
            const x = p1.cx + (fi % 2 === 0 ? -24 : 24);
            arcs.push(
              `<line x1="${x}" y1="${p1.y + p1.h}" x2="${x}" y2="${p2.y - 3}" stroke="${color}" stroke-width="2" stroke-dasharray="${dash}" marker-end="${marker}" />`
            );
          } else if (adj && ti < fi) {
            const x = p1.cx + 78;
            arcs.push(
              `<line x1="${x}" y1="${p1.y}" x2="${x}" y2="${p2.y + p2.h + 3}" stroke="${color}" stroke-width="1.8" stroke-dasharray="${dash}" marker-end="${marker}" />`
            );
          } else {
            const xEdge = p1.x + p1.w - Math.min((fi + ti) * 14 + 28, 120);
            const bendX = xEdge + (ti > fi ? 22 : -22);
            const y1 = ti > fi ? p1.y + p1.h : p1.y;
            const y2 = ti > fi ? p2.y - 3 : p2.y + p2.h + 3;
            arcs.push(
              `<path d="M ${xEdge} ${y1} Q ${bendX} ${(y1 + y2) / 2} ${xEdge} ${y2}" fill="none" stroke="${color}" stroke-width="${activeLayer ? 2 : 1.5}" stroke-dasharray="${dash}" marker-end="${marker}" opacity="0.88" />`
            );
          }
        }
      });
    });

    return `
      <div class="pa-svg-wrap" role="region" tabindex="0" aria-label="Interactive closed-layer architecture diagram">
        <svg class="pa-arch-svg" viewBox="0 0 ${W} ${totalH}">
          <defs>
            <marker id="paArrowAllow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--status-live-dot)" /></marker>
            <marker id="paArrowAsync" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--status-wait-dot)" /></marker>
            <marker id="paArrowEvent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--status-think-dot)" /></marker>
            <marker id="paArrowDeny" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 1 1 L 9 9 M 9 1 L 1 9" stroke="var(--status-err-dot)" stroke-width="2" fill="none" /></marker>
          </defs>
          ${boxesSvg}${crossSvg}${arcs.join("")}
        </svg>
      </div>
      <div class="pa-legend-row" aria-label="Diagram legend">
        <span class="pa-legend-item"><span class="pa-legend-swatch is-allow"></span> allowed</span>
        <span class="pa-legend-item"><span class="pa-legend-swatch is-async"></span> async</span>
        <span class="pa-legend-item"><span class="pa-legend-swatch is-event"></span> events</span>
        <span class="pa-legend-item"><span class="pa-legend-swatch is-deny"></span> forbidden ${activeLayer ? `(focus: ${escHtml(activeLayer)})` : "(click layer to inspect)"}</span>
        ${activeLayer ? `<button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-clear-layer>Clear focus</button>` : ""}
      </div>
    `;
  }

  private renderCallMatrix(arch: ArchitectureProfile, readOnly: boolean): string {
    const { all } = getOrderedArchitectureLayers(arch.layers);
    if (all.length === 0) return "";
    const headers = all
      .map((l) => `<th scope="col">${escHtml(l.label)}</th>`)
      .join("");
    const rows = all
      .map((from) => {
        const rowHi = this.selectedLayer === from.id ? "is-highlighted" : "";
        const cells = all
          .map((to) => {
            const mode = resolveCallRuleMode(arch, from.id, to.id);
            const meta = CALL_RULE_META[mode];
            const selfMarker = from.id === to.id ? " (self)" : "";
            return `
              <td>
                <button
                  type="button"
                  class="pa-cell-btn ${meta.cls}"
                  data-pa-matrix-cell="1"
                  data-pa-matrix-from="${escHtml(from.id)}"
                  data-pa-matrix-to="${escHtml(to.id)}"
                  aria-label="${escHtml(from.id)} to ${escHtml(to.id)}${selfMarker}: ${escHtml(meta.label)}. Click to change."
                  title="${escHtml(from.id)} -> ${escHtml(to.id)}: ${escHtml(meta.label)}"
                  ${readOnly ? "disabled" : ""}
                ><span aria-hidden="true">${meta.symbol}</span><span>${meta.short}</span></button>
              </td>
            `;
          })
          .join("");
        return `<tr class="${rowHi}"><th scope="row">${escHtml(from.label)}</th>${cells}</tr>`;
      })
      .join("");

    return `
      <div class="pa-matrix-scroll" role="region" tabindex="0" aria-label="Dependency call-rule matrix">
        <table class="pa-matrix-table">
          <thead><tr><th class="is-corner" scope="col">from \\ to</th>${headers}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  private renderOnboardingState(): string {
    const isMcp = Boolean(this.embedScope.mcpAppMode);
    const archPresets = this.getArchPresets();
    const procPresets = this.getProcPresets();
    const cliCmd = `npx agent-studio methodology apply-preset --arch ${this.onboardingArchPreset} --process ${this.onboardingProcPreset} --sync`;
    const initBtnLabel =
      this.embedScope.embedMode && this.embedScope.lockedIde
        ? `Initialize Profile & Sync ${getIdeMeta(this.embedScope.lockedIde).label}`
        : "Initialize Profile & Sync IDEs";

    return `
      <div class="pa-onboarding-scroll">
        <section class="pa-onboarding-card" role="region" aria-label="Configure Process and Architecture Profile">
          <div class="pa-card-head">
            <div class="pa-card-title-wrap">
              <span class="as-tag as-tag--accent">Optional Profile</span>
              <h3>Configure Process &amp; Architecture Profile</h3>
            </div>
          </div>
          ${this.renderToastHtml()}
          <p class="muted" style="margin:0;">
            This workspace has <code>.agent-team/team.yaml</code> without an explicit <code>architecture</code> or <code>process</code> block. Choose built-in presets below to unlock closed-layer call rules, volatility axes, tiered ceremony rigor, and fitness checks—or leave unconfigured for lightweight repos.
          </p>

          ${
            isMcp
              ? `
                <div class="mi-mcp-banner" role="note">
                  <div class="mi-mcp-copy">
                    <strong>Read-Only MCP App Mode</strong>
                    <span class="muted">Methodology updates are read-only in MCP App mode. Initialize in terminal:</span>
                  </div>
                  <div class="mi-cli-row">
                    <div class="team-code-scroll cp-cmd-scroll" role="region" tabindex="0" aria-label="Initialize methodology CLI command"><code>${escHtml(cliCmd)}</code></div>
                    <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-copy-cli="${escHtml(cliCmd)}">${renderIcon("copy", { size: 13 })} <span>Copy CLI</span></button>
                  </div>
                </div>
              `
              : `
                <div>
                  <div class="pa-subsec-lbl">ARCHITECTURE PRESET</div>
                  <div class="pa-preset-grid" role="group" aria-label="Select initial architecture preset">
                    ${archPresets
                      .map(
                        (p) => `
                          <button type="button" class="pa-preset-btn" data-pa-onboard-arch="${escHtml(p.id)}" aria-pressed="${this.onboardingArchPreset === p.id ? "true" : "false"}">
                            <span class="pa-preset-name">
                              <span>${escHtml(p.label)}</span>
                              ${p.id === "idesign" ? `<span class="as-tag as-tag--live">Recommended</span>` : ""}
                            </span>
                            <span class="pa-preset-sub">${escHtml(p.description)}</span>
                          </button>
                        `
                      )
                      .join("")}
                  </div>
                </div>
                <div>
                  <div class="pa-subsec-lbl">DEVELOPMENT PROCESS PRESET</div>
                  <div class="pa-chip-scroll" role="group" aria-label="Select initial process preset">
                    ${procPresets
                      .map(
                        (p) => `
                          <button type="button" class="pa-chip" data-pa-onboard-proc="${escHtml(p.id)}" aria-pressed="${this.onboardingProcPreset === p.id ? "true" : "false"}">${escHtml(p.label)}</button>
                        `
                      )
                      .join("")}
                  </div>
                </div>
                <div class="pa-onboard-actions">
                  <button type="button" class="as-btn as-btn--primary" data-pa-onboard-init ${this.saving ? "disabled" : ""}>
                    ${this.saving ? "Initializing…" : escHtml(initBtnLabel)}
                  </button>
                  <button type="button" class="as-btn as-btn--ghost" data-pa-onboard-draft ${this.saving ? "disabled" : ""}>
                    Customize Draft First
                  </button>
                </div>
              `
          }
        </section>
      </div>
    `;
  }

  public render(restoreFocusSelector?: string): void {
    if (!this.container) return;
    const savedScroll = captureScrollPositions(this.container);

    if (this.loading && !this.snapshot) {
      this.container.innerHTML = `<div class="view-placeholder">Loading Process &amp; Architecture profile…</div>`;
      return;
    }

    if (this.errorMsg && !this.snapshot) {
      this.container.innerHTML = `
        <div class="pa-onboarding-scroll">
          <div class="pa-onboarding-card">
            <h3>Methodology Profile Unavailable</h3>
            <p class="muted">${escHtml(this.errorMsg)}</p>
            <div><button type="button" class="as-btn as-btn--primary" data-pa-retry-load>Retry</button></div>
          </div>
        </div>
      `;
      this.container
        .querySelector("[data-pa-retry-load]")
        ?.addEventListener("click", () => void this.load(true));
      return;
    }

    if (!this.draftArch && !this.draftProc) {
      this.container.innerHTML = this.renderOnboardingState();
      this.bindOnboardingEvents();
      restoreScrollPositions(this.container, savedScroll);
      if (restoreFocusSelector) {
        this.container.querySelector<HTMLElement>(restoreFocusSelector)?.focus();
      }
      return;
    }

    const isMcp = Boolean(this.embedScope.mcpAppMode);
    const arch = this.draftArch ?? defaultArchProfile("custom");
    const proc = this.draftProc ?? defaultProcessProfile("agile-scrum");
    const archPresets = this.getArchPresets();
    const procPresets = this.getProcPresets();
    const callChainEval = evaluateUseCaseCallChains(arch);
    const compiled = buildCompiledPreviewDraft(this.draftArch, this.draftProc);
    const tokenPct = Math.min(
      100,
      Math.round((compiled.chars / METHODOLOGY_PREVIEW_MAX_CHARS) * 100)
    );
    const yamlLines = buildYamlPreviewLines(
      this.projectId || this.snapshot?.projectId || "workspace",
      this.draftArch,
      this.draftProc
    );
    const fitnessReport = this.snapshot?.fitness;
    const appmapReport = this.snapshot?.appmap;
    const fitnessCfg = arch.fitnessFunctions ?? {
      mode: "off" as FitnessMode,
      linter: "auto" as FitnessLinterId,
    };
    const appmapCfg = arch.runtimeVerification?.appmap ?? {
      enabled: false,
      mode: "off" as const,
      goldTracesDir: "gold_traces",
      configPath: "appmap.yml",
      skills: ["appmap-review", "appmap-analyze"] as const,
    };
    const adrCfg = proc.adr ?? {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    };
    const volCfg = proc.volatilityAudit ?? {
      enabled: false,
      reportMode: "ephemeral-html" as const,
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    };
    const stdCfg = proc.standardsDiscovery ?? {
      mode: "curated-brownfield" as StandardsDiscoveryMode,
      discoveredStandards: [],
      specDirectory: "docs/specs",
    };
    const pdCfg = this.getEffectiveProjectDesignConfig();
    const glossaryCfg = this.getEffectiveGlossaryConfig();
    const glossaryStatus = this.computeDraftGlossaryStatus();
    const companionCatalog = this.getCompanionCatalog();
    const companionTax = computeCompanionContextTax(
      arch.companions,
      companionCatalog
    );
    const taxMeterPct =
      companionTax.totalEstTokens <= 0
        ? 0
        : Math.min(100, Math.max(8, Math.round((companionTax.totalEstTokens / 24000) * 100)));
    const showBuiltinScanControls =
      (fitnessCfg.linter === "builtin-ts" ||
        fitnessReport?.configured?.resolvedLinter === "builtin-ts") &&
      fitnessCfg.mode !== "off";

    const mcpCliCmd = `npx agent-studio methodology apply-preset --arch ${arch.preset} --process ${proc.preset} --sync`;

    const summaryStrip = `
      <div class="team-summary-strip">
        <div class="team-summary-facts">
          <span>Architecture: <strong>${escHtml(arch.preset)}</strong></span>
          <span class="team-dot-sep" aria-hidden="true">·</span>
          <span>Process: <strong>${escHtml(proc.preset)}</strong></span>
          <span class="team-dot-sep" aria-hidden="true">·</span>
          <span>Compiled Budget: <strong data-pa-summary-budget>~${compiled.estTokens} / 450 tok</strong></span>
          <span class="team-dot-sep" aria-hidden="true">·</span>
          <span>Fitness: <strong data-pa-summary-fitness>${escHtml(fitnessCfg.linter)} (${escHtml(fitnessCfg.mode)})</strong></span>
          ${
            fitnessReport?.stack
              ? `<span class="team-dot-sep" aria-hidden="true">·</span><span>Stack: <strong>${escHtml(fitnessReport.stack)}</strong></span>`
              : ""
          }
        </div>
        <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-open-full-preview>Inspect Diff &amp; Rules</button>
      </div>
    `;

    const toastHtml = this.renderToastHtml();

    const mcpNoticeHtml = isMcp
      ? `
        <div class="mi-mcp-banner pa-mcp-banner" role="note">
          <div class="mi-mcp-copy">
            <strong>Read-Only MCP App Mode</strong>
            <span class="muted">Methodology updates are read-only in MCP App mode. Run <code>agent-studio methodology apply-preset</code> or <code>set</code> in terminal.</span>
          </div>
          <div class="mi-cli-row">
            <div class="team-code-scroll cp-cmd-scroll" role="region" tabindex="0" aria-label="Methodology CLI command"><code>${escHtml(mcpCliCmd)}</code></div>
            <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-copy-cli="${escHtml(mcpCliCmd)}">${renderIcon("copy", { size: 13 })} <span>Copy CLI</span></button>
          </div>
        </div>
      `
      : "";

    const coverSegBar = `
      <div class="pa-cover-seg-bar">
        <div class="team-seg-control is-full" role="group" aria-label="Cover screen configuration sections">
          <button type="button" class="team-seg-btn" data-pa-cover-pane="overview" aria-pressed="${this.coverPane === "overview" ? "true" : "false"}">Overview &amp; Presets</button>
          <button type="button" class="team-seg-btn" data-pa-cover-pane="layers" aria-pressed="${this.coverPane === "layers" ? "true" : "false"}">Layers &amp; Matrix</button>
          <button type="button" class="team-seg-btn" data-pa-cover-pane="process" aria-pressed="${this.coverPane === "process" ? "true" : "false"}">Process &amp; Checks</button>
        </div>
      </div>
    `;

    const presetCard = `
      <section class="pa-card" data-pa-section="overview" aria-labelledby="paPresetHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paPresetHead">Architecture &amp; Process Presets</h3>
            <span class="as-tag as-tag--accent">${escHtml(arch.preset)}</span>
            <button type="button" class="as-toggletip-btn" data-pa-tip="preset" aria-expanded="${this.isTipVisible("preset") ? "true" : "false"}" aria-label="Explain presets">?</button>
          </div>
          ${
            !isMcp
              ? `<button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-reset-preset ${this.saving ? "disabled" : ""}>Reset Preset</button>`
              : ""
          }
        </div>
        <div class="as-guide-callout" data-pa-callout="preset" ${this.isTipVisible("preset") ? "" : "hidden"}>
          <strong>Preset Guidance:</strong> Layer 0 presets seed <code>architecture</code> &amp; <code>process</code> blocks in <code>.agent-team/team.yaml</code>. Unconfirmed custom overwrites trigger a safe 409 guard. <b>IDesign Method (Pruned)</b> decomposes by volatility (<code>clients</code> &rarr; <code>managers</code> &rarr; <code>engines</code> &rarr; <code>resource-access</code> &rarr; <code>resources</code> + <code>utilities</code>).
        </div>
        <div>
          <div class="pa-subsec-lbl">ARCHITECTURE PRESET (6 BUILT-IN)</div>
          <div class="pa-preset-grid" role="group" aria-label="Architecture presets">
            ${archPresets
              .map(
                (p) => `
                  <button type="button" class="pa-preset-btn" data-pa-arch-preset="${escHtml(p.id)}" aria-pressed="${arch.preset === p.id ? "true" : "false"}" ${isMcp ? "disabled" : ""}>
                    <span class="pa-preset-name">
                      <span>${escHtml(p.label)}</span>
                      ${p.id === "idesign" ? `<span class="as-tag as-tag--live">IDesign</span>` : ""}
                    </span>
                    <span class="pa-preset-sub">${escHtml(p.profile.decompositionStrategy)} · ${p.profile.closedLayers ? "closedLayers" : "openLayers"}</span>
                  </button>
                `
              )
              .join("")}
          </div>
        </div>
        <div>
          <div class="pa-subsec-lbl">PROCESS PRESET (5 BUILT-IN)</div>
          <div class="pa-chip-scroll" role="group" aria-label="Process presets">
            ${procPresets
              .map(
                (p) => `
                  <button type="button" class="pa-chip" data-pa-proc-preset="${escHtml(p.id)}" aria-pressed="${proc.preset === p.id ? "true" : "false"}" ${isMcp ? "disabled" : ""}>${escHtml(p.label)}</button>
                `
              )
              .join("")}
          </div>
          <div class="muted mono" style="font-size:11.5px;margin-top:5px;">
            ${escHtml(
              procPresets.find((p) => p.id === proc.preset)?.description ??
                proc.summary ??
                ""
            )}
          </div>
        </div>
      </section>
    `;

    const layerMatrixCard = `
      <section class="pa-card" data-pa-section="layers" aria-labelledby="paLayerMapHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paLayerMapHead">Closed-Layer Diagram &amp; Call-Rule Matrix</h3>
            <span class="as-tag ${arch.closedLayers ? "as-tag--live" : "as-tag--work"}">closedLayers=${arch.closedLayers}</span>
            <button type="button" class="as-toggletip-btn" data-pa-tip="matrix" aria-expanded="${this.isTipVisible("matrix") ? "true" : "false"}" aria-label="Explain call-rule matrix">?</button>
          </div>
          <div class="pa-inline-toggles">
            <label class="pa-mini-switch">
              <input type="checkbox" class="pa-switch-input" data-pa-toggle-closed ${arch.closedLayers ? "checked" : ""} ${isMcp ? "disabled" : ""} aria-label="Enforce closedLayers" />
              <span>closedLayers</span>
            </label>
            <label class="pa-mini-switch">
              <input type="checkbox" class="pa-switch-input" data-pa-toggle-ccv ${arch.callChainValidation ? "checked" : ""} ${isMcp ? "disabled" : ""} aria-label="Enable callChainValidation" />
              <span>callChainValidation</span>
            </label>
          </div>
        </div>
        <div class="as-guide-callout" data-pa-callout="matrix" ${this.isTipVisible("matrix") ? "" : "hidden"}>
          <strong>Interactive Matrix:</strong> Click any cell to cycle <code>allowed</code> &rarr; <code>async</code> &rarr; <code>events</code> &rarr; <code>forbidden</code>. Precedence: <code>(from,to) &gt; (from,*) &gt; (*,to) &gt; (*,*) &gt; defaultCallPolicy</code>.
        </div>
        ${this.renderLayerSvg(arch)}
        ${this.renderCallMatrix(arch, isMcp)}

        <details class="pa-usecases-details" ${this.useCasesOpen ? "open" : ""}>
          <summary data-pa-toggle-usecases>
            <span>Core Use-Case Call-Chain Validator (<code>coreUseCases</code>: ${arch.coreUseCases.length})</span>
            <span class="as-tag ${callChainEval.ok ? "as-tag--live" : "as-tag--err"}">${callChainEval.ok ? "ALL PASS" : `${callChainEval.issues.length} VIOLATION${callChainEval.issues.length === 1 ? "" : "S"}`}</span>
          </summary>
          <div class="pa-chain-list">
            ${
              callChainEval.perUseCase.length === 0
                ? `<div class="muted" style="font-size:12px;">No core use-case call chains declared.</div>`
                : callChainEval.perUseCase
                    .map(
                      (uc) => `
                        <div class="pa-chain-row">
                          <div style="min-width:0;flex:1;">
                            <div style="font-weight:600;color:var(--text-primary);">${escHtml(uc.name)} <code class="muted">(${escHtml(uc.id)})</code></div>
                            <div class="pa-chain-path">
                              ${uc.chain.map((s, i) => `${i > 0 ? '<span class="muted">-&gt;</span>' : ""}<code>${escHtml(s)}</code>`).join("")}
                            </div>
                            ${!uc.ok ? `<div class="pa-chain-err">Blocked: ${escHtml(uc.issues.join("; "))}</div>` : ""}
                          </div>
                          <span class="as-tag ${uc.ok ? "as-tag--live" : "as-tag--err"}">${uc.ok ? "PASS" : "VIOLATION"}</span>
                        </div>
                      `
                    )
                    .join("")
            }
          </div>
        </details>
      </section>
    `;

    const orderedLayers = getOrderedArchitectureLayers(arch.layers).all;
    const axesAndInvariantsCard = `
      <section class="pa-card" data-pa-section="overview" aria-labelledby="paAxesHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paAxesHead">Volatility Axes &amp; Invariants</h3>
            <span class="as-tag">${arch.volatilityAxes.length} Axes · ${arch.invariants.length} Rules</span>
            <button type="button" class="as-toggletip-btn" data-pa-tip="axes" aria-expanded="${this.isTipVisible("axes") ? "true" : "false"}" aria-label="Explain volatility axes">?</button>
          </div>
        </div>
        <div class="as-guide-callout" data-pa-callout="axes" ${this.isTipVisible("axes") ? "" : "hidden"}>
          <strong>Volatility Axes:</strong> Each <code>volatilityAxes</code> entry maps a <code>changeDriver</code> to an <code>encapsulatedByLayer</code> boundary so changes stay localized.
        </div>

        <div class="pa-list-stack">
          ${
            arch.volatilityAxes.length === 0
              ? `<div class="muted" style="font-size:12px;">No volatility axes defined yet. Add one below to document expected change drivers.</div>`
              : arch.volatilityAxes
                  .map(
                    (ax) => `
                      <div class="pa-item-row">
                        <div class="pa-item-top">
                          <div class="pa-item-badges">
                            <strong>${escHtml(ax.name)}</strong>
                            <span class="as-tag ${ax.likelihood === "high" ? "as-tag--work" : "as-tag--idle"}">${escHtml(ax.likelihood)}</span>
                          </div>
                          <div class="pa-item-badges">
                            <span class="as-tag as-tag--wait">${escHtml(ax.encapsulatedByLayer)}</span>
                            ${
                              !isMcp
                                ? `<button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-del-axis="${escHtml(ax.id)}" aria-label="Remove volatility axis ${escHtml(ax.name)}">Remove</button>`
                                : ""
                            }
                          </div>
                        </div>
                        <div class="muted" style="font-size:12px;">${escHtml(ax.changeDriver)}${ax.encapsulatedModules.length ? ` · <code>${escHtml(ax.encapsulatedModules.join(", "))}</code>` : ""}</div>
                      </div>
                    `
                  )
                  .join("")
          }
        </div>

        ${
          !isMcp && orderedLayers.length > 0
            ? `
              <form class="pa-inline-form" id="paAddAxisForm">
                <input type="text" class="as-input" id="paNewAxisName" placeholder="Axis name (e.g. Auth Provider)" aria-label="New volatility axis name" />
                <input type="text" class="as-input" id="paNewAxisDriver" placeholder="Change driver…" aria-label="Change driver description" />
                <select class="as-select" id="paNewAxisLayer" aria-label="Encapsulated by layer">
                  ${orderedLayers.map((l) => `<option value="${escHtml(l.id)}">${escHtml(l.id)}</option>`).join("")}
                </select>
                <select class="as-select" id="paNewAxisLikelihood" aria-label="Volatility likelihood">
                  <option value="high">high</option>
                  <option value="medium" selected>medium</option>
                  <option value="low">low</option>
                </select>
                <button type="submit" class="as-btn as-btn--sm">+ Add Axis</button>
              </form>
            `
            : ""
        }

        <div class="pa-subsec-divider">
          <div class="pa-subsec-lbl">ARCHITECTURAL INVARIANTS (P0 / P1 / P2)</div>
          ${
            arch.invariants.length === 0
              ? `<div class="muted" style="font-size:12px;">No architectural invariants configured.</div>`
              : arch.invariants
                  .map(
                    (inv) => `
                      <div class="pa-item-row pa-item-compact">
                        <div class="pa-item-top">
                          <div class="pa-item-badges" style="flex:1;min-width:0;">
                            <button type="button" class="as-tag ${inv.severity === "P0" ? "as-tag--err" : inv.severity === "P1" ? "as-tag--work" : ""}" data-pa-toggle-sev="${escHtml(inv.id)}" title="Cycle severity P0/P1/P2" ${isMcp ? "disabled" : ""}>${escHtml(inv.severity)}</button>
                            <code class="pa-inv-id">${escHtml(inv.id)}</code>
                            <span class="as-tag" style="text-transform:none;">${escHtml(inv.enforcedBy)}</span>
                            <span class="pa-inv-rule">${escHtml(inv.rule)}</span>
                          </div>
                          ${
                            !isMcp
                              ? `<button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-del-inv="${escHtml(inv.id)}" aria-label="Remove invariant ${escHtml(inv.id)}">Remove</button>`
                              : ""
                          }
                        </div>
                      </div>
                    `
                  )
                  .join("")
          }
          ${
            !isMcp
              ? `
                <form class="pa-inline-form pa-inv-form" id="paAddInvForm">
                  <select class="as-select" id="paNewInvSev" aria-label="Invariant severity">
                    <option value="P0">P0</option>
                    <option value="P1" selected>P1</option>
                    <option value="P2">P2</option>
                  </select>
                  <input type="text" class="as-input" id="paNewInvRule" placeholder="Add P0/P1/P2 architectural invariant rule…" aria-label="New invariant rule" />
                  <select class="as-select" id="paNewInvEnforcer" aria-label="Enforced by">
                    <option value="code-review">code-review</option>
                    <option value="fitness-linter">fitness-linter</option>
                    <option value="qa-gate">qa-gate</option>
                    <option value="runtime-appmap">runtime-appmap</option>
                    <option value="advisory">advisory</option>
                  </select>
                  <button type="submit" class="as-btn as-btn--sm">+ Add Rule</button>
                </form>
              `
              : ""
          }
        </div>
      </section>
    `;

    const processCard = `
      <section class="pa-card" data-pa-section="process" aria-labelledby="paProcHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paProcHead">Development Process, Ceremony &amp; Skills</h3>
            <span class="as-tag as-tag--think">${escHtml(proc.preset)}</span>
            <button type="button" class="as-toggletip-btn" data-pa-tip="ceremony" aria-expanded="${this.isTipVisible("ceremony") ? "true" : "false"}" aria-label="Explain ceremony policy">?</button>
          </div>
        </div>
        <div class="as-guide-callout" data-pa-callout="ceremony" ${this.isTipVisible("ceremony") ? "" : "hidden"}>
          <strong>Ceremony &amp; Rigor:</strong> Controls <code>ceremonyPolicy</code>, <code>defaultTier</code>, <code>adr</code> memory, and <code>volatilityAudit</code> anchored to board stages.
        </div>

        ${
          proc.phases.length > 0
            ? `<div class="pa-phase-strip" aria-label="Process phases mapped to board stages">
                ${proc.phases
                  .map(
                    (ph, i) =>
                      `${i > 0 ? '<span class="muted" aria-hidden="true">&rarr;</span>' : ""}<span class="pa-phase-pill"><code>${escHtml(ph.boardStage)}</code><span>${escHtml(ph.name)}</span></span>`
                  )
                  .join("")}
              </div>`
            : ""
        }

        <div class="pa-tier-grid" role="group" aria-label="ceremonyPolicy.defaultTier">
          ${(Object.keys(RIGOR_TIER_META) as RigorTier[])
            .map((key) => {
              const tier = RIGOR_TIER_META[key];
              const sel = proc.ceremonyPolicy.defaultTier === key;
              return `
                <button type="button" class="pa-tier-card ${sel ? "is-selected" : ""}" data-pa-rigor-tier="${escHtml(key)}" aria-pressed="${sel ? "true" : "false"}" ${isMcp ? "disabled" : ""}>
                  <div class="pa-item-top" style="width:100%;">
                    <strong style="font-size:12.5px;color:var(--text-primary);">${escHtml(tier.label)}</strong>
                    ${sel ? `<span class="as-tag as-tag--live">defaultTier</span>` : ""}
                  </div>
                  <div class="muted" style="font-size:11.5px;">${escHtml(tier.summary)}</div>
                  <div class="pa-item-badges">
                    <span class="as-tag ${tier.requireSpec ? "as-tag--wait" : ""}">Spec:${tier.requireSpec ? "Y" : "N"}</span>
                    <span class="as-tag ${tier.requireCodeReview ? "as-tag--wait" : ""}">Rev:${tier.requireCodeReview ? "Y" : "N"}</span>
                    <span class="as-tag ${tier.requireAdr ? "as-tag--think" : ""}">ADR:${tier.requireAdr ? "Y" : "N"}</span>
                    <span class="as-tag as-tag--live">QA:${tier.requireQaGate ? "Y" : "N"}</span>
                  </div>
                </button>
              `;
            })
            .join("")}
        </div>

        <div class="pa-switch-list" role="group" aria-label="Ceremony policy flags">
          <label class="pa-switch-row">
            <span class="pa-switch-copy">
              <span class="pa-switch-title"><code>skipInterviewWhenSpecExists</code></span>
              <span class="pa-switch-sub">Skip discovery interview when an approved spec exists in <code>${escHtml(stdCfg.specDirectory)}/</code>.</span>
            </span>
            <input type="checkbox" class="pa-switch-input" data-pa-proc-toggle="skipInterviewWhenSpecExists" ${proc.ceremonyPolicy.skipInterviewWhenSpecExists ? "checked" : ""} ${isMcp ? "disabled" : ""} />
          </label>
          <label class="pa-switch-row">
            <span class="pa-switch-copy">
              <span class="pa-switch-title"><code>intentLevelPlansOnly</code></span>
              <span class="pa-switch-sub">Keep plans contract/intent-focused; avoid boilerplate code dumps.</span>
            </span>
            <input type="checkbox" class="pa-switch-input" data-pa-proc-toggle="intentLevelPlansOnly" ${proc.ceremonyPolicy.intentLevelPlansOnly ? "checked" : ""} ${isMcp ? "disabled" : ""} />
          </label>
          <label class="pa-switch-row">
            <span class="pa-switch-copy">
              <span class="pa-switch-title"><code>reverseConsistencyCheck</code></span>
              <span class="pa-switch-sub">Verify Spec &harr; Board AC &harr; Code &harr; Tests alignment before <code>test -&gt; done</code>.</span>
            </span>
            <input type="checkbox" class="pa-switch-input" data-pa-proc-toggle="reverseConsistencyCheck" ${proc.ceremonyPolicy.reverseConsistencyCheck ? "checked" : ""} ${isMcp ? "disabled" : ""} />
          </label>
          <label class="pa-switch-row">
            <span class="pa-switch-copy">
              <span class="pa-switch-title"><code>advisoryStageGates</code></span>
              <span class="pa-switch-sub">Keep phase checklists advisory so only <code>test -&gt; done</code> QA gate blocks.</span>
            </span>
            <input type="checkbox" class="pa-switch-input" data-pa-proc-toggle="advisoryStageGates" ${proc.ceremonyPolicy.advisoryStageGates ? "checked" : ""} ${isMcp ? "disabled" : ""} />
          </label>
        </div>

        <div class="pa-two-col-mini">
          <div class="pa-item-row">
            <div class="pa-item-top">
              <strong style="font-size:12.5px;">ADR Decision Memory (<code>skills/adr</code>)</strong>
              <label class="pa-switch-hit">
                <input type="checkbox" class="pa-switch-input" data-pa-adr-toggle aria-label="Enable ADR Decision Memory" ${adrCfg.enabled ? "checked" : ""} ${isMcp ? "disabled" : ""} />
              </label>
            </div>
            <label for="paAdrDirInput" class="muted" style="font-size:11.5px;">ADR Directory</label>
            <input id="paAdrDirInput" type="text" class="as-input" data-pa-adr-dir value="${escHtml(adrCfg.directory)}" ${isMcp || !adrCfg.enabled ? "disabled" : ""} />
          </div>
          <div class="pa-item-row">
            <div class="pa-item-top">
              <strong style="font-size:12.5px;">Volatility &amp; Boundary Audit</strong>
              <label class="pa-switch-hit">
                <input type="checkbox" class="pa-switch-input" data-pa-vol-toggle aria-label="Enable Volatility Audit" ${volCfg.enabled ? "checked" : ""} ${isMcp ? "disabled" : ""} />
              </label>
            </div>
            <label for="paVolReportSelect" class="muted" style="font-size:11.5px;">Report Mode (hands off to <code>/grill-me</code>)</label>
            <select id="paVolReportSelect" class="as-select" data-pa-vol-mode ${isMcp || !volCfg.enabled ? "disabled" : ""}>
              <option value="ephemeral-html" ${volCfg.reportMode === "ephemeral-html" ? "selected" : ""}>ephemeral-html (zero prompt bloat)</option>
              <option value="markdown" ${volCfg.reportMode === "markdown" ? "selected" : ""}>markdown</option>
            </select>
          </div>
        </div>

        <div class="pa-item-row pa-sunken-row">
          <div class="pa-item-top">
            <div class="pa-item-badges">
              <strong style="font-size:12.5px;">Brownfield Standards Discovery</strong>
              <span class="as-tag as-tag--accent">${escHtml(stdCfg.mode)}</span>
              <span class="as-tag">${stdCfg.discoveredStandards.length} discovered</span>
            </div>
            <code class="muted">${escHtml(stdCfg.specDirectory)}/</code>
          </div>
          ${
            stdCfg.discoveredStandards.length > 0
              ? `<div class="pa-item-badges">${stdCfg.discoveredStandards.map((s) => `<span class="as-tag">${escHtml(s)}</span>`).join("")}</div>`
              : `<div class="muted" style="font-size:11.5px;">Run <code>team-setup</code> or add discovered repository standards in <code>.agent-team/team.yaml</code>.</div>`
          }
        </div>
      </section>
    `;

    const fitnessCard = `
      <section class="pa-card" data-pa-section="process" aria-labelledby="paFitnessHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paFitnessHead">Fitness Functions &amp; AppMap Runtime Verification</h3>
            <span class="as-tag ${fitnessCfg.mode === "error" ? "as-tag--live" : fitnessCfg.mode === "warn" ? "as-tag--work" : ""}">${escHtml(fitnessCfg.mode)}</span>
            <button type="button" class="as-toggletip-btn" data-pa-tip="fitness" aria-expanded="${this.isTipVisible("fitness") ? "true" : "false"}" aria-label="Explain fitness functions">?</button>
          </div>
        </div>
        <div class="as-guide-callout" data-pa-callout="fitness" ${this.isTipVisible("fitness") ? "" : "hidden"}>
          <strong>Fitness &amp; Runtime Verification:</strong> Maps <code>fitnessFunctions</code> + <code>runtimeVerification.appmap</code> into QA checkpoints without forcing installs on lightweight repos.
        </div>

        ${
          fitnessReport && fitnessReport.recommendations.length > 0
            ? `<div class="pa-item-row pa-sunken-row">
                <div class="pa-item-top">
                  <strong style="font-size:12px;">Detected Stack Recommendations (${escHtml(fitnessReport.stack)})</strong>
                </div>
                <div class="pa-list-stack">
                  ${fitnessReport.recommendations
                    .map(
                      (rec) => `
                        <div class="pa-rec-row">
                          <div style="min-width:0;flex:1;">
                            <div class="pa-item-badges">
                              <strong>${escHtml(rec.label)}</strong>
                              <span class="as-tag ${rec.installed ? "as-tag--live" : "as-tag--idle"}">${rec.installed ? "installed" : "not installed"}</span>
                              <span class="as-tag ${rec.configPresent ? "as-tag--live" : "as-tag--idle"}">${rec.configPresent ? "config found" : "no config"}</span>
                            </div>
                            <div class="muted" style="font-size:11.5px;">${escHtml(rec.reason)} · <code>${escHtml(rec.recommendedCommand)}</code></div>
                          </div>
                          ${
                            !isMcp
                              ? `<button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-apply-rec="${escHtml(rec.linter)}">Use</button>`
                              : ""
                          }
                        </div>
                      `
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        <div class="pa-two-col-mini">
          <div>
            <label for="paLinterSel" class="pa-subsec-lbl" style="margin-bottom:4px;">fitnessFunctions.linter</label>
            <select id="paLinterSel" class="as-select" style="width:100%;" data-pa-linter-select ${isMcp ? "disabled" : ""}>
              ${FITNESS_LINTER_OPTIONS.map((l) => `<option value="${escHtml(l.id)}" ${fitnessCfg.linter === l.id ? "selected" : ""}>${escHtml(l.label)}</option>`).join("")}
            </select>
          </div>
          <div>
            <span class="pa-subsec-lbl" style="margin-bottom:4px;">fitnessFunctions.mode</span>
            <div class="team-seg-control is-full" role="group" aria-label="Fitness mode">
              <button type="button" class="team-seg-btn" data-pa-linter-mode="off" aria-pressed="${fitnessCfg.mode === "off" ? "true" : "false"}" ${isMcp ? "disabled" : ""}>off</button>
              <button type="button" class="team-seg-btn" data-pa-linter-mode="warn" aria-pressed="${fitnessCfg.mode === "warn" ? "true" : "false"}" ${isMcp ? "disabled" : ""}>warn</button>
              <button type="button" class="team-seg-btn" data-pa-linter-mode="error" aria-pressed="${fitnessCfg.mode === "error" ? "true" : "false"}" ${isMcp ? "disabled" : ""}>error</button>
            </div>
          </div>
        </div>

        <div class="pa-two-col-mini">
          <div>
            <label for="paBaselineFile" class="pa-subsec-lbl" style="margin-bottom:4px;">baselineFile (optional legacy debt baseline)</label>
            <input id="paBaselineFile" type="text" class="as-input" data-pa-baseline-file placeholder=".dependency-cruiser-known-violations.json" value="${escHtml(fitnessCfg.baselineFile ?? "")}" ${isMcp ? "disabled" : ""} />
          </div>
          <div>
            <label for="paFitnessCmd" class="pa-subsec-lbl" style="margin-bottom:4px;">command (optional override)</label>
            <input id="paFitnessCmd" type="text" class="as-input" data-pa-fitness-cmd placeholder="npx depcruise src --config .dependency-cruiser.cjs" value="${escHtml(fitnessCfg.command ?? "")}" ${isMcp ? "disabled" : ""} />
          </div>
        </div>

        ${
          showBuiltinScanControls
            ? `<div class="pa-item-row pa-sunken-row" data-pa-builtin-scan-box>
                <div class="pa-item-top">
                  <div class="pa-item-badges">
                    <strong style="font-size:12px;">Built-In TS/JS Layer Scanner</strong>
                    ${
                      this.latestLayerScanError
                        ? `<span class="pa-scan-pill is-fail">Error: ${escHtml(this.latestLayerScanError)}</span>`
                        : this.latestLayerScan
                          ? `<span class="pa-scan-pill is-${escHtml(this.latestLayerScan.status)}">${escHtml(this.latestLayerScan.status.toUpperCase())} · ${this.latestLayerScan.violations.length} violation(s) (${this.latestLayerScan.baselineSuppressed} suppressed)</span>`
                          : `<span class="pa-scan-pill is-idle">Not scanned</span>`
                    }
                  </div>
                  <div class="pa-item-badges">
                    <button type="button" class="as-btn as-btn--sm" data-pa-run-layer-scan ${isMcp || this.layerScanBusy || this.saving ? "disabled" : ""}>${this.layerScanBusy ? "Scanning…" : "Run Layer Scan"}</button>
                    <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-write-layer-baseline ${isMcp || this.layerScanBusy || this.saving ? "disabled" : ""}>Write Baseline</button>
                  </div>
                </div>
                ${
                  this.latestLayerScan
                    ? `<div class="muted mono" style="font-size:11px;">
                        ${this.latestLayerScan.scannedFiles} files · ${this.latestLayerScan.scannedEdges} edges · ${this.latestLayerScan.asyncOrEventEdges} async/event${this.latestLayerScan.truncated ? " · truncated" : ""}
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }

        <div class="pa-item-row pa-sunken-row" data-pa-codegen-box>
          <div class="pa-item-top">
            <div class="pa-item-badges">
              <strong style="font-size:12px;">Boundary Linter Config Codegen</strong>
              ${
                this.lastCodegenResult
                  ? `<span class="pa-scan-pill is-pass">${escHtml(this.lastCodegenResult.status)} · ${escHtml(this.lastCodegenResult.outPath)} (${this.lastCodegenResult.ruleCount} rules)</span>`
                  : ""
              }
            </div>
          </div>
          <div class="pa-codegen-row">
            <label for="paCodegenFormat" class="visually-hidden">Boundary linter config format</label>
            <select id="paCodegenFormat" class="as-select" data-pa-codegen-format ${isMcp ? "disabled" : ""}>
              <option value="auto" ${this.codegenFormat === "auto" ? "selected" : ""}>auto (detect from stack)</option>
              <option value="dependency-cruiser" ${this.codegenFormat === "dependency-cruiser" ? "selected" : ""}>dependency-cruiser (.dependency-cruiser.cjs)</option>
              <option value="import-linter" ${this.codegenFormat === "import-linter" ? "selected" : ""}>import-linter (.importlinter)</option>
              <option value="archunit" ${this.codegenFormat === "archunit" ? "selected" : ""}>ArchUnit (src/test/java/ArchitectureBoundaryTest.java)</option>
              <option value="netarchtest" ${this.codegenFormat === "netarchtest" ? "selected" : ""}>NetArchTest (ArchitectureBoundaryTests.cs)</option>
            </select>
            <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-pa-codegen-preview ${isMcp || this.codegenBusy || this.saving ? "disabled" : ""}>Preview / Dry Run</button>
            <button type="button" class="as-btn as-btn--sm" data-pa-codegen-write ${isMcp || this.codegenBusy || this.saving ? "disabled" : ""}>${this.codegenBusy ? "Generating…" : "Generate Linter Config"}</button>
          </div>
        </div>

        <div class="pa-item-row">
          <div class="pa-item-top">
            <div>
              <strong style="font-size:12.5px;">AppMap Runtime Call-Chain Verification</strong>
              <div class="muted" style="font-size:11.5px;">
                <code>${escHtml(appmapCfg.configPath)}</code> (${appmapReport?.configPresent ? "present" : "missing"}) ·
                <code>${escHtml(appmapCfg.goldTracesDir)}/</code> (${appmapReport?.goldTracesPresent ? "present" : "missing"})
              </div>
            </div>
            <div class="team-seg-control" role="group" aria-label="AppMap runtime verification mode">
              <button type="button" class="team-seg-btn" data-pa-appmap-mode="off" aria-pressed="${!appmapCfg.enabled || appmapCfg.mode === "off" ? "true" : "false"}" ${isMcp ? "disabled" : ""}>off</button>
              <button type="button" class="team-seg-btn" data-pa-appmap-mode="advisory" aria-pressed="${appmapCfg.enabled && appmapCfg.mode === "advisory" ? "true" : "false"}" ${isMcp ? "disabled" : ""}>advisory</button>
              <button type="button" class="team-seg-btn" data-pa-appmap-mode="gate" aria-pressed="${appmapCfg.enabled && appmapCfg.mode === "gate" ? "true" : "false"}" ${isMcp ? "disabled" : ""}>gate</button>
            </div>
          </div>
          ${
            appmapReport
              ? `<div class="pa-item-badges">
                  ${appmapReport.skillsInstalled.map((s) => `<span class="as-tag as-tag--live">${escHtml(s)} installed</span>`).join("")}
                  ${appmapReport.missingSkills.map((s) => `<span class="as-tag as-tag--idle">${escHtml(s)} missing</span>`).join("")}
                </div>`
              : ""
          }
        </div>
      </section>
    `;

    const companionsCard = `
      <section class="pa-card" data-pa-section="process" aria-labelledby="paCompanionsHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paCompanionsHead">Companions &amp; MCP Context-Tax Guard</h3>
            <span class="pa-tax-pill is-${escHtml(companionTax.level)}" data-pa-tax-badge>
              ${escHtml(companionTax.level.toUpperCase())} · ~${Math.round(companionTax.totalEstTokens / 1000)}k tok (${companionTax.enabledMcpCount} MCP)
            </span>
          </div>
        </div>

        <div class="pa-tax-meter is-${escHtml(companionTax.level)}" data-pa-context-tax-meter role="status" aria-live="polite">
          <div class="pa-item-top">
            <strong style="font-size:12px;">Estimated MCP Context Tax</strong>
            <span class="mono" style="font-size:11.5px;">~${companionTax.totalEstTokens.toLocaleString()} tok/turn · ${companionTax.enabledMcpCount} MCP server(s)</span>
          </div>
          <div class="pa-tax-bar" aria-hidden="true">
            <div class="pa-tax-fill is-${escHtml(companionTax.level)}" style="width:${taxMeterPct}%"></div>
          </div>
          ${
            companionTax.warnings.length > 0
              ? `<div class="pa-tax-warnings">${companionTax.warnings.map((w) => `<div>${escHtml(w)}</div>`).join("")}</div>`
              : `<div class="muted" style="font-size:11.5px;">Smart-zone budget healthy (&le; 1 heavy MCP server active).</div>`
          }
        </div>

        <div class="pa-list-stack" role="group" aria-label="Curated architecture companions">
          ${companionCatalog
            .map((entry) => {
              const isEnabled = Boolean(arch.companions?.[entry.id]?.enabled);
              const tokBadge =
                entry.estTokens === 0
                  ? "0 tok"
                  : `~${Math.round(entry.estTokens / 1000)}k tok`;
              const kindLabel =
                entry.kind === "mcp" ? "MCP" : entry.kind === "cli" ? "CLI" : "Skill";
              return `
                <div class="pa-companion-row">
                  <div class="pa-switch-copy" style="flex:1;">
                    <div class="pa-item-badges">
                      <span class="pa-switch-title">${escHtml(entry.label)}</span>
                      <span class="pa-kind-pill is-${escHtml(entry.kind)}">${kindLabel}</span>
                      <span class="as-tag">${tokBadge}</span>
                    </div>
                    <span class="pa-switch-sub">${escHtml(entry.caveat)}</span>
                  </div>
                  <label class="pa-switch-hit">
                    <input
                      type="checkbox"
                      class="pa-switch-input"
                      data-pa-companion-toggle="${escHtml(entry.id)}"
                      aria-label="Enable ${escHtml(entry.label)} companion"
                      ${isEnabled ? "checked" : ""}
                      ${isMcp ? "disabled" : ""}
                    />
                  </label>
                </div>
              `;
            })
            .join("")}
        </div>
      </section>
    `;

    const glossaryKb = Math.round((glossaryCfg.maxBytes || 4096) / 1024);
    const glossaryCard = `
      <section class="pa-card" data-pa-section="process" aria-labelledby="paGlossaryHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paGlossaryHead">Domain Glossary (<code>architecture.glossary</code>)</h3>
            <span class="pa-glossary-pill is-${escHtml(glossaryStatus.status)}" data-pa-glossary-status-pill>
              ${escHtml(glossaryStatus.status)}${glossaryStatus.exists ? ` · ${glossaryStatus.bytes} / ${glossaryStatus.maxBytes} B` : ""}
            </span>
          </div>
          <label class="pa-switch-hit">
            <input
              type="checkbox"
              class="pa-switch-input"
              data-pa-glossary-toggle
              aria-label="Enable Domain Glossary pointer"
              ${glossaryCfg.enabled ? "checked" : ""}
              ${isMcp ? "disabled" : ""}
            />
          </label>
        </div>

        <div class="pa-two-col-mini">
          <div>
            <label for="paGlossaryPathInput" class="pa-subsec-lbl" style="margin-bottom:4px;">Glossary Path</label>
            <input
              id="paGlossaryPathInput"
              type="text"
              class="as-input"
              data-pa-glossary-path
              value="${escHtml(glossaryCfg.path || "docs/GLOSSARY.md")}"
              placeholder="docs/GLOSSARY.md"
              ${isMcp ? "disabled" : ""}
            />
          </div>
          <div style="display:flex;flex-direction:column;justify-content:space-between;gap:4px;">
            <span class="pa-subsec-lbl" style="margin-bottom:0;">Size Cap &amp; Scaffold</span>
            <div class="pa-item-badges">
              <span class="as-tag">${glossaryKb} KB (${glossaryCfg.maxBytes || 4096} B)</span>
              <button
                type="button"
                class="as-btn as-btn--sm"
                data-pa-scaffold-glossary
                ${isMcp || this.glossaryBusy || this.saving ? "disabled" : ""}
              >${this.glossaryBusy ? "Scaffolding…" : "Scaffold Glossary"}</button>
            </div>
          </div>
        </div>
      </section>
    `;

    const projectDesignCard = `
      <section class="pa-card" data-pa-section="process" aria-labelledby="paProjectDesignHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paProjectDesignHead">Process Project Design (CPM &amp; EVM)</h3>
            <span class="as-tag ${pdCfg.enabled ? "as-tag--live" : ""}">${pdCfg.enabled ? "enabled" : "off"}</span>
          </div>
          <label class="pa-switch-hit">
            <input
              type="checkbox"
              class="pa-switch-input"
              data-pa-pd-toggle="enabled"
              aria-label="Enable Process Project Design"
              ${pdCfg.enabled ? "checked" : ""}
              ${isMcp ? "disabled" : ""}
            />
          </label>
        </div>
        <div class="pa-switch-list">
          <label class="pa-switch-row">
            <span class="pa-switch-copy">
              <span class="pa-switch-title"><code>showCriticalPath</code></span>
              <span class="pa-switch-sub">Highlight critical path (0 float) &amp; float badges on Agile Board.</span>
            </span>
            <input
              type="checkbox"
              class="pa-switch-input"
              data-pa-pd-toggle="showCriticalPath"
              ${pdCfg.showCriticalPath ? "checked" : ""}
              ${isMcp || !pdCfg.enabled ? "disabled" : ""}
            />
          </label>
          <label class="pa-switch-row">
            <span class="pa-switch-copy">
              <span class="pa-switch-title"><code>earnedValue</code></span>
              <span class="pa-switch-sub">Show Earned Value (SPI, earned/planned points) strip on Agile Board.</span>
            </span>
            <input
              type="checkbox"
              class="pa-switch-input"
              data-pa-pd-toggle="earnedValue"
              ${pdCfg.earnedValue ? "checked" : ""}
              ${isMcp || !pdCfg.enabled ? "disabled" : ""}
            />
          </label>
        </div>
        <div class="pa-item-row pa-sunken-row">
          <div class="pa-item-top">
            <label for="paBottleneckThreshold" style="font-size:12px;font-weight:600;"><code>bottleneckThreshold</code> (downstream fan-out 2–20)</label>
            <input
              id="paBottleneckThreshold"
              type="number"
              min="2"
              max="20"
              class="as-input"
              style="width:88px;"
              data-pa-pd-threshold
              value="${escHtml(String(pdCfg.bottleneckThreshold ?? 3))}"
              ${isMcp || !pdCfg.enabled ? "disabled" : ""}
            />
          </div>
        </div>
      </section>
    `;

    const previewCard = `
      <section class="pa-card" data-pa-section="process" aria-labelledby="paCompiledPreviewHead">
        <div class="pa-card-head">
          <div class="pa-card-title-wrap">
            <h3 id="paCompiledPreviewHead">Live Compiled Preview</h3>
            <span class="as-tag ${compiled.chars > 1650 ? "as-tag--work" : "as-tag--live"}" data-pa-preview-budget>${compiled.chars}/${compiled.maxChars} chars (~${compiled.estTokens} tok)</span>
          </div>
          <div class="team-seg-control" role="tablist" aria-label="Preview format">
            <button type="button" role="tab" class="team-seg-btn" data-pa-preview-tab="yaml" aria-selected="${this.previewTab === "yaml" ? "true" : "false"}" aria-pressed="${this.previewTab === "yaml" ? "true" : "false"}">team.yaml</button>
            <button type="button" role="tab" class="team-seg-btn" data-pa-preview-tab="rules" aria-selected="${this.previewTab === "rules" ? "true" : "false"}" aria-pressed="${this.previewTab === "rules" ? "true" : "false"}">Compiled Rules</button>
            <button type="button" role="tab" class="team-seg-btn" data-pa-preview-tab="rest" aria-selected="${this.previewTab === "rest" ? "true" : "false"}" aria-pressed="${this.previewTab === "rest" ? "true" : "false"}">PATCH API</button>
          </div>
        </div>
        <div class="pa-token-meter" aria-label="Compiled AGENTS.md budget meter">
          <span class="muted">1,800 char cap</span>
          <div class="pa-token-bar"><div class="pa-token-fill ${compiled.chars > 1650 ? "is-warn" : ""}" data-pa-preview-bar style="width:${tokenPct}%"></div></div>
          <span class="mono" data-pa-preview-token-lbl>~${compiled.estTokens} tok</span>
        </div>
        <div class="pa-code-box" data-pa-preview-box role="region" tabindex="0" aria-label="Generated configuration output">
          ${
            this.previewTab === "yaml"
              ? `<pre>${yamlLines.map((l) => `<span class="${l.cls}">${l.cls === "diff-add" ? "+ " : "  "}${escHtml(l.text)}</span>`).join("")}</pre>`
              : this.previewTab === "rules"
                ? `<pre>${escHtml(compiled.markdown || "(No methodology profile configured)")}</pre>`
                : `<pre>${escHtml(JSON.stringify(this.buildPatchPayload({ sync: true }), null, 2))}</pre>`
          }
        </div>
      </section>
    `;

    const stickyFooter = `
      <footer class="pa-sticky-footer" aria-label="Save and sync controls">
        <div class="pa-footer-left">
          <span class="as-tag ${this.dirtyCount > 0 ? "as-tag--work" : "as-tag--live"}" data-pa-dirty-tag>
            ${this.dirtyCount > 0 ? `Unsaved draft (${this.dirtyCount})` : "Synced · .agent-team/team.yaml"}
          </span>
          <span class="muted pa-footer-scope-text" style="font-size:12px;">${escHtml(getScopedTargetDesc(this.embedScope))}</span>
        </div>
        <div class="pa-footer-right">
          ${
            isMcp
              ? `<span class="as-tag as-tag--wait">Read-Only MCP App</span>`
              : `
                <button type="button" class="as-btn as-btn--ghost" data-pa-discard ${this.dirtyCount === 0 || this.saving ? "disabled" : ""}>Discard</button>
                <button type="button" class="as-btn" data-pa-save-only ${this.saving ? "disabled" : ""}>Save Only</button>
                <button type="button" class="as-btn as-btn--primary" data-pa-save-sync ${this.saving ? "disabled" : ""}>${escHtml(getSaveAndSyncLabel(this.embedScope))}</button>
              `
          }
        </div>
      </footer>
    `;

    this.container.innerHTML = `
      <div class="pa-shell" data-pa-cover-pane="${escHtml(this.coverPane)}">
        ${summaryStrip}
        ${toastHtml}
        ${mcpNoticeHtml}
        ${coverSegBar}
        <div class="pa-workspace">
          <div class="pa-pane pa-pane-left" aria-label="Architecture presets and layer matrix">
            ${presetCard}
            ${layerMatrixCard}
          </div>
          <div class="hinge-gap-col" aria-hidden="true"></div>
          <div class="pa-pane pa-pane-right" aria-label="Volatility axes, ceremony policy, fitness functions, companions, glossary, and compiled preview">
            ${axesAndInvariantsCard}
            ${processCard}
            ${projectDesignCard}
            ${fitnessCard}
            ${companionsCard}
            ${glossaryCard}
            ${previewCard}
          </div>
        </div>
        ${stickyFooter}
      </div>
    `;

    this.bindPanelEvents();
    restoreScrollPositions(this.container, savedScroll);
    if (restoreFocusSelector) {
      this.container.querySelector<HTMLElement>(restoreFocusSelector)?.focus();
    }
  }

  private bindOnboardingEvents(): void {
    if (!this.container) return;
    this.container
      .querySelector("[data-pa-dismiss-toast]")
      ?.addEventListener("click", () => {
        this.statusToast = null;
        this.render();
      });
    this.container
      .querySelectorAll<HTMLButtonElement>("[data-pa-onboard-arch]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.dataset.paOnboardArch as ArchitecturePresetId | undefined;
          if (id) {
            this.onboardingArchPreset = id;
            this.render(`[data-pa-onboard-arch="${escapeCssAttrValue(id)}"]`);
          }
        });
      });
    this.container
      .querySelectorAll<HTMLButtonElement>("[data-pa-onboard-proc]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.dataset.paOnboardProc as ProcessPresetId | undefined;
          if (id) {
            this.onboardingProcPreset = id;
            this.render(`[data-pa-onboard-proc="${escapeCssAttrValue(id)}"]`);
          }
        });
      });
    this.container
      .querySelector("[data-pa-onboard-init]")
      ?.addEventListener("click", () => {
        void this.initializeFromOnboarding(
          this.onboardingArchPreset,
          this.onboardingProcPreset
        );
      });
    this.container
      .querySelector("[data-pa-onboard-draft]")
      ?.addEventListener("click", () => {
        const archPresetDef = this.getArchPresets().find(
          (p) => p.id === this.onboardingArchPreset
        );
        const procPresetDef = this.getProcPresets().find(
          (p) => p.id === this.onboardingProcPreset
        );
        this.draftArch = archPresetDef
          ? cloneJson(archPresetDef.profile)
          : defaultArchProfile(this.onboardingArchPreset);
        this.draftProc = procPresetDef
          ? cloneJson(procPresetDef.profile)
          : defaultProcessProfile(this.onboardingProcPreset);
        this.pendingArchPreset = this.onboardingArchPreset;
        this.pendingProcPreset = this.onboardingProcPreset;
        this.markDirty();
        this.render();
      });
    this.bindCopyCliButtons();
  }

  private bindCopyCliButtons(): void {
    if (!this.container) return;
    this.container
      .querySelectorAll<HTMLButtonElement>("[data-pa-copy-cli]")
      .forEach((btn) => {
        btn.addEventListener("click", async () => {
          const text = btn.dataset.paCopyCli ?? "";
          const ok = await copyTextSafe(text);
          const prevTimer = this.copyTimers.get(btn);
          if (prevTimer !== undefined) window.clearTimeout(prevTimer);
          btn.dataset.copied = ok ? "true" : "false";
          btn.classList.toggle("btn-copied", ok);
          btn.innerHTML = `${renderIcon(ok ? "check" : "alert", { size: 13 })} <span>${ok ? "Copied" : "Failed"}</span>`;
          const timer = window.setTimeout(() => {
            delete btn.dataset.copied;
            btn.classList.remove("btn-copied");
            btn.innerHTML = `${renderIcon("copy", { size: 13 })} <span>Copy CLI</span>`;
            this.copyTimers.delete(btn);
          }, 1500);
          this.copyTimers.set(btn, timer);
        });
      });
  }

  private bindPanelEvents(): void {
    if (!this.container) return;
    const root = this.container;
    const isMcp = Boolean(this.embedScope.mcpAppMode);

    this.bindCopyCliButtons();

    root.querySelector("[data-pa-dismiss-toast]")?.addEventListener("click", () => {
      this.statusToast = null;
      this.render();
    });

    root.querySelector("[data-pa-open-full-preview]")?.addEventListener("click", () => {
      this.openFullPreviewDialog();
    });

    root.querySelectorAll<HTMLButtonElement>("[data-pa-cover-pane]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.paCoverPane as
          | "overview"
          | "layers"
          | "process"
          | undefined;
        if (next) {
          this.coverPane = next;
          this.render(`[data-pa-cover-pane="${next}"]`);
        }
      });
    });

    root.querySelectorAll<HTMLButtonElement>("[data-pa-tip]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const key = btn.dataset.paTip;
        if (!key) return;
        if (this.expandedTips.has(key)) this.expandedTips.delete(key);
        else this.expandedTips.add(key);
        this.render(`[data-pa-tip="${key}"]`);
      });
    });

    if (!isMcp) {
      root.querySelectorAll<HTMLButtonElement>("[data-pa-arch-preset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const targetId = btn.dataset.paArchPreset as ArchitecturePresetId | undefined;
          if (!targetId || !this.draftArch) return;
          if (targetId === this.draftArch.preset && this.dirtyCount === 0) return;

          const conflicts = this.detectArchStructuralConflicts(this.draftArch);
          if (conflicts.length > 0 && targetId !== "custom") {
            this.openConflictDialog({
              title: "Confirm Architecture Preset Switch",
              conflicts,
              kind: "local",
              targetArchPreset: targetId,
            });
            return;
          }
          if (targetId === "custom" && conflicts.length > 0) {
            this.applyArchPresetLocally(targetId, "customize");
          } else {
            this.applyArchPresetLocally(targetId, "replace");
          }
        });
      });

      root.querySelector("[data-pa-reset-preset]")?.addEventListener("click", () => {
        if (!this.draftArch) return;
        this.applyArchPresetLocally(this.draftArch.preset, "reset-all");
      });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-proc-preset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const targetId = btn.dataset.paProcPreset as ProcessPresetId | undefined;
          if (!targetId || !this.draftProc) return;
          if (targetId === this.draftProc.preset && this.dirtyCount === 0) return;
          const conflicts = this.detectProcStructuralConflicts(this.draftProc);
          if (conflicts.length > 0 && targetId !== "custom") {
            this.openConflictDialog({
              title: "Confirm Process Preset Switch",
              conflicts,
              kind: "local",
              targetProcPreset: targetId,
            });
            return;
          }
          this.applyProcPresetLocally(targetId, "replace");
        });
      });

      root
        .querySelector<HTMLInputElement>("[data-pa-toggle-closed]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftArch) return;
          const checked = (ev.target as HTMLInputElement).checked;
          this.draftArch.closedLayers = checked;
          this.draftArch.defaultCallPolicy = checked ? "forbidden" : "allowed";
          this.markDirty();
          this.render("[data-pa-toggle-closed]");
        });

      root
        .querySelector<HTMLInputElement>("[data-pa-toggle-ccv]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftArch) return;
          this.draftArch.callChainValidation = (ev.target as HTMLInputElement).checked;
          this.markDirty();
          this.render("[data-pa-toggle-ccv]");
        });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-matrix-cell]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const from = btn.dataset.paMatrixFrom;
          const to = btn.dataset.paMatrixTo;
          if (!from || !to) return;
          if (this.isCoverViewport()) {
            this.openRulePickerSheet(from, to);
            return;
          }
          const cur = resolveCallRuleMode(this.draftArch, from, to);
          const next = nextCallRuleMode(cur);
          this.draftArch.callRules = setExactCallRuleOnProfile(
            this.draftArch,
            from,
            to,
            next
          );
          this.markDirty();
          this.render(
            `[data-pa-matrix-from="${escapeCssAttrValue(from)}"][data-pa-matrix-to="${escapeCssAttrValue(to)}"]`
          );
        });
      });

      root
        .querySelector<HTMLFormElement>("#paAddAxisForm")
        ?.addEventListener("submit", (ev) => {
          ev.preventDefault();
          if (!this.draftArch) return;
          const name =
            root.querySelector<HTMLInputElement>("#paNewAxisName")?.value.trim() ?? "";
          if (!name) return;
          const driver =
            root.querySelector<HTMLInputElement>("#paNewAxisDriver")?.value.trim() ||
            "Encapsulated domain volatility driver";
          const layer =
            root.querySelector<HTMLSelectElement>("#paNewAxisLayer")?.value ||
            this.draftArch.layers[0]?.id ||
            "engines";
          const likelihood = (root.querySelector<HTMLSelectElement>(
            "#paNewAxisLikelihood"
          )?.value || "medium") as VolatilityAxis["likelihood"];
          const id = slugifyId(name, "ax");
          this.draftArch.volatilityAxes.push({
            id,
            name,
            changeDriver: driver,
            encapsulatedByLayer: layer,
            encapsulatedModules: [`src/${layer}/*`],
            likelihood,
          });
          this.markDirty();
          this.render("#paNewAxisName");
        });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-del-axis]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const id = btn.dataset.paDelAxis;
          this.draftArch.volatilityAxes = this.draftArch.volatilityAxes.filter(
            (a) => a.id !== id
          );
          this.markDirty();
          this.render();
        });
      });

      root
        .querySelector<HTMLFormElement>("#paAddInvForm")
        ?.addEventListener("submit", (ev) => {
          ev.preventDefault();
          if (!this.draftArch) return;
          const rule =
            root.querySelector<HTMLInputElement>("#paNewInvRule")?.value.trim() ?? "";
          if (!rule) return;
          const sev = (root.querySelector<HTMLSelectElement>("#paNewInvSev")?.value ||
            "P1") as ArchitectureInvariantSeverity;
          const enforcedBy = (root.querySelector<HTMLSelectElement>(
            "#paNewInvEnforcer"
          )?.value || "code-review") as ArchitectureInvariantEnforcer;
          const inv: ArchitectureInvariant = {
            id: slugifyId(rule, `inv-${this.draftArch.invariants.length + 1}`),
            severity: sev,
            rule,
            enforcedBy,
          };
          this.draftArch.invariants.push(inv);
          this.markDirty();
          this.render("#paNewInvRule");
        });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-del-inv]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const id = btn.dataset.paDelInv;
          this.draftArch.invariants = this.draftArch.invariants.filter((i) => i.id !== id);
          this.markDirty();
          this.render();
        });
      });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-toggle-sev]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const item = this.draftArch.invariants.find(
            (i) => i.id === btn.dataset.paToggleSev
          );
          if (!item) return;
          const order: ArchitectureInvariantSeverity[] = ["P0", "P1", "P2"];
          item.severity = order[(order.indexOf(item.severity) + 1) % order.length]!;
          this.markDirty();
          this.render(`[data-pa-toggle-sev="${escapeCssAttrValue(item.id)}"]`);
        });
      });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-rigor-tier]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftProc) return;
          const tier = btn.dataset.paRigorTier as RigorTier | undefined;
          if (!tier) return;
          this.draftProc.ceremonyPolicy.defaultTier = tier;
          this.markDirty();
          this.render(`[data-pa-rigor-tier="${tier}"]`);
        });
      });

      root.querySelectorAll<HTMLInputElement>("[data-pa-proc-toggle]").forEach((inp) => {
        inp.addEventListener("change", () => {
          if (!this.draftProc) return;
          const key = inp.dataset.paProcToggle as
            | "skipInterviewWhenSpecExists"
            | "intentLevelPlansOnly"
            | "reverseConsistencyCheck"
            | "advisoryStageGates"
            | undefined;
          if (!key) return;
          this.draftProc.ceremonyPolicy[key] = inp.checked;
          this.markDirty();
          this.render(`[data-pa-proc-toggle="${key}"]`);
        });
      });

      root
        .querySelector<HTMLInputElement>("[data-pa-adr-toggle]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftProc) return;
          this.draftProc.adr ??= {
            enabled: true,
            directory: "docs/adr",
            statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
            requireForRigorTiers: ["architectural"],
          };
          this.draftProc.adr.enabled = (ev.target as HTMLInputElement).checked;
          this.markDirty();
          this.render("[data-pa-adr-toggle]");
        });

      const adrDirInput = root.querySelector<HTMLInputElement>("[data-pa-adr-dir]");
      if (adrDirInput) {
        let adrDirDirty = false;
        const syncAdrDir = (commitFallback: boolean) => {
          if (!this.draftProc) return;
          this.draftProc.adr ??= {
            enabled: true,
            directory: "docs/adr",
            statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
            requireForRigorTiers: ["architectural"],
          };
          const trimmed = adrDirInput.value.trim();
          const next = trimmed || (commitFallback ? "docs/adr" : "");
          if (commitFallback && !trimmed) {
            adrDirInput.value = "docs/adr";
          }
          if (next) {
            this.draftProc.adr.directory = next;
          }
          if (!adrDirDirty) {
            adrDirDirty = true;
            this.markDirty();
          }
          this.updateDraftMetricsDom();
        };
        adrDirInput.addEventListener("input", () => syncAdrDir(false));
        adrDirInput.addEventListener("change", () => syncAdrDir(true));
      }

      root
        .querySelector<HTMLInputElement>("[data-pa-vol-toggle]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftProc) return;
          this.draftProc.volatilityAudit ??= {
            enabled: false,
            reportMode: "ephemeral-html",
            handoffToGrillMe: true,
            includeGitChurnAnalysis: true,
          };
          this.draftProc.volatilityAudit.enabled = (ev.target as HTMLInputElement).checked;
          this.markDirty();
          this.render("[data-pa-vol-toggle]");
        });

      root
        .querySelector<HTMLSelectElement>("[data-pa-vol-mode]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftProc) return;
          this.draftProc.volatilityAudit ??= {
            enabled: true,
            reportMode: "ephemeral-html",
            handoffToGrillMe: true,
            includeGitChurnAnalysis: true,
          };
          this.draftProc.volatilityAudit.reportMode = (ev.target as HTMLSelectElement)
            .value as "ephemeral-html" | "markdown";
          this.markDirty();
          this.render("[data-pa-vol-mode]");
        });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-apply-rec]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const linter = btn.dataset.paApplyRec as FitnessLinterId | undefined;
          const rec = this.snapshot?.fitness.recommendations.find(
            (r) => r.linter === linter
          );
          if (!linter || !rec) return;
          this.draftArch.fitnessFunctions = {
            ...(this.draftArch.fitnessFunctions ?? { mode: "warn", linter: "auto" }),
            linter,
            mode: rec.recommendedMode,
            command: rec.recommendedCommand,
          };
          this.markDirty();
          this.render("[data-pa-linter-select]");
        });
      });

      root
        .querySelector<HTMLSelectElement>("[data-pa-linter-select]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftArch) return;
          this.draftArch.fitnessFunctions ??= { mode: "off", linter: "auto" };
          this.draftArch.fitnessFunctions.linter = (ev.target as HTMLSelectElement)
            .value as FitnessLinterId;
          this.markDirty();
          this.render("[data-pa-linter-select]");
        });

      root.querySelectorAll<HTMLButtonElement>("[data-pa-linter-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const mode = btn.dataset.paLinterMode as FitnessMode | undefined;
          if (!mode) return;
          this.draftArch.fitnessFunctions ??= { mode: "off", linter: "auto" };
          this.draftArch.fitnessFunctions.mode = mode;
          this.markDirty();
          this.render(`[data-pa-linter-mode="${mode}"]`);
        });
      });

      const baselineInput = root.querySelector<HTMLInputElement>("[data-pa-baseline-file]");
      if (baselineInput) {
        let baselineDirty = false;
        const syncBaseline = () => {
          if (!this.draftArch) return;
          this.draftArch.fitnessFunctions ??= { mode: "warn", linter: "auto" };
          const val = baselineInput.value.trim();
          if (val) this.draftArch.fitnessFunctions.baselineFile = val;
          else delete this.draftArch.fitnessFunctions.baselineFile;
          if (!baselineDirty) {
            baselineDirty = true;
            this.markDirty();
          }
          this.updateDraftMetricsDom();
        };
        baselineInput.addEventListener("input", syncBaseline);
        baselineInput.addEventListener("change", syncBaseline);
      }

      const fitnessCmdInput = root.querySelector<HTMLInputElement>("[data-pa-fitness-cmd]");
      if (fitnessCmdInput) {
        let fitnessCmdDirty = false;
        const syncFitnessCmd = () => {
          if (!this.draftArch) return;
          this.draftArch.fitnessFunctions ??= { mode: "warn", linter: "auto" };
          const val = fitnessCmdInput.value.trim();
          if (val) this.draftArch.fitnessFunctions.command = val;
          else delete this.draftArch.fitnessFunctions.command;
          if (!fitnessCmdDirty) {
            fitnessCmdDirty = true;
            this.markDirty();
          }
          this.updateDraftMetricsDom();
        };
        fitnessCmdInput.addEventListener("input", syncFitnessCmd);
        fitnessCmdInput.addEventListener("change", syncFitnessCmd);
      }

      root.querySelectorAll<HTMLButtonElement>("[data-pa-appmap-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!this.draftArch) return;
          const mode = btn.dataset.paAppmapMode as "off" | "advisory" | "gate" | undefined;
          if (!mode) return;
          this.draftArch.runtimeVerification ??= {};
          this.draftArch.runtimeVerification.appmap = {
            enabled: mode !== "off",
            mode,
            goldTracesDir:
              this.draftArch.runtimeVerification.appmap?.goldTracesDir ?? "gold_traces",
            configPath:
              this.draftArch.runtimeVerification.appmap?.configPath ?? "appmap.yml",
            skills: this.draftArch.runtimeVerification.appmap?.skills ?? [
              "appmap-review",
              "appmap-analyze",
            ],
          };
          this.markDirty();
          this.render(`[data-pa-appmap-mode="${mode}"]`);
        });
      });

      root
        .querySelector<HTMLButtonElement>("[data-pa-run-layer-scan]")
        ?.addEventListener("click", () => {
          void this.handleRunLayerScan(false);
        });

      root
        .querySelector<HTMLButtonElement>("[data-pa-write-layer-baseline]")
        ?.addEventListener("click", () => {
          void this.handleRunLayerScan(true);
        });

      root
        .querySelector<HTMLSelectElement>("[data-pa-codegen-format]")
        ?.addEventListener("change", (ev) => {
          this.codegenFormat = (ev.target as HTMLSelectElement)
            .value as FitnessCodegenFormatInput;
        });

      root
        .querySelector<HTMLButtonElement>("[data-pa-codegen-preview]")
        ?.addEventListener("click", () => {
          void this.handleGenerateFitnessConfig({
            format: this.codegenFormat,
            dryRun: true,
            force: false,
          });
        });

      root
        .querySelector<HTMLButtonElement>("[data-pa-codegen-write]")
        ?.addEventListener("click", () => {
          void this.handleGenerateFitnessConfig({
            format: this.codegenFormat,
            dryRun: false,
            force: false,
          });
        });

      root
        .querySelectorAll<HTMLInputElement>("[data-pa-companion-toggle]")
        .forEach((inp) => {
          inp.addEventListener("change", () => {
            if (!this.draftArch) return;
            const id = inp.dataset.paCompanionToggle as CompanionId | undefined;
            if (!id) return;
            this.draftArch.companions ??= {};
            const prev = this.draftArch.companions[id];
            this.draftArch.companions[id] = {
              ...(prev ?? {}),
              enabled: inp.checked,
            };
            this.markDirty();
            this.render(`[data-pa-companion-toggle="${escapeCssAttrValue(id)}"]`);
          });
        });

      root
        .querySelector<HTMLInputElement>("[data-pa-glossary-toggle]")
        ?.addEventListener("change", (ev) => {
          if (!this.draftArch) return;
          const prev = this.getEffectiveGlossaryConfig();
          this.draftArch.glossary = {
            ...prev,
            enabled: (ev.target as HTMLInputElement).checked,
          };
          this.markDirty();
          this.render("[data-pa-glossary-toggle]");
        });

      const glossaryPathInput = root.querySelector<HTMLInputElement>(
        "[data-pa-glossary-path]"
      );
      if (glossaryPathInput) {
        let glossaryPathDirty = false;
        const syncGlossaryPath = (commitFallback: boolean) => {
          if (!this.draftArch) return;
          const prev = this.getEffectiveGlossaryConfig();
          const trimmed = glossaryPathInput.value.trim();
          const nextPath = trimmed || (commitFallback ? "docs/GLOSSARY.md" : "");
          if (commitFallback && !trimmed) {
            glossaryPathInput.value = "docs/GLOSSARY.md";
          }
          this.draftArch.glossary = {
            ...prev,
            path: nextPath || prev.path,
          };
          if (!glossaryPathDirty) {
            glossaryPathDirty = true;
            this.markDirty();
          }
          this.updateDraftMetricsDom();
        };
        glossaryPathInput.addEventListener("input", () => syncGlossaryPath(false));
        glossaryPathInput.addEventListener("change", () => syncGlossaryPath(true));
      }

      root
        .querySelector<HTMLButtonElement>("[data-pa-scaffold-glossary]")
        ?.addEventListener("click", () => {
          void this.handleScaffoldGlossary();
        });

      root
        .querySelectorAll<HTMLInputElement>("[data-pa-pd-toggle]")
        .forEach((inp) => {
          inp.addEventListener("change", () => {
            if (!this.draftProc) return;
            const key = inp.dataset.paPdToggle as
              | "enabled"
              | "showCriticalPath"
              | "earnedValue"
              | undefined;
            if (!key) return;
            const prev = this.getEffectiveProjectDesignConfig();
            this.draftProc.projectDesign = {
              ...prev,
              [key]: inp.checked,
            };
            this.markDirty();
            this.render(`[data-pa-pd-toggle="${key}"]`);
          });
        });

      const pdThresholdInput = root.querySelector<HTMLInputElement>(
        "[data-pa-pd-threshold]"
      );
      if (pdThresholdInput) {
        let pdThresholdDirty = false;
        const syncPdThreshold = (clampOnCommit: boolean) => {
          if (!this.draftProc) return;
          const rawNum = Number(pdThresholdInput.value);
          if (!Number.isFinite(rawNum)) {
            if (clampOnCommit) {
              pdThresholdInput.value = String(
                this.getEffectiveProjectDesignConfig().bottleneckThreshold
              );
            }
            return;
          }
          const clamped = Math.max(2, Math.min(20, Math.round(rawNum)));
          if (clampOnCommit && clamped !== rawNum) {
            pdThresholdInput.value = String(clamped);
          }
          const prev = this.getEffectiveProjectDesignConfig();
          this.draftProc.projectDesign = {
            ...prev,
            bottleneckThreshold: clamped,
          };
          if (!pdThresholdDirty) {
            pdThresholdDirty = true;
            this.markDirty();
          }
          this.updateDraftMetricsDom();
        };
        pdThresholdInput.addEventListener("input", () => syncPdThreshold(false));
        pdThresholdInput.addEventListener("change", () => syncPdThreshold(true));
      }

      root.querySelector("[data-pa-discard]")?.addEventListener("click", () => {
        if (this.snapshot) {
          this.syncDraftFromSnapshot(this.snapshot);
        } else {
          this.draftArch = this.team?.architecture
            ? cloneJson(this.team.architecture)
            : null;
          this.draftProc = this.team?.process ? cloneJson(this.team.process) : null;
          this.dirtyCount = 0;
          this.onDirtyChange?.(false);
        }
        this.statusToast = { kind: "info", text: "Discarded unsaved draft changes." };
        this.render();
      });

      root.querySelector("[data-pa-save-only]")?.addEventListener("click", () => {
        void this.saveChanges(false);
      });

      root.querySelector("[data-pa-save-sync]")?.addEventListener("click", () => {
        void this.saveChanges(true);
      });
    }

    root.querySelectorAll<HTMLElement>("[data-pa-svg-layer]").forEach((el) => {
      const toggle = () => {
        const id = el.dataset.paSvgLayer;
        if (!id) return;
        this.selectedLayer = this.selectedLayer === id ? null : id;
        this.render(`[data-pa-svg-layer="${escapeCssAttrValue(id)}"]`);
      };
      el.addEventListener("click", toggle);
      el.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          toggle();
        }
      });
    });

    root.querySelector("[data-pa-clear-layer]")?.addEventListener("click", () => {
      this.selectedLayer = null;
      this.render();
    });

    root
      .querySelector("[data-pa-toggle-usecases]")
      ?.addEventListener("click", () => {
        this.useCasesOpen = !this.useCasesOpen;
      });

    root.querySelectorAll<HTMLButtonElement>("[data-pa-preview-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.paPreviewTab as "yaml" | "rules" | "rest" | undefined;
        if (tab) {
          this.previewTab = tab;
          this.render(`[data-pa-preview-tab="${tab}"]`);
        }
      });
    });
  }
}
