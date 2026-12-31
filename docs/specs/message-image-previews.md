# Technical Specification: Inline Image Previews, Create-Once Dedup & Secure Local Media Serving (`S1-198`)

- **Feature:** `message-image-previews`
- **Rigor Tier:** `standard` (cross-cutting schema + telemetry adapters + HTTP/MCP endpoint + Web Studio UI; reuses existing closed layers, Bearer auth gate, and containment helpers — no breaking architectural shift, no ADR required)
- **Status:** Draft for user review (`S1-198` held in `design`)
- **Approved UX Source:** `S1-197` — [mockup.html](file:///d:/Work/Personal/AgentVisualizer/docs/mockups/message-image-previews/mockup.html)
  1. **Layout variant:** `Card + Examine Lineage` — full 16:9 media card inline inside the creating agent's message bubble with bi-directional `Examined by` jump chips linking down to later examining turns.
  2. **Examined chip click action:** `Jump + Lightbox icon` — examining an already-created image emits zero duplicate thumbnail; chip offers primary `↑ Jump` (scroll + pulse original creation card) and compact `↗` button (open Lightbox directly).
  3. **Pre-existing repo images:** `Chip + Preview button` — images not created during the session stay chip-only inline with on-demand `Preview ↗` Lightbox button.
  4. **Batch & edge states:** Multi-image creation renders a responsive gallery grid (up to 3 tiles + `+N` overflow into multi-slide Lightbox carousel); in-progress `tool_start` shows a `16:9` shimmer skeleton; missing/deleted files render graceful fallback with copyable path; tall images clamp with `Expand full height`; Raw Tool Steps (`.tool-burst-strip`) and `Behind this response` stay compact with zero duplicate thumbnails.

---

## 1. Goals, Non-Goals & Layer Boundaries

### Goals
- Extract structured, un-truncated image `mediaRefs[]` across Antigravity, Claude Code, VS Code Copilot, and `hook-emit`.
- Enforce **create-once visualization**: render each created image inline exactly once, link later examinations and derivatives cleanly, and keep pre-existing images chip-only.
- Serve local session images securely over authenticated HTTP (`GET /api/session-media`) and bounded MCP App fallback (`app_get_session_media`) with zero arbitrary LFI, symlink containment, SVG XSS defense, and strict `embed=1` IDE + workspace scoping.
- Keep `mediaLedger.ts` pure and unit-testable with zero SSE flicker, zero layout shift, and Fold 7 three-tier + 1080p WCAG AA responsiveness.

### Non-Goals
- Rendering inline thumbnails for non-image files (PDFs, videos, code files) or arbitrary external `https://` URLs (blocked by `STUDIO_CSP_HTML` and `MCP_APP_CSP`).
- Persisting copied image binaries into `.agent-studio/` or `pipeline/board.json` (images are read on demand from verified local roots).
- Retroactively scanning the entire workspace filesystem to discover images unrelated to session telemetry.
- Embedding thumbnails inside `.tool-burst-strip`, `BehindResponseDrawer`, or `ActivityFeed` `all`/`board`/`errors` flat event rows.

### Closed-Layer Alignment
All changes obey `clients -> server-cli-mcp -> telemetry|board -> models -> schema`:

| Layer | Modules Touched / Added | Allowed Dependencies |
| :--- | :--- | :--- |
| `schema` (Layer 0) | `src/schema/telemetry.ts` | `zod`, `node:crypto` (existing `createDeterministicEventId` pattern); zero FS/server imports |
| `telemetry` (Layer 2) | `src/telemetry/media.ts` *(new)*, `src/telemetry/types.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/index.ts`, `src/telemetry/adapters/{antigravity,claude-code,copilot-vscode}.ts` | `schema`, `telemetry/*`, `board` registry (existing in `index.ts`) |
| `server-cli-mcp` | `src/cli/commands/hook-emit.ts`, `src/server/http-server.ts`, `src/mcp/server.ts` | `schema`, `telemetry`, `server/mockups.ts` (`assertContainedRegularEntry`, `isProtectedWorkspaceRoot`) |
| `clients` | `web/src/types.ts`, `web/src/api.ts`, `web/src/utils.ts`, `web/src/state/mediaLedger.ts` *(new)*, `web/src/state/topologyGrouping.ts`, `web/src/components/ActivityFeed.ts`, `web/src/components/MediaLightbox.ts` *(new)*, `web/src/views/LiveStudio.ts`, `web/src/styles/{studio,responsive}.css` | HTTP/SSE & MCP App bridge only; zero imports from `src/` |

---

## 2. Data Schema & Cross-IDE Telemetry Extraction

### 2.1 Layer 0 Contract (`src/schema/telemetry.ts`)

Add pure constants and schemas alongside `NormalizedEventSchema`:

```ts
export const IMAGE_MEDIA_EXTS = [
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".ico",
] as const;

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

export const MediaRefActionSchema = z.enum([
  "created",    // newly produced image asset (generate_image, save_image, screenshot, write_file)
  "edited",     // derivative saved to a new path via edit_image, or overwrite of an existing path
  "examined",   // read/view of an image path (read_file, view_file, copilot_readfile, str_replace_editor view)
  "attached",   // user-attached image in <attachment> envelope
  "referenced", // explicit image source input (e.g., ImagePaths[] passed to generate_image/edit_image)
]);

export const MediaRefSourceSchema = z.enum([
  "tool_args",
  "tool_result",
  "attachment",
  "markdown",
]);

export const MediaRefStatusSchema = z.enum(["pending", "ready", "error"]);

export const MediaRefSchema = z.object({
  /** Opaque deterministic session-scoped ID: `m_<16-hex>` (or `p_<16-hex>` while pending without a path). */
  id: z.string().min(1).max(64),
  /** Original path or filename emitted by tool/envelope (never truncated by arg sanitizers). */
  rawPath: z.string().min(1).max(1024),
  /** Canonical POSIX-normalized path used for intra-session dedup (optional when only ImageName is known). */
  normalizedPath: z.string().max(1024).optional(),
  /** Basename label shown in cards and chips. */
  label: z.string().min(1).max(180),
  action: MediaRefActionSchema,
  source: MediaRefSourceSchema,
  status: MediaRefStatusSchema.default("ready"),
  /** Optional source image path when creating a derivative (`edit_image`, `generate_image` with `ImagePaths`). */
  sourcePaths: z.array(z.string().max(1024)).max(8).optional(),
  mimeType: z.string().max(64).optional(),
  toolName: z.string().max(120).optional(),
  toolCallId: z.string().max(200).optional(),
});
export type MediaRef = z.infer<typeof MediaRefSchema>;

// Optional first-class field added to NormalizedEventSchema:
// mediaRefs: z.array(MediaRefSchema).optional(),
```

**Why first-class `NormalizedEvent.mediaRefs` (not buried inside `payload`)?**
1. **Truncation immunity:** Antigravity's `sanitizeAntigravityToolArgs` (`src/telemetry/adapters/antigravity.ts:51-67`) slices every arg string to **200 chars** and `outputPreview` to **400 chars** (`antigravity.ts:1667`); Claude Code slices `tool_result` `preview` to **300 chars** (`src/telemetry/adapters/claude-code.ts:950-955`). Extracting `mediaRefs` from raw args/results **before** sanitization preserves full Windows paths intact.
2. **Channel-merge fidelity:** `mergePayloads` (`src/telemetry/normalizer.ts:68-85`) performs shallow `{ ...low, ...high }` overwrite. A first-class field lets `mergeTwoEvents` (`normalizer.ts:87-141`) run an explicit union-merge (`mergeMediaRefs(lower.mediaRefs, higher.mediaRefs)`) so a hook event's `mediaRefs` and a passive event's `tool_result` `mediaRefs` never clobber each other.
3. **Full backwards compatibility:** Optional field; existing JSONL logs, push events, snapshots, and clients remain valid unchanged. Existing `payload.args`/`payload.input`/`payload.toolResult` shapes stay untouched.

**`mergeMediaRefs(a, b)` rule (`src/telemetry/media.ts`):**
- Key by `${ref.id}::${ref.action}::${ref.toolCallId ?? ""}`.
- Prefer `status`: `"ready"` > `"error"` > `"pending"`; prefer entries with `normalizedPath` over pending name-only placeholders; union `sourcePaths` (deduped, capped at 8); cap total refs per merged event at 24.

### 2.2 Canonical Key & Deterministic Media ID (`src/telemetry/media.ts`)

`normalizeMediaPath(rawInput: string, workspacePath?: string)` returns `{ canonicalKey: string; normalizedPath: string; isAbsolute: boolean } | null`:
1. Trim wrapping quotes/backticks; reject empty strings, `\u0000`, and URL schemes other than `file:` (e.g., `http:`, `https:`, `data:`, `javascript:`).
2. For `file:` URIs: decode percent-encoding safely (reject malformed `%` or decoded `\u0000`); strip `file://` (and leading `/` before Windows drive `file:///D:/...`).
3. Strip trailing `?query` and `#hash`.
4. Replace `\` with `/`; collapse repeated slashes (preserving leading `//` temporarily so UNC paths `//server/share` can be detected and flagged).
5. Verify extension matches `IMAGE_MEDIA_EXTS` (case-insensitive) — non-image paths return `null` (except `pending` `generate_image` placeholders that only carry `ImageName` without extension).
6. If relative (not `/...`, not `^[a-zA-Z]:/`, not `^//`) and `workspacePath` is present, resolve against `workspacePath` using POSIX-normalized joining; otherwise keep session-relative POSIX path so intra-session dedup still works.
7. Normalize `.` and `..` segments lexically (preserving drive root).
8. `canonicalKey`: lowercase **only** Windows drive paths (`^[a-zA-Z]:/`) and relative keys; preserve path case on POSIX absolute paths.
9. `createDeterministicMediaId(sessionId, canonicalKey)`: `"m_" + sha256(sessionId + "\x1f" + canonicalKey).slice(0, 16)`. Pending calls with no path yet use `"p_" + sha256(sessionId + "\x1f" + toolCallId + "\x1f" + label.toLowerCase()).slice(0, 16)`.

### 2.3 Cross-IDE Tool Classification & Path Extraction Matrix

Add shared pure helpers in `src/telemetry/media.ts`:
- `classifyMediaTool(toolName, args)` -> `"create" | "edit" | "examine" | "none"` (unwraps MCP wrappers via existing `resolveMcpToolAndArgs` so `call_mcp_tool({ ServerName: "ideogram-local", ToolName: "generate_image" })` and `mcp__ideogram-local__generate_image` classify identically!).
- `extractMediaRefsFromToolCall({ sessionId, toolName, toolCallId, args, workspacePath, status })`
- `extractMediaRefsFromToolResult({ sessionId, toolName, toolCallId, resultText, resultObj, sourcePaths, workspacePath, isError })`
- `extractMediaRefsFromEnvelopeText({ sessionId, text, workspacePath })` (for `<attachment>` image paths in user messages)

| Category | Matched Tool Names (lowercased, post-MCP unwrap) | Path Extraction (`tool_args` & `tool_result`) | Resulting `MediaRef.action` |
| :--- | :--- | :--- | :--- |
| **Image Generation** | `generate_image`, `create_image`, `ideogram_generate`, `image_gen` (built-in or MCP `ideogram-local` / other servers) | **Args:** `output_path`, `outputPath`, `save_path`, `savePath`, `target_path`, `TargetFile`, `file_path`, `path`, `filename`, `ImageName` (creates `pending` ref on `tool_start` if no ext/path yet). **Reference inputs:** `ImagePaths[]`, `reference_images[]`, `input_images[]` -> emit as `sourcePaths` + separate `action: "referenced"` (NOT `"created"`!). **Result:** scan full un-truncated JSON fields (`path`, `filePath`, `outputPath`, `output_path`, `savedPath`, `saved_path`, `image_path`, `images[]`, `artifacts[]`, `uri`, `file`) AND regex for quoted/bare image paths & `file://` URIs in result text. | Output -> `"created"`; `ImagePaths` -> `"referenced"` |
| **Image Editing / Derivative** | `edit_image`, `modify_image`, `upscale_image`, `inpaint_image` (built-in or MCP `ideogram-local`) | **Args:** output fields above; source fields (`ImagePaths[]`, `image_path`, `source_path`, `input_path`, `source`) -> recorded in `sourcePaths` and emitted as `"referenced"`. **Result:** scan full un-truncated JSON/text for final saved path. | Output -> `"edited"` (inline card if new path; rev bump if overwrite); sources -> `"referenced"` |
| **File Creation / Write** | `write_file`, `write_to_file`, `write`, `create`, `create_file`, `copilot_createfile`, `edit/createfile`, `save_image`, `str_replace_editor` (`command: "create"`) | **Args:** `TargetFile`, `Path`, `file_path`, `path`, `filePath`, `target_file`, `targetFile`, `uri`, `output_path`. **Only emit if extension ∈ `IMAGE_MEDIA_EXTS`** (e.g., `.svg`, base64-decoded image writes). | `"created"` |
| **File Edit (e.g., `.svg`)** | `edit_file`, `edit`, `replace_file_content`, `multi_replace_file_content`, `apply_patch`, `copilot_edit`, `copilot_applypatch`, `copilot_replacestring`, `copilot_multireplacestring`, `edit/editfiles`, `str_replace_editor` (`command != "view"`) | Same path arg keys (plus `apply_patch` `*** (Update|Add) File:` header). Only emit if ext ∈ `IMAGE_MEDIA_EXTS`. | `"edited"` |
| **Screenshot / Capture** | `take_screenshot`, `screenshot`, `capture_screenshot`, `browser_take_screenshot`, `page_screenshot` | **Args:** `path`, `filePath`, `filename`, `outputPath`, `savePath`. **Result:** scan JSON/text for saved image path. | `"created"` |
| **Examine / Read** | `read_file`, `view_file`, `read`, `view`, `copilot_readfile`, `str_replace_editor` (`command: "view"`) | Same path arg keys (`TargetFile`, `Path`, `file_path`, `path`, `filePath`, `target_file`, `targetFile`, `uri`). Only emit if ext ∈ `IMAGE_MEDIA_EXTS`. | `"examined"` |
| **Envelope Attachments** | User `<attachment>` tags (existing parser convention) | Extract image `path` / `filePath` where ext ∈ `IMAGE_MEDIA_EXTS`. | `"attached"` |

### 2.4 Adapter & Classifier Integration Gaps to Close
1. **`src/telemetry/types.ts`:** Add `"write_to_file"`, `"generate_image"`, `"edit_image"`, `"save_image"`, `"take_screenshot"`, `"capture_screenshot"`, `"browser_take_screenshot"` to `FS_TOOL_SET` (or a sibling `MEDIA_TOOL_SET`), `canonicalDedupToolName` (`"media_gen"` / `"fs_edit"`), `computeToolSignature` (`media:<verb>:<relOrName>`), and `summarizeToolCall` (`"Generated <name>"` / `"Edited image <name>"` / `"Captured <name>"` / `"Wrote <name>"`).
2. **`src/cli/commands/hook-emit.ts`:** Add `"write_to_file"` to `EDIT_OR_WRITE_TOOLS` (`hook-emit.ts:52-70`); attach `mediaRefs` on both `PreToolUse` (`tool_start`, using raw `toolInput`) and `PostToolUse`/`PostToolUseFailure` (`tool_end`, using raw `toolInput` + raw `toolResultRaw`!).
3. **`src/telemetry/adapters/antigravity.ts`:**
   - Compute `mediaRefs` from raw `args` **before** `sanitizeAntigravityToolArgs(tname, args)` (`antigravity.ts:2069`).
   - Extend `openToolCalls` entry shape (`antigravity.ts:1197`) with `mediaSourcePaths?: string[]` and `isMediaTool?: boolean`.
   - On `GENERIC` tool result rows (`antigravity.ts:1628-1671`), run `extractMediaRefsFromToolResult` on the **full un-truncated `content`** before slicing `outputPreview: content.slice(0, 400)`.
   - On `USER_INPUT`, extract `<attachment>` image `mediaRefs`.
4. **`src/telemetry/adapters/claude-code.ts`:**
   - On `tool_use` (`claude-code.ts:1210-1228`), attach `mediaRefs` from raw `input` and store `mediaSourcePaths` on `toolSummaryMap`.
   - On `tool_result` (`claude-code.ts:880-958`), run `extractMediaRefsFromToolResult` on full `resultText` and `row.toolUseResult` before slicing `preview` to 300 chars.
5. **`src/telemetry/adapters/copilot-vscode.ts`:**
   - On `tool.execution_start` (`copilot-vscode.ts:2685-2743`), attach `mediaRefs` from raw `args` and store `mediaSourcePaths` on `toolSummaryMap`.
   - On `tool.execution_complete` (`copilot-vscode.ts:2744-2769`), extract `mediaRefs` from raw `d.result` (string or structured object) and `prev?.mediaSourcePaths`.
6. **`web/src/utils.ts` (`classifyEventReadable`, L432-561):** Add `"write_to_file"` to the edit branch and image generation/capture tools (`generate_image`, `edit_image`, `save_image`, `take_screenshot`, `capture_screenshot`, `browser_take_screenshot`) returning `{ badge: "Image", cssClass: "dispatch", category: "edit", humanTitle: "Generated Image", isLowSignal: false }` (reusing `category: "edit"` keeps existing `ActivityFeed` / `topologyGrouping` category switches exhaustive without churn).

---

## 3. Create-Once Deduplication & Examine-Lineage Algorithm

Implemented as a **pure, deterministic, single-pass reducer** in `web/src/state/mediaLedger.ts` operating on chronological session events (`NormalizedEvent[]`) plus optional `messageAttachmentsByEventId` (parsed lazily from full message bodies via `messageEnvelope.ts`).

### 3.1 Pending -> Ready Correlation
- When a `tool_start` emits a `MediaRef` with `action: "created" | "edited"` and `status: "pending"` (e.g., Antigravity `generate_image` carrying only `ImageName` before completion), index it in `pendingByToolCallId.set(toolCallId, entry)`.
- When the matching `tool_end` arrives with the same `toolCallId`:
  - If `status: "ready"` with a real `mediaId` (`m_...`), promote the pending skeleton into the canonical `MediaAssetEntry` (inheriting `sourcePaths` if missing on `tool_end`).
  - If `status: "error"`, mark the entry `error` so the UI replaces the shimmer skeleton with a compact error fallback (no stuck infinite shimmer!).
- Unresolved `pending` refs remain attached to the active turn's `SmsMessageItem` or `WorkingDraftItem` as a `16:9` shimmer skeleton (`role="status" aria-live="polite"`).

### 3.2 First-Seen Classification & Dedup Rules

Process resolved `MediaRef`s in ascending `(event.epoch, eventIndex, refIndex)` order:

| Event / Condition | Ledger Action | Inline UI in Current Bubble | Back-Link on Origin Card |
| :--- | :--- | :--- | :--- |
| **1. First creation (`created`/`edited`, unseen `mediaId`)** | Register `MediaAssetEntry` (`origin = "created"`, `revision = 1`, `ownerEventId = turnAnchorId`). | **Render inline media card** (16:9 single card, or gallery tile if batch `>= 2`). | Initial `Status:` slot (or `Examined by` once examined). |
| **2. Subsequent `examined` / `attached` / `referenced` for an already-created `mediaId`** | Increment `duplicatesPrevented`. Append `{ eventId: turnAnchorId, agentLabel, toolName, ts, kind: "examined" }` to `origin.examinedBy[]` (dedup repeated reads of same `mediaId` within the same turn). | **Zero thumbnail!** Emit `ExaminedChip` (`Examined <label> · Shown above` + primary `↑ Jump` + icon `↗` Lightbox button). | Append `<Agent> ↓` jump chip into `origin.examinedBy[]` (grouped if `> 3` reads). |
| **3. First seen via `examined` / `attached` / `referenced` (NOT created in session)** | Register `MediaAssetEntry` (`origin = "preexisting"`, `revision = 1`). | **Chip-only inline!** (`Examined <label> · Pre-existing` + `Preview ↗` Lightbox button). Never auto-rendered as inline card. | None (unless later overwritten, which stays chip-first -> see note below). |
| **4. Derivative (`edited`/`created` at a NEW `mediaId` with `sourcePaths` matching existing `mediaId`)** | Register new `MediaAssetEntry` (`origin = "created"`, `revision = 1`, `derivedFromMediaId = source.id`). Append derivative ref to `source.derivatives[]`. | **Render inline media card** for the new file only, with compact `From <shortLabel> ↑` jump chip linking to `source.ownerEventId`. | Source card is NOT duplicated. |
| **5. In-place overwrite (`created`/`edited` at an ALREADY-created `mediaId`)** | **Zero duplicate card!** Increment `origin.revision += 1`, update `origin.versionTag = String(ev.epoch)`, append `{ eventId: turnAnchorId, rev, agentLabel, ts }` to `origin.revisions[]`. Increment `duplicatesPrevented`. | **Zero thumbnail!** Emit chip: `Updated <label> · rev <K>` + `↑ Jump` (to original card) + `↗` Lightbox icon. | Original card updates `rev <K>` badge + appends `Updated in msg #N ↓` chip and cache-busts the image fetch URL (`?v=<versionTag>`). |
| **6. Intra-turn events (`tool_start` + `tool_end` + `assistant_turn_end` + `.tool-burst-strip` + `Behind this response`)** | Anchor all `mediaRefs` produced between an agent's previous message bubble and its next `assistant_turn_end` / `message` / `subagent_done` bubble onto **that single turn bubble** (matching `buildSmsStream`'s existing turn-collapsing window in `topologyGrouping.ts`). If the turn has not emitted a message yet, attach pending skeletons / ready cards to its `WorkingDraftItem`. | Media card / chip appears **once** in the bubble. `.tool-burst-strip` renders text-only badges (`read_file · hero.png · deduped Msg #2 ↑`); `BehindResponseDrawer` shows text-only tool rows. | Zero duplicate lineage entries for the same `(turnAnchorId, mediaId)`. |

**Edge case — pre-existing image overwritten in place:** If a file was first seen as `preexisting` (`read_file` at Turn 1) and later overwritten at the exact same path (`edit_image` at Turn 4), promote `origin` to `"created"` anchored at Turn 4 (since Turn 4 created the new pixels) while retaining Turn 1 in `priorExaminations[]`, so the newly produced version is visualized exactly once.

### 3.3 Batch & Display State Rules
- **1 created image in bubble:** Single full-width `16:9` `.media-card`.
- **2–3 created images in bubble:** Responsive `.media-gallery` grid (`repeat(auto-fit, minmax(150px, 1fr))` inside container queries; 1 col if `@container < 340px`).
- **4+ created images in bubble:** Show first 3 tiles; 3rd tile displays `.gallery-overflow-scrim` (`+<N-3>` / `View all <N>`) opening the multi-slide `MediaLightbox` carousel at index 2 (or 0 for tiles 1–2).
- **Tall images:** After image loads, if `naturalHeight / naturalWidth > 1.35`, mark tile `.is-tall` with clamped max-height (`320px`) and bottom fade + `Expand full height` / `Collapse` toggle button.
- **Missing / forbidden / invalid / oversized:** Replace `<img>` with `.media-fallback` showing icon, basename, concise reason (`File moved or removed from workspace`, `Outside allowed workspace root`, `Exceeds 10 MiB preview limit`, `Unsupported or invalid image`), and `Copy path` button. Never show broken-image browser chrome.

---

## 4. Secure Local Media Serving Endpoint & MCP App Contract

### 4.1 Transport Decision: Bearer-Authenticated Route + Bounded `blob:` Cache
`src/server/http-server.ts:4587-4602` enforces **mandatory `Authorization: Bearer <token>`** on all `/api/*` routes (only `/api/health`, `/api/auth/verify`, and `/api/mockup-p/*` sit outside it), and `web/src/api.ts` already attaches the Bearer token to `fetch()` calls. `STUDIO_CSP_HTML` (`http-server.ts:286-287`) already permits `connect-src 'self'` and `img-src 'self' data: blob:;`.

Therefore, **do NOT introduce a new unauthenticated or query-token HTTP route**:
- Primary endpoint: **`GET /api/session-media`** inside the mandatory Bearer auth gate.
- Client fetches bytes via `fetch()` with `Authorization: Bearer` in `web/src/api.ts` and caches `URL.createObjectURL(blob)` in a bounded LRU map (**max 64 entries / 48 MiB total**; `URL.revokeObjectURL()` on eviction, session switch, or component unmount).
- Advantages over signed `/api/session-media-p/<capToken>` URLs: zero new unauthenticated attack surface, zero capability tokens leaked in browser history/referer/logs, reuses existing `authFailLimiter` / `isSecFetchSiteBlocked` / CORS / `embed=1` scoping verbatim.

### 4.2 REST Contract (`GET /api/session-media`)

**Query parameters:**
- `session` *(required)*: Session ID
- `mediaId` *(required)*: Opaque `m_<16hex>` ID (regex `/^m_[a-f0-9]{16}$/`)
- `ide` *(optional)*: Host/filter IDE (`antigravity | claude-code | copilot-vscode`)
- `project` *(optional)*: Project ID or path
- `workspace` *(optional)*: Workspace root filter
- `v` *(optional)*: Cache-busting revision tag (ignored server-side for lookup)

**Resolution pipeline (`TelemetryAggregator.getSessionMedia` in `src/telemetry/index.ts`, mirroring `getEventBody` L1464-1542):**
1. Validate `wsParam` via `isAuthorizedWorkspaceRoot(wsParam, wsAuthOpts)` (`403` on failure).
2. Validate `session` non-empty and `mediaId` matches `/^m_[a-f0-9]{16}$/` (`400` otherwise).
3. Discover scoped sessions via `this.discoverSessions({ ide, project, workspace, limit: 200 })` (with the identical `ide === "mcp"` cross-IDE fallback ONLY when `workspaceFilter` is set, mirroring `getEventBody` L1502-1516).
4. Return `404 { ok: false, code: "MEDIA_MISSING" }` if no authorized target session matches (never leak whether an out-of-scope session exists).
5. Enforce `isAuthorizedWorkspace` across **all** `targetWorkspaces` of the session (matching `getEventBody` L1522-1541).
6. Look up `mediaId` in the **server-side observed media registry** for that session (populated from parsed passive events + `pushBus.getSessionEvents(sessionId)` + `<attachment>` paths in `bodyStore`, cached by `(sessionId, updatedAt)` so repeated image fetches avoid re-parsing JSONL!). **Clients never supply a filesystem path.** If `mediaId` is not observed in that session -> `404 { ok: false, code: "MEDIA_MISSING" }`.
7. Resolve candidate absolute path against session `workspacePath` (if relative) and verify it is inside **one of the allowed roots** (Section 4.3).
8. Check extension ∈ `IMAGE_MEDIA_EXTS`, verify containment & non-symlink via `assertContainedRegularEntry(rootReal, targetPath, "file", { maxBytes: MAX_SESSION_MEDIA_BYTES })` (`src/server/mockups.ts:118-153`).
9. Compute `ETag: W/"<size>-<Math.trunc(mtimeMs)>"`; if `req.headers["if-none-match"]` matches -> return `304 Not Modified`.
10. Read file bytes (already capped `<= 10 MiB`), validate magic bytes / SVG root (Section 4.4), and respond `200`.

### 4.3 Hard P0 Security & Containment Rules

| Control | Exact Enforcement |
| :--- | :--- |
| **Zero arbitrary LFI** | Only `mediaId`s observed in the requested authorized session's telemetry events may be read; raw paths are rejected from query params. |
| **Allowed roots** | (1) Session `workspacePath` / `workspaces[]` that pass `isAuthorizedWorkspaceRoot(ws, wsAuthOpts)` AND `!isProtectedWorkspaceRoot(ws)`.<br>(2) Exact Antigravity session artifact dir `path.join(brainDir, sessionId)` **ONLY** when `target.ide === "antigravity"` AND `/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)` AND `sessionId !== "." && sessionId !== ".."` (never parent `brainDir`).<br>(3) Optional `options.extraMediaRoots` (empty by default). |
| **Temp & UNC denial** | Generic `os.tmpdir()` is **denied** by default (allowed only if the session workspace itself is an authorized temp workspace with `allowTempWorkspaces !== false`). UNC paths (`\\server\share` / `//server/share`) are denied unless explicitly equal to an authorized workspace root. |
| **Symlink & traversal defense** | Reject `\u0000`, `..` escapes, and symlinks on target file **and** root dir via `assertContainedRegularEntry` (`lstat` + `fs.realpath` containment via `pathMatchesRoot`). |
| **Sensitive subtrees** | Reject any resolved path containing segment `.ssh`, `.aws`, `.gnupg`, `.git`, `.env` (case-insensitive) inside the allowed root. Regular files under `.agent-studio/` or `docs/` are allowed. |
| **No path disclosure** | Error payloads never echo server OS paths or raw `fs` error messages. |
| **`embed=1` scoping** | Reuses `wsAuthOpts` + `ide`/`project`/`workspace` filters identically to `/api/event-body`; cross-workspace reads (even if an agent ran `read_file` on a sibling repo) return `403 { ok: false, code: "MEDIA_FORBIDDEN" }`. |

### 4.4 MIME Allowlist, Magic Bytes, SVG XSS Defense & Status Codes

Add dedicated `SESSION_MEDIA_MIME_TYPES` (note existing `MIME_TYPES` at `http-server.ts:613-628` is missing `.gif` and `.avif` — do not rely on it directly without adding them):
- `.png`: `image/png` — magic `89 50 4E 47 0D 0A 1A 0A`
- `.jpg` / `.jpeg`: `image/jpeg` — magic `FF D8 FF`
- `.gif`: `image/gif` — ASCII `GIF87a` or `GIF89a`
- `.webp`: `image/webp` — `RIFF` at 0 + `WEBP` at 8
- `.ico`: `image/x-icon` — `00 00 01 00`
- `.avif`: `image/avif` — `ftyp` at 4 + (`avif` | `avis` | `mif1`) at 8
- `.svg`: `image/svg+xml` — UTF-8 text (optional BOM/whitespace/XML prolog/comments) whose first element is `<svg` (case-insensitive); reject `<!doctype html` / `<html` polyglots.

**Mandatory response headers on `200` (and `304` caching headers):**
- `Content-Type: <strict mime>`
- `Content-Security-Policy: default-src 'none'; sandbox`
- `X-Content-Type-Options: nosniff`
- `Content-Disposition: inline; filename="<sanitized-ascii-basename>"`
- `Referrer-Policy: no-referrer`
- `Cache-Control: private, no-cache`
- `ETag: W/"<size>-<Math.trunc(mtimeMs)>"`
- Client invariant: render **strictly** inside `<img src="...">` (never `<object>`, `<embed>`, `<iframe src>`, or `innerHTML`).

**Error contract (`MAX_SESSION_MEDIA_BYTES = 10 * 1024 * 1024`):**
- `400` `{ ok: false, code: "MEDIA_BAD_REQUEST" }` — missing/malformed `session` or `mediaId`
- `401` — missing/invalid Bearer token (existing gate)
- `403` `{ ok: false, code: "MEDIA_FORBIDDEN" }` — outside allowed roots, symlink, sensitive subtree, or unauthorized workspace
- `404` `{ ok: false, code: "MEDIA_MISSING" }` — unknown/out-of-scope session, unobserved `mediaId`, or deleted file on disk
- `413` `{ ok: false, code: "MEDIA_TOO_LARGE" }` — file > 10 MiB
- `415` `{ ok: false, code: "MEDIA_INVALID_TYPE" }` — extension or magic-byte mismatch

### 4.5 VS Code Webview & SEP-1865 MCP App (`app.html`) Compatibility
- **VS Code / Antigravity extension (`extension/src/webviewProvider.ts:716-740`):** The webview embeds the Studio HTTP origin in `<iframe src>` (`frame-src ${expectedOrigin}`); inside that iframe, `fetch('/api/session-media?...')` with Bearer token and `blob:` `<img>` URLs work identically to `/api/event-body` under `STUDIO_CSP_HTML`. No `extension/` changes required.
- **SEP-1865 MCP App (`src/mcp/server.ts:214-218`):** `MCP_APP_CSP` sets `connectDomains: []`, `resourceDomains: []`, `frameDomains: []`, so direct HTTP fetches are blocked by host CSP. Add read-only MCP tool **`app_get_session_media`** (mirroring `app_get_event_body` at `src/mcp/server.ts:1243` & `6337`), calling the exact same `aggregator.getSessionMedia(...)` checks and returning:
  - Success (`size <= 2 * 1024 * 1024` bytes): `{ ok: true, sessionId, mediaId, mimeType, byteLength, dataUrl: "data:<mime>;base64,..." }` (valid under `img-src 'self' data: blob:`).
  - Oversize (`> 2 MiB` raw): `{ ok: false, code: "MEDIA_TOO_LARGE_FOR_MCP_APP", byteLength }` so the UI renders the graceful fallback card with copyable path instead of bloating JSON-RPC frames.

---

## 5. Frontend Architecture & Test Seams (`web/src/`)

### 5.1 Pure Derivation Module (`web/src/state/mediaLedger.ts`)
Zero DOM/Node imports (directly testable under `tsc -p tsconfig.test.json`, mirroring `executionSteps.ts` and `coverNav.ts`):

```ts
export interface MediaLineageLink {
  eventId: string;        // bubble DOM anchor (`data-sms-ev-id`)
  agentLabel: string;
  toolName?: string;
  ts: string;
  rev?: number;
}

export interface MediaAssetEntry {
  mediaId: string;
  rawPath: string;
  label: string;
  mimeType?: string;
  origin: "created" | "preexisting";
  status: "pending" | "ready" | "error";
  ownerEventId: string;   // bubble that renders the inline card (if created)
  toolName?: string;
  revision: number;
  versionTag: string;
  derivedFromMediaId?: string;
  derivedFromLabel?: string;
  examinedBy: MediaLineageLink[];
  revisions: MediaLineageLink[];
  derivatives: MediaLineageLink[];
}

export interface BubbleMediaChip {
  kind: "examined" | "preexisting" | "updated";
  mediaId: string;
  label: string;
  rawPath: string;
  targetEventId?: string; // original creation bubble for `↑ Jump`
  rev?: number;
}

export interface BubbleMediaPlan {
  cards: MediaAssetEntry[];      // created inline cards (1 => single; 2-3 => grid; 4+ => 3 + "+N")
  chips: BubbleMediaChip[];      // zero-thumbnail dedup/preexisting/update chips
}

export interface MediaLedger {
  assetsById: Map<string, MediaAssetEntry>;
  byBubbleEventId: Map<string, BubbleMediaPlan>;
  pendingByAgentId: Map<string, MediaAssetEntry[]>; // for WorkingDraftItem skeletons
  createdCount: number;
  examinedCount: number;
  preexistingCount: number;
  duplicatesPrevented: number;
}
```

### 5.2 Component Integration & Styling
- **`web/src/types.ts`:** Mirror `MediaRef`, `MediaRefAction`, `MediaRefSource`, `MediaRefStatus`, and optional `NormalizedEvent.mediaRefs?: MediaRef[]`.
- **`web/src/api.ts`:** Add `fetchSessionMediaBlobUrl({ sessionId, mediaId, versionTag, ide, project, workspace })` with bounded LRU cache (64 entries / 48 MiB, `URL.revokeObjectURL()` on eviction), `revokeSessionMediaCache(sessionId?)`, and MCP App dispatch (`app_get_session_media` returning `data:` URL). Negative-cache terminal errors (`403`/`404`/`413`/`415`) keyed by `(sessionId, mediaId, versionTag)` to prevent retry storms on SSE ticks.
- **`web/src/state/topologyGrouping.ts`:** Accept optional `mediaLedger?: MediaLedger` in `buildSmsStream` / `extractWorkingDrafts`; attach `mediaPlan?: BubbleMediaPlan` on `SmsMessageItem` and `mediaSkeletons?: MediaAssetEntry[]` on `WorkingDraftItem`. Compute `.tool-burst-strip` dedup badges (`read_file · hero.png · deduped Msg #2 ↑`) without thumbnails.
- **`web/src/components/MediaLightbox.ts` *(new)*:** Accessible `<dialog class="media-lightbox-dialog">` with `<img>`-only rendering, multi-slide carousel (`←`/`→` buttons + `ArrowLeft`/`ArrowRight` + `1 / N` counter), `Escape` close returning focus to trigger button, metadata strip (filename, dimensions on load, tool provenance, `Examined by` jump chips, `Copy path`), and swipe-safe touch controls.
- **`web/src/components/ActivityFeed.ts`:**
  - Render `.media-card` / `.media-gallery` (max 3 tiles + `.gallery-overflow-scrim`), `.lineage-bar` (`Examined by:` jump chips), `.dedup-chip-row` (`↑ Jump` + `↗` for examined, `Preview ↗` for pre-existing, `Updated · rev K` for overwrites), `.media-skeleton` (`16:9` shimmer), `.media-fallback` (with `Copy path`), and tall-image `.is-tall` clamp + `Expand full height` toggle.
  - **Jump & Pulse:** `data-jump-target` / `data-jump-msg` scrolls the target `[data-sms-ev-id]` (or `[data-media-id]`) into view and applies a brief `.is-highlighted` pulse class.
  - **SSE flicker prevention:** Keep `blob:` URLs synchronously accessible from the cache map so `renderSmsStream` emits stable HTML strings across unchanged SSE ticks; reserve `aspect-ratio: 16 / 9` before load to eliminate CLS; use `loading="lazy" decoding="async"`; patch individual `[data-media-card-id]` nodes asynchronously when a fetch settles instead of nuking the scroll container.
- **`web/src/views/LiveStudio.ts`:** Instantiate `MediaLightbox`, handle `onOpenLightbox` / `onJumpToBubble`, call `revokeSessionMediaCache(prevSessionId)` on session switch and `destroy()`.
- **`web/src/utils/messageEnvelope.ts` & `web/src/utils/markdown.ts`:** Keep existing `<attachment>` pill parsing intact (suppress duplicate text pill ONLY when rendered as a `BubbleMediaChip` in the same bubble); keep `markdown.ts` stripping `![alt](url)` (preventing unauthenticated external fetches or duplicate previews).
- **`web/src/styles/studio.css` & `web/src/styles/responsive.css`:** Style using existing `tokens.css` variables (both dark & light themes, WCAG AA contrast, `forced-colors` outlines). Align with Fold 7 three-tier layout:
  - Cover (`< 640px`): single-column cards inside `100dvh`, full-viewport bottom-sheet/modal Lightbox with `env(safe-area-inset-*)` padding, `@media (pointer: coarse)` `44px` tap targets on `↑ Jump`, `↗`, `Preview ↗`, and Lightbox controls.
  - Unfolded (`640px – 1020px`): container-query (`@container`) gallery switches cleanly inside the 2-column split without overflowing hinge gap.
  - Desktop (`>= 1021px`): full inline `16:9` card (`max-width: 100%` of bubble), centered Lightbox dialog, visible keyboard hints hidden on coarse/narrow viewports.

---

## 6. Exclusive File Ownership & Implementation Breakdown

Dispatch **4 narrow, disjoint vertical-slice stories** once user approves this spec:

| Story | Role | Deps | Exclusive File Ownership | Summary |
| :--- | :--- | :--- | :--- | :--- |
| **Story A:** Schema, `media.ts`, Normalizer & Cross-IDE Extraction | `backend-engineer` | `S1-198` | `src/schema/telemetry.ts`, `src/telemetry/media.ts` *(new)*, `src/telemetry/types.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/adapters/{antigravity,claude-code,copilot-vscode}.ts`, `src/cli/commands/hook-emit.ts`, `tests/unit/media-extraction.test.ts` *(new)* | Layer 0 `MediaRefSchema`, canonical path/ID normalization, `mergeMediaRefs`, extraction before truncation across all 3 adapters + `hook-emit`, tool classifier updates. |
| **Story B:** Aggregator Registry, Secure `/api/session-media` & `app_get_session_media` | `backend-engineer` | Story A | `src/telemetry/index.ts`, `src/server/http-server.ts`, `src/mcp/server.ts`, `tests/unit/session-media-endpoint.test.ts` *(new)* | Observed media registry, `getSessionMedia`, Bearer-gated `GET /api/session-media` with root/symlink/magic-byte/SVG-CSP/ETag/`embed=1` checks, MCP App `app_get_session_media` (2 MiB cap). |
| **Story C:** Pure `mediaLedger.ts`, API Blob Cache & Lightbox Component | `frontend-engineer` | Story A *(contract-mocked)* | `web/src/types.ts`, `web/src/api.ts`, `web/src/utils.ts`, `web/src/state/mediaLedger.ts` *(new)*, `web/src/components/MediaLightbox.ts` *(new)*, `tests/unit/media-ledger.test.ts` *(new)* | Pure create-once dedup + lineage reducer, LRU `blob:` URL cache + negative cache + MCP App fallback, accessible multi-slide `<dialog>` Lightbox, `classifyEventReadable` image tools. |
| **Story D:** Stream Integration, Cards/Chips/Skeletons & Responsive CSS | `frontend-engineer` | Story B, Story C | `web/src/state/topologyGrouping.ts`, `web/src/components/ActivityFeed.ts`, `web/src/views/LiveStudio.ts`, `web/src/styles/studio.css`, `web/src/styles/responsive.css` | Wire `mediaLedger` + `MediaLightbox` into `ActivityFeed`/`LiveStudio`, approved mockup states (card + lineage, `↑ Jump` + `↗`, `Preview ↗`, batch gallery + `+N`, skeleton, fallback, tall clamp), dark/light + Fold 7 CSS. |

*(Stories B and C can execute in parallel immediately after Story A completes.)*

---

## 7. Test Seams, Prior Art & Verification Checklist

### Primary Test Seams & Prior Art
1. **Extraction & merge seam:** Direct calls to `extractMediaRefsFromToolCall`, `extractMediaRefsFromToolResult`, adapters (`AntigravityAdapter`, `ClaudeCodeAdapter`, `CopilotVSCodeAdapter`), `runHookEmit`, and `buildSessionSnapshot` — follow `tests/unit/event-body.test.ts` and `tests/unit/execution-steps-telemetry.test.ts` (temp dirs + fixture JSONL).
2. **HTTP & MCP security seam:** Real `createStudioServer(...)` instance + `dispatchToolCall("app_get_session_media", ...)` — follow `tests/unit/event-body.test.ts` (loopback HTTP + Bearer auth + `embed=1` + symlinks).
3. **Ledger reducer seam:** Pure `buildMediaLedger(events, attachments)` tested in Node via `tsc -p tsconfig.test.json` — follow `tests/unit/execution-steps.test.ts` and `tests/unit/cover-nav.test.ts`.

### QA Verification Checklist
- [ ] **Extraction:** Long (>220 char) Windows path survives Antigravity arg sanitization in `mediaRefs`; `generate_image` `ImagePaths` emit `"referenced"` (not `"created"`); result-only output paths extracted before Claude 300-char / Antigravity 400-char preview truncation; `ideogram-local` MCP calls unwrapped cleanly; hook + passive merge preserves `mediaRefs`.
- [ ] **Dedup & lineage:** Creating `hero.png` then reading it 3x produces 1 card + 3 grouped `Examined by` chips + `duplicatesPrevented === 3`; pre-existing `legacy-logo.png` stays chip-only with `Preview ↗`; derivative `hero-v2.png` renders new card with `From hero.png ↑`; in-place overwrite keeps 1 card with `rev 2` + updated `versionTag`; `tool_start` pending skeleton promotes on `tool_end` and converts to error fallback on `isError`.
- [ ] **Security (P0):** `401` without Bearer; `400` on malformed `mediaId`; `404` on unobserved `mediaId` or out-of-scope session; `403` on symlink target/parent escape, `..` traversal, UNC path, `os.tmpdir()` default, `.ssh`/`.git`/`.env` segment, cross-workspace read under `embed=1`; `413` on >10 MiB; `415` on PNG renamed `.jpg` or HTML polyglot renamed `.svg`; `200` on valid `.svg` includes `Content-Security-Policy: default-src 'none'; sandbox` + `X-Content-Type-Options: nosniff`; `304` on matching `ETag`.
- [ ] **MCP App:** `app_get_session_media` returns `data:` URI for <=2 MiB valid image and `MEDIA_TOO_LARGE_FOR_MCP_APP` for >2 MiB; enforces identical workspace/root containment.
- [ ] **UI / Responsive / A11y:** 1080p desktop (`1920×1080`), Fold 7 cover (`<640px`), and unfolded (`640–1020px`) show zero horizontal overflow, `44px` coarse touch targets, WCAG AA dark/light contrast, keyboard-navigable Lightbox returning focus on `Escape`, and zero SSE image flicker / broken `<img>` icons.
- [ ] **CP0:** `npm run check && npm test` passes.
- [ ] **CP1:** `npm --prefix web run check && npm --prefix web run build` passes.
- [ ] **Platform validation:** Cross-check Antigravity, Claude Code, and VS Code Copilot adapters + `node dist/cli/index.js sync --check` zero drift.
