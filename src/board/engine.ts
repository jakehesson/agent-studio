import fs from "node:fs/promises";
import path from "node:path";
import { assertContainedPath } from "../compiler/shared.js";
import { poolPack } from "../context-pool/engine.js";
import {
  BOARD_STATES,
  BUG_RESOLUTIONS,
  BUG_SEVERITIES,
  FeatureColorSchema,
  FeatureStatusSchema,
  HandoffRecommendedTierSchema,
  MAX_FEATURE_SESSIONS,
  SplitProposalSchema,
  deriveFeatureTitle,
  isReservedFeatureSlug,
  normalizeFeatureSlug,
  pickDeterministicFeatureColor,
  type Board,
  type BoardFeature,
  type BoardItem,
  type BoardItemType,
  type BoardState,
  type BugResolution,
  type BugSeverity,
  type ContextHandoff,
  type FeatureColor,
  type FeatureSessionRef,
  type FeatureStatus,
  type HandoffRecommendedTier,
  type SplitProposal,
  type TestrunRecord,
} from "../schema/board.js";
import type { IdeSource } from "../schema/telemetry.js";
import type { ResolvedProject } from "./registry.js";
import { readBoard, withBoardLock, type BoardLockOptions } from "./store.js";
import {
  computeBoardCriticalPath,
  type BoardCriticalPathReport,
  type BoardEarnedValue,
  type CriticalPathNode,
  type CriticalPathOptions,
} from "./critical-path.js";

export {
  computeBoardCriticalPath,
  type BoardCriticalPathReport,
  type BoardEarnedValue,
  type CriticalPathNode,
  type CriticalPathOptions,
};

export const ALLOWED_TRANSITIONS: Record<BoardState, readonly BoardState[]> = {
  backlog: ["ready", "blocked"],
  ready: ["design", "dev", "test", "blocked", "backlog"],
  design: ["dev", "test", "blocked", "ready"],
  dev: ["test", "blocked", "design", "ready"],
  test: ["done", "dev", "blocked"],
  done: ["dev"],
  blocked: ["backlog", "ready", "design", "dev", "test"],
};

const MAX_NOTES = 50;

export class QaGateError extends Error {
  readonly code = "QA_GATE_REJECTED";
  readonly itemId: string;
  readonly requiredSuite: string;
  readonly requiredCheckpoints: string[];

  constructor(
    message: string,
    itemId: string,
    requiredSuite: string,
    requiredCheckpoints: string[],
  ) {
    super(message);
    this.name = "QaGateError";
    this.itemId = itemId;
    this.requiredSuite = requiredSuite;
    this.requiredCheckpoints = requiredCheckpoints;
  }
}

export interface BoardEngineContext {
  project: ResolvedProject;
  lockOptions?: BoardLockOptions;
}

export interface EngineResult<T = unknown> {
  text: string;
  data: T;
  warnings?: string[];
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function findItem(board: Board, itemId: string): BoardItem {
  const needle = itemId.trim().toLowerCase();
  const item = board.items.find((it) => it.id.toLowerCase() === needle);
  if (!item) {
    throw new Error(`No item "${itemId}" on board "${board.project ?? "unknown"}"`);
  }
  return item;
}

function depsDone(board: Board, item: BoardItem): boolean {
  const doneIds = new Set(
    board.items.filter((i) => i.state === "done").map((i) => i.id.toLowerCase()),
  );
  return (item.deps ?? []).every((dep) => doneIds.has(dep.toLowerCase()));
}

function unfinishedDeps(board: Board, item: BoardItem): string[] {
  const doneIds = new Set(
    board.items.filter((i) => i.state === "done").map((i) => i.id.toLowerCase()),
  );
  return (item.deps ?? []).filter((dep) => !doneIds.has(dep.toLowerCase()));
}

function formatItemLine(board: Board, item: BoardItem): string {
  const sev = item.severity ? ` ${item.severity}` : "";
  const missing = unfinishedDeps(board, item);
  const depText = missing.length > 0 ? ` (deps:${missing.join(",")})` : "";
  const handoffTag =
    item.handoff?.status === "pending_handoff"
      ? " [HANDOFF_PENDING]"
      : item.handoff?.status === "pending_split"
        ? " [SPLIT_PENDING]"
        : "";
  return `${item.id} [${item.state}] ${item.type}/${item.role}${sev}: ${item.title}${depText}${handoffTag}`;
}

function appendNote(item: BoardItem, actor: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (!item.notes) {
    item.notes = [];
  }
  item.notes.push(`${nowIso()} ${actor}: ${trimmed}`);
  if (item.notes.length > MAX_NOTES) {
    item.notes = item.notes.slice(-MAX_NOTES);
  }
}

function parseTimestampMs(ts: string | undefined | null): number | null {
  if (!ts) return null;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? null : parsed;
}

function extractNoteTimestampMs(note: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)/.exec(
    note,
  );
  return match?.[1] ? parseTimestampMs(match[1]) : null;
}

function getItemFreshnessMs(item: BoardItem): number | null {
  if (item.reopened_at) {
    const ms = parseTimestampMs(item.reopened_at);
    if (ms !== null) return ms;
  }
  const notes = item.notes ?? [];
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i];
    if (n && n.includes("REOPENED")) {
      const ms = extractNoteTimestampMs(n);
      if (ms !== null) return ms;
    }
  }
  if (item.created_at) {
    const ms = parseTimestampMs(item.created_at);
    if (ms !== null) return ms;
  }
  const firstNote = notes[0];
  if (firstNote) {
    return extractNoteTimestampMs(firstNote);
  }
  return null;
}

function resolveRequiredSuiteAndCheckpoints(
  board: Board,
  item: BoardItem,
): { suiteName: string; checkpoints: string[] } {
  if (item.required_checkpoints && item.required_checkpoints.length > 0) {
    return {
      suiteName: item.suite ?? "custom",
      checkpoints: item.required_checkpoints,
    };
  }
  const suites = board.suites ?? {};
  const suiteName =
    item.suite ??
    (suites["smoke"] ? "smoke" : undefined) ??
    (suites[board.milestone.final_suite] ? board.milestone.final_suite : undefined) ??
    Object.keys(suites)[0] ??
    "smoke";
  const checkpoints = suites[suiteName] ?? [];
  return { suiteName, checkpoints };
}

function findCoveringPassingTestrun(
  board: Board,
  item: BoardItem,
): {
  testrun: TestrunRecord | null;
  suiteName: string;
  checkpoints: string[];
} {
  const { suiteName, checkpoints } = resolveRequiredSuiteAndCheckpoints(board, item);
  const freshnessMs = getItemFreshnessMs(item);
  const itemLower = item.id.toLowerCase();

  const candidates = [...(board.testruns ?? [])].reverse();
  for (const tr of candidates) {
    if (tr.status !== "passed" || !tr.closed) {
      continue;
    }

    const results = tr.results ?? {};
    const allCheckpointsPassed = checkpoints.every((cp) => {
      const val = results[cp];
      return typeof val === "string" && val.toLowerCase().startsWith("pass");
    });
    if (!allCheckpointsPassed) {
      continue;
    }

    if (tr.items && tr.items.length > 0) {
      const explicitlyCovers = tr.items.some(
        (id) => id.toLowerCase() === itemLower,
      );
      if (!explicitlyCovers) {
        continue;
      }
      return { testrun: tr, suiteName, checkpoints };
    }

    // General suite run (no explicit items array): verify freshness so stale historical runs
    // from before item creation or reopen cannot bypass the QA Gate.
    const closedMs = parseTimestampMs(tr.closed);
    if (freshnessMs !== null && closedMs !== null && closedMs < freshnessMs) {
      continue;
    }

    return { testrun: tr, suiteName, checkpoints };
  }

  return { testrun: null, suiteName, checkpoints };
}

export async function boardStatus(
  ctx: BoardEngineContext,
  opts?: { sprint?: string; showDone?: boolean },
): Promise<
  EngineResult<{
    project: string;
    milestone: Board["milestone"];
    sprint: string | null;
    counts: Record<string, number>;
    openBugs: BoardItem[];
    items: BoardItem[];
    latestBuild: string | null;
  }>
> {
  const board = await readBoard(ctx.project.boardPath);
  const sp = opts?.sprint ?? board.active_sprint ?? null;
  const sprintInfo = sp ? board.sprints[sp] : undefined;
  const sprintItems = sp
    ? board.items.filter((i) => i.sprint === sp)
    : [...board.items];

  const counts: Record<string, number> = {};
  for (const item of sprintItems) {
    counts[item.state] = (counts[item.state] ?? 0) + 1;
  }

  const openBugs = board.items.filter(
    (i) => i.type === "bug" && i.state !== "done",
  );
  const latestBuild =
    board.builds.length > 0
      ? (board.builds[board.builds.length - 1]?.id ?? null)
      : null;

  const visibleItems = sprintItems.filter(
    (i) => Boolean(opts?.showDone) || i.state !== "done",
  );
  const extraBugs = openBugs.filter((b) => b.sprint !== sp);

  const countParts = BOARD_STATES.filter((st) => (counts[st] ?? 0) > 0).map(
    (st) => `${st}=${counts[st]}`,
  );
  const severities = [...new Set(openBugs.map((b) => b.severity ?? "?"))].sort();

  const lines: string[] = [
    `${board.milestone.id} ${board.milestone.name} | sprint ${sp ?? "none"} (${sprintInfo?.status ?? "unknown"}): ${sprintInfo?.goal ?? ""}`,
    `counts: ${countParts.join(", ") || "none"}`,
    `open bugs: ${openBugs.length} (${severities.join(", ") || "-"})`,
    `latest build: ${latestBuild ?? "none"}`,
    ...visibleItems.slice(0, 30).map((i) => formatItemLine(board, i)),
    ...extraBugs.slice(0, 10).map((i) => formatItemLine(board, i)),
  ];

  return {
    text: lines.join("\n"),
    data: {
      project: board.project ?? ctx.project.id,
      milestone: board.milestone,
      sprint: sp,
      counts,
      openBugs,
      items: visibleItems,
      latestBuild,
    },
  };
}

export async function boardNext(
  ctx: BoardEngineContext,
  opts?: { role?: string; limit?: number },
): Promise<EngineResult<BoardItem[]>> {
  const board = await readBoard(ctx.project.boardPath);
  const sp = board.active_sprint ?? null;
  const limit = opts?.limit ?? 5;
  const roleFilter = opts?.role?.trim().toLowerCase();

  const ready = board.items.filter((item) => {
    if (item.state !== "ready") return false;
    if (!depsDone(board, item)) return false;
    if (sp && item.sprint !== sp && item.type !== "bug") return false;
    if (roleFilter && item.role.toLowerCase() !== roleFilter) return false;
    return true;
  });

  ready.sort((a, b) => {
    const aBug = a.type === "bug" ? 0 : 1;
    const bBug = b.type === "bug" ? 0 : 1;
    if (aBug !== bBug) return aBug - bBug;
    const aSev = a.severity ?? "S9";
    const bSev = b.severity ?? "S9";
    return aSev.localeCompare(bSev);
  });

  const sliced = ready.slice(0, limit);
  const text =
    sliced.length === 0
      ? `no ready items${opts?.role ? ` for role ${opts.role}` : ""}`
      : sliced.map((i) => formatItemLine(board, i)).join("\n");

  return { text, data: sliced };
}

export async function boardShow(
  ctx: BoardEngineContext,
  opts: { itemId: string },
): Promise<EngineResult<BoardItem>> {
  const board = await readBoard(ctx.project.boardPath);
  const item = findItem(board, opts.itemId);
  const out: string[] = [formatItemLine(board, item)];

  const scalarKeys = [
    "feature",
    "parent_id",
    "points",
    "deps",
    "split_from",
    "found_in",
    "fixed_in",
    "verified_build",
    "resolution",
    "owner",
    "suite",
  ] as const;
  for (const key of scalarKeys) {
    const val = item[key];
    if (val !== undefined && val !== null && (!Array.isArray(val) || val.length > 0)) {
      out.push(`${key}: ${Array.isArray(val) ? val.join(", ") : String(val)}`);
    }
  }
  if (item.handoff) {
    const h = item.handoff;
    out.push("handoff:");
    out.push(`  status: ${h.status}`);
    out.push(`  kind: ${h.kind}`);
    out.push(`  actor: ${h.actor} (${h.created_at})`);
    if (h.target_role) {
      out.push(`  target_role: ${h.target_role}`);
    }
    if (h.recommended_tier) {
      out.push(
        `  recommended_tier: ${h.recommended_tier}${h.reroute_reason ? ` (${h.reroute_reason})` : ""}`,
      );
    } else if (h.reroute_reason) {
      out.push(`  reroute_reason: ${h.reroute_reason}`);
    }
    if (h.compact_focus) {
      out.push(`  compact_focus: ${h.compact_focus}`);
    }
    if (h.objective) {
      out.push(`  objective: ${h.objective}`);
    }
    if (h.context_percent !== undefined) {
      const tokPart =
        h.context_tokens !== undefined && h.context_window !== undefined
          ? ` (${h.context_tokens}/${h.context_window})`
          : "";
      out.push(`  context: ${h.context_percent}%${tokPart}`);
    }
    out.push(`  summary: ${h.summary}`);
    if (h.evidence && h.evidence.length > 0) {
      out.push("  evidence:");
      for (const ev of h.evidence) {
        out.push(`    - ${ev}`);
      }
    }
    if (h.decisions && h.decisions.length > 0) {
      out.push("  decisions:");
      for (const dec of h.decisions) {
        out.push(`    - ${dec}`);
      }
    }
    if (h.assumptions && h.assumptions.length > 0) {
      out.push("  assumptions:");
      for (const asmp of h.assumptions) {
        out.push(`    - ${asmp}`);
      }
    }
    if (h.unresolved_issues && h.unresolved_issues.length > 0) {
      out.push("  unresolved_issues:");
      for (const issue of h.unresolved_issues) {
        out.push(`    - ${issue}`);
      }
    }
    if (h.modified_files && h.modified_files.length > 0) {
      out.push(`  modified_files: ${h.modified_files.join(", ")}`);
    }
    if (h.verified_checks && h.verified_checks.length > 0) {
      out.push(`  verified_checks: ${h.verified_checks.join(", ")}`);
    }
    if (h.remaining_work && h.remaining_work.length > 0) {
      out.push("  remaining_work:");
      for (const rw of h.remaining_work) {
        out.push(`    - ${rw}`);
      }
    }
    out.push(`  continuation_brief: ${h.continuation_brief}`);
    if (h.split_proposals && h.split_proposals.length > 0) {
      out.push("  split_proposals:");
      for (const sp of h.split_proposals) {
        out.push(
          `    - [${sp.role}] ${sp.title}${sp.ac.length > 0 ? ` (ac: ${sp.ac.join("; ")})` : ""}`,
        );
      }
    }
  }
  if (item.ac && item.ac.length > 0) {
    out.push("AC:");
    for (const ac of item.ac) {
      out.push(`  - ${ac}`);
    }
  }
  if (item.evidence && item.evidence.length > 0) {
    out.push(`evidence: ${item.evidence.slice(-6).join("; ")}`);
  }
  if (item.notes && item.notes.length > 0) {
    out.push("notes:");
    for (const note of item.notes.slice(-8)) {
      out.push(`  ${note}`);
    }
  }

  return { text: out.join("\n"), data: item };
}

function upsertFeature(
  board: Board,
  rawSlug: string,
  defaults?: {
    title?: string;
    color?: FeatureColor;
    summary?: string;
    status?: FeatureStatus;
    now?: string;
  },
): BoardFeature {
  const slug = normalizeFeatureSlug(rawSlug);
  const now = defaults?.now ?? nowIso();
  if (!board.features) {
    board.features = Object.create(null) as Record<string, BoardFeature>;
  }
  const existing = Object.hasOwn(board.features, slug)
    ? board.features[slug]
    : undefined;
  if (existing) {
    existing.updated_at = now;
    if (!existing.summary && defaults?.summary?.trim()) {
      existing.summary = defaults.summary.trim();
    }
    return existing;
  }

  const color = defaults?.color
    ? FeatureColorSchema.parse(defaults.color)
    : pickDeterministicFeatureColor(slug, board.features);
  const status = defaults?.status
    ? FeatureStatusSchema.parse(defaults.status)
    : "active";
  const title = defaults?.title?.trim() || deriveFeatureTitle(slug);
  const summary = defaults?.summary?.trim() || undefined;

  const created: BoardFeature = {
    slug,
    title,
    color,
    status,
    ...(summary ? { summary } : {}),
    created_at: now,
    updated_at: now,
    last_session_id: null,
    last_active_at: null,
    sessions: [],
  };
  Object.defineProperty(board.features, slug, {
    value: created,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return created;
}

function recordFeatureSessionActivity(
  board: Board,
  slug: string | null | undefined,
  meta: {
    sessionId?: string;
    ide?: IdeSource | string;
    actor?: string;
    now?: string;
  },
): void {
  if (!slug || isReservedFeatureSlug(slug)) return;
  const feature =
    board.features && Object.hasOwn(board.features, slug)
      ? board.features[slug]
      : undefined;
  if (!feature) return;

  const now = meta.now ?? nowIso();
  feature.updated_at = now;

  const sid = meta.sessionId?.trim();
  if (!sid) return;

  feature.last_session_id = sid;
  feature.last_active_at = now;

  const ide =
    meta.ide?.trim() && meta.ide.trim() !== "unknown"
      ? meta.ide.trim()
      : undefined;
  const actor = meta.actor?.trim() || undefined;

  const sessions: FeatureSessionRef[] = [...(feature.sessions ?? [])];
  const idx = sessions.findIndex((s) => s.session_id === sid);
  if (idx >= 0) {
    const prev = sessions[idx]!;
    sessions[idx] = {
      ...prev,
      last_seen_at: now,
      ...(ide ? { ide } : {}),
      ...(actor ? { actor } : {}),
    };
  } else {
    sessions.push({
      session_id: sid,
      ...(ide ? { ide } : {}),
      ...(actor ? { actor } : {}),
      first_seen_at: now,
      last_seen_at: now,
    });
  }

  sessions.sort((a, b) => {
    const diff = Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at);
    if (!Number.isNaN(diff) && diff !== 0) return diff;
    const lex = b.last_seen_at.localeCompare(a.last_seen_at);
    if (lex !== 0) return lex;
    if (a.session_id === sid) return -1;
    if (b.session_id === sid) return 1;
    return 0;
  });

  feature.sessions = sessions.slice(0, MAX_FEATURE_SESSIONS);
}

export interface AddItemInput {
  type: BoardItemType;
  title: string;
  role: string;
  sprint?: string;
  ac?: string[];
  severity?: BugSeverity;
  deps?: string[];
  points?: number;
  actor?: string;
  foundIn?: string;
  repro?: string;
  suite?: string;
  requiredCheckpoints?: string[];
  feature?: string;
  featureTitle?: string;
  featureColor?: FeatureColor;
  featureSummary?: string;
  parentId?: string;
  sessionId?: string;
  ide?: IdeSource;
}

export async function boardAdd(
  ctx: BoardEngineContext,
  opts: AddItemInput,
): Promise<EngineResult<BoardItem>> {
  if (!opts.title.trim()) {
    throw new Error("Item title must not be empty");
  }
  if (!opts.role.trim()) {
    throw new Error("Item role must not be empty");
  }
  if (opts.type === "bug") {
    if (!opts.severity || !BUG_SEVERITIES.includes(opts.severity)) {
      throw new Error(`Bugs require severity one of ${BUG_SEVERITIES.join(", ")}`);
    }
  }

  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const sp = opts.sprint ?? board.active_sprint ?? "S1";
      const prefix = opts.type === "bug" ? "BUG" : sp;
      const prefixRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)$`, "i");

      let maxNum = 0;
      for (const existing of board.items) {
        const match = prefixRe.exec(existing.id);
        if (match?.[1]) {
          const num = Number.parseInt(match[1], 10);
          if (num > maxNum) maxNum = num;
        }
      }
      const nextNum = maxNum + 1;
      const id = `${prefix}-${String(nextNum).padStart(2, "0")}`;
      const createdAt = nowIso();
      const rawParentId = opts.parentId?.trim();
      const parent = rawParentId ? findItem(board, rawParentId) : undefined;
      if (parent && parent.id.toLowerCase() === id.toLowerCase()) {
        throw new Error(`Item ${id} cannot be its own parent`);
      }

      const item: BoardItem = {
        id,
        type: opts.type,
        title: opts.title.trim(),
        role: opts.role.trim(),
        sprint: sp,
        state:
          opts.type === "bug" || sp === board.active_sprint
            ? "ready"
            : "backlog",
        ac: [...(opts.ac ?? [])],
        deps: [...(opts.deps ?? [])],
        notes: [],
        created_at: createdAt,
      };

      if (opts.points !== undefined) {
        item.points = Math.trunc(opts.points);
      }
      if (opts.suite) {
        item.suite = opts.suite;
      }
      if (opts.requiredCheckpoints && opts.requiredCheckpoints.length > 0) {
        item.required_checkpoints = [...opts.requiredCheckpoints];
      }
      if (opts.type === "bug") {
        item.severity = opts.severity;
        const latestBuild =
          board.builds.length > 0
            ? (board.builds[board.builds.length - 1]?.id ?? null)
            : null;
        item.found_in = opts.foundIn ?? latestBuild;
        if (!item.ac || item.ac.length === 0) {
          item.ac = [
            "Repro steps no longer reproduce on a new build",
            "QA retest recorded with verified_build",
          ];
        }
      }

      if (parent) {
        item.parent_id = parent.id;
      }

      const actor = opts.actor?.trim() || "orchestrator";
      appendNote(item, actor, opts.repro ? `repro: ${opts.repro}` : "created");
      if (opts.feature?.trim()) {
        const feature = upsertFeature(board, opts.feature, {
          title: opts.featureTitle,
          color: opts.featureColor,
          summary: opts.featureSummary,
          now: createdAt,
        });
        item.feature = feature.slug;
        recordFeatureSessionActivity(board, feature.slug, {
          sessionId: opts.sessionId,
          ide: opts.ide,
          actor: opts.actor?.trim() || "orchestrator",
          now: createdAt,
        });
      } else if (parent?.feature) {
        item.feature = parent.feature;
        recordFeatureSessionActivity(board, parent.feature, {
          sessionId: opts.sessionId,
          ide: opts.ide,
          actor,
          now: createdAt,
        });
      }
      board.items.push(item);

      return {
        text: `added ${formatItemLine(board, item)}`,
        data: item,
      };
    },
    ctx.lockOptions,
  );
}

export interface MoveItemInput {
  itemId: string;
  state: BoardState;
  actor: string;
  note?: string;
  evidence?: string;
  build?: string;
  resolution?: BugResolution;
  overrideReason?: string;
  sessionId?: string;
  ide?: IdeSource;
}

export async function boardMove(
  ctx: BoardEngineContext,
  opts: MoveItemInput,
): Promise<EngineResult<{ item: BoardItem; qaGate: "passed" | "overridden" | "not_applicable"; coveringTestrun?: string }>> {
  const actor = opts.actor?.trim() || "orchestrator";

  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const item = findItem(board, opts.itemId);
      const cur = item.state;
      const target = opts.state;

      if (!ALLOWED_TRANSITIONS[cur].includes(target)) {
        throw new Error(
          `Illegal transition ${cur} -> ${target} for ${item.id} (allowed: ${ALLOWED_TRANSITIONS[cur].join(", ")})`,
        );
      }

      if ((target === "design" || target === "dev" || target === "test") && !depsDone(board, item)) {
        const missing = unfinishedDeps(board, item);
        throw new Error(`${item.id} has unfinished deps: ${missing.join(", ")}`);
      }

      if (target === "blocked" && !opts.note?.trim()) {
        throw new Error("Blocking an item requires a note explaining the reason");
      }

      if (target === "test" && !opts.note?.trim() && !opts.evidence?.trim()) {
        throw new Error("Handoff to test requires a note or evidence path");
      }

      let qaGateStatus: "passed" | "overridden" | "not_applicable" = "not_applicable";
      let coveringTestrunId: string | undefined;

      if (target === "done") {
        const qaGateRequired = ctx.project.qaGateRequired;
        const { testrun, suiteName, checkpoints } = findCoveringPassingTestrun(
          board,
          item,
        );

        if (qaGateRequired) {
          if (testrun) {
            qaGateStatus = "passed";
            coveringTestrunId = testrun.id;
          } else if (opts.overrideReason && opts.overrideReason.trim().length > 0) {
            qaGateStatus = "overridden";
            appendNote(
              item,
              actor,
              `[QA_GATE_OVERRIDE] ${opts.overrideReason.trim()}`,
            );
          } else {
            const cpText =
              checkpoints.length > 0 ? checkpoints.join(", ") : "none";
            throw new QaGateError(
              `QA Gate rejected ${cur} -> done for ${item.id}: no closed, passing testrun covers suite "${suiteName}" (checkpoints: ${cpText}). Run testrun start/record/close first, or pass overrideReason for an audited override.`,
              item.id,
              suiteName,
              checkpoints,
            );
          }
        } else if (testrun) {
          qaGateStatus = "passed";
          coveringTestrunId = testrun.id;
        }

        if (item.type === "bug") {
          const verifiedBuild = opts.build?.trim() || testrun?.build;
          if (!verifiedBuild && qaGateStatus !== "overridden") {
            throw new Error(
              `Closing bug ${item.id} requires build (the build QA retested on)`,
            );
          }
          if (verifiedBuild) {
            item.verified_build = verifiedBuild;
          }
          const res = opts.resolution ?? "fixed";
          if (!BUG_RESOLUTIONS.includes(res)) {
            throw new Error(
              `Invalid bug resolution "${String(res)}". Must be one of: ${BUG_RESOLUTIONS.join(", ")}`,
            );
          }
          item.resolution = res;
        }
      }

      if (target === "dev" && (cur === "test" || cur === "done")) {
        item.reopened_at = nowIso();
        appendNote(item, actor, "REOPENED");
      }

      if (opts.build && target === "test" && item.type === "bug") {
        item.fixed_in = opts.build;
      }

      if (target === "blocked") {
        item.blocked_from = cur;
      }

      if (opts.evidence?.trim()) {
        if (!item.evidence) item.evidence = [];
        item.evidence.push(opts.evidence.trim());
      } else if (coveringTestrunId) {
        const tag = `${coveringTestrunId} PASS`;
        if (!item.evidence) item.evidence = [];
        if (!item.evidence.some((e) => e.includes(coveringTestrunId))) {
          item.evidence.push(tag);
        }
      }

      item.state = target;
      if (
        item.handoff?.status === "pending_handoff" &&
        (target === "design" || target === "dev" || target === "test")
      ) {
        item.handoff.status = "resumed";
      } else if (
        target === "done" &&
        (item.handoff?.status === "pending_handoff" ||
          item.handoff?.status === "pending_split" ||
          item.handoff?.status === "resumed")
      ) {
        item.handoff.status = "cleared";
      }
      const transitionNote = `${cur}->${target}${opts.note?.trim() ? ` | ${opts.note.trim()}` : ""}${coveringTestrunId ? ` (${coveringTestrunId})` : ""}`;
      appendNote(item, actor, transitionNote);
      recordFeatureSessionActivity(board, item.feature, {
        sessionId: opts.sessionId,
        ide: opts.ide,
        actor,
      });

      return {
        text: formatItemLine(board, item),
        data: {
          item,
          qaGate: qaGateStatus,
          coveringTestrun: coveringTestrunId,
        },
      };
    },
    ctx.lockOptions,
  );
}

export async function boardNote(
  ctx: BoardEngineContext,
  opts: {
    itemId: string;
    actor: string;
    text: string;
    evidence?: string;
    sessionId?: string;
    ide?: IdeSource;
  },
): Promise<EngineResult<BoardItem>> {
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const item = findItem(board, opts.itemId);
      const actor = opts.actor || "orchestrator";
      appendNote(item, actor, opts.text);
      if (opts.evidence?.trim()) {
        if (!item.evidence) item.evidence = [];
        item.evidence.push(opts.evidence.trim());
      }
      recordFeatureSessionActivity(board, item.feature, {
        sessionId: opts.sessionId,
        ide: opts.ide,
        actor,
      });
      return {
        text: `noted ${item.id}`,
        data: item,
      };
    },
    ctx.lockOptions,
  );
}

export async function boardOwner(
  ctx: BoardEngineContext,
  opts: {
    itemId: string;
    owner: string;
    actor?: string;
    sessionId?: string;
    ide?: IdeSource;
  },
): Promise<EngineResult<BoardItem>> {
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const item = findItem(board, opts.itemId);
      item.owner = opts.owner.trim();
      if (item.handoff?.status === "pending_handoff") {
        item.handoff.status = "resumed";
      }
      recordFeatureSessionActivity(board, item.feature, {
        sessionId: opts.sessionId,
        ide: opts.ide,
        actor: opts.actor?.trim() || item.owner,
      });
      return {
        text: `owner ${item.id}=${item.owner}`,
        data: item,
      };
    },
    ctx.lockOptions,
  );
}

export interface LinkItemInput {
  itemId: string;
  parentId?: string | null;
  actor?: string;
  sessionId?: string;
  ide?: IdeSource;
}

export async function boardLink(
  ctx: BoardEngineContext,
  opts: LinkItemInput,
): Promise<EngineResult<BoardItem>> {
  const actor = opts.actor?.trim() || "orchestrator";
  const cleanParentId = opts.parentId?.trim() || null;

  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const item = findItem(board, opts.itemId);
      if (!cleanParentId) {
        item.parent_id = null;
        appendNote(item, actor, "cleared parent_id");
        recordFeatureSessionActivity(board, item.feature, {
          sessionId: opts.sessionId,
          ide: opts.ide,
          actor,
        });
        return {
          text: `unlinked ${item.id}`,
          data: item,
        };
      }

      const parent = findItem(board, cleanParentId);
      const itemLow = item.id.toLowerCase();
      if (parent.id.toLowerCase() === itemLow) {
        throw new Error(`Item ${item.id} cannot be its own parent`);
      }

      const byId = new Map(board.items.map((it) => [it.id.toLowerCase(), it]));
      const visited = new Set<string>();
      let cursor: BoardItem | undefined = parent;
      while (cursor) {
        const curLow = cursor.id.toLowerCase();
        if (curLow === itemLow) {
          throw new Error(
            `Cycle detected: linking ${item.id} under ${parent.id} would create a parent cycle`,
          );
        }
        if (visited.has(curLow)) {
          break;
        }
        visited.add(curLow);
        const nextParentId: string | null | undefined =
          cursor.parent_id ?? cursor.split_from;
        cursor = nextParentId ? byId.get(nextParentId.trim().toLowerCase()) : undefined;
      }

      item.parent_id = parent.id;
      appendNote(item, actor, `linked parent_id=${parent.id}`);
      recordFeatureSessionActivity(board, item.feature, {
        sessionId: opts.sessionId,
        ide: opts.ide,
        actor,
      });
      return {
        text: `linked ${item.id} -> ${parent.id}`,
        data: item,
      };
    },
    ctx.lockOptions,
  );
}

export interface HandoffItemInput {
  itemId: string;
  kind: "fresh_context" | "task_split";
  actor: string;
  targetRole?: string;
  recommendedTier?: HandoffRecommendedTier;
  rerouteReason?: string;
  compactFocus?: string;
  objective?: string;
  summary: string;
  evidence?: string[];
  decisions?: string[];
  assumptions?: string[];
  unresolvedIssues?: string[];
  modifiedFiles?: string[];
  verifiedChecks?: string[];
  remainingWork?: string[];
  continuationBrief: string;
  splitProposals?: SplitProposal[];
  contextPercent?: number;
  contextTokens?: number;
  contextWindow?: number;
  sessionId?: string;
  ide?: IdeSource;
  agentId?: string;
  keepOwner?: boolean;
}

export function deriveCompactFocusHint(item: BoardItem): string {
  const h = item.handoff;
  if (h?.compact_focus?.trim()) {
    return h.compact_focus.trim();
  }
  const parts: string[] = [`Preserve ${item.id} (${item.state}): ${item.title}`];
  if (h?.modified_files && h.modified_files.length > 0) {
    parts.push(`modified: ${h.modified_files.slice(0, 8).join(", ")}`);
  }
  if (h?.verified_checks && h.verified_checks.length > 0) {
    parts.push(`checks: ${h.verified_checks.slice(0, 4).join("; ")}`);
  }
  if (h?.decisions && h.decisions.length > 0) {
    parts.push(`decisions: ${h.decisions.slice(0, 3).join("; ")}`);
  }
  if (h?.remaining_work && h.remaining_work.length > 0) {
    parts.push(`next: ${h.remaining_work.slice(0, 4).join("; ")}`);
  }
  return parts.join(" | ");
}

function cleanOptionalStringList(items?: string[]): string[] | undefined {
  if (!items || items.length === 0) return undefined;
  const cleaned = items.map((s) => s.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

export async function boardHandoff(
  ctx: BoardEngineContext,
  opts: HandoffItemInput,
): Promise<EngineResult<BoardItem>> {
  const actor = opts.actor?.trim() || "orchestrator";
  const targetRole = opts.targetRole?.trim() || undefined;
  const recommendedTier = opts.recommendedTier
    ? HandoffRecommendedTierSchema.parse(opts.recommendedTier)
    : undefined;
  const rerouteReason = opts.rerouteReason?.trim() || undefined;
  const compactFocus = opts.compactFocus?.trim() || undefined;
  const objective = opts.objective?.trim() || undefined;
  const summary = opts.summary?.trim();
  const continuationBrief = opts.continuationBrief?.trim();
  const evidence = cleanOptionalStringList(opts.evidence);
  const decisions = cleanOptionalStringList(opts.decisions);
  const assumptions = cleanOptionalStringList(opts.assumptions);
  const unresolvedIssues = cleanOptionalStringList(opts.unresolvedIssues);
  const modifiedFiles = cleanOptionalStringList(opts.modifiedFiles) ?? [];
  const verifiedChecks = cleanOptionalStringList(opts.verifiedChecks);
  const remainingWork = cleanOptionalStringList(opts.remainingWork) ?? [];
  if (!summary) {
    throw new Error("board handoff requires non-empty summary");
  }
  if (!continuationBrief) {
    throw new Error("board handoff requires non-empty continuationBrief");
  }
  if (opts.kind !== "fresh_context" && opts.kind !== "task_split") {
    throw new Error('board handoff kind must be "fresh_context" or "task_split"');
  }
  const validatedProposals = opts.splitProposals?.map((p) =>
    SplitProposalSchema.parse(p),
  );

  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const item = findItem(board, opts.itemId);
      const status =
        opts.kind === "task_split" ? "pending_split" : "pending_handoff";
      const handoff: ContextHandoff = {
        status,
        kind: opts.kind,
        created_at: nowIso(),
        actor,
        ...(opts.sessionId?.trim() ? { session_id: opts.sessionId.trim() } : {}),
        ...(opts.agentId?.trim() ? { agent_id: opts.agentId.trim() } : {}),
        ...(typeof opts.contextPercent === "number" &&
        Number.isFinite(opts.contextPercent)
          ? { context_percent: Math.min(100, Math.max(0, opts.contextPercent)) }
          : {}),
        ...(typeof opts.contextTokens === "number" &&
        Number.isFinite(opts.contextTokens) &&
        opts.contextTokens >= 0
          ? { context_tokens: Math.round(opts.contextTokens) }
          : {}),
        ...(typeof opts.contextWindow === "number" &&
        Number.isFinite(opts.contextWindow) &&
        opts.contextWindow > 0
          ? { context_window: Math.round(opts.contextWindow) }
          : {}),
        ...(targetRole ? { target_role: targetRole } : {}),
        ...(recommendedTier ? { recommended_tier: recommendedTier } : {}),
        ...(rerouteReason ? { reroute_reason: rerouteReason } : {}),
        ...(compactFocus ? { compact_focus: compactFocus } : {}),
        ...(objective ? { objective } : {}),
        summary,
        ...(evidence ? { evidence } : {}),
        ...(decisions ? { decisions } : {}),
        ...(assumptions ? { assumptions } : {}),
        ...(unresolvedIssues ? { unresolved_issues: unresolvedIssues } : {}),
        modified_files: [...modifiedFiles],
        ...(verifiedChecks && verifiedChecks.length > 0
          ? { verified_checks: [...verifiedChecks] }
          : {}),
        remaining_work: [...remainingWork],
        continuation_brief: continuationBrief,
        ...(validatedProposals && validatedProposals.length > 0
          ? { split_proposals: validatedProposals }
          : {}),
      };

      const warnings: string[] = [];
      if (item.state === "dev" || item.state === "test") {
        if (modifiedFiles.length === 0) {
          warnings.push("modifiedFiles is empty");
        }
        if (!verifiedChecks || verifiedChecks.length === 0) {
          warnings.push("verifiedChecks is empty");
        }
        if (remainingWork.length === 0) {
          warnings.push("remainingWork is empty");
        }
      }
      if (
        opts.kind === "task_split" &&
        (!validatedProposals || validatedProposals.length === 0)
      ) {
        warnings.push("task_split handoff has no splitProposals");
      }

      item.handoff = handoff;
      if (opts.keepOwner !== true) {
        item.owner = null;
      }
      appendNote(item, actor, `[HANDOFF:${opts.kind}] ${summary}`);
      recordFeatureSessionActivity(board, item.feature, {
        sessionId: opts.sessionId ?? item.handoff.session_id,
        ide: opts.ide,
        actor,
      });

      const baseLine = `${item.id} ${status.toUpperCase()} (${opts.kind}): ${summary}`;
      const text =
        warnings.length > 0
          ? `${baseLine}\n[HANDOFF_COMPLETENESS_WARNING] Missing recommended handoff fields: ${warnings.join(", ")}.`
          : baseLine;

      return {
        text,
        data: item,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
    ctx.lockOptions,
  );
}

export interface SplitItemInput {
  itemId: string;
  actor: string;
  subtasks?: SplitProposal[];
  blockParent?: boolean;
  sessionId?: string;
  ide?: IdeSource;
}

export async function boardSplit(
  ctx: BoardEngineContext,
  opts: SplitItemInput,
): Promise<EngineResult<{ parent: BoardItem; children: BoardItem[] }>> {
  const actor = opts.actor?.trim() || "orchestrator";
  const blockParent = opts.blockParent ?? true;

  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const parent = findItem(board, opts.itemId);
      const rawProposals =
        opts.subtasks && opts.subtasks.length > 0
          ? opts.subtasks
          : parent.handoff?.split_proposals;
      if (!rawProposals || rawProposals.length === 0) {
        throw new Error(
          `board split requires subtasks or existing handoff.split_proposals on ${parent.id}`,
        );
      }
      const proposals = rawProposals.map((p) => SplitProposalSchema.parse(p));

      const sp = parent.sprint ?? board.active_sprint ?? "S1";
      const prefix = sp;
      const prefixRe = new RegExp(
        `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)$`,
        "i",
      );
      let maxNum = 0;
      for (const existing of board.items) {
        const match = prefixRe.exec(existing.id);
        if (match?.[1]) {
          const num = Number.parseInt(match[1], 10);
          if (num > maxNum) maxNum = num;
        }
      }

      const createdAt = nowIso();
      const children: BoardItem[] = [];
      const parentLow = parent.id.toLowerCase();
      for (const prop of proposals) {
        maxNum += 1;
        const childId = `${prefix}-${String(maxNum).padStart(2, "0")}`;
        const childLow = childId.toLowerCase();
        const dedupedDeps: string[] = [];
        const seenDeps = new Set<string>();
        for (const rawDep of prop.deps ?? []) {
          const cleanDep = rawDep.trim();
          if (!cleanDep) continue;
          const lowDep = cleanDep.toLowerCase();
          if (lowDep === childLow) {
            throw new Error(
              `Circular dependency in split proposal "${prop.title}": child ${childId} cannot depend on itself`,
            );
          }
          if (blockParent && lowDep === parentLow) {
            throw new Error(
              `Circular dependency in split proposal "${prop.title}": child ${childId} cannot depend on parent ${parent.id} when blockParent is enabled`,
            );
          }
          if (!seenDeps.has(lowDep)) {
            seenDeps.add(lowDep);
            dedupedDeps.push(cleanDep);
          }
        }
        const child: BoardItem = {
          id: childId,
          type: "task",
          title: prop.title.trim(),
          role: prop.role.trim(),
          sprint: sp,
          state: parent.state === "backlog" ? "backlog" : "ready",
          ac: [...(prop.ac ?? [])],
          deps: dedupedDeps,
          notes: [],
          created_at: createdAt,
          split_from: parent.id,
          ...(parent.feature ? { feature: parent.feature } : {}),
        };
        appendNote(
          child,
          actor,
          prop.rationale?.trim()
            ? `split from ${parent.id}: ${prop.rationale.trim()}`
            : `split from ${parent.id}`,
        );
        children.push(child);
      }
      board.items.push(...children);

      const childIds = children.map((c) => c.id);
      if (blockParent) {
        const existingDeps = new Set((parent.deps ?? []).map((d) => d.toLowerCase()));
        parent.deps = [...(parent.deps ?? [])];
        for (const cid of childIds) {
          if (!existingDeps.has(cid.toLowerCase())) {
            parent.deps.push(cid);
            existingDeps.add(cid.toLowerCase());
          }
        }
      }
      if (parent.handoff) {
        parent.handoff.status = "resumed";
      }
      appendNote(parent, actor, `[SPLIT] created ${childIds.join(", ")}`);
      recordFeatureSessionActivity(board, parent.feature, {
        sessionId: opts.sessionId,
        ide: opts.ide,
        actor,
        now: createdAt,
      });

      return {
        text: `split ${parent.id} -> ${childIds.join(", ")}`,
        data: { parent, children },
      };
    },
    ctx.lockOptions,
  );
}

export interface HandoffPackOptions {
  itemId?: string;
  sprint?: string;
  ide?: IdeSource;
  maxTokens?: number;
  includeContextPool?: boolean;
  trackHit?: boolean;
}

export interface PendingHandoffQueueEntry {
  itemId: string;
  title: string;
  state: BoardState;
  type: BoardItemType;
  sprint: string | null;
  status: "pending_handoff" | "pending_split";
  kind: "fresh_context" | "task_split";
  targetRole: string;
  recommendedTier: HandoffRecommendedTier;
  contextPercent?: number;
  splitProposalCount: number;
  nextOp: "handoff_pack" | "split";
}

export interface HandoffPackItemData {
  mode: "item";
  item: BoardItem;
  targetRole: string;
  recommendedTier: HandoffRecommendedTier;
  rerouteReason?: string;
  compactFocus: string;
  contextPoolEntries: number;
  contextPoolTokens: number;
  ideGuidance: string;
  dispatchBrief: string;
}

export interface HandoffPackQueueData {
  mode: "queue";
  pending: PendingHandoffQueueEntry[];
}

export type HandoffPackData = HandoffPackItemData | HandoffPackQueueData;

function inferRecommendedTierForRole(role: string): HandoffRecommendedTier {
  const low = role.trim().toLowerCase();
  if (
    low === "design" ||
    low === "architect" ||
    low === "ux" ||
    low === "ux-designer" ||
    low === "review" ||
    low === "code-reviewer"
  ) {
    return "reasoning";
  }
  return "balanced";
}

function buildIdeDispatchGuidance(
  ide: IdeSource | undefined,
  item: BoardItem,
  targetRole: string,
  recommendedTier: HandoffRecommendedTier,
): string {
  const isSplit = item.handoff?.status === "pending_split";
  const splitNote = isSplit
    ? `Run \`board { op: "split", itemId: "${item.id}" }\` first to create child tasks, then dispatch each child to a fresh worker.`
    : `Dispatch a fresh-context \`${targetRole}\` specialist (tier: \`${recommendedTier}\`) with the prefix-first brief above.`;

  if (ide === "antigravity") {
    return `Antigravity: Nested subagent dispatch is supported via \`invoke_subagent\`. ${splitNote} For orchestrator self-handoff, launch \`handoff-dispatcher\` as a fresh top-level conversation.`;
  }
  if (ide === "claude-code") {
    return `Claude Code: Flat 1-level delegation only (subagents cannot call \`Agent\`). If running inside a subagent, return this packed brief to the top-level orchestrator for a single \`Agent\` call; otherwise run \`claude --agent handoff-dispatcher\` as a top-level session to drain pending handoffs. ${splitNote}`;
  }
  if (ide === "copilot-vscode") {
    return `VS Code Copilot: Flush state before silent truncation, then transfer to top-level \`handoff-dispatcher\` (via chat agent picker or \`handoffs:\`) to invoke \`agent\` / \`runSubagent\`. ${splitNote}`;
  }
  return [
    `Dispatch Plan (${targetRole}, tier: ${recommendedTier}): ${splitNote}`,
    `- Antigravity: nested \`invoke_subagent\` supported (or fresh \`handoff-dispatcher\` conversation).`,
    `- Claude Code: flat 1-level delegation—compile brief/split for top-level \`Agent\` call or launch \`claude --agent handoff-dispatcher\`.`,
    `- VS Code Copilot: use top-level \`handoff-dispatcher\` chat transfer + \`agent\` subagent dispatch.`,
  ].join("\n");
}

export async function boardHandoffPack(
  ctx: BoardEngineContext,
  opts: HandoffPackOptions = {},
): Promise<EngineResult<HandoffPackData>> {
  const board = await readBoard(ctx.project.boardPath);

  if (!opts.itemId?.trim()) {
    const sprintFilter = opts.sprint?.trim();
    const pendingItems = board.items
      .filter((it) => {
        if (sprintFilter && it.sprint !== sprintFilter) return false;
        return (
          it.handoff?.status === "pending_handoff" ||
          it.handoff?.status === "pending_split"
        );
      })
      .sort((a, b) => {
        if (a.type === "bug" && b.type !== "bug") return -1;
        if (b.type === "bug" && a.type !== "bug") return 1;
        const aActive = a.sprint === board.active_sprint ? 0 : 1;
        const bActive = b.sprint === board.active_sprint ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return a.id.localeCompare(b.id);
      });

    const pending: PendingHandoffQueueEntry[] = pendingItems.map((it) => {
      const h = it.handoff!;
      const targetRole = h.target_role ?? it.role;
      const recommendedTier =
        h.recommended_tier ?? inferRecommendedTierForRole(targetRole);
      const status = h.status as "pending_handoff" | "pending_split";
      return {
        itemId: it.id,
        title: it.title,
        state: it.state,
        type: it.type,
        sprint: it.sprint ?? null,
        status,
        kind: h.kind,
        targetRole,
        recommendedTier,
        ...(h.context_percent !== undefined
          ? { contextPercent: h.context_percent }
          : {}),
        splitProposalCount: h.split_proposals?.length ?? 0,
        nextOp: status === "pending_split" ? "split" : "handoff_pack",
      };
    });

    if (pending.length === 0) {
      return {
        text: "pending_handoffs: 0 (no items awaiting handoff or split)",
        data: { mode: "queue", pending },
      };
    }

    const lines = [
      `pending_handoffs: ${pending.length}`,
      ...pending.map((p) => {
        const ctxStr =
          p.contextPercent !== undefined ? ` @ ${p.contextPercent}%` : "";
        const splitStr =
          p.status === "pending_split"
            ? ` (${p.splitProposalCount} split proposals)`
            : "";
        return `- ${p.itemId} [${p.state}] [${p.status.toUpperCase()}] target=${p.targetRole} tier=${p.recommendedTier}${ctxStr}${splitStr} -> next: board ${p.nextOp} | ${p.title}`;
      }),
    ];
    return {
      text: lines.join("\n"),
      data: { mode: "queue", pending },
    };
  }

  const item = findItem(board, opts.itemId.trim());
  const h = item.handoff;
  if (!h) {
    throw new Error(
      `Item "${item.id}" has no handoff record. Run \`board { op: "handoff", itemId: "${item.id}", ... }\` first.`,
    );
  }

  const targetRole = h.target_role ?? item.role;
  const recommendedTier =
    h.recommended_tier ?? inferRecommendedTierForRole(targetRole);
  const compactFocus = deriveCompactFocusHint(item);
  const ideGuidance = buildIdeDispatchGuidance(
    opts.ide,
    item,
    targetRole,
    recommendedTier,
  );

  let contextPoolMarkdown = "";
  let contextPoolEntries = 0;
  let contextPoolTokens = 0;
  if (opts.includeContextPool !== false) {
    try {
      const packed = await poolPack(ctx.project.root, ctx.project.id, {
        itemId: item.id,
        ...(item.sprint ? { sprint: item.sprint } : {}),
        maxTokens: opts.maxTokens ?? 4096,
        trackHit: opts.trackHit ?? false,
      });
      if (packed.entryCount > 0 && packed.packMarkdown.trim()) {
        contextPoolMarkdown = packed.packMarkdown.trim();
        contextPoolEntries = packed.entryCount;
        contextPoolTokens = packed.tokenEstimate;
      }
    } catch {
      // Context pool is optional; gracefully omit when missing or unreadable.
    }
  }

  const sections: string[] = [];
  if (contextPoolMarkdown) {
    sections.push(contextPoolMarkdown);
  }

  const briefLines: string[] = [
    `## Handoff Dispatch Pack — ${item.id} (${item.state})`,
    `- **Project:** \`${ctx.project.id}\` | **Item:** \`${item.id}\` (${item.type}) — ${item.title}`,
    `- **Handoff Status:** \`${h.status}\` (\`${h.kind}\`) by \`${h.actor}\` at \`${h.created_at}\``,
    `- **Target Role:** \`${targetRole}\` | **Recommended Tier:** \`${recommendedTier}\`${h.reroute_reason ? ` (reroute: ${h.reroute_reason})` : ""}`,
  ];
  if (h.context_percent !== undefined) {
    const tokPart =
      h.context_tokens !== undefined && h.context_window !== undefined
        ? ` (${h.context_tokens}/${h.context_window})`
        : "";
    briefLines.push(`- **Checkpoint Context:** ${h.context_percent}%${tokPart}`);
  }
  if (h.objective) {
    briefLines.push(`- **Objective:** ${h.objective}`);
  }
  briefLines.push("", "### Summary", h.summary);
  briefLines.push("", "### Continuation Brief", h.continuation_brief);

  if (item.ac && item.ac.length > 0) {
    briefLines.push("", "### Acceptance Criteria");
    for (const ac of item.ac) briefLines.push(`- ${ac}`);
  }
  if (h.modified_files && h.modified_files.length > 0) {
    briefLines.push("", "### Modified Files");
    for (const f of h.modified_files) briefLines.push(`- \`${f}\``);
  }
  if (h.verified_checks && h.verified_checks.length > 0) {
    briefLines.push("", "### Verified Checks");
    for (const c of h.verified_checks) briefLines.push(`- ${c}`);
  }
  if (h.decisions && h.decisions.length > 0) {
    briefLines.push("", "### Decisions");
    for (const d of h.decisions) briefLines.push(`- ${d}`);
  }
  if (h.assumptions && h.assumptions.length > 0) {
    briefLines.push("", "### Assumptions");
    for (const a of h.assumptions) briefLines.push(`- ${a}`);
  }
  if (h.unresolved_issues && h.unresolved_issues.length > 0) {
    briefLines.push("", "### Unresolved Issues");
    for (const u of h.unresolved_issues) briefLines.push(`- ${u}`);
  }
  if (h.evidence && h.evidence.length > 0) {
    briefLines.push("", "### Evidence");
    for (const e of h.evidence) briefLines.push(`- ${e}`);
  }
  if (h.remaining_work && h.remaining_work.length > 0) {
    briefLines.push("", "### Remaining Work");
    for (const rw of h.remaining_work) briefLines.push(`- ${rw}`);
  }
  if (h.split_proposals && h.split_proposals.length > 0) {
    briefLines.push("", "### Split Proposals");
    for (const sp of h.split_proposals) {
      briefLines.push(
        `- [${sp.role}] ${sp.title}${sp.ac.length > 0 ? ` (AC: ${sp.ac.join("; ")})` : ""}${sp.rationale ? ` — ${sp.rationale}` : ""}`,
      );
    }
  }
  briefLines.push("", "### Fallback Native Compact Focus", compactFocus);
  briefLines.push("", "### IDE Dispatch Guidance", ideGuidance);

  sections.push(briefLines.join("\n"));
  const dispatchBrief = sections.join("\n\n");

  return {
    text: dispatchBrief,
    data: {
      mode: "item",
      item,
      targetRole,
      recommendedTier,
      ...(h.reroute_reason ? { rerouteReason: h.reroute_reason } : {}),
      compactFocus,
      contextPoolEntries,
      contextPoolTokens,
      ideGuidance,
      dispatchBrief,
    },
  };
}

export async function boardPlan(
  ctx: BoardEngineContext,
  opts: { sprint: string; goal?: string },
): Promise<EngineResult<{ sprint: string; readyCount: number; carriedOver: string[] }>> {
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const sprintId = opts.sprint.trim();
      if (!board.sprints[sprintId]) {
        if (opts.goal) {
          board.sprints[sprintId] = {
            goal: opts.goal,
            status: "planned",
          };
          if (!board.milestone.sprints.includes(sprintId)) {
            board.milestone.sprints.push(sprintId);
          }
        } else {
          throw new Error(
            `Unknown sprint "${sprintId}". Pass goal to create a new sprint.`,
          );
        }
      }

      const prev = board.active_sprint;
      const carriedOver: string[] = [];
      if (prev && prev !== sprintId) {
        for (const item of board.items) {
          if (item.sprint === prev && item.state !== "done" && item.type !== "bug") {
            item.sprint = sprintId;
            carriedOver.push(item.id);
          }
        }
        const prevSprint = board.sprints[prev];
        if (prevSprint) {
          prevSprint.status = "closed";
          prevSprint.closed_at = nowIso();
        }
      }

      board.active_sprint = sprintId;
      const targetSprint = board.sprints[sprintId];
      if (targetSprint) {
        targetSprint.status = "active";
        targetSprint.started_at = nowIso();
        if (opts.goal) {
          targetSprint.goal = opts.goal;
        }
      }

      let readyCount = 0;
      for (const item of board.items) {
        if (item.sprint === sprintId && item.state === "backlog") {
          item.state = "ready";
          readyCount += 1;
        }
      }

      return {
        text: `sprint ${sprintId} active; ${readyCount} items ready; carried over: ${carriedOver.join(",") || "none"}`,
        data: { sprint: sprintId, readyCount, carriedOver },
      };
    },
    ctx.lockOptions,
  );
}

export async function boardGate(
  ctx: BoardEngineContext,
): Promise<EngineResult<{ passed: boolean; reasons: string[]; milestoneId: string; latestRun?: string }>> {
  const board = await readBoard(ctx.project.boardPath);
  const ms = board.milestone;
  const reasons: string[] = [];

  const milestoneItems = board.items.filter(
    (i) => i.sprint && ms.sprints.includes(i.sprint) && i.type !== "bug",
  );
  const openItems = milestoneItems
    .filter((i) => i.state !== "done")
    .map((i) => i.id);
  if (openItems.length > 0) {
    reasons.push(`open items: ${openItems.join(",")}`);
  }

  const bugs = board.items.filter((i) => i.type === "bug");
  const openBugs = bugs.filter((b) => b.state !== "done").map((b) => b.id);
  if (openBugs.length > 0) {
    reasons.push(
      `open bugs (ALL severities must be fixed+retested): ${openBugs.join(",")}`,
    );
  }

  for (const bug of bugs) {
    if (
      bug.state === "done" &&
      bug.resolution === "accepted_upstream" &&
      !bug.user_signoff
    ) {
      reasons.push(`${bug.id} accepted_upstream without user_signoff`);
    }
  }

  const unverifiedBugs = bugs
    .filter((b) => b.state === "done" && !b.verified_build)
    .map((b) => b.id);
  if (unverifiedBugs.length > 0) {
    reasons.push(`bugs closed without verified_build: ${unverifiedBugs.join(",")}`);
  }

  const latestBuild =
    board.builds.length > 0
      ? board.builds[board.builds.length - 1]?.id
      : undefined;

  const passedFinalRuns = board.testruns.filter(
    (t) => t.suite === ms.final_suite && t.status === "passed",
  );
  const latestFinalRun = passedFinalRuns[passedFinalRuns.length - 1];
  if (!latestFinalRun) {
    reasons.push(`no passed ${ms.final_suite} testrun`);
  } else if (latestBuild && latestFinalRun.build !== latestBuild) {
    reasons.push(
      `last passed ${ms.final_suite} (${latestFinalRun.id}) is on build ${latestFinalRun.build}, latest is ${latestBuild} -> full retest required`,
    );
  }

  if (reasons.length > 0) {
    return {
      text: `GATE ${ms.id}: FAIL\n- ${reasons.join("\n- ")}`,
      data: { passed: false, reasons, milestoneId: ms.id },
    };
  }

  return {
    text: `GATE ${ms.id}: PASS (run ${latestFinalRun?.id ?? "none"}${latestBuild ? `, build ${latestBuild}` : ""})`,
    data: {
      passed: true,
      reasons: [],
      milestoneId: ms.id,
      latestRun: latestFinalRun?.id,
    },
  };
}

export async function boardReport(
  ctx: BoardEngineContext,
  opts?: { sprint?: string; writeFile?: boolean },
): Promise<EngineResult<{ sprint: string; markdown: string; path?: string; doneCount: number; openCount: number }>> {
  const board = await readBoard(ctx.project.boardPath);
  const sp = (opts?.sprint ?? board.active_sprint ?? "S1").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sp) || sp.includes("..")) {
    throw new Error(
      `Invalid sprint identifier "${sp}": must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ without '..'.`,
    );
  }
  const sprintInfo = board.sprints[sp];
  const items = board.items.filter((i) => i.sprint === sp);
  const done = items.filter((i) => i.state === "done");
  const open = items.filter((i) => i.state !== "done");
  const bugs = board.items.filter((i) => i.type === "bug");
  const openBugs = bugs.filter((b) => b.state !== "done").length;
  const closedBugs = bugs.filter((b) => b.state === "done").length;

  const lines: string[] = [
    `# Sprint ${sp} review`,
    "",
    `Goal: ${sprintInfo?.goal ?? ""}`,
    "",
    `Generated: ${nowIso()}`,
    "",
    `## Done (${done.length})`,
    ...done.map((i) => `- ${i.id} ${i.title}`),
    "",
    `## Not done / carry-over (${open.length})`,
    ...open.map((i) => `- ${i.id} [${i.state}] ${i.title}`),
    "",
    "## Bugs",
    `- open: ${openBugs}, closed: ${closedBugs}`,
    "",
    "## Test runs",
    ...board.testruns
      .slice(-8)
      .map((t) => `- ${t.id} ${t.suite} build=${t.build} ${t.status}`),
    "",
    "## Retro (orchestrator fills: keep / change / try)",
    "- keep:",
    "- change:",
    "- try:",
  ];

  const markdown = lines.join("\n") + "\n";
  let writtenPath: string | undefined;

  if (opts?.writeFile) {
    const docsDir = assertContainedPath(ctx.project.root, "docs", "docs directory");
    const sprintsDir = assertContainedPath(
      ctx.project.root,
      path.join("docs", "sprints"),
      "sprints directory",
    );
    writtenPath = assertContainedPath(
      sprintsDir,
      `${sp}-review.md`,
      "sprint report",
    );
    for (const checkPath of [docsDir, sprintsDir, writtenPath]) {
      try {
        const lst = await fs.lstat(checkPath);
        if (lst.isSymbolicLink()) {
          throw new Error(`Refusing symlink in sprint report path: ${checkPath}`);
        }
      } catch (err) {
        if (
          err &&
          typeof err === "object" &&
          "code" in err &&
          (err as { code?: unknown }).code === "ENOENT"
        ) {
          continue;
        }
        throw err;
      }
    }
    await fs.mkdir(sprintsDir, { recursive: true });
    await fs.writeFile(writtenPath, markdown, "utf8");
  }

  return {
    text: writtenPath
      ? `wrote ${writtenPath} (${done.length} done, ${open.length} open)`
      : markdown.trimEnd(),
    data: {
      sprint: sp,
      markdown,
      path: writtenPath,
      doneCount: done.length,
      openCount: open.length,
    },
  };
}

export async function testrunStart(
  ctx: BoardEngineContext,
  opts: { suite: string; build?: string; actor?: string; items?: string[] },
): Promise<EngineResult<TestrunRecord>> {
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const suites = board.suites ?? {};
      const checkpoints = suites[opts.suite];
      if (!checkpoints) {
        throw new Error(
          `Unknown suite "${opts.suite}" (available: ${Object.keys(suites).join(", ") || "none"})`,
        );
      }

      const latestBuild =
        board.builds.length > 0
          ? board.builds[board.builds.length - 1]?.id
          : undefined;
      const build =
        opts.build?.trim() ||
        latestBuild ||
        `local-${nowIso().replace(/[-:TZ]/g, "").slice(0, 12)}`;

      let maxRun = 0;
      for (const tr of board.testruns) {
        const m = /^TR-(\d+)$/i.exec(tr.id);
        if (m?.[1]) {
          const n = Number.parseInt(m[1], 10);
          if (n > maxRun) maxRun = n;
        }
      }
      const runId = `TR-${String(maxRun + 1).padStart(3, "0")}`;

      const record: TestrunRecord = {
        id: runId,
        suite: opts.suite,
        build,
        started: nowIso(),
        status: "running",
        results: {},
        bugs: [],
        actor: opts.actor?.trim() || "qa",
      };
      if (opts.items && opts.items.length > 0) {
        record.items = [...opts.items];
      }

      board.testruns.push(record);
      return {
        text: `${runId} started suite=${opts.suite} build=${build} checkpoints=${checkpoints.join(",")}`,
        data: record,
      };
    },
    ctx.lockOptions,
  );
}

export async function testrunRecord(
  ctx: BoardEngineContext,
  opts: {
    runId: string;
    checkpoint: string;
    result: "pass" | "fail" | "skip";
    note?: string;
    bug?: string;
  },
): Promise<EngineResult<TestrunRecord>> {
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const tr = board.testruns.find(
        (t) => t.id.toLowerCase() === opts.runId.toLowerCase(),
      );
      if (!tr || tr.status !== "running") {
        throw new Error(`No running testrun "${opts.runId}"`);
      }
      const suiteCps = board.suites[tr.suite] ?? [];
      if (!suiteCps.includes(opts.checkpoint)) {
        throw new Error(
          `Checkpoint "${opts.checkpoint}" not in suite "${tr.suite}" (${suiteCps.join(", ")})`,
        );
      }

      tr.results[opts.checkpoint] =
        opts.result + (opts.note?.trim() ? `: ${opts.note.trim()}` : "");
      if (opts.bug?.trim()) {
        tr.bugs.push(opts.bug.trim());
      }

      return {
        text: `${tr.id} ${opts.checkpoint}=${opts.result}`,
        data: tr,
      };
    },
    ctx.lockOptions,
  );
}

export async function testrunStep(
  ctx: BoardEngineContext,
  opts: {
    runId: string;
    checkpoint: string;
    stepIndex: number | string;
    result: "pass" | "fail" | "skip";
    note?: string;
  },
): Promise<EngineResult<TestrunRecord>> {
  const idxKey = String(opts.stepIndex);
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const tr = board.testruns.find(
        (t) => t.id.toLowerCase() === opts.runId.toLowerCase(),
      );
      if (!tr || tr.status !== "running") {
        throw new Error(`No running testrun "${opts.runId}"`);
      }
      const suiteCps = board.suites[tr.suite] ?? [];
      if (!suiteCps.includes(opts.checkpoint)) {
        throw new Error(
          `Checkpoint "${opts.checkpoint}" not in suite "${tr.suite}"`,
        );
      }
      if (!tr.step_results) {
        tr.step_results = {};
      }
      if (!tr.step_results[opts.checkpoint]) {
        tr.step_results[opts.checkpoint] = {};
      }
      const cpSteps = tr.step_results[opts.checkpoint];
      if (cpSteps) {
        cpSteps[idxKey] =
          opts.result + (opts.note?.trim() ? `: ${opts.note.trim()}` : "");
      }
      return {
        text: `${tr.id} ${opts.checkpoint} step ${idxKey}=${opts.result}`,
        data: tr,
      };
    },
    ctx.lockOptions,
  );
}

export async function testrunClose(
  ctx: BoardEngineContext,
  opts: { runId: string },
): Promise<
  EngineResult<{
    testrun: TestrunRecord;
    missing: string[];
    failed: string[];
  }>
> {
  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      const tr = board.testruns.find(
        (t) => t.id.toLowerCase() === opts.runId.toLowerCase(),
      );
      if (!tr) {
        throw new Error(`Unknown testrun "${opts.runId}"`);
      }
      const cps = board.suites[tr.suite] ?? [];
      const missing = cps.filter((cp) => !(cp in tr.results));
      const failed = Object.entries(tr.results)
        .filter(([, val]) => !val.toLowerCase().startsWith("pass"))
        .map(([cp]) => cp);

      tr.status = missing.length === 0 && failed.length === 0 ? "passed" : "failed";
      tr.closed = nowIso();

      return {
        text: `${tr.id} ${tr.status} missing=${missing.join(",") || "-"} failed=${failed.join(",") || "-"} bugs=${tr.bugs.join(",") || "-"}`,
        data: { testrun: tr, missing, failed },
      };
    },
    ctx.lockOptions,
  );
}

export async function testrunList(
  ctx: BoardEngineContext,
  opts?: { limit?: number; suite?: string; status?: "running" | "passed" | "failed" },
): Promise<EngineResult<TestrunRecord[]>> {
  const board = await readBoard(ctx.project.boardPath);
  let runs = [...board.testruns];
  if (opts?.suite) {
    runs = runs.filter((r) => r.suite === opts.suite);
  }
  if (opts?.status) {
    runs = runs.filter((r) => r.status === opts.status);
  }
  const limit = opts?.limit ?? 15;
  const sliced = runs.slice(-limit);
  const text =
    sliced.length === 0
      ? "no testruns"
      : sliced
          .map(
            (r) =>
              `${r.id} [${r.status}] suite=${r.suite} build=${r.build} checkpoints=${Object.keys(r.results).join(",") || "-"}`,
          )
          .join("\n");

  return { text, data: sliced };
}

function readTeamBottleneckThreshold(
  teamManifest: ResolvedProject["teamManifest"],
): number | undefined {
  const proc = teamManifest?.process as
    | { projectDesign?: { bottleneckThreshold?: unknown } }
    | undefined;
  const raw = proc?.projectDesign?.bottleneckThreshold;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1
    ? Math.floor(raw)
    : undefined;
}

export async function boardCriticalPath(
  ctx: BoardEngineContext,
  opts?: CriticalPathOptions,
): Promise<EngineResult<BoardCriticalPathReport>> {
  const board = await readBoard(ctx.project.boardPath);
  const bottleneckThreshold =
    opts?.bottleneckThreshold ??
    readTeamBottleneckThreshold(ctx.project.teamManifest);
  const report = computeBoardCriticalPath(board, {
    sprint: opts?.sprint,
    includeDone: opts?.includeDone,
    bottleneckThreshold,
  });

  const pct = Math.round(report.evm.completionRatio * 100);
  const bottlenecks = report.items.filter((i) => i.isBottleneck);
  const lines: string[] = [
    `Critical Path (${report.sprint ?? "all"}): ${
      report.hasCycle
        ? "CYCLE DETECTED"
        : `${report.criticalPath.join(" -> ") || "none"} (${report.criticalRemainingPoints}p remaining / ${report.criticalPathLength}p planned)`
    }`,
    `EVM: planned=${report.evm.plannedPoints}p earned=${report.evm.earnedPoints}p in_progress=${report.evm.inProgressPoints}p remaining=${report.evm.remainingPoints}p (${pct}%, SPI=${report.evm.spi}, blocked_critical=${report.evm.blockedCriticalCount})`,
  ];

  if (report.hasCycle) {
    for (const cycle of report.cycles.slice(0, 10)) {
      lines.push(`Cycle: ${cycle.join(" -> ")}`);
    }
  }
  if (bottlenecks.length > 0) {
    lines.push(
      `Bottlenecks (>=${report.bottleneckThreshold} deps): ${bottlenecks
        .map((b) => `${b.id}(${b.downstreamCount})`)
        .join(", ")}`,
    );
  }
  if (report.ignoredDeps.length > 0) {
    lines.push(`Ignored external deps: ${report.ignoredDeps.join(", ")}`);
  }

  for (const item of report.items.slice(0, 30)) {
    const flags: string[] = [];
    if (item.isCritical) flags.push("CRITICAL");
    if (item.isBottleneck) flags.push("BOTTLENECK");
    const tag = flags.length > 0 ? ` [${flags.join(",")}]` : "";
    lines.push(
      `${item.id} [${item.state}] ${item.points}p rem=${item.remainingDuration}p ES=${item.ES} EF=${item.EF} LS=${item.LS} LF=${item.LF} float=${item.totalFloat}${tag}: ${item.title}`,
    );
  }

  return {
    text: lines.join("\n"),
    data: report,
  };
}

export type BoardFeatureAction =
  | "list"
  | "create"
  | "update"
  | "assign"
  | "unassign"
  | "archive";

export interface FeatureOpInput {
  action: BoardFeatureAction;
  feature?: string;
  title?: string;
  color?: FeatureColor;
  summary?: string;
  status?: FeatureStatus;
  itemId?: string;
  itemIds?: string[];
  actor?: string;
  sessionId?: string;
  ide?: IdeSource;
}

export interface BoardFeatureListEntry extends BoardFeature {
  counts: Record<BoardState, number>;
  total: number;
  sprints: string[];
}

export interface BoardFeatureListData {
  features: BoardFeatureListEntry[];
  unassignedCount: number;
}

function emptyStateCounts(): Record<BoardState, number> {
  const counts = {} as Record<BoardState, number>;
  for (const state of BOARD_STATES) {
    counts[state] = 0;
  }
  return counts;
}

function collectUniqueItemIds(opts: FeatureOpInput): string[] {
  const raw = [...(opts.itemIds ?? []), ...(opts.itemId ? [opts.itemId] : [])];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const low = trimmed.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(trimmed);
    }
  }
  return out;
}

export async function boardFeature(
  ctx: BoardEngineContext,
  opts: FeatureOpInput,
): Promise<EngineResult<unknown>> {
  const actor = opts.actor?.trim() || "orchestrator";

  if (opts.action === "list") {
    const board = await readBoard(ctx.project.boardPath);
    const featureMap = board.features ?? {};
    const statsBySlug = new Map<
      string,
      { counts: Record<BoardState, number>; total: number; sprints: Set<string> }
    >();
    for (const [slug, feature] of Object.entries(featureMap)) {
      if (!feature || isReservedFeatureSlug(slug)) continue;
      statsBySlug.set(slug, {
        counts: emptyStateCounts(),
        total: 0,
        sprints: new Set<string>(),
      });
    }

    let unassignedCount = 0;
    for (const item of board.items) {
      const slug = item.feature?.trim();
      const bucket = slug ? statsBySlug.get(slug) : undefined;
      if (!bucket) {
        unassignedCount += 1;
        continue;
      }
      bucket.counts[item.state] += 1;
      bucket.total += 1;
      if (item.sprint?.trim()) {
        bucket.sprints.add(item.sprint.trim());
      }
    }

    const features: BoardFeatureListEntry[] = Object.entries(featureMap)
      .filter(([slug, f]) => Boolean(f) && !isReservedFeatureSlug(slug))
      .map(([slug, f]) => {
        const stats = statsBySlug.get(slug) ?? {
          counts: emptyStateCounts(),
          total: 0,
          sprints: new Set<string>(),
        };
        return {
          ...f,
          counts: stats.counts,
          total: stats.total,
          sprints: [...stats.sprints].sort(),
        };
      });

    const lines: string[] = [
      `Features (${features.length}), unassigned items: ${unassignedCount}`,
    ];
    for (const f of features) {
      lines.push(
        `  ${f.slug} [${f.status}] (${f.color}) "${f.title}" — ${f.total} item(s) [done=${f.counts.done}, dev=${f.counts.dev}, test=${f.counts.test}, blocked=${f.counts.blocked}]`,
      );
    }

    const data: BoardFeatureListData = { features, unassignedCount };
    return { text: lines.join("\n"), data };
  }

  return withBoardLock(
    ctx.project.boardPath,
    (board) => {
      switch (opts.action) {
        case "create": {
          if (!opts.feature?.trim()) {
            throw new Error("board feature create requires feature slug");
          }
          const slug = normalizeFeatureSlug(opts.feature);
          if (board.features && Object.hasOwn(board.features, slug)) {
            throw new Error(`Feature "${slug}" already exists`);
          }
          const created = upsertFeature(board, slug, {
            title: opts.title,
            color: opts.color,
            summary: opts.summary,
            status: opts.status ?? "active",
          });
          recordFeatureSessionActivity(board, slug, {
            sessionId: opts.sessionId,
            ide: opts.ide,
            actor,
          });
          return {
            text: `created feature ${created.slug} (${created.color}): ${created.title}`,
            data: { feature: created },
          };
        }
        case "update": {
          if (!opts.feature?.trim()) {
            throw new Error("board feature update requires feature slug");
          }
          const slug = normalizeFeatureSlug(opts.feature);
          const feature =
            board.features && Object.hasOwn(board.features, slug)
              ? board.features[slug]
              : undefined;
          if (!feature) {
            throw new Error(`Feature "${slug}" does not exist`);
          }
          if (opts.title !== undefined) {
            const trimmedTitle = opts.title.trim();
            if (!trimmedTitle) {
              throw new Error("Feature title must not be empty");
            }
            feature.title = trimmedTitle;
          }
          if (opts.color !== undefined) {
            feature.color = FeatureColorSchema.parse(opts.color);
          }
          if (opts.status !== undefined) {
            feature.status = FeatureStatusSchema.parse(opts.status);
          }
          if (opts.summary !== undefined) {
            const trimmedSummary = opts.summary.trim();
            if (trimmedSummary) {
              feature.summary = trimmedSummary;
            } else {
              delete feature.summary;
            }
          }
          recordFeatureSessionActivity(board, slug, {
            sessionId: opts.sessionId,
            ide: opts.ide,
            actor,
          });
          return {
            text: `updated feature ${feature.slug} [${feature.status}] (${feature.color}): ${feature.title}`,
            data: { feature },
          };
        }
        case "assign": {
          if (!opts.feature?.trim()) {
            throw new Error("board feature assign requires feature slug");
          }
          const targetIds = collectUniqueItemIds(opts);
          if (targetIds.length === 0) {
            throw new Error(
              "board feature assign requires itemId or itemIds",
            );
          }
          // Resolve all items before mutating so missing IDs fail atomically.
          const resolvedItems = targetIds.map((id) => findItem(board, id));
          const slug = normalizeFeatureSlug(opts.feature);
          const feature = upsertFeature(board, slug, {
            title: opts.title,
            color: opts.color,
            summary: opts.summary,
            status: opts.status,
          });
          for (const item of resolvedItems) {
            item.feature = slug;
          }
          recordFeatureSessionActivity(board, slug, {
            sessionId: opts.sessionId,
            ide: opts.ide,
            actor,
          });
          const assignedIds = resolvedItems.map((i) => i.id);
          return {
            text: `assigned ${assignedIds.join(", ")} -> feature ${slug}`,
            data: { feature, itemIds: assignedIds },
          };
        }
        case "unassign": {
          const targetIds = collectUniqueItemIds(opts);
          if (targetIds.length === 0) {
            throw new Error(
              "board feature unassign requires itemId or itemIds",
            );
          }
          // Resolve all items before mutating so missing IDs fail atomically.
          const resolvedItems = targetIds.map((id) => findItem(board, id));
          const touchedSlugs = new Set<string>();
          for (const item of resolvedItems) {
            if (item.feature) {
              touchedSlugs.add(item.feature);
            }
            delete item.feature;
          }
          for (const slug of touchedSlugs) {
            recordFeatureSessionActivity(board, slug, {
              sessionId: opts.sessionId,
              ide: opts.ide,
              actor,
            });
          }
          const unassignedIds = resolvedItems.map((i) => i.id);
          return {
            text: `unassigned ${unassignedIds.join(", ")}`,
            data: { itemIds: unassignedIds },
          };
        }
        case "archive": {
          if (!opts.feature?.trim()) {
            throw new Error("board feature archive requires feature slug");
          }
          const slug = normalizeFeatureSlug(opts.feature);
          const feature =
            board.features && Object.hasOwn(board.features, slug)
              ? board.features[slug]
              : undefined;
          if (!feature) {
            throw new Error(`Feature "${slug}" does not exist`);
          }
          feature.status = "archived";
          recordFeatureSessionActivity(board, slug, {
            sessionId: opts.sessionId,
            ide: opts.ide,
            actor,
          });
          const unfinishedCount = board.items.filter(
            (it) => it.feature === slug && it.state !== "done",
          ).length;
          const warnings =
            unfinishedCount > 0
              ? [
                  `Feature "${slug}" archived with ${unfinishedCount} unfinished item(s) preserved.`,
                ]
              : [];
          const baseText = `archived feature ${slug} (unfinished items: ${unfinishedCount})`;
          return {
            text:
              warnings.length > 0 ? `${baseText}\n[WARNING] ${warnings[0]}` : baseText,
            data: { feature, unfinishedCount },
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        default:
          throw new Error(`Unknown board feature action: ${String(opts.action)}`);
      }
    },
    ctx.lockOptions,
  );
}
