import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assertContainedPath } from "../compiler/shared.js";
import {
  CONTEXT_POOL_DEFAULT_MAX_ENTRIES,
  CONTEXT_POOL_KIND_PRIORITY,
  CONTEXT_POOL_SCHEMA_VERSION,
  ContextPoolSchema,
  type ContextPool,
  type ContextPoolEntry,
} from "../schema/context-pool.js";

export interface ContextPoolLockOptions {
  /** Maximum time to wait for lock acquisition (ms). Default: 10_000. */
  timeoutMs?: number;
  /** Age after which an existing lockfile is considered stale and recovered (ms). Default: 30_000. */
  staleMs?: number;
  /** Base polling delay between acquisition attempts (ms). Default: 15. */
  retryDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isErrno(err: unknown, ...codes: string[]): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      if (isErrno(err, "EPERM", "EACCES", "EBUSY") && attempt < maxAttempts) {
        await sleep(15 * attempt);
        continue;
      }
      throw err;
    }
  }
}

export function resolveContextPoolPath(projectRoot: string): string {
  return assertContainedPath(
    projectRoot,
    "pipeline/context-pool.json",
    "context-pool.json",
  );
}

export function getContextPoolLockPath(poolPath: string): string {
  return `${poolPath}.lock`;
}

export function sortContextPoolEntries(
  entries: readonly ContextPoolEntry[],
): ContextPoolEntry[] {
  return [...entries].sort((a, b) => {
    const prioDiff =
      CONTEXT_POOL_KIND_PRIORITY[a.kind] - CONTEXT_POOL_KIND_PRIORITY[b.kind];
    if (prioDiff !== 0) return prioDiff;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

export function createDefaultContextPool(
  projectId: string,
  nowIso = new Date().toISOString(),
): ContextPool {
  return ContextPoolSchema.parse({
    schemaVersion: CONTEXT_POOL_SCHEMA_VERSION,
    projectId,
    maxEntries: CONTEXT_POOL_DEFAULT_MAX_ENTRIES,
    entries: [],
    stats: {
      puts: 0,
      hits: 0,
      misses: 0,
      staleInvalidations: 0,
      packBuilds: 0,
      estimatedTokensSaved: 0,
      lastUpdatedAt: nowIso,
    },
  });
}

export async function readContextPool(
  poolPath: string,
  projectId: string,
): Promise<ContextPool> {
  let rawText: string;
  try {
    rawText = await fs.readFile(poolPath, "utf8");
  } catch (err) {
    if (isErrno(err, "ENOENT")) {
      return createDefaultContextPool(projectId);
    }
    throw err;
  }
  const parsed: unknown = JSON.parse(rawText);
  return ContextPoolSchema.parse(parsed);
}

export async function writeContextPoolAtomic(
  poolPath: string,
  pool: ContextPool,
): Promise<void> {
  const sortedPool: ContextPool = {
    ...pool,
    entries: sortContextPoolEntries(pool.entries),
  };
  const validated = ContextPoolSchema.parse(sortedPool);
  await fs.mkdir(path.dirname(poolPath), { recursive: true });
  const tmpPath = `${poolPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(validated, null, 2) + "\n";

  const handle = await fs.open(tmpPath, "w");
  try {
    await handle.writeFile(payload, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await renameWithRetry(tmpPath, poolPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function withContextPoolLock<T>(
  poolPath: string,
  projectId: string,
  fn: (pool: ContextPool) => T | Promise<T>,
  options?: ContextPoolLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const staleMs = options?.staleMs ?? 30_000;
  const retryDelayMs = options?.retryDelayMs ?? 15;
  const lockPath = getContextPoolLockPath(poolPath);

  await fs.mkdir(path.dirname(poolPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = await fs.open(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      );
      try {
        const meta = JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
        });
        await fd.writeFile(meta, "utf8");
      } finally {
        await fd.close();
      }
      acquired = true;
    } catch (err) {
      const isWinDeletePending =
        process.platform === "win32" && isErrno(err, "EPERM", "EBUSY");
      if (!isErrno(err, "EEXIST") && !isWinDeletePending) {
        throw err;
      }

      if (isWinDeletePending) {
        if (Date.now() >= deadline) {
          throw err;
        }
        await sleep(retryDelayMs);
        continue;
      }

      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fs.unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch (statErr) {
        if (isErrno(statErr, "ENOENT")) {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `context-pool.json lock timeout after ${timeoutMs}ms: ${lockPath}`,
        );
      }

      const jitter = Math.floor(Math.random() * Math.max(5, retryDelayMs));
      await sleep(retryDelayMs + jitter);
    }
  }

  try {
    const pool = await readContextPool(poolPath, projectId);
    const result = await fn(pool);
    await writeContextPoolAtomic(poolPath, pool);
    return result;
  } finally {
    await fs.unlink(lockPath).catch(() => undefined);
  }
}
