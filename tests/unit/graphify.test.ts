import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runGraphifyCli } from "../../src/cli/commands/graphify.js";
import {
  loadGraphifyJson,
  renderGraphifySvg,
} from "../../src/templates/graphify.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("T2.3: Graphify AST Adapter & CSP-Safe Inline SVG", () => {
  it("degrades gracefully when graph.json is absent", () => {
    const repo = makeTempDir("av-graphify-missing-");
    const res = loadGraphifyJson(repo);
    assert.equal(res.available, false);
    assert.equal(res.reason, "missing");
    assert.deepEqual(res.nodes, []);
    assert.deepEqual(res.edges, []);

    const svg = renderGraphifySvg(res);
    assert.match(svg, /^<svg\b[^>]*role="img"/);
    assert.match(svg, /Graph data unavailable \(missing\)\./);
    assert.equal(svg.includes("<script"), false);
    assert.equal(svg.includes("<foreignObject"), false);
  });

  it("loads .graphify/graph.json fallback, normalizes EXTRACTED vs INFERRED edges, and computes hubs/coupling", () => {
    const repo = makeTempDir("av-graphify-load-");
    const graphDir = path.join(repo, ".graphify");
    fs.mkdirSync(graphDir, { recursive: true });
    fs.writeFileSync(
      path.join(graphDir, "graph.json"),
      JSON.stringify({
        nodes: [
          { id: "cli/index.ts", label: "CLI Entry", group: "server-cli-mcp" },
          { id: "compiler/sync.ts", label: "Sync", group: "compiler" },
          { id: "board/store.ts", label: "Board Store", layer: "board" },
        ],
        links: [
          {
            source: "cli/index.ts",
            target: "compiler/sync.ts",
            kind: "EXTRACTED",
            relation: "imports",
          },
          {
            source: "cli/index.ts",
            target: "board/store.ts",
            confidence_tag: "INFERRED",
            confidence: 0.78,
          },
          {
            source: "compiler/sync.ts",
            target: "board/store.ts",
          },
        ],
      }),
      "utf8",
    );

    const res = loadGraphifyJson(repo);
    assert.equal(res.available, true);
    assert.equal(res.sourcePath, ".graphify/graph.json");
    assert.equal(res.summary.totalNodes, 3);
    assert.equal(res.summary.totalEdges, 3);
    assert.equal(res.summary.extractedEdges, 1);
    assert.equal(res.summary.inferredEdges, 2);
    assert.equal(res.summary.crossGroupEdges, 3);
    assert.deepEqual(res.summary.groups, ["board", "compiler", "server-cli-mcp"]);
    assert.equal(res.summary.topHubs[0]?.degree, 2);
  });

  it("renders deterministic CSP-safe inline SVG with non-color edge encoding, XML escaping, and overflow caps", () => {
    const repo = makeTempDir("av-graphify-svg-");
    const nodes = [
      { id: "n1", label: '<script>alert("xss")</script> & hub', group: "A & B" },
      { id: "n2", label: "worker", group: "A & B" },
      { id: "n3", label: "store", group: "C" },
      { id: "n4", label: "dropped", group: "Z" },
    ];
    const links = [
      { source: "n1", target: "n2", kind: "EXTRACTED" },
      { source: "n2", target: "n3", kind: "INFERRED" },
      { source: "n1", target: "n3", kind: "INFERRED" },
    ];
    fs.writeFileSync(
      path.join(repo, "graph.json"),
      JSON.stringify({ nodes, links }),
      "utf8",
    );

    const loaded = loadGraphifyJson(repo);
    const svg = renderGraphifySvg(loaded, {
      maxNodes: 3,
      maxEdges: 2,
      title: 'Audit <Graph> & "Trace"',
    });

    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" role="img"/);
    assert.match(svg, /<title>Audit &lt;Graph&gt; &amp; &quot;Trace&quot;<\/title>/);
    assert.match(svg, /<desc>/);
    // XML escaping prevents injected <script> tag
    assert.equal(/<script\b/i.test(svg), false);
    assert.equal(/<foreignObject\b/i.test(svg), false);
    assert.equal(/href=/i.test(svg), false);
    assert.match(svg, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);

    // Non-color encoding: solid EXTRACTED + dashed INFERRED + legend
    assert.match(svg, /data-edge-kind="EXTRACTED"[^>]*stroke-width="1\.6"/);
    assert.match(svg, /data-edge-kind="INFERRED"[^>]*stroke-dasharray="5 3"/);
    assert.match(svg, /Extracted \(1\)/);
    assert.match(svg, /Inferred \(2\)/);

    // Overflow badge
    assert.match(svg, /\+1 nodes \/ \+1 edges omitted/);

    // Deterministic output on repeat render
    assert.equal(
      svg,
      renderGraphifySvg(loaded, {
        maxNodes: 3,
        maxEdges: 2,
        title: 'Audit <Graph> & "Trace"',
      }),
    );
  });

  it("refuses path traversal, oversized files, invalid JSON/schema, and supports CLI --svg --out", async () => {
    const repo = makeTempDir("av-graphify-sec-");

    assert.equal(loadGraphifyJson(repo, "../escape.json").reason, "unsafe_path");

    fs.writeFileSync(path.join(repo, "bad.json"), "{not json", "utf8");
    assert.equal(loadGraphifyJson(repo, "bad.json").reason, "invalid_json");

    fs.writeFileSync(path.join(repo, "schema.json"), JSON.stringify([1, 2, 3]), "utf8");
    assert.equal(loadGraphifyJson(repo, "schema.json").reason, "invalid_schema");

    fs.writeFileSync(
      path.join(repo, "graph.json"),
      JSON.stringify({
        nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
        edges: [{ source: "a", target: "b", kind: "EXTRACTED" }],
      }),
      "utf8",
    );
    assert.equal(
      loadGraphifyJson(repo, "graph.json", { maxBytes: 10 }).reason,
      "too_large",
    );

    const cliSvg = await runGraphifyCli(
      ["--dir", repo, "--svg", "--out", "docs/mockups/audit/graph.svg"],
      { setExitCode: false },
    );
    assert.equal(cliSvg.exitCode, 0);
    assert.ok(cliSvg.writtenPath);
    const written = fs.readFileSync(cliSvg.writtenPath!, "utf8");
    assert.match(written, /<svg\b/);

    await assert.rejects(
      () =>
        runGraphifyCli(
          ["--dir", repo, "--svg", "--out", "../outside.svg"],
          { setExitCode: false },
        ),
      /Path traversal blocked/,
    );
  });
});
