import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runInit } from "../../src/cli/commands/init.js";
import { checkTeamDrift, compileTeam } from "../../src/compiler/index.js";
import { parseTeamYaml } from "../../src/schema/team.js";
import {
  SKILL_PACK_IDS,
  buildDefaultTeamManifest,
  detectRepoStack,
  getDefaultSkills,
  getSkillPack,
  listSkillPacks,
  renderTeamSetupSkillTemplate,
  renderVolatilityAuditSkillTemplate,
  resolveSkillPackSkills,
  scaffoldAgentTeam,
} from "../../src/templates/index.js";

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

describe("T2.5: Opt-in team-setup Skill-Pack Presets", () => {
  it("keeps default manifest and stock skills lean when skillPacks are omitted", () => {
    const repo = makeTempDir("av-presets-lean-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "plain-cli", bin: { cli: "./dist/cli.js" } }),
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "src", "cli"), { recursive: true });

    const detected = detectRepoStack(repo);
    assert.deepEqual(detected.recommendedSkillPacks, []);

    const { manifest } = buildDefaultTeamManifest(repo);
    for (const packId of SKILL_PACK_IDS) {
      assert.equal(
        manifest.skills.includes(`skills/${packId}`),
        false,
        `Lean default manifest must not include opt-in pack ${packId}`,
      );
    }
    const defaultSkills = getDefaultSkills(detected, manifest);
    for (const packId of SKILL_PACK_IDS) {
      assert.equal(
        defaultSkills.some((s) => s.id === packId),
        false,
        `getDefaultSkills() without skillPacks must omit ${packId}`,
      );
    }
  });

  it("recommends ui-ux-pro-max, impeccable-ui-lint, design-engineering, and graphify-ast only from concrete repo signals", () => {
    const repo = makeTempDir("av-presets-signals-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "web-studio-app",
        dependencies: { react: "^19.0.0", vite: "^6.0.0" },
      }),
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "web", "src", "styles"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "web", "src", "styles", "tokens.css"),
      ":root { --bg: #000; }\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "graph.json"),
      JSON.stringify({ nodes: [], links: [] }),
      "utf8",
    );

    const detected = detectRepoStack(repo);
    const recIds = detected.recommendedSkillPacks.map((r) => r.id);
    assert.deepEqual(recIds, [
      "ui-ux-pro-max",
      "impeccable-ui-lint",
      "design-engineering",
      "graphify-ast",
    ]);

    for (const rec of detected.recommendedSkillPacks) {
      assert.ok(rec.matchedSignals.length > 0);
      assert.ok(rec.reason.length > 10);
    }
  });

  it("recommends design-engineering for mockup-only frontend repos without CSS dirs and renders CSP-safe guidance", () => {
    const repo = makeTempDir("av-presets-mockups-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "mockup-only-app", dependencies: { vite: "^6.0.0" } }),
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "docs", "mockups", "flow"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "docs", "mockups", "flow", "mockup.html"),
      "<!doctype html><html><body>hi</body></html>\n",
      "utf8",
    );

    const detected = detectRepoStack(repo);
    assert.deepEqual(
      detected.recommendedSkillPacks.map((r) => r.id),
      ["ui-ux-pro-max", "impeccable-ui-lint", "design-engineering"],
    );

    const [deSkill] = resolveSkillPackSkills(["design-engineering"]);
    assert.ok(deSkill);
    assert.equal(deSkill.id, "design-engineering");
    assert.match(deSkill.content, /emilkowalski\/skills/i);
    assert.match(deSkill.content, /MIT License/i);
    assert.match(deSkill.content, /default-src 'none'/);
    assert.match(deSkill.content, /scale\(0\.95\)/);
    assert.match(deSkill.content, /improve-animations/);
    assert.match(deSkill.content, /break-ui/);
    assert.match(deSkill.content, /fix-layout-shift/);
    assert.match(deSkill.content, /npx skills@latest add emilkowalski\/skills/);
    const lineCount = deSkill.content.split("\n").length;
    assert.ok(lineCount >= 95 && lineCount <= 165, `Unexpected line count: ${lineCount}`);
  });

  it("resolves catalog packs, deduplicates, scaffolds into .agent-team, and compiles cleanly", async () => {
    assert.equal(listSkillPacks().length, 4);
    assert.equal(getSkillPack("ui-ux-pro-max").id, "ui-ux-pro-max");
    assert.equal(getSkillPack("design-engineering").id, "design-engineering");

    const resolved = resolveSkillPackSkills([
      "ui-ux-pro-max",
      "impeccable-ui-lint",
      "design-engineering",
      "ui-ux-pro-max",
    ]);
    assert.deepEqual(
      resolved.map((s) => s.id),
      ["ui-ux-pro-max", "impeccable-ui-lint", "design-engineering"],
    );

    const repo = makeTempDir("av-presets-init-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "preset-app", dependencies: { vite: "^6.0.0" } }),
      "utf8",
    );

    const initRes = await runInit(
      [
        "--project",
        repo,
        "--ides",
        "antigravity,claude-code,copilot-vscode",
        "--skill-packs",
        "ui-ux-pro-max,impeccable-ui-lint",
        "--skill-pack",
        "design-engineering,graphify-ast",
        "--non-interactive",
        "--quiet",
      ],
      { setExitCode: false },
    );
    assert.equal(initRes.ok, true);

    const teamYaml = parseTeamYaml(
      fs.readFileSync(path.join(repo, ".agent-team", "team.yaml"), "utf8"),
    );
    assert.ok(teamYaml.skills.includes("skills/ui-ux-pro-max"));
    assert.ok(teamYaml.skills.includes("skills/impeccable-ui-lint"));
    assert.ok(teamYaml.skills.includes("skills/design-engineering"));
    assert.ok(teamYaml.skills.includes("skills/graphify-ast"));

    for (const id of SKILL_PACK_IDS) {
      assert.ok(
        fs.existsSync(
          path.join(repo, ".agent-team", "skills", id, "SKILL.md"),
        ),
      );
    }

    assert.equal(checkTeamDrift(repo).ok, true);

    const directRepo = makeTempDir("av-presets-scaffold-");
    const scaffolded = scaffoldAgentTeam(directRepo, {
      skillPacks: ["graphify-ast"],
    });
    assert.ok(scaffolded.manifest.skills.includes("skills/graphify-ast"));
    assert.equal(compileTeam(directRepo).skippedModified.length, 0);
  });

  it("rejects unknown skill-pack IDs clearly and keeps repo SKILL.md templates in sync", async () => {
    const repo = makeTempDir("av-presets-invalid-");
    await assert.rejects(
      () =>
        runInit(
          [
            "--project",
            repo,
            "--skill-packs",
            "unknown-pack",
            "--non-interactive",
            "--quiet",
          ],
          { setExitCode: false },
        ),
      /Unknown skill pack "unknown-pack"/,
    );

    const repoTeamSetup = fs
      .readFileSync(
        path.join(process.cwd(), ".agent-team", "skills", "team-setup", "SKILL.md"),
        "utf8",
      )
      .replace(/\r\n/g, "\n");
    assert.equal(repoTeamSetup, renderTeamSetupSkillTemplate());
    assert.match(repoTeamSetup, /Opt-In Domain Skill-Pack Presets/);

    const repoVolAudit = fs
      .readFileSync(
        path.join(process.cwd(), ".agent-team", "skills", "volatility-audit", "SKILL.md"),
        "utf8",
      )
      .replace(/\r\n/g, "\n");
    assert.equal(repoVolAudit, renderVolatilityAuditSkillTemplate());
    assert.match(repoVolAudit, /agent-studio graphify --svg/);
  });
});
