#!/usr/bin/env node
/**
 * Quiet unit test runner for Agent Studio (`npm test`).
 * Uses `--test-reporter=dot` by default for concise passing output and full
 * diagnostics on failure; enable verbose `spec` output with `--verbose` or
 * `AGENT_STUDIO_VERBOSE_TESTS=1`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const UNIT_TEST_DIR = path.resolve("dist-test", "tests", "unit");

function collectUnitTestFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.js"))
    .map((entry) => path.join(dir, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

function main() {
  const allFiles = collectUnitTestFiles(UNIT_TEST_DIR);
  if (allFiles.length === 0) {
    process.stderr.write(
      `[run-tests] No compiled unit tests found under ${UNIT_TEST_DIR}. Run \`npm run build && tsc -p tsconfig.test.json\` first.\n`,
    );
    process.exit(1);
  }

  let verbose = process.env.AGENT_STUDIO_VERBOSE_TESTS === "1";
  let hasExplicitReporter = false;
  const passthroughFlags = [];
  const positionalFilters = [];

  for (const arg of process.argv.slice(2)) {
    if (arg === "--verbose") {
      verbose = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (arg === "--test-reporter" || arg.startsWith("--test-reporter=")) {
        hasExplicitReporter = true;
      }
      passthroughFlags.push(arg);
      continue;
    }
    positionalFilters.push(arg);
  }

  let selectedFiles = allFiles;
  if (positionalFilters.length > 0) {
    const matched = new Set();
    for (const filter of positionalFilters) {
      const normFilter = filter.replace(/\\/g, "/");
      const resolved = path.resolve(filter);
      if (fs.existsSync(resolved) && resolved.endsWith(".test.js")) {
        matched.add(resolved);
        continue;
      }
      for (const file of allFiles) {
        const base = path.basename(file);
        const normFile = file.replace(/\\/g, "/");
        if (
          base === filter ||
          base === `${filter}.test.js` ||
          normFile.endsWith(`/${normFilter}`) ||
          base.includes(filter)
        ) {
          matched.add(file);
        }
      }
    }
    selectedFiles = Array.from(matched).sort((a, b) => a.localeCompare(b));
    if (selectedFiles.length === 0) {
      process.stderr.write(
        `[run-tests] No unit test files matched filter(s): ${positionalFilters.join(", ")}\n`,
      );
      process.exit(1);
    }
  }

  const nodeArgs = ["--test"];
  if (!hasExplicitReporter) {
    nodeArgs.push(`--test-reporter=${verbose ? "spec" : "dot"}`);
  }
  nodeArgs.push(...passthroughFlags, ...selectedFiles);

  const res = spawnSync(process.execPath, nodeArgs, { stdio: "inherit" });
  if (res.error) {
    process.stderr.write(`[run-tests] Failed to launch node --test: ${res.error.message}\n`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

main();
