import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  assertContainedRegularEntry,
  createMockupStub,
  isEnoent,
  isProtectedWorkspaceRoot,
  MockupStubError,
  resolveMockupAsset,
  scanMockupEntries,
} from "../../src/server/mockups.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function tryCreateSymlink(
  target: string,
  linkPath: string,
  type: "file" | "dir",
): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

function makeValidTeamYaml(id: string, mockupsDir: string): string {
  return [
    "schemaVersion: 1",
    "project:",
    `  id: ${id}`,
    `  title: ${id}`,
    `  description: ${id} project`,
    "  mockupsDirs:",
    `    - ${mockupsDir}`,
    "targets: [antigravity]",
    "workflow:",
    "  boardPath: pipeline/board.json",
    "  stages: [ready, design, dev, test, done]",
    "roster:",
    "  - id: ux-designer",
    "    name: UX Designer",
    "    roleType: specialist",
    "    boardRole: ux",
    "    description: Designs mockups",
    "    promptFile: agents/ux-designer.md",
    "    capabilities: [read, edit]",
  ].join("\n");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("S1-179: mockups.ts containment, guarded team.yaml, and slug parity", () => {
  it("1. isEnoent detects ENOENT errors safely across inputs", () => {
    const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
    const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
    assert.equal(isEnoent(enoent), true);
    assert.equal(isEnoent(eacces), false);
    assert.equal(isEnoent(new Error("plain")), false);
    assert.equal(isEnoent(null), false);
    assert.equal(isEnoent(undefined), false);
    assert.equal(isEnoent("ENOENT"), false);
  });

  it("2. assertContainedRegularEntry enforces kind, size, missing, escape, and symlink refusal", async () => {
    const root = await makeTempDir("as-mockups-contain-");
    const outside = await makeTempDir("as-mockups-outside-");
    const realRoot = await fs.realpath(root);

    const subDir = path.join(root, "sub");
    await fs.mkdir(subDir, { recursive: true });
    const regularFile = path.join(subDir, "style.css");
    await fs.writeFile(regularFile, "body { color: red; }\n", "utf8");
    const outsideFile = path.join(outside, "secret.txt");
    await fs.writeFile(outsideFile, "secret", "utf8");

    const okDir = await assertContainedRegularEntry(realRoot, subDir, "dir");
    assert.equal(okDir.status, "ok");

    const okFile = await assertContainedRegularEntry(realRoot, regularFile, "file", {
      maxBytes: 1024,
    });
    assert.equal(okFile.status, "ok");

    const missing = await assertContainedRegularEntry(
      realRoot,
      path.join(subDir, "nope.css"),
      "file",
    );
    assert.equal(missing.status, "missing");

    const wrongKindDir = await assertContainedRegularEntry(realRoot, regularFile, "dir");
    assert.equal(wrongKindDir.status, "wrong_kind");

    const wrongKindFile = await assertContainedRegularEntry(realRoot, subDir, "file");
    assert.equal(wrongKindFile.status, "wrong_kind");

    const tooLarge = await assertContainedRegularEntry(realRoot, regularFile, "file", {
      maxBytes: 4,
    });
    assert.equal(tooLarge.status, "too_large");

    const escaped = await assertContainedRegularEntry(realRoot, outsideFile, "file");
    assert.equal(escaped.status, "escape");

    const symFile = path.join(subDir, "link.css");
    if (await tryCreateSymlink(outsideFile, symFile, "file")) {
      const symRes = await assertContainedRegularEntry(realRoot, symFile, "file");
      assert.equal(symRes.status, "symlink");
    }

    const symDir = path.join(root, "linked-dir");
    if (await tryCreateSymlink(outside, symDir, "dir")) {
      const symDirRes = await assertContainedRegularEntry(realRoot, symDir, "dir");
      assert.equal(symDirRes.status, "symlink");

      const throughSym = await assertContainedRegularEntry(
        realRoot,
        path.join(symDir, "secret.txt"),
        "file",
      );
      assert.equal(throughSym.status, "escape");
    }
  });

  it("3. resolveMockupAsset preserves 200/403/404 status mapping across edge cases", async () => {
    const dir = await makeTempDir("as-mockups-asset-");
    const outside = await makeTempDir("as-mockups-asset-out-");
    await fs.mkdir(path.join(dir, "assets"), { recursive: true });
    await fs.writeFile(path.join(dir, "assets", "app.css"), "body{}", "utf8");
    await fs.writeFile(path.join(dir, "FEEDBACK.md"), "# fb\n", "utf8");
    await fs.writeFile(path.join(dir, "CHAT.jsonl"), "{}\n", "utf8");
    await fs.writeFile(path.join(outside, "leak.css"), "body{}", "utf8");

    const ok = await resolveMockupAsset(dir, "assets/app.css");
    assert.equal(ok.status, 200);

    const dirTarget = await resolveMockupAsset(dir, "assets");
    assert.equal(dirTarget.status, 404);

    const missing = await resolveMockupAsset(dir, "assets/missing.css");
    assert.equal(missing.status, 404);

    const fb = await resolveMockupAsset(dir, "FEEDBACK.md");
    assert.equal(fb.status, 403);

    const chat = await resolveMockupAsset(dir, "CHAT.jsonl");
    assert.equal(chat.status, 403);

    const traversal = await resolveMockupAsset(dir, "../outside/leak.css");
    assert.equal(traversal.status, 403);

    const oversized = await resolveMockupAsset(dir, "assets/app.css", { maxBytes: 2 });
    assert.equal(oversized.status, 403);

    const symAsset = path.join(dir, "assets", "sym.css");
    if (await tryCreateSymlink(path.join(outside, "leak.css"), symAsset, "file")) {
      const symRes = await resolveMockupAsset(dir, "assets/sym.css");
      assert.equal(symRes.status, 403);
    }
  });

  it("4. createMockupStub enforces guarded team.yaml (valid, >1MiB cap, symlink refusal) and symlinked dir 403", async () => {
    const ws = await makeTempDir("as-mockups-stub-ws-");
    const teamDir = path.join(ws, ".agent-team");
    await fs.mkdir(teamDir, { recursive: true });
    await fs.writeFile(
      path.join(teamDir, "team.yaml"),
      makeValidTeamYaml("demo", "design/screens"),
      "utf8",
    );

    // Valid team.yaml directs stub to design/screens even before that directory exists
    const created = await createMockupStub(ws, { slug: "home-view" });
    assert.equal(created.created, true);
    assert.equal(created.relPath, "design/screens/home-view/mockup.html");

    // Second call respects atomic wx creation
    const second = await createMockupStub(ws, { slug: "home-view" });
    assert.equal(second.created, false);

    // Oversized (> 1 MiB) team.yaml must be skipped and fall back to docs/mockups
    const wsLarge = await makeTempDir("as-mockups-stub-large-");
    await fs.mkdir(path.join(wsLarge, ".agent-team"), { recursive: true });
    const hugeYaml =
      makeValidTeamYaml("large", "custom/ignored") +
      "\n# " +
      "x".repeat(1024 * 1024 + 64);
    await fs.writeFile(path.join(wsLarge, ".agent-team", "team.yaml"), hugeYaml, "utf8");
    const fallbackLarge = await createMockupStub(wsLarge, { slug: "oversized-yaml" });
    assert.equal(fallbackLarge.created, true);
    assert.equal(fallbackLarge.relPath, "docs/mockups/oversized-yaml/mockup.html");

    // Symlinked team.yaml must be refused and fall back to docs/mockups
    const wsSym = await makeTempDir("as-mockups-stub-sym-");
    const outsideYamlDir = await makeTempDir("as-mockups-stub-outyaml-");
    const extYaml = path.join(outsideYamlDir, "team.yaml");
    await fs.writeFile(extYaml, makeValidTeamYaml("ext", "sneaky/dir"), "utf8");
    await fs.mkdir(path.join(wsSym, ".agent-team"), { recursive: true });
    if (await tryCreateSymlink(extYaml, path.join(wsSym, ".agent-team", "team.yaml"), "file")) {
      const fallbackSym = await createMockupStub(wsSym, { slug: "symlink-yaml" });
      assert.equal(fallbackSym.created, true);
      assert.equal(fallbackSym.relPath, "docs/mockups/symlink-yaml/mockup.html");
    }

    // Symlinked primary mockups dir must throw MockupStubError(403)
    const wsBadDir = await makeTempDir("as-mockups-stub-baddir-");
    await fs.mkdir(path.join(wsBadDir, "docs"), { recursive: true });
    if (
      await tryCreateSymlink(
        outsideYamlDir,
        path.join(wsBadDir, "docs", "mockups"),
        "dir",
      )
    ) {
      await assert.rejects(
        () => createMockupStub(wsBadDir, { slug: "blocked" }),
        (err: unknown) => err instanceof MockupStubError && err.statusCode === 403,
      );
    }
  });

  it("5. scanMockupEntries preserves underscores via slugifyProjectId and handles dangling symlinks safely", async () => {
    const parent = await makeTempDir("as-mockups-slug-");
    const explicitDir = path.join(parent, "My_Project_2");
    await fs.mkdir(explicitDir, { recursive: true });
    await fs.writeFile(
      path.join(explicitDir, "mockup-home.html"),
      "<!doctype html><html><body>Hi</body></html>",
      "utf8",
    );

    const entries = await scanMockupEntries({ extraMockupDirs: [explicitDir] });
    const matched = entries.find((e) => e.rel_path === "mockup-home.html");
    assert.ok(matched);
    assert.equal(matched.project, "my_project_2");

    // Non-throwing dangling-symlink ancestor fallback in isProtectedWorkspaceRoot
    const danglingLink = path.join(parent, "dangling_ws");
    if (await tryCreateSymlink(path.join(parent, "nonexistent-target"), danglingLink, "dir")) {
      assert.equal(
        isProtectedWorkspaceRoot(path.join(danglingLink, "nested")),
        false,
      );
    }
  });
});
