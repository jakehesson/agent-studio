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
  IdeSource,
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
  formatActorName,
  getContextZone,
  getIdeMeta,
  groupAffectedAgentsForInsight,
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

const INSIGHT_WHY_IT_HELPS: Record<string, string> = {
  cache:
    "Prefixes under 4,096 tokens or shifting prompt headers miss automatic KV caching and pay full input rates every turn.",
  model_routing:
    "Reasoning models cost ~3x more per turn without improving pass rates on deterministic checks, builds, or file scans.",
  context_health:
    "Model reasoning accuracy drops above 40% context, and compaction above 70% discards earlier file details.",
  tool_churn:
    "Repeating the same failing command resends the entire prompt history at full token cost.",
  delegation:
    "Spawning heavy subagents for trivial 1-file lookups adds orchestration overhead without saving coordinator context.",
  cost:
    "Trimming uncached context bloat and consolidating multi-file reads lowers credits per session.",
};

const SEVERITY_ORDER: Record<string, number> = {
  warning: 0,
  opportunity: 1,
  info: 2,
};

const SORT_COLLATOR =
  typeof Intl !== "undefined" && typeof Intl.Collator === "function"
    ? new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
    : null;

function renderUsageIcon(
  name:
    | "info"
    | "refresh"
    | "arrowRight"
    | "chevronUp"
    | "warning"
    | "close"
    | "copy"
    | "check",
  size = 14,
  className = ""
): string {
  let body = "";
  switch (name) {
    case "info":
      body = '<circle cx="10" cy="10" r="7"/><path d="M10 9v4.5M10 6.3h.01"/>';
      break;
    case "refresh":
      body =
        '<path d="M16 6.5A6.5 6.5 0 0 0 4.8 7.4M4 13.5a6.5 6.5 0 0 0 11.2-.9"/><path d="M16 3.5v3h-3M4 16.5v-3h3"/>';
      break;
    case "arrowRight":
      body = '<path d="M4.5 10h11M11 5.5l4.5 4.5L11 14.5"/>';
      break;
    case "chevronUp":
      body = '<path d="M5.5 12.5L10 8l4.5 4.5"/>';
      break;
    case "warning":
      body =
        '<path d="M10 3.2L17 15.8a1 1 0 0 1-.88 1.48H3.88A1 1 0 0 1 3 15.8L10 3.2Z"/><path d="M10 8v3.6M10 14.1h.01"/>';
      break;
    case "close":
      body = '<path d="M5 5l10 10M15 5L5 15"/>';
      break;
    case "copy":
      body =
        '<rect x="7" y="7" width="9" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>';
      break;
    case "check":
      body = '<path d="M4.5 10.4l3.5 3.5 7.5-7.8"/>';
      break;
  }
  const cls = className ? ` class="${escHtml(className)}"` : "";
  return `<svg${cls} viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function ideTagClass(ide: IdeSource | string): string {
  if (ide === "antigravity") return "agy";
  if (ide === "claude-code") return "claude";
  if (ide === "copilot-vscode") return "vsc";
  return "";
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

interface CompositionItem {
  key: string;
  name: string;
  tok: number;
  color: string;
  meaning: string;
  tip: string;
}

export class UsageView {
  private root: HTMLElement;
  private cb: UsageViewCallbacks;

  private windowScope: UsageInsightsWindow = "7d";
  private metricMode: UsageInsightsMetric = "credits";
  private multiOnly = false;
  private ideFilter: IdeFilter = "all";
  private selectedBucketIdx: number | null = null;
  private trendViewMode: "chart" | "table" = "chart";
  private hoveredBucketIdx: number | null = null;
  private highlightedCompKey: string | null = "cacheRead";

  private guideNotesOn = false;
  private openCardGuides = new Set<string>();
  private tableSortState = new Map<
    string,
    { col: number; dir: "ascending" | "descending" }
  >();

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
  private lastPayloadKey = "";
  private pendingRender = false;
  private onRootFocusOut: () => void;

  private retroDialog: HTMLDialogElement | null = null;
  private playbookDialog: HTMLDialogElement | null = null;
  private retroLoading = false;
  private retroError: string | null = null;
  private retroPacket: SessionRetrospectivePacket | null = null;
  private retroTargetSessionId: string | undefined = undefined;
  private retroReqSeq = 0;
  private retroCmdCopied = false;
  private retroCopyTimer: number | null = null;
  private expandedHistoryFile: string | null = null;
  private focusedSessionId: string | null = null;
  private liveAnnouncement = "";
  private contextPool: ContextPoolPanel;

  constructor(root: HTMLElement, cb: UsageViewCallbacks = {}) {
    this.root = root;
    this.cb = cb;
    this.contextPool = new ContextPoolPanel();

    this.bindRootEvents();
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
    this.ensureRetroDialog();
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

  public dispose(): void {
    this.root.removeEventListener?.("focusout", this.onRootFocusOut);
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

    if (this.playbookDialog?.open) {
      this.playbookDialog.close();
    }
    this.playbookDialog?.remove();
    this.playbookDialog = null;
  }

  public setEmbedScope(scope: EmbedScope): void {
    const unchanged =
      this.embedScope.embedMode === scope.embedMode &&
      this.embedScope.lockedIde === scope.lockedIde &&
      this.embedScope.lockedWorkspace === scope.lockedWorkspace &&
      Boolean(this.embedScope.mcpAppMode) === Boolean(scope.mcpAppMode);
    if (unchanged) return;
    this.embedScope = { ...scope };
    this.contextPool.setEmbedScope(scope);
    if (scope.lockedIde) {
      this.ideFilter = scope.lockedIde;
    } else if (!scope.embedMode && !scope.mcpAppMode && this.ideFilter === "all") {
      this.ideFilter = "all";
    }
    if (this.isFormControlFocused()) {
      this.pendingRender = true;
    } else {
      this.render();
    }
    if (this.retroDialog?.open) {
      this.renderRetroDialog();
    }
  }

  public async load(
    projectId: string,
    workspace?: string,
    opts?: { focusSessionId?: string; openRetro?: boolean; skipPoolRefresh?: boolean }
  ): Promise<void> {
    const nextWorkspace = workspace !== undefined ? workspace : this.currentWorkspace;
    const scopeChanged =
      projectId !== this.currentProject || nextWorkspace !== this.currentWorkspace;
    this.currentProject = projectId;
    if (workspace !== undefined) {
      this.currentWorkspace = workspace;
    }
    if (scopeChanged) {
      this.lastPayloadKey = "";
    }
    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    const effectiveIde = this.getEffectiveIdeFilter();
    const seq = ++this.loadSeq;

    if (!opts?.skipPoolRefresh) {
      void this.contextPool.load(projectId, effectiveWorkspace);
    }

    const isBackgroundReload = !scopeChanged && this.data !== null;
    this.loading = true;
    this.errorMsg = null;
    if (!isBackgroundReload) {
      this.render();
    }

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

    let nextKey = "";
    try {
      nextKey = JSON.stringify({
        data: this.data,
        retro: this.retroHistory,
        err: this.errorMsg,
        focus: this.focusedSessionId,
      });
    } catch {
      nextKey = `${Date.now()}`;
    }
    const payloadUnchanged = isBackgroundReload && nextKey === this.lastPayloadKey;
    this.lastPayloadKey = nextKey;

    if (!payloadUnchanged) {
      if (this.isFormControlFocused()) {
        this.pendingRender = true;
      } else {
        this.render();
      }
    }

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

  private isCardGuideOpen(cardKey: string): boolean {
    return this.guideNotesOn || this.openCardGuides.has(cardKey);
  }

  private announce(msg: string): void {
    this.liveAnnouncement = msg;
    const liveEl = this.root.querySelector<HTMLElement>("[data-usage-live]");
    if (liveEl) {
      liveEl.textContent = msg;
    }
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
    installClosedByFallback(dlg);

    dlg.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function") return;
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
            const orig = liveBtn.dataset.origLabel || liveBtn.textContent?.trim() || "Copy";
            liveBtn.dataset.origLabel = orig;
            liveBtn.dataset.copied = ok ? "true" : "false";
            liveBtn.textContent = ok ? "Copied ✓" : "Copy failed";
            liveBtn.setAttribute(
              "aria-label",
              ok ? `Copied ${cmd}` : `Failed to copy ${cmd}`
            );
            this.announce(ok ? `Copied ${cmd} to clipboard.` : "Failed to copy command.");
            if (typeof window !== "undefined") {
              if (this.retroCopyTimer !== null) window.clearTimeout(this.retroCopyTimer);
              this.retroCopyTimer = window.setTimeout(() => {
                this.retroCmdCopied = false;
                this.retroCopyTimer = null;
                const curBtn =
                  this.retroDialog?.querySelector<HTMLButtonElement>("[data-retro-copy-cmd]");
                if (curBtn) {
                  curBtn.dataset.copied = "false";
                  curBtn.textContent = curBtn.dataset.origLabel || "Copy";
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

  private ensurePlaybookDialog(): void {
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      return;
    }
    if (this.playbookDialog) return;

    const dlg = document.createElement("dialog");
    dlg.className = "retro-dialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "playbookDialogTitle");
    installClosedByFallback(dlg);

    dlg.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function") return;
      if (target.closest("[data-playbook-close]")) {
        dlg.close();
      }
    });

    document.body?.appendChild?.(dlg);
    this.playbookDialog = dlg;
  }

  private openPlaybookDialog(): void {
    this.ensurePlaybookDialog();
    const dlg = this.playbookDialog;
    if (!dlg) return;

    dlg.innerHTML = `
      <div class="retro-head">
        <div>
          <h1 id="playbookDialogTitle">Usage &amp; Efficiency Playbook</h1>
          <p class="retro-sub">How to interpret telemetry and keep multi-agent runs fast, accurate, and economical</p>
        </div>
        <button type="button" class="btn-secondary btn-sm" data-playbook-close autofocus aria-label="Close efficiency playbook">Close</button>
      </div>
      <div class="retro-body">
        <div class="playbook-grid">
          <div class="proposal-card">
            <span class="tag live"><span class="dot" aria-hidden="true"></span>1 · Prompt Caching (&gt;= 65%)</span>
            <strong style="font-size:13px;">Bundle 4,096+ tokens for automatic KV reuse</strong>
            <p style="margin:0;font-size:12.5px;color:var(--text-secondary);line-height:1.5;">Cache Read tokens cost ~90% less than uncached input. Keep system rules stable and pack architecture notes together in the Context Pool.</p>
          </div>
          <div class="proposal-card">
            <span class="tag info">2 · Smart Zone (&lt;= 40% Context)</span>
            <strong style="font-size:13px;">Hand off at 55% before accuracy drifts</strong>
            <p style="margin:0;font-size:12.5px;color:var(--text-secondary);line-height:1.5;">Reasoning degrades as context fills. Use <code>board { op: "handoff" }</code> around 55% to transfer a compact brief to a fresh worker.</p>
          </div>
          <div class="proposal-card">
            <span class="tag work"><span class="dot" aria-hidden="true"></span>3 · Model Tier Discipline</span>
            <strong style="font-size:13px;">Reserve Reasoning for Design &amp; Review</strong>
            <p style="margin:0;font-size:12.5px;color:var(--text-secondary);line-height:1.5;">Reasoning models cost ~3x more per turn. Keep QA runs, searches, and shell builds on <strong>Balanced</strong> or <strong>Fast</strong> in <code>team.yaml</code>.</p>
          </div>
          <div class="proposal-card">
            <span class="tag err"><span class="dot" aria-hidden="true"></span>4 · 2-Strike Error Breaker</span>
            <strong style="font-size:13px;">Never retry the same failing call 3+ times</strong>
            <p style="margin:0;font-size:12.5px;color:var(--text-secondary);line-height:1.5;">Every repeat failure resends the entire prompt history. Inspect stderr and switch tactics after 2 consecutive errors.</p>
          </div>
        </div>
      </div>
      <div class="retro-foot">
        <span style="font-size:12px;color:var(--text-muted);">Toggle <strong>Guide Notes</strong> anytime in the Usage header.</span>
        <button type="button" class="btn-primary btn-sm" data-playbook-close>Got it</button>
      </div>
    `;

    if (!dlg.open && typeof dlg.showModal === "function") {
      dlg.showModal();
    }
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

      if (target.closest("[data-usage-reset-filters]")) {
        this.windowScope = "7d";
        this.multiOnly = false;
        if (!this.isScopedMode()) {
          this.ideFilter = "all";
        }
        this.selectedBucketIdx = null;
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

      if (target.closest("[data-usage-guide-toggle]")) {
        this.guideNotesOn = !this.guideNotesOn;
        if (this.guideNotesOn) {
          this.openCardGuides = new Set([
            "insights",
            "trends",
            "comp",
            "roles",
            "churn",
            "health",
            "ide",
            "sessions",
          ]);
        } else {
          this.openCardGuides.clear();
        }
        const uv = this.root.querySelector<HTMLElement>(".usage-view");
        uv?.setAttribute("data-guides", this.guideNotesOn ? "on" : "off");
        const guideBtn = this.root.querySelector<HTMLButtonElement>(
          "[data-usage-guide-toggle]"
        );
        guideBtn?.setAttribute("aria-pressed", String(this.guideNotesOn));
        this.root.querySelectorAll<HTMLElement>(".card[data-card-guide]").forEach((card) => {
          card.setAttribute("data-card-guide", this.guideNotesOn ? "open" : "closed");
          card
            .querySelector("[data-toggle-card-guide]")
            ?.setAttribute("aria-expanded", String(this.guideNotesOn));
        });
        this.announce(
          this.guideNotesOn ? "Inline guide notes expanded." : "Inline guide notes hidden."
        );
        return;
      }

      const cardGuideBtn = target.closest<HTMLButtonElement>("[data-toggle-card-guide]");
      if (cardGuideBtn) {
        const key = cardGuideBtn.dataset.toggleCardGuide ?? "";
        const card = cardGuideBtn.closest<HTMLElement>(".card[data-card-guide]");
        if (key && card) {
          const isOpen = card.getAttribute("data-card-guide") === "open";
          const next = !isOpen;
          if (next) this.openCardGuides.add(key);
          else this.openCardGuides.delete(key);
          card.setAttribute("data-card-guide", next ? "open" : "closed");
          cardGuideBtn.setAttribute("aria-expanded", String(next));
        }
        return;
      }

      if (target.closest("[data-open-playbook]")) {
        this.openPlaybookDialog();
        return;
      }

      const refreshBtn = target.closest<HTMLButtonElement>("[data-usage-refresh]");
      if (refreshBtn) {
        void this.load(this.currentProject);
        return;
      }

      const trendModeBtn = target.closest<HTMLButtonElement>("[data-trend-mode]");
      if (trendModeBtn) {
        const mode = trendModeBtn.dataset.trendMode as "chart" | "table" | undefined;
        if (mode && mode !== this.trendViewMode) {
          this.trendViewMode = mode;
          this.render();
          this.root
            .querySelector<HTMLButtonElement>(`[data-trend-mode="${mode}"]`)
            ?.focus?.();
        }
        return;
      }

      const bucketBtn = target.closest<HTMLButtonElement>("[data-trend-bucket]");
      if (bucketBtn) {
        const idx = Number(bucketBtn.dataset.trendBucket);
        if (Number.isFinite(idx)) {
          this.selectedBucketIdx = idx;
          this.render();
          this.root
            .querySelector<HTMLButtonElement>(`[data-trend-bucket="${idx}"]`)
            ?.focus?.();
        }
        return;
      }

      const compBtn = target.closest<HTMLButtonElement>("[data-comp-key]");
      if (compBtn) {
        const k = compBtn.dataset.compKey ?? "";
        if (k) {
          this.highlightedCompKey = this.highlightedCompKey === k ? null : k;
          this.updateCompositionHighlightInPlace();
        }
        return;
      }

      const sortBtn = target.closest<HTMLButtonElement>(".sort-btn");
      if (sortBtn) {
        const th = sortBtn.closest("th");
        const table = sortBtn.closest("table");
        if (th && table) {
          this.sortTableByCol(table, th.cellIndex);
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
        card?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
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
        return;
      }

      const sessRow = target.closest<HTMLTableRowElement>("tr[data-session-row]");
      if (sessRow && !target.closest("button") && !target.closest("a")) {
        const sid = sessRow.dataset.sessionRow;
        if (sid) void this.openRetrospective(sid);
      }
    });

    this.root.addEventListener("change", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.matches !== "function") return;
      if (target.matches("[data-mobile-sort]")) {
        const sel = target as HTMLSelectElement;
        const tableId = sel.dataset.mobileSort;
        const [colStr, dir] = sel.value.split(":");
        const table = tableId
          ? this.root.querySelector<HTMLTableElement>(`#${CSS.escape(tableId)}`)
          : null;
        if (table && (dir === "ascending" || dir === "descending")) {
          this.sortTableByCol(table, Number(colStr), dir);
        }
      }
    });

    this.root.addEventListener("pointerover", (ev) => {
      const target = ev.target as HTMLElement | null;
      const btn = target?.closest?.<HTMLButtonElement>("[data-trend-bucket]");
      if (!btn) return;
      const idx = Number(btn.dataset.trendBucket);
      if (Number.isFinite(idx)) {
        this.showTrendTooltip(idx);
      }
    });

    this.root.addEventListener("pointerout", (ev) => {
      const target = ev.target as HTMLElement | null;
      const bars = target?.closest?.("[data-trend-bars]");
      if (!bars) return;
      const related = (ev as PointerEvent).relatedTarget as Node | null;
      if (!related || !bars.contains(related)) {
        this.hideTrendTooltip();
      }
    });

    this.root.addEventListener("focusin", (ev) => {
      const target = ev.target as HTMLElement | null;
      const btn = target?.closest?.<HTMLButtonElement>("[data-trend-bucket]");
      if (!btn) return;
      const idx = Number(btn.dataset.trendBucket);
      if (Number.isFinite(idx)) {
        this.showTrendTooltip(idx);
      }
    });

    this.root.addEventListener("focusout", (ev) => {
      const target = ev.target as HTMLElement | null;
      const bars = target?.closest?.("[data-trend-bars]");
      if (!bars) return;
      const related = (ev as FocusEvent).relatedTarget as Node | null;
      if (!related || !bars.contains(related)) {
        this.hideTrendTooltip();
      }
    });
  }

  private showTrendTooltip(idx: number): void {
    const bucket = this.data?.trends[idx];
    const tip = this.root.querySelector<HTMLElement>("#trendTooltip");
    if (!bucket || !tip) return;
    this.hoveredBucketIdx = idx;
    tip.innerHTML = `
      <strong>${escHtml(bucket.label)}</strong>
      <span class="mono">${escHtml(fmtCredits(bucket.credits))} · ${escHtml(fmtTokens(bucket.totalTokens))} tok</span>
      <span class="mono" style="color:var(--accent-text);">${escHtml(fmtPct(bucket.cacheHitRate))} cache</span>
    `;
    tip.hidden = false;
  }

  private hideTrendTooltip(): void {
    this.hoveredBucketIdx = null;
    const tip = this.root.querySelector<HTMLElement>("#trendTooltip");
    if (tip) tip.hidden = true;
  }

  private getCompositionItems(data: UsageInsightsResponse): CompositionItem[] {
    const comp = data.composition;
    const items: CompositionItem[] = [
      {
        key: "cacheRead",
        name: "Cache Read",
        tok: comp.cacheReadTokens,
        color: "var(--chart-cache)",
        meaning: "Prompt prefixes reused from KV cache at ~90% lower cost.",
        tip: "Keep system rules stable and bundle Context Packs >= 4,096 tokens.",
      },
      {
        key: "cacheWrite",
        name: "Cache Write",
        tok: comp.cacheWriteTokens,
        color: "var(--chart-cache-write)",
        meaning: "One-time prefix indexing when a new workspace context loads.",
        tip: "Reuse existing Context Pool keys instead of rewriting specs every turn.",
      },
      {
        key: "uncached",
        name: "Uncached Input",
        tok: comp.uncachedInputTokens,
        color: "var(--chart-fresh)",
        meaning: "Fresh file reads, diffs, and user turns billed at standard input rate.",
        tip: "Use targeted line ranges and Context Pool digests instead of reading whole files.",
      },
      {
        key: "output",
        name: "Output",
        tok: comp.nonReasoningOutputTokens,
        color: "var(--chart-output)",
        meaning: "Assistant replies, edits, and tool calls generated by models.",
        tip: "Request surgical diffs and concise summaries to keep output lean.",
      },
      {
        key: "reasoning",
        name: "Reasoning",
        tok: comp.reasoningTokens,
        color: "var(--chart-reasoning)",
        meaning: "Internal thinking tokens consumed by Reasoning-tier models.",
        tip: "Reserve Reasoning for architecture, UX, and review; route QA/shell to Balanced/Fast.",
      },
    ];
    return items.filter((c) => c.tok > 0 || c.key !== "cacheWrite");
  }

  private updateCompositionHighlightInPlace(): void {
    if (!this.data) return;
    const items = this.getCompositionItems(this.data);
    const totTok = Math.max(1, this.data.composition.totalTokens);

    const bar = this.root.querySelector<HTMLElement>("#compStackedBar");
    if (bar) {
      if (this.highlightedCompKey) {
        bar.setAttribute("data-highlight", this.highlightedCompKey);
      } else {
        bar.removeAttribute("data-highlight");
      }
      bar.querySelectorAll<HTMLElement>("[data-seg-key]").forEach((seg) => {
        seg.setAttribute(
          "data-seg-active",
          seg.dataset.segKey === this.highlightedCompKey ? "true" : "false"
        );
      });
    }

    this.root.querySelectorAll<HTMLButtonElement>("[data-comp-key]").forEach((btn) => {
      btn.setAttribute(
        "aria-pressed",
        String(btn.dataset.compKey === this.highlightedCompKey)
      );
    });

    const explainer = this.root.querySelector<HTMLElement>("#compExplainerBox");
    if (explainer && items.length > 0) {
      const active =
        items.find((i) => i.key === this.highlightedCompKey) ?? items[0]!;
      const pct = ((active.tok / totTok) * 100).toFixed(1);
      explainer.innerHTML = `
        <div><strong>${escHtml(active.name)} (${pct}%):</strong> ${escHtml(active.meaning)}</div>
        <div><strong>Efficiency tip:</strong> ${escHtml(active.tip)}</div>
      `;
    }
  }

  private sortTableByCol(
    table: HTMLTableElement,
    colIdx: number,
    forcedDir?: "ascending" | "descending"
  ): void {
    const headerRow = table.tHead?.rows[0];
    const tbody = table.tBodies[0];
    if (!headerRow || !tbody) return;
    const th = headerRow.cells[colIdx];
    if (!th) return;

    const rows = Array.from(tbody.rows);
    const curDir = th.getAttribute("aria-sort");
    const dir: "ascending" | "descending" =
      forcedDir ?? (curDir === "ascending" ? "descending" : "ascending");

    Array.from(headerRow.cells).forEach((h) => h.removeAttribute("aria-sort"));
    th.setAttribute("aria-sort", dir);

    if (table.id) {
      this.tableSortState.set(table.id, { col: colIdx, dir });
    }

    if (rows.length <= 1) return;

    const type = th.dataset.type || "text";
    const factor = dir === "ascending" ? 1 : -1;

    rows.sort((a, b) => {
      const cellA = a.cells[colIdx];
      const cellB = b.cells[colIdx];
      const valA = cellA?.dataset.value ?? cellA?.textContent?.trim() ?? "";
      const valB = cellB?.dataset.value ?? cellB?.textContent?.trim() ?? "";
      if (type === "number") {
        const diff = Number(valA) - Number(valB);
        return Number.isFinite(diff) ? factor * diff : 0;
      }
      if (SORT_COLLATOR) {
        return factor * SORT_COLLATOR.compare(valA, valB);
      }
      return factor * valA.localeCompare(valB);
    });

    const movableBody = tbody as unknown as {
      moveBefore?: (node: Node, child: Node | null) => void;
    };
    for (const row of rows) {
      if (typeof movableBody.moveBefore === "function") {
        movableBody.moveBefore(row, null);
      } else {
        tbody.appendChild(row);
      }
    }

    if (table.id) {
      const mobileSel = this.root.querySelector<HTMLSelectElement>(
        `[data-mobile-sort="${CSS.escape(table.id)}"]`
      );
      const targetVal = `${colIdx}:${dir}`;
      if (mobileSel && Array.from(mobileSel.options).some((o) => o.value === targetVal)) {
        mobileSel.value = targetVal;
      }
    }

    const lbl = th.textContent?.trim() || "column";
    this.announce(`Sorted by ${lbl}, ${dir}, ${rows.length} rows`);
  }

  private reapplyActiveSorts(): void {
    for (const [tableId, sortCfg] of this.tableSortState.entries()) {
      const table = this.root.querySelector<HTMLTableElement>(
        `#${CSS.escape(tableId)}`
      );
      if (table) {
        this.sortTableByCol(table, sortCfg.col, sortCfg.dir);
      }
    }
  }

  private renderSortHeader(
    tableId: string,
    colIdx: number,
    label: string,
    type: "text" | "number",
    defaultDir?: "ascending" | "descending"
  ): string {
    const saved = this.tableSortState.get(tableId);
    const activeDir = saved
      ? saved.col === colIdx
        ? saved.dir
        : undefined
      : defaultDir;
    const ariaSortAttr = activeDir ? ` aria-sort="${activeDir}"` : "";
    return `<th scope="col" data-type="${type}"${ariaSortAttr}><button type="button" class="sort-btn" aria-description="Sortable">${escHtml(label)} ${renderUsageIcon("chevronUp", 12, "sort-icon")}</button></th>`;
  }

  private renderCardGuideButton(cardKey: string, label: string, tip: string): string {
    const open = this.isCardGuideOpen(cardKey);
    return `
      <button
        type="button"
        class="card-help-btn"
        data-toggle-card-guide="${escHtml(cardKey)}"
        aria-expanded="${open ? "true" : "false"}"
        aria-controls="guide-${escHtml(cardKey)}"
        aria-label="Explain ${escHtml(label)}"
        data-tip="${escHtml(tip)}"
      >${renderUsageIcon("info", 15)}</button>
    `;
  }

  private renderCardGuideCallout(cardKey: string, htmlBody: string): string {
    return `
      <div class="as-guide-callout guide-callout" id="guide-${escHtml(cardKey)}">
        ${renderUsageIcon("info", 15)}
        <span>${htmlBody}</span>
      </div>
    `;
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

    const truncTag =
      scope?.truncated
        ? `<span class="tag info">Sampled ${scope.sessionCount} of ${scope.totalMatchingSessions}</span>`
        : "";

    const scopedBadgeHtml =
      scoped && ideMeta
        ? `<span class="tag live" data-usage-scoped-badge title="${escHtml(ws || ideMeta.label)}"><span class="dot" aria-hidden="true"></span>Locked to ${escHtml(ideMeta.label)}${wsDisplay ? ` · ${escHtml(wsDisplay)}` : ""}</span>`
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
            <h1 id="usage-heading">Usage &amp; Efficiency Insights</h1>
            <div class="usage-page-sub">
              <span>${escHtml(summaryLine)}</span>
              ${truncTag}
              ${scopedBadgeHtml}
            </div>
          </div>
          <div class="usage-head-actions">
            <button
              type="button"
              class="chip-toggle as-guide-toggle"
              data-usage-guide-toggle
              aria-pressed="${this.guideNotesOn ? "true" : "false"}"
              title="Toggle inline reading guides across all panels"
            >${renderUsageIcon("info", 14)} Guide Notes</button>
            <button type="button" class="btn-secondary btn-sm" data-open-playbook>Efficiency Playbook</button>
            <button type="button" class="btn-secondary btn-sm" data-usage-refresh ${this.loading ? "disabled" : ""}>${renderUsageIcon("refresh", 14)} ${this.loading ? "Refreshing…" : "Refresh"}</button>
            <button type="button" class="btn-secondary btn-sm" data-jump-retro-history>History (${this.retroHistory.length})</button>
            <button type="button" class="btn-primary btn-sm" data-open-retro="">${renderUsageIcon("arrowRight", 14)} Run Retrospective</button>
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

  private renderEfficiencyDigestHtml(data: UsageInsightsResponse): string {
    const s = data.summary;
    const ch = data.contextHealth;
    const totalTwoStrike = data.toolChurn.reduce((acc, t) => acc + t.twoStrikeViolations, 0);
    const score = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          s.cacheHitRate * 0.45 +
            ch.smartZoneAdherencePercent * 0.45 -
            totalTwoStrike * 2.5 -
            ch.unhandledDriftSessions * 2 +
            12
        )
      )
    );
    const scoreTagCls = score >= 78 ? "live" : score >= 65 ? "info" : "work";
    const savedUsd = fmtUsd(s.estimatedCacheSavingsUsd) || "$0.00";
    const potentialCr = fmtCredits(s.estimatedPotentialSavingsCredits);
    const topInsight = [...data.insights].sort(
      (a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3)
    )[0];
    const topSessionId =
      topInsight?.sampleSessionIds[0] || data.recentSessions[0]?.sessionId || "";

    const headline =
      topInsight
        ? topInsight.title
        : ch.unhandledDriftSessions === 0 && totalTwoStrike === 0
          ? `Clean execution across ${data.scope.window} — zero drift or 2-strike loops`
          : `Strong prompt cache reuse across ${s.sessionCount} sessions`;

    const descHtml = topInsight
      ? `Prompt caching saved <strong>${escHtml(savedUsd)} (${escHtml(fmtPct(s.cacheHitRate))} hit rate)</strong> in ${escHtml(data.scope.window)}. Addressing <strong>${escHtml(topInsight.suggestedTarget || INSIGHT_CATEGORY_LABELS[topInsight.insightCategory] || "top finding")}</strong> and bundling Context Packs above <strong>4,096 tokens</strong> can save an extra <strong>~${escHtml(potentialCr)}</strong>.`
      : `Prompt caching saved <strong>${escHtml(savedUsd)} (${escHtml(fmtPct(s.cacheHitRate))} hit rate)</strong> in ${escHtml(data.scope.window)}. Keep Context Packs above <strong>4,096 tokens</strong> and hand off at <strong>55%</strong> context to sustain Smart Zone accuracy.`;

    return `
      <section class="efficiency-digest" aria-label="Efficiency summary and recommended actions">
        <div class="digest-copy">
          <div class="digest-title-row">
            <span class="tag ${scoreTagCls}"><span class="dot" aria-hidden="true"></span>Efficiency Score · ${score} / 100</span>
            <span class="digest-title">${escHtml(headline)}</span>
          </div>
          <p class="digest-desc">${descHtml}</p>
        </div>
        <div class="digest-actions">
          <button type="button" class="btn-secondary btn-sm" data-open-retro="${escHtml(topSessionId)}">Inspect Top Saving</button>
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
          ? `<strong>${escHtml(fmtCredits(s.totalCredits))}</strong> (${escHtml(fmtUsd(s.totalCostUsd) || "$0.00")}) · ${fmtTokens(s.avgTokensPerTurn)}/t`
          : `<strong>${freshPct}% fresh</strong> · ${fmtPct(s.cacheHitRate)} cached`;

    const cacheVal =
      this.metricMode === "tokens"
        ? fmtTokens(s.cacheReadTokens)
        : this.metricMode === "percent"
          ? fmtPct(s.cacheHitRate)
          : fmtCredits(s.estimatedCacheSavingsCredits);
    const cacheSavedUsd = fmtUsd(s.estimatedCacheSavingsUsd) || "$0.00";

    const avgVal =
      this.metricMode === "tokens"
        ? `${fmtTokens(s.avgTokensPerTurn)}/t`
        : this.metricMode === "percent"
          ? `${multiPct}%`
          : fmtCredits(s.avgCreditsPerSession);

    return `
      <section class="kpi-container" aria-label="Usage summary KPIs">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-top"><span>Total Spend</span><span class="tag info">${s.sessionCount} sess</span></div>
            <div class="kpi-val">${escHtml(spendVal)}</div>
            <div class="kpi-sub">${spendSub}</div>
            <div class="kpi-target">Combined compute across selected window</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-top"><span>Cache Savings</span><span class="tag live"><span class="dot" aria-hidden="true"></span>${escHtml(fmtPct(s.cacheHitRate))} hit</span></div>
            <div class="kpi-val">${escHtml(cacheVal)}</div>
            <div class="kpi-sub"><strong>${escHtml(cacheSavedUsd)} saved</strong> · ~${escHtml(fmtCredits(s.estimatedPotentialSavingsCredits))} potential</div>
            <div class="kpi-target">Target &gt;= 65% · cached tokens cost ~90% less</div>
          </div>
          <div class="kpi-card ${ch.unhandledDriftSessions >= 2 ? "is-warn" : ""}">
            <div class="kpi-top"><span>Smart Zone Health</span><span class="tag ${ch.unhandledDriftSessions > 0 ? "work" : "live"}"><span class="dot" aria-hidden="true"></span>${ch.unhandledDriftSessions} drift</span></div>
            <div class="kpi-val">${escHtml(fmtPct(ch.smartZoneAdherencePercent, 0))}</div>
            <div class="kpi-sub"><strong>${ch.unhandledDriftSessions} runs</strong> crossed 55% w/o handoff</div>
            <div class="kpi-target">Keep context &lt;= 40% for sharpest reasoning</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-top"><span>Tool Loop Friction</span><span class="tag ${totalTwoStrike > 0 ? "err" : "live"}"><span class="dot" aria-hidden="true"></span>${totalTwoStrike} loops</span></div>
            <div class="kpi-val">${escHtml(fmtPct(s.toolErrorRate))}</div>
            <div class="kpi-sub"><strong>${totalTwoStrike}</strong> 2-strike repeat-error bursts</div>
            <div class="kpi-target">Rule: stop &amp; change approach after 2 failures</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-top"><span>Avg per Session</span><span class="tag think">${multiPct}% multi-agent</span></div>
            <div class="kpi-val">${escHtml(avgVal)}</div>
            <div class="kpi-sub"><strong>${fmtTokens(s.avgTokensPerTurn)}</strong> tok/turn · ${s.totalTurns} turns</div>
            <div class="kpi-target">Delegate 5+ file scans to Fast/Balanced</div>
          </div>
        </div>
      </section>
    `;
  }

  private buildInsightLabelMap(
    extraAgents?: ReadonlyArray<{ id: string; label?: string }>
  ): Map<string, string> {
    const map = new Map<string, string>();
    if (this.data?.byRole) {
      for (const r of this.data.byRole) {
        if (r.agentKey && r.label) {
          map.set(r.agentKey, r.label);
        }
      }
    }
    if (extraAgents) {
      for (const a of extraAgents) {
        if (a.id && a.label && !map.has(a.id)) {
          map.set(a.id, a.label);
        }
      }
    }
    return map;
  }

  private renderInsightAgentTagsHtml(
    affectedAgentIds: readonly string[] | undefined,
    extraAgents?: ReadonlyArray<{ id: string; label?: string }>
  ): string {
    if (!affectedAgentIds || affectedAgentIds.length === 0) return "";
    const roleLabelMap = this.buildInsightLabelMap(extraAgents);
    // Resolve numbered subagent suffixes (e.g. "backend-engineer-2") against scoped role labels
    for (const rawId of affectedAgentIds) {
      const aid = (rawId ?? "").trim();
      if (!aid || roleLabelMap.has(aid)) continue;
      const baseSlug = aid.replace(/[-_](?:\d+|[0-9a-f]{4,})$/i, "");
      const baseLabel = baseSlug ? roleLabelMap.get(baseSlug) : undefined;
      if (baseLabel) {
        roleLabelMap.set(aid, baseLabel);
      }
    }
    const groups = groupAffectedAgentsForInsight(
      affectedAgentIds,
      extraAgents,
      roleLabelMap
    );
    if (groups.length === 0) return "";
    return `<div class="usage-insight-agents">
      ${groups
        .map((group) => {
          const countHtml =
            group.count > 1
              ? ` <span class="usage-insight-agent-count" aria-hidden="true">&times;${group.count}</span>`
              : "";
          const srText =
            group.count > 1
              ? `, ${group.count} instances (${group.agentIds.join(", ")})`
              : ` (${group.agentIds[0]})`;
          return `<span class="usage-insight-agent-tag" title="${escHtml(group.title)}"><span class="usage-insight-agent-label">${escHtml(group.label)}</span>${countHtml}<span class="sr-only">${escHtml(srText)}</span></span>`;
        })
        .join("")}
    </div>`;
  }

  private renderInsightsStripHtml(insights: ActionableEfficiencyInsight[]): string {
    const sorted = [...insights].sort(
      (a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3)
    );
    const tagCls = sorted.some((i) => i.severity === "warning")
      ? "work"
      : sorted.length > 0
        ? "info"
        : "live";
    const tagLabel =
      sorted.length > 0
        ? `${sorted.length} triggered ${sorted.length === 1 ? "rule" : "rules"}`
        : "All clear";

    const bodyHtml =
      sorted.length === 0
        ? `<div class="issue-row ok">${renderUsageIcon("check", 14)} No efficiency anomalies triggered in this window — cache hit, tier routing, and Smart Zone adherence look healthy.</div>`
        : `<div class="insights-rail" role="region" tabindex="0" aria-label="Actionable efficiency insights">
            ${sorted
              .map((ins) => {
                const catLabel = INSIGHT_CATEGORY_LABELS[ins.insightCategory] ?? ins.insightCategory;
                const sevCls =
                  ins.severity === "warning"
                    ? "work"
                    : ins.severity === "opportunity"
                      ? "live"
                      : "info";
                const savingsText =
                  typeof ins.estimatedSavingsCredits === "number" && ins.estimatedSavingsCredits > 0
                    ? this.metricMode === "tokens" && typeof ins.estimatedSavingsTokens === "number" && ins.estimatedSavingsTokens > 0
                      ? `Save ~${fmtTokens(ins.estimatedSavingsTokens)} fresh`
                      : `Save ~${fmtCredits(ins.estimatedSavingsCredits)}`
                    : typeof ins.estimatedSavingsTokens === "number" && ins.estimatedSavingsTokens > 0
                      ? `Save ~${fmtTokens(ins.estimatedSavingsTokens)} fresh`
                      : `${ins.sessionCount} sessions`;
                const sampleSid = ins.sampleSessionIds[0] ?? "";
                const whyText =
                  INSIGHT_WHY_IT_HELPS[ins.insightCategory] ??
                  "Addressing this pattern reduces unnecessary token spend and improves accuracy.";
                const nextStepText =
                  ins.retroActionHint ||
                  ins.recommendation ||
                  "Inspect the affected session in Retrospective to review concrete fixes.";
                return `
                  <article class="insight-card" data-severity="${escHtml(ins.severity)}">
                    <div>
                      <div class="insight-head">
                        <span class="tag ${sevCls}"><span class="dot" aria-hidden="true"></span>${escHtml(ins.severity)} · ${escHtml(catLabel)}</span>
                        ${ins.suggestedTarget ? `<code class="insight-target">${escHtml(trunc(ins.suggestedTarget, 30))}</code>` : ""}
                      </div>
                      <h3 class="insight-title">${escHtml(ins.title)}</h3>
                      <p class="insight-evidence">${escHtml(ins.detail)}</p>
                      <div class="insight-action-box">
                        <div><strong>Why it helps:</strong> ${escHtml(whyText)}</div>
                        <div style="margin-top:3px;"><strong>Next step:</strong> ${escHtml(nextStepText)}</div>
                      </div>
                      ${this.renderInsightAgentTagsHtml(ins.affectedAgentIds)}
                    </div>
                    <div class="insight-foot">
                      <span class="insight-savings"${ins.estimatedSavingsTokens ? ` title="Estimated fresh-token savings"` : ""}>${escHtml(savingsText)}</span>
                      <button type="button" class="btn-secondary btn-sm" data-open-retro="${escHtml(sampleSid)}">Inspect in Retro</button>
                    </div>
                  </article>
                `;
              })
              .join("")}
          </div>`;

    return `
      <section class="card" aria-labelledby="usage-insights-title" data-card-guide="${this.isCardGuideOpen("insights") ? "open" : "closed"}">
        <div class="card-head">
          <div class="card-head-left">
            <h2 class="card-title" id="usage-insights-title">Actionable Efficiency Insights</h2>
            ${this.renderCardGuideButton(
              "insights",
              "Actionable Efficiency Insights",
              "Automated rules scan sessions for tier mismatches, small cache packs, and late handoffs."
            )}
          </div>
          <div class="card-head-right">
            <span class="tag ${tagCls}"><span class="dot" aria-hidden="true"></span>${escHtml(tagLabel)}</span>
          </div>
        </div>
        <div class="card-body">
          ${this.renderCardGuideCallout(
            "insights",
            "<strong>How this helps:</strong> Automated rules scan your sessions for expensive tier mismatches, small context packs missing cache discounts, and late handoffs—ranked by estimated credit savings."
          )}
          ${bodyHtml}
        </div>
      </section>
    `;
  }

  private renderTrendsAndCompositionHtml(data: UsageInsightsResponse): string {
    const trends = data.trends;
    const maxVal = Math.max(
      1,
      ...trends.map((b) =>
        this.metricMode === "tokens"
          ? Math.max(1, b.totalTokens)
          : this.metricMode === "percent"
            ? 100
            : Math.max(0.1, b.credits)
      )
    );
    const activeIdx =
      this.selectedBucketIdx !== null && trends[this.selectedBucketIdx]
        ? this.selectedBucketIdx
        : trends.length > 0
          ? trends.length - 1
          : null;
    const activeBucket: UsageTrendBucket | null =
      activeIdx !== null ? (trends[activeIdx] ?? null) : null;

    const topLbl =
      this.metricMode === "tokens"
        ? fmtTokens(maxVal)
        : this.metricMode === "percent"
          ? "100%"
          : `${Math.round(maxVal)} cr`;
    const midLbl =
      this.metricMode === "tokens"
        ? fmtTokens(maxVal / 2)
        : this.metricMode === "percent"
          ? "50%"
          : `${Math.round(maxVal / 2)} cr`;

    const barsHtml =
      trends.length === 0
        ? `<div class="muted" style="padding:18px;text-align:center;width:100%;">No time-series buckets in this window yet.</div>`
        : trends
            .map((b, idx) => {
              const raw =
                this.metricMode === "tokens"
                  ? b.totalTokens
                  : this.metricMode === "percent"
                    ? b.cacheHitRate
                    : b.credits;
              const hPx = Math.max(18, Math.round((raw / maxVal) * 120));
              const tot = Math.max(1, b.totalTokens);
              const cacheRatio =
                this.metricMode === "percent"
                  ? 1
                  : Math.max(0, Math.min(1, b.cacheReadTokens / tot));
              const cacheH = Math.round(cacheRatio * hPx);
              const freshH = this.metricMode === "percent" ? 0 : Math.max(4, hPx - cacheH);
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
                    ${freshH > 0 ? `<div class="trend-seg-fresh" style="height:${freshH}px;"></div>` : ""}
                    <div class="trend-seg-cache" style="height:${cacheH}px;"></div>
                  </div>
                  <span class="trend-lbl">${escHtml(b.label)}</span>
                </button>
              `;
            })
            .join("");

    const hoverBucket =
      this.hoveredBucketIdx !== null ? (trends[this.hoveredBucketIdx] ?? null) : null;
    const tooltipHtml = hoverBucket
      ? `
        <strong>${escHtml(hoverBucket.label)}</strong>
        <span class="mono">${escHtml(fmtCredits(hoverBucket.credits))} · ${escHtml(fmtTokens(hoverBucket.totalTokens))} tok</span>
        <span class="mono" style="color:var(--accent-text);">${escHtml(fmtPct(hoverBucket.cacheHitRate))} cache</span>
      `
      : "";

    const readoutHtml = activeBucket
      ? `
        <span><strong>${escHtml(activeBucket.label)}:</strong> ${
          this.metricMode === "tokens"
            ? `${fmtTokens(activeBucket.totalTokens)} tok (${fmtTokens(activeBucket.freshTokens)} fresh)`
            : this.metricMode === "percent"
              ? `${fmtPct(activeBucket.cacheHitRate)} cache · ${fmtPct(activeBucket.toolErrorRate)} tool err`
              : `${escHtml(fmtCredits(activeBucket.credits))} (${escHtml(fmtUsd(activeBucket.costUsd) || "$0.00")})`
        } · ${activeBucket.sessionCount} sess · err ${escHtml(fmtPct(activeBucket.toolErrorRate))}</span>
        <span class="mono" style="color:var(--accent-text);font-weight:600;">Cache ${escHtml(fmtPct(activeBucket.cacheHitRate))}</span>
      `
      : `<span>Select a bucket for breakdown</span><span class="mono" style="color:var(--focus-ring);">Fresh vs Cache Read</span>`;

    const trendTableRowsHtml =
      trends.length === 0
        ? `<tr><td colspan="5" class="muted">No time-series buckets in this window yet.</td></tr>`
        : trends
            .map(
              (b) => `
                <tr>
                  <th scope="row">${escHtml(b.label)}</th>
                  <td data-label="Credits" class="mono">${escHtml(fmtCredits(b.credits))}</td>
                  <td data-label="Tokens" class="mono">${escHtml(fmtTokens(b.totalTokens))}</td>
                  <td data-label="Cache %" class="mono">${escHtml(fmtPct(b.cacheHitRate))}</td>
                  <td data-label="Sessions" class="mono">${b.sessionCount}</td>
                </tr>
              `
            )
            .join("");

    const comp = data.composition;
    const totTok = Math.max(1, comp.totalTokens);
    const totalCr = Math.max(0, data.summary.totalCredits);
    const compItems = this.getCompositionItems(data);
    const activeCompItem =
      compItems.find((i) => i.key === this.highlightedCompKey) ?? compItems[0];

    const compBarHtml = compItems
      .filter((c) => c.tok > 0)
      .map((c) => {
        const pct = Math.max(1.5, (c.tok / totTok) * 100);
        const isActive = this.highlightedCompKey === c.key ? "true" : "false";
        return `<div class="stacked-seg" data-seg-key="${escHtml(c.key)}" data-seg-active="${isActive}" style="width:${pct.toFixed(1)}%;background:${c.color};" title="${escHtml(c.name)}: ${fmtTokens(c.tok)}"></div>`;
      })
      .join("");

    const compLegendHtml = compItems
      .map((c) => {
        const pct = (c.tok / totTok) * 100;
        const approxCr = (c.tok / totTok) * totalCr;
        const val =
          this.metricMode === "tokens"
            ? fmtTokens(c.tok)
            : this.metricMode === "percent"
              ? `${Math.round(pct)}%`
              : fmtCredits(approxCr);
        const pressed = this.highlightedCompKey === c.key;
        return `
          <button type="button" class="legend-row" data-comp-key="${escHtml(c.key)}" aria-pressed="${pressed ? "true" : "false"}">
            <span class="legend-name"><span class="swatch" style="background:${c.color};"></span>${escHtml(c.name)}</span>
            <span class="mono" style="font-size:11.5px;color:var(--text-primary);">${escHtml(val)}</span>
          </button>
        `;
      })
      .join("");

    const compExplainerHtml = activeCompItem
      ? `
        <div><strong>${escHtml(activeCompItem.name)} (${((activeCompItem.tok / totTok) * 100).toFixed(1)}%):</strong> ${escHtml(activeCompItem.meaning)}</div>
        <div><strong>Efficiency tip:</strong> ${escHtml(activeCompItem.tip)}</div>
      `
      : `<div>Select a token category above to see what it pays for and how to optimize it.</div>`;

    const topCategories = [...data.byCategory]
      .sort((a, b) => b.sharePercent - a.sharePercent)
      .slice(0, 5);
    const catColors = [
      "var(--chart-fresh)",
      "var(--chart-drift)",
      "var(--chart-cache)",
      "var(--chart-reasoning)",
      "var(--chart-output)",
    ];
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
                  <span class="mono" style="font-size:11.5px;color:var(--text-primary);">${escHtml(val)}</span>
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
    const catRightLabel =
      this.metricMode === "tokens"
        ? `${fmtTokens(totTok)} total`
        : this.metricMode === "percent"
          ? "100% Share"
          : fmtCredits(totalCr);

    return `
      <div class="split-grid-asym">
        <section class="card" aria-labelledby="usage-trends-title" data-card-guide="${this.isCardGuideOpen("trends") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="usage-trends-title">Activity &amp; Spend Trend</h2>
              ${this.renderCardGuideButton(
                "trends",
                "Activity and Spend Trend",
                "Emerald bars = cached KV hits (~90% cheaper). Aim for >= 65% emerald across runs."
              )}
              <span class="tag info">${escHtml(fmtGranularity(data.scope.window, trends.length))}</span>
            </div>
            <div class="card-head-right">
              <div class="seg-group" role="group" aria-label="Trend view format">
                <button type="button" class="seg-btn" data-trend-mode="chart" aria-pressed="${this.trendViewMode === "chart" ? "true" : "false"}">Chart</button>
                <button type="button" class="seg-btn" data-trend-mode="table" aria-pressed="${this.trendViewMode === "table" ? "true" : "false"}">Table</button>
              </div>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "trends",
              "<strong>Reading the bars:</strong> Tall <strong>emerald</strong> sections mean prompts reused the KV cache (~90% cheaper). Aim for <strong>&gt;= 65% cached</strong> across daily work."
            )}
            <div class="chart-legend-row" ${this.trendViewMode === "chart" ? "" : "hidden"}>
              <div class="chart-legend-items">
                <span class="chart-legend-item"><span class="swatch" style="background:var(--chart-cache);"></span>Cache Read (KV hit)</span>
                <span class="chart-legend-item"><span class="swatch" style="background:var(--chart-fresh);"></span>Fresh Compute</span>
              </div>
              <span class="kbd-hint" style="font-size:11px;color:var(--text-muted);">Click or focus bars to inspect bucket</span>
            </div>
            <div class="trend-chart" ${this.trendViewMode === "chart" ? "" : "hidden"}>
              <div class="trend-plot-wrap">
                <div class="trend-y-axis" aria-hidden="true"><span>${escHtml(topLbl)}</span><span>${escHtml(midLbl)}</span><span>0</span></div>
                <div class="trend-gridlines" aria-hidden="true">
                  <span class="trend-gridline"></span>
                  <span class="trend-gridline"></span>
                  <span class="trend-gridline"></span>
                </div>
                <div class="trend-tooltip" id="trendTooltip" role="tooltip" ${hoverBucket ? "" : "hidden"}>${tooltipHtml}</div>
                <div class="trend-bars" data-trend-bars role="group" aria-label="Usage trend by bucket">
                  ${barsHtml}
                </div>
              </div>
            </div>
            <div id="trendTableFallback" ${this.trendViewMode === "table" ? "" : "hidden"}>
              <div class="table-region" role="region" tabindex="0" aria-labelledby="usage-trends-title">
                <table class="data-table">
                  <caption>Time-series usage breakdown (${escHtml(fmtGranularity(data.scope.window, trends.length))})</caption>
                  <thead>
                    <tr>
                      <th scope="col">Bucket</th>
                      <th scope="col">Credits</th>
                      <th scope="col">Tokens</th>
                      <th scope="col">Cache %</th>
                      <th scope="col">Sessions</th>
                    </tr>
                  </thead>
                  <tbody>${trendTableRowsHtml}</tbody>
                </table>
              </div>
            </div>
            <div class="trend-readout">${readoutHtml}</div>
          </div>
        </section>

        <section class="card" aria-labelledby="usage-comp-title" data-card-guide="${this.isCardGuideOpen("comp") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="usage-comp-title">Token Composition &amp; Categories</h2>
              ${this.renderCardGuideButton(
                "comp",
                "Token Composition",
                "Click any token category below to see what it pays for and how to optimize it."
              )}
            </div>
            <div class="card-head-right">
              <span class="tag info">${escHtml(metricLabel)}</span>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "comp",
              "<strong>Click any token type</strong> below to see what it pays for and how to shrink its share."
            )}
            <div class="stacked-bar" id="compStackedBar" ${this.highlightedCompKey ? `data-highlight="${escHtml(this.highlightedCompKey)}"` : ""} aria-hidden="true">${compBarHtml}</div>
            <div class="legend-grid">${compLegendHtml}</div>
            <div class="comp-explainer" id="compExplainerBox" aria-live="polite">${compExplainerHtml}</div>
            <hr class="usage-divider" />
            <div class="subhead-row">
              <span class="subhead-label">Work Category Attribution</span>
              <span class="mono" style="font-size:11px;color:var(--text-muted);">${escHtml(catRightLabel)}</span>
            </div>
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
        (r.configuredTier &&
          r.observedTiers.some(
            (t) =>
              t !== r.configuredTier &&
              t === "reasoning" &&
              r.configuredTier !== "reasoning"
          ))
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
              const spendNum =
                this.metricMode === "tokens"
                  ? r.totalTokens
                  : this.metricMode === "percent"
                    ? r.sharePercent
                    : r.credits;
              const roleName = r.label || r.agentKey;
              return `
                <tr>
                  <th scope="row" data-value="${escHtml(roleName)}">${escHtml(roleName)}</th>
                  <td data-label="Configured → Used Tier"><span class="mono" style="font-size:11.5px;">${escHtml(cfg)} → <strong style="color:${hasBleed ? "var(--status-err-fg)" : "var(--status-live-fg)"}">${escHtml(obs)}</strong></span>${hasBleed ? ` <span class="tag err">Bleed ${escHtml(fmtCredits(r.reasoningBleedCredits))}</span>` : ""}</td>
                  <td data-label="Turns" class="mono" data-value="${r.turns}">${r.turns}</td>
                  <td data-label="Cache %" class="mono" data-value="${r.cacheHitRate}">${escHtml(fmtPct(r.cacheHitRate, 0))}</td>
                  <td data-label="Smart Zone" class="mono" data-value="${r.smartZoneRatePercent}">${escHtml(fmtPct(r.smartZoneRatePercent, 0))}</td>
                  <td data-label="Spend" class="mono" data-value="${spendNum}">${escHtml(spend)}</td>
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
                <th scope="row" data-value="${escHtml(t.toolName)}"><code>${escHtml(t.toolName)}</code></th>
                <td data-label="Calls / Err" class="mono" data-value="${t.calls}">${t.calls} / ${t.errors}</td>
                <td data-label="Bursts" class="mono" data-value="${t.repeatBurstCount}">${t.repeatBurstCount}</td>
                <td data-label="2-Strike Loops" data-value="${t.twoStrikeViolations}">${t.twoStrikeViolations > 0 ? `<span class="tag err">${t.twoStrikeViolations}</span>` : `<span class="tag live">0</span>`}</td>
                <td data-label="Est. Waste" class="mono" data-value="${t.estimatedWasteTokens}">${fmtTokens(t.estimatedWasteTokens)} tok</td>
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
        <section class="card standalone-only" id="ide-comparison-card" aria-labelledby="ide-comp-title" data-card-guide="${this.isCardGuideOpen("ide") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="ide-comp-title">IDE Benchmark Comparison</h2>
              ${this.renderCardGuideButton(
                "ide",
                "IDE Benchmark Comparison",
                "Compares cache efficiency and average session cost across IDEs (Standalone only)."
              )}
            </div>
            <div class="card-head-right">
              <span class="tag info">Standalone Multi-IDE</span>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "ide",
              "<strong>Cross-IDE view:</strong> Spot which IDE adapter yields the highest cache reuse and lowest cost per session (hidden in <code>embed=1</code> mode)."
            )}
            <div class="table-region" role="region" tabindex="0" aria-labelledby="ide-comp-title">
              <table class="data-table sortable-table" id="ideTable">
                <caption>Cross-IDE efficiency comparison for current window</caption>
                <thead>
                  <tr>
                    ${this.renderSortHeader("ideTable", 0, "IDE", "text")}
                    ${this.renderSortHeader("ideTable", 1, "Sessions", "number", "descending")}
                    ${this.renderSortHeader("ideTable", 2, "Cache %", "number")}
                    ${this.renderSortHeader("ideTable", 3, "Avg / Sess", "number")}
                    ${this.renderSortHeader("ideTable", 4, "Smart Zone", "number")}
                  </tr>
                </thead>
                <tbody>
                  ${
                    data.byIde.length === 0
                      ? `<tr><td colspan="5" class="muted">No cross-IDE sessions in this scope.</td></tr>`
                      : data.byIde
                          .map((i) => {
                            const meta = getIdeMeta(i.ide);
                            const cls = ideTagClass(i.ide);
                            return `
                              <tr>
                                <th scope="row" data-value="${escHtml(meta.label)}"><span class="tag-ide ${cls}">${escHtml(meta.label)}</span></th>
                                <td data-label="Sessions" class="mono" data-value="${i.sessionCount}">${i.sessionCount}</td>
                                <td data-label="Cache %" class="mono" data-value="${i.cacheHitRate}">${escHtml(fmtPct(i.cacheHitRate))}</td>
                                <td data-label="Avg / Sess" class="mono" data-value="${i.avgCreditsPerSession}">${escHtml(fmtCredits(i.avgCreditsPerSession))}</td>
                                <td data-label="Smart Zone" class="mono" data-value="${i.smartZoneRatePercent}">${escHtml(fmtPct(i.smartZoneRatePercent, 0))}</td>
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
        <section class="card" aria-labelledby="roles-title" data-card-guide="${this.isCardGuideOpen("roles") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="roles-title">Role Leaderboard &amp; Tier Compliance</h2>
              ${this.renderCardGuideButton(
                "roles",
                "Role Leaderboard",
                "Detects when balanced/fast agents accidentally used costly reasoning models."
              )}
            </div>
            <div class="card-head-right">
              <span class="tag ${mismatchCount > 0 ? "work" : "live"}"><span class="dot" aria-hidden="true"></span>${mismatchCount} tier ${mismatchCount === 1 ? "mismatch" : "mismatches"}</span>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "roles",
              "<strong>Why routing matters:</strong> Reasoning models cost ~3x more per turn. Keep routine QA, shell runs, and file searches on <strong>Balanced</strong> or <strong>Fast</strong>."
            )}
            <div class="table-sort-bar">
              <label for="rolesMobileSort" class="subhead-label">Sort roles</label>
              <select id="rolesMobileSort" class="table-sort-select" data-mobile-sort="rolesTable">
                <option value="5:descending">Spend (High → Low)</option>
                <option value="2:descending">Turns (High → Low)</option>
                <option value="3:descending">Cache % (High → Low)</option>
                <option value="4:descending">Smart Zone %</option>
                <option value="0:ascending">Role (A → Z)</option>
              </select>
            </div>
            <div class="table-region" role="region" tabindex="0" aria-labelledby="roles-title">
              <table class="data-table sortable-table" id="rolesTable">
                <caption>Configured role tier vs observed runtime tier and Smart Zone adherence</caption>
                <thead>
                  <tr>
                    ${this.renderSortHeader("rolesTable", 0, "Role", "text")}
                    <th scope="col">Configured → Used Tier</th>
                    ${this.renderSortHeader("rolesTable", 2, "Turns", "number")}
                    ${this.renderSortHeader("rolesTable", 3, "Cache %", "number")}
                    ${this.renderSortHeader("rolesTable", 4, "Smart Zone", "number")}
                    ${this.renderSortHeader("rolesTable", 5, "Spend", "number", "descending")}
                  </tr>
                </thead>
                <tbody>${rolesBodyHtml}</tbody>
              </table>
            </div>
          </div>
        </section>

        <section class="card" aria-labelledby="churn-title" data-card-guide="${this.isCardGuideOpen("churn") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="churn-title">Tool Churn &amp; 2-Strike Violations</h2>
              ${this.renderCardGuideButton(
                "churn",
                "Tool Churn",
                "Flags repeated failing tool calls. Stop after 2 failures to save context & retries."
              )}
            </div>
            <div class="card-head-right">
              <span class="tag ${totalTwoStrike > 0 ? "err" : "live"}"><span class="dot" aria-hidden="true"></span>${totalTwoStrike} two-strike</span>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "churn",
              "<strong>2-Strike Rule:</strong> Repeating the same failing command wastes full-context tokens. Agents should pause and change approach after <strong>2 consecutive errors</strong>."
            )}
            <div class="table-sort-bar">
              <label for="churnMobileSort" class="subhead-label">Sort tools</label>
              <select id="churnMobileSort" class="table-sort-select" data-mobile-sort="churnTable">
                <option value="4:descending">Est. Waste (High → Low)</option>
                <option value="3:descending">2-Strike Loops</option>
                <option value="1:descending">Calls / Err</option>
                <option value="0:ascending">Tool (A → Z)</option>
              </select>
            </div>
            <div class="table-region" role="region" tabindex="0" aria-labelledby="churn-title">
              <table class="data-table sortable-table" id="churnTable">
                <caption>High-error or repetitive tool calls across evaluated sessions</caption>
                <thead>
                  <tr>
                    ${this.renderSortHeader("churnTable", 0, "Tool", "text")}
                    ${this.renderSortHeader("churnTable", 1, "Calls / Err", "number")}
                    ${this.renderSortHeader("churnTable", 2, "Bursts", "number")}
                    ${this.renderSortHeader("churnTable", 3, "2-Strike Loops", "number")}
                    ${this.renderSortHeader("churnTable", 4, "Est. Waste", "number", "descending")}
                  </tr>
                </thead>
                <tbody>${churnBodyHtml}</tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <div class="split-grid ${scoped ? "is-single-col" : ""}" id="diagnostics-bottom-grid">
        <section class="card" aria-labelledby="ctx-health-title" data-card-guide="${this.isCardGuideOpen("health") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="ctx-health-title">Context Health &amp; Delegation Overhead</h2>
              ${this.renderCardGuideButton(
                "health",
                "Context Health",
                "Smart Zone <= 40% keeps AI accuracy sharp; hand off at 55% before > 70% compaction."
              )}
            </div>
            <div class="card-head-right">
              <span class="tag live"><span class="dot" aria-hidden="true"></span>Smart Zone &lt;= 40%</span>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "health",
              "<strong>Smart Zone (&lt;= 40%):</strong> Model reasoning stays sharpest under 40% context. Hand off at <strong>55%</strong> to avoid costly compaction above 70%."
            )}
            <div class="health-meter" role="img" aria-label="Agent runs by context zone: ${szPct}% Smart Zone, ${drPct}% Drift, ${cpPct}% Compact">
              <div class="health-seg" style="width:${szPct}%;background:var(--chart-cache);" title="Smart Zone ${szPct}% (${ch.smartZoneCount})"></div>
              <div class="health-seg" style="width:${drPct}%;background:var(--chart-drift);" title="Drift Zone ${drPct}% (${ch.driftZoneCount})"></div>
              <div class="health-seg" style="width:${cpPct}%;background:var(--chart-compact);" title="Compact Zone ${cpPct}% (${ch.compactZoneCount})"></div>
            </div>
            <div class="health-legend">
              <span class="chart-legend-item"><span class="swatch" style="background:var(--chart-cache);"></span>Smart &lt;=40% (<strong>${szPct}%</strong>)</span>
              <span class="chart-legend-item"><span class="swatch" style="background:var(--chart-drift);"></span>Drift 40–70% (<strong>${drPct}%</strong>)</span>
              <span class="chart-legend-item"><span class="swatch" style="background:var(--chart-compact);"></span>Compact &gt;70% (<strong>${cpPct}%</strong>)</span>
            </div>
            <div class="health-grid">
              <div class="mini-stat"><span>Handoffs @55%</span><b>${ch.handoffsRecorded} / ${ch.handoffThresholdCrossings}</b></div>
              <div class="mini-stat"><span>Coordinator Share</span><b>${escHtml(fmtPct(del.orchestrationSharePercent, 0))}</b></div>
              <div class="mini-stat"><span>Trivial Spawns</span><b style="color:${del.trivialSubagentSpawns > 0 ? "var(--status-work-fg)" : "var(--text-primary)"};">${del.trivialSubagentSpawns} / ${del.totalSubagentSpawns}</b></div>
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
              const zoneTagCls =
                zone.id === "smart" ? "live" : zone.id === "drift" ? "work" : "err";
              const ideMeta = getIdeMeta(s.ide);
              const ideCls = ideTagClass(s.ide);
              const metricText =
                this.metricMode === "tokens"
                  ? fmtTokens(s.totalTokens)
                  : this.metricMode === "percent"
                    ? `${fmtPct(s.cacheHitRate)} cache`
                    : fmtCredits(s.credits);
              const sortNum =
                this.metricMode === "tokens"
                  ? s.totalTokens
                  : this.metricMode === "percent"
                    ? s.cacheHitRate
                    : s.credits;
              const titleText = trunc(s.title || s.sessionId, 38);
              const isFocused = this.focusedSessionId === s.sessionId;
              const ideChip = scoped
                ? ""
                : `<span class="tag-ide ${ideCls}">${escHtml(ideMeta.short || ideMeta.label)}</span> `;
              return `
                <tr class="${isFocused ? "is-focused-row" : ""}" data-session-row="${escHtml(s.sessionId)}" data-clickable="true">
                  <th scope="row" data-value="${escHtml(titleText)}">
                    <div>${escHtml(titleText)}</div>
                    <div class="session-row-sub">${ideChip}${s.isMultiAgent ? `Multi-agent (${s.agentCount}a)` : "Solo"} · ${s.turns} turns</div>
                  </th>
                  <td data-label="Metrics" class="mono" data-value="${sortNum}">${escHtml(metricText)} · ${escHtml(fmtPct(s.cacheHitRate))} cache</td>
                  <td data-label="Peak Ctx" data-value="${Math.round(s.peakContextPercent)}"><span class="tag ${zoneTagCls}"><span class="dot" aria-hidden="true"></span>${Math.round(s.peakContextPercent)}% ${escHtml(zone.label)}</span></td>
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
                      <span class="tag idle">${escHtml(sizeLabel)}</span>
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
        <section class="card" aria-labelledby="sessions-title" data-card-guide="${this.isCardGuideOpen("sessions") ? "open" : "closed"}">
          <div class="card-head">
            <div class="card-head-left">
              <h2 class="card-title" id="sessions-title">Recent Sessions &amp; Baseline Ledger</h2>
              ${this.renderCardGuideButton(
                "sessions",
                "Recent Sessions Ledger",
                "Click any row or Retro to inspect session deltas and tailored improvement actions."
              )}
            </div>
            <div class="card-head-right">
              <span class="tag idle">Click row or Retro to compare</span>
            </div>
          </div>
          <div class="card-body">
            ${this.renderCardGuideCallout(
              "sessions",
              "<strong>Compare runs:</strong> Click <strong>Retro</strong> on any session to benchmark its cost, cache hit, and errors against your baseline and get tailored improvement prompts."
            )}
            <div class="table-sort-bar">
              <label for="sessionsMobileSort" class="subhead-label">Sort sessions</label>
              <select id="sessionsMobileSort" class="table-sort-select" data-mobile-sort="sessionsTable">
                <option value="1:descending">Metrics (High → Low)</option>
                <option value="2:ascending">Peak Ctx (Smart first)</option>
                <option value="0:ascending">Session (A → Z)</option>
              </select>
            </div>
            <div class="table-region" role="region" tabindex="0" aria-labelledby="sessions-title">
              <table class="data-table sortable-table" id="sessionsTable">
                <caption>Recent sessions with peak context zone and retrospective actions</caption>
                <thead>
                  <tr>
                    ${this.renderSortHeader("sessionsTable", 0, "Session", "text")}
                    ${this.renderSortHeader("sessionsTable", 1, "Metrics", "number", "descending")}
                    ${this.renderSortHeader("sessionsTable", 2, "Peak Ctx", "number")}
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
            <div class="card-head-left">
              <h2 class="card-title" id="retro-hist-title">Retrospective History (docs/retrospectives/)</h2>
            </div>
            <div class="card-head-right">
              <span class="tag info">${this.retroHistory.length} saved · &lt;= 4 KB cap</span>
            </div>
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
      const retroAgents = p.roleComparison.map((r) => ({
        id: r.agentId,
        label: r.role && r.role.trim() ? formatActorName(r.role) : undefined,
      }));
      const sessInsightsHtml =
        p.sessionInsights.length === 0
          ? `<div class="issue-row ok">${renderUsageIcon("check", 14)} No session-level efficiency warnings detected.</div>`
          : p.sessionInsights
              .map(
                (ins) => `
                  <div class="proposal-card">
                    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center;">
                      <strong style="font-size:12.5px;color:var(--text-primary);">${escHtml(ins.title)}</strong>
                      <span class="tag ${ins.severity === "warning" ? "work" : "info"}">${escHtml(ins.severity)}</span>
                    </div>
                    <span style="font-size:12px;color:var(--text-muted);">${escHtml(ins.detail)}</span>
                    <span style="font-size:12px;color:var(--text-secondary);"><strong>Action:</strong> ${escHtml(ins.retroActionHint || ins.recommendation)}</span>
                    ${this.renderInsightAgentTagsHtml(ins.affectedAgentIds, retroAgents)}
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
                          <td data-label="Model / Tier">${escHtml(trunc(r.model, 24))} (${escHtml(r.observedTier)}${r.tierMismatch ? ` · cfg ${escHtml(r.configuredTier ?? "?")}` : ""})</td>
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
              <h2 style="font-size:12.5px;color:var(--text-primary);margin:0;">Prior Retrospectives</h2>
              ${priorList
                .map(
                  (pr) => `
                    <div class="mini-stat">
                      <span><code>${escHtml(pr.fileName)}</code> · ${escHtml(pr.date)}</span>
                      <span style="color:var(--text-secondary);font-size:12px;">${escHtml(pr.summaryLine)}</span>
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
          <div class="mini-stat"><span>Cache Hit Δ</span><b style="color:${d.cacheHitDeltaPoints >= 0 ? "var(--status-live-fg)" : "var(--status-work-fg)"};">${escHtml(fmtSignedPts(d.cacheHitDeltaPoints))}</b></div>
          <div class="mini-stat"><span>Tokens / Turn Δ</span><b>${escHtml(fmtSignedPct(d.tokensPerTurnDeltaPercent))}</b></div>
          <div class="mini-stat"><span>Tool Errors Δ</span><b style="color:${d.toolErrorDeltaPoints <= 0 ? "var(--status-live-fg)" : "var(--status-err-fg)"};">${escHtml(fmtSignedPts(d.toolErrorDeltaPoints))}</b></div>
        </div>

        <div class="cmd-box">
          <div style="min-width:0;">
            <span class="cmd-box-label">${escHtml(hint.label)}</span>
            <code class="cmd-box-code">${escHtml(hint.command)}</code>
          </div>
          <button type="button" class="btn-secondary btn-sm" data-retro-copy-cmd="${escHtml(hint.command)}" data-copied="${this.retroCmdCopied ? "true" : "false"}">${this.retroCmdCopied ? "Copied ✓" : "Copy"}</button>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;">
          <h2 style="font-size:12.5px;color:var(--text-primary);margin:0;">Session Findings &amp; Proposed Targets</h2>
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
        <span style="font-size:11.5px;color:var(--text-muted);">Canonical <code>.agent-team/</code> edits require explicit human approval via <code>ask_human</code>.</span>
        ${
          this.retroTargetSessionId
            ? `<button type="button" class="btn-primary btn-sm" data-retro-inspect-studio="${escHtml(this.retroTargetSessionId)}">Inspect in Live Studio</button>`
            : ""
        }
      </div>
    `;
  }

  private render(): void {
    this.pendingRender = false;
    const liveHtml = `<div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-usage-live>${escHtml(this.liveAnnouncement)}</div>`;

    if (this.loading && !this.data) {
      this.root.innerHTML = `
        <div class="usage-view" data-guides="${this.guideNotesOn ? "on" : "off"}">
          ${liveHtml}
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
        <div class="usage-view" data-guides="${this.guideNotesOn ? "on" : "off"}">
          ${liveHtml}
          ${this.renderScopeToolbarHtml()}
          <div class="empty-state-card">
            <span class="tag err"><span class="dot" aria-hidden="true"></span>Telemetry Unavailable</span>
            <h2>Usage Insights Unavailable</h2>
            <p>${escHtml(this.errorMsg)}</p>
            <div class="empty-state-actions">
              <button type="button" class="btn-primary btn-sm" data-usage-refresh>Retry</button>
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
        <div class="usage-view" data-guides="${this.guideNotesOn ? "on" : "off"}">
          ${liveHtml}
          ${this.renderScopeToolbarHtml()}
          <div class="view-placeholder">Select a window or refresh to load usage insights.</div>
          <div data-ctxpool-mount></div>
        </div>
      `;
      this.contextPool.mountInto(this.root.querySelector("[data-ctxpool-mount]"));
      return;
    }

    const errorBannerHtml = this.errorMsg
      ? `<div class="issue-row warn" role="status"><span>${renderUsageIcon("warning", 14)} Refresh failed: ${escHtml(this.errorMsg)}</span></div>`
      : "";

    const emptyNoticeHtml =
      data.summary.sessionCount === 0
        ? `
          <div class="empty-state-card" role="status">
            <span class="tag work"><span class="dot" aria-hidden="true"></span>No Sessions Matched</span>
            <h2>No telemetry recorded in this filter scope</h2>
            <p>No sessions matched this window (${escHtml(data.scope.window)})${this.multiOnly ? " with Multi-agent only enabled" : ""}. Try expanding the window to <strong>30d</strong> or <strong>All</strong>.</p>
            <div class="empty-state-actions">
              ${this.windowScope !== "30d" ? `<button type="button" class="btn-primary btn-sm" data-usage-insights-window="30d">Expand to 30d</button>` : ""}
              ${this.windowScope !== "all" ? `<button type="button" class="btn-secondary btn-sm" data-usage-insights-window="all">Expand to All</button>` : ""}
              <button type="button" class="btn-secondary btn-sm" data-usage-reset-filters>Reset Filters</button>
            </div>
          </div>
        `
        : "";

    this.root.innerHTML = `
      <div class="usage-view" data-guides="${this.guideNotesOn ? "on" : "off"}">
        ${liveHtml}
        ${this.renderScopeToolbarHtml()}
        ${errorBannerHtml}
        ${emptyNoticeHtml}
        ${this.renderEfficiencyDigestHtml(data)}
        ${this.renderKpiStripHtml(data)}
        ${this.renderInsightsStripHtml(data.insights)}
        ${this.renderTrendsAndCompositionHtml(data)}
        ${this.renderDiagnosticsHtml(data)}
        ${this.renderSessionsAndHistoryHtml(data)}
        <div data-ctxpool-mount></div>
      </div>
    `;
    this.reapplyActiveSorts();
    this.contextPool.mountInto(this.root.querySelector("[data-ctxpool-mount]"));
  }
}
