---
name: adr
description: Author and verify Architecture Decision Records (MADR-inspired) in docs/adr/NNNN-<slug>.md with status lifecycle and reverse consistency checks.
---

# Architecture Decision Records (`skills/adr`)

## When Required (Tiered Rigor)
- **Required Tiers:** `architectural` (optional for `standard`; skipped for `trivial`).
- **Canonical Path:** `docs/adr/NNNN-<slug>.md` (zero-padded 4-digit sequence, kebab-case slug, e.g. `docs/adr/0001-closed-layer-boundaries.md`).

## Status Lifecycle
- **Allowed Statuses:** `Proposed | Accepted | Deprecated | Superseded`.
- **`Proposed`** — Drafted during `design` before implementation approval.
- **`Accepted`** — Approved and active architectural contract.
- **`Deprecated`** — No longer recommended for new work; retained for historical context.
- **`Superseded`** — Replaced by a newer ADR (must link `Superseded by: ADR-NNNN` and set `Supersedes: ADR-MMMM` on the new record).
- Never delete or silently rewrite `Accepted` ADRs; evolve via superseding records.

## Required MADR-Inspired Sections
1. **Header Metadata:** `Status`, `Date`, `Deciders`, `Rigor Tier`, `Supersedes / Superseded by`.
2. **Context:** Problem forces, constraints, and references to active specs or board items.
3. **Decision:** Chosen architectural option and clear rationale.
4. **Layer & Volatility Impact:** Affected layers, call-rule edges (`allowed | async | events | forbidden`), and volatility axes from `skills/architecture-review/SKILL.md`.
5. **Consequences:** Positive outcomes, negative trade-offs, migration/rollback plan, and invariant enforcement.
6. **Alternatives Considered:** Rejected options and why they were not chosen.

## Reverse Consistency Check
- During `code-review` and `reverse-verify`, verify the git diff honors every `Accepted` ADR in `docs/adr/`.
- Flag undocumented boundary deviations or un-updated ADR statuses as `[P1 Required]` (or `[P0 Blocker]` if a hard invariant is violated).
