import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildDoctorReport,
  formatDoctorText,
  runDoctor,
} from "../../src/cli/commands/doctor.js";
import { runInit } from "../../src/cli/commands/init.js";
import {
  DOCTOR_GITIGNORE_BEGIN,
  DOCTOR_GITIGNORE_END,
  DoctorGitignoreBlockError,
  DoctorGitignorePlanStaleError,
  DoctorGitignoreValidationError,
  applyDoctorGitignore,
  assertSafeGitignorePattern,
  buildDoctorGitignoreReport,
  buildGitRmCachedCommand,
  inspectGitRepositorySync,
  previewDoctorGitignore,
  quoteGitArg,
  removeDoctorGitignore,
} from "../../src/compiler/gitignore.js";

const createdDirs: string[] = [];
const origHome = process.env.HOME;
const origStudioHome = process.env.AGENT_STUDIO_HOME;

function makeTempDir(prefix = "av-gi-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function setupIsolatedEnv(): string {
  const fakeHome = makeTempDir("av-gi-home-");
  process.env.HOME = fakeHome;
  process.env.AGENT_STUDIO_HOME = path.join(fakeHome, ".agent-studio");
  return fakeHome;
}

function gitCmd(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): void {
  gitCmd(dir, ["init"]);
  gitCmd(dir, ["config", "user.email", "doctor-test@example.com"]);
  gitCmd(dir, ["config", "user.name", "Doctor Test"]);
}

afterEach(() => {
  process.exitCode = undefined;
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
  else process.env.AGENT_STUDIO_HOME = origStudioHome;
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe("Doctor Gitignore & Solo Isolation (S1-124)", () => {
  it("discovers exclusive, shared_owned, shared_mixed, and optional_docs accurately and excludes custom/root docs", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-classify-");

    // Pre-existing AGENTS.md, GEMINI.md, and custom .claude/agents/custom.md before init
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Team Agents\n", "utf8");
    fs.writeFileSync(path.join(repo, "GEMINI.md"), "# Team Gemini\n", "utf8");
    fs.mkdirSync(path.join(repo, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".claude", "agents", "custom.md"),
      "# Custom Team Agent\n",
      "utf8",
    );

    await runInit(["--project", repo, "--quiet"]);

    const initialReport = buildDoctorGitignoreReport(repo);
    assert.equal(initialReport.status, "not_configured");
    assert.equal(initialReport.activeTarget, null);

    const byPattern = new Map(
      initialReport.entries.map((e) => [e.pattern, e]),
    );

    // Exclusive entries
    assert.equal(byPattern.get(".agent-team/")?.category, "exclusive");
    assert.equal(byPattern.get(".agent-team/")?.recommended, true);
    assert.equal(byPattern.get(".agent-studio/")?.category, "exclusive");
    assert.equal(byPattern.get("pipeline/board.json")?.category, "exclusive");
    assert.equal(
      byPattern.get("pipeline/board.json")?.coveredByExistingRule,
      true,
    );
    assert.equal(
      byPattern.get("pipeline/context-pool.json")?.category,
      "exclusive",
    );
    assert.equal(
      byPattern.get(".github/hooks/agent-studio.json")?.category,
      "exclusive",
    );
    assert.ok(byPattern.has(".claude/agents/architect.md"));
    assert.equal(
      byPattern.get(".claude/agents/architect.md")?.category,
      "exclusive",
    );
    assert.ok(byPattern.has(".github/agents/architect.agent.md"));

    // Custom non-Studio files & root docs must NEVER be included
    assert.equal(byPattern.has(".claude/agents/"), false);
    assert.equal(byPattern.has(".github/agents/"), false);
    assert.equal(byPattern.has(".claude/agents/custom.md"), false);
    assert.equal(byPattern.has("AGENTS.md"), false);
    assert.equal(byPattern.has("GEMINI.md"), false);

    // Shared files created solely by Agent Studio -> shared_owned
    assert.equal(byPattern.get(".mcp.json")?.category, "shared_owned");
    assert.equal(byPattern.get(".mcp.json")?.recommended, true);
    assert.equal(byPattern.get("CLAUDE.md")?.category, "shared_owned");
    assert.equal(
      byPattern.get(".claude/settings.json")?.category,
      "shared_owned",
    );
    assert.equal(
      byPattern.get(".github/copilot-instructions.md")?.category,
      "shared_owned",
    );

    // Optional docs -> optional_docs (unchecked by default)
    assert.equal(byPattern.get("docs/mockups/")?.category, "optional_docs");
    assert.equal(byPattern.get("docs/mockups/")?.recommended, false);
    assert.equal(byPattern.get("docs/mockups/")?.selectedByDefault, false);
    assert.equal(byPattern.get("docs/sprints/")?.category, "optional_docs");
    assert.equal(byPattern.get("docs/sprints/")?.recommended, false);

    // Now simulate user adding custom content to .mcp.json, CLAUDE.md, and .claude/settings.json
    const mcpObj = JSON.parse(
      fs.readFileSync(path.join(repo, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    mcpObj.mcpServers["team-postgres"] = { command: "npx", args: ["pg-mcp"] };
    fs.writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify(mcpObj, null, 2) + "\n",
      "utf8",
    );

    const claudeMd = fs.readFileSync(path.join(repo, "CLAUDE.md"), "utf8");
    fs.writeFileSync(
      path.join(repo, "CLAUDE.md"),
      `# Project Rules\n\nUse strict types.\n\n${claudeMd}`,
      "utf8",
    );

    const settingsObj = JSON.parse(
      fs.readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    settingsObj.permissions = { allow: ["Bash(npm test)"] };
    fs.writeFileSync(
      path.join(repo, ".claude", "settings.json"),
      JSON.stringify(settingsObj, null, 2) + "\n",
      "utf8",
    );

    const mixedReport = buildDoctorGitignoreReport(repo);
    const mixedByPattern = new Map(
      mixedReport.entries.map((e) => [e.pattern, e]),
    );
    assert.equal(mixedByPattern.get(".mcp.json")?.category, "shared_mixed");
    assert.equal(mixedByPattern.get(".mcp.json")?.recommended, false);
    assert.ok(mixedByPattern.get(".mcp.json")?.warning);

    assert.equal(mixedByPattern.get("CLAUDE.md")?.category, "shared_mixed");
    assert.equal(mixedByPattern.get("CLAUDE.md")?.recommended, false);

    assert.equal(
      mixedByPattern.get(".claude/settings.json")?.category,
      "shared_mixed",
    );
    assert.equal(
      mixedByPattern.get(".claude/settings.json")?.recommended,
      false,
    );
    // Unedited .github/copilot-instructions.md remains shared_owned
    assert.equal(
      mixedByPattern.get(".github/copilot-instructions.md")?.category,
      "shared_owned",
    );
  });

  it("preserves CRLF/LF, user rules, init runtime rules, handles idempotent apply/remove, and fails closed on malformed markers", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-block-");
    await runInit(["--project", repo, "--quiet"]);

    // Add custom CRLF rules before and after existing init block
    const gitignorePath = path.join(repo, ".gitignore");
    const initRaw = fs.readFileSync(gitignorePath, "utf8").replace(/\r?\n/g, "\r\n");
    const customCrlf = `node_modules/\r\n${initRaw}\r\ndist/\r\n`;
    fs.writeFileSync(gitignorePath, customCrlf, "utf8");

    const apply1 = applyDoctorGitignore(repo, { target: "gitignore" });
    assert.equal(apply1.action, "updated");
    assert.equal(apply1.changed, true);
    assert.ok(apply1.appliedPatterns.includes(".agent-team/"));

    const afterApply1 = fs.readFileSync(gitignorePath, "utf8");
    assert.ok(afterApply1.includes("\r\n"), "CRLF line endings should be preserved");
    assert.ok(afterApply1.includes("node_modules/\r\n"));
    assert.ok(afterApply1.includes("# Agent Studio runtime state"));
    assert.ok(afterApply1.includes("dist/"));
    assert.ok(afterApply1.includes(DOCTOR_GITIGNORE_BEGIN));
    assert.ok(afterApply1.includes(DOCTOR_GITIGNORE_END));

    const statusAfterApply = buildDoctorGitignoreReport(repo);
    assert.equal(statusAfterApply.status, "isolated");
    assert.equal(statusAfterApply.activeTarget, "gitignore");

    // Second apply is a no-op
    const apply2 = applyDoctorGitignore(repo, { target: "gitignore" });
    assert.equal(apply2.action, "unchanged");
    assert.equal(apply2.changed, false);

    // Clean remove preserves node_modules/, init block, and dist/
    const rem1 = removeDoctorGitignore(repo, { target: "gitignore" });
    assert.equal(rem1.action, "removed");
    assert.equal(rem1.changed, true);
    const afterRemove = fs.readFileSync(gitignorePath, "utf8");
    assert.ok(!afterRemove.includes(DOCTOR_GITIGNORE_BEGIN));
    assert.ok(afterRemove.includes("node_modules/"));
    assert.ok(afterRemove.includes("dist/"));
    assert.ok(afterRemove.includes("\r\n"));

    // Apply when .gitignore only has Doctor's block -> remove unlinks empty .gitignore
    fs.unlinkSync(gitignorePath);
    const applyOnly = applyDoctorGitignore(repo, { target: "gitignore" });
    assert.equal(applyOnly.action, "created");
    const remEmpty = removeDoctorGitignore(repo, { target: "gitignore" });
    assert.equal(remEmpty.action, "deleted_empty");
    assert.equal(fs.existsSync(gitignorePath), false);

    // Malformed / unclosed markers fail closed without modifying file
    const brokenContent = `user-rule/\n${DOCTOR_GITIGNORE_BEGIN}\n.agent-team/\n`;
    fs.writeFileSync(gitignorePath, brokenContent, "utf8");
    assert.throws(
      () => applyDoctorGitignore(repo, { target: "gitignore" }),
      (err: unknown) =>
        err instanceof DoctorGitignoreBlockError &&
        err.code === "MALFORMED_MANAGED_BLOCK",
    );
    assert.throws(
      () => removeDoctorGitignore(repo, { target: "gitignore" }),
      (err: unknown) =>
        err instanceof DoctorGitignoreBlockError &&
        err.code === "MALFORMED_MANAGED_BLOCK",
    );
    assert.equal(fs.readFileSync(gitignorePath, "utf8"), brokenContent);
  });

  it("supports .git/info/exclude across standard repo, worktree, nested monorepo subdir, and rejects non-git repo", async () => {
    setupIsolatedEnv();

    // 1. Non-git workspace
    const nonGitDir = makeTempDir("av-gi-nongit-");
    await runInit(["--project", nonGitDir, "--quiet"]);
    const nonGitReport = buildDoctorGitignoreReport(nonGitDir);
    assert.equal(nonGitReport.git.isGitRepo, false);
    assert.equal(nonGitReport.git.excludeAvailable, false);
    assert.throws(
      () => applyDoctorGitignore(nonGitDir, { target: "exclude" }),
      (err: unknown) =>
        err instanceof DoctorGitignoreValidationError &&
        err.code === "NOT_A_GIT_REPO",
    );

    // 2. Standard Git repo + nested monorepo subdir
    const monoRoot = makeTempDir("av-gi-mono-");
    initGitRepo(monoRoot);
    fs.writeFileSync(path.join(monoRoot, "README.md"), "# Mono\n", "utf8");
    gitCmd(monoRoot, ["add", "README.md"]);
    gitCmd(monoRoot, ["commit", "-m", "init"]);

    const subProj = path.join(monoRoot, "packages", "app");
    fs.mkdirSync(subProj, { recursive: true });
    await runInit(["--project", subProj, "--quiet"]);

    const monoGitInfo = inspectGitRepositorySync(subProj);
    assert.equal(monoGitInfo.isGitRepo, true);
    assert.equal(monoGitInfo.excludeAvailable, true);
    assert.equal(monoGitInfo.gitSubdirPrefix, "packages/app");

    const excludeApply = applyDoctorGitignore(subProj, { target: "exclude" });
    assert.equal(excludeApply.changed, true);
    const excludeFile = path.join(monoRoot, ".git", "info", "exclude");
    const excludeRaw = fs.readFileSync(excludeFile, "utf8");
    assert.ok(
      excludeRaw.includes("/packages/app/.agent-team/"),
      "Nested subdir patterns in .git/info/exclude must be prefixed relative to gitTopLevel",
    );

    // Reading report back strips prefix so managedPatterns match workspace-relative patterns
    const monoReport = buildDoctorGitignoreReport(subProj);
    assert.equal(monoReport.status, "isolated");
    assert.equal(monoReport.activeTarget, "exclude");
    assert.ok(monoReport.targets.exclude.managedPatterns.includes(".agent-team/"));

    // Verify git actually ignores the nested .agent-team/ dir
    const ignoredCheck = gitCmd(monoRoot, [
      "check-ignore",
      "packages/app/.agent-team/team.yaml",
    ]);
    assert.equal(ignoredCheck, "packages/app/.agent-team/team.yaml");

    // Removing from exclude leaves exclude file present (never unlinked)
    const excludeRemove = removeDoctorGitignore(subProj, { target: "exclude" });
    assert.equal(excludeRemove.action, "removed");
    assert.equal(fs.existsSync(excludeFile), true);

    // 3. Git worktree (.git file with gitdir: + commondir)
    const worktreeDir = makeTempDir("av-gi-wt-");
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    gitCmd(monoRoot, ["worktree", "add", "-b", "wt-branch", worktreeDir]);
    try {
      await runInit(["--project", worktreeDir, "--quiet"]);
      const wtApply = applyDoctorGitignore(worktreeDir, { target: "exclude" });
      assert.equal(wtApply.changed, true);
      const commonExcludeRaw = fs.readFileSync(excludeFile, "utf8");
      assert.ok(commonExcludeRaw.includes(".agent-team/"));
    } finally {
      try {
        gitCmd(monoRoot, ["worktree", "remove", "--force", worktreeDir]);
      } catch {
        // Cleanup best effort
      }
    }
  });

  it("detects already-tracked Git files via ls-files -z and formats safe git rm --cached commands without mutating index", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-tracked-");
    initGitRepo(repo);
    await runInit(["--project", repo, "--quiet"]);

    // Commit .agent-team/team.yaml, pipeline/board.json, and a compiled file with spaces
    const spacedSkillDir = path.join(repo, ".claude", "skills", "my skill");
    fs.mkdirSync(spacedSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(spacedSkillDir, "SKILL.md"),
      "<!-- GENERATED BY agent-studio sync — DO NOT EDIT DIRECTLY; edit .agent-team/ instead. hash:sha256:0000000000000000000000000000000000000000000000000000000000000000 -->\n\n# My Skill\n",
      "utf8",
    );
    gitCmd(repo, [
      "add",
      "-f",
      ".agent-team/team.yaml",
      "pipeline/board.json",
      ".claude/skills/my skill/SKILL.md",
    ]);
    gitCmd(repo, ["commit", "-m", "track studio files"]);

    const headBefore = gitCmd(repo, ["rev-parse", "HEAD"]);
    const report = buildDoctorGitignoreReport(repo);
    assert.equal(report.hasTrackedFiles, true);
    assert.ok(report.trackedPaths.includes(".agent-team/team.yaml"));
    assert.ok(report.trackedPaths.includes("pipeline/board.json"));
    assert.ok(
      report.trackedPaths.includes(".claude/skills/my skill/SKILL.md"),
    );
    assert.ok(report.remediationCommand);
    assert.match(report.remediationCommand, /^git rm --cached -r -- /);
    assert.ok(
      report.remediationCommand.includes('".claude/skills/my skill/SKILL.md"'),
    );

    // Ensure index/HEAD was never mutated
    const headAfter = gitCmd(repo, ["rev-parse", "HEAD"]);
    assert.equal(headAfter, headBefore);
    const lsStillTracked = gitCmd(repo, ["ls-files", ".agent-team/team.yaml"]);
    assert.equal(lsStillTracked, ".agent-team/team.yaml");

    // Quote escaping unit checks
    assert.equal(quoteGitArg("pipeline/board.json"), "pipeline/board.json");
    assert.equal(
      quoteGitArg('.claude/skills/my "special"$file.md'),
      '".claude/skills/my \\"special\\"\\$file.md"',
    );
    assert.equal(
      buildGitRmCachedCommand([
        { pattern: "CLAUDE.md", isDirectory: false, tracked: true },
      ]),
      "git rm --cached -- CLAUDE.md",
    );
  });

  it("supports CLI flags (--gitignore, --dry-run, --target exclude, --include-docs, --include-shared, --remove, --json) and keeps plain doctor ok:true", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-cli-");
    initGitRepo(repo);
    await runInit(["--project", repo, "--quiet"]);

    // Add custom content to .mcp.json while preserving agent-studio entry so it becomes shared_mixed without drift
    const existingMcp = JSON.parse(
      fs.readFileSync(path.join(repo, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    existingMcp.mcpServers.other = { command: "echo" };
    fs.writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify(existingMcp, null, 2) + "\n",
      "utf8",
    );

    // Plain doctor stays ok: true even when gitignore is not_configured
    const plainReport = buildDoctorReport(repo);
    assert.equal(plainReport.ok, true);
    assert.equal(plainReport.gitignore.status, "not_configured");

    // Rejects --target/--remove/--include-docs/--include-shared without --gitignore
    for (const badFlag of [
      ["--project", repo, "--target", "exclude"],
      ["--project", repo, "--remove"],
      ["--project", repo, "--include-docs"],
      ["--project", repo, "--include-shared"],
    ]) {
      await assert.rejects(() => runDoctor(badFlag), /require --gitignore/);
    }

    // Dry-run does not write Doctor's managed block into .gitignore
    const dryRes = (await runDoctor([
      "--project",
      repo,
      "--gitignore",
      "--dry-run",
      "--include-docs",
      "--json",
      "--quiet",
    ])) as { action: string; selectedPatterns: string[] };
    assert.equal(dryRes.action, "update");
    assert.ok(dryRes.selectedPatterns.includes("docs/mockups/"));
    assert.ok(!dryRes.selectedPatterns.includes(".mcp.json"));
    assert.equal(
      fs.readFileSync(path.join(repo, ".gitignore"), "utf8").includes(DOCTOR_GITIGNORE_BEGIN),
      false,
    );

    // Apply with --include-shared into --target exclude
    const excludeApply = (await runDoctor([
      "--project",
      repo,
      "--gitignore",
      "--target",
      "exclude",
      "--include-shared",
      "--json",
      "--quiet",
    ])) as { target: string; appliedPatterns: string[]; changed: boolean };
    assert.equal(excludeApply.target, "exclude");
    assert.equal(excludeApply.changed, true);
    assert.ok(excludeApply.appliedPatterns.includes(".mcp.json"));

    // Remove via CLI
    const excludeRemove = (await runDoctor([
      "--project",
      repo,
      "--gitignore",
      "--target",
      "exclude",
      "--remove",
      "--json",
      "--quiet",
    ])) as { target: string; action: string; changed: boolean };
    assert.equal(excludeRemove.target, "exclude");
    assert.equal(excludeRemove.changed, true);
    assert.equal(excludeRemove.action, "removed");
  });

  it("enforces pattern validation and planHash optimistic concurrency", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-security-");
    await runInit(["--project", repo, "--quiet"]);

    for (const unsafe of [
      "",
      "   ",
      "# comment",
      "!negate",
      "*",
      "**",
      "../escape",
      "foo/../bar",
      "C:\\Windows",
      "\\leading",
      ".",
      "/",
      "bad\x00char",
    ]) {
      assert.throws(
        () => assertSafeGitignorePattern(unsafe),
        (err: unknown) =>
          err instanceof DoctorGitignoreValidationError &&
          err.code === "INVALID_PATTERN",
        `Unsafe pattern ${JSON.stringify(unsafe)} must be rejected`,
      );
    }

    const preview = previewDoctorGitignore(repo, { target: "gitignore" });
    // Mutate .gitignore externally before apply -> PLAN_STALE
    fs.writeFileSync(
      path.join(repo, ".gitignore"),
      "# external edit\n",
      "utf8",
    );
    assert.throws(
      () =>
        applyDoctorGitignore(repo, {
          target: "gitignore",
          patterns: preview.selectedPatterns,
          expectedPlanHash: preview.planHash,
        }),
      (err: unknown) =>
        err instanceof DoctorGitignorePlanStaleError &&
        err.code === "PLAN_STALE",
    );
  });

  it("blocks symlinked .gitignore and .git/info/exclude on both read and write", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-symlink-");
    const outsideDir = makeTempDir("av-gi-outside-");
    initGitRepo(repo);
    await runInit(["--project", repo, "--quiet"]);

    const outsideSecret = path.join(outsideDir, "secret-ignore.txt");
    fs.writeFileSync(
      outsideSecret,
      `${DOCTOR_GITIGNORE_BEGIN}\n# should never be read\nsecret-pattern/\n${DOCTOR_GITIGNORE_END}\n`,
      "utf8",
    );

    const gitignorePath = path.join(repo, ".gitignore");
    if (fs.existsSync(gitignorePath)) fs.unlinkSync(gitignorePath);
    const excludePath = path.join(repo, ".git", "info", "exclude");
    if (fs.existsSync(excludePath)) fs.unlinkSync(excludePath);

    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, gitignorePath, "file");
      fs.symlinkSync(outsideSecret, excludePath, "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      const report = buildDoctorGitignoreReport(repo);
      assert.equal(report.targets.gitignore.managedBlockPresent, false);
      assert.deepEqual(report.targets.gitignore.managedPatterns, []);
      assert.ok(report.targets.gitignore.malformedBlockError);
      assert.equal(report.targets.exclude.managedBlockPresent, false);
      assert.deepEqual(report.targets.exclude.managedPatterns, []);
      assert.ok(report.targets.exclude.malformedBlockError);
      assert.equal(report.git.excludeAvailable, false);

      const prevGi = previewDoctorGitignore(repo, { target: "gitignore" });
      assert.equal(prevGi.canApply, false);
      assert.equal(prevGi.action, "blocked");

      const prevEx = previewDoctorGitignore(repo, { target: "exclude" });
      assert.equal(prevEx.canApply, false);
      assert.equal(prevEx.action, "blocked");

      assert.throws(
        () => applyDoctorGitignore(repo, { target: "gitignore" }),
        (err: unknown) =>
          err instanceof DoctorGitignoreValidationError &&
          err.code === "SYMLINK_BLOCKED",
      );
      assert.throws(
        () => removeDoctorGitignore(repo, { target: "exclude" }),
        (err: unknown) =>
          err instanceof DoctorGitignoreValidationError &&
          err.code === "SYMLINK_BLOCKED",
      );
    }
  });

  it("classifies pre-existing shared files as shared_mixed (wasPreExisting)", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-preexisting-");
    fs.writeFileSync(
      path.join(repo, "CLAUDE.md"),
      "<!-- agent-studio:begin -->\nPrior block\n<!-- agent-studio:end -->\n",
      "utf8",
    );
    await runInit(["--project", repo, "--quiet"]);

    const report = buildDoctorGitignoreReport(repo);
    const claudeEntry = report.entries.find((e) => e.pattern === "CLAUDE.md");
    assert.ok(claudeEntry);
    assert.equal(claudeEntry.category, "shared_mixed");
    assert.equal(claudeEntry.recommended, false);
    assert.equal(claudeEntry.selectedByDefault, false);
    assert.ok(claudeEntry.warning);
  });

  it("handles --gitignore --remove --dry-run (normal, unchanged, and blocked) and formats Git Isolation summary line", async () => {
    setupIsolatedEnv();
    const repo = makeTempDir("av-gi-rem-dry-");
    await runInit(["--project", repo, "--quiet"]);

    const preReport = buildDoctorReport(repo);
    const preText = formatDoctorText(preReport);
    assert.match(preText, /Git Isolation: NOT CONFIGURED/);

    // --remove --dry-run when no managed block exists -> unchanged, exit 0
    const noBlockDry = (await runDoctor([
      "--project",
      repo,
      "--gitignore",
      "--remove",
      "--dry-run",
      "--json",
      "--quiet",
    ])) as { action: string; canApply: boolean };
    assert.equal(noBlockDry.action, "unchanged");
    assert.equal(noBlockDry.canApply, false);

    // --remove --dry-run --target exclude on non-git repo -> rejects (exit 1)
    await assert.rejects(
      () =>
        runDoctor([
          "--project",
          repo,
          "--gitignore",
          "--target",
          "exclude",
          "--remove",
          "--dry-run",
          "--json",
          "--quiet",
        ]),
      /not inside a Git repository/i,
    );

    // Apply, then --remove --dry-run -> action: "remove", canApply: true, block preserved on disk
    applyDoctorGitignore(repo, { target: "gitignore" });
    const withBlockDry = (await runDoctor([
      "--project",
      repo,
      "--gitignore",
      "--remove",
      "--dry-run",
      "--json",
      "--quiet",
    ])) as { action: string; canApply: boolean };
    assert.equal(withBlockDry.action, "remove");
    assert.equal(withBlockDry.canApply, true);
    assert.ok(
      fs.readFileSync(path.join(repo, ".gitignore"), "utf8").includes(DOCTOR_GITIGNORE_BEGIN),
    );

    const postReport = buildDoctorReport(repo);
    const postText = formatDoctorText(postReport);
    assert.match(postText, /Git Isolation: OK \(\.gitignore,/);
  });

  it("BUG-60: resolves gitSubdirPrefix accurately when projectRoot uses a Windows 8.3 short path", async () => {
    if (process.platform !== "win32") return;
    setupIsolatedEnv();
    const longRepo = makeTempDir("av-gi-83-runneradmin mono ");
    let shortRepo = longRepo;
    try {
      shortRepo = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TARGET_DIR).ShortPath",
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, TARGET_DIR: longRepo },
        },
      ).trim();
    } catch {
      return;
    }
    if (!shortRepo || shortRepo.toLowerCase() === longRepo.toLowerCase()) {
      return;
    }

    initGitRepo(longRepo);
    fs.writeFileSync(path.join(longRepo, "README.md"), "# Mono\n", "utf8");
    gitCmd(longRepo, ["add", "README.md"]);
    gitCmd(longRepo, ["commit", "-m", "init"]);

    const shortSubProj = path.join(shortRepo, "packages", "app");
    fs.mkdirSync(shortSubProj, { recursive: true });
    await runInit(["--project", shortSubProj, "--quiet"]);

    const info = inspectGitRepositorySync(shortSubProj);
    assert.equal(info.isGitRepo, true);
    assert.equal(info.excludeAvailable, true);
    assert.equal(info.gitSubdirPrefix, "packages/app");
  });
});
