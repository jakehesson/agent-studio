import { sanitizeManagedMarkdownField } from "../compiler/shared.js";
import type { TeamManifest } from "../schema/team.js";
import type { DetectedRepoInfo } from "./detect.js";
import { formatGlossarySummaryMeta } from "./glossary.js";
import { resolveSkillPackSkills, type SkillPackId } from "./presets.js";

export interface SkillTemplate {
  id: string;
  relDir: string;
  content: string;
}

const INVARIANT_SEVERITY_ORDER: Record<"P0" | "P1" | "P2", number> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function tableCell(val: string): string {
  return sanitizeManagedMarkdownField(val, { tableCell: true });
}

function codeCell(val: string): string {
  return `\`${sanitizeManagedMarkdownField(val, { inlineCode: true, tableCell: true })}\``;
}

function formatSkillFrontmatter(opts: {
  name: string;
  description: string;
  argumentHint?: string;
  disableModelInvocation?: boolean;
}): string[] {
  const lines = [
    "---",
    `name: ${opts.name}`,
    `description: ${opts.description}`,
  ];
  if (opts.argumentHint) {
    lines.push(`argument-hint: ${JSON.stringify(opts.argumentHint)}`);
  }
  if (opts.disableModelInvocation) {
    lines.push("disable-model-invocation: true");
  }
  lines.push("---");
  return lines;
}

export function renderArchitectureReviewSkillTemplate(
  detected?: DetectedRepoInfo,
  manifest?: TeamManifest,
): string {
  const detectedArch = detected?.architecture;
  const profileArch = manifest?.architecture;
  const formatList = (items: string[] | undefined, fallback: string) =>
    items && items.length > 0 ? items.map((i) => `\`${i}\``).join(", ") : fallback;

  const lines: string[] = [
    ...formatSkillFrontmatter({
      name: "architecture-review",
      description:
        "Repository-specific architecture profile, module boundaries, state/concurrency contracts, invariants, and P0/P1/P2 conformance rubric.",
    }),
    "",
    "# Architecture Review Profile & Conformance Rubric",
    "",
    "<!-- architecture-research: pending -->",
    "> **Status:** PENDING DEEP RESEARCH — run `team-setup` to inspect the codebase, populate repo-specific invariants & failure modes, and remove this marker.",
    "",
    "## 1. Detected Architecture Pre-Scan",
    `- **Stack:** \`${detected?.stack ?? "generic"}\``,
    `- **Topology Hints:** ${formatList(detectedArch?.topologyHints, "_run team-setup to classify_")}`,
    `- **Frameworks:** ${formatList(detectedArch?.frameworks, "_none detected_")}`,
    `- **State Management:** ${formatList(detectedArch?.stateManagement, "_none detected_")}`,
    `- **Concurrency Signals:** ${formatList(detectedArch?.concurrencySignals, "_none detected_")}`,
    `- **API Boundaries:** ${formatList(detectedArch?.apiBoundaries, "_none detected_")}`,
    `- **Storage Signals:** ${formatList(detectedArch?.storageSignals, "_none detected_")}`,
    `- **Top-Level Directories:** ${formatList(detectedArch?.topLevelDirs, "_none_")}`,
    `- **Monorepo Workspaces:** ${formatList(detectedArch?.monorepoWorkspaces, "_none_")}`,
    `- **CI Workflows:** ${formatList(detectedArch?.ciWorkflows, "_none_")}`,
    "",
    "## 2. Architectural Style & Module Boundaries",
  ];

  if (profileArch) {
    const safePreset = sanitizeManagedMarkdownField(profileArch.preset, {
      inlineCode: true,
    });
    const safeStrategy = sanitizeManagedMarkdownField(
      profileArch.decompositionStrategy,
      { inlineCode: true },
    );
    const safeDefaultPolicy = sanitizeManagedMarkdownField(
      profileArch.defaultCallPolicy,
      { inlineCode: true },
    );
    lines.push(
      `- **Declared Preset:** \`${safePreset}\` (decomposition strategy: \`${safeStrategy}\`, closedLayers: \`${profileArch.closedLayers}\`, callChainValidation: \`${profileArch.callChainValidation}\`, defaultCallPolicy: \`${safeDefaultPolicy}\`)`,
    );
    if (profileArch.summary) {
      lines.push(
        `- **Summary:** ${sanitizeManagedMarkdownField(profileArch.summary)}`,
      );
    }

    if (profileArch.layers.length > 0) {
      const sortedLayers = [...profileArch.layers].sort((a, b) => {
        if (a.isCrossCutting !== b.isCrossCutting) {
          return a.isCrossCutting ? 1 : -1;
        }
        const rankDiff = (a.rank ?? 50) - (b.rank ?? 50);
        return rankDiff !== 0 ? rankDiff : compareCodeUnits(a.id, b.id);
      });
      lines.push(
        "",
        "### Declared Layers",
        "| ID | Label | Role | Rank | Cross-Cutting | Path Patterns |",
        "| :--- | :--- | :--- | :--- | :--- | :--- |",
      );
      for (const layer of sortedLayers) {
        const rank = layer.rank !== undefined ? String(layer.rank) : "-";
        const patterns =
          layer.pathPatterns.length > 0
            ? layer.pathPatterns.map((p) => codeCell(p)).join(", ")
            : "_none_";
        lines.push(
          `| ${codeCell(layer.id)} | ${tableCell(layer.label)} | ${codeCell(layer.role)} | ${rank} | ${layer.isCrossCutting ? "yes" : "no"} | ${patterns} |`,
        );
      }
    }

    if (profileArch.callRules.length > 0) {
      const sortedRules = [...profileArch.callRules].sort((a, b) => {
        const fromCmp = compareCodeUnits(a.from, b.from);
        if (fromCmp !== 0) return fromCmp;
        const toCmp = compareCodeUnits(a.to, b.to);
        return toCmp !== 0 ? toCmp : compareCodeUnits(a.mode, b.mode);
      });
      lines.push(
        "",
        "### Call-Rule Matrix",
        "| From | To | Mode | Note |",
        "| :--- | :--- | :--- | :--- |",
      );
      for (const rule of sortedRules) {
        const note = rule.note ? tableCell(rule.note) : "-";
        lines.push(
          `| ${codeCell(rule.from)} | ${codeCell(rule.to)} | ${codeCell(rule.mode)} | ${note} |`,
        );
      }
    }

    if (profileArch.volatilityAxes.length > 0) {
      const sortedAxes = [...profileArch.volatilityAxes].sort((a, b) =>
        compareCodeUnits(a.id, b.id),
      );
      lines.push(
        "",
        "### Volatility Axes",
        "| ID | Name | Change Driver | Encapsulated By | Modules | Likelihood |",
        "| :--- | :--- | :--- | :--- | :--- | :--- |",
      );
      for (const axis of sortedAxes) {
        const mods =
          axis.encapsulatedModules.length > 0
            ? axis.encapsulatedModules.map((m) => codeCell(m)).join(", ")
            : "_none_";
        lines.push(
          `| ${codeCell(axis.id)} | ${tableCell(axis.name)} | ${tableCell(axis.changeDriver)} | ${codeCell(axis.encapsulatedByLayer)} | ${mods} | \`${axis.likelihood}\` |`,
        );
      }
    }

    if (profileArch.coreUseCases.length > 0) {
      const sortedUseCases = [...profileArch.coreUseCases].sort((a, b) =>
        compareCodeUnits(a.id, b.id),
      );
      lines.push("", "### Core Use Cases");
      for (const uc of sortedUseCases) {
        const id = sanitizeManagedMarkdownField(uc.id, { inlineCode: true });
        const name = sanitizeManagedMarkdownField(uc.name);
        const chain = uc.chain
          .map((s) => `\`${sanitizeManagedMarkdownField(s, { inlineCode: true })}\``)
          .join(" -> ");
        lines.push(`- **${name}** (\`${id}\`): ${chain}`);
      }
    }
  } else {
    lines.push(
      "- _TODO (`team-setup`):_ Document the primary architectural style (modular monolith, monorepo, microservices, layered/hexagonal, event-driven, full-stack).",
      "- _TODO (`team-setup`):_ Define allowed dependency directions and forbidden cross-layer imports.",
    );
  }

  lines.push(
    "",
    "## 3. State Management, Concurrency & Locking Contracts",
    "- _TODO (`team-setup`):_ Document canonical state owners, persistence/lock guarantees, transaction boundaries, and async backpressure/timeout contracts.",
    "",
    "## 4. Hard Repository Invariants & Lockstep Rules",
  );

  if (profileArch && profileArch.invariants.length > 0) {
    const sortedInvariants = [...profileArch.invariants].sort((a, b) => {
      const sevDiff =
        INVARIANT_SEVERITY_ORDER[a.severity] -
        INVARIANT_SEVERITY_ORDER[b.severity];
      return sevDiff !== 0 ? sevDiff : compareCodeUnits(a.id, b.id);
    });
    for (const inv of sortedInvariants) {
      const id = sanitizeManagedMarkdownField(inv.id, { inlineCode: true });
      const enf = sanitizeManagedMarkdownField(inv.enforcedBy, {
        inlineCode: true,
      });
      const rule = sanitizeManagedMarkdownField(inv.rule);
      lines.push(`- **[${inv.severity}]** \`${id}\` (\`${enf}\`): ${rule}`);
    }
  } else {
    lines.push(
      "- _TODO (`team-setup`):_ List non-negotiable invariants (e.g. schema compatibility, version lockstep, generated-file rules, auth/containment boundaries).",
    );
  }

  lines.push(
    "",
    "## 5. Known Failure Modes & P0/P1/P2 Architectural Rubric",
    "- **[P0 Blocker]:** Violated hard invariants, broken trust boundaries, race conditions/stale locks, or forbidden cross-layer coupling.",
    "- **[P1 Required]:** Missing error/timeout handling at boundaries, schema/contract drift, or unguarded state mutations.",
    "- **[P2 Advisory]:** Non-blocking module cohesion, naming, or maintainability improvements.",
  );

  if (
    profileArch &&
    (profileArch.fitnessFunctions || profileArch.runtimeVerification?.appmap)
  ) {
    lines.push("", "## 6. Fitness Functions & Runtime Verification");
    if (profileArch.fitnessFunctions) {
      const ff = profileArch.fitnessFunctions;
      const linter = sanitizeManagedMarkdownField(ff.linter, {
        inlineCode: true,
      });
      const mode = sanitizeManagedMarkdownField(ff.mode, { inlineCode: true });
      const cmd = ff.command
        ? sanitizeManagedMarkdownField(ff.command, { inlineCode: true })
        : undefined;
      const baseline = ff.baselineFile
        ? sanitizeManagedMarkdownField(ff.baselineFile, { inlineCode: true })
        : undefined;
      const checkpoint = ff.wireIntoCheckpoint
        ? sanitizeManagedMarkdownField(ff.wireIntoCheckpoint, {
            inlineCode: true,
          })
        : undefined;
      lines.push(
        `- **Static Fitness Linter:** \`${linter}\` (mode: \`${mode}\`${cmd ? `, command: \`${cmd}\`` : ""}${baseline ? `, baseline: \`${baseline}\`` : ""}${checkpoint ? `, checkpoint: \`${checkpoint}\`` : ""})`,
      );
    }
    if (profileArch.runtimeVerification?.appmap) {
      const am = profileArch.runtimeVerification.appmap;
      const amMode = sanitizeManagedMarkdownField(am.mode, { inlineCode: true });
      const cfg = sanitizeManagedMarkdownField(am.configPath, {
        inlineCode: true,
      });
      const gold = sanitizeManagedMarkdownField(am.goldTracesDir, {
        inlineCode: true,
      });
      const skills = am.skills
        .map((s) => `\`${sanitizeManagedMarkdownField(s, { inlineCode: true })}\``)
        .join(", ");
      lines.push(
        `- **AppMap Runtime Verification:** enabled=\`${am.enabled}\`, mode=\`${amMode}\`, config=\`${cfg}\`, goldTraces=\`${gold}\`, skills=${skills || "_none_"}`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function renderAdrSkillTemplate(manifest?: TeamManifest): string {
  const adrDir = sanitizeManagedMarkdownField(
    manifest?.process?.adr?.directory ?? "docs/adr",
    { inlineCode: true },
  );
  const requiredTiers =
    manifest?.process?.adr?.requireForRigorTiers?.join(", ") || "architectural";

  return [
    ...formatSkillFrontmatter({
      name: "adr",
      description:
        "Author and verify Architecture Decision Records (MADR-inspired) in docs/adr/NNNN-<slug>.md with status lifecycle and reverse consistency checks.",
    }),
    "",
    "# Architecture Decision Records (`skills/adr`)",
    "",
    "## When Required (Tiered Rigor)",
    `- **Required Tiers:** \`${requiredTiers}\` (optional for \`standard\`; skipped for \`trivial\`).`,
    `- **Canonical Path:** \`${adrDir}/NNNN-<slug>.md\` (zero-padded 4-digit sequence, kebab-case slug, e.g. \`${adrDir}/0001-closed-layer-boundaries.md\`).`,
    "",
    "## Status Lifecycle",
    "- **Allowed Statuses:** `Proposed | Accepted | Deprecated | Superseded`.",
    "- **`Proposed`** — Drafted during `design` before implementation approval.",
    "- **`Accepted`** — Approved and active architectural contract.",
    "- **`Deprecated`** — No longer recommended for new work; retained for historical context.",
    "- **`Superseded`** — Replaced by a newer ADR (must link `Superseded by: ADR-NNNN` and set `Supersedes: ADR-MMMM` on the new record).",
    "- Never delete or silently rewrite `Accepted` ADRs; evolve via superseding records.",
    "",
    "## Required MADR-Inspired Sections",
    "1. **Header Metadata:** `Status`, `Date`, `Deciders`, `Rigor Tier`, `Supersedes / Superseded by`.",
    "2. **Context:** Problem forces, constraints, and references to active specs or board items.",
    "3. **Decision:** Chosen architectural option and clear rationale.",
    "4. **Layer & Volatility Impact:** Affected layers, call-rule edges (`allowed | async | events | forbidden`), and volatility axes from `skills/architecture-review/SKILL.md`.",
    "5. **Consequences:** Positive outcomes, negative trade-offs, migration/rollback plan, and invariant enforcement.",
    "6. **Alternatives Considered:** Rejected options and why they were not chosen.",
    "",
    "## Reverse Consistency Check",
    `- During \`code-review\` and \`reverse-verify\`, verify the git diff honors every \`Accepted\` ADR in \`${adrDir}/\`.`,
    "- Flag undocumented boundary deviations or un-updated ADR statuses as `[P1 Required]` (or `[P0 Blocker]` if a hard invariant is violated).",
    "",
  ].join("\n");
}

export function renderVolatilityAuditSkillTemplate(
  manifest?: TeamManifest,
): string {
  const primaryMockupDir = sanitizeManagedMarkdownField(
    manifest?.project.mockupsDirs?.[0] ?? "docs/mockups",
    { inlineCode: true },
  );
  const adrDir = sanitizeManagedMarkdownField(
    manifest?.process?.adr?.directory ?? "docs/adr",
    { inlineCode: true },
  );
  const reportMode =
    manifest?.process?.volatilityAudit?.reportMode ?? "ephemeral-html";
  const outputTarget =
    reportMode === "markdown"
      ? "`.agent-studio/reports/volatility-audit-<YYYY-MM-DD>.md`"
      : `\`${primaryMockupDir}/volatility-audit-<YYYY-MM-DD>/mockup.html\``;
  const glossaryMeta = formatGlossarySummaryMeta(
    manifest?.architecture?.glossary,
  );
  const glossaryReadStep = glossaryMeta
    ? `, plus \`${glossaryMeta.safePath}\` (staying \`<= ${glossaryMeta.maxBytes} B\`)`
    : "";
  const glossaryGrillBullet = glossaryMeta
    ? [
        `- **Inline Glossary Upkeep:** When naming a deepened module or sharpening a fuzzy domain term, update \`${glossaryMeta.safePath}\` inline while staying \`<= ${glossaryMeta.maxBytes} B\`.`,
      ]
    : [];

  return [
    ...formatSkillFrontmatter({
      name: "volatility-audit",
      description:
        "Opt-in IDesign volatility-based decomposition & call-chain review combined with git-churn-targeted deep-module audit, outputting a CSP-safe ephemeral HTML report before /grill-me handoff.",
      disableModelInvocation: true,
    }),
    "",
    "# Volatility & Deep-Module Churn Audit (`/volatility-audit`)",
    "",
    "Combines **IDesign Volatility-Based Decomposition & Closed-Layer Call-Chain Audit** with **churn-targeted deep-module analysis** while strictly preserving automated unit/integration tests and the QA gate.",
    "",
    "## Mandatory Testing Invariant",
    "- **Never skip or remove unit/integration tests:** Reject anti-unit-test guidance across all layers (`idesign-tests-mandatory`). Refactoring candidates must retain or strengthen test coverage and pass the QA gate.",
    "",
    "## Audit Procedure",
    `1. **Bounded Git-Churn Hotspots & Prior Context:** Scope first (YAGNI): if the user named a subsystem/pain point, focus there; otherwise run \`git log --format=format: --name-only -n 100\` (never unbounded repo walks) to rank top churned files and co-changing modules. Read \`skills/architecture-review/SKILL.md\` and relevant \`Accepted\` ADRs in \`${adrDir}/\`${glossaryReadStep} before scanning.`,
    "2. **Deep-Module & Volatility Inspection (Fresh Context Preferred):** Spawn a fresh read-only subagent (or inspect hotspots cleanly without anchoring) to surface genuine architectural friction:",
    "   - **Deletion Test & Shallow Pass-Throughs:** Apply the deletion test (*would deleting this module concentrate complexity or merely relocate it?*) to flag thin wrappers whose interface is nearly as complex as their implementation.",
    "   - **Locality & Test-Surface Smells:** Flag pure functions extracted solely for unit testing where real bugs hide in callers (poor locality), interfaces that force tests past the seam, and premature single-adapter indirection (*one adapter = hypothetical seam, two = real*).",
    "   - **Volatility & Layer Violations:** Detect synchronous Manager-to-Manager coupling, closed-layer skips (e.g., `clients -> resources`, `engines -> clients`), and unencapsulated change drivers leaking across layers.",
    "   - **ADR Conflict Filter:** Do not re-litigate `Accepted` ADRs unless concrete friction justifies reopening; when surfacing a conflicting candidate, add an explicit callout (*\"Contradicts ADR-NNNN — worth reopening because…\"*).",
    "3. **Write Ephemeral CSP-Safe Visual Report (Zero Prompt Bloat):**",
    "   - Optional AST graph check: if `graph.json` or `.graphify/graph.json` exists, run `agent-studio graphify --json` (hub/coupling summary) and `agent-studio graphify --svg` to embed a CSP-safe inline `<svg>` call graph directly inside the HTML report (degrades silently with zero warnings when absent).",
    `   - Write a self-contained report to ${outputTarget}.`,
    "   - For HTML reports, obey strict iframe CSP (`default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`): use inline CSS and inline `<svg>` ONLY (zero external `<link>`, `<script>`, Tailwind/Mermaid CDN URLs, or network calls).",
    "   - Render one compact card per candidate (**Files**, 1-sentence **Problem**, 1-sentence **Solution**, short **Wins** `<= 6` words each, **Strength** badge `Strong | Worth exploring | Speculative`, optional **ADR conflict** callout) plus a **Top Recommendation** summary and side-by-side **Before / After inline `<svg>`** diagrams (choose the sharpest visual per candidate: *mass diagram* for interface vs. implementation depth, *layered cross-section* for thin pass-through stacks, or *call-graph collapse*).",
    "   - Keep persistent docs clean—do not dump raw multi-page analysis into `AGENTS.md` or system prompts.",
    "4. **Immediate `/grill-me` Handoff (`ask_human` with `mockupId`):**",
    "   - Present candidate selection and grilling via `ask_human` (pass `mockupId: \"volatility-audit-<YYYY-MM-DD>\"` and `timeoutSeconds: 600` with chunked re-attach when rendering HTML in the Mockups tab), asking 1–3 high-leverage questions grounded in the report.",
    `   - **Approved Refactors:** Promote approved structural decisions into an ADR (\`skills/adr\`) when \`architectural\` and file concrete work via \`board { op: "add" }\`. For high-impact \`architectural\` deepenings, optionally run 2 parallel read-only design-it-twice interface proposals before locking contracts.`,
    `   - **Rejection-Triggered ADRs:** When the user rejects a candidate for a durable, load-bearing constraint (not an ephemeral \"not right now\"), offer to record a short \`Accepted\` ADR in \`${adrDir}/\` so future audits do not re-suggest it.`,
    ...glossaryGrillBullet,
    "",
  ].join("\n");
}

export function renderArchitectureSpecSkillTemplate(
  manifest?: TeamManifest,
): string {
  const policy = manifest?.process?.ceremonyPolicy;
  const defaultTier = policy?.defaultTier ?? "standard";
  const skipInterview = policy?.skipInterviewWhenSpecExists ?? true;
  const intentOnly = policy?.intentLevelPlansOnly ?? true;
  const adrDir = sanitizeManagedMarkdownField(
    manifest?.process?.adr?.directory ?? "docs/adr",
    { inlineCode: true },
  );
  const glossaryMeta = formatGlossarySummaryMeta(manifest?.architecture?.glossary);
  const glossaryLines: string[] = [];
  if (glossaryMeta) {
    glossaryLines.push(
      `8. **Domain Glossary (\`${glossaryMeta.safePath}\`):** Consult canonical domain terms on-demand during \`design\` and keep \`${glossaryMeta.safePath}\` concise (\`<= ${glossaryMeta.maxBytes} B\`).`,
    );
  }

  return [
    ...formatSkillFrontmatter({
      name: "architecture-spec",
      description:
        "Author concise, implementation-ready technical specifications, data contracts, test seams, and verification criteria before engineering work.",
    }),
    "",
    "# Architecture Specification Skill",
    "",
    "## Tiered Ceremony & Spec-Exists Bypass",
    `- **Default Rigor Tier:** \`${defaultTier}\` (\`trivial | standard | architectural\`).`,
    "- **`trivial`:** Skip formal spec; record a brief intent note and proceed to `dev` + smoke QA gate.",
    "- **`standard`:** Author a concise intent-level spec before `dev`; code review + QA gate required.",
    `- **\`architectural\`:** Full spec PLUS an ADR in \`${adrDir}/NNNN-<slug>.md\` (\`skills/adr\`) required before \`dev\`.`,
    `- **Spec-Exists Bypass (\`skipInterviewWhenSpecExists: ${skipInterview}\`):** When an approved spec or \`Accepted\` ADR already covers the item, skip redundant discovery interviews and validate only deltas/edge cases.`,
    "- **Zero-Interview Post-Discussion Synthesis:** When invoked immediately after `/grill-me`, `/wayfinder`, or a resolved design discussion, **do not re-interview the user**—synthesize directly from conversation context and verified repo code, confirming only the proposed **Test Seams** via one quick `ask_human` check if not yet agreed.",
    `- **Intent-Level Plans Only (\`intentLevelPlansOnly: ${intentOnly}\`):** Specify contracts, schemas, layer boundaries, exclusive file ownership, and acceptance criteria—avoid speculative verbatim implementation dumps. Exception: inline trimmed, decision-dense snippets (state machines, Zod schemas, reducers, wire type shapes) when prose would be less precise.`,
    "",
    "## When to Use",
    "Use before implementing cross-cutting features, schema changes, protocol updates, or multi-module refactors (`design` stage), or immediately after `/grill-me` / `/wayfinder` to lock decisions into `docs/specs/<slug>.md`.",
    "",
    "## Spec Structure",
    "1. **Goal, Non-Goals & Rigor Tier:** Define concrete problem scope, explicit non-goals, and linked ADR (if `architectural`). Avoid bloated repetitive user-story lists; prefer crisp outcomes and acceptance criteria.",
    "2. **Layer & Call-Chain Alignment:** Verify affected modules and call edges against `skills/architecture-review/SKILL.md`.",
    "3. **Contracts & Schemas:** Document exact types, file formats, endpoints, or CLI flags.",
    "4. **Edge Cases & Failure Modes:** Call out concurrency, atomic locking, backwards compatibility, error handling, and security/containment rules.",
    "5. **Exclusive File Ownership:** Identify clean, non-overlapping file/module scopes so parallel engineers never collide.",
    "6. **Test Seams & Prior Art:** Identify the fewest, highest-level existing test seams (ideal = 1; test external behavior through the interface rather than brittle internal mocks) and cite concrete prior-art test files/patterns in the repo.",
    "7. **Verification Checklist:** List concrete automated tests and checkpoints (`CP0`, `CP1`, ...) that QA must verify.",
    ...glossaryLines,
    "",
  ].join("\n");
}

export function renderWayfinderSkillTemplate(): string {
  return [
    ...formatSkillFrontmatter({
      name: "wayfinder",
      description:
        "Opt-in multi-session discovery map for large, ambiguous initiatives (fog of war) — tracks decisions, research, prototypes, and grilling frontiers locally via docs/discovery/ and context_pool until ready for architecture-spec.",
      argumentHint: "[loose idea or docs/discovery/<slug>-map.md]",
      disableModelInvocation: true,
    }),
    "",
    "# Wayfinder — Multi-Session Discovery Map (`/wayfinder`)",
    "",
    "Use `/wayfinder [loose idea or map path]` **only** when an initiative is too large or ambiguous for a single `/grill-me` session and downstream questions are still hidden in **fog of war**.",
    "",
    "## Core Principles",
    "1. **Plan Decisions, Don't Implement:** Wayfinder resolves open architectural/product decisions until the route to the destination is clear; it does **not** ship production code. Once the frontier and fog are clear, hand off cleanly to `skills/architecture-spec` (zero-interview synthesis) and `board { op: \"add\" }`.",
    "2. **Bailout When There Is No Fog:** If initial breadth-first `/grill-me` shows the work fits comfortably in one session with clear scope, **do not create a map**—proceed directly to `/grill-me` or `skills/architecture-spec`.",
    "3. **Local-First, Zero-Bloat Storage (No External Tracker or Throwaway Git Branches):**",
    "   - Store the canonical map at `docs/discovery/<slug>-map.md` (and detailed decision notes at `docs/discovery/<slug>/<id>-<topic>.md` when needed), optionally mirroring a compact index via `context_pool { op: \"put\", kind: \"architecture_note\", ... }`.",
    "   - **Never** push unmerged `research/*` git branches and **never** force pure discovery questions through QA-gated `board.json` `test -> done` transitions.",
    "   - **Never** auto-inject `docs/discovery/` files into `AGENTS.md` or routine agent system prompts—load only the low-res map on demand and zoom into linked decision notes only when relevant.",
    "4. **Refer by Name:** Always reference maps and decision tickets by human-readable title + ID (e.g., `Auth Session Model (D-02)`) in narration and `ask_human` prompts—never opaque walls of bare IDs.",
    "5. **Mandatory `ask_human` Contract:** Route all HITL questions and confirmations through Agent Studio's `ask_human` MCP override (never native ask tools or plain-text yes/no prompts).",
    "",
    "## Map Layout (`docs/discovery/<slug>-map.md`)",
    "Keep the map compact so every fresh session orients cheaply:",
    "- **`## Destination`:** 1–2 lines defining what reaching the end of discovery produces (e.g., locked spec + ADR + sprint breakdown). Fixes scope.",
    "- **`## Notes`:** Domain constraints, standing skills/invariants to consult, and key workspace references.",
    "- **`## Decisions So Far`:** One-line gist + clickable link per resolved decision (`- [Title (D-01)](./<slug>/D-01-topic.md): <one-line answer>`). Single source of truth—never duplicate full detail in the map.",
    "- **`## Active Decision Frontier`:** Open decision tickets with ID, Title, Type (`research | prototype | grilling | task`), `Blocked by`, and status (`open | claimed`). A ticket is on the **frontier** when all blockers are resolved.",
    "- **`## Not Yet Specified` (Fog of War):** Coarse in-scope areas that cannot yet be phrased as sharp questions because they depend on open decisions. Do not pre-slice fog prematurely; graduate patches into sharp tickets only once upstream answers clear them.",
    "- **`## Out of Scope`:** Work explicitly ruled beyond the destination (plus any mis-scoped ticket closed with a 1-line rationale). Never graduates and never appears in `Decisions So Far`.",
    "",
    "## Decision Ticket Types",
    "- **`research` (AFK):** Spawn a read-only `research` subagent (`fast`/`balanced` tier) to inspect repo code, configs, or docs and publish findings to `context_pool` / `docs/discovery/<slug>/D-NN-*.md`. Usually blocks a downstream `grilling` ticket.",
    "- **`prototype` (HITL):** Delegate to `ux-designer` to publish a CSP-safe `docs/mockups/<slug>/mockup.html` and iterate via `ask_human({ mockupId })` (`timeoutSeconds: 600` with chunked re-attach). Link the mockup path on resolution.",
    "- **`grilling` (HITL):** Run `/grill-me` via `ask_human` (1–3 opinionated questions per turn). The agent never answers HITL decisions on the user's behalf.",
    "- **`task` (HITL or AFK):** Non-deliverable prerequisite required strictly to unblock a decision (e.g., inspect a sample payload or verify an external API capability).",
    "",
    "## Two Modes",
    "### Mode A — Chart the Map (Loose Idea)",
    "1. Run breadth-first `/grill-me` via `ask_human` to lock **Destination** first, then fan out across open unknowns without going deep on any one branch.",
    "2. If no fog remains, stop and pivot directly to `skills/architecture-spec`.",
    "3. Write `docs/discovery/<slug>-map.md` with sharp initial tickets + `Blocked by` edges and coarse fog in `Not Yet Specified`.",
    "4. Optionally fire parallel read-only AFK `research` subagents for unblocked `research` tickets; then stop (charting is one session's work).",
    "",
    "### Mode B — Work the Frontier (Existing Map)",
    "1. Load only the low-res map (`docs/discovery/<slug>-map.md`) and identify the next unblocked frontier ticket (or the ticket named by the user).",
    "2. Zoom on demand into linked `Decisions So Far` notes or `context_pool` entries needed for that ticket.",
    "3. Resolve the ticket according to its type (`research`, `prototype`, `grilling`, `task`).",
    "4. Record full findings/rationale in `docs/discovery/<slug>/D-NN-<topic>.md` (and `context_pool` if reusable), add a 1-line gist to `Decisions So Far`, remove it from `Active Decision Frontier`, graduate newly sharpened fog into fresh tickets, and move any out-of-scope discoveries to `Out of Scope`.",
    "5. Pause after resolving a HITL decision (or whenever approaching the **45% warn / 55% handoff** context threshold) so the next session starts clean at 0% context. When `Active Decision Frontier` and `Not Yet Specified` are both empty, offer zero-interview synthesis into `skills/architecture-spec` via `ask_human`.",
    "",
  ].join("\n");
}

export function renderCodeReviewSkillTemplate(
  manifest?: TeamManifest,
): string {
  const adrDir = sanitizeManagedMarkdownField(
    manifest?.process?.adr?.directory ?? "docs/adr",
    { inlineCode: true },
  );
  const reverseCheck =
    manifest?.process?.ceremonyPolicy?.reverseConsistencyCheck ?? true;
  const fitnessMode = manifest?.architecture?.fitnessFunctions?.mode ?? "off";
  const fitnessLinter =
    manifest?.architecture?.fitnessFunctions?.linter ?? "auto";
  const glossaryMeta = formatGlossarySummaryMeta(manifest?.architecture?.glossary);
  const glossaryReviewLines: string[] = [];
  if (glossaryMeta) {
    glossaryReviewLines.push(
      `   - **Domain Glossary Parity (\`${glossaryMeta.safePath}\`):** Consult \`${glossaryMeta.safePath}\` on-demand to flag deprecated/conflicting domain aliases and verify it stays \`<= ${glossaryMeta.maxBytes} B\`.`,
    );
  }

  return [
    ...formatSkillFrontmatter({
      name: "code-review",
      description:
        "Universal 5-pillar code review rubric covering syntax/types, security, architecture conformance, performance/concurrency, and test coverage before QA gate sign-off.",
    }),
    "",
    "# Code Review Skill (5-Pillar Rubric)",
    "",
    "## Read-Only Containment & Output Discipline",
    "- Perform reviews strictly read-only: start with `git diff --stat` and scoped `git diff -- <path>`, cap typecheck/lint/test stdout (`--quiet`, `2>&1 | Select-Object -Last 60`, `2>&1 | tail -n 60`), and reuse prior command/read outputs instead of repeating identical diffs or checks.",
    "- Never modify repository source files, tests, docs, or `pipeline/board.json` directly.",
    "",
    "## Five Review Pillars",
    "1. **Syntax, Types & Correctness:** Type soundness, null/undefined handling, exhaustiveness, schema/contract alignment, dead code, and error propagation.",
    "2. **Security & Trust Boundaries:** Injection (SQL/shell/HTML/XSS), path traversal and symlink escape, authn/authz enforcement, secret exposure, input bounds/payload caps, and unsafe deserialization.",
    "3. **Architecture Conformance, Fitness & ADR Parity:**",
    "   - Enforce declared layer call rules (`allowed | async | events | forbidden`), closed-layer boundaries, and `P0/P1/P2` invariants in `skills/architecture-review/SKILL.md`.",
    `   - Verify static fitness linter status (\`linter: ${sanitizeManagedMarkdownField(fitnessLinter, { inlineCode: true })}\`, \`mode: ${sanitizeManagedMarkdownField(fitnessMode, { inlineCode: true })}\`; treat \`warn\` + \`baselineFile\` violations as advisory regressions to flag without blocking legacy debt unless new violations appear, and \`error\` violations as blockers).`,
    `   - Check ADR compliance in \`${adrDir}/NNNN-<slug>.md\` (\`Proposed | Accepted | Deprecated | Superseded\`) for \`architectural\`-tier changes.`,
    `   - **Reverse Consistency Check (\`reverseConsistencyCheck: ${reverseCheck}\`):** Cross-check the implementation diff back against the active Architect spec and \`Accepted\` ADRs to catch silent contract drift or unapproved dependencies.`,
    ...glossaryReviewLines,
    "4. **Performance, Resource & Concurrency Safety:** Algorithmic complexity, N+1 queries, unbounded loops/buffers, race conditions, lock acquisition/release (`finally` cleanup), async timeouts/backpressure, and resource/memory leaks.",
    "5. **Test Coverage & Edge Cases:** Happy path plus failure/boundary tests, regression coverage for bug fixes, deterministic mocks/temp isolation, and no skipped or relaxed assertions.",
    "",
    "## Finding Classification",
    "- **`[P0 Blocker]`** — Security flaw, data corruption, crash, race condition, or violated hard invariant (must return `test -> dev`; file bug via `board { op: \"add\", type: \"bug\" }`).",
    "- **`[P1 Required]`** — Missing test coverage for core logic, broken boundary/error handling, architectural/ADR violation, reverse-consistency drift, or significant perf regression (must resolve before QA gate).",
    "- **`[P2 Advisory]`** — Non-blocking clarity, naming, or minor refactor suggestions.",
    "",
    "## Board Handoff",
    "- Post a structured review summary (`CODE REVIEW PASS` or `CODE REVIEW CHANGES REQUESTED` with `file:line` citations) via `board { op: \"note\" }`.",
    "- On `CODE REVIEW CHANGES REQUESTED` with blockers, file bugs and transition the item back to `dev`; on `CODE REVIEW PASS`, clear for `qa-validator`.",
    "",
    "## Anti-Rationalization Table",
    "| Excuse | Required Rule |",
    "| :--- | :--- |",
    '| "It\'s a small change, tests aren\'t needed" | Require boundary and failure-path test coverage for changed logic (`[P1 Required]`); never accept skipped or relaxed assertions. |',
    '| "Swallowing the error keeps it resilient" | Flag silent `catch {}` or unlogged fallbacks; propagate, surface typed errors, or handle expected codes (e.g. `ENOENT`) explicitly. |',
    '| "We might need this abstraction later" | Reject speculative wrappers, dead flags, and unrelated drive-by refactors; keep diffs minimal and strictly scoped. |',
    '| "Mocks pass, so the integration works" | Verify mock shapes match real schemas/contracts and check edge/error paths that mocks can hide. |',
    "",
  ].join("\n");
}

export function renderTeamSetupSkillTemplate(options?: {
  includeMethodology?: boolean;
  manifest?: TeamManifest;
}): string {
  const includeMethodology = options?.includeMethodology !== false;

  const lines = [
    ...formatSkillFrontmatter({
      name: "team-setup",
      description:
        "Onboard, upgrade, or re-evaluate any brownfield, greenfield, multi-tool pipeline, or already-initialized repository for IDE-agnostic multi-agent orchestration (Antigravity, Claude Code, GitHub Copilot / VS Code) using agent-studio.",
      disableModelInvocation: true,
    }),
    "",
    "# Agent Studio Team Setup Skill",
    "",
    "## Purpose",
    "Guides the `team-setup` AI agent (or human developer) through safe, deterministic multi-IDE onboarding and existing-team re-evaluation for brownfield codebases, greenfield projects, and domain-specific multi-tool pipelines (3D/photogrammetry, IoT, media, data/ML).",
    "",
    "## Golden Rules",
    "1. **Canonical Source:** Edit ONLY `.agent-team/team.yaml`, `.agent-team/model-index.json`, `.agent-team/agents/*.md`, and `.agent-team/skills/*/SKILL.md`.",
    "2. **Never Hand-Edit Compiled Outputs:** Always run `agent-studio sync` to regenerate IDE adapters cleanly.",
    "3. **Preserve Existing Work:** `init` and `upgrade` never clobber an existing `pipeline/board.json`, and `sync` uses managed Markdown blocks and key-scoped JSON merges.",
    "4. **Verify Health:** Finish every setup or config change with `agent-studio doctor` and `agent-studio sync --check`.",
    "",
    "## Onboarding Mode, Tool/Modality Audit & Architecture Research",
    "1. **Select Mode (Step 1b):**",
    "   - **Re-evaluation / Audit Mode (`.agent-team/team.yaml` exists):** Audit existing `roster`, `orchestrator.handoffs`, `.agent-team/agents/*.md`, `workflow.checkpoints`, `.agent-team/model-index.json`, and active `pipeline/board.json` assignees against Steps 1c–1d; present a concrete keep/prune/add/update diff via `ask_human` before editing.",
    "   - **Brownfield (no `team.yaml`, 5+ source files):** Survey entry points, module boundaries, state stores, concurrency/locking primitives, and trust boundaries (delegate 5+ file surveys to a read-only `research` subagent); classify topology, lockstep rules, forbidden imports, and failure modes.",
    "   - **Greenfield (no `team.yaml`, empty or < 5 source files):** Skip the codebase survey and collect target architecture, inputs, outputs, invariants, and domain stack directly during the `ask_human` interview.",
    "2. **Audit External Tooling, Runtime & Modalities (Step 1d):** Before proposing a roster, inventory non-standard CLIs (e.g., Blender, FFmpeg, Meshroom/COLMAP), cloud REST APIs, MCP servers, local hardware constraints (e.g., GPU/VRAM), and required model modalities (multimodal vision QA vs. code generation vs. orchestration). Bind every specialist to explicit, verifiable tools.",
    "3. **Equip `code-reviewer` (Step 4b):** Populate `.agent-team/skills/architecture-review/SKILL.md` (clearing the `PENDING DEEP RESEARCH` / `<!-- architecture-research: pending -->` marker) and customize `.agent-team/agents/code-reviewer.md` with repo-specific review checks before running `agent-studio sync`.",
    "",
    "## Re-evaluation / Audit Mode (Existing Teams)",
    "1. **Skip `init` — Refresh Stock Templates First:** Run `agent-studio upgrade --dry-run` followed by `agent-studio upgrade` (plus `agent-studio upgrade --global` to refresh global `team-setup`). Existing `pipeline/board.json` and customized `.agent-team/*.md` files are preserved.",
    "2. **Gap-Diff Audit:** Compare current roles, checkpoints, model routing, and `.agent-team/agents/*.md` prompts against external tool/modality boundaries, domain QA thresholds, and required contract sections (**Inputs & Outputs**, **Tool Bindings**, **When Blocked / Fallbacks**). Ensure `code-reviewer`, `skills/code-review`, and `skills/architecture-review` exist.",
    "3. **Safe Role Pruning & Board Hygiene (Step 4d):** Before removing or renaming any role, check active `pipeline/board.json` items and reassign owners via the `agent-studio` MCP `board` tool (never hand-editing `pipeline/board.json`). Update `team.yaml` (`roster` + `orchestrator.handoffs`) and `model-index.json` in lockstep, remove orphaned `.agent-team/agents/<removed-role>.md` files, and run `agent-studio sync && agent-studio doctor`.",
    "",
    "## Evidence-Gated Role Sizing, Contracts & Domain QA Gates",
    "1. **Prune & Staff by Evidence:** Start from the core control plane (`orchestrator`, `code-reviewer`, `qa-validator`). Add specialists only for a distinct **tool boundary**, **model modality**, or **verification boundary**. Prune irrelevant default web roles (`ux-designer`, `frontend-engineer`, `backend-engineer`) and replace them with domain-native specialists.",
    "2. **Multimodal Routing:** Flag any specialist requiring vision/multimodal inspection in `.agent-team/model-index.json` and per-role `modelTier` / role overrides so it never falls back to a text-only tier.",
    "3. **Domain QA Checkpoints:** Extend `workflow.checkpoints` (`CP0`, `CP1`, etc.) beyond unit tests/linters to enforce domain and physical-world thresholds (e.g., metric scale tolerance, asset file-size caps, scene-graph-to-YAML entity parity).",
    "4. **Specialist Handoff Contracts & HITL Playbooks (Step 4c):** Every specialist prompt in `.agent-team/agents/*.md` must define:",
    "   - **Inputs & Outputs:** Exact filenames, formats, schemas, and units/coordinate systems.",
    "   - **Tool Bindings:** Authorized CLIs, cloud APIs, and MCP servers.",
    "   - **When Blocked / Fallbacks:** Concrete fallbacks and explicit `ask_human` pause conditions instead of fabricating geometry, measurements, or missing data.",
    "5. **Shared Pipeline Contracts:** For multi-artifact pipelines, author `.agent-team/skills/pipeline-contracts/SKILL.md`, register `\"skills/pipeline-contracts\"` in `.agent-team/team.yaml`, and reference it from `orchestrator` and `qa-validator`.",
    "",
  ];

  if (includeMethodology) {
    lines.push(
      "## Architecture & Process Preset Wizard + Brownfield Standards Discovery",
      "1. **Preset Selection Wizard (`ask_human`):** Offer the 6 Architecture presets (`idesign`, `clean-hexagonal`, `modular-monolith`, `layered`, `vertical-slice`, `custom`), 5 Process presets (`idesign-project-design`, `agile-scrum`, `shape-up`, `spec-lite`, `custom`), and default rigor tier (`trivial | standard | architectural`) via `ask_human`, then apply with `agent-studio methodology apply-preset --arch <id> --process <id> --sync` (or `--confirm` when overwriting custom rules).",
      "2. **Curated Brownfield Standards Discovery (`process.standardsDiscovery.discoveredStandards`):** Capture short, high-signal repo convention pointers (e.g. `docs/specs/*.md`, `docs/adr/`, error/lock patterns) rather than copying whole files into system prompts.",
      "3. **Fitness Linter & AppMap Confirmation:** Recommend stack-native static boundary linters (`dependency-cruiser`, `eslint-plugin-boundaries`, `import-linter`, `ArchUnit`, `NetArchTest` — starting in `warn` mode + `baselineFile` for brownfield repos) and optional AppMap runtime verification when `appmap.yml` or `appmap-*` skills are present.",
      "4. **Opt-In Domain Skill-Pack Presets (`ui-ux-pro-max`, `impeccable-ui-lint`, `graphify-ast`):** Inspect `detected.recommendedSkillPacks` (triggered by concrete UI/CSS/mockup or `graph.json`/multi-module signals) and confirm via `ask_human` before opting in (`agent-studio init --skill-packs <csv>` or appending `skills/<pack>` in `.agent-team/team.yaml` + `agent-studio sync`). Never bloat non-UI or small repos by default.",
    );
    const glossaryMeta = formatGlossarySummaryMeta(
      options?.manifest?.architecture?.glossary,
    );
    if (glossaryMeta) {
      lines.push(
        `5. **Optional Domain Glossary (\`${glossaryMeta.safePath}\`):** Scaffold and maintain via \`agent-studio methodology set --glossary-enabled true --scaffold-glossary --sync\` (keep \`<= ${glossaryMeta.maxBytes} B\`; consulted on-demand in \`design\` and review).`,
      );
    }
    lines.push("");
  }

  lines.push(
    "## Quick Commands",
    "> **CLI Fallback:** If `agent-studio` is not yet on `PATH`, the VS Code/Antigravity extension auto-shims it into `~/.agent-studio/bin` (or run `node ~/.agent-studio/bin/studio-cli.mjs ...`).",
    "- Global bootstrap (`team-setup` in all IDEs): `agent-studio init --global`",
    "- Project bootstrap: `agent-studio init --ides antigravity,claude-code,copilot-vscode --non-interactive`",
    "- Safely upgrade stock templates & configs: `agent-studio upgrade`",
    "- Inspect/update model routing: `agent-studio models show` / `agent-studio models set-policy prefer-fallback --sync`",
    "- Recompile after `.agent-team/` edits: `agent-studio sync`",
    "- CI / QA drift check: `agent-studio sync --check`",
    "- Diagnostics: `agent-studio doctor`",
    "- Launch Web Studio: `agent-studio serve --open`",
    "",
  );

  return lines.join("\n");
}

export function getDefaultSkills(
  detected?: DetectedRepoInfo,
  manifest?: TeamManifest,
  skillPacks?: readonly SkillPackId[],
): SkillTemplate[] {
  const skills: SkillTemplate[] = [
    {
      id: "agile-board-workflow",
      relDir: "skills/agile-board-workflow",
      content: [
        ...formatSkillFrontmatter({
          name: "agile-board-workflow",
          description:
            "Manage sprints, backlog items, bugs, and QA-gated lifecycle transitions via the agent-studio MCP server.",
        }),
        "",
        "# Agile Board Workflow",
        "",
        "## Core Invariants",
        "1. **Single Source of Truth:** Track all sprint work in `pipeline/board.json` exclusively through the `agent-studio` MCP (`board`, `testrun`, `projects`) or `agent-studio board ...` CLI.",
        "2. **Never Hand-Edit `board.json`:** Direct edits bypass atomic locking, audit notes, and QA gate enforcement (and are blocked by `PreToolUse` hooks).",
        "3. **Lifecycle Stages:** `ready -> design -> dev -> test -> done`.",
        "4. **QA Gate:** Moving an item `test -> done` is rejected by the MCP server unless a closed, passing `testrun` covers its required suite.",
        "",
        "## Standard Operations",
        "- Inspect sprint status: `board { op: \"status\" }`",
        "- Find next unblocked item: `board { op: \"next\" }`",
        "- Inspect item details: `board { op: \"show\", itemId: \"<ID>\" }`",
        "- Add work or bug: `board { op: \"add\", type: \"task|story|bug\", title: \"...\", role: \"...\", feature: \"<slug>\" }` (optional `feature` auto-upserts in `board.features` with deterministic color; optional `featureTitle`, `featureColor`, `featureSummary`)",
        "- **Work-item hierarchy (`parent_id`):** Pass `parentId` on `board { op: \"add\" }` to attach a Task/Bug/Spike under a parent Story (auto-inherits `parent.feature` when `feature` is omitted).\n  Use `board { op: \"link\", itemId: \"<ID>\", parentId: \"<PARENT_ID>\" }` to group/reparent existing Tasks/Bugs/Spikes under parent Stories (ADO PBI hierarchy; omit `parentId` or pass `--clear` in CLI to unlink).",
        "- Record progress note: `board { op: \"note\", itemId: \"<ID>\", text: \"...\" }`",
        "- Checkpoint context handoff: `board { op: \"handoff\", itemId: \"<ID>\", kind: \"fresh_context|task_split\", summary: \"...\", modifiedFiles: [...], remainingWork: [...], continuationBrief: \"...\" }`",
        "- Execute orchestrator split: `board { op: \"split\", itemId: \"<ID>\" }` (creates child tasks from `split_proposals` and sets `split_from`)",
        "- Transition state: `board { op: \"move\", itemId: \"<ID>\", state: \"design|dev|test|done\" }`",
        "- Manage features: `board { op: \"feature\", action: \"list|create|update|assign|unassign|archive\", feature: \"<slug>\" }` (`archive` preserves items)",
        "- Check release gate: `board { op: \"gate\" }`",
        "",
        "## Feature Swimlanes & Column Presets",
        "- **Tagging & Split Inheritance:** Pass a shared kebab-case `feature` slug on `board { op: \"add\" }` (or `board { op: \"feature\", action: \"create\" | \"assign\" }`) to group multi-item initiatives into Feature Swimlanes; `board { op: \"split\" }` inherits `parent.feature` automatically.",
        "- **Cross-Session Tracking:** Mutating ops (`add`, `move`, `note`, `owner`, `handoff`, `split`, `feature`) record `sessionId`/`ide` into the feature's `sessions[]` ring buffer (max 20) for Live Studio jump links in Swimlanes.",
        "- **Custom Column Presets (`workflow.boardColumns`):** Optionally define visual-only column presets (`defaultPreset`, `presets[]` with 1-level `children` groups or leaf `states`) in `.agent-team/team.yaml` without altering lifecycle states or the QA Gate.",
        "",
      ].join("\n"),
    },
    {
      id: "architecture-spec",
      relDir: "skills/architecture-spec",
      content: renderArchitectureSpecSkillTemplate(manifest),
    },
    {
      id: "adr",
      relDir: "skills/adr",
      content: renderAdrSkillTemplate(manifest),
    },
    {
      id: "ux-review",
      relDir: "skills/ux-review",
      content: [
        ...formatSkillFrontmatter({
          name: "ux-review",
          description:
            "Audit UI usability, layout/overflow integrity, accessibility (WCAG AA / Forced Colors), empty/error states, and responsive ergonomics across configured project viewports and scales alongside frontend implementation.",
        }),
        "",
        "# UX Review & Usability Engineering Skill",
        "",
        "## When to Use",
        "Use before and after UI changes to partner with `frontend-engineer` on usability, layout resilience, accessibility, and responsive ergonomics.",
        "",
        "## Usability & Layout Integrity Checklist",
        "1. **No Clipping or Scroll Traps:** Verify flex/grid children set `min-width: 0` / `min-height: 0` where needed, `100dvh` shells never clip sticky/bottom bars, and wide diagrams/tables scroll inside their own `role=\"region\" tabindex=\"0\"` container.",
        "2. **Visual Hierarchy & Clarity:** Primary actions are immediately distinguishable; typography enforces a `>= 11px` readable floor, active nav states use non-color indicators (`2px` accent border + `aria-current=\"page\"`), and badges/spacing remain scannable without clutter.",
        "3. **Complete UI States:** Every view provides clear loading, empty (with next-step CTA), error (with recovery action), and live/offline feedback states.",
        "4. **Accessibility (WCAG AA):** Sufficient color contrast, semantic `<nav>` + `<section>` landmarks (never pair `role=\"tabpanel\"` onto page views driven by `aria-current=\"page\"` nav links), non-disabled copy buttons (`data-copied=\"true\"` + live status announcement), logical Tab order with `:focus-visible` outlines, `@media (prefers-reduced-motion: reduce)`, and `@media (forced-colors: active)` legibility.",
        "5. **Configured Project Viewports & Scale Ergonomics:**",
        "   - Read `project.mockupViewports` in `.agent-team/team.yaml` (`selected`, `customPresets`, `defaultPreset`, `defaultScale`) and verify every configured form factor and scale.",
        "   - **Default Fallback:** If no viewports are configured or selected for the project, test at **1080p Desktop (`1920×1080`)**.",
        "   - Match ergonomics to the configured display targets: `100dvh`, `env(safe-area-inset-*)`, and `44px` `@media (pointer: coarse)` tap targets for touch/mobile/handheld form factors; `@media (horizontal-viewport-segments: 2)` when dual-pane foldable targets are configured; `@container` widget adaptation across panes.",
        "6. **Standalone Web vs. Embedded IDE Extension Scoping:**",
        "   - In **embedded IDE extension mode (`embed=1`)**, scope all views, sessions, sidebar items, and status bar counters strictly to the detected **host IDE** (`antigravity` or `copilot-vscode`) and **current workspace**, hiding cross-IDE and cross-project UI chrome (multi-project switcher, other-IDE filter pills, other-IDE Doctor cards/usage guides, and other-IDE Team definitions/skills).",
        "   - In **standalone Web Studio mode** (browser without `embed=1`), preserve full multi-IDE and multi-project switching across all registered workspaces.",
        "",
        "## Design Vocabulary (`critique`, `audit`, `polish`, `harden`, `quieter`) & WebPerf / A11y",
        "- **Review Modes:** Use **`critique`** (hierarchy, rhythm, affordance, user flow), **`audit`** (systematic `a11y` / responsive / state gaps), **`polish`** (spacing, alignment, micro-copy), **`harden`** (overflow, long labels, edge states, `forced-colors`), and **`quieter`** (restraint—strip decorative badges, competing borders, and visual noise).",
        "- **WebPerf & A11y (`a11y` / `webperf`):** Reserve explicit media dimensions/aspect-ratios to prevent **CLS**, gate heavy off-screen panels with `content-visibility: auto` + `contain-intrinsic-size`, enforce keyboard `:focus-visible` rings, and honor `prefers-reduced-motion: reduce`.",
        "",
        "## Anti-Rationalization Table",
        "| Excuse | Required Rule |",
        "| :--- | :--- |",
        '| "Looks fine in my browser window" | Test every viewport & scale configured in `project.mockupViewports` (defaulting to **1080p Desktop `1920×1080`** when unconfigured); never skip configured targets. |',
        '| "Tiny 9–10px label saves space" | Enforce the `>= 11px` floor; fix hierarchy or density with `quieter` restraint instead of shrinking text. |',
        '| "Color alone shows the active/error state" | Pair color with `2px` border, `aria-current="page"`, icon, or text label so color-blind & Forced Colors users see it. |',
        '| "Overflow is minor / only on long names" | `harden` flex/grid containers with `min-width: 0` and scrollable `role="region" tabindex="0"` wrappers—zero clipping. |',
        '| "Quick Google Fonts CDN link makes the mockup prettier" | Mockup iframes enforce strict CSP (`default-src \'none\'`); external links fail/block—use system font stacks & inline SVGs only. |',
        "",
        "## Mockup Delivery & 10-Minute Feedback Loop",
        "1. **Stub-First Live Drafting:** Before writing full HTML, immediately create a draft stub via `open_studio({ view: \"mockups\", mockupId: \"<slug>\", createStub: true, title: \"...\", summary: \"...\", agentId: \"ux-designer\" })` (or write a minimal `<!-- agent-studio:stub -->` file to `<mockupsDir>/<slug>/mockup.html`) so the draft appears in the Mockups gallery right away and the user can stay in Mockup Chat.",
        "2. **Stream Incremental Edits to the Mockups Feature:** Write incremental HTML updates to `<mockupsDir>/<slug>/mockup.html` (default: `docs/mockups/<slug>/mockup.html`, configured in `.agent-team/team.yaml` under `project.mockupsDirs`), removing `<!-- agent-studio:stub -->` and `data-agent-studio-stub=\"true\"` once real interactive HTML is written. Using a per-mockup subdirectory keeps each mockup's `FEEDBACK.md` isolated and lets Agent Studio's Mockups tab auto-discover it by folder name.",
        "3. **Include Configured Viewports, Studio-Hosted Controls & CSP-Safe Tokens:** Verify zero external CDN/Google Fonts `<link>` tags (strict iframe CSP: `default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'`)—use local/system font stacks and inline SVGs—keep `mockup.html` pure target UI by declaring all variant/theme/state switches via `open_studio({ view: \"mockups\", mockupId: \"<slug>\", controls: { ... } })` (consumed via `data-as-ctrl-<id>` / `agent-studio:controls` event) rather than embedding harness toolbars inside the mockup, and test across the project's configured `project.mockupViewports` presets and scale (defaulting to **1080p Desktop `1920×1080`** when unconfigured).",
        "4. **Wait Up to 10 Minutes for Human Feedback:** Immediately after writing the real interactive mockup, invoke `ask_human` with `mockupId: \"<slug>\"`, `agentId: \"ux-designer\"` (when acting as UX designer), and `timeoutSeconds: 600` (10 minutes):",
        "   - Name the mockup as shown in Agent Studio's **Mockups** tab and include any structured design trade-off questions (`questions[]`).",
        "   - Invite the user to leave notes either in the Mockups Session Chat / feedback panel (`CHAT.jsonl` / `FEEDBACK.md`) or in the `ask_human` reply (any pre-queued unread notes are delivered automatically without polling loops).",
        "   - **Chunked Re-Attach Loop:** `ask_human` returns a non-error `status: \"pending\"` checkpoint with `promptId` after `waitSeconds` (default `150s`) to stay safely under 3-minute MCP transport caps without closing the prompt. Whenever `status: \"pending\"` is returned, immediately call `ask_human({ promptId })` (omitting `questions`) to keep waiting until `status` is `\"answered\"`, `\"expired\"`, or `\"canceled\"`.",
        "5. **Incorporate Feedback & Iterate:** Never poll `FEEDBACK.md` in a loop while waiting on `ask_human`. Upon receiving a reply (or before wrapping up), check the delivered notes / read `<mockupsDir>/<slug>/FEEDBACK.md` once if needed, incorporate all feedback into `mockup.html`, and confirm approval before handing off to `architect` / `frontend-engineer`. If `ask_human` times out after 10 minutes with no reply, leave the mockup published in `docs/mockups/` and report the pending review status cleanly.",
        "",
        "## UX Sign-Off Procedure",
        "1. Record prioritized findings (P0 blocker / P1 polish / P2 nice-to-have) with exact viewport widths and actionable fixes.",
        "2. Partner with `frontend-engineer` to verify fixes cleanly without regressions.",
        "3. Post a concise UX sign-off note on the board item via MCP `board { op: \"note\" }`.",
        "",
      ].join("\n"),
    },
    {
      id: "code-review",
      relDir: "skills/code-review",
      content: renderCodeReviewSkillTemplate(manifest),
    },
    {
      id: "architecture-review",
      relDir: "skills/architecture-review",
      content: renderArchitectureReviewSkillTemplate(detected, manifest),
    },
    {
      id: "qa-validation",
      relDir: "skills/qa-validation",
      content: [
        ...formatSkillFrontmatter({
          name: "qa-validation",
          description:
            "Execute verification checkpoints, record formal testruns via agent-studio MCP, and enforce the test-to-done QA gate.",
        }),
        "",
        "# QA Validation Skill",
        "",
        "## Verification Sequence",
        "1. Review the item's acceptance criteria (`board { op: \"show\", itemId }`) and diff summary (`git diff --stat`) once—do not poll `board` repeatedly.",
        "2. Start a testrun via MCP: `testrun { op: \"start\", suite: \"smoke\", items: [\"<ID>\"] }`.",
        "3. Run every checkpoint command declared in `.agent-team/team.yaml` (`CP0`, `CP1`, ...) once with quiet/capped output (`--quiet`, `2>&1 | Select-Object -Last 60`, or `2>&1 | tail -n 60`). Never dump full passing stdout into context or notes; if a checkpoint fails, re-run only the failing test target to capture concise reproduction evidence (stop and file a bug instead of re-running the same failing suite blindly).",
        "4. **Version Lockstep Check (when releasing features or bug fixes):** Confirm `package.json`, `extension/package.json`, and `web/package.json` share the bumped SemVer version and that the packaged `extension/agent-studio-<version>.vsix` matches it.",
        "5. Record each checkpoint result: `testrun { op: \"record\", runId, checkpoint: \"CP0\", result: \"pass|fail\", note: \"...\" }`.",
        "6. Close the testrun: `testrun { op: \"close\", runId }`.",
        "7. On pass: move item `test -> done` (or notify `orchestrator`). On failure: file a bug with reproduction steps and move the item back to `dev`.",
        "",
        "## Anti-Rationalization Table",
        "| Excuse | Required Rule |",
        "| :--- | :--- |",
        '| "Looks fine visually / should pass" | Never certify without running declared checkpoints and observing actual command exit codes and output. |',
        '| "Only one unrelated test failed, skip it" | Every failing checkpoint blocks `test -> done`; capture concise repro evidence, file a bug, and return to `dev`. |',
        '| "I checked part of the diff earlier" | Verify all acceptance criteria against the final diff after the last edit—stale pre-edit runs do not count. |',
        '| "Reported pass in chat, no testrun needed" | Always `start`, `record` each checkpoint (`CP0`, `CP1`, ...), and `close` the formal MCP `testrun` before `test -> done`. |',
        "",
      ].join("\n"),
    },
    {
      id: "token-efficiency",
      relDir: "skills/token-efficiency",
      content: [
        ...formatSkillFrontmatter({
          name: "token-efficiency",
          description:
            "Core playbook for minimizing token and context usage across all agents: cheap orientation, targeted search/read commands (PowerShell & bash), delegation discipline, workspace quickref memory, and script hygiene.",
        }),
        "",
        "# Token & Context Efficiency Playbook (Core — All Agents)",
        "",
        "## 1. Orient Cheaply First",
        "- Read `AGENTS.md` and any workspace quickref skill (`*-quickref/SKILL.md`) before scanning directories.",
        "- Prefer a bounded directory listing over recursive tree dumps (always skip `node_modules/`, `dist/`, `.git/`, `__pycache__/`):",
        "  - **PowerShell:** `Get-ChildItem -Depth 2 -Name -Exclude node_modules,dist,.git`",
        "  - **Bash / POSIX:** `find . -maxdepth 3 -not -path '*/.*' -not -path './node_modules*' -not -path './dist*'`",
        "",
        "## 2. Targeted Search, Read & Shell Output Cheatsheet",
        "- Always locate line numbers first, then read only the targeted window (`StartLine` / `EndLine`):",
        "  - **Search (PowerShell):** `Select-String -Path src\\**\\*.ts -Pattern 'symbolName' | Select-Object -First 30`",
        "  - **Search (Bash / rg):** `rg -n 'symbolName' src/ | head -n 30`",
        "- **Cap shell, build, test & diff output** so stdout never floods context:",
        "  - Run targeted single-file or filtered tests while iterating (`npx vitest run path/to/file`, `node --test path/to/file.test.js`, `pytest -q tests/test_x.py`, `cargo test -q <filter>`, `go test ./... -run TestName`); run full suites once at handoff/QA.",
        "  - Use quiet/concise flags (`--quiet`, `-q`, `--silent`, `--reporter=dot`, `--logLevel warn`) and cap combined stdout+stderr while preserving exit codes:",
        "    - **PowerShell:** `<cmd> 2>&1 | Select-Object -Last 60; \"EXIT=$LASTEXITCODE\"`",
        "    - **Bash / POSIX:** `<cmd> 2>&1 | tail -n 60` (or redirect noisy logs to a scratch file and inspect only failing slices on non-zero exit)",
        "  - Start git reviews with `git diff --stat` before scoped `git diff -- <path>`.",
        "- Inspect large JSON keys without dumping payloads:",
        "  - **PowerShell:** `(Get-Content file.json -Raw | ConvertFrom-Json).PSObject.Properties.Name`",
        "  - **Bash / Node:** `node -e 'console.log(Object.keys(JSON.parse(require(\"fs\").readFileSync(\"file.json\",\"utf8\"))))'`",
        "- Never dump lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `Cargo.lock`), minified bundles, or full JSONL logs.",
        "- **Windows Daemons:** When launching a persistent background server from `run_command` on Windows, spawn via `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` (not `Start-Process`) so the shell's Windows Job Object does not terminate it on command exit.",
        "",
        "## 3. Delegation, Model-Tier & Batching Discipline",
        "- Batch independent read, search, and edit calls in parallel in a single turn; chain related shell steps with `;` or `&&`.",
        "- For broad surveys (5+ files or multi-session log mining), delegate to a scoped `fast`/`balanced` subagent with an explicit **word cap** and compact table/bullet output format.",
        "- **No reasoning tier on routine work:** Route read/search exploration, deterministic QA checkpoints, board/MCP triage, and mechanical shell/build tasks to `balanced` (`flash`/`sonnet`) or `fast` (`flash_lite`/`haiku`)—never let routine subagents inherit a Coordinator's `reasoning` model unless explicitly requested.",
        "- **Reuse verified read-only checks:** Pass verified diagnostic results forward into subsequent agent briefs rather than repeating identical read-only probes.",
        "",
        "## 4. Workspace Quickref Memory (`*-quickref/SKILL.md`)",
        "- Persist durable, non-obvious verified facts (working build/test commands, port numbers, architecture quirks, resolved root causes) as crisp one-liners.",
        "- Keep quickref files pruned under **8 KB** and **never store secrets, tokens, or personal credentials**.",
        "",
        "## 5. Minimal Edits & Script Hygiene",
        "- Use surgical, contiguous edits instead of rewriting whole files; do not re-read a file immediately after a clean edit unless verification fails.",
        "- Keep throwaway diagnostic scripts out of the repository (use temporary/scratch directories or extend existing reusable helpers).",
        "",
        "## 6. Zero Redundant Calls & Error-Churn Circuit Breaker",
        "- **Reuse session results:** Keep verified file slices, search hits, `git status`, and `board { op: \"status\" }` snapshots in working memory; never repeat an identical read, search, diff, or status check unless state actually changed.",
        "- **Reactive & blocking waits (zero polling):** Idle wall-clock time inside a blocking tool call or reactive subagent/task wait costs 0 tokens, whereas polling burns a full-context turn per check. Size command wait timeouts appropriately and stop calling tools while waiting on background tasks or subagents.",
        "- **Batch & silence `ask_human` waits:** Group related questions into a single `ask_human` `questions[]` call (keeps Q&A inside one Copilot Premium Request and avoids extra full-context turns). When `ask_human` checkpoints with `status: \"pending\"`, re-attach immediately via bare `ask_human({ promptId })` with **zero prose and zero side reads**—keeping output tokens near zero while the 150s slice refreshes the ~5-minute prompt cache.",
        "- **Avoid heavy-context cache cliffs:** Ask blocking human questions while context is lean (after batching non-blocked prep work); if context is already `>= 45–55%` before an async pause likely to exceed ~5 minutes (prompt-cache TTL), checkpoint via `board { op: \"handoff\", kind: \"fresh_context\" }` so resumption avoids an uncached full-transcript re-read.",
        "- **2-strike root-cause pause:** If any tool call, `edit_file` target match, MCP call, or shell command fails **twice** with the same error, STOP retrying blindly. Pause to inspect the exact root cause (surrounding 20 lines for edit whitespace/context, MCP schema arguments, shell quoting, or stderr) and change approach before a 3rd attempt. After 3 failed attempts on the same blocker, escalate or hand off cleanly.",
        "",
        "## 7. Context-Budget Handoff & Task-Splitting (`>= 55%` / `PreCompact`)",
        "- **Thresholds:** `45%` warn -> `55%` handoff (`15%` margin before `70%` Compact).",
        "- **Fresh-Context Handoff (`kind: \"fresh_context\"`):** When remaining work is cohesive and fits in one fresh Smart Zone (`<= 40%`), checkpoint verified state via `board { op: \"handoff\", ... }`, return `ITEM <ID> | HANDOFF_PENDING`, and stop so `orchestrator` dispatches a fresh subagent from `board { op: \"show\", itemId }`.",
        "- **Orchestrator Task-Split (`kind: \"task_split\"`):** When remaining work spans multiple modules/roles, attach `splitProposals` (exclusive file scopes + ACs) via `board { op: \"handoff\", kind: \"task_split\", ... }` and stop so `orchestrator` runs `board { op: \"split\", itemId }`.",
        "",
        "## 8. Shared Worker Context Pool & KV-Aligned Packs (`context_pool`)",
        "- **Read-first (`pack` / `get`):** Before scanning 3+ files or re-running builds/tests, fetch the shared KV-aligned digest via `context_pool { op: \"pack\", sprint, itemId, maxTokens: 4096 }` (or `op: \"get\"`).",
        "- **Publish verified artifacts (`put`):** Publish reusable file digests, symbol maps, architecture notes, and check results via `context_pool { op: \"put\", kind, key, summary, files[] }` so `files[]` receive automatic SHA-256 freshness hashing. **Never store secrets or credentials** and **never hand-edit `pipeline/context-pool.json`**.",
        "- **Warm-then-fanout (`1–2s`):** When a lead/priming call crosses the ~4,096-token implicit KV cache floor, wait `1–2s` before dispatching parallel specialist waves and place verbatim `packMarkdown` at the top of each brief ahead of item-unique instructions.",
        "- **Digest Shared Specs Before Fan-Out:** Before parallel worker fan-out over shared reference specs/CSS (e.g., `MASTER.md`, `views.css`), publish one reusable token/selector digest via `context_pool { op: \"put\" }` so N workers do not redundantly re-read large files.",
        "",
      ].join("\n"),
    },
    {
      id: "model-routing",
      relDir: "skills/model-routing",
      content: [
        ...formatSkillFrontmatter({
          name: "model-routing",
          description:
            "Select or reroute models using 10 ordered decision rules, expected_cost, smart-zone decomposition, 11 rerouting triggers, or structured routing JSON; or inspect and update Agent Studio's 3-layer Model Index (model-index.json) and host policies.",
        }),
        "",
        "# Model Routing & Agent-Readable Model Index Skill",
        "",
        "## 10 Ordered Decision Rules (Strict Precedence 1–10)",
        "1. **Enforce hard constraints first:** Eliminate candidates failing required capabilities, privacy/data-residency rules, `available === false` availability, safety boundaries, or context limits (treat `deprecated: true` as ineligible when non-deprecated candidates exist).",
        "2. **Keep reasoning-heavy work inside the validated smart zone:** Route complex reasoning tasks comfortably inside the model's empirically validated smart zone (`<= 40%` target; `55%` handoff / `70%` compact ceiling).",
        "3. **Decompose work exceeding the smart zone:** Partition tasks exceeding the best eligible model's smart zone into bounded subtasks with complete handoffs (`board { op: \"handoff\" }` / `board { op: \"split\" }`) rather than running in drift/red zone.",
        "4. **Select models using task-specific evidence:** Rank eligible candidates via `selectionPriority: [\"accuracy\", \"cost\", \"speed\"]` using verified catalog capability metadata and task-relevant benchmark evidence.",
        "5. **Reserve strongest model for high-leverage phases (No Reasoning on Routine Work):** Assign the strongest (`reasoning`) model strictly to planning, integration, architecture/UX/code review, or difficult exceptions. Never route predominantly read/search exploration, deterministic QA checkpoint execution (`qa-validator`), mechanical shell/build checks, or routine board/MCP workflow to `reasoning`—even via parent `inherit`—unless explicitly requested by the user or a rerouting trigger (e.g., 2x validation failure) fires.",
        "6. **Require validation before accepting worker output:** Gate every worker deliverable on an explicit validation check (typecheck, automated test, schema check, or review) before downstream integration or `test -> done`.",
        "7. **Minimize total expected cost including retries and review:**",
        "   `expected_cost = initial_cost + retry_probability * retry_cost + review_cost`",
        "8. **Return uncertainty explicitly:** Surface missing capability/benchmark metadata or ambiguous context bounds in `uncertainties` and set `confidence < 0.7`.",
        "9. **Re-route when execution conditions materially differ:** Re-evaluate only when one of the 11 rerouting triggers below fires.",
        "10. **Stop or escalate when no eligible model meets hard requirements:** Emit `decision.primary_model: null` with unmet constraints explained rather than guessing.",
        "",
        "## 11 Rerouting Triggers & Anti-Churn Rule",
        "1. Actual context usage exceeds estimate by **> +25%**.",
        "2. Execution enters **amber (`> 40%`–`55%` handoff) or red (`>= 70%` compact) zone**.",
        "3. A **required modality or tool** is discovered mid-task.",
        "4. Selected model becomes **unavailable / rate-limited / `available: false`**.",
        "5. Selected model **fails validation twice** on the same subtask.",
        "6. Repeated **tool-call or formatting/schema failures** occur.",
        "7. New **privacy or data-residency constraints** tighten eligibility.",
        "8. **Failure impact / blast radius increases** (auth, locks, migrations, trust boundaries).",
        "9. User **materially changes scope** or acceptance criteria.",
        "10. Orchestrator **cannot produce a complete handoff** (`handoff_policy.required_fields`).",
        "11. Catalog evidence becomes **stale or contradictory** (`catalog_warnings`).",
        "- **Anti-Churn Rule:** Do not re-run routing after every successful phase unless the next phase has materially different requirements.",
        "",
        "## Routing Decision JSON Output Contract",
        "```json",
        "{",
        '  "decision": {',
        '    "strategy": "single_model | planner_executor | coordinator_workers | specialist_pipeline | planner_workers_reviewer",',
        '    "primary_model": "model-id",',
        '    "confidence": 0.0,',
        '    "summary": "Short explanation of the routing decision"',
        "  },",
        '  "request_analysis": {',
        '    "task_categories": [],',
        '    "reasoning_complexity": "low | medium | high | frontier",',
        '    "failure_impact": "low | medium | high | critical",',
        '    "execution_pattern": "single-pass | iterative | parallelizable | sequential | coordinator-worker | planner-executor-reviewer",',
        '    "required_capabilities": [],',
        '    "hard_constraints": [],',
        '    "estimated_peak_tokens": 0,',
        '    "context_estimate_confidence": "low | medium | high"',
        "  },",
        '  "routing_plan": [',
        "    {",
        '      "phase": 1,',
        '      "name": "phase name",',
        '      "objective": "bounded objective",',
        '      "model": "model-id",',
        '      "model_role": "planner | coordinator | worker | specialist | integrator | reviewer",',
        '      "estimated_input_tokens": 0,',
        '      "estimated_output_tokens": 0,',
        '      "context_zone": "green | amber | red | unknown",',
        '      "required_tools": [],',
        '      "inputs": [],',
        '      "output_contract": "expected artifact or schema",',
        '      "validation": [],',
        '      "parallel_group": null',
        "    }",
        "  ],",
        '  "model_evidence": [',
        "    {",
        '      "model": "model-id",',
        '      "selected_for": [],',
        '      "supporting_evidence": [',
        "        {",
        '          "type": "internal_eval | independent_benchmark | routing_history | provider_benchmark | capability_metadata",',
        '          "name": "evidence name",',
        '          "value": "score or finding",',
        '          "relevance": "why this evidence predicts success"',
        "        }",
        "      ],",
        '      "limitations": []',
        "    }",
        "  ],",
        '  "rejected_candidates": [',
        "    {",
        '      "model": "model-id",',
        '      "reason": "hard constraint or material disadvantage"',
        "    }",
        "  ],",
        '  "fallbacks": [',
        "    {",
        '      "trigger": "condition",',
        '      "action": "routing change",',
        '      "model": "fallback-model-id"',
        "    }",
        "  ],",
        '  "handoff_policy": {',
        '    "create_handoffs": true,',
        '    "maximum_phase_tokens": 0,',
        '    "required_fields": [',
        '      "objective",',
        '      "completed_work",',
        '      "evidence",',
        '      "decisions",',
        '      "assumptions",',
        '      "unresolved_issues",',
        '      "artifacts",',
        '      "validation_results",',
        '      "next_steps"',
        "    ]",
        "  },",
        '  "validation_plan": [],',
        '  "uncertainties": [],',
        '  "catalog_warnings": []',
        "}",
        "```",
        "",
        "## Output & Anti-Fabrication Requirements",
        "- When producing a routing decision payload, output **valid raw JSON without Markdown fences** or surrounding commentary.",
        "- Populate `primary_model`, `routing_plan[].model`, `model_evidence[].model`, and `fallbacks[].model` strictly from observed catalog model IDs (`available !== false`); never select an unavailable model as primary or fallback.",
        "- Use `null` when a value is undetermined; never manufacture benchmark evidence, context limits, costs, availability, or capabilities.",
        "- Include only serious alternatives in `rejected_candidates`, cite benchmark `relevance` (not just benchmark names), and emit a bounded executable `routing_plan`.",
        "- Set `confidence < 0.7` when material capability or benchmark data is missing, record stale or conflicting catalog metadata in `catalog_warnings`, and state explicit uncertainties in `uncertainties`.",
        "- Never assign the same large context to multiple workers unless genuinely needed; worker count != decomposition; prefer a single bounded call whenever more reliable and economical.",
        "- If hard constraints are unsatisfied, set `decision.primary_model: null` with a clear explanation; decompose if it materially improves reliability/cost rather than running in red zone; require an approval or review gate before consequential or irreversible actions.",
        "",
        "## 3-Layer Model Index Architecture",
        "1. **Layer 0 (Built-in Seed):** Default role recommendations, portable tier bindings (`fast`, `balanced`, `reasoning`), and seed catalogs bundled in `agent-studio`.",
        "2. **Layer 1 (Global Overlay):** `~/.agent-studio/model-index.json` (respects `AGENT_STUDIO_HOME`). Stores live `vscode.lm` discovered models and user-level defaults. Not Git-tracked.",
        "3. **Layer 2 (Workspace Override):** `.agent-team/model-index.json`. Git-tracked project catalog, tier overrides, and role recommendations.",
        "",
        "## CI Determinism & Overlay Precedence",
        "- `agent-studio sync` and `sync --check` read **Layer 0 + Layer 2 only** unless `--use-global-index` is explicitly passed so CI builds stay deterministic.",
        "- Runtime views (`GET /api/model-index`, `GET /api/team`, `agent-studio models show`) merge **Layer 2 > Layer 1 > Layer 0**, upserting catalog entries by `(ide, id)`.",
        "",
        "## Host-Compatibility Policies (`workflow.modelRouting.policy`)",
        "- **`prefer-fallback` (default):**",
        "  - **Antigravity:** Emits portable tier enums (`flash_lite`, `flash`, `pro`) — compatible with `/swarm` and UI selection.",
        "  - **Claude Code:** Emits family aliases (`haiku`, `sonnet`, `opus`) — yields automatically to `CLAUDE_CODE_SUBAGENT_MODEL`, invocation overrides, and `/model`.",
        "  - **VS Code Copilot:** Emits ordered fallback picker arrays (`[\"claude-sonnet-4.6\", ...]`) with `model-policy: preferred` so Fusion/Auto and org overrides are never blocked.",
        "- **`defer-to-host`:** Emits `model: inherit` for Antigravity/Claude Code and omits `model` & `model-policy` for Copilot (unlocks pure Copilot Fusion/Auto).",
        "- **`pinned`:** Emits explicit model IDs and Copilot `model-policy: required` (bypasses Copilot Auto; `doctor` flags a warning).",
        "- **Ranking Priority:** `selectionPriority: [\"accuracy\", \"cost\", \"speed\"]` ranks available non-deprecated candidates by accuracy first, then premium multiplier cost, then speed.",
        "",
        "## Key Schema Fields",
        "- `.agent-team/model-index.json`: `roleRecommendations.<roleId>.tier`, `ides.<ide>.tiers.<tier>.{primary,fallback,omitOnDefer}`, `ides.<ide>.catalog[]` (`id`, `label`, `tier`, `capabilities`, `available`, `source`).",
        "- `.agent-team/team.yaml`: `workflow.modelRouting.{policy,respectBuiltInOrchestrators,allowSubagentModelHints,copilotHandoffModels,selectionPriority,idePolicies}` and `roster[].{modelTier,modelPolicy,models}`.",
        "",
        "## Safe Agent & CLI Update Commands",
        "- Inspect effective index & resolved per-IDE models: `agent-studio models show`",
        "- Update a tier binding in workspace index: `agent-studio models set-tier copilot-vscode balanced \"claude-sonnet-4.6\" --fallback \"claude-sonnet-4.6,gpt-5.4\" --sync`",
        "- Update a role's tier or policy: `agent-studio models set-role architect --tier reasoning --sync`",
        "- Switch workflow routing policy: `agent-studio models set-policy defer-to-host --sync`",
        "- Upsert a model into catalog: `agent-studio models upsert --ide antigravity --id gemini-4-neon --tier reasoning`",
        "- Adopt live Layer 1 models into Git-tracked `.agent-team/model-index.json`: `agent-studio models adopt --sync`",
        "- Reset workspace or global overlay: `agent-studio models reset --scope workspace --sync`",
        "",
        "> **Never hand-edit compiled IDE outputs** (`.agents/plugins/`, `.claude/agents/`, `.github/agents/`). Update `.agent-team/` via CLI or JSON/YAML, then run `agent-studio sync`.",
        "",
      ].join("\n"),
    },
    {
      id: "team-setup",
      relDir: "skills/team-setup",
      content: renderTeamSetupSkillTemplate({ manifest }),
    },
    {
      id: "learn",
      relDir: "skills/learn",
      content: [
        ...formatSkillFrontmatter({
          name: "learn",
          description:
            "Capture durable session learnings (user corrections, bug root causes, invariants, repeated workflows) into AGENTS.md, .agent-team/ agents, or quickref skills and re-sync IDEs.",
          argumentHint: "[optional focus]",
          disableModelInvocation: true,
        }),
        "",
        "# Session Learning & Knowledge Capture (`/learn`)",
        "",
        "Use `/learn [optional focus]` at the end of a task—or whenever a user correction, root cause, architectural invariant, or repeated workflow emerges—to persist durable knowledge without bloating prompts or causing IDE drift.",
        "",
        "## 1. Extract Durable Learnings",
        "Focus on high-signal, reusable takeaways (honoring `[optional focus]` if provided):",
        "- **User corrections:** Explicit preferences, naming/style rules, or rejected approaches.",
        "- **Bug root causes:** Non-obvious failure modes, race/lock fixes, or platform quirks (with exact file/command context).",
        "- **Hard invariants:** Schema contracts, version locksteps, security/containment rules, or build/test ordering requirements.",
        "- **Repeated workflows:** Verified multi-step commands, port/endpoint details, or debugging recipes.",
        "- **Skip noise:** Do NOT record one-off typos, ephemeral task status, secrets, tokens, or credentials.",
        "",
        "## 2. Inspect & Deduplicate Before Proposing",
        "Check existing canonical memory so additions never contradict, duplicate, or bloat existing docs:",
        "1. Root `AGENTS.md` (and user sections of `CLAUDE.md` / `.github/copilot-instructions.md` outside `<!-- agent-studio:begin/end -->`).",
        "2. `.agent-team/team.yaml`, `.agent-team/agents/*.md`, and `.agent-team/skills/*/SKILL.md` (including `architecture-review/SKILL.md`).",
        "3. Workspace quickref skills (`*-quickref/SKILL.md` in `.agent-team/skills/`, `.agents/`, `.claude/`, or `.github/skills/`).",
        "- If an existing rule is stale or contradicted, propose **updating or pruning** it rather than appending a conflicting rule.",
        "",
        "## 3. Classify Target & Safety Constraints",
        "Route each learning to its single canonical home:",
        "- **Repo-wide invariants & workspace rules:** `AGENTS.md` (or user-managed sections of `CLAUDE.md` / `.github/copilot-instructions.md` strictly **outside** `<!-- agent-studio:begin --> ... <!-- agent-studio:end -->`).",
        "- **Role-specific behavior or checklist:** `.agent-team/agents/<role>.md`.",
        "- **Architecture boundaries & P0/P1/P2 rubric:** `.agent-team/skills/architecture-review/SKILL.md`.",
        "- **Runbooks, commands, quirks & quickrefs:** `.agent-team/skills/<name>/SKILL.md` (e.g., `<project>-quickref/SKILL.md`; if creating a new skill folder, register `\"skills/<name>\"` in `.agent-team/team.yaml`).",
        "- **Strict caps:** Keep quickref/skill files concise (**`< 8 KB`**) and verify **zero secrets, tokens, or personal credentials**.",
        "",
        "## 4. Propose, Confirm & Sync",
        "1. **Output a concise Learning Proposal** before editing files:",
        "   - **Finding:** One-line summary of the durable takeaway.",
        "   - **Target:** Exact file path (plus whether `.agent-team/team.yaml` needs a `skills/<name>` entry).",
        "   - **Exact Diff:** Minimal surgical diff showing additions/updates/pruning.",
        "2. **Wait for user confirmation** (unless the user explicitly authorized auto-apply).",
        "3. **Apply edits to canonical sources ONLY:** Never hand-edit compiled IDE outputs (`.agents/plugins/`, `.claude/agents/`, `.claude/skills/`, `.github/agents/`, `.github/skills/`, or inside `<!-- agent-studio:begin/end -->` blocks).",
        "4. **Recompile & verify zero drift:**",
        "   - Run `agent-studio sync` (or `npx agent-studio sync`).",
        "   - Run `agent-studio sync --check` and confirm exit code `0`.",
        "",
      ].join("\n"),
    },
    {
      id: "grill-me",
      relDir: "skills/grill-me",
      content: [
        ...formatSkillFrontmatter({
          name: "grill-me",
          description:
            "Relentlessly interview the user about every branch of a plan, architecture, or design until reaching shared understanding, routing all questions through Agent Studio's ask_human override.",
          argumentHint: "[topic, plan, or design to interrogate]",
        }),
        "",
        "# Plan & Design Interrogation (`/grill-me`)",
        "",
        "Use `/grill-me [topic, plan, or design]`—or whenever asked to stress-test, interview, or grill the user on a proposal—to walk down every branch of the decision tree until shared understanding is reached and no unexamined ambiguity remains.",
        "",
        "## 1. Mandatory `ask_human` Override Contract",
        'When Agent Studio is active (`workflow.humanQuestions !== "native-ide"`), **ALL interview questions MUST be submitted through Agent Studio\'s `ask_human` override** so the user answers directly in the Studio Messages UI:',
        '- **Antigravity:** `call_mcp_tool` with ToolName `"ask_human"` on the workspace MCP server (`<projectId>-team_agent-studio`) or the global `agent-studio_agent-studio-app` server.',
        "- **Claude Code:** `mcp__agent-studio__ask_human`.",
        "- **VS Code / GitHub Copilot:** `agent_studio_ask_human` (or the `agent-studio` MCP `ask_human` tool).",
        "- **Strict Prohibition:** NEVER call native ask tools (`ask_question`, `AskUserQuestion`, `vscode_askquestions`, `ask_user`, `ask_questions`) while Agent Studio is active.",
        "- **Subagent Rule:** If executing as a subagent without MCP tool access, request `EnableMCPTools: true` or return your structured interview questions to the Coordinator so it submits them via `ask_human`.",
        '- **Fallback Rule:** ONLY fall back to native ask tools or plain-text chat questions if `ask_human` returns `fallbackRequired: true` (`status: "unavailable"`), the Agent Studio MCP server is offline/unconfigured, or `workflow.humanQuestions === "native-ide"`.',
        "",
        "## 2. Inspect the Codebase First",
        "Before asking the user anything:",
        "1. Explore the relevant code, configs, schemas, board items, and git history for `[topic, plan, or design]`.",
        "2. **Never ask a question the codebase already answers** (e.g., existing endpoints, schemas, test setup, file layout, or conventions).",
        "3. Ground every interview question in concrete findings, files, and constraints you verified.",
        "",
        "## 3. Decision-Tree Interview Loop",
        "Walk down the decision tree systematically, resolving upstream architectural choices before dependent downstream branches:",
        "1. **1–3 Questions Per Turn:** Group only tightly coupled decisions in a single `ask_human` call (never dump a 10-question wall).",
        "2. **Recommend an Answer Every Time:** For every question, form a clear opinionated recommendation with a concise rationale so the user can accept or override in one click.",
        "3. **Exact `ask_human` Payload Structure:**",
        '   - `title`: Short branch title (`<= 140` chars, e.g. `"Grill Me: Persistence & Locking"`).',
        "   - `summary`: Optional concise context or dependency note (`<= 500` chars).",
        '   - `kind`: `"question"` (or `"approval"` when confirming a final plan/tradeoff).',
        "   - `questions`: 1–3 items, each with:",
        "     - `id`: Stable kebab/snake slug (optional).",
        "     - `header`: Short badge/topic label (optional).",
        "     - `question`: Focused, unambiguous question text.",
        '     - `type`: `"single_select"` | `"multi_select"` | `"text"`.',
        "     - `options`: `{ id?, label, description?, recommended? }[]` — mark your recommended choice with `recommended: true` and state the rationale in `description`.",
        "     - `allowCustomInput`: `true` — always enable custom text input so the user can enter nuances or overrides in the Studio Messages UI.",
        '     - `defaultValue`: Optional default text when `type` is `"text"`.',
        "4. **Probe Edge Cases & Failure Modes:** After core design choices settle, explicitly interrogate failure modes, concurrency/locking, backwards compatibility, security boundaries, error handling, and verification criteria until every open branch is closed.",
        "5. **Multi-Session Fog Pivot (`/wayfinder`):** If breadth-first interrogation reveals an initiative too large or ambiguous to resolve in one session (many dependent unknowns still in fog of war), pause deep drilling and offer to chart a local discovery map via `/wayfinder` (`skills/wayfinder`).",
        "",
        "## 4. Decision Summary & Next Step",
        "Once every branch of the decision tree is resolved:",
        "1. Output a concise **Decision Summary** covering:",
        "   - **Resolved Decisions & Rationale**",
        "   - **Explicit Non-Goals & Constraints**",
        "   - **Edge Cases, Failure Modes & Mitigations**",
        "   - **Verification Criteria & Proposed Test Seams**",
        "2. Offer (via `ask_human`) to persist the outcome by synthesizing directly into a technical spec (`skills/architecture-spec` zero-interview synthesis mode—no redundant re-interviewing), sharpening `docs/GLOSSARY.md` inline if enabled, or recording items via `agent-studio` MCP `board`.",
        "",
      ].join("\n"),
    },
    {
      id: "wayfinder",
      relDir: "skills/wayfinder",
      content: renderWayfinderSkillTemplate(),
    },
    {
      id: "session-retrospective",
      relDir: "skills/session-retrospective",
      content: [
        ...formatSkillFrontmatter({
          name: "session-retrospective",
          description:
            "Analyze session telemetry vs workspace baseline, diagnose token/routing/churn/handoff bottlenecks, propose approved improvements to .agent-team/ configs and quickrefs, and persist compact retrospective learnings.",
          argumentHint: "[optional sessionId or focus]",
          disableModelInvocation: true,
        }),
        "",
        "# Session Retrospective (`/session-retrospective`)",
        "",
        "Use `/session-retrospective [optional sessionId or focus]` at the end of a session, sprint, or milestone to evaluate quantitative telemetry against the workspace baseline, tune canonical `.agent-team/` configs and quickrefs with explicit human approval, and persist a compact retrospective record.",
        "",
        "## 1. Gather Session + Baseline Signals (1 Call)",
        '1. Call `telemetry` **once** with `{ op: "retrospective", project, sessionId?, baselineWindow: "7d" }` (pass `[optional sessionId or focus]` as `sessionId` when it looks like a session ID, or use it to focus diagnosis).',
        "   - **Never** dump or scan raw JSONL session transcripts.",
        "2. Inspect **only** the specific canonical files flagged by the packet (`.agent-team/team.yaml`, `.agent-team/model-index.json`, affected `.agent-team/agents/<role>.md`, `AGENTS.md`, or `*-quickref/SKILL.md`) using targeted symbol searches and narrow line reads.",
        "",
        "## 2. Diagnose Top 3–5 Bottlenecks & Wins",
        "Ground every finding in exact metrics and baseline deltas from the retrospective packet:",
        "- **Reasoning Bleed / Tier Mismatch:** `roleComparison` entries where `tierMismatch === true` or a `reasoning` tier spent credits on routine work (`exploration_reads`, `shell_build_tests`, `board_mcp_workflow`).",
        "- **Prompt Cache Misses:** `cacheHitRate < 40%` or negative `cacheHitDeltaPoints` vs baseline (and missed `estimatedPotentialSavingsUsd`).",
        "- **Redundant Reads / Exploration Bloat:** `exploration_reads >= 45%` share or repeated identical file reads (`repeatBurstCount > 0`).",
        "- **Tool Retry / 2-Strike Error Churn:** `twoStrikeViolations > 0` or elevated `errorRate` on tools such as `edit_file` or `run_command`.",
        "- **Context Bloat & Handoff Gaps:** Agent runs reaching `>= 55%` context without `handoff` / `task_split`, or `delegation_overhead_imbalance` (high root orchestration share or trivial subagent spawns).",
        "- **Confirmed Wins:** Call out concrete improvements vs baseline (e.g., higher cache hit rate, zero retry churn, strong Smart Zone adherence) so effective practices are reinforced.",
        "",
        "Cross-reference `skills/learn/SKILL.md` for qualitative user corrections or repo invariants discovered during the session, and `skills/model-routing/SKILL.md` for routing policy compliance (`prefer-fallback` / `defer-to-host`, Smart Zone bounds).",
        "",
        "## 3. Propose Surgical, Reviewable Canonical Improvements",
        "Every proposed improvement MUST specify:",
        "- **Evidence:** Exact metric, count, or delta from the retrospective packet.",
        "- **Target Canonical File:** `.agent-team/agents/<role>.md`, `.agent-team/model-index.json`, `.agent-team/team.yaml`, `.agent-team/skills/*/SKILL.md`, `AGENTS.md`, or `board { op: \"add\" }` for an Agent Studio bug/improvement.",
        "- **Exact Minimal Diff** (or exact `agent-studio models set-role` / `set-tier` CLI command).",
        "",
        "Hard constraints:",
        "- Keep quickref and skill files **`< 8 KB`**.",
        "- Verify **zero secrets, tokens, or personal credentials**.",
        "- **Never edit compiled IDE outputs directly** (`.agents/`, `.claude/`, `.github/`, or inside `<!-- agent-studio:begin/end -->` blocks).",
        "",
        "## 4. Human Approval Gate (`ask_human`) & Deterministic Sync",
        "1. Submit proposed improvements through `ask_human` before editing any file:",
        '   - `title`: `<= 140` chars (e.g., `"Session Retrospective: Proposed Improvements"`).',
        "   - `summary`: `<= 500` chars summarizing session delta vs baseline and top findings.",
        '   - `kind`: `"approval"` or `"question"`, with structured `multi_select` / `single_select` items in `questions[]`, `allowCustomInput: true`, and `timeoutSeconds: 600`.',
        '   - **Chunked Re-Attach Loop:** Whenever `ask_human` returns `status: "pending"` with a `promptId`, immediately call `ask_human({ promptId })` until `status` is `"answered"`, `"expired"`, or `"canceled"`.',
        '   - Fall back to native ask tools or plain text **only** if `ask_human` returns `fallbackRequired: true` (`status: "unavailable"`) or `workflow.humanQuestions === "native-ide"`.',
        "2. Apply **ONLY user-approved edits** to canonical `.agent-team/` / `AGENTS.md` sources (and file any approved Agent Studio items via `board { op: \"add\" }`).",
        "3. Recompile and verify zero drift:",
        "   - Run `agent-studio sync` (or `npx agent-studio sync`).",
        "   - Run `agent-studio sync --check` and confirm exit code `0` (plus `npm run check` / `npm test` if templates or code were modified).",
        "",
        "## 5. Persist Compact Retrospective Record (`docs/retrospectives/`)",
        "1. Write `docs/retrospectives/<YYYY-MM-DD>-<session-short>.md` (**`<= 4 KB`**, max ~30 lines) containing:",
        "   - **Session Scope & Delta vs Baseline** (session ID/IDE, tokens, credits, cache hit %, error rate vs 7d baseline)",
        "   - **Top 3–5 Findings** (bottlenecks + confirmed wins with exact numbers)",
        '   - **Approved Changes Applied** (canonical paths + sync status, or `"None — observation only"`)',
        "   - **Watch Metric for Next Session**",
        '2. Do **not** auto-load past `docs/retrospectives/*.md` files into agent system prompts; only the latest 3 one-line summaries surface on-demand via `telemetry { op: "retrospective" }` and the `Usage` tab\'s Retrospective History drawer.',
        "",
      ].join("\n"),
    },
    {
      id: "handoff",
      relDir: "skills/handoff",
      content: [
        ...formatSkillFrontmatter({
          name: "handoff",
          description:
            "Checkpoint context-budget handoffs, inspect pending handoff/split queues via board handoff_pack, and dispatch fresh-context workers via handoff-dispatcher respecting per-IDE nesting and native compact rules.",
          argumentHint: "[optional itemId or queue]",
        }),
        "",
        "# Context Handoff & Dispatcher Playbook (`/handoff`)",
        "",
        "Use `/handoff [itemId]` whenever an agent reaches the **55% Drift/Handoff threshold** (`DEFAULT_CONTEXT_THRESHOLDS`: warn `45%`, handoff `55%`, compact `70%`), `PreCompact` fires, or you want to drain `[PENDING_HANDOFF]` / `[PENDING_SPLIT]` items cleanly at 0% context.",
        "",
        "## 1. Board-Tracked Work vs. Native `/compact`",
        "- **Board-Tracked Work (`design` / `dev` / `test`):** Call `board { op: \"handoff\", itemId, kind: \"fresh_context\" | \"task_split\", summary, modifiedFiles, verifiedChecks, decisions, remainingWork, continuationBrief, targetRole?, recommendedTier?, rerouteReason?, compactFocus?, splitProposals? }` and publish reusable digests via `context_pool { op: \"put\", ... }`.",
        "- **Exploratory / Non-Board Chats:** Prefer native `/compact` with an explicit preservation checklist (modified files, verified checks, key decisions, exact next step) rather than creating synthetic board handoffs.",
        "",
        "## 2. Pack & Dispatch via `handoff-dispatcher`",
        "1. **Queue Check:** Run `board { op: \"handoff_pack\" }` (no `itemId`) to list all pending handoffs and splits sorted by priority.",
        "2. **Single-Call Dispatch Pack:** Run `board { op: \"handoff_pack\", itemId, ide }` to fetch the prefix-first `context_pool` pack, validated handoff brief, target role/tier, fallback `compactFocus`, and IDE-specific dispatch guidance.",
        "3. **Split Execution (`board { op: \"split\" }`):** For `PENDING_SPLIT` items, atomically materialize child tasks with non-overlapping scopes before dispatching fresh workers:",
        "   - **Vertical Tracer-Bullet Slices:** Prefer narrow, end-to-end verifiable slices sized for `<= 40%` smart zone rather than horizontal layer-only slices; schedule preparatory **prefactoring** tasks upstream in `deps` (*\"make the change easy, then make the easy change\"*).",
        "   - **Expand–Contract for Wide Refactors:** When a mechanical cross-cutting refactor (rename/retype across many call sites) cannot land green as a vertical slice, split it as `expand` (add new form alongside old) -> batched `migrate` tasks (blocked by `expand`) -> `contract` (remove old form once all callers migrate).",
        "4. **Strict Boundaries:** `handoff-dispatcher` stays read-only (no edits/shell/direct `board.json` writes), runs on `fast`/`balanced` tier (never `reasoning`), and never transitions items `test -> done`.",
        "",
        "## 3. IDE-Specific Execution Rules",
        "- **Antigravity:** Nested `invoke_subagent` is supported; `orchestrator` delegates pending handoffs/splits to `handoff-dispatcher`, or start a fresh top-level `handoff-dispatcher` conversation for orchestrator self-handoff. Advisories arrive via MCP/telemetry at 55% (no `PreCompact` hook).",
        "- **Claude Code:** Flat 1-level delegation only (subagents cannot call `Agent`). Inside an active session, `handoff-dispatcher` compiles the pack/split and returns a minimal brief for a single top-level `Agent` call; for fresh sessions, run `claude --agent handoff-dispatcher`. If `PreCompact` proceeds to `/compact`, pass the `compactFocus` checklist.",
        "- **VS Code / GitHub Copilot:** Flush active state to `board` + `context_pool` on `preCompact` before silent truncation, then transfer to top-level `handoff-dispatcher` (via chat picker or `handoffs:`) to invoke `agent` / `runSubagent`.",
        "",
      ].join("\n"),
    },
  ];
  if (manifest?.process?.volatilityAudit?.enabled) {
    skills.push({
      id: "volatility-audit",
      relDir: "skills/volatility-audit",
      content: renderVolatilityAuditSkillTemplate(manifest),
    });
  }
  if (skillPacks && skillPacks.length > 0) {
    const existingIds = new Set(skills.map((s) => s.id));
    for (const packSkill of resolveSkillPackSkills(skillPacks, manifest)) {
      if (!existingIds.has(packSkill.id)) {
        existingIds.add(packSkill.id);
        skills.push(packSkill);
      }
    }
  }
  return skills;
}
