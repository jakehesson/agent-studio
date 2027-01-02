import fs from "node:fs";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
} from "../compiler/shared.js";

export type UiLintSeverity = "error" | "warn" | "info";

export type UiLintRuleId =
  | "font-size-below-floor"
  | "external-resource-csp"
  | "inline-event-handler"
  | "missing-focus-visible"
  | "unguarded-animation"
  | "hardcoded-100vh"
  | "missing-viewport-meta"
  | "img-missing-alt"
  | "raw-hex-color"
  | "transition-all"
  | "layout-property-animation"
  | "scale-zero-pop"
  | "unguarded-hover";

export const UI_LINT_RULE_IDS: readonly UiLintRuleId[] = [
  "font-size-below-floor",
  "external-resource-csp",
  "inline-event-handler",
  "missing-focus-visible",
  "unguarded-animation",
  "hardcoded-100vh",
  "missing-viewport-meta",
  "img-missing-alt",
  "raw-hex-color",
  "transition-all",
  "layout-property-animation",
  "scale-zero-pop",
  "unguarded-hover",
] as const;

export interface UiLintFinding {
  ruleId: UiLintRuleId;
  severity: UiLintSeverity;
  file: string;
  line: number;
  column: number;
  message: string;
  snippet: string;
}

export interface UiLintOptions {
  paths?: string[];
  mockupsOnly?: boolean;
  rules?: UiLintRuleId[];
  minFontPx?: number;
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface UiLintReport {
  schemaVersion: 1;
  projectRoot: string;
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  summary: { errors: number; warnings: number; infos: number };
  findings: UiLintFinding[];
}

const DEFAULT_MIN_FONT_PX = 11;
const DEFAULT_MAX_FILES = 250;
const DEFAULT_MAX_FILE_BYTES = 1_048_576; // 1 MiB
const MAX_SNIPPET_CHARS = 160;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-test",
  "build",
  "target",
  "out",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
]);

const SEVERITY_RANK: Record<UiLintSeverity, number> = {
  error: 0,
  warn: 1,
  info: 2,
};

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixRel(root: string, absPath: string): string {
  return path.relative(root, absPath).replace(/\\/g, "/");
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(
  lineStarts: number[],
  offset: number,
): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid]!;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineStarts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    column: offset - lineStart + 1,
  };
}

function extractSnippet(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  let lineEnd = text.indexOf("\n", offset);
  if (lineEnd === -1) lineEnd = text.length;
  const rawLine = text.slice(lineStart, lineEnd).replace(/\r$/, "").trim();
  if (rawLine.length <= MAX_SNIPPET_CHARS) {
    return rawLine;
  }
  return rawLine.slice(0, MAX_SNIPPET_CHARS - 3) + "...";
}

/**
 * Strips CSS block comments while preserving exact line and column indices.
 */
function stripCssCommentsPreserveLines(css: string): string {
  const out: string[] = [];
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i]!;
    const next = css[i + 1];
    if (quote) {
      out.push(ch);
      if (ch === "\\" && i + 1 < css.length) {
        out.push(css[i + 1]!);
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < css.length) {
        if (css[i] === "*" && css[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(css[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/**
 * Strips HTML comments (`<!-- ... -->`) while preserving exact line and column indices.
 */
function stripHtmlCommentsPreserveLines(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

/**
 * Returns a string of the exact same length as `html` where only `<style>...</style>`
 * inner CSS (comment-stripped) is kept and all other characters are spaces/newlines.
 */
function extractInlineStyleMask(htmlNoComments: string): {
  maskedCss: string;
  hasStyleBlock: boolean;
} {
  const chars = new Array<string>(htmlNoComments.length);
  for (let i = 0; i < htmlNoComments.length; i++) {
    chars[i] = htmlNoComments[i] === "\n" ? "\n" : " ";
  }
  let hasStyleBlock = false;
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = styleRe.exec(htmlNoComments)) !== null) {
    const inner = m[1] ?? "";
    const openEnd = m[0].indexOf(">") + 1;
    const contentStart = m.index + openEnd;
    const stripped = stripCssCommentsPreserveLines(inner);
    hasStyleBlock = true;
    for (let j = 0; j < stripped.length; j++) {
      chars[contentStart + j] = stripped[j]!;
    }
  }
  return { maskedCss: chars.join(""), hasStyleBlock };
}

/**
 * Replaces `<script>...</script>` and `<style>...</style>` inner bodies with spaces
 * (preserving newlines) so HTML tag scanners don't inspect JS/CSS code as HTML tags.
 */
function maskScriptAndStyleBodies(htmlNoComments: string): string {
  return htmlNoComments.replace(
    /(<(?:script|style)\b[^>]*>)([\s\S]*?)(<\/(?:script|style)>)/gi,
    (_full, open: string, body: string, close: string) =>
      open + body.replace(/[^\n]/g, " ") + close,
  );
}

function isRuleEnabled(
  allowlist: Set<UiLintRuleId> | null,
  ruleId: UiLintRuleId,
): boolean {
  return allowlist === null || allowlist.has(ruleId);
}

function parseDurationToMs(numStr: string, unit: string): number {
  const n = Number.parseFloat(numStr);
  if (!Number.isFinite(n)) return 0;
  return unit.toLowerCase() === "s" ? n * 1000 : n;
}

/**
 * Replaces single- and double-quoted CSS string contents (including quotes) with spaces
 * while preserving newlines and exact character offsets.
 */
function maskCssStringsPreserveLines(css: string): string {
  const out: string[] = [];
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < css.length) {
        out.push(" ", css[i + 1] === "\n" ? "\n" : " ");
        i += 2;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(" ");
      i++;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/**
 * Given an index pointing to `{` in a comment- and string-masked CSS buffer,
 * returns the exclusive end index of the balanced `{ ... }` block.
 */
function findBalancedBlockEnd(cleanCss: string, openBraceIndex: number): number {
  let depth = 0;
  for (let i = openBraceIndex; i < cleanCss.length; i++) {
    const ch = cleanCss[i];
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth <= 0) {
        return i + 1;
      }
    }
  }
  return cleanCss.length;
}

/**
 * Finds the opening `{` for an at-rule starting after its keyword (stopping at `;` or `}`).
 */
function findAtRuleOpenBrace(cleanCss: string, afterKeywordIdx: number): number {
  for (let i = afterKeywordIdx; i < cleanCss.length; i++) {
    const ch = cleanCss[i];
    if (ch === "{") return i;
    if (ch === ";" || ch === "}") return -1;
  }
  return -1;
}

/**
 * Returns `[start, end)` ranges of balanced `@media (...hover: hover...) { ... }` blocks.
 */
function computeHoverMediaRanges(
  cleanCss: string,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const mediaRe = /@media\b/gi;
  let m: RegExpExecArray | null;
  while ((m = mediaRe.exec(cleanCss)) !== null) {
    const afterKeyword = m.index + m[0].length;
    const openIdx = findAtRuleOpenBrace(cleanCss, afterKeyword);
    if (openIdx === -1) continue;
    const prelude = cleanCss.slice(afterKeyword, openIdx);
    if (!/hover\s*:\s*hover/i.test(prelude)) continue;
    const endIdx = findBalancedBlockEnd(cleanCss, openIdx);
    ranges.push({ start: openIdx, end: endIdx });
    mediaRe.lastIndex = endIdx;
  }
  return ranges;
}

function splitTopLevelComma(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

const LAYOUT_PROP_PATTERN =
  "(?:width|height|min-width|max-width|min-height|max-height|top|left|right|bottom|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?)";
const TRANSITION_LAYOUT_PROP_RE = new RegExp(
  `(?<![a-zA-Z-])${LAYOUT_PROP_PATTERN}(?![a-zA-Z-])`,
  "gi",
);
const KEYFRAME_LAYOUT_PROP_RE = new RegExp(
  `(?:^|[{;\\s])(?<![a-zA-Z-])(${LAYOUT_PROP_PATTERN})\\s*:`,
  "gi",
);
const SCALE_ZERO_FN_RE =
  /(?<![a-zA-Z-])scale(?:3d|X|Y|Z)?\(\s*0(?:\.0+)?\s*(?:,|\))/gi;

interface ScannedCssFile {
  relFile: string;
  rawText: string;
  strippedCss: string;
  lineStarts: number[];
  isInlineHtmlStyle: boolean;
}

function lintCssContent(
  ctx: ScannedCssFile,
  allowlist: Set<UiLintRuleId> | null,
  minFontPx: number,
  findings: UiLintFinding[],
): void {
  const { relFile, rawText, strippedCss, lineStarts, isInlineHtmlStyle } = ctx;
  const push = (
    ruleId: UiLintRuleId,
    severity: UiLintSeverity,
    offset: number,
    message: string,
  ) => {
    if (!isRuleEnabled(allowlist, ruleId)) return;
    const { line, column } = offsetToLineCol(lineStarts, offset);
    findings.push({
      ruleId,
      severity,
      file: relFile,
      line,
      column,
      message,
      snippet: extractSnippet(rawText, offset),
    });
  };

  // 1. font-size-below-floor
  if (isRuleEnabled(allowlist, "font-size-below-floor")) {
    const fontRe = /\bfont-size\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*px\b/gi;
    let m: RegExpExecArray | null;
    while ((m = fontRe.exec(strippedCss)) !== null) {
      const px = Number.parseFloat(m[1]!);
      if (Number.isFinite(px) && px > 0 && px < minFontPx) {
        push(
          "font-size-below-floor",
          "warn",
          m.index,
          `font-size ${m[1]}px is below the ${minFontPx}px legibility floor`,
        );
      }
    }
  }

  // 2. external-resource-csp (CSS @import / url(http...))
  if (isRuleEnabled(allowlist, "external-resource-csp")) {
    const cspSeverity: UiLintSeverity = isInlineHtmlStyle ? "error" : "warn";
    const importRe =
      /@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\/[^"')\s;]+/gi;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(strippedCss)) !== null) {
      push(
        "external-resource-csp",
        cspSeverity,
        m.index,
        "External @import URL violates strict CSP (default-src 'none')",
      );
    }
    const urlRe =
      /url\(\s*["']?\s*((?:https?:)?\/\/[^"')\s]+)\s*["']?\s*\)/gi;
    while ((m = urlRe.exec(strippedCss)) !== null) {
      push(
        "external-resource-csp",
        cspSeverity,
        m.index,
        `External url(${m[1]}) violates strict CSP (default-src 'none')`,
      );
    }
  }

  // 3. unguarded-animation
  if (
    isRuleEnabled(allowlist, "unguarded-animation") &&
    !/prefers-reduced-motion/i.test(strippedCss)
  ) {
    const keyframesRe = /@(?:-[a-z]+-)?keyframes\b/gi;
    let m: RegExpExecArray | null;
    while ((m = keyframesRe.exec(strippedCss)) !== null) {
      push(
        "unguarded-animation",
        "warn",
        m.index,
        "@keyframes declared without a @media (prefers-reduced-motion: reduce) guard in file",
      );
    }
    const animRe = /\banimation(?:-name)?\s*:\s*([^;}\n]+)/gi;
    while ((m = animRe.exec(strippedCss)) !== null) {
      const val = m[1]!.trim().toLowerCase();
      if (
        val &&
        val !== "none" &&
        val !== "initial" &&
        val !== "inherit" &&
        val !== "unset" &&
        val !== "revert"
      ) {
        push(
          "unguarded-animation",
          "warn",
          m.index,
          "CSS animation declared without a @media (prefers-reduced-motion: reduce) guard in file",
        );
      }
    }
    const transRe = /\btransition(?:-duration)?\s*:\s*([^;}\n]+)/gi;
    while ((m = transRe.exec(strippedCss)) !== null) {
      const val = m[1]!;
      if (/^\s*none\s*$/i.test(val)) continue;
      const durRe = /([0-9]+(?:\.[0-9]+)?)\s*(ms|s)\b/gi;
      let d: RegExpExecArray | null;
      let maxMs = 0;
      while ((d = durRe.exec(val)) !== null) {
        const ms = parseDurationToMs(d[1]!, d[2]!);
        if (ms > maxMs) maxMs = ms;
      }
      if (maxMs > 150) {
        push(
          "unguarded-animation",
          "warn",
          m.index,
          `Transition (${Math.round(maxMs)}ms > 150ms) lacks a @media (prefers-reduced-motion: reduce) guard in file`,
        );
      }
    }
  }

  // 4. hardcoded-100vh
  if (isRuleEnabled(allowlist, "hardcoded-100vh")) {
    const vhRe = /\b100vh\b/gi;
    let m: RegExpExecArray | null;
    while ((m = vhRe.exec(strippedCss)) !== null) {
      push(
        "hardcoded-100vh",
        "warn",
        m.index,
        "Prefer 100dvh over 100vh to avoid clipping behind mobile/foldable browser chrome",
      );
    }
  }

  // 5. raw-hex-color (advisory/info outside tokens.css)
  if (
    isRuleEnabled(allowlist, "raw-hex-color") &&
    !isInlineHtmlStyle &&
    path.posix.basename(relFile) !== "tokens.css"
  ) {
    // Match hex color literals inside property value contexts (preceded by `:`, whitespace, `,`, or `(`)
    const hexRe =
      /(?:[:\s,(])(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))\b/g;
    let m: RegExpExecArray | null;
    while ((m = hexRe.exec(strippedCss)) !== null) {
      const hex = m[1]!;
      const offset = m.index + m[0].indexOf(hex);
      // Skip if preceded by `{` (rare) or inside `url(#...)`
      const prefix = strippedCss.slice(Math.max(0, offset - 8), offset);
      if (/url\(\s*['"]?$/i.test(prefix)) continue;
      // Ensure we're inside a declaration block (after a `:` on the same rule line/statement)
      const lineStart = strippedCss.lastIndexOf("\n", offset) + 1;
      const beforeOnLine = strippedCss.slice(lineStart, offset);
      if (!beforeOnLine.includes(":")) continue;
      push(
        "raw-hex-color",
        "info",
        offset,
        `Raw hex color ${hex} outside tokens.css; prefer semantic CSS custom properties`,
      );
    }
  }

  const needsCleanCss =
    isRuleEnabled(allowlist, "transition-all") ||
    isRuleEnabled(allowlist, "layout-property-animation") ||
    isRuleEnabled(allowlist, "scale-zero-pop") ||
    isRuleEnabled(allowlist, "unguarded-hover");

  if (!needsCleanCss) return;

  const cleanCss = maskCssStringsPreserveLines(strippedCss);

  // 6. transition-all & 7a. layout-property-animation (transition / transition-property)
  if (
    isRuleEnabled(allowlist, "transition-all") ||
    isRuleEnabled(allowlist, "layout-property-animation")
  ) {
    const transPropRe =
      /(?<![a-zA-Z-])transition(?:-property)?\s*:\s*([^;}\n]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = transPropRe.exec(cleanCss)) !== null) {
      const rawVal = m[1]!;
      const entries = splitTopLevelComma(rawVal);

      if (isRuleEnabled(allowlist, "transition-all")) {
        if (entries.some((entry) => /^\s*all(?:\s|$)/i.test(entry))) {
          push(
            "transition-all",
            "warn",
            m.index,
            "Avoid transition: all; explicitly transition GPU-composited properties (transform, opacity, color)",
          );
        }
      }

      if (isRuleEnabled(allowlist, "layout-property-animation")) {
        const matchedProps: string[] = [];
        const seenProps = new Set<string>();
        for (const entry of entries) {
          const trimmed = entry.trim();
          if (!trimmed || /^\s*none\b/i.test(trimmed)) continue;
          const durMatch = trimmed.match(/([0-9]+(?:\.[0-9]+)?)\s*(ms|s)\b/i);
          if (
            durMatch &&
            parseDurationToMs(durMatch[1]!, durMatch[2]!) === 0
          ) {
            continue;
          }
          TRANSITION_LAYOUT_PROP_RE.lastIndex = 0;
          let pm: RegExpExecArray | null;
          while ((pm = TRANSITION_LAYOUT_PROP_RE.exec(trimmed)) !== null) {
            const prop = pm[0].toLowerCase();
            if (!seenProps.has(prop)) {
              seenProps.add(prop);
              matchedProps.push(prop);
            }
          }
        }
        if (matchedProps.length > 0) {
          push(
            "layout-property-animation",
            "warn",
            m.index,
            `Transitioning layout property (${matchedProps.join(", ")}) triggers layout/reflow; prefer transform/opacity`,
          );
        }
      }
    }
  }

  // 7b. layout-property-animation inside @keyframes bodies
  if (isRuleEnabled(allowlist, "layout-property-animation")) {
    const keyframesRe = /@(?:-[a-z]+-)?keyframes\b/gi;
    let km: RegExpExecArray | null;
    while ((km = keyframesRe.exec(cleanCss)) !== null) {
      const openIdx = findAtRuleOpenBrace(cleanCss, km.index + km[0].length);
      if (openIdx === -1) continue;
      const endIdx = findBalancedBlockEnd(cleanCss, openIdx);
      const body = cleanCss.slice(openIdx, endIdx);
      KEYFRAME_LAYOUT_PROP_RE.lastIndex = 0;
      let pm: RegExpExecArray | null;
      while ((pm = KEYFRAME_LAYOUT_PROP_RE.exec(body)) !== null) {
        const propName = pm[1]!;
        const propOffset = openIdx + pm.index + pm[0].indexOf(propName);
        push(
          "layout-property-animation",
          "warn",
          propOffset,
          `Animating layout property "${propName.toLowerCase()}" inside @keyframes triggers layout/reflow; prefer transform/opacity`,
        );
      }
      keyframesRe.lastIndex = endIdx;
    }
  }

  // 8. scale-zero-pop
  if (isRuleEnabled(allowlist, "scale-zero-pop")) {
    const transformRe = /(?<![a-zA-Z-])transform\s*:\s*([^;{}]+)/gi;
    let tm: RegExpExecArray | null;
    while ((tm = transformRe.exec(cleanCss)) !== null) {
      const val = tm[1]!;
      const valStart = tm.index + tm[0].indexOf(val);
      SCALE_ZERO_FN_RE.lastIndex = 0;
      let sm: RegExpExecArray | null;
      while ((sm = SCALE_ZERO_FN_RE.exec(val)) !== null) {
        push(
          "scale-zero-pop",
          "warn",
          valStart + sm.index,
          `Avoid zero-scale transform (${sm[0].replace(/\s+/g, "")}); start from scale(0.95) or scale(0.98) with opacity`,
        );
      }
    }

    const scalePropRe = /(?<![a-zA-Z-])scale\s*:\s*([^;{}]+)/gi;
    let spm: RegExpExecArray | null;
    while ((spm = scalePropRe.exec(cleanCss)) !== null) {
      const val = spm[1]!;
      if (/^\s*0(?:\.0+)?(?:\s|$)/.test(val)) {
        push(
          "scale-zero-pop",
          "warn",
          spm.index,
          `Avoid zero CSS scale (${val.trim()}); start from 0.95 or 0.98 with opacity`,
        );
      }
    }
  }

  // 9. unguarded-hover (at most 1 info finding per file)
  if (isRuleEnabled(allowlist, "unguarded-hover")) {
    const hoverRanges = computeHoverMediaRanges(cleanCss);
    const hoverRe = /:hover\b/gi;
    let unguardedCount = 0;
    let firstOffset = -1;
    let hm: RegExpExecArray | null;
    while ((hm = hoverRe.exec(cleanCss)) !== null) {
      const idx = hm.index;
      const guarded = hoverRanges.some((r) => idx >= r.start && idx < r.end);
      if (!guarded) {
        unguardedCount++;
        if (firstOffset === -1) {
          firstOffset = idx;
        }
      }
    }
    if (unguardedCount > 0) {
      push(
        "unguarded-hover",
        "info",
        firstOffset,
        `${unguardedCount} :hover selector${unguardedCount === 1 ? "" : "s"} outside @media (hover: hover) guard (sticky tap-hover risk on touch devices)`,
      );
    }
  }
}

function lintHtmlContent(
  relFile: string,
  rawText: string,
  allowlist: Set<UiLintRuleId> | null,
  minFontPx: number,
  findings: UiLintFinding[],
  cssContexts: ScannedCssFile[],
): void {
  const noComments = stripHtmlCommentsPreserveLines(rawText);
  const lineStarts = computeLineStarts(rawText);

  const push = (
    ruleId: UiLintRuleId,
    severity: UiLintSeverity,
    offset: number,
    message: string,
  ) => {
    if (!isRuleEnabled(allowlist, ruleId)) return;
    const { line, column } = offsetToLineCol(lineStarts, offset);
    findings.push({
      ruleId,
      severity,
      file: relFile,
      line,
      column,
      message,
      snippet: extractSnippet(rawText, offset),
    });
  };

  // Extract inline <style> blocks preserving line/col offsets
  const { maskedCss, hasStyleBlock } = extractInlineStyleMask(noComments);
  if (hasStyleBlock) {
    const cssCtx: ScannedCssFile = {
      relFile,
      rawText,
      strippedCss: maskedCss,
      lineStarts,
      isInlineHtmlStyle: true,
    };
    cssContexts.push(cssCtx);
    lintCssContent(cssCtx, allowlist, minFontPx, findings);
  }

  const tagScanHtml = maskScriptAndStyleBodies(noComments);

  // 1. external-resource-csp in HTML resource tags (<link>, <script>, <img>, <iframe>, <source>, <video>, <audio>, <embed>, <object>)
  if (isRuleEnabled(allowlist, "external-resource-csp")) {
    const resourceTagRe =
      /<(link|script|img|iframe|source|video|audio|embed|object)\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = resourceTagRe.exec(tagScanHtml)) !== null) {
      const tag = m[0];
      const attrMatch = tag.match(
        /\b(?:href|src|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
      );
      const urlVal = (
        attrMatch?.[1] ??
        attrMatch?.[2] ??
        attrMatch?.[3] ??
        ""
      ).trim();
      if (
        /^(?:https?:)?\/\//i.test(urlVal) ||
        /fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(urlVal)
      ) {
        push(
          "external-resource-csp",
          "error",
          m.index,
          `External resource "${urlVal}" in <${m[1]!.toLowerCase()}> violates strict mockup CSP (default-src 'none')`,
        );
      }
    }
  }

  // 2. inline-event-handler
  if (isRuleEnabled(allowlist, "inline-event-handler")) {
    const tagRe = /<[a-zA-Z][^>]*>/g;
    const handlerRe =
      /\s(on(?:click|dblclick|change|input|submit|reset|keydown|keyup|keypress|focus|blur|load|error|mouseover|mouseout|mouseenter|mouseleave|mousedown|mouseup|touchstart|touchend|pointerdown|pointerup|scroll|resize|wheel))\s*=/i;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(tagScanHtml)) !== null) {
      const attrMatch = m[0].match(handlerRe);
      if (attrMatch && attrMatch.index !== undefined) {
        push(
          "inline-event-handler",
          "error",
          m.index + attrMatch.index + 1,
          `Inline event handler "${attrMatch[1]}" violates strict CSP`,
        );
      }
    }
  }

  // 3. missing-viewport-meta
  if (isRuleEnabled(allowlist, "missing-viewport-meta")) {
    const hasDocRoot = /<(?:!doctype|html|head|body)\b/i.test(tagScanHtml);
    if (hasDocRoot) {
      const hasViewport =
        /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i.test(tagScanHtml);
      if (!hasViewport) {
        push(
          "missing-viewport-meta",
          "info",
          0,
          'Missing <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
        );
      }
    }
  }

  // 4. img-missing-alt
  if (isRuleEnabled(allowlist, "img-missing-alt")) {
    const imgRe = /<img\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(tagScanHtml)) !== null) {
      if (!/\balt\s*=/i.test(m[0])) {
        push(
          "img-missing-alt",
          "warn",
          m.index,
          "<img> element is missing an alt attribute",
        );
      }
    }
  }
}

function collectFilesSafe(
  root: string,
  explicitPaths: string[] | undefined,
  mockupsOnly: boolean,
  maxFiles: number,
  maxFileBytes: number,
): { files: string[]; skippedFiles: number; truncated: boolean } {
  const candidates =
    explicitPaths && explicitPaths.length > 0
      ? explicitPaths
      : mockupsOnly
        ? ["docs/mockups", "mockups"]
        : ["web/src", "docs/mockups"];

  const files: string[] = [];
  const seenFiles = new Set<string>();
  let skippedFiles = 0;
  let truncated = false;

  const isTargetExtension = (filePath: string): boolean => {
    const ext = path.extname(filePath).toLowerCase();
    if (mockupsOnly) {
      return ext === ".html" || ext === ".htm";
    }
    return ext === ".css" || ext === ".html" || ext === ".htm";
  };

  const visitDir = (dirAbs: string): void => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      skippedFiles++;
      return;
    }
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.name.startsWith(".")) continue;
      const childAbs = path.join(dirAbs, entry.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(childAbs);
      } catch {
        skippedFiles++;
        continue;
      }
      if (st.isSymbolicLink()) {
        skippedFiles++;
        continue;
      }
      if (st.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        visitDir(childAbs);
      } else if (st.isFile()) {
        if (!isTargetExtension(entry.name)) continue;
        if (st.size > maxFileBytes) {
          skippedFiles++;
          continue;
        }
        if (files.length >= maxFiles) {
          truncated = true;
          return;
        }
        const rel = toPosixRel(root, childAbs);
        if (!seenFiles.has(rel)) {
          seenFiles.add(rel);
          files.push(rel);
        }
      }
    }
  };

  for (const rawTarget of candidates) {
    if (truncated) break;
    const trimmed = rawTarget.trim();
    if (!trimmed) {
      throw new Error("Empty path entry in ui-lint paths.");
    }
    let targetAbs: string;
    if (trimmed === "." || trimmed === "./") {
      targetAbs = root;
      const st = fs.lstatSync(targetAbs);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlinked ui-lint root: ${targetAbs}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`ui-lint root is not a directory: ${targetAbs}`);
      }
      visitDir(targetAbs);
      continue;
    }

    targetAbs = assertContainedPath(root, trimmed, "ui-lint path");
    if (isSymlinkEscapingBase(root, targetAbs, "ui-lint path")) {
      throw new Error(
        `Symlink escape blocked for ui-lint path: "${trimmed}" resolves outside "${root}"`,
      );
    }

    let st: fs.Stats;
    try {
      st = fs.lstatSync(targetAbs);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === "ENOENT" && !explicitPaths) {
        continue;
      }
      throw new Error(`ui-lint path does not exist: ${trimmed}`);
    }

    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlinked ui-lint path: ${trimmed}`);
    }

    if (st.isDirectory()) {
      visitDir(targetAbs);
    } else if (st.isFile()) {
      if (!isTargetExtension(targetAbs)) continue;
      if (st.size > maxFileBytes) {
        skippedFiles++;
        continue;
      }
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const rel = toPosixRel(root, targetAbs);
      if (!seenFiles.has(rel)) {
        seenFiles.add(rel);
        files.push(rel);
      }
    }
  }

  files.sort(compareCodeUnits);
  return { files, skippedFiles, truncated };
}

export function runUiLint(
  projectRoot: string,
  options?: UiLintOptions,
): UiLintReport {
  const root = path.resolve(projectRoot);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory()) {
    throw new Error(`Project root is not a directory: ${root}`);
  }

  const minFontPx =
    typeof options?.minFontPx === "number" &&
    Number.isFinite(options.minFontPx) &&
    options.minFontPx > 0
      ? options.minFontPx
      : DEFAULT_MIN_FONT_PX;
  const maxFiles =
    typeof options?.maxFiles === "number" &&
    Number.isFinite(options.maxFiles) &&
    options.maxFiles >= 1
      ? Math.trunc(options.maxFiles)
      : DEFAULT_MAX_FILES;
  const maxFileBytes =
    typeof options?.maxFileBytes === "number" &&
    Number.isFinite(options.maxFileBytes) &&
    options.maxFileBytes >= 1
      ? Math.trunc(options.maxFileBytes)
      : DEFAULT_MAX_FILE_BYTES;
  const mockupsOnly = Boolean(options?.mockupsOnly);
  const allowlist =
    options?.rules && options.rules.length > 0 ? new Set(options.rules) : null;

  const { files, skippedFiles, truncated } = collectFilesSafe(
    root,
    options?.paths,
    mockupsOnly,
    maxFiles,
    maxFileBytes,
  );

  const findings: UiLintFinding[] = [];
  const cssContexts: ScannedCssFile[] = [];

  for (const relFile of files) {
    const absFile = assertContainedPath(root, relFile, "ui-lint file");
    const st = fs.lstatSync(absFile);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const rawText = fs.readFileSync(absFile, "utf8");
    const ext = path.extname(relFile).toLowerCase();

    if (ext === ".css") {
      const strippedCss = stripCssCommentsPreserveLines(rawText);
      const cssCtx: ScannedCssFile = {
        relFile,
        rawText,
        strippedCss,
        lineStarts: computeLineStarts(rawText),
        isInlineHtmlStyle: false,
      };
      cssContexts.push(cssCtx);
      lintCssContent(cssCtx, allowlist, minFontPx, findings);
    } else if (ext === ".html" || ext === ".htm") {
      lintHtmlContent(
        relFile,
        rawText,
        allowlist,
        minFontPx,
        findings,
        cssContexts,
      );
    }
  }

  // Global scanned-set check: missing-focus-visible
  if (
    isRuleEnabled(allowlist, "missing-focus-visible") &&
    cssContexts.length > 0
  ) {
    const hasFocusVisible = cssContexts.some((c) =>
      /:focus-visible\b/i.test(c.strippedCss),
    );
    if (!hasFocusVisible) {
      for (const c of cssContexts) {
        const match = c.strippedCss.match(
          /:(?:hover|focus)\b|\boutline\s*:\s*(?:none|0)\b/i,
        );
        if (match && match.index !== undefined) {
          const { line, column } = offsetToLineCol(c.lineStarts, match.index);
          findings.push({
            ruleId: "missing-focus-visible",
            severity: "warn",
            file: c.relFile,
            line,
            column,
            message:
              "Interactive :hover/:focus or outline:none styling found without any :focus-visible rule in scanned stylesheets",
            snippet: extractSnippet(c.rawText, match.index),
          });
          break;
        }
      }
    }
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = compareCodeUnits(a.file, b.file);
    if (fileDiff !== 0) return fileDiff;
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    return compareCodeUnits(a.ruleId, b.ruleId);
  });

  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const f of findings) {
    if (f.severity === "error") errors++;
    else if (f.severity === "warn") warnings++;
    else infos++;
  }

  return {
    schemaVersion: 1,
    projectRoot: root,
    scannedFiles: files.length,
    skippedFiles,
    truncated,
    summary: { errors, warnings, infos },
    findings,
  };
}
