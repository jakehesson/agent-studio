---
name: architecture-spec
description: Author concise, implementation-ready technical specifications, data contracts, test seams, and verification criteria before engineering work.
---

# Architecture Specification Skill

## Tiered Ceremony & Spec-Exists Bypass
- **Default Rigor Tier:** `standard` (`trivial | standard | architectural`).
- **`trivial`:** Skip formal spec; record a brief intent note and proceed to `dev` + smoke QA gate.
- **`standard`:** Author a concise intent-level spec before `dev`; code review + QA gate required.
- **`architectural`:** Full spec PLUS an ADR in `docs/adr/NNNN-<slug>.md` (`skills/adr`) required before `dev`.
- **Spec-Exists Bypass (`skipInterviewWhenSpecExists: true`):** When an approved spec or `Accepted` ADR already covers the item, skip redundant discovery interviews and validate only deltas/edge cases.
- **Zero-Interview Post-Discussion Synthesis:** When invoked immediately after `/grill-me`, `/wayfinder`, or a resolved design discussion, **do not re-interview the user**—synthesize directly from conversation context and verified repo code, confirming only the proposed **Test Seams** via one quick `ask_human` check if not yet agreed.
- **Intent-Level Plans Only (`intentLevelPlansOnly: true`):** Specify contracts, schemas, layer boundaries, exclusive file ownership, and acceptance criteria—avoid speculative verbatim implementation dumps. Exception: inline trimmed, decision-dense snippets (state machines, Zod schemas, reducers, wire type shapes) when prose would be less precise.

## When to Use
Use before implementing cross-cutting features, schema changes, protocol updates, or multi-module refactors (`design` stage), or immediately after `/grill-me` / `/wayfinder` to lock decisions into `docs/specs/<slug>.md`.

## Spec Structure
1. **Goal, Non-Goals & Rigor Tier:** Define concrete problem scope, explicit non-goals, and linked ADR (if `architectural`). Avoid bloated repetitive user-story lists; prefer crisp outcomes and acceptance criteria.
2. **Layer & Call-Chain Alignment:** Verify affected modules and call edges against `skills/architecture-review/SKILL.md`.
3. **Contracts & Schemas:** Document exact types, file formats, endpoints, or CLI flags.
4. **Edge Cases & Failure Modes:** Call out concurrency, atomic locking, backwards compatibility, error handling, and security/containment rules.
5. **Exclusive File Ownership:** Identify clean, non-overlapping file/module scopes so parallel engineers never collide.
6. **Test Seams & Prior Art:** Identify the fewest, highest-level existing test seams (ideal = 1; test external behavior through the interface rather than brittle internal mocks) and cite concrete prior-art test files/patterns in the repo.
7. **Verification Checklist:** List concrete automated tests and checkpoints (`CP0`, `CP1`, ...) that QA must verify.
