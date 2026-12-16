import type { Board, BoardItem, BoardItemType, BoardState } from "../schema/board.js";

export interface CriticalPathOptions {
  sprint?: string;
  includeDone?: boolean;
  bottleneckThreshold?: number;
}

export interface CriticalPathNode {
  id: string;
  title: string;
  type: BoardItemType;
  role: string;
  state: BoardState;
  sprint: string | null;
  points: number;
  remainingDuration: number;
  deps: string[];
  ignoredDeps: string[];
  ES: number;
  EF: number;
  LS: number;
  LF: number;
  totalFloat: number;
  isCritical: boolean;
  downstreamCount: number;
  transitiveDownstreamCount: number;
  isBottleneck: boolean;
}

export interface BoardEarnedValue {
  plannedPoints: number;
  earnedPoints: number;
  inProgressPoints: number;
  remainingPoints: number;
  completionRatio: number;
  spi: number;
  criticalPathLength: number;
  criticalRemainingPoints: number;
  blockedCriticalCount: number;
}

export interface BoardCriticalPathReport {
  ok: boolean;
  sprint: string | null;
  hasCycle: boolean;
  cycles: string[][];
  bottleneckThreshold: number;
  projectDuration: number;
  criticalPathLength: number;
  criticalRemainingPoints: number;
  criticalPath: string[];
  ignoredDeps: string[];
  items: CriticalPathNode[];
  evm: BoardEarnedValue;
}

const DEFAULT_BOTTLENECK_THRESHOLD = 3;
const MAX_REPORTED_CYCLES = 20;
const IN_PROGRESS_STATES = new Set<BoardState>(["design", "dev", "test"]);

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function getPlannedDuration(item: BoardItem): number {
  return typeof item.points === "number" &&
    Number.isFinite(item.points) &&
    item.points > 0
    ? item.points
    : 1;
}

function getRemainingDuration(item: BoardItem): number {
  return item.state === "done" ? 0 : getPlannedDuration(item);
}

function insertSortedUnique(queue: string[], id: string): void {
  if (queue.includes(id)) return;
  queue.push(id);
  queue.sort(compareIds);
}

function canonicalCycleKey(ring: string[]): string {
  // ring excludes the repeated closing element; rotate to smallest ID for dedup
  if (ring.length === 0) return "";
  let minIdx = 0;
  for (let i = 1; i < ring.length; i++) {
    if (compareIds(ring[i]!, ring[minIdx]!) < 0) {
      minIdx = i;
    }
  }
  const rotated = [...ring.slice(minIdx), ...ring.slice(0, minIdx)];
  return rotated.join("\u0000");
}

function extractDeterministicCycles(
  remainingIds: string[],
  succs: Map<string, string[]>,
): string[][] {
  const remainingSet = new Set(remainingIds);
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of remainingIds) {
    color.set(id, 0);
  }

  const stack: string[] = [];
  const posInStack = new Map<string, number>();
  const seenKeys = new Set<string>();
  const cycles: string[][] = [];

  const dfs = (u: string): void => {
    if (cycles.length >= MAX_REPORTED_CYCLES) return;
    color.set(u, 1);
    posInStack.set(u, stack.length);
    stack.push(u);

    const neighbors = succs.get(u) ?? [];
    for (const v of neighbors) {
      if (!remainingSet.has(v)) continue;
      const vColor = color.get(v) ?? 0;
      if (vColor === 1) {
        const startIdx = posInStack.get(v) ?? 0;
        const ring = stack.slice(startIdx);
        const key = canonicalCycleKey(ring);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push([...ring, v]);
          if (cycles.length >= MAX_REPORTED_CYCLES) break;
        }
      } else if (vColor === 0) {
        dfs(v);
      }
    }

    stack.pop();
    posInStack.delete(u);
    color.set(u, 2);
  };

  for (const id of remainingIds) {
    if (cycles.length >= MAX_REPORTED_CYCLES) break;
    if (color.get(id) === 0) {
      dfs(id);
    }
  }

  cycles.sort((a, b) => compareIds(a.join("\u0000"), b.join("\u0000")));
  return cycles;
}

function countTransitiveUnfinishedDescendants(
  startId: string,
  succs: Map<string, string[]>,
  itemById: Map<string, BoardItem>,
): number {
  const visited = new Set<string>([startId]);
  const queue: string[] = [...(succs.get(startId) ?? [])];
  let count = 0;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const item = itemById.get(cur);
    if (item && item.state !== "done") {
      count++;
    }
    for (const next of succs.get(cur) ?? []) {
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
  }
  return count;
}

/**
 * Pure deterministic Critical Path Method (CPM), Float, Bottleneck & Earned Value
 * analyzer over an Agile Board snapshot. Never mutates files or depends on external tools.
 */
export function computeBoardCriticalPath(
  board: Board,
  opts?: CriticalPathOptions,
): BoardCriticalPathReport {
  const sprint =
    opts?.sprint !== undefined
      ? opts.sprint.trim() || null
      : (board.active_sprint ?? null);
  const includeDone = opts?.includeDone ?? false;
  const bottleneckThreshold =
    typeof opts?.bottleneckThreshold === "number" &&
    Number.isFinite(opts.bottleneckThreshold) &&
    opts.bottleneckThreshold >= 1
      ? Math.floor(opts.bottleneckThreshold)
      : DEFAULT_BOTTLENECK_THRESHOLD;

  const scopedItems = (
    sprint ? board.items.filter((i) => i.sprint === sprint) : [...board.items]
  ).sort((a, b) => compareIds(a.id, b.id));

  const itemById = new Map<string, BoardItem>();
  const lowerToCanonicalId = new Map<string, string>();
  for (const item of scopedItems) {
    itemById.set(item.id, item);
    if (!lowerToCanonicalId.has(item.id.toLowerCase())) {
      lowerToCanonicalId.set(item.id.toLowerCase(), item.id);
    }
  }

  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  const ignoredDepsByItem = new Map<string, string[]>();
  const globalIgnoredDeps = new Set<string>();

  for (const item of scopedItems) {
    preds.set(item.id, []);
    succs.set(item.id, []);
    ignoredDepsByItem.set(item.id, []);
  }

  for (const item of scopedItems) {
    const inScopePreds = new Set<string>();
    const ignored = new Set<string>();

    for (const rawDep of item.deps ?? []) {
      const depTrimmed = rawDep.trim();
      if (!depTrimmed) continue;
      const canonical = itemById.has(depTrimmed)
        ? depTrimmed
        : lowerToCanonicalId.get(depTrimmed.toLowerCase());
      if (canonical && itemById.has(canonical)) {
        inScopePreds.add(canonical);
      } else {
        ignored.add(depTrimmed);
        globalIgnoredDeps.add(depTrimmed);
      }
    }

    const sortedPreds = [...inScopePreds].sort(compareIds);
    preds.set(item.id, sortedPreds);
    ignoredDepsByItem.set(item.id, [...ignored].sort(compareIds));

    for (const p of sortedPreds) {
      succs.get(p)!.push(item.id);
    }
  }

  for (const [id, list] of succs) {
    list.sort(compareIds);
    succs.set(id, list);
  }

  // Earned value aggregates over all scoped items regardless of cycles or includeDone
  let plannedPoints = 0;
  let earnedPoints = 0;
  let inProgressPoints = 0;

  for (const item of scopedItems) {
    const pts = getPlannedDuration(item);
    plannedPoints += pts;
    if (item.state === "done") {
      earnedPoints += pts;
    } else if (IN_PROGRESS_STATES.has(item.state)) {
      inProgressPoints += pts;
    }
  }
  const remainingPoints = plannedPoints - earnedPoints;
  const completionRatio =
    plannedPoints > 0 ? round4(earnedPoints / plannedPoints) : 1;
  const spi = completionRatio;

  // Downstream unfinished dependent counts (safe even on cyclic graphs)
  const directDownstream = new Map<string, number>();
  const transitiveDownstream = new Map<string, number>();
  for (const item of scopedItems) {
    const direct = (succs.get(item.id) ?? []).filter(
      (sid) => itemById.get(sid)?.state !== "done",
    ).length;
    directDownstream.set(item.id, direct);
    transitiveDownstream.set(
      item.id,
      countTransitiveUnfinishedDescendants(item.id, succs, itemById),
    );
  }

  // Kahn's topological sort with deterministic lexicographical ready queue
  const inDegree = new Map<string, number>();
  const readyQueue: string[] = [];
  for (const item of scopedItems) {
    const deg = preds.get(item.id)!.length;
    inDegree.set(item.id, deg);
    if (deg === 0) {
      readyQueue.push(item.id);
    }
  }
  readyQueue.sort(compareIds);

  const topoOrder: string[] = [];
  while (readyQueue.length > 0) {
    const u = readyQueue.shift()!;
    topoOrder.push(u);
    for (const v of succs.get(u) ?? []) {
      const nextDeg = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, nextDeg);
      if (nextDeg === 0) {
        insertSortedUnique(readyQueue, v);
      }
    }
  }

  const ignoredDeps = [...globalIgnoredDeps].sort(compareIds);

  if (topoOrder.length < scopedItems.length) {
    const visitedSet = new Set(topoOrder);
    const remainingIds = scopedItems
      .map((i) => i.id)
      .filter((id) => !visitedSet.has(id));
    const cycles = extractDeterministicCycles(remainingIds, succs);

    const nodes: CriticalPathNode[] = scopedItems
      .filter((item) => includeDone || item.state !== "done")
      .map((item) => {
        const pts = getPlannedDuration(item);
        const rem = getRemainingDuration(item);
        const downstreamCount = directDownstream.get(item.id) ?? 0;
        return {
          id: item.id,
          title: item.title,
          type: item.type,
          role: item.role,
          state: item.state,
          sprint: item.sprint ?? null,
          points: pts,
          remainingDuration: rem,
          deps: preds.get(item.id) ?? [],
          ignoredDeps: ignoredDepsByItem.get(item.id) ?? [],
          ES: 0,
          EF: rem,
          LS: 0,
          LF: rem,
          totalFloat: 0,
          isCritical: false,
          downstreamCount,
          transitiveDownstreamCount: transitiveDownstream.get(item.id) ?? 0,
          isBottleneck:
            item.state !== "done" && downstreamCount >= bottleneckThreshold,
        };
      });

    return {
      ok: false,
      sprint,
      hasCycle: true,
      cycles,
      bottleneckThreshold,
      projectDuration: 0,
      criticalPathLength: 0,
      criticalRemainingPoints: 0,
      criticalPath: [],
      ignoredDeps,
      items: nodes,
      evm: {
        plannedPoints,
        earnedPoints,
        inProgressPoints,
        remainingPoints,
        completionRatio,
        spi,
        criticalPathLength: 0,
        criticalRemainingPoints: 0,
        blockedCriticalCount: 0,
      },
    };
  }

  // Forward pass (remaining duration) + full planned-duration longest path
  const esMap = new Map<string, number>();
  const efMap = new Map<string, number>();
  const plannedEfMap = new Map<string, number>();
  let criticalRemainingPoints = 0;
  let criticalPathLength = 0;

  for (const id of topoOrder) {
    const item = itemById.get(id)!;
    let es = 0;
    let plannedEs = 0;
    for (const p of preds.get(id) ?? []) {
      const pEf = efMap.get(p) ?? 0;
      if (pEf > es) es = pEf;
      const pPlannedEf = plannedEfMap.get(p) ?? 0;
      if (pPlannedEf > plannedEs) plannedEs = pPlannedEf;
    }
    const ef = es + getRemainingDuration(item);
    const plannedEf = plannedEs + getPlannedDuration(item);
    esMap.set(id, es);
    efMap.set(id, ef);
    plannedEfMap.set(id, plannedEf);
    if (ef > criticalRemainingPoints) criticalRemainingPoints = ef;
    if (plannedEf > criticalPathLength) criticalPathLength = plannedEf;
  }

  // Backward pass (remaining duration)
  const lsMap = new Map<string, number>();
  const lfMap = new Map<string, number>();
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i]!;
    const item = itemById.get(id)!;
    const itemSuccs = succs.get(id) ?? [];
    let lf = criticalRemainingPoints;
    if (itemSuccs.length > 0) {
      lf = Math.min(...itemSuccs.map((s) => lsMap.get(s) ?? criticalRemainingPoints));
    }
    const ls = lf - getRemainingDuration(item);
    lfMap.set(id, lf);
    lsMap.set(id, ls);
  }

  // Criticality & deterministic critical path chain reconstruction
  const floatMap = new Map<string, number>();
  const isCriticalMap = new Map<string, boolean>();
  let blockedCriticalCount = 0;

  for (const item of scopedItems) {
    const es = esMap.get(item.id) ?? 0;
    const ls = lsMap.get(item.id) ?? 0;
    const totalFloat = ls - es;
    const isCritical =
      totalFloat === 0 && item.state !== "done" && criticalRemainingPoints > 0;
    floatMap.set(item.id, totalFloat);
    isCriticalMap.set(item.id, isCritical);
    if (isCritical && item.state === "blocked") {
      blockedCriticalCount++;
    }
  }

  // Precompute which zero-float nodes can reach EF === criticalRemainingPoints along tight edges
  const canReachEndTight = new Set<string>();
  if (criticalRemainingPoints > 0) {
    for (let i = topoOrder.length - 1; i >= 0; i--) {
      const id = topoOrder[i]!;
      if ((floatMap.get(id) ?? 0) !== 0) continue;
      const ef = efMap.get(id) ?? 0;
      const itemSuccs = succs.get(id) ?? [];
      if (ef === criticalRemainingPoints && itemSuccs.length === 0) {
        canReachEndTight.add(id);
        continue;
      }
      const hasTightSucc = itemSuccs.some(
        (s) =>
          (floatMap.get(s) ?? 0) === 0 &&
          (esMap.get(s) ?? 0) === ef &&
          canReachEndTight.has(s),
      );
      if (hasTightSucc || ef === criticalRemainingPoints) {
        // Prefer continuing along tight successors if available; EF === criticalRemainingPoints is valid terminal
        canReachEndTight.add(id);
      }
    }
  }

  const criticalPath: string[] = [];
  if (criticalRemainingPoints > 0) {
    const tightStarts = scopedItems
      .map((i) => i.id)
      .filter(
        (id) =>
          (esMap.get(id) ?? 0) === 0 &&
          (floatMap.get(id) ?? 0) === 0 &&
          canReachEndTight.has(id),
      );
    const criticalStart =
      tightStarts.find((id) => isCriticalMap.get(id) === true) ?? tightStarts[0];

    if (criticalStart) {
      const visitedChain = new Set<string>();
      let current: string | undefined = criticalStart;
      while (current && !visitedChain.has(current)) {
        visitedChain.add(current);
        if (isCriticalMap.get(current)) {
          criticalPath.push(current);
        }
        const curEf = efMap.get(current) ?? 0;
        const tightSuccs: string[] = (succs.get(current) ?? []).filter(
          (s: string) =>
            !visitedChain.has(s) &&
            (floatMap.get(s) ?? 0) === 0 &&
            (esMap.get(s) ?? 0) === curEf &&
            canReachEndTight.has(s),
        );
        if (tightSuccs.length === 0) {
          break;
        }
        current =
          tightSuccs.find((s: string) => isCriticalMap.get(s) === true) ??
          tightSuccs[0];
      }
    }
  }

  const nodes: CriticalPathNode[] = scopedItems
    .filter((item) => includeDone || item.state !== "done")
    .map((item) => {
      const pts = getPlannedDuration(item);
      const rem = getRemainingDuration(item);
      const es = esMap.get(item.id) ?? 0;
      const ef = efMap.get(item.id) ?? 0;
      const ls = lsMap.get(item.id) ?? 0;
      const lf = lfMap.get(item.id) ?? 0;
      const totalFloat = floatMap.get(item.id) ?? 0;
      const downstreamCount = directDownstream.get(item.id) ?? 0;
      return {
        id: item.id,
        title: item.title,
        type: item.type,
        role: item.role,
        state: item.state,
        sprint: item.sprint ?? null,
        points: pts,
        remainingDuration: rem,
        deps: preds.get(item.id) ?? [],
        ignoredDeps: ignoredDepsByItem.get(item.id) ?? [],
        ES: es,
        EF: ef,
        LS: ls,
        LF: lf,
        totalFloat,
        isCritical: isCriticalMap.get(item.id) ?? false,
        downstreamCount,
        transitiveDownstreamCount: transitiveDownstream.get(item.id) ?? 0,
        isBottleneck:
          item.state !== "done" && downstreamCount >= bottleneckThreshold,
      };
    });

  return {
    ok: true,
    sprint,
    hasCycle: false,
    cycles: [],
    bottleneckThreshold,
    projectDuration: criticalRemainingPoints,
    criticalPathLength,
    criticalRemainingPoints,
    criticalPath,
    ignoredDeps,
    items: nodes,
    evm: {
      plannedPoints,
      earnedPoints,
      inProgressPoints,
      remainingPoints,
      completionRatio,
      spi,
      criticalPathLength,
      criticalRemainingPoints,
      blockedCriticalCount,
    },
  };
}
