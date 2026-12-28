import { fetchBoard, fetchWorkspaceStatus, getBoardCriticalPath } from "../api.js";
import {
  mountWorkspaceOnboardingBanner,
  mountWorkspaceOnboardingCard,
} from "../components/WorkspaceOnboardingCard.js";
import type {
  BoardApiResponse,
  BoardColumnPreset,
  BoardCriticalPathNode,
  BoardCriticalPathReport,
  BoardCriticalPathResponse,
  BoardData,
  BoardItem,
  BoardState,
  EmbedScope,
  RegisteredProject,
  TestrunRecord,
  WorkspaceSetupStatus,
} from "../types.js";
import { copyTextSafe, escHtml, fmtContextWindow, fmtTokens, trunc } from "../utils.js";
import { renderIcon } from "../utils/icons.js";
import { attachPanelResizer, type PanelResizerHandle } from "../utils/panelResizer.js";
import {
  type BoardViewMode,
  buildFeatureSwimlanes,
  buildWorkItemHierarchy,
  computeChildSummary,
  deriveFallbackFeatureTitle,
  type FeatureLaneMeta,
  formatStateLabel,
  getEffectivePresetGroups,
  type GroupingMode,
  KANBAN_DONE_COMPACT_LIMIT,
  mergeFeatureSessions,
  ownGet,
  pickDeterministicFallbackColor,
  type PresetLayoutPlan,
  readStoredCollapsedLanes,
  readStoredCollapsedSublanes,
  readStoredColumnPreset,
  readStoredExpandedStories,
  readStoredGroupingMode,
  readStoredHeaderCompactPref,
  readStoredViewMode,
  renderChildSummaryPillsHtml,
  renderColumnBackdropHtml,
  renderFeatureChipHtml,
  renderMatrixHeaderHtml,
  renderSessionLineageHtml,
  renderSessionPillHtml,
  renderStateGlyphHtml,
  renderWorkItemTypeIconHtml,
  resolveClientColumnPresets,
  resolveEffectiveParentId,
  resolveFeatureColorTokens,
  resolveItemColumnId,
  stateBadgeClass,
  SWIMLANE_DONE_COMPACT_LIMIT,
  UNASSIGNED_FEATURE_SLUG,
  type WorkItemHierarchy,
  writeStoredCollapsedLanes,
  writeStoredCollapsedSublanes,
  writeStoredColumnPreset,
  writeStoredExpandedStories,
  writeStoredGroupingMode,
  writeStoredHeaderCompact,
  writeStoredViewMode,
} from "./boardSwimlanes.js";

const SEVERITY_ORDER: Record<string, number> = { S1: 0, S2: 1, S3: 2, S4: 3 };

const SVG_SHIELD_CLEAR =
  '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2l5.5 2.2v4.4c0 3.6-2.3 6.2-5.5 7-3.2-.8-5.5-3.4-5.5-7V5.4L10 3.2z"/><path d="M7.6 10.2l1.6 1.6 3.3-3.4"/></svg>';
const SVG_SHIELD_WARN =
  '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2l5.5 2.2v4.4c0 3.6-2.3 6.2-5.5 7-3.2-.8-5.5-3.4-5.5-7V5.4L10 3.2z"/><path d="M10 7.2v3.3M10 13.3h.01"/></svg>';
const SVG_CHEVRON_LEFT =
  '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 5.5L7.5 10l5 4.5"/></svg>';
const SVG_CHEVRON_DOWN =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
const SVG_CHEVRON_UP =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>';
const SVG_DEP_ARROW =
  '<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4v7.5a2 2 0 0 0 2 2h8"/><path d="M12 10.5l3 3-3 3"/></svg>';

type QuickFilter = "all" | "bugs" | "handoffs" | "qa_blocked" | "blocked";
type CoverSubTab = "board" | "bugs" | "qa";
type SideTab = "inspector" | "bugs" | "qa";
type TriggerKind =
  | "bug-row"
  | "k-card"
  | "k-card-trigger"
  | "nested-child-row"
  | "tb-card"
  | "sublane-select-btn"
  | "issue-row-btn";

export interface AgileBoardCallbacks {
  onJumpToLiveStudio: (projectId: string, sessionId?: string) => void;
  onProjectsDiscovered: (projects: RegisteredProject[]) => void;
  onWorkspaceConfigured?: (status: WorkspaceSetupStatus) => void | Promise<void>;
}

export class AgileBoardView {
  private root: HTMLElement;
  private cb: AgileBoardCallbacks;
  private currentProject = "";
  private currentWorkspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
  };

  private sprintFilter: string | null = null;
  private searchQuery = "";
  private quickFilter: QuickFilter = "all";
  private featureFilter = "all";
  private roleFilter = "all";
  private typeFilter = "all";
  private showDone = true;
  private backlogToggleOverride: boolean | null = null;
  private showArchived = false;
  private viewMode: BoardViewMode = readStoredViewMode();
  private groupingMode: GroupingMode = readStoredGroupingMode();
  private storedPresetId: string | null = readStoredColumnPreset();
  private headerCompact: boolean;
  private coverStage = "all";
  private coverSub: CoverSubTab = "board";
  private sideTab: SideTab = "inspector";
  private showBoardGuide = false;
  private openTips = new Set<string>();
  private selectedItemId: string | null = null;
  private selectedRunId: string | null = null;

  private collapsedLanes = new Set<string>();
  private collapsedLanesHydratedProject = "";
  private collapsedLanesUserModified = false;
  private expandedStories = new Set<string>();
  private expandedStoriesHydratedProject = "";
  private expandedStoriesUserModified = false;
  private collapsedSublanes = new Set<string>();
  private collapsedSublanesHydratedProject = "";
  private expandedDoneCells = new Set<string>();
  private lastScrollKey = "";

  private data: BoardApiResponse | null = null;
  private criticalPathReport: BoardCriticalPathReport | null = null;
  private criticalPathLoading = false;
  private criticalPathError: string | null = null;
  private showCriticalPath = false;
  private criticalPathUserToggled = false;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private loading = false;
  private errorMsg: string | null = null;
  private loadSeq = 0;
  private cpmSeq = 0;
  private lastPayloadKey = "";
  private pendingRender = false;
  private boardResizer: PanelResizerHandle | null = null;

  private sheetDialog: HTMLDialogElement | null = null;
  private lastTriggerItemId: string | null = null;
  private lastTriggerKind: TriggerKind = "k-card";
  private boundScroller: HTMLElement | null = null;
  private onScrollerScroll: (() => void) | null = null;
  private onDocKeyDown: (e: KeyboardEvent) => void;
  private onRootFocusOut: () => void;

  constructor(root: HTMLElement, cb: AgileBoardCallbacks) {
    this.root = root;
    this.cb = cb;
    const storedCompact = readStoredHeaderCompactPref();
    this.headerCompact = storedCompact !== null ? storedCompact : this.isCoverViewport();

    this.onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (this.sheetDialog?.open) return;
      if (document.querySelector("dialog[open]")) return;
      if (!this.selectedItemId) return;
      const active = document.activeElement;
      if (active && !this.root.contains(active)) return;
      if (active instanceof HTMLInputElement && active.type === "search" && active.value) {
        return;
      }
      const prev = this.selectedItemId;
      this.selectedItemId = null;
      const trigger = this.findFocusableItemTrigger(prev, this.lastTriggerKind);
      const restoreSel = trigger
        ? `.${this.lastTriggerKind}[data-item-id="${this.cssEscape(prev)}"]`
        : `[data-item-id="${this.cssEscape(prev)}"]`;
      this.render(restoreSel);
    };
    document.addEventListener("keydown", this.onDocKeyDown);

    this.onRootFocusOut = () => {
      if (!this.pendingRender) return;
      queueMicrotask(() => {
        if (this.pendingRender && !this.isFormControlFocused()) {
          this.pendingRender = false;
          this.render();
        }
      });
    };
    this.root.addEventListener?.("focusout", this.onRootFocusOut);

    this.render();
  }

  private isFormControlFocused(): boolean {
    if (typeof document === "undefined") return false;
    const active = document.activeElement as { tagName?: string } | null;
    if (!active || typeof this.root.contains !== "function" || !this.root.contains(active as Node)) {
      return false;
    }
    const tag = typeof active.tagName === "string" ? active.tagName.toUpperCase() : "";
    return tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA";
  }

  private syncRefreshButtons(loading: boolean): void {
    this.root.querySelectorAll<HTMLButtonElement>("[data-board-refresh]").forEach((btn) => {
      btn.disabled = loading;
      const label = btn.querySelector("span");
      if (label) {
        label.textContent = loading ? "Refreshing…" : "Refresh";
      }
    });
  }

  public setEmbedScope(scope: EmbedScope): void {
    const unchanged =
      this.embedScope.embedMode === scope.embedMode &&
      this.embedScope.lockedIde === scope.lockedIde &&
      this.embedScope.lockedWorkspace === scope.lockedWorkspace &&
      Boolean(this.embedScope.mcpAppMode) === Boolean(scope.mcpAppMode);
    if (unchanged) return;
    this.embedScope = { ...scope };
    if (this.isFormControlFocused()) {
      this.pendingRender = true;
      return;
    }
    this.render();
  }

  private unbindScroller(): void {
    if (this.boundScroller && this.onScrollerScroll) {
      this.boundScroller.removeEventListener?.("scroll", this.onScrollerScroll);
    }
    this.boundScroller = null;
    this.onScrollerScroll = null;
  }

  public dispose(): void {
    this.loadSeq += 1;
    this.cpmSeq += 1;
    this.unbindScroller();
    this.boardResizer?.destroy();
    this.boardResizer = null;
    document.removeEventListener("keydown", this.onDocKeyDown);
    this.root.removeEventListener?.("focusout", this.onRootFocusOut);
    if (this.sheetDialog?.open) this.sheetDialog.close();
    this.sheetDialog?.remove();
    this.sheetDialog = null;
  }

  private effectiveCriticalPathSprintParam(): string | undefined {
    return this.sprintFilter && this.sprintFilter !== "all"
      ? this.sprintFilter
      : undefined;
  }

  private async refreshCriticalPath(opts?: {
    restoreFocusSelector?: string;
    silentLoading?: boolean;
  }): Promise<void> {
    if (!this.currentProject) return;
    const seq = this.loadSeq;
    const cpmSeq = ++this.cpmSeq;
    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    this.criticalPathLoading = true;
    this.criticalPathError = null;
    if (!opts?.silentLoading) {
      this.render(opts?.restoreFocusSelector);
    }
    try {
      const cpmRes = await getBoardCriticalPath({
        project: this.currentProject,
        workspace: effectiveWorkspace,
        sprint: this.effectiveCriticalPathSprintParam(),
        includeDone: true,
        embed: this.embedScope.embedMode,
        fallbackReport: this.data?.criticalPath ?? null,
      });
      if (seq !== this.loadSeq || cpmSeq !== this.cpmSeq) return;
      this.criticalPathReport = cpmRes.report;
      if (!this.criticalPathUserToggled) {
        this.showCriticalPath = Boolean(cpmRes.projectDesignEnabled);
      }
    } catch (err) {
      if (seq !== this.loadSeq || cpmSeq !== this.cpmSeq) return;
      this.criticalPathError = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === this.loadSeq && cpmSeq === this.cpmSeq) {
        this.criticalPathLoading = false;
        const activeId =
          typeof document !== "undefined"
            ? (document.activeElement as { id?: string } | null)?.id
            : undefined;
        const focusSel =
          activeId === "boardSprintSelect"
            ? "#boardSprintSelect"
            : opts?.restoreFocusSelector;
        this.render(focusSel);
      }
    }
  }

  public async load(projectId: string, workspace?: string): Promise<void> {
    const seq = ++this.loadSeq;
    const cpmSeq = ++this.cpmSeq;
    const nextWorkspace = workspace !== undefined ? workspace : this.currentWorkspace;
    const scopeChanged =
      projectId !== this.currentProject || nextWorkspace !== this.currentWorkspace;
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    if (scopeChanged) {
      this.sprintFilter = null;
      this.featureFilter = "all";
      this.coverStage = "all";
      this.selectedItemId = null;
      this.selectedRunId = null;
      this.expandedDoneCells.clear();
      this.collapsedLanesHydratedProject = "";
      this.collapsedLanesUserModified = false;
      this.collapsedLanes.clear();
      this.expandedStoriesHydratedProject = "";
      this.expandedStoriesUserModified = false;
      this.expandedStories.clear();
      this.collapsedSublanesHydratedProject = "";
      this.collapsedSublanes.clear();
      this.lastPayloadKey = "";
      this.criticalPathReport = null;
      this.criticalPathError = null;
      this.showCriticalPath = false;
      this.criticalPathUserToggled = false;
    }

    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    const isBackgroundReload = !scopeChanged && this.data !== null;
    this.loading = true;
    this.errorMsg = null;
    if (isBackgroundReload) {
      this.syncRefreshButtons(true);
    } else {
      this.render();
    }
    try {
      const cpmOpts = {
        project: projectId,
        workspace: effectiveWorkspace,
        sprint: this.effectiveCriticalPathSprintParam(),
        includeDone: true,
        embed: this.embedScope.embedMode,
      };
      const boardPromise = fetchBoard({
        project: projectId,
        workspace: effectiveWorkspace,
        showDone: true,
        embed: this.embedScope.embedMode,
        ide: this.embedScope.lockedIde ?? undefined,
      });
      const cpmPromise = this.embedScope.mcpAppMode
        ? Promise.resolve<BoardCriticalPathResponse | null>(null)
        : getBoardCriticalPath(cpmOpts);

      const [boardSettled, cpmSettled] = await Promise.allSettled([
        boardPromise,
        cpmPromise,
      ]);
      if (seq !== this.loadSeq) return;
      if (boardSettled.status === "rejected") {
        throw boardSettled.reason;
      }
      const res = boardSettled.value;
      this.data = res;

      if (this.embedScope.mcpAppMode) {
        if (res.criticalPath) {
          const cpmRes = await getBoardCriticalPath({
            ...cpmOpts,
            fallbackReport: res.criticalPath,
          });
          if (seq !== this.loadSeq || cpmSeq !== this.cpmSeq) return;
          this.criticalPathReport = cpmRes.report;
          this.criticalPathError = null;
          if (!this.criticalPathUserToggled) {
            this.showCriticalPath = Boolean(cpmRes.projectDesignEnabled);
          }
        } else if (cpmSeq === this.cpmSeq) {
          this.criticalPathReport = null;
          if (!this.criticalPathUserToggled) {
            this.showCriticalPath = false;
          }
        }
      } else if (cpmSeq === this.cpmSeq) {
        if (cpmSettled.status === "fulfilled" && cpmSettled.value) {
          this.criticalPathReport = cpmSettled.value.report;
          this.criticalPathError = null;
          if (!this.criticalPathUserToggled) {
            this.showCriticalPath = Boolean(cpmSettled.value.projectDesignEnabled);
          }
        } else if (cpmSettled.status === "rejected") {
          this.criticalPathReport = null;
          this.criticalPathError =
            cpmSettled.reason instanceof Error
              ? cpmSettled.reason.message
              : String(cpmSettled.reason);
        }
      }

      if (res.workspaceStatus) {
        this.workspaceStatus = res.workspaceStatus;
      } else if (!res.board) {
        try {
          const wsStatus = await fetchWorkspaceStatus({
            project: projectId,
            workspace: effectiveWorkspace,
          });
          if (seq !== this.loadSeq) return;
          this.workspaceStatus = wsStatus;
        } catch {
          if (seq !== this.loadSeq) return;
          this.workspaceStatus = null;
        }
      } else {
        this.workspaceStatus = null;
      }
      if (!res.board && res.error && !this.workspaceStatus) {
        this.errorMsg = res.error;
      }
      if (Array.isArray(res.projects) && res.projects.length > 0) {
        this.cb.onProjectsDiscovered(res.projects);
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorMsg = err instanceof Error ? err.message : String(err);
      try {
        const wsStatus = await fetchWorkspaceStatus({
          project: projectId,
          workspace: effectiveWorkspace,
        });
        if (seq !== this.loadSeq) return;
        this.workspaceStatus = wsStatus;
      } catch {
        if (seq !== this.loadSeq) return;
        this.workspaceStatus = null;
      }
    } finally {
      if (seq !== this.loadSeq) return;
      this.loading = false;
      let nextKey = "";
      try {
        nextKey = JSON.stringify({
          data: this.data,
          ws: this.workspaceStatus,
          err: this.errorMsg,
          cpm: this.criticalPathReport,
        });
      } catch {
        nextKey = `${Date.now()}`;
      }
      if (isBackgroundReload && nextKey === this.lastPayloadKey) {
        this.syncRefreshButtons(false);
        return;
      }
      this.lastPayloadKey = nextKey;
      if (this.isFormControlFocused()) {
        this.syncRefreshButtons(false);
        this.pendingRender = true;
        return;
      }
      this.render();
    }
  }

  private isCoverViewport(): boolean {
    return typeof window !== "undefined" && window.matchMedia("(max-width: 639px)").matches;
  }

  private isFoldOpenViewport(): boolean {
    return (
      typeof window !== "undefined" &&
      window.matchMedia("(min-width: 640px) and (max-width: 1020px)").matches
    );
  }

  private cssEscape(value: string): string {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return value.replace(/["\\]/g, "\\$&");
  }

  private findVisibleMatch(selector: string): HTMLElement | null {
    const matches = Array.from(this.root.querySelectorAll<HTMLElement>(selector));
    return matches.find((el) => el.offsetParent !== null) ?? matches[0] ?? null;
  }

  private findActiveScroller(): HTMLElement | null {
    if (this.viewMode === "swimlanes" && this.isCoverViewport()) {
      return (
        this.findVisibleMatch(".accordion-stack") ??
        this.findVisibleMatch(".swimlane-scroll, .kanban-scroll, .list-scroll, .accordion-stack")
      );
    }
    return this.findVisibleMatch(".swimlane-scroll, .kanban-scroll, .list-scroll, .accordion-stack");
  }

  private findFocusableItemTrigger(
    itemId: string,
    preferredKind?: TriggerKind
  ): HTMLElement | null {
    const escId = this.cssEscape(itemId);
    const allKinds: TriggerKind[] = [
      "k-card",
      "k-card-trigger",
      "nested-child-row",
      "tb-card",
      "sublane-select-btn",
      "issue-row-btn",
      "bug-row",
    ];
    const kindOrder: TriggerKind[] =
      preferredKind && allKinds.includes(preferredKind)
        ? [preferredKind, ...allKinds.filter((k) => k !== preferredKind)]
        : allKinds;

    const selectors = kindOrder.map((k) => `.${k}[data-item-id="${escId}"]`);
    for (const sel of selectors) {
      const visible = Array.from(this.root.querySelectorAll<HTMLElement>(sel)).find(
        (el) => el.offsetParent !== null
      );
      if (visible) return visible;
    }
    for (const sel of selectors) {
      const el = this.root.querySelector<HTMLElement>(sel);
      if (el) return el;
    }
    return null;
  }

  private revealItemForFocus(
    item: BoardItem,
    itemById?: ReadonlyMap<string, BoardItem>,
    projectId?: string
  ): void {
    if (item.state === "done") {
      this.showDone = true;
    }
    if (item.state === "backlog") {
      this.backlogToggleOverride = true;
    }
    const slug = item.feature?.trim() || UNASSIGNED_FEATURE_SLUG;
    this.collapsedLanes.delete(slug);
    if (itemById) {
      let cur: BoardItem | undefined = item;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        const curSlug = cur.feature?.trim() || UNASSIGNED_FEATURE_SLUG;
        this.collapsedLanes.delete(curSlug);
        const pid = resolveEffectiveParentId(cur, itemById);
        if (!pid) break;
        this.expandedStories.add(pid);
        this.expandedStoriesUserModified = true;
        this.collapsedSublanes.delete(pid);
        if (projectId) {
          writeStoredExpandedStories(projectId, this.expandedStories);
          writeStoredCollapsedSublanes(projectId, this.collapsedSublanes);
        }
        cur = itemById.get(pid);
      }
    }
    if (this.isFoldOpenViewport()) {
      this.sideTab = "inspector";
    }
  }

  private ensureSheetDialog(): HTMLDialogElement {
    if (this.sheetDialog && this.sheetDialog.isConnected) {
      return this.sheetDialog;
    }
    const dlg = document.createElement("dialog");
    dlg.className = "board-sheet-dialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "sheetItemHeading");
    dlg.innerHTML = `
      <div class="sheet-handle" aria-hidden="true"></div>
      <div class="sheet-head">
        <h2 id="sheetItemHeading">Item Details</h2>
        <button type="button" class="btn-secondary btn-sm" data-sheet-close aria-label="Close item inspector">
          ${renderIcon("close", { size: 14 })}
          <span>Close</span>
        </button>
      </div>
      <div class="sheet-body" data-sheet-body></div>
    `;

    dlg.querySelector("[data-sheet-close]")?.addEventListener("click", () => dlg.close());

    dlg.addEventListener("close", () => {
      if (this.lastTriggerItemId) {
        const trigger = this.findFocusableItemTrigger(
          this.lastTriggerItemId,
          this.lastTriggerKind
        );
        if (trigger && trigger.isConnected) {
          trigger.focus({ preventScroll: true });
        }
      }
    });

    // Mandatory Safari fallback for <dialog closedby="any">
    if (
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      const isOutside = (e: PointerEvent | MouseEvent): boolean => {
        const r = dlg.getBoundingClientRect();
        return (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        );
      };
      let pressedOutside = false;
      dlg.addEventListener("pointerdown", (e) => {
        pressedOutside = e.target === dlg && isOutside(e);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && e.target === dlg && isOutside(e)) {
          dlg.close();
        }
        pressedOutside = false;
      });
    }

    document.body.appendChild(dlg);
    this.sheetDialog = dlg;
    return dlg;
  }

  private openSheetForItem(
    item: BoardItem,
    scopedItems: BoardItem[],
    allItems: BoardItem[],
    qaBlockedSet: Set<string>,
    board: BoardData,
    testruns: TestrunRecord[],
    plan: PresetLayoutPlan,
    projectId: string,
    fullHierarchy: WorkItemHierarchy,
    restoreFocusSelector?: string
  ): void {
    const dlg = this.ensureSheetDialog();
    const heading = dlg.querySelector<HTMLElement>("#sheetItemHeading");
    const body = dlg.querySelector<HTMLElement>("[data-sheet-body]");
    if (!body) return;
    if (heading) {
      heading.textContent = `${item.id} · ${item.type.toUpperCase()}`;
    }
    body.innerHTML = this.renderItemDetail(
      item,
      scopedItems,
      allItems,
      qaBlockedSet,
      board,
      testruns,
      plan,
      true,
      fullHierarchy
    );

    body.querySelectorAll<HTMLButtonElement>("[data-nav-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.navItem;
        if (!nextId) return;
        const nextItem = allItems.find((i) => i.id === nextId);
        if (!nextItem) return;
        const dir = btn.dataset.navDir === "prev" ? "prev" : "next";
        this.selectedItemId = nextId;
        this.lastTriggerItemId = nextId;
        this.revealItemForFocus(nextItem, fullHierarchy.itemById, projectId);
        this.openSheetForItem(
          nextItem,
          scopedItems,
          allItems,
          qaBlockedSet,
          board,
          testruns,
          plan,
          projectId,
          fullHierarchy,
          `[data-nav-dir="${dir}"]:not([disabled])`
        );
        this.render();
      });
    });

    body.querySelectorAll<HTMLButtonElement>("[data-jump-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.jumpItem;
        if (!nextId) return;
        const nextItem = allItems.find((i) => i.id === nextId);
        if (!nextItem) return;
        this.selectedItemId = nextId;
        this.lastTriggerItemId = nextId;
        this.revealItemForFocus(nextItem, fullHierarchy.itemById, projectId);
        this.openSheetForItem(
          nextItem,
          scopedItems,
          allItems,
          qaBlockedSet,
          board,
          testruns,
          plan,
          projectId,
          fullHierarchy,
          "[data-sheet-close]"
        );
        this.render();
      });
    });

    body.querySelectorAll<HTMLButtonElement>("[data-jump-session]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.jumpSession?.trim();
        if (dlg.open) dlg.close();
        this.cb.onJumpToLiveStudio(projectId || "", sid || undefined);
      });
    });

    body.querySelectorAll<HTMLButtonElement>("[data-focus-feature]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const slug = btn.dataset.focusFeature;
        if (!slug) return;
        this.featureFilter = this.featureFilter === slug ? "all" : slug;
        if (dlg.open) dlg.close();
        this.render();
      });
    });

    body.querySelectorAll<HTMLButtonElement>("[data-tip-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.tipKey;
        if (!key) return;
        if (this.openTips.has(key)) this.openTips.delete(key);
        else this.openTips.add(key);
        this.openSheetForItem(
          item,
          scopedItems,
          allItems,
          qaBlockedSet,
          board,
          testruns,
          plan,
          projectId,
          fullHierarchy,
          `[data-tip-key="${this.cssEscape(key)}"]`
        );
        this.render();
      });
    });

    this.bindHandoffCopyButtons(body);

    if (!dlg.open) {
      dlg.showModal();
    } else if (restoreFocusSelector) {
      const target =
        body.querySelector<HTMLElement>(restoreFocusSelector) ??
        body.querySelector<HTMLElement>("[data-nav-dir]:not([disabled])") ??
        dlg.querySelector<HTMLElement>("[data-sheet-close]");
      target?.focus({ preventScroll: true });
    }
  }

  private renderOnboardingView(wsStatus: WorkspaceSetupStatus): void {
    this.root.innerHTML = `<div class="view-empty-wrap" data-board-onboarding-slot></div>`;
    const slot = this.root.querySelector<HTMLElement>("[data-board-onboarding-slot]");
    if (!slot) return;
    mountWorkspaceOnboardingCard(slot, {
      status: wsStatus,
      embedScope: this.embedScope,
      contextLabel: "Agile Board",
      onSetupComplete: async (nextStatus) => {
        this.workspaceStatus = nextStatus;
        this.data = null;
        this.errorMsg = null;
        await this.cb.onWorkspaceConfigured?.(nextStatus);
        await this.load(this.currentProject, this.currentWorkspace || undefined);
      },
      onRetry: () => this.load(this.currentProject, this.currentWorkspace || undefined),
    });
  }

  private getAvailableSprints(board: BoardData, items: BoardItem[]): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (id: string | null | undefined) => {
      const clean = id?.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        ordered.push(clean);
      }
    };
    add(board.active_sprint);
    for (const key of Object.keys(board.sprints ?? {})) add(key);
    for (const s of board.milestone?.sprints ?? []) add(s);
    for (const it of items) add(it.sprint);
    return ordered;
  }

  private getSprintScopedItems(
    board: BoardData,
    items: BoardItem[],
    effectiveSprint: string
  ): BoardItem[] {
    if (effectiveSprint === "all") return items;
    return items.filter(
      (it) =>
        it.sprint === effectiveSprint ||
        (effectiveSprint === board.active_sprint && !it.sprint)
    );
  }

  private getFilteredItems(
    sprintItems: BoardItem[],
    qaBlockedSet: Set<string>,
    board: BoardData,
    effectiveShowBacklog: boolean
  ): BoardItem[] {
    const q = this.searchQuery.trim().toLowerCase();
    return sprintItems.filter((it) => {
      if (!this.showDone && it.state === "done" && !q) return false;
      if (!effectiveShowBacklog && it.state === "backlog" && !q) return false;
      if (this.featureFilter !== "all") {
        const slug = it.feature?.trim() || UNASSIGNED_FEATURE_SLUG;
        if (slug !== this.featureFilter) return false;
      }
      if (this.roleFilter !== "all" && it.role !== this.roleFilter) return false;
      if (this.typeFilter !== "all" && it.type !== this.typeFilter) return false;
      if (this.quickFilter === "bugs" && it.type !== "bug") return false;
      if (this.quickFilter === "handoffs" && !it.handoff) return false;
      if (this.quickFilter === "blocked" && it.state !== "blocked") return false;
      if (
        this.quickFilter === "qa_blocked" &&
        !(it.state === "test" && qaBlockedSet.has(it.id))
      ) {
        return false;
      }
      if (q) {
        const ownerToken = it.owner ? `${it.owner} @${it.owner}` : "";
        const featTitle = it.feature
          ? ownGet(board.features, it.feature)?.title ?? deriveFallbackFeatureTitle(it.feature)
          : "unassigned general";
        const hay =
          `${it.id} ${it.title} ${it.role} ${it.type} ${ownerToken} ${it.feature ?? ""} ${featTitle} ${(it.deps ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  private sumPoints(items: readonly BoardItem[]): number {
    let total = 0;
    for (const it of items) {
      if (typeof it.points === "number" && Number.isFinite(it.points)) {
        total += it.points;
      }
    }
    return total;
  }

  private resolveActivePreset(presets: readonly BoardColumnPreset[]): BoardColumnPreset {
    if (this.storedPresetId) {
      const matched = presets.find((p) => p.id === this.storedPresetId);
      if (matched) return matched;
    }
    if (this.viewMode === "kanban") {
      const classic = presets.find((p) => p.id === "classic");
      if (classic) return classic;
    }
    const serverDef = this.data?.defaultColumnPreset
      ? presets.find((p) => p.id === this.data?.defaultColumnPreset)
      : undefined;
    return serverDef ?? presets.find((p) => p.id === "grouped") ?? presets[0]!;
  }

  private applyEffectivePresetVisibility(
    plan: PresetLayoutPlan,
    effectiveShowBacklog: boolean,
    qTrim: string
  ): PresetLayoutPlan {
    if (effectiveShowBacklog || qTrim) return plan;
    const hasStandaloneBacklog = plan.preset.columns.some(
      (c) =>
        !("children" in c) &&
        c.states.length === 1 &&
        c.states[0] === "backlog"
    );
    if (!hasStandaloneBacklog) return plan;
    const filteredCols = plan.preset.columns.filter(
      (c) => !(!("children" in c) && c.states.length === 1 && c.states[0] === "backlog")
    );
    if (filteredCols.length === 0) return plan;
    return getEffectivePresetGroups({ ...plan.preset, columns: filteredCols });
  }

  private render(restoreFocusSelector?: string): void {
    this.pendingRender = false;
    this.boardResizer?.destroy();
    this.boardResizer = null;

    let searchSelection: { start: number | null; end: number | null } | null = null;
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLInputElement && activeEl.id === "boardSearchInput") {
      searchSelection = { start: activeEl.selectionStart, end: activeEl.selectionEnd };
      if (!restoreFocusSelector) {
        restoreFocusSelector = "#boardSearchInput";
      }
    }

    if (this.loading && !this.data) {
      this.root.innerHTML = `<div class="view-placeholder">Loading Agile Board…</div>`;
      return;
    }

    const board = this.data?.board;
    if (
      !board &&
      this.workspaceStatus &&
      (!this.workspaceStatus.configured || !this.workspaceStatus.hasBoardFile)
    ) {
      this.renderOnboardingView(this.workspaceStatus);
      return;
    }

    if (this.errorMsg && !board) {
      this.root.innerHTML = `
        <div class="view-empty-wrap">
          <div class="view-empty-card">
            <span class="as-tag">${renderIcon("alert", { size: 12 })} Board Unavailable</span>
            <h2>Agile Board Unavailable</h2>
            <p>${escHtml(this.errorMsg)}</p>
            <p class="muted">Run <code>npx agent-studio init</code> in your repository to initialize <code>pipeline/board.json</code>.</p>
            <button type="button" class="btn-primary" data-board-retry>${renderIcon("refresh", { size: 14 })} Retry</button>
          </div>
        </div>
      `;
      this.root
        .querySelector("[data-board-retry]")
        ?.addEventListener("click", () => void this.load(this.currentProject));
      return;
    }

    if (!board) {
      this.root.innerHTML = `
        <div class="view-empty-wrap">
          <div class="view-empty-card">
            <span class="as-tag">${renderIcon("board", { size: 12 })} No Active Board</span>
            <h2>No Agile Board Initialized</h2>
            <p class="muted">No <code>pipeline/board.json</code> was found for this workspace yet. Initialize one with <code>npx agent-studio init</code> to track sprints, bug severity triage, and QA-gated checkpoints.</p>
            <button type="button" class="btn-primary" data-board-retry>${renderIcon("refresh", { size: 14 })} Refresh</button>
          </div>
        </div>
      `;
      this.root
        .querySelector("[data-board-retry]")
        ?.addEventListener("click", () => void this.load(this.currentProject));
      return;
    }

    const items = board.items ?? [];
    const sprintKeys = this.getAvailableSprints(board, items);
    const effectiveSprint =
      this.sprintFilter === "all"
        ? "all"
        : this.sprintFilter && sprintKeys.includes(this.sprintFilter)
          ? this.sprintFilter
          : board.active_sprint || "all";

    const projectId = this.data?.project || board.project || this.currentProject;
    const presets = resolveClientColumnPresets(this.data?.columnPresets);
    const activePreset = this.resolveActivePreset(presets);
    const effectiveShowBacklog =
      this.backlogToggleOverride !== null
        ? this.backlogToggleOverride
        : activePreset.showBacklogByDefault !== false;
    const qTrim = this.searchQuery.trim();
    const basePlan = getEffectivePresetGroups(activePreset);
    const plan = this.applyEffectivePresetVisibility(basePlan, effectiveShowBacklog, qTrim);

    const scrollKey = `${this.viewMode}|${this.groupingMode}|${activePreset.id}|${effectiveSprint}|${projectId}`;
    const prevScroller = this.findActiveScroller();
    const savedScroll =
      prevScroller && this.lastScrollKey === scrollKey
        ? { top: prevScroller.scrollTop, left: prevScroller.scrollLeft }
        : { top: 0, left: 0 };
    this.lastScrollKey = scrollKey;
    this.unbindScroller();

    const sprintMeta =
      effectiveSprint !== "all" ? ownGet(board.sprints, effectiveSprint) : undefined;
    const sprintItems = this.getSprintScopedItems(board, items, effectiveSprint);
    const qaBlockedSet = new Set(this.data?.qaGate?.blockedItems ?? []);
    const qaRequired = this.data?.qaGate?.required !== false;

    const counts: Record<string, number> = {
      backlog: 0,
      ready: 0,
      design: 0,
      dev: 0,
      test: 0,
      blocked: 0,
      done: 0,
    };
    for (const it of sprintItems) {
      counts[it.state] = (ownGet(counts, it.state) ?? 0) + 1;
    }

    const featureSlugsInData = new Map<string, string>();
    for (const [slug, feat] of Object.entries(board.features ?? {})) {
      if (slug === "__proto__" || slug === "constructor" || slug === "prototype") continue;
      featureSlugsInData.set(slug, feat.title);
    }
    for (const it of items) {
      const slug = it.feature?.trim();
      if (slug && !featureSlugsInData.has(slug)) {
        featureSlugsInData.set(slug, deriveFallbackFeatureTitle(slug));
      }
    }
    if (
      this.featureFilter !== "all" &&
      this.featureFilter !== UNASSIGNED_FEATURE_SLUG &&
      !featureSlugsInData.has(this.featureFilter)
    ) {
      this.featureFilter = "all";
    }

    const filtered = this.getFilteredItems(
      sprintItems,
      qaBlockedSet,
      board,
      effectiveShowBacklog
    );
    const roles = Array.from(new Set(sprintItems.map((it) => it.role).filter(Boolean))).sort();

    const openBugs = (
      effectiveSprint === "all" || effectiveSprint === board.active_sprint
        ? this.data?.openBugs ?? sprintItems.filter((it) => it.type === "bug" && it.state !== "done")
        : sprintItems.filter((it) => it.type === "bug" && it.state !== "done")
    )
      .slice()
      .sort((a, b) => {
        const sa = ownGet(SEVERITY_ORDER, a.severity ?? "S4") ?? 9;
        const sb = ownGet(SEVERITY_ORDER, b.severity ?? "S4") ?? 9;
        return sa - sb;
      });

    const sevCounts = { S1: 0, S2: 0, S3: 0 };
    for (const b of openBugs) {
      if (b.severity === "S1" || b.severity === "S2" || b.severity === "S3") {
        sevCounts[b.severity] += 1;
      }
    }

    const sprintBugCount = sprintItems.filter((it) => it.type === "bug").length;
    const handoffItems = sprintItems.filter((it) => Boolean(it.handoff));
    const pendingHandoffCount = sprintItems.filter(
      (it) =>
        it.handoff?.status === "pending_handoff" ||
        it.handoff?.status === "pending_split"
    ).length;
    const blockedCount = counts.blocked ?? 0;
    const qaBlockedCount = sprintItems.filter(
      (it) => it.state === "test" && qaBlockedSet.has(it.id)
    ).length;
    const doneTotal = counts.done ?? 0;
    const backlogTotal = counts.backlog ?? 0;

    const rawTotalPts = this.sumPoints(sprintItems);
    const totalPtsDenom = Math.max(1, rawTotalPts);
    const ptsByState = (st: BoardState) =>
      this.sumPoints(sprintItems.filter((it) => it.state === st));
    const donePts = ptsByState("done");
    const donePct =
      rawTotalPts > 0
        ? Math.round((donePts / rawTotalPts) * 100)
        : sprintItems.length > 0
          ? Math.round((doneTotal / sprintItems.length) * 100)
          : 0;
    const inProgItems = sprintItems.filter(
      (it) => it.state === "design" || it.state === "dev"
    );
    const inTestItems = sprintItems.filter((it) => it.state === "test");

    const testruns = (Array.isArray(board.testruns) ? board.testruns : []).slice().reverse();
    const checkpoints = this.collectCheckpoints(board.suites, testruns);
    const latestBuild = testruns[0]?.build;

    const selectedItem =
      sprintItems.find((i) => i.id === this.selectedItemId) ??
      items.find((i) => i.id === this.selectedItemId) ??
      null;

    const hasActiveFilter = Boolean(
      this.searchQuery.trim() ||
        this.quickFilter !== "all" ||
        this.featureFilter !== "all" ||
        this.roleFilter !== "all" ||
        this.typeFilter !== "all" ||
        !this.showDone ||
        this.backlogToggleOverride !== null
    );

    const kpiHandoffCount =
      pendingHandoffCount > 0 ? pendingHandoffCount : handoffItems.length;

    const sprintOptionLabel = (id: string): string => {
      if (id === board.active_sprint) return `Sprint ${id} (Active)`;
      const status = ownGet(board.sprints, id)?.status;
      return status ? `Sprint ${id} (${status})` : `Sprint ${id}`;
    };

    const cpmNodeById = new Map<string, BoardCriticalPathNode>();
    if (this.showCriticalPath && this.criticalPathReport) {
      for (const node of this.criticalPathReport.items) {
        cpmNodeById.set(node.id, node);
      }
    }

    const fullHierarchy = buildWorkItemHierarchy(items);
    const filteredHierarchy = buildWorkItemHierarchy(filtered);

    if (projectId && this.expandedStoriesHydratedProject !== projectId) {
      const storedExp = readStoredExpandedStories(projectId);
      this.expandedStoriesHydratedProject = projectId;
      this.expandedStoriesUserModified = storedExp.known;
      if (storedExp.known) {
        this.expandedStories = storedExp.ids;
      } else {
        this.expandedStories = new Set(
          items
            .filter(
              (it) =>
                it.state !== "done" &&
                (fullHierarchy.childrenByParentId.get(it.id)?.length ?? 0) > 0
            )
            .map((it) => it.id)
        );
      }
    } else if (!this.expandedStoriesUserModified) {
      for (const it of items) {
        if (
          it.state !== "done" &&
          (fullHierarchy.childrenByParentId.get(it.id)?.length ?? 0) > 0
        ) {
          this.expandedStories.add(it.id);
        }
      }
    }

    if (projectId && this.collapsedSublanesHydratedProject !== projectId) {
      const storedSub = readStoredCollapsedSublanes(projectId);
      this.collapsedSublanesHydratedProject = projectId;
      this.collapsedSublanes = storedSub.known ? storedSub.ids : new Set();
    }

    const lanes = buildFeatureSwimlanes({
      allItems: items,
      filteredItems: filtered,
      featuresMap: board.features,
      activeSessionsByFeature: this.data?.activeSessionsByFeature,
      effectiveSprint,
      activeSprint: board.active_sprint,
      embedScope: this.embedScope,
      showArchived: this.showArchived,
      focusedFeature: this.featureFilter,
    });

    const visibleLaneItems = lanes.flatMap((l) => l.items);
    const swimlaneHierarchy = buildWorkItemHierarchy(visibleLaneItems);
    const activeHierarchy =
      this.viewMode === "swimlanes" ? swimlaneHierarchy : filteredHierarchy;
    const activeItems =
      this.viewMode === "swimlanes" ? visibleLaneItems : filtered;

    const parentsWithChildren = activeItems.filter(
      (it) =>
        activeHierarchy.effectiveParentById.get(it.id) === null &&
        (activeHierarchy.childrenByParentId.get(it.id)?.length ?? 0) > 0
    );
    const anyChildrenExpanded =
      this.groupingMode === "nested"
        ? parentsWithChildren.some((p) => this.expandedStories.has(p.id))
        : parentsWithChildren.some((p) => !this.collapsedSublanes.has(p.id));

    if (projectId && this.collapsedLanesHydratedProject !== projectId) {
      const stored = readStoredCollapsedLanes(projectId);
      this.collapsedLanesHydratedProject = projectId;
      this.collapsedLanesUserModified = stored.known;
      if (stored.known) {
        this.collapsedLanes = stored.slugs;
      } else {
        this.collapsedLanes = new Set(
          lanes.filter((l) => l.autoCollapseByDefault).map((l) => l.slug)
        );
      }
    } else if (!this.collapsedLanesUserModified) {
      for (const lane of lanes) {
        if (lane.autoCollapseByDefault) {
          this.collapsedLanes.add(lane.slug);
        }
      }
    }

    const hasArchivedFeatures = Object.values(board.features ?? {}).some(
      (f) => f.status === "archived"
    );
    const hasRegisteredFeatures = Object.keys(board.features ?? {}).length > 0;
    const compactVelLabel =
      rawTotalPts > 0
        ? `${donePts}/${rawTotalPts}p (${donePct}%)`
        : `${doneTotal}/${sprintItems.length} (${donePct}%)`;

    const qaGateLabel =
      qaBlockedCount > 0
        ? `${qaBlockedCount} Blocked in Test`
        : qaRequired
          ? "Clear"
          : "Optional";

    const bannersHtml = this.renderDynamicBanners(
      board,
      lanes,
      sprintItems,
      effectiveSprint,
      hasRegisteredFeatures
    );

    const canvasHtml =
      this.viewMode === "swimlanes"
        ? this.renderSwimlanesView(
            board,
            lanes,
            visibleLaneItems,
            swimlaneHierarchy,
            fullHierarchy,
            plan,
            effectiveSprint,
            qaBlockedSet,
            hasActiveFilter,
            cpmNodeById,
            qTrim
          )
        : this.viewMode === "kanban"
          ? this.renderKanbanView(
              board,
              filtered,
              filteredHierarchy,
              fullHierarchy,
              plan,
              effectiveSprint,
              qaBlockedSet,
              hasActiveFilter,
              cpmNodeById,
              qTrim
            )
          : this.renderListView(
              board,
              filtered,
              filteredHierarchy,
              plan,
              qaBlockedSet,
              hasActiveFilter,
              cpmNodeById
            );

    if (
      this.coverStage !== "all" &&
      !plan.leaves.some((l) => l.id === this.coverStage)
    ) {
      this.coverStage = "all";
    }

    this.root.innerHTML = `
      <div class="board-view" data-cover-sub="${escHtml(this.coverSub)}">
        ${
          this.workspaceStatus && !this.workspaceStatus.configured
            ? `<div data-board-banner-slot></div>`
            : ""
        }
        <section class="board-header card ${this.headerCompact ? "is-compact" : ""}" id="boardHeader" aria-label="Sprint overview and controls">
          <div class="board-head-top">
            <div class="board-title-wrap">
              <div class="board-title-row">
                <h2>${escHtml(board.milestone?.name || projectId || "Agile Sprint Board")}</h2>
                <button
                  type="button"
                  class="qa-gate-btn ${qaBlockedCount > 0 ? "has-blocked" : ""}"
                  data-quick-filter="qa_blocked"
                  aria-pressed="${this.quickFilter === "qa_blocked" ? "true" : "false"}"
                >
                  ${qaBlockedCount > 0 ? SVG_SHIELD_WARN : SVG_SHIELD_CLEAR}
                  <span>QA Gate: ${escHtml(qaGateLabel)}</span>
                </button>
              </div>
              <p class="board-goal">
                <label class="visually-hidden" for="boardSprintSelect">Sprint scope</label>
                <select id="boardSprintSelect" class="board-sprint-select">
                  ${sprintKeys
                    .map(
                      (s) =>
                        `<option value="${escHtml(s)}" ${effectiveSprint === s ? "selected" : ""}>${escHtml(sprintOptionLabel(s))}</option>`
                    )
                    .join("")}
                  <option value="all" ${effectiveSprint === "all" ? "selected" : ""}>All Sprints</option>
                </select>
                ${latestBuild ? `<span class="board-build-tag">build ${escHtml(latestBuild)}</span>` : ""}
                <span class="compact-vel-pill mono" id="compactVelPill">${escHtml(compactVelLabel)}</span>
                <span class="board-goal-text">${escHtml(
                  sprintMeta?.goal ||
                    (effectiveSprint === "all"
                      ? "Combined milestone backlog across all sprints"
                      : "Multi-agent workflow with server-enforced QA gates")
                )}</span>
              </p>
            </div>
            <div class="board-head-actions">
              <button
                type="button"
                class="board-cpm-toggle ${this.showCriticalPath && this.criticalPathReport?.hasCycle ? "has-cycle" : ""}"
                id="toggleCriticalPathBtn"
                aria-pressed="${this.showCriticalPath ? "true" : "false"}"
                title="Toggle Critical Path, Float, Bottleneck & Earned Value lens"
              ><span>Critical Path / EVM</span></button>
              <button
                type="button"
                class="btn-secondary btn-sm"
                id="headerCompactBtn"
                aria-expanded="${!this.headerCompact ? "true" : "false"}"
                aria-controls="boardHeaderMeta"
                title="Collapse KPI strip and velocity bar for maximum swimlane height"
              >${this.headerCompact ? SVG_CHEVRON_DOWN : SVG_CHEVRON_UP}<span>${this.headerCompact ? "Show KPIs" : "Compact Header"}</span></button>
              <button
                type="button"
                class="as-guide-toggle"
                id="toggleBoardGuideBtn"
                aria-pressed="${this.showBoardGuide ? "true" : "false"}"
                title="Show or hide all coaching notes across board cards"
              >${renderIcon("help", { size: 14 })}<span>Guide Notes</span></button>
              <button
                type="button"
                class="btn-secondary"
                data-board-refresh
                ${this.loading ? "disabled" : ""}
              >${renderIcon("refresh", { size: 14 })}<span>${this.loading ? "Refreshing…" : "Refresh"}</span></button>
              <button type="button" class="btn-primary" data-jump-studio>${renderIcon("studio", { size: 14 })}<span>Live Studio</span></button>
            </div>
          </div>

          <div id="boardHeaderMeta" class="board-header-meta" ${this.headerCompact ? "hidden" : ""}>
            <div
              class="board-coach-panel as-guide-callout"
              role="region"
              aria-label="How to use the Agile Board"
              ${this.showBoardGuide ? "" : "hidden"}
            >
              <div class="board-coach-grid">
                <div class="board-coach-cell">
                  <strong>1. Track features &amp; sessions</strong>
                  Use <em>Swimlanes</em> to group work by feature with live session pills that jump directly into Live Studio.
                </div>
                <div class="board-coach-cell">
                  <strong>2. Resume context handoffs</strong>
                  Cards marked <em>Handoff</em> or <em>Split</em> carry exact continuation briefs, modified files, and verified checks in the Inspector.
                </div>
                <div class="board-coach-cell">
                  <strong>3. Enforce QA-gated Done</strong>
                  Select any item to verify its <em>CP0 / CP1 / CP2</em> checkpoint status and acceptance criteria before transitioning to Done.
                </div>
              </div>
            </div>

            <div class="sprint-progress-wrap">
              <div class="sprint-progress-meta">
                <span>Sprint Velocity: <strong class="mono">${
                  rawTotalPts > 0
                    ? `${donePts} / ${rawTotalPts} pts (${donePct}%)`
                    : `${doneTotal} / ${sprintItems.length} items (${donePct}%)`
                }</strong></span>
                <div class="sprint-seg-legend" aria-hidden="true">
                  <span><i class="dot-swatch" style="background:var(--status-live-dot)"></i>Done ${donePts} pts</span>
                  <span><i class="dot-swatch" style="background:var(--status-work-dot)"></i>Test ${ptsByState("test")} pts</span>
                  <span><i class="dot-swatch" style="background:var(--board-dev-dot)"></i>Dev ${ptsByState("dev")} pts</span>
                  <span><i class="dot-swatch" style="background:var(--status-think-dot)"></i>Design ${ptsByState("design")} pts</span>
                  <span><i class="dot-swatch" style="background:var(--status-err-dot)"></i>Blocked ${ptsByState("blocked")} pts</span>
                </div>
                <span class="mono">${doneTotal} done · ${sprintItems.length - doneTotal} open</span>
              </div>
              <div
                class="sprint-progress-track"
                role="img"
                aria-label="Sprint points distribution: ${donePct}% done"
              >
                <span class="sp-seg sp-seg-done" style="width:${(ptsByState("done") / totalPtsDenom) * 100}%"></span>
                <span class="sp-seg sp-seg-test" style="width:${(ptsByState("test") / totalPtsDenom) * 100}%"></span>
                <span class="sp-seg sp-seg-dev" style="width:${(ptsByState("dev") / totalPtsDenom) * 100}%"></span>
                <span class="sp-seg sp-seg-design" style="width:${(ptsByState("design") / totalPtsDenom) * 100}%"></span>
                <span class="sp-seg sp-seg-ready" style="width:${((ptsByState("ready") + ptsByState("backlog")) / totalPtsDenom) * 100}%"></span>
                <span class="sp-seg sp-seg-blocked" style="width:${(ptsByState("blocked") / totalPtsDenom) * 100}%"></span>
              </div>
            </div>

            <div class="kpi-container">
              <div
                class="kpi-strip ${kpiHandoffCount > 0 ? "has-handoff-kpi" : ""}"
                role="group"
                aria-label="Sprint metrics"
              >
                <button
                  type="button"
                  class="kpi-card"
                  data-quick-filter="all"
                  aria-pressed="${this.quickFilter === "all" ? "true" : "false"}"
                >
                  <span class="kpi-lbl">Total Scope</span>
                  <span class="kpi-val-row">
                    <b>${sprintItems.length}</b>
                    <span class="kpi-pts">${rawTotalPts} pts</span>
                  </span>
                </button>
                <button
                  type="button"
                  class="kpi-card"
                  data-quick-filter="qa_blocked"
                  aria-pressed="${this.quickFilter === "qa_blocked" ? "true" : "false"}"
                >
                  <span class="kpi-lbl">In QA / Test</span>
                  <span class="kpi-val-row">
                    <b class="${qaBlockedCount > 0 ? "kpi-warn" : ""}">${inTestItems.length}</b>
                    <span class="kpi-pts">${this.sumPoints(inTestItems)} pts</span>
                  </span>
                </button>
                <button
                  type="button"
                  class="kpi-card"
                  data-quick-filter="blocked"
                  aria-pressed="${this.quickFilter === "blocked" ? "true" : "false"}"
                >
                  <span class="kpi-lbl">In Progress / Blk</span>
                  <span class="kpi-val-row">
                    <b class="${blockedCount > 0 ? "kpi-err" : "kpi-dev"}">${inProgItems.length}</b>
                    <span class="kpi-pts">${blockedCount > 0 ? `${blockedCount} blocked` : `${this.sumPoints(inProgItems)} pts`}</span>
                  </span>
                </button>
                <button
                  type="button"
                  class="kpi-card"
                  data-quick-filter="bugs"
                  aria-pressed="${this.quickFilter === "bugs" ? "true" : "false"}"
                >
                  <span class="kpi-lbl">Open Bugs</span>
                  <span class="kpi-val-row">
                    <b class="${openBugs.length > 0 ? "kpi-err" : "kpi-ok"}">${openBugs.length}</b>
                    <span class="kpi-pts">${sevCounts.S1} S1 · ${sevCounts.S2} S2 · ${sevCounts.S3} S3</span>
                  </span>
                </button>
                ${
                  kpiHandoffCount > 0
                    ? `<button
                        type="button"
                        class="kpi-card kpi-card-handoff"
                        data-quick-filter="handoffs"
                        aria-pressed="${this.quickFilter === "handoffs" ? "true" : "false"}"
                      >
                        <span class="kpi-lbl">Handoff / Split</span>
                        <span class="kpi-val-row">
                          <b class="kpi-warn">${kpiHandoffCount}</b>
                          <span class="kpi-pts">${pendingHandoffCount > 0 ? "pending action" : "briefs"}</span>
                        </span>
                      </button>`
                    : ""
                }
              </div>
            </div>
          </div>
        </section>

        <div class="board-toolbar" role="search" aria-label="Filter board items">
          <div class="board-search-wrap">
            <label class="visually-hidden" for="boardSearchInput">Search items by ID, title, feature, owner, or dependency</label>
            <span class="board-search-ico" aria-hidden="true">${renderIcon("search", { size: 14 })}</span>
            <input
              id="boardSearchInput"
              type="search"
              class="board-search-input"
              value="${escHtml(this.searchQuery)}"
              placeholder="Search ID, title, feature, @owner…"
            />
            ${
              this.searchQuery
                ? `<button type="button" class="board-search-clear" id="boardSearchClear" aria-label="Clear search">${renderIcon("close", { size: 13 })}</button>`
                : ""
            }
          </div>

          <div class="board-filter-chips" role="group" aria-label="Quick filters">
            <button
              type="button"
              class="board-filter-chip"
              data-quick-filter="all"
              aria-pressed="${this.quickFilter === "all" ? "true" : "false"}"
            >All</button>
            <button
              type="button"
              class="board-filter-chip"
              data-quick-filter="bugs"
              aria-pressed="${this.quickFilter === "bugs" ? "true" : "false"}"
            >Bugs (${sprintBugCount})</button>
            <button
              type="button"
              class="board-filter-chip"
              data-quick-filter="handoffs"
              aria-pressed="${this.quickFilter === "handoffs" ? "true" : "false"}"
            >Handoffs (${handoffItems.length})</button>
            <button
              type="button"
              class="board-filter-chip"
              data-quick-filter="qa_blocked"
              aria-pressed="${this.quickFilter === "qa_blocked" ? "true" : "false"}"
            >QA-Blocked (${qaBlockedCount})</button>
            ${
              blockedCount > 0 || this.quickFilter === "blocked"
                ? `<button
                    type="button"
                    class="board-filter-chip"
                    data-quick-filter="blocked"
                    aria-pressed="${this.quickFilter === "blocked" ? "true" : "false"}"
                  >Blocked (${blockedCount})</button>`
                : ""
            }
            <button
              type="button"
              class="board-filter-chip"
              id="toggleBacklogBtn"
              aria-pressed="${effectiveShowBacklog ? "true" : "false"}"
            >Backlog (${backlogTotal})</button>
            <button
              type="button"
              class="board-filter-chip"
              id="toggleDoneBtn"
              aria-pressed="${this.showDone ? "true" : "false"}"
            >Done (${doneTotal})</button>
            ${
              hasArchivedFeatures
                ? `<button
                    type="button"
                    class="board-filter-chip"
                    id="toggleArchivedBtn"
                    aria-pressed="${this.showArchived ? "true" : "false"}"
                  >Archived</button>`
                : ""
            }
          </div>

          <div class="board-selects-wrap">
            <label class="visually-hidden" for="boardFeatureSelect">Filter by feature</label>
            <select id="boardFeatureSelect" class="board-role-select" aria-label="Filter by feature">
              <option value="all" ${this.featureFilter === "all" ? "selected" : ""}>All Features</option>
              ${Array.from(featureSlugsInData.entries())
                .sort((a, b) => a[1].localeCompare(b[1]))
                .map(
                  ([slug, title]) =>
                    `<option value="${escHtml(slug)}" ${this.featureFilter === slug ? "selected" : ""}>${escHtml(title)}</option>`
                )
                .join("")}
              <option value="${UNASSIGNED_FEATURE_SLUG}" ${this.featureFilter === UNASSIGNED_FEATURE_SLUG ? "selected" : ""}>Unassigned / General</option>
            </select>

            <label class="visually-hidden" for="boardTypeSelect">Filter by type</label>
            <select id="boardTypeSelect" class="board-role-select">
              <option value="all" ${this.typeFilter === "all" ? "selected" : ""}>All Types</option>
              <option value="story" ${this.typeFilter === "story" ? "selected" : ""}>Story</option>
              <option value="task" ${this.typeFilter === "task" ? "selected" : ""}>Task</option>
              <option value="bug" ${this.typeFilter === "bug" ? "selected" : ""}>Bug</option>
              <option value="spike" ${this.typeFilter === "spike" ? "selected" : ""}>Spike</option>
            </select>

            <label class="visually-hidden" for="boardRoleSelect">Filter by role</label>
            <select id="boardRoleSelect" class="board-role-select">
              <option value="all" ${this.roleFilter === "all" ? "selected" : ""}>All Roles</option>
              ${roles
                .map(
                  (r) =>
                    `<option value="${escHtml(r)}" ${this.roleFilter === r ? "selected" : ""}>${escHtml(r)}</option>`
                )
                .join("")}
            </select>
          </div>

          <div class="board-toolbar-meta" role="status" aria-live="polite">
            <span class="mono">${filtered.length} of ${sprintItems.length} items</span>
            ${
              hasActiveFilter
                ? `<button type="button" class="btn-secondary btn-sm" id="clearFiltersBtn">Reset</button>`
                : ""
            }
          </div>
        </div>

        ${this.showCriticalPath ? this.renderCriticalPathStrip() : ""}
        ${bannersHtml}

        <div class="cover-board-subtabs" role="tablist" aria-label="Board sub-views">
          <button
            type="button"
            role="tab"
            class="cover-subtab-btn"
            data-cover-sub="board"
            aria-selected="${this.coverSub === "board" ? "true" : "false"}"
            tabindex="${this.coverSub === "board" ? "0" : "-1"}"
          >Board (${filtered.length})</button>
          <button
            type="button"
            role="tab"
            class="cover-subtab-btn"
            data-cover-sub="bugs"
            aria-selected="${this.coverSub === "bugs" ? "true" : "false"}"
            tabindex="${this.coverSub === "bugs" ? "0" : "-1"}"
          >Bugs (${openBugs.length})</button>
          <button
            type="button"
            role="tab"
            class="cover-subtab-btn"
            data-cover-sub="qa"
            aria-selected="${this.coverSub === "qa" ? "true" : "false"}"
            tabindex="${this.coverSub === "qa" ? "0" : "-1"}"
          >QA Runs (${testruns.length})</button>
        </div>

        <div class="board-split">
          <div class="board-main-col">
            <div class="board-lane-bar">
              <div class="lane-bar-left">
                <div class="seg-switch" role="group" aria-label="Board view layout">
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-view-mode="swimlanes"
                    aria-pressed="${this.viewMode === "swimlanes" ? "true" : "false"}"
                  >${renderIcon("board", { size: 13 })}<span>Swimlanes</span></button>
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-view-mode="kanban"
                    aria-pressed="${this.viewMode === "kanban" ? "true" : "false"}"
                  >${renderIcon("team", { size: 13 })}<span>Kanban</span></button>
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-view-mode="list"
                    aria-pressed="${this.viewMode === "list" ? "true" : "false"}"
                  >${renderIcon("feed", { size: 13 })}<span>List</span></button>
                </div>

                <div class="seg-switch seg-switch-grouping grouping-switch" role="group" aria-label="Work-item grouping mode">
                  <span class="seg-label">Grouping</span>
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-grouping="nested"
                    aria-pressed="${this.groupingMode === "nested" ? "true" : "false"}"
                    title="Azure DevOps Kanban style: Tasks, Bugs &amp; Spikes nested directly on Story cards"
                  >Nested on Story</button>
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-grouping="sublanes"
                    aria-pressed="${this.groupingMode === "sublanes" ? "true" : "false"}"
                    title="Azure DevOps Taskboard style: Collapsible Story sub-rows with child items in columns"
                  >Story Sub-Lanes</button>
                </div>

                ${
                  this.viewMode !== "list" &&
                  (parentsWithChildren.length > 0 || (this.viewMode === "swimlanes" && lanes.length > 0))
                    ? `<div class="lane-collapse-actions">
                        ${
                          parentsWithChildren.length > 0
                            ? `<button
                                type="button"
                                class="btn-secondary btn-sm"
                                id="toggleChildrenBtn"
                                aria-expanded="${anyChildrenExpanded ? "true" : "false"}"
                              >${anyChildrenExpanded ? "Collapse Children" : "Expand Children"}</button>`
                            : ""
                        }
                        ${
                          this.viewMode === "swimlanes" && lanes.length > 0
                            ? `<button type="button" class="btn-secondary btn-sm" id="expandAllLanesBtn">Expand All</button>
                               <button type="button" class="btn-secondary btn-sm" id="collapseAllLanesBtn">Collapse All</button>`
                            : ""
                        }
                      </div>`
                    : ""
                }
              </div>

              <div class="lane-bar-right">
                <div class="preset-wrap">
                  <label for="boardPresetSelect" class="preset-label">Columns</label>
                  <select id="boardPresetSelect" class="board-role-select" aria-label="Column tracking preset">
                    ${presets
                      .map(
                        (p) =>
                          `<option value="${escHtml(p.id)}" ${activePreset.id === p.id ? "selected" : ""}>${escHtml(p.label)}</option>`
                      )
                      .join("")}
                  </select>
                </div>
              </div>
            </div>

            ${
              this.viewMode === "swimlanes" || this.viewMode === "kanban"
                ? `<div class="cover-stage-bar" role="group" aria-label="Filter mobile stage">
                    <button
                      type="button"
                      class="board-filter-chip"
                      data-cover-stage="all"
                      aria-pressed="${this.coverStage === "all" ? "true" : "false"}"
                    >All Stages</button>
                    ${plan.leaves
                      .map(
                        (leaf) =>
                          `<button
                            type="button"
                            class="board-filter-chip"
                            data-cover-stage="${escHtml(leaf.id)}"
                            aria-pressed="${this.coverStage === leaf.id ? "true" : "false"}"
                          >${escHtml(leaf.label)}</button>`
                      )
                      .join("")}
                  </div>`
                : ""
            }

            <div id="boardCanvas">
              ${canvasHtml}
            </div>
          </div>

          <div class="panel-resizer" data-resizer="board-split"><span class="panel-resizer-pill" aria-hidden="true"></span></div>
          <div class="hinge-gutter" aria-hidden="true"></div>

          <aside
            class="board-side-col"
            data-active-side-tab="${escHtml(this.sideTab)}"
            aria-label="Item details, open bugs, and testrun matrix"
          >
            <div class="side-sub-tabs" role="tablist" aria-label="Details pane view">
              <button
                type="button"
                role="tab"
                class="side-sub-btn"
                data-side-tab="inspector"
                aria-selected="${this.sideTab === "inspector" ? "true" : "false"}"
                tabindex="${this.sideTab === "inspector" ? "0" : "-1"}"
              >Inspector</button>
              <button
                type="button"
                role="tab"
                class="side-sub-btn"
                data-side-tab="bugs"
                aria-selected="${this.sideTab === "bugs" ? "true" : "false"}"
                tabindex="${this.sideTab === "bugs" ? "0" : "-1"}"
              >Bugs (${openBugs.length})</button>
              <button
                type="button"
                role="tab"
                class="side-sub-btn"
                data-side-tab="qa"
                aria-selected="${this.sideTab === "qa" ? "true" : "false"}"
                tabindex="${this.sideTab === "qa" ? "0" : "-1"}"
              >QA (${testruns.length})</button>
            </div>

            <div class="side-pane-section" data-side-panel="inspector">
              ${
                selectedItem
                  ? this.renderItemDetail(
                      selectedItem,
                      sprintItems,
                      items,
                      qaBlockedSet,
                      board,
                      testruns,
                      plan,
                      false,
                      fullHierarchy
                    )
                  : `<section class="card board-panel">
                      <div class="card-head"><h2 class="card-title">Item Inspector</h2></div>
                      <div class="board-panel-body board-inspector-empty">Select any card, list row, or bug to inspect feature session lineage, acceptance criteria, dependencies, QA gate checkpoints, and context handoff brief.</div>
                     </section>`
              }
            </div>

            <section class="card board-panel side-pane-section" data-side-panel="bugs">
              <div class="card-head">
                <h2 class="card-title">Open Bugs (${openBugs.length})</h2>
                <span class="bug-sev-summary">${sevCounts.S1} S1 · ${sevCounts.S2} S2 · ${sevCounts.S3} S3</span>
              </div>
              <div class="board-panel-body">
                ${
                  openBugs.length === 0
                    ? `<div class="issue-row ok">${renderIcon("check", { size: 13 })}<span>Zero open bugs on board</span></div>`
                    : openBugs
                        .map(
                          (b) => `
                            <button
                              type="button"
                              class="bug-row"
                              data-item-id="${escHtml(b.id)}"
                              aria-pressed="${this.selectedItemId === b.id ? "true" : "false"}"
                            >
                              <span class="sev-badge sev-${escHtml((b.severity || "S4").toLowerCase())}">${escHtml(b.severity || "BUG")}</span>
                              <span class="bug-id">${escHtml(b.id)}</span>
                              <span class="bug-title">${escHtml(trunc(b.title, 62))}</span>
                              <span class="state-tag state-${escHtml(b.state)}">${escHtml(b.state)}</span>
                            </button>
                          `
                        )
                        .join("")
                }
              </div>
            </section>

            <section class="card board-panel side-pane-section" data-side-panel="qa">
              <div class="card-head">
                <h2 class="card-title" id="cpMatrixTitle">Testrun Checkpoint Matrix</h2>
                <div class="qa-head-meta">
                  <span class="mono muted">${testruns.length} runs</span>
                  <span class="as-toggletip-wrap">
                    <button
                      type="button"
                      class="as-toggletip-btn tip-toggle-btn"
                      data-tip-key="qa"
                      aria-expanded="${this.showBoardGuide || this.openTips.has("qa") ? "true" : "false"}"
                      aria-label="Toggle QA gate checkpoint guide"
                      title="CP0 = Typecheck & Unit · CP1 = Web Build · CP2 = Full E2E"
                    >${renderIcon("help", { size: 13 })}</button>
                  </span>
                </div>
              </div>
              <div class="board-panel-body">
                ${this.renderTestrunMatrix(testruns, checkpoints)}
              </div>
            </section>
          </aside>
        </div>
      </div>
    `;

    const bannerSlot = this.root.querySelector<HTMLElement>("[data-board-banner-slot]");
    if (bannerSlot && this.workspaceStatus && !this.workspaceStatus.configured) {
      mountWorkspaceOnboardingBanner(bannerSlot, {
        status: this.workspaceStatus,
        embedScope: this.embedScope,
        onSetupComplete: async (nextStatus) => {
          this.workspaceStatus = nextStatus;
          await this.cb.onWorkspaceConfigured?.(nextStatus);
          await this.load(this.currentProject, this.currentWorkspace || undefined);
        },
      });
    }

    this.bindBoardEvents(
      projectId,
      sprintItems,
      items,
      activeItems,
      activeHierarchy,
      fullHierarchy,
      qaBlockedSet,
      board,
      testruns,
      plan,
      lanes
    );

    const nextScroller = this.findActiveScroller();
    if (nextScroller) {
      nextScroller.scrollTop = savedScroll.top;
      nextScroller.scrollLeft = savedScroll.left;
      const syncScrolled = () => {
        if (nextScroller.scrollTop > 2) {
          nextScroller.setAttribute("data-scrolled", "true");
        } else {
          nextScroller.removeAttribute("data-scrolled");
        }
      };
      syncScrolled();
      if (typeof nextScroller.addEventListener === "function") {
        nextScroller.addEventListener("scroll", syncScrolled, { passive: true });
        this.boundScroller = nextScroller;
        this.onScrollerScroll = syncScrolled;
      }
    }

    const splitEl = this.root.querySelector<HTMLElement>(".board-split");
    const splitResizerEl = this.root.querySelector<HTMLElement>('[data-resizer="board-split"]');
    const mainColEl = this.root.querySelector<HTMLElement>(".board-main-col");
    if (splitEl && splitResizerEl && mainColEl) {
      this.boardResizer = attachPanelResizer({
        id: "board-split",
        container: splitEl,
        handle: splitResizerEl,
        primaryPane: mainColEl,
        cssVar: "--board-left",
        persistMode: "ratio",
        minLeft: 320,
        minRight: 260,
        relaxBelowWidth: 680,
        ariaLabel: "Resize Kanban board and details sidebar",
        paneLabel: "Kanban board",
      });
    }

    if (restoreFocusSelector) {
      let target =
        this.findVisibleMatch(restoreFocusSelector) ??
        (restoreFocusSelector.includes("[data-item-id=") && this.selectedItemId
          ? this.findFocusableItemTrigger(this.selectedItemId, this.lastTriggerKind)
          : null);
      if (!target && restoreFocusSelector.includes("[data-nav-dir=")) {
        target =
          this.findVisibleMatch("[data-nav-dir]:not([disabled])") ??
          this.findVisibleMatch("[data-close-inspector]");
      }
      if (target) {
        target.focus({ preventScroll: true });
        if (target instanceof HTMLInputElement) {
          const start =
            searchSelection?.start !== null && searchSelection?.start !== undefined
              ? searchSelection.start
              : target.value.length;
          const end =
            searchSelection?.end !== null && searchSelection?.end !== undefined
              ? searchSelection.end
              : target.value.length;
          target.setSelectionRange(start, end);
        }
      }
    }
  }

  private renderDynamicBanners(
    board: BoardData,
    lanes: readonly FeatureLaneMeta[],
    sprintItems: readonly BoardItem[],
    effectiveSprint: string,
    hasRegisteredFeatures: boolean
  ): string {
    const banners: string[] = [];
    if (!hasRegisteredFeatures && sprintItems.length > 0 && this.viewMode === "swimlanes") {
      banners.push(`
        <div class="migration-banner" role="note">
          <div>
            <strong>No features registered yet — legacy board mode active.</strong>
            Existing items render safely inside <em>Unassigned / General</em>.
            Tag items with <code>board add --feature &lt;slug&gt;</code> or <code>board { op: "feature" }</code> to unlock color-coded swimlanes and cross-session lineage.
          </div>
        </div>
      `);
    }
    if (this.featureFilter !== "all") {
      const feat = ownGet(board.features, this.featureFilter);
      const colors = resolveFeatureColorTokens(
        this.featureFilter === UNASSIGNED_FEATURE_SLUG
          ? "slate"
          : feat?.color ?? pickDeterministicFallbackColor(this.featureFilter)
      );
      const label =
        this.featureFilter === UNASSIGNED_FEATURE_SLUG
          ? "Unassigned / General"
          : feat?.title ?? deriveFallbackFeatureTitle(this.featureFilter);
      const matchedLane = lanes.find((l) => l.slug === this.featureFilter);
      const scopeLabel =
        effectiveSprint === "all" ? "All Sprints" : `Sprint ${effectiveSprint}`;
      banners.push(`
        <div class="focus-banner">
          <span class="focus-banner-left">
            <span class="lane-swatch" style="--lane-color:${colors.color}" aria-hidden="true"></span>
            <span>Focused on feature: <strong>${escHtml(label)}</strong> (${escHtml(scopeLabel)}${matchedLane ? ` · ${matchedLane.totalCount} items` : ""})</span>
          </span>
          <button type="button" class="btn-secondary btn-sm" id="clearFeatureFocusBtn">Clear focus</button>
        </div>
      `);
    }
    if (banners.length === 0) return "";
    return `<div class="board-dynamic-banners">${banners.join("")}</div>`;
  }

  private collectSublaneChildren(
    parentId: string,
    hierarchy: WorkItemHierarchy,
    excludedIds: ReadonlySet<string>
  ): BoardItem[] {
    const out: BoardItem[] = [];
    const visited = new Set<string>([parentId]);
    const walk = (pid: string) => {
      const direct = hierarchy.childrenByParentId.get(pid) ?? [];
      for (const ch of direct) {
        if (visited.has(ch.id) || excludedIds.has(ch.id)) continue;
        visited.add(ch.id);
        out.push(ch);
        walk(ch.id);
      }
    };
    walk(parentId);
    return out;
  }

  private renderTaskboardCard(
    item: BoardItem,
    plan: PresetLayoutPlan,
    qaBlockedSet: Set<string>,
    cpmNode?: BoardCriticalPathNode
  ): string {
    const selected = item.id === this.selectedItemId;
    const isBlocked = item.state === "blocked";
    const qaBlocked = item.state === "test" && qaBlockedSet.has(item.id);
    const qaClear = item.state === "test" && !qaBlocked;
    const hStatus = item.handoff?.status;
    const cpmBadgesHtml = this.renderCpmBadges(item, cpmNode);

    return `
      <button
        type="button"
        class="tb-card is-type-${escHtml(item.type)} ${item.state === "done" ? "is-done" : ""} ${selected ? "selected is-selected" : ""} ${isBlocked ? "is-blocked-card" : ""} ${this.showCriticalPath && cpmNode?.isCritical ? "is-cpm-critical" : ""}"
        data-item-id="${escHtml(item.id)}"
        aria-pressed="${selected ? "true" : "false"}"
      >
        <span class="pbi-top-row">
          ${renderWorkItemTypeIconHtml(item.type)}
          <span class="k-id">${escHtml(item.id)}</span>
          ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
          ${item.split_from ? `<span class="pbi-split-micro">Split</span>` : ""}
          ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="k-pts">${item.points}p</span>` : ""}
        </span>
        <span class="tb-title">${escHtml(item.title)}</span>
        <span class="pbi-meta-row">
          ${isBlocked ? `<span class="badge b-blocked">Blocked${plan.inlineBlocked ? ` · ${escHtml(formatStateLabel(item.blocked_from))}` : ""}</span>` : ""}
          ${!isBlocked && item.state === "ready" && plan.preset.id !== "classic" ? `<span class="badge b-ready">Ready</span>` : ""}
          ${hStatus === "pending_handoff" ? `<span class="handoff-badge handoff-pending">Handoff</span>` : ""}
          ${hStatus === "pending_split" ? `<span class="handoff-badge handoff-split">Split</span>` : ""}
          ${qaBlocked ? `<span class="qa-chip blocked">QA: Blocked</span>` : ""}
          ${qaClear ? `<span class="qa-chip clear">QA: Ready</span>` : ""}
          ${cpmBadgesHtml}
          <span class="k-role-label">${escHtml(item.role)}</span>
          ${item.owner ? `<span class="k-owner">@${escHtml(item.owner)}</span>` : ""}
        </span>
      </button>
    `;
  }

  private renderSwimlanesView(
    board: BoardData,
    lanes: readonly FeatureLaneMeta[],
    filtered: readonly BoardItem[],
    filteredHierarchy: WorkItemHierarchy,
    fullHierarchy: WorkItemHierarchy,
    plan: PresetLayoutPlan,
    effectiveSprint: string,
    qaBlockedSet: Set<string>,
    hasActiveFilter: boolean,
    cpmNodeById: Map<string, BoardCriticalPathNode>,
    qTrim: string
  ): string {
    if (lanes.length === 0) {
      return `
        <div class="card empty-state">
          <h3>No matching items</h3>
          <p>${hasActiveFilter ? "Try widening your search query, feature filter, or sprint selector." : "No items in this sprint yet."}</p>
          ${hasActiveFilter ? `<button type="button" class="btn-secondary" data-inline-reset>Reset Filters</button>` : ""}
        </div>
      `;
    }

    const sublaneParentsByLane = new Map<string, BoardItem[]>();
    const allSublaneParentIds = new Set<string>();
    const sublaneKidsByParentId = new Map<string, BoardItem[]>();
    const placedChildIds = new Set<string>();

    if (this.groupingMode === "sublanes") {
      for (const lane of lanes) {
        const parents = lane.items.filter(
          (it) =>
            filteredHierarchy.effectiveParentById.get(it.id) === null &&
            (it.type === "story" ||
              (filteredHierarchy.childrenByParentId.get(it.id)?.length ?? 0) > 0)
        );
        sublaneParentsByLane.set(lane.slug, parents);
        for (const p of parents) allSublaneParentIds.add(p.id);
      }
      for (const parents of sublaneParentsByLane.values()) {
        for (const st of parents) {
          const kids = this.collectSublaneChildren(
            st.id,
            filteredHierarchy,
            allSublaneParentIds
          );
          sublaneKidsByParentId.set(st.id, kids);
          for (const k of kids) placedChildIds.add(k.id);
        }
      }
    }

    const rowsHtml = lanes
      .map((lane) => {
        const isCollapsed = this.collapsedLanes.has(lane.slug);
        const statusCls =
          lane.status === "completed"
            ? "is-completed"
            : lane.status === "blocked"
              ? "is-blocked"
              : lane.status === "active"
                ? "is-active"
                : "is-planned";

        let innerBodyHtml = "";
        if (this.groupingMode === "nested") {
          const lanePbis = lane.items.filter(
            (it) => filteredHierarchy.effectiveParentById.get(it.id) === null
          );
          const cellHtml = plan.groups
            .map((grp) => {
              const innerCols = grp.leaves
                .map((leaf) => {
                  const cellItems = lanePbis.filter(
                    (it) => resolveItemColumnId(it, plan.preset) === leaf.id
                  );
                  const isDoneCol =
                    leaf.states.length === 1 && leaf.states[0] === "done";
                  const cellKey = `${lane.slug}::${leaf.id}`;
                  const expanded = this.expandedDoneCells.has(cellKey);
                  let shown = cellItems;
                  let moreBtn = "";
                  if (
                    isDoneCol &&
                    !expanded &&
                    !qTrim &&
                    cellItems.length > SWIMLANE_DONE_COMPACT_LIMIT
                  ) {
                    shown = cellItems.slice(0, SWIMLANE_DONE_COMPACT_LIMIT);
                    const hiddenN = cellItems.length - SWIMLANE_DONE_COMPACT_LIMIT;
                    moreBtn = `<button type="button" class="done-expand-btn" data-expand-done="${escHtml(cellKey)}">Show ${hiddenN} earlier done</button>`;
                  } else if (
                    isDoneCol &&
                    expanded &&
                    !qTrim &&
                    cellItems.length > SWIMLANE_DONE_COMPACT_LIMIT
                  ) {
                    moreBtn = `<button type="button" class="done-expand-btn" data-collapse-done="${escHtml(cellKey)}">Collapse earlier done</button>`;
                  }
                  const inner = shown.length
                    ? `${shown
                        .map((it) =>
                          this.renderBoardCard(
                            it,
                            board,
                            plan,
                            effectiveSprint,
                            qaBlockedSet,
                            cpmNodeById.get(it.id),
                            {
                              showFeatureChip: false,
                              hierarchy: filteredHierarchy,
                              fullHierarchy,
                              surfacePrefix: "desk",
                            }
                          )
                        )
                        .join("")}${moreBtn}`
                    : `<span class="cell-empty-mark" aria-hidden="true">&mdash;</span>`;
                  return `<div class="lane-cell">${inner}</div>`;
                })
                .join("");
              return `<div class="lane-group-slot" style="--sub-cols:${grp.leaves.length};">${innerCols}</div>`;
            })
            .join("");
          innerBodyHtml = `<div class="swimlane-cells">${cellHtml}</div>`;
        } else {
          const sublaneParents = sublaneParentsByLane.get(lane.slug) ?? [];

          const subRows = sublaneParents.map((st) => {
            const kids = sublaneKidsByParentId.get(st.id) ?? [];
            const summary = computeChildSummary(kids);
            const totalBugs = kids.filter((k) => k.type === "bug").length;
            const pct = summary.total > 0 ? Math.round((summary.done / summary.total) * 100) : 0;
            const subCollapsed = this.collapsedSublanes.has(st.id);
            const stSel = this.selectedItemId === st.id;

            const childCells = plan.groups
              .map((grp) => {
                const innerCols = grp.leaves
                  .map((leaf) => {
                    const colKids = kids.filter(
                      (k) => resolveItemColumnId(k, plan.preset) === leaf.id
                    );
                    return `<div class="lane-cell">${
                      colKids.length
                        ? colKids
                            .map((k) =>
                              this.renderTaskboardCard(
                                k,
                                plan,
                                qaBlockedSet,
                                cpmNodeById.get(k.id)
                              )
                            )
                            .join("")
                        : `<span class="cell-empty-mark" aria-hidden="true">&mdash;</span>`
                    }</div>`;
                  })
                  .join("");
                return `<div class="lane-group-slot" style="--sub-cols:${grp.leaves.length};">${innerCols}</div>`;
              })
              .join("");

            const subRightHtml =
              summary.total > 0
                ? `${renderChildSummaryPillsHtml(summary, totalBugs)}<span class="sublane-prog"><span class="sublane-prog-track"><span class="sublane-prog-fill" style="width:${pct}%"></span></span><span>${pct}%</span></span>`
                : `<span class="sublane-empty-note">No children yet</span>`;

            return `
              <div class="story-sublane ${subCollapsed ? "is-collapsed" : ""}">
                <div class="story-sublane-hdr">
                  <div class="sublane-left">
                    <button
                      type="button"
                      class="story-sublane-toggle sublane-toggle-btn"
                      data-toggle-sublane="${escHtml(st.id)}"
                      aria-expanded="${!subCollapsed ? "true" : "false"}"
                      aria-controls="desk-sublane-cells-${escHtml(st.id)}"
                      aria-label="Toggle child items for ${escHtml(st.id)}"
                    >
                      <span class="lane-chevron" aria-hidden="true">${SVG_CHEVRON_DOWN}</span>
                    </button>
                    <button
                      type="button"
                      class="sublane-select-btn ${stSel ? "is-selected" : ""}"
                      data-item-id="${escHtml(st.id)}"
                      aria-pressed="${stSel ? "true" : "false"}"
                    >
                      ${renderWorkItemTypeIconHtml(st.type)}
                      <span class="k-id">${escHtml(st.id)}</span>
                      <span class="sublane-title">${escHtml(st.title)}</span>
                      <span class="badge ${stateBadgeClass(st.state)}">${escHtml(formatStateLabel(st.state))}</span>
                    </button>
                  </div>
                  <div class="sublane-right">${subRightHtml}</div>
                </div>
                <div class="swimlane-cells" id="desk-sublane-cells-${escHtml(st.id)}">${childCells}</div>
              </div>
            `;
          });

          const directItems = lane.items.filter(
            (it) => !allSublaneParentIds.has(it.id) && !placedChildIds.has(it.id)
          );
          if (directItems.length > 0) {
            const directCells = plan.groups
              .map((grp) => {
                const innerCols = grp.leaves
                  .map((leaf) => {
                    const colDirect = directItems.filter(
                      (k) => resolveItemColumnId(k, plan.preset) === leaf.id
                    );
                    return `<div class="lane-cell">${
                      colDirect.length
                        ? colDirect
                            .map((k) =>
                              this.renderTaskboardCard(
                                k,
                                plan,
                                qaBlockedSet,
                                cpmNodeById.get(k.id)
                              )
                            )
                            .join("")
                        : `<span class="cell-empty-mark" aria-hidden="true">&mdash;</span>`
                    }</div>`;
                  })
                  .join("");
                return `<div class="lane-group-slot" style="--sub-cols:${grp.leaves.length};">${innerCols}</div>`;
              })
              .join("");
            subRows.push(`
              <div class="story-sublane is-unparented">
                <div class="story-sublane-hdr">
                  <span class="sublane-left sublane-direct-label">Direct / Standalone Items (${directItems.length})</span>
                </div>
                <div class="swimlane-cells">${directCells}</div>
              </div>
            `);
          }
          innerBodyHtml = `<div class="story-sublane-list">${subRows.join("")}</div>`;
        }

        const sprintBtn =
          lane.otherSprintCount > 0
            ? `<button type="button" class="sprint-span-pill" data-expand-feature-sprints="${escHtml(lane.slug)}" title="Show this feature across all sprints">${escHtml(lane.otherSprintHint)}</button>`
            : "";

        const focusBtn = !lane.isUnassigned
          ? `<button type="button" class="btn-secondary btn-sm" data-focus-feature="${escHtml(lane.slug)}">${this.featureFilter === lane.slug ? "Unfocus" : "Focus"}</button>`
          : "";

        return `
          <section
            class="swimlane-band ${isCollapsed ? "is-collapsed" : ""} ${lane.status === "completed" ? "is-completed" : ""}"
            style="--lane-color:${lane.colors.color};--lane-fg:${lane.colors.fg};--lane-tint:${lane.colors.tint};--lane-card-tint:${lane.colors.card};"
            aria-label="${escHtml(lane.title)} swimlane"
          >
            <div class="swimlane-header">
              <div class="lane-head-left">
                <button
                  type="button"
                  class="lane-toggle-btn"
                  data-toggle-lane="${escHtml(lane.slug)}"
                  aria-expanded="${!isCollapsed ? "true" : "false"}"
                >
                  <span class="lane-chevron" aria-hidden="true">${SVG_CHEVRON_DOWN}</span>
                  <span class="lane-swatch" aria-hidden="true"></span>
                  <span class="lane-title">${escHtml(lane.title)}</span>
                </button>
                <span class="lane-status-pill ${statusCls}">${escHtml(lane.statusLabel)}</span>
                <span class="lane-collapsed-summary">${lane.doneCount}/${lane.totalCount} done${lane.totalPts > 0 ? ` · ${lane.totalPts} pts` : ""}</span>
              </div>
              <div class="lane-head-right">
                <span class="lane-progress" title="Feature completion">
                  <span class="lane-prog-track"><span class="lane-prog-fill" style="width:${lane.pct}%"></span></span>
                  <span>${lane.doneCount}/${lane.totalCount}${lane.totalPts > 0 ? ` · ${lane.donePts}/${lane.totalPts}p` : ""}</span>
                </span>
                ${renderSessionPillHtml(lane)}
                ${sprintBtn}
                ${focusBtn}
              </div>
            </div>
            ${innerBodyHtml}
          </section>
        `;
      })
      .join("");

    const stageMatch = (it: BoardItem): boolean =>
      this.coverStage === "all" ||
      resolveItemColumnId(it, plan.preset) === this.coverStage;

    const accHtml = lanes
      .map((lane) => {
        const isCollapsed = this.collapsedLanes.has(lane.slug);
        const statusCls =
          lane.status === "completed"
            ? "is-completed"
            : lane.status === "blocked"
              ? "is-blocked"
              : lane.status === "active"
                ? "is-active"
                : "is-planned";

        let bodyHtml = "";
        if (this.groupingMode === "nested") {
          const shownItems = lane.items.filter(
            (it) =>
              filteredHierarchy.effectiveParentById.get(it.id) === null &&
              stageMatch(it)
          );
          const doneOnly = shownItems.filter((i) => i.state === "done");
          const nonDone = shownItems.filter((i) => i.state !== "done");
          const cellKey = `${lane.slug}::acc-done`;
          const exp = this.expandedDoneCells.has(cellKey);
          const visDone =
            exp || qTrim
              ? doneOnly
              : doneOnly.slice(0, SWIMLANE_DONE_COMPACT_LIMIT);

          bodyHtml = nonDone
            .concat(visDone)
            .map((it) =>
              this.renderBoardCard(
                it,
                board,
                plan,
                effectiveSprint,
                qaBlockedSet,
                cpmNodeById.get(it.id),
                {
                  showFeatureChip: false,
                  hierarchy: filteredHierarchy,
                  fullHierarchy,
                  surfacePrefix: "cov",
                }
              )
            )
            .join("");
          if (!exp && !qTrim && doneOnly.length > SWIMLANE_DONE_COMPACT_LIMIT) {
            const hiddenN = doneOnly.length - SWIMLANE_DONE_COMPACT_LIMIT;
            bodyHtml += `<button type="button" class="done-expand-btn" data-expand-done="${escHtml(cellKey)}">Show ${hiddenN} earlier done</button>`;
          } else if (exp && !qTrim && doneOnly.length > SWIMLANE_DONE_COMPACT_LIMIT) {
            bodyHtml += `<button type="button" class="done-expand-btn" data-collapse-done="${escHtml(cellKey)}">Collapse earlier done</button>`;
          }
        } else {
          const sublaneParents = sublaneParentsByLane.get(lane.slug) ?? [];
          const parts: string[] = [];

          for (const st of sublaneParents) {
            const allKids = sublaneKidsByParentId.get(st.id) ?? [];
            const kids = allKids.filter(stageMatch);
            if (kids.length === 0 && !stageMatch(st)) continue;
            const subCollapsed = this.collapsedSublanes.has(st.id);
            const stSel = this.selectedItemId === st.id;
            parts.push(`
              <div class="acc-story-group ${subCollapsed ? "is-collapsed" : ""}">
                <div class="acc-story-hdr">
                  <button
                    type="button"
                    class="story-sublane-toggle sublane-toggle-btn"
                    data-toggle-sublane="${escHtml(st.id)}"
                    aria-expanded="${!subCollapsed ? "true" : "false"}"
                    aria-controls="cov-sublane-cells-${escHtml(st.id)}"
                    aria-label="Toggle child items for ${escHtml(st.id)}"
                  >
                    <span class="lane-chevron" aria-hidden="true">${SVG_CHEVRON_DOWN}</span>
                  </button>
                  <button
                    type="button"
                    class="sublane-select-btn ${stSel ? "is-selected" : ""}"
                    data-item-id="${escHtml(st.id)}"
                    aria-pressed="${stSel ? "true" : "false"}"
                  >
                    ${renderWorkItemTypeIconHtml(st.type)}
                    <span class="k-id">${escHtml(st.id)}</span>
                    <span class="acc-story-title">${escHtml(st.title)}</span>
                  </button>
                  <span class="badge ${stateBadgeClass(st.state)}">${escHtml(formatStateLabel(st.state))}</span>
                </div>
                <div class="acc-story-children" id="cov-sublane-cells-${escHtml(st.id)}" ${subCollapsed ? "hidden" : ""}>
                  ${
                    kids.length > 0
                      ? kids
                          .map((k) =>
                            this.renderTaskboardCard(
                              k,
                              plan,
                              qaBlockedSet,
                              cpmNodeById.get(k.id)
                            )
                          )
                          .join("")
                      : `<span class="cell-empty-mark">No children in stage</span>`
                  }
                </div>
              </div>
            `);
          }

          const directItems = lane.items.filter(
            (it) =>
              !allSublaneParentIds.has(it.id) &&
              !placedChildIds.has(it.id) &&
              stageMatch(it)
          );
          if (directItems.length > 0) {
            parts.push(`
              <div class="acc-story-group is-unparented">
                <div class="acc-story-hdr">
                  <span class="sublane-direct-label">Direct / Standalone Items (${directItems.length})</span>
                </div>
                <div class="acc-story-children">
                  ${directItems
                    .map((k) =>
                      this.renderTaskboardCard(
                        k,
                        plan,
                        qaBlockedSet,
                        cpmNodeById.get(k.id)
                      )
                    )
                    .join("")}
                </div>
              </div>
            `);
          }
          bodyHtml = parts.join("");
        }

        if (!bodyHtml) {
          bodyHtml = `<span class="cell-empty-mark">No items in this stage</span>`;
        }

        return `
          <section
            class="acc-lane ${isCollapsed ? "is-collapsed" : ""}"
            style="--lane-color:${lane.colors.color};--lane-fg:${lane.colors.fg};--lane-tint:${lane.colors.tint};--lane-card-tint:${lane.colors.card};"
          >
            <div class="acc-lane-head">
              <div class="acc-lane-head-row">
                <button
                  type="button"
                  class="lane-toggle-btn"
                  data-toggle-lane="${escHtml(lane.slug)}"
                  aria-expanded="${!isCollapsed ? "true" : "false"}"
                >
                  <span class="lane-chevron" aria-hidden="true">${SVG_CHEVRON_DOWN}</span>
                  <span class="lane-swatch" aria-hidden="true"></span>
                  <span class="lane-title">${escHtml(lane.title)}</span>
                </button>
                <span class="lane-status-pill ${statusCls}">${lane.doneCount}/${lane.totalCount}</span>
              </div>
              <div class="acc-lane-subrow">
                ${renderSessionPillHtml(lane)}
                ${
                  lane.otherSprintCount > 0
                    ? `<button type="button" class="sprint-span-pill" data-expand-feature-sprints="${escHtml(lane.slug)}">${escHtml(lane.otherSprintHint)}</button>`
                    : ""
                }
              </div>
            </div>
            <div class="acc-lane-body">${bodyHtml}</div>
          </section>
        `;
      })
      .join("");

    const headerItems =
      this.groupingMode === "nested" ? filteredHierarchy.topLevelItems : filtered;

    return `
      <div
        class="swimlane-scroll desktop-only-matrix"
        role="region"
        tabindex="0"
        aria-label="Unified agile board with continuous vertical columns and horizontal feature swimlanes"
      >
        <div
          class="unified-board"
          style="--matrix-min-w:${plan.minWidth}px;--group-grid-tpl:${plan.gridTemplate};--col-gap:${plan.colGap};"
        >
          ${renderMatrixHeaderHtml(plan, headerItems)}
          <div class="unified-board-body">
            ${renderColumnBackdropHtml(plan)}
            <div class="swimlane-rows">${rowsHtml}</div>
          </div>
        </div>
      </div>
      <div class="accordion-stack mobile-accordion-only" role="region" tabindex="0" aria-label="Feature swimlane accordions">
        ${accHtml}
      </div>
    `;
  }

  private renderKanbanView(
    board: BoardData,
    filtered: readonly BoardItem[],
    filteredHierarchy: WorkItemHierarchy,
    fullHierarchy: WorkItemHierarchy,
    plan: PresetLayoutPlan,
    effectiveSprint: string,
    qaBlockedSet: Set<string>,
    hasActiveFilter: boolean,
    cpmNodeById: Map<string, BoardCriticalPathNode>,
    qTrim: string
  ): string {
    const displayItems =
      this.groupingMode === "nested" ? filteredHierarchy.topLevelItems : filtered;
    if (displayItems.length === 0) {
      return `
        <div class="card empty-state">
          <h3>No matching items</h3>
          <p>${hasActiveFilter ? "No board items match your active filters." : "No board items in this sprint."}</p>
          ${hasActiveFilter ? `<button type="button" class="btn-secondary" data-inline-reset>Reset filters</button>` : ""}
        </div>
      `;
    }

    const colsHtml = plan.groups
      .map((grp) => {
        const innerCols = grp.leaves
          .map((leaf) => {
            const colItems = displayItems.filter(
              (it) => resolveItemColumnId(it, plan.preset) === leaf.id
            );
            const isDone = leaf.states.length === 1 && leaf.states[0] === "done";
            const cellKey = `kanban::${leaf.id}`;
            const exp = this.expandedDoneCells.has(cellKey);
            const capDone =
              isDone &&
              !exp &&
              !qTrim &&
              colItems.length > KANBAN_DONE_COMPACT_LIMIT;
            const shown = capDone
              ? colItems.slice(0, KANBAN_DONE_COMPACT_LIMIT)
              : colItems;
            let extra = "";
            if (capDone) {
              const hiddenN = colItems.length - KANBAN_DONE_COMPACT_LIMIT;
              extra = `<button type="button" class="done-expand-btn" data-expand-done="${escHtml(cellKey)}">Show ${hiddenN} earlier done items</button>`;
            } else if (
              isDone &&
              exp &&
              !qTrim &&
              colItems.length > KANBAN_DONE_COMPACT_LIMIT
            ) {
              extra = `<button type="button" class="done-expand-btn" data-collapse-done="${escHtml(cellKey)}">Collapse earlier done</button>`;
            }
            const isCoverFocused =
              this.coverStage === "all" || this.coverStage === leaf.id;
            return `<div class="kanban-col-body ${isCoverFocused ? "is-cover-focused" : "is-cover-dimmed"}">${
              shown.length > 0
                ? `${shown
                    .map((it) =>
                      this.renderBoardCard(
                        it,
                        board,
                        plan,
                        effectiveSprint,
                        qaBlockedSet,
                        cpmNodeById.get(it.id),
                        {
                          showFeatureChip: true,
                          showParentJump: this.groupingMode !== "nested",
                          hierarchy: filteredHierarchy,
                          fullHierarchy,
                          surfacePrefix: "kanban",
                        }
                      )
                    )
                    .join("")}${extra}`
                : `<span class="cell-empty-mark">Empty</span>`
            }</div>`;
          })
          .join("");
        return `<div class="lane-group-slot" style="--sub-cols:${grp.leaves.length};">${innerCols}</div>`;
      })
      .join("");

    return `
      <div
        class="kanban-scroll"
        role="region"
        tabindex="0"
        aria-label="Kanban board honoring ${escHtml(plan.preset.label)} preset"
      >
        <div
          class="unified-board"
          style="--matrix-min-w:${plan.minWidth}px;--group-grid-tpl:${plan.gridTemplate};--col-gap:${plan.colGap};"
        >
          ${renderMatrixHeaderHtml(plan, displayItems)}
          <div class="unified-board-body">
            ${renderColumnBackdropHtml(plan)}
            <div class="kanban-body-grid">${colsHtml}</div>
          </div>
        </div>
      </div>
    `;
  }

  private renderChildStageTagHtml(child: BoardItem): string {
    const label = formatStateLabel(child.state);
    if (child.type === "bug" && child.severity === "S1") {
      return `<span class="pbi-child-tag tag-s1">S1 · ${escHtml(label)}</span>`;
    }
    const cls =
      child.state === "done"
        ? "tag-done"
        : child.state === "dev"
          ? "tag-dev"
          : child.state === "test"
            ? "tag-test"
            : child.state === "design"
              ? "tag-plan"
              : child.state === "blocked"
                ? "tag-s1"
                : "";
    const txt =
      child.type === "bug" && child.severity
        ? `${child.severity} · ${label}`
        : label;
    return `<span class="pbi-child-tag ${cls}">${escHtml(txt)}</span>`;
  }

  private renderBoardCard(
    item: BoardItem,
    board: BoardData,
    plan: PresetLayoutPlan,
    effectiveSprint: string,
    qaBlockedSet: Set<string>,
    cpmNode?: BoardCriticalPathNode,
    opts?: {
      showFeatureChip?: boolean;
      showParentJump?: boolean;
      hierarchy?: WorkItemHierarchy;
      fullHierarchy?: WorkItemHierarchy;
      surfacePrefix?: string;
    }
  ): string {
    const selected = item.id === this.selectedItemId;
    const featSlug = item.feature?.trim();
    const feat = featSlug ? ownGet(board.features, featSlug) : undefined;
    const colors = resolveFeatureColorTokens(
      featSlug
        ? feat?.color ?? pickDeterministicFallbackColor(featSlug)
        : "slate"
    );

    const deps = item.deps ?? [];
    const acCount = item.ac?.length ?? 0;
    const hStatus = item.handoff?.status;
    const handoffBadgeHtml =
      hStatus === "pending_handoff"
        ? `<span class="handoff-badge handoff-pending">Handoff</span>`
        : hStatus === "pending_split"
          ? `<span class="handoff-badge handoff-split">Split</span>`
          : "";
    const qaBlocked = item.state === "test" && qaBlockedSet.has(item.id);
    const qaClear = item.state === "test" && !qaBlocked;
    const cpmBadgesHtml = this.renderCpmBadges(item, cpmNode);

    const isBlocked = item.state === "blocked";
    const blockedBadgeHtml = isBlocked
      ? `<span class="badge b-blocked">Blocked${plan.inlineBlocked ? ` · from ${escHtml(formatStateLabel(item.blocked_from))}` : ""}</span>`
      : "";
    const readyBadgeHtml =
      !isBlocked && item.state === "ready" && plan.preset.id !== "classic"
        ? `<span class="badge b-ready">Ready</span>`
        : "";
    const featChipHtml =
      opts?.showFeatureChip && featSlug
        ? renderFeatureChipHtml(featSlug, board.features, { asButton: false })
        : "";

    const children =
      this.groupingMode === "nested" && opts?.hierarchy
        ? this.collectSublaneChildren(item.id, opts.hierarchy, new Set())
        : [];
    const hasChildren = children.length > 0;
    const fullParentId =
      opts?.fullHierarchy?.effectiveParentById.get(item.id) ?? null;
    const parentBadgeInCard =
      !hasChildren && !opts?.showParentJump && fullParentId
        ? `<span class="badge b-story">&#8627; ${escHtml(fullParentId)}</span>`
        : "";

    const innerBodyHtml = `
      <div class="k-card-top">
        ${renderWorkItemTypeIconHtml(item.type)}
        <span class="k-id">${escHtml(item.id)}</span>
        <span class="k-type-tag">${escHtml(item.type)}</span>
        ${effectiveSprint === "all" && item.sprint ? `<span class="badge b-type">${escHtml(item.sprint)}</span>` : ""}
        ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
        ${blockedBadgeHtml}
        ${readyBadgeHtml}
        ${handoffBadgeHtml}
        ${qaBlocked ? `<span class="qa-chip blocked">QA: Blocked</span>` : ""}
        ${qaClear ? `<span class="qa-chip clear">QA: Ready</span>` : ""}
        ${cpmBadgesHtml}
        ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="k-pts">${item.points} pts</span>` : ""}
      </div>
      <div class="k-title">${escHtml(item.title)}</div>
      ${featChipHtml || parentBadgeInCard ? `<div class="k-meta">${featChipHtml}${parentBadgeInCard}</div>` : ""}
      <div class="k-meta">
        <span class="k-role">${escHtml(item.role)}</span>
        ${item.owner ? `<span class="k-owner">@${escHtml(item.owner)}</span>` : ""}
        ${acCount > 0 ? `<span class="k-ac-chip">${acCount} AC</span>` : ""}
        ${item.split_from ? `<span class="dep-tag split-origin-tag">${SVG_DEP_ARROW} split ${escHtml(item.split_from)}</span>` : ""}
        ${deps.map((d) => `<span class="dep-tag">${SVG_DEP_ARROW} ${escHtml(d)}</span>`).join("")}
      </div>
    `;

    const cardClasses = `k-card ${selected ? "selected is-selected" : ""} type-${escHtml(item.type)} is-type-${escHtml(item.type)} ${isBlocked ? "is-blocked-card" : ""} ${hStatus === "pending_handoff" || hStatus === "pending_split" ? "has-handoff" : ""} ${this.showCriticalPath && cpmNode?.isCritical ? "is-cpm-critical" : ""}`;
    const cardStyle = `--lane-color:${colors.color};--lane-card-tint:${colors.card};`;

    if (hasChildren) {
      const idPrefix = opts?.surfacePrefix ?? "desk";
      const summary = computeChildSummary(children);
      const totalBugs = children.filter((c) => c.type === "bug").length;
      const pct =
        summary.total > 0 ? Math.round((summary.done / summary.total) * 100) : 0;
      const isExpanded = this.expandedStories.has(item.id);
      const pillsHtml = renderChildSummaryPillsHtml(summary, totalBugs);

      const childRowsHtml = children
        .map((ch) => {
          const chSel = ch.id === this.selectedItemId;
          return `
            <button
              type="button"
              class="nested-child-row pbi-child-row is-type-${escHtml(ch.type)} ${ch.state === "done" ? "is-done" : ""} ${chSel ? "is-selected" : ""}"
              data-item-id="${escHtml(ch.id)}"
              aria-pressed="${chSel ? "true" : "false"}"
              aria-label="${escHtml(`${ch.type} ${ch.id}: ${ch.title} (${formatStateLabel(ch.state)})`)}"
            >
              ${renderStateGlyphHtml(ch.state)}
              <span class="pbi-child-body">
                <span class="pbi-child-id-line">
                  ${renderWorkItemTypeIconHtml(ch.type)}
                  <span class="pbi-child-id">${escHtml(ch.id)}</span>
                  ${ch.split_from ? `<span class="pbi-split-micro">Split</span>` : ""}
                </span>
                <span class="pbi-child-title">${escHtml(ch.title)}</span>
              </span>
              ${this.renderChildStageTagHtml(ch)}
            </button>
          `;
        })
        .join("");

      return `
        <article class="${cardClasses} has-children" style="${cardStyle}">
          <button
            type="button"
            class="k-card-trigger"
            data-item-id="${escHtml(item.id)}"
            aria-pressed="${selected ? "true" : "false"}"
            aria-label="${escHtml(`${item.type} ${item.id}: ${item.title}`)}"
          >
            ${innerBodyHtml}
          </button>
          <div class="pbi-children-wrap">
            <button
              type="button"
              class="story-children-toggle pbi-drawer-toggle"
              data-toggle-story="${escHtml(item.id)}"
              aria-expanded="${isExpanded ? "true" : "false"}"
              aria-controls="${idPrefix}-story-kids-${escHtml(item.id)}"
            >
              <span class="pbi-drawer-top">
                <span class="pbi-drawer-left">
                  <span class="pbi-drawer-chev" aria-hidden="true">${SVG_CHEVRON_DOWN}</span>
                  ${pillsHtml}
                </span>
                <span class="mono pbi-drawer-pct">${pct}%</span>
              </span>
              <span class="pbi-mini-prog" aria-hidden="true"><span class="pbi-mini-prog-fill" style="width:${pct}%"></span></span>
            </button>
            <div class="pbi-child-list" id="${idPrefix}-story-kids-${escHtml(item.id)}" ${isExpanded ? "" : "hidden"}>
              ${childRowsHtml}
            </div>
          </div>
        </article>
      `;
    }

    if (opts?.showParentJump && fullParentId) {
      return `
        <article class="${cardClasses} has-parent-jump" style="${cardStyle}">
          <button
            type="button"
            class="k-card-trigger"
            data-item-id="${escHtml(item.id)}"
            aria-pressed="${selected ? "true" : "false"}"
            aria-label="${escHtml(`${item.type} ${item.id}: ${item.title}`)}"
          >
            ${innerBodyHtml}
          </button>
          <div class="pbi-card-jump-bar">
            <button
              type="button"
              class="parent-jump-chip"
              data-jump-item="${escHtml(fullParentId)}"
              title="Inspect parent ${escHtml(fullParentId)}"
            >&#8627; ${escHtml(fullParentId)}</button>
          </div>
        </article>
      `;
    }

    return `
      <button
        type="button"
        class="${cardClasses}"
        style="${cardStyle}"
        data-item-id="${escHtml(item.id)}"
        aria-pressed="${selected ? "true" : "false"}"
      >
        ${innerBodyHtml}
      </button>
    `;
  }

  private renderCriticalPathStrip(): string {
    const report = this.criticalPathReport;
    if (!report) {
      if (this.criticalPathLoading) {
        return `<div class="board-cpm-wrap card" role="status" aria-live="polite"><span class="muted">Computing Critical Path &amp; Earned Value…</span></div>`;
      }
      if (this.criticalPathError) {
        return `<div class="board-cpm-wrap card" role="alert"><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;"><span class="cpm-err-msg">Critical Path unavailable: ${escHtml(this.criticalPathError)}</span><button type="button" class="btn-secondary btn-sm" data-cpm-retry>Retry</button></div></div>`;
      }
      return `<div class="board-cpm-wrap card"><span class="muted">No critical path data available for this sprint.</span></div>`;
    }

    const evm = report.evm;
    const pct = Math.round((evm.completionRatio ?? 0) * 100);
    const spiText = Number.isFinite(evm.spi) ? evm.spi.toFixed(2) : "0.00";
    const cycleHtml =
      report.hasCycle && report.cycles.length > 0
        ? `<div class="board-cycle-banner" role="alert">
            <strong>Dependency Cycle Detected:</strong>
            <span>${report.cycles.map((c) => escHtml(c.join(" -> "))).join(" · ")}</span>
          </div>`
        : "";

    return `
      <section class="board-cpm-wrap card" aria-label="Project Design Earned Value and Critical Path">
        ${cycleHtml}
        <div class="board-cpm-scroll" role="region" tabindex="0" aria-label="Earned Value and Critical Path metrics">
          <div class="board-cpm-strip">
            <div class="board-cpm-metric">
              <span class="board-cpm-lbl">Earned Value</span>
              <strong class="board-cpm-val mono">${evm.earnedPoints} / ${evm.plannedPoints} pts (${pct}%)</strong>
            </div>
            <div class="board-cpm-metric" title="Schedule Performance Index (earned / planned points)">
              <span class="board-cpm-lbl">SPI</span>
              <strong class="board-cpm-val mono">${escHtml(spiText)}</strong>
            </div>
            <div class="board-cpm-metric">
              <span class="board-cpm-lbl">Critical Path</span>
              <strong class="board-cpm-val mono">${report.criticalPathLength} pts (${report.criticalRemainingPoints} rem)</strong>
            </div>
            <div class="board-cpm-metric">
              <span class="board-cpm-lbl">Blocked Critical</span>
              <strong class="board-cpm-val mono ${evm.blockedCriticalCount > 0 ? "is-warn" : ""}">${evm.blockedCriticalCount}</strong>
            </div>
            <div class="board-cpm-metric">
              <span class="board-cpm-lbl">In Progress / Rem</span>
              <strong class="board-cpm-val mono">${evm.inProgressPoints} / ${evm.remainingPoints} pts</strong>
            </div>
          </div>
        </div>
      </section>
    `;
  }

  private renderCpmBadges(
    item: BoardItem,
    cpmNode?: BoardCriticalPathNode
  ): string {
    if (!this.showCriticalPath || !cpmNode) return "";
    const parts: string[] = [];
    if (cpmNode.isCritical) {
      parts.push(
        `<span class="cpm-badge cpm-critical" title="Critical path (0 float)">CP</span>`
      );
    }
    if (cpmNode.totalFloat > 0 && item.state !== "done") {
      parts.push(
        `<span class="cpm-badge cpm-float" title="Total float: +${escHtml(String(cpmNode.totalFloat))} pts">Float: +${escHtml(String(cpmNode.totalFloat))}</span>`
      );
    }
    if (cpmNode.isBottleneck) {
      parts.push(
        `<span class="cpm-badge cpm-bottleneck" title="Blocks ${escHtml(String(cpmNode.downstreamCount))} downstream item(s)">Bottleneck (${escHtml(String(cpmNode.downstreamCount))})</span>`
      );
    }
    return parts.join("");
  }

  private renderListView(
    board: BoardData,
    filtered: BoardItem[],
    filteredHierarchy: WorkItemHierarchy,
    plan: PresetLayoutPlan,
    qaBlockedSet: Set<string>,
    hasActiveFilter: boolean,
    cpmNodeById?: Map<string, BoardCriticalPathNode>
  ): string {
    if (filtered.length === 0) {
      return `
        <div class="card empty-state">
          <h3>No matching items</h3>
          <p>${hasActiveFilter ? "No board items match your active filters." : "No board items in this sprint."}</p>
          ${hasActiveFilter ? `<button type="button" class="btn-secondary" data-inline-reset>Reset filters</button>` : ""}
        </div>
      `;
    }

    const orderedRows: Array<{ item: BoardItem; isChild: boolean }> = [];
    const emitted = new Set<string>();
    const appendWithChildren = (item: BoardItem, isChild: boolean) => {
      if (emitted.has(item.id)) return;
      emitted.add(item.id);
      orderedRows.push({ item, isChild });
      for (const ch of filteredHierarchy.childrenByParentId.get(item.id) ?? []) {
        appendWithChildren(ch, true);
      }
    };
    for (const top of filteredHierarchy.topLevelItems) {
      appendWithChildren(top, false);
    }
    for (const it of filtered) {
      if (!emitted.has(it.id)) {
        orderedRows.push({ item: it, isChild: false });
      }
    }

    return `
      <div class="list-scroll" role="region" tabindex="0" aria-label="Filtered issues list">
        <table class="issue-table issue-list-table">
          <caption class="visually-hidden">Sprint board items</caption>
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Title</th>
              <th scope="col">Feature</th>
              <th scope="col">Stage</th>
              <th scope="col">Flags</th>
              <th scope="col">Owner</th>
              <th scope="col">Pts</th>
            </tr>
          </thead>
          <tbody>
            ${orderedRows
              .map(({ item: it, isChild }) => {
                const selected = it.id === this.selectedItemId;
                const qaBlocked = it.state === "test" && qaBlockedSet.has(it.id);
                const qaClear = it.state === "test" && !qaBlocked;
                const hStatus = it.handoff?.status;
                const colId = resolveItemColumnId(it, plan.preset);
                const colLabel =
                  plan.leaves.find((l) => l.id === colId)?.label ??
                  formatStateLabel(it.blocked_from);
                return `
                  <tr data-selected="${selected ? "true" : "false"}" class="${isChild ? "is-child-row" : ""}">
                    <th scope="row">
                      <button
                        type="button"
                        class="issue-row-btn mono"
                        data-item-id="${escHtml(it.id)}"
                        aria-pressed="${selected ? "true" : "false"}"
                      >
                        ${isChild ? `<span class="list-child-arrow" aria-hidden="true">&#8627;</span>` : ""}
                        ${renderWorkItemTypeIconHtml(it.type)}
                        <span class="k-id">${escHtml(it.id)}</span>
                        <span class="k-type-tag">${escHtml(it.type)}</span>
                      </button>
                    </th>
                    <td>
                      <button type="button" class="issue-row-btn" data-item-id="${escHtml(it.id)}" aria-pressed="${selected ? "true" : "false"}">
                        <span>${escHtml(it.title)}</span>
                      </button>
                    </td>
                    <td>${renderFeatureChipHtml(it.feature, board.features, { asButton: true })}</td>
                    <td><span class="state-tag state-${escHtml(it.state)}">${escHtml(it.state)}${it.state === "blocked" ? ` · ${escHtml(colLabel)}` : ""}</span></td>
                    <td>
                      <div class="issue-flags-cell">
                        ${it.severity ? `<span class="sev-badge sev-${escHtml(it.severity.toLowerCase())}">${escHtml(it.severity)}</span>` : ""}
                        ${hStatus === "pending_handoff" ? `<span class="handoff-badge handoff-pending">Handoff</span>` : ""}
                        ${hStatus === "pending_split" ? `<span class="handoff-badge handoff-split">Split</span>` : ""}
                        ${qaBlocked ? `<span class="qa-chip blocked">QA: Blocked</span>` : ""}
                        ${qaClear ? `<span class="qa-chip clear">QA: Ready</span>` : ""}
                        ${this.renderCpmBadges(it, cpmNodeById?.get(it.id))}
                      </div>
                    </td>
                    <td class="mono issue-owner-cell">${escHtml(it.owner ? `@${it.owner}` : it.role)}</td>
                    <td class="mono issue-pts-cell">${typeof it.points === "number" && Number.isFinite(it.points) ? `${it.points}p` : "—"}</td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderHierarchyJumpRowHtml(it: BoardItem, extraBadge = ""): string {
    return `
      <button type="button" class="hier-row is-${escHtml(it.type)}" data-jump-item="${escHtml(it.id)}">
        ${renderStateGlyphHtml(it.state)}
        <span class="hier-row-main">
          <span class="hier-row-top">
            ${renderWorkItemTypeIconHtml(it.type)}
            <span class="k-id">${escHtml(it.id)}</span>
            ${it.severity ? `<span class="sev-badge sev-${escHtml(it.severity.toLowerCase())}">${escHtml(it.severity)}</span>` : ""}
            ${extraBadge}
            <span class="badge ${stateBadgeClass(it.state)} hier-row-state">${escHtml(formatStateLabel(it.state))}</span>
          </span>
          <span class="hier-row-title">${escHtml(it.title)}</span>
        </span>
      </button>
    `;
  }

  private renderItemDetail(
    item: BoardItem,
    scopedItems: BoardItem[],
    allItems: BoardItem[],
    qaBlockedSet: Set<string>,
    board: BoardData,
    testruns: TestrunRecord[],
    plan: PresetLayoutPlan,
    inSheet: boolean,
    fullHierarchy?: WorkItemHierarchy
  ): string {
    const hierarchy = fullHierarchy ?? buildWorkItemHierarchy(allItems);
    const ac = item.ac ?? [];
    const deps = item.deps ?? [];
    const notes = item.notes ?? [];
    const splitFrom = item.split_from?.trim();
    const effectiveParentId = hierarchy.effectiveParentById.get(item.id) ?? null;
    const parentItem = effectiveParentId
      ? hierarchy.itemById.get(effectiveParentId) ?? null
      : null;
    const childItems = hierarchy.childrenByParentId.get(item.id) ?? [];
    const childSummary = computeChildSummary(childItems);
    const childPct =
      childSummary.total > 0
        ? Math.round((childSummary.done / childSummary.total) * 100)
        : 0;
    const childSpikes = childItems.filter((c) => c.type === "spike");
    const childTasks = childItems.filter((c) => c.type === "task");
    const childBugs = childItems.filter((c) => c.type === "bug");
    const childOther = childItems.filter(
      (c) => c.type !== "spike" && c.type !== "task" && c.type !== "bug"
    );

    const hierSections: string[] = [];
    if (parentItem) {
      hierSections.push(
        `<div class="hier-group-lbl"><span>Parent Story</span></div><div class="hier-list">${this.renderHierarchyJumpRowHtml(
          parentItem,
          item.split_from === parentItem.id ? `<span class="badge b-task">Split source</span>` : ""
        )}</div>`
      );
    }
    if (childSpikes.length > 0) {
      hierSections.push(
        `<div class="hier-group-lbl"><span>Spikes</span><span class="mono hier-count-spike">${childSpikes.length}</span></div><div class="hier-list">${childSpikes
          .map((s) => this.renderHierarchyJumpRowHtml(s))
          .join("")}</div>`
      );
    }
    if (childTasks.length > 0) {
      hierSections.push(
        `<div class="hier-group-lbl"><span>Child Tasks (${childSummary.tasksDone}/${childSummary.tasksTotal} done)</span></div><div class="hier-list">${childTasks
          .map((t) =>
            this.renderHierarchyJumpRowHtml(
              t,
              t.split_from ? `<span class="badge b-type">Split</span>` : ""
            )
          )
          .join("")}</div>`
      );
    }
    if (childBugs.length > 0) {
      hierSections.push(
        `<div class="hier-group-lbl"><span>Linked Bugs</span><span class="mono hier-count-bug">${childSummary.openBugs} open</span></div><div class="hier-list">${childBugs
          .map((b) => this.renderHierarchyJumpRowHtml(b))
          .join("")}</div>`
      );
    }
    if (childOther.length > 0) {
      hierSections.push(
        `<div class="hier-group-lbl"><span>Linked Children</span><span class="mono">${childOther.length}</span></div><div class="hier-list">${childOther
          .map((c) => this.renderHierarchyJumpRowHtml(c))
          .join("")}</div>`
      );
    }

    const hierarchyHtml = `
      <section class="hier-box" aria-label="Work-item hierarchy">
        <div class="hier-hdr">
          <h4>Work-Item Hierarchy</h4>
          ${
            childSummary.total > 0
              ? `<span class="mono hier-hdr-stats">${childSummary.done}/${childSummary.total} done (${childPct}%)</span>`
              : ""
          }
        </div>
        ${
          childSummary.total > 0
            ? `<div class="pbi-mini-prog" aria-hidden="true"><div class="pbi-mini-prog-fill" style="width:${childPct}%"></div></div>`
            : ""
        }
        ${
          hierSections.length > 0
            ? hierSections.join("")
            : `<span class="hier-empty-note">Standalone item (no parent Story or child items).</span>`
        }
      </section>
    `;

    const hasSplitParentItem = Boolean(
      splitFrom && allItems.some((i) => i.id === splitFrom) && splitFrom !== effectiveParentId
    );
    const handoffHtml = item.handoff ? this.renderHandoffSection(item, item.handoff) : "";

    const navList = scopedItems.some((i) => i.id === item.id) ? scopedItems : allItems;
    const idx = navList.findIndex((i) => i.id === item.id);
    const prevItem = idx > 0 ? navList[idx - 1] : null;
    const nextItem = idx >= 0 && idx < navList.length - 1 ? navList[idx + 1] : null;
    const qaBlocked = item.state === "test" && qaBlockedSet.has(item.id);

    const suiteName = item.suite || "default";
    const suiteCps =
      item.required_checkpoints && item.required_checkpoints.length > 0
        ? item.required_checkpoints
        : ownGet(board.suites, suiteName) ?? ["CP0", "CP1", "CP2"];
    const safeTestruns = Array.isArray(testruns) ? testruns : [];
    const linkedRun =
      safeTestruns.find((r) => (r.items ?? []).includes(item.id)) ??
      safeTestruns.find((r) => r.suite === suiteName) ??
      safeTestruns[0];

    const colId = resolveItemColumnId(item, plan.preset);
    const colLabel = plan.leaves.find((l) => l.id === colId)?.label ?? colId;

    const featSlug = item.feature?.trim();
    const feat = featSlug ? ownGet(board.features, featSlug) : undefined;
    const baseSessions = featSlug
      ? mergeFeatureSessions(
          feat,
          ownGet(this.data?.activeSessionsByFeature, featSlug),
          this.embedScope
        )
      : [];
    const handoffSid = item.handoff?.session_id?.trim();
    const sessionsForItem = baseSessions.slice();
    if (
      !this.embedScope.embedMode &&
      handoffSid &&
      !sessionsForItem.some((s) => s.sessionId === handoffSid)
    ) {
      sessionsForItem.unshift({
        sessionId: handoffSid,
        ide: this.embedScope.lockedIde ?? "antigravity",
        actor: item.handoff?.actor,
        isLive: false,
        lastSeenAt: item.handoff?.created_at,
        lastSeenMs: item.handoff?.created_at ? Date.parse(item.handoff.created_at) || 0 : 0,
      });
    }

    return `
      <section class="${inSheet ? "item-sheet-section" : "card board-panel"}" aria-label="Selected item details">
        ${
          inSheet
            ? ""
            : `<div class="card-head">
                <h2 class="card-title"><span class="mono">${escHtml(item.id)}</span> · ${escHtml(item.type.toUpperCase())}</h2>
                <div class="inspector-head-actions">
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-icon"
                    data-nav-dir="prev"
                    data-nav-item="${escHtml(prevItem?.id ?? "")}"
                    ${prevItem ? "" : "disabled"}
                    aria-label="Previous item"
                    title="Previous item"
                  >${SVG_CHEVRON_LEFT}</button>
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-icon"
                    data-nav-dir="next"
                    data-nav-item="${escHtml(nextItem?.id ?? "")}"
                    ${nextItem ? "" : "disabled"}
                    aria-label="Next item"
                    title="Next item"
                  >${renderIcon("chevronRight", { size: 14 })}</button>
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-icon"
                    data-close-inspector
                    aria-label="Close inspector"
                    title="Close inspector"
                  >${renderIcon("close", { size: 14 })}</button>
                </div>
              </div>`
        }
        <div class="${inSheet ? "item-sheet-body" : "board-panel-body item-detail-body"}">
          <div class="item-detail-badges">
            ${renderWorkItemTypeIconHtml(item.type)}
            <span class="state-tag state-${escHtml(item.state)}">${escHtml(item.state)}${item.state === "blocked" && item.blocked_from ? ` (from ${escHtml(formatStateLabel(item.blocked_from))})` : ""}</span>
            ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="tech-tag mono">${item.points} pts</span>` : ""}
            ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
            ${
              item.state === "test"
                ? `<span class="qa-chip ${qaBlocked ? "blocked" : "clear"}">${qaBlocked ? "QA Gate: Blocked" : "QA Gate: Ready"}</span>`
                : ""
            }
            ${renderFeatureChipHtml(item.feature, board.features, { asButton: true, fullTitle: true })}
          </div>
          <div class="item-detail-title">${escHtml(item.title)}</div>
          ${
            item.state === "blocked" && item.blocked_reason
              ? `<div class="insp-blocked-reason">${escHtml(item.blocked_reason)}</div>`
              : ""
          }
          ${hierarchyHtml}
          <div class="item-detail-meta">
            <span>Column: <b>${escHtml(colLabel)} (${escHtml(plan.preset.label)})</b></span>
            <span>Role: <b>${escHtml(item.role)}</b></span>
            <span>Owner: <b>${escHtml(item.owner ? `@${item.owner}` : "Unassigned")}</b></span>
            <span>Sprint: <b class="mono">${escHtml(item.sprint || "—")}</b></span>
            <span>Suite: <b class="mono">${escHtml(suiteName)}</b></span>
          </div>
          <div>
            <div class="item-sub-hdr">Session Lineage</div>
            ${renderSessionLineageHtml(sessionsForItem)}
          </div>
          ${
            (splitFrom && splitFrom !== effectiveParentId) || deps.length > 0
              ? `<div class="dep-row">
                  ${
                    splitFrom && splitFrom !== effectiveParentId
                      ? hasSplitParentItem
                        ? `<button type="button" class="dep-tag split-parent-btn dep-link-btn" data-jump-item="${escHtml(splitFrom)}">Split from ${escHtml(splitFrom)} ${renderIcon("external", { size: 12 })}</button>`
                        : `<span class="dep-tag split-origin-tag">Split from ${escHtml(splitFrom)}</span>`
                      : ""
                  }
                  ${deps
                    .map((d) =>
                      allItems.some((i) => i.id === d)
                        ? `<button type="button" class="dep-tag dep-link-btn" data-jump-item="${escHtml(d)}">Depends on ${escHtml(d)} ${renderIcon("external", { size: 12 })}</button>`
                        : `<span class="dep-tag">Depends on ${escHtml(d)}</span>`
                    )
                    .join("")}
                </div>`
              : ""
          }
          <div class="insp-cp-bar" aria-label="Required verification checkpoints">
            <span class="item-sub-hdr">Checkpoints${linkedRun ? ` (${escHtml(linkedRun.id)})` : ""}:</span>
            ${suiteCps
              .map((cp) => {
                const val = ownGet(linkedRun?.results, cp) ?? "pending";
                const lower = val.toLowerCase();
                const cls = lower.startsWith("pass")
                  ? "passed"
                  : lower.startsWith("fail")
                    ? "failed"
                    : "running";
                return `<span class="cp-badge cp-${cls}">${escHtml(cp)}: ${escHtml(val.toUpperCase())}</span>`;
              })
              .join("")}
          </div>
          ${handoffHtml}
          ${
            ac.length > 0
              ? `<div class="item-sub-hdr">Acceptance Criteria (${ac.length})</div>
                 <ul class="ac-checklist">
                   ${ac
                     .map(
                       (a) => `
                         <li class="ac-item">
                           ${
                             item.state === "done"
                               ? renderIcon("check", { size: 13 })
                               : `<span class="dot-swatch ac-pending-dot" aria-hidden="true"></span>`
                           }
                           <span>${escHtml(a)}</span>
                         </li>
                       `
                     )
                     .join("")}
                 </ul>`
              : ""
          }
          ${
            notes.length > 0
              ? `<div class="item-sub-hdr">Notes Timeline (${notes.length})</div>
                 <ul class="notes-timeline">
                   ${notes
                     .slice(-5)
                     .reverse()
                     .map((n) => `<li class="note-entry">${escHtml(n)}</li>`)
                     .join("")}
                 </ul>`
              : ""
          }
          ${
            inSheet
              ? `<div class="sheet-nav-row">
                  <button
                    type="button"
                    class="btn-secondary"
                    data-nav-dir="prev"
                    data-nav-item="${escHtml(prevItem?.id ?? "")}"
                    ${prevItem ? "" : "disabled"}
                  >${SVG_CHEVRON_LEFT}<span>Previous</span></button>
                  <button
                    type="button"
                    class="btn-secondary"
                    data-nav-dir="next"
                    data-nav-item="${escHtml(nextItem?.id ?? "")}"
                    ${nextItem ? "" : "disabled"}
                  ><span>Next</span>${renderIcon("chevronRight", { size: 14 })}</button>
                </div>`
              : ""
          }
        </div>
      </section>
    `;
  }

  private bindBoardEvents(
    projectId: string,
    sprintItems: BoardItem[],
    allItems: BoardItem[],
    filteredItems: BoardItem[],
    filteredHierarchy: WorkItemHierarchy,
    fullHierarchy: WorkItemHierarchy,
    qaBlockedSet: Set<string>,
    board: BoardData,
    testruns: TestrunRecord[],
    plan: PresetLayoutPlan,
    lanes: readonly FeatureLaneMeta[]
  ): void {
    this.root.querySelector("#toggleBoardGuideBtn")?.addEventListener("click", () => {
      this.showBoardGuide = !this.showBoardGuide;
      this.render("#toggleBoardGuideBtn");
    });

    this.root.querySelector("#headerCompactBtn")?.addEventListener("click", () => {
      this.headerCompact = !this.headerCompact;
      writeStoredHeaderCompact(this.headerCompact);
      this.render("#headerCompactBtn");
    });

    this.root.querySelector("#toggleCriticalPathBtn")?.addEventListener("click", () => {
      this.criticalPathUserToggled = true;
      this.showCriticalPath = !this.showCriticalPath;
      const desiredSprint = this.effectiveCriticalPathSprintParam();
      const staleForSprint =
        !this.criticalPathReport ||
        (desiredSprint !== undefined &&
          this.criticalPathReport.sprint !== desiredSprint);
      if (this.showCriticalPath && staleForSprint && !this.criticalPathLoading) {
        void this.refreshCriticalPath({
          restoreFocusSelector: "#toggleCriticalPathBtn",
        });
        return;
      }
      this.render("#toggleCriticalPathBtn");
    });

    this.root.querySelector("[data-cpm-retry]")?.addEventListener("click", () => {
      void this.refreshCriticalPath({
        restoreFocusSelector: "#toggleCriticalPathBtn",
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-tip-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.tipKey;
        if (!key) return;
        if (this.openTips.has(key)) this.openTips.delete(key);
        else this.openTips.add(key);
        this.render(`button[data-tip-key="${this.cssEscape(key)}"]`);
      });
    });

    this.bindHandoffCopyButtons(this.root);

    this.root.querySelector("[data-board-refresh]")?.addEventListener("click", () => {
      void this.load(this.currentProject);
    });
    this.root.querySelector("[data-jump-studio]")?.addEventListener("click", () => {
      this.cb.onJumpToLiveStudio(projectId || "");
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-jump-session]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.jumpSession?.trim();
        this.cb.onJumpToLiveStudio(projectId || "", sid || undefined);
      });
    });

    this.root
      .querySelector<HTMLSelectElement>("#boardSprintSelect")
      ?.addEventListener("change", (e) => {
        const sel = e.currentTarget as HTMLSelectElement;
        this.sprintFilter = sel.value;
        this.criticalPathReport = null;
        this.criticalPathError = null;
        this.render("#boardSprintSelect");
        if (this.showCriticalPath && !this.embedScope.mcpAppMode) {
          void this.refreshCriticalPath({
            restoreFocusSelector: "#boardSprintSelect",
            silentLoading: true,
          });
        }
      });

    this.root
      .querySelector<HTMLInputElement>("#boardSearchInput")
      ?.addEventListener("input", (e) => {
        const inp = e.currentTarget as HTMLInputElement;
        this.searchQuery = inp.value;
        this.render("#boardSearchInput");
      });

    this.root.querySelector("#boardSearchClear")?.addEventListener("click", () => {
      this.searchQuery = "";
      this.render("#boardSearchInput");
    });

    this.root
      .querySelector<HTMLSelectElement>("#boardFeatureSelect")
      ?.addEventListener("change", (e) => {
        const sel = e.currentTarget as HTMLSelectElement;
        this.featureFilter = sel.value;
        this.render("#boardFeatureSelect");
      });

    this.root
      .querySelector<HTMLSelectElement>("#boardTypeSelect")
      ?.addEventListener("change", (e) => {
        const sel = e.currentTarget as HTMLSelectElement;
        this.typeFilter = sel.value;
        this.render("#boardTypeSelect");
      });

    this.root
      .querySelector<HTMLSelectElement>("#boardRoleSelect")
      ?.addEventListener("change", (e) => {
        const sel = e.currentTarget as HTMLSelectElement;
        this.roleFilter = sel.value;
        this.render("#boardRoleSelect");
      });

    this.root
      .querySelector<HTMLSelectElement>("#boardPresetSelect")
      ?.addEventListener("change", (e) => {
        const sel = e.currentTarget as HTMLSelectElement;
        this.storedPresetId = sel.value;
        this.coverStage = "all";
        this.backlogToggleOverride = null;
        writeStoredColumnPreset(sel.value);
        this.render("#boardPresetSelect");
      });

    this.root.querySelector("#toggleDoneBtn")?.addEventListener("click", () => {
      this.showDone = !this.showDone;
      this.render("#toggleDoneBtn");
    });

    this.root.querySelector("#toggleBacklogBtn")?.addEventListener("click", () => {
      const currentEffective =
        this.backlogToggleOverride !== null
          ? this.backlogToggleOverride
          : plan.preset.showBacklogByDefault !== false;
      this.backlogToggleOverride = !currentEffective;
      this.render("#toggleBacklogBtn");
    });

    this.root.querySelector("#toggleArchivedBtn")?.addEventListener("click", () => {
      this.showArchived = !this.showArchived;
      this.render("#toggleArchivedBtn");
    });

    this.root.querySelector("#expandAllLanesBtn")?.addEventListener("click", () => {
      this.collapsedLanes.clear();
      this.collapsedLanesUserModified = true;
      writeStoredCollapsedLanes(projectId, this.collapsedLanes);
      this.render("#expandAllLanesBtn");
    });

    this.root.querySelector("#collapseAllLanesBtn")?.addEventListener("click", () => {
      for (const l of lanes) {
        this.collapsedLanes.add(l.slug);
      }
      this.collapsedLanesUserModified = true;
      writeStoredCollapsedLanes(projectId, this.collapsedLanes);
      this.render("#collapseAllLanesBtn");
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-toggle-lane]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const slug = btn.dataset.toggleLane;
        if (!slug) return;
        if (this.collapsedLanes.has(slug)) this.collapsedLanes.delete(slug);
        else this.collapsedLanes.add(slug);
        this.collapsedLanesUserModified = true;
        writeStoredCollapsedLanes(projectId, this.collapsedLanes);
        this.render(`button[data-toggle-lane="${this.cssEscape(slug)}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-focus-feature]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const slug = btn.dataset.focusFeature;
        if (!slug) return;
        this.featureFilter = this.featureFilter === slug ? "all" : slug;
        this.render("#boardFeatureSelect");
      });
    });

    this.root.querySelector("#clearFeatureFocusBtn")?.addEventListener("click", () => {
      this.featureFilter = "all";
      this.render("#boardFeatureSelect");
    });

    this.root
      .querySelectorAll<HTMLButtonElement>("button[data-expand-feature-sprints]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const slug = btn.dataset.expandFeatureSprints;
          if (!slug) return;
          this.sprintFilter = "all";
          this.featureFilter = slug;
          this.render("#boardSprintSelect");
        });
      });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-expand-done]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.expandDone;
        if (!key) return;
        this.expandedDoneCells.add(key);
        this.render(`button[data-collapse-done="${this.cssEscape(key)}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-collapse-done]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.collapseDone;
        if (!key) return;
        this.expandedDoneCells.delete(key);
        this.render(`button[data-expand-done="${this.cssEscape(key)}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-cover-stage]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const stage = btn.dataset.coverStage;
        if (!stage) return;
        this.coverStage = stage;
        this.render(`button[data-cover-stage="${this.cssEscape(stage)}"]`);
      });
    });

    const resetFilters = () => {
      this.searchQuery = "";
      this.quickFilter = "all";
      this.featureFilter = "all";
      this.roleFilter = "all";
      this.typeFilter = "all";
      this.showDone = true;
      this.backlogToggleOverride = null;
      this.render("#boardSearchInput");
    };
    this.root.querySelector("#clearFiltersBtn")?.addEventListener("click", resetFilters);
    this.root.querySelectorAll("[data-inline-reset]").forEach((btn) => {
      btn.addEventListener("click", resetFilters);
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-quick-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.quickFilter as QuickFilter | undefined;
        if (!next) return;
        const wasQaBtn = btn.classList.contains("qa-gate-btn");
        this.quickFilter = this.quickFilter === next && next !== "all" ? "all" : next;
        const selector = wasQaBtn
          ? `.qa-gate-btn[data-quick-filter="${next}"]`
          : `.board-filter-chip[data-quick-filter="${next}"]`;
        this.render(this.root.querySelector(selector) ? selector : `button[data-quick-filter="${next}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-view-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.viewMode as BoardViewMode | undefined;
        if (!mode) return;
        this.viewMode = mode;
        writeStoredViewMode(mode);
        this.render(`button[data-view-mode="${mode}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-grouping]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.grouping as GroupingMode | undefined;
        if (mode !== "nested" && mode !== "sublanes") return;
        this.groupingMode = mode;
        writeStoredGroupingMode(mode);
        this.render(`button[data-grouping="${mode}"]`);
      });
    });

    this.root.querySelector("#toggleChildrenBtn")?.addEventListener("click", () => {
      const parents = filteredItems.filter(
        (it) =>
          filteredHierarchy.effectiveParentById.get(it.id) === null &&
          (filteredHierarchy.childrenByParentId.get(it.id)?.length ?? 0) > 0
      );
      if (this.groupingMode === "nested") {
        const anyOpen = parents.some((p) => this.expandedStories.has(p.id));
        if (anyOpen) {
          for (const p of parents) this.expandedStories.delete(p.id);
        } else {
          for (const p of parents) this.expandedStories.add(p.id);
        }
        this.expandedStoriesUserModified = true;
        writeStoredExpandedStories(projectId, this.expandedStories);
      } else {
        const anyOpen = parents.some((p) => !this.collapsedSublanes.has(p.id));
        if (anyOpen) {
          for (const p of parents) this.collapsedSublanes.add(p.id);
        } else {
          for (const p of parents) this.collapsedSublanes.delete(p.id);
        }
        writeStoredCollapsedSublanes(projectId, this.collapsedSublanes);
      }
      this.render("#toggleChildrenBtn");
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-toggle-story]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.toggleStory;
        if (!sid) return;
        if (this.expandedStories.has(sid)) this.expandedStories.delete(sid);
        else this.expandedStories.add(sid);
        this.expandedStoriesUserModified = true;
        writeStoredExpandedStories(projectId, this.expandedStories);
        this.render(`button[data-toggle-story="${this.cssEscape(sid)}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-toggle-sublane]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.toggleSublane;
        if (!sid) return;
        if (this.collapsedSublanes.has(sid)) this.collapsedSublanes.delete(sid);
        else this.collapsedSublanes.add(sid);
        writeStoredCollapsedSublanes(projectId, this.collapsedSublanes);
        this.render(`button[data-toggle-sublane="${this.cssEscape(sid)}"]`);
      });
    });

    const wireTablist = (selector: string, onSelect: (tab: HTMLButtonElement) => void) => {
      const tabs = Array.from(this.root.querySelectorAll<HTMLButtonElement>(selector));
      tabs.forEach((tab, idx) => {
        tab.addEventListener("click", () => onSelect(tab));
        tab.addEventListener("keydown", (e) => {
          let nextIdx = -1;
          if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
          else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = tabs.length - 1;
          const nextTab = nextIdx >= 0 ? tabs[nextIdx] : undefined;
          if (nextTab) {
            e.preventDefault();
            onSelect(nextTab);
          }
        });
      });
    };

    wireTablist("button.cover-subtab-btn[data-cover-sub]", (tab) => {
      const sub = tab.dataset.coverSub as CoverSubTab | undefined;
      if (!sub) return;
      this.coverSub = sub;
      this.render(`button.cover-subtab-btn[data-cover-sub="${sub}"]`);
    });

    wireTablist("button.side-sub-btn[data-side-tab]", (tab) => {
      const st = tab.dataset.sideTab as SideTab | undefined;
      if (!st) return;
      this.sideTab = st;
      this.render(`button.side-sub-btn[data-side-tab="${st}"]`);
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-item-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.itemId ?? null;
        if (!id) return;
        const triggerKind: TriggerKind = btn.classList.contains("bug-row")
          ? "bug-row"
          : btn.classList.contains("issue-row-btn")
            ? "issue-row-btn"
            : btn.classList.contains("nested-child-row")
              ? "nested-child-row"
              : btn.classList.contains("tb-card")
                ? "tb-card"
                : btn.classList.contains("sublane-select-btn")
                  ? "sublane-select-btn"
                  : btn.classList.contains("k-card-trigger")
                    ? "k-card-trigger"
                    : "k-card";
        this.lastTriggerKind = triggerKind;
        const focusSel = `.${triggerKind}[data-item-id="${this.cssEscape(id)}"]`;
        if (this.isCoverViewport()) {
          this.selectedItemId = id;
          this.lastTriggerItemId = id;
          this.render(focusSel);
          const item = allItems.find((i) => i.id === id);
          if (item) {
            this.openSheetForItem(
              item,
              sprintItems,
              allItems,
              qaBlockedSet,
              board,
              testruns,
              plan,
              projectId,
              fullHierarchy
            );
          }
          return;
        }
        this.selectedItemId = this.selectedItemId === id ? null : id;
        if (this.selectedItemId) {
          this.sideTab = "inspector";
        }
        this.render(focusSel);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-nav-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.navItem;
        if (!nextId) return;
        const target = allItems.find((i) => i.id === nextId);
        if (target) {
          this.revealItemForFocus(target, fullHierarchy.itemById, projectId);
        }
        const dir = btn.dataset.navDir === "prev" ? "prev" : "next";
        this.selectedItemId = nextId;
        this.render(`[data-nav-dir="${dir}"]:not([disabled])`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-jump-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.jumpItem;
        if (!nextId) return;
        const target = allItems.find((i) => i.id === nextId);
        if (!target) return;
        this.selectedItemId = nextId;
        this.revealItemForFocus(target, fullHierarchy.itemById, projectId);
        const targetParentId = fullHierarchy.effectiveParentById.get(nextId);
        const escNext = this.cssEscape(nextId);
        this.lastTriggerKind =
          this.viewMode === "list"
            ? "issue-row-btn"
            : this.groupingMode === "sublanes"
              ? this.root.querySelector(`.sublane-select-btn[data-item-id="${escNext}"]`)
                ? "sublane-select-btn"
                : this.root.querySelector(`.tb-card[data-item-id="${escNext}"]`)
                  ? "tb-card"
                  : this.viewMode === "swimlanes"
                    ? !targetParentId &&
                      (target.type === "story" ||
                        (fullHierarchy.childrenByParentId.get(nextId)?.length ?? 0) > 0)
                      ? "sublane-select-btn"
                      : "tb-card"
                    : targetParentId
                      ? "k-card-trigger"
                      : "k-card"
              : this.groupingMode === "nested" && targetParentId
                ? "nested-child-row"
                : (fullHierarchy.childrenByParentId.get(nextId)?.length ?? 0) > 0 &&
                    this.groupingMode === "nested"
                  ? "k-card-trigger"
                  : "k-card";
        if (this.isCoverViewport()) {
          this.lastTriggerItemId = nextId;
          this.coverSub = "board";
          this.render();
          this.openSheetForItem(
            target,
            sprintItems,
            allItems,
            qaBlockedSet,
            board,
            testruns,
            plan,
            projectId,
            fullHierarchy
          );
          return;
        }
        this.sideTab = "inspector";
        this.render(`.${this.lastTriggerKind}[data-item-id="${this.cssEscape(nextId)}"]`);
      });
    });

    this.root.querySelector("[data-close-inspector]")?.addEventListener("click", () => {
      const prev = this.selectedItemId;
      this.selectedItemId = null;
      this.render(
        prev ? `.${this.lastTriggerKind}[data-item-id="${this.cssEscape(prev)}"]` : undefined
      );
    });

    this.root.querySelectorAll<HTMLElement>("tr[data-run-id], button[data-run-id]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (el.tagName === "TR" && (e.target as HTMLElement)?.closest("button[data-run-id]")) {
          return;
        }
        const runId = el.dataset.runId;
        if (!runId) return;
        this.selectedRunId = runId;
        this.render(`.cp-run-btn[data-run-id="${this.cssEscape(runId)}"]`);
      });
    });
  }

  private bindHandoffCopyButtons(container: ParentNode): void {
    container
      .querySelectorAll<HTMLButtonElement>("button[data-copy-handoff-cmd]")
      .forEach((btn) => {
        btn.addEventListener("click", async () => {
          const cmd = btn.dataset.copyHandoffCmd;
          if (!cmd) return;
          const ok = await copyTextSafe(cmd);
          const orig = btn.dataset.origLabel || btn.textContent || "Copy";
          btn.dataset.origLabel = orig;
          btn.textContent = ok ? "Copied" : "Copy failed";
          btn.setAttribute("data-copied", ok ? "true" : "false");
          window.setTimeout(() => {
            btn.textContent = orig;
            btn.removeAttribute("data-copied");
          }, 1600);
        });
      });
  }

  private buildHandoffResumeCommands(
    item: BoardItem,
    handoff: NonNullable<BoardItem["handoff"]>
  ): Array<{ ide: "antigravity" | "claude-code" | "copilot-vscode"; label: string; cmd: string }> {
    const isSplit = handoff.status === "pending_split";
    const actionPhrase = isSplit
      ? `run board split and dispatch child tasks for ${item.id}`
      : `pack and resume ${item.id}`;
    const all: Array<{
      ide: "antigravity" | "claude-code" | "copilot-vscode";
      label: string;
      cmd: string;
    }> = [
      {
        ide: "antigravity",
        label: "Antigravity",
        cmd: `Use handoff-dispatcher to ${actionPhrase} via board handoff_pack`,
      },
      {
        ide: "claude-code",
        label: "Claude Code",
        cmd: `claude --agent handoff-dispatcher "${actionPhrase} via board handoff_pack"`,
      },
      {
        ide: "copilot-vscode",
        label: "VS Code Copilot",
        cmd: `@handoff-dispatcher ${actionPhrase} via board handoff_pack`,
      },
    ];
    if (this.embedScope.embedMode && this.embedScope.lockedIde) {
      return all.filter((entry) => entry.ide === this.embedScope.lockedIde);
    }
    return all;
  }

  private renderHandoffSection(
    item: BoardItem,
    handoff: NonNullable<BoardItem["handoff"]>
  ): string {
    const statusLabel =
      handoff.status === "pending_handoff"
        ? "PENDING HANDOFF"
        : handoff.status === "pending_split"
          ? "PENDING SPLIT"
          : handoff.status.toUpperCase();
    const statusCls =
      handoff.status === "pending_split"
        ? "handoff-split"
        : handoff.status === "pending_handoff"
          ? "handoff-pending"
          : handoff.status === "resumed"
            ? "handoff-resumed"
            : "handoff-cleared";
    const kindLabel = handoff.kind === "task_split" ? "Task Split" : "Fresh Context";

    const ctxParts: string[] = [];
    if (typeof handoff.context_percent === "number" && Number.isFinite(handoff.context_percent)) {
      ctxParts.push(`${handoff.context_percent.toFixed(1)}%`);
    }
    if (
      typeof handoff.context_tokens === "number" &&
      typeof handoff.context_window === "number"
    ) {
      ctxParts.push(
        `${fmtTokens(handoff.context_tokens)} / ${fmtContextWindow(handoff.context_window)}`
      );
    } else if (typeof handoff.context_tokens === "number") {
      ctxParts.push(`${fmtTokens(handoff.context_tokens)} tokens`);
    } else if (typeof handoff.context_window === "number") {
      ctxParts.push(`${fmtContextWindow(handoff.context_window)} window`);
    }

    const objective = handoff.objective?.trim();
    const targetRole = handoff.target_role?.trim() || item.role;
    const recommendedTier = handoff.recommended_tier?.trim();
    const rerouteReason = handoff.reroute_reason?.trim();
    const compactFocus = handoff.compact_focus?.trim();
    const evidence = handoff.evidence ?? [];
    const decisions = handoff.decisions ?? [];
    const assumptions = handoff.assumptions ?? [];
    const unresolvedIssues = handoff.unresolved_issues ?? [];
    const modifiedFiles = handoff.modified_files ?? [];
    const verifiedChecks = handoff.verified_checks ?? [];
    const remainingWork = handoff.remaining_work ?? [];
    const splitProposals = handoff.split_proposals ?? [];
    const showHandoffTip = this.showBoardGuide || this.openTips.has("handoff");
    const isPending =
      handoff.status === "pending_handoff" || handoff.status === "pending_split";
    const resumeCmds = isPending ? this.buildHandoffResumeCommands(item, handoff) : [];

    return `
      <details class="handoff-details" open aria-label="Context Handoff and Split Brief">
        <summary>
          <span class="handoff-brief-title">Context Handoff / Split Brief${ctxParts.length > 0 ? ` · ${escHtml(ctxParts[0])}` : ""}</span>
          <span class="handoff-brief-badges">
            <span class="handoff-badge ${statusCls}">${escHtml(statusLabel)}</span>
            <span class="tech-tag">${escHtml(kindLabel)}</span>
          </span>
        </summary>

        <div class="handoff-details-body">
          <div class="handoff-brief-meta">
            <span>Actor: <b>${escHtml(handoff.actor)}</b></span>
            <span>Target: <b>${escHtml(targetRole)}</b></span>
            ${recommendedTier ? `<span>Tier: <b class="mono">${escHtml(recommendedTier)}</b></span>` : ""}
            ${ctxParts.length > 0 ? `<span>Context: <b class="mono">${escHtml(ctxParts.join(" · "))}</b></span>` : ""}
            ${handoff.created_at ? `<span>At: <code class="mono">${escHtml(handoff.created_at)}</code></span>` : ""}
          </div>

          ${
            rerouteReason
              ? `<div class="handoff-reroute-note">Reroute rationale: ${escHtml(rerouteReason)}</div>`
              : ""
          }

          ${
            resumeCmds.length > 0
              ? `<div class="handoff-dispatch-box" aria-label="Resume via Handoff Dispatcher">
                   <div class="item-sub-hdr">Resume via <code>handoff-dispatcher</code></div>
                   <div class="handoff-dispatch-list">
                     ${resumeCmds
                       .map(
                         (entry) => `
                           <div class="handoff-dispatch-row">
                             <span class="handoff-dispatch-ide">${escHtml(entry.label)}</span>
                             <code class="handoff-dispatch-cmd">${escHtml(entry.cmd)}</code>
                             <button
                               type="button"
                               class="handoff-copy-btn"
                               data-copy-handoff-cmd="${escHtml(entry.cmd)}"
                               aria-label="Copy ${escHtml(entry.label)} resume command for ${escHtml(item.id)}"
                             >Copy</button>
                           </div>
                         `
                       )
                       .join("")}
                   </div>
                 </div>`
              : ""
          }

          ${
            objective
              ? `<div class="item-sub-hdr">Objective</div>
                 <p class="handoff-objective">${escHtml(objective)}</p>`
              : ""
          }

          <p class="handoff-summary">${escHtml(handoff.summary)}</p>

          ${
            handoff.continuation_brief
              ? `<div class="item-sub-hdr">Continuation Brief</div>
                 <div class="handoff-continuation">${escHtml(handoff.continuation_brief)}</div>`
              : ""
          }

          ${
            compactFocus
              ? `<div class="item-sub-hdr">Native Compact Fallback Focus</div>
                 <div class="handoff-compact-focus">${escHtml(compactFocus)}</div>`
              : ""
          }

          ${
            decisions.length > 0
              ? `<div class="item-sub-hdr">Decisions (${decisions.length})</div>
                 <ul class="item-list">${decisions.map((d) => `<li>${escHtml(d)}</li>`).join("")}</ul>`
              : ""
          }

          ${
            assumptions.length > 0
              ? `<div class="item-sub-hdr">Assumptions (${assumptions.length})</div>
                 <ul class="item-list">${assumptions.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>`
              : ""
          }

          ${
            unresolvedIssues.length > 0
              ? `<div class="item-sub-hdr handoff-issues-hdr">Unresolved Issues (${unresolvedIssues.length})</div>
                 <ul class="item-list handoff-issues-list">${unresolvedIssues.map((u) => `<li>${escHtml(u)}</li>`).join("")}</ul>`
              : ""
          }

          ${
            modifiedFiles.length > 0
              ? `<div class="item-sub-hdr">Modified Files (${modifiedFiles.length})</div>
                 <ul class="item-list handoff-file-list">${modifiedFiles.map((f) => `<li><code>${escHtml(f)}</code></li>`).join("")}</ul>`
              : ""
          }

          ${
            verifiedChecks.length > 0
              ? `<div class="item-sub-hdr">Verified Checks (${verifiedChecks.length})</div>
                 <ul class="item-list">${verifiedChecks.map((c) => `<li>${escHtml(c)}</li>`).join("")}</ul>`
              : ""
          }

          ${
            evidence.length > 0
              ? `<div class="item-sub-hdr">Evidence (${evidence.length})</div>
                 <ul class="item-list handoff-evidence-list">${evidence.map((e) => `<li>${escHtml(e)}</li>`).join("")}</ul>`
              : ""
          }

          ${
            remainingWork.length > 0
              ? `<div class="item-sub-hdr">Remaining Work (${remainingWork.length})</div>
                 <ul class="item-list">${remainingWork.map((w) => `<li>${escHtml(w)}</li>`).join("")}</ul>`
              : ""
          }

          <div class="handoff-guide-row">
            <span class="item-sub-hdr">Handoff Guidance</span>
            <span class="as-toggletip-wrap">
              <button
                type="button"
                class="as-toggletip-btn tip-toggle-btn"
                data-tip-key="handoff"
                aria-expanded="${showHandoffTip ? "true" : "false"}"
                aria-label="Toggle handoff guidance"
                title="How to act on Context Handoff or Split Briefs"
              >${renderIcon("help", { size: 13 })}</button>
            </span>
          </div>
          <div class="panel-takeaway as-guide-callout" ${showHandoffTip ? "" : "hidden"}>
            <strong>How to act on this brief:</strong> Delegate to <code>handoff-dispatcher</code> (or call MCP <code>board handoff_pack</code> / <code>board split</code>) to dispatch a fresh 0%-context specialist without bloating <code>orchestrator</code>.
          </div>

          ${
            splitProposals.length > 0
              ? `<div class="item-sub-hdr">Split Proposals (${splitProposals.length})</div>
                 <div class="split-proposals-list">
                   ${splitProposals
                     .map(
                       (sp, idx) => `
                         <article class="split-proposal-card">
                           <div class="split-proposal-head">
                             <strong>${idx + 1}. ${escHtml(sp.title)}</strong>
                             <span class="tech-tag">${escHtml(sp.role)}</span>
                           </div>
                           ${sp.rationale ? `<p class="split-proposal-rationale">${escHtml(sp.rationale)}</p>` : ""}
                           ${
                             sp.deps && sp.deps.length > 0
                               ? `<div class="dep-row">${sp.deps.map((d) => `<span class="dep-tag">${SVG_DEP_ARROW} ${escHtml(d)}</span>`).join("")}</div>`
                               : ""
                           }
                           ${
                             sp.ac && sp.ac.length > 0
                               ? `<ul class="item-list">${sp.ac.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>`
                               : ""
                           }
                         </article>
                       `
                     )
                     .join("")}
                 </div>`
              : ""
          }
        </div>
      </details>
    `;
  }

  private collectCheckpoints(
    suites: Record<string, string[]> | undefined,
    runs: TestrunRecord[]
  ): string[] {
    const set = new Set<string>(["CP0", "CP1", "CP2"]);
    if (suites) {
      for (const list of Object.values(suites)) {
        for (const cp of list) set.add(cp);
      }
    }
    for (const r of runs) {
      for (const cp of Object.keys(r.results ?? {})) set.add(cp);
    }
    return Array.from(set).sort();
  }

  private renderTestrunMatrix(runs: TestrunRecord[], checkpoints: string[]): string {
    const showQaTip = this.showBoardGuide || this.openTips.has("qa");
    const tipHtml = `
      <div class="panel-takeaway as-guide-callout" ${showQaTip ? "" : "hidden"}>
        <strong>What this shows:</strong> Server QA Gate checks whether required checkpoints passed before allowing <code>test → done</code>. <strong>CP0</strong> = Typecheck &amp; Unit Suite · <strong>CP1</strong> = Web Build · <strong>CP2</strong> = Full E2E. Click any run row to trace linked items.
      </div>
    `;
    if (runs.length === 0) {
      return `${tipHtml}<div class="empty-state">No testruns recorded yet.</div>`;
    }

    const recent = runs.slice(0, 8);
    const selectedRun = recent.find((r) => r.id === this.selectedRunId) ?? recent[0];
    const passedCount = runs.filter((r) => r.status === "passed").length;
    const failedCount = runs.filter((r) => r.status === "failed").length;

    return `
      ${tipHtml}
      <div class="qa-summary-row">
        <span class="cp-badge cp-passed">${passedCount} Passed</span>
        <span class="cp-badge cp-failed">${failedCount} Failed</span>
        <span class="tech-tag mono">Latest: ${escHtml(runs[0]?.id ?? "none")}</span>
      </div>
      <div class="table-scroll" role="region" tabindex="0" aria-labelledby="cpMatrixTitle">
        <table class="cp-table">
          <caption class="visually-hidden">Recent verification checkpoint runs</caption>
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Suite</th>
              <th scope="col">Status</th>
              ${checkpoints.map((cp) => `<th scope="col">${escHtml(cp)}</th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${recent
              .map((r) => {
                const isSelected = Boolean(selectedRun && selectedRun.id === r.id);
                return `
                  <tr data-run-id="${escHtml(r.id)}" data-run-selected="${isSelected ? "true" : "false"}">
                    <th scope="row">
                      <button
                        type="button"
                        class="cp-run-btn"
                        data-run-id="${escHtml(r.id)}"
                        aria-pressed="${isSelected ? "true" : "false"}"
                      >${escHtml(r.id)}</button>
                    </th>
                    <td class="mono">${escHtml(r.suite)}</td>
                    <td><span class="cp-badge cp-${escHtml(r.status)}">${escHtml(r.status.toUpperCase())}</span></td>
                    ${checkpoints
                      .map((cp) => {
                        const val = ownGet(r.results, cp);
                        if (!val) return `<td class="cp-empty">—</td>`;
                        const lower = val.toLowerCase();
                        const cls = lower.startsWith("pass")
                          ? "passed"
                          : lower.startsWith("fail")
                            ? "failed"
                            : "running";
                        return `<td><span class="cp-badge cp-${cls}">${escHtml(val.toUpperCase())}</span></td>`;
                      })
                      .join("")}
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
      ${
        selectedRun
          ? `<div class="testrun-detail-box" aria-live="polite">
              <div class="testrun-detail-head">
                <strong class="mono">${escHtml(selectedRun.id)} · build ${escHtml(selectedRun.build)}</strong>
                <span class="cp-badge cp-${escHtml(selectedRun.status)}">${escHtml(selectedRun.status.toUpperCase())}</span>
              </div>
              <span class="testrun-detail-meta">
                Suite: <code class="mono">${escHtml(selectedRun.suite)}</code>${selectedRun.actor ? ` · Actor: <code class="mono">@${escHtml(selectedRun.actor)}</code>` : ""}${selectedRun.started ? ` · Started: <code class="mono">${escHtml(selectedRun.started)}</code>` : ""}
              </span>
              ${
                (selectedRun.items ?? []).length > 0 || (selectedRun.bugs ?? []).length > 0
                  ? `<div class="testrun-linked-row">
                      <span class="muted">Linked:</span>
                      ${(selectedRun.items ?? [])
                        .map(
                          (id) =>
                            `<button type="button" class="dep-tag dep-link-btn" data-jump-item="${escHtml(id)}">${escHtml(id)} ${renderIcon("external", { size: 12 })}</button>`
                        )
                        .join("")}
                      ${(selectedRun.bugs ?? [])
                        .map(
                          (b) =>
                            `<button type="button" class="sev-badge sev-s1 dep-link-btn" data-jump-item="${escHtml(b)}">${escHtml(b)} ${renderIcon("external", { size: 12 })}</button>`
                        )
                        .join("")}
                    </div>`
                  : ""
              }
            </div>`
          : ""
      }
    `;
  }
}
