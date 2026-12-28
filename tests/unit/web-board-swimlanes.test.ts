import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  BoardApiResponse,
  BoardColumnPreset,
  BoardFeature,
  BoardItem,
  EmbedScope,
  FeatureActiveSession,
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
      /<(article|button|input|select|option|form|div|span|section|aside|header|footer|details|summary|label|h1|h2|h3|h4|table|thead|tbody|tr|th|td|p|pre|code)\b([^>]*)>/gi;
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

  removeAttribute(k: string): void {
    this.attributes.delete(k);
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
    const trimmed = selector.trim();
    const parts =
      trimmed.match(/(\[[^\]]+\]|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/g) ??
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
    const selectors = selector.split(",").map((s) => s.trim()).filter(Boolean);
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const ch of node.children) {
        if (selectors.some((sel) => ch.matchesSimpleSelector(sel))) out.push(ch);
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

function installFakeDom(
  storageMap?: Map<string, string>,
  throwingStorage = false,
  coverViewport = false
) {
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    HTMLDialogElement: g.HTMLDialogElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLSelectElement: g.HTMLSelectElement,
    localStorage: g.localStorage,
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
      matches: coverViewport && q.includes("639px"),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  if (throwingStorage) {
    g.localStorage = {
      getItem: () => {
        throw new Error("SecurityError: localStorage blocked");
      },
      setItem: () => {
        throw new Error("SecurityError: localStorage blocked");
      },
    };
  } else if (storageMap) {
    g.localStorage = {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
    };
  }

  g.window = fakeWin;
  g.document = fakeDoc;
  g.HTMLDialogElement = FakeDialog;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;

  return {
    body,
    restore: () => {
      g.window = prev.window;
      g.document = prev.document;
      g.HTMLDialogElement = prev.HTMLDialogElement;
      g.HTMLInputElement = prev.HTMLInputElement;
      g.HTMLSelectElement = prev.HTMLSelectElement;
      g.localStorage = prev.localStorage;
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
const swimlanesMod = loadTranspiledTsModule<{
  SWIMLANE_DONE_COMPACT_LIMIT: number;
  KANBAN_DONE_COMPACT_LIMIT: number;
  UNASSIGNED_FEATURE_SLUG: string;
  BOARD_STORAGE_KEYS: {
    viewMode: string;
    groupingMode: string;
    columnPreset: string;
    headerCompact: string;
    collapsedLanesPrefix: string;
    expandedStoriesPrefix: string;
    collapsedSublanesPrefix: string;
  };
  BUILTIN_COLUMN_PRESETS: BoardColumnPreset[];
  resolveClientColumnPresets(apiPresets?: BoardColumnPreset[] | null): BoardColumnPreset[];
  getEffectivePresetGroups(preset: BoardColumnPreset): {
    inlineBlocked: boolean;
    gridTemplate: string;
    minWidth: number;
    groups: Array<{ id: string; label: string; leaves: Array<{ id: string }> }>;
  };
  resolveItemColumnId(
    item: Pick<BoardItem, "state" | "blocked_from">,
    preset: BoardColumnPreset
  ): string;
  buildFeatureSwimlanes(opts: {
    allItems: BoardItem[];
    filteredItems: BoardItem[];
    featuresMap?: Record<string, BoardFeature>;
    activeSessionsByFeature?: Record<string, FeatureActiveSession[]>;
    effectiveSprint: string;
    activeSprint?: string | null;
    embedScope: Pick<EmbedScope, "embedMode" | "lockedIde">;
    showArchived?: boolean;
    focusedFeature?: string;
  }): Array<{
    slug: string;
    title: string;
    status: string;
    orderRank: number;
    autoCollapseByDefault: boolean;
    otherSprintCount: number;
    otherSprintHint: string;
    sessions: Array<{ sessionId: string; ide: string; isLive: boolean }>;
  }>;
  mergeFeatureSessions(
    feature: BoardFeature | null | undefined,
    activeSessions: FeatureActiveSession[] | undefined,
    embedScope: Pick<EmbedScope, "embedMode" | "lockedIde">
  ): Array<{ sessionId: string; ide: string; isLive: boolean }>;
  validateColumnDotColor(dot?: string | null, states?: string[]): string;
  resolveFeatureColorTokens(color?: string | null): { key: string; color: string };
  renderSessionLineageHtml(sessions: unknown[]): string;
  renderFeatureChipHtml(slug: string | null | undefined, map?: Record<string, BoardFeature>): string;
  readStoredViewMode(): string;
  writeStoredViewMode(mode: string): void;
  readStoredGroupingMode(): "nested" | "sublanes";
  writeStoredGroupingMode(mode: "nested" | "sublanes"): void;
  readStoredHeaderCompact(): boolean;
  writeStoredHeaderCompact(compact: boolean): void;
  readStoredCollapsedLanes(projectId: string): { known: boolean; slugs: Set<string> };
  writeStoredCollapsedLanes(projectId: string, slugs: Iterable<string>): void;
  readStoredExpandedStories(projectId: string): { known: boolean; ids: Set<string> };
  writeStoredExpandedStories(projectId: string, ids: Iterable<string>): void;
  readStoredCollapsedSublanes(projectId: string): { known: boolean; ids: Set<string> };
  writeStoredCollapsedSublanes(projectId: string, ids: Iterable<string>): void;
  resolveEffectiveParentId(
    item: Pick<BoardItem, "id" | "parent_id" | "split_from"> | null | undefined,
    itemById: ReadonlyMap<string, Pick<BoardItem, "id" | "parent_id" | "split_from">>
  ): string | null;
  computeChildSummary(children: readonly BoardItem[]): {
    total: number;
    done: number;
    tasksTotal: number;
    tasksDone: number;
    openBugs: number;
    topBugSeverity: string | null;
    spikesTotal: number;
  };
  buildWorkItemHierarchy(items: readonly BoardItem[]): {
    itemById: Map<string, BoardItem>;
    effectiveParentById: Map<string, string | null>;
    topLevelItems: BoardItem[];
    childrenByParentId: Map<string, BoardItem[]>;
  };
}>("web/src/views/boardSwimlanes.ts", (spec) => {
  if (spec === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${spec}`);
});

function assertNoNestedButtons(html: string): void {
  const tokenRe = /<\/?button\b[^>]*>/gi;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0].startsWith("</")) {
      depth -= 1;
      assert.ok(depth >= 0, "Unbalanced </button> closing tag");
    } else {
      depth += 1;
      assert.equal(depth, 1, `Nested <button> tag detected near: ${html.slice(Math.max(0, m.index - 40), m.index + 80)}`);
    }
  }
  assert.equal(depth, 0, "Unclosed <button> tag detected");
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("web-board-swimlanes (S1-192)", () => {
  it("resolves built-in and custom column presets with safe blocked & unmapped fallbacks", () => {
    const fallbackPresets = swimlanesMod.resolveClientColumnPresets(undefined);
    assert.deepEqual(
      fallbackPresets.map((p) => p.id),
      ["grouped", "classic"]
    );

    const customPreset: BoardColumnPreset = {
      id: "discovery-delivery",
      label: "Discovery & Delivery",
      showBacklogByDefault: true,
      columns: [
        {
          id: "discovery",
          label: "Discovery",
          children: [
            { id: "intake", label: "Intake", states: ["backlog"] },
            { id: "shaping", label: "Shaping", states: ["ready", "design"] },
          ],
        },
        { id: "build", label: "Build", states: ["dev", "test"] },
        { id: "shipped", label: "Shipped", states: ["done"] },
      ],
    };
    const merged = swimlanesMod.resolveClientColumnPresets([customPreset]);
    assert.deepEqual(
      merged.map((p) => p.id),
      ["grouped", "classic", "discovery-delivery"]
    );

    const grouped = fallbackPresets[0]!;
    const classic = fallbackPresets[1]!;

    assert.equal(swimlanesMod.getEffectivePresetGroups(grouped).inlineBlocked, true);
    assert.equal(swimlanesMod.getEffectivePresetGroups(classic).inlineBlocked, false);

    // Blocked item maps to blocked_from in grouped/custom, dedicated column in classic
    assert.equal(
      swimlanesMod.resolveItemColumnId({ state: "blocked", blocked_from: "dev" }, grouped),
      "dev"
    );
    assert.equal(
      swimlanesMod.resolveItemColumnId({ state: "blocked", blocked_from: "design" }, grouped),
      "plan"
    );
    assert.equal(
      swimlanesMod.resolveItemColumnId({ state: "blocked", blocked_from: "dev" }, classic),
      "blocked"
    );
    // Missing blocked_from falls back safely (ready -> dev -> backlog -> leaves[0])
    assert.equal(
      swimlanesMod.resolveItemColumnId({ state: "blocked", blocked_from: null }, grouped),
      "backlog"
    );
    assert.equal(
      swimlanesMod.resolveItemColumnId({ state: "blocked", blocked_from: null }, customPreset),
      "shaping"
    );
    // Unmapped custom state never drops item
    assert.equal(
      swimlanesMod.resolveItemColumnId(
        { state: "unknown" as unknown as BoardItem["state"], blocked_from: null },
        grouped
      ),
      "backlog"
    );
  });

  it("sorts lanes Active (live -> blocked -> recent) -> Planned -> Completed (auto-collapsed) -> Unassigned, computes cross-sprint counts, and filters embed=1 sessions", () => {
    const featuresMap: Record<string, BoardFeature> = {
      "alpha-planned": {
        slug: "alpha-planned",
        title: "Alpha Planned",
        color: "amber",
        status: "planned",
        sessions: [],
      },
      "beta-completed": {
        slug: "beta-completed",
        title: "Beta Completed",
        color: "violet",
        status: "completed",
        sessions: [],
      },
      "gamma-blocked": {
        slug: "gamma-blocked",
        title: "Gamma Blocked",
        color: "coral",
        status: "active",
        last_active_at: "2026-12-28T06:00:00Z",
        sessions: [
          {
            session_id: "sess-vsc-1",
            ide: "copilot-vscode",
            actor: "backend-engineer",
            first_seen_at: "2026-12-28T05:00:00Z",
            last_seen_at: "2026-12-28T06:00:00Z",
          },
        ],
      },
      "delta-live": {
        slug: "delta-live",
        title: "Delta Live",
        color: "emerald",
        status: "active",
        last_active_at: "2026-12-28T05:30:00Z",
        sessions: [
          {
            session_id: "sess-agy-live",
            ide: "antigravity",
            actor: "ux-designer",
            first_seen_at: "2026-12-28T05:00:00Z",
            last_seen_at: "2026-12-28T05:30:00Z",
          },
          {
            session_id: "sess-claude-old",
            ide: "claude-code",
            actor: "architect",
            first_seen_at: "2026-12-28T04:00:00Z",
            last_seen_at: "2026-12-28T04:30:00Z",
          },
        ],
      },
      "zeta-archived": {
        slug: "zeta-archived",
        title: "Zeta Archived",
        color: "indigo",
        status: "archived",
        sessions: [],
      },
    };

    const allItems: BoardItem[] = [
      { id: "S1-01", type: "story", role: "frontend", sprint: "S1", state: "ready", title: "Planned", feature: "alpha-planned", points: 2 },
      { id: "S1-02", type: "task", role: "backend", sprint: "S1", state: "done", title: "Done 1", feature: "beta-completed", points: 3 },
      { id: "S1-03", type: "story", role: "backend", sprint: "S1", state: "blocked", blocked_from: "dev", title: "Blocked", feature: "gamma-blocked", points: 5 },
      { id: "S1-04", type: "story", role: "frontend", sprint: "S1", state: "dev", title: "Live work", feature: "delta-live", points: 5 },
      { id: "S2-01", type: "story", role: "frontend", sprint: "S2", state: "backlog", title: "Next sprint", feature: "delta-live", points: 3 },
      { id: "S2-02", type: "task", role: "backend", sprint: "S2", state: "backlog", title: "Next sprint 2", feature: "delta-live", points: 2 },
      { id: "S1-05", type: "task", role: "qa", sprint: "S1", state: "done", title: "Archived item", feature: "zeta-archived", points: 1 },
      { id: "S1-06", type: "task", role: "qa", sprint: "S1", state: "ready", title: "Legacy item", feature: null, points: 1 },
    ];

    const s1Items = allItems.filter((i) => i.sprint === "S1");
    const activeSessionsByFeature: Record<string, FeatureActiveSession[]> = {
      "delta-live": [
        {
          sessionId: "sess-agy-live",
          ide: "antigravity",
          status: "WORKING",
          isLive: true,
          updatedAt: "2026-12-28T06:50:00Z",
        },
        {
          sessionId: "sess-claude-old",
          ide: "claude-code",
          status: "WORKING",
          isLive: true,
          updatedAt: "2026-12-28T06:40:00Z",
        },
      ],
    };

    const lanes = swimlanesMod.buildFeatureSwimlanes({
      allItems,
      filteredItems: s1Items,
      featuresMap,
      activeSessionsByFeature,
      effectiveSprint: "S1",
      activeSprint: "S1",
      embedScope: { embedMode: true, lockedIde: "antigravity" },
      showArchived: false,
    });

    assert.deepEqual(
      lanes.map((l) => l.slug),
      ["delta-live", "gamma-blocked", "alpha-planned", "beta-completed", "__unassigned__"]
    );
    assert.equal(lanes[0]?.otherSprintCount, 2);
    assert.equal(lanes[0]?.otherSprintHint, "+2 in S2");
    assert.equal(lanes[3]?.autoCollapseByDefault, true);
    // embed=1 locked to antigravity excludes claude-code & copilot-vscode sessions
    assert.deepEqual(
      lanes[0]?.sessions.map((s) => s.sessionId),
      ["sess-agy-live"]
    );
    assert.equal(lanes[1]?.sessions.length, 0);

    // Enabling showArchived surfaces archived lane below completed and above unassigned
    const withArchived = swimlanesMod.buildFeatureSwimlanes({
      allItems,
      filteredItems: s1Items,
      featuresMap,
      activeSessionsByFeature,
      effectiveSprint: "S1",
      activeSprint: "S1",
      embedScope: { embedMode: false, lockedIde: null },
      showArchived: true,
    });
    assert.deepEqual(
      withArchived.map((l) => l.slug),
      [
        "delta-live",
        "gamma-blocked",
        "alpha-planned",
        "beta-completed",
        "zeta-archived",
        "__unassigned__",
      ]
    );
  });

  it("handles localStorage persistence cleanly and never throws when storage is blocked", () => {
    const store = new Map<string, string>();
    const domOk = installFakeDom(store);
    cleanups.push(domOk.restore);

    swimlanesMod.writeStoredViewMode("kanban");
    assert.equal(swimlanesMod.readStoredViewMode(), "kanban");
    swimlanesMod.writeStoredHeaderCompact(true);
    assert.equal(swimlanesMod.readStoredHeaderCompact(), true);
    swimlanesMod.writeStoredCollapsedLanes("proj-1", ["feat-b", "feat-a"]);
    const loaded = swimlanesMod.readStoredCollapsedLanes("proj-1");
    assert.equal(loaded.known, true);
    assert.deepEqual(Array.from(loaded.slugs), ["feat-a", "feat-b"]);

    domOk.restore();

    const domThrow = installFakeDom(undefined, true);
    cleanups.push(domThrow.restore);
    assert.doesNotThrow(() => {
      swimlanesMod.writeStoredViewMode("list");
      swimlanesMod.writeStoredHeaderCompact(false);
      swimlanesMod.writeStoredCollapsedLanes("proj-1", ["x"]);
    });
    assert.equal(swimlanesMod.readStoredViewMode(), "swimlanes");
    assert.equal(swimlanesMod.readStoredHeaderCompact(), false);
    assert.equal(swimlanesMod.readStoredCollapsedLanes("proj-1").known, false);
  });

  it("escapes untrusted XSS payloads in feature titles, slugs, sessions, and validates color/dot tokens", () => {
    const xss = '<img src=x onerror="alert(1)"><script>evil()</script>';
    const featuresMap: Record<string, BoardFeature> = {
      "xss-slug": {
        slug: "xss-slug",
        title: xss,
        color: "emerald",
        status: "active",
      },
    };
    const chipHtml = swimlanesMod.renderFeatureChipHtml("xss-slug", featuresMap);
    assert.equal(chipHtml.includes("<script>"), false);
    assert.equal(chipHtml.includes("<img"), false);
    assert.ok(chipHtml.includes("&lt;img src=x"));

    const lineageHtml = swimlanesMod.renderSessionLineageHtml([
      {
        sessionId: 'sid"><script>alert(1)</script>',
        ide: "antigravity",
        actor: 'actor"<svg onload=alert(1)>',
        isLive: true,
        lastSeenMs: Date.now(),
      },
    ]);
    assert.equal(lineageHtml.includes("<script>"), false);
    assert.equal(lineageHtml.includes("<svg"), false);

    // Injection attempt in dot / color is rejected safely
    assert.equal(
      swimlanesMod.validateColumnDotColor("red; background:url(javascript:alert(1))", ["dev"]),
      "var(--board-dev-dot)"
    );
    assert.equal(swimlanesMod.validateColumnDotColor("#10B981", ["dev"]), "#10B981");
    assert.equal(
      swimlanesMod.resolveFeatureColorTokens("emerald;color:red").key,
      "slate"
    );
  });

  it("renders AgileBoardView Swimlanes with DONE_CAP=3, cross-sprint jump, compact header, sticky scroll data-scrolled, and session jump", async () => {
    const store = new Map<string, string>();
    const dom = installFakeDom(store);
    cleanups.push(dom.restore);

    const jumps: Array<{ projectId: string; sessionId?: string }> = [];
    const sampleBoard: BoardApiResponse = {
      ok: true,
      project: "agent-studio",
      projects: [],
      openBugs: [],
      qaGate: { required: true, passedCount: 5, blockedItems: [] },
      defaultColumnPreset: "grouped",
      columnPresets: swimlanesMod.BUILTIN_COLUMN_PRESETS,
      activeSessionsByFeature: {
        "feat-one": [
          {
            sessionId: "live-sess-99",
            ide: "antigravity",
            status: "WORKING",
            isLive: true,
            updatedAt: "2026-12-28T06:55:00Z",
          },
        ],
      },
      board: {
        project: "agent-studio",
        active_sprint: "S1",
        sprints: {
          S1: { goal: "Ship Swimlanes", status: "active" },
          S2: { goal: "Polish", status: "planned" },
        },
        features: {
          "feat-one": {
            slug: "feat-one",
            title: "Feature One <script>x</script>",
            color: "emerald",
            status: "active",
            sessions: [
              {
                session_id: "live-sess-99",
                ide: "antigravity",
                actor: "frontend-engineer",
                first_seen_at: "2026-12-28T06:00:00Z",
                last_seen_at: "2026-12-28T06:55:00Z",
              },
            ],
          },
          "feat-done": {
            slug: "feat-done",
            title: "Completed Feature",
            color: "cobalt",
            status: "completed",
          },
        },
        items: [
          { id: "S1-01", type: "story", role: "frontend", sprint: "S1", state: "dev", title: "Active item", feature: "feat-one", points: 3 },
          { id: "S1-02", type: "task", role: "frontend", sprint: "S1", state: "done", title: "Done 1", feature: "feat-one", points: 1 },
          { id: "S1-03", type: "task", role: "frontend", sprint: "S1", state: "done", title: "Done 2", feature: "feat-one", points: 1 },
          { id: "S1-04", type: "task", role: "frontend", sprint: "S1", state: "done", title: "Done 3", feature: "feat-one", points: 1 },
          { id: "S1-05", type: "task", role: "frontend", sprint: "S1", state: "done", title: "Done 4", feature: "feat-one", points: 1 },
          { id: "S1-06", type: "task", role: "frontend", sprint: "S1", state: "done", title: "Done 5", feature: "feat-one", points: 1 },
          { id: "S2-01", type: "story", role: "backend", sprint: "S2", state: "backlog", title: "S2 item", feature: "feat-one", points: 2 },
          { id: "S1-07", type: "task", role: "qa", sprint: "S1", state: "done", title: "All done", feature: "feat-done", points: 2 },
        ],
        testruns: [],
      },
    };

    const boardMod = loadTranspiledTsModule<{
      AgileBoardView: new (
        root: unknown,
        cb: {
          onJumpToLiveStudio: (projectId: string, sessionId?: string) => void;
          onProjectsDiscovered: () => void;
        }
      ) => {
        setEmbedScope(scope: EmbedScope): void;
        load(projectId: string, workspace?: string): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/AgileBoard.ts", (spec) => {
      if (spec === "../api.js") {
        return {
          fetchBoard: async () => sampleBoard,
          fetchWorkspaceStatus: async () => ({ configured: true, hasBoardFile: true }),
          getBoardCriticalPath: async () => ({
            ok: true,
            projectId: "agent-studio",
            sprint: "S1",
            projectDesignEnabled: false,
            report: null,
          }),
        };
      }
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
      if (spec === "./boardSwimlanes.js") return swimlanesMod;
      throw new Error(`Unexpected import ${spec}`);
    });

    const root = new FakeElement("div");
    const view = new boardMod.AgileBoardView(root, {
      onJumpToLiveStudio: (projectId, sessionId) => {
        jumps.push({ projectId, sessionId });
      },
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => view.dispose());

    await view.load("agent-studio", "/repo/agent-studio");

    // Escaped title & SWIMLANE_DONE_COMPACT_LIMIT = 3 (5 done -> "Show 2 earlier done")
    assert.equal(root.innerHTML.includes("<script>x</script>"), false);
    assert.ok(root.innerHTML.includes("Feature One &lt;script&gt;x&lt;/script&gt;"));
    assert.ok(root.innerHTML.includes("Show 2 earlier done"));
    assert.equal(root.innerHTML.includes("Done 4"), false);

    // Completed lane is auto-collapsed
    const completedToggle = root.querySelector('button[data-toggle-lane="feat-done"]');
    assert.equal(completedToggle?.getAttribute("aria-expanded"), "false");

    // Expand done cell reveals Done 4 & Done 5
    root.querySelector('button[data-expand-done="feat-one::done"]')?.click();
    assert.ok(root.innerHTML.includes("Done 4"));
    assert.ok(root.innerHTML.includes("Collapse earlier done"));

    // Sticky scroll listener sets data-scrolled="true" when scrollTop > 2
    const scroller = root.querySelector(".swimlane-scroll");
    assert.ok(scroller);
    scroller.scrollTop = 48;
    scroller.dispatchEvent({ type: "scroll" });
    assert.equal(scroller.getAttribute("data-scrolled"), "true");

    // Compact header toggle updates .is-compact & persists
    root.querySelector("#headerCompactBtn")?.click();
    assert.ok(root.querySelector("#boardHeader")?.classList.contains("is-compact"));
    assert.equal(store.get("agent-studio.board.headerCompact"), "1");

    // Session pill jumps to Live Studio with sessionId
    root.querySelector('button[data-jump-session="live-sess-99"]')?.click();
    assert.deepEqual(jumps, [{ projectId: "agent-studio", sessionId: "live-sess-99" }]);

    // Cross-sprint pill switches sprint to "all" filtered to feat-one
    root.querySelector('button[data-expand-feature-sprints="feat-one"]')?.click();
    assert.ok(root.innerHTML.includes("S2 item"));
  });

  it("enforces bounded scroll chain, sticky z-index:6 headers, 8+1 palette tokens, and Fold 7 three-tier CSS contracts", () => {
    const boardCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/board.css"), "utf8");
    const respCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/responsive.css"), "utf8");
    const mcpCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/mcp-app-theme.css"), "utf8");
    const appTs = fs.readFileSync(path.join(REPO_ROOT, "web/src/app.ts"), "utf8");

    // Bounded flex chain inside .app-shell (no literal height: 100dvh on .board-view)
    const boardViewBlock = boardCss.match(/\.board-view\s*\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(boardViewBlock.includes("min-height: 0"));
    assert.ok(boardViewBlock.includes("overflow: hidden"));
    assert.equal(boardViewBlock.includes("100dvh"), false);

    // Scrollers & pinned sticky headers
    assert.ok(boardCss.includes(".swimlane-scroll"));
    assert.ok(boardCss.includes(".kanban-scroll"));
    assert.ok(boardCss.includes(".list-scroll"));
    assert.ok(boardCss.includes("position: sticky;\n  top: 0;\n  z-index: 6;") || boardCss.includes("z-index: 6"));
    assert.ok(boardCss.includes("z-index: 0"));
    assert.ok(boardCss.includes("z-index: 2"));
    assert.ok(boardCss.includes('[data-scrolled="true"] .matrix-head'));
    assert.ok(boardCss.includes('[data-scrolled="true"] .issue-table thead th'));

    // 8 assignable feature palette tokens + slate in Dark, Light, and MCP App Light
    for (const color of ["emerald", "cobalt", "coral", "violet", "amber", "teal", "indigo", "rose", "slate"]) {
      assert.ok(boardCss.includes(`--feat-${color}:`), `board.css missing --feat-${color}`);
      assert.ok(mcpCss.includes(`--feat-${color}:`), `mcp-app-theme.css missing --feat-${color}`);
    }

    // Three-tier Fold 7 responsive + forced-colors + reduced-motion + coarse pointers
    assert.ok(boardCss.includes("@media (min-width: 640px) and (max-width: 1020px)"));
    assert.ok(boardCss.includes("@media (horizontal-viewport-segments: 2)"));
    assert.ok(respCss.includes("env(viewport-segment-width 0 0)"));
    assert.ok(boardCss.includes("@media (max-width: 639px)"));
    assert.ok(boardCss.includes("scroll-padding-bottom"));
    assert.ok(boardCss.includes("@media (forced-colors: active)"));
    assert.ok(boardCss.includes("@media (prefers-reduced-motion: reduce)"));
    assert.ok(boardCss.includes("@media (pointer: coarse)"));
    assert.ok(respCss.includes("min-block-size: 44px"));

    // app.ts embed=1 scoping guard on onJumpToLiveStudio
    assert.ok(appTs.includes("onJumpToLiveStudio: (projectId, sessionId)"));
    assert.ok(appTs.includes("known.ide === this.lockedIde"));
    // Fail closed when !known in embedMode (never `!known || known.ide === this.lockedIde`)
    assert.equal(appTs.includes("!known ||"), false);
    assert.ok(
      appTs.includes("Boolean(this.lockedIde) &&") &&
        appTs.includes("known != null &&") &&
        appTs.includes("known.ide === this.lockedIde")
    );

    // Tightened CSS block-level assertions
    const viewsCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/views.css"), "utf8");
    const matrixHeadBlock =
      boardCss.match(/\.board-view\s+\.matrix-head\s*\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(matrixHeadBlock.includes("position: sticky"));
    assert.ok(matrixHeadBlock.includes("top: 0"));
    assert.ok(matrixHeadBlock.includes("z-index: 6"));

    const issueThBlock =
      boardCss.match(/\.board-view\s+\.issue-table\s+thead\s+th[\s\S]*?\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(issueThBlock.includes("position: sticky"));
    assert.ok(issueThBlock.includes("top: 0"));
    assert.ok(issueThBlock.includes("z-index: 6"));

    const swimlaneRowsBlock =
      boardCss.match(/\.board-view\s+\.swimlane-rows\s*\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(swimlaneRowsBlock.includes("z-index: 2"));

    const backdropBlock =
      boardCss.match(/\.board-view\s+\.board-column-backdrop\s*\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(backdropBlock.includes("z-index: 0"));

    const laneHeadLeftBlock =
      boardCss.match(/\.board-view\s+\.lane-head-left\s*\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(laneHeadLeftBlock.includes("position: sticky"));
    assert.ok(laneHeadLeftBlock.includes("left: 10px"));

    const sheetBodyBlock =
      viewsCss.match(/dialog\.board-sheet-dialog\s+\.sheet-body\s*\{[\s\S]*?\}/)?.[0] ?? "";
    assert.ok(sheetBodyBlock.includes("scroll-padding-bottom"));

    // Coarse pointer & forced-colors block checks (top-level sections at bottom of board.css)
    const coarseIdx = boardCss.lastIndexOf("@media (pointer: coarse)");
    assert.ok(coarseIdx >= 0);
    const coarseSection = boardCss.slice(coarseIdx);
    assert.ok(coarseSection.includes(".board-view .btn-secondary.btn-sm"));
    assert.ok(coarseSection.includes("button.k-feat-chip"));
    assert.ok(coarseSection.includes(".board-view .board-head-actions .btn-primary"));
    assert.ok(coarseSection.includes("min-block-size: var(--target-touch)"));

    const forcedIdx = boardCss.lastIndexOf("@media (forced-colors: active)");
    assert.ok(forcedIdx >= 0 && forcedIdx < coarseIdx);
    const forcedSection = boardCss.slice(forcedIdx, coarseIdx);
    for (const cls of [
      ".compact-vel-pill",
      ".lane-status-pill",
      ".cnt-pill",
      ".focus-banner",
      ".migration-banner",
      ".lane-prog-track",
      ".lane-prog-fill",
      '[data-scrolled="true"] .matrix-head',
    ]) {
      assert.ok(forcedSection.includes(cls), `forced-colors section missing ${cls}`);
    }
    assert.ok(forcedSection.includes("forced-color-adjust: none"));
    assert.ok(forcedSection.includes("border-bottom: 2px solid CanvasText"));

    // Dual-screen hinge margins
    const segIdx = boardCss.indexOf("@media (horizontal-viewport-segments: 2)");
    assert.ok(segIdx >= 0);
    const segSection = boardCss.slice(segIdx, boardCss.indexOf("/* Tier 1:", segIdx));
    assert.ok(segSection.includes(".board-toolbar"));
    assert.ok(segSection.includes(".board-cpm-wrap"));
    assert.ok(segSection.includes(".board-dynamic-banners"));
    assert.ok(segSection.includes("margin-inline: 12px"));
  });

  it("fetchBoard() forwards embed=1 & ide params, preserves S1-191/S1-192 wire fields, and strips prototype keys", async () => {
    const dom = installFakeDom(new Map());
    cleanups.push(dom.restore);

    const g = globalThis as unknown as { fetch?: unknown };
    const prevFetch = g.fetch;
    cleanups.push(() => {
      g.fetch = prevFetch;
    });

    const requestedUrls: string[] = [];
    const payload = JSON.parse(`{
      "ok": true,
      "project": { "id": "agent-studio", "title": "Agent Studio", "qaGateRequired": true },
      "defaultColumnPreset": "grouped",
      "columnPresets": [
        { "id": "grouped", "label": "Server Override Attempt", "columns": [{ "id": "x", "label": "X", "states": ["dev"] }] },
        { "id": "custom-flow", "label": "Custom Flow", "columns": [{ "id": "work", "label": "Work", "states": ["dev", "test"] }] }
      ],
      "activeSessionsByFeature": {
        "feat-one": [{ "sessionId": "s-live", "ide": "antigravity", "status": "WORKING", "isLive": true }],
        "constructor": [{ "sessionId": "evil", "ide": "antigravity", "status": "WORKING", "isLive": true }],
        "__proto__": [{ "sessionId": "evil2", "ide": "antigravity", "status": "WORKING", "isLive": true }]
      },
      "board": {
        "project": "agent-studio",
        "active_sprint": "S1",
        "features": {
          "feat-one": { "slug": "feat-one", "title": "Feature One", "color": "emerald", "status": "active" },
          "constructor": { "slug": "constructor", "title": "Bad", "color": "rose", "status": "active" },
          "prototype": { "slug": "prototype", "title": "Bad2", "color": "rose", "status": "active" },
          "__proto__": { "slug": "__proto__", "title": "Bad3", "color": "rose", "status": "active" }
        },
        "items": [],
        "testruns": []
      }
    }`);

    g.fetch = async (url: string) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify(payload),
      };
    };

    const apiMod = loadTranspiledTsModule<{
      setMcpAppTransport(client: unknown): void;
      fetchBoard(opts: {
        project?: string;
        workspace?: string;
        sprint?: string;
        showDone?: boolean;
        embed?: boolean;
        ide?: string | null;
      }): Promise<BoardApiResponse>;
    }>("web/src/api.ts", (spec) => {
      if (spec === "./state/snapshot.js") {
        return { normalizePendingHumanPrompt: (x: unknown) => x, normalizeServerSnapshot: (x: unknown) => x };
      }
      if (spec === "./state/modelIndex.js") {
        return {
          normalizeModelIndexHealth: (x: unknown) => x,
          normalizeModelIndexView: (x: unknown) => x,
          normalizeWorkflowRouting: (x: unknown) => x,
          synthesizeModelIndexViewFromTeam: (x: unknown) => x,
        };
      }
      if (spec === "./utils.js") return webUtils;
      if (spec === "./utils/feedbackUrl.js") {
        return {
          buildPrefilledIssueUrl: () => "",
          FEEDBACK_GITHUB_OWNER: "",
          FEEDBACK_GITHUB_REPO: "",
          FEEDBACK_NEW_ISSUE_URL: "",
          isAllowedFeedbackIssueUrl: () => false,
          isAllowedFeedbackNewIssueUrl: () => false,
          sanitizeClientDiagnostics: (x: unknown) => x,
        };
      }
      throw new Error(`Unexpected import ${spec}`);
    });

    const res = await apiMod.fetchBoard({
      project: "agent-studio",
      workspace: "/repo",
      showDone: true,
      embed: true,
      ide: "antigravity",
    });

    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0]!.includes("embed=1"));
    assert.ok(requestedUrls[0]!.includes("ide=antigravity"));
    assert.equal(res.defaultColumnPreset, "grouped");
    assert.equal(res.columnPresets?.length, 2);
    assert.equal(res.board?.features?.["feat-one"]?.title, "Feature One");
    assert.equal(
      Object.prototype.hasOwnProperty.call(res.board?.features ?? {}, "constructor"),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(res.board?.features ?? {}, "prototype"),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(res.activeSessionsByFeature ?? {}, "constructor"),
      false
    );
    assert.equal(res.activeSessionsByFeature?.["feat-one"]?.[0]?.sessionId, "s-live");

    // Server presets must never overwrite immutable built-in grouped/classic presets
    const clientPresets = swimlanesMod.resolveClientColumnPresets(res.columnPresets);
    assert.deepEqual(
      clientPresets.map((p) => p.id),
      ["grouped", "classic", "custom-flow"]
    );
    assert.equal(
      clientPresets[0]?.label,
      swimlanesMod.BUILTIN_COLUMN_PRESETS[0]?.label
    );

    // MCP App transport also forwards embed + ide
    const mcpCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    apiMod.setMcpAppTransport({
      callServerTool: async (params: { name: string; arguments?: Record<string, unknown> }) => {
        mcpCalls.push(params);
        return { structuredContent: payload };
      },
    });
    cleanups.push(() => apiMod.setMcpAppTransport(null));
    await apiMod.fetchBoard({
      project: "agent-studio",
      showDone: true,
      embed: true,
      ide: "antigravity",
    });
    assert.equal(mcpCalls[0]?.name, "app_get_board");
    assert.equal(mcpCalls[0]?.arguments?.embed, true);
    assert.equal(mcpCalls[0]?.arguments?.ide, "antigravity");
  });

  it("defends against prototype-key lookups, enforces fail-closed embed=1 sessions, and handles Cover <640px + Kanban/List", async () => {
    // 1. Prototype keys never leak Function text into dot colors or crash swimlane building
    assert.equal(swimlanesMod.validateColumnDotColor("constructor", ["dev"]), "var(--board-dev-dot)");
    assert.equal(swimlanesMod.validateColumnDotColor("prototype", ["test"]), "var(--status-work-dot)");
    assert.equal(swimlanesMod.validateColumnDotColor("__proto__", []), "var(--status-idle-dot)");
    assert.equal(swimlanesMod.resolveFeatureColorTokens("toString").key, "slate");

    const protoLanes = swimlanesMod.buildFeatureSwimlanes({
      allItems: [
        { id: "S1-90", type: "task", role: "dev", sprint: "S1", state: "dev", title: "Proto key item", feature: "constructor", points: 2 },
        { id: "S1-91", type: "task", role: "dev", sprint: "S1", state: "ready", title: "Proto2", feature: "prototype", points: 1 },
      ],
      filteredItems: [
        { id: "S1-90", type: "task", role: "dev", sprint: "S1", state: "dev", title: "Proto key item", feature: "constructor", points: 2 },
        { id: "S1-91", type: "task", role: "dev", sprint: "S1", state: "ready", title: "Proto2", feature: "prototype", points: 1 },
      ],
      featuresMap: {},
      activeSessionsByFeature: {},
      effectiveSprint: "S1",
      activeSprint: "S1",
      embedScope: { embedMode: true, lockedIde: "antigravity" },
    });
    assert.equal(protoLanes.length, 2);
    assert.equal(protoLanes[0]?.sessions.length, 0);
    const protoChip = swimlanesMod.renderFeatureChipHtml("constructor", {});
    assert.equal(protoChip.includes("function "), false);

    // 2. embed=1 fail-closed: missing/unknown IDE and untagged last_session_id are excluded
    const mergedEmbed = swimlanesMod.mergeFeatureSessions(
      {
        slug: "f1",
        title: "F1",
        color: "emerald",
        status: "active",
        last_session_id: "untagged-last-sid",
        last_active_at: "2026-12-28T06:50:00Z",
        sessions: [
          { session_id: "missing-ide-sid", first_seen_at: "2026-12-28T06:00:00Z", last_seen_at: "2026-12-28T06:10:00Z" },
          { session_id: "unknown-ide-sid", ide: "unknown", first_seen_at: "2026-12-28T06:00:00Z", last_seen_at: "2026-12-28T06:20:00Z" },
          { session_id: "foreign-sid", ide: "claude-code", first_seen_at: "2026-12-28T06:00:00Z", last_seen_at: "2026-12-28T06:30:00Z" },
          { session_id: "verified-agy-sid", ide: "antigravity", first_seen_at: "2026-12-28T06:00:00Z", last_seen_at: "2026-12-28T06:40:00Z" },
        ],
      },
      undefined,
      { embedMode: true, lockedIde: "antigravity" }
    );
    assert.deepEqual(
      mergedEmbed.map((s) => s.sessionId),
      ["verified-agy-sid"]
    );

    // 3. Cover <640px: default compact header, .accordion-stack scroll save/restore, dispose(), Kanban DONE=8, List, & fail-closed handoff session
    const store = new Map<string, string>();
    const dom = installFakeDom(store, false, true);
    cleanups.push(dom.restore);

    const fetchCalls: Array<{ embed?: boolean; ide?: string | null }> = [];
    const doneItems: BoardItem[] = Array.from({ length: 10 }, (_v, idx) => ({
      id: `S1-D${idx + 1}`,
      type: "task",
      role: "frontend",
      sprint: "S1",
      state: "done",
      title: `Done task ${idx + 1}`,
      feature: "feat-cover",
      points: 1,
    }));

    const sampleCoverBoard: BoardApiResponse = {
      ok: true,
      project: "agent-studio",
      projects: [],
      openBugs: [],
      qaGate: { required: true, passedCount: 10, blockedItems: [] },
      board: {
        project: "agent-studio",
        active_sprint: "S1",
        features: {
          "feat-cover": {
            slug: "feat-cover",
            title: "Cover Feature",
            color: "cobalt",
            status: "active",
            last_session_id: "untagged-last-99",
          },
        },
        items: [
          {
            id: "S1-ACTIVE",
            type: "story",
            role: "frontend",
            sprint: "S1",
            state: "dev",
            title: "Active Cover Story",
            feature: "feat-cover",
            points: 3,
            handoff: {
              kind: "fresh_context",
              status: "pending_handoff",
              actor: "frontend-engineer",
              session_id: "untagged-handoff-sid",
              objective: "Obj",
              summary: "Sum",
              continuation_brief: "Brief",
              created_at: "2026-12-28T06:00:00Z",
            },
          },
          ...doneItems,
        ],
        testruns: [],
      },
    };

    const boardMod = loadTranspiledTsModule<{
      AgileBoardView: new (
        root: unknown,
        cb: {
          onJumpToLiveStudio: (projectId: string, sessionId?: string) => void;
          onProjectsDiscovered: () => void;
        }
      ) => {
        setEmbedScope(scope: EmbedScope): void;
        load(projectId: string, workspace?: string): Promise<void>;
        dispose(): void;
      };
    }>("web/src/views/AgileBoard.ts", (spec) => {
      if (spec === "../api.js") {
        return {
          fetchBoard: async (opts: { embed?: boolean; ide?: string | null }) => {
            fetchCalls.push({ embed: opts.embed, ide: opts.ide });
            return sampleCoverBoard;
          },
          fetchWorkspaceStatus: async () => ({ configured: true, hasBoardFile: true }),
          getBoardCriticalPath: async () => ({
            ok: true,
            projectId: "agent-studio",
            sprint: "S1",
            projectDesignEnabled: false,
            report: null,
          }),
        };
      }
      if (spec === "../components/WorkspaceOnboardingCard.js") {
        return { mountWorkspaceOnboardingBanner: () => {}, mountWorkspaceOnboardingCard: () => {} };
      }
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      if (spec === "../utils/panelResizer.js") {
        return { attachPanelResizer: () => ({ destroy: () => {} }) };
      }
      if (spec === "./boardSwimlanes.js") return swimlanesMod;
      throw new Error(`Unexpected import ${spec}`);
    });

    const root = new FakeElement("div");
    const view = new boardMod.AgileBoardView(root, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    view.setEmbedScope({ embedMode: true, lockedIde: "antigravity", lockedWorkspace: "/repo" });
    await view.load("agent-studio", "/repo");

    // fetchBoard received embed & ide
    assert.deepEqual(fetchCalls[0], { embed: true, ide: "antigravity" });

    // Cover default headerCompact = true when localStorage has no stored preference; no aria-pressed
    const compactBtn = root.querySelector("#headerCompactBtn");
    assert.ok(root.querySelector("#boardHeader")?.classList.contains("is-compact"));
    assert.equal(compactBtn?.getAttribute("aria-expanded"), "false");
    assert.equal(compactBtn?.getAttribute("aria-pressed"), null);

    // No orphan role="row" / role="columnheader"
    assert.equal(root.innerHTML.includes('role="row"'), false);
    assert.equal(root.innerHTML.includes('role="columnheader"'), false);

    // Fail-closed handoff.session_id in embed=1 inspector
    root.querySelector('.k-card[data-item-id="S1-ACTIVE"]')?.click();
    assert.equal(dom.body.innerHTML.includes("untagged-handoff-sid"), false);
    assert.equal(dom.body.innerHTML.includes("untagged-last-99"), false);

    // Cover .accordion-stack scroll save/restore + data-scrolled
    const accStack = root.querySelector(".accordion-stack");
    assert.ok(accStack);
    accStack.scrollTop = 72;
    accStack.dispatchEvent({ type: "scroll" });
    assert.equal(accStack.getAttribute("data-scrolled"), "true");

    // Trigger re-render via #headerCompactBtn click -> expands header and preserves .accordion-stack scrollTop!
    root.querySelector("#headerCompactBtn")?.click();
    assert.equal(root.querySelector("#boardHeader")?.classList.contains("is-compact"), false);
    assert.equal(store.get("agent-studio.board.headerCompact"), "0");
    assert.equal(root.querySelector(".accordion-stack")?.scrollTop, 72);
    assert.equal(root.querySelector(".swimlane-scroll")?.scrollTop, 0);

    // dispose() removes scroll listener cleanly
    const activeAcc = root.querySelector(".accordion-stack");
    assert.equal(activeAcc?.listeners.get("scroll")?.length, 1);
    view.dispose();
    assert.equal(activeAcc?.listeners.get("scroll")?.length, 0);

    // Kanban DONE_COMPACT_LIMIT = 8 & List view rendering
    const store2 = new Map<string, string>();
    const dom2 = installFakeDom(store2, false, false);
    cleanups.push(dom2.restore);
    const root2 = new FakeElement("div");
    const view2 = new boardMod.AgileBoardView(root2, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => view2.dispose());
    await view2.load("agent-studio", "/repo");

    root2.querySelector('button[data-view-mode="kanban"]')?.click();
    assert.ok(root2.innerHTML.includes("Show 2 earlier done"));
    assert.equal(root2.innerHTML.includes("Done task 9"), false);
    root2.querySelector('button[data-expand-done="kanban::done"]')?.click();
    assert.ok(root2.innerHTML.includes("Done task 9"));
    assert.ok(root2.innerHTML.includes("Done task 10"));

    root2.querySelector('button[data-view-mode="list"]')?.click();
    assert.ok(root2.querySelector(".issue-table"));
    assert.ok(root2.innerHTML.includes("Cover Feature"));
    assert.ok(root2.innerHTML.includes("Active Cover Story"));
  });

  it("resolves effective parent_id / split_from with cycle & missing-parent guards, builds sorted hierarchy, and computes child summaries", () => {
    const items: BoardItem[] = [
      { id: "S1-187", type: "story", role: "frontend", state: "dev", title: "Parent Story" },
      { id: "T-DONE", type: "task", role: "frontend", state: "done", title: "Done task", parent_id: "S1-187" },
      { id: "T-DEV", type: "task", role: "backend", state: "dev", title: "Dev task", parent_id: "S1-187", split_from: "S1-OTHER" },
      { id: "SP-1", type: "spike", role: "architect", state: "ready", title: "Open spike", split_from: "S1-187" },
      { id: "BUG-S2", type: "bug", role: "qa", state: "dev", severity: "S2", title: "S2 bug", parent_id: "S1-187" },
      { id: "BUG-S1", type: "bug", role: "qa", state: "test", severity: "S1", title: "S1 bug", parent_id: "S1-187" },
      { id: "BUG-DONE", type: "bug", role: "qa", state: "done", severity: "S1", title: "Done bug", parent_id: "S1-187" },
      { id: "ORPHAN", type: "task", role: "qa", state: "ready", title: "Missing parent", parent_id: "S1-MISSING" },
      { id: "SELF", type: "task", role: "qa", state: "ready", title: "Self ref", parent_id: "SELF" },
      { id: "CYC-A", type: "task", role: "qa", state: "dev", title: "Cycle A", parent_id: "CYC-B" },
      { id: "CYC-B", type: "task", role: "qa", state: "dev", title: "Cycle B", parent_id: "CYC-A" },
      { id: "CYC-TAIL", type: "task", role: "qa", state: "dev", title: "Tail into cycle", parent_id: "CYC-A" },
    ];

    const hierarchy = swimlanesMod.buildWorkItemHierarchy(items);
    // parent_id wins over split_from
    assert.equal(hierarchy.effectiveParentById.get("T-DEV"), "S1-187");
    // split_from fallback when parent_id is absent
    assert.equal(hierarchy.effectiveParentById.get("SP-1"), "S1-187");
    // Missing parent, self-reference, and cycles resolve cleanly to null
    assert.equal(hierarchy.effectiveParentById.get("ORPHAN"), null);
    assert.equal(hierarchy.effectiveParentById.get("SELF"), null);
    assert.equal(hierarchy.effectiveParentById.get("CYC-A"), null);
    assert.equal(hierarchy.effectiveParentById.get("CYC-B"), null);
    assert.equal(hierarchy.effectiveParentById.get("CYC-TAIL"), null);

    // Top-level PBIs include Story + unparented/cyclic/missing-parent items
    assert.deepEqual(
      hierarchy.topLevelItems.map((i) => i.id),
      ["S1-187", "ORPHAN", "SELF", "CYC-A", "CYC-B", "CYC-TAIL"]
    );

    // Children sorted: open Bugs by severity (S1 -> S2) -> Spikes -> active Tasks -> Done items
    const kids = hierarchy.childrenByParentId.get("S1-187") ?? [];
    assert.deepEqual(
      kids.map((k) => k.id),
      ["BUG-S1", "BUG-S2", "SP-1", "T-DEV", "BUG-DONE", "T-DONE"]
    );

    const summary = swimlanesMod.computeChildSummary(kids);
    assert.deepEqual(summary, {
      total: 6,
      done: 2,
      tasksTotal: 2,
      tasksDone: 1,
      openBugs: 2,
      topBugSeverity: "S1",
      spikesTotal: 1,
    });

    // Case-insensitive dedup in resolveClientColumnPresets
    const presets = swimlanesMod.resolveClientColumnPresets([
      { id: "Grouped", label: "Upper", columns: [{ id: "x", label: "X", states: ["dev"] }] },
      { id: "CLASSIC", label: "Upper2", columns: [{ id: "y", label: "Y", states: ["test"] }] },
    ]);
    assert.deepEqual(
      presets.map((p) => p.id),
      ["grouped", "classic"]
    );
  });

  it("persists groupingMode (as.board.groupingMode), expandedStories, and collapsedSublanes safely under blocked localStorage", () => {
    const store = new Map<string, string>();
    const domOk = installFakeDom(store);
    cleanups.push(domOk.restore);

    assert.equal(swimlanesMod.BOARD_STORAGE_KEYS.groupingMode, "as.board.groupingMode");
    assert.equal(swimlanesMod.readStoredGroupingMode(), "nested");
    swimlanesMod.writeStoredGroupingMode("sublanes");
    assert.equal(store.get("as.board.groupingMode"), "sublanes");
    assert.equal(swimlanesMod.readStoredGroupingMode(), "sublanes");

    swimlanesMod.writeStoredExpandedStories("proj-1", ["S1-191", "S1-187"]);
    const exp = swimlanesMod.readStoredExpandedStories("proj-1");
    assert.equal(exp.known, true);
    assert.deepEqual(Array.from(exp.ids), ["S1-187", "S1-191"]);

    swimlanesMod.writeStoredCollapsedSublanes("proj-1", ["S1-170"]);
    const sub = swimlanesMod.readStoredCollapsedSublanes("proj-1");
    assert.equal(sub.known, true);
    assert.deepEqual(Array.from(sub.ids), ["S1-170"]);

    domOk.restore();
    const domThrow = installFakeDom(undefined, true);
    cleanups.push(domThrow.restore);
    assert.doesNotThrow(() => {
      swimlanesMod.writeStoredGroupingMode("sublanes");
      swimlanesMod.writeStoredExpandedStories("proj-1", ["S1-187"]);
      swimlanesMod.writeStoredCollapsedSublanes("proj-1", ["S1-170"]);
    });
    assert.equal(swimlanesMod.readStoredGroupingMode(), "nested");
    assert.equal(swimlanesMod.readStoredExpandedStories("proj-1").known, false);
    assert.equal(swimlanesMod.readStoredCollapsedSublanes("proj-1").known, false);
  });

  it("fetchBoard() preserves parent_id on normalized items and strips toString/valueOf/hasOwnProperty unsafe keys", async () => {
    const dom = installFakeDom(new Map());
    cleanups.push(dom.restore);

    const g = globalThis as unknown as { fetch?: unknown };
    const prevFetch = g.fetch;
    cleanups.push(() => {
      g.fetch = prevFetch;
    });

    const payload = JSON.parse(`{
      "ok": true,
      "project": "agent-studio",
      "board": {
        "project": "agent-studio",
        "active_sprint": "S1",
        "features": {
          "f1": { "slug": "f1", "title": "Feature 1", "color": "emerald", "status": "active" },
          "toString": { "slug": "toString", "title": "Bad", "color": "rose", "status": "active" },
          "valueOf": { "slug": "valueOf", "title": "Bad2", "color": "rose", "status": "active" },
          "hasOwnProperty": { "slug": "hasOwnProperty", "title": "Bad3", "color": "rose", "status": "active" }
        },
        "items": [
          { "id": "S1-187", "type": "story", "role": "frontend", "sprint": "S1", "state": "dev", "title": "Parent", "parent_id": null },
          { "id": "S1-188", "type": "task", "role": "backend", "sprint": "S1", "state": "test", "title": "Child", "parent_id": "S1-187" }
        ],
        "testruns": []
      }
    }`);

    g.fetch = async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify(payload),
    });

    const apiMod = loadTranspiledTsModule<{
      fetchBoard(opts: { project?: string }): Promise<BoardApiResponse>;
    }>("web/src/api.ts", (spec) => {
      if (spec === "./state/snapshot.js") {
        return { normalizePendingHumanPrompt: (x: unknown) => x, normalizeServerSnapshot: (x: unknown) => x };
      }
      if (spec === "./state/modelIndex.js") {
        return {
          normalizeModelIndexHealth: (x: unknown) => x,
          normalizeModelIndexView: (x: unknown) => x,
          normalizeWorkflowRouting: (x: unknown) => x,
          synthesizeModelIndexViewFromTeam: (x: unknown) => x,
        };
      }
      if (spec === "./utils.js") return webUtils;
      if (spec === "./utils/feedbackUrl.js") {
        return {
          buildPrefilledIssueUrl: () => "",
          FEEDBACK_GITHUB_OWNER: "",
          FEEDBACK_GITHUB_REPO: "",
          FEEDBACK_NEW_ISSUE_URL: "",
          isAllowedFeedbackIssueUrl: () => false,
          isAllowedFeedbackNewIssueUrl: () => false,
          sanitizeClientDiagnostics: (x: unknown) => x,
        };
      }
      throw new Error(`Unexpected import ${spec}`);
    });

    const res = await apiMod.fetchBoard({ project: "agent-studio" });
    assert.equal(res.board?.items[0]?.parent_id, null);
    assert.equal(res.board?.items[1]?.parent_id, "S1-187");
    for (const unsafe of ["toString", "valueOf", "hasOwnProperty"]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(res.board?.features ?? {}, unsafe),
        false
      );
    }
  });

  it("renders ADO Nested on Story (zero nested buttons), Story Sub-Lanes, Kanban, List indentation, Inspector Hierarchy & Cover Sheet", async () => {
    const store = new Map<string, string>();
    const dom = installFakeDom(store);
    cleanups.push(dom.restore);

    const sampleBoard: BoardApiResponse = {
      ok: true,
      project: "agent-studio",
      projects: [],
      openBugs: [],
      qaGate: { required: true, passedCount: 2, blockedItems: ["BUG-12"] },
      defaultColumnPreset: "grouped",
      columnPresets: swimlanesMod.BUILTIN_COLUMN_PRESETS,
      board: {
        project: "agent-studio",
        active_sprint: "S1",
        sprints: { S1: { goal: "ADO Grouping & Nesting", status: "active" } },
        features: {
          "feat-ado": { slug: "feat-ado", title: "ADO Grouping", color: "emerald", status: "active" },
          "feat-solo": { slug: "feat-solo", title: "Solo Items", color: "cobalt", status: "active" },
        },
        items: [
          { id: "S1-187", type: "story", role: "frontend-engineer", sprint: "S1", state: "dev", title: "Parent Story Card", feature: "feat-ado", points: 5, parent_id: null },
          { id: "S1-185", type: "spike", role: "architect", sprint: "S1", state: "done", title: "Schema Spike", feature: "feat-ado", points: 2, parent_id: "S1-187" },
          { id: "S1-186", type: "task", role: "ux-designer", sprint: "S1", state: "done", title: "UX Mockup Task", feature: "feat-ado", points: 3, parent_id: "S1-187" },
          { id: "S1-188", type: "task", role: "backend-engineer", sprint: "S1", state: "dev", title: "Backend Task", feature: "feat-ado", points: 3, parent_id: "S1-187", split_from: "S1-187" },
          { id: "BUG-12", type: "bug", role: "qa-validator", severity: "S1", sprint: "S1", state: "test", title: "Critical Bug", feature: "feat-ado", points: 2, parent_id: "S1-187" },
          { id: "S1-194", type: "task", role: "qa-validator", sprint: "S1", state: "ready", title: "Standalone Task", feature: "feat-solo", points: 2, parent_id: null },
        ],
        testruns: [],
      },
    };

    const boardMod = loadTranspiledTsModule<{
      AgileBoardView: new (
        root: unknown,
        cb: { onJumpToLiveStudio: () => void; onProjectsDiscovered: () => void }
      ) => { load(projectId: string, workspace?: string): Promise<void>; dispose(): void };
    }>("web/src/views/AgileBoard.ts", (spec) => {
      if (spec === "../api.js") {
        return {
          fetchBoard: async () => sampleBoard,
          fetchWorkspaceStatus: async () => ({ configured: true, hasBoardFile: true }),
          getBoardCriticalPath: async () => ({
            ok: true,
            projectId: "agent-studio",
            sprint: "S1",
            projectDesignEnabled: false,
            report: null,
          }),
        };
      }
      if (spec === "../components/WorkspaceOnboardingCard.js") {
        return { mountWorkspaceOnboardingBanner: () => {}, mountWorkspaceOnboardingCard: () => {} };
      }
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      if (spec === "../utils/panelResizer.js") return { attachPanelResizer: () => ({ destroy: () => {} }) };
      if (spec === "./boardSwimlanes.js") return swimlanesMod;
      throw new Error(`Unexpected import ${spec}`);
    });

    const root = new FakeElement("div");
    const view = new boardMod.AgileBoardView(root, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => view.dispose());
    await view.load("agent-studio", "/repo");

    // 1. Default Nested on Story mode: zero nested <button> tags, S1-187 has drawer + counts + stage pills
    assertNoNestedButtons(root.innerHTML);
    assert.ok(root.querySelector('button[data-grouping="nested"]')?.getAttribute("aria-pressed") === "true");
    assert.ok(root.querySelector("article.k-card.has-children"));
    assert.ok(root.querySelector('button.k-card-trigger[data-item-id="S1-187"]'));
    assert.ok(root.querySelector('button.story-children-toggle[data-toggle-story="S1-187"]'));
    assert.ok(root.innerHTML.includes("1/2 Tasks"));
    assert.ok(root.innerHTML.includes("S1 1 Bug"));
    assert.ok(root.innerHTML.includes("1 Spike"));
    assert.ok(root.innerHTML.includes("S1 · Test"));

    // Clicking nested child row selects BUG-12 in Inspector and shows Parent Story jump card
    const childBtn = root.querySelector('button.nested-child-row[data-item-id="BUG-12"]');
    assert.ok(childBtn);
    childBtn.click();
    assert.ok(root.querySelector(".hier-box"));
    assert.ok(root.innerHTML.includes("Parent Story"));
    assert.ok(root.querySelector('.hier-row[data-jump-item="S1-187"]'));

    // Clicking Parent Story jump card selects S1-187 and shows grouped Spikes / Child Tasks / Linked Bugs
    root.querySelector('.hier-row[data-jump-item="S1-187"]')?.click();
    assert.ok(root.innerHTML.includes("Child Tasks (1/2 done)"));
    assert.ok(root.innerHTML.includes("Linked Bugs"));
    assert.ok(root.innerHTML.includes("Spikes"));

    // Collapse Children button collapses Story drawer & persists
    root.querySelector("#toggleChildrenBtn")?.click();
    assert.equal(
      root.querySelector('button.story-children-toggle[data-toggle-story="S1-187"]')?.getAttribute("aria-expanded"),
      "false"
    );
    assert.equal(root.querySelector("#toggleChildrenBtn")?.textContent.trim(), "Expand Children");
    root.querySelector("#toggleChildrenBtn")?.click();
    assert.equal(
      root.querySelector('button.story-children-toggle[data-toggle-story="S1-187"]')?.getAttribute("aria-expanded"),
      "true"
    );

    // 2. Story Sub-Lanes toggle: Story sub-rows + Direct / Standalone Items only where unparented items exist
    root.querySelector('button[data-grouping="sublanes"]')?.click();
    assertNoNestedButtons(root.innerHTML);
    assert.equal(store.get("as.board.groupingMode"), "sublanes");
    assert.ok(root.querySelector(".story-sublane"));
    assert.ok(root.querySelector('button.story-sublane-toggle[data-toggle-sublane="S1-187"]'));
    assert.ok(root.querySelector(".tb-card[data-item-id=\"BUG-12\"]"));
    assert.ok(root.innerHTML.includes("Direct / Standalone Items (1)"));
    // feat-ado has NO direct items, so only 1 .is-unparented sub-row (from feat-solo) exists
    assert.equal(root.querySelectorAll(".story-sublane.is-unparented").length, 1);

    // Collapsing Story sub-lane sets aria-expanded="false" and persists
    root.querySelector('button.story-sublane-toggle[data-toggle-sublane="S1-187"]')?.click();
    assert.equal(
      root.querySelector('button.story-sublane-toggle[data-toggle-sublane="S1-187"]')?.getAttribute("aria-expanded"),
      "false"
    );

    // 3. Kanban view in sublanes (flat typed cards with clickable parent jump badge, zero nested buttons) & nested
    root.querySelector('button[data-view-mode="kanban"]')?.click();
    assertNoNestedButtons(root.innerHTML);
    assert.ok(root.querySelector('button.parent-jump-chip[data-jump-item="S1-187"]'));

    root.querySelector('button[data-grouping="nested"]')?.click();
    assertNoNestedButtons(root.innerHTML);
    assert.ok(root.querySelector("article.k-card.has-children"));

    // 4. List view hierarchical indentation
    root.querySelector('button[data-view-mode="list"]')?.click();
    assertNoNestedButtons(root.innerHTML);
    assert.equal(root.querySelectorAll("tr.is-child-row").length, 4);

    // 5. Cover <640px Feature Accordions + tapping nested child opens <dialog closedby="any"> bottom sheet
    const domCover = installFakeDom(new Map(), false, true);
    cleanups.push(domCover.restore);
    const coverRoot = new FakeElement("div");
    const coverView = new boardMod.AgileBoardView(coverRoot, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => coverView.dispose());
    await coverView.load("agent-studio", "/repo");
    assertNoNestedButtons(coverRoot.innerHTML);
    coverRoot.querySelector('button.nested-child-row[data-item-id="BUG-12"]')?.click();
    const dlg = domCover.body.querySelector("dialog.board-sheet-dialog");
    assert.ok(dlg && dlg.open);
    const sheetBody = dlg.querySelector("[data-sheet-body]");
    assert.ok(sheetBody?.innerHTML.includes("Parent Story"));
    assert.ok(sheetBody?.querySelector('.hier-row[data-jump-item="S1-187"]'));

    // 6. CSS parity & accessibility assertions for ADO grouping & nesting
    const boardCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/board.css"), "utf8");
    const mcpCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/mcp-app-theme.css"), "utf8");
    const respCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/responsive.css"), "utf8");
    for (const tok of ["--type-story:", "--type-task:", "--type-bug:", "--type-spike:"]) {
      assert.ok(boardCss.includes(tok), `board.css missing ${tok}`);
      assert.ok(mcpCss.includes(tok), `mcp-app-theme.css missing ${tok}`);
    }
    const coarseSection = boardCss.slice(boardCss.lastIndexOf("@media (pointer: coarse)"));
    for (const sel of [".story-children-toggle", ".nested-child-row", ".story-sublane-toggle", ".grouping-switch"]) {
      assert.ok(coarseSection.includes(sel), `board.css coarse pointer missing ${sel}`);
      assert.ok(respCss.includes(sel), `responsive.css missing ${sel}`);
    }
  });

  it("handles depth>=2 nested descendants, archived-parent cross-feature promotion, sub-lane dedup, Cover sublane collapse, case-insensitive parent/dict guards, and light/a11y CSS parity", async () => {
    // 1. Case-insensitive resolveEffectiveParentId & cycle guard
    const ciHierarchy = swimlanesMod.buildWorkItemHierarchy([
      { id: "S1-500", type: "story", role: "frontend", state: "dev", title: "Root Story" },
      { id: "T-501", type: "task", role: "frontend", state: "dev", title: "Task", parent_id: "s1-500" },
      { id: "T-502", type: "task", role: "frontend", state: "ready", title: "Subtask", split_from: "t-501" },
    ]);
    assert.equal(ciHierarchy.effectiveParentById.get("T-501"), "S1-500");
    assert.equal(ciHierarchy.effectiveParentById.get("T-502"), "T-501");

    // 2. Case-insensitive UNSAFE_DICT_KEYS in fetchBoard()
    const domApi = installFakeDom(new Map());
    cleanups.push(domApi.restore);
    const g = globalThis as unknown as { fetch?: unknown };
    const prevFetch = g.fetch;
    cleanups.push(() => {
      g.fetch = prevFetch;
    });
    const mixedCasePayload = JSON.parse(`{
      "ok": true,
      "project": "agent-studio",
      "activeSessionsByFeature": {
        "feat-a": [{ "sessionId": "s1", "ide": "antigravity", "status": "WORKING", "isLive": true }],
        "Constructor": [{ "sessionId": "evil", "ide": "antigravity", "status": "WORKING", "isLive": true }]
      },
      "board": {
        "project": "agent-studio",
        "active_sprint": "S1",
        "features": {
          "feat-a": { "slug": "feat-a", "title": "Feature A", "color": "emerald", "status": "active" },
          "TOSTRING": { "slug": "TOSTRING", "title": "Bad", "color": "rose", "status": "active" },
          "HasOwnProperty": { "slug": "HasOwnProperty", "title": "Bad2", "color": "rose", "status": "active" }
        },
        "items": [],
        "testruns": []
      }
    }`);
    g.fetch = async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify(mixedCasePayload),
    });
    const apiMod = loadTranspiledTsModule<{
      fetchBoard(opts: { project?: string }): Promise<BoardApiResponse>;
    }>("web/src/api.ts", (spec) => {
      if (spec === "./state/snapshot.js") {
        return { normalizePendingHumanPrompt: (x: unknown) => x, normalizeServerSnapshot: (x: unknown) => x };
      }
      if (spec === "./state/modelIndex.js") {
        return {
          normalizeModelIndexHealth: (x: unknown) => x,
          normalizeModelIndexView: (x: unknown) => x,
          normalizeWorkflowRouting: (x: unknown) => x,
          synthesizeModelIndexViewFromTeam: (x: unknown) => x,
        };
      }
      if (spec === "./utils.js") return webUtils;
      if (spec === "./utils/feedbackUrl.js") {
        return {
          buildPrefilledIssueUrl: () => "",
          FEEDBACK_GITHUB_OWNER: "",
          FEEDBACK_GITHUB_REPO: "",
          FEEDBACK_NEW_ISSUE_URL: "",
          isAllowedFeedbackIssueUrl: () => false,
          isAllowedFeedbackNewIssueUrl: () => false,
          sanitizeClientDiagnostics: (x: unknown) => x,
        };
      }
      throw new Error(`Unexpected import ${spec}`);
    });
    const apiRes = await apiMod.fetchBoard({ project: "agent-studio" });
    assert.equal(Object.prototype.hasOwnProperty.call(apiRes.board?.features ?? {}, "TOSTRING"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(apiRes.board?.features ?? {}, "HasOwnProperty"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(apiRes.activeSessionsByFeature ?? {}, "Constructor"), false);
    domApi.restore();

    // 3. Depth >= 2, Archived parent cross-feature child, cross-lane Sub-Lanes dedup, unique DOM IDs, Cover sublane collapse
    const boardData: BoardApiResponse = {
      ok: true,
      project: "agent-studio",
      projects: [],
      openBugs: [],
      qaGate: { required: true, passedCount: 0, blockedItems: [] },
      board: {
        project: "agent-studio",
        active_sprint: "S1",
        sprints: { S1: { goal: "Regression", status: "active" } },
        features: {
          "feat-child-first": { slug: "feat-child-first", title: "Child Lane First", color: "cobalt", status: "active" },
          "feat-parent": { slug: "feat-parent", title: "Parent Lane", color: "emerald", status: "active" },
          "feat-archived": { slug: "feat-archived", title: "Archived Parent Lane", color: "amber", status: "archived" },
        },
        items: [
          // Depth 2 chain: S1-10 -> T-11 -> T-12
          { id: "S1-10", type: "story", role: "frontend", sprint: "S1", state: "dev", title: "Depth Root Story", feature: "feat-parent" },
          { id: "T-11", type: "task", role: "frontend", sprint: "S1", state: "dev", title: "Depth 1 Task", feature: "feat-parent", parent_id: "S1-10" },
          { id: "T-12", type: "task", role: "frontend", sprint: "S1", state: "ready", title: "Depth 2 Subtask", feature: "feat-parent", split_from: "T-11" },
          // Cross-feature active child whose lane comes BEFORE parent's lane
          { id: "T-CROSS", type: "task", role: "backend", sprint: "S1", state: "dev", title: "Cross-lane Active Task", feature: "feat-child-first", parent_id: "S1-10" },
          // Archived parent story + active child in active feature
          { id: "S1-ARCH", type: "story", role: "architect", sprint: "S1", state: "dev", title: "Archived Parent Story", feature: "feat-archived" },
          { id: "T-ORPHAN-ARCH", type: "task", role: "frontend", sprint: "S1", state: "dev", title: "Active Child of Archived Parent", feature: "feat-child-first", parent_id: "S1-ARCH" },
        ],
        testruns: [],
      },
    };

    const boardMod = loadTranspiledTsModule<{
      AgileBoardView: new (
        root: unknown,
        cb: { onJumpToLiveStudio: () => void; onProjectsDiscovered: () => void }
      ) => { load(projectId: string, workspace?: string): Promise<void>; dispose(): void };
    }>("web/src/views/AgileBoard.ts", (spec) => {
      if (spec === "../api.js") {
        return {
          fetchBoard: async () => boardData,
          fetchWorkspaceStatus: async () => ({ configured: true, hasBoardFile: true }),
          getBoardCriticalPath: async () => ({
            ok: true,
            projectId: "agent-studio",
            sprint: "S1",
            projectDesignEnabled: false,
            report: null,
          }),
        };
      }
      if (spec === "../components/WorkspaceOnboardingCard.js") {
        return { mountWorkspaceOnboardingBanner: () => {}, mountWorkspaceOnboardingCard: () => {} };
      }
      if (spec === "../utils.js") return webUtils;
      if (spec === "../utils/icons.js") return webIcons;
      if (spec === "../utils/panelResizer.js") return { attachPanelResizer: () => ({ destroy: () => {} }) };
      if (spec === "./boardSwimlanes.js") return swimlanesMod;
      throw new Error(`Unexpected import ${spec}`);
    });

    const store = new Map<string, string>();
    const dom = installFakeDom(store, false, false);
    cleanups.push(dom.restore);
    const root = new FakeElement("div");
    const view = new boardMod.AgileBoardView(root, {
      onJumpToLiveStudio: () => {},
      onProjectsDiscovered: () => {},
    });
    cleanups.push(() => view.dispose());
    await view.load("agent-studio", "/repo");

    // Depth-2 subtask T-12 AND cross-feature T-CROSS AND archived-parent child T-ORPHAN-ARCH all render in Nested on Story!
    const [deskHtml, covHtml] = root.innerHTML.split('class="accordion-stack mobile-accordion-only"');
    assert.ok(deskHtml && covHtml);
    assert.ok(deskHtml.includes('data-item-id="T-12"'));
    assert.ok(covHtml.includes('data-item-id="T-12"'));
    assert.ok(deskHtml.includes('data-item-id="T-CROSS"'));
    assert.ok(covHtml.includes('data-item-id="T-CROSS"'));
    assert.ok(deskHtml.includes('data-item-id="T-ORPHAN-ARCH"'));
    assert.ok(covHtml.includes('data-item-id="T-ORPHAN-ARCH"'));
    assert.ok(deskHtml.includes("S1-ARCH"));
    assert.equal(root.querySelectorAll('button.nested-child-row[data-item-id="T-12"]').length, 2);
    assert.equal(root.querySelectorAll('button.k-card[data-item-id="T-ORPHAN-ARCH"]').length, 2);

    // Surface-prefixed IDs prevent duplicate DOM IDs between desktop matrix & Cover accordion
    assert.ok(root.querySelector("#desk-story-kids-S1-10"));
    assert.ok(root.querySelector("#cov-story-kids-S1-10"));
    const allIds = Array.from(root.innerHTML.matchAll(/\sid="([^"]+)"/g)).map((m) => m[1]!);
    const dupes = allIds.filter((id, idx) => allIds.indexOf(id) !== idx);
    assert.deepEqual(dupes, []);

    // Kanban Nested on Story also keeps depth-2 T-12
    root.querySelector('button[data-view-mode="kanban"]')?.click();
    assert.ok(root.querySelector('button.nested-child-row[data-item-id="T-12"]'));

    // List view title button carries aria-pressed
    root.querySelector('button[data-view-mode="list"]')?.click();
    const listBtns = root.querySelectorAll('button.issue-row-btn[data-item-id="S1-10"]');
    assert.equal(listBtns.length, 2);
    for (const lb of listBtns) {
      assert.equal(lb.getAttribute("aria-pressed"), "false");
    }

    // Story Sub-Lanes: T-CROSS placed once under S1-10, NOT duplicated in feat-child-first Direct/Standalone; T-ORPHAN-ARCH IS in Direct/Standalone
    root.querySelector('button[data-view-mode="swimlanes"]')?.click();
    root.querySelector('button[data-grouping="sublanes"]')?.click();
    const [deskSubHtml, covSubHtml] = root.innerHTML.split('class="accordion-stack mobile-accordion-only"');
    assert.ok(deskSubHtml && covSubHtml);
    assert.equal((deskSubHtml.match(/data-item-id="T-CROSS"/g) ?? []).length, 1);
    assert.equal((covSubHtml.match(/data-item-id="T-CROSS"/g) ?? []).length, 1);
    assert.equal((deskSubHtml.match(/data-item-id="T-ORPHAN-ARCH"/g) ?? []).length, 1);
    assert.equal((covSubHtml.match(/data-item-id="T-ORPHAN-ARCH"/g) ?? []).length, 1);

    // Unique sublane IDs & Cover <640px per-Story sublane toggle + Collapse Children parity
    assert.ok(root.querySelector("#desk-sublane-cells-S1-10"));
    assert.ok(root.querySelector("#cov-sublane-cells-S1-10"));
    const subToggles = root.querySelectorAll('button.story-sublane-toggle[data-toggle-sublane="S1-10"]');
    assert.equal(subToggles.length, 2);
    const covSubToggle = subToggles[1]!;
    assert.equal(covSubToggle.getAttribute("aria-expanded"), "true");
    covSubToggle.click();
    const covSubGroups = root.querySelectorAll(".acc-story-group");
    assert.ok(covSubGroups.some((el) => el.classList.contains("is-collapsed")));
    assert.equal(
      root.querySelectorAll('button.story-sublane-toggle[data-toggle-sublane="S1-10"]')[1]?.getAttribute("aria-expanded"),
      "false"
    );
    assert.equal(root.querySelector("#toggleChildrenBtn")?.textContent.trim(), "Expand Children");
    root.querySelector("#toggleChildrenBtn")?.click();
    assert.equal(
      root.querySelectorAll('button.story-sublane-toggle[data-toggle-sublane="S1-10"]')[1]?.getAttribute("aria-expanded"),
      "true"
    );

    // 4. CSS light-mode left-border preservation, sticky sublane-left, Cover grouping-switch, forced-colors focus, reduced-motion dialog
    const boardCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/board.css"), "utf8").replace(/\r\n/g, "\n");
    const mcpCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/mcp-app-theme.css"), "utf8").replace(/\r\n/g, "\n");
    const respCss = fs.readFileSync(path.join(REPO_ROOT, "web/src/styles/responsive.css"), "utf8").replace(/\r\n/g, "\n");

    assert.ok(mcpCss.includes(":root[data-theme=\"light\"] .k-card {\n  background: var(--panel);\n  color: var(--text);\n  border-top-color: var(--border-strong);"));
    assert.ok(mcpCss.includes(":root[data-theme=\"light\"] .board-view .nested-child-row.is-done .pbi-child-title"));
    assert.ok(boardCss.includes(".board-view .sublane-left {\n  position: sticky;\n  left: 10px;\n  z-index: 2;"));
    assert.ok(boardCss.includes(".board-view .seg-switch-grouping .seg-label {\n    display: none;"));
    assert.ok(boardCss.includes(".board-view :focus-visible:not(.k-card-trigger)"));
    assert.ok(boardCss.includes(".board-view .k-card:has(.k-card-trigger:focus-visible)"));
    assert.ok(boardCss.includes("dialog.board-sheet-dialog *"));
    assert.ok(respCss.includes(".k-card:has(.k-card-trigger:focus-visible)"));
    assert.equal(respCss.includes(".k-card-trigger:focus-visible,"), false);
  });
});
