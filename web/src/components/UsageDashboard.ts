import { fetchUsageBreakdown } from "../api.js";
import type {
  AgentBreakdownEntry,
  AgentNodeSnapshot,
  CategoryUsageBucket,
  EfficiencyInsight,
  ModelTier,
  ModelUsageBucket,
  NormalizedEvent,
  PendingHumanPrompt,
  SessionUsageBreakdown,
  SessionUsageSummary,
  TierUsageBucket,
  UsageBreakdownResponse,
  UsageBreakdownWindow,
  WorkCategoryId,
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

const WORK_CATEGORY_LABELS: Record<WorkCategoryId, string> = {
  exploration_reads: "Exploration & Reads",
  code_editing: "Code Editing",
  shell_build_tests: "Shell, Build & Tests",
  reasoning_planning: "Reasoning & Planning",
  orchestration_subagents: "Orchestration & Subagents",
  board_mcp_workflow: "Board & MCP Workflow",
  web_docs_external: "Web & Docs",
  conversation_overhead: "Conversation Overhead",
};

const TIER_LABELS: Record<ModelTier, string> = {
  fast: "Fast",
  balanced: "Balanced",
  reasoning: "Reasoning",
};

const TIER_SHORT: Record<ModelTier, string> = {
  fast: "F",
  balanced: "B",
  reasoning: "R",
};

const TIER_COLORS: Record<ModelTier, string> = {
  fast: "#10b981",
  balanced: "#38bdf8",
  reasoning: "#a855f7",
};

const SEVERITY_RANK: Record<EfficiencyInsight["severity"], number> = {
  warning: 0,
  opportunity: 1,
  info: 2,
};

const SEVERITY_META: Record<
  EfficiencyInsight["severity"],
  { icon: string; label: string }
> = {
  warning: { icon: "⚠", label: "Warning" },
  opportunity: { icon: "◈", label: "Opportunity" },
  info: { icon: "ℹ", label: "Info" },
};

const WINDOW_LABELS: Record<UsageBreakdownWindow, string> = {
  session: "Session",
  "24h": "24h",
  "7d": "7d",
  all: "All",
};

export type UsageMetricMode = "tokens" | "credits" | "percent";
export type UsageModelView = "model" | "tier";

export interface UsageScopeContext {
  ide?: string;
  project?: string;
  workspace?: string;
  embedMode?: boolean;
  mcpAppMode?: boolean;
}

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

function attributionBadge(attr: "exact" | "attributed" | "estimated"): {
  label: string;
  cls: string;
} {
  if (attr === "exact") return { label: "Exact", cls: "ok" };
  if (attr === "attributed") return { label: "Attr.", cls: "dispatch" };
  return { label: "~Est.", cls: "tool" };
}

function formatCredits(credits: number | undefined): string {
  if (typeof credits !== "number" || !Number.isFinite(credits)) return "—";
  return `${credits.toFixed(1)} cr`;
}

function formatPr(pr: number | undefined): string {
  if (typeof pr !== "number" || !Number.isFinite(pr)) return "";
  const formatted = Number.isInteger(pr)
    ? String(pr)
    : pr.toFixed(2).replace(/\.?0+$/, "");
  return `${formatted} PR`;
}

function formatSavingsText(ins: EfficiencyInsight): string {
  const parts: string[] = [];
  if (typeof ins.estimatedSavingsCredits === "number" && ins.estimatedSavingsCredits > 0) {
    parts.push(`${ins.estimatedSavingsCredits.toFixed(1)} cr`);
  }
  if (typeof ins.estimatedSavingsTokens === "number" && ins.estimatedSavingsTokens > 0) {
    parts.push(`${fmtTokens(ins.estimatedSavingsTokens)} tok`);
  }
  if (parts.length === 0 && typeof ins.estimatedSavingsUsd === "number" && ins.estimatedSavingsUsd > 0) {
    parts.push(fmtUsd(ins.estimatedSavingsUsd));
  }
  return parts.join(" · ");
}

function sortSubtitle(sortBy: UsageSortBy): string {
  switch (sortBy) {
    case "total":
      return "sorted by total tokens";
    case "fresh":
      return "sorted by fresh tokens";
    case "cost":
      return "sorted by cost";
    case "credits":
      return "sorted by credits";
    case "name":
      return "sorted by name";
    default:
      return "Main first · sorted by context %";
  }
}

function formatTierSplitSummary(
  byTier: TierUsageBucket[] | undefined,
  models: ModelUsageBucket[],
  agents: AgentNodeSnapshot[]
): { text: string; title: string } {
  const counts: Record<ModelTier, number> = {
    reasoning: 0,
    balanced: 0,
    fast: 0,
  };
  if (byTier && byTier.length > 0) {
    for (const t of byTier) {
      counts[t.tier] = (counts[t.tier] ?? 0) + t.agentCount;
    }
  } else {
    for (const a of agents) {
      if (a.usage?.tier) counts[a.usage.tier] += 1;
    }
    if (counts.reasoning === 0 && counts.balanced === 0 && counts.fast === 0) {
      for (const m of models) {
        if (m.tier) counts[m.tier] += m.agentCount;
      }
    }
  }
  const order: ModelTier[] = ["reasoning", "balanced", "fast"];
  const shortParts = order
    .filter((t) => counts[t] > 0)
    .map((t) => `${counts[t]}${TIER_SHORT[t]}`);
  const longParts = order
    .filter((t) => counts[t] > 0)
    .map((t) => `${counts[t]} ${TIER_LABELS[t]}`);
  return {
    text: shortParts.length > 0 ? shortParts.join(" · ") : "—",
    title: longParts.length > 0 ? longParts.join(" · ") : "Tier data unavailable",
  };
}

export interface UsageDashboardRenderOptions {
  agents: AgentNodeSnapshot[];
  sessionUsage?: SessionUsageSummary;
  labelMap?: Map<string, string>;
  selectedAgentId?: string | null;
  onSelectAgent?: (agentId: string) => void;
  onHighlightAgent?: (agentId: string | null) => void;
  onJumpToLive?: () => void;
  sessionId?: string;
  events?: NormalizedEvent[];
  pendingPrompts?: PendingHumanPrompt[];
  sessionCompleted?: boolean;
  isAtTail?: boolean;
  scopeContext?: UsageScopeContext;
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

  private metricMode: UsageMetricMode = "tokens";
  private windowScope: UsageBreakdownWindow = "session";
  private modelView: UsageModelView = "model";
  private insightsExpanded = false;
  private categoriesExpanded = false;
  private categoryExpandedByUser: boolean | null = null;
  private modelsExpandedByUser: boolean | null = null;

  private windowRequestSeq = 0;
  private windowResults = new Map<
    string,
    { loading: boolean; seq: number; res?: UsageBreakdownResponse }
  >();

  private sortBy: UsageSortBy = "context";
  private statusFilter: UsageStatusFilter = "all";
  private zoneFilter: UsageZoneFilter = "all";
  private modelFilter = "all";
  private categoryFilter: WorkCategoryId | "all" = "all";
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

      const metricBtn = target.closest<HTMLButtonElement>("[data-usage-metric]");
      if (metricBtn) {
        const next = metricBtn.dataset.usageMetric as UsageMetricMode | undefined;
        if (next && next !== this.metricMode) {
          this.metricMode = next;
          if (this.lastOpts) this.render(this.lastOpts);
        }
        return;
      }

      const windowBtn = target.closest<HTMLButtonElement>("[data-usage-window]");
      if (windowBtn) {
        const nextWin = windowBtn.dataset.usageWindow as
          | UsageBreakdownWindow
          | undefined;
        if (this.lastOpts?.scopeContext?.mcpAppMode && nextWin !== "session") {
          return;
        }
        if (nextWin && nextWin !== this.windowScope) {
          this.windowScope = nextWin;
          if (this.lastOpts) {
            if (nextWin !== "session") {
              void this.ensureWindowBreakdown(this.lastOpts, true);
            }
            this.render(this.lastOpts);
          }
        }
        return;
      }

      const retryBtn = target.closest<HTMLButtonElement>("[data-usage-window-retry]");
      if (retryBtn) {
        if (this.lastOpts && this.windowScope !== "session") {
          void this.ensureWindowBreakdown(this.lastOpts, true);
          this.render(this.lastOpts);
        }
        return;
      }

      const jumpLiveBtn = target.closest<HTMLButtonElement>("[data-usage-jump-live]");
      if (jumpLiveBtn) {
        this.lastOpts?.onJumpToLive?.();
        return;
      }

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

      const insightsToggleBtn = target.closest<HTMLButtonElement>(
        "[data-usage-insights-toggle]"
      );
      if (insightsToggleBtn) {
        this.insightsExpanded = !this.insightsExpanded;
        if (this.lastOpts) this.render(this.lastOpts);
        return;
      }

      const catCollapseBtn = target.closest<HTMLButtonElement>(
        "[data-usage-cat-collapse]"
      );
      if (catCollapseBtn) {
        const currentlyExpanded =
          catCollapseBtn.getAttribute("aria-expanded") === "true";
        this.categoryExpandedByUser = !currentlyExpanded;
        if (this.lastOpts) this.render(this.lastOpts);
        return;
      }

      const catExpandBtn = target.closest<HTMLButtonElement>(
        "[data-usage-cat-expand]"
      );
      if (catExpandBtn) {
        this.categoriesExpanded = !this.categoriesExpanded;
        if (this.lastOpts) this.render(this.lastOpts);
        return;
      }

      const catRowBtn = target.closest<HTMLButtonElement>("[data-usage-category]");
      if (catRowBtn) {
        if (this.windowScope !== "session") return;
        const cat = catRowBtn.dataset.usageCategory as WorkCategoryId | undefined;
        if (cat) {
          this.categoryFilter = this.categoryFilter === cat ? "all" : cat;
          if (this.lastOpts) this.render(this.lastOpts);
        }
        return;
      }

      const clearCatBtn = target.closest<HTMLButtonElement>(
        "[data-usage-clear-category]"
      );
      if (clearCatBtn) {
        this.categoryFilter = "all";
        if (this.lastOpts) this.render(this.lastOpts);
        return;
      }

      const modelsCollapseBtn = target.closest<HTMLButtonElement>(
        "[data-usage-models-collapse]"
      );
      if (modelsCollapseBtn) {
        const currentlyExpanded =
          modelsCollapseBtn.getAttribute("aria-expanded") === "true";
        this.modelsExpandedByUser = !currentlyExpanded;
        if (this.lastOpts) this.render(this.lastOpts);
        return;
      }

      const modelViewBtn = target.closest<HTMLButtonElement>(
        "[data-usage-model-view]"
      );
      if (modelViewBtn) {
        const nextView = modelViewBtn.dataset.usageModelView as
          | UsageModelView
          | undefined;
        if (nextView && nextView !== this.modelView) {
          this.modelView = nextView;
          if (this.lastOpts) this.render(this.lastOpts);
        }
        return;
      }

      const modelPickBtn = target.closest<HTMLButtonElement>(
        "[data-usage-model-pick]"
      );
      if (modelPickBtn) {
        if (this.windowScope !== "session") return;
        const picked = modelPickBtn.dataset.usageModelPick;
        if (picked) {
          this.modelFilter = this.modelFilter === picked ? "all" : picked;
          if (this.lastOpts) this.render(this.lastOpts);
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

  private getWindowScopeKey(
    win: UsageBreakdownWindow,
    scope?: UsageScopeContext
  ): string {
    return `${win}|${scope?.ide ?? ""}|${scope?.project ?? ""}|${scope?.workspace ?? ""}`;
  }

  private async ensureWindowBreakdown(
    opts: UsageDashboardRenderOptions,
    forceRefresh = false
  ): Promise<void> {
    const win = this.windowScope;
    if (win === "session") return;
    if (opts.scopeContext?.mcpAppMode) return;
    const scope = opts.scopeContext;
    const key = this.getWindowScopeKey(win, scope);
    const existing = this.windowResults.get(key);
    const isCurrentLoading = Boolean(
      existing?.loading && existing.seq === this.windowRequestSeq
    );
    const isSatisfied = Boolean(
      existing && !existing.loading && existing.res?.ok
    );
    if (!forceRefresh && (isCurrentLoading || isSatisfied)) {
      return;
    }

    const seq = ++this.windowRequestSeq;
    const prevRes = existing?.res;
    this.windowResults.set(key, { loading: true, seq, res: prevRes });
    let res: UsageBreakdownResponse;
    try {
      res = await fetchUsageBreakdown({
        window: win,
        ide: scope?.ide,
        project: scope?.project,
        workspace: scope?.workspace,
      });
    } catch (err) {
      if (seq !== this.windowRequestSeq) {
        const current = this.windowResults.get(key);
        if (current && current.seq === seq) {
          if (prevRes) {
            this.windowResults.set(key, { loading: false, seq, res: prevRes });
          } else {
            this.windowResults.delete(key);
          }
        }
        return;
      }
      this.windowResults.delete(key);
      return;
    }
    if (seq !== this.windowRequestSeq) {
      const current = this.windowResults.get(key);
      if (current && current.seq === seq) {
        if (prevRes) {
          this.windowResults.set(key, { loading: false, seq, res: prevRes });
        } else {
          this.windowResults.delete(key);
        }
      }
      return;
    }
    this.windowResults.set(key, { loading: false, seq, res });
    if (
      this.lastOpts &&
      this.windowScope === win &&
      this.getWindowScopeKey(win, this.lastOpts.scopeContext) === key
    ) {
      this.render(this.lastOpts);
    }
  }

  private resetFilters(): void {
    this.sortBy = "context";
    this.statusFilter = "all";
    this.zoneFilter = "all";
    this.modelFilter = "all";
    this.categoryFilter = "all";
    this.searchQuery = "";
  }

  private isNarrowPane(): boolean {
    const width = this.container.clientWidth;
    if (width > 0) return width < 540;
    if (typeof window !== "undefined") {
      if (window.matchMedia?.("(max-width: 639px)")?.matches) return true;
      if (window.innerWidth > 0 && window.innerWidth < 640) return true;
    }
    return false;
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
    if (activeEl.matches("[data-usage-metric]")) {
      const val = activeEl.dataset.usageMetric ?? "";
      return {
        kind: "selector",
        selector: `[data-usage-metric="${CSS.escape(val)}"]`,
      };
    }
    if (activeEl.matches("[data-usage-window]")) {
      const val = activeEl.dataset.usageWindow ?? "";
      const isBackBtn = activeEl.classList.contains("usage-window-back-btn");
      return {
        kind: "selector",
        selector: isBackBtn
          ? `.usage-window-back-btn[data-usage-window="${CSS.escape(val)}"]`
          : `.usage-seg-btn[data-usage-window="${CSS.escape(val)}"]`,
        fallbackSelector: `[data-usage-window="${CSS.escape(val)}"]`,
      };
    }
    if (activeEl.matches("[data-usage-window-retry]")) {
      return {
        kind: "selector",
        selector: "[data-usage-window-retry]",
        fallbackSelector: ".usage-window-back-btn",
      };
    }
    if (activeEl.matches("[data-usage-jump-live]")) {
      return { kind: "selector", selector: "[data-usage-jump-live]" };
    }
    if (activeEl.matches("[data-usage-insights-toggle]")) {
      return { kind: "selector", selector: "[data-usage-insights-toggle]" };
    }
    if (activeEl.matches("[data-usage-cat-collapse]")) {
      return { kind: "selector", selector: "[data-usage-cat-collapse]" };
    }
    if (activeEl.matches("[data-usage-cat-expand]")) {
      return { kind: "selector", selector: "[data-usage-cat-expand]" };
    }
    if (activeEl.matches("[data-usage-category]")) {
      const val = activeEl.dataset.usageCategory ?? "";
      return {
        kind: "selector",
        selector: `[data-usage-category="${CSS.escape(val)}"]`,
      };
    }
    if (activeEl.matches("[data-usage-clear-category]")) {
      return {
        kind: "selector",
        selector: "[data-usage-clear-category]",
        fallbackSelector: "[data-usage-search]",
      };
    }
    if (activeEl.matches("[data-usage-models-collapse]")) {
      return { kind: "selector", selector: "[data-usage-models-collapse]" };
    }
    if (activeEl.matches("[data-usage-model-view]")) {
      const val = activeEl.dataset.usageModelView ?? "";
      return {
        kind: "selector",
        selector: `[data-usage-model-view="${CSS.escape(val)}"]`,
      };
    }
    if (activeEl.matches("[data-usage-model-pick]")) {
      const val = activeEl.dataset.usageModelPick ?? "";
      return {
        kind: "selector",
        selector: `[data-usage-model-pick="${CSS.escape(val)}"]`,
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
            : activeEl.classList.contains("usage-insight-agent-pill")
              ? ".usage-insight-agent-pill"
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

  private renderControlsBarHtml(
    srcBadge: { label: string; cls: string },
    mcpAppMode = false
  ): string {
    const metricBtns = (
      [
        { id: "tokens", label: "Tokens" },
        { id: "credits", label: "Credits" },
        { id: "percent", label: "%" },
      ] as const
    )
      .map(
        (m) => `
          <button
            type="button"
            class="usage-seg-btn"
            data-usage-metric="${m.id}"
            aria-pressed="${this.metricMode === m.id ? "true" : "false"}"
          >${m.label}</button>
        `
      )
      .join("");

    const windowBtns = (["session", "24h", "7d", "all"] as const)
      .map(
        (w) => `
          <button
            type="button"
            class="usage-seg-btn"
            data-usage-window="${w}"
            aria-pressed="${this.windowScope === w ? "true" : "false"}"
          >${WINDOW_LABELS[w]}</button>
        `
      )
      .join("");

    const windowGroupHtml = mcpAppMode
      ? ""
      : `
          <div class="usage-seg-group" role="group" aria-label="Aggregation window">
            ${windowBtns}
          </div>
        `;

    return `
      <div class="usage-controls-bar" role="toolbar" aria-label="Usage display controls">
        <div class="usage-controls-groups">
          <div class="usage-seg-group" role="group" aria-label="Metric display mode">
            ${metricBtns}
          </div>
          ${windowGroupHtml}
        </div>
        <div class="usage-controls-meta">
          <span class="pill ${srcBadge.cls}" title="Session telemetry source">${srcBadge.label}</span>
          <button
            type="button"
            class="usage-info-btn"
            data-usage-toggle-help
            aria-expanded="${this.showTokenHelp ? "true" : "false"}"
            aria-controls="usage-token-explain"
            aria-label="Explain token metrics, compute credits, and context percentages"
          >?</button>
        </div>
      </div>
    `;
  }

  private renderGlossaryHtml(): string {
    if (!this.showTokenHelp) return "";
    return `
      <div id="usage-token-explain" class="usage-explain-note" role="note">
        <strong>Tokens:</strong> Fresh (Uncached In + Out) are newly processed; Cache Read &amp; Write are summed across turns.<br />
        <strong>Credits &amp; Cost:</strong> <code>1 compute credit (cr) = $0.01 est. USD</code>. Copilot <code>PR</code> reflects turns &times; model premium multiplier.<br />
        <strong>Effective Multiplier:</strong> <code>Total Tokens / Fresh Tokens</code> — amplification from prompt caching &amp; context reuse.<br />
        <strong>Attribution:</strong> <code>Exact</code> = direct provider usage; <code>Attr.</code> = exact agent totals partitioned across categories with Hamilton rounding; <code>~Est.</code> = character estimate.<br />
        <strong>Context %:</strong> <code>&le;40%</code> Smart Zone, <code>55%</code> Handoff, <code>&gt;70%</code> Compact (measured on usable context).
      </div>
    `;
  }

  private renderInsightsStripHtml(
    insights: EfficiencyInsight[] | undefined,
    opts: UsageDashboardRenderOptions
  ): string {
    if (!insights) return "";
    if (insights.length === 0) {
      return `
        <section class="usage-insights-healthy" role="status" aria-label="Efficiency status">
          <span>✓ Optimal efficiency — no cache, tier, or churn issues detected</span>
        </section>
      `;
    }

    const sorted = [...insights].sort(
      (a, b) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3)
    );
    const hasMore = sorted.length > 2;
    const visible = this.insightsExpanded ? sorted : sorted.slice(0, 2);
    const isSession = this.windowScope === "session";

    const cardsHtml = visible
      .map((ins) => {
        const meta = SEVERITY_META[ins.severity] ?? SEVERITY_META.info;
        const savings = formatSavingsText(ins);
        const agentsHtml =
          ins.affectedAgentIds && ins.affectedAgentIds.length > 0
            ? `<div class="usage-insight-agents">
                ${ins.affectedAgentIds
                  .map((aid) => {
                    const matchedAgent = opts.agents.find((a) => a.id === aid);
                    const name = formatActorName(aid, opts.labelMap, matchedAgent?.label);
                    if (!isSession) {
                      return `<span class="usage-insight-agent-tag">${escHtml(name)}</span>`;
                    }
                    const isSel = opts.selectedAgentId === aid;
                    return `<button
                      type="button"
                      class="usage-insight-agent-pill ${isSel ? "selected" : ""}"
                      data-usage-agent-id="${escHtml(aid)}"
                      aria-pressed="${isSel ? "true" : "false"}"
                    >${escHtml(name)}</button>`;
                  })
                  .join("")}
              </div>`
            : "";

        return `
          <article class="usage-insight-card sev-${escHtml(ins.severity)}">
            <div class="usage-insight-top">
              <div class="usage-insight-title-wrap">
                <span class="usage-insight-sev" aria-label="${escHtml(meta.label)}">
                  <span aria-hidden="true">${meta.icon}</span> ${escHtml(meta.label)}
                </span>
                <strong class="usage-insight-title">${escHtml(ins.title)}</strong>
              </div>
              ${
                savings
                  ? `<span class="usage-savings-chip">Est. Savings: ${escHtml(savings)}</span>`
                  : ""
              }
            </div>
            <p class="usage-insight-detail">${escHtml(ins.detail)}</p>
            <p class="usage-insight-rec"><strong>Tip:</strong> ${escHtml(ins.recommendation)}</p>
            ${agentsHtml}
          </article>
        `;
      })
      .join("");

    return `
      <section class="usage-insights-strip" aria-label="Efficiency insights">
        <div class="usage-insights-head">
          <span class="usage-section-title">Efficiency Insights (${sorted.length})</span>
          ${
            hasMore
              ? `<button
                  type="button"
                  class="usage-insight-toggle"
                  data-usage-insights-toggle
                  aria-expanded="${this.insightsExpanded ? "true" : "false"}"
                >${this.insightsExpanded ? "Show fewer" : `+${sorted.length - 2} more`}</button>`
              : ""
          }
        </div>
        <div class="usage-insights-list">
          ${cardsHtml}
        </div>
      </section>
    `;
  }

  private renderCompositionCardHtml(
    breakdown: SessionUsageBreakdown | undefined
  ): string {
    const comp = breakdown?.composition;
    if (!comp) return "";

    const total = Math.max(1, comp.totalTokens);
    const pctOf = (v: number): string =>
      comp.totalTokens > 0 ? `${((v / total) * 100).toFixed(1)}%` : "0.0%";
    const widthOf = (v: number): number =>
      comp.totalTokens > 0 && v > 0 ? Math.max(1.5, (v / total) * 100) : 0;

    const rBadge =
      comp.reasoningTokens > 0 || comp.reasoningSource !== "none"
        ? `<span class="pill ${comp.reasoningSource === "exact" ? "ok" : "tool"}">${
            comp.reasoningSource === "exact" ? "Reason: Exact" : "Reason: ~Est."
          }</span>`
        : "";

    const combinedCached = comp.cacheReadTokens + comp.cacheWriteTokens;
    const barSegmentsHtml = comp.cacheSplitKnown
      ? `
          ${widthOf(comp.uncachedInputTokens) > 0 ? `<span class="tok-comp-seg seg-uncached" style="width:${widthOf(comp.uncachedInputTokens).toFixed(2)}%" title="Uncached Input: ${fmtTokens(comp.uncachedInputTokens)} (${pctOf(comp.uncachedInputTokens)})"></span>` : ""}
          ${widthOf(comp.cacheReadTokens) > 0 ? `<span class="tok-comp-seg seg-cache-read" style="width:${widthOf(comp.cacheReadTokens).toFixed(2)}%" title="Cache Read: ${fmtTokens(comp.cacheReadTokens)} (${pctOf(comp.cacheReadTokens)})"></span>` : ""}
          ${widthOf(comp.cacheWriteTokens) > 0 ? `<span class="tok-comp-seg seg-cache-write" style="width:${widthOf(comp.cacheWriteTokens).toFixed(2)}%" title="Cache Write: ${fmtTokens(comp.cacheWriteTokens)} (${pctOf(comp.cacheWriteTokens)})"></span>` : ""}
          ${widthOf(comp.nonReasoningOutputTokens) > 0 ? `<span class="tok-comp-seg seg-out" style="width:${widthOf(comp.nonReasoningOutputTokens).toFixed(2)}%" title="Output (Text): ${fmtTokens(comp.nonReasoningOutputTokens)} (${pctOf(comp.nonReasoningOutputTokens)})"></span>` : ""}
          ${widthOf(comp.reasoningTokens) > 0 ? `<span class="tok-comp-seg seg-reason" style="width:${widthOf(comp.reasoningTokens).toFixed(2)}%" title="Reasoning: ${fmtTokens(comp.reasoningTokens)} (${pctOf(comp.reasoningTokens)})"></span>` : ""}
        `
      : `
          ${widthOf(comp.uncachedInputTokens) > 0 ? `<span class="tok-comp-seg seg-uncached" style="width:${widthOf(comp.uncachedInputTokens).toFixed(2)}%" title="Uncached Input: ${fmtTokens(comp.uncachedInputTokens)} (${pctOf(comp.uncachedInputTokens)})"></span>` : ""}
          ${widthOf(combinedCached) > 0 ? `<span class="tok-comp-seg seg-cache-read" style="width:${widthOf(combinedCached).toFixed(2)}%" title="Cached: ${fmtTokens(combinedCached)} (${pctOf(combinedCached)})"></span>` : ""}
          ${widthOf(comp.nonReasoningOutputTokens) > 0 ? `<span class="tok-comp-seg seg-out" style="width:${widthOf(comp.nonReasoningOutputTokens).toFixed(2)}%" title="Output (Text): ${fmtTokens(comp.nonReasoningOutputTokens)} (${pctOf(comp.nonReasoningOutputTokens)})"></span>` : ""}
          ${widthOf(comp.reasoningTokens) > 0 ? `<span class="tok-comp-seg seg-reason" style="width:${widthOf(comp.reasoningTokens).toFixed(2)}%" title="Reasoning: ${fmtTokens(comp.reasoningTokens)} (${pctOf(comp.reasoningTokens)})"></span>` : ""}
        `;

    const barAria = comp.cacheSplitKnown
      ? `Token composition: ${fmtTokens(comp.uncachedInputTokens)} uncached input, ${fmtTokens(comp.cacheReadTokens)} cache read, ${fmtTokens(comp.cacheWriteTokens)} cache write, ${fmtTokens(comp.nonReasoningOutputTokens)} output text, ${fmtTokens(comp.reasoningTokens)} reasoning`
      : `Token composition: ${fmtTokens(comp.uncachedInputTokens)} uncached input, ${fmtTokens(combinedCached)} cached, ${fmtTokens(comp.nonReasoningOutputTokens)} output text, ${fmtTokens(comp.reasoningTokens)} reasoning`;

    const legendItems = comp.cacheSplitKnown
      ? `
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-in" aria-hidden="true"></i>Uncached Input</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.uncachedInputTokens)}</b> <span class="muted">(${pctOf(comp.uncachedInputTokens)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-cache-read" aria-hidden="true"></i>Cache Read</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.cacheReadTokens)}</b> <span class="muted">(${pctOf(comp.cacheReadTokens)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-cache-write" aria-hidden="true"></i>Cache Write</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.cacheWriteTokens)}</b> <span class="muted">(${pctOf(comp.cacheWriteTokens)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-out" aria-hidden="true"></i>Output (Text)</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.nonReasoningOutputTokens)}</b> <span class="muted">(${pctOf(comp.nonReasoningOutputTokens)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-reason" aria-hidden="true"></i>Reasoning ${rBadge}</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.reasoningTokens)}</b> <span class="muted">(${pctOf(comp.reasoningTokens)})</span></span>
          </div>
        `
      : `
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-in" aria-hidden="true"></i>Uncached Input</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.uncachedInputTokens)}</b> <span class="muted">(${pctOf(comp.uncachedInputTokens)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-cache-read" aria-hidden="true"></i>Cached</span>
            <span class="tok-comp-v"><b>${fmtTokens(combinedCached)}</b> <span class="muted">(${pctOf(combinedCached)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-out" aria-hidden="true"></i>Output (Text)</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.nonReasoningOutputTokens)}</b> <span class="muted">(${pctOf(comp.nonReasoningOutputTokens)})</span></span>
          </div>
          <div class="tok-comp-legend-item">
            <span class="tok-comp-k"><i class="sw sw-reason" aria-hidden="true"></i>Reasoning ${rBadge}</span>
            <span class="tok-comp-v"><b>${fmtTokens(comp.reasoningTokens)}</b> <span class="muted">(${pctOf(comp.reasoningTokens)})</span></span>
          </div>
        `;

    return `
      <section class="usage-section-card usage-comp-card" aria-label="Token composition breakdown">
        <div class="usage-section-head">
          <span class="usage-section-title">Token Composition</span>
          <div class="usage-head-chips">
            <span class="pill ok">Cache Hit ${comp.cacheHitRate.toFixed(1)}%</span>
            <span class="pill peer">${comp.effectiveMultiplier.toFixed(2)}× mult</span>
          </div>
        </div>
        <div class="tok-comp-bar" role="img" aria-label="${escHtml(barAria)}">
          ${barSegmentsHtml}
        </div>
        <div class="tok-comp-legend">
          ${legendItems}
        </div>
        ${
          !comp.cacheSplitKnown
            ? `<div class="usage-subtle-note muted">Cache R/W split unavailable for this adapter — combined into Cached.</div>`
            : ""
        }
      </section>
    `;
  }

  private formatPrimaryMetric(opts: {
    tokens: number;
    credits: number;
    sharePercent: number;
    costUsd?: number;
  }): { primary: string; secondary: string } {
    if (this.metricMode === "credits") {
      const usd = fmtUsd(opts.costUsd);
      return {
        primary: formatCredits(opts.credits),
        secondary: `${usd ? `${usd} · ` : ""}${fmtTokens(opts.tokens)} tok`,
      };
    }
    if (this.metricMode === "percent") {
      return {
        primary: `${opts.sharePercent.toFixed(1)}%`,
        secondary: `${fmtTokens(opts.tokens)} tok · ${formatCredits(opts.credits)}`,
      };
    }
    return {
      primary: `${fmtTokens(opts.tokens)} tok`,
      secondary: `${formatCredits(opts.credits)} · ${opts.sharePercent.toFixed(1)}%`,
    };
  }

  private renderCategoryCardHtml(
    byCategory: CategoryUsageBucket[] | undefined,
    isNarrow: boolean
  ): string {
    if (!byCategory) return "";
    const active = byCategory.filter(
      (c) => c.totalTokens > 0 || c.eventCount > 0
    );
    if (active.length === 0) return "";

    const expanded = this.categoryExpandedByUser ?? !isNarrow;
    const hasMore = active.length > 5;
    const visible = this.categoriesExpanded ? active : active.slice(0, 5);
    const topCat = active[0]!;

    const maxMetricVal = Math.max(
      1e-6,
      ...active.map((c) =>
        this.metricMode === "credits"
          ? c.credits
          : this.metricMode === "percent"
            ? c.sharePercent
            : c.totalTokens
      )
    );

    const rowsHtml = visible
      .map((c) => {
        const attr = attributionBadge(c.attribution);
        const metricVal =
          this.metricMode === "credits"
            ? c.credits
            : this.metricMode === "percent"
              ? c.sharePercent
              : c.totalTokens;
        const barW = Math.max(3, Math.min(100, (metricVal / maxMetricVal) * 100));
        const fmt = this.formatPrimaryMetric({
          tokens: c.totalTokens,
          credits: c.credits,
          sharePercent: c.sharePercent,
          costUsd: c.costUsd,
        });
        const isInteractive = this.windowScope === "session";
        const isSel = isInteractive && this.categoryFilter === c.category;
        const toolsLabel =
          c.topTools.length > 0 ? c.topTools.slice(0, 3).join(", ") : "";
        const errPart =
          c.errorCount > 0
            ? `<span class="usage-cat-err">${c.errorCount} err</span>`
            : "";

        const rowInnerHtml = `
            <div class="usage-cat-row-top">
              <span class="usage-cat-name-wrap">
                <strong class="usage-cat-name">${escHtml(c.label)}</strong>
                <span class="pill ${attr.cls}">${attr.label}</span>
              </span>
              <span class="usage-cat-metric">
                <strong>${escHtml(fmt.primary)}</strong>
                <span class="muted">${escHtml(fmt.secondary)}</span>
              </span>
            </div>
            <div class="usage-cat-track" aria-hidden="true">
              <span class="usage-cat-fill" style="width:${barW.toFixed(1)}%"></span>
            </div>
            <div class="usage-cat-meta muted">
              <span>${c.toolCalls} ${c.toolCalls === 1 ? "call" : "calls"}${c.eventCount > 0 && c.toolCalls === 0 ? ` (${c.eventCount} ev)` : ""}</span>
              ${errPart}
              ${toolsLabel ? `<span class="usage-cat-tools">${escHtml(toolsLabel)}</span>` : ""}
            </div>
        `;

        return isInteractive
          ? `
          <button
            type="button"
            class="usage-cat-row ${isSel ? "selected" : ""}"
            data-usage-category="${escHtml(c.category)}"
            aria-pressed="${isSel ? "true" : "false"}"
          >
            ${rowInnerHtml}
          </button>
        `
          : `
          <div class="usage-cat-row is-static">
            ${rowInnerHtml}
          </div>
        `;
      })
      .join("");

    return `
      <section class="usage-section-card usage-cat-card" aria-label="Work category attribution">
        <button
          type="button"
          class="usage-collapse-head"
          data-usage-cat-collapse
          aria-expanded="${expanded ? "true" : "false"}"
          aria-controls="usage-cat-body"
        >
          <span class="usage-collapse-title-wrap">
            <span class="usage-report-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
            <span class="usage-section-title">Work Categories</span>
          </span>
          <span class="usage-collapse-summary muted">${active.length} active · Top: ${escHtml(topCat.label)} (${topCat.sharePercent.toFixed(0)}%)</span>
        </button>
        <div id="usage-cat-body" class="usage-cat-body" ${expanded ? "" : "hidden"}>
          <div class="usage-cat-list">
            ${rowsHtml}
          </div>
          ${
            hasMore
              ? `<button
                  type="button"
                  class="usage-expand-more-btn"
                  data-usage-cat-expand
                  aria-expanded="${this.categoriesExpanded ? "true" : "false"}"
                >${this.categoriesExpanded ? "Show fewer categories" : `Show ${active.length - 5} more`}</button>`
              : ""
          }
        </div>
      </section>
    `;
  }

  private renderModelsAndTiersCardHtml(
    models: ModelUsageBucket[],
    byTier: TierUsageBucket[] | undefined,
    isNarrow: boolean
  ): string {
    const tiers = byTier ?? [];
    if (models.length === 0 && tiers.length === 0) return "";

    const expanded = this.modelsExpandedByUser ?? !isNarrow;
    const topModelName = models[0]?.model ?? "Models";
    const summaryText =
      this.modelView === "tier" && tiers.length > 0
        ? `${tiers.length} ${tiers.length === 1 ? "tier" : "tiers"}`
        : `${models.length} ${models.length === 1 ? "model" : "models"} · Top: ${trunc(topModelName, 20)}`;

    const totalCreditsAll = models.reduce((s, m) => s + (m.credits ?? 0), 0);

    const modelBodyHtml =
      models.length > 0
        ? `
          <div class="model-dist-bar" role="img" aria-label="Token share by model">
            ${models
              .map((m, i) => {
                const pct = Math.max(2, Math.min(100, m.sharePercent));
                return `<span class="model-dist-seg" style="width:${pct.toFixed(1)}%;background:${modelSwatchColor(i)}" title="${escHtml(m.model)}: ${fmtTokens(m.totalTokens)} (${m.sharePercent.toFixed(1)}%)"></span>`;
              })
              .join("")}
          </div>
          <div class="usage-model-rows">
            ${models
              .map((m, i) => {
                const isInteractive =
                  this.windowScope === "session" && models.length > 1;
                const isSel = isInteractive && this.modelFilter === m.model;
                const creditsVal =
                  typeof m.credits === "number"
                    ? m.credits
                    : typeof m.costUsd === "number"
                      ? m.costUsd * 100
                      : 0;
                const primaryMetric =
                  this.metricMode === "credits"
                    ? formatCredits(creditsVal)
                    : this.metricMode === "percent"
                      ? `${m.sharePercent.toFixed(1)}%`
                      : `${fmtTokens(m.totalTokens)} tok`;
                const secondaryMetric =
                  this.metricMode === "credits"
                    ? `${fmtTokens(m.totalTokens)} tok`
                    : this.metricMode === "percent"
                      ? `${fmtTokens(m.totalTokens)} · ${formatCredits(creditsVal)}`
                      : `${m.sharePercent.toFixed(0)}%${creditsVal > 0 || totalCreditsAll > 0 ? ` · ${formatCredits(creditsVal)}` : ""}`;
                const prText = formatPr(m.premiumRequests);
                const multText =
                  typeof m.premiumMultiplier === "number"
                    ? ` (×${m.premiumMultiplier})`
                    : "";
                const tierLabel = m.tier ? TIER_LABELS[m.tier] ?? m.tier : "";

                const rowInnerHtml = `
                    <span class="usage-model-row-left">
                      <i class="sw" style="background:${modelSwatchColor(i)}" aria-hidden="true"></i>
                      <strong class="usage-model-row-name">${escHtml(trunc(m.model, 32))}</strong>
                      ${m.tier ? `<span class="tier-pill tier-${escHtml(m.tier)}">${escHtml(tierLabel)}</span>` : ""}
                      <span class="muted">${m.agentCount}a</span>
                    </span>
                    <span class="usage-model-row-right">
                      ${prText ? `<span class="usage-pr-chip">${escHtml(prText)}${escHtml(multText)}</span>` : ""}
                      <strong>${escHtml(primaryMetric)}</strong>
                      <span class="muted">${escHtml(secondaryMetric)}</span>
                    </span>
                `;

                return isInteractive
                  ? `
                  <button
                    type="button"
                    class="usage-model-row-btn ${isSel ? "selected" : ""}"
                    data-usage-model-pick="${escHtml(m.model)}"
                    aria-pressed="${isSel ? "true" : "false"}"
                  >
                    ${rowInnerHtml}
                  </button>
                `
                  : `
                  <div class="usage-model-row-btn is-static">
                    ${rowInnerHtml}
                  </div>
                `;
              })
              .join("")}
          </div>
        `
        : `<div class="muted">No model telemetry recorded.</div>`;

    const tierBodyHtml =
      tiers.length > 0
        ? `
          <div class="model-dist-bar" role="img" aria-label="Token share by model tier">
            ${tiers
              .map((t) => {
                const pct = Math.max(2, Math.min(100, t.sharePercent));
                const tierColor = TIER_COLORS[t.tier] ?? "#94a3b8";
                const tierLabel = TIER_LABELS[t.tier] ?? t.tier;
                return `<span class="model-dist-seg" style="width:${pct.toFixed(1)}%;background:${tierColor}" title="${escHtml(tierLabel)}: ${fmtTokens(t.totalTokens)} (${t.sharePercent.toFixed(1)}%)"></span>`;
              })
              .join("")}
          </div>
          <div class="usage-model-rows">
            ${tiers
              .map((t) => {
                const fmt = this.formatPrimaryMetric({
                  tokens: t.totalTokens,
                  credits: t.credits,
                  sharePercent: t.sharePercent,
                  costUsd: t.costUsd,
                });
                const prText = formatPr(t.premiumRequests);
                const tierColor = TIER_COLORS[t.tier] ?? "#94a3b8";
                const tierLabel = TIER_LABELS[t.tier] ?? t.tier;
                return `
                  <div class="usage-tier-row">
                    <span class="usage-model-row-left">
                      <i class="sw" style="background:${tierColor}" aria-hidden="true"></i>
                      <span class="tier-pill tier-${escHtml(t.tier)}">${escHtml(tierLabel)}</span>
                      <span class="muted">${t.modelCount}m · ${t.agentCount}a</span>
                    </span>
                    <span class="usage-model-row-right">
                      ${prText ? `<span class="usage-pr-chip">${escHtml(prText)}</span>` : ""}
                      <strong>${escHtml(fmt.primary)}</strong>
                      <span class="muted">${escHtml(fmt.secondary)}</span>
                    </span>
                  </div>
                `;
              })
              .join("")}
          </div>
        `
        : `<div class="muted">Tier breakdown is computed at Live Tail.</div>`;

    return `
      <section class="usage-section-card usage-models-card" aria-label="Models and tiers distribution">
        <div class="usage-models-head-bar">
          <button
            type="button"
            class="usage-collapse-head"
            data-usage-models-collapse
            aria-expanded="${expanded ? "true" : "false"}"
            aria-controls="usage-models-body"
          >
            <span class="usage-collapse-title-wrap">
              <span class="usage-report-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
              <span class="usage-section-title">Models &amp; Tiers</span>
            </span>
            <span class="usage-collapse-summary muted">${escHtml(summaryText)}</span>
          </button>
          <div class="usage-seg-group usage-seg-compact" role="group" aria-label="Model or tier breakdown view">
            <button
              type="button"
              class="usage-seg-btn"
              data-usage-model-view="model"
              aria-pressed="${this.modelView === "model" ? "true" : "false"}"
            >By Model</button>
            <button
              type="button"
              class="usage-seg-btn"
              data-usage-model-view="tier"
              aria-pressed="${this.modelView === "tier" ? "true" : "false"}"
            >By Tier</button>
          </div>
        </div>
        <div id="usage-models-body" class="usage-models-body" ${expanded ? "" : "hidden"}>
          ${this.modelView === "tier" ? tierBodyHtml : modelBodyHtml}
        </div>
      </section>
    `;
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

    const tierSplitText =
      report.tierSplit.length > 0
        ? report.tierSplit
            .map(
              (t) =>
                `${TIER_LABELS[t.tier] ?? t.tier} ${t.agentCount}a (${t.sharePercent.toFixed(0)}%)`
            )
            .join(" · ")
        : "";

    const insightsReportHtml =
      report.topInsights.length > 0
        ? `<div class="usage-report-insights">
            <span class="usage-report-contrib-label">Top Insights</span>
            ${report.topInsights
              .map(
                (ins) =>
                  `<div class="usage-report-insight-line"><strong>[${escHtml((SEVERITY_META[ins.severity] ?? SEVERITY_META.info).label)}]</strong> ${escHtml(ins.title)} — <span class="muted">${escHtml(ins.recommendation)}</span></div>`
              )
              .join("")}
          </div>`
        : "";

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
              <div class="usage-report-row">
                <span class="usage-report-key">Credits</span>
                <span class="usage-report-val"><strong>${escHtml(report.creditsLabel)}</strong>${report.premiumRequests !== undefined ? ` · ${escHtml(formatPr(report.premiumRequests))}` : ""}</span>
              </div>
              ${
                report.topCategory
                  ? `<div class="usage-report-row">
                      <span class="usage-report-key">Top Category</span>
                      <span class="usage-report-val">${escHtml(report.topCategory.label)} (${report.topCategory.sharePercent.toFixed(0)}%)</span>
                    </div>`
                  : ""
              }
              ${
                tierSplitText
                  ? `<div class="usage-report-row">
                      <span class="usage-report-key">Tier Split</span>
                      <span class="usage-report-val">${escHtml(tierSplitText)}</span>
                    </div>`
                  : ""
              }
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

          ${insightsReportHtml}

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
    const isNarrow = this.isNarrowPane();

    const mcpAppMode = Boolean(opts.scopeContext?.mcpAppMode);
    if (mcpAppMode && this.windowScope !== "session") {
      this.windowScope = "session";
    }

    // Cross-session window mode (24h / 7d / All)
    if (this.windowScope !== "session") {
      const scopeKey = this.getWindowScopeKey(this.windowScope, opts.scopeContext);
      let entry = this.windowResults.get(scopeKey);
      if (!entry || (entry.loading && entry.seq !== this.windowRequestSeq)) {
        void this.ensureWindowBreakdown(opts);
        entry = this.windowResults.get(scopeKey);
      }
      this.lastReportMarkdown = "";
      this.renderWindowedView(opts, entry, isNarrow);
      if (prevScrollTop > 0) this.container.scrollTop = prevScrollTop;
      this.restoreFocusTarget(focusTarget);
      return;
    }

    const aiAgents = opts.agents.filter(
      (a) => (a.nodeType ?? "agent") === "agent" && a.id !== "ext:human"
    );
    if (aiAgents.length === 0) {
      this.lastReportMarkdown = "";
      this.pendingScrollAgentId = null;
      const srcBadge = usageSourceBadge("estimated");
      this.container.innerHTML = `
        <div class="usage-dashboard">
          ${this.renderControlsBarHtml(srcBadge, mcpAppMode)}
          ${this.renderGlossaryHtml()}
          <div class="empty-state">No agent token usage recorded for this session yet.</div>
        </div>
      `;
      this.restoreFocusTarget(focusTarget);
      return;
    }

    const summary = opts.sessionUsage ?? synthesizeSessionUsage(aiAgents);
    const breakdown = summary.breakdown;
    const breakdownByAgent = new Map<string, AgentBreakdownEntry>(
      (breakdown?.byAgent ?? []).map((e) => [e.agentId, e])
    );

    if (
      this.modelFilter !== "all" &&
      (summary.models.length <= 1 ||
        !summary.models.some((m) => m.model === this.modelFilter))
    ) {
      this.modelFilter = "all";
    }
    if (
      this.categoryFilter !== "all" &&
      (!breakdown ||
        !breakdown.byCategory.some((c) => c.category === this.categoryFilter))
    ) {
      this.categoryFilter = "all";
    }

    const freshTokens =
      breakdown?.composition.freshTokens ??
      summary.inputTokens + summary.outputTokens;
    const cacheHitPct =
      breakdown?.composition.cacheHitRate ??
      (summary.inputTokens + summary.cachedTokens > 0
        ? Math.round(
            (summary.cachedTokens / (summary.inputTokens + summary.cachedTokens)) *
              1000
          ) / 10
        : 0);
    const effectiveMult =
      breakdown?.composition.effectiveMultiplier ??
      Math.round((summary.totalTokens / Math.max(1, freshTokens)) * 100) / 100;

    const srcBadge = usageSourceBadge(summary.usageSource);
    const creditSource =
      breakdown?.totals.creditSource ??
      summary.creditSource ??
      summary.usageSource;
    const creditBadge = usageSourceBadge(creditSource);
    const creditsVal =
      breakdown?.totals.credits ??
      summary.credits ??
      (typeof summary.costUsd === "number"
        ? Math.round(summary.costUsd * 1000) / 10
        : undefined);
    const costUsdVal = breakdown?.totals.costUsd ?? summary.costUsd;
    const prVal = breakdown?.totals.premiumRequests ?? summary.premiumRequests;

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
    const totalTurns =
      breakdown?.totals.turns ??
      aiAgents.reduce((s, a) => s + (a.usage?.turns ?? 0), 0);
    const modelsForCard = breakdown?.byModel ?? summary.models;
    const tierSplit = formatTierSplitSummary(
      breakdown?.byTier,
      modelsForCard,
      aiAgents
    );

    const agentCreditsById = new Map<string, number>();
    const agentCategoryById = new Map<string, WorkCategoryId>();
    for (const [aid, entry] of breakdownByAgent.entries()) {
      agentCreditsById.set(aid, entry.credits);
      agentCategoryById.set(aid, entry.dominantCategory);
    }

    const {
      agents: filteredSortedAgents,
      matchingIds,
      hasActiveFilters,
    } = filterAndSortUsageAgents(aiAgents, {
      sortBy: this.sortBy,
      statusFilter: this.statusFilter,
      zoneFilter: this.zoneFilter,
      modelFilter: this.modelFilter,
      categoryFilter: this.categoryFilter,
      searchQuery: this.searchQuery,
      labelMap: opts.labelMap,
      statsById,
      agentCreditsById,
      agentCategoryById,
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

    const historyNoticeHtml =
      opts.isAtTail === false && !breakdown
        ? `
          <div class="usage-history-notice" role="status">
            <span>Detailed category, credit &amp; efficiency breakdown is computed at Live Tail</span>
            ${
              opts.onJumpToLive
                ? `<button type="button" class="usage-jump-live-btn" data-usage-jump-live>Jump to Live</button>`
                : ""
            }
          </div>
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

    const activeCategoryChipHtml =
      this.categoryFilter !== "all"
        ? `<button
            type="button"
            class="filter-chip usage-filter-chip usage-cat-active-chip"
            data-usage-clear-category
            aria-pressed="true"
            title="Clear category filter"
          >Category: ${escHtml(WORK_CATEGORY_LABELS[this.categoryFilter])} ×</button>`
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
            <option value="credits" ${this.sortBy === "credits" ? "selected" : ""}>Sort: Credits</option>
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
          ${activeCategoryChipHtml}
          ${
            hasActiveFilters
              ? `<button type="button" class="usage-clear-btn" data-usage-clear-filters>Clear</button>`
              : ""
          }
        </div>
      </div>
    `;

    const sessionTotalTokens = Math.max(1, summary.totalTokens);
    const cacheSplitKnown = breakdown?.composition.cacheSplitKnown ?? false;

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
              const bdAg = breakdownByAgent.get(a.id);
              const name = formatActorName(a.id, opts.labelMap, a.label);
              const isMain = rootAgent ? a.id === rootAgent.id : false;
              const st = getStatusStyle(a.status);
              const modelName = u?.model || a.model || bdAg?.model || "Unknown";
              const tier = u?.tier ?? bdAg?.tier;
              const role = (a.role || bdAg?.role || "").trim();
              const showRole =
                role.length > 0 &&
                role.toLowerCase() !== name.toLowerCase() &&
                role.toLowerCase() !== (a.label ?? "").toLowerCase();

              const total = u?.totalTokens ?? bdAg?.totalTokens ?? 0;
              const uncachedIn =
                u?.inputTokens ?? bdAg?.uncachedInputTokens ?? 0;
              const output = u?.outputTokens ?? bdAg?.outputTokens ?? 0;
              const cached = u?.cachedTokens ?? 0;
              const cacheRead = u?.cacheReadTokens ?? bdAg?.cacheReadTokens;
              const cacheWrite = u?.cacheWriteTokens ?? bdAg?.cacheWriteTokens;
              const reasoningTok = u?.reasoningTokens ?? bdAg?.reasoningTokens;
              const fresh = uncachedIn + output;
              const agentSharePct =
                bdAg?.sharePercent ??
                (sessionTotalTokens > 0
                  ? Math.round((total / sessionTotalTokens) * 1000) / 10
                  : 0);
              const agentCachePct =
                bdAg?.cacheHitRate ??
                (uncachedIn + cached > 0
                  ? Math.round((cached / (uncachedIn + cached)) * 100)
                  : 0);
              const agentCost = u?.costUsd ?? bdAg?.costUsd;
              const agentCredits =
                u?.credits ??
                bdAg?.credits ??
                (typeof agentCost === "number" ? agentCost * 100 : undefined);
              const agentPr = u?.premiumRequests ?? bdAg?.premiumRequests;
              const agentTurns = u?.turns ?? bdAg?.turns ?? 0;
              const domCat = u?.dominantCategory ?? bdAg?.dominantCategory;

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

              const hasGranular =
                cacheRead !== undefined ||
                cacheWrite !== undefined ||
                reasoningTok !== undefined;
              const effReason = Math.min(output, Math.max(0, reasoningTok ?? 0));
              const effNonReasonOut = Math.max(0, output - effReason);
              const effCacheRead = cacheRead ?? cached;
              const effCacheWrite = cacheWrite ?? 0;

              const relScale =
                maxAgentTokens > 0 ? (total / maxAgentTokens) * 100 : 0;
              const tokDenom = hasGranular
                ? Math.max(
                    1,
                    uncachedIn +
                      effCacheRead +
                      effCacheWrite +
                      effNonReasonOut +
                      effReason
                  )
                : Math.max(1, uncachedIn + output + cached);

              const segBarHtml = hasGranular
                ? (() => {
                    const wIn = (uncachedIn / tokDenom) * relScale;
                    const wCR = (effCacheRead / tokDenom) * relScale;
                    const wCW = (effCacheWrite / tokDenom) * relScale;
                    const wOut = (effNonReasonOut / tokDenom) * relScale;
                    const wReas = (effReason / tokDenom) * relScale;
                    const splitHere =
                      cacheSplitKnown && (cacheRead !== undefined || cacheWrite !== undefined);
                    return splitHere
                      ? `
                        ${wIn > 0 ? `<span class="tok-seg tok-in" style="width:${wIn.toFixed(1)}%"></span>` : ""}
                        ${wCR > 0 ? `<span class="tok-seg tok-cache" style="width:${wCR.toFixed(1)}%"></span>` : ""}
                        ${wCW > 0 ? `<span class="tok-seg tok-cache-write" style="width:${wCW.toFixed(1)}%"></span>` : ""}
                        ${wOut > 0 ? `<span class="tok-seg tok-out" style="width:${wOut.toFixed(1)}%"></span>` : ""}
                        ${wReas > 0 ? `<span class="tok-seg tok-reason" style="width:${wReas.toFixed(1)}%"></span>` : ""}
                      `
                      : `
                        ${wIn > 0 ? `<span class="tok-seg tok-in" style="width:${wIn.toFixed(1)}%"></span>` : ""}
                        ${wCR + wCW > 0 ? `<span class="tok-seg tok-cache" style="width:${(wCR + wCW).toFixed(1)}%"></span>` : ""}
                        ${wOut > 0 ? `<span class="tok-seg tok-out" style="width:${wOut.toFixed(1)}%"></span>` : ""}
                        ${wReas > 0 ? `<span class="tok-seg tok-reason" style="width:${wReas.toFixed(1)}%"></span>` : ""}
                      `;
                  })()
                : (() => {
                    const inW = (uncachedIn / tokDenom) * relScale;
                    const outW = (output / tokDenom) * relScale;
                    const cacheW = (cached / tokDenom) * relScale;
                    return `
                      ${inW > 0 ? `<span class="tok-seg tok-in" style="width:${inW.toFixed(1)}%"></span>` : ""}
                      ${outW > 0 ? `<span class="tok-seg tok-out" style="width:${outW.toFixed(1)}%"></span>` : ""}
                      ${cacheW > 0 ? `<span class="tok-seg tok-cache" style="width:${cacheW.toFixed(1)}%"></span>` : ""}
                    `;
                  })();

              const legendHtml = hasGranular
                ? `
                    <span><i class="sw sw-in" aria-hidden="true"></i>In ${fmtTokens(uncachedIn)}</span>
                    ${
                      cacheSplitKnown && (cacheRead !== undefined || cacheWrite !== undefined)
                        ? `<span><i class="sw sw-cache-read" aria-hidden="true"></i>CR ${fmtTokens(effCacheRead)}</span>
                           ${effCacheWrite > 0 ? `<span><i class="sw sw-cache-write" aria-hidden="true"></i>CW ${fmtTokens(effCacheWrite)}</span>` : ""}`
                        : `<span><i class="sw sw-cache" aria-hidden="true"></i>Cache ${fmtTokens(effCacheRead + effCacheWrite)} (${agentCachePct}%)</span>`
                    }
                    <span><i class="sw sw-out" aria-hidden="true"></i>Out ${fmtTokens(effNonReasonOut)}</span>
                    ${effReason > 0 ? `<span><i class="sw sw-reason" aria-hidden="true"></i>Reason ${fmtTokens(effReason)}</span>` : ""}
                  `
                : `
                    <span><i class="sw sw-in" aria-hidden="true"></i>In ${fmtTokens(uncachedIn)}</span>
                    <span><i class="sw sw-out" aria-hidden="true"></i>Out ${fmtTokens(output)}</span>
                    <span><i class="sw sw-cache" aria-hidden="true"></i>Cache ${fmtTokens(cached)} (${agentCachePct}%)</span>
                  `;

              const primaryMetricHtml =
                this.metricMode === "credits"
                  ? `<strong class="usage-agent-total">${escHtml(formatCredits(agentCredits))}</strong>
                     <span class="usage-agent-cum muted">${escHtml(fmtUsd(agentCost) || "$0.00")} · ${fmtTokens(total)} tot</span>`
                  : this.metricMode === "percent"
                    ? `<strong class="usage-agent-total">${agentSharePct.toFixed(1)}%</strong>
                       <span class="usage-agent-cum muted">${fmtTokens(fresh)} fresh · ${escHtml(formatCredits(agentCredits))}</span>`
                    : `<strong class="usage-agent-total">${fmtTokens(fresh)} fresh</strong>
                       <span class="usage-agent-cum muted">${fmtTokens(total)} tot${agentCredits !== undefined ? ` · ${escHtml(formatCredits(agentCredits))}` : ""}</span>`;

              const isSelected = opts.selectedAgentId === a.id;
              const barAriaLabel = `${name} tokens: ${fmtTokens(fresh)} fresh (${fmtTokens(uncachedIn)} in, ${fmtTokens(output)} out), ${fmtTokens(cached)} cached (${agentCachePct}%), ${fmtTokens(total)} total`;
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
                      ${tier ? `<span class="tier-pill tier-${escHtml(tier)}">${escHtml(TIER_LABELS[tier] ?? tier)}</span>` : ""}
                      ${showRole ? `<span class="usage-role-chip">${escHtml(trunc(role, 24))}</span>` : ""}
                    </div>
                    <div class="usage-agent-metrics">
                      ${primaryMetricHtml}
                    </div>
                  </div>

                  <div class="usage-model-row">
                    <span class="usage-model-pill" title="Model (${escHtml(u?.modelSource ?? "unknown")})">${escHtml(trunc(modelName, 34))}</span>
                    ${
                      u?.usageSource === "estimated"
                        ? `<span class="pill tool">~Est.</span>`
                        : `<span class="pill ok">Exact</span>`
                    }
                    ${domCat ? `<span class="usage-dom-cat-chip">${escHtml(WORK_CATEGORY_LABELS[domCat] ?? domCat)}</span>` : ""}
                    ${agentTurns > 0 ? `<span class="usage-turns-chip muted">${agentTurns} ${agentTurns === 1 ? "turn" : "turns"}</span>` : ""}
                    ${agentPr !== undefined ? `<span class="usage-pr-chip">${escHtml(formatPr(agentPr))}</span>` : ""}
                    ${
                      this.metricMode !== "credits" && agentCost
                        ? `<span class="usage-cost-chip">${escHtml(fmtUsd(agentCost))}</span>`
                        : ""
                    }
                  </div>

                  <div class="usage-bar-group">
                    <div class="tok-stack-track" role="img" aria-label="${escHtml(barAriaLabel)}">
                      ${segBarHtml}
                    </div>
                    <div class="tok-chip-legend">
                      ${legendHtml}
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

    const countLabel = hasActiveFilters
      ? `${filteredSortedAgents.length} / ${aiAgents.length}`
      : `${aiAgents.length}`;

    this.container.innerHTML = `
      <div class="usage-dashboard">
        ${this.renderControlsBarHtml(srcBadge, mcpAppMode)}
        ${this.renderGlossaryHtml()}
        ${historyNoticeHtml}

        <section class="usage-kpi-strip" aria-label="Session token, credit, context, and model KPIs">
          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Fresh Tokens</span>
              <span class="pill ${srcBadge.cls}">${srcBadge.label}</span>
            </div>
            <div class="usage-kpi-val">
              <b>${fmtTokens(freshTokens)}</b>
              <span class="usage-kpi-tot muted">/ ${fmtTokens(summary.totalTokens)} tot</span>
            </div>
            <small class="muted usage-kpi-meta">Cache Hit ${cacheHitPct.toFixed(1)}% · ${effectiveMult.toFixed(2)}× mult</small>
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
              <span>Credits &amp; Cost</span>
              <span class="pill ${creditBadge.cls}">${creditBadge.label}</span>
            </div>
            <div class="usage-kpi-val">
              <b>${escHtml(formatCredits(creditsVal))}</b>
              <span class="usage-kpi-tot muted">${escHtml(fmtUsd(costUsdVal) || "$0.00")}</span>
            </div>
            <small class="muted usage-kpi-meta">${prVal !== undefined ? `<span class="usage-pr-chip">${escHtml(formatPr(prVal))}</span> · ` : ""}1 cr = $0.01 USD</small>
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Models &amp; Tiers</span>
            </div>
            <div class="usage-kpi-val">
              <b>${modelsForCard.length}</b>
              <span class="usage-kpi-tot muted" title="${escHtml(tierSplit.title)}">${escHtml(tierSplit.text)}</span>
            </div>
            <small class="muted usage-kpi-meta">${aiAgents.length}a · ${totalTools}t · ${totalTurns} ${totalTurns === 1 ? "turn" : "turns"}</small>
          </div>
        </section>

        ${this.renderInsightsStripHtml(breakdown?.insights, opts)}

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

        ${this.renderCompositionCardHtml(breakdown)}

        ${this.renderCategoryCardHtml(breakdown?.byCategory, isNarrow)}

        ${this.renderModelsAndTiersCardHtml(modelsForCard, breakdown?.byTier, isNarrow)}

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

  private renderWindowedView(
    opts: UsageDashboardRenderOptions,
    entry: { loading: boolean; seq: number; res?: UsageBreakdownResponse } | undefined,
    isNarrow: boolean
  ): void {
    const mcpAppMode = Boolean(opts.scopeContext?.mcpAppMode);
    const res = entry?.res;
    const isLoading = Boolean(entry?.loading);
    const scope = res?.scope ?? {
      window: this.windowScope,
      ide: opts.scopeContext?.ide,
      project: opts.scopeContext?.project,
      workspace: opts.scopeContext?.workspace,
      sessionCount: 0,
      sessionIds: [],
    };
    const summary = res?.summary;
    const breakdown = res?.breakdown;
    const srcBadge = usageSourceBadge(summary?.usageSource ?? "estimated");

    const scopeParts: string[] = [
      `${WINDOW_LABELS[this.windowScope]}`,
      `${scope.sessionCount} ${scope.sessionCount === 1 ? "session" : "sessions"}`,
    ];
    if (scope.ide && scope.ide !== "all") scopeParts.push(scope.ide);
    if (scope.project) scopeParts.push(scope.project);
    else if (scope.workspace) {
      const wsBase = scope.workspace.replace(/\\/g, "/").split("/").filter(Boolean).pop();
      if (wsBase) scopeParts.push(wsBase);
    }

    const scopeBannerHtml = `
      <div class="usage-window-banner" role="region" aria-label="Aggregated window scope">
        <div class="usage-window-scope-pills">
          <span class="pill dispatch">Scope: ${escHtml(scopeParts.join(" · "))}</span>
          ${isLoading ? `<span class="muted usage-window-loading" role="status">Loading…</span>` : ""}
        </div>
        <button type="button" class="usage-window-back-btn" data-usage-window="session">Back to Session</button>
      </div>
    `;

    if (res && !res.ok && !isLoading) {
      this.container.innerHTML = `
        <div class="usage-dashboard">
          ${this.renderControlsBarHtml(srcBadge, mcpAppMode)}
          ${this.renderGlossaryHtml()}
          ${scopeBannerHtml}
          <div class="usage-explain-note usage-window-error" role="status">
            <span class="usage-window-error-msg">${escHtml(res.error || "Unable to load aggregated telemetry breakdown.")}</span>
            <button type="button" class="usage-window-retry-btn" data-usage-window-retry>Retry</button>
          </div>
        </div>
      `;
      return;
    }

    if ((!res || !res.ok) && isLoading) {
      this.container.innerHTML = `
        <div class="usage-dashboard" aria-busy="true">
          ${this.renderControlsBarHtml(srcBadge, mcpAppMode)}
          ${this.renderGlossaryHtml()}
          ${scopeBannerHtml}
          <div class="empty-state" role="status">Aggregating ${escHtml(WINDOW_LABELS[this.windowScope])} telemetry…</div>
        </div>
      `;
      return;
    }

    if (!res || !breakdown || !summary || scope.sessionCount === 0) {
      this.container.innerHTML = `
        <div class="usage-dashboard">
          ${this.renderControlsBarHtml(srcBadge, mcpAppMode)}
          ${this.renderGlossaryHtml()}
          ${scopeBannerHtml}
          <div class="empty-state">No sessions found in the ${escHtml(WINDOW_LABELS[this.windowScope])} window for this scope.</div>
        </div>
      `;
      return;
    }

    const comp = breakdown.composition;
    const creditBadge = usageSourceBadge(breakdown.totals.creditSource);
    const peakZone = getContextZone(summary.peakContextPercent);
    const totalTools = breakdown.byAgent.reduce((s, a) => s + a.toolCalls, 0);
    const tierSplit = formatTierSplitSummary(
      breakdown.byTier,
      breakdown.byModel,
      []
    );

    this.container.innerHTML = `
      <div class="usage-dashboard">
        ${this.renderControlsBarHtml(srcBadge, mcpAppMode)}
        ${this.renderGlossaryHtml()}
        ${scopeBannerHtml}

        <section class="usage-kpi-strip" aria-label="Aggregated window token, credit, context, and model KPIs">
          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Fresh Tokens</span>
              <span class="pill ${srcBadge.cls}">${srcBadge.label}</span>
            </div>
            <div class="usage-kpi-val">
              <b>${fmtTokens(comp.freshTokens)}</b>
              <span class="usage-kpi-tot muted">/ ${fmtTokens(comp.totalTokens)} tot</span>
            </div>
            <small class="muted usage-kpi-meta">Cache Hit ${comp.cacheHitRate.toFixed(1)}% · ${comp.effectiveMultiplier.toFixed(2)}× mult</small>
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Peak Context</span>
              <span class="zone-pill zone-${peakZone.cssClass}">${escHtml(peakZone.label)}</span>
            </div>
            <div class="usage-kpi-val">
              <b class="kpi-${peakZone.cssClass}">${summary.peakContextPercent.toFixed(1)}%</b>
            </div>
            <small class="muted">Across ${scope.sessionCount} ${scope.sessionCount === 1 ? "session" : "sessions"}</small>
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Credits &amp; Cost</span>
              <span class="pill ${creditBadge.cls}">${creditBadge.label}</span>
            </div>
            <div class="usage-kpi-val">
              <b>${escHtml(formatCredits(breakdown.totals.credits))}</b>
              <span class="usage-kpi-tot muted">${escHtml(fmtUsd(breakdown.totals.costUsd) || "$0.00")}</span>
            </div>
            <small class="muted usage-kpi-meta">${breakdown.totals.premiumRequests !== undefined ? `<span class="usage-pr-chip">${escHtml(formatPr(breakdown.totals.premiumRequests))}</span> · ` : ""}1 cr = $0.01 USD</small>
          </div>

          <div class="usage-kpi">
            <div class="usage-kpi-top">
              <span>Models &amp; Tiers</span>
            </div>
            <div class="usage-kpi-val">
              <b>${breakdown.byModel.length}</b>
              <span class="usage-kpi-tot muted" title="${escHtml(tierSplit.title)}">${escHtml(tierSplit.text)}</span>
            </div>
            <small class="muted usage-kpi-meta">${breakdown.byAgent.length}a · ${totalTools}t · ${breakdown.totals.turns} ${breakdown.totals.turns === 1 ? "turn" : "turns"}</small>
          </div>
        </section>

        ${this.renderInsightsStripHtml(breakdown.insights, opts)}

        ${this.renderCompositionCardHtml(breakdown)}

        ${this.renderCategoryCardHtml(breakdown.byCategory, isNarrow)}

        ${this.renderModelsAndTiersCardHtml(breakdown.byModel, breakdown.byTier, isNarrow)}
      </div>
    `;
  }
}
