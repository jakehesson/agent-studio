# Technical Specification: Shared Worker Context Pool & KV-Aligned Context Packs

- **Board Item:** `S1-106` (blocks `S1-107`, `S1-108`, `S1-109`)
- **Status:** Design Specification (`design` -> `dev`)
- **Companion UX Spec:** [shared-context-pool-ux.md](file:///d:/Work/Personal/AgentVisualizer/docs/specs/shared-context-pool-ux.md)

---

## 1. Goal & Non-Goals

### Goal
Eliminate redundant file scans, duplicate symbol discoveries, and repeated build/test runs across multi-agent fan-outs by introducing a workspace-local, concurrency-safe **Shared Worker Context Pool** (`pipeline/context-pool.json`) and a deterministic **KV-Aligned Context Pack Builder** (`buildContextPack`). The feature spans:
- Pure Zod schemas and bounds/secret validation (`src/schema/context-pool.ts`).
- Atomic file-locked store and mtime+size+SHA-256 freshness engine (`src/context-pool/`).
- MCP tools (`context_pool` + MCP App `app_*_context_pool` bridges in `src/mcp/server.ts`).
- CLI (`agent-studio context-pool ...` in `src/cli/commands/context-pool.ts`).
- HTTP REST endpoints (`GET /api/context-pool`, `POST /api/context-pool/pack`, `POST /api/context-pool/invalidate` in `src/server/http-server.ts`).
- Multi-IDE compiler tool permissions, prefix-shaped rules/prompts, `.gitignore` scaffolding, and `.agent-team/` updates (`src/compiler/`, `src/templates/`, `antigravity-plugin/`, `.agent-team/`).
- Web Studio `UsageDashboard` KPI strip & Live Pool Inspector (`web/`, `S1-109`).

### Non-Goals
- Not a cross-project or global cache; every pool is strictly scoped inside `<projectRoot>/pipeline/context-pool.json`.
- Not a semantic vector/embedding store; retrieval uses deterministic structured filters (`keys`, `kinds`, `tags`, `sprint`, `itemId`, `pathPrefix`).
- Not a credential vault; high-confidence secrets are actively rejected on write (`put`).
- Not a replacement for `pipeline/board.json` or `board { op: "handoff" }`.

---

## 2. Architecture & Module Boundaries

- **`src/schema/context-pool.ts`:** Pure Zod schemas, constants, key normalization, token estimation/savings formulas, and regex secret detection. Zero filesystem, CLI, or HTTP side effects.
- **`src/context-pool/`:** Owns store path containment (`resolveContextPoolPath`), atomic file locking (`withContextPoolLock`), freshness evaluation (`evaluateEntryFreshness`), deterministic pack rendering (`buildContextPack`), and core pool operations (`poolPut`, `poolGet`, `poolList`, `poolPack`, `poolInvalidate`, `poolPrune`, `poolStats`).
- **`src/mcp/server.ts` & `src/server/http-server.ts`:** Thin protocol adapters delegating to `src/context-pool/`, emitting telemetry (`appendProjectTelemetry` / SSE broadcast), and enforcing `embed=1` workspace/project isolation (`pathMatchesRoot`).
- **`src/compiler/` & `src/templates/`:** Emit deterministic Layer 0 + Layer 2 outputs with zero host-local leakage (`sync --check` idempotency) and never import `src/server/`.
- **`web/`:** Consumes REST JSON (`/api/context-pool*`) and MCP App bridge (`app_*_context_pool`) without importing Node modules from `src/`.

---

## 3. Data Schema (`src/schema/context-pool.ts`)

### 3.1 Constants & Normalization
- `CONTEXT_POOL_SCHEMA_VERSION = 1`
- `CONTEXT_POOL_DEFAULT_MAX_ENTRIES = 250` (allowed range `1..1000`)
- `CONTEXT_POOL_MAX_KEY_CHARS = 180`
- `CONTEXT_POOL_MAX_TITLE_CHARS = 200`
- `CONTEXT_POOL_MAX_SUMMARY_CHARS = 8192`
- `CONTEXT_POOL_MAX_SUMMARY_BYTES = 16384` (UTF-8 byte cap)
- `CONTEXT_POOL_MAX_TAGS = 24`
- `CONTEXT_POOL_MAX_FILES_PER_ENTRY = 64`
- `CONTEXT_POOL_DEFAULT_TTL_SECONDS = 86_400` (24 hours; allowed `60..2_592_000`)
- `CONTEXT_POOL_DEFAULT_PACK_MAX_TOKENS = 4096` (allowed `256..65_536`)
- `GEMINI_IMPLICIT_CACHE_MIN_TOKENS = 4096`

**Deterministic Kind Priority Order (KV-Cache Stability):**
```ts
export const CONTEXT_POOL_ENTRY_KINDS = [
  "architecture_note",
  "fact",
  "symbol_map",
  "file_digest",
  "check_result",
] as const;

export const CONTEXT_POOL_KIND_PRIORITY: Record<ContextPoolEntryKind, number> = {
  architecture_note: 0, // Most stable: architectural invariants & contracts
  fact: 1,              // Durable repo conventions, endpoints, commands
  symbol_map: 2,        // Module exports & signatures
  file_digest: 3,       // Scoped file summaries
  check_result: 4,      // Most volatile: recent test/build outputs placed at pack tail
};
```
Placing foundational, slow-changing kinds at the head of packed prompts and volatile `check_result` entries at the tail maximizes longest-common-prefix retention across successive worker turns.

**Key Normalization (`normalizeContextPoolKey(raw: string): string`):**
1. Trim surrounding whitespace and replace `\` with `/`.
2. Strip leading `./` and leading/trailing `/`.
3. Collapse consecutive `/` into single `/`; replace whitespace runs with `-`.
4. Reject control characters (`[\x00-\x1f\x7f]`), `..` path segments, drive letters (`/^[A-Za-z]:/`), empty string, or length `> 180`.
5. Validate against `/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/`.

### 3.2 Zod Schemas & TypeScript Contracts

```ts
export const ContextPoolEntryKindSchema = z.enum(CONTEXT_POOL_ENTRY_KINDS);
export type ContextPoolEntryKind = z.infer<typeof ContextPoolEntryKindSchema>;

export const ContextPoolFreshnessStatusSchema = z.enum([
  "fresh",
  "stale",
  "expired",
]);
export type ContextPoolFreshnessStatus = z.infer<
  typeof ContextPoolFreshnessStatusSchema
>;

export const ContextPoolFileRefSchema = z.object({
  path: SafeRelativePosixPathSchema, // validated via isSafeRelativePosixPath + assertContainedPath
  mtimeMs: z.number().nonnegative(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ContextPoolFileRef = z.infer<typeof ContextPoolFileRefSchema>;

export const ContextPoolAuthorSchema = z
  .object({
    agentId: z.string().min(1).max(128).optional(),
    role: z.string().min(1).max(64).optional(),
    ide: IdeSourceSchema.optional(),
    sessionId: z.string().min(1).max(160).optional(),
  })
  .passthrough();
export type ContextPoolAuthor = z.infer<typeof ContextPoolAuthorSchema>;

export const ContextPoolEntrySchema = z
  .object({
    key: ContextPoolKeySchema,
    kind: ContextPoolEntryKindSchema,
    title: z.string().min(1).max(CONTEXT_POOL_MAX_TITLE_CHARS),
    summary: z
      .string()
      .min(1)
      .max(CONTEXT_POOL_MAX_SUMMARY_CHARS)
      .refine(
        (s) => Buffer.byteLength(s, "utf8") <= CONTEXT_POOL_MAX_SUMMARY_BYTES,
        { message: `summary exceeds ${CONTEXT_POOL_MAX_SUMMARY_BYTES} UTF-8 bytes` },
      ),
    tags: z.array(z.string().min(1).max(64)).max(CONTEXT_POOL_MAX_TAGS).default([]),
    files: z.array(ContextPoolFileRefSchema).max(CONTEXT_POOL_MAX_FILES_PER_ENTRY).default([]),
    sprint: z.string().min(1).max(64).optional(),
    itemId: z.string().min(1).max(64).optional(),
    createdBy: ContextPoolAuthorSchema.default({}),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    expiresAt: z.string().min(1),
    tokenEstimate: z.number().int().nonnegative(),
    sourceTokensEstimate: z.number().int().nonnegative().optional(),
    hitCount: z.number().int().nonnegative().default(0),
    lastHitAt: z.string().min(1).optional(),
  })
  .passthrough();
export type ContextPoolEntry = z.infer<typeof ContextPoolEntrySchema>;

export const ContextPoolStatsSchema = z
  .object({
    puts: z.number().int().nonnegative().default(0),
    hits: z.number().int().nonnegative().default(0),
    misses: z.number().int().nonnegative().default(0),
    staleInvalidations: z.number().int().nonnegative().default(0),
    packBuilds: z.number().int().nonnegative().default(0),
    estimatedTokensSaved: z.number().int().nonnegative().default(0),
    lastUpdatedAt: z.string().min(1),
  })
  .passthrough();
export type ContextPoolStats = z.infer<typeof ContextPoolStatsSchema>;

export const ContextPoolSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    projectId: z.string().min(1),
    maxEntries: z.number().int().min(1).max(1000).default(CONTEXT_POOL_DEFAULT_MAX_ENTRIES),
    entries: z.array(ContextPoolEntrySchema).default([]),
    stats: ContextPoolStatsSchema,
  })
  .passthrough();
export type ContextPool = z.infer<typeof ContextPoolSchema>;

export const ContextPackResultSchema = z.object({
  schemaVersion: z.literal(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  packMarkdown: z.string(),
  entryKeys: z.array(z.string()),
  entryCount: z.number().int().nonnegative(),
  skippedStaleKeys: z.array(z.string()),
  omittedOverBudgetKeys: z.array(z.string()),
  tokenEstimate: z.number().int().nonnegative(),
  maxTokens: z.number().int().positive(),
  meetsGeminiImplicitCacheFloor: z.boolean(),
});
export type ContextPackResult = z.infer<typeof ContextPackResultSchema>;
```

### 3.3 Deterministic Token Estimation & Honest Savings Formula
- **Text token estimator (`estimateTextTokens(text: string): number`):**
  ```ts
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes === 0 ? 0 : Math.max(1, Math.ceil(bytes / 4));
  ```
- **Entry `tokenEstimate` (computed on `put`):**
  `estimateTextTokens(`${title}\n${summary}`)`
- **Source baseline (`sourceTokensEstimate`):**
  - If `put` caller provides `sourceTokensEstimate`, store it verbatim (validated `>= 0` integer).
  - Else if `files.length > 0`, auto-compute from the total byte size of referenced files at `put` time: `Math.max(1, Math.ceil(totalFileBytes / 4))`.
  - Else leave `sourceTokensEstimate` undefined on the entry.
- **Savings per hit (`calculateSavedTokensPerHit(entry)`):**
  ```ts
  const baseline = entry.sourceTokensEstimate ?? entry.tokenEstimate * 3;
  return Math.max(0, baseline - entry.tokenEstimate);
  ```
  - Clamping at `0` prevents negative or inflated savings when a digest is larger than its source.
  - Read-only inspector queries (`list`, `stats`, `GET /api/context-pool`, and UI pack previews with `trackHit: false`) **never** increment `hitCount`, `hits`, or `estimatedTokensSaved`.

### 3.4 Bounds, Eviction & Secret Rejection
- **Eviction on `put` (when inserting a new key and `entries.length >= pool.maxEntries`):**
  1. First purge all entries whose `expiresAt` is expired (`nowMs > Date.parse(entry.expiresAt)`).
  2. If `entries.length >= pool.maxEntries` still holds, evict entries in LRU order until `entries.length < pool.maxEntries`:
     - Primary: ascending `Date.parse(entry.lastHitAt ?? entry.updatedAt)` (oldest used first).
     - Tie-breaker 1: ascending `entry.hitCount`.
     - Tie-breaker 2: UTF-8 lexicographic `entry.key`.
- **Secret-Pattern Detector (`assertNoSecretsInContextPoolInput(fields)`):**
  Inspects `key`, `title`, `summary`, and `tags[]` before storing. Rejects with `ContextPoolSecretError` (and **never** echoes the matched secret text in the error message—reports only rule ID + field name):
  - `github_token`: `/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/`
  - `provider_sk_key`: `/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/`
  - `google_api_key`: `/\bAIza[0-9A-Za-z_-]{35}\b/`
  - `aws_access_key`: `/\b(?:AKIA|ASIA|AROA|AIDA)[0-9A-Z]{16}\b/`
  - `private_key_pem`: `/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/`
  - `bearer_token`: `/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i`
  - `slack_token`: `/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/`
  - `npm_token`: `/\bnpm_[A-Za-z0-9]{20,}\b/`
  - `stripe_live_key`: `/\b[rs]k_live_[0-9A-Za-z]{16,}\b/`
  - `url_basic_auth`: `/https?:\/\/[^:\s/@]+:[^@\s/]+@/i`
  Requiring realistic credential lengths prevents false positives when docs/code reference short prefixes like `"AIza"` or `"sk-"`.

---

## 4. Freshness & Atomic Store (`src/context-pool/`)

### 4.1 Path Resolution & Atomic Locking (`src/context-pool/store.ts`)
- **`resolveContextPoolPath(projectRoot: string): string`**
  Uses `assertContainedPath(projectRoot, "pipeline/context-pool.json", "context-pool.json")` (from `src/compiler/shared.ts`), blocking control chars, `..` traversal, and symlink escapes.
- **Locking (`withContextPoolLock`):**
  Mirrors `src/board/store.ts` exactly:
  - Lock file: `${poolPath}.lock` created via `fs.open(lockPath, O_CREAT | O_EXCL | O_WRONLY)`.
  - Defaults: `{ timeoutMs: 10_000, staleMs: 30_000, retryDelayMs: 15 }` with jittered sleep backoff.
  - Windows delete-pending handling (`process.platform === "win32"` and `EPERM`/`EBUSY`).
  - Stale lock recovery when `Date.now() - stat.mtimeMs > staleMs`.
  - Always unlinks `${poolPath}.lock` in `finally`.
- **Atomic Writes (`writeContextPoolAtomic`):**
  1. Sort `pool.entries` deterministically by `(CONTEXT_POOL_KIND_PRIORITY[a.kind] - CONTEXT_POOL_KIND_PRIORITY[b.kind])` then UTF-8 `a.key < b.key ? -1 : a.key > b.key ? 1 : 0`.
  2. Validate via `ContextPoolSchema.parse(pool)`.
  3. Write `${poolPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`, call `handle.sync()`, close handle, and rename via `renameWithRetry` (6 attempts, `15 * attempt` ms backoff on `EPERM`/`EACCES`/`EBUSY`). Unlink `.tmp` on failure.
- **Read Behavior:**
  - Read-only ops (`list`, `stats`, `GET /api/context-pool`) call `readContextPool(poolPath, projectId)` **without** acquiring the write lock or mutating the file: if `ENOENT`, return an empty `createDefaultContextPool(projectId)`. Malformed JSON or schema errors throw explicitly so corrupt files are surfaced rather than silently clobbered.

### 4.2 File Reference Capture & Freshness Verification (`src/context-pool/freshness.ts`)
- **`captureFileRefs(projectRoot, rawPaths)`:**
  - Validates each path with `assertContainedPath(projectRoot, rawPath, "contextPool.files")`.
  - Verifies `stat.isFile()` (rejects directories/sockets).
  - Converts to workspace-relative POSIX path (`path.relative(realRoot, realTarget).replace(/\\/g, "/")`), computes SHA-256 hex digest, records `{ path, mtimeMs: stat.mtimeMs, size: stat.size, sha256 }`.
  - Deduplicates by `path` and sorts lexicographically.
- **`evaluateEntryFreshness(entry, projectRoot, nowMs = Date.now())`:**
  1. **TTL check:** If `!Number.isFinite(Date.parse(entry.expiresAt)) || nowMs > Date.parse(entry.expiresAt)`, return `{ status: "expired", reason: "TTL expired" }`.
  2. **File dependency check:** For each `ref` in `entry.files`:
     - Verify containment via `assertContainedPath`; on failure return `{ status: "stale", reason: "Path escapes project root", stalePaths: [ref.path] }`.
     - `fs.stat(absPath)`: if missing (`ENOENT`) or `!st.isFile()`, return `{ status: "stale", reason: "Referenced file missing", stalePaths: [ref.path] }`.
     - If `st.size !== ref.size`, return `{ status: "stale", reason: "File size changed", stalePaths: [ref.path] }` (no hashing needed).
     - Fast path: if `Math.abs(st.mtimeMs - ref.mtimeMs) < 0.001`, file ref is fresh.
     - Fallback hash path (`mtimeMs` changed but `size === ref.size`): compute `sha256` of file contents. If `actualSha256 !== ref.sha256`, return `{ status: "stale", reason: "File content changed", stalePaths: [ref.path] }`. If equal (`git checkout` / `touch`), keep as **fresh** (and inside locked writes, refresh `ref.mtimeMs = st.mtimeMs` so subsequent checks use the fast path).
  3. Return `{ status: "fresh" }`.
- **Read-Path Invalidation Policy (`get`, `pack`):**
  - Never return a `stale` or `expired` entry as a fresh hit.
  - On `get`: if stale/expired, remove entry from `pool.entries`, increment `pool.stats.misses += 1` and `pool.stats.staleInvalidations += 1`, persist atomically, and return `{ hit: false, status, reason, stalePaths, entry: null }`.
  - On `pack`: for every matched candidate entry that evaluates `stale` or `expired`, remove it from `pool.entries`, append its key to `skippedStaleKeys`, and increment `pool.stats.staleInvalidations += 1`. If `keys[]` were explicitly requested and any requested key is missing or invalidated, increment `pool.stats.misses` accordingly.

---

## 5. Deterministic KV-Aligned Context Pack Builder (`buildContextPack`)

### 5.1 Signature & Filtering (`src/context-pool/pack.ts`)
```ts
export interface BuildContextPackOptions {
  keys?: string[];
  kinds?: ContextPoolEntryKind[];
  tags?: string[];
  tagMatch?: "any" | "all"; // default "any"
  sprint?: string;
  itemId?: string;
  pathPrefix?: string;
  maxTokens?: number;       // default 4096, clamped/validated 256..65536
}
```
1. Filter `freshEntries` by provided criteria (`keys` normalized via `normalizeContextPoolKey`; `tags` case-insensitive lowercased; `pathPrefix` normalized POSIX prefix matching either any `entry.files[].path` or `entry.key`).
2. Sort deterministically by `(CONTEXT_POOL_KIND_PRIORITY[a.kind] - CONTEXT_POOL_KIND_PRIORITY[b.kind])` then UTF-8 code-unit order (`a.key < b.key ? -1 : a.key > b.key ? 1 : 0` — never `localeCompare`).

### 5.2 Canonical Markdown Format (Byte-Identical Prefix)
Each included entry renders with **zero timestamps, author IDs, hit counts, TTLs, or file mtimes**:
```markdown
### [<kind>] `<key>` — <title>
- **Tags:** `<tag1>`, `<tag2>`
- **Scope:** `sprint=<sprint>` `item=<itemId>`
- **Files:** `<path1>`, `<path2>`

<LF-normalized trimmed summary>
```
(`Tags`, `Scope`, and `Files` lines are omitted cleanly when empty/unset; `tags` and `files` paths are already sorted lexicographically.)

**Canonical Body & Two-Pass Wrapper:**
- When `selectedBlocks.length > 0`:
  - `canonicalBody = ["## Shared Workspace Context Pack", ...selectedBlocks].join("\n\n")`
  - `bodySha256 = sha256Hex(canonicalBody)` (where `sha256Hex` hashes LF-normalized UTF-8).
  - Reserve `WRAPPER_OVERHEAD_TOKENS = 40` while greedily selecting entries in deterministic sort order so the final rendered pack stays strictly `<= maxTokens`. Unselected over-budget keys go to `omittedOverBudgetKeys`.
  - Compute exact `tokenEstimate` in two passes:
    `pass1 = renderPack(bodySha256, selected.length, estimateTextTokens(canonicalBody) + 32, canonicalBody)`
    `tokenEstimate = estimateTextTokens(pass1)`
    `packMarkdown = renderPack(bodySha256, selected.length, tokenEstimate, canonicalBody)`
- When `selectedBlocks.length === 0`:
  - `sha256 = sha256Hex("")` (`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`)
  - `tokenEstimate = 0`
  - `packMarkdown`:
    ```markdown
    <!-- AGENT-STUDIO-CONTEXT-PACK v1 sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 entries:0 tokens:0 -->
    <!-- /AGENT-STUDIO-CONTEXT-PACK -->
    ```
- Non-empty wrapper format:
  ```markdown
  <!-- AGENT-STUDIO-CONTEXT-PACK v1 sha256:<bodySha256> entries:<n> tokens:<tokenEstimate> -->
  ## Shared Workspace Context Pack

  ...
  <!-- /AGENT-STUDIO-CONTEXT-PACK -->
  ```

### 5.3 KV-Cache Alignment & Warm-Then-Fanout Invariant
Because `packMarkdown` and `<bodySha256>` exclude `hitCount`, `lastHitAt`, `createdAt`, `updatedAt`, and `expiresAt`, **two workers calling `pack` against unchanged entries receive a byte-identical prefix string**, even though Worker 1 incremented `hitCount`!
- **Prompt Prefix Ordering:** `[Static Team Rules + Tool Schemas] -> [Role Prompt] -> [Verbatim Context Pack] -> [Item/Worker-Specific Brief]`.
- **Gemini 4 & Implicit Cache Guidance:** Gemini 4's implicit KV-cache floor is **4,096 tokens** (Anthropic/OpenAI floors start at 1,024–2,048 tokens). Combined with static rules/skills, a 2,048–4,096 token Context Pack crosses the threshold cleanly. When fanning out `>= 2` concurrent workers, orchestrators prime the pool via `pack` (or a single lead turn) and allow **1–2 seconds** for the provider's implicit prefix cache to commit before launching parallel sibling calls with the exact same `packMarkdown` prefix.

---

## 6. MCP, CLI, and HTTP Interfaces

### 6.1 MCP Tool: `context_pool` (`src/mcp/server.ts`)
Add `context_pool` to `MCP_TOOLS` and `dispatchToolCall`:
- **Required:** `op: "get" | "put" | "list" | "pack" | "invalidate" | "prune" | "stats"`
- **Common optional:** `project?: string`, `ide?: IdeSource`, `sessionId?: string`, `agentId?: string`, `role?: string`
- **Op arguments:**
  - `get`: `key` (required)
  - `put`: `key` (required), `kind` (required), `title` (required), `summary` (required), `tags?: string[]`, `files?: string[]`, `sprint?: string`, `itemId?: string`, `ttlSeconds?: number`, `sourceTokensEstimate?: number`
  - `list`: `kind?`, `kinds?: ContextPoolEntryKind[]`, `tags?: string[]`, `sprint?`, `itemId?`, `pathPrefix?`, `includeStale?: boolean` (default `false`), `limit?: number` (default `50`, max `250`)
  - `pack`: `keys?: string[]`, `kinds?: ContextPoolEntryKind[]`, `tags?: string[]`, `tagMatch?: "any" | "all"`, `sprint?`, `itemId?`, `pathPrefix?`, `maxTokens?: number` (default `4096`), `trackHit?: boolean` (default `true`)
  - `invalidate`: `mode?: "key" | "path" | "sprint" | "item" | "stale" | "all"` (defaults to `"key"` if `key` given), `key?`, `pathPrefix?`, `sprint?`, `itemId?`
  - `prune`: (no extra required args; deletes all `expired` + `stale` entries)
  - `stats`: (no extra required args; read-only live freshness count + pool stats)
- **Project Resolution:** `resolveProject(resolveProjectArg(args.project, options.defaultProject), options.cwd, { allowDefaultFallback: false, requireBoard: false })`.
- **Responses:**
  - Return both human/agent `content: [{ type: "text", text }]` (for `op: "pack"`, `text` is the exact `packMarkdown` string!) and structured JSON `structuredContent: { ok: true, op, ...data }`.
  - Secret rejections, path containment violations, and missing required params return `{ isError: true, content: [{ type: "text", text }], structuredContent: { ok: false, errorCode, message } }`.
- **Telemetry Emission:**
  - Every call emits a best-effort `NormalizedEvent` (`kind: "tool_end"`, `toolName: "context_pool"`, `summary`, `payload: { tool: "context_pool", op, ...metrics }`) via `appendProjectTelemetry(project.root, event)` and forwards to the live HTTP server/aggregator if active (`AGENT_STUDIO_MCP_NO_HTTP !== "1"`), triggering SSE refresh.
  - Add `"context_pool"` to `BOARD_MCP_TOOLS` in `src/telemetry/breakdown.ts` so it classifies under `board_mcp_workflow`.

### 6.2 MCP App Data Bridges (`src/mcp/server.ts`, `_meta.ui.visibility: ["app"]`)
Match existing `app_get_usage_insights` parity so Web Studio works identically inside Antigravity's SEP-1865 MCP App (`app.html`):
1. `app_get_context_pool`: `{ project?, workspace?, includeStale?, kind?, sprint?, itemId?, q? }` -> read-only live pool snapshot (same shape as `GET /api/context-pool`).
2. `app_pack_context_pool`: `{ project?, workspace?, keys?, kinds?, tags?, sprint?, itemId?, pathPrefix?, maxTokens?, trackHit? }` (`trackHit` defaults `false` for UI preview).
3. `app_invalidate_context_pool`: `{ mode: "key" | "stale" | "all", key?, project?, workspace? }`.

### 6.3 CLI: `agent-studio context-pool` (`src/cli/commands/context-pool.ts` -> `src/cli/index.ts`)
Wire `context-pool` in `src/cli/index.ts` (with `--help` entry):
- `agent-studio context-pool stats [--project <id|dir>] [--json]`
- `agent-studio context-pool list [--kind <k>] [--tags a,b] [--sprint S1] [--item S1-106] [--prefix src/] [--include-stale] [--limit 50] [--project <id|dir>] [--json]`
- `agent-studio context-pool get <key> [--project <id|dir>] [--json]`
- `agent-studio context-pool put --key <k> --kind <kind> --title <t> (--summary <s> | --summary-file <path>) [--files a,b] [--tags x,y] [--sprint S1] [--item S1-106] [--ttl <sec>] [--source-tokens <n>] [--project <id|dir>] [--json]`
- `agent-studio context-pool pack [--keys k1,k2] [--kinds k1,k2] [--tags a,b] [--sprint S1] [--item S1-106] [--prefix src/] [--max-tokens 4096] [--no-track-hit] [--project <id|dir>] [--json]`
- `agent-studio context-pool invalidate (<key> | --mode key|path|sprint|item|stale|all [--key k] [--prefix p] [--sprint s] [--item id]) [--project <id|dir>] [--json]`
- `agent-studio context-pool prune [--project <id|dir>] [--json]`

### 6.4 HTTP API (`src/server/http-server.ts`)
All routes enforce `embed=1` workspace isolation: resolve project via `resolveProject(ref, workspaceParam, { allowDefaultFallback, requireBoard: false })`, return `404` (`WorkspaceNotConfiguredError`) if unconfigured, and when both `project` (non-`"all"`) and `workspace` are provided, verify `pathMatchesRoot(path.resolve(workspaceParam), project.root)` (`403` on mismatch).
1. **`GET /api/context-pool?project=...&workspace=...&includeStale=1&kind=...&sprint=...&itemId=...&q=...`**
   - Read-only (no lock, no hit/stat mutation). Evaluates live freshness per entry.
   - Returns `200`:
     ```ts
     {
       ok: true,
       projectId: string,
       workspaceRoot: string,
       poolPath: "pipeline/context-pool.json",
       stats: ContextPoolStats,
       hitRate: number, // hits / Math.max(1, hits + misses)
       counts: { total: number; fresh: number; stale: number; expired: number },
       entries: Array<ContextPoolEntry & {
         freshness: "fresh" | "stale" | "expired";
         freshnessReason?: string;
         stalePaths?: string[];
         savedTokensPerHit: number;
       }>
     }
     ```
2. **`POST /api/context-pool/pack`** (body cap `64 * 1024` bytes)
   - Validates JSON `{ project?, workspace?, keys?, kinds?, tags?, tagMatch?, sprint?, itemId?, pathPrefix?, maxTokens?, trackHit? }` (`trackHit` defaults `false` over HTTP UI preview).
   - Returns `200`: `{ ok: true, projectId, workspaceRoot, ...ContextPackResult, stats }`.
3. **`POST /api/context-pool/invalidate`** (body cap `16 * 1024` bytes)
   - Validates JSON `{ mode: "key" | "stale" | "all", key?, project?, workspace? }` (requires `key` if `mode === "key"`).
   - Executes inside `withContextPoolLock`, notifies live SSE clients (e.g. `context_pool` telemetry/SSE event), and returns `200`:
     `{ ok: true, projectId, workspaceRoot, mode, removedKeys, removedCount, remainingCount, stats }`.

### 6.5 `PreToolUse` Guardrail (`src/cli/commands/hook-emit.ts`)
Extend `targetsBoardFile` / `evaluatePreToolUseGuardrail` so when `blockDirectBoardEdits` is enabled, direct file edits (`edit_file`, `write_file`, `Edit`, `Write`, etc.) or shell file-write commands targeting `pipeline/context-pool.json` are denied with:
`"Direct edits to pipeline/context-pool.json are blocked by Agent Studio. Use the context_pool MCP tool or agent-studio context-pool CLI instead."`
This prevents bypassed atomic locks and un-scanned secret writes.

---

## 7. Multi-IDE Compiler, Templates & `.agent-team/` Contract (`S1-108`)

### 7.1 Tool Permissions (`src/schema/team.ts`, `src/compiler/capabilities.ts`)
- Add `"mcp_context_pool"` to `CapabilitySchema` (additive, backwards-compatible).
- Update capability mappings so existing `.agent-team/team.yaml` files automatically receive `context_pool` access upon `agent-studio sync`:
  - **`mapCapabilitiesToClaudeCode`:**
    - `case "mcp_board":` emits `["mcp__agent-studio__board", "mcp__agent-studio__projects", "mcp__agent-studio__context_pool"]`.
    - `case "mcp_context_pool":` emits `["mcp__agent-studio__context_pool"]`.
  - **`mapCapabilitiesToCopilotVsCode`:**
    - `mcp_board` already emits `"agent-studio/*"`; `case "mcp_context_pool":` emits `"agent-studio/context_pool"`.
  - **`mapCapabilitiesToAntigravity`:**
    - `case "mcp_context_pool":` sets `inheritMcp = true`.

### 7.2 Compiler Prefix-Shaping & Determinism
- **`src/compiler/shared.ts` (`renderSharedTeamRules`):**
  - Preserve **Layer 0 + Layer 2 only** CI determinism (`modelIndex = DEFAULT_MODEL_INDEX` unless `--use-global-index`). Never inject timestamps, host paths, or `pipeline/context-pool.json` runtime state into compiled Markdown.
  - Add a **Shared Worker Context Pool** rule under Guardrails / Token & Context Discipline:
    1. Check `context_pool { op: "pack" }` (or `op: "get"`) before scanning 3+ files or re-running builds/tests.
    2. Publish reusable digests, symbol maps, architecture notes, and check results via `context_pool { op: "put", ... }` with `files[]` for automatic freshness hashing (never store secrets).
    3. Never hand-edit `pipeline/context-pool.json` directly.
- **`src/compiler/claude-code.ts`, `src/compiler/copilot-vscode.ts`, `src/compiler/antigravity.ts`:**
  - Verify deterministic sorting of emitted `tools` arrays and frontmatter keys (`serializeFrontmatter`), keeping the shared rules prefix (`CLAUDE.md`, `.github/copilot-instructions.md`, `.agents/plugins/<id>-team/rules/AGENTS.md`) static across all worker invocations so LLM implicit prefix caches maximize reuse.
- **`antigravity-plugin/scripts/build-plugin.mjs`:**
  - No explicit MCP tool allowlist exists in `mcp_config.json` (it launches bundled `agent-studio-mcp.mjs`, which automatically serves `context_pool` and `app_*_context_pool`).
  - Update `TOKEN_EFFICIENCY_RULES` constant (`dist/rules/AGENTS.md`) to include the Shared Worker Context Pool rule matching `renderSharedTeamRules`.

### 7.3 `.gitignore`, Templates & Canonical `.agent-team/`
- **Root `.gitignore`:** Add `pipeline/context-pool.json` directly below `pipeline/board.json` (`*.lock` is already ignored).
- **Idempotent Scaffolding (`src/templates/manifest.ts` & `src/cli/commands/init.ts`):**
  - Add `ensureWorkspaceGitignore(projectRoot, entries)` called during `runInit`: appends missing lines (`pipeline/board.json`, `pipeline/context-pool.json`, `.agent-studio/`, `.agent-team/.install-manifest.json`) under `# Agent Studio runtime state` without clobbering existing user `.gitignore` rules, creating `.gitignore` only if absent (tracked in `.install-manifest.json` if newly created; never stripped on `uninstall`).
- **`src/templates/skills.ts` (`token-efficiency`):**
  - Add Section **8. Shared Worker Context Pool & KV-Aligned Packs (`context_pool`)**: `pack` first (`maxTokens: 4096`), `put` verified digests/check results with `files[]` and zero secrets, `1–2s` warm-then-fanout rule for parallel waves.
- **`src/templates/prompts.ts`:**
  - `renderOrchestratorPrompt`: instruct `orchestrator` to run `context_pool { op: "pack", sprint, itemId, maxTokens: 4096 }` once before dispatching parallel specialists, place the verbatim `packMarkdown` at the top of worker briefs ahead of item-unique ACs/files (strict prefix-first shaping), wait 1–2s after a warm/lead priming call before parallel fan-out when crossing the 4,096-token implicit cache floor, and require specialists to `put` verified discoveries/checks on completion.
  - `renderArchitectPrompt`, `renderBackendEngineerPrompt`, `renderFrontendEngineerPrompt`, `renderCodeReviewerPrompt`, `renderQaValidatorPrompt`: add concise read-first (`pack`/`get`) and publish-on-verify (`put`) bullets.
- **Canonical `.agent-team/`:** Update `.agent-team/skills/token-efficiency/SKILL.md` and `.agent-team/agents/*.md`, then run `node dist/cli/index.js sync` and verify `node dist/cli/index.js sync --check` exits `0`.

---

## 8. Exclusive Implementation Scopes (Zero-Overlap Dispatch Plan)

| Board Item | Assignee | Exclusive File Ownership | Dependencies |
| :--- | :--- | :--- | :--- |
| **`S1-107`** | `backend-engineer` | `src/schema/context-pool.ts`, `src/schema/index.ts`, `src/index.ts`, `src/context-pool/*`, `src/cli/commands/context-pool.ts`, `src/cli/index.ts`, `src/mcp/server.ts`, `src/server/http-server.ts`, `src/telemetry/breakdown.ts`, `src/cli/commands/hook-emit.ts`, `tests/unit/context-pool*.test.ts` | `S1-106` |
| **`S1-108`** | `backend-engineer` | `src/schema/team.ts`, `src/compiler/capabilities.ts`, `src/compiler/shared.ts`, `src/compiler/claude-code.ts`, `src/compiler/copilot-vscode.ts`, `src/compiler/antigravity.ts`, `src/templates/manifest.ts`, `src/templates/skills.ts`, `src/templates/prompts.ts`, `src/cli/commands/init.ts`, `antigravity-plugin/scripts/build-plugin.mjs`, `.gitignore`, `.agent-team/**`, compiled `.agents/`, `.claude/`, `.github/`, `CLAUDE.md`, `tests/unit/compiler-context-pool.test.ts` | `S1-106`, `S1-107` |
| **`S1-109`** | `frontend-engineer` | `web/src/types.ts`, `web/src/api.ts`, `web/src/components/UsageDashboard.ts`, `web/src/*` UI wiring/styles per `docs/specs/shared-context-pool-ux.md`, `tests/unit/web-context-pool.test.ts` | `S1-106`, `S1-107` |

*(Note: `S1-107` must land before `S1-108` runs `agent-studio sync` / `build:plugin`, and before `S1-109` integration tests run against live MCP/HTTP routes; `S1-108` and `S1-109` have completely disjoint files and can execute in parallel once `S1-107` completes.)*

---

## 9. Verification & QA Acceptance Criteria

### Automated Unit & Integration Tests (`tests/unit/`)
1. **Schema & Security (`S1-107`):**
   - Rejects keys `> 180` chars, `..` traversal, control characters, summaries `> 8192` chars or `> 16384` UTF-8 bytes, and symlinks escaping `projectRoot` in `files[]`.
   - Rejects high-confidence secrets (`ghp_...`, `sk-...`, `AIza...`, `AKIA...`, PEM private keys, `Bearer ...`) without leaking the secret literal in error messages.
   - Evicts `expired` entries first, then deterministic LRU when exceeding `maxEntries`.
   - Token savings formula clamps at `>= 0` and remains `0` increment on read-only `list`/`stats`/`GET`.
2. **Freshness & Atomic Concurrency (`S1-107`):**
   - `stat.size` mismatch -> immediate `stale` invalidation; `mtimeMs` change with matching `sha256` (`touch` / `git checkout`) -> remains `fresh`; `mtimeMs` + differing `sha256` -> `stale` invalidation; missing file -> `stale`.
   - Concurrent parallel `withContextPoolLock` `put`s (e.g., 10 concurrent workers) preserve all non-colliding entries with zero corrupt JSON; stale `.lock` (`> 30_000ms`) recovers cleanly.
3. **Deterministic KV-Aligned Pack (`S1-107`):**
   - Two sequential `pack` calls against unchanged pool entries produce **100% byte-identical `packMarkdown` and `sha256`**, even after `hitCount` and `lastHitAt` mutate on the first call.
   - Canonical order strictly obeys `architecture_note -> fact -> symbol_map -> file_digest -> check_result`, then UTF-8 key order; respects `maxTokens` and populates `skippedStaleKeys` / `omittedOverBudgetKeys`.
4. **MCP, CLI, HTTP & Guardrail (`S1-107`):**
   - `context_pool` MCP tool covers all 7 ops (`get`, `put`, `list`, `pack`, `invalidate`, `prune`, `stats`) and emits telemetry classified under `board_mcp_workflow`.
   - `app_get_context_pool`, `app_pack_context_pool`, `app_invalidate_context_pool` return parity shapes.
   - `agent-studio context-pool` CLI commands work with `--project` and `--json`.
   - `GET /api/context-pool`, `POST /api/context-pool/pack`, `POST /api/context-pool/invalidate` enforce `embed=1` `pathMatchesRoot` scoping (`403` on workspace mismatch), body byte caps, and zero hit inflation on `GET`.
   - `hook-emit` `PreToolUse` denies direct `write_file`/`edit_file`/shell redirection against `pipeline/context-pool.json`.
5. **Compiler, Templates & `.gitignore` (`S1-108`):**
   - Compiled Claude Code subagents include `mcp__agent-studio__context_pool` whenever `mcp_board` is present; `sync` and `sync --check` remain idempotent with Layer 0 + Layer 2 determinism.
   - `agent-studio init` appends `pipeline/context-pool.json` and `pipeline/board.json` to `.gitignore` idempotently without overwriting existing user `.gitignore` rules.
6. **Web Studio & MCP App UI (`S1-109`):**
   - `UsageDashboard` renders Context Pool KPIs and Live Pool Inspector across `< 640px`, `640px–1020px`, and `>= 1021px` viewports, honors `embed=1` scoping, and routes cleanly through both `/api/context-pool*` and `app_*_context_pool`.

### Required Checkpoints
- **CP0:** `npm run check && npm --prefix extension run check && npm test` -> Exit `0`.
- **CP1:** `npm --prefix web run check && npm --prefix web run build` -> Exit `0`.
- **Sync & Plugin Parity (`S1-108`):** `node dist/cli/index.js sync --check` -> Exit `0`; `npm run build:plugin` -> Exit `0`.
