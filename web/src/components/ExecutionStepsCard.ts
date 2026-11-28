import {
  formatStepElapsed,
  type ExecutionStepItem,
  type ExecutionStepsState,
} from "../state/executionSteps.js";
import { escHtml } from "../utils.js";

function renderStepIcon(status: ExecutionStepItem["status"]): string {
  if (status === "done") {
    return `<svg class="exec-step-icon is-done" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  if (status === "in_progress") {
    return `<span class="exec-step-spinner" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`;
  }
  if (status === "failed") {
    return `<svg class="exec-step-icon is-failed" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35"/><path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  if (status === "skipped") {
    return `<svg class="exec-step-icon is-skipped" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35" stroke-dasharray="2.5 2"/><path d="M5.4 8h5.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  return `<svg class="exec-step-icon is-pending" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.35"/></svg>`;
}

export interface ExecutionStepsCardOptions {
  variant: "pinned" | "inspector";
  collapsed?: boolean;
  isLive?: boolean;
  nowEpochMs?: number;
}

export function renderExecutionStepsCardHtml(
  state: ExecutionStepsState,
  opts: ExecutionStepsCardOptions
): string {
  const { variant, collapsed = false, isLive = true, nowEpochMs } = opts;
  const hasInProgress = state.steps.some((s) => s.status === "in_progress");
  const allDone = state.doneCount === state.totalCount && state.totalCount > 0;

  const activeStep = state.steps.find((s) => s.status === "in_progress");
  const focusLabel = state.focus || activeStep?.activeForm || "";
  const elapsed =
    isLive && hasInProgress && state.focusSinceEpoch
      ? formatStepElapsed(state.focusSinceEpoch, nowEpochMs)
      : "";

  const rowsHtml = state.steps
    .map((step) => {
      const statusCls = `is-${step.status}`;
      return `
        <li class="exec-step-row ${statusCls}">
          <span class="exec-step-glyph">${renderStepIcon(step.status)}</span>
          <span class="exec-step-title">${escHtml(step.title)}</span>
        </li>
      `;
    })
    .join("");

  const footerHtml =
    focusLabel && !allDone
      ? `
        <div class="exec-steps-footer">
          <span class="exec-steps-focus-text">${escHtml(focusLabel)}</span>
          ${elapsed ? `<span class="exec-steps-elapsed">${escHtml(elapsed)}</span>` : ""}
        </div>
      `
      : "";

  if (variant === "pinned") {
    return `
      <div class="exec-steps-card is-pinned ${collapsed ? "is-collapsed" : ""} ${allDone ? "is-all-done" : ""}">
        <button
          type="button"
          class="exec-steps-head"
          data-exec-steps-toggle
          aria-expanded="${collapsed ? "false" : "true"}"
        >
          <span class="exec-steps-head-left">
            <span class="exec-steps-chevron" aria-hidden="true">${collapsed ? "▸" : "▾"}</span>
            <span class="exec-steps-label">Execution Steps</span>
            <span class="exec-steps-count">${state.doneCount}/${state.totalCount}</span>
          </span>
          ${
            collapsed && activeStep
              ? `<span class="exec-steps-collapsed-preview">${escHtml(activeStep.title)}</span>`
              : `<span class="exec-steps-source">${escHtml(state.sourceTool)}</span>`
          }
        </button>
        ${
          collapsed
            ? ""
            : `
              <ul class="exec-steps-list" role="list">
                ${rowsHtml}
              </ul>
              ${footerHtml}
            `
        }
      </div>
    `;
  }

  return `
    <div class="exec-steps-card is-inspector ${allDone ? "is-all-done" : ""}">
      <div class="exec-steps-head is-static">
        <span class="exec-steps-head-left">
          <span class="exec-steps-label">Execution Steps</span>
          <span class="exec-steps-count">${state.doneCount}/${state.totalCount}</span>
        </span>
        <span class="exec-steps-source">${escHtml(state.sourceTool)}</span>
      </div>
      <ul class="exec-steps-list" role="list">
        ${rowsHtml}
      </ul>
      ${footerHtml}
    </div>
  `;
}
