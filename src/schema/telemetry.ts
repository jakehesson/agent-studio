import { createHash } from "node:crypto";
import { z } from "zod";
import type { MockupChatMessage } from "./mockup-chat.js";
import { ModelTierSchema } from "./model-index.js";

export const IDE_SOURCES = [
  "antigravity",
  "claude-code",
  "copilot-vscode",
  "mcp",
  "unknown",
] as const;
export const IdeSourceSchema = z.enum(IDE_SOURCES);
export type IdeSource = z.infer<typeof IdeSourceSchema>;

export const AGENT_STATUSES = [
  "THINKING",
  "WORKING",
  "WAITING",
  "BLOCKED",
  "DONE",
  "IDLE",
] as const;
export const AgentStatusSchema = z.enum(AGENT_STATUSES);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const EVENT_KINDS = [
  "session_start",
  "user_input",
  "thinking_start",
  "tool_start",
  "tool_end",
  "subagent_spawn",
  "subagent_done",
  "message",
  "board_mutation",
  "assistant_turn_end",
] as const;
export const EventKindSchema = z.enum(EVENT_KINDS);
export type EventKind = z.infer<typeof EventKindSchema>;

export const IMAGE_MEDIA_EXTS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".avif",
  ".ico",
] as const;

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

export const MediaRefActionSchema = z.enum([
  "created",
  "edited",
  "examined",
  "attached",
  "referenced",
]);
export type MediaRefAction = z.infer<typeof MediaRefActionSchema>;

export const MediaRefSourceSchema = z.enum([
  "tool_args",
  "tool_result",
  "attachment",
  "markdown",
]);
export type MediaRefSource = z.infer<typeof MediaRefSourceSchema>;

export const MediaRefStatusSchema = z.enum(["pending", "ready", "error"]);
export type MediaRefStatus = z.infer<typeof MediaRefStatusSchema>;

export const MediaRefSchema = z.object({
  /** Opaque deterministic session-scoped ID: `m_<16-hex>` (or `p_<16-hex>` while pending without a path). */
  id: z.string().min(1).max(64),
  /** Original path or filename emitted by tool/envelope (never truncated by arg sanitizers). */
  rawPath: z.string().min(1).max(1024),
  /** Canonical POSIX-normalized path used for intra-session dedup (optional when only ImageName is known). */
  normalizedPath: z.string().max(1024).optional(),
  /** Basename label shown in cards and chips. */
  label: z.string().min(1).max(180),
  action: MediaRefActionSchema,
  source: MediaRefSourceSchema,
  status: MediaRefStatusSchema.default("ready"),
  /** Optional source image path when creating a derivative (`edit_image`, `generate_image` with `ImagePaths`). */
  sourcePaths: z.array(z.string().max(1024)).max(8).optional(),
  mimeType: z.string().max(64).optional(),
  toolName: z.string().max(120).optional(),
  toolCallId: z.string().max(200).optional(),
});
export type MediaRef = z.infer<typeof MediaRefSchema>;

export const NormalizedEventSchema = z.object({
  id: z.string().min(1),
  ts: z.string().min(1),
  ide: IdeSourceSchema,
  sessionId: z.string().min(1),
  workspacePath: z.string().optional(),
  projectId: z.string().optional(),
  agentId: z.string().min(1),
  agentLabel: z.string().optional(),
  parentAgentId: z.string().optional(),
  kind: EventKindSchema,
  toolName: z.string().optional(),
  toolSignature: z.string().min(1).max(160).optional(),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()).optional(),
  mediaRefs: z.array(MediaRefSchema).optional(),
  bodyLength: z.number().int().nonnegative().optional(),
  bodyTruncated: z.boolean().optional(),
});
export type NormalizedEvent = z.infer<typeof NormalizedEventSchema>;

export const ModelSourceSchema = z.enum([
  "exact",
  "inherited",
  "definition",
  "unknown",
]);
export type ModelSource = z.infer<typeof ModelSourceSchema>;

export const UsageSourceSchema = z.enum(["exact", "estimated"]);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

export const SessionUsageSourceSchema = z.enum(["exact", "estimated", "mixed"]);
export type SessionUsageSource = z.infer<typeof SessionUsageSourceSchema>;

export const WORK_CATEGORY_IDS = [
  "exploration_reads",
  "code_editing",
  "shell_build_tests",
  "reasoning_planning",
  "orchestration_subagents",
  "board_mcp_workflow",
  "web_docs_external",
  "conversation_overhead",
] as const;
export const WorkCategoryIdSchema = z.enum(WORK_CATEGORY_IDS);
export type WorkCategoryId = z.infer<typeof WorkCategoryIdSchema>;

export const BreakdownAttributionSchema = z.enum([
  "exact",
  "attributed",
  "estimated",
]);
export type BreakdownAttribution = z.infer<typeof BreakdownAttributionSchema>;

export const ReasoningSourceSchema = z.enum(["exact", "estimated", "none"]);
export type ReasoningSource = z.infer<typeof ReasoningSourceSchema>;

export const TokenCompositionBreakdownSchema = z.object({
  uncachedInputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  nonReasoningOutputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  cacheSplitKnown: z.boolean(),
  cacheHitRate: z.number().min(0).max(100),
  effectiveMultiplier: z.number().min(0),
  reasoningSource: ReasoningSourceSchema,
});
export type TokenCompositionBreakdown = z.infer<
  typeof TokenCompositionBreakdownSchema
>;

export const CategoryUsageBucketSchema = z.object({
  category: WorkCategoryIdSchema,
  label: z.string().min(1),
  attribution: BreakdownAttributionSchema,
  uncachedInputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  sharePercent: z.number().min(0).max(100),
  freshSharePercent: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  topTools: z.array(z.string()),
});
export type CategoryUsageBucket = z.infer<typeof CategoryUsageBucketSchema>;

export const AgentBreakdownEntrySchema = z.object({
  agentId: z.string().min(1),
  label: z.string().min(1),
  role: z.string(),
  model: z.string().min(1),
  tier: ModelTierSchema,
  usageSource: UsageSourceSchema,
  costSource: UsageSourceSchema,
  uncachedInputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  sharePercent: z.number().min(0).max(100),
  cacheHitRate: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  premiumRequests: z.number().nonnegative().optional(),
  toolCalls: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  dominantCategory: WorkCategoryIdSchema,
});
export type AgentBreakdownEntry = z.infer<typeof AgentBreakdownEntrySchema>;

export const TierUsageBucketSchema = z.object({
  tier: ModelTierSchema,
  agentCount: z.number().int().nonnegative(),
  modelCount: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  sharePercent: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  premiumRequests: z.number().nonnegative().optional(),
});
export type TierUsageBucket = z.infer<typeof TierUsageBucketSchema>;

export const EfficiencyInsightSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["info", "opportunity", "warning"]),
  title: z.string().min(1),
  detail: z.string().min(1),
  recommendation: z.string().min(1),
  metricValue: z.number(),
  metricUnit: z.enum(["%", "tokens", "credits", "count"]),
  estimatedSavingsTokens: z.number().int().nonnegative().optional(),
  estimatedSavingsCredits: z.number().nonnegative().optional(),
  estimatedSavingsUsd: z.number().nonnegative().optional(),
  affectedAgentIds: z.array(z.string()).optional(),
});
export type EfficiencyInsight = z.infer<typeof EfficiencyInsightSchema>;

export const AgentUsageMetricsSchema = z.object({
  model: z.string().min(1),
  modelSource: ModelSourceSchema,
  usageSource: UsageSourceSchema,
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  contextTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive(),
  nominalContextWindow: z.number().int().positive().optional(),
  contextPercent: z.number().min(0).max(100),
  costUsd: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  reasoningSource: ReasoningSourceSchema.optional(),
  tier: ModelTierSchema.optional(),
  credits: z.number().nonnegative().optional(),
  creditSource: UsageSourceSchema.optional(),
  premiumMultiplier: z.number().nonnegative().optional(),
  premiumRequests: z.number().nonnegative().optional(),
  turns: z.number().int().nonnegative().optional(),
  dominantCategory: WorkCategoryIdSchema.optional(),
});
export type AgentUsageMetrics = z.infer<typeof AgentUsageMetricsSchema>;

export const ModelUsageBucketSchema = z.object({
  model: z.string().min(1),
  agentCount: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  sharePercent: z.number().min(0).max(100),
  tier: ModelTierSchema.optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  costSource: SessionUsageSourceSchema.optional(),
  credits: z.number().nonnegative().optional(),
  premiumMultiplier: z.number().nonnegative().optional(),
  premiumRequests: z.number().nonnegative().optional(),
});
export type ModelUsageBucket = z.infer<typeof ModelUsageBucketSchema>;

export const SessionUsageBreakdownTotalsSchema = z.object({
  costUsd: z.number().nonnegative(),
  costSource: SessionUsageSourceSchema,
  credits: z.number().nonnegative(),
  creditUnit: z.literal("compute_credits"),
  creditSource: SessionUsageSourceSchema,
  premiumRequests: z.number().nonnegative().optional(),
  turns: z.number().int().nonnegative(),
});
export type SessionUsageBreakdownTotals = z.infer<
  typeof SessionUsageBreakdownTotalsSchema
>;

export const SessionUsageBreakdownSchema = z.object({
  composition: TokenCompositionBreakdownSchema,
  byCategory: z.array(CategoryUsageBucketSchema),
  byAgent: z.array(AgentBreakdownEntrySchema),
  byModel: z.array(ModelUsageBucketSchema),
  byTier: z.array(TierUsageBucketSchema),
  insights: z.array(EfficiencyInsightSchema),
  totals: SessionUsageBreakdownTotalsSchema,
});
export type SessionUsageBreakdown = z.infer<typeof SessionUsageBreakdownSchema>;

export const SessionUsageSummarySchema = z.object({
  totalTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  peakContextPercent: z.number().min(0).max(100),
  peakContextAgentId: z.string().nullable(),
  usageSource: SessionUsageSourceSchema,
  costUsd: z.number().nonnegative().optional(),
  models: z.array(ModelUsageBucketSchema),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  credits: z.number().nonnegative().optional(),
  creditSource: SessionUsageSourceSchema.optional(),
  premiumRequests: z.number().nonnegative().optional(),
  breakdown: SessionUsageBreakdownSchema.optional(),
});
export type SessionUsageSummary = z.infer<typeof SessionUsageSummarySchema>;

export const AgentNodeSnapshotSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  parentAgentId: z.string().optional(),
  ide: IdeSourceSchema,
  status: AgentStatusSchema,
  activeTool: z.string().optional(),
  thinkingSince: z.string().optional(),
  lastEventAt: z.string().optional(),
  toolCalls: z.number().int().nonnegative().default(0),
  messagesSent: z.number().int().nonnegative().default(0),
  messagesReceived: z.number().int().nonnegative().default(0),
  summary: z.string().optional(),
  model: z.string().optional(),
  usage: AgentUsageMetricsSchema.optional(),
});
export type AgentNodeSnapshot = z.infer<typeof AgentNodeSnapshotSchema>;

export const AgentEdgeSnapshotSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  count: z.number().int().nonnegative(),
  lastKind: EventKindSchema.optional(),
  lastTs: z.string().optional(),
});
export type AgentEdgeSnapshot = z.infer<typeof AgentEdgeSnapshotSchema>;

export const SessionCountersSchema = z.object({
  totalEvents: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  boardMutations: z.number().int().nonnegative(),
  activeAgents: z.number().int().nonnegative(),
  completedAgents: z.number().int().nonnegative(),
});
export type SessionCounters = z.infer<typeof SessionCountersSchema>;

export const SessionTeamRosterEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  role: z.string().optional(),
});
export type SessionTeamRosterEntry = z.infer<typeof SessionTeamRosterEntrySchema>;

export const PendingQuestionOptionSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
});
export type PendingQuestionOption = z.infer<typeof PendingQuestionOptionSchema>;

export const PendingQuestionTypeSchema = z.enum([
  "single_select",
  "multi_select",
  "text",
]);
export type PendingQuestionType = z.infer<typeof PendingQuestionTypeSchema>;

export const PendingQuestionItemSchema = z.object({
  id: z.string().optional(),
  header: z.string().optional(),
  question: z.string(),
  type: PendingQuestionTypeSchema,
  options: z.array(PendingQuestionOptionSchema),
  allowCustomInput: z.boolean().optional(),
  defaultValue: z.string().optional(),
});
export type PendingQuestionItem = z.infer<typeof PendingQuestionItemSchema>;

export const PROMPT_SOURCES = [
  "native",
  "studio-mcp",
  "studio-vscode-lm",
] as const;
export const PromptSourceSchema = z.enum(PROMPT_SOURCES);
export type PromptSource = z.infer<typeof PromptSourceSchema>;

export const PROMPT_STATUSES = [
  "pending",
  "answered",
  "canceled",
  "expired",
] as const;
export const PromptStatusSchema = z.enum(PROMPT_STATUSES);
export type PromptStatus = z.infer<typeof PromptStatusSchema>;

export const PendingHumanPromptSchema = z.object({
  id: z.string(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  agentId: z.string(),
  agentLabel: z.string(),
  kind: z.enum(["question", "approval"]),
  title: z.string(),
  summary: z.string().optional(),
  questions: z.array(PendingQuestionItemSchema),
  options: z
    .array(
      z.object({
        label: z.string(),
        recommended: z.boolean().optional(),
      }),
    )
    .optional(),
  ts: z.string().optional(),
  blockingToolCall: z.boolean(),
  likelyApproval: z.boolean().optional(),
  directReply: z.boolean().optional(),
  promptSource: PromptSourceSchema.optional(),
  status: PromptStatusSchema.optional(),
  answerText: z.string().optional(),
  answers: z.record(z.string(), z.unknown()).optional(),
  cancelReason: z.string().optional(),
  supersededBy: z.string().optional(),
  expiresAt: z.string().optional(),
  sessionId: z.string().optional(),
  workspacePath: z.string().optional(),
  projectId: z.string().optional(),
  ide: IdeSourceSchema.optional(),
  mockupId: z.string().optional(),
  mockupSlug: z.string().optional(),
  unreadFeedback: z
    .array(
      z.custom<MockupChatMessage>(
        (v) => Boolean(v && typeof v === "object"),
      ),
    )
    .optional(),
});
export type PendingHumanPrompt = z.infer<typeof PendingHumanPromptSchema>;

export const PromptBridgeQuestionInputSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  header: z.string().max(120).optional(),
  question: z.string().trim().min(1).max(2000),
  type: PendingQuestionTypeSchema.optional(),
  options: z.array(PendingQuestionOptionSchema).max(25).optional(),
  allowCustomInput: z.boolean().optional(),
  defaultValue: z.string().max(2000).optional(),
});

export const PromptBridgeCreateSchema = z.object({
  title: z.string().max(140).optional(),
  summary: z.string().max(500).optional(),
  kind: z.enum(["question", "approval"]).optional(),
  questions: z.array(PromptBridgeQuestionInputSchema).min(1).max(10),
  agentId: z.string().min(1).max(120).optional(),
  agentLabel: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  workspacePath: z.string().min(1).max(1024).optional(),
  projectId: z.string().min(1).max(120).optional(),
  ide: IdeSourceSchema.optional(),
  toolName: z.string().min(1).max(120).optional(),
  toolCallId: z.string().min(1).max(200).optional(),
  promptSource: z.enum(["studio-mcp", "studio-vscode-lm"]).optional(),
  mockupId: z.string().trim().min(1).max(260).optional(),
  autoConsumeQueued: z.boolean().optional(),
  timeoutMs: z.number().int().min(5000).max(1_800_000).default(600_000),
});
export type PromptBridgeCreateInput = z.input<typeof PromptBridgeCreateSchema>;
export type PromptBridgeCreateParsed = z.infer<typeof PromptBridgeCreateSchema>;

export const PromptBridgeAnswerSchema = z.object({
  answerText: z.string().trim().min(1).max(32_768),
  answers: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
  responder: z.string().max(120).optional(),
});
export type PromptBridgeAnswerInput = z.infer<typeof PromptBridgeAnswerSchema>;

export const PromptBridgeCancelSchema = z.object({
  reason: z.string().max(512).optional(),
});
export type PromptBridgeCancelInput = z.infer<typeof PromptBridgeCancelSchema>;

export const SessionSnapshotSchema = z.object({
  sessionId: z.string().min(1),
  ide: IdeSourceSchema,
  projectId: z.string().optional(),
  workspacePath: z.string().optional(),
  updatedAt: z.string().min(1),
  status: AgentStatusSchema,
  waitingOn: z.string().nullable().optional(),
  agents: z.array(AgentNodeSnapshotSchema),
  edges: z.array(AgentEdgeSnapshotSchema),
  events: z.array(NormalizedEventSchema),
  counters: SessionCountersSchema,
  usage: SessionUsageSummarySchema.optional(),
  teamRoster: z.array(SessionTeamRosterEntrySchema).optional(),
  modelContextWindows: z.record(z.string(), z.number().int().positive()).optional(),
  pendingPrompts: z.array(PendingHumanPromptSchema).optional(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const USAGE_INSIGHTS_WINDOWS = ["24h", "7d", "30d", "all"] as const;
export const UsageInsightsWindowSchema = z.enum(USAGE_INSIGHTS_WINDOWS);
export type UsageInsightsWindow = z.infer<typeof UsageInsightsWindowSchema>;

export const INSIGHT_CATEGORIES = [
  "cache",
  "model_routing",
  "context_health",
  "tool_churn",
  "delegation",
  "cost",
] as const;
export const InsightCategorySchema = z.enum(INSIGHT_CATEGORIES);
export type InsightCategory = z.infer<typeof InsightCategorySchema>;

export const UsageInsightsScopeSchema = z.object({
  window: UsageInsightsWindowSchema,
  ide: z.string().optional(),
  project: z.string().optional(),
  workspace: z.string().optional(),
  multiOnly: z.boolean().optional(),
  sessionCount: z.number().int().nonnegative(),
  totalMatchingSessions: z.number().int().nonnegative(),
  truncated: z.boolean(),
  sessionIds: z.array(z.string()),
  generatedAt: z.string().min(1),
});
export type UsageInsightsScope = z.infer<typeof UsageInsightsScopeSchema>;

export const UsageInsightsSummarySchema = z.object({
  sessionCount: z.number().int().nonnegative(),
  completedSessions: z.number().int().nonnegative(),
  multiAgentSessions: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  uncachedInputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  cacheHitRate: z.number().min(0).max(100),
  effectiveMultiplier: z.number().min(0),
  totalCostUsd: z.number().nonnegative(),
  totalCredits: z.number().nonnegative(),
  costSource: SessionUsageSourceSchema,
  estimatedCacheSavingsUsd: z.number().nonnegative(),
  estimatedCacheSavingsCredits: z.number().nonnegative(),
  estimatedPotentialSavingsUsd: z.number().nonnegative(),
  estimatedPotentialSavingsCredits: z.number().nonnegative(),
  totalTurns: z.number().int().nonnegative(),
  totalToolCalls: z.number().int().nonnegative(),
  totalToolErrors: z.number().int().nonnegative(),
  toolErrorRate: z.number().min(0).max(100),
  avgTokensPerTurn: z.number().nonnegative(),
  avgCostUsdPerSession: z.number().nonnegative(),
  avgCreditsPerSession: z.number().nonnegative(),
  avgDurationSeconds: z.number().nonnegative(),
  totalPremiumRequests: z.number().nonnegative().optional(),
});
export type UsageInsightsSummary = z.infer<typeof UsageInsightsSummarySchema>;

export const UsageTrendBucketSchema = z.object({
  bucketKey: z.string().min(1),
  label: z.string().min(1),
  sessionCount: z.number().int().nonnegative(),
  multiAgentCount: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheHitRate: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  avgTokensPerTurn: z.number().nonnegative(),
  avgCostUsdPerSession: z.number().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  toolErrors: z.number().int().nonnegative(),
  toolErrorRate: z.number().min(0).max(100),
});
export type UsageTrendBucket = z.infer<typeof UsageTrendBucketSchema>;

export const RoleBenchmarkEntrySchema = z.object({
  agentKey: z.string().min(1),
  label: z.string().min(1),
  configuredTier: ModelTierSchema.optional(),
  observedTiers: z.array(ModelTierSchema),
  modelsUsed: z.array(z.string()),
  sessionCount: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  errorRate: z.number().min(0).max(100),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  cacheHitRate: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  sharePercent: z.number().min(0).max(100),
  avgPeakContextPercent: z.number().min(0).max(100),
  smartZoneRatePercent: z.number().min(0).max(100),
  dominantCategory: WorkCategoryIdSchema,
  reasoningBleedCredits: z.number().nonnegative(),
});
export type RoleBenchmarkEntry = z.infer<typeof RoleBenchmarkEntrySchema>;
export const RoleBenchmarkRowSchema = RoleBenchmarkEntrySchema;
export type RoleBenchmarkRow = RoleBenchmarkEntry;

export const IdeBenchmarkEntrySchema = z.object({
  ide: IdeSourceSchema,
  sessionCount: z.number().int().nonnegative(),
  multiAgentRatePercent: z.number().min(0).max(100),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  cacheHitRate: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  avgCreditsPerSession: z.number().nonnegative(),
  toolErrorRate: z.number().min(0).max(100),
  smartZoneRatePercent: z.number().min(0).max(100),
  premiumRequests: z.number().nonnegative().optional(),
});
export type IdeBenchmarkEntry = z.infer<typeof IdeBenchmarkEntrySchema>;

export const ToolChurnEntrySchema = z.object({
  toolName: z.string().min(1),
  category: WorkCategoryIdSchema,
  calls: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  errorRate: z.number().min(0).max(100),
  repeatBurstCount: z.number().int().nonnegative(),
  twoStrikeViolations: z.number().int().nonnegative(),
  affectedAgents: z.array(z.string()),
  estimatedWasteTokens: z.number().int().nonnegative(),
});
export type ToolChurnEntry = z.infer<typeof ToolChurnEntrySchema>;

export const ContextHealthSummarySchema = z.object({
  evaluatedAgentRuns: z.number().int().nonnegative(),
  smartZoneCount: z.number().int().nonnegative(),
  driftZoneCount: z.number().int().nonnegative(),
  compactZoneCount: z.number().int().nonnegative(),
  smartZoneAdherencePercent: z.number().min(0).max(100),
  handoffThresholdCrossings: z.number().int().nonnegative(),
  handoffsRecorded: z.number().int().nonnegative(),
  unhandledDriftSessions: z.number().int().nonnegative(),
  avgPeakContextPercent: z.number().min(0).max(100),
});
export type ContextHealthSummary = z.infer<typeof ContextHealthSummarySchema>;

export const DelegationEfficiencySummarySchema = z.object({
  multiAgentSessionCount: z.number().int().nonnegative(),
  avgSubagentsPerMultiSession: z.number().nonnegative(),
  orchestrationSharePercent: z.number().min(0).max(100),
  rootSharePercent: z.number().min(0).max(100),
  trivialSubagentSpawns: z.number().int().nonnegative(),
  totalSubagentSpawns: z.number().int().nonnegative(),
});
export type DelegationEfficiencySummary = z.infer<
  typeof DelegationEfficiencySummarySchema
>;

export const ActionableEfficiencyInsightSchema = EfficiencyInsightSchema.extend({
  insightCategory: InsightCategorySchema,
  ruleId: z.string().min(1),
  sessionCount: z.number().int().nonnegative(),
  sampleSessionIds: z.array(z.string()),
  sampleToolNames: z.array(z.string()).optional(),
  suggestedTarget: z.string().optional(),
  retroActionHint: z.string().optional(),
});
export type ActionableEfficiencyInsight = z.infer<
  typeof ActionableEfficiencyInsightSchema
>;

export const RecentSessionInsightRowSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string().optional(),
  ide: IdeSourceSchema,
  projectId: z.string().optional(),
  workspacePath: z.string().optional(),
  updatedAt: z.string().min(1),
  durationSeconds: z.number().nonnegative(),
  status: AgentStatusSchema,
  isMultiAgent: z.boolean(),
  agentCount: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  toolErrors: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  freshTokens: z.number().int().nonnegative(),
  cacheHitRate: z.number().min(0).max(100),
  costUsd: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  peakContextPercent: z.number().min(0).max(100),
  topInsightTitle: z.string().optional(),
  insightCount: z.number().int().nonnegative(),
});
export type RecentSessionInsightRow = z.infer<
  typeof RecentSessionInsightRowSchema
>;

export const UsageInsightsResponseSchema = z.object({
  ok: z.boolean(),
  scope: UsageInsightsScopeSchema,
  summary: UsageInsightsSummarySchema,
  trends: z.array(UsageTrendBucketSchema),
  insights: z.array(ActionableEfficiencyInsightSchema),
  composition: TokenCompositionBreakdownSchema,
  byCategory: z.array(CategoryUsageBucketSchema),
  byRole: z.array(RoleBenchmarkEntrySchema),
  byModel: z.array(ModelUsageBucketSchema),
  byTier: z.array(TierUsageBucketSchema),
  byIde: z.array(IdeBenchmarkEntrySchema),
  toolChurn: z.array(ToolChurnEntrySchema),
  contextHealth: ContextHealthSummarySchema,
  delegation: DelegationEfficiencySummarySchema,
  recentSessions: z.array(RecentSessionInsightRowSchema),
  unavailable: z.boolean().optional(),
  error: z.string().optional(),
});
export type UsageInsightsResponse = z.infer<typeof UsageInsightsResponseSchema>;
export const UsageInsightsReportSchema = UsageInsightsResponseSchema;
export type UsageInsightsReport = UsageInsightsResponse;

export const RetrospectiveRecordSummarySchema = z.object({
  fileName: z.string().min(1),
  date: z.string().min(1),
  summaryLine: z.string(),
  title: z.string().optional(),
  sessionId: z.string().optional(),
  updatedAt: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  content: z.string().optional(),
});
export type RetrospectiveRecordSummary = z.infer<
  typeof RetrospectiveRecordSummarySchema
>;

export const RetrospectiveBaselineSchema = z.object({
  window: UsageInsightsWindowSchema,
  sessionCount: z.number().int().nonnegative(),
  avgTotalTokens: z.number().nonnegative(),
  avgFreshTokens: z.number().nonnegative(),
  avgCredits: z.number().nonnegative(),
  avgCostUsd: z.number().nonnegative(),
  avgCacheHitRate: z.number().min(0).max(100),
  avgTokensPerTurn: z.number().nonnegative(),
  avgToolErrorRate: z.number().min(0).max(100),
  smartZoneAdherencePercent: z.number().min(0).max(100),
});
export type RetrospectiveBaseline = z.infer<typeof RetrospectiveBaselineSchema>;

export const RetrospectiveDeltasSchema = z.object({
  creditsDeltaPercent: z.number().nullable(),
  cacheHitDeltaPoints: z.number(),
  tokensPerTurnDeltaPercent: z.number().nullable(),
  toolErrorDeltaPoints: z.number(),
});
export type RetrospectiveDeltas = z.infer<typeof RetrospectiveDeltasSchema>;

export const RetrospectiveRoleComparisonEntrySchema = z.object({
  agentId: z.string().min(1),
  role: z.string().min(1),
  model: z.string().min(1),
  observedTier: ModelTierSchema,
  configuredTier: ModelTierSchema.optional(),
  tierMismatch: z.boolean(),
  dominantCategory: WorkCategoryIdSchema,
  totalTokens: z.number().int().nonnegative(),
  credits: z.number().nonnegative(),
  peakContextPercent: z.number().min(0).max(100),
  toolCalls: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
});
export type RetrospectiveRoleComparisonEntry = z.infer<
  typeof RetrospectiveRoleComparisonEntrySchema
>;

export const SessionRetrospectivePacketSchema = z.object({
  ok: z.boolean(),
  session: RecentSessionInsightRowSchema,
  baseline: RetrospectiveBaselineSchema,
  deltas: RetrospectiveDeltasSchema,
  sessionInsights: z.array(ActionableEfficiencyInsightSchema),
  roleComparison: z.array(RetrospectiveRoleComparisonEntrySchema),
  topToolChurn: z.array(ToolChurnEntrySchema),
  priorRetrospectives: z.array(RetrospectiveRecordSummarySchema),
});
export type SessionRetrospectivePacket = z.infer<
  typeof SessionRetrospectivePacketSchema
>;

export function createDeterministicEventId(parts: readonly (string | undefined)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part ?? "");
    hash.update("\u001f");
  }
  return hash.digest("hex").slice(0, 16);
}
