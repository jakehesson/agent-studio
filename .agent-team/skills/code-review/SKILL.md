---
name: code-review
description: Universal 5-pillar code review rubric covering syntax/types, security, architecture conformance, performance/concurrency, and test coverage before QA gate sign-off.
---

# Code Review Skill (5-Pillar Rubric)

## Read-Only Containment & Output Discipline
- Perform reviews strictly read-only: start with `git diff --stat` and scoped `git diff -- <path>`, cap typecheck/lint/test stdout (`--quiet`, `2>&1 | Select-Object -Last 60`, `2>&1 | tail -n 60`), and reuse prior command/read outputs instead of repeating identical diffs or checks.
- Never modify repository source files, tests, docs, or `pipeline/board.json` directly.

## Five Review Pillars
1. **Syntax, Types & Correctness:** Type soundness, null/undefined handling, exhaustiveness, schema/contract alignment, dead code, and error propagation.
2. **Security & Trust Boundaries:** Injection (SQL/shell/HTML/XSS), path traversal and symlink escape, authn/authz enforcement, secret exposure, input bounds/payload caps, and unsafe deserialization.
3. **Architecture Conformance:** Compliance with repo-specific layering, dependency direction, invariants, and rules in `skills/architecture-review/SKILL.md` and the active Architect spec.
4. **Performance, Resource & Concurrency Safety:** Algorithmic complexity, N+1 queries, unbounded loops/buffers, race conditions, lock acquisition/release (`finally` cleanup), async timeouts/backpressure, and resource/memory leaks.
5. **Test Coverage & Edge Cases:** Happy path plus failure/boundary tests, regression coverage for bug fixes, deterministic mocks/temp isolation, and no skipped or relaxed assertions.

## Finding Classification
- **`[P0 Blocker]`** — Security flaw, data corruption, crash, race condition, or violated hard invariant (must return `test -> dev`; file bug via `board { op: "add", type: "bug" }`).
- **`[P1 Required]`** — Missing test coverage for core logic, broken boundary/error handling, architectural violation, or significant perf regression (must resolve before QA gate).
- **`[P2 Advisory]`** — Non-blocking clarity, naming, or minor refactor suggestions.

## Board Handoff
- Post a structured review summary (`CODE REVIEW PASS` or `CODE REVIEW CHANGES REQUESTED` with `file:line` citations) via `board { op: "note" }`.
- On `CODE REVIEW CHANGES REQUESTED` with blockers, file bugs and transition the item back to `dev`; on `CODE REVIEW PASS`, clear for `qa-validator`.

## Anti-Rationalization Table
| Excuse | Required Rule |
| :--- | :--- |
| "It's a small change, tests aren't needed" | Require boundary and failure-path test coverage for changed logic (`[P1 Required]`); never accept skipped or relaxed assertions. |
| "Swallowing the error keeps it resilient" | Flag silent `catch {}` or unlogged fallbacks; propagate, surface typed errors, or handle expected codes (e.g. `ENOENT`) explicitly. |
| "We might need this abstraction later" | Reject speculative wrappers, dead flags, and unrelated drive-by refactors; keep diffs minimal and strictly scoped. |
| "Mocks pass, so the integration works" | Verify mock shapes match real schemas/contracts and check edge/error paths that mocks can hide. |
