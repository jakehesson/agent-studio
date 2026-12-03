import { fetchMockupChat, postMockupChat } from "../api.js";
import type {
  AgentStatus,
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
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

export type ViewportPreset = "cover" | "open" | "desktop";

const PRESET_CHIP_LABELS: Record<ViewportPreset, string> = {
  cover: "390px Cover",
  open: "780px Unfolded",
  desktop: "100% Desktop",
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

export class MockupSessionChat {
  private host: HTMLElement;
  private opts: MockupSessionChatOptions;

  private activeMockup: MockupEntry | null = null;
  private currentProject = "";
  private currentWorkspace = "";
  private preset: ViewportPreset = "desktop";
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
  private lastRawFeedback = "";
  private copyFlashTimer: number | null = null;
  private fetchSeq = 0;

  // Cached DOM refs inside .msc-shell
  private addressEl!: HTMLElement;
  private copyBtn!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private statusTextEl!: HTMLElement;
  private targetTriggerEl!: HTMLButtonElement;
  private targetLabelEl!: HTMLElement;
  private targetPopoverEl!: HTMLElement;
  private targetSheetEl!: HTMLDialogElement;
  private targetSheetListEl!: HTMLElement;
  private streamEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private promptsSlotEl!: HTMLElement;
  private messagesListEl!: HTMLElement;
  private rawDetailsEl!: HTMLDetailsElement;
  private rawPreEl!: HTMLElement;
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
    this.disposeQuestionCards();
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
              <button type="button" class="btn-secondary btn-sm msc-copy-btn"
                data-msc-copy-link aria-label="Copy addressable mockup session link">
                Copy Link
              </button>
            </div>
            <span class="msc-status is-queued" data-msc-status>
              <span class="msc-status-dot" aria-hidden="true"></span>
              <span data-msc-status-text>Queued for next turn</span>
            </span>
          </div>

          <div class="msc-target-row">
            <span class="msc-target-label">To:</span>
            <button type="button" class="msc-target-btn" data-msc-target-trigger
              aria-expanded="false" aria-controls="msc-target-popover">
              <span class="msc-target-dot" aria-hidden="true"></span>
              <span class="msc-target-name" data-msc-target-label>FEEDBACK.md only</span>
              <span aria-hidden="true">▾</span>
            </button>
            <div id="msc-target-popover" popover="auto" class="msc-target-popover"
              aria-label="Select mockup feedback target"></div>
          </div>
        </header>

        <div class="msc-stream" role="log" aria-live="polite"
          aria-label="Mockup feedback conversation" data-msc-stream>
          <div class="msc-empty" data-msc-empty>
            <p class="msc-empty-title">Start iterating on this mockup</p>
            <p class="muted">Pin an element from the preview or attach a viewport tag, then message an agent or queue notes in <code>FEEDBACK.md</code>.</p>
          </div>

          <div class="msc-prompts-slot" data-msc-prompts-slot></div>
          <div class="msc-messages-list" data-msc-messages></div>

          <details class="msc-raw-feedback" data-msc-raw-details hidden>
            <summary>View raw FEEDBACK.md</summary>
            <pre class="feedback-log" data-msc-raw-pre></pre>
          </details>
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
              <button type="button" class="btn-secondary btn-sm msc-toolbar-btn"
                data-msc-attach-viewport aria-pressed="true"
                title="Toggle viewport preset tag on sent message">
                [100% Desktop]
              </button>
              <button type="button" class="btn-secondary btn-sm msc-toolbar-btn"
                data-msc-pin-toggle aria-pressed="false"
                title="Click element in preview to pin">
                ⌖ Pin Element
              </button>
            </div>
            <div class="msc-composer-submit">
              <span class="kbd-hint">Enter send · Shift+Enter newline · @ mention</span>
              <button type="submit" class="btn-primary msc-send-btn" data-msc-submit>
                Send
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
                aria-label="Close target selector">✕</button>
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
    this.targetTriggerEl = this.host.querySelector("[data-msc-target-trigger]")!;
    this.targetLabelEl = this.host.querySelector("[data-msc-target-label]")!;
    this.targetPopoverEl = this.host.querySelector("#msc-target-popover")!;
    this.targetSheetEl = this.host.querySelector("[data-msc-target-sheet]")!;
    this.targetSheetListEl = this.host.querySelector("[data-msc-target-sheet-list]")!;
    this.streamEl = this.host.querySelector("[data-msc-stream]")!;
    this.emptyEl = this.host.querySelector("[data-msc-empty]")!;
    this.promptsSlotEl = this.host.querySelector("[data-msc-prompts-slot]")!;
    this.messagesListEl = this.host.querySelector("[data-msc-messages]")!;
    this.rawDetailsEl = this.host.querySelector("[data-msc-raw-details]")!;
    this.rawPreEl = this.host.querySelector("[data-msc-raw-pre]")!;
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
          pressedOutside = outside(e, this.targetSheetEl);
        });
        this.targetSheetEl.addEventListener("pointerup", (e) => {
          if (pressedOutside && outside(e, this.targetSheetEl)) {
            this.targetSheetEl.close();
          }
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
    this.resolveAutoTarget();
    this.refreshAllUi();
  }

  public setViewportPreset(preset: ViewportPreset): void {
    this.preset = preset;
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
    this.copyBtn.textContent = "Copied ✓";
    this.copyFlashTimer = window.setTimeout(() => {
      this.copyFlashTimer = null;
      this.copyBtn.textContent = "Copy Link";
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

  public async setActiveMockup(
    mockup: MockupEntry | null,
    opts?: { urlSessionId?: string; skipFetch?: boolean }
  ): Promise<void> {
    const changed = mockup?.id !== this.activeMockup?.id;
    this.activeMockup = mockup;
    if (changed) {
      this.lastError = null;
      this.errorEl.hidden = true;
      this.userLockedTarget = false;
      this.selectedTargetAgentId = null;
      this.preferredSessionId = (opts?.urlSessionId ?? "").trim();
      this.selectedSessionId = this.preferredSessionId;
      this.messages = mockup?.chat_messages ?? [];
      this.serverActivePrompt = mockup?.active_prompt ?? null;
      this.unreadCount = mockup?.unread_count ?? 0;
      this.lastMessagesRenderKey = "";
      this.lastTargetsRenderKey = "";
      this.disposeQuestionCards();
    } else if (mockup) {
      if (opts?.urlSessionId?.trim()) {
        this.preferredSessionId = opts.urlSessionId.trim();
        this.selectedSessionId = this.preferredSessionId;
        this.userLockedTarget = false;
      }
      if (mockup.chat_messages) this.messages = mockup.chat_messages;
      if (mockup.active_prompt !== undefined) this.serverActivePrompt = mockup.active_prompt;
      if (typeof mockup.unread_count === "number") this.unreadCount = mockup.unread_count;
    }

    this.resolveAutoTarget();
    this.refreshAllUi();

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
      if (res.mockup) {
        this.activeMockup = { ...active, ...res.mockup };
      }
      this.resolveAutoTarget();
      this.refreshAllUi();
    } catch {
      // Non-fatal: keep existing messages + fallback FEEDBACK.md parsing
    }
  }

  private getScopedTargets(): MockupChatTarget[] {
    const map = new Map<string, MockupChatTarget>();
    const allowSession = (ide?: string, ws?: string): boolean => {
      if (!this.embedScope.embedMode) return true;
      if (this.embedScope.lockedIde && ide && ide !== this.embedScope.lockedIde) {
        return false;
      }
      if (
        this.embedScope.lockedWorkspace &&
        ws &&
        !workspaceContains(ws, this.embedScope.lockedWorkspace)
      ) {
        return false;
      }
      return true;
    };

    for (const t of this.availableTargets) {
      if (!allowSession(t.ide, undefined)) continue;
      map.set(t.agentId.toLowerCase(), t);
    }

    for (const s of this.sessions) {
      if (!allowSession(s.ide, s.workspacePath)) continue;
      if (s.sessionId === this.snapshot?.sessionId) {
        for (const a of this.snapshot.agents) {
          if ((a.nodeType ?? "agent") !== "agent") continue;
          const key = a.id.toLowerCase();
          if (!map.has(key)) {
            map.set(key, {
              agentId: a.id,
              agentLabel: a.label || a.id,
              sessionId: s.sessionId,
              ide: a.ide,
              status: a.status,
              source: "live_session",
            });
          }
        }
      }
    }

    const roster = this.snapshot?.teamRoster ?? [];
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
    if (this.embedScope.embedMode) return all;

    // Standalone: prioritize targets matching current workspace/project first
    return all.sort((a, b) => {
      const aLive = a.sessionId ? 0 : 1;
      const bLive = b.sessionId ? 0 : 1;
      return aLive - bLive;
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
    const out = new Map<string, PendingHumanPrompt>();

    if (
      this.serverActivePrompt &&
      (!this.serverActivePrompt.status || this.serverActivePrompt.status === "pending") &&
      !this.recentlyResolvedPrompts.has(this.serverActivePrompt.id)
    ) {
      out.set(this.serverActivePrompt.id, this.serverActivePrompt);
    }

    const snapPrompts = this.snapshot?.pendingPrompts ?? [];
    for (const p of snapPrompts) {
      if (p.status && p.status !== "pending") continue;
      if (this.recentlyResolvedPrompts.has(p.id)) continue;
      if (this.embedScope.embedMode) {
        if (this.embedScope.lockedIde && p.ide && p.ide !== this.embedScope.lockedIde) continue;
        if (
          this.embedScope.lockedWorkspace &&
          p.workspacePath &&
          !workspaceContains(p.workspacePath, this.embedScope.lockedWorkspace)
        ) {
          continue;
        }
      }
      const pMockId = (p.mockupId ?? "").toLowerCase();
      const pSlug = (p.mockupSlug ?? "").toLowerCase();
      const hay = `${p.title} ${p.summary ?? ""}`.toLowerCase();
      const matchesExplicit =
        (pMockId && pMockId === active.id.toLowerCase()) ||
        (slug && pSlug && pSlug === slug);
      const matchesHeuristic =
        !pMockId &&
        Boolean(slug && (hay.includes(slug) || (rel && hay.includes(rel))));
      if (matchesExplicit || matchesHeuristic) {
        out.set(p.id, p);
      }
    }

    return Array.from(out.values());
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

    // 3. Most recent active session / UX or Frontend agent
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

  private getEffectiveStatus(): { cls: string; label: string } {
    if (this.connection === "offline") {
      return { cls: "is-offline", label: "Offline · saves to FEEDBACK.md" };
    }
    const prompts = this.getMatchingPrompts();
    if (prompts.length > 0) {
      return { cls: "is-waiting", label: "Waiting for your reply" };
    }
    const targets = this.getScopedTargets();
    const target = targets.find((t) => t.agentId === this.selectedTargetAgentId);
    const st = (target?.status ?? "") as AgentStatus | string;
    if (st === "WORKING" || st === "THINKING") {
      return { cls: "is-working", label: "Agent iterating…" };
    }
    return { cls: "is-queued", label: "Queued for next turn" };
  }

  private refreshAllUi(): void {
    const active = this.activeMockup;
    const slug = active?.slug || active?.fileName || "preview";
    this.addressEl.textContent = `#mockup/${slug}`;

    const placeholderAgent =
      this.selectedTargetAgentId && this.selectedTargetAgentId !== "__feedback__"
        ? `@${this.selectedTargetAgentId}`
        : "@agent";
    this.textareaEl.placeholder = `Message ${placeholderAgent} or leave critique (type @ to target)…`;

    this.refreshStatusPill();
    this.refreshTargetUi();
    this.refreshToolbarState();
    this.reconcilePrompts();
    this.renderMessages();
    this.renderRawFeedback();
    this.opts.onUnreadCountChange(this.getUnreadOrPendingCount());
  }

  private refreshStatusPill(): void {
    const st = this.getEffectiveStatus();
    this.statusEl.className = `msc-status ${st.cls}`;
    this.statusTextEl.textContent = st.label;
  }

  private refreshToolbarState(): void {
    const presetLabel = PRESET_CHIP_LABELS[this.preset];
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
    } else {
      this.targetLabelEl.textContent = "FEEDBACK.md only";
    }

    const renderKey = JSON.stringify({
      selected: this.selectedTargetAgentId,
      session: this.selectedSessionId,
      embed: this.embedScope.embedMode,
      ide: this.embedScope.lockedIde,
      targets: targets.map((t) => `${t.agentId}:${t.sessionId ?? ""}:${t.status ?? ""}`),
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
              <span class="muted">${escHtml(t.agentLabel)}</span>
            </span>
            <span class="pill ${t.sessionId ? "peer" : ""}">${escHtml(badge)}</span>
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
          <span class="pill human">queue</span>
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
        showHeader: true,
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
        if (typeof res.feedback === "string") {
          active.feedback = res.feedback;
        }
        if (this.pinnedChips.length > 0) {
          this.pinnedChips = [];
          this.renderChips();
        }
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

  private renderMessages(): void {
    const merged = this.getMergedMessages();
    const prompts = this.getMatchingPrompts();
    const isEmpty = merged.length === 0 && prompts.length === 0;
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

    const renderKey = merged
      .map(
        (m) =>
          `${m.id}|${m.delivery ?? ""}|${m.unreadByAgent ? 1 : 0}|${this.hostDeliveredIds.has(m.id) ? 1 : 0}`
      )
      .join(";");
    if (renderKey === this.lastMessagesRenderKey) return;
    this.lastMessagesRenderKey = renderKey;

    const wasNearBottom =
      this.streamEl.scrollHeight - this.streamEl.scrollTop - this.streamEl.clientHeight < 64;

    this.messagesListEl.innerHTML = merged
      .map((m) => this.renderMessageHtml(m))
      .join("");

    if (wasNearBottom) {
      this.streamEl.scrollTop = this.streamEl.scrollHeight;
    }
  }

  private renderMessageHtml(m: MockupChatMessage): string {
    const roleCls =
      m.role === "human" ? "is-human" : m.role === "agent" ? "is-agent" : "is-system";
    let badgeHtml = "";
    if (m.role === "human") {
      if (m.delivery === "answered_prompt") {
        badgeHtml = `<span class="pill ok msc-delivery-badge">Answered prompt</span>`;
      } else if (this.hostDeliveredIds.has(m.id)) {
        const tgt = m.targetAgentId ? `@${m.targetAgentId}` : "agent";
        badgeHtml = `<span class="pill peer msc-delivery-badge">Sent to ${escHtml(tgt)}</span>`;
      } else if (m.delivery === "queued") {
        const unreadNote = m.unreadByAgent ? "Queued in FEEDBACK.md" : "Read by agent";
        badgeHtml = `<span class="pill ${m.unreadByAgent ? "human" : "ok"} msc-delivery-badge">${escHtml(unreadNote)}</span>`;
      } else if (m.kind === "feedback_note" || m.delivery === "logged") {
        badgeHtml = `<span class="pill human msc-delivery-badge">Queued in FEEDBACK.md</span>`;
      }
    } else if (m.kind === "prompt") {
      badgeHtml = `<span class="pill dispatch msc-delivery-badge">Prompt</span>`;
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
    const raw = (this.activeMockup?.feedback ?? "").trim();
    if (!raw) {
      this.rawDetailsEl.hidden = true;
      if (this.lastRawFeedback !== "") {
        this.rawPreEl.textContent = "";
        this.lastRawFeedback = "";
      }
      return;
    }
    this.rawDetailsEl.hidden = false;
    if (raw !== this.lastRawFeedback) {
      this.lastRawFeedback = raw;
      this.rawPreEl.textContent = raw;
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
        return `
          <span class="msc-chip is-element" data-chip-id="${escHtml(c.chipId)}">
            <span class="msc-chip-label"><code>${escHtml(sel)}</code>${preview}</span>
            <button type="button" class="msc-chip-remove" data-remove-chip="${escHtml(c.chipId)}"
              aria-label="Remove pinned element ${escHtml(sel)}">×</button>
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
            ${t.sessionId ? `<span class="pill peer">live</span>` : ""}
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
          ctxPrefix.push(`[Viewport: ${PRESET_CHIP_LABELS[this.preset]}]`);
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

      this.refreshAllUi();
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
      this.submitBtnEl.textContent = "Send";
    }
  }
}
