import { fetchEventBody } from "../api.js";
import type {
  AgentNodeSnapshot,
  NormalizedEvent,
  TeamDefinitionEntry,
} from "../types.js";
import type { ExecutionStepsState } from "../state/executionSteps.js";
import { renderExecutionStepsCardHtml } from "./ExecutionStepsCard.js";
import { renderIcon } from "../utils/icons.js";
import {
  classifyEventReadable,
  cleanSummaryText,
  copyTextSafe,
  escHtml,
  fmtClock,
  fmtContextWindow,
  fmtTokens,
  formatActorName,
  getContextZone,
  getIdeMeta,
  getStatusStyle,
  trunc,
  truncateWords,
} from "../utils.js";

export interface InspectorSessionContext {
  sessionId?: string;
  ide?: string;
  project?: string;
  workspace?: string;
}

export interface PayloadInspectorCallbacks {
  onClose?: () => void;
  onOpenReader?: (event: NormalizedEvent) => void;
  onOpenWaiting?: (agentId: string) => void;
  onScrubToEvent?: (event: NormalizedEvent) => void;
  getSessionContext?: () => InspectorSessionContext;
}

export interface InspectRenderOptions {
  openSheet?: boolean;
  definition?: TeamDefinitionEntry;
  labelMap?: Map<string, string>;
  executionSteps?: ExecutionStepsState | null;
  isLive?: boolean;
}

function extractInlineBodyText(ev: NormalizedEvent): string {
  const p = ev.payload;
  return (
    (typeof p?.body === "string" && p.body.trim()) ||
    (typeof p?.message === "string" && p.message.trim()) ||
    (typeof p?.Message === "string" && p.Message.trim()) ||
    (typeof p?.prompt === "string" && p.prompt.trim()) ||
    ""
  );
}

function extractFullNarrative(ev: NormalizedEvent, hydratedBody?: string): string {
  const cleanedSummary = cleanSummaryText(ev.summary);
  if (hydratedBody && hydratedBody.trim().length > 0) {
    return hydratedBody.trim();
  }
  const candidate = extractInlineBodyText(ev);
  if (candidate && candidate.length > cleanedSummary.length + 12) {
    return candidate.trim();
  }
  return cleanedSummary || "No summary recorded.";
}

interface CapturedViewState {
  detailsOpen: Map<string, boolean>;
  rootScrollTop: number;
  preScrollTops: Map<string, number>;
}

export class PayloadInspector {
  private static readonly MAX_INSPECTOR_BODY_CACHE = 120;
  private container: HTMLElement;
  private cb: PayloadInspectorCallbacks;
  private dialog: HTMLDialogElement;
  private dlgReaderBtn: HTMLButtonElement | null = null;
  private dlgScrubBtn: HTMLButtonElement | null = null;
  private dlgRespondBtn: HTMLButtonElement | null = null;
  private currentEvent: NormalizedEvent | null = null;
  private currentRenderOpts: InspectRenderOptions = {};
  private currentCursorEventId: string | null = null;
  private currentWaitingAgentId: string | null = null;
  private currentHasPendingPrompt = false;
  private currentTargetKey: string | null = null;
  private currentSessionId = "";
  private hydrationSeq = 0;
  private bodyCache = new Map<string, { body?: string; unavailable?: boolean }>();
  private loadingBodyKeys = new Set<string>();
  private lastCopyText = "";
  private lastMarkup: {
    headerTitleHtml: string;
    inlineBodyHtml: string;
    modalBodyHtml: string;
  } | null = null;
  private lastRenderedInline: {
    targetKey: string | null;
    headerTitleHtml: string;
    bodyHtml: string;
    hasEvent: boolean;
    hasPending: boolean;
  } | null = null;
  private lastRenderedDialog: {
    targetKey: string | null;
    headerTitleHtml: string;
    bodyHtml: string;
  } | null = null;

  constructor(container: HTMLElement, cb: PayloadInspectorCallbacks = {}) {
    this.container = container;
    this.cb = cb;

    const dlg = document.createElement("dialog");
    dlg.className = "inspector-dialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "inspectorDialogTitle");
    dlg.innerHTML = `
      <div class="insp-sheet-shell">
        <div class="sheet-handle" aria-hidden="true"></div>
        <div class="insp-sheet-head">
          <div class="insp-title-row" id="inspectorDialogTitle" data-dlg-title>Details</div>
          <div class="insp-head-actions">
            <button type="button" class="btn-primary btn-sm insp-respond-btn" data-dlg-respond hidden>${renderIcon("help", { size: 13 })}<span>View in Messages</span></button>
            <button type="button" class="scrub-to-btn" data-dlg-scrub-here hidden>Scrub to here</button>
            <button type="button" class="copy-btn reader-launch-btn" data-open-reader hidden>Reader View</button>
            <button type="button" class="copy-btn" data-dlg-copy>Copy JSON</button>
            <button type="button" class="insp-icon-btn" data-dlg-close aria-label="Close details">${renderIcon("close", { size: 15 })}</button>
          </div>
        </div>
        <div class="insp-sheet-body" data-dlg-body></div>
      </div>
    `;
    document.body.appendChild(dlg);
    this.dialog = dlg;

    // Mandatory light-dismiss fallback for browsers without HTMLDialogElement.prototype.closedBy (Safari)
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      dlg.addEventListener("click", (event) => {
        if (event.target !== dlg) return;
        const rect = dlg.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) {
          dlg.close();
        }
      });
    }

    dlg.querySelector("[data-dlg-close]")?.addEventListener("click", () => dlg.close());
    this.dlgReaderBtn = dlg.querySelector<HTMLButtonElement>("[data-open-reader]");
    this.dlgReaderBtn?.addEventListener("click", () => {
      const ev = this.currentEvent;
      if (!ev) return;
      if (this.dialog.open) this.dialog.close();
      this.cb.onOpenReader?.(ev);
    });
    this.dlgScrubBtn = dlg.querySelector<HTMLButtonElement>("[data-dlg-scrub-here]");
    this.dlgScrubBtn?.addEventListener("click", () => {
      const ev = this.currentEvent;
      if (!ev) return;
      if (this.dialog.open) this.dialog.close();
      this.cb.onScrubToEvent?.(ev);
    });
    this.dlgRespondBtn = dlg.querySelector<HTMLButtonElement>("[data-dlg-respond]");
    const handleOpenWaiting = () => {
      const aid = this.currentWaitingAgentId;
      if (!aid) return;
      if (this.dialog.open) this.dialog.close();
      this.cb.onOpenWaiting?.(aid);
    };
    this.dlgRespondBtn?.addEventListener("click", handleOpenWaiting);
    dlg.addEventListener("click", (e) => {
      if ((e.target as Element | null)?.closest("[data-insp-respond-body]")) {
        handleOpenWaiting();
      }
    });
    this.container.addEventListener("click", (e) => {
      if ((e.target as Element | null)?.closest("[data-insp-respond-body]")) {
        const aid = this.currentWaitingAgentId;
        if (aid) this.cb.onOpenWaiting?.(aid);
      }
    });
    const dlgCopy = dlg.querySelector<HTMLButtonElement>("[data-dlg-copy]");
    dlgCopy?.addEventListener("click", () => {
      if (dlgCopy) void this.handleCopyClick(dlgCopy);
    });

    this.renderEmpty();
  }

  public dispose(): void {
    this.hydrationSeq += 1;
    this.bodyCache.clear();
    this.loadingBodyKeys.clear();
    if (this.dialog.open) this.dialog.close();
    this.dialog.remove();
  }

  public resetSession(): void {
    this.hydrationSeq += 1;
    this.currentSessionId = "";
    this.currentCursorEventId = null;
    this.bodyCache.clear();
    this.loadingBodyKeys.clear();
  }

  public setCursorEventId(eventId: string | null): void {
    if (this.currentCursorEventId === eventId) return;
    this.currentCursorEventId = eventId;
    this.syncScrubButtonsVisibility();
  }

  public openModal(): void {
    if (!this.lastMarkup) return;
    this.syncDialogContent();
    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  public closeModal(): void {
    if (this.dialog.open) {
      this.dialog.close();
    }
  }

  public renderEmpty(): void {
    this.currentEvent = null;
    this.currentWaitingAgentId = null;
    this.currentHasPendingPrompt = false;
    this.currentTargetKey = null;
    if (this.dlgReaderBtn) this.dlgReaderBtn.hidden = true;
    if (this.dlgScrubBtn) this.dlgScrubBtn.hidden = true;
    if (this.dlgRespondBtn) this.dlgRespondBtn.hidden = true;
    this.lastCopyText = "";
    this.lastMarkup = null;
    this.lastRenderedInline = null;
    this.lastRenderedDialog = null;
    if (this.container.getAttribute("data-inspector-state") !== "empty") {
      this.container.setAttribute("data-inspector-state", "empty");
      this.container.innerHTML = `
        <div class="insp-empty-bar">
          <span class="insp-title">Payload Inspector</span>
          <span class="insp-sub">Select an event or agent to inspect payload</span>
        </div>
      `;
    }
    if (this.dialog.open) this.dialog.close();
  }

  private canScrubCurrentEvent(): boolean {
    return Boolean(
      this.currentEvent &&
        this.cb.onScrubToEvent &&
        this.currentEvent.id !== this.currentCursorEventId
    );
  }

  private syncScrubButtonsVisibility(): void {
    const show = this.canScrubCurrentEvent();
    if (this.dlgScrubBtn) this.dlgScrubBtn.hidden = !show;
    const inlineBtn = this.container.querySelector<HTMLButtonElement>("[data-insp-scrub-here]");
    if (inlineBtn) inlineBtn.hidden = !show;
  }

  private cacheBodyEntry(
    cacheKey: string,
    entry: { body?: string; unavailable?: boolean }
  ): void {
    if (this.bodyCache.has(cacheKey)) {
      this.bodyCache.delete(cacheKey);
    }
    this.bodyCache.set(cacheKey, entry);
    if (this.bodyCache.size > PayloadInspector.MAX_INSPECTOR_BODY_CACHE) {
      const oldestKey = this.bodyCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.bodyCache.delete(oldestKey);
      }
    }
  }

  private async lazyFetchEventBody(ev: NormalizedEvent, sessionId: string): Promise<void> {
    const cacheKey = `${sessionId}\0${ev.id}`;
    if (this.bodyCache.has(cacheKey) || this.loadingBodyKeys.has(cacheKey)) return;

    const reqSeq = this.hydrationSeq;
    const ctx = this.cb.getSessionContext?.() ?? {};
    this.loadingBodyKeys.add(cacheKey);

    try {
      const res = await fetchEventBody({
        sessionId,
        eventId: ev.id,
        ide: ev.ide && ev.ide !== "unknown" ? ev.ide : ctx.ide,
        project: ev.projectId || ctx.project,
        workspace: ev.workspacePath || ctx.workspace,
      });
      if (reqSeq !== this.hydrationSeq) return;
      if (res.ok && typeof res.body === "string" && res.body.trim()) {
        this.cacheBodyEntry(cacheKey, { body: res.body.trim() });
      } else {
        this.cacheBodyEntry(cacheKey, { unavailable: true });
      }
    } catch {
      if (reqSeq !== this.hydrationSeq) return;
      this.cacheBodyEntry(cacheKey, { unavailable: true });
    } finally {
      if (reqSeq === this.hydrationSeq) {
        this.loadingBodyKeys.delete(cacheKey);
        if (this.currentEvent?.id === ev.id) {
          this.renderEvent(this.currentEvent, {
            ...this.currentRenderOpts,
            openSheet: false,
          });
        }
      }
    }
  }

  public renderEvent(ev: NormalizedEvent, opts: InspectRenderOptions = {}): void {
    const targetKey = `ev:${ev.id}`;
    const ctx = this.cb.getSessionContext?.() ?? {};
    const sessionId = ev.sessionId || ctx.sessionId || "";
    if (this.currentSessionId && sessionId && this.currentSessionId !== sessionId) {
      this.hydrationSeq += 1;
      this.bodyCache.clear();
      this.loadingBodyKeys.clear();
    }
    if (sessionId) {
      this.currentSessionId = sessionId;
    }

    this.currentEvent = ev;
    this.currentRenderOpts = opts;
    this.currentWaitingAgentId = null;
    this.currentHasPendingPrompt = false;
    this.currentTargetKey = targetKey;
    if (this.dlgReaderBtn) this.dlgReaderBtn.hidden = false;
    if (this.dlgScrubBtn) this.dlgScrubBtn.hidden = !this.canScrubCurrentEvent();
    if (this.dlgRespondBtn) this.dlgRespondBtn.hidden = true;
    const ide = getIdeMeta(ev.ide);
    const cls = classifyEventReadable(ev);
    const labelMap = opts.labelMap;

    const inlineBodyText = extractInlineBodyText(ev);
    const cacheKey = `${sessionId}\0${ev.id}`;
    const cached = sessionId ? this.bodyCache.get(cacheKey) : undefined;
    if (cached) {
      // Refresh LRU insertion order on read hit
      this.bodyCache.delete(cacheKey);
      this.bodyCache.set(cacheKey, cached);
    }
    const needsHydration =
      Boolean(sessionId) &&
      (ev.bodyTruncated === true ||
        (typeof ev.bodyLength === "number" && ev.bodyLength > inlineBodyText.length));

    let hydrationNoticeHtml = "";
    if (needsHydration && !cached?.body) {
      if (cached?.unavailable) {
        hydrationNoticeHtml = `<div class="insp-hydrating-note is-unavailable">Full body unavailable (evicted from server cache)</div>`;
      } else {
        hydrationNoticeHtml = `<div class="insp-hydrating-note">Loading full body…</div>`;
        if (!this.loadingBodyKeys.has(cacheKey)) {
          void this.lazyFetchEventBody(ev, sessionId);
        }
      }
    }

    const effectivePayload =
      cached?.body && ev.payload
        ? { ...ev.payload, body: cached.body }
        : cached?.body
          ? { body: cached.body }
          : ev.payload;
    const payloadJson = effectivePayload
      ? JSON.stringify(effectivePayload, null, 2)
      : "(no structured payload)";
    this.lastCopyText = JSON.stringify(
      cached?.body ? { ...ev, payload: effectivePayload } : ev,
      null,
      2
    );

    const headerTitleHtml = `
      <span class="pill ${cls.cssClass}">${escHtml(cls.badge)}</span>
      <span class="insp-title">${escHtml(cls.humanTitle)}</span>
      <span class="ide-chip ide-${escHtml(ide.id)}">${escHtml(ide.label)}</span>
    `;

    const actorDisplay = formatActorName(ev.agentId, labelMap, ev.agentLabel);
    const targetDisplay =
      ev.targetAgentId && ev.targetAgentId !== ev.agentId
        ? formatActorName(ev.targetAgentId, labelMap)
        : "";
    const showToolMeta =
      Boolean(ev.toolName) && ev.toolName?.toLowerCase() !== "call_mcp_tool";
    const narrative = extractFullNarrative(ev, cached?.body);

    const buildBody = (jsonOpenByDefault: boolean) => `
      <div class="insp-meta">
        <span><b>Actor:</b> ${escHtml(actorDisplay)}</span>
        ${targetDisplay ? `<span><b>Target:</b> ${escHtml(targetDisplay)}</span>` : ""}
        ${showToolMeta ? `<span><b>Tool:</b> <code>${escHtml(ev.toolName)}</code></span>` : ""}
        <span><b>Time:</b> ${escHtml(fmtClock(ev.ts || ev.epoch))}</span>
      </div>
      ${hydrationNoticeHtml}
      <div class="insp-summary insp-narrative">${escHtml(narrative)}</div>
      <details class="insp-def-details" data-details-key="event-payload-json" ${jsonOpenByDefault ? "open" : ""}>
        <summary>Raw Telemetry Payload (JSON)</summary>
        <div class="insp-pre-wrap" role="region" tabindex="0" aria-label="Event JSON payload">
          <pre class="insp-pre"><code>${escHtml(payloadJson)}</code></pre>
        </div>
      </details>
    `;

    const inlineBodyHtml = buildBody(false);
    const modalBodyHtml = buildBody(true);

    this.lastMarkup = { headerTitleHtml, inlineBodyHtml, modalBodyHtml };
    this.renderInline(headerTitleHtml, inlineBodyHtml, targetKey);
    if (opts.openSheet) {
      this.openModal();
    } else if (this.dialog.open) {
      this.syncDialogContent();
    }
  }

  public renderAgent(agent: AgentNodeSnapshot, opts: InspectRenderOptions = {}): void {
    const targetKey = `agent:${agent.id}`;
    this.currentEvent = null;
    const isAiAgent = (agent.nodeType ?? "agent") === "agent";
    this.currentHasPendingPrompt = Boolean(isAiAgent && agent.pendingPrompt);
    this.currentWaitingAgentId = this.currentHasPendingPrompt ? agent.id : null;
    this.currentTargetKey = targetKey;
    if (this.dlgReaderBtn) this.dlgReaderBtn.hidden = true;
    if (this.dlgScrubBtn) this.dlgScrubBtn.hidden = true;
    if (this.dlgRespondBtn) this.dlgRespondBtn.hidden = !this.currentHasPendingPrompt;
    const ide = getIdeMeta(agent.ide);
    const st = getStatusStyle(agent.status);
    const def = opts.definition;
    const displayName = formatActorName(agent.id, opts.labelMap, agent.label);

    const meaningfulRecent = (agent.recentActions ?? [])
      .filter((r) => !r.routineEnd)
      .slice(-8)
      .reverse();

    this.lastCopyText = JSON.stringify(
      def ? { agent, definition: def } : agent,
      null,
      2
    );

    const modelLabel = agent.usage?.model || agent.model || "";
    const usage = agent.usage;
    const zone = usage ? getContextZone(usage.contextPercent) : null;

    const headerTitleHtml = `
      <span class="insp-title">${escHtml(displayName)}</span>
      <span class="s-status ${st.cssClass}">${st.label}</span>
      <span class="ide-chip ide-${escHtml(ide.id)}">${escHtml(ide.label)}</span>
      ${modelLabel && modelLabel !== "Unknown" ? `<span class="usage-model-pill">${escHtml(trunc(modelLabel, 26))}</span>` : ""}
    `;

    // Deduplicate roleType vs boardRole (e.g. prevent `qa` + `qa`)
    const roleTypeLabel = (def?.roleType ?? "").trim();
    const boardRoleLabel = (def?.boardRole ?? "").trim();
    const showBoardRole =
      Boolean(boardRoleLabel) &&
      boardRoleLabel.toLowerCase() !== roleTypeLabel.toLowerCase();

    const defTools = def?.tools ?? def?.capabilities ?? [];
    const defBlockHtml = def
      ? `
        <div class="insp-def-box">
          <div class="insp-def-head">
            <span class="pill board">${escHtml(roleTypeLabel || "agent")}</span>
            ${showBoardRole ? `<span class="pill dispatch">${escHtml(boardRoleLabel)}</span>` : ""}
            <span class="pill tool">${escHtml(def.source_ide)}</span>
            <span class="muted">~${def.est_tokens} tokens</span>
          </div>
          ${def.description ? `<div class="insp-def-desc">${escHtml(cleanSummaryText(def.description))}</div>` : ""}
          ${
            defTools.length > 0
              ? `<div class="chip-wrap">${defTools
                  .map((t) => `<span class="cap-chip">${escHtml(t)}</span>`)
                  .join("")}</div>`
              : ""
          }
          ${
            def.preview
              ? `<details class="insp-def-details" data-details-key="agent-prompt-preview">
                  <summary>Prompt Preview (<code>${escHtml(def.source_path)}</code>)</summary>
                  <div class="insp-pre-wrap" role="region" tabindex="0" aria-label="Agent prompt preview">
                    <pre class="insp-pre"><code>${escHtml(def.preview)}</code></pre>
                  </div>
                </details>`
              : ""
          }
        </div>
      `
      : "";

    const recentHtml =
      meaningfulRecent.length > 0
        ? `
          <div class="insp-activity-section">
            <div class="insp-activity-hdr">Recent Activity</div>
            <div class="insp-activity-list" role="list">
              ${meaningfulRecent
                .map((r) => {
                  const rCls = classifyEventReadable({
                    kind: r.kind,
                    toolName: r.toolName,
                    summary: r.text,
                    payload: r.isError ? { isError: true } : undefined,
                  });
                  const cleanText = truncateWords(
                    cleanSummaryText(r.text) || rCls.humanTitle,
                    160
                  );
                  return `
                    <div class="insp-act-row" role="listitem">
                      <span class="insp-act-time">${escHtml(fmtClock(r.ts))}</span>
                      <span class="pill ${rCls.cssClass}">${escHtml(rCls.badge)}</span>
                      <span class="insp-act-text">${escHtml(cleanText)}</span>
                    </div>
                  `;
                })
                .join("")}
            </div>
          </div>
        `
        : "";

    const pendingPromptHtml = agent.pendingPrompt
      ? `
        <div class="insp-waiting-callout">
          <div class="insp-waiting-head">
            <span class="needs-input-pill">${renderIcon("help", { size: 12 })}<span>${agent.pendingPrompt.kind === "approval" ? "Approval Needed" : "Needs Input"}</span></span>
            <button type="button" class="btn-primary btn-sm" data-insp-respond-body>View in Messages</button>
          </div>
          <div class="insp-waiting-title">${escHtml(cleanSummaryText(agent.pendingPrompt.title))}</div>
        </div>
      `
      : "";

    const execStepsHtml = opts.executionSteps
      ? renderExecutionStepsCardHtml(opts.executionSteps, {
          variant: "inspector",
          isLive: opts.isLive ?? true,
        })
      : "";

    const bodyHtml = `
      ${pendingPromptHtml}
      <div class="insp-meta">
        <span><b>ID:</b> <code>${escHtml(agent.id)}</code></span>
        <span><b>Tools:</b> ${agent.toolCalls}</span>
        <span><b>Msgs:</b> ${agent.messagesSent}↑ / ${agent.messagesReceived}↓</span>
        ${
          usage && zone
            ? `<span><b>Tokens:</b> <code>${fmtTokens(usage.totalTokens)}</code> · <span class="zone-pill zone-${zone.cssClass}">${usage.contextPercent.toFixed(1)}% / ${fmtContextWindow(usage.contextWindow)} (${escHtml(zone.label)})</span></span>`
            : ""
        }
        ${agent.activeTool ? `<span><b>Active:</b> <code>${escHtml(agent.activeTool)}</code></span>` : ""}
      </div>
      <div class="insp-summary">${escHtml(cleanSummaryText(agent.summary || agent.role || "Standby"))}</div>
      ${
        usage && zone && usage.contextWindow > 0
          ? `<div class="ctx-micro">
              <div class="ctx-micro-head">
                <span>Context Window (${usage.contextPercent.toFixed(1)}%)</span>
                <span>${fmtTokens(usage.contextTokens || usage.totalTokens)} / ${fmtContextWindow(usage.contextWindow)}</span>
              </div>
              <div class="ctx-track" title="Smart Zone <=40% · Handoff 55% · Compact >70%">
                <div class="ctx-fill is-${zone.id}" style="width:${Math.min(100, Math.max(0, usage.contextPercent)).toFixed(1)}%"></div>
                <span class="ctx-tick" style="left:40%"></span>
                <span class="ctx-tick" style="left:55%"></span>
                <span class="ctx-tick" style="left:70%"></span>
              </div>
            </div>`
          : ""
      }
      ${execStepsHtml}
      ${defBlockHtml}
      ${recentHtml}
    `;

    this.lastMarkup = {
      headerTitleHtml,
      inlineBodyHtml: bodyHtml,
      modalBodyHtml: bodyHtml,
    };
    this.renderInline(headerTitleHtml, bodyHtml, targetKey);
    if (opts.openSheet) {
      this.openModal();
    } else if (this.dialog.open) {
      this.syncDialogContent();
    }
  }

  private getDetailsKey(el: HTMLDetailsElement, idx: number): string {
    const explicit = el.dataset.detailsKey?.trim();
    if (explicit) return explicit;
    const summary = el.querySelector("summary")?.textContent?.trim();
    const cls = el.className.trim();
    return `${cls}|${summary || idx}`;
  }

  private captureViewState(scrollRoot: Element | null): CapturedViewState {
    const detailsOpen = new Map<string, boolean>();
    const preScrollTops = new Map<string, number>();
    if (!scrollRoot) {
      return { detailsOpen, rootScrollTop: 0, preScrollTops };
    }
    scrollRoot.querySelectorAll<HTMLDetailsElement>("details").forEach((det, idx) => {
      detailsOpen.set(this.getDetailsKey(det, idx), det.open);
    });
    scrollRoot.querySelectorAll<HTMLElement>(".insp-pre-wrap").forEach((pre, idx) => {
      const det = pre.closest("details");
      const key = det ? this.getDetailsKey(det, idx) : `pre:${idx}`;
      if (pre.scrollTop > 0) preScrollTops.set(key, pre.scrollTop);
    });
    return {
      detailsOpen,
      rootScrollTop: (scrollRoot as HTMLElement).scrollTop || 0,
      preScrollTops,
    };
  }

  private restoreViewState(scrollRoot: Element | null, state: CapturedViewState): void {
    if (!scrollRoot) return;
    // Restore <details> open states first so expanded layout height exists before restoring scrollTop
    scrollRoot.querySelectorAll<HTMLDetailsElement>("details").forEach((det, idx) => {
      const key = this.getDetailsKey(det, idx);
      if (state.detailsOpen.has(key)) {
        det.open = Boolean(state.detailsOpen.get(key));
      }
    });
    if (state.rootScrollTop > 0) {
      (scrollRoot as HTMLElement).scrollTop = state.rootScrollTop;
    }
    scrollRoot.querySelectorAll<HTMLElement>(".insp-pre-wrap").forEach((pre, idx) => {
      const det = pre.closest("details");
      const key = det ? this.getDetailsKey(det, idx) : `pre:${idx}`;
      const saved = state.preScrollTops.get(key);
      if (saved && saved > 0) pre.scrollTop = saved;
    });
  }

  private renderInline(headerTitleHtml: string, bodyHtml: string, targetKey: string): void {
    const hasEvent = this.currentEvent !== null;
    const hasPending = this.currentHasPendingPrompt;
    const isOpen = this.container.getAttribute("data-inspector-state") === "open";
    const prev = this.lastRenderedInline;

    if (
      isOpen &&
      prev &&
      prev.targetKey === targetKey &&
      prev.hasEvent === hasEvent &&
      prev.hasPending === hasPending &&
      prev.headerTitleHtml === headerTitleHtml &&
      prev.bodyHtml === bodyHtml
    ) {
      this.syncScrubButtonsVisibility();
      return;
    }

    const sameTarget = isOpen && prev?.targetKey === targetKey;
    const existingTitle = isOpen ? this.container.querySelector(".insp-title-row") : null;
    const existingBody = isOpen
      ? this.container.querySelector<HTMLElement>(".insp-inline-body")
      : null;

    if (
      isOpen &&
      prev &&
      prev.hasEvent === hasEvent &&
      prev.hasPending === hasPending &&
      existingTitle &&
      existingBody
    ) {
      if (prev.headerTitleHtml !== headerTitleHtml) {
        existingTitle.innerHTML = headerTitleHtml;
      }
      if (!sameTarget || prev.bodyHtml !== bodyHtml) {
        const containerScrollTop = sameTarget ? this.container.scrollTop : 0;
        const captured = sameTarget ? this.captureViewState(existingBody) : null;
        existingBody.innerHTML = bodyHtml;
        if (captured) {
          this.restoreViewState(existingBody, captured);
          if (containerScrollTop > 0) this.container.scrollTop = containerScrollTop;
        } else {
          existingBody.scrollTop = 0;
          this.container.scrollTop = 0;
        }
      }
      this.lastRenderedInline = {
        targetKey,
        headerTitleHtml,
        bodyHtml,
        hasEvent,
        hasPending,
      };
      this.syncScrubButtonsVisibility();
      return;
    }

    const containerScrollTop = sameTarget ? this.container.scrollTop : 0;
    const captured = sameTarget ? this.captureViewState(existingBody ?? this.container) : null;

    this.container.setAttribute("data-inspector-state", "open");
    this.container.innerHTML = `
      <div class="insp-head">
        <div class="insp-title-row">${headerTitleHtml}</div>
        <div class="insp-head-actions">
          ${hasPending ? `<button type="button" class="btn-primary btn-sm insp-respond-btn" data-insp-respond>${renderIcon("help", { size: 13 })}<span>View in Messages</span></button>` : ""}
          ${hasEvent ? `<button type="button" class="scrub-to-btn" data-insp-scrub-here ${this.canScrubCurrentEvent() ? "" : "hidden"}>Scrub to here</button>` : ""}
          ${hasEvent ? `<button type="button" class="copy-btn reader-launch-btn" data-open-reader>Reader View</button>` : ""}
          <button type="button" class="copy-btn" data-copy-payload>Copy JSON</button>
          <button type="button" class="insp-icon-btn" data-expand-payload title="Expand full payload viewer" aria-label="Expand payload viewer">${renderIcon("expand", { size: 15 })}</button>
          <button type="button" class="insp-icon-btn" data-close-payload title="Collapse inspector" aria-label="Close inspector">${renderIcon("close", { size: 15 })}</button>
        </div>
      </div>
      <div class="insp-inline-body">${bodyHtml}</div>
    `;

    const triggerOpenWaiting = () => {
      const aid = this.currentWaitingAgentId;
      if (aid) this.cb.onOpenWaiting?.(aid);
    };
    this.container.querySelector("[data-insp-respond]")?.addEventListener("click", triggerOpenWaiting);
    this.container.querySelector("[data-insp-scrub-here]")?.addEventListener("click", () => {
      const ev = this.currentEvent;
      if (!ev) return;
      if (this.dialog.open) this.dialog.close();
      this.cb.onScrubToEvent?.(ev);
    });
    this.container.querySelector("[data-open-reader]")?.addEventListener("click", () => {
      const ev = this.currentEvent;
      if (!ev) return;
      if (this.dialog.open) this.dialog.close();
      this.cb.onOpenReader?.(ev);
    });
    const copyBtn = this.container.querySelector<HTMLButtonElement>("[data-copy-payload]");
    copyBtn?.addEventListener("click", () => {
      if (copyBtn) void this.handleCopyClick(copyBtn);
    });
    this.container
      .querySelector("[data-expand-payload]")
      ?.addEventListener("click", () => this.openModal());
    this.container.querySelector("[data-close-payload]")?.addEventListener("click", () => {
      this.renderEmpty();
      this.cb.onClose?.();
    });

    if (captured) {
      const nextBody = this.container.querySelector<HTMLElement>(".insp-inline-body");
      this.restoreViewState(nextBody ?? this.container, captured);
      if (containerScrollTop > 0) this.container.scrollTop = containerScrollTop;
    } else {
      this.container.scrollTop = 0;
    }

    this.lastRenderedInline = {
      targetKey,
      headerTitleHtml,
      bodyHtml,
      hasEvent,
      hasPending,
    };
  }

  private syncDialogContent(): void {
    if (!this.lastMarkup) return;
    const targetKey = this.currentTargetKey;
    const prev = this.lastRenderedDialog;
    if (
      prev &&
      prev.targetKey === targetKey &&
      prev.headerTitleHtml === this.lastMarkup.headerTitleHtml &&
      prev.bodyHtml === this.lastMarkup.modalBodyHtml
    ) {
      return;
    }

    const titleEl = this.dialog.querySelector("[data-dlg-title]");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-dlg-body]");
    if (titleEl && prev?.headerTitleHtml !== this.lastMarkup.headerTitleHtml) {
      titleEl.innerHTML = this.lastMarkup.headerTitleHtml;
    }
    const sameTarget = Boolean(prev && prev.targetKey === targetKey);
    if (bodyEl && (!sameTarget || prev?.bodyHtml !== this.lastMarkup.modalBodyHtml)) {
      const captured = sameTarget ? this.captureViewState(bodyEl) : null;
      bodyEl.innerHTML = this.lastMarkup.modalBodyHtml;
      if (captured) {
        this.restoreViewState(bodyEl, captured);
      } else {
        bodyEl.scrollTop = 0;
      }
    }
    this.lastRenderedDialog = {
      targetKey,
      headerTitleHtml: this.lastMarkup.headerTitleHtml,
      bodyHtml: this.lastMarkup.modalBodyHtml,
    };
  }

  private async handleCopyClick(btn: HTMLButtonElement): Promise<void> {
    if (!this.lastCopyText) return;
    const ok = await copyTextSafe(this.lastCopyText);
    btn.textContent = ok ? "Copied ✓" : "Copy failed";
    btn.classList.toggle("copied", ok);
    window.setTimeout(() => {
      btn.textContent = "Copy JSON";
      btn.classList.remove("copied");
    }, 1600);
  }
}
