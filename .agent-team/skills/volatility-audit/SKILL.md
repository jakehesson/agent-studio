---
name: volatility-audit
description: Opt-in IDesign volatility-based decomposition & call-chain review combined with git-churn-targeted deep-module audit, outputting a CSP-safe ephemeral HTML report before /grill-me handoff.
disable-model-invocation: true
---

# Volatility & Deep-Module Churn Audit (`/volatility-audit`)

Combines **IDesign Volatility-Based Decomposition & Closed-Layer Call-Chain Audit** with **churn-targeted deep-module analysis** while strictly preserving automated unit/integration tests and the QA gate.

## Mandatory Testing Invariant
- **Never skip or remove unit/integration tests:** Reject anti-unit-test guidance across all layers (`idesign-tests-mandatory`). Refactoring candidates must retain or strengthen test coverage and pass the QA gate.

## Audit Procedure
1. **Bounded Git-Churn Hotspots & Prior Context:** Scope first (YAGNI): if the user named a subsystem/pain point, focus there; otherwise run `git log --format=format: --name-only -n 100` (never unbounded repo walks) to rank top churned files and co-changing modules. Read `skills/architecture-review/SKILL.md` and relevant `Accepted` ADRs in `docs/adr/` before scanning.
2. **Deep-Module & Volatility Inspection (Fresh Context Preferred):** Spawn a fresh read-only subagent (or inspect hotspots cleanly without anchoring) to surface genuine architectural friction:
   - **Deletion Test & Shallow Pass-Throughs:** Apply the deletion test (*would deleting this module concentrate complexity or merely relocate it?*) to flag thin wrappers whose interface is nearly as complex as their implementation.
   - **Locality & Test-Surface Smells:** Flag pure functions extracted solely for unit testing where real bugs hide in callers (poor locality), interfaces that force tests past the seam, and premature single-adapter indirection (*one adapter = hypothetical seam, two = real*).
   - **Volatility & Layer Violations:** Detect synchronous Manager-to-Manager coupling, closed-layer skips (e.g., `clients -> resources`, `engines -> clients`), and unencapsulated change drivers leaking across layers.
   - **ADR Conflict Filter:** Do not re-litigate `Accepted` ADRs unless concrete friction justifies reopening; when surfacing a conflicting candidate, add an explicit callout (*"Contradicts ADR-NNNN — worth reopening because…"*).
3. **Write Ephemeral CSP-Safe Visual Report (Zero Prompt Bloat):**
   - Optional AST graph check: if `graph.json` or `.graphify/graph.json` exists, run `agent-studio graphify --json` (hub/coupling summary) and `agent-studio graphify --svg` to embed a CSP-safe inline `<svg>` call graph directly inside the HTML report (degrades silently with zero warnings when absent).
   - Write a self-contained report to `docs/mockups/volatility-audit-<YYYY-MM-DD>/mockup.html`.
   - For HTML reports, obey strict iframe CSP (`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`): use inline CSS and inline `<svg>` ONLY (zero external `<link>`, `<script>`, Tailwind/Mermaid CDN URLs, or network calls).
   - Render one compact card per candidate (**Files**, 1-sentence **Problem**, 1-sentence **Solution**, short **Wins** `<= 6` words each, **Strength** badge `Strong | Worth exploring | Speculative`, optional **ADR conflict** callout) plus a **Top Recommendation** summary and side-by-side **Before / After inline `<svg>`** diagrams (choose the sharpest visual per candidate: *mass diagram* for interface vs. implementation depth, *layered cross-section* for thin pass-through stacks, or *call-graph collapse*).
   - Keep persistent docs clean—do not dump raw multi-page analysis into `AGENTS.md` or system prompts.
4. **Immediate `/grill-me` Handoff (`ask_human` with `mockupId`):**
   - Present candidate selection and grilling via `ask_human` (pass `mockupId: "volatility-audit-<YYYY-MM-DD>"` and `timeoutSeconds: 600` with chunked re-attach when rendering HTML in the Mockups tab), asking 1–3 high-leverage questions grounded in the report.
   - **Approved Refactors:** Promote approved structural decisions into an ADR (`skills/adr`) when `architectural` and file concrete work via `board { op: "add" }`. For high-impact `architectural` deepenings, optionally run 2 parallel read-only design-it-twice interface proposals before locking contracts.
   - **Rejection-Triggered ADRs:** When the user rejects a candidate for a durable, load-bearing constraint (not an ephemeral "not right now"), offer to record a short `Accepted` ADR in `docs/adr/` so future audits do not re-suggest it.
