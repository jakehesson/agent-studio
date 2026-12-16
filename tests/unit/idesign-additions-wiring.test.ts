import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  boardAdd,
  initBoardFile,
  registerProject,
  resolveProject,
} from "../../src/board/index.js";
import {
  buildDoctorReport,
  formatDoctorText,
} from "../../src/cli/commands/doctor.js";
import { runInit } from "../../src/cli/commands/init.js";
import { runMethodologyCli } from "../../src/cli/commands/methodology.js";
import { checkTeamDrift, loadTeamManifest } from "../../src/compiler/index.js";
import { createStudioServer } from "../../src/server/index.js";
import { scaffoldAgentTeam } from "../../src/templates/index.js";

function authedFetch(
  token: string,
  input: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(input, { ...init, headers });
}

function seedViolatingIdesignSources(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, "src", "clients"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "resource-access"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(repoDir, "src", "resource-access", "db.ts"),
    "export const queryDb = () => 'ok';\n",
    "utf8",
  );
  // In idesign preset, clients -> resource-access is forbidden
  fs.writeFileSync(
    path.join(repoDir, "src", "clients", "app.ts"),
    'import { queryDb } from "../resource-access/db.js";\nexport const run = () => queryDb();\n',
    "utf8",
  );
}

describe("S1-165: IDesign Additions CLI, Doctor & HTTP REST Wiring", () => {
  let tmpRoot: string;
  let origHome: string | undefined;
  let origStudioHome: string | undefined;
  let origCopilotHome: string | undefined;
  let origVsCodeUserDir: string | undefined;
  const savedExitCode = process.exitCode;

  function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(tmpRoot, prefix));
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "av-s1-165-"));
    origHome = process.env.HOME;
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    origCopilotHome = process.env.COPILOT_HOME;
    origVsCodeUserDir = process.env.VSCODE_USER_DIR;

    const fakeHome = makeTempDir("home-");
    process.env.HOME = fakeHome;
    process.env.AGENT_STUDIO_HOME = path.join(fakeHome, ".agent-studio");
    process.env.COPILOT_HOME = path.join(fakeHome, ".copilot");
    process.env.VSCODE_USER_DIR = path.join(fakeHome, "vscode-user");
    process.exitCode = undefined;
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origStudioHome;
    if (origCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = origCopilotHome;
    if (origVsCodeUserDir === undefined) delete process.env.VSCODE_USER_DIR;
    else process.env.VSCODE_USER_DIR = origVsCodeUserDir;
    process.exitCode = savedExitCode;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("CLI generate-fitness supports --dry-run, write, hand-edit conflict guard, and --force", async () => {
    const repo = makeTempDir("cli-codegen-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "cli-codegen-app" }),
      "utf8",
    );

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--arch-preset",
      "idesign",
      "--process-preset",
      "idesign-project-design",
      "--non-interactive",
      "--quiet",
    ]);

    const preview = (await runMethodologyCli([
      "generate-fitness",
      "--dir",
      repo,
      "--dry-run",
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      format: string;
      outPath: string;
      status: string;
      wrote: boolean;
      ruleCount: number;
    };
    assert.equal(preview.ok, true);
    assert.equal(preview.format, "dependency-cruiser");
    assert.equal(preview.outPath, ".dependency-cruiser.cjs");
    assert.equal(preview.status, "preview");
    assert.equal(preview.wrote, false);
    assert.ok(preview.ruleCount > 0);
    assert.equal(fs.existsSync(path.join(repo, ".dependency-cruiser.cjs")), false);

    const written = (await runMethodologyCli([
      "generate-fitness",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as { ok: boolean; status: string; wrote: boolean; outPath: string };
    assert.equal(written.ok, true);
    assert.equal(written.status, "created");
    assert.equal(written.wrote, true);
    const configPath = path.join(repo, ".dependency-cruiser.cjs");
    assert.equal(fs.existsSync(configPath), true);

    // Hand-edit config -> overwrite without --force must fail with FITNESS_CONFIG_OVERWRITE_REQUIRED
    fs.appendFileSync(configPath, "\n// hand-edited\n", "utf8");
    const handEditedBody = fs.readFileSync(configPath, "utf8");

    const conflict = (await runMethodologyCli([
      "generate-fitness",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      errorCode?: string;
      path?: string;
      reason?: string;
    };
    assert.equal(conflict.ok, false);
    assert.equal(conflict.errorCode, "FITNESS_CONFIG_OVERWRITE_REQUIRED");
    assert.equal(conflict.path, ".dependency-cruiser.cjs");
    assert.equal(process.exitCode, 1);
    assert.equal(fs.readFileSync(configPath, "utf8"), handEditedBody);

    // --force overwrites cleanly and resets exit code check
    process.exitCode = undefined;
    const forced = (await runMethodologyCli([
      "generate-fitness",
      "--dir",
      repo,
      "--force",
      "--json",
      "--quiet",
    ])) as { ok: boolean; status: string; wrote: boolean };
    assert.equal(forced.ok, true);
    assert.equal(forced.status, "overwritten");
    assert.equal(forced.wrote, true);
    assert.equal(process.exitCode, undefined);
  });

  it("CLI scan-layers respects warn vs error exit codes and --write-baseline suppression", async () => {
    const repo = makeTempDir("cli-scan-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "cli-scan-app" }),
      "utf8",
    );
    seedViolatingIdesignSources(repo);

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--arch-preset",
      "idesign",
      "--non-interactive",
      "--quiet",
    ]);

    // Default warn mode: violations present, status === "warn", exitCode remains unset (0)
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--fitness-linter",
      "builtin-ts",
      "--fitness-mode",
      "warn",
      "--quiet",
    ]);
    const warnScan = (await runMethodologyCli([
      "scan-layers",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      status: string;
      mode: string;
      violations: Array<{ edgeKey: string }>;
    };
    assert.equal(warnScan.ok, true);
    assert.equal(warnScan.status, "warn");
    assert.equal(warnScan.mode, "warn");
    assert.equal(warnScan.violations.length, 1);
    assert.equal(
      warnScan.violations[0]?.edgeKey,
      "src/clients/app.ts->src/resource-access/db.ts",
    );
    assert.equal(process.exitCode, undefined);

    // Error mode: unsuppressed violation -> status === "fail", exitCode === 1
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--fitness-mode",
      "error",
      "--quiet",
    ]);
    const failScan = (await runMethodologyCli([
      "scan-layers",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      status: string;
      violations: unknown[];
    };
    assert.equal(failScan.ok, false);
    assert.equal(failScan.status, "fail");
    assert.equal(failScan.violations.length, 1);
    assert.equal(process.exitCode, 1);

    // Write baseline -> suppresses existing violation, exits 0
    process.exitCode = undefined;
    const baselined = (await runMethodologyCli([
      "scan-layers",
      "--dir",
      repo,
      "--write-baseline",
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      status: string;
      baselineSuppressed: number;
      violations: unknown[];
      baselineWritten?: { baselineFile: string; count: number };
    };
    assert.equal(baselined.ok, true);
    assert.equal(baselined.status, "pass");
    assert.equal(baselined.baselineSuppressed, 1);
    assert.equal(baselined.violations.length, 0);
    assert.equal(baselined.baselineWritten?.count, 1);
    assert.equal(process.exitCode, undefined);
    assert.equal(
      fs.existsSync(path.join(repo, ".agent-studio-layer-baseline.json")),
      true,
    );
  });

  it("CLI companions & set (--companion, --glossary-*, --scaffold-glossary, --project-design-*, --sync) round-trip cleanly", async () => {
    const repo = makeTempDir("cli-set-sync-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "cli-set-app" }),
      "utf8",
    );
    // Pre-existing user MCP server in .mcp.json must be preserved
    fs.writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            "custom-user-mcp": { command: "node", args: ["custom.js"] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code,antigravity",
      "--arch-preset",
      "idesign",
      "--process-preset",
      "agile-scrum",
      "--non-interactive",
      "--quiet",
    ]);

    const initialCompanions = (await runMethodologyCli([
      "companions",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      catalog: Array<{ id: string }>;
      enabledIds: string[];
      contextTax: { level: string; totalEstTokens: number };
    };
    assert.equal(initialCompanions.ok, true);
    assert.equal(initialCompanions.catalog.length, 5);
    assert.deepEqual(initialCompanions.enabledIds, []);
    assert.equal(initialCompanions.contextTax.level, "green");
    assert.equal(initialCompanions.contextTax.totalEstTokens, 0);

    // Enable serena + excalidraw (amber context tax), enable glossary + scaffold, enable projectDesign
    const setRes = (await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--companion",
      "serena=on",
      "--enable-companion",
      "excalidraw",
      "--glossary-enabled",
      "true",
      "--glossary-path",
      "docs/GLOSSARY.md",
      "--glossary-max-bytes",
      "2048",
      "--scaffold-glossary",
      "--project-design-enabled",
      "true",
      "--bottleneck-threshold",
      "4",
      "--sync",
      "--json",
      "--quiet",
    ])) as {
      ok: boolean;
      glossaryScaffold?: { status: string; path: string };
      glossaryStatus?: { status: string; maxBytes: number };
      architecture: {
        companions?: { serena?: { enabled: boolean }; excalidraw?: { enabled: boolean } };
        glossary?: { enabled: boolean; path: string; maxBytes: number };
      };
      process: {
        projectDesign?: { enabled: boolean; bottleneckThreshold: number };
      };
    };
    assert.equal(setRes.ok, true);
    assert.equal(setRes.glossaryScaffold?.status, "created");
    assert.equal(setRes.glossaryStatus?.status, "ok");
    assert.equal(setRes.glossaryStatus?.maxBytes, 2048);
    assert.equal(setRes.architecture.companions?.serena?.enabled, true);
    assert.equal(setRes.architecture.companions?.excalidraw?.enabled, true);
    assert.equal(setRes.architecture.glossary?.enabled, true);
    assert.equal(setRes.process.projectDesign?.enabled, true);
    assert.equal(setRes.process.projectDesign?.bottleneckThreshold, 4);
    assert.equal(fs.existsSync(path.join(repo, "docs", "GLOSSARY.md")), true);

    // Verify .mcp.json has serena & excalidraw + preserves custom-user-mcp
    const mcpAfterEnable = JSON.parse(
      fs.readFileSync(path.join(repo, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    assert.ok(mcpAfterEnable.mcpServers["custom-user-mcp"]);
    assert.ok(mcpAfterEnable.mcpServers.serena);
    assert.ok(mcpAfterEnable.mcpServers.excalidraw);

    // Verify AGENTS.md references glossary pointer without inlining glossary body
    const agentsMd = fs.readFileSync(
      path.join(repo, ".agents", "plugins", "cli-set-app-team", "rules", "AGENTS.md"),
      "utf8",
    );
    assert.match(agentsMd, /\*\*Domain Glossary:\*\*\s*`docs\/GLOSSARY\.md`/);
    assert.doesNotMatch(agentsMd, /Deprecated \/ Forbidden Aliases/);
    assert.equal(checkTeamDrift(repo).ok, true);

    const amberCompanions = (await runMethodologyCli([
      "companions",
      "--dir",
      repo,
      "--json",
      "--quiet",
    ])) as {
      enabledIds: string[];
      contextTax: { level: string; totalEstTokens: number; warnings: string[] };
    };
    assert.deepEqual(amberCompanions.enabledIds, ["serena", "excalidraw"]);
    assert.equal(amberCompanions.contextTax.level, "amber");
    assert.equal(amberCompanions.contextTax.totalEstTokens, 14000);
    assert.ok(amberCompanions.contextTax.warnings.length > 0);

    // Disable serena & excalidraw with --sync -> cleanly removed from .mcp.json
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--companion",
      "serena=off",
      "--disable-companion",
      "excalidraw",
      "--sync",
      "--quiet",
    ]);
    const mcpAfterDisable = JSON.parse(
      fs.readFileSync(path.join(repo, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    assert.ok(mcpAfterDisable.mcpServers["custom-user-mcp"]);
    assert.equal(mcpAfterDisable.mcpServers.serena, undefined);
    assert.equal(mcpAfterDisable.mcpServers.excalidraw, undefined);
  });

  it("Doctor reports builtinLayerScan (warn vs error), companions amber warning, and glossary missing/ok/oversized", async () => {
    const repo = makeTempDir("doc-wiring-");
    const isolatedHome = process.env.HOME!;
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "doc-wiring-app" }),
      "utf8",
    );
    seedViolatingIdesignSources(repo);

    await runInit([
      "--project",
      repo,
      "--ides",
      "claude-code",
      "--arch-preset",
      "idesign",
      "--non-interactive",
      "--quiet",
    ]);

    // Configure builtin-ts in warn mode, amber companions, and enabled (currently missing) glossary
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--fitness-linter",
      "builtin-ts",
      "--fitness-mode",
      "warn",
      "--companion",
      "serena=on",
      "--companion",
      "excalidraw=on",
      "--glossary-enabled",
      "true",
      "--glossary-max-bytes",
      "1024",
      "--sync",
      "--quiet",
    ]);

    const warnDoc = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(warnDoc.ok, true);
    assert.equal(warnDoc.methodology?.builtinLayerScan?.status, "warn");
    assert.equal(warnDoc.methodology?.builtinLayerScan?.violations.length, 1);
    assert.equal(warnDoc.methodology?.companions?.level, "amber");
    assert.equal(warnDoc.methodology?.glossary?.status, "missing");
    assert.ok(
      warnDoc.migrationWarnings.some((w) => w.id === "companion-context-tax"),
    );
    assert.ok(
      warnDoc.migrationWarnings.some((w) => w.id === "glossary-missing"),
    );
    const warnText = formatDoctorText(warnDoc);
    assert.match(warnText, /Layer Scan:\s+status=warn/);
    assert.match(warnText, /Companions:\s+enabled=\[serena, excalidraw\]/);
    assert.match(warnText, /Glossary:\s+path=docs\/GLOSSARY\.md, status=missing/);

    // Scaffold glossary -> status becomes ok (non-blocking), warning disappears
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--scaffold-glossary",
      "--quiet",
    ]);
    const okGlossaryDoc = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(okGlossaryDoc.ok, true);
    assert.equal(okGlossaryDoc.methodology?.glossary?.status, "ok");
    assert.equal(
      okGlossaryDoc.migrationWarnings.some((w) => w.id === "glossary-missing"),
      false,
    );

    // Oversize glossary (> 1024 B) -> advisory warning only, doctor.ok stays true, content never leaked
    const sentinel = "SECRET_GLOSSARY_BODY_MARKER_DO_NOT_LEAK";
    fs.writeFileSync(
      path.join(repo, "docs", "GLOSSARY.md"),
      `# Glossary\n${sentinel}\n` + "x".repeat(1200),
      "utf8",
    );
    const oversizedDoc = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(oversizedDoc.ok, true);
    assert.equal(oversizedDoc.methodology?.glossary?.status, "oversized");
    assert.ok(
      oversizedDoc.migrationWarnings.some((w) => w.id === "glossary-oversized"),
    );
    assert.equal(JSON.stringify(oversizedDoc).includes(sentinel), false);

    // Switch builtin-ts to error mode -> doctor.ok becomes false
    await runMethodologyCli([
      "set",
      "--dir",
      repo,
      "--fitness-mode",
      "error",
      "--sync",
      "--quiet",
    ]);
    const errorDoc = buildDoctorReport(repo, { homeDir: isolatedHome });
    assert.equal(errorDoc.ok, false);
    assert.equal(errorDoc.methodology?.builtinLayerScan?.status, "fail");
  });

  it("HTTP REST API wires methodology extensions, codegen, layer scan, glossary scaffold, and board critical-path with embed=1 & auth checks", async () => {
    const projDir = makeTempDir("http-proj-");
    const otherProjDir = makeTempDir("http-other-");
    const outsideDir = makeTempDir("http-outside-");
    const emptyDir = makeTempDir("http-empty-");

    fs.writeFileSync(
      path.join(projDir, "package.json"),
      JSON.stringify({ name: "http-idesign" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projDir, ".mcp.json"),
      JSON.stringify(
        { mcpServers: { "user-github": { command: "gh", args: ["mcp"] } } },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    seedViolatingIdesignSources(projDir);
    scaffoldAgentTeam(projDir, {
      projectId: "http-idesign",
      projectTitle: "HTTP IDesign",
      targets: ["claude-code"],
      archPreset: "idesign",
      processPreset: "idesign-project-design",
    });
    const boardPath = path.join(projDir, "pipeline", "board.json");
    await initBoardFile(boardPath, {
      projectId: "http-idesign",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      root: projDir,
      id: "http-idesign",
      title: "HTTP IDesign",
      setDefault: true,
    });

    // Seed board items with dependency chain + sprint for CPM verification
    const resolvedProj = resolveProject("http-idesign", undefined, {
      allowDefaultFallback: false,
      requireBoard: true,
    });
    const item1 = await boardAdd(
      { project: resolvedProj },
      {
        title: "Foundation Task",
        type: "story",
        role: "backend",
        sprint: "S1",
        points: 3,
      },
    );
    const item2 = await boardAdd(
      { project: resolvedProj },
      {
        title: "Dependent Task",
        type: "story",
        role: "backend",
        sprint: "S1",
        points: 5,
        deps: [item1.data.id],
      },
    );

    await initBoardFile(path.join(otherProjDir, "pipeline", "board.json"), {
      projectId: "http-other",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      root: otherProjDir,
      id: "http-other",
      title: "HTTP Other",
      setDefault: false,
    });

    const server = createStudioServer({
      port: 0,
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projDir, otherProjDir],
      includeGlobalTelemetryFile: false,
    });
    const { port } = await server.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const af = (url: string, init?: RequestInit) =>
      authedFetch(server.authToken, url, init);

    try {
      // 1. GET /api/team/methodology returns companions, glossaryStatus, and null builtinLayerScan initially
      const getRes = await af(
        `${base}/api/team/methodology?workspace=${encodeURIComponent(projDir)}`,
      );
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as {
        ok: boolean;
        companions: { catalog: unknown[]; contextTax: { level: string } };
        glossaryStatus: { enabled: boolean; status: string };
        builtinLayerScan: unknown;
      };
      assert.equal(getJson.ok, true);
      assert.equal(getJson.companions.catalog.length, 5);
      assert.equal(getJson.companions.contextTax.level, "green");
      assert.equal(getJson.glossaryStatus.enabled, false);
      assert.equal(getJson.glossaryStatus.status, "disabled");
      assert.equal(getJson.builtinLayerScan, null);

      // 2. PATCH /api/team/methodology updates companions (strips __proto__), glossary, builtin-ts, projectDesign, and syncs .mcp.json
      const patchPayload = JSON.parse(
        '{"workspace":' +
          JSON.stringify(projDir) +
          ',"sync":true,"architecture":{"fitnessFunctions":{"linter":"builtin-ts","mode":"warn"},"companions":{"__proto__":{"polluted":true},"serena":{"enabled":true}},"glossary":{"enabled":true,"path":"docs/GLOSSARY.md","maxBytes":2048}},"process":{"projectDesign":{"enabled":true,"showCriticalPath":true,"earnedValue":true,"bottleneckThreshold":2}}}',
      );
      const patchRes = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patchPayload),
      });
      assert.equal(patchRes.status, 200);
      const patchJson = (await patchRes.json()) as {
        ok: boolean;
        companions: { contextTax: { enabledIds: string[]; totalEstTokens: number } };
        glossaryStatus: { enabled: boolean; status: string; maxBytes: number };
        builtinLayerScan: { status: string; violations: unknown[] } | null;
        process: { projectDesign?: { enabled: boolean; bottleneckThreshold: number } };
      };
      assert.equal(patchJson.ok, true);
      assert.deepEqual(patchJson.companions.contextTax.enabledIds, ["serena"]);
      assert.equal(patchJson.companions.contextTax.totalEstTokens, 10000);
      assert.equal(patchJson.glossaryStatus.enabled, true);
      assert.equal(patchJson.glossaryStatus.status, "missing");
      assert.equal(patchJson.glossaryStatus.maxBytes, 2048);
      assert.equal(patchJson.builtinLayerScan?.status, "warn");
      assert.equal(patchJson.builtinLayerScan?.violations.length, 1);
      assert.equal(patchJson.process.projectDesign?.enabled, true);
      assert.equal(patchJson.process.projectDesign?.bottleneckThreshold, 2);

      // Verify .mcp.json round-trip: serena added & user-github preserved, then removed when disabled
      const mcp1 = JSON.parse(
        await fsp.readFile(path.join(projDir, ".mcp.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.ok(mcp1.mcpServers["user-github"]);
      assert.ok(mcp1.mcpServers.serena);

      const unpatchRes = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          sync: true,
          architecture: { companions: { serena: { enabled: false } } },
        }),
      });
      assert.equal(unpatchRes.status, 200);
      const mcp2 = JSON.parse(
        await fsp.readFile(path.join(projDir, ".mcp.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.ok(mcp2.mcpServers["user-github"]);
      assert.equal(mcp2.mcpServers.serena, undefined);

      // 3. POST /api/team/methodology/generate-fitness (200, 409, 400, 403)
      const genOk = await af(`${base}/api/team/methodology/generate-fitness`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir, format: "dependency-cruiser" }),
      });
      assert.equal(genOk.status, 200);
      const genOkJson = (await genOk.json()) as { ok: boolean; status: string; wrote: boolean };
      assert.equal(genOkJson.ok, true);
      assert.equal(genOkJson.status, "created");

      await fsp.appendFile(
        path.join(projDir, ".dependency-cruiser.cjs"),
        "\n// manual edit\n",
        "utf8",
      );
      const gen409 = await af(`${base}/api/team/methodology/generate-fitness`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir, format: "dependency-cruiser" }),
      });
      assert.equal(gen409.status, 409);
      const gen409Json = (await gen409.json()) as { errorCode: string };
      assert.equal(gen409Json.errorCode, "FITNESS_CONFIG_OVERWRITE_REQUIRED");

      const gen400 = await af(`${base}/api/team/methodology/generate-fitness`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir, outPath: "../escape.cjs" }),
      });
      assert.equal(gen400.status, 400);

      const gen403 = await af(`${base}/api/team/methodology/generate-fitness`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: outsideDir }),
      });
      assert.equal(gen403.status, 403);

      // 4. POST /api/team/methodology/scan-layers (200 + writeBaseline + 400 + 403)
      const scanRes = await af(`${base}/api/team/methodology/scan-layers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir }),
      });
      assert.equal(scanRes.status, 200);
      const scanJson = (await scanRes.json()) as {
        ok: boolean;
        scan: { status: string; violations: unknown[] };
      };
      assert.equal(scanJson.ok, true);
      assert.equal(scanJson.scan.status, "warn");
      assert.equal(scanJson.scan.violations.length, 1);

      const scanBaselineRes = await af(`${base}/api/team/methodology/scan-layers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir, writeBaseline: true }),
      });
      assert.equal(scanBaselineRes.status, 200);
      const scanBaselineJson = (await scanBaselineRes.json()) as {
        ok: boolean;
        scan: { status: string; baselineSuppressed: number; violations: unknown[] };
      };
      assert.equal(scanBaselineJson.scan.status, "pass");
      assert.equal(scanBaselineJson.scan.baselineSuppressed, 1);
      assert.equal(scanBaselineJson.scan.violations.length, 0);

      const scan400 = await af(`${base}/api/team/methodology/scan-layers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: projDir, baselineFile: "../bad.json" }),
      });
      assert.equal(scan400.status, 400);

      // 5. POST /api/team/methodology/scaffold-glossary (200 + 400 + 403)
      const scafRes = await af(
        `${base}/api/team/methodology/scaffold-glossary`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace: projDir }),
        },
      );
      assert.equal(scafRes.status, 200);
      const scafJson = (await scafRes.json()) as {
        ok: boolean;
        result: { status: string };
        glossaryStatus: { status: string; exists: boolean };
      };
      assert.equal(scafJson.ok, true);
      assert.equal(scafJson.result.status, "created");
      assert.equal(scafJson.glossaryStatus.status, "ok");
      assert.equal(scafJson.glossaryStatus.exists, true);

      const scaf400 = await af(
        `${base}/api/team/methodology/scaffold-glossary`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace: projDir, path: "/etc/passwd" }),
        },
      );
      assert.equal(scaf400.status, 400);

      // 6. GET /api/board/critical-path (200, embed=1 scoping, 403 escape, cycle safety)
      const cpmRes = await af(
        `${base}/api/board/critical-path?workspace=${encodeURIComponent(projDir)}&sprint=S1&embed=1`,
      );
      assert.equal(cpmRes.status, 200);
      const cpmJson = (await cpmRes.json()) as {
        ok: boolean;
        projectId: string;
        sprint: string | null;
        projectDesignEnabled: boolean;
        report: {
          hasCycle: boolean;
          criticalPath: string[];
          criticalPathLength: number;
          evm: { plannedPoints: number; remainingPoints: number };
        };
      };
      assert.equal(cpmJson.ok, true);
      assert.equal(cpmJson.projectId, "http-idesign");
      assert.equal(cpmJson.sprint, "S1");
      assert.equal(cpmJson.projectDesignEnabled, true);
      assert.equal(cpmJson.report.hasCycle, false);
      assert.deepEqual(cpmJson.report.criticalPath, [item1.data.id, item2.data.id]);
      assert.equal(cpmJson.report.criticalPathLength, 8);
      assert.equal(cpmJson.report.evm.plannedPoints, 8);

      // embed=1 blocks switching to secondary extraWorkspace or unauthorized outsideDir
      const cpmEmbedEscape = await af(
        `${base}/api/board/critical-path?workspace=${encodeURIComponent(otherProjDir)}&embed=1`,
      );
      assert.equal(cpmEmbedEscape.status, 403);

      const cpmOutsideEscape = await af(
        `${base}/api/board/critical-path?workspace=${encodeURIComponent(outsideDir)}`,
      );
      assert.equal(cpmOutsideEscape.status, 403);

      // Cycle safety on board: inject A <-> B cycle and verify clean 200 with hasCycle: true
      const rawBoard = JSON.parse(await fsp.readFile(boardPath, "utf8")) as {
        items: Array<{ id: string; deps: string[] }>;
      };
      const s11 = rawBoard.items.find((it) => it.id === item1.data.id)!;
      s11.deps = [item2.data.id];
      await fsp.writeFile(boardPath, JSON.stringify(rawBoard, null, 2) + "\n", "utf8");

      const cpmCycleRes = await af(
        `${base}/api/board/critical-path?workspace=${encodeURIComponent(projDir)}&sprint=S1`,
      );
      assert.equal(cpmCycleRes.status, 200);
      const cpmCycleJson = (await cpmCycleRes.json()) as {
        ok: boolean;
        report: { hasCycle: boolean; cycles: string[][] };
      };
      assert.equal(cpmCycleJson.ok, true);
      assert.equal(cpmCycleJson.report.hasCycle, true);
      assert.ok(cpmCycleJson.report.cycles.length > 0);

      // 7. [P2] embed=1 on uninitialized outside workspace returns 403 (not 404)
      const uninitDir = makeTempDir("http-uninit-");
      const cpmEmbedUninit = await af(
        `${base}/api/board/critical-path?workspace=${encodeURIComponent(uninitDir)}&embed=1`,
      );
      assert.equal(cpmEmbedUninit.status, 403);

      // 8. [P2] Control-char / blank companion command rejects pre-lock with 400 VALIDATION_ERROR
      const teamYamlPath = path.join(projDir, ".agent-team", "team.yaml");
      const yamlBefore = await fsp.readFile(teamYamlPath, "utf8");
      const ctrlCmdRes = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          sync: false,
          architecture: { companions: { d2: { enabled: true, command: "d2\x07bad" } } },
        }),
      });
      assert.equal(ctrlCmdRes.status, 400);
      const blankCmdRes = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          sync: false,
          architecture: { companions: { d2: { enabled: true, command: "   " } } },
        }),
      });
      assert.equal(blankCmdRes.status, 400);
      assert.equal(await fsp.readFile(teamYamlPath, "utf8"), yamlBefore);

      // 9. [P1] Invalid/non-baseline JSON baselineFile (e.g. package.json) must not crash PATCH/GET or Doctor
      const badBaselinePatch = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: projDir,
          sync: false,
          architecture: {
            fitnessFunctions: {
              linter: "builtin-ts",
              mode: "warn",
              baselineFile: "package.json",
            },
          },
        }),
      });
      assert.equal(badBaselinePatch.status, 200);
      const badBaselinePatchJson = (await badBaselinePatch.json()) as {
        ok: boolean;
        builtinLayerScan: unknown;
        builtinLayerScanError: string | null;
      };
      assert.equal(badBaselinePatchJson.ok, true);
      assert.equal(badBaselinePatchJson.builtinLayerScan, null);
      assert.ok(
        typeof badBaselinePatchJson.builtinLayerScanError === "string" &&
          badBaselinePatchJson.builtinLayerScanError.length > 0,
      );

      const badBaselineGet = await af(
        `${base}/api/team/methodology?workspace=${encodeURIComponent(projDir)}`,
      );
      assert.equal(badBaselineGet.status, 200);
      const badBaselineGetJson = (await badBaselineGet.json()) as {
        ok: boolean;
        builtinLayerScan: unknown;
        builtinLayerScanError: string | null;
      };
      assert.equal(badBaselineGetJson.ok, true);
      assert.equal(badBaselineGetJson.builtinLayerScan, null);
      assert.ok(
        typeof badBaselineGetJson.builtinLayerScanError === "string" &&
          badBaselineGetJson.builtinLayerScanError.length > 0,
      );

      // Doctor with invalid baselineFile in warn mode stays ok=true with warning; in error mode sets ok=false cleanly
      const isolatedHome = process.env.HOME!;
      const warnBadBaselineDoc = buildDoctorReport(projDir, {
        homeDir: isolatedHome,
      });
      assert.equal(warnBadBaselineDoc.ok, true);
      assert.equal(warnBadBaselineDoc.methodology?.builtinLayerScan, null);
      const warnScanErr = warnBadBaselineDoc.migrationWarnings.find(
        (w) => w.id === "builtin-layer-scan-error",
      );
      assert.ok(warnScanErr);
      assert.equal(warnScanErr.severity, "warn");

      await runMethodologyCli([
        "set",
        "--dir",
        projDir,
        "--fitness-mode",
        "error",
        "--quiet",
      ]);
      const errBadBaselineDoc = buildDoctorReport(projDir, {
        homeDir: isolatedHome,
      });
      assert.equal(errBadBaselineDoc.ok, false);
      assert.equal(errBadBaselineDoc.methodology?.builtinLayerScan, null);
      const errScanErr = errBadBaselineDoc.migrationWarnings.find(
        (w) => w.id === "builtin-layer-scan-error",
      );
      assert.ok(errScanErr);
      assert.equal(errScanErr.severity, "error");
    } finally {
      await server.close();
    }
  });
});
