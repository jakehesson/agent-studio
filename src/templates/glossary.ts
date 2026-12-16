import fs from "node:fs";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
  sanitizeManagedMarkdownField,
} from "../compiler/shared.js";
import type { ArchitectureGlossary } from "../schema/methodology.js";
import { SafeRelativePosixPathSchema } from "../schema/primitives.js";
import type { TeamManifest } from "../schema/team.js";

export const DEFAULT_GLOSSARY_PATH = "docs/GLOSSARY.md";
export const DEFAULT_GLOSSARY_MAX_BYTES = 4096;

export type GlossaryStatusKind = "disabled" | "ok" | "missing" | "oversized";

export interface GlossaryStatus {
  enabled: boolean;
  path: string;
  exists: boolean;
  bytes: number;
  maxBytes: number;
  status: GlossaryStatusKind;
  warnings: string[];
}

export type GlossaryScaffoldAction =
  | "created"
  | "skipped_exists"
  | "overwritten";

export interface GlossaryScaffoldResult {
  status: GlossaryScaffoldAction;
  path: string;
  bytes: number;
}

function resolveMaxBytes(rawMaxBytes?: number): number {
  if (typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes)) {
    return Math.max(512, Math.min(32768, Math.trunc(rawMaxBytes)));
  }
  return DEFAULT_GLOSSARY_MAX_BYTES;
}

export function formatGlossarySummaryMeta(
  glossary?: Partial<ArchitectureGlossary> | null,
): { safePath: string; maxBytes: number } | null {
  if (glossary?.enabled !== true) return null;
  const safePath = sanitizeManagedMarkdownField(
    glossary.path ?? DEFAULT_GLOSSARY_PATH,
    { inlineCode: true },
  );
  const maxBytes = resolveMaxBytes(glossary.maxBytes);
  return { safePath, maxBytes };
}

function resolveSafeGlossaryTarget(
  projectRoot: string,
  rawPath?: string,
): { relPath: string; absPath: string } {
  const candidate = rawPath ?? DEFAULT_GLOSSARY_PATH;
  const parsed = SafeRelativePosixPathSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `Unsafe glossary path "${candidate}": ${parsed.error.issues[0]?.message ?? "invalid relative POSIX path"}`,
    );
  }
  const relPath = parsed.data;
  const absPath = assertContainedPath(projectRoot, relPath, "glossary path");
  if (isSymlinkEscapingBase(projectRoot, absPath, "glossary path")) {
    throw new Error(
      `Symlink escape blocked for glossary path: "${relPath}" resolves outside "${path.resolve(projectRoot)}"`,
    );
  }
  return { relPath, absPath };
}

/**
 * Pure template renderer for an optional, compact (< 600 B) domain glossary starter.
 */
export function renderGlossaryTemplate(manifest?: TeamManifest): string {
  const rawTitle = manifest?.project?.title?.trim();
  const safeTitle = rawTitle ? sanitizeManagedMarkdownField(rawTitle) : "";
  const heading = safeTitle
    ? `# Domain Glossary — ${safeTitle}`
    : "# Domain Glossary";
  const maxBytes = resolveMaxBytes(manifest?.architecture?.glossary?.maxBytes);
  const kbLabel =
    maxBytes % 1024 === 0
      ? `${maxBytes / 1024} KB`
      : `${(maxBytes / 1024).toFixed(1)} KB`;

  return [
    heading,
    "",
    `> Keep <= ${kbLabel} (${maxBytes} B). Read on-demand in \`design\` & code review only.`,
    "",
    "## Domain Terms",
    "| Term | Definition | Owner / Layer |",
    "| :--- | :--- | :--- |",
    "| `Term` | Canonical definition for cross-layer alignment | `domain` |",
    "",
    "## Services & Components",
    "- List canonical service/module names matching declared architecture layers.",
    "",
    "## Deprecated / Forbidden Aliases",
    "- Map legacy or ambiguous aliases to their canonical term above.",
    "",
  ].join("\n");
}

/**
 * Bounded, symlink-safe status inspector for the optional domain glossary.
 * Never reads file contents or injects glossary terms into routine context.
 */
export function inspectGlossaryStatus(
  projectRoot: string,
  glossaryConfig?: Partial<ArchitectureGlossary> | null,
): GlossaryStatus {
  const maxBytes = resolveMaxBytes(glossaryConfig?.maxBytes);
  const rawPath = glossaryConfig?.path ?? DEFAULT_GLOSSARY_PATH;

  if (glossaryConfig?.enabled !== true) {
    return {
      enabled: false,
      path: rawPath,
      exists: false,
      bytes: 0,
      maxBytes,
      status: "disabled",
      warnings: [],
    };
  }

  const { relPath, absPath } = resolveSafeGlossaryTarget(projectRoot, rawPath);

  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return {
        enabled: true,
        path: relPath,
        exists: false,
        bytes: 0,
        maxBytes,
        status: "missing",
        warnings: [
          `Domain glossary "${relPath}" is enabled but missing. Scaffold it on-demand without exceeding ${maxBytes} B.`,
        ],
      };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    if (isSymlinkEscapingBase(projectRoot, absPath, "glossary path")) {
      throw new Error(
        `Symlink escape blocked for glossary path: "${relPath}" resolves outside "${path.resolve(projectRoot)}"`,
      );
    }
    st = fs.statSync(absPath);
  }

  if (!st.isFile()) {
    return {
      enabled: true,
      path: relPath,
      exists: false,
      bytes: 0,
      maxBytes,
      status: "missing",
      warnings: [`Domain glossary target "${relPath}" exists but is not a regular file.`],
    };
  }

  const bytes = st.size;
  if (bytes > maxBytes) {
    return {
      enabled: true,
      path: relPath,
      exists: true,
      bytes,
      maxBytes,
      status: "oversized",
      warnings: [
        `Domain glossary "${relPath}" is ${bytes} B, exceeding maxBytes (${maxBytes} B). Trim or move details into specs/ADRs.`,
      ],
    };
  }

  return {
    enabled: true,
    path: relPath,
    exists: true,
    bytes,
    maxBytes,
    status: "ok",
    warnings: [],
  };
}

/**
 * Safely scaffolds the starter domain glossary inside the workspace root.
 */
export function scaffoldGlossaryIfMissing(
  projectRoot: string,
  manifest?: TeamManifest,
  opts?: { force?: boolean; path?: string },
): GlossaryScaffoldResult {
  const rawPath =
    opts?.path ?? manifest?.architecture?.glossary?.path ?? DEFAULT_GLOSSARY_PATH;
  const { relPath, absPath } = resolveSafeGlossaryTarget(projectRoot, rawPath);

  let existed = false;
  let existingSize = 0;
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing to read or overwrite symlinked glossary path: "${relPath}"`,
      );
    }
    if (!st.isFile()) {
      throw new Error(
        `Glossary target "${relPath}" exists and is not a regular file.`,
      );
    }
    existed = true;
    existingSize = st.size;
  } catch (err) {
    if (
      !err ||
      typeof err !== "object" ||
      !("code" in err) ||
      (err as { code?: unknown }).code !== "ENOENT"
    ) {
      throw err;
    }
  }

  if (existed && !opts?.force) {
    return {
      status: "skipped_exists",
      path: relPath,
      bytes: existingSize,
    };
  }

  const content = renderGlossaryTemplate(manifest);
  const bytes = Buffer.byteLength(content, "utf8");
  const parentDir = path.dirname(absPath);
  fs.mkdirSync(parentDir, { recursive: true });
  // Re-verify containment after directory creation
  assertContainedPath(projectRoot, relPath, "glossary path");

  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }

  return {
    status: existed ? "overwritten" : "created",
    path: relPath,
    bytes,
  };
}
