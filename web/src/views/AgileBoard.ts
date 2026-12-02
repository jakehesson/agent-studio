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
  { state: "done", label: "Done", accent: "#10b981" },
];

const SEVERITY_ORDER: Record<string, number> = { S1: 0, S2: 1, S3: 2, S4: 3 };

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
  private showDone = true;
  private selectedItemId: string | null = null;
  private data: BoardApiResponse | null = null;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private loading = false;
  private errorMsg: string | null = null;
  private boardResizer: PanelResizerHandle | null = null;

  constructor(root: HTMLElement, cb: AgileBoardCallbacks) {
    this.root = root;
    this.cb = cb;
    this.render();
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = { ...scope };
    this.render();
  }

  public dispose(): void {
    this.boardResizer?.destroy();
    this.boardResizer = null;
  }

  public async load(projectId: string, workspace?: string): Promise<void> {
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    this.loading = true;
    this.errorMsg = null;
    this.render();
    try {
      const res = await fetchBoard({
        project: projectId,
        workspace: effectiveWorkspace,
        showDone: this.showDone,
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

  private render(): void {
    this.boardResizer?.destroy();
    this.boardResizer = null;
    const prevScrollTop = this.root.querySelector<HTMLElement>(".board-view")?.scrollTop ?? 0;
    const prevKanbanLeft = this.root.querySelector<HTMLElement>(".kanban-scroll")?.scrollLeft ?? 0;

    if (this.loading && !this.data) {
      this.root.innerHTML = `<div class="view-placeholder">Loading Agile Board…</div>`;
      return;
    }

    const board = this.data?.board;
    if (!board && this.workspaceStatus && (!this.workspaceStatus.configured || !this.workspaceStatus.hasBoardFile)) {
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

    const activeSprint = board.active_sprint || "All Sprints";
    const sprintMeta = board.active_sprint ? board.sprints?.[board.active_sprint] : undefined;
    const items = board.items ?? [];
    const sprintItems = board.active_sprint
      ? items.filter((it) => !it.sprint || it.sprint === board.active_sprint)
      : items;

    const counts: Record<string, number> = {
      ready: 0,
      design: 0,
      dev: 0,
      test: 0,
      done: 0,
      blocked: 0,
    };
    for (const it of sprintItems) {
      counts[it.state] = (counts[it.state] ?? 0) + 1;
    }

    const openBugs = (
      this.data?.openBugs ??
      items.filter((it) => it.type === "bug" && it.state !== "done")
    ).slice().sort((a, b) => {
      const sa = SEVERITY_ORDER[a.severity ?? "S4"] ?? 9;
      const sb = SEVERITY_ORDER[b.severity ?? "S4"] ?? 9;
      return sa - sb;
    });

    const testruns = (board.testruns ?? []).slice().reverse();
    const checkpoints = this.collectCheckpoints(board.suites, testruns);
    const projectId = this.data?.project || board.project || this.currentProject;

    const pendingHandoffCount = sprintItems.filter(
      (it) =>
        it.handoff?.status === "pending_handoff" ||
        it.handoff?.status === "pending_split"
    ).length;

    const selectedItem =
      sprintItems.find((i) => i.id === this.selectedItemId) ??
      items.find((i) => i.id === this.selectedItemId) ??
      null;

    this.root.innerHTML = `
      <div class="board-view">
        ${
          this.workspaceStatus && !this.workspaceStatus.configured
            ? `<div data-board-banner-slot></div>`
            : ""
        }
        <div class="board-header card">
          <div class="board-head-top">
            <div>
              <h2>${escHtml(board.milestone?.name || projectId || "Agile Sprint Board")}</h2>
              <p class="board-goal">
                <span class="pill dispatch">${escHtml(activeSprint)}</span>
                ${sprintMeta?.goal ? escHtml(sprintMeta.goal) : "Multi-agent Kanban workflow with server-enforced QA gates"}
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

          <div class="kpi-strip ${pendingHandoffCount > 0 ? "has-handoff-kpi" : ""}" aria-label="Sprint metrics">
            <div class="kpi-card"><span>In Progress</span><b>${(counts.design ?? 0) + (counts.dev ?? 0)}</b></div>
            <div class="kpi-card"><span>In QA / Test</span><b>${counts.test ?? 0}</b></div>
            <div class="kpi-card"><span>Done</span><b class="kpi-ok">${counts.done ?? 0}</b></div>
            <div class="kpi-card"><span>Open Bugs</span><b class="${openBugs.length > 0 ? "kpi-err" : "kpi-ok"}">${openBugs.length}</b></div>
            ${
              pendingHandoffCount > 0
                ? `<div class="kpi-card kpi-card-handoff"><span>Pending Handoff</span><b class="kpi-warn">${pendingHandoffCount}</b></div>`
                : ""
            }
          </div>
        </div>

        <div class="board-split">
          <div class="board-main-col">
            <div class="kanban-stage-jumps" role="group" aria-label="Jump to Kanban column">
              ${KANBAN_COLUMNS.map(
                (col) => `
                  <button type="button" class="stage-jump-btn" data-jump-col="${col.state}">
                    <i class="sw" style="background:${col.accent}" aria-hidden="true"></i>
                    <span>${escHtml(col.label)}</span>
                    <span>(${counts[col.state] ?? 0})</span>
                  </button>
                `
              ).join("")}
            </div>
            <div
              class="kanban-scroll"
              role="region"
              tabindex="0"
              aria-label="5-column sprint Kanban board"
            >
              <div class="kanban-grid">
                ${KANBAN_COLUMNS.map((col) => {
                  const colItems = sprintItems.filter((it) => it.state === col.state);
                  return `
                    <section class="kanban-col" data-kanban-col="${col.state}" aria-label="${escHtml(col.label)} column">
                      <header class="kanban-col-head">
                        <span class="kanban-col-title">
                          <i class="sw" style="background:${col.accent}"></i>
                          ${escHtml(col.label)}
                        </span>
                        <span class="kanban-col-cnt">${colItems.length}</span>
                      </header>
                      <div class="kanban-col-body">
                        ${
                          colItems.length === 0
                            ? `<div class="kanban-empty">No items</div>`
                            : colItems
                                .map((it) => this.renderKanbanCard(it, it.id === this.selectedItemId))
                                .join("")
                        }
                      </div>
                    </section>
                  `;
                }).join("")}
              </div>
            </div>
          </div>

          <div class="panel-resizer" data-resizer="board-split"><span class="panel-resizer-pill" aria-hidden="true"></span></div>

          <aside class="board-side-col">
            ${
              selectedItem
                ? this.renderItemDetail(selectedItem, items)
                : `<section class="card board-panel">
                    <div class="card-head"><span class="card-title">Item Inspector</span></div>
                    <div class="board-panel-body muted">Click any Kanban card or bug to view acceptance criteria, dependencies, and notes.</div>
                   </section>`
            }

            <section class="card board-panel">
              <div class="card-head">
                <span class="card-title">Open Bugs (${openBugs.length})</span>
                <span class="muted">Sorted by severity</span>
              </div>
              <div class="board-panel-body">
                ${
                  openBugs.length === 0
                    ? `<div class="issue-row ok">✓ Zero open bugs on board</div>`
                    : openBugs
                        .map(
                          (b) => `
                            <button type="button" class="bug-row" data-item-id="${escHtml(b.id)}">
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

            <section class="card board-panel">
              <div class="card-head">
                <span class="card-title">Testrun Checkpoint Matrix</span>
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

    this.root.querySelector("[data-board-refresh]")?.addEventListener("click", () => {
      void this.load(this.currentProject);
    });
    this.root.querySelector("[data-jump-studio]")?.addEventListener("click", () => {
      this.cb.onJumpToLiveStudio(projectId || "");
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-jump-col]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const st = btn.dataset.jumpCol;
        const col = st
          ? this.root.querySelector<HTMLElement>(`[data-kanban-col="${st}"]`)
          : null;
        col?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "start" });
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-item-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.itemId ?? null;
        this.selectedItemId = this.selectedItemId === id ? null : id;
        this.render();
      });
    });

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
  }

  private renderKanbanCard(item: BoardItem, selected: boolean): string {
    const deps = item.deps ?? [];
    const hStatus = item.handoff?.status;
    const handoffBadgeHtml =
      hStatus === "pending_handoff"
        ? `<span class="handoff-badge handoff-pending">HANDOFF</span>`
        : hStatus === "pending_split"
          ? `<span class="handoff-badge handoff-split">SPLIT</span>`
          : "";
    return `
      <button
        type="button"
        class="k-card ${selected ? "selected" : ""} type-${escHtml(item.type)} ${hStatus === "pending_handoff" || hStatus === "pending_split" ? "has-handoff" : ""}"
        data-item-id="${escHtml(item.id)}"
      >
        <div class="k-card-top">
          <span class="k-id">${escHtml(item.id)}</span>
          ${item.severity ? `<span class="sev-badge sev-${escHtml(item.severity.toLowerCase())}">${escHtml(item.severity)}</span>` : ""}
          ${handoffBadgeHtml}
          <span class="k-role">${escHtml(item.role)}</span>
        </div>
        <div class="k-title">${escHtml(item.title)}</div>
        ${
          deps.length > 0 || item.owner || item.split_from
            ? `<div class="k-meta">
                ${item.owner ? `<span class="k-owner">@${escHtml(item.owner)}</span>` : ""}
                ${item.split_from ? `<span class="dep-tag split-origin-tag">↳ split from ${escHtml(item.split_from)}</span>` : ""}
                ${deps.map((d) => `<span class="dep-tag">↳ ${escHtml(d)}</span>`).join("")}
              </div>`
            : ""
        }
      </button>
    `;
  }

  private renderItemDetail(item: BoardItem, allItems: BoardItem[] = []): string {
    const ac = item.ac ?? [];
    const deps = item.deps ?? [];
    const notes = item.notes ?? [];
    const splitFrom = item.split_from?.trim();
    const hasParentItem = Boolean(splitFrom && allItems.some((i) => i.id === splitFrom));
    const handoffHtml = item.handoff ? this.renderHandoffSection(item.handoff) : "";

    return `
      <section class="card board-panel">
        <div class="card-head">
          <span class="card-title">${escHtml(item.id)} · ${escHtml(item.type.toUpperCase())}</span>
          <span class="pill dispatch">${escHtml(item.state)}</span>
        </div>
        <div class="board-panel-body item-detail-body">
          <div class="item-detail-title">${escHtml(item.title)}</div>
          <div class="item-detail-meta">
            <span>Role: <b>${escHtml(item.role)}</b></span>
            ${item.owner ? `<span>Owner: <b>${escHtml(item.owner)}</b></span>` : ""}
            ${item.suite ? `<span>Suite: <b>${escHtml(item.suite)}</b></span>` : ""}
          </div>
          ${
            splitFrom || deps.length > 0
              ? `<div class="dep-row">
                  ${
                    splitFrom
                      ? hasParentItem
                        ? `<button type="button" class="dep-tag split-parent-btn" data-item-id="${escHtml(splitFrom)}">Split from ${escHtml(splitFrom)}</button>`
                        : `<span class="dep-tag split-origin-tag">Split from ${escHtml(splitFrom)}</span>`
                      : ""
                  }
                  ${deps.map((d) => `<span class="dep-tag">Depends on ${escHtml(d)}</span>`).join("")}
                </div>`
              : ""
          }
          ${handoffHtml}
          ${
            ac.length > 0
              ? `<div class="item-sub-hdr">Acceptance Criteria</div>
                 <ul class="item-list">${ac.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>`
              : ""
          }
          ${
            notes.length > 0
              ? `<div class="item-sub-hdr">Notes</div>
                 <ul class="item-list">${notes.slice(-5).map((n) => `<li>${escHtml(n)}</li>`).join("")}</ul>`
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
      <section class="handoff-brief-box" aria-label="Context Handoff and Split Brief">
        <div class="handoff-brief-head">
          <span class="item-sub-hdr handoff-brief-title">Context Handoff / Split Brief</span>
          <div class="handoff-brief-badges">
            <span class="handoff-badge ${statusCls}">${escHtml(statusLabel)}</span>
            <span class="pill tool">${escHtml(kindLabel)}</span>
          </div>
        </div>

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
      </section>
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
          <thead>
            <tr>
              <th>Run</th>
              <th>Suite</th>
              <th>Status</th>
              ${checkpoints.map((cp) => `<th>${escHtml(cp)}</th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${recent
              .map(
                (r) => `
                  <tr>
                    <td><code>${escHtml(r.id)}</code></td>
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
