export interface MessageSettingChange {
  setting: string;
  from?: string;
  to: string;
}

export interface MessageAttachment {
  kind: "image" | "file";
  label: string;
  path?: string;
}

export interface MessageContextItem {
  kind: "opened_file" | "selection" | "editor" | "workspace" | "task" | "system";
  label: string;
  detail?: string;
}

export interface MessageSlashCommand {
  name: string;
  args?: string;
}

export interface MessageEnvelopeNote {
  kind: "metadata" | "command_output" | "command_error" | "task_result" | "system";
  label: string;
  text: string;
}

export interface MessageEnvelopeMeta {
  hadEnvelope?: true;
  slashCommand?: MessageSlashCommand;
  settingsChanges?: MessageSettingChange[];
  attachments?: MessageAttachment[];
  contextItems?: MessageContextItem[];
  notes?: MessageEnvelopeNote[];
  strippedTags?: string[];
}

export interface ParsedMessageEnvelope {
  body: string;
  hadEnvelope: boolean;
  meta?: MessageEnvelopeMeta;
}

const MAX_NOTE_CHARS = 1200;
const MAX_PATH_CHARS = 500;
const MAX_DETAIL_CHARS = 400;
const MAX_TAG_ATTR_SCAN = 8192;

const ALLOWLIST_TAGS = new Set<string>([
  // Antigravity
  "user_request",
  "additional_metadata",
  "user_settings_change",
  "ephemeral_message",
  "user_information",
  "active_editor",
  "workspace_context",
  "environment",
  "environment_details",
  "system_message",
  // Claude Code
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "system-reminder",
  "ide_opened_file",
  "ide_selection",
  "task-notification",
  // VS Code / GitHub Copilot
  "attachments",
  "attachment",
  "editorcontext",
  "context",
  "current_file",
  "selection",
  "workspace_info",
  "environment_info",
  "reminderinstructions",
]);

const NESTED_CHILDREN_BY_PARENT: Record<string, Set<string>> = {
  attachments: new Set(["attachment"]),
  "task-notification": new Set([
    "task-id",
    "status",
    "summary",
    "result",
    "output-file",
  ]),
  editorcontext: new Set([
    "current_file",
    "selection",
    "attachment",
    "attachments",
  ]),
  context: new Set([
    "current_file",
    "selection",
    "attachment",
    "attachments",
  ]),
};

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const ANTIGRAVITY_SYSTEM_PREAMBLE =
  "the following is a <system_message> not actually sent by the user. it is provided by the system as important information to pay attention to.";

interface Span {
  start: number;
  end: number;
}

interface TagToken {
  kind: "open" | "close";
  tag: string;
  start: number;
  end: number;
  selfClosing: boolean;
  attrsRaw: string;
}

function clampText(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

function crossPlatformBasename(rawPath: string): string {
  let cleaned = rawPath.trim();
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/{2,3}/i, "");
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw
    }
  }
  const qIdx = cleaned.indexOf("?");
  if (qIdx >= 0) cleaned = cleaned.slice(0, qIdx);
  const hIdx = cleaned.indexOf("#");
  if (hIdx >= 0) cleaned = cleaned.slice(0, hIdx);
  while (cleaned.endsWith("/") || cleaned.endsWith("\\")) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!cleaned) return "";
  const slashIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
}

function isAsciiLetterOrUnderscore(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetterOrUnderscore(code) ||
    (code >= 48 && code <= 57) ||
    code === 45
  );
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Compute sorted disjoint [start, end) spans for fenced code blocks and inline backtick spans
 * in strict O(n) time so tags inside Markdown code are never parsed or stripped.
 */
function computeProtectedSpans(raw: string): Span[] {
  const n = raw.length;
  const fencedSpans: Span[] = [];

  // 1. Scan fenced code blocks (``` or ~~~ with 0-3 leading spaces) line by line
  let pos = 0;
  let openFenceChar: string | null = null;
  let openFenceLen = 0;
  let openFenceStart = 0;

  while (pos < n) {
    const nlIdx = raw.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? n : nlIdx + 1;
    let contentEnd = nlIdx === -1 ? n : nlIdx;
    if (contentEnd > pos && raw.charCodeAt(contentEnd - 1) === 13) {
      contentEnd -= 1;
    }

    // Count up to 3 leading spaces
    let scan = pos;
    let spaces = 0;
    while (scan < contentEnd && raw.charCodeAt(scan) === 32 && spaces < 3) {
      scan += 1;
      spaces += 1;
    }

    if (scan < contentEnd) {
      const ch = raw[scan];
      if (ch === "`" || ch === "~") {
        let run = 0;
        while (scan + run < contentEnd && raw[scan + run] === ch) {
          run += 1;
        }
        if (run >= 3) {
          if (openFenceChar === null) {
            // Backtick info strings cannot contain backticks in CommonMark
            const infoHasBacktick =
              ch === "`" && raw.slice(scan + run, contentEnd).includes("`");
            if (!infoHasBacktick) {
              openFenceChar = ch;
              openFenceLen = run;
              openFenceStart = pos;
            }
          } else if (ch === openFenceChar && run >= openFenceLen) {
            // Closing fence may only have trailing spaces/tabs
            let onlyWs = true;
            for (let k = scan + run; k < contentEnd; k++) {
              const c = raw.charCodeAt(k);
              if (c !== 32 && c !== 9) {
                onlyWs = false;
                break;
              }
            }
            if (onlyWs) {
              fencedSpans.push({ start: openFenceStart, end: lineEnd });
              openFenceChar = null;
              openFenceLen = 0;
            }
          }
        }
      }
    }

    pos = lineEnd;
  }

  if (openFenceChar !== null) {
    fencedSpans.push({ start: openFenceStart, end: n });
  }

  // 2. Scan inline backtick spans in regions outside fenced code blocks in O(n)
  const inlineSpans: Span[] = [];
  const collectInlineInSegment = (segStart: number, segEnd: number): void => {
    const runs: Array<{ pos: number; len: number }> = [];
    let i = segStart;
    while (i < segEnd) {
      if (raw.charCodeAt(i) === 96) {
        const start = i;
        while (i < segEnd && raw.charCodeAt(i) === 96) i += 1;
        runs.push({ pos: start, len: i - start });
      } else {
        i += 1;
      }
    }
    if (runs.length < 2) return;

    const positionsByLen = new Map<number, number[]>();
    for (let r = 0; r < runs.length; r++) {
      const len = runs[r]!.len;
      let list = positionsByLen.get(len);
      if (!list) {
        list = [];
        positionsByLen.set(len, list);
      }
      list.push(r);
    }

    const cursorByLen = new Map<number, number>();
    let r = 0;
    while (r < runs.length) {
      const cur = runs[r]!;
      const indices = positionsByLen.get(cur.len)!;
      let ptr = cursorByLen.get(cur.len) ?? 0;
      while (ptr < indices.length && indices[ptr]! <= r) {
        ptr += 1;
      }
      cursorByLen.set(cur.len, ptr);

      if (ptr < indices.length) {
        const matchRunIdx = indices[ptr]!;
        const matchRun = runs[matchRunIdx]!;
        // Do not span across a blank line
        const between = raw.slice(cur.pos + cur.len, matchRun.pos);
        if (!/\r?\n[ \t]*\r?\n/.test(between)) {
          inlineSpans.push({
            start: cur.pos,
            end: matchRun.pos + matchRun.len,
          });
          cursorByLen.set(cur.len, ptr + 1);
          r = matchRunIdx + 1;
          continue;
        }
      }
      r += 1;
    }
  };

  let cursor = 0;
  for (const fs of fencedSpans) {
    if (cursor < fs.start) {
      collectInlineInSegment(cursor, fs.start);
    }
    cursor = fs.end;
  }
  if (cursor < n) {
    collectInlineInSegment(cursor, n);
  }

  // Combine fenced and inline spans (already disjoint) in sorted order
  const combined = [...fencedSpans, ...inlineSpans];
  combined.sort((a, b) => a.start - b.start);
  return combined;
}

function advanceOutsideSpans(idx: number, spans: Span[], ptrRef: { p: number }): number {
  while (ptrRef.p < spans.length && spans[ptrRef.p]!.end <= idx) {
    ptrRef.p += 1;
  }
  if (ptrRef.p < spans.length) {
    const sp = spans[ptrRef.p]!;
    if (idx >= sp.start && idx < sp.end) {
      return sp.end;
    }
  }
  return idx;
}

function findAntigravitySystemPreambles(
  raw: string,
  protectedSpans: Span[],
): Span[] {
  const lower = raw.toLowerCase();
  const spans: Span[] = [];
  const pLen = ANTIGRAVITY_SYSTEM_PREAMBLE.length;
  const ptrRef = { p: 0 };
  let idx = 0;

  while (idx < lower.length) {
    const found = lower.indexOf(ANTIGRAVITY_SYSTEM_PREAMBLE, idx);
    if (found === -1) break;
    const adjusted = advanceOutsideSpans(found, protectedSpans, ptrRef);
    if (adjusted !== found) {
      idx = adjusted;
      continue;
    }
    let end = found + pLen;
    while (end < raw.length && (raw[end] === " " || raw[end] === "\t")) {
      end += 1;
    }
    if (end < raw.length && raw[end] === "\r") end += 1;
    if (end < raw.length && raw[end] === "\n") end += 1;
    spans.push({ start: found, end });
    idx = end;
  }
  return spans;
}

function tokenizeAllowlistedTags(
  raw: string,
  protectedSpans: Span[],
  ignoredSpans: Span[],
): TagToken[] {
  const n = raw.length;
  const tokens: TagToken[] = [];
  const allBlocked = [...protectedSpans, ...ignoredSpans].sort(
    (a, b) => a.start - b.start,
  );
  const ptrRef = { p: 0 };

  let i = 0;
  while (i < n) {
    const nextAllowed = advanceOutsideSpans(i, allBlocked, ptrRef);
    if (nextAllowed !== i) {
      i = nextAllowed;
      continue;
    }

    if (raw.charCodeAt(i) !== 60) {
      // '<'
      const nextLt = raw.indexOf("<", i + 1);
      if (nextLt === -1) break;
      i = nextLt;
      continue;
    }

    if (i + 1 >= n) break;
    const isClose = raw.charCodeAt(i + 1) === 47; // '/'
    const nameStart = isClose ? i + 2 : i + 1;
    if (nameStart >= n || !isAsciiLetterOrUnderscore(raw.charCodeAt(nameStart))) {
      i += 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < n && isTagNameChar(raw.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    const tagLower = raw.slice(nameStart, nameEnd).toLowerCase();
    if (!ALLOWLIST_TAGS.has(tagLower)) {
      i += 1;
      continue;
    }

    if (nameEnd >= n) {
      i += 1;
      continue;
    }
    const afterName = raw.charCodeAt(nameEnd);
    const validAfter =
      afterName === 62 || // '>'
      afterName === 47 || // '/'
      isAsciiWhitespace(afterName);
    if (!validAfter) {
      i += 1;
      continue;
    }

    if (isClose) {
      let j = nameEnd;
      while (j < n && isAsciiWhitespace(raw.charCodeAt(j))) j += 1;
      if (j < n && raw.charCodeAt(j) === 62) {
        tokens.push({
          kind: "close",
          tag: tagLower,
          start: i,
          end: j + 1,
          selfClosing: false,
          attrsRaw: "",
        });
        i = j + 1;
        continue;
      }
      i += 1;
      continue;
    }

    // Opening tag: scan until '>' outside quotes
    const limit = Math.min(n, nameEnd + MAX_TAG_ATTR_SCAN);
    let j = nameEnd;
    let quote: string | null = null;
    let foundClose = false;
    while (j < limit) {
      const ch = raw[j]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === "<") {
        // Invalid unclosed '<' before '>'
        break;
      }
      if (ch === ">") {
        foundClose = true;
        break;
      }
      j += 1;
    }

    if (!foundClose) {
      i += 1;
      continue;
    }

    let selfClosing = false;
    let attrEnd = j;
    if (j > nameEnd && raw[j - 1] === "/") {
      selfClosing = true;
      attrEnd = j - 1;
    }
    const attrsRaw = raw.slice(nameEnd, attrEnd).trim();
    tokens.push({
      kind: "open",
      tag: tagLower,
      start: i,
      end: j + 1,
      selfClosing,
      attrsRaw,
    });
    i = j + 1;
  }

  return tokens;
}

function parseAttributes(attrsRaw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!attrsRaw) return attrs;
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrsRaw)) !== null) {
    const key = m[1]!.toLowerCase();
    const val = (m[2] ?? m[3] ?? "").trim();
    attrs[key] = val;
  }
  return attrs;
}

function extractSimpleNestedTag(
  text: string,
  tagName: string,
): { value: string | undefined; stripped: string } {
  const lower = text.toLowerCase();
  const openNeedle = `<${tagName.toLowerCase()}`;
  const closeNeedle = `</${tagName.toLowerCase()}>`;
  const openIdx = lower.indexOf(openNeedle);
  if (openIdx === -1) return { value: undefined, stripped: text };
  const openEnd = lower.indexOf(">", openIdx + openNeedle.length);
  if (openEnd === -1) return { value: undefined, stripped: text };
  const closeIdx = lower.indexOf(closeNeedle, openEnd + 1);
  if (closeIdx === -1) {
    const value = text.slice(openEnd + 1).trim();
    const stripped = text.slice(0, openIdx).trim();
    return { value: value || undefined, stripped };
  }
  const value = text.slice(openEnd + 1, closeIdx).trim();
  const stripped = (
    text.slice(0, openIdx) +
    " " +
    text.slice(closeIdx + closeNeedle.length)
  ).trim();
  return { value: value || undefined, stripped };
}

function parseSettingChangeLine(line: string): MessageSettingChange | null {
  const lower = line.toLowerCase();
  const prefix = "the user changed setting ";
  const startIdx = lower.indexOf(prefix);
  if (startIdx === -1) return null;

  let cursor = startIdx + prefix.length;
  while (cursor < line.length && line[cursor] === " ") cursor += 1;

  let setting = "";
  const quoteCh = line[cursor];
  if (quoteCh === "`" || quoteCh === '"' || quoteCh === "'") {
    const endQuote = line.indexOf(quoteCh, cursor + 1);
    if (endQuote === -1) return null;
    setting = line.slice(cursor + 1, endQuote).trim();
    cursor = endQuote + 1;
  } else {
    const fromIdx = lower.indexOf(" from ", cursor);
    if (fromIdx === -1) return null;
    setting = line.slice(cursor, fromIdx).trim();
    cursor = fromIdx;
  }

  const fromKeywordIdx = lower.indexOf(" from ", cursor);
  if (fromKeywordIdx === -1) return null;
  const fromStart = fromKeywordIdx + " from ".length;
  const toKeywordIdx = lower.indexOf(" to ", fromStart);
  if (toKeywordIdx === -1) return null;

  const fromVal = line.slice(fromStart, toKeywordIdx).trim();
  let toRaw = line.slice(toKeywordIdx + " to ".length).trim();

  // Stop at sentence period followed by whitespace or end-of-line (preserve dots inside e.g. "4.6")
  for (let k = 0; k < toRaw.length; k++) {
    if (toRaw[k] === ".") {
      const next = toRaw[k + 1];
      if (next === undefined || isAsciiWhitespace(next.charCodeAt(0))) {
        toRaw = toRaw.slice(0, k).trim();
        break;
      }
    }
  }

  if (!setting || !toRaw) return null;
  return {
    setting,
    ...(fromVal ? { from: fromVal } : {}),
    to: toRaw,
  };
}

function extractFileFromHintLine(line: string): string | undefined {
  const colonIdx = line.indexOf(":");
  if (colonIdx === -1) return undefined;
  const key = line.slice(0, colonIdx).trim().toLowerCase();
  if (
    key === "active file" ||
    key === "active_file" ||
    key === "active document" ||
    key === "active_document" ||
    key === "current file" ||
    key === "current_file" ||
    key === "opened file" ||
    key === "opened_file" ||
    key === "file"
  ) {
    const val = line
      .slice(colonIdx + 1)
      .trim()
      .replace(/^[`"']+|[`"']+$/g, "");
    return val || undefined;
  }
  return undefined;
}

export function hasVisibleMessageMeta(meta?: MessageEnvelopeMeta): boolean {
  if (!meta) return false;
  return Boolean(
    meta.slashCommand ||
      (meta.settingsChanges && meta.settingsChanges.length > 0) ||
      (meta.attachments && meta.attachments.length > 0) ||
      (meta.contextItems && meta.contextItems.length > 0) ||
      (meta.notes && meta.notes.length > 0),
  );
}

export function parseMessageEnvelope(raw: string): ParsedMessageEnvelope {
  if (!raw || !raw.includes("<")) {
    return { body: raw, hadEnvelope: false };
  }

  const protectedSpans = computeProtectedSpans(raw);
  const preambleSpans = findAntigravitySystemPreambles(raw, protectedSpans);
  const tokens = tokenizeAllowlistedTags(raw, protectedSpans, preambleSpans);

  // Pair preamble spans with <SYSTEM_MESSAGE> only if a real <system_message> token exists
  const hasRealSystemMessage = tokens.some((t) => t.tag === "system_message");
  const activePreambles = hasRealSystemMessage ? preambleSpans : [];

  if (tokens.length === 0) {
    return { body: raw, hadEnvelope: false };
  }

  // Re-tokenize without preamble spans if no real <SYSTEM_MESSAGE> existed
  const effectiveTokens =
    activePreambles.length === preambleSpans.length
      ? tokens
      : tokenizeAllowlistedTags(raw, protectedSpans, []);

  if (effectiveTokens.length === 0) {
    return { body: raw, hadEnvelope: false };
  }

  // Pair open/close tokens in O(k)
  const openStacks = new Map<string, number[]>();
  const matchCloseIdx = new Int32Array(effectiveTokens.length).fill(-1);
  for (let idx = 0; idx < effectiveTokens.length; idx++) {
    const tok = effectiveTokens[idx]!;
    if (tok.kind === "open" && !tok.selfClosing) {
      let stack = openStacks.get(tok.tag);
      if (!stack) {
        stack = [];
        openStacks.set(tok.tag, stack);
      }
      stack.push(idx);
    } else if (tok.kind === "close") {
      const stack = openStacks.get(tok.tag);
      if (stack && stack.length > 0) {
        const openIdx = stack.pop()!;
        matchCloseIdx[openIdx] = idx;
      }
    }
  }

  const strippedTagSet = new Set<string>();
  const userRequestParts: string[] = [];
  const settingsChanges: MessageSettingChange[] = [];
  const attachments: MessageAttachment[] = [];
  const attachmentSeen = new Set<string>();
  const contextItems: MessageContextItem[] = [];
  const notes: MessageEnvelopeNote[] = [];
  const strippedRanges: Span[] = [...activePreambles];

  if (activePreambles.length > 0) {
    strippedTagSet.add("system_message");
  }

  let commandName: string | undefined;
  let commandMessage: string | undefined;
  let commandArgs: string | undefined;

  const pushAttachment = (att: MessageAttachment): void => {
    const key = `${att.kind}|${att.label}|${att.path ?? ""}`;
    if (attachmentSeen.has(key)) return;
    attachmentSeen.add(key);
    attachments.push(att);
  };

  const pushNote = (
    kind: MessageEnvelopeNote["kind"],
    label: string,
    text: string,
  ): void => {
    const clamped = clampText(text, MAX_NOTE_CHARS);
    if (clamped) {
      notes.push({ kind, label, text: clamped });
    }
  };

  const processAttachmentTag = (attrsRaw: string, inner: string): void => {
    const attrs = parseAttributes(attrsRaw);
    const rawPath =
      attrs.filepath ??
      attrs.path ??
      attrs.uri ??
      attrs.file ??
      attrs.src ??
      undefined;
    const trimmedInner = inner.trim();
    const effectivePath =
      rawPath ||
      (trimmedInner &&
      !trimmedInner.includes("\n") &&
      /[\\/]/.test(trimmedInner) &&
      trimmedInner.length <= MAX_PATH_CHARS
        ? trimmedInner
        : undefined);
    const baseFromPath = effectivePath
      ? crossPlatformBasename(effectivePath)
      : "";
    const label =
      attrs.name ||
      attrs.label ||
      baseFromPath ||
      attrs.id ||
      (trimmedInner ? clampText(trimmedInner, 60) : "attachment");
    const kind: MessageAttachment["kind"] = IMAGE_EXT_RE.test(
      effectivePath ?? label,
    )
      ? "image"
      : "file";
    pushAttachment({
      kind,
      label,
      ...(effectivePath
        ? { path: clampText(effectivePath, MAX_PATH_CHARS) }
        : {}),
    });
  };

  const processAdditionalMetadata = (inner: string): void => {
    const lines = inner.split(/\r?\n/);
    const remaining: string[] = [];
    let inUploadedImages = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (!inUploadedImages && remaining.length > 0) {
          remaining.push("");
        }
        continue;
      }
      if (/^the current local time is:/i.test(line)) {
        inUploadedImages = false;
        continue;
      }
      if (/^you can embed (?:this|these) images? in an artifact/i.test(line)) {
        inUploadedImages = false;
        continue;
      }
      if (/^the user has uploaded \d+ images?(?:\(s\))?:/i.test(line)) {
        inUploadedImages = true;
        continue;
      }
      if (inUploadedImages && /^[-*]\s+/.test(line)) {
        const imgPath = line.replace(/^[-*]\s+/, "").trim();
        if (imgPath) {
          const base = crossPlatformBasename(imgPath);
          pushAttachment({
            kind: "image",
            label: base || imgPath,
            path: clampText(imgPath, MAX_PATH_CHARS),
          });
        }
        continue;
      }
      inUploadedImages = false;
      remaining.push(rawLine);
    }

    const leftover = remaining.join("\n").trim();
    if (leftover) {
      pushNote("metadata", "Metadata", leftover);
    }
  };

  const processSettingsChange = (inner: string): void => {
    let cleaned = inner
      .replace(
        /No need to comment on this change if the user doesn't ask about it\.?/gi,
        "",
      )
      .replace(
        /If reporting what model you are, please use a human readable name instead of the exact string\.?/gi,
        "",
      );

    const remainingLines: string[] = [];
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseSettingChangeLine(trimmed);
      if (parsed) {
        settingsChanges.push(parsed);
        // Check if meaningful non-boilerplate text exists outside the matched sentence
        const lower = trimmed.toLowerCase();
        const prefixIdx = lower.indexOf("the user changed setting ");
        const before = prefixIdx > 0 ? trimmed.slice(0, prefixIdx).trim() : "";
        const toPhrase = `to ${parsed.to}`;
        const toIdx = lower.indexOf(toPhrase.toLowerCase(), Math.max(0, prefixIdx));
        let after = "";
        if (toIdx !== -1) {
          after = trimmed.slice(toIdx + toPhrase.length).replace(/^\./, "").trim();
        }
        const rest = [before, after].filter(Boolean).join(" ").trim();
        if (rest) remainingLines.push(rest);
      } else {
        remainingLines.push(trimmed);
      }
    }

    const leftover = remainingLines.join("\n").trim();
    if (leftover) {
      pushNote("metadata", "Metadata", leftover);
    }
  };

  const processSystemMessage = (inner: string): void => {
    const trimmed = inner.trim();
    if (!trimmed) return;
    const msgIdx = trimmed.indexOf("[Message]");
    const contentMatch =
      msgIdx !== -1 ? /\bcontent=([\s\S]+)$/i.exec(trimmed.slice(msgIdx)) : null;
    if (contentMatch?.[1]) {
      pushNote("system", "System message", contentMatch[1].trim());
    } else {
      pushNote("system", "System message", trimmed);
    }
  };

  const processEditorOrContextBlock = (
    tag: string,
    attrsRaw: string,
    inner: string,
  ): void => {
    const attrs = parseAttributes(attrsRaw);
    const attrPath = attrs.filepath ?? attrs.path ?? attrs.uri ?? attrs.file;
    if (tag === "current_file") {
      const p = attrPath || inner.trim();
      if (p) {
        const base = crossPlatformBasename(p);
        contextItems.push({
          kind: "editor",
          label: `Editor: ${base || clampText(p, 60)}`,
          detail: clampText(p, MAX_DETAIL_CHARS),
        });
      }
      return;
    }

    if (tag === "selection") {
      const body = inner.trim();
      if (body) {
        const oneLine = body.replace(/\s+/g, " ").trim();
        contextItems.push({
          kind: "selection",
          label: `Selection: ${clampText(oneLine, 60)}`,
          detail: clampText(body, MAX_DETAIL_CHARS),
        });
      }
      return;
    }

    // editorContext / context may contain nested current_file, selection, attachments
    let working = inner;
    const innerProtected = computeProtectedSpans(working);
    const innerTokens = tokenizeAllowlistedTags(working, innerProtected, []);
    if (innerTokens.length > 0) {
      const innerRanges: Span[] = [];
      const iStacks = new Map<string, number[]>();
      const iClose = new Int32Array(innerTokens.length).fill(-1);
      for (let k = 0; k < innerTokens.length; k++) {
        const t = innerTokens[k]!;
        if (t.kind === "open" && !t.selfClosing) {
          const st = iStacks.get(t.tag) ?? [];
          st.push(k);
          iStacks.set(t.tag, st);
        } else if (t.kind === "close") {
          const st = iStacks.get(t.tag);
          if (st && st.length > 0) {
            iClose[st.pop()!] = k;
          }
        }
      }
      let k = 0;
      while (k < innerTokens.length) {
        const t = innerTokens[k]!;
        if (t.kind === "close") {
          k += 1;
          continue;
        }
        const closeK = t.selfClosing ? k : iClose[k]!;
        const endOffset =
          t.selfClosing
            ? t.end
            : closeK >= 0
              ? innerTokens[closeK]!.end
              : working.length;
        const innerSlice = t.selfClosing
          ? ""
          : closeK >= 0
            ? working.slice(t.end, innerTokens[closeK]!.start)
            : working.slice(t.end);
        if (t.tag === "attachments") {
          strippedTagSet.add("attachments");
          processAttachmentsBlock(innerSlice);
          innerRanges.push({ start: t.start, end: endOffset });
        } else if (t.tag === "attachment") {
          strippedTagSet.add("attachment");
          processAttachmentTag(t.attrsRaw, innerSlice);
          innerRanges.push({ start: t.start, end: endOffset });
        } else if (t.tag === "current_file" || t.tag === "selection") {
          strippedTagSet.add(t.tag);
          processEditorOrContextBlock(t.tag, t.attrsRaw, innerSlice);
          innerRanges.push({ start: t.start, end: endOffset });
        }
        k = closeK >= 0 ? closeK + 1 : innerTokens.length;
      }
      if (innerRanges.length > 0) {
        let rebuilt = "";
        let pos = 0;
        for (const r of innerRanges) {
          if (pos < r.start) rebuilt += working.slice(pos, r.start);
          pos = Math.max(pos, r.end);
        }
        if (pos < working.length) rebuilt += working.slice(pos);
        working = rebuilt;
      }
    }

    if (attrPath) {
      const base = crossPlatformBasename(attrPath);
      contextItems.push({
        kind: "editor",
        label: `Editor: ${base || clampText(attrPath, 60)}`,
        detail: clampText(attrPath, MAX_DETAIL_CHARS),
      });
    }

    const extraLines: string[] = [];
    for (const line of working.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const hintPath = extractFileFromHintLine(trimmed);
      if (hintPath) {
        const base = crossPlatformBasename(hintPath);
        contextItems.push({
          kind: "editor",
          label: `Editor: ${base || clampText(hintPath, 60)}`,
          detail: clampText(hintPath, MAX_DETAIL_CHARS),
        });
        continue;
      }
      extraLines.push(trimmed);
    }

    const extra = extraLines.join("\n").trim();
    if (
      extra &&
      (tag === "editorcontext" || tag === "context") &&
      extra.length >= 4
    ) {
      pushNote("metadata", "Context", extra);
    }
  };

  const processHintOnlyBlock = (inner: string): void => {
    for (const line of inner.split(/\r?\n/)) {
      const hintPath = extractFileFromHintLine(line.trim());
      if (hintPath) {
        const base = crossPlatformBasename(hintPath);
        contextItems.push({
          kind: "editor",
          label: `Editor: ${base || clampText(hintPath, 60)}`,
          detail: clampText(hintPath, MAX_DETAIL_CHARS),
        });
      }
    }
  };

  const processAttachmentsBlock = (inner: string): void => {
    const innerTokens = tokenizeAllowlistedTags(inner, [], []);
    const iStacks = new Map<string, number[]>();
    const iClose = new Int32Array(innerTokens.length).fill(-1);
    for (let k = 0; k < innerTokens.length; k++) {
      const t = innerTokens[k]!;
      if (t.kind === "open" && !t.selfClosing) {
        const st = iStacks.get(t.tag) ?? [];
        st.push(k);
        iStacks.set(t.tag, st);
      } else if (t.kind === "close") {
        const st = iStacks.get(t.tag);
        if (st && st.length > 0) {
          iClose[st.pop()!] = k;
        }
      }
    }
    let k = 0;
    while (k < innerTokens.length) {
      const t = innerTokens[k]!;
      if (t.kind === "open" && t.tag === "attachment") {
        strippedTagSet.add("attachment");
        const closeK = t.selfClosing ? k : iClose[k]!;
        const innerSlice = t.selfClosing
          ? ""
          : closeK >= 0
            ? inner.slice(t.end, innerTokens[closeK]!.start)
            : inner.slice(t.end);
        processAttachmentTag(t.attrsRaw, innerSlice);
        k = closeK >= 0 ? closeK + 1 : innerTokens.length;
      } else {
        k += 1;
      }
    }
  };

  const processTaskNotification = (inner: string): void => {
    let working = inner;
    const tId = extractSimpleNestedTag(working, "task-id");
    working = tId.stripped;
    const tStatus = extractSimpleNestedTag(working, "status");
    working = tStatus.stripped;
    const tSummary = extractSimpleNestedTag(working, "summary");
    working = tSummary.stripped;
    const tResult = extractSimpleNestedTag(working, "result");
    working = tResult.stripped;
    const tOut = extractSimpleNestedTag(working, "output-file");
    working = tOut.stripped;

    const status = tStatus.value;
    const summary = tSummary.value;
    const taskId = tId.value;
    const result = tResult.value || working.trim();

    const label =
      summary && status
        ? `${summary} (${status})`
        : summary ||
          (status
            ? `Task ${status}`
            : taskId
              ? `Task ${taskId}`
              : "Task notification");
    const detailParts = [
      taskId ? `id: ${taskId}` : "",
      status ? `status: ${status}` : "",
      tOut.value ? `output: ${crossPlatformBasename(tOut.value)}` : "",
    ].filter(Boolean);

    contextItems.push({
      kind: "task",
      label: clampText(label, 140),
      ...(detailParts.length > 0
        ? { detail: clampText(detailParts.join(" · "), MAX_DETAIL_CHARS) }
        : {}),
    });

    if (result) {
      pushNote("task_result", "Task result", result);
    }
  };

  const processTagBlock = (
    tok: TagToken,
    blockEnd: number,
    inner: string,
  ): void => {
    strippedTagSet.add(tok.tag);
    strippedRanges.push({ start: tok.start, end: blockEnd });

    switch (tok.tag) {
      case "user_request": {
        const trimmed = inner.trim();
        if (trimmed) userRequestParts.push(trimmed);
        break;
      }
      case "additional_metadata": {
        processAdditionalMetadata(inner);
        break;
      }
      case "user_settings_change": {
        processSettingsChange(inner);
        break;
      }
      case "system_message": {
        processSystemMessage(inner);
        break;
      }
      case "active_editor":
      case "workspace_context":
      case "ephemeral_message": {
        processHintOnlyBlock(inner);
        break;
      }
      case "user_information":
      case "environment":
      case "environment_details":
      case "local-command-caveat":
      case "system-reminder":
      case "workspace_info":
      case "environment_info":
      case "reminderinstructions": {
        // Pure harness boilerplate; stripped cleanly without noisy notes
        break;
      }
      case "command-name": {
        const val = inner.trim();
        if (val) commandName = val;
        break;
      }
      case "command-message": {
        const val = inner.trim();
        if (val) commandMessage = val;
        break;
      }
      case "command-args": {
        const val = inner.trim();
        if (val) commandArgs = val;
        break;
      }
      case "local-command-stdout": {
        pushNote("command_output", "Command output", inner);
        break;
      }
      case "local-command-stderr": {
        pushNote("command_error", "Command error", inner);
        break;
      }
      case "ide_opened_file": {
        const trimmed = inner.trim();
        const m = /opened(?:\s+the)?\s+file\s+[`"']?([^\s`"']+)[`"']?/i.exec(
          trimmed,
        );
        const filePath = m?.[1] ?? trimmed;
        if (filePath) {
          const base = crossPlatformBasename(filePath);
          contextItems.push({
            kind: "opened_file",
            label: `Opened: ${base || clampText(filePath, 60)}`,
            detail: clampText(filePath, MAX_DETAIL_CHARS),
          });
        }
        break;
      }
      case "ide_selection": {
        const trimmed = inner.trim();
        if (trimmed) {
          const m = /(?:from|in)\s+[`"']?([^\s`"']+)[`"']?/i.exec(trimmed);
          const fileHint = m?.[1];
          const base = fileHint ? crossPlatformBasename(fileHint) : "";
          const oneLine = trimmed.replace(/\s+/g, " ");
          contextItems.push({
            kind: "selection",
            label: `Selection: ${base || clampText(oneLine, 60)}`,
            detail: clampText(trimmed, MAX_DETAIL_CHARS),
          });
        }
        break;
      }
      case "task-notification": {
        processTaskNotification(inner);
        break;
      }
      case "attachments": {
        processAttachmentsBlock(inner);
        break;
      }
      case "attachment": {
        processAttachmentTag(tok.attrsRaw, inner);
        break;
      }
      case "editorcontext":
      case "context":
      case "current_file":
      case "selection": {
        processEditorOrContextBlock(tok.tag, tok.attrsRaw, inner);
        break;
      }
    }
  };

  // Walk top-level tokens in O(k)
  let idx = 0;
  while (idx < effectiveTokens.length) {
    const tok = effectiveTokens[idx]!;
    if (tok.kind === "close") {
      // Unmatched stray close tag for an allowlisted wrapper
      strippedTagSet.add(tok.tag);
      strippedRanges.push({ start: tok.start, end: tok.end });
      idx += 1;
      continue;
    }

    if (tok.selfClosing) {
      processTagBlock(tok, tok.end, "");
      idx += 1;
      continue;
    }

    const closeIdx = matchCloseIdx[idx]!;
    if (closeIdx >= 0) {
      const closeTok = effectiveTokens[closeIdx]!;
      const inner = raw.slice(tok.end, closeTok.start);
      processTagBlock(tok, closeTok.end, inner);
      idx = closeIdx + 1;
      continue;
    }

    // Unclosed / truncated opening tag: unwrap up to next top-level sibling tag or EOF
    const allowedChildren = NESTED_CHILDREN_BY_PARENT[tok.tag];
    let nextSiblingIdx = idx + 1;
    while (nextSiblingIdx < effectiveTokens.length) {
      const candidate = effectiveTokens[nextSiblingIdx]!;
      if (
        candidate.kind === "open" &&
        allowedChildren &&
        allowedChildren.has(candidate.tag)
      ) {
        const candClose = candidate.selfClosing
          ? nextSiblingIdx
          : matchCloseIdx[nextSiblingIdx]!;
        nextSiblingIdx = candClose >= 0 ? candClose + 1 : nextSiblingIdx + 1;
        continue;
      }
      break;
    }

    const blockEnd =
      nextSiblingIdx < effectiveTokens.length
        ? effectiveTokens[nextSiblingIdx]!.start
        : raw.length;
    const inner = raw.slice(tok.end, blockEnd);
    processTagBlock(tok, blockEnd, inner);
    idx = nextSiblingIdx;
  }

  // Reconstruct outside-wrapper prose
  strippedRanges.sort((a, b) => a.start - b.start);
  let outside = "";
  let pos = 0;
  for (const r of strippedRanges) {
    if (pos < r.start) {
      outside += raw.slice(pos, r.start);
    }
    pos = Math.max(pos, r.end);
  }
  if (pos < raw.length) {
    outside += raw.slice(pos);
  }
  const trimmedOutside = outside.trim();

  const bodyParts = [...userRequestParts];
  if (trimmedOutside) {
    bodyParts.push(trimmedOutside);
  }
  let body = bodyParts.join("\n\n").trim();

  // Build slashCommand if command tags existed
  let slashCommand: MessageSlashCommand | undefined;
  const rawCmd = commandName || commandMessage;
  if (rawCmd) {
    const normalizedName = rawCmd.startsWith("/") ? rawCmd : `/${rawCmd}`;
    slashCommand = {
      name: normalizedName,
      ...(commandArgs ? { args: commandArgs } : {}),
    };
  }

  // Non-empty fallback chain when body is empty after stripping wrappers
  if (!body) {
    if (slashCommand) {
      body = slashCommand.args
        ? `${slashCommand.name} ${slashCommand.args}`
        : slashCommand.name;
    } else if (settingsChanges.length > 0) {
      body = settingsChanges
        .map((s) =>
          s.from ? `${s.setting}: ${s.from} → ${s.to}` : `${s.setting}: ${s.to}`,
        )
        .join("; ");
    } else {
      const taskItem = contextItems.find((c) => c.kind === "task");
      if (taskItem) {
        body = taskItem.label;
      } else if (notes.length > 0) {
        const promoted = notes.shift()!;
        body = promoted.text;
      } else if (attachments.length > 0) {
        body = `Attached ${attachments.map((a) => a.label).join(", ")}`;
      } else {
        body = raw.trim();
      }
    }
  }

  const strippedTags = [...strippedTagSet].sort();
  const hasAnyMeta =
    strippedTags.length > 0 ||
    Boolean(slashCommand) ||
    settingsChanges.length > 0 ||
    attachments.length > 0 ||
    contextItems.length > 0 ||
    notes.length > 0;

  if (!hasAnyMeta) {
    return { body: raw, hadEnvelope: false };
  }

  const meta: MessageEnvelopeMeta = {
    hadEnvelope: true,
    ...(slashCommand ? { slashCommand } : {}),
    ...(settingsChanges.length > 0 ? { settingsChanges } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(contextItems.length > 0 ? { contextItems } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(strippedTags.length > 0 ? { strippedTags } : {}),
  };

  return {
    body,
    hadEnvelope: true,
    meta,
  };
}

export function extractCleanMessageText(raw: string): string {
  return parseMessageEnvelope(raw).body;
}
