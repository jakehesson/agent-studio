import { createHash } from "node:crypto";
import path from "node:path";
import {
  IMAGE_MEDIA_EXTS,
  IMAGE_MIME_BY_EXT,
  type MediaRef,
  type MediaRefAction,
  type MediaRefStatus,
} from "../schema/telemetry.js";
import { parseMessageEnvelope, type MessageAttachment } from "./message-envelope.js";
import { resolveMcpToolAndArgs, unquoteArg } from "./types.js";

export const MAX_MEDIA_REFS_PER_EVENT = 24;
export const MAX_MEDIA_SOURCE_PATHS = 8;

const IMAGE_EXT_SET = new Set<string>(IMAGE_MEDIA_EXTS);
const IMAGE_EXT_PATTERN = IMAGE_MEDIA_EXTS.map((e) => e.slice(1)).join("|");

export type MediaToolClass = "create" | "edit" | "examine" | "none";

type MediaToolCategory =
  | "image_gen"
  | "image_edit"
  | "screenshot"
  | "file_write"
  | "file_edit"
  | "examine"
  | "none";

interface MediaToolDetail {
  toolClass: MediaToolClass;
  category: MediaToolCategory;
  effectiveTool: string;
  effectiveArgs: Record<string, unknown>;
}

export interface NormalizedMediaPath {
  canonicalKey: string;
  normalizedPath: string;
  isAbsolute: boolean;
}

const IMAGE_GEN_TOOLS = new Set([
  "generate_image",
  "create_image",
  "ideogram_generate",
  "image_gen",
]);

const IMAGE_EDIT_TOOLS = new Set([
  "edit_image",
  "modify_image",
  "upscale_image",
  "inpaint_image",
]);

const SCREENSHOT_TOOLS = new Set([
  "take_screenshot",
  "screenshot",
  "capture_screenshot",
  "browser_take_screenshot",
  "page_screenshot",
]);

const FILE_WRITE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "write",
  "create",
  "create_file",
  "copilot_createfile",
  "edit/createfile",
  "save_image",
]);

const FILE_EDIT_TOOLS = new Set([
  "edit_file",
  "edit",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "copilot_edit",
  "copilot_applypatch",
  "copilot_replacestring",
  "copilot_multireplacestring",
  "edit/editfiles",
  "multiedit",
  "notebookedit",
  "str_replace",
]);

const EXAMINE_TOOLS = new Set([
  "read_file",
  "view_file",
  "read",
  "view",
  "copilot_readfile",
]);

const KNOWN_SLASH_TOOLS = new Set([
  "edit/createfile",
  "edit/editfiles",
  "execute/runinterminal",
  "agent/runsubagent",
]);

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

function stripWrappingQuotes(raw: string): string {
  let s = unquoteArg(raw).trim();
  for (let i = 0; i < 2; i++) {
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith("`") && s.endsWith("`"))
    ) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function stripQueryAndHash(raw: string): string {
  const qIdx = raw.indexOf("?");
  const hIdx = raw.indexOf("#");
  const cut =
    qIdx >= 0 && hIdx >= 0
      ? Math.min(qIdx, hIdx)
      : qIdx >= 0
        ? qIdx
        : hIdx;
  return cut >= 0 ? raw.slice(0, cut) : raw;
}

function normalizePosixLexicalAbsolute(p: string): string {
  if (/^[a-zA-Z]:\//.test(p)) {
    const drive = p.slice(0, 2);
    const tail = path.posix.normalize(p.slice(2));
    return drive + (tail.startsWith("/") ? tail : `/${tail}`);
  }
  if (p.startsWith("//")) {
    const withoutPrefix = p.slice(2);
    const parts = withoutPrefix.split("/");
    const server = parts[0] ?? "";
    const share = parts[1] ?? "";
    const rest = parts.slice(2).join("/");
    if (!server) return "/";
    const normRest = rest ? path.posix.normalize(`/${rest}`) : "";
    if (!share) return `//${server}`;
    return `//${server}/${share}${normRest === "/" ? "" : normRest}`;
  }
  return path.posix.normalize(p);
}

function normalizeWorkspaceBase(workspacePath?: string): string | null {
  if (!workspacePath) return null;
  let ws = stripWrappingQuotes(workspacePath);
  if (!ws || ws.includes("\u0000")) return null;
  if (/^file:/i.test(ws)) {
    const decoded = decodeFileUri(ws);
    if (!decoded) return null;
    ws = decoded;
  }
  ws = ws.replace(/\\/g, "/");
  if (ws.startsWith("//") && !ws.startsWith("///")) {
    ws = "//" + ws.slice(2).replace(/\/+/g, "/");
  } else {
    ws = ws.replace(/\/+/g, "/");
  }
  ws = normalizePosixLexicalAbsolute(ws);
  while (ws.length > 1 && ws.endsWith("/") && !/^[a-zA-Z]:\/$/.test(ws)) {
    ws = ws.slice(0, -1);
  }
  return ws || null;
}

function decodeFileUri(raw: string): string | null {
  let body = raw.slice(5); // strip "file:"
  try {
    body = decodeURIComponent(body);
  } catch {
    return null;
  }
  if (body.includes("\u0000")) return null;
  if (body.startsWith("//localhost/")) {
    body = body.slice("//localhost".length);
  } else if (body.startsWith("///")) {
    body = body.slice(2); // keep single leading "/"
  } else if (body.startsWith("//") && /^\/\/[a-zA-Z]:[\\/]/.test(body)) {
    body = body.slice(2);
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(body)) {
    body = body.slice(1);
  }
  return body;
}

/**
 * Normalizes a candidate local image path or `file:` URI into a canonical key
 * suitable for intra-session deduplication and deterministic `mediaId` hashing.
 */
export function normalizeMediaPath(
  rawInput: string,
  workspacePath?: string,
): NormalizedMediaPath | null {
  if (typeof rawInput !== "string") return null;
  let cleaned = stripWrappingQuotes(rawInput);
  if (!cleaned || cleaned.includes("\u0000")) return null;

  if (URL_SCHEME_RE.test(cleaned)) {
    if (!/^file:/i.test(cleaned)) {
      return null;
    }
    const decoded = decodeFileUri(cleaned);
    if (!decoded) return null;
    cleaned = decoded;
  }

  cleaned = stripQueryAndHash(cleaned).trim();
  if (!cleaned || cleaned.includes("\u0000")) return null;

  cleaned = cleaned.replace(/\\/g, "/");
  if (cleaned.startsWith("//") && !cleaned.startsWith("///")) {
    cleaned = "//" + cleaned.slice(2).replace(/\/+/g, "/");
  } else {
    cleaned = cleaned.replace(/\/+/g, "/");
  }

  // Reject bare directory-like paths
  if (cleaned.endsWith("/")) return null;

  const initialExt = path.posix.extname(cleaned).toLowerCase();
  if (!IMAGE_EXT_SET.has(initialExt)) {
    return null;
  }

  const isUnc = cleaned.startsWith("//");
  const isWinAbs = /^[a-zA-Z]:\//.test(cleaned);
  const isPosixAbs = cleaned.startsWith("/") && !isUnc;
  let isAbsolute = isUnc || isWinAbs || isPosixAbs;

  let joined = cleaned;
  if (!isAbsolute && workspacePath) {
    const wsBase = normalizeWorkspaceBase(workspacePath);
    if (wsBase) {
      joined = `${wsBase}/${cleaned}`;
      isAbsolute =
        joined.startsWith("//") ||
        /^[a-zA-Z]:\//.test(joined) ||
        joined.startsWith("/");
    }
  }

  const normalizedPath = isAbsolute
    ? normalizePosixLexicalAbsolute(joined)
    : path.posix.normalize(joined);

  if (!normalizedPath || normalizedPath.endsWith("/")) return null;
  const finalExt = path.posix.extname(normalizedPath).toLowerCase();
  if (!IMAGE_EXT_SET.has(finalExt)) {
    return null;
  }

  const isWinDrive = /^[a-zA-Z]:\//.test(normalizedPath);
  const canonicalKey =
    isWinDrive || !isAbsolute ? normalizedPath.toLowerCase() : normalizedPath;

  return {
    canonicalKey,
    normalizedPath,
    isAbsolute,
  };
}

export function createDeterministicMediaId(
  sessionId: string,
  canonicalKey: string,
): string {
  const hash = createHash("sha256");
  hash.update(sessionId);
  hash.update("\u001f");
  hash.update(canonicalKey);
  return `m_${hash.digest("hex").slice(0, 16)}`;
}

export function createPendingMediaId(
  sessionId: string,
  toolCallId: string,
  label: string,
): string {
  const hash = createHash("sha256");
  hash.update(sessionId);
  hash.update("\u001f");
  hash.update(toolCallId);
  hash.update("\u001f");
  hash.update(label.toLowerCase());
  return `p_${hash.digest("hex").slice(0, 16)}`;
}

function classifyMediaToolDetail(
  toolName?: string,
  args?: Record<string, unknown>,
): MediaToolDetail {
  const safeArgs = args && typeof args === "object" ? args : {};
  if (!toolName || !toolName.trim()) {
    return {
      toolClass: "none",
      category: "none",
      effectiveTool: "",
      effectiveArgs: safeArgs,
    };
  }
  const mcp = resolveMcpToolAndArgs(toolName, safeArgs);
  let effTool = mcp ? mcp.mcpTool : toolName.trim().toLowerCase();
  const effArgs = mcp ? mcp.mcpArgs : safeArgs;

  if (
    effTool.includes("/") &&
    !KNOWN_SLASH_TOOLS.has(effTool) &&
    !effTool.startsWith("agent-studio/")
  ) {
    const slashTail = effTool.slice(effTool.lastIndexOf("/") + 1);
    if (slashTail) effTool = slashTail;
  }

  if (IMAGE_GEN_TOOLS.has(effTool)) {
    return {
      toolClass: "create",
      category: "image_gen",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }
  if (IMAGE_EDIT_TOOLS.has(effTool)) {
    return {
      toolClass: "edit",
      category: "image_edit",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }
  if (SCREENSHOT_TOOLS.has(effTool)) {
    return {
      toolClass: "create",
      category: "screenshot",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }
  if (FILE_WRITE_TOOLS.has(effTool)) {
    return {
      toolClass: "create",
      category: "file_write",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }
  if (FILE_EDIT_TOOLS.has(effTool)) {
    return {
      toolClass: "edit",
      category: "file_edit",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }
  if (EXAMINE_TOOLS.has(effTool)) {
    return {
      toolClass: "examine",
      category: "examine",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }
  if (effTool === "str_replace_editor") {
    const cmd = stripWrappingQuotes(
      String(effArgs.command ?? effArgs.Command ?? ""),
    ).toLowerCase();
    if (cmd === "view") {
      return {
        toolClass: "examine",
        category: "examine",
        effectiveTool: effTool,
        effectiveArgs: effArgs,
      };
    }
    if (cmd === "create") {
      return {
        toolClass: "create",
        category: "file_write",
        effectiveTool: effTool,
        effectiveArgs: effArgs,
      };
    }
    return {
      toolClass: "edit",
      category: "file_edit",
      effectiveTool: effTool,
      effectiveArgs: effArgs,
    };
  }

  return {
    toolClass: "none",
    category: "none",
    effectiveTool: effTool,
    effectiveArgs: effArgs,
  };
}

export function classifyMediaTool(
  toolName?: string,
  args?: Record<string, unknown>,
): MediaToolClass {
  return classifyMediaToolDetail(toolName, args).toolClass;
}

export function resolveEffectiveMediaToolName(
  toolName?: string,
  args?: Record<string, unknown>,
): string | undefined {
  const detail = classifyMediaToolDetail(toolName, args);
  return detail.category !== "none" ? detail.effectiveTool : undefined;
}

function clampStr(s: string, maxLen: number): string {
  return s.length <= maxLen ? s : s.slice(0, maxLen);
}

function extractStringList(val: unknown): string[] {
  if (val === undefined || val === null) return [];
  if (Array.isArray(val)) {
    return val
      .map((item) =>
        typeof item === "string" ? stripWrappingQuotes(item) : "",
      )
      .filter(Boolean);
  }
  if (typeof val === "string") {
    const cleaned = stripWrappingQuotes(val);
    if (!cleaned) return [];
    if (cleaned.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(cleaned);
        if (Array.isArray(parsed)) {
          return parsed
            .map((item) =>
              typeof item === "string" ? stripWrappingQuotes(item) : "",
            )
            .filter(Boolean);
        }
      } catch {
        // Ignore malformed JSON array
      }
    }
    return [cleaned];
  }
  return [];
}

function pickFirstStringArg(
  args: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const k of keys) {
    const val = args[k];
    if (typeof val === "string") {
      const cleaned = stripWrappingQuotes(val);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

function mimeForNormalizedPath(normalizedPath: string): string | undefined {
  const ext = path.posix.extname(normalizedPath).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext];
}

function makeReadyMediaRef(params: {
  sessionId: string;
  rawPath: string;
  norm: NormalizedMediaPath;
  action: MediaRefAction;
  source: MediaRef["source"];
  status?: MediaRefStatus;
  sourcePaths?: string[];
  toolName?: string;
  toolCallId?: string;
}): MediaRef {
  const label = clampStr(path.posix.basename(params.norm.normalizedPath) || "image", 180);
  const mimeType = mimeForNormalizedPath(params.norm.normalizedPath);
  return {
    id: createDeterministicMediaId(params.sessionId, params.norm.canonicalKey),
    rawPath: clampStr(params.rawPath, 1024),
    normalizedPath: clampStr(params.norm.normalizedPath, 1024),
    label,
    action: params.action,
    source: params.source,
    status: params.status ?? "ready",
    ...(params.sourcePaths && params.sourcePaths.length > 0
      ? { sourcePaths: params.sourcePaths.slice(0, MAX_MEDIA_SOURCE_PATHS) }
      : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(params.toolName ? { toolName: clampStr(params.toolName, 120) } : {}),
    ...(params.toolCallId
      ? { toolCallId: clampStr(params.toolCallId, 200) }
      : {}),
  };
}

const IMAGE_GEN_OUTPUT_KEYS = [
  "output_path",
  "outputPath",
  "save_path",
  "savePath",
  "target_path",
  "targetPath",
  "TargetFile",
  "target_file",
  "targetFile",
  "file_path",
  "filePath",
  "Path",
  "path",
  "filename",
  "fileName",
] as const;

const IMAGE_GEN_REF_KEYS = [
  "ImagePaths",
  "imagePaths",
  "image_paths",
  "reference_images",
  "referenceImages",
  "input_images",
  "inputImages",
] as const;

const IMAGE_EDIT_SOURCE_KEYS = [
  ...IMAGE_GEN_REF_KEYS,
  "image_path",
  "imagePath",
  "source_path",
  "sourcePath",
  "input_path",
  "inputPath",
  "source",
] as const;

const FS_PATH_KEYS = [
  "TargetFile",
  "Path",
  "file_path",
  "path",
  "filePath",
  "target_file",
  "targetFile",
  "TargetPath",
  "targetPath",
  "uri",
  "output_path",
  "outputPath",
] as const;

export interface ExtractToolCallMediaParams {
  sessionId: string;
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  workspacePath?: string;
  status?: MediaRefStatus;
}

export function extractMediaRefsFromToolCall(
  params: ExtractToolCallMediaParams,
): MediaRef[] {
  const detail = classifyMediaToolDetail(params.toolName, params.args);
  if (detail.category === "none") return [];

  const refs: MediaRef[] = [];
  const effArgs = detail.effectiveArgs;
  const toolLabel = params.toolName ? clampStr(params.toolName, 120) : undefined;

  // 1. Reference/source inputs for image generation & editing
  const sourcePaths: string[] = [];
  const seenSourceKeys = new Set<string>();
  if (detail.category === "image_gen" || detail.category === "image_edit") {
    const srcKeys =
      detail.category === "image_edit"
        ? IMAGE_EDIT_SOURCE_KEYS
        : IMAGE_GEN_REF_KEYS;
    for (const k of srcKeys) {
      for (const rawSrc of extractStringList(effArgs[k])) {
        const norm = normalizeMediaPath(rawSrc, params.workspacePath);
        if (!norm || seenSourceKeys.has(norm.canonicalKey)) continue;
        seenSourceKeys.add(norm.canonicalKey);
        if (sourcePaths.length < MAX_MEDIA_SOURCE_PATHS) {
          sourcePaths.push(norm.normalizedPath);
        }
        refs.push(
          makeReadyMediaRef({
            sessionId: params.sessionId,
            rawPath: rawSrc,
            norm,
            action: "referenced",
            source: "tool_args",
            status: "ready",
            toolName: toolLabel,
            toolCallId: params.toolCallId,
          }),
        );
      }
    }
  }

  // 2. Output / target path(s)
  if (
    detail.category === "image_gen" ||
    detail.category === "image_edit" ||
    detail.category === "screenshot"
  ) {
    const action: MediaRefAction =
      detail.category === "image_edit" ? "edited" : "created";
    const explicitRaw = pickFirstStringArg(effArgs, IMAGE_GEN_OUTPUT_KEYS);
    const explicitNorm = explicitRaw
      ? normalizeMediaPath(explicitRaw, params.workspacePath)
      : null;

    if (explicitNorm) {
      refs.push(
        makeReadyMediaRef({
          sessionId: params.sessionId,
          rawPath: explicitRaw,
          norm: explicitNorm,
          action,
          source: "tool_args",
          status: params.status ?? "ready",
          sourcePaths,
          toolName: toolLabel,
          toolCallId: params.toolCallId,
        }),
      );
    } else {
      const imageName = pickFirstStringArg(effArgs, [
        "ImageName",
        "imageName",
        "filename",
        "fileName",
      ]);
      if (imageName) {
        const label = clampStr(path.posix.basename(imageName.replace(/\\/g, "/")) || imageName, 180);
        refs.push({
          id: createPendingMediaId(
            params.sessionId,
            params.toolCallId ?? "",
            label,
          ),
          rawPath: clampStr(imageName, 1024),
          label,
          action,
          source: "tool_args",
          status: params.status === "error" ? "error" : "pending",
          ...(sourcePaths.length > 0 ? { sourcePaths } : {}),
          ...(toolLabel ? { toolName: toolLabel } : {}),
          ...(params.toolCallId
            ? { toolCallId: clampStr(params.toolCallId, 200) }
            : {}),
        });
      }
    }
  } else if (
    detail.category === "file_write" ||
    detail.category === "file_edit" ||
    detail.category === "examine"
  ) {
    const action: MediaRefAction =
      detail.category === "file_write"
        ? "created"
        : detail.category === "file_edit"
          ? "edited"
          : "examined";
    const effStatus: MediaRefStatus =
      action === "examined" ? "ready" : (params.status ?? "ready");

    const candidates: string[] = [];
    const directPath = pickFirstStringArg(effArgs, FS_PATH_KEYS);
    if (directPath) {
      candidates.push(directPath);
    }
    if (detail.effectiveTool === "apply_patch" && candidates.length === 0) {
      const patchText = pickFirstStringArg(effArgs, ["patch", "input"]);
      if (patchText) {
        for (const m of patchText.matchAll(
          /\*\*\*\s+(?:Update|Add)\s+File:\s+([^\r\n]+)/gi,
        )) {
          if (m[1]?.trim()) candidates.push(m[1].trim());
        }
      }
    }

    const seenTargets = new Set<string>();
    for (const cand of candidates) {
      const norm = normalizeMediaPath(cand, params.workspacePath);
      if (!norm || seenTargets.has(norm.canonicalKey)) continue;
      seenTargets.add(norm.canonicalKey);
      refs.push(
        makeReadyMediaRef({
          sessionId: params.sessionId,
          rawPath: cand,
          norm,
          action,
          source: "tool_args",
          status: effStatus,
          toolName: toolLabel,
          toolCallId: params.toolCallId,
        }),
      );
    }

    if (
      candidates.length === 0 &&
      detail.effectiveTool === "save_image"
    ) {
      const imageName = pickFirstStringArg(effArgs, ["ImageName", "imageName"]);
      if (imageName) {
        const label = clampStr(imageName, 180);
        refs.push({
          id: createPendingMediaId(
            params.sessionId,
            params.toolCallId ?? "",
            label,
          ),
          rawPath: clampStr(imageName, 1024),
          label,
          action: "created",
          source: "tool_args",
          status: params.status === "error" ? "error" : "pending",
          ...(toolLabel ? { toolName: toolLabel } : {}),
          ...(params.toolCallId
            ? { toolCallId: clampStr(params.toolCallId, 200) }
            : {}),
        });
      }
    }
  }

  return refs.slice(0, MAX_MEDIA_REFS_PER_EVENT);
}

const RESULT_PATH_FIELD_KEYS = new Set([
  "path",
  "filepath",
  "file_path",
  "outputpath",
  "output_path",
  "savedpath",
  "saved_path",
  "image_path",
  "imagepath",
  "outputfile",
  "output_file",
  "targetfile",
  "target_file",
  "uri",
  "url",
  "file",
]);

const RESULT_EXPLICIT_OUTPUT_KEYS = new Set([
  "outputpath",
  "output_path",
  "savedpath",
  "saved_path",
  "targetpath",
  "target_path",
  "outputfile",
  "output_file",
]);

const RESULT_ARRAY_CONTAINER_KEYS = new Set([
  "images",
  "artifacts",
  "files",
  "paths",
  "outputs",
  "results",
]);

interface ResultCandidate {
  rawPath: string;
  explicitOutput: boolean;
}

function collectResultCandidatesFromValue(
  val: unknown,
  out: ResultCandidate[],
  depth = 0,
): void {
  if (depth > 4 || val === undefined || val === null) return;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        collectResultCandidatesFromValue(parsed, out, depth + 1);
      } catch {
        // Not valid JSON
      }
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === "string") {
        out.push({ rawPath: item, explicitOutput: true });
      } else {
        collectResultCandidatesFromValue(item, out, depth + 1);
      }
    }
    return;
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      const lowK = k.toLowerCase();
      if (RESULT_PATH_FIELD_KEYS.has(lowK)) {
        if (typeof v === "string" && v.trim()) {
          out.push({
            rawPath: v.trim(),
            explicitOutput: RESULT_EXPLICIT_OUTPUT_KEYS.has(lowK),
          });
        } else if (v && typeof v === "object") {
          collectResultCandidatesFromValue(v, out, depth + 1);
        }
      } else if (RESULT_ARRAY_CONTAINER_KEYS.has(lowK)) {
        collectResultCandidatesFromValue(v, out, depth + 1);
      } else if (
        (lowK === "content" || lowK === "detailedcontent" || lowK === "data" || lowK === "result") &&
        (typeof v === "object" || typeof v === "string")
      ) {
        collectResultCandidatesFromValue(v, out, depth + 1);
      }
    }
  }
}

const HTTP_OR_DATA_URI_RE = /(?:https?|data|javascript|blob):[^\s"'`<>()]+/gi;
const FILE_URI_RE = new RegExp(
  `file:\\/\\/[^\\s"'<>()]+\\.(?:${IMAGE_EXT_PATTERN})(?:[?#][^\\s"'<>()]*)?`,
  "gi",
);
const QUOTED_PATH_RE = new RegExp(
  `["'\`]([^"'\`\\r\\n]{2,1024}\\.(?:${IMAGE_EXT_PATTERN})(?:[?#][^"'\`\\r\\n]*)?)["'\`]`,
  "gi",
);
const WIN_BARE_PATH_RE = new RegExp(
  `[a-zA-Z]:[\\\\/][^\\s"'<>|*?]+\\.(?:${IMAGE_EXT_PATTERN})`,
  "gi",
);
const POSIX_BARE_PATH_RE = new RegExp(
  `(?:^|[\\s([{"'=:;])(?<!\\/)(?:\\/(?=[^\\/]))([^\\s"'<>|*?:()]+\\.(?:${IMAGE_EXT_PATTERN}))`,
  "gi",
);

function scanTextForMediaCandidates(text: string, out: ResultCandidate[]): void {
  if (!text) return;
  let masked = text.replace(HTTP_OR_DATA_URI_RE, (m) => " ".repeat(m.length));
  masked = masked.replace(FILE_URI_RE, (m) => {
    out.push({ rawPath: m, explicitOutput: false });
    return " ".repeat(m.length);
  });
  masked = masked.replace(QUOTED_PATH_RE, (m, inner: string) => {
    if (inner) out.push({ rawPath: inner, explicitOutput: false });
    return " ".repeat(m.length);
  });
  masked = masked.replace(WIN_BARE_PATH_RE, (m) => {
    out.push({ rawPath: m, explicitOutput: false });
    return " ".repeat(m.length);
  });
  for (const m of masked.matchAll(POSIX_BARE_PATH_RE)) {
    if (m[1]) out.push({ rawPath: `/${m[1]}`, explicitOutput: false });
  }
}

export interface ExtractToolResultMediaParams {
  sessionId: string;
  toolName?: string;
  resolvedToolName?: string;
  args?: Record<string, unknown>;
  toolCallId?: string;
  resultText?: string;
  resultObj?: unknown;
  sourcePaths?: string[];
  workspacePath?: string;
  isError?: boolean;
}

export function extractMediaRefsFromToolResult(
  params: ExtractToolResultMediaParams,
): MediaRef[] {
  const detail = classifyMediaToolDetail(
    params.resolvedToolName || params.toolName,
    params.args,
  );
  if (
    detail.category !== "image_gen" &&
    detail.category !== "image_edit" &&
    detail.category !== "screenshot" &&
    detail.category !== "file_write"
  ) {
    return [];
  }

  // Only inspect structured resultObj or image-producing tools' result text
  // (file_write tools like write_to_file already emit from args, except save_image or structured resultObj)
  const shouldScanText =
    detail.category === "image_gen" ||
    detail.category === "image_edit" ||
    detail.category === "screenshot" ||
    detail.effectiveTool === "save_image";
  if (!shouldScanText && params.resultObj === undefined) {
    return [];
  }

  const candidates: ResultCandidate[] = [];
  if (params.resultObj !== undefined) {
    collectResultCandidatesFromValue(params.resultObj, candidates);
  }
  if (params.resultText) {
    collectResultCandidatesFromValue(params.resultText, candidates);
    if (shouldScanText) {
      scanTextForMediaCandidates(params.resultText, candidates);
    }
  }
  if (candidates.length === 0) return [];

  const sourceCanonicalKeys = new Set<string>();
  const normalizedSources: string[] = [];
  for (const rawSrc of params.sourcePaths ?? []) {
    const normSrc = normalizeMediaPath(rawSrc, params.workspacePath);
    if (normSrc && !sourceCanonicalKeys.has(normSrc.canonicalKey)) {
      sourceCanonicalKeys.add(normSrc.canonicalKey);
      if (normalizedSources.length < MAX_MEDIA_SOURCE_PATHS) {
        normalizedSources.push(normSrc.normalizedPath);
      }
    }
  }

  const action: MediaRefAction =
    detail.category === "image_edit" ? "edited" : "created";
  const status: MediaRefStatus = params.isError ? "error" : "ready";
  const toolLabel = params.toolName ? clampStr(params.toolName, 120) : undefined;

  const refs: MediaRef[] = [];
  const seenKeys = new Set<string>();
  for (const cand of candidates) {
    const norm = normalizeMediaPath(cand.rawPath, params.workspacePath);
    if (!norm || seenKeys.has(norm.canonicalKey)) continue;
    if (sourceCanonicalKeys.has(norm.canonicalKey)) {
      if (detail.category === "image_gen") {
        continue;
      }
      if (!cand.explicitOutput) {
        continue;
      }
    }
    seenKeys.add(norm.canonicalKey);
    refs.push(
      makeReadyMediaRef({
        sessionId: params.sessionId,
        rawPath: cand.rawPath,
        norm,
        action,
        source: "tool_result",
        status,
        sourcePaths: normalizedSources,
        toolName: toolLabel,
        toolCallId: params.toolCallId,
      }),
    );
    if (refs.length >= MAX_MEDIA_REFS_PER_EVENT) break;
  }

  return refs;
}

export interface ExtractEnvelopeMediaParams {
  sessionId: string;
  text?: string;
  workspacePath?: string;
  attachments?: readonly MessageAttachment[];
}

export function extractMediaRefsFromEnvelopeText(
  params: ExtractEnvelopeMediaParams,
): MediaRef[] {
  const attachments =
    params.attachments ??
    (params.text ? parseMessageEnvelope(params.text).meta?.attachments : undefined);
  if (!attachments || attachments.length === 0) return [];

  const refs: MediaRef[] = [];
  const seenKeys = new Set<string>();
  for (const att of attachments) {
    if (!att.path) continue;
    const norm = normalizeMediaPath(att.path, params.workspacePath);
    if (!norm || seenKeys.has(norm.canonicalKey)) continue;
    seenKeys.add(norm.canonicalKey);
    refs.push(
      makeReadyMediaRef({
        sessionId: params.sessionId,
        rawPath: att.path,
        norm,
        action: "attached",
        source: "attachment",
        status: "ready",
      }),
    );
    if (refs.length >= MAX_MEDIA_REFS_PER_EVENT) break;
  }
  return refs;
}

const STATUS_RANK: Record<MediaRefStatus, number> = {
  pending: 1,
  error: 2,
  ready: 3,
};

function mergeSingleMediaRef(prev: MediaRef, next: MediaRef): MediaRef {
  const prevRank = STATUS_RANK[prev.status] ?? 0;
  const nextRank = STATUS_RANK[next.status] ?? 0;
  const preferred =
    nextRank > prevRank
      ? next
      : prevRank > nextRank
        ? prev
        : next.normalizedPath && !prev.normalizedPath
          ? next
          : prev;
  const secondary = preferred === next ? prev : next;

  const sourceSet = new Set<string>();
  for (const sp of [...(prev.sourcePaths ?? []), ...(next.sourcePaths ?? [])]) {
    if (sp && !sourceSet.has(sp)) {
      sourceSet.add(sp);
      if (sourceSet.size >= MAX_MEDIA_SOURCE_PATHS) break;
    }
  }

  return {
    ...secondary,
    ...preferred,
    normalizedPath: preferred.normalizedPath ?? secondary.normalizedPath,
    mimeType: preferred.mimeType ?? secondary.mimeType,
    toolName: preferred.toolName ?? secondary.toolName,
    toolCallId: preferred.toolCallId ?? secondary.toolCallId,
    ...(sourceSet.size > 0 ? { sourcePaths: [...sourceSet] } : {}),
  };
}

/**
 * Merges two `MediaRef` lists across telemetry channels (`hook` + `passive` + `mcp`)
 * without clobbering, preferring `ready > error > pending` and normalized paths.
 */
export function mergeMediaRefs(
  a?: readonly MediaRef[],
  b?: readonly MediaRef[],
): MediaRef[] {
  if ((!a || a.length === 0) && (!b || b.length === 0)) {
    return [];
  }
  const byKey = new Map<string, MediaRef>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const ref of list) {
      const key = `${ref.id}::${ref.action}::${ref.toolCallId ?? ""}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...ref });
      } else {
        byKey.set(key, mergeSingleMediaRef(existing, ref));
      }
    }
  }
  return [...byKey.values()].slice(0, MAX_MEDIA_REFS_PER_EVENT);
}

/**
 * Collects canonical source paths referenced by a tool call's `MediaRef` list
 * so later `tool_result` extraction can link derivatives and avoid misclassifying inputs.
 */
export function collectMediaSourcePaths(refs: readonly MediaRef[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (ref.action === "referenced") {
      const p = ref.normalizedPath ?? ref.rawPath;
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    for (const sp of ref.sourcePaths ?? []) {
      if (sp && !seen.has(sp)) {
        seen.add(sp);
        out.push(sp);
      }
    }
    if (out.length >= MAX_MEDIA_SOURCE_PATHS) break;
  }
  return out.slice(0, MAX_MEDIA_SOURCE_PATHS);
}
