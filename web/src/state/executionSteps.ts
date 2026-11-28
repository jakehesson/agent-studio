import type { NormalizedEvent } from "../types.js";

function cleanStepText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export type ExecutionStepStatus =
  | "done"
  | "in_progress"
  | "pending"
  | "skipped"
  | "failed";

export interface ExecutionStepItem {
  title: string;
  status: ExecutionStepStatus;
  activeForm?: string;
}

export interface ExecutionStepsState {
  steps: ExecutionStepItem[];
  focus?: string;
  focusSinceEpoch?: number;
  updatedAtEpoch: number;
  sourceTool: string;
  agentId: string;
  doneCount: number;
  totalCount: number;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function normalizeStepStatus(raw: unknown): ExecutionStepStatus {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (s === "done" || s === "completed" || s === "complete" || s === "finished") {
    return "done";
  }
  if (s === "in_progress" || s === "active" || s === "running" || s === "working") {
    return "in_progress";
  }
  if (s === "failed" || s === "error") {
    return "failed";
  }
  if (s === "skipped" || s === "cancelled" || s === "canceled") {
    return "skipped";
  }
  return "pending";
}

function extractArgsObject(payload: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!payload) return null;
  const nested =
    asRecord(payload.args) ??
    asRecord(payload.input) ??
    asRecord(payload.arguments) ??
    asRecord(payload.toolSpecificData);
  return nested ?? payload;
}

function parseStepArray(rawList: unknown): ExecutionStepItem[] {
  if (!Array.isArray(rawList)) return [];
  const out: ExecutionStepItem[] = [];
  for (const entry of rawList) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const rawTitle =
      (typeof rec.title === "string" && rec.title) ||
      (typeof rec.content === "string" && rec.content) ||
      (typeof rec.description === "string" && rec.description) ||
      (typeof rec.label === "string" && rec.label) ||
      "";
    const title = cleanStepText(rawTitle);
    if (!title) continue;
    const status = normalizeStepStatus(rec.status);
    const activeForm =
      typeof rec.activeForm === "string" && rec.activeForm.trim()
        ? cleanStepText(rec.activeForm)
        : undefined;
    out.push({ title, status, activeForm });
  }
  return out;
}

/**
 * Extracts the latest unified execution steps checklist and live focus state
 * from a chronological list of NormalizedEvents (supports Antigravity
 * `update_steps`/`update_focus`, Claude Code `TodoWrite`, and VS Code Copilot
 * `manage_todo_list`).
 *
 * Because it derives from the provided event slice, timeline scrubbing works
 * automatically.
 */
export function extractExecutionSteps(
  events: ReadonlyArray<NormalizedEvent>,
  agentId?: string | null
): ExecutionStepsState | null {
  let latestSteps: ExecutionStepItem[] | null = null;
  let latestStepsEpoch = 0;
  let latestSourceTool = "";
  let latestAgentId = "";

  let focusText: string | undefined;
  let focusSinceEpoch: number | undefined;

  for (const ev of events) {
    if (agentId && ev.agentId !== agentId) continue;
    if (ev.kind !== "tool_start" && ev.kind !== "tool_end") continue;
    const lowTool = (ev.toolName ?? "").trim().toLowerCase();
    if (!lowTool) continue;

    const epoch =
      typeof ev.epoch === "number" && Number.isFinite(ev.epoch)
        ? ev.epoch
        : ev.ts
          ? Date.parse(ev.ts) / 1000 || 0
          : 0;
    const args = extractArgsObject(ev.payload);

    if (lowTool === "update_steps") {
      const parsed = parseStepArray(args?.steps ?? ev.payload?.steps);
      if (parsed.length > 0) {
        latestSteps = parsed;
        latestStepsEpoch = epoch;
        latestSourceTool = "update_steps";
        latestAgentId = ev.agentId;
      }
      continue;
    }

    if (lowTool === "todowrite") {
      const parsed = parseStepArray(args?.todos ?? ev.payload?.todos);
      if (parsed.length > 0) {
        latestSteps = parsed;
        latestStepsEpoch = epoch;
        latestSourceTool = "TodoWrite";
        latestAgentId = ev.agentId;
        const active = parsed.find((s) => s.status === "in_progress" && s.activeForm);
        if (active?.activeForm) {
          focusText = active.activeForm;
          focusSinceEpoch = epoch;
        }
      }
      continue;
    }

    if (lowTool === "manage_todo_list") {
      const parsed = parseStepArray(
        args?.todoList ?? args?.todos ?? ev.payload?.todoList ?? ev.payload?.todos
      );
      if (parsed.length > 0) {
        latestSteps = parsed;
        latestStepsEpoch = epoch;
        latestSourceTool = "manage_todo_list";
        latestAgentId = ev.agentId;
      }
      continue;
    }

    if (lowTool === "update_focus") {
      const rawFocus =
        (typeof args?.focus === "string" && args.focus) ||
        (typeof ev.payload?.focus === "string" && ev.payload.focus) ||
        "";
      const cleaned = cleanStepText(rawFocus);
      if (cleaned) {
        focusText = cleaned;
        focusSinceEpoch = epoch;
      }
      continue;
    }
  }

  if (!latestSteps || latestSteps.length === 0) return null;

  const doneCount = latestSteps.filter((s) => s.status === "done").length;

  return {
    steps: latestSteps,
    focus: focusText,
    focusSinceEpoch,
    updatedAtEpoch: latestStepsEpoch,
    sourceTool: latestSourceTool,
    agentId: latestAgentId,
    doneCount,
    totalCount: latestSteps.length,
  };
}

export function formatStepElapsed(sinceEpoch?: number, nowEpochMs?: number): string {
  if (!sinceEpoch || !Number.isFinite(sinceEpoch)) return "";
  const nowSec = (nowEpochMs ?? Date.now()) / 1000;
  const elapsedSec = Math.max(0, Math.floor(nowSec - sinceEpoch));
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}
