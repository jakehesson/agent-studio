import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import {
  ModelRoutingPolicySchema,
  ModelTierSchema,
  SelectionPriorityMetricSchema,
} from "./model-index.js";
import {
  ArchitectureProfileSchema,
  ProcessProfileSchema,
} from "./methodology.js";
import {
  SafeRelativePosixPathSchema,
  SafeSlugSchema,
  isSafeRelativePosixPath,
} from "./primitives.js";
import {
  ProjectMockupViewportsSchema,
  type ProjectMockupViewports,
} from "./mockup-viewports.js";
import { BoardStateSchema, type BoardState } from "./board.js";

export * from "./primitives.js";
export * from "./methodology.js";
export * from "./methodology-presets.js";

export const IdeTargetSchema = z.enum([
  "antigravity",
  "claude-code",
  "copilot-vscode",
]);
export type IdeTarget = z.infer<typeof IdeTargetSchema>;

export const RoleTypeSchema = z.enum([
  "orchestrator",
  "handoff",
  "specialist",
  "qa",
  "setup",
]);
export type RoleType = z.infer<typeof RoleTypeSchema>;

/**
 * Recognizes dedicated handoff-dispatcher roles whether authored with
 * `roleType: "handoff"` or the backwards-compatible `roleType: "specialist"` +
 * `boardRole: "handoff"` / `id: "handoff-dispatcher"` form (so pre-restart
 * MCP/CLI binaries parsing `.agent-team/team.yaml` never fail enum validation).
 */
export function isHandoffRole(role: {
  id?: string;
  roleType?: string;
  boardRole?: string;
}): boolean {
  const rt = role.roleType?.trim().toLowerCase();
  const br = role.boardRole?.trim().toLowerCase();
  const id = role.id?.trim().toLowerCase();
  return rt === "handoff" || br === "handoff" || id === "handoff-dispatcher";
}

/**
 * Recognizes dedicated mockup-dispatcher roles (`boardRole: "mockup-dispatch"` or
 * `id: "mockup-dispatcher"`) so read-only tool stripping applies uniformly
 * across all compiled IDE adapters.
 */
export function isMockupDispatchRole(role: {
  id?: string;
  roleType?: string;
  boardRole?: string;
}): boolean {
  const rt = role.roleType?.trim().toLowerCase();
  const br = role.boardRole?.trim().toLowerCase();
  const id = role.id?.trim().toLowerCase();
  return (
    rt === "mockup-dispatch" ||
    br === "mockup-dispatch" ||
    id === "mockup-dispatcher"
  );
}

export const CopilotHarnessSchema = z.enum(["copilot", "legacy-local"]);
export type CopilotHarness = z.infer<typeof CopilotHarnessSchema>;

export const CapabilitySchema = z.enum([
  "read",
  "search",
  "edit",
  "write_docs",
  "edit_tests",
  "shell",
  "delegate",
  "ask_user",
  "mcp_board",
  "mcp_testrun",
  "mcp_context_pool",
]);
export type Capability = z.infer<typeof CapabilitySchema>;

export const CheckpointDefinitionSchema = z
  .object({
    title: z.string().min(1),
    command: z.string().min(1).optional(),
    steps: z.array(z.string()).default([]),
    pass: z.array(z.string()).default([]),
    fail: z.array(z.string()).default([]),
  })
  .passthrough();
export type CheckpointDefinition = z.infer<typeof CheckpointDefinitionSchema>;

export const WorkflowEnforcementSchema = z
  .object({
    orchestratorReadOnly: z.boolean().default(true),
    qaGateRequired: z.boolean().default(true),
    blockDirectBoardEdits: z.boolean().default(true),
  })
  .passthrough();
export type WorkflowEnforcement = z.infer<typeof WorkflowEnforcementSchema>;

export const IdeModelOverrideSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
  z
    .object({
      primary: z.string().min(1).optional(),
      fallback: z.array(z.string().min(1)).optional(),
      omit: z.boolean().optional(),
      copilotPolicy: z.enum(["preferred", "required"]).optional(),
    })
    .passthrough(),
]);
export type IdeModelOverride = z.infer<typeof IdeModelOverrideSchema>;

export const ContextThresholdsSchema = z
  .object({
    warnPercent: z.number().min(1).max(99).default(45),
    handoffPercent: z.number().min(1).max(99).default(55),
    compactPercent: z.number().min(1).max(99).default(70),
  })
  .passthrough();
export type ContextThresholds = z.infer<typeof ContextThresholdsSchema>;

export const WorkflowModelRoutingSchema = z
  .object({
    policy: ModelRoutingPolicySchema.default("prefer-fallback"),
    respectBuiltInOrchestrators: z.boolean().default(true),
    allowSubagentModelHints: z.boolean().default(true),
    copilotHandoffModels: z.boolean().default(false),
    selectionPriority: z
      .array(SelectionPriorityMetricSchema)
      .default(["accuracy", "cost", "speed"]),
    idePolicies: z
      .object({
        antigravity: ModelRoutingPolicySchema.optional(),
        "claude-code": ModelRoutingPolicySchema.optional(),
        "copilot-vscode": ModelRoutingPolicySchema.optional(),
      })
      .optional(),
  })
  .passthrough();
export type WorkflowModelRouting = z.infer<typeof WorkflowModelRoutingSchema>;

export const HumanQuestionsModeSchema = z.enum(["studio-mcp", "native-ide"]);
export type HumanQuestionsMode = z.infer<typeof HumanQuestionsModeSchema>;

export interface BoardLeafColumn {
  id: string;
  label: string;
  dot?: string;
  states: BoardState[];
  [key: string]: unknown;
}

export const BoardLeafColumnSchema: z.ZodType<
  BoardLeafColumn,
  unknown
> = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1),
    dot: z.string().min(1).optional(),
    states: z.array(BoardStateSchema).min(1),
  })
  .passthrough()
  .refine(
    (col) => !Object.hasOwn(col, "children") || col.children === undefined,
    {
      message: "Leaf column cannot define 'children'.",
      path: ["children"],
    },
  );

export interface BoardColumnGroup {
  id: string;
  label: string;
  children: BoardLeafColumn[];
  [key: string]: unknown;
}

export const BoardColumnGroupSchema: z.ZodType<
  BoardColumnGroup,
  unknown
> = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1),
    children: z.array(BoardLeafColumnSchema).min(1),
  })
  .passthrough()
  .refine(
    (grp) => !Object.hasOwn(grp, "states") || grp.states === undefined,
    {
      message: "Column group cannot define 'states'.",
      path: ["states"],
    },
  );

export type BoardColumnEntry = BoardColumnGroup | BoardLeafColumn;

export const BoardColumnEntrySchema: z.ZodType<
  BoardColumnEntry,
  unknown
> = z.union([BoardColumnGroupSchema, BoardLeafColumnSchema]);

export function isBoardColumnGroup(
  entry: BoardColumnEntry,
): entry is BoardColumnGroup {
  return Array.isArray((entry as Partial<BoardColumnGroup>).children);
}

export interface BoardColumnPreset {
  id: string;
  label: string;
  description?: string;
  showBacklogByDefault: boolean;
  columns: BoardColumnEntry[];
  [key: string]: unknown;
}

export const BoardColumnPresetSchema: z.ZodType<
  BoardColumnPreset,
  unknown
> = z
  .object({
    id: SafeSlugSchema,
    label: z.string().min(1),
    description: z.string().optional(),
    showBacklogByDefault: z.boolean().default(true),
    columns: z.array(BoardColumnEntrySchema).min(1),
  })
  .passthrough()
  .superRefine((preset, ctx) => {
    const seen = new Set<string>();
    for (const entry of preset.columns) {
      const leaves = isBoardColumnGroup(entry) ? entry.children : [entry];
      for (const leaf of leaves) {
        if (seen.has(leaf.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate leaf column id "${leaf.id}" in preset "${preset.id}"`,
          });
        }
        seen.add(leaf.id);
      }
    }
  });

export interface WorkflowBoardColumns {
  defaultPreset?: string;
  presets: BoardColumnPreset[];
  [key: string]: unknown;
}

export const WorkflowBoardColumnsSchema: z.ZodType<
  WorkflowBoardColumns,
  unknown
> = z
  .object({
    defaultPreset: SafeSlugSchema.optional(),
    presets: z.array(BoardColumnPresetSchema).default([]),
  })
  .passthrough();

export const WorkflowConfigSchema = z
  .object({
    boardPath: SafeRelativePosixPathSchema.default("pipeline/board.json"),
    stages: z
      .array(z.string().min(1))
      .min(1)
      .default(["ready", "design", "dev", "test", "done"]),
    enforcement: WorkflowEnforcementSchema.default({
      orchestratorReadOnly: true,
      qaGateRequired: true,
      blockDirectBoardEdits: true,
    }),
    suites: z.record(z.string(), z.array(z.string())).default({
      smoke: ["CP0", "CP1"],
      full: ["CP0", "CP1", "CP2"],
    }),
    checkpoints: z.record(z.string(), CheckpointDefinitionSchema).default({}),
    copilotHarness: CopilotHarnessSchema.optional(),
    modelRouting: WorkflowModelRoutingSchema.optional(),
    contextThresholds: ContextThresholdsSchema.optional(),
    humanQuestions: HumanQuestionsModeSchema.default("studio-mcp"),
    boardColumns: WorkflowBoardColumnsSchema.optional(),
  })
  .passthrough();
export type WorkflowConfig = z.infer<typeof WorkflowConfigSchema>;

export const RosterEntrySchema = z
  .object({
    id: SafeSlugSchema,
    name: z.string().min(1),
    roleType: RoleTypeSchema,
    boardRole: z.string().min(1),
    promptFile: SafeRelativePosixPathSchema,
    capabilities: z.array(CapabilitySchema).default([]),
    handoffs: z.array(z.string().min(1)).optional(),
    skills: z.array(SafeSlugSchema).optional(),
    description: z.string().optional(),
    userInvocable: z.boolean().optional(),
    disableModelInvocation: z.boolean().optional(),
    modelTier: ModelTierSchema.optional(),
    modelPolicy: ModelRoutingPolicySchema.optional(),
    models: z
      .object({
        antigravity: IdeModelOverrideSchema.optional(),
        "claude-code": IdeModelOverrideSchema.optional(),
        "copilot-vscode": IdeModelOverrideSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type RosterEntry = z.infer<typeof RosterEntrySchema>;

export const TeamProjectSchema = z
  .object({
    id: SafeSlugSchema,
    title: z.string().min(1),
    description: z.string().optional(),
    mockupsDirs: z.array(SafeRelativePosixPathSchema).default([]),
    mockupViewports: ProjectMockupViewportsSchema.optional(),
  })
  .passthrough();
export type TeamProject = z.infer<typeof TeamProjectSchema>;
export type { ProjectMockupViewports };

export const TeamManifestSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    project: TeamProjectSchema,
    targets: z
      .array(IdeTargetSchema)
      .min(1)
      .default(["antigravity", "claude-code", "copilot-vscode"]),
    workflow: WorkflowConfigSchema.default({
      boardPath: "pipeline/board.json",
      stages: ["ready", "design", "dev", "test", "done"],
      enforcement: {
        orchestratorReadOnly: true,
        qaGateRequired: true,
        blockDirectBoardEdits: true,
      },
      suites: {
        smoke: ["CP0", "CP1"],
        full: ["CP0", "CP1", "CP2"],
      },
      checkpoints: {},
      humanQuestions: "studio-mcp",
    }),
    roster: z.array(RosterEntrySchema).min(1),
    skills: z.array(SafeRelativePosixPathSchema).default([]),
    architecture: ArchitectureProfileSchema.optional(),
    process: ProcessProfileSchema.optional(),
  })
  .passthrough()
  .superRefine((manifest, ctx) => {
    const declaredSkillIds = new Set<string>();
    for (const s of manifest.skills) {
      const skillId = extractSkillId(s);
      if (skillId.length > 0) {
        declaredSkillIds.add(skillId);
      }
    }
    for (let i = 0; i < manifest.roster.length; i++) {
      const role = manifest.roster[i]!;
      if (role.skills === undefined) continue;
      for (let j = 0; j < role.skills.length; j++) {
        const skillId = role.skills[j]!;
        if (!declaredSkillIds.has(skillId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["roster", i, "skills", j],
            message: `Role "${role.id}" references undeclared skill "${skillId}"`,
          });
        }
      }
    }
  });
export type TeamManifest = z.infer<typeof TeamManifestSchema>;

export function extractSkillId(skillEntry: string): string {
  const normalized = skillEntry.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
}

export function resolveCopilotHarness(
  manifest?: TeamManifest | null,
): CopilotHarness {
  return manifest?.workflow.copilotHarness ?? "copilot";
}

export function parseTeamYaml(yamlText: string): TeamManifest {
  const raw: unknown = parseYaml(yamlText);
  return TeamManifestSchema.parse(raw);
}

export function serializeTeamYaml(manifest: TeamManifest): string {
  const validated = TeamManifestSchema.parse(manifest);
  return stringifyYaml(validated);
}
