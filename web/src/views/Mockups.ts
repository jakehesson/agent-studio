import { fetchMockups } from "../api.js";
import {
  MockupSessionChat,
  isIdeAllowedInEmbed,
  type ViewportPreset,
} from "../components/MockupSessionChat.js";
import type {
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
  IdeFilter,
  IdeSource,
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

const ASSET_RELOAD_DEBOUNCE_MS = 400;
const CAP_TOKEN_REFRESH_THRESHOLD_MS = 600_000;

export function resolveNewDraftNotification(
  prevIds: Set<string>,
  nextMockups: MockupEntry[],
  activeMockupId: string | null
): { autoSelectId: string | null; bannerMockup: MockupEntry | null } {
  const newDrafts = nextMockups.filter(
    (m) => !prevIds.has(m.id) && (m.is_stub === true || m.activity?.active === true)
  );
  if (newDrafts.length === 0) {
    return { autoSelectId: null, bannerMockup: null };
  }
  const newest = [...newDrafts].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))[0]!;
  if (!activeMockupId) {
    return { autoSelectId: newest.id, bannerMockup: null };
  }
  if (newest.id.toLowerCase() === activeMockupId.toLowerCase()) {
    return { autoSelectId: null, bannerMockup: null };
  }
  return { autoSelectId: null, bannerMockup: newest };
}

export function shouldAutoReloadAsset(opts: {
  autoReload: boolean;
  pinMode: boolean;
  isSameMockup: boolean;
}): boolean {
  return Boolean(opts.autoReload && !opts.pinMode && opts.isSameMockup);
}

export function isSafeMockupPreviewUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return false;
  if (trimmed.startsWith("//")) return false;
  if (
    !trimmed.startsWith("/api/mockup-p/") &&
    !trimmed.startsWith("/api/mockup?") &&
    !trimmed.startsWith("/api/mockup/") &&
    trimmed !== "/api/mockup"
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed, "http://studio.local");
    if (parsed.origin !== "http://studio.local") return false;
    const p = parsed.pathname;
    return (
      p.startsWith("/api/mockup-p/") ||
      p === "/api/mockup" ||
      p.startsWith("/api/mockup/")
    );
  } catch {
    return false;
  }
}

function resolveSafeMockupUrl(mockup: MockupEntry): string | null {
  const candidate =
    typeof mockup.url === "string"
      ? mockup.url
      : `/api/mockup?id=${encodeURIComponent(mockup.id)}`;
  return isSafeMockupPreviewUrl(candidate) ? candidate : null;
}

function buildIframeSrc(mockup: MockupEntry, mtimeMs?: number): string {
  const base = resolveSafeMockupUrl(mockup);
  if (!base) return "about:blank";
  const sep = base.includes("?") ? "&" : "?";
  const next = `${base}${sep}t=${mtimeMs ?? mockup.mtimeMs ?? Date.now()}`;
  return isSafeMockupPreviewUrl(next) ? next : "about:blank";
}

function clampScrollCoord(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(1_000_000, Math.round(raw)));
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
  private currentIde?: IdeSource | IdeFilter;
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
  private pendingDebouncedAssetMtimeMs: number | null = null;
  private lastRenderedIframeId: string | null = null;
  private lastRenderedAssetMtimeMs = 0;
  private lastListRefreshAt = 0;
  private bannerMockupId: string | null = null;
  private dismissedStubBannerIds = new Set<string>();
  private justFinishedStub = false;

  private loading = false;
  private loadSeq = 0;
  private errorMsg: string | null = null;
  private shellMounted = false;
  private flashTimer: number | null = null;
  private assetReloadTimer: number | null = null;
  private lastScrollPos: { x: number; y: number } = { x: 0, y: 0 };
  private pendingRestoreScrollPos: { x: number; y: number } | null = null;
  private bridgeMessageBound = false;
  private savedChatFocusEl: HTMLElement | null = null;
  private savedChatSelection: { start: number | null; end: number | null } | null = null;
  private savedChatScrollTop: number | null = null;

  private resizers: PanelResizerHandle | null = null;
  private inspector: MockupInspectorHandle | null = null;
  private sessionChat: MockupSessionChat | null = null;

  private viewEl: HTMLElement | null = null;
  private liveEl: HTMLElement | null = null;
  private stubBannerEl: HTMLElement | null = null;
  private stubBannerTextEl: HTMLElement | null = null;
  private stubBannerJumpEl: HTMLButtonElement | null = null;
  private stubBannerDismissEl: HTMLButtonElement | null = null;
  private sidebarListEl: HTMLElement | null = null;
  private galleryDialogEl: HTMLDialogElement | null = null;
  private galleryDialogListEl: HTMLElement | null = null;
  private iframeEl: HTMLIFrameElement | null = null;
  private stageTitleEl: HTMLElement | null = null;
  private rawLinkEl: HTMLAnchorElement | null = null;
  private autoReloadBtnEl: HTMLButtonElement | null = null;
  private autoReloadLabelEl: HTMLElement | null = null;
  private reloadUpdateBtnEl: HTMLButtonElement | null = null;
  private reloadBtnEl: HTMLButtonElement | null = null;
  private stageFallbackEl: HTMLElement | null = null;
  private pinBtnEl: HTMLButtonElement | null = null;
  private pinBannerEl: HTMLElement | null = null;
  private unreadBadgeEl: HTMLElement | null = null;
  private workingDotEl: HTMLElement | null = null;
  private workingSrEl: HTMLElement | null = null;
  private galleryCountBadgeEl: HTMLElement | null = null;

  constructor(root: HTMLElement, opts: MockupsViewOptions = {}) {
    this.root = root;
    this.opts = opts;
    this.renderPlaceholder();
  }

  public dispose(): void {
    this.clearFlashTimer();
    this.clearAssetReloadTimer();
    this.teardownWorkspace();
  }

  private clearFlashTimer(): void {
    if (this.flashTimer !== null) {
      window.clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
  }

  private clearAssetReloadTimer(): void {
    if (this.assetReloadTimer !== null) {
      window.clearTimeout(this.assetReloadTimer);
      this.assetReloadTimer = null;
    }
    this.pendingDebouncedAssetMtimeMs = null;
  }

  public onDeactivate(): void {
    this.exitPinMode(false);
    if (this.galleryDialogEl?.open) {
      this.galleryDialogEl.close();
    }
  }

  private teardownWorkspace(): void {
    this.clearFlashTimer();
    this.clearAssetReloadTimer();
    if (
      this.bridgeMessageBound &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("message", this.onBridgeMessage);
      this.bridgeMessageBound = false;
    }
    this.resizers?.destroy();
    this.resizers = null;
    this.inspector?.destroy();
    this.inspector = null;
    this.sessionChat?.dispose();
    this.sessionChat = null;
    this.shellMounted = false;
    this.viewEl = null;
    this.stubBannerEl = null;
    this.stubBannerTextEl = null;
    this.stubBannerJumpEl = null;
    this.stubBannerDismissEl = null;
    this.iframeEl = null;
    this.rawLinkEl = null;
    this.reloadBtnEl = null;
    this.stageFallbackEl = null;
    this.pinBtnEl = null;
    this.workingDotEl = null;
    this.workingSrEl = null;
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
      this.syncCoverWorkingIndicator();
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
      this.syncCoverWorkingIndicator();
    }
  }

  private getEffectiveIde(): IdeSource | IdeFilter | undefined {
    if (this.embedScope.embedMode && this.embedScope.lockedIde) {
      return this.embedScope.lockedIde;
    }
    return this.currentIde;
  }

  public async load(
    projectId: string,
    selectedId?: string,
    workspace?: string,
    urlSessionId?: string,
    ide?: IdeSource | IdeFilter
  ): Promise<void> {
    const seq = ++this.loadSeq;
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    if (selectedId !== undefined) this.selectedId = selectedId || null;
    if (urlSessionId !== undefined) this.pendingUrlSessionId = urlSessionId;
    if (ide !== undefined) this.currentIde = ide;

    this.loading = true;
    this.errorMsg = null;
    if (!this.shellMounted && this.mockups.length === 0) {
      this.renderPlaceholder();
    } else {
      this.syncRefreshButtonsDisabled(true);
    }

    const prevActive = this.getActiveMockup();
    const prevSelectedId = this.selectedId;
    const prevActiveWasStub = Boolean(prevActive?.is_stub);

    const effectiveIde = this.getEffectiveIde();
    try {
      const res = await fetchMockups(
        projectId || undefined,
        this.selectedId || undefined,
        this.currentWorkspace || undefined,
        effectiveIde
      );
      if (seq !== this.loadSeq) return;
      this.lastListRefreshAt = Date.now();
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
            this.currentWorkspace || undefined,
            effectiveIde
          );
          if (seq !== this.loadSeq) return;
          this.lastListRefreshAt = Date.now();
          this.mockups = hydrated.mockups;
        }
      }
      const nextActive = this.getActiveMockup();
      if (
        prevSelectedId &&
        nextActive &&
        prevSelectedId.toLowerCase() === nextActive.id.toLowerCase() &&
        prevActiveWasStub &&
        !nextActive.is_stub
      ) {
        this.justFinishedStub = true;
      }
      if (
        this.bannerMockupId &&
        this.selectedId &&
        this.bannerMockupId.toLowerCase() === this.selectedId.toLowerCase()
      ) {
        this.bannerMockupId = null;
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

    const effIde = this.getEffectiveIde();
    if (
      this.embedScope.embedMode &&
      !isIdeAllowedInEmbed(ev.activity?.ide, effIde)
    ) {
      return;
    }

    if (ev.reasons.includes("list")) {
      void this.refreshGalleryOnly();
    }

    if (
      ev.reasons.includes("activity") ||
      ev.reasons.includes("prompt") ||
      ev.is_stub !== undefined
    ) {
      const targetId = ev.mockupId || ev.activity?.mockupId;
      const targetSlug = (ev.slug || ev.activity?.slug || "").toLowerCase();
      let updatedAny = false;
      for (const m of this.mockups) {
        const matches =
          (targetId && m.id.toLowerCase() === targetId.toLowerCase()) ||
          (targetSlug && (m.slug ?? "").toLowerCase() === targetSlug);
        if (!matches) continue;
        if (ev.is_stub !== undefined && m.is_stub !== ev.is_stub) {
          if (
            this.selectedId &&
            m.id.toLowerCase() === this.selectedId.toLowerCase() &&
            Boolean(m.is_stub) &&
            !ev.is_stub
          ) {
            this.justFinishedStub = true;
          }
          m.is_stub = ev.is_stub;
          updatedAny = true;
        }
        if (ev.reasons.includes("activity") || ev.reasons.includes("prompt")) {
          if (ev.activity !== undefined) {
            m.activity = ev.activity;
            if (!ev.activity || ev.activity.phase !== "waiting") {
              m.active_prompt = null;
            }
            updatedAny = true;
          } else if (ev.reasons.includes("prompt")) {
            m.active_prompt = null;
            updatedAny = true;
          }
        }
        if (typeof ev.unreadCount === "number") {
          m.unread_count = ev.unreadCount;
          updatedAny = true;
        }
      }
      if (updatedAny && this.shellMounted) {
        this.renderGalleryLists();
      }
    }

    const active = this.getActiveMockup();
    if (!active) return;

    const evMockupId = ev.mockupId || ev.activity?.mockupId;
    const evSlug = ev.slug || ev.activity?.slug;
    const matchesActive =
      !evMockupId ||
      evMockupId.toLowerCase() === active.id.toLowerCase() ||
      (evSlug && active.slug && evSlug.toLowerCase() === active.slug.toLowerCase());
    if (!matchesActive) return;

    if (ev.is_stub !== undefined) {
      const wasStub = Boolean(active.is_stub);
      active.is_stub = ev.is_stub;
      if (wasStub && !ev.is_stub) {
        this.justFinishedStub = true;
      }
      this.sessionChat?.setIsStub(ev.is_stub);
      this.syncRevisionPills();
      this.syncCoverWorkingIndicator();
      if (this.justFinishedStub && !ev.reasons.includes("asset")) {
        this.justFinishedStub = false;
        this.flashUpdatedStatus("Live preview ready");
      }
    }

    if (ev.reasons.includes("activity")) {
      this.sessionChat?.setLiveActivity(ev.activity ?? null);
      this.syncCoverWorkingIndicator();
    } else if (ev.reasons.includes("prompt") && (!ev.activity || ev.activity.phase !== "waiting")) {
      this.sessionChat?.clearServerActivePrompt();
      this.syncCoverWorkingIndicator();
    }

    if (ev.reasons.includes("asset")) {
      const nextMtime = ev.assetMtimeMs ?? Date.now();
      if (nextMtime !== this.lastRenderedAssetMtimeMs) {
        active.mtimeMs = nextMtime;
        if (
          shouldAutoReloadAsset({
            autoReload: this.autoReload,
            pinMode: this.pinMode,
            isSameMockup: matchesActive,
          })
        ) {
          this.scheduleDebouncedAssetReload(active.id, nextMtime);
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
    const seq = this.loadSeq;
    try {
      const res = await fetchMockups(
        this.currentProject || undefined,
        this.selectedId || undefined,
        this.currentWorkspace || undefined,
        this.getEffectiveIde()
      );
      if (seq !== this.loadSeq) return;
      this.lastListRefreshAt = Date.now();
      const prevIds = new Set(this.mockups.map((m) => m.id));
      const prevActive = this.getActiveMockup();
      const prevActiveWasStub = Boolean(prevActive?.is_stub);

      this.mockups = res.mockups;
      if (this.mockups.length === 0) {
        this.selectedId = null;
        this.bannerMockupId = null;
        this.render();
        return;
      }

      const { autoSelectId, bannerMockup } = resolveNewDraftNotification(
        prevIds,
        this.mockups,
        this.selectedId
      );
      if (autoSelectId) {
        this.selectedId = autoSelectId;
        this.bannerMockupId = null;
        this.render();
        return;
      }

      if (!matchMockupByTarget(this.mockups, this.selectedId)) {
        this.selectedId = this.mockups[0]?.id ?? null;
        if (
          this.bannerMockupId &&
          this.selectedId &&
          this.bannerMockupId.toLowerCase() === this.selectedId.toLowerCase()
        ) {
          this.bannerMockupId = null;
        }
        this.render();
        return;
      }

      const nextActive = this.getActiveMockup();
      if (nextActive && prevActiveWasStub && !nextActive.is_stub) {
        this.justFinishedStub = true;
        this.sessionChat?.setIsStub(false);
        this.syncRevisionPills();
      } else if (nextActive && nextActive.is_stub !== undefined) {
        this.sessionChat?.setIsStub(Boolean(nextActive.is_stub));
        this.syncRevisionPills();
      }

      if (bannerMockup && !this.dismissedStubBannerIds.has(bannerMockup.id)) {
        this.bannerMockupId = bannerMockup.id;
        this.announce(
          `New draft '${bannerMockup.title || bannerMockup.fileName}' started`
        );
      } else if (
        this.bannerMockupId &&
        !matchMockupByTarget(this.mockups, this.bannerMockupId)
      ) {
        this.bannerMockupId = null;
      }

      if (this.shellMounted) {
        this.renderGalleryLists();
        this.syncStubBanner();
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
    this.syncStubBanner();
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
        data-has-stub-banner="false"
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
            <span class="msc-tab-working-dot" data-msc-working-dot hidden aria-hidden="true"></span>
            <span class="sr-only" data-msc-working-sr hidden></span>
            <span class="msc-tab-badge is-urgent" data-msc-unread-badge hidden>
              <span data-msc-unread-count>0</span><span class="sr-only" data-msc-unread-sr> pending replies</span>
            </span>
          </button>
          <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-gallery"
            data-mockups-cover-tab="gallery" aria-selected="false" aria-controls="mk-pane-gallery">
            <span>Gallery</span>
            <span class="msc-tab-badge" data-mk-gallery-count>0</span>
          </button>
        </div>

        <div class="mk-stub-banner" role="status" aria-live="polite" hidden data-mk-stub-banner>
          <div class="mk-stub-banner-msg">
            <span class="mk-dot is-working" aria-hidden="true"></span>
            <span data-mk-stub-banner-text></span>
          </div>
          <div class="mk-stub-banner-actions">
            <button type="button" class="btn-primary btn-sm mk-stub-jump-btn" data-mk-stub-jump>
              Jump to draft
            </button>
            <button type="button" class="btn-secondary btn-sm mk-stub-dismiss-btn" data-mk-stub-dismiss
              aria-label="Dismiss new draft notification">
              Dismiss
            </button>
          </div>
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
                    aria-label="Pin element from preview"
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
                    role="link" aria-disabled="false"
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
              <div class="mockup-stage-fallback" data-mockup-stage-fallback role="alert" hidden>
                <p class="mockup-stage-fallback-title">Preview blocked or unavailable</p>
                <p class="mockup-stage-fallback-sub muted">
                  This mockup preview URL failed safety validation or could not be loaded.
                </p>
                <button type="button" class="btn-secondary btn-sm" data-mockups-retry data-mockup-stage-retry>
                  Retry
                </button>
              </div>
              <iframe class="mockup-frame" sandbox="allow-scripts"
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
    this.stubBannerEl = this.root.querySelector("[data-mk-stub-banner]");
    this.stubBannerTextEl = this.root.querySelector("[data-mk-stub-banner-text]");
    this.stubBannerJumpEl = this.root.querySelector("[data-mk-stub-jump]");
    this.stubBannerDismissEl = this.root.querySelector("[data-mk-stub-dismiss]");
    this.sidebarListEl = this.root.querySelector("[data-mk-sidebar-list]");
    this.galleryDialogEl = this.root.querySelector("[data-mockups-gallery-dialog]");
    this.galleryDialogListEl = this.root.querySelector("[data-mk-gallery-dlg-list]");
    this.iframeEl = this.root.querySelector(".mockup-frame");
    this.stageTitleEl = this.root.querySelector("[data-mockup-title]");
    this.rawLinkEl = this.root.querySelector("[data-mockup-open-raw]");
    this.autoReloadBtnEl = this.root.querySelector("[data-mockup-autoreload-toggle]");
    this.autoReloadLabelEl = this.root.querySelector("[data-mockup-rev-label]");
    this.reloadUpdateBtnEl = this.root.querySelector("[data-mockup-reload-update]");
    this.reloadBtnEl = this.root.querySelector("[data-mockup-reload]");
    this.stageFallbackEl = this.root.querySelector("[data-mockup-stage-fallback]");
    this.pinBtnEl = this.root.querySelector("[data-mockup-pin-btn]");
    this.pinBannerEl = this.root.querySelector("[data-mockup-pin-banner]");
    this.unreadBadgeEl = this.root.querySelector("[data-msc-unread-badge]");
    this.workingDotEl = this.root.querySelector("[data-msc-working-dot]");
    this.workingSrEl = this.root.querySelector("[data-msc-working-sr]");
    this.galleryCountBadgeEl = this.root.querySelector("[data-mk-gallery-count]");

    const chatHost = this.root.querySelector<HTMLElement>("#mk-pane-chat")!;
    this.sessionChat = new MockupSessionChat(chatHost, {
      onCopyLink: () => void this.handleCopyShareLink(),
      onRequestPinToggle: () => this.togglePinMode(),
      onTargetSessionChange: (sid) => {
        const active = this.getActiveMockup();
        if (active) this.opts.onSelectionChange?.(active.id, sid);
      },
      onAfterSend: (res) => {
        const active = this.getActiveMockup();
        if (
          active &&
          (res.delivery === "answered_prompt" ||
            (res.resolvedPrompt && res.resolvedPrompt.status !== "pending"))
        ) {
          active.active_prompt = null;
        }
        this.renderGalleryLists();
        this.syncCoverWorkingIndicator();
      },
      onUnreadCountChange: (count) => {
        this.updateUnreadBadge(count);
        this.syncCoverWorkingIndicator();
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
    this.sessionChat.setVisible(!isNarrowCoverViewportMockup() || this.coverPane === "chat");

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

    // Stub jump banner actions
    this.stubBannerJumpEl?.addEventListener("click", () => {
      const targetId = this.bannerMockupId;
      if (!targetId) return;
      this.bannerMockupId = null;
      this.syncStubBanner();
      this.exitPinMode(false);
      if (isNarrowCoverViewportMockup()) {
        this.setCoverPane("chat");
      }
      if (targetId !== this.selectedId) {
        void this.load(this.currentProject, targetId, this.currentWorkspace);
      }
    });

    this.stubBannerDismissEl?.addEventListener("click", () => {
      if (this.bannerMockupId) {
        this.dismissedStubBannerIds.add(this.bannerMockupId);
      }
      this.bannerMockupId = null;
      this.syncStubBanner();
    });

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
        if (
          this.bannerMockupId &&
          this.bannerMockupId.toLowerCase() === nextId.toLowerCase()
        ) {
          this.bannerMockupId = null;
          this.syncStubBanner();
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

    this.rawLinkEl?.addEventListener("click", (e) => {
      if (this.rawLinkEl?.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
      }
    });

    // Pin element mode
    this.pinBtnEl?.addEventListener("click", () => {
      this.togglePinMode();
    });

    this.root.querySelector("[data-mockup-pin-cancel]")?.addEventListener("click", () => {
      this.exitPinMode(true);
    });

    if (
      !this.bridgeMessageBound &&
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("message", this.onBridgeMessage);
      this.bridgeMessageBound = true;
    }

    // Restore chat composer focus/scroll after iframe reload (scroll inside opaque iframe is restored on as:mockup:ready)
    this.iframeEl?.addEventListener("load", () => {
      if (this.savedChatScrollTop !== null) {
        this.sessionChat?.setStreamScrollTop(this.savedChatScrollTop);
        this.savedChatScrollTop = null;
      }
      if (this.savedChatFocusEl) {
        const focusEl = this.savedChatFocusEl;
        const sel = this.savedChatSelection;
        this.savedChatFocusEl = null;
        this.savedChatSelection = null;
        try {
          if (focusEl.isConnected && document.activeElement !== focusEl) {
            focusEl.focus({ preventScroll: true });
            if (
              sel &&
              sel.start !== null &&
              sel.end !== null &&
              "setSelectionRange" in focusEl &&
              typeof (focusEl as HTMLTextAreaElement).setSelectionRange === "function"
            ) {
              (focusEl as HTMLTextAreaElement).setSelectionRange(sel.start, sel.end);
            }
          }
        } catch {
          // Non-fatal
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
    const prevPane = this.coverPane;
    if (prevPane === "chat" && pane !== "chat") {
      this.sessionChat?.onBeforeHide();
    }
    this.coverPane = pane;
    if (this.viewEl) {
      this.viewEl.setAttribute("data-cover-pane", pane);
    }
    this.syncCoverTabStates();
    if (pane === "chat" && prevPane !== "chat") {
      this.sessionChat?.onAfterShow();
    }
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
        const isWorking = Boolean(m.activity?.active || m.is_stub);
        const draftingBadgeHtml = m.is_stub
          ? `<span class="mk-drafting-badge">${escHtml("Drafting")}</span>`
          : "";
        const dotHtml = hasPendingPrompt
          ? `<span class="mk-dot is-waiting" title="Waiting for reply" aria-label="Pending prompt"></span>`
          : isWorking
            ? `<span class="mk-dot is-working" title="${escHtml(m.activity?.headline || (m.is_stub ? "Drafting mockup" : "Agent working"))}" aria-label="${m.is_stub ? "Drafting mockup" : "Agent working"}"></span>`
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
              ${draftingBadgeHtml || dotHtml ? `<span class="mockup-item-badges">${draftingBadgeHtml}${dotHtml}</span>` : ""}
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
    this.syncCoverWorkingIndicator();
  }

  private onBridgeMessage = (event: MessageEvent): void => {
    if (!this.iframeEl || !this.iframeEl.contentWindow) return;
    if (event.source !== this.iframeEl.contentWindow || event.origin !== "null") return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const rec = data as Record<string, unknown>;

    if (rec.type === "as:mockup:scroll") {
      this.lastScrollPos = {
        x: clampScrollCoord(rec.x),
        y: clampScrollCoord(rec.y),
      };
      return;
    }

    if (rec.type === "as:mockup:ready") {
      if (this.pendingRestoreScrollPos) {
        const targetPos = this.pendingRestoreScrollPos;
        this.pendingRestoreScrollPos = null;
        try {
          // Host -> opaque sandbox ("null" origin) requires targetOrigin: "*" per HTML spec.
          this.iframeEl.contentWindow.postMessage(
            { type: "as:mockup:scrollTo", x: targetPos.x, y: targetPos.y },
            "*"
          );
        } catch {
          // Ignore detached iframe
        }
      }
    }
  };

  private syncStageSecurityAndActions(safeUrl: string | null): void {
    const blocked = safeUrl === null;
    if (this.rawLinkEl) {
      this.rawLinkEl.setAttribute("role", "link");
      if (safeUrl) {
        this.rawLinkEl.href = safeUrl;
        this.rawLinkEl.setAttribute("aria-disabled", "false");
        this.rawLinkEl.tabIndex = 0;
        this.rawLinkEl.title = "Open raw HTML";
        this.rawLinkEl.setAttribute("aria-label", "Open raw mockup in new tab");
        this.rawLinkEl.classList.remove("is-disabled");
      } else {
        this.rawLinkEl.removeAttribute("href");
        this.rawLinkEl.setAttribute("aria-disabled", "true");
        this.rawLinkEl.tabIndex = -1;
        this.rawLinkEl.title = "Preview URL unavailable";
        this.rawLinkEl.setAttribute("aria-label", "Preview URL unavailable");
        this.rawLinkEl.classList.add("is-disabled");
      }
    }
    if (blocked && this.pinMode) {
      this.exitPinMode(false);
    }
    if (this.pinBtnEl) {
      this.pinBtnEl.disabled = blocked;
    }
    if (this.reloadBtnEl) {
      this.reloadBtnEl.disabled = blocked;
    }
    if (this.stageFallbackEl) {
      this.stageFallbackEl.hidden = !blocked;
    }
    if (this.iframeEl) {
      this.iframeEl.hidden = blocked;
    }
  }

  private syncStageHeaderAndIframe(active: MockupEntry): void {
    const meta = PRESETS.find((p) => p.id === this.preset) ?? PRESETS[2]!;
    if (this.stageTitleEl) {
      this.stageTitleEl.textContent = active.slug || active.title || active.fileName;
    }
    const safeUrl = resolveSafeMockupUrl(active);
    this.syncStageSecurityAndActions(safeUrl);
    if (this.iframeEl) {
      this.iframeEl.style.width = meta.width;
      this.iframeEl.title = active.title || active.fileName;

      const assetMtime = active.mtimeMs ?? 0;
      if (!safeUrl) {
        this.clearFlashTimer();
        this.clearAssetReloadTimer();
        this.lastScrollPos = { x: 0, y: 0 };
        this.pendingRestoreScrollPos = null;
        this.lastRenderedIframeId = null;
        this.lastRenderedAssetMtimeMs = 0;
        this.pendingRevisionMtimeMs = null;
        if (this.iframeEl.src !== "about:blank") {
          this.iframeEl.src = "about:blank";
        }
      } else if (this.lastRenderedIframeId !== active.id) {
        this.clearFlashTimer();
        this.clearAssetReloadTimer();
        this.lastScrollPos = { x: 0, y: 0 };
        this.pendingRestoreScrollPos = null;
        this.lastRenderedIframeId = active.id;
        this.lastRenderedAssetMtimeMs = assetMtime;
        this.pendingRevisionMtimeMs = null;
        this.iframeEl.src = buildIframeSrc(active, assetMtime || undefined);
      } else if (assetMtime > 0 && assetMtime !== this.lastRenderedAssetMtimeMs) {
        if (this.autoReload && !this.pinMode) {
          this.reloadIframe(assetMtime, true);
          if (this.justFinishedStub) {
            this.justFinishedStub = false;
            this.flashUpdatedStatus("Live preview ready");
          }
        } else {
          this.pendingRevisionMtimeMs = assetMtime;
        }
      }
    }
    this.syncRevisionPills();
  }

  private scheduleDebouncedAssetReload(mockupId: string, mtimeMs: number): void {
    if (this.assetReloadTimer !== null) {
      window.clearTimeout(this.assetReloadTimer);
    }
    this.pendingDebouncedAssetMtimeMs = mtimeMs;
    this.assetReloadTimer = window.setTimeout(() => {
      this.assetReloadTimer = null;
      const targetMtime = this.pendingDebouncedAssetMtimeMs ?? mtimeMs;
      this.pendingDebouncedAssetMtimeMs = null;
      const current = this.getActiveMockup();
      if (!current || current.id !== mockupId) return;
      if (
        !shouldAutoReloadAsset({
          autoReload: this.autoReload,
          pinMode: this.pinMode,
          isSameMockup: true,
        })
      ) {
        this.pendingRevisionMtimeMs = targetMtime;
        this.syncRevisionPills();
        return;
      }
      this.reloadIframe(targetMtime, true);
      if (this.justFinishedStub) {
        this.justFinishedStub = false;
        this.flashUpdatedStatus("Live preview ready");
      } else {
        this.flashUpdatedStatus();
      }
      this.announce(`Updated preview for ${current.title || current.fileName}`);
    }, ASSET_RELOAD_DEBOUNCE_MS);
  }

  private reloadIframe(mtimeMs: number, preserveScroll: boolean): void {
    this.clearAssetReloadTimer();
    const active = this.getActiveMockup();
    if (!active || !this.iframeEl) return;

    if (
      this.lastListRefreshAt > 0 &&
      Date.now() - this.lastListRefreshAt > CAP_TOKEN_REFRESH_THRESHOLD_MS
    ) {
      void this.refreshBeforeReloadIframe(active.id, mtimeMs, preserveScroll, this.loadSeq);
      return;
    }

    this.applyIframeReload(active, mtimeMs, preserveScroll);
  }

  private async refreshBeforeReloadIframe(
    targetId: string,
    mtimeMs: number,
    preserveScroll: boolean,
    seq: number
  ): Promise<void> {
    try {
      const res = await fetchMockups(
        this.currentProject || undefined,
        targetId,
        this.currentWorkspace || undefined,
        this.getEffectiveIde()
      );
      if (seq !== this.loadSeq || !this.shellMounted) return;
      this.lastListRefreshAt = Date.now();
      this.mockups = res.mockups;
    } catch {
      if (seq !== this.loadSeq || !this.shellMounted) return;
    }

    const current = this.getActiveMockup();
    if (!current || current.id !== targetId || !this.iframeEl) return;
    this.applyIframeReload(current, mtimeMs, preserveScroll);
  }

  private applyIframeReload(
    active: MockupEntry,
    mtimeMs: number,
    preserveScroll: boolean
  ): void {
    if (!this.iframeEl) return;
    const safeUrl = resolveSafeMockupUrl(active);
    this.syncStageSecurityAndActions(safeUrl);
    if (!safeUrl) {
      this.lastRenderedIframeId = null;
      this.lastRenderedAssetMtimeMs = 0;
      this.pendingRevisionMtimeMs = null;
      if (this.iframeEl.src !== "about:blank") {
        this.iframeEl.src = "about:blank";
      }
      this.syncRevisionPills();
      return;
    }

    const chatPaneEl = this.root.querySelector("#mk-pane-chat");
    const activeEl =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    if (activeEl && (activeEl.id === "mscComposerInput" || chatPaneEl?.contains(activeEl))) {
      this.savedChatFocusEl = activeEl;
      if (
        "selectionStart" in activeEl &&
        typeof (activeEl as HTMLTextAreaElement).selectionStart === "number"
      ) {
        this.savedChatSelection = {
          start: (activeEl as HTMLTextAreaElement).selectionStart,
          end: (activeEl as HTMLTextAreaElement).selectionEnd,
        };
      } else {
        this.savedChatSelection = null;
      }
    } else {
      this.savedChatFocusEl = null;
      this.savedChatSelection = null;
    }
    this.savedChatScrollTop = this.sessionChat ? this.sessionChat.getStreamScrollTop() : null;

    if (preserveScroll) {
      this.pendingRestoreScrollPos = { ...this.lastScrollPos };
    } else {
      this.pendingRestoreScrollPos = null;
      this.lastScrollPos = { x: 0, y: 0 };
    }
    this.lastRenderedIframeId = active.id;
    this.lastRenderedAssetMtimeMs = mtimeMs;
    this.pendingRevisionMtimeMs = null;
    this.iframeEl.src = buildIframeSrc(active, mtimeMs);
    if (this.savedChatScrollTop !== null) {
      this.sessionChat?.setStreamScrollTop(this.savedChatScrollTop);
    }
    this.syncRevisionPills();
  }

  private syncStubBanner(): void {
    if (!this.stubBannerEl) return;
    const target = this.bannerMockupId
      ? matchMockupByTarget(this.mockups, this.bannerMockupId)
      : undefined;
    if (
      !target ||
      (this.selectedId && target.id.toLowerCase() === this.selectedId.toLowerCase())
    ) {
      this.bannerMockupId = null;
      this.stubBannerEl.hidden = true;
      this.viewEl?.setAttribute("data-has-stub-banner", "false");
      return;
    }
    const title = target.title || target.fileName;
    if (this.stubBannerTextEl) {
      this.stubBannerTextEl.textContent = `New draft '${title}' started`;
    }
    this.stubBannerEl.hidden = false;
    this.viewEl?.setAttribute("data-has-stub-banner", "true");
  }

  private syncRevisionPills(): void {
    const isStub = Boolean(this.getActiveMockup()?.is_stub);
    if (this.autoReloadBtnEl) {
      this.autoReloadBtnEl.setAttribute("aria-pressed", this.autoReload ? "true" : "false");
      this.autoReloadBtnEl.classList.toggle("is-auto", this.autoReload);
      this.autoReloadBtnEl.classList.toggle("is-drafting", this.autoReload && isStub);
    }
    if (this.autoReloadLabelEl && this.flashTimer === null) {
      this.autoReloadLabelEl.textContent = this.autoReload
        ? isStub
          ? "Drafting live…"
          : "Auto-reload"
        : "Manual";
    }
    if (this.reloadUpdateBtnEl) {
      this.reloadUpdateBtnEl.hidden = this.pendingRevisionMtimeMs === null;
    }
  }

  private flashUpdatedStatus(label = "Updated just now"): void {
    if (!this.autoReloadLabelEl) return;
    if (this.flashTimer !== null) {
      window.clearTimeout(this.flashTimer);
    }
    this.autoReloadLabelEl.textContent = label;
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

  private hasActivePendingPrompt(): boolean {
    if (this.sessionChat?.hasPendingPrompts()) return true;
    const active = this.getActiveMockup();
    if (!active) return false;
    const effIde = this.getEffectiveIde();
    if (
      active.active_prompt &&
      (!active.active_prompt.status || active.active_prompt.status === "pending") &&
      (!this.embedScope.embedMode || isIdeAllowedInEmbed(active.active_prompt.ide, effIde))
    ) {
      return true;
    }
    const slugLow = (active.slug ?? "").toLowerCase();
    return (this.snapshot?.pendingPrompts ?? []).some(
      (p) =>
        (!p.status || p.status === "pending") &&
        (!this.embedScope.embedMode || isIdeAllowedInEmbed(p.ide, effIde)) &&
        ((p.mockupId && p.mockupId.toLowerCase() === active.id.toLowerCase()) ||
          (slugLow && p.mockupSlug && p.mockupSlug.toLowerCase() === slugLow))
    );
  }

  private updateUnreadBadge(count: number): void {
    if (!this.unreadBadgeEl) return;
    const countSpan = this.unreadBadgeEl.querySelector("[data-msc-unread-count]");
    const srSpan = this.unreadBadgeEl.querySelector("[data-msc-unread-sr]");
    const hasPending = this.hasActivePendingPrompt();
    if (count > 0) {
      this.unreadBadgeEl.hidden = false;
      this.unreadBadgeEl.classList.toggle("is-urgent", hasPending);
      if (countSpan) countSpan.textContent = String(count);
      if (srSpan) {
        srSpan.textContent = hasPending
          ? count === 1
            ? " pending reply"
            : " pending replies"
          : count === 1
            ? " unread note"
            : " unread notes";
      }
    } else {
      this.unreadBadgeEl.hidden = true;
    }
    this.syncCoverWorkingIndicator();
  }

  private syncCoverWorkingIndicator(): void {
    if (!this.workingDotEl) return;
    const active = this.getActiveMockup();
    const isWorking = Boolean(
      this.sessionChat?.isAgentActivelyWorking() || active?.activity?.active || active?.is_stub
    );
    const hasPendingPrompt = this.hasActivePendingPrompt();
    const showDot = isWorking && !hasPendingPrompt;
    this.workingDotEl.hidden = !showDot;
    if (this.workingSrEl) {
      this.workingSrEl.hidden = !showDot;
      this.workingSrEl.textContent = showDot ? " Agent working" : "";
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
