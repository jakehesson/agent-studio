import {
  buildContextPoolPack,
  fetchContextPool,
  invalidateContextPool,
} from "../api.js";
import type {
  ContextPackResult,
  ContextPoolEntryView,
  ContextPoolFreshnessStatus,
  ContextPoolResponse,
  EmbedScope,
} from "../types.js";
import {
  copyTextSafe,
  escHtml,
  fmtClock,
  fmtTokens,
  getIdeMeta,
  trunc,
} from "../utils.js";

type FreshnessFilter = "all" | ContextPoolFreshnessStatus;
type PaneMode = "detail" | "pack";

const PACK_BUDGET_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 4096, label: "4,096 tok (Default · KV floor)" },
  { value: 2048, label: "2,048 tok" },
  { value: 8192, label: "8,192 tok" },
  { value: 16384, label: "16,384 tok" },
];

function formatCreatedBy(c: ContextPoolEntryView["createdBy"]): string {
  if (typeof c === "string") return c.trim() || "—";
  if (!c || typeof c !== "object") return "—";
  const ideLabel = c.ide ? getIdeMeta(c.ide).label : "";
  const parts = [c.agentId, c.role, ideLabel].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0
  );
  return parts.join(" · ") || (c.sessionId ? trunc(c.sessionId, 24) : "—");
}

function fmtRelIso(iso: string | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 0) {
    const ahead = Math.abs(diffSec);
    if (ahead < 60) return `in ${ahead}s`;
    if (ahead < 3600) return `in ${Math.round(ahead / 60)}m`;
    if (ahead < 86_400) return `in ${Math.round(ahead / 3600)}h`;
    return `in ${Math.round(ahead / 86_400)}d`;
  }
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86_400)}d ago`;
}

function fmtBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function renderPoolIcon(
  name: "refresh" | "close" | "warning" | "info" | "copy" | "check",
  size = 14
): string {
  let body = "";
  switch (name) {
    case "refresh":
      body =
        '<path d="M16 6.5A6.5 6.5 0 0 0 4.8 7.4M4 13.5a6.5 6.5 0 0 0 11.2-.9"/><path d="M16 3.5v3h-3M4 16.5v-3h3"/>';
      break;
    case "close":
      body = '<path d="M5 5l10 10M15 5L5 15"/>';
      break;
    case "warning":
      body =
        '<path d="M10 3.2L17 15.8a1 1 0 0 1-.88 1.48H3.88A1 1 0 0 1 3 15.8L10 3.2Z"/><path d="M10 8v3.6M10 14.1h.01"/>';
      break;
    case "info":
      body = '<circle cx="10" cy="10" r="7"/><path d="M10 9v4.5M10 6.3h.01"/>';
      break;
    case "copy":
      body =
        '<rect x="7" y="7" width="9" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>';
      break;
    case "check":
      body = '<path d="M4.5 10.4l3.5 3.5 7.5-7.8"/>';
      break;
  }
  return `<svg viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function renderFreshnessPill(status: ContextPoolFreshnessStatus): string {
  if (status === "fresh") {
    return `<span class="tag live"><span class="dot" aria-hidden="true"></span>Fresh</span>`;
  }
  if (status === "stale") {
    return `<span class="tag work"><span class="dot" aria-hidden="true"></span>Stale</span>`;
  }
  return `<span class="tag err"><span class="dot" aria-hidden="true"></span>Expired</span>`;
}

function installClosedByFallback(dlg: HTMLDialogElement): void {
  if (
    typeof HTMLDialogElement !== "undefined" &&
    !("closedBy" in HTMLDialogElement.prototype)
  ) {
    let downOutside = false;
    const isOutside = (ev: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    dlg.addEventListener("pointerdown", (ev) => {
      downOutside = ev.target === dlg && isOutside(ev);
    });
    dlg.addEventListener("pointerup", (ev) => {
      if (downOutside && ev.target === dlg && isOutside(ev)) {
        dlg.close();
      }
      downOutside = false;
    });
  }
}

export class ContextPoolPanel {
  private sectionEl: HTMLElement;
  private sheetDialog: HTMLDialogElement | null = null;
  private confirmDialog: HTMLDialogElement | null = null;
  private coverMediaQuery: MediaQueryList | null = null;
  private onCoverMediaChange: ((ev: MediaQueryListEvent) => void) | null = null;

  private projectId = "";
  private workspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
    mcpAppMode: false,
  };

  private data: ContextPoolResponse | null = null;
  private loading = false;
  private errorMsg: string | null = null;
  private mutating = false;
  private loadSeq = 0;

  private bannerMsg: { kind: "info" | "ok" | "error"; text: string } | null = null;
  private sheetError: string | null = null;
  private liveAnnouncement = "";

  private searchQuery = "";
  private freshnessFilter: FreshnessFilter = "all";
  private kindFilter = "all";
  private includeStale = true;

  private selectedKey: string | null = null;
  private checkedKeys = new Set<string>();
  private paneMode: PaneMode = "detail";
  private maxTokens = 4096;

  private packLoading = false;
  private packError: string | null = null;
  private packResult: ContextPackResult | null = null;

  private copyResetTimer: number | null = null;
  private copyPackState: "idle" | "copied" | "error" = "idle";
  private copyKeyState: string | null = null;
  private copySnippetState: "idle" | "copied" | "error" = "idle";
  private collapsed = false;
  private showHowTo = false;
  private howToInitialized = false;

  constructor() {
    const created =
      typeof document !== "undefined" && typeof document.createElement === "function"
        ? (document.createElement("section") as HTMLElement | null)
        : null;
    if (
      created &&
      typeof created.addEventListener === "function" &&
      typeof created.setAttribute === "function"
    ) {
      this.sectionEl = created;
    } else {
      this.sectionEl = {
        className: "",
        innerHTML: "",
        setAttribute() {},
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
      } as unknown as HTMLElement;
    }
    this.sectionEl.className = "card ctxpool-section";
    this.sectionEl.setAttribute("aria-labelledby", "ctxpool-title");
    this.buildShell();
    this.bindSectionEvents();
    this.setupMediaListener();
    this.renderAll();
  }

  public getElement(): HTMLElement {
    return this.sectionEl;
  }

  public mountInto(placeholder: Element | null): void {
    if (!placeholder) return;
    if (placeholder !== this.sectionEl) {
      placeholder.replaceWith(this.sectionEl);
    }
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = { ...scope };
    this.renderHeader();
    this.renderWorkspace();
    if (this.sheetDialog?.open) {
      this.renderSheetDialog();
    }
  }

  public async load(projectId: string, workspace?: string): Promise<void> {
    this.projectId = projectId;
    if (workspace !== undefined) {
      this.workspace = workspace;
    }
    await this.refresh();
  }

  public async refresh(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    this.errorMsg = null;
    this.renderHeader();
    this.renderBodyState();

    const res = await fetchContextPool({
      project: this.projectId || undefined,
      workspace: this.getEffectiveWorkspace(),
      includeStale: this.includeStale,
    });

    if (seq !== this.loadSeq) return;

    this.loading = false;
    if (res.ok) {
      this.data = res;
      this.errorMsg = null;
      if (!this.howToInitialized) {
        this.showHowTo = res.counts.total === 0;
        this.howToInitialized = true;
      }
      const validKeys = new Set(res.entries.map((e) => e.key));
      for (const k of Array.from(this.checkedKeys)) {
        if (!validKeys.has(k)) this.checkedKeys.delete(k);
      }
      if (this.selectedKey && !validKeys.has(this.selectedKey)) {
        this.selectedKey = null;
      }
      if (
        this.kindFilter !== "all" &&
        !res.entries.some((e) => e.kind === this.kindFilter)
      ) {
        this.kindFilter = "all";
      }
    } else {
      this.errorMsg = res.error || "Unable to load shared context pool.";
    }

    this.ensureSelectedKey();
    this.renderAll();
  }

  public dispose(): void {
    if (this.copyResetTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
    if (
      this.coverMediaQuery &&
      this.onCoverMediaChange &&
      typeof this.coverMediaQuery.removeEventListener === "function"
    ) {
      this.coverMediaQuery.removeEventListener("change", this.onCoverMediaChange);
    }
    this.onCoverMediaChange = null;
    this.coverMediaQuery = null;
    if (this.sheetDialog?.open) {
      this.sheetDialog.close();
    }
    this.sheetDialog?.remove();
    this.sheetDialog = null;

    if (this.confirmDialog?.open) {
      this.confirmDialog.close();
    }
    this.confirmDialog?.remove();
    this.confirmDialog = null;
  }

  private isScopedMode(): boolean {
    return Boolean(this.embedScope.embedMode || this.embedScope.mcpAppMode);
  }

  private getEffectiveWorkspace(): string | undefined {
    return this.workspace || this.embedScope.lockedWorkspace || undefined;
  }

  private isCoverViewport(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 639px)").matches;
  }

  private setupMediaListener(): void {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(max-width: 639px)");
    if (!mq || typeof mq.addEventListener !== "function") {
      return;
    }
    const handler = (ev: MediaQueryListEvent) => {
      if (!ev.matches && this.sheetDialog?.open) {
        this.sheetDialog.close();
      }
    };
    mq.addEventListener("change", handler);
    this.coverMediaQuery = mq;
    this.onCoverMediaChange = handler;
  }

  private buildShell(): void {
    this.sectionEl.innerHTML = `
      <header class="card-head ctxpool-head" data-pool-head-slot></header>
      <div class="card-body ctxpool-body">
        <div class="sr-only" aria-live="polite" aria-atomic="true" data-pool-live></div>
        <div data-pool-banner-slot></div>
        <div data-pool-kpi-slot></div>
        <div class="ctxpool-toolbar" data-pool-toolbar hidden>
          <div class="ctxpool-search-wrap">
            <label for="ctxpool-search" class="sr-only">Filter shared context pool entries</label>
            <input
              id="ctxpool-search"
              type="search"
              class="ctxpool-search-input"
              placeholder="Filter by key, title, file, tag, or item…"
              autocomplete="off"
              spellcheck="false"
              data-pool-search
            />
            <button
              type="button"
              class="btn-secondary btn-sm ctxpool-search-clear"
              data-pool-clear-search
              aria-label="Clear context pool search"
              hidden
            >${renderPoolIcon("close", 13)}</button>
          </div>
          <div class="ctxpool-filter-strip" role="toolbar" aria-label="Context pool filters" data-pool-filter-strip></div>
        </div>
        <div data-pool-workspace-slot></div>
      </div>
    `;
  }

  private ensureDialogs(): void {
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      return;
    }
    if (!this.sheetDialog) {
      const dlg = document.createElement("dialog");
      dlg.className = "ctxpool-sheet-dialog";
      dlg.setAttribute("closedby", "any");
      dlg.setAttribute("aria-labelledby", "ctxpoolSheetTitle");
      installClosedByFallback(dlg);
      dlg.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target.closest("[data-pool-sheet-close]")) {
          dlg.close();
          return;
        }
        if (target.closest("[data-pool-sheet-dismiss-err]")) {
          this.sheetError = null;
          this.renderSheetBody();
          return;
        }
        this.handleInspectorActionClick(target, true);
      });
      dlg.addEventListener("change", (ev) => {
        this.handleInspectorChange(ev.target as HTMLElement | null);
      });
      dlg.addEventListener("close", () => {
        this.sheetError = null;
      });
      document.body?.appendChild?.(dlg);
      this.sheetDialog = dlg;
    }

    if (!this.confirmDialog) {
      const dlg = document.createElement("dialog");
      dlg.className = "ctxpool-confirm-dialog";
      dlg.setAttribute("closedby", "any");
      dlg.setAttribute("aria-labelledby", "ctxpoolConfirmTitle");
      installClosedByFallback(dlg);
      dlg.addEventListener("close", () => {
        const action = dlg.returnValue;
        dlg.returnValue = "";
        if (action === "confirm") {
          void this.executeClearPool();
        }
      });
      document.body?.appendChild?.(dlg);
      this.confirmDialog = dlg;
    }
  }

  private bindSectionEvents(): void {
    this.sectionEl.addEventListener("input", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.matches("[data-pool-search]")) {
        this.searchQuery = (target as HTMLInputElement).value;
        const clearBtn = this.sectionEl.querySelector<HTMLButtonElement>(
          "[data-pool-clear-search]"
        );
        if (clearBtn) clearBtn.hidden = this.searchQuery.length === 0;
        this.ensureSelectedKey();
        this.renderWorkspace();
      }
    });

    this.sectionEl.addEventListener("change", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const checkInput = target.closest<HTMLInputElement>("[data-pool-check-key]");
      if (checkInput) {
        const key = checkInput.dataset.poolCheckKey ?? "";
        if (key) {
          if (checkInput.checked) {
            this.checkedKeys.add(key);
          } else {
            this.checkedKeys.delete(key);
          }
          this.syncSelectionInPlace();
        }
        return;
      }
      this.handleInspectorChange(target);
    });

    this.sectionEl.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function") return;

      if (target.closest("[data-pool-howto-toggle]") || target.closest("[data-pool-howto-hide]")) {
        this.showHowTo = target.closest("[data-pool-howto-hide]") ? false : !this.showHowTo;
        const panel = this.sectionEl.querySelector<HTMLElement>("[data-pool-howto-panel]");
        if (panel) panel.hidden = !this.showHowTo;
        const toggleBtn = this.sectionEl.querySelector<HTMLButtonElement>("[data-pool-howto-toggle]");
        if (toggleBtn) {
          toggleBtn.setAttribute("aria-expanded", String(this.showHowTo));
          toggleBtn.setAttribute("aria-pressed", String(this.showHowTo));
        }
        return;
      }

      if (target.closest("[data-pool-collapse]")) {
        this.collapsed = !this.collapsed;
        const bodyEl = this.sectionEl.querySelector<HTMLElement>(".ctxpool-body");
        if (bodyEl) bodyEl.hidden = this.collapsed;
        const collapseBtn = this.sectionEl.querySelector<HTMLButtonElement>("[data-pool-collapse]");
        if (collapseBtn) {
          collapseBtn.setAttribute("aria-expanded", String(!this.collapsed));
          collapseBtn.textContent = this.collapsed ? "Expand" : "Collapse";
        }
        return;
      }

      if (target.closest("[data-pool-refresh]")) {
        void this.refresh();
        return;
      }

      if (target.closest("[data-pool-build-pack]")) {
        if (this.collapsed) {
          this.collapsed = false;
          const bodyEl = this.sectionEl.querySelector<HTMLElement>(".ctxpool-body");
          if (bodyEl) bodyEl.hidden = false;
          this.renderHeader();
        }
        this.paneMode = "pack";
        if (this.isCoverViewport()) {
          this.openCoverSheet();
        }
        void this.runBuildPack();
        return;
      }

      if (target.closest("[data-pool-prune-stale]")) {
        void this.executePruneStale();
        return;
      }

      if (target.closest("[data-pool-clear-open]")) {
        this.openConfirmClear();
        return;
      }

      if (target.closest("[data-pool-dismiss-banner]")) {
        this.bannerMsg = null;
        this.errorMsg = null;
        this.renderBanner();
        return;
      }

      if (target.closest("[data-pool-clear-search]")) {
        this.searchQuery = "";
        const input = this.sectionEl.querySelector<HTMLInputElement>("[data-pool-search]");
        const clearBtn = this.sectionEl.querySelector<HTMLButtonElement>(
          "[data-pool-clear-search]"
        );
        if (input) {
          input.value = "";
          input.focus();
        }
        if (clearBtn) clearBtn.hidden = true;
        this.ensureSelectedKey();
        this.renderWorkspace();
        return;
      }

      const freshBtn = target.closest<HTMLButtonElement>("[data-pool-freshness]");
      if (freshBtn) {
        const next = freshBtn.dataset.poolFreshness as FreshnessFilter | undefined;
        if (next && next !== this.freshnessFilter) {
          this.freshnessFilter = next;
          this.ensureSelectedKey();
          this.renderFilterStrip();
          this.renderWorkspace();
        }
        return;
      }

      const kindBtn = target.closest<HTMLButtonElement>("[data-pool-kind]");
      if (kindBtn) {
        const nextKind = kindBtn.dataset.poolKind ?? "all";
        if (nextKind !== this.kindFilter) {
          this.kindFilter = nextKind;
          this.ensureSelectedKey();
          this.renderFilterStrip();
          this.renderWorkspace();
        }
        return;
      }

      if (target.closest("[data-pool-include-stale]")) {
        this.includeStale = !this.includeStale;
        if (
          !this.includeStale &&
          (this.freshnessFilter === "stale" || this.freshnessFilter === "expired")
        ) {
          this.freshnessFilter = "all";
        }
        void this.refresh();
        return;
      }

      if (target.closest("[data-pool-reset-filters]")) {
        this.searchQuery = "";
        this.freshnessFilter = "all";
        this.kindFilter = "all";
        const input = this.sectionEl.querySelector<HTMLInputElement>("[data-pool-search]");
        const clearBtn = this.sectionEl.querySelector<HTMLButtonElement>(
          "[data-pool-clear-search]"
        );
        if (input) input.value = "";
        if (clearBtn) clearBtn.hidden = true;
        if (!this.includeStale) {
          this.includeStale = true;
          void this.refresh();
        } else {
          this.ensureSelectedKey();
          this.renderFilterStrip();
          this.renderWorkspace();
        }
        return;
      }

      if (target.closest("[data-pool-select-fresh]")) {
        for (const e of this.getFilteredEntries()) {
          if (e.freshness === "fresh") {
            this.checkedKeys.add(e.key);
          }
        }
        this.announce(
          `${this.checkedKeys.size} fresh ${this.checkedKeys.size === 1 ? "entry" : "entries"} selected for context pack.`
        );
        this.syncSelectionInPlace();
        return;
      }

      if (target.closest("[data-pool-clear-selection]")) {
        this.checkedKeys.clear();
        this.announce("Context pack entry selection cleared.");
        this.syncSelectionInPlace();
        return;
      }

      const selectBtn = target.closest<HTMLButtonElement>("[data-pool-select-key]");
      if (selectBtn) {
        const key = selectBtn.dataset.poolSelectKey ?? "";
        if (key) {
          this.selectedKey = key;
          this.paneMode = "detail";
          this.syncSelectedRowInPlace();
          this.renderDetailPane();
          if (this.isCoverViewport()) {
            this.openCoverSheet();
          }
        }
        return;
      }

      this.handleInspectorActionClick(target, false);
    });
  }

  private handleInspectorChange(target: HTMLElement | null): void {
    if (!target) return;
    const budgetSel = target.closest<HTMLSelectElement>("[data-pool-max-tokens]");
    if (budgetSel) {
      const val = Number(budgetSel.value);
      if (Number.isFinite(val) && val > 0) {
        this.maxTokens = val;
        const valStr = String(val);
        this.sectionEl
          .querySelectorAll<HTMLSelectElement>("[data-pool-max-tokens]")
          .forEach((sel) => {
            if (sel !== budgetSel && sel.value !== valStr) sel.value = valStr;
          });
        this.sheetDialog
          ?.querySelectorAll<HTMLSelectElement>("[data-pool-max-tokens]")
          .forEach((sel) => {
            if (sel !== budgetSel && sel.value !== valStr) sel.value = valStr;
          });
      }
    }
  }

  private handleInspectorActionClick(target: HTMLElement, fromDialog: boolean): void {
    const modeBtn = target.closest<HTMLButtonElement>("[data-pool-pane-mode]");
    if (modeBtn) {
      const next = modeBtn.dataset.poolPaneMode as PaneMode | undefined;
      if (next && next !== this.paneMode) {
        this.paneMode = next;
        this.renderDetailPane();
        if (fromDialog || this.sheetDialog?.open) {
          this.renderSheetBody();
        }
        const scopeRoot = fromDialog ? this.sheetDialog : this.sectionEl.querySelector(".ctxpool-detail-pane");
        scopeRoot
          ?.querySelector<HTMLButtonElement>(`[data-pool-pane-mode="${this.paneMode}"]`)
          ?.focus();
      }
      return;
    }

    const toggleCheckBtn = target.closest<HTMLButtonElement>("[data-pool-toggle-check]");
    if (toggleCheckBtn) {
      const key = toggleCheckBtn.dataset.poolToggleCheck ?? "";
      if (key) {
        if (this.checkedKeys.has(key)) {
          this.checkedKeys.delete(key);
        } else {
          this.checkedKeys.add(key);
        }
        this.syncSelectionInPlace();
      }
      return;
    }

    const copyKeyBtn = target.closest<HTMLButtonElement>("[data-pool-copy-key]");
    if (copyKeyBtn) {
      const key = copyKeyBtn.dataset.poolCopyKey ?? "";
      if (key) {
        void copyTextSafe(key).then((ok) => {
          this.copyKeyState = ok ? key : "__err__";
          this.announce(ok ? `Copied key ${key}.` : "Failed to copy entry key.");
          this.updateCopyButtonsBySelector("[data-pool-copy-key]", ok, "Copy Key");
          this.scheduleCopyReset(() => {
            this.copyKeyState = null;
            this.restoreCopyButtonsBySelector("[data-pool-copy-key]", "Copy Key");
          });
        });
      }
      return;
    }

    const invKeyBtn = target.closest<HTMLButtonElement>("[data-pool-invalidate-key]");
    if (invKeyBtn) {
      const key = invKeyBtn.dataset.poolInvalidateKey ?? "";
      if (key) {
        void this.executeInvalidateKey(key);
      }
      return;
    }

    if (target.closest("[data-pool-run-pack]")) {
      void this.runBuildPack();
      return;
    }

    const snippetBtn = target.closest<HTMLButtonElement>("[data-pool-copy-snippet]");
    if (snippetBtn) {
      const snippet = snippetBtn.dataset.poolCopySnippet ?? "";
      if (snippet) {
        void copyTextSafe(snippet).then((ok) => {
          this.copySnippetState = ok ? "copied" : "error";
          this.announce(
            ok
              ? "Copied context_pool MCP snippet."
              : "Failed to copy context_pool snippet."
          );
          this.setCopyFeedbackInPlace(snippetBtn, ok, "Copy");
          this.scheduleCopyReset(() => {
            this.copySnippetState = "idle";
            this.restoreCopyButtonInPlace(snippetBtn, "Copy");
          });
        });
      }
      return;
    }

    if (target.closest("[data-pool-copy-pack]")) {
      const md = this.packResult?.packMarkdown ?? "";
      if (md) {
        void copyTextSafe(md).then((ok) => {
          this.copyPackState = ok ? "copied" : "error";
          this.announce(
            ok
              ? "Copied KV-aligned context pack to clipboard."
              : "Failed to copy context pack."
          );
          this.updateCopyButtonsBySelector("[data-pool-copy-pack]", ok, "Copy Context Pack");
          this.scheduleCopyReset(() => {
            this.copyPackState = "idle";
            this.restoreCopyButtonsBySelector("[data-pool-copy-pack]", "Copy Context Pack");
          });
        });
      }
    }
  }

  private scheduleCopyReset(cb: () => void): void {
    if (typeof window === "undefined") return;
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
    }
    this.copyResetTimer = window.setTimeout(() => {
      this.copyResetTimer = null;
      cb();
    }, 1800);
  }

  private announce(msg: string): void {
    this.liveAnnouncement = msg;
    const liveEl = this.sectionEl.querySelector<HTMLElement>("[data-pool-live]");
    if (liveEl) {
      liveEl.textContent = msg;
    }
    const sheetLive = this.sheetDialog?.querySelector<HTMLElement>(
      "[data-pool-sheet-live]"
    );
    if (sheetLive) {
      sheetLive.textContent = msg;
    }
  }

  private getFilteredEntries(): ContextPoolEntryView[] {
    const entries = this.data?.entries ?? [];
    const q = this.searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (this.freshnessFilter !== "all" && entry.freshness !== this.freshnessFilter) {
        return false;
      }
      if (this.kindFilter !== "all" && entry.kind !== this.kindFilter) {
        return false;
      }
      if (!q) return true;
      const authorStr = formatCreatedBy(entry.createdBy).toLowerCase();
      if (entry.key.toLowerCase().includes(q)) return true;
      if (entry.title.toLowerCase().includes(q)) return true;
      if (entry.summary.toLowerCase().includes(q)) return true;
      if (String(entry.kind).toLowerCase().includes(q)) return true;
      if (entry.sprint && entry.sprint.toLowerCase().includes(q)) return true;
      if (entry.itemId && entry.itemId.toLowerCase().includes(q)) return true;
      if (authorStr.includes(q)) return true;
      if (entry.tags.some((t) => t.toLowerCase().includes(q))) return true;
      if (entry.files.some((f) => f.path.toLowerCase().includes(q))) return true;
      return false;
    });
  }

  private ensureSelectedKey(): void {
    const filtered = this.getFilteredEntries();
    if (filtered.length === 0) {
      this.selectedKey = null;
      return;
    }
    if (!this.selectedKey || !filtered.some((e) => e.key === this.selectedKey)) {
      this.selectedKey = filtered[0]?.key ?? null;
    }
  }

  private async runBuildPack(): Promise<void> {
    if (this.packLoading) return;
    const filtered = this.getFilteredEntries();
    const visibleFreshKeys = filtered
      .filter((e) => e.freshness === "fresh")
      .map((e) => e.key);

    const hasExplicitChecked = this.checkedKeys.size > 0;
    const hasNarrowingFilter =
      this.searchQuery.trim().length > 0 || this.kindFilter !== "all";

    const keys = hasExplicitChecked
      ? Array.from(this.checkedKeys)
      : hasNarrowingFilter
        ? visibleFreshKeys
        : undefined;

    if (keys && keys.length === 0) {
      this.packError = "No fresh entries match the current selection or filter.";
      this.renderWorkspace();
      if (this.sheetDialog?.open) this.renderSheetDialog();
      return;
    }

    this.packLoading = true;
    this.packError = null;
    this.sheetError = null;
    this.paneMode = "pack";
    this.renderDetailPane();
    if (this.sheetDialog?.open) this.renderSheetBody();

    try {
      const res = await buildContextPoolPack({
        project: this.projectId || undefined,
        workspace: this.getEffectiveWorkspace(),
        keys,
        kinds:
          !hasExplicitChecked && this.kindFilter !== "all"
            ? [this.kindFilter]
            : undefined,
        maxTokens: this.maxTokens,
        trackHit: false,
      });
      this.packResult = res;
      this.packError = null;
      if (res.stats && this.data) {
        this.data = { ...this.data, stats: res.stats };
      }
      const msg = `Context pack ready (${fmtTokens(res.tokenEstimate)} tok · ${res.entryCount} entries)`;
      this.bannerMsg = { kind: "ok", text: msg };
      this.announce(msg);
    } catch (err) {
      this.packError =
        err instanceof Error ? err.message : "Failed to build context pack.";
      this.announce(this.packError);
    } finally {
      this.packLoading = false;
      this.renderHeader();
      this.renderKpis();
      this.renderBanner();
      this.renderDetailPane();
      if (this.sheetDialog?.open) this.renderSheetBody();
    }
  }

  private async executeInvalidateKey(key: string): Promise<void> {
    if (this.mutating) return;
    this.mutating = true;
    this.sheetError = null;
    this.renderHeader();
    this.renderDetailPane();
    if (this.sheetDialog?.open) this.renderSheetBody();

    try {
      await invalidateContextPool({
        mode: "key",
        key,
        project: this.projectId || undefined,
        workspace: this.getEffectiveWorkspace(),
      });
      this.checkedKeys.delete(key);
      if (this.selectedKey === key) this.selectedKey = null;
      const msg = `Invalidated entry ${key}.`;
      this.bannerMsg = { kind: "info", text: msg };
      this.announce(msg);
      await this.refresh();
      if (this.sheetDialog?.open && !this.selectedKey) {
        this.sheetDialog.close();
      } else if (this.sheetDialog?.open) {
        this.renderSheetBody();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Failed to invalidate ${key}.`;
      this.bannerMsg = { kind: "error", text: msg };
      if (this.sheetDialog?.open) {
        this.sheetError = msg;
      }
      this.announce(msg);
      this.renderBanner();
    } finally {
      this.mutating = false;
      this.renderHeader();
      this.renderDetailPane();
      if (this.sheetDialog?.open) this.renderSheetBody();
    }
  }

  private async executePruneStale(): Promise<void> {
    if (this.mutating) return;
    this.mutating = true;
    this.renderHeader();

    try {
      const res = await invalidateContextPool({
        mode: "stale",
        project: this.projectId || undefined,
        workspace: this.getEffectiveWorkspace(),
      });
      const msg =
        res.removedCount > 0
          ? `Pruned ${res.removedCount} stale/expired ${res.removedCount === 1 ? "entry" : "entries"}.`
          : "No stale or expired entries needed pruning.";
      this.bannerMsg = { kind: "ok", text: msg };
      this.announce(msg);
      await this.refresh();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to prune stale context pool entries.";
      this.bannerMsg = { kind: "error", text: msg };
      this.announce(msg);
      this.renderBanner();
    } finally {
      this.mutating = false;
      this.renderHeader();
    }
  }

  private async executeClearPool(): Promise<void> {
    if (this.mutating) return;
    this.mutating = true;
    this.renderHeader();

    try {
      const res = await invalidateContextPool({
        mode: "all",
        project: this.projectId || undefined,
        workspace: this.getEffectiveWorkspace(),
      });
      this.checkedKeys.clear();
      this.selectedKey = null;
      this.packResult = null;
      if (this.sheetDialog?.open) this.sheetDialog.close();
      const msg = `Cleared ${res.removedCount} ${res.removedCount === 1 ? "entry" : "entries"} from the shared context pool.`;
      this.bannerMsg = { kind: "info", text: msg };
      this.announce(msg);
      await this.refresh();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to clear shared context pool.";
      this.bannerMsg = { kind: "error", text: msg };
      this.announce(msg);
      this.renderBanner();
    } finally {
      this.mutating = false;
      this.renderHeader();
    }
  }

  private openCoverSheet(): void {
    this.ensureDialogs();
    this.renderSheetDialog();
    if (
      this.sheetDialog &&
      !this.sheetDialog.open &&
      typeof this.sheetDialog.showModal === "function"
    ) {
      this.sheetDialog.showModal();
    }
  }

  private openConfirmClear(): void {
    this.ensureDialogs();
    const dlg = this.confirmDialog;
    if (!dlg || !this.data) return;
    const { total, fresh, stale, expired } = this.data.counts;
    const staleTotal = stale + expired;
    dlg.innerHTML = `
      <div class="ctxpool-confirm-body">
        <h1 id="ctxpoolConfirmTitle">Clear Shared Context Pool?</h1>
        <p class="ctxpool-confirm-copy">
          This removes all <strong>${total}</strong> ${total === 1 ? "entry" : "entries"}
          (${fresh} fresh, ${staleTotal} stale/expired) from
          <code>pipeline/context-pool.json</code> for this workspace.
        </p>
        <form method="dialog" class="ctxpool-confirm-actions">
          <button type="submit" value="confirm" class="btn-danger-outline btn-sm" data-pool-clear-confirm>Clear All (${total})</button>
          <button type="submit" value="cancel" class="btn-secondary btn-sm" autofocus>Cancel</button>
        </form>
      </div>
    `;
    if (!dlg.open && typeof dlg.showModal === "function") {
      dlg.showModal();
    }
  }

  private renderAll(): void {
    this.renderHeader();
    this.renderBanner();
    this.renderBodyState();
  }

  private renderBodyState(): void {
    this.renderKpis();
    const toolbar = this.sectionEl.querySelector<HTMLElement>("[data-pool-toolbar]");
    const hasEntries = Boolean(this.data && this.data.counts.total > 0);
    if (toolbar) {
      toolbar.hidden = !hasEntries;
    }
    if (hasEntries) {
      this.renderFilterStrip();
    }
    this.renderWorkspace();
    if (this.sheetDialog?.open) {
      this.renderSheetDialog();
    }
  }

  private renderHeader(): void {
    const slot = this.sectionEl.querySelector<HTMLElement>("[data-pool-head-slot]");
    if (!slot) return;

    const counts = this.data?.counts;
    const freshCount = counts?.fresh ?? 0;
    const staleCount = (counts?.stale ?? 0) + (counts?.expired ?? 0);
    const updatedIso = this.data?.stats.lastUpdatedAt || "";

    const scoped = this.isScopedMode();
    const lockedIde = this.embedScope.lockedIde;
    const ideMeta = lockedIde ? getIdeMeta(lockedIde) : null;
    const ws = this.getEffectiveWorkspace();
    const wsDisplay = ws ? trunc(ws.replace(/\\/g, "/"), 36) : "";

    const scopedBadgeHtml =
      scoped && ideMeta
        ? `<span class="tag live" data-ctxpool-scoped-badge title="${escHtml(ws || ideMeta.label)}"><span class="dot" aria-hidden="true"></span>Locked to ${escHtml(ideMeta.label)}${wsDisplay ? ` · ${escHtml(wsDisplay)}` : ""}</span>`
        : "";

    const freshPillHtml = counts
      ? `<span class="tag live"><span class="dot" aria-hidden="true"></span>${freshCount} fresh</span>`
      : "";
    const stalePillHtml =
      counts && staleCount > 0
        ? `<span class="tag work"><span class="dot" aria-hidden="true"></span>${staleCount} stale/exp</span>`
        : "";

    const updatedHtml = updatedIso
      ? `<span aria-hidden="true">·</span><span class="mono" title="${escHtml(updatedIso)}">Updated ${escHtml(fmtRelIso(updatedIso))}</span>`
      : "";

    const refreshDisabled = this.loading || this.mutating ? "disabled" : "";
    const packDisabled =
      !this.data || freshCount === 0 || this.packLoading || this.mutating
        ? "disabled"
        : "";
    const pruneDisabled =
      !this.data || staleCount === 0 || this.mutating ? "disabled" : "";
    const clearDisabled =
      !this.data || (counts?.total ?? 0) === 0 || this.mutating ? "disabled" : "";

    slot.innerHTML = `
      <div class="ctxpool-title-group">
        <div class="ctxpool-title-row">
          <h2 class="card-title" id="ctxpool-title">Shared Worker Context Pool</h2>
          ${freshPillHtml}
          ${stalePillHtml}
          ${scopedBadgeHtml}
        </div>
        <p class="ctxpool-sub">
          <span>Shared workspace knowledge cache (<code>pipeline/context-pool.json</code>) — agents publish file digests &amp; specs once so parallel workers don't re-read files or waste tokens.</span>
          ${updatedHtml}
        </p>
      </div>
      <div class="ctxpool-head-actions">
        <button type="button" class="chip-toggle" data-pool-howto-toggle aria-expanded="${this.showHowTo ? "true" : "false"}" aria-pressed="${this.showHowTo ? "true" : "false"}">How It Works</button>
        <button type="button" class="btn-secondary btn-sm" data-pool-collapse aria-expanded="${this.collapsed ? "false" : "true"}">${this.collapsed ? "Expand" : "Collapse"}</button>
        <button type="button" class="btn-secondary btn-sm" data-pool-refresh ${refreshDisabled}>${renderPoolIcon("refresh", 14)} ${this.loading ? "Refreshing…" : "Refresh"}</button>
        <button type="button" class="btn-primary btn-sm" data-pool-build-pack ${packDisabled}>Build Context Pack</button>
        <button type="button" class="btn-secondary btn-sm" data-pool-prune-stale ${pruneDisabled}>Prune Stale (${staleCount})</button>
        <button type="button" class="btn-danger-outline btn-sm" data-pool-clear-open ${clearDisabled}>Clear Pool</button>
      </div>
    `;
  }

  private renderBanner(): void {
    const slot = this.sectionEl.querySelector<HTMLElement>("[data-pool-banner-slot]");
    if (!slot) return;

    if (this.data && this.errorMsg) {
      slot.innerHTML = `
        <div class="issue-row error ctxpool-banner" role="alert">
          <span class="ctxpool-banner-text">${renderPoolIcon("warning", 14)} Refresh failed: ${escHtml(this.errorMsg)}</span>
          <div class="ctxpool-banner-actions">
            <button type="button" class="btn-secondary btn-sm" data-pool-refresh>Retry</button>
            <button type="button" class="btn-secondary btn-sm" data-pool-dismiss-banner>Dismiss</button>
          </div>
        </div>
      `;
      return;
    }

    if (this.bannerMsg) {
      const cls =
        this.bannerMsg.kind === "error"
          ? "error"
          : this.bannerMsg.kind === "ok"
            ? "ok"
            : "info";
      const role = this.bannerMsg.kind === "error" ? "alert" : "status";
      slot.innerHTML = `
        <div class="issue-row ${cls} ctxpool-banner" role="${role}">
          <span class="ctxpool-banner-text">${escHtml(this.bannerMsg.text)}</span>
          <button type="button" class="btn-secondary btn-sm" data-pool-dismiss-banner aria-label="Dismiss status message">${renderPoolIcon("close", 13)}</button>
        </div>
      `;
      return;
    }

    slot.innerHTML = "";
  }

  private renderKpis(): void {
    const slot = this.sectionEl.querySelector<HTMLElement>("[data-pool-kpi-slot]");
    if (!slot) return;

    if (!this.data && this.loading) {
      slot.innerHTML = `
        <div class="ctxpool-status-box">
          <progress class="ctxpool-progress" aria-label="Loading shared context pool"></progress>
          <span>Loading shared workspace context pool…</span>
        </div>
      `;
      return;
    }

    if (!this.data && this.errorMsg) {
      slot.innerHTML = `
        <div class="issue-row error ctxpool-banner" role="alert">
          <span class="ctxpool-banner-text">Unable to load shared context pool: ${escHtml(this.errorMsg)}</span>
          <button type="button" class="btn-primary btn-sm" data-pool-refresh>Retry</button>
        </div>
      `;
      return;
    }

    if (!this.data) {
      slot.innerHTML = "";
      return;
    }

    const { counts, stats, hitRate, entries } = this.data;
    const staleTotal = counts.stale + counts.expired;
    const totalReads = stats.hits + stats.misses;
    const hitRatePct = totalReads > 0 ? `${Math.round(hitRate * 100)}%` : "—";
    const hitPillLabel = totalReads > 0 ? `${Math.round(hitRate * 100)}%` : "No reads";
    const freshTokensSum = entries
      .filter((e) => e.freshness === "fresh")
      .reduce((sum, e) => sum + e.tokenEstimate, 0);
    const freshnessPct =
      counts.total > 0 ? `${Math.round((counts.fresh / counts.total) * 100)}%` : "—";

    const agentInstruction = `Use context_pool { op: "pack", maxTokens: 4096 } before scanning 3+ files.`;
    const howToHtml = `
      <div class="pool-howto-panel" data-pool-howto-panel ${this.showHowTo ? "" : "hidden"}>
        <div class="pool-howto-head">
          <span class="subhead-label" style="color:var(--text-primary);">How Shared Context Pool Works &amp; How to Use It</span>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn-secondary btn-sm" data-pool-copy-snippet="${escHtml(agentInstruction)}">Copy Agent Instruction</button>
            <button type="button" class="btn-secondary btn-sm" data-pool-howto-hide>Hide Guide</button>
          </div>
        </div>
        <div class="pool-howto-steps">
          <div class="pool-step-card">
            <span class="pool-step-num">1 · Agents Publish Once (SHA-256 Tracked)</span>
            <p class="pool-step-desc">Agents save compact notes, symbol maps, and check results via <code>context_pool { op: "put" }</code> linked to source files. If a file changes on disk, the entry auto-flags as <strong>Stale</strong>.</p>
          </div>
          <div class="pool-step-card">
            <span class="pool-step-num">2 · Bundle a 4,096+ Token KV Prefix</span>
            <p class="pool-step-desc">Check fresh entries below and click <strong>Build Context Pack</strong>. Bundling <strong>&gt;= 4,096 tokens</strong> into a deterministic prefix unlocks automatic KV-cache reuse (~90% cheaper input tokens).</p>
          </div>
          <div class="pool-step-card">
            <span class="pool-step-num">3 · Paste into Chat or Auto-Pull via MCP</span>
            <p class="pool-step-desc">Click <strong>Copy Context Pack</strong> to paste into any new chat prompt, or let MCP agents pull it automatically. Run <strong>Prune Stale</strong> after big refactors so agents never read outdated notes.</p>
          </div>
        </div>
      </div>
    `;

    slot.innerHTML = `
      ${howToHtml}
      <div class="ctxpool-kpi-wrap">
        <div class="ctxpool-kpi-grid">
          <div class="kpi-card ctxpool-kpi-card">
            <div class="kpi-top">
              <span>Pool Entries</span>
              <span class="tag info">${counts.fresh} fresh</span>
            </div>
            <div class="kpi-val">${counts.total}</div>
            <div class="kpi-sub"><strong>${counts.stale} stale</strong> · ${counts.expired} exp · ${stats.puts} puts</div>
            <div class="kpi-target">Verified against disk via SHA-256 hash</div>
          </div>

          <div class="kpi-card ctxpool-kpi-card">
            <div class="kpi-top">
              <span>Reuse Hit Rate</span>
              <span class="tag ${totalReads > 0 ? "live" : "info"}">${totalReads > 0 ? '<span class="dot" aria-hidden="true"></span>' : ""}${escHtml(hitPillLabel)}</span>
            </div>
            <div class="kpi-val">${escHtml(hitRatePct)}</div>
            <div class="kpi-sub"><strong>${stats.hits} hits</strong> · ${stats.misses} misses across workers</div>
            <div class="kpi-target">Times agents reused pool instead of re-reading</div>
          </div>

          <div class="kpi-card ctxpool-kpi-card">
            <div class="kpi-top">
              <span>Tokens Saved</span>
              <span class="tag live"><span class="dot" aria-hidden="true"></span>${stats.packBuilds} packs</span>
            </div>
            <div class="kpi-val">${escHtml(fmtTokens(stats.estimatedTokensSaved))}</div>
            <div class="kpi-sub"><strong>${escHtml(fmtTokens(freshTokensSum))}</strong> fresh budget (${freshTokensSum >= 4096 ? "&gt;= 4k KV floor" : "&lt; 4k KV floor"})</div>
            <div class="kpi-target">Prompt reads avoided by sharing digests</div>
          </div>

          <div class="kpi-card ctxpool-kpi-card ${staleTotal > 0 ? "is-warn" : ""}">
            <div class="kpi-top">
              <span>Freshness Health</span>
              <span class="tag ${staleTotal > 0 ? "work" : "live"}"><span class="dot" aria-hidden="true"></span>${staleTotal} stale/exp</span>
            </div>
            <div class="kpi-val">${escHtml(freshnessPct)}</div>
            <div class="kpi-sub"><strong>${stats.staleInvalidations}</strong> auto-invalidations on file edit</div>
            <div class="kpi-target">Prune stale items to keep packs accurate</div>
          </div>
        </div>
      </div>
    `;
  }

  private renderFilterStrip(): void {
    const strip = this.sectionEl.querySelector<HTMLElement>("[data-pool-filter-strip]");
    if (!strip || !this.data) return;

    const counts = this.data.counts;
    const kinds = Array.from(
      new Set(this.data.entries.map((e) => String(e.kind)).filter(Boolean))
    ).sort();

    const freshnessButtons: Array<{ id: FreshnessFilter; label: string }> = [
      { id: "all", label: `All (${counts.total})` },
      { id: "fresh", label: `Fresh (${counts.fresh})` },
      { id: "stale", label: `Stale (${counts.stale})` },
      { id: "expired", label: `Expired (${counts.expired})` },
    ];

    strip.innerHTML = `
      <div class="seg-group" role="group" aria-label="Filter by freshness">
        ${freshnessButtons
          .map(
            (btn) => `
              <button
                type="button"
                class="seg-btn"
                data-pool-freshness="${btn.id}"
                aria-pressed="${this.freshnessFilter === btn.id ? "true" : "false"}"
              >${escHtml(btn.label)}</button>
            `
          )
          .join("")}
      </div>

      <div class="ctxpool-kind-pills" role="group" aria-label="Filter by entry kind">
        <button
          type="button"
          class="chip-toggle"
          data-pool-kind="all"
          aria-pressed="${this.kindFilter === "all" ? "true" : "false"}"
        >All kinds</button>
        ${kinds
          .map(
            (k) => `
              <button
                type="button"
                class="chip-toggle"
                data-pool-kind="${escHtml(k)}"
                aria-pressed="${this.kindFilter === k ? "true" : "false"}"
              >${escHtml(k)}</button>
            `
          )
          .join("")}
      </div>

      <button
        type="button"
        class="chip-toggle"
        data-pool-include-stale
        aria-pressed="${this.includeStale ? "true" : "false"}"
      >Include stale</button>
    `;
  }

  private setCopyFeedbackInPlace(
    btn: HTMLButtonElement,
    ok: boolean,
    fallbackOrig: string
  ): void {
    const orig = btn.dataset.origLabel || btn.textContent?.trim() || fallbackOrig;
    btn.dataset.origLabel = orig;
    btn.dataset.copied = ok ? "true" : "false";
    btn.textContent = ok ? "Copied ✓" : "Copy failed";
  }

  private restoreCopyButtonInPlace(btn: HTMLButtonElement, fallbackOrig: string): void {
    btn.dataset.copied = "false";
    btn.textContent = btn.dataset.origLabel || fallbackOrig;
  }

  private updateCopyButtonsBySelector(
    selector: string,
    ok: boolean,
    fallbackOrig: string
  ): void {
    this.sectionEl.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      this.setCopyFeedbackInPlace(btn, ok, fallbackOrig);
    });
    this.sheetDialog?.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      this.setCopyFeedbackInPlace(btn, ok, fallbackOrig);
    });
  }

  private restoreCopyButtonsBySelector(selector: string, fallbackOrig: string): void {
    this.sectionEl.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      this.restoreCopyButtonInPlace(btn, fallbackOrig);
    });
    this.sheetDialog?.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      this.restoreCopyButtonInPlace(btn, fallbackOrig);
    });
  }

  private syncSelectedRowInPlace(): void {
    this.sectionEl.querySelectorAll<HTMLElement>(".ctxpool-entry-row").forEach((row) => {
      const btn = row.querySelector<HTMLButtonElement>("[data-pool-select-key]");
      const isSelected = Boolean(btn && btn.dataset.poolSelectKey === this.selectedKey);
      row.setAttribute("data-selected", isSelected ? "true" : "false");
      btn?.setAttribute("aria-pressed", isSelected ? "true" : "false");
    });
  }

  private syncSelectionInPlace(): void {
    if (!this.data) return;
    const filtered = this.getFilteredEntries();
    const checkedEntries = this.data.entries.filter((e) => this.checkedKeys.has(e.key));
    const checkedTokens = checkedEntries.reduce((s, e) => s + e.tokenEstimate, 0);
    const visibleFresh = filtered.filter((e) => e.freshness === "fresh");
    const visibleFreshTokens = visibleFresh.reduce((s, e) => s + e.tokenEstimate, 0);

    const statusCopy =
      checkedEntries.length > 0
        ? `${checkedEntries.length} checked (~${fmtTokens(checkedTokens)} tok)`
        : `Auto-pack: ${visibleFresh.length} fresh ${visibleFresh.length === 1 ? "entry" : "entries"} (~${fmtTokens(visibleFreshTokens)} tok)`;

    const statusEl = this.sectionEl.querySelector<HTMLElement>("[data-pool-pack-status]");
    if (statusEl) statusEl.textContent = statusCopy;

    const clearBtn = this.sectionEl.querySelector<HTMLButtonElement>(
      "[data-pool-clear-selection]"
    );
    if (clearBtn) clearBtn.hidden = this.checkedKeys.size === 0;

    this.sectionEl
      .querySelectorAll<HTMLInputElement>("[data-pool-check-key]")
      .forEach((input) => {
        const key = input.dataset.poolCheckKey ?? "";
        input.checked = this.checkedKeys.has(key);
      });

    const toggleLabelUpdate = (root: ParentNode | null | undefined) => {
      root?.querySelectorAll<HTMLButtonElement>("[data-pool-toggle-check]").forEach((btn) => {
        const key = btn.dataset.poolToggleCheck ?? "";
        btn.textContent = this.checkedKeys.has(key) ? "✓ In Pack" : "+ Include in Pack";
      });
      const scopeEl = root?.querySelector<HTMLElement>("[data-pool-pack-scope]");
      if (scopeEl) {
        scopeEl.textContent =
          this.checkedKeys.size > 0
            ? `Using ${this.checkedKeys.size} checked ${this.checkedKeys.size === 1 ? "entry" : "entries"}`
            : `Using all visible fresh entries (${visibleFresh.length})`;
      }
    };
    toggleLabelUpdate(this.sectionEl);
    toggleLabelUpdate(this.sheetDialog);
    if (this.paneMode === "pack" && !this.packResult) {
      this.renderDetailPane();
      if (this.sheetDialog?.open) this.renderSheetBody();
    }
  }

  private renderDetailPane(): void {
    const pane = this.sectionEl.querySelector<HTMLElement>(".ctxpool-detail-pane");
    if (!pane) {
      this.renderWorkspace();
      return;
    }
    pane.innerHTML = this.renderInspectorContentHtml(false);
  }

  private renderWorkspace(): void {
    const slot = this.sectionEl.querySelector<HTMLElement>("[data-pool-workspace-slot]");
    if (!slot) return;
    const prevListScroll =
      slot.querySelector<HTMLElement>(".ctxpool-entry-list")?.scrollTop ?? 0;

    if (!this.data) {
      slot.innerHTML = "";
      return;
    }

    if (this.data.counts.total === 0) {
      const projArg = this.projectId ? `project: "${this.projectId}", ` : "";
      const snippet = `context_pool { op: "put", ${projArg}key: "arch/api-contract", kind: "architecture_note", title: "API & Schema Contract", summary: "..." }`;
      const copyLabel =
        this.copySnippetState === "copied"
          ? "Copied ✓"
          : this.copySnippetState === "error"
            ? "Copy failed"
            : "Copy";

      slot.innerHTML = `
        <div class="ctxpool-empty">
          <h3>No shared worker context entries yet</h3>
          <p>
            Agents write reusable architecture notes, symbol maps, file digests, and verified check results into
            <code>pipeline/context-pool.json</code> so parallel workers avoid re-scanning files and keep prompts inside the Smart Zone (&lt;= 40% context).
          </p>
          <div class="cmd-box">
            <div style="min-width:0;">
              <span class="cmd-box-label">Publish via Agent Studio MCP</span>
              <code class="cmd-box-code">${escHtml(snippet)}</code>
            </div>
            <button type="button" class="btn-secondary btn-sm" data-pool-copy-snippet="${escHtml(snippet)}">${copyLabel}</button>
          </div>
        </div>
      `;
      return;
    }

    const filtered = this.getFilteredEntries();
    if (filtered.length === 0) {
      slot.innerHTML = `
        <div class="ctxpool-empty">
          <p>No pool entries match your active filters.</p>
          <div class="ctxpool-empty-actions">
            <button type="button" class="btn-primary btn-sm" data-pool-reset-filters>Reset Filters</button>
            ${
              !this.includeStale
                ? `<button type="button" class="btn-secondary btn-sm" data-pool-include-stale>Include stale</button>`
                : ""
            }
          </div>
        </div>
      `;
      return;
    }

    this.ensureSelectedKey();

    const checkedEntries = this.data.entries.filter((e) => this.checkedKeys.has(e.key));
    const checkedTokens = checkedEntries.reduce((s, e) => s + e.tokenEstimate, 0);
    const visibleFresh = filtered.filter((e) => e.freshness === "fresh");
    const visibleFreshTokens = visibleFresh.reduce((s, e) => s + e.tokenEstimate, 0);

    const statusCopy =
      checkedEntries.length > 0
        ? `${checkedEntries.length} checked (~${fmtTokens(checkedTokens)} tok)`
        : `Auto-pack: ${visibleFresh.length} fresh ${visibleFresh.length === 1 ? "entry" : "entries"} (~${fmtTokens(visibleFreshTokens)} tok)`;

    const rowsHtml = filtered
      .map((e) => {
        const isSelected = e.key === this.selectedKey;
        const isChecked = this.checkedKeys.has(e.key);
        const visibleTags = e.tags.slice(0, 3);
        const overflowTags = e.tags.length - visibleTags.length;
        const showMetaRow3 = e.tags.length > 0 || Boolean(e.sprint) || Boolean(e.itemId);

        return `
          <li class="ctxpool-entry-row" data-freshness="${escHtml(e.freshness)}" data-selected="${isSelected ? "true" : "false"}">
            <label class="ctxpool-pack-check">
              <input type="checkbox" data-pool-check-key="${escHtml(e.key)}" ${isChecked ? "checked" : ""} />
              <span class="sr-only">Include ${escHtml(e.title)} in context pack</span>
            </label>
            <button
              type="button"
              class="ctxpool-entry-btn"
              data-pool-select-key="${escHtml(e.key)}"
              aria-pressed="${isSelected ? "true" : "false"}"
            >
              <div class="ctxpool-entry-top">
                <span class="ctxpool-entry-title">${escHtml(e.title)}</span>
                ${renderFreshnessPill(e.freshness)}
                <span class="tag think">${escHtml(e.kind)}</span>
              </div>
              <div class="ctxpool-entry-meta">
                <code class="ctxpool-entry-key">${escHtml(e.key)}</code>
                <span aria-hidden="true">·</span>
                <span>${escHtml(fmtTokens(e.tokenEstimate))} tok</span>
                <span aria-hidden="true">·</span>
                <span>${e.hitCount} ${e.hitCount === 1 ? "hit" : "hits"}</span>
                <span aria-hidden="true">·</span>
                <time datetime="${escHtml(e.updatedAt)}" title="${escHtml(e.updatedAt)}">${escHtml(fmtRelIso(e.updatedAt))}</time>
              </div>
              ${
                showMetaRow3
                  ? `
                    <div class="ctxpool-entry-tags">
                      ${e.sprint ? `<span class="tag info">${escHtml(e.sprint)}</span>` : ""}
                      ${e.itemId ? `<span class="tag">${escHtml(e.itemId)}</span>` : ""}
                      ${visibleTags.map((t) => `<span class="tag">${escHtml(t)}</span>`).join("")}
                      ${overflowTags > 0 ? `<span class="tag">+${overflowTags}</span>` : ""}
                    </div>
                  `
                  : ""
              }
            </button>
          </li>
        `;
      })
      .join("");

    slot.innerHTML = `
      <div class="ctxpool-workspace">
        <div class="ctxpool-list-pane">
          <div class="ctxpool-pack-bar">
            <span class="ctxpool-pack-status" data-pool-pack-status>${escHtml(statusCopy)}</span>
            <div class="ctxpool-pack-bar-actions">
              <button type="button" class="btn-secondary btn-sm" data-pool-select-fresh>Select Fresh</button>
              <button type="button" class="btn-secondary btn-sm" data-pool-clear-selection ${this.checkedKeys.size > 0 ? "" : "hidden"}>Clear</button>
            </div>
          </div>
          <span class="kbd-hint">Click entry to inspect · Check boxes to scope pack</span>
          <ul class="ctxpool-entry-list" aria-label="Context pool entries">
            ${rowsHtml}
          </ul>
        </div>

        <div class="ctxpool-detail-pane">
          ${this.renderInspectorContentHtml(false)}
        </div>
      </div>
    `;
    const nextList = slot.querySelector<HTMLElement>(".ctxpool-entry-list");
    if (nextList && prevListScroll > 0) {
      nextList.scrollTop = prevListScroll;
    }
  }

  private renderInspectorContentHtml(isDialog: boolean): string {
    const filtered = this.getFilteredEntries();
    const selectedEntry =
      (this.selectedKey
        ? filtered.find((e) => e.key === this.selectedKey) ??
          this.data?.entries.find((e) => e.key === this.selectedKey)
        : undefined) ?? filtered[0];

    const headSwitchHtml = `
      <div class="ctxpool-detail-head">
        <div class="seg-group" role="group" aria-label="Inspector mode">
          <button
            type="button"
            class="seg-btn"
            data-pool-pane-mode="detail"
            aria-pressed="${this.paneMode === "detail" ? "true" : "false"}"
          >Entry Detail</button>
          <button
            type="button"
            class="seg-btn"
            data-pool-pane-mode="pack"
            aria-pressed="${this.paneMode === "pack" ? "true" : "false"}"
          >Context Pack${this.packResult ? " ✓" : ""}</button>
        </div>
      </div>
    `;

    if (this.paneMode === "pack") {
      return `${headSwitchHtml}${this.renderPackPaneHtml(isDialog)}`;
    }

    if (!selectedEntry) {
      return `
        ${headSwitchHtml}
        <div class="ctxpool-detail-empty">Select a context pool entry to inspect its summary, metadata, and referenced files.</div>
      `;
    }

    const headingTag = isDialog ? "h2" : "h3";
    const isChecked = this.checkedKeys.has(selectedEntry.key);
    const stalePathSet = new Set(selectedEntry.stalePaths ?? []);
    const copyKeyLabel =
      this.copyKeyState === selectedEntry.key
        ? "Copied ✓"
        : this.copyKeyState === "__err__"
          ? "Copy failed"
          : "Copy Key";

    const freshnessExplainText =
      selectedEntry.freshness === "fresh"
        ? "SHA-256 hash matches source files on disk — safe to include in Context Packs."
        : selectedEntry.freshnessReason ||
          "Source file was edited since capture — prune or re-publish before building a pack.";
    const freshnessExplainCls =
      selectedEntry.freshness === "expired"
        ? "is-err"
        : selectedEntry.freshness === "stale"
          ? "is-warn"
          : "";
    const freshnessNoteHtml = `<div class="ctxpool-freshness-explain ${freshnessExplainCls}" role="status">${escHtml(freshnessExplainText)}</div>`;
    const mcpGetSnippet = `context_pool { op: "get", key: "${selectedEntry.key}" }`;

    const scopeStr =
      [selectedEntry.sprint, selectedEntry.itemId].filter(Boolean).join(" · ") || "—";

    const filesHtml =
      selectedEntry.files.length > 0
        ? `
          <div class="ctxpool-detail-section">
            <span class="ctxpool-section-label">Referenced Files (${selectedEntry.files.length})</span>
            <ul class="ctxpool-file-list">
              ${selectedEntry.files
                .map((ref) => {
                  const isFileStale = stalePathSet.has(ref.path);
                  const sizeLabel = fmtBytes(ref.size);
                  return `
                    <li class="ctxpool-file-item ${isFileStale ? "is-stale" : ""}">
                      <code class="ctxpool-file-path">${escHtml(ref.path)}</code>
                      <span class="ctxpool-file-meta">
                        ${sizeLabel ? `<span>${escHtml(sizeLabel)}</span>` : ""}
                        ${isFileStale ? `<span class="tag work"><span class="dot" aria-hidden="true"></span>stale</span>` : ""}
                      </span>
                    </li>
                  `;
                })
                .join("")}
            </ul>
          </div>
        `
        : "";

    const tagsHtml =
      selectedEntry.tags.length > 0
        ? `
          <div class="ctxpool-detail-section">
            <span class="ctxpool-section-label">Tags</span>
            <ul class="ctxpool-chip-list">
              ${selectedEntry.tags.map((t) => `<li><span class="tag">${escHtml(t)}</span></li>`).join("")}
            </ul>
          </div>
        `
        : "";

    return `
      ${headSwitchHtml}
      <div class="ctxpool-detail-title-block">
        <div class="ctxpool-detail-title-row">
          <${headingTag} class="ctxpool-detail-title">${escHtml(selectedEntry.title)}</${headingTag}>
          ${renderFreshnessPill(selectedEntry.freshness)}
          <span class="tag think">${escHtml(selectedEntry.kind)}</span>
        </div>
        <div class="ctxpool-detail-key-row">
          <code class="ctxpool-entry-key">${escHtml(selectedEntry.key)}</code>
        </div>
      </div>

      ${freshnessNoteHtml}

      <div class="ctxpool-meta-grid">
        <div class="mini-stat">
          <span>Token Estimate</span>
          <b>~${escHtml(fmtTokens(selectedEntry.tokenEstimate))} tok${
            selectedEntry.savedTokensPerHit > 0
              ? ` · saves ~${escHtml(fmtTokens(selectedEntry.savedTokensPerHit))}/hit`
              : ""
          }</b>
        </div>
        <div class="mini-stat">
          <span>Hit Count</span>
          <b>${selectedEntry.hitCount}</b>
        </div>
        <div class="mini-stat">
          <span>Created By</span>
          <b>${escHtml(formatCreatedBy(selectedEntry.createdBy))}</b>
        </div>
        <div class="mini-stat">
          <span>Sprint / Item</span>
          <b>${escHtml(scopeStr)}</b>
        </div>
        <div class="mini-stat">
          <span>Updated</span>
          <b><time datetime="${escHtml(selectedEntry.updatedAt)}" title="${escHtml(selectedEntry.updatedAt)}">${escHtml(fmtRelIso(selectedEntry.updatedAt))} (${escHtml(fmtClock(selectedEntry.updatedAt))})</time></b>
        </div>
        <div class="mini-stat">
          <span>Expires</span>
          <b>${
            selectedEntry.expiresAt
              ? `<time datetime="${escHtml(selectedEntry.expiresAt)}" title="${escHtml(selectedEntry.expiresAt)}">${escHtml(fmtRelIso(selectedEntry.expiresAt))}</time>`
              : "No expiry"
          }</b>
        </div>
      </div>

      <div class="ctxpool-detail-section">
        <span class="ctxpool-section-label">Summary</span>
        <p class="ctxpool-detail-summary">${escHtml(selectedEntry.summary)}</p>
      </div>

      ${tagsHtml}
      ${filesHtml}

      <div class="ctxpool-detail-actions">
        <button type="button" class="btn-secondary btn-sm" data-pool-toggle-check="${escHtml(selectedEntry.key)}">${isChecked ? "✓ In Pack" : "+ Include in Pack"}</button>
        <button type="button" class="btn-secondary btn-sm" data-pool-copy-snippet="${escHtml(mcpGetSnippet)}">Copy MCP Get</button>
        <button type="button" class="btn-secondary btn-sm" data-pool-copy-key="${escHtml(selectedEntry.key)}">${copyKeyLabel}</button>
        <button type="button" class="btn-danger-outline btn-sm" data-pool-invalidate-key="${escHtml(selectedEntry.key)}" ${this.mutating ? "disabled" : ""}>Invalidate Entry</button>
        <button type="button" class="btn-primary btn-sm" data-pool-pane-mode="pack">Open Pack Builder →</button>
      </div>
    `;
  }

  private renderPackPaneHtml(isDialog: boolean): string {
    const selectId = isDialog ? "ctxpool-sheet-max-tokens" : "ctxpool-max-tokens";
    const filtered = this.getFilteredEntries();
    const visibleFresh = filtered.filter((e) => e.freshness === "fresh");
    const visibleFreshCount = visibleFresh.length;
    const checkedFresh = (this.data?.entries ?? []).filter(
      (e) => this.checkedKeys.has(e.key) && e.freshness === "fresh"
    );
    const activeForFloor = checkedFresh.length > 0 ? checkedFresh : visibleFresh;
    const tokSum = this.packResult
      ? this.packResult.tokenEstimate
      : activeForFloor.reduce((sum, e) => sum + e.tokenEstimate, 0);
    const kvRatio = Math.min(100, Math.round((tokSum / 4096) * 100));
    const kvReady = this.packResult ? this.packResult.meetsGeminiImplicitCacheFloor : tokSum >= 4096;

    const kvMeterHtml = `
      <div class="kv-meter-box">
        <div class="kv-meter-head">
          <strong>${kvReady ? "KV Prompt Cache Ready (&gt;= 4,096 tok)" : "Below 4,096 tok KV Cache Floor"}</strong>
          <span class="mono" style="color:${kvReady ? "var(--accent-text)" : "var(--status-work-fg)"};">${escHtml(fmtTokens(tokSum))} / 4.1k tok (${kvRatio}%)</span>
        </div>
        <div class="kv-meter-track" aria-hidden="true"><div class="kv-meter-fill ${kvReady ? "" : "is-below"}" style="width:${kvRatio}%;"></div></div>
        <span class="kv-meter-note">${kvReady ? "Deterministic prefix hits implicit KV cache (~90% input discount across repeated turns)." : `Select ${escHtml(fmtTokens(Math.max(1, 4096 - tokSum)))} more tokens on the left to unlock automatic KV caching.`}</span>
      </div>
    `;

    const useGuideHtml = `
      <div class="pool-use-grid">
        <div class="pool-use-card"><strong>Option A · Manual Paste</strong>Click <em>Copy Context Pack</em> and paste at the top of any new AI chat so the model skips re-reading files.</div>
        <div class="pool-use-card"><strong>Option B · Agent Auto-Load</strong>Agents call <code>context_pool { op: "pack" }</code> before multi-file tasks to inject fresh notes automatically.</div>
      </div>
    `;

    const scopeSummary =
      this.checkedKeys.size > 0
        ? `Using ${this.checkedKeys.size} checked ${this.checkedKeys.size === 1 ? "entry" : "entries"}`
        : `Using all visible fresh entries (${visibleFreshCount})`;

    const optionsHtml = PACK_BUDGET_OPTIONS.map(
      (opt) =>
        `<option value="${opt.value}" ${this.maxTokens === opt.value ? "selected" : ""}>${escHtml(opt.label)}</option>`
    ).join("");

    const controlsHtml = `
      <div class="ctxpool-pack-controls">
        <span class="ctxpool-pack-scope" data-pool-pack-scope>${escHtml(scopeSummary)}</span>
        <div class="ctxpool-pack-control-row">
          <label for="${selectId}" class="ctxpool-budget-label">Budget</label>
          <select id="${selectId}" class="ctxpool-budget-select" data-pool-max-tokens>
            ${optionsHtml}
          </select>
          <button
            type="button"
            class="btn-primary btn-sm"
            data-pool-run-pack
            ${this.packLoading || this.mutating ? "disabled" : ""}
          >${this.packLoading ? "Building…" : "Build Pack"}</button>
        </div>
      </div>
    `;

    const errorHtml = this.packError
      ? `<div class="issue-row error" role="alert">${escHtml(this.packError)}</div>`
      : "";

    if (!this.packResult) {
      return `
        ${kvMeterHtml}
        ${controlsHtml}
        ${errorHtml}
        ${useGuideHtml}
        <div class="ctxpool-pack-empty">
          <p>
            Generates a deterministic, KV-cache-aligned Markdown prefix sorted by kind stability
            (<code>architecture_note</code> → <code>fact</code> → <code>symbol_map</code> → <code>file_digest</code> → <code>check_result</code>)
            with a stable <code>sha256</code> digest and zero timestamps or hit counts.
          </p>
          <button
            type="button"
            class="btn-primary btn-sm"
            data-pool-run-pack
            ${this.packLoading || this.mutating ? "disabled" : ""}
          >${this.packLoading ? "Generating…" : "Generate Context Pack"}</button>
        </div>
      `;
    }

    const pack = this.packResult;
    const copyLabel =
      this.copyPackState === "copied"
        ? "Copied ✓"
        : this.copyPackState === "error"
          ? "Copy failed"
          : "Copy Context Pack";

    const skippedHtml =
      pack.skippedStaleKeys.length > 0
        ? `<div class="issue-row" role="status">Skipped stale/expired: ${escHtml(pack.skippedStaleKeys.join(", "))}</div>`
        : "";
    const omittedHtml =
      pack.omittedOverBudgetKeys.length > 0
        ? `<div class="issue-row info" role="status">Omitted over ${pack.maxTokens.toLocaleString()} tok budget: ${escHtml(pack.omittedOverBudgetKeys.join(", "))}</div>`
        : "";

    return `
      ${kvMeterHtml}
      ${controlsHtml}
      ${errorHtml}
      <div class="ctxpool-pack-metrics">
        <code class="tag info" title="SHA-256: ${escHtml(pack.sha256)}">sha256:${escHtml(pack.sha256.slice(0, 8))}</code>
        <span class="tag live"><span class="dot" aria-hidden="true"></span>${escHtml(fmtTokens(pack.tokenEstimate))} tok</span>
        <span class="tag">${pack.entryCount} ${pack.entryCount === 1 ? "entry" : "entries"}</span>
        ${
          pack.meetsGeminiImplicitCacheFloor
            ? `<span class="tag live" title="Meets Gemini 4 4,096-token implicit KV-cache floor"><span class="dot" aria-hidden="true"></span>&gt;= 4k KV-ready</span>`
            : `<span class="tag work" title="Below Gemini 4 4,096-token implicit KV-cache floor"><span class="dot" aria-hidden="true"></span>&lt; 4k KV floor</span>`
        }
        <button type="button" class="btn-primary btn-sm ctxpool-copy-pack-btn" data-pool-copy-pack data-copied="${this.copyPackState === "copied" ? "true" : "false"}">${copyLabel}</button>
      </div>
      ${useGuideHtml}
      ${skippedHtml}
      ${omittedHtml}
      <pre class="diff-pre ctxpool-pack-pre" role="region" tabindex="0" aria-label="Generated context pack markdown">${escHtml(pack.packMarkdown)}</pre>
    `;
  }

  private getSheetTitle(): string {
    const filtered = this.getFilteredEntries();
    const selectedEntry = this.selectedKey
      ? filtered.find((e) => e.key === this.selectedKey) ??
        this.data?.entries.find((e) => e.key === this.selectedKey)
      : undefined;

    return this.paneMode === "pack"
      ? "Context Pack Builder"
      : selectedEntry
        ? trunc(selectedEntry.title, 44)
        : "Context Pool Inspector";
  }

  private renderSheetBodyHtml(): string {
    const errHtml = this.sheetError
      ? `<div class="issue-row error ctxpool-banner" role="alert">
           <span class="ctxpool-banner-text">${escHtml(this.sheetError)}</span>
           <button type="button" class="btn-secondary btn-sm" data-pool-sheet-dismiss-err aria-label="Dismiss error">${renderPoolIcon("close", 13)}</button>
         </div>`
      : "";
    return `${errHtml}${this.renderInspectorContentHtml(true)}`;
  }

  private renderSheetBody(): void {
    const dlg = this.sheetDialog;
    if (!dlg) return;
    const titleEl = dlg.querySelector<HTMLElement>("#ctxpoolSheetTitle");
    const liveEl = dlg.querySelector<HTMLElement>("[data-pool-sheet-live]");
    const bodyEl = dlg.querySelector<HTMLElement>(".ctxpool-sheet-body");
    if (!titleEl || !bodyEl) {
      this.renderSheetDialog();
      return;
    }
    titleEl.textContent = this.getSheetTitle();
    if (liveEl) liveEl.textContent = this.liveAnnouncement;
    bodyEl.innerHTML = this.renderSheetBodyHtml();
  }

  private renderSheetDialog(): void {
    const dlg = this.sheetDialog;
    if (!dlg) return;

    dlg.innerHTML = `
      <div class="sheet-handle" aria-hidden="true"></div>
      <div class="sheet-head">
        <h1 id="ctxpoolSheetTitle">${escHtml(this.getSheetTitle())}</h1>
        <button type="button" class="sheet-close" data-pool-sheet-close autofocus aria-label="Close context pool inspector">${renderPoolIcon("close", 15)}</button>
      </div>
      <div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-pool-sheet-live>${escHtml(this.liveAnnouncement)}</div>
      <div class="sheet-body ctxpool-sheet-body">
        ${this.renderSheetBodyHtml()}
      </div>
    `;
  }
}
