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
1. **Bounded Git-Churn Hotspots:** Run `git log --format=format: --name-only -n 100` (never unbounded repo walks) to rank top churned files and co-changing modules.
2. **Deep-Module & Volatility Inspection:** Inspect only the top hotspots + `skills/architecture-review/SKILL.md`:
   - Flag **shallow pass-through modules** (thin wrappers adding indirection without hiding complexity or encapsulating change).
   - Detect **synchronous Manager-to-Manager coupling** or **closed-layer skips** (e.g., `clients -> resources`, `engines -> clients`).
   - Identify **unencapsulated change drivers** where a single volatility leaks across multiple layers or files.
3. **Write Ephemeral CSP-Safe Report (Zero Prompt Bloat):**
   - Optional AST graph check: if `graph.json` or `.graphify/graph.json` exists, run `agent-studio graphify --json` (hub/coupling summary) and `agent-studio graphify --svg` to embed a CSP-safe inline `<svg>` call graph directly inside the HTML report (degrades silently with zero warnings when absent).
   - Write a self-contained report to `docs/mockups/volatility-audit-<YYYY-MM-DD>/mockup.html`.
   - For HTML reports, obey strict iframe CSP (`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`): use inline CSS and inline SVG churn/call-chain diagrams ONLY (zero external `<link>`, `<script>`, or network calls).
   - Keep persistent docs clean—do not dump raw multi-page analysis into `AGENTS.md` or system prompts.
4. **Immediate `/grill-me` Handoff:** Launch `/grill-me` (`ask_human`) with 1–3 high-leverage refactoring questions grounded in the report, and promote approved structural decisions into an ADR (`skills/adr`) and board items.
