import type {
  AgentNodeSnapshot,
  NormalizedEvent,
  PendingHumanPrompt,
  SessionUsageSummary,
} from "../types.js";
import {
  getAgentContextStats,
  synthesizeSessionUsage,
  type AgentContextStats,
} from "../state/snapshot.js";
import {
  buildSessionCompletionReport,
  filterAndSortUsageAgents,
  formatSessionCompletionMarkdown,
  isSessionCompletedForReport,
  type SessionCompletionReport,
  type UsageSortBy,
  type UsageStatusFilter,
  type UsageZoneFilter,
} from "../state/usageReport.js";
import {
  copyTextSafe,
  escHtml,
  fmtContextWindow,
  fmtTokens,
  fmtUsd,
  formatActorName,
  getContextZone,
  getStatusStyle,
  trunc,
} from "../utils.js";

const MODEL_COLORS = [
  "#a855f7",
  "#06b6d4",
  "#10b981",
  "#f59e0b",
  "#38bdf8",
  "#ec4899",
  "#818cf8",
];

function modelSwatchColor(idx: number): string {
  return MODEL_COLORS[idx % MODEL_COLORS.length] ?? "#06b6d4";
}

function formatContextSummaryTitle(stats: AgentContextStats): string {
  const nomLabel = fmtContextWindow(stats.nominalContextWindow);
  if (stats.hasReservedCap) {
    const effLabel = fmtContextWindow(stats.contextWindow);
    return `${fmtTokens(stats.contextTokens)} / ${nomLabel} (${stats.nominalContextPercent.toFixed(1)}%) · ${effLabel} usable · ${fmtTokens(stats.reservedTokens)} reserved (${stats.contextPercent.toFixed(1)}% of usable)`;
  }
  return stats.nominalContextWindow > 0
    ? `${fmtTokens(stats.contextTokens)} / ${nomLabel} (${stats.nominalContextPercent.toFixed(1)}% of ${stats.nominalContextWindow.toLocaleString()} tokens)`
    : "Unknown context window";
}

function usageSourceBadge(src: "exact" | "estimated" | "mixed"): {
  label: string;
  cls: string;
} {
  if (src === "exact") return { label: "Exact", cls: "ok" };
  if (src === "mixed") return { label: "Mixed", cls: "dispatch" };
  return { label: "~Est.", cls: "tool" };
}

function sortSubtitle(sortBy: UsageSortBy): string {
  switch (sortBy) {
    case "total":
      return "sorted by total tokens";
    case "fresh":
      return "sorted by fresh tokens";
    case "cost":
      return "sorted by cost";
    case "name":
      return "sorted by name";
    default:
      return "Main first · sorted by context %";
  }
}

export interface UsageDashboardRenderOptions {
  agents: AgentNodeSnapshot[];
  sessionUsage?: SessionUsageSummary;
  labelMap?: Map<string, string>;
  selectedAgentId?: string | null;
  onSelectAgent?: (agentId: string) => void;
  onHighlightAgent?: (agentId: string | null) => void;
  sessionId?: string;
  events?: NormalizedEvent[];
  pendingPrompts?: PendingHumanPrompt[];
  sessionCompleted?: boolean;
  isAtTail?: boolean;
}

type FocusRestoreTarget =
  | {
      kind: "search";
      start: number | null;
      end: number | null;
      direction: "forward" | "backward" | "none" | null;
    }
  | { kind: "selector"; selector: string; fallbackSelector?: string };

const STATUS_FILTER_OPTIONS: Array<{ id: UsageStatusFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "done", label: "Done" },
  { id: "blocked", label: "Blocked" },
  { id: "idle", label: "Idle" },
];

const ZONE_FILTER_OPTIONS: Array<{ id: Exclude<UsageZoneFilter, "all">; label: string }> = [
  { id: "smart", label: "Smart ≤40%" },
  { id: "drift", label: "Drift 40–70%" },
  { id: "compact", label: "Compact >70%" },
];

export class UsageDashboard {
  private container: HTMLElement;
  private showTokenHelp = false;
  private lastOpts: UsageDashboardRenderOptions | null = null;

  private sortBy: UsageSortBy = "context";
  private statusFilter: UsageStatusFilter = "all";
  private zoneFilter: UsageZoneFilter = "all";
  private modelFilter = "all";
  private searchQuery = "";
  private lastSessionId: string | undefined = undefined;
  private isComposingSearch = false;

  private reportExpandedBySession = new Map<string, boolean>();
  private lastReportMarkdown = "";
  private pendingScrollAgentId: string | null = null;

  private copyFeedbackTimer: number | null = null;
  private copyFeedbackState: { ok: boolean; text: string } | null = null;
  private lastCopyAnnouncement = "";

  constructor(container: HTMLElement) {
    this.container = container;

    this.container.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;

      const helpBtn = target.closest<HTMLButtonElement>("[data-usage-toggle-help]");
      if (helpBtn) {
        this.showTokenHelp = !this.showTokenHelp;
        if (this.lastOpts) {
          this.render(this.lastOpts);
          this.container
            .querySelector<HTMLButtonElement>("[data-usage-toggle-help]")
            ?.focus({ preventScroll: true });
        }
        return;
      }

      const reportToggleBtn = target.closest<HTMLButtonElement>("[data-usage-report-toggle]");
      if (reportToggleBtn) {
        const key = this.getSessionKey(this.lastOpts?.sessionId);
        const currentlyExpanded =
          reportToggleBtn.getAttribute("aria-expanded") === "true";
        this.reportExpandedBySession.set(key, !currentlyExpanded);
        if (this.lastOpts) {
          this.render(this.lastOpts);
          this.container
            .querySelector<HTMLButtonElement>("[data-usage-report-toggle]")
            ?.focus({ preventScroll: true });
        }
        return;
      }

      const copyReportBtn = target.closest<HTMLButtonElement>("[data-usage-copy-report]");
      if (copyReportBtn) {
        void this.handleCopyReport(copyReportBtn);
        return;
      }

      const statusBtn = target.closest<HTMLButtonElement>("[data-usage-status]");
      if (statusBtn) {
        const nextStatus = statusBtn.dataset.usageStatus as UsageStatusFilter | undefined;
        if (nextStatus) {
          this.statusFilter = nextStatus;
          if (this.lastOpts) this.render(this.lastOpts);
        }
        return;
      }

      const zoneBtn = target.closest<HTMLButtonElement>("[data-usage-zone]");
      if (zoneBtn) {
        const nextZone = zoneBtn.dataset.usageZone as Exclude<UsageZoneFilter, "all"> | undefined;
        if (nextZone) {
          this.zoneFilter = this.zoneFilter === nextZone ? "all" : nextZone;
          if (this.lastOpts) this.render(this.lastOpts);
        }
        return;
      }

      const clearBtn = target.closest<HTMLButtonElement>("[data-usage-clear-filters]");
      if (clearBtn) {
        this.resetFilters();
        if (this.lastOpts) {
          this.render(this.lastOpts);
          this.container
            .querySelector<HTMLInputElement>("[data-usage-search]")
            ?.focus({ preventScroll: true });
        }
        return;
      }

      const agentBtn = target.closest<HTMLButtonElement>("[data-usage-agent-id]");
      if (agentBtn) {
        const aid = agentBtn.dataset.usageAgentId;
        if (!aid) return;
        const nextId = this.lastOpts?.selectedAgentId === aid ? null : aid;
        const fromAuxiliaryTarget = !agentBtn.classList.contains("usage-agent-card");
        this.pendingScrollAgentId = fromAuxiliaryTarget && nextId ? nextId : null;
        this.lastOpts?.onHighlightAgent?.(nextId);
      }
    });

    this.container.addEventListener("compositionstart", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target?.matches("[data-usage-search]")) {
        this.isComposingSearch = true;
      }
    });

    this.container.addEventListener("compositionend", (ev) => {
      const target = ev.target as HTMLInputElement | null;
      if (target?.matches("[data-usage-search]")) {
        this.isComposingSearch = false;
        this.searchQuery = target.value;
        if (this.lastOpts) this.render(this.lastOpts);
      }
    });

    this.container.addEventListener("input", (ev) => {
      const target = ev.target as HTMLInputElement | null;
      if (!target?.matches("[data-usage-search]")) return;
      if (this.isComposingSearch || (ev as InputEvent).isComposing) return;
      this.searchQuery = target.value;
      if (this.lastOpts) this.render(this.lastOpts);
    });

    this.container.addEventListener("search", (ev) => {
      const target = ev.target as HTMLInputElement | null;
      if (!target?.matches("[data-usage-search]")) return;
      if (this.searchQuery !== target.value) {
        this.searchQuery = target.value;
        if (this.lastOpts) this.render(this.lastOpts);
      }
    });

    this.container.addEventListener("change", (ev) => {
      const target = ev.target as HTMLSelectElement | null;
      if (!target) return;
      if (target.matches("[data-usage-sort]")) {
        this.sortBy = (target.value as UsageSortBy) || "context";
        if (this.lastOpts) this.render(this.lastOpts);
      } else if (target.matches("[data-usage-model]")) {
        this.modelFilter = target.value || "all";
        if (this.lastOpts) this.render(this.lastOpts);
      }
    });

    this.container.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.tagName === "SELECT") return;
      if (target.matches("[data-usage-search]")) {
        const input = target as HTMLInputElement;
        if (input.value) return;
      }
      if (this.lastOpts?.selectedAgentId) {
        ev.preventDefault();
        ev.stopPropagation();
        this.pendingScrollAgentId = null;
        this.lastOpts.onHighlightAgent?.(null);
      }
    });
  }

  private getSessionKey(sessionId?: string): string {
    return sessionId && sessionId.trim() ? sessionId.trim() : "__default__";
  }

  private resetFilters(): void {
    this.sortBy = "context";
    this.statusFilter = "all";
    this.zoneFilter = "all";
    this.modelFilter = "all";
    this.searchQuery = "";
  }

  private isReportExpandedByDefault(): boolean {
    const width = this.container.clientWidth;
    if (width > 0 && width < 460) return false;
    if (typeof window !== "undefined") {
      if (window.matchMedia?.("(max-width: 639px)")?.matches) return false;
      if (width === 0 && window.innerWidth > 0 && window.innerWidth < 640) return false;
    }
    return true;
  }

  private applyCopyFeedbackDom(btn: HTMLButtonElement): void {
    const wrap = btn.closest(".usage-report-copy-wrap");
    const statusEl = wrap?.querySelector<HTMLElement>("[data-usage-copy-status]");
    const st = this.copyFeedbackState;
    if (!st) {
      btn.removeAttribute("data-copied");
      btn.removeAttribute("data-failed");
      btn.classList.remove("copied");
      if (statusEl) {
        statusEl.textContent = "";
        statusEl.removeAttribute("data-status-kind");
      }
      return;
    }
    btn.toggleAttribute("data-copied", st.ok);
    btn.toggleAttribute("data-failed", !st.ok);
    btn.classList.toggle("copied", st.ok);
    if (statusEl) {
      statusEl.setAttribute("data-status-kind", st.ok ? "ok" : "err");
      statusEl.textContent = "";
      window.requestAnimationFrame(() => {
        if (document.contains(statusEl) && this.copyFeedbackState) {
          statusEl.textContent = this.copyFeedbackState.text;
        }
      });
    }
  }

  private async handleCopyReport(btn: HTMLButtonElement): Promise<void> {
    if (!this.lastReportMarkdown) return;
    const ok = await copyTextSafe(this.lastReportMarkdown);
    let msg = ok ? "Copied ✓" : "Copy failed";
    if (msg === this.lastCopyAnnouncement) {
      msg += "\u00A0";
    }
    this.lastCopyAnnouncement = msg.trimEnd();

    if (this.copyFeedbackTimer !== null) {
      window.clearTimeout(this.copyFeedbackTimer);
      this.copyFeedbackTimer = null;
    }
    this.copyFeedbackState = { ok, text: msg };
    this.applyCopyFeedbackDom(btn);

    this.copyFeedbackTimer = window.setTimeout(() => {
      this.copyFeedbackTimer = null;
      this.copyFeedbackState = null;
      const currentBtn = this.container.querySelector<HTMLButtonElement>(
        "[data-usage-copy-report]"
      );
      if (currentBtn) this.applyCopyFeedbackDom(currentBtn);
    }, 2000);
  }

  private captureFocusTarget(): FocusRestoreTarget | null {
    const activeEl = document.activeElement as HTMLElement | null;
    if (!activeEl || !this.container.contains(activeEl)) return null;

    if (activeEl.matches("[data-usage-search]")) {
      const input = activeEl as HTMLInputElement;
      return {
        kind: "search",
        start: input.selectionStart,
        end: input.selectionEnd,
        direction: input.selectionDirection,
      };
    }
    if (activeEl.matches("[data-usage-sort]")) {
      return { kind: "selector", selector: "[data-usage-sort]" };
    }
    if (activeEl.matches("[data-usage-model]")) {
      return { kind: "selector", selector: "[data-usage-model]" };
    }
    if (activeEl.matches("[data-usage-status]")) {
      const val = activeEl.dataset.usageStatus ?? "";
      return {
        kind: "selector",
        selector: `[data-usage-status="${CSS.escape(val)}"]`,
      };
    }
    if (activeEl.matches("[data-usage-zone]")) {
      const val = activeEl.dataset.usageZone ?? "";
      return {
        kind: "selector",
        selector: `[data-usage-zone="${CSS.escape(val)}"]`,
      };
    }
    if (activeEl.matches("[data-usage-clear-filters]")) {
      return {
        kind: "selector",
        selector: "[data-usage-clear-filters]",
        fallbackSelector: "[data-usage-search]",
      };
    }
    if (activeEl.matches("[data-usage-toggle-help]")) {
      return { kind: "selector", selector: "[data-usage-toggle-help]" };
    }
    if (activeEl.matches("[data-usage-report-toggle]")) {
      return { kind: "selector", selector: "[data-usage-report-toggle]" };
    }
    if (activeEl.matches("[data-usage-copy-report]")) {
      return { kind: "selector", selector: "[data-usage-copy-report]" };
    }
    if (activeEl.dataset.usageAgentId) {
      const aid = CSS.escape(activeEl.dataset.usageAgentId);
      const cls = activeEl.classList.contains("sz-marker")
        ? ".sz-marker"
        : activeEl.classList.contains("sz-summary-pill")
          ? ".sz-summary-pill"
          : activeEl.classList.contains("usage-report-chip")
            ? ".usage-report-chip"
            : ".usage-agent-card";
      return {
        kind: "selector",
        selector: `${cls}[data-usage-agent-id="${aid}"]`,
      };
    }
    return null;
  }

  private restoreFocusTarget(target: FocusRestoreTarget | null): void {
    if (!target) return;
    if (target.kind === "search") {
      const input = this.container.querySelector<HTMLInputElement>("[data-usage-search]");
      if (!input) return;
      input.focus({ preventScroll: true });
      if (target.start !== null && target.end !== null) {
        try {
          input.setSelectionRange(
            target.start,
            target.end,
            target.direction ?? "none"
          );
        } catch {
          // Ignore selection range errors on unsupported input types
        }
      }
      return;
    }
    const el =
      this.container.querySelector<HTMLElement>(target.selector) ??
      (target.fallbackSelector
        ? this.container.querySelector<HTMLElement>(target.fallbackSelector)
        : null);
    el?.focus({ preventScroll: true });
  }

  private renderCompletionReportHtml(
    report: SessionCompletionReport,
    isExpanded: boolean,
    selectedAgentId?: string | null
  ): string {
    const copyState = this.copyFeedbackState;
    const copyAttrs = copyState
      ? copyState.ok
        ? `data-copied`
        : `data-failed`
      : "";
    const copyClass = copyState?.ok ? "copied" : "";
    const copyStatusKindAttr = copyState
      ? `data-status-kind="${copyState.ok ? "ok" : "err"}"`
      : "";
    const copyStatusText = copyState ? escHtml(copyState.text) : "";

    const modelsSummaryHtml =
      report.models.length > 0
        ? report.models
            .map((m) => {
              const costPart =
                typeof m.costUsd === "number" && m.costUsd > 0
                  ? ` · ${escHtml(fmtUsd(m.costUsd))}`
                  : "";
              return `<div class="usage-report-row"><span class="usage-report-key">${escHtml(trunc(m.model, 28))}</span><span class="usage-report-val">${m.agentCount}a · ${fmtTokens(m.totalTokens)} (${m.sharePercent.toFixed(0)}%)${costPart}</span></div>`;
            })
            .join("")
        : `<div class="usage-report-row"><span class="muted">No model telemetry recorded</span></div>`;

    const contributorsHtml =
      report.contributors.length > 0
        ? report.contributors
            .map((c) => {
              const isSelected = selectedAgentId === c.agentId;
              return `
                <button
                  type="button"
                  class="usage-report-chip ${isSelected ? "selected" : ""}"
                  data-usage-agent-id="${escHtml(c.agentId)}"
                  aria-pressed="${isSelected ? "true" : "false"}"
                >
                  <span class="usage-report-chip-k">${escHtml(c.label)}:</span>
                  <strong>${escHtml(c.agentName)}</strong>
                  <span class="usage-report-chip-v">${escHtml(c.valueLabel)}</span>
                </button>
              `;
            })
            .join("")
        : `<span class="muted">No contributors</span>`;

    return `
      <section class="usage-section-card usage-report-card" aria-label="Session completion report">
        <div class="usage-report-head">
          <button
            type="button"
            class="usage-report-toggle"
            data-usage-report-toggle
            aria-expanded="${isExpanded ? "true" : "false"}"
            aria-controls="usage-report-body"
          >
            <span class="usage-report-chevron" aria-hidden="true">${isExpanded ? "▾" : "▸"}</span>
            <span class="pill ${report.hasBlocked ? "blocker" : "complete"}">${escHtml(report.statusLabel)}</span>
            <span class="usage-report-meta muted">${escHtml(report.durationLabel)} · ${report.turns} ${report.turns === 1 ? "turn" : "turns"} · ${report.totalTools} ${report.totalTools === 1 ? "tool" : "tools"}</span>
          </button>
          <div class="usage-report-copy-wrap">
            <button
              type="button"
              class="copy-btn usage-report-copy-btn ${copyClass}"
              data-usage-copy-report
              ${copyAttrs}
            >Copy Report</button>
            <span class="usage-copy-status" role="status" data-usage-copy-status ${copyStatusKindAttr}>${copyStatusText}</span>
          </div>
        </div>

        <div id="usage-report-body" class="usage-report-body" ${isExpanded ? "" : "hidden"}>
          <div class="usage-report-grid">
            <div class="usage-report-block">
              <div class="usage-report-block-title">Cost &amp; Breakdown</div>
              <div class="usage-report-row">
                <span class="usage-report-key">Total Est.</span>
                <span class="usage-report-val"><strong>${escHtml(report.costLabel)}</strong> <span class="muted">(${escHtml(report.usageSourceLabel)})</span></span>
              </div>
              ${modelsSummaryHtml}
            </div>

            <div class="usage-report-block">
              <div class="usage-report-block-title">Token Efficiency</div>
              <div class="usage-report-row">
                <span class="usage-report-key">Fresh vs Cached</span>
                <span class="usage-report-val"><strong>${fmtTokens(report.freshTokens)}</strong> fresh · ${fmtTokens(report.cachedTokens)} cached</span>
              </div>
              <div class="usage-report-row">
                <span class="usage-report-key">Cache Hit</span>
                <span class="usage-report-val"><strong>${report.cacheHitPercent}%</strong> of ${fmtTokens(report.totalTokens)} total</span>
              </div>
              <div class="usage-report-row">
                <span class="usage-report-key">In / Out Split</span>
                <span class="usage-report-val">${fmtTokens(report.inputTokens)} in · ${fmtTokens(report.outputTokens)} out</span>
              </div>
            </div>

            <div class="usage-report-block">
              <div class="usage-report-block-title">Context Health</div>
              ${
                report.mainContext
                  ? `<div class="usage-report-row">
                      <span class="usage-report-key">Main (${escHtml(report.mainContext.agentName)})</span>
                      <span class="usage-report-val">${escHtml(report.mainContext.summaryText)} <span class="zone-pill zone-${report.mainContext.zoneCssClass}">${escHtml(report.mainContext.zoneLabel)}</span></span>
                    </div>`
                  : ""
              }
              ${
                report.peakContext
                  ? `<div class="usage-report-row">
                      <span class="usage-report-key">Peak (${escHtml(report.peakContext.agentName)})</span>
                      <span class="usage-report-val">${escHtml(report.peakContext.summaryText)} <span class="zone-pill zone-${report.peakContext.zoneCssClass}">${escHtml(report.peakContext.zoneLabel)}</span></span>
                    </div>`
                  : ""
              }
              <div class="usage-report-row">
                <span class="usage-report-key">Smart Zone</span>
                <span class="usage-report-val">${escHtml(report.smartZone.summaryText)}</span>
              </div>
            </div>

            <div class="usage-report-block">
              <div class="usage-report-block-title">Agents &amp; Activity</div>
              <div class="usage-report-row">
                <span class="usage-report-key">Agents (${report.agentCounts.total})</span>
                <span class="usage-report-val">${report.agentCounts.done} Done · ${report.agentCounts.blocked} Blocked · ${report.agentCounts.idle} Idle</span>
              </div>
              <div class="usage-report-row">
                <span class="usage-report-key">Models Active</span>
                <span class="usage-report-val">${report.models.length}</span>
              </div>
              <div class="usage-report-row">
                <span class="usage-report-key">Flow</span>
                <span class="usage-report-val">${report.turns} ${report.turns === 1 ? "turn" : "turns"} · ${report.totalTools} ${report.totalTools === 1 ? "tool" : "tools"}</span>
              </div>
            </div>
          </div>

          <div class="usage-report-contributors">
            <span class="usage-report-contrib-label">Top Contributors</span>
            <div class="usage-report-chips" role="group" aria-label="Top session contributors">
              ${contributorsHtml}
            </div>
          </div>
        </div>
      </section>
    `;
  }

  public render(opts: UsageDashboardRenderOptions): void {
    this.lastOpts = opts;
    if (
      opts.sessionId &&
      this.lastSessionId &&
      opts.sessionId !== this.lastSessionId
    ) {
      this.resetFilters();
      this.pendingScrollAgentId = null;
      this.lastReportMarkdown = "";
    }
    if (opts.sessionId) {
      this.lastSessionId = opts.sessionId;
    }

    const prevScrollTop = this.container.scrollTop;
    const focusTarget = this.captureFocusTarget();

    const aiAgents = opts.agents.filter(
      (a) => (a.nodeType ?? "agent") === "agent" && a.id !== "ext:human"
    );
    if (aiAgents.length === 0) {
      this.lastReportMarkdown = "";
      this.pendingScrollAgentId = null;
      this.container.innerHTML = `<div class="empty-state">No agent token usage recorded for this session yet.</div>`;
      return;
    }

    const summary = opts.sessionUsage ?? synthesizeSessionUsage(aiAgents);
    if (
      this.modelFilter !== "all" &&
      (summary.models.length <= 1 ||
        !summary.models.some((m) => m.model === this.modelFilter))
    ) {
      this.modelFilter = "all";
    }

    const freshTokens = summary.inputTokens + summary.outputTokens;
    const cachePct =
      summary.totalTokens > 0
        ? Math.round((summary.cachedTokens / summary.totalTokens) * 100)
        : 0;
    const srcBadge = usageSourceBadge(summary.usageSource);

    const statsById = new Map<string, AgentContextStats>();
    for (const a of aiAgents) {
      statsById.set(a.id, getAgentContextStats(a));
    }
    const getStats = (a: AgentNodeSnapshot): AgentContextStats =>
      statsById.get(a.id) ?? getAgentContextStats(a);

    const rootAgent =
      aiAgents.find((a) => a.id === "root" || !a.parentAgentId) ?? null;

    const byContextDesc = [...aiAgents].sort((a, b) => {
      const sa = getStats(a);
      const sb = getStats(b);
      return (
        sb.contextPercent - sa.contextPercent ||
        sb.contextTokens - sa.contextTokens ||
        (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0)
      );
    });

    const peakAgent =
      (summary.peakContextAgentId
        ? aiAgents.find((a) => a.id === summary.peakContextAgentId)
        : undefined) ?? byContextDesc[0];
    const peakStats = peakAgent ? getStats(peakAgent) : null;
    const peakZone = getContextZone(
      peakStats ? peakStats.contextPercent : summary.peakContextPercent
    );
    const peakAgentLabel = peakAgent
      ? formatActorName(peakAgent.id, opts.labelMap, peakAgent.label)
      : "—";

    const rootStats = rootAgent ? getStats(rootAgent) : null;
    const rootLabel = rootAgent
      ? formatActorName(rootAgent.id, opts.labelMap, rootAgent.label)
      : null;

    const peakSubagent = rootAgent
      ? byContextDesc.find((a) => a.id !== rootAgent.id) ?? null
      : null;
    const peakSubStats = peakSubagent ? getStats(peakSubagent) : null;
    const peakSubZone = peakSubStats
      ? getContextZone(peakSubStats.contextPercent)
      : null;
    const peakSubLabel = peakSubagent
      ? formatActorName(peakSubagent.id, opts.labelMap, peakSubagent.label)
      : null;
    const showPeakSubLine = Boolean(
      rootAgent &&
        rootStats &&
        peakSubagent &&
        peakSubStats &&
        peakSubStats.contextTokens > 0 &&
        (peakSubStats.contextPercent > rootStats.contextPercent ||
          (peakSubStats.contextPercent === rootStats.contextPercent &&
            peakSubStats.contextTokens > rootStats.contextTokens))
    );

    const kpi2IsMain = Boolean(rootAgent && rootStats);
    const kpi2Stats = rootStats ?? peakStats;
    const kpi2Zone = kpi2Stats ? getContextZone(kpi2Stats.contextPercent) : peakZone;
    const kpi2Pct = kpi2Stats
      ? kpi2Stats.nominalContextPercent
      : summary.peakContextPercent;
    const kpi2Label = rootLabel ?? peakAgentLabel;
    const kpi2Title = kpi2Stats ? formatContextSummaryTitle(kpi2Stats) : "";

    const totalTools = aiAgents.reduce((s, a) => s + (a.toolCalls || 0), 0);
    const costStr = fmtUsd(summary.costUsd);
    const avgTokPerTool =
      totalTools > 0 ? `${fmtTokens(summary.totalTokens / totalTools)} / tool` : "0 tools";

    // Filter & sort agent list while keeping KPIs and Smart Zone session-wide
    const {
      agents: filteredSortedAgents,
      matchingIds,
      hasActiveFilters,
    } = filterAndSortUsageAgents(aiAgents, {
      sortBy: this.sortBy,
      statusFilter: this.statusFilter,
      zoneFilter: this.zoneFilter,
      modelFilter: this.modelFilter,
      searchQuery: this.searchQuery,
      labelMap: opts.labelMap,
      statsById,
    });

    const maxAgentTokens = Math.max(
      1,
      ...aiAgents.map((a) => a.usage?.totalTokens ?? 0)
    );

    const smartZoneCount = aiAgents.filter(
      (a) => getStats(a).contextPercent <= 40
    ).length;

    const barRefStats = rootStats?.hasReservedCap
      ? rootStats
      : peakStats?.hasReservedCap
        ? peakStats
        : rootStats ?? peakStats;
    const barReservedPct = barRefStats?.hasReservedCap
      ? barRefStats.reservedPercent
      : 0;
    const barUsableRatio = (100 - barReservedPct) / 100;
    const tick40Left = 40 * barUsableRatio;
    const tick55Left = 55 * barUsableRatio;
    const tick70Left = 70 * barUsableRatio;
    const driftBandWidth = 30 * barUsableRatio;
    const compactBandWidth = 30 * barUsableRatio;
    const peakPctClamped = peakStats
      ? Math.max(
          0,
          Math.min(100 - barReservedPct, peakStats.contextPercent * barUsableRatio)
        )
      : Math.max(0, Math.min(100, summary.peakContextPercent * barUsableRatio));

    // Completion Report (when session is complete at live tail)
    const showCompletionReport = isSessionCompletedForReport({
      agents: aiAgents,
      events: opts.events ?? [],
      pendingPrompts: opts.pendingPrompts ?? [],
      sessionCompleted: opts.sessionCompleted,
      isAtTail: opts.isAtTail,
    });

    let completionReportHtml = "";
    if (showCompletionReport) {
      const report = buildSessionCompletionReport({
        sessionId: opts.sessionId,
        agents: aiAgents,
        events: opts.events ?? [],
        sessionUsage: summary,
        labelMap: opts.labelMap,
        statsById,
      });
      this.lastReportMarkdown = formatSessionCompletionMarkdown(report);
      const sessionKey = this.getSessionKey(opts.sessionId);
      const savedExpanded = this.reportExpandedBySession.get(sessionKey);
      const isExpanded =
        savedExpanded !== undefined
          ? savedExpanded
          : this.isReportExpandedByDefault();
      completionReportHtml = this.renderCompletionReportHtml(
        report,
        isExpanded,
        opts.selectedAgentId
      );
    } else {
      this.lastReportMarkdown = "";
    }

    const modelBarHtml =
      summary.models.length > 0
        ? `
          <section class="usage-section-card" aria-label="Model token distribution">
            <div class="usage-section-head">
              <span class="usage-section-title">Model Distribution</span>
              <span class="muted">${summary.models.length} ${summary.models.length === 1 ? "model" : "models"}</span>
            </div>
            <div class="model-dist-bar" role="img" aria-label="Token share by model">
              ${summary.models
                .map((m, i) => {
                  const pct = Math.max(2, Math.min(100, m.sharePercent));
                  return `<span class="model-dist-seg" style="width:${pct.toFixed(1)}%;background:${modelSwatchColor(i)}" title="${escHtml(m.model)}: ${fmtTokens(m.totalTokens)} (${m.sharePercent.toFixed(1)}%)"></span>`;
                })
                .join("")}
            </div>
            <div class="model-legend">
              ${summary.models
                .map(
                  (m, i) => `
                    <span class="model-legend-item">
                      <i class="sw" style="background:${modelSwatchColor(i)}" aria-hidden="true"></i>
                      <strong>${escHtml(trunc(m.model, 28))}</strong>
                      <span class="muted">· ${m.agentCount}a · ${fmtTokens(m.totalTokens)} (${m.sharePercent.toFixed(0)}%)</span>
                    </span>
                  `
                )
                .join("")}
            </div>
          </section>
        `
        : "";

    const markerItems = aiAgents
      .map((a) => {
        const st = getStats(a);
        const isMain = rootAgent ? a.id === rootAgent.id : false;
        const rawBarPct = Math.max(
          0,
          Math.min(100 - barReservedPct, st.contextPercent * barUsableRatio)
        );
        const leftPct = Math.max(1.5, Math.min(98.5 - barReservedPct, rawBarPct));
        return { agent: a, stats: st, isMain, leftPct };
      })
      .sort(
        (a, b) =>
          a.leftPct - b.leftPct || (a.isMain === b.isMain ? 0 : a.isMain ? -1 : 1)
      );

    let currentLane = 0;
    const agentMarkersHtml = markerItems
      .map((m, idx) => {
        const closePrev = idx > 0 && m.leftPct - markerItems[idx - 1]!.leftPct < 4;
        const closeNext =
          idx < markerItems.length - 1 &&
          markerItems[idx + 1]!.leftPct - m.leftPct < 4;
        let laneClass = "";
        if (closePrev || closeNext) {
          currentLane = closePrev ? 1 - currentLane : 0;
          laneClass = currentLane === 0 ? "sz-lane-top" : "sz-lane-bot";
        } else {
          currentLane = 0;
        }
        const zone = getContextZone(m.stats.contextPercent);
        const name = formatActorName(m.agent.id, opts.labelMap, m.agent.label);
        const isPeak = m.agent.id === peakAgent?.id;
        const isSelected = opts.selectedAgentId === m.agent.id;
        const isDimmed = hasActiveFilters && !matchingIds.has(m.agent.id);
        const pctLabel = m.stats.nominalContextPercent.toFixed(1);
        const usableHint = m.stats.hasReservedCap
          ? ` (${m.stats.contextPercent.toFixed(1)}% usable)`
          : "";
        return `<button
          type="button"
          class="sz-marker sz-${zone.cssClass} ${m.isMain ? "is-main" : ""} ${isPeak ? "is-peak" : ""} ${isSelected ? "is-selected" : ""} ${isDimmed ? "is-dimmed" : ""} ${laneClass}"
          style="left:${m.leftPct.toFixed(1)}%"
          data-usage-agent-id="${escHtml(m.agent.id)}"
          aria-pressed="${isSelected ? "true" : "false"}"
          aria-label="${escHtml(`${name}${m.isMain ? " (Main)" : ""}: ${pctLabel}% context${usableHint} (${zone.label})`)}"
          title="${escHtml(`${name}${m.isMain ? " (Main)" : ""}: ${pctLabel}%${usableHint} (${zone.label})`)}"
        ></button>`;
      })
      .join("");

    const summaryPillsHtml = (() => {
      const pills: string[] = [];
      if (rootAgent && rootStats && rootLabel) {
        const mainZone = getContextZone(rootStats.contextPercent);
        const mainSel = opts.selectedAgentId === rootAgent.id;
        pills.push(`
          <button
            type="button"
            class="sz-summary-pill ${mainSel ? "selected" : ""}"
            data-usage-agent-id="${escHtml(rootAgent.id)}"
            aria-pressed="${mainSel ? "true" : "false"}"
          >
            <i class="sz-pill-shape is-main sz-${mainZone.cssClass}" aria-hidden="true"></i>
            <span>Main: <strong>${escHtml(rootLabel)}</strong> ${rootStats.nominalContextPercent.toFixed(1)}%</span>
          </button>
        `);
      }
      if (peakAgent && peakStats && peakAgent.id !== rootAgent?.id) {
        const peakSel = opts.selectedAgentId === peakAgent.id;
        pills.push(`
          <button
            type="button"
            class="sz-summary-pill ${peakSel ? "selected" : ""}"
            data-usage-agent-id="${escHtml(peakAgent.id)}"
            aria-pressed="${peakSel ? "true" : "false"}"
          >
            <i class="sz-pill-shape sz-${peakZone.cssClass}" aria-hidden="true"></i>
            <span>Peak: <strong>${escHtml(peakAgentLabel)}</strong> ${peakStats.nominalContextPercent.toFixed(1)}%</span>
          </button>
        `);
      }
      return pills.length > 0
        ? `<div class="sz-summary-pills" role="group" aria-label="Quick highlight key context agents">${pills.join("")}</div>`
        : "";
    })();

    const modelFilterHtml =
      summary.models.length > 1
        ? `
          <select class="usage-model-select" data-usage-model aria-label="Filter by model">
            <option value="all" ${this.modelFilter === "all" ? "selected" : ""}>All models (${summary.models.length})</option>
            ${summary.models
              .map(
                (m) =>
                  `<option value="${escHtml(m.model)}" ${this.modelFilter === m.model ? "selected" : ""}>${escHtml(trunc(m.model, 28))} (${m.agentCount})</option>`
              )
              .join("")}
          </select>
        `
        : "";

    const toolbarHtml = `
      <div class="usage-toolbar" aria-label="Filter and sort per-agent usage">
        <div class="usage-toolbar-top">
          <input
            type="search"
            class="usage-search-input"
            data-usage-search
            placeholder="Filter agents or models…"
            aria-label="Filter agents by name, ID, role, or model"
            value="${escHtml(this.searchQuery)}"
          />
          <select class="usage-sort-select" data-usage-sort aria-label="Sort agents">
            <option value="context" ${this.sortBy === "context" ? "selected" : ""}>Sort: Context %</option>
            <option value="total" ${this.sortBy === "total" ? "selected" : ""}>Sort: Total Tokens</option>
            <option value="fresh" ${this.sortBy === "fresh" ? "selected" : ""}>Sort: Fresh Tokens</option>
            <option value="cost" ${this.sortBy === "cost" ? "selected" : ""}>Sort: Cost</option>
            <option value="name" ${this.sortBy === "name" ? "selected" : ""}>Sort: Name</option>
          </select>
          ${modelFilterHtml}
        </div>
        <div class="usage-filter-chips" role="group" aria-label="Filter agents by status and context zone">
          ${STATUS_FILTER_OPTIONS.map(
            (opt) => `
              <button
                type="button"
                class="filter-chip usage-filter-chip"
                data-usage-status="${opt.id}"
                aria-pressed="${this.statusFilter === opt.id ? "true" : "false"}"
              >${escHtml(opt.label)}</button>
            `
          ).join("")}
          <span class="usage-chip-sep" role="separator" aria-orientation="vertical"></span>
          ${ZONE_FILTER_OPTIONS.map(
            (opt) => `
              <button
                type="button"
                class="filter-chip usage-filter-chip"
                data-usage-zone="${opt.id}"
                aria-pressed="${this.zoneFilter === opt.id ? "true" : "false"}"
              >${escHtml(opt.label)}</button>
            `
          ).join("")}
          ${
            hasActiveFilters
              ? `<button type="button" class="usage-clear-btn" data-usage-clear-filters>Clear</button>`
              : ""
          }
        </div>
      </div>
    `;

    const agentCardsHtml =
      filteredSortedAgents.length === 0
        ? `
          <div class="usage-filter-empty" role="status">
            <span>No agents match the active filters.</span>
            <button type="button" class="btn-secondary btn-sm usage-filter-empty-btn" data-usage-clear-filters>Reset Filters</button>
          </div>
        `
        : filteredSortedAgents
            .map((a) => {
              const u = a.usage;
              const name = formatActorName(a.id, opts.labelMap, a.label);
              const isMain = rootAgent ? a.id === rootAgent.id : false;
              const st = getStatusStyle(a.status);
              const modelName = u?.model || a.model || "Unknown";
              const total = u?.totalTokens ?? 0;
              const input = u?.inputTokens ?? 0;
              const output = u?.outputTokens ?? 0;
              const cached = u?.cachedTokens ?? 0;
              const fresh = input + output;
              const agentCachePct = total > 0 ? Math.round((cached / total) * 100) : 0;

              const ctxStats = getStats(a);
              const zone = getContextZone(ctxStats.contextPercent);
              const usableRatio = (100 - ctxStats.reservedPercent) / 100;
              const fillPct = Math.max(
                0,
                Math.min(
                  100,
                  ctxStats.hasReservedCap
                    ? ctxStats.contextPercent * usableRatio
                    : ctxStats.contextPercent
                )
              );
              const nomLabel = fmtContextWindow(ctxStats.nominalContextWindow);
              const effLabel = fmtContextWindow(ctxStats.contextWindow);
              const ctxTitle = formatContextSummaryTitle(ctxStats);

              const relScale = maxAgentTokens > 0 ? (total / maxAgentTokens) * 100 : 0;
              const tokDenom = Math.max(1, input + output + cached);
              const inW = (input / tokDenom) * relScale;
              const outW = (output / tokDenom) * relScale;
              const cacheW = (cached / tokDenom) * relScale;
              const isSelected = opts.selectedAgentId === a.id;
              const barAriaLabel = `${name} tokens: ${fmtTokens(fresh)} fresh (${fmtTokens(input)} in, ${fmtTokens(output)} out), ${fmtTokens(cached)} cached (${agentCachePct}%), ${fmtTokens(total)} total`;
              const ctxAriaValueText = ctxStats.hasReservedCap
                ? `${ctxStats.nominalContextPercent.toFixed(1)}% of ${nomLabel} (${ctxStats.contextPercent.toFixed(1)}% of ${effLabel} usable; ${zone.label}; handoff advisory at 55%, compact at 70%)`
                : `${ctxStats.nominalContextPercent.toFixed(1)}% (${zone.label}; handoff advisory at 55%, compact at 70%)`;

              return `
                <button
                  type="button"
                  class="usage-agent-card ${isSelected ? "selected" : ""}"
                  data-usage-agent-id="${escHtml(a.id)}"
                  aria-pressed="${isSelected ? "true" : "false"}"
                >
                  <div class="usage-agent-top">
                    <div class="usage-agent-ident">
                      <strong class="usage-agent-name">${escHtml(name)}</strong>
                      ${isMain ? `<span class="usage-main-badge">Main</span>` : ""}
                      <span class="s-status ${st.cssClass}">${st.label}</span>
                    </div>
                    <div class="usage-agent-metrics">
                      <strong class="usage-agent-total">${fmtTokens(fresh)} fresh</strong>
                      <span class="usage-agent-cum muted">${fmtTokens(total)} tot</span>
                    </div>
                  </div>

                  <div class="usage-model-row">
                    <span class="usage-model-pill" title="Model (${escHtml(u?.modelSource ?? "unknown")})">${escHtml(trunc(modelName, 34))}</span>
                    ${
                      u?.usageSource === "estimated"
                        ? `<span class="pill tool">~Est.</span>`
                        : `<span class="pill ok">Exact</span>`
                    }
                    ${
                      u?.costUsd
                        ? `<span class="usage-cost-chip">${escHtml(fmtUsd(u.costUsd))}</span>`
                        : ""
                    }
                  </div>

                  <div class="usage-bar-group">
                    <div class="tok-stack-track" role="img" aria-label="${escHtml(barAriaLabel)}">
                      ${inW > 0 ? `<span class="tok-seg tok-in" style="width:${inW.toFixed(1)}%"></span>` : ""}
                      ${outW > 0 ? `<span class="tok-seg tok-out" style="width:${outW.toFixed(1)}%"></span>` : ""}
                      ${cacheW > 0 ? `<span class="tok-seg tok-cache" style="width:${cacheW.toFixed(1)}%"></span>` : ""}
                    </div>
                    <div class="tok-chip-legend">
                      <span><i class="sw sw-in" aria-hidden="true"></i>In ${fmtTokens(input)}</span>
                      <span><i class="sw sw-out" aria-hidden="true"></i>Out ${fmtTokens(output)}</span>
                      <span><i class="sw sw-cache" aria-hidden="true"></i>Cache ${fmtTokens(cached)} (${agentCachePct}%)</span>
                    </div>
                  </div>

                  <div class="ctx-meter-group">
                    <div class="ctx-meter-head">
                      <span class="muted" title="${escHtml(ctxTitle)}">Context ${fmtTokens(ctxStats.contextTokens)} / ${escHtml(nomLabel)} · <b>${ctxStats.nominalContextPercent.toFixed(1)}%</b>${ctxStats.hasReservedCap ? ` <span class="ctx-eff-hint">(${escHtml(effLabel)} usable · ${fmtTokens(ctxStats.reservedTokens)} reserved)</span>` : ""}</span>
                      <span class="zone-pill zone-${zone.cssClass}">${escHtml(zone.label)}</span>
                    </div>
                    <div
                      class="ctx-meter-track"
                      role="progressbar"
                      aria-label="${escHtml(name)} context window fill"
                      aria-valuemin="0"
                      aria-valuemax="100"
                      aria-valuenow="${Math.round(ctxStats.nominalContextPercent)}"
                      aria-valuetext="${escHtml(ctxAriaValueText)}"
                    >
                      <span class="ctx-smart-tint" style="width:${(40 * usableRatio).toFixed(2)}%" aria-hidden="true"></span>
                      <span class="ctx-meter-fill ctx-${zone.cssClass}" style="width:${fillPct.toFixed(1)}%"></span>
                      <span class="ctx-bound-tick tick-40" style="left:${(40 * usableRatio).toFixed(2)}%" title="Smart Zone limit (40% usable)" aria-hidden="true"></span>
                      <span class="ctx-bound-tick tick-55" style="left:${(55 * usableRatio).toFixed(2)}%" title="Handoff advisory (55% usable)" aria-hidden="true"></span>
                      <span class="ctx-bound-tick tick-70" style="left:${(70 * usableRatio).toFixed(2)}%" title="Compact threshold (70% usable)" aria-hidden="true"></span>
                      ${
                        ctxStats.hasReservedCap
                          ? `<span class="ctx-reserved-cap" style="width:${ctxStats.reservedPercent.toFixed(2)}%" title="${escHtml(`Reserved for response: ${fmtTokens(ctxStats.reservedTokens)} (${effLabel} usable of ${nomLabel})`)}" aria-hidden="true"></span>`
                          : ""
                      }
                    </div>
                  </div>
                </button>
              `;
            })
            .join("");

    const tokenExplainHtml = this.showTokenHelp
      ? `<div id="usage-token-explain" class="usage-explain-note" role="note"><strong>Tokens:</strong> Fresh (In + Out) are newly processed; Cached are prompt-cache re-reads summed across turns (so cumulative totals can exceed a single context window).<br /><strong>Context %:</strong> Primary % matches the full window (e.g. <code>29.9k / 1M</code>). When a model reserves output capacity (hatched cap), <em>Usable %</em> excludes those reserved tokens and drives Smart Zone thresholds (<code>&le;40%</code> Smart Zone, <code>55%</code> Handoff, <code>&gt;70%</code> Compact).</div>`
      : "";

    const modelsSummaryText =
      summary.models.length > 0
        ? summary.models
            .slice(0, 2)
            .map((m) => m.model)
            .join(" · ") +
          (summary.models.length > 2 ? ` +${summary.models.length - 2}` : "")
        : "Unknown";

    const countLabel = hasActiveFilters
      ? `${filteredSortedAgents.length} / ${aiAgents.length}`
      : `${aiAgents.length}`;

    this.container.innerHTML = `
      <div class="usage-dashboard">
        <section class="usage-kpi-strip" aria-label="Session token and context KPIs">
          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Fresh Tokens</span>
              <span class="usage-kpi-actions">
                <span class="pill ${srcBadge.cls}">${srcBadge.label}</span>
                <button
                  type="button"
                  class="usage-info-btn"
                  data-usage-toggle-help
                  aria-expanded="${this.showTokenHelp ? "true" : "false"}"
                  aria-controls="usage-token-explain"
                  aria-label="Explain token metrics and context percentages"
                >?</button>
              </span>
            </div>
            <div class="usage-kpi-val">
              <b>${fmtTokens(freshTokens)}</b>
              <span class="usage-kpi-tot muted">/ ${fmtTokens(summary.totalTokens)} tot</span>
            </div>
            <small class="muted usage-kpi-meta">In ${fmtTokens(summary.inputTokens)} · Out ${fmtTokens(summary.outputTokens)} · Cache ${fmtTokens(summary.cachedTokens)} (${cachePct}%)</small>
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>${kpi2IsMain ? "Main Context" : "Peak Context"}</span>
              <span class="zone-pill zone-${kpi2Zone.cssClass}">${escHtml(kpi2Zone.label)}</span>
            </div>
            <div class="usage-kpi-val">
              <b class="kpi-${kpi2Zone.cssClass}">${kpi2Pct.toFixed(1)}%</b>
              ${kpi2Stats && kpi2Stats.nominalContextWindow > 0 ? `<span class="usage-kpi-tot muted" title="${escHtml(kpi2Title)}">${fmtTokens(kpi2Stats.contextTokens)} / ${escHtml(fmtContextWindow(kpi2Stats.nominalContextWindow))}</span>` : ""}
            </div>
            <small class="muted" title="${escHtml(kpi2Title || kpi2Label)}">${kpi2IsMain ? escHtml(kpi2Label) : `Peak: ${escHtml(kpi2Label)}`}${kpi2Stats?.hasReservedCap ? ` · ${escHtml(fmtContextWindow(kpi2Stats.contextWindow))} usable` : ""}</small>
            ${
              showPeakSubLine && peakSubLabel && peakSubStats && peakSubZone
                ? `<small class="usage-kpi-subpeak kpi-sub-${peakSubZone.cssClass}" title="${escHtml(formatContextSummaryTitle(peakSubStats))}">Peak subagent: ${escHtml(peakSubLabel)} (${peakSubStats.nominalContextPercent.toFixed(1)}%)</small>`
                : ""
            }
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Models Active</span>
            </div>
            <b>${summary.models.length}</b>
            <small class="muted">${escHtml(modelsSummaryText)}</small>
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Agents &amp; Flow</span>
            </div>
            <b>${aiAgents.length}a · ${totalTools}t</b>
            <small class="muted">${escHtml(costStr ? `${costStr} est.` : avgTokPerTool)}</small>
          </div>
        </section>

        ${tokenExplainHtml}

        ${completionReportHtml}

        <section class="usage-section-card smart-zone-card" aria-label="Context Smart Zone window">
          <div class="usage-section-head">
            <span class="usage-section-title">Context Smart Zone Window</span>
            <span class="muted">${smartZoneCount}/${aiAgents.length} in Smart Zone</span>
          </div>

          <div class="smart-zone-track" role="group" aria-label="Context Smart Zone bar: peak ${(peakStats?.contextPercent ?? summary.peakContextPercent).toFixed(1)}% usable; thresholds at 40% Smart Zone, 55% Handoff, 70% Compact">
            <span class="sz-band sz-band-smart" style="left:0%;width:${tick40Left.toFixed(2)}%" aria-hidden="true"></span>
            <span class="sz-band sz-band-drift" style="left:${tick40Left.toFixed(2)}%;width:${driftBandWidth.toFixed(2)}%" aria-hidden="true"></span>
            <span class="sz-band sz-band-compact ${barReservedPct > 0 ? "has-reserved" : ""}" style="left:${tick70Left.toFixed(2)}%;width:${compactBandWidth.toFixed(2)}%" aria-hidden="true"></span>
            ${
              barReservedPct > 0 && barRefStats
                ? `<span class="ctx-reserved-cap is-sz" style="width:${barReservedPct.toFixed(2)}%" title="${escHtml(`Reserved for response: ${fmtTokens(barRefStats.reservedTokens)} (${fmtContextWindow(barRefStats.contextWindow)} usable of ${fmtContextWindow(barRefStats.nominalContextWindow)})`)}" aria-hidden="true"></span>`
                : ""
            }
            <span class="sz-peak-fill ctx-${peakZone.cssClass}" style="width:${peakPctClamped.toFixed(1)}%" aria-hidden="true"></span>
            <span class="sz-thresh tick-40" style="left:${tick40Left.toFixed(2)}%" aria-hidden="true"><em>40%</em></span>
            <span class="sz-thresh tick-55" style="left:${tick55Left.toFixed(2)}%" aria-hidden="true"><em>55%</em></span>
            <span class="sz-thresh tick-70" style="left:${tick70Left.toFixed(2)}%" aria-hidden="true"><em>70%</em></span>
            ${agentMarkersHtml}
          </div>

          ${summaryPillsHtml}

          <div class="sz-legend">
            <span><i class="sw" style="background:#10b981" aria-hidden="true"></i>Smart Zone ≤40%</span>
            <span><i class="sw" style="background:#f59e0b" aria-hidden="true"></i>Drift 40–70%</span>
            <span><i class="sw sw-handoff" aria-hidden="true"></i>Handoff 55%</span>
            <span><i class="sw" style="background:#ef4444" aria-hidden="true"></i>Compact &gt;70%</span>
            ${
              barReservedPct > 0 && barRefStats
                ? `<span><i class="sw sw-reserved" aria-hidden="true"></i>Reserved (${fmtTokens(barRefStats.reservedTokens)})</span>`
                : ""
            }
          </div>
        </section>

        ${modelBarHtml}

        <section class="usage-agents-section" aria-label="Per-agent token and context breakdown">
          <div class="usage-section-head">
            <span class="usage-section-title">Per-Agent Usage (${countLabel})</span>
            <span class="muted">${escHtml(sortSubtitle(this.sortBy))}</span>
          </div>
          ${toolbarHtml}
          <div class="usage-agents-list">
            ${agentCardsHtml}
          </div>
        </section>
      </div>
    `;

    if (prevScrollTop > 0) {
      this.container.scrollTop = prevScrollTop;
    }

    this.restoreFocusTarget(focusTarget);

    if (
      this.pendingScrollAgentId &&
      opts.selectedAgentId === this.pendingScrollAgentId
    ) {
      const targetId = this.pendingScrollAgentId;
      this.pendingScrollAgentId = null;
      const card = this.container.querySelector<HTMLElement>(
        `.usage-agent-card.selected[data-usage-agent-id="${CSS.escape(targetId)}"]`
      );
      if (card) {
        const reduced =
          window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
        card.scrollIntoView({
          block: "nearest",
          behavior: reduced ? "auto" : "smooth",
        });
      }
    } else if (!opts.selectedAgentId) {
      this.pendingScrollAgentId = null;
    }
  }
}
