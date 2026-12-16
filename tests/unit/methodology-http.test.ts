import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initBoardFile, registerProject } from "../../src/board/index.js";
import { compileTeam } from "../../src/compiler/index.js";
import { getTeamYamlPath } from "../../src/models/index.js";
import { parseTeamYaml } from "../../src/schema/team.js";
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

describe("Methodology HTTP REST API & Team Discovery", () => {
  let tmpDir: string;
  let projDir: string;
  let boardOnlyDir: string;
  let unauthDir: string;
  let origHome: string | undefined;
  let origStudioHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "av-meth-http-"));
    origHome = process.env.HOME;
    origStudioHome = process.env.AGENT_STUDIO_HOME;
    process.env.HOME = tmpDir;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, ".agent-studio");

    projDir = path.join(tmpDir, "idesign-demo");
    await fsp.mkdir(projDir, { recursive: true });
    await fsp.writeFile(
      path.join(projDir, "package.json"),
      JSON.stringify(
        {
          name: "idesign-demo",
          version: "1.0.0",
          devDependencies: {
            "dependency-cruiser": "^16.0.0",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(
      path.join(projDir, ".dependency-cruiser.js"),
      "module.exports = { forbidden: [] };\n",
      "utf8",
    );
    await fsp.writeFile(path.join(projDir, "appmap.yml"), "name: idesign-demo\n", "utf8");
    await fsp.mkdir(path.join(projDir, "gold_traces"), { recursive: true });
    await fsp.writeFile(
      path.join(projDir, "gold_traces", "manifest.yaml"),
      "traces: []\n",
      "utf8",
    );

    scaffoldAgentTeam(projDir, {
      projectId: "idesign-demo",
      projectTitle: "IDesign Demo",
    });
    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "idesign-demo",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      root: projDir,
      id: "idesign-demo",
      title: "IDesign Demo",
      setDefault: true,
    });
    compileTeam(projDir);

    boardOnlyDir = path.join(tmpDir, "board-only");
    await initBoardFile(path.join(boardOnlyDir, "pipeline", "board.json"), {
      projectId: "board-only",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      root: boardOnlyDir,
      id: "board-only",
      title: "Board Only",
      setDefault: false,
    });

    unauthDir = path.join(tmpDir, "unauth-outside");
    await fsp.mkdir(unauthDir, { recursive: true });
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origStudioHome;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("serves GET/PATCH /api/team/methodology, GET /api/team extensions, preset guards, validation, and lock safety", async () => {
    const emptyDir = path.join(tmpDir, "empty-dirs");
    const server = createStudioServer({
      port: 0,
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      extraWorkspaces: [projDir, boardOnlyDir],
      includeGlobalTelemetryFile: false,
    });
    const { port } = await server.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const af = (url: string, init?: RequestInit) =>
      authedFetch(server.authToken, url, init);

    try {
      // 1. GET /api/team/methodology on unconfigured board-only workspace
      const unconfResp = await af(
        `${base}/api/team/methodology?workspace=${encodeURIComponent(boardOnlyDir)}`,
      );
      assert.equal(unconfResp.status, 200);
      const unconfJson = (await unconfResp.json()) as {
        ok: boolean;
        configured: boolean;
        architecture: unknown;
        process: unknown;
        presets: { architecture: unknown[]; process: unknown[] };
        fitness: { stack: string; recommendations: unknown[] };
        appmap: { configPresent: boolean; goldTracesPresent: boolean };
        callChainValidation: { ok: boolean; enabled: boolean; issues: string[] };
        compiledPreview: { markdown: string; chars: number; estTokens: number; maxChars: number };
      };
      assert.equal(unconfJson.ok, true);
      assert.equal(unconfJson.configured, false);
      assert.equal(unconfJson.architecture, null);
      assert.equal(unconfJson.process, null);
      assert.equal(unconfJson.presets.architecture.length, 6);
      assert.equal(unconfJson.presets.process.length, 5);
      assert.equal(unconfJson.callChainValidation.ok, true);
      assert.equal(unconfJson.compiledPreview.markdown, "");
      assert.equal(unconfJson.compiledPreview.chars, 0);

      // 2. GET /api/team/methodology with embed=1 defaults to scoped primary extraWorkspace
      const embedResp = await af(`${base}/api/team/methodology?embed=1`);
      assert.equal(embedResp.status, 200);
      const embedJson = (await embedResp.json()) as {
        ok: boolean;
        projectId: string | null;
        workspaceRoot: string;
        configured: boolean;
        fitness: {
          stack: string;
          recommendations: Array<{ linter: string; installed: boolean; configPresent: boolean }>;
        };
        appmap: { configPresent: boolean; goldTracesPresent: boolean };
      };
      assert.equal(embedJson.ok, true);
      assert.equal(embedJson.projectId, "idesign-demo");
      assert.equal(embedJson.configured, true);
      assert.equal(embedJson.fitness.stack, "node");
      assert.equal(
        embedJson.fitness.recommendations.find((r) => r.linter === "dependency-cruiser")
          ?.installed,
        true,
      );
      assert.equal(embedJson.appmap.configPresent, true);
      assert.equal(embedJson.appmap.goldTracesPresent, true);

      // 3. PATCH /api/team/methodology applies idesign + idesign-project-design with sync: true
      // Remove stock adr/volatility-audit skills first to verify auto-scaffolding
      await fsp.rm(path.join(projDir, ".agent-team", "skills", "adr"), {
        recursive: true,
        force: true,
      });
      await fsp.rm(path.join(projDir, ".agent-team", "skills", "volatility-audit"), {
        recursive: true,
        force: true,
      });

      const applyResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: true,
          applyArchitecturePreset: { preset: "idesign" },
          applyProcessPreset: { preset: "idesign-project-design" },
        }),
      });
      assert.equal(applyResp.status, 200);
      const applyJson = (await applyResp.json()) as {
        ok: boolean;
        architecture: { preset: string; invariants: Array<{ id: string }> };
        process: { preset: string; volatilityAudit?: { enabled: boolean } };
        warnings: string[];
        callChainValidation: { ok: boolean; enabled: boolean; issues: string[] };
        compiledPreview: { markdown: string; chars: number; estTokens: number; maxChars: number };
        compileResult?: { totalFiles: number };
      };
      assert.equal(applyJson.ok, true);
      assert.equal(applyJson.architecture.preset, "idesign");
      assert.ok(
        applyJson.architecture.invariants.some(
          (inv) => inv.id === "idesign-tests-mandatory",
        ),
      );
      assert.equal(applyJson.process.preset, "idesign-project-design");
      assert.equal(applyJson.process.volatilityAudit?.enabled, true);
      assert.equal(applyJson.callChainValidation.ok, true);
      assert.equal(applyJson.callChainValidation.enabled, true);
      assert.match(applyJson.compiledPreview.markdown, /## Architecture & Process Profile/);
      assert.ok(applyJson.compiledPreview.chars > 0);
      assert.ok(applyJson.compiledPreview.chars <= 1800);
      assert.ok(applyJson.compiledPreview.estTokens > 0);
      assert.ok((applyJson.compileResult?.totalFiles ?? 0) > 0);

      // Verify skills/adr & skills/volatility-audit scaffolded and compiled
      assert.equal(
        fs.existsSync(path.join(projDir, ".agent-team", "skills", "adr", "SKILL.md")),
        true,
      );
      assert.equal(
        fs.existsSync(
          path.join(projDir, ".agent-team", "skills", "volatility-audit", "SKILL.md"),
        ),
        true,
      );
      assert.equal(
        fs.existsSync(
          path.join(projDir, ".claude", "skills", "volatility-audit", "SKILL.md"),
        ),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(projDir, ".github", "skills", "adr", "SKILL.md")),
        true,
      );

      // Verify compiled AGENTS.md includes the Methodology section
      const compiledRules = await fsp.readFile(
        path.join(
          projDir,
          ".agents",
          "plugins",
          "idesign-demo-team",
          "rules",
          "AGENTS.md",
        ),
        "utf8",
      );
      assert.match(compiledRules, /## Architecture & Process Profile/);
      assert.match(compiledRules, /idesign-tests-mandatory/);

      // 4. Verify GET /api/team reflects architecture and process summaries cleanly
      const teamResp = await af(`${base}/api/team?project=idesign-demo`);
      assert.equal(teamResp.status, 200);
      const teamJson = (await teamResp.json()) as {
        hasManifest: boolean;
        architecture?: { preset: string };
        process?: { preset: string };
      };
      assert.equal(teamJson.hasManifest, true);
      assert.equal(teamJson.architecture?.preset, "idesign");
      assert.equal(teamJson.process?.preset, "idesign-project-design");

      // 5. Verify GET /api/team/methodology returns full configured snapshot
      const getMethResp = await af(
        `${base}/api/team/methodology?project=idesign-demo`,
      );
      assert.equal(getMethResp.status, 200);
      const getMethJson = (await getMethResp.json()) as {
        ok: boolean;
        configured: boolean;
        architecture: { preset: string } | null;
        process: { preset: string } | null;
        compiledPreview: { markdown: string; chars: number };
      };
      assert.equal(getMethJson.ok, true);
      assert.equal(getMethJson.configured, true);
      assert.equal(getMethJson.architecture?.preset, "idesign");
      assert.equal(getMethJson.process?.preset, "idesign-project-design");
      assert.match(getMethJson.compiledPreview.markdown, /## Architecture & Process Profile/);

      // 6. Customize callRules & phases -> 409 CUSTOM_RULES_OVERWRITE_REQUIRED without confirmOverwrite
      const customResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          architecture: {
            callRules: [
              { from: "clients", to: "managers", mode: "allowed" },
              { from: "managers", to: "engines", mode: "allowed" },
              { from: "engines", to: "resource-access", mode: "allowed" },
              { from: "resource-access", to: "resources", mode: "allowed" },
              { from: "clients", to: "engines", mode: "allowed", note: "custom bypass" },
            ],
          },
          process: {
            phases: [
              {
                id: "custom-design",
                name: "Custom Design",
                boardStage: "design",
                ownerRoles: ["architect"],
                requiredArtifacts: [],
                exitCriteria: [],
                advisoryOnly: true,
              },
            ],
          },
        }),
      });
      assert.equal(customResp.status, 200);

      const conflictResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          applyArchitecturePreset: { preset: "modular-monolith" },
          applyProcessPreset: { preset: "agile-scrum" },
        }),
      });
      assert.equal(conflictResp.status, 409);
      const conflictJson = (await conflictResp.json()) as {
        ok: boolean;
        errorCode: string;
        conflicts: string[];
      };
      assert.equal(conflictJson.ok, false);
      assert.equal(conflictJson.errorCode, "CUSTOM_RULES_OVERWRITE_REQUIRED");
      assert.ok(conflictJson.conflicts.length >= 2);

      // Confirm team.yaml was NOT overwritten on 409
      const afterConflictManifest = parseTeamYaml(
        await fsp.readFile(getTeamYamlPath(projDir), "utf8"),
      );
      assert.equal(afterConflictManifest.architecture?.preset, "idesign");
      assert.equal(afterConflictManifest.process?.preset, "idesign-project-design");

      // Retry with confirmOverwrite: true -> 200 OK
      const confirmedResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          applyArchitecturePreset: {
            preset: "modular-monolith",
            confirmOverwrite: true,
          },
          applyProcessPreset: {
            preset: "agile-scrum",
            confirmOverwrite: true,
          },
        }),
      });
      assert.equal(confirmedResp.status, 200);
      const confirmedJson = (await confirmedResp.json()) as {
        ok: boolean;
        architecture: { preset: string };
        process: { preset: string };
      };
      assert.equal(confirmedJson.ok, true);
      assert.equal(confirmedJson.architecture.preset, "modular-monolith");
      assert.equal(confirmedJson.process.preset, "agile-scrum");

      // Without resetAll, applyProcessPreset preserves volatilityAudit setting; disabling explicitly removes skills
      const postSwitchManifest = parseTeamYaml(
        await fsp.readFile(getTeamYamlPath(projDir), "utf8"),
      );
      assert.equal(postSwitchManifest.skills.includes("skills/adr"), true);
      assert.equal(
        postSwitchManifest.skills.includes("skills/volatility-audit"),
        true,
      );

      const disableSkillsResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          process: {
            adr: { enabled: false },
            volatilityAudit: { enabled: false },
          },
        }),
      });
      assert.equal(disableSkillsResp.status, 200);
      const afterDisableManifest = parseTeamYaml(
        await fsp.readFile(getTeamYamlPath(projDir), "utf8"),
      );
      assert.equal(afterDisableManifest.skills.includes("skills/adr"), false);
      assert.equal(
        afterDisableManifest.skills.includes("skills/volatility-audit"),
        false,
      );

      // 7. Security & validation error cases
      // 7a. 403 unauthorized workspace root & protected home root
      const escapeGet = await af(
        `${base}/api/team/methodology?workspace=${encodeURIComponent(unauthDir)}`,
      );
      assert.equal(escapeGet.status, 403);

      const homeEscapeGet = await af(
        `${base}/api/team/methodology?workspace=${encodeURIComponent(os.homedir())}`,
      );
      assert.equal(homeEscapeGet.status, 403);

      const escapePatch = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: unauthDir,
          applyArchitecturePreset: { preset: "idesign" },
        }),
      });
      assert.equal(escapePatch.status, 403);

      // 7b. 404 WORKSPACE_NOT_CONFIGURED for board-only repo
      const notConfiguredPatch = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: boardOnlyDir,
          applyArchitecturePreset: { preset: "idesign" },
        }),
      });
      assert.equal(notConfiguredPatch.status, 404);
      const notConfiguredJson = (await notConfiguredPatch.json()) as {
        ok: boolean;
        errorCode: string;
      };
      assert.equal(notConfiguredJson.ok, false);
      assert.equal(notConfiguredJson.errorCode, "WORKSPACE_NOT_CONFIGURED");

      // 7c. 400 path traversal rejection (baselineFile & pathPatterns)
      const traversalBaseline = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          architecture: {
            fitnessFunctions: {
              mode: "warn",
              baselineFile: "../../etc/passwd",
            },
          },
        }),
      });
      assert.equal(traversalBaseline.status, 400);

      const traversalPattern = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          architecture: {
            layers: [
              {
                id: "core",
                label: "Core",
                role: "domain",
                pathPatterns: ["../outside/**"],
              },
            ],
          },
        }),
      });
      assert.equal(traversalPattern.status, 400);

      // 7d. 422 invalid layer reference in callRules (leaves team.yaml untouched)
      const badLayerRef = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          architecture: {
            callRules: [
              { from: "ghost-layer", to: "shared", mode: "allowed" },
            ],
          },
        }),
      });
      assert.equal(badLayerRef.status, 422);
      const afterBadRefManifest = parseTeamYaml(
        await fsp.readFile(getTeamYamlPath(projDir), "utf8"),
      );
      assert.equal(afterBadRefManifest.architecture?.preset, "modular-monolith");

      // 8. Concurrent PATCH lock safety (Promise.all)
      const concurrentResponses = await Promise.all([
        af(`${base}/api/team/methodology`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            project: "idesign-demo",
            sync: false,
            architecture: {
              summary: "Concurrent arch summary",
              fitnessFunctions: { mode: "warn", linter: "dependency-cruiser" },
            },
          }),
        }),
        af(`${base}/api/team/methodology`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            project: "idesign-demo",
            sync: false,
            process: {
              ceremonyPolicy: { defaultTier: "architectural" },
            },
          }),
        }),
        af(`${base}/api/team/methodology`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            project: "idesign-demo",
            sync: false,
            architecture: {
              closedLayers: false,
            },
          }),
        }),
      ]);
      for (const r of concurrentResponses) {
        assert.equal(r.status, 200);
      }
      const afterConcurrent = parseTeamYaml(
        await fsp.readFile(getTeamYamlPath(projDir), "utf8"),
      );
      assert.equal(afterConcurrent.architecture?.summary, "Concurrent arch summary");
      assert.equal(afterConcurrent.architecture?.fitnessFunctions?.mode, "warn");
      assert.equal(afterConcurrent.architecture?.closedLayers, false);
      assert.equal(
        afterConcurrent.process?.ceremonyPolicy.defaultTier,
        "architectural",
      );

      // 9. Null clearing deletes architecture and process & clears GET /api/team summaries
      const clearResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: true,
          architecture: null,
          process: null,
        }),
      });
      assert.equal(clearResp.status, 200);
      const clearJson = (await clearResp.json()) as {
        ok: boolean;
        architecture: unknown;
        process: unknown;
        compiledPreview: { markdown: string; chars: number };
      };
      assert.equal(clearJson.ok, true);
      assert.equal(clearJson.architecture, null);
      assert.equal(clearJson.process, null);
      assert.equal(clearJson.compiledPreview.markdown, "");
      assert.equal(clearJson.compiledPreview.chars, 0);

      const teamClearedResp = await af(`${base}/api/team?project=idesign-demo`);
      assert.equal(teamClearedResp.status, 200);
      const teamClearedJson = (await teamClearedResp.json()) as {
        architecture?: unknown;
        process?: unknown;
      };
      assert.equal(teamClearedJson.architecture, undefined);
      assert.equal(teamClearedJson.process, undefined);

      // 10. embed=1 + project=all, embed=1 cross-workspace 403, and project/workspace mismatch 403
      const embedAllResp = await af(
        `${base}/api/team/methodology?embed=1&project=all`,
      );
      assert.equal(embedAllResp.status, 200);
      const embedAllJson = (await embedAllResp.json()) as {
        ok: boolean;
        projectId: string | null;
      };
      assert.equal(embedAllJson.ok, true);
      assert.equal(embedAllJson.projectId, "idesign-demo");

      const embedTeamAllResp = await af(`${base}/api/team?embed=1&project=all`);
      assert.equal(embedTeamAllResp.status, 200);
      const embedTeamAllJson = (await embedTeamAllResp.json()) as {
        project: { id: string };
      };
      assert.equal(embedTeamAllJson.project.id, "idesign-demo");

      const embedCrossWsGet = await af(
        `${base}/api/team/methodology?embed=1&workspace=${encodeURIComponent(boardOnlyDir)}`,
      );
      assert.equal(embedCrossWsGet.status, 403);

      const embedCrossProjGet = await af(
        `${base}/api/team/methodology?embed=1&project=board-only`,
      );
      assert.equal(embedCrossProjGet.status, 403);

      const embedCrossWsPatch = await af(
        `${base}/api/team/methodology?embed=1`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspace: boardOnlyDir,
            applyArchitecturePreset: { preset: "idesign" },
          }),
        },
      );
      assert.equal(embedCrossWsPatch.status, 403);

      const mismatchGet = await af(
        `${base}/api/team/methodology?project=idesign-demo&workspace=${encodeURIComponent(boardOnlyDir)}`,
      );
      assert.equal(mismatchGet.status, 403);

      const mismatchPatch = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          workspace: boardOnlyDir,
          applyArchitecturePreset: { preset: "idesign" },
        }),
      });
      assert.equal(mismatchPatch.status, 403);

      // 11. Partial process PATCH on repo without prior process seeds baseline -> no phantom 409 on preset apply
      const partialProcResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          process: {
            ceremonyPolicy: { defaultTier: "architectural" },
            volatilityAudit: { enabled: true },
          },
        }),
      });
      assert.equal(partialProcResp.status, 200);
      const partialProcJson = (await partialProcResp.json()) as {
        ok: boolean;
        process: { preset: string; phases: unknown[]; ceremonyPolicy: { defaultTier: string } };
      };
      assert.equal(partialProcJson.ok, true);
      assert.equal(partialProcJson.process.preset, "agile-scrum");
      assert.ok(partialProcJson.process.phases.length > 0);
      assert.equal(partialProcJson.process.ceremonyPolicy.defaultTier, "architectural");

      // Subsequent applyProcessPreset without confirmOverwrite succeeds without phantom 409
      const subsequentPresetResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          applyProcessPreset: { preset: "idesign-project-design" },
        }),
      });
      assert.equal(subsequentPresetResp.status, 200);

      // Clearing process with null removes skills/volatility-audit from manifest.skills
      const clearProcOnlyResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          sync: false,
          process: null,
        }),
      });
      assert.equal(clearProcOnlyResp.status, 200);
      const afterClearProcOnly = parseTeamYaml(
        await fsp.readFile(getTeamYamlPath(projDir), "utf8"),
      );
      assert.equal(
        afterClearProcOnly.skills.includes("skills/volatility-audit"),
        false,
      );

      // 12. 400 malformed JSON, 413 PAYLOAD_TOO_LARGE, and prototype pollution key stripping
      const badJsonResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: "{not-valid-json",
      });
      assert.equal(badJsonResp.status, 400);

      const oversizeResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "idesign-demo",
          architecture: { summary: "x".repeat(520 * 1024) },
        }),
      });
      assert.equal(oversizeResp.status, 413);

      const protoPatchResp = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: '{"project":"idesign-demo","sync":false,"architecture":{"summary":"safe-proto","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}}',
      });
      assert.equal(protoPatchResp.status, 200);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);

      // 13. 422 INVALID_TEAM_MANIFEST on GET and PATCH for malformed YAML
      const badYamlDir = path.join(tmpDir, "bad-yaml-ws");
      await fsp.mkdir(path.join(badYamlDir, ".agent-team"), { recursive: true });
      await fsp.writeFile(
        path.join(badYamlDir, ".agent-team", "team.yaml"),
        "schemaVersion: 1\nproject: [\nunclosed\n",
        "utf8",
      );
      const badYamlGet = await af(
        `${base}/api/team/methodology?workspace=${encodeURIComponent(badYamlDir)}`,
      );
      assert.equal(badYamlGet.status, 422);
      const badYamlGetJson = (await badYamlGet.json()) as {
        ok: boolean;
        errorCode: string;
      };
      assert.equal(badYamlGetJson.ok, false);
      assert.equal(badYamlGetJson.errorCode, "INVALID_TEAM_MANIFEST");

      const badYamlPatch = await af(`${base}/api/team/methodology`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: badYamlDir,
          applyArchitecturePreset: { preset: "idesign" },
        }),
      });
      assert.equal(badYamlPatch.status, 422);
      const badYamlPatchJson = (await badYamlPatch.json()) as {
        ok: boolean;
        errorCode: string;
      };
      assert.equal(badYamlPatchJson.ok, false);
      assert.equal(badYamlPatchJson.errorCode, "INVALID_TEAM_MANIFEST");
    } finally {
      await server.close();
    }
  });
});
