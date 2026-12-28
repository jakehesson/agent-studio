import {
  fetchMockups,
  patchMockupViewports,
} from "../api.js";
import {
  MockupSessionChat,
  doesPromptMatchMockup,
  isIdeAllowedInEmbed,
  type ViewportPreset,
} from "../components/MockupSessionChat.js";
import type {
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
  IdeFilter,
  IdeSource,
  MockupAgentActivity,
  MockupElementContext,
  MockupEntry,
  MockupSseEvent,
  MockupViewportPreset,
  MockupViewportScale,
  PendingHumanPrompt,
  ReplyCapabilities,
  ReplyToHostRequest,
  ReplyToHostResult,
  ResolvedProjectMockupViewports,
  SessionSnapshot,
  ViewportCategory,
} from "../types.js";
import { copyTextSafe, escHtml } from "../utils.js";
import { createMockupInspector, type MockupInspectorHandle } from "../utils/mockupInspector.js";
import {
  BUILTIN_MOCKUP_VIEWPORT_PRESETS,
  VIEWPORT_CATEGORY_LABELS,
  canonicalizeViewportPresetId,
  clampScaleValue,
  computeEffectiveScale,
  createDefaultViewportConfig,
  formatScaleLabel,
  formatViewportChatTag,
  formatViewportReadout,
  getEffectiveDimensions,
  loadLocalViewportConfig,
  mergeViewportConfig,
  normalizeScaleOption,
  saveLocalViewportConfig,
  slugifyViewportId,
} from "../utils/mockupViewports.js";
import {
  attachMockupThreePaneResizers,
  type PanelResizerHandle,
} from "../utils/panelResizer.js";

const BUILTIN_PRESET_IDS = new Set(
  BUILTIN_MOCKUP_VIEWPORT_PRESETS.map((p) => p.id)
);

type MkIconName =
  | "mockups"
  | "refresh"
  | "collapseLeft"
  | "search"
  | "inspect"
  | "copy"
  | "check"
  | "external"
  | "close"
  | "alert"
  | "sliders"
  | "rotate"
  | "zoom"
  | "plus"
  | "trash";

const MK_ICON_PATHS: Record<MkIconName, string> = {
  mockups: '<rect x="3" y="3.5" width="14" height="13" rx="2"/><path d="M8.5 3.5v13M3 7.5h5.5"/>',
  refresh: '<path d="M16 6.5A6.5 6.5 0 0 0 4.8 7.4M4 13.5a6.5 6.5 0 0 0 11.2-.9"/><path d="M16 3.5v3h-3M4 16.5v-3h3"/>',
  collapseLeft: '<path d="M12.5 5.5L8 10l4.5 4.5"/><path d="M4.5 4.5v11"/>',
  search: '<circle cx="8.8" cy="8.8" r="5"/><path d="M12.6 12.6l3.9 3.9"/>',
  inspect: '<circle cx="10" cy="10" r="5.5"/><path d="M10 2.5v3M10 14.5v3M2.5 10h3M14.5 10h3"/>',
  copy: '<rect x="7" y="7" width="9" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>',
  check: '<path d="M4.5 10.4l3.5 3.5 7.5-7.8"/>',
  external: '<path d="M11.5 3.5h5v5M16.5 3.5L9.5 10.5M14.5 11.5v4a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h4"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  alert: '<circle cx="10" cy="10" r="7"/><path d="M10 6.5v4.3M10 13.5h.01"/>',
  sliders: '<path d="M3.5 6h13M3.5 10h13M3.5 14h13"/><circle cx="7" cy="6" r="1.5" fill="var(--surface-1)"/><circle cx="13" cy="10" r="1.5" fill="var(--surface-1)"/><circle cx="9" cy="14" r="1.5" fill="var(--surface-1)"/>',
  rotate: '<rect x="4" y="6" width="8" height="10.5" rx="1.5"/><path d="M12 10h3a1.5 1.5 0 0 1 1.5 1.5v3.5A1.5 1.5 0 0 1 15 16.5h-3M14.5 3.5a4 4 0 0 1 2 3.5M16.5 7l-1.5-1.2M16.5 7l1.2-1.5"/>',
  zoom: '<circle cx="9" cy="9" r="5"/><path d="M12.8 12.8l3.7 3.7M9 6.8v4.4M6.8 9h4.4"/>',
  plus: '<path d="M10 4.5v11M4.5 10h11"/>',
  trash: '<path d="M4.5 6h11M8 6V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6M6.5 6l.5 9.5a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9L13.5 6"/>',
};

function mkIcon(name: MkIconName, size = 15, className = ""): string {
  const cls = className ? ` class="${escHtml(className)}"` : "";
  return `<svg${cls} viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${MK_ICON_PATHS[name]}</svg>`;
}

type CoverMockupPane = "canvas" | "chat" | "gallery";

export interface MockupsViewOptions {
  getReplyCapabilities?: () => ReplyCapabilities;
  onReplyToHost?: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
  onCancelPrompt?: (promptId: string, reason?: string) => Promise<ReplyToHostResult>;
  onSelectionChange?: (mockupId: string, sessionId: string) => void;
}

const ASSET_RELOAD_DEBOUNCE_MS = 180;
const CAP_TOKEN_REFRESH_THRESHOLD_MS = 600_000;
const RELOAD_PULSE_MS = 600;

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
  private viewportConfig: ResolvedProjectMockupViewports = createDefaultViewportConfig();
  private viewportsWritable = false;
  private lastViewportProjectKey: string | null = null;
  private preset: ViewportPreset = "desktop-1920";
  private scale: MockupViewportScale = "fit";
  private rotated = false;
  private vpDialogCategory: ViewportCategory | "all" = "all";
  private vpDialogQuery = "";
  private vpDraftSelected = new Set<string>();
  private vpDraftDefaultPreset = "desktop-1920";
  private vpDraftDefaultScale: MockupViewportScale = "fit";
  private vpDraftCustomPresets: MockupViewportPreset[] = [];
  private vpSaving = false;
  private stageResizeObserver: ResizeObserver | null = null;
  private controlValuesByMockup = new Map<string, Record<string, string | boolean | number>>();
  private controlDefaultsByMockup = new Map<string, Record<string, string | boolean | number>>();
  private coverPane: CoverMockupPane = "canvas";
  private galleryCollapsed = false;
  private galleryQuery = "";
  private galleryStatusFilter: "all" | "waiting" | "drafting" = "all";
  private autoReload = true;
  private pinMode = false;
  private pendingRevisionMtimeMs: number | null = null;
  private pendingDebouncedAssetMtimeMs: number | null = null;
  private lastRenderedIframeId: string | null = null;
  private lastRenderedAssetMtimeMs = 0;
  private lastRenderedSafeUrl: string | null = null;
  private lastListRefreshAt = 0;
  private sawConnectionDrop = false;
  private bannerMockupId: string | null = null;
  private dismissedStubBannerIds = new Set<string>();
  private justFinishedStub = false;

  private loading = false;
  private loadSeq = 0;
  private errorMsg: string | null = null;
  private shellMounted = false;
  private flashTimer: number | null = null;
  private copyPathTimer: number | null = null;
  private assetReloadTimer: number | null = null;
  private reloadPulseTimer: number | null = null;
  private reloadPulseActive = false;
  private reloadPulseLabel = "Live updated";
  private lastLiveHudRenderKey = "";
  private lastHudLiveSummary = "";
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
  private gallerySearchEl: HTMLInputElement | null = null;
  private sidebarListEl: HTMLElement | null = null;
  private galleryDialogEl: HTMLDialogElement | null = null;
  private galleryDialogListEl: HTMLElement | null = null;
  private iframeEl: HTMLIFrameElement | null = null;
  private iframeStageEl: HTMLElement | null = null;
  private frameScaleWrapEl: HTMLElement | null = null;
  private frameShellEl: HTMLElement | null = null;
  private foldGuideEl: HTMLElement | null = null;
  private presetBarEl: HTMLElement | null = null;
  private rotateBtnEl: HTMLButtonElement | null = null;
  private scaleTriggerEl: HTMLButtonElement | null = null;
  private scaleTriggerLabelEl: HTMLElement | null = null;
  private scalePopoverEl: HTMLElement | null = null;
  private scaleRangeEl: HTMLInputElement | null = null;
  private scaleInputEl: HTMLInputElement | null = null;
  private vpConfigBtnEl: HTMLButtonElement | null = null;
  private vpDialogEl: HTMLDialogElement | null = null;
  private vpDialogBodyEl: HTMLElement | null = null;
  private vpDialogSubtitleEl: HTMLElement | null = null;
  private vpDialogStatusEl: HTMLElement | null = null;
  private controlsBarEl: HTMLElement | null = null;
  private liveHudEl: HTMLElement | null = null;
  private liveHudStatusEl: HTMLElement | null = null;
  private stagePathLabelEl: HTMLElement | null = null;
  private stageDimLabelEl: HTMLElement | null = null;
  private stageTitleEl: HTMLElement | null = null;
  private rawLinkEl: HTMLAnchorElement | null = null;
  private autoReloadBtnEl: HTMLButtonElement | null = null;
  private autoReloadLabelEl: HTMLElement | null = null;
  private reloadUpdateBtnEl: HTMLButtonElement | null = null;
  private copyPathBtnEl: HTMLButtonElement | null = null;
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
    this.clearCopyPathTimer();
    this.clearAssetReloadTimer();
    this.clearReloadPulseTimer();
    this.teardownWorkspace();
  }

  private clearFlashTimer(): void {
    if (this.flashTimer !== null) {
      window.clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
  }

  private clearCopyPathTimer(): void {
    if (this.copyPathTimer !== null) {
      window.clearTimeout(this.copyPathTimer);
      this.copyPathTimer = null;
    }
  }

  private clearAssetReloadTimer(): void {
    if (this.assetReloadTimer !== null) {
      window.clearTimeout(this.assetReloadTimer);
      this.assetReloadTimer = null;
    }
    this.pendingDebouncedAssetMtimeMs = null;
  }

  private clearReloadPulseTimer(): void {
    if (this.reloadPulseTimer !== null) {
      window.clearTimeout(this.reloadPulseTimer);
      this.reloadPulseTimer = null;
    }
    this.reloadPulseActive = false;
    this.liveHudEl?.classList.remove("is-reloading");
    this.autoReloadBtnEl?.classList.remove("is-reloading");
  }

  private isLiveHudContentActive(active: MockupEntry | null): boolean {
    if (!active) return false;
    const scopedAct = this.scopeActivityForEmbed(active.activity);
    const effPhase =
      scopedAct?.phase &&
      (scopedAct.phase === "thinking" ||
        scopedAct.phase === "working" ||
        scopedAct.phase === "resumed" ||
        scopedAct.phase === "blocked" ||
        scopedAct.phase === "stale")
        ? scopedAct.phase
        : active.is_stub && (!scopedAct || scopedAct.phase === "idle" || scopedAct.phase === "queued")
          ? "working"
          : null;
    const dispatcher =
      scopedAct?.dispatcher && scopedAct.dispatcher.state !== "idle"
        ? scopedAct.dispatcher
        : null;
    return Boolean(effPhase || dispatcher);
  }

  private pulseLiveReload(label = "Live updated"): void {
    if (this.reloadPulseTimer !== null) {
      window.clearTimeout(this.reloadPulseTimer);
      this.reloadPulseTimer = null;
    }
    this.reloadPulseActive = true;
    this.reloadPulseLabel = label;
    const hudActive = this.isLiveHudContentActive(this.getActiveMockup());
    if (hudActive) {
      this.autoReloadBtnEl?.classList.remove("is-reloading");
      this.syncLiveHud();
    } else {
      this.syncLiveHud();
      this.autoReloadBtnEl?.classList.add("is-reloading");
      this.flashUpdatedStatus(label);
    }
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      this.reloadPulseTimer = window.setTimeout(() => {
        this.reloadPulseTimer = null;
        this.reloadPulseActive = false;
        this.autoReloadBtnEl?.classList.remove("is-reloading");
        this.syncLiveHud();
      }, RELOAD_PULSE_MS);
    }
  }

  public onDeactivate(): void {
    this.exitPinMode(false);
    if (this.galleryDialogEl?.open) {
      this.galleryDialogEl.close();
    }
  }

  private teardownWorkspace(): void {
    this.clearFlashTimer();
    this.clearCopyPathTimer();
    this.clearAssetReloadTimer();
    this.clearReloadPulseTimer();
    if (
      this.bridgeMessageBound &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("message", this.onBridgeMessage);
      this.bridgeMessageBound = false;
    }
    this.stageResizeObserver?.disconnect();
    this.stageResizeObserver = null;
    this.resizers?.destroy();
    this.resizers = null;
    this.inspector?.destroy();
    this.inspector = null;
    this.sessionChat?.dispose();
    this.sessionChat = null;
    this.shellMounted = false;
    this.lastRenderedIframeId = null;
    this.lastRenderedAssetMtimeMs = 0;
    this.lastRenderedSafeUrl = null;
    this.lastLiveHudRenderKey = "";
    this.lastHudLiveSummary = "";
    this.viewEl = null;
    this.liveHudEl = null;
    this.liveHudStatusEl = null;
    this.stubBannerEl = null;
    this.stubBannerTextEl = null;
    this.stubBannerJumpEl = null;
    this.stubBannerDismissEl = null;
    this.gallerySearchEl = null;
    this.iframeEl = null;
    this.iframeStageEl = null;
    this.frameScaleWrapEl = null;
    this.frameShellEl = null;
    this.foldGuideEl = null;
    this.presetBarEl = null;
    this.rotateBtnEl = null;
    this.scaleTriggerEl = null;
    this.scaleTriggerLabelEl = null;
    this.scalePopoverEl = null;
    this.scaleRangeEl = null;
    this.scaleInputEl = null;
    this.vpConfigBtnEl = null;
    this.vpDialogEl = null;
    this.vpDialogBodyEl = null;
    this.vpDialogSubtitleEl = null;
    this.vpDialogStatusEl = null;
    this.controlsBarEl = null;
    this.stagePathLabelEl = null;
    this.stageDimLabelEl = null;
    this.rawLinkEl = null;
    this.copyPathBtnEl = null;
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
      this.syncLiveHud();
      this.syncCoverWorkingIndicator();
    }
  }

  public setLiveContext(ctx: {
    snapshot?: SessionSnapshot | null;
    sessions?: DiscoveredSessionSummary[];
    connection?: ConnectionState;
  }): void {
    const prevConnection = this.connection;
    if (ctx.snapshot !== undefined) this.snapshot = ctx.snapshot;
    if (ctx.sessions !== undefined) this.sessions = ctx.sessions;
    if (ctx.connection !== undefined) {
      const nextConnection = ctx.connection;
      const nextRaw = String(nextConnection);
      const prevRaw = String(prevConnection);
      const isDropState =
        nextRaw === "reconnecting" ||
        nextRaw === "offline" ||
        nextRaw === "disconnected" ||
        nextRaw === "error";
      const isLiveState = nextRaw === "live" || nextRaw === "connected";
      const wasDropState =
        prevRaw === "reconnecting" ||
        prevRaw === "offline" ||
        prevRaw === "disconnected" ||
        prevRaw === "error";

      this.connection = nextConnection;
      if (isDropState) {
        this.sawConnectionDrop = true;
        if (this.mockups.length > 0) {
          this.lastListRefreshAt = 0;
        }
      } else if (isLiveState && (this.sawConnectionDrop || wasDropState)) {
        this.sawConnectionDrop = false;
        if (this.mockups.length > 0) {
          this.lastListRefreshAt = 0;
          if (this.shellMounted) {
            void this.refreshGalleryOnly();
          }
        }
      } else if (isLiveState) {
        this.sawConnectionDrop = false;
      }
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
      this.syncLiveHud();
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
    const prevProject = this.currentProject;
    const prevWorkspace = this.currentWorkspace;
    const prevIde = this.currentIde;
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    if (selectedId !== undefined) this.selectedId = selectedId || null;
    if (urlSessionId !== undefined) this.pendingUrlSessionId = urlSessionId;
    if (ide !== undefined) this.currentIde = ide;

    this.errorMsg = null;

    const sameProject = prevProject === this.currentProject;
    const sameWorkspace = workspace === undefined || prevWorkspace === this.currentWorkspace;
    const sameIde = ide === undefined || prevIde === this.currentIde;
    const optimisticMatch = this.selectedId
      ? matchMockupByTarget(this.mockups, this.selectedId)
      : undefined;
    const isCapTokenFresh =
      this.lastListRefreshAt > 0 &&
      Date.now() - this.lastListRefreshAt <= CAP_TOKEN_REFRESH_THRESHOLD_MS;
    const canOptimisticSwitch = Boolean(
      this.shellMounted &&
        sameProject &&
        sameWorkspace &&
        sameIde &&
        optimisticMatch &&
        isCapTokenFresh
    );

    if (canOptimisticSwitch && optimisticMatch) {
      this.selectedId = optimisticMatch.id;
      if (
        this.bannerMockupId &&
        this.selectedId &&
        this.bannerMockupId.toLowerCase() === this.selectedId.toLowerCase()
      ) {
        this.bannerMockupId = null;
      }
      this.loading = false;
      this.render();
    } else {
      this.loading = true;
      if (!this.shellMounted && this.mockups.length === 0) {
        this.renderPlaceholder();
      } else {
        this.syncRefreshButtonsDisabled(true);
      }
    }

    const prevActive = this.getActiveMockup();
    const prevSelectedId = this.selectedId;
    const prevActiveWasStub = Boolean(prevActive?.is_stub);

    const effectiveIde = this.getEffectiveIde();
    let needsFullRender = !canOptimisticSwitch;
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
      this.applyProjectViewportConfig(res.viewports, res.viewportsWritable);
      const matched = matchMockupByTarget(this.mockups, this.selectedId);
      if (matched) {
        this.selectedId = matched.id;
      } else {
        this.selectedId = this.mockups[0]?.id ?? null;
        needsFullRender = true;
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

      if (canOptimisticSwitch && !needsFullRender && nextActive) {
        this.renderGalleryLists();
        this.syncStubBanner();
        if (nextActive.is_stub !== undefined) {
          this.sessionChat?.setIsStub(Boolean(nextActive.is_stub));
        }
        if (nextActive.activity !== undefined) {
          this.sessionChat?.setLiveActivity(
            this.scopeActivityForEmbed(nextActive.activity) ?? null
          );
        }
        this.syncStageHeaderAndIframe(nextActive);
        this.syncCoverTabStates();
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (!canOptimisticSwitch) {
        this.errorMsg = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        if (needsFullRender) {
          this.render();
        } else {
          this.syncRefreshButtonsDisabled(false);
        }
      }
    }
  }

  private scopeActivityForEmbed(
    activity: MockupAgentActivity | null | undefined
  ): MockupAgentActivity | null | undefined {
    if (!activity || !this.embedScope.embedMode) return activity;
    const effIde = this.getEffectiveIde();
    if (!isIdeAllowedInEmbed(activity.ide, effIde)) {
      return null;
    }
    if (activity.dispatcher && !isIdeAllowedInEmbed(activity.dispatcher.ide, effIde)) {
      return { ...activity, dispatcher: undefined };
    }
    return activity;
  }

  public handleMockupSseEvent(ev: MockupSseEvent): void {
    const hasWorkspaceScope = Boolean(this.currentWorkspace.trim());
    const evTargetId = ev.mockupId || ev.activity?.mockupId;
    const matchesLoadedMockup = Boolean(
      evTargetId &&
        this.mockups.some((m) => m.id.toLowerCase() === evTargetId.toLowerCase())
    );
    if (
      !hasWorkspaceScope &&
      !matchesLoadedMockup &&
      this.currentProject &&
      ev.projectId &&
      ev.projectId.toLowerCase() !== this.currentProject.toLowerCase()
    ) {
      return;
    }

    const effIde = this.getEffectiveIde();
    const isForeignActivity = Boolean(
      this.embedScope.embedMode &&
        ev.activity &&
        !isIdeAllowedInEmbed(ev.activity.ide, effIde)
    );
    const scopedActivity =
      !isForeignActivity && ev.activity !== undefined
        ? this.scopeActivityForEmbed(ev.activity)
        : undefined;

    const needsListRefresh =
      ev.reasons.includes("list") ||
      ev.reasons.includes("controls") ||
      ev.reasons.includes("prompt");
    const refreshPromise = needsListRefresh ? this.refreshGalleryOnly() : null;

    if (
      (ev.reasons.includes("activity") && !isForeignActivity) ||
      ev.reasons.includes("prompt") ||
      ev.is_stub !== undefined
    ) {
      const targetId = ev.mockupId || ev.activity?.mockupId;
      const targetSlug = (ev.slug || ev.activity?.slug || "").toLowerCase();
      let updatedAny = false;
      for (const m of this.mockups) {
        const matches = targetId
          ? m.id.toLowerCase() === targetId.toLowerCase()
          : Boolean(targetSlug && (m.slug ?? "").toLowerCase() === targetSlug);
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
        if ((ev.reasons.includes("activity") && !isForeignActivity) || ev.reasons.includes("prompt")) {
          if (scopedActivity !== undefined) {
            m.activity = scopedActivity;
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
    const matchesActive = evMockupId
      ? evMockupId.toLowerCase() === active.id.toLowerCase()
      : !evSlug || Boolean(active.slug && evSlug.toLowerCase() === active.slug.toLowerCase());
    if (!matchesActive) return;

    if (ev.is_stub !== undefined) {
      const wasStub = Boolean(active.is_stub);
      active.is_stub = ev.is_stub;
      if (wasStub && !ev.is_stub) {
        this.justFinishedStub = true;
      }
      this.sessionChat?.setIsStub(ev.is_stub);
      this.syncRevisionPills();
      this.syncLiveHud();
      this.syncCoverWorkingIndicator();
      if (this.justFinishedStub && !ev.reasons.includes("asset")) {
        this.justFinishedStub = false;
        this.flashUpdatedStatus("Live preview ready");
        this.pulseLiveReload("Live preview ready");
      }
    }

    if (ev.reasons.includes("activity") && !isForeignActivity) {
      this.sessionChat?.setLiveActivity(scopedActivity ?? null);
    }
    if ((ev.reasons.includes("activity") && !isForeignActivity) || ev.reasons.includes("prompt")) {
      this.syncLiveHud();
      this.syncCoverWorkingIndicator();
    }

    if (ev.reasons.includes("controls") && refreshPromise) {
      const targetId = active.id;
      void refreshPromise.then(() => {
        if (!this.shellMounted) return;
        const current = this.getActiveMockup();
        if (!current || current.id.toLowerCase() !== targetId.toLowerCase()) return;
        this.pulseLiveReload("Controls updated");
      });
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
        if (nextActive) {
          this.syncStageHeaderAndIframe(nextActive);
        }
        if (this.sessionChat) {
          this.updateUnreadBadge(this.sessionChat.getUnreadOrPendingCount());
        } else {
          this.syncCoverWorkingIndicator();
        }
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
        <div class="mockups-empty-wrap">
          <div class="mockups-empty-card">
            <div class="empty-icon-box is-err" aria-hidden="true">${mkIcon("alert", 20)}</div>
            <h2>Mockups Gallery Unavailable</h2>
            <p>${escHtml(this.errorMsg)}</p>
            <button type="button" class="btn-primary" data-mockups-retry>
              ${mkIcon("refresh", 14)}
              <span>Retry</span>
            </button>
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
        <div class="mockups-empty-wrap">
          <div class="mockups-empty-card">
            <div class="empty-icon-box" aria-hidden="true">${mkIcon("mockups", 20)}</div>
            <h2>No HTML Mockups Found</h2>
            <p>Add self-contained interactive HTML prototypes under <code>docs/mockups/&lt;slug&gt;/mockup.html</code> (configured via <code>mockupsDirs</code> in <code>.agent-team/team.yaml</code>) to preview mobile, foldable, and desktop views side by side with live agent feedback.</p>
            <div class="empty-cmd-box">open_studio({ view: "mockups", mockupId: "feature-slug", createStub: true })</div>
            <button type="button" class="btn-primary" data-mockups-retry>
              ${mkIcon("refresh", 14)}
              <span>Refresh Gallery</span>
            </button>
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
    const scopedActive: MockupEntry =
      active.activity !== undefined
        ? { ...active, activity: this.scopeActivityForEmbed(active.activity) ?? null }
        : active;
    void this.sessionChat
      ?.setActiveMockup(scopedActive, {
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
            <span class="msc-tab-badge tech-tag is-waiting is-urgent" data-msc-unread-badge hidden>
              <span data-msc-unread-count>0</span><span class="sr-only" data-msc-unread-sr> pending replies</span>
            </span>
          </button>
          <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-gallery"
            data-mockups-cover-tab="gallery" aria-selected="false" aria-controls="mk-pane-gallery">
            <span>Gallery</span>
            <span class="msc-tab-badge tech-tag" data-mk-gallery-count>0</span>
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
            <button type="button" class="btn-ghost btn-sm mk-stub-dismiss-btn" data-mk-stub-dismiss
              aria-label="Dismiss new draft notification">
              Dismiss
            </button>
          </div>
        </div>

        <aside class="card pane-card mockups-sidebar" id="mk-pane-gallery" aria-label="Mockup gallery">
          <div class="card-head pane-head">
            <span class="card-title pane-title" data-mk-sidebar-title>Mockups (0)</span>
            <div class="mockups-sidebar-actions">
              <button type="button" class="btn-ghost is-icon" data-mockups-retry
                aria-label="Refresh mockups gallery" title="Refresh gallery">${mkIcon("refresh", 14)}</button>
              <button type="button" class="btn-ghost is-icon mockups-collapse-btn"
                data-mockups-toggle-gallery aria-expanded="true"
                aria-label="Collapse gallery sidebar" title="Collapse gallery">${mkIcon("collapseLeft", 14)}</button>
            </div>
          </div>
          <div class="gallery-filter-box">
            <div class="gallery-search-wrap">
              ${mkIcon("search", 13, "gallery-search-ico")}
              <input type="search" class="gallery-search-input" data-mk-search
                placeholder="Filter mockups…" aria-label="Filter mockups" />
            </div>
            <div class="gallery-filter-chips" role="group" aria-label="Gallery status filter">
              <button type="button" class="g-chip" data-mk-filter="all" aria-pressed="true">All</button>
              <button type="button" class="g-chip" data-mk-filter="waiting" aria-pressed="false">Waiting</button>
              <button type="button" class="g-chip" data-mk-filter="drafting" aria-pressed="false">Drafting</button>
            </div>
          </div>
          <div class="mockup-list" role="listbox" aria-label="Project mockups" data-mk-sidebar-list></div>
        </aside>

        <div class="panel-resizer" data-resizer="mockups-sidebar" role="separator"
          aria-orientation="vertical" tabindex="0" aria-label="Resize gallery sidebar and preview stage">
          <span class="panel-resizer-pill" aria-hidden="true"></span>
        </div>

        <section class="card pane-card mockups-stage" id="mk-pane-canvas" aria-label="Mockup preview stage">
          <div class="mockups-stage-inner">
            <header class="card-head pane-head mockups-stage-head">
              <div class="mockups-stage-title-wrap">
                <button type="button" class="btn-ghost mockups-gallery-trigger"
                  data-mockups-gallery-trigger aria-haspopup="dialog">
                  ${mkIcon("mockups", 14)}
                  <span data-mk-trigger-label>Gallery (0)</span>
                </button>
                <h2 class="card-title mockups-stage-title" data-mockup-title>Preview</h2>
                <button type="button" class="msc-rev-pill is-auto" data-mockup-autoreload-toggle
                  aria-pressed="true" title="Toggle auto-reload vs manual hold">
                  <span class="msc-rev-dot" aria-hidden="true"></span>
                  <span data-mockup-rev-label>Auto-reload</span>
                </button>
                <button type="button" class="msc-rev-pill is-stale" data-mockup-reload-update hidden
                  title="Reload latest HTML/CSS changes">
                  New revision · Reload
                </button>
              </div>

              <div class="mockups-stage-controls" role="toolbar" aria-label="Preview stage controls">
                <div class="preset-bar" role="group" aria-label="Viewport size presets" data-mockup-preset-bar>
                  ${this.renderPresetButtonsHtml()}
                </div>

                <div class="mk-viewport-tools" role="group" aria-label="Viewport orientation, scale, and configuration">
                  <button type="button" class="btn-ghost is-icon mk-rotate-btn"
                    data-mockup-rotate aria-pressed="false"
                    aria-label="Rotate viewport orientation"
                    title="Rotate portrait / landscape">
                    ${mkIcon("rotate", 14)}
                  </button>

                  <button type="button" class="btn-ghost mk-scale-btn"
                    data-mockup-scale-trigger
                    popovertarget="mk-scale-popover"
                    aria-label="Adjust preview scale"
                    title="Preview scale &amp; custom zoom">
                    ${mkIcon("zoom", 13)}
                    <span class="mk-scale-label" data-mockup-scale-label>Fit · 100%</span>
                  </button>

                  <div id="mk-scale-popover" popover="auto" class="mk-scale-popover" data-mockup-scale-popover>
                    <div class="mk-scale-pop-head">
                      <span class="mk-scale-pop-title">Preview Scale</span>
                      <button type="button" class="btn-ghost btn-xs" data-mockup-scale-opt="fit">Fit</button>
                    </div>
                    <div class="mk-scale-chips" role="group" aria-label="Preset scale levels">
                      ${this.viewportConfig.scaleOptions
                        .map((opt) => {
                          const key =
                            opt === "fit" || opt === "fit-width"
                              ? opt
                              : String(Math.round(opt * 100));
                          const label =
                            opt === "fit"
                              ? "Fit"
                              : opt === "fit-width"
                                ? "Fit W"
                                : `${Math.round(opt * 100)}%`;
                          return `<button type="button" class="mk-scale-chip" data-mockup-scale-opt="${key}" aria-pressed="false">${label}</button>`;
                        })
                        .join("")}
                    </div>
                    <div class="mk-scale-custom-row">
                      <button type="button" class="btn-ghost is-icon mk-scale-step" data-mockup-scale-step="-10" aria-label="Decrease scale 10%" title="Zoom out 10%">−</button>
                      <input type="range" class="mk-scale-range" data-mockup-scale-range min="10" max="300" step="5" value="100" aria-label="Custom scale percentage" />
                      <button type="button" class="btn-ghost is-icon mk-scale-step" data-mockup-scale-step="10" aria-label="Increase scale 10%" title="Zoom in 10%">+</button>
                    </div>
                    <div class="mk-scale-input-row">
                      <label class="mk-scale-input-lbl" for="mk-scale-pct-input">Custom</label>
                      <div class="mk-scale-pct-wrap">
                        <input id="mk-scale-pct-input" type="number" class="mk-scale-pct-input" data-mockup-scale-input min="10" max="300" step="5" value="100" />
                        <span class="mk-scale-pct-suffix">%</span>
                      </div>
                    </div>
                  </div>

                  <button type="button" class="btn-ghost mk-vp-config-btn"
                    data-mockup-vp-config-btn aria-haspopup="dialog"
                    aria-label="Configure project viewports"
                    title="Configure form factors &amp; default scale for this project">
                    ${mkIcon("sliders", 14)}
                    <span class="stage-action-label">Viewports</span>
                  </button>
                </div>

                <div class="mockups-stage-actions">
                  <button type="button" class="btn-ghost mockups-pin-btn"
                    data-mockup-pin-btn aria-pressed="false"
                    aria-label="Pin element from preview"
                    title="Inspect DOM element & attach to Session Chat">
                    ${mkIcon("inspect", 14)}
                    <span class="stage-action-label">Inspect</span>
                  </button>
                  <button type="button" class="btn-ghost is-icon mockups-copy-path-btn"
                    data-mockup-copy-path aria-label="Copy mockup file path" title="Copy file path">
                    ${mkIcon("copy", 14)}
                  </button>
                  <button type="button" class="btn-ghost is-icon mockups-reload-btn"
                    data-mockup-reload aria-label="Reload mockup preview" title="Reload preview">
                    ${mkIcon("refresh", 14)}
                  </button>
                  <a class="btn-ghost is-icon mockups-raw-link" data-mockup-open-raw
                    href="#" target="_blank" rel="noopener noreferrer"
                    role="link" aria-disabled="false"
                    aria-label="Open raw mockup in new tab" title="Open raw HTML">${mkIcon("external", 14)}</a>
                </div>
              </div>
            </header>

            <div class="mk-live-hud" data-mockup-live-hud role="region" aria-label="Designer live status" hidden></div>
            <span class="sr-only" data-mk-hud-live role="status" aria-live="polite" aria-atomic="true"></span>

            <div class="mk-controls-bar" data-mockup-controls-bar hidden
              role="region" aria-label="Mockup configuration controls"></div>

            <div class="mockups-pin-banner" role="status" hidden data-mockup-pin-banner>
              <span><strong>Inspect DOM element:</strong> click any element inside the preview to attach its selector &amp; bounds to Session Chat.</span>
              <button type="button" class="btn-ghost btn-sm" data-mockup-pin-cancel>Cancel (Esc)</button>
            </div>

            <div class="iframe-stage" data-mockup-iframe-stage role="region" tabindex="0"
              aria-label="Sandboxed HTML mockup preview">
              <div class="stage-preset-readout">
                <span class="stage-preset-path" data-mockup-stage-path></span>
                <span class="stage-preset-dim" data-mockup-stage-dim>100% · Responsive (100%)</span>
              </div>
              <div class="mockup-stage-fallback" data-mockup-stage-fallback role="alert" hidden>
                <p class="mockup-stage-fallback-title">Preview blocked or unavailable</p>
                <p class="mockup-stage-fallback-sub muted">
                  This mockup preview URL failed safety validation or could not be loaded.
                </p>
                <button type="button" class="btn-ghost btn-sm" data-mockups-retry data-mockup-stage-retry>
                  Retry
                </button>
              </div>
              <div class="mockup-frame-scale-wrap" data-mockup-scale-wrap>
                <div class="mockup-frame-shell" data-mockup-frame-shell>
                  <div class="canvas-fold-guide" data-mockup-fold-guide hidden aria-hidden="true"></div>
                  <iframe class="mockup-frame" sandbox="allow-scripts"
                    title="Mockup preview" src="about:blank"></iframe>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div class="panel-resizer" data-resizer="mockups-chat" role="separator"
          aria-orientation="vertical" tabindex="0" aria-label="Resize preview stage and session chat rail">
          <span class="panel-resizer-pill" aria-hidden="true"></span>
        </div>

        <aside class="card pane-card mockups-chat-pane" id="mk-pane-chat" aria-label="Mockup session chat"></aside>

        <dialog class="mockups-gallery-dialog" closedby="any"
          aria-labelledby="mk-gallery-dlg-title" data-mockups-gallery-dialog>
          <div class="sheet-shell">
            <div class="sheet-head">
              <h1 id="mk-gallery-dlg-title" class="msc-sheet-h1">Project Mockups</h1>
              <button type="button" class="sheet-close" data-mk-gallery-dlg-close autofocus
                aria-label="Close mockup gallery">${mkIcon("close", 15)}</button>
            </div>
            <div class="sheet-body mockup-list" data-mk-gallery-dlg-list></div>
          </div>
        </dialog>

        <dialog class="mk-vp-dialog" closedby="any"
          aria-labelledby="mk-vp-dlg-title" data-mockup-vp-dialog>
          <div class="sheet-shell mk-vp-shell">
            <div class="sheet-head mk-vp-head">
              <div class="mk-vp-head-copy">
                <h1 id="mk-vp-dlg-title" class="msc-sheet-h1">Project Viewports</h1>
                <p class="mk-vp-subtitle muted" data-mk-vp-subtitle>
                  Choose form factors &amp; default scale for this project.
                </p>
              </div>
              <button type="button" class="sheet-close" data-mk-vp-dlg-close autofocus
                aria-label="Close viewport settings">${mkIcon("close", 15)}</button>
            </div>
            <div class="mk-vp-body" data-mk-vp-body></div>
            <div class="mk-vp-foot">
              <span class="mk-vp-status muted" data-mk-vp-status role="status"></span>
              <div class="mk-vp-foot-actions">
                <button type="button" class="btn-ghost" data-mk-vp-reset>Reset Defaults</button>
                <button type="button" class="btn-ghost" data-mk-vp-cancel>Cancel</button>
                <button type="button" class="btn-primary" data-mk-vp-save>Save Viewports</button>
              </div>
            </div>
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
    this.gallerySearchEl = this.root.querySelector("[data-mk-search]");
    this.sidebarListEl = this.root.querySelector("[data-mk-sidebar-list]");
    this.galleryDialogEl = this.root.querySelector("[data-mockups-gallery-dialog]");
    this.galleryDialogListEl = this.root.querySelector("[data-mk-gallery-dlg-list]");
    this.iframeEl = this.root.querySelector(".mockup-frame");
    this.iframeStageEl = this.root.querySelector("[data-mockup-iframe-stage]");
    this.frameScaleWrapEl = this.root.querySelector("[data-mockup-scale-wrap]");
    this.frameShellEl = this.root.querySelector("[data-mockup-frame-shell]");
    this.foldGuideEl = this.root.querySelector("[data-mockup-fold-guide]");
    this.presetBarEl = this.root.querySelector("[data-mockup-preset-bar]");
    this.rotateBtnEl = this.root.querySelector("[data-mockup-rotate]");
    this.scaleTriggerEl = this.root.querySelector("[data-mockup-scale-trigger]");
    this.scaleTriggerLabelEl = this.root.querySelector("[data-mockup-scale-label]");
    this.scalePopoverEl = this.root.querySelector("[data-mockup-scale-popover]");
    this.scaleRangeEl = this.root.querySelector("[data-mockup-scale-range]");
    this.scaleInputEl = this.root.querySelector("[data-mockup-scale-input]");
    this.vpConfigBtnEl = this.root.querySelector("[data-mockup-vp-config-btn]");
    this.vpDialogEl = this.root.querySelector("[data-mockup-vp-dialog]");
    this.vpDialogBodyEl = this.root.querySelector("[data-mk-vp-body]");
    this.vpDialogSubtitleEl = this.root.querySelector("[data-mk-vp-subtitle]");
    this.vpDialogStatusEl = this.root.querySelector("[data-mk-vp-status]");
    this.controlsBarEl = this.root.querySelector("[data-mockup-controls-bar]");
    this.liveHudEl = this.root.querySelector("[data-mockup-live-hud]");
    this.liveHudStatusEl = this.root.querySelector("[data-mk-hud-live]");
    this.stagePathLabelEl = this.root.querySelector("[data-mockup-stage-path]");
    this.stageDimLabelEl = this.root.querySelector("[data-mockup-stage-dim]");
    this.stageTitleEl = this.root.querySelector("[data-mockup-title]");
    this.rawLinkEl = this.root.querySelector("[data-mockup-open-raw]");
    this.autoReloadBtnEl = this.root.querySelector("[data-mockup-autoreload-toggle]");
    this.autoReloadLabelEl = this.root.querySelector("[data-mockup-rev-label]");
    this.reloadUpdateBtnEl = this.root.querySelector("[data-mockup-reload-update]");
    this.copyPathBtnEl = this.root.querySelector("[data-mockup-copy-path]");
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
        pressedOutside = e.target === dlg && outside(e);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && e.target === dlg && outside(e)) dlg.close();
        pressedOutside = false;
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

    // Gallery search & status filters
    this.gallerySearchEl?.addEventListener("input", () => {
      this.galleryQuery = this.gallerySearchEl?.value ?? "";
      this.renderGalleryLists();
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-mk-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.mkFilter as "all" | "waiting" | "drafting" | undefined;
        if (!next) return;
        this.galleryStatusFilter = next;
        this.root.querySelectorAll<HTMLButtonElement>("[data-mk-filter]").forEach((b) => {
          b.setAttribute("aria-pressed", b.dataset.mkFilter === next ? "true" : "false");
        });
        this.renderGalleryLists();
      });
    });

    // Gallery selection from either sidebar or modal dialog
    const bindGalleryClick = (container: HTMLElement | null) => {
      container?.addEventListener("click", (e) => {
        const clearBtn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
          "[data-mk-clear-filters]"
        );
        if (clearBtn) {
          this.galleryQuery = "";
          this.galleryStatusFilter = "all";
          if (this.gallerySearchEl) this.gallerySearchEl.value = "";
          this.root.querySelectorAll<HTMLButtonElement>("[data-mk-filter]").forEach((b) => {
            b.setAttribute("aria-pressed", b.dataset.mkFilter === "all" ? "true" : "false");
          });
          this.renderGalleryLists();
          return;
        }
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

    // Presets (delegated click handler so dynamic per-project preset changes work immediately)
    this.presetBarEl?.addEventListener("click", (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-preset]");
      const rawId = btn?.dataset.preset;
      if (!rawId) return;
      this.selectViewportPreset(rawId);
    });

    // Rotate portrait / landscape toggle
    this.rotateBtnEl?.addEventListener("click", () => {
      const activePreset = this.getActiveViewportPreset();
      const dims = getEffectiveDimensions(activePreset, this.rotated);
      if (!dims.canRotate) return;
      this.rotated = !this.rotated;
      this.applyViewportAndScale();
      this.announce(
        `Viewport rotated to ${this.rotated ? "landscape" : "portrait"} (${activePreset.label}).`
      );
    });

    // Scale popover positioning fallback when CSS Anchor Positioning is unavailable
    this.scalePopoverEl?.addEventListener("toggle", (ev) => {
      const toggleEv = ev as Event & { newState?: string };
      if (toggleEv.newState !== "open") return;
      const supportsAnchor =
        typeof CSS !== "undefined" &&
        typeof CSS.supports === "function" &&
        CSS.supports("position-area", "block-end");
      if (supportsAnchor || !this.scaleTriggerEl || !this.scalePopoverEl) return;
      const t = this.scaleTriggerEl.getBoundingClientRect();
      const m = this.scalePopoverEl.getBoundingClientRect();
      const below = t.bottom + m.height + 8 <= window.innerHeight;
      this.scalePopoverEl.style.top = `${Math.max(8, below ? t.bottom + 6 : t.top - m.height - 6)}px`;
      this.scalePopoverEl.style.left = `${Math.max(8, Math.min(t.right - m.width, window.innerWidth - m.width - 8))}px`;
    });

    // Scale popover preset chips & step buttons
    this.scalePopoverEl?.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      const optBtn = target?.closest<HTMLButtonElement>("[data-mockup-scale-opt]");
      if (optBtn) {
        const raw = optBtn.dataset.mockupScaleOpt;
        if (raw) {
          this.setScale(normalizeScaleOption(raw));
        }
        return;
      }
      const stepBtn = target?.closest<HTMLButtonElement>("[data-mockup-scale-step]");
      if (stepBtn) {
        const deltaPct = Number(stepBtn.dataset.mockupScaleStep ?? "0");
        if (Number.isFinite(deltaPct) && deltaPct !== 0) {
          const curPct = Math.round(this.getCurrentEffectiveScale() * 100);
          const nextPct = Math.max(10, Math.min(300, curPct + deltaPct));
          this.setScale(clampScaleValue(nextPct / 100));
        }
      }
    });

    this.scaleRangeEl?.addEventListener("input", () => {
      const val = Number(this.scaleRangeEl?.value ?? "100");
      if (Number.isFinite(val)) {
        this.setScale(clampScaleValue(val / 100));
      }
    });

    this.scaleInputEl?.addEventListener("change", () => {
      const val = Number(this.scaleInputEl?.value ?? "100");
      if (Number.isFinite(val)) {
        this.setScale(clampScaleValue(val / 100));
      }
    });

    // Project Viewport Configurator Dialog
    this.vpConfigBtnEl?.addEventListener("click", () => {
      this.openViewportConfigDialog();
    });
    this.root.querySelector("[data-mk-vp-dlg-close]")?.addEventListener("click", () => {
      this.closeViewportConfigDialog();
    });
    this.root.querySelector("[data-mk-vp-cancel]")?.addEventListener("click", () => {
      this.closeViewportConfigDialog();
    });
    this.root.querySelector("[data-mk-vp-reset]")?.addEventListener("click", () => {
      void this.resetProjectViewports();
    });
    this.root.querySelector("[data-mk-vp-save]")?.addEventListener("click", () => {
      void this.saveProjectViewports();
    });
    this.vpDialogEl?.addEventListener("click", (ev) => {
      if (ev.target === this.vpDialogEl) {
        this.closeViewportConfigDialog();
      }
    });
    this.vpDialogBodyEl?.addEventListener("click", (ev) => {
      this.handleViewportDialogClick(ev);
    });
    this.vpDialogBodyEl?.addEventListener("change", (ev) => {
      this.handleViewportDialogChange(ev);
    });
    this.vpDialogBodyEl?.addEventListener("input", (ev) => {
      const target = ev.target as HTMLInputElement | null;
      if (target?.matches("[data-mk-vp-search]")) {
        this.vpDialogQuery = target.value;
        this.renderViewportDialogGridOnly();
      }
    });

    // Studio-hosted Mockup Controls Bar interactions
    this.controlsBarEl?.addEventListener("click", (ev) => {
      this.handleMockupControlClick(ev);
    });
    this.controlsBarEl?.addEventListener("change", (ev) => {
      this.handleMockupControlChange(ev);
    });
    this.controlsBarEl?.addEventListener("input", (ev) => {
      this.handleMockupControlInput(ev);
    });

    // ResizeObserver for live "Fit" / "Fit W" scaling
    if (typeof ResizeObserver !== "undefined" && this.iframeStageEl) {
      this.stageResizeObserver = new ResizeObserver(() => {
        if (this.scale === "fit" || this.scale === "fit-width") {
          this.applyViewportAndScale();
        }
      });
      this.stageResizeObserver.observe(this.iframeStageEl);
    }

    this.applyViewportAndScale();

    // Copy Path (non-disabled data-copied="true" + live status announcement)
    this.copyPathBtnEl?.addEventListener("click", () => {
      const active = this.getActiveMockup();
      if (!active) return;
      const pathText = active.relPath || active.fileName;
      void copyTextSafe(pathText).then((ok) => {
        if (!ok || !this.copyPathBtnEl) {
          this.announce("Failed to copy mockup path.");
          return;
        }
        this.clearCopyPathTimer();
        this.copyPathBtnEl.setAttribute("data-copied", "true");
        this.copyPathBtnEl.innerHTML = mkIcon("check", 14);
        this.announce(`Copied ${pathText}`);
        this.copyPathTimer = window.setTimeout(() => {
          this.copyPathTimer = null;
          if (!this.copyPathBtnEl) return;
          this.copyPathBtnEl.removeAttribute("data-copied");
          this.copyPathBtnEl.innerHTML = mkIcon("copy", 14);
        }, 1800);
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
    const query = this.galleryQuery.trim().toLowerCase();

    const matchesFilter = (m: MockupEntry): boolean => {
      const hasPendingPrompt = this.hasGalleryPendingPrompt(m, pendingPrompts);
      const isDrafting = Boolean(m.is_stub || this.scopeActivityForEmbed(m.activity)?.active);
      if (this.galleryStatusFilter === "waiting" && !hasPendingPrompt) return false;
      if (this.galleryStatusFilter === "drafting" && !isDrafting) return false;
      if (query) {
        const hay = `${m.title || ""} ${m.slug || ""} ${m.fileName} ${m.relPath || ""} ${
          !this.embedScope.embedMode && m.projectId ? m.projectId : ""
        }`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    };

    const filtered = this.mockups.filter(matchesFilter);

    const html =
      filtered.length === 0
        ? `
          <div class="gallery-filter-empty">
            <span>No mockups match your current filter.</span>
            <button type="button" class="btn-ghost btn-sm" data-mk-clear-filters>Reset filters</button>
          </div>
        `
        : filtered
            .map((m) => {
              const isActive = m.id === activeId;
              const hasPendingPrompt = this.hasGalleryPendingPrompt(m, pendingPrompts);
              const unread = m.unread_count ?? 0;
              const isWorking = Boolean(this.scopeActivityForEmbed(m.activity)?.active || m.is_stub);
              const draftingBadgeHtml = m.is_stub
                ? `<span class="mk-drafting-badge tech-tag is-drafting">${escHtml("Drafting")}</span>`
                : "";
              const statusTagHtml =
                !m.is_stub && hasPendingPrompt
                  ? `<span class="tech-tag is-waiting">Waiting</span>`
                  : !m.is_stub && unread > 0
                    ? `<span class="tech-tag is-unread">${unread} unread</span>`
                    : !m.is_stub && !isWorking
                      ? `<span class="tech-tag is-approved">Ready</span>`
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
                  ? `<span class="s-proj tech-tag is-proj">${escHtml(m.projectId)}</span>`
                  : "";

              return `
                <button
                  type="button"
                  role="option"
                  aria-selected="${isActive ? "true" : "false"}"
                  data-has-prompt="${hasPendingPrompt ? "true" : "false"}"
                  class="mockup-item ${isActive ? "active" : ""}"
                  data-mockup-id="${escHtml(m.id)}"
                >
                  <div class="mockup-item-top">
                    <span class="mockup-item-title">${escHtml(m.title || m.fileName)}</span>
                    ${draftingBadgeHtml || statusTagHtml || dotHtml ? `<span class="mockup-item-badges">${draftingBadgeHtml}${statusTagHtml}${dotHtml}</span>` : ""}
                  </div>
                  <div class="mockup-item-meta">
                    ${projPill}
                    <span class="mockup-item-path">${escHtml(m.relPath || m.fileName)}</span>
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
      this.pushMockupControlsToIframe(null);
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
    if (this.frameScaleWrapEl) {
      this.frameScaleWrapEl.hidden = blocked;
    }
    if (this.frameShellEl) {
      this.frameShellEl.hidden = blocked;
    }
    if (this.foldGuideEl) {
      const activePreset = this.getActiveViewportPreset();
      this.foldGuideEl.hidden = blocked || !activePreset.foldCrease;
    }
  }

  private syncStageHeaderAndIframe(active: MockupEntry): void {
    if (this.stageTitleEl) {
      this.stageTitleEl.textContent = active.slug || active.title || active.fileName;
    }
    if (this.stagePathLabelEl) {
      this.stagePathLabelEl.textContent = active.relPath || active.fileName;
    }
    const safeUrl = resolveSafeMockupUrl(active);
    this.syncStageSecurityAndActions(safeUrl);
    this.renderMockupControlsBar(active);
    this.syncLiveHud();
    this.applyViewportAndScale();
    if (this.iframeEl) {
      this.iframeEl.title = active.title || active.fileName;

      const assetMtime = active.mtimeMs ?? 0;
      if (!safeUrl) {
        this.clearFlashTimer();
        this.clearAssetReloadTimer();
        this.lastScrollPos = { x: 0, y: 0 };
        this.pendingRestoreScrollPos = null;
        this.lastRenderedIframeId = null;
        this.lastRenderedAssetMtimeMs = 0;
        this.lastRenderedSafeUrl = null;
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
        this.lastRenderedSafeUrl = safeUrl;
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
      } else if (safeUrl !== this.lastRenderedSafeUrl && !this.pinMode) {
        this.applyIframeReload(
          active,
          assetMtime || this.lastRenderedAssetMtimeMs || Date.now(),
          true
        );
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
        this.pulseLiveReload("Live preview ready");
      } else {
        this.flashUpdatedStatus();
        this.pulseLiveReload("Live updated");
      }
      this.announce(`Updated preview for ${current.title || current.fileName}`);
    }, ASSET_RELOAD_DEBOUNCE_MS);
  }

  private formatLiveHudPhaseLabel(phase: string): string {
    switch (phase) {
      case "thinking":
        return "Thinking";
      case "working":
        return "Working";
      case "resumed":
        return "Resumed";
      case "blocked":
        return "Blocked";
      case "stale":
        return "Stale";
      case "updated":
        return "Updated";
      default:
        return phase;
    }
  }

  private syncLiveHud(): void {
    if (!this.liveHudEl) return;
    const active = this.getActiveMockup();
    const scopedAct = this.scopeActivityForEmbed(active?.activity);
    const effPhase =
      scopedAct?.phase &&
      (scopedAct.phase === "thinking" ||
        scopedAct.phase === "working" ||
        scopedAct.phase === "resumed" ||
        scopedAct.phase === "blocked" ||
        scopedAct.phase === "stale")
        ? scopedAct.phase
        : active?.is_stub && (!scopedAct || scopedAct.phase === "idle" || scopedAct.phase === "queued")
          ? "working"
          : null;
    const dispatcher =
      scopedAct?.dispatcher && scopedAct.dispatcher.state !== "idle"
        ? scopedAct.dispatcher
        : null;
    const isReloading = this.reloadPulseActive;

    if (!active || (!effPhase && !dispatcher)) {
      this.liveHudEl.hidden = true;
      this.liveHudEl.classList.remove("is-reloading");
      this.liveHudEl.removeAttribute("data-phase");
      if (this.lastLiveHudRenderKey !== "") {
        this.lastLiveHudRenderKey = "";
        this.liveHudEl.innerHTML = "";
      }
      if (this.lastHudLiveSummary !== "") {
        this.lastHudLiveSummary = "";
        if (this.liveHudStatusEl) this.liveHudStatusEl.textContent = "";
      }
      return;
    }

    const activeTool = effPhase ? scopedAct?.activeTool?.trim() || "" : "";
    const thinkingPreview = effPhase
      ? scopedAct?.thinkingPreview?.trim() ||
        (!activeTool ? scopedAct?.headline?.trim() || "" : "")
      : "";
    const stepProgress =
      effPhase && scopedAct?.stepProgress && scopedAct.stepProgress.total > 0
        ? scopedAct.stepProgress
        : null;
    const activeLabel = stepProgress?.activeLabel || (effPhase ? scopedAct?.currentStep : "") || "";
    const dispatchTarget = dispatcher?.targetAgentId?.trim()
      ? `@${dispatcher.targetAgentId.trim().replace(/^@+/, "")}`
      : "@ux-designer";
    const dispLabel = dispatcher
      ? dispatcher.state === "dispatching"
        ? `Dispatching ${dispatchTarget}`
        : "Watching for feedback"
      : "";

    const renderKey = JSON.stringify({
      effPhase: effPhase ?? "",
      activeTool,
      thinkingPreview,
      stepProgress: stepProgress
        ? { done: stepProgress.done, total: stepProgress.total, activeLabel }
        : null,
      dispatcher: dispatcher
        ? {
            state: dispatcher.state,
            headline: dispatcher.headline,
            agentId: dispatcher.agentId,
            targetAgentId: dispatcher.targetAgentId ?? "",
          }
        : null,
      isReloading,
      reloadPulseLabel: isReloading ? this.reloadPulseLabel : "",
    });

    const phaseAttr = effPhase || (isReloading ? "updated" : "watching");
    this.liveHudEl.hidden = false;
    this.liveHudEl.setAttribute("data-phase", phaseAttr);
    this.liveHudEl.classList.toggle("is-reloading", isReloading);

    const liveSummaryParts: string[] = [];
    if (effPhase) liveSummaryParts.push(this.formatLiveHudPhaseLabel(effPhase));
    if (stepProgress) {
      const done = Math.min(stepProgress.done, stepProgress.total);
      liveSummaryParts.push(`${done} of ${stepProgress.total}`);
    }
    if (dispLabel) liveSummaryParts.push(dispLabel);
    if (isReloading && this.reloadPulseLabel) liveSummaryParts.push(this.reloadPulseLabel);
    const liveSummary = liveSummaryParts.join(" · ");
    if (liveSummary !== this.lastHudLiveSummary) {
      this.lastHudLiveSummary = liveSummary;
      if (this.liveHudStatusEl) {
        this.liveHudStatusEl.textContent = liveSummary;
      }
    }

    if (renderKey === this.lastLiveHudRenderKey) {
      return;
    }
    this.lastLiveHudRenderKey = renderKey;

    const phaseBadgeHtml = effPhase
      ? `<span class="mk-hud-phase is-${escHtml(effPhase)}" data-mk-hud-phase><span class="mk-hud-dot" aria-hidden="true"></span><span>${escHtml(this.formatLiveHudPhaseLabel(effPhase))}</span></span>`
      : isReloading
        ? `<span class="mk-hud-phase is-updated" data-mk-hud-phase><span class="mk-hud-dot" aria-hidden="true"></span><span>Updated</span></span>`
        : "";

    const toolHtml = activeTool
      ? `<code class="mk-hud-tool" data-mk-hud-tool title="${escHtml(activeTool)}">${escHtml(activeTool)}</code>`
      : "";
    const thinkingHtml = thinkingPreview
      ? `<span class="mk-hud-thinking" data-mk-hud-thinking title="${escHtml(thinkingPreview)}">${escHtml(thinkingPreview)}</span>`
      : "";

    const progressHtml = stepProgress
      ? (() => {
          const total = stepProgress.total;
          const done = Math.min(stepProgress.done, total);
          const pct = Math.round((done / total) * 100);
          const valueText = activeLabel
            ? `${done} of ${total}: ${activeLabel}`
            : `${done} of ${total} steps`;
          return `
            <div class="mk-hud-progress" data-mk-hud-progress>
              <div class="mk-hud-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-valuetext="${escHtml(valueText)}" aria-label="${escHtml(activeLabel || "Design step progress")}">
                <div class="mk-hud-progress-fill" style="width:${pct}%"></div>
              </div>
              <span class="mk-hud-progress-count">${done}/${total}</span>
              ${activeLabel ? `<span class="mk-hud-progress-label" title="${escHtml(activeLabel)}">${escHtml(activeLabel)}</span>` : ""}
            </div>
          `;
        })()
      : "";

    const dispatcherHtml = dispatcher
      ? `<span class="mk-hud-dispatcher is-${escHtml(dispatcher.state)}" data-mk-hud-dispatcher title="${escHtml(dispatcher.headline || dispLabel)}"><span class="mk-hud-dispatcher-dot" aria-hidden="true"></span><span>${escHtml(dispLabel)}</span></span>`
      : "";

    const reloadHtml = isReloading
      ? `<span class="mk-hud-reload-badge" data-mk-hud-reload>${escHtml(this.reloadPulseLabel)}</span>`
      : "";

    this.liveHudEl.innerHTML = `
      <div class="mk-hud-primary">
        ${phaseBadgeHtml}
        ${toolHtml}
        ${thinkingHtml}
      </div>
      <div class="mk-hud-meta">
        ${progressHtml}
        ${dispatcherHtml}
        ${reloadHtml}
      </div>
    `;
  }

  private reloadIframe(mtimeMs: number, preserveScroll: boolean): void {
    this.clearAssetReloadTimer();
    const active = this.getActiveMockup();
    if (!active || !this.iframeEl) return;

    if (
      this.lastListRefreshAt === 0 ||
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
      this.lastRenderedSafeUrl = null;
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
    this.lastRenderedSafeUrl = safeUrl;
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
        : "Manual hold";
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

  private hasGalleryPendingPrompt(
    m: MockupEntry,
    pendingPrompts: PendingHumanPrompt[]
  ): boolean {
    const effIde = this.getEffectiveIde();
    if (
      m.active_prompt &&
      (!m.active_prompt.status || m.active_prompt.status === "pending") &&
      !m.active_prompt.supersededBy &&
      (!this.embedScope.embedMode || isIdeAllowedInEmbed(m.active_prompt.ide, effIde))
    ) {
      return true;
    }
    return pendingPrompts.some(
      (p) =>
        (!p.status || p.status === "pending") &&
        !p.supersededBy &&
        (!this.embedScope.embedMode || isIdeAllowedInEmbed(p.ide, effIde)) &&
        doesPromptMatchMockup(p, m)
    );
  }

  private hasActivePendingPrompt(): boolean {
    if (this.sessionChat?.hasPendingPrompts()) return true;
    const active = this.getActiveMockup();
    if (!active) return false;
    const effIde = this.getEffectiveIde();
    if (
      active.active_prompt &&
      (!active.active_prompt.status || active.active_prompt.status === "pending") &&
      !active.active_prompt.supersededBy &&
      (!this.embedScope.embedMode || isIdeAllowedInEmbed(active.active_prompt.ide, effIde))
    ) {
      return true;
    }
    return (this.snapshot?.pendingPrompts ?? []).some(
      (p) =>
        (!p.status || p.status === "pending") &&
        !p.supersededBy &&
        (!this.embedScope.embedMode || isIdeAllowedInEmbed(p.ide, effIde)) &&
        doesPromptMatchMockup(p, active)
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
    const scopedAct = this.scopeActivityForEmbed(active?.activity);
    const isWorking = Boolean(
      this.sessionChat?.isAgentActivelyWorking() || scopedAct?.active || active?.is_stub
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

  private getViewportProjectKey(): string {
    const active = this.getActiveMockup();
    return (
      this.currentWorkspace.trim() ||
      this.currentProject.trim() ||
      active?.projectId?.trim() ||
      "default"
    );
  }

  private applyProjectViewportConfig(
    serverConfig?: ResolvedProjectMockupViewports,
    writable?: boolean
  ): void {
    const projectKey = this.getViewportProjectKey();
    if (writable !== undefined) {
      this.viewportsWritable = writable;
    }

    let next: ResolvedProjectMockupViewports;
    if (serverConfig && serverConfig.source === "team-yaml") {
      next = mergeViewportConfig(serverConfig, "team-yaml");
    } else {
      const local = loadLocalViewportConfig(projectKey);
      if (local) {
        next = local;
      } else if (serverConfig) {
        next = mergeViewportConfig(serverConfig, serverConfig.source ?? "default");
      } else {
        next = createDefaultViewportConfig();
      }
    }

    this.viewportConfig = next;
    const switchedProject = projectKey !== this.lastViewportProjectKey;
    if (switchedProject) {
      this.lastViewportProjectKey = projectKey;
      this.preset = canonicalizeViewportPresetId(next.defaultPreset);
      this.scale = next.defaultScale;
      this.rotated = false;
    } else if (!this.findViewportPreset(this.preset)) {
      this.preset = canonicalizeViewportPresetId(next.defaultPreset);
      this.rotated = false;
    }

    if (this.shellMounted) {
      this.renderPresetBar();
      this.applyViewportAndScale();
    }
  }

  private findViewportPreset(id: string): MockupViewportPreset | undefined {
    const canonical = canonicalizeViewportPresetId(id);
    return this.viewportConfig.presets.find((p) => p.id === canonical);
  }

  private getActiveViewportPreset(): MockupViewportPreset {
    return (
      this.findViewportPreset(this.preset) ??
      this.findViewportPreset(this.viewportConfig.defaultPreset) ??
      this.viewportConfig.presets[0] ??
      BUILTIN_MOCKUP_VIEWPORT_PRESETS[0]!
    );
  }

  private renderPresetButtonsHtml(): string {
    const activeId = this.getActiveViewportPreset().id;
    const selectedPresets = this.viewportConfig.selected
      .map((id) => this.findViewportPreset(id))
      .filter((p): p is MockupViewportPreset => Boolean(p));
    const list =
      selectedPresets.length > 0
        ? selectedPresets
        : [this.getActiveViewportPreset()];

    return list
      .map((p) => {
        const isAct = p.id === activeId;
        const dimBadge =
          typeof p.width === "number"
            ? `${p.width}px`
            : "100%";
        const short = p.shortLabel || dimBadge;
        return `
          <button
            type="button"
            class="preset-btn ${isAct ? "active" : ""}"
            data-preset="${escHtml(p.id)}"
            aria-pressed="${isAct ? "true" : "false"}"
            title="${escHtml(p.label)} (${escHtml(
              typeof p.width === "number"
                ? typeof p.height === "number"
                  ? `${p.width}×${p.height}px`
                  : `${p.width}px`
                : "100% fluid"
            )})"
          >
            <span class="preset-lbl-full">${escHtml(p.label)}</span>
            <span class="preset-lbl-short">${escHtml(short)}</span>
          </button>
        `;
      })
      .join("");
  }

  private renderPresetBar(): void {
    if (!this.presetBarEl) return;
    this.presetBarEl.innerHTML = this.renderPresetButtonsHtml();
  }

  private selectViewportPreset(rawId: string): void {
    const canonical = canonicalizeViewportPresetId(rawId);
    const next = this.findViewportPreset(canonical);
    if (!next) return;
    this.preset = next.id;
    const dims = getEffectiveDimensions(next, this.rotated);
    if (!dims.canRotate) {
      this.rotated = false;
    }
    this.applyViewportAndScale();
  }

  private setScale(nextScale: MockupViewportScale): void {
    this.scale = nextScale;
    this.applyViewportAndScale();
  }

  private getCurrentEffectiveScale(): number {
    const preset = this.getActiveViewportPreset();
    const stageW = this.iframeStageEl?.clientWidth || 960;
    const stageH = this.iframeStageEl?.clientHeight || 720;
    return computeEffectiveScale({
      preset,
      rotated: this.rotated,
      scale: this.scale,
      stageWidth: stageW,
      stageHeight: stageH,
    }).effectiveScale;
  }

  private applyViewportAndScale(): void {
    const preset = this.getActiveViewportPreset();
    const dims = getEffectiveDimensions(preset, this.rotated);
    const stageW = this.iframeStageEl?.clientWidth || 960;
    const stageH = this.iframeStageEl?.clientHeight || 720;
    const computed = computeEffectiveScale({
      preset,
      rotated: this.rotated,
      scale: this.scale,
      stageWidth: stageW,
      stageHeight: stageH,
    });

    const isScaled = Math.abs(computed.effectiveScale - 1) > 0.001;
    const widthCss = typeof dims.width === "number" ? `${dims.width}px` : "100%";
    const heightCss = typeof dims.height === "number" ? `${dims.height}px` : "100%";

    if (this.frameScaleWrapEl) {
      if (computed.scaledWidthPx !== null) {
        this.frameScaleWrapEl.style.width = `${computed.scaledWidthPx}px`;
      } else {
        this.frameScaleWrapEl.style.width = "100%";
      }
      if (computed.scaledHeightPx !== null) {
        this.frameScaleWrapEl.style.height = `${computed.scaledHeightPx}px`;
        this.frameScaleWrapEl.style.minHeight = `${computed.scaledHeightPx}px`;
        this.frameScaleWrapEl.style.flex = "0 0 auto";
      } else {
        this.frameScaleWrapEl.style.height = "";
        this.frameScaleWrapEl.style.minHeight = "";
        this.frameScaleWrapEl.style.flex = "1 0 auto";
      }
    }

    if (this.frameShellEl) {
      this.frameShellEl.style?.setProperty?.("--frame-w", widthCss);
      if (isScaled) {
        this.frameShellEl.style.position = "absolute";
        this.frameShellEl.style.top = "0";
        this.frameShellEl.style.left = "0";
        if (dims.width === "100%") {
          const invPct = `${(100 / computed.effectiveScale).toFixed(2)}%`;
          this.frameShellEl.style.width = invPct;
          this.frameShellEl.style.height = invPct;
        } else {
          this.frameShellEl.style.width = widthCss;
          this.frameShellEl.style.height =
            typeof dims.height === "number"
              ? heightCss
              : `${(100 / computed.effectiveScale).toFixed(2)}%`;
        }
        this.frameShellEl.style.transform = `scale(${computed.effectiveScale})`;
        this.frameShellEl.style.transformOrigin = "top left";
      } else {
        this.frameShellEl.style.position = "relative";
        this.frameShellEl.style.top = "";
        this.frameShellEl.style.left = "";
        this.frameShellEl.style.width = widthCss;
        this.frameShellEl.style.height =
          typeof dims.height === "number" ? heightCss : "100%";
        this.frameShellEl.style.transform = "";
        this.frameShellEl.style.transformOrigin = "";
      }
    }

    if (this.iframeEl) {
      this.iframeEl.style.width = "100%";
      this.iframeEl.style.height = "100%";
    }

    if (this.foldGuideEl) {
      this.foldGuideEl.hidden =
        !preset.foldCrease || Boolean(this.iframeEl?.hidden);
    }

    if (this.stageDimLabelEl) {
      this.stageDimLabelEl.textContent = formatViewportReadout(
        preset,
        this.rotated,
        this.scale,
        computed.effectiveScale
      );
    }

    if (this.rotateBtnEl) {
      this.rotateBtnEl.disabled = !dims.canRotate;
      this.rotateBtnEl.setAttribute(
        "aria-pressed",
        this.rotated && dims.canRotate ? "true" : "false"
      );
      this.rotateBtnEl.classList.toggle("active", this.rotated && dims.canRotate);
    }

    if (this.scaleTriggerLabelEl) {
      this.scaleTriggerLabelEl.textContent = formatScaleLabel(
        this.scale,
        computed.effectiveScale
      );
    }

    const pct = Math.round(computed.effectiveScale * 100);
    if (this.scaleRangeEl) {
      this.scaleRangeEl.value = String(pct);
    }
    if (this.scaleInputEl) {
      this.scaleInputEl.value = String(pct);
    }

    if (this.scalePopoverEl) {
      const activeKey =
        this.scale === "fit" || this.scale === "fit-width"
          ? this.scale
          : String(pct);
      this.scalePopoverEl
        .querySelectorAll<HTMLButtonElement>("[data-mockup-scale-opt]")
        .forEach((btn) => {
          const isAct = btn.dataset.mockupScaleOpt === activeKey;
          btn.classList.toggle("active", isAct);
          btn.setAttribute("aria-pressed", isAct ? "true" : "false");
        });
    }

    this.presetBarEl
      ?.querySelectorAll<HTMLButtonElement>("[data-preset]")
      .forEach((b) => {
        const isAct = b.dataset.preset === preset.id;
        b.classList.toggle("active", isAct);
        b.setAttribute("aria-pressed", isAct ? "true" : "false");
      });

    const chatLabel = formatViewportChatTag(
      preset,
      this.rotated,
      this.scale,
      computed.effectiveScale
    );
    this.sessionChat?.setViewportPreset(preset.id, chatLabel);
  }

  private openViewportConfigDialog(): void {
    if (!this.vpDialogEl) return;
    this.vpDialogCategory = "all";
    this.vpDialogQuery = "";
    this.vpDraftSelected = new Set(this.viewportConfig.selected);
    this.vpDraftDefaultPreset = this.viewportConfig.defaultPreset;
    this.vpDraftDefaultScale = this.viewportConfig.defaultScale;
    this.vpDraftCustomPresets = this.viewportConfig.customPresets.map((p) => ({ ...p }));
    if (this.vpDialogStatusEl) {
      this.vpDialogStatusEl.textContent = "";
    }
    if (this.vpDialogSubtitleEl) {
      const projLabel =
        this.currentProject ||
        this.getActiveMockup()?.projectId ||
        "Current Project";
      this.vpDialogSubtitleEl.textContent = this.viewportsWritable
        ? `Project "${projLabel}" · saves to .agent-team/team.yaml`
        : `Project "${projLabel}" · saves in browser storage (add .agent-team/team.yaml to share with team)`;
    }
    this.renderViewportConfigDialogBody();
    if (!this.vpDialogEl.open) {
      if (typeof this.vpDialogEl.showModal === "function") {
        this.vpDialogEl.showModal();
      } else {
        this.vpDialogEl.setAttribute("open", "");
      }
    }
  }

  private closeViewportConfigDialog(): void {
    if (!this.vpDialogEl) return;
    if (this.vpDialogEl.open && typeof this.vpDialogEl.close === "function") {
      this.vpDialogEl.close();
    } else {
      this.vpDialogEl.removeAttribute("open");
    }
    this.vpConfigBtnEl?.focus();
  }

  private getDraftAllPresets(): MockupViewportPreset[] {
    const map = new Map<string, MockupViewportPreset>();
    for (const p of BUILTIN_MOCKUP_VIEWPORT_PRESETS) {
      map.set(p.id, p);
    }
    for (const p of this.vpDraftCustomPresets) {
      map.set(p.id, p);
    }
    return [...map.values()];
  }

  private renderViewportDialogGridHtml(): string {
    const q = this.vpDialogQuery.trim().toLowerCase();
    const all = this.getDraftAllPresets().filter((p) => {
      if (this.vpDialogCategory !== "all" && p.category !== this.vpDialogCategory) {
        return false;
      }
      if (!q) return true;
      return (
        p.label.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        String(p.width).includes(q)
      );
    });

    if (all.length === 0) {
      return `<p class="mk-vp-empty muted">No form factors match the current filter.</p>`;
    }

    return all
      .map((p) => {
        const checked = this.vpDraftSelected.has(p.id);
        const isDefault = this.vpDraftDefaultPreset === p.id;
        const isCustom = !BUILTIN_PRESET_IDS.has(p.id);
        const dimText =
          typeof p.width === "number"
            ? typeof p.height === "number"
              ? `${p.width} × ${p.height}`
              : `${p.width}px`
            : "100% fluid";
        return `
          <div class="mk-vp-card ${checked ? "is-selected" : ""}" data-mk-vp-card="${escHtml(p.id)}">
            <label class="mk-vp-card-check">
              <input type="checkbox" data-mk-vp-toggle="${escHtml(p.id)}" ${checked ? "checked" : ""} />
              <span class="mk-vp-card-main">
                <span class="mk-vp-card-title">${escHtml(p.label)}</span>
                <span class="mk-vp-card-meta">
                  <span class="mk-vp-card-dim">${escHtml(dimText)}</span>
                  ${
                    p.devicePixelRatio && p.devicePixelRatio !== 1
                      ? `<span class="tech-tag">@${escHtml(String(p.devicePixelRatio))}x</span>`
                      : ""
                  }
                  <span class="tech-tag">${escHtml(VIEWPORT_CATEGORY_LABELS[p.category])}</span>
                  ${p.foldCrease ? `<span class="tech-tag is-drafting">Hinge</span>` : ""}
                </span>
              </span>
            </label>
            <div class="mk-vp-card-actions">
              <button type="button" class="btn-ghost btn-xs mk-vp-default-btn ${isDefault ? "active" : ""}"
                data-mk-vp-set-default="${escHtml(p.id)}"
                aria-pressed="${isDefault ? "true" : "false"}"
                title="Set as default form factor for this project">
                ${isDefault ? "Default" : "Set Default"}
              </button>
              ${
                isCustom
                  ? `<button type="button" class="btn-ghost is-icon btn-xs mk-vp-del-btn"
                      data-mk-vp-del-custom="${escHtml(p.id)}"
                      aria-label="Delete custom preset ${escHtml(p.label)}"
                      title="Remove custom form factor">${mkIcon("trash", 13)}</button>`
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");
  }

  private renderViewportDialogGridOnly(): void {
    const grid = this.vpDialogBodyEl?.querySelector("[data-mk-vp-grid]");
    if (grid) {
      grid.innerHTML = this.renderViewportDialogGridHtml();
    }
  }

  private renderViewportConfigDialogBody(): void {
    if (!this.vpDialogBodyEl) return;
    const categories: Array<ViewportCategory | "all"> = [
      "all",
      "foldable",
      "mobile",
      "tablet",
      "handheld",
      "desktop",
      "custom",
    ];
    const scaleVal =
      this.vpDraftDefaultScale === "fit" || this.vpDraftDefaultScale === "fit-width"
        ? this.vpDraftDefaultScale
        : String(Math.round(this.vpDraftDefaultScale * 100));
    const isCustomScale =
      scaleVal !== "fit" &&
      scaleVal !== "fit-width" &&
      !["25", "50", "75", "100", "125", "150", "200"].includes(scaleVal);

    this.vpDialogBodyEl.innerHTML = `
      <div class="mk-vp-defaults-bar">
        <div class="mk-vp-default-field">
          <label class="mk-vp-field-lbl" for="mk-vp-default-scale">Default Scale</label>
          <div class="mk-vp-scale-select-row">
            <select id="mk-vp-default-scale" class="mk-vp-select" data-mk-vp-default-scale>
              <option value="fit" ${scaleVal === "fit" ? "selected" : ""}>Fit screen (contain)</option>
              <option value="fit-width" ${scaleVal === "fit-width" ? "selected" : ""}>Fit width</option>
              <option value="25" ${scaleVal === "25" ? "selected" : ""}>25%</option>
              <option value="50" ${scaleVal === "50" ? "selected" : ""}>50%</option>
              <option value="75" ${scaleVal === "75" ? "selected" : ""}>75%</option>
              <option value="100" ${scaleVal === "100" ? "selected" : ""}>100%</option>
              <option value="125" ${scaleVal === "125" ? "selected" : ""}>125%</option>
              <option value="150" ${scaleVal === "150" ? "selected" : ""}>150%</option>
              <option value="200" ${scaleVal === "200" ? "selected" : ""}>200%</option>
              <option value="custom" ${isCustomScale ? "selected" : ""}>Custom %</option>
            </select>
            <input type="number" class="mk-vp-input mk-vp-custom-scale-input"
              data-mk-vp-default-scale-custom min="10" max="300" step="5"
              value="${scaleVal === "fit" || scaleVal === "fit-width" ? "100" : escHtml(scaleVal)}"
              ${isCustomScale ? "" : "hidden"}
              aria-label="Custom default scale percentage" />
          </div>
        </div>
        <div class="mk-vp-selected-summary">
          <span class="mk-vp-field-lbl">Selected in Toolbar</span>
          <span class="tech-tag">${this.vpDraftSelected.size} active</span>
        </div>
      </div>

      <div class="mk-vp-filter-row">
        <div class="mk-vp-cat-tabs" role="tablist" aria-label="Form factor categories">
          ${categories
            .map(
              (cat) => `
            <button type="button" class="g-chip ${this.vpDialogCategory === cat ? "active" : ""}"
              data-mk-vp-cat="${cat}"
              aria-pressed="${this.vpDialogCategory === cat ? "true" : "false"}">
              ${escHtml(VIEWPORT_CATEGORY_LABELS[cat])}
            </button>
          `
            )
            .join("")}
        </div>
        <div class="mk-search-wrap mk-vp-search-wrap">
          ${mkIcon("search", 13, "mk-search-ico")}
          <input type="search" class="mk-search-input" data-mk-vp-search
            placeholder="Filter devices…" value="${escHtml(this.vpDialogQuery)}"
            aria-label="Filter viewport form factors" />
        </div>
      </div>

      <div class="mk-vp-grid" data-mk-vp-grid>
        ${this.renderViewportDialogGridHtml()}
      </div>

      <div class="mk-vp-custom-builder">
        <div class="mk-vp-custom-head">
          <span class="mk-vp-field-lbl">Add Custom Form Factor</span>
        </div>
        <div class="mk-vp-custom-fields">
          <input type="text" class="mk-vp-input" data-mk-vp-new-label placeholder="Name (e.g. Kiosk 1080p)" maxlength="80" aria-label="Custom form factor name" />
          <input type="number" class="mk-vp-input mk-vp-num" data-mk-vp-new-w placeholder="Width px" min="200" max="7680" aria-label="Custom width in pixels" />
          <input type="number" class="mk-vp-input mk-vp-num" data-mk-vp-new-h placeholder="Height px (opt)" min="200" max="4320" aria-label="Custom height in pixels" />
          <label class="mk-vp-crease-check">
            <input type="checkbox" data-mk-vp-new-crease />
            <span>Hinge</span>
          </label>
          <button type="button" class="btn-ghost" data-mk-vp-add-custom>
            ${mkIcon("plus", 13)}
            <span>Add</span>
          </button>
        </div>
      </div>
    `;
  }

  private handleViewportDialogClick(ev: Event): void {
    const target = ev.target as HTMLElement | null;
    const catBtn = target?.closest<HTMLButtonElement>("[data-mk-vp-cat]");
    if (catBtn) {
      const cat = catBtn.dataset.mkVpCat as ViewportCategory | "all" | undefined;
      if (cat) {
        this.vpDialogCategory = cat;
        this.renderViewportConfigDialogBody();
      }
      return;
    }

    const defBtn = target?.closest<HTMLButtonElement>("[data-mk-vp-set-default]");
    if (defBtn) {
      const id = defBtn.dataset.mkVpSetDefault;
      if (id) {
        this.vpDraftDefaultPreset = id;
        this.vpDraftSelected.add(id);
        this.renderViewportConfigDialogBody();
      }
      return;
    }

    const delBtn = target?.closest<HTMLButtonElement>("[data-mk-vp-del-custom]");
    if (delBtn) {
      const id = delBtn.dataset.mkVpDelCustom;
      if (id) {
        this.vpDraftCustomPresets = this.vpDraftCustomPresets.filter((p) => p.id !== id);
        this.vpDraftSelected.delete(id);
        if (this.vpDraftDefaultPreset === id) {
          this.vpDraftDefaultPreset = [...this.vpDraftSelected][0] ?? "desktop-1920";
        }
        this.renderViewportConfigDialogBody();
      }
      return;
    }

    const addBtn = target?.closest<HTMLButtonElement>("[data-mk-vp-add-custom]");
    if (addBtn) {
      const labelEl = this.vpDialogBodyEl?.querySelector<HTMLInputElement>("[data-mk-vp-new-label]");
      const wEl = this.vpDialogBodyEl?.querySelector<HTMLInputElement>("[data-mk-vp-new-w]");
      const hEl = this.vpDialogBodyEl?.querySelector<HTMLInputElement>("[data-mk-vp-new-h]");
      const creaseEl = this.vpDialogBodyEl?.querySelector<HTMLInputElement>("[data-mk-vp-new-crease]");
      const label = labelEl?.value.trim() ?? "";
      const width = Number.parseInt(wEl?.value ?? "", 10);
      const heightRaw = hEl?.value.trim() ?? "";
      const height = heightRaw ? Number.parseInt(heightRaw, 10) : undefined;
      if (!label || !Number.isFinite(width) || width < 200 || width > 7680) {
        if (this.vpDialogStatusEl) {
          this.vpDialogStatusEl.textContent = "Enter a name and width between 200 and 7680 px.";
        }
        return;
      }
      if (height !== undefined && (!Number.isFinite(height) || height < 200 || height > 4320)) {
        if (this.vpDialogStatusEl) {
          this.vpDialogStatusEl.textContent = "Height must be between 200 and 4320 px.";
        }
        return;
      }
      const id = slugifyViewportId(label);
      const preset: MockupViewportPreset = {
        id,
        label,
        shortLabel: `${width}px`,
        category: "custom",
        width,
        ...(height ? { height, rotatable: width !== height } : {}),
        ...(creaseEl?.checked ? { foldCrease: true } : {}),
      };
      this.vpDraftCustomPresets = [
        ...this.vpDraftCustomPresets.filter((p) => p.id !== id),
        preset,
      ];
      this.vpDraftSelected.add(id);
      if (this.vpDialogStatusEl) {
        this.vpDialogStatusEl.textContent = `Added custom preset "${label}".`;
      }
      this.renderViewportConfigDialogBody();
    }
  }

  private handleViewportDialogChange(ev: Event): void {
    const target = ev.target as HTMLElement | null;
    if (target instanceof HTMLInputElement && target.dataset.mkVpToggle) {
      const id = target.dataset.mkVpToggle;
      if (target.checked) {
        this.vpDraftSelected.add(id);
      } else if (this.vpDraftSelected.size > 1) {
        this.vpDraftSelected.delete(id);
        if (this.vpDraftDefaultPreset === id) {
          this.vpDraftDefaultPreset = [...this.vpDraftSelected][0] ?? "desktop-1920";
        }
      } else {
        target.checked = true;
        if (this.vpDialogStatusEl) {
          this.vpDialogStatusEl.textContent = "Keep at least one form factor selected.";
        }
        return;
      }
      this.renderViewportConfigDialogBody();
      return;
    }

    if (target instanceof HTMLSelectElement && target.matches("[data-mk-vp-default-scale]")) {
      const customEl = this.vpDialogBodyEl?.querySelector<HTMLInputElement>(
        "[data-mk-vp-default-scale-custom]"
      );
      if (target.value === "custom") {
        if (customEl) {
          customEl.hidden = false;
          customEl.focus();
          const v = Number.parseFloat(customEl.value);
          this.vpDraftDefaultScale = clampScaleValue(Number.isFinite(v) ? v / 100 : 1);
        }
      } else {
        if (customEl) customEl.hidden = true;
        this.vpDraftDefaultScale = normalizeScaleOption(target.value);
      }
      return;
    }

    if (target instanceof HTMLInputElement && target.matches("[data-mk-vp-default-scale-custom]")) {
      const v = Number.parseFloat(target.value);
      if (Number.isFinite(v)) {
        this.vpDraftDefaultScale = clampScaleValue(v / 100);
      }
    }
  }

  private async saveProjectViewports(): Promise<void> {
    if (this.vpSaving) return;
    this.vpSaving = true;
    const selected = [...this.vpDraftSelected];
    if (selected.length === 0) {
      selected.push("desktop-1920");
    }
    const defaultPreset = selected.includes(this.vpDraftDefaultPreset)
      ? this.vpDraftDefaultPreset
      : selected[0]!;
    const defaultScale = this.vpDraftDefaultScale;
    const customPresets = this.vpDraftCustomPresets;
    const projectKey = this.getViewportProjectKey();

    if (this.vpDialogStatusEl) {
      this.vpDialogStatusEl.textContent = "Saving…";
    }

    try {
      if (this.viewportsWritable) {
        const res = await patchMockupViewports({
          project: this.currentProject || undefined,
          workspace: this.currentWorkspace || undefined,
          embed: this.embedScope.embedMode,
          selected,
          defaultPreset,
          defaultScale,
          customPresets,
        });
        if (!res.ok) {
          throw new Error(res.error || "Unable to save project viewports.");
        }
        this.viewportConfig = mergeViewportConfig(res.viewports, "team-yaml");
        saveLocalViewportConfig(projectKey, null);
      } else {
        const nextLocal = mergeViewportConfig(
          { selected, defaultPreset, defaultScale, customPresets },
          "local"
        );
        saveLocalViewportConfig(projectKey, nextLocal);
        this.viewportConfig = nextLocal;
      }

      if (!this.viewportConfig.selected.includes(this.preset)) {
        this.preset = this.viewportConfig.defaultPreset;
        this.rotated = false;
      }
      this.scale = this.viewportConfig.defaultScale;
      this.renderPresetBar();
      this.applyViewportAndScale();
      this.closeViewportConfigDialog();
      this.announce(
        this.viewportsWritable
          ? "Saved project viewport configuration to team.yaml."
          : "Saved project viewport configuration locally."
      );
    } catch (err) {
      if (this.vpDialogStatusEl) {
        this.vpDialogStatusEl.textContent =
          err instanceof Error ? err.message : "Failed to save viewports.";
      }
    } finally {
      this.vpSaving = false;
    }
  }

  private async resetProjectViewports(): Promise<void> {
    if (this.vpSaving) return;
    this.vpSaving = true;
    const projectKey = this.getViewportProjectKey();
    if (this.vpDialogStatusEl) {
      this.vpDialogStatusEl.textContent = "Resetting…";
    }
    try {
      if (this.viewportsWritable) {
        const res = await patchMockupViewports({
          project: this.currentProject || undefined,
          workspace: this.currentWorkspace || undefined,
          embed: this.embedScope.embedMode,
          reset: true,
        });
        this.viewportConfig = mergeViewportConfig(res.viewports, "default");
      } else {
        this.viewportConfig = createDefaultViewportConfig();
      }
      saveLocalViewportConfig(projectKey, null);
      this.preset = this.viewportConfig.defaultPreset;
      this.scale = this.viewportConfig.defaultScale;
      this.rotated = false;
      this.renderPresetBar();
      this.applyViewportAndScale();
      this.closeViewportConfigDialog();
      this.announce("Reset project viewports to defaults.");
    } catch (err) {
      if (this.vpDialogStatusEl) {
        this.vpDialogStatusEl.textContent =
          err instanceof Error ? err.message : "Failed to reset viewports.";
      }
    } finally {
      this.vpSaving = false;
    }
  }

  private getOrInitMockupControlValues(
    active: MockupEntry
  ): Record<string, string | boolean | number> {
    const cfg = active.controls;
    if (!cfg || !Array.isArray(cfg.controls) || cfg.controls.length === 0) {
      return {};
    }
    const existing = this.controlValuesByMockup.get(active.id) ?? {};
    const prevDefaults = this.controlDefaultsByMockup.get(active.id) ?? {};
    const next: Record<string, string | boolean | number> = {};
    const nextDefaults: Record<string, string | boolean | number> = {};
    for (const c of cfg.controls) {
      nextDefaults[c.id] = c.default;
      const defaultChanged =
        Object.prototype.hasOwnProperty.call(prevDefaults, c.id) &&
        prevDefaults[c.id] !== c.default;
      const keepExisting =
        Object.prototype.hasOwnProperty.call(existing, c.id) &&
        (!defaultChanged || existing[c.id] !== prevDefaults[c.id]);
      if (keepExisting) {
        const val = existing[c.id];
        if (c.type === "toggle" && typeof val === "boolean") {
          next[c.id] = val;
          continue;
        }
        if (
          (c.type === "segmented" || c.type === "select") &&
          typeof val === "string" &&
          c.options.some((o) => o.value === val)
        ) {
          next[c.id] = val;
          continue;
        }
        if (
          c.type === "range" &&
          typeof val === "number" &&
          Number.isFinite(val) &&
          val >= c.min &&
          val <= c.max
        ) {
          next[c.id] = val;
          continue;
        }
      }
      next[c.id] = c.default;
    }
    this.controlDefaultsByMockup.set(active.id, nextDefaults);
    this.controlValuesByMockup.set(active.id, next);
    return next;
  }

  private renderMockupControlsBar(active: MockupEntry): void {
    if (!this.controlsBarEl) return;
    const cfg = active.controls;
    const hasControls = Boolean(cfg && Array.isArray(cfg.controls) && cfg.controls.length > 0);
    const hasMeta = Boolean(cfg && (cfg.badge || (cfg.hints && cfg.hints.length > 0)));
    if (!cfg || (!hasControls && !hasMeta)) {
      this.controlsBarEl.hidden = true;
      this.controlsBarEl.innerHTML = "";
      return;
    }

    const values = this.getOrInitMockupControlValues(active);
    const isModified = cfg.controls.some((c) => values[c.id] !== c.default);

    const itemsHtml = cfg.controls
      .map((c) => {
        const val = values[c.id];
        if (c.type === "segmented") {
          return `
            <div class="mk-ctrl-group" role="group" aria-label="${escHtml(c.label)}">
              <span class="mk-ctrl-lbl">${escHtml(c.label)}</span>
              <div class="mk-ctrl-seg">
                ${c.options
                  .map((o) => {
                    const isAct = val === o.value;
                    return `<button type="button" class="mk-ctrl-seg-btn ${isAct ? "active" : ""}"
                      data-mk-ctrl-id="${escHtml(c.id)}"
                      data-mk-ctrl-val="${escHtml(o.value)}"
                      aria-pressed="${isAct ? "true" : "false"}">${escHtml(o.label)}</button>`;
                  })
                  .join("")}
              </div>
            </div>
          `;
        }
        if (c.type === "select") {
          return `
            <label class="mk-ctrl-group">
              <span class="mk-ctrl-lbl">${escHtml(c.label)}</span>
              <select class="mk-ctrl-select" data-mk-ctrl-select="${escHtml(c.id)}" aria-label="${escHtml(c.label)}">
                ${c.options
                  .map(
                    (o) =>
                      `<option value="${escHtml(o.value)}" ${val === o.value ? "selected" : ""}>${escHtml(o.label)}</option>`
                  )
                  .join("")}
              </select>
            </label>
          `;
        }
        if (c.type === "toggle") {
          const on = Boolean(val);
          return `
            <button type="button" class="btn-ghost mk-ctrl-toggle ${on ? "active" : ""}"
              data-mk-ctrl-toggle="${escHtml(c.id)}"
              aria-pressed="${on ? "true" : "false"}"
              title="${escHtml(c.label)}${c.shortcut ? ` (${escHtml(c.shortcut)})` : ""}">
              <span class="mk-ctrl-dot" aria-hidden="true"></span>
              <span>${escHtml(c.label)}</span>
            </button>
          `;
        }
        if (c.type !== "range") return "";
        const numVal = typeof val === "number" ? val : c.default;
        const unit = c.unit ?? "";
        return `
          <label class="mk-ctrl-group mk-ctrl-range-group">
            <span class="mk-ctrl-lbl">${escHtml(c.label)}</span>
            <input type="range" class="mk-ctrl-range"
              data-mk-ctrl-range="${escHtml(c.id)}"
              min="${c.min}" max="${c.max}" step="${c.step ?? 1}" value="${numVal}"
              aria-label="${escHtml(c.label)}" />
            <span class="mk-ctrl-range-val" data-mk-ctrl-range-val="${escHtml(c.id)}">${escHtml(`${numVal}${unit}`)}</span>
          </label>
        `;
      })
      .join("");

    const badgeTone = cfg.badge?.tone;
    const badgeCls =
      badgeTone === "warn"
        ? "is-drafting"
        : badgeTone === "ok"
          ? "is-approved"
          : badgeTone === "accent"
            ? "is-waiting"
            : "";
    const badgeHtml = cfg.badge
      ? `<span class="tech-tag ${badgeCls} mk-ctrl-badge">${escHtml(cfg.badge.label)}</span>`
      : "";
    const hintsHtml =
      cfg.hints && cfg.hints.length > 0
        ? `<span class="mk-ctrl-hints kbd-hint">${escHtml(cfg.hints.join(" · "))}</span>`
        : "";
    const resetHtml = isModified
      ? `<button type="button" class="btn-ghost btn-xs mk-ctrl-reset" data-mk-ctrl-reset title="Reset mockup controls to defaults">Reset</button>`
      : "";

    this.controlsBarEl.hidden = false;
    this.controlsBarEl.innerHTML = `
      <div class="mk-ctrl-items">
        ${itemsHtml}
      </div>
      <div class="mk-ctrl-tail">
        ${hintsHtml}
        ${badgeHtml}
        ${resetHtml}
      </div>
    `;
    this.pushMockupControlsToIframe(null);
  }

  private pushMockupControlsToIframe(changedId: string | null): void {
    const active = this.getActiveMockup();
    const cfg = active?.controls;
    if (!active || !cfg || !this.iframeEl?.contentWindow) return;
    const values = this.getOrInitMockupControlValues(active);
    const attrs: Record<string, string> = {};
    const cssVars: Record<string, string> = {};
    const units: Record<string, string> = {};
    for (const c of cfg.controls) {
      if (c.attr) attrs[c.id] = c.attr;
      if (c.type === "range") {
        if (c.cssVar) cssVars[c.id] = c.cssVar;
        if (c.unit) units[c.id] = c.unit;
      }
    }
    try {
      this.iframeEl.contentWindow.postMessage(
        {
          type: "as:mockup:setControls",
          values,
          changedId,
          attrs,
          cssVars,
          units,
        },
        "*"
      );
    } catch {
      // Ignore detached iframe
    }
  }

  private handleMockupControlClick(ev: Event): void {
    const active = this.getActiveMockup();
    if (!active?.controls) return;
    const target = ev.target as HTMLElement | null;

    if (target?.closest("[data-mk-ctrl-reset]")) {
      const defaults: Record<string, string | boolean | number> = {};
      for (const c of active.controls.controls) {
        defaults[c.id] = c.default;
      }
      this.controlValuesByMockup.set(active.id, defaults);
      this.renderMockupControlsBar(active);
      this.pushMockupControlsToIframe(null);
      this.announce("Reset mockup controls to defaults.");
      return;
    }

    const segBtn = target?.closest<HTMLButtonElement>("[data-mk-ctrl-id]");
    if (segBtn) {
      const id = segBtn.dataset.mkCtrlId;
      const val = segBtn.dataset.mkCtrlVal;
      if (!id || val === undefined) return;
      const values = this.getOrInitMockupControlValues(active);
      values[id] = val;
      this.controlValuesByMockup.set(active.id, values);
      this.renderMockupControlsBar(active);
      this.pushMockupControlsToIframe(id);
      return;
    }

    const togBtn = target?.closest<HTMLButtonElement>("[data-mk-ctrl-toggle]");
    if (togBtn) {
      const id = togBtn.dataset.mkCtrlToggle;
      if (!id) return;
      const values = this.getOrInitMockupControlValues(active);
      values[id] = !Boolean(values[id]);
      this.controlValuesByMockup.set(active.id, values);
      this.renderMockupControlsBar(active);
      this.pushMockupControlsToIframe(id);
    }
  }

  private handleMockupControlChange(ev: Event): void {
    const active = this.getActiveMockup();
    if (!active?.controls) return;
    const target = ev.target;
    if (target instanceof HTMLSelectElement && target.dataset.mkCtrlSelect) {
      const id = target.dataset.mkCtrlSelect;
      const values = this.getOrInitMockupControlValues(active);
      values[id] = target.value;
      this.controlValuesByMockup.set(active.id, values);
      this.renderMockupControlsBar(active);
      this.pushMockupControlsToIframe(id);
    }
  }

  private handleMockupControlInput(ev: Event): void {
    const active = this.getActiveMockup();
    if (!active?.controls) return;
    const target = ev.target;
    if (target instanceof HTMLInputElement && target.dataset.mkCtrlRange) {
      const id = target.dataset.mkCtrlRange;
      const ctrl = active.controls.controls.find((c) => c.id === id);
      if (!ctrl || ctrl.type !== "range") return;
      const num = Number.parseFloat(target.value);
      if (!Number.isFinite(num)) return;
      const values = this.getOrInitMockupControlValues(active);
      values[id] = num;
      this.controlValuesByMockup.set(active.id, values);
      const safeId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(id)
          : id.replace(/["\\]/g, "\\$&");
      const readout = this.controlsBarEl?.querySelector(
        `[data-mk-ctrl-range-val="${safeId}"]`
      );
      if (readout) {
        readout.textContent = `${num}${ctrl.unit ?? ""}`;
      }
      this.pushMockupControlsToIframe(id);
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
