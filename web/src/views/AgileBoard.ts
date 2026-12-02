import { fetchBoard, fetchWorkspaceStatus } from "../api.js";
import {
  mountWorkspaceOnboardingBanner,
  mountWorkspaceOnboardingCard,
} from "../components/WorkspaceOnboardingCard.js";
import type {
  BoardApiResponse,
  BoardItem,
  BoardState,
  EmbedScope,
  RegisteredProject,
  TestrunRecord,
  WorkspaceSetupStatus,
} from "../types.js";
import { escHtml, fmtContextWindow, fmtTokens, trunc } from "../utils.js";
import { attachPanelResizer, type PanelResizerHandle } from "../utils/panelResizer.js";

const KANBAN_COLUMNS: Array<{ state: BoardState; label: string; accent: string }> = [
  { state: "ready", label: "Ready", accent: "#64748b" },
  { state: "design", label: "Design", accent: "#a855f7" },
  { state: "dev", label: "In Dev", accent: "#38bdf8" },
  { state: "test", label: "In QA / Test", accent: "#f59e0b" },
  { state: "blocked", label: "Blocked", accent: "#f43f5e" },
  { state: "done", label: "Done", accent: "#10b981" },
];

const SEVERITY_ORDER: Record<string, number> = { S1: 0, S2: 1, S3: 2, S4: 3 };
const DONE_COMPACT_LIMIT = 8;

type QuickFilter = "all" | "bugs" | "handoffs" | "qa_blocked" | "blocked";
type CoverSubTab = "board" | "bugs" | "qa";
type SideTab = "inspector" | "bugs" | "qa";
type LaneMode = "focus" | "scroll";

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
  private showDone = true;
  private doneExpanded = false;
  private focusedLane: BoardState = "ready";
  private laneMode: LaneMode = "focus";
  private coverSub: CoverSubTab = "board";
  private sideTab: SideTab = "inspector";
  private selectedItemId: string | null = null;

  private data: BoardApiResponse | null = null;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private loading = false;
  private errorMsg: string | null = null;
  private boardResizer: PanelResizerHandle | null = null;

  private sheetDialog: HTMLDialogElement | null = null;
  private lastTriggerItemId: string | null = null;
  private lastTriggerKind: "bug-row" | "k-card" = "k-card";
  private onDocKeyDown: (e: KeyboardEvent) => void;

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

    this.render();
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = { ...scope };
    this.render();
  }

  public dispose(): void {
    this.boardResizer?.destroy();
    this.boardResizer = null;
    document.removeEventListener("keydown", this.onDocKeyDown);
    this.sheetDialog?.remove();
    this.sheetDialog = null;
  }

  public async load(projectId: string, workspace?: string): Promise<void> {
    const nextWorkspace = workspace !== undefined ? workspace : this.currentWorkspace;
    const scopeChanged =
      projectId !== this.currentProject || nextWorkspace !== this.currentWorkspace;
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    if (scopeChanged) {
      this.sprintFilter = null;
      this.selectedItemId = null;
      this.doneExpanded = false;
    }

    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    this.loading = true;
    this.errorMsg = null;
    this.render();
    try {
      const res = await fetchBoard({
        project: projectId,
        workspace: effectiveWorkspace,
        showDone: true,
      });
      this.data = res;
      if (res.workspaceStatus) {
        this.workspaceStatus = res.workspaceStatus;
      } else if (!res.board) {
        try {
          this.workspaceStatus = await fetchWorkspaceStatus({
            project: projectId,
            workspace: effectiveWorkspace,
          });
        } catch {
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
      this.errorMsg = err instanceof Error ? err.message : String(err);
      try {
        this.workspaceStatus = await fetchWorkspaceStatus({
          project: projectId,
          workspace: effectiveWorkspace,
        });
      } catch {
        this.workspaceStatus = null;
      }
    } finally {
      this.loading = false;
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
    preferredKind?: "bug-row" | "k-card"
  ): HTMLElement | null {
    const escId = this.cssEscape(itemId);
    const primary =
      preferredKind === "bug-row"
        ? `.bug-row[data-item-id="${escId}"]`
        : `.k-card[data-item-id="${escId}"]`;
    const secondary =
      preferredKind === "bug-row"
        ? `.k-card[data-item-id="${escId}"]`
        : `.bug-row[data-item-id="${escId}"]`;

    for (const sel of [primary, secondary]) {
      const visible = Array.from(this.root.querySelectorAll<HTMLElement>(sel)).find(
        (el) => el.offsetParent !== null
      );
      if (visible) return visible;
    }
    return this.root.querySelector<HTMLElement>(primary) ?? this.root.querySelector<HTMLElement>(secondary);
  }

  private revealItemForFocus(item: BoardItem): void {
    this.focusedLane = item.state;
    if (item.state === "done") {
      this.showDone = true;
      this.doneExpanded = true;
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
        <button type="button" class="btn-secondary btn-sm" data-sheet-close aria-label="Close item inspector">✕ Close</button>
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
    restoreFocusSelector?: string
  ): void {
    const dlg = this.ensureSheetDialog();
    const heading = dlg.querySelector<HTMLElement>("#sheetItemHeading");
    const body = dlg.querySelector<HTMLElement>("[data-sheet-body]");
    if (!body) return;
    if (heading) {
      heading.textContent = `${item.id} · ${item.type.toUpperCase()}`;
    }
    body.innerHTML = this.renderItemDetail(item, scopedItems, allItems, qaBlockedSet, true);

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
          "[data-sheet-close]"
        );
        this.render();
      });
    });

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

  private getAvailableSprints(
    board: NonNullable<BoardApiResponse["board"]>,
    items: BoardItem[]
  ): string[] {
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
    board: NonNullable<BoardApiResponse["board"]>,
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
      if (this.roleFilter !== "all" && it.role !== this.roleFilter) return false;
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
        const hay = `${it.id} ${it.title} ${it.role} ${it.owner ?? ""} ${(it.deps ?? []).join(" ")}`.toLowerCase();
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
    this.boardResizer?.destroy();
    this.boardResizer = null;

    const prevScrollTop = this.root.querySelector<HTMLElement>(".board-view")?.scrollTop ?? 0;
    const prevKanbanLeft = this.root.querySelector<HTMLElement>(".kanban-scroll")?.scrollLeft ?? 0;

    // Capture search selection or fallback active element if re-rendering mid-interaction (e.g. async load)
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
            <h2>Agile Board Unavailable</h2>
            <p>${escHtml(this.errorMsg)}</p>
            <p class="muted">Run <code>npx agent-studio init</code> in your repository to initialize <code>pipeline/board.json</code>, or select another project.</p>
            <button type="button" class="btn-primary" data-board-retry>Retry</button>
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
            <h2>No Agile Board Initialized</h2>
            <p class="muted">No <code>pipeline/board.json</code> was found for this project yet. Initialize one with <code>npx agent-studio init</code> to track sprints, bugs, and QA checkpoints.</p>
            <button type="button" class="btn-primary" data-board-retry>Refresh</button>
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

    const visibleCols = KANBAN_COLUMNS.filter(
      (col) =>
        col.state !== "blocked" ||
        blockedCount > 0 ||
        this.quickFilter === "blocked"
    );
    if (!visibleCols.some((c) => c.state === this.focusedLane)) {
      this.focusedLane = visibleCols[0]?.state ?? "ready";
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
    const projectId = this.data?.project || board.project || this.currentProject;

    const selectedItem =
      sprintItems.find((i) => i.id === this.selectedItemId) ??
      items.find((i) => i.id === this.selectedItemId) ??
      null;

    const hasActiveFilter = Boolean(
      this.searchQuery.trim() ||
        this.quickFilter !== "all" ||
        this.roleFilter !== "all" ||
        !this.showDone
    );

    const kpiHandoffCount =
      pendingHandoffCount > 0 ? pendingHandoffCount : handoffItems.length;

    const sprintOptionLabel = (id: string): string => {
      if (id === board.active_sprint) return `Sprint ${id} (Active)`;
      const status = board.sprints?.[id]?.status;
      return status ? `Sprint ${id} (${status})` : `Sprint ${id}`;
    };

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
                  class="qa-gate-pill ${qaBlockedCount > 0 ? "has-blocked" : ""}"
                  data-quick-filter="qa_blocked"
                  aria-pressed="${this.quickFilter === "qa_blocked" ? "true" : "false"}"
                >
                  🛡 QA Gate: ${
                    qaBlockedCount > 0
                      ? `${qaBlockedCount} blocked in Test`
                      : qaRequired
                        ? "Clear"
                        : "Optional"
                  }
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
                class="btn-secondary"
                data-board-refresh
                ${this.loading ? "disabled" : ""}
              >${this.loading ? "Refreshing…" : "↻ Refresh"}</button>
              <button type="button" class="btn-primary" data-jump-studio>● Live Studio</button>
            </div>
          </div>

          <div class="sprint-progress-wrap">
            <div class="sprint-progress-meta">
              <span>Sprint Velocity: <strong>${
                rawTotalPts > 0
                  ? `${donePts} / ${rawTotalPts} pts (${donePct}%)`
                  : `${doneTotal} / ${sprintItems.length} items (${donePct}%)`
              }</strong></span>
              <span class="mono">${doneTotal} done · ${sprintItems.length - doneTotal} active</span>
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
              <span class="sp-seg sp-seg-ready" style="width:${(ptsByState("ready") / totalPtsDenom) * 100}%"></span>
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
                  <b>${inProgItems.length}</b>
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
                  <span class="kpi-pts">${escHtml(
                    openBugs
                      .slice(0, 3)
                      .map((b) => b.severity || "BUG")
                      .join(", ") || "0"
                  )}</span>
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
                      <span class="kpi-lbl">Pending Handoff</span>
                      <span class="kpi-val-row">
                        <b class="kpi-warn">${kpiHandoffCount}</b>
                        <span class="kpi-pts">${pendingHandoffCount > 0 ? "ready" : "briefs"}</span>
                      </span>
                    </button>`
                  : ""
              }
            </div>
          </div>

          <div class="board-toolbar" role="search" aria-label="Filter board items">
            <div class="board-search-wrap">
              <label class="visually-hidden" for="boardSearchInput">Search items by ID, title, owner, or dependency</label>
              <span class="board-search-ico" aria-hidden="true">⌕</span>
              <input
                id="boardSearchInput"
                type="search"
                class="board-search-input"
                value="${escHtml(this.searchQuery)}"
                placeholder="Search ID, title, @owner, dep…"
              />
              ${
                this.searchQuery
                  ? `<button type="button" class="board-search-clear" id="boardSearchClear" aria-label="Clear search">✕</button>`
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
                id="toggleDoneBtn"
                aria-pressed="${this.showDone ? "true" : "false"}"
              >${this.showDone ? `Done: Shown (${doneTotal})` : `Done: Hidden (${doneTotal})`}</button>
            </div>

            <label class="visually-hidden" for="boardRoleSelect">Filter by role</label>
            <select id="boardRoleSelect" class="board-role-select">
              <option value="all" ${this.roleFilter === "all" ? "selected" : ""}>All Roles</option>
              ${roles
                .map(
                  (r) =>
                    `<option value="${escHtml(r)}" ${this.roleFilter === r ? "selected" : ""}>Role: ${escHtml(r)}</option>`
                )
                .join("")}
            </select>

            <div class="board-toolbar-meta" aria-live="polite">
              <span>${filtered.length} / ${sprintItems.length}</span>
              ${
                hasActiveFilter
                  ? `<button type="button" class="btn-secondary btn-sm" id="clearFiltersBtn">Reset</button>`
                  : ""
              }
            </div>
          </div>
        </section>

        <div class="cover-board-subtabs" role="tablist" aria-label="Board sub-views">
          <button
            type="button"
            role="tab"
            class="cover-subtab-btn"
            data-cover-sub="board"
            aria-selected="${this.coverSub === "board" ? "true" : "false"}"
          >Board (${filtered.length})</button>
          <button
            type="button"
            role="tab"
            class="cover-subtab-btn"
            data-cover-sub="bugs"
            aria-selected="${this.coverSub === "bugs" ? "true" : "false"}"
          >Bugs (${openBugs.length})</button>
          <button
            type="button"
            role="tab"
            class="cover-subtab-btn"
            data-cover-sub="qa"
            aria-selected="${this.coverSub === "qa" ? "true" : "false"}"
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
                        <i class="sw" style="background:${col.accent}" aria-hidden="true"></i>
                        <span>${escHtml(col.label)}</span>
                        <span class="mono">(${cnt})</span>
                      </button>
                    `;
                  })
                  .join("")}
              </div>
              <div class="lane-mode-toggle" role="group" aria-label="Left pane column layout">
                <button
                  type="button"
                  class="lane-mode-btn"
                  data-lane-mode="focus"
                  aria-pressed="${this.laneMode === "focus" ? "true" : "false"}"
                >Focus Lane</button>
                <button
                  type="button"
                  class="lane-mode-btn"
                  data-lane-mode="scroll"
                  aria-pressed="${this.laneMode === "scroll" ? "true" : "false"}"
                >All Cols</button>
              </div>
            </div>

            <div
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
                      !this.searchQuery.trim() &&
                      colItems.length > DONE_COMPACT_LIMIT;
                    const visibleItems = capDone
                      ? colItems.slice(0, DONE_COMPACT_LIMIT)
                      : colItems;
                    const hiddenCount = colItems.length - visibleItems.length;
                    return `
                      <section
                        class="kanban-col ${col.state === "blocked" ? "is-blocked-col" : ""} ${this.focusedLane === col.state ? "is-focused-col" : ""}"
                        data-kanban-col="${col.state}"
                        aria-label="${escHtml(col.label)} column"
                      >
                        <header class="kanban-col-head">
                          <h3 class="kanban-col-title">
                            <i class="sw" style="background:${col.accent}" aria-hidden="true"></i>
                            ${escHtml(col.label)}
                          </h3>
                          <div class="kanban-col-badges">
                            ${colPts > 0 ? `<span class="kanban-col-pts">${colPts}p</span>` : ""}
                            <span class="kanban-col-cnt">${colItems.length}</span>
                          </div>
                        </header>
                        <div class="kanban-col-body">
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
                                      qaBlockedSet
                                    )
                                  )
                                  .join("")}
                                 ${
                                   hiddenCount > 0
                                     ? `<button type="button" class="done-expand-btn" id="expandDoneBtn">Show ${hiddenCount} earlier done items</button>`
                                     : ""
                                 }`
                          }
                        </div>
                      </section>
                    `;
                  })
                  .join("")}
              </div>
            </div>
          </div>

          <div class="panel-resizer" data-resizer="board-split"><span class="panel-resizer-pill" aria-hidden="true"></span></div>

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
              >Inspector</button>
              <button
                type="button"
                role="tab"
                class="side-sub-btn"
                data-side-tab="bugs"
                aria-selected="${this.sideTab === "bugs" ? "true" : "false"}"
              >Bugs (${openBugs.length})</button>
              <button
                type="button"
                role="tab"
                class="side-sub-btn"
                data-side-tab="qa"
                aria-selected="${this.sideTab === "qa" ? "true" : "false"}"
              >QA (${testruns.length})</button>
            </div>

            <div class="side-pane-section" data-side-panel="inspector">
              ${
                selectedItem
                  ? this.renderItemDetail(selectedItem, sprintItems, items, qaBlockedSet, false)
                  : `<section class="card board-panel">
                      <div class="card-head"><h2 class="card-title">Item Inspector</h2></div>
                      <div class="board-panel-body muted">Click any Kanban card or bug to view acceptance criteria, dependencies, QA gate status, and handoff brief.</div>
                     </section>`
              }
            </div>

            <section class="card board-panel side-pane-section" data-side-panel="bugs">
              <div class="card-head">
                <h2 class="card-title">Open Bugs (${openBugs.length})</h2>
                <span class="muted">Sorted by severity</span>
              </div>
              <div class="board-panel-body">
                ${
                  openBugs.length === 0
                    ? `<div class="issue-row ok">✓ Zero open bugs on board</div>`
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
                              <span class="pill tool">${escHtml(b.state)}</span>
                            </button>
                          `
                        )
                        .join("")
                }
              </div>
            </section>

            <section class="card board-panel side-pane-section" data-side-panel="qa">
              <div class="card-head">
                <h2 class="card-title">Testrun Checkpoint Matrix</h2>
                <span class="muted">${testruns.length} runs</span>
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

    this.bindBoardEvents(projectId, sprintItems, items, qaBlockedSet);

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
    qaBlockedSet: Set<string>
  ): void {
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
        this.render("#boardSprintSelect");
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

    this.root.querySelector("#expandDoneBtn")?.addEventListener("click", () => {
      this.doneExpanded = true;
      this.render();
    });

    const resetFilters = () => {
      this.searchQuery = "";
      this.quickFilter = "all";
      this.roleFilter = "all";
      this.showDone = true;
      this.render("#boardSearchInput");
    };
    this.root.querySelector("#clearFiltersBtn")?.addEventListener("click", resetFilters);
    this.root.querySelectorAll("[data-inline-reset]").forEach((btn) => {
      btn.addEventListener("click", resetFilters);
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-quick-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.quickFilter as QuickFilter | undefined;
        if (!next) return;
        const wasQaPill = btn.classList.contains("qa-gate-pill");
        this.quickFilter = this.quickFilter === next && next !== "all" ? "all" : next;
        const selector = wasQaPill
          ? `.qa-gate-pill[data-quick-filter="${next}"]`
          : `.board-filter-chip[data-quick-filter="${next}"]`;
        this.render(this.root.querySelector(selector) ? selector : `[data-quick-filter="${next}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-jump-lane]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lane = btn.dataset.jumpLane as BoardState | undefined;
        if (!lane) return;
        this.focusedLane = lane;
        this.render(`[data-jump-lane="${lane}"]`);
        this.root
          .querySelector<HTMLElement>(`[data-kanban-col="${lane}"]`)
          ?.scrollIntoView({ behavior: this.scrollBehavior(), block: "nearest", inline: "start" });
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-jump-col]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const st = btn.dataset.jumpCol as BoardState | undefined;
        if (!st) return;
        this.focusedLane = st;
        this.render(`[data-jump-col="${st}"]`);
        this.root
          .querySelector<HTMLElement>(`[data-kanban-col="${st}"]`)
          ?.scrollIntoView({ behavior: this.scrollBehavior(), block: "nearest", inline: "start" });
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-lane-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.laneMode as LaneMode | undefined;
        if (!mode) return;
        this.laneMode = mode;
        this.render(`button[data-lane-mode="${mode}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-cover-sub]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sub = btn.dataset.coverSub as CoverSubTab | undefined;
        if (!sub) return;
        this.coverSub = sub;
        this.render(`button[data-cover-sub="${sub}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-side-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.sideTab as SideTab | undefined;
        if (!tab) return;
        this.sideTab = tab;
        this.render(`button[data-side-tab="${tab}"]`);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-item-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.itemId ?? null;
        if (!id) return;
        const triggerKind: "bug-row" | "k-card" = btn.classList.contains("bug-row")
          ? "bug-row"
          : "k-card";
        this.lastTriggerKind = triggerKind;
        const focusSel = `.${triggerKind}[data-item-id="${this.cssEscape(id)}"]`;
        if (this.isCoverViewport()) {
          this.selectedItemId = id;
          this.lastTriggerItemId = id;
          this.render(focusSel);
          const item = allItems.find((i) => i.id === id);
          if (item) {
            this.openSheetForItem(item, sprintItems, allItems, qaBlockedSet);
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

    this.root.querySelectorAll<HTMLButtonElement>("[data-nav-item]").forEach((btn) => {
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

    this.root.querySelectorAll<HTMLButtonElement>("[data-jump-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.jumpItem;
        if (!nextId) return;
        const target = allItems.find((i) => i.id === nextId);
        if (!target) return;
        this.selectedItemId = nextId;
        this.revealItemForFocus(target);
        this.lastTriggerKind = "k-card";
        this.render(`.k-card[data-item-id="${this.cssEscape(nextId)}"]`);
      });
    });

    this.root.querySelector("[data-close-inspector]")?.addEventListener("click", () => {
      const prev = this.selectedItemId;
      this.selectedItemId = null;
      this.render(
        prev ? `.${this.lastTriggerKind}[data-item-id="${this.cssEscape(prev)}"]` : undefined
      );
    });
  }

  private renderKanbanCard(
    item: BoardItem,
    selected: boolean,
    qaBlockedSet: Set<string>
  ): string {
    const deps = item.deps ?? [];
    const acCount = item.ac?.length ?? 0;
    const hStatus = item.handoff?.status;
    const handoffBadgeHtml =
      hStatus === "pending_handoff"
        ? `<span class="handoff-badge handoff-pending">HANDOFF</span>`
        : hStatus === "pending_split"
          ? `<span class="handoff-badge handoff-split">SPLIT</span>`
          : "";
    const qaBlocked = item.state === "test" && qaBlockedSet.has(item.id);
    const qaClear = item.state === "test" && !qaBlocked;

    return `
      <button
        type="button"
        class="k-card ${selected ? "selected" : ""} type-${escHtml(item.type)} ${hStatus === "pending_handoff" || hStatus === "pending_split" ? "has-handoff" : ""}"
        data-item-id="${escHtml(item.id)}"
        aria-pressed="${selected ? "true" : "false"}"
      >
        <div class="k-card-top">
          <span class="k-id">${escHtml(item.id)}</span>
          <span class="k-type-tag">${escHtml(item.type)}</span>
          ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
          ${handoffBadgeHtml}
          ${qaBlocked ? `<span class="qa-chip blocked">QA: BLOCKED</span>` : ""}
          ${qaClear ? `<span class="qa-chip clear">QA: READY</span>` : ""}
          ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="k-pts">${item.points} pt</span>` : ""}
        </div>
        <div class="k-title">${escHtml(item.title)}</div>
        <div class="k-meta">
          <span class="k-role">${escHtml(item.role)}</span>
          ${item.owner ? `<span class="k-owner">@${escHtml(item.owner)}</span>` : ""}
          ${acCount > 0 ? `<span class="k-ac-chip">${acCount} AC</span>` : ""}
          ${item.split_from ? `<span class="dep-tag split-origin-tag">↳ split from ${escHtml(item.split_from)}</span>` : ""}
          ${deps.map((d) => `<span class="dep-tag">↳ ${escHtml(d)}</span>`).join("")}
        </div>
      </button>
    `;
  }

  private renderItemDetail(
    item: BoardItem,
    scopedItems: BoardItem[] = [],
    allItems: BoardItem[] = [],
    qaBlockedSet: Set<string> = new Set(),
    inSheet = false
  ): string {
    const ac = item.ac ?? [];
    const deps = item.deps ?? [];
    const notes = item.notes ?? [];
    const splitFrom = item.split_from?.trim();
    const hasParentItem = Boolean(splitFrom && allItems.some((i) => i.id === splitFrom));
    const handoffHtml = item.handoff ? this.renderHandoffSection(item.handoff) : "";

    const navList = scopedItems.some((i) => i.id === item.id) ? scopedItems : allItems;
    const idx = navList.findIndex((i) => i.id === item.id);
    const prevItem = idx > 0 ? navList[idx - 1] : null;
    const nextItem = idx >= 0 && idx < navList.length - 1 ? navList[idx + 1] : null;
    const qaBlocked = item.state === "test" && qaBlockedSet.has(item.id);

    return `
      <section class="${inSheet ? "item-sheet-section" : "card board-panel"}" aria-label="Selected item details">
        ${
          inSheet
            ? ""
            : `<div class="card-head">
                <h2 class="card-title">${escHtml(item.id)} · ${escHtml(item.type.toUpperCase())}</h2>
                <div class="inspector-head-actions">
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-nav-dir="prev"
                    data-nav-item="${escHtml(prevItem?.id ?? "")}"
                    ${prevItem ? "" : "disabled"}
                    aria-label="Previous item"
                  >←</button>
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-nav-dir="next"
                    data-nav-item="${escHtml(nextItem?.id ?? "")}"
                    ${nextItem ? "" : "disabled"}
                    aria-label="Next item"
                  >→</button>
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-close-inspector
                    aria-label="Close inspector"
                  >✕</button>
                </div>
              </div>`
        }
        <div class="${inSheet ? "item-sheet-body" : "board-panel-body item-detail-body"}">
          <div class="item-detail-badges">
            <span class="pill dispatch">${escHtml(item.state)}</span>
            ${typeof item.points === "number" && Number.isFinite(item.points) ? `<span class="pill info">${item.points} pts</span>` : ""}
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
            ${item.owner ? `<span>Owner: <b>${escHtml(item.owner)}</b></span>` : ""}
            ${item.sprint ? `<span>Sprint: <b>${escHtml(item.sprint)}</b></span>` : ""}
            ${item.suite ? `<span>Suite: <b>${escHtml(item.suite)}</b></span>` : ""}
          </div>
          ${
            splitFrom || deps.length > 0
              ? `<div class="dep-row">
                  ${
                    splitFrom
                      ? hasParentItem
                        ? `<button type="button" class="dep-tag split-parent-btn dep-link-btn" data-jump-item="${escHtml(splitFrom)}">Split from ${escHtml(splitFrom)} ↗</button>`
                        : `<span class="dep-tag split-origin-tag">Split from ${escHtml(splitFrom)}</span>`
                      : ""
                  }
                  ${deps
                    .map((d) =>
                      allItems.some((i) => i.id === d)
                        ? `<button type="button" class="dep-tag dep-link-btn" data-jump-item="${escHtml(d)}">Depends on ${escHtml(d)} ↗</button>`
                        : `<span class="dep-tag">Depends on ${escHtml(d)}</span>`
                    )
                    .join("")}
                </div>`
              : ""
          }
          ${handoffHtml}
          ${
            ac.length > 0
              ? `<div class="item-sub-hdr">Acceptance Criteria (${ac.length})</div>
                 <ul class="item-list">${ac.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>`
              : ""
          }
          ${
            notes.length > 0
              ? `<div class="item-sub-hdr">Notes (${notes.length})</div>
                 <ul class="item-list">${notes.slice(-5).map((n) => `<li>${escHtml(n)}</li>`).join("")}</ul>`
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
                  >← Previous</button>
                  <button
                    type="button"
                    class="btn-secondary"
                    data-nav-dir="next"
                    data-nav-item="${escHtml(nextItem?.id ?? "")}"
                    ${nextItem ? "" : "disabled"}
                  >Next →</button>
                </div>`
              : ""
          }
        </div>
      </section>
    `;
  }

  private renderHandoffSection(handoff: NonNullable<BoardItem["handoff"]>): string {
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
    const evidence = handoff.evidence ?? [];
    const decisions = handoff.decisions ?? [];
    const assumptions = handoff.assumptions ?? [];
    const unresolvedIssues = handoff.unresolved_issues ?? [];
    const modifiedFiles = handoff.modified_files ?? [];
    const verifiedChecks = handoff.verified_checks ?? [];
    const remainingWork = handoff.remaining_work ?? [];
    const splitProposals = handoff.split_proposals ?? [];

    return `
      <details class="handoff-details" open aria-label="Context Handoff and Split Brief">
        <summary>
          <span class="handoff-brief-title">Context Handoff / Split Brief${ctxParts.length > 0 ? ` · ${escHtml(ctxParts[0])}` : ""}</span>
          <span class="handoff-brief-badges">
            <span class="handoff-badge ${statusCls}">${escHtml(statusLabel)}</span>
            <span class="pill tool">${escHtml(kindLabel)}</span>
          </span>
        </summary>

        <div class="handoff-details-body">
          <div class="handoff-brief-meta">
            <span>Actor: <b>${escHtml(handoff.actor)}</b></span>
            ${ctxParts.length > 0 ? `<span>Context: <b>${escHtml(ctxParts.join(" · "))}</b></span>` : ""}
            ${handoff.created_at ? `<span>At: <code>${escHtml(handoff.created_at)}</code></span>` : ""}
          </div>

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
                             <span class="k-role">${escHtml(sp.role)}</span>
                           </div>
                           ${sp.rationale ? `<p class="split-proposal-rationale">${escHtml(sp.rationale)}</p>` : ""}
                           ${
                             sp.deps && sp.deps.length > 0
                               ? `<div class="dep-row">${sp.deps.map((d) => `<span class="dep-tag">↳ ${escHtml(d)}</span>`).join("")}</div>`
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
    if (runs.length === 0) {
      return `<div class="empty-state">No testruns recorded yet.</div>`;
    }
    const recent = runs.slice(0, 8);
    return `
      <div class="table-scroll" role="region" tabindex="0" aria-label="Testrun checkpoint matrix">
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
              .map(
                (r) => `
                  <tr>
                    <th scope="row"><code>${escHtml(r.id)}</code></th>
                    <td>${escHtml(r.suite)}</td>
                    <td><span class="cp-badge cp-${escHtml(r.status)}">${escHtml(r.status.toUpperCase())}</span></td>
                    ${checkpoints
                      .map((cp) => {
                        const val = r.results?.[cp];
                        if (!val) return `<td class="cp-empty">—</td>`;
                        const cls = val.toLowerCase().startsWith("pass")
                          ? "passed"
                          : val.toLowerCase().startsWith("fail")
                            ? "failed"
                            : "running";
                        return `<td><span class="cp-badge cp-${cls}">${escHtml(val.toUpperCase())}</span></td>`;
                      })
                      .join("")}
                  </tr>
                `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }
}
