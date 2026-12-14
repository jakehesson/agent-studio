import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  computeHealthProof,
  createMockupStub,
  discoverMockups,
  generateAuthToken,
  getRuntimeTokenPath,
  isProtectedWorkspaceRoot,
  readRuntimeServerToken,
  removeRuntimeServerTokenIfOwner,
  scanMockupEntries,
  signMockupCapabilityToken,
  verifyMockupCapabilityToken,
  verifyTokenTimingSafe,
  writeRuntimeServerToken,
} from "../../src/server/index.js";
import { createStudioServer, isLoopbackHost } from "../../src/server/http-server.js";
import { registerProject } from "../../src/board/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createIsolatedServerDirs(tmpDir: string) {
  return {
    brainDir: path.join(tmpDir, "agy"),
    claudeDir: path.join(tmpDir, "claude"),
    vscodeDir: path.join(tmpDir, "vscode"),
    webDir: path.join(tmpDir, "web"),
    includeGlobalTelemetryFile: false,
  };
}

describe("Security Hardening — Runtime Tokens, HTTP Auth, Isolated Mockups & DoS Bounds", () => {
  it("1. runtime-token lifecycle: CSPRNG token, HMAC proof, timing-safe check, CWD env ignore, symlink refusal & atomic write/remove", async () => {
    const homeDir = await makeTempDir("as-sec-home-");
    const tokenA = generateAuthToken();
    const tokenB = generateAuthToken();
    assert.equal(tokenA.length, 43);
    assert.match(tokenA, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(tokenA, tokenB);

    const proof = computeHealthProof(tokenA, "nonce-123");
    assert.match(proof, /^[0-9a-f]{64}$/);
    assert.equal(verifyTokenTimingSafe(tokenA, tokenA), true);
    assert.equal(verifyTokenTimingSafe(tokenA, tokenA.slice(0, 10)), false);
    assert.equal(verifyTokenTimingSafe("", tokenA), false);

    // Untrusted relative or CWD-contained AGENT_STUDIO_HOME must be ignored
    const prevEnvHome = process.env.AGENT_STUDIO_HOME;
    try {
      process.env.AGENT_STUDIO_HOME = "./relative-studio";
      assert.equal(
        getRuntimeTokenPath(8767),
        path.join(os.homedir(), ".agent-studio", "run", "server-8767.json"),
      );

      process.env.AGENT_STUDIO_HOME = path.join(process.cwd(), ".evil-studio");
      assert.equal(
        getRuntimeTokenPath(8767),
        path.join(os.homedir(), ".agent-studio", "run", "server-8767.json"),
      );

      process.env.AGENT_STUDIO_HOME = path.join(homeDir, ".custom-studio");
      assert.equal(
        getRuntimeTokenPath(8767),
        path.join(homeDir, ".custom-studio", "run", "server-8767.json"),
      );
    } finally {
      if (prevEnvHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = prevEnvHome;
    }

    const record = {
      service: "agent-studio" as const,
      version: "0.7.0",
      pid: process.pid,
      port: 19455,
      host: "127.0.0.1",
      token: tokenA,
      startedAt: new Date().toISOString(),
    };
    const filePath = writeRuntimeServerToken(record, homeDir);
    assert.equal(filePath, getRuntimeTokenPath(19455, homeDir));
    const readBack = readRuntimeServerToken(19455, homeDir);
    assert.deepEqual(readBack, record);

    // Non-owner pid or token must NOT delete the runtime file
    removeRuntimeServerTokenIfOwner(19455, process.pid + 1, tokenA, homeDir);
    assert.ok(readRuntimeServerToken(19455, homeDir));
    removeRuntimeServerTokenIfOwner(19455, process.pid, tokenB, homeDir);
    assert.ok(readRuntimeServerToken(19455, homeDir));

    // Owner match deletes it
    removeRuntimeServerTokenIfOwner(19455, process.pid, tokenA, homeDir);
    assert.equal(readRuntimeServerToken(19455, homeDir), null);

    // Symlinked token file must be refused by readRuntimeServerToken
    const symTarget = path.join(homeDir, "decoy.json");
    await fs.writeFile(symTarget, JSON.stringify(record), "utf8");
    const symTokenPath = getRuntimeTokenPath(19456, homeDir);
    await fs.mkdir(path.dirname(symTokenPath), { recursive: true });
    let symlinkCreated = false;
    try {
      await fs.symlink(symTarget, symTokenPath, "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      assert.equal(readRuntimeServerToken(19456, homeDir), null);
    }
  });

  it("2. Studio server persists runtime token on listen(), cleans on close(), enforces Bearer auth, dual-tier health, verify rate-limit & Origin/Host guards", async () => {
    const tmpDir = await makeTempDir("as-sec-http-");
    const runtimeHome = path.join(tmpDir, "home");
    const wsDir = path.join(tmpDir, "ws");
    await fs.mkdir(path.join(wsDir, ".agent-team"), { recursive: true });
    await fs.writeFile(path.join(wsDir, ".agent-team", "team.yaml"), "project: test\n", "utf8");

    const srv = createStudioServer({
      ...createIsolatedServerDirs(tmpDir),
      extraWorkspaces: [wsDir],
      runtimeTokenHomeDir: runtimeHome,
      persistRuntimeToken: true,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    try {
      const persisted = readRuntimeServerToken(port, runtimeHome);
      assert.ok(persisted);
      assert.equal(persisted.token, srv.authToken);
      assert.equal(persisted.port, port);

      // Static Web Studio shell has security headers and no auth wall
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
      const studioCsp = htmlRes.headers.get("content-security-policy") ?? "";
      assert.ok(
        studioCsp.includes(
          "frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net",
        ),
      );

      // Unauthenticated GET /api/health returns minimal public liveness only
      const pubHealth = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
      assert.equal(pubHealth.ok, true);
      assert.equal(pubHealth.service, "agent-studio");
      assert.equal(pubHealth.authRequired, true);
      assert.equal("authVerified" in pubHealth, false);
      assert.equal("hasActiveUi" in pubHealth, false);

      // Authenticated GET /api/health with X-Studio-Challenge returns authVerified & HMAC proof
      const authHealthRes = await fetch(`${base}/api/health`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          "X-Studio-Challenge": "chal-xyz",
        },
      });
      assert.equal(authHealthRes.status, 200);
      const authHealth = (await authHealthRes.json()) as Record<string, unknown>;
      assert.equal(authHealth.authVerified, true);
      assert.equal(authHealth.proof, computeHealthProof(srv.authToken, "chal-xyz"));
      assert.equal("hasActiveUi" in authHealth, true);

      // Every protected /api/* route rejects missing/invalid Bearer with 401 + WWW-Authenticate
      const protectedRoutes: Array<[string, string]> = [
        ["GET", "/api/state"],
        ["GET", "/api/sessions"],
        ["POST", "/api/ingest"],
        ["GET", "/api/stream"],
        ["GET", `/api/board?workspace=${encodeURIComponent(wsDir)}`],
        ["GET", `/api/mockups?workspace=${encodeURIComponent(wsDir)}`],
        ["GET", `/api/mockups/chat?id=x&workspace=${encodeURIComponent(wsDir)}`],
        ["GET", `/api/mockup?id=x&workspace=${encodeURIComponent(wsDir)}`],
        ["POST", "/api/feedback"],
      ];
      for (const [method, route] of protectedRoutes) {
        const res = await fetch(`${base}${route}`, { method });
        assert.equal(res.status, 401, `${method} ${route} should require Bearer auth`);
        assert.equal(res.headers.get("www-authenticate"), "Bearer");
        assert.equal(res.headers.get("access-control-allow-origin"), null);
      }

      // Origin, Host, Sec-Fetch-Site guards & no ACAO: *
      const evilOrigin = await fetch(`${base}/api/state`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "https://evil.example.com",
        },
      });
      assert.equal(evilOrigin.status, 403);

      const nullOrigin = await fetch(`${base}/api/state`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "null",
        },
      });
      assert.equal(nullOrigin.status, 403);

      // Unauthenticated cross-site requests (no Origin) must be rejected 403
      for (const unauthCrossPath of ["/api/state", "/api/sessions", "/api/stream", "/api/health"]) {
        const unauthCrossSite = await fetch(`${base}${unauthCrossPath}`, {
          headers: {
            "Sec-Fetch-Site": "cross-site",
          },
        });
        assert.equal(
          unauthCrossSite.status,
          403,
          `Unauthenticated ${unauthCrossPath} with Sec-Fetch-Site: cross-site must be rejected`,
        );
      }

      // Authenticated cross-site request with evil Origin must STILL be rejected 403
      const authedEvilCrossSite = await fetch(`${base}/api/state`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(authedEvilCrossSite.status, 403);

      // BUG-54: Embedded StudioPanel iframe sends Sec-Fetch-Site: cross-site with NO Origin on same-origin GETs
      const authedCrossSiteState = await fetch(`${base}/api/state`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(authedCrossSiteState.status, 200);

      const authedCrossSiteSessions = await fetch(`${base}/api/sessions`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(authedCrossSiteSessions.status, 200);

      const authedCrossSiteStreamStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/stream",
            agent: false,
            headers: {
              Authorization: `Bearer ${srv.authToken}`,
              "Sec-Fetch-Site": "cross-site",
            },
          },
          (res) => {
            const code = res.statusCode ?? 0;
            res.destroy();
            req.destroy();
            resolve(code);
          },
        );
        req.on("error", reject);
      });
      assert.equal(authedCrossSiteStreamStatus, 200);

      // BUG-54: Embedded StudioPanel iframe sends Origin: http://127.0.0.1:<port> + Sec-Fetch-Site: cross-site on same-origin POST
      const authedCrossSitePost = await fetch(`${base}/api/doctor/test-event`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: base,
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(authedCrossSitePost.status, 200);

      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/state",
            method: "GET",
            headers: {
              Authorization: `Bearer ${srv.authToken}`,
              Host: "evil.attacker.com:8767",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(rebindStatus, 403);

      // Mismatched port on loopback Host (127.0.0.1:99999 / 127.0.0.1:1) -> 403 on /api/state
      for (const badHost of ["127.0.0.1:99999", "127.0.0.1:1", "localhost:99999"]) {
        const badPortStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/api/state",
              method: "GET",
              headers: {
                Authorization: `Bearer ${srv.authToken}`,
                Host: badHost,
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
        assert.equal(badPortStatus, 403, `Host ${badHost} must be rejected on /api/state`);
      }

      // Missing Host (HTTP/1.0) or empty Host (HTTP/1.1) on /api/state -> 403
      for (const rawReqLine of [
        `GET /api/state HTTP/1.0\r\nAuthorization: Bearer ${srv.authToken}\r\n\r\n`,
        `GET /api/state HTTP/1.1\r\nHost:\r\nAuthorization: Bearer ${srv.authToken}\r\nConnection: close\r\n\r\n`,
      ]) {
        const noHostStatus = await new Promise<number>((resolve, reject) => {
          const sock = net.connect(port, "127.0.0.1", () => {
            sock.write(rawReqLine);
          });
          let rawResp = "";
          sock.setEncoding("utf8");
          sock.on("data", (chunk) => {
            rawResp += chunk;
          });
          sock.on("end", () => {
            const code = Number.parseInt(rawResp.split(" ")[1] ?? "0", 10);
            resolve(code);
          });
          sock.on("error", reject);
        });
        assert.equal(noHostStatus, 403);
      }

      const webviewOrigin = await fetch(`${base}/api/state`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "vscode-webview://ext-abc123",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(webviewOrigin.status, 200);
      assert.equal(webviewOrigin.headers.get("access-control-allow-origin"), "vscode-webview://ext-abc123");
      assert.ok((webviewOrigin.headers.get("vary") ?? "").includes("Origin"));

      const vscodeCdnOrigin = await fetch(`${base}/api/state`, {
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "https://1a2b3c-def.vscode-cdn.net",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(vscodeCdnOrigin.status, 200);
      assert.equal(
        vscodeCdnOrigin.headers.get("access-control-allow-origin"),
        "https://1a2b3c-def.vscode-cdn.net",
      );

      for (const badCdnOrigin of [
        "https://evil.sub.vscode-cdn.net",
        "http://1a2b3c.vscode-cdn.net",
        "https://1a2b3c.vscode-cdn.net:8443",
        "https://evil-vscode-cdn.net",
      ]) {
        const rejectedCdn = await fetch(`${base}/api/state`, {
          headers: {
            Authorization: `Bearer ${srv.authToken}`,
            Origin: badCdnOrigin,
          },
        });
        assert.equal(rejectedCdn.status, 403, `Origin ${badCdnOrigin} must be rejected`);
      }

      // GET /api/stream carries full frame-ancestors CSP for Electron & web webviews
      const streamCsp = await new Promise<string>((resolve, reject) => {
        const req = http.get(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/stream",
            agent: false,
            headers: { Authorization: `Bearer ${srv.authToken}` },
          },
          (res) => {
            const hdr = String(res.headers["content-security-policy"] ?? "");
            res.destroy();
            req.destroy();
            resolve(hdr);
          },
        );
        req.on("error", reject);
      });
      assert.ok(
        streamCsp.includes(
          "frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net",
        ),
      );

      const optOk = await fetch(`${base}/api/state`, {
        method: "OPTIONS",
        headers: { Origin: base },
      });
      assert.equal(optOk.status, 204);
      assert.equal(optOk.headers.get("access-control-allow-origin"), base);

      const optEvil = await fetch(`${base}/api/state`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(optEvil.status, 403);

      // POST /api/auth/verify (Bearer + JSON body + bad token rate limit)
      const verifyBearer = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      assert.equal(verifyBearer.status, 200);

      const verifyJson = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: srv.authToken }),
      });
      assert.equal(verifyJson.status, 200);

      // BUG-54: POST /api/auth/verify inside StudioPanel iframe (same-origin Origin + Sec-Fetch-Site: cross-site)
      const verifyEmbeddedBearer = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: base,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(verifyEmbeddedBearer.status, 200);

      const verifyEmbeddedJson = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: {
          Origin: base,
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: srv.authToken }),
      });
      assert.equal(verifyEmbeddedJson.status, 200);

      const verifyEvilOrigin = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(verifyEvilOrigin.status, 403);

      const verifyUnauthedCrossNoOrigin = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: srv.authToken }),
      });
      assert.equal(verifyUnauthedCrossNoOrigin.status, 403);

      for (let i = 0; i < 20; i++) {
        const failRes = await fetch(`${base}/api/auth/verify`, {
          method: "POST",
          headers: { Authorization: "Bearer wrong-token" },
        });
        assert.equal(failRes.status, 401);
      }
      const rateLimited = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      assert.equal(rateLimited.status, 429);
    } finally {
      await srv.close();
      assert.equal(readRuntimeServerToken(port, runtimeHome), null);
    }
  });

  it("3. Isolated /api/mockup-p/<capToken>/* CSP sandbox, bridge injection, asset allowlist, capToken rejection & scan containment", async () => {
    const tmpDir = await makeTempDir("as-sec-mock-");
    const runtimeHome = path.join(tmpDir, "home");
    const wsDir = path.join(tmpDir, "proj");
    const mockDir = path.join(wsDir, "docs", "mockups", "checkout");
    await fs.mkdir(path.join(wsDir, ".agent-team"), { recursive: true });
    await fs.mkdir(mockDir, { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agent-team", "team.yaml"),
      "mockupsDirs:\n  - docs/mockups\n  - ../outside-escape\n",
      "utf8",
    );
    await fs.mkdir(path.join(tmpDir, "outside-escape"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "outside-escape", "bad.html"),
      "<html><body>escaped</body></html>",
      "utf8",
    );
    await fs.writeFile(
      path.join(mockDir, "mockup.html"),
      "<!doctype html><html><body><h1 id='title'>Checkout</h1><script src='app.js'></script></body></html>",
      "utf8",
    );
    await fs.writeFile(path.join(mockDir, "app.js"), "console.log('ok');", "utf8");
    await fs.writeFile(path.join(mockDir, "FEEDBACK.md"), "# Feedback\n- secret note\n", "utf8");
    await fs.writeFile(
      path.join(mockDir, "CHAT.jsonl"),
      JSON.stringify({
        id: "m1",
        mockupId: "checkout",
        author: "human",
        text: "initial note",
        createdAt: new Date().toISOString(),
        readBy: [],
      }) + "\n",
      "utf8",
    );
    await fs.writeFile(path.join(mockDir, ".env"), "API_KEY=secret\n", "utf8");
    await fs.writeFile(path.join(mockDir, "notes.md"), "private markdown\n", "utf8");

    // scanMockupEntries ignores escaping mockupsDirs in !workspace mode
    const scanned = await scanMockupEntries({ workspaceRoots: [wsDir] });
    assert.equal(scanned.some((e) => e.file_path.includes("outside-escape")), false);
    assert.equal(scanned.some((e) => e.slug === "checkout"), true);

    // Pure capability token unit test (wrong id, tampered sig, expired TTL)
    const cap = signMockupCapabilityToken("sec-secret", "proj/checkout", 1_000, 60_000);
    assert.equal(verifyMockupCapabilityToken("sec-secret", cap, "proj/checkout", 30_000), true);
    assert.equal(verifyMockupCapabilityToken("sec-secret", cap, "proj/other", 30_000), false);
    assert.equal(verifyMockupCapabilityToken("sec-secret", cap + "x", "proj/checkout", 30_000), false);
    assert.equal(verifyMockupCapabilityToken("sec-secret", cap, "proj/checkout", 62_000), false);

    const srv = createStudioServer({
      ...createIsolatedServerDirs(tmpDir),
      extraWorkspaces: [wsDir],
      runtimeTokenHomeDir: runtimeHome,
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };
    try {
      const listData = (await (
        await fetch(`${base}/api/mockups?workspace=${encodeURIComponent(wsDir)}`, {
          headers: authHeaders,
        })
      ).json()) as { mockups: Array<{ id: string; url: string }> };
      assert.equal(listData.mockups.length, 1);
      const mock = listData.mockups[0]!;
      assert.ok(mock.url.startsWith("/api/mockup-p/"));

      const capToken = mock.url.split("/")[3]!;
      // Using capToken as Bearer token on normal API must fail with 401
      const escalate = await fetch(`${base}/api/state`, {
        headers: { Authorization: `Bearer ${capToken}` },
      });
      assert.equal(escalate.status, 401);

      // Fetching capability URL works WITHOUT Bearer even with Origin: null / Sec-Fetch-Site: cross-site
      const previewRes = await fetch(`${base}${mock.url}`, {
        headers: {
          Origin: "null",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.headers.get("x-content-type-options"), "nosniff");
      const csp = previewRes.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes("sandbox allow-scripts"));
      assert.equal(csp.includes("allow-same-origin"), false);
      assert.ok(csp.includes("connect-src 'none'"));
      assert.ok(csp.includes("form-action 'none'"));
      assert.ok(
        csp.includes(
          "frame-ancestors 'self' vscode-webview: vscode-file: https://*.vscode-cdn.net",
        ),
      );
      const html = await previewRes.text();
      assert.ok(html.includes('id="as-mockup-bridge"'));
      assert.ok(html.includes(base));

      // Sibling allowlisted static asset works with ACAO: * for opaque null modules
      const jsRes = await fetch(`${base}${mock.url}/app.js`, {
        headers: { Origin: "null" },
      });
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers.get("access-control-allow-origin"), "*");

      // Sensitive sibling files must be blocked (403)
      for (const blocked of ["FEEDBACK.md", "CHAT.jsonl", "notes.md", ".env"]) {
        const blockedRes = await fetch(`${base}${mock.url}/${blocked}`);
        assert.equal(blockedRes.status, 403, `${blocked} must be blocked from mockup preview`);
      }

      // Tampered capability token returns 403
      const tamperedUrl = mock.url.replace(capToken, `${capToken}tamper`);
      const tamperedRes = await fetch(`${base}${tamperedUrl}`);
      assert.equal(tamperedRes.status, 403);

      // Mismatched Host port on /api/mockup-p/* returns 403
      for (const badHost of ["127.0.0.1:99999", "127.0.0.1:1", "evil.example:99999"]) {
        const badPreviewStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: mock.url,
              method: "GET",
              headers: { Host: badHost },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
        assert.equal(badPreviewStatus, 403, `Host ${badHost} must return 403 on /api/mockup-p/*`);
      }

      // Missing Host (HTTP/1.0) or empty Host (HTTP/1.1) on /api/mockup-p/* -> 403
      for (const rawReqLine of [
        `GET ${mock.url} HTTP/1.0\r\n\r\n`,
        `GET ${mock.url} HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n`,
      ]) {
        const noHostPreviewStatus = await new Promise<number>((resolve, reject) => {
          const sock = net.connect(port, "127.0.0.1", () => {
            sock.write(rawReqLine);
          });
          let rawResp = "";
          sock.setEncoding("utf8");
          sock.on("data", (chunk) => {
            rawResp += chunk;
          });
          sock.on("end", () => {
            const code = Number.parseInt(rawResp.split(" ")[1] ?? "0", 10);
            resolve(code);
          });
          sock.on("error", reject);
        });
        assert.equal(noHostPreviewStatus, 403);
      }

      // Create valid human unread note via POST /api/mockups/chat, then confirm
      // GET /api/mockups/chat?markRead=1 does NOT clear unreadCount (state-changing GET removed)
      const postChatRes = await fetch(`${base}/api/mockups/chat`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          id: mock.id,
          workspace: wsDir,
          text: "follow-up human note",
        }),
      });
      assert.equal(postChatRes.status, 201);

      const beforeChat = (await (
        await fetch(
          `${base}/api/mockups/chat?id=${encodeURIComponent(mock.id)}&workspace=${encodeURIComponent(wsDir)}&markRead=1`,
          { headers: authHeaders },
        )
      ).json()) as { unreadCount: number };
      assert.equal(beforeChat.unreadCount, 1);

      const afterChat = (await (
        await fetch(
          `${base}/api/mockups/chat?id=${encodeURIComponent(mock.id)}&workspace=${encodeURIComponent(wsDir)}`,
          { headers: authHeaders },
        )
      ).json()) as { unreadCount: number };
      assert.equal(afterChat.unreadCount, 1);
    } finally {
      await srv.close();
    }
  });

  it("4. Workspace containment, feedback Zod/rate-limits, sessions limit clamp, body cap 413 & SSE MAX_SSE_CLIENTS 503", async () => {
    // Hardened isProtectedWorkspaceRoot assertions
    assert.equal(isProtectedWorkspaceRoot(os.homedir()), true);
    assert.equal(isProtectedWorkspaceRoot(path.dirname(os.homedir())), true);
    assert.equal(isProtectedWorkspaceRoot(path.join(os.homedir(), ".ssh")), true);
    assert.equal(isProtectedWorkspaceRoot("/etc"), true);
    assert.equal(isProtectedWorkspaceRoot("C:\\Windows"), true);
    if (process.env.LOCALAPPDATA) {
      assert.equal(isProtectedWorkspaceRoot(process.env.LOCALAPPDATA), true);
    }
    if (process.env.APPDATA) {
      assert.equal(isProtectedWorkspaceRoot(process.env.APPDATA), true);
    }

    const tmpDir = await makeTempDir("as-sec-dos-");
    const runtimeHome = path.join(tmpDir, "home");
    const wsDir = path.join(tmpDir, "ws");
    await fs.mkdir(path.join(wsDir, ".agent-team"), { recursive: true });
    await fs.mkdir(path.join(wsDir, "docs", "mockups", "demo"), { recursive: true });
    await fs.writeFile(path.join(wsDir, ".agent-team", "team.yaml"), "project: demo\n", "utf8");
    await fs.writeFile(
      path.join(wsDir, "docs", "mockups", "demo", "mockup.html"),
      "<html><body>demo</body></html>",
      "utf8",
    );

    const srv = createStudioServer({
      ...createIsolatedServerDirs(tmpDir),
      extraWorkspaces: [wsDir],
      runtimeTokenHomeDir: runtimeHome,
      feedbackDeps: {
        execFile: async (_file, args) => {
          if (args[0] === "issue") {
            return {
              stdout: "https://github.com/jakehesson/agent-studio/issues/1\n",
              stderr: "",
            };
          }
          return { stdout: "ok\n", stderr: "" };
        },
      },
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${srv.authToken}`,
      "Content-Type": "application/json",
    };
    const sseReqs: http.ClientRequest[] = [];
    try {
      // Protected workspace rejected with 403
      const sshRes = await fetch(
        `${base}/api/workspace/status?workspace=${encodeURIComponent(path.join(os.homedir(), ".ssh"))}`,
        { headers: { Authorization: `Bearer ${srv.authToken}` } },
      );
      assert.equal(sshRes.status, 403);

      // /api/sessions?limit= clamped 1..500 without throwing
      const sesRes = await fetch(`${base}/api/sessions?limit=999999`, {
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      assert.equal(sesRes.status, 200);

      // Feedback note > 32,768 chars -> 400
      const longNoteRes = await fetch(`${base}/api/feedback`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          id: "demo",
          workspace: wsDir,
          note: "a".repeat(32_769),
        }),
      });
      assert.equal(longNoteRes.status, 400);

      // Body > 64 KB -> 413
      const hugeBodyRes = await fetch(`${base}/api/feedback`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          id: "demo",
          workspace: wsDir,
          note: "a".repeat(70 * 1024),
        }),
      });
      assert.equal(hugeBodyRes.status, 413);

      // POST /api/feedback/github-issue rate-limits after 5 requests -> 429
      for (let i = 0; i < 5; i++) {
        const okIssue = await fetch(`${base}/api/feedback/github-issue`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            category: "bug",
            title: `Rate test ${i}`,
            description: "Valid description",
          }),
        });
        assert.equal(okIssue.status, 200);
      }
      const blockedIssue = await fetch(`${base}/api/feedback/github-issue`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          category: "bug",
          title: "Rate test 6",
          description: "Should be 429",
        }),
      });
      assert.equal(blockedIssue.status, 429);

      // SSE MAX_SSE_CLIENTS = 32 -> 33rd returns 503
      for (let i = 0; i < 32; i++) {
        const statusCode = await new Promise<number>((resolve, reject) => {
          const req = http.get(
            {
              hostname: "127.0.0.1",
              port,
              path: "/api/stream",
              agent: false,
              headers: { Authorization: `Bearer ${srv.authToken}` },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          sseReqs.push(req);
          req.on("error", reject);
        });
        assert.equal(statusCode, 200);
      }
      const overflowSse = await fetch(`${base}/api/stream`, {
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      assert.equal(overflowSse.status, 503);

      // POST /api/doctor/test-event: empty body allowed (200), malformed JSON -> 400, oversized -> 413
      const emptyTestEv = await fetch(`${base}/api/doctor/test-event`, {
        method: "POST",
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      assert.equal(emptyTestEv.status, 200);

      const badJsonTestEv = await fetch(`${base}/api/doctor/test-event`, {
        method: "POST",
        headers: authHeaders,
        body: "{not-json",
      });
      assert.equal(badJsonTestEv.status, 400);

      const arrayTestEv = await fetch(`${base}/api/doctor/test-event`, {
        method: "POST",
        headers: authHeaders,
        body: "[]",
      });
      assert.equal(arrayTestEv.status, 400);

      const hugeTestEv = await fetch(`${base}/api/doctor/test-event`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pad: "x".repeat(520 * 1024) }),
      });
      assert.equal(hugeTestEv.status, 413);
    } finally {
      for (const req of sseReqs) req.destroy();
      await srv.close();
    }
  });

  it("5. Bridge injection preserves HTML with \\u0130 before </body>, wildcard 0.0.0.0 Host/Origin validation, and nested parentPrefix fail-closed", async () => {
    const tmpDir = await makeTempDir("as-sec-wave3b-");
    const runtimeHome = path.join(tmpDir, "home");
    const wsDir = path.join(tmpDir, "ws");
    const outerDir = path.join(wsDir, "docs", "mockups", "outer");
    const innerDir = path.join(outerDir, "inner");
    await fs.mkdir(path.join(wsDir, ".agent-team"), { recursive: true });
    await fs.mkdir(innerDir, { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agent-team", "team.yaml"),
      "mockupsDirs:\n  - docs/mockups\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(outerDir, "mockup.html"),
      "<!doctype html><html><body><p>\u0130stanbul \u0130\u0130\u0130</p></body></html>",
      "utf8",
    );
    await fs.writeFile(
      path.join(innerDir, "mockup.html"),
      "<!doctype html><html><body><p>Inner</p></body></html>",
      "utf8",
    );
    await fs.writeFile(
      path.join(innerDir, "secret.js"),
      "console.log('inner-only');",
      "utf8",
    );

    const srv = createStudioServer({
      ...createIsolatedServerDirs(tmpDir),
      extraWorkspaces: [wsDir],
      runtimeTokenHomeDir: runtimeHome,
      host: "0.0.0.0",
    });
    const { port } = await srv.listen(0, "0.0.0.0");
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };
    try {
      const listData = (await (
        await fetch(`${base}/api/mockups?workspace=${encodeURIComponent(wsDir)}`, {
          headers: authHeaders,
        })
      ).json()) as { mockups: Array<{ id: string; slug: string; url: string }> };
      const outerMock = listData.mockups.find((m) => m.slug === "outer");
      const innerMock = listData.mockups.find((m) => m.slug === "inner");
      assert.ok(outerMock && innerMock);

      // \u0130 before </body> must not corrupt closing </body> tag during bridge injection
      const outerRes = await fetch(`${base}${outerMock.url}`);
      assert.equal(outerRes.status, 200);
      const outerHtml = await outerRes.text();
      assert.ok(outerHtml.includes('id="as-mockup-bridge"'));
      assert.ok(outerHtml.includes("</script>\n</body></html>"));
      assert.equal(outerHtml.includes("<script id=\"as-mockup-bridge\""), true);

      // Nested parentPrefix fail-closed: outer capToken must NOT fetch inner/secret.js (403)
      const outerCap = outerMock.url.split("/")[3]!;
      const innerCap = innerMock.url.split("/")[3]!;
      const innerAssetPath = innerMock.url.replace(innerCap, outerCap) + "/secret.js";
      const leakedInnerAsset = await fetch(`${base}${innerAssetPath}`);
      assert.equal(leakedInnerAsset.status, 403);
      const innerParentPrefix = innerMock.id.slice(0, innerMock.id.lastIndexOf("/") + 1);
      const leakedParentPrefix = await fetch(
        `${base}/api/mockup-p/${outerCap}/${innerParentPrefix}secret.js`,
      );
      assert.equal(leakedParentPrefix.status, 403);

      // Wildcard 0.0.0.0 bind: reject bogus port & unproxied arbitrary Host self-auth, allow matching port & TLS reverse-proxy
      const rawReq = (headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/api/state",
              method: "GET",
              headers: {
                Authorization: `Bearer ${srv.authToken}`,
                ...headers,
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });

      assert.equal(await rawReq({ Host: "evil.example:99999" }), 403);
      assert.equal(
        await rawReq({ Host: "evil.example", Origin: "http://evil.example" }),
        403,
      );
      assert.equal(
        await rawReq({
          Host: "myhost.ts.net",
          "X-Forwarded-Proto": "https",
          Origin: "https://myhost.ts.net",
        }),
        200,
      );
      assert.equal(await rawReq({ Host: `127.0.0.1:${port}` }), 200);
    } finally {
      await srv.close();
    }
  });

  it("6. BUG-53: POST /api/shutdown enforces Bearer auth, Origin/OPTIONS guards, loopback-only bindHost, and clean graceful shutdown", async () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("::"), false);
    assert.equal(isLoopbackHost("192.168.1.25"), false);

    // Non-loopback bind (0.0.0.0) rejects POST /api/shutdown with 403 even with valid Bearer token
    const lanTmpDir = await makeTempDir("as-sec-shutdown-lan-");
    const lanRuntimeHome = path.join(lanTmpDir, "home");
    const lanSrv = createStudioServer({
      ...createIsolatedServerDirs(lanTmpDir),
      runtimeTokenHomeDir: lanRuntimeHome,
      host: "0.0.0.0",
    });
    const { port: lanPort } = await lanSrv.listen(0, "0.0.0.0");
    try {
      const lanRes = await fetch(`http://127.0.0.1:${lanPort}/api/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${lanSrv.authToken}`,
        },
      });
      assert.equal(lanRes.status, 403);
      const lanBody = (await lanRes.json()) as { ok: boolean; error: string };
      assert.equal(lanBody.ok, false);
      assert.match(lanBody.error, /loopback/i);
    } finally {
      await lanSrv.close();
    }

    // Loopback bind enforces auth, Origin, strict OPTIONS, and triggers onShutdownRequested cleanly
    const tmpDir = await makeTempDir("as-sec-shutdown-lo-");
    const runtimeHome = path.join(tmpDir, "home");
    let shutdownCallbackCount = 0;
    let resolveShutdown!: () => void;
    const shutdownDone = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });

    const srv = createStudioServer({
      ...createIsolatedServerDirs(tmpDir),
      runtimeTokenHomeDir: runtimeHome,
      persistRuntimeToken: true,
      onShutdownRequested: () => {
        shutdownCallbackCount += 1;
        void srv.close().finally(() => resolveShutdown());
      },
    });
    const { port } = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    try {
      assert.ok(readRuntimeServerToken(port, runtimeHome));

      // Unauthenticated -> 401
      const noAuthRes = await fetch(`${base}/api/shutdown`, { method: "POST" });
      assert.equal(noAuthRes.status, 401);
      assert.equal(noAuthRes.headers.get("www-authenticate"), "Bearer");

      // Evil Origin -> 403
      const evilOriginRes = await fetch(`${base}/api/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
          Origin: "https://evil.example.com",
        },
      });
      assert.equal(evilOriginRes.status, 403);

      // OPTIONS /api/shutdown is never wildcarded
      const optOk = await fetch(`${base}/api/shutdown`, {
        method: "OPTIONS",
        headers: { Origin: base },
      });
      assert.equal(optOk.status, 204);
      assert.equal(optOk.headers.get("access-control-allow-origin"), base);
      assert.notEqual(optOk.headers.get("access-control-allow-origin"), "*");

      const optEvil = await fetch(`${base}/api/shutdown`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      });
      assert.equal(optEvil.status, 403);

      // Authenticated loopback -> 200 { ok: true, shuttingDown: true } and triggers graceful close
      const okRes = await fetch(`${base}/api/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.authToken}`,
        },
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { ok: true, shuttingDown: true });

      await Promise.race([
        shutdownDone,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for shutdown callback")), 3000),
        ),
      ]);
      assert.equal(shutdownCallbackCount, 1);
      assert.equal(readRuntimeServerToken(port, runtimeHome), null);
    } finally {
      await srv.close();
    }
  });

  it("7. BUG-55: Antigravity worktree carve-out in isProtectedWorkspaceRoot, isSafeScanRoot, createMockupStub & POST /api/prompts", async () => {
    const tmpDir = await makeTempDir("as-sec-wt-");
    const fakeHome = path.join(tmpDir, "home");
    const geminiRoot = path.join(fakeHome, ".gemini");
    const configDir = path.join(geminiRoot, "config");
    const brainDir = path.join(geminiRoot, "brain");
    const agyDir = path.join(geminiRoot, "antigravity");
    const agyBrainDir = path.join(agyDir, "brain");
    const worktreesDir = path.join(agyDir, "worktrees");
    const repoDir = path.join(worktreesDir, "AgentVisualizer");
    const worktreeDir = path.join(repoDir, "ui_ux_pro_max_redesign");
    const worktreeSubdir = path.join(worktreeDir, "packages", "web");
    const sshDir = path.join(fakeHome, ".ssh");
    const awsDir = path.join(fakeHome, ".aws");
    const gnupgDir = path.join(fakeHome, ".gnupg");

    await fs.mkdir(worktreeSubdir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(brainDir, { recursive: true });
    await fs.mkdir(agyBrainDir, { recursive: true });
    await fs.mkdir(sshDir, { recursive: true });
    await fs.mkdir(awsDir, { recursive: true });
    await fs.mkdir(gnupgDir, { recursive: true });

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      // Allowed: valid Antigravity worktree (>= 2 segments under worktrees/) and subdirs
      assert.equal(isProtectedWorkspaceRoot(worktreeDir), false);
      assert.equal(isProtectedWorkspaceRoot(worktreeSubdir), false);
      assert.equal(
        isProtectedWorkspaceRoot(
          path.join(
            os.homedir(),
            ".gemini",
            "antigravity",
            "worktrees",
            "AgentVisualizer",
            "ui_ux_pro_max_redesign",
          ),
        ),
        false,
      );

      // Windows case-insensitive drive letters & mixed separators
      if (process.platform === "win32") {
        const driveFlipped =
          worktreeDir[0] === worktreeDir[0]!.toLowerCase()
            ? worktreeDir[0]!.toUpperCase() + worktreeDir.slice(1)
            : worktreeDir[0]!.toLowerCase() + worktreeDir.slice(1);
        assert.equal(isProtectedWorkspaceRoot(driveFlipped.replace(/\\/g, "/")), false);
      }

      // Blocked: ~/.gemini and non-worktree / shallow paths
      assert.equal(isProtectedWorkspaceRoot(geminiRoot), true);
      assert.equal(isProtectedWorkspaceRoot(configDir), true);
      assert.equal(isProtectedWorkspaceRoot(brainDir), true);
      assert.equal(isProtectedWorkspaceRoot(agyDir), true);
      assert.equal(isProtectedWorkspaceRoot(agyBrainDir), true);
      assert.equal(isProtectedWorkspaceRoot(worktreesDir), true);
      assert.equal(isProtectedWorkspaceRoot(repoDir), true);

      // Blocked: sensitive subdirs directly and nested inside worktree
      assert.equal(isProtectedWorkspaceRoot(sshDir), true);
      assert.equal(isProtectedWorkspaceRoot(awsDir), true);
      assert.equal(isProtectedWorkspaceRoot(gnupgDir), true);
      assert.equal(isProtectedWorkspaceRoot(path.join(sshDir, "keys")), true);
      assert.equal(isProtectedWorkspaceRoot(path.join(worktreeDir, ".ssh")), true);
      assert.equal(isProtectedWorkspaceRoot(path.join(worktreeDir, "sub", ".aws")), true);
      assert.equal(isProtectedWorkspaceRoot(path.join(worktreeDir, ".gnupg")), true);
      assert.equal(isProtectedWorkspaceRoot(path.join(worktreeDir, ".gemini")), true);

      // Blocked: path traversal (..) escaping worktree
      assert.equal(
        isProtectedWorkspaceRoot(path.join(worktreeDir, "..", "..", "..", "config")),
        true,
      );
      assert.equal(isProtectedWorkspaceRoot(path.join(worktreeDir, "..")), true);
      assert.equal(
        isProtectedWorkspaceRoot(`${worktreeDir}/../../../config`),
        true,
      );

      // Blocked: symlink inside worktree resolving to ~/.gemini/config or ~/.ssh
      const escapeConfig = path.join(worktreeDir, "escape-config");
      const escapeSsh = path.join(worktreeDir, "escape-ssh");
      let symlinksReady = false;
      try {
        await fs.symlink(
          configDir,
          escapeConfig,
          process.platform === "win32" ? "junction" : "dir",
        );
        await fs.symlink(
          sshDir,
          escapeSsh,
          process.platform === "win32" ? "junction" : "dir",
        );
        symlinksReady = true;
      } catch {
        symlinksReady = false;
      }
      if (symlinksReady) {
        assert.equal(isProtectedWorkspaceRoot(escapeConfig), true);
        assert.equal(isProtectedWorkspaceRoot(path.join(escapeConfig, "nested")), true);
        assert.equal(isProtectedWorkspaceRoot(escapeSsh), true);
      }

      // Initialize worktree as an Agent Studio workspace and verify gallery scan, stub creation & POST /api/prompts
      await fs.mkdir(path.join(worktreeDir, ".agent-team"), { recursive: true });
      await fs.writeFile(
        path.join(worktreeDir, ".agent-team", "team.yaml"),
        "schemaVersion: 1\nproject:\n  id: agent-visualizer\n  title: Agent Visualizer\n",
        "utf8",
      );
      await fs.mkdir(path.join(worktreeDir, "docs", "mockups", "wt-demo"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(worktreeDir, "docs", "mockups", "wt-demo", "mockup.html"),
        "<html><body>wt demo</body></html>",
        "utf8",
      );

      // isSafeScanRoot via scanMockupEntries
      const scannedWt = await scanMockupEntries({ workspace: worktreeDir });
      assert.equal(scannedWt.some((m) => m.slug === "wt-demo"), true);
      const scannedConfig = await scanMockupEntries({ workspace: configDir });
      assert.equal(scannedConfig.length, 0);

      // createMockupStub
      const stubRes = await createMockupStub(worktreeDir, {
        slug: "wt-stub",
        title: "Worktree Stub",
      });
      assert.equal(stubRes.created, true);
      assert.equal(stubRes.slug, "wt-stub");
      await assert.rejects(
        () => createMockupStub(repoDir, { slug: "bad-depth" }),
        /Unsafe workspace root/i,
      );

      // POST /api/prompts via isAuthorizedWorkspaceRoot
      const srv = createStudioServer({
        ...createIsolatedServerDirs(tmpDir),
        runtimeTokenHomeDir: path.join(tmpDir, "rt-home"),
      });
      const { port } = await srv.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = {
        Authorization: `Bearer ${srv.authToken}`,
        "Content-Type": "application/json",
      };
      try {
        const okPrompt = await fetch(`${base}/api/prompts`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            title: "Worktree review",
            questions: [{ header: "Confirm", question: "Proceed?", type: "text" }],
            workspacePath: worktreeDir,
          }),
        });
        assert.equal(okPrompt.status, 201);

        for (const blockedPath of [configDir, repoDir, worktreesDir]) {
          const blockedPrompt = await fetch(`${base}/api/prompts`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              title: "Blocked review",
              questions: [{ header: "Confirm", question: "Proceed?", type: "text" }],
              workspacePath: blockedPath,
            }),
          });
          assert.equal(blockedPrompt.status, 403);
        }
      } finally {
        await srv.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("8. BUG-56: discoverMockups & /api/mockups preserve workspace-scoped worktree mockups when manifest project.id differs from registered project slug", async () => {
    const tmpDir = await makeTempDir("as-sec-wt-proj-");
    const fakeHome = path.join(tmpDir, "home");
    const studioHome = path.join(tmpDir, "studio-home");
    const worktreeDir = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "worktrees",
      "AgentVisualizer",
      "ui_ux_pro_max_redesign",
    );
    await fs.mkdir(path.join(worktreeDir, ".agent-team"), { recursive: true });
    await fs.mkdir(
      path.join(worktreeDir, "docs", "mockups", "redesign-00-design-system"),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(worktreeDir, ".agent-team", "team.yaml"),
      [
        "schemaVersion: 1",
        "project:",
        "  id: agent-studio",
        "  title: Agent Studio",
        "  mockupsDirs:",
        "    - docs/mockups",
        "roster:",
        "  - id: orchestrator",
        "    name: Orchestrator",
        "    roleType: orchestrator",
        "    boardRole: orchestrator",
        "    promptFile: prompts/orchestrator.md",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(
        worktreeDir,
        "docs",
        "mockups",
        "redesign-00-design-system",
        "mockup.html",
      ),
      "<html><body>design system</body></html>",
      "utf8",
    );

    const mainRepoDir = path.join(tmpDir, "main-agent-studio");
    await fs.mkdir(path.join(mainRepoDir, ".agent-team"), { recursive: true });
    await fs.mkdir(
      path.join(mainRepoDir, "docs", "mockups", "main-only-mockup"),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(mainRepoDir, ".agent-team", "team.yaml"),
      [
        "schemaVersion: 1",
        "project:",
        "  id: agent-studio",
        "  title: Agent Studio",
        "  mockupsDirs:",
        "    - docs/mockups",
        "roster:",
        "  - id: orchestrator",
        "    name: Orchestrator",
        "    roleType: orchestrator",
        "    boardRole: orchestrator",
        "    promptFile: prompts/orchestrator.md",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(mainRepoDir, "docs", "mockups", "main-only-mockup", "mockup.html"),
      "<html><body>main repo</body></html>",
      "utf8",
    );

    const prevHome = process.env.HOME;
    const prevStudioHome = process.env.AGENT_STUDIO_HOME;
    process.env.HOME = fakeHome;
    process.env.AGENT_STUDIO_HOME = studioHome;
    try {
      registerProject({
        id: "agent-studio",
        title: "Agent Studio",
        root: mainRepoDir,
      });
      registerProject({
        id: "agent-studio-ui-ux-pro-max-redesign",
        title: "Agent Studio (worktree: ui_ux_pro_max_redesign)",
        root: worktreeDir,
      });

      // With workspace + mismatched manifest project.id ("agent-studio"), worktree mockups are preserved
      const wsResult = await discoverMockups({
        workspace: worktreeDir,
        project: "agent-studio",
      });
      assert.equal(
        wsResult.mockups.some((m) => m.slug === "redesign-00-design-system"),
        true,
      );
      assert.equal(wsResult.selected?.slug, "redesign-00-design-system");

      // Without workspace, strict project filtering remains unchanged
      const strictMiss = await discoverMockups({ project: "other" });
      assert.equal(strictMiss.mockups.length, 0);
      const strictHit = await discoverMockups({
        project: "agent-studio-ui-ux-pro-max-redesign",
      });
      assert.equal(
        strictHit.mockups.some((m) => m.slug === "redesign-00-design-system"),
        true,
      );

      // End-to-end HTTP /api/mockups, /api/prompts, and /api/mockups/chat with ?project=agent-studio&workspace=<worktree>
      const srv = createStudioServer({
        ...createIsolatedServerDirs(tmpDir),
        runtimeTokenHomeDir: path.join(tmpDir, "rt-home"),
      });
      const { port } = await srv.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = {
        Authorization: `Bearer ${srv.authToken}`,
        "Content-Type": "application/json",
      };
      try {
        const promptRes = await fetch(`${base}/api/prompts`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            title: "Review design system",
            questions: [{ header: "Confirm", question: "Approve?", type: "text" }],
            workspacePath: worktreeDir,
            projectId: "agent-studio-ui-ux-pro-max-redesign",
            mockupId: "redesign-00-design-system",
          }),
        });
        assert.equal(promptRes.status, 201);

        const mockupsRes = await fetch(
          `${base}/api/mockups?project=agent-studio&workspace=${encodeURIComponent(worktreeDir)}`,
          { headers: { Authorization: `Bearer ${srv.authToken}` } },
        );
        assert.equal(mockupsRes.status, 200);
        const mockupsBody = (await mockupsRes.json()) as {
          mockups: Array<{ slug: string }>;
          selected?: { slug: string; active_prompt?: { title: string } | null } | null;
        };
        assert.equal(
          mockupsBody.mockups.some((m) => m.slug === "redesign-00-design-system"),
          true,
        );
        assert.equal(
          mockupsBody.mockups.some((m) => m.slug === "main-only-mockup"),
          false,
        );
        assert.equal(mockupsBody.selected?.slug, "redesign-00-design-system");
        assert.equal(mockupsBody.selected?.active_prompt?.title, "Review design system");

        const chatRes = await fetch(
          `${base}/api/mockups/chat?id=redesign-00-design-system&project=agent-studio&workspace=${encodeURIComponent(worktreeDir)}`,
          { headers: { Authorization: `Bearer ${srv.authToken}` } },
        );
        assert.equal(chatRes.status, 200);
        const chatBody = (await chatRes.json()) as {
          ok: boolean;
          activePrompt?: { title: string } | null;
        };
        assert.equal(chatBody.ok, true);
        assert.equal(chatBody.activePrompt?.title, "Review design system");

        // POST /api/mockups/chat auto-resolves pending prompt on worktree even with project="agent-studio"
        const postChatRes = await fetch(`${base}/api/mockups/chat`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            id: "redesign-00-design-system",
            workspace: worktreeDir,
            project: "agent-studio",
            text: "Looks great, approved!",
          }),
        });
        assert.equal(postChatRes.status, 201);
        const postChatBody = (await postChatRes.json()) as {
          ok: boolean;
          delivery?: string;
        };
        assert.equal(postChatBody.ok, true);
        assert.equal(postChatBody.delivery, "answered_prompt");
      } finally {
        await srv.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = prevStudioHome;
    }
  });

  it("9. BUG-60: Windows 8.3 short paths match canonical long paths across isProtectedWorkspaceRoot, discoverMockups & /api/mockups without weakening guards", async () => {
    if (process.platform !== "win32") return;

    // 8.3 short name of protected C:\Program Files must still be blocked
    assert.equal(isProtectedWorkspaceRoot("C:\\PROGRA~1"), true);

    const longBase = await makeTempDir("as-sec-83-runneradmin long dir ");
    let shortBase = longBase;
    try {
      shortBase = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TARGET_DIR).ShortPath",
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, TARGET_DIR: longBase },
        },
      ).trim();
    } catch {
      return;
    }
    if (!shortBase || shortBase.toLowerCase() === longBase.toLowerCase()) {
      return;
    }

    const longFakeHome = path.join(longBase, "home");
    const shortFakeHome = path.join(shortBase, "home");
    const longWt = path.join(
      longFakeHome,
      ".gemini",
      "antigravity",
      "worktrees",
      "AgentVisualizer",
      "wt-83",
    );
    const shortWt = path.join(
      shortFakeHome,
      ".gemini",
      "antigravity",
      "worktrees",
      "AgentVisualizer",
      "wt-83",
    );
    const longWs = path.join(longBase, "proj-short");
    const shortWs = path.join(shortBase, "proj-short");
    const studioHome = path.join(longBase, "studio-home");

    await fs.mkdir(path.join(longWt, ".agent-team"), { recursive: true });
    await fs.mkdir(path.join(longWt, "docs", "mockups", "wt-demo"), { recursive: true });
    await fs.writeFile(
      path.join(longWt, "docs", "mockups", "wt-demo", "mockup.html"),
      "<html><body>wt</body></html>",
      "utf8",
    );
    await fs.mkdir(path.join(longFakeHome, ".gemini", "config"), { recursive: true });
    await fs.mkdir(path.join(longWs, ".agent-team"), { recursive: true });
    await fs.mkdir(path.join(longWs, "docs", "mockups", "demo-83"), { recursive: true });
    await fs.writeFile(
      path.join(longWs, "docs", "mockups", "demo-83", "mockup.html"),
      "<html><body>demo83</body></html>",
      "utf8",
    );
    const validTeamYaml = [
      "schemaVersion: 1",
      "project:",
      "  id: demo-83",
      "  title: Demo 83",
      "  mockupsDirs:",
      "    - docs/mockups",
      "roster:",
      "  - id: orchestrator",
      "    name: Orchestrator",
      "    roleType: orchestrator",
      "    boardRole: orchestrator",
      "    promptFile: prompts/orchestrator.md",
    ].join("\n") + "\n";
    await fs.writeFile(path.join(longWt, ".agent-team", "team.yaml"), validTeamYaml, "utf8");
    await fs.writeFile(path.join(longWs, ".agent-team", "team.yaml"), validTeamYaml, "utf8");

    const prevHome = process.env.HOME;
    const prevTemp = process.env.TEMP;
    const prevTmp = process.env.TMP;
    const prevStudioHome = process.env.AGENT_STUDIO_HOME;
    // Simulate CI runner where TEMP/TMP/HOME use 8.3 short path while fs.promises.realpath returns long path
    process.env.HOME = shortFakeHome;
    process.env.TEMP = shortBase;
    process.env.TMP = shortBase;
    process.env.AGENT_STUDIO_HOME = studioHome;
    try {
      assert.equal(isProtectedWorkspaceRoot(longWs), false);
      assert.equal(isProtectedWorkspaceRoot(shortWs), false);
      assert.equal(isProtectedWorkspaceRoot(longWt), false);
      assert.equal(isProtectedWorkspaceRoot(shortWt), false);
      assert.equal(
        isProtectedWorkspaceRoot(path.join(longFakeHome, ".gemini", "config")),
        true,
      );
      assert.equal(
        isProtectedWorkspaceRoot(path.join(shortFakeHome, ".gemini", "config")),
        true,
      );

      registerProject({
        id: "demo-83-short",
        title: "Demo 83",
        root: shortWs,
      });

      const fromLong = await discoverMockups({ workspace: longWs });
      assert.equal(fromLong.mockups.some((m) => m.slug === "demo-83"), true);

      const fromShort = await discoverMockups({ workspace: shortWs });
      assert.equal(fromShort.mockups.some((m) => m.slug === "demo-83"), true);

      const fromShortWt = await discoverMockups({ workspace: shortWt });
      assert.equal(fromShortWt.mockups.some((m) => m.slug === "wt-demo"), true);

      const srv = createStudioServer({
        ...createIsolatedServerDirs(longBase),
        runtimeTokenHomeDir: path.join(longBase, "rt-home"),
      });
      const { port } = await srv.listen(0, "127.0.0.1");
      try {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/mockups?workspace=${encodeURIComponent(longWs)}`,
          { headers: { Authorization: `Bearer ${srv.authToken}` } },
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as { mockups: Array<{ slug: string }> };
        assert.equal(body.mockups.some((m) => m.slug === "demo-83"), true);
      } finally {
        await srv.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
      if (prevStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME;
      else process.env.AGENT_STUDIO_HOME = prevStudioHome;
    }
  });
});
