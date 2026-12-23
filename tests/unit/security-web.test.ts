import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  DoctorGitignoreReport,
  MockupChatResponse,
  MockupElementContext,
  MockupEntry,
  SessionSnapshot,
} from "../../web/src/types.js";

const REPO_ROOT = path.resolve(process.cwd());

function loadTranspiledTsModule<T>(
  relPath: string,
  resolveImport?: (specifier: string) => unknown
): T {
  const absPath = path.join(REPO_ROOT, relPath);
  const source = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Partial<T> };
  const requireStub = (specifier: string) => {
    if (resolveImport) {
      return resolveImport(specifier);
    }
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

interface HostBridgeExports {
  isValidWebviewParentOrigin(origin: string | null | undefined): boolean;
  getExpectedParentOrigin(): string | null;
  isTrustedHostParentEvent(event: MessageEvent): boolean;
  postToHostParent(message: unknown): boolean;
  resetHostBridgeForTest(): void;
}

interface WebApiExports {
  STUDIO_AUTH_STORAGE_KEY: string;
  setMcpAppTransport(client: unknown): void;
  setHostParentBridge(bridge: unknown): void;
  getStudioAuthToken(): string | null;
  setStudioAuthToken(token: string): void;
  clearStudioAuthToken(): void;
  onStudioAuthRequired(cb: () => void): () => void;
  bootstrapAuthTokenFromHash(): string | null;
  verifyStudioAuthToken(token: string): Promise<{ ok: boolean; error?: string }>;
  fetchState(opts: Record<string, unknown>): Promise<SessionSnapshot>;
  fetchMockupChat(params: {
    id: string;
    markRead?: boolean;
  }): Promise<MockupChatResponse>;
  invalidateContextPool(payload: { mode: "all" }): Promise<unknown>;
  answerPendingPrompt(
    promptId: string,
    payload: { answerText: string }
  ): Promise<unknown>;
  cancelPendingPrompt(promptId: string, reason?: string): Promise<unknown>;
  postDoctorTestEvent(payload: { summary?: string }): Promise<unknown>;
  StudioStreamClient: new (opts: {
    onState: (s: SessionSnapshot) => void;
    onStatus: (st: string) => void;
    onMockup?: (ev: unknown) => void;
  }) => {
    connect(): void;
    dispose(): void;
  };
}

interface MockupInspectorExports {
  sanitizePinnedElementContext(raw: unknown): MockupElementContext | null;
  createMockupInspector(opts: {
    iframe: unknown;
    onSelect: (ctx: MockupElementContext) => void;
    onCancel: () => void;
    onError?: (msg: string) => void;
  }): {
    setIframe(iframe: unknown): void;
    setActive(active: boolean): void;
    reattach(): void;
    destroy(): void;
  };
}

interface MockupsViewExports {
  isSafeMockupPreviewUrl(raw: unknown): boolean;
  MockupsView: new (root: unknown) => {
    load(projectId: string, selectedId?: string): Promise<void>;
    dispose(): void;
  };
}

function makeFakeSessionStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    key(i: number) {
      return Array.from(store.keys())[i] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
  };
}

function makeEventTargetMock() {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  return {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, ev: unknown) {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev);
      }
    },
  };
}

describe("S1-128 Web Studio Security Hardening", () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    globalThis.fetch = origFetch;
  });

  function loadApiWithDeps() {
    const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
    const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
      "web/src/state/snapshot.ts",
      (s) => {
        if (s === "../utils.js") return webUtils;
        throw new Error(`Unexpected import ${s}`);
      }
    );
    const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
      "web/src/utils/feedbackUrl.ts"
    );
    const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
      "web/src/state/modelIndex.ts"
    );
    return {
      webUtils,
      webApi: loadTranspiledTsModule<WebApiExports>("web/src/api.ts", (s) => {
        if (s === "./state/snapshot.js") return webSnapshot;
        if (s === "./state/modelIndex.js") return webModelIndex;
        if (s === "./utils.js") return webUtils;
        if (s === "./utils/feedbackUrl.js") return webFeedbackUrl;
        throw new Error(`Unexpected import ${s}`);
      }),
    };
  }

  describe("1. Auth Token Bootstrap, Bearer Headers & 401 Lockout", () => {
    it("extracts #token= into sessionStorage and strips token from URL via history.replaceState", () => {
      const storage = makeFakeSessionStorage();
      const replaceCalls: Array<{ url: string }> = [];
      const winTarget = makeEventTargetMock();
      (globalThis as Record<string, unknown>).window = {
        ...winTarget,
        sessionStorage: storage,
        location: {
          pathname: "/",
          search: "?view=board",
          hash: "#tab=board&token=tok_secret_256bit",
          origin: "http://127.0.0.1:8767",
        },
        history: {
          replaceState(_state: unknown, _title: string, url: string) {
            replaceCalls.push({ url });
          },
        },
      };
      (globalThis as Record<string, unknown>).document = makeEventTargetMock();

      const { webApi } = loadApiWithDeps();
      const token = webApi.bootstrapAuthTokenFromHash();

      assert.equal(token, "tok_secret_256bit");
      assert.equal(
        storage.getItem(webApi.STUDIO_AUTH_STORAGE_KEY),
        "tok_secret_256bit"
      );
      assert.equal(replaceCalls.length, 1);
      assert.equal(replaceCalls[0]?.url, "/?view=board#tab=board");
      assert.ok(!replaceCalls[0]?.url.includes("tok_secret_256bit"));
    });

    it("attaches Authorization: Bearer header to fetch calls and triggers onStudioAuthRequired on 401", async () => {
      const storage = makeFakeSessionStorage();
      (globalThis as Record<string, unknown>).window = {
        ...makeEventTargetMock(),
        sessionStorage: storage,
        location: { pathname: "/", search: "", hash: "", origin: "http://127.0.0.1:8767" },
      };
      (globalThis as Record<string, unknown>).document = makeEventTargetMock();

      const { webApi } = loadApiWithDeps();
      webApi.setStudioAuthToken("tok_valid_123");

      const seenAuthHeaders: string[] = [];
      let authRequiredCount = 0;
      const unsub = webApi.onStudioAuthRequired(() => {
        authRequiredCount += 1;
      });

      let callNum = 0;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        callNum += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeaders.push(headers.Authorization ?? "");
        if (callNum === 1) {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({ sessionId: "s1", agents: [], events: [] }),
          } as Response;
        }
        return {
          ok: false,
          status: 401,
          statusText: "Unauthorized",
          text: async () => '{"error":"Unauthorized"}',
        } as Response;
      }) as typeof fetch;

      await webApi.fetchState({});
      assert.equal(seenAuthHeaders[0], "Bearer tok_valid_123");

      await assert.rejects(() => webApi.fetchState({}), /401/);
      assert.equal(authRequiredCount, 1);
      assert.equal(webApi.getStudioAuthToken(), null);
      assert.equal(storage.getItem(webApi.STUDIO_AUTH_STORAGE_KEY), null);
      unsub();
    });

    it("verifyStudioAuthToken checks POST /api/auth/verify with Authorization header", async () => {
      (globalThis as Record<string, unknown>).window = {
        ...makeEventTargetMock(),
        sessionStorage: makeFakeSessionStorage(),
      };
      (globalThis as Record<string, unknown>).document = makeEventTargetMock();
      const { webApi } = loadApiWithDeps();

      let seenMethod = "";
      let seenAuth = "";
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        assert.equal(url, "/api/auth/verify");
        seenMethod = init?.method ?? "";
        seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
        return {
          ok: seenAuth === "Bearer good-token",
          status: seenAuth === "Bearer good-token" ? 200 : 401,
          statusText: seenAuth === "Bearer good-token" ? "OK" : "Unauthorized",
          text: async () => JSON.stringify({ ok: seenAuth === "Bearer good-token" }),
        } as Response;
      }) as typeof fetch;

      const bad = await webApi.verifyStudioAuthToken("wrong");
      assert.equal(bad.ok, false);
      assert.equal(seenMethod, "POST");
      assert.equal(seenAuth, "Bearer wrong");

      const good = await webApi.verifyStudioAuthToken("good-token");
      assert.equal(good.ok, true);
    });
  });

  describe("2. StudioStreamClient fetch() ReadableStream SSE", () => {
    it("streams multi-line data and event types with Bearer auth and aborts reconnect on 401", async () => {
      (globalThis as Record<string, unknown>).window = {
        ...makeEventTargetMock(),
        sessionStorage: makeFakeSessionStorage(),
      };
      (globalThis as Record<string, unknown>).document = makeEventTargetMock();
      const { webApi } = loadApiWithDeps();
      webApi.setStudioAuthToken("sse-token-xyz");

      const statuses: string[] = [];
      const snapshots: SessionSnapshot[] = [];
      const mockups: unknown[] = [];
      let authPrompts = 0;
      webApi.onStudioAuthRequired(() => {
        authPrompts += 1;
      });

      const encoder = new TextEncoder();
      let fetchCalls = 0;
      let seenUrl = "";
      let seenAuth = "";

      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        fetchCalls += 1;
        seenUrl = String(url);
        seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";

        if (fetchCalls === 1) {
          const chunks = [
            encoder.encode(": keepalive\r\n\r\nevent: state\r\ndata: {\"sessionId\":\"s-sse\",\r\n"),
            encoder.encode(
              "data: \"agents\":[],\"events\":[]}\r\n\r\nevent: mockup\ndata: {\"reasons\":[\"asset\"],\"mockupId\":\"m1\"}\n\n"
            ),
          ];
          let idx = 0;
          const body = {
            getReader() {
              return {
                async read() {
                  if (idx < chunks.length) {
                    return { done: false, value: chunks[idx++] };
                  }
                  return { done: true, value: undefined };
                },
              };
            },
          };
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body,
          } as unknown as Response;
        }

        return {
          ok: false,
          status: 401,
          statusText: "Unauthorized",
          body: null,
        } as unknown as Response;
      }) as typeof fetch;

      const client = new webApi.StudioStreamClient({
        onState: (s) => snapshots.push(s),
        onStatus: (st) => statuses.push(st),
        onMockup: (ev) => mockups.push(ev),
      });

      client.connect();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(seenUrl, "/api/stream");
      assert.ok(!seenUrl.includes("sse-token-xyz"));
      assert.equal(seenAuth, "Bearer sse-token-xyz");
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0]?.sessionId, "s-sse");
      assert.equal(mockups.length, 1);
      assert.ok(statuses.includes("live"));

      // Second fetch (after stream EOF reconnect or direct connect) returns 401 -> stops & notifies
      await new Promise((r) => setTimeout(r, 1100));
      client.dispose();
      assert.equal(authPrompts, 1);
      assert.equal(webApi.getStudioAuthToken(), null);
      assert.equal(statuses[statuses.length - 1], "offline");
    });
  });

  describe("3. Host Bridge Exact-Origin Pinning (hostBridge.ts)", () => {
    it("rejects non-vscode-webview parent origins and never calls postMessage with '*'", () => {
      const posted: Array<{ msg: unknown; targetOrigin: string }> = [];
      const parentRef = {
        postMessage(msg: unknown, targetOrigin: string) {
          posted.push({ msg, targetOrigin });
        },
      };

      (globalThis as Record<string, unknown>).window = {
        parent: parentRef,
        location: {
          origin: "http://127.0.0.1:8767",
          search: "?embed=1&parentOrigin=https://evil.example",
        },
      };
      (globalThis as Record<string, unknown>).document = {
        referrer: "https://evil.example/frame.html",
      };

      const bridge = loadTranspiledTsModule<HostBridgeExports>(
        "web/src/utils/hostBridge.ts"
      );
      bridge.resetHostBridgeForTest();

      assert.equal(bridge.getExpectedParentOrigin(), null);
      assert.equal(
        bridge.isTrustedHostParentEvent({
          source: parentRef,
          origin: "https://evil.example",
          data: { type: "agentStudio:authToken", token: "hijack" },
        } as unknown as MessageEvent),
        false
      );

      // Queues without calling postMessage("*", ...)
      const sentImmediately = bridge.postToHostParent({
        type: "agentStudio:authRequest",
      });
      assert.equal(sentImmediately, false);
      assert.equal(posted.length, 0);

      // Now receive verified handshake from vscode-webview:// parent
      const trusted = bridge.isTrustedHostParentEvent({
        source: parentRef,
        origin: "vscode-webview://1234abcd",
        data: { type: "agentStudio:authToken", token: "tok-1" },
      } as unknown as MessageEvent);
      assert.equal(trusted, true);
      assert.equal(bridge.getExpectedParentOrigin(), "vscode-webview://1234abcd");

      // Queued message flushed to exact origin (never "*")
      assert.equal(posted.length, 1);
      assert.equal(posted[0]?.targetOrigin, "vscode-webview://1234abcd");

      // Different source or different webview origin is rejected
      assert.equal(
        bridge.isTrustedHostParentEvent({
          source: {},
          origin: "vscode-webview://1234abcd",
          data: { type: "agentStudio:focusSession" },
        } as unknown as MessageEvent),
        false
      );
      assert.equal(
        bridge.isTrustedHostParentEvent({
          source: parentRef,
          origin: "vscode-webview://other-webview",
          data: { type: "agentStudio:focusSession" },
        } as unknown as MessageEvent),
        false
      );

      // Subsequent postToHostParent targets pinned exact origin
      const ok = bridge.postToHostParent({ type: "agentStudio.openFile", uri: "file:///a" });
      assert.equal(ok, true);
      assert.equal(posted[1]?.targetOrigin, "vscode-webview://1234abcd");
      assert.ok(posted.every((p) => p.targetOrigin !== "*"));
    });

    it("accepts vscode-webview:// and *.vscode-cdn.net origins while rejecting spoofed suffixes", () => {
      const posted: Array<{ msg: unknown; targetOrigin: string }> = [];
      const parentRef = {
        postMessage(msg: unknown, targetOrigin: string) {
          posted.push({ msg, targetOrigin });
        },
      };

      (globalThis as Record<string, unknown>).window = {
        parent: parentRef,
        location: { origin: "http://127.0.0.1:8767", search: "?embed=1" },
      };
      (globalThis as Record<string, unknown>).document = { referrer: "" };

      const bridge = loadTranspiledTsModule<HostBridgeExports>(
        "web/src/utils/hostBridge.ts"
      );
      bridge.resetHostBridgeForTest();

      assert.equal(bridge.isValidWebviewParentOrigin("vscode-webview://1234abcd"), true);
      assert.equal(bridge.isValidWebviewParentOrigin("vscode-webview://ext-host_1.2"), true);
      assert.equal(bridge.isValidWebviewParentOrigin("https://abc123.vscode-cdn.net"), true);
      assert.equal(bridge.isValidWebviewParentOrigin("https://v-123.vscode-cdn.net"), true);

      assert.equal(bridge.isValidWebviewParentOrigin("https://evil.example"), false);
      assert.equal(
        bridge.isValidWebviewParentOrigin("https://evil.vscode-cdn.net.attacker.com"),
        false
      );
      assert.equal(bridge.isValidWebviewParentOrigin("https://a.b.vscode-cdn.net"), false);
      assert.equal(bridge.isValidWebviewParentOrigin("http://abc123.vscode-cdn.net"), false);
      assert.equal(bridge.isValidWebviewParentOrigin("https://abc123.vscode-cdn.net:8443"), false);
      assert.equal(bridge.isValidWebviewParentOrigin(""), false);
      assert.equal(bridge.isValidWebviewParentOrigin(null), false);

      // Queues frameReady and flushes to verified *.vscode-cdn.net origin on handshake
      assert.equal(bridge.postToHostParent({ type: "agentStudio:frameReady" }), false);
      assert.equal(posted.length, 0);

      assert.equal(
        bridge.isTrustedHostParentEvent({
          source: parentRef,
          origin: "https://web-host-42.vscode-cdn.net",
          data: { type: "agentStudio:hostReady" },
        } as unknown as MessageEvent),
        true
      );
      assert.equal(
        bridge.getExpectedParentOrigin(),
        "https://web-host-42.vscode-cdn.net"
      );
      assert.equal(posted.length, 1);
      assert.deepEqual(posted[0], {
        msg: { type: "agentStudio:frameReady" },
        targetOrigin: "https://web-host-42.vscode-cdn.net",
      });
    });

    it("contains zero window.parent.postMessage(..., '*') calls across owned web components", () => {
      const files = [
        "web/src/app.ts",
        "web/src/api.ts",
        "web/src/utils/hostBridge.ts",
        "web/src/components/ActivityFeed.ts",
        "web/src/components/BehindResponseDrawer.ts",
        "web/src/components/CommReaderModal.ts",
        "web/src/components/UninstallDialog.ts",
        "web/src/components/WorkspaceOnboardingCard.ts",
      ];
      for (const rel of files) {
        const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
        assert.equal(
          /window\.parent\.postMessage\([\s\S]*?["']\*["']\s*\)/.test(content),
          false,
          `${rel} must not call window.parent.postMessage(..., "*")`
        );
      }
    });
  });

  describe("4. Isolated Mockup Preview & postMessage Pin/Scroll Bridge", () => {
    it("validates mockup preview URLs strictly and rejects dangerous schemes", () => {
      const { webUtils, webApi } = loadApiWithDeps();
      const webMockupViewports = loadTranspiledTsModule<Record<string, unknown>>(
        "web/src/utils/mockupViewports.ts"
      );
      const mockupsMod = loadTranspiledTsModule<MockupsViewExports>(
        "web/src/views/Mockups.ts",
        (s) => {
          if (s === "../api.js") return webApi;
          if (s === "../components/MockupSessionChat.js") return { MockupSessionChat: class {}, isIdeAllowedInEmbed: () => true };
          if (s === "../utils.js") return webUtils;
          if (s === "../utils/mockupViewports.js") return webMockupViewports;
          if (s === "../utils/mockupInspector.js") return { createMockupInspector: () => ({ setActive() {}, reattach() {}, destroy() {} }) };
          if (s === "../utils/panelResizer.js") return { attachMockupThreePaneResizers: () => ({ sync() {}, destroy() {} }) };
          throw new Error(`Unexpected import ${s}`);
        }
      );

      assert.equal(
        mockupsMod.isSafeMockupPreviewUrl("/api/mockup-p/exp.sig/proj/dash/mockup.html"),
        true
      );
      assert.equal(mockupsMod.isSafeMockupPreviewUrl("/api/mockup?id=abc"), true);
      assert.equal(mockupsMod.isSafeMockupPreviewUrl("javascript:alert(1)"), false);
      assert.equal(
        mockupsMod.isSafeMockupPreviewUrl("data:text/html,<script>alert(1)</script>"),
        false
      );
      assert.equal(
        mockupsMod.isSafeMockupPreviewUrl("https://evil.example/api/mockup-p/x"),
        false
      );
      assert.equal(mockupsMod.isSafeMockupPreviewUrl("//evil.example/api/mockup-p/x"), false);
      assert.equal(mockupsMod.isSafeMockupPreviewUrl("/api/mockup-p/a\\b"), false);

      const viewSrc = fs.readFileSync(
        path.join(REPO_ROOT, "web/src/views/Mockups.ts"),
        "utf8"
      );
      assert.match(viewSrc, /sandbox="allow-scripts"/);
      assert.equal(viewSrc.includes("allow-same-origin"), false);
    });

    it("createMockupInspector accepts pinSelect only from iframe.contentWindow with origin 'null' and sanitizes fields", () => {
      const winTarget = makeEventTargetMock();
      const iframeTarget = makeEventTargetMock();
      const postedToIframe: Array<{ msg: unknown; origin: string }> = [];
      const iframeContentWindow = {
        postMessage(msg: unknown, origin: string) {
          postedToIframe.push({ msg, origin });
        },
      };
      const fakeIframe = {
        ...iframeTarget,
        contentWindow: iframeContentWindow,
      };

      (globalThis as Record<string, unknown>).window = winTarget;
      const inspectorMod = loadTranspiledTsModule<MockupInspectorExports>(
        "web/src/utils/mockupInspector.ts"
      );

      const selected: MockupElementContext[] = [];
      let canceled = 0;
      const handle = inspectorMod.createMockupInspector({
        iframe: fakeIframe,
        onSelect: (ctx) => selected.push(ctx),
        onCancel: () => {
          canceled += 1;
        },
      });

      handle.setActive(true);
      assert.deepEqual(postedToIframe[0], {
        msg: { type: "as:mockup:pinSetActive", active: true },
        origin: "*",
      });

      // Spoofed origin != "null" is rejected
      winTarget.dispatch("message", {
        source: iframeContentWindow,
        origin: "https://evil.example",
        data: { type: "as:mockup:pinSelect", context: { tag: "button", selector: "button#ok" } },
      });
      assert.equal(selected.length, 0);

      // Wrong source is rejected
      winTarget.dispatch("message", {
        source: {},
        origin: "null",
        data: { type: "as:mockup:pinSelect", context: { tag: "button", selector: "button#ok" } },
      });
      assert.equal(selected.length, 0);

      // Valid opaque-sandbox message is accepted & clamped/sanitized
      winTarget.dispatch("message", {
        source: iframeContentWindow,
        origin: "null",
        data: {
          type: "as:mockup:pinSelect",
          context: {
            tag: "BUTTON<script>",
            selector: `button.${"x".repeat(300)}`,
            textPreview: `Save\n\u0007   ${"a".repeat(250)}`,
            rect: { x: 10.4, y: -9999999, width: -5, height: 500000 },
          },
        },
      });
      assert.equal(selected.length, 1);
      assert.equal(selected[0]?.tag, "buttonscript");
      assert.equal(selected[0]?.selector?.length, 200);
      assert.equal(selected[0]?.textPreview?.length, 160);
      assert.deepEqual(selected[0]?.rect, {
        x: 10,
        y: -100000,
        width: 0,
        height: 100000,
      });

      // pinCancel from sandboxed iframe triggers onCancel
      winTarget.dispatch("message", {
        source: iframeContentWindow,
        origin: "null",
        data: { type: "as:mockup:pinCancel" },
      });
      assert.equal(canceled, 1);

      handle.destroy();
    });

    it("fetchMockupChat never passes ?markRead=1 on GET and uses POST /api/mockups/chat/read", async () => {
      (globalThis as Record<string, unknown>).window = {
        ...makeEventTargetMock(),
        sessionStorage: makeFakeSessionStorage(),
      };
      (globalThis as Record<string, unknown>).document = makeEventTargetMock();
      const { webApi } = loadApiWithDeps();

      const requests: Array<{ url: string; method: string }> = [];
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        requests.push({ url: String(url), method: init?.method ?? "GET" });
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            ok: true,
            messages: [],
            unreadCount: 0,
            availableTargets: [],
          }),
        } as Response;
      }) as typeof fetch;

      await webApi.fetchMockupChat({ id: "m1", markRead: true });
      assert.equal(requests.length, 2);
      assert.equal(requests[0]?.method, "GET");
      assert.equal(requests[0]?.url.includes("markRead"), false);
      assert.equal(requests[1]?.method, "POST");
      assert.equal(requests[1]?.url, "/api/mockups/chat/read");
    });
  });

  describe("5. XSS Escaping, MCP _appToken, Package Name & Unlock UI CSS", () => {
    it("escapes error message in mcp-app-entry.ts", async () => {
      const mountEl = { innerHTML: "" };
      (globalThis as Record<string, unknown>).document = {
        getElementById: (id: string) => (id === "app" ? mountEl : null),
      };
      const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
      const { webApi } = loadApiWithDeps();

      loadTranspiledTsModule("web/src/mcp-app-entry.ts", (s) => {
        if (
          s === "./styles/tokens.css" ||
          s === "./styles/base.css" ||
          s === "./styles/studio.css" ||
          s === "./styles/views.css" ||
          s === "./styles/usage.css" ||
          s === "./styles/team.css" ||
          s === "./styles/board.css" ||
          s === "./styles/mockups.css" ||
          s === "./styles/doctor.css" ||
          s === "./styles/responsive.css" ||
          s === "./styles/mcp-app-theme.css"
        ) {
          return {};
        }
        if (s === "@modelcontextprotocol/ext-apps") {
          return {
            App: class {
              async connect() {
                throw new Error('<img src=x onerror="alert(1)">');
              }
            },
            applyDocumentTheme() {},
            applyHostStyleVariables() {},
          };
        }
        if (s === "./api.js") return webApi;
        if (s === "./app.js") return { AgentStudioApp: class {} };
        if (s === "./utils.js") return webUtils;
        if (s === "./utils/theme.js") {
          return { applyTheme() {}, initTheme: () => "dark" };
        }
        throw new Error(`Unexpected import ${s}`);
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.ok(mountEl.innerHTML.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
      assert.equal(mountEl.innerHTML.includes("<img"), false);
    });

    it("escapes excludeRelDisplay in Doctor.ts Apply button", () => {
      const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
      const { webApi } = loadApiWithDeps();
      const doctorMod = loadTranspiledTsModule<{
        renderDoctorGitignoreCard(opts: Record<string, unknown>): string;
      }>("web/src/views/Doctor.ts", (s) => {
        if (s === "../api.js") return webApi;
        if (s === "../components/IdeUsageGuides.js") return { IdeUsageGuides: class {} };
        if (s === "../components/UninstallDialog.js") return { UninstallDialog: class {} };
        if (s === "../components/WorkspaceOnboardingCard.js") {
          return { mountWorkspaceOnboardingCard: () => null };
        }
        if (s === "../utils.js") return webUtils;
        throw new Error(`Unexpected import ${s}`);
      });

      const report = {
        projectRoot: "/repo",
        status: "not_configured",
        activeTarget: null,
        git: {
          gitAvailable: true,
          isGitRepo: true,
          gitTopLevel: "/repo",
          gitSubdirPrefix: "",
          excludeAvailable: true,
          excludeRelDisplay: '<img src=x onerror="alert(1)">',
        },
        targets: {
          gitignore: {
            target: "gitignore",
            exists: false,
            managedBlockPresent: false,
            managedPatterns: [],
          },
          exclude: {
            target: "exclude",
            exists: true,
            managedBlockPresent: false,
            managedPatterns: [],
          },
        },
        entries: [],
        trackedPaths: [],
        hasTrackedFiles: false,
        remediationCommand: null,
        warnings: [],
      } as unknown as DoctorGitignoreReport;

      const html = doctorMod.renderDoctorGitignoreCard({
        report,
        lockedIde: null,
        target: "exclude",
      });

      assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
      assert.equal(html.includes("<img src=x"), false);
    });

    it("attaches _appToken from <meta name='as-app-token'> to mutating app_* MCP tool calls", async () => {
      (globalThis as Record<string, unknown>).window = makeEventTargetMock();
      (globalThis as Record<string, unknown>).document = {
        ...makeEventTargetMock(),
        querySelector: (sel: string) =>
          sel === 'meta[name="as-app-token"]'
            ? { getAttribute: (name: string) => (name === "content" ? "mcp-tok-99" : null) }
            : null,
      };
      const { webApi } = loadApiWithDeps();

      const calledTools: Array<{ name: string; args?: Record<string, unknown> }> = [];
      webApi.setMcpAppTransport({
        async callServerTool(params: { name: string; arguments?: Record<string, unknown> }) {
          calledTools.push({ name: params.name, args: params.arguments });
          return { isError: false, structuredContent: { ok: true, status: "answered" } };
        },
      });

      await webApi.answerPendingPrompt("p-1", { answerText: "Yes" });
      await webApi.cancelPendingPrompt("p-2", "Done");
      await webApi.invalidateContextPool({ mode: "all" });
      await webApi.postDoctorTestEvent({ summary: "Test" });

      assert.equal(calledTools.length, 4);
      for (const call of calledTools) {
        assert.equal(call.args?._appToken, "mcp-tok-99", `${call.name} missing _appToken`);
      }
    });

    it("references @jakehesson/agent-studio in IdeUsageGuides.ts and includes Unlock Studio responsive/light styles", () => {
      const guidesSrc = fs.readFileSync(
        path.join(REPO_ROOT, "web/src/components/IdeUsageGuides.ts"),
        "utf8"
      );
      assert.ok(guidesSrc.includes("@jakehesson/agent-studio"));
      assert.equal(guidesSrc.includes("npx -y agent-studio mcp"), false);

      const viewsCss = fs.readFileSync(
        path.join(REPO_ROOT, "web/src/styles/views.css"),
        "utf8"
      );
      assert.match(viewsCss, /\.unlock-dialog\b/);
      assert.match(viewsCss, /\.unlock-dialog:modal[\s\S]*overscroll-behavior:\s*contain/);
      assert.match(viewsCss, /@media\s*\(pointer:\s*coarse\)[\s\S]*\.unlock-input[\s\S]*font-size:\s*max\(1rem,\s*1em\)/);
      assert.match(viewsCss, /@media\s*\(max-width:\s*639px\)[\s\S]*\.unlock-shell[\s\S]*env\(safe-area-inset-left/);
      assert.match(viewsCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.unlock-dialog/);

      const lightCss = fs.readFileSync(
        path.join(REPO_ROOT, "web/src/styles/mcp-app-theme.css"),
        "utf8"
      );
      assert.match(lightCss, /:root\[data-theme="light"\]\s+\.unlock-dialog\b/);
      assert.match(lightCss, /:root\[data-theme="light"\]\s+\.unlock-error\b/);
    });
  });

  describe("6. Stateful MockupsView Scroll Bridge & AgentStudioApp Unlock Modal", () => {
    it("MockupsView restores scroll via postMessage bridge and blocks unsafe active.url", async () => {
      const winTarget = makeEventTargetMock();
      const postedToIframe: Array<{ msg: unknown; origin: string }> = [];
      const iframeWin = {
        postMessage(msg: unknown, origin: string) {
          postedToIframe.push({ msg, origin });
        },
      };

      const makeEl = (tag = "div") => {
        const attrs = new Map<string, string>();
        if (tag === "a") {
          attrs.set("href", "#");
        }
        const ev = makeEventTargetMock();
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          innerHTML: "",
          textContent: "",
          value: "",
          src: "",
          get href() {
            return attrs.get("href") ?? "";
          },
          set href(v: string) {
            attrs.set("href", String(v));
          },
          title: "",
          tabIndex: 0,
          hidden: false,
          disabled: false,
          open: false,
          dataset: {},
          style: { removeProperty() {} },
          classList: {
            toggle() {},
            add() {},
            remove() {},
          },
          addEventListener: ev.addEventListener,
          removeEventListener: ev.removeEventListener,
          dispatch: ev.dispatch,
          setAttribute(k: string, v: string) {
            attrs.set(k, v);
          },
          getAttribute(k: string) {
            return attrs.get(k) ?? null;
          },
          removeAttribute(k: string) {
            attrs.delete(k);
          },
          hasAttribute(k: string) {
            return attrs.has(k);
          },
          focus() {},
          close() {},
          querySelector: (sel: string): unknown => {
            if (sel === ".mockup-frame") return iframeEl;
            if (sel === "[data-mockup-open-raw]") return rawLinkEl;
            if (sel === "[data-mockup-reload]") return reloadBtnEl;
            if (sel === "[data-mockup-pin-btn]") return pinBtnEl;
            if (sel === "[data-mockup-stage-fallback]") return stageFallbackEl;
            if (sel === "[data-mockup-stage-retry]") return stageRetryBtnEl;
            return makeEl();
          },
          querySelectorAll: (sel: string) => {
            if (sel === "[data-mockup-reload]") return [reloadBtnEl];
            if (sel === "[data-mockups-retry]") return [stageRetryBtnEl];
            return [];
          },
        };
        return el;
      };

      const iframeEl = {
        ...makeEl("iframe"),
        contentWindow: iframeWin,
      } as Record<string, unknown>;
      const rawLinkEl = makeEl("a");
      const reloadBtnEl = makeEl("button");
      const pinBtnEl = makeEl("button");
      const stageFallbackEl = makeEl("div");
      const stageRetryBtnEl = makeEl("button");
      const rootEl = makeEl("div");

      (globalThis as Record<string, unknown>).window = {
        ...winTarget,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        requestAnimationFrame: (cb: () => void) => cb(),
        matchMedia: () => ({ matches: false }),
      };
      (globalThis as Record<string, unknown>).document = {
        ...makeEventTargetMock(),
        activeElement: null,
      };
      (globalThis as Record<string, unknown>).HTMLDialogElement = class {};

      const { webUtils, webApi } = loadApiWithDeps();
      const mockupsMod = loadTranspiledTsModule<{
        MockupsView: new (root: unknown) => {
          load(projectId: string, selectedId?: string): Promise<void>;
          dispose(): void;
        };
      }>("web/src/views/Mockups.ts", (s) => {
        if (s === "../api.js") return webApi;
        if (s === "../components/MockupSessionChat.js") {
          return {
            MockupSessionChat: class {
              setScopeAndContext() {}
              setViewportPreset() {}
              setVisible() {}
              async setActiveMockup() {}
              setLiveActivity() {}
              hasPendingPrompts() {
                return false;
              }
              isAgentActivelyWorking() {
                return false;
              }
              setPinMode() {}
              getBoundSessionId() {
                return "";
              }
              getStreamScrollTop() {
                return 0;
              }
              setStreamScrollTop() {}
              dispose() {}
            },
            isIdeAllowedInEmbed: () => true,
          };
        }
        if (s === "../utils.js") return webUtils;
        if (s === "../utils/mockupViewports.js") {
          return loadTranspiledTsModule<Record<string, unknown>>(
            "web/src/utils/mockupViewports.ts"
          );
        }
        if (s === "../utils/mockupInspector.js") {
          return {
            createMockupInspector: () => ({
              setActive() {},
              reattach() {},
              destroy() {},
            }),
          };
        }
        if (s === "../utils/panelResizer.js") {
          return {
            attachMockupThreePaneResizers: () => ({ sync() {}, destroy() {} }),
          };
        }
        throw new Error(`Unexpected import ${s}`);
      });

      const entries: MockupEntry[] = [
        {
          id: "safe-m",
          slug: "safe",
          title: "Safe Mockup",
          fileName: "mockup.html",
          mtimeMs: 1000,
          url: "/api/mockup-p/cap.sig/safe-m",
        },
        {
          id: "evil-m",
          slug: "evil",
          title: "Evil Mockup",
          fileName: "evil.html",
          mtimeMs: 1001,
          url: "javascript:alert(1)",
        },
      ];

      let fetchCount = 0;
      let nextSafeUrl = "/api/mockup-p/cap.sig/safe-m";
      globalThis.fetch = (async () => {
        fetchCount += 1;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            mockups: [
              { ...entries[0]!, url: nextSafeUrl },
              entries[1]!,
            ],
            projects: [],
          }),
        } as unknown as Response;
      }) as typeof fetch;

      const view = new mockupsMod.MockupsView(rootEl);
      await view.load("proj", "safe-m");
      assert.match(
        String(rootEl.innerHTML),
        /data-mockup-pin-btn[^>]*aria-label="Pin element from preview"/
      );
      assert.equal(iframeEl.src, "/api/mockup-p/cap.sig/safe-m?t=1000");
      assert.equal(iframeEl.hidden, false);
      assert.equal(stageFallbackEl.hidden, true);
      assert.equal(rawLinkEl.href, "/api/mockup-p/cap.sig/safe-m");
      assert.equal(rawLinkEl.tabIndex, 0);
      assert.equal((rawLinkEl.getAttribute as (k: string) => string | null)("aria-disabled"), "false");
      assert.equal(pinBtnEl.disabled, false);
      assert.equal(reloadBtnEl.disabled, false);

      // Sandboxed iframe reports scroll -> reload -> ready -> host sends scrollTo
      winTarget.dispatch("message", {
        source: iframeWin,
        origin: "null",
        data: { type: "as:mockup:scroll", x: 12, y: 340 },
      });
      (reloadBtnEl.dispatch as (t: string, ev: unknown) => void)("click", {});
      winTarget.dispatch("message", {
        source: iframeWin,
        origin: "null",
        data: { type: "as:mockup:ready" },
      });
      assert.deepEqual(postedToIframe[0], {
        msg: { type: "as:mockup:scrollTo", x: 12, y: 340 },
        origin: "*",
      });

      // Reload after >10 minutes refreshes /api/mockups first so capToken never expires mid-session
      const origNow = Date.now;
      try {
        const prevFetchCount = fetchCount;
        nextSafeUrl = "/api/mockup-p/fresh.sig/safe-m";
        Date.now = () => origNow() + 601_000;
        (reloadBtnEl.dispatch as (t: string, ev: unknown) => void)("click", {});
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(fetchCount, prevFetchCount + 1);
        assert.ok(String(iframeEl.src).startsWith("/api/mockup-p/fresh.sig/safe-m?t="));
        assert.equal(rawLinkEl.href, "/api/mockup-p/fresh.sig/safe-m");
      } finally {
        Date.now = origNow;
      }

      // Switching to unsafe javascript: URL blocks iframe, removes href, disables Pin/Reload, and shows fallback banner
      await view.load("proj", "evil-m");
      assert.equal(iframeEl.src, "about:blank");
      assert.equal(iframeEl.hidden, true);
      assert.equal(stageFallbackEl.hidden, false);
      assert.equal((rawLinkEl.hasAttribute as (k: string) => boolean)("href"), false);
      assert.equal((rawLinkEl.getAttribute as (k: string) => string | null)("role"), "link");
      assert.equal(
        (rawLinkEl.getAttribute as (k: string) => string | null)("aria-disabled"),
        "true"
      );
      assert.equal(rawLinkEl.tabIndex, -1);
      assert.equal(rawLinkEl.title, "Preview URL unavailable");
      assert.equal(
        (rawLinkEl.getAttribute as (k: string) => string | null)("aria-label"),
        "Preview URL unavailable"
      );
      assert.equal(pinBtnEl.disabled, true);
      assert.equal(reloadBtnEl.disabled, true);

      let prevented = false;
      (rawLinkEl.dispatch as (t: string, ev: unknown) => void)("click", {
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);

      // Switching back to safe-m restores link, buttons, and hides fallback banner
      await view.load("proj", "safe-m");
      assert.equal(iframeEl.hidden, false);
      assert.equal(stageFallbackEl.hidden, true);
      assert.equal((rawLinkEl.hasAttribute as (k: string) => boolean)("href"), true);
      assert.equal(rawLinkEl.tabIndex, 0);
      assert.equal(
        (rawLinkEl.getAttribute as (k: string) => string | null)("aria-disabled"),
        "false"
      );
      assert.equal(pinBtnEl.disabled, false);
      assert.equal(reloadBtnEl.disabled, false);

      view.dispose();
    });

    it("AgentStudioApp opens Unlock Studio modal when unauthenticated and accepts embed=1 authToken only from trusted vscode-webview parent", async () => {
      const storage = makeFakeSessionStorage();
      const winTarget = makeEventTargetMock();
      const appendedToBody: Array<Record<string, unknown>> = [];
      const parentPosted: Array<{ msg: unknown; origin: string }> = [];
      const parentWin = {
        postMessage(msg: unknown, origin: string) {
          parentPosted.push({ msg, origin });
        },
      };

      const makeDialogEl = () => {
        const attrs = new Map<string, string>();
        const ev = makeEventTargetMock();
        const inputEv = makeEventTargetMock();
        const toggleEv = makeEventTargetMock();
        const formEv = makeEventTargetMock();
        const inputEl: Record<string, unknown> = {
          type: "password",
          value: "",
          focus() {},
          setAttribute(k: string, v: string) {
            attrs.set(`input:${k}`, v);
          },
          removeAttribute(k: string) {
            attrs.delete(`input:${k}`);
          },
          getAttribute(k: string) {
            return attrs.get(`input:${k}`) ?? null;
          },
          addEventListener: inputEv.addEventListener,
          dispatch: inputEv.dispatch,
        };
        const toggleBtnEl: Record<string, unknown> = {
          textContent: "Show",
          setAttribute(k: string, v: string) {
            attrs.set(`toggle:${k}`, v);
          },
          getAttribute(k: string) {
            return attrs.get(`toggle:${k}`) ?? null;
          },
          addEventListener: toggleEv.addEventListener,
          dispatch: toggleEv.dispatch,
        };
        const submitBtnEl: Record<string, unknown> = {
          disabled: false,
          textContent: "Unlock Studio",
        };
        const errorEl: Record<string, unknown> = {
          textContent: "",
          hidden: true,
        };
        const formEl: Record<string, unknown> = {
          addEventListener: formEv.addEventListener,
          dispatch: formEv.dispatch,
        };
        const dlg: Record<string, unknown> = {
          className: "",
          innerHTML: "",
          open: false,
          showModal() {
            this.open = true;
          },
          close() {
            this.open = false;
          },
          remove() {},
          setAttribute(k: string, v: string) {
            attrs.set(k, v);
          },
          getAttribute(k: string) {
            return attrs.get(k) ?? null;
          },
          hasAttribute(k: string) {
            return attrs.has(k);
          },
          removeAttribute(k: string) {
            attrs.delete(k);
          },
          addEventListener: ev.addEventListener,
          dispatch: ev.dispatch,
          querySelector(sel: string) {
            if (sel === "[data-unlock-form]") return formEl;
            if (sel === "[data-unlock-input]") return inputEl;
            if (sel === "[data-unlock-toggle]") return toggleBtnEl;
            if (sel === "[data-unlock-submit]") return submitBtnEl;
            if (sel === "[data-unlock-error]") return errorEl;
            return null;
          },
          _parts: { inputEl, toggleBtnEl, submitBtnEl, errorEl, formEl },
        };
        return dlg;
      };

      const mountEl = {
        innerHTML: "",
        querySelector: () => ({
          hidden: false,
          setAttribute() {},
          removeAttribute() {},
          getAttribute() {
            return null;
          },
          classList: { toggle() {}, add() {}, remove() {} },
          querySelectorAll: () => [],
          addEventListener() {},
        }),
        querySelectorAll: () => [],
      };

      const setupGlobals = (search: string, parent: unknown) => {
        (globalThis as Record<string, unknown>).window = {
          ...winTarget,
          parent,
          sessionStorage: storage,
          location: {
            pathname: "/",
            search,
            hash: "",
            origin: "http://127.0.0.1:8767",
          },
          history: { replaceState() {} },
          setTimeout: globalThis.setTimeout.bind(globalThis),
          clearTimeout: globalThis.clearTimeout.bind(globalThis),
          requestAnimationFrame: (cb: () => void) => {
            cb();
            return 1;
          },
          cancelAnimationFrame() {},
          matchMedia: () => ({ matches: false }),
        };
        (globalThis as Record<string, unknown>).document = {
          ...makeEventTargetMock(),
          title: "Agent Studio",
          hidden: false,
          body: {
            appendChild(el: Record<string, unknown>) {
              appendedToBody.push(el);
            },
          },
          createElement: () => makeDialogEl(),
        };
      };

      const { webUtils, webApi } = loadApiWithDeps();
      const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
        "web/src/state/snapshot.ts",
        (s) => {
          if (s === "../utils.js") return webUtils;
          throw new Error(`Unexpected import ${s}`);
        }
      );
      const bridge = loadTranspiledTsModule<HostBridgeExports>(
        "web/src/utils/hostBridge.ts"
      );

      const noopClass = class {
        setRuntimeScope() {}
        setEmbedScope() {}
        setWorkspaceStatus() {}
        setSnapshot() {}
        setFallbackTeamRoster() {}
        setLiveContext() {}
        notifyLiveSnapshot() {}
        update() {}
        dispose() {}
      };
      const webCoverNav = loadTranspiledTsModule<Record<string, unknown>>(
        "web/src/state/coverNav.ts"
      );
      const loadAppClass = () =>
        loadTranspiledTsModule<{
          AgentStudioApp: new (
            el: unknown,
            opts?: Record<string, unknown>
          ) => { dispose(): void };
        }>("web/src/app.ts", (s) => {
          if (s === "./api.js") return webApi;
          if (s === "./utils.js") return webUtils;
          if (s === "./utils/hostBridge.js") return bridge;
          if (s === "./utils/icons.js") return { renderBrandGlyph: () => "", renderIcon: () => "" };
          if (s === "./utils/theme.js") return { initTheme: () => "dark" };
          if (s === "./state/snapshot.js") return webSnapshot;
          if (s === "./state/coverNav.js") return webCoverNav;
          if (s === "./components/ContextBar.js") return { ContextBar: noopClass };
          if (s === "./components/FeedbackDialog.js") return { FeedbackDialog: noopClass };
          if (s === "./components/KonamiEasterEgg.js") return { KonamiEasterEgg: noopClass };
          if (s === "./views/LiveStudio.js") return { LiveStudioView: noopClass };
          if (s === "./views/Usage.js") return { UsageView: noopClass };
          if (s === "./views/Team.js") return { TeamView: noopClass };
          if (s === "./views/AgileBoard.js") return { AgileBoardView: noopClass };
          if (s === "./views/Mockups.js") return { MockupsView: noopClass };
          if (s === "./views/Doctor.js") return { DoctorView: noopClass };
          throw new Error(`Unexpected import ${s}`);
        });

      // Case A: Standalone unauthenticated -> opens Unlock Studio modal -> verify -> unlocks
      setupGlobals("", (globalThis as Record<string, unknown>).window);
      // Ensure window.parent === window for standalone
      ((globalThis as Record<string, unknown>).window as Record<string, unknown>).parent =
        (globalThis as Record<string, unknown>).window;

      const fetchedUrls: string[] = [];
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u === "/api/auth/verify") {
          const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
          return {
            ok: auth === "Bearer valid-unlock-tok",
            status: auth === "Bearer valid-unlock-tok" ? 200 : 401,
            statusText: "OK",
            text: async () => JSON.stringify({ ok: auth === "Bearer valid-unlock-tok" }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            ok: true,
            sessions: [],
            projects: [],
            items: [],
            sessionId: "s1",
            agents: [],
            events: [],
          }),
          body: null,
        } as unknown as Response;
      }) as typeof fetch;

      const { AgentStudioApp } = loadAppClass();
      const app1 = new AgentStudioApp(mountEl);

      // Should NOT fetch APIs before unlock!
      assert.equal(fetchedUrls.length, 0);
      const dlg = appendedToBody[0] as Record<string, unknown>;
      assert.ok(dlg);
      assert.equal(dlg.open, true);
      assert.equal((dlg.getAttribute as (k: string) => string)("role"), "dialog");
      assert.equal((dlg.getAttribute as (k: string) => string)("aria-modal"), "true");
      assert.match(String(dlg.innerHTML), /<label[^>]+for="unlockTokenInput"/);
      assert.match(String(dlg.innerHTML), /aria-live="polite"/);
      assert.match(String(dlg.innerHTML), /Open in Browser/);
      assert.match(String(dlg.innerHTML), /Copy Access Token/);
      assert.match(String(dlg.innerHTML), /server-/);
      assert.equal(/data-unlock-error[^>]*\shidden\b/.test(String(dlg.innerHTML)), false);

      const parts = dlg._parts as {
        inputEl: Record<string, unknown> & { dispatch(t: string, e: unknown): void };
        toggleBtnEl: Record<string, unknown> & { dispatch(t: string, e: unknown): void };
        formEl: Record<string, unknown> & { dispatch(t: string, e: unknown): void };
        errorEl: Record<string, unknown>;
      };

      // Password reveal toggle works
      assert.equal(parts.inputEl.type, "password");
      parts.toggleBtnEl.dispatch("click", {});
      assert.equal(parts.inputEl.type, "text");

      // Invalid token shows error in aria-live region
      parts.inputEl.value = "bad-tok";
      parts.formEl.dispatch("submit", { preventDefault() {} });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(parts.errorEl.hidden, false);
      assert.equal(dlg.open, true);

      // Valid token unlocks, stores token, closes dialog, and hydrates API
      parts.inputEl.value = "valid-unlock-tok";
      parts.formEl.dispatch("submit", { preventDefault() {} });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(dlg.open, false);
      assert.equal(storage.getItem(webApi.STUDIO_AUTH_STORAGE_KEY), "valid-unlock-tok");
      assert.ok(fetchedUrls.some((u) => u.startsWith("/api/sessions")));
      app1.dispose();

      // Case B: embed=1 handshake rejects https://evil.example and accepts vscode-webview://
      storage.clear();
      webApi.clearStudioAuthToken();
      bridge.resetHostBridgeForTest();
      appendedToBody.length = 0;
      fetchedUrls.length = 0;
      setupGlobals("?embed=1", parentWin);

      const app2 = new AgentStudioApp(mountEl, { embed: true });
      winTarget.dispatch("message", {
        source: parentWin,
        origin: "https://evil.example",
        data: { type: "agentStudio:authToken", token: "hijacked" },
      });
      assert.equal(webApi.getStudioAuthToken(), null);

      winTarget.dispatch("message", {
        source: parentWin,
        origin: "vscode-webview://ext-host-1",
        data: { type: "agentStudio:authToken", token: "embed-tok-1" },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(webApi.getStudioAuthToken(), "embed-tok-1");
      assert.ok(parentPosted.every((p) => p.origin !== "*"));
      assert.ok(
        parentPosted.some(
          (p) =>
            p.origin === "vscode-webview://ext-host-1" &&
            (p.msg as Record<string, unknown>)?.type === "agentStudio:frameReady"
        )
      );
      app2.dispose();

      // Case C: agentStudio:hostReady pins expectedParentOrigin even when StudioPanel sends no authToken
      // and flushes queued agentStudio:frameReady to expectedParentOrigin
      storage.clear();
      webApi.clearStudioAuthToken();
      bridge.resetHostBridgeForTest();
      parentPosted.length = 0;
      setupGlobals("?embed=1", parentWin);

      const app3 = new AgentStudioApp(mountEl, { embed: true });
      assert.equal(bridge.getExpectedParentOrigin(), null);

      winTarget.dispatch("message", {
        source: parentWin,
        origin: "vscode-webview://ready-host-99",
        data: { type: "agentStudio:hostReady" },
      });
      assert.equal(bridge.getExpectedParentOrigin(), "vscode-webview://ready-host-99");
      assert.equal(webApi.getStudioAuthToken(), null);
      assert.ok(parentPosted.every((p) => p.origin === "vscode-webview://ready-host-99"));
      assert.ok(
        parentPosted.some(
          (p) =>
            p.origin === "vscode-webview://ready-host-99" &&
            (p.msg as Record<string, unknown>)?.type === "agentStudio:frameReady"
        )
      );
      app3.dispose();

      // Case D: embed=1 boot with https://<id>.vscode-cdn.net parent flushes agentStudio:frameReady
      storage.clear();
      webApi.clearStudioAuthToken();
      bridge.resetHostBridgeForTest();
      parentPosted.length = 0;
      setupGlobals("?embed=1", parentWin);

      const app4 = new AgentStudioApp(mountEl, { embed: true });
      winTarget.dispatch("message", {
        source: parentWin,
        origin: "https://remote-host-7.vscode-cdn.net",
        data: { type: "agentStudio:hostReady" },
      });
      assert.equal(
        bridge.getExpectedParentOrigin(),
        "https://remote-host-7.vscode-cdn.net"
      );
      assert.ok(
        parentPosted.some(
          (p) =>
            p.origin === "https://remote-host-7.vscode-cdn.net" &&
            (p.msg as Record<string, unknown>)?.type === "agentStudio:frameReady"
        )
      );
      app4.dispose();
    });
  });
});
