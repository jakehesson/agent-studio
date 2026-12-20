import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MODEL_INDEX } from "../../src/schema/model-index.js";
import {
  buildEvidenceRows,
  renderModelIndexEvidenceTab,
  resolveEvidenceLinks,
  type EvidenceFilterState,
} from "../../web/src/components/ModelIndexEvidence.js";
import type { ModelCatalogEntry, ModelIndex } from "../../web/src/types.js";

const DEFAULT_STATE: EvidenceFilterState = {
  ideFilter: "all",
  tierFilter: "all",
  showDeprecated: false,
  sortKey: "accuracy",
  sortDir: "desc",
};

describe("Model Index Evidence & Charts Page", () => {
  it("computes evidence rows, Pareto frontier, IDE scoping, and sorting deterministically", () => {
    const idx = DEFAULT_MODEL_INDEX as unknown as ModelIndex;

    // 1. Excludes deprecated & placeholder tier enums by default
    const rows = buildEvidenceRows(idx, ["antigravity", "claude-code", "copilot-vscode"], DEFAULT_STATE);
    assert.ok(rows.length > 0, "should produce active model rows");
    assert.ok(
      rows.every((r) => !r.entry.deprecated),
      "deprecated entries must be excluded when showDeprecated is false",
    );
    assert.ok(
      rows.every((r) => r.entry.id !== "inherit" && r.entry.id !== "flash_lite"),
      "placeholder tier enums must be omitted from numeric charts",
    );
    // Sorted by accuracy descending
    for (let i = 1; i < rows.length; i++) {
      assert.ok(rows[i - 1]!.accuracy >= rows[i]!.accuracy);
    }
    // Pareto frontier must include at least one active model
    assert.ok(rows.some((r) => r.isFrontier), "Pareto frontier must mark non-dominated models");

    // 2. Showing deprecated includes retired models like gemini-4-argon
    const withDep = buildEvidenceRows(idx, ["antigravity"], {
      ...DEFAULT_STATE,
      showDeprecated: true,
    });
    assert.ok(
      withDep.some((r) => r.entry.id === "gemini-4-argon" && r.entry.deprecated === true),
      "showDeprecated: true should include gemini-4-argon",
    );
    assert.ok(
      withDep.some((r) => r.entry.id === "gemini-4-helium" && r.contextWindow === 1_000_000),
      "antigravity evidence should include gemini-4-helium with 1M context",
    );

    // 3. Cost ascending sort puts cheapest models first
    const byCost = buildEvidenceRows(idx, ["copilot-vscode"], {
      ...DEFAULT_STATE,
      sortKey: "cost",
      sortDir: "asc",
    });
    for (let i = 1; i < byCost.length; i++) {
      assert.ok(byCost[i - 1]!.costScore <= byCost[i]!.costScore);
    }
  });

  it("renders accessible SVG scatter chart, comparison bars, sticky table, and respects embed=1 single-IDE scoping", () => {
    const idx = DEFAULT_MODEL_INDEX as unknown as ModelIndex;

    // Multi-IDE standalone view shows IDE filter pills
    const fullHtml = renderModelIndexEvidenceTab(
      idx,
      ["antigravity", "claude-code", "copilot-vscode"],
      DEFAULT_STATE,
    );
    assert.match(fullHtml, /<svg class="mi-ev-svg"/);
    assert.match(fullHtml, /Accuracy vs\. Speed Frontier/);
    assert.match(fullHtml, /Ranked Accuracy &amp; Cost Comparison/);
    assert.match(fullHtml, /data-mi-ev-ide="all"/);
    assert.match(fullHtml, /role="region" tabindex="0" aria-labelledby="miEvTableCaption"/);
    assert.match(fullHtml, /aria-sort="descending"/);
    assert.match(fullHtml, /Gemini 4 Helium/);
    assert.match(fullHtml, /Claude Opus 5\.5/);

    // Single-IDE embedded view hides multi-IDE filter pills (IDE Extension Scoping Invariant)
    const scopedHtml = renderModelIndexEvidenceTab(
      idx,
      ["antigravity"],
      DEFAULT_STATE,
    );
    assert.ok(
      !scopedHtml.includes('data-mi-ev-ide="all"'),
      "embed=1 single-IDE scope must hide multi-IDE filter pills",
    );
    assert.match(scopedHtml, /Gemini 4 Carbon/);
  });

  it("renders score methodology, per-model explanations, Catalog vs Heuristic provenance, and safe https evidence links", () => {
    const idx = DEFAULT_MODEL_INDEX as unknown as ModelIndex;
    const html = renderModelIndexEvidenceTab(
      idx,
      ["antigravity", "claude-code", "copilot-vscode"],
      DEFAULT_STATE,
    );

    assert.match(html, /How Scores &amp; Routing Decisions Are Calculated/);
    assert.match(html, /Accuracy Rank \(0–110\)/);
    assert.match(html, /Expected Cost &amp; Smart-Zone Rule/);
    assert.match(html, /class="mi-ev-prov is-catalog">Catalog</);
    assert.match(html, /https:\/\/antigravity\.google\/docs\/models/);
    assert.match(html, /https:\/\/ai\.google\.dev\/gemini-api\/docs\/pricing/);
    assert.match(html, /https:\/\/docs\.anthropic\.com\/en\/docs\/about-claude\/models\/overview/);
    assert.match(html, /https:\/\/docs\.github\.com\/en\/copilot\/reference\/ai-models\/supported-models/);
    assert.match(html, /target="_blank" rel="noopener noreferrer"/);

    // Unsafe non-https URLs must be rejected
    const unsafeEntry: ModelCatalogEntry = {
      id: "custom-model",
      label: "Custom Model",
      tier: "balanced",
      capabilities: ["coding"],
      available: true,
      source: "user",
      evidenceLinks: [
        { label: "Bad JS", url: "javascript:alert(1)" },
        { label: "Bad HTTP", url: "http://example.com/model" },
        { label: "Good HTTPS", url: "https://example.com/model-card", kind: "docs" },
      ],
    };
    const safeLinks = resolveEvidenceLinks(unsafeEntry, "antigravity");
    assert.equal(safeLinks.length, 1);
    assert.equal(safeLinks[0]?.url, "https://example.com/model-card");
  });
});
