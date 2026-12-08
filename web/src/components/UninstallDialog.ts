import {
  executeWorkspaceUninstall,
  previewWorkspaceUninstall,
} from "../api.js";
import type {
  BoardUninstallHandling,
  EmbedScope,
  UninstallPlan,
  UninstallPlanItem,
  UninstallResult,
  UninstallScope,
  WorkspaceSetupStatus,
} from "../types.js";
import { copyTextSafe, escHtml } from "../utils.js";
import { postToHostParent } from "../utils/hostBridge.js";

export interface UninstallDialogOptions {
  onUninstalled?: (nextStatus?: WorkspaceSetupStatus) => void | Promise<void>;
}

export interface UninstallOpenParams {
  project?: string;
  workspace?: string;
  workspaceStatus?: WorkspaceSetupStatus;
  embedScope: EmbedScope;
}

function groupPlanItems(items: UninstallPlanItem[]): {
  toDelete: UninstallPlanItem[];
  toUnmergeOrRestore: UninstallPlanItem[];
  toUnregister: UninstallPlanItem[];
  toPreserve: UninstallPlanItem[];
  toReview: UninstallPlanItem[];
} {
  const toDelete: UninstallPlanItem[] = [];
  const toUnmergeOrRestore: UninstallPlanItem[] = [];
  const toUnregister: UninstallPlanItem[] = [];
  const toPreserve: UninstallPlanItem[] = [];
  const toReview: UninstallPlanItem[] = [];

  for (const item of items) {
    if (item.kind === "delete" || item.kind === "rmdir") {
      toDelete.push(item);
    } else if (item.kind === "unmerge" || item.kind === "restore") {
      toUnmergeOrRestore.push(item);
    } else if (item.kind === "unregister") {
      toUnregister.push(item);
    } else if (item.kind === "preserve") {
      toPreserve.push(item);
    } else if (item.kind === "manual-review") {
      toReview.push(item);
    }
  }
  return { toDelete, toUnmergeOrRestore, toUnregister, toPreserve, toReview };
}

function kindBadgeLabel(kind: UninstallPlanItem["kind"]): string {
  if (kind === "delete") return "DELETE";
  if (kind === "rmdir") return "RMDIR";
  if (kind === "unmerge") return "UNMERGE";
  if (kind === "restore") return "RESTORE";
  if (kind === "unregister") return "UNREGISTER";
  if (kind === "preserve") return "PRESERVE";
  return "REVIEW";
}

function kindBadgeCls(kind: UninstallPlanItem["kind"]): string {
  if (kind === "delete" || kind === "rmdir") return "ud-badge-delete";
  if (kind === "unmerge" || kind === "restore" || kind === "unregister") {
    return "ud-badge-unmerge";
  }
  if (kind === "preserve") return "ud-badge-preserve";
  return "ud-badge-review";
}

export class UninstallDialog {
  private dialog: HTMLDialogElement;
  private onUninstalled?: (nextStatus?: WorkspaceSetupStatus) => void | Promise<void>;

  private project = "";
  private workspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
  };

  private scope: UninstallScope = "workspace";
  private boardHandling: BoardUninstallHandling = "auto";
  private ackChecked = false;
  private loadingPreview = false;
  private executing = false;
  private plan: UninstallPlan | null = null;
  private result: UninstallResult | null = null;
  private errorMsg: string | null = null;
  private staleNotice: string | null = null;
  private fetchSeq = 0;

  constructor(opts: UninstallDialogOptions = {}) {
    this.onUninstalled = opts.onUninstalled;

    const dlg = document.createElement("dialog");
    dlg.className = "uninstall-dialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "uninstallDialogTitle");
    document.body.appendChild(dlg);
    this.dialog = dlg;

    // Light-dismiss fallback for Safari (missing HTMLDialogElement.prototype.closedBy)
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent): boolean => {
        const r = dlg.getBoundingClientRect();
        return (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        );
      };
      dlg.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e) && !this.executing) {
          dlg.close();
        }
        pressedOutside = false;
      });
    }

    dlg.addEventListener("cancel", (e) => {
      if (this.executing) {
        e.preventDefault();
      }
    });

    dlg.addEventListener("close", () => {
      dlg.returnValue = "";
      this.fetchSeq += 1;
      this.executing = false;
    });

    this.render();
  }

  public dispose(): void {
    if (this.dialog.open) this.dialog.close();
    this.dialog.remove();
  }

  public open(params: UninstallOpenParams): void {
    this.project = params.project ?? "";
    this.workspace =
      params.workspace ||
      params.embedScope.lockedWorkspace ||
      params.workspaceStatus?.workspaceRoot ||
      "";
    this.embedScope = { ...params.embedScope };

    this.scope = "workspace";
    this.boardHandling = "auto";
    this.ackChecked = false;
    this.plan = null;
    this.result = null;
    this.errorMsg = null;
    this.staleNotice = null;
    this.executing = false;
    this.loadingPreview = !this.embedScope.mcpAppMode;

    this.render();
    if (!this.dialog.open) {
      this.dialog.showModal();
    }

    if (!this.embedScope.mcpAppMode) {
      void this.refreshPreview();
    }
  }

  private async refreshPreview(): Promise<void> {
    const seq = ++this.fetchSeq;
    this.loadingPreview = true;
    this.errorMsg = null;
    this.ackChecked = false;
    this.render();

    try {
      const plan = await previewWorkspaceUninstall({
        workspace: this.workspace || undefined,
        project: this.project || undefined,
        scope: this.scope,
        boardHandling: this.boardHandling,
      });
      if (seq !== this.fetchSeq) return;
      this.plan = plan;
    } catch (err) {
      if (seq !== this.fetchSeq) return;
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === this.fetchSeq) {
        this.loadingPreview = false;
        this.render();
      }
    }
  }

  private async handleConfirmUninstall(): Promise<void> {
    if (!this.plan || !this.ackChecked || this.executing || this.loadingPreview) {
      return;
    }

    this.executing = true;
    this.errorMsg = null;
    this.staleNotice = null;
    this.render();

    try {
      const res = await executeWorkspaceUninstall({
        workspace: this.workspace || undefined,
        project: this.project || undefined,
        scope: this.scope,
        boardHandling: this.boardHandling,
        confirm: true,
        planHash: this.plan.planHash,
      });

      if (!res.ok) {
        if (res.errorCode === "PLAN_STALE") {
          this.ackChecked = false;
          this.staleNotice =
            res.error ||
            "Workspace files changed since the preview was generated. Review the refreshed plan and re-confirm.";
          if (res.plan) {
            this.plan = res.plan;
          } else {
            await this.refreshPreview();
            return;
          }
        } else {
          this.errorMsg = res.error || "Uninstall failed.";
        }
        return;
      }

      this.result = res.result ?? {
        ok: true,
        plan: this.plan,
        deleted: [],
        unmerged: [],
        restored: [],
        preserved: [],
        unregistered: [],
        removedDirs: [],
        manualReview: [],
        failed: [],
      };

      if (
        this.embedScope.embedMode &&
        typeof window !== "undefined" &&
        window.parent !== window
      ) {
        postToHostParent({
          type: "agentStudio:workspaceChanged",
          workspace: this.workspace,
          status: res.workspaceStatus,
        });
      }

      await this.onUninstalled?.(res.workspaceStatus);
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      this.executing = false;
      this.render();
    }
  }

  private renderSection(
    title: string,
    subtitle: string,
    items: UninstallPlanItem[],
    emptyText: string,
    defaultOpen = true
  ): string {
    return `
      <details class="ud-section" ${defaultOpen ? "open" : ""}>
        <summary class="ud-section-summary">
          <span class="ud-section-title">${escHtml(title)}</span>
          <span class="ud-section-meta">
            <span class="muted">${escHtml(subtitle)}</span>
            <span class="cp-badge ${items.length > 0 ? "cp-running" : "cp-passed"}">${items.length}</span>
          </span>
        </summary>
        <div class="ud-section-body">
          ${
            items.length === 0
              ? `<div class="ud-empty muted">${escHtml(emptyText)}</div>`
              : `<ul class="ud-item-list">
                  ${items
                    .map(
                      (item) => `
                        <li class="ud-item ${item.userModified ? "is-modified" : ""}">
                          <div class="ud-item-top">
                            <span class="ud-kind-badge ${kindBadgeCls(item.kind)}">${kindBadgeLabel(item.kind)}</span>
                            <code class="ud-item-path">${escHtml(item.path)}</code>
                            <div class="ud-item-badges">
                              ${
                                item.scope === "global"
                                  ? `<span class="ud-pill ud-pill-global">GLOBAL</span>`
                                  : ""
                              }
                              ${
                                item.userModified
                                  ? `<span class="ud-mod-badge">⚠ User Modified</span>`
                                  : ""
                              }
                              ${
                                item.preExistingAtInstall
                                  ? `<span class="ud-pill ud-pill-pre">Pre-existing</span>`
                                  : ""
                              }
                              ${
                                item.ide &&
                                (!this.embedScope.lockedIde || item.ide === this.embedScope.lockedIde)
                                  ? `<span class="ud-pill">${escHtml(item.ide)}</span>`
                                  : ""
                              }
                            </div>
                          </div>
                          <div class="ud-item-reason">${escHtml(item.reason)}</div>
                          ${
                            item.detail
                              ? `<div class="ud-item-detail muted">${escHtml(item.detail)}</div>`
                              : ""
                          }
                        </li>
                      `
                    )
                    .join("")}
                </ul>`
          }
        </div>
      </details>
    `;
  }

  private renderMcpAppBody(): string {
    const wsFlag =
      this.workspace && !this.embedScope.embedMode
        ? ` --project "${this.workspace}"`
        : "";
    const dryRunCmd = `npx agent-studio uninstall --dry-run${wsFlag}`;
    const execCmd = `npx agent-studio uninstall${wsFlag}`;
    return `
      <div class="insp-sheet-body ud-body">
        <div class="ud-mcp-notice" role="note">
          <strong>MCP App Mode (Preview Only):</strong> Direct file removal is disabled inside the MCP App host. Preview and execute uninstall safely from your terminal using the commands below.
        </div>

        <div class="woc-cli-box">
          <div class="woc-cli-head">
            <span class="woc-label">1. Preview Exact Changes (No Side Effects)</span>
            <button type="button" class="guide-copy-btn" data-ud-copy="${escHtml(dryRunCmd)}">Copy</button>
          </div>
          <div class="code-scroll woc-cli-scroll" role="region" tabindex="0" aria-label="Uninstall preview CLI command">
            <code>${escHtml(dryRunCmd)}</code>
          </div>
        </div>

        <div class="woc-cli-box">
          <div class="woc-cli-head">
            <span class="woc-label">2. Execute Interactive Uninstall</span>
            <button type="button" class="guide-copy-btn" data-ud-copy="${escHtml(execCmd)}">Copy</button>
          </div>
          <div class="code-scroll woc-cli-scroll" role="region" tabindex="0" aria-label="Uninstall CLI command">
            <code>${escHtml(execCmd)}</code>
          </div>
        </div>
      </div>
      <div class="ud-foot">
        <div class="ud-foot-actions">
          <button type="button" class="btn-secondary" data-ud-close autofocus>Close</button>
        </div>
      </div>
    `;
  }

  private renderResultBody(result: UninstallResult): string {
    const hasFailed = result.failed.length > 0;
    const hasManual = result.manualReview.length > 0;
    return `
      <div class="insp-sheet-body ud-body">
        <div class="ud-result-banner ${hasFailed ? "is-warn" : "is-ok"}" role="status">
          <strong>${
            hasFailed
              ? "⚠ Uninstall Completed with Warnings"
              : "✓ Agent Studio Uninstalled Safely"
          }</strong>
          <span>${
            hasFailed
              ? "Some locked or protected items could not be modified automatically. See details below."
              : "All Agent Studio artifacts were removed or cleanly unmerged, and pre-existing AI files were preserved."
          }</span>
        </div>

        <div class="ud-summary-strip" aria-label="Uninstall summary counts">
          <div class="kpi-card"><span>Deleted</span><b>${result.deleted.length + result.removedDirs.length}</b></div>
          <div class="kpi-card"><span>Unmerged / Restored</span><b>${result.unmerged.length + result.restored.length}</b></div>
          <div class="kpi-card"><span>Preserved</span><b class="kpi-ok">${result.preserved.length}</b></div>
          <div class="kpi-card"><span>Unregistered</span><b>${result.unregistered.length}</b></div>
        </div>

        ${
          hasFailed
            ? `<div class="ud-alert is-err" role="alert">
                <strong>Failed Items (${result.failed.length})</strong>
                <ul class="ud-simple-list">
                  ${result.failed
                    .map(
                      (f) =>
                        `<li><code>${escHtml(f.path)}</code> — ${escHtml(f.error)}</li>`
                    )
                    .join("")}
                </ul>
              </div>`
            : ""
        }

        ${
          hasManual
            ? `<div class="ud-alert is-warn">
                <strong>Manual Review Required (${result.manualReview.length})</strong>
                <ul class="ud-simple-list">
                  ${result.manualReview.map((p) => `<li><code>${escHtml(p)}</code></li>`).join("")}
                </ul>
              </div>`
            : ""
        }
      </div>

      <div class="ud-foot">
        <div class="ud-foot-actions">
          <button type="button" class="btn-primary" data-ud-close autofocus>Done</button>
        </div>
      </div>
    `;
  }

  private render(): void {
    const targetLabel = this.workspace || this.project || "Current Workspace";

    if (this.embedScope.mcpAppMode) {
      this.dialog.innerHTML = `
        <div class="insp-sheet-shell ud-shell">
          <div class="sheet-handle" aria-hidden="true"></div>
          <div class="insp-sheet-head ud-head">
            <div class="insp-title-row">
              <h1 class="insp-title ud-title" id="uninstallDialogTitle">Uninstall Agent Studio</h1>
              <span class="pill dispatch">${escHtml(targetLabel)}</span>
            </div>
            <div class="insp-head-actions">
              <button type="button" class="insp-icon-btn" data-ud-close aria-label="Close uninstall dialog">✕</button>
            </div>
          </div>
          ${this.renderMcpAppBody()}
        </div>
      `;
      this.bindCommonEvents();
      return;
    }

    if (this.result) {
      this.dialog.innerHTML = `
        <div class="insp-sheet-shell ud-shell">
          <div class="sheet-handle" aria-hidden="true"></div>
          <div class="insp-sheet-head ud-head">
            <div class="insp-title-row">
              <h1 class="insp-title ud-title" id="uninstallDialogTitle">Uninstall Complete</h1>
              <span class="pill dispatch">${escHtml(targetLabel)}</span>
            </div>
            <div class="insp-head-actions">
              <button type="button" class="insp-icon-btn" data-ud-close aria-label="Close uninstall dialog">✕</button>
            </div>
          </div>
          ${this.renderResultBody(this.result)}
        </div>
      `;
      this.bindCommonEvents();
      return;
    }

    const plan = this.plan;
    const grouped = plan
      ? groupPlanItems(plan.items)
      : {
          toDelete: [],
          toUnmergeOrRestore: [],
          toUnregister: [],
          toPreserve: [],
          toReview: [],
        };

    const boardItem = plan?.items.find((i) => i.category === "board");
    const boardAutoHint = boardItem
      ? boardItem.kind === "preserve"
        ? "Auto currently preserves your pre-existing board."
        : boardItem.kind === "delete"
          ? "Auto currently schedules the Agent Studio-created board for removal."
          : "Auto leaves pipeline/board.json for manual review (untouched)."
      : "No pipeline/board.json found in workspace.";

    const canConfirm = Boolean(
      plan &&
        plan.planHash &&
        this.ackChecked &&
        !this.loadingPreview &&
        !this.executing
    );

    this.dialog.innerHTML = `
      <div class="insp-sheet-shell ud-shell">
        <div class="sheet-handle" aria-hidden="true"></div>
        <div class="insp-sheet-head ud-head">
          <div class="insp-title-row">
            <h1 class="insp-title ud-title" id="uninstallDialogTitle">Uninstall Agent Studio</h1>
            <span class="pill dispatch">${escHtml(plan?.projectId || targetLabel)}</span>
          </div>
          <div class="insp-head-actions">
            <button
              type="button"
              class="insp-icon-btn"
              data-ud-close
              aria-label="Close uninstall dialog"
              ${this.executing ? "disabled" : ""}
            >✕</button>
          </div>
        </div>

        <div class="insp-sheet-body ud-body">
          <p class="ud-intro">
            Review every workspace and configuration change below before confirming. Pre-existing AI artifacts, root <code>AGENTS.md</code>, and unrelated configs are preserved untouched.
          </p>

          <div class="ud-toggles">
            <label class="ud-toggle-card">
              <input
                type="checkbox"
                data-ud-keep-board
                ${this.boardHandling === "keep" ? "checked" : ""}
                ${this.loadingPreview || this.executing ? "disabled" : ""}
              />
              <div class="ud-toggle-copy">
                <strong>Keep Agile Board (<code>pipeline/board.json</code>)</strong>
                <span class="muted">${escHtml(
                  this.boardHandling === "keep"
                    ? "Always preserve pipeline/board.json untouched."
                    : `Auto mode: ${boardAutoHint}`
                )}</span>
              </div>
            </label>

            <label class="ud-toggle-card">
              <input
                type="checkbox"
                data-ud-global-scope
                ${this.scope === "both" ? "checked" : ""}
                ${this.loadingPreview || this.executing ? "disabled" : ""}
              />
              <div class="ud-toggle-copy">
                <strong>Also remove global Agent Studio artifacts</strong>
                <span class="muted">Includes <code>~/.agent-studio</code>, global IDE plugins/skills (unrelated user files stay untouched).</span>
              </div>
            </label>
          </div>

          ${
            this.staleNotice
              ? `<div class="ud-alert is-warn" role="alert">
                  <strong>Plan Refreshed (409 Conflict):</strong> ${escHtml(this.staleNotice)}
                </div>`
              : ""
          }

          ${
            this.errorMsg
              ? `<div class="ud-alert is-err" role="alert">
                  <strong>Error:</strong> ${escHtml(this.errorMsg)}
                </div>`
              : ""
          }

          ${
            this.loadingPreview && !plan
              ? `<div class="ud-loading">Computing itemized uninstall plan…</div>`
              : plan
                ? `
                  <div class="ud-summary-strip" aria-label="Uninstall plan summary">
                    <div class="kpi-card"><span>Will Delete</span><b class="kpi-err">${plan.summary.deleteCount + plan.summary.rmdirCount}</b></div>
                    <div class="kpi-card"><span>Unmerge / Restore</span><b>${plan.summary.unmergeCount + plan.summary.restoreCount}</b></div>
                    <div class="kpi-card"><span>Preserve Untouched</span><b class="kpi-ok">${plan.summary.preserveCount}</b></div>
                    <div class="kpi-card"><span>Manual Review</span><b class="${plan.summary.manualReviewCount + plan.warnings.length > 0 ? "kpi-warn" : ""}">${plan.summary.manualReviewCount + plan.warnings.length}</b></div>
                  </div>

                  ${
                    plan.warnings.length > 0
                      ? `<div class="ud-alert is-warn" role="note">
                          <strong>Plan Warnings</strong>
                          <ul class="ud-simple-list">
                            ${plan.warnings.map((w) => `<li>${escHtml(w)}</li>`).join("")}
                          </ul>
                        </div>`
                      : ""
                  }

                  <div class="ud-sections ${this.loadingPreview ? "is-refreshing" : ""}">
                    ${this.renderSection(
                      "Will Delete",
                      "Agent Studio-owned files & empty created dirs",
                      grouped.toDelete,
                      "No files scheduled for deletion.",
                      true
                    )}
                    ${this.renderSection(
                      "Will Cleanly Unmerge / Restore",
                      "Shared configs stripped cleanly; user entries preserved",
                      grouped.toUnmergeOrRestore,
                      "No shared config files need unmerging.",
                      true
                    )}
                    ${this.renderSection(
                      "Will Unregister",
                      "Project registry entries in ~/.agent-studio/projects.json",
                      grouped.toUnregister,
                      "No project registry entries to remove.",
                      grouped.toUnregister.length > 0
                    )}
                    ${this.renderSection(
                      "Will Preserve Untouched",
                      "Pre-existing AI files & user artifacts",
                      grouped.toPreserve,
                      "No pre-existing AI artifacts detected.",
                      true
                    )}
                    ${
                      grouped.toReview.length > 0
                        ? this.renderSection(
                            "Manual Review / Warnings",
                            "Left untouched due to custom structure or parse safety",
                            grouped.toReview,
                            "No manual review items.",
                            true
                          )
                        : ""
                    }
                  </div>
                `
                : `<div class="ud-empty muted">Unable to build uninstall preview.</div>`
          }
        </div>

        <div class="ud-foot">
          <label class="ud-ack-label">
            <input
              type="checkbox"
              data-ud-ack
              ${this.ackChecked ? "checked" : ""}
              ${!plan || this.loadingPreview || this.executing ? "disabled" : ""}
            />
            <span>I have reviewed every file to be removed, unmerged, and preserved above</span>
          </label>
          <div class="ud-foot-actions">
            <button
              type="button"
              class="btn-secondary"
              data-ud-close
              autofocus
              ${this.executing ? "disabled" : ""}
            >Cancel</button>
            <button
              type="button"
              class="btn-danger"
              data-ud-confirm
              ${canConfirm ? "" : "disabled"}
            >${this.executing ? "Uninstalling…" : "Confirm Uninstall"}</button>
          </div>
        </div>
      </div>
    `;

    this.bindCommonEvents();

    this.dialog
      .querySelector<HTMLInputElement>("[data-ud-keep-board]")
      ?.addEventListener("change", (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.boardHandling = checked ? "keep" : "auto";
        void this.refreshPreview();
      });

    this.dialog
      .querySelector<HTMLInputElement>("[data-ud-global-scope]")
      ?.addEventListener("change", (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.scope = checked ? "both" : "workspace";
        void this.refreshPreview();
      });

    const ackEl = this.dialog.querySelector<HTMLInputElement>("[data-ud-ack]");
    const confirmBtn = this.dialog.querySelector<HTMLButtonElement>("[data-ud-confirm]");
    ackEl?.addEventListener("change", () => {
      this.ackChecked = Boolean(ackEl.checked);
      if (confirmBtn) {
        confirmBtn.disabled = !(
          this.plan &&
          this.plan.planHash &&
          this.ackChecked &&
          !this.loadingPreview &&
          !this.executing
        );
      }
    });

    confirmBtn?.addEventListener("click", () => {
      void this.handleConfirmUninstall();
    });
  }

  private bindCommonEvents(): void {
    this.dialog.querySelectorAll<HTMLButtonElement>("[data-ud-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!this.executing) this.dialog.close();
      });
    });

    this.dialog.querySelectorAll<HTMLButtonElement>("[data-ud-copy]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.dataset.udCopy ?? "";
        if (!text) return;
        const ok = await copyTextSafe(text);
        btn.textContent = ok ? "Copied ✓" : "Copy failed";
        window.setTimeout(() => {
          btn.textContent = "Copy";
        }, 1500);
      });
    });
  }
}
