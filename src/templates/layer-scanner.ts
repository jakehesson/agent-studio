import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
} from "../compiler/shared.js";
import {
  type ArchitectureLayer,
  type ArchitectureProfile,
  type FitnessMode,
  resolveCallRuleMode,
} from "../schema/methodology.js";
import { isSafeRelativePosixPath } from "../schema/primitives.js";

export const DEFAULT_LAYER_SCAN_MAX_FILES = 5000;
export const DEFAULT_LAYER_SCAN_MAX_DEPTH = 16;
export const DEFAULT_LAYER_SCAN_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_LAYER_BASELINE_FILE = ".agent-studio-layer-baseline.json";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-test",
  "out",
  "build",
  "target",
  "coverage",
  ".next",
  ".turbo",
  ".agent-team",
  ".agents",
  ".claude",
  ".github",
  ".agent-studio",
]);

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "else",
  "do",
  "of",
]);

const TS_EXT_REWRITES: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

const PROBABLE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

export interface LayerScanViolation {
  edgeKey: string;
  fromFile: string;
  toFile: string;
  fromLayer: string;
  toLayer: string;
  specifier: string;
  line: number;
  isTypeOnly: boolean;
}

export interface LayerScanOptions {
  mode?: FitnessMode;
  baselineFile?: string;
  ignoreBaseline?: boolean;
  maxFiles?: number;
  maxDepth?: number;
  maxFileBytes?: number;
}

export interface LayerScanReport {
  ok: boolean;
  mode: FitnessMode;
  scannedFiles: number;
  scannedEdges: number;
  asyncOrEventEdges: number;
  baselineSuppressed: number;
  suppressedCount: number;
  skippedSymlinks: number;
  truncated: boolean;
  baselineFile?: string;
  baselinePath?: string;
  violations: LayerScanViolation[];
  status: "pass" | "warn" | "fail";
}

export type LayerScanResult = LayerScanReport;

export interface LayerBaselineDocument {
  version: 1;
  allowedViolations: string[];
}

export interface WriteLayerBaselineResult {
  baselineFile: string;
  baselinePath: string;
  absPath: string;
  count: number;
}

interface CompiledLayerMatcher {
  layer: ArchitectureLayer;
  rank: number;
  patterns: Array<{ regex: RegExp; literalPrefixLen: number }>;
}

interface ExtractedStringLiteral {
  value: string;
  line: number;
}

interface ExtractedImport {
  specifier: string;
  line: number;
  isTypeOnly: boolean;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

function compileGlobPattern(pattern: string): {
  regex: RegExp;
  literalPrefixLen: number;
} {
  const normalized = pattern.replace(/\*{3,}/g, "**");
  let literalPrefixLen = 0;
  let seenWildcard = false;
  let regexSrc = "^";

  for (let i = 0; i < normalized.length; ) {
    if (normalized.startsWith("**/", i)) {
      seenWildcard = true;
      regexSrc += "(?:[^/]+/)*";
      i += 3;
      continue;
    }
    if (normalized.startsWith("**", i)) {
      seenWildcard = true;
      regexSrc += ".*";
      i += 2;
      continue;
    }
    const ch = normalized[i]!;
    if (ch === "*") {
      seenWildcard = true;
      regexSrc += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      seenWildcard = true;
      regexSrc += "[^/]";
      i += 1;
      continue;
    }
    if (!seenWildcard) {
      literalPrefixLen += 1;
    }
    regexSrc += escapeRegexChar(ch);
    i += 1;
  }

  regexSrc += "$";
  return {
    regex: new RegExp(regexSrc),
    literalPrefixLen,
  };
}

function compileLayerMatchers(
  layers: readonly ArchitectureLayer[],
): CompiledLayerMatcher[] {
  const compiled: CompiledLayerMatcher[] = [];
  for (const layer of layers) {
    if (!layer.pathPatterns || layer.pathPatterns.length === 0) continue;
    compiled.push({
      layer,
      rank: layer.rank ?? 50,
      patterns: layer.pathPatterns.map(compileGlobPattern),
    });
  }
  return compiled;
}

function matchLayerForFile(
  relPosix: string,
  matchers: readonly CompiledLayerMatcher[],
): string | null {
  let bestLayerId: string | null = null;
  let bestPrefixLen = -1;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const entry of matchers) {
    let matchedPrefixLen = -1;
    for (const p of entry.patterns) {
      if (p.regex.test(relPosix) && p.literalPrefixLen > matchedPrefixLen) {
        matchedPrefixLen = p.literalPrefixLen;
      }
    }
    if (matchedPrefixLen < 0) continue;

    const better =
      matchedPrefixLen > bestPrefixLen ||
      (matchedPrefixLen === bestPrefixLen && entry.rank < bestRank) ||
      (matchedPrefixLen === bestPrefixLen &&
        entry.rank === bestRank &&
        bestLayerId !== null &&
        compareCodeUnits(entry.layer.id, bestLayerId) < 0);

    if (better || bestLayerId === null) {
      bestLayerId = entry.layer.id;
      bestPrefixLen = matchedPrefixLen;
      bestRank = entry.rank;
    }
  }

  return bestLayerId;
}

function discoverWorkspaceFiles(
  root: string,
  maxFiles: number,
  maxDepth: number,
  maxFileBytes: number,
): {
  files: string[];
  fileSet: Set<string>;
  skippedSymlinks: number;
  truncated: boolean;
} {
  const files: string[] = [];
  const fileSet = new Set<string>();
  let skippedSymlinks = 0;
  let truncated = false;
  let maxFilesReached = false;

  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(root);
  } catch {
    return { files, fileSet, skippedSymlinks, truncated };
  }
  if (!rootStat.isDirectory()) {
    return { files, fileSet, skippedSymlinks, truncated };
  }

  const visitDir = (dirAbs: string, relPrefix: string, depth: number): void => {
    if (maxFilesReached) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => compareCodeUnits(a.name, b.name));

    for (const entry of entries) {
      if (maxFilesReached) return;
      const entryName = entry.name;
      const absEntry = path.join(dirAbs, entryName);
      const relPosix = relPrefix ? `${relPrefix}/${entryName}` : entryName;

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(absEntry);
      } catch {
        continue;
      }

      if (lstat.isSymbolicLink() || isSymlinkEscapingBase(root, absEntry, "layer scanner")) {
        skippedSymlinks += 1;
        continue;
      }

      if (lstat.isDirectory()) {
        if (entryName.startsWith(".") || IGNORED_DIRS.has(entryName)) {
          continue;
        }
        if (depth >= maxDepth) {
          truncated = true;
          continue;
        }
        visitDir(absEntry, relPosix, depth + 1);
        continue;
      }

      if (!lstat.isFile()) continue;

      const ext = path.posix.extname(entryName).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(ext)) continue;

      try {
        assertContainedPath(root, relPosix, "layer scanner");
      } catch {
        skippedSymlinks += 1;
        continue;
      }

      if (files.length >= maxFiles) {
        truncated = true;
        maxFilesReached = true;
        return;
      }

      if (lstat.size > maxFileBytes) {
        truncated = true;
        continue;
      }

      files.push(relPosix);
      fileSet.add(relPosix);
    }
  };

  visitDir(root, "", 0);
  return { files, fileSet, skippedSymlinks, truncated };
}

/**
 * Single-pass lexical stripper that removes line/block comments and regex literals
 * while replacing static string literals with indexed placeholders ("__S_<idx>__")
 * and preserving exact newline line numbers.
 */
function stripCommentsAndCaptureStrings(source: string): {
  code: string;
  strings: ExtractedStringLiteral[];
} {
  const strings: ExtractedStringLiteral[] = [];
  const out: string[] = [];
  const templateBraceDepthStack: number[] = [];
  const len = source.length;
  let line = 1;
  let canStartRegex = true;
  let i = 0;

  const scanTemplateSegment = (): void => {
    const startLine = line;
    let value = "";
    let hasExpr = false;
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        if (i + 1 < len) {
          const next = source[i + 1]!;
          if (next === "\n") {
            line += 1;
            out.push("\n");
          } else {
            value += next;
          }
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === "`") {
        i += 1;
        if (!hasExpr) {
          const idx = strings.length;
          strings.push({ value, line: startLine });
          out.push(`"__S_${idx}__"`);
        } else {
          out.push(" __TPL_END__ ");
        }
        canStartRegex = false;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        hasExpr = true;
        templateBraceDepthStack.push(1);
        out.push(" ");
        i += 2;
        canStartRegex = true;
        return;
      }
      if (ch === "\n") {
        line += 1;
        out.push("\n");
      }
      value += ch;
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i]!;

    if (ch === "\n") {
      line += 1;
      out.push("\n");
      i += 1;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      out.push(ch === "\r" ? "" : ch);
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      out.push(" ");
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      out.push(" ");
      i += 2;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") {
          line += 1;
          out.push("\n");
        }
        i += 1;
      }
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex) {
      out.push(" __REGEX__ ");
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i]!;
        if (rc === "\\") {
          i += i + 1 < len ? 2 : 1;
          continue;
        }
        if (rc === "\n") {
          break;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          i += 1;
          while (i < len && /[A-Za-z]/.test(source[i]!)) {
            i += 1;
          }
          break;
        }
        i += 1;
      }
      canStartRegex = false;
      continue;
    }

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let value = "";
      i += 1;
      while (i < len) {
        const sc = source[i]!;
        if (sc === "\\") {
          if (i + 1 < len) {
            const next = source[i + 1]!;
            if (next === "\n") {
              line += 1;
              out.push("\n");
            } else {
              value += next;
            }
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (sc === quote) {
          i += 1;
          break;
        }
        if (sc === "\n") {
          // Unterminated single/double quoted string at EOL
          break;
        }
        value += sc;
        i += 1;
      }
      const idx = strings.length;
      strings.push({ value, line: startLine });
      out.push(`"__S_${idx}__"`);
      canStartRegex = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      i += 1;
      scanTemplateSegment();
      continue;
    }

    // Braces inside template interpolation
    if (templateBraceDepthStack.length > 0) {
      if (ch === "{") {
        templateBraceDepthStack[templateBraceDepthStack.length - 1]! += 1;
        out.push("{");
        i += 1;
        canStartRegex = true;
        continue;
      }
      if (ch === "}") {
        const nextDepth =
          templateBraceDepthStack[templateBraceDepthStack.length - 1]! - 1;
        if (nextDepth <= 0) {
          templateBraceDepthStack.pop();
          i += 1;
          out.push(" ");
          scanTemplateSegment();
          continue;
        }
        templateBraceDepthStack[templateBraceDepthStack.length - 1] = nextDepth;
        out.push("}");
        i += 1;
        canStartRegex = false;
        continue;
      }
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[\w$]/.test(source[end]!)) {
        end += 1;
      }
      const ident = source.slice(i, end);
      out.push(ident);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(ident);
      i = end;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[0-9a-fA-FxXoObBn._]/.test(source[end]!)) {
        end += 1;
      }
      out.push(source.slice(i, end));
      canStartRegex = false;
      i = end;
      continue;
    }

    out.push(ch);
    canStartRegex = ch !== ")" && ch !== "]" && ch !== "}";
    i += 1;
  }

  return { code: out.join(""), strings };
}

function areNamedSpecifiersAllTypeOnly(clauseBody: string): boolean {
  const trimmed = clauseBody.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return false;
  const parts = inner
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return false;
  return parts.every((part) => /^type\s+/.test(part));
}

function extractStaticImports(source: string): ExtractedImport[] {
  const { code, strings } = stripCommentsAndCaptureStrings(source);
  const found: ExtractedImport[] = [];

  const pushMatch = (idxRaw: string | undefined, isTypeOnly: boolean): void => {
    if (!idxRaw) return;
    const idx = Number.parseInt(idxRaw, 10);
    const entry = strings[idx];
    if (!entry) return;
    found.push({
      specifier: entry.value,
      line: entry.line,
      isTypeOnly,
    });
  };

  // 1. import ... from "__S_idx__"
  const importFromRe =
    /\bimport\s+(type\s+)?((?:[A-Za-z_$][\w$]*|\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\})(?:\s*,\s*(?:[A-Za-z_$][\w$]*|\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}))*)\s+from\s+"__S_(\d+)__"/g;
  for (const m of code.matchAll(importFromRe)) {
    const isTopType = Boolean(m[1]);
    const clause = m[2] ?? "";
    const isInlineAllType = !isTopType && areNamedSpecifiersAllTypeOnly(clause);
    pushMatch(m[3], isTopType || isInlineAllType);
  }

  // 2. Side-effect import "__S_idx__"
  const sideEffectImportRe = /(?:^|[^.\w$])import\s+"__S_(\d+)__"/g;
  for (const m of code.matchAll(sideEffectImportRe)) {
    pushMatch(m[1], false);
  }

  // 3. export ... from "__S_idx__"
  const exportFromRe =
    /\bexport\s+(type\s+)?(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s+"__S_(\d+)__"/g;
  for (const m of code.matchAll(exportFromRe)) {
    const isTopType = Boolean(m[1]);
    const clause = m[2] ?? "";
    const isInlineAllType = !isTopType && areNamedSpecifiersAllTypeOnly(clause);
    pushMatch(m[3], isTopType || isInlineAllType);
  }

  // 4. require("__S_idx__")
  const requireRe = /(?:^|[^.\w$])require\s*\(\s*"__S_(\d+)__"\s*\)/g;
  for (const m of code.matchAll(requireRe)) {
    pushMatch(m[1], false);
  }

  // 5. Static import("__S_idx__")
  const dynamicImportRe =
    /(?:^|[^.\w$])import\s*\(\s*"__S_(\d+)__"(?:\s*,[^)]*)?\)/g;
  for (const m of code.matchAll(dynamicImportRe)) {
    pushMatch(m[1], false);
  }

  found.sort(
    (a, b) => a.line - b.line || compareCodeUnits(a.specifier, b.specifier),
  );
  return found;
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("./") ||
    specifier.startsWith("../")
  );
}

function resolveRelativeTarget(
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
): string | null {
  if (!isRelativeSpecifier(specifier)) return null;
  const fromDir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(fromDir, specifier));

  if (
    !joined ||
    joined === ".." ||
    joined.startsWith("../") ||
    path.posix.isAbsolute(joined)
  ) {
    return null;
  }

  const normalizedTarget = joined.replace(/\/+$/, "");

  // 1. Exact match
  if (normalizedTarget !== "." && fileSet.has(normalizedTarget)) {
    return normalizedTarget;
  }

  // 2. TypeScript NodeNext extension rewrite (.js -> .ts/.tsx, .mjs -> .mts, .cjs -> .cts)
  const ext = path.posix.extname(normalizedTarget).toLowerCase();
  const rewrites = TS_EXT_REWRITES[ext];
  if (rewrites) {
    const stem = normalizedTarget.slice(0, -ext.length);
    for (const candidateExt of rewrites) {
      const candidate = `${stem}${candidateExt}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }

  // 3. Extension & directory index probing
  if (normalizedTarget !== ".") {
    for (const probeExt of PROBABLE_EXTENSIONS) {
      const candidate = `${normalizedTarget}${probeExt}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }

  const indexPrefix = normalizedTarget === "." ? "" : `${normalizedTarget}/`;
  for (const probeExt of PROBABLE_EXTENSIONS) {
    const candidate = `${indexPrefix}index${probeExt}`;
    if (fileSet.has(candidate)) return candidate;
  }

  return null;
}

function loadBaselineAllowedSet(
  root: string,
  baselineRel: string,
): Set<string> {
  if (!isSafeRelativePosixPath(baselineRel)) {
    throw new Error(
      `Invalid baseline file path "${baselineRel}": must be a safe relative POSIX path.`,
    );
  }
  const absBaseline = assertContainedPath(root, baselineRel, "layer baseline");
  if (isSymlinkEscapingBase(root, absBaseline, "layer baseline")) {
    throw new Error(
      `Symlink escape blocked for layer baseline: "${baselineRel}"`,
    );
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absBaseline);
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return new Set();
    }
    throw err;
  }

  if (lstat.isSymbolicLink()) {
    throw new Error(
      `Symlinked layer baseline is not allowed: "${baselineRel}"`,
    );
  }
  if (!lstat.isFile()) {
    throw new Error(
      `Layer baseline path is not a regular file: "${baselineRel}"`,
    );
  }

  const raw = fs.readFileSync(absBaseline, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Invalid layer baseline JSON in "${baselineRel}": expected object.`,
    );
  }
  const allowedRaw = (parsed as { allowedViolations?: unknown })
    .allowedViolations;
  if (!Array.isArray(allowedRaw)) {
    throw new Error(
      `Invalid layer baseline JSON in "${baselineRel}": expected "allowedViolations" array.`,
    );
  }

  const allowed = new Set<string>();
  for (const item of allowedRaw) {
    if (typeof item === "string" && item.length > 0) {
      allowed.add(item);
    }
  }
  return allowed;
}

function isRetryableFsErr(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Brief bounded spin for Windows transient file watcher lock on atomic rename
  }
}

export function writeLayerBaseline(
  projectRoot: string,
  reportOrEdgeKeys:
    | Pick<LayerScanReport, "violations" | "baselineFile">
    | readonly string[],
  baselineFile?: string,
): WriteLayerBaselineResult {
  const root = path.resolve(projectRoot);
  const inferredFile = Array.isArray(reportOrEdgeKeys)
    ? undefined
    : (reportOrEdgeKeys as Pick<LayerScanReport, "baselineFile">).baselineFile;
  const targetRel =
    baselineFile ?? inferredFile ?? DEFAULT_LAYER_BASELINE_FILE;

  if (!isSafeRelativePosixPath(targetRel)) {
    throw new Error(
      `Invalid baseline file path "${targetRel}": must be a safe relative POSIX path.`,
    );
  }

  const absPath = assertContainedPath(root, targetRel, "layer baseline");
  if (isSymlinkEscapingBase(root, absPath, "layer baseline")) {
    throw new Error(
      `Symlink escape blocked for layer baseline: "${targetRel}"`,
    );
  }

  try {
    const existing = fs.lstatSync(absPath);
    if (existing.isSymbolicLink()) {
      throw new Error(
        `Refusing to overwrite symlinked layer baseline: "${targetRel}"`,
      );
    }
  } catch (err) {
    if (
      !(
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      )
    ) {
      throw err;
    }
  }

  const rawKeys = Array.isArray(reportOrEdgeKeys)
    ? reportOrEdgeKeys
    : (reportOrEdgeKeys as Pick<LayerScanReport, "violations">).violations.map(
        (v) => v.edgeKey,
      );
  const allowedViolations = Array.from(
    new Set(rawKeys.filter((k) => typeof k === "string" && k.length > 0)),
  ).sort(compareCodeUnits);

  const doc: LayerBaselineDocument = {
    version: 1,
    allowedViolations,
  };

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, absPath);
      return {
        baselineFile: targetRel,
        baselinePath: targetRel,
        absPath,
        count: allowedViolations.length,
      };
    } catch (err) {
      if (isRetryableFsErr(err) && attempt < 6) {
        sleepSync(15 * attempt);
        continue;
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  throw new Error(`Failed to atomically write layer baseline "${targetRel}".`);
}

export type LayerScannerArchitecture = Pick<
  ArchitectureProfile,
  "layers" | "callRules" | "defaultCallPolicy"
> &
  Partial<Pick<ArchitectureProfile, "closedLayers" | "fitnessFunctions">>;

/**
 * Pure Node/TS bounded, symlink-safe architecture layer import scanner.
 * Discovers relative ES/CJS imports and evaluates cross-layer call rules.
 */
export function scanArchitectureLayers(
  projectRoot: string,
  architecture: LayerScannerArchitecture,
  opts?: LayerScanOptions,
): LayerScanReport {
  const root = path.resolve(projectRoot);
  const mode: FitnessMode =
    opts?.mode ?? architecture.fitnessFunctions?.mode ?? "warn";
  const maxFiles = Math.max(
    1,
    opts?.maxFiles ?? DEFAULT_LAYER_SCAN_MAX_FILES,
  );
  const maxDepth = Math.max(
    0,
    opts?.maxDepth ?? DEFAULT_LAYER_SCAN_MAX_DEPTH,
  );
  const maxFileBytes = Math.max(
    1,
    opts?.maxFileBytes ?? DEFAULT_LAYER_SCAN_MAX_FILE_BYTES,
  );

  const effectiveBaselineFile = opts?.ignoreBaseline
    ? undefined
    : (opts?.baselineFile ?? architecture.fitnessFunctions?.baselineFile);
  const allowedBaseline = effectiveBaselineFile
    ? loadBaselineAllowedSet(root, effectiveBaselineFile)
    : new Set<string>();

  const discovery = discoverWorkspaceFiles(
    root,
    maxFiles,
    maxDepth,
    maxFileBytes,
  );
  const matchers = compileLayerMatchers(architecture.layers);

  const fileLayerMap = new Map<string, string>();
  for (const relFile of discovery.files) {
    const layerId = matchLayerForFile(relFile, matchers);
    if (layerId) {
      fileLayerMap.set(relFile, layerId);
    }
  }

  const explicitSelfRules = new Set<string>();
  for (const rule of architecture.callRules) {
    if (rule.from !== "*" && rule.from === rule.to && rule.mode !== "allowed") {
      explicitSelfRules.add(rule.from);
    }
  }

  let scannedEdges = 0;
  let asyncOrEventEdges = 0;
  let baselineSuppressed = 0;
  const violations: LayerScanViolation[] = [];

  for (const fromFile of discovery.files) {
    const fromLayer = fileLayerMap.get(fromFile);
    if (!fromLayer) continue;

    const absFrom = assertContainedPath(root, fromFile, "layer scanner");
    let source: string;
    try {
      source = fs.readFileSync(absFrom, "utf8");
    } catch {
      continue;
    }

    const extracted = extractStaticImports(source);
    const perTarget = new Map<string, ExtractedImport>();
    for (const imp of extracted) {
      const toFile = resolveRelativeTarget(
        fromFile,
        imp.specifier,
        discovery.fileSet,
      );
      if (!toFile) continue;
      const existing = perTarget.get(toFile);
      if (!existing) {
        perTarget.set(toFile, imp);
      } else {
        perTarget.set(toFile, {
          specifier: existing.line <= imp.line ? existing.specifier : imp.specifier,
          line: Math.min(existing.line, imp.line),
          isTypeOnly: existing.isTypeOnly && imp.isTypeOnly,
        });
      }
    }

    for (const [toFile, imp] of perTarget.entries()) {
      const toLayer = fileLayerMap.get(toFile);
      if (!toLayer) continue;

      scannedEdges += 1;

      if (fromLayer === toLayer && !explicitSelfRules.has(fromLayer)) {
        continue;
      }

      const callMode = resolveCallRuleMode(architecture, fromLayer, toLayer);
      if (callMode === "allowed") {
        continue;
      }
      if (callMode === "async" || callMode === "events") {
        asyncOrEventEdges += 1;
        continue;
      }

      const edgeKey = `${fromFile}->${toFile}`;
      if (allowedBaseline.has(edgeKey)) {
        baselineSuppressed += 1;
        continue;
      }

      violations.push({
        edgeKey,
        fromFile,
        toFile,
        fromLayer,
        toLayer,
        specifier: imp.specifier,
        line: imp.line,
        isTypeOnly: imp.isTypeOnly,
      });
    }
  }

  violations.sort(
    (a, b) =>
      compareCodeUnits(a.edgeKey, b.edgeKey) ||
      a.line - b.line ||
      compareCodeUnits(a.specifier, b.specifier),
  );

  const status: LayerScanReport["status"] =
    mode === "error" && violations.length > 0
      ? "fail"
      : mode === "warn" && violations.length > 0
        ? "warn"
        : "pass";
  const ok = status !== "fail";

  return {
    ok,
    mode,
    scannedFiles: discovery.files.length,
    scannedEdges,
    asyncOrEventEdges,
    baselineSuppressed,
    suppressedCount: baselineSuppressed,
    skippedSymlinks: discovery.skippedSymlinks,
    truncated: discovery.truncated,
    ...(effectiveBaselineFile
      ? {
          baselineFile: effectiveBaselineFile,
          baselinePath: effectiveBaselineFile,
        }
      : {}),
    violations,
    status,
  };
}

export const scanLayerImports = scanArchitectureLayers;
