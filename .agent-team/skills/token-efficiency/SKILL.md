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
  - Workers iterate on targeted single-file tests (`vitest`, `node --test --test-reporter=dot`, `pytest -q`, `cargo test -q`, `go test -run`); leave full 500+ test `npm test` suites strictly to `qa-validator`.
  - For passing check/build chains (`npm run check`, `npm run build`, `vite build`), use `--silent` / `Select-Object -Last 25` / `tail -n 25` (expand full output only on non-zero exit).
  - Use quiet flags (`--quiet`, `-q`, `--silent`, `--reporter=dot`, `--logLevel warn`) + `git diff --stat` before scoped `git diff -- <path>`:
    - **PowerShell:** `<cmd> 2>&1 | Select-Object -Last 25; "EXIT=$LASTEXITCODE"`
    - **Bash / POSIX:** `<cmd> 2>&1 | tail -n 25`
- Inspect large JSON keys without dumping payloads:
  - **PowerShell:** `(Get-Content file.json -Raw | ConvertFrom-Json).PSObject.Properties.Name`
  - **Bash / Node:** `node -e 'console.log(Object.keys(JSON.parse(require("fs").readFileSync("file.json","utf8"))))'`
- Never dump lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `Cargo.lock`), minified bundles, or full JSONL logs.
- **Windows Daemons:** Spawn persistent background servers via `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` (never `Start-Process`) so the shell Job Object does not kill them on exit.

## 3. Delegation, Model-Tier & Batching Discipline
- Batch independent read, search, and edit calls in parallel in one turn; chain shell steps with `;` or `&&`.
- For 5+ file surveys or log mining, delegate to a scoped `fast`/`balanced` subagent with an explicit **word cap** and compact bullet/table output.
- **No reasoning tier on routine work:** Route exploration, QA checkpoints, board/MCP triage, and shell/build tasks to `balanced` (`flash`/`sonnet`) or `fast` (`flash_lite`/`haiku`)—never inherit Coordinator `reasoning`.
- **Reuse verified checks:** Forward digests instead of repeating probes; read-only reviewers inspect `git diff` + source rather than re-running full tests (left to `qa-validator`).
- **Compound read-only shell probes & single-read subagent definitions:** Chain independent read-only shell probes (`git status`, `npm ls`, `npm audit`, `rg`, `sync --check`) into 1–2 compound commands (`;` / `&&`) instead of multi-turn single-command bursts, and read only canonical `.agent-team/agents/<role>.md` once (never double-read compiled `.agents/plugins/.../agents/<role>.md`) when defining runtime subagents.

## 4. Workspace Quickref Memory (`*-quickref/SKILL.md`)
- Persist durable verified facts (build/test cmds, ports, quirks, root causes) as crisp one-liners.
- Keep quickrefs under **8 KB**; **never store secrets, tokens, or credentials**.

## 5. Minimal Edits & Script Hygiene
- Use surgical edits instead of whole-file rewrites; don't re-read immediately after clean edits unless verification fails.
- Batch multi-hunk edits to the same file in one call rather than sequential single-hunk `edit_file` bursts.
- Keep throwaway scripts out of the repo (use scratch dirs or extend existing helpers).

## 6. Zero Redundant Calls & Error-Churn Circuit Breaker
- **Reuse session results:** Keep verified file slices, search hits, `git status`, and `board { op: "status" }` in memory; never repeat identical reads, searches, diffs, or status checks unless state changed.
- **Verify paths & windowed reads:** Confirm paths via search/listing before `read_file`; read 150–300 line windows once (size build/test waits `>= 60s` to avoid `manage_task` polling).
- **Monolith files (`> 1,000` lines) & diff-first reviews:** Run one `rg -n` / `Select-String` index pass for exact section line ranges, then batch 2–3 broad 400–750 line `read_file` windows in parallel instead of sequential 50–100 line bursts; on any `read_file` path/range miss, verify exact path/line count via `rg -n` or listing before retrying (preventing 2-strike churn); inspect `git diff -- <owned-files>` first on reviews.
- **Schema-first MCP calls:** Read MCP tool schemas once before `call_mcp_tool` to avoid validation errors.
- **Reactive waits (zero polling):** Blocking waits cost 0 tokens; polling burns a turn per check. Stop calling tools while waiting.
- **Batch & silence `ask_human` waits:** Group questions into one `questions[]` call; on `status: "pending"`, re-attach via bare `ask_human({ promptId })` with **zero prose/side reads** (refreshes ~5-min cache).
- **Avoid heavy-context cache cliffs:** Ask blocking questions while lean; if context `>= 45–55%` before a >5-min pause, checkpoint via `board { op: "handoff", kind: "fresh_context" }`.
- **2-strike root-cause pause:** If any tool call, `edit_file`, MCP call, or shell command fails **twice** identically, STOP retrying blindly. Inspect root cause (surrounding 20 lines, MCP schema, quoting, stderr) before a 3rd attempt; escalate after 3 failures.

## 7. Context-Budget Handoff & Task-Splitting (`>= 55%` / `PreCompact`)
- **Thresholds:** `45%` warn -> `55%` handoff (`15%` margin before `70%` Compact).
- **Fresh-Context Handoff (`kind: "fresh_context"`):** When remaining work is cohesive and fits in one fresh Smart Zone (`<= 40%`), checkpoint verified state via `board { op: "handoff", ... }`, return `ITEM <ID> | HANDOFF_PENDING`, and stop so `orchestrator` dispatches a fresh subagent from `board { op: "show", itemId }`.
- **Orchestrator Task-Split (`kind: "task_split"`):** When remaining work spans multiple modules/roles, attach `splitProposals` (exclusive file scopes + ACs) via `board { op: "handoff", kind: "task_split", ... }` and stop so `orchestrator` runs `board { op: "split", itemId }`.

## 8. Shared Worker Context Pool & KV-Aligned Packs (`context_pool`)
- **Read-first (`pack` / `get`):** Before 3+ file scans or repeat builds/tests, run `context_pool { op: "pack", sprint, itemId, maxTokens: 4096 }` (or `get`).
- **Publish verified artifacts (`put`):** Publish file digests, symbol maps, arch notes, and check results via `context_pool { op: "put", kind, key, summary, files[] }` (auto SHA-256 freshness). **Never store secrets** or **hand-edit `pipeline/context-pool.json`**.
- **Warm-then-fanout (`1–2s`):** When a lead/priming call crosses the ~4,096-token implicit KV cache floor, wait `1–2s` before dispatching parallel specialist waves and place verbatim `packMarkdown` at the top of each brief ahead of item-unique instructions.
- **Digest Shared Specs Before Fan-Out:** Before parallel worker fan-out over shared reference specs/CSS (e.g., `MASTER.md`, `views.css`), publish one reusable token/selector digest via `context_pool { op: "put" }` so N workers do not redundantly re-read large files.
- **Call Hygiene (`op` + `files[]` + pack reuse):** Always pass explicit `op` (`pack`/`get`/`put`) and `files[]` on `put` (preventing schema validation churn),
  and reuse orchestrator-prefixed `AGENT-STUDIO-CONTEXT-PACK` blocks verbatim instead of issuing redundant `context_pool` lookups.
