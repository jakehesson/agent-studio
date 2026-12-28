import type {
  BoardColumnGroup,
  BoardColumnPreset,
  BoardFeature,
  BoardItem,
  BoardLeafColumn,
  BoardState,
  BugSeverity,
  EmbedScope,
  FeatureActiveSession,
  FeatureColor,
  FeatureSessionRef,
} from "../types.js";
import { escHtml } from "../utils.js";

export const SWIMLANE_DONE_COMPACT_LIMIT = 3;
export const KANBAN_DONE_COMPACT_LIMIT = 8;
export const UNASSIGNED_FEATURE_SLUG = "__unassigned__";

export function ownGet<T>(
  record: Record<string, T> | null | undefined,
  key: string | null | undefined
): T | undefined {
  if (!record || typeof record !== "object" || !key) return undefined;
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export type BoardViewMode = "swimlanes" | "kanban" | "list";
export type GroupingMode = "nested" | "sublanes";

export const BOARD_STORAGE_KEYS = {
  viewMode: "agent-studio.board.viewMode",
  groupingMode: "as.board.groupingMode",
  columnPreset: "agent-studio.board.columnPreset",
  headerCompact: "agent-studio.board.headerCompact",
  collapsedLanesPrefix: "agent-studio.board.collapsedLanes.",
  expandedStoriesPrefix: "as.board.expandedStories.",
  collapsedSublanesPrefix: "as.board.collapsedSublanes.",
} as const;

export interface FeatureColorTokenSet {
  key: FeatureColor | "slate";
  color: string;
  fg: string;
  tint: string;
  card: string;
}

const ASSIGNABLE_COLOR_ORDER: readonly FeatureColor[] = [
  "emerald",
  "cobalt",
  "coral",
  "violet",
  "amber",
  "teal",
  "indigo",
  "rose",
] as const;

export const FEATURE_COLOR_TOKENS: Record<FeatureColor | "slate", FeatureColorTokenSet> = {
  emerald: {
    key: "emerald",
    color: "var(--feat-emerald)",
    fg: "var(--feat-emerald-fg)",
    tint: "var(--feat-emerald-tint)",
    card: "var(--feat-emerald-card)",
  },
  cobalt: {
    key: "cobalt",
    color: "var(--feat-cobalt)",
    fg: "var(--feat-cobalt-fg)",
    tint: "var(--feat-cobalt-tint)",
    card: "var(--feat-cobalt-card)",
  },
  coral: {
    key: "coral",
    color: "var(--feat-coral)",
    fg: "var(--feat-coral-fg)",
    tint: "var(--feat-coral-tint)",
    card: "var(--feat-coral-card)",
  },
  violet: {
    key: "violet",
    color: "var(--feat-violet)",
    fg: "var(--feat-violet-fg)",
    tint: "var(--feat-violet-tint)",
    card: "var(--feat-violet-card)",
  },
  amber: {
    key: "amber",
    color: "var(--feat-amber)",
    fg: "var(--feat-amber-fg)",
    tint: "var(--feat-amber-tint)",
    card: "var(--feat-amber-card)",
  },
  teal: {
    key: "teal",
    color: "var(--feat-teal)",
    fg: "var(--feat-teal-fg)",
    tint: "var(--feat-teal-tint)",
    card: "var(--feat-teal-card)",
  },
  indigo: {
    key: "indigo",
    color: "var(--feat-indigo)",
    fg: "var(--feat-indigo-fg)",
    tint: "var(--feat-indigo-tint)",
    card: "var(--feat-indigo-card)",
  },
  rose: {
    key: "rose",
    color: "var(--feat-rose)",
    fg: "var(--feat-rose-fg)",
    tint: "var(--feat-rose-tint)",
    card: "var(--feat-rose-card)",
  },
  slate: {
    key: "slate",
    color: "var(--feat-slate)",
    fg: "var(--feat-slate-fg)",
    tint: "var(--feat-slate-tint)",
    card: "var(--feat-slate-card)",
  },
};

export function resolveFeatureColorTokens(color?: string | null): FeatureColorTokenSet {
  return ownGet(FEATURE_COLOR_TOKENS, color) ?? FEATURE_COLOR_TOKENS.slate;
}

export function pickDeterministicFallbackColor(slug: string): FeatureColor {
  let hash = 2166136261;
  for (let i = 0; i < slug.length; i++) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % ASSIGNABLE_COLOR_ORDER.length;
  return ASSIGNABLE_COLOR_ORDER[idx] ?? "emerald";
}

export function deriveFallbackFeatureTitle(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join(" ") || slug;
}

const DOT_TOKEN_MAP: Record<string, string> = {
  idle: "var(--status-idle-dot)",
  wait: "var(--status-wait-dot)",
  ready: "var(--status-wait-dot)",
  think: "var(--status-think-dot)",
  design: "var(--status-think-dot)",
  dev: "var(--board-dev-dot)",
  work: "var(--status-work-dot)",
  test: "var(--status-work-dot)",
  err: "var(--status-err-dot)",
  blocked: "var(--status-err-dot)",
  live: "var(--status-live-dot)",
  done: "var(--status-live-dot)",
  "var(--status-idle-dot)": "var(--status-idle-dot)",
  "var(--status-wait-dot)": "var(--status-wait-dot)",
  "var(--status-think-dot)": "var(--status-think-dot)",
  "var(--board-dev-dot)": "var(--board-dev-dot)",
  "var(--status-work-dot)": "var(--status-work-dot)",
  "var(--status-err-dot)": "var(--status-err-dot)",
  "var(--status-live-dot)": "var(--status-live-dot)",
};

export function validateColumnDotColor(
  dot?: string | null,
  states?: readonly BoardState[]
): string {
  if (typeof dot === "string") {
    const trimmed = dot.trim();
    if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) {
      return trimmed;
    }
    const mapped = ownGet(DOT_TOKEN_MAP, trimmed);
    if (mapped) return mapped;
  }
  const primary = states?.[0];
  const primaryMapped = primary ? ownGet(DOT_TOKEN_MAP, primary) : undefined;
  if (primaryMapped) {
    return primaryMapped;
  }
  return "var(--status-idle-dot)";
}

export const BUILTIN_COLUMN_PRESETS: readonly BoardColumnPreset[] = [
  {
    id: "grouped",
    label: "Grouped (Backlog · In Progress · Done)",
    description: "Groups Design, Dev, and Test under In Progress with Backlog/Ready combined.",
    showBacklogByDefault: true,
    columns: [
      {
        id: "backlog",
        label: "Backlog",
        dot: "var(--status-idle-dot)",
        states: ["backlog", "ready"],
      },
      {
        id: "in-progress",
        label: "In Progress",
        children: [
          {
            id: "plan",
            label: "Plan",
            dot: "var(--status-think-dot)",
            states: ["design"],
          },
          {
            id: "dev",
            label: "Dev",
            dot: "var(--board-dev-dot)",
            states: ["dev"],
          },
          {
            id: "test",
            label: "Test",
            dot: "var(--status-work-dot)",
            states: ["test"],
          },
        ],
      },
      {
        id: "done",
        label: "Done",
        dot: "var(--status-live-dot)",
        states: ["done"],
      },
    ],
  },
  {
    id: "classic",
    label: "Classic (7 Columns)",
    description: "Seven flat columns for each canonical board state.",
    showBacklogByDefault: false,
    columns: [
      { id: "backlog", label: "Backlog", dot: "var(--status-idle-dot)", states: ["backlog"] },
      { id: "ready", label: "Ready", dot: "var(--status-wait-dot)", states: ["ready"] },
      { id: "design", label: "Design", dot: "var(--status-think-dot)", states: ["design"] },
      { id: "dev", label: "Dev", dot: "var(--board-dev-dot)", states: ["dev"] },
      { id: "test", label: "Test", dot: "var(--status-work-dot)", states: ["test"] },
      { id: "blocked", label: "Blocked", dot: "var(--status-err-dot)", states: ["blocked"] },
      { id: "done", label: "Done", dot: "var(--status-live-dot)", states: ["done"] },
    ],
  },
];

export function resolveClientColumnPresets(
  apiPresets?: readonly BoardColumnPreset[] | null
): BoardColumnPreset[] {
  if (!Array.isArray(apiPresets) || apiPresets.length === 0) {
    return BUILTIN_COLUMN_PRESETS.slice();
  }
  const ordered: BoardColumnPreset[] = [];
  const seen = new Set<string>();
  for (const b of BUILTIN_COLUMN_PRESETS) {
    ordered.push(b);
    seen.add(b.id.toLowerCase());
  }
  for (const p of apiPresets) {
    const cleanId = typeof p?.id === "string" ? p.id.trim().toLowerCase() : "";
    if (
      p &&
      cleanId &&
      !seen.has(cleanId) &&
      Array.isArray(p.columns) &&
      p.columns.length > 0
    ) {
      ordered.push(p);
      seen.add(cleanId);
    }
  }
  return ordered;
}

export function isColumnGroup(entry: BoardColumnGroup | BoardLeafColumn): entry is BoardColumnGroup {
  return "children" in entry && Array.isArray(entry.children);
}

export function flattenPresetLeaves(preset: BoardColumnPreset): BoardLeafColumn[] {
  const out: BoardLeafColumn[] = [];
  for (const entry of preset.columns) {
    if (isColumnGroup(entry)) {
      for (const child of entry.children) {
        out.push(child);
      }
    } else {
      out.push(entry);
    }
  }
  return out;
}

export interface NormalizedPresetGroup {
  id: string;
  label: string;
  themeClass: string;
  isFlat: boolean;
  leaves: BoardLeafColumn[];
}

export interface PresetLayoutPlan {
  preset: BoardColumnPreset;
  groups: NormalizedPresetGroup[];
  leaves: BoardLeafColumn[];
  gridTemplate: string;
  minWidth: number;
  colGap: string;
  inlineBlocked: boolean;
}

function getPresetGroupTheme(id: string, leaves: readonly BoardLeafColumn[]): string {
  const lower = id.toLowerCase();
  if (lower === "in-progress" || lower === "in_progress") return "is-in-progress";
  if (lower === "discovery") return "is-discovery";
  if (lower === "delivery") return "is-delivery";
  if (leaves.length === 1 && leaves[0]?.states.length === 1 && leaves[0].states[0] === "blocked") {
    return "is-blocked-col";
  }
  return "";
}

export function getEffectivePresetGroups(preset: BoardColumnPreset): PresetLayoutPlan {
  const hasAnyMultiLeafGroup = preset.columns.some(
    (entry) => isColumnGroup(entry) && entry.children.length > 0
  );
  const leaves = flattenPresetLeaves(preset);
  const inlineBlocked = !leaves.some((leaf) => leaf.states.includes("blocked"));

  const groups: NormalizedPresetGroup[] = preset.columns.map((entry) => {
    if (isColumnGroup(entry)) {
      return {
        id: entry.id,
        label: entry.label,
        themeClass: getPresetGroupTheme(entry.id, entry.children),
        isFlat: false,
        leaves: entry.children,
      };
    }
    return {
      id: `${entry.id}_grp`,
      label: entry.label,
      themeClass: getPresetGroupTheme(entry.id, [entry]),
      isFlat: !hasAnyMultiLeafGroup,
      leaves: [entry],
    };
  });

  let gridTemplate: string;
  let minWidth: number;
  let colGap: string;

  if (!hasAnyMultiLeafGroup) {
    const colCount = Math.max(1, groups.length);
    gridTemplate = `repeat(${colCount}, minmax(142px, 1fr))`;
    minWidth = Math.max(640, colCount * 155);
    colGap = "var(--classic-gap)";
  } else {
    gridTemplate = groups
      .map((grp) => {
        const count = Math.max(1, grp.leaves.length);
        const minPx = count === 1 ? 148 : count * 146;
        const frWeight = count === 1 ? "1fr" : `${(count * 1.08).toFixed(2)}fr`;
        return `minmax(${minPx}px, ${frWeight})`;
      })
      .join(" ");
    minWidth = Math.max(760, leaves.length * 172);
    colGap = "var(--parent-gap)";
  }

  return {
    preset,
    groups,
    leaves,
    gridTemplate,
    minWidth,
    colGap,
    inlineBlocked,
  };
}

export function resolveItemColumnId(
  item: Pick<BoardItem, "state" | "blocked_from">,
  preset: BoardColumnPreset
): string {
  const leaves = flattenPresetLeaves(preset);
  if (leaves.length === 0) return "backlog";

  const stateToLeafId = new Map<BoardState, string>();
  for (const leaf of leaves) {
    for (const st of leaf.states) {
      if (!stateToLeafId.has(st)) {
        stateToLeafId.set(st, leaf.id);
      }
    }
  }

  if (item.state !== "blocked" && stateToLeafId.has(item.state)) {
    return stateToLeafId.get(item.state)!;
  }

  if (item.state === "blocked") {
    const directBlocked = stateToLeafId.get("blocked");
    if (directBlocked) return directBlocked;
    if (
      item.blocked_from &&
      item.blocked_from !== "blocked" &&
      stateToLeafId.has(item.blocked_from)
    ) {
      return stateToLeafId.get(item.blocked_from)!;
    }
    return (
      stateToLeafId.get("ready") ??
      stateToLeafId.get("dev") ??
      stateToLeafId.get("backlog") ??
      leaves[0]!.id
    );
  }

  return item.state === "done" ? leaves[leaves.length - 1]!.id : leaves[0]!.id;
}

const STATE_LABELS: Record<BoardState, string> = {
  backlog: "Backlog",
  ready: "Ready",
  design: "Plan",
  dev: "Dev",
  test: "Test",
  blocked: "Blocked",
  done: "Done",
};

export function formatStateLabel(state: BoardState | null | undefined): string {
  if (!state) return "Dev";
  return ownGet(STATE_LABELS, state) ?? String(state);
}

/* ---------- Safe LocalStorage Persistence (try/catch for MCP App / sandboxed iframes) ---------- */

export function readStoredValue(key: string): string | null {
  try {
    if (typeof localStorage === "undefined" || !localStorage) return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStoredValue(key: string, value: string): void {
  try {
    if (typeof localStorage === "undefined" || !localStorage) return;
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or sandbox security errors
  }
}

export function readStoredViewMode(): BoardViewMode {
  const raw = readStoredValue(BOARD_STORAGE_KEYS.viewMode);
  if (raw === "kanban" || raw === "list" || raw === "swimlanes") return raw;
  return "swimlanes";
}

export function writeStoredViewMode(mode: BoardViewMode): void {
  writeStoredValue(BOARD_STORAGE_KEYS.viewMode, mode);
}

export function readStoredColumnPreset(): string | null {
  const raw = readStoredValue(BOARD_STORAGE_KEYS.columnPreset)?.trim();
  return raw ? raw : null;
}

export function writeStoredColumnPreset(presetId: string): void {
  writeStoredValue(BOARD_STORAGE_KEYS.columnPreset, presetId);
}

export function readStoredHeaderCompactPref(): boolean | null {
  const raw = readStoredValue(BOARD_STORAGE_KEYS.headerCompact);
  if (raw === "1") return true;
  if (raw === "0") return false;
  return null;
}

export function readStoredHeaderCompact(): boolean {
  return readStoredHeaderCompactPref() === true;
}

export function writeStoredHeaderCompact(compact: boolean): void {
  writeStoredValue(BOARD_STORAGE_KEYS.headerCompact, compact ? "1" : "0");
}

export function readStoredCollapsedLanes(projectId: string): {
  known: boolean;
  slugs: Set<string>;
} {
  if (!projectId) return { known: false, slugs: new Set() };
  const raw = readStoredValue(`${BOARD_STORAGE_KEYS.collapsedLanesPrefix}${projectId}`);
  if (raw === null) return { known: false, slugs: new Set() };
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return {
        known: true,
        slugs: new Set(parsed.filter((s): s is string => typeof s === "string" && s.length > 0)),
      };
    }
  } catch {
    // Ignore malformed JSON
  }
  return { known: false, slugs: new Set() };
}

export function writeStoredCollapsedLanes(projectId: string, slugs: Iterable<string>): void {
  if (!projectId) return;
  try {
    const arr = Array.from(new Set(slugs)).sort();
    writeStoredValue(
      `${BOARD_STORAGE_KEYS.collapsedLanesPrefix}${projectId}`,
      JSON.stringify(arr)
    );
  } catch {
    // Ignore storage failures
  }
}

export function readStoredGroupingMode(): GroupingMode {
  const raw = readStoredValue(BOARD_STORAGE_KEYS.groupingMode);
  if (raw === "sublanes" || raw === "nested") return raw;
  return "nested";
}

export function writeStoredGroupingMode(mode: GroupingMode): void {
  writeStoredValue(BOARD_STORAGE_KEYS.groupingMode, mode);
}

function readStoredIdSet(prefix: string, projectId: string): { known: boolean; ids: Set<string> } {
  if (!projectId) return { known: false, ids: new Set() };
  const raw = readStoredValue(`${prefix}${projectId}`);
  if (raw === null) return { known: false, ids: new Set() };
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return {
        known: true,
        ids: new Set(parsed.filter((s): s is string => typeof s === "string" && s.length > 0)),
      };
    }
  } catch {
    // Ignore malformed JSON
  }
  return { known: false, ids: new Set() };
}

function writeStoredIdSet(prefix: string, projectId: string, ids: Iterable<string>): void {
  if (!projectId) return;
  try {
    const arr = Array.from(new Set(ids)).sort();
    writeStoredValue(`${prefix}${projectId}`, JSON.stringify(arr));
  } catch {
    // Ignore storage failures
  }
}

export function readStoredExpandedStories(projectId: string): {
  known: boolean;
  ids: Set<string>;
} {
  return readStoredIdSet(BOARD_STORAGE_KEYS.expandedStoriesPrefix, projectId);
}

export function writeStoredExpandedStories(projectId: string, ids: Iterable<string>): void {
  writeStoredIdSet(BOARD_STORAGE_KEYS.expandedStoriesPrefix, projectId, ids);
}

export function readStoredCollapsedSublanes(projectId: string): {
  known: boolean;
  ids: Set<string>;
} {
  return readStoredIdSet(BOARD_STORAGE_KEYS.collapsedSublanesPrefix, projectId);
}

export function writeStoredCollapsedSublanes(projectId: string, ids: Iterable<string>): void {
  writeStoredIdSet(BOARD_STORAGE_KEYS.collapsedSublanesPrefix, projectId, ids);
}

/* ---------- Work-Item Hierarchy Engine & ADO Type Icons (Zero-Arrow Grouping) ---------- */

const BUG_SEVERITY_RANK: Record<string, number> = {
  S1: 0,
  S2: 1,
  S3: 2,
  S4: 3,
};

const CHILD_STATE_PRIORITY: Record<BoardState, number> = {
  blocked: 0,
  test: 1,
  dev: 2,
  design: 3,
  ready: 4,
  backlog: 5,
  done: 6,
};

export interface ChildSummary {
  total: number;
  done: number;
  tasksTotal: number;
  tasksDone: number;
  openBugs: number;
  topBugSeverity: BugSeverity | null;
  spikesTotal: number;
}

export interface WorkItemHierarchy {
  itemById: Map<string, BoardItem>;
  effectiveParentById: Map<string, string | null>;
  topLevelItems: BoardItem[];
  childrenByParentId: Map<string, BoardItem[]>;
}

function resolveCanonicalItemId(
  rawId: string,
  itemById: ReadonlyMap<string, Pick<BoardItem, "id" | "parent_id" | "split_from">>,
  lowerToCanonical?: ReadonlyMap<string, string>
): string | null {
  if (!rawId) return null;
  const exact = itemById.get(rawId);
  if (exact) return exact.id;
  const needle = rawId.toLowerCase();
  if (lowerToCanonical) {
    return lowerToCanonical.get(needle) ?? null;
  }
  for (const candidate of itemById.values()) {
    if (candidate.id.toLowerCase() === needle) {
      return candidate.id;
    }
  }
  return null;
}

export function resolveEffectiveParentId(
  item: Pick<BoardItem, "id" | "parent_id" | "split_from"> | null | undefined,
  itemById: ReadonlyMap<string, Pick<BoardItem, "id" | "parent_id" | "split_from">>,
  lowerToCanonical?: ReadonlyMap<string, string>
): string | null {
  if (!item) return null;
  const rawParent =
    (typeof item.parent_id === "string" ? item.parent_id.trim() : "") ||
    (typeof item.split_from === "string" ? item.split_from.trim() : "");
  const firstParentId = resolveCanonicalItemId(rawParent, itemById, lowerToCanonical);
  if (!firstParentId || firstParentId.toLowerCase() === item.id.toLowerCase()) {
    return null;
  }

  // Guard against direct or indirect cycles using visited Set
  const visited = new Set<string>([item.id.toLowerCase()]);
  let curId: string | null = firstParentId;
  while (curId) {
    const curLower = curId.toLowerCase();
    if (visited.has(curLower)) {
      return null;
    }
    visited.add(curLower);
    const cur = itemById.get(curId);
    if (!cur) break;
    const nextRaw =
      (typeof cur.parent_id === "string" ? cur.parent_id.trim() : "") ||
      (typeof cur.split_from === "string" ? cur.split_from.trim() : "");
    const nextCanonical = resolveCanonicalItemId(nextRaw, itemById, lowerToCanonical);
    curId =
      nextCanonical && nextCanonical.toLowerCase() !== cur.id.toLowerCase()
        ? nextCanonical
        : null;
  }

  return firstParentId;
}

export function computeChildSummary(children: readonly BoardItem[]): ChildSummary {
  let done = 0;
  let tasksTotal = 0;
  let tasksDone = 0;
  let openBugs = 0;
  let topBugSeverity: BugSeverity | null = null;
  let topBugRank = 99;
  let spikesTotal = 0;

  for (const child of children) {
    const isDone = child.state === "done";
    if (isDone) done += 1;
    if (child.type === "task") {
      tasksTotal += 1;
      if (isDone) tasksDone += 1;
    } else if (child.type === "bug" && !isDone) {
      openBugs += 1;
      if (child.severity) {
        const sevRank = ownGet(BUG_SEVERITY_RANK, child.severity) ?? 99;
        if (sevRank < topBugRank) {
          topBugRank = sevRank;
          topBugSeverity = child.severity;
        }
      }
    } else if (child.type === "spike") {
      spikesTotal += 1;
    }
  }

  return {
    total: children.length,
    done,
    tasksTotal,
    tasksDone,
    openBugs,
    topBugSeverity,
    spikesTotal,
  };
}

function compareHierarchyChild(a: BoardItem, b: BoardItem): number {
  const rankOf = (it: BoardItem): number => {
    if (it.state === "done") return 3;
    if (it.type === "bug") return 0;
    if (it.type === "spike") return 1;
    return 2;
  };
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra !== rb) return ra - rb;

  if (ra === 0) {
    const sa = a.severity ? ownGet(BUG_SEVERITY_RANK, a.severity) ?? 9 : 9;
    const sb = b.severity ? ownGet(BUG_SEVERITY_RANK, b.severity) ?? 9 : 9;
    if (sa !== sb) return sa - sb;
  }

  const pa = ownGet(CHILD_STATE_PRIORITY, a.state) ?? 5;
  const pb = ownGet(CHILD_STATE_PRIORITY, b.state) ?? 5;
  if (pa !== pb) return pa - pb;

  return a.id.localeCompare(b.id);
}

export function buildWorkItemHierarchy(items: readonly BoardItem[]): WorkItemHierarchy {
  const itemById = new Map<string, BoardItem>();
  const lowerToCanonical = new Map<string, string>();
  for (const it of items) {
    if (it?.id) {
      itemById.set(it.id, it);
      const lower = it.id.toLowerCase();
      if (!lowerToCanonical.has(lower)) {
        lowerToCanonical.set(lower, it.id);
      }
    }
  }

  const effectiveParentById = new Map<string, string | null>();
  const topLevelItems: BoardItem[] = [];
  const childrenByParentId = new Map<string, BoardItem[]>();

  for (const it of items) {
    const pid = resolveEffectiveParentId(it, itemById, lowerToCanonical);
    effectiveParentById.set(it.id, pid);
    if (pid) {
      const bucket = childrenByParentId.get(pid);
      if (bucket) bucket.push(it);
      else childrenByParentId.set(pid, [it]);
    } else {
      topLevelItems.push(it);
    }
  }

  for (const kids of childrenByParentId.values()) {
    kids.sort(compareHierarchyChild);
  }

  return {
    itemById,
    effectiveParentById,
    topLevelItems,
    childrenByParentId,
  };
}

export const WORK_ITEM_TYPE_ICONS: Record<BoardItem["type"], string> = {
  story:
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.2h8a1 1 0 0 1 1 1v10.6l-5-3-5 3V3.2a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="1.5" fill="currentColor" fill-opacity="0.16" stroke-linejoin="round"/></svg>',
  task:
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.5" fill="currentColor" fill-opacity="0.12"/><path d="M5.4 8.2l1.8 1.8 3.5-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  bug:
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><ellipse cx="8" cy="9.2" rx="3.3" ry="3.9" stroke="currentColor" stroke-width="1.4" fill="currentColor" fill-opacity="0.14"/><path d="M6.2 5.4a1.8 1.8 0 0 1 3.6 0M8 5.4v7.5M3 7.4l2 1M13 7.4l-2 1M2.7 10.6l2-.4M13.3 10.6l-2-.4M5.4 3.4l1 1.2M10.6 3.4l-1 1.2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
  spike:
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.1 1.8L3.7 8.9h4.1l-1 5.3 5.5-7.1H8.2l.9-5.3z" stroke="currentColor" stroke-width="1.4" fill="currentColor" fill-opacity="0.18" stroke-linejoin="round"/></svg>',
};

export function renderWorkItemTypeIconHtml(type: BoardItem["type"] | string): string {
  const key = ownGet(WORK_ITEM_TYPE_ICONS, type) ? (type as BoardItem["type"]) : "task";
  return `<span class="type-ico type-ico-${key}" aria-hidden="true">${WORK_ITEM_TYPE_ICONS[key]}</span>`;
}

export function renderStateGlyphHtml(state: BoardState): string {
  if (state === "done") {
    return `<span class="child-state-glyph glyph-done" title="Done" aria-hidden="true">&#10003;</span>`;
  }
  if (state === "dev") {
    return `<span class="child-state-glyph glyph-dev" title="Dev" aria-hidden="true">&#9679;</span>`;
  }
  if (state === "test") {
    return `<span class="child-state-glyph glyph-test" title="Test" aria-hidden="true">&#9680;</span>`;
  }
  if (state === "design") {
    return `<span class="child-state-glyph glyph-design" title="Plan" aria-hidden="true">&#9678;</span>`;
  }
  if (state === "blocked") {
    return `<span class="child-state-glyph glyph-blocked" title="Blocked" aria-hidden="true">&#9940;</span>`;
  }
  return `<span class="child-state-glyph glyph-idle" title="${escHtml(formatStateLabel(state))}" aria-hidden="true">&#9675;</span>`;
}

export function stateBadgeClass(state: BoardState): string {
  if (state === "done") return "b-done";
  if (state === "blocked") return "b-blocked";
  if (state === "test") return "b-qa";
  if (state === "dev") return "b-dev";
  if (state === "design") return "b-design";
  if (state === "ready") return "b-ready";
  return "b-idle";
}

export function renderChildSummaryPillsHtml(
  summary: ChildSummary,
  totalBugs: number
): string {
  const pills: string[] = [];
  if (summary.tasksTotal > 0) {
    pills.push(
      `<span class="pbi-count-pill pbi-count-task">&#9745; ${summary.tasksDone}/${summary.tasksTotal} Task${summary.tasksTotal === 1 ? "" : "s"}</span>`
    );
  }
  if (totalBugs > 0) {
    const label =
      summary.openBugs > 0
        ? `${summary.topBugSeverity ? `${summary.topBugSeverity} ` : ""}${summary.openBugs} Bug${summary.openBugs === 1 ? "" : "s"}`
        : `${totalBugs} Bug done`;
    pills.push(`<span class="pbi-count-pill pbi-count-bug">${escHtml(label)}</span>`);
  }
  if (summary.spikesTotal > 0) {
    pills.push(
      `<span class="pbi-count-pill pbi-count-spike">&#9889; ${summary.spikesTotal} Spike${summary.spikesTotal === 1 ? "" : "s"}</span>`
    );
  }
  if (pills.length === 0 && summary.total > 0) {
    pills.push(
      `<span class="pbi-count-pill pbi-count-task">${summary.done}/${summary.total} Children</span>`
    );
  }
  return pills.join("");
}

/* ---------- Session Merging, Relative Age & Smart Feature Swimlanes ---------- */

export interface MergedFeatureSession {
  sessionId: string;
  ide: string;
  actor?: string;
  title?: string;
  isLive: boolean;
  isWaiting?: boolean;
  lastSeenAt?: string;
  lastSeenMs: number;
}

export type LaneVisualStatus = "active" | "blocked" | "planned" | "completed" | "archived" | "general";

export interface FeatureLaneMeta {
  slug: string;
  isUnassigned: boolean;
  title: string;
  summary?: string;
  colors: FeatureColorTokenSet;
  status: LaneVisualStatus;
  statusLabel: string;
  orderRank: number;
  autoCollapseByDefault: boolean;
  items: BoardItem[];
  totalCount: number;
  doneCount: number;
  totalPts: number;
  donePts: number;
  pct: number;
  hasBlocked: boolean;
  sessions: MergedFeatureSession[];
  liveCount: number;
  lastActiveMs: number;
  otherSprintCount: number;
  otherSprintBreakdown: Array<{ sprint: string; count: number }>;
  otherSprintHint: string;
}

export function formatRelativeAge(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "Recent";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Recent";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 30) return `${diffDay}d ago`;
  return `${Math.floor(diffDay / 30)}mo ago`;
}

export function mergeFeatureSessions(
  feature: BoardFeature | null | undefined,
  activeSessions: readonly FeatureActiveSession[] | undefined,
  embedScope: Pick<EmbedScope, "embedMode" | "lockedIde">
): MergedFeatureSession[] {
  const byId = new Map<string, MergedFeatureSession>();

  const isAllowedIde = (ide?: string | null): boolean => {
    if (!embedScope.embedMode) return true;
    const clean = typeof ide === "string" ? ide.trim() : "";
    if (!clean || clean === "unknown" || !embedScope.lockedIde) return false;
    return clean === embedScope.lockedIde;
  };

  for (const active of activeSessions ?? []) {
    if (!active.sessionId || !isAllowedIde(active.ide)) continue;
    const ms = active.updatedAt ? Date.parse(active.updatedAt) : 0;
    byId.set(active.sessionId, {
      sessionId: active.sessionId,
      ide: active.ide,
      title: active.title,
      isLive: Boolean(active.isLive),
      isWaiting: Boolean(active.isWaiting),
      lastSeenAt: active.updatedAt,
      lastSeenMs: Number.isFinite(ms) ? ms : 0,
    });
  }

  const refs: FeatureSessionRef[] = Array.isArray(feature?.sessions) ? feature.sessions : [];
  for (const ref of refs) {
    if (!ref.session_id || !isAllowedIde(ref.ide)) continue;
    const ms = ref.last_seen_at ? Date.parse(ref.last_seen_at) : 0;
    const existing = byId.get(ref.session_id);
    if (existing) {
      if (!existing.actor && ref.actor) existing.actor = ref.actor;
      if ((!existing.ide || existing.ide === "unknown") && ref.ide) existing.ide = ref.ide;
      if (Number.isFinite(ms) && ms > existing.lastSeenMs) {
        existing.lastSeenMs = ms;
        existing.lastSeenAt = ref.last_seen_at;
      }
    } else {
      byId.set(ref.session_id, {
        sessionId: ref.session_id,
        ide: ref.ide || (embedScope.lockedIde ?? "antigravity"),
        actor: ref.actor,
        isLive: false,
        lastSeenAt: ref.last_seen_at,
        lastSeenMs: Number.isFinite(ms) ? ms : 0,
      });
    }
  }

  if (!embedScope.embedMode && feature?.last_session_id && !byId.has(feature.last_session_id)) {
    const ms = feature.last_active_at ? Date.parse(feature.last_active_at) : 0;
    byId.set(feature.last_session_id, {
      sessionId: feature.last_session_id,
      ide: embedScope.lockedIde ?? "antigravity",
      isLive: false,
      lastSeenAt: feature.last_active_at ?? undefined,
      lastSeenMs: Number.isFinite(ms) ? ms : 0,
    });
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return b.lastSeenMs - a.lastSeenMs || a.sessionId.localeCompare(b.sessionId);
  });
}

export interface BuildFeatureSwimlanesOptions {
  allItems: readonly BoardItem[];
  filteredItems: readonly BoardItem[];
  featuresMap?: Record<string, BoardFeature>;
  activeSessionsByFeature?: Record<string, FeatureActiveSession[]>;
  effectiveSprint: string;
  activeSprint?: string | null;
  embedScope: Pick<EmbedScope, "embedMode" | "lockedIde">;
  showArchived?: boolean;
  focusedFeature?: string;
}

export function buildFeatureSwimlanes(opts: BuildFeatureSwimlanesOptions): FeatureLaneMeta[] {
  const {
    allItems,
    filteredItems,
    featuresMap,
    activeSessionsByFeature,
    effectiveSprint,
    activeSprint,
    embedScope,
    showArchived = false,
    focusedFeature = "all",
  } = opts;

  const grouped = new Map<string, BoardItem[]>();
  for (const item of filteredItems) {
    const slug = item.feature?.trim() || UNASSIGNED_FEATURE_SLUG;
    const list = grouped.get(slug);
    if (list) list.push(item);
    else grouped.set(slug, [item]);
  }

  const lanes: FeatureLaneMeta[] = [];
  for (const [slug, laneItems] of grouped.entries()) {
    const isUnassigned = slug === UNASSIGNED_FEATURE_SLUG;
    const feat = isUnassigned ? undefined : ownGet(featuresMap, slug);

    if (feat?.status === "archived" && !showArchived && focusedFeature !== slug) {
      continue;
    }

    const colorKey = isUnassigned
      ? "slate"
      : feat?.color ?? pickDeterministicFallbackColor(slug);
    const colors = resolveFeatureColorTokens(colorKey);
    const title = isUnassigned
      ? "Unassigned / General"
      : feat?.title ?? deriveFallbackFeatureTitle(slug);

    const sessions = isUnassigned
      ? []
      : mergeFeatureSessions(feat, ownGet(activeSessionsByFeature, slug), embedScope);
    const liveCount = sessions.filter((s) => s.isLive).length;
    const featActiveMs = feat?.last_active_at ? Date.parse(feat.last_active_at) : 0;
    const lastActiveMs = Math.max(
      Number.isFinite(featActiveMs) ? featActiveMs : 0,
      sessions[0]?.lastSeenMs ?? 0
    );

    let totalPts = 0;
    let donePts = 0;
    let doneCount = 0;
    let hasBlocked = false;
    let hasInFlightState = false;

    for (const it of laneItems) {
      const pts = typeof it.points === "number" && Number.isFinite(it.points) ? it.points : 0;
      totalPts += pts;
      if (it.state === "done") {
        doneCount += 1;
        donePts += pts;
      } else if (it.state === "blocked") {
        hasBlocked = true;
        hasInFlightState = true;
      } else if (it.state === "design" || it.state === "dev" || it.state === "test") {
        hasInFlightState = true;
      }
    }

    const allDone = laneItems.length > 0 && doneCount === laneItems.length;

    let status: LaneVisualStatus;
    let statusLabel: string;
    let orderRank: number;
    let autoCollapseByDefault = false;

    if (isUnassigned) {
      status = "general";
      statusLabel = "General";
      orderRank = 4;
    } else if (feat?.status === "archived") {
      status = "archived";
      statusLabel = "Archived";
      orderRank = 3;
      autoCollapseByDefault = true;
    } else if (hasBlocked) {
      status = "blocked";
      statusLabel = "Blocked";
      orderRank = 0;
    } else if (liveCount > 0 || hasInFlightState) {
      status = "active";
      statusLabel = "Active";
      orderRank = 0;
    } else if (allDone || feat?.status === "completed") {
      status = "completed";
      statusLabel = "Completed";
      orderRank = 2;
      autoCollapseByDefault = true;
    } else {
      status = "planned";
      statusLabel = "Planned";
      orderRank = 1;
    }

    const otherMap = new Map<string, number>();
    if (effectiveSprint !== "all") {
      for (const it of allItems) {
        const itSlug = it.feature?.trim() || UNASSIGNED_FEATURE_SLUG;
        if (itSlug !== slug) continue;
        const belongsToCurrent =
          it.sprint === effectiveSprint ||
          (effectiveSprint === activeSprint && !it.sprint);
        if (!belongsToCurrent) {
          const sp = it.sprint?.trim() || "Backlog";
          otherMap.set(sp, (otherMap.get(sp) ?? 0) + 1);
        }
      }
    }

    const otherSprintBreakdown = Array.from(otherMap.entries()).map(([sprint, count]) => ({
      sprint,
      count,
    }));
    const otherSprintCount = otherSprintBreakdown.reduce((s, e) => s + e.count, 0);
    const otherSprintHint = otherSprintBreakdown
      .map((e) => `+${e.count} in ${e.sprint}`)
      .join(" · ");

    const pct =
      totalPts > 0
        ? Math.round((donePts / totalPts) * 100)
        : laneItems.length > 0
          ? Math.round((doneCount / laneItems.length) * 100)
          : 0;

    lanes.push({
      slug,
      isUnassigned,
      title,
      summary: feat?.summary,
      colors,
      status,
      statusLabel,
      orderRank,
      autoCollapseByDefault,
      items: laneItems,
      totalCount: laneItems.length,
      doneCount,
      totalPts,
      donePts,
      pct,
      hasBlocked,
      sessions,
      liveCount,
      lastActiveMs,
      otherSprintCount,
      otherSprintBreakdown,
      otherSprintHint,
    });
  }

  lanes.sort((a, b) => {
    if (a.orderRank !== b.orderRank) return a.orderRank - b.orderRank;
    if (a.orderRank === 0) {
      const aLive = a.liveCount > 0 ? 1 : 0;
      const bLive = b.liveCount > 0 ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
      if (a.hasBlocked !== b.hasBlocked) return a.hasBlocked ? -1 : 1;
      if (a.lastActiveMs !== b.lastActiveMs) return b.lastActiveMs - a.lastActiveMs;
    }
    return a.title.localeCompare(b.title);
  });

  return lanes;
}

/* ---------- Escaped HTML Render Helpers (Matrix Header, Backdrop, Feature Badges, Session Lineage) ---------- */

export function formatIdeChipInfo(ide: string): { cls: string; label: string } {
  if (ide === "copilot-vscode") return { cls: "ide-copilot-vscode", label: "Copilot" };
  if (ide === "claude-code") return { cls: "ide-claude-code", label: "Claude" };
  return { cls: "ide-antigravity", label: "Antigravity" };
}

export function renderSessionPillHtml(lane: FeatureLaneMeta): string {
  if (lane.sessions.length === 0) return "";
  const liveSession = lane.sessions.find((s) => s.isLive);
  const target = liveSession ?? lane.sessions[0]!;
  const countLabel = `${lane.sessions.length} session${lane.sessions.length === 1 ? "" : "s"}`;
  if (liveSession) {
    return `<button type="button" class="session-pill is-live" data-jump-session="${escHtml(liveSession.sessionId)}" data-jump-ide="${escHtml(liveSession.ide)}" title="Jump to live session in Live Studio"><span class="live-dot" aria-hidden="true"></span><span>${escHtml(countLabel)} · Live</span></button>`;
  }
  const age = formatRelativeAge(target.lastSeenAt);
  return `<button type="button" class="session-pill" data-jump-session="${escHtml(target.sessionId)}" data-jump-ide="${escHtml(target.ide)}" title="Jump to last session in Live Studio"><span>${escHtml(countLabel)} · ${escHtml(age)}</span></button>`;
}

export function renderFeatureChipHtml(
  slug: string | null | undefined,
  featuresMap: Record<string, BoardFeature> | undefined,
  options?: { asButton?: boolean; fullTitle?: boolean }
): string {
  const cleanSlug = slug?.trim();
  const isUnassigned = !cleanSlug;
  const feat = cleanSlug ? ownGet(featuresMap, cleanSlug) : undefined;
  const colors = resolveFeatureColorTokens(
    isUnassigned ? "slate" : feat?.color ?? pickDeterministicFallbackColor(cleanSlug)
  );
  const full = isUnassigned
    ? "Unassigned / General"
    : feat?.title ?? deriveFallbackFeatureTitle(cleanSlug);
  const label = options?.fullTitle ? full : full.split("&")[0]?.trim() || full;
  const styleAttr = `--lane-color:${colors.color};--lane-fg:${colors.fg}`;

  if (options?.asButton) {
    return `<button type="button" class="k-feat-chip" style="${styleAttr}" data-focus-feature="${escHtml(cleanSlug || UNASSIGNED_FEATURE_SLUG)}"><i class="feat-dot" aria-hidden="true"></i><span>${escHtml(label)}</span></button>`;
  }
  return `<span class="k-feat-chip" style="${styleAttr}"><i class="feat-dot" aria-hidden="true"></i><span>${escHtml(label)}</span></span>`;
}

export function renderSessionLineageHtml(
  sessions: readonly MergedFeatureSession[],
  nowMs = Date.now()
): string {
  if (sessions.length === 0) {
    return `<span class="insp-lineage-empty">No recorded sessions yet — auto-populated on next MCP board mutation.</span>`;
  }
  return `<div class="session-lineage-list">${sessions
    .map((s) => {
      const ide = formatIdeChipInfo(s.ide);
      const shortId = s.sessionId.length > 10 ? s.sessionId.slice(0, 8) : s.sessionId;
      const metaLabel = s.actor || s.title || "";
      const timeLabel = s.isLive ? "Live now" : formatRelativeAge(s.lastSeenAt, nowMs);
      return `<button type="button" class="lineage-row" data-jump-session="${escHtml(s.sessionId)}" data-jump-ide="${escHtml(s.ide)}" title="Open session ${escHtml(s.sessionId)} in Live Studio"><span class="lineage-left">${s.isLive ? '<span class="live-dot" aria-hidden="true"></span>' : ""}<span class="mono lineage-sid">${escHtml(shortId)}</span><span class="ide-chip ${escHtml(ide.cls)}">${escHtml(ide.label)}</span>${metaLabel ? `<span class="lineage-actor">${escHtml(metaLabel)}</span>` : ""}</span><span class="mono lineage-age ${s.isLive ? "is-live" : ""}">${escHtml(timeLabel)}</span></button>`;
    })
    .join("")}</div>`;
}

export function renderMatrixHeaderHtml(
  plan: PresetLayoutPlan,
  items: readonly BoardItem[]
): string {
  const colCounts = new Map<string, { n: number; pts: number }>();
  for (const leaf of plan.leaves) {
    colCounts.set(leaf.id, { n: 0, pts: 0 });
  }
  for (const it of items) {
    const colId = resolveItemColumnId(it, plan.preset);
    const bucket = colCounts.get(colId);
    if (bucket) {
      bucket.n += 1;
      bucket.pts += typeof it.points === "number" && Number.isFinite(it.points) ? it.points : 0;
    }
  }

  return `<div class="matrix-head">${plan.groups
    .map((grp) => {
      if (grp.leaves.length === 1) {
        const leaf = grp.leaves[0]!;
        const ct = colCounts.get(leaf.id) ?? { n: 0, pts: 0 };
        const dotColor = validateColumnDotColor(leaf.dot, leaf.states);
        const innerCls = grp.isFlat ? "col-head-flat" : "col-head-top-standalone";
        const isBlockedCol = grp.themeClass === "is-blocked-col";
        return `<div class="col-group-head ${grp.themeClass}"><div class="${innerCls}${isBlockedCol ? " is-blocked-col" : ""}"><span class="col-title-text"><i class="dot-swatch" style="background:${dotColor}" aria-hidden="true"></i>${escHtml(leaf.label)}</span><span class="col-counts"><span class="cnt-pill">${ct.n}</span>${grp.isFlat ? "" : `<span class="cnt-pill pts">${ct.pts}p</span>`}</span></div></div>`;
      }

      let grpCount = 0;
      let grpPts = 0;
      for (const leaf of grp.leaves) {
        const ct = colCounts.get(leaf.id);
        if (ct) {
          grpCount += ct.n;
          grpPts += ct.pts;
        }
      }

      const subHtml = grp.leaves
        .map((leaf) => {
          const ct = colCounts.get(leaf.id) ?? { n: 0, pts: 0 };
          const dotColor = validateColumnDotColor(leaf.dot, leaf.states);
          return `<div class="col-head-sub ${grp.themeClass}"><span class="col-title-text"><i class="dot-swatch" style="background:${dotColor}" aria-hidden="true"></i>${escHtml(leaf.label)}</span><span class="col-counts"><span class="cnt-pill">${ct.n}</span></span></div>`;
        })
        .join("");

      return `<div class="col-group-head ${grp.themeClass}"><div class="col-head-super ${grp.themeClass}"><span>${escHtml(grp.label)}</span><span class="col-counts"><span class="cnt-pill">${grpCount}</span><span class="cnt-pill pts">${grpPts}p</span></span></div><div class="col-group-sub-row" style="--sub-cols:${grp.leaves.length};">${subHtml}</div></div>`;
    })
    .join("")}</div>`;
}

export function renderColumnBackdropHtml(plan: PresetLayoutPlan): string {
  return `<div class="board-column-backdrop" aria-hidden="true">${plan.groups
    .map(
      (grp) =>
        `<div class="backdrop-parent-col ${grp.themeClass}" style="--sub-cols:${grp.leaves.length};">${grp.leaves
          .map(() => `<div class="backdrop-sub-col"></div>`)
          .join("")}</div>`
    )
    .join("")}</div>`;
}
