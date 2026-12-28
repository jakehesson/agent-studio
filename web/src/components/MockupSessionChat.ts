import { fetchMockupChat, postMockupChat } from "../api.js";
import type {
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
  IdeSource,
  MockupActivityPhase,
  MockupActivityStep,
  MockupAgentActivity,
  MockupDispatcherState,
  MockupChatMessage,
  MockupChatPostResponse,
  MockupChatTarget,
  MockupElementContext,
  MockupEntry,
  NormalizedEvent,
  PendingHumanPrompt,
  ReplyCapabilities,
  ReplyToHostRequest,
  ReplyToHostResult,
  SessionSnapshot,
} from "../types.js";
import { escHtml } from "../utils.js";
import { QuestionCard } from "./QuestionCard.js";

export type ViewportPreset = string;

type MscIconName =
  | "copy"
  | "check"
  | "chevron"
  | "help"
  | "inspect"
  | "close"
  | "send"
  | "alert"
  | "warning"
  | "terminal"
  | "dot"
  | "expand"
  | "collapse";

const MSC_ICON_PATHS: Record<MscIconName, string> = {
  copy: '<rect x="7" y="7" width="9" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>',
  check: '<path d="M4.5 10.4l3.5 3.5 7.5-7.8"/>',
  chevron: '<path d="M5.5 7.5L10 12l4.5-4.5"/>',
  help: '<circle cx="10" cy="10" r="7"/><path d="M7.9 7.8a2.2 2.2 0 0 1 4.2.9c0 1.4-2.1 1.7-2.1 3"/><path d="M10 14.3h.01"/>',
  inspect: '<circle cx="10" cy="10" r="5.5"/><path d="M10 2.5v3M10 14.5v3M2.5 10h3M14.5 10h3"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  send: '<path d="M3.5 10l13-6-3.2 13-3-4.8L3.5 10Z"/><path d="M10.3 12.2L16.5 4"/>',
  alert: '<circle cx="10" cy="10" r="7"/><path d="M10 6.5v4.3M10 13.5h.01"/>',
  warning: '<path d="M10 3.2L17 15.8a1 1 0 0 1-.88 1.48H3.88A1 1 0 0 1 3 15.8L10 3.2Z"/><path d="M10 8v3.6M10 14.1h.01"/>',
  terminal: '<path d="M4.5 6.5l3.5 3.5-3.5 3.5"/><path d="M10.5 13.5h5"/>',
  dot: '<circle cx="10" cy="10" r="3" fill="currentColor" stroke="none"/>',
  expand: '<path d="M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5L11.5 8.5M3.5 16.5l5-5"/>',
  collapse: '<path d="M16.5 7.5H12V3M3.5 12.5H8V17M12 7.5l4.5-4.5M8 12.5L3.5 17"/>',
};

function mscIcon(name: MscIconName, size = 14, className = ""): string {
  const cls = className ? ` class="${escHtml(className)}"` : "";
  return `<svg${cls} viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${MSC_ICON_PATHS[name]}</svg>`;
}

const PRESET_CHIP_LABELS: Record<string, string> = {
  cover: "390px Cover",
  open: "780px Unfolded",
  desktop: "100% Desktop",
  "z-fold-7-cover": "390px Cover",
  "z-fold-7-open": "780px Open",
  "desktop-fluid": "100% Desktop",
  "desktop-1920": "1920px 1080p",
};

interface PinnedChip {
  chipId: string;
  context: MockupElementContext;
}

interface MountedQuestionCard {
  wrap: HTMLElement;
  card: QuestionCard;
}

export interface MockupSessionChatOptions {
  onCopyLink: () => void;
  onRequestPinToggle: () => void;
  onTargetSessionChange: (sessionId: string) => void;
  onAfterSend: (res: MockupChatPostResponse) => void;
  onUnreadCountChange: (count: number) => void;
  onAnnounce: (message: string) => void;
  getReplyCapabilities: () => ReplyCapabilities;
  onReplyToHost: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
  onCancelPrompt: (promptId: string, reason?: string) => Promise<ReplyToHostResult>;
}

function normalizePathSlashes(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function workspaceContains(candidate: string | undefined, root: string): boolean {
  if (!candidate || !root) return false;
  const c = normalizePathSlashes(candidate);
  const r = normalizePathSlashes(root);
  if (!c || !r) return false;
  return c === r || c.startsWith(`${r}/`) || r.startsWith(`${c}/`);
}

function formatRelativeTime(isoOrEpoch: string | number): string {
  const ms = typeof isoOrEpoch === "number" ? isoOrEpoch : Date.parse(isoOrEpoch);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 15) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ms).toLocaleDateString();
}

function formatElementLabel(ctx: MockupElementContext): string {
  const sel = ctx.selector || ctx.tag || "element";
  return ctx.textPreview ? `${sel} "${ctx.textPreview}"` : sel;
}

function parseLegacyFeedback(raw: string, mockup: MockupEntry): MockupChatMessage[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const blocks = trimmed.split(/\n(?=##\s+)/);
  const out: MockupChatMessage[] = [];
  blocks.forEach((blk, idx) => {
    const m = /^##\s+([^\s(]+)(?:\s+\(([^)]+)\))?\s*\n+([\s\S]*)$/.exec(blk.trim());
    if (m) {
      const ts = m[1]!;
      const viewRaw = (m[2] ?? "").trim();
      const body = (m[3] ?? "").trim();
      if (!body) return;
      const epochMs = Date.parse(ts) || idx;
      out.push({
        id: `legacy-fb-${idx}-${epochMs}`,
        ts,
        epochMs,
        mockupId: mockup.id,
        slug: mockup.slug || mockup.fileName,
        role: "human",
        authorId: "human",
        authorLabel: "You",
        text: body,
        ...(viewRaw ? { viewport: viewRaw } : {}),
        kind: "feedback_note",
        delivery: "logged",
        unreadByAgent: false,
      });
    } else if (blk.trim()) {
      out.push({
        id: `legacy-fb-raw-${idx}`,
        ts: new Date(mockup.mtimeMs ?? Date.now()).toISOString(),
        epochMs: mockup.mtimeMs ?? idx,
        mockupId: mockup.id,
        slug: mockup.slug || mockup.fileName,
        role: "human",
        authorId: "human",
        authorLabel: "You",
        text: blk.trim(),
        kind: "feedback_note",
        delivery: "logged",
        unreadByAgent: false,
      });
    }
  });
  return out;
}

function isNarrowCoverViewport(): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia("(max-width: 639px)").matches;
  } catch {
    return false;
  }
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

function toEpochMs(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return raw >= 1e9 && raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
}

export function isIdeAllowedInEmbed(
  itemIde: string | undefined | null,
  scopedIde: string | undefined | null
): boolean {
  if (!scopedIde || scopedIde === "all") return true;
  if (!itemIde || itemIde === "mcp") return true;
  return itemIde === scopedIde;
}

export function isPromptAllowedInEmbed(
  prompt: PendingHumanPrompt,
  embedScope: EmbedScope
): boolean {
  if (!embedScope.embedMode) return true;
  if (!isIdeAllowedInEmbed(prompt.ide, embedScope.lockedIde)) return false;
  if (
    embedScope.lockedWorkspace &&
    prompt.workspacePath &&
    !workspaceContains(prompt.workspacePath, embedScope.lockedWorkspace)
  ) {
    return false;
  }
  return true;
}

export function doesPromptMatchMockup(
  prompt: { mockupId?: string; mockupSlug?: string },
  mockup: { id: string; slug?: string }
): boolean {
  const pMockId = (prompt.mockupId ?? "").trim().toLowerCase();
  const mId = (mockup.id ?? "").trim().toLowerCase();
  if (pMockId && mId) {
    return pMockId === mId;
  }
  const pSlug = (prompt.mockupSlug ?? "").trim().toLowerCase();
  const mSlug = (mockup.slug ?? "").trim().toLowerCase();
  return Boolean(mSlug && pSlug && pSlug === mSlug);
}

export function getCompletedWorkingCardCopy(effective: MockupAgentActivity): {
  title: string;
  headline: string | null;
} {
  const rawHeadline = (effective.headline ?? "").trim();
  const title =
    effective.phase === "updated"
      ? "✓ Updated mockup preview · Ready for review"
      : rawHeadline.startsWith("Updated mockup")
        ? "✓ Updated mockup · Ready for review"
        : "✓ Finished turn";
  const cleanTitle = title.replace(/^✓\s*/, "");
  const showHeadline =
    Boolean(rawHeadline) &&
    rawHeadline !== cleanTitle &&
    rawHeadline !== title &&
    !rawHeadline.startsWith("Updated mockup preview") &&
    rawHeadline !== "Updated mockup";
  return {
    title: cleanTitle,
    headline: showHeadline ? rawHeadline : null,
  };
}

export function resolvePostSendActivity(params: {
  serverActivity: MockupAgentActivity | null | undefined;
  delivery?: MockupChatPostResponse["delivery"];
  hostDelivered: boolean;
  mockupId: string;
  slug: string;
  agentId: string;
  sessionId?: string;
  ide?: IdeSource;
  nowMs?: number;
}): MockupAgentActivity | null {
  const {
    serverActivity,
    delivery,
    hostDelivered,
    mockupId,
    slug,
    agentId,
    sessionId,
    ide,
    nowMs = Date.now(),
  } = params;

  const isQueuedOrEmpty =
    !serverActivity ||
    serverActivity.phase === "queued" ||
    serverActivity.phase === "idle";

  if ((delivery === "answered_prompt" || hostDelivered) && isQueuedOrEmpty) {
    return {
      mockupId,
      slug,
      phase: "resumed",
      active: true,
      agentId,
      agentLabel: agentId,
      ...(sessionId ? { sessionId } : {}),
      ...(ide ? { ide } : {}),
      headline:
        delivery === "answered_prompt"
          ? "Reply received · Resuming turn…"
          : `Sent to @${agentId} · Waiting for turn…`,
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
      lastTrigger: delivery === "answered_prompt" ? "prompt_answered" : "human_message",
    };
  }

  return serverActivity !== undefined ? serverActivity : null;
}

export function shouldKeepOptimisticResumed(
  current: MockupAgentActivity | null,
  incoming: MockupAgentActivity | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!current || current.phase !== "resumed") return false;
  if (
    current.lastTrigger !== "prompt_answered" &&
    current.lastTrigger !== "human_message"
  ) {
    return false;
  }
  if (nowMs - current.updatedAtMs >= 3000) return false;
  return (
    incoming === null ||
    incoming === undefined ||
    incoming.phase === "queued" ||
    incoming.phase === "idle"
  );
}

export function formatElapsedDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function mergeScopedTargets(params: {
  availableTargets: MockupChatTarget[];
  sessions: DiscoveredSessionSummary[];
  snapshot: SessionSnapshot | null;
  embedScope: EmbedScope;
}): MockupChatTarget[] {
  const { availableTargets, sessions, snapshot, embedScope } = params;
  const map = new Map<string, MockupChatTarget>();

  const allowSession = (ide?: string, ws?: string): boolean => {
    if (!embedScope.embedMode) return true;
    if (!isIdeAllowedInEmbed(ide, embedScope.lockedIde)) {
      return false;
    }
    if (
      embedScope.lockedWorkspace &&
      ws &&
      !workspaceContains(ws, embedScope.lockedWorkspace)
    ) {
      return false;
    }
    return true;
  };

  for (const t of availableTargets) {
    if (!allowSession(t.ide, undefined)) continue;
    map.set(t.agentId.toLowerCase(), { ...t });
  }

  const mergeAgentsFromSnapshot = (snap: SessionSnapshot, sessionId: string) => {
    for (const a of snap.agents) {
      if ((a.nodeType ?? "agent") !== "agent") continue;
      if (!allowSession(a.ide, snap.workspacePath)) continue;
      const key = a.id.toLowerCase();
      const liveAction = a.activeTool
        ? `Running ${a.activeTool}`
        : a.summary || a.recentActions?.[0]?.text || undefined;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          agentId: a.id,
          agentLabel: a.label || a.id,
          sessionId,
          ide: a.ide,
          status: a.status,
          ...(liveAction ? { action: liveAction } : {}),
          source: "live_session",
        });
      } else {
        const isExistingActive =
          existing.status === "WORKING" || existing.status === "THINKING";
        const isIncomingActive =
          a.status === "WORKING" || a.status === "THINKING";
        const isHistoryOrRoster =
          !existing.sessionId ||
          existing.source === "chat_history" ||
          existing.source === "team_roster";

        if (isHistoryOrRoster) {
          map.set(key, {
            ...existing,
            agentLabel: existing.agentLabel || a.label || a.id,
            sessionId,
            ide: a.ide || existing.ide,
            status: a.status || existing.status,
            ...(liveAction ? { action: liveAction } : {}),
            source: "live_session",
          });
        } else if (
          existing.sessionId &&
          existing.sessionId !== sessionId &&
          isExistingActive &&
          !isIncomingActive
        ) {
          continue;
        } else if (existing.sessionId === sessionId || isIncomingActive) {
          map.set(key, {
            ...existing,
            agentLabel: existing.agentLabel || a.label || a.id,
            sessionId,
            ide: a.ide || existing.ide,
            status: a.status || existing.status,
            ...(liveAction ? { action: liveAction } : {}),
            source: "live_session",
          });
        }
      }
    }
  };

  let mergedSnapshot = false;
  for (const s of sessions) {
    if (!allowSession(s.ide, s.workspacePath)) continue;
    if (snapshot && s.sessionId === snapshot.sessionId) {
      mergeAgentsFromSnapshot(snapshot, s.sessionId);
      mergedSnapshot = true;
    }
  }

  if (
    !mergedSnapshot &&
    snapshot &&
    allowSession(snapshot.ide, snapshot.workspacePath)
  ) {
    mergeAgentsFromSnapshot(snapshot, snapshot.sessionId);
  }

  const roster = snapshot?.teamRoster ?? [];
  for (const r of roster) {
    const key = r.id.toLowerCase();
    if (!map.has(key)) {
      map.set(key, {
        agentId: r.id,
        agentLabel: r.name || r.id,
        source: "team_roster",
      });
    }
  }

  const all = Array.from(map.values());
  if (embedScope.embedMode) return all;

  return all.sort((a, b) => {
    const aLive = a.sessionId ? 0 : 1;
    const bLive = b.sessionId ? 0 : 1;
    return aLive - bLive;
  });
}

export function resolveEffectiveActivity(
  serverActivity: MockupAgentActivity | null,
  snapshot: SessionSnapshot | null,
  activePrompt: PendingHumanPrompt | null,
  targetAgentId?: string | null,
  nowMs = Date.now(),
  stubContext?: {
    isStub?: boolean;
    mockupId?: string;
    slug?: string;
    startedAtMs?: number;
    sessionId?: string;
    ide?: IdeSource;
  }
): MockupAgentActivity | null {
  if (
    activePrompt &&
    (!activePrompt.status || activePrompt.status === "pending") &&
    !activePrompt.supersededBy
  ) {
    const promptTsMs = activePrompt.ts ? Date.parse(activePrompt.ts) || 0 : 0;
    const isServerActivelyWorking = Boolean(
      serverActivity &&
        serverActivity.active &&
        (serverActivity.phase === "thinking" ||
          serverActivity.phase === "working" ||
          serverActivity.phase === "resumed")
    );
    const isDifferentAgent = Boolean(
      isServerActivelyWorking &&
        serverActivity?.agentId &&
        activePrompt.agentId &&
        serverActivity.agentId.toLowerCase() !== activePrompt.agentId.toLowerCase()
    );
    const hasRichConcurrentSignal = Boolean(
      serverActivity?.phase === "thinking" ||
        serverActivity?.activeTool ||
        serverActivity?.thinkingPreview ||
        serverActivity?.stepProgress ||
        serverActivity?.dispatcher?.state === "dispatching" ||
        serverActivity?.lastTrigger === "human_message" ||
        serverActivity?.lastTrigger === "queued_consumed" ||
        serverActivity?.lastTrigger === "prompt_answered" ||
        activePrompt.blockingToolCall === false
    );
    const isNewerThanPrompt = Boolean(
      isServerActivelyWorking &&
        (promptTsMs > 0
          ? (serverActivity?.updatedAtMs ?? 0) >= promptTsMs
          : hasRichConcurrentSignal)
    );
    if (isServerActivelyWorking && (isDifferentAgent || isNewerThanPrompt)) {
      return serverActivity;
    }

    const fallbackAgentId =
      activePrompt.agentId ||
      serverActivity?.agentId ||
      (targetAgentId && targetAgentId !== "__feedback__" ? targetAgentId : "ux-designer");
    return {
      mockupId: serverActivity?.mockupId || activePrompt.mockupId || "",
      slug: serverActivity?.slug || activePrompt.mockupSlug || "",
      phase: "waiting",
      active: false,
      agentId: fallbackAgentId,
      agentLabel: activePrompt.agentLabel || serverActivity?.agentLabel || fallbackAgentId,
      ...(activePrompt.sessionId || serverActivity?.sessionId
        ? { sessionId: activePrompt.sessionId || serverActivity?.sessionId }
        : {}),
      ...(activePrompt.ide || serverActivity?.ide
        ? { ide: activePrompt.ide || serverActivity?.ide }
        : {}),
      headline: activePrompt.title || serverActivity?.headline || "Waiting for your reply",
      ...(activePrompt.summary || serverActivity?.detail
        ? { detail: activePrompt.summary || serverActivity?.detail }
        : {}),
      startedAtMs: serverActivity?.startedAtMs || promptTsMs || nowMs,
      updatedAtMs: Math.max(serverActivity?.updatedAtMs || 0, promptTsMs) || nowMs,
      ...(serverActivity?.recentSteps ? { recentSteps: serverActivity.recentSteps } : {}),
      ...(typeof serverActivity?.unreadCount === "number"
        ? { unreadCount: serverActivity.unreadCount }
        : {}),
      ...(typeof serverActivity?.assetUpdatedAtMs === "number"
        ? { assetUpdatedAtMs: serverActivity.assetUpdatedAtMs }
        : {}),
      ...(serverActivity?.activeTool ? { activeTool: serverActivity.activeTool } : {}),
      ...(serverActivity?.thinkingPreview ? { thinkingPreview: serverActivity.thinkingPreview } : {}),
      ...(serverActivity?.currentStep ? { currentStep: serverActivity.currentStep } : {}),
      ...(serverActivity?.stepProgress ? { stepProgress: serverActivity.stepProgress } : {}),
      ...(serverActivity?.dispatcher ? { dispatcher: serverActivity.dispatcher } : {}),
    };
  }

  const lookupAgentId =
    targetAgentId && targetAgentId !== "__feedback__"
      ? targetAgentId
      : serverActivity?.agentId;

  const liveAgent =
    lookupAgentId && snapshot?.agents
      ? snapshot.agents.find(
          (a) =>
            (a.nodeType ?? "agent") === "agent" &&
            a.id.toLowerCase() === lookupAgentId.toLowerCase() &&
            (a.status === "WORKING" || a.status === "THINKING")
        )
      : undefined;

  if (liveAgent) {
    const livePhase: MockupActivityPhase =
      liveAgent.status === "THINKING" ? "thinking" : "working";
    const liveUpdatedMs =
      toEpochMs(liveAgent.lastEpoch) ||
      (liveAgent.lastEventAt ? Date.parse(liveAgent.lastEventAt) || 0 : 0) ||
      nowMs;
    const liveStartedMs =
      toEpochMs(liveAgent.thinkingEpoch) ||
      (liveAgent.thinkingSince ? Date.parse(liveAgent.thinkingSince) || 0 : 0) ||
      liveUpdatedMs ||
      nowMs;
    const liveHeadline = liveAgent.activeTool
      ? `Running ${liveAgent.activeTool}`
      : liveAgent.summary ||
        liveAgent.recentActions?.[0]?.text ||
        (livePhase === "thinking" ? "Thinking through changes…" : "Working on mockup…");

    const sessionCompatible =
      !serverActivity?.sessionId ||
      !snapshot?.sessionId ||
      serverActivity.sessionId === snapshot.sessionId;

    if (!serverActivity) {
      return {
        mockupId: "",
        slug: "",
        phase: livePhase,
        active: true,
        agentId: liveAgent.id,
        agentLabel: liveAgent.label || liveAgent.id,
        ...(snapshot?.sessionId ? { sessionId: snapshot.sessionId } : {}),
        ...(liveAgent.ide ? { ide: liveAgent.ide } : {}),
        ...(liveAgent.activeTool ? { activeTool: liveAgent.activeTool } : {}),
        headline: liveHeadline,
        startedAtMs: liveStartedMs,
        updatedAtMs: liveUpdatedMs,
        lastTrigger: "telemetry",
      };
    }

    if (
      sessionCompatible &&
      !serverActivity.active &&
      (liveUpdatedMs > serverActivity.updatedAtMs ||
        serverActivity.phase === "idle" ||
        serverActivity.phase === "queued")
    ) {
      return {
        ...serverActivity,
        phase: livePhase,
        active: true,
        agentId: liveAgent.id,
        agentLabel: liveAgent.label || serverActivity.agentLabel || liveAgent.id,
        ...(snapshot?.sessionId ? { sessionId: snapshot.sessionId } : {}),
        ...(liveAgent.ide ? { ide: liveAgent.ide } : {}),
        ...(liveAgent.activeTool
          ? { activeTool: liveAgent.activeTool }
          : serverActivity.activeTool
            ? { activeTool: serverActivity.activeTool }
            : {}),
        headline: liveHeadline,
        startedAtMs:
          serverActivity.phase === "idle" || serverActivity.phase === "queued"
            ? liveStartedMs
            : Math.min(serverActivity.startedAtMs || liveStartedMs, liveStartedMs),
        updatedAtMs: Math.max(serverActivity.updatedAtMs, liveUpdatedMs),
        isStale: false,
      };
    }

    if (sessionCompatible && serverActivity.active && liveUpdatedMs > serverActivity.updatedAtMs) {
      return {
        ...serverActivity,
        phase:
          serverActivity.phase === "resumed" || liveAgent.activeTool
            ? livePhase
            : serverActivity.phase,
        ...(liveAgent.activeTool
          ? { activeTool: liveAgent.activeTool }
          : serverActivity.activeTool
            ? { activeTool: serverActivity.activeTool }
            : {}),
        headline: liveAgent.activeTool ? liveHeadline : serverActivity.headline,
        updatedAtMs: liveUpdatedMs,
      };
    }
  }

  if (
    stubContext?.isStub &&
    (!serverActivity || serverActivity.phase === "idle" || serverActivity.phase === "queued")
  ) {
    const fallbackAgentId =
      serverActivity?.agentId ||
      (targetAgentId && targetAgentId !== "__feedback__" ? targetAgentId : "ux-designer");
    const startedAtMs =
      (serverActivity?.startedAtMs && serverActivity.startedAtMs > 0
        ? serverActivity.startedAtMs
        : stubContext.startedAtMs) || nowMs;
    return {
      mockupId: serverActivity?.mockupId || stubContext.mockupId || "",
      slug: serverActivity?.slug || stubContext.slug || "",
      phase: "working",
      active: true,
      agentId: fallbackAgentId,
      agentLabel: serverActivity?.agentLabel || fallbackAgentId,
      ...(serverActivity?.sessionId || stubContext.sessionId
        ? { sessionId: serverActivity?.sessionId || stubContext.sessionId }
        : {}),
      ...(serverActivity?.ide || stubContext.ide
        ? { ide: serverActivity?.ide || stubContext.ide }
        : {}),
      headline: "Drafting initial mockup…",
      detail: "Updates will stream here live as the mockup is built.",
      startedAtMs,
      updatedAtMs: serverActivity?.updatedAtMs || nowMs,
      lastTrigger: "telemetry",
    };
  }

  return serverActivity;
}

export function mapActivityToStatusPill(
  effectiveActivity: MockupAgentActivity | null,
  connection: ConnectionState,
  targetAgentId?: string | null,
  nowMs = Date.now()
): { cls: string; label: string; prefix?: string; elapsed?: string } {
  if (connection === "offline") {
    return { cls: "is-offline", label: "Offline · saves to FEEDBACK.md" };
  }
  if (!effectiveActivity) {
    return { cls: "is-queued", label: "Queued for next turn" };
  }
  switch (effectiveActivity.phase) {
    case "waiting":
      return { cls: "is-waiting", label: "Waiting for your reply" };
    case "resumed":
    case "thinking":
    case "working": {
      const verb =
        effectiveActivity.phase === "resumed"
          ? "resuming"
          : effectiveActivity.phase === "thinking"
            ? "thinking"
            : "working";
      const agentId =
        effectiveActivity.agentId ||
        (targetAgentId && targetAgentId !== "__feedback__" ? targetAgentId : "ux-designer");
      const elapsed = formatElapsedDuration(Math.max(0, nowMs - effectiveActivity.startedAtMs));
      const prefix = `@${agentId} ${verb} · `;
      return {
        cls: "is-working",
        prefix,
        elapsed,
        label: `${prefix}${elapsed}`,
      };
    }
    case "updated":
      return { cls: "is-updated", label: "Updated · Ready for review" };
    case "completed":
      return { cls: "is-updated", label: "Finished turn" };
    case "blocked":
      return { cls: "is-blocked", label: "Needs attention" };
    case "stale":
      return { cls: "is-stale", label: "No recent activity" };
    case "queued":
    case "idle":
    default:
      return { cls: "is-queued", label: "Queued for next turn" };
  }
}

function getCompletionKey(act: MockupAgentActivity): string {
  return `${act.mockupId}:${act.phase}:${act.startedAtMs}:${act.assetUpdatedAtMs ?? act.updatedAtMs}`;
}

export class MockupSessionChat {
  private host: HTMLElement;
  private opts: MockupSessionChatOptions;

  private activeMockup: MockupEntry | null = null;
  private currentProject = "";
  private currentWorkspace = "";
  private preset: ViewportPreset = "desktop-1920";
  private presetLabel: string | null = null;
  private attachViewport = true;
  private pinMode = false;

  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
    mcpAppMode: false,
  };
  private connection: ConnectionState = "connecting";
  private snapshot: SessionSnapshot | null = null;
  private sessions: DiscoveredSessionSummary[] = [];

  private messages: MockupChatMessage[] = [];
  private availableTargets: MockupChatTarget[] = [];
  private serverActivePrompt: PendingHumanPrompt | null = null;
  private serverActivity: MockupAgentActivity | null = null;
  private isStub = false;
  private stubStartedAtMs = 0;
  private dismissedCompletionKey: string | null = null;
  private unreadCount = 0;

  private selectedTargetAgentId: string | null = null; // null = auto, "__feedback__" = FEEDBACK.md only
  private selectedSessionId = "";
  private preferredSessionId = "";
  private userLockedTarget = false;

  private pinnedChips: PinnedChip[] = [];
  private nextChipSeq = 1;
  private hostDeliveredIds = new Set<string>();
  private recentlyResolvedPrompts = new Map<string, number>();

  private sending = false;
  private lastError: string | null = null;
  private mentionMenuOpen = false;
  private mentionActiveIdx = 0;
  private mentionRange: { start: number; end: number } | null = null;
  private mentionCandidates: MockupChatTarget[] = [];

  private inlineCards = new Map<string, MountedQuestionCard>();
  private lastMessagesRenderKey = "";
  private lastTargetsRenderKey = "";
  private lastWorkingRenderKey = "";
  private workingStepsOpen: boolean | null = null;
  private isPaneVisible = true;
  private savedScrollState: { scrollTop: number; wasNearBottom: boolean } | null = null;
  private lastAnnouncedBucket = "";
  private lastRawFeedback = "";
  private copyFlashTimer: number | null = null;
  private elapsedTimer: number | null = null;
  private fetchSeq = 0;

  private chatView: "stream" | "feedback" = "stream";
  private helpGuideOpen = false;
  private feedbackHelpOpen = false;
  private promptDockCollapsed = false;
  private promptDockMaximized = false;
  private promptDockHeight = 240;
  private dockDragging = false;
  private dockDragStartY = 0;
  private dockDragStartH = 240;
  private dockWindowListenersBound = false;

  // Cached DOM refs inside .msc-shell
  private addressEl!: HTMLElement;
  private copyBtn!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private statusTextEl!: HTMLElement;
  private statusElapsedEl!: HTMLElement;
  private targetTriggerEl!: HTMLButtonElement;
  private targetLabelEl!: HTMLElement;
  private targetPopoverEl!: HTMLElement;
  private targetSheetEl!: HTMLDialogElement;
  private targetSheetListEl!: HTMLElement;
  private helpBtnEl!: HTMLButtonElement;
  private helpCalloutEl!: HTMLElement;
  private streamWrapEl!: HTMLElement;
  private streamEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private feedbackViewerEl!: HTMLElement;
  private feedbackPathEl!: HTMLElement;
  private feedbackHelpBtnEl!: HTMLButtonElement;
  private feedbackHelpCalloutEl!: HTMLElement;
  private rawPreEl!: HTMLElement;
  private promptDockEl!: HTMLElement;
  private promptResizerEl!: HTMLElement;
  private dockCollapseBtnEl!: HTMLButtonElement;
  private dockTitleEl!: HTMLElement;
  private dockCountTagEl!: HTMLElement;
  private dockMaximizeBtnEl!: HTMLButtonElement;
  private dockMaxLabelEl!: HTMLElement;
  private promptsSlotEl!: HTMLElement;
  private messagesListEl!: HTMLElement;
  private workingSlotEl!: HTMLElement;
  private formEl!: HTMLFormElement;
  private errorEl!: HTMLElement;
  private chipsRowEl!: HTMLElement;
  private mentionMenuEl!: HTMLElement;
  private inputWrapEl!: HTMLElement;
  private textareaEl!: HTMLTextAreaElement;
  private viewportBtnEl!: HTMLButtonElement;
  private pinBtnEl!: HTMLButtonElement;
  private submitBtnEl!: HTMLButtonElement;

  private closedByFallbackBound = false;

  constructor(host: HTMLElement, opts: MockupSessionChatOptions) {
    this.host = host;
    this.opts = opts;
    this.renderShell();
  }

  public dispose(): void {
    if (this.copyFlashTimer !== null) {
      window.clearTimeout(this.copyFlashTimer);
      this.copyFlashTimer = null;
    }
    this.stopElapsedTimer();
    this.unbindDockWindowListeners();
    this.disposeQuestionCards();
  }

  private unbindDockWindowListeners(): void {
    if (
      this.dockWindowListenersBound &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("pointermove", this.onDockPointerMove);
      window.removeEventListener("pointerup", this.onDockPointerEnd);
      window.removeEventListener("pointercancel", this.onDockPointerEnd);
      window.removeEventListener("resize", this.onDockWindowResize);
      this.dockWindowListenersBound = false;
    }
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private disposeQuestionCards(): void {
    for (const entry of this.inlineCards.values()) {
      entry.card.dispose();
      entry.wrap.remove();
    }
    this.inlineCards.clear();
  }

  private renderShell(): void {
    this.host.innerHTML = `
      <div class="msc-shell">
        <header class="card-head msc-header">
          <div class="msc-header-top">
            <div class="msc-address-group">
              <span class="msc-address-pill" data-msc-address>#mockup/preview</span>
              <button type="button" class="btn-ghost msc-copy-btn"
                data-msc-copy-link aria-label="Copy addressable mockup session link">
                ${mscIcon("copy", 13)}
                <span data-msc-copy-label>Copy Link</span>
              </button>
            </div>
            <span class="msc-status is-queued" data-msc-status>
              <span class="msc-status-dot" aria-hidden="true"></span>
              <span class="msc-status-label">
                <span data-msc-status-text>Queued for next turn</span><span class="msc-status-elapsed" data-msc-status-elapsed hidden></span>
              </span>
            </span>
          </div>

          <div class="msc-header-row2">
            <div class="msc-target-row">
              <span class="msc-target-label">To:</span>
              <button type="button" class="msc-target-btn" data-msc-target-trigger
                aria-expanded="false" aria-controls="msc-target-popover">
                <span class="msc-target-dot" aria-hidden="true"></span>
                <span class="msc-target-name" data-msc-target-label>FEEDBACK.md only</span>
                ${mscIcon("chevron", 13)}
              </button>
              <div id="msc-target-popover" popover="auto" class="msc-target-popover"
                aria-label="Select mockup feedback target"></div>
            </div>

            <div class="msc-header-tools">
              <div class="msc-view-seg" role="tablist" aria-label="Chat view mode">
                <button type="button" role="tab" class="msc-seg-btn" data-msc-chat-view="stream"
                  aria-selected="true" tabindex="0">Stream</button>
                <button type="button" role="tab" class="msc-seg-btn" data-msc-chat-view="feedback"
                  aria-selected="false" tabindex="-1">FEEDBACK.md</button>
              </div>
              <button type="button" class="btn-ghost is-icon msc-help-btn" data-msc-help-toggle
                aria-expanded="false" aria-controls="msc-help-callout"
                aria-label="How Mockups Studio works" title="How Mockups Studio helps you">
                ${mscIcon("help", 14)}
              </button>
            </div>
          </div>
        </header>

        <div class="msc-help-callout" id="msc-help-callout" data-msc-help-callout hidden>
          <div class="msc-help-head">
            <strong>How Mockups Studio helps your workflow</strong>
            <button type="button" class="btn-ghost msc-help-close" data-msc-help-close>Hide</button>
          </div>
          <ul>
            <li><strong>Inspect &amp; Pin:</strong> Click <strong>Inspect</strong> then tap any card or button on the canvas to attach its CSS selector and bounds to your note.</li>
            <li><strong>Live Agent vs Queue:</strong> Message an active <code>@agent</code> for instant edits, or queue notes in <code>FEEDBACK.md</code> for the next turn.</li>
            <li><strong>Verify Fold 7 &amp; Desktop:</strong> Test <strong>390px Cover</strong>, <strong>780px Open</strong>, and <strong>100% Desktop</strong> presets before approving.</li>
          </ul>
        </div>

        <div class="msc-stream-wrap" data-msc-stream-wrap>
          <div class="msc-stream" role="log" aria-live="polite"
            aria-label="Mockup feedback conversation" data-msc-stream>
            <div class="msc-empty" data-msc-empty>
              <p class="msc-empty-title">Start iterating on this mockup</p>
              <p class="muted">Pin an element from the preview or attach a viewport tag, then message an agent or queue notes in <code>FEEDBACK.md</code>.</p>
            </div>

            <div class="msc-messages-list" data-msc-messages></div>
          </div>

          <div class="feedback-viewer" data-msc-feedback-viewer hidden>
            <div class="feedback-viewer-head">
              <span class="mono feedback-viewer-path" data-msc-feedback-path>docs/mockups/preview/FEEDBACK.md</span>
              <div class="feedback-viewer-meta">
                <span class="tech-tag">Durable Log</span>
                <button type="button" class="btn-ghost is-icon msc-help-btn"
                  data-msc-feedback-help-toggle aria-expanded="false"
                  aria-controls="msc-feedback-help-callout"
                  aria-label="About FEEDBACK.md durable log" title="What this helps you do">
                  ${mscIcon("help", 13)}
                </button>
              </div>
            </div>
            <div class="msc-feedback-guide-callout" id="msc-feedback-help-callout"
              data-msc-feedback-help-callout hidden>
              <strong>What this helps you do:</strong> Durable notes stored here stay bound to this mockup file so agents automatically pick up unread feedback on their next turn, even across offline sessions.
            </div>
            <pre class="feedback-log" data-msc-raw-pre></pre>
          </div>

          <section class="sms-prompt-dock" data-msc-prompt-dock aria-label="Pending human review prompt" hidden>
            <div class="prompt-resizer" id="promptResizer" data-msc-prompt-resizer
              role="separator" aria-orientation="horizontal" tabindex="0"
              aria-label="Resize pending prompt dock">
              <span class="prompt-resizer-pill" aria-hidden="true"></span>
            </div>

            <div class="qc-dock-head">
              <button type="button" class="qc-dock-toggle" data-msc-dock-collapse aria-expanded="true">
                <span class="mk-dot is-waiting" aria-hidden="true"></span>
                <span class="qc-dock-agent" data-msc-dock-title>Waiting on you</span>
                <span class="tech-tag is-waiting" data-msc-dock-count>1 question</span>
              </button>
              <button type="button" class="btn-ghost qc-dock-max-btn" data-msc-dock-maximize aria-pressed="false">
                <span data-msc-dock-max-label>Expand</span>
              </button>
            </div>

            <div class="msc-prompts-slot" data-msc-prompts-slot></div>
          </section>

          <div class="msc-working-slot" data-msc-working-slot aria-live="off" hidden></div>
        </div>

        <form class="msc-composer" data-msc-composer novalidate>
          <div class="msc-composer-error" role="alert" hidden data-msc-error></div>
          <div class="msc-chips-row" data-msc-chips hidden></div>
          <div class="msc-mention-menu" role="listbox" id="msc-mention-listbox"
            aria-label="Mention agent target" hidden data-msc-mention-menu></div>

          <div class="msc-input-wrap" data-replicated-value="">
            <label class="visually-hidden" for="mscComposerInput">
              Send feedback or answer mockup prompt
            </label>
            <textarea
              id="mscComposerInput"
              class="msc-textarea"
              data-msc-input
              rows="2"
              aria-autocomplete="list"
              aria-controls="msc-mention-listbox"
              placeholder="Message @agent or leave critique (type @ to target)…"
            ></textarea>
          </div>

          <div class="msc-composer-bar">
            <div class="msc-composer-tools">
              <button type="button" class="btn-ghost msc-toolbar-btn"
                data-msc-attach-viewport aria-pressed="true"
                title="Toggle viewport preset tag on sent message">
                [100% Desktop]
              </button>
              <button type="button" class="btn-ghost msc-toolbar-btn"
                data-msc-pin-toggle aria-pressed="false"
                title="Click element in preview to pin">
                ${mscIcon("inspect", 13)}
                <span>Pin Element</span>
              </button>
            </div>
            <div class="msc-composer-submit">
              <span class="kbd-hint">Enter send · Shift+Enter newline · @ mention</span>
              <button type="submit" class="btn-primary msc-send-btn" data-msc-submit>
                ${mscIcon("send", 13)}
                <span>Send</span>
              </button>
            </div>
          </div>
        </form>

        <dialog class="bottom-sheet-dialog msc-target-sheet" closedby="any"
          aria-labelledby="msc-target-sheet-title" data-msc-target-sheet>
          <div class="sheet-shell">
            <div class="sheet-handle" aria-hidden="true"></div>
            <div class="sheet-head">
              <h1 id="msc-target-sheet-title" class="msc-sheet-h1">Send Feedback To</h1>
              <button type="button" class="sheet-close" data-msc-sheet-close autofocus
                aria-label="Close target selector">${mscIcon("close", 15)}</button>
            </div>
            <div class="sheet-body msc-target-sheet-list" data-msc-target-sheet-list></div>
          </div>
        </dialog>
      </div>
    `;

    this.addressEl = this.host.querySelector("[data-msc-address]")!;
    this.copyBtn = this.host.querySelector("[data-msc-copy-link]")!;
    this.statusEl = this.host.querySelector("[data-msc-status]")!;
    this.statusTextEl = this.host.querySelector("[data-msc-status-text]")!;
    this.statusElapsedEl = this.host.querySelector("[data-msc-status-elapsed]")!;
    this.targetTriggerEl = this.host.querySelector("[data-msc-target-trigger]")!;
    this.targetLabelEl = this.host.querySelector("[data-msc-target-label]")!;
    this.targetPopoverEl = this.host.querySelector("#msc-target-popover")!;
    this.targetSheetEl = this.host.querySelector("[data-msc-target-sheet]")!;
    this.targetSheetListEl = this.host.querySelector("[data-msc-target-sheet-list]")!;
    this.helpBtnEl = this.host.querySelector("[data-msc-help-toggle]")!;
    this.helpCalloutEl = this.host.querySelector("[data-msc-help-callout]")!;
    this.streamWrapEl = this.host.querySelector("[data-msc-stream-wrap]")!;
    this.streamEl = this.host.querySelector("[data-msc-stream]")!;
    this.emptyEl = this.host.querySelector("[data-msc-empty]")!;
    this.feedbackViewerEl = this.host.querySelector("[data-msc-feedback-viewer]")!;
    this.feedbackPathEl = this.host.querySelector("[data-msc-feedback-path]")!;
    this.feedbackHelpBtnEl = this.host.querySelector("[data-msc-feedback-help-toggle]")!;
    this.feedbackHelpCalloutEl = this.host.querySelector("[data-msc-feedback-help-callout]")!;
    this.rawPreEl = this.host.querySelector("[data-msc-raw-pre]")!;
    this.promptDockEl = this.host.querySelector("[data-msc-prompt-dock]")!;
    this.promptResizerEl = this.host.querySelector("[data-msc-prompt-resizer]")!;
    this.dockCollapseBtnEl = this.host.querySelector("[data-msc-dock-collapse]")!;
    this.dockTitleEl = this.host.querySelector("[data-msc-dock-title]")!;
    this.dockCountTagEl = this.host.querySelector("[data-msc-dock-count]")!;
    this.dockMaximizeBtnEl = this.host.querySelector("[data-msc-dock-maximize]")!;
    this.dockMaxLabelEl = this.host.querySelector("[data-msc-dock-max-label]")!;
    this.promptsSlotEl = this.host.querySelector("[data-msc-prompts-slot]")!;
    this.messagesListEl = this.host.querySelector("[data-msc-messages]")!;
    this.workingSlotEl = this.host.querySelector("[data-msc-working-slot]")!;
    this.formEl = this.host.querySelector("[data-msc-composer]")!;
    this.errorEl = this.host.querySelector("[data-msc-error]")!;
    this.chipsRowEl = this.host.querySelector("[data-msc-chips]")!;
    this.mentionMenuEl = this.host.querySelector("[data-msc-mention-menu]")!;
    this.inputWrapEl = this.host.querySelector(".msc-input-wrap")!;
    this.textareaEl = this.host.querySelector("[data-msc-input]")!;
    this.viewportBtnEl = this.host.querySelector("[data-msc-attach-viewport]")!;
    this.pinBtnEl = this.host.querySelector("[data-msc-pin-toggle]")!;
    this.submitBtnEl = this.host.querySelector("[data-msc-submit]")!;

    this.bindEvents();
  }

  private bindEvents(): void {
    this.copyBtn.addEventListener("click", () => {
      this.opts.onCopyLink();
    });

    this.targetTriggerEl.addEventListener("click", () => {
      this.openTargetPicker();
    });

    this.host.querySelector("[data-msc-sheet-close]")?.addEventListener("click", () => {
      this.targetSheetEl.close();
    });

    this.targetSheetEl.addEventListener("close", () => {
      this.targetTriggerEl.setAttribute("aria-expanded", "false");
    });

    this.targetPopoverEl.addEventListener("toggle", (ev) => {
      const open = (ev as Event & { newState?: string }).newState === "open";
      this.targetTriggerEl.setAttribute("aria-expanded", open ? "true" : "false");
    });

    if (!this.closedByFallbackBound && typeof HTMLDialogElement !== "undefined") {
      this.closedByFallbackBound = true;
      if (!("closedBy" in HTMLDialogElement.prototype)) {
        const outside = (e: PointerEvent, dlg: HTMLDialogElement) => {
          const r = dlg.getBoundingClientRect();
          return (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          );
        };
        let pressedOutside = false;
        this.targetSheetEl.addEventListener("pointerdown", (e) => {
          pressedOutside = e.target === this.targetSheetEl && outside(e, this.targetSheetEl);
        });
        this.targetSheetEl.addEventListener("pointerup", (e) => {
          if (pressedOutside && e.target === this.targetSheetEl && outside(e, this.targetSheetEl)) {
            this.targetSheetEl.close();
          }
          pressedOutside = false;
        });
      }
    }

    const handleTargetOptionClick = (container: HTMLElement) => {
      container.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
          "[data-msc-pick-target]"
        );
        if (!btn) return;
        const agentId = btn.dataset.mscPickTarget ?? "";
        const sessionId = btn.dataset.mscPickSession ?? "";
        this.userLockedTarget = true;
        this.preferredSessionId = "";
        this.selectedTargetAgentId = agentId || null;
        this.selectedSessionId = sessionId;
        this.opts.onTargetSessionChange(sessionId);
        this.closeTargetPicker();
        this.refreshTargetUi();
        this.refreshStatusPill();
      });
    };
    handleTargetOptionClick(this.targetPopoverEl);
    handleTargetOptionClick(this.targetSheetListEl);

    this.viewportBtnEl.addEventListener("click", () => {
      this.attachViewport = !this.attachViewport;
      this.refreshToolbarState();
    });

    this.pinBtnEl.addEventListener("click", () => {
      this.opts.onRequestPinToggle();
    });

    this.chipsRowEl.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        "[data-remove-chip]"
      );
      if (!btn) return;
      const chipId = btn.dataset.removeChip;
      if (!chipId) return;
      this.pinnedChips = this.pinnedChips.filter((c) => c.chipId !== chipId);
      this.renderChips();
    });

    this.errorEl.addEventListener("click", (e) => {
      const retryBtn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        "[data-msc-retry-send]"
      );
      if (retryBtn) {
        this.formEl.requestSubmit();
      }
    });

    // @mention listbox click
    this.mentionMenuEl.addEventListener("click", (e) => {
      const opt = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        "[data-mention-agent]"
      );
      if (!opt) return;
      const agentId = opt.dataset.mentionAgent ?? "";
      const sessionId = opt.dataset.mentionSession ?? "";
      if (agentId) {
        this.applyMentionSelection(agentId, sessionId);
      }
    });

    const supportsFieldSizing =
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("field-sizing", "content");

    this.textareaEl.addEventListener("input", () => {
      if (!supportsFieldSizing) {
        this.inputWrapEl.dataset.replicatedValue = this.textareaEl.value;
      }
      this.updateMentionAutocomplete();
    });

    // IME-safe Enter-to-submit + @mention keyboard contract
    this.textareaEl.addEventListener("keydown", (event) => {
      if (this.mentionMenuOpen && this.mentionCandidates.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          this.mentionActiveIdx = (this.mentionActiveIdx + 1) % this.mentionCandidates.length;
          this.renderMentionMenu();
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          this.mentionActiveIdx =
            (this.mentionActiveIdx - 1 + this.mentionCandidates.length) %
            this.mentionCandidates.length;
          this.renderMentionMenu();
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          if (event.isComposing || event.keyCode === 229) return;
          const chosen = this.mentionCandidates[this.mentionActiveIdx];
          if (chosen) {
            this.applyMentionSelection(chosen.agentId, chosen.sessionId ?? "");
          }
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          this.closeMentionMenu();
          return;
        }
      }

      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (event.isComposing || event.keyCode === 229) return;
        this.formEl.requestSubmit();
      }
    });

    this.formEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.handleSubmitComposer();
    });

    // Stream | FEEDBACK.md segmented view tabs
    const viewTabBtns = Array.from(
      this.host.querySelectorAll<HTMLButtonElement>("[data-msc-chat-view]")
    );
    viewTabBtns.forEach((btn, idx) => {
      btn.addEventListener("click", () => {
        const nextView = btn.dataset.mscChatView as "stream" | "feedback" | undefined;
        if (!nextView || nextView === this.chatView) return;
        this.setChatView(nextView);
      });
      btn.addEventListener("keydown", (e) => {
        if (viewTabBtns.length <= 1) return;
        let nextIdx: number | null = null;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % viewTabBtns.length;
        else if (e.key === "ArrowLeft")
          nextIdx = (idx - 1 + viewTabBtns.length) % viewTabBtns.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = viewTabBtns.length - 1;
        if (nextIdx === null) return;
        e.preventDefault();
        const nextBtn = viewTabBtns[nextIdx]!;
        const nextView = nextBtn.dataset.mscChatView as "stream" | "feedback" | undefined;
        if (nextView) this.setChatView(nextView);
        nextBtn.focus();
      });
    });

    // Hidden-by-default workflow help callout
    this.helpBtnEl?.addEventListener("click", () => {
      this.helpGuideOpen = !this.helpGuideOpen;
      if (this.helpCalloutEl) this.helpCalloutEl.hidden = !this.helpGuideOpen;
      this.helpBtnEl.setAttribute("aria-expanded", this.helpGuideOpen ? "true" : "false");
    });

    this.host.querySelector("[data-msc-help-close]")?.addEventListener("click", () => {
      this.helpGuideOpen = false;
      if (this.helpCalloutEl) this.helpCalloutEl.hidden = true;
      this.helpBtnEl?.setAttribute("aria-expanded", "false");
      this.helpBtnEl?.focus();
    });

    // Hidden-by-default FEEDBACK.md "What this helps you do" callout
    this.feedbackHelpBtnEl?.addEventListener("click", () => {
      this.feedbackHelpOpen = !this.feedbackHelpOpen;
      if (this.feedbackHelpCalloutEl) {
        this.feedbackHelpCalloutEl.hidden = !this.feedbackHelpOpen;
      }
      this.feedbackHelpBtnEl.setAttribute(
        "aria-expanded",
        this.feedbackHelpOpen ? "true" : "false"
      );
    });

    // Docked QuestionCard collapse / maximize / vertical resizer
    this.dockCollapseBtnEl?.addEventListener("click", () => {
      this.promptDockCollapsed = !this.promptDockCollapsed;
      if (this.promptDockCollapsed) {
        this.promptDockMaximized = false;
      }
      this.syncPromptDockLayout();
    });

    this.dockMaximizeBtnEl?.addEventListener("click", () => {
      this.promptDockCollapsed = false;
      this.promptDockMaximized = !this.promptDockMaximized;
      this.syncPromptDockLayout();
    });

    this.promptResizerEl?.addEventListener("pointerdown", (e: PointerEvent) => {
      e.preventDefault();
      this.dockDragging = true;
      this.promptDockCollapsed = false;
      this.promptDockMaximized = false;
      this.dockDragStartY = e.clientY;
      this.dockDragStartH =
        this.promptDockEl?.getBoundingClientRect?.().height || this.promptDockHeight;
      this.promptResizerEl.setAttribute("data-dragging", "true");
      try {
        this.promptResizerEl.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore in synthetic test environments
      }
    });

    this.promptResizerEl?.addEventListener("dblclick", () => {
      this.promptDockCollapsed = false;
      this.promptDockMaximized = !this.promptDockMaximized;
      this.syncPromptDockLayout();
    });

    this.promptResizerEl?.addEventListener("keydown", (e: KeyboardEvent) => {
      const { minH, maxH } = this.getPromptDockBounds();
      const step = e.shiftKey ? 56 : 20;
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.promptDockCollapsed = false;
        this.promptDockMaximized = false;
        this.promptDockHeight = Math.min(maxH, this.promptDockHeight + step);
        this.syncPromptDockLayout();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.promptDockCollapsed = false;
        this.promptDockMaximized = false;
        this.promptDockHeight = Math.max(minH, this.promptDockHeight - step);
        this.syncPromptDockLayout();
      } else if (e.key === "Home") {
        e.preventDefault();
        this.promptDockCollapsed = false;
        this.promptDockMaximized = true;
        this.syncPromptDockLayout();
      } else if (e.key === "End") {
        e.preventDefault();
        this.promptDockCollapsed = false;
        this.promptDockMaximized = false;
        this.promptDockHeight = 240;
        this.syncPromptDockLayout();
      }
    });

    if (
      !this.dockWindowListenersBound &&
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      this.dockWindowListenersBound = true;
      window.addEventListener("pointermove", this.onDockPointerMove);
      window.addEventListener("pointerup", this.onDockPointerEnd);
      window.addEventListener("pointercancel", this.onDockPointerEnd);
      window.addEventListener("resize", this.onDockWindowResize);
    }
  }

  private onDockPointerMove = (e: PointerEvent): void => {
    if (!this.dockDragging) return;
    const dy = this.dockDragStartY - e.clientY;
    const { minH, maxH } = this.getPromptDockBounds();
    this.promptDockHeight = Math.max(minH, Math.min(maxH, Math.round(this.dockDragStartH + dy)));
    this.syncPromptDockLayout();
  };

  private onDockPointerEnd = (): void => {
    if (!this.dockDragging) return;
    this.dockDragging = false;
    this.promptResizerEl?.removeAttribute("data-dragging");
  };

  private onDockWindowResize = (): void => {
    this.syncPromptDockLayout();
  };

  private setChatView(view: "stream" | "feedback"): void {
    this.chatView = view;
    this.host.querySelectorAll<HTMLButtonElement>("[data-msc-chat-view]").forEach((btn) => {
      const sel = btn.dataset.mscChatView === view;
      btn.setAttribute("aria-selected", sel ? "true" : "false");
      btn.tabIndex = sel ? 0 : -1;
    });
    if (this.streamEl) this.streamEl.hidden = view !== "stream";
    if (this.feedbackViewerEl) this.feedbackViewerEl.hidden = view !== "feedback";
    if (view === "stream" && this.workingSlotEl) {
      this.workingSlotEl.hidden = !this.hasVisibleWorkingCard();
    } else if (this.workingSlotEl) {
      this.workingSlotEl.hidden = true;
    }
    this.syncStreamWrapState();
    this.syncPromptDockLayout();
  }

  private syncStreamWrapState(): void {
    if (!this.streamWrapEl) return;
    const hasWorking = Boolean(this.workingSlotEl && !this.workingSlotEl.hidden);
    const hasPromptDock = Boolean(this.promptDockEl && !this.promptDockEl.hidden);
    this.streamWrapEl.setAttribute?.("data-has-working", hasWorking ? "true" : "false");
    this.streamWrapEl.setAttribute?.("data-has-prompt-dock", hasPromptDock ? "true" : "false");
  }

  private getPromptDockBounds(): { minH: number; maxH: number } {
    const wrapRect = this.streamWrapEl?.getBoundingClientRect?.();
    const wrapH = wrapRect && wrapRect.height > 0 ? wrapRect.height : 420;
    const workingVisible = Boolean(this.workingSlotEl && !this.workingSlotEl.hidden);
    const streamMinH = workingVisible && wrapH <= 420 ? 36 : 76;
    const measuredWorkingH = workingVisible
      ? Math.round(this.workingSlotEl?.getBoundingClientRect?.().height || 0)
      : 0;
    const workingSlotReserve = workingVisible
      ? Math.min(Math.round(wrapH * 0.36), Math.max(88, measuredWorkingH || 112))
      : 0;
    const minH = Math.min(132, Math.max(88, Math.round(wrapH * 0.32)));
    const available = Math.max(minH, wrapH - streamMinH - workingSlotReserve);
    const maxH = Math.max(minH, Math.min(Math.round(wrapH * 0.84), available));
    return { minH, maxH };
  }

  private syncPromptDockLayout(): void {
    const dock = this.promptDockEl;
    const resizer = this.promptResizerEl;
    if (!dock || dock.hidden) return;
    dock.classList?.toggle("is-collapsed", this.promptDockCollapsed);
    this.dockCollapseBtnEl?.setAttribute(
      "aria-expanded",
      this.promptDockCollapsed ? "false" : "true"
    );

    const { minH, maxH } = this.getPromptDockBounds();
    const h = this.promptDockMaximized
      ? maxH
      : Math.max(minH, Math.min(maxH, this.promptDockHeight));
    dock.style?.setProperty?.("--prompt-dock-h", `${h}px`);
    resizer?.setAttribute("aria-valuemin", String(minH));
    resizer?.setAttribute("aria-valuemax", String(maxH));
    resizer?.setAttribute("aria-valuenow", String(h));
    const isExpandedMax = this.promptDockMaximized && !this.promptDockCollapsed;
    this.dockMaximizeBtnEl?.setAttribute("aria-pressed", isExpandedMax ? "true" : "false");
    if (this.dockMaxLabelEl) {
      this.dockMaxLabelEl.textContent = isExpandedMax ? "Restore" : "Expand";
    }
  }

  public setScopeAndContext(ctx: {
    project: string;
    workspace: string;
    embedScope: EmbedScope;
    connection: ConnectionState;
    snapshot: SessionSnapshot | null;
    sessions: DiscoveredSessionSummary[];
  }): void {
    this.currentProject = ctx.project;
    this.currentWorkspace = ctx.workspace;
    this.embedScope = ctx.embedScope;
    this.connection = ctx.connection;
    this.snapshot = ctx.snapshot;
    this.sessions = ctx.sessions;
    this.serverActivity = this.scopeActivity(this.serverActivity);
    if (this.activeMockup && this.activeMockup.activity !== undefined) {
      this.activeMockup.activity = this.serverActivity;
    }
    this.resolveAutoTarget();
    this.refreshAllUi();
  }

  public setViewportPreset(preset: ViewportPreset, label?: string): void {
    this.preset = preset;
    this.presetLabel = label?.trim() || null;
    this.refreshToolbarState();
  }

  public setPinMode(active: boolean): void {
    this.pinMode = active;
    this.refreshToolbarState();
  }

  public addPinnedElement(ctx: MockupElementContext, focusInput = false): void {
    this.pinnedChips.push({
      chipId: `el-${this.nextChipSeq++}`,
      context: ctx,
    });
    this.renderChips();
    if (focusInput) {
      this.textareaEl.focus();
    }
  }

  public flashCopyLinkSuccess(): void {
    if (this.copyFlashTimer !== null) {
      window.clearTimeout(this.copyFlashTimer);
    }
    this.copyBtn.setAttribute("data-copied", "true");
    this.copyBtn.innerHTML = `${mscIcon("check", 13)}<span data-msc-copy-label>Copied</span>`;
    this.copyFlashTimer = window.setTimeout(() => {
      this.copyFlashTimer = null;
      this.copyBtn.removeAttribute("data-copied");
      this.copyBtn.innerHTML = `${mscIcon("copy", 13)}<span data-msc-copy-label>Copy Link</span>`;
    }, 2200);
  }

  public getBoundSessionId(): string {
    return this.selectedSessionId;
  }

  public getUnreadOrPendingCount(): number {
    const hasPending = this.getMatchingPrompts().length > 0 ? 1 : 0;
    return Math.max(hasPending, this.unreadCount);
  }

  public focusComposer(): void {
    this.textareaEl.focus();
  }

  public getStreamScrollTop(): number {
    return this.streamEl?.scrollTop ?? 0;
  }

  public setStreamScrollTop(top: number): void {
    if (this.streamEl && Number.isFinite(top) && top >= 0) {
      this.streamEl.scrollTop = top;
    }
  }

  public onBeforeHide(): void {
    if (!this.isPaneVisible) return;
    const hasLayout =
      this.streamEl.clientHeight > 0 ||
      this.streamEl.scrollHeight > 0 ||
      this.streamEl.scrollTop > 0;
    const wasNearBottom = hasLayout
      ? this.streamEl.scrollHeight - this.streamEl.scrollTop - this.streamEl.clientHeight < 72
      : true;
    this.savedScrollState = {
      scrollTop: this.streamEl.scrollTop,
      wasNearBottom,
    };
    this.isPaneVisible = false;
  }

  public onAfterShow(): void {
    this.isPaneVisible = true;
    this.syncPromptDockLayout();
    const saved = this.savedScrollState;
    this.savedScrollState = null;
    if (!saved) return;
    const applyRestore = () => {
      if (!this.isPaneVisible || !this.streamEl) return;
      this.streamEl.scrollTop = saved.wasNearBottom
        ? this.streamEl.scrollHeight
        : saved.scrollTop;
    };
    applyRestore();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(applyRestore);
    }
  }

  public setVisible(visible: boolean): void {
    if (visible) {
      this.onAfterShow();
    } else {
      this.onBeforeHide();
    }
  }

  private isStreamNearBottom(threshold = 72): boolean {
    if (!this.isPaneVisible) {
      return this.savedScrollState?.wasNearBottom ?? true;
    }
    return (
      this.streamEl.scrollHeight - this.streamEl.scrollTop - this.streamEl.clientHeight < threshold
    );
  }

  public hasPendingPrompts(): boolean {
    return this.getMatchingPrompts().length > 0;
  }

  private scopeActivity(
    activity: MockupAgentActivity | null | undefined
  ): MockupAgentActivity | null {
    if (!activity) return null;
    if (
      this.embedScope.embedMode &&
      !isIdeAllowedInEmbed(activity.ide, this.embedScope.lockedIde)
    ) {
      return null;
    }
    if (
      this.embedScope.embedMode &&
      activity.dispatcher &&
      !isIdeAllowedInEmbed(activity.dispatcher.ide, this.embedScope.lockedIde)
    ) {
      return { ...activity, dispatcher: undefined };
    }
    return activity;
  }

  public setLiveActivity(activity: MockupAgentActivity | null): void {
    const scoped = this.scopeActivity(activity);
    this.serverActivity = scoped;
    if (this.activeMockup) {
      this.activeMockup.activity = scoped;
    }
    if (scoped?.active) {
      this.dismissedCompletionKey = null;
    }
    this.refreshLiveActivityUi(true);
  }

  public clearServerActivePrompt(): void {
    if (!this.serverActivePrompt) return;
    this.serverActivePrompt = null;
    if (this.activeMockup) {
      this.activeMockup.active_prompt = null;
    }
    this.reconcilePrompts();
    this.refreshLiveActivityUi(false);
    this.opts.onUnreadCountChange(this.getUnreadOrPendingCount());
  }

  public setIsStub(isStub: boolean): void {
    const next = Boolean(isStub);
    const prev = this.isStub;
    this.isStub = next;
    if (this.activeMockup) {
      this.activeMockup.is_stub = next;
    }
    if (next && !prev) {
      this.stubStartedAtMs = Date.now();
    } else if (!next) {
      this.stubStartedAtMs = 0;
    }
    this.refreshLiveActivityUi(false);
  }

  public isAgentActivelyWorking(): boolean {
    return Boolean(this.getEffectiveActivity()?.active);
  }

  public async setActiveMockup(
    mockup: MockupEntry | null,
    opts?: { urlSessionId?: string; skipFetch?: boolean; isStub?: boolean }
  ): Promise<void> {
    const changed = mockup?.id !== this.activeMockup?.id;
    this.activeMockup = mockup;
    if (changed) {
      this.stopElapsedTimer();
      this.lastError = null;
      this.errorEl.hidden = true;
      this.userLockedTarget = false;
      this.selectedTargetAgentId = null;
      this.preferredSessionId = (opts?.urlSessionId ?? "").trim();
      this.selectedSessionId = this.preferredSessionId;
      this.messages = mockup?.chat_messages ?? [];
      this.serverActivePrompt = mockup?.active_prompt ?? null;
      this.serverActivity = this.scopeActivity(mockup?.activity);
      this.isStub = opts?.isStub !== undefined ? Boolean(opts.isStub) : Boolean(mockup?.is_stub);
      this.stubStartedAtMs = this.isStub ? Date.now() : 0;
      this.dismissedCompletionKey = null;
      this.unreadCount = mockup?.unread_count ?? 0;
      this.lastMessagesRenderKey = "";
      this.lastTargetsRenderKey = "";
      this.lastWorkingRenderKey = "";
      this.workingStepsOpen = null;
      this.promptDockCollapsed = false;
      this.promptDockMaximized = false;
      this.savedScrollState = this.isPaneVisible
        ? null
        : { scrollTop: 0, wasNearBottom: true };
      this.disposeQuestionCards();
    } else if (mockup) {
      if (opts?.urlSessionId?.trim()) {
        this.preferredSessionId = opts.urlSessionId.trim();
        this.selectedSessionId = this.preferredSessionId;
        this.userLockedTarget = false;
      }
      if (mockup.chat_messages) this.messages = mockup.chat_messages;
      if (mockup.active_prompt !== undefined) this.serverActivePrompt = mockup.active_prompt;
      if (mockup.activity !== undefined) this.serverActivity = this.scopeActivity(mockup.activity);
      if (opts?.isStub !== undefined || mockup.is_stub !== undefined) {
        const nextStub = opts?.isStub !== undefined ? Boolean(opts.isStub) : Boolean(mockup.is_stub);
        if (nextStub && !this.isStub) this.stubStartedAtMs = Date.now();
        else if (!nextStub) this.stubStartedAtMs = 0;
        this.isStub = nextStub;
      }
      if (typeof mockup.unread_count === "number") this.unreadCount = mockup.unread_count;
    }

    this.resolveAutoTarget();
    if (changed) {
      this.lastAnnouncedBucket = this.getAnnouncementBucket(this.getEffectiveActivity());
    }
    this.refreshAllUi(false);

    if (mockup && !opts?.skipFetch) {
      await this.refreshChatFromServer();
    }
  }

  public async refreshChatFromServer(): Promise<void> {
    const active = this.activeMockup;
    if (!active) return;
    const seq = ++this.fetchSeq;
    const scopedIde =
      this.embedScope.embedMode && this.embedScope.lockedIde
        ? this.embedScope.lockedIde
        : undefined;
    try {
      const res = await fetchMockupChat({
        id: active.id,
        project: this.currentProject || active.projectId || undefined,
        workspace: this.currentWorkspace || undefined,
        ...(scopedIde ? { ide: scopedIde } : {}),
      });
      if (seq !== this.fetchSeq || this.activeMockup?.id !== active.id) return;
      this.messages = res.messages;
      this.availableTargets = res.availableTargets;
      this.serverActivePrompt = res.activePrompt;
      this.unreadCount = res.unreadCount;
      if (res.activity !== undefined) {
        const nextAct = this.scopeActivity(res.activity);
        if (!shouldKeepOptimisticResumed(this.serverActivity, nextAct)) {
          this.serverActivity = nextAct;
        }
      }
      if (res.mockup) {
        this.activeMockup = { ...active, ...res.mockup };
        if (res.activity === undefined && res.mockup.activity !== undefined) {
          this.serverActivity = this.scopeActivity(res.mockup.activity);
        }
        if (res.mockup.is_stub !== undefined) {
          const nextStub = Boolean(res.mockup.is_stub);
          if (nextStub && !this.isStub) this.stubStartedAtMs = Date.now();
          else if (!nextStub) this.stubStartedAtMs = 0;
          this.isStub = nextStub;
        }
      }
      if (this.activeMockup) {
        this.activeMockup.activity = this.serverActivity;
      }
      this.resolveAutoTarget();
      this.refreshAllUi(true);
    } catch {
      // Non-fatal: keep existing messages + fallback FEEDBACK.md parsing
    }
  }

  private getScopedTargets(): MockupChatTarget[] {
    return mergeScopedTargets({
      availableTargets: this.availableTargets,
      sessions: this.sessions,
      snapshot: this.snapshot,
      embedScope: this.embedScope,
    });
  }

  private getMatchingPrompts(): PendingHumanPrompt[] {
    const active = this.activeMockup;
    if (!active) return [];
    const now = Date.now();
    for (const [id, exp] of this.recentlyResolvedPrompts.entries()) {
      if (exp <= now) this.recentlyResolvedPrompts.delete(id);
    }

    const slug = (active.slug || "").toLowerCase();
    const rel = (active.relPath || "").toLowerCase();
    const activeIdLow = active.id.toLowerCase();
    const candidates = new Map<
      string,
      { prompt: PendingHumanPrompt; explicit: boolean; tsMs: number; fromServer: boolean }
    >();

    const srv = this.serverActivePrompt;
    if (
      srv &&
      (!srv.status || srv.status === "pending") &&
      !srv.supersededBy &&
      !this.recentlyResolvedPrompts.has(srv.id) &&
      isPromptAllowedInEmbed(srv, this.embedScope)
    ) {
      const sMockId = (srv.mockupId ?? "").trim().toLowerCase();
      const sSlug = (srv.mockupSlug ?? "").trim().toLowerCase();
      const matchesCanonical = !sMockId || !activeIdLow || sMockId === activeIdLow;
      const matchesSlug = !sMockId && Boolean(slug && sSlug && sSlug === slug);
      if (
        matchesCanonical &&
        (Boolean(sMockId && activeIdLow) || matchesSlug || (!sMockId && !sSlug))
      ) {
        const explicit =
          (!sMockId && !sSlug) ||
          (Boolean(sMockId) && sMockId === activeIdLow) ||
          matchesSlug;
        candidates.set(srv.id, {
          prompt: srv,
          explicit,
          tsMs: srv.ts ? Date.parse(srv.ts) || 0 : 0,
          fromServer: true,
        });
      }
    }

    const snapPrompts = this.snapshot?.pendingPrompts ?? [];
    for (const p of snapPrompts) {
      if (p.status && p.status !== "pending") continue;
      if (p.supersededBy) continue;
      if (this.recentlyResolvedPrompts.has(p.id)) continue;
      if (!isPromptAllowedInEmbed(p, this.embedScope)) continue;
      const pMockId = (p.mockupId ?? "").trim().toLowerCase();
      const pSlug = (p.mockupSlug ?? "").trim().toLowerCase();
      const hay = `${p.title} ${p.summary ?? ""}`.toLowerCase();
      const matchesExplicit =
        pMockId && activeIdLow
          ? pMockId === activeIdLow
          : Boolean(slug) && Boolean(pSlug) && pSlug === slug;
      const matchesHeuristic =
        !pMockId &&
        (!pSlug || pSlug === slug) &&
        Boolean(slug && (hay.includes(slug) || (rel && hay.includes(rel))));
      if (matchesExplicit || matchesHeuristic) {
        const prev = candidates.get(p.id);
        const tsMs = p.ts ? Date.parse(p.ts) || 0 : 0;
        if (!prev || (!prev.explicit && matchesExplicit)) {
          candidates.set(p.id, {
            prompt: p,
            explicit: matchesExplicit,
            tsMs: Math.max(tsMs, prev?.tsMs ?? 0),
            fromServer: Boolean(prev?.fromServer),
          });
        }
      }
    }

    const ordered = Array.from(candidates.values()).sort((a, b) => {
      if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
      if (b.tsMs !== a.tsMs) return b.tsMs - a.tsMs;
      if (a.fromServer !== b.fromServer) return a.fromServer ? -1 : 1;
      return 0;
    });

    return ordered.length > 0 ? [ordered[0]!.prompt] : [];
  }

  private resolveAutoTarget(): void {
    const targets = this.getScopedTargets();
    if (this.userLockedTarget) {
      if (this.selectedTargetAgentId === "__feedback__") return;
      if (
        this.selectedTargetAgentId &&
        targets.some((t) => t.agentId === this.selectedTargetAgentId)
      ) {
        return;
      }
    }

    // 1. Explicit URL ?session=<sid> deep-link
    if (this.preferredSessionId) {
      const prefTarget = targets.find((t) => t.sessionId === this.preferredSessionId);
      if (prefTarget) {
        this.selectedTargetAgentId = prefTarget.agentId;
        this.selectedSessionId = prefTarget.sessionId ?? this.preferredSessionId;
        return;
      }
      const prompts = this.getMatchingPrompts();
      const prefPrompt = prompts.find((p) => p.sessionId === this.preferredSessionId);
      if (prefPrompt) {
        this.selectedTargetAgentId = prefPrompt.agentId;
        this.selectedSessionId = prefPrompt.sessionId ?? this.preferredSessionId;
        return;
      }
      const fallbackAgent =
        targets.find((t) => t.agentId === "ux-designer") ??
        targets[0]?.agentId ??
        "__feedback__";
      this.selectedTargetAgentId = typeof fallbackAgent === "string" ? fallbackAgent : fallbackAgent.agentId;
      this.selectedSessionId = this.preferredSessionId;
      return;
    }

    // 2. Matching active prompt
    const prompts = this.getMatchingPrompts();
    if (prompts.length > 0) {
      const p = prompts[0]!;
      this.selectedTargetAgentId = p.agentId;
      this.selectedSessionId = p.sessionId || this.selectedSessionId;
      return;
    }

    // 3. Active worker from serverActivity before heuristic role guesses
    if (this.serverActivity?.active && this.serverActivity.agentId) {
      const actId = this.serverActivity.agentId;
      const actTarget = targets.find(
        (t) => t.agentId.toLowerCase() === actId.toLowerCase()
      );
      if (actTarget) {
        this.selectedTargetAgentId = actTarget.agentId;
        this.selectedSessionId =
          actTarget.sessionId || this.serverActivity.sessionId || this.selectedSessionId;
        return;
      }
      if (
        !this.embedScope.embedMode ||
        isIdeAllowedInEmbed(this.serverActivity.ide, this.embedScope.lockedIde)
      ) {
        this.selectedTargetAgentId = actId;
        this.selectedSessionId =
          this.serverActivity.sessionId || this.selectedSessionId;
        return;
      }
    }

    // 4. Most recent active session / UX or Frontend agent
    const liveDesigner = targets.find(
      (t) =>
        t.sessionId &&
        (t.agentId === "ux-designer" || t.agentId === "frontend-engineer")
    );
    if (liveDesigner) {
      this.selectedTargetAgentId = liveDesigner.agentId;
      this.selectedSessionId = liveDesigner.sessionId || "";
      return;
    }

    const anyLive = targets.find((t) => Boolean(t.sessionId));
    if (anyLive) {
      this.selectedTargetAgentId = anyLive.agentId;
      this.selectedSessionId = anyLive.sessionId || "";
      return;
    }

    const rosterDesigner = targets.find((t) => t.agentId === "ux-designer") ?? targets[0];
    if (rosterDesigner) {
      this.selectedTargetAgentId = rosterDesigner.agentId;
      this.selectedSessionId = rosterDesigner.sessionId || this.activeMockup?.last_session_id || "";
      return;
    }

    this.selectedTargetAgentId = "__feedback__";
    this.selectedSessionId = "";
  }

  private getEffectiveActivity(): MockupAgentActivity | null {
    const prompts = this.getMatchingPrompts();
    const scopedServer = this.scopeActivity(this.serverActivity);
    const scopedSnapshot =
      this.embedScope.embedMode && this.snapshot
        ? isIdeAllowedInEmbed(this.snapshot.ide, this.embedScope.lockedIde)
          ? {
              ...this.snapshot,
              agents: (this.snapshot.agents ?? []).filter((a) =>
                isIdeAllowedInEmbed(a.ide, this.embedScope.lockedIde)
              ),
            }
          : null
        : this.snapshot;
    const resolved = resolveEffectiveActivity(
      scopedServer,
      scopedSnapshot,
      prompts[0] ?? null,
      this.selectedTargetAgentId,
      Date.now(),
      this.isStub
        ? {
            isStub: true,
            mockupId: this.activeMockup?.id,
            slug: this.activeMockup?.slug || this.activeMockup?.fileName,
            startedAtMs: this.stubStartedAtMs || undefined,
            sessionId: this.selectedSessionId || undefined,
            ide:
              this.embedScope.embedMode && this.embedScope.lockedIde
                ? this.embedScope.lockedIde
                : undefined,
          }
        : undefined
    );
    return this.scopeActivity(resolved);
  }

  private getAnnouncementBucket(effective: MockupAgentActivity | null): string {
    if (!effective) return "";
    switch (effective.phase) {
      case "resumed":
      case "thinking":
      case "working":
        return "working";
      case "updated":
        return "updated";
      case "completed":
        return "completed";
      case "waiting":
        return "waiting";
      case "blocked":
        return "blocked";
      case "stale":
        return "stale";
      default:
        return "";
    }
  }

  private maybeAnnouncePhaseTransition(effective: MockupAgentActivity | null): void {
    const bucket = this.getAnnouncementBucket(effective);
    if (!bucket || bucket === this.lastAnnouncedBucket) {
      if (!bucket) this.lastAnnouncedBucket = "";
      return;
    }
    this.lastAnnouncedBucket = bucket;
    const slug =
      effective?.slug || this.activeMockup?.slug || this.activeMockup?.fileName || "mockup";
    const agent = effective?.agentId ? `@${effective.agentId}` : "Agent";
    if (bucket === "working") {
      this.opts.onAnnounce(`${agent} started working on ${slug}`);
    } else if (bucket === "updated") {
      this.opts.onAnnounce(`Updated preview for ${slug}. Ready for review.`);
    } else if (bucket === "completed") {
      this.opts.onAnnounce(`${agent} finished turn on ${slug}`);
    } else if (bucket === "waiting") {
      this.opts.onAnnounce(`${agent} is waiting for your reply on ${slug}`);
    } else if (bucket === "blocked") {
      this.opts.onAnnounce(`${agent} needs attention on ${slug}`);
    } else if (bucket === "stale") {
      this.opts.onAnnounce(`No recent activity from ${agent} on ${slug}`);
    }
  }

  private getScopedDispatcher(effective: MockupAgentActivity | null): MockupDispatcherState | null {
    const disp = effective?.dispatcher;
    if (!disp || disp.state === "idle") return null;
    if (
      this.embedScope.embedMode &&
      !isIdeAllowedInEmbed(disp.ide, this.embedScope.lockedIde)
    ) {
      return null;
    }
    return disp;
  }

  private getWorkingSlotVisibility(
    effective: MockupAgentActivity | null
  ): { showSlot: boolean; showCard: boolean; dispatcher: MockupDispatcherState | null } {
    if (!effective) {
      return { showSlot: false, showCard: false, dispatcher: null };
    }
    const hasPrompt = this.getMatchingPrompts().length > 0;
    const dispatcher = this.getScopedDispatcher(effective);
    const hasActiveDispatcher = Boolean(dispatcher);
    const isDismissedCompleted =
      (effective.phase === "completed" || effective.phase === "updated") &&
      this.dismissedCompletionKey === getCompletionKey(effective);
    const suppressCard =
      effective.phase === "idle" ||
      effective.phase === "queued" ||
      (effective.phase === "waiting" && hasPrompt) ||
      isDismissedCompleted;
    const showCard = !suppressCard;
    return {
      showSlot: showCard || hasActiveDispatcher,
      showCard,
      dispatcher,
    };
  }

  private hasVisibleWorkingCard(): boolean {
    return this.getWorkingSlotVisibility(this.getEffectiveActivity()).showSlot;
  }

  private refreshLiveActivityUi(announce = true): void {
    const effective = this.getEffectiveActivity();
    if (effective?.active || effective?.phase === "waiting" || this.getMatchingPrompts().length > 0) {
      this.dismissedCompletionKey = null;
    }
    this.refreshStatusPill(effective);
    this.renderWorkingCard(effective);
    this.syncEmptyStateVisibility();
    if (announce) {
      this.maybeAnnouncePhaseTransition(effective);
    }
  }

  private refreshAllUi(announce = true): void {
    const active = this.activeMockup;
    const slug = active?.slug || active?.fileName || "preview";
    this.addressEl.textContent = `#mockup/${slug}`;

    const placeholderAgent =
      this.selectedTargetAgentId && this.selectedTargetAgentId !== "__feedback__"
        ? `@${this.selectedTargetAgentId}`
        : "@agent";
    this.textareaEl.placeholder = `Message ${placeholderAgent} or leave critique (type @ to target)…`;

    const wasNearBottom = this.isStreamNearBottom(140);
    const prevPromptIds = new Set(this.inlineCards.keys());

    this.refreshTargetUi();
    this.refreshToolbarState();
    this.reconcilePrompts();
    this.renderMessages();
    this.refreshLiveActivityUi(announce);
    this.renderRawFeedback();
    this.opts.onUnreadCountChange(this.getUnreadOrPendingCount());

    const hasNewPrompt = Array.from(this.inlineCards.keys()).some(
      (id) => !prevPromptIds.has(id)
    );
    if (hasNewPrompt && wasNearBottom && this.isPaneVisible) {
      if (typeof this.promptsSlotEl.scrollIntoView === "function") {
        this.promptsSlotEl.scrollIntoView({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "nearest",
        });
      } else {
        this.streamEl.scrollTop = this.streamEl.scrollHeight;
      }
    }
  }

  private refreshStatusPill(effective?: MockupAgentActivity | null): void {
    const eff = effective !== undefined ? effective : this.getEffectiveActivity();
    const st = mapActivityToStatusPill(eff, this.connection, this.selectedTargetAgentId);
    this.statusEl.className = `msc-status ${st.cls}`;
    if (st.prefix !== undefined && st.elapsed !== undefined) {
      this.statusTextEl.textContent = st.prefix;
      this.statusElapsedEl.textContent = st.elapsed;
      this.statusElapsedEl.hidden = false;
    } else {
      this.statusTextEl.textContent = st.label;
      this.statusElapsedEl.textContent = "";
      this.statusElapsedEl.hidden = true;
    }
  }

  private syncElapsedTimer(effective: MockupAgentActivity | null): void {
    if (effective?.active && this.connection !== "offline") {
      if (this.elapsedTimer === null && typeof window !== "undefined") {
        this.elapsedTimer = window.setInterval(() => {
          this.updateElapsedDisplays();
        }, 1000);
      }
      this.updateElapsedDisplays(effective);
    } else {
      this.stopElapsedTimer();
    }
  }

  private updateElapsedDisplays(prefetched?: MockupAgentActivity | null): void {
    const effective = prefetched !== undefined ? prefetched : this.getEffectiveActivity();
    if (!effective || !effective.active || this.connection === "offline") {
      this.stopElapsedTimer();
      return;
    }
    const elapsedText = formatElapsedDuration(Math.max(0, Date.now() - effective.startedAtMs));
    if (!this.statusElapsedEl.hidden) {
      this.statusElapsedEl.textContent = elapsedText;
    }
    this.workingSlotEl
      .querySelectorAll<HTMLElement>("[data-msc-working-elapsed]")
      .forEach((el) => {
        el.textContent = elapsedText;
      });
  }

  private formatWorkingPhaseBadge(phase: MockupActivityPhase): string {
    switch (phase) {
      case "resumed":
        return "Resuming";
      case "thinking":
        return "Thinking";
      case "working":
        return "Working";
      case "updated":
        return "Preview Updated";
      case "completed":
        return "Completed";
      case "blocked":
        return "Needs Attention";
      case "stale":
        return "Idle / Stale";
      default:
        return phase;
    }
  }

  private renderWorkingStepHtml(step: MockupActivityStep): string {
    const icon =
      step.kind === "thought"
        ? mscIcon("dot", 12)
        : step.kind === "asset"
          ? mscIcon("inspect", 12)
          : step.kind === "status"
            ? mscIcon("dot", 12)
            : step.status === "error"
              ? mscIcon("alert", 12)
              : step.status === "running"
                ? mscIcon("terminal", 12)
                : mscIcon("check", 12);
    const statusCls = step.status ? `is-${step.status}` : "";
    const toolTag = step.toolName
      ? `<code class="msc-working-step-tool">${escHtml(step.toolName)}</code>`
      : "";
    return `
      <li class="msc-working-step ${statusCls}">
        <span class="msc-working-step-ico" aria-hidden="true">${icon}</span>
        ${toolTag}
        <span class="msc-working-step-sum">${escHtml(step.summary)}</span>
      </li>
    `;
  }

  private renderWorkingCard(prefetched?: MockupAgentActivity | null): void {
    const effective = prefetched !== undefined ? prefetched : this.getEffectiveActivity();
    const { showSlot, showCard, dispatcher } = this.getWorkingSlotVisibility(effective);

    if (!effective || !showSlot) {
      const wasHidden = this.workingSlotEl.hidden;
      this.workingSlotEl.hidden = true;
      if (this.lastWorkingRenderKey !== "") {
        this.lastWorkingRenderKey = "";
        this.workingSlotEl.innerHTML = "";
      }
      this.syncStreamWrapState();
      if (!wasHidden) {
        this.syncPromptDockLayout();
      }
      this.syncElapsedTimer(null);
      return;
    }

    const steps = (effective.recentSteps ?? []).slice(-5);
    const defaultOpen = this.workingStepsOpen ?? !isNarrowCoverViewport();
    const renderKey = JSON.stringify({
      showCard,
      phase: effective.phase,
      active: effective.active,
      connection: this.connection,
      agentId: effective.agentId,
      agentLabel: effective.agentLabel,
      headline: effective.headline,
      detail: effective.detail ?? "",
      activeTool: effective.activeTool ?? "",
      thinkingPreview: effective.thinkingPreview ?? "",
      currentStep: effective.currentStep ?? "",
      stepProgress: effective.stepProgress ?? null,
      dispatcher: dispatcher
        ? {
            state: dispatcher.state,
            agentId: dispatcher.agentId,
            targetAgentId: dispatcher.targetAgentId ?? "",
            headline: dispatcher.headline,
            ide: dispatcher.ide ?? "",
          }
        : null,
      startedAtMs: effective.startedAtMs,
      steps: steps.map((s) => `${s.id}:${s.status ?? ""}:${s.summary}`),
      stepsOpen: defaultOpen,
    });

    if (renderKey === this.lastWorkingRenderKey) {
      this.syncElapsedTimer(effective);
      return;
    }
    this.lastWorkingRenderKey = renderKey;

    const wasNearBottom = this.isStreamNearBottom(72);

    const dispatchTarget = dispatcher?.targetAgentId?.trim()
      ? `@${dispatcher.targetAgentId.trim().replace(/^@+/, "")}`
      : "@ux-designer";
    const dispatcherText = dispatcher
      ? dispatcher.state === "dispatching"
        ? `Dispatching ${dispatchTarget}`
        : "Watching for feedback"
      : "";
    const dispatcherHtml = dispatcher
      ? `
        <div class="msc-dispatcher-pill is-${escHtml(dispatcher.state)}" data-msc-dispatcher-pill title="${escHtml(dispatcher.headline || dispatcherText)}">
          <span class="msc-dispatcher-dot" aria-hidden="true"></span>
          <span class="msc-dispatcher-agent">${escHtml(`@${dispatcher.agentId}`)}</span>
          <span class="msc-dispatcher-label">${escHtml(dispatcherText)}</span>
        </div>
      `
      : "";

    let cardHtml = "";
    if (showCard) {
      const agentTag = `@${effective.agentId}`;
      const showAgentLabel =
        effective.agentLabel &&
        effective.agentLabel.toLowerCase() !== effective.agentId.toLowerCase();
      const activeToolHtml = effective.activeTool
        ? `<code class="msc-working-active-tool" data-msc-active-tool title="${escHtml(effective.activeTool)}">${escHtml(effective.activeTool)}</code>`
        : "";
      const thinkingHtml = effective.thinkingPreview
        ? `<p class="msc-working-thinking" data-msc-thinking-preview title="${escHtml(effective.thinkingPreview)}">${escHtml(effective.thinkingPreview)}</p>`
        : "";
      const stepLabel = effective.stepProgress?.activeLabel || effective.currentStep || "";
      const progressHtml =
        effective.stepProgress && effective.stepProgress.total > 0
          ? (() => {
              const total = effective.stepProgress!.total;
              const done = Math.min(effective.stepProgress!.done, total);
              const pct = Math.round((done / total) * 100);
              const valueText = stepLabel
                ? `${done} of ${total}: ${stepLabel}`
                : `${done} of ${total} steps`;
              return `
                <div class="msc-working-progress" data-msc-step-progress>
                  <div class="msc-working-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-valuetext="${escHtml(valueText)}" aria-label="${escHtml(stepLabel || "Designer step progress")}">
                    <div class="msc-working-progress-fill" style="width:${pct}%"></div>
                  </div>
                  <span class="msc-working-progress-count">${done}/${total}</span>
                  ${stepLabel ? `<span class="msc-working-progress-label" title="${escHtml(stepLabel)}">${escHtml(stepLabel)}</span>` : ""}
                </div>
              `;
            })()
          : effective.currentStep
            ? `<p class="msc-working-detail" data-msc-current-step>${escHtml(effective.currentStep)}</p>`
            : "";

      const stepsHtml =
        steps.length > 0
          ? `
            <details class="msc-working-steps" ${defaultOpen ? "open" : ""}>
              <summary>Recent steps (${steps.length})</summary>
              <ul class="msc-working-steps-list">
                ${steps.map((s) => this.renderWorkingStepHtml(s)).join("")}
              </ul>
            </details>
          `
          : "";

      if (effective.phase === "completed" || effective.phase === "updated") {
        const { title: cleanTitle, headline: subHeadline } = getCompletedWorkingCardCopy(effective);
        const subline = subHeadline
          ? `<p class="msc-working-headline">${escHtml(subHeadline)}</p>`
          : "";
        const detailHtml = effective.detail
          ? `<p class="msc-working-detail">${escHtml(effective.detail)}</p>`
          : "";
        cardHtml = `
          <article class="msc-working-card is-completed" data-phase="${escHtml(effective.phase)}">
            <div class="msc-working-head">
              <div class="msc-working-agent">
                <span class="msc-working-check" aria-hidden="true">${mscIcon("check", 12)}</span>
                <strong>${escHtml(cleanTitle)}</strong>
                <span class="msc-working-agent-id">${escHtml(agentTag)}</span>
              </div>
              <button type="button" class="btn-ghost msc-working-dismiss"
                data-msc-dismiss-completion>
                Dismiss
              </button>
            </div>
            ${subline}
            ${detailHtml}
            ${progressHtml}
            ${stepsHtml}
          </article>
        `;
      } else if (effective.phase === "stale" || effective.phase === "blocked") {
        const hint =
          effective.phase === "stale"
            ? "No recent activity detected. Send a follow-up note or check the agent session."
            : effective.detail || "Check the agent session or reply below to unblock.";
        cardHtml = `
          <article class="msc-working-card is-warning" data-phase="${escHtml(effective.phase)}">
            <div class="msc-working-head">
              <div class="msc-working-agent">
                <span class="msc-working-warn-dot" aria-hidden="true">${mscIcon("warning", 12)}</span>
                <strong>${escHtml(agentTag)}</strong>
                ${showAgentLabel ? `<span class="muted">${escHtml(effective.agentLabel)}</span>` : ""}
                <span class="msc-working-phase-badge tech-tag ${effective.phase === "blocked" ? "is-warning" : "is-waiting"}">${escHtml(this.formatWorkingPhaseBadge(effective.phase))}</span>
                ${activeToolHtml}
              </div>
            </div>
            <p class="msc-working-headline">${escHtml(effective.headline || (effective.phase === "blocked" ? "Agent needs attention" : "No recent activity"))}</p>
            ${thinkingHtml}
            ${progressHtml}
            <p class="msc-working-detail">${escHtml(hint)}</p>
            ${stepsHtml}
          </article>
        `;
      } else {
        const isOffline = this.connection === "offline";
        const elapsed = formatElapsedDuration(Math.max(0, Date.now() - effective.startedAtMs));
        const detailHtml = effective.detail
          ? `<p class="msc-working-detail">${escHtml(effective.detail)}</p>`
          : "";
        const cardCls = isOffline
          ? "msc-working-card is-warning is-offline"
          : "msc-working-card is-active";
        const dotHtml = isOffline
          ? `<span class="msc-working-warn-dot" aria-hidden="true">${mscIcon("warning", 12)}</span>`
          : `<span class="msc-working-pulse" aria-hidden="true"></span>`;
        const badgeCls = isOffline
          ? "msc-working-phase-badge tech-tag is-warning"
          : "msc-working-phase-badge tech-tag is-drafting";
        const badgeLabel = isOffline
          ? "Paused (offline)"
          : this.formatWorkingPhaseBadge(effective.phase);
        cardHtml = `
          <article class="${cardCls}" data-phase="${escHtml(effective.phase)}">
            <div class="msc-working-head">
              <div class="msc-working-agent">
                ${dotHtml}
                <strong>${escHtml(agentTag)}</strong>
                ${showAgentLabel ? `<span class="muted">${escHtml(effective.agentLabel)}</span>` : ""}
                <span class="${badgeCls}">${escHtml(badgeLabel)}</span>
                ${activeToolHtml}
              </div>
              ${isOffline ? "" : `<span class="msc-working-elapsed" data-msc-working-elapsed>${escHtml(elapsed)}</span>`}
            </div>
            <p class="msc-working-headline">${escHtml(effective.headline || (isOffline ? "Paused (offline)" : "Working on mockup…"))}</p>
            ${thinkingHtml}
            ${progressHtml}
            ${detailHtml}
            ${stepsHtml}
          </article>
        `;
      }
    }

    const activeEl =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    let restoreFocusSelector: string | null = null;
    if (activeEl && this.workingSlotEl.contains(activeEl)) {
      if (
        activeEl.matches("[data-msc-dismiss-completion]") ||
        activeEl.closest("[data-msc-dismiss-completion]")
      ) {
        restoreFocusSelector = "[data-msc-dismiss-completion]";
      } else if (
        activeEl.matches(".msc-working-steps summary") ||
        activeEl.closest(".msc-working-steps")
      ) {
        restoreFocusSelector = ".msc-working-steps summary";
      }
    }

    const wasHidden = this.workingSlotEl.hidden;
    this.workingSlotEl.hidden = this.chatView !== "stream";
    this.workingSlotEl.innerHTML = `${dispatcherHtml}${cardHtml}`;
    this.syncStreamWrapState();
    if (wasHidden !== this.workingSlotEl.hidden) {
      this.syncPromptDockLayout();
    }

    const detailsEl = this.workingSlotEl.querySelector<HTMLDetailsElement>(".msc-working-steps");
    detailsEl?.addEventListener("toggle", () => {
      this.workingStepsOpen = detailsEl.open;
    });

    const dismissBtn = this.workingSlotEl.querySelector<HTMLButtonElement>(
      "[data-msc-dismiss-completion]"
    );
    dismissBtn?.addEventListener("click", () => {
      this.dismissedCompletionKey = getCompletionKey(effective);
      this.renderWorkingCard(effective);
      this.syncEmptyStateVisibility();
    });

    if (restoreFocusSelector) {
      const focusTarget = this.workingSlotEl.querySelector<HTMLElement>(restoreFocusSelector);
      focusTarget?.focus({ preventScroll: true });
    }

    this.syncElapsedTimer(effective);

    if (wasNearBottom && this.isPaneVisible) {
      if (typeof this.streamEl.scrollTo === "function") {
        this.streamEl.scrollTo({
          top: this.streamEl.scrollHeight,
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
      } else {
        this.streamEl.scrollTop = this.streamEl.scrollHeight;
      }
    }
  }

  private refreshToolbarState(): void {
    const presetLabel =
      this.presetLabel || PRESET_CHIP_LABELS[this.preset] || this.preset;
    this.viewportBtnEl.textContent = `[${presetLabel}]`;
    this.viewportBtnEl.setAttribute("aria-pressed", this.attachViewport ? "true" : "false");
    this.viewportBtnEl.classList.toggle("active", this.attachViewport);

    this.pinBtnEl.setAttribute("aria-pressed", this.pinMode ? "true" : "false");
    this.pinBtnEl.classList.toggle("active", this.pinMode);
  }

  private refreshTargetUi(): void {
    const targets = this.getScopedTargets();
    const current =
      this.selectedTargetAgentId && this.selectedTargetAgentId !== "__feedback__"
        ? targets.find((t) => t.agentId === this.selectedTargetAgentId)
        : null;

    if (current) {
      const liveTag = current.sessionId ? " · live" : "";
      this.targetLabelEl.textContent = `@${current.agentId}${liveTag}`;
    } else if (this.selectedTargetAgentId && this.selectedTargetAgentId !== "__feedback__") {
      const liveTag = this.selectedSessionId ? " · live" : "";
      this.targetLabelEl.textContent = `@${this.selectedTargetAgentId}${liveTag}`;
    } else {
      this.targetLabelEl.textContent = "FEEDBACK.md only";
    }

    const renderKey = JSON.stringify({
      selected: this.selectedTargetAgentId,
      session: this.selectedSessionId,
      embed: this.embedScope.embedMode,
      ide: this.embedScope.lockedIde,
      targets: targets.map(
        (t) => `${t.agentId}:${t.sessionId ?? ""}:${t.status ?? ""}:${t.action ?? ""}`
      ),
    });
    if (renderKey === this.lastTargetsRenderKey) return;
    this.lastTargetsRenderKey = renderKey;

    const scopeBanner =
      this.embedScope.embedMode && this.embedScope.lockedIde
        ? `<div class="msc-scope-pill">Scoped to ${escHtml(this.embedScope.lockedIde)}</div>`
        : "";

    const optionsHtml = [
      ...targets.map((t) => {
        const isSelected = t.agentId === this.selectedTargetAgentId;
        const badge = t.sessionId ? (t.status ? String(t.status) : "live") : "roster";
        const subline = t.action ? `${t.agentLabel} · ${t.action}` : t.agentLabel;
        return `
          <button
            type="button"
            class="msc-target-option ${isSelected ? "active" : ""}"
            data-msc-pick-target="${escHtml(t.agentId)}"
            data-msc-pick-session="${escHtml(t.sessionId ?? "")}"
            aria-pressed="${isSelected ? "true" : "false"}"
          >
            <span class="msc-target-opt-main">
              <strong>@${escHtml(t.agentId)}</strong>
              <span class="muted">${escHtml(subline)}</span>
            </span>
            <span class="tech-tag ${t.sessionId ? "is-approved" : ""}">${escHtml(badge)}</span>
          </button>
        `;
      }),
      `
        <button
          type="button"
          class="msc-target-option ${this.selectedTargetAgentId === "__feedback__" ? "active" : ""}"
          data-msc-pick-target="__feedback__"
          data-msc-pick-session=""
          aria-pressed="${this.selectedTargetAgentId === "__feedback__" ? "true" : "false"}"
        >
          <span class="msc-target-opt-main">
            <strong>FEEDBACK.md only</strong>
            <span class="muted">Save local critique note</span>
          </span>
          <span class="tech-tag is-waiting">queue</span>
        </button>
      `,
    ].join("");

    const bodyHtml = `${scopeBanner}<div class="msc-target-list">${optionsHtml}</div>`;
    this.targetPopoverEl.innerHTML = bodyHtml;
    this.targetSheetListEl.innerHTML = bodyHtml;
  }

  private openTargetPicker(): void {
    this.refreshTargetUi();
    if (isNarrowCoverViewport()) {
      if (!this.targetSheetEl.open) {
        this.targetSheetEl.showModal();
        this.targetTriggerEl.setAttribute("aria-expanded", "true");
      }
      return;
    }
    const supportsAnchor =
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("position-area", "block-end");
    if (!supportsAnchor) {
      const r = this.targetTriggerEl.getBoundingClientRect();
      this.targetPopoverEl.style.top = `${Math.min(window.innerHeight - 160, Math.round(r.bottom + 4))}px`;
      this.targetPopoverEl.style.left = `${Math.max(8, Math.min(window.innerWidth - 260, Math.round(r.left)))}px`;
      this.targetPopoverEl.style.right = "auto";
      this.targetPopoverEl.style.bottom = "auto";
    } else {
      this.targetPopoverEl.style.removeProperty("top");
      this.targetPopoverEl.style.removeProperty("left");
      this.targetPopoverEl.style.removeProperty("right");
      this.targetPopoverEl.style.removeProperty("bottom");
    }
    try {
      const pop = this.targetPopoverEl as HTMLElement & {
        togglePopover?: (force?: boolean) => boolean;
      };
      if (typeof pop.togglePopover === "function") {
        pop.togglePopover();
        return;
      }
    } catch {
      // Fallback below
    }
    const open = this.targetPopoverEl.classList.toggle("is-fallback-open");
    this.targetTriggerEl.setAttribute("aria-expanded", open ? "true" : "false");
  }

  private closeTargetPicker(): void {
    if (this.targetSheetEl.open) {
      this.targetSheetEl.close();
    }
    try {
      const pop = this.targetPopoverEl as HTMLElement & { hidePopover?: () => void };
      if (typeof pop.hidePopover === "function" && this.targetPopoverEl.matches(":popover-open")) {
        pop.hidePopover();
      }
    } catch {
      // Ignore
    }
    this.targetPopoverEl.classList.remove("is-fallback-open");
    this.targetTriggerEl.setAttribute("aria-expanded", "false");
  }

  private reconcilePrompts(): void {
    const prompts = this.getMatchingPrompts();
    const activeIds = new Set(prompts.map((p) => p.id));

    for (const [id, mounted] of this.inlineCards.entries()) {
      if (!activeIds.has(id)) {
        mounted.card.dispose();
        mounted.wrap.remove();
        this.inlineCards.delete(id);
      }
    }

    for (const prompt of prompts) {
      const existing = this.inlineCards.get(prompt.id);
      if (existing) {
        existing.card.update({
          prompt,
          sessionId: prompt.sessionId || this.selectedSessionId || undefined,
        });
        continue;
      }
      const wrap = document.createElement("div");
      wrap.className = "msc-inline-prompt-wrap";
      const card = new QuestionCard(wrap, {
        prompt,
        sessionId: prompt.sessionId || this.selectedSessionId || undefined,
        compact: true,
        showHeader: false,
        getCapabilities: () => this.opts.getReplyCapabilities(),
        onReply: async (req) => this.handleQuestionCardReply(prompt, req),
        onCancel: async (promptId, reason) => {
          const cancelRes = await this.opts.onCancelPrompt(promptId, reason);
          if (cancelRes.ok || cancelRes.conflict) {
            this.recentlyResolvedPrompts.set(promptId, Date.now() + 5000);
            if (this.serverActivePrompt?.id === promptId) {
              this.serverActivePrompt = null;
            }
            this.refreshAllUi();
          }
          return cancelRes;
        },
      });
      this.promptsSlotEl.appendChild(wrap);
      this.inlineCards.set(prompt.id, { wrap, card });
    }

    if (this.promptDockEl) {
      if (prompts.length === 0) {
        this.promptDockEl.hidden = true;
        this.syncStreamWrapState();
      } else {
        this.promptDockEl.hidden = false;
        this.syncStreamWrapState();
        const lead = prompts[0]!;
        const qCount =
          lead.questions && lead.questions.length > 0
            ? lead.questions.length
            : lead.options && lead.options.length > 0
              ? 1
              : 1;
        const agentTag = lead.agentId ? `@${lead.agentId}` : lead.agentLabel || "agent";
        if (this.dockTitleEl) {
          this.dockTitleEl.textContent = `Waiting on you · ${agentTag}`;
        }
        if (this.dockCountTagEl) {
          this.dockCountTagEl.textContent =
            lead.kind === "approval"
              ? "Approval"
              : qCount === 1
                ? "1 question"
                : `${qCount} questions`;
        }
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(() => this.syncPromptDockLayout());
        } else {
          this.syncPromptDockLayout();
        }
      }
    }
  }

  private async handleQuestionCardReply(
    prompt: PendingHumanPrompt,
    req: ReplyToHostRequest
  ): Promise<ReplyToHostResult> {
    const active = this.activeMockup;
    const scopedIde =
      this.embedScope.embedMode && this.embedScope.lockedIde
        ? this.embedScope.lockedIde
        : undefined;
    if (prompt.directReply === true && active) {
      const extraChipsNote =
        this.pinnedChips.length > 1
          ? `${this.pinnedChips
              .slice(1)
              .map((c) => `[Element: ${formatElementLabel(c.context)}]`)
              .join(" ")}\n`
          : "";
      const res = await postMockupChat({
        id: active.id,
        text: `${extraChipsNote}${req.text}`,
        project: this.currentProject || active.projectId || undefined,
        workspace: this.currentWorkspace || undefined,
        ...(scopedIde ? { ide: scopedIde } : {}),
        answerPromptId: prompt.id,
        answers: req.answers,
        viewport: this.attachViewport ? this.preset : undefined,
        ...(this.pinnedChips[0] ? { elementContext: this.pinnedChips[0].context } : {}),
      });
      if (res.ok) {
        this.recentlyResolvedPrompts.set(prompt.id, Date.now() + 5000);
        if (this.serverActivePrompt?.id === prompt.id) {
          this.serverActivePrompt = null;
        }
        this.dismissedCompletionKey = null;
        if (res.activity !== undefined) {
          this.serverActivity = res.activity;
        } else {
          this.serverActivity = {
            mockupId: active.id,
            slug: active.slug || active.fileName,
            phase: "resumed",
            active: true,
            agentId: prompt.agentId || this.selectedTargetAgentId || "ux-designer",
            agentLabel: prompt.agentLabel || prompt.agentId || "Agent",
            ...(prompt.sessionId || this.selectedSessionId
              ? { sessionId: prompt.sessionId || this.selectedSessionId }
              : {}),
            ...(prompt.ide || scopedIde ? { ide: prompt.ide || scopedIde } : {}),
            headline: "Reply received · Resuming turn…",
            startedAtMs: Date.now(),
            updatedAtMs: Date.now(),
            lastTrigger: "prompt_answered",
          };
        }
        if (typeof res.feedback === "string") {
          active.feedback = res.feedback;
        }
        active.activity = this.serverActivity;
        if (this.pinnedChips.length > 0) {
          this.pinnedChips = [];
          this.renderChips();
        }
        this.refreshAllUi(false);
        this.opts.onAfterSend(res);
        void this.refreshChatFromServer();
        this.opts.onAnnounce(`Answered ${prompt.agentLabel || prompt.agentId}`);
        return {
          ok: true,
          mode: "answered",
          status: "answered",
          message: "Answered prompt",
        };
      }
      return {
        ok: false,
        mode: "error",
        conflict: res.conflict,
        status: res.status,
        message: res.error || "Failed to send answer.",
      };
    }

    const hostRes = await this.opts.onReplyToHost(req);
    if (hostRes.ok && active) {
      this.recentlyResolvedPrompts.set(prompt.id, Date.now() + 5000);
      if (this.serverActivePrompt?.id === prompt.id) {
        this.serverActivePrompt = null;
      }
      this.dismissedCompletionKey = null;
      this.serverActivity = {
        mockupId: active.id,
        slug: active.slug || active.fileName,
        phase: "resumed",
        active: true,
        agentId: prompt.agentId || this.selectedTargetAgentId || "ux-designer",
        agentLabel: prompt.agentLabel || prompt.agentId || "Agent",
        ...(prompt.sessionId || this.selectedSessionId
          ? { sessionId: prompt.sessionId || this.selectedSessionId }
          : {}),
        ...(prompt.ide || scopedIde ? { ide: prompt.ide || scopedIde } : {}),
        headline: "Reply received · Resuming turn…",
        startedAtMs: Date.now(),
        updatedAtMs: Date.now(),
        lastTrigger: "prompt_answered",
      };
      active.activity = this.serverActivity;
      this.refreshAllUi(false);
      this.opts.onAnnounce(`Sent reply to ${prompt.agentLabel || prompt.agentId}`);
    }
    return hostRes;
  }

  private getMergedMessages(): MockupChatMessage[] {
    const active = this.activeMockup;
    if (!active) return [];
    const base: MockupChatMessage[] =
      this.messages.length > 0
        ? [...this.messages]
        : active.feedback
          ? parseLegacyFeedback(active.feedback, active)
          : [];

    // Merge live session events for the bound session if they reference this mockup/prompt
    const boundSid = this.selectedSessionId;
    if (boundSid && this.snapshot && this.snapshot.sessionId === boundSid) {
      const slugLow = (active.slug || "").toLowerCase();
      const existingPromptIds = new Set(
        base.map((m) => m.promptId).filter((x): x is string => Boolean(x))
      );
      const events: NormalizedEvent[] = this.snapshot.events ?? [];
      for (const ev of events) {
        if (
          ev.kind !== "message" &&
          ev.kind !== "user_input" &&
          ev.kind !== "assistant_turn_end"
        ) {
          continue;
        }
        const evPromptId =
          typeof ev.payload?.promptId === "string" ? ev.payload.promptId : undefined;
        if (evPromptId && existingPromptIds.has(evPromptId)) continue;

        const text = ev.summary?.trim();
        if (!text) continue;
        const mentionsMockup =
          (slugLow && text.toLowerCase().includes(slugLow)) ||
          (typeof ev.payload?.mockupId === "string" &&
            ev.payload.mockupId.toLowerCase() === active.id.toLowerCase());
        if (!mentionsMockup) continue;

        const evId = `sse-${ev.id}`;
        const evEpochMs = ev.epoch > 1e11 ? Math.round(ev.epoch) : Math.round(ev.epoch * 1000);
        if (base.some((m) => m.id === evId || (m.text === text && Math.abs(m.epochMs - evEpochMs) < 4000))) {
          continue;
        }
        base.push({
          id: evId,
          ts: ev.ts,
          epochMs: evEpochMs,
          mockupId: active.id,
          slug: active.slug || active.fileName,
          role: ev.kind === "user_input" ? "human" : "agent",
          authorId: ev.agentId,
          authorLabel: ev.agentLabel || ev.agentId,
          targetAgentId: ev.targetAgentId,
          sessionId: ev.sessionId,
          ide: ev.ide,
          text,
          kind: "chat",
          delivery: ev.kind === "user_input" ? "answered_prompt" : undefined,
        });
      }
    }

    return base.sort((a, b) => a.epochMs - b.epochMs);
  }

  private syncEmptyStateVisibility(): void {
    const merged = this.getMergedMessages();
    const prompts = this.getMatchingPrompts();
    const isEmpty =
      merged.length === 0 && prompts.length === 0 && !this.hasVisibleWorkingCard();
    this.emptyEl.hidden = !isEmpty;

    const slug = this.activeMockup?.slug || this.activeMockup?.fileName || "this mockup";
    const targetName =
      this.selectedTargetAgentId && this.selectedTargetAgentId !== "__feedback__"
        ? `@${this.selectedTargetAgentId}`
        : "an agent";
    if (isEmpty) {
      const titleEl = this.emptyEl.querySelector(".msc-empty-title");
      if (titleEl) {
        titleEl.innerHTML = `Start iterating on <code>${escHtml(slug)}</code>`;
      }
      const descEl = this.emptyEl.querySelector(".muted");
      if (descEl) {
        descEl.innerHTML = `Pin an element from the preview or attach a viewport tag, then message <strong>${escHtml(targetName)}</strong> or queue notes in <code>FEEDBACK.md</code>.`;
      }
    }
  }

  private renderMessages(): void {
    const merged = this.getMergedMessages();
    this.syncEmptyStateVisibility();

    const renderKey = merged
      .map(
        (m) =>
          `${m.id}|${m.delivery ?? ""}|${m.unreadByAgent ? 1 : 0}|${this.hostDeliveredIds.has(m.id) ? 1 : 0}`
      )
      .join(";");
    if (renderKey === this.lastMessagesRenderKey) return;
    this.lastMessagesRenderKey = renderKey;

    const wasNearBottom = this.isStreamNearBottom(64);

    this.messagesListEl.innerHTML = merged
      .map((m) => this.renderMessageHtml(m))
      .join("");

    if (wasNearBottom && this.isPaneVisible) {
      this.streamEl.scrollTop = this.streamEl.scrollHeight;
    }
  }

  private renderMessageHtml(m: MockupChatMessage): string {
    const roleCls =
      m.role === "human" ? "is-human" : m.role === "agent" ? "is-agent" : "is-system";
    let badgeHtml = "";
    if (m.role === "human") {
      if (m.delivery === "answered_prompt") {
        badgeHtml = `<span class="tech-tag is-approved msc-delivery-badge">Answered prompt</span>`;
      } else if (this.hostDeliveredIds.has(m.id)) {
        const tgt = m.targetAgentId ? `@${m.targetAgentId}` : "agent";
        badgeHtml = `<span class="tech-tag is-approved msc-delivery-badge">Sent to ${escHtml(tgt)}</span>`;
      } else if (m.delivery === "queued") {
        const unreadNote = m.unreadByAgent ? "Queued in FEEDBACK.md" : "Read by agent";
        badgeHtml = `<span class="tech-tag ${m.unreadByAgent ? "is-waiting" : "is-approved"} msc-delivery-badge">${escHtml(unreadNote)}</span>`;
      } else if (m.kind === "feedback_note" || m.delivery === "logged") {
        badgeHtml = `<span class="tech-tag is-waiting msc-delivery-badge">Queued in FEEDBACK.md</span>`;
      }
    } else if (m.kind === "prompt") {
      badgeHtml = `<span class="tech-tag is-unread msc-delivery-badge">Prompt</span>`;
    }

    const ctxTags: string[] = [];
    if (m.viewport) {
      ctxTags.push(`<span class="msc-ctx-tag">${escHtml(m.viewport)}</span>`);
    }
    if (m.targetAgentId && m.role === "human") {
      ctxTags.push(`<span class="msc-ctx-tag is-target">@${escHtml(m.targetAgentId)}</span>`);
    }
    if (m.elementContext) {
      ctxTags.push(
        `<code class="msc-ctx-tag is-element">${escHtml(formatElementLabel(m.elementContext))}</code>`
      );
    }

    const timeText = formatRelativeTime(m.ts || m.epochMs);

    return `
      <article class="msc-msg ${roleCls}" data-msg-id="${escHtml(m.id)}">
        <header class="msc-msg-head">
          <span class="msc-msg-author">${escHtml(m.authorLabel)}</span>
          ${badgeHtml}
          <time class="msc-msg-time" datetime="${escHtml(m.ts)}">${escHtml(timeText)}</time>
        </header>
        ${ctxTags.length > 0 ? `<div class="msc-msg-context">${ctxTags.join("")}</div>` : ""}
        <p class="msc-msg-body">${escHtml(m.text)}</p>
      </article>
    `;
  }

  private renderRawFeedback(): void {
    const active = this.activeMockup;
    const rel = active?.relPath || active?.fileName || "mockup.html";
    const fbRel = rel.includes("/")
      ? `${rel.slice(0, rel.lastIndexOf("/"))}/FEEDBACK.md`
      : `docs/mockups/${active?.slug || "preview"}/FEEDBACK.md`;
    if (this.feedbackPathEl) {
      this.feedbackPathEl.textContent = fbRel;
    }
    const raw = (active?.feedback ?? "").trim();
    const display = raw || "(No FEEDBACK.md entries logged yet for this mockup.)";
    if (display !== this.lastRawFeedback) {
      this.lastRawFeedback = display;
      this.rawPreEl.textContent = display;
    }
  }

  private renderChips(): void {
    if (this.pinnedChips.length === 0) {
      this.chipsRowEl.hidden = true;
      this.chipsRowEl.innerHTML = "";
      return;
    }
    this.chipsRowEl.hidden = false;
    this.chipsRowEl.innerHTML = this.pinnedChips
      .map((c) => {
        const sel = c.context.selector || c.context.tag || "element";
        const preview = c.context.textPreview ? ` "${escHtml(c.context.textPreview)}"` : "";
        const rect = c.context.rect
          ? ` · <span class="mono">${c.context.rect.width}×${c.context.rect.height}</span>`
          : "";
        return `
          <span class="msc-chip is-element" data-chip-id="${escHtml(c.chipId)}">
            <span class="msc-chip-label"><code>${escHtml(sel)}</code>${preview}${rect}</span>
            <button type="button" class="msc-chip-remove" data-remove-chip="${escHtml(c.chipId)}"
              aria-label="Remove pinned element ${escHtml(sel)}">${mscIcon("close", 12)}</button>
          </span>
        `;
      })
      .join("");
  }

  private updateMentionAutocomplete(): void {
    const pos = this.textareaEl.selectionStart ?? this.textareaEl.value.length;
    const before = this.textareaEl.value.slice(0, pos);
    const match = /(?:^|\s)@([A-Za-z0-9._-]{0,40})$/.exec(before);
    if (!match) {
      this.closeMentionMenu();
      return;
    }
    const query = (match[1] ?? "").toLowerCase();
    const targets = this.getScopedTargets().filter(
      (t) =>
        t.agentId.toLowerCase().includes(query) ||
        t.agentLabel.toLowerCase().includes(query)
    );
    if (targets.length === 0) {
      this.closeMentionMenu();
      return;
    }
    this.mentionCandidates = targets.slice(0, 8);
    this.mentionActiveIdx = 0;
    this.mentionRange = {
      start: pos - query.length - 1,
      end: pos,
    };
    this.mentionMenuOpen = true;
    this.renderMentionMenu();
  }

  private renderMentionMenu(): void {
    if (!this.mentionMenuOpen || this.mentionCandidates.length === 0) {
      this.closeMentionMenu();
      return;
    }
    this.mentionMenuEl.hidden = false;
    this.mentionMenuEl.innerHTML = this.mentionCandidates
      .map((t, idx) => {
        const active = idx === this.mentionActiveIdx;
        const optId = `msc-mention-opt-${idx}`;
        return `
          <button
            type="button"
            role="option"
            id="${optId}"
            class="msc-mention-option ${active ? "is-active" : ""}"
            aria-selected="${active ? "true" : "false"}"
            data-mention-agent="${escHtml(t.agentId)}"
            data-mention-session="${escHtml(t.sessionId ?? "")}"
          >
            <strong>@${escHtml(t.agentId)}</strong>
            <span class="muted">${escHtml(t.agentLabel)}</span>
            ${t.sessionId ? `<span class="tech-tag is-approved">live</span>` : ""}
          </button>
        `;
      })
      .join("");
    this.textareaEl.setAttribute(
      "aria-activedescendant",
      `msc-mention-opt-${this.mentionActiveIdx}`
    );
  }

  private closeMentionMenu(): void {
    this.mentionMenuOpen = false;
    this.mentionCandidates = [];
    this.mentionRange = null;
    this.mentionMenuEl.hidden = true;
    this.mentionMenuEl.innerHTML = "";
    this.textareaEl.removeAttribute("aria-activedescendant");
  }

  private applyMentionSelection(agentId: string, sessionId: string): void {
    const val = this.textareaEl.value;
    if (this.mentionRange) {
      const before = val.slice(0, this.mentionRange.start);
      const after = val.slice(this.mentionRange.end);
      const next = `${before}@${agentId} ${after.replace(/^\s+/, "")}`;
      this.textareaEl.value = next;
      const caret = before.length + agentId.length + 2;
      this.textareaEl.setSelectionRange(caret, caret);
      this.inputWrapEl.dataset.replicatedValue = next;
    }
    this.userLockedTarget = true;
    this.preferredSessionId = "";
    this.selectedTargetAgentId = agentId;
    if (sessionId) {
      this.selectedSessionId = sessionId;
      this.opts.onTargetSessionChange(sessionId);
    }
    this.closeMentionMenu();
    this.refreshTargetUi();
    this.refreshStatusPill();
    this.textareaEl.focus();
  }

  private async handleSubmitComposer(): Promise<void> {
    if (this.sending) return;
    const active = this.activeMockup;
    if (!active) return;

    const rawText = this.textareaEl.value.trim();
    if (!rawText) {
      this.textareaEl.focus();
      return;
    }

    this.closeMentionMenu();
    this.lastError = null;
    this.errorEl.hidden = true;
    this.sending = true;
    this.submitBtnEl.disabled = true;
    this.submitBtnEl.textContent = "Sending…";

    const extraChipsNote =
      this.pinnedChips.length > 1
        ? `${this.pinnedChips
            .slice(1)
            .map((c) => `[Element: ${formatElementLabel(c.context)}]`)
            .join(" ")}\n`
        : "";
    const textToSend = `${extraChipsNote}${rawText}`;

    const targetAgentId =
      this.selectedTargetAgentId && this.selectedTargetAgentId !== "__feedback__"
        ? this.selectedTargetAgentId
        : undefined;
    const targetSessionId =
      targetAgentId && this.selectedSessionId ? this.selectedSessionId : undefined;

    const scopedIde =
      this.embedScope.embedMode && this.embedScope.lockedIde
        ? this.embedScope.lockedIde
        : undefined;

    try {
      const res = await postMockupChat({
        id: active.id,
        text: textToSend,
        project: this.currentProject || active.projectId || undefined,
        workspace: this.currentWorkspace || undefined,
        ...(scopedIde ? { ide: scopedIde } : {}),
        ...(targetAgentId ? { targetAgentId } : {}),
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        ...(this.attachViewport ? { viewport: this.preset } : {}),
        ...(this.pinnedChips[0] ? { elementContext: this.pinnedChips[0].context } : {}),
      });

      if (!res.ok) {
        throw new Error(res.error || "Unable to deliver mockup feedback.");
      }

      // Smart Hybrid Send: if queued locally & IDE host bridge is live for the targeted agent, also push live
      const caps = this.opts.getReplyCapabilities();
      if (
        res.delivery === "queued" &&
        caps.canSendMessage &&
        targetAgentId &&
        targetSessionId
      ) {
        const ctxPrefix: string[] = [];
        if (this.attachViewport) {
          const vpLabel =
            this.presetLabel || PRESET_CHIP_LABELS[this.preset] || this.preset;
          ctxPrefix.push(`[Viewport: ${vpLabel}]`);
        }
        for (const c of this.pinnedChips) {
          ctxPrefix.push(`[Element: ${formatElementLabel(c.context)}]`);
        }
        const hostText = `${ctxPrefix.length > 0 ? `${ctxPrefix.join(" ")} ` : ""}[Mockup: ${active.slug || active.fileName}] ${rawText}`;
        try {
          const bridgeRes = await this.opts.onReplyToHost({
            sessionId: targetSessionId,
            agentId: targetAgentId,
            text: hostText,
            blockingToolCall: false,
          });
          if (bridgeRes.ok && res.message?.id) {
            this.hostDeliveredIds.add(res.message.id);
          }
        } catch {
          // Non-fatal: durable message is already persisted to CHAT.jsonl + FEEDBACK.md
        }
      }

      // Clear draft & chips ONLY on success
      this.textareaEl.value = "";
      this.inputWrapEl.dataset.replicatedValue = "";
      this.pinnedChips = [];
      this.renderChips();

      if (res.message) {
        if (!this.messages.some((m) => m.id === res.message!.id)) {
          this.messages = [...this.messages, res.message];
        }
      }
      if (typeof res.feedback === "string") {
        active.feedback = res.feedback;
      }
      if (typeof res.unreadCount === "number") {
        this.unreadCount = res.unreadCount;
      }
      if (res.resolvedPrompt !== undefined) {
        if (res.resolvedPrompt && res.resolvedPrompt.status !== "pending") {
          this.recentlyResolvedPrompts.set(res.resolvedPrompt.id, Date.now() + 5000);
        }
        this.serverActivePrompt =
          res.resolvedPrompt && res.resolvedPrompt.status === "pending"
            ? res.resolvedPrompt
            : null;
      }

      this.dismissedCompletionKey = null;
      const hostDelivered = Boolean(res.message && this.hostDeliveredIds.has(res.message.id));
      if (res.activity !== undefined || res.delivery === "answered_prompt" || hostDelivered) {
        const resolvedAgent =
          targetAgentId ||
          res.resolvedPrompt?.agentId ||
          this.selectedTargetAgentId ||
          "ux-designer";
        this.serverActivity = resolvePostSendActivity({
          serverActivity: res.activity,
          delivery: res.delivery,
          hostDelivered,
          mockupId: active.id,
          slug: active.slug || active.fileName,
          agentId: resolvedAgent,
          sessionId: targetSessionId,
          ide: scopedIde ?? undefined,
        });
      }

      active.activity = this.serverActivity;
      this.refreshAllUi(false);
      this.streamEl.scrollTop = this.streamEl.scrollHeight;
      this.opts.onAfterSend(res);
      void this.refreshChatFromServer();

      const statusAnnouncement =
        res.delivery === "answered_prompt"
          ? "Answered pending prompt."
          : res.message && this.hostDeliveredIds.has(res.message.id)
            ? `Sent to @${targetAgentId}.`
            : "Queued in FEEDBACK.md.";
      this.opts.onAnnounce(statusAnnouncement);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.errorEl.hidden = false;
      this.errorEl.innerHTML = `
        <span>${escHtml(this.lastError)}</span>
        <button type="button" class="btn-secondary btn-sm" data-msc-retry-send>Retry</button>
      `;
    } finally {
      this.sending = false;
      this.submitBtnEl.disabled = false;
      this.submitBtnEl.innerHTML = `${mscIcon("send", 13)}<span>Send</span>`;
    }
  }
}
