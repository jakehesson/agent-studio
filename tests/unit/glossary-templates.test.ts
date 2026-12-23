import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  renderMethodologyRulesSection,
  renderSharedTeamRules,
} from "../../src/compiler/shared.js";
import {
  getArchitecturePreset,
  getProcessPreset,
} from "../../src/schema/team.js";
import {
  DEFAULT_GLOSSARY_MAX_BYTES,
  DEFAULT_GLOSSARY_PATH,
  inspectGlossaryStatus,
  renderGlossaryTemplate,
  scaffoldGlossaryIfMissing,
} from "../../src/templates/glossary.js";
import { buildDefaultTeamManifest } from "../../src/templates/manifest.js";
import {
  renderArchitectPrompt,
  renderCodeReviewerPrompt,
  renderTeamSetupPrompt,
} from "../../src/templates/prompts.js";
import {
  renderArchitectureSpecSkillTemplate,
  renderCodeReviewSkillTemplate,
  renderTeamSetupSkillTemplate,
  renderVolatilityAuditSkillTemplate,
} from "../../src/templates/skills.js";

describe("S1-164: Optional Domain Glossary Templates, Compiler Pointer & Prompts", () => {
  let tmpRoot: string;

  function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(tmpRoot, prefix));
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "av-glossary-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("emits 0 extra bytes across rules, prompts, and skills when glossary is omitted or disabled", () => {
    const repo = makeTempDir("disabled-parity-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "glossary-parity" }),
      "utf8",
    );

    const { manifest: omitted, detected } = buildDefaultTeamManifest(repo);
    omitted.architecture = structuredClone(getArchitecturePreset("idesign").profile);
    omitted.process = structuredClone(
      getProcessPreset("idesign-project-design").profile,
    );

    const disabled = structuredClone(omitted);
    disabled.architecture = {
      ...disabled.architecture!,
      glossary: {
        enabled: false,
        path: DEFAULT_GLOSSARY_PATH,
        maxBytes: DEFAULT_GLOSSARY_MAX_BYTES,
      },
    };

    assert.equal(
      renderMethodologyRulesSection(disabled),
      renderMethodologyRulesSection(omitted),
    );
    assert.equal(
      renderSharedTeamRules(disabled),
      renderSharedTeamRules(omitted),
    );
    assert.equal(
      renderMethodologyRulesSection(omitted).includes("Domain Glossary"),
      false,
    );

    assert.equal(
      renderArchitectPrompt(disabled),
      renderArchitectPrompt(omitted),
    );
    assert.equal(
      renderCodeReviewerPrompt(disabled, detected),
      renderCodeReviewerPrompt(omitted, detected),
    );
    assert.equal(
      renderTeamSetupPrompt(disabled),
      renderTeamSetupPrompt(omitted),
    );
    assert.equal(
      renderArchitectureSpecSkillTemplate(disabled),
      renderArchitectureSpecSkillTemplate(omitted),
    );
    assert.equal(
      renderVolatilityAuditSkillTemplate(disabled),
      renderVolatilityAuditSkillTemplate(omitted),
    );
    assert.equal(
      renderCodeReviewSkillTemplate(disabled),
      renderCodeReviewSkillTemplate(omitted),
    );
    assert.equal(
      renderTeamSetupSkillTemplate({ includeMethodology: true, manifest: disabled }),
      renderTeamSetupSkillTemplate({ includeMethodology: true, manifest: omitted }),
    );
  });

  it("emits a crisp sanitized 1-line pointer <= 1800 chars when glossary is enabled and never inlines file contents", () => {
    const repo = makeTempDir("enabled-pointer-");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "glossary-enabled" }),
      "utf8",
    );

    const { manifest, detected } = buildDefaultTeamManifest(repo);
    manifest.architecture = {
      ...structuredClone(getArchitecturePreset("idesign").profile),
      glossary: {
        enabled: true,
        path: "docs/GLOSSARY.md",
        maxBytes: 4096,
      },
    };
    manifest.process = structuredClone(
      getProcessPreset("idesign-project-design").profile,
    );

    // Put a canary term inside docs/GLOSSARY.md to confirm contents are NEVER inlined
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "docs", "GLOSSARY.md"),
      "# Glossary\nCANARY_SECRET_GLOSSARY_BODY_TOKEN\n",
      "utf8",
    );

    const profileBlock = renderMethodologyRulesSection(manifest);
    assert.ok(
      profileBlock.length <= 1800,
      `Expected profile block <= 1800 chars, got ${profileBlock.length}`,
    );
    assert.match(
      profileBlock,
      /- \*\*Domain Glossary:\*\* `docs\/GLOSSARY\.md` \(read on-demand in `design`\/review; keep <= 4096 B\)/,
    );
    assert.equal(profileBlock.includes("CANARY_SECRET_GLOSSARY_BODY_TOKEN"), false);

    const sharedRules = renderSharedTeamRules(manifest);
    assert.match(sharedRules, /- \*\*Domain Glossary:\*\* `docs\/GLOSSARY\.md`/);
    assert.equal(sharedRules.includes("CANARY_SECRET_GLOSSARY_BODY_TOKEN"), false);

    // Conditional prompt & skill directives appear when enabled
    const archPrompt = renderArchitectPrompt(manifest);
    const revPrompt = renderCodeReviewerPrompt(manifest, detected);
    const setupPrompt = renderTeamSetupPrompt(manifest);
    const archSpecSkill = renderArchitectureSpecSkillTemplate(manifest);
    const volAuditSkill = renderVolatilityAuditSkillTemplate(manifest);
    const codeReviewSkill = renderCodeReviewSkillTemplate(manifest);
    const setupSkill = renderTeamSetupSkillTemplate({
      includeMethodology: true,
      manifest,
    });

    assert.match(archPrompt, /Domain Glossary \(`docs\/GLOSSARY\.md`\)/);
    assert.match(revPrompt, /Domain Glossary Check \(`docs\/GLOSSARY\.md`\)/);
    assert.match(setupPrompt, /Optional Domain Glossary \(`docs\/GLOSSARY\.md`\)/);
    assert.match(archSpecSkill, /Domain Glossary \(`docs\/GLOSSARY\.md`\)/);
    assert.match(volAuditSkill, /`docs\/GLOSSARY\.md`/);
    assert.match(volAuditSkill, /Inline Glossary Upkeep/);
    assert.match(codeReviewSkill, /Domain Glossary Parity \(`docs\/GLOSSARY\.md`\)/);
    assert.match(setupSkill, /Optional Domain Glossary \(`docs\/GLOSSARY\.md`\)/);

    // Sanitize malicious markdown/HTML tokens in glossary path
    const unsafeManifest = structuredClone(manifest);
    unsafeManifest.architecture!.glossary = {
      enabled: true,
      path: "docs/GLOSS`ARY\n<!--boom--><script>.md",
      maxBytes: 2048,
    };
    const sanitizedBlock = renderMethodologyRulesSection(unsafeManifest);
    assert.ok(sanitizedBlock.length <= 1800);
    assert.equal(sanitizedBlock.includes("<!--"), false);
    assert.equal(sanitizedBlock.includes("<script>"), false);
    assert.match(
      sanitizedBlock,
      /`docs\/GLOSS'ARY &lt;!--boom--&gt;&lt;script>\.md`/,
    );
  });

  it("renders a crisp < 1.5 KB starter glossary template", () => {
    const repo = makeTempDir("template-");
    const { manifest } = buildDefaultTeamManifest(repo);
    manifest.project.title = "Acme Studio";

    const starter = renderGlossaryTemplate(manifest);
    const bytes = Buffer.byteLength(starter, "utf8");
    assert.ok(bytes < 600, `Expected crisp < 600 B starter, got ${bytes} B`);
    assert.ok(bytes < 1536);
    assert.match(starter, /# Domain Glossary — Acme Studio/);
    assert.match(starter, /Keep <= 4 KB \(4096 B\)/);
    assert.match(starter, /## Domain Terms/);
    assert.match(starter, /## Services & Components/);
    assert.match(starter, /## Deprecated \/ Forbidden Aliases/);
  });

  it("inspects glossary status safely (disabled, missing, ok, oversized, traversal & symlink rejection)", () => {
    const repo = makeTempDir("inspect-");
    const outside = makeTempDir("outside-");
    fs.writeFileSync(path.join(outside, "secret.md"), "# Secret", "utf8");

    // Disabled ignores even an existing file
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "docs", "GLOSSARY.md"), "x".repeat(5000), "utf8");
    const disabledStatus = inspectGlossaryStatus(repo, { enabled: false });
    assert.equal(disabledStatus.status, "disabled");
    assert.equal(disabledStatus.enabled, false);
    assert.equal(disabledStatus.exists, false);
    assert.equal(disabledStatus.bytes, 0);
    assert.deepEqual(disabledStatus.warnings, []);

    // Oversized (> 4096 B)
    const oversized = inspectGlossaryStatus(repo, {
      enabled: true,
      path: "docs/GLOSSARY.md",
      maxBytes: 4096,
    });
    assert.equal(oversized.status, "oversized");
    assert.equal(oversized.exists, true);
    assert.equal(oversized.bytes, 5000);
    assert.equal(oversized.maxBytes, 4096);
    assert.equal(oversized.warnings.length, 1);
    assert.match(oversized.warnings[0]!, /exceeding maxBytes \(4096 B\)/);

    // Ok (<= 4096 B)
    fs.writeFileSync(path.join(repo, "docs", "GLOSSARY.md"), "# Glossary\n", "utf8");
    const okStatus = inspectGlossaryStatus(repo, {
      enabled: true,
      path: "docs/GLOSSARY.md",
      maxBytes: 4096,
    });
    assert.equal(okStatus.status, "ok");
    assert.equal(okStatus.exists, true);
    assert.equal(okStatus.bytes, Buffer.byteLength("# Glossary\n", "utf8"));
    assert.deepEqual(okStatus.warnings, []);

    // Missing
    const missingStatus = inspectGlossaryStatus(repo, {
      enabled: true,
      path: "docs/MISSING_GLOSSARY.md",
      maxBytes: 4096,
    });
    assert.equal(missingStatus.status, "missing");
    assert.equal(missingStatus.exists, false);
    assert.equal(missingStatus.bytes, 0);
    assert.equal(missingStatus.warnings.length, 1);

    // Path traversal / absolute / backslash rejection
    for (const badPath of ["../outside/secret.md", "/etc/passwd", "docs\\GLOSSARY.md", "docs/bad\0.md"]) {
      assert.throws(
        () => inspectGlossaryStatus(repo, { enabled: true, path: badPath }),
        /Unsafe glossary path|Path traversal/i,
      );
    }

    // Symlink escape rejection (when OS permits symlinks)
    const symlinkTarget = path.join(repo, "docs", "ESCAPE_GLOSSARY.md");
    try {
      fs.symlinkSync(path.join(outside, "secret.md"), symlinkTarget);
      assert.throws(
        () =>
          inspectGlossaryStatus(repo, {
            enabled: true,
            path: "docs/ESCAPE_GLOSSARY.md",
          }),
        /Symlink escape blocked/i,
      );
    } catch (err) {
      // Windows without Developer Mode may disallow symlink creation (EPERM)
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== "EPERM") {
        throw err;
      }
    }
  });

  it("scaffolds glossary safely with created / skipped_exists / overwritten and path-traversal guards", () => {
    const repo = makeTempDir("scaffold-");
    const outside = makeTempDir("scaffold-outside-");
    const { manifest } = buildDefaultTeamManifest(repo);
    manifest.architecture = {
      ...structuredClone(getArchitecturePreset("idesign").profile),
      glossary: {
        enabled: true,
        path: "docs/GLOSSARY.md",
        maxBytes: 4096,
      },
    };

    const first = scaffoldGlossaryIfMissing(repo, manifest);
    assert.equal(first.status, "created");
    assert.equal(first.path, "docs/GLOSSARY.md");
    assert.ok(first.bytes > 0 && first.bytes < 600);

    // Preserve existing file when force is omitted
    const absGlossary = path.join(repo, "docs", "GLOSSARY.md");
    fs.writeFileSync(absGlossary, "# Custom Glossary\nKeep me.\n", "utf8");
    const skipped = scaffoldGlossaryIfMissing(repo, manifest);
    assert.equal(skipped.status, "skipped_exists");
    assert.equal(fs.readFileSync(absGlossary, "utf8"), "# Custom Glossary\nKeep me.\n");

    // Overwrite when force: true
    const overwritten = scaffoldGlossaryIfMissing(repo, manifest, { force: true });
    assert.equal(overwritten.status, "overwritten");
    assert.match(fs.readFileSync(absGlossary, "utf8"), /# Domain Glossary/);

    // Traversal rejection
    assert.throws(
      () => scaffoldGlossaryIfMissing(repo, manifest, { path: "../escape.md" }),
      /Unsafe glossary path|Path traversal/i,
    );

    // Symlink target overwrite rejection (when OS permits symlinks)
    fs.writeFileSync(path.join(outside, "target.md"), "outside", "utf8");
    const symPath = path.join(repo, "docs", "SYM_GLOSSARY.md");
    try {
      fs.symlinkSync(path.join(outside, "target.md"), symPath);
      assert.throws(
        () =>
          scaffoldGlossaryIfMissing(repo, manifest, {
            path: "docs/SYM_GLOSSARY.md",
            force: true,
          }),
        /Symlink|symlinked/i,
      );
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== "EPERM") {
        throw err;
      }
    }
  });
});
