import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ParsedFileUri {
  fsPath: string;
  startLine?: number;
  endLine?: number;
}

export type FileUriResolutionResult =
  | {
      ok: true;
      fsPath: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      ok: false;
      reason: string;
    };

const LINE_ANCHOR_RE = /^L(\d+)(?:-L?(\d+))?$/i;

function isWindowsDrivePath(p: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(p);
}

function toPositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return undefined;
}

export function getDefaultAllowedRoots(
  workspaceFolders: ReadonlyArray<string>,
  homeDir: string = os.homedir(),
): string[] {
  return [
    ...workspaceFolders.filter(
      (w) => typeof w === "string" && w.trim().length > 0,
    ),
    path.join(homeDir, ".gemini"),
    path.join(homeDir, ".claude"),
    path.join(homeDir, ".copilot"),
  ];
}

export function parseFileUri(
  rawUri: string,
  opts?: { startLine?: number; endLine?: number },
): { ok: true; value: ParsedFileUri } | { ok: false; reason: string } {
  const trimmed = rawUri.trim();
  if (!trimmed) {
    return { ok: false, reason: "Empty file URI" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Invalid file URI: ${trimmed}` };
  }

  if (parsed.protocol !== "file:") {
    return {
      ok: false,
      reason: `Unsupported URI scheme "${parsed.protocol}" (expected file:)`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "" && host !== "localhost") {
    return {
      ok: false,
      reason: `Remote file host "${parsed.hostname}" is not allowed`,
    };
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, reason: "Malformed percent-encoding in file URI" };
  }

  if (!decodedPathname) {
    return { ok: false, reason: "Missing path in file URI" };
  }

  // Strip leading slash on Windows drive paths: /d:/foo or /D:/foo -> d:/foo
  let fsPath = decodedPathname;
  if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(fsPath)) {
    fsPath = fsPath.slice(1);
  }

  // Guard against UNC paths encoded via extra leading slashes (e.g. file://///server/share)
  if (fsPath.startsWith("//") || fsPath.startsWith("\\\\")) {
    return { ok: false, reason: "Remote UNC paths are not allowed" };
  }

  const pathImpl = isWindowsDrivePath(fsPath) ? path.win32 : path;
  const resolvedFsPath = pathImpl.resolve(fsPath);

  let startLine = toPositiveInt(opts?.startLine);
  let endLine = toPositiveInt(opts?.endLine);

  if (startLine === undefined && parsed.hash) {
    const fragment = parsed.hash.slice(1);
    const m = LINE_ANCHOR_RE.exec(fragment);
    if (m?.[1]) {
      startLine = Number.parseInt(m[1], 10);
      if (m[2]) {
        endLine = Number.parseInt(m[2], 10);
      }
    }
  }

  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    endLine = startLine;
  }

  return {
    ok: true,
    value: {
      fsPath: resolvedFsPath,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    },
  };
}

function resolveRealContainmentPath(
  targetPath: string,
  pathImpl: typeof path.posix | typeof path.win32,
): string | null {
  const resolved = pathImpl.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Check if the leaf itself is a dangling symlink; refuse dangling symlinks.
    try {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink()) {
        return null;
      }
    } catch {
      // Leaf does not exist; inspect ancestors below.
    }
  }

  const trailing: string[] = [];
  let cur = resolved;
  while (true) {
    const parent = pathImpl.dirname(cur);
    if (parent === cur) {
      // Virtual path whose root/ancestors do not exist on this host (e.g. POSIX test path on Windows)
      return resolved;
    }
    trailing.unshift(pathImpl.basename(cur));
    cur = parent;
    try {
      const real = fs.realpathSync(cur);
      return pathImpl.join(real, ...trailing);
    } catch {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) {
          return null;
        }
      } catch {
        // Continue walking up
      }
    }
  }
}

export function isPathContainedInRoots(
  targetFsPath: string,
  allowedRoots: ReadonlyArray<string>,
): boolean {
  const useWin = isWindowsDrivePath(targetFsPath);
  const pathImpl = useWin ? path.win32 : path;
  const resolvedTarget = resolveRealContainmentPath(targetFsPath, pathImpl);
  if (!resolvedTarget) {
    return false;
  }
  const targetCmp =
    useWin || process.platform === "win32"
      ? resolvedTarget.toLowerCase()
      : resolvedTarget;

  for (const root of allowedRoots) {
    if (!root || !root.trim()) continue;
    const rootIsWin = isWindowsDrivePath(root);
    if (useWin !== rootIsWin && process.platform !== "win32") {
      continue;
    }
    const rootImpl = useWin || rootIsWin ? path.win32 : path;
    const resolvedRoot = resolveRealContainmentPath(root, rootImpl);
    if (!resolvedRoot) {
      continue;
    }
    const rootCmp =
      useWin || rootIsWin || process.platform === "win32"
        ? resolvedRoot.toLowerCase()
        : resolvedRoot;

    const rel = rootImpl.relative(rootCmp, targetCmp);
    if (rel === "" || (!rel.startsWith("..") && !rootImpl.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export function resolveAllowedFileUri(
  rawUri: string,
  allowedRoots: ReadonlyArray<string>,
  opts?: { startLine?: number; endLine?: number },
): FileUriResolutionResult {
  const parsed = parseFileUri(rawUri, opts);
  if (!parsed.ok) {
    return parsed;
  }
  if (!isPathContainedInRoots(parsed.value.fsPath, allowedRoots)) {
    return {
      ok: false,
      reason: `Blocked opening path outside workspace/.gemini/.claude/.copilot: ${parsed.value.fsPath}`,
    };
  }
  return {
    ok: true,
    fsPath: parsed.value.fsPath,
    ...(parsed.value.startLine !== undefined
      ? { startLine: parsed.value.startLine }
      : {}),
    ...(parsed.value.endLine !== undefined
      ? { endLine: parsed.value.endLine }
      : {}),
  };
}
