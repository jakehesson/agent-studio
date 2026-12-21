import path from "node:path";
import {
  UI_LINT_RULE_IDS,
  runUiLint,
  type UiLintReport,
  type UiLintRuleId,
} from "../../templates/ui-lint.js";

export interface UiLintCliOptions {
  setExitCode?: boolean;
}

export interface UiLintCliResult {
  report: UiLintReport;
  exitCode: number;
}

type FailOnLevel = "error" | "warning";

function requireValue(flag: string, next: string | undefined): string {
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return next;
}

function parseRuleList(raw: string): UiLintRuleId[] {
  const valid = new Set<string>(UI_LINT_RULE_IDS);
  const out: UiLintRuleId[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (!id) continue;
    if (!valid.has(id)) {
      throw new Error(
        `Unknown ui-lint rule "${id}". Expected one of: ${UI_LINT_RULE_IDS.join(", ")}.`,
      );
    }
    if (!out.includes(id as UiLintRuleId)) {
      out.push(id as UiLintRuleId);
    }
  }
  if (out.length === 0) {
    throw new Error("Expected at least one rule ID for --rules.");
  }
  return out;
}

function parseFailOn(raw: string): FailOnLevel {
  const norm = raw.trim().toLowerCase();
  if (norm === "error" || norm === "errors") return "error";
  if (norm === "warning" || norm === "warnings" || norm === "warn") {
    return "warning";
  }
  throw new Error(
    `Invalid --fail-on value "${raw}". Expected "error" or "warning".`,
  );
}

function parseMinFontPx(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(
      `Invalid --min-font-px value "${raw}". Expected a positive number.`,
    );
  }
  return n;
}

function parseUiLintArgs(args: string[]): {
  projectDir: string;
  paths?: string[];
  mockupsOnly: boolean;
  rules?: UiLintRuleId[];
  minFontPx?: number;
  json: boolean;
  warnOnly: boolean;
  failOn: FailOnLevel;
} {
  let projectDir = process.cwd();
  const paths: string[] = [];
  let mockupsOnly = false;
  let rules: UiLintRuleId[] | undefined;
  let minFontPx: number | undefined;
  let json = false;
  let warnOnly = false;
  let failOn: FailOnLevel = "error";

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (token === "--json") {
      json = true;
    } else if (token === "--mockups-only") {
      mockupsOnly = true;
    } else if (token === "--warn-only") {
      warnOnly = true;
    } else if (token === "--strict") {
      failOn = "warning";
    } else if (token === "--project" || token === "--dir") {
      projectDir = requireValue(token, args[++i]);
    } else if (token.startsWith("--project=")) {
      projectDir = token.slice("--project=".length);
    } else if (token.startsWith("--dir=")) {
      projectDir = token.slice("--dir=".length);
    } else if (token === "--paths" || token === "--path") {
      const val = requireValue(token, args[++i]);
      for (const p of val.split(",")) {
        if (p.trim()) paths.push(p.trim());
      }
    } else if (token.startsWith("--paths=")) {
      for (const p of token.slice("--paths=".length).split(",")) {
        if (p.trim()) paths.push(p.trim());
      }
    } else if (token.startsWith("--path=")) {
      for (const p of token.slice("--path=".length).split(",")) {
        if (p.trim()) paths.push(p.trim());
      }
    } else if (token === "--rules") {
      rules = parseRuleList(requireValue("--rules", args[++i]));
    } else if (token.startsWith("--rules=")) {
      rules = parseRuleList(token.slice("--rules=".length));
    } else if (token === "--min-font-px") {
      minFontPx = parseMinFontPx(requireValue("--min-font-px", args[++i]));
    } else if (token.startsWith("--min-font-px=")) {
      minFontPx = parseMinFontPx(token.slice("--min-font-px=".length));
    } else if (token === "--fail-on") {
      failOn = parseFailOn(requireValue("--fail-on", args[++i]));
    } else if (token.startsWith("--fail-on=")) {
      failOn = parseFailOn(token.slice("--fail-on=".length));
    } else {
      throw new Error(`Unknown ui-lint option: ${token}`);
    }
  }

  return {
    projectDir: path.resolve(projectDir),
    ...(paths.length > 0 ? { paths } : {}),
    mockupsOnly,
    ...(rules ? { rules } : {}),
    ...(minFontPx !== undefined ? { minFontPx } : {}),
    json,
    warnOnly,
    failOn,
  };
}

function formatUiLintText(report: UiLintReport): string {
  const lines: string[] = [
    `[agent-studio] ui-lint scanned ${report.scannedFiles} file(s) (${report.skippedFiles} skipped${report.truncated ? ", truncated" : ""})`,
    `  Summary: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ${report.summary.infos} info(s)`,
  ];
  for (const f of report.findings) {
    lines.push(
      `  [${f.severity.toUpperCase()}] ${f.file}:${f.line}:${f.column} (${f.ruleId}) ${f.message}`,
    );
  }
  return lines.join("\n") + "\n";
}

export async function runUiLintCli(
  args: string[],
  options?: UiLintCliOptions,
): Promise<UiLintCliResult> {
  const parsed = parseUiLintArgs(args);
  const report = runUiLint(parsed.projectDir, {
    ...(parsed.paths ? { paths: parsed.paths } : {}),
    mockupsOnly: parsed.mockupsOnly,
    ...(parsed.rules ? { rules: parsed.rules } : {}),
    ...(parsed.minFontPx !== undefined ? { minFontPx: parsed.minFontPx } : {}),
  });

  const failedThreshold =
    !parsed.warnOnly &&
    (report.summary.errors > 0 ||
      (parsed.failOn === "warning" && report.summary.warnings > 0));
  const exitCode = failedThreshold ? 1 : 0;

  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(formatUiLintText(report));
  }

  if (exitCode !== 0 && options?.setExitCode !== false) {
    process.exitCode = exitCode;
  }

  return { report, exitCode };
}
