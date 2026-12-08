import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export const MAX_CONTEXT_POOL_HASH_FILE_BYTES = 16 * 1024 * 1024;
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

function computeFileSha256Streaming(
  absPath: string,
  maxBytes = MAX_CONTEXT_POOL_HASH_FILE_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let totalBytes = 0;
    const stream = fsSync.createReadStream(absPath);
    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        stream.destroy(
          new Error(
            `Context pool file exceeds ${maxBytes} byte hash cap: ${absPath}`,
          ),
        );
        return;
      }
      hash.update(buf);
    });
    stream.on("error", (err) => reject(err));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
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
    const lst = await fs.lstat(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(
        `Context pool file reference must be a regular non-symlink file: ${trimmed}`,
      );
    }
    if (lst.size > MAX_CONTEXT_POOL_HASH_FILE_BYTES) {
      throw new Error(
        `Context pool file exceeds 16 MiB cap: ${trimmed}`,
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
      const sha256 = await computeFileSha256Streaming(
        absPath,
        MAX_CONTEXT_POOL_HASH_FILE_BYTES,
      );
      byPath.set(relPosix, {
        path: relPosix,
        mtimeMs: lst.mtimeMs,
        size: lst.size,
        sha256,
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

    let st: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      st = await fs.lstat(absPath);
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

    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        status: "stale",
        reason: "Referenced file missing or symlink blocked",
        stalePaths: [ref.path],
      };
    }

    if (st.size > MAX_CONTEXT_POOL_HASH_FILE_BYTES) {
      return {
        status: "stale",
        reason: "Referenced file exceeds 16 MiB cap",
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

    let actualSha256: string;
    try {
      actualSha256 = await computeFileSha256Streaming(
        absPath,
        MAX_CONTEXT_POOL_HASH_FILE_BYTES,
      );
    } catch {
      return {
        status: "stale",
        reason: "Referenced file unreadable",
        stalePaths: [ref.path],
      };
    }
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
