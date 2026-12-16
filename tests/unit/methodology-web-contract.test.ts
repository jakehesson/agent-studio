import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import {
  ArchitecturePresetIdSchema,
  CallRuleModeSchema,
  FitnessLinterIdSchema,
  FitnessModeSchema,
  ProcessPresetIdSchema,
  RigorTierSchema,
  resolveCallRuleMode as backendResolveCallRuleMode,
  validateCoreUseCaseCallChains as backendValidateCoreUseCaseCallChains,
} from "../../src/schema/methodology.js";
import { getArchitecturePreset } from "../../src/schema/methodology-presets.js";
import type {
  ArchitectureProfile,
  EmbedScope,
  PatchTeamMethodologyRequest,
  ProcessProfile,
  TeamDetailsResponse,
  TeamMethodologyResponse,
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
  private _innerHTML = "";
  private _textContent = "";

  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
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
    // Parse interactive elements with attributes so querySelector / querySelectorAll can target them cleanly
    const tagRe =
      /<(button|input|select|form|div|span|section|footer|details|summary|h1|h2|h3|g)\b([^>]*)>/gi;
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
      // Capture direct inner text if simple tag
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

  scrollIntoView(): void {
    // no-op
  }

  setSelectionRange(): void {
    // no-op
  }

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
    const parts = selector.match(/(\[[^\]]+\]|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/g) ?? [];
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

function installFakeDom(opts?: { narrow?: boolean }) {
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    HTMLDialogElement: g.HTMLDialogElement,
    fetch: g.fetch,
  };

  const body = new FakeElement("body");
  const fakeDoc = {
    body,
    activeElement: body as unknown,
    documentElement: new FakeElement("html"),
    createElement: (tag: string) => new FakeElement(tag),
  };

  class FakeDialog extends FakeElement {}
  Object.defineProperty(FakeDialog.prototype, "closedBy", {
    value: "any",
    configurable: true,
  });

  const fakeWin = {
    location: { search: "", hash: "", pathname: "/", origin: "http://127.0.0.1:3847" },
    matchMedia: (q: string) => ({
      matches: Boolean(opts?.narrow && q.includes("639px")),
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

  return {
    body,
    restore: () => {
      g.window = prev.window;
      g.document = prev.document;
      g.HTMLDialogElement = prev.HTMLDialogElement;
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
  getTeamMethodology(opts?: {
    project?: string;
    workspace?: string;
    embed?: boolean;
  }): Promise<TeamMethodologyResponse>;
  patchTeamMethodology(
    payload: PatchTeamMethodologyRequest,
    opts?: { project?: string; workspace?: string; embed?: boolean }
  ): Promise<unknown>;
  isMethodologyConflictError(err: unknown): boolean;
  MethodologyConflictError: new (msg: string, conflicts: string[]) => Error & {
    status: number;
    errorCode: string;
    conflicts: string[];
  };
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
      {
        id: "call-chain-validation",
        name: "Call-Chain Validation",
        boardStage: "design",
        ownerRoles: ["architect"],
        requiredArtifacts: ["tech-spec"],
        exitCriteria: ["Validated"],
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
    adr: {
      enabled: true,
      directory: "docs/adr",
      statuses: ["Proposed", "Accepted", "Deprecated", "Superseded"],
      requireForRigorTiers: ["architectural"],
    },
    volatilityAudit: {
      enabled: true,
      reportMode: "ephemeral-html",
      handoffToGrillMe: true,
      includeGitChurnAnalysis: true,
    },
    standardsDiscovery: {
      mode: "curated-brownfield",
      discoveredStandards: ["TypeScript ESM"],
      specDirectory: "docs/specs",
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
      recommendations: [
        {
          linter: "dependency-cruiser",
          label: "dependency-cruiser",
          ecosystem: "node",
          installed: true,
          configPresent: true,
          configFiles: [".dependency-cruiser.cjs"],
          recommendedMode: "warn",
          recommendedCommand: "npx depcruise src --config .dependency-cruiser.cjs",
          installHint: "npm i -D dependency-cruiser",
          reason: "Detected dependency-cruiser in package.json",
        },
      ],
    },
    appmap: {
      configPresent: true,
      configPath: "appmap.yml",
      goldTracesPresent: true,
      goldTracesDir: "gold_traces",
      skillsInstalled: ["appmap-review", "appmap-analyze"],
      missingSkills: ["appmap-diagram"],
      skillLocations: {},
    },
    recommendations: {
      stack: "node",
      fitness: [],
      appmap: {
        configPresent: true,
        configPath: "appmap.yml",
        goldTracesPresent: true,
        goldTracesDir: "gold_traces",
        skillsInstalled: ["appmap-review", "appmap-analyze"],
        missingSkills: ["appmap-diagram"],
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

describe("Web Studio Process & Architecture Contract & Panel (S1-157)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    webApi.setMcpAppTransport(null);
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("maintains strict 1-to-1 contract parity with backend methodology schemas and precedence", () => {
    const panelMod = loadTranspiledTsModule<{
      CALL_RULE_ORDER: readonly string[];
      RIGOR_TIER_META: Record<string, unknown>;
      FITNESS_LINTER_OPTIONS: ReadonlyArray<{ id: string }>;
      nextCallRuleMode: (mode: string) => string;
      resolveCallRuleMode: (
        arch: ArchitectureProfile,
        fromId: string,
        toId: string
      ) => string;
      evaluateUseCaseCallChains: (arch: ArchitectureProfile) => {
        ok: boolean;
        issues: string[];
      };
      buildCompiledPreviewDraft: (
        arch: ArchitectureProfile | null,
        proc: ProcessProfile | null
      ) => { markdown: string; chars: number; maxChars: number };
      getSaveAndSyncLabel: (scope: EmbedScope) => string;
    }>("web/src/views/TeamMethodologyPanel.ts", (spec) => {
      if (spec === "../api.js") return webApi;
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      throw new Error(`Unexpected import ${spec}`);
    });

    // 1. Enums parity
    assert.deepEqual(
      [...panelMod.CALL_RULE_ORDER],
      [...CallRuleModeSchema.options]
    );
    assert.deepEqual(
      Object.keys(panelMod.RIGOR_TIER_META),
      [...RigorTierSchema.options]
    );
    assert.deepEqual(
      panelMod.FITNESS_LINTER_OPTIONS.map((o) => o.id),
      [...FitnessLinterIdSchema.options]
    );
    assert.equal(ArchitecturePresetIdSchema.options.length, 6);
    assert.equal(ProcessPresetIdSchema.options.length, 5);
    assert.deepEqual([...FitnessModeSchema.options], ["off", "warn", "error"]);

    // 2. Call-rule cycling
    assert.equal(panelMod.nextCallRuleMode("allowed"), "async");
    assert.equal(panelMod.nextCallRuleMode("async"), "events");
    assert.equal(panelMod.nextCallRuleMode("events"), "forbidden");
    assert.equal(panelMod.nextCallRuleMode("forbidden"), "allowed");

    // 3. Exact precedence parity between backend resolveCallRuleMode and web resolveCallRuleMode
    const idesign = getArchitecturePreset("idesign").profile;
    const layers = idesign.layers.map((l) => l.id);
    for (const from of layers) {
      for (const to of layers) {
        assert.equal(
          panelMod.resolveCallRuleMode(idesign as unknown as ArchitectureProfile, from, to),
          backendResolveCallRuleMode(idesign, from, to),
          `Mismatch on ${from} -> ${to}`
        );
      }
    }

    // 4. Core use-case call-chain validation parity & compiled preview <= 1800 chars
    const webArch = idesign as unknown as ArchitectureProfile;
    assert.deepEqual(
      panelMod.evaluateUseCaseCallChains(webArch).issues,
      backendValidateCoreUseCaseCallChains(idesign)
    );
    const preview = panelMod.buildCompiledPreviewDraft(
      webArch,
      makeSampleMethodologySnapshot().process
    );
    assert.ok(preview.chars > 0 && preview.chars <= 1800);
    assert.equal(preview.maxChars, 1800);

    // 5. embed=1 save label scoping
    assert.equal(
      panelMod.getSaveAndSyncLabel({
        embedMode: true,
        lockedIde: "antigravity",
        lockedWorkspace: "/repo",
      }),
      "Save & Sync Antigravity"
    );
    assert.equal(
      panelMod.getSaveAndSyncLabel({
        embedMode: true,
        lockedIde: "copilot-vscode",
        lockedWorkspace: "/repo",
      }),
      "Save & Sync VS Code"
    );
    assert.equal(
      panelMod.getSaveAndSyncLabel({
        embedMode: false,
        lockedIde: null,
        lockedWorkspace: "",
      }),
      "Save & Sync All IDEs"
    );
  });

  it("enforces MCP App read-only guard on patchTeamMethodology and forwards embed=1 in getTeamMethodology", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    const fetchedUrls: string[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = async (
      url: string,
      init?: { method?: string }
    ) => {
      fetchedUrls.push(url);
      if (url.includes("/api/team/methodology") && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({
            ok: false,
            errorCode: "CUSTOM_RULES_OVERWRITE_REQUIRED",
            error: "Custom rules would be overwritten.",
            conflicts: ["callRules differ from preset \"idesign\""],
          }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/api/team/methodology")) {
        return new Response(
          JSON.stringify(makeSampleMethodologySnapshot()),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    };

    await webApi.getTeamMethodology({
      project: "agent-studio",
      workspace: "/repo/agent-studio",
      embed: true,
    });
    assert.match(fetchedUrls[0] ?? "", /\/api\/team\/methodology\?/);
    assert.match(fetchedUrls[0] ?? "", /embed=1/);

    // Direct fetch 409 response parses into MethodologyConflictError with conflicts
    await assert.rejects(
      () =>
        webApi.patchTeamMethodology({
          applyArchitecturePreset: { preset: "clean-hexagonal" },
        }),
      (err: unknown) => {
        assert.equal(webApi.isMethodologyConflictError(err), true);
        const cErr = err as { status: number; errorCode: string; conflicts: string[] };
        assert.equal(cErr.status, 409);
        assert.equal(cErr.errorCode, "CUSTOM_RULES_OVERWRITE_REQUIRED");
        assert.deepEqual(cErr.conflicts, ['callRules differ from preset "idesign"']);
        return true;
      }
    );

    // Activate MCP App transport -> app_get_team synthesizes methodology snapshot and writes reject cleanly
    const mcpToolCalls: string[] = [];
    webApi.setMcpAppTransport({
      callServerTool: async (req: { name: string }) => {
        mcpToolCalls.push(req.name);
        if (req.name === "app_get_team") {
          const sample = makeSampleMethodologySnapshot();
          return {
            isError: false,
            structuredContent: {
              project: {
                id: "agent-studio",
                title: "Agent Studio",
                description: "",
                root: "/repo/agent-studio",
              },
              hasManifest: true,
              targets: ["antigravity"],
              workflow: {
                boardPath: "pipeline/board.json",
                stages: ["ready", "design", "dev", "test", "done"],
                enforcement: {
                  orchestratorReadOnly: true,
                  qaGateRequired: true,
                  blockDirectBoardEdits: true,
                },
                suites: {},
                checkpoints: {},
              },
              roster: [],
              skills: [],
              definitions: [],
              architecture: sample.architecture,
              process: sample.process,
              server_time: "00:00:00",
            },
          };
        }
        return { isError: false, structuredContent: {} };
      },
    });
    const mcpSnap = await webApi.getTeamMethodology({
      project: "agent-studio",
      embed: true,
    });
    assert.ok(mcpToolCalls.includes("app_get_team"));
    assert.equal(mcpSnap.configured, true);
    assert.equal(mcpSnap.architecture?.preset, "idesign");
    assert.equal(mcpSnap.process?.preset, "idesign-project-design");

    await assert.rejects(
      () => webApi.patchTeamMethodology({ sync: true }),
      /Methodology updates are read-only in MCP App mode\. Run `agent-studio methodology apply-preset` or `set` in terminal\./
    );
  });

  it("handles 409 CUSTOM_RULES_OVERWRITE_REQUIRED recovery dialog, async race cancellation, XSS escaping, and MCP read-only UI", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    let patchCalls: Array<Record<string, unknown>> = [];
    let force409Once = true;

    const apiStub = {
      ...webApi,
      getTeamMethodology: async (opts?: { project?: string; workspace?: string; embed?: boolean }) => {
        if (opts?.project === "slow-old") {
          await new Promise((r) => setTimeout(r, 35));
          return makeSampleMethodologySnapshot({
            projectId: "slow-old",
            architecture: {
              ...(getArchitecturePreset("layered").profile as unknown as ArchitectureProfile),
            },
          });
        }
        return makeSampleMethodologySnapshot({ projectId: opts?.project ?? "fast-new" });
      },
      patchTeamMethodology: async (payload: PatchTeamMethodologyRequest) => {
        patchCalls.push(payload as unknown as Record<string, unknown>);
        if (
          force409Once &&
          payload.applyArchitecturePreset &&
          !payload.applyArchitecturePreset.confirmOverwrite
        ) {
          force409Once = false;
          throw new webApi.MethodologyConflictError(
            "Customized rules would be overwritten.",
            ['layers differ from preset "idesign"', "<img src=x onerror=alert(1)>"]
          );
        }
        return {
          ok: true,
          projectId: "fast-new",
          projectRoot: "/repo",
          workspaceRoot: "/repo",
          configured: true,
          architecture: getArchitecturePreset("clean-hexagonal").profile,
          process: makeSampleMethodologySnapshot().process,
          warnings: [],
          fitness: makeSampleMethodologySnapshot().fitness,
          appmap: makeSampleMethodologySnapshot().appmap,
          callChainValidation: { ok: true, enabled: true, issues: [] },
          compiledPreview: {
            markdown: "## Architecture & Process Profile",
            chars: 32,
            estTokens: 8,
            maxChars: 1800,
          },
        };
      },
    };

    const panelMod = loadTranspiledTsModule<{
      TeamMethodologyPanel: new () => {
        mount(el: unknown): void;
        setContext(ctx: {
          projectId: string;
          workspace: string;
          team: TeamDetailsResponse | null;
          embedScope: EmbedScope;
          showGuides: boolean;
        }): void;
        load(force?: boolean): Promise<void>;
        saveChanges(sync: boolean): Promise<void>;
        getConflictModalState(): { conflicts: string[]; kind: string } | null;
        dispose(): void;
      };
    }>("web/src/views/TeamMethodologyPanel.ts", (spec) => {
      if (spec === "../api.js") return apiStub;
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      throw new Error(`Unexpected import ${spec}`);
    });

    const host = new FakeElement("div");
    const panel = new panelMod.TeamMethodologyPanel();
    cleanups.push(() => panel.dispose());
    panel.mount(host);

    // 1. Async race cancellation: slow-old starts first, fast-new finishes second -> fast-new wins!
    panel.setContext({
      projectId: "slow-old",
      workspace: "/repo/slow",
      team: null,
      embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
      showGuides: false,
    });
    const slowPromise = panel.load(true);

    panel.setContext({
      projectId: "fast-new",
      workspace: "/repo/fast",
      team: null,
      embedScope: { embedMode: false, lockedIde: null, lockedWorkspace: "" },
      showGuides: false,
    });
    const fastPromise = panel.load(true);
    await Promise.all([slowPromise, fastPromise]);
    assert.match(host.innerHTML, /Architecture: <strong>idesign<\/strong>/);

    // 2. XSS escaping in invariants/volatility axes
    const invInput = host.querySelector("#paNewInvRule");
    assert.ok(invInput);
    invInput.value = '<script>alert("xss")</script>';
    host.querySelector("#paAddInvForm")?.dispatchEvent({ type: "submit" });
    assert.ok(!host.innerHTML.includes("<script>alert"));
    assert.match(host.innerHTML, /&lt;script&gt;alert/);

    // 3. Matrix cell click cycles call rule mode & updates preview
    const matrixCell = host.querySelector('[data-pa-matrix-from="clients"][data-pa-matrix-to="resource-access"]');
    assert.ok(matrixCell);
    matrixCell.click();
    const updatedCell = host.querySelector('[data-pa-matrix-from="clients"][data-pa-matrix-to="resource-access"]');
    assert.ok(updatedCell?.className.includes("rule-allowed"));

    // 3b. ? inline guide callout syncs aria-expanded and clears hidden without clipping
    const axesTipBtn = host.querySelector('[data-pa-tip="axes"]');
    assert.equal(axesTipBtn?.getAttribute("aria-expanded"), "false");
    axesTipBtn?.click();
    assert.equal(
      host.querySelector('[data-pa-tip="axes"]')?.getAttribute("aria-expanded"),
      "true"
    );
    assert.equal(
      host.querySelector('[data-pa-callout="axes"]')?.getAttribute("hidden"),
      null
    );

    // 3c. Clearing baselineFile & command updates draft without replacing DOM / stealing focus and emits null
    const baselineInp = host.querySelector("[data-pa-baseline-file]");
    const fitnessCmdInp = host.querySelector("[data-pa-fitness-cmd]");
    assert.ok(baselineInp && fitnessCmdInp);
    baselineInp.focus();
    baselineInp.value = "";
    baselineInp.dispatchEvent({ type: "change" });
    fitnessCmdInp.value = "";
    fitnessCmdInp.dispatchEvent({ type: "change" });
    assert.equal(
      host.querySelector("[data-pa-baseline-file]"),
      baselineInp,
      "clearing baselineFile must not replace DOM or steal focus"
    );
    await panel.saveChanges(false);
    const clearPatch = patchCalls[0] as {
      architecture?: { fitnessFunctions?: { baselineFile?: string | null; command?: string | null } };
    };
    assert.equal(clearPatch.architecture?.fitnessFunctions?.baselineFile, null);
    assert.equal(clearPatch.architecture?.fitnessFunctions?.command, null);

    // 4. Reload clean baseline, select clean-hexagonal preset, then server 409 opens <dialog> with escaped conflicts and retries with confirmOverwrite: true
    await panel.load(true);
    const cleanHexBtn = host.querySelector('[data-pa-arch-preset="clean-hexagonal"]');
    assert.ok(cleanHexBtn);
    cleanHexBtn.click();
    await panel.saveChanges(true);
    const conflictState = panel.getConflictModalState();
    assert.ok(conflictState);
    assert.equal(conflictState.kind, "server");
    const dlg = dom.body.querySelector("dialog.pa-dialog");
    assert.ok(dlg?.open, "409 conflict modal must be open");
    const dlgBody = dlg.querySelector('[data-pa-dlg-body]');
    assert.ok(dlgBody);
    assert.ok(!dlgBody.innerHTML.includes("<img src=x"), "conflict HTML must be escaped");
    assert.match(dlgBody.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);

    const overwriteBtn = dlg.querySelector('[data-pa-conflict-action="overwrite"]');
    assert.ok(overwriteBtn);
    overwriteBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(patchCalls.length, 3);
    assert.equal(
      (patchCalls[2] as { applyArchitecturePreset?: { confirmOverwrite?: boolean } })
        .applyArchitecturePreset?.confirmOverwrite,
      true
    );

    // 4b. embed=1 IDE scoping updates Save & Sync button and footer text
    panel.setContext({
      projectId: "fast-new",
      workspace: "/repo/fast",
      team: null,
      embedScope: {
        embedMode: true,
        lockedIde: "antigravity",
        lockedWorkspace: "/repo/fast",
        mcpAppMode: false,
      },
      showGuides: false,
    });
    await panel.load(true);
    assert.match(host.innerHTML, /Save &amp; Sync Antigravity/);
    assert.match(host.innerHTML, /Scoped to Antigravity/);

    // 5. MCP App mode renders read-only banner and disables Save & Sync button
    panel.setContext({
      projectId: "fast-new",
      workspace: "/repo/fast",
      team: null,
      embedScope: {
        embedMode: true,
        lockedIde: "antigravity",
        lockedWorkspace: "/repo/fast",
        mcpAppMode: true,
      },
      showGuides: false,
    });
    await panel.load(true);
    assert.match(host.innerHTML, /Read-Only MCP App Mode/);
    assert.equal(host.querySelector("[data-pa-save-sync]"), null);
  });

  it("integrates Process & Architecture as the 4th sub-tab in TeamView with keyboard support", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    const teamStub: TeamDetailsResponse = {
      project: { id: "agent-studio", title: "Agent Studio", description: "", root: "/repo" },
      hasManifest: true,
      targets: ["antigravity", "claude-code", "copilot-vscode"],
      workflow: {
        boardPath: "pipeline/board.json",
        stages: ["ready", "design", "dev", "test", "done"],
        enforcement: {
          orchestratorReadOnly: true,
          qaGateRequired: true,
          blockDirectBoardEdits: true,
        },
        suites: {},
        checkpoints: {},
      },
      roster: [],
      skills: [],
      definitions: [],
      server_time: "00:00:00",
    };

    const apiForTeam = {
      ...webApi,
      fetchTeam: async () => teamStub,
      fetchModelIndex: async () => {
        throw new Error("no overlay");
      },
      fetchWorkspaceStatus: async () => ({
        state: "configured",
        configured: true,
        boardAvailable: true,
        workspaceRoot: "/repo",
        matchedRoot: "/repo",
        hasAgentTeamDir: true,
        hasTeamYaml: true,
        teamYamlValid: true,
        hasBoardFile: true,
        boardPath: "pipeline/board.json",
        isRegistered: true,
        projectId: "agent-studio",
        projectTitle: "Agent Studio",
        targets: ["antigravity"],
        recommendedIdes: ["antigravity"],
        initCommand: "npx agent-studio init",
        nextSteps: [],
        friendlyMessage: "ok",
      }),
      getTeamMethodology: async () => makeSampleMethodologySnapshot(),
    };

    const panelMod = loadTranspiledTsModule<Record<string, unknown>>(
      "web/src/views/TeamMethodologyPanel.ts",
      (spec) => {
        if (spec === "../api.js") return apiForTeam;
        if (spec === "../utils.js") return webUtils;
        if (spec === "../utils/icons.js") return webIcons;
        throw new Error(`Unexpected import ${spec}`);
      }
    );

    const teamMod = loadTranspiledTsModule<{
      TeamView: new (root: unknown) => {
        load(projectId: string, workspace?: string): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/Team.ts", (spec) => {
      if (spec === "../api.js") return apiForTeam;
      if (spec === "../components/ModelIndexDialog.js") {
        return {
          ModelIndexDialog: class {
            updateContext() {}
            open() {}
            dispose() {}
          },
        };
      }
      if (spec === "../components/WorkspaceOnboardingCard.js") {
        return { mountWorkspaceOnboardingCard: () => {} };
      }
      if (spec === "../state/modelIndex.js") return webModelIndex;
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      if (spec === "./TeamMethodologyPanel.js") return panelMod;
      throw new Error(`Unexpected import ${spec}`);
    });

    const root = new FakeElement("div");
    const view = new teamMod.TeamView(root);
    cleanups.push(() => view.dispose());
    await view.load("agent-studio", "/repo");

    const tabs = root.querySelectorAll("[data-team-tab]");
    assert.equal(tabs.length, 4);
    assert.equal(tabs[3]?.dataset.teamTab, "methodology");

    tabs[3]?.click();
    await new Promise((r) => setTimeout(r, 10));
    const methHost = root.querySelector("[data-team-methodology-host]");
    assert.ok(methHost);
    assert.match(methHost.innerHTML, /Architecture &amp; Process Presets/);

    // Keyboard tablist navigation across all 4 tabs (Home -> roster, End -> methodology, ArrowRight wraps)
    root.querySelector('[data-team-tab="methodology"]')?.dispatchEvent({ type: "keydown", key: "Home" });
    assert.equal(
      root.querySelector('[data-team-tab="roster"]')?.getAttribute("aria-selected"),
      "true"
    );
    root.querySelector('[data-team-tab="roster"]')?.dispatchEvent({ type: "keydown", key: "End" });
    assert.equal(
      root.querySelector('[data-team-tab="methodology"]')?.getAttribute("aria-selected"),
      "true"
    );
    root.querySelector('[data-team-tab="roster"]')?.click();
    root.querySelector('[data-team-tab="roster"]')?.dispatchEvent({ type: "keydown", key: "ArrowRight" });
    assert.equal(
      root.querySelector('[data-team-tab="explorer"]')?.getAttribute("aria-selected"),
      "true"
    );
    root.querySelector('[data-team-tab="routing"]')?.dispatchEvent({ type: "keydown", key: "ArrowRight" });
    assert.equal(
      root.querySelector('[data-team-tab="methodology"]')?.getAttribute("aria-selected"),
      "true"
    );
  });

  it("seeds onboarding Customize Draft First from snapshot.presets and renders dismissible toast in onboarding", async () => {
    const dom = installFakeDom();
    cleanups.push(dom.restore);

    const baseArch = getArchitecturePreset("idesign");
    const customArchPreset = {
      ...baseArch,
      profile: {
        ...baseArch.profile,
        invariants: [
          ...baseArch.profile.invariants,
          {
            id: "snapshot-marker-inv",
            severity: "P1" as const,
            rule: "Snapshot Preset Rule Marker",
            enforcedBy: "code-review" as const,
          },
        ],
      },
    };
    const customProcPreset = {
      id: "idesign-project-design" as const,
      label: "IDesign Project Design",
      description: "Snapshot process preset override",
      profile: {
        ...makeSampleMethodologySnapshot().process!,
        phases: [
          {
            id: "snapshot-phase",
            name: "Snapshot Process Phase Marker",
            boardStage: "ready" as const,
            ownerRoles: ["orchestrator"],
            requiredArtifacts: [],
            exitCriteria: [],
            advisoryOnly: true,
          },
        ],
      },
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
        dispose(): void;
      };
    }>("web/src/views/TeamMethodologyPanel.ts", (spec) => {
      if (spec === "../api.js") {
        return {
          ...webApi,
          getTeamMethodology: async () =>
            makeSampleMethodologySnapshot({
              configured: true,
              architecture: null,
              process: null,
              presets: {
                architecture: [customArchPreset as never],
                process: [customProcPreset as never],
              },
            }),
          patchTeamMethodology: async () => {
            throw new Error("Simulated init failure");
          },
        };
      }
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
      workspace: "/repo",
      team: null,
      embedScope: {
        embedMode: true,
        lockedIde: "antigravity",
        lockedWorkspace: "/repo",
      },
      showGuides: false,
    });
    await panel.load(true);

    assert.match(host.innerHTML, /Initialize Profile &amp; Sync Antigravity/);

    // Failed onboarding init shows statusToast inside onboarding state and dismisses cleanly
    host.querySelector("[data-pa-onboard-init]")?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.match(host.innerHTML, /Simulated init failure/);
    assert.ok(host.querySelector("[data-pa-dismiss-toast]"));
    host.querySelector("[data-pa-dismiss-toast]")?.click();
    assert.ok(!host.innerHTML.includes("Simulated init failure"));

    // Customize Draft First seeds from snapshot.presets rather than hardcoded fallback
    host.querySelector("[data-pa-onboard-draft]")?.click();
    assert.match(host.innerHTML, /Snapshot Preset Rule Marker/);
    assert.match(host.innerHTML, /Snapshot Process Phase Marker/);
  });
});
