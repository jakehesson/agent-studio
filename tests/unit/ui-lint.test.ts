import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runUiLintCli } from "../../src/cli/commands/ui-lint.js";
import { UI_LINT_RULE_IDS, runUiLint } from "../../src/templates/ui-lint.js";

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
  it("detects all 13 CSS and mockup HTML rules with accurate lines and severities", () => {
    assert.equal(UI_LINT_RULE_IDS.length, 13);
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

    // app.css .btn:hover is outside @media (hover: hover) -> 1 info summary finding
    const hoverFindings = byRule.get("unguarded-hover") ?? [];
    assert.equal(hoverFindings.length, 1);
    assert.equal(hoverFindings[0]?.severity, "info");
    assert.equal(hoverFindings[0]?.line, 4);
  });

  it("detects the 4 design-engineering motion/hover rules with exact positions and avoids false positives", () => {
    const repo = makeTempDir("av-uilint-motion-");

    writeFile(
      repo,
      "web/src/styles/motion.css",
      [
        ":focus-visible { outline: 2px solid currentColor; }",
        "@media (prefers-reduced-motion: reduce) { * { transition: none; } }",
        "/* .commented { transition: all 0.2s; transform: scale(0); } */",
        ".safe-vars { --transition-all: 0.2s; width: 120px; height: 40px; }",
        ".safe-stroke { transition: stroke-width 160ms ease, border-width 160ms ease, outline-width 160ms ease, line-height 160ms ease, scrollbar-width 160ms ease; }",
        ".safe-instant { transition: width 0ms ease, height 0s linear, opacity 120ms ease; }",
        ".safe-none { transition-property: none; }",
        ".safe-scale { filter: grayscale(0); transform: scale(0.95); scale: 0.98; }",
        ".safe-string::after { content: \"transition: all; scale(0); :hover\"; }",
        "@media (hover: hover) and (pointer: fine) { .guarded:hover { opacity: 0.9; } }",
        ".bad-all { transition: all 150ms ease; }",
        ".bad-all-multi { transition: opacity 120ms ease, all 200ms cubic-bezier(0.2, 0, 0, 1); }",
        ".bad-layout-trans { transition: width 180ms ease, max-height 220ms ease; }",
        ".bad-layout-prop { transition-property: margin-top; }",
        "@keyframes expandBox { from { left: 0; } to { left: 100px; stroke-width: 2px; } }",
        ".bad-scale-fn { transform: translateY(4px) scale(0); }",
        ".bad-scale-3d { transform: scale3d(0.0, 1, 1); }",
        ".bad-scale-prop { scale: 0; }",
        ".tap-risk-a:hover { opacity: 0.8; }",
        ".tap-risk-b:hover { opacity: 0.7; }",
      ].join("\n") + "\n",
    );

    writeFile(
      repo,
      "docs/mockups/motion/mockup.html",
      [
        "<!doctype html>",
        "<html>",
        '<head><meta name="viewport" content="width=device-width, initial-scale=1">',
        "<style>",
        "  :focus-visible { outline: 2px solid currentColor; }",
        "  .chip { transition: all 200ms ease; transform: scale(0); }",
        "  .bar { transition: padding-left 180ms ease; }",
        "  .chip:hover { opacity: 0.9; }",
        "</style>",
        "</head>",
        "<body><div>ok</div></body>",
        "</html>",
      ].join("\n") + "\n",
    );

    const report = runUiLint(repo);
    assert.equal(report.summary.errors, 0);

    const byRule = new Map<string, typeof report.findings>();
    for (const f of report.findings) {
      const list = byRule.get(f.ruleId) ?? [];
      list.push(f);
      byRule.set(f.ruleId, list);
    }

    const transitionAll = byRule.get("transition-all") ?? [];
    assert.equal(transitionAll.length, 3);
    assert.ok(transitionAll.every((f) => f.severity === "warn"));
    assert.equal(transitionAll[0]?.file, "docs/mockups/motion/mockup.html");
    assert.equal(transitionAll[0]?.line, 6);
    assert.equal(transitionAll[0]?.column, 11);
    assert.equal(transitionAll[1]?.file, "web/src/styles/motion.css");
    assert.equal(transitionAll[1]?.line, 11);
    assert.equal(transitionAll[1]?.column, 12);
    assert.equal(transitionAll[2]?.line, 12);
    assert.equal(transitionAll[2]?.column, 18);

    const layoutAnim = byRule.get("layout-property-animation") ?? [];
    assert.equal(layoutAnim.length, 5);
    assert.ok(layoutAnim.every((f) => f.severity === "warn"));
    assert.deepEqual(
      layoutAnim.map((f) => ({ file: f.file, line: f.line, column: f.column })),
      [
        { file: "docs/mockups/motion/mockup.html", line: 7, column: 10 },
        { file: "web/src/styles/motion.css", line: 13, column: 21 },
        { file: "web/src/styles/motion.css", line: 14, column: 20 },
        { file: "web/src/styles/motion.css", line: 15, column: 31 },
        { file: "web/src/styles/motion.css", line: 15, column: 47 },
      ],
    );

    const scaleZero = byRule.get("scale-zero-pop") ?? [];
    assert.equal(scaleZero.length, 4);
    assert.ok(scaleZero.every((f) => f.severity === "warn"));
    assert.deepEqual(
      scaleZero.map((f) => ({ file: f.file, line: f.line, column: f.column })),
      [
        { file: "docs/mockups/motion/mockup.html", line: 6, column: 50 },
        { file: "web/src/styles/motion.css", line: 16, column: 44 },
        { file: "web/src/styles/motion.css", line: 17, column: 28 },
        { file: "web/src/styles/motion.css", line: 18, column: 19 },
      ],
    );

    // At most 1 summary info finding per file; @media (hover: hover) block is excluded
    const unguardedHover = byRule.get("unguarded-hover") ?? [];
    assert.equal(unguardedHover.length, 2);
    assert.ok(unguardedHover.every((f) => f.severity === "info"));
    assert.equal(unguardedHover[0]?.file, "docs/mockups/motion/mockup.html");
    assert.equal(unguardedHover[0]?.line, 8);
    assert.match(unguardedHover[0]?.message ?? "", /^1 :hover selector outside/);
    assert.equal(unguardedHover[1]?.file, "web/src/styles/motion.css");
    assert.equal(unguardedHover[1]?.line, 19);
    assert.match(unguardedHover[1]?.message ?? "", /^2 :hover selectors outside/);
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
