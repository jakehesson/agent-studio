import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { initBoardFile, registerProject } from "../../src/board/index.js";
import { createStudioServer } from "../../src/server/http-server.js";
import {
  assertContainedRegularEntry,
  createMockupStub,
  discoverMockups,
  hydrateMockup,
  isEnoent,
  isProtectedWorkspaceRoot,
  MockupStubError,
  resolveMockupAsset,
  scanMockupEntries,
  scanRenderAssetStats,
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

function parseSseMockupFrames(buffer: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const rawBlock of buffer.split(/\r?\n\r?\n/)) {
    const lines = rawBlock.split(/\r?\n/);
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    if (eventName === "mockup" && dataLines.length > 0) {
      try {
        events.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
      } catch {
        // ignore partial frame
      }
    }
  }
  return events;
}

describe("BUG-65: Mockup discovery optimization, caching & auto-reload SSE fixes", () => {
  it("6. scanMockupEntries skips root walk when explicit mockupsDirs exist and discoverMockups pre-filters before hydrating", async () => {
    const tmp = await makeTempDir("as-bug65-scan-");
    const origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmp, "studio-home");
    try {
      const alphaDir = path.join(tmp, "alpha");
      const betaDir = path.join(tmp, "beta");
      await initBoardFile(path.join(alphaDir, "pipeline", "board.json"), {
        projectId: "alpha",
        suites: { smoke: ["CP0"] },
      });
      await initBoardFile(path.join(betaDir, "pipeline", "board.json"), {
        projectId: "beta",
        suites: { smoke: ["CP0"] },
      });
      await fs.mkdir(path.join(alphaDir, ".agent-team"), { recursive: true });
      await fs.writeFile(
        path.join(alphaDir, ".agent-team", "team.yaml"),
        makeValidTeamYaml("alpha", "docs/mockups"),
        "utf8",
      );
      await fs.mkdir(path.join(alphaDir, "docs", "mockups", "alpha-one"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(alphaDir, "docs", "mockups", "alpha-one", "mockup.html"),
        "<!doctype html><html><body>Alpha 1</body></html>",
        "utf8",
      );
      await fs.writeFile(
        path.join(alphaDir, "docs", "mockups", "alpha-one", "FEEDBACK.md"),
        "# Note\nGreat layout\n",
        "utf8",
      );
      // Stray mockup outside docs/mockups must be skipped when docs/mockups exists
      await fs.writeFile(
        path.join(alphaDir, "mockup-stray.html"),
        "<!doctype html><html><body>Stray</body></html>",
        "utf8",
      );

      // Beta has no team.yaml -> falls back to scanning project root
      await fs.mkdir(path.join(betaDir, "docs", "mockups", "beta-one"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(betaDir, "docs", "mockups", "beta-one", "mockup.html"),
        "<!doctype html><html><body>Beta 1</body></html>",
        "utf8",
      );

      registerProject({ id: "alpha", title: "Alpha", root: alphaDir });
      registerProject({ id: "beta", title: "Beta", root: betaDir });

      const scanned = await scanMockupEntries();
      assert.equal(
        scanned.some((e) => e.slug === "alpha-one"),
        true,
      );
      assert.equal(
        scanned.some((e) => e.rel_path === "mockup-stray.html"),
        false,
        "Expected proj.root walk to be skipped when explicit mockupsDirs exist",
      );
      assert.equal(
        scanned.some((e) => e.slug === "beta-one"),
        true,
        "Expected fallback root walk when no explicit mockupsDirs exist",
      );

      const disc = await discoverMockups({
        project: "alpha",
        selectedId: "alpha-one",
      });
      assert.equal(disc.mockups.length, 1);
      assert.equal(disc.mockups[0]!.slug, "alpha-one");
      assert.equal(disc.mockups[0]!.feedback, undefined);
      assert.equal(disc.mockups[0]!.chat_messages, undefined);
      assert.equal(disc.selected?.slug, "alpha-one");
      assert.match(disc.selected?.feedback ?? "", /Great layout/);
      assert.deepEqual(
        disc.projects.map((p) => ({ id: p.id, count: p.count })),
        [
          { id: "alpha", count: 1 },
          { id: "beta", count: 1 },
        ],
      );
    } finally {
      if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = origHome;
    }
  });

  it("7. scanRenderAssetStats & hydrateMockup track nested assets up to depth 2 while skipping hidden, SKIP_DIRS & symlinks", async () => {
    const tmp = await makeTempDir("as-bug65-assets-");
    const mockDir = path.join(tmp, "docs", "mockups", "nested");
    await fs.mkdir(path.join(mockDir, "assets", "css", "too-deep"), {
      recursive: true,
    });
    await fs.mkdir(path.join(mockDir, ".hidden"), { recursive: true });
    await fs.mkdir(path.join(mockDir, "node_modules", "pkg"), {
      recursive: true,
    });

    const htmlPath = path.join(mockDir, "mockup.html");
    const depth1Css = path.join(mockDir, "assets", "style.css");
    const depth2Css = path.join(mockDir, "assets", "css", "theme.css");
    const depth3Css = path.join(
      mockDir,
      "assets",
      "css",
      "too-deep",
      "ignored.css",
    );
    const hiddenCss = path.join(mockDir, ".hidden", "secret.css");
    const nmCss = path.join(mockDir, "node_modules", "pkg", "mod.css");

    await fs.writeFile(htmlPath, "<!doctype html><html><body>Hi</body></html>", "utf8");
    await fs.writeFile(depth1Css, "body { color: #111; }\n", "utf8");
    await fs.writeFile(depth2Css, "body { color: #222; }\n", "utf8");
    await fs.writeFile(depth3Css, "body { color: #333; }\n", "utf8");
    await fs.writeFile(hiddenCss, "body { color: #444; }\n", "utf8");
    await fs.writeFile(nmCss, "body { color: #555; }\n", "utf8");

    const baseTime = new Date(Date.now() - 60_000);
    await fs.utimes(htmlPath, baseTime, baseTime);
    await fs.utimes(depth1Css, baseTime, baseTime);
    await fs.utimes(depth2Css, baseTime, baseTime);

    const futureTooDeep = new Date(Date.now() + 30_000);
    await fs.utimes(depth3Css, futureTooDeep, futureTooDeep);
    await fs.utimes(hiddenCss, futureTooDeep, futureTooDeep);
    await fs.utimes(nmCss, futureTooDeep, futureTooDeep);

    // Symlinked .css asset inside mockDir/assets must be ignored (even with newer mtime)
    const outsideCssDir = await makeTempDir("as-bug65-sym-css-");
    const outsideCss = path.join(outsideCssDir, "external.css");
    await fs.writeFile(outsideCss, "body { color: #f00; }\n", "utf8");
    await fs.utimes(outsideCss, futureTooDeep, futureTooDeep);
    await tryCreateSymlink(
      outsideCss,
      path.join(mockDir, "assets", "symlinked.css"),
      "file",
    );

    const baseStats = await scanRenderAssetStats(mockDir, baseTime.getTime(), 10, 2);
    assert.ok(baseStats.assetMtimeMs <= baseTime.getTime() + 1000);

    const futureDepth2 = new Date(Date.now() + 10_000);
    await fs.utimes(depth2Css, futureDepth2, futureDepth2);

    const hydrated = await hydrateMockup({
      id: "proj/nested/mockup.html",
      slug: "nested",
      project: "proj",
      project_name: "Proj",
      rel_path: "nested/mockup.html",
      file_path: htmlPath,
      abs_dir: mockDir,
      is_stub: false,
    });
    assert.ok(hydrated);
    assert.ok(Math.abs(hydrated.mtime * 1000 - futureDepth2.getTime()) < 2000);
  });

  it("8. HTTP cache-miss fallback finds brand-new mockups immediately across /api/mockups, /api/mockups/chat & /api/mockup-p/*", async () => {
    const tmp = await makeTempDir("as-bug65-http-cache-");
    const origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmp, "studio-home");
    const wsDir = path.join(tmp, "ws-cache");
    const mockOneDir = path.join(wsDir, "docs", "mockups", "screen-one");
    await fs.mkdir(path.join(wsDir, ".agent-team"), { recursive: true });
    await fs.mkdir(path.join(mockOneDir, "assets"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agent-team", "team.yaml"),
      makeValidTeamYaml("ws-cache", "docs/mockups"),
      "utf8",
    );
    await fs.writeFile(
      path.join(mockOneDir, "mockup.html"),
      "<!doctype html><html><body>Screen 1</body></html>",
      "utf8",
    );
    await fs.writeFile(
      path.join(mockOneDir, "assets", "style.css"),
      "body { margin: 0; }\n",
      "utf8",
    );
    await initBoardFile(path.join(wsDir, "pipeline", "board.json"), {
      projectId: "ws-cache",
      suites: { smoke: ["CP0"] },
    });
    registerProject({ id: "ws-cache", title: "WS Cache", root: wsDir });

    const srv = createStudioServer({
      brainDir: path.join(tmp, "brain"),
      claudeDir: path.join(tmp, "claude"),
      vscodeDir: path.join(tmp, "vscode"),
      webDir: path.join(tmp, "web"),
      extraWorkspaces: [wsDir],
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: path.join(tmp, "rt"),
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };

    try {
      // Warm scan cache
      const warmRes = (await (
        await fetch(`${base}/api/mockups?workspace=${encodeURIComponent(wsDir)}`, {
          headers: authHeaders,
        })
      ).json()) as { mockups: Array<{ id: string; slug: string; url: string }> };
      assert.equal(warmRes.mockups.length, 1);
      const firstMock = warmRes.mockups[0]!;

      // Nested asset served cleanly via /api/mockup-p/*
      const nestedAssetRes = await fetch(`${base}${firstMock.url}/assets/style.css`);
      assert.equal(nestedAssetRes.status, 200);
      assert.equal(nestedAssetRes.headers.get("access-control-allow-origin"), "*");

      // Write brand-new mockup on disk while cache is still warm (<2.5s)
      const mockTwoDir = path.join(wsDir, "docs", "mockups", "screen-two");
      await fs.mkdir(mockTwoDir, { recursive: true });
      await fs.writeFile(
        path.join(mockTwoDir, "mockup.html"),
        "<!doctype html><html><body>Screen 2</body></html>",
        "utf8",
      );

      // Selected lookup on /api/mockups?id=screen-two must cache-miss fallback and find it
      const twoListRes = (await (
        await fetch(
          `${base}/api/mockups?workspace=${encodeURIComponent(wsDir)}&id=screen-two`,
          { headers: authHeaders },
        )
      ).json()) as {
        mockups: Array<{ id: string; slug: string; url: string }>;
        selected: { slug: string; url: string } | null;
      };
      assert.equal(twoListRes.selected?.slug, "screen-two");
      const twoCapUrl = twoListRes.selected!.url;

      // /api/mockups/chat, /api/mockup?id=..., and /api/mockup-p/* must all resolve screen-two
      const chatRes = await fetch(
        `${base}/api/mockups/chat?id=screen-two&workspace=${encodeURIComponent(wsDir)}`,
        { headers: authHeaders },
      );
      assert.equal(chatRes.status, 200);

      const legacyRes = await fetch(
        `${base}/api/mockup?id=${encodeURIComponent(twoListRes.mockups.find((m) => m.slug === "screen-two")!.id)}`,
        { headers: authHeaders },
      );
      assert.equal(legacyRes.status, 200);

      const previewRes = await fetch(`${base}${twoCapUrl}`);
      assert.equal(previewRes.status, 200);
      assert.match(await previewRes.text(), /Screen 2/);
    } finally {
      await srv.close();
      if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = origHome;
    }
  });

  it("9. SSE delivers mockup_update for mismatched worktree projectId, unregistered client.workspace & nested assets/style.css", async () => {
    const tmp = await makeTempDir("as-bug65-sse-");
    const origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmp, "studio-home");

    // 9a. Registered worktree with mismatched projectId vs team.yaml project.id
    const wtDir = path.join(tmp, "wt-repo");
    await fs.mkdir(path.join(wtDir, ".agent-team"), { recursive: true });
    await fs.mkdir(path.join(wtDir, "docs", "mockups", "wt-screen"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(wtDir, ".agent-team", "team.yaml"),
      makeValidTeamYaml("agent-studio", "docs/mockups"),
      "utf8",
    );
    await fs.writeFile(
      path.join(wtDir, "docs", "mockups", "wt-screen", "mockup.html"),
      "<!doctype html><html><body>WT Initial</body></html>",
      "utf8",
    );
    await initBoardFile(path.join(wtDir, "pipeline", "board.json"), {
      projectId: "agent-studio-wt-1",
      suites: { smoke: ["CP0"] },
    });
    registerProject({
      id: "agent-studio-wt-1",
      title: "Agent Studio WT",
      root: wtDir,
    });

    // 9b. Unregistered workspace NOT in projects.json and NOT in extraWorkspaces
    const unregDir = path.join(tmp, "unregistered-ws");
    await fs.mkdir(path.join(unregDir, ".agent-team"), { recursive: true });
    await fs.mkdir(
      path.join(unregDir, "docs", "mockups", "nested-demo", "assets"),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(unregDir, ".agent-team", "team.yaml"),
      makeValidTeamYaml("unreg-proj", "docs/mockups"),
      "utf8",
    );
    await fs.writeFile(
      path.join(unregDir, "docs", "mockups", "nested-demo", "mockup.html"),
      "<!doctype html><html><body>Nested Demo</body></html>",
      "utf8",
    );
    const nestedCssPath = path.join(
      unregDir,
      "docs",
      "mockups",
      "nested-demo",
      "assets",
      "style.css",
    );
    await fs.writeFile(nestedCssPath, "body { color: #111; }\n", "utf8");

    const srv = createStudioServer({
      brainDir: path.join(tmp, "brain"),
      claudeDir: path.join(tmp, "claude"),
      vscodeDir: path.join(tmp, "vscode"),
      webDir: path.join(tmp, "web"),
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: path.join(tmp, "rt"),
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };

    const acWt = new AbortController();
    const acUnreg = new AbortController();
    let wtBuf = "";
    let unregBuf = "";

    const pump = async (
      stream: ReadableStream<Uint8Array> | null,
      append: (s: string) => void,
    ): Promise<void> => {
      if (!stream) return;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          append(dec.decode(value, { stream: true }));
        }
      } catch {
        // aborted on cleanup
      }
    };

    const waitFor = async (
      pred: () => boolean,
      label: string,
      timeoutMs = 5000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      const wtResp = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(wtDir)}&project=agent-studio`,
        { headers: authHeaders, signal: acWt.signal },
      );
      const unregResp = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(unregDir)}`,
        { headers: authHeaders, signal: acUnreg.signal },
      );
      assert.equal(wtResp.status, 200);
      assert.equal(unregResp.status, 200);

      const wtPump = pump(wtResp.body, (c) => {
        wtBuf += c;
      });
      const unregPump = pump(unregResp.body, (c) => {
        unregBuf += c;
      });

      await waitFor(
        () => wtBuf.includes("event: state") && unregBuf.includes("event: state"),
        "initial SSE state frames",
      );
      assert.ok((srv.getActiveMockupWatcherCount?.() ?? 0) > 0);

      // Modify worktree HTML -> workspace-scoped SSE client receives update despite mismatched projectId
      const wtHtmlPath = path.join(wtDir, "docs", "mockups", "wt-screen", "mockup.html");
      const futureWt = new Date(Date.now() + 2000);
      await fs.writeFile(
        wtHtmlPath,
        "<!doctype html><html><body>WT Updated</body></html>",
        "utf8",
      );
      await fs.utimes(wtHtmlPath, futureWt, futureWt);

      await waitFor(
        () =>
          parseSseMockupFrames(wtBuf).some(
            (e) =>
              e.slug === "wt-screen" &&
              Array.isArray(e.reasons) &&
              (e.reasons as string[]).includes("asset"),
          ),
        "worktree mockup_update despite projectId mismatch",
      );

      // Modify nested assets/style.css in unregistered workspace -> emits asset reason
      const futureCss = new Date(Date.now() + 3000);
      await fs.writeFile(nestedCssPath, "body { color: #09f; font-size: 16px; }\n", "utf8");
      await fs.utimes(nestedCssPath, futureCss, futureCss);

      await waitFor(
        () =>
          parseSseMockupFrames(unregBuf).some(
            (e) =>
              e.slug === "nested-demo" &&
              Array.isArray(e.reasons) &&
              (e.reasons as string[]).includes("asset"),
          ),
        "unregistered workspace nested assets/style.css asset update",
      );

      // Creating a brand-new mockup inside unregistered workspace emits list + asset
      const createdLiveDir = path.join(
        unregDir,
        "docs",
        "mockups",
        "created-live",
      );
      await fs.mkdir(createdLiveDir, { recursive: true });
      await fs.writeFile(
        path.join(createdLiveDir, "mockup.html"),
        "<!doctype html><html><body>Created Live</body></html>",
        "utf8",
      );

      await waitFor(
        () =>
          parseSseMockupFrames(unregBuf).some(
            (e) =>
              e.slug === "created-live" &&
              Array.isArray(e.reasons) &&
              (e.reasons as string[]).includes("list") &&
              (e.reasons as string[]).includes("asset"),
          ),
        "unregistered workspace newly created mockup SSE event",
      );

      // Negative scoping assertions: wtDir must NOT receive unregDir events and vice versa
      const wtEvents = parseSseMockupFrames(wtBuf);
      assert.equal(
        wtEvents.some((e) => e.slug === "nested-demo" || e.slug === "created-live"),
        false,
        "Expected wtDir SSE stream not to receive unregDir events",
      );
      const unregEvents = parseSseMockupFrames(unregBuf);
      assert.equal(
        unregEvents.some((e) => e.slug === "wt-screen"),
        false,
        "Expected unregDir SSE stream not to receive wtDir events",
      );

      acWt.abort();
      acUnreg.abort();
      await Promise.allSettled([wtPump, unregPump]);
    } finally {
      acWt.abort();
      acUnreg.abort();
      await srv.close();
      if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = origHome;
    }
  });

  it("10. Trailing debounce & mockupPollPending deliver consecutive rapid asset edits without dropping updates", async () => {
    const tmp = await makeTempDir("as-bug65-pending-");
    const origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmp, "studio-home");
    const wsDir = path.join(tmp, "ws-rapid");
    await fs.mkdir(path.join(wsDir, ".agent-team"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agent-team", "team.yaml"),
      makeValidTeamYaml("ws-rapid", "docs/mockups"),
      "utf8",
    );
    // Create 20 mockups so pollMockupChanges takes non-trivial async I/O time
    for (let i = 0; i < 20; i++) {
      const mDir = path.join(wsDir, "docs", "mockups", `rapid-${i}`);
      await fs.mkdir(mDir, { recursive: true });
      await fs.writeFile(
        path.join(mDir, "mockup.html"),
        `<!doctype html><html><body>Rapid ${i}</body></html>`,
        "utf8",
      );
    }
    const targetCss = path.join(
      wsDir,
      "docs",
      "mockups",
      "rapid-0",
      "style.css",
    );
    await fs.writeFile(targetCss, "body { color: #000; }\n", "utf8");

    const srv = createStudioServer({
      brainDir: path.join(tmp, "brain"),
      claudeDir: path.join(tmp, "claude"),
      vscodeDir: path.join(tmp, "vscode"),
      webDir: path.join(tmp, "web"),
      includeGlobalTelemetryFile: false,
      runtimeTokenHomeDir: path.join(tmp, "rt"),
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };

    const ac = new AbortController();
    let sseBuf = "";
    const pump = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
      if (!stream) return;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += dec.decode(value, { stream: true });
        }
      } catch {
        // aborted on close
      }
    };

    try {
      const resp = await fetch(
        `${base}/api/stream?workspace=${encodeURIComponent(wsDir)}`,
        { headers: authHeaders, signal: ac.signal },
      );
      assert.equal(resp.status, 200);
      const readerTask = pump(resp.body);

      const waitFor = async (
        pred: () => boolean,
        label: string,
        timeoutMs = 5000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      await waitFor(() => sseBuf.includes("event: state"), "initial SSE state");

      if (process.platform === "win32" || process.platform === "darwin") {
        assert.ok(
          (srv.getActiveMockupWatcherCount?.() ?? 0) <= 6,
          "Expected recursive watcher coalescing to keep watcher count low across 20 mockups",
        );
      }

      // Edit 1 triggers fs.watch + 150ms debounce; Edit 2 fires right as debounce/poll runs
      const t1 = new Date(Date.now() + 2000);
      await fs.writeFile(targetCss, "body { color: #111; }\n", "utf8");
      await fs.utimes(targetCss, t1, t1);

      await new Promise((r) => setTimeout(r, 155));

      const t2 = new Date(Date.now() + 8000);
      await fs.writeFile(
        targetCss,
        "body { color: #222; background: #fff; }\n",
        "utf8",
      );
      await fs.utimes(targetCss, t2, t2);

      const expectedMs = Math.round(t2.getTime());
      await waitFor(
        () =>
          parseSseMockupFrames(sseBuf).some(
            (e) =>
              e.slug === "rapid-0" &&
              Array.isArray(e.reasons) &&
              (e.reasons as string[]).includes("asset") &&
              typeof e.assetMtimeMs === "number" &&
              Math.abs(e.assetMtimeMs - expectedMs) < 1500,
          ),
        "second rapid edit assetMtimeMs via trailing debounce / mockupPollPending",
      );

      ac.abort();
      await Promise.allSettled([readerTask]);
    } finally {
      ac.abort();
      await srv.close();
      if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = origHome;
    }
  });
});
