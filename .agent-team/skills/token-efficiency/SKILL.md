---
name: token-efficiency
description: Core playbook for minimizing token and context usage across all agents: cheap orientation, targeted search/read commands (PowerShell & bash), delegation discipline, workspace quickref memory, and script hygiene.
---

# Token & Context Efficiency Playbook (Core — All Agents)

## 1. Orient Cheaply First
- Read `AGENTS.md` and any workspace quickref skill (`*-quickref/SKILL.md`) before scanning directories.
- Prefer a bounded directory listing over recursive tree dumps (always skip `node_modules/`, `dist/`, `.git/`, `__pycache__/`):
  - **PowerShell:** `Get-ChildItem -Depth 2 -Name -Exclude node_modules,dist,.git`
  - **Bash / POSIX:** `find . -maxdepth 3 -not -path '*/.*' -not -path './node_modules*' -not -path './dist*'`

## 2. Targeted Search, Read & Shell Output Cheatsheet
- Always locate line numbers first, then read only the targeted window (`StartLine` / `EndLine`):
  - **Search (PowerShell):** `Select-String -Path src\**\*.ts -Pattern 'symbolName' | Select-Object -First 30`
  - **Search (Bash / rg):** `rg -n 'symbolName' src/ | head -n 30`
- **Cap shell, build, test & diff output** so stdout never floods context:
  - Run targeted tests while iterating (`vitest`, `node --test`, `pytest -q`, `cargo test -q`, `go test -run`); run full suites once at QA/handoff.
  - Use quiet/concise flags (`--quiet`, `-q`, `--silent`, `--reporter=dot`, `--logLevel warn`) and cap combined stdout+stderr while preserving exit codes:
    - **PowerShell:** `<cmd> 2>&1 | Select-Object -Last 60; "EXIT=$LASTEXITCODE"`
    - **Bash / POSIX:** `<cmd> 2>&1 | tail -n 60` (or log to scratch and inspect failing slices on error)
  - Start git reviews with `git diff --stat` before scoped `git diff -- <path>`.
- Inspect large JSON keys without dumping payloads:
  - **PowerShell:** `(Get-Content file.json -Raw | ConvertFrom-Json).PSObject.Properties.Name`
  - **Bash / Node:** `node -e 'console.log(Object.keys(JSON.parse(require("fs").readFileSync("file.json","utf8"))))'`
- Never dump lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `Cargo.lock`), minified bundles, or full JSONL logs.
- **Windows Daemons:** When launching a persistent background server from `run_command` on Windows, spawn via `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` (not `Start-Process`) so the shell's Windows Job Object does not terminate it on command exit.

## 3. Delegation, Model-Tier & Batching Discipline
- Batch independent read, search, and edit calls in parallel in a single turn; chain related shell steps with `;` or `&&`.
- For 5+ file surveys or log mining, delegate to a scoped `fast`/`balanced` subagent with an explicit **word cap** and compact bullet/table output.
- **No reasoning tier on routine work:** Route exploration, QA checkpoints, board/MCP triage, and shell/build tasks to `balanced` (`flash`/`sonnet`) or `fast` (`flash_lite`/`haiku`)—never inherit a Coordinator's `reasoning` model on routine work.
- **Reuse verified checks:** Forward diagnostics instead of repeating probes; read-only reviewers inspect `git diff` + source and reuse worker digests rather than re-running full tests (left to `qa-validator`).

## 4. Workspace Quickref Memory (`*-quickref/SKILL.md`)
- Persist durable, non-obvious verified facts (working build/test commands, port numbers, architecture quirks, resolved root causes) as crisp one-liners.
- Keep quickref files pruned under **8 KB** and **never store secrets, tokens, or personal credentials**.

## 5. Minimal Edits & Script Hygiene
- Use surgical, contiguous edits instead of rewriting whole files; do not re-read a file immediately after a clean edit unless verification fails.
- Consolidate multi-hunk edits to the same file into a single call (or minimal batch) rather than firing sequential single-hunk `edit_file` bursts.
- Keep throwaway diagnostic scripts out of the repository (use temporary/scratch directories or extend existing reusable helpers).

## 6. Zero Redundant Calls & Error-Churn Circuit Breaker
- **Reuse session results:** Keep verified file slices, search hits, `git status`, and `board { op: "status" }` snapshots in working memory; never repeat an identical read, search, diff, or status check unless state actually changed.
- **Verify paths & read cohesively:** Confirm paths via search/listing before `read_file`; read cohesive ranges once instead of repeated tiny slices.
- **Windowed reads & >= 60s build waits:** Read 150–300 line windows once and size blocking command waits (`>= 60s` for builds/tests) to avoid `manage_task` polling.
- **Monolith files (`> 1,000` lines) & diff-first reviews:** Run one `rg -n` / `Select-String` index pass first, then batch cohesive 300–500 line `read_file` windows in parallel rather than sequential 50–100 line slices; during reviews, inspect `git diff -- <owned-files>` first before reading surrounding source lines.
- **Schema-first MCP calls:** Read and verify MCP tool schemas once before calling `call_mcp_tool` to prevent repeated argument-validation errors.
- **Reactive & blocking waits (zero polling):** Waiting inside a blocking call or reactive subagent/task wait costs 0 tokens; polling burns a full turn per check. Stop calling tools while waiting.
- **Batch & silence `ask_human` waits:** Group questions into one `ask_human` `questions[]` call. On `status: "pending"`, re-attach immediately via bare `ask_human({ promptId })` with **zero prose and zero side reads** while the 150s slice refreshes the ~5-min prompt cache.
- **Avoid heavy-context cache cliffs:** Ask blocking questions while context is lean; if context is `>= 45–55%` before a >5-min async pause, checkpoint via `board { op: "handoff", kind: "fresh_context" }` to avoid an uncached re-read.
- **2-strike root-cause pause:** If any tool call, `edit_file` target match, MCP call, or shell command fails **twice** with the same error, STOP retrying blindly. Pause to inspect the exact root cause (surrounding 20 lines for edit whitespace/context, MCP schema arguments, shell quoting, or stderr) and change approach before a 3rd attempt. After 3 failed attempts on the same blocker, escalate or hand off cleanly.

## 7. Context-Budget Handoff & Task-Splitting (`>= 55%` / `PreCompact`)
- **Thresholds:** `45%` warn -> `55%` handoff (`15%` margin before `70%` Compact).
- **Fresh-Context Handoff (`kind: "fresh_context"`):** When remaining work is cohesive and fits in one fresh Smart Zone (`<= 40%`), checkpoint verified state via `board { op: "handoff", ... }`, return `ITEM <ID> | HANDOFF_PENDING`, and stop so `orchestrator` dispatches a fresh subagent from `board { op: "show", itemId }`.
- **Orchestrator Task-Split (`kind: "task_split"`):** When remaining work spans multiple modules/roles, attach `splitProposals` (exclusive file scopes + ACs) via `board { op: "handoff", kind: "task_split", ... }` and stop so `orchestrator` runs `board { op: "split", itemId }`.

## 8. Shared Worker Context Pool & KV-Aligned Packs (`context_pool`)
- **Read-first (`pack` / `get`):** Before 3+ file scans or repeat builds/tests, run `context_pool { op: "pack", sprint, itemId, maxTokens: 4096 }` (or `get`).
- **Publish verified artifacts (`put`):** Publish reusable file digests, symbol maps, architecture notes, and check results via `context_pool { op: "put", kind, key, summary, files[] }` so `files[]` receive automatic SHA-256 freshness hashing. **Never store secrets or credentials** and **never hand-edit `pipeline/context-pool.json`**.
- **Warm-then-fanout (`1–2s`):** When a lead/priming call crosses the ~4,096-token implicit KV cache floor, wait `1–2s` before dispatching parallel specialist waves and place verbatim `packMarkdown` at the top of each brief ahead of item-unique instructions.
- **Digest Shared Specs Before Fan-Out:** Before parallel worker fan-out over shared reference specs/CSS (e.g., `MASTER.md`, `views.css`), publish one reusable token/selector digest via `context_pool { op: "put" }` so N workers do not redundantly re-read large files.
