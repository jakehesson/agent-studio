import { fetchMockups } from "../api.js";
import { MockupSessionChat, type ViewportPreset } from "../components/MockupSessionChat.js";
import type {
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
  MockupElementContext,
  MockupEntry,
  MockupSseEvent,
  ReplyCapabilities,
  ReplyToHostRequest,
  ReplyToHostResult,
  SessionSnapshot,
} from "../types.js";
import { copyTextSafe, escHtml } from "../utils.js";
import { createMockupInspector, type MockupInspectorHandle } from "../utils/mockupInspector.js";
import {
  attachMockupThreePaneResizers,
  type PanelResizerHandle,
} from "../utils/panelResizer.js";

const PRESETS: Array<{
  id: ViewportPreset;
  fullLabel: string;
  shortLabel: string;
  width: string;
}> = [
  { id: "cover", fullLabel: "Fold Cover (390px)", shortLabel: "390px", width: "390px" },
  { id: "open", fullLabel: "Fold Open (780px)", shortLabel: "780px", width: "780px" },
  { id: "desktop", fullLabel: "Desktop (100%)", shortLabel: "100%", width: "100%" },
];

type CoverMockupPane = "canvas" | "chat" | "gallery";

export interface MockupsViewOptions {
  getReplyCapabilities?: () => ReplyCapabilities;
  onReplyToHost?: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
  onCancelPrompt?: (promptId: string, reason?: string) => Promise<ReplyToHostResult>;
  onSelectionChange?: (mockupId: string, sessionId: string) => void;
}

function buildIframeSrc(mockup: MockupEntry, mtimeMs?: number): string {
  const base = mockup.url || `/api/mockup?id=${encodeURIComponent(mockup.id)}`;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}t=${mtimeMs ?? mockup.mtimeMs ?? Date.now()}`;
}

function matchMockupByTarget(mockups: MockupEntry[], target?: string | null): MockupEntry | undefined {
  const clean = (target ?? "").trim();
  if (!clean) return undefined;
  const low = clean.toLowerCase();
  return (
    mockups.find((m) => m.id === clean) ??
    mockups.find((m) => m.id.toLowerCase() === low) ??
    mockups.find((m) => (m.relPath ?? "").toLowerCase() === low) ??
    mockups.find((m) => (m.slug ?? "").toLowerCase() === low)
  );
}

export class MockupsView {
  private root: HTMLElement;
  private opts: MockupsViewOptions;

  private currentProject = "";
  private currentWorkspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
    mcpAppMode: false,
  };
  private connection: ConnectionState = "connecting";
  private snapshot: SessionSnapshot | null = null;
  private sessions: DiscoveredSessionSummary[] = [];

  private mockups: MockupEntry[] = [];
  private selectedId: string | null = null;
  private pendingUrlSessionId = "";
  private preset: ViewportPreset = "desktop";
  private coverPane: CoverMockupPane = "canvas";
  private galleryCollapsed = false;
  private autoReload = true;
  private pinMode = false;
  private pendingRevisionMtimeMs: number | null = null;
  private lastRenderedIframeId: string | null = null;
  private lastRenderedAssetMtimeMs = 0;

  private loading = false;
  private loadSeq = 0;
  private errorMsg: string | null = null;
  private shellMounted = false;
  private flashTimer: number | null = null;
  private savedScrollPos: { x: number; y: number } | null = null;

  private resizers: PanelResizerHandle | null = null;
  private inspector: MockupInspectorHandle | null = null;
  private sessionChat: MockupSessionChat | null = null;

  private viewEl: HTMLElement | null = null;
  private liveEl: HTMLElement | null = null;
  private sidebarListEl: HTMLElement | null = null;
  private galleryDialogEl: HTMLDialogElement | null = null;
  private galleryDialogListEl: HTMLElement | null = null;
  private iframeEl: HTMLIFrameElement | null = null;
  private stageTitleEl: HTMLElement | null = null;
  private rawLinkEl: HTMLAnchorElement | null = null;
  private autoReloadBtnEl: HTMLButtonElement | null = null;
  private autoReloadLabelEl: HTMLElement | null = null;
  private reloadUpdateBtnEl: HTMLButtonElement | null = null;
  private pinBtnEl: HTMLButtonElement | null = null;
  private pinBannerEl: HTMLElement | null = null;
  private unreadBadgeEl: HTMLElement | null = null;
  private galleryCountBadgeEl: HTMLElement | null = null;

  constructor(root: HTMLElement, opts: MockupsViewOptions = {}) {
    this.root = root;
    this.opts = opts;
    this.renderPlaceholder();
  }

  public dispose(): void {
    if (this.flashTimer !== null) {
      window.clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
    this.teardownWorkspace();
  }

  public onDeactivate(): void {
    this.exitPinMode(false);
    if (this.galleryDialogEl?.open) {
      this.galleryDialogEl.close();
    }
  }

  private teardownWorkspace(): void {
    this.resizers?.destroy();
    this.resizers = null;
    this.inspector?.destroy();
    this.inspector = null;
    this.sessionChat?.dispose();
    this.sessionChat = null;
    this.shellMounted = false;
    this.viewEl = null;
    this.iframeEl = null;
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = scope;
    if (scope.lockedWorkspace) {
      this.currentWorkspace = scope.lockedWorkspace;
    }
    this.sessionChat?.setScopeAndContext({
      project: this.currentProject,
      workspace: this.currentWorkspace,
      embedScope: this.embedScope,
      connection: this.connection,
      snapshot: this.snapshot,
      sessions: this.sessions,
    });
    if (this.shellMounted) {
      this.renderGalleryLists();
    }
  }

  public setLiveContext(ctx: {
    snapshot?: SessionSnapshot | null;
    sessions?: DiscoveredSessionSummary[];
    connection?: ConnectionState;
  }): void {
    if (ctx.snapshot !== undefined) this.snapshot = ctx.snapshot;
    if (ctx.sessions !== undefined) this.sessions = ctx.sessions;
    if (ctx.connection !== undefined) this.connection = ctx.connection;
    this.sessionChat?.setScopeAndContext({
      project: this.currentProject,
      workspace: this.currentWorkspace,
      embedScope: this.embedScope,
      connection: this.connection,
      snapshot: this.snapshot,
      sessions: this.sessions,
    });
    if (this.shellMounted) {
      this.renderGalleryLists();
    }
  }

  public async load(
    projectId: string,
    selectedId?: string,
    workspace?: string,
    urlSessionId?: string
  ): Promise<void> {
    const seq = ++this.loadSeq;
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    if (selectedId !== undefined) this.selectedId = selectedId || null;
    if (urlSessionId !== undefined) this.pendingUrlSessionId = urlSessionId;

    this.loading = true;
    this.errorMsg = null;
    if (!this.shellMounted && this.mockups.length === 0) {
      this.renderPlaceholder();
    } else {
      this.syncRefreshButtonsDisabled(true);
    }

    try {
      const res = await fetchMockups(
        projectId || undefined,
        this.selectedId || undefined,
        this.currentWorkspace || undefined
      );
      if (seq !== this.loadSeq) return;
      this.mockups = res.mockups;
      const matched = matchMockupByTarget(this.mockups, this.selectedId);
      if (matched) {
        this.selectedId = matched.id;
      } else {
        this.selectedId = this.mockups[0]?.id ?? null;
        if (this.selectedId) {
          const hydrated = await fetchMockups(
            projectId || undefined,
            this.selectedId,
            this.currentWorkspace || undefined
          );
          if (seq !== this.loadSeq) return;
          this.mockups = hydrated.mockups;
        }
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

  public handleMockupSseEvent(ev: MockupSseEvent): void {
    if (
      this.currentProject &&
      ev.projectId &&
      ev.projectId.toLowerCase() !== this.currentProject.toLowerCase()
    ) {
      return;
    }

    if (ev.reasons.includes("list")) {
      void this.refreshGalleryOnly();
    }

    const active = this.getActiveMockup();
    if (!active) return;

    const matchesActive =
      !ev.mockupId ||
      ev.mockupId === active.id ||
      (ev.slug && active.slug && ev.slug.toLowerCase() === active.slug.toLowerCase());
    if (!matchesActive) return;

    if (ev.reasons.includes("asset")) {
      const nextMtime = ev.assetMtimeMs ?? Date.now();
      if (nextMtime !== this.lastRenderedAssetMtimeMs) {
        active.mtimeMs = nextMtime;
        if (this.autoReload && !this.pinMode) {
          this.reloadIframe(nextMtime, true);
          this.flashUpdatedStatus();
          this.announce(`Updated preview for ${active.title || active.fileName}`);
        } else {
          this.pendingRevisionMtimeMs = nextMtime;
          this.syncRevisionPills();
        }
      }
    }

    if (
      ev.reasons.includes("chat") ||
      ev.reasons.includes("feedback") ||
      ev.reasons.includes("prompt")
    ) {
      void this.sessionChat?.refreshChatFromServer();
    }
  }

  private async refreshGalleryOnly(): Promise<void> {
    try {
      const res = await fetchMockups(
        this.currentProject || undefined,
        this.selectedId || undefined,
        this.currentWorkspace || undefined
      );
      this.mockups = res.mockups;
      if (this.mockups.length === 0) {
        this.selectedId = null;
        this.render();
        return;
      }
      if (!matchMockupByTarget(this.mockups, this.selectedId)) {
        this.selectedId = this.mockups[0]?.id ?? null;
        this.render();
        return;
      }
      if (this.shellMounted) {
        this.renderGalleryLists();
      } else {
        this.render();
      }
    } catch {
      // Non-fatal background refresh
    }
  }

  private getActiveMockup(): MockupEntry | null {
    return (
      matchMockupByTarget(this.mockups, this.selectedId) ??
      this.mockups[0] ??
      null
    );
  }

  private renderPlaceholder(): void {
    this.teardownWorkspace();
    if (this.loading && this.mockups.length === 0) {
      this.root.innerHTML = `<div class="view-placeholder">Discovering project HTML mockups…</div>`;
      return;
    }

    if (this.errorMsg && this.mockups.length === 0) {
      this.root.innerHTML = `
        <div class="view-empty-wrap">
          <div class="view-empty-card">
            <h2>Mockups Gallery Unavailable</h2>
            <p>${escHtml(this.errorMsg)}</p>
            <button type="button" class="btn-primary" data-mockups-retry>Retry</button>
          </div>
        </div>
      `;
      this.root
        .querySelector("[data-mockups-retry]")
        ?.addEventListener("click", () =>
          void this.load(this.currentProject, this.selectedId ?? undefined, this.currentWorkspace)
        );
      return;
    }

    if (this.mockups.length === 0) {
      this.root.innerHTML = `
        <div class="view-empty-wrap">
          <div class="view-empty-card">
            <h2>No HTML Mockups Found</h2>
            <p class="muted">Add interactive HTML prototypes under your project's <code>docs/mockups/</code> directory (configured in <code>.agent-team/team.yaml</code>) and click refresh.</p>
            <button type="button" class="btn-primary" data-mockups-retry>↻ Refresh Gallery</button>
          </div>
        </div>
      `;
      this.root
        .querySelector("[data-mockups-retry]")
        ?.addEventListener("click", () =>
          void this.load(this.currentProject, undefined, this.currentWorkspace)
        );
    }
  }

  private render(): void {
    if (this.mockups.length === 0) {
      this.renderPlaceholder();
      return;
    }

    const active = this.getActiveMockup();
    if (!active) {
      this.renderPlaceholder();
      return;
    }
    this.selectedId = active.id;

    if (!this.shellMounted) {
      this.mountWorkspaceShell();
    }

    this.syncRefreshButtonsDisabled(this.loading);
    this.renderGalleryLists();
    this.syncStageHeaderAndIframe(active);
    this.syncCoverTabStates();

    const urlSid = this.pendingUrlSessionId;
    this.pendingUrlSessionId = "";
    void this.sessionChat
      ?.setActiveMockup(active, {
        urlSessionId: urlSid || undefined,
      })
      .then(() => {
        if (this.selectedId === active.id) {
          this.opts.onSelectionChange?.(active.id, this.sessionChat?.getBoundSessionId() ?? "");
        }
      });
    this.opts.onSelectionChange?.(active.id, this.sessionChat?.getBoundSessionId() ?? "");
  }

  private mountWorkspaceShell(): void {
    this.teardownWorkspace();
    this.root.innerHTML = `
      <div
        class="mockups-view"
        data-cover-pane="${escHtml(this.coverPane)}"
        data-gallery-collapsed="${this.galleryCollapsed ? "true" : "false"}"
        data-pin-mode="false"
      >
        <div class="sr-only" aria-live="polite" aria-atomic="true" data-mockups-live></div>

        <div class="mockups-cover-tabs" role="tablist" aria-label="Mockups workspace panes">
          <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-canvas"
            data-mockups-cover-tab="canvas" aria-selected="true" aria-controls="mk-pane-canvas">
            Canvas
          </button>
          <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-chat"
            data-mockups-cover-tab="chat" aria-selected="false" aria-controls="mk-pane-chat">
            <span>Chat</span>
            <span class="msc-tab-badge is-urgent" data-msc-unread-badge hidden>
              <span data-msc-unread-count>0</span><span class="sr-only"> pending replies</span>
            </span>
          </button>
          <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-gallery"
            data-mockups-cover-tab="gallery" aria-selected="false" aria-controls="mk-pane-gallery">
            <span>Gallery</span>
            <span class="msc-tab-badge" data-mk-gallery-count>0</span>
          </button>
        </div>

        <aside class="card mockups-sidebar" id="mk-pane-gallery" aria-label="Mockup gallery">
          <div class="card-head">
            <span class="card-title" data-mk-sidebar-title>Mockups (0)</span>
            <div class="mockups-sidebar-actions">
              <button type="button" class="btn-secondary btn-sm" data-mockups-retry
                aria-label="Refresh mockups gallery" title="Refresh gallery">↻</button>
              <button type="button" class="btn-secondary btn-sm mockups-collapse-btn"
                data-mockups-toggle-gallery aria-expanded="true"
                aria-label="Collapse gallery sidebar" title="Collapse gallery">⟨</button>
            </div>
          </div>
          <div class="mockup-list" role="listbox" aria-label="Project mockups" data-mk-sidebar-list></div>
        </aside>

        <div class="panel-resizer" data-resizer="mockups-sidebar">
          <span class="panel-resizer-pill" aria-hidden="true"></span>
        </div>

        <section class="card mockups-stage" id="mk-pane-canvas" aria-label="Mockup preview stage">
          <div class="mockups-stage-inner">
            <header class="card-head mockups-stage-head">
              <div class="mockups-stage-title-wrap">
                <button type="button" class="btn-secondary btn-sm mockups-gallery-trigger"
                  data-mockups-gallery-trigger aria-haspopup="dialog">
                  <span aria-hidden="true">◫</span>
                  <span data-mk-trigger-label>Gallery (0)</span>
                </button>
                <h2 class="card-title mockups-stage-title" data-mockup-title>Preview</h2>
                <button type="button" class="msc-rev-pill is-auto" data-mockup-autoreload-toggle
                  aria-pressed="true" title="Toggle auto-reload on file change">
                  <span class="msc-rev-dot" aria-hidden="true"></span>
                  <span data-mockup-rev-label>Auto-reload</span>
                </button>
                <button type="button" class="msc-rev-pill is-stale" data-mockup-reload-update hidden
                  title="Reload latest HTML/CSS changes">
                  New revision · Reload
                </button>
              </div>

              <div class="mockups-stage-controls">
                <div class="preset-bar" role="group" aria-label="Viewport size presets">
                  ${PRESETS.map(
                    (p) => `
                      <button
                        type="button"
                        class="preset-btn ${p.id === this.preset ? "active" : ""}"
                        data-preset="${p.id}"
                        aria-pressed="${p.id === this.preset ? "true" : "false"}"
                      >
                        <span class="preset-lbl-full">${escHtml(p.fullLabel)}</span>
                        <span class="preset-lbl-short">${escHtml(p.shortLabel)}</span>
                      </button>
                    `
                  ).join("")}
                </div>

                <div class="mockups-stage-actions">
                  <button type="button" class="btn-secondary btn-sm mockups-pin-btn"
                    data-mockup-pin-btn aria-pressed="false"
                    title="Click an element in preview to pin to chat">
                    <span aria-hidden="true">⌖</span>
                    <span class="stage-action-label">Pin</span>
                  </button>
                  <button type="button" class="btn-secondary btn-sm mockups-reload-btn"
                    data-mockup-reload aria-label="Reload mockup preview" title="Reload preview">
                    ↻
                  </button>
                  <a class="btn-secondary btn-sm mockups-raw-link" data-mockup-open-raw
                    href="#" target="_blank" rel="noopener noreferrer"
                    aria-label="Open raw mockup in new tab" title="Open raw HTML">↗</a>
                </div>
              </div>
            </header>

            <div class="mockups-pin-banner" role="status" hidden data-mockup-pin-banner>
              <span>Click any element inside the preview to attach it to your message.</span>
              <button type="button" class="btn-secondary btn-sm" data-mockup-pin-cancel>Cancel (Esc)</button>
            </div>

            <div class="iframe-stage" role="region" tabindex="0"
              aria-label="Sandboxed HTML mockup preview">
              <iframe class="mockup-frame" sandbox="allow-scripts allow-same-origin"
                title="Mockup preview" src="about:blank"></iframe>
            </div>
          </div>
        </section>

        <div class="panel-resizer" data-resizer="mockups-chat">
          <span class="panel-resizer-pill" aria-hidden="true"></span>
        </div>

        <aside class="card mockups-chat-pane" id="mk-pane-chat" aria-label="Mockup session chat"></aside>

        <dialog class="mockups-gallery-dialog" closedby="any"
          aria-labelledby="mk-gallery-dlg-title" data-mockups-gallery-dialog>
          <div class="sheet-shell">
            <div class="sheet-head">
              <h1 id="mk-gallery-dlg-title" class="msc-sheet-h1">Project Mockups</h1>
              <button type="button" class="sheet-close" data-mk-gallery-dlg-close autofocus
                aria-label="Close mockup gallery">✕</button>
            </div>
            <div class="sheet-body mockup-list" data-mk-gallery-dlg-list></div>
          </div>
        </dialog>
      </div>
    `;

    this.shellMounted = true;
    this.viewEl = this.root.querySelector(".mockups-view");
    this.liveEl = this.root.querySelector("[data-mockups-live]");
    this.sidebarListEl = this.root.querySelector("[data-mk-sidebar-list]");
    this.galleryDialogEl = this.root.querySelector("[data-mockups-gallery-dialog]");
    this.galleryDialogListEl = this.root.querySelector("[data-mk-gallery-dlg-list]");
    this.iframeEl = this.root.querySelector(".mockup-frame");
    this.stageTitleEl = this.root.querySelector("[data-mockup-title]");
    this.rawLinkEl = this.root.querySelector("[data-mockup-open-raw]");
    this.autoReloadBtnEl = this.root.querySelector("[data-mockup-autoreload-toggle]");
    this.autoReloadLabelEl = this.root.querySelector("[data-mockup-rev-label]");
    this.reloadUpdateBtnEl = this.root.querySelector("[data-mockup-reload-update]");
    this.pinBtnEl = this.root.querySelector("[data-mockup-pin-btn]");
    this.pinBannerEl = this.root.querySelector("[data-mockup-pin-banner]");
    this.unreadBadgeEl = this.root.querySelector("[data-msc-unread-badge]");
    this.galleryCountBadgeEl = this.root.querySelector("[data-mk-gallery-count]");

    const chatHost = this.root.querySelector<HTMLElement>("#mk-pane-chat")!;
    this.sessionChat = new MockupSessionChat(chatHost, {
      onCopyLink: () => void this.handleCopyShareLink(),
      onRequestPinToggle: () => this.togglePinMode(),
      onTargetSessionChange: (sid) => {
        const active = this.getActiveMockup();
        if (active) this.opts.onSelectionChange?.(active.id, sid);
      },
      onAfterSend: () => {
        this.renderGalleryLists();
      },
      onUnreadCountChange: (count) => {
        this.updateUnreadBadge(count);
      },
      onAnnounce: (msg) => this.announce(msg),
      getReplyCapabilities:
        this.opts.getReplyCapabilities ??
        (() => ({
          canSendMessage: false,
          isMcpApp: this.embedScope.mcpAppMode ?? false,
          isEmbed: this.embedScope.embedMode,
        })),
      onReplyToHost:
        this.opts.onReplyToHost ??
        (async (req) => ({
          ok: false,
          mode: "error",
          message: `Reply handler unavailable for ${req.agentId}`,
        })),
      onCancelPrompt:
        this.opts.onCancelPrompt ??
        (async () => ({
          ok: false,
          mode: "error",
          message: "Cancel handler unavailable",
        })),
    });

    this.sessionChat.setScopeAndContext({
      project: this.currentProject,
      workspace: this.currentWorkspace,
      embedScope: this.embedScope,
      connection: this.connection,
      snapshot: this.snapshot,
      sessions: this.sessions,
    });
    this.sessionChat.setViewportPreset(this.preset);

    this.inspector = createMockupInspector({
      iframe: this.iframeEl,
      onSelect: (ctx) => this.handleElementPinned(ctx),
      onCancel: () => this.exitPinMode(true),
      onError: (msg) => this.announce(msg),
    });

    this.bindShellEvents();
    this.attachThreePaneResizers();
  }

  private bindShellEvents(): void {
    // Cover segmented tabs + roving keyboard focus
    const coverTabBtns = Array.from(
      this.root.querySelectorAll<HTMLButtonElement>("[data-mockups-cover-tab]")
    );
    coverTabBtns.forEach((btn, idx) => {
      btn.addEventListener("click", () => {
        const pane = btn.dataset.mockupsCoverTab as CoverMockupPane | undefined;
        if (!pane) return;
        this.setCoverPane(pane);
      });
      btn.addEventListener("keydown", (e) => {
        let nextIdx: number | null = null;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % coverTabBtns.length;
        else if (e.key === "ArrowLeft")
          nextIdx = (idx - 1 + coverTabBtns.length) % coverTabBtns.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = coverTabBtns.length - 1;
        if (nextIdx === null) return;
        e.preventDefault();
        const nextBtn = coverTabBtns[nextIdx]!;
        const pane = nextBtn.dataset.mockupsCoverTab as CoverMockupPane | undefined;
        if (pane) this.setCoverPane(pane);
        nextBtn.focus();
      });
    });

    // Refresh
    this.root.querySelectorAll("[data-mockups-retry]").forEach((btn) => {
      btn.addEventListener("click", () =>
        void this.load(this.currentProject, this.selectedId ?? undefined, this.currentWorkspace)
      );
    });

    // Gallery collapse/expand (desktop)
    this.root
      .querySelector("[data-mockups-toggle-gallery]")
      ?.addEventListener("click", () => {
        this.setGalleryCollapsed(!this.galleryCollapsed);
      });

    // Gallery dialog trigger (Unfolded 640-1020px or collapsed desktop)
    this.root
      .querySelector("[data-mockups-gallery-trigger]")
      ?.addEventListener("click", () => {
        this.renderGalleryLists();
        if (this.galleryDialogEl && !this.galleryDialogEl.open) {
          this.galleryDialogEl.showModal();
        }
      });

    this.root
      .querySelector("[data-mk-gallery-dlg-close]")
      ?.addEventListener("click", () => {
        this.galleryDialogEl?.close();
      });

    if (
      this.galleryDialogEl &&
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      const dlg = this.galleryDialogEl;
      const outside = (e: PointerEvent) => {
        const r = dlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dlg.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e)) dlg.close();
      });
    }

    // Gallery selection from either sidebar or modal dialog
    const bindGalleryClick = (container: HTMLElement | null) => {
      container?.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
          "[data-mockup-id]"
        );
        if (!btn) return;
        const nextId = btn.dataset.mockupId ?? "";
        if (!nextId) return;
        if (this.galleryDialogEl?.open) {
          this.galleryDialogEl.close();
        }
        if (this.coverPane === "gallery") {
          this.setCoverPane("canvas");
        }
        if (nextId !== this.selectedId) {
          this.exitPinMode(false);
          void this.load(this.currentProject, nextId, this.currentWorkspace);
        }
      });
    };
    bindGalleryClick(this.sidebarListEl);
    bindGalleryClick(this.galleryDialogListEl);

    // Presets (update iframe width + chat chip in place)
    this.root.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.preset as ViewportPreset | undefined;
        if (!p) return;
        this.preset = p;
        const meta = PRESETS.find((x) => x.id === p) ?? PRESETS[2]!;
        if (this.iframeEl) {
          this.iframeEl.style.width = meta.width;
        }
        this.root.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((b) => {
          const isAct = b.dataset.preset === p;
          b.classList.toggle("active", isAct);
          b.setAttribute("aria-pressed", isAct ? "true" : "false");
        });
        this.sessionChat?.setViewportPreset(p);
      });
    });

    // Auto-reload toggle & manual reload
    this.autoReloadBtnEl?.addEventListener("click", () => {
      this.autoReload = !this.autoReload;
      this.syncRevisionPills();
      if (this.autoReload && this.pendingRevisionMtimeMs !== null) {
        this.reloadIframe(this.pendingRevisionMtimeMs, true);
      }
    });

    this.reloadUpdateBtnEl?.addEventListener("click", () => {
      const mtime = this.pendingRevisionMtimeMs ?? Date.now();
      this.reloadIframe(mtime, true);
      this.flashUpdatedStatus();
    });

    this.root.querySelector("[data-mockup-reload]")?.addEventListener("click", () => {
      this.reloadIframe(Date.now(), true);
    });

    // Pin element mode
    this.pinBtnEl?.addEventListener("click", () => {
      this.togglePinMode();
    });

    this.root.querySelector("[data-mockup-pin-cancel]")?.addEventListener("click", () => {
      this.exitPinMode(true);
    });

    // Restore scroll position after iframe reload
    this.iframeEl?.addEventListener("load", () => {
      if (this.savedScrollPos && this.iframeEl) {
        const { x, y } = this.savedScrollPos;
        this.savedScrollPos = null;
        try {
          this.iframeEl.contentWindow?.scrollTo(x, y);
        } catch {
          // Cross-origin or empty document
        }
      }
      if (this.pinMode) {
        this.inspector?.reattach();
      }
    });
  }

  private attachThreePaneResizers(): void {
    const view = this.viewEl;
    const sidebarHandle = this.root.querySelector<HTMLElement>('[data-resizer="mockups-sidebar"]');
    const chatHandle = this.root.querySelector<HTMLElement>('[data-resizer="mockups-chat"]');
    const sidebarPane = this.root.querySelector<HTMLElement>(".mockups-sidebar");
    const chatPane = this.root.querySelector<HTMLElement>(".mockups-chat-pane");
    if (view && sidebarHandle && chatHandle && sidebarPane && chatPane) {
      this.resizers = attachMockupThreePaneResizers({
        container: view,
        sidebarHandle,
        chatHandle,
        sidebarPane,
        chatPane,
      });
    }
  }

  private setGalleryCollapsed(collapsed: boolean): void {
    this.galleryCollapsed = collapsed;
    if (this.viewEl) {
      this.viewEl.setAttribute("data-gallery-collapsed", collapsed ? "true" : "false");
    }
    const toggleBtn = this.root.querySelector<HTMLButtonElement>("[data-mockups-toggle-gallery]");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    }
    this.resizers?.sync();
  }

  private setCoverPane(pane: CoverMockupPane): void {
    this.coverPane = pane;
    if (this.viewEl) {
      this.viewEl.setAttribute("data-cover-pane", pane);
    }
    this.syncCoverTabStates();
  }

  private syncCoverTabStates(): void {
    const tabs = Array.from(
      this.root.querySelectorAll<HTMLButtonElement>("[data-mockups-cover-tab]")
    );
    tabs.forEach((btn) => {
      const active = btn.dataset.mockupsCoverTab === this.coverPane;
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.tabIndex = active ? 0 : -1;
    });
  }

  private syncRefreshButtonsDisabled(disabled: boolean): void {
    this.root.querySelectorAll<HTMLButtonElement>("[data-mockups-retry]").forEach((btn) => {
      btn.disabled = disabled;
    });
  }

  private renderGalleryLists(): void {
    const count = this.mockups.length;
    const titleEl = this.root.querySelector("[data-mk-sidebar-title]");
    if (titleEl) titleEl.textContent = `Mockups (${count})`;
    const trigLabel = this.root.querySelector("[data-mk-trigger-label]");
    if (trigLabel) trigLabel.textContent = `Gallery (${count})`;
    if (this.galleryCountBadgeEl) {
      this.galleryCountBadgeEl.textContent = String(count);
    }

    const activeId = this.selectedId;
    const pendingPrompts = this.snapshot?.pendingPrompts ?? [];

    const html = this.mockups
      .map((m) => {
        const isActive = m.id === activeId;
        const slugLow = (m.slug ?? "").toLowerCase();
        const hasPendingPrompt =
          Boolean(m.active_prompt && (!m.active_prompt.status || m.active_prompt.status === "pending")) ||
          pendingPrompts.some(
            (p) =>
              (!p.status || p.status === "pending") &&
              ((p.mockupId && p.mockupId.toLowerCase() === m.id.toLowerCase()) ||
                (slugLow && p.mockupSlug && p.mockupSlug.toLowerCase() === slugLow))
          );
        const unread = m.unread_count ?? 0;
        const dotHtml = hasPendingPrompt
          ? `<span class="mk-dot is-waiting" title="Waiting for reply" aria-label="Pending prompt"></span>`
          : unread > 0
            ? `<span class="mk-dot is-unread" title="${unread} unread feedback note(s)" aria-label="${unread} unread"></span>`
            : "";

        const projPill =
          !this.embedScope.embedMode && m.projectId
            ? `<span class="s-proj">${escHtml(m.projectId)}</span>`
            : "";

        return `
          <button
            type="button"
            role="option"
            aria-selected="${isActive ? "true" : "false"}"
            class="mockup-item ${isActive ? "active" : ""}"
            data-mockup-id="${escHtml(m.id)}"
          >
            <div class="mockup-item-top">
              <span class="mockup-item-title">${escHtml(m.title || m.fileName)}</span>
              ${dotHtml}
            </div>
            <div class="mockup-item-meta">
              ${projPill}
              <span class="muted">${escHtml(m.relPath || m.fileName)}</span>
            </div>
          </button>
        `;
      })
      .join("");

    if (this.sidebarListEl) this.sidebarListEl.innerHTML = html;
    if (this.galleryDialogListEl) this.galleryDialogListEl.innerHTML = html;
  }

  private syncStageHeaderAndIframe(active: MockupEntry): void {
    const meta = PRESETS.find((p) => p.id === this.preset) ?? PRESETS[2]!;
    if (this.stageTitleEl) {
      this.stageTitleEl.textContent = active.slug || active.title || active.fileName;
    }
    if (this.rawLinkEl) {
      this.rawLinkEl.href = active.url || `/api/mockup?id=${encodeURIComponent(active.id)}`;
    }
    if (this.iframeEl) {
      this.iframeEl.style.width = meta.width;
      this.iframeEl.title = active.title || active.fileName;

      const assetMtime = active.mtimeMs ?? 0;
      if (this.lastRenderedIframeId !== active.id) {
        this.lastRenderedIframeId = active.id;
        this.lastRenderedAssetMtimeMs = assetMtime;
        this.pendingRevisionMtimeMs = null;
        this.iframeEl.src = buildIframeSrc(active, assetMtime || undefined);
      } else if (assetMtime > 0 && assetMtime !== this.lastRenderedAssetMtimeMs) {
        if (this.autoReload && !this.pinMode) {
          this.reloadIframe(assetMtime, true);
        } else {
          this.pendingRevisionMtimeMs = assetMtime;
        }
      }
    }
    this.syncRevisionPills();
  }

  private reloadIframe(mtimeMs: number, preserveScroll: boolean): void {
    const active = this.getActiveMockup();
    if (!active || !this.iframeEl) return;
    if (preserveScroll) {
      try {
        const win = this.iframeEl.contentWindow;
        if (win) {
          this.savedScrollPos = { x: win.scrollX || 0, y: win.scrollY || 0 };
        }
      } catch {
        this.savedScrollPos = null;
      }
    }
    this.lastRenderedAssetMtimeMs = mtimeMs;
    this.pendingRevisionMtimeMs = null;
    this.iframeEl.src = buildIframeSrc(active, mtimeMs);
    this.syncRevisionPills();
  }

  private syncRevisionPills(): void {
    if (this.autoReloadBtnEl) {
      this.autoReloadBtnEl.setAttribute("aria-pressed", this.autoReload ? "true" : "false");
      this.autoReloadBtnEl.classList.toggle("is-auto", this.autoReload);
    }
    if (this.autoReloadLabelEl && this.flashTimer === null) {
      this.autoReloadLabelEl.textContent = this.autoReload ? "Auto-reload" : "Manual";
    }
    if (this.reloadUpdateBtnEl) {
      this.reloadUpdateBtnEl.hidden = this.pendingRevisionMtimeMs === null;
    }
  }

  private flashUpdatedStatus(): void {
    if (!this.autoReloadLabelEl) return;
    if (this.flashTimer !== null) {
      window.clearTimeout(this.flashTimer);
    }
    this.autoReloadLabelEl.textContent = "Updated just now";
    this.flashTimer = window.setTimeout(() => {
      this.flashTimer = null;
      this.syncRevisionPills();
    }, 3000);
  }

  private togglePinMode(): void {
    if (this.pinMode) {
      this.exitPinMode(false);
    } else {
      this.enterPinMode();
    }
  }

  private enterPinMode(): void {
    this.pinMode = true;
    if (this.viewEl) this.viewEl.setAttribute("data-pin-mode", "true");
    if (this.pinBtnEl) {
      this.pinBtnEl.setAttribute("aria-pressed", "true");
      this.pinBtnEl.classList.add("active");
    }
    if (this.pinBannerEl) this.pinBannerEl.hidden = false;
    if (isNarrowCoverViewportMockup()) {
      this.setCoverPane("canvas");
    }
    this.sessionChat?.setPinMode(true);
    this.inspector?.setActive(true);
    this.announce("Pin element mode active. Click an element in the preview or press Escape to cancel.");
  }

  private exitPinMode(restoreFocus: boolean): void {
    if (!this.pinMode) return;
    this.pinMode = false;
    if (this.viewEl) this.viewEl.setAttribute("data-pin-mode", "false");
    if (this.pinBtnEl) {
      this.pinBtnEl.setAttribute("aria-pressed", "false");
      this.pinBtnEl.classList.remove("active");
    }
    if (this.pinBannerEl) this.pinBannerEl.hidden = true;
    this.sessionChat?.setPinMode(false);
    this.inspector?.setActive(false);
    if (restoreFocus) {
      this.pinBtnEl?.focus();
    }
  }

  private handleElementPinned(ctx: MockupElementContext): void {
    this.exitPinMode(false);
    const isNarrow = isNarrowCoverViewportMockup();
    if (isNarrow) {
      this.setCoverPane("chat");
    }
    this.sessionChat?.addPinnedElement(ctx, true);
    const label = ctx.selector || ctx.tag || "element";
    this.announce(`Pinned ${label} to Chat`);
  }

  private updateUnreadBadge(count: number): void {
    if (!this.unreadBadgeEl) return;
    const countSpan = this.unreadBadgeEl.querySelector("[data-msc-unread-count]");
    if (count > 0) {
      this.unreadBadgeEl.hidden = false;
      if (countSpan) countSpan.textContent = String(count);
    } else {
      this.unreadBadgeEl.hidden = true;
    }
  }

  private async handleCopyShareLink(): Promise<void> {
    const active = this.getActiveMockup();
    if (!active) return;
    const sp = new URLSearchParams();
    sp.set("tab", "mockups");
    sp.set("mockup", active.id);
    const sid = this.sessionChat?.getBoundSessionId();
    if (sid) sp.set("session", sid);
    if (this.embedScope.embedMode) {
      sp.set("embed", "1");
      if (this.embedScope.lockedWorkspace) sp.set("workspace", this.embedScope.lockedWorkspace);
      if (this.embedScope.lockedIde) sp.set("ide", this.embedScope.lockedIde);
    } else if (this.currentProject) {
      sp.set("project", this.currentProject);
    }
    const qs = sp.toString();
    let shareUrl = `?${qs}`;
    try {
      if (
        typeof window !== "undefined" &&
        window.location.origin &&
        window.location.origin.startsWith("http")
      ) {
        shareUrl = `${window.location.origin}${window.location.pathname}?${qs}`;
      }
    } catch {
      // Keep relative URL inside opaque webview origins
    }
    const ok = await copyTextSafe(shareUrl);
    if (ok) {
      this.sessionChat?.flashCopyLinkSuccess();
      this.announce("Copied addressable mockup link to clipboard.");
    } else {
      this.announce("Failed to copy link.");
    }
  }

  private announce(message: string): void {
    if (!this.liveEl) return;
    this.liveEl.textContent = "";
    window.requestAnimationFrame(() => {
      if (this.liveEl) this.liveEl.textContent = message;
    });
  }
}

function isNarrowCoverViewportMockup(): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia("(max-width: 639px)").matches;
  } catch {
    return false;
  }
}
