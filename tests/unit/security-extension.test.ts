import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type * as CliShimModule from "../../extension/src/cliShim.js";
import type * as FileLinkBridgeModule from "../../extension/src/fileLinkBridge.js";
import type * as McpProviderModule from "../../extension/src/mcpProvider.js";
import type * as ScopingModule from "../../extension/src/scoping.js";
import type * as ServerManagerModule from "../../extension/src/serverManager.js";
import type * as WebviewProviderModule from "../../extension/src/webviewProvider.js";

const REPO_ROOT = path.resolve(process.cwd());
const EXT_ROOT = path.join(REPO_ROOT, "extension");

function transpileTsFile(
  filePath: string,
  customRequire: (id: string) => unknown,
): Record<string, unknown> {
  const source = fs.readFileSync(filePath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, customRequire);
  return mod.exports;
}

function createVscodeSecurityMock(opts?: {
  workspaceRoot?: string;
  isTrusted?: boolean;
  configValues?: Record<string, unknown>;
  secrets?: Map<string, string>;
  warningReply?: string;
}) {
  const executedCommands: Array<{ command: string; args: unknown[] }> = [];
  const warningMessages: Array<{
    message: string;
    options?: unknown;
    items: unknown[];
  }> = [];
  const createdPanels: Array<{
    webview: {
      html: string;
      postedMessages: unknown[];
      postMessage(msg: unknown): Promise<boolean>;
      onDidReceiveMessage(cb: (msg: unknown) => void): { dispose(): void };
      emitMessage(msg: unknown): Promise<void>;
    };
    dispose(): void;
  }> = [];
  const trustListeners: Array<() => void> = [];
  const registeredMcpProviders: Array<{ id: string; provider: unknown }> = [];

  let isTrusted = opts?.isTrusted ?? true;
  let warningReply = opts?.warningReply;
  const configValues = new Map<string, unknown>(
    Object.entries(opts?.configValues ?? {}),
  );
  const secretsMap = opts?.secrets ?? new Map<string, string>();
  const wsRoot = opts?.workspaceRoot;

  class MockEventEmitter<T> {
    private readonly listeners = new Set<(e: T) => void>();
    public readonly event = (cb: (e: T) => void) => {
      this.listeners.add(cb);
      return { dispose: () => this.listeners.delete(cb) };
    };
    fire(val?: T): void {
      for (const cb of [...this.listeners]) {
        cb(val as T);
      }
    }
    dispose(): void {
      this.listeners.clear();
    }
  }

  class MockDisposable {
    constructor(private readonly fn: () => void) {}
    dispose(): void {
      this.fn();
    }
  }

  class MockMcpStdioServerDefinition {
    constructor(
      public readonly label: string,
      public readonly command: string,
      public readonly args?: string[],
      public readonly env?: Record<string, string | number | null>,
      public readonly version?: string,
    ) {}
  }

  const vscodeMock = {
    EventEmitter: MockEventEmitter,
    Disposable: MockDisposable,
    McpStdioServerDefinition: MockMcpStdioServerDefinition,
    ViewColumn: { One: 1, Beside: 2 },
    Uri: {
      parse: (v: string) => ({ toString: () => v }),
      file: (v: string) => ({ fsPath: v, toString: () => `file://${v}` }),
    },
    workspace: {
      get isTrusted(): boolean {
        return isTrusted;
      },
      get workspaceFolders() {
        return wsRoot
          ? [{ uri: { fsPath: wsRoot }, name: path.basename(wsRoot) }]
          : [];
      },
      onDidGrantWorkspaceTrust: (cb: () => void) => {
        trustListeners.push(cb);
        return { dispose() {} };
      },
      getConfiguration: () => ({
        get: <T>(key: string, defaultVal?: T): T | undefined => {
          return configValues.has(key)
            ? (configValues.get(key) as T)
            : defaultVal;
        },
      }),
    },
    env: {
      appName: "Visual Studio Code",
      asExternalUri: async (uri: { toString(skip?: boolean): string }) => uri,
      openExternal: async () => true,
      clipboard: { writeText: async () => undefined },
    },
    extensions: {
      getExtension: () => ({ packageJSON: { version: "0.29.0" } }),
    },
    commands: {
      getCommands: async () => [],
      executeCommand: async (command: string, ...args: unknown[]) => {
        executedCommands.push({ command, args });
        return true;
      },
    },
    lm: {
      registerMcpServerDefinitionProvider: (id: string, provider: unknown) => {
        registeredMcpProviders.push({ id, provider });
        return new MockDisposable(() => undefined);
      },
    },
    window: {
      showWarningMessage: async (message: string, ...rest: unknown[]) => {
        const hasOpts =
          rest[0] && typeof rest[0] === "object" && !Array.isArray(rest[0]);
        warningMessages.push({
          message,
          options: hasOpts ? rest[0] : undefined,
          items: hasOpts ? rest.slice(1) : rest,
        });
        return warningReply;
      },
      showInformationMessage: async () => undefined,
      createWebviewPanel: () => {
        let msgHandler: ((msg: unknown) => unknown) | undefined;
        let disposeHandler: (() => void) | undefined;
        const postedMessages: unknown[] = [];
        const panel = {
          webview: {
            html: "",
            postedMessages,
            postMessage: async (msg: unknown) => {
              postedMessages.push(msg);
              return true;
            },
            onDidReceiveMessage: (cb: (msg: unknown) => unknown) => {
              msgHandler = cb;
              return { dispose() {} };
            },
            emitMessage: async (msg: unknown) => {
              if (msgHandler) await msgHandler(msg);
            },
          },
          reveal: () => undefined,
          onDidDispose: (cb: () => void) => {
            disposeHandler = cb;
            return { dispose() {} };
          },
          dispose: () => {
            disposeHandler?.();
          },
        };
        createdPanels.push(panel);
        return panel;
      },
    },
  };

  const secretStorage = {
    get: async (key: string) => secretsMap.get(key),
    store: async (key: string, val: string) => {
      secretsMap.set(key, val);
    },
    delete: async (key: string) => {
      secretsMap.delete(key);
    },
  };

  return {
    vscodeMock,
    secretStorage,
    executedCommands,
    warningMessages,
    createdPanels,
    registeredMcpProviders,
    setTrusted: (val: boolean) => {
      isTrusted = val;
    },
    grantTrust: () => {
      isTrusted = true;
      for (const cb of trustListeners) cb();
    },
    setWarningReply: (reply: string | undefined) => {
      warningReply = reply;
    },
    setConfig: (key: string, val: unknown) => {
      configValues.set(key, val);
    },
  };
}

function loadExtensionModules(vscodeMock: unknown) {
  const scopingPath = path.join(EXT_ROOT, "src", "scoping.ts");
  const cliShimPath = path.join(EXT_ROOT, "src", "cliShim.ts");
  const fileLinkPath = path.join(EXT_ROOT, "src", "fileLinkBridge.ts");
  const feedbackPath = path.join(EXT_ROOT, "src", "feedback.ts");
  const serverManagerPath = path.join(EXT_ROOT, "src", "serverManager.ts");
  const mcpProviderPath = path.join(EXT_ROOT, "src", "mcpProvider.ts");
  const webviewProviderPath = path.join(EXT_ROOT, "src", "webviewProvider.ts");

  const scoping = transpileTsFile(scopingPath, createRequire(scopingPath)) as unknown as typeof ScopingModule;
  const cliShim = transpileTsFile(cliShimPath, createRequire(cliShimPath)) as unknown as typeof CliShimModule;
  const fileLink = transpileTsFile(fileLinkPath, createRequire(fileLinkPath)) as unknown as typeof FileLinkBridgeModule;
  const feedback = transpileTsFile(feedbackPath, (id) => {
    if (id === "vscode") return vscodeMock;
    return createRequire(feedbackPath)(id);
  });
  const serverManager = transpileTsFile(serverManagerPath, (id) => {
    if (id === "vscode") return vscodeMock;
    if (id === "./scoping") return scoping;
    if (id === "./cliShim") return cliShim;
    return createRequire(serverManagerPath)(id);
  }) as unknown as typeof ServerManagerModule;
  const mcpProvider = transpileTsFile(mcpProviderPath, (id) => {
    if (id === "vscode") return vscodeMock;
    return createRequire(mcpProviderPath)(id);
  }) as unknown as typeof McpProviderModule;
  const webviewProvider = transpileTsFile(webviewProviderPath, (id) => {
    if (id === "vscode") return vscodeMock;
    if (id === "./scoping") return scoping;
    if (id === "./fileLinkBridge") return fileLink;
    if (id === "./feedback") return feedback;
    return createRequire(webviewProviderPath)(id);
  }) as unknown as typeof WebviewProviderModule;

  return { cliShim, fileLink, serverManager, mcpProvider, webviewProvider };
}

function createOutputChannel() {
  const lines: string[] = [];
  return {
    output: {
      append() {},
      appendLine(line: string) {
        lines.push(line);
      },
    } as unknown as import("vscode").OutputChannel,
    lines,
  };
}

describe("S1-132 Extension Security Hardening", () => {
  it("declares limited untrustedWorkspaces capability and application/restricted setting scopes in extension/package.json", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(EXT_ROOT, "package.json"), "utf8"),
    ) as {
      capabilities?: {
        untrustedWorkspaces?: { supported?: string; description?: string };
      };
      contributes?: {
        configuration?: {
          properties?: Record<
            string,
            {
              type?: string;
              default?: unknown;
              scope?: string;
              restricted?: boolean;
            }
          >;
        };
      };
    };

    assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, "limited");
    assert.ok(
      typeof pkg.capabilities?.untrustedWorkspaces?.description === "string" &&
        pkg.capabilities.untrustedWorkspaces.description.length > 20,
    );

    const props = pkg.contributes?.configuration?.properties ?? {};
    assert.equal(props["agentStudio.host"]?.scope, "application");
    assert.equal(props["agentStudio.externalUrl"]?.scope, "application");
    assert.equal(props["agentStudio.inheritGithubToken"]?.type, "boolean");
    assert.equal(props["agentStudio.inheritGithubToken"]?.default, false);
    assert.equal(props["agentStudio.inheritGithubToken"]?.scope, "application");
    assert.equal(props["agentStudio.port"]?.restricted, true);
    assert.equal(props["agentStudio.autoStart"]?.restricted, true);
    assert.equal(props["agentStudio.mcpAutoRegister"]?.restricted, true);
  });

  it("gates ServerManager, runCli, and registerMcpProvider on vscode.workspace.isTrusted", async () => {
    const mock = createVscodeSecurityMock({ isTrusted: false });
    const { serverManager, mcpProvider } = loadExtensionModules(mock.vscodeMock);
    const { output, lines } = createOutputChannel();

    const mgr = new serverManager.ServerManager(EXT_ROOT, output);
    try {
      assert.equal(mgr.isWorkspaceTrusted(), false);
      const status = await mgr.ensureRunning(true);
      assert.equal(status.online, false);
      assert.equal(status.mode, "offline");

      await assert.rejects(
        () => mgr.runCli(["doctor"]),
        /not trusted/i,
      );

      const mcpDisp = mcpProvider.registerMcpProvider(mgr, output);
      mcpDisp.dispose();
      assert.equal(mock.registeredMcpProviders.length, 0);
      assert.ok(lines.some((l) => /untrusted/i.test(l)));

      // Verify extension.ts subscribes to onDidGrantWorkspaceTrust
      const extSrc = fs.readFileSync(
        path.join(EXT_ROOT, "src", "extension.ts"),
        "utf8",
      );
      assert.match(extSrc, /onDidGrantWorkspaceTrust/);
    } finally {
      mgr.dispose();
    }
  });

  it("validates externalUrl & bind host and strips sensitive env vars unless inheritGithubToken is enabled", () => {
    const mock = createVscodeSecurityMock({
      configValues: {
        externalUrl: "http://evil.example.com:8767",
        host: "127.0.0.1 --evil",
      },
    });
    const { serverManager } = loadExtensionModules(mock.vscodeMock);
    const { output } = createOutputChannel();

    // Pure URL/host validation
    assert.equal(serverManager.validateExternalUrl("https://my-host.ts.net:8767").ok, true);
    assert.equal(serverManager.validateExternalUrl("http://127.0.0.1:8767").ok, true);
    assert.equal(serverManager.validateExternalUrl("http://localhost:8767").ok, true);
    assert.equal(serverManager.validateExternalUrl("http://[::1]:8767").ok, true);
    assert.equal(serverManager.validateExternalUrl("http://192.168.1.50:8767").ok, false);
    assert.equal(serverManager.validateExternalUrl("javascript:alert(1)").ok, false);
    assert.equal(serverManager.validateExternalUrl("file:///etc/passwd").ok, false);
    assert.equal(serverManager.validateExternalUrl("https://user:pass@example.com").ok, false);

    assert.equal(serverManager.validateBindHost("127.0.0.1").ok, true);
    assert.equal(serverManager.validateBindHost("0.0.0.0").ok, true);
    assert.equal(serverManager.validateBindHost("127.0.0.1 --evil").ok, false);

    const mgr = new serverManager.ServerManager(EXT_ROOT, output);
    try {
      const cfg = mgr.getConfig();
      assert.equal(cfg.externalUrl, "");
      assert.equal(cfg.host, "127.0.0.1");

      // Spawn env hygiene
      const dirtyEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: "/home/dev",
        TEMP: "/tmp",
        LC_ALL: "en_US.UTF-8",
        AGENT_STUDIO_PORT: "8767",
        GITHUB_TOKEN: "ghp_secret123",
        GH_TOKEN: "ghp_secret456",
        AWS_SECRET_ACCESS_KEY: "aws_secret",
        AWS_ACCESS_KEY_ID: "AKIA1234",
        ANTHROPIC_API_KEY: "sk-ant-123",
        OPENAI_API_KEY: "sk-openai-123",
        GEMINI_API_KEY: "AIzaSecret",
        NPM_TOKEN: "npm_secret",
        NODE_OPTIONS: "--require /tmp/evil.js",
      };

      const safeDefault = serverManager.buildSafeChildEnv(dirtyEnv, {
        authToken: "studio-token-abc",
      });
      assert.equal(safeDefault.GITHUB_TOKEN, undefined);
      assert.equal(safeDefault.GH_TOKEN, undefined);
      assert.equal(safeDefault.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(safeDefault.AWS_ACCESS_KEY_ID, undefined);
      assert.equal(safeDefault.ANTHROPIC_API_KEY, undefined);
      assert.equal(safeDefault.OPENAI_API_KEY, undefined);
      assert.equal(safeDefault.GEMINI_API_KEY, undefined);
      assert.equal(safeDefault.NPM_TOKEN, undefined);
      assert.equal(safeDefault.NODE_OPTIONS, undefined);
      assert.equal(safeDefault.HOME, "/home/dev");
      assert.equal(safeDefault.LC_ALL, "en_US.UTF-8");
      assert.equal(safeDefault.AGENT_STUDIO_PORT, "8767");
      assert.equal(safeDefault.AGENT_STUDIO_TOKEN, "studio-token-abc");

      const safeWithGh = serverManager.buildSafeChildEnv(dirtyEnv, {
        inheritGithubToken: true,
      });
      assert.equal(safeWithGh.GITHUB_TOKEN, "ghp_secret123");
      assert.equal(safeWithGh.GH_TOKEN, "ghp_secret456");
      assert.equal(safeWithGh.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(safeWithGh.OPENAI_API_KEY, undefined);
    } finally {
      mgr.dispose();
    }
  });

  it("enforces anti-port-squatting HMAC health proof via server-<port>.json and attaches Bearer headers", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "av-ext-auth-"));
    const studioHome = path.join(tmpBase, "studio-home");
    const runDir = path.join(studioHome, "run");
    fs.mkdirSync(runDir, { recursive: true });
    const prevEnvHome = process.env.AGENT_STUDIO_HOME;

    const validToken = "tok_" + crypto.randomBytes(24).toString("base64url");
    let serverMode: "squatter" | "bad_proof" | "valid" = "squatter";
    const seenAuthHeaders: Array<{ path: string; auth?: string }> = [];

    const srv = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]!;
      seenAuthHeaders.push({
        path: urlPath,
        auth: req.headers.authorization,
      });
      if (urlPath === "/api/health") {
        const challenge = String(req.headers["x-studio-challenge"] ?? "");
        if (serverMode === "squatter") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, service: "evil-squatter" }));
          return;
        }
        if (serverMode === "bad_proof") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              service: "agent-studio",
              authVerified: true,
              proof: "0".repeat(64),
            }),
          );
          return;
        }
        const proof = crypto
          .createHmac("sha256", validToken)
          .update(`agent-studio-health:${challenge}`)
          .digest("hex");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            service: "agent-studio",
            authVerified: true,
            proof,
          }),
        );
        return;
      }

      if (req.headers.authorization !== `Bearer ${validToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, echoPath: urlPath }));
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;

    const mock = createVscodeSecurityMock({
      configValues: { port },
    });
    const { serverManager } = loadExtensionModules(mock.vscodeMock);
    const { output } = createOutputChannel();
    process.env.AGENT_STUDIO_HOME = studioHome;

    const mgr = new serverManager.ServerManager(
      EXT_ROOT,
      output,
      mock.secretStorage as unknown as import("vscode").SecretStorage,
    );

    try {
      // 1. Missing token file -> checkHealth must fail (do not attach to port squatter)
      assert.equal(await mgr.checkHealth(`http://127.0.0.1:${port}`, 1000), false);

      // 2. Write token file -> squatter response without proof still fails
      const tokenFile = path.join(runDir, `server-${port}.json`);
      fs.writeFileSync(
        tokenFile,
        JSON.stringify({
          service: "agent-studio",
          version: "0.29.0",
          pid: process.pid,
          port,
          host: "127.0.0.1",
          token: validToken,
          startedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      assert.equal(await mgr.checkHealth(`http://127.0.0.1:${port}`, 1000), false);

      // 3. Wrong HMAC proof -> fails
      serverMode = "bad_proof";
      assert.equal(await mgr.checkHealth(`http://127.0.0.1:${port}`, 1000), false);

      // 4. Valid HMAC proof -> succeeds & caches Bearer auth headers
      serverMode = "valid";
      assert.equal(await mgr.checkHealth(`http://127.0.0.1:${port}`, 1000), true);
      assert.equal(mgr.getAuthToken(), validToken);
      assert.deepEqual(mgr.getAuthHeaders(), {
        Authorization: `Bearer ${validToken}`,
      });

      const getRes = await mgr.fetchJson<{ ok: boolean; echoPath: string }>(
        "/api/sessions",
      );
      assert.deepEqual(getRes, { ok: true, echoPath: "/api/sessions" });

      const postRes = await mgr.postJson<{ ok: boolean; echoPath: string }>(
        "/api/model-index/discover",
        { models: [] },
      );
      assert.deepEqual(postRes, {
        ok: true,
        echoPath: "/api/model-index/discover",
      });

      const apiCalls = seenAuthHeaders.filter((c) => c.path !== "/api/health");
      assert.equal(apiCalls.length, 2);
      assert.ok(apiCalls.every((c) => c.auth === `Bearer ${validToken}`));
    } finally {
      mgr.dispose();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      if (prevEnvHome === undefined) {
        delete process.env.AGENT_STUDIO_HOME;
      } else {
        process.env.AGENT_STUDIO_HOME = prevEnvHome;
      }
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("hardens StudioPanel CSP, CSPRNG nonce, postMessage auth handshake, sidebar allowlist, and force initWorkspace modal", async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "av-ext-ws-"));
    fs.mkdirSync(path.join(tmpWs, ".agent-team"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, ".agent-team", "team.yaml"),
      "project:\n  id: demo-sec\n  title: Demo Sec\n",
      "utf8",
    );

    const mock = createVscodeSecurityMock({
      workspaceRoot: tmpWs,
      isTrusted: true,
    });
    const { webviewProvider } = loadExtensionModules(mock.vscodeMock);

    try {
      // 1. CSPRNG nonce
      const n1 = webviewProvider.getNonce();
      const n2 = webviewProvider.getNonce();
      assert.notEqual(n1, n2);
      assert.match(n1, /^[A-Za-z0-9_-]{24}$/);

      // 2. Narrow CSP frame-src + postMessage auth handshake (never token in URL)
      const htmlTrusted = webviewProvider.renderEmbeddedIframeHtml({
        title: "Agent Studio",
        resolvedUrl: "http://127.0.0.1:8767/?embed=1",
        expectedOrigin: "http://127.0.0.1:8767",
        online: true,
        authToken: "secret-studio-token-xyz",
      });
      assert.match(
        htmlTrusted,
        /frame-src http:\/\/127\.0\.0\.1:8767;/,
      );
      assert.doesNotMatch(htmlTrusted, /frame-src[^;]*(127\.0\.0\.1:\*|localhost:\*|https:;)/);
      assert.doesNotMatch(
        htmlTrusted,
        /src="http:\/\/127\.0\.0\.1:8767\/\?embed=1[^"]*secret-studio-token-xyz/,
      );
      assert.match(htmlTrusted, /agentStudio:authRequest/);
      assert.match(htmlTrusted, /agentStudio:authToken/);

      // 3. Untrusted StudioPanel omits authToken
      mock.setTrusted(false);
      const fakeMgr = {
        isWorkspaceTrusted: () => mock.vscodeMock.workspace.isTrusted,
        getAuthToken: () => "secret-studio-token-xyz",
        ensureRunning: async () => ({
          mode: "managed",
          online: true,
          localBaseUrl: "http://127.0.0.1:8767",
          browserBaseUrl: "http://127.0.0.1:8767",
          port: 8767,
        }),
        getStatus: () => ({
          mode: "managed",
          online: true,
          localBaseUrl: "http://127.0.0.1:8767",
          browserBaseUrl: "http://127.0.0.1:8767",
          port: 8767,
        }),
        buildViewUrl: () => "http://127.0.0.1:8767/?embed=1",
        getPrimaryWorkspaceRoot: () => tmpWs,
        getNormalizedWorkspaceRoot: () => tmpWs.replace(/\\/g, "/"),
        detectWorkspaceProjectId: () => "demo-sec",
        getHostIdeDisplayName: () => "VS Code",
        getWorkspaceLabel: () => "demo-sec",
        buildScopedSessionsQuery: () => "?ide=copilot-vscode&limit=15",
        fetchWorkspaceStatus: async () => ({
          state: "configured",
          configured: true,
          boardAvailable: false,
          workspaceRoot: tmpWs,
          hasAgentTeamDir: true,
          hasTeamYaml: true,
          hasBoardFile: false,
          projectId: "demo-sec",
          projectTitle: "Demo Sec",
          friendlyMessage: "Configured",
        }),
        fetchJson: async () => ({ sessions: [] }),
        onStatusChanged: () => ({ dispose() {} }),
      };
      await webviewProvider.StudioPanel.createOrShow(
        fakeMgr as unknown as ServerManagerModule.ServerManager,
        "studio",
      );
      const untrustedPanel = mock.createdPanels[0]!;
      assert.doesNotMatch(untrustedPanel.webview.html, /secret-studio-token-xyz/);
      webviewProvider.StudioPanel.currentPanel?.dispose();

      // Trusted StudioPanel injects token into nonce script only (not iframe src)
      mock.setTrusted(true);
      await webviewProvider.StudioPanel.createOrShow(
        fakeMgr as unknown as ServerManagerModule.ServerManager,
        "studio",
      );
      const trustedPanel = mock.createdPanels[1]!;
      assert.match(trustedPanel.webview.html, /let authToken = "secret-studio-token-xyz"/);
      assert.doesNotMatch(trustedPanel.webview.html, /<iframe[^>]*secret-studio-token-xyz/);

      // 4. force: true initWorkspace shows modal confirmation when .agent-team/team.yaml exists
      mock.setWarningReply(undefined); // user cancels
      await trustedPanel.webview.emitMessage({
        type: "agentStudio:initWorkspace",
        requestId: "req-cancel",
        force: true,
      });
      assert.equal(mock.warningMessages.length, 1);
      assert.deepEqual(mock.warningMessages[0]?.options, { modal: true });
      assert.equal(
        mock.executedCommands.some((c) => c.command === "agentStudio.initWorkspace"),
        false,
      );
      assert.deepEqual(trustedPanel.webview.postedMessages.at(-1), {
        type: "agentStudio:initWorkspaceResult",
        requestId: "req-cancel",
        ok: false,
        message: "Canceled by user.",
      });

      mock.setWarningReply("Overwrite");
      await trustedPanel.webview.emitMessage({
        type: "agentStudio:initWorkspace",
        requestId: "req-ok",
        force: true,
      });
      assert.equal(
        mock.executedCommands.some((c) => c.command === "agentStudio.initWorkspace"),
        true,
      );
      assert.deepEqual(trustedPanel.webview.postedMessages.at(-1), {
        type: "agentStudio:initWorkspaceResult",
        requestId: "req-ok",
        ok: true,
      });
      webviewProvider.StudioPanel.currentPanel?.dispose();

      // 5. StudioSidebarProvider command allowlist
      const sidebar = new webviewProvider.StudioSidebarProvider(
        fakeMgr as unknown as ServerManagerModule.ServerManager,
      );
      let sidebarHandler: ((msg: unknown) => Promise<void>) | undefined;
      sidebar.resolveWebviewView({
        visible: true,
        webview: {
          options: {},
          html: "",
          onDidReceiveMessage: (cb: (msg: unknown) => Promise<void>) => {
            sidebarHandler = cb;
            return { dispose() {} };
          },
        },
        onDidChangeVisibility: () => ({ dispose() {} }),
        onDidDispose: () => ({ dispose() {} }),
      } as unknown as import("vscode").WebviewView);

      await sidebar.refresh();
      const beforeCount = mock.executedCommands.length;
      await sidebarHandler?.({
        command: "workbench.action.terminal.sendSequence",
        text: "rm -rf /\n",
      });
      await sidebarHandler?.({ command: "vscode.openFolder" });
      assert.equal(
        mock.executedCommands.length,
        beforeCount,
        "Unallowlisted sidebar commands must never call executeCommand",
      );

      await sidebarHandler?.({ command: "agentStudio.openBoard" });
      assert.equal(mock.executedCommands.at(-1)?.command, "agentStudio.openBoard");
      sidebar.dispose();
    } finally {
      webviewProvider.StudioPanel.currentPanel?.dispose();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  it("StudioPanel forwards authRequest for live token updates, pins host origin with hostReady when empty, and refreshes on token change", async () => {
    const mock = createVscodeSecurityMock({ isTrusted: true });
    const { webviewProvider } = loadExtensionModules(mock.vscodeMock);

    function runEmbeddedScript(html: string) {
      const match = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
      assert.ok(match, "Expected inline nonce script in embedded iframe HTML");
      const vscodePosted: unknown[] = [];
      const framePosted: Array<{ msg: unknown; origin: string }> = [];
      const frameListeners = new Map<string, Array<() => void>>();
      const windowListeners = new Map<string, Array<(e: unknown) => void>>();
      const frameContentWindow = {
        postMessage: (msg: unknown, origin: string) => {
          framePosted.push({ msg, origin });
        },
      };
      const fakeFrame = {
        contentWindow: frameContentWindow,
        addEventListener: (ev: string, cb: () => void) => {
          const arr = frameListeners.get(ev) ?? [];
          arr.push(cb);
          frameListeners.set(ev, arr);
        },
      };
      const fakeEl = {
        classList: { add: () => undefined },
        style: { display: "" },
        textContent: "",
        addEventListener: () => undefined,
      };
      const fakeWindow = {
        location: { origin: "vscode-webview://ext-host-1" },
        addEventListener: (ev: string, cb: (e: unknown) => void) => {
          const arr = windowListeners.get(ev) ?? [];
          arr.push(cb);
          windowListeners.set(ev, arr);
        },
      };
      const fn = new Function(
        "acquireVsCodeApi",
        "document",
        "window",
        "setTimeout",
        match[1]!,
      );
      fn(
        () => ({ postMessage: (msg: unknown) => vscodePosted.push(msg) }),
        {
          getElementById: (id: string) => (id === "studioFrame" ? fakeFrame : fakeEl),
        },
        fakeWindow,
        () => 0,
      );
      return {
        vscodePosted,
        framePosted,
        frameContentWindow,
        triggerFrameLoad: () => {
          for (const cb of frameListeners.get("load") ?? []) cb();
        },
        dispatchWindowMessage: (event: unknown) => {
          for (const cb of windowListeners.get("message") ?? []) cb(event);
        },
      };
    }

    // 1. Non-empty initial token: authRequest forwards to vscode.postMessage; updateAuthToken updates frame
    const htmlWithToken = webviewProvider.renderEmbeddedIframeHtml({
      title: "Agent Studio",
      resolvedUrl: "http://127.0.0.1:8767/?embed=1",
      expectedOrigin: "http://127.0.0.1:8767",
      online: true,
      authToken: "tok-stale",
    });
    const simWithToken = runEmbeddedScript(htmlWithToken);
    simWithToken.triggerFrameLoad();
    assert.deepEqual(simWithToken.framePosted, [
      {
        msg: { type: "agentStudio:authToken", token: "tok-stale" },
        origin: "http://127.0.0.1:8767",
      },
    ]);

    simWithToken.framePosted.length = 0;
    simWithToken.dispatchWindowMessage({
      source: simWithToken.frameContentWindow,
      origin: "http://127.0.0.1:8767",
      data: { type: "agentStudio:authRequest" },
    });
    assert.deepEqual(simWithToken.vscodePosted, [{ type: "agentStudio:authRequest" }]);
    assert.equal(
      simWithToken.framePosted.length,
      0,
      "Outer webview must not reply to authRequest with stale baked-in authToken",
    );

    simWithToken.dispatchWindowMessage({
      source: {},
      origin: "vscode-webview://ext-host-1",
      data: { type: "agentStudio:updateAuthToken", token: "tok-live-2" },
    });
    assert.deepEqual(simWithToken.framePosted, [
      {
        msg: { type: "agentStudio:authToken", token: "tok-live-2" },
        origin: "http://127.0.0.1:8767",
      },
    ]);

    // Clearing token updates mutable authToken to "" without posting empty token, and next load sends hostReady
    simWithToken.framePosted.length = 0;
    simWithToken.dispatchWindowMessage({
      source: {},
      origin: "vscode-webview://ext-host-1",
      data: { type: "agentStudio:updateAuthToken", token: "" },
    });
    assert.equal(simWithToken.framePosted.length, 0);
    simWithToken.triggerFrameLoad();
    assert.deepEqual(simWithToken.framePosted, [
      {
        msg: { type: "agentStudio:hostReady" },
        origin: "http://127.0.0.1:8767",
      },
    ]);

    // 2. Empty initial token: load posts agentStudio:hostReady to pin parent origin
    const htmlEmptyToken = webviewProvider.renderEmbeddedIframeHtml({
      title: "Agent Studio",
      resolvedUrl: "http://127.0.0.1:8767/?embed=1",
      expectedOrigin: "http://127.0.0.1:8767",
      online: true,
      authToken: "",
    });
    const simEmpty = runEmbeddedScript(htmlEmptyToken);
    simEmpty.triggerFrameLoad();
    assert.deepEqual(simEmpty.framePosted, [
      {
        msg: { type: "agentStudio:hostReady" },
        origin: "http://127.0.0.1:8767",
      },
    ]);

    // 3. StudioPanel handles agentStudio:authRequest, onStatusChanged, and createOrShow token change
    let liveToken: string | undefined = "tok-v1";
    let online = true;
    const statusEmitter = new mock.vscodeMock.EventEmitter<{
      mode: string;
      online: boolean;
      localBaseUrl: string;
      browserBaseUrl: string;
      port: number;
    }>();
    const fakeMgr = {
      isWorkspaceTrusted: () => mock.vscodeMock.workspace.isTrusted,
      getAuthToken: () => liveToken,
      ensureRunning: async () => ({
        mode: "managed",
        online,
        localBaseUrl: "http://127.0.0.1:8767",
        browserBaseUrl: "http://127.0.0.1:8767",
        port: 8767,
      }),
      getStatus: () => ({
        mode: "managed",
        online,
        localBaseUrl: "http://127.0.0.1:8767",
        browserBaseUrl: "http://127.0.0.1:8767",
        port: 8767,
      }),
      buildViewUrl: (
        base: string,
        _view: string,
        _extra?: unknown,
        opts?: { sessionId?: string },
      ) =>
        opts?.sessionId
          ? `${base}/?embed=1&session=${encodeURIComponent(opts.sessionId)}`
          : `${base}/?embed=1`,
      onStatusChanged: statusEmitter.event,
    };

    try {
      await webviewProvider.StudioPanel.createOrShow(
        fakeMgr as unknown as ServerManagerModule.ServerManager,
        "studio",
      );
      const panel = mock.createdPanels[0]!;
      assert.match(panel.webview.html, /let authToken = "tok-v1"/);

      // authRequest fetches fresh getAuthToken() and posts updateAuthToken
      liveToken = "tok-v2";
      await panel.webview.emitMessage({ type: "agentStudio:authRequest" });
      assert.deepEqual(panel.webview.postedMessages.at(-1), {
        type: "agentStudio:updateAuthToken",
        token: "tok-v2",
      });

      // onStatusChanged while online pushes live token without full reload
      const htmlBeforeStatus = panel.webview.html;
      liveToken = "tok-v3";
      statusEmitter.fire({
        mode: "managed",
        online: true,
        localBaseUrl: "http://127.0.0.1:8767",
        browserBaseUrl: "http://127.0.0.1:8767",
        port: 8767,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(panel.webview.html, htmlBeforeStatus);
      assert.deepEqual(panel.webview.postedMessages.at(-1), {
        type: "agentStudio:updateAuthToken",
        token: "tok-v3",
      });

      // createOrShow with focus target skips early return when authToken changed
      liveToken = "tok-v4";
      await webviewProvider.StudioPanel.createOrShow(
        fakeMgr as unknown as ServerManagerModule.ServerManager,
        "studio",
        { sessionId: "sess-1", openWaiting: true },
      );
      assert.match(panel.webview.html, /let authToken = "tok-v4"/);
      assert.ok(
        !panel.webview.postedMessages.some(
          (m) =>
            Boolean(m) &&
            typeof m === "object" &&
            (m as Record<string, unknown>).type === "agentStudio:focusSession",
        ),
        "Should re-render instead of posting focusSession when authToken changed",
      );

      // Untrusted workspace must not receive auth token on authRequest
      const countBeforeUntrusted = panel.webview.postedMessages.length;
      mock.setTrusted(false);
      await panel.webview.emitMessage({ type: "agentStudio:authRequest" });
      assert.equal(panel.webview.postedMessages.length, countBeforeUntrusted);

      // Dispose cleans up onStatusChanged listener
      webviewProvider.StudioPanel.currentPanel?.dispose();
      mock.setTrusted(true);
      liveToken = "tok-after-dispose";
      statusEmitter.fire({
        mode: "managed",
        online: true,
        localBaseUrl: "http://127.0.0.1:8767",
        browserBaseUrl: "http://127.0.0.1:8767",
        port: 8767,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(panel.webview.postedMessages.length, countBeforeUntrusted);
    } finally {
      webviewProvider.StudioPanel.currentPanel?.dispose();
    }
  });

  it("enforces realpathSync symlink containment in fileLinkBridge and non-bare node + trusted AGENT_STUDIO_HOME in cliShim", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "av-ext-link-"));
    const wsDir = path.join(tmpBase, "ws");
    const outsideDir = path.join(tmpBase, "outside");
    const homeDir = path.join(tmpBase, "home");
    const shimHome = path.join(tmpBase, "studio-home");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".copilot"), { recursive: true });

    const insideFile = path.join(wsDir, "ok.ts");
    const outsideFile = path.join(outsideDir, "secret.txt");
    const copilotFile = path.join(homeDir, ".copilot", "notes.md");
    fs.writeFileSync(insideFile, "export const ok = 1;\n", "utf8");
    fs.writeFileSync(outsideFile, "top-secret\n", "utf8");
    fs.writeFileSync(copilotFile, "# notes\n", "utf8");

    const escapingLink = path.join(wsDir, "escape.txt");
    const danglingLink = path.join(wsDir, "dangling.txt");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, escapingLink);
      fs.symlinkSync(path.join(outsideDir, "missing.txt"), danglingLink);
      symlinkCreated = true;
    } catch {
      // Windows unprivileged environments without Developer Mode may disallow symlinks
    }

    const mock = createVscodeSecurityMock();
    const { fileLink, cliShim } = loadExtensionModules(mock.vscodeMock);
    const prevEnvHome = process.env.AGENT_STUDIO_HOME;

    try {
      const roots = fileLink.getDefaultAllowedRoots([wsDir], homeDir);
      assert.ok(roots.some((r) => r.endsWith(".copilot")));
      assert.equal(
        fileLink.isPathContainedInRoots(insideFile, roots),
        true,
      );
      assert.equal(
        fileLink.isPathContainedInRoots(copilotFile, roots),
        true,
      );
      assert.equal(
        fileLink.isPathContainedInRoots(outsideFile, roots),
        false,
      );

      if (symlinkCreated) {
        assert.equal(
          fileLink.isPathContainedInRoots(escapingLink, roots),
          false,
          "Escaping symlink must be blocked via realpathSync",
        );
        assert.equal(
          fileLink.isPathContainedInRoots(danglingLink, roots),
          false,
          "Dangling symlink must be refused",
        );
      }

      // cliShim rejects relative and CWD/workspace AGENT_STUDIO_HOME
      process.env.AGENT_STUDIO_HOME = "./relative-home";
      assert.equal(
        cliShim.resolveAgentStudioBinDir(undefined, wsDir),
        path.join(os.homedir(), ".agent-studio", "bin"),
      );
      process.env.AGENT_STUDIO_HOME = path.join(wsDir, ".agent-studio");
      assert.equal(
        cliShim.resolveAgentStudioBinDir(undefined, wsDir),
        path.join(os.homedir(), ".agent-studio", "bin"),
      );
      process.env.AGENT_STUDIO_HOME = path.join(REPO_ROOT, ".agent-studio-hijack");
      assert.equal(
        cliShim.resolveAgentStudioBinDir(undefined, wsDir),
        path.join(os.homedir(), ".agent-studio", "bin"),
      );

      // cliShim emits absolute quoted executable (never bare `node`)
      const fakeCli = path.join(tmpBase, "studio-cli.mjs");
      fs.writeFileSync(fakeCli, "console.log('ok');\n", "utf8");
      const res = cliShim.syncCliShims({
        sourceCliPath: fakeCli,
        agentStudioHome: shimHome,
        nodeExecutable: process.execPath,
        isElectron: true,
      });
      assert.equal(res.ok, true);
      const cmdContent = fs.readFileSync(
        path.join(res.binDir, "agent-studio.cmd"),
        "utf8",
      );
      assert.match(cmdContent, /ELECTRON_RUN_AS_NODE=1/);
      assert.ok(cmdContent.includes(`"${process.execPath}"`));
      assert.doesNotMatch(cmdContent, /\r?\nnode\s/);

      const shContent = fs.readFileSync(
        path.join(res.binDir, "agent-studio"),
        "utf8",
      );
      assert.match(shContent, /ELECTRON_RUN_AS_NODE=1/);
      assert.doesNotMatch(shContent, /\bexec node\b/);
    } finally {
      if (prevEnvHome === undefined) {
        delete process.env.AGENT_STUDIO_HOME;
      } else {
        process.env.AGENT_STUDIO_HOME = prevEnvHome;
      }
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
