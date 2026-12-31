import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRealWithMissingTail } from "../../compiler/shared.js";
import { isHandoffRole, parseTeamYaml, type TeamManifest } from "../../schema/team.js";
import type { EventKind, IdeSource } from "../../schema/telemetry.js";
import { readRuntimeServerToken } from "../../server/runtime-token.js";
import { redactJsonValue } from "../../telemetry/redact.js";
import {
  buildContextAdvisoryMessage,
  DEFAULT_CONTEXT_THRESHOLDS,
  type ContextAdvisory,
} from "../../telemetry/push-bus.js";
import {
  classifyMediaTool,
  collectMediaSourcePaths,
  extractMediaRefsFromEnvelopeText,
  extractMediaRefsFromToolCall,
  extractMediaRefsFromToolResult,
  mergeMediaRefs,
} from "../../telemetry/media.js";
import {
  canonicalDedupToolName,
  cleanHumanSummary,
  computeDeterministicEventId,
  computeMergeKey,
  computeToolSignature,
  inferContextWindow,
  isBoardMutationToolCall,
  isOpaqueAgentId,
  normalizeCopilotUsage,
  normalizePendingQuestions,
  normalizeWsPath,
  parseMessageEnvelope,
  prettifyModelName,
  summarizeToolCall,
  toIsoUtc,
  unquoteArg,
  type EnrichedEvent,
  type MediaRef,
  type PendingQuestionItem,
  type UsageDelta,
} from "../../telemetry/types.js";

export interface HookEmitIo {
  stdinText?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  fetchImpl?: typeof fetch;
}

export interface HookEmitResult {
  exitCode: number;
  denied: boolean;
  deliveredVia: "http" | "file" | "none";
  event?: EnrichedEvent;
  advisory?: ContextAdvisory;
}

const EDIT_OR_WRITE_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "edit_file",
  "write_file",
  "write_to_file",
  "apply_patch",
  "create",
  "create_file",
  "save_image",
  "str_replace",
  "edit/editfiles",
  "edit/createfile",
  "copilot_applypatch",
  "copilot_createfile",
  "copilot_replacestring",
  "copilot_multireplacestring",
  "replace_file_content",
  "multi_replace_file_content",
]);

function isEditOrWriteToolCall(
  toolName: string,
  toolInput: Record<string, unknown>,
): boolean {
  const low = toolName.toLowerCase();
  if (low === "str_replace_editor") {
    const cmd = strField(toolInput, "command", "Command")?.toLowerCase();
    return cmd !== "view";
  }
  return EDIT_OR_WRITE_TOOLS.has(low);
}

const SHELL_TOOLS = new Set([
  "bash",
  "powershell",
  "run_command",
  "run_in_terminal",
  "execute/runinterminal",
  "execute",
  "shell",
  "terminal",
]);

const MAX_STDIN_BYTES = 256 * 1024;

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (!tok || !tok.startsWith("--")) continue;
    const raw = tok.slice(2);
    const eq = raw.indexOf("=");
    if (eq >= 0) {
      out[raw.slice(0, eq)] = raw.slice(eq + 1);
    } else {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[raw] = next;
        i++;
      } else {
        out[raw] = "true";
      }
    }
  }
  return out;
}

function readStdinWithCap(
  timeoutMs = 250,
): Promise<{ text: string; truncated: boolean }> {
  if (process.stdin.isTTY) {
    return Promise.resolve({ text: "", truncated: false });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onEnd);
      process.stdin.pause();
      resolve({ text: Buffer.concat(chunks).toString("utf8"), truncated });
    };

    const onData = (buf: Buffer | string): void => {
      const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
      if (totalBytes + b.length <= MAX_STDIN_BYTES) {
        chunks.push(b);
        totalBytes += b.length;
      } else {
        truncated = true;
      }
    };
    const onEnd = (): void => finish();

    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.resume();
  });
}

function resolveValidatedPort(raw: string | undefined): number {
  if (!raw) return 8767;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return 8767;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return 8767;
  return parsed;
}

function resolveWorkspaceRootFromCwd(startCwd: string): string {
  const resolvedStart = path.resolve(startCwd);
  const homeBoundaries = new Set<string>([
    normalizeForBoardCompare(os.homedir()),
    ...(process.env.HOME?.trim()
      ? [normalizeForBoardCompare(process.env.HOME.trim())]
      : []),
    ...(process.env.USERPROFILE?.trim()
      ? [normalizeForBoardCompare(process.env.USERPROFILE.trim())]
      : []),
  ]);
  const startNorm = normalizeForBoardCompare(resolvedStart);
  let curr = resolvedStart;

  for (;;) {
    const currNorm = normalizeForBoardCompare(curr);
    if (currNorm !== startNorm && homeBoundaries.has(currNorm)) {
      return resolvedStart;
    }
    if (
      fs.existsSync(path.join(curr, ".agent-team", "team.yaml")) ||
      fs.existsSync(path.join(curr, "pipeline", "board.json"))
    ) {
      return curr;
    }
    if (currNorm === startNorm && homeBoundaries.has(currNorm)) {
      return resolvedStart;
    }
    const parent = path.dirname(curr);
    if (parent === curr) {
      return resolvedStart;
    }
    curr = parent;
  }
}

function loadTeamManifestBestEffort(workspaceRoot: string): TeamManifest | null {
  try {
    const p = path.join(workspaceRoot, ".agent-team", "team.yaml");
    if (!fs.existsSync(p)) return null;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return parseTeamYaml(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

const HOOK_EVENT_CANONICAL_MAP: Readonly<Record<string, string>> = {
  sessionstart: "sessionStart",
  sessionend: "sessionEnd",
  userpromptsubmitted: "userPromptSubmitted",
  userpromptsubmit: "userPromptSubmitted",
  userprompttransformed: "userPromptTransformed",
  pretooluse: "preToolUse",
  posttooluse: "postToolUse",
  posttoolusefailure: "postToolUseFailure",
  precompact: "preCompact",
  subagentstart: "subagentStart",
  subagentstop: "subagentStop",
  agentstop: "agentStop",
  stop: "agentStop",
  permissionrequest: "permissionRequest",
  notification: "notification",
  erroroccurred: "errorOccurred",
};

const NEW_COPILOT_ADVISORY_EVENTS = new Set([
  "sessionStart",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "notification",
]);

export function normalizeHookEventName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "preToolUse";
  return HOOK_EVENT_CANONICAL_MAP[trimmed.toLowerCase()] ?? trimmed;
}

function mapHookEventToKind(hookCanon: string, isSubagent = false): EventKind {
  switch (hookCanon) {
    case "sessionStart":
      return "session_start";
    case "userPromptSubmitted":
      return isSubagent ? "thinking_start" : "user_input";
    case "userPromptTransformed":
      return "thinking_start";
    case "preToolUse":
      return "tool_start";
    case "postToolUse":
    case "postToolUseFailure":
      return "tool_end";
    case "subagentStart":
      return "subagent_spawn";
    case "subagentStop":
      return "subagent_done";
    case "agentStop":
    case "sessionEnd":
      return "assistant_turn_end";
    case "preCompact":
    case "permissionRequest":
    case "notification":
    case "errorOccurred":
      return "message";
    default:
      return "message";
  }
}

function slug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function numField(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function anyField(obj: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function firstNonOpaqueField(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string") {
      const t = v.trim();
      if (t && !isOpaqueAgentId(t) && t.toLowerCase() !== "subagent") {
        return t;
      }
    }
  }
  return undefined;
}

function extractHookUsageDelta(
  payload: Record<string, unknown>,
  model?: string,
  ide?: IdeSource,
): UsageDelta | undefined {
  const usageObj = objField(payload, "usage", "token_usage", "tokenUsage");
  const src = Object.keys(usageObj).length > 0 ? usageObj : payload;

  const inputTokens = numField(
    src,
    "input_tokens",
    "inputTokens",
    "prompt_tokens",
    "promptTokens",
  );
  const outputTokens = numField(
    src,
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "completionTokens",
  );
  const cacheRead = numField(
    src,
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cached_tokens",
    "cachedTokens",
    "cached_prompt_tokens",
    "cachedPromptTokens",
    "cacheReadTokens",
    "cache_read_tokens",
  );
  const cacheCreate = numField(
    src,
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cacheWriteTokens",
    "cache_write_tokens",
    "cache_creation_tokens",
  );
  const cachedTokens =
    cacheRead !== undefined || cacheCreate !== undefined
      ? Math.max(0, Math.round((cacheRead ?? 0) + (cacheCreate ?? 0)))
      : undefined;
  const contextTokens = numField(
    src,
    "context_tokens",
    "contextTokens",
    "currentTokens",
    "current_tokens",
  );
  const rawContextWindow =
    numField(
      src,
      "contextWindow",
      "context_window",
      "maxInputTokens",
      "max_input_tokens",
      "tokenLimit",
      "token_limit",
    ) ??
    numField(
      payload,
      "contextWindow",
      "context_window",
      "maxInputTokens",
      "max_input_tokens",
      "tokenLimit",
      "token_limit",
    );
  const contextWindow =
    rawContextWindow !== undefined && rawContextWindow > 0
      ? Math.round(rawContextWindow)
      : undefined;
  const costUsd = numField(src, "cost_usd", "costUsd", "total_cost_usd", "totalCostUSD");

  const prettyModel = model ? prettifyModelName(model) || model : undefined;
  const hasTokens =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cachedTokens !== undefined ||
    contextTokens !== undefined;

  if (!prettyModel && !hasTokens && costUsd === undefined && contextWindow === undefined) {
    return undefined;
  }

  if (ide === "copilot-vscode" && hasTokens) {
    const norm = normalizeCopilotUsage({
      inTok: inputTokens,
      outTok: outputTokens,
      cachedTok: cachedTokens,
      contextTok: contextTokens,
    });
    return {
      ...(prettyModel ? { model: prettyModel, modelSource: "exact" as const } : {}),
      usageSource: "exact" as const,
      ...(inputTokens !== undefined ? { inputTokens: norm.freshIn } : {}),
      ...(outputTokens !== undefined ? { outputTokens: norm.outTok } : {}),
      ...(cachedTokens !== undefined ? { cachedTokens: norm.cachedTok } : {}),
      ...(norm.turnContext !== undefined ? { contextTokens: norm.turnContext } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(costUsd !== undefined && costUsd >= 0 ? { costUsd } : {}),
    };
  }

  return {
    ...(prettyModel ? { model: prettyModel, modelSource: "exact" as const } : {}),
    ...(hasTokens ? { usageSource: "exact" as const } : {}),
    ...(inputTokens !== undefined ? { inputTokens: Math.max(0, Math.round(inputTokens)) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.max(0, Math.round(outputTokens)) } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens: Math.max(0, Math.round(contextTokens)) } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(costUsd !== undefined && costUsd >= 0 ? { costUsd } : {}),
  };
}

function strField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function objField(
  obj: Record<string, unknown>,
  ...keys: string[]
): Record<string, unknown> {
  for (const k of keys) {
    const v = obj[k];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
  }
  return {};
}

const PATH_FIELD_KEY_SET = new Set([
  "file_path",
  "filepath",
  "path",
  "target",
  "target_file",
  "targetfile",
  "uri",
  "file",
  "destination",
  "dest",
  "new_path",
  "newpath",
  "old_path",
  "oldpath",
]);

const NESTED_ARRAY_KEY_SET = new Set([
  "edits",
  "files",
  "changes",
  "operations",
  "patches",
  "items",
]);

const PATCH_TEXT_KEY_SET = new Set([
  "patch",
  "input",
  "diff",
  "rawpatch",
  "raw_patch",
]);

function stripFileUri(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.protocol === "file:") {
        let p = decodeURIComponent(u.pathname);
        if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(p)) {
          p = p.slice(1);
        }
        return p;
      }
    } catch {
      // fall through
    }
  }
  return trimmed;
}

function normalizeForBoardCompare(p: string): string {
  return path.normalize(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function resolveRealPathSafe(targetPath: string): string {
  try {
    return resolveRealWithMissingTail(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function matchesRelPath(
  rawCandidate: string,
  relPath: string,
  workspaceRoot: string,
  toolCwd: string = workspaceRoot,
): boolean {
  const cleaned = stripFileUri(rawCandidate);
  if (!cleaned) return false;
  const resolvedTarget = normalizeForBoardCompare(
    resolveRealPathSafe(path.resolve(workspaceRoot, relPath)),
  );
  const candBases =
    normalizeForBoardCompare(toolCwd) === normalizeForBoardCompare(workspaceRoot)
      ? [toolCwd]
      : [toolCwd, workspaceRoot];
  for (const base of candBases) {
    const resolvedCandidate = normalizeForBoardCompare(
      resolveRealPathSafe(path.resolve(base, cleaned)),
    );
    if (resolvedCandidate === resolvedTarget) {
      return true;
    }
  }
  if (normalizeForBoardCompare(toolCwd) === normalizeForBoardCompare(workspaceRoot)) {
    const normRelTarget = relPath
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    const normPosixCand = path.posix
      .normalize(cleaned.replace(/\\/g, "/"))
      .replace(/^\.\//, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    return normPosixCand === normRelTarget;
  }
  return false;
}

function extractPathsFromPatchText(patchText: string): string[] {
  const out: string[] = [];
  for (const line of patchText.split(/\r?\n/)) {
    const codexMatch = /^\s*\*{3}\s*(?:Update File|Add File|Delete File|Move to)\s*:\s*(.+)$/i.exec(
      line,
    );
    if (codexMatch?.[1]) {
      const p = codexMatch[1].trim();
      if (p) out.push(p);
      continue;
    }
    const diffMatch = /^\s*(?:\+\+\+|---)\s+(.+)$/.exec(line);
    if (diffMatch?.[1]) {
      const raw = diffMatch[1].split("\t")[0]!.trim().replace(/^["']|["']$/g, "");
      if (!raw || raw === "/dev/null") continue;
      out.push(raw);
      if (/^[ab]\//i.test(raw)) {
        out.push(raw.slice(2));
      }
    }
  }
  return out;
}

function collectCandidatePathsFromInput(
  obj: Record<string, unknown>,
  lowTool: string,
  depth = 0,
): string[] {
  if (depth > 4) return [];
  const out: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const lowKey = key.toLowerCase();
    if (PATH_FIELD_KEY_SET.has(lowKey)) {
      if (typeof val === "string" && val.trim()) {
        out.push(val.trim());
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === "string" && item.trim()) {
            out.push(item.trim());
          } else if (item && typeof item === "object" && !Array.isArray(item)) {
            out.push(
              ...collectCandidatePathsFromInput(
                item as Record<string, unknown>,
                lowTool,
                depth + 1,
              ),
            );
          }
        }
      } else if (val && typeof val === "object") {
        const uriRec = val as Record<string, unknown>;
        const uriPath = strField(uriRec, "fsPath", "path", "external");
        if (uriPath) out.push(uriPath);
      }
    } else if (NESTED_ARRAY_KEY_SET.has(lowKey) && Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          out.push(item.trim());
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          out.push(
            ...collectCandidatePathsFromInput(
              item as Record<string, unknown>,
              lowTool,
              depth + 1,
            ),
          );
        }
      }
    }

    if (
      (PATCH_TEXT_KEY_SET.has(lowKey) ||
        ((lowTool === "apply_patch" || lowTool === "copilot_applypatch") &&
          (lowKey === "content" || lowKey === "text"))) &&
      typeof val === "string" &&
      val.trim()
    ) {
      out.push(...extractPathsFromPatchText(val));
    }
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Cooperative PreToolUse shell-write heuristic.
 *
 * NOTE: This is a cooperative workflow guardrail for IDE coding agents — NOT an
 * OS-level security sandbox. It prevents accidental or naive shell/tool mutations
 * to protected Agent Studio state files (`pipeline/board.json`, `pipeline/context-pool.json`).
 */
function looksLikeShellFileWrite(
  rawCmd: string,
  targetRelPath: string,
  extraLiteralMatches: readonly string[] = [],
): boolean {
  const cmdSlashed = rawCmd.replace(/\\/g, "/");
  const cmdNorm = cmdSlashed.toLowerCase();
  const normTarget = targetRelPath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .toLowerCase();
  const targetBase = path.posix.basename(normTarget);
  const targetBaseRe = new RegExp(
    `(?:^|[\\s/"'\`=,(>])${escapeRegExp(targetBase)}(?:$|[\\s"'\`,);&|])`,
    "i",
  );
  const mentionsTarget =
    cmdNorm.includes(normTarget) ||
    extraLiteralMatches.some((alias) => cmdNorm.includes(alias.toLowerCase())) ||
    targetBaseRe.test(cmdNorm);
  if (!mentionsTarget) return false;

  const cmdNoDevNull = cmdNorm
    .replace(/\b\d*>&\d+\b/g, " ")
    .replace(/\b\d*>\s*(?:\/dev\/null|nul)\b/g, " ");
  const hasRedirect = /(?:^|[^=-])>{1,2}(?!=)/.test(cmdNoDevNull);
  const hasScriptRuntime =
    /\b(?:node|nodejs|tsx|ts-node|bun)(?:\.exe)?\s+(?:--eval|-e)\b/.test(cmdNorm) ||
    /\bdeno(?:\.exe)?\s+eval\b/.test(cmdNorm) ||
    /\bpython(?:\d+(?:\.\d+)*)?(?:\.exe)?\s+-c\b/.test(cmdNorm) ||
    /\bruby(?:\d+(?:\.\d+)*)?(?:\.exe)?\s+-e\b/.test(cmdNorm) ||
    /\bperl(?:\d+(?:\.\d+)*)?(?:\.exe)?\s+-[a-z]*e\b/.test(cmdNorm) ||
    /\b(?:pwsh|powershell)(?:\.exe)?\s+(?:-[a-z]*c|-command|-encodedcommand|-enc)\b/.test(
      cmdNorm,
    ) ||
    /\b(?:ba|z|da|a)?sh(?:\.exe)?\s+-c\b/.test(cmdNorm);
  const hasFileOp =
    /\b(?:cp|mv|rm|tee|truncate|install|touch|ln|patch)\b/.test(cmdNorm) ||
    /\bsed\s+(?:-[a-z]*i|--in-place)\b/.test(cmdNorm) ||
    /\b(?:g|m|n)?awk\b[^\n]*\s-i\s*inplace\b/.test(cmdNorm) ||
    /\bdd\b.*\bof=/.test(cmdNorm) ||
    /\bgit\s+(?:checkout(?:\s+[^\n]*?)?\s+--(?=\s|$)|restore\b)/.test(cmdNorm) ||
    /\bcurl\b[^\n]*\s(?:-o|--output)(?:=|\s|$)/.test(cmdNorm) ||
    /\bwget\b[^\n]*\s(?:-O|--output-document)(?:=|\s|$)/.test(cmdSlashed) ||
    /\b(?:write_text|writefilesync|writefile)\b/.test(cmdNorm);
  const hasPowerShellWrite =
    /\b(?:set-content|out-file|add-content|remove-item|move-item|copy-item|rename-item|clear-content|new-item)\b/.test(
      cmdNorm,
    ) ||
    /(?:^|[;|&(\n]\s*)(?:sc|ac|ri)\b/.test(cmdNorm) ||
    /\[(?:system\.)?io\.file\]::(?:writealltext|writeallbytes|writealllines|appendalltext|appendalllines|delete|move|copy|replace)\b/.test(
      cmdNorm,
    );

  return hasRedirect || hasScriptRuntime || hasFileOp || hasPowerShellWrite;
}

function targetsProtectedFile(
  toolName: string,
  toolInput: Record<string, unknown>,
  targetRelPath: string,
  workspaceRoot: string,
  toolCwd: string,
  extraShellAliases: readonly string[] = [],
): boolean {
  const lowTool = toolName.toLowerCase();

  if (isEditOrWriteToolCall(toolName, toolInput)) {
    const candidates = collectCandidatePathsFromInput(toolInput, lowTool);
    return candidates.some((cand) =>
      matchesRelPath(cand, targetRelPath, workspaceRoot, toolCwd),
    );
  }

  if (SHELL_TOOLS.has(lowTool)) {
    const cmd = strField(
      toolInput,
      "command",
      "Command",
      "CommandLine",
      "commandLine",
      "cmd",
      "script",
      "Script",
    );
    if (!cmd) return false;
    return looksLikeShellFileWrite(cmd, targetRelPath, extraShellAliases);
  }

  return false;
}

function isHandoffDispatcherRole(
  roleCandidates: ReadonlyArray<string>,
  manifest: TeamManifest | null,
): boolean {
  const handoffKeys = new Set<string>([
    "handoff-dispatcher",
    "handoff dispatcher",
    "handoff",
  ]);
  if (manifest?.roster) {
    for (const entry of manifest.roster) {
      if (isHandoffRole(entry)) {
        if (entry.id.trim()) handoffKeys.add(entry.id.trim().toLowerCase());
        if (entry.name.trim()) handoffKeys.add(entry.name.trim().toLowerCase());
        if (entry.boardRole.trim()) {
          handoffKeys.add(entry.boardRole.trim().toLowerCase());
        }
      }
    }
  }
  for (const cand of roleCandidates) {
    const norm = cand.trim().toLowerCase();
    if (norm && handoffKeys.has(norm)) {
      return true;
    }
  }
  return false;
}

function isOrchestratorRole(
  roleCandidates: ReadonlyArray<string>,
  manifest: TeamManifest | null,
): boolean {
  const orchestratorKeys = new Set<string>(["orchestrator"]);
  if (manifest?.roster) {
    for (const entry of manifest.roster) {
      if (entry.roleType === "orchestrator") {
        if (entry.id.trim()) orchestratorKeys.add(entry.id.trim().toLowerCase());
        if (entry.name.trim()) orchestratorKeys.add(entry.name.trim().toLowerCase());
        if (entry.boardRole.trim()) {
          orchestratorKeys.add(entry.boardRole.trim().toLowerCase());
        }
      }
    }
  }
  for (const cand of roleCandidates) {
    const norm = cand.trim().toLowerCase();
    if (norm && orchestratorKeys.has(norm)) {
      return true;
    }
  }
  return false;
}

function buildAskRedirectDenyReason(ide: IdeSource, toolName: string): string {
  if (ide === "claude-code") {
    return `Agent Studio UI is active for this workspace. Use mcp__agent-studio__ask_human (or ask_human) instead of ${toolName} so the user can reply directly in Agent Studio Messages UI.`;
  }
  if (ide === "copilot-vscode" || toolName.toLowerCase() === "vscode_askquestions") {
    return `Agent Studio UI is active for this workspace. Use agent_studio_ask_human (or ask_human) instead of ${toolName} so the user can reply directly in Agent Studio Messages UI.`;
  }
  return `Agent Studio UI is active for this workspace. Use ask_human via the Agent Studio MCP server (call_mcp_tool) instead of ${toolName} so the user can reply directly in Agent Studio Messages UI.`;
}

const APP_ONLY_MCP_TOOL_RE =
  /^(?:mcp_+.*agent[-_]studio.*_+app_|(?:agent[-_]studio[-_]+)?app_(?:answer_prompt|cancel_prompt|invalidate_context_pool|send_test_event)\b)/i;

/**
 * Evaluates cooperative PreToolUse workflow guardrails (not an OS security sandbox).
 */
function evaluatePreToolUseGuardrail(params: {
  toolName: string;
  toolInput: Record<string, unknown>;
  roleCandidates: ReadonlyArray<string>;
  manifest: TeamManifest | null;
  workspaceRoot: string;
  toolCwd: string;
}): string | null {
  if (APP_ONLY_MCP_TOOL_RE.test(params.toolName.trim())) {
    return `Tool "${params.toolName}" is reserved for the Agent Studio UI app and cannot be invoked directly by agents.`;
  }

  const blockDirectBoardEdits =
    params.manifest?.workflow.enforcement.blockDirectBoardEdits ?? true;
  const orchestratorReadOnly =
    params.manifest?.workflow.enforcement.orchestratorReadOnly ?? true;
  const boardPath =
    params.manifest?.workflow.boardPath ?? "pipeline/board.json";

  if (
    blockDirectBoardEdits &&
    targetsProtectedFile(
      params.toolName,
      params.toolInput,
      boardPath,
      params.workspaceRoot,
      params.toolCwd,
      ["pipeline/board.json"],
    )
  ) {
    return `Direct edits to ${boardPath} are blocked by Agent Studio. Use the agent-studio MCP \`board\` tool instead.`;
  }

  if (
    blockDirectBoardEdits &&
    targetsProtectedFile(
      params.toolName,
      params.toolInput,
      "pipeline/context-pool.json",
      params.workspaceRoot,
      params.toolCwd,
      ["pipeline/context-pool.json"],
    )
  ) {
    return "Direct edits to pipeline/context-pool.json are blocked by Agent Studio. Use the context_pool MCP tool or agent-studio context-pool CLI instead.";
  }

  if (
    orchestratorReadOnly &&
    isOrchestratorRole(params.roleCandidates, params.manifest)
  ) {
    const lowTool = params.toolName.toLowerCase();
    if (isEditOrWriteToolCall(params.toolName, params.toolInput) || SHELL_TOOLS.has(lowTool)) {
      return `Orchestrator is read-only (orchestratorReadOnly=true). Tool "${params.toolName}" is denied; delegate edits and shell commands to a specialist subagent.`;
    }
  }

  if (isHandoffDispatcherRole(params.roleCandidates, params.manifest)) {
    const lowTool = params.toolName.toLowerCase();
    if (isEditOrWriteToolCall(params.toolName, params.toolInput) || SHELL_TOOLS.has(lowTool)) {
      return `Handoff Dispatcher is read-only. Tool "${params.toolName}" is denied; pack handoff state via board/context_pool and delegate edits or shell commands to a specialist subagent.`;
    }
  }

  return null;
}

const MAX_HOOK_STATE_STREAKS = 64;
const HOOK_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const HOOK_STATE_TMP_MAX_AGE_MS = 60 * 60 * 1000;
const VERBOSE_TEST_HINT_COOLDOWN_MS = 60 * 1000;
const VERBOSE_TEST_CMD_RE =
  /\b(?:node\s+--test|npm\s+test|vitest|jest|pytest|tsc)\b/i;
const QUIET_OR_CAPPED_OUTPUT_RE =
  /(?:--quiet\b|(?:^|\s)-q(?:\s|$)|--silent\b|--test-reporter(?:=|\s+)dot\b|\bselect-object\b|\btail\b|\bhead\b)/i;

let hookStateTmpSeq = 0;

interface HookErrorStreakEntry {
  count: number;
  lastSignature?: string;
  updatedAtMs: number;
}

interface HookSessionState {
  sessionId: string;
  updatedAtMs: number;
  lastTestHintAtMs?: number;
  errorStreaks: Record<string, HookErrorStreakEntry>;
}

function isSafeDirOrMissing(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return true;
  const st = fs.lstatSync(dirPath);
  return !st.isSymbolicLink() && st.isDirectory();
}

function isSafeFileOrMissing(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return true;
  const st = fs.lstatSync(filePath);
  return !st.isSymbolicLink() && st.isFile();
}

function getHookStatePaths(workspaceRoot: string, sessionId: string) {
  const sessionHash = createHash("sha256")
    .update(sessionId)
    .digest("hex")
    .slice(0, 16);
  const studioDir = path.join(workspaceRoot, ".agent-studio");
  const stateDir = path.join(studioDir, "hook-state");
  const statePath = path.join(stateDir, `${sessionHash}.json`);
  return { sessionHash, studioDir, stateDir, statePath };
}

function readHookSessionState(
  workspaceRoot: string,
  sessionId: string,
): HookSessionState | null {
  try {
    const { studioDir, stateDir, statePath } = getHookStatePaths(
      workspaceRoot,
      sessionId,
    );
    if (
      !isSafeDirOrMissing(studioDir) ||
      !isSafeDirOrMissing(stateDir) ||
      !isSafeFileOrMissing(statePath)
    ) {
      return null;
    }
    const nowMs = Date.now();
    if (!fs.existsSync(statePath)) {
      return { sessionId, updatedAtMs: nowMs, errorStreaks: {} };
    }
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { sessionId, updatedAtMs: nowMs, errorStreaks: {} };
    }
    const rec = parsed as Record<string, unknown>;
    const streaksRaw =
      rec.errorStreaks &&
      typeof rec.errorStreaks === "object" &&
      !Array.isArray(rec.errorStreaks)
        ? (rec.errorStreaks as Record<string, unknown>)
        : {};
    const errorStreaks: Record<string, HookErrorStreakEntry> = {};
    for (const [k, v] of Object.entries(streaksRaw)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const entry = v as Record<string, unknown>;
      const count =
        typeof entry.count === "number" && Number.isFinite(entry.count) && entry.count > 0
          ? Math.floor(entry.count)
          : 0;
      if (count <= 0) continue;
      const updatedAtMs =
        typeof entry.updatedAtMs === "number" && Number.isFinite(entry.updatedAtMs)
          ? entry.updatedAtMs
          : nowMs;
      errorStreaks[k] = {
        count,
        ...(typeof entry.lastSignature === "string" && entry.lastSignature
          ? { lastSignature: entry.lastSignature }
          : {}),
        updatedAtMs,
      };
    }
    const lastTestHintAtMs =
      typeof rec.lastTestHintAtMs === "number" &&
      Number.isFinite(rec.lastTestHintAtMs)
        ? rec.lastTestHintAtMs
        : undefined;
    return {
      sessionId,
      updatedAtMs:
        typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs)
          ? rec.updatedAtMs
          : nowMs,
      ...(lastTestHintAtMs !== undefined ? { lastTestHintAtMs } : {}),
      errorStreaks,
    };
  } catch {
    return null;
  }
}

function pruneOldHookStateFiles(
  stateDir: string,
  activeFileName: string,
  nowMs: number,
): void {
  try {
    const entries = fs.readdirSync(stateDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === activeFileName) continue;
      const fullPath = path.join(stateDir, entry.name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const ageMs = nowMs - st.mtimeMs;
        if (
          (entry.name.endsWith(".json") && ageMs > HOOK_STATE_MAX_AGE_MS) ||
          (entry.name.endsWith(".tmp") && ageMs > HOOK_STATE_TMP_MAX_AGE_MS)
        ) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // best-effort pruning
      }
    }
  } catch {
    // best-effort pruning
  }
}

function writeHookSessionState(
  workspaceRoot: string,
  sessionId: string,
  state: HookSessionState,
): void {
  let tmpPath: string | null = null;
  try {
    const { sessionHash, studioDir, stateDir, statePath } = getHookStatePaths(
      workspaceRoot,
      sessionId,
    );
    if (!isSafeDirOrMissing(studioDir) || !isSafeDirOrMissing(stateDir)) {
      return;
    }
    fs.mkdirSync(stateDir, { recursive: true });
    if (
      !isSafeDirOrMissing(studioDir) ||
      !isSafeDirOrMissing(stateDir) ||
      !isSafeFileOrMissing(statePath)
    ) {
      return;
    }
    const streakEntries = Object.entries(state.errorStreaks);
    if (streakEntries.length > MAX_HOOK_STATE_STREAKS) {
      streakEntries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
      state.errorStreaks = Object.fromEntries(
        streakEntries.slice(0, MAX_HOOK_STATE_STREAKS),
      );
    }
    tmpPath = `${statePath}.${process.pid}.${++hookStateTmpSeq}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state), "utf8");
    if (!isSafeFileOrMissing(statePath)) {
      return;
    }
    fs.renameSync(tmpPath, statePath);
    tmpPath = null;
    pruneOldHookStateFiles(stateDir, `${sessionHash}.json`, Date.now());
  } catch {
    // Best-effort only: never crash an IDE hook if workspace state is unwritable.
  } finally {
    if (tmpPath) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

function appendTelemetryFallback(workspaceRoot: string, event: EnrichedEvent): boolean {
  if (process.env.AGENT_STUDIO_HOOK_NO_TELEMETRY_FALLBACK === "1") {
    return false;
  }
  try {
    const studioDir = path.join(workspaceRoot, ".agent-studio");
    if (fs.existsSync(studioDir) && fs.lstatSync(studioDir).isSymbolicLink()) {
      return false;
    }
    const filePath = path.join(studioDir, "telemetry.jsonl");
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      return false;
    }
    fs.mkdirSync(studioDir, { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(redactJsonValue(event)) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

export async function runHookEmit(
  args: string[],
  io?: HookEmitIo,
): Promise<HookEmitResult> {
  const flags = parseFlags(args);
  const writeStdout = io?.stdout ?? ((s: string) => process.stdout.write(s));
  const writeStderr = io?.stderr ?? ((s: string) => process.stderr.write(s));
  const fetchFn = io?.fetchImpl ?? fetch;

  let rawStdin = "";
  let stdinTruncated = false;
  if (io?.stdinText !== undefined) {
    const rawBuf = Buffer.from(io.stdinText, "utf8");
    if (rawBuf.length > MAX_STDIN_BYTES) {
      stdinTruncated = true;
      rawStdin = rawBuf.subarray(0, MAX_STDIN_BYTES).toString("utf8");
    } else {
      rawStdin = io.stdinText;
    }
  } else {
    const capRes = await readStdinWithCap();
    rawStdin = capRes.text;
    stdinTruncated = capRes.truncated;
  }

  let payload: Record<string, unknown> = {};
  let malformedJson = false;
  if (rawStdin.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      } else {
        malformedJson = true;
      }
    } catch {
      // Malformed stdin must never crash the IDE hook; preToolUse fails closed below.
      malformedJson = true;
    }
  }

  const ideRaw =
    flags.ide ?? strField(payload, "ide") ?? "unknown";
  const ide: IdeSource =
    ideRaw === "antigravity" ||
    ideRaw === "claude-code" ||
    ideRaw === "copilot-vscode" ||
    ideRaw === "mcp"
      ? ideRaw
      : "unknown";

  const rawHookEvent =
    flags.event ??
    strField(payload, "hook_event_name", "hookEventName", "event", "hookEvent") ??
    "PreToolUse";
  const hookCanon = normalizeHookEventName(rawHookEvent);
  const hookEvent = rawHookEvent;
  const isNewCopilotFormat =
    ide === "copilot-vscode" && /^[a-z]/.test(rawHookEvent.trim());

  const flagCwd = flags.cwd && flags.cwd !== "true" ? flags.cwd : undefined;
  const flagWorkspace =
    flags.workspace && flags.workspace !== "true" ? flags.workspace : undefined;
  const cwd = path.resolve(
    flagCwd ??
      flagWorkspace ??
      strField(payload, "cwd", "workspacePath") ??
      process.cwd(),
  );
  const noHttp =
    flags["no-http"] === "true" ||
    flags.noHttp === "true" ||
    process.env.AGENT_STUDIO_HOOK_NO_HTTP === "1";
  const workspaceRoot = resolveWorkspaceRootFromCwd(cwd);
  const manifest = loadTeamManifestBestEffort(workspaceRoot);

  const sessionId =
    strField(payload, "session_id", "sessionId") ??
    `hook-${path.basename(workspaceRoot)}`;
  const toolName = strField(payload, "tool_name", "toolName");
  const toolCallId = strField(payload, "tool_use_id", "toolCallId", "tool_call_id");
  const toolArgsRaw = anyField(
    payload,
    "tool_args",
    "toolArgs",
    "tool_input",
    "toolInput",
  );
  let toolInput = objField(payload, "tool_input", "toolInput", "tool_args", "toolArgs");
  if (Object.keys(toolInput).length === 0 && typeof toolArgsRaw === "string") {
    try {
      const parsedArgs: unknown = JSON.parse(toolArgsRaw);
      if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
        toolInput = parsedArgs as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON toolArgs string
    }
  }
  const toolResultRaw = anyField(
    payload,
    "tool_response",
    "tool_result",
    "toolResponse",
    "toolResult",
  );

  const isSubagentLifecycle =
    hookCanon === "subagentStart" || hookCanon === "subagentStop";
  const subagentType = firstNonOpaqueField(
    payload,
    "agent_display_name",
    "agentDisplayName",
    "agent_type",
    "agentType",
    "agent_name",
    "agentName",
    "subagent_type",
    "subagentType",
    "subagent_name",
    "subagentName",
    "subAgentName",
    "subAgentType",
    "agent_label",
    "agentLabel",
    "agent_role",
    "agentRole",
    "role",
    ...(isSubagentLifecycle ? ["name"] : []),
  );
  const rawAgentName = firstNonOpaqueField(
    payload,
    "agent_name",
    "agentName",
    "name",
  );
  const rawSubagentId = strField(
    payload,
    "agent_id",
    "agentId",
    "subagent_id",
    "subagentId",
  );
  const rawParentAgentId = strField(payload, "parent_agent_id", "parentAgentId");
  // Guard against IDE hooks (e.g. VS Code Copilot) echoing the root sessionId as agent_id
  // or parent_agent_id. Preserve Claude Code orphan subagent hooks that carry agent_type.
  const isRootUuidEcho =
    rawSubagentId !== undefined &&
    rawSubagentId === sessionId &&
    (ide !== "claude-code" || !subagentType);
  const subagentId = isRootUuidEcho ? undefined : rawSubagentId;
  const parentAgentId =
    rawParentAgentId && rawParentAgentId !== sessionId
      ? rawParentAgentId
      : undefined;
  const parentSessionId = strField(
    payload,
    "parent_session_id",
    "parentSessionId",
  );
  const transcriptPath = strField(payload, "transcript_path", "transcriptPath");
  const agentTranscriptPath = strField(
    payload,
    "agent_transcript_path",
    "agentTranscriptPath",
  );
  const modelRaw = strField(payload, "model", "model_id", "modelId");

  const typeSlug = subagentType ? slug(subagentType) : undefined;
  const normalizedSubagentId =
    ide === "claude-code"
      ? subagentId && subagentId !== "root"
        ? subagentId.startsWith("agent-")
          ? subagentId
          : `agent-${subagentId}`
        : typeSlug || "subagent"
      : subagentId && subagentId !== "root"
        ? subagentId
        : typeSlug || "subagent";

  const isToolHook =
    hookCanon === "preToolUse" ||
    hookCanon === "postToolUse" ||
    hookCanon === "postToolUseFailure";

  let agentId: string;
  let targetAgentId: string | undefined;
  let resolvedParentAgentId: string | undefined;
  let agentLabel: string | undefined;

  if (isSubagentLifecycle) {
    agentId = parentAgentId || "root";
    targetAgentId = normalizedSubagentId;
    resolvedParentAgentId = parentAgentId ? "root" : undefined;
  } else if (subagentId && subagentId !== "root") {
    agentId = normalizedSubagentId;
    resolvedParentAgentId = parentAgentId || "root";
    agentLabel = subagentType;
  } else {
    agentId = flags.role ?? "root";
  }

  const roleCandidates: string[] = [];
  if (flags.role?.trim()) {
    roleCandidates.push(flags.role.trim());
  } else {
    for (const k of [
      "agent_role",
      "agentRole",
      "role",
      "agentName",
      "agent_name",
      "agentType",
      "agent_type",
      "agentDisplayName",
      "agent_display_name",
      "customAgent",
      "custom_agent",
    ]) {
      const v = payload[k];
      if (typeof v === "string" && v.trim()) {
        roleCandidates.push(v.trim());
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        const rec = v as Record<string, unknown>;
        const nested = strField(rec, "id", "name", "role", "displayName");
        if (nested) roleCandidates.push(nested);
      }
    }
  }

  const isSubagentContext = Boolean(subagentId && subagentId !== "root");
  const epoch = Date.now() / 1000;
  let kind = mapHookEventToKind(hookCanon, isSubagentContext);
  const lowTool = (toolName ?? "").toLowerCase();
  const isMessageTool =
    lowTool === "sendmessage" ||
    lowTool === "send_message" ||
    lowTool === "write_agent" ||
    lowTool === "read_agent";
  const QUESTION_TOOLS = new Set([
    "askuserquestion",
    "ask_question",
    "ask_user",
    "vscode_askquestions",
    "ask_questions",
    "askquestions",
  ]);
  const isQuestionTool = QUESTION_TOOLS.has(lowTool);
  const isBlockedNotifyUser =
    lowTool === "notify_user" &&
    (toolInput.BlockedOnUser === true ||
      unquoteArg(toolInput.BlockedOnUser).toLowerCase() === "true");

  let waitingReason: EnrichedEvent["waitingReason"];
  let parsedQuestions: PendingQuestionItem[] = [];

  if (hookCanon === "preToolUse" && toolName) {
    if ((lowTool === "agent" || lowTool === "task") && targetAgentId) {
      kind = "subagent_spawn";
    } else if (isMessageTool) {
      kind = "message";
      if (!targetAgentId) {
        const msgTarget = strField(
          toolInput,
          "targetAgentId",
          "target_agent_id",
          "agent_id",
          "agentId",
          "recipient",
          "Recipient",
          "target",
          "to",
          "agent_name",
          "agentName",
          "name",
        );
        if (msgTarget && msgTarget !== sessionId && msgTarget !== agentId) {
          targetAgentId = msgTarget;
        }
      }
    } else if (isQuestionTool || isBlockedNotifyUser) {
      kind = "tool_start";
      waitingReason = "user";
      if (!targetAgentId) {
        targetAgentId = "human";
      }
      if (isBlockedNotifyUser) {
        const msg = unquoteArg(toolInput.Message ?? toolInput.message).trim();
        if (msg) {
          parsedQuestions = [
            {
              question: msg,
              type: "text",
              options: [],
              allowCustomInput: true,
            },
          ];
        }
      } else {
        parsedQuestions = normalizePendingQuestions(toolInput, {
          defaultAllowCustomInput: true,
        });
      }
    } else if (isBoardMutationToolCall(toolName, toolInput)) {
      kind = "board_mutation";
    }
  } else if (
    (hookCanon === "postToolUse" || hookCanon === "postToolUseFailure") &&
    (lowTool === "agent" || lowTool === "task") &&
    targetAgentId
  ) {
    kind = "subagent_done";
  } else if (hookCanon === "permissionRequest") {
    waitingReason = "tool_approval";
    if (!targetAgentId) {
      targetAgentId = "human";
    }
  } else if (hookCanon === "notification") {
    if (!targetAgentId) {
      targetAgentId = "human";
    }
  }

  const port = resolveValidatedPort(flags.port ?? process.env.AGENT_STUDIO_PORT);
  const runtimeToken =
    readRuntimeServerToken(port)?.token ||
    process.env.AGENT_STUDIO_TOKEN?.trim() ||
    undefined;

  // Evaluate PreToolUse guardrails before delivering telemetry
  let denyReason: string | null = null;
  if (hookCanon === "preToolUse") {
    if (stdinTruncated || malformedJson) {
      denyReason =
        "PreToolUse payload exceeded 256KB limit or was malformed JSON; failing closed.";
    } else if (toolName) {
      denyReason = evaluatePreToolUseGuardrail({
        toolName,
        toolInput,
        roleCandidates,
        manifest,
        workspaceRoot,
        toolCwd: cwd,
      });
      if (
        !denyReason &&
        !noHttp &&
        isQuestionTool &&
        manifest?.workflow?.humanQuestions !== "native-ide" &&
        process.env.AGENT_STUDIO_DISABLE_ASK_REDIRECT !== "1"
      ) {
        try {
          const healthUrl = `http://127.0.0.1:${port}/api/health?workspace=${encodeURIComponent(workspaceRoot)}`;
          const healthHeaders: Record<string, string> = {};
          if (runtimeToken) {
            healthHeaders.Authorization = `Bearer ${runtimeToken}`;
          }
          const healthRes = await fetchFn(healthUrl, {
            method: "GET",
            headers: healthHeaders,
            signal: AbortSignal.timeout(150),
          });
          if (healthRes.ok) {
            const healthData = (await healthRes.json()) as {
              hasActiveUi?: boolean;
            };
            if (healthData && healthData.hasActiveUi === true) {
              denyReason = buildAskRedirectDenyReason(ide, toolName);
            }
          }
        } catch {
          // Fail open when Agent Studio server is offline or probe times out.
        }
      }
    }
  }

  const rawPromptText =
    strField(
      payload,
      "prompt",
      "user_prompt",
      "userPrompt",
      "transformedPrompt",
      "transformed_prompt",
      "transformedContent",
    ) ??
    (typeof payload.message === "string" && payload.message.trim()
      ? payload.message.trim()
      : payload.message &&
          typeof payload.message === "object" &&
          !Array.isArray(payload.message)
        ? strField(payload.message as Record<string, unknown>, "text", "content")
        : undefined);

  const parsedPrompt =
    (hookCanon === "userPromptSubmitted" || hookCanon === "userPromptTransformed") &&
    rawPromptText !== undefined
      ? parseMessageEnvelope(rawPromptText)
      : undefined;
  const promptText =
    parsedPrompt !== undefined
      ? parsedPrompt.body.trim() || rawPromptText
      : rawPromptText;

  const isStopLifecycle =
    hookCanon === "subagentStop" || hookCanon === "agentStop";
  const stopResponseText = isStopLifecycle
    ? strField(
        payload,
        "response",
        "last_assistant_message",
        "lastAssistantMessage",
      ) ??
      (payload.response &&
      typeof payload.response === "object" &&
      !Array.isArray(payload.response)
        ? strField(
            payload.response as Record<string, unknown>,
            "text",
            "content",
            "message",
          )
        : undefined)
    : undefined;

  const errorText =
    hookCanon === "errorOccurred"
      ? (typeof payload.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : payload.error &&
              typeof payload.error === "object" &&
              !Array.isArray(payload.error)
            ? strField(
                payload.error as Record<string, unknown>,
                "message",
                "error",
                "reason",
              )
            : strField(payload, "errorMessage", "error_message", "reason")) ??
        promptText
      : undefined;

  let status: EnrichedEvent["status"] = "ok";
  let isError = false;
  if (hookCanon === "preToolUse") {
    if (denyReason) {
      status = "denied";
      isError = true;
    } else {
      status = "running";
      isError = false;
    }
  } else if (
    hookCanon === "postToolUseFailure" ||
    hookCanon === "errorOccurred"
  ) {
    status = "error";
    isError = true;
  } else if (hookCanon === "postToolUse") {
    const respObj =
      toolResultRaw &&
      typeof toolResultRaw === "object" &&
      !Array.isArray(toolResultRaw)
        ? (toolResultRaw as Record<string, unknown>)
        : undefined;
    const toolIsError =
      respObj?.is_error === true ||
      respObj?.isError === true ||
      payload.is_error === true ||
      payload.isError === true;
    status = toolIsError ? "error" : "ok";
    isError = toolIsError;
  }

  const readableActor =
    agentLabel ||
    (agentId === "root"
      ? "Coordinator"
      : isOpaqueAgentId(agentId)
        ? "Subagent"
        : agentId);
  const readableTarget =
    subagentType ||
    (isOpaqueAgentId(normalizedSubagentId) ? "Subagent" : normalizedSubagentId);
  const toolSummary = toolName ? summarizeToolCall(toolName, toolInput) : undefined;
  const toolSignature = toolName
    ? computeToolSignature(toolName, toolInput, { workspaceRoot })
    : undefined;
  const notifTitle =
    hookCanon === "notification"
      ? promptText ?? strField(payload, "title", "body", "notification")
      : undefined;
  const summary = denyReason
    ? `DENIED ${toolName ?? "tool"}: ${denyReason}`
    : isSubagentLifecycle
      ? `${hookCanon === "subagentStart" ? "Spawned" : "Completed"} ${readableTarget}`
      : hookCanon === "userPromptSubmitted"
        ? isSubagentContext
          ? (promptText ? cleanHumanSummary(promptText, 130) : "") || "Starting task…"
          : promptText
            ? `Human: ${cleanHumanSummary(promptText, 130)}`
            : `${hookEvent} (${readableActor})`
        : hookCanon === "userPromptTransformed"
          ? (promptText ? cleanHumanSummary(promptText, 130) : "") || "Prompt transformed"
          : hookCanon === "errorOccurred"
            ? errorText
              ? cleanHumanSummary(`Error: ${errorText}`, 140)
              : `Error (${readableActor})`
            : hookCanon === "permissionRequest"
              ? toolSummary
                ? `Approve: ${toolSummary}`
                : promptText
                  ? cleanHumanSummary(promptText, 140)
                  : `Permission requested (${readableActor})`
              : hookCanon === "notification"
                ? notifTitle
                  ? cleanHumanSummary(notifTitle, 140)
                  : `${hookEvent} (${readableActor})`
                : toolSummary
                  ? hookCanon === "postToolUse" || hookCanon === "postToolUseFailure"
                    ? cleanHumanSummary(
                        isError ? `Failed: ${toolSummary}` : `Completed: ${toolSummary}`,
                        140,
                      )
                    : toolSummary
                  : hookCanon === "preCompact"
                    ? `PreCompact (${readableActor})`
                    : `${hookEvent} (${readableActor})`;

  const usageDelta = extractHookUsageDelta(payload, modelRaw, ide);
  const toolMsgBody = isMessageTool
    ? strField(toolInput, "message", "content", "body", "text")
    : undefined;
  const fullBodyText =
    promptText ??
    stopResponseText ??
    (errorText ? `Error: ${errorText}` : undefined) ??
    notifTitle ??
    toolMsgBody;

  const eventPayload: Record<string, unknown> = {
    hookEvent,
    toolInput,
    ...(hookCanon === "preCompact" ? { isPreCompact: true } : {}),
    ...(toolArgsRaw !== undefined ? { toolArgs: toolArgsRaw } : {}),
    ...(toolResultRaw !== undefined ? { toolResult: toolResultRaw } : {}),
    ...(subagentId !== undefined ? { agentId: subagentId } : {}),
    ...(subagentType !== undefined
      ? { agentType: subagentType, agentLabel: subagentType }
      : {}),
    ...(rawAgentName && rawAgentName !== subagentType
      ? { agentName: rawAgentName }
      : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
    ...(agentTranscriptPath !== undefined ? { agentTranscriptPath } : {}),
    ...(modelRaw !== undefined ? { model: modelRaw } : {}),
    ...(promptText !== undefined
      ? {
          prompt: promptText,
          body: promptText,
          ...(parsedPrompt?.meta
            ? { messageMeta: redactJsonValue(parsedPrompt.meta) }
            : {}),
        }
      : fullBodyText !== undefined
        ? { body: fullBodyText }
        : {}),
    ...(isError ? { isError: true } : {}),
    ...(denyReason ? { denyReason } : {}),
    ...(hookCanon === "permissionRequest"
      ? {
          promptKind: "approval",
          promptTitle: toolSummary ? `Approve: ${toolSummary}` : summary,
          blockingToolCall: true,
        }
      : {}),
    ...(isBlockedNotifyUser ? { blockingToolCall: false } : {}),
    ...(parsedQuestions.length > 0
      ? {
          questions: parsedQuestions,
          promptKind: "question",
          blockingToolCall: !isBlockedNotifyUser,
        }
      : {}),
    ...(usageDelta ? { _usageDelta: usageDelta } : {}),
  };

  const normalizedWorkspacePath = normalizeWsPath(workspaceRoot);
  let hookMediaRefs: MediaRef[] = [];
  if (hookCanon === "preToolUse" && toolName) {
    const mediaClass = classifyMediaTool(toolName, toolInput);
    if (mediaClass !== "none") {
      hookMediaRefs = extractMediaRefsFromToolCall({
        sessionId,
        toolName,
        toolCallId,
        args: toolInput,
        workspacePath: normalizedWorkspacePath,
        status:
          mediaClass === "create" || mediaClass === "edit"
            ? "pending"
            : "ready",
      });
    }
  } else if (
    (hookCanon === "postToolUse" || hookCanon === "postToolUseFailure") &&
    toolName
  ) {
    const mediaClass = classifyMediaTool(toolName, toolInput);
    if (mediaClass !== "none") {
      const argRefs = extractMediaRefsFromToolCall({
        sessionId,
        toolName,
        toolCallId,
        args: toolInput,
        workspacePath: normalizedWorkspacePath,
        status: isError ? "error" : "ready",
      });
      const sourcePaths = collectMediaSourcePaths(argRefs);
      const resultText =
        typeof toolResultRaw === "string"
          ? toolResultRaw
          : toolResultRaw !== undefined
            ? (() => {
                try {
                  return JSON.stringify(toolResultRaw);
                } catch {
                  return String(toolResultRaw);
                }
              })()
            : undefined;
      const resRefs = extractMediaRefsFromToolResult({
        sessionId,
        toolName,
        args: toolInput,
        toolCallId,
        resultText,
        resultObj: toolResultRaw,
        sourcePaths,
        workspacePath: normalizedWorkspacePath,
        isError,
      });
      const hasResolvedOutput = resRefs.some(
        (r) => r.action === "created" || r.action === "edited",
      );
      const filteredArgRefs = hasResolvedOutput
        ? argRefs.filter((r) => !r.id.startsWith("p_"))
        : argRefs;
      hookMediaRefs = mergeMediaRefs(filteredArgRefs, resRefs);
    }
  } else if (
    (hookCanon === "userPromptSubmitted" ||
      hookCanon === "userPromptTransformed") &&
    rawPromptText !== undefined
  ) {
    hookMediaRefs = extractMediaRefsFromEnvelopeText({
      sessionId,
      text: rawPromptText,
      workspacePath: normalizedWorkspacePath,
      attachments: parsedPrompt?.meta?.attachments,
    });
  }

  const event: EnrichedEvent = {
    id: computeDeterministicEventId({
      ide,
      sessionId,
      agentId,
      kind,
      toolCallId,
      toolName,
      targetAgentId,
      epoch,
      summary,
    }),
    mergeKey: computeMergeKey({
      sessionId,
      agentId,
      kind,
      toolCallId,
      toolName,
      epoch,
    }),
    ts: toIsoUtc(epoch),
    epoch,
    ide,
    channel: "hook",
    sessionId,
    workspacePath: normalizedWorkspacePath,
    projectId: manifest?.project.id,
    agentId,
    ...(agentLabel ? { agentLabel } : {}),
    ...(resolvedParentAgentId ? { parentAgentId: resolvedParentAgentId } : {}),
    kind,
    toolName,
    toolCallId,
    ...(toolSignature ? { toolSignature } : {}),
    ...(targetAgentId ? { targetAgentId } : {}),
    summary,
    status,
    isError,
    ...(hookMediaRefs.length > 0 ? { mediaRefs: hookMediaRefs } : {}),
    ...(fullBodyText !== undefined ? { bodyLength: fullBodyText.length } : {}),
    ...(waitingReason && !denyReason ? { waitingReason } : {}),
    ...(usageDelta ? { usageDelta } : {}),
    payload: eventPayload,
  };
  void isToolHook;

  const ingestUrl = `http://127.0.0.1:${port}/api/ingest`;
  let deliveredVia: "http" | "file" | "none" = "none";
  let serverAdvisory: ContextAdvisory | undefined;

  if (noHttp) {
    if (appendTelemetryFallback(workspaceRoot, event)) {
      deliveredVia = "file";
    }
  } else {
    try {
      const ingestHeaders: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (runtimeToken) {
        ingestHeaders.Authorization = `Bearer ${runtimeToken}`;
      }
      const resp = await fetchFn(ingestUrl, {
        method: "POST",
        headers: ingestHeaders,
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(150),
      });
      if (resp.ok) {
        deliveredVia = "http";
        try {
          const respData = (await resp.json()) as { advisory?: ContextAdvisory };
          if (
            respData &&
            typeof respData.advisory === "object" &&
            respData.advisory !== null &&
            typeof respData.advisory.message === "string"
          ) {
            serverAdvisory = respData.advisory;
          }
        } catch {
          // Ignore non-JSON ingest responses.
        }
      } else if (appendTelemetryFallback(workspaceRoot, event)) {
        deliveredVia = "file";
      }
    } catch {
      if (appendTelemetryFallback(workspaceRoot, event)) {
        deliveredVia = "file";
      }
    }
  }

  if (denyReason) {
    if (isNewCopilotFormat) {
      const denyPayload = {
        permissionDecision: "deny",
        permissionDecisionReason: denyReason,
      };
      writeStdout(JSON.stringify(denyPayload) + "\n");
      writeStderr(`[agent-studio guardrail] ${denyReason}\n`);
      return { exitCode: 0, denied: true, deliveredVia, event };
    }
    const denyPayload = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: denyReason,
      },
    };
    writeStdout(JSON.stringify(denyPayload) + "\n");
    writeStderr(`[agent-studio guardrail] ${denyReason}\n`);
    const exitCode = ide === "claude-code" ? 0 : 2;
    return { exitCode, denied: true, deliveredVia, event };
  }

  let advisory: ContextAdvisory | undefined = serverAdvisory;
  if (!advisory && deliveredVia !== "http") {
    const isPreCompact = hookCanon === "preCompact";
    const ctxTokens =
      usageDelta?.contextTokens ??
      (usageDelta && typeof usageDelta.inputTokens === "number"
        ? usageDelta.inputTokens +
          (usageDelta.cachedTokens ?? 0) +
          (usageDelta.outputTokens ?? 0)
        : undefined);
    if (isPreCompact || (typeof ctxTokens === "number" && ctxTokens > 0)) {
      const resolvedModel = usageDelta?.model ?? modelRaw ?? "unknown";
      const ctxWindow =
        usageDelta?.contextWindow ?? inferContextWindow(resolvedModel, ide);
      const thresholds = manifest?.workflow.contextThresholds;
      const handoffPercent =
        thresholds?.handoffPercent ?? DEFAULT_CONTEXT_THRESHOLDS.handoffPercent;
      const compactPercent =
        thresholds?.compactPercent ?? DEFAULT_CONTEXT_THRESHOLDS.compactPercent;
      const safeTokens = typeof ctxTokens === "number" ? ctxTokens : 0;
      const ctxPercent =
        ctxWindow > 0
          ? Math.min(100, Math.round((safeTokens / ctxWindow) * 1000) / 10)
          : 0;
      const band =
        isPreCompact || ctxPercent >= compactPercent
          ? "compact"
          : ctxPercent >= handoffPercent
            ? "handoff"
            : null;
      if (band) {
        advisory = {
          band,
          sessionId,
          agentId,
          contextTokens: safeTokens,
          contextWindow: ctxWindow,
          contextPercent: ctxPercent,
          ...(resolvedModel !== "unknown" ? { model: resolvedModel } : {}),
          ...(isPreCompact ? { isPreCompact: true } : {}),
          message: buildContextAdvisoryMessage({
            band,
            contextPercent: ctxPercent,
            contextWindow: ctxWindow,
            handoffPercent,
            isPreCompact,
            ide,
          }),
        };
      }
    }
  }

  const guardrailTips: string[] = [];
  if (
    toolName &&
    (hookCanon === "postToolUse" || hookCanon === "postToolUseFailure")
  ) {
    const streakKey = `${agentId}::${canonicalDedupToolName(toolName) || lowTool}`;
    const sessionState = readHookSessionState(workspaceRoot, sessionId);
    if (sessionState) {
      if (isError) {
        const prevCount = sessionState.errorStreaks[streakKey]?.count ?? 0;
        const nextCount = prevCount + 1;
        const nowMs = Date.now();
        sessionState.updatedAtMs = nowMs;
        sessionState.errorStreaks[streakKey] = {
          count: nextCount,
          ...(toolSignature ? { lastSignature: toolSignature } : {}),
          updatedAtMs: nowMs,
        };
        writeHookSessionState(workspaceRoot, sessionId, sessionState);
        if (nextCount >= 2) {
          guardrailTips.push(
            `[agent-studio 2-strike breaker] ${toolName} failed ${nextCount} consecutive times for ${readableActor}. STOP retrying identically—inspect surrounding lines, schema, quoting, or stderr root cause before a 3rd attempt.`,
          );
        }
      } else if (sessionState.errorStreaks[streakKey]) {
        delete sessionState.errorStreaks[streakKey];
        sessionState.updatedAtMs = Date.now();
        writeHookSessionState(workspaceRoot, sessionId, sessionState);
      }
    }
  } else if (
    hookCanon === "preToolUse" &&
    !isNewCopilotFormat &&
    SHELL_TOOLS.has(lowTool)
  ) {
    const shellCmd = strField(
      toolInput,
      "command",
      "Command",
      "CommandLine",
      "commandLine",
      "cmd",
      "script",
      "Script",
    );
    if (
      shellCmd &&
      VERBOSE_TEST_CMD_RE.test(shellCmd) &&
      !QUIET_OR_CAPPED_OUTPUT_RE.test(shellCmd)
    ) {
      const sessionState = readHookSessionState(workspaceRoot, sessionId);
      const nowMs = Date.now();
      if (
        sessionState &&
        (!sessionState.lastTestHintAtMs ||
          nowMs - sessionState.lastTestHintAtMs > VERBOSE_TEST_HINT_COOLDOWN_MS)
      ) {
        sessionState.lastTestHintAtMs = nowMs;
        sessionState.updatedAtMs = nowMs;
        writeHookSessionState(workspaceRoot, sessionId, sessionState);
        guardrailTips.push(
          "[agent-studio output tip] Prefer quiet/capped output (--test-reporter=dot, --quiet, or Select-Object -Last 60 / tail -n 60) to avoid inflating fresh shell tokens.",
        );
      }
    }
  }

  const combinedAdditionalContext = [
    advisory?.message,
    ...guardrailTips,
  ]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join("\n\n");

  if (isNewCopilotFormat) {
    if (combinedAdditionalContext && NEW_COPILOT_ADVISORY_EVENTS.has(hookCanon)) {
      writeStdout(
        JSON.stringify({ additionalContext: combinedAdditionalContext }) + "\n",
      );
    }
  } else {
    const advisoryHookEventName =
      hookCanon === "preToolUse"
        ? "PreToolUse"
        : hookCanon === "postToolUse"
          ? "PostToolUse"
          : hookCanon === "postToolUseFailure"
            ? "PostToolUseFailure"
            : hookCanon === "userPromptSubmitted"
              ? "UserPromptSubmit"
              : hookCanon === "preCompact"
                ? "PreCompact"
                : null;

    if (combinedAdditionalContext && advisoryHookEventName) {
      writeStdout(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: advisoryHookEventName,
            additionalContext: combinedAdditionalContext,
          },
        }) + "\n",
      );
    }
  }

  return {
    exitCode: 0,
    denied: false,
    deliveredVia,
    event,
    ...(advisory ? { advisory } : {}),
  };
}
