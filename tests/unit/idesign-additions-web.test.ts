import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import {
  COMPANION_CATALOG as BACKEND_COMPANION_CATALOG,
  computeCompanionContextTax as backendComputeCompanionContextTax,
  getArchitecturePreset,
} from "../../src/schema/methodology-presets.js";
import type {
  ArchitectureCompanions,
  ArchitectureProfile,
  BoardApiResponse,
  BoardCriticalPathReport,
  BoardCriticalPathResponse,
  CompanionCatalogEntry,
  CompanionContextTax,
  EmbedScope,
  GlossaryStatus,
  LayerScanReport,
  PatchTeamMethodologyRequest,
  ProcessProfile,
  TeamMethodologyResponse,
  WriteFitnessConfigResult,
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
    if (resolveImport) return resolveImport(specifier);
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

class FakeElement {
  tagName: string;
  id = "";
  className = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  open = false;
  returnValue = "";
  value = "";
  checked = false;
  disabled = false;
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  scrollTop = 0;
  scrollLeft = 0;
  private _innerHTML = "";
  private _textContent = "";

  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
  }

  get isConnected(): boolean {
    return this.parentNode !== null || this.tagName === "BODY";
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(html: string) {
    this._innerHTML = html;
    this.children = [];
    this.parseBasicElements(html);
  }

  get textContent(): string {
    return this._textContent || this._innerHTML.replace(/<[^>]+>/g, "");
  }

  set textContent(val: string) {
    this._textContent = val;
    this._innerHTML = val
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  private parseBasicElements(html: string): void {
    const tagRe =
      /<(button|input|select|option|form|div|span|section|aside|header|footer|details|summary|label|h1|h2|h3|g|table|thead|tbody|tr|th|td|p|pre|code)\b([^>]*)>/gi;
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(html)) !== null) {
      const tag = match[1]!;
      const attrStr = match[2] ?? "";
      const el = new FakeElement(tag);
      el.parentNode = this;
      const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1]!;
        const v = am[2] ?? "";
        el.attributes.set(k, v);
        if (k === "id") el.id = v;
        if (k === "class") el.className = v;
        if (k === "value") el.value = v;
        if (k === "checked") el.checked = true;
        if (k === "disabled") el.disabled = true;
        if (k.startsWith("data-")) {
          const camel = k
            .slice(5)
            .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
          el.dataset[camel] = v;
        }
      }
      const closeIdx = html.indexOf(`</${tag}>`, match.index + match[0].length);
      if (closeIdx > match.index) {
        const inner = html.slice(match.index + match[0].length, closeIdx);
        if (!inner.includes("<")) {
          el._textContent = inner;
        }
      }
      this.children.push(el);
    }
  }

  get classList() {
    return {
      add: (...cls: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.add(c));
        this.className = Array.from(set).join(" ");
      },
      remove: (...cls: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.delete(c));
        this.className = Array.from(set).join(" ");
      },
      toggle: (c: string, force?: boolean) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        const has = set.has(c);
        const next = force !== undefined ? force : !has;
        if (next) set.add(c);
        else set.delete(c);
        this.className = Array.from(set).join(" ");
        return next;
      },
      contains: (c: string) => this.className.split(/\s+/).filter(Boolean).includes(c),
    };
  }

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, v);
    if (k === "id") this.id = v;
    if (k === "class") this.className = v;
    if (k.startsWith("data-")) {
      const camel = k
        .slice(5)
        .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      this.dataset[camel] = v;
    }
  }

  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
    this.dispatchEvent({ type: "close" });
  }

  focus(): void {
    const g = globalThis as unknown as { document?: { activeElement?: unknown } };
    if (g.document) g.document.activeElement = this;
  }

  scrollIntoView(): void {}
  setSelectionRange(): void {}

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((f) => f !== fn)
    );
  }

  dispatchEvent(ev: Record<string, unknown>): void {
    const type = String(ev.type ?? "");
    const eventObj = {
      preventDefault: () => {},
      stopPropagation: () => {},
      target: this,
      currentTarget: this,
      ...ev,
    };
    for (const fn of this.listeners.get(type) ?? []) {
      fn(eventObj);
    }
  }

  click(): void {
    this.dispatchEvent({ type: "click" });
  }

  private matchesSimpleSelector(selector: string): boolean {
    const parts =
      selector.match(/(\[[^\]]+\]|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/g) ??
      [];
    if (parts.length === 0) return false;
    for (const part of parts) {
      if (part.startsWith("#")) {
        if (this.id !== part.slice(1)) return false;
      } else if (part.startsWith(".")) {
        if (!this.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith("[")) {
        const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (!m) return false;
        const attr = m[1]!;
        const val = m[2];
        const actual = this.attributes.get(attr);
        if (val !== undefined) {
          if (actual !== val) return false;
        } else if (!this.attributes.has(attr)) {
          return false;
        }
      } else {
        if (this.tagName !== part.toUpperCase()) return false;
      }
    }
    return true;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const ch of node.children) {
        if (ch.matchesSimpleSelector(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function installFakeDom() {
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    HTMLDialogElement: g.HTMLDialogElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLSelectElement: g.HTMLSelectElement,
    fetch: g.fetch,
  };

  const body = new FakeElement("body");
  const fakeDoc = {
    body,
    activeElement: body as unknown,
    documentElement: new FakeElement("html"),
    createElement: (tag: string) => new FakeElement(tag),
    querySelector: (sel: string) => body.querySelector(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  class FakeDialog extends FakeElement {}
  Object.defineProperty(FakeDialog.prototype, "closedBy", {
    value: "any",
    configurable: true,
  });

  const fakeWin = {
    location: { search: "", hash: "", pathname: "/", origin: "http://127.0.0.1:3847" },
    matchMedia: (q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  g.window = fakeWin;
  g.document = fakeDoc;
  g.HTMLDialogElement = FakeDialog;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;

  return {
    body,
    doc: fakeDoc,
    restore: () => {
      g.window = prev.window;
      g.document = prev.document;
      g.HTMLDialogElement = prev.HTMLDialogElement;
      g.HTMLInputElement = prev.HTMLInputElement;
      g.HTMLSelectElement = prev.HTMLSelectElement;
      g.fetch = prev.fetch;
    },
  };
}

const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
const webIcons = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/icons.ts",
  (spec) => {
    if (spec === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${spec}`);
  }
);
const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/snapshot.ts",
  (spec) => {
    if (spec === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${spec}`);
  }
);
const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/modelIndex.ts",
  (spec) => {
    if (spec === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${spec}`);
  }
);
const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/feedbackUrl.ts"
);

interface WebApiExports {
  setMcpAppTransport(client: unknown): void;
  generateFitnessConfig(
    payload: {
      project?: string;
      workspace?: string;
      format?: string;
      outPath?: string;
      dryRun?: boolean;
      force?: boolean;
      confirmOverwrite?: boolean;
    },
    opts?: { project?: string; workspace?: string; embed?: boolean }
  ): Promise<WriteFitnessConfigResult>;
  isFitnessConfigOverwriteError(err: unknown): boolean;
  FitnessConfigOverwriteError: new (
    msg: string,
    targetPath: string,
    reason: string
  ) => Error & {
    status: number;
    errorCode: string;
    path: string;
    reason: string;
  };
  runLayerScan(
    payload?: {
      project?: string;
      workspace?: string;
      baselineFile?: string;
      writeBaseline?: boolean;
      mode?: string;
    },
    opts?: { project?: string; workspace?: string; embed?: boolean }
  ): Promise<{ ok: boolean; scan: LayerScanReport; baselineWritten?: { baselineFile: string; count: number } }>;
  scaffoldGlossary(
    payload?: { project?: string; workspace?: string; force?: boolean; path?: string },
    opts?: { project?: string; workspace?: string; embed?: boolean }
  ): Promise<{ ok: boolean; result: { status: string; path: string; bytes: number }; glossaryStatus: GlossaryStatus }>;
  getBoardCriticalPath(opts?: {
    project?: string;
    workspace?: string;
    sprint?: string;
    includeDone?: boolean;
    bottleneckThreshold?: number;
    embed?: boolean;
    fallbackReport?: BoardCriticalPathReport | null;
  }): Promise<BoardCriticalPathResponse>;
  fetchBoard(opts: {
    project?: string;
    workspace?: string;
    sprint?: string;
    showDone?: boolean;
  }): Promise<BoardApiResponse>;
}

const webApi = loadTranspiledTsModule<WebApiExports>(
  "web/src/api.ts",
  (spec) => {
    if (spec === "./state/snapshot.js") return webSnapshot;
    if (spec === "./state/modelIndex.js") return webModelIndex;
    if (spec === "./utils.js") return webUtils;
    if (spec === "./utils/feedbackUrl.js") return webFeedbackUrl;
    throw new Error(`Unexpected import ${spec}`);
  }
);

function makeSampleMethodologySnapshot(
  overrides: Partial<TeamMethodologyResponse> = {}
): TeamMethodologyResponse {
  const idesign = getArchitecturePreset("idesign").profile as unknown as ArchitectureProfile;
  idesign.fitnessFunctions = { mode: "warn", linter: "builtin-ts" };
  idesign.companions = {
    appmap: { enabled: true },
    d2: { enabled: false },
    serena: { enabled: false },
    excalidraw: { enabled: false },
    codescene: { enabled: false },
  };
  idesign.glossary = {
    enabled: false,
    path: "docs/GLOSSARY.md",
    maxBytes: 4096,
  };
  const proc: ProcessProfile = {
    preset: "idesign-project-design",
    summary: "IDesign Project Design",
    phases: [
      {
        id: "volatility-analysis",
        name: "Volatility Analysis",
        boardStage: "ready",
        ownerRoles: ["architect"],
        requiredArtifacts: ["volatility-axes"],
        exitCriteria: ["Mapped"],
        advisoryOnly: true,
      },
    ],
    ceremonyPolicy: {
      defaultTier: "standard",
      skipInterviewWhenSpecExists: true,
      intentLevelPlansOnly: true,
      reverseConsistencyCheck: true,
      advisoryStageGates: true,
    },
    projectDesign: {
      enabled: true,
      showCriticalPath: true,
      earnedValue: true,
      bottleneckThreshold: 3,
    },
  };

  return {
    ok: true,
    projectId: "agent-studio",
    projectRoot: "/repo/agent-studio",
    workspaceRoot: "/repo/agent-studio",
    configured: true,
    architecture: idesign,
    process: proc,
    presets: { architecture: [], process: [] },
    fitness: {
      stack: "node",
      recommendations: [],
      configured: {
        mode: "warn",
        linter: "builtin-ts",
        resolvedLinter: "builtin-ts",
        installed: true,
        configPresent: false,
        baselinePresent: false,
      },
    },
    appmap: {
      configPresent: true,
      configPath: "appmap.yml",
      goldTracesPresent: true,
      goldTracesDir: "gold_traces",
      skillsInstalled: ["appmap-review"],
      missingSkills: [],
      skillLocations: {},
    },
    companions: {
      catalog: BACKEND_COMPANION_CATALOG.map((c) => ({ ...c })),
      configured: idesign.companions,
      contextTax: backendComputeCompanionContextTax(
        idesign.companions as Parameters<typeof backendComputeCompanionContextTax>[0]
      ) as CompanionContextTax,
    },
    glossaryStatus: {
      enabled: false,
      path: "docs/GLOSSARY.md",
      exists: false,
      bytes: 0,
      maxBytes: 4096,
      status: "disabled",
      warnings: [],
    },
    builtinLayerScan: {
      ok: true,
      mode: "warn",
      scannedFiles: 42,
      scannedEdges: 95,
      asyncOrEventEdges: 3,
      baselineSuppressed: 1,
      suppressedCount: 1,
      skippedSymlinks: 0,
      truncated: false,
      violations: [],
      status: "pass",
    },
    builtinLayerScanError: null,
    recommendations: {
      stack: "node",
      fitness: [],
      appmap: {
        configPresent: true,
        configPath: "appmap.yml",
        goldTracesPresent: true,
        goldTracesDir: "gold_traces",
        skillsInstalled: ["appmap-review"],
        missingSkills: [],
        skillLocations: {},
      },
    },
    callChainValidation: { ok: true, enabled: true, issues: [] },
    compiledPreview: {
      markdown: "## Architecture & Process Profile",
      chars: 32,
      estTokens: 8,
      maxChars: 1800,
    },
    ...overrides,
  };
}

function makeSampleCpmReport(
  overrides: Partial<BoardCriticalPathReport> = {}
): BoardCriticalPathReport {
  return {
    ok: true,
    sprint: "S1",
    hasCycle: false,
    cycles: [],
    bottleneckThreshold: 3,
    projectDuration: 8,
    criticalPathLength: 8,
    criticalRemainingPoints: 5,
    criticalPath: ["S1-101", "S1-102"],
    ignoredDeps: [],
    items: [
      {
        id: "S1-101",
        title: "Core API",
        type: "story",
        role: "backend",
        state: "done",
        sprint: "S1",
        points: 3,
        remainingDuration: 0,
        deps: [],
        ignoredDeps: [],
        ES: 0,
        EF: 0,
        LS: 0,
        LF: 0,
        totalFloat: 0,
        isCritical: true,
        downstreamCount: 4,
        transitiveDownstreamCount: 5,
        isBottleneck: true,
      },
      {
        id: "S1-102",
        title: "Critical UI",
        type: "story",
        role: "frontend",
        state: "dev",
        sprint: "S1",
        points: 5,
        remainingDuration: 5,
        deps: ["S1-101"],
        ignoredDeps: [],
        ES: 0,
        EF: 5,
        LS: 0,
        LF: 5,
        totalFloat: 0,
        isCritical: true,
        downstreamCount: 0,
        transitiveDownstreamCount: 0,
        isBottleneck: false,
      },
      {
        id: "S1-103",
        title: "Parallel Polish",
        type: "task",
        role: "frontend",
        state: "ready",
        sprint: "S1",
        points: 2,
        remainingDuration: 2,
        deps: [],
        ignoredDeps: [],
        ES: 0,
        EF: 2,
        LS: 3,
        LF: 5,
        totalFloat: 3,
        isCritical: false,
        downstreamCount: 0,
        transitiveDownstreamCount: 0,
        isBottleneck: false,
      },
    ],
    evm: {
      plannedPoints: 10,
      earnedPoints: 3,
      inProgressPoints: 5,
      remainingPoints: 7,
      completionRatio: 0.3,
      spi: 0.65,
      criticalPathLength: 8,
      criticalRemainingPoints: 5,
      blockedCriticalCount: 1,
    },
    ...overrides,
  };
}

describe("Web Studio IDesign Additions (S1-166)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    webApi.setMcpAppTransport(null);
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("keeps client COMPANION_CATALOG and computeCompanionContextTax in 1-to-1 parity with backend", () => {
    const panelMod = loadTranspiledTsModule<{
      COMPANION_CATALOG: readonly CompanionCatalogEntry[];
      computeCompanionContextTax: (
        companions?: ArchitectureCompanions | null
      ) => CompanionContextTax;
    }>("web/src/views/TeamMethodologyPanel.ts", (spec) => {
      if (spec === "../api.js") return webApi;
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      throw new Error(`Unexpected import ${spec}`);
    });

    assert.deepEqual(
      panelMod.COMPANION_CATALOG.map((c) => ({
        id: c.id,
        kind: c.kind,
        estTokens: c.estTokens,
        heavyMcp: c.heavyMcp,
      })),
      BACKEND_COMPANION_CATALOG.map((c) => ({
        id: c.id,
        kind: c.kind,
        estTokens: c.estTokens,
        heavyMcp: c.heavyMcp,
      }))
    );

    const cases: ArchitectureCompanions[] = [
      {},
      { appmap: { enabled: true }, d2: { enabled: true } },
      { serena: { enabled: true } },
      { serena: { enabled: true }, excalidraw: { enabled: true } },
      {
        serena: { enabled: true },
        excalidraw: { enabled: true },
        codescene: { enabled: true },
      },
    ];
    for (const c of cases) {
      const clientTax = panelMod.computeCompanionContextTax(c);
      const serverTax = backendComputeCompanionContextTax(
        c as Parameters<typeof backendComputeCompanionContextTax>[0]
      );
      assert.equal(clientTax.level, serverTax.level);
      assert.equal(clientTax.enabledMcpCount, serverTax.enabledMcpCount);
      assert.equal(clientTax.totalEstTokens, serverTax.totalEstTokens);
      assert.deepEqual(clientTax.enabledMcpIds, serverTax.enabledMcpIds);
    }
  });

  it("parses 409 FITNESS_CONFIG_OVERWRITE_REQUIRED, forwards embed=1 on critical-path, and enforces MCP App read-only guards", async () => {
    const g = globalThis as unknown as { fetch: unknown };
    const prevFetch = g.fetch;
    cleanups.push(() => {
      g.fetch = prevFetch;
    });

    const requestedUrls: string[] = [];
    g.fetch = async (url: string) => {
      requestedUrls.push(url);
      if (url.startsWith("/api/team/methodology/generate-fitness")) {
        return {
          ok: false,
          status: 409,
          statusText: "Conflict",
          text: async () =>
            JSON.stringify({
              ok: false,
              errorCode: "FITNESS_CONFIG_OVERWRITE_REQUIRED",
              path: ".dependency-cruiser.cjs",
              reason: "Unmanaged custom rule file exists",
              error: "Existing file would be overwritten",
            }),
        };
      }
      if (url.startsWith("/api/board/critical-path")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            ok: true,
            projectId: "agent-studio",
            sprint: "S1",
            projectDesignEnabled: true,
            report: makeSampleCpmReport(),
          }),
        };
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    await assert.rejects(
      () =>
        webApi.generateFitnessConfig(
          { format: "dependency-cruiser" },
          { project: "agent-studio", embed: true }
        ),
      (err: unknown) => {
        assert.equal(webApi.isFitnessConfigOverwriteError(err), true);
        const e = err as { path: string; reason: string; errorCode: string };
        assert.equal(e.errorCode, "FITNESS_CONFIG_OVERWRITE_REQUIRED");
        assert.equal(e.path, ".dependency-cruiser.cjs");
        assert.equal(e.reason, "Unmanaged custom rule file exists");
        return true;
      }
    );

    const cpm = await webApi.getBoardCriticalPath({
      project: "agent-studio",
      workspace: "/repo/agent-studio",
      sprint: "S1",
      includeDone: true,
      bottleneckThreshold: 4,
      embed: true,
    });
    assert.equal(cpm.projectDesignEnabled, true);
    assert.equal(cpm.report.criticalPathLength, 8);
    assert.match(requestedUrls[1] ?? "", /embed=1/);
    assert.match(requestedUrls[1] ?? "", /includeDone=1/);
    assert.match(requestedUrls[1] ?? "", /bottleneckThreshold=4/);

    // MCP App read-only enforcement + app_get_board criticalPath fallback
    webApi.setMcpAppTransport({
      callServerTool: async ({ name }: { name: string }) => {
        assert.equal(name, "app_get_board");
        return {
          structuredContent: {
            project: { id: "agent-studio" },
            criticalPath: makeSampleCpmReport({ criticalPathLength: 13 }),
          },
        };
      },
    });

    await assert.rejects(
      () => webApi.generateFitnessConfig({ format: "auto" }),
      /read-only in MCP App mode/i
    );
    await assert.rejects(
      () => webApi.runLayerScan({ writeBaseline: true }),
      /read-only in MCP App mode/i
    );
    await assert.rejects(
      () => webApi.scaffoldGlossary({ path: "docs/GLOSSARY.md" }),
      /read-only in MCP App mode/i
    );

    const mcpCpm = await webApi.getBoardCriticalPath({ project: "agent-studio" });
    assert.equal(mcpCpm.projectDesignEnabled, true);
    assert.equal(mcpCpm.report.criticalPathLength, 13);
  });

  it("renders companions tax meter, non-destructive glossary/threshold inputs, 409 codegen dialog, and full PATCH payload", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    const patchPayloads: PatchTeamMethodologyRequest[] = [];
    let codegenAttempt = 0;
    const snap = makeSampleMethodologySnapshot({
      builtinLayerScan: null,
      builtinLayerScanError: "<img src=x onerror=alert(1)>",
    });

    const mockedApi = {
      ...webApi,
      getTeamMethodology: async () => snap,
      patchTeamMethodology: async (payload: PatchTeamMethodologyRequest) => {
        patchPayloads.push(payload);
        return {
          ...snap,
          warnings: [],
          architecture: {
            ...snap.architecture,
            ...(payload.architecture ?? {}),
          },
          process: {
            ...snap.process,
            ...(payload.process ?? {}),
          },
        };
      },
      runLayerScan: async () => ({
        ok: true,
        scan: {
          ok: true,
          mode: "warn" as const,
          scannedFiles: 12,
          scannedEdges: 24,
          asyncOrEventEdges: 1,
          baselineSuppressed: 0,
          suppressedCount: 0,
          skippedSymlinks: 0,
          truncated: false,
          violations: [],
          status: "pass" as const,
        },
      }),
      generateFitnessConfig: async (payload: {
        force?: boolean;
        confirmOverwrite?: boolean;
      }) => {
        codegenAttempt += 1;
        if (!payload.force) {
          throw new webApi.FitnessConfigOverwriteError(
            "Conflict",
            ".dependency-cruiser.cjs",
            "Existing <script>alert(1)</script> file"
          );
        }
        return {
          ok: true as const,
          format: "dependency-cruiser" as const,
          outPath: ".dependency-cruiser.cjs",
          content: "module.exports = {};",
          hash: "abc123def456",
          status: "overwritten" as const,
          ruleCount: 5,
          asyncOrEventCount: 2,
          wrote: true,
        };
      },
      scaffoldGlossary: async () => ({
        ok: true,
        result: { status: "created", path: "docs/DOMAIN.md", bytes: 420 },
        glossaryStatus: {
          enabled: true,
          path: "docs/DOMAIN.md",
          exists: true,
          bytes: 420,
          maxBytes: 4096,
          status: "ok" as const,
          warnings: [],
        },
      }),
    };

    const panelMod = loadTranspiledTsModule<{
      TeamMethodologyPanel: new () => {
        mount(el: unknown): void;
        setContext(ctx: {
          projectId: string;
          workspace: string;
          team: null;
          embedScope: EmbedScope;
          showGuides: boolean;
        }): void;
        load(force?: boolean): Promise<void>;
        saveChanges(sync: boolean): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/TeamMethodologyPanel.ts", (spec) => {
      if (spec === "../api.js") return mockedApi;
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      throw new Error(`Unexpected import ${spec}`);
    });

    const host = new FakeElement("div");
    const panel = new panelMod.TeamMethodologyPanel();
    cleanups.push(() => panel.dispose());
    panel.mount(host);
    panel.setContext({
      projectId: "agent-studio",
      workspace: "/repo/agent-studio",
      team: null,
      embedScope: {
        embedMode: false,
        lockedIde: null,
        lockedWorkspace: "",
        mcpAppMode: false,
      },
      showGuides: false,
    });
    await panel.load(true);

    // Escaped builtinLayerScanError & built-in scan buttons present
    assert.ok(!host.innerHTML.includes("<img src=x"), "layer scan error must be escaped");
    assert.match(host.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.ok(host.querySelector("[data-pa-run-layer-scan]"));
    assert.ok(host.querySelector("[data-pa-write-layer-baseline]"));

    // Companion toggles update live Context-Tax meter: green -> amber -> red
    assert.match(
      host.querySelector("[data-pa-tax-badge]")?.className ?? "",
      /is-green/
    );
    const serenaToggle = host.querySelector('[data-pa-companion-toggle="serena"]');
    assert.ok(serenaToggle);
    serenaToggle.checked = true;
    serenaToggle.dispatchEvent({ type: "change" });

    const excalidrawToggle = host.querySelector('[data-pa-companion-toggle="excalidraw"]');
    assert.ok(excalidrawToggle);
    excalidrawToggle.checked = true;
    excalidrawToggle.dispatchEvent({ type: "change" });
    assert.match(
      host.querySelector("[data-pa-tax-badge]")?.className ?? "",
      /is-amber/
    );

    const codesceneToggle = host.querySelector('[data-pa-companion-toggle="codescene"]');
    assert.ok(codesceneToggle);
    codesceneToggle.checked = true;
    codesceneToggle.dispatchEvent({ type: "change" });
    assert.match(
      host.querySelector("[data-pa-tax-badge]")?.className ?? "",
      /is-red/
    );

    // Non-destructive glossary path & threshold input (same DOM node stays intact without full render())
    const glossaryToggle = host.querySelector("[data-pa-glossary-toggle]");
    assert.ok(glossaryToggle);
    glossaryToggle.checked = true;
    glossaryToggle.dispatchEvent({ type: "change" });

    const glossaryInputBefore = host.querySelector("[data-pa-glossary-path]");
    assert.ok(glossaryInputBefore);
    glossaryInputBefore.value = "docs/DOMAIN.md";
    glossaryInputBefore.dispatchEvent({ type: "input" });
    assert.equal(
      host.querySelector("[data-pa-glossary-path]"),
      glossaryInputBefore,
      "glossary path input must not destroy/re-render DOM on input"
    );

    const pdThresholdBefore = host.querySelector("[data-pa-pd-threshold]");
    assert.ok(pdThresholdBefore);
    pdThresholdBefore.value = "5";
    pdThresholdBefore.dispatchEvent({ type: "input" });
    assert.equal(
      host.querySelector("[data-pa-pd-threshold]"),
      pdThresholdBefore,
      "bottleneckThreshold input must not destroy/re-render DOM on input"
    );

    // Scaffold Glossary updates status pill
    host.querySelector("[data-pa-scaffold-glossary]")?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.match(
      host.querySelector("[data-pa-glossary-status-pill]")?.textContent ?? "",
      /ok/i
    );

    // Run Layer Scan & Write Baseline UI flows
    host.querySelector("[data-pa-run-layer-scan]")?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.match(host.innerHTML, /PASS · 0 violation\(s\)/);
    host.querySelector("[data-pa-write-layer-baseline]")?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.match(host.innerHTML, /PASS · 0 violation\(s\)/);

    // 409 FITNESS_CONFIG_OVERWRITE_REQUIRED modal flow + XSS escaping + no focus theft
    const writeBtn = host.querySelector("[data-pa-codegen-write]");
    assert.ok(writeBtn);
    writeBtn.focus();
    writeBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    const dlg = dom.body.querySelector("dialog.pa-dialog");
    assert.ok(dlg && dlg.open, "409 overwrite modal must open");
    assert.notEqual(
      dom.doc.activeElement,
      host.querySelector("[data-pa-codegen-write]"),
      "open 409 modal must not steal focus back to trigger button"
    );
    const dlgBody = dlg.querySelector("[data-pa-dlg-body]");
    assert.ok(dlgBody, "dialog body must exist");
    assert.ok(!dlgBody.innerHTML.includes("<script>alert(1)"), "409 reason must be escaped");
    assert.match(dlgBody.innerHTML, /FITNESS_CONFIG_OVERWRITE_REQUIRED/);
    dlg.querySelector("[data-pa-codegen-force]")?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(codegenAttempt, 2);

    // Save & Sync sends companions, glossary, and projectDesign in PATCH payload
    await panel.saveChanges(true);
    assert.equal(patchPayloads.length, 1);
    const sent = patchPayloads[0]!;
    assert.equal(sent.architecture?.companions?.serena?.enabled, true);
    assert.equal(sent.architecture?.glossary?.enabled, true);
    assert.equal(sent.architecture?.glossary?.path, "docs/DOMAIN.md");
    assert.equal(sent.process?.projectDesign?.enabled, true);
    assert.equal(sent.process?.projectDesign?.bottleneckThreshold, 5);

    // Process preset switch (agile-scrum -> idesign-project-design) enables projectDesign
    const agileSnap = makeSampleMethodologySnapshot({
      process: {
        preset: "agile-scrum",
        summary: "Agile Scrum",
        phases: [],
        ceremonyPolicy: {
          defaultTier: "standard",
          skipInterviewWhenSpecExists: true,
          intentLevelPlansOnly: true,
          reverseConsistencyCheck: true,
          advisoryStageGates: true,
        },
        projectDesign: {
          enabled: false,
          showCriticalPath: true,
          earnedValue: true,
          bottleneckThreshold: 3,
        },
      },
      presets: {
        architecture: [],
        process: [
          {
            id: "idesign-project-design",
            label: "IDesign Project Design",
            description: "IDesign",
            profile: {
              preset: "idesign-project-design",
              phases: [],
              ceremonyPolicy: {
                defaultTier: "standard",
                skipInterviewWhenSpecExists: true,
                intentLevelPlansOnly: true,
                reverseConsistencyCheck: true,
                advisoryStageGates: true,
              },
              projectDesign: {
                enabled: true,
                showCriticalPath: true,
                earnedValue: true,
                bottleneckThreshold: 3,
              },
            },
          },
          {
            id: "agile-scrum",
            label: "Agile Scrum",
            description: "Scrum",
            profile: {
              preset: "agile-scrum",
              phases: [],
              ceremonyPolicy: {
                defaultTier: "standard",
                skipInterviewWhenSpecExists: true,
                intentLevelPlansOnly: true,
                reverseConsistencyCheck: true,
                advisoryStageGates: true,
              },
              projectDesign: {
                enabled: false,
                showCriticalPath: true,
                earnedValue: true,
                bottleneckThreshold: 3,
              },
            },
          },
        ],
      },
    });
    const agileHost = new FakeElement("div");
    const agilePanelMod = loadTranspiledTsModule<{
      TeamMethodologyPanel: new () => {
        mount(el: unknown): void;
        setContext(ctx: {
          projectId: string;
          workspace: string;
          team: null;
          embedScope: EmbedScope;
          showGuides: boolean;
        }): void;
        load(force?: boolean): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/TeamMethodologyPanel.ts", (spec) => {
      if (spec === "../api.js") {
        return { ...mockedApi, getTeamMethodology: async () => agileSnap };
      }
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      throw new Error(`Unexpected import ${spec}`);
    });
    const agilePanel = new agilePanelMod.TeamMethodologyPanel();
    cleanups.push(() => agilePanel.dispose());
    agilePanel.mount(agileHost);
    agilePanel.setContext({
      projectId: "agent-studio",
      workspace: "/repo/agent-studio",
      team: null,
      embedScope: {
        embedMode: false,
        lockedIde: null,
        lockedWorkspace: "",
        mcpAppMode: false,
      },
      showGuides: false,
    });
    await agilePanel.load(true);
    const pdToggleBefore = agileHost.querySelector('[data-pa-pd-toggle="enabled"]');
    assert.equal(pdToggleBefore?.checked, false);
    agileHost.querySelector('[data-pa-proc-preset="idesign-project-design"]')?.click();
    const pdToggleAfter = agileHost.querySelector('[data-pa-pd-toggle="enabled"]');
    assert.equal(
      pdToggleAfter?.checked,
      true,
      "switching agile-scrum -> idesign-project-design must enable projectDesign"
    );

    // MCP App read-only disables layer scan, codegen, glossary scaffold, companions & projectDesign
    agilePanel.setContext({
      projectId: "agent-studio",
      workspace: "/repo/agent-studio",
      team: null,
      embedScope: {
        embedMode: true,
        lockedIde: "antigravity",
        lockedWorkspace: "/repo/agent-studio",
        mcpAppMode: true,
      },
      showGuides: false,
    });
    await agilePanel.load(true);
    for (const sel of [
      "[data-pa-run-layer-scan]",
      "[data-pa-write-layer-baseline]",
      "[data-pa-codegen-preview]",
      "[data-pa-codegen-write]",
      "[data-pa-scaffold-glossary]",
      '[data-pa-companion-toggle="serena"]',
      "[data-pa-glossary-toggle]",
      '[data-pa-pd-toggle="enabled"]',
    ]) {
      assert.equal(
        agileHost.querySelector(sel)?.disabled,
        true,
        `${sel} must be disabled in mcpAppMode`
      );
    }
  });

  it("renders AgileBoardView Critical Path / EVM strip, card badges, cycle warning, embed=1 forwarding, and async race safety", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    const cpmCalls: Array<{ project?: string; embed?: boolean }> = [];
    let activeReport = makeSampleCpmReport({
      hasCycle: true,
      cycles: [["S1-102", "S1-103<script>", "S1-102"]],
    });
    let activeEnabled = true;

    const sampleBoard: BoardApiResponse = {
      ok: true,
      project: "agent-studio",
      projects: [],
      openBugs: [],
      qaGate: { required: true, passedCount: 1, blockedItems: [] },
      board: {
        project: "agent-studio",
        active_sprint: "S1",
        sprints: { S1: { goal: "Ship IDesign", status: "active" } },
        items: [
          {
            id: "S1-101",
            type: "story",
            role: "backend",
            sprint: "S1",
            state: "done",
            title: "Core API",
            points: 3,
          },
          {
            id: "S1-102",
            type: "story",
            role: "frontend",
            sprint: "S1",
            state: "dev",
            title: "Critical UI",
            points: 5,
            deps: ["S1-101"],
          },
          {
            id: "S1-103",
            type: "task",
            role: "frontend",
            sprint: "S1",
            state: "ready",
            title: "Parallel Polish",
            points: 2,
          },
        ],
        testruns: [],
      },
    };

    const mockedApi = {
      ...webApi,
      fetchBoard: async () => sampleBoard,
      fetchWorkspaceStatus: async () => {
        throw new Error("not needed");
      },
      getBoardCriticalPath: async (opts: { project?: string; embed?: boolean }) => {
        cpmCalls.push({ project: opts.project, embed: opts.embed });
        return {
          ok: true,
          projectId: opts.project ?? "agent-studio",
          sprint: "S1",
          projectDesignEnabled: activeEnabled,
          report: activeReport,
        };
      },
    };

    const webBoardSwimlanes = loadTranspiledTsModule<Record<string, unknown>>(
      "web/src/views/boardSwimlanes.ts",
      (spec) => {
        if (spec === "../utils.js") return webUtils;
        throw new Error(`Unexpected import ${spec}`);
      }
    );

    const boardMod = loadTranspiledTsModule<{
      AgileBoardView: new (
        root: unknown,
        cb: {
          onJumpToLiveStudio: () => void;
          onProjectsDiscovered: () => void;
        }
      ) => {
        setEmbedScope(scope: EmbedScope): void;
        load(projectId: string, workspace?: string): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/AgileBoard.ts", (spec) => {
      if (spec === "../api.js") return mockedApi;
      if (spec === "../components/WorkspaceOnboardingCard.js") {
        return {
          mountWorkspaceOnboardingBanner: () => {},
          mountWorkspaceOnboardingCard: () => {},
        };
      }
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      if (spec === "../utils/panelResizer.js") {
        return { attachPanelResizer: () => ({ destroy: () => {} }) };
      }
      if (spec === "./boardSwimlanes.js") return webBoardSwimlanes;
      throw new Error(`Unexpected import ${spec}`);
    });

    const root = new FakeElement("div");
    const boardView = new boardMod.AgileBoardView(root, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => boardView.dispose());

    boardView.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "/repo/agent-studio",
      mcpAppMode: false,
    });
    await boardView.load("agent-studio", "/repo/agent-studio");

    assert.equal(cpmCalls[0]?.embed, true);
    assert.equal(
      root.querySelector("#toggleCriticalPathBtn")?.getAttribute("aria-pressed"),
      "true"
    );
    // EVM Strip + Cycle Warning (XSS-escaped) + Card Badges
    assert.match(root.innerHTML, /3 \/ 10 pts \(30%\)/);
    assert.match(root.innerHTML, /0\.65/);
    assert.match(root.innerHTML, /8 pts \(5 rem\)/);
    assert.match(root.innerHTML, /Dependency Cycle Detected:/);
    assert.ok(!root.innerHTML.includes("<script>"), "cycle IDs must be HTML-escaped");
    assert.match(root.innerHTML, /S1-103&lt;script&gt;/);
    assert.match(root.innerHTML, />CP</);
    assert.match(root.innerHTML, /Float: \+3/);
    assert.match(root.innerHTML, /Bottleneck \(4\)/);

    // Toggling OFF hides strip & badges cleanly (zero noise)
    root.querySelector("#toggleCriticalPathBtn")?.click();
    assert.equal(
      root.querySelector("#toggleCriticalPathBtn")?.getAttribute("aria-pressed"),
      "false"
    );
    assert.equal(root.querySelector(".board-cpm-wrap"), null);
    assert.equal(root.querySelector(".cpm-badge"), null);

    // When projectDesignEnabled is false on a fresh project, lens defaults OFF
    activeEnabled = false;
    activeReport = makeSampleCpmReport({ hasCycle: false, cycles: [] });
    await boardView.load("other-project", "/repo/other");
    assert.equal(
      root.querySelector("#toggleCriticalPathBtn")?.getAttribute("aria-pressed"),
      "false"
    );
    assert.equal(root.querySelector(".board-cpm-wrap"), null);

    // Switching sprint while lens is OFF invalidates cached report; toggling ON fetches new sprint
    const callsBeforeSwitch = cpmCalls.length;
    const sprintSel = root.querySelector("#boardSprintSelect");
    assert.ok(sprintSel);
    sprintSel.value = "S1";
    sprintSel.dispatchEvent({ type: "change" });
    assert.equal(cpmCalls.length, callsBeforeSwitch, "OFF lens must not fetch immediately");
    root.querySelector("#toggleCriticalPathBtn")?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      cpmCalls.length,
      callsBeforeSwitch + 1,
      "toggling ON after sprint switch must fetch fresh CPM for the new sprint"
    );
  });

  it("handles concurrent load() / rapid sprint CPM races without unhandled rejections and renders mcpAppMode criticalPath", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    const sampleBoard: BoardApiResponse = {
      ok: true,
      project: "proj-new",
      projects: [],
      openBugs: [],
      qaGate: { required: true, passedCount: 0, blockedItems: [] },
      board: {
        project: "proj-new",
        active_sprint: "S2",
        sprints: {
          S1: { goal: "Sprint 1", status: "closed" },
          S2: { goal: "Sprint 2", status: "active" },
        },
        items: [
          {
            id: "S2-01",
            type: "story",
            role: "frontend",
            sprint: "S2",
            state: "dev",
            title: "Sprint 2 Story",
            points: 5,
          },
        ],
        testruns: [],
      },
    };

    let resolveOldBoard!: (v: BoardApiResponse) => void;
    let rejectOldCpm!: (e: Error) => void;
    let resolveSlowSprint!: (v: BoardCriticalPathResponse) => void;

    const raceApi = {
      ...webApi,
      fetchBoard: async (opts: { project?: string }) => {
        if (opts.project === "proj-old") {
          return await new Promise<BoardApiResponse>((resolve) => {
            resolveOldBoard = resolve;
          });
        }
        return {
          ...sampleBoard,
          ...(opts.project === "mcp-proj"
            ? {
                criticalPath: makeSampleCpmReport({
                  sprint: "S2",
                  criticalPathLength: 21,
                  criticalRemainingPoints: 13,
                }),
              }
            : {}),
        };
      },
      fetchWorkspaceStatus: async () => {
        throw new Error("not needed");
      },
      getBoardCriticalPath: async (opts: {
        project?: string;
        sprint?: string;
        fallbackReport?: BoardCriticalPathReport | null;
      }) => {
        if (opts.fallbackReport) {
          return {
            ok: true,
            projectId: opts.project ?? null,
            sprint: opts.fallbackReport.sprint,
            projectDesignEnabled: true,
            report: opts.fallbackReport,
          };
        }
        if (opts.project === "proj-old") {
          return await new Promise<BoardCriticalPathResponse>((_resolve, reject) => {
            rejectOldCpm = reject;
          });
        }
        if (opts.sprint === "S1") {
          return await new Promise<BoardCriticalPathResponse>((resolve) => {
            resolveSlowSprint = resolve;
          });
        }
        return {
          ok: true,
          projectId: opts.project ?? "proj-new",
          sprint: opts.sprint ?? "S2",
          projectDesignEnabled: true,
          report: makeSampleCpmReport({
            sprint: opts.sprint ?? "S2",
            criticalPathLength: 15,
            criticalRemainingPoints: 9,
          }),
        };
      },
    };

    const webBoardSwimlanes = loadTranspiledTsModule<Record<string, unknown>>(
      "web/src/views/boardSwimlanes.ts",
      (spec) => {
        if (spec === "../utils.js") return webUtils;
        throw new Error(`Unexpected import ${spec}`);
      }
    );

    const boardMod = loadTranspiledTsModule<{
      AgileBoardView: new (
        root: unknown,
        cb: {
          onJumpToLiveStudio: () => void;
          onProjectsDiscovered: () => void;
        }
      ) => {
        setEmbedScope(scope: EmbedScope): void;
        load(projectId: string, workspace?: string): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/AgileBoard.ts", (spec) => {
      if (spec === "../api.js") return raceApi;
      if (spec === "../components/WorkspaceOnboardingCard.js") {
        return {
          mountWorkspaceOnboardingBanner: () => {},
          mountWorkspaceOnboardingCard: () => {},
        };
      }
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      if (spec === "../utils/panelResizer.js") {
        return { attachPanelResizer: () => ({ destroy: () => {} }) };
      }
      if (spec === "./boardSwimlanes.js") return webBoardSwimlanes;
      throw new Error(`Unexpected import ${spec}`);
    });

    const root = new FakeElement("div");
    const boardView = new boardMod.AgileBoardView(root, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => boardView.dispose());

    // 1. Out-of-order concurrent load(): proj-old's CPM rejects & board resolves late -> discarded cleanly
    const pOld = boardView.load("proj-old", "/repo/old");
    const pNew = boardView.load("proj-new", "/repo/new");
    await pNew;
    rejectOldCpm(new Error("stale old CPM failure"));
    resolveOldBoard({
      ...sampleBoard,
      project: "proj-old",
      board: { ...sampleBoard.board!, project: "proj-old" },
    });
    await pOld;
    assert.match(root.innerHTML, /15 pts \(9 rem\)/);
    assert.doesNotMatch(root.innerHTML, /stale old CPM failure/);

    // 2. Rapid sprint switch race: S1 (slow, 99 pts) vs S2 (fast, 15 pts) + focus preserved on #boardSprintSelect
    const sprintSel1 = root.querySelector("#boardSprintSelect");
    assert.ok(sprintSel1);
    sprintSel1.focus();
    sprintSel1.value = "S1";
    sprintSel1.dispatchEvent({ type: "change" });

    const sprintSel2 = root.querySelector("#boardSprintSelect");
    assert.ok(sprintSel2);
    sprintSel2.focus();
    sprintSel2.value = "S2";
    sprintSel2.dispatchEvent({ type: "change" });
    await new Promise((r) => setTimeout(r, 15));

    // Now stale S1 resolves late with 99 pts — must be ignored!
    resolveSlowSprint({
      ok: true,
      projectId: "proj-new",
      sprint: "S1",
      projectDesignEnabled: true,
      report: makeSampleCpmReport({
        sprint: "S1",
        criticalPathLength: 99,
        criticalRemainingPoints: 99,
      }),
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.doesNotMatch(root.innerHTML, /99 pts/);
    assert.match(root.innerHTML, /15 pts \(9 rem\)/);

    // 3. MCP App mode uses app_get_board.criticalPath fallback directly
    boardView.setEmbedScope({
      embedMode: true,
      lockedIde: "antigravity",
      lockedWorkspace: "/repo/mcp",
      mcpAppMode: true,
    });
    await boardView.load("mcp-proj", "/repo/mcp");
    assert.match(root.innerHTML, /21 pts \(13 rem\)/);
  });
});
