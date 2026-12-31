import type {
  HostIde,
  ModelCatalogEntry,
  ModelEvidenceLink,
  ModelIndex,
  ModelSelectionCriterion,
  ModelTier,
} from "../types.js";
function inferContextWindow(model: string, ide?: HostIde): number {
  const low = (model || "").trim().toLowerCase();
  if (low.includes("[1m]")) return 1_000_000;
  if (!low || low === "unknown") return ide === "antigravity" ? 1_000_000 : 200_000;
  if (/\bmai\b/i.test(low) || /^mai[-_]/i.test(low)) return 1_000_000;
  if (
    low.includes("gemini") ||
    low.includes("gpt-4.1") ||
    low.includes("gpt 4.1") ||
    low.includes("gpt-5.4") ||
    low.includes("gpt 5.4") ||
    low.includes("gpt-6") ||
    low.includes("gpt 6") ||
    /claude[-_ ]?(?:opus|sonnet|haiku|fable)[-_ ]?5/.test(low)
  ) {
    return 1_000_000;
  }
  if (low.includes("gpt-5") || low.includes("gpt 5")) return 400_000;
  if (low.includes("gpt-4o") || low.includes("gpt 4o") || /\bo[134](?:\b|-|_)/.test(low)) {
    return 128_000;
  }
  return 200_000;
}

const IDE_LABELS: Record<HostIde, { label: string; short: string }> = {
  antigravity: { label: "Antigravity", short: "AGY" },
  "claude-code": { label: "Claude Code", short: "Claude" },
  "copilot-vscode": { label: "GitHub Copilot", short: "Copilot" },
};

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

function getIdeLabel(ide: HostIde): string {
  return IDE_LABELS[ide]?.label ?? ide;
}

function getIdeShort(ide: HostIde): string {
  return IDE_LABELS[ide]?.short ?? ide;
}

export type EvidenceSortKey = "accuracy" | "speed" | "context" | "cost" | "label";
export type EvidenceSortDir = "asc" | "desc";

export interface EvidenceFilterState {
  ideFilter: "all" | HostIde;
  tierFilter: "all" | ModelTier;
  showDeprecated: boolean;
  sortKey: EvidenceSortKey;
  sortDir: EvidenceSortDir;
}

export interface ModelEvidenceRow {
  ide: HostIde;
  entry: ModelCatalogEntry;
  accuracy: number;
  accuracySource: "catalog" | "heuristic";
  speed: number;
  speedSource: "catalog" | "heuristic";
  contextWindow: number;
  inputPer1M: number;
  outputPer1M: number;
  costScore: number;
  bindingRole: "primary" | "fallback" | "catalog";
  isFrontier: boolean;
  isPlaceholderEnum: boolean;
  scoreRationale: string;
  evidenceLinks: ModelEvidenceLink[];
}

const PLACEHOLDER_ENUM_IDS = new Set(["inherit", "flash_lite", "flash", "pro"]);

export function estimateAccuracyScore(entry: ModelCatalogEntry): number {
  if (typeof entry.accuracyRank === "number" && Number.isFinite(entry.accuracyRank)) {
    return entry.accuracyRank;
  }
  const combined = `${entry.id} ${entry.family ?? ""} ${entry.label}`.toLowerCase();
  if (/claude[-_ ]?opus[-_ ]?5[.-]6|\bopus[-_ ]?5[.-]6\b/.test(combined)) return 108;
  if (/claude[-_ ]?fable[-_ ]?5[.-]2|\bfable\b/.test(combined)) return 106;
  if (/claude[-_ ]?opus[-_ ]?5[.-]5|\bopus[-_ ]?5[.-]5\b/.test(combined)) return 105;
  if (/gemini[-_ ]?4[-_ ]?carbon/.test(combined)) return 102;
  if (/gpt[-_ ]?6(?:[.-]\d+)?[-_ ]?astra/.test(combined)) return 101;
  if (/claude[-_ ]?opus[-_ ]?4[.-]6|\bopus[-_ ]?4[.-]6\b/.test(combined)) return 100;
  if (/claude[-_ ]?sonnet[-_ ]?5[.-]6|\bsonnet[-_ ]?5[.-]6\b/.test(combined)) return 98;
  if (/gpt[-_ ]?5[.-]4/.test(combined)) return 96;
  if (/claude[-_ ]?sonnet[-_ ]?5[.-]5|\bsonnet[-_ ]?5[.-]5\b/.test(combined)) return 95;
  if (/gemini[-_ ]?4[-_ ]?neon/.test(combined)) return 94;
  if (/claude[-_ ]?opus[-_ ]?4[.-]5|\bopus[-_ ]?4[.-]5\b/.test(combined)) return 93;
  if (/gpt[-_ ]?6(?:[.-]\d+)?[-_ ]?sol/.test(combined)) return 92;
  if (/gemini[-_ ]?3[.-]1[-_ ]?pro|gemini[-_ ]?4[-_ ]?argon/.test(combined)) return 90;
  if (/gpt[-_ ]?6(?:[.-]\d+)?[-_ ]?terra/.test(combined)) return 89;
  if (/gpt[-_ ]?6\b(?!.*luna)/.test(combined)) return 92;
  if (/claude[-_ ]?sonnet[-_ ]?4[.-]6|\bsonnet[-_ ]?4[.-]6\b/.test(combined)) return 88;
  if (/gemini[-_ ]?(?:4[-_ ]?)?helium/.test(combined)) return 86;
  if (/\bmai[-_ ]?code[-_ ]?2\b(?!.*flash)/.test(combined)) return 85;
  if (/claude[-_ ]?sonnet[-_ ]?4[.-]5|\bsonnet[-_ ]?4[.-]5\b/.test(combined)) return 82;
  if (/gemini[-_ ]?4[-_ ]?hydrogen/.test(combined)) return 82;
  if (/claude[-_ ]?haiku[-_ ]?5[.-]5|\bhaiku[-_ ]?5[.-]5\b/.test(combined)) return 80;
  if (/gpt[-_ ]?5[.-]3[-_ ]?codex|gpt[-_ ]?5(?!.*mini)/.test(combined)) return 80;
  if (/gpt[-_ ]?(?:5\.6|6)(?:[.-]\d+)?[-_ ]?luna|\bluna\b/.test(combined)) return 79;
  if (/gemini[-_ ]?3[-_ ]?pro|gemini[-_ ]?3[.-]8/.test(combined)) return 79;
  if (/gemini[-_ ]?3[-_ ]?flash/.test(combined)) return 78;
  if (/\bmai[-_ ]?code[-_ ]?2[-_ ]?flash\b/.test(combined)) return 76;
  if (/gemini[-_ ]?2[.-]5[-_ ]?pro/.test(combined)) return 75;
  if (/gpt[-_ ]?5[-_ ]?mini/.test(combined)) return 72;
  if (/claude[-_ ]?opus[-_ ]?4[.-]1/.test(combined)) return 72;
  if (/gpt[-_ ]?4[.-]1/.test(combined)) return 70;
  if (/claude[-_ ]?sonnet[-_ ]?4\b/.test(combined)) return 68;
  if (/\bopus\b/.test(combined)) return 100;
  if (/\bsonnet\b/.test(combined)) return 90;
  if (/\bhaiku\b/.test(combined)) return 78;
  if (entry.tier === "reasoning") return 80;
  if (entry.tier === "balanced") return 72;
  return 60;
}

export function estimateSpeedScore(entry: ModelCatalogEntry): number {
  if (typeof entry.speedRank === "number" && Number.isFinite(entry.speedRank)) {
    return entry.speedRank;
  }
  if (entry.capabilities.includes("fast") || entry.tier === "fast") return 88;
  if (entry.tier === "balanced") return 70;
  return 50;
}

export function estimateApiRates(entry: ModelCatalogEntry): {
  inputPer1M: number;
  outputPer1M: number;
} {
  const m = `${entry.id} ${entry.family ?? ""}`.toLowerCase();
  if (/fable/.test(m)) return { inputPer1M: 8, outputPer1M: 40 };
  if (/opus[-_ ]?5[.-][56]/.test(m)) return { inputPer1M: 4, outputPer1M: 20 };
  if (/opus[-_ ]?4[.-][01]/.test(m)) return { inputPer1M: 15, outputPer1M: 75 };
  if (/opus/.test(m)) return { inputPer1M: 5, outputPer1M: 25 };
  if (/sonnet[-_ ]?5[.-][56]/.test(m)) return { inputPer1M: 2, outputPer1M: 10 };
  if (/sonnet/.test(m)) return { inputPer1M: 3, outputPer1M: 15 };
  if (/haiku[-_ ]?5[.-]5/.test(m)) return { inputPer1M: 0.1, outputPer1M: 0.5 };
  if (/haiku/.test(m)) return { inputPer1M: 1, outputPer1M: 5 };
  if (/gemini[-_ ]?4[-_ ]?(?:carbon|argon)/.test(m)) return { inputPer1M: 4, outputPer1M: 20 };
  if (/gemini[-_ ]?4[-_ ]?neon/.test(m)) return { inputPer1M: 3, outputPer1M: 15 };
  if (/gemini[-_ ]?(?:4[-_ ]?)?(?:helium|hydrogen)/.test(m)) return { inputPer1M: 1.5, outputPer1M: 7.5 };
  if (/gemini.*pro/.test(m)) return { inputPer1M: 1.25, outputPer1M: 10 };
  if (/flash[-_ ]?lite/.test(m)) return { inputPer1M: 0.1, outputPer1M: 0.4 };
  if (/gemini.*flash/.test(m)) return { inputPer1M: 0.3, outputPer1M: 2.5 };
  if (/gpt[-_ ]?6(?:[.-]\d+)?[-_ ]?astra/.test(m)) return { inputPer1M: 8, outputPer1M: 40 };
  if (/gpt[-_ ]?(?:5\.6|6)(?:[.-]\d+)?[-_ ]?luna|\bluna\b/.test(m)) return { inputPer1M: 0.1, outputPer1M: 0.5 };
  if (/gpt[-_ ]?6(?:[.-]\d+)?[-_ ]?terra|\bterra\b/.test(m)) return { inputPer1M: 1, outputPer1M: 5 };
  if (/gpt[-_ ]?6/.test(m)) return { inputPer1M: 2, outputPer1M: 10 };
  if (/gpt[-_ ]?5[-_ ]?(?:mini|nano)/.test(m)) return { inputPer1M: 0.25, outputPer1M: 2 };
  if (/gpt[-_ ]?5[.-]4/.test(m)) return { inputPer1M: 2.5, outputPer1M: 15 };
  if (/gpt[-_ ]?5/.test(m)) return { inputPer1M: 1.25, outputPer1M: 10 };
  if (/gpt[-_ ]?4o[-_ ]?mini/.test(m)) return { inputPer1M: 0.15, outputPer1M: 0.6 };
  if (/gpt[-_ ]?4[.-]1|gpt[-_ ]?4o/.test(m)) return { inputPer1M: 2, outputPer1M: 8 };
  if (/mai[-_ ]?code[-_ ]?2[-_ ]?flash/.test(m)) return { inputPer1M: 0.25, outputPer1M: 1.5 };
  if (/mai[-_ ]?code/.test(m)) return { inputPer1M: 1.5, outputPer1M: 7.5 };
  if (entry.tier === "reasoning") return { inputPer1M: 4, outputPer1M: 20 };
  if (entry.tier === "balanced") return { inputPer1M: 2, outputPer1M: 10 };
  return { inputPer1M: 0.25, outputPer1M: 1.5 };
}

function isSafeHttpsUrl(url: string): boolean {
  return /^https:\/\/[^\s"'<>]+$/i.test(url.trim());
}

export function resolveEvidenceLinks(
  entry: ModelCatalogEntry,
  ide: HostIde,
): ModelEvidenceLink[] {
  const out: ModelEvidenceLink[] = [];
  const seenUrls = new Set<string>();
  const push = (link: ModelEvidenceLink) => {
    const cleanUrl = link.url.trim();
    if (!link.label.trim() || !isSafeHttpsUrl(cleanUrl) || seenUrls.has(cleanUrl)) {
      return;
    }
    seenUrls.add(cleanUrl);
    out.push({ ...link, url: cleanUrl });
  };

  if (Array.isArray(entry.evidenceLinks)) {
    for (const link of entry.evidenceLinks) {
      push(link);
    }
  }

  const combined = `${entry.id} ${entry.family ?? ""} ${entry.vendor ?? ""}`.toLowerCase();

  if (/gemini/.test(combined) || entry.vendor === "google") {
    if (ide === "antigravity") {
      push({
        label: "Antigravity Models",
        url: "https://antigravity.google/docs/models",
        kind: "docs",
      });
    }
    push({
      label: "Gemini Models",
      url: "https://ai.google.dev/gemini-api/docs/models",
      kind: "docs",
    });
    push({
      label: "Gemini Pricing",
      url: "https://ai.google.dev/gemini-api/docs/pricing",
      kind: "pricing",
    });
  } else if (/claude|opus|sonnet|haiku|fable/.test(combined) || entry.vendor === "anthropic") {
    push({
      label: "Claude Models",
      url: "https://docs.anthropic.com/en/docs/about-claude/models/overview",
      kind: "docs",
    });
    push({
      label: "Anthropic Pricing",
      url: "https://www.anthropic.com/pricing",
      kind: "pricing",
    });
    if (ide === "claude-code") {
      push({
        label: "Claude Code",
        url: "https://docs.anthropic.com/en/docs/claude-code/overview",
        kind: "docs",
      });
    }
  } else if (/gpt|codex|\bo[134]\b/.test(combined) || entry.vendor === "openai") {
    push({
      label: "OpenAI Models",
      url: "https://platform.openai.com/docs/models",
      kind: "docs",
    });
    push({
      label: "OpenAI Pricing",
      url: "https://openai.com/api/pricing/",
      kind: "pricing",
    });
  } else if (/grok/.test(combined) || entry.vendor === "xai") {
    push({
      label: "xAI Models",
      url: "https://docs.x.ai/docs/models",
      kind: "docs",
    });
  }

  if (ide === "copilot-vscode" || entry.vendor === "copilot" || /\bmai\b/.test(combined)) {
    push({
      label: "Copilot Models",
      url: "https://docs.github.com/en/copilot/reference/ai-models/supported-models",
      kind: "docs",
    });
  }

  return out;
}

export function resolveScoreRationale(
  entry: ModelCatalogEntry,
  metrics: {
    accuracy: number;
    accuracySource: "catalog" | "heuristic";
    speed: number;
    speedSource: "catalog" | "heuristic";
    contextWindow: number;
    inputPer1M: number;
    outputPer1M: number;
    bindingRole: "primary" | "fallback" | "catalog";
    isFrontier: boolean;
  },
): string {
  if (entry.scoreRationale && entry.scoreRationale.trim()) {
    return entry.scoreRationale.trim();
  }
  const parts: string[] = [];
  if (entry.deprecated) {
    parts.push("Marked deprecated — excluded from automatic primary selection.");
  } else if (metrics.bindingRole === "primary") {
    parts.push(`Active ${entry.tier}-tier primary.`);
  } else if (metrics.bindingRole === "fallback") {
    parts.push(`Configured ${entry.tier}-tier fallback candidate.`);
  }

  if (metrics.isFrontier && !entry.deprecated) {
    parts.push("On the Pareto frontier (non-dominated on accuracy & speed).");
  }

  const accOrigin = metrics.accuracySource === "catalog" ? "curated catalog" : "family heuristic";
  parts.push(
    `Accuracy ${metrics.accuracy} (${accOrigin}), Speed ${metrics.speed}, ${fmtContextWindow(metrics.contextWindow)} context, est. ${formatUsd(metrics.inputPer1M)}/${formatUsd(metrics.outputPer1M)} per 1M tokens.`,
  );
  return parts.join(" ");
}

function formatPriority(priority?: readonly ModelSelectionCriterion[]): string {
  const list = priority && priority.length > 0 ? priority : ["accuracy", "cost", "speed"];
  return list
    .map((p) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : ""))
    .filter(Boolean)
    .join(" → ");
}

function formatUsd(val: number): string {
  if (val >= 10) return `$${val.toFixed(0)}`;
  if (Number.isInteger(val)) return `$${val}`;
  return `$${val.toFixed(2).replace(/0$/, "")}`;
}

export function buildEvidenceRows(
  index: ModelIndex,
  visibleIdes: readonly HostIde[],
  state: EvidenceFilterState,
): ModelEvidenceRow[] {
  const targetIdes =
    state.ideFilter !== "all" && visibleIdes.includes(state.ideFilter)
      ? [state.ideFilter]
      : [...visibleIdes];

  const rows: ModelEvidenceRow[] = [];

  for (const ide of targetIdes) {
    const ideCfg = index.ides[ide];
    if (!ideCfg) continue;
    const primaryIds = new Set([
      ideCfg.tiers.fast.primary,
      ideCfg.tiers.balanced.primary,
      ideCfg.tiers.reasoning.primary,
    ]);
    const fallbackIds = new Set([
      ...ideCfg.tiers.fast.fallback,
      ...ideCfg.tiers.balanced.fallback,
      ...ideCfg.tiers.reasoning.fallback,
    ]);

    for (const entry of ideCfg.catalog) {
      const isPlaceholderEnum =
        PLACEHOLDER_ENUM_IDS.has(entry.id) || entry.family === "tier-enum";
      if (isPlaceholderEnum) continue;
      if (!state.showDeprecated && entry.deprecated) continue;
      if (state.tierFilter !== "all" && entry.tier !== state.tierFilter) continue;

      const accuracySource: "catalog" | "heuristic" =
        typeof entry.accuracyRank === "number" && Number.isFinite(entry.accuracyRank)
          ? "catalog"
          : "heuristic";
      const speedSource: "catalog" | "heuristic" =
        typeof entry.speedRank === "number" && Number.isFinite(entry.speedRank)
          ? "catalog"
          : "heuristic";
      const accuracy = estimateAccuracyScore(entry);
      const speed = estimateSpeedScore(entry);
      const contextWindow =
        typeof entry.contextWindow === "number" && entry.contextWindow > 0
          ? entry.contextWindow
          : inferContextWindow(entry.id, ide);
      const rates = estimateApiRates(entry);
      const costScore = rates.inputPer1M + rates.outputPer1M * 0.25;
      const bindingRole: ModelEvidenceRow["bindingRole"] = primaryIds.has(entry.id)
        ? "primary"
        : fallbackIds.has(entry.id)
          ? "fallback"
          : "catalog";

      rows.push({
        ide,
        entry,
        accuracy,
        accuracySource,
        speed,
        speedSource,
        contextWindow,
        inputPer1M: rates.inputPer1M,
        outputPer1M: rates.outputPer1M,
        costScore,
        bindingRole,
        isFrontier: false,
        isPlaceholderEnum,
        scoreRationale: "",
        evidenceLinks: resolveEvidenceLinks(entry, ide),
      });
    }
  }

  // Mark Pareto frontier among active non-deprecated entries (highest accuracy & speed)
  const activeRows = rows.filter((r) => r.entry.available !== false && !r.entry.deprecated);
  for (const row of activeRows) {
    const dominated = activeRows.some(
      (other) =>
        other !== row &&
        other.accuracy >= row.accuracy &&
        other.speed >= row.speed &&
        (other.accuracy > row.accuracy || other.speed > row.speed),
    );
    row.isFrontier = !dominated;
  }

  // Populate per-row transparent score explanations now that Pareto frontier is known
  for (const row of rows) {
    row.scoreRationale = resolveScoreRationale(row.entry, row);
  }

  // Deterministic sort
  const dir = state.sortDir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    let cmp = 0;
    switch (state.sortKey) {
      case "accuracy":
        cmp = a.accuracy - b.accuracy;
        break;
      case "speed":
        cmp = a.speed - b.speed;
        break;
      case "context":
        cmp = a.contextWindow - b.contextWindow;
        break;
      case "cost":
        cmp = a.costScore - b.costScore;
        break;
      case "label":
        cmp = a.entry.label.localeCompare(b.entry.label);
        break;
    }
    if (cmp !== 0) return cmp * dir;
    if (b.accuracy !== a.accuracy) return b.accuracy - a.accuracy;
    return a.entry.id.localeCompare(b.entry.id);
  });

  return rows;
}

function renderScatterChartSvg(rows: readonly ModelEvidenceRow[]): string {
  if (rows.length === 0) {
    return `<div class="mi-ev-empty">No models match the active filters.</div>`;
  }

  const W = 480;
  const H = 260;
  const padL = 44;
  const padR = 22;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const minAcc = 30;
  const maxAcc = 110;
  const minSpd = 30;
  const maxSpd = 100;

  const xOf = (spd: number) =>
    padL + (Math.max(0, Math.min(1, (spd - minSpd) / (maxSpd - minSpd))) * plotW);
  const yOf = (acc: number) =>
    padT + plotH - (Math.max(0, Math.min(1, (acc - minAcc) / (maxAcc - minAcc))) * plotH);

  // Deduplicate by model id for cleaner scatter when viewing all IDEs
  const seen = new Map<string, ModelEvidenceRow>();
  for (const r of rows) {
    const existing = seen.get(r.entry.id);
    if (!existing || r.bindingRole === "primary") {
      seen.set(r.entry.id, r);
    }
  }
  const uniqueRows = [...seen.values()];

  const frontierPts = uniqueRows
    .filter((r) => r.isFrontier)
    .sort((a, b) => a.speed - b.speed);

  const frontierPath =
    frontierPts.length >= 2
      ? `<polyline class="mi-ev-frontier-line" fill="none" points="${frontierPts
          .map((p) => `${xOf(p.speed).toFixed(1)},${yOf(p.accuracy).toFixed(1)}`)
          .join(" ")}" />`
      : "";

  const gridLinesY = [40, 60, 80, 100].map((v) => {
    const y = yOf(v);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="mi-ev-grid" />
      <text x="${padL - 8}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="mi-ev-axis-tick">${v}</text>
    `;
  });

  const gridLinesX = [40, 60, 80, 100].map((v) => {
    const x = xOf(v);
    return `
      <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" class="mi-ev-grid" />
      <text x="${x.toFixed(1)}" y="${H - padB + 14}" text-anchor="middle" class="mi-ev-axis-tick">${v}</text>
    `;
  });

  // Label frontier + primary models cleanly (limit overlaps with simple vertical nudge)
  const placedLabels: Array<{ x: number; y: number }> = [];
  const pointsSvg = uniqueRows
    .map((r) => {
      const cx = xOf(r.speed);
      const cy = yOf(r.accuracy);
      const radius = r.contextWindow >= 1_000_000 ? 6.5 : 4.8;
      const tierCls = `mi-ev-pt--${r.entry.tier}`;
      const depCls = r.entry.deprecated ? " mi-ev-pt--dep" : "";
      const tip = `${r.entry.label} (${r.entry.tier}) — Accuracy ${r.accuracy}, Speed ${r.speed}, Context ${fmtContextWindow(r.contextWindow)}, Est. ${formatUsd(r.inputPer1M)}/${formatUsd(r.outputPer1M)} per 1M`;

      let labelEl = "";
      if (r.isFrontier || r.bindingRole === "primary") {
        let ly = cy - radius - 4;
        const anchor = cx > W - 110 ? "end" : "start";
        const lx = anchor === "end" ? cx - 6 : cx + 7;
        for (const p of placedLabels) {
          if (Math.abs(p.x - lx) < 70 && Math.abs(p.y - ly) < 12) {
            ly = cy + radius + 11;
          }
        }
        placedLabels.push({ x: lx, y: ly });
        const shortName = r.entry.label.replace(/^Claude |^Gemini /, (m) =>
          m.startsWith("Claude") ? "Cl. " : "Gem. ",
        );
        labelEl = `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" class="mi-ev-pt-label">${escHtml(shortName)}</text>`;
      }

      const halo =
        r.bindingRole === "primary"
          ? `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(radius + 3).toFixed(1)}" class="mi-ev-pt-halo ${tierCls}" />`
          : "";

      return `
        <g class="mi-ev-pt-group">
          ${halo}
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius.toFixed(1)}" class="mi-ev-pt ${tierCls}${depCls}">
            <title>${escHtml(tip)}</title>
          </circle>
          ${labelEl}
        </g>
      `;
    })
    .join("");

  return `
    <div class="mi-ev-svg-scroll" role="region" tabindex="0" aria-label="Accuracy versus Speed Frontier scatter chart">
      <svg class="mi-ev-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Model accuracy rank plotted against speed rank with Pareto frontier">
        ${gridLinesY.join("")}
        ${gridLinesX.join("")}
        <line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" class="mi-ev-axis" />
        <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${H - padB}" class="mi-ev-axis" />
        <text x="${(padL + W - padR) / 2}" y="${H - 4}" text-anchor="middle" class="mi-ev-axis-title">Speed Rank →</text>
        <text x="12" y="${(padT + H - padB) / 2}" text-anchor="middle" transform="rotate(-90 12 ${(padT + H - padB) / 2})" class="mi-ev-axis-title">Accuracy Rank ↑</text>
        ${frontierPath}
        ${pointsSvg}
      </svg>
    </div>
    <div class="mi-ev-legend" aria-label="Chart legend">
      <span class="mi-ev-leg-item"><span class="mi-ev-dot mi-ev-pt--reasoning"></span>Reasoning</span>
      <span class="mi-ev-leg-item"><span class="mi-ev-dot mi-ev-pt--balanced"></span>Balanced</span>
      <span class="mi-ev-leg-item"><span class="mi-ev-dot mi-ev-pt--fast"></span>Fast</span>
      <span class="mi-ev-leg-item"><span class="mi-ev-ring"></span>Active Primary</span>
      <span class="mi-ev-leg-item"><span class="mi-ev-dash"></span>Pareto Frontier</span>
      <span class="mi-ev-leg-item muted">Larger dot = 1M+ ctx</span>
    </div>
  `;
}

function renderRankedBars(
  rows: readonly ModelEvidenceRow[],
  showIdeBadge: boolean,
): string {
  if (rows.length === 0) {
    return `<div class="mi-ev-empty">No models match the active filters.</div>`;
  }
  const topRows = rows.slice(0, 12);
  const maxAcc = Math.max(105, ...topRows.map((r) => r.accuracy));

  return `
    <div class="mi-ev-bars" role="region" tabindex="0" aria-label="Ranked accuracy and cost comparison bars">
      ${topRows
        .map((r) => {
          const pct = Math.max(6, Math.min(100, Math.round((r.accuracy / maxAcc) * 100)));
          const spdPct = Math.max(4, Math.min(100, Math.round(r.speed)));
          const mult =
            typeof r.entry.premiumMultiplier === "number"
              ? ` · ${r.entry.premiumMultiplier}x`
              : "";
          return `
            <div class="mi-ev-bar-row ${r.entry.deprecated ? "is-deprecated" : ""}">
              <div class="mi-ev-bar-head">
                <span class="mi-ev-bar-name">
                  <strong>${escHtml(r.entry.label)}</strong>
                  ${showIdeBadge ? `<span class="mi-ev-mini-ide">${escHtml(getIdeShort(r.ide))}</span>` : ""}
                  ${r.bindingRole === "primary" ? `<span class="as-tag as-tag--accent">Primary</span>` : ""}
                  ${r.isFrontier ? `<span class="as-tag as-tag--ok">Frontier</span>` : ""}
                </span>
                <span class="mi-ev-bar-meta">
                  <span class="mi-ev-score">Acc ${r.accuracy}</span>
                  <span class="muted">· Spd ${r.speed} · ${escHtml(fmtContextWindow(r.contextWindow))} · ${escHtml(formatUsd(r.inputPer1M))}/${escHtml(formatUsd(r.outputPer1M))}${escHtml(mult)}</span>
                </span>
              </div>
              <div class="mi-ev-bar-track" aria-hidden="true">
                <div class="mi-ev-bar-fill mi-ev-fill--${escHtml(r.entry.tier)}" style="width:${pct}%"></div>
                <div class="mi-ev-bar-speed-marker" style="left:${spdPct}%" title="Speed rank ${r.speed}"></div>
              </div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderTierEvidenceSummary(
  index: ModelIndex,
  visibleIdes: readonly HostIde[],
  ideFilter: "all" | HostIde,
): string {
  const ides =
    ideFilter !== "all" && visibleIdes.includes(ideFilter) ? [ideFilter] : [...visibleIdes];

  return `
    <div class="mi-ev-bindings">
      ${ides
        .map((ide) => {
          const cfg = index.ides[ide];
          if (!cfg) return "";
          const tiers: ModelTier[] = ["reasoning", "balanced", "fast"];
          return `
            <div class="mi-ev-bind-card">
              <div class="mi-ev-bind-head">
                <strong>${escHtml(getIdeLabel(ide))}</strong>
                <span class="as-tag">${escHtml(cfg.mode)}</span>
              </div>
              <div class="mi-ev-bind-list">
                ${tiers
                  .map((tier) => {
                    const b = cfg.tiers[tier];
                    const cat = cfg.catalog.find((c) => c.id === b.primary);
                    const acc = cat ? estimateAccuracyScore(cat) : null;
                    const spd = cat ? estimateSpeedScore(cat) : null;
                    const ctx = cat?.contextWindow
                      ? fmtContextWindow(cat.contextWindow)
                      : null;
                    const rates = cat ? estimateApiRates(cat) : null;
                    const fbCount = b.fallback.filter((f) => f !== b.primary).length;
                    const links = cat ? resolveEvidenceLinks(cat, ide).slice(0, 2) : [];
                    const whyText = cat?.scoreRationale
                      ? cat.scoreRationale
                      : b.notes
                        ? b.notes
                        : acc !== null
                          ? `Selected for ${tier} tier (Acc ${acc}, Spd ${spd}${ctx ? `, ${ctx}` : ""}${rates ? `, ${formatUsd(rates.inputPer1M)}/${formatUsd(rates.outputPer1M)} per 1M` : ""}).`
                          : "Portable host tier alias; yields to IDE picker or environment overrides.";
                    return `
                      <div class="mi-ev-bind-row">
                        <div class="mi-ev-bind-top">
                          <span class="mi-tier-pill mi-tier-pill--${tier}">${tier}</span>
                          <code class="mi-ev-bind-id">${escHtml(b.primary)}</code>
                          <span class="muted mi-ev-bind-ev">
                            ${acc !== null ? `Acc ${acc}` : "Portable alias"}
                            ${ctx ? ` · ${escHtml(ctx)}` : ""}
                            ${fbCount > 0 ? ` · +${fbCount} fallback` : ""}
                          </span>
                        </div>
                        <div class="mi-ev-bind-why">${escHtml(whyText)}</div>
                        ${
                          links.length > 0
                            ? `<div class="mi-ev-links">${links
                                .map(
                                  (lnk) =>
                                    `<a class="mi-ev-link" href="${escHtml(lnk.url)}" target="_blank" rel="noopener noreferrer">${escHtml(lnk.label)} ↗</a>`,
                                )
                                .join("")}</div>`
                            : ""
                        }
                      </div>
                    `;
                  })
                  .join("")}
              </div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function sortAria(activeKey: EvidenceSortKey, activeDir: EvidenceSortDir, col: EvidenceSortKey): string {
  if (activeKey !== col) return "none";
  return activeDir === "asc" ? "ascending" : "descending";
}

function sortArrow(activeKey: EvidenceSortKey, activeDir: EvidenceSortDir, col: EvidenceSortKey): string {
  if (activeKey !== col) return "⇅";
  return activeDir === "asc" ? "↑" : "↓";
}

export function renderModelIndexEvidenceTab(
  index: ModelIndex,
  visibleIdes: readonly HostIde[],
  state: EvidenceFilterState,
): string {
  const rows = buildEvidenceRows(index, visibleIdes, state);
  const activeRows = rows.filter((r) => r.entry.available !== false && !r.entry.deprecated);
  const longCtxCount = activeRows.filter((r) => r.contextWindow >= 1_000_000).length;
  const longCtxPct =
    activeRows.length > 0 ? Math.round((longCtxCount / activeRows.length) * 100) : 0;

  const leader = [...activeRows].sort((a, b) => b.accuracy - a.accuracy)[0];
  const showIdeSelector = visibleIdes.length > 1;
  const showIdeCol = showIdeSelector && state.ideFilter === "all";
  const updatedDate = index.updatedAt ? index.updatedAt.slice(0, 10) : "built-in";

  return `
    <div class="mi-ev-root">
      <div class="mi-ev-kpi-wrap">
        <div class="mi-ev-kpi-grid" role="region" aria-label="Model Index evidence summary">
          <div class="mi-ev-kpi">
            <span class="mi-ev-kpi-lbl">Active Models</span>
            <strong class="mi-ev-kpi-val">${activeRows.length}</strong>
            <span class="mi-ev-kpi-sub">${rows.length - activeRows.length > 0 ? `+${rows.length - activeRows.length} deprecated shown` : "Deprecated hidden"}</span>
          </div>
          <div class="mi-ev-kpi">
            <span class="mi-ev-kpi-lbl">1M+ Context</span>
            <strong class="mi-ev-kpi-val">${longCtxCount} <span class="muted">(${longCtxPct}%)</span></strong>
            <span class="mi-ev-kpi-sub">Long-context ready</span>
          </div>
          <div class="mi-ev-kpi">
            <span class="mi-ev-kpi-lbl">Accuracy Leader</span>
            <strong class="mi-ev-kpi-val mi-ev-kpi-trunc">${leader ? escHtml(leader.entry.label) : "—"}</strong>
            <span class="mi-ev-kpi-sub">${leader ? `Rank ${leader.accuracy} · ${escHtml(fmtContextWindow(leader.contextWindow))}` : "No active models"}</span>
          </div>
          <div class="mi-ev-kpi">
            <span class="mi-ev-kpi-lbl">Routing Priority</span>
            <strong class="mi-ev-kpi-val mi-ev-kpi-sm">${escHtml(formatPriority(index.selectionPriority))}</strong>
            <span class="mi-ev-kpi-sub">Index updated ${escHtml(updatedDate)}</span>
          </div>
        </div>
      </div>

      <details class="mi-ev-methodology" open>
        <summary class="mi-ev-meth-summary">
          <strong>How Scores &amp; Routing Decisions Are Calculated</strong>
          <span class="muted">Transparent rubric · Priority: ${escHtml(formatPriority(index.selectionPriority))}</span>
        </summary>
        <div class="mi-ev-meth-grid">
          <div class="mi-ev-meth-item">
            <h3>Accuracy Rank (0–110)</h3>
            <p>Relative coding, reasoning, and agentic reliability index used to order candidates inside each tier (<strong>100–105</strong> frontier flagship, <strong>90–99</strong> near-frontier reasoning, <strong>80–95</strong> balanced coding, <strong>70–85</strong> fast/subagent, <strong>&lt;75</strong> legacy/deprecated).</p>
          </div>
          <div class="mi-ev-meth-item">
            <h3>Speed Rank (0–100) &amp; Pareto Frontier</h3>
            <p>Relative throughput &amp; latency score (<strong>85–95</strong> rapid subagent execution, <strong>65–84</strong> balanced, <strong>40–64</strong> deep reasoning). Models marked <strong>Frontier</strong> are Pareto-optimal—no active model beats them on both accuracy and speed.</p>
          </div>
          <div class="mi-ev-meth-item">
            <h3>Expected Cost &amp; Smart-Zone Rule</h3>
            <p>Routing optimizes <code>expected_cost = initial + retry_prob × retry + review</code>. High-leverage phases (architecture, UX, code review) use <strong>reasoning</strong>; routine QA, search, and edits stay on <strong>balanced/fast</strong> to prevent retry churn and cost bloat.</p>
          </div>
          <div class="mi-ev-meth-item">
            <h3>Score Provenance &amp; Verification</h3>
            <p>Each score is tagged <strong>Catalog</strong> (curated in Layer 0/2 by <code>model-specialist</code> or user) or <strong>Heuristic</strong> (inferred from model family for newly discovered models). Click any evidence link below to verify official provider docs and pricing.</p>
          </div>
        </div>
      </details>

      <div class="mi-ev-filters" role="region" aria-label="Evidence chart filters">
        ${
          showIdeSelector
            ? `
              <div class="mi-ev-filter-group" role="group" aria-label="Filter by IDE">
                <button type="button" class="mi-pill-btn ${state.ideFilter === "all" ? "is-active" : ""}" data-mi-ev-ide="all" aria-pressed="${state.ideFilter === "all"}">All IDEs</button>
                ${visibleIdes
                  .map(
                    (ide) => `
                      <button type="button" class="mi-pill-btn ${state.ideFilter === ide ? "is-active" : ""}" data-mi-ev-ide="${escHtml(ide)}" aria-pressed="${state.ideFilter === ide}">${escHtml(getIdeShort(ide))}</button>
                    `,
                  )
                  .join("")}
              </div>
            `
            : ""
        }
        <div class="mi-ev-filter-group" role="group" aria-label="Filter by tier">
          ${(["all", "reasoning", "balanced", "fast"] as const)
            .map(
              (tier) => `
                <button type="button" class="mi-pill-btn ${state.tierFilter === tier ? "is-active" : ""}" data-mi-ev-tier="${tier}" aria-pressed="${state.tierFilter === tier}">${tier === "all" ? "All Tiers" : tier.charAt(0).toUpperCase() + tier.slice(1)}</button>
              `,
            )
            .join("")}
        </div>
        <label class="mi-check-label mi-ev-dep-toggle">
          <input type="checkbox" data-mi-ev-deprecated ${state.showDeprecated ? "checked" : ""} />
          <span>Show deprecated</span>
        </label>
      </div>

      <div class="mi-ev-charts-grid">
        <section class="mi-ev-card" aria-labelledby="miEvScatterHead">
          <div class="mi-ev-card-head">
            <h2 id="miEvScatterHead">Accuracy vs. Speed Frontier</h2>
            <span class="muted">Pareto-optimal models highlighted</span>
          </div>
          ${renderScatterChartSvg(rows)}
        </section>

        <section class="mi-ev-card" aria-labelledby="miEvBarsHead">
          <div class="mi-ev-card-head">
            <h2 id="miEvBarsHead">Ranked Accuracy &amp; Cost Comparison</h2>
            <span class="muted">Bar = Accuracy · Tick = Speed · \$in/\$out per 1M</span>
          </div>
          ${renderRankedBars(rows, showIdeCol)}
        </section>
      </div>

      <section class="mi-ev-card" aria-labelledby="miEvBindingsHead">
        <div class="mi-ev-card-head">
          <h2 id="miEvBindingsHead">Active Tier Binding Evidence</h2>
          <span class="muted">Primary &amp; fallback resolution per IDE</span>
        </div>
        ${renderTierEvidenceSummary(index, visibleIdes, state.ideFilter)}
      </section>

      <section class="mi-ev-card" aria-labelledby="miEvTableCaption">
        <div class="mi-ev-card-head">
          <h2 id="miEvTableCaption">Model Evidence &amp; Capabilities Matrix</h2>
          <span class="muted">${rows.length} model${rows.length === 1 ? "" : "s"} · Click column headers to sort</span>
        </div>
        <div class="mi-ev-table-wrap" role="region" tabindex="0" aria-labelledby="miEvTableCaption">
          <table class="mi-ev-table">
            <thead>
              <tr>
                <th scope="col" aria-sort="${sortAria(state.sortKey, state.sortDir, "label")}">
                  <button type="button" class="mi-ev-sort-btn" data-mi-ev-sort="label">Model <span aria-hidden="true">${sortArrow(state.sortKey, state.sortDir, "label")}</span></button>
                </th>
                ${showIdeCol ? `<th scope="col">IDE</th>` : ""}
                <th scope="col">Tier</th>
                <th scope="col" aria-sort="${sortAria(state.sortKey, state.sortDir, "accuracy")}">
                  <button type="button" class="mi-ev-sort-btn" data-mi-ev-sort="accuracy">Accuracy <span aria-hidden="true">${sortArrow(state.sortKey, state.sortDir, "accuracy")}</span></button>
                </th>
                <th scope="col" aria-sort="${sortAria(state.sortKey, state.sortDir, "speed")}">
                  <button type="button" class="mi-ev-sort-btn" data-mi-ev-sort="speed">Speed <span aria-hidden="true">${sortArrow(state.sortKey, state.sortDir, "speed")}</span></button>
                </th>
                <th scope="col" aria-sort="${sortAria(state.sortKey, state.sortDir, "context")}">
                  <button type="button" class="mi-ev-sort-btn" data-mi-ev-sort="context">Context <span aria-hidden="true">${sortArrow(state.sortKey, state.sortDir, "context")}</span></button>
                </th>
                <th scope="col" aria-sort="${sortAria(state.sortKey, state.sortDir, "cost")}">
                  <button type="button" class="mi-ev-sort-btn" data-mi-ev-sort="cost">Est. API / 1M <span aria-hidden="true">${sortArrow(state.sortKey, state.sortDir, "cost")}</span></button>
                </th>
                <th scope="col">Capabilities &amp; Evidence</th>
              </tr>
            </thead>
            <tbody>
              ${
                rows.length === 0
                  ? `<tr><td colspan="${showIdeCol ? 8 : 7}" class="mi-ev-empty">No models match the active filters.</td></tr>`
                  : rows
                      .map(
                        (r) => `
                          <tr class="${r.entry.deprecated ? "is-deprecated" : ""}">
                            <th scope="row" class="mi-ev-row-head">
                              <div class="mi-ev-model-cell">
                                <strong>${escHtml(r.entry.label)}</strong>
                                <code class="mi-cat-id">${escHtml(r.entry.id)}</code>
                                <div class="mi-ev-badges">
                                  ${r.bindingRole === "primary" ? `<span class="as-tag as-tag--accent">Primary</span>` : r.bindingRole === "fallback" ? `<span class="as-tag">Fallback</span>` : ""}
                                  ${r.isFrontier ? `<span class="as-tag as-tag--ok">Frontier</span>` : ""}
                                  ${r.entry.deprecated ? `<span class="as-tag as-tag--warn">Deprecated</span>` : ""}
                                  <span class="as-tag">${escHtml(r.entry.source)}</span>
                                </div>
                              </div>
                            </th>
                            ${showIdeCol ? `<td>${escHtml(getIdeShort(r.ide))}</td>` : ""}
                            <td><span class="mi-tier-pill mi-tier-pill--${escHtml(r.entry.tier)}">${escHtml(r.entry.tier)}</span></td>
                            <td class="mi-ev-num">
                              <strong>${r.accuracy}</strong>
                              <div class="mi-ev-prov ${r.accuracySource === "catalog" ? "is-catalog" : "is-heuristic"}">${r.accuracySource === "catalog" ? "Catalog" : "Heuristic"}</div>
                            </td>
                            <td class="mi-ev-num">
                              <span>${r.speed}</span>
                              <div class="mi-ev-prov ${r.speedSource === "catalog" ? "is-catalog" : "is-heuristic"}">${r.speedSource === "catalog" ? "Catalog" : "Heuristic"}</div>
                            </td>
                            <td class="mi-ev-num">${escHtml(fmtContextWindow(r.contextWindow))}</td>
                            <td class="mi-ev-num">
                              <span>${escHtml(formatUsd(r.inputPer1M))} / ${escHtml(formatUsd(r.outputPer1M))}</span>
                              ${typeof r.entry.premiumMultiplier === "number" ? `<div class="muted">${r.entry.premiumMultiplier}x mult</div>` : ""}
                            </td>
                            <td class="mi-ev-notes-cell">
                              <div class="mi-ev-caps">
                                ${r.entry.capabilities.map((c) => `<span class="mi-cap-chip">${escHtml(c)}</span>`).join("")}
                              </div>
                              <div class="mi-ev-rationale">${escHtml(r.scoreRationale)}</div>
                              ${r.entry.notes && r.entry.notes !== r.scoreRationale ? `<div class="mi-ev-note-txt">${escHtml(r.entry.notes)}</div>` : ""}
                              ${
                                r.evidenceLinks.length > 0
                                  ? `<div class="mi-ev-links">${r.evidenceLinks
                                      .map(
                                        (lnk) =>
                                          `<a class="mi-ev-link" href="${escHtml(lnk.url)}" target="_blank" rel="noopener noreferrer">${escHtml(lnk.label)} ↗</a>`,
                                      )
                                      .join("")}</div>`
                                  : ""
                              }
                            </td>
                          </tr>
                        `,
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;
}
