import {
  buildRoleGroupedLanes,
  MIN_ZOOM_SPAN,
  type TimelineAgentLane,
  type TimelineAxisMode,
  type TimelineDisplayRow,
  type TimelineFilterResult,
  type TimelineHandoffArc,
  type TimelineJumpTarget,
  type TimelineKindFilter,
  type TimelineModel,
} from "../state/timelineModel.js";
import { escHtml, fmtTimecode, formatActorName, trunc } from "../utils.js";

const DRAWER_HEIGHT_STORAGE_KEY = "agentStudio.timeline.drawerHeight";
const GROUP_ROLE_STORAGE_KEY = "agent-studio:timeline-group-role:v1";
const MIN_DRAWER_HEIGHT = 150;
const MAX_DRAWER_HEIGHT = 420;
const DEFAULT_DRAWER_HEIGHT = 236;
const FINE_ROW_STRIDE_PX = 32; // 28px row + 4px gap
const COARSE_ROW_STRIDE_PX = 48; // 44px row + 4px gap

const LANE_COLORS = [
  "var(--lane-color-0)",
  "var(--lane-color-1)",
  "var(--lane-color-2)",
  "var(--lane-color-3)",
  "var(--lane-color-4)",
  "var(--lane-color-5)",
  "var(--lane-color-6)",
  "var(--lane-color-7)",
] as const;

export interface SwimlaneDrawerCallbacks {
  onSeekIndex: (index: number, pinLive: boolean) => void;
  onAxisChange: (axis: TimelineAxisMode) => void;
  onCompressGapsChange: (compressGaps: boolean) => void;
  onJumpTarget: (target: TimelineJumpTarget, direction: "prev" | "next") => void;
  onFilterChange: (kindFilter: TimelineKindFilter, searchQuery: string) => void;
  onSearchCycle: (direction: "prev" | "next") => void;
  onHide: () => void;
  onHeightChange?: (heightPx: number) => void;
}

export interface SwimlaneRenderInput {
  model: TimelineModel;
  filterResult: TimelineFilterResult;
  axis: TimelineAxisMode;
  compressGaps: boolean;
  kindFilter: TimelineKindFilter;
  searchQuery: string;
  cursorIndex: number;
  liveTail: boolean;
  highlightedEventId: string | null;
  labelMap: Map<string, string>;
}

function clampDrawerHeight(px: number): number {
  if (!Number.isFinite(px)) return DEFAULT_DRAWER_HEIGHT;
  return Math.max(MIN_DRAWER_HEIGHT, Math.min(MAX_DRAWER_HEIGHT, Math.round(px)));
}

function loadSavedDrawerHeight(): number {
  try {
    const raw = window.localStorage.getItem(DRAWER_HEIGHT_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) return clampDrawerHeight(parsed);
    }
  } catch {
    // Ignore storage restrictions
  }
  return DEFAULT_DRAWER_HEIGHT;
}

function saveDrawerHeight(heightPx: number): void {
  try {
    window.localStorage.setItem(DRAWER_HEIGHT_STORAGE_KEY, String(clampDrawerHeight(heightPx)));
  } catch {
    // Ignore storage restrictions
  }
}

function loadSavedGroupByRole(): boolean {
  try {
    return window.localStorage.getItem(GROUP_ROLE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveGroupByRole(enabled: boolean): void {
  try {
    window.localStorage.setItem(GROUP_ROLE_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage restrictions
  }
}

function escapeAttrSelector(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export class TimelineSwimlaneDrawer {
  private root: HTMLElement;
  private cb: SwimlaneDrawerCallbacks;

  private resizerEl!: HTMLElement;
  private compressBtn!: HTMLButtonElement;
  private groupRoleBtn!: HTMLButtonElement;
  private searchInput!: HTMLInputElement;
  private searchCountEl!: HTMLElement;
  private minimapTrackEl!: HTMLElement;
  private minimapDensityEl!: HTMLElement;
  private mmBrushEl!: HTMLElement;
  private zoomLabelEl!: HTMLElement;
  private swimlanesBodyEl!: HTMLElement;

  private open = false;
  private drawerHeightPx = loadSavedDrawerHeight();
  private groupByRole = loadSavedGroupByRole();
  private zoomStart = 0;
  private zoomEnd = 1;
  private collapsedAgents = new Set<string>();
  private expandedRoleKeys = new Set<string>();

  private lastRenderedModelRef: TimelineModel | null = null;
  private lastMinimapModelRef: TimelineModel | null = null;
  private lastOverlaySignature = "";
  private lastInput: SwimlaneRenderInput | null = null;
  private onWindowResize: () => void;

  private resizing = false;
  private resizeY0 = 0;
  private resizeH0 = DEFAULT_DRAWER_HEIGHT;

  private brushMode: "pan" | "left" | "right" | null = null;
  private brushOriginX = 0;
  private brushStart0 = 0;
  private brushEnd0 = 1;

  constructor(root: HTMLElement, cb: SwimlaneDrawerCallbacks) {
    this.root = root;
    this.cb = cb;

    this.root.style.setProperty("--drawer-h", `${this.drawerHeightPx}px`);
    this.root.innerHTML = `
      <div
        class="drawer-resizer"
        data-tl-resizer
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize swimlane drawer height"
        aria-valuemin="${MIN_DRAWER_HEIGHT}"
        aria-valuemax="${MAX_DRAWER_HEIGHT}"
        aria-valuenow="${this.drawerHeightPx}"
        tabindex="0"
      >
        <span class="drawer-resizer-pill" aria-hidden="true"></span>
      </div>

      <div class="drawer-toolbar">
        <div class="drawer-tools-left">
          <div class="seg-group" role="group" aria-label="Time axis mode">
            <button type="button" class="seg-btn" data-tl-axis="index" aria-pressed="true">Event-Index</button>
            <button type="button" class="seg-btn" data-tl-axis="wall" aria-pressed="false">Wall-Clock</button>
          </div>
          <button
            type="button"
            class="tl-chip"
            data-tl-compress
            aria-pressed="true"
            hidden
            title="Collapse silent idle gaps >15s"
          >Compress &gt;15s</button>
          <button
            type="button"
            class="tl-chip"
            data-tl-group-role
            aria-pressed="${String(this.groupByRole)}"
            title="Group subagent lanes by role"
          >By Role</button>
          <button type="button" class="tl-chip err" data-tl-jump="prev-error" title="Previous error ([)">&lsaquo; Err</button>
          <button type="button" class="tl-chip err" data-tl-jump="next-error" title="Next error (])">Err &rsaquo;</button>
          <button type="button" class="tl-chip prompt" data-tl-jump="next-prompt" title="Jump to next human prompt">Prompt</button>
          <button type="button" class="tl-chip" data-tl-jump="next-handoff" title="Jump to next subagent handoff">Handoff</button>
        </div>

        <div class="drawer-tools-right">
          <div class="seg-group" role="group" aria-label="Marker filter">
            <button type="button" class="seg-btn" data-tl-kind="all" aria-pressed="true">All</button>
            <button type="button" class="seg-btn" data-tl-kind="error" aria-pressed="false">Errors</button>
            <button type="button" class="seg-btn" data-tl-kind="prompt" aria-pressed="false">Prompts</button>
            <button type="button" class="seg-btn" data-tl-kind="handoff" aria-pressed="false">Handoffs</button>
            <button type="button" class="seg-btn" data-tl-kind="tools" aria-pressed="false">Tools</button>
          </div>
          <div class="tl-search-wrap">
            <input
              type="search"
              class="tl-search"
              data-tl-search
              placeholder="Search events (Enter)…"
              aria-label="Search timeline events"
            />
            <span class="tl-search-count" data-tl-search-count hidden></span>
          </div>
          <button type="button" class="tl-chip" data-tl-drawer-hide title="Collapse swimlane drawer">Hide</button>
        </div>
      </div>

      <div class="minimap-row">
        <div class="minimap-label">
          <span>Overview</span>
          <span class="tabular-nums" data-tl-zoom-label>1.0×</span>
        </div>
        <div class="minimap-track" data-tl-minimap aria-label="Timeline zoom and pan minimap">
          <div class="minimap-density" data-tl-mm-density></div>
          <div class="mm-brush" data-tl-mm-brush>
            <span class="mm-handle left" data-brush="left"></span>
            <span class="mm-handle right" data-brush="right"></span>
          </div>
        </div>
        <div class="zoom-controls" role="group" aria-label="Timeline zoom controls">
          <button type="button" class="tl-chip" data-tl-zoom="out" aria-label="Zoom out">-</button>
          <button type="button" class="tl-chip" data-tl-zoom="in" aria-label="Zoom in">+</button>
          <button type="button" class="tl-chip" data-tl-zoom="fit" aria-label="Fit full timeline">Fit</button>
        </div>
      </div>

      <div
        class="swimlanes-body"
        data-tl-swimlanes
        role="region"
        tabindex="0"
        aria-label="Multi-agent swimlane tracks"
      ></div>
    `;

    this.resizerEl = this.root.querySelector("[data-tl-resizer]") as HTMLElement;
    this.compressBtn = this.root.querySelector("[data-tl-compress]") as HTMLButtonElement;
    this.groupRoleBtn = this.root.querySelector("[data-tl-group-role]") as HTMLButtonElement;
    this.searchInput = this.root.querySelector("[data-tl-search]") as HTMLInputElement;
    this.searchCountEl = this.root.querySelector("[data-tl-search-count]") as HTMLElement;
    this.minimapTrackEl = this.root.querySelector("[data-tl-minimap]") as HTMLElement;
    this.minimapDensityEl = this.root.querySelector("[data-tl-mm-density]") as HTMLElement;
    this.mmBrushEl = this.root.querySelector("[data-tl-mm-brush]") as HTMLElement;
    this.zoomLabelEl = this.root.querySelector("[data-tl-zoom-label]") as HTMLElement;
    this.swimlanesBodyEl = this.root.querySelector("[data-tl-swimlanes]") as HTMLElement;

    this.onWindowResize = () => {
      this.syncResizerInteractivity();
    };
    window.addEventListener("resize", this.onWindowResize);

    this.syncResizerInteractivity();
    this.bindEvents();
  }

  private isBottomSheetMode(): boolean {
    if (typeof window === "undefined") return false;
    if (window.innerWidth < 640) return true;
    const shell = this.root.closest?.(".app-shell");
    const isEmbedded =
      shell?.getAttribute("data-embed") === "1" || shell?.getAttribute("data-mcp-app") === "1";
    return Boolean(isEmbedded && window.innerWidth <= 560);
  }

  private syncResizerInteractivity(): void {
    if (this.isBottomSheetMode()) {
      this.resizerEl.removeAttribute("role");
      this.resizerEl.removeAttribute("tabindex");
      this.resizerEl.removeAttribute("aria-orientation");
      this.resizerEl.removeAttribute("aria-valuemin");
      this.resizerEl.removeAttribute("aria-valuemax");
      this.resizerEl.removeAttribute("aria-valuenow");
      this.resizerEl.setAttribute("aria-hidden", "true");
      if (this.resizing) {
        this.resizing = false;
        if (typeof document !== "undefined" && document.body?.dataset) {
          delete document.body.dataset.resizing;
        }
      }
    } else {
      this.resizerEl.removeAttribute("aria-hidden");
      this.resizerEl.setAttribute("role", "separator");
      this.resizerEl.setAttribute("aria-orientation", "horizontal");
      this.resizerEl.setAttribute("aria-valuemin", String(MIN_DRAWER_HEIGHT));
      this.resizerEl.setAttribute("aria-valuemax", String(MAX_DRAWER_HEIGHT));
      this.resizerEl.setAttribute("aria-valuenow", String(this.drawerHeightPx));
      this.resizerEl.setAttribute("tabindex", "0");
    }
  }

  public isOpen(): boolean {
    return this.open;
  }

  public setOpen(open: boolean): void {
    this.open = open;
    this.root.hidden = !open;
    this.syncResizerInteractivity();
    if (open && this.lastInput) {
      this.render(this.lastInput);
    }
  }

  public resetSession(): void {
    this.zoomStart = 0;
    this.zoomEnd = 1;
    this.collapsedAgents.clear();
    this.expandedRoleKeys.clear();
    this.lastRenderedModelRef = null;
    this.lastMinimapModelRef = null;
    this.lastOverlaySignature = "";
    if (this.searchInput.value) {
      this.searchInput.value = "";
    }
    this.syncSearchCount(null);
    this.syncBrushGeometry();
  }

  public dispose(): void {
    window.removeEventListener("resize", this.onWindowResize);
    this.resizing = false;
    if (typeof document !== "undefined" && document.body?.dataset) {
      delete document.body.dataset.resizing;
    }
    this.lastInput = null;
    this.lastRenderedModelRef = null;
    this.lastMinimapModelRef = null;
  }

  public render(input: SwimlaneRenderInput): void {
    this.lastInput = input;
    this.syncResizerInteractivity();
    this.syncToolbar(input);
    this.syncSearchCount(input.filterResult);
    this.renderMinimap(input.model);

    if (!this.open) {
      return;
    }

    this.renderSwimlanes(input);
  }

  /**
   * Fast-path playhead & passive crosshair update (<0.2ms) without regenerating lane DOM.
   */
  public updateGuidesOnly(
    model: TimelineModel,
    cursorIndex: number,
    liveTail: boolean,
    highlightedEventId: string | null
  ): void {
    if (!this.open || model !== this.lastRenderedModelRef) return;
    this.applyPlayheadStyle(model, cursorIndex, liveTail);
    this.applyPassiveStyle(model, highlightedEventId);
  }

  private setDrawerHeight(px: number, persist = true): void {
    const clamped = clampDrawerHeight(px);
    this.drawerHeightPx = clamped;
    this.root.style.setProperty("--drawer-h", `${clamped}px`);
    this.resizerEl.setAttribute("aria-valuenow", String(clamped));
    if (persist) {
      saveDrawerHeight(clamped);
    }
    this.cb.onHeightChange?.(clamped);
  }

  private toZoomPct(normPos: number): number {
    const span = Math.max(MIN_ZOOM_SPAN, this.zoomEnd - this.zoomStart);
    return ((normPos - this.zoomStart) / span) * 100;
  }

  private setZoom(centerNorm: number, factor: number): void {
    const curSpan = Math.max(MIN_ZOOM_SPAN, this.zoomEnd - this.zoomStart);
    const nextSpan = Math.max(MIN_ZOOM_SPAN, Math.min(1, curSpan * factor));
    const clampedCenter = Math.max(0, Math.min(1, centerNorm));
    let s = clampedCenter - nextSpan / 2;
    let e = clampedCenter + nextSpan / 2;
    if (s < 0) {
      e = Math.min(1, e - s);
      s = 0;
    }
    if (e > 1) {
      s = Math.max(0, s - (e - 1));
      e = 1;
    }
    this.zoomStart = s;
    this.zoomEnd = e;
    this.syncBrushGeometry();
    if (this.lastInput) {
      this.renderSwimlanes(this.lastInput);
    }
  }

  private resetZoom(): void {
    this.zoomStart = 0;
    this.zoomEnd = 1;
    this.syncBrushGeometry();
    if (this.lastInput) {
      this.renderSwimlanes(this.lastInput);
    }
  }

  private bindEvents(): void {
    // Resizer pointer & keyboard handling
    this.resizerEl.addEventListener("pointerdown", (e) => {
      if (this.isBottomSheetMode()) return;
      e.preventDefault();
      this.resizing = true;
      this.resizeY0 = e.clientY;
      this.resizeH0 = this.root.getBoundingClientRect().height || this.drawerHeightPx;
      try {
        this.resizerEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic pointer capture errors
      }
      document.body.dataset.resizing = "drawer";
    });
    this.resizerEl.addEventListener("pointermove", (e) => {
      if (!this.resizing) return;
      const nextH = this.resizeH0 + (this.resizeY0 - e.clientY);
      this.setDrawerHeight(nextH, false);
    });
    const endResize = () => {
      if (!this.resizing) return;
      this.resizing = false;
      delete document.body.dataset.resizing;
      saveDrawerHeight(this.drawerHeightPx);
    };
    this.resizerEl.addEventListener("pointerup", endResize);
    this.resizerEl.addEventListener("pointercancel", endResize);
    this.resizerEl.addEventListener("keydown", (e) => {
      if (this.isBottomSheetMode()) return;
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.setDrawerHeight(this.drawerHeightPx + 24, true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.setDrawerHeight(this.drawerHeightPx - 24, true);
      }
    });

    // Toolbar buttons
    this.root.querySelectorAll<HTMLButtonElement>("[data-tl-axis]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const axis = btn.dataset.tlAxis === "wall" ? "wall" : "index";
        this.cb.onAxisChange(axis);
      });
    });

    this.compressBtn.addEventListener("click", () => {
      const cur = this.lastInput?.compressGaps ?? true;
      this.cb.onCompressGapsChange(!cur);
    });

    this.groupRoleBtn.addEventListener("click", () => {
      this.groupByRole = !this.groupByRole;
      saveGroupByRole(this.groupByRole);
      this.groupRoleBtn.setAttribute("aria-pressed", String(this.groupByRole));
      if (this.lastInput) {
        this.renderSwimlanes(this.lastInput);
      }
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-tl-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const jump = btn.dataset.tlJump;
        if (jump === "prev-error") this.cb.onJumpTarget("error", "prev");
        else if (jump === "next-error") this.cb.onJumpTarget("error", "next");
        else if (jump === "next-prompt") this.cb.onJumpTarget("prompt", "next");
        else if (jump === "next-handoff") this.cb.onJumpTarget("handoff", "next");
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-tl-kind]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = (btn.dataset.tlKind || "all") as TimelineKindFilter;
        this.cb.onFilterChange(kind, this.searchInput.value);
      });
    });

    this.searchInput.addEventListener("input", () => {
      const kind = this.lastInput?.kindFilter ?? "all";
      this.cb.onFilterChange(kind, this.searchInput.value);
    });
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.cb.onSearchCycle(e.shiftKey ? "prev" : "next");
      } else if (e.key === "Escape" && this.searchInput.value) {
        e.preventDefault();
        e.stopPropagation();
        this.searchInput.value = "";
        this.cb.onFilterChange(this.lastInput?.kindFilter ?? "all", "");
      }
    });

    this.root.querySelector("[data-tl-drawer-hide]")?.addEventListener("click", () => {
      this.cb.onHide();
    });

    // Zoom buttons
    this.root.querySelectorAll<HTMLButtonElement>("[data-tl-zoom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.tlZoom;
        const center = (this.zoomStart + this.zoomEnd) / 2;
        if (act === "in") this.setZoom(center, 0.65);
        else if (act === "out") this.setZoom(center, 1.45);
        else if (act === "fit") this.resetZoom();
      });
    });

    // Ctrl/Cmd + Wheel zoom on swimlanes viewport
    this.swimlanesBodyEl.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const firstTrack = this.swimlanesBodyEl.querySelector<HTMLElement>(".lane-track");
          const trackRect = firstTrack?.getBoundingClientRect();
          let trackLeft: number;
          let trackW: number;
          if (trackRect && trackRect.width > 0) {
            trackLeft = trackRect.left;
            trackW = trackRect.width;
          } else {
            const rect = this.swimlanesBodyEl.getBoundingClientRect();
            const cs = getComputedStyle(this.swimlanesBodyEl);
            const railW = Number.parseFloat(cs.getPropertyValue("--rail-w")) || 146;
            const laneGap = Number.parseFloat(cs.getPropertyValue("--lane-gap")) || 8;
            const padLeft = Number.parseFloat(cs.paddingLeft) || 12;
            const padRight = Number.parseFloat(cs.paddingRight) || 12;
            trackLeft = rect.left + padLeft + railW + laneGap;
            trackW = Math.max(1, rect.width - padLeft - padRight - railW - laneGap);
          }
          const localFrac = Math.max(0, Math.min(1, (e.clientX - trackLeft) / trackW));
          const centerNorm = this.zoomStart + localFrac * (this.zoomEnd - this.zoomStart);
          this.setZoom(centerNorm, e.deltaY < 0 ? 0.8 : 1.25);
        }
      },
      { passive: false }
    );

    // Minimap zoom/pan brush
    this.minimapTrackEl.addEventListener("pointerdown", (e) => {
      const target = e.target as HTMLElement | null;
      const handle = target?.closest<HTMLElement>("[data-brush]");
      const rect = this.minimapTrackEl.getBoundingClientRect();
      this.brushOriginX = e.clientX;
      this.brushStart0 = this.zoomStart;
      this.brushEnd0 = this.zoomEnd;

      if (handle?.dataset.brush === "left") {
        this.brushMode = "left";
      } else if (handle?.dataset.brush === "right") {
        this.brushMode = "right";
      } else if (target?.closest("[data-tl-mm-brush]")) {
        this.brushMode = "pan";
      } else {
        const clickFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
        const span = Math.max(MIN_ZOOM_SPAN, this.zoomEnd - this.zoomStart);
        const ns = Math.max(0, Math.min(1 - span, clickFrac - span / 2));
        this.zoomStart = ns;
        this.zoomEnd = ns + span;
        this.brushMode = "pan";
        this.brushStart0 = this.zoomStart;
        this.brushEnd0 = this.zoomEnd;
        this.syncBrushGeometry();
        if (this.lastInput) {
          this.renderSwimlanes(this.lastInput);
        }
      }
      try {
        this.minimapTrackEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic pointer capture errors
      }
    });

    this.minimapTrackEl.addEventListener("pointermove", (e) => {
      if (!this.brushMode) return;
      const rect = this.minimapTrackEl.getBoundingClientRect();
      const dx = (e.clientX - this.brushOriginX) / Math.max(1, rect.width);
      if (this.brushMode === "pan") {
        const span = this.brushEnd0 - this.brushStart0;
        const ns = Math.max(0, Math.min(1 - span, this.brushStart0 + dx));
        this.zoomStart = ns;
        this.zoomEnd = ns + span;
      } else if (this.brushMode === "left") {
        this.zoomStart = Math.max(0, Math.min(this.zoomEnd - MIN_ZOOM_SPAN, this.brushStart0 + dx));
      } else if (this.brushMode === "right") {
        this.zoomEnd = Math.min(1, Math.max(this.zoomStart + MIN_ZOOM_SPAN, this.brushEnd0 + dx));
      }
      this.syncBrushGeometry();
      if (this.lastInput) {
        this.renderSwimlanes(this.lastInput);
      }
    });

    const stopBrush = () => {
      this.brushMode = null;
    };
    this.minimapTrackEl.addEventListener("pointerup", stopBrush);
    this.minimapTrackEl.addEventListener("pointercancel", stopBrush);

    // Delegated clicks inside swimlanes
    this.swimlanesBodyEl.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const roleToggleBtn = target.closest<HTMLButtonElement>("[data-tl-role-toggle]");
      if (roleToggleBtn) {
        const roleKey = roleToggleBtn.dataset.tlRoleToggle;
        if (roleKey) {
          if (this.expandedRoleKeys.has(roleKey)) this.expandedRoleKeys.delete(roleKey);
          else this.expandedRoleKeys.add(roleKey);
          if (this.lastInput) {
            this.renderSwimlanes(this.lastInput);
          }
        }
        return;
      }

      const laneBtn = target.closest<HTMLButtonElement>("[data-toggle-lane]");
      if (laneBtn) {
        const id = laneBtn.dataset.toggleLane;
        if (id) {
          if (this.collapsedAgents.has(id)) this.collapsedAgents.delete(id);
          else this.collapsedAgents.add(id);
          if (this.lastInput) {
            this.renderSwimlanes(this.lastInput);
          }
        }
        return;
      }

      const seekEl = target.closest<HTMLElement>("[data-seek-idx]");
      if (seekEl) {
        const idx = Number.parseInt(seekEl.dataset.seekIdx ?? "", 10);
        if (Number.isFinite(idx) && idx >= 0 && this.lastInput) {
          const total = this.lastInput.model.eventCount;
          this.cb.onSeekIndex(idx, idx >= total - 1);
        }
      }
    });
  }

  private syncToolbar(input: SwimlaneRenderInput): void {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tl-axis]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.tlAxis === input.axis));
    });

    this.compressBtn.hidden = input.axis !== "wall";
    this.compressBtn.setAttribute("aria-pressed", String(input.compressGaps));
    this.groupRoleBtn.setAttribute("aria-pressed", String(this.groupByRole));

    this.root.querySelectorAll<HTMLButtonElement>("[data-tl-kind]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.tlKind === input.kindFilter));
    });

    if (this.searchInput.value !== input.searchQuery) {
      this.searchInput.value = input.searchQuery;
    }

    const prevErrBtn = this.root.querySelector<HTMLButtonElement>('[data-tl-jump="prev-error"]');
    const nextErrBtn = this.root.querySelector<HTMLButtonElement>('[data-tl-jump="next-error"]');
    const promptBtn = this.root.querySelector<HTMLButtonElement>('[data-tl-jump="next-prompt"]');
    const handoffBtn = this.root.querySelector<HTMLButtonElement>('[data-tl-jump="next-handoff"]');
    if (prevErrBtn) prevErrBtn.disabled = input.model.errorIndices.length === 0;
    if (nextErrBtn) nextErrBtn.disabled = input.model.errorIndices.length === 0;
    if (promptBtn) promptBtn.disabled = input.model.promptIndices.length === 0;
    if (handoffBtn) handoffBtn.disabled = input.model.handoffIndices.length === 0;
  }

  private syncSearchCount(filterResult: TimelineFilterResult | null): void {
    if (!filterResult || !filterResult.active) {
      this.searchCountEl.hidden = true;
      this.searchCountEl.textContent = "";
      return;
    }
    this.searchCountEl.hidden = false;
    const count = filterResult.orderedMatches.length;
    this.searchCountEl.textContent = count === 1 ? "1 match" : `${count} matches`;
  }

  private syncBrushGeometry(): void {
    const span = Math.max(MIN_ZOOM_SPAN, this.zoomEnd - this.zoomStart);
    this.mmBrushEl.style.left = `${(this.zoomStart * 100).toFixed(2)}%`;
    this.mmBrushEl.style.width = `${(span * 100).toFixed(2)}%`;
    const zoomFactor = 1 / span;
    this.zoomLabelEl.textContent = `${zoomFactor.toFixed(1)}×`;
  }

  private renderMinimap(model: TimelineModel): void {
    this.syncBrushGeometry();
    if (model === this.lastMinimapModelRef) {
      return;
    }
    this.lastMinimapModelRef = model;

    if (model.eventCount === 0) {
      this.minimapDensityEl.innerHTML = "";
      return;
    }

    const parts: string[] = [];
    let maxBucketCount = 1;
    for (const b of model.densityBuckets) {
      if (b.count > maxBucketCount) maxBucketCount = b.count;
    }
    for (const b of model.densityBuckets) {
      const h = Math.max(20, Math.min(82, Math.round((b.count / maxBucketCount) * 78)));
      const pos = (b.posNorm * 100).toFixed(2);
      parts.push(`<span class="mm-bar" style="left:${pos}%;height:${h}%"></span>`);
    }
    for (const p of model.pins) {
      const pos = (p.posNorm * 100).toFixed(2);
      const col =
        p.pinType === "error"
          ? "var(--status-err-dot)"
          : p.pinType === "prompt"
            ? "var(--status-wait-dot)"
            : p.pinType === "handoff"
              ? "var(--accent)"
              : "var(--status-think-dot)";
      parts.push(`<span class="mm-pin" style="left:${pos}%;background:${col}"></span>`);
    }
    this.minimapDensityEl.innerHTML = parts.join("");
  }

  private renderSwimlanes(input: SwimlaneRenderInput): void {
    const { model, filterResult, labelMap } = input;

    if (model.eventCount === 0 || model.lanes.length === 0) {
      if (this.lastOverlaySignature !== "empty" || this.lastRenderedModelRef !== model) {
        this.lastOverlaySignature = "empty";
        this.lastRenderedModelRef = model;
        this.swimlanesBodyEl.innerHTML = `<div class="swimlanes-empty">Waiting for session telemetry…</div>`;
      }
      return;
    }

    const isCoarse =
      typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches);
    const rowStridePx = isCoarse ? COARSE_ROW_STRIDE_PX : FINE_ROW_STRIDE_PX;
    const rowCenterOffset = isCoarse ? 22 : 14;

    const collapsedKey = Array.from(this.collapsedAgents).sort().join(",");
    const expandedKey = this.groupByRole
      ? Array.from(this.expandedRoleKeys).sort().join(",")
      : "";
    const filterKey = `${input.kindFilter}|${input.searchQuery.trim()}|${filterResult.orderedMatches.length}`;
    const labelKey = Array.from(labelMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(";");
    const sig = `${model.eventCount}:${model.projection.axis}:${model.projection.compressGaps}:${model.lanes.length}:${model.pins.length}:${model.projection.firstEpoch}:${model.projection.lastEpoch}:${this.zoomStart.toFixed(4)}:${this.zoomEnd.toFixed(4)}:${isCoarse ? 1 : 0}:${this.groupByRole ? 1 : 0}:${expandedKey}:${collapsedKey}:${filterKey}:${labelKey}`;

    if (sig === this.lastOverlaySignature && this.lastRenderedModelRef === model) {
      this.applyPlayheadStyle(model, input.cursorIndex, input.liveTail);
      this.applyPassiveStyle(model, input.highlightedEventId);
      return;
    }

    this.lastOverlaySignature = sig;
    this.lastRenderedModelRef = model;
    const prevScrollTop = this.swimlanesBodyEl.scrollTop;
    const prevScrollLeft = this.swimlanesBodyEl.scrollLeft;

    let restoreFocusSelector: string | null = null;
    if (typeof document !== "undefined") {
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== this.swimlanesBodyEl && this.swimlanesBodyEl.contains(active)) {
        const roleKey = active.getAttribute("data-tl-role-toggle");
        const laneId = active.getAttribute("data-toggle-lane");
        const pinEvId = active.getAttribute("data-pin-ev-id");
        if (roleKey !== null) {
          restoreFocusSelector = `[data-tl-role-toggle="${escapeAttrSelector(roleKey)}"]`;
        } else if (laneId !== null) {
          restoreFocusSelector = `[data-toggle-lane="${escapeAttrSelector(laneId)}"]`;
        } else if (pinEvId !== null) {
          restoreFocusSelector = `[data-pin-ev-id="${escapeAttrSelector(pinEvId)}"]`;
        }
      }
    }

    const firstEpoch = model.projection.firstEpoch;
    const filtering = filterResult.active;
    const matched = filterResult.matchedSet;
    const laneLabelById = new Map<string, string>();
    for (const l of model.lanes) {
      if (l.label) laneLabelById.set(l.agentId, l.label);
    }

    const grouped = this.groupByRole
      ? buildRoleGroupedLanes(model.lanes, model.arcs, this.expandedRoleKeys)
      : null;
    const visibleRowCount = grouped ? grouped.rows.length : model.lanes.length;
    const visibleArcs: ReadonlyArray<TimelineHandoffArc> = grouped ? grouped.arcs : model.arcs;

    const breaksHtml = model.projection.breaks
      .map((b) => {
        const p = this.toZoomPct(b.posNorm);
        if (p < -4 || p > 104) return "";
        const frac = (p / 100).toFixed(4);
        return `<div class="idle-break-col" style="left:calc(var(--rail-w) + var(--lane-gap, 8px) + (100% - var(--rail-w) - var(--lane-gap, 8px)) * ${frac})"><span class="idle-break-badge">${escHtml(b.label)}</span></div>`;
      })
      .join("");

    const svgHeight = Math.max(rowStridePx, visibleRowCount * rowStridePx);
    const arcPaths = visibleArcs
      .map((a) => {
        if (a.fromLaneIdx === a.toLaneIdx) return "";
        const xPct = this.toZoomPct(a.posNorm);
        if (xPct < -5 || xPct > 105) return "";
        const y1 = a.fromLaneIdx * rowStridePx + rowCenterOffset;
        const y2 = a.toLaneIdx * rowStridePx + rowCenterOffset;
        const x = xPct * 10;
        const cx = Math.min(992, x + 28);
        const dim = filtering && !matched.has(a.index);
        return `<path d="M ${x.toFixed(1)} ${y1} C ${cx.toFixed(1)} ${y1}, ${cx.toFixed(1)} ${y2}, ${x.toFixed(1)} ${y2}" fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-dasharray="3 2" opacity="${dim ? 0.15 : 0.72}" />`;
      })
      .join("");

    const rowsHtml = grouped
      ? grouped.rows
          .map((row) =>
            this.renderGroupedRowHtml(
              row,
              firstEpoch,
              filtering,
              matched,
              input.highlightedEventId,
              labelMap,
              laneLabelById
            )
          )
          .join("")
      : model.lanes
          .map((lane) =>
            this.renderFlatLaneRowHtml(
              lane,
              firstEpoch,
              filtering,
              matched,
              input.highlightedEventId,
              labelMap,
              laneLabelById
            )
          )
          .join("");

    this.swimlanesBodyEl.innerHTML = `
      <div class="swimlanes-overlay">
        ${breaksHtml}
        <svg class="handoff-svg" viewBox="0 0 1000 ${svgHeight}" preserveAspectRatio="none" aria-hidden="true">${arcPaths}</svg>
        <div class="passive-line" data-tl-passive-line hidden></div>
        <div class="playhead-line" data-tl-playhead-line hidden></div>
        ${rowsHtml}
      </div>
    `;

    this.applyPlayheadStyle(model, input.cursorIndex, input.liveTail);
    this.applyPassiveStyle(model, input.highlightedEventId);

    if (prevScrollTop > 0) this.swimlanesBodyEl.scrollTop = prevScrollTop;
    if (prevScrollLeft > 0) this.swimlanesBodyEl.scrollLeft = prevScrollLeft;
    if (restoreFocusSelector) {
      const target = this.swimlanesBodyEl.querySelector<HTMLElement>(restoreFocusSelector);
      target?.focus?.({ preventScroll: true });
    }
  }

  private renderFlatLaneRowHtml(
    lane: TimelineAgentLane,
    firstEpoch: number,
    filtering: boolean,
    matched: Set<number>,
    highlightedEventId: string | null,
    labelMap: Map<string, string>,
    laneLabelById: Map<string, string>
  ): string {
    const isCol = this.collapsedAgents.has(lane.agentId);
    const displayName = formatActorName(lane.agentId, labelMap, lane.label);
    const dotColor = LANE_COLORS[lane.colorIndex % LANE_COLORS.length] ?? LANE_COLORS[0];
    const indentPx = Math.min(20, lane.depth * 8);

    const railHtml = `
      <button
        type="button"
        class="lane-agent-btn"
        data-toggle-lane="${escHtml(lane.agentId)}"
        aria-expanded="${String(!isCol)}"
        title="${escHtml(displayName)}"
        style="${indentPx > 0 ? `padding-left:${6 + indentPx}px;` : ""}"
      >
        <span class="lane-depth-dot" style="background:${dotColor}" aria-hidden="true"></span>
        <span class="lane-agent-name">${escHtml(displayName)}</span>
      </button>
    `;

    return this.renderLaneRowWithTrack({
      lane,
      rowClass: `lane-row${isCol ? " collapsed" : ""}`,
      railHtml,
      displayName,
      firstEpoch,
      filtering,
      matched,
      highlightedEventId,
      labelMap,
      laneLabelById,
    });
  }

  private renderGroupedRowHtml(
    row: TimelineDisplayRow,
    firstEpoch: number,
    filtering: boolean,
    matched: Set<number>,
    highlightedEventId: string | null,
    labelMap: Map<string, string>,
    laneLabelById: Map<string, string>
  ): string {
    const lane = row.lane;
    const isCol = this.collapsedAgents.has(lane.agentId);
    const dotColor = LANE_COLORS[lane.colorIndex % LANE_COLORS.length] ?? LANE_COLORS[0];

    if (row.isRoleGroup && row.memberCount > 1) {
      const displayName = row.roleLabel || lane.label;
      const toggleAria = `${row.expanded ? "Collapse" : "Expand"} ${displayName} instances (${row.memberCount})`;
      const roleTitle = `${displayName} (${row.memberCount} instances)`;
      const laneAria = `Toggle ${displayName} track (${row.memberCount} instances)`;
      const railHtml = `
        <div class="lane-role-rail">
          <button
            type="button"
            class="lane-role-toggle"
            data-tl-role-toggle="${escHtml(row.roleKey)}"
            aria-expanded="${String(row.expanded)}"
            aria-label="${escHtml(toggleAria)}"
            title="${escHtml(toggleAria)}"
          >${row.expanded ? "▾" : "▸"}</button>
          <button
            type="button"
            class="lane-agent-btn lane-role-btn"
            data-toggle-lane="${escHtml(lane.agentId)}"
            aria-expanded="${String(!isCol)}"
            aria-label="${escHtml(laneAria)}"
            title="${escHtml(roleTitle)}"
          >
            <span class="lane-depth-dot" style="background:${dotColor}" aria-hidden="true"></span>
            <span class="lane-agent-name">${escHtml(displayName)}</span>
            <span class="lane-role-count">×${row.memberCount}</span>
          </button>
        </div>
      `;
      return this.renderLaneRowWithTrack({
        lane,
        rowClass: `lane-row is-role-group${row.expanded ? " is-expanded" : ""}${isCol ? " collapsed" : ""}`,
        railHtml,
        displayName,
        firstEpoch,
        filtering,
        matched,
        highlightedEventId,
        labelMap,
        laneLabelById,
      });
    }

    if (row.isRoleGroup) {
      const displayName =
        row.roleKey === "root"
          ? formatActorName(lane.agentId, labelMap, lane.label)
          : row.roleLabel || formatActorName(lane.agentId, labelMap, lane.label);
      const railHtml = `
        <button
          type="button"
          class="lane-agent-btn"
          data-toggle-lane="${escHtml(lane.agentId)}"
          aria-expanded="${String(!isCol)}"
          title="${escHtml(displayName)}"
        >
          <span class="lane-depth-dot" style="background:${dotColor}" aria-hidden="true"></span>
          <span class="lane-agent-name">${escHtml(displayName)}</span>
        </button>
      `;
      return this.renderLaneRowWithTrack({
        lane,
        rowClass: `lane-row${isCol ? " collapsed" : ""}`,
        railHtml,
        displayName,
        firstEpoch,
        filtering,
        matched,
        highlightedEventId,
        labelMap,
        laneLabelById,
      });
    }

    const displayName = formatActorName(lane.agentId, labelMap, lane.label);
    const railHtml = `
      <button
        type="button"
        class="lane-agent-btn"
        data-toggle-lane="${escHtml(lane.agentId)}"
        aria-expanded="${String(!isCol)}"
        title="${escHtml(displayName)}"
      >
        <span class="lane-depth-dot" style="background:${dotColor}" aria-hidden="true"></span>
        <span class="lane-agent-name">${escHtml(displayName)}</span>
      </button>
    `;
    return this.renderLaneRowWithTrack({
      lane,
      rowClass: `lane-row is-role-member${isCol ? " collapsed" : ""}`,
      railHtml,
      displayName,
      firstEpoch,
      filtering,
      matched,
      highlightedEventId,
      labelMap,
      laneLabelById,
    });
  }

  private renderLaneRowWithTrack(opts: {
    lane: TimelineAgentLane;
    rowClass: string;
    railHtml: string;
    displayName: string;
    firstEpoch: number;
    filtering: boolean;
    matched: Set<number>;
    highlightedEventId: string | null;
    labelMap: Map<string, string>;
    laneLabelById: Map<string, string>;
  }): string {
    const {
      lane,
      rowClass,
      railHtml,
      displayName,
      firstEpoch,
      filtering,
      matched,
      highlightedEventId,
      labelMap,
      laneLabelById,
    } = opts;

    const spansHtml = lane.spans
      .map((s) => {
        const l = this.toZoomPct(s.startNorm);
        const r = this.toZoomPct(s.endNorm);
        if (r < 0 || l > 100) return "";
        const clRaw = Math.max(0, l);
        const cr = Math.min(100, r);
        const w = Math.min(100, Math.max(1.2, cr - clRaw));
        const cl = Math.min(100 - w, Math.max(0, clRaw));
        let spanMatched = !filtering;
        if (filtering) {
          for (let idx = s.startIdx; idx <= s.endIdx; idx++) {
            if (matched.has(idx)) {
              spanMatched = true;
              break;
            }
          }
        }
        const statusClass = s.status === "BLOCKED" ? "BLOCKED" : s.status;
        const tc = fmtTimecode(s.startEpoch - firstEpoch);
        const spanActor =
          s.agentId && s.agentId !== lane.agentId
            ? formatActorName(s.agentId, labelMap, labelMap.get(s.agentId) ?? laneLabelById.get(s.agentId))
            : displayName;
        return `<span class="lane-span ${statusClass}${spanMatched ? "" : " is-dim"}" data-seek-idx="${s.startIdx}" style="left:${cl.toFixed(2)}%;width:${w.toFixed(2)}%" title="${escHtml(spanActor)} · ${escHtml(s.status)}: ${escHtml(trunc(s.summary, 64))} (${tc})"></span>`;
      })
      .join("");

    const pinsHtml = lane.pins
      .map((p) => {
        const left = this.toZoomPct(p.posNorm);
        if (left < 0 || left > 100) return "";
        const isDim = filtering && !matched.has(p.index);
        const isPassive = highlightedEventId === p.eventId;
        const tc = fmtTimecode(p.epoch - firstEpoch);
        const pinActor =
          p.agentId && p.agentId !== lane.agentId
            ? formatActorName(p.agentId, labelMap, labelMap.get(p.agentId) ?? laneLabelById.get(p.agentId))
            : displayName;
        const ariaLabel = `${pinActor} ${p.pinType}: ${trunc(p.summary, 80)} at ${tc}`;
        return `<button type="button" class="lane-pin ${p.pinType}${isDim ? " is-dim" : ""}${isPassive ? " is-passive" : ""}" data-pin-ev-id="${escHtml(p.eventId)}" data-seek-idx="${p.index}" style="left:${left.toFixed(2)}%" aria-label="${escHtml(ariaLabel)}" title="${escHtml(trunc(p.summary, 72))} (${tc})"></button>`;
      })
      .join("");

    return `
      <div class="${rowClass}">
        ${railHtml}
        <div class="lane-track">
          ${spansHtml}
          ${pinsHtml}
        </div>
      </div>
    `;
  }

  private applyPlayheadStyle(model: TimelineModel, cursorIndex: number, liveTail: boolean): void {
    const el = this.swimlanesBodyEl.querySelector<HTMLElement>("[data-tl-playhead-line]");
    if (!el) return;
    if (model.eventCount === 0 || cursorIndex < 0) {
      el.hidden = true;
      return;
    }
    const safeIdx = Math.max(0, Math.min(cursorIndex, model.eventCount - 1));
    const norm = model.projection.normByIndex[safeIdx] ?? 1;
    const pct = this.toZoomPct(norm);
    if (pct < 0 || pct > 100) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.classList.toggle("history", !liveTail);
    const frac = (pct / 100).toFixed(4);
    el.style.left = `calc(var(--rail-w) + var(--lane-gap, 8px) + (100% - var(--rail-w) - var(--lane-gap, 8px)) * ${frac})`;
  }

  private applyPassiveStyle(model: TimelineModel, highlightedEventId: string | null): void {
    const lineEl = this.swimlanesBodyEl.querySelector<HTMLElement>("[data-tl-passive-line]");
    if (lineEl) {
      const pIdx = highlightedEventId ? model.indexByEventId.get(highlightedEventId) : undefined;
      if (pIdx === undefined || pIdx < 0) {
        lineEl.hidden = true;
      } else {
        const norm = model.projection.normByIndex[pIdx] ?? 0;
        const pct = this.toZoomPct(norm);
        if (pct < 0 || pct > 100) {
          lineEl.hidden = true;
        } else {
          lineEl.hidden = false;
          const frac = (pct / 100).toFixed(4);
          lineEl.style.left = `calc(var(--rail-w) + var(--lane-gap, 8px) + (100% - var(--rail-w) - var(--lane-gap, 8px)) * ${frac})`;
        }
      }
    }

    this.swimlanesBodyEl
      .querySelectorAll<HTMLButtonElement>(".lane-pin[data-pin-ev-id]")
      .forEach((pinEl) => {
        pinEl.classList.toggle(
          "is-passive",
          Boolean(highlightedEventId && pinEl.dataset.pinEvId === highlightedEventId)
        );
      });
  }
}
