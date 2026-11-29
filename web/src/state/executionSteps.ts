import type { AgentNodeSnapshot, NormalizedEvent } from "../types.js";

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
  id?: string;
  title: string;
  status: ExecutionStepStatus;
  activeForm?: string;
  firstActiveEventId?: string;
  completedEventId?: string;
  startedEpoch?: number;
  completedEpoch?: number;
}

export interface ExecutionStepsState {
  steps: ExecutionStepItem[];
  focus?: string;
  focusSinceEpoch?: number;
  updatedAtEpoch: number;
  sourceTool: string;
  agentId: string;
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  totalCount: number;
  sessionEnded?: boolean;
  isStaleEnded?: boolean;
  latestEventId?: string;
}

export type ChecklistMilestoneDiffType =
  | "init"
  | "progress"
  | "failed"
  | "revised"
  | "completed";

export interface ChecklistMilestone {
  eventId: string;
  agentId: string;
  ts: string;
  epoch: number;
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  totalCount: number;
  diffSummary: string;
  diffType: ChecklistMilestoneDiffType;
  steps: ExecutionStepItem[];
  sourceTool: string;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function parseEpoch(ev: NormalizedEvent): number {
  if (typeof ev.epoch === "number" && Number.isFinite(ev.epoch) && ev.epoch > 0) {
    return ev.epoch > 1e12 ? ev.epoch / 1000 : ev.epoch;
  }
  if (ev.ts) {
    const parsed = Date.parse(ev.ts);
    if (Number.isFinite(parsed) && parsed > 0) return parsed / 1000;
  }
  return 0;
}

export function normalizeStepStatus(raw: unknown): ExecutionStepStatus {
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
  if (s === "skipped" || s === "cancelled" || s === "canceled" || s === "deleted") {
    return "skipped";
  }
  return "pending";
}

function extractArgsObject(
  payload: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (!payload) return null;
  const nested =
    asRecord(payload.args) ??
    asRecord(payload.input) ??
    asRecord(payload.arguments) ??
    asRecord(payload.toolSpecificData);
  return nested ?? payload;
}

function parseMaybeJsonArray(rawList: unknown): unknown[] | null {
  if (Array.isArray(rawList)) return rawList;
  if (typeof rawList === "string") {
    const trimmed = rawList.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function parseStepArray(rawList: unknown): ExecutionStepItem[] {
  const arr = parseMaybeJsonArray(rawList);
  if (!arr) return [];
  const out: ExecutionStepItem[] = [];
  for (const entry of arr) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const rawTitle =
      (typeof rec.title === "string" && rec.title) ||
      (typeof rec.content === "string" && rec.content) ||
      (typeof rec.description === "string" && rec.description) ||
      (typeof rec.subject === "string" && rec.subject) ||
      (typeof rec.label === "string" && rec.label) ||
      "";
    const title = cleanStepText(rawTitle);
    if (!title) continue;
    const status = normalizeStepStatus(rec.status);
    const activeForm =
      typeof rec.activeForm === "string" && rec.activeForm.trim()
        ? cleanStepText(rec.activeForm)
        : undefined;
    const id =
      rec.id !== undefined && rec.id !== null && String(rec.id).trim()
        ? String(rec.id).trim()
        : undefined;
    out.push({ id, title, status, activeForm });
  }
  return out;
}

function stepLookupKey(step: Pick<ExecutionStepItem, "id" | "title">): string {
  if (step.id) return `id:${step.id}`;
  return `title:${cleanStepText(step.title).toLowerCase()}`;
}

function stepsSignature(steps: ReadonlyArray<ExecutionStepItem>): string {
  return steps
    .map((s) => `${s.id ?? ""}|${cleanStepText(s.title).toLowerCase()}|${s.status}`)
    .join(";;");
}

function isTerminalStatus(status: ExecutionStepStatus): boolean {
  return status === "done" || status === "failed" || status === "skipped";
}

function mergeStepPointers(
  prevSteps: ReadonlyArray<ExecutionStepItem>,
  nextSteps: ReadonlyArray<ExecutionStepItem>,
  evId: string,
  epoch: number
): ExecutionStepItem[] {
  const prevByKey = new Map<string, ExecutionStepItem>();
  const prevByTitle = new Map<string, ExecutionStepItem>();
  for (const ps of prevSteps) {
    prevByKey.set(stepLookupKey(ps), ps);
    prevByTitle.set(cleanStepText(ps.title).toLowerCase(), ps);
  }

  return nextSteps.map((ns) => {
    const prev =
      prevByKey.get(stepLookupKey(ns)) ??
      prevByTitle.get(cleanStepText(ns.title).toLowerCase());
    let firstActiveEventId = prev?.firstActiveEventId;
    let completedEventId = prev?.completedEventId;
    let startedEpoch = prev?.startedEpoch;
    let completedEpoch = prev?.completedEpoch;

    if (ns.status === "in_progress") {
      if (!firstActiveEventId) {
        firstActiveEventId = evId;
      }
      if (!startedEpoch && epoch > 0) {
        startedEpoch = epoch;
      }
    } else if (isTerminalStatus(ns.status)) {
      if (!firstActiveEventId) {
        firstActiveEventId = evId;
      }
      if (!startedEpoch && epoch > 0) {
        startedEpoch = epoch;
      }
      if (!prev || !isTerminalStatus(prev.status) || !completedEventId) {
        completedEventId = evId;
      }
      if ((!prev || !isTerminalStatus(prev.status) || !completedEpoch) && epoch > 0) {
        completedEpoch = epoch;
      }
    }

    return {
      ...ns,
      firstActiveEventId,
      completedEventId,
      startedEpoch,
      completedEpoch,
    };
  });
}

function truncMilestoneTitle(text: string, max = 44): string {
  const s = cleanStepText(text);
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function computeMilestoneDiff(
  prevSteps: ReadonlyArray<ExecutionStepItem> | null,
  nextSteps: ReadonlyArray<ExecutionStepItem>
): { diffSummary: string; diffType: ChecklistMilestoneDiffType } {
  const doneCount = nextSteps.filter((s) => s.status === "done").length;
  const failedCount = nextSteps.filter((s) => s.status === "failed").length;
  const totalCount = nextSteps.length;
  const activeStep = nextSteps.find((s) => s.status === "in_progress");

  if (!prevSteps || prevSteps.length === 0) {
    if (failedCount > 0) {
      return {
        diffSummary: `Plan initialized · ✕ ${failedCount} failed`,
        diffType: "failed",
      };
    }
    if (totalCount > 0 && doneCount === totalCount) {
      return {
        diffSummary: `Plan completed · ✓ ${doneCount}/${totalCount} done`,
        diffType: "completed",
      };
    }
    if (activeStep) {
      return {
        diffSummary: `Plan initialized · ▸ ${truncMilestoneTitle(activeStep.title)}`,
        diffType: "init",
      };
    }
    return {
      diffSummary: `Plan initialized (${totalCount} ${totalCount === 1 ? "step" : "steps"})`,
      diffType: "init",
    };
  }

  const prevByTitle = new Map<string, ExecutionStepItem>();
  for (const ps of prevSteps) {
    prevByTitle.set(cleanStepText(ps.title).toLowerCase(), ps);
  }
  const nextByTitle = new Map<string, ExecutionStepItem>();
  for (const ns of nextSteps) {
    nextByTitle.set(cleanStepText(ns.title).toLowerCase(), ns);
  }

  let overlap = 0;
  for (const t of nextByTitle.keys()) {
    if (prevByTitle.has(t)) overlap += 1;
  }
  const maxSetSize = Math.max(prevByTitle.size, nextByTitle.size);
  const overlapRatio = maxSetSize > 0 ? overlap / maxSetSize : 1;

  if (overlapRatio < 0.5) {
    const suffix = activeStep ? ` · ▸ ${truncMilestoneTitle(activeStep.title, 34)}` : "";
    return {
      diffSummary: `Plan revised (${totalCount} ${totalCount === 1 ? "step" : "steps"})${suffix}`,
      diffType: failedCount > 0 ? "failed" : "revised",
    };
  }

  let newlyDone = 0;
  let newlyFailed = 0;
  let newlySkipped = 0;
  let addedCount = 0;
  let newlyStarted: ExecutionStepItem | undefined;

  for (const ns of nextSteps) {
    const key = cleanStepText(ns.title).toLowerCase();
    const prev = prevByTitle.get(key);
    if (!prev) {
      addedCount += 1;
      if (ns.status === "done") newlyDone += 1;
      else if (ns.status === "failed") newlyFailed += 1;
      else if (ns.status === "skipped") newlySkipped += 1;
      else if (ns.status === "in_progress" && !newlyStarted) newlyStarted = ns;
      continue;
    }
    if (ns.status !== prev.status) {
      if (ns.status === "done") newlyDone += 1;
      else if (ns.status === "failed") newlyFailed += 1;
      else if (ns.status === "skipped") newlySkipped += 1;
      else if (ns.status === "in_progress" && !newlyStarted) newlyStarted = ns;
    }
  }

  const parts: string[] = [];
  if (newlyDone > 0) parts.push(`✓ +${newlyDone} done`);
  if (newlyFailed > 0) parts.push(`✕ +${newlyFailed} failed`);
  if (newlySkipped > 0) parts.push(`⊘ +${newlySkipped} skipped`);
  if (newlyStarted) parts.push(`▸ ${truncMilestoneTitle(newlyStarted.title, 38)}`);
  if (parts.length === 0 && addedCount > 0) {
    parts.push(`+${addedCount} added`);
  }

  if (totalCount > 0 && doneCount === totalCount && failedCount === 0) {
    const prefix = newlyDone > 0 ? `✓ +${newlyDone} done · ` : "";
    return {
      diffSummary: `${prefix}All ${totalCount} steps complete`,
      diffType: "completed",
    };
  }

  if (parts.length === 0) {
    if (activeStep) {
      parts.push(`▸ ${truncMilestoneTitle(activeStep.title, 40)}`);
    } else {
      parts.push(`Plan updated (${doneCount}/${totalCount})`);
    }
  }

  return {
    diffSummary: parts.join(", "),
    diffType: newlyFailed > 0 || failedCount > 0 ? "failed" : "progress",
  };
}

interface AgentAccumulator {
  agentId: string;
  steps: ExecutionStepItem[];
  taskOrder: string[];
  tasksById: Map<string, ExecutionStepItem>;
  taskAliases: Map<string, string>;
  toolCallToTaskKey: Map<string, string>;
  nextTaskSeq: number;
  focus?: string;
  focusSinceEpoch?: number;
  updatedAtEpoch: number;
  sourceTool: string;
  latestEventId?: string;
  lastToolCallSignature: Map<string, string>;
  lastEmittedSignature: string;
}

function getOrCreateAcc(
  map: Map<string, AgentAccumulator>,
  agentId: string
): AgentAccumulator {
  let acc = map.get(agentId);
  if (!acc) {
    acc = {
      agentId,
      steps: [],
      taskOrder: [],
      tasksById: new Map(),
      taskAliases: new Map(),
      toolCallToTaskKey: new Map(),
      nextTaskSeq: 1,
      updatedAtEpoch: 0,
      sourceTool: "",
      lastToolCallSignature: new Map(),
      lastEmittedSignature: "",
    };
    map.set(agentId, acc);
  }
  return acc;
}

function extractExplicitTaskId(
  args: Record<string, unknown> | null,
  ev: NormalizedEvent
): string {
  const payload = ev.payload;
  const taskRec = asRecord(payload?.task) ?? asRecord(args?.task);
  const candidates = [
    args?.taskId,
    args?.id,
    payload?.taskId,
    payload?.id,
    taskRec?.id,
  ];
  for (const c of candidates) {
    if (c !== undefined && c !== null && String(c).trim()) {
      return String(c).trim();
    }
  }
  const textHints = [
    typeof payload?.preview === "string" ? payload.preview : "",
    typeof payload?.output === "string" ? payload.output : "",
    typeof payload?.result === "string" ? payload.result : "",
    ev.summary ?? "",
  ];
  for (const hint of textHints) {
    const m = /Task\s+#?([A-Za-z0-9_-]+)\s+(?:created|updated)/i.exec(hint);
    if (m?.[1]) return m[1];
  }
  return "";
}

function snapshotTasksToSteps(acc: AgentAccumulator): ExecutionStepItem[] {
  const out: ExecutionStepItem[] = [];
  for (const key of acc.taskOrder) {
    const item = acc.tasksById.get(key);
    if (item) out.push({ ...item });
  }
  return out;
}

interface ProcessedChecklistStream {
  byAgent: Map<string, AgentAccumulator>;
  milestones: ChecklistMilestone[];
}

function processChecklistEvents(
  events: ReadonlyArray<NormalizedEvent>
): ProcessedChecklistStream {
  const byAgent = new Map<string, AgentAccumulator>();
  const milestones: ChecklistMilestone[] = [];

  for (const ev of events) {
    if (ev.kind !== "tool_start" && ev.kind !== "tool_end") continue;
    const lowTool = (ev.toolName ?? "").trim().toLowerCase();
    if (!lowTool) continue;

    const agentId = ev.agentId || "root";
    const epoch = parseEpoch(ev);
    const args = extractArgsObject(ev.payload);

    if (lowTool === "update_focus") {
      const rawFocus =
        (typeof args?.focus === "string" && args.focus) ||
        (typeof ev.payload?.focus === "string" && ev.payload.focus) ||
        "";
      const cleaned = cleanStepText(rawFocus);
      if (cleaned) {
        const acc = getOrCreateAcc(byAgent, agentId);
        acc.focus = cleaned;
        acc.focusSinceEpoch = epoch || acc.focusSinceEpoch;
      }
      continue;
    }

    let parsedSteps: ExecutionStepItem[] | null = null;
    let sourceTool = "";
    let focusFromStep: string | undefined;

    if (lowTool === "update_steps") {
      const parsed = parseStepArray(args?.steps ?? ev.payload?.steps);
      if (parsed.length > 0) {
        parsedSteps = parsed;
        sourceTool = "update_steps";
      }
    } else if (lowTool === "todowrite") {
      const parsed = parseStepArray(args?.todos ?? ev.payload?.todos);
      if (parsed.length > 0) {
        parsedSteps = parsed;
        sourceTool = "TodoWrite";
        const active = parsed.find((s) => s.status === "in_progress" && s.activeForm);
        if (active?.activeForm) {
          focusFromStep = active.activeForm;
        }
      }
    } else if (lowTool === "manage_todo_list") {
      const parsed = parseStepArray(
        args?.todoList ?? args?.todos ?? ev.payload?.todoList ?? ev.payload?.todos
      );
      if (parsed.length > 0) {
        parsedSteps = parsed;
        sourceTool = "manage_todo_list";
      }
    } else if (lowTool === "taskcreate") {
      const acc = getOrCreateAcc(byAgent, agentId);
      const rawTitle =
        (typeof args?.subject === "string" && args.subject) ||
        (typeof args?.title === "string" && args.title) ||
        (typeof args?.description === "string" && args.description) ||
        "";
      const title = cleanStepText(rawTitle);
      const explicitId = extractExplicitTaskId(args, ev);
      const existingKey = ev.toolCallId
        ? acc.toolCallToTaskKey.get(ev.toolCallId)
        : undefined;

      if (existingKey) {
        const existing = acc.tasksById.get(existingKey);
        if (existing) {
          if (explicitId) {
            acc.taskAliases.set(explicitId, existingKey);
            if (!existing.id) existing.id = explicitId;
          }
          if (title && !existing.title) existing.title = title;
        }
        continue;
      }

      if (title) {
        const seqId = explicitId || String(acc.nextTaskSeq++);
        const taskKey = seqId;
        if (ev.toolCallId) {
          acc.toolCallToTaskKey.set(ev.toolCallId, taskKey);
        }
        acc.taskAliases.set(seqId, taskKey);
        const status = normalizeStepStatus(args?.status ?? "pending");
        const activeForm =
          typeof args?.activeForm === "string" && args.activeForm.trim()
            ? cleanStepText(args.activeForm)
            : undefined;
        acc.taskOrder.push(taskKey);
        acc.tasksById.set(taskKey, {
          id: seqId,
          title,
          status,
          activeForm,
        });
        parsedSteps = snapshotTasksToSteps(acc);
        sourceTool = "TaskCreate";
        if (status === "in_progress" && activeForm) {
          focusFromStep = activeForm;
        }
      }
    } else if (lowTool === "taskupdate") {
      const acc = getOrCreateAcc(byAgent, agentId);
      const rawId = extractExplicitTaskId(args, ev);
      const targetKey = rawId
        ? acc.taskAliases.get(rawId) ?? (acc.tasksById.has(rawId) ? rawId : "")
        : "";
      const existing = targetKey ? acc.tasksById.get(targetKey) : undefined;
      const nextStatus =
        args?.status !== undefined ? normalizeStepStatus(args.status) : undefined;
      const nextSubject =
        typeof args?.subject === "string" && args.subject.trim()
          ? cleanStepText(args.subject)
          : undefined;
      const nextActiveForm =
        typeof args?.activeForm === "string" && args.activeForm.trim()
          ? cleanStepText(args.activeForm)
          : undefined;

      if (existing) {
        if (nextStatus) existing.status = nextStatus;
        if (nextSubject) existing.title = nextSubject;
        if (nextActiveForm) existing.activeForm = nextActiveForm;
        parsedSteps = snapshotTasksToSteps(acc);
        sourceTool = "TaskUpdate";
        if (existing.status === "in_progress" && existing.activeForm) {
          focusFromStep = existing.activeForm;
        }
      } else if (nextSubject) {
        const seqId = rawId || String(acc.nextTaskSeq++);
        acc.taskAliases.set(seqId, seqId);
        acc.taskOrder.push(seqId);
        acc.tasksById.set(seqId, {
          id: seqId,
          title: nextSubject,
          status: nextStatus ?? "pending",
          activeForm: nextActiveForm,
        });
        parsedSteps = snapshotTasksToSteps(acc);
        sourceTool = "TaskUpdate";
      }
    }

    if (!parsedSteps || parsedSteps.length === 0) continue;

    const acc = getOrCreateAcc(byAgent, agentId);
    const sig = stepsSignature(parsedSteps);
    if (ev.toolCallId && acc.lastToolCallSignature.get(ev.toolCallId) === sig) {
      continue;
    }
    if (ev.toolCallId) {
      acc.lastToolCallSignature.set(ev.toolCallId, sig);
    }

    const prevSteps = acc.steps.length > 0 ? acc.steps : null;
    const mergedSteps = mergeStepPointers(acc.steps, parsedSteps, ev.id, epoch);

    acc.steps = mergedSteps;
    acc.updatedAtEpoch = epoch || acc.updatedAtEpoch;
    acc.sourceTool = sourceTool;
    acc.latestEventId = ev.id;
    if (focusFromStep) {
      acc.focus = focusFromStep;
      acc.focusSinceEpoch = epoch || acc.focusSinceEpoch;
    }

    if (sig !== acc.lastEmittedSignature) {
      acc.lastEmittedSignature = sig;
      const doneCount = mergedSteps.filter((s) => s.status === "done").length;
      const failedCount = mergedSteps.filter((s) => s.status === "failed").length;
      const skippedCount = mergedSteps.filter((s) => s.status === "skipped").length;
      const { diffSummary, diffType } = computeMilestoneDiff(prevSteps, mergedSteps);
      milestones.push({
        eventId: ev.id,
        agentId,
        ts: ev.ts,
        epoch,
        doneCount,
        failedCount,
        skippedCount,
        totalCount: mergedSteps.length,
        diffSummary,
        diffType,
        steps: mergedSteps.map((s) => ({ ...s })),
        sourceTool,
      });
    }
  }

  return { byAgent, milestones };
}

/**
 * Extracts per-agent unified execution step checklists from chronological NormalizedEvents.
 * Supports Antigravity `update_steps` / `update_focus`, Claude Code `TodoWrite`,
 * `TaskCreate` / `TaskUpdate`, and VS Code Copilot `manage_todo_list`.
 */
export function extractExecutionStepsByAgent(
  events: ReadonlyArray<NormalizedEvent>,
  agents?: ReadonlyArray<AgentNodeSnapshot>
): Map<string, ExecutionStepsState> {
  const { byAgent } = processChecklistEvents(events);
  const agentStatusMap = new Map<string, AgentNodeSnapshot["status"]>();
  if (agents) {
    for (const a of agents) {
      agentStatusMap.set(a.id, a.status);
    }
  }

  const out = new Map<string, ExecutionStepsState>();
  for (const [agentId, acc] of byAgent.entries()) {
    if (acc.steps.length === 0) continue;
    const doneCount = acc.steps.filter((s) => s.status === "done").length;
    const failedCount = acc.steps.filter((s) => s.status === "failed").length;
    const skippedCount = acc.steps.filter((s) => s.status === "skipped").length;
    const agentStatus = agentStatusMap.get(agentId);
    const sessionEnded = agentStatus === "DONE" || agentStatus === "IDLE";
    const hasUnfinished = acc.steps.some(
      (s) => s.status === "in_progress" || s.status === "pending"
    );

    out.set(agentId, {
      steps: acc.steps,
      focus: acc.focus,
      focusSinceEpoch: acc.focusSinceEpoch,
      updatedAtEpoch: acc.updatedAtEpoch,
      sourceTool: acc.sourceTool,
      agentId,
      doneCount,
      failedCount,
      skippedCount,
      totalCount: acc.steps.length,
      sessionEnded,
      isStaleEnded: Boolean(sessionEnded && hasUnfinished),
      latestEventId: acc.latestEventId,
    });
  }

  return out;
}

/**
 * Extracts chronological checklist diff milestones across all agents for inline
 * Messages timeline rendering and jump-to-event pointers.
 */
export function extractChecklistMilestones(
  events: ReadonlyArray<NormalizedEvent>
): ChecklistMilestone[] {
  return processChecklistEvents(events).milestones;
}

/**
 * Backwards-compatible single-state extractor (returns the specific agent's state
 * when `agentId` is provided, or the most recently updated checklist across agents).
 */
export function extractExecutionSteps(
  events: ReadonlyArray<NormalizedEvent>,
  agentId?: string | null,
  agents?: ReadonlyArray<AgentNodeSnapshot>
): ExecutionStepsState | null {
  const byAgent = extractExecutionStepsByAgent(events, agents);
  if (agentId) {
    return byAgent.get(agentId) ?? null;
  }
  let latest: ExecutionStepsState | null = null;
  for (const state of byAgent.values()) {
    if (!latest || state.updatedAtEpoch >= latest.updatedAtEpoch) {
      latest = state;
    }
  }
  return latest;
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
