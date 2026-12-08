import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initBoardFile, registerProject } from "../../src/board/index.js";
import { runHookEmit } from "../../src/cli/commands/hook-emit.js";
import {
  buildContextPack,
  captureFileRefs,
  evaluateEntryFreshness,
  poolGet,
  poolInvalidate,
  poolList,
  poolPack,
  poolPrune,
  poolPut,
  poolStats,
  readContextPool,
  resolveContextPoolPath,
  withContextPoolLock,
  writeContextPoolAtomic,
} from "../../src/context-pool/index.js";
import {
  createMcpSessionState,
  handleJsonRpcMessage,
} from "../../src/mcp/server.js";
import {
  CONTEXT_POOL_KIND_PRIORITY,
  ContextPoolSecretError,
  GEMINI_IMPLICIT_CACHE_MIN_TOKENS,
  assertNoSecretsInContextPoolInput,
  calculateSavedTokensPerHit,
  estimateTextTokens,
  normalizeContextPoolKey,
} from "../../src/schema/context-pool.js";
import { createStudioServer } from "../../src/server/index.js";
import { TelemetryAggregator, classifyEventWorkCategory } from "../../src/telemetry/index.js";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), "dist", "cli", "index.js");

describe("Shared Worker Context Pool & KV-Aligned Context Packs", () => {
  let tmpDir: string;
  let projDir: string;
  let outsideDir: string;
  let origHome: string | undefined;
  let origNoHttp: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-ctxpool-test-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    origNoHttp = process.env.AGENT_STUDIO_MCP_NO_HTTP;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, "studio-home");
    process.env.AGENT_STUDIO_MCP_NO_HTTP = "1";

    projDir = path.join(tmpDir, "demo-proj");
    outsideDir = path.join(tmpDir, "outside-secret");
    await fs.mkdir(path.join(projDir, "src"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await initBoardFile(path.join(projDir, "pipeline", "board.json"), {
      projectId: "demo-proj",
    });
    registerProject({
      root: projDir,
      id: "demo-proj",
      title: "Demo Proj",
      setDefault: true,
    });
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.AGENT_STUDIO_HOME;
    else process.env.AGENT_STUDIO_HOME = origHome;
    if (origNoHttp === undefined) delete process.env.AGENT_STUDIO_MCP_NO_HTTP;
    else process.env.AGENT_STUDIO_MCP_NO_HTTP = origNoHttp;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("normalizes keys and blocks traversal, control chars, drive prefixes, and symlink escapes", async () => {
    assert.equal(
      normalizeContextPoolKey("  .\\src//auth\\login flow/  "),
      "src/auth/login-flow",
    );
    assert.equal(normalizeContextPoolKey("arch:invariant-1"), "arch:invariant-1");

    assert.throws(() => normalizeContextPoolKey(""), /empty/i);
    assert.throws(() => normalizeContextPoolKey("   "), /empty/i);
    assert.throws(() => normalizeContextPoolKey("a\x00b"), /control/i);
    assert.throws(() => normalizeContextPoolKey("a/../b"), /\.\./);
    assert.throws(() => normalizeContextPoolKey("C:\\Windows\\System32"), /drive/i);
    assert.throws(() => normalizeContextPoolKey("k".repeat(181)), /180/);
    assert.throws(() => normalizeContextPoolKey("-bad-start"), /alphanumeric/i);

    const poolPath = resolveContextPoolPath(projDir);
    assert.equal(poolPath, path.join(projDir, "pipeline", "context-pool.json"));

    await assert.rejects(
      () => captureFileRefs(projDir, ["../outside-secret/leak.txt"]),
      /Path traversal blocked/,
    );
    await assert.rejects(
      () => captureFileRefs(projDir, [path.join(outsideDir, "leak.txt")]),
      /Path traversal blocked/,
    );

    const outsideFile = path.join(outsideDir, "leak.txt");
    await fs.writeFile(outsideFile, "secret outside\n", "utf8");
    const symlinkPath = path.join(projDir, "src", "escape-link.txt");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Symlink creation may require Developer Mode on Windows; skip symlink-specific assertion if EPERM.
    }
    if (symlinkCreated) {
      await assert.rejects(
        () => captureFileRefs(projDir, ["src/escape-link.txt"]),
        /Symlink escape blocked/,
      );
    }
  });

  it("rejects realistic secrets without echoing secret bytes and avoids false positives on short docs tokens", async () => {
    // Realistic secrets constructed dynamically so static scanners don't flag test fixtures.
    const ghSecret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1L2";
    const skSecret = "sk-proj-" + "XyZ1234567890abcdef12345";
    const awsSecret = "AKIA" + "IOSFODNN7EXAMPLE";
    const pemSecret = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIEowIBAAKCAQEA";
    const basicUrl = "https://user:" + "supersecretpass@example.com/api";

    for (const [field, payload] of [
      ["summary", `token=${ghSecret}`],
      ["title", `using ${skSecret}`],
      ["summary", `aws=${awsSecret}`],
      ["summary", pemSecret],
      ["summary", `endpoint ${basicUrl}`],
    ] as const) {
      let caught: unknown;
      try {
        assertNoSecretsInContextPoolInput({
          key: "sec-check",
          title: field === "title" ? payload : "Safe title",
          summary: field === "summary" ? payload : "Safe summary",
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ContextPoolSecretError);
      assert.equal(caught.field, field);
      assert.ok(!caught.message.includes(ghSecret));
      assert.ok(!caught.message.includes(skSecret));
      assert.ok(!caught.message.includes(awsSecret));
      assert.ok(!caught.message.includes("supersecretpass"));
    }

    assert.throws(
      () =>
        assertNoSecretsInContextPoolInput({
          key: "tag-check",
          title: "Safe",
          summary: "Safe",
          tags: ["ok", "npm_" + "1234567890abcdefghij1234"],
        }),
      (err) => err instanceof ContextPoolSecretError && err.ruleId === "npm_token",
    );

    // Safe documentation strings must pass cleanly
    assert.doesNotThrow(() =>
      assertNoSecretsInContextPoolInput({
        key: "docs/auth-prefixes",
        title: "API Key Prefix Reference",
        summary:
          "Gemini keys begin with AIza, OpenAI keys begin with sk-, and Authorization uses Bearer <token> at https://api.example.com.",
        tags: ["auth", "docs"],
      }),
    );

    await assert.rejects(
      () =>
        poolPut(projDir, "demo-proj", {
          key: "bad-put",
          kind: "fact",
          title: "Bad",
          summary: "Bearer " + "abcdefghijklmnop1234567890",
        }),
      (err) => err instanceof ContextPoolSecretError && err.ruleId === "bearer_token",
    );
  });

  it("evaluates mtimeMs + size + sha256 freshness, tolerates touch, and invalidates stale/expired entries on read", async () => {
    const fileRel = "src/sample.ts";
    const fileAbs = path.join(projDir, fileRel);
    await fs.writeFile(fileAbs, "export const x = 1;\n", "utf8");

    const putRes = await poolPut(projDir, "demo-proj", {
      key: "sample-digest",
      kind: "file_digest",
      title: "Sample module",
      summary: "Exports constant x = 1.",
      files: [fileRel],
    });
    assert.equal(putRes.entry.files.length, 1);

    // 1. Touch mtime without changing bytes -> still fresh (and refreshes mtimeMs)
    const futureTime = new Date(Date.now() + 5000);
    await fs.utimes(fileAbs, futureTime, futureTime);

    const hitAfterTouch = await poolGet(projDir, "demo-proj", "sample-digest");
    assert.equal(hitAfterTouch.hit, true);
    assert.equal(hitAfterTouch.status, "fresh");
    assert.equal(hitAfterTouch.entry?.hitCount, 1);

    const afterTouchPool = await readContextPool(
      resolveContextPoolPath(projDir),
      "demo-proj",
    );
    const refreshedRef = afterTouchPool.entries[0]?.files[0];
    assert.ok(refreshedRef);
    const currentStat = await fs.stat(fileAbs);
    assert.ok(Math.abs(refreshedRef.mtimeMs - currentStat.mtimeMs) < 0.001);

    // 2. Same byte length, different content -> sha256 mismatch -> stale & invalidated
    await fs.writeFile(fileAbs, "export const x = 2;\n", "utf8");
    const staleRes = await poolGet(projDir, "demo-proj", "sample-digest");
    assert.equal(staleRes.hit, false);
    assert.equal(staleRes.status, "stale");
    assert.deepEqual(staleRes.stalePaths, [fileRel]);
    assert.equal(staleRes.stats.misses, 1);
    assert.equal(staleRes.stats.staleInvalidations, 1);

    // Entry was removed from pool on read invalidation
    const listAfter = await poolList(projDir, "demo-proj", { includeStale: true });
    assert.equal(listAfter.counts.total, 0);

    // 3. TTL expiry check via evaluateEntryFreshness and poolGet
    const ttlPut = await poolPut(projDir, "demo-proj", {
      key: "ttl-entry",
      kind: "fact",
      title: "Short lived",
      summary: "Expires soon",
      ttlSeconds: 60,
    });
    const expCheck = await evaluateEntryFreshness(
      ttlPut.entry,
      projDir,
      Date.parse(ttlPut.entry.expiresAt) + 1000,
    );
    assert.equal(expCheck.status, "expired");

    // Force expiresAt in store into the past and verify poolGet invalidates it
    await withContextPoolLock(resolveContextPoolPath(projDir), "demo-proj", (pool) => {
      pool.entries[0]!.expiresAt = new Date(Date.now() - 5000).toISOString();
    });
    const expGet = await poolGet(projDir, "demo-proj", "ttl-entry");
    assert.equal(expGet.hit, false);
    assert.equal(expGet.status, "expired");
  });

  it("enforces honest token savings clamping, read-only list/stats, and expired-first + LRU eviction", async () => {
    assert.equal(
      calculateSavedTokensPerHit({ tokenEstimate: 100, sourceTokensEstimate: 40 }),
      0,
    );
    assert.equal(
      calculateSavedTokensPerHit({ tokenEstimate: 50, sourceTokensEstimate: undefined }),
      100,
    );
    assert.equal(estimateTextTokens(""), 0);

    // Read-only stats/list on non-existent pool must not create pipeline/context-pool.json
    const poolPath = resolveContextPoolPath(projDir);
    assert.equal(fsSync.existsSync(poolPath), false);
    const emptyStats = await poolStats(projDir, "demo-proj");
    assert.equal(emptyStats.counts.total, 0);
    assert.equal(fsSync.existsSync(poolPath), false);

    // Configure maxEntries = 3 to test expired-first + LRU eviction
    await poolPut(projDir, "demo-proj", {
      key: "k-expired",
      kind: "fact",
      title: "Expired",
      summary: "Old expired fact",
    });
    await poolPut(projDir, "demo-proj", {
      key: "k-lru-old",
      kind: "fact",
      title: "LRU Old",
      summary: "Oldest active fact",
    });
    await poolPut(projDir, "demo-proj", {
      key: "k-recent",
      kind: "fact",
      title: "Recent",
      summary: "Recently hit fact",
    });

    await withContextPoolLock(poolPath, "demo-proj", (pool) => {
      pool.maxEntries = 3;
      const now = Date.now();
      const exp = pool.entries.find((e) => e.key === "k-expired")!;
      exp.expiresAt = new Date(now - 10_000).toISOString();
      const old = pool.entries.find((e) => e.key === "k-lru-old")!;
      old.updatedAt = new Date(now - 60_000).toISOString();
      const rec = pool.entries.find((e) => e.key === "k-recent")!;
      rec.lastHitAt = new Date(now - 1_000).toISOString();
      rec.hitCount = 4;
    });

    // Inserting 4th key should purge k-expired first (no LRU victim needed)
    const put4 = await poolPut(projDir, "demo-proj", {
      key: "k-fourth",
      kind: "fact",
      title: "Fourth",
      summary: "New entry",
    });
    assert.deepEqual(put4.evictedKeys, ["k-expired"]);

    // Inserting 5th key (all remaining 3 fresh) should evict k-lru-old
    const put5 = await poolPut(projDir, "demo-proj", {
      key: "k-fifth",
      kind: "fact",
      title: "Fifth",
      summary: "Triggers LRU eviction",
    });
    assert.deepEqual(put5.evictedKeys, ["k-lru-old"]);

    // Read-only poolList must not increment hitCount or stats.hits
    const beforeStats = await poolStats(projDir, "demo-proj");
    await poolList(projDir, "demo-proj");
    const afterStats = await poolStats(projDir, "demo-proj");
    assert.equal(afterStats.stats.hits, beforeStats.stats.hits);
    assert.equal(afterStats.stats.estimatedTokensSaved, beforeStats.stats.estimatedTokensSaved);
  });

  it("handles concurrent withContextPoolLock writes without lost updates", async () => {
    const count = 12;
    await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        poolPut(projDir, "demo-proj", {
          key: `concurrent/entry-${String(idx).padStart(2, "0")}`,
          kind: "fact",
          title: `Concurrent ${idx}`,
          summary: `Summary payload for worker ${idx}.`,
        }),
      ),
    );

    const stats = await poolStats(projDir, "demo-proj");
    assert.equal(stats.counts.total, count);
    assert.equal(stats.stats.puts, count);
  });

  it("builds deterministic KV-aligned Context Packs byte-identical across hitCount increments", async () => {
    const targetRel = "src/pack-dep.ts";
    await fs.writeFile(path.join(projDir, targetRel), "export const ok = true;\n", "utf8");

    // Put in reverse priority order to verify deterministic kind-priority + UTF-8 key sort
    await poolPut(projDir, "demo-proj", {
      key: "checks/cp0",
      kind: "check_result",
      title: "CP0 passed",
      summary: "All checks green.",
      tags: ["zeta", "alpha"],
      sprint: "S1",
      itemId: "S1-107",
    });
    await poolPut(projDir, "demo-proj", {
      key: "arch/invariants",
      kind: "architecture_note",
      title: "Workspace Containment",
      summary: "All paths use assertContainedPath.\r\nNever escape project root.",
      files: [targetRel],
      sprint: "S1",
    });
    await poolPut(projDir, "demo-proj", {
      key: "facts/cli",
      kind: "fact",
      title: "CLI Entry",
      summary: "Use agent-studio context-pool.",
      tags: ["cli"],
    });

    // Preview pack (trackHit: false) does not increment hits
    const preview = await poolPack(projDir, "demo-proj", { trackHit: false });
    assert.deepEqual(preview.entryKeys, [
      "arch/invariants",
      "facts/cli",
      "checks/cp0",
    ]);
    assert.equal(preview.stats.hits, 0);
    assert.equal(preview.stats.packBuilds, 0);
    assert.ok(
      CONTEXT_POOL_KIND_PRIORITY.architecture_note <
        CONTEXT_POOL_KIND_PRIORITY.check_result,
    );
    // Zero timestamps / hitCounts / author IDs in rendered pack
    assert.ok(!preview.packMarkdown.includes("hitCount"));
    assert.ok(!preview.packMarkdown.includes("expiresAt"));
    assert.ok(!preview.packMarkdown.includes("mtimeMs"));

    // Worker 1 & Worker 2 call poolPack with trackHit: true -> byte-identical packMarkdown & sha256!
    const worker1 = await poolPack(projDir, "demo-proj", { trackHit: true });
    const worker2 = await poolPack(projDir, "demo-proj", { trackHit: true });
    assert.equal(worker1.packMarkdown, preview.packMarkdown);
    assert.equal(worker2.packMarkdown, worker1.packMarkdown);
    assert.equal(worker2.sha256, worker1.sha256);
    assert.equal(worker2.stats.hits, 6);
    assert.equal(worker2.stats.packBuilds, 2);

    // Budget enforcement & empty pack check
    const emptyPack = buildContextPack([], { maxTokens: 4096 });
    assert.equal(emptyPack.entryCount, 0);
    assert.equal(emptyPack.tokenEstimate, 0);
    assert.equal(
      emptyPack.sha256,
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );

    const largeEntrySummary = "A".repeat(4000);
    const largePack = buildContextPack(
      [
        {
          key: "big/one",
          kind: "fact",
          title: "Big One",
          summary: largeEntrySummary,
          tags: [],
          files: [],
          createdBy: {},
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2027-01-01T00:00:00.000Z",
          tokenEstimate: estimateTextTokens(largeEntrySummary),
          hitCount: 0,
        },
        {
          key: "big/two",
          kind: "fact",
          title: "Big Two",
          summary: largeEntrySummary,
          tags: [],
          files: [],
          createdBy: {},
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2027-01-01T00:00:00.000Z",
          tokenEstimate: estimateTextTokens(largeEntrySummary),
          hitCount: 0,
        },
      ],
      { maxTokens: 1200 },
    );
    assert.deepEqual(largePack.entryKeys, ["big/one"]);
    assert.deepEqual(largePack.omittedOverBudgetKeys, ["big/two"]);
    assert.ok(largePack.tokenEstimate <= 1200);
    assert.equal(
      largePack.meetsGeminiImplicitCacheFloor,
      largePack.tokenEstimate >= GEMINI_IMPLICIT_CACHE_MIN_TOKENS,
    );
  });

  it("exposes MCP context_pool + app_*_context_pool tools with telemetry classification", async () => {
    const aggregator = new TelemetryAggregator({
      brainDir: path.join(tmpDir, "empty-brain"),
      claudeDir: path.join(tmpDir, "empty-claude"),
      vscodeDir: path.join(tmpDir, "empty-vscode"),
      includeGlobalTelemetryFile: false,
    });

    const mcpSession = createMcpSessionState();
    const listToolsResp = await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { cwd: projDir, defaultProject: "demo-proj", aggregator, sessionState: mcpSession },
    );
    const tools = (listToolsResp?.result as { tools: Array<{ name: string; _meta?: { ui?: { visibility?: string[] } } }> }).tools;
    assert.ok(tools.some((t) => t.name === "context_pool"));
    for (const appName of [
      "app_get_context_pool",
      "app_pack_context_pool",
      "app_invalidate_context_pool",
    ]) {
      const found = tools.find((t) => t.name === appName);
      assert.ok(found, `missing ${appName}`);
      assert.deepEqual(found?._meta?.ui?.visibility, ["app"]);
    }

    // Put via MCP
    const putResp = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "context_pool",
          arguments: {
            op: "put",
            project: "demo-proj",
            key: "mcp/fact-1",
            kind: "fact",
            title: "MCP Fact",
            summary: "Stored via MCP tool.",
            tags: ["mcp"],
          },
        },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator },
    );
    assert.equal((putResp?.result as { isError?: boolean }).isError, undefined);

    // Pack via MCP returns exact packMarkdown as content[0].text
    const packResp = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "context_pool",
          arguments: { op: "pack", project: "demo-proj" },
        },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator },
    );
    const packResult = packResp?.result as {
      content: Array<{ text: string }>;
      structuredContent: { packMarkdown: string; entryCount: number };
    };
    assert.equal(
      packResult.content[0]?.text,
      packResult.structuredContent.packMarkdown,
    );
    assert.equal(packResult.structuredContent.entryCount, 1);

    // Secret rejection via MCP returns structured errorCode
    const secResp = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "context_pool",
          arguments: {
            op: "put",
            project: "demo-proj",
            key: "mcp/bad-secret",
            kind: "fact",
            title: "Bad",
            summary: "AIza" + "SyB0123456789abcdefghijklmnopQRSTUV",
          },
        },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator },
    );
    const secResult = secResp?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; errorCode: string };
    };
    assert.equal(secResult.isError, true);
    assert.equal(secResult.structuredContent.ok, false);
    assert.equal(secResult.structuredContent.errorCode, "CONTEXT_POOL_SECRET_REJECTED");

    // App bridges: app_get_context_pool, app_pack_context_pool (trackHit default false), app_invalidate_context_pool
    const appGet = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "app_get_context_pool",
          arguments: { project: "demo-proj", includeStale: true },
        },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator, sessionState: mcpSession },
    );
    const hitsBeforeAppPack = (appGet?.result as { structuredContent: { stats: { hits: number } } })
      .structuredContent.stats.hits;

    await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "app_pack_context_pool",
          arguments: { project: "demo-proj" },
        },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator, sessionState: mcpSession },
    );
    const afterAppPack = await poolStats(projDir, "demo-proj");
    assert.equal(afterAppPack.stats.hits, hitsBeforeAppPack);

    const resRead = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 60,
        method: "resources/read",
        params: { uri: "ui://agent-studio/app.html" },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator, sessionState: mcpSession },
    );
    const resHtml = ((resRead?.result as { contents?: Array<{ text?: string }> })?.contents?.[0]?.text) ?? "";
    const appTokenMatch = /<meta\s+name="as-app-token"\s+content="([^"]+)"/i.exec(resHtml);
    assert.ok(appTokenMatch?.[1], "resources/read must inject as-app-token meta tag");

    const appInv = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "app_invalidate_context_pool",
          arguments: {
            project: "demo-proj",
            mode: "key",
            key: "mcp/fact-1",
            _appToken: appTokenMatch[1],
          },
        },
      },
      { cwd: projDir, defaultProject: "demo-proj", aggregator, sessionState: mcpSession },
    );
    assert.equal(
      (appInv?.result as { structuredContent: { removedCount: number } })
        .structuredContent.removedCount,
      1,
    );

    // Telemetry classification check
    const telemetryRaw = await fs.readFile(
      path.join(projDir, ".agent-studio", "telemetry.jsonl"),
      "utf8",
    );
    const events = telemetryRaw
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.ok(events.some((e) => e.toolName === "context_pool"));
    assert.equal(
      classifyEventWorkCategory({
        kind: "tool_end",
        toolName: "context_pool",
        summary: "context_pool.pack",
      }),
      "board_mcp_workflow",
    );
  });

  it("executes CLI subcommands and blocks direct edits to pipeline/context-pool.json in PreToolUse", async () => {
    const cliEnv = {
      ...process.env,
      AGENT_STUDIO_HOME: process.env.AGENT_STUDIO_HOME,
    };

    const putOut = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "context-pool",
        "put",
        "--project",
        projDir,
        "--key",
        "cli/note",
        "--kind",
        "fact",
        "--title",
        "CLI Note",
        "--summary",
        "Stored via CLI",
        "--json",
      ],
      { env: cliEnv },
    );
    const putParsed = JSON.parse(putOut.stdout) as { entry: { key: string } };
    assert.equal(putParsed.entry.key, "cli/note");

    const packOut = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "context-pool",
        "pack",
        "--project",
        projDir,
        "--no-track-hit",
        "--json",
      ],
      { env: cliEnv },
    );
    const packParsed = JSON.parse(packOut.stdout) as {
      entryCount: number;
      stats: { hits: number };
    };
    assert.equal(packParsed.entryCount, 1);
    assert.equal(packParsed.stats.hits, 0);

    const invOut = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "context-pool",
        "invalidate",
        "cli/note",
        "--project",
        projDir,
        "--json",
      ],
      { env: cliEnv },
    );
    assert.equal(JSON.parse(invOut.stdout).removedCount, 1);

    // PreToolUse guardrail blocks direct file & shell writes to pipeline/context-pool.json
    const stdoutLines: string[] = [];
    const editDeny = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", projDir],
      {
        stdinText: JSON.stringify({
          session_id: "guard-test",
          tool_name: "edit_file",
          tool_input: { file_path: path.join(projDir, "pipeline", "context-pool.json") },
        }),
        stdout: (c) => stdoutLines.push(c),
        fetchImpl: (async () => {
          throw new Error("offline");
        }) as typeof fetch,
      },
    );
    assert.equal(editDeny.denied, true);
    assert.equal(editDeny.exitCode, 0);
    const denyJson = JSON.parse(stdoutLines.join("").trim()) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    assert.equal(denyJson.hookSpecificOutput.permissionDecision, "deny");
    assert.match(
      denyJson.hookSpecificOutput.permissionDecisionReason,
      /Direct edits to pipeline\/context-pool\.json are blocked by Agent Studio/,
    );

    const shellDeny = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", projDir],
      {
        stdinText: JSON.stringify({
          session_id: "guard-test",
          tool_name: "bash",
          tool_input: { command: "echo '{}' > pipeline/context-pool.json" },
        }),
        fetchImpl: (async () => {
          throw new Error("offline");
        }) as typeof fetch,
      },
    );
    assert.equal(shellDeny.denied, true);

    const harmlessRead = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--cwd", projDir],
      {
        stdinText: JSON.stringify({
          session_id: "guard-test",
          tool_name: "bash",
          tool_input: { command: "cat pipeline/context-pool.json" },
        }),
        fetchImpl: (async () => {
          throw new Error("offline");
        }) as typeof fetch,
      },
    );
    assert.equal(harmlessRead.denied, false);
  });

  it("serves HTTP /api/context-pool* routes with embed=1 workspace isolation and body caps", async () => {
    await poolPut(projDir, "demo-proj", {
      key: "http/fact",
      kind: "fact",
      title: "HTTP Fact",
      summary: "Inspectable via HTTP API.",
      sprint: "S1",
      itemId: "S1-107",
    });

    const emptyDir = path.join(tmpDir, "empty-adapters");
    const srv = createStudioServer({
      brainDir: path.join(emptyDir, "brain"),
      claudeDir: path.join(emptyDir, "claude"),
      vscodeDir: path.join(emptyDir, "vscode"),
      webDir: path.join(emptyDir, "web"),
      includeGlobalTelemetryFile: false,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };

    try {
      // GET /api/context-pool (read-only)
      const getResp = await fetch(
        `${baseUrl}/api/context-pool?project=demo-proj&workspace=${encodeURIComponent(projDir)}&includeStale=1`,
        { headers: authHeaders },
      );
      assert.equal(getResp.status, 200);
      const getData = (await getResp.json()) as {
        ok: boolean;
        projectId: string;
        counts: { total: number; fresh: number };
        entries: Array<{ key: string; freshness: string; savedTokensPerHit: number }>;
      };
      assert.equal(getData.ok, true);
      assert.equal(getData.projectId, "demo-proj");
      assert.equal(getData.counts.total, 1);
      assert.equal(getData.entries[0]?.freshness, "fresh");

      // embed=1 workspace mismatch -> 403
      const mismatchResp = await fetch(
        `${baseUrl}/api/context-pool?project=demo-proj&workspace=${encodeURIComponent(outsideDir)}`,
        { headers: authHeaders },
      );
      assert.equal(mismatchResp.status, 403);

      // Unconfigured / unauthorized workspace -> 403
      const unconfResp = await fetch(
        `${baseUrl}/api/context-pool?workspace=${encodeURIComponent(outsideDir)}`,
        { headers: authHeaders },
      );
      assert.equal(unconfResp.status, 403);

      // POST /api/context-pool/pack defaults trackHit to false
      const packResp = await fetch(`${baseUrl}/api/context-pool/pack`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ project: "demo-proj", workspace: projDir }),
      });
      assert.equal(packResp.status, 200);
      const packData = (await packResp.json()) as {
        ok: boolean;
        entryCount: number;
        stats: { hits: number };
      };
      assert.equal(packData.ok, true);
      assert.equal(packData.entryCount, 1);
      assert.equal(packData.stats.hits, 0);

      // Body size cap 64KB on /pack -> 413
      const oversizedPack = await fetch(`${baseUrl}/api/context-pool/pack`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "demo-proj",
          sprint: "S".repeat(70 * 1024),
        }),
      });
      assert.equal(oversizedPack.status, 413);

      // Body size cap 16KB on /invalidate -> 413
      const oversizedInv = await fetch(`${baseUrl}/api/context-pool/invalidate`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "key",
          key: "k".repeat(20 * 1024),
        }),
      });
      assert.equal(oversizedInv.status, 413);

      // Valid POST /api/context-pool/invalidate removes entry
      const invResp = await fetch(`${baseUrl}/api/context-pool/invalidate`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          project: "demo-proj",
          workspace: projDir,
          mode: "key",
          key: "http/fact",
        }),
      });
      assert.equal(invResp.status, 200);
      const invData = (await invResp.json()) as {
        ok: boolean;
        removedCount: number;
        remainingCount: number;
      };
      assert.equal(invData.ok, true);
      assert.equal(invData.removedCount, 1);
      assert.equal(invData.remainingCount, 0);
    } finally {
      await srv.close();
    }
  });
});
