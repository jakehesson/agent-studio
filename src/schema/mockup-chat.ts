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
  upToId: z.string().trim().min(1).max(128).optional(),
  upToEpochMs: z.number().int().nonnegative().optional(),
});
export type MockupChatMarkReadInput = z.infer<typeof MockupChatMarkReadSchema>;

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

export type MockupSseReason = "asset" | "chat" | "feedback" | "prompt" | "list";

export interface MockupSseEvent {
  type: "mockup_update";
  ts: string;
  mockupId?: string;
  slug?: string;
  projectId?: string;
  reasons: MockupSseReason[];
  assetMtimeMs?: number;
  chatMtimeMs?: number;
  feedbackMtimeMs?: number;
  unreadCount?: number;
}
