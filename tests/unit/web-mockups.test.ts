import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  ConnectionState,
  DiscoveredSessionSummary,
  EmbedScope,
  IdeFilter,
  IdeSource,
  MockupEntry,
  MockupSseEvent,
  SessionSnapshot,
} from "../../web/src/types.js";

interface WebMockupsViewExports {
  MockupsView: new (
    root: unknown,
    opts?: Record<string, unknown>
  ) => {
    setEmbedScope(scope: EmbedScope): void;
    setLiveContext(ctx: {
      snapshot?: SessionSnapshot | null;
      sessions?: DiscoveredSessionSummary[];
      connection?: ConnectionState;
    }): void;
    load(
      projectId: string,
      selectedId?: string,
      workspace?: string,
      urlSessionId?: string,
      ide?: IdeSource | IdeFilter
    ): Promise<void>;
    handleMockupSseEvent(ev: MockupSseEvent): void;
    dispose(): void;
  };
}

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
    if (resolveImport) return resolveImport(specifier);
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/snapshot.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${specifier} in web/src/state/snapshot.ts`);
  }
);
const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/feedbackUrl.ts"
);
const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/modelIndex.ts"
);
const webApi = loadTranspiledTsModule<Record<string, unknown>>("web/src/api.ts", (specifier) => {
  if (specifier === "./state/snapshot.js") return webSnapshot;
  if (specifier === "./state/modelIndex.js") return webModelIndex;
  if (specifier === "./utils.js") return webUtils;
  if (specifier === "./utils/feedbackUrl.js") return webFeedbackUrl;
  throw new Error(`Unexpected import ${specifier} in web/src/api.ts`);
});
const webQuestionCard = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/components/QuestionCard.ts",
  (specifier) => {
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "../utils/icons.js") {
      return {
        renderIcon: (name: string) => `<span data-icon="${name}" aria-hidden="true"></span>`,
        renderBrandGlyph: () => '<span data-brand-glyph aria-hidden="true"></span>',
      };
    }
    throw new Error(`Unexpected import ${specifier} in web/src/components/QuestionCard.ts`);
  }
);
const webMockupChat = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/components/MockupSessionChat.ts",
  (specifier) => {
    if (specifier === "../api.js") return webApi;
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "./QuestionCard.js") return webQuestionCard;
    throw new Error(`Unexpected import ${specifier} in web/src/components/MockupSessionChat.ts`);
  }
);
const webMockupViewports = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/mockupViewports.ts"
);
const webMockupsView = loadTranspiledTsModule<WebMockupsViewExports>(
  "web/src/views/Mockups.ts",
  (specifier) => {
    if (specifier === "../api.js") return webApi;
    if (specifier === "../components/MockupSessionChat.js") return webMockupChat;
    if (specifier === "../utils.js") return webUtils;
    if (specifier === "../utils/mockupViewports.js") return webMockupViewports;
    if (specifier === "../utils/mockupInspector.js") {
      return {
        createMockupInspector: () => ({
          setActive() {},
          reattach() {},
          destroy() {},
        }),
      };
    }
    if (specifier === "../utils/panelResizer.js") {
      return {
        attachMockupThreePaneResizers: () => ({
          sync() {},
          destroy() {},
        }),
      };
    }
    throw new Error(`Unexpected import ${specifier} in web/src/views/Mockups.ts`);
  }
);

function createMockupDomHarness() {
  const bySelector = new Map<string, Record<string, unknown>>();
  const listeners = new Map<string, Array<(ev?: unknown) => void>>();
  const timeouts = new Map<number, { fn: () => void; ms: number }>();
  const iframeSrcHistory: string[] = [];
  let nextTimerId = 1;

  const makeEl = (tag = "div", selKey?: string): Record<string, unknown> => {
    const classSet = new Set<string>();
    const attrs = new Map<string, string>();
    let srcVal = "";
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id: "",
      innerHTML: "",
      textContent: "",
      value: "",
      href: "",
      title: "",
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      scrollHeight: 200,
      scrollTop: 0,
      clientHeight: 200,
      dataset: {},
      className: "",
      style: {
        width: "",
        setProperty() {},
        removeProperty() {},
      },
      classList: {
        toggle(cls: string, force?: boolean) {
          if (force === undefined) {
            if (classSet.has(cls)) classSet.delete(cls);
            else classSet.add(cls);
          } else if (force) classSet.add(cls);
          else classSet.delete(cls);
        },
        add(cls: string) {
          classSet.add(cls);
        },
        remove(cls: string) {
          classSet.delete(cls);
        },
        contains(cls: string) {
          return classSet.has(cls);
        },
      },
      addEventListener(type: string, cb: (ev?: unknown) => void) {
        const key = `${selKey ?? tag}:${type}`;
        const arr = listeners.get(key) ?? [];
        arr.push(cb);
        listeners.set(key, arr);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, v);
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      contains: () => false,
      closest: () => null,
      matches: () => false,
      focus() {},
      scrollTo() {},
      scrollIntoView() {},
      appendChild() {},
      remove() {},
      close() {},
      querySelector(sel: string) {
        if (!bySelector.has(sel)) {
          bySelector.set(sel, makeEl(sel === ".mockup-frame" ? "iframe" : "div", sel));
        }
        return bySelector.get(sel)!;
      },
      querySelectorAll: () => [],
    };
    if (selKey === ".mockup-frame") {
      Object.defineProperty(el, "src", {
        get() {
          return srcVal;
        },
        set(v: string) {
          srcVal = v;
          iframeSrcHistory.push(v);
        },
      });
    } else {
      el.src = "";
    }
    return el;
  };

  // Pre-seed iframe element so src tracking starts immediately
  const iframeEl = makeEl("iframe", ".mockup-frame");
  bySelector.set(".mockup-frame", iframeEl);

  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;

  (globalThis as { window?: unknown }).window = {
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timeouts.delete(id);
    },
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as { document?: unknown }).document = {
    activeElement: null,
    createElement: (tag: string) => makeEl(tag),
  };

  return {
    root: makeEl("div", "root"),
    bySelector,
    listeners,
    timeouts,
    iframeEl,
    iframeSrcHistory,
    restore() {
      globalThis.fetch = origFetch;
      Date.now = origDateNow;
      (globalThis as { window?: unknown }).window = origWindow;
      (globalThis as { document?: unknown }).document = origDocument;
    },
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("BUG-66: MockupsView optimistic switching, worktree SSE, and reconnect capToken refresh", () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("switches optimistically at 0ms when capToken is fresh, avoids iframe/chat double-load, and cancels stale rapid clicks", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    const mockupsV1: MockupEntry[] = [
      {
        id: "m1",
        slug: "alpha",
        title: "Alpha",
        fileName: "mockup.html",
        url: "/api/mockup-p/cap-1/docs/mockups/alpha/mockup.html",
        mtimeMs: 1000,
        is_stub: false,
      },
      {
        id: "m2",
        slug: "beta",
        title: "Beta",
        fileName: "mockup.html",
        url: "/api/mockup-p/cap-1/docs/mockups/beta/mockup.html",
        mtimeMs: 2000,
        is_stub: false,
      },
      {
        id: "m3",
        slug: "gamma",
        title: "Gamma",
        fileName: "mockup.html",
        url: "/api/mockup-p/cap-1/docs/mockups/gamma/mockup.html",
        mtimeMs: 3000,
        is_stub: false,
      },
    ];

    const chatCalls: string[] = [];
    const listQueue: Array<ReturnType<typeof deferred<Response>>> = [];
    let autoResolveInitial = true;

    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        chatCalls.push(url);
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      if (autoResolveInitial) {
        return Promise.resolve(jsonResponse({ mockups: mockupsV1 }));
      }
      const d = deferred<Response>();
      listQueue.push(d);
      return d.promise;
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    await view.load("agent-studio", "m1", "d:/repo");
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/alpha/mockup.html?t=1000");

    // Reset counters before optimistic switch to m2
    h.iframeSrcHistory.length = 0;
    chatCalls.length = 0;
    autoResolveInitial = false;

    const switchM2Promise = view.load("agent-studio", "m2", "d:/repo");

    // Synchronously BEFORE GET /api/mockups resolves, iframe and chat start loading m2 in parallel!
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/beta/mockup.html?t=2000");
    assert.equal(h.iframeSrcHistory.length, 1);
    assert.equal(chatCalls.length, 1);
    assert.match(chatCalls[0]!, /id=m2/);

    // Reconcile m2 with identical metadata -> no redundant iframe reload or duplicate chat fetch
    assert.equal(listQueue.length, 1);
    listQueue.shift()!.resolve(jsonResponse({ mockups: mockupsV1 }));
    await switchM2Promise;

    assert.equal(h.iframeSrcHistory.length, 1, "should not double-load iframe when metadata unchanged");
    assert.equal(chatCalls.length, 1, "should not re-call sessionChat.setActiveMockup on reconcile");

    // Rapid switch: m2 -> m1 -> m3 before m1 resolves; m1 resolves AFTER m3 is active and must be ignored
    h.iframeSrcHistory.length = 0;
    chatCalls.length = 0;

    const pM1 = view.load("agent-studio", "m1", "d:/repo");
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/alpha/mockup.html?t=1000");

    const pM3 = view.load("agent-studio", "m3", "d:/repo");
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/gamma/mockup.html?t=3000");
    assert.equal(listQueue.length, 2);

    // Resolve stale m1 fetch first — must NOT revert active selection or iframe back to m1
    listQueue[0]!.resolve(jsonResponse({ mockups: mockupsV1 }));
    await pM1;
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/gamma/mockup.html?t=3000");

    // Resolve m3 fetch with rotated capToken -> updates iframe cleanly to cap-2
    const mockupsV2 = mockupsV1.map((m) => ({
      ...m,
      url: m.url!.replace("cap-1", "cap-2"),
    }));
    listQueue[1]!.resolve(jsonResponse({ mockups: mockupsV2 }));
    await pM3;
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-2/docs/mockups/gamma/mockup.html?t=3000");

    view.dispose();
  });

  it("awaits fetchMockups before navigating iframe when capToken is stale", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    let nowMs = 1_000_000;
    Date.now = () => nowMs;

    const staleMockups: MockupEntry[] = [
      {
        id: "m1",
        slug: "alpha",
        title: "Alpha",
        fileName: "mockup.html",
        url: "/api/mockup-p/cap-stale/docs/mockups/alpha/mockup.html",
        mtimeMs: 1000,
      },
      {
        id: "m2",
        slug: "beta",
        title: "Beta",
        fileName: "mockup.html",
        url: "/api/mockup-p/cap-stale/docs/mockups/beta/mockup.html",
        mtimeMs: 2000,
      },
    ];
    const freshMockups: MockupEntry[] = staleMockups.map((m) => ({
      ...m,
      url: m.url!.replace("cap-stale", "cap-fresh"),
    }));

    let pendingList: ReturnType<typeof deferred<Response>> | null = null;
    let initial = true;
    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      if (initial) {
        initial = false;
        return Promise.resolve(jsonResponse({ mockups: staleMockups }));
      }
      pendingList = deferred<Response>();
      return pendingList.promise;
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    await view.load("agent-studio", "m1", "d:/repo");
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-stale/docs/mockups/alpha/mockup.html?t=1000");

    // Advance clock past CAP_TOKEN_REFRESH_THRESHOLD_MS (600_000ms)
    nowMs += 650_000;
    const pSwitch = view.load("agent-studio", "m2", "d:/repo");

    // Stale token MUST NOT be navigated optimistically
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-stale/docs/mockups/alpha/mockup.html?t=1000");

    pendingList!.resolve(jsonResponse({ mockups: freshMockups }));
    await pSwitch;
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-fresh/docs/mockups/beta/mockup.html?t=2000");

    view.dispose();
  });

  it("accepts worktree SSE asset events when currentWorkspace is set despite projectId mismatch, while preserving embed IDE filter", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "docs/mockups/hero/mockup.html",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: "/api/mockup-p/cap-wt/docs/mockups/hero/mockup.html",
              mtimeMs: 1000,
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    view.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "d:/worktrees/ux-redesign",
    });
    await view.load(
      "agent-studio-ux-redesign-human-usability",
      "docs/mockups/hero/mockup.html",
      "d:/worktrees/ux-redesign"
    );

    // Event carrying foreign-IDE activity in embedMode must strip foreign activity/dispatcher while still processing non-activity reasons (asset)
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-21T23:10:00.000Z",
      mockupId: "docs/mockups/hero/mockup.html",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["asset", "activity"],
      assetMtimeMs: 4444,
      activity: {
        mockupId: "docs/mockups/hero/mockup.html",
        slug: "hero",
        phase: "working",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        ide: "claude-code",
        headline: "Editing",
        startedAtMs: 1000,
        updatedAtMs: 2000,
      },
    });
    const liveHudAfterForeign = h.bySelector.get("[data-mockup-live-hud]")!;
    assert.equal(liveHudAfterForeign.hidden, true, "Foreign-IDE activity must be stripped in embedMode");
    const foreignDebounce = Array.from(h.timeouts.values()).find((t) => t.ms === 180);
    assert.ok(foreignDebounce, "Non-activity asset reload must still proceed when foreign activity is stripped");
    foreignDebounce!.fn();
    assert.equal(
      h.iframeEl.src,
      "/api/mockup-p/cap-wt/docs/mockups/hero/mockup.html?t=4444"
    );

    // Worktree event where team.yaml projectId ('agent-studio') != projects.json id ('agent-studio-ux-redesign-human-usability')
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-21T23:10:01.000Z",
      mockupId: "docs/mockups/hero/mockup.html",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["asset"],
      assetMtimeMs: 5555,
      activity: {
        mockupId: "docs/mockups/hero/mockup.html",
        slug: "hero",
        phase: "working",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        ide: "antigravity",
        headline: "Updated",
        startedAtMs: 1000,
        updatedAtMs: 2000,
      },
    });

    const debounce = Array.from(h.timeouts.values()).find((t) => t.ms === 180);
    assert.ok(debounce, "Expected 180ms debounced asset reload for worktree SSE event");
    debounce!.fn();
    assert.equal(
      h.iframeEl.src,
      "/api/mockup-p/cap-wt/docs/mockups/hero/mockup.html?t=5555"
    );

    view.dispose();
  });

  it("handles standalone projectId mismatch by accepting loaded mockupId and dropping unknown mockupId", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "m1",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html",
              mtimeMs: 1000,
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    await view.load("proj-a", "m1", "");

    // Unknown mockupId from another project -> dropped
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-21T23:12:00.000Z",
      mockupId: "m-other",
      projectId: "proj-b",
      reasons: ["asset"],
      assetMtimeMs: 3333,
    });
    assert.equal(Array.from(h.timeouts.values()).some((t) => t.ms === 180), false);

    // Loaded mockupId ('m1') even with mismatched projectId -> accepted
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-21T23:12:01.000Z",
      mockupId: "m1",
      projectId: "proj-b",
      reasons: ["asset"],
      assetMtimeMs: 6666,
    });
    const debounce = Array.from(h.timeouts.values()).find((t) => t.ms === 180);
    assert.ok(debounce);
    debounce!.fn();
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html?t=6666");

    view.dispose();
  });

  it("refreshes capToken on SSE reconnect and before asset reload when lastListRefreshAt is reset", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    let capToken = "cap-old";
    let listFetchCount = 0;
    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      listFetchCount++;
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "m1",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: `/api/mockup-p/${capToken}/docs/mockups/hero/mockup.html`,
              mtimeMs: 1000,
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    await view.load("agent-studio", "m1", "d:/repo");
    view.setLiveContext({ connection: "live" });
    assert.equal(listFetchCount, 1);
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-old/docs/mockups/hero/mockup.html?t=1000");

    // Simulate server restart: SSE drops -> reconnecting -> connecting -> live
    capToken = "cap-restarted";
    view.setLiveContext({ connection: "reconnecting" });
    view.setLiveContext({ connection: "connecting" });
    view.setLiveContext({ connection: "live" });

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(listFetchCount, 2, "SSE reconnect should refresh gallery & capTokens");
    assert.equal(
      h.iframeEl.src,
      "/api/mockup-p/cap-restarted/docs/mockups/hero/mockup.html?t=1000"
    );
    const rawLink = h.bySelector.get("[data-mockup-open-raw]")!;
    assert.equal(rawLink.href, "/api/mockup-p/cap-restarted/docs/mockups/hero/mockup.html");

    // Subsequent drop before refresh finishes: asset reload must fetch fresh capToken when lastListRefreshAt === 0
    capToken = "cap-after-second-drop";
    view.setLiveContext({ connection: "offline" });
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-21T23:15:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["asset"],
      assetMtimeMs: 7777,
    });
    const debounce = Array.from(h.timeouts.values()).find((t) => t.ms === 180);
    assert.ok(debounce, "Expected 180ms asset debounce timer");
    debounce!.fn();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(listFetchCount, 3, "reloadIframe should call refreshBeforeReloadIframe when lastListRefreshAt === 0");
    assert.equal(
      h.iframeEl.src,
      "/api/mockup-p/cap-after-second-drop/docs/mockups/hero/mockup.html?t=7777"
    );

    view.dispose();
  });
});

describe("S1-189 Live Designer HUD, In-Place controls.json Hot-Reload & Embed Scoping", () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("hot-reloads controls.json in-place without reloading iframe.src and pulses .is-reloading", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    const postedMessages: unknown[] = [];
    (h.iframeEl as Record<string, unknown>).contentWindow = {
      postMessage(msg: unknown) {
        postedMessages.push(msg);
      },
    };

    let controlsTheme = "dark";
    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "m1",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html",
              mtimeMs: 1000,
              controls: {
                schemaVersion: 1,
                controls: [
                  {
                    id: "theme",
                    label: "Theme",
                    type: "segmented",
                    default: controlsTheme,
                    options: [
                      { value: "dark", label: "Dark" },
                      { value: "light", label: "Light" },
                    ],
                  },
                ],
              },
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    await view.load("agent-studio", "m1", "d:/repo");
    assert.equal(h.iframeEl.src, "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html?t=1000");

    h.iframeSrcHistory.length = 0;
    postedMessages.length = 0;
    controlsTheme = "light";

    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:20:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["controls"],
      controlsMtimeMs: 2222,
    });

    assert.equal(h.iframeSrcHistory.length, 0, "controls SSE must NOT reload iframe.src");
    assert.equal(
      postedMessages.length,
      0,
      "controls SSE must await refreshGalleryOnly() before rendering controls or pulsing"
    );

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.iframeSrcHistory.length, 0, "gallery refresh for controls must NOT reload iframe.src");
    assert.equal(postedMessages.length, 1, "controls SSE must render/post updated controls once after refresh");
    const lastMsg = postedMessages[0] as { type?: string; values?: Record<string, unknown> };
    assert.equal(lastMsg.type, "as:mockup:setControls");
    assert.equal(lastMsg.values?.theme, "light", "posted controls must reflect freshly fetched theme");

    const liveHud = h.bySelector.get("[data-mockup-live-hud]")!;
    const revPill = h.bySelector.get("[data-mockup-autoreload-toggle]")!;
    const revLabel = h.bySelector.get("[data-mockup-rev-label]")!;
    const revCls = revPill.classList as { contains(c: string): boolean };
    assert.equal(liveHud.hidden, true, "Idle HUD stays hidden to avoid 600ms layout bounce");
    assert.equal(revCls.contains("is-reloading"), true, ".msc-rev-pill pulses when HUD is idle");
    assert.equal(revLabel.textContent, "Controls updated");

    // 600ms pulse timer clears .is-reloading cleanly
    const pulseTimer = Array.from(h.timeouts.values()).find((t) => t.ms === 600);
    assert.ok(pulseTimer, "Expected 600ms reload pulse timer");
    pulseTimer!.fn();
    assert.equal(revCls.contains("is-reloading"), false);
    assert.equal(liveHud.hidden, true, "HUD remains hidden once pulse finishes while idle");

    view.dispose();
  });

  it("renders [data-mockup-live-hud] with thinking, tool, progressbar, and dispatcher chip, and enforces embed=1 filtering", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 0,
            activePrompt: null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "m1",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html",
              mtimeMs: 1000,
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    view.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "d:/repo",
    });
    await view.load("agent-studio", "m1", "d:/repo");

    const liveHud = h.bySelector.get("[data-mockup-live-hud]")!;
    assert.equal(liveHud.hidden, true, "HUD hidden initially when idle");

    // Active thinking + stepProgress + same-IDE dispatcher
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:25:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["activity"],
      activity: {
        mockupId: "m1",
        slug: "hero",
        phase: "thinking",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        ide: "antigravity",
        headline: "Refining hero spacing",
        startedAtMs: 1000,
        updatedAtMs: 2000,
        activeTool: "edit_file",
        thinkingPreview: "Tuning Fold 7 hinge alignment",
        stepProgress: { done: 2, total: 5, activeLabel: "Tune responsive CSS" },
        dispatcher: {
          state: "watching",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup Dispatcher",
          ide: "antigravity",
          updatedAtMs: 2000,
          headline: "Watching for feedback",
        },
      },
    });

    assert.equal(liveHud.hidden, false);
    const hudHtml = String(liveHud.innerHTML);
    assert.match(hudHtml, /Thinking/);
    assert.match(hudHtml, /edit_file/);
    assert.match(hudHtml, /Tuning Fold 7 hinge alignment/);
    assert.match(hudHtml, /role="progressbar"/);
    assert.match(hudHtml, /aria-valuenow="2"/);
    assert.match(hudHtml, /aria-valuemax="5"/);
    assert.match(hudHtml, /2\/5/);
    assert.match(hudHtml, /Watching for feedback/);

    // Cross-IDE dispatcher (claude-code in antigravity embed) must be stripped even if activity.ide matches
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:26:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["activity"],
      activity: {
        mockupId: "m1",
        slug: "hero",
        phase: "working",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        ide: "antigravity",
        headline: "Writing mockup",
        startedAtMs: 1000,
        updatedAtMs: 3000,
        dispatcher: {
          state: "dispatching",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup Dispatcher",
          ide: "claude-code",
          updatedAtMs: 3000,
          headline: "Cross-IDE leak",
        },
      },
    });
    assert.doesNotMatch(String(liveHud.innerHTML), /Dispatching @ux-designer/);

    // Asset reload at 180ms toggles .is-reloading on HUD
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:27:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["asset"],
      assetMtimeMs: 9999,
    });
    const assetDebounce = Array.from(h.timeouts.values()).find((t) => t.ms === 180);
    assert.ok(assetDebounce, "Expected 180ms asset debounce");
    assetDebounce!.fn();
    assert.equal(
      (liveHud.classList as { contains(c: string): boolean }).contains("is-reloading"),
      true
    );

    view.dispose();
  });

  it("ships WCAG AA light/dark, Fold 7 3-tier, reduced-motion, and forced-colors CSS for live HUD and dispatcher pill", () => {
    const viewsCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/views.css"), "utf8");
    const mockupsCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/mockups.css"), "utf8");
    const responsiveCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/responsive.css"), "utf8");
    const themeCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/mcp-app-theme.css"), "utf8");

    assert.match(viewsCss, /\.mk-live-hud\b/);
    assert.match(viewsCss, /\.msc-dispatcher-pill\b/);
    assert.match(viewsCss, /@container mockups-stage \(inline-size < 720px\)/);
    assert.match(mockupsCss, /@media \(max-width: 639px\)/);
    assert.match(mockupsCss, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(mockupsCss, /\.mk-ctrl-select,\s*\.mk-ctrl-range/);
    assert.match(responsiveCss, /@media \(forced-colors: active\)/);
    assert.match(responsiveCss, /\.mk-hud-progress-fill/);
    assert.match(responsiveCss, /\.mk-live-hud\.is-reloading\s*\{\s*border-bottom:\s*2px solid Highlight;/);
    assert.match(themeCss, /:root\[data-theme="light"\] \.mk-live-hud/);
    assert.match(themeCss, /:root\[data-theme="light"\] \.msc-dispatcher-pill/);
  });

  it("renders accessible live HUD region/status, aria-valuetext, dynamic dispatcher targetAgentId, and preserves open prompt on concurrent activity", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    const openPrompt = {
      id: "pr-concurrent",
      agentId: "architect",
      agentLabel: "Architect",
      kind: "question" as const,
      title: "Approve token?",
      questions: [],
      blockingToolCall: true,
      status: "pending" as const,
      mockupId: "m1",
      mockupSlug: "hero",
      ts: "2026-12-28T06:00:00.000Z",
    };

    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: 1,
            activePrompt: openPrompt,
            availableTargets: [],
            activity: null,
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "m1",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html",
              mtimeMs: 1000,
              active_prompt: openPrompt,
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    await view.load("agent-studio", "m1", "d:/repo");

    const rootHtml = String(h.root.innerHTML);
    assert.match(rootHtml, /data-mockup-live-hud role="region" aria-label="Designer live status"/);
    assert.match(rootHtml, /data-mk-hud-live role="status" aria-live="polite"/);

    // Concurrent activity event (without "prompt" reason) must NOT clear open active_prompt
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:05:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["activity"],
      activity: {
        mockupId: "m1",
        slug: "hero",
        phase: "thinking",
        active: true,
        agentId: "frontend-engineer",
        agentLabel: "Frontend Engineer",
        headline: "Tuning CSS",
        startedAtMs: 1000,
        updatedAtMs: Date.parse("2026-12-28T06:05:00.000Z"),
        stepProgress: { done: 2, total: 4, activeLabel: "Verify Fold 7" },
        dispatcher: {
          state: "dispatching",
          agentId: "mockup-dispatcher",
          agentLabel: "Mockup Dispatcher",
          targetAgentId: "frontend-engineer",
          updatedAtMs: Date.parse("2026-12-28T06:05:00.000Z"),
          headline: "Dispatching @frontend-engineer",
        },
      },
    });

    const liveHud = h.bySelector.get("[data-mockup-live-hud]")!;
    const hudHtml = String(liveHud.innerHTML);
    assert.match(hudHtml, /aria-valuetext="2 of 4: Verify Fold 7"/);
    assert.match(hudHtml, /Dispatching @frontend-engineer/);
    const promptDock = h.bySelector.get("[data-msc-prompt-dock]")!;
    assert.equal(promptDock.hidden, false, "Concurrent activity SSE must preserve open prompt dock");

    view.dispose();
  });

  it("does not speculatively clear active_prompt on prompt SSE with undefined or thinking activity, and triggers authoritative refresh once", async () => {
    const h = createMockupDomHarness();
    cleanup = () => h.restore();

    const openPrompt = {
      id: "pr-host",
      agentId: "ux-designer",
      agentLabel: "UX Designer",
      kind: "question" as const,
      title: "Confirm layout?",
      questions: [],
      blockingToolCall: true,
      status: "pending" as const,
      ide: "antigravity" as const,
      mockupId: "m1",
      mockupSlug: "hero",
      ts: "2026-12-28T06:00:00.000Z",
    };

    let serverHasPrompt = true;
    const mockupsCalls: string[] = [];
    const chatCalls: string[] = [];

    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/mockups/chat")) {
        chatCalls.push(url);
        return Promise.resolve(
          jsonResponse({
            ok: true,
            messages: [],
            unreadCount: serverHasPrompt ? 1 : 0,
            activePrompt: serverHasPrompt ? openPrompt : null,
            availableTargets: [],
            activity: null,
          })
        );
      }
      mockupsCalls.push(url);
      return Promise.resolve(
        jsonResponse({
          mockups: [
            {
              id: "m1",
              slug: "hero",
              title: "Hero",
              fileName: "mockup.html",
              url: "/api/mockup-p/cap-1/docs/mockups/hero/mockup.html",
              mtimeMs: 1000,
              unread_count: serverHasPrompt ? 1 : 0,
              active_prompt: serverHasPrompt ? openPrompt : null,
            },
          ],
        })
      );
    }) as typeof fetch;

    const view = new webMockupsView.MockupsView(h.root);
    view.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "d:/repo",
    });
    await view.load("agent-studio", "m1", "d:/repo", undefined, "antigravity");
    await Promise.resolve();
    await Promise.resolve();

    const promptDock = h.bySelector.get("[data-msc-prompt-dock]")!;
    assert.equal(promptDock.hidden, false);

    // 1. embed=1 stripped foreign activity: reasons=["prompt"], activity=undefined
    mockupsCalls.length = 0;
    chatCalls.length = 0;
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:10:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["prompt"],
      activity: undefined,
    });
    assert.equal(
      promptDock.hidden,
      false,
      "reasons=['prompt'] with activity=undefined must not speculatively clear open prompt"
    );
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(mockupsCalls.length, 1);
    assert.equal(chatCalls.length, 1);
    assert.match(mockupsCalls[0]!, /ide=antigravity/);
    assert.match(chatCalls[0]!, /ide=antigravity/);
    assert.equal(promptDock.hidden, false);

    // 2. Coalesced concurrent event: reasons=["prompt", "activity"] with phase="thinking"
    mockupsCalls.length = 0;
    chatCalls.length = 0;
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:11:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["prompt", "activity"],
      activity: {
        mockupId: "m1",
        slug: "hero",
        phase: "thinking",
        active: true,
        agentId: "ux-designer",
        agentLabel: "UX Designer",
        ide: "antigravity",
        headline: "Refining spacing",
        startedAtMs: 1000,
        updatedAtMs: 3000,
      },
    });
    assert.equal(
      promptDock.hidden,
      false,
      "reasons=['prompt','activity'] with phase='thinking' must not speculatively clear open prompt"
    );
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(mockupsCalls.length, 1);
    assert.equal(chatCalls.length, 1);
    assert.equal(promptDock.hidden, false);

    // 3. Authoritative server resolution clears prompt without duplicate chat refresh when chat+prompt combine
    serverHasPrompt = false;
    mockupsCalls.length = 0;
    chatCalls.length = 0;
    view.handleMockupSseEvent({
      type: "mockup_update",
      ts: "2026-12-28T06:12:00.000Z",
      mockupId: "m1",
      slug: "hero",
      projectId: "agent-studio",
      reasons: ["prompt", "chat"],
    });
    assert.equal(mockupsCalls.length, 1);
    assert.equal(chatCalls.length, 1, "must not duplicate refreshChatFromServer when chat and prompt combine");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(promptDock.hidden, true, "authoritative server response clears resolved prompt");

    view.dispose();
  });
});
