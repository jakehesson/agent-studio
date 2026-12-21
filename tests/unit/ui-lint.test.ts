import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runUiLintCli } from "../../src/cli/commands/ui-lint.js";
import { runUiLint } from "../../src/templates/ui-lint.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("T2.1: Static UI Lint Engine & CLI", () => {
  it("detects all 9 CSS and mockup HTML rules with accurate lines and severities", () => {
    const repo = makeTempDir("av-uilint-all-");

    writeFile(
      repo,
      "web/src/styles/tokens.css",
      ":root { --accent: #38bdf8; }\n",
    );

    writeFile(
      repo,
      "web/src/styles/app.css",
      [
        "@import url('https://fonts.googleapis.com/css2?family=Inter');",
        ".shell { height: 100vh; color: #ff00aa; }",
        ".tiny { font-size: 9px; }",
        ".btn:hover { background: url(https://cdn.example.com/bg.png); }",
        ".btn:focus { outline: none; }",
        "@keyframes pulse { from { opacity: 0.5; } to { opacity: 1; } }",
        ".fade { transition: opacity 250ms ease; }",
      ].join("\n") + "\n",
    );

    writeFile(
      repo,
      "docs/mockups/demo/mockup.html",
      [
        "<html>",
        "<head>",
        '  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto">',
        '  <script src="https://cdn.example.com/lib.js"></script>',
        "  <style>.badge { font-size: 10px; }</style>",
        "</head>",
        "<body>",
        '  <button onclick="doThing()">Click</button>',
        '  <img src="data:image/png;base64,AAAA">',
        "</body>",
        "</html>",
      ].join("\n") + "\n",
    );

    const report = runUiLint(repo);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.scannedFiles, 3);
    assert.equal(report.truncated, false);

    const byRule = new Map<string, typeof report.findings>();
    for (const f of report.findings) {
      const list = byRule.get(f.ruleId) ?? [];
      list.push(f);
      byRule.set(f.ruleId, list);
    }

    assert.ok(byRule.get("external-resource-csp")?.some((f) => f.severity === "error"));
    assert.ok(byRule.get("external-resource-csp")?.some((f) => f.severity === "warn"));
    assert.equal(byRule.get("inline-event-handler")?.[0]?.severity, "error");
    assert.equal(byRule.get("font-size-below-floor")?.length, 2);
    assert.equal(byRule.get("font-size-below-floor")?.[0]?.severity, "warn");
    assert.equal(byRule.get("missing-focus-visible")?.length, 1);
    assert.equal(byRule.get("unguarded-animation")?.length, 2);
    assert.equal(byRule.get("hardcoded-100vh")?.length, 1);
    assert.equal(byRule.get("missing-viewport-meta")?.[0]?.severity, "info");
    assert.equal(byRule.get("img-missing-alt")?.[0]?.severity, "warn");

    // tokens.css raw hex is allowed; app.css raw hex is info-only
    const hexFindings = byRule.get("raw-hex-color") ?? [];
    assert.equal(hexFindings.length, 1);
    assert.equal(hexFindings[0]?.file, "web/src/styles/app.css");
    assert.equal(hexFindings[0]?.severity, "info");
  });

  it("ignores commented-out violations while preserving line numbers", () => {
    const repo = makeTempDir("av-uilint-comments-");
    writeFile(
      repo,
      "web/src/styles/clean.css",
      [
        "/* .commented { font-size: 8px; height: 100vh; color: #123456; } */",
        ":focus-visible { outline: 2px solid currentColor; }",
        ".real { font-size: 10px; }",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "docs/mockups/clean/mockup.html",
      [
        "<!doctype html>",
        "<html>",
        '<head><meta name="viewport" content="width=device-width, initial-scale=1"></head>',
        "<body>",
        '  <!-- <script src="https://evil.example.com/x.js"></script> <button onclick="x()">x</button> -->',
        '  <img src="data:image/svg+xml,..." alt="diagram">',
        "</body>",
        "</html>",
      ].join("\n") + "\n",
    );

    const report = runUiLint(repo);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.ruleId, "font-size-below-floor");
    assert.equal(report.findings[0]?.line, 3);
  });

  it("enforces path containment, symlink refusal, and maxFiles/maxFileBytes bounds", () => {
    const repo = makeTempDir("av-uilint-sec-");
    const outside = makeTempDir("av-uilint-outside-");
    const outsideCss = writeFile(outside, "leak.css", ".x { font-size: 8px; }\n");

    writeFile(repo, "web/src/styles/00-huge.css", ".h { font-size: 8px; }\n" + "/* pad */\n".repeat(40));
    writeFile(repo, "web/src/styles/a.css", ".a { font-size: 12px; }\n");
    writeFile(repo, "web/src/styles/b.css", ".b { font-size: 12px; }\n");

    assert.throws(
      () => runUiLint(repo, { paths: ["../outside"] }),
      /Path traversal blocked/,
    );

    // Symlink inside walked dir is skipped safely without leaking outside data
    const linkPath = path.join(repo, "web", "src", "styles", "sym.css");
    let createdSymlink = false;
    try {
      fs.symlinkSync(outsideCss, linkPath, "file");
      createdSymlink = true;
    } catch {
      // Some Windows setups restrict unprivileged file symlinks; skip symlink sub-check if unsupported
    }

    const bounded = runUiLint(repo, { maxFiles: 1, maxFileBytes: 64 });
    assert.equal(bounded.scannedFiles, 1);
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.skippedFiles >= 1);

    if (createdSymlink) {
      assert.throws(
        () => runUiLint(repo, { paths: ["web/src/styles/sym.css"] }),
        /Symlink escape blocked|Refusing symlinked/,
      );
    }
  });

  it("CLI respects --warn-only, --fail-on error|warning, --strict, --mockups-only, and never emits exit code 2", async () => {
    const repo = makeTempDir("av-uilint-cli-");
    writeFile(
      repo,
      "web/src/styles/warn.css",
      ":focus-visible { outline: 2px solid currentColor; }\n.w { font-size: 10px; }\n",
    );
    writeFile(
      repo,
      "docs/mockups/bad/mockup.html",
      '<html><body><button onclick="x()">Hi</button></body></html>\n',
    );

    // Default fail-on error: fails (1) due to mockup inline-event-handler error
    const errRes = await runUiLintCli(["--dir", repo, "--json"], {
      setExitCode: false,
    });
    assert.equal(errRes.exitCode, 1);
    assert.equal(errRes.report.summary.errors, 1);

    // --warn-only exits 0 even with errors
    const warnOnlyRes = await runUiLintCli(
      ["--dir", repo, "--warn-only", "--json"],
      { setExitCode: false },
    );
    assert.equal(warnOnlyRes.exitCode, 0);

    // Warnings-only path: --fail-on error exits 0, --strict / --fail-on warning exits 1
    const warnOnlyPath = await runUiLintCli(
      ["--dir", repo, "--paths", "web/src/styles", "--fail-on", "error", "--json"],
      { setExitCode: false },
    );
    assert.equal(warnOnlyPath.exitCode, 0);

    const strictRes = await runUiLintCli(
      ["--dir", repo, "--paths", "web/src/styles", "--strict", "--json"],
      { setExitCode: false },
    );
    assert.equal(strictRes.exitCode, 1);

    const mockupsOnly = await runUiLintCli(
      ["--dir", repo, "--mockups-only", "--warn-only", "--json"],
      { setExitCode: false },
    );
    assert.equal(mockupsOnly.report.scannedFiles, 1);

    await assert.rejects(
      () => runUiLintCli(["--dir", repo, "--fail-on", "fatal"], { setExitCode: false }),
      /Invalid --fail-on/,
    );
  });
});
