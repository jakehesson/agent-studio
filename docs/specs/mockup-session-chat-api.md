# Addressable Mockup Session Chat — Technical Specification (S1-111)

## 1. Goal & Non-Goals
- **Goal:** Upgrade Agent Studio's Mockups subsystem into an addressable, persistent, live-reloading collaborative review thread across Web Studio, IDE Extension (`embed=1`), `PromptBridge` / `ask_human` MCP, and SSE (`GET /api/stream`):
  1. Bind `ask_human` prompts and URL deep-links (`?tab=mockups&mockup=<id>&session=<sid>`) directly to a mockup by canonical ID, relative path, or folder slug.
  2. Persist per-mockup conversations in sibling `CHAT.jsonl` while keeping `FEEDBACK.md` synchronized bidirectionally for legacy readers/writers.
  3. Support `@agent` / session targeting and a smart hybrid delivery cascade (`answered_prompt` vs `queued` + immediate unread-feedback delivery when `ask_human` attaches with `mockupId`).
  4. Broadcast scoped SSE `event: mockup` notifications for live iframe/chat refresh without leaking file watchers, and fix `GET /api/mockups` to honor `workspace` for strict `embed=1` isolation.
  5. Align `.agent-team/agents/ux-designer.md`, `src/compiler/shared.ts`, `src/templates/prompts.ts`, and `src/templates/skills.ts` deterministically.
- **Non-Goals:**
  - Enabling the Mockups tab inside SEP-1865 MCP App (`app.html`, where `hideMockups: true` remains enforced).
  - Unbounded filesystem access outside discovered `MockupEntry.abs_dir` directories.
  - Replacing `PromptBridge` as the live `ask_human` RPC wait mechanism (`CHAT.jsonl` provides durable history and async queuing alongside `PromptBridge`).

---

## 2. Canonical Addressability & Slug Resolution

### 2.1 `resolveMockupTarget(target, entries, scope?)` (`src/server/mockups.ts`)
All endpoints and MCP tools resolve user/agent-supplied mockup identifiers through a single deterministic helper `resolveMockupTarget(target: string, entries: MockupEntry[], scope?: { projectId?: string; workspacePath?: string }): MockupEntry | null`:
1. **Scope Pre-Filter:**
   - If `scope?.workspacePath` is set, filter `entries` using `pathMatchesRoot(entry.abs_dir, scope.workspacePath)` (strict workspace containment—never fall back outside an explicit workspace filter).
   - Otherwise, if `scope?.projectId` is set (and not `"all"`), prefer entries matching `projectId` (case-insensitive) when disambiguating non-canonical targets.
2. **Slug Derivation (`deriveMockupSlug(relPath)`):**
   - Split `relPath` by `/`. If `basename.toLowerCase() === "mockup.html"` and `parts.length >= 2`, `slug = parts[parts.length - 2]!` (e.g. `mockups-session-chat/mockup.html` -> `"mockups-session-chat"`).
   - Otherwise `slug = basename.replace(/\.html$/i, "")`.
3. **Matching Precedence:**
   - **Exact ID:** `entry.id === target`, then case-insensitive `entry.id.toLowerCase() === target.toLowerCase()`.
   - **Relative Path:** normalize `target` (`\` -> `/`, strip leading `./` and `docs/mockups/`), match `entry.rel_path.toLowerCase() === norm` or `entry.id.toLowerCase().endsWith("/" + norm)`.
   - **Slug Match:** match `deriveMockupSlug(entry.rel_path).toLowerCase() === target.toLowerCase()`. If multiple projects share the same slug and no `scope` disambiguates, select the entry with the highest `mtime` (breaking ties lexicographically by `entry.id`).

### 2.2 URL Deep-Link Contract (`web/src/app.ts`, `extension/src/scoping.ts`)
- **Accepted Query Parameters (`AgentStudioApp.restoreFromUrl`):**
  - View: `sp.get("tab") ?? sp.get("view")` -> `"mockups"` (and all existing views; `tab` takes precedence if both appear).
  - Mockup target: `sp.get("mockup") ?? sp.get("mockupId")` -> stored as `selectedMockupId` (accepts canonical `id`, `rel_path`, or `slug`).
  - Session target: `sp.get("session")` -> stored as `selectedSessionId`.
  - Preserves existing `?embed=1&ide=...&workspace=...&project=...`.
- **Canonical URL Sync (`syncUrlState` & `buildScopedViewUrl`):**
  - Keep `view=<activeView>` in `syncUrlState()` and `buildScopedViewUrl()` for backward compatibility with existing extension tests (`tests/unit/extension.test.ts`), and add optional `mockupId?: string` to `BuildScopedViewUrlInput` (`if (input.view === "mockups" && input.mockupId) params.set("mockup", input.mockupId)`).
  - When `activeView === "mockups"` and `selectedMockupId` is non-empty, `syncUrlState()` includes `mockup=<selectedMockupId>` (and `session=<selectedSessionId>` when selected).
  - Deep-links formatted as `?tab=mockups&mockup=<id>&session=<sid>` resolve directly to the Mockups tab with that mockup and session selected.

### 2.3 `GET /api/mockups` Workspace Scoping Fix (`embed=1`)
Fix `src/server/http-server.ts:2789-2797` and `src/server/mockups.ts`:
- Add `workspace?: string` to `scanMockupEntries` and `discoverMockups`; forward `url.searchParams.get("workspace") ?? undefined` in `GET /api/mockups`.
- When `workspace` is non-empty:
  1. Resolve `wsRoot = path.resolve(workspace)` and verify `isSafeScanRoot(wsRoot)`.
  2. Only scan:
     - Registered projects where `pathMatchesRoot(proj.root, wsRoot) || pathMatchesRoot(wsRoot, proj.root)` (and their declared `team.yaml` `mockupsDirs` only when contained within `wsRoot` / `proj.root`).
     - `wsRoot` directly plus `<wsRoot>/.agent-team/team.yaml` `mockupsDirs` (contained within `wsRoot`).
     - `extraMockupDirs` only when `pathMatchesRoot(dir, wsRoot)`.
  3. Never return mockups or `projects[]` entries from unrelated workspaces.

---

## 3. Contracts & Schemas

### 3.1 `MockupChatMessage` (`src/schema/mockup-chat.ts`)
Stored as one JSON object per LF-terminated line in `<entry.abs_dir>/CHAT.jsonl`:

```ts
export const MockupElementContextSchema = z.object({
  selector: z.string().trim().min(1).max(256).optional(),
  tag: z.string().trim().min(1).max(32).optional(),
  textPreview: z.string().trim().min(1).max(240).optional(),
  rect: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().nonnegative(),
      height: z.number().finite().nonnegative(),
    })
    .optional(),
});

export const MockupChatMessageSchema = z.object({
  id: z.string().min(1).max(128),
  ts: z.string().min(1),
  epochMs: z.number().int().nonnegative(),
  mockupId: z.string().min(1).max(260),
  slug: z.string().min(1).max(160),
  role: z.enum(["human", "agent", "system"]),
  authorId: z.string().min(1).max(120),
  authorLabel: z.string().min(1).max(120),
  targetAgentId: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  ide: IdeSourceSchema.optional(),
  text: z.string().trim().min(1).max(32_768),
  viewport: z.string().max(64).optional(),
  elementContext: MockupElementContextSchema.optional(),
  promptId: z.string().min(1).max(128).optional(),
  kind: z.enum(["chat", "prompt", "answer", "feedback_note", "system"]),
  delivery: z.enum(["answered_prompt", "queued", "logged"]).optional(),
  unreadByAgent: z.boolean().default(false),
  readAt: z.string().optional(),
  readByAgentId: z.string().max(120).optional(),
  questions: z.array(PendingQuestionItemSchema).optional(),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
});
export type MockupChatMessage = z.infer<typeof MockupChatMessageSchema>;
```

### 3.2 `HydratedMockup` & `MockupEntry` Additions (`src/server/mockups.ts`, `web/src/types.ts`)
Extend `MockupEntry` with `slug: string`. Extend `HydratedMockup` with:
- `slug: string`
- `url: string` (`/api/mockup?id=${encodeURIComponent(id)}`)
- `has_chat: boolean`
- `chat_mtime: number` (epoch seconds, `0` when absent)
- `chat_count: number`
- `unread_count: number`
- `last_agent_id?: string`
- `last_session_id?: string`
- `active_prompt?: PendingHumanPrompt | null` (included on `selected`)
- `chat_messages?: MockupChatMessage[]` (included on `selected`, capped to newest `200`)

Keep `HydratedMockup.mtime` strictly derived from renderable assets (`mockup.html`, sibling `.css`, sibling `.js`/`.mjs`/`.svg`), separate from `chat_mtime` and `feedback_mtime`, so chat/feedback activity never forces unnecessary iframe reloads.

### 3.3 `PendingHumanPrompt`, `PromptBridgeCreateSchema`, & `PromptBridgeRecord` (`src/schema/telemetry.ts`, `src/telemetry/prompt-bridge.ts`)
Add optional fields:
- `PromptBridgeCreateSchema`:
  - `mockupId: z.string().trim().min(1).max(260).optional()`
  - `autoConsumeQueued: z.boolean().optional()` (controls whether `ask_human` auto-delivers pre-existing unread human chat messages; see Section 5.2)
- `PendingHumanPromptSchema` & `PromptBridgeRecord`:
  - `mockupId?: string` (canonical `entry.id` when resolved, else normalized input)
  - `mockupSlug?: string` (derived slug for cross-project/UI matching)
  - `unreadFeedback?: MockupChatMessage[]` (attached when unread human chat notes exist alongside a pending structured/approval prompt)

---

## 4. Storage, Locking & `FEEDBACK.md` Bidirectional Sync (`src/server/mockup-chat.ts`)

1. **Per-Mockup Lock & Atomic Writes:**
   - Guard all mutations to `CHAT.jsonl` and `FEEDBACK.md` inside `entry.abs_dir` using `withFileLock` (`O_CREAT | O_EXCL`, `30s` stale recovery, Windows `EPERM`/`EBUSY` retry) on `path.join(entry.abs_dir, ".mockup-chat.lock")`.
   - Reuse `renameWithRetry` + temp file (`*.tmp`) for rewrites (mark-read updates, compaction over `MAX_CHAT_MESSAGES = 500` / `2 MB`).
   - Appends write single-line UTF-8 JSON + `\n` (`fs.appendFile`) while holding `.mockup-chat.lock`.
2. **Bidirectional `FEEDBACK.md` Synchronization:**
   - **Human chat -> `FEEDBACK.md`:** Every `POST /api/mockups/chat` message with `role === "human"` appends both to `CHAT.jsonl` AND to `FEEDBACK.md` (`\n## ${ts} (${viewport}${targetSuffix})\n\n${text}\n`).
   - **Agent messages -> `CHAT.jsonl` only:** Agent prompts (`kind: "prompt"`) and agent chat messages (`role: "agent"`) write to `CHAT.jsonl` only, keeping `FEEDBACK.md` clean for human critique notes.
   - **Legacy `POST /api/feedback` -> `CHAT.jsonl` + Smart Delivery:** `POST /api/feedback` acquires `.mockup-chat.lock`, appends to `FEEDBACK.md`, appends a synchronized `MockupChatMessage` (`kind: "feedback_note"`, `role: "human"`, `viewport: view`) to `CHAT.jsonl`, and executes the same smart delivery cascade (Section 5.1). Returns `{ ok: true, id, feedback, delivery, message }` (strict superset of legacy `{ ok: true, id, feedback }`).
   - **Legacy `FEEDBACK.md` Backfill:** When reading `CHAT.jsonl`, if `FEEDBACK.md` contains `## <ts> (<view>)` blocks (or raw fallback text) whose deterministic ID `mc_fb_${sha256(ts + "|" + view + "|" + body).slice(0, 12)}` is not present in `CHAT.jsonl` (and no matching `CHAT.jsonl` human message shares that timestamp+text), synthesize non-destructively into the returned list (or persist during the next write under lock) without duplicating notes originally created via `/api/mockups/chat`.
3. **Lock Ordering & Re-Entrancy Safety:**
   - **Hard Invariant:** Never invoke `PromptBridge` state mutations from inside `.mockup-chat.lock` if `PromptBridge`'s `"change"` listener also acquires `.mockup-chat.lock`.
   - Resolution: `POST /api/mockups/chat` resolves any matching `PromptBridge` prompt (`answerPrompt(...)` with an internal flag/context `{ mirrorToMockupChat: false }`) **before** acquiring `.mockup-chat.lock` to persist the authoritative `kind: "answer"` entry (with `viewport`, `elementContext`, `targetAgentId`, and `FEEDBACK.md` sync). Conversely, when a prompt is answered from outside `/api/mockups/chat` (e.g., Live Studio `ActivityFeed` `QuestionCard` or `app_answer_prompt`), `PromptBridge` emits `"change"` and the server's serialized mockup-chat mirror appends the `kind: "answer"` record + `FEEDBACK.md` entry under `.mockup-chat.lock`.

---

## 5. REST API & Smart Hybrid Delivery Cascade (`src/server/http-server.ts`)

All `/api/mockups/chat*` routes enforce `checkPromptOrigin(req, boundHost)` (`403 Forbidden origin`), `64 KB` JSON body limit (`413`), and `workspace` / `project` scoping.

### 5.1 Endpoints

#### `GET /api/mockups/chat`
- **Query:** `id` (required; canonical ID, rel_path, or slug), `project?`, `workspace?`, `limit?` (default `200`, max `500`), `unreadOnly?` (`1|true`), `markRead?` (`1|true`), `agentId?` (used when `markRead=1`).
- **Response `200`:**
  ```json
  {
    "ok": true,
    "mockup": { "id": "...", "slug": "...", "name": "...", "project": "...", "rel_path": "...", "mtime": 0, "chat_mtime": 0, "unread_count": 0 },
    "messages": [ ... ],
    "unreadCount": 0,
    "activePrompt": { ... } | null,
    "availableTargets": [
      { "agentId": "ux-designer", "agentLabel": "UX Designer", "sessionId": "...", "ide": "antigravity", "status": "WAITING", "source": "pending_prompt" }
    ]
  }
  ```
- `availableTargets` aggregates deduplicated candidates in priority order: (1) active `PromptBridge` prompt bound to the mockup, (2) recent agents/sessions in `CHAT.jsonl`, (3) active workspace `PushBus` / discovered sessions, and (4) `.agent-team/team.yaml` roster agents for that project/workspace.

#### `POST /api/mockups/chat`
- **Request Body (`MockupChatPostSchema`):**
  ```ts
  {
    id: string;                 // canonical id, rel_path, or slug
    text: string;               // trimmed 1..32_768 chars
    project?: string;
    workspace?: string;
    role?: "human" | "agent";   // default "human"
    authorId?: string;          // default "human" (or "agent" when role="agent")
    authorLabel?: string;       // default "You" (or prettifyAgentLabel(authorId))
    targetAgentId?: string;     // explicit agent ID or extracted from @mention
    sessionId?: string;         // explicit target session
    viewport?: string;          // "cover" | "open" | "desktop" | "default"
    elementContext?: MockupElementContext;
    answerPromptId?: string;    // explicit pending prompt ID to resolve
    answers?: Record<string, string | string[]>; // optional structured answers
    markRead?: boolean;         // for role="agent", marks prior unread human notes read (default true)
  }
  ```
- **`@agent` & Session Resolution:**
  - When `role === "human"` and `targetAgentId` is omitted, scan `text` for `(?:^|\s)@([A-Za-z0-9][A-Za-z0-9._-]{0,63})` tokens that match an entry in `availableTargets` (team roster / active session agents), ignoring email-like substrings (`foo@bar.com`) and unknown tokens. Set `targetAgentId` to the first matched agent ID.
  - When `sessionId` is omitted, resolve in priority order: (1) matching pending `PromptBridge` prompt's `sessionId`, (2) latest `agent` message's `sessionId` in `CHAT.jsonl` (matching `targetAgentId` if specified), (3) newest active session in that workspace/project.
- **Smart Hybrid Delivery Cascade (`role === "human"`):**
  1. Look up pending `PromptBridge` prompts matching `entry.id` or `entry.slug` (within `workspace`/`project` scope).
  2. **Explicit `answerPromptId`:** If supplied, verify the prompt exists (`404` if missing), matches this mockup/workspace (`409` if bound to another mockup), and is `pending` (`409` if already resolved); call `promptBridge.answerPrompt(answerPromptId, { answerText, answers, responder: authorLabel })`. Delivery = `"answered_prompt"`, `unreadByAgent = false`.
  3. **Implicit Auto-Resolution (no `answerPromptId`):** Find newest pending prompt for this mockup (if `targetAgentId` is set, only consider prompts where `rec.agentId === targetAgentId`). Auto-resolve via `promptBridge.answerPrompt(...)` **only if** `rec.kind !== "approval"` and `rec.questions.length === 1` and (`rec.questions[0].type === "text"` or `rec.questions[0].allowCustomInput !== false`). Do **not** auto-resolve multi-question (`questions.length > 1`) or `approval` prompts without explicit `answerPromptId`—instead fall through to step 4 so structured selections are never bypassed accidentally.
  4. **Queue for Next Agent Attach (`unreadByAgent: true`):** Persist `MockupChatMessage` with `kind: "chat"`, `delivery: "queued"`, `unreadByAgent: true`, append to `FEEDBACK.md`, and emit SSE `event: mockup` (`reasons: ["chat", "feedback"]`).
- **Agent Message (`role === "agent"`):**
  - Persists `kind: "chat"`, `unreadByAgent: false`; if `markRead !== false`, marks all prior `unreadByAgent: true` human messages in `CHAT.jsonl` with `unreadByAgent: false`, `readAt`, and `readByAgentId`. Emits SSE `event: mockup` (`reasons: ["chat"]`).
- **Response `201`:** `{ ok: true, delivery, message, resolvedPrompt?, unreadCount, feedback? }`.

#### `POST /api/mockups/chat/read`
- **Request Body:** `{ id: string, project?: string, workspace?: string, agentId?: string, upToId?: string, upToEpochMs?: number }`.
- Marks matching `unreadByAgent: true` human messages read under `.mockup-chat.lock`.
- Emits SSE `event: mockup` (`reasons: ["chat"]`) if `markedCount > 0`.
- **Response `200`:** `{ ok: true, markedCount, unreadCount }`.

### 5.2 MCP `ask_human` & `open_studio` Updates (`src/mcp/server.ts`, `src/telemetry/prompt-bridge.ts`)

1. **`ask_human` Schema Additions:**
   - `mockupId?: string`: Mockup ID, relative path, or slug (`"my-slug"` matching `docs/mockups/my-slug/mockup.html`). Binds the prompt to that mockup's chat thread, mirrors the prompt/answer to `CHAT.jsonl`, and surfaces queued unread feedback.
   - `autoConsumeQueued?: boolean`: Optional override for pre-existing unread feedback handling (defaults to `true` when `kind !== "approval"` and single free-text question `questions.length === 1 && (questions[0].type === undefined || questions[0].type === "text")`; `false` otherwise).
2. **`ask_human` + Queued Feedback Loop Speed-Up (Exact Behavior):**
   When `ask_human` creates a new prompt (not re-attach via `promptId`) WITH `mockupId`:
   - Resolve `entry` via `resolveMockupTarget(mockupId, entries, { projectId, workspacePath })` (also checking `GET /api/mockups/chat?id=...&unreadOnly=1` when HTTP server is active so `ask_human` works across separate MCP/HTTP processes!).
   - Read `unread = messages.filter(m => m.role === "human" && m.unreadByAgent)`.
   - **Branch A (`unread.length > 0` AND `autoConsumeQueued` effective `true`):**
     - Do **not** create a dangling 600s pending prompt.
     - Mark those unread messages read (`POST /api/mockups/chat/read` or local `markMockupChatRead`) with `agentId`.
     - Return immediately as resolved `ask_human` output (`ok: true`, `structuredContent: { ok: true, status: "answered", delivery: "queued_feedback", mockupId: entry.id, slug: entry.slug, answerText: formattedQueuedSummary, queuedMessages: unread }`) so the agent immediately receives every note the human sent while the agent was editing `mockup.html`!
   - **Branch B (`unread.length === 0` OR structured `approval` / multi-choice prompt where `autoConsumeQueued` is `false`):**
     - Proceed to create the `PromptBridge` prompt with `mockupId: entry?.id ?? mockupId`, `mockupSlug: entry?.slug ?? deriveMockupSlug(mockupId)`, and attach `unreadFeedback: unread` (if non-empty) so the agent and UI both see prior notes without falsely auto-approving a structured prompt.
     - Persist a `role: "agent"`, `kind: "prompt"` entry into `<entry.abs_dir>/CHAT.jsonl` containing `promptId`, `title`, `summary`, `questions`, `sessionId`, and `ide` (survives `PromptBridge`'s 120s `TERMINAL_RETENTION_MS`).
     - When that prompt later resolves (`answered`), mark any attached `unreadFeedback` read and mirror the human's answer into `CHAT.jsonl` + `FEEDBACK.md` (deduped by `promptId`).
3. **`open_studio` Schema & Directive Additions:**
   - `view`: expand enum to `["studio", "usage", "team", "board", "mockups", "doctor"]`.
   - `mockupId?: string`: optional mockup ID or slug to focus when `view === "mockups"`.
   - `executeOpenStudioTool` includes `mockupId: mockupId ?? null` and (when `view === "mockups"`) `deepLinkPath` (e.g. `/?tab=mockups&mockup=...&session=...`) in `structuredContent`.

---

## 6. SSE Live-Reload (`event: mockup`) & Leak-Free Watcher Lifecycle

### 6.1 `MockupSseEvent` Payload
Emitted on `GET /api/stream` as `event: mockup\ndata: <JSON>\n\n`:

```ts
export interface MockupSseEvent {
  type: "mockup_update";
  ts: string;
  mockupId?: string;
  slug?: string;
  projectId?: string;
  reasons: Array<"asset" | "chat" | "feedback" | "prompt" | "list">;
  assetMtimeMs?: number;
  chatMtimeMs?: number;
  feedbackMtimeMs?: number;
  unreadCount?: number;
}
```

### 6.2 Change Detection & Zero-Leak Lifecycle (`src/server/http-server.ts`)
- **Zero-client fast path:** When `sseClients.size === 0`, run **zero** `fs.watch` handles and **zero** background mockup directory scans.
- **When `sseClients.size > 0`:**
  1. **Immediate server-triggered emit:** `POST /api/mockups/chat`, `POST /api/mockups/chat/read`, `POST /api/feedback`, and `promptBridge.on("change")` (when `prompt.mockupId` is set) call `notifyMockupChanged(mockupId, reasons)` (debounced `150ms` per mockupId).
  2. **Disk asset change detection (external edits to `mockup.html`, `.css`, `.js`, `FEEDBACK.md`):**
     - Reuse the existing `heartbeatTimer` (`1500ms`) with an `inFlight` guard to compare per-mockup stat fingerprints (`assetMtimeMs` = max mtime of `.html`/`.css`/`.js`/`.mjs`/`.svg`, `chatMtimeMs`, `feedbackMtimeMs`, plus discovered ID set for `"list"` add/delete).
     - Optionally attach shallow `fs.watch` on active `mockupsDirs` (`max <= 32` dirs, non-recursive, stored in `Set<fs.FSWatcher>`), **strictly torn down** whenever `sseClients.size` drops to `0` AND inside `server.close()`. The `1500ms` stat comparison guarantees cross-platform reliability (Windows/Linux/WSL) even if `fs.watch` coalesces or misses events, and ensures client disconnect can never leak watchers.
- **Per-Client Workspace & Project Scoping:**
  - Filter `event: mockup` per `SseClient`: send only if `(!client.workspace || pathMatchesRoot(entry.abs_dir, client.workspace))` and `(!client.project || client.project === "all" || entry.project.toLowerCase() === client.project.toLowerCase())`.
- **Frontend Behavior (`web/src/api.ts`, `web/src/app.ts`, `web/src/views/Mockups.ts`):**
  - `StudioStreamClient` subscribes to `es.addEventListener("mockup", ...)` and dispatches to `MockupsView`.
  - If `reasons.includes("asset")` on the active mockup -> update `<iframe class="mockup-frame">` `src` (`?id=...&t=<assetMtimeMs>`) without resetting chat composer input.
  - If `reasons` contains `"chat"`, `"feedback"`, or `"prompt"` only -> refresh `GET /api/mockups/chat?id=...` in place **without** reloading the iframe.

---

## 7. Security, Concurrency & Edge Cases
- **Origin & DNS Rebinding Guard:** `checkPromptOrigin(req, boundHost)` applied to `GET /api/mockups/chat`, `POST /api/mockups/chat`, and `POST /api/mockups/chat/read`.
- **Path Traversal & Symlink Guard:** Reject `..`, null bytes, and uncontained paths; verify `fs.realpath(entry.abs_dir)` stays inside its scan root and `fs.lstat` on `CHAT.jsonl` / `FEEDBACK.md` rejects symlinks (`403`).
- **XSS Prevention:** Render all `MockupChatMessage` fields (`text`, `authorLabel`, `targetAgentId`, `viewport`, `elementContext`) through `escHtml(...)` in `MockupsView`; never interpolate raw chat HTML.
- **Prompt Expiry / Retention:** `PromptBridge` continues expiring prompts after `timeoutMs` (`TERMINAL_RETENTION_MS = 120_000`); `CHAT.jsonl` permanently preserves the prompt summary, options, and final answer/status.
- **Large Threads:** Cap `CHAT.jsonl` reads to newest `200` messages by default (`limit <= 500`) and atomically compact files exceeding `500` lines or `2 MB` under `.mockup-chat.lock`.
- **Offline HTTP Server Fallback in MCP:** When `AGENT_STUDIO_MCP_NO_HTTP=1` or Studio HTTP server is offline, `ask_human` still executes local `PromptBridge` + local `resolveMockupTarget` / `CHAT.jsonl` operations cleanly using `options.cwd` / `workspace`.

---

## 8. Team, Compiler & Template Alignment
Update all four canonical sources identically so `npm run build && node dist/cli/index.js sync --check` remains 100% deterministic (Layer 0 + Layer 2):
1. `.agent-team/agents/ux-designer.md`: instruct `ux-designer` to pass `mockupId: "<slug>"` when calling `ask_human` (`timeoutSeconds: 600`) after writing `docs/mockups/<slug>/mockup.html`, and note that queued chat messages are delivered automatically without polling loops.
2. `src/compiler/shared.ts` (`renderSharedTeamRules` Mockups Gallery guardrail): document `mockupId: "<slug>"` on `ask_human` after publishing `<mockupsDir>/<slug>/mockup.html`.
3. `src/templates/prompts.ts` (`renderUxDesignerPrompt` checklist item #4): pass `mockupId: "<slug>"` on `ask_human(timeoutSeconds: 600)` and read `FEEDBACK.md` / chat once on resolution.
4. `src/templates/skills.ts` (`ux-review` skill Mockup Delivery loop): include `mockupId: "<slug>"` in `ask_human` instructions alongside the `150s` `promptId` checkpoint re-attach rule.
5. Run `npm run build && node dist/cli/index.js sync` so compiled `.agents/`, `.claude/`, and `.github/` artifacts match `sync --check`.

---

## 9. Exclusive Parallel File Ownership
- **`backend-engineer` (`src/`, `.agent-team/`, `.agents/`, `.claude/`, `.github/`, `extension/`, `tests/`):**
  - New: `src/schema/mockup-chat.ts`, `src/server/mockup-chat.ts`, `tests/unit/mockup-chat.test.ts`
  - Modified: `src/schema/telemetry.ts`, `src/telemetry/prompt-bridge.ts`, `src/server/mockups.ts`, `src/server/http-server.ts`, `src/mcp/server.ts`, `src/compiler/shared.ts`, `src/templates/prompts.ts`, `src/templates/skills.ts`, `.agent-team/agents/ux-designer.md` (+ compiled sync targets), `extension/src/scoping.ts`
- **`frontend-engineer` (`web/` — separate UI story, zero overlap with `src/`):**
  - Modified: `web/src/types.ts`, `web/src/api.ts`, `web/src/app.ts`, `web/src/views/Mockups.ts` (+ styles under `web/src/styles/`)

---

## 10. Verification Checklist & Test Cases
1. **Unit & HTTP Integration (`tests/unit/mockup-chat.test.ts`, `tests/unit/server.test.ts`):**
   - `resolveMockupTarget` matches canonical `id`, `rel_path`, and `slug` (with project/workspace disambiguation and strict `workspace` containment).
   - `GET /api/mockups?workspace=<dir>` excludes mockups and projects outside `<dir>` (`embed=1` scoping fix).
   - `CHAT.jsonl` + `FEEDBACK.md` bidirectional sync: `POST /api/mockups/chat` writes both; legacy `POST /api/feedback` writes both; legacy `FEEDBACK.md` backfills idempotently; concurrent `Promise.all` writes lose zero messages.
   - Security guards: `checkPromptOrigin` (`403` on untrusted `Origin`/`Host`), path traversal (`../`), symlink rejection (`403`), and `64 KB` body cap (`413`).
   - `@agent` & session targeting: `@ux-designer` extracted (`user@example.com` ignored); `availableTargets` returns active prompt, chat history, session, and roster agents.
   - Smart delivery cascade: active single-question `ask_human` with `mockupId` auto-resolves (`delivery: "answered_prompt"`, wakes `ask_human`); multi-question / `approval` without `answerPromptId` queues (`delivery: "queued"`, `unreadByAgent: true`); explicit `answerPromptId` + `answers` resolves multi-question prompts.
   - Loop speed-up: pre-queued unread human note causes single free-text `ask_human({ mockupId })` to immediately return `queuedMessages` and mark read; `approval` prompt stays pending with `unreadFeedback` attached; `POST /api/mockups/chat/read` clears unread count.
   - SSE `event: mockup`: HTML/CSS modification emits `reasons: ["asset"]` (workspace-scoped); chat post emits `reasons: ["chat"]` without `"asset"`; disconnecting SSE + `server.close()` leaks zero watchers/timers.
   - `open_studio` accepts `view: "mockups"` and `mockupId`.
2. **Checkpoints:**
   - `CP0`: `npm run check && npm --prefix extension run check && npm test`
   - `CP1`: `npm --prefix web run check && npm --prefix web run build`
   - Sync verification: `node dist/cli/index.js sync --check`
