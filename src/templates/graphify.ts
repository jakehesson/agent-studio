import fs from "node:fs";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
} from "../compiler/shared.js";

export type GraphEdgeKind = "EXTRACTED" | "INFERRED";

export interface GraphifyNode {
  id: string;
  label: string;
  group?: string;
  file?: string;
  layer?: string;
}

export interface GraphifyEdge {
  source: string;
  target: string;
  relation?: string;
  kind: GraphEdgeKind;
  confidence?: number;
}

export interface GraphifyHubEntry {
  id: string;
  label: string;
  degree: number;
  inDegree: number;
  outDegree: number;
  group?: string;
}

export interface GraphifyLoadResult {
  available: boolean;
  reason?:
    | "missing"
    | "too_large"
    | "invalid_json"
    | "invalid_schema"
    | "unsafe_path";
  sourcePath?: string;
  nodes: GraphifyNode[];
  edges: GraphifyEdge[];
  summary: {
    totalNodes: number;
    totalEdges: number;
    extractedEdges: number;
    inferredEdges: number;
    crossGroupEdges: number;
    groups: string[];
    topHubs: GraphifyHubEntry[];
  };
}

export interface GraphifySvgOptions {
  width?: number;
  maxNodes?: number;
  maxEdges?: number;
  title?: string;
}

const DEFAULT_MAX_BYTES = 5_242_880; // 5 MiB
const DEFAULT_CANDIDATES = ["graph.json", ".graphify/graph.json"] as const;
const DEFAULT_SVG_WIDTH = 960;
const DEFAULT_MAX_NODES = 80;
const DEFAULT_MAX_EDGES = 200;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return text.slice(0, maxChars - 1) + "…";
}

function emptyResult(
  reason: GraphifyLoadResult["reason"],
  sourcePath?: string,
): GraphifyLoadResult {
  return {
    available: false,
    ...(reason ? { reason } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    nodes: [],
    edges: [],
    summary: {
      totalNodes: 0,
      totalEdges: 0,
      extractedEdges: 0,
      inferredEdges: 0,
      crossGroupEdges: 0,
      groups: [],
      topHubs: [],
    },
  };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return undefined;
}

function normalizeNodeEntry(raw: unknown, fallbackId?: string): GraphifyNode | null {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id) return null;
    const base = path.posix.basename(id.replace(/\\/g, "/"));
    return { id, label: base || id };
  }
  if (!isPlainObject(raw)) return null;
  const payload = isPlainObject(raw.data) ? raw.data : raw;
  const id =
    asNonEmptyString(payload.id) ??
    asNonEmptyString(payload.key) ??
    asNonEmptyString(payload.name) ??
    fallbackId;
  if (!id) return null;
  const label =
    asNonEmptyString(payload.label) ??
    asNonEmptyString(payload.name) ??
    asNonEmptyString(payload.title) ??
    id;
  const group =
    asNonEmptyString(payload.group) ??
    asNonEmptyString(payload.community) ??
    asNonEmptyString(payload.cluster) ??
    asNonEmptyString(payload.module);
  const file =
    asNonEmptyString(payload.file) ??
    asNonEmptyString(payload.path) ??
    asNonEmptyString(payload.source_file);
  const layer = asNonEmptyString(payload.layer);
  return {
    id,
    label,
    ...(group ? { group } : {}),
    ...(file ? { file } : {}),
    ...(layer ? { layer } : {}),
  };
}

function extractEndpointId(val: unknown): string | undefined {
  const direct = asNonEmptyString(val);
  if (direct) return direct;
  if (isPlainObject(val)) {
    return asNonEmptyString(val.id) ?? asNonEmptyString(val.key);
  }
  return undefined;
}

function normalizeEdgeKind(payload: Record<string, unknown>): GraphEdgeKind {
  if (payload.extracted === true) return "EXTRACTED";
  const rawKind =
    asNonEmptyString(payload.kind) ??
    asNonEmptyString(payload.confidence_tag) ??
    asNonEmptyString(payload.edge_kind) ??
    asNonEmptyString(payload.status) ??
    asNonEmptyString(payload.type);
  if (rawKind && rawKind.toUpperCase() === "EXTRACTED") {
    return "EXTRACTED";
  }
  return "INFERRED";
}

function normalizeEdgeEntry(raw: unknown): GraphifyEdge | null {
  if (!isPlainObject(raw)) return null;
  const payload = isPlainObject(raw.data) ? raw.data : raw;
  const source = extractEndpointId(payload.source ?? payload.from);
  const target = extractEndpointId(payload.target ?? payload.to);
  if (!source || !target) return null;
  const kind = normalizeEdgeKind(payload);
  const rawType = asNonEmptyString(payload.type);
  const relation =
    asNonEmptyString(payload.relation) ??
    asNonEmptyString(payload.label) ??
    (rawType &&
    rawType.toUpperCase() !== "EXTRACTED" &&
    rawType.toUpperCase() !== "INFERRED" &&
    rawType.toUpperCase() !== "AMBIGUOUS"
      ? rawType
      : undefined);
  const rawConf =
    typeof payload.confidence === "number"
      ? payload.confidence
      : typeof payload.confidence_score === "number"
        ? payload.confidence_score
        : undefined;
  const confidence =
    rawConf !== undefined && Number.isFinite(rawConf)
      ? Math.max(0, Math.min(1, rawConf))
      : undefined;

  return {
    source,
    target,
    kind,
    ...(relation ? { relation } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

export function loadGraphifyJson(
  projectRoot: string,
  relPath?: string,
  options?: { maxBytes?: number },
): GraphifyLoadResult {
  const root = path.resolve(projectRoot);
  const maxBytes =
    typeof options?.maxBytes === "number" &&
    Number.isFinite(options.maxBytes) &&
    options.maxBytes >= 1
      ? Math.trunc(options.maxBytes)
      : DEFAULT_MAX_BYTES;

  const candidates = relPath ? [relPath] : [...DEFAULT_CANDIDATES];

  for (const candidate of candidates) {
    const normCandidate = candidate.replace(/\\/g, "/");
    let absPath: string;
    try {
      absPath = assertContainedPath(root, candidate, "graphify json");
      if (isSymlinkEscapingBase(root, absPath, "graphify json")) {
        return emptyResult("unsafe_path", normCandidate);
      }
    } catch {
      return emptyResult("unsafe_path", normCandidate);
    }

    let st: fs.Stats;
    try {
      st = fs.lstatSync(absPath);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === "ENOENT") {
        continue;
      }
      return emptyResult("unsafe_path", normCandidate);
    }

    if (st.isSymbolicLink()) {
      return emptyResult("unsafe_path", normCandidate);
    }
    if (!st.isFile()) {
      return emptyResult("invalid_schema", normCandidate);
    }
    if (st.size > maxBytes) {
      return emptyResult("too_large", normCandidate);
    }

    let rawText: string;
    try {
      const buf = fs.readFileSync(absPath);
      if (buf.byteLength > maxBytes) {
        return emptyResult("too_large", normCandidate);
      }
      rawText = buf.toString("utf8");
    } catch {
      return emptyResult("invalid_json", normCandidate);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return emptyResult("invalid_json", normCandidate);
    }

    if (!isPlainObject(parsed)) {
      return emptyResult("invalid_schema", normCandidate);
    }

    const rawNodes = parsed.nodes;
    const rawEdges = parsed.links ?? parsed.edges;
    const hasNodesField =
      Array.isArray(rawNodes) || isPlainObject(rawNodes);
    const hasEdgesField = Array.isArray(rawEdges);
    if (!hasNodesField && !hasEdgesField) {
      return emptyResult("invalid_schema", normCandidate);
    }
    if (
      (rawNodes !== undefined && !hasNodesField) ||
      (rawEdges !== undefined && !hasEdgesField)
    ) {
      return emptyResult("invalid_schema", normCandidate);
    }

    const nodeMap = new Map<string, GraphifyNode>();
    if (Array.isArray(rawNodes)) {
      for (const entry of rawNodes) {
        const node = normalizeNodeEntry(entry);
        if (node && !nodeMap.has(node.id)) {
          nodeMap.set(node.id, node);
        }
      }
    } else if (isPlainObject(rawNodes)) {
      for (const [key, entry] of Object.entries(rawNodes)) {
        const node = normalizeNodeEntry(entry, key);
        if (node && !nodeMap.has(node.id)) {
          nodeMap.set(node.id, node);
        }
      }
    }

    const edges: GraphifyEdge[] = [];
    if (Array.isArray(rawEdges)) {
      for (const entry of rawEdges) {
        const edge = normalizeEdgeEntry(entry);
        if (edge) {
          edges.push(edge);
        }
      }
    }

    // If nodes field was omitted but edges were provided, synthesize node records
    if (nodeMap.size === 0 && edges.length > 0 && rawNodes === undefined) {
      for (const e of edges) {
        if (!nodeMap.has(e.source)) {
          nodeMap.set(e.source, { id: e.source, label: e.source });
        }
        if (!nodeMap.has(e.target)) {
          nodeMap.set(e.target, { id: e.target, label: e.target });
        }
      }
    }

    const nodes = [...nodeMap.values()].sort((a, b) =>
      compareCodeUnits(a.id, b.id),
    );
    edges.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === "EXTRACTED" ? -1 : 1;
      }
      const sDiff = compareCodeUnits(a.source, b.source);
      if (sDiff !== 0) return sDiff;
      const tDiff = compareCodeUnits(a.target, b.target);
      if (tDiff !== 0) return tDiff;
      return compareCodeUnits(a.relation ?? "", b.relation ?? "");
    });

    let extractedEdges = 0;
    let inferredEdges = 0;
    let crossGroupEdges = 0;
    const inDeg = new Map<string, number>();
    const outDeg = new Map<string, number>();

    for (const e of edges) {
      if (e.kind === "EXTRACTED") extractedEdges++;
      else inferredEdges++;
      outDeg.set(e.source, (outDeg.get(e.source) ?? 0) + 1);
      inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1);

      const srcGroup = nodeMap.get(e.source)?.group ?? nodeMap.get(e.source)?.layer;
      const tgtGroup = nodeMap.get(e.target)?.group ?? nodeMap.get(e.target)?.layer;
      if (srcGroup && tgtGroup && srcGroup !== tgtGroup) {
        crossGroupEdges++;
      }
    }

    const groupSet = new Set<string>();
    for (const n of nodes) {
      const g = n.group ?? n.layer;
      if (g) groupSet.add(g);
    }
    const groups = [...groupSet].sort(compareCodeUnits);

    const topHubs: GraphifyHubEntry[] = nodes
      .map((n) => {
        const iDeg = inDeg.get(n.id) ?? 0;
        const oDeg = outDeg.get(n.id) ?? 0;
        const g = n.group ?? n.layer;
        return {
          id: n.id,
          label: n.label,
          degree: iDeg + oDeg,
          inDegree: iDeg,
          outDegree: oDeg,
          ...(g ? { group: g } : {}),
        };
      })
      .filter((h) => h.degree > 0)
      .sort((a, b) => {
        if (b.degree !== a.degree) return b.degree - a.degree;
        return compareCodeUnits(a.id, b.id);
      })
      .slice(0, 5);

    return {
      available: true,
      sourcePath: normCandidate,
      nodes,
      edges,
      summary: {
        totalNodes: nodes.length,
        totalEdges: edges.length,
        extractedEdges,
        inferredEdges,
        crossGroupEdges,
        groups,
        topHubs,
      },
    };
  }

  return emptyResult("missing");
}

export function renderGraphifySvg(
  graph: GraphifyLoadResult,
  options?: GraphifySvgOptions,
): string {
  const width =
    typeof options?.width === "number" && Number.isFinite(options.width)
      ? Math.max(360, Math.min(2400, Math.round(options.width)))
      : DEFAULT_SVG_WIDTH;
  const maxNodes =
    typeof options?.maxNodes === "number" && Number.isFinite(options.maxNodes)
      ? Math.max(1, Math.min(500, Math.trunc(options.maxNodes)))
      : DEFAULT_MAX_NODES;
  const maxEdges =
    typeof options?.maxEdges === "number" && Number.isFinite(options.maxEdges)
      ? Math.max(0, Math.min(2000, Math.trunc(options.maxEdges)))
      : DEFAULT_MAX_EDGES;
  const title = options?.title?.trim() || "Architecture & AST Call Graph";

  if (!graph.available || graph.nodes.length === 0) {
    const emptyDesc = !graph.available
      ? `Graph data unavailable (${graph.reason ?? "missing"}).`
      : "Graph contains 0 nodes.";
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeXml(title)}" viewBox="0 0 ${width} 140">`,
      `  <title>${escapeXml(title)}</title>`,
      `  <desc>${escapeXml(emptyDesc)}</desc>`,
      `  <style>`,
      `    .g-bg { fill: #0f172a; stroke: #334155; stroke-width: 1; }`,
      `    .g-title { font: 600 14px system-ui, -apple-system, sans-serif; fill: #e2e8f0; }`,
      `    .g-muted { font: 400 12px system-ui, -apple-system, sans-serif; fill: #94a3b8; }`,
      `  </style>`,
      `  <rect class="g-bg" x="0.5" y="0.5" width="${width - 1}" height="139" rx="8"/>`,
      `  <text class="g-title" x="20" y="34">${escapeXml(title)}</text>`,
      `  <text class="g-muted" x="20" y="64">${escapeXml(emptyDesc)}</text>`,
      `</svg>`,
    ].join("\n");
  }

  // Group nodes deterministically by group ?? layer ?? "default", sorted by id
  const grouped = new Map<string, GraphifyNode[]>();
  const sortedNodes = [...graph.nodes].sort((a, b) => {
    const ga = a.group ?? a.layer ?? "default";
    const gb = b.group ?? b.layer ?? "default";
    const gDiff = compareCodeUnits(ga, gb);
    if (gDiff !== 0) return gDiff;
    return compareCodeUnits(a.id, b.id);
  });

  const keptNodes = sortedNodes.slice(0, maxNodes);
  const keptIdSet = new Set(keptNodes.map((n) => n.id));
  for (const n of keptNodes) {
    const g = n.group ?? n.layer ?? "default";
    const list = grouped.get(g);
    if (list) list.push(n);
    else grouped.set(g, [n]);
  }

  const groupKeys = [...grouped.keys()].sort(compareCodeUnits);
  const eligibleEdges = graph.edges
    .filter((e) => keptIdSet.has(e.source) && keptIdSet.has(e.target))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "EXTRACTED" ? -1 : 1;
      const sDiff = compareCodeUnits(a.source, b.source);
      if (sDiff !== 0) return sDiff;
      const tDiff = compareCodeUnits(a.target, b.target);
      if (tDiff !== 0) return tDiff;
      return compareCodeUnits(a.relation ?? "", b.relation ?? "");
    });
  const keptEdges = eligibleEdges.slice(0, maxEdges);

  const omittedNodes = Math.max(0, graph.nodes.length - keptNodes.length);
  const omittedEdges = Math.max(0, graph.edges.length - keptEdges.length);

  // Layout columns: up to 4 columns per row of groups
  const padX = 24;
  const headerH = 56;
  const footerH = omittedNodes > 0 || omittedEdges > 0 ? 34 : 18;
  const colCount = Math.min(Math.max(1, groupKeys.length), 4);
  const colGap = 24;
  const colW = Math.floor((width - padX * 2 - colGap * (colCount - 1)) / colCount);
  const nodeW = Math.max(110, colW - 20);
  const nodeH = 30;
  const nodeGapY = 10;
  const groupPadTop = 30;
  const groupPadBottom = 14;
  const rowGapY = 20;

  interface NodePos {
    x: number;
    y: number;
    w: number;
    h: number;
    node: GraphifyNode;
  }
  const positions = new Map<string, NodePos>();
  const groupBoxes: Array<{
    key: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }> = [];

  let cursorY = headerH + 12;
  for (let rowStart = 0; rowStart < groupKeys.length; rowStart += colCount) {
    const rowGroups = groupKeys.slice(rowStart, rowStart + colCount);
    let maxRowH = 0;
    for (let c = 0; c < rowGroups.length; c++) {
      const gKey = rowGroups[c]!;
      const gNodes = grouped.get(gKey) ?? [];
      const boxH =
        groupPadTop +
        gNodes.length * nodeH +
        Math.max(0, gNodes.length - 1) * nodeGapY +
        groupPadBottom;
      if (boxH > maxRowH) maxRowH = boxH;
      const boxX = padX + c * (colW + colGap);
      groupBoxes.push({
        key: gKey,
        x: boxX,
        y: cursorY,
        w: colW,
        h: boxH,
      });

      gNodes.forEach((node, idx) => {
        const nx = boxX + Math.round((colW - nodeW) / 2);
        const ny = cursorY + groupPadTop + idx * (nodeH + nodeGapY);
        positions.set(node.id, { x: nx, y: ny, w: nodeW, h: nodeH, node });
      });
    }
    cursorY += maxRowH + rowGapY;
  }

  const height = Math.max(180, cursorY + footerH);
  const desc = `${keptNodes.length} of ${graph.nodes.length} nodes and ${keptEdges.length} of ${graph.edges.length} edges (${graph.summary.extractedEdges} extracted, ${graph.summary.inferredEdges} inferred).`;

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeXml(title)}" viewBox="0 0 ${width} ${height}">`,
    `  <title>${escapeXml(title)}</title>`,
    `  <desc>${escapeXml(desc)}</desc>`,
    `  <style>`,
    `    .g-bg { fill: #0f172a; stroke: #334155; stroke-width: 1; }`,
    `    .g-title { font: 600 14px system-ui, -apple-system, sans-serif; fill: #f8fafc; }`,
    `    .g-legend-text { font: 500 11px system-ui, -apple-system, sans-serif; fill: #cbd5e1; }`,
    `    .g-group-box { fill: #1e293b; stroke: #334155; stroke-width: 1; }`,
    `    .g-group-label { font: 600 11px system-ui, -apple-system, sans-serif; fill: #93c5fd; }`,
    `    .g-node-rect { fill: #0f172a; stroke: #475569; stroke-width: 1.2; }`,
    `    .g-node-text { font: 500 11px ui-monospace, SFMono-Regular, monospace; fill: #e2e8f0; }`,
    `    .g-edge-extracted { fill: none; stroke: #38bdf8; stroke-width: 1.6; }`,
    `    .g-edge-inferred { fill: none; stroke: #fbbf24; stroke-width: 1.4; stroke-dasharray: 5 3; opacity: 0.72; }`,
    `    .g-badge-bg { fill: #334155; }`,
    `    .g-badge-text { font: 500 11px system-ui, -apple-system, sans-serif; fill: #f1f5f9; }`,
    `  </style>`,
    `  <rect class="g-bg" x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10"/>`,
    `  <text class="g-title" x="${padX}" y="28">${escapeXml(title)}</text>`,
    `  <g class="graphify-legend" transform="translate(${padX}, 44)">`,
    `    <line x1="0" y1="0" x2="22" y2="0" stroke="#38bdf8" stroke-width="1.6"/>`,
    `    <text class="g-legend-text" x="28" y="4">Extracted (${graph.summary.extractedEdges})</text>`,
    `    <line x1="150" y1="0" x2="172" y2="0" stroke="#fbbf24" stroke-width="1.4" stroke-dasharray="5 3" opacity="0.72"/>`,
    `    <text class="g-legend-text" x="178" y="4">Inferred (${graph.summary.inferredEdges})</text>`,
    `  </g>`,
  ];

  // Groups
  lines.push(`  <g class="graphify-groups">`);
  for (const gb of groupBoxes) {
    lines.push(
      `    <g>`,
      `      <rect class="g-group-box" x="${gb.x}" y="${gb.y}" width="${gb.w}" height="${gb.h}" rx="8"/>`,
      `      <text class="g-group-label" x="${gb.x + 10}" y="${gb.y + 19}">${escapeXml(truncateLabel(gb.key, 32))}</text>`,
      `    </g>`,
    );
  }
  lines.push(`  </g>`);

  // Edges (drawn below nodes or with subtle curve)
  lines.push(`  <g class="graphify-edges">`);
  for (const edge of keptEdges) {
    const src = positions.get(edge.source);
    const tgt = positions.get(edge.target);
    if (!src || !tgt) continue;
    const x1 = Math.round(src.x + src.w / 2);
    const y1 = Math.round(src.y + src.h / 2);
    const x2 = Math.round(tgt.x + tgt.w / 2);
    const y2 = Math.round(tgt.y + tgt.h / 2);
    const dx = Math.abs(x2 - x1);
    const curve = Math.max(24, Math.min(80, Math.round(dx * 0.35 + 20)));
    const d =
      edge.source === edge.target
        ? `M ${x1} ${y1} C ${x1 + 36} ${y1 - 24}, ${x1 + 36} ${y1 + 24}, ${x1} ${y1}`
        : `M ${x1} ${y1} C ${x1 + (x2 >= x1 ? curve : -curve)} ${y1}, ${x2 + (x2 >= x1 ? -curve : curve)} ${y2}, ${x2} ${y2}`;
    const isExtracted = edge.kind === "EXTRACTED";
    const cls = isExtracted ? "g-edge-extracted" : "g-edge-inferred";
    const attrs = isExtracted
      ? `stroke-width="1.6"`
      : `stroke-dasharray="5 3" opacity="0.72"`;
    const edgeTitle = `${edge.source} -> ${edge.target}${edge.relation ? ` (${edge.relation})` : ""} [${edge.kind}]`;
    lines.push(
      `    <path class="${cls}" data-edge-kind="${edge.kind}" ${attrs} d="${d}"><title>${escapeXml(edgeTitle)}</title></path>`,
    );
  }
  lines.push(`  </g>`);

  // Nodes
  const maxLabelChars = Math.max(12, Math.floor((nodeW - 16) / 6.8));
  lines.push(`  <g class="graphify-nodes">`);
  for (const pos of positions.values()) {
    const labelText = truncateLabel(pos.node.label, maxLabelChars);
    const nodeTitle = pos.node.file
      ? `${pos.node.label} (${pos.node.file})`
      : pos.node.label;
    lines.push(
      `    <g data-node-id="${escapeXml(pos.node.id)}">`,
      `      <title>${escapeXml(nodeTitle)}</title>`,
      `      <rect class="g-node-rect" x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="6"/>`,
      `      <text class="g-node-text" x="${pos.x + 8}" y="${pos.y + 19}">${escapeXml(labelText)}</text>`,
      `    </g>`,
    );
  }
  lines.push(`  </g>`);

  if (omittedNodes > 0 || omittedEdges > 0) {
    const badgeText = `+${omittedNodes} nodes / +${omittedEdges} edges omitted`;
    const badgeW = Math.min(width - padX * 2, badgeText.length * 7 + 20);
    const badgeY = height - 28;
    lines.push(
      `  <g class="graphify-overflow">`,
      `    <rect class="g-badge-bg" x="${padX}" y="${badgeY}" width="${badgeW}" height="20" rx="10"/>`,
      `    <text class="g-badge-text" x="${padX + 10}" y="${badgeY + 14}">${escapeXml(badgeText)}</text>`,
      `  </g>`,
    );
  }

  lines.push(`</svg>`);
  return lines.join("\n");
}
