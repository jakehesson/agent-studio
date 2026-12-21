import fs from "node:fs";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
} from "../../compiler/shared.js";
import {
  loadGraphifyJson,
  renderGraphifySvg,
  type GraphifyLoadResult,
} from "../../templates/graphify.js";

export interface GraphifyCliOptions {
  setExitCode?: boolean;
}

export interface GraphifyCliResult {
  loaded: GraphifyLoadResult;
  svg?: string;
  writtenPath?: string;
  exitCode: number;
}

function requireValue(flag: string, next: string | undefined): string {
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return next;
}

function parsePositiveInt(flag: string, raw: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${flag} value "${raw}". Expected a positive integer.`);
  }
  return n;
}

function parseGraphifyArgs(args: string[]): {
  projectDir: string;
  inputPath?: string;
  svg: boolean;
  outPath?: string;
  json: boolean;
  maxNodes?: number;
  maxEdges?: number;
  title?: string;
} {
  let projectDir = process.cwd();
  let inputPath: string | undefined;
  let svg = false;
  let outPath: string | undefined;
  let json = false;
  let maxNodes: number | undefined;
  let maxEdges: number | undefined;
  let title: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (token === "--json") {
      json = true;
    } else if (token === "--svg") {
      svg = true;
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        outPath = next;
        i++;
      }
    } else if (token.startsWith("--svg=")) {
      svg = true;
      const val = token.slice("--svg=".length).trim();
      if (val) outPath = val;
    } else if (token === "--out") {
      outPath = requireValue("--out", args[++i]);
      svg = true;
    } else if (token.startsWith("--out=")) {
      outPath = token.slice("--out=".length).trim();
      if (!outPath) throw new Error("Missing value for --out=.");
      svg = true;
    } else if (token === "--project" || token === "--dir") {
      projectDir = requireValue(token, args[++i]);
    } else if (token.startsWith("--project=")) {
      projectDir = token.slice("--project=".length);
    } else if (token.startsWith("--dir=")) {
      projectDir = token.slice("--dir=".length);
    } else if (token === "--input") {
      inputPath = requireValue("--input", args[++i]);
    } else if (token.startsWith("--input=")) {
      inputPath = token.slice("--input=".length);
    } else if (token === "--max-nodes") {
      maxNodes = parsePositiveInt("--max-nodes", requireValue("--max-nodes", args[++i]));
    } else if (token.startsWith("--max-nodes=")) {
      maxNodes = parsePositiveInt("--max-nodes", token.slice("--max-nodes=".length));
    } else if (token === "--max-edges") {
      maxEdges = parsePositiveInt("--max-edges", requireValue("--max-edges", args[++i]));
    } else if (token.startsWith("--max-edges=")) {
      maxEdges = parsePositiveInt("--max-edges", token.slice("--max-edges=".length));
    } else if (token === "--title") {
      title = requireValue("--title", args[++i]);
    } else if (token.startsWith("--title=")) {
      title = token.slice("--title=".length);
    } else {
      throw new Error(`Unknown graphify option: ${token}`);
    }
  }

  return {
    projectDir: path.resolve(projectDir),
    ...(inputPath ? { inputPath } : {}),
    svg,
    ...(outPath ? { outPath } : {}),
    json,
    ...(maxNodes !== undefined ? { maxNodes } : {}),
    ...(maxEdges !== undefined ? { maxEdges } : {}),
    ...(title ? { title } : {}),
  };
}

function writeSvgSafe(projectRoot: string, relOut: string, svg: string): string {
  const absOut = assertContainedPath(projectRoot, relOut, "graphify svg output");
  if (isSymlinkEscapingBase(projectRoot, absOut, "graphify svg output")) {
    throw new Error(`Symlink escape blocked for graphify output: ${relOut}`);
  }
  try {
    const st = fs.lstatSync(absOut);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked output path: ${relOut}`);
    }
    if (st.isDirectory()) {
      throw new Error(`Output path is a directory: ${relOut}`);
    }
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, svg, "utf8");
  return absOut;
}

function formatGraphifyText(loaded: GraphifyLoadResult): string {
  if (!loaded.available) {
    return `[agent-studio] graphify: unavailable (${loaded.reason ?? "missing"})\n`;
  }
  const s = loaded.summary;
  const lines = [
    `[agent-studio] graphify loaded ${loaded.sourcePath ?? "graph.json"}`,
    `  Nodes: ${s.totalNodes} · Edges: ${s.totalEdges} (EXTRACTED=${s.extractedEdges}, INFERRED=${s.inferredEdges}, cross-group=${s.crossGroupEdges})`,
    `  Groups: ${s.groups.length > 0 ? s.groups.join(", ") : "none"}`,
  ];
  if (s.topHubs.length > 0) {
    lines.push(
      `  Top Hubs: ${s.topHubs.map((h) => `${h.label}(deg=${h.degree})`).join(", ")}`,
    );
  }
  return lines.join("\n") + "\n";
}

export async function runGraphifyCli(
  args: string[],
  options?: GraphifyCliOptions,
): Promise<GraphifyCliResult> {
  const parsed = parseGraphifyArgs(args);
  const loaded = loadGraphifyJson(parsed.projectDir, parsed.inputPath);

  const errorReasons = new Set(["unsafe_path", "too_large", "invalid_json", "invalid_schema"]);
  const exitCode = loaded.reason && errorReasons.has(loaded.reason) ? 1 : 0;

  let svg: string | undefined;
  let writtenPath: string | undefined;

  if (parsed.svg) {
    svg = renderGraphifySvg(loaded, {
      ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
      ...(parsed.maxEdges !== undefined ? { maxEdges: parsed.maxEdges } : {}),
      ...(parsed.title ? { title: parsed.title } : {}),
    });
    if (parsed.outPath && exitCode === 0) {
      writtenPath = writeSvgSafe(parsed.projectDir, parsed.outPath, svg);
    }
  }

  if (parsed.json) {
    process.stdout.write(
      JSON.stringify(
        writtenPath ? { ...loaded, svgWrittenPath: writtenPath } : loaded,
        null,
        2,
      ) + "\n",
    );
  } else if (svg && !parsed.outPath) {
    process.stdout.write(svg + "\n");
  } else if (writtenPath) {
    process.stdout.write(
      `[agent-studio] graphify wrote SVG (${loaded.summary.totalNodes} nodes, ${loaded.summary.totalEdges} edges) -> ${writtenPath}\n`,
    );
  } else {
    process.stdout.write(formatGraphifyText(loaded));
  }

  if (exitCode !== 0 && options?.setExitCode !== false) {
    process.exitCode = exitCode;
  }

  return {
    loaded,
    ...(svg ? { svg } : {}),
    ...(writtenPath ? { writtenPath } : {}),
    exitCode,
  };
}
