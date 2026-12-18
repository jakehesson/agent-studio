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

export interface ResolvedMessageDisplay {
  text: string;
  meta?: MessageEnvelopeMeta;
  parsedFromRaw: boolean;
}

interface TextRange {
  start: number;
  end: number;
}

interface ExtractedTagBlock {
  tagLower: string;
  canonicalTag: string;
  attrs: string;
  inner: string;
  start: number;
  end: number;
  closed: boolean;
}

const CANONICAL_TAGS: Record<string, string> = {
  // Antigravity
  user_request: "USER_REQUEST",
  additional_metadata: "ADDITIONAL_METADATA",
  user_settings_change: "USER_SETTINGS_CHANGE",
  ephemeral_message: "EPHEMERAL_MESSAGE",
  user_information: "USER_INFORMATION",
  active_editor: "ACTIVE_EDITOR",
  workspace_context: "WORKSPACE_CONTEXT",
  environment: "ENVIRONMENT",
  environment_details: "ENVIRONMENT_DETAILS",
  system_message: "SYSTEM_MESSAGE",
  // Claude Code
  "command-name": "command-name",
  "command-message": "command-message",
  "command-args": "command-args",
  "local-command-stdout": "local-command-stdout",
  "local-command-stderr": "local-command-stderr",
  "local-command-caveat": "local-command-caveat",
  "system-reminder": "system-reminder",
  ide_opened_file: "ide_opened_file",
  ide_selection: "ide_selection",
  "task-notification": "task-notification",
  // Copilot VS Code
  attachments: "attachments",
  attachment: "attachment",
  editorcontext: "editorContext",
  context: "context",
  current_file: "current_file",
  selection: "selection",
  workspace_info: "workspace_info",
  environment_info: "environment_info",
  reminderinstructions: "reminderInstructions",
};

const MAX_NOTE_CHARS = 1200;
const MAX_DETAIL_CHARS = 300;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

const NESTED_CHILDREN_BY_PARENT: Record<string, ReadonlySet<string>> = {
  attachments: new Set(["attachment"]),
  editorcontext: new Set(["attachments", "attachment", "current_file", "selection"]),
  context: new Set(["attachments", "attachment", "current_file", "selection"]),
};

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 95 || // _
    code === 45 // -
  );
}

function isWhitespaceChar(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Computes non-overlapping sorted ranges covering fenced code blocks (``` / ~~~)
 * and inline backtick code spans in strictly O(N) time.
 */
function findProtectedCodeRanges(raw: string): TextRange[] {
  const ranges: TextRange[] = [];
  const len = raw.length;

  // Pass 1: Fenced code blocks (line-by-line)
  const fenceRanges: TextRange[] = [];
  let lineStart = 0;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStartOffset = 0;

  while (lineStart < len) {
    let nl = raw.indexOf("\n", lineStart);
    if (nl === -1) nl = len;
    const lineEnd = nl < len ? nl + 1 : len;
    const rawLine = raw.slice(lineStart, nl).replace(/\r$/, "");

    let indent = 0;
    while (indent < rawLine.length && indent < 4 && rawLine[indent] === " ") {
      indent += 1;
    }

    if (!inFence) {
      if (indent <= 3 && indent < rawLine.length) {
        const ch = rawLine[indent]!;
        if (ch === "`" || ch === "~") {
          let count = 0;
          while (indent + count < rawLine.length && rawLine[indent + count] === ch) {
            count += 1;
          }
          const rest = rawLine.slice(indent + count);
          if (count >= 3 && (ch === "~" || !rest.includes("`"))) {
            inFence = true;
            fenceChar = ch;
            fenceLen = count;
            fenceStartOffset = lineStart;
          }
        }
      }
    } else if (indent <= 3 && indent < rawLine.length && rawLine[indent] === fenceChar) {
      let count = 0;
      while (indent + count < rawLine.length && rawLine[indent + count] === fenceChar) {
        count += 1;
      }
      const trailing = rawLine.slice(indent + count).trim();
      if (count >= fenceLen && trailing.length === 0) {
        fenceRanges.push({ start: fenceStartOffset, end: lineEnd });
        inFence = false;
      }
    }

    lineStart = lineEnd;
  }

  if (inFence) {
    fenceRanges.push({ start: fenceStartOffset, end: len });
  }

  // Pass 2: Inline backtick spans outside fenced code blocks (strictly O(N))
  interface BacktickRun {
    start: number;
    end: number;
    len: number;
    segId: number;
  }
  const runs: BacktickRun[] = [];
  const positionsByLen = new Map<number, number[]>();
  let fenceIdx = 0;
  let segId = 0;
  let i = 0;

  while (i < len) {
    while (fenceIdx < fenceRanges.length && fenceRanges[fenceIdx]!.end <= i) {
      fenceIdx += 1;
      segId += 1;
    }
    const activeFence = fenceRanges[fenceIdx];
    if (activeFence && i >= activeFence.start && i < activeFence.end) {
      ranges.push(activeFence);
      i = activeFence.end;
      fenceIdx += 1;
      segId += 1;
      continue;
    }

    if (raw[i] === "\n") {
      // Check for blank line (paragraph boundary) which terminates CommonMark inline code spans
      let k = i + 1;
      while (k < len && (raw[k] === " " || raw[k] === "\t" || raw[k] === "\r")) {
        k += 1;
      }
      if (k < len && raw[k] === "\n") {
        segId += 1;
      }
      i += 1;
      continue;
    }

    if (raw[i] === "`") {
      const limit = activeFence ? activeFence.start : len;
      let tickCount = 0;
      while (i + tickCount < limit && raw[i + tickCount] === "`") {
        tickCount += 1;
      }
      const runIdx = runs.length;
      runs.push({ start: i, end: i + tickCount, len: tickCount, segId });
      let list = positionsByLen.get(tickCount);
      if (!list) {
        list = [];
        positionsByLen.set(tickCount, list);
      }
      list.push(runIdx);
      i += tickCount;
      continue;
    }

    i += 1;
  }

  const cursorByLen = new Map<number, number>();
  let rIdx = 0;
  while (rIdx < runs.length) {
    const run = runs[rIdx]!;
    const positions = positionsByLen.get(run.len)!;
    let cur = cursorByLen.get(run.len) ?? 0;
    while (cur < positions.length && positions[cur]! <= rIdx) {
      cur += 1;
    }
    cursorByLen.set(run.len, cur);
    if (cur < positions.length) {
      const matchRunIdx = positions[cur]!;
      const matchRun = runs[matchRunIdx]!;
      if (matchRun.segId === run.segId) {
        ranges.push({ start: run.start, end: matchRun.end });
        cursorByLen.set(run.len, cur + 1);
        rIdx = matchRunIdx + 1;
        continue;
      }
    }
    rIdx += 1;
  }

  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

function advanceRangeCursor(
  offset: number,
  ranges: readonly TextRange[],
  cursor: { idx: number }
): TextRange | undefined {
  while (cursor.idx < ranges.length && ranges[cursor.idx]!.end <= offset) {
    cursor.idx += 1;
  }
  const cur = ranges[cursor.idx];
  if (cur && offset >= cur.start && offset < cur.end) {
    return cur;
  }
  return undefined;
}

interface ParsedOpenTag {
  tagLower: string;
  attrs: string;
  gtIdx: number;
  selfClosing: boolean;
}

function tryReadAllowedOpenTag(raw: string, ltIdx: number): ParsedOpenTag | null {
  const len = raw.length;
  if (ltIdx + 2 >= len || raw[ltIdx] !== "<") return null;
  if (!isAsciiLetter(raw.charCodeAt(ltIdx + 1))) return null;

  let nameEnd = ltIdx + 2;
  while (nameEnd < len && nameEnd - (ltIdx + 1) <= 48 && isTagNameChar(raw.charCodeAt(nameEnd))) {
    nameEnd += 1;
  }
  if (nameEnd >= len) return null;

  const afterCode = raw.charCodeAt(nameEnd);
  if (afterCode !== 62 && afterCode !== 47 && !isWhitespaceChar(afterCode)) {
    return null;
  }

  const tagLower = raw.slice(ltIdx + 1, nameEnd).toLowerCase();
  if (!CANONICAL_TAGS[tagLower]) return null;

  // Scan attributes up to '>'
  let p = nameEnd;
  let quote: string | null = null;
  const maxAttrEnd = Math.min(len, ltIdx + 2048);
  while (p < maxAttrEnd) {
    const ch = raw[p]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        const selfClosing = p > nameEnd && raw[p - 1] === "/";
        const attrRaw = raw.slice(nameEnd, selfClosing ? p - 1 : p).trim();
        return { tagLower, attrs: attrRaw, gtIdx: p, selfClosing };
      } else if (ch === "<") {
        return null;
      }
    }
    p += 1;
  }
  return null;
}

function tryReadCloseTag(raw: string, ltIdx: number, expectedTagLower: string): number {
  const len = raw.length;
  if (ltIdx + 3 >= len || raw[ltIdx] !== "<" || raw[ltIdx + 1] !== "/") return -1;
  const nameStart = ltIdx + 2;
  const nameEnd = nameStart + expectedTagLower.length;
  if (nameEnd >= len) return -1;
  const cand = raw.slice(nameStart, nameEnd).toLowerCase();
  if (cand !== expectedTagLower) return -1;

  let p = nameEnd;
  while (p < len && isWhitespaceChar(raw.charCodeAt(p))) {
    p += 1;
  }
  if (p < len && raw[p] === ">") {
    return p + 1;
  }
  return -1;
}

function scanTopLevelEnvelopeBlocks(
  raw: string,
  protectedRanges: readonly TextRange[]
): { blocks: ExtractedTagBlock[]; outerSegments: string[] } {
  const blocks: ExtractedTagBlock[] = [];
  const outerSegments: string[] = [];
  const cursor = { idx: 0 };
  const len = raw.length;
  let lastOuterPos = 0;
  let pos = 0;

  while (pos < len) {
    const prot = advanceRangeCursor(pos, protectedRanges, cursor);
    if (prot) {
      pos = prot.end;
      continue;
    }

    const lt = raw.indexOf("<", pos);
    if (lt === -1) break;

    const protAtLt = advanceRangeCursor(lt, protectedRanges, cursor);
    if (protAtLt) {
      pos = protAtLt.end;
      continue;
    }

    const open = tryReadAllowedOpenTag(raw, lt);
    if (!open) {
      pos = lt + 1;
      continue;
    }

    if (lt > lastOuterPos) {
      outerSegments.push(raw.slice(lastOuterPos, lt));
    }

    if (open.selfClosing) {
      blocks.push({
        tagLower: open.tagLower,
        canonicalTag: CANONICAL_TAGS[open.tagLower]!,
        attrs: open.attrs,
        inner: "",
        start: lt,
        end: open.gtIdx + 1,
        closed: true,
      });
      pos = open.gtIdx + 1;
      lastOuterPos = pos;
      continue;
    }

    // Scan forward for matching </tagLower>, tracking same-tag nesting
    let depth = 1;
    let scanPos = open.gtIdx + 1;
    const innerCursor = { idx: cursor.idx };
    let closeEnd = -1;
    let closeStart = -1;

    while (scanPos < len) {
      const innerProt = advanceRangeCursor(scanPos, protectedRanges, innerCursor);
      if (innerProt) {
        scanPos = innerProt.end;
        continue;
      }
      const nextLt = raw.indexOf("<", scanPos);
      if (nextLt === -1) break;

      const innerProtAtLt = advanceRangeCursor(nextLt, protectedRanges, innerCursor);
      if (innerProtAtLt) {
        scanPos = innerProtAtLt.end;
        continue;
      }

      if (raw[nextLt + 1] === "/") {
        const endOfClose = tryReadCloseTag(raw, nextLt, open.tagLower);
        if (endOfClose !== -1) {
          depth -= 1;
          if (depth === 0) {
            closeStart = nextLt;
            closeEnd = endOfClose;
            break;
          }
          scanPos = endOfClose;
          continue;
        }
      } else {
        const nested = tryReadAllowedOpenTag(raw, nextLt);
        if (nested && nested.tagLower === open.tagLower && !nested.selfClosing) {
          depth += 1;
          scanPos = nested.gtIdx + 1;
          continue;
        }
      }
      scanPos = nextLt + 1;
    }

    if (closeEnd !== -1) {
      blocks.push({
        tagLower: open.tagLower,
        canonicalTag: CANONICAL_TAGS[open.tagLower]!,
        attrs: open.attrs,
        inner: raw.slice(open.gtIdx + 1, closeStart),
        start: lt,
        end: closeEnd,
        closed: true,
      });
      pos = closeEnd;
      lastOuterPos = closeEnd;
      cursor.idx = innerCursor.idx;
    } else {
      // Unclosed / truncated opening tag: stop at next top-level sibling allowlisted tag or EOF
      const allowedChildren = NESTED_CHILDREN_BY_PARENT[open.tagLower];
      let blockEnd = len;
      let sibPos = open.gtIdx + 1;
      const sibCursor = { idx: cursor.idx };

      while (sibPos < len) {
        const sibProt = advanceRangeCursor(sibPos, protectedRanges, sibCursor);
        if (sibProt) {
          sibPos = sibProt.end;
          continue;
        }
        const sibLt = raw.indexOf("<", sibPos);
        if (sibLt === -1) break;
        const sibProtAtLt = advanceRangeCursor(sibLt, protectedRanges, sibCursor);
        if (sibProtAtLt) {
          sibPos = sibProtAtLt.end;
          continue;
        }
        const sibOpen = tryReadAllowedOpenTag(raw, sibLt);
        if (sibOpen) {
          if (allowedChildren?.has(sibOpen.tagLower)) {
            sibPos = sibOpen.gtIdx + 1;
            continue;
          }
          blockEnd = sibLt;
          break;
        }
        sibPos = sibLt + 1;
      }

      let inner = raw.slice(open.gtIdx + 1, blockEnd);
      if (blockEnd === len) {
        // Trim partial trailing `</TAG...` fragment at EOF if truncated mid-closing-tag
        const tailLt = inner.lastIndexOf("</");
        if (tailLt !== -1 && tailLt >= inner.length - 32 && !inner.includes(">", tailLt)) {
          const frag = inner.slice(tailLt + 2).toLowerCase();
          if (open.tagLower.startsWith(frag)) {
            inner = inner.slice(0, tailLt);
          }
        }
      }
      blocks.push({
        tagLower: open.tagLower,
        canonicalTag: CANONICAL_TAGS[open.tagLower]!,
        attrs: open.attrs,
        inner,
        start: lt,
        end: blockEnd,
        closed: false,
      });
      pos = blockEnd;
      lastOuterPos = blockEnd;
    }
  }

  if (lastOuterPos < len) {
    outerSegments.push(raw.slice(lastOuterPos));
  }

  return { blocks, outerSegments };
}

function basenameOfPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function truncText(raw: string, maxChars: number): string {
  const s = raw.trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function isImagePathOrHint(pathOrLabel: string, hintText = ""): boolean {
  if (IMAGE_EXT_RE.test(pathOrLabel.trim())) return true;
  return /\b(?:image|screenshot|photo|picture|png|jpg|jpeg|webp)\b/i.test(hintText);
}

function parseXmlAttr(attrs: string, name: string): string | undefined {
  if (!attrs) return undefined;
  const target = name.toLowerCase();
  const len = attrs.length;
  let i = 0;
  while (i < len) {
    while (i < len && isWhitespaceChar(attrs.charCodeAt(i))) i += 1;
    if (i >= len) break;
    const keyStart = i;
    while (i < len && attrs[i] !== "=" && !isWhitespaceChar(attrs.charCodeAt(i))) {
      i += 1;
    }
    const key = attrs.slice(keyStart, i).toLowerCase();
    while (i < len && isWhitespaceChar(attrs.charCodeAt(i))) i += 1;
    if (i < len && attrs[i] === "=") {
      i += 1;
      while (i < len && isWhitespaceChar(attrs.charCodeAt(i))) i += 1;
      let val = "";
      if (i < len && (attrs[i] === '"' || attrs[i] === "'")) {
        const q = attrs[i]!;
        i += 1;
        const valStart = i;
        while (i < len && attrs[i] !== q) i += 1;
        val = attrs.slice(valStart, i);
        if (i < len && attrs[i] === q) i += 1;
      } else {
        const valStart = i;
        while (i < len && !isWhitespaceChar(attrs.charCodeAt(i))) i += 1;
        val = attrs.slice(valStart, i);
      }
      if (key === target) return val.trim();
    }
  }
  return undefined;
}

function extractInlineSubtag(xml: string, tagName: string): string | undefined {
  const openToken = `<${tagName}`;
  const lower = xml.toLowerCase();
  const idx = lower.indexOf(openToken.toLowerCase());
  if (idx === -1) return undefined;
  const gt = xml.indexOf(">", idx + openToken.length);
  if (gt === -1) return undefined;
  const closeToken = `</${tagName}>`;
  const closeIdx = lower.indexOf(closeToken.toLowerCase(), gt + 1);
  if (closeIdx === -1) return xml.slice(gt + 1).trim();
  return xml.slice(gt + 1, closeIdx).trim();
}

function extractPathFromText(text: string): string | undefined {
  // Match markdown link/image target: ![alt](path) or [label](path)
  const mdMatch = /!?\[[^\]]*\]\(([^)\n]+)\)/.exec(text);
  if (mdMatch?.[1]) return mdMatch[1].trim();

  // Match (path: ...) or path: ...
  const pathFieldMatch = /\b(?:path|file|filePath)\s*:\s*["']?([^"'\n\r)]+)["']?/i.exec(text);
  if (pathFieldMatch?.[1]) return pathFieldMatch[1].trim();

  // Match quoted Windows or POSIX path
  const quotedPathMatch = /["']((?:[A-Za-z]:\\|\\\\|\/)[^"'\n\r]+)["']/.exec(text);
  if (quotedPathMatch?.[1]) return quotedPathMatch[1].trim();

  // Match unquoted Windows path (C:\...) or POSIX absolute path (/...)
  const winMatch = /([A-Za-z]:\\[^\s"'<>|]+(?:\.[A-Za-z0-9]{1,8})?)/.exec(text);
  if (winMatch?.[1]) return winMatch[1].trim();

  const posixMatch = /(?:^|[\s(])(\/(?:Users|home|tmp|var|opt|mnt|workspace|app|src|d|c)\/[^\s"'<>)]+)/.exec(text);
  if (posixMatch?.[1]) return posixMatch[1].trim();

  return undefined;
}

function stripAntigravityOuterBoilerplate(segments: readonly string[]): string {
  const joined = segments.join("\n");
  const lines = joined.split(/\r?\n/);
  const kept: string[] = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (kept.length > 0 && kept[kept.length - 1] !== "") {
        kept.push("");
      }
      continue;
    }
    if (
      /^the user'?s message is:?$/i.test(t) ||
      /^user'?s request:?$/i.test(t) ||
      /^the following is a <[^>]+> not actually sent by the user\.?(?:\s+it is provided by the system.*)?$/i.test(t) ||
      /^it is provided by the system as important information to pay attention to\.?$/i.test(t) ||
      /^this is an ephemeral message.*$/i.test(t)
    ) {
      continue;
    }
    kept.push(line);
  }

  // Trim leading/trailing empty lines or orphan horizontal dividers left by stripped blocks
  while (kept.length > 0 && (kept[0]!.trim() === "" || /^-{3,}$/.test(kept[0]!.trim()))) {
    kept.shift();
  }
  while (
    kept.length > 0 &&
    (kept[kept.length - 1]!.trim() === "" || /^-{3,}$/.test(kept[kept.length - 1]!.trim()))
  ) {
    kept.pop();
  }

  return kept.join("\n").trim();
}

function pushUniqueSetting(
  list: MessageSettingChange[],
  item: MessageSettingChange
): void {
  const setting = item.setting.trim();
  const to = item.to.trim();
  const from = item.from?.trim() || undefined;
  if (!setting || !to) return;
  const key = `${setting.toLowerCase()}|${(from ?? "").toLowerCase()}|${to.toLowerCase()}`;
  if (
    list.some(
      (x) =>
        `${x.setting.toLowerCase()}|${(x.from ?? "").toLowerCase()}|${x.to.toLowerCase()}` ===
        key
    )
  ) {
    return;
  }
  list.push({ setting, ...(from ? { from } : {}), to });
}

function pushUniqueAttachment(
  list: MessageAttachment[],
  item: MessageAttachment
): void {
  const label = item.label.trim();
  const path = item.path?.trim() || undefined;
  if (!label) return;
  const key = `${item.kind}|${(path ?? label).toLowerCase()}|${label.toLowerCase()}`;
  if (
    list.some(
      (x) =>
        `${x.kind}|${(x.path ?? x.label).toLowerCase()}|${x.label.toLowerCase()}` === key
    )
  ) {
    return;
  }
  list.push({ kind: item.kind, label, ...(path ? { path } : {}) });
}

function pushUniqueContext(
  list: MessageContextItem[],
  item: MessageContextItem
): void {
  const label = item.label.trim();
  const detail = item.detail?.trim() || undefined;
  if (!label) return;
  const key = `${item.kind}|${label.toLowerCase()}`;
  if (list.some((x) => `${x.kind}|${x.label.toLowerCase()}` === key)) {
    return;
  }
  list.push({ kind: item.kind, label, ...(detail ? { detail: truncText(detail, MAX_DETAIL_CHARS) } : {}) });
}

function pushUniqueNote(
  list: MessageEnvelopeNote[],
  item: MessageEnvelopeNote
): void {
  const label = item.label.trim();
  const text = truncText(item.text, MAX_NOTE_CHARS);
  if (!label || !text) return;
  const key = `${item.kind}|${label.toLowerCase()}|${text}`;
  if (list.some((x) => `${x.kind}|${x.label.toLowerCase()}|${x.text}` === key)) {
    return;
  }
  list.push({ kind: item.kind, label, text });
}

function pushUniqueTag(list: string[], tag: string): void {
  if (!tag) return;
  if (!list.some((t) => t.toLowerCase() === tag.toLowerCase())) {
    list.push(tag);
  }
}

function parseSettingsChangeBlock(
  inner: string,
  settingsChanges: MessageSettingChange[],
  notes: MessageEnvelopeNote[]
): void {
  const customLines: string[] = [];
  for (const rawLine of inner.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      /^the user'?s settings have changed:?$/i.test(line) ||
      /^no need to comment/i.test(line) ||
      /^if reporting what model/i.test(line) ||
      /^you (?:can|may|should) (?:use|refer)/i.test(line)
    ) {
      continue;
    }
    const stripped = line.replace(/^[-*•]\s*/, "").trim();
    const arrowMatch = /^([^:\n]{1,64}):\s*(.+?)\s*(?:->|→)\s*(.+)$/.exec(stripped);
    if (arrowMatch?.[1] && arrowMatch[2] && arrowMatch[3]) {
      pushUniqueSetting(settingsChanges, {
        setting: arrowMatch[1].trim(),
        from: arrowMatch[2].trim(),
        to: arrowMatch[3].trim(),
      });
      continue;
    }
    const changedMatch = /^([^:\n]{1,64})\s+changed\s+from\s+(.+?)\s+to\s+(.+)$/i.exec(stripped);
    if (changedMatch?.[1] && changedMatch[2] && changedMatch[3]) {
      pushUniqueSetting(settingsChanges, {
        setting: changedMatch[1].trim(),
        from: changedMatch[2].trim(),
        to: changedMatch[3].trim(),
      });
      continue;
    }
    const colonMatch = /^([^:\n]{1,64}):\s*(.+)$/.exec(stripped);
    if (colonMatch?.[1] && colonMatch[2]) {
      pushUniqueSetting(settingsChanges, {
        setting: colonMatch[1].trim(),
        to: colonMatch[2].trim(),
      });
      continue;
    }
    customLines.push(stripped);
  }
  if (customLines.length > 0) {
    pushUniqueNote(notes, {
      kind: "system",
      label: "Settings",
      text: customLines.join("\n"),
    });
  }
}

function parseAdditionalMetadataBlock(
  inner: string,
  attachments: MessageAttachment[],
  notes: MessageEnvelopeNote[]
): void {
  const customLines: string[] = [];
  let inUploadedImages = false;

  for (const rawLine of inner.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (!inUploadedImages && customLines.length > 0 && customLines[customLines.length - 1] !== "") {
        customLines.push("");
      }
      continue;
    }

    // Suppress redundant local time / timezone / embed boilerplate
    if (
      /^(?:the\s+)?(?:current\s+)?local\s+time\s*(?:is)?:?/i.test(line) ||
      /^current\s+date(?:\/time)?\s*(?:is)?:?/i.test(line) ||
      /^timezone\s*:/i.test(line) ||
      /^you can embed (?:this|these) images?(?:\(s\))? in an artifact/i.test(line) ||
      /^(?:here is (?:some )?)?additional metadata:?$/i.test(line) ||
      /^this metadata was automatically/i.test(line) ||
      /^do not mention this metadata/i.test(line) ||
      /^the user is currently (?:working|viewing) in embed/i.test(line)
    ) {
      inUploadedImages = false;
      continue;
    }

    if (/^the user has uploaded (?:\d+|an?|one|\w+) image(?:\(s\)|s)?:?$/i.test(line)) {
      inUploadedImages = true;
      continue;
    }

    if (inUploadedImages && /^[-*•]\s+/.test(line)) {
      const stripped = line.replace(/^[-*•]\s+/, "").trim();
      const imgPath = extractPathFromText(stripped) ?? stripped;
      if (imgPath) {
        const base = basenameOfPath(imgPath);
        pushUniqueAttachment(attachments, {
          kind: isImagePathOrHint(imgPath, line) || inUploadedImages ? "image" : "file",
          label: base || imgPath,
          path: imgPath,
        });
      }
      continue;
    }

    inUploadedImages = false;

    // Check for single-line uploaded image / attached file references
    const mentionsMedia =
      /\b(?:uploaded|attached|attachment|image|screenshot|media)\b/i.test(line) ||
      /!\[[^\]]*\]\([^)]+\)/.test(line);
    const foundPath = extractPathFromText(line);
    if (foundPath && (mentionsMedia || isImagePathOrHint(foundPath, line))) {
      const label = basenameOfPath(foundPath) || foundPath;
      pushUniqueAttachment(attachments, {
        kind: isImagePathOrHint(foundPath, line) ? "image" : "file",
        label,
        path: foundPath,
      });
      continue;
    }
    if (mentionsMedia) {
      const fileNameMatch = /\b([A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif))\b/i.exec(line);
      if (fileNameMatch?.[1]) {
        pushUniqueAttachment(attachments, {
          kind: "image",
          label: fileNameMatch[1],
        });
        continue;
      }
      if (/^the user has uploaded (?:an |a )?image/i.test(line)) {
        pushUniqueAttachment(attachments, {
          kind: "image",
          label: "Uploaded image",
        });
        continue;
      }
    }

    customLines.push(line);
  }

  const leftover = customLines.join("\n").trim();
  if (leftover) {
    pushUniqueNote(notes, {
      kind: "metadata",
      label: "Metadata",
      text: leftover,
    });
  }
}

function parseAttachmentsContainer(
  block: ExtractedTagBlock,
  attachments: MessageAttachment[],
  contextItems: MessageContextItem[]
): void {
  if (block.tagLower === "attachment") {
    const pathAttr =
      parseXmlAttr(block.attrs, "filePath") ??
      parseXmlAttr(block.attrs, "path") ??
      parseXmlAttr(block.attrs, "uri");
    const nameAttr = parseXmlAttr(block.attrs, "name");
    const idAttr = parseXmlAttr(block.attrs, "id");
    const typeAttr =
      parseXmlAttr(block.attrs, "type") ??
      parseXmlAttr(block.attrs, "mimeType") ??
      "";
    const innerTrim = block.inner.trim();
    const detectedPath = pathAttr || extractPathFromText(innerTrim);
    const label =
      nameAttr ||
      (detectedPath ? basenameOfPath(detectedPath) : "") ||
      idAttr ||
      (innerTrim && innerTrim.length <= 64 && !innerTrim.includes("\n") ? innerTrim : "Attachment");
    const isImg = isImagePathOrHint(detectedPath ?? label, `${typeAttr} ${block.attrs}`);
    pushUniqueAttachment(attachments, {
      kind: isImg ? "image" : "file",
      label,
      ...(detectedPath ? { path: detectedPath } : {}),
    });
    return;
  }

  // <attachments> container: may contain nested <attachment ...> tags or text lines
  const inner = block.inner;
  const nestedRanges = findProtectedCodeRanges(inner);
  const { blocks: nestedBlocks, outerSegments } = scanTopLevelEnvelopeBlocks(inner, nestedRanges);
  for (const nb of nestedBlocks) {
    if (nb.tagLower === "attachment") {
      parseAttachmentsContainer(nb, attachments, contextItems);
    }
  }
  for (const line of outerSegments.join("\n").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const p = extractPathFromText(t);
    if (p) {
      pushUniqueAttachment(attachments, {
        kind: isImagePathOrHint(p, t) ? "image" : "file",
        label: basenameOfPath(p) || p,
        path: p,
      });
    } else if (!/^<\/?attachment/i.test(t)) {
      pushUniqueContext(contextItems, {
        kind: "system",
        label: truncText(t, 48),
        detail: t,
      });
    }
  }
}

/**
 * Checks whether raw text contains a closed </USER_REQUEST> tag outside code blocks.
 */
export function hasClosedUserRequestTag(raw: string): boolean {
  if (typeof raw !== "string" || !raw.includes("<")) return false;
  const protectedRanges = findProtectedCodeRanges(raw);
  const { blocks } = scanTopLevelEnvelopeBlocks(raw, protectedRanges);
  return blocks.some((b) => b.tagLower === "user_request" && b.closed);
}

/**
 * Parses IDE harness envelope tags (Antigravity, Claude Code, Copilot VS Code)
 * in linear time while preserving HTML/JSX and any tags inside fenced code
 * blocks or inline backticks.
 */
export function parseMessageEnvelope(raw: string): ParsedMessageEnvelope {
  if (typeof raw !== "string" || !raw) {
    return { body: "", hadEnvelope: false };
  }
  if (!raw.includes("<")) {
    return { body: raw, hadEnvelope: false };
  }

  const protectedRanges = findProtectedCodeRanges(raw);
  const { blocks, outerSegments } = scanTopLevelEnvelopeBlocks(raw, protectedRanges);

  if (blocks.length === 0) {
    return { body: raw, hadEnvelope: false };
  }

  const userRequestParts: string[] = [];
  let commandName: string | undefined;
  let commandMessage: string | undefined;
  let commandArgs: string | undefined;
  const settingsChanges: MessageSettingChange[] = [];
  const attachments: MessageAttachment[] = [];
  const contextItems: MessageContextItem[] = [];
  const notes: MessageEnvelopeNote[] = [];
  const strippedTags: string[] = [];

  for (const block of blocks) {
    pushUniqueTag(strippedTags, block.canonicalTag);
    const inner = block.inner.trim();

    switch (block.tagLower) {
      case "user_request": {
        if (inner) userRequestParts.push(inner);
        break;
      }
      case "user_settings_change": {
        parseSettingsChangeBlock(block.inner, settingsChanges, notes);
        break;
      }
      case "additional_metadata": {
        parseAdditionalMetadataBlock(block.inner, attachments, notes);
        break;
      }
      case "ephemeral_message": {
        if (inner) {
          pushUniqueNote(notes, {
            kind: "system",
            label: "Ephemeral notice",
            text: inner,
          });
        }
        break;
      }
      case "system_message": {
        if (inner) {
          const msgIdx = inner.indexOf("[Message]");
          const contentMatch =
            msgIdx !== -1 ? /\bcontent=([\s\S]+)$/i.exec(inner.slice(msgIdx)) : null;
          const noteText = contentMatch?.[1] ? contentMatch[1].trim() : inner;
          if (noteText) {
            pushUniqueNote(notes, {
              kind: "system",
              label: "System message",
              text: noteText,
            });
          }
        }
        break;
      }
      case "user_information": {
        const wsLine = block.inner
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => /^-\s*(?:[A-Za-z]:\\|\/)/.test(l) || /^Active Workspaces:/i.test(l));
        const wsPath = wsLine ? extractPathFromText(wsLine) : undefined;
        if (wsPath) {
          pushUniqueContext(contextItems, {
            kind: "workspace",
            label: `Workspace: ${basenameOfPath(wsPath) || wsPath}`,
            detail: wsPath,
          });
        } else if (inner) {
          const customLines = block.inner
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(
              (l) =>
                l.length > 0 &&
                !/^the user'?s os version is/i.test(l) &&
                !/^active workspaces:?$/i.test(l) &&
                !/^command working directory:/i.test(l) &&
                !/^files relating to the user/i.test(l) &&
                !/^app data directory:/i.test(l) &&
                !/^conversation id:/i.test(l) &&
                !/^artifact directory path:/i.test(l)
            );
          if (customLines.length > 0) {
            pushUniqueNote(notes, {
              kind: "system",
              label: "User info",
              text: customLines.join("\n"),
            });
          }
        }
        break;
      }
      case "active_editor":
      case "current_file": {
        const p = extractPathFromText(inner);
        const base = p ? basenameOfPath(p) : "";
        const label = base
          ? `${block.tagLower === "active_editor" ? "Editor" : "File"}: ${base}`
          : block.tagLower === "active_editor"
            ? "Active editor"
            : "Current file";
        if (inner || p) {
          pushUniqueContext(contextItems, {
            kind: block.tagLower === "active_editor" ? "editor" : "opened_file",
            label,
            ...(inner ? { detail: inner } : {}),
          });
        }
        break;
      }
      case "editorcontext":
      case "context": {
        const p = extractPathFromText(inner);
        const base = p ? basenameOfPath(p) : "";
        if (base) {
          pushUniqueContext(contextItems, {
            kind: "editor",
            label: `Editor: ${base}`,
            detail: inner,
          });
        } else if (inner) {
          pushUniqueContext(contextItems, {
            kind: block.tagLower === "editorcontext" ? "editor" : "system",
            label: block.tagLower === "editorcontext" ? "Editor context" : "Context",
            detail: inner,
          });
        }
        break;
      }
      case "workspace_context":
      case "workspace_info": {
        const p = extractPathFromText(inner);
        const base = p ? basenameOfPath(p) : "";
        if (base || inner) {
          pushUniqueContext(contextItems, {
            kind: "workspace",
            label: base ? `Workspace: ${base}` : "Workspace",
            ...(inner ? { detail: inner } : {}),
          });
        }
        break;
      }
      case "environment":
      case "environment_details":
      case "environment_info": {
        if (inner) {
          pushUniqueContext(contextItems, {
            kind: "system",
            label: "Environment",
            detail: inner,
          });
        }
        break;
      }
      // Claude Code
      case "command-name": {
        if (inner) {
          commandName = inner.startsWith("/") ? inner : `/${inner}`;
        }
        break;
      }
      case "command-message": {
        if (inner) commandMessage = inner;
        break;
      }
      case "command-args": {
        if (inner) commandArgs = inner;
        break;
      }
      case "local-command-stdout": {
        if (inner && inner !== "(no content)") {
          pushUniqueNote(notes, {
            kind: "command_output",
            label: "Command output",
            text: inner,
          });
        }
        break;
      }
      case "local-command-stderr": {
        if (inner) {
          pushUniqueNote(notes, {
            kind: "command_error",
            label: "Command error",
            text: inner,
          });
        }
        break;
      }
      case "local-command-caveat": {
        if (
          inner &&
          !/^caveat:\s*the messages below were generated by the user while running local commands/i.test(
            inner
          )
        ) {
          pushUniqueNote(notes, {
            kind: "system",
            label: "Command caveat",
            text: inner,
          });
        }
        break;
      }
      case "system-reminder": {
        if (inner) {
          pushUniqueNote(notes, {
            kind: "system",
            label: "System reminder",
            text: inner,
          });
        }
        break;
      }
      case "reminderinstructions": {
        // Pure harness boilerplate; stripped cleanly without noisy notes
        break;
      }
      case "ide_opened_file": {
        const p = extractPathFromText(inner);
        const base = p ? basenameOfPath(p) : "";
        pushUniqueContext(contextItems, {
          kind: "opened_file",
          label: base ? `Opened: ${base}` : "Opened file",
          ...(inner ? { detail: inner } : {}),
        });
        break;
      }
      case "ide_selection":
      case "selection": {
        const p = extractPathFromText(inner);
        const base = p ? basenameOfPath(p) : "";
        const firstLine = inner.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
        const shortLabel = base
          ? `Selection: ${base}`
          : firstLine
            ? `Selection: ${truncText(firstLine, 36)}`
            : "Selection";
        pushUniqueContext(contextItems, {
          kind: "selection",
          label: shortLabel,
          ...(inner ? { detail: inner } : {}),
        });
        break;
      }
      case "task-notification": {
        const summary = extractInlineSubtag(inner, "summary");
        const status = extractInlineSubtag(inner, "status");
        const taskId = extractInlineSubtag(inner, "task-id");
        const result = extractInlineSubtag(inner, "result");
        const labelText = summary || status || taskId || "Task notification";
        pushUniqueContext(contextItems, {
          kind: "task",
          label: `Task: ${truncText(labelText, 44)}`,
          detail: inner,
        });
        const noteText = result || (!summary && inner ? inner : "");
        if (noteText) {
          pushUniqueNote(notes, {
            kind: "task_result",
            label: "Task result",
            text: noteText,
          });
        }
        break;
      }
      case "attachments":
      case "attachment": {
        parseAttachmentsContainer(block, attachments, contextItems);
        break;
      }
      default:
        break;
    }
  }

  let slashCommand: MessageSlashCommand | undefined;
  const effectiveCmdName =
    commandName ||
    (commandMessage
      ? commandMessage.startsWith("/")
        ? commandMessage
        : `/${commandMessage}`
      : undefined);
  if (effectiveCmdName) {
    slashCommand = {
      name: effectiveCmdName,
      ...(commandArgs ? { args: commandArgs } : {}),
    };
  }

  const cleanedOuter = stripAntigravityOuterBoilerplate(outerSegments);
  const requestBody = userRequestParts.join("\n\n").trim();

  let body = "";
  if (requestBody && cleanedOuter) {
    body = `${requestBody}\n\n${cleanedOuter}`;
  } else if (requestBody) {
    body = requestBody;
  } else if (cleanedOuter) {
    body = cleanedOuter;
  } else if (slashCommand) {
    body = slashCommand.args ? `${slashCommand.name} ${slashCommand.args}` : slashCommand.name;
  } else if (settingsChanges.length > 0) {
    body = settingsChanges
      .map((sc) =>
        sc.from ? `${sc.setting}: ${sc.from} → ${sc.to}` : `${sc.setting}: ${sc.to}`
      )
      .join("\n");
  } else {
    const taskItem = contextItems.find((c) => c.kind === "task");
    if (taskItem) {
      body = taskItem.label;
    } else if (notes.length > 0) {
      const promoted = notes.shift()!;
      body = promoted.text;
    } else if (attachments.length > 0) {
      body =
        attachments.length === 1
          ? `Attached ${attachments[0]!.label}`
          : `Attached ${attachments.length} files (${attachments.map((a) => a.label).join(", ")})`;
    } else if (contextItems.length > 0) {
      body = contextItems.map((c) => c.label).join(" · ");
    } else {
      body = raw.trim();
    }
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
    body: body.trim(),
    hadEnvelope: true,
    meta,
  };
}

/**
 * Defensive runtime validator for backend `event.payload?.messageMeta`.
 */
export function coerceMessageMeta(raw: unknown): MessageEnvelopeMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;

  const meta: MessageEnvelopeMeta = {};
  let hasAny = false;

  if (obj.hadEnvelope === true) {
    meta.hadEnvelope = true;
    hasAny = true;
  }

  if (obj.slashCommand && typeof obj.slashCommand === "object" && !Array.isArray(obj.slashCommand)) {
    const sc = obj.slashCommand as Record<string, unknown>;
    if (typeof sc.name === "string" && sc.name.trim()) {
      meta.slashCommand = {
        name: sc.name.trim(),
        ...(typeof sc.args === "string" && sc.args.trim() ? { args: sc.args.trim() } : {}),
      };
      hasAny = true;
    }
  }

  if (Array.isArray(obj.settingsChanges)) {
    const list: MessageSettingChange[] = [];
    for (const item of obj.settingsChanges) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.setting === "string" && typeof rec.to === "string") {
        pushUniqueSetting(list, {
          setting: rec.setting,
          ...(typeof rec.from === "string" ? { from: rec.from } : {}),
          to: rec.to,
        });
      }
    }
    if (list.length > 0) {
      meta.settingsChanges = list;
      hasAny = true;
    }
  }

  if (Array.isArray(obj.attachments)) {
    const list: MessageAttachment[] = [];
    for (const item of obj.attachments) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const kind = rec.kind === "image" || rec.kind === "file" ? rec.kind : undefined;
      if (kind && typeof rec.label === "string") {
        pushUniqueAttachment(list, {
          kind,
          label: rec.label,
          ...(typeof rec.path === "string" ? { path: rec.path } : {}),
        });
      }
    }
    if (list.length > 0) {
      meta.attachments = list;
      hasAny = true;
    }
  }

  if (Array.isArray(obj.contextItems)) {
    const list: MessageContextItem[] = [];
    const validKinds = new Set([
      "opened_file",
      "selection",
      "editor",
      "workspace",
      "task",
      "system",
    ]);
    for (const item of obj.contextItems) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.kind === "string" &&
        validKinds.has(rec.kind) &&
        typeof rec.label === "string"
      ) {
        pushUniqueContext(list, {
          kind: rec.kind as MessageContextItem["kind"],
          label: rec.label,
          ...(typeof rec.detail === "string" ? { detail: rec.detail } : {}),
        });
      }
    }
    if (list.length > 0) {
      meta.contextItems = list;
      hasAny = true;
    }
  }

  if (Array.isArray(obj.notes)) {
    const list: MessageEnvelopeNote[] = [];
    const validKinds = new Set([
      "metadata",
      "command_output",
      "command_error",
      "task_result",
      "system",
    ]);
    for (const item of obj.notes) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.kind === "string" &&
        validKinds.has(rec.kind) &&
        typeof rec.label === "string" &&
        typeof rec.text === "string"
      ) {
        pushUniqueNote(list, {
          kind: rec.kind as MessageEnvelopeNote["kind"],
          label: rec.label,
          text: rec.text,
        });
      }
    }
    if (list.length > 0) {
      meta.notes = list;
      hasAny = true;
    }
  }

  if (Array.isArray(obj.strippedTags)) {
    const tags: string[] = [];
    for (const t of obj.strippedTags) {
      if (typeof t === "string" && t.trim()) {
        pushUniqueTag(tags, t.trim());
      }
    }
    if (tags.length > 0) {
      meta.strippedTags = tags;
      hasAny = true;
    }
  }

  return hasAny ? meta : undefined;
}

function mergeMessageMeta(
  primary?: MessageEnvelopeMeta,
  secondary?: MessageEnvelopeMeta
): MessageEnvelopeMeta | undefined {
  if (!primary && !secondary) return undefined;
  if (!primary) return secondary;
  if (!secondary) return primary;

  const settingsChanges: MessageSettingChange[] = [];
  for (const s of primary.settingsChanges ?? []) pushUniqueSetting(settingsChanges, s);
  for (const s of secondary.settingsChanges ?? []) pushUniqueSetting(settingsChanges, s);

  const attachments: MessageAttachment[] = [];
  for (const a of primary.attachments ?? []) pushUniqueAttachment(attachments, a);
  for (const a of secondary.attachments ?? []) pushUniqueAttachment(attachments, a);

  const contextItems: MessageContextItem[] = [];
  for (const c of primary.contextItems ?? []) pushUniqueContext(contextItems, c);
  for (const c of secondary.contextItems ?? []) pushUniqueContext(contextItems, c);

  const notes: MessageEnvelopeNote[] = [];
  for (const n of primary.notes ?? []) pushUniqueNote(notes, n);
  for (const n of secondary.notes ?? []) pushUniqueNote(notes, n);

  const strippedTags: string[] = [];
  for (const t of primary.strippedTags ?? []) pushUniqueTag(strippedTags, t);
  for (const t of secondary.strippedTags ?? []) pushUniqueTag(strippedTags, t);

  const slashCommand = primary.slashCommand
    ? {
        name: primary.slashCommand.name,
        ...(primary.slashCommand.args || secondary.slashCommand?.args
          ? { args: primary.slashCommand.args || secondary.slashCommand?.args }
          : {}),
      }
    : secondary.slashCommand;

  const merged: MessageEnvelopeMeta = {
    ...(primary.hadEnvelope || secondary.hadEnvelope ? { hadEnvelope: true as const } : {}),
    ...(slashCommand ? { slashCommand } : {}),
    ...(settingsChanges.length > 0 ? { settingsChanges } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(contextItems.length > 0 ? { contextItems } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(strippedTags.length > 0 ? { strippedTags } : {}),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Resolves clean human-readable message text and merged envelope metadata from
 * raw message text + optional backend `payload.messageMeta`.
 */
export function resolveMessageDisplay(
  rawText: string,
  payloadMeta?: unknown
): ResolvedMessageDisplay {
  const backendMeta = coerceMessageMeta(payloadMeta);
  const parsed = parseMessageEnvelope(rawText);

  if (parsed.hadEnvelope) {
    return {
      text: parsed.body,
      meta: mergeMessageMeta(backendMeta, parsed.meta),
      parsedFromRaw: true,
    };
  }

  return {
    text: rawText,
    ...(backendMeta ? { meta: backendMeta } : {}),
    parsedFromRaw: false,
  };
}

/**
 * Formats a setting change chip label & detailed tooltip.
 */
export function formatSettingChipLabel(change: MessageSettingChange): {
  shortLabel: string;
  tooltip: string;
} {
  const setting = change.setting.trim();
  const to = change.to.trim();
  const from = change.from?.trim();
  const isModel = setting.toLowerCase() === "model selection";
  const shortLabel = isModel ? `Model: ${to}` : `${setting}: ${to}`;
  const fullPrefix = isModel ? "Model Selection" : setting;
  const tooltip = from ? `${fullPrefix}: ${from} → ${to}` : `${fullPrefix}: ${to}`;
  return { shortLabel, tooltip };
}
