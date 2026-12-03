import {
  fetchRetrospectives,
  fetchSessionRetrospective,
  fetchUsageInsights,
} from "../api.js";
import { ContextPoolPanel } from "../components/ContextPoolPanel.js";
import type {
  ActionableEfficiencyInsight,
  EmbedScope,
  HostIde,
  IdeFilter,
  ModelTier,
  RecentSessionInsightRow,
  RetrospectiveFileEntry,
  SessionRetrospectivePacket,
  UsageInsightsMetric,
  UsageInsightsResponse,
  UsageInsightsWindow,
  UsageTrendBucket,
} from "../types.js";
import {
  copyTextSafe,
  escHtml,
  fmtTokens,
  fmtUsd,
  getContextZone,
  getIdeMeta,
  trunc,
} from "../utils.js";

const WINDOW_OPTIONS: Array<{ id: UsageInsightsWindow; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All" },
];

const METRIC_OPTIONS: Array<{ id: UsageInsightsMetric; label: string }> = [
  { id: "credits", label: "Credits" },
  { id: "tokens", label: "Tokens" },
  { id: "percent", label: "%" },
];

const IDE_OPTIONS: Array<{ id: IdeFilter; label: string }> = [
  { id: "all", label: "All IDEs" },
  { id: "antigravity", label: "Antigravity" },
  { id: "claude-code", label: "Claude Code" },
  { id: "copilot-vscode", label: "VS Code" },
];

const TIER_LABELS: Record<ModelTier, string> = {
  fast: "fast",
  balanced: "balanced",
  reasoning: "reasoning",
};

const INSIGHT_CATEGORY_LABELS: Record<string, string> = {
  cache: "Cache",
  model_routing: "Routing",
  context_health: "Context",
  tool_churn: "Tool Churn",
  delegation: "Delegation",
  cost: "Cost",
};

const SEVERITY_ORDER: Record<string, number> = {
  warning: 0,
  opportunity: 1,
  info: 2,
};

function fmtCredits(cr: number | undefined | null): string {
  if (typeof cr !== "number" || !Number.isFinite(cr)) return "—";
  if (cr >= 1000) return `${Math.round(cr).toLocaleString()} cr`;
  return `${cr.toFixed(cr >= 100 || Number.isInteger(cr) ? 0 : 1)} cr`;
}

function fmtPct(val: number | undefined | null, decimals = 1): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "0%";
  const rounded = decimals === 0 ? Math.round(val) : Number(val.toFixed(decimals));
  return `${rounded}%`;
}

function fmtSignedPct(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  const rounded = Math.round(val);
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

function fmtSignedPts(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  const rounded = Number(val.toFixed(1));
  return `${rounded > 0 ? "+" : ""}${rounded} pts`;
}

function fmtGranularity(win: UsageInsightsWindow, bucketCount: number): string {
  if (win === "24h") return `Hourly buckets · 24h (${bucketCount})`;
  if (win === "7d") return `Daily buckets · 7d (${bucketCount})`;
  if (win === "30d") return `Daily buckets · 30d (${bucketCount})`;
  return `Timeline · All (${bucketCount})`;
}

function formatRetroHint(
  lockedIde: HostIde | null,
  sessionId?: string
): { label: string; command: string } {
  const sidArg = sessionId && sessionId !== "latest" ? ` ${sessionId}` : "";
  const command = `/session-retrospective${sidArg}`;
  if (lockedIde === "antigravity") {
    return {
      label: "Run via Antigravity Skill",
      command,
    };
  }
  if (lockedIde === "copilot-vscode") {
    return {
      label: "Run via VS Code Copilot Chat Skill (/retro)",
      command,
    };
  }
  if (lockedIde === "claude-code") {
    return {
      label: "Run via Claude Code Slash Command",
      command,
    };
  }
  return {
    label: "Run via Slash Command / MCP Skill",
    command,
  };
}

function buildFallbackRetrospective(
  insights: UsageInsightsResponse,
  sessionId?: string
): SessionRetrospectivePacket {
  const target =
    (sessionId
      ? insights.recentSessions.find((s) => s.sessionId === sessionId)
      : undefined) ?? insights.recentSessions[0];
  const sum = insights.summary;
  const sessCount = Math.max(1, sum.sessionCount);
  const avgCredits = sum.avgCreditsPerSession || sum.totalCredits / sessCount;
  const avgTotalTokens = sum.totalTokens / sessCount;
  const avgFreshTokens = sum.freshTokens / sessCount;
  const avgCostUsd = sum.avgCostUsdPerSession || sum.totalCostUsd / sessCount;

  const session: RecentSessionInsightRow = target ?? {
    sessionId: sessionId || "latest",
    title: "Latest Session",
    ide: "unknown",
    updatedAt: insights.scope.generatedAt,
    durationSeconds: sum.avgDurationSeconds,
    status: "DONE",
    isMultiAgent: sum.multiAgentSessions > 0,
    agentCount: 1,
    turns: sum.totalTurns,
    toolCalls: sum.totalToolCalls,
    toolErrors: sum.totalToolErrors,
    totalTokens: sum.totalTokens,
    freshTokens: sum.freshTokens,
    cacheHitRate: sum.cacheHitRate,
    costUsd: sum.totalCostUsd,
    credits: sum.totalCredits,
    peakContextPercent: insights.contextHealth.avgPeakContextPercent,
    insightCount: insights.insights.length,
  };

  const creditsDeltaPercent =
    avgCredits > 0 ? ((session.credits - avgCredits) / avgCredits) * 100 : null;
  const sessTokPerTurn =
    session.turns > 0 ? session.totalTokens / session.turns : session.totalTokens;
  const tokensPerTurnDeltaPercent =
    sum.avgTokensPerTurn > 0
      ? ((sessTokPerTurn - sum.avgTokensPerTurn) / sum.avgTokensPerTurn) * 100
      : null;
  const sessErrRate =
    session.toolCalls > 0 ? (session.toolErrors / session.toolCalls) * 100 : 0;

  return {
    ok: true,
    session,
    baseline: {
      window: insights.scope.window,
      sessionCount: sum.sessionCount,
      avgTotalTokens,
      avgFreshTokens,
      avgCredits,
      avgCostUsd,
      avgCacheHitRate: sum.cacheHitRate,
      avgTokensPerTurn: sum.avgTokensPerTurn,
      avgToolErrorRate: sum.toolErrorRate,
      smartZoneAdherencePercent: insights.contextHealth.smartZoneAdherencePercent,
    },
    deltas: {
      creditsDeltaPercent,
      cacheHitDeltaPoints: session.cacheHitRate - sum.cacheHitRate,
      tokensPerTurnDeltaPercent,
      toolErrorDeltaPoints: sessErrRate - sum.toolErrorRate,
    },
    sessionInsights: insights.insights.filter(
      (ins) =>
        !session.sessionId ||
        ins.sampleSessionIds.length === 0 ||
        ins.sampleSessionIds.includes(session.sessionId)
    ),
    roleComparison: [],
    topToolChurn: insights.toolChurn.slice(0, 5),
    priorRetrospectives: [],
  };
}

export interface UsageViewCallbacks {
  onInspectSessionInStudio?: (sessionId: string) => void;
}

export class UsageView {
  private root: HTMLElement;
  private cb: UsageViewCallbacks;

  private windowScope: UsageInsightsWindow = "7d";
  private metricMode: UsageInsightsMetric = "credits";
  private multiOnly = false;
  private ideFilter: IdeFilter = "all";
  private selectedBucketIdx: number | null = null;

  private currentProject = "";
  private currentWorkspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
    mcpAppMode: false,
  };

  private data: UsageInsightsResponse | null = null;
  private retroHistory: RetrospectiveFileEntry[] = [];
  private loading = false;
  private errorMsg: string | null = null;
  private loadSeq = 0;

  private retroDialog: HTMLDialogElement | null = null;
  private retroLoading = false;
  private retroError: string | null = null;
  private retroPacket: SessionRetrospectivePacket | null = null;
  private retroTargetSessionId: string | undefined = undefined;
  private retroReqSeq = 0;
  private retroCmdCopied = false;
  private retroCopyTimer: number | null = null;
  private expandedHistoryFile: string | null = null;
  private focusedSessionId: string | null = null;
  private contextPool: ContextPoolPanel;

  constructor(root: HTMLElement, cb: UsageViewCallbacks = {}) {
    this.root = root;
    this.cb = cb;
    this.contextPool = new ContextPoolPanel();

    this.bindRootEvents();
    this.ensureRetroDialog();
    this.render();
  }

  public dispose(): void {
    this.contextPool.dispose();
    if (this.retroCopyTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.retroCopyTimer);
      this.retroCopyTimer = null;
    }
    if (this.retroDialog?.open) {
      this.retroDialog.close();
    }
    this.retroDialog?.remove();
    this.retroDialog = null;
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = { ...scope };
    this.contextPool.setEmbedScope(scope);
    if (scope.lockedIde) {
      this.ideFilter = scope.lockedIde;
    } else if (!scope.embedMode && !scope.mcpAppMode && this.ideFilter === "all") {
      this.ideFilter = "all";
    }
    this.render();
    if (this.retroDialog?.open) {
      this.renderRetroDialog();
    }
  }

  public async load(
    projectId: string,
    workspace?: string,
    opts?: { focusSessionId?: string; openRetro?: boolean; skipPoolRefresh?: boolean }
  ): Promise<void> {
    this.currentProject = projectId;
    if (workspace !== undefined) {
      this.currentWorkspace = workspace;
    }
    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    const effectiveIde = this.getEffectiveIdeFilter();
    const seq = ++this.loadSeq;

    if (!opts?.skipPoolRefresh) {
      void this.contextPool.load(projectId, effectiveWorkspace);
    }

    this.loading = true;
    this.errorMsg = null;
    this.render();

    const [insightsRes, historyRes] = await Promise.all([
      fetchUsageInsights({
        window: this.windowScope,
        ide: effectiveIde,
        project: projectId || undefined,
        workspace: effectiveWorkspace,
        multiOnly: this.multiOnly,
        limit: 50,
      }),
      fetchRetrospectives({
        project: projectId || undefined,
        workspace: effectiveWorkspace,
        limit: 10,
      }),
    ]);

    if (seq !== this.loadSeq) return;

    this.loading = false;
    if (insightsRes.ok) {
      this.data = insightsRes;
      this.errorMsg = null;
      const bucketLen = insightsRes.trends.length;
      if (bucketLen > 0) {
        if (this.selectedBucketIdx === null || this.selectedBucketIdx >= bucketLen) {
          this.selectedBucketIdx = bucketLen - 1;
        }
      } else {
        this.selectedBucketIdx = null;
      }
    } else {
      this.errorMsg = insightsRes.error || "Unable to load usage insights.";
    }

    if (historyRes.ok) {
      this.retroHistory = historyRes.retrospectives ?? historyRes.files ?? [];
    }

    if (opts?.focusSessionId) {
      this.focusedSessionId = opts.focusSessionId;
    }

    this.render();

    if (opts?.openRetro) {
      void this.openRetrospective(opts.focusSessionId);
    } else if (opts?.focusSessionId) {
      this.focusSession(opts.focusSessionId, false);
    }
  }

  public focusSession(sessionId: string, openRetro = false): void {
    this.focusedSessionId = sessionId;
    if (openRetro) {
      void this.openRetrospective(sessionId);
      return;
    }
    this.root
      .querySelectorAll<HTMLElement>("[data-session-row]")
      .forEach((tr) => {
        tr.classList.toggle(
          "is-focused-row",
          tr.dataset.sessionRow === sessionId
        );
      });
    const row = this.root.querySelector<HTMLElement>(
      `[data-session-row="${CSS.escape(sessionId)}"]`
    );
    row?.scrollIntoView?.({ block: "nearest" });
  }

  private isScopedMode(): boolean {
    return Boolean(this.embedScope.embedMode || this.embedScope.mcpAppMode);
  }

  private getEffectiveIdeFilter(): IdeFilter | undefined {
    if (this.embedScope.lockedIde) {
      return this.embedScope.lockedIde;
    }
    if (this.isScopedMode()) {
      return this.ideFilter === "all" ? undefined : this.ideFilter;
    }
    return this.ideFilter;
  }

  private getEffectiveWorkspace(): string | undefined {
    return this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
  }

  private ensureRetroDialog(): void {
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      return;
    }
    if (this.retroDialog) return;

    const dlg = document.createElement("dialog");
    dlg.className = "retro-dialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "retroDialogTitle");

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

    dlg.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.closest("[data-retro-close]")) {
        dlg.close();
        return;
      }
      const copyBtn = target.closest<HTMLButtonElement>("[data-retro-copy-cmd]");
      if (copyBtn) {
        const cmd = copyBtn.dataset.retroCopyCmd ?? "";
        if (cmd) {
          void copyTextSafe(cmd).then((ok) => {
            this.retroCmdCopied = ok;
            const liveBtn =
              this.retroDialog?.querySelector<HTMLButtonElement>("[data-retro-copy-cmd]") ??
              copyBtn;
            liveBtn.textContent = ok ? "Copied ✓" : "Copy failed";
            liveBtn.setAttribute(
              "aria-label",
              ok ? `Copied ${cmd}` : `Failed to copy ${cmd}`
            );
            if (typeof window !== "undefined") {
              if (this.retroCopyTimer !== null) window.clearTimeout(this.retroCopyTimer);
              this.retroCopyTimer = window.setTimeout(() => {
                this.retroCmdCopied = false;
                this.retroCopyTimer = null;
                const curBtn =
                  this.retroDialog?.querySelector<HTMLButtonElement>("[data-retro-copy-cmd]");
                if (curBtn) {
                  curBtn.textContent = "Copy";
                  curBtn.removeAttribute("aria-label");
                }
              }, 1600);
            }
          });
        }
        return;
      }
      const studioBtn = target.closest<HTMLButtonElement>("[data-retro-inspect-studio]");
      if (studioBtn) {
        const sid = studioBtn.dataset.retroInspectStudio;
        dlg.close();
        if (sid) this.cb.onInspectSessionInStudio?.(sid);
      }
    });

    document.body?.appendChild?.(dlg);
    this.retroDialog = dlg;
  }

  private async openRetrospective(sessionId?: string): Promise<void> {
    this.ensureRetroDialog();
    const targetSid =
      sessionId || this.data?.recentSessions[0]?.sessionId || undefined;
    this.retroTargetSessionId = targetSid;
    this.retroLoading = true;
    this.retroError = null;
    this.retroPacket = null;
    this.retroCmdCopied = false;
    this.renderRetroDialog();
    if (this.retroDialog && !this.retroDialog.open && typeof this.retroDialog.showModal === "function") {
      this.retroDialog.showModal();
    }

    const seq = ++this.retroReqSeq;
    const res = await fetchSessionRetrospective({
      sessionId: targetSid,
      baselineWindow: this.windowScope,
      ide: this.getEffectiveIdeFilter(),
      project: this.currentProject || undefined,
      workspace: this.getEffectiveWorkspace(),
    });
    if (seq !== this.retroReqSeq) return;

    this.retroLoading = false;
    if (res.ok) {
      this.retroPacket = res;
      this.retroError = null;
    } else if (this.data && this.data.ok) {
      this.retroPacket = buildFallbackRetrospective(this.data, targetSid);
      this.retroError = res.unavailable ? null : res.error || null;
    } else {
      this.retroError = res.error || "Unable to load retrospective comparison.";
    }
    this.renderRetroDialog();
  }

  private bindRootEvents(): void {
    this.root.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function") return;

      const winBtn = target.closest<HTMLButtonElement>("[data-usage-insights-window]");
      if (winBtn) {
        const nextWin = winBtn.dataset.usageInsightsWindow as
          | UsageInsightsWindow
          | undefined;
        if (nextWin && nextWin !== this.windowScope) {
          this.windowScope = nextWin;
          this.selectedBucketIdx = null;
          void this.load(this.currentProject, undefined, { skipPoolRefresh: true });
        }
        return;
      }

      const metricBtn = target.closest<HTMLButtonElement>("[data-usage-insights-metric]");
      if (metricBtn) {
        const nextMetric = metricBtn.dataset.usageInsightsMetric as
          | UsageInsightsMetric
          | undefined;
        if (nextMetric && nextMetric !== this.metricMode) {
          this.metricMode = nextMetric;
          this.render();
        }
        return;
      }

      const multiBtn = target.closest<HTMLButtonElement>("[data-usage-multi-only]");
      if (multiBtn) {
        this.multiOnly = !this.multiOnly;
        void this.load(this.currentProject, undefined, { skipPoolRefresh: true });
        return;
      }

      const ideBtn = target.closest<HTMLButtonElement>("[data-usage-ide]");
      if (ideBtn) {
        if (this.isScopedMode()) return;
        const nextIde = ideBtn.dataset.usageIde as IdeFilter | undefined;
        if (nextIde && nextIde !== this.ideFilter) {
          this.ideFilter = nextIde;
          void this.load(this.currentProject, undefined, { skipPoolRefresh: true });
        }
        return;
      }

      const refreshBtn = target.closest<HTMLButtonElement>("[data-usage-refresh]");
      if (refreshBtn) {
        void this.load(this.currentProject);
        return;
      }

      const bucketBtn = target.closest<HTMLButtonElement>("[data-trend-bucket]");
      if (bucketBtn) {
        const idx = Number(bucketBtn.dataset.trendBucket);
        if (Number.isFinite(idx)) {
          this.selectedBucketIdx = idx;
          this.render();
        }
        return;
      }

      const retroBtn = target.closest<HTMLButtonElement>("[data-open-retro]");
      if (retroBtn) {
        const sid = retroBtn.dataset.openRetro || undefined;
        void this.openRetrospective(sid);
        return;
      }

      const jumpHistBtn = target.closest<HTMLButtonElement>("[data-jump-retro-history]");
      if (jumpHistBtn) {
        const card = this.root.querySelector<HTMLElement>("[data-retro-history-card]");
        card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }

      const histToggleBtn = target.closest<HTMLButtonElement>("[data-retro-file-toggle]");
      if (histToggleBtn) {
        const fileName = histToggleBtn.dataset.retroFileToggle ?? "";
        this.expandedHistoryFile =
          this.expandedHistoryFile === fileName ? null : fileName;
        this.render();
        return;
      }

      const studioBtn = target.closest<HTMLButtonElement>("[data-inspect-studio]");
      if (studioBtn) {
        const sid = studioBtn.dataset.inspectStudio;
        if (sid) this.cb.onInspectSessionInStudio?.(sid);
      }
    });
  }

  private renderScopeToolbarHtml(): string {
    const scoped = this.isScopedMode();
    const lockedIde = this.embedScope.lockedIde;
    const ideMeta = lockedIde ? getIdeMeta(lockedIde) : null;
    const ws = this.getEffectiveWorkspace();
    const wsDisplay = ws ? trunc(ws.replace(/\\/g, "/"), 44) : "";

    const scope = this.data?.scope;
    const summaryLine = scope
      ? `Showing ${scope.sessionCount} of ${scope.totalMatchingSessions} sessions${this.multiOnly ? " · Multi-agent only" : ""} · Window ${scope.window}`
      : this.loading
        ? "Aggregating cross-session telemetry…"
        : "Cross-session analytics & efficiency diagnostics";

    const truncPill =
      scope?.truncated
        ? `<span class="pill info">Sampled ${scope.sessionCount} of ${scope.totalMatchingSessions}</span>`
        : "";

    const scopedBadgeHtml =
      scoped && ideMeta
        ? `<span class="pill ok" data-usage-scoped-badge title="${escHtml(ws || ideMeta.label)}">Locked to ${escHtml(ideMeta.label)}${wsDisplay ? ` · ${escHtml(wsDisplay)}` : ""}</span>`
        : "";

    const idePillsHtml = scoped
      ? ""
      : `
        <div class="ide-pills" role="group" aria-label="Filter analytics by IDE">
          ${IDE_OPTIONS.map(
            (opt) => `
              <button
                type="button"
                class="ide-pill"
                data-usage-ide="${opt.id}"
                aria-pressed="${this.ideFilter === opt.id ? "true" : "false"}"
              >${escHtml(opt.label)}</button>
            `
          ).join("")}
        </div>
      `;

    return `
      <section class="usage-scope-bar" aria-label="Usage scope controls">
        <div class="usage-scope-top">
          <div class="usage-page-head">
            <h1 id="usage-heading">Usage &amp; Studio Efficiency Insights</h1>
            <div class="usage-page-sub">
              <span>${escHtml(summaryLine)}</span>
              ${truncPill}
              ${scopedBadgeHtml}
            </div>
          </div>
          <div class="usage-head-actions">
            <button type="button" class="btn-secondary btn-sm" data-usage-refresh ${this.loading ? "disabled" : ""}>${this.loading ? "Refreshing…" : "↻ Refresh"}</button>
            <button type="button" class="btn-secondary btn-sm" data-jump-retro-history>History (${this.retroHistory.length})</button>
            <button type="button" class="btn-primary btn-sm" data-open-retro="">Run Retrospective</button>
          </div>
        </div>

        <div class="usage-filters-row" role="toolbar" aria-label="Usage filters">
          <div class="seg-group" role="group" aria-label="Time window">
            ${WINDOW_OPTIONS.map(
              (w) => `
                <button
                  type="button"
                  class="seg-btn"
                  data-usage-insights-window="${w.id}"
                  aria-pressed="${this.windowScope === w.id ? "true" : "false"}"
                >${escHtml(w.label)}</button>
              `
            ).join("")}
          </div>

          <div class="seg-group" role="group" aria-label="Display metric">
            ${METRIC_OPTIONS.map(
              (m) => `
                <button
                  type="button"
                  class="seg-btn"
                  data-usage-insights-metric="${m.id}"
                  aria-pressed="${this.metricMode === m.id ? "true" : "false"}"
                >${escHtml(m.label)}</button>
              `
            ).join("")}
          </div>

          <button
            type="button"
            class="chip-toggle"
            data-usage-multi-only
            aria-pressed="${this.multiOnly ? "true" : "false"}"
          >Multi-agent only</button>

          ${idePillsHtml}
        </div>
      </section>
    `;
  }

  private renderKpiStripHtml(data: UsageInsightsResponse): string {
    const s = data.summary;
    const ch = data.contextHealth;
    const totalTwoStrike = data.toolChurn.reduce((acc, t) => acc + t.twoStrikeViolations, 0);
    const multiPct =
      s.sessionCount > 0 ? Math.round((s.multiAgentSessions / s.sessionCount) * 100) : 0;

    const spendVal =
      this.metricMode === "credits"
        ? fmtCredits(s.totalCredits)
        : this.metricMode === "tokens"
          ? fmtTokens(s.totalTokens)
          : "100%";
    const freshPct = s.totalTokens > 0 ? Math.round((s.freshTokens / s.totalTokens) * 100) : 0;
    const spendSub =
      this.metricMode === "credits"
        ? `<strong>${escHtml(fmtUsd(s.totalCostUsd) || "$0.00")} USD</strong> · ${fmtCredits(s.avgCreditsPerSession)}/sess`
        : this.metricMode === "tokens"
          ? `<strong>${escHtml(fmtCredits(s.totalCredits))}</strong> (${escHtml(fmtUsd(s.totalCostUsd) || "$0.00")}) · ${fmtTokens(s.avgTokensPerTurn)}/turn`
          : `<strong>${freshPct}% fresh</strong> · ${fmtPct(s.cacheHitRate)} cached`;

    const cacheVal =
      this.metricMode === "tokens"
        ? fmtTokens(s.cacheReadTokens)
        : fmtCredits(s.estimatedCacheSavingsCredits);
    const cacheSavedUsd = fmtUsd(s.estimatedCacheSavingsUsd) || "$0.00";

    const avgVal =
      this.metricMode === "tokens"
        ? `${fmtTokens(s.avgTokensPerTurn)}/t`
        : fmtCredits(s.avgCreditsPerSession);

    return `
      <section class="kpi-container" aria-label="Usage summary KPIs">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-top"><span>Total Spend</span><span class="pill info">${s.sessionCount} sess</span></div>
            <div class="kpi-val">${escHtml(spendVal)}</div>
            <div class="kpi-sub">${spendSub}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-top"><span>Cache Hit &amp; Saved</span><span class="pill ok">${escHtml(fmtPct(s.cacheHitRate))}</span></div>
            <div class="kpi-val">${escHtml(cacheVal)}</div>
            <div class="kpi-sub"><strong>${escHtml(cacheSavedUsd)} saved</strong> · ~${escHtml(fmtCredits(s.estimatedPotentialSavingsCredits))} potential</div>
          </div>
          <div class="kpi-card ${ch.unhandledDriftSessions >= 2 ? "is-warn" : ""}">
            <div class="kpi-top"><span>Smart Zone &lt;=40%</span><span class="pill ${ch.unhandledDriftSessions > 0 ? "warn" : "ok"}">${ch.unhandledDriftSessions} drift</span></div>
            <div class="kpi-val">${escHtml(fmtPct(ch.smartZoneAdherencePercent, 0))}</div>
            <div class="kpi-sub"><strong>${ch.unhandledDriftSessions} unhandled</strong> &gt;=55% w/ 0 handoff</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-top"><span>Tool Churn</span><span class="pill ${totalTwoStrike > 0 ? "err" : "ok"}">${totalTwoStrike} 2-strike</span></div>
            <div class="kpi-val">${escHtml(fmtPct(s.toolErrorRate))}</div>
            <div class="kpi-sub"><strong>${totalTwoStrike}</strong> consecutive-error violations</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-top"><span>Avg / Session</span><span class="pill violet">${multiPct}% multi</span></div>
            <div class="kpi-val">${escHtml(avgVal)}</div>
            <div class="kpi-sub"><strong>${fmtTokens(s.avgTokensPerTurn)}</strong> tok/turn · ${s.totalTurns} turns</div>
          </div>
        </div>
      </section>
    `;
  }

  private renderInsightsStripHtml(insights: ActionableEfficiencyInsight[]): string {
    const sorted = [...insights].sort(
      (a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3)
    );
    const pillCls = sorted.some((i) => i.severity === "warning")
      ? "warn"
      : sorted.length > 0
        ? "info"
        : "ok";
    const pillLabel =
      sorted.length > 0
        ? `${sorted.length} triggered ${sorted.length === 1 ? "rule" : "rules"}`
        : "All clear";

    const bodyHtml =
      sorted.length === 0
        ? `<div class="issue-row ok">✓ No efficiency anomalies triggered in this window — cache hit, tier routing, and Smart Zone adherence look healthy.</div>`
        : `<div class="insights-rail" role="region" tabindex="0" aria-label="Actionable efficiency insights">
            ${sorted
              .map((ins) => {
                const catLabel = INSIGHT_CATEGORY_LABELS[ins.insightCategory] ?? ins.insightCategory;
                const sevCls =
                  ins.severity === "warning"
                    ? "warn"
                    : ins.severity === "opportunity"
                      ? "info"
                      : "violet";
                const savingsText =
                  typeof ins.estimatedSavingsCredits === "number" && ins.estimatedSavingsCredits > 0
                    ? `~${fmtCredits(ins.estimatedSavingsCredits)}`
                    : typeof ins.estimatedSavingsTokens === "number" && ins.estimatedSavingsTokens > 0
                      ? `~${fmtTokens(ins.estimatedSavingsTokens)} tok`
                      : `${ins.sessionCount} sess`;
                const sampleSid = ins.sampleSessionIds[0] ?? "";
                return `
                  <article class="insight-card" data-severity="${escHtml(ins.severity)}">
                    <div>
                      <div class="insight-head">
                        <span class="pill ${sevCls}">${escHtml(ins.severity)} · ${escHtml(catLabel)}</span>
                        ${ins.suggestedTarget ? `<code class="insight-target">${escHtml(trunc(ins.suggestedTarget, 30))}</code>` : ""}
                      </div>
                      <h3 class="insight-title">${escHtml(ins.title)}</h3>
                      <p class="insight-evidence">${escHtml(ins.detail)}</p>
                    </div>
                    <div class="insight-foot">
                      <span class="insight-savings">${escHtml(savingsText)}</span>
                      <button type="button" class="btn-secondary btn-sm" data-open-retro="${escHtml(sampleSid)}">Inspect in Retro</button>
                    </div>
                  </article>
                `;
              })
              .join("")}
          </div>`;

    return `
      <section class="card" aria-labelledby="usage-insights-title">
        <div class="card-head">
          <h2 class="card-title" id="usage-insights-title">Actionable Efficiency Insights</h2>
          <span class="pill ${pillCls}">${escHtml(pillLabel)}</span>
        </div>
        <div class="card-body">${bodyHtml}</div>
      </section>
    `;
  }

  private renderTrendsAndCompositionHtml(data: UsageInsightsResponse): string {
    const trends = data.trends;
    const maxTot = Math.max(1, ...trends.map((b) => Math.max(1, b.totalTokens)));
    const activeIdx =
      this.selectedBucketIdx !== null && trends[this.selectedBucketIdx]
        ? this.selectedBucketIdx
        : trends.length > 0
          ? trends.length - 1
          : null;
    const activeBucket: UsageTrendBucket | null =
      activeIdx !== null ? (trends[activeIdx] ?? null) : null;

    const barsHtml =
      trends.length === 0
        ? `<div class="muted" style="padding:18px;text-align:center;width:100%;">No time-series buckets in this window yet.</div>`
        : trends
            .map((b, idx) => {
              const tot = Math.max(1, b.totalTokens);
              const hPx = Math.max(18, Math.round((tot / maxTot) * 116));
              const cacheRatio = Math.max(0, Math.min(1, b.cacheReadTokens / tot));
              const cacheH = Math.round(cacheRatio * hPx);
              const freshH = Math.max(4, hPx - cacheH);
              const selected = idx === activeIdx;
              const ariaVal =
                this.metricMode === "tokens"
                  ? `${fmtTokens(b.totalTokens)} tokens`
                  : this.metricMode === "percent"
                    ? `${fmtPct(b.cacheHitRate)} cache`
                    : fmtCredits(b.credits);
              return `
                <button
                  type="button"
                  class="trend-col"
                  data-trend-bucket="${idx}"
                  aria-pressed="${selected ? "true" : "false"}"
                  aria-label="${escHtml(b.label)}: ${escHtml(ariaVal)} (${b.sessionCount} sessions)"
                >
                  <div class="trend-col-stack" style="height:${hPx}px;">
                    <div class="trend-seg-fresh" style="height:${freshH}px;"></div>
                    <div class="trend-seg-cache" style="height:${cacheH}px;"></div>
                  </div>
                  <span class="trend-lbl">${escHtml(b.label)}</span>
                </button>
              `;
            })
            .join("");

    const readoutHtml = activeBucket
      ? `
        <span><strong>${escHtml(activeBucket.label)}:</strong> ${
          this.metricMode === "tokens"
            ? `${fmtTokens(activeBucket.totalTokens)} tok (${fmtTokens(activeBucket.freshTokens)} fresh)`
            : this.metricMode === "percent"
              ? `${fmtPct(activeBucket.cacheHitRate)} cache · ${fmtPct(activeBucket.toolErrorRate)} tool err`
              : `${escHtml(fmtCredits(activeBucket.credits))} (${escHtml(fmtUsd(activeBucket.costUsd) || "$0.00")})`
        } · ${activeBucket.sessionCount} sess · err ${escHtml(fmtPct(activeBucket.toolErrorRate))}</span>
        <span class="mono" style="color:var(--emerald)">Cache ${escHtml(fmtPct(activeBucket.cacheHitRate))}</span>
      `
      : `<span>Select a bucket for breakdown</span><span class="mono" style="color:var(--sky)">Fresh vs Cache Read</span>`;

    const comp = data.composition;
    const totTok = Math.max(1, comp.totalTokens);
    const totalCr = Math.max(0, data.summary.totalCredits);
    const compItems = [
      { name: "Cache Read", tok: comp.cacheReadTokens, color: "var(--emerald)" },
      { name: "Cache Write", tok: comp.cacheWriteTokens, color: "var(--cyan)" },
      { name: "Uncached Input", tok: comp.uncachedInputTokens, color: "var(--sky)" },
      { name: "Output", tok: comp.nonReasoningOutputTokens, color: "var(--indigo)" },
      { name: "Reasoning", tok: comp.reasoningTokens, color: "var(--violet)" },
    ].filter((c) => c.tok > 0 || c.name !== "Cache Write");

    const compBarHtml = compItems
      .filter((c) => c.tok > 0)
      .map((c) => {
        const pct = Math.max(1, (c.tok / totTok) * 100);
        return `<div class="stacked-seg" style="width:${pct.toFixed(1)}%;background:${c.color};" title="${escHtml(c.name)}: ${fmtTokens(c.tok)}"></div>`;
      })
      .join("");

    const compLegendHtml = compItems
      .map((c) => {
        const pct = Math.round((c.tok / totTok) * 100);
        const approxCr = (c.tok / totTok) * totalCr;
        const val =
          this.metricMode === "tokens"
            ? fmtTokens(c.tok)
            : this.metricMode === "percent"
              ? `${pct}%`
              : fmtCredits(approxCr);
        return `
          <div class="legend-row">
            <span class="legend-name"><span class="swatch" style="background:${c.color};"></span>${escHtml(c.name)}</span>
            <span class="mono">${escHtml(val)}</span>
          </div>
        `;
      })
      .join("");

    const topCategories = [...data.byCategory]
      .sort((a, b) => b.sharePercent - a.sharePercent)
      .slice(0, 5);
    const catColors = ["var(--sky)", "var(--amber)", "var(--rose)", "var(--violet)", "var(--emerald)"];
    const catsHtml =
      topCategories.length === 0
        ? `<div class="muted">No category attribution available.</div>`
        : topCategories
            .map((c, idx) => {
              const val =
                this.metricMode === "credits"
                  ? fmtCredits(c.credits)
                  : this.metricMode === "tokens"
                    ? fmtTokens(c.totalTokens)
                    : `${Math.round(c.sharePercent)}%`;
              return `
                <div class="cat-row">
                  <span class="cat-name">${escHtml(c.label)}</span>
                  <div class="cat-track"><div class="cat-fill" style="width:${Math.max(2, Math.min(100, c.sharePercent)).toFixed(1)}%;background:${catColors[idx % catColors.length]};"></div></div>
                  <span class="mono">${escHtml(val)}</span>
                </div>
              `;
            })
            .join("");

    const metricLabel =
      this.metricMode === "credits"
        ? "Credits view"
        : this.metricMode === "tokens"
          ? "Token volume view"
          : "Share % view";

    return `
      <div class="split-grid-asym">
        <section class="card" aria-labelledby="usage-trends-title">
          <div class="card-head">
            <h2 class="card-title" id="usage-trends-title">Activity &amp; Spend Trend</h2>
            <span class="pill">${escHtml(fmtGranularity(data.scope.window, trends.length))}</span>
          </div>
          <div class="card-body">
            <div class="trend-chart">
              <div class="trend-bars" role="group" aria-label="Usage trend by bucket">
                ${barsHtml}
              </div>
              <div class="trend-readout">${readoutHtml}</div>
            </div>
          </div>
        </section>

        <section class="card" aria-labelledby="usage-comp-title">
          <div class="card-head">
            <h2 class="card-title" id="usage-comp-title">Token Composition &amp; Work Categories</h2>
            <span class="pill">${escHtml(metricLabel)}</span>
          </div>
          <div class="card-body">
            <div class="stacked-bar" aria-hidden="true">${compBarHtml}</div>
            <div class="legend-grid">${compLegendHtml}</div>
            <hr class="usage-divider" />
            <div class="cat-list">${catsHtml}</div>
          </div>
        </section>
      </div>
    `;
  }

  private renderDiagnosticsHtml(data: UsageInsightsResponse): string {
    const scoped = this.isScopedMode();
    const mismatchCount = data.byRole.filter(
      (r) =>
        r.reasoningBleedCredits > 0 ||
        (r.configuredTier && r.observedTiers.some((t) => t !== r.configuredTier && t === "reasoning" && r.configuredTier !== "reasoning"))
    ).length;

    const rolesBodyHtml =
      data.byRole.length === 0
        ? `<tr><td colspan="6" class="muted">No role telemetry recorded in this window.</td></tr>`
        : data.byRole
            .map((r) => {
              const cfg = r.configuredTier ? TIER_LABELS[r.configuredTier] : "auto";
              const obs = r.observedTiers[0] ? TIER_LABELS[r.observedTiers[0]] : "—";
              const hasBleed = r.reasoningBleedCredits > 0;
              const spend =
                this.metricMode === "tokens"
                  ? fmtTokens(r.totalTokens)
                  : this.metricMode === "percent"
                    ? `${r.sharePercent.toFixed(1)}%`
                    : fmtCredits(r.credits);
              return `
                <tr>
                  <th scope="row">${escHtml(r.label || r.agentKey)}</th>
                  <td data-label="Tier">${escHtml(cfg)} → <strong style="color:${hasBleed ? "#fda4af" : "#6ee7b7"}">${escHtml(obs)}</strong>${hasBleed ? ` <span class="pill err">Bleed ${escHtml(fmtCredits(r.reasoningBleedCredits))}</span>` : ""}</td>
                  <td data-label="Turns" class="mono">${r.turns}</td>
                  <td data-label="Cache" class="mono">${escHtml(fmtPct(r.cacheHitRate, 0))}</td>
                  <td data-label="SZ %" class="mono">${escHtml(fmtPct(r.smartZoneRatePercent, 0))}</td>
                  <td data-label="Spend" class="mono">${escHtml(spend)}</td>
                </tr>
              `;
            })
            .join("");

    const totalTwoStrike = data.toolChurn.reduce((s, t) => s + t.twoStrikeViolations, 0);
    const churnBodyHtml =
      data.toolChurn.length === 0
        ? `<tr><td colspan="5" class="muted">No tool churn or 2-strike violations detected.</td></tr>`
        : data.toolChurn
            .map((t) => `
              <tr>
                <th scope="row">${escHtml(t.toolName)}</th>
                <td data-label="Calls / Err" class="mono">${t.calls} / ${t.errors}</td>
                <td data-label="Bursts" class="mono">${t.repeatBurstCount}</td>
                <td data-label="2-Strike">${t.twoStrikeViolations > 0 ? `<span class="pill err">${t.twoStrikeViolations}</span>` : `<span class="pill ok">0</span>`}</td>
                <td data-label="Waste" class="mono">${fmtTokens(t.estimatedWasteTokens)} tok</td>
              </tr>
            `)
            .join("");

    const ch = data.contextHealth;
    const totalRuns = Math.max(
      1,
      ch.smartZoneCount + ch.driftZoneCount + ch.compactZoneCount
    );
    const szPct = Math.round((ch.smartZoneCount / totalRuns) * 100);
    const drPct = Math.round((ch.driftZoneCount / totalRuns) * 100);
    const cpPct = Math.max(0, 100 - szPct - drPct);
    const del = data.delegation;

    const ideCardHtml = scoped
      ? ""
      : `
        <section class="card standalone-only" id="ide-comparison-card" aria-labelledby="ide-comp-title">
          <div class="card-head">
            <h2 class="card-title" id="ide-comp-title">IDE Benchmark Comparison</h2>
            <span class="pill">Standalone Multi-IDE</span>
          </div>
          <div class="card-body">
            <div class="table-region" role="region" tabindex="0" aria-labelledby="ide-comp-title">
              <table class="data-table">
                <caption>Cross-IDE efficiency comparison for current window</caption>
                <thead>
                  <tr>
                    <th scope="col">IDE</th>
                    <th scope="col">Sessions</th>
                    <th scope="col">Cache %</th>
                    <th scope="col">Avg/Sess</th>
                    <th scope="col">SZ %</th>
                  </tr>
                </thead>
                <tbody>
                  ${
                    data.byIde.length === 0
                      ? `<tr><td colspan="5" class="muted">No cross-IDE sessions in this scope.</td></tr>`
                      : data.byIde
                          .map((i) => {
                            const meta = getIdeMeta(i.ide);
                            return `
                              <tr>
                                <th scope="row">${escHtml(meta.label)}</th>
                                <td data-label="Sessions" class="mono">${i.sessionCount}</td>
                                <td data-label="Cache %" class="mono">${escHtml(fmtPct(i.cacheHitRate))}</td>
                                <td data-label="Avg/Sess" class="mono">${escHtml(fmtCredits(i.avgCreditsPerSession))}</td>
                                <td data-label="SZ %" class="mono">${escHtml(fmtPct(i.smartZoneRatePercent, 0))}</td>
                              </tr>
                            `;
                          })
                          .join("")
                  }
                </tbody>
              </table>
            </div>
          </div>
        </section>
      `;

    return `
      <div class="split-grid">
        <section class="card" aria-labelledby="roles-title">
          <div class="card-head">
            <h2 class="card-title" id="roles-title">Role Leaderboard &amp; Tier Compliance</h2>
            <span class="pill ${mismatchCount > 0 ? "warn" : "ok"}">${mismatchCount} tier ${mismatchCount === 1 ? "mismatch" : "mismatches"}</span>
          </div>
          <div class="card-body">
            <div class="table-region" role="region" tabindex="0" aria-labelledby="roles-title">
              <table class="data-table">
                <caption>Configured role tier vs observed runtime tier and Smart Zone adherence</caption>
                <thead>
                  <tr>
                    <th scope="col">Role</th>
                    <th scope="col">Cfg → Obs Tier</th>
                    <th scope="col">Turns</th>
                    <th scope="col">Cache</th>
                    <th scope="col">SZ %</th>
                    <th scope="col">Spend</th>
                  </tr>
                </thead>
                <tbody>${rolesBodyHtml}</tbody>
              </table>
            </div>
          </div>
        </section>

        <section class="card" aria-labelledby="churn-title">
          <div class="card-head">
            <h2 class="card-title" id="churn-title">Tool Churn &amp; 2-Strike Violations</h2>
            <span class="pill ${totalTwoStrike > 0 ? "err" : "ok"}">${totalTwoStrike} two-strike</span>
          </div>
          <div class="card-body">
            <div class="table-region" role="region" tabindex="0" aria-labelledby="churn-title">
              <table class="data-table">
                <caption>High-error or repetitive tool calls across evaluated sessions</caption>
                <thead>
                  <tr>
                    <th scope="col">Tool</th>
                    <th scope="col">Calls / Err</th>
                    <th scope="col">Bursts</th>
                    <th scope="col">2-Strike</th>
                    <th scope="col">Waste</th>
                  </tr>
                </thead>
                <tbody>${churnBodyHtml}</tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <div class="split-grid ${scoped ? "is-single-col" : ""}" id="diagnostics-bottom-grid">
        <section class="card" aria-labelledby="ctx-health-title">
          <div class="card-head">
            <h2 class="card-title" id="ctx-health-title">Context Health &amp; Delegation Overhead</h2>
            <span class="pill ok">Smart Zone &lt;= 40%</span>
          </div>
          <div class="card-body">
            <div class="health-meter" role="img" aria-label="Agent runs by context zone: ${szPct}% Smart Zone, ${drPct}% Drift, ${cpPct}% Compact">
              <div style="width:${szPct}%;background:var(--emerald);" title="Smart Zone ${szPct}% (${ch.smartZoneCount})"></div>
              <div style="width:${drPct}%;background:var(--amber);" title="Drift Zone ${drPct}% (${ch.driftZoneCount})"></div>
              <div style="width:${cpPct}%;background:var(--rose);" title="Compact Zone ${cpPct}% (${ch.compactZoneCount})"></div>
            </div>
            <div class="health-grid">
              <div class="mini-stat"><span>Handoffs @55%</span><b>${ch.handoffsRecorded} / ${ch.handoffThresholdCrossings}</b></div>
              <div class="mini-stat"><span>Orch Share</span><b>${escHtml(fmtPct(del.orchestrationSharePercent, 0))}</b></div>
              <div class="mini-stat"><span>Trivial Spawns</span><b style="color:${del.trivialSubagentSpawns > 0 ? "#fde68a" : "var(--text-strong)"};">${del.trivialSubagentSpawns} / ${del.totalSubagentSpawns}</b></div>
            </div>
          </div>
        </section>

        ${ideCardHtml}
      </div>
    `;
  }

  private renderSessionsAndHistoryHtml(data: UsageInsightsResponse): string {
    const scoped = this.isScopedMode();
    const sessionsBodyHtml =
      data.recentSessions.length === 0
        ? `<tr><td colspan="4" class="muted">No matching sessions in this window.</td></tr>`
        : data.recentSessions
            .map((s) => {
              const zone = getContextZone(s.peakContextPercent);
              const ideLabel = getIdeMeta(s.ide).label;
              const metricText =
                this.metricMode === "tokens"
                  ? fmtTokens(s.totalTokens)
                  : this.metricMode === "percent"
                    ? `${fmtPct(s.cacheHitRate)} cache`
                    : fmtCredits(s.credits);
              const titleText = trunc(s.title || s.sessionId, 38);
              const isFocused = this.focusedSessionId === s.sessionId;
              return `
                <tr class="${isFocused ? "is-focused-row" : ""}" data-session-row="${escHtml(s.sessionId)}">
                  <th scope="row">
                    <div>${escHtml(titleText)}</div>
                    <div class="session-row-sub">${scoped ? "" : `${escHtml(ideLabel)} · `}${s.isMultiAgent ? `Multi-agent (${s.agentCount}a)` : "Solo"}</div>
                  </th>
                  <td data-label="Metrics" class="mono">${escHtml(metricText)} · ${escHtml(fmtPct(s.cacheHitRate))} cache</td>
                  <td data-label="Peak Ctx"><span class="pill ${zone.cssClass}">${Math.round(s.peakContextPercent)}%</span></td>
                  <td data-label="Actions">
                    <div class="session-row-actions">
                      <button type="button" class="btn-primary btn-sm" data-open-retro="${escHtml(s.sessionId)}">Retro</button>
                      <button type="button" class="btn-secondary btn-sm" data-inspect-studio="${escHtml(s.sessionId)}">Studio</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join("");

    const histEntries = this.retroHistory.slice(0, 6);
    const histBodyHtml =
      histEntries.length === 0
        ? `<div class="muted" style="font-size:12px;">No persisted retrospectives in <code>docs/retrospectives/</code> yet. Run <code>/session-retrospective</code> after a session to save compact learnings.</div>`
        : histEntries
            .map((f) => {
              const expanded = this.expandedHistoryFile === f.fileName;
              const sizeLabel =
                typeof f.sizeBytes === "number"
                  ? `${(f.sizeBytes / 1024).toFixed(1)} KB`
                  : f.date;
              return `
                <div class="mini-stat retro-hist-item">
                  <div class="retro-hist-head">
                    <code class="retro-hist-file">${escHtml(f.fileName)}</code>
                    <div class="retro-hist-meta">
                      <span class="pill">${escHtml(sizeLabel)}</span>
                      ${
                        f.content
                          ? `<button type="button" class="btn-secondary btn-sm" data-retro-file-toggle="${escHtml(f.fileName)}" aria-expanded="${expanded ? "true" : "false"}">${expanded ? "Hide" : "Read"}</button>`
                          : ""
                      }
                    </div>
                  </div>
                  <span class="retro-hist-summary">${escHtml(f.summaryLine || f.title || "Retrospective summary")}</span>
                  ${
                    expanded && f.content
                      ? `<pre class="diff-pre">${escHtml(f.content)}</pre>`
                      : ""
                  }
                </div>
              `;
            })
            .join("");

    return `
      <div class="split-grid-asym">
        <section class="card" aria-labelledby="sessions-title">
          <div class="card-head">
            <h2 class="card-title" id="sessions-title">Recent Sessions &amp; Baseline Comparison</h2>
            <span class="pill">Click Retro to compare vs baseline</span>
          </div>
          <div class="card-body">
            <div class="table-region" role="region" tabindex="0" aria-labelledby="sessions-title">
              <table class="data-table">
                <caption>Recent sessions with peak context zone and retrospective actions</caption>
                <thead>
                  <tr>
                    <th scope="col">Session</th>
                    <th scope="col">Metrics</th>
                    <th scope="col">Peak Ctx</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>${sessionsBodyHtml}</tbody>
              </table>
            </div>
          </div>
        </section>

        <section class="card" data-retro-history-card aria-labelledby="retro-hist-title">
          <div class="card-head">
            <h2 class="card-title" id="retro-hist-title">Retrospective History (docs/retrospectives/)</h2>
            <span class="pill">${this.retroHistory.length} saved · &lt;= 4 KB cap</span>
          </div>
          <div class="card-body">${histBodyHtml}</div>
        </section>
      </div>
    `;
  }

  private renderRetroDialog(): void {
    const dlg = this.retroDialog;
    if (!dlg) return;

    const hint = formatRetroHint(
      this.embedScope.lockedIde,
      this.retroTargetSessionId ?? this.retroPacket?.session.sessionId
    );
    const sidLabel =
      this.retroPacket?.session.title ||
      this.retroTargetSessionId ||
      "Latest Session";

    let bodyHtml = "";
    if (this.retroLoading) {
      bodyHtml = `<div class="empty-state" role="status">Comparing session against ${escHtml(this.windowScope)} baseline…</div>`;
    } else if (this.retroError && !this.retroPacket) {
      bodyHtml = `<div class="issue-row warn">${escHtml(this.retroError)}</div>`;
    } else if (this.retroPacket) {
      const p = this.retroPacket;
      const d = p.deltas;
      const sessInsightsHtml =
        p.sessionInsights.length === 0
          ? `<div class="issue-row ok">✓ No session-level efficiency warnings detected.</div>`
          : p.sessionInsights
              .map(
                (ins) => `
                  <div class="proposal-card">
                    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center;">
                      <strong style="font-size:12px;color:var(--text-strong);">${escHtml(ins.title)}</strong>
                      <span class="pill ${ins.severity === "warning" ? "warn" : "info"}">${escHtml(ins.severity)}</span>
                    </div>
                    <span style="font-size:11.5px;color:var(--muted);">${escHtml(ins.detail)}</span>
                    <span style="font-size:11.5px;color:var(--text);"><strong>Action:</strong> ${escHtml(ins.retroActionHint || ins.recommendation)}</span>
                  </div>
                `
              )
              .join("");

      const rolesHtml =
        p.roleComparison.length > 0
          ? `
            <div class="table-region" role="region" tabindex="0" aria-label="Session role tier comparison">
              <table class="data-table">
                <thead>
                  <tr>
                    <th scope="col">Role</th>
                    <th scope="col">Model / Tier</th>
                    <th scope="col">Peak Ctx</th>
                    <th scope="col">Credits</th>
                  </tr>
                </thead>
                <tbody>
                  ${p.roleComparison
                    .map(
                      (r) => `
                        <tr>
                          <th scope="row">${escHtml(r.role || r.agentId)}</th>
                          <td data-label="Model">${escHtml(trunc(r.model, 24))} (${escHtml(r.observedTier)}${r.tierMismatch ? ` · cfg ${escHtml(r.configuredTier ?? "?")}` : ""})</td>
                          <td data-label="Peak Ctx" class="mono">${Math.round(r.peakContextPercent)}%</td>
                          <td data-label="Credits" class="mono">${escHtml(fmtCredits(r.credits))}</td>
                        </tr>
                      `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          `
          : "";

      const priorList =
        p.priorRetrospectives.length > 0
          ? p.priorRetrospectives
          : this.retroHistory.slice(0, 3).map((h) => ({
              fileName: h.fileName,
              date: h.date,
              summaryLine: h.summaryLine,
            }));

      const priorHtml =
        priorList.length > 0
          ? `
            <div style="display:flex;flex-direction:column;gap:6px;">
              <h2 style="font-size:12px;color:var(--text-strong);">Prior Retrospectives</h2>
              ${priorList
                .map(
                  (pr) => `
                    <div class="mini-stat">
                      <span><code>${escHtml(pr.fileName)}</code> · ${escHtml(pr.date)}</span>
                      <span style="color:var(--text);font-size:11.5px;">${escHtml(pr.summaryLine)}</span>
                    </div>
                  `
                )
                .join("")}
            </div>
          `
          : "";

      bodyHtml = `
        <div class="delta-strip">
          <div class="mini-stat"><span>Spend vs Avg</span><b>${escHtml(fmtSignedPct(d.creditsDeltaPercent))} (${escHtml(fmtCredits(p.session.credits))})</b></div>
          <div class="mini-stat"><span>Cache Hit Δ</span><b>${escHtml(fmtSignedPts(d.cacheHitDeltaPoints))}</b></div>
          <div class="mini-stat"><span>Tokens / Turn Δ</span><b>${escHtml(fmtSignedPct(d.tokensPerTurnDeltaPercent))}</b></div>
          <div class="mini-stat"><span>Tool Errors Δ</span><b>${escHtml(fmtSignedPts(d.toolErrorDeltaPoints))}</b></div>
        </div>

        <div class="cmd-box">
          <div style="min-width:0;">
            <span class="cmd-box-label">${escHtml(hint.label)}</span>
            <code class="cmd-box-code">${escHtml(hint.command)}</code>
          </div>
          <button type="button" class="btn-secondary btn-sm" data-retro-copy-cmd="${escHtml(hint.command)}">${this.retroCmdCopied ? "Copied ✓" : "Copy"}</button>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;">
          <h2 style="font-size:12.5px;color:var(--text-strong);">Session Findings &amp; Proposed Targets</h2>
          ${sessInsightsHtml}
        </div>

        ${rolesHtml}
        ${priorHtml}
      `;
    }

    dlg.innerHTML = `
      <div class="retro-head">
        <div>
          <h1 id="retroDialogTitle">Session Retrospective · ${escHtml(trunc(sidLabel, 40))}</h1>
          <p class="retro-sub">Compared against ${escHtml(this.windowScope)} workspace baseline (${this.retroPacket?.baseline.sessionCount ?? 0} sessions)</p>
        </div>
        <button type="button" class="btn-secondary btn-sm" data-retro-close autofocus aria-label="Close retrospective drawer">Close</button>
      </div>
      <div class="retro-body">${bodyHtml}</div>
      <div class="retro-foot">
        <span style="font-size:11px;color:var(--muted);">Canonical <code>.agent-team/</code> edits require explicit human approval via <code>ask_human</code>.</span>
        ${
          this.retroTargetSessionId
            ? `<button type="button" class="btn-secondary btn-sm" data-retro-inspect-studio="${escHtml(this.retroTargetSessionId)}">Inspect in Live Studio</button>`
            : ""
        }
      </div>
    `;
  }

  private render(): void {
    if (this.loading && !this.data) {
      this.root.innerHTML = `
        <div class="usage-view">
          ${this.renderScopeToolbarHtml()}
          <div class="view-placeholder">Aggregating cross-session telemetry &amp; efficiency insights…</div>
          <div data-ctxpool-mount></div>
        </div>
      `;
      this.contextPool.mountInto(this.root.querySelector("[data-ctxpool-mount]"));
      return;
    }

    if (this.errorMsg && !this.data) {
      this.root.innerHTML = `
        <div class="usage-view">
          ${this.renderScopeToolbarHtml()}
          <div class="view-empty-wrap">
            <div class="view-empty-card">
              <h2>Usage Insights Unavailable</h2>
              <p>${escHtml(this.errorMsg)}</p>
              <button type="button" class="btn-primary" data-usage-refresh>Retry</button>
            </div>
          </div>
          <div data-ctxpool-mount></div>
        </div>
      `;
      this.contextPool.mountInto(this.root.querySelector("[data-ctxpool-mount]"));
      return;
    }

    const data = this.data;
    if (!data) {
      this.root.innerHTML = `
        <div class="usage-view">
          ${this.renderScopeToolbarHtml()}
          <div class="view-placeholder">Select a window or refresh to load usage insights.</div>
          <div data-ctxpool-mount></div>
        </div>
      `;
      this.contextPool.mountInto(this.root.querySelector("[data-ctxpool-mount]"));
      return;
    }

    const errorBannerHtml = this.errorMsg
      ? `<div class="issue-row warn" role="status"><span>⚠ Refresh failed: ${escHtml(this.errorMsg)}</span></div>`
      : "";

    const emptyNoticeHtml =
      data.summary.sessionCount === 0
        ? `<div class="usage-explain-note" role="status">No sessions matched this window (${escHtml(data.scope.window)})${this.multiOnly ? " with Multi-agent only enabled" : ""}. Try expanding the window to <strong>30d</strong> or <strong>All</strong>.</div>`
        : "";

    this.root.innerHTML = `
      <div class="usage-view">
        ${this.renderScopeToolbarHtml()}
        ${errorBannerHtml}
        ${emptyNoticeHtml}
        ${this.renderKpiStripHtml(data)}
        ${this.renderInsightsStripHtml(data.insights)}
        <div data-ctxpool-mount></div>
        ${this.renderTrendsAndCompositionHtml(data)}
        ${this.renderDiagnosticsHtml(data)}
        ${this.renderSessionsAndHistoryHtml(data)}
      </div>
    `;
    this.contextPool.mountInto(this.root.querySelector("[data-ctxpool-mount]"));
  }
}
