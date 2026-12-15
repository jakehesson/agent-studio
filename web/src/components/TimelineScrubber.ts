import {
  computeNextPlayDelayMs,
  computeTimelineFilterMatches,
  createInitialCursorState,
  createTimelineModelMemoizer,
  extractCursorAnchorMeta,
  indexFromNormalizedPos,
  jumpToTimelineTarget,
  reconcileCursorOnEventsUpdate,
  type TimelineAxisMode,
  type TimelineCursorState,
  type TimelineFilterResult,
  type TimelineJumpTarget,
  type TimelineKindFilter,
  type TimelineModel,
} from "../state/timelineModel.js";
import type { AgentNodeSnapshot, NormalizedEvent, SessionEventWindow } from "../types.js";
import { escHtml, fmtTimecode, formatActorName, trunc } from "../utils.js";
import { renderIcon } from "../utils/icons.js";
import { TimelineSwimlaneDrawer } from "./TimelineSwimlaneDrawer.js";

const TL_HOME_SVG = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5v11"/><path d="M14.5 5L8 10l6.5 5V5Z"/></svg>`;
const TL_PREV_SVG = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 5l-6 5 6 5V5Z"/></svg>`;
const TL_PLAY_SVG = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 4.8l9 5.2-9 5.2V4.8Z"/></svg>`;
const TL_PAUSE_SVG = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 5v10M13 5v10"/></svg>`;
const TL_NEXT_SVG = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4.5v11"/><path d="M5.5 5L12 10l-6.5 5V5Z"/></svg>`;

const DRAWER_OPEN_STORAGE_KEY = "agentStudio.timeline.drawerOpen";
const SPEEDS = [1, 2, 4] as const;

export interface ScrubberCallbacks {
  onCursorChange: (
    index: number,
    liveTail: boolean,
    opts?: { dragging?: boolean; animateHead?: boolean }
  ) => void;
}

export interface ScrubberUpdateInput {
  sessionId: string;
  events: NormalizedEvent[];
  agents?: AgentNodeSnapshot[];
  eventWindow?: SessionEventWindow;
  labelMap?: Map<string, string>;
}

function loadSavedDrawerOpen(): boolean | null {
  try {
    const raw = window.localStorage.getItem(DRAWER_OPEN_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage restrictions
  }
  return null;
}

function saveDrawerOpen(open: boolean): void {
  try {
    window.localStorage.setItem(DRAWER_OPEN_STORAGE_KEY, String(open));
  } catch {
    // Ignore storage restrictions
  }
}

export class TimelineScrubber {
  private root: HTMLElement;
  private cb: ScrubberCallbacks;
  private drawer: TimelineSwimlaneDrawer;
  private modelMemoizer = createTimelineModelMemoizer();

  private sessionId = "";
  private events: NormalizedEvent[] = [];
  private agents: AgentNodeSnapshot[] = [];
  private labelMap = new Map<string, string>();
  private cursorState: TimelineCursorState = createInitialCursorState("", []);

  private axis: TimelineAxisMode = "index";
  private compressGaps = true;
  private kindFilter: TimelineKindFilter = "all";
  private searchQuery = "";
  private highlightedEventId: string | null = null;
  private dismissedEvictionNotice: string | null = null;
  private dismissedErrorEventId: string | null = null;

  private playing = false;
  private speedIdx = 0;
  private playTimer: number | null = null;
  private dragging = false;

  private embedMode = false;
  private mcpAppMode = false;
  private isTightViewport = false;
  private miniCollapsed = false;
  private drawerOpen = false;
  private userOverrodeTightCollapse = false;

  private lastModel: TimelineModel;
  private lastTicksModel: TimelineModel | null = null;
  private lastFilterResult: TimelineFilterResult = {
    active: false,
    matchedSet: new Set<number>(),
    orderedMatches: [],
  };
  private lastAnnouncedLiveErrId: string | null = null;
  private lastAnnouncedEviction: string | null = null;

  private resizeObserver: ResizeObserver | null = null;
  private deckHeightTarget: HTMLElement | null = null;
  private lastDeckHeight = -1;
  private announceRafId: number | null = null;
  private onKeyDown: (e: KeyboardEvent) => void;
  private onWindowResize: () => void;

  // Cached element handles for <1ms drag/playhead updates
  private noticeBannerEl!: HTMLElement;
  private noticeTextEl!: HTMLElement;
  private jumpNewErrBtn!: HTMLButtonElement;
  private noticeLiveBtn!: HTMLButtonElement;
  private miniBarEl!: HTMLElement;
  private miniSummaryEl!: HTMLElement;
  private miniExpandBtn!: HTMLButtonElement;
  private compactBarEl!: HTMLElement;
  private trackWrapEl!: HTMLElement;
  private fillEl!: HTMLElement;
  private ticksEl!: HTMLElement;
  private passiveTickEl!: HTMLElement;
  private thumbEl!: HTMLElement;
  private hoverEl!: HTMLElement;
  private labelEl!: HTMLElement;
  private tcEl!: HTMLElement;
  private idxEl!: HTMLElement;
  private toggleDrawerBtn!: HTMLButtonElement;
  private collapseMiniBtn!: HTMLButtonElement;
  private srStatusEl!: HTMLElement;

  constructor(root: HTMLElement, cb: ScrubberCallbacks) {
    this.root = root;
    this.cb = cb;
    this.root.classList.add("timeline-deck");

    this.lastModel = this.modelMemoizer.get([], {
      axis: this.axis,
      compressGaps: this.compressGaps,
    });

    this.root.innerHTML = `
      <div class="tl-notice-banner" data-tl-notice hidden role="status">
        <span class="tl-notice-text" data-tl-notice-text></span>
        <div class="tl-notice-actions">
          <button type="button" class="tl-chip err" data-tl-jump-new-err hidden>Jump to new error</button>
          <button type="button" class="tl-chip" data-tl="live" data-tl-notice-live hidden>Jump to LIVE</button>
          <button type="button" class="tl-chip" data-tl-dismiss-notice>Dismiss</button>
        </div>
      </div>

      <div class="swimlane-drawer" data-tl-drawer hidden></div>

      <div class="mini-pill-bar" data-tl-mini-bar hidden>
        <div class="tl-transport" role="group" aria-label="Compact timeline playback">
          <button type="button" class="tl-btn play" data-tl="play" title="Play / Pause (Space)" aria-label="Play or pause">${TL_PLAY_SVG}</button>
          <button type="button" class="live-pill" data-tl="live" title="Snap to live tail (L)">
            <span class="dot" aria-hidden="true"></span>
            <span data-tl-live-text>LIVE</span>
          </button>
        </div>
        <span class="tl-now-label tl-mini-summary" data-tl-mini-summary>Waiting…</span>
        <button type="button" class="tl-chip" data-tl-mini-expand aria-expanded="false" aria-label="Expand timeline controls">Expand</button>
      </div>

      <div class="compact-bar" data-tl-compact-bar>
        <div class="tl-transport" role="group" aria-label="Timeline playback controls">
          <button type="button" class="tl-btn" data-tl="home" title="Jump to start (Home)" aria-label="Jump to start">${TL_HOME_SVG}</button>
          <button type="button" class="tl-btn" data-tl="prev" title="Previous event (←)" aria-label="Previous event">${TL_PREV_SVG}</button>
          <button type="button" class="tl-btn play" data-tl="play" title="Play / Pause (Space)" aria-label="Play or pause">${TL_PLAY_SVG}</button>
          <button type="button" class="tl-btn" data-tl="next" title="Next event (→)" aria-label="Next event">${TL_NEXT_SVG}</button>
          <button type="button" class="tl-btn tl-speed" data-tl="speed" title="Playback speed">1×</button>
        </div>

        <div class="tl-center">
          <div class="tl-meta-row">
            <span class="tl-now-label" data-tl-label>Waiting for events…</span>
            <span class="tl-hint">Space · ←/→ · Home/End · [/] Err · L</span>
          </div>
          <div
            class="tl-track-wrap"
            data-tl-track-wrap
            role="slider"
            tabindex="0"
            aria-label="Session timeline scrubber"
            aria-valuemin="0"
            aria-valuemax="0"
            aria-valuenow="0"
            aria-valuetext="No events"
          >
            <div class="tl-track">
              <div class="tl-fill" data-tl-fill></div>
              <div class="tl-ticks" data-tl-ticks></div>
              <div class="tl-passive-tick" data-tl-passive-tick hidden></div>
              <div class="tl-tail-glow" aria-hidden="true"></div>
              <div class="tl-thumb" data-tl-thumb></div>
            </div>
            <div class="tl-hover" data-tl-hover role="tooltip" hidden></div>
          </div>
        </div>

        <div class="tl-right">
          <div class="tl-timecode">
            <strong data-tl-tc>00:00 / 00:00</strong>
            <span data-tl-idx>0 / 0 events</span>
          </div>
          <button type="button" class="live-pill" data-tl="live" title="Snap to live tail (L)">
            <span class="dot" aria-hidden="true"></span>
            <span data-tl-live-text>LIVE</span>
          </button>
          <button
            type="button"
            class="tl-chip"
            data-tl-toggle-drawer
            aria-expanded="false"
            title="Toggle multi-agent swimlane drawer"
          >Lanes</button>
          <button
            type="button"
            class="tl-chip"
            data-tl-collapse-mini
            title="Collapse timeline to single-line mini-pill"
            aria-label="Minimize timeline"
          >Mini</button>
        </div>
      </div>

      <div class="sr-only" aria-live="polite" data-tl-sr-status></div>
    `;

    this.noticeBannerEl = this.root.querySelector("[data-tl-notice]") as HTMLElement;
    this.noticeTextEl = this.root.querySelector("[data-tl-notice-text]") as HTMLElement;
    this.jumpNewErrBtn = this.root.querySelector("[data-tl-jump-new-err]") as HTMLButtonElement;
    this.noticeLiveBtn = this.root.querySelector("[data-tl-notice-live]") as HTMLButtonElement;
    this.miniBarEl = this.root.querySelector("[data-tl-mini-bar]") as HTMLElement;
    this.miniSummaryEl = this.root.querySelector("[data-tl-mini-summary]") as HTMLElement;
    this.miniExpandBtn = this.root.querySelector("[data-tl-mini-expand]") as HTMLButtonElement;
    this.compactBarEl = this.root.querySelector("[data-tl-compact-bar]") as HTMLElement;
    this.trackWrapEl = this.root.querySelector("[data-tl-track-wrap]") as HTMLElement;
    this.fillEl = this.root.querySelector("[data-tl-fill]") as HTMLElement;
    this.ticksEl = this.root.querySelector("[data-tl-ticks]") as HTMLElement;
    this.passiveTickEl = this.root.querySelector("[data-tl-passive-tick]") as HTMLElement;
    this.thumbEl = this.root.querySelector("[data-tl-thumb]") as HTMLElement;
    this.hoverEl = this.root.querySelector("[data-tl-hover]") as HTMLElement;
    this.labelEl = this.root.querySelector("[data-tl-label]") as HTMLElement;
    this.tcEl = this.root.querySelector("[data-tl-tc]") as HTMLElement;
    this.idxEl = this.root.querySelector("[data-tl-idx]") as HTMLElement;
    this.toggleDrawerBtn = this.root.querySelector("[data-tl-toggle-drawer]") as HTMLButtonElement;
    this.collapseMiniBtn = this.root.querySelector("[data-tl-collapse-mini]") as HTMLButtonElement;
    this.srStatusEl = this.root.querySelector("[data-tl-sr-status]") as HTMLElement;

    const drawerEl = this.root.querySelector("[data-tl-drawer]") as HTMLElement;
    this.drawer = new TimelineSwimlaneDrawer(drawerEl, {
      onSeekIndex: (idx, pinLive) => {
        this.stopPlay();
        this.seek(idx, pinLive, { animateHead: true, announce: true });
      },
      onAxisChange: (axis) => {
        if (this.axis === axis) return;
        this.axis = axis;
        this.rebuildDerivedModel();
        this.renderAll();
        this.announce(
          axis === "wall" ? "Wall-clock timeline axis enabled" : "Event-index timeline axis enabled"
        );
      },
      onCompressGapsChange: (compress) => {
        if (this.compressGaps === compress) return;
        this.compressGaps = compress;
        this.rebuildDerivedModel();
        this.renderAll();
        this.announce(compress ? "Idle gaps over 15 seconds collapsed" : "Linear wall-clock gaps shown");
      },
      onJumpTarget: (target, direction) => {
        this.jumpTarget(target, direction);
      },
      onFilterChange: (kindFilter, searchQuery) => {
        this.kindFilter = kindFilter;
        this.searchQuery = searchQuery;
        this.recomputeFilterMatches();
        this.renderDrawer();
      },
      onSearchCycle: (direction) => {
        this.jumpTarget("match", direction);
      },
      onHide: () => {
        this.setDrawerOpen(false, true);
      },
      onHeightChange: () => {
        this.syncDeckClearance();
      },
    });

    this.evaluateInitialChromeMode();
    this.bindEvents();
    this.setupResizeObserver();

    this.onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector("dialog[open]")) return;
      if (this.root.closest("[hidden]")) return;

      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const interactive = target.closest(
          'button, a, input, textarea, select, summary, details, [role="tab"], [role="button"], [role="menuitem"], [role="separator"], [role="option"], [role="listbox"], [role="combobox"], [role="textbox"], [role="switch"], [role="checkbox"], [role="radio"], [role="region"][tabindex], [contenteditable="true"]'
        );
        const inSlider = Boolean(target.closest("[data-tl-track-wrap]"));
        if (interactive && !inSlider) return;
      }

      if (e.code === "Space") {
        e.preventDefault();
        this.togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.step(e.shiftKey ? -10 : -1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        this.step(e.shiftKey ? 10 : 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        this.stopPlay();
        this.seek(0, false, { announce: true });
      } else if (e.key === "End") {
        e.preventDefault();
        this.snapLive();
      } else if (e.key === "[") {
        e.preventDefault();
        this.jumpTarget("error", "prev");
      } else if (e.key === "]") {
        e.preventDefault();
        this.jumpTarget("error", "next");
      } else if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        this.snapLive();
      }
    };
    document.addEventListener("keydown", this.onKeyDown);

    this.onWindowResize = () => {
      this.handleViewportChange();
    };
    window.addEventListener("resize", this.onWindowResize);

    this.renderAll();
  }

  public dispose(): void {
    this.stopPlay();
    if (this.announceRafId !== null) {
      window.cancelAnimationFrame(this.announceRafId);
      this.announceRafId = null;
    }
    document.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("resize", this.onWindowResize);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.drawer.dispose();
  }

  public setRuntimeScope(scope: { embedMode?: boolean; mcpAppMode?: boolean }): void {
    const prevTight = this.isTightSurface();
    if (typeof scope.embedMode === "boolean") this.embedMode = scope.embedMode;
    if (typeof scope.mcpAppMode === "boolean") this.mcpAppMode = scope.mcpAppMode;
    const nextTight = this.isTightSurface();
    if (prevTight !== nextTight) {
      this.userOverrodeTightCollapse = false;
      this.applyViewportDefaults();
      this.syncChromeVisibility();
      this.syncDeckClearance();
    }
  }

  public getState(): {
    cursor: number;
    liveTail: boolean;
    cursorEventId: string | null;
    highlightedEventId: string | null;
    dragging: boolean;
  } {
    const curEv =
      this.cursorState.cursorIndex >= 0 ? this.events[this.cursorState.cursorIndex] : undefined;
    return {
      cursor: this.cursorState.cursorIndex,
      liveTail: this.cursorState.liveTail,
      cursorEventId: curEv?.id ?? null,
      highlightedEventId: this.highlightedEventId,
      dragging: this.dragging,
    };
  }

  public updateEvents(events: NormalizedEvent[]): void {
    this.updateSnapshotState({
      sessionId: this.sessionId || events[0]?.sessionId || "",
      events,
    });
  }

  public updateSnapshotState(input: ScrubberUpdateInput): void {
    const sessionChanged = Boolean(this.sessionId && this.sessionId !== input.sessionId);
    this.sessionId = input.sessionId;
    this.events = input.events;
    this.agents = input.agents ?? [];
    if (input.labelMap) {
      this.labelMap = input.labelMap;
    }

    if (sessionChanged) {
      this.stopPlay();
      this.highlightedEventId = null;
      this.dismissedEvictionNotice = null;
      this.dismissedErrorEventId = null;
      this.lastAnnouncedLiveErrId = null;
      this.lastAnnouncedEviction = null;
      this.kindFilter = "all";
      this.searchQuery = "";
      this.drawer.resetSession();
    }

    this.rebuildDerivedModel();

    this.cursorState = reconcileCursorOnEventsUpdate({
      prev: this.cursorState,
      sessionId: this.sessionId,
      events: this.events,
      indexByEventId: this.lastModel.indexByEventId,
      eventWindow: input.eventWindow,
    });

    if (this.events.length === 0) {
      this.stopPlay();
    }

    if (
      this.cursorState.evicted &&
      this.cursorState.evictedNotice &&
      this.cursorState.evictedNotice !== this.lastAnnouncedEviction
    ) {
      this.lastAnnouncedEviction = this.cursorState.evictedNotice;
      this.dismissedEvictionNotice = null;
      this.announce(this.cursorState.evictedNotice);
    }

    if (
      !this.cursorState.liveTail &&
      this.cursorState.newLiveErrorEventId &&
      this.cursorState.newLiveErrorEventId !== this.lastAnnouncedLiveErrId
    ) {
      this.lastAnnouncedLiveErrId = this.cursorState.newLiveErrorEventId;
      this.dismissedErrorEventId = null;
      this.announce("New error arrived in live session stream");
    }

    this.renderAll();
  }

  public setHighlightedEvent(eventId: string | null): void {
    if (this.highlightedEventId === eventId) return;
    this.highlightedEventId = eventId;
    this.renderPassiveCrosshairOnly();
    this.drawer.updateGuidesOnly(
      this.lastModel,
      this.cursorState.cursorIndex,
      this.cursorState.liveTail,
      this.highlightedEventId
    );
  }

  public scrubToEvent(eventId: string): boolean {
    const idx = this.lastModel.indexByEventId.get(eventId);
    if (idx === undefined || idx < 0) return false;
    this.stopPlay();
    this.highlightedEventId = eventId;
    this.seek(idx, idx >= this.events.length - 1, { animateHead: true, announce: true });
    return true;
  }

  public seek(
    index: number,
    pinLive: boolean,
    opts?: { dragging?: boolean; animateHead?: boolean; announce?: boolean }
  ): void {
    if (this.events.length === 0) return;
    const clamped = Math.max(0, Math.min(index, this.events.length - 1));
    const isTail = clamped >= this.events.length - 1;
    const liveTail = pinLive || isTail;
    const ev = this.events[clamped]!;

    if (liveTail) {
      this.stopPlay(false);
    }

    const tailEv = this.events[this.events.length - 1]!;
    this.cursorState = {
      ...this.cursorState,
      sessionId: this.sessionId,
      liveTail,
      cursorIndex: clamped,
      anchor: extractCursorAnchorMeta(ev),
      lastKnownTailId: tailEv.id,
      ...(liveTail
        ? {
            newEventsCount: 0,
            newErrorEventIds: [],
            newLiveErrorEventId: null,
            evicted: false,
            evictedNotice: null,
          }
        : {}),
    };

    if (opts?.dragging) {
      this.renderScrubFastPath();
    } else {
      this.renderCompactBar();
      this.renderNotice();
      this.drawer.updateGuidesOnly(
        this.lastModel,
        this.cursorState.cursorIndex,
        this.cursorState.liveTail,
        this.highlightedEventId
      );
      if (opts?.announce) {
        const actor = formatActorName(ev.agentId, this.labelMap, ev.agentLabel);
        this.announce(`Seeked to event ${clamped + 1} of ${this.events.length}: ${actor}`);
      }
    }

    this.cb.onCursorChange(clamped, liveTail, {
      dragging: opts?.dragging,
      animateHead: opts?.animateHead,
    });
  }

  public snapLive(): void {
    this.stopPlay(false);
    this.dismissedEvictionNotice = null;
    this.dismissedErrorEventId = null;
    const tailIdx = this.events.length - 1;
    const tailEv = tailIdx >= 0 ? this.events[tailIdx] : undefined;
    this.cursorState = createInitialCursorState(this.sessionId, this.events);
    if (tailEv) {
      this.cursorState.cursorIndex = tailIdx;
    }
    this.renderAll();
    this.announce("Returned to live session tail");
    this.cb.onCursorChange(this.cursorState.cursorIndex, true, { animateHead: false });
  }

  private step(delta: number): void {
    if (this.events.length === 0) return;
    this.stopPlay(false);
    const base =
      this.cursorState.cursorIndex < 0 ? this.events.length - 1 : this.cursorState.cursorIndex;
    const next = Math.max(0, Math.min(this.events.length - 1, base + delta));
    this.seek(next, next >= this.events.length - 1, { animateHead: true, announce: true });
  }

  private togglePlay(): void {
    if (this.events.length === 0) return;
    if (this.playing) {
      this.stopPlay(true);
      this.announce("Playback paused");
      return;
    }
    if (this.cursorState.cursorIndex >= this.events.length - 1) {
      this.seek(0, false);
    }
    this.playing = true;
    this.syncPlayButtons();
    this.scheduleNextTick();
    this.announce("Playback started");
  }

  private stopPlay(syncUi = true): void {
    this.playing = false;
    if (this.playTimer != null) {
      window.clearTimeout(this.playTimer);
      this.playTimer = null;
    }
    if (syncUi) {
      this.syncPlayButtons();
    }
  }

  private scheduleNextTick(): void {
    if (!this.playing) return;
    const curIdx = this.cursorState.cursorIndex;
    if (curIdx + 1 >= this.events.length) {
      this.snapLive();
      return;
    }
    const curEpoch = this.events[curIdx]?.epoch ?? 0;
    const nextEpoch = this.events[curIdx + 1]?.epoch ?? curEpoch + 1;
    const speed = SPEEDS[this.speedIdx] ?? 1;
    const delayMs = computeNextPlayDelayMs(curEpoch, nextEpoch, speed);

    this.playTimer = window.setTimeout(() => {
      if (!this.playing) return;
      const nextIdx = this.cursorState.cursorIndex + 1;
      if (nextIdx >= this.events.length) {
        this.snapLive();
        return;
      }
      const isTail = nextIdx >= this.events.length - 1;
      this.seek(nextIdx, isTail, { animateHead: true });
      if (isTail) {
        this.stopPlay(true);
      } else {
        this.scheduleNextTick();
      }
    }, delayMs);
  }

  private jumpTarget(target: TimelineJumpTarget, direction: "prev" | "next"): void {
    const cur = this.cursorState.cursorIndex;
    const hit = jumpToTimelineTarget(
      this.lastModel,
      cur,
      target,
      direction,
      this.lastFilterResult.orderedMatches,
      true
    );
    if (hit < 0) {
      this.announce(`No ${target} events in session`);
      return;
    }
    this.stopPlay(false);
    this.seek(hit, hit >= this.events.length - 1, { animateHead: true, announce: true });
  }

  private rebuildDerivedModel(): void {
    this.lastModel = this.modelMemoizer.get(this.events, {
      axis: this.axis,
      compressGaps: this.compressGaps,
      agents: this.agents,
    });
    this.recomputeFilterMatches();
  }

  private recomputeFilterMatches(): void {
    this.lastFilterResult = computeTimelineFilterMatches(
      this.events,
      this.kindFilter,
      this.searchQuery,
      this.labelMap
    );
  }

  private isTightSurface(): boolean {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const hostW = this.root.getBoundingClientRect().width || winW;
    if (winW < 640) return true;
    if ((this.embedMode || this.mcpAppMode) && hostW < 560) return true;
    return false;
  }

  private evaluateInitialChromeMode(): void {
    this.isTightViewport = this.isTightSurface();
    this.applyViewportDefaults();
    this.syncChromeVisibility();
  }

  private applyViewportDefaults(): void {
    if (this.isTightViewport) {
      if (!this.userOverrodeTightCollapse) {
        this.miniCollapsed = true;
        this.drawerOpen = false;
      }
    } else {
      if (!this.userOverrodeTightCollapse) {
        this.miniCollapsed = false;
      }
      const savedOpen = loadSavedDrawerOpen();
      this.drawerOpen = savedOpen ?? false;
    }
  }

  private handleViewportChange(): void {
    const nextTight = this.isTightSurface();
    if (nextTight !== this.isTightViewport) {
      this.isTightViewport = nextTight;
      this.userOverrodeTightCollapse = false;
      this.applyViewportDefaults();
      this.syncChromeVisibility();
      this.syncDeckClearance();
    }
  }

  private setDrawerOpen(open: boolean, persistOnWide: boolean): void {
    this.drawerOpen = open;
    if (open && this.miniCollapsed) {
      this.miniCollapsed = false;
      this.userOverrodeTightCollapse = true;
    }
    if (!this.isTightViewport && persistOnWide) {
      saveDrawerOpen(open);
    }
    this.syncChromeVisibility();
    this.renderDrawer();
    this.syncDeckClearance();
  }

  private syncChromeVisibility(): void {
    this.drawer.setOpen(this.drawerOpen);
    this.compactBarEl.hidden = this.miniCollapsed;
    this.miniBarEl.hidden = !this.miniCollapsed;
    this.collapseMiniBtn.hidden = !this.isTightViewport;
    this.toggleDrawerBtn.setAttribute("aria-expanded", String(this.drawerOpen));
    this.toggleDrawerBtn.setAttribute("aria-pressed", String(this.drawerOpen));
    this.miniExpandBtn.setAttribute("aria-expanded", String(this.drawerOpen));
  }

  private setupResizeObserver(): void {
    this.deckHeightTarget =
      this.root.closest<HTMLElement>(".app-shell") ?? document.documentElement;
    if (typeof ResizeObserver === "undefined") {
      this.syncDeckClearance();
      return;
    }
    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const h = Math.ceil(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
        this.applyDeckClearance(h);
      }
      const nextTight = this.isTightSurface();
      if (nextTight !== this.isTightViewport) {
        this.handleViewportChange();
      }
    });
    this.resizeObserver.observe(this.root);
    this.syncDeckClearance();
  }

  private syncDeckClearance(): void {
    const h = Math.ceil(this.root.getBoundingClientRect().height);
    if (h > 0) {
      this.applyDeckClearance(h);
    }
  }

  private applyDeckClearance(heightPx: number): void {
    if (!this.deckHeightTarget || heightPx <= 0 || heightPx === this.lastDeckHeight) return;
    this.lastDeckHeight = heightPx;
    this.deckHeightTarget.style.setProperty("--timeline-deck-h", `${heightPx}px`);
  }

  private indexFromPointer(clientX: number): number {
    if (this.events.length <= 1) return this.events.length - 1;
    const rect = this.trackWrapEl.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return indexFromNormalizedPos(this.lastModel.projection, frac);
  }

  private bindEvents(): void {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.tl;
        if (act === "home") {
          this.stopPlay(false);
          this.seek(0, false, { announce: true });
        } else if (act === "prev") {
          this.step(-1);
        } else if (act === "next") {
          this.step(1);
        } else if (act === "play") {
          this.togglePlay();
        } else if (act === "live") {
          this.snapLive();
        } else if (act === "speed") {
          this.speedIdx = (this.speedIdx + 1) % SPEEDS.length;
          btn.textContent = `${SPEEDS[this.speedIdx]}×`;
        }
      });
    });

    this.toggleDrawerBtn.addEventListener("click", () => {
      this.setDrawerOpen(!this.drawerOpen, true);
    });

    this.collapseMiniBtn.addEventListener("click", () => {
      this.userOverrodeTightCollapse = true;
      this.miniCollapsed = true;
      this.drawerOpen = false;
      this.syncChromeVisibility();
      this.syncDeckClearance();
    });

    this.miniExpandBtn.addEventListener("click", () => {
      this.userOverrodeTightCollapse = true;
      this.miniCollapsed = false;
      if (this.isTightViewport) {
        this.drawerOpen = true;
      }
      this.syncChromeVisibility();
      this.renderDrawer();
      this.syncDeckClearance();
    });

    this.jumpNewErrBtn.addEventListener("click", () => {
      const errId = this.cursorState.newLiveErrorEventId;
      if (!errId) return;
      this.dismissedErrorEventId = errId;
      this.scrubToEvent(errId);
      this.renderNotice();
    });

    this.root.querySelector("[data-tl-dismiss-notice]")?.addEventListener("click", () => {
      if (this.cursorState.evictedNotice) {
        this.dismissedEvictionNotice = this.cursorState.evictedNotice;
      }
      if (this.cursorState.newLiveErrorEventId) {
        this.dismissedErrorEventId = this.cursorState.newLiveErrorEventId;
      }
      this.renderNotice();
      this.syncDeckClearance();
    });

    const showHoverAt = (clientX: number) => {
      if (this.events.length === 0) return;
      const idx = this.indexFromPointer(clientX);
      const ev = this.events[idx];
      if (!ev) return;
      const firstEpoch = this.lastModel.projection.firstEpoch;
      const rect = this.trackWrapEl.getBoundingClientRect();
      const pct = Math.max(8, Math.min(92, ((clientX - rect.left) / Math.max(1, rect.width)) * 100));
      this.hoverEl.hidden = false;
      this.hoverEl.style.left = `${pct.toFixed(2)}%`;
      const actor = formatActorName(ev.agentId, this.labelMap, ev.agentLabel);
      this.hoverEl.innerHTML = `<b>${fmtTimecode(ev.epoch - firstEpoch)}</b> · ${escHtml(actor)} · ${escHtml(trunc(ev.summary, 46))}`;
    };

    this.trackWrapEl.addEventListener("pointerdown", (e) => {
      if (this.events.length === 0) return;
      this.dragging = true;
      this.stopPlay(true);
      this.trackWrapEl.classList.add("dragging");
      try {
        this.trackWrapEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic pointer capture errors
      }
      const idx = this.indexFromPointer(e.clientX);
      this.seek(idx, idx >= this.events.length - 1, { dragging: true });
      showHoverAt(e.clientX);
    });

    this.trackWrapEl.addEventListener("pointermove", (e) => {
      if (this.events.length === 0) return;
      showHoverAt(e.clientX);
      if (this.dragging) {
        const idx = this.indexFromPointer(e.clientX);
        this.seek(idx, idx >= this.events.length - 1, { dragging: true });
      }
    });

    const endDrag = () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.trackWrapEl.classList.remove("dragging");
      this.syncPlayButtons();
      this.renderNotice();
      this.cb.onCursorChange(this.cursorState.cursorIndex, this.cursorState.liveTail, {
        dragging: false,
      });
    };
    this.trackWrapEl.addEventListener("pointerup", endDrag);
    this.trackWrapEl.addEventListener("pointercancel", endDrag);
    this.trackWrapEl.addEventListener("pointerleave", () => {
      this.hoverEl.hidden = true;
    });
  }

  private renderAll(): void {
    this.syncChromeVisibility();
    this.renderCompactBar();
    this.renderNotice();
    this.renderDrawer();
    this.syncDeckClearance();
  }

  private renderDrawer(): void {
    this.drawer.render({
      model: this.lastModel,
      filterResult: this.lastFilterResult,
      axis: this.axis,
      compressGaps: this.compressGaps,
      kindFilter: this.kindFilter,
      searchQuery: this.searchQuery,
      cursorIndex: this.cursorState.cursorIndex,
      liveTail: this.cursorState.liveTail,
      highlightedEventId: this.highlightedEventId,
      labelMap: this.labelMap,
    });
  }

  private renderScrubFastPath(): void {
    const total = this.events.length;
    const idx = total > 0 ? Math.max(0, Math.min(this.cursorState.cursorIndex, total - 1)) : -1;
    const norm = idx >= 0 ? (this.lastModel.projection.normByIndex[idx] ?? 0) : 0;
    const pct = total === 1 ? 100 : norm * 100;
    const behind = total > 0 && !this.cursorState.liveTail ? total - 1 - idx : 0;
    const isHistory = behind > 0 || (total > 0 && !this.cursorState.liveTail);

    this.fillEl.style.width = `${pct.toFixed(2)}%`;
    this.fillEl.classList.toggle("history", isHistory);
    this.thumbEl.style.left = `${pct.toFixed(2)}%`;
    this.thumbEl.classList.toggle("history", isHistory);

    const curEv = idx >= 0 ? this.events[idx] : null;
    const firstEpoch = this.lastModel.projection.firstEpoch;
    const lastEpoch = this.lastModel.projection.lastEpoch;
    const curEpoch = curEv?.epoch ?? firstEpoch;
    const timecode = fmtTimecode(curEpoch - firstEpoch);

    this.trackWrapEl.setAttribute("aria-valuenow", String(Math.max(0, idx)));
    if (curEv) {
      const actor = formatActorName(curEv.agentId, this.labelMap, curEv.agentLabel);
      this.trackWrapEl.setAttribute(
        "aria-valuetext",
        `Event ${idx + 1} of ${total}: ${actor}, ${trunc(curEv.summary, 80)} (${timecode})`
      );
      this.labelEl.textContent = `${actor} · ${curEv.summary}`;
      this.miniSummaryEl.textContent = `${isHistory ? "REPLAY" : "LIVE"} · ${curEv.summary}`;
    }

    this.tcEl.textContent = `${timecode} / ${fmtTimecode(lastEpoch - firstEpoch)}`;
    this.idxEl.textContent = total > 0 ? `${idx + 1} / ${total} events` : "0 / 0 events";
    this.syncLivePills(isHistory, behind);
    this.drawer.updateGuidesOnly(
      this.lastModel,
      this.cursorState.cursorIndex,
      this.cursorState.liveTail,
      this.highlightedEventId
    );
  }

  private renderCompactBar(): void {
    const total = this.events.length;
    const idx = total > 0 ? Math.max(0, Math.min(this.cursorState.cursorIndex, total - 1)) : -1;
    const norm = idx >= 0 ? (this.lastModel.projection.normByIndex[idx] ?? 0) : 0;
    const pct = total === 1 ? 100 : norm * 100;
    const behind = total > 0 && !this.cursorState.liveTail ? total - 1 - idx : 0;
    const isHistory = behind > 0 || (total > 0 && !this.cursorState.liveTail);

    this.fillEl.style.width = `${pct.toFixed(2)}%`;
    this.fillEl.classList.toggle("history", isHistory);
    this.thumbEl.style.left = `${pct.toFixed(2)}%`;
    this.thumbEl.classList.toggle("history", isHistory);

    const firstEpoch = this.lastModel.projection.firstEpoch;
    const lastEpoch = this.lastModel.projection.lastEpoch;
    const curEv = idx >= 0 ? this.events[idx] : null;
    const curEpoch = curEv?.epoch ?? firstEpoch;
    const timecode = fmtTimecode(curEpoch - firstEpoch);

    this.trackWrapEl.setAttribute("aria-valuemax", String(Math.max(0, total - 1)));
    this.trackWrapEl.setAttribute("aria-valuenow", String(Math.max(0, idx)));
    if (curEv) {
      const actor = formatActorName(curEv.agentId, this.labelMap, curEv.agentLabel);
      this.trackWrapEl.setAttribute(
        "aria-valuetext",
        `Event ${idx + 1} of ${total}: ${actor}, ${trunc(curEv.summary, 80)} (${timecode})`
      );
      this.labelEl.textContent = `${actor} · ${curEv.summary}`;
      this.miniSummaryEl.textContent = `${isHistory ? "REPLAY" : "LIVE"} · ${curEv.summary}`;
    } else {
      this.trackWrapEl.setAttribute("aria-valuetext", "No events");
      this.labelEl.textContent = "Waiting for session telemetry…";
      this.miniSummaryEl.textContent = "LIVE · Waiting…";
    }

    this.tcEl.textContent = `${timecode} / ${fmtTimecode(lastEpoch - firstEpoch)}`;
    this.idxEl.textContent = total > 0 ? `${idx + 1} / ${total} events` : "0 / 0 events";

    // Rebuild ticks only when derived TimelineModel reference changes
    if (this.lastTicksModel !== this.lastModel) {
      this.lastTicksModel = this.lastModel;
      const parts: string[] = [];
      for (const b of this.lastModel.densityBuckets) {
        const leftPct = (b.posNorm * 100).toFixed(2);
        const wPct = Math.max(0.4, b.widthNorm * 100).toFixed(2);
        parts.push(`<span class="tl-band" style="left:${leftPct}%;width:${wPct}%"></span>`);
      }
      for (const p of this.lastModel.pins) {
        const leftPct = (p.posNorm * 100).toFixed(2);
        parts.push(`<span class="tl-tick-pin ${p.pinType}" style="left:${leftPct}%"></span>`);
      }
      this.ticksEl.innerHTML = parts.join("");
    }

    this.renderPassiveCrosshairOnly();
    this.syncPlayButtons();
    this.syncLivePills(isHistory, behind);
  }

  private renderPassiveCrosshairOnly(): void {
    if (!this.highlightedEventId) {
      this.passiveTickEl.hidden = true;
      return;
    }
    const pIdx = this.lastModel.indexByEventId.get(this.highlightedEventId);
    if (pIdx === undefined || pIdx < 0) {
      this.passiveTickEl.hidden = true;
      return;
    }
    const norm = this.lastModel.projection.normByIndex[pIdx] ?? 0;
    this.passiveTickEl.hidden = false;
    this.passiveTickEl.style.left = `${(norm * 100).toFixed(2)}%`;
  }

  private syncPlayButtons(): void {
    const empty = this.events.length === 0;
    this.root.querySelectorAll<HTMLButtonElement>('[data-tl="play"]').forEach((btn) => {
      btn.innerHTML = this.playing ? TL_PAUSE_SVG : TL_PLAY_SVG;
      btn.setAttribute("aria-label", this.playing ? "Pause playback" : "Play playback");
      btn.classList.toggle("playing", this.playing);
      btn.disabled = empty;
    });
    this.root
      .querySelectorAll<HTMLButtonElement>('[data-tl="home"], [data-tl="prev"], [data-tl="next"]')
      .forEach((btn) => {
        btn.disabled = empty;
      });
  }

  private syncLivePills(isHistory: boolean, behind: number): void {
    const empty = this.events.length === 0;
    this.root.querySelectorAll<HTMLButtonElement>('.live-pill[data-tl="live"]').forEach((btn) => {
      const txt = btn.querySelector<HTMLElement>("[data-tl-live-text]");
      btn.classList.toggle("behind", isHistory);
      btn.disabled = empty;
      if (txt) {
        txt.innerHTML = isHistory
          ? `${renderIcon("refresh", { size: 12 })}<span>LIVE (-${behind})</span>`
          : "LIVE";
      }
    });
  }

  private renderNotice(): void {
    const evNotice =
      this.cursorState.evictedNotice &&
      this.cursorState.evictedNotice !== this.dismissedEvictionNotice
        ? this.cursorState.evictedNotice
        : null;

    const newErrId =
      !this.cursorState.liveTail &&
      this.cursorState.newLiveErrorEventId &&
      this.cursorState.newLiveErrorEventId !== this.dismissedErrorEventId
        ? this.cursorState.newLiveErrorEventId
        : null;

    if (evNotice) {
      this.noticeBannerEl.hidden = false;
      this.noticeTextEl.textContent = evNotice;
      this.jumpNewErrBtn.hidden = !newErrId;
      this.noticeLiveBtn.hidden = false;
    } else if (newErrId) {
      this.noticeBannerEl.hidden = false;
      this.noticeTextEl.textContent = `Paused (+${this.cursorState.newEventsCount} new) · New error arrived in LIVE stream`;
      this.jumpNewErrBtn.hidden = false;
      this.noticeLiveBtn.hidden = true;
    } else {
      this.noticeBannerEl.hidden = true;
    }
  }

  private announce(msg: string): void {
    if (this.announceRafId !== null) {
      window.cancelAnimationFrame(this.announceRafId);
      this.announceRafId = null;
    }
    this.srStatusEl.textContent = "";
    this.announceRafId = window.requestAnimationFrame(() => {
      this.announceRafId = null;
      this.srStatusEl.textContent = msg;
    });
  }
}
