import { z } from "zod";
import {
  IdeSourceSchema,
  PendingQuestionItemSchema,
} from "./telemetry.js";

export function deriveMockupSlug(relPath: string): string {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const basename = parts[parts.length - 1] ?? relPath;
  if (basename.toLowerCase() === "mockup.html" && parts.length >= 2) {
    return parts[parts.length - 2]!;
  }
  return basename.replace(/\.html$/i, "") || basename;
}

export const MockupElementContextSchema = z.object({
  selector: z.string().trim().min(1).max(256).optional(),
  tag: z.string().trim().min(1).max(32).optional(),
  textPreview: z.string().trim().min(1).max(240).optional(),
  rect: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().nonnegative(),
      height: z.number().finite().nonnegative(),
    })
    .optional(),
});
export type MockupElementContext = z.infer<typeof MockupElementContextSchema>;

export const MockupChatMessageRoleSchema = z.enum(["human", "agent", "system"]);
export type MockupChatMessageRole = z.infer<typeof MockupChatMessageRoleSchema>;

export const MockupChatMessageKindSchema = z.enum([
  "chat",
  "prompt",
  "answer",
  "feedback_note",
  "system",
]);
export type MockupChatMessageKind = z.infer<typeof MockupChatMessageKindSchema>;

export const MockupChatDeliverySchema = z.enum([
  "answered_prompt",
  "queued",
  "logged",
]);
export type MockupChatDelivery = z.infer<typeof MockupChatDeliverySchema>;

export const MockupChatMessageSchema = z.object({
  id: z.string().min(1).max(128),
  ts: z.string().min(1),
  epochMs: z.number().int().nonnegative(),
  mockupId: z.string().min(1).max(260),
  slug: z.string().min(1).max(160),
  role: MockupChatMessageRoleSchema,
  authorId: z.string().min(1).max(120),
  authorLabel: z.string().min(1).max(120),
  targetAgentId: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  ide: IdeSourceSchema.optional(),
  text: z.string().trim().min(1).max(32_768),
  viewport: z.string().max(64).optional(),
  elementContext: MockupElementContextSchema.optional(),
  promptId: z.string().min(1).max(128).optional(),
  kind: MockupChatMessageKindSchema,
  delivery: MockupChatDeliverySchema.optional(),
  unreadByAgent: z.boolean().default(false),
  readAt: z.string().optional(),
  readByAgentId: z.string().max(120).optional(),
  questions: z.array(PendingQuestionItemSchema).optional(),
  answers: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
});
export type MockupChatMessage = z.infer<typeof MockupChatMessageSchema>;

export const MockupChatPostSchema = z.object({
  id: z.string().trim().min(1).max(260),
  text: z.string().trim().min(1).max(32_768),
  project: z.string().trim().min(1).max(120).optional(),
  workspace: z.string().trim().min(1).max(1024).optional(),
  role: z.enum(["human", "agent"]).optional(),
  authorId: z.string().trim().min(1).max(120).optional(),
  authorLabel: z.string().trim().min(1).max(120).optional(),
  targetAgentId: z.string().trim().min(1).max(120).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  ide: IdeSourceSchema.optional(),
  viewport: z.string().trim().max(64).optional(),
  elementContext: MockupElementContextSchema.optional(),
  answerPromptId: z.string().trim().min(1).max(128).optional(),
  answers: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
  markRead: z.boolean().optional(),
});
export type MockupChatPostInput = z.infer<typeof MockupChatPostSchema>;

export const MockupChatMarkReadSchema = z.object({
  id: z.string().trim().min(1).max(260),
  project: z.string().trim().min(1).max(120).optional(),
  workspace: z.string().trim().min(1).max(1024).optional(),
  agentId: z.string().trim().min(1).max(120).optional(),
  agentLabel: z.string().trim().min(1).max(120).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  ide: IdeSourceSchema.optional(),
  upToId: z.string().trim().min(1).max(128).optional(),
  upToEpochMs: z.number().int().nonnegative().optional(),
});
export type MockupChatMarkReadInput = z.infer<typeof MockupChatMarkReadSchema>;

export const MockupStubPostSchema = z.object({
  workspace: z.string().trim().min(1).max(1024).optional(),
  project: z.string().trim().min(1).max(120).optional(),
  slug: z.string().trim().min(1).max(160).optional(),
  mockupId: z.string().trim().min(1).max(260).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().trim().min(1).max(1000).optional(),
  agentId: z.string().trim().min(1).max(120).optional(),
  agentLabel: z.string().trim().min(1).max(120).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  ide: IdeSourceSchema.optional(),
});
export type MockupStubPostInput = z.infer<typeof MockupStubPostSchema>;

export type MockupChatTargetSource =
  | "pending_prompt"
  | "chat_history"
  | "active_session"
  | "team_roster";

export interface MockupChatTarget {
  agentId: string;
  agentLabel: string;
  sessionId?: string;
  ide?: string;
  status?: string;
  source: MockupChatTargetSource;
}

export const MockupActivityPhaseSchema = z.enum([
  "idle",
  "queued",
  "resumed",
  "thinking",
  "working",
  "waiting",
  "updated",
  "completed",
  "blocked",
  "stale",
]);
export type MockupActivityPhase = z.infer<typeof MockupActivityPhaseSchema>;

export const MockupActivityStepSchema = z.object({
  id: z.string().min(1),
  ts: z.string().min(1),
  epochMs: z.number().nonnegative(),
  kind: z.enum(["thought", "tool", "asset", "status"]),
  toolName: z.string().min(1).optional(),
  summary: z.string(),
  status: z.enum(["running", "ok", "error"]).optional(),
});
export type MockupActivityStep = z.infer<typeof MockupActivityStepSchema>;

export const MockupActivityTriggerSchema = z.enum([
  "prompt_answered",
  "queued_consumed",
  "human_message",
  "file_activity",
  "telemetry",
]);
export type MockupActivityTrigger = z.infer<typeof MockupActivityTriggerSchema>;

export const MockupAgentActivitySchema = z.object({
  mockupId: z.string().min(1),
  slug: z.string().min(1),
  phase: MockupActivityPhaseSchema,
  active: z.boolean(),
  agentId: z.string().min(1),
  agentLabel: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  ide: IdeSourceSchema.optional(),
  headline: z.string(),
  detail: z.string().optional(),
  startedAtMs: z.number().nonnegative(),
  updatedAtMs: z.number().nonnegative(),
  lastTrigger: MockupActivityTriggerSchema.optional(),
  pendingReplyAtMs: z.number().nonnegative().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  recentSteps: z.array(MockupActivityStepSchema).optional(),
  assetUpdatedAtMs: z.number().nonnegative().optional(),
  isStale: z.boolean().optional(),
});
export type MockupAgentActivity = z.infer<typeof MockupAgentActivitySchema>;

export const MockupSseReasonSchema = z.enum([
  "asset",
  "chat",
  "feedback",
  "prompt",
  "list",
  "activity",
]);
export type MockupSseReason = z.infer<typeof MockupSseReasonSchema>;

export const MockupSseEventSchema = z.object({
  type: z.literal("mockup_update"),
  ts: z.string().min(1),
  mockupId: z.string().optional(),
  slug: z.string().optional(),
  projectId: z.string().optional(),
  reasons: z.array(MockupSseReasonSchema),
  is_stub: z.boolean().optional(),
  assetMtimeMs: z.number().optional(),
  chatMtimeMs: z.number().optional(),
  feedbackMtimeMs: z.number().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  activity: MockupAgentActivitySchema.optional(),
});
export type MockupSseEvent = z.infer<typeof MockupSseEventSchema>;
