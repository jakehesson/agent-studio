import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { dispatchToolCall } from "../../src/mcp/server.js";
import { createStudioServer } from "../../src/server/index.js";
import {
  AntigravityAdapter,
  EventBodyStore,
  MAX_MCP_APP_MEDIA_BYTES,
  MAX_SESSION_MEDIA_BYTES,
  TelemetryAggregator,
  createDeterministicMediaId,
  normalizeMediaPath,
} from "../../src/telemetry/index.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!", "binary");
const VALID_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);
const VALID_AVIF = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftyp", "ascii"),
  Buffer.from("avif", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from("avifmif1", "ascii"),
]);
const VALID_ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
const VALID_SVG = Buffer.from(
  '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- vector preview -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>\n',
  "utf8",
);

function mediaIdFor(sessionId: string, filePath: string, wsPath?: string): string {
  const norm = normalizeMediaPath(filePath, wsPath);
  assert.ok(norm, `Expected valid media path: ${filePath}`);
  return createDeterministicMediaId(sessionId, norm.canonicalKey);
}

function makeMediaEvent(params: {
  id: string;
  sessionId: string;
  ide: "antigravity" | "claude-code" | "copilot-vscode";
  workspacePath?: string;
  projectId?: string;
  filePath: string;
  action?: "created" | "edited" | "examined" | "attached";
  epoch?: number;
}) {
  const norm = normalizeMediaPath(params.filePath, params.workspacePath);
  const mediaId = norm
    ? createDeterministicMediaId(params.sessionId, norm.canonicalKey)
    : `m_${"0".repeat(16)}`;
  return {
    id: params.id,
    epoch: params.epoch ?? 1_765_000_000,
    sessionId: params.sessionId,
    ide: params.ide,
    ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
    agentId: "root",
    kind: "tool_end" as const,
    toolName: "read_file",
    summary: `Read ${path.basename(params.filePath)}`,
    mediaRefs: [
      {
        id: mediaId,
        rawPath: params.filePath,
        ...(norm ? { normalizedPath: norm.normalizedPath } : {}),
        label: path.basename(params.filePath) || "image",
        action: params.action ?? "created",
        source: "tool_result" as const,
        status: "ready" as const,
        toolName: "read_file",
      },
    ],
  };
}

describe("S1-200: Secure Session Media Endpoint (/api/session-media) & app_get_session_media", () => {
  let tmpDir: string;
  let origHome: string | undefined;
  let origUserProfile: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-studio-s1-200-"));
    origHome = process.env.HOME;
    origUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
  });

  afterEach(async () => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeIsolatedAggregator(extra?: {
    brainDir?: string;
    claudeDir?: string;
    vscodeDir?: string;
  }) {
    return new TelemetryAggregator({
      brainDir: extra?.brainDir ?? path.join(tmpDir, "no-brain"),
      claudeDir: extra?.claudeDir ?? path.join(tmpDir, "no-claude"),
      vscodeDir: extra?.vscodeDir ?? path.join(tmpDir, "no-vsc"),
      includeGlobalTelemetryFile: false,
      bodyStore: new EventBodyStore(),
    });
  }

  it("enforces Bearer auth, query validation, strict MIME/headers, ETag 304, missing 404, 10 MiB 413, and magic-byte/SVG-polyglot 415", async () => {
    const ws = path.join(tmpDir, "ws-formats");
    await fs.mkdir(path.join(ws, "assets"), { recursive: true });
    await fs.mkdir(path.join(ws, ".agent-studio"), { recursive: true });

    const files = {
      png: path.join(ws, "assets", "hero.png"),
      jpg: path.join(ws, "assets", "photo.jpg"),
      gif: path.join(ws, "assets", "anim.gif"),
      webp: path.join(ws, "assets", "card.webp"),
      avif: path.join(ws, "assets", "modern.avif"),
      ico: path.join(ws, "assets", "favicon.ico"),
      svg: path.join(ws, "assets", "diagram.svg"),
      studioAsset: path.join(ws, ".agent-studio", "badge.png"),
      deletedPng: path.join(ws, "assets", "deleted.png"),
      oversizedPng: path.join(ws, "assets", "huge.png"),
      spoofedJpg: path.join(ws, "assets", "spoofed.jpg"),
      polyglotSvg: path.join(ws, "assets", "polyglot.svg"),
      binarySvg: path.join(ws, "assets", "nul.svg"),
    };

    await fs.writeFile(files.png, VALID_PNG);
    await fs.writeFile(files.jpg, VALID_JPG);
    await fs.writeFile(files.gif, VALID_GIF);
    await fs.writeFile(files.webp, VALID_WEBP);
    await fs.writeFile(files.avif, VALID_AVIF);
    await fs.writeFile(files.ico, VALID_ICO);
    await fs.writeFile(files.svg, VALID_SVG);
    await fs.writeFile(files.studioAsset, VALID_PNG);
    await fs.writeFile(files.deletedPng, VALID_PNG);
    await fs.writeFile(
      files.oversizedPng,
      Buffer.concat([VALID_PNG, Buffer.alloc(MAX_SESSION_MEDIA_BYTES + 128)]),
    );
    await fs.writeFile(files.spoofedJpg, VALID_PNG);
    await fs.writeFile(
      files.polyglotSvg,
      "<!DOCTYPE html><html><body><script>alert(1)</script><svg></svg></body></html>",
      "utf8",
    );
    await fs.writeFile(files.binarySvg, Buffer.from("<svg>\x00</svg>", "binary"));

    const sessionId = "sess-formats-1";
    const aggregator = makeIsolatedAggregator();
    aggregator.ingest(
      Object.entries(files).map(([k, fp], idx) =>
        makeMediaEvent({
          id: `ev-${k}`,
          sessionId,
          ide: "claude-code",
          workspacePath: ws,
          filePath: fp,
          epoch: 1_765_000_000 + idx,
        }),
      ),
    );

    const handle = createStudioServer({
      host: "127.0.0.1",
      port: 0,
      aggregator,
      extraWorkspaces: [ws],
    });
    const { port } = await handle.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${handle.authToken}` };

    try {
      const pngId = mediaIdFor(sessionId, files.png, ws);

      // 1. Bearer auth required (no token & wrong token)
      const noAuth = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=${pngId}`,
      );
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers.get("www-authenticate"), "Bearer");

      const badAuth = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=${pngId}`,
        { headers: { Authorization: "Bearer wrong-token" } },
      );
      assert.equal(badAuth.status, 401);

      // 2. Query validation -> 400 MEDIA_BAD_REQUEST
      for (const badUrl of [
        `${base}/api/session-media?mediaId=${pngId}`,
        `${base}/api/session-media?session=${sessionId}`,
        `${base}/api/session-media?session=${sessionId}&mediaId=p_0123456789abcdef`,
        `${base}/api/session-media?session=${sessionId}&mediaId=../etc/passwd`,
        `${base}/api/session-media?session=${sessionId}&mediaId=m_short`,
      ]) {
        const res = await fetch(badUrl, { headers: authHeaders });
        assert.equal(res.status, 400);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, "MEDIA_BAD_REQUEST");
      }

      // 3. Unobserved mediaId & unknown session -> 404 MEDIA_MISSING
      const unobservedRes = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=m_${"f".repeat(16)}`,
        { headers: authHeaders },
      );
      assert.equal(unobservedRes.status, 404);
      assert.equal(
        ((await unobservedRes.json()) as { code: string }).code,
        "MEDIA_MISSING",
      );

      const unknownSessRes = await fetch(
        `${base}/api/session-media?session=no-such-session&mediaId=${pngId}`,
        { headers: authHeaders },
      );
      assert.equal(unknownSessRes.status, 404);
      assert.equal(
        ((await unknownSessRes.json()) as { code: string }).code,
        "MEDIA_MISSING",
      );

      // 4. Valid PNG, SVG, GIF, AVIF, JPG, WebP, ICO, and .agent-studio/ asset -> 200
      const formatCases: Array<{ file: string; expectedMime: string; expectedBytes: Buffer }> = [
        { file: files.png, expectedMime: "image/png", expectedBytes: VALID_PNG },
        { file: files.svg, expectedMime: "image/svg+xml", expectedBytes: VALID_SVG },
        { file: files.gif, expectedMime: "image/gif", expectedBytes: VALID_GIF },
        { file: files.avif, expectedMime: "image/avif", expectedBytes: VALID_AVIF },
        { file: files.jpg, expectedMime: "image/jpeg", expectedBytes: VALID_JPG },
        { file: files.webp, expectedMime: "image/webp", expectedBytes: VALID_WEBP },
        { file: files.ico, expectedMime: "image/x-icon", expectedBytes: VALID_ICO },
        { file: files.studioAsset, expectedMime: "image/png", expectedBytes: VALID_PNG },
      ];

      let pngEtag = "";
      for (const tc of formatCases) {
        const mid = mediaIdFor(sessionId, tc.file, ws);
        const res = await fetch(
          `${base}/api/session-media?session=${sessionId}&mediaId=${mid}&v=1`,
          { headers: authHeaders },
        );
        assert.equal(res.status, 200, `Expected 200 for ${tc.file}`);
        assert.equal(res.headers.get("content-type"), tc.expectedMime);
        assert.equal(
          res.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        assert.equal(res.headers.get("referrer-policy"), "no-referrer");
        assert.equal(res.headers.get("cache-control"), "private, no-cache");
        assert.equal(
          res.headers.get("content-disposition"),
          `inline; filename="${path.basename(tc.file)}"`,
        );
        const etag = res.headers.get("etag") ?? "";
        assert.match(etag, /^W\/"\d+-\d+"$/);
        if (tc.file === files.png) pngEtag = etag;
        const buf = Buffer.from(await res.arrayBuffer());
        assert.deepEqual(buf, tc.expectedBytes);
      }

      // 5. ETag / If-None-Match -> 304 Not Modified
      const res304 = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=${pngId}`,
        { headers: { ...authHeaders, "If-None-Match": pngEtag } },
      );
      assert.equal(res304.status, 304);
      assert.equal(res304.headers.get("etag"), pngEtag);
      assert.equal(
        res304.headers.get("content-security-policy"),
        "default-src 'none'; sandbox",
      );
      assert.equal((await res304.arrayBuffer()).byteLength, 0);

      // 6. Deleted file on disk -> 404 MEDIA_MISSING without leaking host OS path
      await fs.unlink(files.deletedPng);
      const deletedId = mediaIdFor(sessionId, files.deletedPng, ws);
      const deletedRes = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=${deletedId}`,
        { headers: authHeaders },
      );
      assert.equal(deletedRes.status, 404);
      const deletedText = await deletedRes.text();
      const deletedJson = JSON.parse(deletedText) as { ok: boolean; code: string; error: string };
      assert.equal(deletedJson.ok, false);
      assert.equal(deletedJson.code, "MEDIA_MISSING");
      assert.equal(deletedText.includes(tmpDir), false);
      assert.equal(deletedText.includes("deleted.png"), false);

      // 7. Oversized > 10 MiB -> 413 MEDIA_TOO_LARGE
      const hugeId = mediaIdFor(sessionId, files.oversizedPng, ws);
      const hugeRes = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=${hugeId}`,
        { headers: authHeaders },
      );
      assert.equal(hugeRes.status, 413);
      assert.equal(((await hugeRes.json()) as { code: string }).code, "MEDIA_TOO_LARGE");

      // 8. MIME mismatch & HTML-in-SVG polyglot -> 415 MEDIA_INVALID_TYPE
      for (const badTypeFile of [files.spoofedJpg, files.polyglotSvg, files.binarySvg]) {
        const badId = mediaIdFor(sessionId, badTypeFile, ws);
        const badRes = await fetch(
          `${base}/api/session-media?session=${sessionId}&mediaId=${badId}`,
          { headers: authHeaders },
        );
        assert.equal(badRes.status, 415, `Expected 415 for ${badTypeFile}`);
        const json = (await badRes.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, "MEDIA_INVALID_TYPE");
      }
    } finally {
      await handle.close();
    }
  });

  it("blocks symlinks, .. traversal, sensitive subtrees (.git/.env/.ssh/.aws/.gnupg), os.tmpdir() default, and UNC paths with 403", async () => {
    const ws = path.join(tmpDir, "ws-sec");
    const outsideDir = path.join(tmpDir, "outside-secret");
    await fs.mkdir(path.join(ws, ".git"), { recursive: true });
    await fs.mkdir(path.join(ws, ".env"), { recursive: true });
    await fs.mkdir(path.join(ws, ".ssh"), { recursive: true });
    await fs.mkdir(path.join(ws, ".aws"), { recursive: true });
    await fs.mkdir(path.join(ws, ".gnupg"), { recursive: true });
    await fs.mkdir(path.join(ws, "docs"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const safeDocImg = path.join(ws, "docs", "arch.png");
    const outsideImg = path.join(outsideDir, "secret.png");
    const tmpRootImg = path.join(os.tmpdir(), `agent-studio-leak-${Date.now()}.png`);
    const gitImg = path.join(ws, ".git", "logo.png");
    const envImg = path.join(ws, ".env", "key.png");
    const sshImg = path.join(ws, ".ssh", "qr.png");
    const awsImg = path.join(ws, ".aws", "token.png");
    const gnupgImg = path.join(ws, ".gnupg", "cert.png");
    const junctionDir = path.join(ws, "linked-dir");
    const junctionImg = path.join(junctionDir, "secret.png");
    const fileSymlinkImg = path.join(ws, "sym-secret.png");

    await fs.writeFile(safeDocImg, VALID_PNG);
    await fs.writeFile(outsideImg, VALID_PNG);
    await fs.writeFile(tmpRootImg, VALID_PNG);
    await fs.writeFile(gitImg, VALID_PNG);
    await fs.writeFile(envImg, VALID_PNG);
    await fs.writeFile(sshImg, VALID_PNG);
    await fs.writeFile(awsImg, VALID_PNG);
    await fs.writeFile(gnupgImg, VALID_PNG);

    let junctionCreated = false;
    try {
      await fs.symlink(outsideDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
      junctionCreated = true;
    } catch {
      junctionCreated = false;
    }
    assert.equal(junctionCreated, true, "directory symlink/junction should be created");

    let fileSymlinkCreated = false;
    try {
      await fs.symlink(outsideImg, fileSymlinkImg, "file");
      fileSymlinkCreated = true;
    } catch {
      fileSymlinkCreated = false;
    }

    const sessionId = "sess-sec-1";
    const traversalRaw = "../outside-secret/secret.png";
    const traversalNorm = normalizeMediaPath(traversalRaw, ws)!;
    const traversalId = createDeterministicMediaId(sessionId, traversalNorm.canonicalKey);

    const uncRaw = "\\\\evil-server\\share\\leak.png";
    const uncNorm = normalizeMediaPath(uncRaw)!;
    const uncId = createDeterministicMediaId(sessionId, uncNorm.canonicalKey);

    const aggregator = makeIsolatedAggregator();
    aggregator.ingest([
      makeMediaEvent({ id: "e-safe", sessionId, ide: "claude-code", workspacePath: ws, filePath: safeDocImg, epoch: 1 }),
      makeMediaEvent({ id: "e-git", sessionId, ide: "claude-code", workspacePath: ws, filePath: gitImg, epoch: 2 }),
      makeMediaEvent({ id: "e-env", sessionId, ide: "claude-code", workspacePath: ws, filePath: envImg, epoch: 3 }),
      makeMediaEvent({ id: "e-ssh", sessionId, ide: "claude-code", workspacePath: ws, filePath: sshImg, epoch: 4 }),
      makeMediaEvent({ id: "e-aws", sessionId, ide: "claude-code", workspacePath: ws, filePath: awsImg, epoch: 5 }),
      makeMediaEvent({ id: "e-gpg", sessionId, ide: "claude-code", workspacePath: ws, filePath: gnupgImg, epoch: 6 }),
      makeMediaEvent({ id: "e-tmp", sessionId, ide: "claude-code", workspacePath: ws, filePath: tmpRootImg, epoch: 7 }),
      makeMediaEvent({ id: "e-junc", sessionId, ide: "claude-code", workspacePath: ws, filePath: junctionImg, epoch: 8 }),
      ...(fileSymlinkCreated
        ? [makeMediaEvent({ id: "e-fsym", sessionId, ide: "claude-code", workspacePath: ws, filePath: fileSymlinkImg, epoch: 9 })]
        : []),
      {
        id: "e-trav",
        epoch: 10,
        sessionId,
        ide: "claude-code",
        workspacePath: ws,
        agentId: "root",
        kind: "tool_end",
        toolName: "read_file",
        summary: "Read traversal",
        mediaRefs: [
          {
            id: traversalId,
            rawPath: traversalRaw,
            label: "secret.png",
            action: "examined",
            source: "tool_args",
            status: "ready",
          },
        ],
      },
      {
        id: "e-unc",
        epoch: 11,
        sessionId,
        ide: "claude-code",
        workspacePath: ws,
        agentId: "root",
        kind: "tool_end",
        toolName: "read_file",
        summary: "Read UNC",
        mediaRefs: [
          {
            id: uncId,
            rawPath: uncRaw,
            normalizedPath: uncNorm.normalizedPath,
            label: "leak.png",
            action: "examined",
            source: "tool_args",
            status: "ready",
          },
        ],
      },
    ]);

    const handle = createStudioServer({
      host: "127.0.0.1",
      port: 0,
      aggregator,
      extraWorkspaces: [ws],
    });
    const { port } = await handle.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${handle.authToken}` };

    try {
      const okRes = await fetch(
        `${base}/api/session-media?session=${sessionId}&mediaId=${mediaIdFor(sessionId, safeDocImg, ws)}`,
        { headers: authHeaders },
      );
      assert.equal(okRes.status, 200);

      const forbiddenIds = [
        mediaIdFor(sessionId, gitImg, ws),
        mediaIdFor(sessionId, envImg, ws),
        mediaIdFor(sessionId, sshImg, ws),
        mediaIdFor(sessionId, awsImg, ws),
        mediaIdFor(sessionId, gnupgImg, ws),
        mediaIdFor(sessionId, tmpRootImg, ws),
        mediaIdFor(sessionId, junctionImg, ws),
        ...(fileSymlinkCreated ? [mediaIdFor(sessionId, fileSymlinkImg, ws)] : []),
        traversalId,
        uncId,
      ];

      for (const mid of forbiddenIds) {
        const res = await fetch(
          `${base}/api/session-media?session=${sessionId}&mediaId=${mid}`,
          { headers: authHeaders },
        );
        assert.equal(res.status, 403, `Expected 403 for ${mid}`);
        const text = await res.text();
        const json = JSON.parse(text) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, "MEDIA_FORBIDDEN");
        assert.equal(text.includes(tmpDir), false);
      }
    } finally {
      await handle.close();
      await fs.rm(tmpRootImg, { force: true }).catch(() => {});
    }

    // Also verify allowTempWorkspaces: false denies temp workspace roots
    const strictHandle = createStudioServer({
      host: "127.0.0.1",
      port: 0,
      aggregator,
      extraWorkspaces: [ws],
      allowTempWorkspaces: false,
    });
    const { port: strictPort } = await strictHandle.listen(0, "127.0.0.1");
    try {
      const strictRes = await fetch(
        `http://127.0.0.1:${strictPort}/api/session-media?session=${sessionId}&mediaId=${mediaIdFor(sessionId, safeDocImg, ws)}`,
        { headers: { Authorization: `Bearer ${strictHandle.authToken}` } },
      );
      assert.equal(strictRes.status, 403);
      assert.equal(
        ((await strictRes.json()) as { code: string }).code,
        "MEDIA_FORBIDDEN",
      );
    } finally {
      await strictHandle.close();
    }
  });

  it("enforces cross-workspace & embed=1 scoping (403 on sibling repo read, 404 on out-of-scope session)", async () => {
    const wsA = path.join(tmpDir, "ws-a");
    const wsB = path.join(tmpDir, "ws-b");
    const unauthWs = path.join(tmpDir, "ws-unauth");
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    await fs.mkdir(unauthWs, { recursive: true });

    const imgA = path.join(wsA, "a.png");
    const imgB = path.join(wsB, "b.png");
    const imgUnauth = path.join(unauthWs, "u.png");
    await fs.writeFile(imgA, VALID_PNG);
    await fs.writeFile(imgB, VALID_PNG);
    await fs.writeFile(imgUnauth, VALID_PNG);

    const aggregator = makeIsolatedAggregator();
    aggregator.ingest([
      makeMediaEvent({
        id: "ev-a-own",
        sessionId: "sess-a",
        ide: "claude-code",
        workspacePath: wsA,
        projectId: "proj-a",
        filePath: imgA,
        epoch: 1,
      }),
      // Agent in sess-a read a file inside sibling repo wsB
      makeMediaEvent({
        id: "ev-a-cross",
        sessionId: "sess-a",
        ide: "claude-code",
        workspacePath: wsA,
        projectId: "proj-a",
        filePath: imgB,
        action: "examined",
        epoch: 2,
      }),
      makeMediaEvent({
        id: "ev-unauth",
        sessionId: "sess-unauth",
        ide: "claude-code",
        workspacePath: unauthWs,
        filePath: imgUnauth,
        epoch: 3,
      }),
    ]);

    const handle = createStudioServer({
      host: "127.0.0.1",
      port: 0,
      aggregator,
      extraWorkspaces: [wsA, wsB],
    });
    const { port } = await handle.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${handle.authToken}` };

    try {
      const idA = mediaIdFor("sess-a", imgA, wsA);
      const idACrossB = mediaIdFor("sess-a", imgB, wsA);
      const idUnauth = mediaIdFor("sess-unauth", imgUnauth, unauthWs);

      // Same scope succeeds
      const okRes = await fetch(
        `${base}/api/session-media?session=sess-a&mediaId=${idA}&workspace=${encodeURIComponent(wsA)}&ide=claude-code&project=proj-a`,
        { headers: authHeaders },
      );
      assert.equal(okRes.status, 200);

      // Sibling repo read inside sess-a returns 403 MEDIA_FORBIDDEN (even though wsB is in extraWorkspaces)
      const siblingRes = await fetch(
        `${base}/api/session-media?session=sess-a&mediaId=${idACrossB}&workspace=${encodeURIComponent(wsA)}&ide=claude-code`,
        { headers: authHeaders },
      );
      assert.equal(siblingRes.status, 403);
      assert.equal(
        ((await siblingRes.json()) as { code: string }).code,
        "MEDIA_FORBIDDEN",
      );

      // Out-of-scope session queries return 404 MEDIA_MISSING (no existence leak)
      for (const wrongScopeUrl of [
        `${base}/api/session-media?session=sess-a&mediaId=${idA}&workspace=${encodeURIComponent(wsB)}`,
        `${base}/api/session-media?session=sess-a&mediaId=${idA}&ide=antigravity`,
        `${base}/api/session-media?session=sess-a&mediaId=${idA}&project=proj-b`,
      ]) {
        const res = await fetch(wrongScopeUrl, { headers: authHeaders });
        assert.equal(res.status, 404);
        assert.equal(((await res.json()) as { code: string }).code, "MEDIA_MISSING");
      }

      // Explicit unauthorized workspace query -> 403 MEDIA_FORBIDDEN
      const unauthQuery = await fetch(
        `${base}/api/session-media?session=sess-unauth&mediaId=${idUnauth}&workspace=${encodeURIComponent(unauthWs)}`,
        { headers: authHeaders },
      );
      assert.equal(unauthQuery.status, 403);
      assert.equal(
        ((await unauthQuery.json()) as { code: string }).code,
        "MEDIA_FORBIDDEN",
      );

      // Omitted workspace for session in unauthorized workspace -> 403 MEDIA_FORBIDDEN
      const unauthSess = await fetch(
        `${base}/api/session-media?session=sess-unauth&mediaId=${idUnauth}`,
        { headers: authHeaders },
      );
      assert.equal(unauthSess.status, 403);
      assert.equal(
        ((await unauthSess.json()) as { code: string }).code,
        "MEDIA_FORBIDDEN",
      );

      // Secondary unauthorized workspace injected into sess-a -> 403 MEDIA_FORBIDDEN
      aggregator.ingest([
        makeMediaEvent({
          id: "ev-a-poison",
          sessionId: "sess-a",
          ide: "claude-code",
          workspacePath: unauthWs,
          filePath: imgUnauth,
          epoch: 4,
        }),
      ]);
      const poisonedRes = await fetch(
        `${base}/api/session-media?session=sess-a&mediaId=${idA}`,
        { headers: authHeaders },
      );
      assert.equal(poisonedRes.status, 403);
    } finally {
      await handle.close();
    }
  });

  it("enforces exact Antigravity brain/<sessionId> containment, rejects sibling brain dirs and non-Antigravity access, and caches observed media", async () => {
    const brainDir = path.join(tmpDir, "brain");
    const cid1 = "11111111-1111-4111-8111-111111111111";
    const cid2 = "22222222-2222-4222-8222-222222222222";
    const ws = path.join(tmpDir, "ws-agy");
    await fs.mkdir(path.join(brainDir, cid1, ".system_generated", "logs"), { recursive: true });
    await fs.mkdir(path.join(brainDir, cid2, ".system_generated", "logs"), { recursive: true });
    await fs.mkdir(ws, { recursive: true });

    const ownArtifact = path.join(brainDir, cid1, "hero.png");
    const siblingArtifact = path.join(brainDir, cid2, "secret.png");
    const parentArtifact = path.join(brainDir, "top.png");
    const attachedImg = path.join(ws, "attached.png");

    await fs.writeFile(ownArtifact, VALID_PNG);
    await fs.writeFile(siblingArtifact, VALID_PNG);
    await fs.writeFile(parentArtifact, VALID_PNG);
    await fs.writeFile(attachedImg, VALID_PNG);

    const agyRows = [
      {
        type: "USER_INPUT",
        created_at: "2026-12-30T10:00:00Z",
        content: `Active Workspaces:\n- ${ws}\n<attachment path="${attachedImg}" />\nCheck artifacts`,
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T10:00:01Z",
        tool_calls: [
          { id: "tc-1", name: "generate_image", args: { ImageName: "hero" } },
          { id: "tc-2", name: "read_file", args: { TargetFile: siblingArtifact } },
          { id: "tc-3", name: "read_file", args: { TargetFile: parentArtifact } },
        ],
      },
      {
        type: "GENERIC",
        created_at: "2026-12-30T10:00:02Z",
        content: `Saved image to ${ownArtifact}`,
      },
    ];
    await fs.writeFile(
      path.join(brainDir, cid1, ".system_generated", "logs", "transcript.jsonl"),
      agyRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const aggregator = makeIsolatedAggregator({ brainDir });
    const agyAdapter = aggregator.adapters.find(
      (a): a is AntigravityAdapter => a instanceof AntigravityAdapter,
    )!;
    let parseCount = 0;
    const origParse = agyAdapter.parseSession.bind(agyAdapter);
    agyAdapter.parseSession = async (sess, opts) => {
      parseCount += 1;
      return origParse(sess, opts);
    };

    // Also create a Claude Code session trying to access cid1's brain artifact
    aggregator.ingest([
      makeMediaEvent({
        id: "cc-sneak",
        sessionId: "cc-sneak-sess",
        ide: "claude-code",
        workspacePath: ws,
        filePath: ownArtifact,
      }),
    ]);

    const handle = createStudioServer({
      host: "127.0.0.1",
      port: 0,
      aggregator,
      extraWorkspaces: [ws],
    });
    const { port } = await handle.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${handle.authToken}` };

    try {
      const ownId = mediaIdFor(cid1, ownArtifact, ws);
      const attachedId = mediaIdFor(cid1, attachedImg, ws);
      const siblingId = mediaIdFor(cid1, siblingArtifact, ws);
      const parentId = mediaIdFor(cid1, parentArtifact, ws);
      const ccSneakId = mediaIdFor("cc-sneak-sess", ownArtifact, ws);

      // Own brain/<sessionId> artifact + <attachment> succeed; parseSession runs once for cold cache
      const res1 = await fetch(
        `${base}/api/session-media?session=${cid1}&mediaId=${ownId}&ide=antigravity`,
        { headers: authHeaders },
      );
      assert.equal(res1.status, 200);
      assert.deepEqual(Buffer.from(await res1.arrayBuffer()), VALID_PNG);
      assert.equal(parseCount, 1);

      // Repeat fetch hits observed-media cache without re-parsing transcript
      const res2 = await fetch(
        `${base}/api/session-media?session=${cid1}&mediaId=${attachedId}&ide=antigravity`,
        { headers: authHeaders },
      );
      assert.equal(res2.status, 200);
      assert.equal(parseCount, 1);

      // Sibling brain/<otherSessionId> & parent brain/ files -> 403 MEDIA_FORBIDDEN
      for (const badId of [siblingId, parentId]) {
        const res = await fetch(
          `${base}/api/session-media?session=${cid1}&mediaId=${badId}&ide=antigravity`,
          { headers: authHeaders },
        );
        assert.equal(res.status, 403);
        assert.equal(((await res.json()) as { code: string }).code, "MEDIA_FORBIDDEN");
      }

      // Non-Antigravity session accessing brain/<cid1> -> 403 MEDIA_FORBIDDEN
      const ccRes = await fetch(
        `${base}/api/session-media?session=cc-sneak-sess&mediaId=${ccSneakId}&ide=claude-code`,
        { headers: authHeaders },
      );
      assert.equal(ccRes.status, 403);
      assert.equal(((await ccRes.json()) as { code: string }).code, "MEDIA_FORBIDDEN");
    } finally {
      await handle.close();
    }
  });

  it("app_get_session_media returns bounded data: URI <= 2 MiB, MEDIA_TOO_LARGE_FOR_MCP_APP above 2 MiB, and enforces containment", async () => {
    const ws = path.join(tmpDir, "ws-mcp");
    const outsideDir = path.join(tmpDir, "outside-mcp");
    await fs.mkdir(path.join(ws, ".git"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const smallPng = path.join(ws, "small.png");
    const largePng = path.join(ws, "large.png");
    const polyglotSvg = path.join(ws, "bad.svg");
    const gitPng = path.join(ws, ".git", "secret.png");
    const junctionDir = path.join(ws, "junc");
    const junctionPng = path.join(junctionDir, "secret.png");

    await fs.writeFile(smallPng, VALID_PNG);
    const largeBuf = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_MCP_APP_MEDIA_BYTES + 128)]);
    await fs.writeFile(largePng, largeBuf);
    await fs.writeFile(polyglotSvg, "<!doctype html><html><svg/></html>", "utf8");
    await fs.writeFile(gitPng, VALID_PNG);
    await fs.writeFile(path.join(outsideDir, "secret.png"), VALID_PNG);
    await fs.symlink(outsideDir, junctionDir, process.platform === "win32" ? "junction" : "dir");

    const sessionId = "sess-mcp-media";
    const aggregator = makeIsolatedAggregator();
    aggregator.ingest([
      makeMediaEvent({ id: "m1", sessionId, ide: "copilot-vscode", workspacePath: ws, filePath: smallPng, epoch: 1 }),
      makeMediaEvent({ id: "m2", sessionId, ide: "copilot-vscode", workspacePath: ws, filePath: largePng, epoch: 2 }),
      makeMediaEvent({ id: "m3", sessionId, ide: "copilot-vscode", workspacePath: ws, filePath: polyglotSvg, epoch: 3 }),
      makeMediaEvent({ id: "m4", sessionId, ide: "copilot-vscode", workspacePath: ws, filePath: gitPng, epoch: 4 }),
      makeMediaEvent({ id: "m5", sessionId, ide: "copilot-vscode", workspacePath: ws, filePath: junctionPng, epoch: 5 }),
    ]);

    // 1. Valid <= 2 MiB -> data: URI
    const okRes = await dispatchToolCall(
      "app_get_session_media",
      { session: sessionId, mediaId: mediaIdFor(sessionId, smallPng, ws), workspace: ws },
      { aggregator },
    );
    assert.notEqual(okRes.isError, true);
    const okData = okRes.structuredContent as {
      ok: boolean;
      sessionId: string;
      mediaId: string;
      mimeType: string;
      byteLength: number;
      dataUrl: string;
    };
    assert.equal(okData.ok, true);
    assert.equal(okData.mimeType, "image/png");
    assert.equal(okData.byteLength, VALID_PNG.byteLength);
    assert.equal(okData.dataUrl, `data:image/png;base64,${VALID_PNG.toString("base64")}`);

    // 2. > 2 MiB -> MEDIA_TOO_LARGE_FOR_MCP_APP with exact byteLength
    const bigRes = await dispatchToolCall(
      "app_get_session_media",
      { session: sessionId, mediaId: mediaIdFor(sessionId, largePng, ws), workspace: ws },
      { aggregator },
    );
    assert.equal(bigRes.isError, true);
    const bigData = bigRes.structuredContent as { ok: boolean; code: string; byteLength: number };
    assert.equal(bigData.ok, false);
    assert.equal(bigData.code, "MEDIA_TOO_LARGE_FOR_MCP_APP");
    assert.equal(bigData.byteLength, largeBuf.byteLength);

    // 3. Security gates: polyglot -> MEDIA_INVALID_TYPE; .git & junction -> MEDIA_FORBIDDEN; unobserved -> MEDIA_MISSING; protected ws -> MEDIA_FORBIDDEN
    const polyRes = await dispatchToolCall(
      "app_get_session_media",
      { session: sessionId, mediaId: mediaIdFor(sessionId, polyglotSvg, ws), workspace: ws },
      { aggregator },
    );
    assert.equal(polyRes.isError, true);
    assert.equal((polyRes.structuredContent as { code: string }).code, "MEDIA_INVALID_TYPE");

    for (const badFile of [gitPng, junctionPng]) {
      const forbRes = await dispatchToolCall(
        "app_get_session_media",
        { session: sessionId, mediaId: mediaIdFor(sessionId, badFile, ws), workspace: ws },
        { aggregator },
      );
      assert.equal(forbRes.isError, true);
      assert.equal((forbRes.structuredContent as { code: string }).code, "MEDIA_FORBIDDEN");
    }

    const missingRes = await dispatchToolCall(
      "app_get_session_media",
      { session: sessionId, mediaId: `m_${"a".repeat(16)}`, workspace: ws },
      { aggregator },
    );
    assert.equal(missingRes.isError, true);
    assert.equal((missingRes.structuredContent as { code: string }).code, "MEDIA_MISSING");

    const protWsRes = await dispatchToolCall(
      "app_get_session_media",
      { session: sessionId, mediaId: mediaIdFor(sessionId, smallPng, ws), workspace: os.tmpdir() },
      { aggregator },
    );
    assert.equal(protWsRes.isError, true);
    assert.equal((protWsRes.structuredContent as { code: string }).code, "MEDIA_FORBIDDEN");
  });

  it("preserves distinct mediaRefs per event when sharing (sessionId, kind, summary) without toolCallId", () => {
    const aggregator = makeIsolatedAggregator();
    const sessionId = "sess-no-sig-collision";
    const idA = createDeterministicMediaId(sessionId, "d:/work/repo/docs/first.png");
    const idB = createDeterministicMediaId(sessionId, "d:/work/repo/docs/second.png");

    const result = aggregator.ingest([
      {
        ts: "2026-12-31T08:00:00.000Z",
        epoch: 1_765_000_100,
        ide: "claude-code",
        sessionId,
        agentId: "ux",
        kind: "tool_end",
        toolName: "generate_image",
        summary: "Generated image asset",
        mediaRefs: [
          {
            id: idA,
            rawPath: "docs/first.png",
            normalizedPath: "d:/work/repo/docs/first.png",
            label: "first.png",
            action: "created",
            source: "tool_result",
            status: "ready",
          },
        ],
      },
      {
        ts: "2026-12-31T08:00:01.000Z",
        epoch: 1_765_000_101,
        ide: "claude-code",
        sessionId,
        agentId: "ux",
        kind: "tool_end",
        toolName: "generate_image",
        summary: "Generated image asset",
        mediaRefs: [
          {
            id: idB,
            rawPath: "docs/second.png",
            normalizedPath: "d:/work/repo/docs/second.png",
            label: "second.png",
            action: "created",
            source: "tool_result",
            status: "ready",
          },
        ],
      },
    ]);

    assert.equal(result.events.length, 2);
    assert.deepEqual(
      result.events[0]?.mediaRefs?.map((r) => r.id),
      [idA],
    );
    assert.deepEqual(
      result.events[1]?.mediaRefs?.map((r) => r.id),
      [idB],
    );
  });
});
