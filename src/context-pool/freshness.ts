import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { assertContainedPath } from "../compiler/shared.js";
import {
  CONTEXT_POOL_MAX_FILES_PER_ENTRY,
  type ContextPoolEntry,
  type ContextPoolFileRef,
  type ContextPoolFreshnessStatus,
} from "../schema/context-pool.js";
import { isSafeRelativePosixPath } from "../schema/team.js";

export interface EntryFreshnessResult {
  status: ContextPoolFreshnessStatus;
  reason?: string;
  stalePaths?: string[];
}

export function computeSha256Hex(input: string | Buffer): string {
  const data =
    typeof input === "string"
      ? Buffer.from(input.replace(/\r\n/g, "\n"), "utf8")
      : input;
  return createHash("sha256").update(data).digest("hex");
}

function isErrno(err: unknown, ...codes: string[]): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

/**
 * Validates, resolves, hashes, deduplicates, and sorts workspace file dependencies.
 */
export async function captureFileRefs(
  projectRoot: string,
  rawPaths: readonly string[],
): Promise<{ refs: ContextPoolFileRef[]; totalBytes: number }> {
  if (rawPaths.length === 0) {
    return { refs: [], totalBytes: 0 };
  }

  const realRoot = await fs.realpath(path.resolve(projectRoot));
  const byPath = new Map<string, ContextPoolFileRef>();

  for (const rawPath of rawPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const absPath = assertContainedPath(
      projectRoot,
      trimmed,
      "contextPool.files",
    );
    const st = await fs.stat(absPath);
    if (!st.isFile()) {
      throw new Error(
        `Context pool file reference is not a regular file: ${trimmed}`,
      );
    }
    const realTarget = await fs.realpath(absPath);
    const relPosix = path.relative(realRoot, realTarget).replace(/\\/g, "/");
    if (!isSafeRelativePosixPath(relPosix)) {
      throw new Error(
        `Context pool file reference escapes project root or is invalid: ${trimmed}`,
      );
    }

    if (!byPath.has(relPosix)) {
      const content = await fs.readFile(absPath);
      byPath.set(relPosix, {
        path: relPosix,
        mtimeMs: st.mtimeMs,
        size: st.size,
        sha256: computeSha256Hex(content),
      });
    }
  }

  if (byPath.size > CONTEXT_POOL_MAX_FILES_PER_ENTRY) {
    throw new Error(
      `Context pool entry exceeds maximum of ${CONTEXT_POOL_MAX_FILES_PER_ENTRY} referenced files.`,
    );
  }

  const refs = [...byPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const totalBytes = refs.reduce((acc, ref) => acc + ref.size, 0);
  return { refs, totalBytes };
}

/**
 * Evaluates entry TTL and file-dependency freshness.
 * Uses size + mtimeMs fast path and SHA-256 fallback to tolerate git checkout / touch.
 */
export async function evaluateEntryFreshness(
  entry: ContextPoolEntry,
  projectRoot: string,
  nowMs = Date.now(),
  options?: { refreshMtime?: boolean },
): Promise<EntryFreshnessResult> {
  const expiresMs = Date.parse(entry.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    return { status: "expired", reason: "TTL expired" };
  }

  for (const ref of entry.files) {
    let absPath: string;
    try {
      absPath = assertContainedPath(projectRoot, ref.path, "contextPool.files");
    } catch {
      return {
        status: "stale",
        reason: "Path escapes project root",
        stalePaths: [ref.path],
      };
    }

    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(absPath);
    } catch (err) {
      if (isErrno(err, "ENOENT", "ENOTDIR")) {
        return {
          status: "stale",
          reason: "Referenced file missing",
          stalePaths: [ref.path],
        };
      }
      return {
        status: "stale",
        reason: "Referenced file missing",
        stalePaths: [ref.path],
      };
    }

    if (!st.isFile()) {
      return {
        status: "stale",
        reason: "Referenced file missing",
        stalePaths: [ref.path],
      };
    }

    if (st.size !== ref.size) {
      return {
        status: "stale",
        reason: "File size changed",
        stalePaths: [ref.path],
      };
    }

    if (Math.abs(st.mtimeMs - ref.mtimeMs) < 0.001) {
      continue;
    }

    const content = await fs.readFile(absPath);
    const actualSha256 = computeSha256Hex(content);
    if (actualSha256 !== ref.sha256) {
      return {
        status: "stale",
        reason: "File content changed",
        stalePaths: [ref.path],
      };
    }

    if (options?.refreshMtime) {
      ref.mtimeMs = st.mtimeMs;
    }
  }

  return { status: "fresh" };
}
