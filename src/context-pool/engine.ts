import {
  CONTEXT_POOL_DEFAULT_TTL_SECONDS,
  CONTEXT_POOL_MAX_SUMMARY_BYTES,
  CONTEXT_POOL_MAX_SUMMARY_CHARS,
  CONTEXT_POOL_MAX_TAGS,
  CONTEXT_POOL_MAX_TITLE_CHARS,
  CONTEXT_POOL_MAX_TTL_SECONDS,
  CONTEXT_POOL_MIN_TTL_SECONDS,
  ContextPoolEntryKindSchema,
  ContextPoolEntrySchema,
  assertNoSecretsInContextPoolInput,
  calculateSavedTokensPerHit,
  estimateTextTokens,
  normalizeContextPoolKey,
  type ContextPackResult,
  type ContextPoolAuthor,
  type ContextPoolEntry,
  type ContextPoolEntryKind,
  type ContextPoolFreshnessStatus,
  type ContextPoolStats,
} from "../schema/context-pool.js";
import { captureFileRefs, evaluateEntryFreshness } from "./freshness.js";
import {
  buildContextPack,
  matchesPoolFilter,
  type BuildContextPackOptions,
  type PoolFilterOptions,
} from "./pack.js";
import {
  readContextPool,
  resolveContextPoolPath,
  sortContextPoolEntries,
  withContextPoolLock,
} from "./store.js";

export interface PoolPutInput {
  key: string;
  kind: ContextPoolEntryKind;
  title: string;
  summary: string;
  tags?: string[];
  files?: string[];
  sprint?: string;
  itemId?: string;
  ttlSeconds?: number;
  sourceTokensEstimate?: number;
  createdBy?: ContextPoolAuthor;
}

export interface PoolPutResult {
  entry: ContextPoolEntry;
  replaced: boolean;
  evictedKeys: string[];
  stats: ContextPoolStats;
}

export interface PoolGetResult {
  hit: boolean;
  status: "fresh" | "stale" | "expired" | "missing";
  reason?: string;
  stalePaths?: string[];
  entry: ContextPoolEntry | null;
  savedTokensPerHit?: number;
  stats: ContextPoolStats;
}

export interface PoolAnnotatedEntry extends ContextPoolEntry {
  freshness: ContextPoolFreshnessStatus;
  freshnessReason?: string;
  stalePaths?: string[];
  savedTokensPerHit: number;
}

export interface PoolFreshnessCounts {
  total: number;
  fresh: number;
  stale: number;
  expired: number;
}

export interface PoolListOptions extends PoolFilterOptions {
  includeStale?: boolean;
  limit?: number;
}

export interface PoolListResult {
  projectId: string;
  poolPath: "pipeline/context-pool.json";
  stats: ContextPoolStats;
  hitRate: number;
  counts: PoolFreshnessCounts;
  entries: PoolAnnotatedEntry[];
}

export interface PoolPackOptions extends BuildContextPackOptions {
  trackHit?: boolean;
}

export interface PoolPackResult extends ContextPackResult {
  stats: ContextPoolStats;
}

export const CONTEXT_POOL_INVALIDATE_MODES = [
  "key",
  "path",
  "sprint",
  "item",
  "stale",
  "all",
] as const;
export type ContextPoolInvalidateMode =
  (typeof CONTEXT_POOL_INVALIDATE_MODES)[number];

export interface PoolInvalidateInput {
  mode?: ContextPoolInvalidateMode;
  key?: string;
  pathPrefix?: string;
  sprint?: string;
  itemId?: string;
}

export interface PoolInvalidateResult {
  mode: ContextPoolInvalidateMode;
  removedKeys: string[];
  removedCount: number;
  remainingCount: number;
  stats: ContextPoolStats;
}

export interface PoolStatsResult {
  projectId: string;
  poolPath: "pipeline/context-pool.json";
  maxEntries: number;
  counts: PoolFreshnessCounts;
  hitRate: number;
  stats: ContextPoolStats;
}

function normalizeTags(rawTags?: readonly string[]): string[] {
  if (!rawTags || rawTags.length === 0) return [];
  const seen = new Set<string>();
  for (const t of rawTags) {
    const trimmed = t.trim();
    if (!trimmed) continue;
    if (trimmed.length > 64) {
      throw new Error(`Context pool tag exceeds 64 characters: "${trimmed.slice(0, 24)}..."`);
    }
    seen.add(trimmed);
  }
  if (seen.size > CONTEXT_POOL_MAX_TAGS) {
    throw new Error(`Context pool entry exceeds maximum of ${CONTEXT_POOL_MAX_TAGS} tags.`);
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizePosixPrefix(raw: string): string {
  let norm = raw.trim().replace(/\\/g, "/");
  while (norm.startsWith("./")) {
    norm = norm.slice(2);
  }
  return norm.replace(/^\/+/, "");
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function selectLruVictimIndex(entries: readonly ContextPoolEntry[]): number {
  let bestIdx = 0;
  for (let i = 1; i < entries.length; i++) {
    const candidate = entries[i]!;
    const current = entries[bestIdx]!;
    const candTime = parseTimestampMs(candidate.lastHitAt ?? candidate.updatedAt);
    const currTime = parseTimestampMs(current.lastHitAt ?? current.updatedAt);
    if (candTime !== currTime) {
      if (candTime < currTime) bestIdx = i;
      continue;
    }
    if (candidate.hitCount !== current.hitCount) {
      if (candidate.hitCount < current.hitCount) bestIdx = i;
      continue;
    }
    if (candidate.key < current.key) {
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function computeHitRate(stats: Pick<ContextPoolStats, "hits" | "misses">): number {
  return stats.hits / Math.max(1, stats.hits + stats.misses);
}

/**
 * Inserts or updates a context pool entry with secret scanning, file ref hashing,
 * and expired-first + LRU eviction at maxEntries.
 */
export async function poolPut(
  projectRoot: string,
  projectId: string,
  input: PoolPutInput,
): Promise<PoolPutResult> {
  const key = normalizeContextPoolKey(input.key);
  const kind = ContextPoolEntryKindSchema.parse(input.kind);
  const title = input.title.trim();
  if (!title || title.length > CONTEXT_POOL_MAX_TITLE_CHARS) {
    throw new Error(
      `Context pool title must be 1..${CONTEXT_POOL_MAX_TITLE_CHARS} characters.`,
    );
  }
  const summary = input.summary;
  if (!summary.trim()) {
    throw new Error("Context pool summary must not be empty.");
  }
  if (summary.length > CONTEXT_POOL_MAX_SUMMARY_CHARS) {
    throw new Error(
      `Context pool summary exceeds ${CONTEXT_POOL_MAX_SUMMARY_CHARS} characters.`,
    );
  }
  if (Buffer.byteLength(summary, "utf8") > CONTEXT_POOL_MAX_SUMMARY_BYTES) {
    throw new Error(
      `Context pool summary exceeds ${CONTEXT_POOL_MAX_SUMMARY_BYTES} UTF-8 bytes.`,
    );
  }

  const tags = normalizeTags(input.tags);
  const ttlSeconds =
    input.ttlSeconds !== undefined
      ? Math.round(input.ttlSeconds)
      : CONTEXT_POOL_DEFAULT_TTL_SECONDS;
  if (
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds < CONTEXT_POOL_MIN_TTL_SECONDS ||
    ttlSeconds > CONTEXT_POOL_MAX_TTL_SECONDS
  ) {
    throw new Error(
      `ttlSeconds must be between ${CONTEXT_POOL_MIN_TTL_SECONDS} and ${CONTEXT_POOL_MAX_TTL_SECONDS}.`,
    );
  }

  let sourceTokensEstimate: number | undefined;
  if (input.sourceTokensEstimate !== undefined) {
    if (
      !Number.isFinite(input.sourceTokensEstimate) ||
      input.sourceTokensEstimate < 0 ||
      !Number.isInteger(input.sourceTokensEstimate)
    ) {
      throw new Error("sourceTokensEstimate must be a non-negative integer.");
    }
    sourceTokensEstimate = input.sourceTokensEstimate;
  }

  assertNoSecretsInContextPoolInput({
    key,
    title,
    summary,
    tags,
    sprint: input.sprint,
    itemId: input.itemId,
    createdBy: input.createdBy,
  });

  const { refs, totalBytes } = await captureFileRefs(
    projectRoot,
    input.files ?? [],
  );
  const tokenEstimate = estimateTextTokens(`${title}\n${summary}`);
  if (sourceTokensEstimate === undefined && refs.length > 0) {
    sourceTokensEstimate = Math.max(1, Math.ceil(totalBytes / 4));
  }

  const poolPath = resolveContextPoolPath(projectRoot);
  return withContextPoolLock(poolPath, projectId, (pool) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();

    const existingIdx = pool.entries.findIndex((e) => e.key === key);
    const replaced = existingIdx >= 0;
    const evictedKeys: string[] = [];

    if (!replaced && pool.entries.length >= pool.maxEntries) {
      const surviving: ContextPoolEntry[] = [];
      for (const existing of pool.entries) {
        const expMs = Date.parse(existing.expiresAt);
        if (!Number.isFinite(expMs) || nowMs > expMs) {
          evictedKeys.push(existing.key);
        } else {
          surviving.push(existing);
        }
      }
      pool.entries = surviving;

      while (pool.entries.length >= pool.maxEntries) {
        const victimIdx = selectLruVictimIndex(pool.entries);
        const [victim] = pool.entries.splice(victimIdx, 1);
        if (victim) {
          evictedKeys.push(victim.key);
        }
      }
    }

    const entry = ContextPoolEntrySchema.parse({
      key,
      kind,
      title,
      summary,
      tags,
      files: refs,
      ...(input.sprint?.trim() ? { sprint: input.sprint.trim() } : {}),
      ...(input.itemId?.trim() ? { itemId: input.itemId.trim() } : {}),
      createdBy: input.createdBy ?? {},
      createdAt: replaced ? pool.entries[existingIdx]!.createdAt : nowIso,
      updatedAt: nowIso,
      expiresAt,
      tokenEstimate,
      ...(sourceTokensEstimate !== undefined ? { sourceTokensEstimate } : {}),
      hitCount: 0,
    });

    if (replaced) {
      pool.entries[existingIdx] = entry;
    } else {
      pool.entries.push(entry);
    }

    pool.stats.puts += 1;
    pool.stats.lastUpdatedAt = nowIso;

    return {
      entry,
      replaced,
      evictedKeys,
      stats: { ...pool.stats },
    };
  });
}

/**
 * Retrieves an entry by key, validating live TTL & file freshness on read.
 * Stale or expired entries are automatically invalidated and never returned as hits.
 */
export async function poolGet(
  projectRoot: string,
  projectId: string,
  rawKey: string,
): Promise<PoolGetResult> {
  const key = normalizeContextPoolKey(rawKey);
  const poolPath = resolveContextPoolPath(projectRoot);

  return withContextPoolLock(poolPath, projectId, async (pool) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const idx = pool.entries.findIndex((e) => e.key === key);
    if (idx === -1) {
      pool.stats.misses += 1;
      pool.stats.lastUpdatedAt = nowIso;
      return {
        hit: false,
        status: "missing" as const,
        entry: null,
        stats: { ...pool.stats },
      };
    }

    const entry = pool.entries[idx]!;
    const freshness = await evaluateEntryFreshness(entry, projectRoot, nowMs, {
      refreshMtime: true,
    });
    if (freshness.status !== "fresh") {
      pool.entries.splice(idx, 1);
      pool.stats.misses += 1;
      pool.stats.staleInvalidations += 1;
      pool.stats.lastUpdatedAt = nowIso;
      return {
        hit: false,
        status: freshness.status,
        reason: freshness.reason,
        stalePaths: freshness.stalePaths,
        entry: null,
        stats: { ...pool.stats },
      };
    }

    entry.hitCount += 1;
    entry.lastHitAt = nowIso;
    const savedTokensPerHit = calculateSavedTokensPerHit(entry);
    pool.stats.hits += 1;
    pool.stats.estimatedTokensSaved += savedTokensPerHit;
    pool.stats.lastUpdatedAt = nowIso;

    return {
      hit: true,
      status: "fresh" as const,
      entry: { ...entry },
      savedTokensPerHit,
      stats: { ...pool.stats },
    };
  });
}

/**
 * Read-only listing with live freshness evaluation and zero hit/stat mutations.
 */
export async function poolList(
  projectRoot: string,
  projectId: string,
  options: PoolListOptions = {},
): Promise<PoolListResult> {
  const poolPath = resolveContextPoolPath(projectRoot);
  const pool = await readContextPool(poolPath, projectId);
  const nowMs = Date.now();
  const includeStale = options.includeStale ?? false;

  const counts: PoolFreshnessCounts = {
    total: pool.entries.length,
    fresh: 0,
    stale: 0,
    expired: 0,
  };

  const annotated: PoolAnnotatedEntry[] = [];
  for (const entry of sortContextPoolEntries(pool.entries)) {
    const freshness = await evaluateEntryFreshness(entry, projectRoot, nowMs, {
      refreshMtime: false,
    });
    counts[freshness.status] += 1;

    if (!includeStale && freshness.status !== "fresh") {
      continue;
    }
    if (!matchesPoolFilter(entry, options)) {
      continue;
    }
    annotated.push({
      ...entry,
      freshness: freshness.status,
      ...(freshness.reason ? { freshnessReason: freshness.reason } : {}),
      ...(freshness.stalePaths ? { stalePaths: freshness.stalePaths } : {}),
      savedTokensPerHit: calculateSavedTokensPerHit(entry),
    });
  }

  const bounded =
    options.limit !== undefined
      ? annotated.slice(0, Math.max(1, Math.min(250, Math.round(options.limit))))
      : annotated;

  return {
    projectId: pool.projectId,
    poolPath: "pipeline/context-pool.json",
    stats: pool.stats,
    hitRate: computeHitRate(pool.stats),
    counts,
    entries: bounded,
  };
}

/**
 * Evaluates matched entries for freshness and builds a deterministic KV-aligned Context Pack.
 * When trackHit is true (default for agent MCP/CLI), invalidates stale matches and records hits.
 * When trackHit is false (UI preview), runs strictly read-only without mutating pool.json.
 */
export async function poolPack(
  projectRoot: string,
  projectId: string,
  options: PoolPackOptions = {},
): Promise<PoolPackResult> {
  const trackHit = options.trackHit ?? true;
  const normalizedKeys =
    options.keys && options.keys.length > 0
      ? [...new Set(options.keys.map((k) => normalizeContextPoolKey(k)))]
      : undefined;
  const filterOpts: PoolPackOptions = {
    ...options,
    ...(normalizedKeys ? { keys: normalizedKeys } : {}),
  };

  const poolPath = resolveContextPoolPath(projectRoot);

  if (!trackHit) {
    const pool = await readContextPool(poolPath, projectId);
    const nowMs = Date.now();
    const freshEntries: ContextPoolEntry[] = [];
    const skippedStaleKeys: string[] = [];

    for (const entry of pool.entries) {
      if (!matchesPoolFilter(entry, filterOpts)) continue;
      const freshness = await evaluateEntryFreshness(entry, projectRoot, nowMs, {
        refreshMtime: false,
      });
      if (freshness.status === "fresh") {
        freshEntries.push(entry);
      } else {
        skippedStaleKeys.push(entry.key);
      }
    }

    const pack = buildContextPack(freshEntries, {
      ...filterOpts,
      skippedStaleKeys,
    });
    return {
      ...pack,
      stats: pool.stats,
    };
  }

  return withContextPoolLock(poolPath, projectId, async (pool) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const skippedStaleKeys: string[] = [];
    const freshEntries: ContextPoolEntry[] = [];
    const surviving: ContextPoolEntry[] = [];

    for (const entry of pool.entries) {
      if (!matchesPoolFilter(entry, filterOpts)) {
        surviving.push(entry);
        continue;
      }
      const freshness = await evaluateEntryFreshness(entry, projectRoot, nowMs, {
        refreshMtime: true,
      });
      if (freshness.status !== "fresh") {
        skippedStaleKeys.push(entry.key);
        pool.stats.staleInvalidations += 1;
      } else {
        surviving.push(entry);
        freshEntries.push(entry);
      }
    }

    pool.entries = surviving;

    if (normalizedKeys && normalizedKeys.length > 0) {
      const freshKeySet = new Set(freshEntries.map((e) => e.key));
      for (const reqKey of normalizedKeys) {
        if (!freshKeySet.has(reqKey)) {
          pool.stats.misses += 1;
        }
      }
    }

    const pack = buildContextPack(freshEntries, {
      ...filterOpts,
      skippedStaleKeys,
    });

    const includedSet = new Set(pack.entryKeys);
    for (const entry of pool.entries) {
      if (includedSet.has(entry.key)) {
        entry.hitCount += 1;
        entry.lastHitAt = nowIso;
        pool.stats.hits += 1;
        pool.stats.estimatedTokensSaved += calculateSavedTokensPerHit(entry);
      }
    }
    pool.stats.packBuilds += 1;
    pool.stats.lastUpdatedAt = nowIso;

    return {
      ...pack,
      stats: { ...pool.stats },
    };
  });
}

/**
 * Invalidates entries by key, path prefix, sprint, itemId, staleness, or all.
 */
export async function poolInvalidate(
  projectRoot: string,
  projectId: string,
  input: PoolInvalidateInput,
): Promise<PoolInvalidateResult> {
  const mode: ContextPoolInvalidateMode | undefined =
    input.mode ?? (input.key ? "key" : undefined);
  if (!mode || !(CONTEXT_POOL_INVALIDATE_MODES as readonly string[]).includes(mode)) {
    throw new Error(
      `Invalid invalidate mode "${String(input.mode)}". Expected one of: ${CONTEXT_POOL_INVALIDATE_MODES.join(", ")}.`,
    );
  }

  let normalizedKey: string | undefined;
  let normalizedPrefix: string | undefined;
  let sprint: string | undefined;
  let itemId: string | undefined;

  if (mode === "key") {
    if (!input.key?.trim()) {
      throw new Error('invalidate mode="key" requires key.');
    }
    normalizedKey = normalizeContextPoolKey(input.key);
  } else if (mode === "path") {
    if (!input.pathPrefix?.trim()) {
      throw new Error('invalidate mode="path" requires pathPrefix.');
    }
    normalizedPrefix = normalizePosixPrefix(input.pathPrefix);
    if (!normalizedPrefix) {
      throw new Error('invalidate mode="path" requires a non-empty pathPrefix.');
    }
  } else if (mode === "sprint") {
    sprint = input.sprint?.trim();
    if (!sprint) {
      throw new Error('invalidate mode="sprint" requires sprint.');
    }
  } else if (mode === "item") {
    itemId = input.itemId?.trim();
    if (!itemId) {
      throw new Error('invalidate mode="item" requires itemId.');
    }
  }

  const poolPath = resolveContextPoolPath(projectRoot);
  return withContextPoolLock(poolPath, projectId, async (pool) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const removedKeys: string[] = [];
    const remaining: ContextPoolEntry[] = [];

    for (const entry of pool.entries) {
      let shouldRemove = false;
      switch (mode) {
        case "all":
          shouldRemove = true;
          break;
        case "key":
          shouldRemove = entry.key === normalizedKey;
          break;
        case "path":
          shouldRemove =
            entry.key.startsWith(normalizedPrefix!) ||
            entry.files.some((f) => f.path.startsWith(normalizedPrefix!));
          break;
        case "sprint":
          shouldRemove = entry.sprint === sprint;
          break;
        case "item":
          shouldRemove = entry.itemId === itemId;
          break;
        case "stale": {
          const freshness = await evaluateEntryFreshness(
            entry,
            projectRoot,
            nowMs,
            { refreshMtime: false },
          );
          shouldRemove = freshness.status !== "fresh";
          break;
        }
      }

      if (shouldRemove) {
        removedKeys.push(entry.key);
      } else {
        remaining.push(entry);
      }
    }

    pool.entries = remaining;
    if (mode === "stale" && removedKeys.length > 0) {
      pool.stats.staleInvalidations += removedKeys.length;
    }
    pool.stats.lastUpdatedAt = nowIso;

    removedKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    return {
      mode,
      removedKeys,
      removedCount: removedKeys.length,
      remainingCount: pool.entries.length,
      stats: { ...pool.stats },
    };
  });
}

/**
 * Deletes all stale and expired entries from the pool.
 */
export async function poolPrune(
  projectRoot: string,
  projectId: string,
): Promise<PoolInvalidateResult> {
  return poolInvalidate(projectRoot, projectId, { mode: "stale" });
}

/**
 * Read-only pool statistics with live freshness counts.
 */
export async function poolStats(
  projectRoot: string,
  projectId: string,
): Promise<PoolStatsResult> {
  const poolPath = resolveContextPoolPath(projectRoot);
  const pool = await readContextPool(poolPath, projectId);
  const nowMs = Date.now();
  const counts: PoolFreshnessCounts = {
    total: pool.entries.length,
    fresh: 0,
    stale: 0,
    expired: 0,
  };

  for (const entry of pool.entries) {
    const freshness = await evaluateEntryFreshness(entry, projectRoot, nowMs, {
      refreshMtime: false,
    });
    counts[freshness.status] += 1;
  }

  return {
    projectId: pool.projectId,
    poolPath: "pipeline/context-pool.json",
    maxEntries: pool.maxEntries,
    counts,
    hitRate: computeHitRate(pool.stats),
    stats: pool.stats,
  };
}
