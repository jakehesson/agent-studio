---
name: qa-validation
description: Execute verification checkpoints, record formal testruns via agent-studio MCP, and enforce the test-to-done QA gate.
---

# QA Validation Skill

## Verification Sequence
1. Review the item's acceptance criteria (`board { op: "show", itemId }`) and diff summary (`git diff --stat`) once—do not poll `board` repeatedly.
2. Start a testrun via MCP: `testrun { op: "start", suite: "smoke", items: ["<ID>"] }`.
3. Run every checkpoint command declared in `.agent-team/team.yaml` (`CP0`, `CP1`, ...) once with quiet/capped output (`--quiet`, `2>&1 | Select-Object -Last 60`, or `2>&1 | tail -n 60`). Never dump full passing stdout into context or notes; if a checkpoint fails, re-run only the failing test target to capture concise reproduction evidence (stop and file a bug instead of re-running the same failing suite blindly).
4. **Version Lockstep Check (when releasing features or bug fixes):** Confirm `package.json`, `extension/package.json`, and `web/package.json` share the bumped SemVer version and that the packaged `extension/agent-studio-<version>.vsix` matches it.
5. Record each checkpoint result: `testrun { op: "record", runId, checkpoint: "CP0", result: "pass|fail", note: "..." }`.
6. Close the testrun: `testrun { op: "close", runId }`.
7. On pass: move item `test -> done` (or notify `orchestrator`). On failure: file a bug with reproduction steps and move the item back to `dev`.

## Anti-Rationalization Table
| Excuse | Required Rule |
| :--- | :--- |
| "Looks fine visually / should pass" | Never certify without running declared checkpoints and observing actual command exit codes and output. |
| "Only one unrelated test failed, skip it" | Every failing checkpoint blocks `test -> done`; capture concise repro evidence, file a bug, and return to `dev`. |
| "I checked part of the diff earlier" | Verify all acceptance criteria against the final diff after the last edit—stale pre-edit runs do not count. |
| "Reported pass in chat, no testrun needed" | Always `start`, `record` each checkpoint (`CP0`, `CP1`, ...), and `close` the formal MCP `testrun` before `test -> done`. |
