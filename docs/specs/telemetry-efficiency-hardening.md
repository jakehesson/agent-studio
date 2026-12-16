# Technical Specification: Telemetry Efficiency Accuracy, Quiet Verification & 2-Strike Hook Guardrails (`S1-167`)

- **Status:** Approved Design Spec
- **Tracker Item:** `S1-167` (Implementation Wave 2A: **A1**, **A2**, **`BUG-62`**; Wave 2B: **B1**)
- **Target Release:** `0.33.0 -> 0.34.0` (SemVer minor lockstep across `package.json`, `extension/package.json`, `web/package.json`)

---

## 1. Goal, Root-Cause Evidence & Non-Goals

### 1.1 Verified Baseline Issues (7d Telemetry Window: 26 Sessions, 7,001 Tool Calls)
1. **Lossy Churn Signatures (`src/telemetry/breakdown.ts:463-471`, `src/telemetry/insights.ts:124-132`, `src/telemetry/types.ts:1094-1351`):**
   - `normalizeChurnSignature()` hashes only `${ev.agentId}::${tool}::${summary.slice(0,120)}`, and `summarizeToolCall()` strips paths to basenames, omits read ranges (`StartLine`/`EndLine`/`ByteOffset`) and edit hunks, collapses distinct `node --test` / `git diff` / `tsc` invocations, and emits generic strings for `context_pool` (`"MCP: Context Pool"`), `ask_human` (`"MCP: Ask Human"`), and `telemetry` query ops (`"Emitted live telemetry event"`).
   - Result: `read_file` reported **1,150 false repeat bursts**, and routine `ask_human({ promptId })` 150s re-attaches or post-mutation `board status` checks triggered `repeated_tool_churn`.
2. **Duplicate Error Counting (`src/telemetry/breakdown.ts:713-716`):**
   - `detectEfficiencyInsights()` sums `(tool_start || tool_end) && isErrorEvent` without `toolCallId` deduplication (unlike `insights.ts:452-460`), double-counting paired hook/passive failures.
3. **`heavy_shell_output` Cache-Token Inflation (`src/telemetry/breakdown.ts:573-601`):**
   - Triggers on `shell.sharePercent >= 35 || shell.totalTokens >= 50_000` (warn at `ratio >= 55 || shell.totalTokens >= 100_000`), where `totalTokens` includes Hamilton-allocated `cacheReadTokens`, while `Est. Savings` uses `shell.freshTokens * 0.4`. Triggered in 18/26 sessions.
4. **Duplicate Affected-Agent Pills (`web/src/components/UsageDashboard.ts:886-903`):**
   - Renders one `<button class="usage-insight-agent-pill">` per `affectedAgentId` without grouping or disambiguation; multiple subagent instances sharing a `formatActorName()` label (e.g. `backend-engineer`, `backend-engineer-2`, `backend-engineer-3`) appear as identical repeated pills.
5. **Noisy `CP0` & Duplicate Typecheck (`package.json:57,60`, `.agent-team/team.yaml:35`, `AGENTS.md:16`):**
   - `CP0` runs `npm run check && npm --prefix extension run check && npm test`, even though `npm run check` already invokes `npm --prefix extension run check`. `npm test` runs `node --test` with verbose `spec` output (~900+ lines).
6. **100% `execute` (13/13) and `Edit` (13/13) Error Root Cause (Verified in `.agent-studio/telemetry.jsonl` & `tests/unit/handoff-dispatcher.test.ts:251-325`):**
   - `tests/unit/handoff-dispatcher.test.ts` calls `runHookEmit(["--ide", ..., "--event", ..., "--workspace", dir, "--no-http"], ...)` with `fetchImpl` throwing `"offline"`.
   - `src/cli/commands/hook-emit.ts:962-963` reads `flags.cwd` (ignoring `flags.workspace`) and ignores `flags["no-http"]`.
   - Consequently, `workspaceRoot` resolved to `process.cwd()` (the live `agent-studio` repo), appending `sess-hd-1` (`Edit` denied), `sess-hd-2` (`execute` denied), and `sess-hd-3` (`PreCompact`) into `.agent-studio/telemetry.jsonl` on all 13 `npm test` runs.
7. **`BUG-62` Disjoint MCP Hardening (`src/mcp/server.ts:778-868, 2560-2760, 4408-4505`):**
   - `ask_human` lacks `questionsJson` coercion when Antigravity `call_mcp_tool` coerces objects in `questions[]` to booleans; `open_studio({ createStub: true })` explicitly skips stub creation when `effectiveIde === "antigravity"` (line 2560) and does not verify file existence on disk before returning a Studio URL.

### 1.2 Non-Goals & Hard P0 Invariants
- **No breaking schema or API removals:** All new fields (`NormalizedEvent.toolSignature`) are optional; existing test fixtures without `toolSignature` continue to pass via summary fallback.
- **Modular-monolith boundaries:** `src/schema/` stays pure Layer 0 (Zod + Node crypto only); `web/` (`clients` layer) never imports Node `src/`.
- **CI determinism (`Layer 0 + Layer 2` only):** `compileTeam()`, `sync`, and `doctor` never depend on Layer 1 global models or runtime telemetry state.
- **Security & containment:** `toolSignature` is strictly PII-free and secret-redacted; `hook-emit` per-session state uses symlink-safe atomic writes (`lstatSync` + temp + rename) strictly inside `<workspaceRoot>/.agent-studio/hook-state/`.
- **`embed=1` & MCP App read-only:** All Usage pills remain scoped to active snapshot/API scope; MCP App mutating tools keep `_appToken` guards untouched.

---

## 2. Track A — Story A1: Telemetry Schema, Adapters & Efficiency Detectors

### 2.1 `NormalizedEvent.toolSignature` Schema (`src/schema/telemetry.ts`, `web/src/types.ts`)
- **`src/schema/telemetry.ts` (`NormalizedEventSchema`, lines 42–59):**
  ```ts
  toolSignature: z.string().min(1).max(160).optional(),
  ```
- **`web/src/types.ts` (`NormalizedEvent`, lines 42–63):**
  Add `toolSignature?: string;` (client-local type parity; no Node `src/` imports).
- **Invariants:** Max length `160` chars, lowercase ASCII canonical prefix, zero raw file bodies, zero raw search regexes, zero user prompt bodies, zero unredacted URLs/tokens, and workspace-relative paths when `workspaceRoot` is known (home prefixes stripped to `~/...` or trailing 3 segments).

### 2.2 Canonical Tool Signature & Summary Rules (`src/telemetry/types.ts`)
Move `canonicalDedupToolName(toolName?: string): string` from `src/telemetry/normalizer.ts:152` into `src/telemetry/types.ts` (and re-export from `normalizer.ts` for backwards compatibility). Extend `canonicalDedupToolName` to map `"execute"` -> `"shell"` alongside `"execute/runinterminal"`.

Export `computeToolSignature(tname: string, args: Record<string, unknown>, opts?: { workspaceRoot?: string }): string | undefined`:
1. **Path helper `formatRelPathForSig(rawPath, workspaceRoot)`:**
   - Unquote, normalize slashes (`/`), strip `file://` URI scheme.
   - If `workspaceRoot` is provided and `rawPath` is inside it, emit workspace-relative POSIX path (e.g. `src/mcp/server.ts`). Otherwise strip drive/home prefix (`os.homedir()` or `[a-zA-Z]:/Users/<name>/` -> `~/` or last 3 segments), clamped to `<= 80` chars.
2. **Short digest helper `shortSha(text: string, len = 8): string`:** `createHash("sha256").update(text).digest("hex").slice(0, len)`.
3. **Per-tool canonical rules (always capped `<= 160` chars):**
   - **Reads (`fs_read`, `view_file_outline`, `view_code_item`, `str_replace_editor` with `command=view`):**
     - `read:<relPath>@<range>` where `<range>` is:
       - `${start}-${end}` when `StartLine`/`start_line`/`offset` or `EndLine`/`end_line`/`limit` exist (plus `+b${byteOffset}` if `ByteOffset` present),
       - `outline` for `view_file_outline`,
       - `item:${itemSlug}` for `view_code_item`,
       - `full` when no slice bounds are passed.
   - **Edits / Writes (`fs_edit`, `str_replace_editor` non-view):**
     - Collect target path(s) (`TargetFile`, `Path`, `file_path`, `path`, `uri`, or first file header in `apply_patch`).
     - Digest edit coordinates/content (`StartLine`, `EndLine`, `StartByte`, `EndByte`, `TargetContent`, `ReplacementContent`, `old_string`, `new_string`, `patch`, `content`, `CodeContent`, `Instruction`) via `shortSha(...)` — **never** include raw content in the signature.
     - Format: `edit:<relPath>#<sha8>` (or `write:<relPath>#<sha8>` for `write_file`/`write`/`create`/`copilot_createfile`).
   - **Shell (`shell`):**
     - Extract raw command (`CommandLine`, `command`, `cmd`, `script`). Run `redactSecrets(cmd)` first, strip query strings (`?key=...`), collapse whitespace, strip workspace root prefix, lowercase.
     - Format: `shell:${safeCmd.slice(0, 96)}#${shortSha(safeCmd, 8)}` (preserving distinction between `git diff --stat`, `git diff -- foo.ts`, and distinct `node --test <file>` runs).
   - **Searches / Listings (`fs_search`, `fs_glob`, `list_dir`, `copilot_listdirectory`, `copilot_searchcodebase`, `copilot_geterrors`):**
     - Extract scope path (`SearchPath`, `DirectoryPath`, `path`, `dirPath`, `includePattern`) via `formatRelPathForSig`, plus `shortSha(query ?? pattern ?? regex ?? "")`.
     - Format: `search:<relPathOrRoot>#<sha8>` or `list:<relPathOrRoot>`.
   - **MCP Tools (`resolveMcpToolAndArgs` match):**
     - `ask_human`:
       - If `promptId` is non-empty string: `mcp:ask_human:reattach:${promptId.slice(0, 80)}`
       - Otherwise: `mcp:ask_human:ask:${shortSha(JSON.stringify({ title: mcpArgs.title ?? "", q: Array.isArray(mcpArgs.questions) ? mcpArgs.questions.length : 1, first: (mcpArgs.questions as Array<Record<string,unknown>> | undefined)?.[0]?.header ?? "" }), 8)}`
     - `context_pool`:
       - `mcp:context_pool:${op || "call"}:${targetKeyOrPrefix}` (e.g. `key`, `keys.join(",")`, `mode`, `pathPrefix`, `sprint`, or `all`).
     - `telemetry`:
       - `mcp:telemetry:${op || "emit"}:${op === "emit" || op === "handoff" ? (unquoteArg(mcpArgs.kind) || "message") : (unquoteArg(mcpArgs.window) || "7d")}`
     - `board` / `testrun` / `open_studio` / `projects`:
       - `mcp:${mcpTool}:${op || "call"}:${id || mockupId || state || sprint || "all"}`
     - Other MCP tools: `mcp:${mcpTool}:${op || shortSha(sortedNonPiiKeys, 8)}`
   - **Other tools (fallback):**
     - `${lowTool}:${shortSha(sortedKeys + ":" + argShape, 8)}`.

#### Upgraded `summarizeToolCall(tname, args)` (`src/telemetry/types.ts:1055-1208`)
1. Expand `resolveMcpToolAndArgs()` direct-tool check (line 1065) to include `"context_pool"`, `"ask_human"`, and `"open_studio"`.
2. Add plain-English summaries inside the `if (mcp)` branch:
   - `mcp.mcpTool === "context_pool"`:
     - `pack` -> `Packed context pool${sprint ? ` (${sprint})` : ""}`
     - `get` -> `Read context pool: ${key || "entry"}`
     - `put` -> `Published context note: ${key || title || "entry"}`
     - `list` -> `Listed context pool entries`
     - `invalidate` -> `Invalidated context pool (${mode || "stale"})`
     - `prune` -> `Pruned stale context pool entries`
     - `stats` -> `Checked context pool stats`
   - `mcp.mcpTool === "ask_human"`:
     - If `promptId` present -> `Re-attached ask_human (${cleanHumanSummary(promptId, 32)})`
     - Else -> `title || firstQuestion` -> `Ask user: ${cleanHumanSummary(..., 90)}` (fallback `"Asked user in Studio"`)
   - `mcp.mcpTool === "open_studio"`:
     - `mockupId` -> `Opened Studio (${view || "mockups"}: ${mockupId})` else `Opened Studio (${view || "topology"})`
   - `mcp.mcpTool === "telemetry"` (fixing line 1202):
     - `insights` -> `Queried usage insights (${window || "7d"})`
     - `breakdown` -> `Queried token breakdown (${window || "session"})`
     - `retrospective` -> `Loaded session retrospective`
     - `handoff` -> `sum ? "Handoff: " + sum : "Recorded agent handoff telemetry"`
     - `emit` / default -> `sum || "Emitted live telemetry event"`

### 2.3 Adapter, Normalizer & PushBus Propagation
- **`src/telemetry/adapters/antigravity.ts`:** Compute `toolSignature: computeToolSignature(tname, args, { workspaceRoot })` before `sanitizeAntigravityToolArgs()` on `tool_start` / `board_mutation` (lines 1885-2059), store `toolSignature` on `openToolCalls` entries, and emit on paired `tool_end` (line 1636).
- **`src/telemetry/adapters/claude-code.ts`:** Compute `toolSignature: computeToolSignature(tname, input, { workspaceRoot })` on `tool_start` / `board_mutation` (lines 1076-1190), store in `toolSummaryMap`, and propagate onto `tool_end` (line 926 & `tool_result` mapping).
- **`src/telemetry/adapters/copilot-vscode.ts`:** Compute `toolSignature` on `toolRequests` (line 2550), `tool.execution_start` (line 2681), `chatSessions` `toolInvocationSerialized` (line 3773 using `specificArgs`), and `textEditGroup` (`edit:${formatRelPathForSig(uri)}`), store in `toolSummaryMap`, and emit on paired `tool.execution_complete` / `tool_end`.
- **`src/telemetry/push-bus.ts`:** Update `coerceToEnrichedEvent()` (`NormalizedEventSchema.parse`, line 314) to pass through `typeof obj.toolSignature === "string" && obj.toolSignature.trim() ? obj.toolSignature.trim().slice(0, 160) : undefined`.
- **`src/telemetry/normalizer.ts`:** Update `mergeTwoEvents()` (lines 117-138) to carry `toolSignature: higher.toolSignature || lower.toolSignature`.

### 2.4 Churn Signatures, State-Reset Epochs, Re-Attach Exclusion & Error Dedup
Define shared helpers in `src/telemetry/types.ts` (consumed by both `src/telemetry/breakdown.ts` and `src/telemetry/insights.ts` — **zero duplication**):
1. **`isAskHumanReattachEvent(ev)`:** Returns `true` when tool resolves to `ask_human` AND (`ev.toolSignature?.startsWith("mcp:ask_human:reattach:")` OR `args.promptId` is present without `questions` OR `/re-attach/i.test(ev.summary)`). Excluded from `repeatCounts` / `repeatBurstCount`.
2. **`isStateQueryEvent(ev)`:** Returns `true` when `ev.toolSignature` starts with `"mcp:board:status"`, `"mcp:board:next"`, or `"shell:git status"`, OR summary matches `/^Checked (?:sprint board status|next ready work items|git status)$/i`.
3. **`isStateMutatingTransition(ev)`:** Returns `true` when `ev.kind === "board_mutation"`, `ev.kind === "subagent_spawn"`, `ev.kind === "subagent_done"`, or `classifyEventWorkCategory(ev) === "code_editing"` (`fs_edit`).
4. **`getChurnSignature(ev, stateEpoch): string | null`:**
   - If `isAskHumanReattachEvent(ev)` -> return `null` (never counted as repeat burst).
   - Base signature:
     - Prefer `ev.toolSignature` if present: `${ev.agentId}::${ev.toolSignature}`.
     - Fallback (for legacy events or synthetic unit-test fixtures omitting `toolSignature`): `${ev.agentId}::${canonicalDedupToolName(ev.toolName) || (ev.toolName ?? "").trim().toLowerCase()}::${ev.summary.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 120)}`.
   - If `isStateQueryEvent(ev)` -> append `::e${stateEpoch}`.
   - Both `breakdown.ts` (`detectEfficiencyInsights`) and `insights.ts` (`analyzeToolChurnAcrossSessions`) sort events by `epoch`, maintain `stateEpoch` (incremented on `isStateMutatingTransition(ev)`), and call `getChurnSignature(ev, stateEpoch)`.
5. **`toolCallId` Error Deduplication (`src/telemetry/breakdown.ts`):**
   - In `detectEfficiencyInsights()` (lines 708-717) AND `computeSessionBreakdown()` per-category `errorCount` loop (lines 913-926): track `seenErrorCallIds = new Set<string>()` keyed by `${ev.agentId}::${(ev.toolName ?? "").trim().toLowerCase()}::${ev.toolCallId}`. When `ev.toolCallId` is present and already seen, skip incrementing `errorCounts` / `cAcc.errorCount`. Events without `toolCallId` continue to increment individually.

### 2.5 Calibrated `heavy_shell_output` Fresh-Token Thresholds & Copy (`src/telemetry/breakdown.ts:573-601`)
Replace `totalTokens`/`sharePercent` cache-inflated checks with **fresh-token-only** criteria aligned with `Est. Savings`:
- **Trigger:**
  ```ts
  if (
    shell &&
    shell.toolCalls >= 2 &&
    shell.freshTokens >= 8_000 &&
    (shell.freshSharePercent >= 35 || shell.freshTokens >= 25_000)
  )
  ```
- **Severity:**
  ```ts
  severity:
    (shell.freshSharePercent >= 55 && shell.freshTokens >= 15_000) ||
    shell.freshTokens >= 60_000
      ? "warning"
      : "opportunity"
  ```
- **Metric & Detail Copy:**
  - `const byPct = shell.freshSharePercent >= 35;`
  - `metricValue: byPct ? round1(shell.freshSharePercent) : shell.freshTokens`
  - `metricUnit: byPct ? "%" : "tokens"`
  - `detail`: `` `Shell, build & test commands account for ${round1(shell.freshSharePercent)}% of fresh tokens (${shell.freshTokens.toLocaleString()} fresh / ${shell.totalTokens.toLocaleString()} total across ${shell.toolCalls} calls).` ``
  - `estimatedSavingsTokens: Math.round(shell.freshTokens * 0.4)` (unchanged, now consistent with headline and trigger).

---

## 3. Track A — Story A2: Web UI Disambiguated / Grouped Agent Pills

### 3.1 Grouping & Disambiguation Logic (`web/src/utils.ts`, `web/src/components/UsageDashboard.ts`, `web/src/views/Usage.ts`)
Export a pure helper `groupAffectedAgentsForInsight` from `web/src/utils.ts` (zero Node imports):
```ts
export interface GroupedInsightAgentPill {
  key: string;          // normalized display label lowercase
  label: string;        // formatActorName(aid, labelMap, matched?.label)
  agentIds: string[];   // unique ordered agentIds in this display group
  count: number;        // group.agentIds.length
}
```
1. **Deduplicate & Group:** Deduplicate raw `affectedAgentIds` preserving first-seen order; compute `label = formatActorName(aid, labelMap, matchedAgent?.label)`. Group entries with identical `label.toLowerCase()` into a single `GroupedInsightAgentPill`.
2. **Session Usage Dashboard (`web/src/components/UsageDashboard.ts:886-903`):**
   - Replace direct `ins.affectedAgentIds.map(...)` with `groupAffectedAgentsForInsight(ins.affectedAgentIds, opts.agents, opts.labelMap)`.
   - For each group:
     - `isSel = group.agentIds.includes(opts.selectedAgentId ?? "")`.
     - **Cycle selection:** compute `activeIdx = opts.selectedAgentId ? group.agentIds.indexOf(opts.selectedAgentId) : -1`. Next click target: if `activeIdx === -1` -> `group.agentIds[0]`; if `activeIdx + 1 < group.agentIds.length` -> `group.agentIds[activeIdx + 1]`; else `""` (clears filter).
     - Render `<button type="button" class="usage-insight-agent-pill ${isSel ? "selected" : ""}" data-usage-agent-id="${escHtml(nextTargetId)}" data-usage-agent-group="${escHtml(group.agentIds.join(","))}" aria-pressed="${isSel ? "true" : "false"}" title="${escHtml(tooltipText)}" aria-label="${escHtml(ariaText)}">${escHtml(group.label)}${group.count > 1 ? ` <span class="usage-insight-agent-count" aria-hidden="true">&times;${group.count}</span>` : ""}</button>`.
     - `tooltipText`: when `count === 1`: `${group.label} (${group.agentIds[0]})`; when `count > 1`: `${group.label} ×${group.count}: ${group.agentIds.join(", ")}`.
     - `ariaText`: when `count > 1`: `${group.label}, ${group.count} instances (${group.agentIds.join(", ")})`.
   - Update click handler (`UsageDashboard.ts:481-489`) and `captureFocusTarget()` (`UsageDashboard.ts:747-762`) so clicking `[data-usage-agent-group]` uses `nextTargetId || null` and restores focus cleanly via `[data-usage-agent-group="..."]`.
3. **Top-Level Usage Insights & Retrospective (`web/src/views/Usage.ts:1543-1562, 2343-2355`):**
   - On `ActionableEfficiencyInsight` cards (`renderInsightsStripHtml`) and Retrospective findings (`renderRetroDialog`), when `ins.affectedAgentIds?.length`, render non-interactive `<span class="usage-insight-agent-tag" title="..." aria-label="...">` pills using the same `groupAffectedAgentsForInsight()` helper (displaying e.g. `Backend Engineer ×3`).
4. **`embed=1` Scoping Safety:** Inputs come exclusively from the active scoped snapshot/insights response (`embed=1` scoped to active host IDE + workspace).

### 3.2 Three-Tier Fold 7 & Light/Dark Parity CSS
- **`web/src/styles/base.css` (lines 1321-1354, 1747-1820):**
  - Add `.usage-insight-agent-count` pill badge (`margin-left: 4px; padding: 0 5px; border-radius: 99px; font-size: 0.9em; font-variant-numeric: tabular-nums; background: rgba(148, 163, 184, 0.22); color: inherit;`).
  - Add `max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;` to `.usage-insight-agent-pill, .usage-insight-agent-tag`.
  - Keep `@media (pointer: coarse)` `44px` min-block-size on `.usage-insight-agent-pill` and `@media (forced-colors: active)` `CanvasText` / `Highlight` parity.
- **`web/src/styles/views.css` (lines 5189-5267 + media queries):**
  - Add `@media (max-width: 639px)` (`1fr` `.insights-rail`, full-bleed wrapping `.usage-insight-agents`), `@media (min-width: 640px) and (max-width: 1020px)` (`repeat(2, minmax(0, 1fr))` `.insights-rail`), and `@media (horizontal-viewport-segments: 2)` hinge-gap alignment (`gap: max(12px, calc(env(viewport-segment-left 1 0) - env(viewport-segment-right 0 0)))`).
- **`web/src/styles/mcp-app-theme.css` (lines 1634-1698, 2509-2520):**
  - Add light-theme rules for `.usage-insight-agent-count` (`background: rgba(15, 23, 42, 0.08); color: var(--text-strong);`) and `.usage-insight-agent-pill.selected .usage-insight-agent-count` (`background: rgba(2, 132, 199, 0.16); color: #0f172a;`) guaranteeing >= 4.5:1 WCAG AA contrast in both themes.

---

## 4. Track B — Story B1: Quiet Verification, Hooks & `execute`/`Edit` Fix

### 4.1 Quiet Test Runner & Deduplicated `CP0`
- **New `scripts/run-tests.mjs`:**
  - Lists sorted `dist-test/tests/unit/*.test.js` files (optional positional `.test.js` filter supported; passes extra `--test-*` flags except `--verbose` through).
  - Verbose mode iff `process.env.AGENT_STUDIO_VERBOSE_TESTS === "1"` or `process.argv.includes("--verbose")`.
  - Default reporter: `--test-reporter=dot` (quiet 1-char dots on pass; full assertion failure details on error). Verbose mode uses `--test-reporter=spec`.
  - Exits with child exit code (`status ?? 1`).
- **`package.json` (`line 60`):**
  - Update `"test"` to: `"npm run build && tsc -p tsconfig.test.json && node scripts/run-tests.mjs"`.
- **Deduplicate `CP0`:**
  - `.agent-team/team.yaml` (`lines 35, 37`), `.agent-team/agents/{backend-engineer,code-reviewer,qa-validator}.md`, and `AGENTS.md` (`line 16`): replace `npm run check && npm --prefix extension run check && npm test` with `npm run check && npm test`.
  - Run `node dist/cli/index.js sync` so `.agents/`, `.claude/`, and `.github/` compiled artifacts match with `sync --check` exiting `0`.

### 4.2 Root-Cause Fix for 100% `execute` & `Edit` Test-Leakage Errors
- **`src/cli/commands/hook-emit.ts` (`lines 962-964, 1242-1264, 1505-1545`):**
  1. Resolve `cwd` using `flags.workspace` as explicit CLI fallback before payload/cwd:
     ```ts
     const cwd = path.resolve(
       flags.cwd ??
         flags.workspace ??
         strField(payload, "cwd", "workspacePath") ??
         process.cwd(),
     );
     ```
  2. Honor `--no-http` (`flags["no-http"] === "true" || flags.noHttp === "true" || process.env.AGENT_STUDIO_HOOK_NO_HTTP === "1"`): when set, skip `/api/health` ask-redirect fetch and `/api/ingest` HTTP POST cleanly (falling back to local `.agent-studio/telemetry.jsonl` unless `process.env.AGENT_STUDIO_HOOK_NO_TELEMETRY_FALLBACK === "1"`).
- **`tests/unit/handoff-dispatcher.test.ts` (`lines 251-325`):**
  - Assert that fallback telemetry events land inside `path.join(dir, ".agent-studio", "telemetry.jsonl")` and **never** leak into `process.cwd()/.agent-studio/telemetry.jsonl`.
- **One-time workspace cleanup:** Remove the 39 historical synthetic `sess-hd-1` / `sess-hd-2` / `sess-hd-3` lines from local `.agent-studio/telemetry.jsonl` during Track B verification.

### 4.3 `hook-emit.ts` Lightweight Per-Session State, 2-Strike Circuit-Breaker & Verbose-Test Tip
- **Atomic Per-Session State Store (`src/cli/commands/hook-emit.ts`):**
  - Path: `<workspaceRoot>/.agent-studio/hook-state/<sha256(sessionId).slice(0,16)>.json`.
  - Security/Concurrency: check `lstatSync` on `.agent-studio`, `hook-state`, and target `.json` (refuse symlinks); write via temp file `<file>.<pid>.tmp` + `renameSync` (best-effort; never fail or crash IDE hook if unwritable). Cap stored `errorStreaks` keys to `64` and prune files older than `24h` opportunistically.
  - Attach `toolSignature: computeToolSignature(toolName, toolInput, { workspaceRoot })` on emitted hook `EnrichedEvent`.
- **`postToolUse` / `postToolUseFailure` 2-Strike Advisory:**
  - Key: `${agentId}::${canonicalDedupToolName(toolName) || lowTool}`.
  - On `postToolUseFailure` or `postToolUse` with `isError === true`: increment `errorStreaks[key].count` (persisting `lastSignature: toolSignature`), and when `count >= 2`, emit non-blocking `additionalContext`:
    `"[agent-studio 2-strike breaker] ${toolName} failed ${count} consecutive times for ${readableActor}. STOP retrying identically—inspect surrounding lines, schema, quoting, or stderr root cause before a 3rd attempt."`
  - On `postToolUse` with `isError === false`: clear `errorStreaks[key]`.
  - Add `"postToolUseFailure"` to `NEW_COPILOT_ADVISORY_EVENTS` (`line 233`) and `"PostToolUseFailure"` to `advisoryHookEventName` (`line 1627`).
- **Optional `preToolUse` Verbose-Test Hint (Strict Preserve of Existing Deny Contracts):**
  - Runs **only** when `!denyReason` and `SHELL_TOOLS.has(lowTool)`.
  - If command invokes `node --test`, `npm test`, `vitest`, `jest`, `pytest`, or `tsc` without `--quiet` / `-q` / `--silent` / `--test-reporter=dot` / `Select-Object` / `tail` / `head`, and >60s since `lastTestHintAtMs`:
    - Emit non-blocking `additionalContext` (only on hooks/formats supporting `PreToolUse` `additionalContext`, i.e., NOT `isNewCopilotFormat` `preToolUse` which strictly expects `{ permissionDecision }` or empty):
      `"[agent-studio output tip] Prefer quiet/capped output (--test-reporter=dot, --quiet, or Select-Object -Last 60 / tail -n 60) to avoid inflating fresh shell tokens."`
    - Never returns `denyReason` or non-zero exit code.

---

## 5. `BUG-62` Alignment (Strictly Disjoint from A1, A2 & B1)

`BUG-62` remains isolated to `src/mcp/server.ts` and MCP unit tests (never editing `src/schema/telemetry.ts` owned by A1):
1. **`ask_human` `questions[]` / `questionsJson` Coercion (`src/mcp/server.ts:778-868, 4408-4505`):**
   - Add optional `questionsJson: { type: "string", description: "..." }` property to `ask_human.inputSchema` as a flat JSON-string fallback for hosts (Antigravity `call_mcp_tool`) that coerce nested object elements inside `questions[]` to booleans.
   - In `executeAskHumanTool()`:
     - If `typeof args.questionsJson === "string"` and `args.questionsJson.trim()`, parse JSON array (reject invalid JSON cleanly with explicit error).
     - Else if `typeof args.questions === "string"`, JSON-parse stringified arrays.
     - Else if `Array.isArray(args.questions)` contains non-object primitives (e.g. `boolean` from Antigravity lazy coercion) and `questionsJson` was not supplied, return `isError: true` keeping `"Invalid ask_human arguments:"` prefix plus explicit remediation: `"Nested objects in questions[] were coerced to primitives by the MCP client; pass questionsJson as a JSON-encoded string array instead."`
2. **`open_studio({ createStub: true })` Reliable Disk Creation & Verification (`src/mcp/server.ts:2560-2760`):**
   - **Root cause fix:** Remove `&& effectiveIde !== "antigravity"` at `src/mcp/server.ts:2560` so `createStub: true` executes for **all** IDEs including Antigravity.
   - If `createStub: true` is passed without `mockupId`, return explicit `isError: true` instead of returning a URL silently.
   - After HTTP `POST /api/mockups/stub` (`handledByHttp === true`) OR local `createMockupStub()`, verify on disk (`fsSync.existsSync(verifiedAbsPath)` & `!fsSync.lstatSync(...).isSymbolicLink()`); if missing (e.g. HTTP server bound to another workspace or stub skipped), fall back or return explicit `isError: true` rather than returning a misleading URL.
   - Update `tests/unit/security-telemetry-mcp.test.ts:702-717` (`6c`, which asserted old `antigravity skip` behavior) + add dedicated `ask_human` coercion & `createStub` disk verification tests in `tests/unit/bug62-mcp-hardening.test.ts`.

---

## 6. Non-Overlapping Parallel Write-Scope Matrix & Release Plan

### Wave 2A (3 Parallel Disjoint Tracks)
| Track / Item | Assignee | Exclusive Writable Files |
| :--- | :--- | :--- |
| **A1** (Telemetry & Detectors) | `backend-engineer` | `src/schema/telemetry.ts`, `src/telemetry/types.ts`, `src/telemetry/push-bus.ts`, `src/telemetry/normalizer.ts`, `src/telemetry/adapters/{antigravity,claude-code,copilot-vscode}.ts`, `src/telemetry/breakdown.ts`, `src/telemetry/insights.ts`, `tests/unit/usage-breakdown.test.ts`, `tests/unit/telemetry-efficiency-a1.test.ts` (new) |
| **A2** (Web UI Grouped Pills) | `frontend-engineer` | `web/src/types.ts`, `web/src/utils.ts`, `web/src/components/UsageDashboard.ts`, `web/src/views/Usage.ts`, `web/src/styles/{base,views,mcp-app-theme}.css`, `tests/unit/web-usage-pills.test.ts` (new) |
| **`BUG-62`** (MCP Tool Hardening) | `backend-engineer` (separate) | `src/mcp/server.ts`, `tests/unit/security-telemetry-mcp.test.ts` (line 702-717 only), `tests/unit/bug62-mcp-hardening.test.ts` (new) |

### Wave 2B (Runs After Wave 2A A1 Merges `computeToolSignature`)
| Track / Item | Assignee | Exclusive Writable Files |
| :--- | :--- | :--- |
| **B1** (Quiet Tests, Hooks & `Edit`/`execute` Fix) | `backend-engineer` | `scripts/run-tests.mjs` (new), `package.json` (`scripts.test`), `src/cli/commands/hook-emit.ts`, `.agent-team/team.yaml`, `.agent-team/agents/{backend-engineer,code-reviewer,qa-validator}.md`, `AGENTS.md`, compiled `.agents/**`, `.claude/**`, `.github/**` (via `sync`), `tests/unit/handoff-dispatcher.test.ts`, `tests/unit/hook-emit-guardrails.test.ts` (new) |

### Wave 3 (QA & SemVer Release `0.33.0 -> 0.34.0`)
- `code-reviewer` + `qa-validator` verify **CP0** (`npm run check && npm test` — quiet dot output!), **CP1** (`npm --prefix web run check && npm --prefix web run build`), and `node dist/cli/index.js sync --check`.
- `release-engineer` executes lockstep bump `0.33.0 -> 0.34.0` across `package.json`, `extension/package.json`, `web/package.json` (`npm run check:version`), updates `CHANGELOG.md`, and builds VSIX (`agent-studio-0.34.0.vsix`).

---

## 7. Verification Checklist
1. **A1 Unit Tests:**
   - `computeToolSignature` produces distinct PII-free signatures (`<= 160` chars) for paginated `read_file` slices, distinct edit hunks, distinct `node --test` / `git diff` commands, and masks secrets (`Bearer`, tokens).
   - `summarizeToolCall` renders human-readable labels for `context_pool` (`pack`/`get`/`put`), `ask_human` (`ask` vs `re-attach`), and `telemetry` (`insights`/`breakdown`/`retrospective`/`handoff`).
   - `repeated_tool_churn` ignores `ask_human({ promptId })` re-attaches, resets state queries (`board status`, `board next`, `git status`) after intervening mutations/subagent turns, and deduplicates errors by `toolCallId`.
   - `heavy_shell_output` does not fire on high `cacheReadTokens` when `shell.freshTokens < 8_000`, and matches `freshSharePercent` / `freshTokens` copy.
2. **A2 UI & Fold 7 Checks:**
   - `groupAffectedAgentsForInsight` groups colliding instances (`Backend Engineer ×3`) with cycle selection and accessible `aria-label` / `title`; verified in `UsageDashboard.ts` and `Usage.ts` (light/dark, `<640px`, `640–1020px` hinge, `>=1021px`, `embed=1`).
3. **`BUG-62` Tests:**
   - `ask_human` accepts `questionsJson`, parses stringified arrays, and emits remediation guidance when Antigravity coerces `questions[]` items to booleans.
   - `open_studio({ createStub: true, mockupId, ide: "antigravity" })` creates `docs/mockups/<slug>/mockup.html` on disk and verifies existence before returning URL.
4. **B1 Tests & Cleanups:**
   - `npm test` uses `dot` reporter (`<= 25` lines on pass); `AGENT_STUDIO_VERBOSE_TESTS=1 npm test` uses `spec`.
   - `hook-emit --workspace <tmp> --no-http` never writes to `process.cwd()/.agent-studio/telemetry.jsonl`.
   - `hook-emit` emits 2-strike advisory on 2nd consecutive tool failure, clears streak on success, and emits non-blocking verbose-test hint on uncapped test commands in `PreToolUse` without altering any deny contract.
   - `CP0`, `CP1`, and `node dist/cli/index.js sync --check` exit `0`.
