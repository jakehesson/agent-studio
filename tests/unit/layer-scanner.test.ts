import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getArchitecturePreset } from "../../src/schema/team.js";
import { evaluateFitnessStatus } from "../../src/templates/fitness.js";
import {
  scanArchitectureLayers,
  scanLayerImports,
  writeLayerBaseline,
} from "../../src/templates/layer-scanner.js";

describe("S1-161: Built-In Zero-Install Layer Import Scanner", () => {
  let tmpRoot: string;

  function makeRepo(prefix = "repo-"): string {
    return fs.mkdtempSync(path.join(tmpRoot, prefix));
  }

  function writeRepoFile(
    repoRoot: string,
    relPosix: string,
    content: string,
  ): void {
    const abs = path.join(repoRoot, ...relPosix.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "av-layer-scanner-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("allows valid IDesign closed-layer calls and exempts async/events edges", () => {
    const repo = makeRepo();
    const arch = getArchitecturePreset("idesign").profile;

    writeRepoFile(
      repo,
      "src/clients/cli.ts",
      [
        'import { runUseCase } from "../managers/order-manager.js";',
        'import { logInfo } from "../utilities/logger.js";',
        'import "./helper.js";',
        "export const ok = () => runUseCase() + logInfo();",
      ].join("\n"),
    );
    writeRepoFile(repo, "src/clients/helper.ts", "export const h = 1;\n");
    writeRepoFile(
      repo,
      "src/managers/order-manager.ts",
      [
        'import { calcPrice } from "../engines/pricing-engine.js";',
        'import { saveOrder } from "../resource-access/order-repo";',
        'import { notifySibling } from "./billing-manager.js";',
        "export const runUseCase = () => calcPrice() + saveOrder() + notifySibling();",
      ].join("\n"),
    );
    writeRepoFile(
      repo,
      "src/managers/billing-manager.ts",
      "export const notifySibling = () => 1;\n",
    );
    writeRepoFile(
      repo,
      "src/engines/pricing-engine.ts",
      [
        'import { loadRates } from "../resource-access/order-repo/index.js";',
        'import type { ManagerEvent } from "../managers/order-manager.js";',
        "export const calcPrice = () => loadRates();",
      ].join("\n"),
    );
    writeRepoFile(
      repo,
      "src/resource-access/order-repo/index.ts",
      [
        'import { db } from "../../resources/db.js";',
        "export const saveOrder = () => db;",
        "export const loadRates = () => db;",
      ].join("\n"),
    );
    writeRepoFile(repo, "src/resources/db.ts", "export const db = 42;\n");
    writeRepoFile(
      repo,
      "src/utilities/logger.ts",
      "export const logInfo = () => 0;\n",
    );

    const report = scanArchitectureLayers(repo, arch, { mode: "error" });
    assert.equal(report.ok, true);
    assert.equal(report.status, "pass");
    assert.equal(report.violations.length, 0);
    assert.equal(report.scannedFiles, 8);
    assert.ok(report.scannedEdges >= 7);
    // managers->managers (async) + engines->managers (events)
    assert.equal(report.asyncOrEventEdges, 2);
    assert.equal(report.truncated, false);
  });

  it("flags forbidden IDesign layer skips across ES, CJS, dynamic import, and re-exports", () => {
    const repo = makeRepo();
    const arch = getArchitecturePreset("idesign").profile;

    writeRepoFile(
      repo,
      "src/clients/bad-client.ts",
      [
        'import { queryDb } from "../resource-access/repo.js";',
        'const eng = require("../engines/rule");',
        "export { secret } from '../resources/pool.mjs';",
        'export const dyn = () => import("../managers/ok");',
        "export const run = () => queryDb() + eng;",
      ].join("\n"),
    );
    writeRepoFile(repo, "src/managers/ok.ts", "export const ok = 1;\n");
    writeRepoFile(repo, "src/engines/rule.cts", "export const r = 1;\n");
    writeRepoFile(
      repo,
      "src/engines/bridge.cjs",
      'const c = require("../clients/bad-client.js");\nmodule.exports = c;\n',
    );
    writeRepoFile(
      repo,
      "src/resource-access/repo.ts",
      "export const queryDb = () => 1;\n",
    );
    writeRepoFile(
      repo,
      "src/resources/pool.mts",
      "export const secret = 1;\n",
    );

    const warnReport = scanArchitectureLayers(repo, arch, { mode: "warn" });
    assert.equal(warnReport.ok, true);
    assert.equal(warnReport.status, "warn");
    assert.deepEqual(
      warnReport.violations.map((v) => v.edgeKey),
      [
        "src/clients/bad-client.ts->src/engines/rule.cts",
        "src/clients/bad-client.ts->src/resource-access/repo.ts",
        "src/clients/bad-client.ts->src/resources/pool.mts",
        "src/engines/bridge.cjs->src/clients/bad-client.ts",
      ],
    );

    const errReport = scanLayerImports(repo, arch, { mode: "error" });
    assert.equal(errReport.ok, false);
    assert.equal(errReport.status, "fail");
    assert.equal(errReport.violations.length, 4);

    const offReport = scanArchitectureLayers(repo, arch, { mode: "off" });
    assert.equal(offReport.ok, true);
    assert.equal(offReport.status, "pass");
    assert.equal(offReport.violations.length, 4);
  });

  it("ignores commented-out imports and string/regex literals without false positives", () => {
    const repo = makeRepo();
    const arch = getArchitecturePreset("idesign").profile;

    writeRepoFile(
      repo,
      "src/clients/comments.ts",
      [
        '// import { bad1 } from "../resource-access/db.js";',
        "/* import { bad2 } from '../resources/raw.js';",
        '   const x = require("../engines/hidden.js"); */',
        'const doc = "import { bad3 } from \'../resource-access/db.js\'";',
        "const url = 'https://example.com'; // import('../resources/raw.js')",
        "const re = /\\/\\*/;",
        'import type { DbRow } from "../resource-access/db.js";',
        "export type Row = DbRow;",
      ].join("\n"),
    );
    writeRepoFile(
      repo,
      "src/resource-access/db.ts",
      "export interface DbRow { id: string; }\n",
    );
    writeRepoFile(repo, "src/resources/raw.ts", "export const raw = 1;\n");
    writeRepoFile(
      repo,
      "src/engines/hidden.ts",
      "export const hidden = 1;\n",
    );

    const report = scanArchitectureLayers(repo, arch, { mode: "error" });
    assert.equal(report.violations.length, 1);
    assert.equal(
      report.violations[0]?.edgeKey,
      "src/clients/comments.ts->src/resource-access/db.ts",
    );
    assert.equal(report.violations[0]?.line, 7);
    assert.equal(report.violations[0]?.isTypeOnly, true);
  });

  it("supports baselineFile suppression, writeLayerBaseline round-trip, and traversal rejection", () => {
    const repo = makeRepo();
    const arch = getArchitecturePreset("idesign").profile;
    arch.fitnessFunctions = {
      mode: "error",
      linter: "builtin-ts",
      baselineFile: "docs/layer-baseline.json",
    };

    writeRepoFile(
      repo,
      "src/clients/legacy.ts",
      'import { db } from "../resources/db.js";\nexport const v = db;\n',
    );
    writeRepoFile(repo, "src/resources/db.ts", "export const db = 1;\n");

    const initial = scanArchitectureLayers(repo, arch);
    assert.equal(initial.ok, false);
    assert.equal(initial.status, "fail");
    assert.equal(initial.violations.length, 1);
    assert.equal(initial.baselinePath, "docs/layer-baseline.json");

    const written = writeLayerBaseline(repo, initial);
    assert.equal(written.count, 1);
    assert.equal(written.baselineFile, "docs/layer-baseline.json");

    const suppressed = scanArchitectureLayers(repo, arch);
    assert.equal(suppressed.ok, true);
    assert.equal(suppressed.status, "pass");
    assert.equal(suppressed.violations.length, 0);
    assert.equal(suppressed.baselineSuppressed, 1);
    assert.equal(suppressed.suppressedCount, 1);

    assert.throws(
      () =>
        scanArchitectureLayers(repo, arch, {
          baselineFile: "../outside-baseline.json",
        }),
      /Invalid baseline file path|Path traversal blocked/,
    );
    assert.throws(
      () => writeLayerBaseline(repo, initial, "../escape.json"),
      /Invalid baseline file path|Path traversal blocked/,
    );
  });

  it("enforces bounded caps, ignores build/dot directories, and rejects escaping symlinks", () => {
    const repo = makeRepo();
    const outside = makeRepo("outside-");
    const arch = getArchitecturePreset("idesign").profile;

    writeRepoFile(outside, "secret.ts", "export const s = 1;\n");
    writeRepoFile(
      repo,
      "node_modules/pkg/index.ts",
      'import "../../src/resources/db.js";\n',
    );
    writeRepoFile(
      repo,
      ".agent-team/generated.ts",
      'import "../src/resources/db.js";\n',
    );
    writeRepoFile(
      repo,
      "src/clients/a.ts",
      'import { db } from "../resources/db.js";\nexport const a = db;\n',
    );
    writeRepoFile(repo, "src/resources/db.ts", "export const db = 1;\n");

    let symlinkCreated = false;
    try {
      fs.symlinkSync(
        path.join(outside, "secret.ts"),
        path.join(repo, "src", "clients", "escaped-link.ts"),
      );
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlink creation
    }

    const normal = scanArchitectureLayers(repo, arch, { mode: "warn" });
    assert.equal(normal.scannedFiles, 2);
    assert.equal(normal.violations.length, 1);
    if (symlinkCreated) {
      assert.equal(normal.skippedSymlinks, 1);
    }

    const capped = scanArchitectureLayers(repo, arch, {
      mode: "warn",
      maxFiles: 1,
    });
    assert.equal(capped.truncated, true);
    assert.equal(capped.scannedFiles, 1);
  });

  it("continues scanning remaining repository when oversized files or >maxDepth branches appear before src/", () => {
    const repo = makeRepo("caps-continue-");
    const arch = getArchitecturePreset("idesign").profile;

    // Alphabetically before "src/" so both truncation triggers fire before visiting src/
    writeRepoFile(repo, "aaa-huge.ts", "x".repeat(256));
    writeRepoFile(repo, "aaa-deep/l1/l2/too-deep.ts", "export const d = 1;\n");
    writeRepoFile(
      repo,
      "src/clients/bad.ts",
      'import { db } from "../resources/db.js";\nexport const bad = db;\n',
    );
    writeRepoFile(repo, "src/resources/db.ts", "export const db = 1;\n");

    const byteLimited = scanArchitectureLayers(repo, arch, {
      mode: "error",
      maxFileBytes: 64,
    });
    assert.equal(byteLimited.truncated, true);
    assert.equal(byteLimited.ok, false);
    assert.equal(byteLimited.status, "fail");
    assert.equal(byteLimited.violations.length, 1);
    assert.equal(
      byteLimited.violations[0]?.edgeKey,
      "src/clients/bad.ts->src/resources/db.ts",
    );

    const depthLimited = scanArchitectureLayers(repo, arch, {
      mode: "error",
      maxDepth: 2,
    });
    assert.equal(depthLimited.truncated, true);
    assert.equal(depthLimited.ok, false);
    assert.equal(depthLimited.status, "fail");
    assert.equal(depthLimited.violations.length, 1);
    assert.equal(
      depthLimited.violations[0]?.edgeKey,
      "src/clients/bad.ts->src/resources/db.ts",
    );
  });

  it("resolves builtin-ts as always-installed in fitness.ts without displacing auto external linter priority", () => {
    const nodeRepo = makeRepo("fit-node-");
    writeRepoFile(
      nodeRepo,
      "package.json",
      JSON.stringify({
        name: "svc",
        devDependencies: { "dependency-cruiser": "^16.0.0" },
      }),
    );
    writeRepoFile(nodeRepo, ".dependency-cruiser.cjs", "module.exports = {};\n");

    const autoStatus = evaluateFitnessStatus(nodeRepo, {
      mode: "warn",
      linter: "auto",
    });
    assert.equal(autoStatus.configured?.resolvedLinter, "dependency-cruiser");
    assert.equal(autoStatus.configured?.installed, true);

    const emptyRepo = makeRepo("fit-empty-");
    const builtinWithLayers = evaluateFitnessStatus(
      emptyRepo,
      { mode: "error", linter: "builtin-ts" },
      undefined,
      { archLayersCount: 6 },
    );
    assert.equal(builtinWithLayers.configured?.resolvedLinter, "builtin-ts");
    assert.equal(builtinWithLayers.configured?.installed, true);
    assert.equal(builtinWithLayers.configured?.configPresent, true);

    const builtinWithoutLayers = evaluateFitnessStatus(
      emptyRepo,
      { mode: "warn", linter: "builtin-ts" },
      undefined,
      { archLayersCount: 0 },
    );
    assert.equal(builtinWithoutLayers.configured?.resolvedLinter, "builtin-ts");
    assert.equal(builtinWithoutLayers.configured?.installed, true);
    assert.equal(builtinWithoutLayers.configured?.configPresent, false);
  });
});
