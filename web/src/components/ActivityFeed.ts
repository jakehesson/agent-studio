import {
  describeSessionMediaError,
  fetchEventBody,
  fetchSessionMediaBlobUrl,
  getCachedSessionMediaResult,
  getCachedSessionMediaUrl,
  invalidateSessionMediaEntry,
} from "../api.js";
import { postToHostParent } from "../utils/hostBridge.js";
import {
  deriveMediaLedger,
  getBubbleMediaSuppressedPaths,
  groupBubbleMediaCards,
  groupBubbleMediaChips,
  isTallImageDimensions,
  normalizeClientMediaPathKey,
  type BubbleMediaChip,
  type MediaAssetEntry,
  type MediaEventRefItem,
  type MediaLedger,
  type MediaLineageLink,
  type MessageAttachmentLike,
} from "../state/mediaLedger.js";
import {
  diffWorkingDraftTransitions,
  extractSmsStreamWithMeta,
  extractWorkingDrafts,
  resolveWorkingDraftVisualState,
  type SmsMessageItem,
  type SmsStreamEntry,
  type TeamAgentCluster,
  type ThreadSelection,
  type WorkingDraftItem,
} from "../state/topologyGrouping.js";
import type {
  AgentNodeSnapshot,
  FocusNativeChatResult,
  NormalizedEvent,
  PendingHumanPrompt,
  ReplyCapabilities,
  ReplyToHostRequest,
  ReplyToHostResult,
  SessionUsageSummary,
} from "../types.js";
import {
  classifyEventReadable,
  cleanSummaryText,
  copyTextSafe,
  escHtml,
  fmtClock,
  fmtTokens,
  formatActorName,
  getIdeMeta,
  isErrorEvent,
  isRoutineToolEnd,
  truncateWords,
} from "../utils.js";
import { renderMarkdown } from "../utils/markdown.js";
import { renderIcon, type IconName } from "../utils/icons.js";
import {
  formatSettingChipLabel,
  hasClosedUserRequestTag,
  resolveMessageDisplay,
  type MessageContextItem,
  type MessageEnvelopeMeta,
} from "../utils/messageEnvelope.js";
import { QuestionCard } from "./QuestionCard.js";
import { UsageDashboard } from "./UsageDashboard.js";
import {
  extractChecklistMilestones,
  extractExecutionStepsByAgent,
  type ChecklistMilestone,
  type ExecutionStepsState,
} from "../state/executionSteps.js";
import {
  formatStepTransitionAnnouncement,
  renderChecklistMilestoneHtml,
  renderExecutionStepsCardHtml,
  renderStepGlyphHtml,
  type AgentChecklistTab,
} from "./ExecutionStepsCard.js";

export type FeedFilter = "all" | "messages" | "board" | "errors" | "usage";
export type FeedMode = "summary" | "detailed";

const FEED_MODE_STORAGE_KEY = "agent-studio:feed-mode";
const FEED_FILTER_STORAGE_KEY = "agent-studio:feed-filter";
const SMS_RAW_TOOLS_STORAGE_KEY = "agent-studio:sms-raw-tools";
const SMS_PROMPT_HEIGHT_STORAGE_KEY = "agent-studio:sms-prompt-h";
const SMS_PROMPT_DEFAULT_H = 265;
const SMS_PROMPT_MIN_H = 136;

const ALL_THREAD: ThreadSelection = {
  key: "all",
  kind: "all",
  label: "All Session Messages",
  route: "All Session Messages",
};

export interface FeedSessionContext {
  sessionId?: string;
  ide?: string;
  project?: string;
  workspace?: string;
}

export interface ActivityFeedCallbacks {
  onSelectEvent: (event: NormalizedEvent) => void;
  onScrubToEvent?: (event: NormalizedEvent) => void;
  onSelectAgent?: (agentId: string) => void;
  onHighlightAgent?: (agentId: string | null) => void;
  onHoverStepAgent?: (agentId: string | null) => void;
  onOpenReader?: (event: NormalizedEvent) => void;
  onOpenBehind?: (
    entry: SmsMessageItem,
    allWithBehind: SmsMessageItem[],
    triggerEl: HTMLElement
  ) => void;
  onOpenDraftBehind?: (
    draft: WorkingDraftItem,
    allDrafts: WorkingDraftItem[],
    triggerEl: HTMLElement,
    nowMs?: number
  ) => void;
  onWorkingDraftTick?: (nowMs: number) => void;
  onThreadChange?: (threadKey: string | null) => void;
  onFilterChange?: (filter: FeedFilter) => void;
  onCoverBackToTopology?: () => void;
  onOpenUsageTab?: (opts?: { sessionId?: string; openRetro?: boolean }) => void;
  onOpenLightbox?: (ledger: MediaLedger, mediaId: string, bubbleEventId?: string) => void;
  embedMode?: boolean;
  mcpAppMode?: boolean;
  getSessionContext?: () => FeedSessionContext;
  getReplyCapabilities?: () => ReplyCapabilities;
  onReplyToHost?: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
  onFocusNativeChat?: (sessionId?: string) => Promise<FocusNativeChatResult>;
  onCancelPrompt?: (promptId: string, reason?: string) => Promise<ReplyToHostResult>;
}

const FILTER_TABS: Array<{ id: FeedFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "board", label: "Board" },
  { id: "errors", label: "Errors" },
  { id: "usage", label: "Usage" },
];

function loadSavedFilter(): FeedFilter {
  try {
    const v = window.sessionStorage.getItem(FEED_FILTER_STORAGE_KEY);
    if (v === "tools") {
      window.sessionStorage.setItem(FEED_FILTER_STORAGE_KEY, "messages");
      return "messages";
    }
    if (v === "all" || v === "messages" || v === "board" || v === "errors" || v === "usage") {
      return v;
    }
  } catch {
    // Ignore storage restrictions
  }
  return "all";
}

function saveFilter(filter: FeedFilter): void {
  try {
    window.sessionStorage.setItem(FEED_FILTER_STORAGE_KEY, filter);
  } catch {
    // Ignore storage restrictions
  }
}

interface DisplayFeedRow {
  primaryEvent: NormalizedEvent;
  badge: string;
  cssClass: string;
  isLowSignal: boolean;
  summaryText: string;
  protoTag?: string;
}

function loadSavedMode(): FeedMode {
  try {
    const v = window.sessionStorage.getItem(FEED_MODE_STORAGE_KEY);
    if (v === "detailed" || v === "summary") return v;
  } catch {
    // Ignore storage restrictions
  }
  return "summary";
}

function saveMode(mode: FeedMode): void {
  try {
    window.sessionStorage.setItem(FEED_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage restrictions
  }
}

function loadSavedRawTools(): boolean {
  try {
    return window.sessionStorage.getItem(SMS_RAW_TOOLS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveRawTools(show: boolean): void {
  try {
    window.sessionStorage.setItem(SMS_RAW_TOOLS_STORAGE_KEY, show ? "true" : "false");
  } catch {
    // Ignore storage restrictions
  }
}

function loadSavedSmsPromptHeight(): number {
  try {
    const raw = window.sessionStorage.getItem(SMS_PROMPT_HEIGHT_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= SMS_PROMPT_MIN_H) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage restrictions
  }
  return SMS_PROMPT_DEFAULT_H;
}

function saveSmsPromptHeight(heightPx: number): void {
  try {
    window.sessionStorage.setItem(SMS_PROMPT_HEIGHT_STORAGE_KEY, String(Math.round(heightPx)));
  } catch {
    // Ignore storage restrictions
  }
}

function decodeFileUriToPath(uri: string): string {
  const raw = uri.trim();
  if (!/^file:/i.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    let pathname = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    if (parsed.host && parsed.host !== "localhost") {
      return `//${parsed.host}${pathname}`;
    }
    return pathname || raw;
  } catch {
    return raw.replace(/^file:\/\//i, "");
  }
}

function isOptionChosenByAnswer(optionLabel: string, chosenAnswerText?: string): boolean {
  if (!chosenAnswerText) return false;
  const optNorm = optionLabel.trim().toLowerCase();
  const ansNorm = chosenAnswerText.trim().toLowerCase();
  if (!optNorm || !ansNorm) return false;
  if (ansNorm === optNorm) return true;
  if (
    ansNorm.startsWith(`${optNorm} `) ||
    ansNorm.startsWith(`${optNorm}:`) ||
    ansNorm.startsWith(`${optNorm}\n`) ||
    ansNorm.startsWith(`${optNorm}—`) ||
    ansNorm.startsWith(`${optNorm}-`)
  ) {
    return true;
  }
  const strippedAns = ansNorm.replace(/^\*\*|\*\*$/g, "").trim();
  if (strippedAns === optNorm || strippedAns.startsWith(`${optNorm} `) || strippedAns.startsWith(`${optNorm}:`)) {
    return true;
  }
  if (optNorm.length >= 4 && ansNorm.includes(optNorm)) {
    return true;
  }
  return false;
}

function formatBehindSummaryChip(m: SmsMessageItem): string {
  const { thoughtCount, toolCount, durationLabel } = m.behindSummary;
  const parts: string[] = [];
  if (thoughtCount > 0) {
    parts.push(`${thoughtCount} ${thoughtCount === 1 ? "thought" : "thoughts"}`);
  }
  if (toolCount > 0) {
    parts.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
  }
  if (durationLabel) {
    parts.push(durationLabel);
  }
  return parts.join(" · ");
}

function isPlaceholderThinking(ev: NormalizedEvent): boolean {
  if (ev.kind !== "thinking_start") return false;
  const s = cleanSummaryText(ev.summary).toLowerCase();
  return (
    !s ||
    s === "thinking…" ||
    s === "thinking..." ||
    s === "reasoning…" ||
    s === "reasoning..." ||
    s === "thinking"
  );
}

function extractShortTargetLabel(ev: NormalizedEvent): string {
  const p = ev.payload;
  const candidates = [
    p?.path,
    p?.Path,
    p?.file_path,
    p?.filePath,
    p?.Pattern,
    p?.pattern,
    p?.Query,
    p?.query,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      const clean = c.trim().replace(/\\/g, "/");
      const base = clean.split("/").filter(Boolean).pop();
      if (base) return base;
    }
  }
  const summary = cleanSummaryText(ev.summary)
    .replace(
      /^(read|inspect|inspected|reading|search|searched|glob|grep|list|listed)\s+(file\s+)?/i,
      ""
    )
    .trim();
  const pathMatch = /([A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6})/.exec(summary);
  if (pathMatch?.[1]) return pathMatch[1];
  return truncateWords(summary || ev.toolName || "file", 28);
}

function formatDraftClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = String(s % 60).padStart(2, "0");
  return `${m}:${rem}`;
}

function smsPromptDomSuffix(promptId: string): string {
  return promptId.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function smsPromptTabDomId(promptId: string): string {
  return `sms-prompt-tab-${smsPromptDomSuffix(promptId)}`;
}

export function smsPromptPanelDomId(promptId: string): string {
  return `sms-prompt-panel-${smsPromptDomSuffix(promptId)}`;
}

function cleanActivitySummary(ev: NormalizedEvent, fallback: string, maxLen = 200): string {
  const raw = (ev.summary ?? "").trim();
  const rawBody = typeof ev.payload?.body === "string" ? ev.payload.body.trim() : "";
  const source = raw || rawBody;
  if (source.includes("<") || ev.payload?.messageMeta) {
    const resolved = resolveMessageDisplay(source, ev.payload?.messageMeta);
    const cleaned = cleanSummaryText(resolved.text);
    if (cleaned) return truncateWords(cleaned, maxLen);
  }
  const cleaned = cleanSummaryText(source);
  return truncateWords(cleaned || fallback, maxLen);
}

function contextItemIcon(kind: MessageContextItem["kind"]): IconName {
  switch (kind) {
    case "opened_file":
      return "copy";
    case "editor":
      return "feed";
    case "selection":
      return "filter";
    case "workspace":
      return "studio";
    case "task":
      return "check";
    default:
      return "info";
  }
}

function isSafeMediaRenderUrl(url: string | undefined): url is string {
  if (!url) return false;
  return (
    url.startsWith("blob:") ||
    /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(url)
  );
}

function formatImageExtTag(rawPath: string, mimeType?: string): string {
  const m = /\.([a-z0-9]{2,5})(?:[?#].*)?$/i.exec(rawPath.trim());
  if (m?.[1]) return m[1].toUpperCase();
  if (mimeType) {
    const sub = mimeType.split("/")[1]?.split("+")[0];
    if (sub) return sub.toUpperCase();
  }
  return "";
}

function isMediaEditTool(toolName?: string): boolean {
  const low = (toolName ?? "").toLowerCase();
  return low.includes("edit") || low.includes("modify") || low.includes("inpaint") || low.includes("upscale");
}

function renderBubbleMetaHtml(
  evId: string,
  displayMd: string,
  meta: MessageEnvelopeMeta | undefined,
  isNotesOpen: boolean,
  suppressedImagePaths?: ReadonlySet<string>,
  workspacePath?: string
): string {
  if (!meta) return "";

  const chips: string[] = [];

  if (meta.slashCommand) {
    const cmdFull = meta.slashCommand.args
      ? `${meta.slashCommand.name} ${meta.slashCommand.args}`
      : meta.slashCommand.name;
    const trimmedBody = displayMd.trim();
    if (trimmedBody !== cmdFull && trimmedBody !== meta.slashCommand.name) {
      chips.push(
        `<li class="bubble-meta-chip-item"><span class="bubble-meta-chip is-command" title="${escHtml(cmdFull)}">${renderIcon("chevronRight", { size: 11 })}<span>${escHtml(cmdFull)}</span></span></li>`
      );
    }
  }

  for (const sc of meta.settingsChanges ?? []) {
    const { shortLabel, tooltip } = formatSettingChipLabel(sc);
    chips.push(
      `<li class="bubble-meta-chip-item"><span class="bubble-meta-chip is-setting" title="${escHtml(tooltip)}">${renderIcon("sliders", { size: 11 })}<span>${escHtml(shortLabel)}</span></span></li>`
    );
  }

  const atts = (meta.attachments ?? []).filter((att) => {
    if (att.kind !== "image" || !suppressedImagePaths || suppressedImagePaths.size === 0) {
      return true;
    }
    const raw = (att.path || att.label || "").trim();
    const normKey = raw ? normalizeClientMediaPathKey(raw, workspacePath) : null;
    if (normKey && suppressedImagePaths.has(normKey)) return false;
    if (raw && suppressedImagePaths.has(raw.toLowerCase())) return false;
    if (att.label && suppressedImagePaths.has(att.label.trim().toLowerCase())) return false;
    return true;
  });
  const shownAtts = atts.slice(0, 3);
  const extraAtts = atts.slice(3);
  for (const att of shownAtts) {
    const icon: IconName = att.kind === "image" ? "mockups" : "copy";
    chips.push(
      `<li class="bubble-meta-chip-item"><span class="bubble-meta-chip is-attachment" title="${escHtml(att.path || att.label)}">${renderIcon(icon, { size: 11 })}<span>${escHtml(att.label)}</span></span></li>`
    );
  }
  if (extraAtts.length > 0) {
    const extraTitle = extraAtts.map((a) => a.path || a.label).join(", ");
    chips.push(
      `<li class="bubble-meta-chip-item"><span class="bubble-meta-chip is-attachment is-more" title="${escHtml(extraTitle)}">+${extraAtts.length} more</span></li>`
    );
  }

  const ctxItems = meta.contextItems ?? [];
  const shownCtx = ctxItems.slice(0, 4);
  const extraCtx = ctxItems.slice(4);
  for (const ctx of shownCtx) {
    chips.push(
      `<li class="bubble-meta-chip-item"><span class="bubble-meta-chip is-context" title="${escHtml(ctx.detail || ctx.label)}">${renderIcon(contextItemIcon(ctx.kind), { size: 11 })}<span>${escHtml(ctx.label)}</span></span></li>`
    );
  }
  if (extraCtx.length > 0) {
    const extraTitle = extraCtx.map((c) => c.label).join(", ");
    chips.push(
      `<li class="bubble-meta-chip-item"><span class="bubble-meta-chip is-context is-more" title="${escHtml(extraTitle)}">+${extraCtx.length} context</span></li>`
    );
  }

  const rawNotes = meta.notes ?? [];
  const notes =
    rawNotes.length === 1 && displayMd.trim() === rawNotes[0]!.text.trim()
      ? []
      : rawNotes;
  const notesDrawerId = `bubble-meta-notes-${evId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  if (notes.length > 0) {
    const notesLabel =
      notes.length === 1 ? notes[0]!.label : `Notes (${notes.length})`;
    chips.push(
      `<li class="bubble-meta-chip-item"><button type="button" class="bubble-meta-chip is-notes-toggle ${isNotesOpen ? "is-expanded" : ""}" data-toggle-meta-notes="${escHtml(evId)}" aria-expanded="${isNotesOpen ? "true" : "false"}"${isNotesOpen ? ` aria-controls="${escHtml(notesDrawerId)}"` : ""}>${renderIcon("info", { size: 11 })}<span>${escHtml(notesLabel)}</span>${renderIcon(isNotesOpen ? "chevronUp" : "chevron", { size: 11 })}</button></li>`
    );
  }

  if (chips.length === 0) return "";

  const drawerHtml =
    isNotesOpen && notes.length > 0
      ? `<div id="${escHtml(notesDrawerId)}" class="bubble-meta-notes-drawer">
          ${notes
            .map(
              (n) => `
                <div class="bubble-meta-note-item is-${escHtml(n.kind)}">
                  <div class="bubble-meta-note-head">${escHtml(n.label)}</div>
                  <div class="bubble-meta-note-body" role="region" aria-label="${escHtml(n.label)}" tabindex="0">${escHtml(n.text)}</div>
                </div>
              `
            )
            .join("")}
        </div>`
      : "";

  return `<ul class="bubble-meta-chips" role="list" aria-label="Message metadata">${chips.join("")}</ul>${drawerHtml}`;
}

export class ActivityFeed {
  private static readonly MAX_CACHED_BODIES = 64;
  private container: HTMLElement;
  private cb: ActivityFeedCallbacks;
  private filter: FeedFilter = loadSavedFilter();
  private mode: FeedMode = loadSavedMode();
  private selectedEventId: string | null = null;
  private agentFilter: string | null = null;
  private events: NormalizedEvent[] = [];
  private pendingPrompts: PendingHumanPrompt[] = [];
  private labelMap: Map<string, string> = new Map();
  private agents: AgentNodeSnapshot[] = [];
  private clusters: TeamAgentCluster[] = [];
  private sessionUsage: SessionUsageSummary | undefined = undefined;
  private sessionId: string | undefined = undefined;
  private sessionCompleted = false;
  private isAtTail = true;
  private usageDashboard: UsageDashboard | null = null;
  private inlineQuestionCards = new Map<string, { wrap: HTMLElement; card: QuestionCard }>();

  private activeThread: ThreadSelection = ALL_THREAD;
  private selectedRunId = "all";
  private showRawTools: boolean = loadSavedRawTools();
  private inspectedEventId: string | null = null;
  private inspectedDraftAgentId: string | null = null;
  private embedMode = false;
  private mcpAppMode = false;
  private expandedBursts = new Set<string>();
  private expandedBubbleTools = new Set<string>();
  private expandedMessageIds = new Set<string>();
  private expandedMetaNoteEventIds = new Set<string>();
  private expandedMediaChipGroups = new Set<string>();
  private expandedTallMediaIds = new Set<string>();
  private mediaDimsByKey = new Map<string, { w: number; h: number }>();
  private fetchedBodiesByEventId = new Map<string, string>();
  private fetchedBodiesVersion = 0;
  private loadingBodyEventIds = new Set<string>();
  private sessionResetSeq = 0;
  private memoLedgerKey = "";
  private memoLedgerEvents: NormalizedEvent[] | null = null;
  private memoLedgerValue: MediaLedger | null = null;
  private latestSmsMessages: SmsMessageItem[] = [];
  private latestWorkingDrafts: WorkingDraftItem[] = [];
  private prevDraftSnapshots = new Map<string, WorkingDraftItem>();
  private prevRenderedMsgIds = new Set<string>();
  private hasRenderedSmsContext = false;
  private closingDraftCards = new Map<string, HTMLElement>();
  private morphedBubbleEventIds = new Set<string>();
  private morphClearTimers = new Set<number>();
  private coverDraftsExpanded = false;
  private draftTickIntervalId: number | null = null;
  private drawerScrollTops = new Map<string, number>();
  private isNearBottom = true;
  private unseenCount = 0;
  private lastSmsCount = 0;
  private lastSmsContextKey = "";
  private lastSmsHtml = "";

  private lastPendingHtml = "";
  private lastExecStepsHtml = "";
  private execStepsCollapsed = false;
  private execStepsUserToggled = false;
  private effectiveDockCollapsed = false;
  private dockSelectedAgentId: string | null = null;
  private latestStepsByAgent = new Map<string, ExecutionStepsState>();
  private lastAnnouncedStepsState: ExecutionStepsState | null = null;
  private expandedMilestones = new Set<string>();
  private dockSheetDialog: HTMLDialogElement | null = null;
  private jumpFlashTimerId: number | null = null;
  private lastListHtml = "";
  private lastListContextKey = "";
  private smsPromptDockCollapsed = false;
  private smsPromptMaximized = false;
  private smsPromptHeight = loadSavedSmsPromptHeight();
  private smsPromptResizing = false;
  private smsPromptResizeStartY = 0;
  private smsPromptResizeStartH = SMS_PROMPT_DEFAULT_H;
  private activeSmsPromptId: string | null = null;
  private lastSmsTabsKey = "";
  private smsPromptResizeObserver: ResizeObserver | null = null;
  private onPromptResizeMoveBound: ((e: PointerEvent) => void) | null = null;
  private onPromptResizeEndBound: (() => void) | null = null;
  private onPromptWindowResizeBound: (() => void) | null = null;

  private smsPillBarEl: HTMLElement;
  private smsMediaSummaryEl: HTMLElement;
  private rawToolsToggleBtn: HTMLButtonElement;
  private runFilterBarEl: HTMLElement;
  private feedListEl: HTMLElement;
  private smsBodyWrapEl: HTMLElement;
  private smsBodyEl: HTMLElement;
  private smsStreamItemsEl: HTMLElement;
  private smsDraftsEl: HTMLElement;
  private smsPromptDockEl: HTMLElement;
  private smsPromptResizerEl: HTMLElement;
  private smsPromptToggleBtn: HTMLButtonElement;
  private smsPromptMaximizeBtn: HTMLButtonElement;
  private smsPromptMaxIconEl: HTMLElement;
  private smsPromptMaxLabelEl: HTMLElement;
  private smsPromptBadgeTextEl: HTMLElement;
  private smsPromptTitleEl: HTMLElement;
  private smsPromptTabsEl: HTMLElement;
  private smsInlinePromptsEl: HTMLElement;
  private jumpLatestBtn: HTMLButtonElement;

  constructor(container: HTMLElement, cb: ActivityFeedCallbacks) {
    this.container = container;
    this.cb = cb;
    this.embedMode = Boolean(cb.embedMode);
    this.mcpAppMode = Boolean(cb.mcpAppMode);

    this.container.innerHTML = `
      <div class="card-head">
        <div class="topo-head-left">
          <button type="button" class="btn-ghost cover-back-btn" data-cover-back>← Topology</button>
          <span class="card-title">Live Activity Stream</span>
        </div>
        <div class="feed-head-right">
          <div class="feed-mode-toggle" role="group" aria-label="Stream verbosity">
            <button
              type="button"
              class="feed-mode-btn"
              data-feed-mode="summary"
              aria-pressed="${this.mode === "summary" ? "true" : "false"}"
            >Summary</button>
            <button
              type="button"
              class="feed-mode-btn"
              data-feed-mode="detailed"
              aria-pressed="${this.mode === "detailed" ? "true" : "false"}"
            >Detailed</button>
          </div>
          <span class="feed-tap-hint">Tap for details</span>
          <span class="feed-count" data-feed-count>0 key events</span>
        </div>
      </div>
      <div class="pending-bar" data-pending-bar role="status" aria-live="polite" hidden></div>
      <div class="feed-filters" role="tablist" aria-label="Activity stream filters">
        ${FILTER_TABS.map(
          (f) => `
            <button
              type="button"
              role="tab"
              class="filter-chip"
              data-feed-filter="${f.id}"
              aria-selected="${f.id === this.filter ? "true" : "false"}"
            >${escHtml(f.label)}</button>
          `
        ).join("")}
      </div>
      <div class="sms-thread-bar" data-sms-pill-bar hidden>
        <div class="sms-pill-meta">
          <span class="pill status" data-active-pill-route>All Session Messages</span>
          <span class="dedup-pill" data-sms-media-summary hidden></span>
          <span class="role-meta sms-pill-hint" data-active-pill-hint>SMS view in Messages tab</span>
        </div>
        <div class="run-top-right sms-bar-actions">
          <button
            type="button"
            class="subtle-toggle-pill"
            data-raw-tools-toggle
            aria-pressed="${this.showRawTools ? "true" : "false"}"
            title="Show or hide raw background tool steps in the Messages stream"
          >Raw tool steps: ${this.showRawTools ? "Shown" : "Hidden"}</button>
          <button type="button" class="btn-ghost" data-clear-pill hidden>${renderIcon("close", { size: 12 })}<span>Show All Messages</span></button>
        </div>
      </div>
      <div class="run-filter-bar" data-run-filter-bar role="group" aria-label="Filter messages by agent run" hidden></div>
      <div class="exec-steps-pin exec-dock-wrap" data-exec-steps-pin data-exec-steps-dock hidden></div>
      <div class="sr-only" aria-live="polite" aria-atomic="true" data-exec-steps-announcer></div>
      <div class="feed-list" data-feed-list></div>
      <div class="sms-body-wrap" data-sms-body-wrap hidden>
        <div class="sms-body" data-sms-body>
          <div class="sms-stream-items" data-sms-stream-items aria-live="polite"></div>
          <div class="sms-drafts-region" data-sms-drafts hidden></div>
        </div>
        <button type="button" class="jump-latest-btn" data-jump-latest hidden>↓ Jump to latest</button>
      </div>
      <section class="sms-prompt-dock" data-sms-prompt-dock aria-label="Waiting agent prompts" hidden>
        <div
          class="prompt-resizer"
          data-sms-prompt-resizer
          role="separator"
          tabindex="0"
          aria-orientation="horizontal"
          aria-label="Resize Waiting on you prompt panel"
          aria-valuemin="${SMS_PROMPT_MIN_H}"
          aria-valuemax="560"
          aria-valuenow="${this.smsPromptHeight}"
          title="Resize Waiting on you panel"
        >
          <span class="as-resizer-pill prompt-resizer-pill" aria-hidden="true"></span>
        </div>
        <div class="sms-prompt-dock-header">
          <button
            type="button"
            class="sms-prompt-dock-toggle"
            data-sms-prompt-toggle
            aria-expanded="true"
          >
            <span class="sms-prompt-pill">${renderIcon("help", { size: 12 })} <span data-sms-prompt-badge-text>Waiting on you</span></span>
            <span class="sms-prompt-dock-title" data-sms-prompt-title></span>
            <span class="sms-prompt-chevron" aria-hidden="true">${renderIcon("chevron", { size: 14 })}</span>
          </button>
          <div class="qc-dock-tools">
            <button
              type="button"
              class="btn-ghost btn-sm qc-dock-max-btn"
              data-sms-prompt-maximize
              aria-pressed="false"
              title="Expand Waiting on you panel"
            >
              <span data-sms-prompt-max-icon aria-hidden="true">${renderIcon("expand", { size: 13 })}</span>
              <span data-sms-prompt-max-label>Expand</span>
            </button>
          </div>
        </div>
        <div class="sms-prompt-tabs" data-sms-prompt-tabs role="tablist" aria-label="Waiting agent prompts" hidden></div>
        <div class="sms-inline-prompts" data-sms-inline-prompts></div>
      </section>
    `;

    this.smsPillBarEl = this.container.querySelector("[data-sms-pill-bar]") as HTMLElement;
    this.smsMediaSummaryEl = this.container.querySelector("[data-sms-media-summary]") as HTMLElement;
    this.rawToolsToggleBtn = this.container.querySelector(
      "[data-raw-tools-toggle]"
    ) as HTMLButtonElement;
    this.runFilterBarEl = this.container.querySelector("[data-run-filter-bar]") as HTMLElement;
    this.feedListEl = this.container.querySelector("[data-feed-list]") as HTMLElement;
    this.smsBodyWrapEl = this.container.querySelector("[data-sms-body-wrap]") as HTMLElement;
    this.smsBodyEl = this.container.querySelector("[data-sms-body]") as HTMLElement;
    this.smsStreamItemsEl = this.container.querySelector("[data-sms-stream-items]") as HTMLElement;
    this.smsDraftsEl = this.container.querySelector("[data-sms-drafts]") as HTMLElement;
    this.smsPromptDockEl = this.container.querySelector("[data-sms-prompt-dock]") as HTMLElement;
    this.smsPromptResizerEl = this.container.querySelector("[data-sms-prompt-resizer]") as HTMLElement;
    this.smsPromptToggleBtn = this.container.querySelector("[data-sms-prompt-toggle]") as HTMLButtonElement;
    this.smsPromptMaximizeBtn = this.container.querySelector("[data-sms-prompt-maximize]") as HTMLButtonElement;
    this.smsPromptMaxIconEl = this.container.querySelector("[data-sms-prompt-max-icon]") as HTMLElement;
    this.smsPromptMaxLabelEl = this.container.querySelector("[data-sms-prompt-max-label]") as HTMLElement;
    this.smsPromptBadgeTextEl = this.container.querySelector("[data-sms-prompt-badge-text]") as HTMLElement;
    this.smsPromptTitleEl = this.container.querySelector("[data-sms-prompt-title]") as HTMLElement;
    this.smsPromptTabsEl = this.container.querySelector("[data-sms-prompt-tabs]") as HTMLElement;
    this.smsInlinePromptsEl = this.container.querySelector("[data-sms-inline-prompts]") as HTMLElement;
    this.jumpLatestBtn = this.container.querySelector("[data-jump-latest]") as HTMLButtonElement;

    this.bindEvents();
  }

  private bindEvents(): void {
    this.container.querySelector("[data-pending-bar]")?.addEventListener("click", (e) => {
      const target = e.target as Element | null;
      const focusBtn = target?.closest<HTMLButtonElement>("[data-pending-focus-chat]");
      if (focusBtn) {
        void this.handleFocusNativeChatClick(focusBtn);
        return;
      }
      const btn = target?.closest<HTMLButtonElement>("[data-pending-open-messages]");
      if (!btn) return;
      const aid = btn.dataset.pendingOpenMessages;
      const pid = btn.dataset.pendingPromptId;
      this.openMessagesForAgent(aid, pid);
    });

    const dockEl = this.container.querySelector("[data-exec-steps-pin]");
    dockEl?.addEventListener("click", (e) => {
      const target = e.target as Element | null;
      if (!target) return;

      const toggleBtn = target.closest<HTMLButtonElement>("[data-exec-steps-toggle]");
      if (toggleBtn) {
        this.execStepsUserToggled = true;
        this.execStepsCollapsed = !this.effectiveDockCollapsed;
        this.renderExecutionSteps();
        if (this.filter === "messages") {
          this.renderSmsStream(false, true);
        }
        return;
      }

      const agentBtn = target.closest<HTMLButtonElement>("[data-dock-agent]");
      if (agentBtn) {
        const aid = agentBtn.dataset.dockAgent;
        if (aid) {
          this.dockSelectedAgentId = aid;
          this.renderExecutionSteps();
        }
        return;
      }

      const jumpStepBtn = target.closest<HTMLButtonElement>("[data-jump-step-ev]");
      if (jumpStepBtn) {
        const evId = jumpStepBtn.dataset.jumpStepEv;
        const aid = jumpStepBtn.dataset.jumpStepAgent;
        if (evId) {
          this.jumpToEvent(evId, aid);
        }
        return;
      }

      const expandSheetBtn = target.closest<HTMLButtonElement>("[data-exec-expand-sheet]");
      if (expandSheetBtn) {
        const aid = expandSheetBtn.dataset.execExpandSheet;
        if (aid) {
          const st = this.latestStepsByAgent.get(aid);
          if (st) this.openDockSheet(st);
        }
      }
    });

    dockEl?.addEventListener("pointerover", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-dock-agent]");
      if (btn?.dataset.dockAgent) {
        this.cb.onHoverStepAgent?.(btn.dataset.dockAgent);
      }
    });
    dockEl?.addEventListener("pointerout", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-dock-agent]");
      if (btn) {
        const related = (e as PointerEvent).relatedTarget as Element | null;
        if (!related?.closest("[data-dock-agent]")) {
          this.cb.onHoverStepAgent?.(null);
        }
      }
    });
    dockEl?.addEventListener("focusin", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-dock-agent]");
      if (btn?.dataset.dockAgent) {
        this.cb.onHoverStepAgent?.(btn.dataset.dockAgent);
      }
    });
    dockEl?.addEventListener("focusout", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-dock-agent]");
      if (btn) {
        const related = (e as FocusEvent).relatedTarget as Element | null;
        if (!related?.closest("[data-dock-agent]")) {
          this.cb.onHoverStepAgent?.(null);
        }
      }
    });

    this.smsStreamItemsEl.addEventListener(
      "toggle",
      (e) => {
        const details = e.target as HTMLDetailsElement | null;
        if (!details || !details.classList.contains("milestone-diff")) return;
        const evId = details.dataset.milestoneEvId;
        if (!evId) return;
        if (details.open) {
          this.expandedMilestones.add(evId);
          this.expandedMilestones.delete(`closed:${evId}`);
        } else {
          this.expandedMilestones.delete(evId);
          this.expandedMilestones.add(`closed:${evId}`);
        }
      },
      true
    );

    this.feedListEl.addEventListener("click", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-usage-open-messages]");
      if (!btn) return;
      e.stopPropagation();
      const aid = btn.dataset.usageOpenMessages;
      this.openMessagesForAgent(aid);
    });

    this.container
      .querySelector("[data-cover-back]")
      ?.addEventListener("click", () => {
        this.cb.onCoverBackToTopology?.();
      });

    this.container.querySelectorAll<HTMLButtonElement>("[data-feed-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.feedFilter as FeedFilter | undefined;
        if (!next) return;
        this.filter = next;
        saveFilter(next);
        if (next !== "messages") {
          this.activeThread = ALL_THREAD;
          this.selectedRunId = "all";
          this.cb.onThreadChange?.(null);
        } else {
          this.isNearBottom = true;
          this.unseenCount = 0;
          this.cb.onThreadChange?.(this.activeThread.key);
        }
        this.syncFilterTabs();
        this.cb.onFilterChange?.(next);
        this.renderPending();
        this.renderList();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>("[data-feed-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.feedMode as FeedMode | undefined;
        if (!next || next === this.mode) return;
        this.mode = next;
        saveMode(next);
        this.container
          .querySelectorAll<HTMLButtonElement>("[data-feed-mode]")
          .forEach((b) => b.setAttribute("aria-pressed", b === btn ? "true" : "false"));
        this.renderList();
      });
    });

    this.rawToolsToggleBtn.addEventListener("click", () => {
      this.showRawTools = !this.showRawTools;
      saveRawTools(this.showRawTools);
      this.rawToolsToggleBtn.setAttribute("aria-pressed", this.showRawTools ? "true" : "false");
      this.renderSmsStream(false, true);
    });

    this.container.querySelector("[data-clear-pill]")?.addEventListener("click", () => {
      this.activeThread = ALL_THREAD;
      this.selectedRunId = "all";
      this.isNearBottom = true;
      this.unseenCount = 0;
      this.lastSmsCount = 0;
      this.cb.onThreadChange?.("all");
      this.renderList(true);
    });

    this.runFilterBarEl.addEventListener("click", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-run-filter]");
      if (!btn) return;
      this.selectedRunId = btn.dataset.runFilter || "all";
      this.isNearBottom = true;
      this.unseenCount = 0;
      this.renderList(true);
    });

    this.smsBodyEl.addEventListener("scroll", () => {
      const el = this.smsBodyEl;
      this.isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      if (this.isNearBottom) {
        this.unseenCount = 0;
      }
      this.syncJumpLatestBtn();
    });

    this.smsPromptToggleBtn.addEventListener("click", () => {
      this.smsPromptDockCollapsed = !this.smsPromptDockCollapsed;
      if (this.smsPromptDockCollapsed) {
        this.smsPromptMaximized = false;
      }
      const hasMulti = this.smsPromptTabsEl.childElementCount > 1;
      this.syncSmsPromptDockVisibility(hasMulti);
    });

    this.smsPromptMaximizeBtn.addEventListener("click", () => {
      this.smsPromptDockCollapsed = false;
      this.smsPromptMaximized = !this.smsPromptMaximized;
      const hasMulti = this.smsPromptTabsEl.childElementCount > 1;
      this.syncSmsPromptDockVisibility(hasMulti);
    });

    this.smsPromptResizerEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      this.smsPromptResizing = true;
      this.smsPromptDockCollapsed = false;
      this.smsPromptMaximized = false;
      this.smsPromptResizeStartY = e.clientY;
      this.smsPromptResizeStartH =
        this.smsPromptDockEl.getBoundingClientRect().height || this.smsPromptHeight;
      this.smsPromptResizerEl.setAttribute("data-dragging", "true");
      try {
        this.smsPromptResizerEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable in synthetic tests
      }
      this.syncSmsPromptDockVisibility(this.smsPromptTabsEl.childElementCount > 1);
    });

    this.onPromptResizeMoveBound = (e: PointerEvent) => {
      if (!this.smsPromptResizing) return;
      const dy = this.smsPromptResizeStartY - e.clientY;
      const { minH, maxH } = this.getPromptDockBounds();
      this.smsPromptHeight = Math.max(
        minH,
        Math.min(maxH, Math.round(this.smsPromptResizeStartH + dy))
      );
      this.syncSmsPromptDockLayout();
    };
    window.addEventListener("pointermove", this.onPromptResizeMoveBound);

    this.onPromptResizeEndBound = () => {
      if (!this.smsPromptResizing) return;
      this.smsPromptResizing = false;
      this.smsPromptResizerEl.removeAttribute("data-dragging");
      saveSmsPromptHeight(this.smsPromptHeight);
    };
    window.addEventListener("pointerup", this.onPromptResizeEndBound);
    window.addEventListener("pointercancel", this.onPromptResizeEndBound);

    this.smsPromptResizerEl.addEventListener("dblclick", () => {
      this.smsPromptDockCollapsed = false;
      this.smsPromptMaximized = !this.smsPromptMaximized;
      this.syncSmsPromptDockVisibility(this.smsPromptTabsEl.childElementCount > 1);
    });

    this.smsPromptResizerEl.addEventListener("keydown", (e) => {
      const { minH, maxH } = this.getPromptDockBounds();
      const step = e.shiftKey ? 64 : 24;
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.smsPromptDockCollapsed = false;
        this.smsPromptMaximized = false;
        this.smsPromptHeight = Math.min(maxH, this.smsPromptHeight + step);
        saveSmsPromptHeight(this.smsPromptHeight);
        this.syncSmsPromptDockVisibility(this.smsPromptTabsEl.childElementCount > 1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.smsPromptDockCollapsed = false;
        this.smsPromptMaximized = false;
        this.smsPromptHeight = Math.max(minH, this.smsPromptHeight - step);
        saveSmsPromptHeight(this.smsPromptHeight);
        this.syncSmsPromptDockVisibility(this.smsPromptTabsEl.childElementCount > 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        this.smsPromptDockCollapsed = false;
        this.smsPromptMaximized = true;
        this.syncSmsPromptDockVisibility(this.smsPromptTabsEl.childElementCount > 1);
      } else if (e.key === "End") {
        e.preventDefault();
        this.smsPromptDockCollapsed = false;
        this.smsPromptMaximized = false;
        this.smsPromptHeight = SMS_PROMPT_DEFAULT_H;
        saveSmsPromptHeight(this.smsPromptHeight);
        this.syncSmsPromptDockVisibility(this.smsPromptTabsEl.childElementCount > 1);
      }
    });

    this.onPromptWindowResizeBound = () => {
      if (!this.smsPromptDockEl.hidden) {
        this.syncSmsPromptDockLayout();
      }
    };
    window.addEventListener("resize", this.onPromptWindowResizeBound);

    if ("ResizeObserver" in window) {
      this.smsPromptResizeObserver = new ResizeObserver(() => {
        if (!this.smsPromptDockEl.hidden) {
          this.syncSmsPromptDockLayout();
        }
      });
      this.smsPromptResizeObserver.observe(this.container);
    }

    this.smsPromptTabsEl.addEventListener("click", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-sms-prompt-tab]");
      if (!btn) return;
      const promptId = btn.dataset.smsPromptTab;
      if (!promptId || promptId === this.activeSmsPromptId) return;
      this.activeSmsPromptId = promptId;
      this.reconcileInlineSmsPrompts(this.activeThread);
      const nextBtn = this.smsPromptTabsEl.querySelector<HTMLButtonElement>(
        `[data-sms-prompt-tab="${CSS.escape(promptId)}"]`
      );
      nextBtn?.focus({ preventScroll: true });
      nextBtn?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });

    this.smsPromptTabsEl.addEventListener("keydown", (e) => {
      const tabs = Array.from(
        this.smsPromptTabsEl.querySelectorAll<HTMLButtonElement>("[data-sms-prompt-tab]")
      );
      if (tabs.length <= 1) return;
      const curIdx = tabs.findIndex((t) => t.dataset.smsPromptTab === this.activeSmsPromptId);
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") {
        nextIdx = ((curIdx >= 0 ? curIdx : 0) + 1) % tabs.length;
      } else if (e.key === "ArrowLeft") {
        nextIdx = ((curIdx >= 0 ? curIdx : 0) - 1 + tabs.length) % tabs.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = tabs.length - 1;
      }
      if (nextIdx !== null) {
        e.preventDefault();
        const targetTab = tabs[nextIdx];
        const nextId = targetTab?.dataset.smsPromptTab;
        if (nextId) {
          this.activeSmsPromptId = nextId;
          this.reconcileInlineSmsPrompts(this.activeThread);
          const refreshed = this.smsPromptTabsEl.querySelector<HTMLButtonElement>(
            `[data-sms-prompt-tab="${CSS.escape(nextId)}"]`
          );
          refreshed?.focus({ preventScroll: true });
          refreshed?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }
    });

    this.jumpLatestBtn.addEventListener("click", () => {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      this.smsBodyEl.scrollTo({
        top: this.smsBodyEl.scrollHeight,
        behavior: reduced ? "auto" : "smooth",
      });
      this.isNearBottom = true;
      this.unseenCount = 0;
      this.syncJumpLatestBtn();
    });

    this.smsBodyEl.addEventListener("click", (e) => {
      const target = e.target as Element | null;
      if (!target) return;

      const burstChipBtn = target.closest<HTMLButtonElement>("[data-burst-chip-toggle]");
      if (burstChipBtn) {
        const key = burstChipBtn.dataset.burstChipToggle;
        if (key) {
          if (this.expandedBursts.has(key)) this.expandedBursts.delete(key);
          else this.expandedBursts.add(key);
          this.renderSmsStream(false, true);
          const nextBtn = Array.from(
            this.smsBodyEl.querySelectorAll<HTMLButtonElement>("[data-burst-chip-toggle]")
          ).find((b) => b.dataset.burstChipToggle === key);
          nextBtn?.focus({ preventScroll: true });
        }
        return;
      }

      const chipBtn = target.closest<HTMLButtonElement>("[data-bubble-tools-toggle]");
      if (chipBtn) {
        const chipKey = chipBtn.dataset.bubbleToolsToggle;
        if (chipKey) {
          if (this.expandedBubbleTools.has(chipKey)) this.expandedBubbleTools.delete(chipKey);
          else this.expandedBubbleTools.add(chipKey);
          this.renderSmsStream(false, true);
          const nextBtn = Array.from(
            this.smsBodyEl.querySelectorAll<HTMLButtonElement>("[data-bubble-tools-toggle]")
          ).find((b) => b.dataset.bubbleToolsToggle === chipKey);
          nextBtn?.focus({ preventScroll: true });
        }
        return;
      }

      const scrubBtn = target.closest<HTMLButtonElement>("[data-scrub-ev]");
      if (scrubBtn) {
        e.stopPropagation();
        const evId = scrubBtn.dataset.scrubEv;
        const ev = evId ? this.events.find((x) => x.id === evId) : undefined;
        if (ev) {
          this.selectedEventId = ev.id;
          this.syncSelectedHighlight();
          this.cb.onScrubToEvent?.(ev);
        }
        return;
      }

      const toolRow = target.closest<HTMLButtonElement>("[data-tool-ev-id]");
      if (toolRow) {
        const evId = toolRow.dataset.toolEvId;
        const ev = evId ? this.events.find((x) => x.id === evId) : undefined;
        if (ev) {
          this.selectedEventId = ev.id;
          this.syncSelectedHighlight();
          if (e instanceof MouseEvent && e.shiftKey) {
            this.cb.onScrubToEvent?.(ev);
          } else {
            this.cb.onSelectEvent(ev);
          }
        }
        return;
      }

      const jumpStepBtn = target.closest<HTMLButtonElement>("[data-jump-step-ev]");
      if (jumpStepBtn) {
        const evId = jumpStepBtn.dataset.jumpStepEv;
        const aid = jumpStepBtn.dataset.jumpStepAgent;
        if (evId) {
          this.jumpToEvent(evId, aid);
        }
        return;
      }

      const jumpBtn = target.closest<HTMLButtonElement>("[data-jump-msg]");
      if (jumpBtn) {
        const targetId = jumpBtn.dataset.jumpMsg;
        const targetMediaId = jumpBtn.dataset.jumpMedia;
        if (targetId) {
          this.jumpToMessage(targetId, targetMediaId);
        }
        return;
      }

      const openLightboxBtn = target.closest<HTMLElement>("[data-open-lightbox]");
      if (openLightboxBtn) {
        const mediaId = openLightboxBtn.dataset.openLightbox;
        const bubbleEvId = openLightboxBtn.dataset.bubbleEvId;
        if (mediaId) {
          const ledger = this.getMediaLedger();
          this.cb.onOpenLightbox?.(ledger, mediaId, bubbleEvId);
        }
        return;
      }

      const toggleTallBtn = target.closest<HTMLButtonElement>("[data-toggle-tall]");
      if (toggleTallBtn) {
        const mediaId = toggleTallBtn.dataset.toggleTall;
        if (mediaId) {
          const nextExpanded = !this.expandedTallMediaIds.has(mediaId);
          if (nextExpanded) this.expandedTallMediaIds.add(mediaId);
          else this.expandedTallMediaIds.delete(mediaId);
          const cardEl = toggleTallBtn.closest<HTMLElement>("[data-media-card-id]");
          const triggerEl = cardEl?.querySelector<HTMLElement>(".media-trigger.is-tall");
          if (triggerEl) {
            triggerEl.setAttribute("data-expanded", nextExpanded ? "true" : "false");
          }
          toggleTallBtn.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
          toggleTallBtn.textContent = nextExpanded ? "Collapse" : "Expand full height";
          toggleTallBtn.focus({ preventScroll: true });
        }
        return;
      }

      const copyMediaBtn = target.closest<HTMLButtonElement>("[data-copy-media-path]");
      if (copyMediaBtn) {
        const rawPath = copyMediaBtn.dataset.copyMediaPath ?? "";
        if (rawPath) {
          void this.handleCopyButton(copyMediaBtn, rawPath, "Copy path");
        }
        return;
      }

      const mediaGroupBtn = target.closest<HTMLButtonElement>("[data-media-group-toggle]");
      if (mediaGroupBtn) {
        const groupId = mediaGroupBtn.dataset.mediaGroupToggle;
        if (groupId) {
          if (this.expandedMediaChipGroups.has(groupId)) {
            this.expandedMediaChipGroups.delete(groupId);
          } else {
            this.expandedMediaChipGroups.add(groupId);
          }
          this.renderSmsStream(false, true);
          const nextBtn = this.smsStreamItemsEl.querySelector<HTMLButtonElement>(
            `[data-media-group-toggle="${CSS.escape(groupId)}"]`
          );
          nextBtn?.focus({ preventScroll: true });
        }
        return;
      }

      const toggleBodyBtn = target.closest<HTMLButtonElement>("[data-toggle-body]");
      if (toggleBodyBtn) {
        const evId = toggleBodyBtn.dataset.toggleBody;
        if (evId) {
          const nextExpanded = !this.expandedMessageIds.has(evId);
          if (nextExpanded) {
            this.expandedMessageIds.add(evId);
            const msgItem = this.latestSmsMessages.find((m) => m.event.id === evId);
            if (
              msgItem?.event.bodyTruncated === true &&
              !this.fetchedBodiesByEventId.has(evId) &&
              !this.loadingBodyEventIds.has(evId)
            ) {
              void this.lazyFetchFullMessageBody(msgItem.event);
            }
          } else {
            this.expandedMessageIds.delete(evId);
          }
          this.renderSmsStream(false, true);
          const nextBtn = this.smsStreamItemsEl.querySelector<HTMLButtonElement>(
            `[data-toggle-body="${CSS.escape(evId)}"]`
          );
          nextBtn?.focus({ preventScroll: true });
        }
        return;
      }

      const metaNotesBtn = target.closest<HTMLButtonElement>("[data-toggle-meta-notes]");
      if (metaNotesBtn) {
        e.stopPropagation();
        const evId = metaNotesBtn.dataset.toggleMetaNotes;
        if (evId) {
          if (this.expandedMetaNoteEventIds.has(evId)) {
            this.expandedMetaNoteEventIds.delete(evId);
          } else {
            this.expandedMetaNoteEventIds.add(evId);
          }
          this.renderSmsStream(false, true);
          const nextBtn = this.smsStreamItemsEl.querySelector<HTMLButtonElement>(
            `[data-toggle-meta-notes="${CSS.escape(evId)}"]`
          );
          nextBtn?.focus({ preventScroll: true });
        }
        return;
      }

      const behindBtn = target.closest<HTMLButtonElement>("[data-open-behind]");
      if (behindBtn) {
        const evId = behindBtn.dataset.openBehind;
        if (evId) {
          const entry = this.latestSmsMessages.find((m) => m.event.id === evId);
          if (entry && entry.behindSteps.length > 0) {
            const allWithBehind = this.latestSmsMessages.filter(
              (m) => m.behindSteps.length > 0
            );
            this.cb.onOpenBehind?.(entry, allWithBehind, behindBtn);
          }
        }
        return;
      }

      const draftBtn = target.closest<HTMLButtonElement>("[data-draft-agent]");
      if (draftBtn && !draftBtn.hasAttribute("data-closing") && !draftBtn.disabled) {
        const agentId = draftBtn.dataset.draftAgent;
        if (agentId) {
          const draft = this.latestWorkingDrafts.find((d) => d.agentId === agentId);
          if (draft) {
            this.cb.onOpenDraftBehind?.(
              draft,
              this.latestWorkingDrafts,
              draftBtn,
              this.isAtTail ? undefined : this.getEffectiveDraftNowMs()
            );
          }
        }
        return;
      }

      const moreWorkingBtn = target.closest<HTMLButtonElement>("[data-toggle-more-working]");
      if (moreWorkingBtn) {
        this.coverDraftsExpanded = !this.coverDraftsExpanded;
        this.syncCoverDraftsExpandUi();
        moreWorkingBtn.focus({ preventScroll: true });
        return;
      }

      const codeCopyBtn = target.closest<HTMLButtonElement>("[data-code-copy]");
      if (codeCopyBtn) {
        const block = codeCopyBtn.closest(".reader-code-block");
        const codeEl = block?.querySelector("code");
        const codeText = codeEl?.textContent ?? "";
        if (codeText) {
          void this.handleCopyButton(codeCopyBtn, codeText, "Copy");
        }
        return;
      }

      const fileChip = target.closest<HTMLButtonElement>(".reader-file-chip");
      if (fileChip) {
        void this.handleFileChipClick(fileChip);
      }
    });
  }

  public setRuntimeScope(scope: { embedMode?: boolean; mcpAppMode?: boolean }): void {
    if (typeof scope.embedMode === "boolean") {
      this.embedMode = scope.embedMode;
    }
    if (typeof scope.mcpAppMode === "boolean") {
      this.mcpAppMode = scope.mcpAppMode;
    }
  }

  public setInspectedEventId(evId: string | null): void {
    if (this.inspectedEventId === evId) return;
    this.inspectedEventId = evId;
    if (evId !== null) this.inspectedDraftAgentId = null;
    this.syncInspectedHighlight();
  }

  public setInspectedDraftAgentId(agentId: string | null): void {
    if (this.inspectedDraftAgentId === agentId) return;
    this.inspectedDraftAgentId = agentId;
    if (agentId !== null) this.inspectedEventId = null;
    this.syncInspectedHighlight();
  }

  public getActiveWorkingDrafts(): WorkingDraftItem[] {
    return this.latestWorkingDrafts;
  }

  public getFrozenDraftNowMs(): number | undefined {
    return this.isAtTail ? undefined : this.getEffectiveDraftNowMs();
  }

  private syncInspectedHighlight(): void {
    this.smsStreamItemsEl
      .querySelectorAll<HTMLElement>(".bubble[data-sms-ev-id]")
      .forEach((bubble) => {
        const id = bubble.dataset.smsEvId ?? "";
        const isInsp = Boolean(this.inspectedEventId && id === this.inspectedEventId);
        bubble.classList.toggle("is-inspected", isInsp);
        const btn = bubble.querySelector<HTMLButtonElement>("[data-open-behind]");
        if (btn) {
          btn.setAttribute("aria-expanded", isInsp ? "true" : "false");
          const cta = btn.querySelector(".behind-cta");
          if (cta) cta.textContent = isInsp ? "Inspecting →" : "Trace →";
        }
      });

    this.smsDraftsEl
      .querySelectorAll<HTMLButtonElement>(".working-draft-card[data-draft-agent]:not([data-closing])")
      .forEach((card) => {
        const agentId = card.dataset.draftAgent ?? "";
        const isInsp = Boolean(
          this.inspectedDraftAgentId && agentId === this.inspectedDraftAgentId
        );
        card.classList.toggle("is-inspected", isInsp);
        card.setAttribute("aria-expanded", isInsp ? "true" : "false");
        const cta = card.querySelector(".draft-inspect-cta");
        if (cta) {
          cta.innerHTML = `${renderIcon(isInsp ? "chevron" : "chevronRight", { size: 12 })}<span>${isInsp ? "Inspecting live trace" : "Inspect recent actions"}</span>`;
        }
      });
  }

  private cacheFetchedBody(evId: string, body: string): void {
    if (this.fetchedBodiesByEventId.has(evId)) {
      this.fetchedBodiesByEventId.delete(evId);
    }
    this.fetchedBodiesByEventId.set(evId, body);
    this.fetchedBodiesVersion += 1;
    if (this.fetchedBodiesByEventId.size > ActivityFeed.MAX_CACHED_BODIES) {
      const oldestKey = this.fetchedBodiesByEventId.keys().next().value;
      if (oldestKey !== undefined) {
        this.fetchedBodiesByEventId.delete(oldestKey);
      }
    }
  }

  private async lazyFetchFullMessageBody(ev: NormalizedEvent): Promise<void> {
    const evId = ev.id;
    const ctx = this.cb.getSessionContext?.() ?? {};
    const sessionId = ev.sessionId || this.sessionId || ctx.sessionId || "";
    if (!evId || !sessionId) return;

    const reqSeq = this.sessionResetSeq;
    const reqSessionId = sessionId;
    this.loadingBodyEventIds.add(evId);
    try {
      const res = await fetchEventBody({
        sessionId,
        eventId: evId,
        ide: ev.ide || ctx.ide,
        project: ev.projectId || ctx.project,
        workspace: ev.workspacePath || ctx.workspace,
      });
      if (reqSeq !== this.sessionResetSeq) return;
      const activeSession = this.sessionId || this.cb.getSessionContext?.()?.sessionId || "";
      if (activeSession && reqSessionId !== activeSession) return;
      if (res.ok && typeof res.body === "string" && res.body.trim()) {
        this.cacheFetchedBody(evId, res.body.trim());
      }
    } catch {
      // Graceful fallback when body fetch is unavailable (e.g. offline/MCP App)
    } finally {
      this.loadingBodyEventIds.delete(evId);
      if (reqSeq === this.sessionResetSeq && this.filter === "messages") {
        this.renderSmsStream(false, true);
      }
    }
  }

  private async handleCopyButton(
    btn: HTMLButtonElement,
    text: string,
    defaultLabel: string
  ): Promise<void> {
    const ok = await copyTextSafe(text);
    btn.textContent = ok ? "Copied ✓" : "Copy failed";
    btn.classList.toggle("copied", ok);
    if (ok) btn.setAttribute("data-copied", "true");
    else btn.removeAttribute("data-copied");
    window.setTimeout(() => {
      if (document.contains(btn)) {
        btn.textContent = defaultLabel;
        btn.classList.remove("copied");
        btn.removeAttribute("data-copied");
      }
    }, 1500);
  }

  private async handleFileChipClick(chip: HTMLButtonElement): Promise<void> {
    const uri = chip.dataset.fileUri ?? "";
    if (!uri) return;
    const startLineRaw = chip.dataset.startLine;
    const endLineRaw = chip.dataset.endLine;
    const startLine = startLineRaw ? Number.parseInt(startLineRaw, 10) : undefined;
    const endLine = endLineRaw ? Number.parseInt(endLineRaw, 10) : undefined;
    const origHtml = chip.dataset.origHtml ?? chip.innerHTML;
    chip.dataset.origHtml = origHtml;

    if (this.embedMode && !this.mcpAppMode && window.parent !== window) {
      postToHostParent({
        type: "agentStudio.openFile",
        uri,
        ...(Number.isFinite(startLine) ? { startLine } : {}),
        ...(Number.isFinite(endLine) ? { endLine } : {}),
      });
      chip.classList.add("is-feedback");
      chip.textContent = "Opened beside ✓";
      window.setTimeout(() => {
        if (document.contains(chip)) {
          chip.classList.remove("is-feedback");
          chip.innerHTML = origHtml;
        }
      }, 1500);
      return;
    }

    const decoded = decodeFileUriToPath(uri);
    const ok = await copyTextSafe(decoded);
    chip.classList.toggle("is-feedback", ok);
    chip.textContent = ok ? "Copied path ✓" : "Copy failed";
    window.setTimeout(() => {
      if (document.contains(chip)) {
        chip.classList.remove("is-feedback");
        chip.innerHTML = origHtml;
      }
    }, 1500);
  }

  private syncFilterTabs(): void {
    this.container.querySelectorAll<HTMLButtonElement>("[data-feed-filter]").forEach((b) => {
      b.setAttribute("aria-selected", b.dataset.feedFilter === this.filter ? "true" : "false");
    });
  }

  public getFilter(): FeedFilter {
    return this.filter;
  }

  public openMessagesForAgent(agentId?: string, promptId?: string): void {
    this.filter = "messages";
    saveFilter("messages");
    this.agentFilter = null;
    this.activeThread = ALL_THREAD;
    this.selectedRunId = "all";
    if (agentId) {
      this.dockSelectedAgentId = agentId;
    }
    this.isNearBottom = true;
    this.unseenCount = 0;
    this.lastSmsCount = 0;
    this.smsPromptDockCollapsed = false;
    if (promptId) {
      const byPrompt = this.pendingPrompts.find((p) => p.id === promptId);
      if (byPrompt) this.activeSmsPromptId = byPrompt.id;
    } else if (agentId) {
      const byAgent = this.pendingPrompts.find((p) => p.agentId === agentId);
      if (byAgent) this.activeSmsPromptId = byAgent.id;
    }
    this.syncFilterTabs();
    this.cb.onThreadChange?.("all");
    this.cb.onFilterChange?.("messages");
    this.renderPending();
    this.renderList(true);
  }

  public openThread(
    selection: ThreadSelection,
    opts?: { forceOpen?: boolean; promptAgentId?: string }
  ): boolean {
    const requestedRun = selection.kind === "cluster" ? selection.runId || "all" : "all";
    // Re-clicking the exact active pill clears the filter cleanly
    if (
      !opts?.forceOpen &&
      this.filter === "messages" &&
      this.activeThread.key === selection.key &&
      this.selectedRunId === requestedRun
    ) {
      this.filter = "all";
      saveFilter("all");
      this.activeThread = ALL_THREAD;
      this.selectedRunId = "all";
      this.syncFilterTabs();
      this.cb.onThreadChange?.(null);
      this.cb.onFilterChange?.("all");
      this.renderPending();
      this.renderList();
      return false;
    }

    this.filter = "messages";
    saveFilter("messages");
    this.agentFilter = null;
    this.activeThread = selection;
    this.selectedRunId = requestedRun;
    this.isNearBottom = true;
    this.unseenCount = 0;
    this.lastSmsCount = 0;
    if (opts?.promptAgentId) {
      const byAgent = this.pendingPrompts.find((p) => p.agentId === opts.promptAgentId);
      if (byAgent) {
        this.activeSmsPromptId = byAgent.id;
        this.smsPromptDockCollapsed = false;
      }
    }
    this.syncFilterTabs();
    this.cb.onThreadChange?.(selection.key);
    this.cb.onFilterChange?.("messages");
    this.renderPending();
    this.renderList(true);
    return true;
  }

  public setAgentFilter(agentId: string | null): void {
    this.agentFilter = agentId;
    if (agentId !== null && this.filter === "messages") {
      this.filter = "all";
      saveFilter("all");
      this.activeThread = ALL_THREAD;
      this.selectedRunId = "all";
      this.syncFilterTabs();
      this.cb.onThreadChange?.(null);
      this.cb.onFilterChange?.("all");
      this.renderPending();
    }
    this.renderList();
  }

  public setSelectedEvent(eventId: string | null): void {
    this.selectedEventId = eventId;
    this.syncSelectedHighlight();
  }

  public getBehindInspectableMessages(): SmsMessageItem[] {
    return this.latestSmsMessages.filter((m) => m.behindSteps.length > 0);
  }

  public resetScroll(): void {
    this.sessionResetSeq += 1;
    this.lastListContextKey = "";
    this.lastSmsContextKey = "";
    this.lastSmsHtml = "";
    this.activeThread = ALL_THREAD;
    this.selectedRunId = "all";
    this.inspectedEventId = null;
    this.inspectedDraftAgentId = null;
    this.expandedBursts.clear();
    this.expandedBubbleTools.clear();
    this.expandedMessageIds.clear();
    this.expandedMetaNoteEventIds.clear();
    this.expandedMediaChipGroups.clear();
    this.expandedTallMediaIds.clear();
    this.mediaDimsByKey.clear();
    this.expandedMilestones.clear();
    this.execStepsUserToggled = false;
    this.execStepsCollapsed = false;
    this.dockSelectedAgentId = null;
    this.lastAnnouncedStepsState = null;
    this.latestStepsByAgent.clear();
    this.fetchedBodiesByEventId.clear();
    this.fetchedBodiesVersion += 1;
    this.loadingBodyEventIds.clear();
    this.memoLedgerKey = "";
    this.memoLedgerEvents = null;
    this.memoLedgerValue = null;
    this.latestSmsMessages = [];
    this.latestWorkingDrafts = [];
    this.prevDraftSnapshots.clear();
    this.prevRenderedMsgIds.clear();
    this.hasRenderedSmsContext = false;
    this.clearClosingDraftCards();
    this.morphedBubbleEventIds.clear();
    this.coverDraftsExpanded = false;
    this.syncDraftTickTimer();
    this.smsDraftsEl.hidden = true;
    this.smsDraftsEl.innerHTML = "";
    this.drawerScrollTops.clear();
    this.isNearBottom = true;
    this.unseenCount = 0;
    this.lastSmsCount = 0;
    this.feedListEl.scrollTop = 0;
    this.smsBodyEl.scrollTop = 0;
    this.cb.onThreadChange?.(this.filter === "messages" ? "all" : null);
  }

  private syncSelectedHighlight(): void {
    this.container
      .querySelectorAll<HTMLElement>(".ev-item[data-ev-id]")
      .forEach((item) => {
        const isSel = item.dataset.evId === this.selectedEventId;
        item.classList.toggle("selected", isSel);
        const rowBtn = item.querySelector<HTMLButtonElement>(".ev-row-btn");
        rowBtn?.setAttribute("aria-pressed", isSel ? "true" : "false");
      });
    this.smsBodyEl
      .querySelectorAll<HTMLButtonElement>(".tool-burst-row[data-tool-ev-id]")
      .forEach((row) => {
        const isSel = row.dataset.toolEvId === this.selectedEventId;
        row.classList.toggle("selected", isSel);
        row.setAttribute("aria-pressed", isSel ? "true" : "false");
      });
  }

  public dispose(): void {
    if (this.onPromptResizeMoveBound) {
      window.removeEventListener("pointermove", this.onPromptResizeMoveBound);
      this.onPromptResizeMoveBound = null;
    }
    if (this.onPromptResizeEndBound) {
      window.removeEventListener("pointerup", this.onPromptResizeEndBound);
      window.removeEventListener("pointercancel", this.onPromptResizeEndBound);
      this.onPromptResizeEndBound = null;
    }
    if (this.onPromptWindowResizeBound) {
      window.removeEventListener("resize", this.onPromptWindowResizeBound);
      this.onPromptWindowResizeBound = null;
    }
    this.smsPromptResizeObserver?.disconnect();
    this.smsPromptResizeObserver = null;
    if (this.draftTickIntervalId !== null) {
      window.clearInterval(this.draftTickIntervalId);
      this.draftTickIntervalId = null;
    }
    if (this.jumpFlashTimerId !== null) {
      window.clearTimeout(this.jumpFlashTimerId);
      this.jumpFlashTimerId = null;
    }
    if (this.dockSheetDialog) {
      if (this.dockSheetDialog.open) this.dockSheetDialog.close();
      this.dockSheetDialog.remove();
      this.dockSheetDialog = null;
    }
    for (const timerId of this.morphClearTimers) {
      window.clearTimeout(timerId);
    }
    this.morphClearTimers.clear();
    this.clearClosingDraftCards();
    for (const entry of this.inlineQuestionCards.values()) {
      entry.card.dispose();
    }
    this.inlineQuestionCards.clear();
  }

  public update(
    events: NormalizedEvent[],
    pendingPrompts: PendingHumanPrompt[] = [],
    labelMap?: Map<string, string>,
    agents?: AgentNodeSnapshot[],
    sessionUsage?: SessionUsageSummary,
    clusters?: TeamAgentCluster[],
    sessionId?: string,
    sessionCompleted?: boolean,
    isAtTail?: boolean
  ): void {
    this.events = events;
    this.pendingPrompts = pendingPrompts;
    if (labelMap) this.labelMap = labelMap;
    if (agents) this.agents = agents;
    if (clusters) this.clusters = clusters;
    if (sessionId !== undefined) {
      if (this.sessionId && sessionId !== this.sessionId) {
        this.sessionResetSeq += 1;
        this.fetchedBodiesByEventId.clear();
        this.fetchedBodiesVersion += 1;
        this.loadingBodyEventIds.clear();
        this.expandedMediaChipGroups.clear();
        this.expandedTallMediaIds.clear();
        this.mediaDimsByKey.clear();
        this.memoLedgerKey = "";
        this.memoLedgerEvents = null;
        this.memoLedgerValue = null;
      }
      this.sessionId = sessionId;
    }
    if (sessionCompleted !== undefined) {
      this.sessionCompleted = sessionCompleted;
    }
    if (isAtTail !== undefined) {
      this.isAtTail = isAtTail;
    }
    this.sessionUsage = sessionUsage;
    this.renderPending();
    this.renderList();
  }

  private getThreadAllowedAgentIds(thread: ThreadSelection): Set<string> | null {
    if (this.filter === "messages" && thread.kind !== "all") {
      if (thread.kind === "cluster") {
        if (this.selectedRunId !== "all") {
          return new Set([this.selectedRunId]);
        }
        return new Set(thread.agentIds);
      }
      if (thread.kind === "agent") {
        return new Set([thread.agentId]);
      }
      if (thread.kind === "pair") {
        const ids = new Set<string>();
        if (thread.a && thread.a !== "ext:human") ids.add(thread.a);
        if (thread.b && thread.b !== "ext:human") ids.add(thread.b);
        for (const id of thread.aIds ?? []) if (id !== "ext:human") ids.add(id);
        for (const id of thread.bIds ?? []) if (id !== "ext:human") ids.add(id);
        return ids.size > 0 ? ids : null;
      }
    }
    if (this.agentFilter) {
      return new Set([this.agentFilter]);
    }
    return null;
  }

  private isAgentInThread(agentId: string, thread: ThreadSelection): boolean {
    if (thread.kind === "all") return true;
    if (thread.kind === "cluster") {
      return this.selectedRunId !== "all"
        ? agentId === this.selectedRunId
        : thread.agentIds.includes(agentId);
    }
    if (thread.kind === "agent") {
      return agentId === thread.agentId;
    }
    if (thread.kind === "pair") {
      return (
        agentId === thread.a ||
        agentId === thread.b ||
        Boolean(thread.aIds?.includes(agentId)) ||
        Boolean(thread.bIds?.includes(agentId))
      );
    }
    return true;
  }

  private renderExecutionSteps(): void {
    const slot = this.container.querySelector<HTMLElement>("[data-exec-steps-pin]");
    if (!slot) return;
    this.latestStepsByAgent = extractExecutionStepsByAgent(this.events, this.agents);

    if (this.filter === "usage" || this.filter === "board" || this.filter === "errors") {
      if (!slot.hidden || this.lastExecStepsHtml !== "") {
        slot.hidden = true;
        slot.innerHTML = "";
        this.lastExecStepsHtml = "";
      }
      return;
    }

    const allowedIds = this.getThreadAllowedAgentIds(this.activeThread);
    const matchingStates: ExecutionStepsState[] = [];
    for (const st of this.latestStepsByAgent.values()) {
      if (st.steps.length === 0) continue;
      if (allowedIds && !allowedIds.has(st.agentId)) continue;
      matchingStates.push(st);
    }

    if (matchingStates.length === 0) {
      if (!slot.hidden || this.lastExecStepsHtml !== "") {
        slot.hidden = true;
        slot.innerHTML = "";
        this.lastExecStepsHtml = "";
      }
      return;
    }

    matchingStates.sort((a, b) => {
      const aActive = a.steps.some((s) => s.status === "in_progress") ? 1 : 0;
      const bActive = b.steps.some((s) => s.status === "in_progress") ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAtEpoch - a.updatedAtEpoch;
    });

    const selected =
      (this.dockSelectedAgentId
        ? matchingStates.find((s) => s.agentId === this.dockSelectedAgentId)
        : undefined) ?? matchingStates[0]!;
    this.dockSelectedAgentId = selected.agentId;

    const isNarrow =
      typeof window !== "undefined" &&
      (window.innerWidth < 640 || (this.container.clientWidth > 0 && this.container.clientWidth < 430));
    const isCover = typeof window !== "undefined" && window.innerWidth < 640;
    const allDone =
      selected.doneCount === selected.totalCount &&
      selected.totalCount > 0 &&
      selected.failedCount === 0;
    const hasInProgress = selected.steps.some((s) => s.status === "in_progress");

    const effectiveCollapsed = this.execStepsUserToggled
      ? this.execStepsCollapsed
      : isNarrow || (allDone && !hasInProgress);
    this.effectiveDockCollapsed = effectiveCollapsed;

    const agentTabs: AgentChecklistTab[] | undefined =
      matchingStates.length > 1
        ? matchingStates.map((st) => ({
            agentId: st.agentId,
            label: formatActorName(st.agentId, this.labelMap),
            doneCount: st.doneCount,
            totalCount: st.totalCount,
            failedCount: st.failedCount,
            hasInProgress: st.steps.some((s) => s.status === "in_progress"),
            selected: st.agentId === selected.agentId,
          }))
        : undefined;

    const lastEv = this.events[this.events.length - 1];
    const replayClock = lastEv ? fmtClock(lastEv.ts || lastEv.epoch) : "";
    const replayLabel =
      !this.isAtTail && replayClock
        ? `Replaying @ ${replayClock} · ${selected.doneCount}/${selected.totalCount}`
        : undefined;

    const nextHtml = renderExecutionStepsCardHtml(selected, {
      variant: "dock",
      collapsed: effectiveCollapsed,
      isLive: this.isAtTail && !this.sessionCompleted,
      replayLabel,
      enableJump: true,
      agentLabel: formatActorName(selected.agentId, this.labelMap),
      agentTabs,
      showExpandSheetBtn: isCover,
    });

    if (nextHtml !== this.lastExecStepsHtml) {
      const prevStep = this.lastAnnouncedStepsState;
      const announcement = formatStepTransitionAnnouncement(
        prevStep,
        selected,
        formatActorName(selected.agentId, this.labelMap)
      );
      slot.innerHTML = nextHtml;
      this.lastExecStepsHtml = nextHtml;

      if (!effectiveCollapsed && !this.execStepsUserToggled) {
        const activeRow = slot.querySelector<HTMLElement>('.exec-step-row[aria-current="step"]');
        activeRow?.scrollIntoView({ block: "nearest" });
      }
      if (announcement) {
        const announcer = this.container.querySelector<HTMLElement>("[data-exec-steps-announcer]");
        if (announcer) announcer.textContent = announcement;
      }
      this.lastAnnouncedStepsState = selected;
    }
    if (this.dockSheetDialog?.open) {
      this.openDockSheet(selected);
    }
    slot.hidden = false;
  }

  private openDockSheet(state: ExecutionStepsState): void {
    if (!this.dockSheetDialog) {
      const dlg = document.createElement("dialog");
      dlg.className = "checklist-sheet";
      dlg.setAttribute("closedby", "any");
      dlg.setAttribute("aria-labelledby", "dockChecklistSheetTitle");
      dlg.innerHTML = `
        <div class="sheet-handle-bar" aria-hidden="true"><span class="sheet-handle"></span></div>
        <div class="sheet-header">
          <h1 id="dockChecklistSheetTitle" data-sheet-title>Execution Steps</h1>
          <button type="button" class="sheet-close-btn" data-sheet-close>Close</button>
        </div>
        <div data-sheet-body></div>
      `;
      dlg.addEventListener("click", (e) => {
        const target = e.target as Element | null;
        if (target?.closest("[data-sheet-close]")) {
          dlg.close();
          return;
        }
        const jumpBtn = target?.closest<HTMLButtonElement>("[data-jump-step-ev]");
        if (jumpBtn?.dataset.jumpStepEv) {
          dlg.close();
          this.jumpToEvent(jumpBtn.dataset.jumpStepEv, jumpBtn.dataset.jumpStepAgent);
          return;
        }
        const openThreadBtn = target?.closest<HTMLButtonElement>("[data-open-thread]");
        if (openThreadBtn?.dataset.openThread) {
          dlg.close();
          this.openMessagesForAgent(openThreadBtn.dataset.openThread);
        }
      });
      if (!("closedBy" in HTMLDialogElement.prototype)) {
        let pressedOutside = false;
        const outside = (e: PointerEvent) => {
          const r = dlg.getBoundingClientRect();
          return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        };
        dlg.addEventListener("pointerdown", (e) => {
          pressedOutside = outside(e);
        });
        dlg.addEventListener("pointerup", (e) => {
          if (pressedOutside && outside(e)) dlg.close();
        });
      }
      dlg.addEventListener("close", () => {
        dlg.returnValue = "";
      });
      this.container.appendChild(dlg);
      this.dockSheetDialog = dlg;
    }

    const label = formatActorName(state.agentId, this.labelMap);
    const titleEl = this.dockSheetDialog.querySelector<HTMLElement>("[data-sheet-title]");
    const bodyEl = this.dockSheetDialog.querySelector<HTMLElement>("[data-sheet-body]");
    if (titleEl) {
      titleEl.innerHTML = `${escHtml(label)} <span class="exec-steps-count tabular-nums">${state.doneCount}/${state.totalCount}</span>`;
    }
    if (bodyEl) {
      bodyEl.innerHTML = renderExecutionStepsCardHtml(state, {
        variant: "sheet",
        isLive: this.isAtTail && !this.sessionCompleted,
        enableJump: true,
        includeHeader: false,
        agentLabel: label,
      });
    }
    if (!this.dockSheetDialog.open) {
      this.dockSheetDialog.showModal();
    }
  }

  public jumpToMessage(eventId: string, mediaId?: string): void {
    this.jumpToEvent(eventId, undefined, mediaId);
  }

  public jumpToEvent(eventId: string, agentId?: string, mediaId?: string): void {
    if (!eventId) return;
    if (this.filter !== "messages") {
      this.filter = "messages";
      saveFilter("messages");
      this.agentFilter = null;
      this.syncFilterTabs();
      this.cb.onFilterChange?.("messages");
    }

    const findTargetEl = () =>
      this.smsStreamItemsEl.querySelector<HTMLElement>(
        `[data-sms-ev-id="${CSS.escape(eventId)}"], [data-event-id="${CSS.escape(eventId)}"], [data-milestone-ev-id="${CSS.escape(eventId)}"]`
      );

    this.renderPending();
    this.renderList(false);

    let targetEl = findTargetEl();
    if (!targetEl && this.activeThread.kind !== "all") {
      // Event might belong to another thread; widen to All Session Messages cleanly
      this.activeThread = ALL_THREAD;
      this.selectedRunId = "all";
      this.cb.onThreadChange?.("all");
      this.renderList(false);
      targetEl = findTargetEl();
    }

    if (!targetEl) {
      // Check if eventId lives inside a bubble's BehindResponseDrawer steps
      const behindMatch = this.latestSmsMessages.find((m) =>
        m.behindSteps.some(
          (s) => s.event.id === eventId || (s.kind === "tool" && s.endEvent?.id === eventId)
        )
      );
      if (behindMatch) {
        targetEl = this.smsStreamItemsEl.querySelector<HTMLElement>(
          `[data-sms-ev-id="${CSS.escape(behindMatch.event.id)}"]`
        );
        const triggerBtn =
          targetEl?.querySelector<HTMLButtonElement>("[data-open-behind]") ?? targetEl;
        if (triggerBtn) {
          const allWithBehind = this.latestSmsMessages.filter((m) => m.behindSteps.length > 0);
          this.cb.onOpenBehind?.(behindMatch, allWithBehind, triggerBtn);
        }
      } else if (agentId) {
        const draftEl = this.smsDraftsEl.querySelector<HTMLElement>(
          `.working-draft-card[data-draft-agent="${CSS.escape(agentId)}"]`
        );
        if (draftEl) targetEl = draftEl;
      }
    }

    if (!targetEl) return;
    window.requestAnimationFrame(() => {
      if (!document.contains(targetEl!)) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      targetEl!.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
      });
      targetEl!.setAttribute("tabindex", "-1");
      targetEl!.focus({ preventScroll: true });
      targetEl!.classList.remove("is-jump-flash", "is-pulse");
      void targetEl!.offsetWidth;
      targetEl!.classList.add("is-jump-flash", "is-pulse");

      const pulseMediaEl = mediaId
        ? targetEl!.querySelector<HTMLElement>(
            `[data-media-id="${CSS.escape(mediaId)}"], [data-media-chip="${CSS.escape(mediaId)}"]`
          )
        : null;
      if (pulseMediaEl) {
        pulseMediaEl.classList.remove("is-pulse");
        void pulseMediaEl.offsetWidth;
        pulseMediaEl.classList.add("is-pulse");
      }

      if (this.jumpFlashTimerId !== null) {
        window.clearTimeout(this.jumpFlashTimerId);
      }
      this.jumpFlashTimerId = window.setTimeout(() => {
        this.jumpFlashTimerId = null;
        targetEl?.classList.remove("is-jump-flash", "is-pulse");
        pulseMediaEl?.classList.remove("is-pulse");
      }, 1600);
    });
  }

  private renderPending(): void {
    const bar = this.container.querySelector<HTMLElement>("[data-pending-bar]");
    if (!bar) return;
    if (this.filter === "messages" || this.pendingPrompts.length === 0) {
      if (!bar.hidden || this.lastPendingHtml !== "") {
        bar.hidden = true;
        bar.innerHTML = "";
        this.lastPendingHtml = "";
      }
      return;
    }
    const nextHtml = this.pendingPrompts
      .map((p) => {
        const actorName = formatActorName(p.agentId, this.labelMap, p.agentLabel);
        const isNativeApproval = p.kind === "approval" && p.blockingToolCall && !p.directReply;
        const canJumpChat =
          Boolean(this.cb.embedMode && this.cb.onFocusNativeChat) &&
          p.blockingToolCall &&
          !p.directReply;
        const badgeText =
          p.kind === "approval"
            ? p.likelyApproval
              ? "CHECK NATIVE CHAT"
              : "APPROVAL NEEDED"
            : "WAITING ON USER";
        return `
          <div class="pending-card ${p.kind === "approval" ? "approval" : ""} ${p.likelyApproval ? "likely-approval" : ""}">
            <div class="pending-head">
              <div class="pending-head-left">
                <span class="pending-badge">${renderIcon(p.kind === "approval" ? "alert" : "help", { size: 12 })} <span>${badgeText}</span></span>
                <span class="pending-agent">${escHtml(actorName)}</span>
              </div>
              <div class="pending-actions">
                ${
                  canJumpChat
                    ? `<button type="button" class="btn-primary btn-sm pending-focus-chat-btn" data-pending-focus-chat="${escHtml(p.id)}" aria-label="Jump to Native Chat for ${escHtml(actorName)}">Jump to Native Chat</button>`
                    : ""
                }
                <button type="button" class="${canJumpChat ? "btn-secondary" : "btn-primary"} btn-sm pending-messages-btn" data-pending-open-messages="${escHtml(p.agentId)}" data-pending-prompt-id="${escHtml(p.id)}">View in Messages</button>
              </div>
            </div>
            <div class="pending-q-text">${escHtml(cleanSummaryText(p.title))}</div>
            ${p.summary ? `<div class="pending-summary">${escHtml(cleanSummaryText(p.summary))}</div>` : ""}
            ${
              !canJumpChat && isNativeApproval
                ? `<div class="pending-native-hint">Pending in native IDE Chat — switch to your IDE chat panel to confirm or skip.</div>`
                : ""
            }
          </div>
        `;
      })
      .join("");
    if (bar.hidden || nextHtml !== this.lastPendingHtml) {
      bar.hidden = false;
      bar.innerHTML = nextHtml;
      this.lastPendingHtml = nextHtml;
    }
  }

  private async handleFocusNativeChatClick(btn: HTMLButtonElement): Promise<void> {
    if (!this.cb.onFocusNativeChat) return;
    const origText = btn.textContent || "Jump to Native Chat";
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.textContent = "Opening Chat…";
    try {
      const res = await this.cb.onFocusNativeChat(this.sessionId);
      if (document.contains(btn)) {
        btn.textContent = res.ok ? "Opened Chat ✓" : "Open Chat Manually";
        window.setTimeout(() => {
          if (document.contains(btn)) {
            btn.disabled = false;
            btn.removeAttribute("aria-busy");
            btn.textContent = origText;
          }
        }, 1800);
      }
    } catch {
      if (document.contains(btn)) {
        btn.disabled = false;
        btn.removeAttribute("aria-busy");
        btn.textContent = origText;
      }
    }
  }

  private matchesCategoryFilter(ev: NormalizedEvent): boolean {
    if (this.agentFilter) {
      const matches =
        ev.agentId === this.agentFilter || ev.targetAgentId === this.agentFilter;
      if (!matches) return false;
    }
    switch (this.filter) {
      case "messages":
        return (
          ev.kind === "message" ||
          ev.kind === "user_input" ||
          ev.kind === "subagent_spawn" ||
          ev.kind === "subagent_done" ||
          ev.kind === "assistant_turn_end"
        );
      case "board": {
        const cls = classifyEventReadable(ev);
        return ev.kind === "board_mutation" || cls.category === "board";
      }
      case "errors":
        return isErrorEvent(ev);
      default:
        return true;
    }
  }

  private buildDisplayRows(filteredRaw: NormalizedEvent[]): DisplayFeedRow[] {
    if (this.mode === "detailed") {
      return filteredRaw.map((ev) => {
        const cls = classifyEventReadable(ev);
        const protoTag = ev.toolName ? `${ev.kind} · ${ev.toolName}` : ev.kind;
        return {
          primaryEvent: ev,
          badge: cls.badge,
          cssClass: cls.cssClass,
          isLowSignal: cls.isLowSignal,
          summaryText: cleanActivitySummary(ev, cls.humanTitle, 200),
          protoTag,
        };
      });
    }

    const keyEvents = filteredRaw.filter(
      (ev) => !isRoutineToolEnd(ev) && !isPlaceholderThinking(ev)
    );

    const rows: DisplayFeedRow[] = [];
    let i = 0;
    while (i < keyEvents.length) {
      const ev = keyEvents[i]!;
      const cls = classifyEventReadable(ev);

      if (this.filter === "all" && cls.category === "read") {
        let j = i + 1;
        while (j < keyEvents.length) {
          const nextEv = keyEvents[j]!;
          const nextCls = classifyEventReadable(nextEv);
          if (nextEv.agentId === ev.agentId && nextCls.category === "read") {
            j += 1;
          } else {
            break;
          }
        }
        const burstLen = j - i;
        if (burstLen >= 2) {
          const burst = keyEvents.slice(i, j);
          const uniqueTargets: string[] = [];
          for (const b of burst) {
            const label = extractShortTargetLabel(b);
            if (label && !uniqueTargets.includes(label)) {
              uniqueTargets.push(label);
            }
          }
          const shown = uniqueTargets.slice(0, 3);
          const extra = Math.max(0, uniqueTargets.length - shown.length);
          const listStr =
            shown.length > 0
              ? `: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`
              : "";
          rows.push({
            primaryEvent: burst[burst.length - 1]!,
            badge: `Read ×${burstLen}`,
            cssClass: "tool",
            isLowSignal: true,
            summaryText: `Inspected ${burstLen} files${listStr}`,
          });
          i = j;
          continue;
        }
      }

      rows.push({
        primaryEvent: ev,
        badge: cls.badge,
        cssClass: cls.cssClass,
        isLowSignal: cls.isLowSignal,
        summaryText: cleanActivitySummary(ev, cls.humanTitle, 200),
      });
      i += 1;
    }

    return rows;
  }

  private getEffectiveDraftNowMs(): number {
    if (this.isAtTail) return Date.now();
    const lastEv = this.events[this.events.length - 1];
    if (lastEv) {
      const evMs =
        lastEv.epoch > 0
          ? lastEv.epoch > 1e12
            ? lastEv.epoch
            : lastEv.epoch * 1000
          : Date.parse(lastEv.ts);
      if (Number.isFinite(evMs) && evMs > 0) return evMs;
    }
    let maxAgentMs = 0;
    for (const a of this.agents) {
      const ep = a.lastEpoch || a.thinkingEpoch || 0;
      const ms = ep > 0 ? (ep > 1e12 ? ep : ep * 1000) : 0;
      if (ms > maxAgentMs) maxAgentMs = ms;
    }
    return maxAgentMs > 0 ? maxAgentMs : Date.now();
  }

  private syncJumpLatestBtn(nowMs = this.getEffectiveDraftNowMs()): void {
    if (this.isNearBottom) {
      this.jumpLatestBtn.hidden = true;
      this.unseenCount = 0;
      return;
    }
    this.jumpLatestBtn.hidden = false;
    const activeCount = this.latestWorkingDrafts.length;
    if (activeCount === 1) {
      const d = this.latestWorkingDrafts[0]!;
      const elapsedSec = Math.max(0, Math.floor((nowMs - d.startedEpochMs) / 1000));
      const { visualState } = resolveWorkingDraftVisualState(
        d.status,
        d.lastEventEpochMs,
        nowMs
      );
      const tone =
        d.status === "BLOCKED"
          ? "blocked"
          : d.status === "WAITING"
            ? "waiting"
            : visualState === "thinking"
              ? "thinking"
              : "working";
      const verb =
        d.status === "BLOCKED"
          ? "blocked"
          : d.status === "WAITING"
            ? "waiting"
            : visualState === "still-thinking"
              ? "still thinking"
              : d.status === "THINKING"
                ? "thinking"
                : "working";
      const suffix = this.unseenCount > 0 ? ` · ${this.unseenCount} new` : "";
      this.jumpLatestBtn.dataset.pillTone = tone;
      this.jumpLatestBtn.innerHTML = `<span class="jump-status-dot" aria-hidden="true"></span><span class="tabular-nums">${escHtml(d.agentLabel)} ${escHtml(verb)} ${escHtml(formatDraftClock(elapsedSec))}${escHtml(suffix)} ↓</span>`;
      return;
    }
    if (activeCount >= 2) {
      const hasBlocked = this.latestWorkingDrafts.some((d) => d.status === "BLOCKED");
      const suffix = this.unseenCount > 0 ? ` · ${this.unseenCount} new` : "";
      this.jumpLatestBtn.dataset.pillTone = hasBlocked ? "blocked" : "working";
      this.jumpLatestBtn.innerHTML = `<span class="jump-status-dot" aria-hidden="true"></span><span class="tabular-nums">${activeCount} agents working${escHtml(suffix)} ↓</span>`;
      return;
    }

    delete this.jumpLatestBtn.dataset.pillTone;
    this.jumpLatestBtn.textContent =
      this.unseenCount > 0
        ? `↓ Jump to latest (${this.unseenCount} new)`
        : "↓ Jump to latest";
  }

  private renderToolRowsHtml(events: NormalizedEvent[]): string {
    return events
      .map((ev) => {
        const cls = classifyEventReadable(ev);
        const isSel = ev.id === this.selectedEventId;
        const text = cleanActivitySummary(ev, cls.humanTitle, 180);
        return `
          <button
            type="button"
            class="tool-burst-row ${cls.cssClass} ${isSel ? "selected" : ""}"
            data-tool-ev-id="${escHtml(ev.id)}"
            aria-pressed="${isSel ? "true" : "false"}"
          >
            <span class="tool-burst-row-time">${escHtml(fmtClock(ev.ts || ev.epoch))}</span>
            <span class="pill ${cls.cssClass}">${escHtml(cls.badge)}</span>
            <span class="tool-burst-row-text">${escHtml(text)}</span>
            <span class="ev-chevron" aria-hidden="true">›</span>
          </button>
        `;
      })
      .join("");
  }

  private getEffectiveMediaContext(): FeedSessionContext {
    const ctx = this.cb.getSessionContext?.() ?? {};
    return {
      sessionId: this.sessionId || ctx.sessionId || undefined,
      ide: ctx.ide,
      project: ctx.project,
      workspace: ctx.workspace || this.events[0]?.workspacePath,
    };
  }

  private getMediaLedger(): MediaLedger {
    const ctx = this.getEffectiveMediaContext();
    const workspacePath = ctx.workspace;
    const lastEv = this.events[this.events.length - 1];
    const key = `${ctx.sessionId ?? ""}|${workspacePath ?? ""}|${this.events.length}|${lastEv?.id ?? ""}|${lastEv?.epoch ?? 0}|${this.fetchedBodiesVersion}|${this.agents.length}|${this.labelMap.size}`;
    if (
      this.memoLedgerValue &&
      this.events === this.memoLedgerEvents &&
      key === this.memoLedgerKey
    ) {
      return this.memoLedgerValue;
    }

    const messageAttachmentsByEventId = new Map<string, ReadonlyArray<MessageAttachmentLike>>();
    for (const ev of this.events) {
      if (ev.kind !== "user_input" && ev.kind !== "message") continue;
      const cachedBody = this.fetchedBodiesByEventId.get(ev.id);
      const rawText =
        cachedBody ||
        (typeof ev.payload?.body === "string" ? ev.payload.body : "") ||
        (typeof ev.payload?.text === "string" ? ev.payload.text : "") ||
        (typeof ev.payload?.message === "string" ? ev.payload.message : "") ||
        (typeof ev.payload?.Message === "string" ? ev.payload.Message : "") ||
        (typeof ev.payload?.prompt === "string" ? ev.payload.prompt : "") ||
        ev.summary ||
        "";
      if (Boolean(ev.payload?.messageMeta) || rawText.includes("<attachment")) {
        const resolved = resolveMessageDisplay(rawText, ev.payload?.messageMeta);
        const atts = resolved.meta?.attachments;
        if (atts && atts.length > 0) {
          messageAttachmentsByEventId.set(ev.id, atts);
        }
      }
    }

    const ledger = deriveMediaLedger(this.events, {
      workspacePath,
      labelMap: this.labelMap,
      agents: this.agents,
      messageAttachmentsByEventId:
        messageAttachmentsByEventId.size > 0 ? messageAttachmentsByEventId : undefined,
    });
    this.memoLedgerKey = key;
    this.memoLedgerEvents = this.events;
    this.memoLedgerValue = ledger;
    return ledger;
  }

  private renderMediaFallbackHtml(
    label: string,
    rawPath: string,
    reason: string,
    mediaId?: string,
    isTile = false,
    includeCopy = true
  ): string {
    return `
      <div class="media-fallback${isTile ? " is-tile" : ""}"${mediaId ? ` data-media-id="${escHtml(mediaId)}"` : ""}>
        <div class="fallback-icon" aria-hidden="true">${renderIcon("alert", { size: 18 })}</div>
        <div class="fallback-body">
          <span class="fallback-title" title="${escHtml(rawPath)}">${escHtml(label || rawPath)}</span>
          <span class="fallback-desc">${escHtml(reason)}</span>
        </div>
        ${includeCopy && rawPath ? `<button type="button" class="mini-btn" data-copy-media-path="${escHtml(rawPath)}">Copy path</button>` : ""}
      </div>
    `;
  }

  private renderMediaLineageBarHtml(
    cards: ReadonlyArray<MediaAssetEntry>,
    bubbleEventId: string,
    isBatch = false
  ): string {
    const examLinks: Array<{ link: MediaLineageLink; mediaId: string }> = [];
    const seenExamEventIds = new Set<string>();
    const updateLinks: Array<{ link: MediaLineageLink; mediaId: string }> = [];
    const derivativeLinks: Array<{ link: MediaLineageLink; mediaId: string }> = [];

    for (const card of cards) {
      for (const link of card.examinedBy) {
        if (!seenExamEventIds.has(link.eventId)) {
          seenExamEventIds.add(link.eventId);
          examLinks.push({ link, mediaId: card.mediaId });
        }
      }
      for (const rev of card.revisions) {
        if (rev.eventId !== bubbleEventId) {
          updateLinks.push({ link: rev, mediaId: card.mediaId });
        }
      }
      for (const der of card.derivatives) {
        derivativeLinks.push({ link: der, mediaId: card.mediaId });
      }
    }

    if (examLinks.length > 0 || updateLinks.length > 0 || derivativeLinks.length > 0) {
      const sections: string[] = [];
      if (examLinks.length > 0 || updateLinks.length > 0) {
        const chipsHtml = [
          ...examLinks.slice(0, 6).map(
            ({ link, mediaId }) =>
              `<button type="button" class="lineage-jump" data-jump-msg="${escHtml(link.eventId)}" data-jump-media="${escHtml(mediaId)}" title="Jump to examination by ${escHtml(link.agentLabel)}">${escHtml(link.agentLabel)} ↓</button>`
          ),
          ...updateLinks.slice(0, 4).map(
            ({ link, mediaId }) =>
              `<button type="button" class="lineage-jump is-update" data-jump-msg="${escHtml(link.eventId)}" data-jump-media="${escHtml(mediaId)}" title="Jump to rev ${link.rev ?? 2}">Updated rev ${link.rev ?? 2} ↓</button>`
          ),
        ];
        if (examLinks.length > 6) {
          chipsHtml.push(`<span class="media-spec">+${examLinks.length - 6} more</span>`);
        }
        sections.push(`
          <div class="lineage-group">
            <span class="lineage-label">${isBatch ? "Examined by (grouped, 0 dup):" : "Examined by (no dup):"}</span>
            <div class="lineage-chips">${chipsHtml.join("")}</div>
          </div>
        `);
      }

      if (derivativeLinks.length > 0) {
        sections.push(`
          <div class="lineage-group">
            <span class="lineage-label">Derivatives:</span>
            <div class="lineage-chips">
              ${derivativeLinks
                .slice(0, 4)
                .map(
                  ({ link, mediaId }) =>
                    `<button type="button" class="lineage-jump" data-jump-msg="${escHtml(link.eventId)}" data-jump-media="${escHtml(mediaId)}">${escHtml(link.agentLabel)} ↓</button>`
                )
                .join("")}
            </div>
          </div>
        `);
      }

      return `<div class="lineage-bar">${sections.join("")}</div>`;
    }

    const firstCard = cards[0];
    if (!firstCard || isBatch) return "";
    return `
      <div class="lineage-bar">
        <span class="lineage-label">Status:</span>
        <span class="media-spec">${firstCard.revision > 1 ? `Updated · rev ${firstCard.revision}` : "Created in this turn"}</span>
      </div>
    `;
  }

  private renderBubbleMediaCardsHtml(
    cards: ReadonlyArray<MediaAssetEntry>,
    bubbleEventId: string,
    ledger: MediaLedger
  ): string {
    const batch = groupBubbleMediaCards(cards, 3);
    if (batch.mode === "empty") return "";

    const ctx = this.getEffectiveMediaContext();
    const sessionId = ctx.sessionId ?? "";

    if (batch.mode === "single") {
      const card = batch.visibleCards[0]!;
      if (card.status === "pending") {
        return `
          <div class="media-skeleton" role="status" aria-live="polite" data-media-id="${escHtml(card.mediaId)}">
            <div class="skeleton-stage">
              ${renderIcon("mockups", { size: 22 })}
              <span class="skeleton-label">Generating ${escHtml(card.label)}…</span>
              <span class="skeleton-sub">${escHtml(card.toolName || "image")} · preview pending</span>
            </div>
          </div>
        `;
      }
      if (card.status === "error") {
        return this.renderMediaFallbackHtml(
          card.label,
          card.rawPath,
          "Image generation or read failed",
          card.mediaId
        );
      }

      const mediaKey = `${card.mediaId}:${card.versionTag}`;
      const cached = sessionId
        ? getCachedSessionMediaResult({
            sessionId,
            mediaId: card.mediaId,
            versionTag: card.versionTag,
          })
        : null;
      if (cached && !cached.ok) {
        return this.renderMediaFallbackHtml(
          card.label,
          card.rawPath,
          describeSessionMediaError(cached.code, cached.error),
          card.mediaId
        );
      }

      const dims = this.mediaDimsByKey.get(mediaKey);
      const isTall = dims ? isTallImageDimensions(dims.w, dims.h) : false;
      const isTallExpanded = this.expandedTallMediaIds.has(card.mediaId);
      const extTag = formatImageExtTag(card.rawPath, card.mimeType);
      const dimsLabel = dims
        ? `${dims.w}×${dims.h}${extTag ? ` · ${extTag}` : ""}`
        : extTag;

      const verb = isMediaEditTool(card.toolName) ? "Edited" : "Created";
      const provLabel =
        card.revision > 1
          ? `${verb} · rev ${card.revision}`
          : card.toolName
            ? `${verb} · ${card.toolName}`
            : verb;
      const derivedAsset = card.derivedFromMediaId
        ? ledger.assetsById.get(card.derivedFromMediaId)
        : undefined;

      return `
        <article class="media-card" data-media-card-id="${escHtml(card.mediaId)}" data-media-id="${escHtml(card.mediaId)}" data-media-key="${escHtml(mediaKey)}">
          <button
            type="button"
            class="media-trigger${isTall ? " is-tall" : ""}"
            ${isTall ? `data-expanded="${isTallExpanded ? "true" : "false"}"` : ""}
            data-open-lightbox="${escHtml(card.mediaId)}"
            data-bubble-ev-id="${escHtml(bubbleEventId)}"
            aria-label="Inspect ${escHtml(card.label)} in Lightbox"
          >
            <span class="media-hover-badge" aria-hidden="true">↗ Expand</span>
            <div
              class="artwork-clamp"
              data-media-stage="${escHtml(card.mediaId)}"
              data-media-key="${escHtml(mediaKey)}"
              data-media-label="${escHtml(card.label)}"
              data-media-path="${escHtml(card.rawPath)}"
              data-media-version="${escHtml(card.versionTag)}"
              data-media-mode="card"
            >
              <div class="media-loading-stage">
                <span class="skeleton-label">Loading ${escHtml(card.label)}…</span>
                <span class="skeleton-sub">16:9 preview</span>
              </div>
            </div>
            ${isTall ? `<div class="tall-fade" aria-hidden="true"><span class="tall-pill">Tall image · clamped</span></div>` : ""}
          </button>
          <div class="media-meta">
            <div class="media-meta-left">
              <span class="prov-tag${card.derivedFromMediaId ? " is-derived" : ""}">${escHtml(provLabel)}</span>
              <span class="media-filename" title="${escHtml(card.rawPath)}">${escHtml(card.label)}</span>
              ${dimsLabel ? `<span class="media-spec" data-media-dims="${escHtml(card.mediaId)}">${escHtml(dimsLabel)}</span>` : `<span class="media-spec" data-media-dims="${escHtml(card.mediaId)}" hidden></span>`}
              ${
                card.derivedFromMediaId && derivedAsset?.ownerEventId
                  ? `<button type="button" class="derived-link" data-jump-msg="${escHtml(derivedAsset.ownerEventId)}" data-jump-media="${escHtml(derivedAsset.mediaId)}" title="Jump to source ${escHtml(card.derivedFromLabel || "")}">From ${escHtml(card.derivedFromLabel || "source")} ↑</button>`
                  : ""
              }
            </div>
            <div class="media-meta-actions">
              ${
                isTall
                  ? `<button type="button" class="mini-btn" data-toggle-tall="${escHtml(card.mediaId)}" aria-expanded="${isTallExpanded ? "true" : "false"}">${isTallExpanded ? "Collapse" : "Expand full height"}</button>`
                  : ""
              }
              <button type="button" class="mini-btn" data-open-lightbox="${escHtml(card.mediaId)}" data-bubble-ev-id="${escHtml(bubbleEventId)}">↗ Lightbox</button>
            </div>
          </div>
          ${this.renderMediaLineageBarHtml([card], bubbleEventId, false)}
        </article>
      `;
    }

    const totalCount = batch.allCards.length;
    const tilesHtml = batch.visibleCards
      .map((card, idx) => {
        const isLastOverflow =
          idx === batch.visibleCards.length - 1 && batch.overflowCount > 0;
        if (card.status === "pending") {
          return `
            <article class="gallery-tile" data-media-id="${escHtml(card.mediaId)}">
              <div class="media-skeleton is-tile" role="status" aria-live="polite">
                <div class="skeleton-stage">
                  <span class="skeleton-label">${escHtml(card.label)}…</span>
                  <span class="skeleton-sub">Generating</span>
                </div>
              </div>
              <div class="gallery-tile-cap">
                <span class="media-filename">${escHtml(card.label)}</span>
                <span class="media-spec">${idx + 1}/${totalCount}</span>
              </div>
            </article>
          `;
        }
        const renderTileFallback = (reason: string): string => {
          const fallbackHtml = this.renderMediaFallbackHtml(
            card.label,
            card.rawPath,
            reason,
            card.mediaId,
            true,
            false
          );
          const stageHtml = isLastOverflow
            ? `<button
                type="button"
                class="media-trigger"
                data-open-lightbox="${escHtml(card.mediaId)}"
                data-bubble-ev-id="${escHtml(bubbleEventId)}"
                aria-label="Inspect ${escHtml(card.label)} and ${batch.overflowCount} more"
              >
                ${fallbackHtml}
                <span class="gallery-overflow-scrim">+${batch.overflowCount}<span>View all ${totalCount}</span></span>
              </button>`
            : fallbackHtml;
          return `
            <article class="gallery-tile" data-media-id="${escHtml(card.mediaId)}">
              ${stageHtml}
              <div class="gallery-tile-cap">
                <span class="media-filename" title="${escHtml(card.rawPath)}">${escHtml(card.label)}</span>
                <span class="media-spec">${idx + 1}/${totalCount}${isLastOverflow ? ` · +${batch.overflowCount}` : ""}</span>
                ${card.rawPath ? `<button type="button" class="mini-btn gallery-tile-copy" data-copy-media-path="${escHtml(card.rawPath)}">Copy path</button>` : ""}
              </div>
            </article>
          `;
        };
        if (card.status === "error") {
          return renderTileFallback("Preview unavailable");
        }

        const mediaKey = `${card.mediaId}:${card.versionTag}`;
        const cached = sessionId
          ? getCachedSessionMediaResult({
              sessionId,
              mediaId: card.mediaId,
              versionTag: card.versionTag,
            })
          : null;
        if (cached && !cached.ok) {
          return renderTileFallback(describeSessionMediaError(cached.code, cached.error));
        }

        return `
          <article class="gallery-tile" data-media-card-id="${escHtml(card.mediaId)}" data-media-id="${escHtml(card.mediaId)}" data-media-key="${escHtml(mediaKey)}">
            <button
              type="button"
              class="media-trigger"
              data-open-lightbox="${escHtml(card.mediaId)}"
              data-bubble-ev-id="${escHtml(bubbleEventId)}"
              aria-label="Inspect ${escHtml(card.label)}${isLastOverflow ? ` and ${batch.overflowCount} more` : ""}"
            >
              <div
                class="artwork-clamp"
                data-media-stage="${escHtml(card.mediaId)}"
                data-media-key="${escHtml(mediaKey)}"
                data-media-label="${escHtml(card.label)}"
                data-media-path="${escHtml(card.rawPath)}"
                data-media-version="${escHtml(card.versionTag)}"
                data-media-mode="tile"
              >
                <div class="media-loading-stage">
                  <span class="skeleton-label">Loading…</span>
                </div>
              </div>
              ${isLastOverflow ? `<span class="gallery-overflow-scrim">+${batch.overflowCount}<span>View all ${totalCount}</span></span>` : ""}
            </button>
            <div class="gallery-tile-cap">
              <span class="media-filename" title="${escHtml(card.rawPath)}">${escHtml(card.label)}</span>
              <span class="media-spec">${idx + 1}/${totalCount}${isLastOverflow ? ` · +${batch.overflowCount}` : ""}${card.revision > 1 ? ` · rev ${card.revision}` : ""}</span>
            </div>
          </article>
        `;
      })
      .join("");

    return `
      <div class="media-gallery" role="group" aria-label="Created images (${totalCount})">${tilesHtml}</div>
      ${this.renderMediaLineageBarHtml(batch.allCards, bubbleEventId, true)}
    `;
  }

  private renderSingleBubbleMediaChipHtml(
    chip: BubbleMediaChip,
    bubbleEventId: string
  ): string {
    if (chip.kind === "preexisting") {
      return `
        <div class="dedup-ref is-preexisting" data-media-chip="${escHtml(chip.mediaId)}">
          <span class="dedup-ref-icon" aria-hidden="true">${renderIcon("copy", { size: 13 })}</span>
          <span>Examined</span>
          <span class="dedup-ref-name" title="${escHtml(chip.rawPath)}">${escHtml(chip.label)}</span>
          <span class="dedup-ref-note">· Pre-existing</span>
          <button type="button" class="dedup-inspect-btn" data-open-lightbox="${escHtml(chip.mediaId)}" data-bubble-ev-id="${escHtml(bubbleEventId)}">Preview ↗</button>
        </div>
      `;
    }

    const verb = chip.kind === "updated" ? "Updated" : "Examined";
    const note = chip.kind === "updated" ? `· rev ${chip.rev ?? 2}` : "· Shown above";
    return `
      <div class="dedup-ref${chip.kind === "updated" ? " is-updated" : ""}" data-media-chip="${escHtml(chip.mediaId)}">
        <span class="dedup-ref-icon" aria-hidden="true">${renderIcon("mockups", { size: 13 })}</span>
        <span>${verb}</span>
        <span class="dedup-ref-name" title="${escHtml(chip.rawPath)}">${escHtml(chip.label)}</span>
        <span class="dedup-ref-note">${escHtml(note)}</span>
        ${
          chip.targetEventId
            ? `<button type="button" class="dedup-jump-btn" data-jump-msg="${escHtml(chip.targetEventId)}" data-jump-media="${escHtml(chip.mediaId)}">↑ Jump</button>`
            : ""
        }
        <button type="button" class="dedup-inspect-btn" data-open-lightbox="${escHtml(chip.mediaId)}" data-bubble-ev-id="${escHtml(bubbleEventId)}" aria-label="Preview ${escHtml(chip.label)} in Lightbox">↗</button>
      </div>
    `;
  }

  private renderBubbleMediaChipsHtml(
    chips: ReadonlyArray<BubbleMediaChip>,
    bubbleEventId: string
  ): string {
    if (chips.length === 0) return "";
    const grouped = groupBubbleMediaChips(chips, 3);
    const parts: string[] = [];

    if (grouped.inlineChips.length > 0) {
      parts.push(
        `<div class="dedup-chip-row">${grouped.inlineChips
          .map((c) => this.renderSingleBubbleMediaChipHtml(c, bubbleEventId))
          .join("")}</div>`
      );
    }

    if (grouped.groupedExaminedChips.length > 0) {
      const isOpen = this.expandedMediaChipGroups.has(bubbleEventId);
      const listId = `dedup-group-${bubbleEventId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      parts.push(`
        <div class="dedup-group-wrap">
          <button
            type="button"
            class="dedup-group-toggle"
            aria-expanded="${isOpen ? "true" : "false"}"
            aria-controls="${escHtml(listId)}"
            data-media-group-toggle="${escHtml(bubbleEventId)}"
          >
            <span>Examined ${grouped.groupedExaminedChips.length} images · Shown above (0 duplicates)</span>
            <span>${isOpen ? "Hide refs ▴" : "Show refs ▸"}</span>
          </button>
          <div class="dedup-group-list" id="${escHtml(listId)}" ${isOpen ? "" : "hidden"}>
            ${grouped.groupedExaminedChips
              .map((c) => this.renderSingleBubbleMediaChipHtml(c, bubbleEventId))
              .join("")}
          </div>
        </div>
      `);
    }

    return parts.join("");
  }

  private renderToolBurstMediaBadgesHtml(mediaRefs?: MediaEventRefItem[]): string {
    if (!mediaRefs || mediaRefs.length === 0) return "";
    return mediaRefs
      .map((item) => {
        if (item.kind === "created" || item.kind === "pending") {
          return `<span class="tool-badge is-created">${escHtml(item.label)}${
            item.targetEventId
              ? ` <button type="button" class="tool-badge-link" data-jump-msg="${escHtml(item.targetEventId)}" data-jump-media="${escHtml(item.mediaId)}">Shown in bubble ↑</button>`
              : ""
          }</span>`;
        }
        if (item.kind === "preexisting") {
          return `<span class="tool-badge is-deduped">${escHtml(item.label)} · pre-existing (chip only)</span>`;
        }
        const tag = item.kind === "updated" ? `rev ${item.rev ?? 2}` : "deduped";
        return `<span class="tool-badge is-deduped">${escHtml(item.label)} · ${tag}${
          item.targetEventId
            ? ` <button type="button" class="tool-badge-link" data-jump-msg="${escHtml(item.targetEventId)}" data-jump-media="${escHtml(item.mediaId)}">Msg ↑</button>`
            : ""
        }</span>`;
      })
      .join("");
  }

  private syncTallCardDomState(
    stageEl: HTMLElement,
    mediaId: string,
    mediaKey: string,
    w: number,
    h: number,
    mode: string
  ): void {
    const cardEl = stageEl.closest<HTMLElement>("[data-media-card-id]");
    if (!cardEl) return;
    const dimsEl = cardEl.querySelector<HTMLElement>(
      `[data-media-dims="${CSS.escape(mediaId)}"]`
    );
    const rawPath = stageEl.dataset.mediaPath ?? "";
    const ext = formatImageExtTag(rawPath);
    if (dimsEl && w > 0 && h > 0) {
      dimsEl.hidden = false;
      dimsEl.textContent = `${w}×${h}${ext ? ` · ${ext}` : ""}`;
    }

    if (mode !== "card" || !isTallImageDimensions(w, h)) return;
    const triggerEl = stageEl.closest<HTMLElement>(".media-trigger");
    if (!triggerEl) return;
    const isExpanded = this.expandedTallMediaIds.has(mediaId);
    triggerEl.classList.add("is-tall");
    triggerEl.setAttribute("data-expanded", isExpanded ? "true" : "false");
    if (!triggerEl.querySelector(".tall-fade")) {
      const fade = document.createElement("div");
      fade.className = "tall-fade";
      fade.setAttribute("aria-hidden", "true");
      const pill = document.createElement("span");
      pill.className = "tall-pill";
      pill.textContent = "Tall image · clamped";
      fade.appendChild(pill);
      triggerEl.appendChild(fade);
    }

    const actionsEl = cardEl.querySelector<HTMLElement>(".media-meta-actions");
    if (actionsEl && !actionsEl.querySelector(`[data-toggle-tall="${CSS.escape(mediaId)}"]`)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mini-btn";
      btn.setAttribute("data-toggle-tall", mediaId);
      btn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
      btn.textContent = isExpanded ? "Collapse" : "Expand full height";
      actionsEl.prepend(btn);
    }
    this.mediaDimsByKey.set(mediaKey, { w, h });
  }

  private mountMediaStageFallback(
    stageEl: HTMLElement,
    label: string,
    rawPath: string,
    reason: string,
    mediaId: string,
    mode: string
  ): void {
    const wrap = document.createElement("div");
    wrap.className = mode === "tile" ? "media-fallback is-tile" : "media-fallback";
    if (mediaId) wrap.setAttribute("data-media-id", mediaId);

    const icon = document.createElement("div");
    icon.className = "fallback-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = renderIcon("alert", { size: 18 });

    const body = document.createElement("div");
    body.className = "fallback-body";
    const title = document.createElement("span");
    title.className = "fallback-title";
    title.title = rawPath;
    title.textContent = label || rawPath;
    const desc = document.createElement("span");
    desc.className = "fallback-desc";
    desc.textContent = reason;
    body.append(title, desc);
    wrap.append(icon, body);

    if (mode === "tile") {
      const tile = stageEl.closest<HTMLElement>(".gallery-tile");
      if (tile) {
        const trigger = stageEl.closest<HTMLElement>(".media-trigger");
        const hasOverflowScrim = Boolean(trigger?.querySelector(".gallery-overflow-scrim"));
        if (hasOverflowScrim) {
          stageEl.replaceWith(wrap);
        } else if (trigger) {
          trigger.replaceWith(wrap);
        } else {
          stageEl.replaceWith(wrap);
        }
        const cap = tile.querySelector<HTMLElement>(".gallery-tile-cap");
        if (rawPath && cap && !cap.querySelector("[data-copy-media-path]")) {
          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "mini-btn gallery-tile-copy";
          copyBtn.setAttribute("data-copy-media-path", rawPath);
          copyBtn.textContent = "Copy path";
          cap.append(copyBtn);
        }
        return;
      }
    } else {
      if (rawPath) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "mini-btn";
        copyBtn.setAttribute("data-copy-media-path", rawPath);
        copyBtn.textContent = "Copy path";
        wrap.append(copyBtn);
      }
      const card = stageEl.closest<HTMLElement>(".media-card");
      if (card) {
        const trigger = card.querySelector(".media-trigger");
        if (trigger) {
          trigger.replaceWith(wrap);
          return;
        }
      }
    }
    if (rawPath && !wrap.querySelector("[data-copy-media-path]")) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "mini-btn";
      copyBtn.setAttribute("data-copy-media-path", rawPath);
      copyBtn.textContent = "Copy path";
      wrap.append(copyBtn);
    }
    stageEl.replaceChildren(wrap);
  }

  private mountMediaStageImage(
    stageEl: HTMLElement,
    mediaId: string,
    mediaKey: string,
    label: string,
    rawPath: string,
    url: string,
    mode: string
  ): void {
    if (!isSafeMediaRenderUrl(url)) {
      this.mountMediaStageFallback(
        stageEl,
        label,
        rawPath,
        "Unsupported or invalid image",
        mediaId,
        mode
      );
      return;
    }

    const img = document.createElement("img");
    img.className = "artwork media-img";
    img.alt = label;
    img.loading = "lazy";
    img.decoding = "async";
    img.setAttribute("data-media-img", mediaId);
    img.setAttribute("data-media-key", mediaKey);
    img.src = url;

    img.addEventListener("load", () => {
      if (!img.isConnected) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        this.mediaDimsByKey.set(mediaKey, {
          w: img.naturalWidth,
          h: img.naturalHeight,
        });
        this.syncTallCardDomState(
          stageEl,
          mediaId,
          mediaKey,
          img.naturalWidth,
          img.naturalHeight,
          mode
        );
      }
    });

    img.addEventListener("error", () => {
      if (!img.isConnected) return;
      img.removeAttribute("src");
      const activeSessionId = this.getEffectiveMediaContext().sessionId?.trim();
      const versionTag = stageEl.dataset.mediaVersion ?? "";
      if (activeSessionId && mediaId) {
        invalidateSessionMediaEntry({
          sessionId: activeSessionId,
          mediaId,
          versionTag,
          code: "MEDIA_INVALID_TYPE",
        });
      }
      this.mountMediaStageFallback(
        stageEl,
        label,
        rawPath,
        "Unsupported or invalid image",
        mediaId,
        mode
      );
    });

    stageEl.replaceChildren(img);
  }

  private hydrateVisibleMediaStages(
    preservedImgs?: Map<string, HTMLImageElement[]>
  ): void {
    const stages = this.smsStreamItemsEl.querySelectorAll<HTMLElement>(
      "[data-media-stage][data-media-key]"
    );
    if (stages.length === 0) return;

    const ctx = this.getEffectiveMediaContext();
    const sessionId = ctx.sessionId ?? "";
    const reqSeq = this.sessionResetSeq;
    const pendingKeys = new Map<
      string,
      { mediaId: string; versionTag: string; label: string; rawPath: string; mode: string }
    >();

    stages.forEach((stageEl) => {
      const mediaId = stageEl.dataset.mediaStage ?? "";
      const mediaKey = stageEl.dataset.mediaKey ?? "";
      const label = stageEl.dataset.mediaLabel ?? "image";
      const rawPath = stageEl.dataset.mediaPath ?? "";
      const versionTag = stageEl.dataset.mediaVersion ?? "";
      const mode = stageEl.dataset.mediaMode ?? "card";
      if (!mediaId || !mediaKey) return;

      const existingLive = stageEl.querySelector<HTMLImageElement>(
        `img.media-img[data-media-key="${CSS.escape(mediaKey)}"]`
      );
      if (existingLive) return;

      const preservedList = preservedImgs?.get(mediaKey);
      const preserved = preservedList?.shift();
      const cachedUrl = sessionId
        ? getCachedSessionMediaUrl({ sessionId, mediaId, versionTag })
        : null;
      if (preserved && cachedUrl && preserved.getAttribute("src") === cachedUrl) {
        preserved.alt = label;
        stageEl.replaceChildren(preserved);
        const dims =
          this.mediaDimsByKey.get(mediaKey) ??
          (preserved.naturalWidth > 0 && preserved.naturalHeight > 0
            ? { w: preserved.naturalWidth, h: preserved.naturalHeight }
            : undefined);
        if (dims) {
          this.syncTallCardDomState(stageEl, mediaId, mediaKey, dims.w, dims.h, mode);
        }
        return;
      }

      if (!sessionId) {
        this.mountMediaStageFallback(
          stageEl,
          label,
          rawPath,
          "No active session",
          mediaId,
          mode
        );
        return;
      }

      const cached = getCachedSessionMediaResult({
        sessionId,
        mediaId,
        versionTag,
      });
      if (cached) {
        if (cached.ok && cached.url) {
          this.mountMediaStageImage(
            stageEl,
            mediaId,
            mediaKey,
            label,
            rawPath,
            cached.url,
            mode
          );
        } else {
          this.mountMediaStageFallback(
            stageEl,
            label,
            rawPath,
            describeSessionMediaError(cached.code, cached.error),
            mediaId,
            mode
          );
        }
        return;
      }

      if (!pendingKeys.has(mediaKey)) {
        pendingKeys.set(mediaKey, { mediaId, versionTag, label, rawPath, mode });
      }
    });

    if (!sessionId || pendingKeys.size === 0) return;

    for (const [mediaKey, info] of pendingKeys.entries()) {
      void fetchSessionMediaBlobUrl({
        sessionId,
        mediaId: info.mediaId,
        versionTag: info.versionTag,
        ide: ctx.ide,
        project: ctx.project,
        workspace: ctx.workspace,
      }).then((res) => {
        if (reqSeq !== this.sessionResetSeq || this.filter !== "messages") return;
        const activeSession = this.getEffectiveMediaContext().sessionId ?? "";
        if (activeSession && activeSession !== sessionId) return;

        const targetStages = this.smsStreamItemsEl.querySelectorAll<HTMLElement>(
          `[data-media-stage][data-media-key="${CSS.escape(mediaKey)}"]`
        );
        targetStages.forEach((stageEl) => {
          if (!stageEl.isConnected) return;
          const mode = stageEl.dataset.mediaMode ?? info.mode;
          const label = stageEl.dataset.mediaLabel ?? info.label;
          const rawPath = stageEl.dataset.mediaPath ?? info.rawPath;
          if (res.ok && res.url) {
            this.mountMediaStageImage(
              stageEl,
              info.mediaId,
              mediaKey,
              label,
              rawPath,
              res.url,
              mode
            );
          } else {
            this.mountMediaStageFallback(
              stageEl,
              label,
              rawPath,
              describeSessionMediaError(res.code, res.error),
              info.mediaId,
              mode
            );
          }
        });
      });
    }
  }

  private renderSmsStreamEntryHtml(
    entry: SmsStreamEntry,
    showRouteBadge: boolean,
    ledger: MediaLedger
  ): string {
    if (entry.kind === "tool_burst") {
      const openGroups = entry.categories.filter((g) =>
        this.expandedBursts.has(`${entry.groupKey}|${g.extId}`)
      );
      const isAnyOpen = openGroups.length > 0;
      const drawerKey = `burst:${entry.groupKey}`;
      const burstMediaBadgesHtml = this.renderToolBurstMediaBadgesHtml(entry.mediaRefs);
      return `
        <div class="tool-burst-strip ${entry.dir} ${isAnyOpen ? "is-expanded" : ""} ${entry.hasError ? "has-error" : ""}" data-burst-key="${escHtml(entry.groupKey)}" style="--bubble-accent:${escHtml(entry.accentColor)}">
          <div class="tool-strip-header">
            <div class="tool-strip-meta">
              <span class="tool-strip-dot" aria-hidden="true"></span>
              <span class="tool-strip-agent">${escHtml(entry.agentLabel)}</span>
              <span class="tool-strip-time">${escHtml(entry.timeRange)}</span>
              ${entry.hasError ? `<span class="tool-strip-err" title="Contains tool errors">Error</span>` : ""}
            </div>
            <div class="bubble-tools tool-strip-chips">
              ${burstMediaBadgesHtml}
              ${entry.categories
                .map((g) => {
                  const chipKey = `${entry.groupKey}|${g.extId}`;
                  const isChipOpen = this.expandedBursts.has(chipKey);
                  const catHasErr = g.events.some(isErrorEvent);
                  return `<button type="button" class="tool-badge tool-badge-btn ${catHasErr ? "has-error" : ""} ${isChipOpen ? "is-expanded" : ""}" data-burst-chip-toggle="${escHtml(chipKey)}" aria-expanded="${isChipOpen ? "true" : "false"}">${escHtml(g.label)} · ${g.count} ${renderIcon(isChipOpen ? "chevron" : "chevronRight", { size: 11 })}</button>`;
                })
                .join("")}
            </div>
          </div>
          ${
            openGroups.length > 0
              ? `<div class="bubble-tool-drawer tool-strip-drawer" data-drawer-key="${escHtml(drawerKey)}">
                  ${openGroups
                    .map(
                      (g) => `
                        <div class="bubble-tool-drawer-section">
                          <div class="bubble-tool-drawer-head">${escHtml(g.label)} (${g.count})</div>
                          ${this.renderToolRowsHtml(g.events)}
                        </div>
                      `
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>
      `;
    }

    const m = entry;
    const isInspected = Boolean(this.inspectedEventId && m.event.id === this.inspectedEventId);
    const cachedBody = this.fetchedBodiesByEventId.get(m.event.id);
    const resolvedDisplay = cachedBody
      ? resolveMessageDisplay(cachedBody, m.messageMeta)
      : { text: m.fullMarkdownText, meta: m.messageMeta, parsedFromRaw: false };
    const displayMd =
      cachedBody && resolvedDisplay.text.trim().length > 0
        ? resolvedDisplay.text
        : m.fullMarkdownText;
    const displayMeta = resolvedDisplay.meta ?? m.messageMeta;
    const rawInlineText =
      (typeof m.event.payload?.body === "string" && m.event.payload.body) ||
      (typeof m.event.payload?.text === "string" && m.event.payload.text) ||
      (typeof m.event.payload?.message === "string" && m.event.payload.message) ||
      (typeof m.event.payload?.Message === "string" && m.event.payload.Message) ||
      (typeof m.event.payload?.prompt === "string" && m.event.payload.prompt) ||
      "";
    const lineCount = displayMd.split(/\r?\n/).length;
    const isShortText = lineCount <= 6 && displayMd.length <= 360;
    const resolvedFromRawShort =
      isShortText &&
      (Boolean(cachedBody) ||
        (Boolean(rawInlineText) && hasClosedUserRequestTag(rawInlineText)));
    const isLong =
      lineCount > 6 ||
      displayMd.length > 360 ||
      (m.event.bodyTruncated === true && !resolvedFromRawShort);
    const isExpanded = this.expandedMessageIds.has(m.event.id);
    const isClamped = isLong && !isExpanded;
    const isFetchingBody = this.loadingBodyEventIds.has(m.event.id);
    const renderedMd = renderMarkdown(displayMd, { enableFileLinks: true });
    const isNotesOpen = this.expandedMetaNoteEventIds.has(m.event.id);
    const workspacePath = this.getEffectiveMediaContext().workspace;
    const suppressedImagePaths = getBubbleMediaSuppressedPaths(m.mediaPlan, workspacePath);
    const metaStripHtml = renderBubbleMetaHtml(
      m.event.id,
      displayMd,
      displayMeta,
      isNotesOpen,
      suppressedImagePaths,
      workspacePath
    );
    const mediaCardsHtml = m.mediaPlan?.cards.length
      ? this.renderBubbleMediaCardsHtml(m.mediaPlan.cards, m.event.id, ledger)
      : "";
    const mediaChipsHtml = m.mediaPlan?.chips.length
      ? this.renderBubbleMediaChipsHtml(m.mediaPlan.chips, m.event.id)
      : "";

    const replyQuoteHtml = m.replyToEntryId
      ? `<button
          type="button"
          class="reply-quote-ref"
          data-jump-msg="${escHtml(m.replyToEntryId)}"
          title="Jump to question bubble"
        >
          <strong>↳ Re: ${escHtml(m.replyToActorLabel || "Agent")}:</strong>
          <span class="reply-quote-text">&ldquo;${escHtml(m.replyToQuote || "")}&rdquo;</span>
        </button>`
      : "";

    const optionItems = (m.questions ?? []).flatMap((q) => q.options ?? []);
    const optionsHtml =
      optionItems.length > 0
        ? `<div class="question-options-list" aria-label="Question options">
            ${optionItems
              .map((opt) => {
                const chosen = isOptionChosenByAnswer(opt.label, m.chosenAnswerText);
                  return `<div class="q-option-pill ${chosen ? "is-chosen" : ""}">
                  <span class="q-check" aria-hidden="true">${chosen ? renderIcon("check", { size: 11 }) : ""}</span>
                  <span>${escHtml(opt.label)}</span>
                  ${chosen ? `<span class="q-chosen-tag">Selected by user</span>` : ""}
                </div>`;
              })
              .join("")}
          </div>`
        : "";

    const behindSummaryText = formatBehindSummaryChip(m);
    const behindBarHtml =
      m.behindSteps.length > 0
        ? `<button
            type="button"
            class="behind-bar"
            data-open-behind="${escHtml(m.event.id)}"
            aria-expanded="${isInspected ? "true" : "false"}"
          >
            <span class="behind-summary">
              <span class="behind-spark" aria-hidden="true">${renderIcon("info", { size: 12 })}</span>
              <span>Behind this response</span>
              ${behindSummaryText ? `<span class="behind-meta-chip">· ${escHtml(behindSummaryText)}</span>` : ""}
            </span>
            <span class="behind-cta">${isInspected ? "Inspecting →" : "Trace →"}</span>
          </button>`
        : "";

    const openGroups =
      this.showRawTools && m.behindSteps.length === 0
        ? m.toolGroups.filter((g) =>
            this.expandedBubbleTools.has(`${m.event.id}|${g.extId}`)
          )
        : [];
    const drawerKey = `msg:${m.event.id}`;

    const isMorphed = this.morphedBubbleEventIds.has(m.event.id);
    return `
      <article
        class="bubble ${m.dir}${m.isHumanAnswer ? " is-human" : ""}${isInspected ? " is-inspected" : ""}${isMorphed ? " is-just-morphed" : ""}"
        data-sms-ev-id="${escHtml(m.event.id)}"
        data-event-id="${escHtml(m.event.id)}"
        style="--bubble-accent:${escHtml(m.accentColor)}"
      >
        ${showRouteBadge ? `<span class="bubble-route">${escHtml(m.routeLabel)}</span>` : ""}
        <div class="bubble-head">
          <span class="bubble-sender">${escHtml(m.fromLabel)} <span class="bubble-role">${escHtml(m.roleBadge)}</span></span>
          <span class="bubble-head-right">
            ${
              this.cb.onScrubToEvent
                ? `<button type="button" class="scrub-to-btn is-bubble" data-scrub-ev="${escHtml(m.event.id)}" aria-label="Scrub timeline to this message" title="Scrub timeline to here">${renderIcon("pin", { size: 11 })}<span>Scrub</span></button>`
                : ""
            }
            <span>${escHtml(m.timeLabel)}</span>
          </span>
        </div>
        ${replyQuoteHtml}
        <div class="bubble-body-container">
          <div class="bubble-text reader-md ${isClamped ? "is-clamped" : ""}">${renderedMd.html}</div>
          ${
            isLong
              ? `<button
                  type="button"
                  class="show-more-btn"
                  data-toggle-body="${escHtml(m.event.id)}"
                  aria-expanded="${isExpanded ? "true" : "false"}"
                >${isFetchingBody ? "Loading full message…" : isExpanded ? `<span>Show less</span>${renderIcon("chevronUp", { size: 12 })}` : `<span>Show more</span>${renderIcon("chevron", { size: 12 })}`}</button>`
              : ""
          }
        </div>
        ${mediaCardsHtml}
        ${mediaChipsHtml}
        ${metaStripHtml}
        ${optionsHtml}
        ${behindBarHtml}
        ${
          this.showRawTools && m.behindSteps.length === 0 && m.toolGroups.length > 0
            ? `<div class="bubble-foot">
                <div class="bubble-tools">${m.toolGroups
                  .map((g) => {
                    const chipKey = `${m.event.id}|${g.extId}`;
                    const isChipOpen = this.expandedBubbleTools.has(chipKey);
                    const catHasErr = g.events.some(isErrorEvent);
                    return `<button type="button" class="tool-badge tool-badge-btn ${catHasErr ? "has-error" : ""} ${isChipOpen ? "is-expanded" : ""}" data-bubble-tools-toggle="${escHtml(chipKey)}" aria-expanded="${isChipOpen ? "true" : "false"}">${escHtml(g.label)} · ${g.count} ${renderIcon(isChipOpen ? "chevron" : "chevronRight", { size: 11 })}</button>`;
                  })
                  .join("")}</div>
              </div>`
            : ""
        }
        ${
          openGroups.length > 0
            ? `<div class="bubble-tool-drawer" data-drawer-key="${escHtml(drawerKey)}">
                ${openGroups
                  .map(
                    (g) => `
                      <div class="bubble-tool-drawer-section">
                        <div class="bubble-tool-drawer-head">${escHtml(g.label)} (${g.count})</div>
                        ${this.renderToolRowsHtml(g.events)}
                      </div>
                    `
                  )
                  .join("")}
              </div>`
            : ""
        }
      </article>
    `;
  }

  private renderSmsStream(forceScrollBottom = false, preserveScroll = false): void {
    const countEl = this.container.querySelector<HTMLElement>("[data-feed-count]");
    const modeToggle = this.container.querySelector<HTMLElement>(".feed-mode-toggle");
    if (modeToggle) modeToggle.hidden = true;

    this.feedListEl.hidden = true;
    if (this.lastListHtml !== "") {
      this.feedListEl.innerHTML = "";
      this.lastListHtml = "";
      this.lastListContextKey = "";
    }
    this.smsPillBarEl.hidden = false;
    this.smsBodyWrapEl.hidden = false;

    // Refresh cluster runs if live snapshot updated
    let thread = this.activeThread;
    if (thread.kind === "cluster") {
      const targetClusterId = thread.clusterId;
      const baseClusterId = targetClusterId.replace(/::(?:active|done)$/, "");
      const latestCluster =
        this.clusters.find((c) => c.id === targetClusterId) ??
        this.clusters.find((c) => c.id === baseClusterId);
      if (latestCluster) {
        thread = {
          ...thread,
          clusterId: latestCluster.id,
          key: latestCluster.threadKey,
          agentIds: latestCluster.agentIds,
          runs: latestCluster.runs,
          runId: this.selectedRunId !== "all" ? this.selectedRunId : undefined,
        };
        this.activeThread = thread;
      }
    }

    const effectiveThread: ThreadSelection =
      thread.kind === "cluster"
        ? { ...thread, runId: this.selectedRunId !== "all" ? this.selectedRunId : undefined }
        : thread;

    const hasSpecificPill = effectiveThread.kind !== "all";
    const routeEl = this.smsPillBarEl.querySelector("[data-active-pill-route]");
    const hintEl = this.smsPillBarEl.querySelector("[data-active-pill-hint]");
    const clearBtn = this.smsPillBarEl.querySelector<HTMLButtonElement>("[data-clear-pill]");
    if (routeEl) routeEl.textContent = effectiveThread.route;
    if (clearBtn) clearBtn.hidden = !hasSpecificPill;

    // Sticky Run-Filter bar for multi-run Team Agent clusters
    if (thread.kind === "cluster" && (thread.runs?.length ?? 0) > 1) {
      const runs = thread.runs!;
      this.runFilterBarEl.hidden = false;
      const pills = [
        `<button type="button" class="run-pill" data-run-filter="all" aria-pressed="${this.selectedRunId === "all"}">All (${runs.length})</button>`,
        ...runs.slice(0, 8).map((r, i) => {
          const shortLabel = r.displayId.includes("#")
            ? `#${r.displayId.split("#")[1]}`
            : `Run #${i + 1}`;
          return `<button type="button" class="run-pill" data-run-filter="${escHtml(r.id)}" aria-pressed="${this.selectedRunId === r.id}">${escHtml(shortLabel)} · ${escHtml(r.state)}</button>`;
        }),
        ...(runs.length > 8
          ? [`<span class="role-meta">+${runs.length - 8} older</span>`]
          : []),
      ];
      this.runFilterBarEl.innerHTML =
        `<span class="run-filter-label">Runs</span>` + pills.join("");
    } else {
      this.runFilterBarEl.hidden = true;
      this.runFilterBarEl.innerHTML = "";
    }

    this.renderExecutionSteps();

    const mediaLedger = this.getMediaLedger();
    if (
      mediaLedger.createdCount > 0 ||
      mediaLedger.examinedCount > 0 ||
      mediaLedger.preexistingCount > 0
    ) {
      const summaryParts: string[] = [];
      if (mediaLedger.createdCount > 0) summaryParts.push(`${mediaLedger.createdCount} inline`);
      if (mediaLedger.duplicatesPrevented > 0) {
        summaryParts.push(`${mediaLedger.duplicatesPrevented} deduped`);
      } else if (mediaLedger.examinedCount > 0) {
        summaryParts.push(`${mediaLedger.examinedCount} examined`);
      }
      if (mediaLedger.preexistingCount > 0) summaryParts.push(`${mediaLedger.preexistingCount} ref`);
      this.smsMediaSummaryEl.textContent = summaryParts.join(" · ");
      this.smsMediaSummaryEl.hidden = false;
    } else {
      this.smsMediaSummaryEl.hidden = true;
      this.smsMediaSummaryEl.textContent = "";
    }

    const streamResult = extractSmsStreamWithMeta(
      {
        events: this.events,
        agents: this.agents,
        thread: effectiveThread,
        labelMap: this.labelMap,
        clusters: this.clusters,
        mediaLedger,
      },
      { showRawTools: this.showRawTools }
    );
    const streamEntries = streamResult.entries;
    this.latestSmsMessages = streamEntries.filter(
      (e): e is SmsMessageItem => e.kind === "message"
    );

    const allMilestones = extractChecklistMilestones(this.events);
    const scopedMilestones = allMilestones.filter((m) =>
      this.isAgentInThread(m.agentId, effectiveThread)
    );
    const eventIdxMap = new Map<string, number>();
    for (let idx = 0; idx < this.events.length; idx++) {
      eventIdxMap.set(this.events[idx]!.id, idx);
    }
    const lastMilestoneId = scopedMilestones[scopedMilestones.length - 1]?.eventId;

    type ChronologicalStreamItem =
      | { kind: "entry"; order: number; entry: SmsStreamEntry }
      | { kind: "milestone"; order: number; milestone: ChecklistMilestone };

    const chronologicalItems: ChronologicalStreamItem[] = [
      ...streamEntries.map((entry) => {
        const refId =
          entry.kind === "message" ? entry.event.id : entry.events[0]?.id ?? "";
        return {
          kind: "entry" as const,
          order: eventIdxMap.get(refId) ?? Number.MAX_SAFE_INTEGER,
          entry,
        };
      }),
      ...scopedMilestones.map((milestone) => ({
        kind: "milestone" as const,
        order: eventIdxMap.get(milestone.eventId) ?? Number.MAX_SAFE_INTEGER,
        milestone,
      })),
    ];
    chronologicalItems.sort((a, b) => a.order - b.order);

    const nowMs = this.getEffectiveDraftNowMs();
    const nextDrafts = extractWorkingDrafts({
      agents: this.agents,
      events: this.events,
      thread: effectiveThread,
      labelMap: this.labelMap,
      clusters: this.clusters,
      nowMs,
      pendingStepsByAgent: streamResult.pendingStepsByAgent,
      priorCommAgents: streamResult.priorCommAgents,
      mediaLedger,
    });

    const contextKey = `${effectiveThread.key}|${this.selectedRunId}|${this.showRawTools ? "raw" : "clean"}`;
    const sameContext = contextKey === this.lastSmsContextKey;
    const silentFinishedIds: string[] = [];

    if (!sameContext) {
      this.prevDraftSnapshots.clear();
      this.prevRenderedMsgIds.clear();
      this.hasRenderedSmsContext = false;
      this.clearClosingDraftCards();
      this.morphedBubbleEventIds.clear();
      this.coverDraftsExpanded = false;
    } else if (this.hasRenderedSmsContext) {
      const diff = diffWorkingDraftTransitions({
        prevDraftAgentIds: this.prevDraftSnapshots.keys(),
        nextDrafts,
        agents: this.agents,
        prevMessageIds: this.prevRenderedMsgIds,
        nextMessages: this.latestSmsMessages,
      });

      for (const morphedAid of diff.morphedAgentIds) {
        const closingCard = this.closingDraftCards.get(morphedAid);
        if (closingCard) {
          closingCard.remove();
          this.closingDraftCards.delete(morphedAid);
        }
        const arrivedMsg = [...this.latestSmsMessages]
          .reverse()
          .find(
            (m) =>
              !this.prevRenderedMsgIds.has(m.event.id) &&
              (m.event.agentId === morphedAid ||
                (m.event.kind !== "subagent_spawn" && m.runId === morphedAid))
          );
        if (arrivedMsg) {
          const evId = arrivedMsg.event.id;
          this.morphedBubbleEventIds.add(evId);
          const timerId = window.setTimeout(() => {
            this.morphClearTimers.delete(timerId);
            this.morphedBubbleEventIds.delete(evId);
            this.smsStreamItemsEl
              .querySelector(`.bubble[data-sms-ev-id="${CSS.escape(evId)}"]`)
              ?.classList.remove("is-just-morphed");
          }, 700);
          this.morphClearTimers.add(timerId);
        }
      }

      for (const silentAid of diff.silentFinishedAgentIds) {
        if (!this.closingDraftCards.has(silentAid)) {
          silentFinishedIds.push(silentAid);
        }
      }
    }

    this.latestWorkingDrafts = nextDrafts;

    const msgCount = this.latestSmsMessages.length;
    const draftCount = nextDrafts.length;
    const burstCount = streamEntries.filter((e) => e.kind === "tool_burst").length;
    const hiddenSuffix =
      !this.showRawTools && streamResult.hiddenToolCount > 0
        ? ` (${streamResult.hiddenToolCount})`
        : "";
    this.rawToolsToggleBtn.setAttribute("aria-pressed", this.showRawTools ? "true" : "false");
    this.rawToolsToggleBtn.textContent = this.showRawTools
      ? "Raw tool steps: Shown"
      : `Raw tool steps: Hidden${hiddenSuffix}`;
    this.rawToolsToggleBtn.title = this.showRawTools
      ? "Hide raw background tool strips from Messages stream"
      : `${streamResult.hiddenToolCount} background tool events folded behind responses — click to show raw steps`;

    const burstSuffix =
      burstCount > 0 ? ` · ${burstCount} tool ${burstCount === 1 ? "burst" : "bursts"}` : "";
    const draftSuffix = draftCount > 0 ? ` · ${draftCount} working` : "";

    if (hintEl) {
      hintEl.textContent = this.showRawTools
        ? `${msgCount} ${msgCount === 1 ? "msg" : "msgs"}${burstSuffix}${draftSuffix} · raw audit`
        : hasSpecificPill
          ? `${msgCount} ${msgCount === 1 ? "msg" : "msgs"} in thread${draftSuffix} · trace behind responses`
          : `${msgCount} total msgs${draftSuffix} · conversation only`;
    }
    if (countEl) {
      countEl.textContent = `${msgCount} ${msgCount === 1 ? "msg" : "msgs"}${draftSuffix}${burstCount > 0 ? ` · ${burstCount} ${burstCount === 1 ? "burst" : "bursts"}` : ""}`;
      countEl.title = this.showRawTools
        ? `Showing ${msgCount} SMS messages and ${burstCount} grouped tool bursts`
        : `Showing ${msgCount} SMS messages (${streamResult.hiddenToolCount} raw tool steps folded behind responses)`;
    }

    const dividerLabel =
      effectiveThread.kind === "all"
        ? "All Session Messages · Chronological Stream"
        : `${effectiveThread.route} · Conversation Thread`;

    const emptyNotice =
      !this.showRawTools && streamResult.hiddenToolCount > 0
        ? `No conversation messages for this selection (${streamResult.hiddenToolCount} background tool steps hidden — toggle "Raw tool steps" above to inspect).`
        : "No messages recorded for this selection yet.";

    const html = `
      <div class="sms-day-divider">${escHtml(dividerLabel)}</div>
      ${
        chronologicalItems.length === 0 && draftCount === 0
          ? `<div class="sms-day-divider">${escHtml(emptyNotice)}</div>`
          : chronologicalItems
              .map((item) => {
                if (item.kind === "milestone") {
                  const m = item.milestone;
                  const isOpen =
                    this.expandedMilestones.has(m.eventId) ||
                    (this.effectiveDockCollapsed &&
                      m.eventId === lastMilestoneId &&
                      !this.expandedMilestones.has(`closed:${m.eventId}`));
                  return renderChecklistMilestoneHtml(m, {
                    agentLabel: formatActorName(m.agentId, this.labelMap),
                    timeLabel: fmtClock(m.ts || m.epoch),
                    open: isOpen,
                    enableJump: true,
                  });
                }
                return this.renderSmsStreamEntryHtml(
                  item.entry,
                  effectiveThread.kind === "all",
                  mediaLedger
                );
              })
              .join("")
      }
    `;

    const streamDirty = !sameContext || html !== this.lastSmsHtml;
    const prevScrollTop = sameContext ? this.smsBodyEl.scrollTop : 0;
    const prevWasNearBottom = sameContext ? this.isNearBottom : true;

    if (streamDirty) {
      if (sameContext) {
        this.smsStreamItemsEl
          .querySelectorAll<HTMLElement>(".bubble-tool-drawer[data-drawer-key]")
          .forEach((drawer) => {
            const key = drawer.dataset.drawerKey;
            if (key) {
              this.drawerScrollTops.set(key, drawer.scrollTop);
            }
          });
      } else {
        this.drawerScrollTops.clear();
      }

      if (sameContext && !prevWasNearBottom && msgCount > this.lastSmsCount) {
        this.unseenCount += msgCount - this.lastSmsCount;
      } else if (!sameContext || forceScrollBottom || prevWasNearBottom) {
        this.unseenCount = 0;
      }

      const preservedImgs = new Map<string, HTMLImageElement[]>();
      if (sameContext) {
        this.smsStreamItemsEl
          .querySelectorAll<HTMLImageElement>("img.media-img[data-media-key]")
          .forEach((imgEl) => {
            const key = imgEl.dataset.mediaKey;
            if (!key) return;
            let list = preservedImgs.get(key);
            if (!list) {
              list = [];
              preservedImgs.set(key, list);
            }
            list.push(imgEl);
          });
      }

      this.smsStreamItemsEl.innerHTML = html;
      this.lastSmsHtml = html;
      this.lastSmsContextKey = contextKey;
      this.lastSmsCount = msgCount;
      this.hydrateVisibleMediaStages(preservedImgs);

      const activeDrawerKeys = new Set<string>();
      this.smsStreamItemsEl
        .querySelectorAll<HTMLElement>(".bubble-tool-drawer[data-drawer-key]")
        .forEach((drawer) => {
          const key = drawer.dataset.drawerKey;
          if (!key) return;
          activeDrawerKeys.add(key);
          const savedTop = this.drawerScrollTops.get(key);
          if (typeof savedTop === "number" && savedTop > 0) {
            drawer.scrollTop = savedTop;
          }
        });
      for (const k of Array.from(this.drawerScrollTops.keys())) {
        if (!activeDrawerKeys.has(k)) {
          this.drawerScrollTops.delete(k);
        }
      }
    } else {
      this.lastSmsContextKey = contextKey;
      this.hydrateVisibleMediaStages();
    }

    this.renderWorkingDrafts(nextDrafts, silentFinishedIds, nowMs);
    this.reconcileInlineSmsPrompts(effectiveThread);
    this.syncDraftTickTimer();

    this.prevDraftSnapshots = new Map(nextDrafts.map((d) => [d.agentId, d]));
    this.prevRenderedMsgIds = new Set(this.latestSmsMessages.map((m) => m.event.id));
    this.hasRenderedSmsContext = true;

    if (preserveScroll) {
      this.smsBodyEl.scrollTop = prevScrollTop;
      this.syncJumpLatestBtn(nowMs);
    } else if (forceScrollBottom || prevWasNearBottom) {
      window.requestAnimationFrame(() => {
        this.smsBodyEl.scrollTop = this.smsBodyEl.scrollHeight;
        this.isNearBottom = true;
        this.unseenCount = 0;
        this.syncJumpLatestBtn(this.getEffectiveDraftNowMs());
      });
    } else {
      this.smsBodyEl.scrollTop = prevScrollTop;
      this.syncJumpLatestBtn(nowMs);
    }
  }

  private clearClosingDraftCards(): void {
    for (const card of this.closingDraftCards.values()) {
      card.remove();
    }
    this.closingDraftCards.clear();
  }

  private async animateDraftSilentFinish(agentId: string, card: HTMLButtonElement): Promise<void> {
    this.closingDraftCards.set(agentId, card);
    card.disabled = true;
    card.setAttribute("data-closing", "");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animations = typeof card.getAnimations === "function" ? card.getAnimations() : [];
    if (animations.length > 0 && !reduced) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise<void>((r) => window.setTimeout(r, 260)),
      ]);
    } else if (!reduced) {
      await new Promise<void>((r) => window.setTimeout(r, 220));
    }
    card.remove();
    if (this.closingDraftCards.get(agentId) === card) {
      this.closingDraftCards.delete(agentId);
    }
    if (this.latestWorkingDrafts.length === 0 && this.closingDraftCards.size === 0) {
      this.smsDraftsEl.hidden = true;
      this.smsDraftsEl.innerHTML = "";
    }
  }

  private renderDraftCardContent(d: WorkingDraftItem, nowMs: number): {
    attrState: string;
    isInspected: boolean;
    stepSig: string;
    innerHtml: string;
  } {
    const elapsedSec = Math.max(0, Math.floor((nowMs - d.startedEpochMs) / 1000));
    const { visualState, isLongSilentThink } = resolveWorkingDraftVisualState(
      d.status,
      d.lastEventEpochMs,
      nowMs
    );
    const isInspected = Boolean(
      this.inspectedDraftAgentId && this.inspectedDraftAgentId === d.agentId
    );
    const pillText = isLongSilentThink
      ? `Still thinking · ${formatDraftClock(elapsedSec)}`
      : visualState === "working"
        ? "WORKING"
        : visualState === "waiting"
          ? "WAITING"
          : visualState === "blocked"
            ? "BLOCKED"
            : "THINKING";

    const agentSteps = this.latestStepsByAgent.get(d.agentId);
    const activeStep = agentSteps?.steps.find((s) => s.status === "in_progress");
    const stepChipHtml =
      agentSteps && agentSteps.totalCount > 0
        ? `<span class="draft-step-chip tabular-nums">${agentSteps.doneCount}/${agentSteps.totalCount}</span>`
        : "";
    const stepLineTitle = activeStep?.title || agentSteps?.focus || "";
    const stepLineHtml =
      agentSteps && agentSteps.totalCount > 0 && stepLineTitle
        ? `<span class="draft-step-line">${renderStepGlyphHtml(activeStep ? "in_progress" : "pending", !this.isAtTail)}<span>${escHtml(stepLineTitle)}</span></span>`
        : "";
    const mediaSkeletons = d.mediaSkeletons ?? [];
    const mediaSkeletonsHtml = mediaSkeletons
      .slice(0, 2)
      .map((sk) => {
        const statusCls =
          sk.status === "ready"
            ? " is-ready"
            : sk.status === "error"
              ? " is-error"
              : "";
        const titleText =
          sk.status === "ready"
            ? `Created ${sk.label}`
            : sk.status === "error"
              ? `Failed ${sk.label}`
              : `Generating ${sk.label}…`;
        const subSuffix =
          sk.status === "ready"
            ? "ready"
            : sk.status === "error"
              ? "failed"
              : "preview pending";
        return `
          <span class="media-skeleton is-draft-skeleton${statusCls}" data-media-id="${escHtml(sk.mediaId)}">
            <span class="skeleton-stage">
              <span class="skeleton-label">${escHtml(titleText)}</span>
              <span class="skeleton-sub">${escHtml(sk.toolName || "image")} · ${subSuffix}</span>
            </span>
          </span>
        `;
      })
      .join("");
    const mediaSig = mediaSkeletons.map((s) => `${s.mediaId}:${s.status}`).join(",");
    const stepSig = `${agentSteps ? `${agentSteps.doneCount}/${agentSteps.totalCount}|${stepLineTitle}|${this.isAtTail}` : ""}|${mediaSig}`;

    const innerHtml = `
      <span class="scan-track" aria-hidden="true"></span>
      <span class="draft-top-row">
        <span class="draft-agent-group">
          <span class="status-dot ${escHtml(visualState)}" aria-hidden="true"></span>
          <span class="draft-agent-name">${escHtml(d.agentLabel)}</span>
          <span class="bubble-role">${escHtml(d.roleBadge)}</span>
          ${stepChipHtml}
        </span>
        <span class="draft-status-group">
          <span class="draft-state-pill" data-calm-amber="${isLongSilentThink ? "true" : "false"}">${escHtml(pillText)}</span>
          <span class="draft-timer tabular-nums" ${isLongSilentThink ? "hidden" : ""}>${escHtml(formatDraftClock(elapsedSec))}</span>
          <span class="draft-tool-count tabular-nums">${d.toolCount}t</span>
        </span>
      </span>
      ${stepLineHtml}
      <span class="draft-active-line">${escHtml(d.activeLine)}</span>
      ${mediaSkeletonsHtml}
      <span class="draft-foot-row">
        <span class="draft-inspect-cta">${renderIcon(isInspected ? "chevron" : "chevronRight", { size: 12 })}<span>${isInspected ? "Inspecting live trace" : "Inspect recent actions"}</span></span>
        <span class="draft-live-hint">Live draft</span>
      </span>
    `;
    return { attrState: visualState, isInspected, stepSig, innerHtml };
  }

  private renderWorkingDrafts(
    drafts: WorkingDraftItem[],
    silentFinishedIds: string[],
    nowMs: number
  ): void {
    // Trigger smooth 220ms exit on any active cards that finished silently
    for (const silentAid of silentFinishedIds) {
      const existing = this.smsDraftsEl.querySelector<HTMLButtonElement>(
        `.working-draft-card[data-draft-agent="${CSS.escape(silentAid)}"]:not([data-closing])`
      );
      if (existing && !this.closingDraftCards.has(silentAid)) {
        void this.animateDraftSilentFinish(silentAid, existing);
      }
    }

    if (drafts.length <= 2) {
      this.coverDraftsExpanded = false;
    }

    if (drafts.length === 0 && this.closingDraftCards.size === 0) {
      this.smsDraftsEl.hidden = true;
      this.smsDraftsEl.innerHTML = "";
      return;
    }

    this.smsDraftsEl.hidden = false;

    let divider = this.smsDraftsEl.querySelector<HTMLElement>(".drafts-tail-divider");
    if (!divider) {
      divider = document.createElement("div");
      divider.className = "drafts-tail-divider";
      this.smsDraftsEl.appendChild(divider);
    }
    if (drafts.length > 0) {
      divider.hidden = false;
      divider.innerHTML = `<span>Live Working Drafts (${drafts.length})</span>`;
    } else {
      divider.hidden = true;
    }

    let stack = this.smsDraftsEl.querySelector<HTMLElement>(".drafts-stack");
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "drafts-stack";
      this.smsDraftsEl.appendChild(stack);
    }
    stack.dataset.coverExpanded = this.coverDraftsExpanded ? "true" : "false";

    // Remove existing toggle chip (re-appended at tail if > 2)
    stack.querySelector("[data-toggle-more-working]")?.remove();

    const activeIds = new Set(drafts.map((d) => d.agentId));
    const existingById = new Map<string, HTMLButtonElement>();
    stack.querySelectorAll<HTMLButtonElement>(".working-draft-card[data-draft-agent]").forEach((el) => {
      const aid = el.dataset.draftAgent ?? "";
      if (this.closingDraftCards.get(aid) === el) {
        return; // Keep closing animation node until it removes itself
      }
      if (!activeIds.has(aid)) {
        el.remove();
      } else {
        existingById.set(aid, el);
      }
    });

    for (const d of drafts) {
      const { attrState, isInspected, stepSig, innerHtml } = this.renderDraftCardContent(d, nowMs);
      let card = existingById.get(d.agentId);
      if (!card) {
        card = document.createElement("button");
        card.type = "button";
        card.className = "working-draft-card";
        card.dataset.draftAgent = d.agentId;
        card.setAttribute("aria-controls", "behindResponseDrawer");
        stack.appendChild(card);
      }
      card.dataset.draftState = attrState;
      card.style.setProperty("--agent-accent", d.accentColor);
      card.classList.toggle("is-inspected", isInspected);
      card.setAttribute("aria-expanded", isInspected ? "true" : "false");
      const nextSig = `${attrState}|${isInspected}|${d.toolCount}|${d.activeLine}|${d.agentLabel}|${d.roleBadge}|${stepSig}`;
      if (card.dataset.renderSig !== nextSig) {
        card.innerHTML = innerHtml;
        card.dataset.renderSig = nextSig;
      }
    }

    if (drafts.length > 2) {
      const hiddenCount = drafts.length - 2;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "more-working-chip";
      chip.setAttribute("data-toggle-more-working", "");
      chip.setAttribute("aria-expanded", this.coverDraftsExpanded ? "true" : "false");
      const label = this.coverDraftsExpanded ? "Show fewer working" : `+${hiddenCount} more working`;
      chip.innerHTML = `<span class="status-dot working" aria-hidden="true"></span><span>${escHtml(label)}</span>`;
      stack.appendChild(chip);
    }
  }

  private syncCoverDraftsExpandUi(): void {
    const stack = this.smsDraftsEl.querySelector<HTMLElement>(".drafts-stack");
    const chip = this.smsDraftsEl.querySelector<HTMLButtonElement>("[data-toggle-more-working]");
    if (stack) {
      stack.dataset.coverExpanded = this.coverDraftsExpanded ? "true" : "false";
    }
    if (chip) {
      chip.setAttribute("aria-expanded", this.coverDraftsExpanded ? "true" : "false");
      const hiddenCount = Math.max(0, this.latestWorkingDrafts.length - 2);
      const labelEl = chip.querySelector("span:last-child");
      if (labelEl) {
        labelEl.textContent = this.coverDraftsExpanded
          ? "Show fewer working"
          : `+${hiddenCount} more working`;
      }
    }
  }

  private syncDraftTickTimer(): void {
    const shouldRun =
      this.isAtTail && this.filter === "messages" && this.latestWorkingDrafts.length > 0;
    if (shouldRun && this.draftTickIntervalId === null) {
      this.draftTickIntervalId = window.setInterval(() => this.onDraftTick(), 1000);
    } else if (!shouldRun && this.draftTickIntervalId !== null) {
      window.clearInterval(this.draftTickIntervalId);
      this.draftTickIntervalId = null;
    }
  }

  private onDraftTick(): void {
    if (!this.isAtTail || this.filter !== "messages" || this.latestWorkingDrafts.length === 0) {
      this.syncDraftTickTimer();
      return;
    }
    const nowMs = Date.now();
    for (const d of this.latestWorkingDrafts) {
      const card = this.smsDraftsEl.querySelector<HTMLButtonElement>(
        `.working-draft-card[data-draft-agent="${CSS.escape(d.agentId)}"]:not([data-closing])`
      );
      if (!card) continue;
      const elapsedSec = Math.max(0, Math.floor((nowMs - d.startedEpochMs) / 1000));
      const { visualState, isLongSilentThink } = resolveWorkingDraftVisualState(
        d.status,
        d.lastEventEpochMs,
        nowMs
      );
      card.dataset.draftState = visualState;
      const pill = card.querySelector<HTMLElement>(".draft-state-pill");
      const timer = card.querySelector<HTMLElement>(".draft-timer");
      if (pill && timer) {
        if (isLongSilentThink) {
          pill.textContent = `Still thinking · ${formatDraftClock(elapsedSec)}`;
          pill.dataset.calmAmber = "true";
          timer.hidden = true;
        } else {
          pill.textContent =
            visualState === "working"
              ? "WORKING"
              : visualState === "waiting"
                ? "WAITING"
                : visualState === "blocked"
                  ? "BLOCKED"
                  : "THINKING";
          pill.dataset.calmAmber = "false";
          timer.hidden = false;
          timer.textContent = formatDraftClock(elapsedSec);
        }
      }
    }
    this.syncJumpLatestBtn(nowMs);
    this.cb.onWorkingDraftTick?.(nowMs);
  }

  private renderList(forceScrollBottom = false): void {
    const listEl = this.feedListEl;
    const countEl = this.container.querySelector<HTMLElement>("[data-feed-count]");
    const modeToggle = this.container.querySelector<HTMLElement>(".feed-mode-toggle");

    if (this.filter === "messages") {
      this.renderSmsStream(forceScrollBottom);
      return;
    }

    this.renderExecutionSteps();
    this.smsPillBarEl.hidden = true;
    this.runFilterBarEl.hidden = true;
    this.smsBodyWrapEl.hidden = true;
    this.smsPromptDockEl.hidden = true;
    this.syncDraftTickTimer();
    listEl.hidden = false;

    if (this.filter === "usage") {
      this.lastListHtml = "";
      this.lastListContextKey = "usage";
      if (modeToggle) modeToggle.hidden = true;
      const aiCount = this.agents.filter((a) => (a.nodeType ?? "agent") === "agent").length;
      const totalTok =
        this.sessionUsage?.totalTokens ??
        this.agents.reduce((sum, a) => sum + (a.usage?.totalTokens ?? 0), 0);
      if (countEl) {
        countEl.textContent = `${aiCount} ${aiCount === 1 ? "agent" : "agents"} · ${fmtTokens(totalTok)} tok`;
        countEl.title = `Session token, model & context usage across ${aiCount} agents`;
      }
      if (!this.usageDashboard) {
        this.usageDashboard = new UsageDashboard(listEl);
      }
      const ctx = this.cb.getSessionContext?.();
      let sp: URLSearchParams | null = null;
      try {
        sp = new URLSearchParams(window.location.search);
      } catch {
        sp = null;
      }
      const embedMode = this.embedMode;
      const mcpAppMode = this.mcpAppMode;
      const rawSpProject = sp?.get("project");
      const spProject =
        rawSpProject && rawSpProject !== "*" ? rawSpProject : undefined;
      const lockedIdeAttr =
        typeof document !== "undefined"
          ? document.querySelector<HTMLElement>("[data-app-shell]")?.dataset.lockedIde
          : undefined;
      const scopeIde = embedMode
        ? sp?.get("ide") || lockedIdeAttr || ctx?.ide || undefined
        : sp?.get("ide") || undefined;
      const scopeProject = embedMode
        ? spProject || (ctx?.project && ctx.project !== "*" ? ctx.project : undefined)
        : spProject;
      const scopeWorkspace = embedMode
        ? sp?.get("workspace") || ctx?.workspace || undefined
        : sp?.get("workspace") || undefined;

      this.usageDashboard.render({
        agents: this.agents,
        sessionUsage: this.sessionUsage,
        labelMap: this.labelMap,
        selectedAgentId: this.agentFilter,
        onHighlightAgent: (aid) => this.cb.onHighlightAgent?.(aid),
        onOpenUsageTab: (openOpts) => {
          if (this.cb.onOpenUsageTab) {
            this.cb.onOpenUsageTab(openOpts);
            return;
          }
          if (typeof CustomEvent !== "undefined") {
            this.container.dispatchEvent(
              new CustomEvent("agentStudio:openUsageTab", {
                bubbles: true,
                detail: openOpts ?? { sessionId: this.sessionId },
              })
            );
          }
        },
        onJumpToLive: () => {
          const studioPanel = this.container.closest<HTMLElement>('[data-panel="studio"]');
          const liveBtn =
            studioPanel?.querySelector<HTMLButtonElement>('[data-tl="live"]') ??
            document.querySelector<HTMLButtonElement>('[data-timeline-bar] [data-tl="live"]');
          liveBtn?.click();
        },
        sessionId: this.sessionId,
        events: this.events,
        pendingPrompts: this.pendingPrompts,
        sessionCompleted: this.sessionCompleted,
        isAtTail: this.isAtTail,
        scopeContext: {
          ide: scopeIde,
          project: scopeProject,
          workspace: scopeWorkspace,
          embedMode,
          mcpAppMode,
        },
      });
      this.decorateUsageCards();
      return;
    }

    if (modeToggle) modeToggle.hidden = false;
    const filteredRaw = this.events.filter((ev) => this.matchesCategoryFilter(ev));
    const displayRows = this.buildDisplayRows(filteredRaw);

    if (countEl) {
      if (this.mode === "summary") {
        countEl.textContent = `${displayRows.length} key ${displayRows.length === 1 ? "event" : "events"}`;
        countEl.title = `Showing ${displayRows.length} key events out of ${filteredRaw.length} total`;
      } else {
        countEl.textContent = `${displayRows.length} raw ${displayRows.length === 1 ? "event" : "events"}`;
        countEl.title = `Showing all ${displayRows.length} raw telemetry events`;
      }
    }

    const contextKey = `${this.filter}|${this.mode}|${this.agentFilter ?? ""}`;
    const visible = displayRows.length === 0 ? [] : displayRows.slice(-200).reverse();
    const html =
      visible.length === 0
        ? `<div class="empty-state">No events match this filter yet.</div>`
        : visible
            .map((row) => {
              const ev = row.primaryEvent;
              const ide = getIdeMeta(ev.ide);
              const actorName = formatActorName(ev.agentId, this.labelMap, ev.agentLabel);
              const route =
                ev.targetAgentId && ev.targetAgentId !== ev.agentId
                  ? `${actorName} → ${formatActorName(ev.targetAgentId, this.labelMap)}`
                  : actorName;
              const isCommEvent =
                ev.kind === "message" ||
                ev.kind === "user_input" ||
                ev.kind === "subagent_spawn";
              return `
                <div
                  class="ev-item ${row.cssClass} ${row.isLowSignal ? "ev-low-signal" : ""}"
                  data-ev-id="${escHtml(ev.id)}"
                >
                  <button
                    type="button"
                    class="ev-row-btn"
                    aria-pressed="false"
                  >
                    <div class="ev-top">
                      <span class="ev-route">${escHtml(route)}</span>
                      <span class="ev-badges">
                        <span class="ide-mini ide-${escHtml(ide.id)}">${escHtml(ide.short)}</span>
                        <span class="pill ${row.cssClass}">${escHtml(row.badge)}</span>
                        <span class="ev-time">${escHtml(fmtClock(ev.ts || ev.epoch))}</span>
                      </span>
                    </div>
                    <div class="ev-title-row">
                      <span class="ev-title">${escHtml(row.summaryText)}</span>
                      <span class="ev-chevron" aria-hidden="true">${renderIcon("chevronRight", { size: 14 })}</span>
                    </div>
                    ${row.protoTag ? `<div class="ev-proto-tag">${escHtml(row.protoTag)}</div>` : ""}
                  </button>
                  ${
                    isCommEvent
                      ? `<button type="button" class="ev-read-btn" data-read-ev="${escHtml(ev.id)}" aria-label="Read formatted ${escHtml(row.badge)} from ${escHtml(actorName)}">Read</button>`
                      : ""
                  }
                  ${
                    this.cb.onScrubToEvent
                      ? `<button type="button" class="scrub-to-btn ev-scrub-btn" data-scrub-ev="${escHtml(ev.id)}" aria-label="Scrub timeline to ${escHtml(row.badge)} from ${escHtml(actorName)}" title="Scrub timeline to here (Shift+Click row)">${renderIcon("pin", { size: 12 })}<span>Scrub to here</span></button>`
                      : ""
                  }
                </div>
              `;
            })
            .join("");

    if (contextKey === this.lastListContextKey && html === this.lastListHtml) {
      return;
    }

    const sameContext = contextKey === this.lastListContextKey;
    const prevScrollTop = sameContext ? listEl.scrollTop : 0;

    listEl.innerHTML = html;
    this.lastListHtml = html;
    this.lastListContextKey = contextKey;

    if (visible.length > 0) {
      if (this.selectedEventId) {
        this.syncSelectedHighlight();
      }
      const byId = new Map(visible.map((r) => [r.primaryEvent.id, r.primaryEvent]));
      listEl.querySelectorAll<HTMLElement>(".ev-item[data-ev-id]").forEach((item) => {
        const rowBtn = item.querySelector<HTMLButtonElement>(".ev-row-btn");
        rowBtn?.addEventListener("click", (e) => {
          const ev = item.dataset.evId ? byId.get(item.dataset.evId) : undefined;
          if (ev) {
            this.selectedEventId = ev.id;
            this.syncSelectedHighlight();
            if (e.shiftKey && this.cb.onScrubToEvent) {
              this.cb.onScrubToEvent(ev);
            } else {
              this.cb.onSelectEvent(ev);
            }
          }
        });
        rowBtn?.addEventListener("dblclick", () => {
          const ev = item.dataset.evId ? byId.get(item.dataset.evId) : undefined;
          if (ev && this.cb.onScrubToEvent) {
            this.selectedEventId = ev.id;
            this.syncSelectedHighlight();
            this.cb.onScrubToEvent(ev);
          }
        });
      });

      listEl.querySelectorAll<HTMLButtonElement>("[data-scrub-ev]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const ev = btn.dataset.scrubEv ? byId.get(btn.dataset.scrubEv) : undefined;
          if (ev) {
            this.selectedEventId = ev.id;
            this.syncSelectedHighlight();
            this.cb.onScrubToEvent?.(ev);
          }
        });
      });

      listEl.querySelectorAll<HTMLButtonElement>("[data-read-ev]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const ev = btn.dataset.readEv ? byId.get(btn.dataset.readEv) : undefined;
          if (ev) {
            this.selectedEventId = ev.id;
            this.syncSelectedHighlight();
            this.cb.onOpenReader?.(ev);
          }
        });
      });
    }

    if (prevScrollTop > 0) {
      listEl.scrollTop = prevScrollTop;
    }
  }

  private matchesThreadPrompt(
    prompt: PendingHumanPrompt,
    thread: ThreadSelection
  ): boolean {
    if (thread.kind === "all") return true;
    if (thread.kind === "agent") return prompt.agentId === thread.agentId;
    if (thread.kind === "cluster") {
      return thread.runId
        ? prompt.agentId === thread.runId
        : thread.agentIds.includes(prompt.agentId);
    }
    if (thread.kind === "pair") {
      return (
        prompt.agentId === thread.a ||
        prompt.agentId === thread.b ||
        Boolean(thread.aIds?.includes(prompt.agentId)) ||
        Boolean(thread.bIds?.includes(prompt.agentId))
      );
    }
    return true;
  }

  private getPromptDockBounds(): { minH: number; maxH: number } {
    const bodyRect = this.smsBodyWrapEl.getBoundingClientRect();
    const dockRect = this.smsPromptDockEl.getBoundingClientRect();
    const combinedH =
      bodyRect.height > 0 || dockRect.height > 0
        ? bodyRect.height + dockRect.height
        : (this.container.getBoundingClientRect().height || 560) * 0.8;
    const availH = combinedH > 0 ? combinedH : 480;
    const minH = SMS_PROMPT_MIN_H;
    const maxH = Math.max(240, Math.round(availH * 0.86));
    return { minH, maxH };
  }

  private syncSmsPromptDockLayout(): void {
    this.smsPromptDockEl.classList.toggle("is-collapsed", this.smsPromptDockCollapsed);
    this.smsPromptDockEl.classList.toggle("is-maximized", this.smsPromptMaximized && !this.smsPromptDockCollapsed);

    const { minH, maxH } = this.getPromptDockBounds();
    const targetH = this.smsPromptMaximized
      ? maxH
      : Math.max(minH, Math.min(maxH, this.smsPromptHeight));
    this.smsPromptDockEl.style.setProperty("--prompt-dock-h", `${targetH}px`);

    this.smsPromptResizerEl.setAttribute("aria-valuemin", String(minH));
    this.smsPromptResizerEl.setAttribute("aria-valuemax", String(maxH));
    this.smsPromptResizerEl.setAttribute("aria-valuenow", String(targetH));
    this.smsPromptResizerEl.setAttribute(
      "aria-valuetext",
      this.smsPromptDockCollapsed ? "Collapsed" : `${targetH} pixels`
    );

    const isMax = this.smsPromptMaximized && !this.smsPromptDockCollapsed;
    this.smsPromptMaximizeBtn.setAttribute("aria-pressed", isMax ? "true" : "false");
    this.smsPromptMaximizeBtn.title = isMax
      ? "Restore Waiting on you panel size"
      : "Expand Waiting on you panel";
    this.smsPromptMaxIconEl.innerHTML = renderIcon(isMax ? "collapse" : "expand", { size: 13 });
    this.smsPromptMaxLabelEl.textContent = isMax ? "Restore" : "Expand";
  }

  private syncSmsPromptDockVisibility(hasMultiple: boolean): void {
    this.smsPromptToggleBtn.setAttribute(
      "aria-expanded",
      this.smsPromptDockCollapsed ? "false" : "true"
    );
    const chev = this.smsPromptToggleBtn.querySelector(".sms-prompt-chevron");
    if (chev) {
      chev.innerHTML = renderIcon(this.smsPromptDockCollapsed ? "chevronRight" : "chevron", {
        size: 14,
      });
    }
    this.smsPromptTabsEl.hidden = this.smsPromptDockCollapsed || !hasMultiple;
    this.smsInlinePromptsEl.hidden = this.smsPromptDockCollapsed;
    this.syncSmsPromptDockLayout();
  }

  private reconcileInlineSmsPrompts(thread: ThreadSelection): void {
    const matching = this.pendingPrompts.filter((p) =>
      this.matchesThreadPrompt(p, thread)
    );
    const activeIds = new Set(matching.map((p) => p.id));

    for (const [id, entry] of this.inlineQuestionCards.entries()) {
      if (!activeIds.has(id)) {
        entry.card.dispose();
        entry.wrap.remove();
        this.inlineQuestionCards.delete(id);
      }
    }

    if (matching.length === 0) {
      this.smsPromptDockEl.hidden = true;
      this.activeSmsPromptId = null;
      this.lastSmsTabsKey = "";
      this.smsPromptTabsEl.hidden = true;
      this.smsPromptTabsEl.innerHTML = "";
      return;
    }

    if (!this.activeSmsPromptId || !activeIds.has(this.activeSmsPromptId)) {
      this.activeSmsPromptId = matching[0]!.id;
    }
    const activePrompt =
      matching.find((p) => p.id === this.activeSmsPromptId) ?? matching[0]!;

    const hasMultiple = matching.length > 1;
    this.smsPromptDockEl.hidden = false;
    this.smsPromptBadgeTextEl.textContent = hasMultiple
      ? `Waiting (${matching.length})`
      : "Waiting on you";
    this.smsPromptTitleEl.textContent = cleanSummaryText(activePrompt.title);

    if (hasMultiple) {
      const nextTabsKey =
        matching
          .map(
            (p) =>
              `${p.id}:${formatActorName(p.agentId, this.labelMap, p.agentLabel)}:${Boolean(p.directReply)}`
          )
          .join("|") + `|${activePrompt.id}`;
      if (nextTabsKey !== this.lastSmsTabsKey) {
        this.lastSmsTabsKey = nextTabsKey;
        this.smsPromptTabsEl.innerHTML = matching
          .map((p) => {
            const isSel = p.id === activePrompt.id;
            const label = formatActorName(p.agentId, this.labelMap, p.agentLabel);
            return `
              <button
                type="button"
                role="tab"
                class="sms-prompt-tab ${p.directReply ? "is-direct-reply" : ""}"
                data-sms-prompt-tab="${escHtml(p.id)}"
                id="${smsPromptTabDomId(p.id)}"
                aria-controls="${smsPromptPanelDomId(p.id)}"
                aria-selected="${isSel ? "true" : "false"}"
                tabindex="${isSel ? "0" : "-1"}"
                title="${escHtml(cleanSummaryText(p.title))}"
              >
                <span>${escHtml(label)}</span>
              </button>
            `;
          })
          .join("");
      }
    } else if (this.lastSmsTabsKey !== "") {
      this.lastSmsTabsKey = "";
      this.smsPromptTabsEl.innerHTML = "";
    }

    this.syncSmsPromptDockVisibility(hasMultiple);

    const getCaps =
      this.cb.getReplyCapabilities ??
      (() => ({ canSendMessage: false, isMcpApp: false, isEmbed: false }));
    const onReply =
      this.cb.onReplyToHost ??
      (async (req: ReplyToHostRequest): Promise<ReplyToHostResult> => ({
        ok: false,
        mode: "error",
        message: `Reply handler unavailable for ${req.agentId}`,
      }));

    for (const prompt of matching) {
      const isVisible = prompt.id === activePrompt.id;
      const existing = this.inlineQuestionCards.get(prompt.id);
      if (existing) {
        existing.wrap.hidden = !isVisible;
        existing.card.update({
          prompt,
          sessionId: this.sessionId,
          compact: false,
          showHeader: true,
          getCapabilities: getCaps,
          onReply,
          onFocusNativeChat: this.cb.onFocusNativeChat,
          onCancel: this.cb.onCancelPrompt,
        });
      } else {
        const wrap = document.createElement("div");
        wrap.className = "sms-inline-prompt-item";
        wrap.id = smsPromptPanelDomId(prompt.id);
        wrap.setAttribute("role", "tabpanel");
        wrap.setAttribute("aria-labelledby", smsPromptTabDomId(prompt.id));
        wrap.hidden = !isVisible;
        this.smsInlinePromptsEl.appendChild(wrap);
        const card = new QuestionCard(wrap, {
          prompt,
          sessionId: this.sessionId,
          compact: false,
          showHeader: true,
          getCapabilities: getCaps,
          onReply,
          onFocusNativeChat: this.cb.onFocusNativeChat,
          onCancel: this.cb.onCancelPrompt,
        });
        this.inlineQuestionCards.set(prompt.id, { wrap, card });
      }
    }
  }

  private decorateUsageCards(): void {
    const agentById = new Map(this.agents.map((a) => [a.id, a]));
    const cards = Array.from(
      this.feedListEl.querySelectorAll<HTMLElement>(".usage-agent-card[data-usage-agent-id]")
    );
    for (const card of cards) {
      const aid = card.dataset.usageAgentId;
      if (!aid || card.parentElement?.classList.contains("usage-agent-shell")) continue;
      const agent = agentById.get(aid);
      const hasPending = Boolean(agent?.pendingPrompt);
      if (!hasPending) continue;

      const hadFocus = document.activeElement === card;
      const shell = document.createElement("div");
      shell.className = "usage-agent-shell has-pending-prompt";
      card.parentNode?.insertBefore(shell, card);
      shell.appendChild(card);

      const actions = document.createElement("div");
      actions.className = "usage-agent-actions";
      actions.innerHTML = `
        <button type="button" class="needs-input-badge" data-usage-open-messages="${escHtml(aid)}" aria-label="Needs input — view in messages for ${escHtml(formatActorName(aid, this.labelMap, agent?.label))}">${renderIcon("help", { size: 12 })} <span>Needs Input</span></button>
      `;
      shell.appendChild(actions);
      if (hadFocus) {
        card.focus({ preventScroll: true });
      }
    }
  }
}
