import {
  answerPendingPrompt,
  bootstrapAuthTokenFromHash,
  cancelPendingPrompt,
  fetchBoard,
  fetchSessions,
  fetchState,
  fetchTeam,
  fetchWorkspaceStatus,
  getStudioAuthToken,
  normalizeWorkspaceSetupStatus,
  onStudioAuthRequired,
  setHostParentBridge,
  setStudioAuthToken,
  StudioStreamClient,
  verifyStudioAuthToken,
} from "./api.js";
import { ContextBar } from "./components/ContextBar.js";
import { FeedbackDialog } from "./components/FeedbackDialog.js";
import { KonamiEasterEgg } from "./components/KonamiEasterEgg.js";
import { normalizeServerSnapshot } from "./state/snapshot.js";
import type {
  ConnectionState,
  CoverPane,
  DiscoveredSessionSummary,
  EmbedScope,
  FeedbackDiagnostics,
  FocusNativeChatResult,
  HostIde,
  IdeFilter,
  PrimaryView,
  RegisteredProject,
  ReplyCapabilities,
  ReplyToHostRequest,
  ReplyToHostResult,
  SessionSnapshot,
  TeamDefinitionEntry,
  TeamRosterEntry,
  TeamRosterRef,
  WorkspaceSetupStatus,
} from "./types.js";
import { copyTextSafe } from "./utils.js";
import {
  isTrustedHostParentEvent,
  postToHostParent,
} from "./utils/hostBridge.js";
import {
  COVER_TABS,
  computeCoverNavState,
  coverPaneToPrimaryView,
  parseHideMockupsParam,
} from "./state/coverNav.js";
import { renderBrandGlyph, renderIcon } from "./utils/icons.js";
import { initTheme } from "./utils/theme.js";
import { AgileBoardView } from "./views/AgileBoard.js";
import { DoctorView } from "./views/Doctor.js";
import { LiveStudioView } from "./views/LiveStudio.js";
import { MockupsView } from "./views/Mockups.js";
import { TeamView } from "./views/Team.js";
import { UsageView } from "./views/Usage.js";

export interface AgentStudioBootOptions {
  mcpAppMode?: boolean;
  embed?: boolean;
  lockedIde?: HostIde | null;
  hideMockups?: boolean;
  initialProject?: string;
  initialWorkspace?: string;
  initialSession?: string;
  initialView?: PrimaryView;
  getReplyCapabilities?: () => ReplyCapabilities;
  onReplyToHost?: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
}

export interface StudioExternalDirective {
  view?: string;
  project?: string;
  workspace?: string;
  session?: string;
  mockupId?: string;
  snapshot?: unknown;
}

export class AgentStudioApp {
  private projects: RegisteredProject[] = [];
  private selectedProject = "";
  private ideFilter: IdeFilter = "all";
  private sessions: DiscoveredSessionSummary[] = [];
  private selectedSessionId = "";
  private selectedMockupId = "";
  private mockupSessionId = "";
  private multiOnly = false;
  private embedMode = false;
  private mcpAppMode = false;
  private hideMockups = false;
  private lockedIde: HostIde | null = null;
  private lockedWorkspace = "";
  private connection: ConnectionState = "connecting";
  private activeView: PrimaryView = "studio";
  private coverPane: CoverPane = "studio";

  private contextBar: ContextBar;
  private feedbackDialog: FeedbackDialog;
  private konamiEgg: KonamiEasterEgg;
  private lastSnapshot: SessionSnapshot | null = null;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private cachedTeamFallback = new Map<
    string,
    { roster: TeamRosterRef[]; definitions: TeamDefinitionEntry[] }
  >();
  private inflightTeamFallback = new Map<string, Promise<void>>();
  private studioView: LiveStudioView;
  private usageView: UsageView;
  private teamView: TeamView;
  private boardView: AgileBoardView;
  private mockupsView: MockupsView;
  private doctorView: DoctorView;
  private stream: StudioStreamClient;

  private panels: Record<PrimaryView, HTMLElement>;
  private bottomNav: HTMLElement;
  private coverMoreTrigger: HTMLButtonElement;
  private coverMoreBadge: HTMLElement;
  private coverMoreDialog: HTMLDialogElement;
  private pendingMoreSelectionFocusPanel: PrimaryView | null = null;
  private coverMoreMediaQuery: MediaQueryList | null = null;
  private onCoverMoreMediaChange: ((e: MediaQueryListEvent) => void) | null = null;
  private shellEl: HTMLElement;
  private pendingOpenWaiting = false;
  private pendingUsageDeepLink: { focusSessionId?: string; openRetro?: boolean } | null = null;
  private pendingReplyResolvers = new Map<
    string,
    (res: { ok?: boolean; mode?: string; message?: string } | null) => void
  >();
  private pendingFocusChatResolvers = new Map<
    string,
    (res: FocusNativeChatResult | null) => void
  >();
  private baseDocumentTitle =
    typeof document !== "undefined" && document.title
      ? document.title
      : "Agent Studio";
  private mcpReplyCapabilitiesGetter?: () => ReplyCapabilities;
  private mcpReplyHandler?: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
  private unlockDialog: HTMLDialogElement | null = null;
  private unlockInputEl: HTMLInputElement | null = null;
  private unlockToggleBtnEl: HTMLButtonElement | null = null;
  private unlockSubmitBtnEl: HTMLButtonElement | null = null;
  private unlockErrorEl: HTMLElement | null = null;
  private unlockErrorRaf: number | null = null;
  private unlockVerifying = false;
  private awaitingAuth = false;
  private embedAuthTimer: number | null = null;
  private bootstrapSeq = 0;
  private disposed = false;
  private unsubscribeAuthRequired: (() => void) | null = null;

  constructor(mountEl: HTMLElement, opts: AgentStudioBootOptions = {}) {
    this.mcpAppMode = Boolean(opts.mcpAppMode);
    this.embedMode = opts.embed === true;
    this.hideMockups = Boolean(opts.hideMockups || opts.mcpAppMode);
    this.mcpReplyCapabilitiesGetter = opts.getReplyCapabilities;
    this.mcpReplyHandler = opts.onReplyToHost;
    if (opts.lockedIde) {
      this.lockedIde = opts.lockedIde;
      this.ideFilter = opts.lockedIde;
    }
    const initProj = opts.initialProject?.trim();
    if (initProj) this.selectedProject = initProj === "*" ? "" : initProj;
    if (opts.initialWorkspace?.trim()) this.lockedWorkspace = opts.initialWorkspace.trim();
    if (opts.initialSession?.trim()) this.selectedSessionId = opts.initialSession.trim();

    initTheme({ respectExistingDomTheme: this.mcpAppMode });

    mountEl.innerHTML = `
      <div class="app-shell" data-app-shell data-active-view="studio">
        <header class="context-bar" data-context-bar></header>

        <main class="view-host">
          <section class="view-panel" data-panel="studio" aria-label="Live Studio" tabindex="-1"></section>
          <section class="view-panel" data-panel="usage" aria-label="Usage Insights" tabindex="-1" hidden></section>
          <section class="view-panel" data-panel="team" aria-label="Agent Team" tabindex="-1" hidden></section>
          <section class="view-panel" data-panel="board" aria-label="Agile Board" tabindex="-1" hidden></section>
          <section class="view-panel" data-panel="mockups" aria-label="Mockups" tabindex="-1" hidden></section>
          <section class="view-panel" data-panel="doctor" aria-label="Doctor" tabindex="-1" hidden></section>
        </main>

        <nav class="cover-bottom-nav" data-cover-nav aria-label="Mobile navigation">
          ${COVER_TABS.map(
            (t) => `
              <button
                type="button"
                class="cover-nav-btn ${t.id === "studio" ? "active" : ""}"
                data-cover-target="${t.id}"
                ${t.tier1Slot === "overflow" ? 'data-cover-overflow="1"' : ""}
                ${t.id === "studio" ? 'aria-current="page"' : ""}
              >
                <span class="cover-nav-ico" aria-hidden="true">${renderIcon(t.icon, { size: 18 })}</span>
                <span class="cover-nav-label">${t.label}</span>
              </button>
            `
          ).join("")}
          <button
            type="button"
            class="cover-nav-btn cover-nav-more-btn"
            data-cover-more-trigger
            aria-haspopup="dialog"
            aria-expanded="false"
            aria-controls="coverMoreSheet"
            aria-label="More views"
          >
            <span class="cover-nav-ico" aria-hidden="true">${renderIcon("more", { size: 18 })}</span>
            <span class="cover-nav-label">More</span>
            <span class="cover-more-badge" data-cover-more-badge aria-hidden="true" hidden></span>
          </button>
        </nav>

        <dialog
          id="coverMoreSheet"
          class="bottom-sheet-dialog cover-more-dialog"
          closedby="any"
          aria-labelledby="coverMoreTitle"
        >
          <div class="sheet-shell">
            <div class="sheet-handle" aria-hidden="true"></div>
            <div class="sheet-head">
              <h2 id="coverMoreTitle">More views</h2>
              <button
                type="button"
                class="sheet-close"
                data-cover-more-close
                aria-label="Close more views"
              >${renderIcon("close", { size: 16 })}</button>
            </div>
            <div class="sheet-body cover-more-list">
              ${COVER_TABS.filter((t) => t.tier1Slot === "overflow")
                .map(
                  (t) => `
                    <button
                      type="button"
                      class="cover-more-item"
                      data-cover-target="${t.id}"
                    >
                      <span class="cover-more-item-ico" aria-hidden="true">${renderIcon(t.icon, { size: 18 })}</span>
                      <span class="cover-more-item-copy">
                        <span class="cover-more-item-label">${t.label}</span>
                        <span class="cover-more-item-sub">${t.subtitle}</span>
                      </span>
                      <span class="cover-more-item-tag" aria-hidden="true" hidden>Current</span>
                    </button>
                  `
                )
                .join("")}
            </div>
          </div>
        </dialog>
      </div>
    `;

    this.shellEl = mountEl.querySelector("[data-app-shell]") as HTMLElement;
    const ctxEl = mountEl.querySelector("[data-context-bar]") as HTMLElement;
    this.bottomNav = mountEl.querySelector("[data-cover-nav]") as HTMLElement;
    this.coverMoreTrigger = mountEl.querySelector("[data-cover-more-trigger]") as HTMLButtonElement;
    this.coverMoreBadge = mountEl.querySelector("[data-cover-more-badge]") as HTMLElement;
    this.coverMoreDialog = mountEl.querySelector("#coverMoreSheet") as HTMLDialogElement;
    this.panels = {
      studio: mountEl.querySelector('[data-panel="studio"]') as HTMLElement,
      usage: mountEl.querySelector('[data-panel="usage"]') as HTMLElement,
      team: mountEl.querySelector('[data-panel="team"]') as HTMLElement,
      board: mountEl.querySelector('[data-panel="board"]') as HTMLElement,
      mockups: mountEl.querySelector('[data-panel="mockups"]') as HTMLElement,
      doctor: mountEl.querySelector('[data-panel="doctor"]') as HTMLElement,
    };

    this.contextBar = new ContextBar(ctxEl, this.getContextState(), {
      onSelectProject: (projectId) => {
        if (this.embedMode) return;
        this.applyProjectSwitch(projectId);
      },
      onSelectIde: (ide) => {
        if (this.lockedIde) return;
        this.ideFilter = ide;
        this.selectedSessionId = "";
        this.syncUrlState();
        this.refreshContextBar();
        void this.refreshSessionsAndState();
        if (this.activeView === "mockups") {
          this.refreshActiveSecondaryView();
        }
      },
      onSelectSession: (sessionId) => {
        this.selectedSessionId = sessionId;
        this.syncUrlState();
        this.refreshContextBar();
        this.stream.updateParams({
          session: this.selectedSessionId,
          ide: this.ideFilter,
          project: this.selectedProject,
          workspace: this.lockedWorkspace || undefined,
        });
        void this.loadCurrentSnapshot();
      },
      onToggleMultiOnly: () => {
        this.multiOnly = !this.multiOnly;
        this.refreshContextBar();
        void this.refreshSessions();
      },
      onResetFilters: () => {
        if (this.embedMode) {
          this.multiOnly = false;
          this.syncUrlState();
          this.refreshContextBar();
          void this.refreshSessionsAndState();
          return;
        }
        if (!this.lockedIde) {
          this.ideFilter = "all";
        }
        this.multiOnly = false;
        this.applyProjectSwitch("");
      },
      onSelectView: (view) => this.setView(view),
      onReconnect: () => this.stream.reconnectNow(),
      onOpenFeedback: () => this.openFeedbackDialog(),
      onOpenWaitingAgent: (agentId) => {
        if (this.activeView !== "studio") {
          this.setView("studio");
        }
        this.studioView.openWaitingMessages(agentId);
      },
    });

    this.feedbackDialog = new FeedbackDialog({
      embedMode: this.embedMode,
      mcpAppMode: this.mcpAppMode,
    });
    this.konamiEgg = new KonamiEasterEgg(this.shellEl);

    this.studioView = new LiveStudioView(this.panels.studio, {
      onCoverSubPaneChange: (pane) => {
        const coverTarget: CoverPane = pane === "feed" ? "feed" : "studio";
        this.coverPane = coverTarget;
        this.syncCoverNav();
      },
      getReplyCapabilities: () => this.getReplyCapabilities(),
      onReplyToHost: (req) => this.sendReplyToHost(req),
      onFocusNativeChat: (sessionId) => this.focusNativeChat(sessionId),
      onCancelPrompt: (promptId, reason) =>
        this.cancelPendingPromptFromUi(promptId, reason),
      onWorkspaceConfigured: (nextStatus) =>
        this.handleWorkspaceLifecycleChanged(nextStatus),
      onOpenSetupDetails: () => this.setView("doctor"),
    });
    this.usageView = new UsageView(this.panels.usage, {
      onInspectSessionInStudio: (sessionId) => {
        if (sessionId) {
          this.selectedSessionId = sessionId;
        }
        this.setView("studio");
        this.stream.updateParams({
          session: this.selectedSessionId,
          ide: this.ideFilter,
          project: this.selectedProject,
          workspace: this.lockedWorkspace || undefined,
        });
        void this.loadCurrentSnapshot();
      },
    });
    this.panels.studio.addEventListener("agentStudio:openUsageTab", (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; openRetro?: boolean }>).detail;
      this.pendingUsageDeepLink = {
        focusSessionId: detail?.sessionId || this.selectedSessionId || undefined,
        openRetro: Boolean(detail?.openRetro),
      };
      this.setView("usage");
    });
    this.teamView = new TeamView(this.panels.team, {
      onWorkspaceConfigured: (nextStatus) =>
        this.handleWorkspaceLifecycleChanged(nextStatus),
    });

    this.boardView = new AgileBoardView(this.panels.board, {
      onJumpToLiveStudio: (projectId, sessionId) => {
        if (!this.embedMode && projectId && projectId !== this.selectedProject) {
          this.applyProjectSwitch(projectId, false);
        }
        const cleanSid = typeof sessionId === "string" ? sessionId.trim() : "";
        let jumpedSession = false;
        if (cleanSid) {
          const known = this.sessions.find((s) => s.sessionId === cleanSid);
          const ideAllowed =
            !this.embedMode ||
            (Boolean(this.lockedIde) &&
              known != null &&
              known.ide === this.lockedIde);
          if (ideAllowed) {
            this.selectedSessionId = cleanSid;
            jumpedSession = true;
          }
        }
        this.setView("studio");
        if (jumpedSession) {
          this.stream.updateParams({
            session: this.selectedSessionId,
            ide: this.ideFilter,
            project: this.selectedProject,
            workspace: this.lockedWorkspace || undefined,
          });
          void this.loadCurrentSnapshot();
        }
      },
      onProjectsDiscovered: (projs) => this.mergeProjects(projs),
      onWorkspaceConfigured: (nextStatus) =>
        this.handleWorkspaceLifecycleChanged(nextStatus),
    });

    this.mockupsView = new MockupsView(this.panels.mockups, {
      getReplyCapabilities: () => this.getReplyCapabilities(),
      onReplyToHost: (req) => this.sendReplyToHost(req),
      onCancelPrompt: (promptId, reason) =>
        this.cancelPendingPromptFromUi(promptId, reason),
      onSelectionChange: (mockupId, sessionId) => {
        this.selectedMockupId = mockupId;
        this.mockupSessionId = sessionId ?? "";
        if (this.activeView === "mockups") {
          this.syncUrlState();
        }
      },
    });
    this.doctorView = new DoctorView(this.panels.doctor, {
      onOpenTeam: () => this.setView("team"),
      onWorkspaceLifecycleChanged: (nextStatus) =>
        this.handleWorkspaceLifecycleChanged(nextStatus),
    });

    this.stream = new StudioStreamClient({
      onState: (snap) => this.handleIncomingSnapshot(snap),
      onStatus: (status) => {
        this.connection = status;
        this.mockupsView.setLiveContext({ connection: status });
        this.refreshContextBar();
      },
      onMockup: (ev) => {
        this.mockupsView.handleMockupSseEvent(ev);
      },
    });

    setHostParentBridge({
      isTrustedHostParentEvent,
      postToHostParent,
    });
    this.unsubscribeAuthRequired = onStudioAuthRequired(() => {
      this.handleAuthRequired();
    });

    this.bindCoverNav();
    this.bindHostFocusMessages();
    this.initUnlockModal();
    if (!this.mcpAppMode) {
      bootstrapAuthTokenFromHash();
      this.restoreFromUrl();
      if (this.embedMode) {
        postToHostParent({ type: "agentStudio:frameReady" });
      }
    } else {
      this.applyShellAttributes();
      this.propagateEmbedScope();
      if (opts.initialView) {
        this.setView(this.normalizeAllowedView(opts.initialView));
      } else {
        this.refreshContextBar();
      }
    }
    void this.bootstrap();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.unlockErrorRaf !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.unlockErrorRaf);
      this.unlockErrorRaf = null;
    }
    if (this.embedAuthTimer !== null) {
      window.clearTimeout(this.embedAuthTimer);
      this.embedAuthTimer = null;
    }
    this.unsubscribeAuthRequired?.();
    this.unsubscribeAuthRequired = null;
    if (this.coverMoreMediaQuery && this.onCoverMoreMediaChange && typeof this.coverMoreMediaQuery.removeEventListener === "function") {
      this.coverMoreMediaQuery.removeEventListener("change", this.onCoverMoreMediaChange);
    }
    this.coverMoreMediaQuery = null;
    this.onCoverMoreMediaChange = null;
    if (this.coverMoreDialog?.open && typeof this.coverMoreDialog.close === "function") {
      try {
        this.coverMoreDialog.close();
      } catch {
        this.coverMoreDialog.removeAttribute("open");
      }
    }
    this.unlockDialog?.remove();
    this.unlockDialog = null;
    this.stream.dispose();
    this.konamiEgg.dispose();
    this.contextBar.dispose();
    this.boardView.dispose();
    this.mockupsView.dispose();
  }

  private initUnlockModal(): void {
    if (this.mcpAppMode || typeof document === "undefined") return;
    if (typeof document.createElement !== "function" || !document.body) return;

    const dlg = document.createElement("dialog");
    dlg.className = "unlock-dialog";
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("aria-modal", "true");
    dlg.setAttribute("closedby", "none");
    dlg.setAttribute("aria-labelledby", "unlockStudioTitle");
    dlg.setAttribute("aria-describedby", "unlockStudioDesc");
    dlg.setAttribute("data-unlock-dialog", "");
    dlg.innerHTML = `
      <div class="unlock-shell">
        <div class="unlock-head">
          <span class="brand-mark" aria-hidden="true">${renderBrandGlyph(18)}</span>
          <div class="unlock-head-copy">
            <h1 id="unlockStudioTitle">Unlock Agent Studio</h1>
            <p id="unlockStudioDesc" class="unlock-sub">
              In VS Code or Antigravity, run <strong>Agent Studio: Open in Browser</strong> or
              <strong>Agent Studio: Copy Access Token</strong>. Or run
              <code>agent-studio serve --open</code>, or copy <code>"token"</code> from
              <code>~/.agent-studio/run/server-&lt;port&gt;.json</code>.
            </p>
          </div>
        </div>

        <form class="unlock-form" novalidate data-unlock-form>
          <div class="unlock-field">
            <label class="unlock-label" for="unlockTokenInput">Access Token</label>
            <div class="unlock-input-row">
              <input
                id="unlockTokenInput"
                class="unlock-input"
                type="password"
                autocomplete="off"
                spellcheck="false"
                autocapitalize="off"
                placeholder="Paste Bearer token…"
                autofocus
                data-unlock-input
              />
              <button
                type="button"
                class="btn-secondary unlock-toggle-btn"
                data-unlock-toggle
                aria-pressed="false"
                aria-label="Show access token"
              >Show</button>
            </div>
          </div>

          <p class="unlock-error" role="status" aria-live="polite" aria-atomic="true" data-unlock-error></p>

          <div class="unlock-actions">
            <button type="submit" class="btn-primary unlock-submit-btn" data-unlock-submit>
              Unlock Studio
            </button>
          </div>
        </form>
      </div>
    `;

    dlg.addEventListener("cancel", (e) => {
      // Prevent Esc from dismissing an unauthenticated auth gate
      if (!getStudioAuthToken()) {
        e.preventDefault();
      }
    });

    const form = dlg.querySelector<HTMLFormElement>("[data-unlock-form]");
    const input = dlg.querySelector<HTMLInputElement>("[data-unlock-input]");
    const toggleBtn = dlg.querySelector<HTMLButtonElement>("[data-unlock-toggle]");
    const submitBtn = dlg.querySelector<HTMLButtonElement>("[data-unlock-submit]");
    const errorEl = dlg.querySelector<HTMLElement>("[data-unlock-error]");

    toggleBtn?.addEventListener("click", () => {
      if (!input || !toggleBtn) return;
      const nextShow = input.type === "password";
      input.type = nextShow ? "text" : "password";
      toggleBtn.setAttribute("aria-pressed", nextShow ? "true" : "false");
      toggleBtn.setAttribute(
        "aria-label",
        nextShow ? "Hide access token" : "Show access token"
      );
      toggleBtn.textContent = nextShow ? "Hide" : "Show";
      input.focus({ preventScroll: true });
    });

    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.handleUnlockSubmit();
    });

    document.body.appendChild(dlg);
    this.unlockDialog = dlg;
    this.unlockInputEl = input;
    this.unlockToggleBtnEl = toggleBtn;
    this.unlockSubmitBtnEl = submitBtn;
    this.unlockErrorEl = errorEl;
  }

  private setUnlockError(message: string | null): void {
    if (!this.unlockErrorEl || !this.unlockInputEl) return;
    if (
      this.unlockErrorRaf !== null &&
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(this.unlockErrorRaf);
      this.unlockErrorRaf = null;
    }
    this.unlockErrorEl.hidden = false;
    if (message) {
      this.unlockInputEl.setAttribute("aria-invalid", "true");
      this.unlockErrorEl.textContent = "";
      const apply = () => {
        this.unlockErrorRaf = null;
        if (!this.disposed && this.unlockErrorEl) {
          this.unlockErrorEl.textContent = message;
        }
      };
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        this.unlockErrorRaf = window.requestAnimationFrame(apply);
      } else {
        apply();
      }
    } else {
      this.unlockErrorEl.textContent = "";
      this.unlockInputEl.removeAttribute("aria-invalid");
    }
  }

  private openUnlockModal(errorMessage?: string): void {
    if (this.mcpAppMode || this.disposed) return;
    const dlg = this.unlockDialog;
    if (!dlg) return;
    this.setUnlockError(errorMessage ?? null);
    if (!dlg.open) {
      if (typeof dlg.showModal === "function") {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute("open", "");
        }
      } else {
        dlg.setAttribute("open", "");
      }
    }
    try {
      this.unlockInputEl?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors in headless environments
    }
  }

  private closeUnlockModal(): void {
    const dlg = this.unlockDialog;
    if (!dlg) return;
    this.setUnlockError(null);
    if (this.unlockInputEl) {
      this.unlockInputEl.value = "";
      this.unlockInputEl.type = "password";
    }
    if (this.unlockToggleBtnEl) {
      this.unlockToggleBtnEl.setAttribute("aria-pressed", "false");
      this.unlockToggleBtnEl.setAttribute("aria-label", "Show access token");
      this.unlockToggleBtnEl.textContent = "Show";
    }
    if (dlg.open || dlg.hasAttribute("open")) {
      if (typeof dlg.close === "function") {
        try {
          dlg.close();
        } catch {
          dlg.removeAttribute("open");
        }
      } else {
        dlg.removeAttribute("open");
      }
    }
  }

  private async handleUnlockSubmit(): Promise<void> {
    if (this.unlockVerifying || !this.unlockInputEl) return;
    const candidate = this.unlockInputEl.value.trim();
    if (!candidate) {
      this.setUnlockError("Please paste your Studio access token.");
      this.unlockInputEl.focus({ preventScroll: true });
      return;
    }

    this.unlockVerifying = true;
    this.setUnlockError(null);
    if (this.unlockSubmitBtnEl) {
      this.unlockSubmitBtnEl.disabled = true;
      this.unlockSubmitBtnEl.textContent = "Verifying…";
    }
    try {
      const check = await verifyStudioAuthToken(candidate);
      if (this.disposed) return;
      if (check.ok) {
        setStudioAuthToken(candidate);
        this.closeUnlockModal();
        void this.bootstrap();
        return;
      }
      this.setUnlockError(
        check.error || "Invalid access token. Check the token printed by agent-studio serve."
      );
      this.unlockInputEl.focus({ preventScroll: true });
    } finally {
      this.unlockVerifying = false;
      if (this.unlockSubmitBtnEl) {
        this.unlockSubmitBtnEl.disabled = false;
        this.unlockSubmitBtnEl.textContent = "Unlock Studio";
      }
    }
  }

  private handleAuthRequired(): void {
    if (this.mcpAppMode || this.disposed) return;
    this.awaitingAuth = true;
    if (this.embedAuthTimer !== null) {
      window.clearTimeout(this.embedAuthTimer);
      this.embedAuthTimer = null;
    }
    if (this.embedMode && typeof window !== "undefined" && window.parent !== window) {
      postToHostParent({ type: "agentStudio:authRequest" });
    }
    this.openUnlockModal(
      "Session locked or token rejected. Enter a valid Studio access token to reconnect."
    );
  }

  private propagateEmbedScope(): void {
    const scope = this.getEmbedScope();
    this.feedbackDialog.setRuntimeScope({
      embedMode: this.embedMode,
      mcpAppMode: this.mcpAppMode,
    });
    this.usageView.setEmbedScope(scope);
    this.teamView.setEmbedScope(scope);
    this.boardView.setEmbedScope(scope);
    this.mockupsView.setEmbedScope(scope);
    this.doctorView.setEmbedScope(scope);
    this.studioView.setRuntimeScope({
      embedMode: this.embedMode,
      mcpAppMode: this.mcpAppMode,
    });
    this.studioView.setEmbedScope(scope);
  }

  private applyProjectSwitch(projectId: string, refreshSecondary = true): void {
    const clean = projectId.trim();
    this.selectedProject = clean === "*" ? "" : clean;
    this.lockedWorkspace = "";
    this.selectedSessionId = "";
    this.propagateEmbedScope();
    this.syncUrlState();
    this.refreshContextBar();
    void this.refreshWorkspaceStatus();
    void this.refreshSessionsAndState();
    if (refreshSecondary) {
      this.refreshActiveSecondaryView();
    }
  }

  public applyExternalDirective(directive: StudioExternalDirective): void {
    let scopeChanged = false;

    if (typeof directive.workspace === "string") {
      const nextWs = directive.workspace.trim();
      if (nextWs !== this.lockedWorkspace) {
        this.lockedWorkspace = nextWs;
        scopeChanged = true;
      }
    }

    if (typeof directive.project === "string") {
      const rawProj = directive.project.trim();
      const nextProj = rawProj === "*" ? "" : rawProj;
      const projectChanged = nextProj !== this.selectedProject;
      const clearedWorkspace =
        typeof directive.workspace !== "string" && Boolean(this.lockedWorkspace);
      if (projectChanged) {
        this.selectedProject = nextProj;
      }
      if (clearedWorkspace) {
        this.lockedWorkspace = "";
      }
      if (projectChanged || clearedWorkspace) {
        if (typeof directive.session !== "string" || !directive.session.trim()) {
          this.selectedSessionId = "";
        }
        scopeChanged = true;
      }
    }

    if (typeof directive.session === "string" && directive.session.trim()) {
      const nextSession = directive.session.trim();
      if (nextSession !== this.selectedSessionId) {
        this.selectedSessionId = nextSession;
        this.mockupSessionId = nextSession;
        scopeChanged = true;
      }
    }

    if (typeof directive.mockupId === "string" && directive.mockupId.trim()) {
      const nextMockup = directive.mockupId.trim();
      if (nextMockup !== this.selectedMockupId) {
        this.selectedMockupId = nextMockup;
        scopeChanged = true;
      }
    }

    if (scopeChanged) {
      this.applyShellAttributes();
      this.propagateEmbedScope();
      this.refreshContextBar();
      this.stream.updateParams({
        session: this.selectedSessionId,
        ide: this.ideFilter,
        project: this.selectedProject,
        workspace: this.lockedWorkspace || undefined,
      });
      void this.refreshWorkspaceStatus();
    }

    if (directive.snapshot && typeof directive.snapshot === "object") {
      this.handleIncomingSnapshot(normalizeServerSnapshot(directive.snapshot));
    }

    if (typeof directive.view === "string" && directive.view.trim()) {
      const nextView = this.normalizeAllowedView(directive.view.trim());
      if (nextView !== this.activeView) {
        this.setView(nextView);
      } else if (scopeChanged) {
        this.refreshActiveSecondaryView();
      }
    } else if (scopeChanged) {
      this.refreshActiveSecondaryView();
    }

    if (scopeChanged && !directive.snapshot) {
      void this.refreshSessionsAndState();
    }
  }

  public setConnectionNotice(status: ConnectionState): void {
    this.connection = status;
    this.refreshContextBar();
  }

  private normalizeAllowedView(raw: string): PrimaryView {
    const low = raw.toLowerCase();
    if (low === "usage") return "usage";
    if (low === "team") return "team";
    if (low === "board") return "board";
    if (low === "doctor") return "doctor";
    if (low === "mockups" && !this.hideMockups) return "mockups";
    return "studio";
  }

  private applyShellAttributes(): void {
    if (this.embedMode) this.shellEl.setAttribute("data-embed", "1");
    else this.shellEl.removeAttribute("data-embed");

    if (this.lockedIde) this.shellEl.setAttribute("data-locked-ide", this.lockedIde);
    else this.shellEl.removeAttribute("data-locked-ide");

    if (this.hideMockups) this.shellEl.setAttribute("data-hide-mockups", "1");
    else this.shellEl.removeAttribute("data-hide-mockups");

    if (this.mcpAppMode) this.shellEl.setAttribute("data-mcp-app", "1");
    else this.shellEl.removeAttribute("data-mcp-app");

    this.syncCoverNav();
  }

  private activateCoverTarget(target: CoverPane): void {
    if (target === "mockups" && this.hideMockups) return;
    this.coverPane = target;
    if (target === "studio") {
      this.studioView.setCoverSubPane("topology");
      this.setView("studio", "studio");
    } else if (target === "feed") {
      this.studioView.setCoverSubPane("feed");
      this.setView("studio", "feed");
    } else {
      this.setView(target, target);
    }
  }

  private syncCoverNav(): void {
    const state = computeCoverNavState(this.coverPane, this.hideMockups);

    this.bottomNav.querySelectorAll?.<HTMLButtonElement>("[data-cover-target]").forEach((btn) => {
      const target = btn.dataset.coverTarget as CoverPane | undefined;
      const active = target === state.activePane;
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
      if (target === "mockups") {
        btn.hidden = this.hideMockups;
      }
    });

    this.coverMoreDialog.querySelectorAll?.<HTMLButtonElement>("[data-cover-target]").forEach((btn) => {
      const target = btn.dataset.coverTarget as CoverPane | undefined;
      const active = target === state.activePane;
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
      const tag = btn.querySelector<HTMLElement>(".cover-more-item-tag");
      if (tag) {
        tag.hidden = !active;
      }
      if (target === "mockups") {
        btn.hidden = this.hideMockups;
      }
    });

    if (state.overflowActive) {
      this.coverMoreTrigger.setAttribute("data-overflow-active", "true");
    } else {
      this.coverMoreTrigger.removeAttribute("data-overflow-active");
    }
    this.coverMoreTrigger.removeAttribute("aria-current");
    this.coverMoreTrigger.setAttribute("aria-label", state.moreAriaLabel);
    this.coverMoreBadge.hidden = !state.overflowActive;
  }

  private openCoverMoreSheet(): void {
    const dlg = this.coverMoreDialog;
    if (!dlg || dlg.open) return;
    this.pendingMoreSelectionFocusPanel = null;
    this.syncCoverNav();

    if (typeof dlg.showModal === "function") {
      try {
        dlg.showModal();
      } catch {
        dlg.setAttribute("open", "");
      }
    } else {
      dlg.setAttribute("open", "");
    }
    this.coverMoreTrigger.setAttribute("aria-expanded", "true");

    const activeRow = dlg.querySelector<HTMLButtonElement>(
      '.cover-more-item[aria-current="page"]:not([hidden])'
    );
    const firstRow = dlg.querySelector<HTMLButtonElement>(".cover-more-item:not([hidden])");
    (activeRow ?? firstRow)?.focus({ preventScroll: true });
  }

  private closeCoverMoreSheet(): void {
    const dlg = this.coverMoreDialog;
    if (!dlg) return;
    if (dlg.open && typeof dlg.close === "function") {
      try {
        dlg.close();
        return;
      } catch {
        // Fall through to attribute close
      }
    }
    if (dlg.hasAttribute("open")) {
      dlg.removeAttribute("open");
      this.handleCoverMoreClosed();
    }
  }

  private handleCoverMoreClosed(): void {
    this.coverMoreTrigger.setAttribute("aria-expanded", "false");
    const targetView = this.pendingMoreSelectionFocusPanel;
    this.pendingMoreSelectionFocusPanel = null;
    if (targetView) {
      this.panels[targetView]?.focus({ preventScroll: true });
      return;
    }
    if (this.coverMoreMediaQuery?.matches) {
      this.panels[this.activeView]?.focus({ preventScroll: true });
      return;
    }
    this.coverMoreTrigger.focus({ preventScroll: true });
  }

  private bindCoverNav(): void {
    this.bottomNav.querySelectorAll?.<HTMLButtonElement>("[data-cover-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.coverTarget as CoverPane | undefined;
        if (!target) return;
        this.activateCoverTarget(target);
      });
    });

    this.coverMoreTrigger.addEventListener("click", () => {
      this.openCoverMoreSheet();
    });

    const dlg = this.coverMoreDialog;
    dlg.querySelector?.("[data-cover-more-close]")?.addEventListener("click", () => {
      this.closeCoverMoreSheet();
    });

    dlg.querySelectorAll?.<HTMLButtonElement>("[data-cover-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.coverTarget as CoverPane | undefined;
        if (!target) return;
        if (target === "mockups" && this.hideMockups) return;
        this.pendingMoreSelectionFocusPanel = coverPaneToPrimaryView(target, this.hideMockups);
        this.activateCoverTarget(target);
        this.closeCoverMoreSheet();
      });
    });

    if (typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = dlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dlg.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e)) {
          this.closeCoverMoreSheet();
        }
        pressedOutside = false;
      });
    }

    dlg.addEventListener("close", () => {
      this.handleCoverMoreClosed();
    });

    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      const mql = window.matchMedia("(min-width: 640px)");
      const onChange = (e: MediaQueryListEvent) => {
        if (e.matches && this.coverMoreDialog?.open) {
          this.closeCoverMoreSheet();
        }
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
        this.coverMoreMediaQuery = mql;
        this.onCoverMoreMediaChange = onChange;
      }
    }
  }

  private setView(view: PrimaryView, explicitCover?: CoverPane): void {
    const allowedView = this.normalizeAllowedView(view);
    this.activeView = allowedView;
    this.coverPane =
      explicitCover ??
      (allowedView === "studio"
        ? this.studioView.getCoverSubPane() === "feed"
          ? "feed"
          : "studio"
        : allowedView);

    this.shellEl.setAttribute("data-active-view", allowedView);

    (Object.keys(this.panels) as PrimaryView[]).forEach((k) => {
      this.panels[k].hidden = k !== allowedView;
    });
    if (allowedView !== "mockups") {
      this.mockupsView.onDeactivate();
    }

    this.syncCoverNav();

    this.syncUrlState();
    this.refreshContextBar();
    this.refreshActiveSecondaryView();
  }

  private refreshActiveSecondaryView(): void {
    const ws = this.lockedWorkspace;
    if (this.activeView === "usage") {
      const deepLink = this.pendingUsageDeepLink ?? undefined;
      this.pendingUsageDeepLink = null;
      void this.usageView.load(this.selectedProject, ws, deepLink);
    } else if (this.activeView === "team") {
      void this.teamView.load(this.selectedProject, ws);
    } else if (this.activeView === "board") {
      void this.boardView.load(this.selectedProject, ws);
    } else if (this.activeView === "mockups" && !this.hideMockups) {
      const effectiveIde = this.lockedIde ?? (this.ideFilter !== "all" ? this.ideFilter : undefined);
      void this.mockupsView.load(
        this.selectedProject,
        this.selectedMockupId || undefined,
        ws,
        this.mockupSessionId || undefined,
        effectiveIde
      );
    } else if (this.activeView === "doctor") {
      void this.doctorView.load(this.selectedProject, ws);
    }
  }

  private getEmbedScope(): EmbedScope {
    return {
      embedMode: this.embedMode,
      lockedIde: this.lockedIde,
      lockedWorkspace: this.lockedWorkspace,
      mcpAppMode: this.mcpAppMode,
    };
  }

  private getContextState() {
    return {
      projects: this.projects,
      selectedProject: this.selectedProject,
      ideFilter: this.ideFilter,
      sessions: this.sessions,
      selectedSessionId: this.selectedSessionId,
      connection: this.connection,
      activeView: this.activeView,
      multiOnly: this.multiOnly,
      embedMode: this.embedMode,
      mcpAppMode: this.mcpAppMode,
      hideMockups: this.hideMockups,
      lockedIde: this.lockedIde,
      lockedWorkspace: this.lockedWorkspace,
      pendingPrompts: this.lastSnapshot?.pendingPrompts,
    };
  }

  private refreshContextBar(): void {
    this.contextBar.update(this.getContextState());
  }

  private mergeProjects(incoming?: RegisteredProject[]): void {
    if (!incoming || incoming.length === 0) return;
    const map = new Map<string, RegisteredProject>(this.projects.map((p) => [p.id, p]));
    for (const p of incoming) {
      if (p?.id) map.set(p.id, { ...map.get(p.id), ...p });
    }
    this.projects = Array.from(map.values());
    this.refreshContextBar();
  }

  private pickPreferredSession(sessions: DiscoveredSessionSummary[]): string {
    const preferred =
      sessions.find((s) => s.ide !== "mcp" && !s.sessionId.startsWith("mcp-")) ??
      sessions[0];
    return preferred?.sessionId ?? "";
  }

  private getTeamScopeKey(project?: string, workspace?: string): string {
    const proj = (project ?? this.selectedProject ?? "").trim();
    const ws = (workspace ?? this.lockedWorkspace ?? "").trim();
    return `${proj}::${ws}`;
  }

  private toTeamRosterRefs(entries: TeamRosterEntry[]): TeamRosterRef[] {
    return entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      role:
        entry.roleType &&
        entry.boardRole &&
        entry.roleType.toLowerCase() !== entry.boardRole.toLowerCase()
          ? `${entry.roleType} · ${entry.boardRole}`
          : entry.roleType || entry.boardRole || entry.description || "",
    }));
  }

  private ensureTeamRosterFallback(project?: string, workspace?: string): void {
    const key = this.getTeamScopeKey(project, workspace);
    if (this.cachedTeamFallback.has(key) || this.inflightTeamFallback.has(key)) {
      return;
    }
    const task = (async () => {
      try {
        const team = await fetchTeam({
          project,
          workspace: workspace || undefined,
        });
        const roster = this.toTeamRosterRefs(team.roster);
        const definitions = team.definitions ?? [];
        this.cachedTeamFallback.set(key, { roster, definitions });
        const curSnap = this.lastSnapshot;
        if (curSnap) {
          const curKey = this.getTeamScopeKey(
            curSnap.projectId || this.selectedProject,
            curSnap.workspacePath || this.lockedWorkspace
          );
          if (curKey === key && (!curSnap.teamRoster || curSnap.teamRoster.length === 0)) {
            this.studioView.setFallbackTeamRoster(roster, definitions);
          }
        }
      } catch {
        // Non-fatal: topology still groups by readable subagent slug
      } finally {
        this.inflightTeamFallback.delete(key);
      }
    })();
    this.inflightTeamFallback.set(key, task);
  }

  private handleIncomingSnapshot(snap: SessionSnapshot): void {
    if (snap.boardProjects) this.mergeProjects(snap.boardProjects);
    if (Array.isArray(snap.sessions)) {
      const prevSelected = this.selectedSessionId
        ? this.sessions.find((s) => s.sessionId === this.selectedSessionId)
        : undefined;
      this.sessions = snap.sessions;
      if (
        this.multiOnly &&
        prevSelected &&
        !this.sessions.some((s) => s.sessionId === prevSelected.sessionId)
      ) {
        this.sessions = [prevSelected, ...this.sessions];
      }
    }
    if (!this.selectedSessionId && snap.sessionId) {
      this.selectedSessionId = snap.sessionId;
      this.syncUrlState();
      if (this.stream.getSession() !== this.selectedSessionId) {
        this.stream.updateParams({
          session: this.selectedSessionId,
          ide: this.ideFilter,
          project: this.selectedProject,
          workspace: this.lockedWorkspace || undefined,
        });
      }
    } else if (
      this.selectedSessionId &&
      snap.sessionId &&
      snap.sessionId !== this.selectedSessionId
    ) {
      this.refreshContextBar();
      return;
    }
    this.lastSnapshot = snap;
    if (snap.workspaceStatus) {
      this.applyWorkspaceStatus(snap.workspaceStatus);
    }

    const scopeProject = snap.projectId || this.selectedProject;
    const scopeWorkspace = snap.workspacePath || this.lockedWorkspace || undefined;
    const scopeKey = this.getTeamScopeKey(scopeProject, scopeWorkspace);
    if (snap.teamRoster && snap.teamRoster.length > 0) {
      this.cachedTeamFallback.set(scopeKey, {
        roster: snap.teamRoster,
        definitions: snap.definitions ?? [],
      });
      this.studioView.setFallbackTeamRoster(snap.teamRoster, snap.definitions);
    } else {
      const cached = this.cachedTeamFallback.get(scopeKey);
      this.studioView.setFallbackTeamRoster(cached?.roster, cached?.definitions);
      if (!cached) {
        this.ensureTeamRosterFallback(scopeProject, scopeWorkspace);
      }
    }

    this.studioView.setSnapshot(snap);
    this.mockupsView.setLiveContext({
      snapshot: snap,
      sessions: this.sessions,
      connection: this.connection,
    });
    this.doctorView.notifyLiveSnapshot(snap);
    this.updateDocumentTitleAlert(snap);
    this.refreshContextBar();
    this.processPendingOpenActions(snap);
  }

  private updateDocumentTitleAlert(snap: SessionSnapshot): void {
    if (typeof document === "undefined") return;
    const prompts = snap.pendingPrompts ?? [];
    const hasApproval =
      prompts.some((p) => p.kind === "approval") ||
      snap.waitingOn === "tool_approval";
    const hasQuestion =
      prompts.some((p) => p.kind === "question") ||
      snap.waitingOn === "user";
    if (hasApproval) {
      document.title = `(!) Approval Needed — ${this.baseDocumentTitle}`;
    } else if (hasQuestion) {
      document.title = `(?) Needs Input — ${this.baseDocumentTitle}`;
    } else {
      document.title = this.baseDocumentTitle;
    }
  }

  private bindHostFocusMessages(): void {
    if (typeof window === "undefined") return;
    window.addEventListener("message", (event: MessageEvent) => {
      if (!isTrustedHostParentEvent(event)) {
        return;
      }
      const data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const rec = data as Record<string, unknown>;

      if (rec.type === "agentStudio:hostReady") {
        if (this.embedMode) {
          postToHostParent({ type: "agentStudio:frameReady" });
        }
        return;
      }

      if (rec.type === "agentStudio:authToken") {
        if (this.embedMode) {
          postToHostParent({ type: "agentStudio:frameReady" });
        }
        const incoming = typeof rec.token === "string" ? rec.token.trim() : "";
        if (incoming) {
          if (this.embedAuthTimer !== null) {
            window.clearTimeout(this.embedAuthTimer);
            this.embedAuthTimer = null;
          }
          const wasWaitingOrLocked =
            this.awaitingAuth ||
            !getStudioAuthToken() ||
            Boolean(this.unlockDialog?.open || this.unlockDialog?.hasAttribute("open"));
          setStudioAuthToken(incoming);
          this.closeUnlockModal();
          if (wasWaitingOrLocked) {
            void this.bootstrap();
          }
        }
        return;
      }

      if (rec.type === "agentStudio:replyResult") {
        const reqId = typeof rec.requestId === "string" ? rec.requestId : "";
        const resolver = reqId ? this.pendingReplyResolvers.get(reqId) : undefined;
        if (resolver) {
          this.pendingReplyResolvers.delete(reqId);
          resolver({
            ok: Boolean(rec.ok),
            mode: typeof rec.mode === "string" ? rec.mode : undefined,
            message: typeof rec.message === "string" ? rec.message : undefined,
          });
        }
        return;
      }

      if (rec.type === "agentStudio:focusNativeChatResult") {
        const reqId = typeof rec.requestId === "string" ? rec.requestId : "";
        const resolver = reqId
          ? this.pendingFocusChatResolvers.get(reqId)
          : undefined;
        if (resolver) {
          this.pendingFocusChatResolvers.delete(reqId);
          const mode: FocusNativeChatResult["mode"] =
            rec.mode === "focused" ||
            rec.mode === "unavailable" ||
            rec.mode === "error"
              ? rec.mode
              : Boolean(rec.ok)
                ? "focused"
                : "error";
          resolver({
            ok: Boolean(rec.ok),
            mode,
            message:
              typeof rec.message === "string" && rec.message
                ? rec.message
                : Boolean(rec.ok)
                  ? "Focused native IDE Chat."
                  : "Unable to focus native IDE Chat.",
          });
        }
        return;
      }

      if (rec.type === "agentStudio:initWorkspaceResult") {
        if (rec.ok === true) {
          const nextStatus = normalizeWorkspaceSetupStatus(rec.status);
          void this.handleWorkspaceLifecycleChanged(nextStatus);
        }
        return;
      }

      if (rec.type === "agentStudio:workspaceChanged") {
        const nextStatus = normalizeWorkspaceSetupStatus(rec.status);
        void this.handleWorkspaceLifecycleChanged(nextStatus);
        return;
      }

      if (!this.embedMode) return;
      if (rec.type !== "agentStudio:focusSession") return;

      const nextSession =
        typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
      const openWaiting = Boolean(rec.openWaiting);

      if (openWaiting) {
        this.pendingOpenWaiting = true;
      }

      if (this.activeView !== "studio") {
        this.setView("studio");
      }

      const sessionChanged = Boolean(nextSession && nextSession !== this.selectedSessionId);
      if (sessionChanged) {
        this.selectedSessionId = nextSession;
        this.syncUrlState();
        this.refreshContextBar();
        this.stream.updateParams({
          session: this.selectedSessionId,
          ide: this.ideFilter,
          project: this.selectedProject,
          workspace: this.lockedWorkspace || undefined,
        });
        void this.loadCurrentSnapshot();
        return;
      }

      if (this.lastSnapshot) {
        this.processPendingOpenActions(this.lastSnapshot);
      } else {
        void this.loadCurrentSnapshot();
      }
    });
  }

  private processPendingOpenActions(snap: SessionSnapshot): void {
    if (this.pendingOpenWaiting) {
      const firstWaitingAgentId =
        snap.pendingPrompts?.[0]?.agentId ??
        snap.agents.find((a) => Boolean(a.pendingPrompt))?.id;
      if (firstWaitingAgentId) {
        this.pendingOpenWaiting = false;
        if (this.activeView !== "studio") {
          this.setView("studio");
        }
        this.studioView.openWaitingMessages(firstWaitingAgentId);
      } else if (snap.sessionId && snap.agents.length > 0) {
        this.pendingOpenWaiting = false;
      }
    }
  }

  public getReplyCapabilities(): ReplyCapabilities {
    if (this.mcpAppMode && this.mcpReplyCapabilitiesGetter) {
      return this.mcpReplyCapabilitiesGetter();
    }
    return {
      canSendMessage: false,
      isMcpApp: this.mcpAppMode,
      isEmbed: this.embedMode,
    };
  }

  public async cancelPendingPromptFromUi(
    promptId: string,
    reason?: string
  ): Promise<ReplyToHostResult> {
    const cleanId = promptId.trim();
    if (!cleanId) {
      return {
        ok: false,
        mode: "error",
        message: "Missing prompt ID.",
      };
    }
    const res = await cancelPendingPrompt(cleanId, reason);
    if (res.ok) {
      if (this.mcpAppMode) {
        void this.loadCurrentSnapshot();
      }
      return {
        ok: true,
        mode: "canceled",
        status: res.status ?? "canceled",
        message: "Canceled — agent unblocked",
      };
    }
    if (res.conflict) {
      if (this.mcpAppMode) {
        void this.loadCurrentSnapshot();
      }
      return {
        ok: false,
        mode: "error",
        conflict: true,
        status: res.status,
        message: res.error || "Already resolved",
      };
    }
    return {
      ok: false,
      mode: "error",
      status: res.status,
      message: res.error || "Failed to cancel prompt.",
    };
  }

  public async sendReplyToHost(
    req: ReplyToHostRequest
  ): Promise<ReplyToHostResult> {
    const text = req.text.trim();
    if (!text) {
      return {
        ok: false,
        mode: "error",
        message: "Please select an option or enter a reply first.",
      };
    }

    if (req.directReply === true) {
      const promptId = (req.promptId ?? "").trim();
      if (!promptId) {
        return {
          ok: false,
          mode: "error",
          message: "Missing prompt ID for direct reply.",
        };
      }
      const res = await answerPendingPrompt(promptId, {
        answerText: text,
        answers: req.answers,
      });
      if (res.ok) {
        if (this.mcpAppMode) {
          void this.loadCurrentSnapshot();
        }
        return {
          ok: true,
          mode: "answered",
          status: res.status ?? "answered",
          message: "Answer sent.",
        };
      }
      if (res.conflict) {
        if (this.mcpAppMode) {
          void this.loadCurrentSnapshot();
        }
        return {
          ok: false,
          mode: "error",
          conflict: true,
          status: res.status,
          message: res.error || "Already resolved",
        };
      }
      return {
        ok: false,
        mode: "error",
        status: res.status,
        message: res.error || "Failed to send answer.",
      };
    }

    if (this.mcpAppMode && this.mcpReplyHandler) {
      return this.mcpReplyHandler({
        ...req,
        sessionId: req.sessionId || this.selectedSessionId || undefined,
        text,
      });
    }

    if (
      this.embedMode &&
      typeof window !== "undefined" &&
      window.parent !== window
    ) {
      const requestId = `reply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const bridgeRes = await new Promise<{
        ok?: boolean;
        mode?: string;
        message?: string;
      } | null>((resolve) => {
        let settled = false;
        const settle = (res: { ok?: boolean; mode?: string; message?: string } | null) => {
          if (settled) return;
          settled = true;
          this.pendingReplyResolvers.delete(requestId);
          window.clearTimeout(timer);
          resolve(res);
        };
        const timer = window.setTimeout(() => {
          settle(null);
        }, 4000);

        this.pendingReplyResolvers.set(requestId, settle);
        postToHostParent({
          type: "agentStudio:replyToAgent",
          requestId,
          sessionId: req.sessionId || this.selectedSessionId || "",
          agentId: req.agentId,
          promptId: req.promptId,
          text,
          blockingToolCall: req.blockingToolCall,
        });
      });

      if (bridgeRes && bridgeRes.ok) {
        const mode: ReplyToHostResult["mode"] =
          bridgeRes.mode === "sent" ||
          bridgeRes.mode === "prefilled" ||
          bridgeRes.mode === "copied" ||
          bridgeRes.mode === "focused_copied"
            ? bridgeRes.mode
            : req.blockingToolCall
              ? "focused_copied"
              : "prefilled";
        return {
          ok: true,
          mode,
          message:
            bridgeRes.message ||
            (req.blockingToolCall
              ? "Copied & focused IDE — paste to confirm prompt."
              : "Prefilled in IDE chat."),
        };
      }
    }

    const copied = await copyTextSafe(text);
    return {
      ok: copied,
      mode: "copied",
      message: copied
        ? "Copied answer — paste into your IDE prompt to respond."
        : "Copy failed — please select and copy your answer manually.",
    };
  }

  private async focusNativeChat(
    sessionId?: string
  ): Promise<FocusNativeChatResult> {
    if (
      this.embedMode &&
      typeof window !== "undefined" &&
      window.parent &&
      window.parent !== window
    ) {
      const requestId = `focus-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const bridgeRes = await new Promise<FocusNativeChatResult | null>(
        (resolve) => {
          let settled = false;
          const settle = (res: FocusNativeChatResult | null) => {
            if (settled) return;
            settled = true;
            this.pendingFocusChatResolvers.delete(requestId);
            window.clearTimeout(timer);
            resolve(res);
          };
          const timer = window.setTimeout(() => {
            settle(null);
          }, 3000);

          this.pendingFocusChatResolvers.set(requestId, settle);
          postToHostParent({
            type: "agentStudio:focusNativeChat",
            requestId,
            sessionId: sessionId || this.selectedSessionId || "",
          });
        }
      );

      if (bridgeRes) {
        return bridgeRes;
      }
      return {
        ok: false,
        mode: "error",
        message:
          "Timed out focusing VS Code Chat — switch to the native Chat panel manually.",
      };
    }

    return {
      ok: false,
      mode: "unavailable",
      message:
        "Switch to your IDE's native Chat panel to review and confirm the pending prompt.",
    };
  }

  private collectFeedbackDiagnostics(): FeedbackDiagnostics {
    const snap = this.lastSnapshot;
    const aiAgents = snap?.agents.filter((a) => (a.nodeType ?? "agent") === "agent") ?? [];
    const peakAgent =
      (snap?.usage?.peakContextAgentId
        ? aiAgents.find((a) => a.id === snap.usage?.peakContextAgentId)
        : undefined) ??
      aiAgents.find((a) => a.usage?.model || a.model) ??
      aiAgents[0];

    const ide =
      snap?.ide ??
      this.lockedIde ??
      (this.ideFilter !== "all" ? this.ideFilter : "unknown");

    const model =
      peakAgent?.usage?.model ??
      peakAgent?.model ??
      snap?.usage?.models?.[0]?.model;

    return {
      appVersion: typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0",
      ide,
      model: model && model !== "unknown" ? model : undefined,
      contextTokens: peakAgent?.usage?.contextTokens,
      contextWindow: peakAgent?.usage?.contextWindow,
      contextPercent: snap?.usage?.peakContextPercent ?? peakAgent?.usage?.contextPercent,
      agentCount: aiAgents.length > 0 ? aiAgents.length : undefined,
      eventCount: snap?.counters?.totalEvents ?? snap?.events.length,
      embedMode: this.embedMode,
    };
  }

  private openFeedbackDialog(): void {
    this.feedbackDialog.setRuntimeScope({
      embedMode: this.embedMode,
      mcpAppMode: this.mcpAppMode,
    });
    this.feedbackDialog.open(this.collectFeedbackDiagnostics());
  }

  private async refreshSessions(): Promise<void> {
    try {
      const prevSelected = this.selectedSessionId
        ? this.sessions.find((s) => s.sessionId === this.selectedSessionId)
        : undefined;
      const res = await fetchSessions({
        ide: this.ideFilter,
        project: this.selectedProject,
        workspace: this.lockedWorkspace || undefined,
        multiOnly: this.multiOnly,
      });
      this.sessions = res.sessions;
      if (
        this.multiOnly &&
        prevSelected &&
        !this.sessions.some((s) => s.sessionId === prevSelected.sessionId)
      ) {
        this.sessions = [prevSelected, ...this.sessions];
      }
      this.mergeProjects(res.projects);
      if (
        !this.selectedSessionId ||
        (!this.multiOnly &&
          this.sessions.length > 0 &&
          !this.sessions.some((s) => s.sessionId === this.selectedSessionId))
      ) {
        this.selectedSessionId = this.pickPreferredSession(this.sessions);
        if (this.selectedSessionId) {
          this.syncUrlState();
        }
      }
      this.refreshContextBar();
      this.mockupsView.setLiveContext({
        sessions: this.sessions,
        connection: this.connection,
      });
    } catch {
      // Server/host may be temporarily busy; stream/poller handles reconnect status
    }
  }

  private async loadCurrentSnapshot(): Promise<void> {
    try {
      const snap = await fetchState({
        session: this.selectedSessionId,
        ide: this.ideFilter,
        project: this.selectedProject,
        workspace: this.lockedWorkspace || undefined,
      });
      this.handleIncomingSnapshot(snap);
    } catch {
      // Handled by connection pill
    }
  }

  private async refreshSessionsAndState(): Promise<void> {
    await this.refreshSessions();
    this.stream.updateParams({
      session: this.selectedSessionId,
      ide: this.ideFilter,
      project: this.selectedProject,
      workspace: this.lockedWorkspace || undefined,
    });
    await this.loadCurrentSnapshot();
  }

  private applyWorkspaceStatus(status: WorkspaceSetupStatus | null): void {
    this.workspaceStatus = status;
    this.studioView.setWorkspaceStatus(status);
  }

  private async refreshWorkspaceStatus(): Promise<void> {
    if (!this.lockedWorkspace && !this.selectedProject && !this.embedMode) {
      // In standalone mode with All Projects selected, check only if a workspace is scoped or current cwd status is returned
    }
    try {
      const wsStatus = await fetchWorkspaceStatus({
        project: this.selectedProject || undefined,
        workspace: this.lockedWorkspace || undefined,
      });
      this.applyWorkspaceStatus(wsStatus);
    } catch {
      // Non-fatal if server is offline
    }
  }

  private async handleWorkspaceLifecycleChanged(
    nextStatus?: WorkspaceSetupStatus
  ): Promise<void> {
    this.cachedTeamFallback.clear();
    if (nextStatus) {
      this.applyWorkspaceStatus(nextStatus);
      if (nextStatus.configured && nextStatus.projectId && !this.embedMode) {
        this.mergeProjects([
          {
            id: nextStatus.projectId,
            title: nextStatus.projectTitle ?? nextStatus.projectId,
            rootPath: nextStatus.workspaceRoot,
            boardPath: nextStatus.boardPath,
          },
        ]);
      }
    } else {
      await this.refreshWorkspaceStatus();
    }

    await Promise.allSettled([
      this.refreshSessions(),
      this.loadCurrentSnapshot(),
    ]);
    this.refreshActiveSecondaryView();
  }

  private async bootstrap(): Promise<void> {
    const seq = ++this.bootstrapSeq;

    // In MCP App mode, keep initial calls lean (max 2 concurrent) — loadCurrentSnapshot already returns sessions & boardProjects
    if (this.mcpAppMode) {
      await this.loadCurrentSnapshot();
      if (seq !== this.bootstrapSeq || this.disposed) return;
      if (!this.workspaceStatus) {
        void this.refreshWorkspaceStatus();
      }
      this.stream.updateParams({
        session: this.selectedSessionId,
        ide: this.ideFilter,
        project: this.selectedProject,
        workspace: this.lockedWorkspace || undefined,
      });
      this.stream.connect();
      this.refreshActiveSecondaryView();
      return;
    }

    if (!getStudioAuthToken()) {
      this.awaitingAuth = true;
      if (this.embedMode && typeof window !== "undefined" && window.parent !== window) {
        postToHostParent({ type: "agentStudio:authRequest" });
        if (this.embedAuthTimer === null) {
          this.embedAuthTimer = window.setTimeout(() => {
            this.embedAuthTimer = null;
            if (!this.disposed && !getStudioAuthToken()) {
              this.openUnlockModal();
            }
          }, 900);
        }
      } else {
        this.openUnlockModal();
      }
      return;
    }

    this.awaitingAuth = false;
    this.closeUnlockModal();

    const [, boardRes, wsRes] = await Promise.allSettled([
      this.refreshSessions(),
      fetchBoard({
        project: this.selectedProject || undefined,
        workspace: this.lockedWorkspace || undefined,
      }),
      fetchWorkspaceStatus({
        project: this.selectedProject || undefined,
        workspace: this.lockedWorkspace || undefined,
      }),
    ]);

    if (seq !== this.bootstrapSeq || this.disposed || !getStudioAuthToken()) {
      return;
    }

    if (wsRes.status === "fulfilled") {
      this.applyWorkspaceStatus(wsRes.value);
    }

    if (boardRes.status === "fulfilled") {
      if (boardRes.value.workspaceStatus && wsRes.status !== "fulfilled") {
        this.applyWorkspaceStatus(boardRes.value.workspaceStatus);
      }
      if (boardRes.value.projects) this.mergeProjects(boardRes.value.projects);
      else if (boardRes.value.project) {
        this.mergeProjects([{ id: boardRes.value.project, title: boardRes.value.project }]);
      }
    }

    await this.loadCurrentSnapshot();
    if (seq !== this.bootstrapSeq || this.disposed || !getStudioAuthToken()) {
      return;
    }
    this.stream.updateParams({
      session: this.selectedSessionId,
      ide: this.ideFilter,
      project: this.selectedProject,
      workspace: this.lockedWorkspace || undefined,
    });
    this.stream.connect();
    this.refreshActiveSecondaryView();
  }

  private restoreFromUrl(): void {
    let sp: URLSearchParams;
    try {
      sp = new URLSearchParams(window.location.search);
    } catch {
      return;
    }
    const embedRaw = (sp.get("embed") ?? "").trim().toLowerCase();
    this.embedMode = this.embedMode || embedRaw === "1" || embedRaw === "true";
    if (parseHideMockupsParam(sp.get("hideMockups"))) {
      this.hideMockups = true;
    }

    const v = (sp.get("tab") ?? sp.get("view")) as PrimaryView | null;
    const rawP = (sp.get("project") ?? "").trim();
    const p = rawP === "*" ? "" : rawP;
    const ws = (sp.get("workspace") ?? "").trim();
    const ide = (sp.get("ide") ?? "").trim() as IdeFilter;
    const sess = (sp.get("session") ?? "").trim();
    const mk = (sp.get("mockup") ?? sp.get("mockupId") ?? "").trim();
    const openWaiting = sp.get("openWaiting");

    if (p) this.selectedProject = p;
    if (ws) this.lockedWorkspace = ws;
    if (mk) this.selectedMockupId = mk;
    if (openWaiting === "1" || openWaiting === "true") {
      this.pendingOpenWaiting = true;
    }

    if (ide === "antigravity" || ide === "claude-code" || ide === "copilot-vscode") {
      this.ideFilter = ide;
      if (this.embedMode) this.lockedIde = ide;
    } else if (ide === "all" && !this.embedMode) {
      this.ideFilter = "all";
    }

    if (sess) {
      this.selectedSessionId = sess;
      this.mockupSessionId = sess;
    }

    this.applyShellAttributes();
    this.propagateEmbedScope();
    this.refreshContextBar();

    if (
      v === "studio" ||
      v === "usage" ||
      v === "team" ||
      v === "board" ||
      v === "mockups" ||
      v === "doctor"
    ) {
      this.setView(v);
    }
  }

  private syncUrlState(): void {
    if (this.mcpAppMode) return;
    try {
      const sp = new URLSearchParams();
      if (this.embedMode) sp.set("embed", "1");
      if (this.hideMockups) sp.set("hideMockups", "1");
      if (this.activeView !== "studio") sp.set("view", this.activeView);
      if (this.selectedProject) sp.set("project", this.selectedProject);
      if (this.lockedWorkspace) sp.set("workspace", this.lockedWorkspace);
      const effectiveIde = this.lockedIde ?? this.ideFilter;
      if (effectiveIde !== "all") sp.set("ide", effectiveIde);
      if (this.activeView === "mockups" && this.selectedMockupId) {
        sp.set("mockup", this.selectedMockupId);
        if (this.mockupSessionId) sp.set("session", this.mockupSessionId);
      } else if (this.selectedSessionId) {
        sp.set("session", this.selectedSessionId);
      }
      const qs = sp.toString();
      const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
      window.history.replaceState(null, "", nextUrl);
    } catch {
      // Ignore SecurityError in sandboxed/opaque-origin iframes
    }
  }
}
