import { fetchSessionMediaBlobUrl, revokeSessionMediaCache } from "../api.js";
import { ActivityFeed } from "../components/ActivityFeed.js";
import { extractExecutionSteps } from "../state/executionSteps.js";
import { BehindResponseDrawer } from "../components/BehindResponseDrawer.js";
import { CommReaderModal } from "../components/CommReaderModal.js";
import { MediaLightbox } from "../components/MediaLightbox.js";
import { PayloadInspector } from "../components/PayloadInspector.js";
import { TimelineScrubber } from "../components/TimelineScrubber.js";
import { TopologySvg } from "../components/TopologySvg.js";
import { mountWorkspaceOnboardingBanner } from "../components/WorkspaceOnboardingCard.js";
import { createSnapshotMemoizer } from "../state/snapshot.js";
import { buildTopologyModel } from "../state/topologyGrouping.js";
import {
  attachStudioWorkspaceResizers,
  type PanelResizerHandle,
} from "../utils/panelResizer.js";
import type {
  AgentNodeSnapshot,
  EmbedScope,
  FocusNativeChatResult,
  NormalizedEvent,
  ReplyCapabilities,
  ReplyToHostRequest,
  ReplyToHostResult,
  SessionSnapshot,
  TeamDefinitionEntry,
  TeamRosterRef,
  WorkspaceSetupStatus,
} from "../types.js";

export interface LiveStudioCallbacks {
  onCoverSubPaneChange?: (pane: "topology" | "feed") => void;
  getReplyCapabilities?: () => ReplyCapabilities;
  onReplyToHost?: (req: ReplyToHostRequest) => Promise<ReplyToHostResult>;
  onFocusNativeChat?: (sessionId?: string) => Promise<FocusNativeChatResult>;
  onCancelPrompt?: (promptId: string, reason?: string) => Promise<ReplyToHostResult>;
  onWorkspaceConfigured?: (status: WorkspaceSetupStatus) => void | Promise<void>;
  onOpenSetupDetails?: () => void;
}

export class LiveStudioView {
  private root: HTMLElement;
  private cb: LiveStudioCallbacks;
  private topology: TopologySvg;
  private feed: ActivityFeed;
  private inspector: PayloadInspector;
  private scrubber: TimelineScrubber;
  private readerModal: CommReaderModal;
  private lightbox: MediaLightbox;
  private behindDrawer: BehindResponseDrawer;
  private studioResizers: PanelResizerHandle;
  private workspaceEl: HTMLElement;
  private inspectorSlotEl: HTMLElement;
  private onboardingSlotEl: HTMLElement;

  private snapshot: SessionSnapshot | null = null;
  private snapshotMemoizer = createSnapshotMemoizer();
  private pendingScrubRafId: number | null = null;
  private pendingScrubAnimate = false;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private dismissedBannerKey: string | null = null;
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
  };
  private fallbackTeamRoster: TeamRosterRef[] | undefined = undefined;
  private fallbackDefinitions: TeamDefinitionEntry[] | undefined = undefined;
  private agentLabelMap: Map<string, string> = new Map();
  private selectedAgentId: string | null = null;
  private selectedEventId: string | null = null;
  private allowInspectorInUsage = false;
  private lastAnimatedEventId: string | null = null;
  private coverSubPane: "topology" | "feed" = "topology";

  constructor(root: HTMLElement, cb: LiveStudioCallbacks = {}) {
    this.root = root;
    this.cb = cb;
    this.root.innerHTML = `
      <div class="studio-onboarding-slot" data-studio-onboarding-slot hidden></div>
      <div class="studio-workspace" data-studio-workspace data-cover-pane="topology">
        <section class="card pane-topology" data-pane-topology aria-label="Topology mesh"></section>
        <div class="panel-resizer" data-resizer="studio-main"><span class="panel-resizer-pill" aria-hidden="true"></span></div>
        <section class="card pane-stream" data-pane-stream aria-label="Activity stream and payload inspector">
          <div class="stream-feed-slot" data-feed-slot></div>
          <div class="stream-inspector-slot" data-inspector-slot></div>
        </section>
        <div class="panel-resizer" data-resizer="studio-behind" hidden><span class="panel-resizer-pill" aria-hidden="true"></span></div>
        <div class="behind-drawer-backdrop" data-behind-backdrop hidden></div>
        <aside class="inspector-pane" id="behindResponseDrawer" data-behind-drawer hidden></aside>
      </div>
      <section class="timeline-deck" data-timeline-bar role="region" aria-label="Enhanced session timeline"></section>
    `;

    this.onboardingSlotEl = this.root.querySelector("[data-studio-onboarding-slot]") as HTMLElement;
    this.workspaceEl = this.root.querySelector("[data-studio-workspace]") as HTMLElement;
    const topoEl = this.root.querySelector("[data-pane-topology]") as HTMLElement;
    const streamEl = this.root.querySelector("[data-pane-stream]") as HTMLElement;
    const mainResizerEl = this.root.querySelector('[data-resizer="studio-main"]') as HTMLElement;
    const behindResizerEl = this.root.querySelector('[data-resizer="studio-behind"]') as HTMLElement;
    const feedEl = this.root.querySelector("[data-feed-slot]") as HTMLElement;
    const inspEl = this.root.querySelector("[data-inspector-slot]") as HTMLElement;
    this.inspectorSlotEl = inspEl;
    const behindDrawerEl = this.root.querySelector("[data-behind-drawer]") as HTMLElement;
    const behindBackdropEl = this.root.querySelector("[data-behind-backdrop]") as HTMLElement;
    const tlEl = this.root.querySelector("[data-timeline-bar]") as HTMLElement;

    this.topology = new TopologySvg(topoEl, {
      onSelectAgent: (agentId) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
        this.selectedAgentId = agentId;
        this.allowInspectorInUsage = Boolean(agentId);
        this.feed.setAgentFilter(agentId);
        if (agentId) {
          this.selectedEventId = null;
          this.feed.setSelectedEvent(null);
          this.inspectCurrentAgent(agentId, this.isCoverScreen());
        } else {
          this.inspector.renderEmpty();
        }
        this.syncInspectorVisibility();
      },
      onSelectThread: (selection, opts) => {
        const opened = this.feed.openThread(selection, opts);
        if (opened && this.isCoverScreen()) {
          this.setCoverSubPane("feed");
          this.cb.onCoverSubPaneChange?.("feed");
        }
      },
      onJumpToEvent: (eventId, agentId, opts) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
        this.scrubber.setHighlightedEvent(eventId);
        if (opts?.scrub) {
          this.scrubToEvent(eventId);
        }
        this.feed.jumpToEvent(eventId, agentId);
        if (this.isCoverScreen()) {
          this.setCoverSubPane("feed");
          this.cb.onCoverSubPaneChange?.("feed");
        }
        this.syncInspectorVisibility();
      },
    });

    const embedMode = (() => {
      try {
        const v = new URLSearchParams(window.location.search).get("embed");
        return v === "1" || v === "true";
      } catch {
        return false;
      }
    })();

    const getSessionContext = () => {
      let sp: URLSearchParams | null = null;
      try {
        sp = new URLSearchParams(window.location.search);
      } catch {
        sp = null;
      }
      const snapIde =
        this.snapshot?.ide && this.snapshot.ide !== "unknown"
          ? this.snapshot.ide
          : undefined;
      const lockedIde = this.embedScope.lockedIde || undefined;
      const lockedWorkspace = this.embedScope.lockedWorkspace?.trim() || undefined;
      return {
        sessionId: this.snapshot?.sessionId || sp?.get("session") || undefined,
        ide: lockedIde || snapIde || sp?.get("ide") || undefined,
        project: this.snapshot?.projectId || sp?.get("project") || undefined,
        workspace: lockedWorkspace || this.snapshot?.workspacePath || sp?.get("workspace") || undefined,
      };
    };

    this.readerModal = new CommReaderModal({
      embedMode,
      getSessionContext,
    });

    this.lightbox = new MediaLightbox({
      getSessionContext,
      onJumpToMessage: (eventId, mediaId) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
        if (typeof this.feed.jumpToMessage === "function") {
          this.feed.jumpToMessage(eventId, mediaId);
        } else {
          this.feed.jumpToEvent(eventId, undefined);
        }
        if (this.isCoverScreen()) {
          this.setCoverSubPane("feed");
          this.cb.onCoverSubPaneChange?.("feed");
        }
        this.syncInspectorVisibility();
      },
      resolveMediaUrl: (slide) => {
        const ctx = getSessionContext();
        const sessionId = ctx.sessionId?.trim() ?? "";
        if (!sessionId) {
          return Promise.resolve({
            ok: false,
            code: "MEDIA_BAD_REQUEST",
            error: "No active session",
          });
        }
        return fetchSessionMediaBlobUrl({
          sessionId,
          mediaId: slide.mediaId,
          versionTag: slide.versionTag,
          ide: ctx.ide,
          project: ctx.project,
          workspace: ctx.workspace,
        });
      },
    });

    const getReplyCapabilities =
      this.cb.getReplyCapabilities ??
      (() => ({
        canSendMessage: false,
        isMcpApp: false,
        isEmbed: embedMode,
      }));
    const onReplyToHost =
      this.cb.onReplyToHost ??
      (async (req: ReplyToHostRequest): Promise<ReplyToHostResult> => ({
        ok: false,
        mode: "error",
        message: `Reply handler unavailable for ${req.agentId}`,
      }));

    this.behindDrawer = new BehindResponseDrawer({
      drawerEl: behindDrawerEl,
      backdropEl: behindBackdropEl,
      embedMode,
      mcpAppMode: getReplyCapabilities().isMcpApp,
      getSessionContext,
      onStepChange: (entry) => {
        this.feed.setInspectedEventId(entry.event.id);
        this.scrubber.setHighlightedEvent(entry.event.id);
      },
      onScrubToEvent: (ev) => {
        this.scrubToEvent(ev.id);
      },
      onClose: () => {
        this.workspaceEl.classList.remove("has-behind-drawer");
        this.syncInspectorVisibility();
        this.feed.setInspectedEventId(null);
        this.feed.setInspectedDraftAgentId?.(null);
        this.studioResizers.sync();
      },
    });

    this.feed = new ActivityFeed(feedEl, {
      embedMode,
      mcpAppMode: getReplyCapabilities().isMcpApp,
      getSessionContext,
      onSelectEvent: (ev) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
        this.selectedEventId = ev.id;
        this.scrubber.setHighlightedEvent(ev.id);
        if (this.feed.getFilter() === "messages") {
          this.inspector.closeModal();
          return;
        }
        this.allowInspectorInUsage = true;
        this.inspector.renderEvent(ev, {
          openSheet: this.isCoverScreen(),
          labelMap: this.agentLabelMap,
        });
        this.syncInspectorVisibility();
      },
      onScrubToEvent: (ev) => {
        this.scrubToEvent(ev.id);
      },
      onHighlightAgent: (agentId) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
        this.allowInspectorInUsage = false;
        this.selectedAgentId = agentId;
        this.selectedEventId = null;
        this.topology.setSelectedAgent(agentId);
        this.feed.setAgentFilter(agentId);
        this.feed.setSelectedEvent(null);
        this.inspector.closeModal();
        this.inspector.renderEmpty();
        this.syncInspectorVisibility();
      },
      onHoverStepAgent: (agentId) => {
        this.topology.setHighlightedAgent(agentId);
      },
      onSelectAgent: (agentId) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
        this.allowInspectorInUsage = true;
        this.selectedAgentId = agentId;
        this.selectedEventId = null;
        this.topology.setSelectedAgent(agentId);
        this.feed.setAgentFilter(agentId);
        this.feed.setSelectedEvent(null);
        this.inspectCurrentAgent(agentId, this.isCoverScreen());
        this.syncInspectorVisibility();
      },
      onOpenReader: (ev) => {
        this.selectedEventId = ev.id;
        this.feed.setSelectedEvent(ev.id);
        this.readerModal.open(ev, { labelMap: this.agentLabelMap });
      },
      onOpenLightbox: (ledger, mediaId, bubbleEventId) => {
        this.lightbox.openAsset(ledger, mediaId, bubbleEventId);
      },
      onOpenBehind: (entry, allWithBehind, triggerEl) => {
        if (
          this.behindDrawer.isOpen() &&
          this.behindDrawer.getCurrentEventId() === entry.event.id
        ) {
          this.behindDrawer.close(true);
          return;
        }
        this.selectedEventId = null;
        this.feed.setSelectedEvent(null);
        if (this.selectedAgentId) {
          this.selectedAgentId = null;
          this.topology.setSelectedAgent(null);
          this.feed.setAgentFilter(null);
        }
        this.inspector.renderEmpty();
        this.workspaceEl.classList.add("has-behind-drawer");
        this.feed.setInspectedEventId(entry.event.id);
        this.scrubber.setHighlightedEvent(entry.event.id);
        this.behindDrawer.open(entry, allWithBehind, triggerEl);
        this.syncInspectorVisibility();
        this.studioResizers.sync();
      },
      onOpenDraftBehind: (draft, allDrafts, triggerEl, nowMs) => {
        if (
          this.behindDrawer.isOpen() &&
          this.behindDrawer.getCurrentDraftAgentId?.() === draft.agentId
        ) {
          this.behindDrawer.close(true);
          return;
        }
        this.selectedEventId = null;
        this.feed.setSelectedEvent(null);
        if (this.selectedAgentId) {
          this.selectedAgentId = null;
          this.topology.setSelectedAgent(null);
          this.feed.setAgentFilter(null);
        }
        this.inspector.renderEmpty();
        this.workspaceEl.classList.add("has-behind-drawer");
        this.feed.setInspectedDraftAgentId?.(draft.agentId);
        this.behindDrawer.openDraft?.(draft, allDrafts, triggerEl, nowMs);
        this.syncInspectorVisibility();
        this.studioResizers.sync();
      },
      onWorkingDraftTick: (nowMs) => {
        if (this.behindDrawer.isOpen()) {
          this.behindDrawer.tickDraftTimer?.(nowMs);
        }
      },
      onThreadChange: (threadKey) => {
        this.topology.setActiveThreadKey(threadKey);
        if (threadKey === null && this.behindDrawer.isOpen()) {
          this.behindDrawer.close(false);
        }
      },
      onFilterChange: (filter) => {
        if (filter === "messages") {
          this.allowInspectorInUsage = false;
          this.inspector.closeModal();
        } else if (filter === "usage") {
          this.allowInspectorInUsage = false;
          this.inspector.closeModal();
          this.inspector.renderEmpty();
        } else {
          this.allowInspectorInUsage = false;
          if (this.selectedAgentId) {
            this.inspectCurrentAgent(this.selectedAgentId, false);
          } else if (this.selectedEventId && this.snapshot) {
            const selEv = this.snapshot.events.find((e) => e.id === this.selectedEventId);
            if (selEv) {
              this.inspector.renderEvent(selEv, {
                openSheet: false,
                labelMap: this.agentLabelMap,
              });
            }
          }
        }
        this.syncInspectorVisibility();
      },
      onCoverBackToTopology: () => {
        this.setCoverSubPane("topology");
        this.cb.onCoverSubPaneChange?.("topology");
      },
      getReplyCapabilities,
      onReplyToHost,
      onFocusNativeChat: this.cb.onFocusNativeChat,
      onCancelPrompt: this.cb.onCancelPrompt,
    });

    this.inspector = new PayloadInspector(inspEl, {
      getSessionContext,
      onScrubToEvent: (ev) => {
        this.scrubToEvent(ev.id);
      },
      onClose: () => {
        this.allowInspectorInUsage = false;
        this.selectedEventId = null;
        this.scrubber.setHighlightedEvent(null);
        this.feed.setSelectedEvent(null);
        if (this.selectedAgentId) {
          this.selectedAgentId = null;
          this.topology.setSelectedAgent(null);
          this.feed.setAgentFilter(null);
        }
        this.syncInspectorVisibility();
      },
      onOpenReader: (ev) => {
        this.readerModal.open(ev, { labelMap: this.agentLabelMap });
      },
      onOpenWaiting: (agentId) => {
        this.openWaitingMessages(agentId);
      },
    });

    this.scrubber = new TimelineScrubber(tlEl, {
      onCursorChange: (index, _liveTail, opts) => {
        const curEv =
          this.snapshot && index >= 0 ? this.snapshot.events[index] : undefined;
        this.inspector.setCursorEventId(curEv?.id ?? null);
        if (opts?.dragging) {
          this.pendingScrubAnimate = Boolean(opts.animateHead);
          if (this.pendingScrubRafId === null) {
            this.pendingScrubRafId = window.requestAnimationFrame(() => {
              this.pendingScrubRafId = null;
              this.renderFromCursor(this.pendingScrubAnimate);
            });
          }
          return;
        }
        if (this.pendingScrubRafId !== null) {
          window.cancelAnimationFrame(this.pendingScrubRafId);
          this.pendingScrubRafId = null;
        }
        this.renderFromCursor(opts?.animateHead ?? true);
      },
    });

    this.studioResizers = attachStudioWorkspaceResizers({
      workspace: this.workspaceEl,
      mainHandle: mainResizerEl,
      behindHandle: behindResizerEl,
      topologyPane: topoEl,
      streamPane: streamEl,
      behindPane: behindDrawerEl,
    });

    this.syncInspectorVisibility();
  }

  public syncInspectorVisibility(): void {
    const curFilter = this.feed.getFilter();
    const hide =
      curFilter === "messages" ||
      (curFilter === "usage" && !this.allowInspectorInUsage) ||
      this.behindDrawer.isOpen();
    this.inspectorSlotEl.hidden = hide;
  }

  public dispose(): void {
    if (this.pendingScrubRafId !== null) {
      window.cancelAnimationFrame(this.pendingScrubRafId);
      this.pendingScrubRafId = null;
    }
    this.snapshotMemoizer.clear();
    this.studioResizers.destroy();
    this.behindDrawer.dispose();
    this.feed.dispose();
    this.lightbox.destroy();
    revokeSessionMediaCache();
    this.readerModal.dispose();
    this.topology.dispose();
    this.inspector.dispose();
    this.scrubber.dispose();
  }

  public scrubToEvent(eventId: string): void {
    if (!eventId) return;
    if (this.isCoverScreen() && this.behindDrawer.isOpen()) {
      this.behindDrawer.close(false);
    }
    this.selectedAgentId = null;
    this.selectedEventId = eventId;
    this.feed.setSelectedEvent(eventId);
    this.scrubber.scrubToEvent(eventId);
  }

  public setRuntimeScope(scope: { embedMode?: boolean; mcpAppMode?: boolean }): void {
    this.behindDrawer.setRuntimeScope(scope);
    this.feed.setRuntimeScope(scope);
    this.scrubber.setRuntimeScope(scope);
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = { ...scope };
    this.renderOnboardingBanner();
  }

  public setWorkspaceStatus(status: WorkspaceSetupStatus | null): void {
    this.workspaceStatus = status;
    this.renderOnboardingBanner();
  }

  private renderOnboardingBanner(): void {
    const status = this.workspaceStatus;
    if (
      !status ||
      (status.state !== "unconfigured" && status.state !== "manifest_invalid")
    ) {
      this.onboardingSlotEl.hidden = true;
      this.onboardingSlotEl.innerHTML = "";
      return;
    }
    const key = `${status.workspaceRoot}:${status.state}`;
    if (this.dismissedBannerKey === key) {
      this.onboardingSlotEl.hidden = true;
      return;
    }
    this.onboardingSlotEl.hidden = false;
    mountWorkspaceOnboardingBanner(this.onboardingSlotEl, {
      status,
      embedScope: this.embedScope,
      onSetupComplete: async (nextStatus) => {
        this.workspaceStatus = nextStatus;
        this.renderOnboardingBanner();
        await this.cb.onWorkspaceConfigured?.(nextStatus);
      },
      onOpenSetupDetails: () => {
        this.cb.onOpenSetupDetails?.();
      },
      onDismissBanner: () => {
        this.dismissedBannerKey = key;
        this.onboardingSlotEl.hidden = true;
      },
    });
  }

  public openWaitingMessages(agentId?: string): boolean {
    if (this.behindDrawer.isOpen()) {
      this.behindDrawer.close(false);
    }
    const snap = this.snapshot;
    const targetAgentId =
      agentId ||
      snap?.pendingPrompts?.[0]?.agentId ||
      snap?.agents.find((a) => Boolean(a.pendingPrompt))?.id;
    this.feed.openMessagesForAgent(targetAgentId);
    if (this.isCoverScreen()) {
      this.setCoverSubPane("feed");
      this.cb.onCoverSubPaneChange?.("feed");
    }
    this.syncInspectorVisibility();
    return true;
  }

  private isCoverScreen(): boolean {
    return window.matchMedia("(max-width: 639px)").matches;
  }

  public setCoverSubPane(pane: "topology" | "feed"): void {
    this.coverSubPane = pane;
    const ws = this.root.querySelector("[data-studio-workspace]");
    ws?.setAttribute("data-cover-pane", pane);
    if (pane === "topology") {
      if (
        this.behindDrawer.isOpen() &&
        window.matchMedia("(max-width: 1020px) and (min-width: 640px)").matches
      ) {
        this.behindDrawer.close(false);
      }
      window.requestAnimationFrame(() => this.topology.refreshLayout());
    }
  }

  public getCoverSubPane(): "topology" | "feed" {
    return this.coverSubPane;
  }

  public setFallbackTeamRoster(
    roster?: TeamRosterRef[],
    definitions?: TeamDefinitionEntry[]
  ): void {
    this.fallbackTeamRoster = roster && roster.length > 0 ? roster : undefined;
    this.fallbackDefinitions =
      definitions && definitions.length > 0 ? definitions : undefined;
    if (
      this.snapshot &&
      (!this.snapshot.teamRoster || this.snapshot.teamRoster.length === 0)
    ) {
      this.renderFromCursor(false);
    }
  }

  public setSnapshot(next: SessionSnapshot): void {
    const prevSessionId = this.snapshot?.sessionId;
    const prevLastId = this.snapshot?.events[this.snapshot.events.length - 1]?.id;
    this.snapshot = next;

    if (prevSessionId && prevSessionId !== next.sessionId) {
      if (this.pendingScrubRafId !== null) {
        window.cancelAnimationFrame(this.pendingScrubRafId);
        this.pendingScrubRafId = null;
      }
      this.lightbox.close();
      revokeSessionMediaCache(prevSessionId);
      this.snapshotMemoizer.clear();
      this.allowInspectorInUsage = false;
      this.selectedAgentId = null;
      this.selectedEventId = null;
      this.lastAnimatedEventId = null;
      this.behindDrawer.resetSession();
      this.topology.resetSessionState();
      this.feed.setAgentFilter(null);
      this.feed.setSelectedEvent(null);
      this.feed.resetScroll();
      this.inspector.resetSession();
      this.inspector.renderEmpty();
      this.syncInspectorVisibility();
    }

    const baseLabelMap = this.buildLabelMap(next.agents, []);
    this.scrubber.updateSnapshotState({
      sessionId: next.sessionId,
      events: next.events,
      agents: next.agents,
      eventWindow: next.eventWindow,
      labelMap: baseLabelMap,
    });
    const curState = this.scrubber.getState();
    this.inspector.setCursorEventId(curState.cursorEventId);
    this.renderFromCursor(false);

    // Animate newly arrived live event packet
    const { liveTail } = curState;
    const newest = next.events[next.events.length - 1];
    if (liveTail && newest && newest.id !== prevLastId && newest.id !== this.lastAnimatedEventId) {
      this.lastAnimatedEventId = newest.id;
      this.topology.animatePacket(newest);
    }
  }

  private renderFromCursor(animateHead: boolean): void {
    const snap = this.snapshot;
    if (!snap) {
      this.topology.render([], []);
      this.feed.update([], []);
      return;
    }

    const events = snap.events;
    const { cursor, liveTail } = this.scrubber.getState();
    const isHistory = events.length > 0 && (!liveTail || cursor < events.length - 1);
    const effectiveTeamRoster =
      snap.teamRoster && snap.teamRoster.length > 0
        ? snap.teamRoster
        : this.fallbackTeamRoster;
    const effectiveDefinitions =
      snap.definitions && snap.definitions.length > 0
        ? snap.definitions
        : this.fallbackDefinitions;

    if (!isHistory && snap.agents.length > 0) {
      // Live tail: treat server roster (snap.agents) as authoritative; hydrate recentActions/thinkingEpoch from replay
      const reconstructed = this.snapshotMemoizer.resolve(events, events.length - 1, snap);
      const serverById = new Map(snap.agents.map((a) => [a.id, a]));
      const recById = new Map(reconstructed.agents.map((ra) => [ra.id, ra]));
      const mergedAgents = snap.agents.map((sa) => {
        const ra = recById.get(sa.id);
        return ra
          ? {
              ...ra,
              ...sa,
              recentActions: ra.recentActions?.length ? ra.recentActions : sa.recentActions,
              thinkingEpoch: ra.thinkingEpoch,
            }
          : sa;
      });
      this.agentLabelMap = this.buildLabelMap(mergedAgents, snap.agents);
      const edges =
        snap.edges.length > 0
          ? snap.edges
          : reconstructed.edges.filter(
              (e) => serverById.has(e.from) && serverById.has(e.to)
            );
      const topoMeta = {
        events,
        definitions: effectiveDefinitions,
        teamRoster: effectiveTeamRoster,
        labelMap: this.agentLabelMap,
        isLive: !isHistory && !snap.isCompleted,
      };
      const model = buildTopologyModel({
        agents: mergedAgents,
        edges,
        ...topoMeta,
      });
      this.topology.render(mergedAgents, edges, snap.counters, topoMeta);
      this.feed.update(
        events,
        snap.pendingPrompts ?? [],
        this.agentLabelMap,
        mergedAgents,
        snap.usage ?? reconstructed.usage,
        model.clusters,
        snap.sessionId,
        Boolean(snap.isCompleted),
        !isHistory
      );
    } else {
      const idx = events.length > 0 ? Math.max(0, Math.min(cursor, events.length - 1)) : -1;
      const reconstructed = this.snapshotMemoizer.resolve(events, idx, snap);
      this.agentLabelMap = this.buildLabelMap(reconstructed.agents, snap.agents);
      const slicedEvents: NormalizedEvent[] = idx >= 0 ? events.slice(0, idx + 1) : [];
      const topoMeta = {
        events: slicedEvents,
        definitions: effectiveDefinitions,
        teamRoster: effectiveTeamRoster,
        labelMap: this.agentLabelMap,
        isLive: !isHistory && !snap.isCompleted,
      };
      const model = buildTopologyModel({
        agents: reconstructed.agents,
        edges: reconstructed.edges,
        ...topoMeta,
      });
      this.topology.render(
        reconstructed.agents,
        reconstructed.edges,
        reconstructed.counters,
        topoMeta
      );
      this.feed.update(
        slicedEvents,
        // Live with an empty roster must still surface pending prompts (history scrubbing stays empty).
        isHistory ? [] : snap.pendingPrompts ?? [],
        this.agentLabelMap,
        reconstructed.agents,
        reconstructed.usage,
        model.clusters,
        snap.sessionId,
        Boolean(snap.isCompleted),
        !isHistory
      );
      if (animateHead && reconstructed.activeEvent) {
        this.topology.animatePacket(reconstructed.activeEvent);
      }
    }

    if (this.behindDrawer.isOpen()) {
      const draftAgentId = this.behindDrawer.getCurrentDraftAgentId?.();
      if (draftAgentId) {
        const activeDrafts = this.feed.getActiveWorkingDrafts?.() ?? [];
        if (activeDrafts.some((d) => d.agentId === draftAgentId)) {
          this.behindDrawer.refreshDrafts?.(activeDrafts, this.feed.getFrozenDraftNowMs?.());
        } else {
          const inspectable = this.feed.getBehindInspectableMessages();
          const morphedEntry = [...inspectable]
            .reverse()
            .find(
              (m) =>
                m.event.agentId === draftAgentId ||
                (m.event.kind !== "subagent_spawn" && m.runId === draftAgentId)
            );
          if (morphedEntry) {
            this.feed.setInspectedDraftAgentId?.(null);
            this.feed.setInspectedEventId(morphedEntry.event.id);
            this.behindDrawer.open(morphedEntry, inspectable);
          } else {
            this.behindDrawer.close(false);
          }
        }
      } else {
        this.behindDrawer.refreshEntries(this.feed.getBehindInspectableMessages());
      }
    }

    const curFilter = this.feed.getFilter();
    if (
      curFilter === "messages" ||
      (curFilter === "usage" && !this.allowInspectorInUsage)
    ) {
      this.inspector.closeModal();
    } else if (this.selectedEventId) {
      const selEv = snap.events.find((e) => e.id === this.selectedEventId);
      if (selEv) {
        this.inspector.renderEvent(selEv, {
          openSheet: false,
          labelMap: this.agentLabelMap,
        });
      }
    } else if (this.selectedAgentId) {
      this.inspectCurrentAgent(this.selectedAgentId, false);
    }
    this.syncInspectorVisibility();
  }

  private buildLabelMap(
    primary: AgentNodeSnapshot[],
    fallback: AgentNodeSnapshot[]
  ): Map<string, string> {
    const map = new Map<string, string>();
    for (const a of fallback) {
      if (a.id && a.label) map.set(a.id, a.label);
    }
    for (const a of primary) {
      if (a.id && a.label) map.set(a.id, a.label);
    }
    return map;
  }

  private resolveLiveAgent(agentId: string): AgentNodeSnapshot | undefined {
    const snap = this.snapshot;
    if (!snap) return undefined;
    const { cursor, liveTail } = this.scrubber.getState();
    const isHistory = snap.events.length > 0 && (!liveTail || cursor < snap.events.length - 1);
    const resolvedIdx =
      !isHistory && snap.events.length > 0 ? snap.events.length - 1 : cursor;
    const reconstructed = this.snapshotMemoizer.resolve(snap.events, resolvedIdx, snap);
    const recAgent = reconstructed.agents.find((a) => a.id === agentId);
    const srvAgent = snap.agents.find((a) => a.id === agentId);
    return !isHistory && snap.agents.length > 0
      ? srvAgent && recAgent
        ? {
            ...recAgent,
            ...srvAgent,
            recentActions: recAgent.recentActions?.length
              ? recAgent.recentActions
              : srvAgent.recentActions,
            thinkingEpoch: recAgent.thinkingEpoch,
          }
        : srvAgent
      : recAgent ?? srvAgent;
  }

  private inspectCurrentAgent(agentId: string, openSheet = false): void {
    const curFilter = this.feed.getFilter();
    if (
      curFilter === "messages" ||
      (curFilter === "usage" && !this.allowInspectorInUsage)
    ) {
      this.inspector.closeModal();
      return;
    }
    const snap = this.snapshot;
    if (!snap) return;
    const found = this.resolveLiveAgent(agentId);
    if (found) {
      const effectiveDefinitions =
        snap.definitions && snap.definitions.length > 0
          ? snap.definitions
          : this.fallbackDefinitions;
      const definition = this.findMatchingDefinition(found, effectiveDefinitions);
      const { cursor, liveTail } = this.scrubber.getState();
      const isHistory =
        snap.events.length > 0 && (!liveTail || cursor < snap.events.length - 1);
      const visibleEvents = isHistory
        ? snap.events.slice(0, Math.max(0, Math.min(cursor, snap.events.length - 1)) + 1)
        : snap.events;
      const executionSteps = extractExecutionSteps(visibleEvents, found.id, [found]);
      this.inspector.renderAgent(found, {
        openSheet,
        definition,
        labelMap: this.agentLabelMap,
        executionSteps,
        isLive: !isHistory && !snap.isCompleted,
      });
    }
  }

  private findMatchingDefinition(
    agent: AgentNodeSnapshot,
    defs?: TeamDefinitionEntry[]
  ): TeamDefinitionEntry | undefined {
    if (!defs || defs.length === 0) return undefined;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const stripPrefix = (s: string) => s.replace(/^[a-z]{2,4}-/, "");

    const targets = [
      norm(agent.id),
      stripPrefix(norm(agent.id)),
      norm(agent.label),
      stripPrefix(norm(agent.label)),
    ].filter(Boolean);

    if (agent.id === "root") targets.push("orchestrator");

    // Prefer definition matching the agent's IDE, then canonical, then any match
    const scored = defs
      .map((d) => {
        const dId = norm(d.id);
        const dStripped = stripPrefix(dId);
        const dName = norm(d.name);
        const exact = targets.some((t) => t === dId || t === dStripped || t === dName);
        if (!exact) return null;
        const ideBonus = d.source_ide === agent.ide ? 3 : d.source_ide === "canonical" ? 2 : 1;
        return { d, score: ideBonus };
      })
      .filter((x): x is { d: TeamDefinitionEntry; score: number } => x !== null)
      .sort((a, b) => b.score - a.score);

    return scored[0]?.d;
  }
}
