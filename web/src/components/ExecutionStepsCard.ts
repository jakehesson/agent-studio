import {
  formatStepElapsed,
  type ChecklistMilestone,
  type ExecutionStepItem,
  type ExecutionStepStatus,
  type ExecutionStepsState,
} from "../state/executionSteps.js";
import { escHtml } from "../utils.js";

const STATUS_SR_PREFIX: Record<ExecutionStepStatus, string> = {
  done: "Completed: ",
  in_progress: "In progress: ",
  pending: "Pending: ",
  failed: "Failed: ",
  skipped: "Skipped: ",
};

export function renderStepGlyphHtml(
  status: ExecutionStepStatus,
  frozen = false
): string {
  if (status === "done") {
    return `<svg class="exec-step-icon is-done" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  if (status === "in_progress") {
    return `<span class="exec-step-spinner ${frozen ? "is-frozen" : ""}" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`;
  }
  if (status === "failed") {
    return `<svg class="exec-step-icon is-failed" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35"/><path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  if (status === "skipped") {
    return `<svg class="exec-step-icon is-skipped" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35" stroke-dasharray="2.5 2"/><path d="M5.4 8h5.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  return `<svg class="exec-step-icon is-pending" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35"/></svg>`;
}

export function renderProgressSegmentsHtml(
  steps: ReadonlyArray<Pick<ExecutionStepItem, "status">>
): string {
  if (!steps.length) return "";
  return `
    <div class="step-progress-segments" aria-hidden="true">
      ${steps.map((s) => `<span class="step-seg is-${s.status}"></span>`).join("")}
    </div>
  `;
}

function renderStepDuration(
  step: ExecutionStepItem,
  isLive: boolean,
  frozen: boolean,
  nowEpochMs?: number
): string {
  if (step.status === "done" && step.startedEpoch && step.completedEpoch) {
    const secs = Math.max(0, Math.round(step.completedEpoch - step.startedEpoch));
    if (secs > 0) {
      const m = Math.floor(secs / 60);
      const rem = String(secs % 60).padStart(2, "0");
      return `${m}:${rem}`;
    }
  }
  if (step.status === "in_progress" && isLive && !frozen && step.startedEpoch) {
    return formatStepElapsed(step.startedEpoch, nowEpochMs);
  }
  return "";
}

export function renderStepsListHtml(
  steps: ReadonlyArray<ExecutionStepItem>,
  opts: {
    agentId: string;
    frozen?: boolean;
    isLive?: boolean;
    nowEpochMs?: number;
    enableJump?: boolean;
  }
): string {
  const { agentId, frozen = false, isLive = true, nowEpochMs, enableJump = false } = opts;
  const rowsHtml = steps
    .map((step) => {
      const statusCls = `is-${step.status}`;
      const currentAttr = step.status === "in_progress" ? ` aria-current="step"` : "";
      const srPrefix = `<span class="sr-only">${STATUS_SR_PREFIX[step.status]}</span>`;
      const glyph = `<span class="exec-step-glyph">${renderStepGlyphHtml(step.status, frozen)}</span>`;
      const dur = renderStepDuration(step, isLive, frozen, nowEpochMs);
      const jumpEventId =
        enableJump && (step.status === "done" || step.status === "in_progress" || step.status === "failed")
          ? step.completedEventId || step.firstActiveEventId || ""
          : "";

      if (jumpEventId) {
        return `
          <li class="exec-step-row ${statusCls}"${currentAttr}>
            <button
              type="button"
              class="exec-step-btn"
              data-jump-step-ev="${escHtml(jumpEventId)}"
              data-jump-step-agent="${escHtml(agentId)}"
              title="Jump to related message in stream"
            >
              ${glyph}
              ${srPrefix}
              <span class="exec-step-title">${escHtml(step.title)}</span>
              <span class="exec-step-meta">
                ${dur ? `<span>${escHtml(dur)}</span>` : ""}
                <span class="exec-step-jump" aria-hidden="true">↗</span>
              </span>
            </button>
          </li>
        `;
      }

      return `
        <li class="exec-step-row ${statusCls}"${currentAttr}>
          <div class="exec-step-row-inner">
            ${glyph}
            ${srPrefix}
            <span class="exec-step-title">${escHtml(step.title)}</span>
            ${dur ? `<span class="exec-step-meta">${escHtml(dur)}</span>` : ""}
          </div>
        </li>
      `;
    })
    .join("");

  return `<ol class="exec-steps-list">${rowsHtml}</ol>`;
}

export interface AgentChecklistTab {
  agentId: string;
  label: string;
  doneCount: number;
  totalCount: number;
  failedCount: number;
  hasInProgress: boolean;
  selected: boolean;
}

export interface ExecutionStepsCardOptions {
  variant: "dock" | "pinned" | "popover" | "sheet" | "inspector";
  collapsed?: boolean;
  isLive?: boolean;
  nowEpochMs?: number;
  replayLabel?: string;
  enableJump?: boolean;
  agentLabel?: string;
  agentTabs?: AgentChecklistTab[];
  includeHeader?: boolean;
  showExpandSheetBtn?: boolean;
}

export function renderExecutionStepsCardHtml(
  state: ExecutionStepsState,
  opts: ExecutionStepsCardOptions
): string {
  const {
    variant,
    collapsed = false,
    isLive = true,
    nowEpochMs,
    replayLabel,
    enableJump = false,
    agentLabel,
    agentTabs,
    includeHeader = true,
    showExpandSheetBtn = false,
  } = opts;

  const isDock = variant === "dock" || variant === "pinned";
  const hasInProgress = state.steps.some((s) => s.status === "in_progress");
  const failedCount =
    typeof state.failedCount === "number"
      ? state.failedCount
      : state.steps.filter((s) => s.status === "failed").length;
  const allDone =
    state.doneCount === state.totalCount && state.totalCount > 0 && failedCount === 0;
  const frozen = !isLive || Boolean(state.sessionEnded) || Boolean(state.isStaleEnded);

  const activeStep = state.steps.find((s) => s.status === "in_progress");
  const failedStep = state.steps.find((s) => s.status === "failed");
  const focusLabel = state.focus || activeStep?.activeForm || "";
  const elapsed =
    !frozen && hasInProgress && state.focusSinceEpoch
      ? formatStepElapsed(state.focusSinceEpoch, nowEpochMs)
      : "";

  const collapsedPreview = failedStep
    ? `✕ ${failedStep.title}`
    : activeStep
      ? activeStep.title
      : state.isStaleEnded
        ? `${state.doneCount}/${state.totalCount} marked done`
        : allDone
          ? "All steps complete"
          : `${state.doneCount}/${state.totalCount} marked done`;

  const listHtml = renderStepsListHtml(state.steps, {
    agentId: state.agentId,
    frozen,
    isLive,
    nowEpochMs,
    enableJump,
  });

  const footerText = state.isStaleEnded
    ? `Session ended · ${state.doneCount}/${state.totalCount} marked done`
    : state.sessionEnded && !allDone
      ? `Session ended · ${state.doneCount}/${state.totalCount} marked done`
      : state.sessionEnded && allDone
        ? `Session complete · ${state.doneCount}/${state.totalCount} done`
        : !isLive
          ? replayLabel || `Replaying · ${state.doneCount}/${state.totalCount}`
          : focusLabel && !allDone
            ? focusLabel
            : allDone
              ? `Completed · ${state.doneCount}/${state.totalCount} done`
              : "";

  const footerRight = state.isStaleEnded || state.sessionEnded
    ? "Ended"
    : !isLive
      ? "Replay"
      : elapsed;

  const footerHtml =
    footerText
      ? `
        <div class="exec-steps-footer">
          <span class="exec-steps-focus-text">${escHtml(footerText)}</span>
          ${footerRight ? `<span class="exec-steps-elapsed tabular-nums">${escHtml(footerRight)}</span>` : ""}
        </div>
      `
      : "";

  if (variant === "popover" || variant === "sheet") {
    const headerHtml = includeHeader
      ? `
        <div class="exec-steps-head is-static">
          <div class="exec-steps-head-left">
            <span class="exec-steps-label">${escHtml(agentLabel || state.agentId)}</span>
            <span class="exec-steps-count tabular-nums">${state.doneCount}/${state.totalCount}</span>
            ${failedCount > 0 ? `<span class="exec-steps-failed-pill">${failedCount} failed</span>` : ""}
          </div>
          <span class="exec-steps-source">${escHtml(state.sourceTool)}</span>
        </div>
      `
      : "";
    const barFooter = state.isStaleEnded
      ? `Session ended · ${state.doneCount}/${state.totalCount} marked done`
      : state.sessionEnded
        ? `Completed · ${state.doneCount}/${state.totalCount}`
        : !isLive
          ? replayLabel || "Timeline replay"
          : elapsed
            ? `${elapsed} elapsed · Active turn`
            : "Active checklist";

    return `
      ${headerHtml}
      ${renderProgressSegmentsHtml(state.steps)}
      ${listHtml}
      <div class="popover-actions-bar">
        <span>${escHtml(barFooter)}${variant === "popover" ? ` <span class="kbd-hint">Esc</span>` : ""}</span>
        <button type="button" class="open-thread-btn" data-open-thread="${escHtml(state.agentId)}">Open Thread ↗</button>
      </div>
    `;
  }

  if (isDock) {
    const switcherHtml =
      agentTabs && agentTabs.length > 1
        ? `
          <div class="exec-agent-switcher" role="group" aria-label="Active agent checklists">
            ${agentTabs
              .map(
                (t) => `
                  <button
                    type="button"
                    class="exec-agent-pill ${t.failedCount > 0 ? "has-failed" : ""}"
                    data-dock-agent="${escHtml(t.agentId)}"
                    aria-pressed="${t.selected ? "true" : "false"}"
                    title="${escHtml(t.label)}: ${t.doneCount}/${t.totalCount}"
                  >
                    <span>${escHtml(t.label)}</span>
                    <span class="pill-frac tabular-nums">${t.doneCount}/${t.totalCount}</span>
                  </button>
                `
              )
              .join("")}
          </div>
        `
        : "";

    const dockCls = [
      "exec-steps-card",
      "is-dock",
      "is-pinned",
      collapsed ? "is-collapsed" : "",
      allDone ? "is-all-done" : "",
      failedCount > 0 ? "has-failed" : "",
      state.isStaleEnded ? "is-stale-ended" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return `
      <section class="${dockCls}" aria-label="Live execution steps">
        <div class="exec-steps-head">
          <button
            type="button"
            class="exec-steps-toggle"
            data-exec-steps-toggle
            aria-expanded="${collapsed ? "false" : "true"}"
          >
            <span class="exec-steps-chevron" aria-hidden="true">${collapsed ? "▸" : "▾"}</span>
            <span class="exec-steps-label">Live Steps</span>
            <span class="exec-steps-count tabular-nums">${state.doneCount}/${state.totalCount}</span>
          </button>
          ${failedCount > 0 ? `<span class="exec-steps-failed-pill">${failedCount} failed</span>` : ""}
          ${
            collapsed
              ? `<span class="exec-steps-collapsed-preview">${escHtml(collapsedPreview)}</span>`
              : `<div class="exec-steps-head-right">
                  ${
                    showExpandSheetBtn && state.totalCount > 4
                      ? `<button type="button" class="exec-expand-sheet-btn" data-exec-expand-sheet="${escHtml(state.agentId)}">Expand ⤢</button>`
                      : ""
                  }
                  <span class="exec-steps-source">${escHtml(state.sourceTool)}</span>
                </div>`
          }
        </div>
        ${renderProgressSegmentsHtml(state.steps)}
        ${
          collapsed
            ? ""
            : `
              ${switcherHtml}
              ${listHtml}
              ${footerHtml}
            `
        }
      </section>
    `;
  }

  return `
    <section class="exec-steps-card is-inspector ${allDone ? "is-all-done" : ""}" aria-label="Live execution steps">
      <div class="exec-steps-head is-static">
        <div class="exec-steps-head-left">
          <span class="exec-steps-label">Execution Steps</span>
          <span class="exec-steps-count tabular-nums">${state.doneCount}/${state.totalCount}</span>
          ${failedCount > 0 ? `<span class="exec-steps-failed-pill">${failedCount} failed</span>` : ""}
        </div>
        <span class="exec-steps-source">${escHtml(state.sourceTool)}</span>
      </div>
      ${renderProgressSegmentsHtml(state.steps)}
      ${listHtml}
      ${footerHtml}
    </section>
  `;
}

export interface ChecklistMilestoneRenderOptions {
  agentLabel: string;
  timeLabel: string;
  open?: boolean;
  enableJump?: boolean;
}

export function renderChecklistMilestoneHtml(
  milestone: ChecklistMilestone,
  opts: ChecklistMilestoneRenderOptions
): string {
  const { agentLabel, timeLabel, open = false, enableJump = true } = opts;
  const isFailed = milestone.failedCount > 0;
  const isCompleted =
    milestone.totalCount > 0 &&
    milestone.doneCount === milestone.totalCount &&
    milestone.failedCount === 0;
  const badgeCls = isFailed ? "is-failed" : isCompleted ? "is-completed" : "";
  const listHtml = renderStepsListHtml(milestone.steps, {
    agentId: milestone.agentId,
    frozen: true,
    isLive: false,
    enableJump,
  });

  return `
    <details
      class="milestone-diff"
      id="milestone-${escHtml(milestone.eventId)}"
      data-milestone-ev-id="${escHtml(milestone.eventId)}"
      data-agent-id="${escHtml(milestone.agentId)}"${open ? " open" : ""}
    >
      <summary>
        <span class="milestone-summary-left">
          <span class="milestone-badge ${badgeCls}">${escHtml(agentLabel)} · ${milestone.doneCount}/${milestone.totalCount}</span>
          <span class="milestone-delta">${escHtml(milestone.diffSummary)}</span>
        </span>
        <span class="milestone-summary-right">
          ${timeLabel ? `<span class="milestone-time tabular-nums">${escHtml(timeLabel)}</span>` : ""}
          <span class="lbl-show" aria-hidden="true">Show ▾</span>
          <span class="lbl-hide" aria-hidden="true">Hide ▴</span>
        </span>
      </summary>
      <div class="milestone-body">
        ${listHtml}
      </div>
    </details>
  `;
}

export function formatStepTransitionAnnouncement(
  prev: ExecutionStepsState | null,
  next: ExecutionStepsState | null,
  agentLabel: string
): string {
  if (!next || next.totalCount === 0) return "";
  if (
    prev &&
    prev.agentId === next.agentId &&
    prev.doneCount === next.doneCount &&
    prev.failedCount === next.failedCount &&
    prev.totalCount === next.totalCount &&
    prev.steps.find((s) => s.status === "in_progress")?.title ===
      next.steps.find((s) => s.status === "in_progress")?.title
  ) {
    return "";
  }
  const active = next.steps.find((s) => s.status === "in_progress");
  const failed = next.steps.find((s) => s.status === "failed");
  if (failed) {
    return `${agentLabel} steps ${next.doneCount} of ${next.totalCount}. Failed: ${failed.title}`;
  }
  if (next.doneCount === next.totalCount) {
    return `${agentLabel}: all ${next.totalCount} execution steps completed.`;
  }
  if (active) {
    return `${agentLabel} steps ${next.doneCount} of ${next.totalCount}. In progress: ${active.title}`;
  }
  return `${agentLabel} steps updated: ${next.doneCount} of ${next.totalCount} done.`;
}
