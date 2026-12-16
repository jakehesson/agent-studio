import { fetchBoard, fetchWorkspaceStatus, getBoardCriticalPath } from "../api.js";
import {
  mountWorkspaceOnboardingBanner,
  mountWorkspaceOnboardingCard,
} from "../components/WorkspaceOnboardingCard.js";
import type {
  BoardApiResponse,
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

const KANBAN_COLUMNS: Array<{ state: BoardState; label: string; dot: string }> = [
  { state: "backlog", label: "Backlog", dot: "var(--status-idle-dot)" },
  { state: "ready", label: "Ready", dot: "var(--status-idle-dot)" },
  { state: "design", label: "Design", dot: "var(--status-think-dot)" },
  { state: "dev", label: "In Dev", dot: "var(--board-dev-dot)" },
  { state: "test", label: "In QA / Test", dot: "var(--status-work-dot)" },
  { state: "blocked", label: "Blocked", dot: "var(--status-err-dot)" },
  { state: "done", label: "Done", dot: "var(--status-live-dot)" },
];

const SEVERITY_ORDER: Record<string, number> = { S1: 0, S2: 1, S3: 2, S4: 3 };
const DONE_COMPACT_LIMIT = 8;

const SVG_SHIELD_CLEAR =
  '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2l5.5 2.2v4.4c0 3.6-2.3 6.2-5.5 7-3.2-.8-5.5-3.4-5.5-7V5.4L10 3.2z"/><path d="M7.6 10.2l1.6 1.6 3.3-3.4"/></svg>';
const SVG_SHIELD_WARN =
  '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2l5.5 2.2v4.4c0 3.6-2.3 6.2-5.5 7-3.2-.8-5.5-3.4-5.5-7V5.4L10 3.2z"/><path d="M10 7.2v3.3M10 13.3h.01"/></svg>';
const SVG_CHEVRON_LEFT =
  '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 5.5L7.5 10l5 4.5"/></svg>';
const SVG_DEP_ARROW =
  '<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4v7.5a2 2 0 0 0 2 2h8"/><path d="M12 10.5l3 3-3 3"/></svg>';

type QuickFilter = "all" | "bugs" | "handoffs" | "qa_blocked" | "blocked";
type CoverSubTab = "board" | "bugs" | "qa";
type SideTab = "inspector" | "bugs" | "qa";
type LaneMode = "focus" | "scroll";
type ViewMode = "kanban" | "list";
type TriggerKind = "bug-row" | "k-card" | "issue-row-btn";

export interface AgileBoardCallbacks {
  onJumpToLiveStudio: (projectId: string) => void;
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
  private roleFilter = "all";
  private typeFilter = "all";
  private showDone = true;
  private showBacklog = false;
  private doneExpanded = false;
  private backlogCollapsed = false;
  private viewMode: ViewMode = "kanban";
  private focusedLane: BoardState = "ready";
  private laneMode: LaneMode = "focus";
  private coverSub: CoverSubTab = "board";
  private sideTab: SideTab = "inspector";
  private showBoardGuide = false;
  private openTips = new Set<string>();
  private selectedItemId: string | null = null;
  private selectedRunId: string | null = null;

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
  private onDocKeyDown: (e: KeyboardEvent) => void;
  private onRootFocusOut: () => void;

  constructor(root: HTMLElement, cb: AgileBoardCallbacks) {
    this.root = root;
    this.cb = cb;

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
      this.render(`.${this.lastTriggerKind}[data-item-id="${this.cssEscape(prev)}"]`);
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

  public dispose(): void {
    this.loadSeq += 1;
    this.cpmSeq += 1;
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
      this.selectedItemId = null;
      this.selectedRunId = null;
      this.doneExpanded = false;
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

  private scrollBehavior(): ScrollBehavior {
    try {
      return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    } catch {
      return "smooth";
    }
  }

  private findVisibleMatch(selector: string): HTMLElement | null {
    const matches = Array.from(this.root.querySelectorAll<HTMLElement>(selector));
    return matches.find((el) => el.offsetParent !== null) ?? matches[0] ?? null;
  }

  private findFocusableItemTrigger(
    itemId: string,
    preferredKind?: TriggerKind
  ): HTMLElement | null {
    const escId = this.cssEscape(itemId);
    const kindOrder: TriggerKind[] =
      preferredKind === "bug-row"
        ? ["bug-row", "k-card", "issue-row-btn"]
        : preferredKind === "issue-row-btn"
          ? ["issue-row-btn", "k-card", "bug-row"]
          : ["k-card", "issue-row-btn", "bug-row"];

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

  private revealItemForFocus(item: BoardItem): void {
    this.focusedLane = item.state;
    if (item.state === "done") {
      this.showDone = true;
      this.doneExpanded = true;
    }
    if (item.state === "backlog") {
      this.showBacklog = true;
      this.backlogCollapsed = false;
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
      true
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
        this.revealItemForFocus(nextItem);
        this.openSheetForItem(
          nextItem,
          scopedItems,
          allItems,
          qaBlockedSet,
          board,
          testruns,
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
        this.revealItemForFocus(nextItem);
        this.openSheetForItem(
          nextItem,
          scopedItems,
          allItems,
          qaBlockedSet,
          board,
          testruns,
          "[data-sheet-close]"
        );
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
    qaBlockedSet: Set<string>
  ): BoardItem[] {
    const q = this.searchQuery.trim().toLowerCase();
    return sprintItems.filter((it) => {
      if (!this.showDone && it.state === "done" && !q) return false;
      if (!this.showBacklog && it.state === "backlog" && !q) return false;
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
        const hay = `${it.id} ${it.title} ${it.role} ${it.type} ${ownerToken} ${(it.deps ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  private sumPoints(items: BoardItem[]): number {
    let total = 0;
    for (const it of items) {
      if (typeof it.points === "number" && Number.isFinite(it.points)) {
        total += it.points;
      }
    }
    return total;
  }

  private render(restoreFocusSelector?: string): void {
    this.pendingRender = false;
    this.boardResizer?.destroy();
    this.boardResizer = null;

    const prevScrollTop = this.root.querySelector<HTMLElement>(".board-view")?.scrollTop ?? 0;
    const prevKanbanLeft = this.root.querySelector<HTMLElement>(".kanban-scroll")?.scrollLeft ?? 0;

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

    const sprintMeta =
      effectiveSprint !== "all" ? board.sprints?.[effectiveSprint] : undefined;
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
      counts[it.state] = (counts[it.state] ?? 0) + 1;
    }

    const filtered = this.getFilteredItems(sprintItems, qaBlockedSet);
    const roles = Array.from(new Set(sprintItems.map((it) => it.role).filter(Boolean))).sort();

    const openBugs = (
      effectiveSprint === "all" || effectiveSprint === board.active_sprint
        ? this.data?.openBugs ?? sprintItems.filter((it) => it.type === "bug" && it.state !== "done")
        : sprintItems.filter((it) => it.type === "bug" && it.state !== "done")
    )
      .slice()
      .sort((a, b) => {
        const sa = SEVERITY_ORDER[a.severity ?? "S4"] ?? 9;
        const sb = SEVERITY_ORDER[b.severity ?? "S4"] ?? 9;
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

    const qTrim = this.searchQuery.trim();
    const visibleCols = KANBAN_COLUMNS.filter((col) => {
      if (col.state === "backlog" && !this.showBacklog && !qTrim) return false;
      if (col.state === "done" && !this.showDone && !qTrim) return false;
      if (
        col.state === "blocked" &&
        blockedCount === 0 &&
        this.quickFilter !== "blocked"
      ) {
        return false;
      }
      return true;
    });
    if (!visibleCols.some((c) => c.state === this.focusedLane)) {
      this.focusedLane = visibleCols.find((c) => c.state === "ready")?.state ?? visibleCols[0]?.state ?? "ready";
    }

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

    const testruns = (board.testruns ?? []).slice().reverse();
    const checkpoints = this.collectCheckpoints(board.suites, testruns);
    const latestBuild = testruns[0]?.build;
    const projectId = this.data?.project || board.project || this.currentProject;

    const selectedItem =
      sprintItems.find((i) => i.id === this.selectedItemId) ??
      items.find((i) => i.id === this.selectedItemId) ??
      null;

    const hasActiveFilter = Boolean(
      this.searchQuery.trim() ||
        this.quickFilter !== "all" ||
        this.roleFilter !== "all" ||
        this.typeFilter !== "all" ||
        !this.showDone ||
        this.showBacklog
    );

    const kpiHandoffCount =
      pendingHandoffCount > 0 ? pendingHandoffCount : handoffItems.length;

    const sprintOptionLabel = (id: string): string => {
      if (id === board.active_sprint) return `Sprint ${id} (Active)`;
      const status = board.sprints?.[id]?.status;
      return status ? `Sprint ${id} (${status})` : `Sprint ${id}`;
    };

    const cpmNodeById = new Map<string, BoardCriticalPathNode>();
    if (this.showCriticalPath && this.criticalPathReport) {
      for (const node of this.criticalPathReport.items) {
        cpmNodeById.set(node.id, node);
      }
    }

    const qaGateLabel =
      qaBlockedCount > 0
        ? `${qaBlockedCount} Blocked in Test`
        : qaRequired
          ? "Clear"
          : "Optional";

    this.root.innerHTML = `
      <div class="board-view" data-cover-sub="${escHtml(this.coverSub)}">
        ${
          this.workspaceStatus && !this.workspaceStatus.configured
            ? `<div data-board-banner-slot></div>`
            : ""
        }
        <section class="board-header card" aria-label="Sprint overview and controls">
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
                <span>${escHtml(
                  sprintMeta?.goal ||
                    (effectiveSprint === "all"
                      ? "Combined milestone backlog across all sprints"
                      : "Multi-agent Kanban workflow with server-enforced QA gates")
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

          <div
            class="board-coach-panel as-guide-callout"
            role="region"
            aria-label="How to use the Agile Board"
            ${this.showBoardGuide ? "" : "hidden"}
          >
            <div class="board-coach-grid">
              <div class="board-coach-cell">
                <strong>1. Spot bottlenecks early</strong>
                Use <em>QA Gate</em> &amp; <em>Open Bugs</em> KPIs to filter items held in Test or S1/S2 blockers before starting new stories.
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
                data-jump-lane="dev"
                aria-pressed="${this.focusedLane === "dev" || this.focusedLane === "design" ? "true" : "false"}"
              >
                <span class="kpi-lbl">In Progress</span>
                <span class="kpi-val-row">
                  <b class="kpi-dev">${inProgItems.length}</b>
                  <span class="kpi-pts">${this.sumPoints(inProgItems)} pts</span>
                </span>
              </button>
              <button
                type="button"
                class="kpi-card"
                data-jump-lane="test"
                aria-pressed="${this.focusedLane === "test" ? "true" : "false"}"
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
                data-jump-lane="done"
                aria-pressed="${this.focusedLane === "done" ? "true" : "false"}"
              >
                <span class="kpi-lbl">Done</span>
                <span class="kpi-val-row">
                  <b class="kpi-ok">${doneTotal}</b>
                  <span class="kpi-pts">${donePts} pts</span>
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

          <div class="board-toolbar" role="search" aria-label="Filter board items">
            <div class="board-search-wrap">
              <label class="visually-hidden" for="boardSearchInput">Search items by ID, title, owner, or dependency</label>
              <span class="board-search-ico" aria-hidden="true">${renderIcon("search", { size: 14 })}</span>
              <input
                id="boardSearchInput"
                type="search"
                class="board-search-input"
                value="${escHtml(this.searchQuery)}"
                placeholder="Search ID, title, @owner, dep…"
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
                aria-pressed="${this.showBacklog ? "true" : "false"}"
              >Backlog (${backlogTotal})</button>
              <button
                type="button"
                class="board-filter-chip"
                id="toggleDoneBtn"
                aria-pressed="${this.showDone ? "true" : "false"}"
              >Done (${doneTotal})</button>
            </div>

            <div class="board-selects-wrap">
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
        </section>

        ${this.showCriticalPath ? this.renderCriticalPathStrip() : ""}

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
          <div class="board-main-col" data-lane-mode="${escHtml(this.laneMode)}">
            <div class="board-lane-bar">
              <div class="kanban-stage-jumps" role="group" aria-label="Select or jump to Kanban column">
                ${visibleCols
                  .map((col) => {
                    const cnt = filtered.filter((it) => it.state === col.state).length;
                    return `
                      <button
                        type="button"
                        class="stage-jump-btn"
                        data-jump-col="${col.state}"
                        aria-pressed="${this.focusedLane === col.state ? "true" : "false"}"
                      >
                        <i class="dot-swatch" style="background:${col.dot}" aria-hidden="true"></i>
                        <span>${escHtml(col.label)}</span>
                        <span class="mono">(${cnt})</span>
                      </button>
                    `;
                  })
                  .join("")}
              </div>
              <div class="lane-controls-right">
                <div class="seg-switch lane-mode-toggle" role="group" aria-label="Fold lane layout">
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-lane-mode="focus"
                    aria-pressed="${this.laneMode === "focus" ? "true" : "false"}"
                  >Focus Lane</button>
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-lane-mode="scroll"
                    aria-pressed="${this.laneMode === "scroll" ? "true" : "false"}"
                  >All Cols</button>
                </div>
                <div class="seg-switch" role="group" aria-label="Board view layout">
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-view-mode="kanban"
                    aria-pressed="${this.viewMode === "kanban" ? "true" : "false"}"
                  >${renderIcon("board", { size: 13 })}<span>Kanban</span></button>
                  <button
                    type="button"
                    class="seg-switch-btn"
                    data-view-mode="list"
                    aria-pressed="${this.viewMode === "list" ? "true" : "false"}"
                  >${renderIcon("feed", { size: 13 })}<span>List</span></button>
                </div>
              </div>
            </div>

            ${
              this.viewMode === "list"
                ? this.renderListView(filtered, qaBlockedSet, hasActiveFilter, cpmNodeById)
                : `<div
                    class="kanban-scroll"
                    role="region"
                    tabindex="0"
                    aria-label="${visibleCols.length}-column sprint Kanban board"
                  >
                    <div class="kanban-grid" style="--kanban-cols:${visibleCols.length}">
                      ${visibleCols
                        .map((col) => {
                          const colItems = filtered.filter((it) => it.state === col.state);
                          const colPts = this.sumPoints(colItems);
                          const capDone =
                            col.state === "done" &&
                            !this.doneExpanded &&
                            !qTrim &&
                            colItems.length > DONE_COMPACT_LIMIT;
                          const visibleItems = capDone
                            ? colItems.slice(0, DONE_COMPACT_LIMIT)
                            : colItems;
                          const hiddenCount = colItems.length - visibleItems.length;
                          const isBacklogCollapsed =
                            col.state === "backlog" && this.backlogCollapsed;
                          return `
                            <section
                              class="kanban-col ${col.state === "blocked" ? "is-blocked-col" : ""} ${this.focusedLane === col.state ? "is-focused-col" : ""}"
                              data-kanban-col="${col.state}"
                              aria-label="${escHtml(col.label)} column"
                            >
                              <header class="kanban-col-head">
                                <h3 class="kanban-col-title">
                                  <i class="dot-swatch" style="background:${col.dot}" aria-hidden="true"></i>
                                  ${escHtml(col.label)}
                                </h3>
                                <div class="kanban-col-badges">
                                  ${colPts > 0 ? `<span class="kanban-col-pts">${colPts} pts</span>` : ""}
                                  <span class="kanban-col-cnt">${colItems.length}</span>
                                  ${
                                    col.state === "backlog"
                                      ? `<button
                                          type="button"
                                          class="btn-secondary btn-sm backlog-collapse-btn"
                                          id="collapseBacklogBtn"
                                          aria-expanded="${!isBacklogCollapsed ? "true" : "false"}"
                                          aria-label="${isBacklogCollapsed ? "Expand Backlog column" : "Collapse Backlog column"}"
                                          title="Collapse or expand Backlog"
                                        >${renderIcon("chevron", { size: 13 })}</button>`
                                      : ""
                                  }
                                </div>
                              </header>
                              ${
                                isBacklogCollapsed
                                  ? `<div class="kanban-empty"><span>Backlog collapsed (${colItems.length} items)</span></div>`
                                  : `<div class="kanban-col-body">
                                      ${
                                        colItems.length === 0
                                          ? `<div class="kanban-empty">
                                              <span>${hasActiveFilter ? "No matching items" : "No items"}</span>
                                              ${hasActiveFilter ? `<button type="button" class="btn-secondary btn-sm" data-inline-reset>Reset filters</button>` : ""}
                                             </div>`
                                          : `${visibleItems
                                              .map((it) =>
                                                this.renderKanbanCard(
                                                  it,
                                                  it.id === this.selectedItemId,
                                                  qaBlockedSet,
                                                  cpmNodeById.get(it.id)
                                                )
                                              )
                                              .join("")}
                                             ${
                                               hiddenCount > 0
                                                 ? `<button type="button" class="done-expand-btn" id="expandDoneBtn">Show ${hiddenCount} earlier done items</button>`
                                                 : ""
                                             }`
                                      }
                                    </div>`
                              }
                            </section>
                          `;
                        })
                        .join("")}
                    </div>
                  </div>`
            }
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
                      false
                    )
                  : `<section class="card board-panel">
                      <div class="card-head"><h2 class="card-title">Item Inspector</h2></div>
                      <div class="board-panel-body board-inspector-empty">Select any Kanban card, list row, or bug to inspect acceptance criteria, dependencies, QA gate checkpoints, and context handoff brief.</div>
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

    this.bindBoardEvents(projectId, sprintItems, items, qaBlockedSet, board, testruns);

    const boardViewEl = this.root.querySelector<HTMLElement>(".board-view");
    if (boardViewEl && prevScrollTop > 0) boardViewEl.scrollTop = prevScrollTop;
    const kanbanScrollEl = this.root.querySelector<HTMLElement>(".kanban-scroll");
    if (kanbanScrollEl && prevKanbanLeft > 0) kanbanScrollEl.scrollLeft = prevKanbanLeft;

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

  private bindBoardEvents(
    projectId: string,
    sprintItems: BoardItem[],
    allItems: BoardItem[],
    qaBlockedSet: Set<string>,
    board: BoardData,
    testruns: TestrunRecord[]
  ): void {
    this.root.querySelector("#toggleBoardGuideBtn")?.addEventListener("click", () => {
      this.showBoardGuide = !this.showBoardGuide;
      this.render("#toggleBoardGuideBtn");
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

    this.root
      .querySelector<HTMLSelectElement>("#boardSprintSelect")
      ?.addEventListener("change", (e) => {
        const sel = e.currentTarget as HTMLSelectElement;
        this.sprintFilter = sel.value;
        this.doneExpanded = false;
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

    this.root.querySelector("#toggleDoneBtn")?.addEventListener("click", () => {
      this.showDone = !this.showDone;
      this.render("#toggleDoneBtn");
    });

    this.root.querySelector("#toggleBacklogBtn")?.addEventListener("click", () => {
      this.showBacklog = !this.showBacklog;
      if (this.showBacklog) this.focusedLane = "backlog";
      this.render("#toggleBacklogBtn");
    });

    this.root.querySelector("#collapseBacklogBtn")?.addEventListener("click", () => {
      this.backlogCollapsed = !this.backlogCollapsed;
      this.render("#collapseBacklogBtn");
    });

    this.root.querySelector("#expandDoneBtn")?.addEventListener("click", () => {
      this.doneExpanded = true;
      this.render();
    });

    const resetFilters = () => {
      this.searchQuery = "";
      this.quickFilter = "all";
      this.roleFilter = "all";
      this.typeFilter = "all";
      this.showDone = true;
      this.showBacklog = false;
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

    this.root.querySelectorAll<HTMLButtonElement>("button[data-jump-lane]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lane = btn.dataset.jumpLane as BoardState | undefined;
        if (!lane) return;
        this.focusedLane = lane;
        if (lane === "done") this.showDone = true;
        if (lane === "backlog") this.showBacklog = true;
        this.render(`button[data-jump-lane="${lane}"]`);
        this.root
          .querySelector<HTMLElement>(`[data-kanban-col="${lane}"]`)
          ?.scrollIntoView({ behavior: this.scrollBehavior(), block: "nearest", inline: "start" });
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-jump-col]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const st = btn.dataset.jumpCol as BoardState | undefined;
        if (!st) return;
        this.focusedLane = st;
        this.render(`button[data-jump-col="${st}"]`);
        this.root
          .querySelector<HTMLElement>(`[data-kanban-col="${st}"]`)
          ?.scrollIntoView({ behavior: this.scrollBehavior(), block: "nearest", inline: "start" });
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-lane-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.laneMode as LaneMode | undefined;
        if (!mode) return;
        this.laneMode = mode;
        this.render(`button[data-lane-mode="${mode}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("button[data-view-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.viewMode as ViewMode | undefined;
        if (!mode) return;
        this.viewMode = mode;
        this.render(`button[data-view-mode="${mode}"]`);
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
              testruns
            );
          }
          return;
        }
        this.selectedItemId = this.selectedItemId === id ? null : id;
        if (this.isFoldOpenViewport() && this.selectedItemId) {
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
          this.revealItemForFocus(target);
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
        this.revealItemForFocus(target);
        this.lastTriggerKind = this.viewMode === "list" ? "issue-row-btn" : "k-card";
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
            testruns
          );
          return;
        }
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

  private renderKanbanCard(
    item: BoardItem,
    selected: boolean,
    qaBlockedSet: Set<string>,
    cpmNode?: BoardCriticalPathNode
  ): string {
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

    return `
      <button
        type="button"
        class="k-card ${selected ? "selected" : ""} type-${escHtml(item.type)} ${hStatus === "pending_handoff" || hStatus === "pending_split" ? "has-handoff" : ""} ${this.showCriticalPath && cpmNode?.isCritical ? "is-cpm-critical" : ""}"
        data-item-id="${escHtml(item.id)}"
        aria-pressed="${selected ? "true" : "false"}"
      >
        <div class="k-card-top">
          <span class="k-id">${escHtml(item.id)}</span>
          <span class="k-type-tag">${escHtml(item.type)}</span>
          ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
          ${handoffBadgeHtml}
          ${qaBlocked ? `<span class="qa-chip blocked">QA: Blocked</span>` : ""}
          ${qaClear ? `<span class="qa-chip clear">QA: Ready</span>` : ""}
          ${cpmBadgesHtml}
          ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="k-pts">${item.points} pts</span>` : ""}
        </div>
        <div class="k-title">${escHtml(item.title)}</div>
        <div class="k-meta">
          <span class="k-role">${escHtml(item.role)}</span>
          ${item.owner ? `<span class="k-owner">@${escHtml(item.owner)}</span>` : ""}
          ${acCount > 0 ? `<span class="k-ac-chip">${acCount} AC</span>` : ""}
          ${item.split_from ? `<span class="dep-tag split-origin-tag">${SVG_DEP_ARROW} split ${escHtml(item.split_from)}</span>` : ""}
          ${deps.map((d) => `<span class="dep-tag">${SVG_DEP_ARROW} ${escHtml(d)}</span>`).join("")}
        </div>
      </button>
    `;
  }

  private renderListView(
    filtered: BoardItem[],
    qaBlockedSet: Set<string>,
    hasActiveFilter: boolean,
    cpmNodeById?: Map<string, BoardCriticalPathNode>
  ): string {
    if (filtered.length === 0) {
      return `
        <div class="card kanban-empty">
          <span>${hasActiveFilter ? "No board items match your active filters." : "No board items in this sprint."}</span>
          ${hasActiveFilter ? `<button type="button" class="btn-secondary btn-sm" data-inline-reset>Reset filters</button>` : ""}
        </div>
      `;
    }

    return `
      <div class="issue-list-card">
        <div class="table-scroll" role="region" tabindex="0" aria-label="Filtered issues list">
          <table class="issue-list-table">
            <caption class="visually-hidden">Sprint board items</caption>
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">Title</th>
                <th scope="col">Stage</th>
                <th scope="col">Flags</th>
                <th scope="col">Owner</th>
                <th scope="col">Pts</th>
              </tr>
            </thead>
            <tbody>
              ${filtered
                .map((it) => {
                  const selected = it.id === this.selectedItemId;
                  const qaBlocked = it.state === "test" && qaBlockedSet.has(it.id);
                  const qaClear = it.state === "test" && !qaBlocked;
                  const hStatus = it.handoff?.status;
                  return `
                    <tr data-selected="${selected ? "true" : "false"}">
                      <th scope="row">
                        <button
                          type="button"
                          class="issue-row-btn mono"
                          data-item-id="${escHtml(it.id)}"
                          aria-pressed="${selected ? "true" : "false"}"
                        >
                          <span class="k-id">${escHtml(it.id)}</span>
                          <span class="k-type-tag">${escHtml(it.type)}</span>
                        </button>
                      </th>
                      <td>
                        <button type="button" class="issue-row-btn" data-item-id="${escHtml(it.id)}">
                          <span>${escHtml(it.title)}</span>
                        </button>
                      </td>
                      <td><span class="state-tag state-${escHtml(it.state)}">${escHtml(it.state)}</span></td>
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
      </div>
    `;
  }

  private renderItemDetail(
    item: BoardItem,
    scopedItems: BoardItem[],
    allItems: BoardItem[],
    qaBlockedSet: Set<string>,
    board: BoardData,
    testruns: TestrunRecord[],
    inSheet: boolean
  ): string {
    const ac = item.ac ?? [];
    const deps = item.deps ?? [];
    const notes = item.notes ?? [];
    const splitFrom = item.split_from?.trim();
    const hasParentItem = Boolean(splitFrom && allItems.some((i) => i.id === splitFrom));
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
        : board.suites?.[suiteName] ?? ["CP0", "CP1", "CP2"];
    const linkedRun =
      testruns.find((r) => (r.items ?? []).includes(item.id)) ??
      testruns.find((r) => r.suite === suiteName) ??
      testruns[0];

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
            <span class="state-tag state-${escHtml(item.state)}">${escHtml(item.state)}</span>
            ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="tech-tag mono">${item.points} pts</span>` : ""}
            ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
            ${
              item.state === "test"
                ? `<span class="qa-chip ${qaBlocked ? "blocked" : "clear"}">${qaBlocked ? "QA Gate: Blocked" : "QA Gate: Ready"}</span>`
                : ""
            }
          </div>
          <div class="item-detail-title">${escHtml(item.title)}</div>
          <div class="item-detail-meta">
            <span>Role: <b>${escHtml(item.role)}</b></span>
            <span>Owner: <b>${escHtml(item.owner ? `@${item.owner}` : "Unassigned")}</b></span>
            <span>Sprint: <b class="mono">${escHtml(item.sprint || "—")}</b></span>
            <span>Suite: <b class="mono">${escHtml(suiteName)}</b></span>
          </div>
          ${
            splitFrom || deps.length > 0
              ? `<div class="dep-row">
                  ${
                    splitFrom
                      ? hasParentItem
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
                const val = linkedRun?.results?.[cp] ?? "pending";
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
                        const val = r.results?.[cp];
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
