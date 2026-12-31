export type IdeSource =
  | "antigravity"
  | "claude-code"
  | "copilot-vscode"
  | "mcp"
  | "unknown";

export type IdeFilter = "all" | "antigravity" | "claude-code" | "copilot-vscode";
export type HostIde = "antigravity" | "claude-code" | "copilot-vscode";

export interface EmbedScope {
  embedMode: boolean;
  lockedIde: HostIde | null;
  lockedWorkspace: string;
  mcpAppMode?: boolean;
}

export type TelemetryChannel = "passive" | "hook" | "mcp";

export type AgentStatus =
  | "THINKING"
  | "WORKING"
  | "WAITING"
  | "BLOCKED"
  | "DONE"
  | "IDLE";

export type NodeType = "agent" | "human" | "external";

export type NormalizedEventKind =
  | "session_start"
  | "user_input"
  | "thinking_start"
  | "tool_start"
  | "tool_end"
  | "subagent_spawn"
  | "subagent_done"
  | "message"
  | "board_mutation"
  | "assistant_turn_end";

export type MediaRefAction =
  | "created"
  | "edited"
  | "examined"
  | "attached"
  | "referenced";

export type MediaRefSource =
  | "tool_args"
  | "tool_result"
  | "attachment"
  | "markdown";

export type MediaRefStatus = "pending" | "ready" | "error";

export interface MediaRef {
  /** Opaque deterministic session-scoped ID: `m_<16-hex>` (or `p_<16-hex>` while pending without a path). */
  id: string;
  /** Original path or filename emitted by tool/envelope (never truncated by arg sanitizers). */
  rawPath: string;
  /** Canonical POSIX-normalized path used for intra-session dedup (optional when only ImageName is known). */
  normalizedPath?: string;
  /** Basename label shown in cards and chips. */
  label: string;
  action: MediaRefAction;
  source: MediaRefSource;
  status: MediaRefStatus;
  /** Optional source image path when creating a derivative (`edit_image`, `generate_image` with `ImagePaths`). */
  sourcePaths?: string[];
  mimeType?: string;
  toolName?: string;
  toolCallId?: string;
}

export interface NormalizedEvent {
  id: string;
  mergeKey?: string;
  ts: string;
  epoch: number;
  ide: IdeSource;
  channel?: TelemetryChannel;
  sessionId: string;
  workspacePath?: string;
  projectId?: string;
  agentId: string;
  agentLabel?: string;
  parentAgentId?: string;
  kind: NormalizedEventKind;
  toolName?: string;
  toolCallId?: string;
  toolSignature?: string;
  targetAgentId?: string;
  summary: string;
  bodyLength?: number;
  bodyTruncated?: boolean;
  payload?: Record<string, unknown>;
  mediaRefs?: MediaRef[];
}

export type WorkCategoryId =
  | "exploration_reads"
  | "code_editing"
  | "shell_build_tests"
  | "reasoning_planning"
  | "orchestration_subagents"
  | "board_mcp_workflow"
  | "web_docs_external"
  | "conversation_overhead";

export type BreakdownAttribution = "exact" | "attributed" | "estimated";
export type ReasoningSource = "exact" | "estimated" | "none";
export type UsageBreakdownWindow = "session" | "24h" | "7d" | "all";

export interface TokenCompositionBreakdown {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  nonReasoningOutputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  freshTokens: number;
  cacheSplitKnown: boolean;
  cacheHitRate: number;
  effectiveMultiplier: number;
  reasoningSource: ReasoningSource;
}

export interface CategoryUsageBucket {
  category: WorkCategoryId;
  label: string;
  attribution: BreakdownAttribution;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  freshTokens: number;
  totalTokens: number;
  sharePercent: number;
  freshSharePercent: number;
  costUsd: number;
  credits: number;
  eventCount: number;
  toolCalls: number;
  errorCount: number;
  topTools: string[];
}

export interface AgentBreakdownEntry {
  agentId: string;
  label: string;
  role: string;
  model: string;
  tier: ModelTier;
  usageSource: "exact" | "estimated";
  costSource: "exact" | "estimated";
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  freshTokens: number;
  totalTokens: number;
  sharePercent: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  premiumRequests?: number;
  toolCalls: number;
  turns: number;
  dominantCategory: WorkCategoryId;
}

export interface TierUsageBucket {
  tier: ModelTier;
  agentCount: number;
  modelCount: number;
  totalTokens: number;
  freshTokens: number;
  sharePercent: number;
  costUsd: number;
  credits: number;
  premiumRequests?: number;
}

export interface EfficiencyInsight {
  id: string;
  severity: "info" | "opportunity" | "warning";
  title: string;
  detail: string;
  recommendation: string;
  metricValue: number;
  metricUnit: "%" | "tokens" | "credits" | "count";
  estimatedSavingsTokens?: number;
  estimatedSavingsCredits?: number;
  estimatedSavingsUsd?: number;
  affectedAgentIds?: string[];
}

export interface SessionUsageBreakdownTotals {
  costUsd: number;
  costSource: "exact" | "estimated" | "mixed";
  credits: number;
  creditUnit: "compute_credits";
  creditSource: "exact" | "estimated" | "mixed";
  premiumRequests?: number;
  turns: number;
}

export interface SessionUsageBreakdown {
  composition: TokenCompositionBreakdown;
  byCategory: CategoryUsageBucket[];
  byAgent: AgentBreakdownEntry[];
  byModel: ModelUsageBucket[];
  byTier: TierUsageBucket[];
  insights: EfficiencyInsight[];
  totals: SessionUsageBreakdownTotals;
}

export interface UsageBreakdownScope {
  window: UsageBreakdownWindow;
  ide?: string;
  project?: string;
  workspace?: string;
  sessionId?: string;
  agentId?: string;
  multiOnly?: boolean;
  sessionCount: number;
  sessionIds: string[];
}

export interface UsageBreakdownResponse {
  ok: boolean;
  scope: UsageBreakdownScope;
  summary: SessionUsageSummary;
  breakdown: SessionUsageBreakdown;
  unavailable?: boolean;
  error?: string;
}

export interface AgentUsageMetrics {
  model: string;
  modelSource: "exact" | "inherited" | "definition" | "unknown";
  usageSource: "exact" | "estimated";
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  contextTokens: number;
  contextWindow: number;
  nominalContextWindow?: number;
  contextPercent: number;
  costUsd?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  reasoningSource?: ReasoningSource;
  tier?: ModelTier;
  credits?: number;
  creditSource?: "exact" | "estimated";
  premiumMultiplier?: number;
  premiumRequests?: number;
  turns?: number;
  dominantCategory?: WorkCategoryId;
}

export interface ModelUsageBucket {
  model: string;
  agentCount: number;
  totalTokens: number;
  sharePercent: number;
  tier?: ModelTier;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  costSource?: "exact" | "estimated" | "mixed";
  credits?: number;
  premiumMultiplier?: number;
  premiumRequests?: number;
}

export interface SessionUsageSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  peakContextPercent: number;
  peakContextAgentId: string | null;
  usageSource: "exact" | "estimated" | "mixed";
  costUsd?: number;
  models: ModelUsageBucket[];
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  credits?: number;
  creditSource?: "exact" | "estimated" | "mixed";
  premiumRequests?: number;
  breakdown?: SessionUsageBreakdown;
}

export interface AgentRecentAction {
  ts: string;
  text: string;
  kind: NormalizedEventKind;
  toolName?: string;
  routineEnd?: boolean;
  isError?: boolean;
}

export interface AgentNodeSnapshot {
  id: string;
  label: string;
  parentAgentId?: string;
  nodeType?: NodeType;
  ide: IdeSource;
  status: AgentStatus;
  model?: string;
  usage?: AgentUsageMetrics;
  activeTool?: string;
  thinkingSince?: string;
  thinkingEpoch?: number;
  lastEventAt?: string;
  lastEpoch?: number;
  steps?: number;
  toolCalls: number;
  messagesSent: number;
  messagesReceived: number;
  summary?: string;
  role?: string;
  recentActions?: AgentRecentAction[];
  pendingPrompt?: PendingHumanPrompt | null;
}

export interface AgentEdgeSnapshot {
  from: string;
  to: string;
  count: number;
  lastKind?: NormalizedEventKind;
  lastTs?: string;
}

export interface SessionCounters {
  totalEvents: number;
  toolCalls: number;
  messages: number;
  boardMutations: number;
  activeAgents: number;
  completedAgents: number;
}

export interface DiscoveredSessionSummary {
  sessionId: string;
  ide: IdeSource;
  projectId?: string;
  workspacePath?: string;
  title?: string;
  status: AgentStatus;
  waitingOn?: string | null;
  isWaiting?: boolean;
  isCompleted?: boolean;
  isMultiAgent?: boolean;
  agentCount?: number;
  updatedAt?: string;
  mtimeMs?: number;
}

export interface RegisteredProject {
  id: string;
  title?: string;
  name?: string;
  rootPath?: string;
  path?: string;
  boardPath?: string;
}

export interface PendingQuestionOption {
  id?: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface PendingQuestionItem {
  id?: string;
  header?: string;
  question: string;
  type: "single_select" | "multi_select" | "text";
  options: PendingQuestionOption[];
  allowCustomInput?: boolean;
  defaultValue?: string;
}

export type PromptSource = "native" | "studio-mcp" | "studio-vscode-lm";

export type PromptStatus = "pending" | "answered" | "canceled" | "expired";

export interface PendingHumanPrompt {
  id: string;
  toolCallId?: string;
  toolName?: string;
  agentId: string;
  agentLabel: string;
  kind: "question" | "approval";
  title: string;
  summary?: string;
  questions: PendingQuestionItem[];
  options?: Array<{ label: string; recommended?: boolean }>;
  ts?: string;
  blockingToolCall: boolean;
  likelyApproval?: boolean;
  directReply?: boolean;
  promptSource?: PromptSource;
  status?: PromptStatus;
  answerText?: string;
  answers?: Record<string, unknown>;
  expiresAt?: string;
  sessionId?: string;
  workspacePath?: string;
  ide?: IdeSource;
  mockupId?: string;
  mockupSlug?: string;
  unreadFeedback?: MockupChatMessage[];
  cancelReason?: string;
  supersededBy?: string;
}

export interface ReplyToHostRequest {
  sessionId?: string;
  agentId: string;
  promptId?: string;
  text: string;
  blockingToolCall: boolean;
  directReply?: boolean;
  promptSource?: PromptSource;
  answers?: Record<string, string | string[]>;
}

export interface ReplyToHostResult {
  ok: boolean;
  mode: "sent" | "prefilled" | "copied" | "focused_copied" | "answered" | "canceled" | "error";
  message: string;
  conflict?: boolean;
  status?: PromptStatus;
}

export interface ReplyCapabilities {
  canSendMessage: boolean;
  isMcpApp: boolean;
  isEmbed: boolean;
}

export interface FocusNativeChatResult {
  ok: boolean;
  mode: "focused" | "unavailable" | "error";
  message: string;
}

export interface TeamRosterRef {
  id: string;
  name?: string;
  role?: string;
}

export interface SessionEventWindow {
  cap: number;
  retainedCount: number;
  evictedCount: number;
  oldestEventId?: string;
}

export interface SessionSnapshot {
  sessionId: string;
  ide: IdeSource;
  projectId?: string;
  workspacePath?: string;
  updatedAt: string;
  serverTime?: string;
  status: AgentStatus;
  waitingOn?: string | null;
  isWaiting?: boolean;
  isCompleted?: boolean;
  isMultiAgent?: boolean;
  agents: AgentNodeSnapshot[];
  edges: AgentEdgeSnapshot[];
  events: NormalizedEvent[];
  eventWindow?: SessionEventWindow;
  counters: SessionCounters;
  usage?: SessionUsageSummary;
  sessions?: DiscoveredSessionSummary[];
  boardProjects?: RegisteredProject[];
  pendingPrompts?: PendingHumanPrompt[];
  definitions?: TeamDefinitionEntry[];
  teamRoster?: TeamRosterRef[];
  modelContextWindows?: Record<string, number>;
  workspaceStatus?: WorkspaceSetupStatus;
}

export interface SessionsResponse {
  sessions: DiscoveredSessionSummary[];
  projects: RegisteredProject[];
}

/* ---------- Agile Board Types ---------- */

export type BoardState =
  | "backlog"
  | "ready"
  | "design"
  | "dev"
  | "test"
  | "done"
  | "blocked";

export type BugSeverity = "S1" | "S2" | "S3" | "S4";

export type HandoffStatus =
  | "pending_handoff"
  | "pending_split"
  | "resumed"
  | "cleared";

export type HandoffKind = "fresh_context" | "task_split";

export interface SplitProposal {
  title: string;
  role: string;
  ac?: string[];
  deps?: string[];
  rationale?: string;
}

export interface ContextHandoffRecord {
  status: HandoffStatus;
  kind: HandoffKind;
  created_at: string;
  actor: string;
  session_id?: string;
  agent_id?: string;
  context_percent?: number;
  context_tokens?: number;
  context_window?: number;
  target_role?: string;
  recommended_tier?: "fast" | "balanced" | "reasoning";
  reroute_reason?: string;
  compact_focus?: string;
  objective?: string;
  summary: string;
  evidence?: string[];
  decisions?: string[];
  assumptions?: string[];
  unresolved_issues?: string[];
  modified_files?: string[];
  verified_checks?: string[];
  remaining_work?: string[];
  continuation_brief: string;
  split_proposals?: SplitProposal[];
}

export type FeatureColor =
  | "emerald"
  | "cobalt"
  | "coral"
  | "violet"
  | "amber"
  | "teal"
  | "indigo"
  | "rose";

export type FeatureStatus = "active" | "planned" | "completed" | "archived";

export interface FeatureSessionRef {
  session_id: string;
  ide?: string;
  actor?: string;
  first_seen_at: string;
  last_seen_at: string;
}

export interface BoardFeature {
  slug: string;
  title: string;
  color: FeatureColor;
  status: FeatureStatus;
  summary?: string;
  created_at?: string;
  updated_at?: string;
  last_session_id?: string | null;
  last_active_at?: string | null;
  sessions?: FeatureSessionRef[];
}

export interface BoardLeafColumn {
  id: string;
  label: string;
  dot?: string;
  states: BoardState[];
}

export interface BoardColumnGroup {
  id: string;
  label: string;
  children: BoardLeafColumn[];
}

export type BoardColumnEntry = BoardColumnGroup | BoardLeafColumn;

export interface BoardColumnPreset {
  id: string;
  label: string;
  description?: string;
  showBacklogByDefault?: boolean;
  columns: BoardColumnEntry[];
}

export interface FeatureActiveSession {
  sessionId: string;
  ide: IdeSource;
  status: AgentStatus;
  title?: string;
  isWaiting?: boolean;
  waitingOn?: string | null;
  isCompleted?: boolean;
  updatedAt?: string;
  isLive: boolean;
}

export interface BoardItem {
  id: string;
  type: "spike" | "story" | "task" | "bug";
  role: string;
  sprint?: string | null;
  state: BoardState;
  title: string;
  ac?: string[];
  deps?: string[];
  notes?: string[];
  owner?: string | null;
  severity?: BugSeverity | null;
  points?: number | null;
  resolution?: string | null;
  blocked_from?: BoardState | null;
  blocked_reason?: string | null;
  feature?: string | null;
  suite?: string;
  required_checkpoints?: string[];
  created_at?: string;
  handoff?: ContextHandoffRecord | null;
  parent_id?: string | null;
  split_from?: string | null;
}

export interface TestrunRecord {
  id: string;
  suite: string;
  build: string;
  started: string;
  closed?: string;
  status: "running" | "passed" | "failed";
  results: Record<string, string>;
  step_results?: Record<string, Record<string, string>>;
  bugs: string[];
  actor?: string;
  items?: string[];
}

export interface SprintInfo {
  goal?: string;
  status?: string;
  started_at?: string | null;
  closed_at?: string | null;
}

export interface BoardData {
  project?: string;
  milestone?: {
    id: string;
    name: string;
    sprints?: string[];
    final_suite?: string;
  };
  active_sprint?: string | null;
  sprints?: Record<string, SprintInfo>;
  suites?: Record<string, string[]>;
  items: BoardItem[];
  features?: Record<string, BoardFeature>;
  testruns: TestrunRecord[];
}

export interface BoardApiResponse {
  ok?: boolean;
  project?: string;
  projects?: RegisteredProject[];
  board?: BoardData | null;
  counts?: Record<string, number>;
  openBugs?: BoardItem[];
  qaGate?: {
    required?: boolean;
    passedCount?: number;
    blockedItems?: string[];
  };
  errorCode?: WorkspaceGuardCode | string;
  workspaceStatus?: WorkspaceSetupStatus;
  error?: string;
  criticalPath?: BoardCriticalPathReport;
  columnPresets?: BoardColumnPreset[];
  defaultColumnPreset?: string;
  activeSessionsByFeature?: Record<string, FeatureActiveSession[]>;
}

/* ---------- Mockups & Addressable Session Chat Types ---------- */

export interface MockupElementContext {
  selector?: string;
  tag?: string;
  textPreview?: string;
  rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface MockupChatMessage {
  id: string;
  ts: string;
  epochMs: number;
  mockupId: string;
  slug: string;
  role: "human" | "agent" | "system";
  authorId: string;
  authorLabel: string;
  targetAgentId?: string;
  sessionId?: string;
  ide?: IdeSource;
  text: string;
  viewport?: string;
  elementContext?: MockupElementContext;
  promptId?: string;
  kind: "chat" | "prompt" | "answer" | "feedback_note" | "system";
  delivery?: "answered_prompt" | "queued" | "logged";
  unreadByAgent?: boolean;
  readAt?: string;
  readByAgentId?: string;
  questions?: PendingQuestionItem[];
  answers?: Record<string, string | string[]>;
}

export interface MockupChatTarget {
  agentId: string;
  agentLabel: string;
  sessionId?: string;
  ide?: IdeSource;
  status?: AgentStatus | string;
  action?: string;
  source?: string;
}

export type MockupActivityPhase =
  | "idle"
  | "queued"
  | "resumed"
  | "thinking"
  | "working"
  | "waiting"
  | "updated"
  | "completed"
  | "blocked"
  | "stale";

export interface MockupActivityStep {
  id: string;
  ts: string;
  epochMs: number;
  kind: "thought" | "tool" | "asset" | "status";
  toolName?: string;
  summary: string;
  status?: "running" | "ok" | "error";
}

export type MockupStepProgressStatus = "pending" | "in_progress" | "done" | "failed";

export interface MockupStepProgressItem {
  label: string;
  status: MockupStepProgressStatus;
}

export interface MockupStepProgress {
  done: number;
  total: number;
  activeLabel?: string;
  items?: MockupStepProgressItem[];
}

export type MockupDispatcherLifecycleState = "idle" | "watching" | "dispatching";

export interface MockupDispatcherState {
  state: MockupDispatcherLifecycleState;
  agentId: string;
  agentLabel: string;
  targetAgentId?: string;
  watchId?: string;
  sessionId?: string;
  ide?: IdeSource;
  updatedAtMs: number;
  headline: string;
}

export interface MockupAgentActivity {
  mockupId: string;
  slug: string;
  phase: MockupActivityPhase;
  active: boolean;
  agentId: string;
  agentLabel: string;
  sessionId?: string;
  ide?: IdeSource;
  headline: string;
  detail?: string;
  startedAtMs: number;
  updatedAtMs: number;
  lastTrigger?:
    | "prompt_answered"
    | "queued_consumed"
    | "human_message"
    | "file_activity"
    | "telemetry";
  pendingReplyAtMs?: number;
  unreadCount?: number;
  recentSteps?: MockupActivityStep[];
  assetUpdatedAtMs?: number;
  isStale?: boolean;
  activeTool?: string;
  thinkingPreview?: string;
  currentStep?: string;
  stepProgress?: MockupStepProgress;
  dispatcher?: MockupDispatcherState;
}

export type MockupSseReason =
  | "asset"
  | "controls"
  | "chat"
  | "feedback"
  | "prompt"
  | "list"
  | "activity";

export interface MockupSseEvent {
  type: "mockup_update";
  ts: string;
  mockupId?: string;
  slug?: string;
  projectId?: string;
  reasons: MockupSseReason[];
  assetMtimeMs?: number;
  controlsMtimeMs?: number;
  chatMtimeMs?: number;
  feedbackMtimeMs?: number;
  unreadCount?: number;
  is_stub?: boolean;
  activity?: MockupAgentActivity;
}

export interface MockupControlOption {
  value: string;
  label: string;
}

export type MockupControl =
  | {
      id: string;
      label: string;
      type: "segmented" | "select";
      options: MockupControlOption[];
      default: string;
      attr?: string;
      shortcut?: string;
    }
  | {
      id: string;
      label: string;
      type: "toggle";
      default: boolean;
      attr?: string;
      shortcut?: string;
    }
  | {
      id: string;
      label: string;
      type: "range";
      min: number;
      max: number;
      step?: number;
      unit?: string;
      default: number;
      attr?: string;
      cssVar?: string;
    };

export interface MockupControlsBadge {
  label: string;
  tone?: "info" | "warn" | "ok" | "accent";
}

export interface MockupControlsConfig {
  schemaVersion: 1;
  title?: string;
  subtitle?: string;
  hints?: string[];
  badge?: MockupControlsBadge;
  controls: MockupControl[];
}

export interface MockupEntry {
  id: string;
  slug?: string;
  title: string;
  projectId?: string;
  fileName: string;
  relPath?: string;
  mtimeMs?: number;
  url?: string;
  feedback?: string;
  has_chat?: boolean;
  chat_mtime?: number;
  chat_count?: number;
  unread_count?: number;
  is_stub?: boolean;
  last_agent_id?: string;
  last_session_id?: string;
  active_prompt?: PendingHumanPrompt | null;
  chat_messages?: MockupChatMessage[];
  activity?: MockupAgentActivity | null;
  controls?: MockupControlsConfig | null;
}

export type MockupItem = MockupEntry;
export type HydratedMockup = MockupEntry;

export type ViewportCategory =
  | "mobile"
  | "foldable"
  | "tablet"
  | "handheld"
  | "desktop"
  | "custom";

export interface MockupViewportPreset {
  id: string;
  label: string;
  shortLabel?: string;
  category: ViewportCategory;
  width: number | "100%";
  height?: number | "100%";
  foldCrease?: boolean;
  devicePixelRatio?: number;
  rotatable?: boolean;
}

export type MockupViewportScale = "fit" | "fit-width" | number;

export interface ResolvedProjectMockupViewports {
  selected: string[];
  defaultPreset: string;
  defaultScale: MockupViewportScale;
  customPresets: MockupViewportPreset[];
  presets: MockupViewportPreset[];
  scaleOptions: MockupViewportScale[];
  source: "team-yaml" | "default" | "local";
}

export interface MockupViewportsApiResponse {
  ok: boolean;
  projectId: string | null;
  workspaceRoot: string | null;
  writable: boolean;
  teamYamlExists: boolean;
  viewports: ResolvedProjectMockupViewports;
  error?: string;
}

export interface MockupsApiResponse {
  mockups: MockupEntry[];
  projects?: RegisteredProject[];
  viewports?: ResolvedProjectMockupViewports;
  viewportsWritable?: boolean;
}

export interface MockupChatResponse {
  ok: boolean;
  mockup?: MockupEntry;
  messages: MockupChatMessage[];
  unreadCount: number;
  activePrompt: PendingHumanPrompt | null;
  availableTargets: MockupChatTarget[];
  activity?: MockupAgentActivity | null;
}

export interface MockupChatPostResponse {
  ok: boolean;
  delivery?: "answered_prompt" | "queued" | "logged";
  message?: MockupChatMessage;
  resolvedPrompt?: PendingHumanPrompt | null;
  unreadCount?: number;
  feedback?: string;
  activity?: MockupAgentActivity | null;
  conflict?: boolean;
  notFound?: boolean;
  status?: PromptStatus;
  error?: string;
}

export interface MockupChatReadResponse {
  ok: boolean;
  markedCount: number;
  unreadCount: number;
}

/* ---------- Doctor Types ---------- */

export type CheckStatus = "pass" | "warn" | "fail" | "unknown";

export interface IdeHealthCard {
  ide: IdeSource;
  name: string;
  detected: boolean;
  enabled?: boolean;
  adapterStatus: CheckStatus;
  configDrift: string[];
  mcpConfigured: boolean;
  hooksConfigured: boolean;
  telemetryPath?: string;
  telemetryReachable?: boolean;
  sessionCount?: number;
  fileCount?: number;
  details?: string;
}

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  fixHint?: string;
}

export interface DoctorMigrationWarning {
  id?: string;
  ide?: IdeSource | string;
  severity?: "warn" | "info" | "error";
  path?: string;
  title?: string;
  message: string;
  fixHint?: string;
}

export type ModelTier = "fast" | "balanced" | "reasoning";

export type ModelRoutingPolicy =
  | "defer-to-host"
  | "prefer-fallback"
  | "pinned";

export type ModelPolicy = ModelRoutingPolicy;

export type ModelCapabilityTag =
  | "coding"
  | "reasoning"
  | "multimodal"
  | "fast"
  | "orchestration"
  | "search"
  | "long-context";

export type ModelSourceTag = "built-in" | "vscode-lm" | "agent" | "user";

export type IdeModelMode = "tier-enum" | "family-alias" | "picker-array";

export type ModelSelectionCriterion = "accuracy" | "cost" | "speed";

export type ModelEvidenceLinkKind =
  | "docs"
  | "pricing"
  | "benchmark"
  | "release-notes";

export interface ModelEvidenceLink {
  label: string;
  url: string;
  kind?: ModelEvidenceLinkKind;
}

export interface ModelCatalogEntry {
  id: string;
  label: string;
  vendor?: string;
  family?: string;
  tier: ModelTier;
  capabilities: ModelCapabilityTag[];
  contextWindow?: number;
  premiumMultiplier?: number;
  accuracyRank?: number;
  speedRank?: number;
  deprecated?: boolean;
  available: boolean;
  source: ModelSourceTag;
  discoveredAt?: string;
  notes?: string;
  scoreRationale?: string;
  evidenceLinks?: ModelEvidenceLink[];
}

export interface IdeTierBinding {
  primary: string;
  fallback: string[];
  omitOnDefer?: boolean;
  notes?: string;
}

export interface IdeModelConfig {
  mode: IdeModelMode;
  tiers: Record<ModelTier, IdeTierBinding>;
  catalog: ModelCatalogEntry[];
  lastSyncedAt?: string;
  syncSource?: "built-in" | "vscode-lm" | "manual";
}

export interface RoleRecommendation {
  tier: ModelTier;
  rationale: string;
  multimodalPreferred?: boolean;
  deferToHostOrchestrator?: boolean;
}

export interface ModelIndex {
  $schema?: string;
  schemaVersion: 1;
  updatedAt: string;
  updatedBy: "built-in" | "cli" | "api" | "vscode-lm" | "agent" | "user";
  notes?: string;
  selectionPriority?: ModelSelectionCriterion[];
  roleRecommendations: Record<string, RoleRecommendation>;
  ides: Record<HostIde, IdeModelConfig>;
}

export interface ModelIndexOverlay {
  schemaVersion?: 1;
  updatedAt?: string;
  updatedBy?: "built-in" | "cli" | "api" | "vscode-lm" | "agent" | "user";
  notes?: string;
  selectionPriority?: ModelSelectionCriterion[];
  roleRecommendations?: Record<string, Partial<RoleRecommendation>>;
  ides?: Partial<
    Record<
      HostIde,
      {
        mode?: IdeModelMode;
        tiers?: Partial<Record<ModelTier, Partial<IdeTierBinding>>>;
        catalog?: ModelCatalogEntry[];
        lastSyncedAt?: string;
        syncSource?: "built-in" | "vscode-lm" | "manual";
      }
    >
  >;
}

export type IdeModelOverride =
  | string
  | string[]
  | {
      primary?: string;
      fallback?: string[];
      omit?: boolean;
      copilotPolicy?: "preferred" | "required";
    };

export interface WorkflowModelRouting {
  policy: ModelRoutingPolicy;
  respectBuiltInOrchestrators: boolean;
  allowSubagentModelHints: boolean;
  copilotHandoffModels: boolean;
  selectionPriority?: ModelSelectionCriterion[];
  idePolicies?: Partial<Record<HostIde, ModelRoutingPolicy>>;
}

export interface ResolvedIdeModel {
  model: string | string[];
  fallback: string[];
  copilotPolicy?: "preferred" | "required";
  omitted?: boolean;
  tier: ModelTier;
  policy: ModelRoutingPolicy;
  source?: string;
}

export interface RoleModelRouting {
  id: string;
  modelTier?: ModelTier;
  modelPolicy?: ModelRoutingPolicy;
  models?: Partial<Record<HostIde, IdeModelOverride>>;
  resolved?: Partial<Record<HostIde, ResolvedIdeModel>>;
}

export interface ModelIndexLayersInfo {
  globalPath: string;
  globalExists: boolean;
  globalUpdatedAt?: string;
  workspacePath: string;
  workspaceExists: boolean;
  workspaceUpdatedAt?: string;
  globalDiffersFromWorkspace: boolean;
}

export interface ModelIndexView {
  ok: boolean;
  projectId?: string;
  projectRoot?: string;
  effective: ModelIndex;
  layers: ModelIndexLayersInfo;
  routing: WorkflowModelRouting & {
    resolvedRoles: Record<string, RoleModelRouting>;
  };
  compileResult?: unknown;
}

export interface ModelIndexHealth {
  valid: boolean;
  policy: ModelRoutingPolicy;
  layers: {
    globalPath: string;
    globalExists: boolean;
    workspacePath: string;
    workspaceExists: boolean;
    globalLastSyncedAt?: string;
    workspaceUpdatedAt?: string;
  };
  warnings: string[];
  errors: string[];
}

export type DoctorGitignoreTarget = "gitignore" | "exclude";

export type DoctorGitignoreCategory =
  | "exclusive"
  | "shared_owned"
  | "shared_mixed"
  | "optional_docs";

export type DoctorGitignoreStatus = "isolated" | "partial" | "not_configured";

export interface DoctorGitignoreEntry {
  pattern: string;
  category: DoctorGitignoreCategory;
  recommended: boolean;
  selectedByDefault: boolean;
  exists: boolean;
  isDirectory: boolean;
  ide?: HostIde | "shared" | "workspace";
  reason: string;
  warning?: string;
  inManagedBlock: boolean;
  coveredByExistingRule: boolean;
  tracked: boolean;
  trackedPaths: string[];
}

export interface DoctorGitignoreGitInfo {
  gitAvailable: boolean;
  isGitRepo: boolean;
  gitTopLevel?: string;
  gitSubdirPrefix?: string;
  excludeAvailable: boolean;
  excludeDisabledReason?: string;
  excludeRelDisplay: string;
}

export interface DoctorGitignoreTargetState {
  target: DoctorGitignoreTarget;
  exists: boolean;
  managedBlockPresent: boolean;
  malformedBlockError?: string;
  managedPatterns: string[];
}

export interface DoctorGitignoreReport {
  projectRoot: string;
  status: DoctorGitignoreStatus;
  activeTarget: DoctorGitignoreTarget | null;
  git: DoctorGitignoreGitInfo;
  targets: {
    gitignore: DoctorGitignoreTargetState;
    exclude: DoctorGitignoreTargetState;
  };
  entries: DoctorGitignoreEntry[];
  trackedPaths: string[];
  hasTrackedFiles: boolean;
  remediationCommand: string | null;
  warnings: string[];
}

export interface DoctorGitignorePreview {
  ok: true;
  target: DoctorGitignoreTarget;
  targetDisplayPath: string;
  canApply: boolean;
  blockedReason?: string;
  action: "create" | "update" | "unchanged" | "remove" | "blocked";
  planHash: string;
  entries: DoctorGitignoreEntry[];
  selectedPatterns: string[];
  managedBlockPresent: boolean;
  currentBlockPatterns: string[];
  renderedBlock: string;
  trackedPaths: string[];
  remediationCommand: string | null;
  warnings: string[];
}

export interface DoctorGitignoreApplyResult {
  ok: true;
  target: DoctorGitignoreTarget;
  targetDisplayPath: string;
  action: "created" | "updated" | "unchanged";
  changed: boolean;
  appliedPatterns: string[];
  trackedPaths: string[];
  remediationCommand: string | null;
  warnings: string[];
}

export interface DoctorGitignoreRemoveResult {
  ok: true;
  target: DoctorGitignoreTarget;
  targetDisplayPath: string;
  action: "removed" | "deleted_empty" | "unchanged";
  changed: boolean;
  removedPatterns: string[];
  warnings: string[];
}

export type DoctorGitignoreErrorCode =
  | "PLAN_STALE"
  | "MALFORMED_MANAGED_BLOCK"
  | "INVALID_PATTERN"
  | "NOT_A_GIT_REPO"
  | "PROTECTED_ROOT"
  | "SYMLINK_BLOCKED";

export interface DoctorGitignoreApplyResponse {
  ok: boolean;
  result?: DoctorGitignoreApplyResult;
  report?: DoctorGitignoreReport;
  preview?: DoctorGitignorePreview;
  errorCode?: DoctorGitignoreErrorCode | string;
  error?: string;
}

export interface DoctorGitignoreRemoveResponse {
  ok: boolean;
  result?: DoctorGitignoreRemoveResult;
  report?: DoctorGitignoreReport;
  preview?: DoctorGitignorePreview;
  errorCode?: DoctorGitignoreErrorCode | string;
  error?: string;
}

export interface DoctorApiResponse {
  ok?: boolean;
  project?: string;
  nodeVersion?: string;
  teamYamlValid?: boolean;
  ides: IdeHealthCard[];
  checks: DoctorCheckItem[];
  guardrails?: {
    orchestratorReadOnly?: boolean;
    qaGateRequired?: boolean;
    blockDirectBoardEdits?: boolean;
  };
  driftFiles?: Array<{ file: string; status: string; ide?: string; reason?: string }>;
  migrationWarnings?: DoctorMigrationWarning[];
  modelIndex?: ModelIndexHealth;
  gitignore?: DoctorGitignoreReport;
  workspaceStatus?: WorkspaceSetupStatus;
  timestamp?: string;
}

export type DoctorReport = DoctorApiResponse;

/* ---------- Agent Team Details Types ---------- */

export type TeamSourceIde =
  | "canonical"
  | "antigravity"
  | "claude-code"
  | "copilot-vscode";

export interface TeamCheckpoint {
  title: string;
  command?: string;
  steps: string[];
  pass: string[];
  fail: string[];
}

export interface TeamRosterEntry {
  id: string;
  name: string;
  roleType: string;
  boardRole: string;
  description: string;
  capabilities: string[];
  handoffs: string[];
  promptFile: string;
  source_path: string;
  chars: number;
  est_tokens: number;
  preview: string;
  modelTier?: ModelTier;
  modelPolicy?: ModelRoutingPolicy;
  models?: Partial<Record<HostIde, IdeModelOverride>>;
  resolvedModels?: Partial<Record<HostIde, ResolvedIdeModel>>;
}

export interface TeamSkillEntry {
  id: string;
  name: string;
  description: string;
  source_ide: TeamSourceIde;
  source_path: string;
  chars: number;
  est_tokens: number;
  preview: string;
}

export interface TeamDefinitionEntry {
  id: string;
  name: string;
  roleType?: string;
  boardRole?: string;
  description: string;
  model: string;
  tools?: string[];
  capabilities?: string[];
  handoffs?: string[];
  source_ide: TeamSourceIde;
  source_path: string;
  chars: number;
  est_tokens: number;
  preview: string;
}

export type HumanQuestionsMode = "studio-mcp" | "native-ide";

export interface WorkflowConfig {
  boardPath: string;
  stages: string[];
  enforcement: {
    orchestratorReadOnly: boolean;
    qaGateRequired: boolean;
    blockDirectBoardEdits: boolean;
  };
  suites: Record<string, string[]>;
  checkpoints: Record<string, TeamCheckpoint>;
  humanQuestions?: HumanQuestionsMode;
}

export interface TeamDetailsResponse {
  project: {
    id: string;
    title: string;
    description: string;
    root: string;
  };
  hasManifest: boolean;
  targets: string[];
  workflow: WorkflowConfig;
  roster: TeamRosterEntry[];
  skills: TeamSkillEntry[];
  definitions: TeamDefinitionEntry[];
  modelRouting?: WorkflowModelRouting;
  modelIndexSummary?: {
    updatedAt?: string;
    updatedBy?: string;
    hasGlobalOverlay?: boolean;
    hasWorkspaceOverlay?: boolean;
    globalLastSyncedAt?: string;
    globalDiffersFromWorkspace?: boolean;
  };
  architecture?: ArchitectureProfile;
  process?: ProcessProfile;
  workspaceStatus?: WorkspaceSetupStatus;
  errorCode?: WorkspaceGuardCode | string;
  error?: string;
  server_time: string;
}

export type PrimaryView = "studio" | "usage" | "team" | "board" | "mockups" | "doctor";
export type CoverPane = "studio" | "feed" | "usage" | "team" | "board" | "mockups" | "doctor";
export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

/* ---------- Cross-Session Usage Insights & Retrospective Types (S1-98) ---------- */

export type UsageInsightsWindow = "24h" | "7d" | "30d" | "all";
export type UsageInsightsMetric = "credits" | "tokens" | "percent";
export type InsightCategory =
  | "cache"
  | "model_routing"
  | "context_health"
  | "tool_churn"
  | "delegation"
  | "cost";
export type SessionUsageSource = "exact" | "estimated" | "mixed";

export interface UsageInsightsScope {
  window: UsageInsightsWindow;
  ide?: string;
  project?: string;
  workspace?: string;
  multiOnly?: boolean;
  sessionCount: number;
  totalMatchingSessions: number;
  truncated: boolean;
  sessionIds: string[];
  generatedAt: string;
}

export interface UsageInsightsSummary {
  sessionCount: number;
  completedSessions: number;
  multiAgentSessions: number;
  totalTokens: number;
  freshTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheHitRate: number;
  effectiveMultiplier: number;
  totalCostUsd: number;
  totalCredits: number;
  costSource: SessionUsageSource;
  estimatedCacheSavingsUsd: number;
  estimatedCacheSavingsCredits: number;
  estimatedPotentialSavingsUsd: number;
  estimatedPotentialSavingsCredits: number;
  totalTurns: number;
  totalToolCalls: number;
  totalToolErrors: number;
  toolErrorRate: number;
  avgTokensPerTurn: number;
  avgCostUsdPerSession: number;
  avgCreditsPerSession: number;
  avgDurationSeconds: number;
  totalPremiumRequests?: number;
}

export interface UsageTrendBucket {
  bucketKey: string;
  label: string;
  sessionCount: number;
  multiAgentCount: number;
  turns: number;
  totalTokens: number;
  freshTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  avgTokensPerTurn: number;
  avgCostUsdPerSession: number;
  toolCalls: number;
  toolErrors: number;
  toolErrorRate: number;
}

export interface RoleBenchmarkEntry {
  agentKey: string;
  label: string;
  configuredTier?: ModelTier;
  observedTiers: ModelTier[];
  modelsUsed: string[];
  sessionCount: number;
  turns: number;
  toolCalls: number;
  errorCount: number;
  errorRate: number;
  totalTokens: number;
  freshTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  sharePercent: number;
  avgPeakContextPercent: number;
  smartZoneRatePercent: number;
  dominantCategory: WorkCategoryId;
  reasoningBleedCredits: number;
}

export interface IdeBenchmarkEntry {
  ide: IdeSource;
  sessionCount: number;
  multiAgentRatePercent: number;
  totalTokens: number;
  freshTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  avgCreditsPerSession: number;
  toolErrorRate: number;
  smartZoneRatePercent: number;
  premiumRequests?: number;
}

export interface ToolChurnEntry {
  toolName: string;
  category: WorkCategoryId;
  calls: number;
  errors: number;
  errorRate: number;
  repeatBurstCount: number;
  twoStrikeViolations: number;
  affectedAgents: string[];
  estimatedWasteTokens: number;
}

export interface ContextHealthSummary {
  evaluatedAgentRuns: number;
  smartZoneCount: number;
  driftZoneCount: number;
  compactZoneCount: number;
  smartZoneAdherencePercent: number;
  handoffThresholdCrossings: number;
  handoffsRecorded: number;
  unhandledDriftSessions: number;
  avgPeakContextPercent: number;
}

export interface DelegationEfficiencySummary {
  multiAgentSessionCount: number;
  avgSubagentsPerMultiSession: number;
  orchestrationSharePercent: number;
  rootSharePercent: number;
  trivialSubagentSpawns: number;
  totalSubagentSpawns: number;
}

export interface ActionableEfficiencyInsight extends EfficiencyInsight {
  insightCategory: InsightCategory;
  ruleId: string;
  sessionCount: number;
  sampleSessionIds: string[];
  sampleToolNames?: string[];
  suggestedTarget?: string;
  retroActionHint?: string;
}

export interface RecentSessionInsightRow {
  sessionId: string;
  title?: string;
  ide: IdeSource;
  projectId?: string;
  workspacePath?: string;
  updatedAt: string;
  durationSeconds: number;
  status: AgentStatus;
  isMultiAgent: boolean;
  agentCount: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  totalTokens: number;
  freshTokens: number;
  cacheHitRate: number;
  costUsd: number;
  credits: number;
  peakContextPercent: number;
  topInsightTitle?: string;
  insightCount: number;
}

export interface UsageInsightsResponse {
  ok: boolean;
  scope: UsageInsightsScope;
  summary: UsageInsightsSummary;
  trends: UsageTrendBucket[];
  insights: ActionableEfficiencyInsight[];
  composition: TokenCompositionBreakdown;
  byCategory: CategoryUsageBucket[];
  byRole: RoleBenchmarkEntry[];
  byModel: ModelUsageBucket[];
  byTier: TierUsageBucket[];
  byIde: IdeBenchmarkEntry[];
  toolChurn: ToolChurnEntry[];
  contextHealth: ContextHealthSummary;
  delegation: DelegationEfficiencySummary;
  recentSessions: RecentSessionInsightRow[];
  unavailable?: boolean;
  error?: string;
}

export interface SessionRetrospectivePacket {
  ok: boolean;
  session: RecentSessionInsightRow;
  baseline: {
    window: UsageInsightsWindow;
    sessionCount: number;
    avgTotalTokens: number;
    avgFreshTokens: number;
    avgCredits: number;
    avgCostUsd: number;
    avgCacheHitRate: number;
    avgTokensPerTurn: number;
    avgToolErrorRate: number;
    smartZoneAdherencePercent: number;
  };
  deltas: {
    creditsDeltaPercent: number | null;
    cacheHitDeltaPoints: number;
    tokensPerTurnDeltaPercent: number | null;
    toolErrorDeltaPoints: number;
  };
  sessionInsights: ActionableEfficiencyInsight[];
  roleComparison: Array<{
    agentId: string;
    role: string;
    model: string;
    observedTier: ModelTier;
    configuredTier?: ModelTier;
    tierMismatch: boolean;
    dominantCategory: WorkCategoryId;
    totalTokens: number;
    credits: number;
    peakContextPercent: number;
    toolCalls: number;
    errorCount: number;
  }>;
  topToolChurn: ToolChurnEntry[];
  priorRetrospectives: Array<{
    fileName: string;
    date: string;
    summaryLine: string;
  }>;
  unavailable?: boolean;
  error?: string;
}

export interface RetrospectiveFileEntry {
  fileName: string;
  relPath?: string;
  date: string;
  title?: string;
  summaryLine: string;
  sizeBytes?: number;
  content?: string;
}

export interface RetrospectiveHistoryResponse {
  ok: boolean;
  projectId?: string | null;
  projectRoot?: string;
  retrospectives: RetrospectiveFileEntry[];
  files?: RetrospectiveFileEntry[];
  error?: string;
}

/* ---------- In-App GitHub Feedback Types (S1-57) ---------- */

export type FeedbackCategory = "bug" | "feature" | "telemetry" | "question";

export interface FeedbackDiagnostics {
  appVersion?: string;
  ide?: IdeSource;
  model?: string;
  contextTokens?: number;
  contextWindow?: number;
  contextPercent?: number;
  agentCount?: number;
  eventCount?: number;
  embedMode?: boolean;
  osPlatform?: string;
}

export interface FeedbackStatusResponse {
  ok: boolean;
  repo: string;
  directAvailable: boolean;
  method: "vscode-github" | "github-token" | "gh-cli" | "none";
  accountLabel?: string;
  newIssueUrl: string;
  appVersion?: string;
}

export interface FeedbackSubmissionPayload {
  category: FeedbackCategory;
  title: string;
  description: string;
  includeDiagnostics: boolean;
  diagnostics?: FeedbackDiagnostics;
}

export interface FeedbackSubmitResult {
  ok: boolean;
  mode: "created" | "fallback";
  issueUrl?: string;
  issueNumber?: number;
  prefillUrl?: string;
  reason?: string;
}

/* ---------- Workspace Setup Guard & Safe Uninstall Types (S1-100, S1-101) ---------- */

export type WorkspaceSetupState =
  | "configured"
  | "board_only"
  | "manifest_invalid"
  | "unconfigured";

export type WorkspaceGuardCode =
  | "WORKSPACE_NOT_CONFIGURED"
  | "MANIFEST_INVALID"
  | "BOARD_MISSING"
  | "UNKNOWN_PROJECT";

export interface WorkspaceSetupStatus {
  state: WorkspaceSetupState;
  configured: boolean;
  boardAvailable: boolean;
  workspaceRoot: string;
  matchedRoot: string | null;
  hasAgentTeamDir: boolean;
  hasTeamYaml: boolean;
  teamYamlValid: boolean;
  teamYamlError?: string;
  hasBoardFile: boolean;
  boardPath: string;
  isRegistered: boolean;
  registeredProjectId?: string;
  projectId: string | null;
  projectTitle: string | null;
  targets: HostIde[];
  recommendedIdes: HostIde[];
  initCommand: string;
  nextSteps: string[];
  friendlyMessage: string;
}

export interface WorkspaceInitRequest {
  workspace?: string;
  ides?: HostIde[];
  projectId?: string;
  projectTitle?: string;
  force?: boolean;
}

export interface WorkspaceInitResponse {
  ok: boolean;
  status: WorkspaceSetupStatus;
  result?: unknown;
  error?: string;
}

export type UninstallScope = "workspace" | "global" | "both";
export type BoardUninstallHandling = "auto" | "keep" | "delete";

export type UninstallPlanItemKind =
  | "delete"
  | "unmerge"
  | "restore"
  | "preserve"
  | "unregister"
  | "rmdir"
  | "manual-review";

export type UninstallPlanItemCategory =
  | "canonical"
  | "ide-adapter"
  | "mcp-config"
  | "hooks"
  | "instructions"
  | "board"
  | "runtime"
  | "registry"
  | "global-plugin"
  | "pre-existing-ai";

export interface UninstallPlanItem {
  kind: UninstallPlanItemKind;
  scope: "workspace" | "global";
  path: string;
  absPath: string;
  category: UninstallPlanItemCategory;
  ide?: HostIde | "shared" | "global";
  reason: string;
  detail?: string;
  userModified?: boolean;
  preExistingAtInstall?: boolean;
}

export interface UninstallPlan {
  ok: boolean;
  scope: UninstallScope;
  projectRoot?: string;
  projectId: string | null;
  hasInstallManifest: boolean;
  workspaceConfigured: boolean;
  planHash: string;
  summary: {
    deleteCount: number;
    unmergeCount: number;
    restoreCount: number;
    preserveCount: number;
    unregisterCount: number;
    rmdirCount: number;
    manualReviewCount: number;
  };
  items: UninstallPlanItem[];
  warnings: string[];
}

export interface UninstallResult {
  ok: boolean;
  plan: UninstallPlan;
  deleted: string[];
  unmerged: string[];
  restored: string[];
  preserved: string[];
  unregistered: string[];
  removedDirs: string[];
  manualReview: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface UninstallExecuteResponse {
  ok: boolean;
  result?: UninstallResult;
  workspaceStatus?: WorkspaceSetupStatus;
  errorCode?: "PLAN_STALE" | string;
  plan?: UninstallPlan;
  error?: string;
}

/* ---------- Shared Worker Context Pool Types (S1-106 / S1-109) ---------- */

export type ContextPoolEntryKind =
  | "architecture_note"
  | "fact"
  | "symbol_map"
  | "file_digest"
  | "check_result";

export type ContextPoolFreshnessStatus = "fresh" | "stale" | "expired";

export interface ContextPoolFileRef {
  path: string;
  mtimeMs: number;
  size: number;
  sha256: string;
}

export interface ContextPoolAuthor {
  agentId?: string;
  role?: string;
  ide?: IdeSource;
  sessionId?: string;
}

export interface ContextPoolEntry {
  key: string;
  kind: ContextPoolEntryKind | (string & {});
  title: string;
  summary: string;
  tags: string[];
  files: ContextPoolFileRef[];
  sprint?: string;
  itemId?: string;
  createdBy: ContextPoolAuthor | string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  tokenEstimate: number;
  sourceTokensEstimate?: number;
  hitCount: number;
  lastHitAt?: string;
}

export interface ContextPoolEntryView extends ContextPoolEntry {
  freshness: ContextPoolFreshnessStatus;
  freshnessReason?: string;
  stalePaths?: string[];
  savedTokensPerHit: number;
}

export interface ContextPoolStats {
  puts: number;
  hits: number;
  misses: number;
  staleInvalidations: number;
  packBuilds: number;
  estimatedTokensSaved: number;
  lastUpdatedAt: string;
}

export interface ContextPoolCounts {
  total: number;
  fresh: number;
  stale: number;
  expired: number;
}

export interface ContextPoolResponse {
  ok: boolean;
  projectId: string;
  workspaceRoot: string;
  poolPath: string;
  stats: ContextPoolStats;
  hitRate: number;
  counts: ContextPoolCounts;
  entries: ContextPoolEntryView[];
  unavailable?: boolean;
  error?: string;
}

export interface ContextPackRequest {
  project?: string;
  workspace?: string;
  keys?: string[];
  kinds?: string[];
  tags?: string[];
  tagMatch?: "any" | "all";
  sprint?: string;
  itemId?: string;
  pathPrefix?: string;
  maxTokens?: number;
  trackHit?: boolean;
}

export interface ContextPackResult {
  ok?: boolean;
  projectId?: string;
  workspaceRoot?: string;
  schemaVersion: 1;
  sha256: string;
  packMarkdown: string;
  entryKeys: string[];
  entryCount: number;
  skippedStaleKeys: string[];
  omittedOverBudgetKeys: string[];
  tokenEstimate: number;
  maxTokens: number;
  meetsGeminiImplicitCacheFloor: boolean;
  stats?: ContextPoolStats;
  error?: string;
}

export type ContextPoolInvalidateMode = "key" | "stale" | "all";

export interface ContextPoolInvalidateRequest {
  mode: ContextPoolInvalidateMode;
  key?: string;
  project?: string;
  workspace?: string;
}

export interface ContextPoolInvalidateResult {
  ok: boolean;
  projectId?: string;
  workspaceRoot?: string;
  mode: ContextPoolInvalidateMode;
  removedKeys: string[];
  removedCount: number;
  remainingCount: number;
  stats?: ContextPoolStats;
  error?: string;
}

/* ---------- Project Process & Architecture Profile Types (S1-151 / S1-156 / S1-157) ---------- */

export type ArchitecturePresetId =
  | "idesign"
  | "clean-hexagonal"
  | "modular-monolith"
  | "layered"
  | "vertical-slice"
  | "custom";

export type DecompositionStrategy =
  | "volatility-based"
  | "domain-capability"
  | "feature-slice"
  | "technical-layer"
  | "custom";

export type ArchitectureLayerRole =
  | "entry"
  | "orchestration"
  | "domain"
  | "adapter"
  | "infrastructure"
  | "crosscutting";

export type CallRuleMode = "allowed" | "async" | "events" | "forbidden";

export interface ArchitectureLayer {
  id: string;
  label: string;
  role: ArchitectureLayerRole;
  rank?: number;
  isCrossCutting: boolean;
  pathPatterns: string[];
  description?: string;
}

export interface ArchitectureCallRule {
  from: string;
  to: string;
  mode: CallRuleMode;
  note?: string;
}

export interface VolatilityAxis {
  id: string;
  name: string;
  changeDriver: string;
  encapsulatedByLayer: string;
  encapsulatedModules: string[];
  likelihood: "low" | "medium" | "high";
}

export type ArchitectureInvariantSeverity = "P0" | "P1" | "P2";

export type ArchitectureInvariantEnforcer =
  | "code-review"
  | "fitness-linter"
  | "qa-gate"
  | "runtime-appmap"
  | "advisory";

export interface ArchitectureInvariant {
  id: string;
  severity: ArchitectureInvariantSeverity;
  rule: string;
  enforcedBy: ArchitectureInvariantEnforcer;
}

export interface CoreUseCaseChain {
  id: string;
  name: string;
  chain: string[];
}

export type FitnessMode = "off" | "warn" | "error";

export type FitnessLinterId =
  | "auto"
  | "builtin-ts"
  | "dependency-cruiser"
  | "eslint-plugin-boundaries"
  | "import-linter"
  | "archunit"
  | "netarchtest"
  | "custom"
  | "none";

export interface FitnessFunctionsConfig {
  mode: FitnessMode;
  linter: FitnessLinterId;
  command?: string;
  baselineFile?: string;
  wireIntoCheckpoint?: string;
}

export type AppMapSkillId =
  | "appmap-review"
  | "appmap-analyze"
  | "appmap-diagram";

export type AppMapRuntimeMode = "off" | "advisory" | "gate";

export interface AppMapRuntimeVerification {
  enabled: boolean;
  mode: AppMapRuntimeMode;
  goldTracesDir: string;
  configPath: string;
  skills: AppMapSkillId[];
}

export interface RuntimeVerificationConfig {
  appmap?: AppMapRuntimeVerification;
}

export type CompanionId =
  | "appmap"
  | "d2"
  | "serena"
  | "excalidraw"
  | "codescene";

export type CompanionKind = "skill" | "cli" | "mcp";

export interface CompanionToggle {
  enabled: boolean;
  command?: string;
  args?: string[];
}

export interface ArchitectureCompanions {
  appmap?: CompanionToggle;
  d2?: CompanionToggle;
  serena?: CompanionToggle;
  excalidraw?: CompanionToggle;
  codescene?: CompanionToggle;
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

export interface CompanionContextTax {
  enabledIds: CompanionId[];
  enabledMcpIds: CompanionId[];
  enabledMcpCount: number;
  totalEstTokens: number;
  level: "green" | "amber" | "red";
  warnings: string[];
}

export interface ArchitectureGlossary {
  enabled: boolean;
  path: string;
  maxBytes: number;
}

export type GlossaryStatusKind = "disabled" | "ok" | "missing" | "oversized";

export interface GlossaryStatus {
  enabled: boolean;
  path: string;
  exists: boolean;
  bytes: number;
  maxBytes: number;
  status: GlossaryStatusKind;
  warnings: string[];
}

export interface GlossaryScaffoldResult {
  status: "created" | "skipped_exists" | "overwritten";
  path: string;
  bytes: number;
}

export interface LayerScanViolation {
  edgeKey: string;
  fromFile: string;
  toFile: string;
  fromLayer: string;
  toLayer: string;
  specifier: string;
  line: number;
  isTypeOnly: boolean;
}

export interface LayerScanReport {
  ok: boolean;
  mode: FitnessMode;
  scannedFiles: number;
  scannedEdges: number;
  asyncOrEventEdges: number;
  baselineSuppressed: number;
  suppressedCount: number;
  skippedSymlinks: number;
  truncated: boolean;
  baselineFile?: string;
  baselinePath?: string;
  violations: LayerScanViolation[];
  status: "pass" | "warn" | "fail";
}

export type FitnessCodegenFormat =
  | "dependency-cruiser"
  | "import-linter"
  | "archunit"
  | "netarchtest";

export type FitnessCodegenFormatInput = "auto" | FitnessCodegenFormat;

export interface WriteFitnessConfigResult {
  ok: true;
  format: FitnessCodegenFormat;
  outPath: string;
  content: string;
  hash: string;
  status:
    | "preview"
    | "conflict"
    | "created"
    | "updated"
    | "unchanged"
    | "overwritten";
  ruleCount: number;
  asyncOrEventCount: number;
  wrote: boolean;
  conflictReason?: string;
}

export interface FitnessConfigOverwriteError {
  ok: false;
  errorCode: "FITNESS_CONFIG_OVERWRITE_REQUIRED";
  path: string;
  reason: string;
  error: string;
}

export interface ProcessProjectDesign {
  enabled: boolean;
  showCriticalPath: boolean;
  earnedValue: boolean;
  bottleneckThreshold: number;
}

export interface BoardCriticalPathNode {
  id: string;
  title: string;
  type: BoardItem["type"];
  role: string;
  state: BoardState;
  sprint: string | null;
  points: number;
  remainingDuration: number;
  deps: string[];
  ignoredDeps: string[];
  ES: number;
  EF: number;
  LS: number;
  LF: number;
  totalFloat: number;
  isCritical: boolean;
  downstreamCount: number;
  transitiveDownstreamCount: number;
  isBottleneck: boolean;
}

export interface BoardEarnedValue {
  plannedPoints: number;
  earnedPoints: number;
  inProgressPoints: number;
  remainingPoints: number;
  completionRatio: number;
  spi: number;
  criticalPathLength: number;
  criticalRemainingPoints: number;
  blockedCriticalCount: number;
}

export interface BoardCriticalPathReport {
  ok: boolean;
  sprint: string | null;
  hasCycle: boolean;
  cycles: string[][];
  bottleneckThreshold: number;
  projectDuration: number;
  criticalPathLength: number;
  criticalRemainingPoints: number;
  criticalPath: string[];
  ignoredDeps: string[];
  items: BoardCriticalPathNode[];
  evm: BoardEarnedValue;
}

export interface BoardCriticalPathResponse {
  ok: boolean;
  projectId: string | null;
  sprint: string | null;
  projectDesignEnabled: boolean;
  report: BoardCriticalPathReport;
}

export interface ArchitectureProfile {
  preset: ArchitecturePresetId;
  summary?: string;
  decompositionStrategy: DecompositionStrategy;
  closedLayers: boolean;
  callChainValidation: boolean;
  defaultCallPolicy: "forbidden" | "allowed";
  layers: ArchitectureLayer[];
  callRules: ArchitectureCallRule[];
  volatilityAxes: VolatilityAxis[];
  coreUseCases: CoreUseCaseChain[];
  invariants: ArchitectureInvariant[];
  fitnessFunctions?: FitnessFunctionsConfig;
  runtimeVerification?: RuntimeVerificationConfig;
  companions?: ArchitectureCompanions;
  glossary?: ArchitectureGlossary;
}

export type ProcessPresetId =
  | "idesign-project-design"
  | "agile-scrum"
  | "shape-up"
  | "spec-lite"
  | "custom";

export type RigorTier = "trivial" | "standard" | "architectural";

export type BoardAnchorStage = "ready" | "design" | "dev" | "test" | "done";

export type AdrStatus = "Proposed" | "Accepted" | "Deprecated" | "Superseded";

export interface ProcessPhase {
  id: string;
  name: string;
  boardStage: BoardAnchorStage;
  ownerRoles: string[];
  requiredArtifacts: string[];
  exitCriteria: string[];
  advisoryOnly: boolean;
}

export interface CeremonyTierRule {
  requireSpec: boolean;
  requireCodeReview: boolean;
  requireAdr: boolean;
  requireQaGate: boolean;
}

export interface CeremonyPolicy {
  defaultTier: RigorTier;
  skipInterviewWhenSpecExists: boolean;
  intentLevelPlansOnly: boolean;
  reverseConsistencyCheck: boolean;
  advisoryStageGates: boolean;
  tiers?: {
    trivial?: CeremonyTierRule;
    standard?: CeremonyTierRule;
    architectural?: CeremonyTierRule;
  };
}

export interface AdrConfig {
  enabled: boolean;
  directory: string;
  statuses: AdrStatus[];
  requireForRigorTiers: RigorTier[];
}

export interface VolatilityAuditConfig {
  enabled: boolean;
  reportMode: "ephemeral-html" | "markdown";
  handoffToGrillMe: boolean;
  includeGitChurnAnalysis: boolean;
}

export type StandardsDiscoveryMode =
  | "curated-brownfield"
  | "greenfield-interview"
  | "manual";

export interface StandardsDiscoveryConfig {
  mode: StandardsDiscoveryMode;
  discoveredStandards: string[];
  specDirectory: string;
}

export interface ProcessProfile {
  preset: ProcessPresetId;
  summary?: string;
  phases: ProcessPhase[];
  ceremonyPolicy: CeremonyPolicy;
  adr?: AdrConfig;
  volatilityAudit?: VolatilityAuditConfig;
  standardsDiscovery?: StandardsDiscoveryConfig;
  projectDesign?: ProcessProjectDesign;
}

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

export type FitnessEcosystem =
  | "node"
  | "python"
  | "java"
  | "dotnet"
  | "rust"
  | "go"
  | "generic";

export type RecommendedFitnessLinterId = Exclude<
  FitnessLinterId,
  "auto" | "none" | "custom"
>;

export interface FitnessRecommendation {
  linter: RecommendedFitnessLinterId;
  label: string;
  ecosystem: FitnessEcosystem;
  installed: boolean;
  configPresent: boolean;
  configFiles: string[];
  recommendedMode: FitnessMode;
  recommendedCommand: string;
  installHint: string;
  reason: string;
}

export interface ConfiguredFitnessStatus {
  mode: FitnessMode;
  linter: FitnessLinterId;
  resolvedLinter: FitnessLinterId;
  installed: boolean;
  configPresent: boolean;
  baselinePresent: boolean;
}

export interface FitnessDetectionReport {
  stack: FitnessEcosystem;
  recommendations: FitnessRecommendation[];
  configured?: ConfiguredFitnessStatus;
}

export interface AppMapDetectionReport {
  configPresent: boolean;
  configPath: string;
  goldTracesPresent: boolean;
  goldTracesDir: string;
  skillsInstalled: AppMapSkillId[];
  missingSkills: AppMapSkillId[];
  skillLocations: Record<string, string[]>;
}

export interface CallChainValidationSummary {
  ok: boolean;
  enabled: boolean;
  issues: string[];
}

export interface CompiledMethodologyPreview {
  markdown: string;
  chars: number;
  estTokens: number;
  maxChars: number;
}

export interface TeamMethodologyCompanionsSummary {
  catalog: CompanionCatalogEntry[];
  configured: ArchitectureCompanions;
  contextTax: CompanionContextTax;
}

export interface TeamMethodologyResponse {
  ok: boolean;
  projectId: string | null;
  projectRoot: string;
  workspaceRoot: string;
  configured: boolean;
  architecture: ArchitectureProfile | null;
  process: ProcessProfile | null;
  presets: {
    architecture: ArchitecturePresetDefinition[];
    process: ProcessPresetDefinition[];
  };
  fitness: FitnessDetectionReport;
  appmap: AppMapDetectionReport;
  companions?: TeamMethodologyCompanionsSummary;
  glossaryStatus?: GlossaryStatus;
  builtinLayerScan?: LayerScanReport | null;
  builtinLayerScanError?: string | null;
  recommendations: {
    stack: FitnessEcosystem;
    fitness: FitnessRecommendation[];
    appmap: AppMapDetectionReport;
  };
  callChainValidation: CallChainValidationSummary;
  compiledPreview: CompiledMethodologyPreview;
}

export interface FitnessFunctionsPatch {
  mode?: FitnessMode;
  linter?: FitnessLinterId;
  command?: string | null;
  baselineFile?: string | null;
  wireIntoCheckpoint?: string | null;
}

export interface CompanionTogglePatch {
  enabled?: boolean;
  command?: string | null;
  args?: string[] | null;
}

export interface ArchitectureProfilePatch
  extends Omit<
    Partial<ArchitectureProfile>,
    "summary" | "fitnessFunctions" | "runtimeVerification" | "companions" | "glossary"
  > {
  summary?: string | null;
  fitnessFunctions?: FitnessFunctionsPatch | null;
  runtimeVerification?: {
    appmap?: Partial<AppMapRuntimeVerification> | null;
  } | null;
  companions?: Partial<Record<CompanionId, CompanionTogglePatch | null>> | null;
  glossary?: Partial<ArchitectureGlossary> | null;
}

export interface ProcessProfilePatch
  extends Omit<
    Partial<ProcessProfile>,
    "summary" | "adr" | "volatilityAudit" | "standardsDiscovery" | "projectDesign"
  > {
  summary?: string | null;
  adr?: Partial<AdrConfig> | null;
  volatilityAudit?: Partial<VolatilityAuditConfig> | null;
  standardsDiscovery?: Partial<StandardsDiscoveryConfig> | null;
  projectDesign?: Partial<ProcessProjectDesign> | null;
}

export interface PatchTeamMethodologyRequest {
  project?: string;
  workspace?: string;
  sync?: boolean;
  applyArchitecturePreset?: {
    preset: ArchitecturePresetId;
    confirmOverwrite?: boolean;
    resetAll?: boolean;
  };
  applyProcessPreset?: {
    preset: ProcessPresetId;
    confirmOverwrite?: boolean;
    resetAll?: boolean;
  };
  architecture?: ArchitectureProfilePatch | null;
  process?: ProcessProfilePatch | null;
}

export interface PatchTeamMethodologyResponse {
  ok: boolean;
  projectId: string | null;
  projectRoot: string;
  workspaceRoot: string;
  configured: boolean;
  architecture: ArchitectureProfile | null;
  process: ProcessProfile | null;
  warnings: string[];
  fitness: FitnessDetectionReport;
  appmap: AppMapDetectionReport;
  companions?: TeamMethodologyCompanionsSummary;
  glossaryStatus?: GlossaryStatus;
  builtinLayerScan?: LayerScanReport | null;
  builtinLayerScanError?: string | null;
  callChainValidation: CallChainValidationSummary;
  compiledPreview: CompiledMethodologyPreview;
  compileResult?: unknown;
}

export interface MethodologyConflictResponse {
  ok: false;
  errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED";
  error: string;
  conflicts: string[];
}
