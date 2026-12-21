import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  checkTeamDrift,
  compileTeam,
  installGlobalSetupAgent,
  verifyGeneratedMarkdownHash,
} from "../../src/compiler/index.js";
import {
  renderSharedTeamRules,
  splitFrontmatter,
} from "../../src/compiler/shared.js";
import { parseTeamYaml, serializeTeamYaml, type TeamManifest } from "../../src/schema/team.js";
import {
  buildDefaultTeamManifest,
  getDefaultSkills,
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

describe("S1-99: Session Retrospective Skill, Templates & ask_human Guardrail", () => {
  it("ships stock session-retrospective skill under 8 KB matching repo canonical SKILL.md", () => {
    const stock = getDefaultSkills().find((s) => s.id === "session-retrospective");
    assert.ok(stock, "Expected session-retrospective in getDefaultSkills()");
    assert.ok(
      Buffer.byteLength(stock.content, "utf8") < 8192,
      "session-retrospective/SKILL.md must stay under 8 KB",
    );

    const { frontmatter, body } = splitFrontmatter(stock.content);
    const fm = parseYaml(frontmatter ?? "") as Record<string, unknown>;
    assert.equal(fm.name, "session-retrospective");
    assert.equal(typeof fm.description, "string");
    assert.ok((fm.description as string).length > 20);
    assert.equal(fm["argument-hint"], "[optional sessionId or focus]");
    assert.equal(
      fm["disable-model-invocation"],
      true,
      "disable-model-invocation must be true per writing-for-agents audit so high-side-effect retros do not auto-fire unprompted",
    );

    // 5-step playbook checks
    assert.match(body, /op: "retrospective"/);
    assert.match(body, /baselineWindow: "7d"/);
    assert.match(body, /Reasoning Bleed \/ Tier Mismatch/);
    assert.match(body, /Prompt Cache Misses/);
    assert.match(body, /Redundant Reads \/ Exploration Bloat/);
    assert.match(body, /2-Strike Error Churn/);
    assert.match(body, /Context Bloat & Handoff Gaps/);
    assert.match(body, /Confirmed Wins/);
    assert.match(body, /ask_human/);
    assert.match(body, /timeoutSeconds: 600/);
    assert.match(body, /promptId/);
    assert.match(body, /agent-studio sync --check/);
    assert.match(body, /docs\/retrospectives\//);

    // Repo canonical .agent-team/skills/session-retrospective/SKILL.md stays in sync with stock template
    const repoSkillRaw = fs.readFileSync(
      path.join(
        process.cwd(),
        ".agent-team",
        "skills",
        "session-retrospective",
        "SKILL.md",
      ),
      "utf8",
    );
    assert.equal(repoSkillRaw.replace(/\r\n/g, "\n"), stock.content);
  });

  it("registers skills/session-retrospective in repo .agent-team/team.yaml and updates orchestrator.md", () => {
    const repoManifest = parseTeamYaml(
      fs.readFileSync(path.join(process.cwd(), ".agent-team", "team.yaml"), "utf8"),
    );
    assert.ok(repoManifest.skills.includes("skills/session-retrospective"));

    const orchMd = fs.readFileSync(
      path.join(process.cwd(), ".agent-team", "agents", "orchestrator.md"),
      "utf8",
    );
    assert.match(orchMd, /\/session-retrospective/);
    assert.match(orchMd, /NEVER in plain chat prose or native ask tools/);
    assert.match(orchMd, /yes\/no go-ahead, approval, and next-step confirmations/);
  });

  it("scaffoldAgentTeam() includes session-retrospective and compiles cleanly across all 3 IDEs", () => {
    const repo = makeTempDir("av-retro-compile-");
    const scaffolded = scaffoldAgentTeam(repo, {
      projectId: "retro-app",
      projectTitle: "Retro App",
    });

    assert.ok(scaffolded.manifest.skills.includes("skills/session-retrospective"));
    assert.ok(
      fs.existsSync(
        path.join(repo, ".agent-team", "skills", "session-retrospective", "SKILL.md"),
      ),
    );

    const compileRes = compileTeam(repo);
    assert.equal(compileRes.skippedModified.length, 0);
    assert.equal(checkTeamDrift(repo).ok, true);

    const agySkill = path.join(
      repo,
      ".agents",
      "plugins",
      "retro-app-team",
      "skills",
      "session-retrospective",
      "SKILL.md",
    );
    const ccSkill = path.join(
      repo,
      ".claude",
      "skills",
      "session-retrospective",
      "SKILL.md",
    );
    const vscSkill = path.join(
      repo,
      ".github",
      "skills",
      "session-retrospective",
      "SKILL.md",
    );
    const vscRetroPrompt = path.join(repo, ".github", "prompts", "retro.prompt.md");

    for (const filePath of [agySkill, ccSkill, vscSkill]) {
      assert.ok(fs.existsSync(filePath), `Expected compiled skill at ${filePath}`);
      const raw = fs.readFileSync(filePath, "utf8");
      assert.equal(verifyGeneratedMarkdownHash(raw), true);
      const fm = parseYaml(splitFrontmatter(raw).frontmatter ?? "") as Record<
        string,
        unknown
      >;
      assert.equal(fm.name, "session-retrospective");
      assert.equal(fm["disable-model-invocation"], true);
    }

    // Default "copilot" harness omits .github/prompts/retro.prompt.md in favor of .github/skills/session-retrospective/SKILL.md
    assert.equal(fs.existsSync(vscRetroPrompt), false);
  });

  it("emits .github/prompts/retro.prompt.md in legacy-local Copilot harness when skill is enabled", () => {
    const repo = makeTempDir("av-retro-legacy-");
    scaffoldAgentTeam(repo, {
      projectId: "retro-legacy",
      projectTitle: "Retro Legacy",
    });

    const teamYamlPath = path.join(repo, ".agent-team", "team.yaml");
    const manifest: TeamManifest = parseTeamYaml(fs.readFileSync(teamYamlPath, "utf8"));
    manifest.workflow.copilotHarness = "legacy-local";
    fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");

    compileTeam(repo);
    const retroPromptPath = path.join(repo, ".github", "prompts", "retro.prompt.md");
    assert.ok(fs.existsSync(retroPromptPath));
    const retroPromptRaw = fs.readFileSync(retroPromptPath, "utf8");
    assert.equal(verifyGeneratedMarkdownHash(retroPromptRaw), true);
    const fm = parseYaml(splitFrontmatter(retroPromptRaw).frontmatter ?? "") as Record<
      string,
      unknown
    >;
    assert.equal(fm.agent, "agent");
    assert.equal(typeof fm.description, "string");
    assert.equal(checkTeamDrift(repo).ok, true);

    // Removing skills/session-retrospective omits retro.prompt.md
    manifest.skills = manifest.skills.filter((s) => s !== "skills/session-retrospective");
    fs.writeFileSync(teamYamlPath, serializeTeamYaml(manifest), "utf8");
    fs.rmSync(retroPromptPath, { force: true });
    compileTeam(repo);
    assert.equal(fs.existsSync(retroPromptPath), false);
    assert.equal(checkTeamDrift(repo).ok, true);
  });

  it("renderSharedTeamRules() enforces strengthened ask_human (no plain-text yes/no) guardrail", () => {
    const repo = makeTempDir("av-rules-ask-human-");
    const { manifest } = buildDefaultTeamManifest(repo, {
      projectId: "rules-app",
      projectTitle: "Rules App",
    });

    const rules = renderSharedTeamRules(manifest);
    assert.match(rules, /NEVER use native ask tools/);
    assert.match(
      rules,
      /NEVER ask yes\/no go-ahead, approval, or next-step confirmation questions in plain chat prose/,
    );
    assert.match(rules, /kind: "approval"/);
    assert.match(rules, /ALL user questions, confirmations, and multiple-choice prompts/);

    const nativeManifest: TeamManifest = {
      ...manifest,
      workflow: {
        ...manifest.workflow,
        humanQuestions: "native-ide",
      },
    };
    const nativeRules = renderSharedTeamRules(nativeManifest);
    assert.doesNotMatch(nativeRules, /NEVER ask yes\/no go-ahead/);
    assert.match(nativeRules, /Live Execution Progress Checklist/);
    assert.match(nativeRules, /update_steps/);
    assert.match(nativeRules, /TodoWrite/);
    assert.match(nativeRules, /manage_todo_list/);

    const buildPluginSrc = fs.readFileSync(
      path.join(process.cwd(), "antigravity-plugin", "scripts", "build-plugin.mjs"),
      "utf8",
    );
    assert.match(buildPluginSrc, /Live execution progress \(\\`update_steps\\`\)/);
  });

  it("installGlobalSetupAgent() installs session-retrospective across IDEs and retro.prompt.md in legacy-local", () => {
    const fakeHome = makeTempDir("av-global-retro-");
    const vsCodeUserDir = path.join(fakeHome, "vscode-user");

    const res = installGlobalSetupAgent({
      homeDir: fakeHome,
      vscodeUserDir: vsCodeUserDir,
    });
    assert.ok(
      fs.existsSync(
        path.join(
          fakeHome,
          ".gemini",
          "config",
          "plugins",
          "agent-studio",
          "skills",
          "session-retrospective",
          "SKILL.md",
        ),
      ),
    );
    assert.ok(
      fs.existsSync(
        path.join(fakeHome, ".claude", "skills", "session-retrospective", "SKILL.md"),
      ),
    );
    assert.ok(
      fs.existsSync(
        path.join(
          res.copilotHomeDir,
          "skills",
          "session-retrospective",
          "SKILL.md",
        ),
      ),
    );

    const legacyHome = makeTempDir("av-global-retro-legacy-");
    const legacyVsCode = path.join(legacyHome, "vscode-user");
    installGlobalSetupAgent({
      homeDir: legacyHome,
      vscodeUserDir: legacyVsCode,
      harness: "legacy-local",
    });
    const legacyRetroPrompt = path.join(legacyVsCode, "prompts", "retro.prompt.md");
    assert.ok(fs.existsSync(legacyRetroPrompt));

    // Upgrading back to copilot harness cleans unmodified retro.prompt.md
    const upgraded = installGlobalSetupAgent({
      homeDir: legacyHome,
      vscodeUserDir: legacyVsCode,
      harness: "copilot",
    });
    assert.equal(fs.existsSync(legacyRetroPrompt), false);
    assert.ok(upgraded.cleanedLegacy.includes(legacyRetroPrompt));
  });
});
