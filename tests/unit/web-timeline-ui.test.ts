import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  AgentNodeSnapshot,
  NormalizedEvent,
  SessionEventWindow,
} from "../../web/src/types.js";

type TimelineAxisMode = "index" | "wall";
type TimelineKindFilter = "all" | "error" | "prompt" | "handoff" | "tools";

interface TimelineModel {
  eventCount: number;
  projection: {
    axis: TimelineAxisMode;
    compressGaps: boolean;
    firstEpoch: number;
    lastEpoch: number;
    normByIndex: number[];
    breaks: unknown[];
  };
  lanes: unknown[];
  pins: unknown[];
  arcs: unknown[];
  densityBuckets: unknown[];
  errorIndices: number[];
  promptIndices: number[];
  handoffIndices: number[];
  indexByEventId: Map<string, number>;
}

interface TimelineFilterResult {
  active: boolean;
  matchedSet: Set<number>;
  orderedMatches: number[];
}

const ROOT = path.resolve(process.cwd());

function readWebFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function loadTranspiledTsModule<T>(
  relPath: string,
  resolveImport?: (specifier: string) => unknown
): T {
  const absPath = path.join(ROOT, relPath);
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

// ============================================================================
// Minimal DOM & Browser Environment Stubs for Runtime Component Tests
// ============================================================================

function toKebab(camel: string): string {
  return camel.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function toCamel(kebab: string): string {
  return kebab.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

class FakeClassList {
  private el: FakeElement;
  constructor(el: FakeElement) {
    this.el = el;
  }
  private getSet(): Set<string> {
    const raw = this.el.getAttribute("class") ?? "";
    return new Set(raw.split(/\s+/).filter(Boolean));
  }
  private writeSet(s: Set<string>): void {
    const val = Array.from(s).join(" ");
    if (val) this.el.setAttribute("class", val);
    else this.el.removeAttribute("class");
  }
  add(...tokens: string[]): void {
    const s = this.getSet();
    for (const t of tokens) if (t) s.add(t);
    this.writeSet(s);
  }
  remove(...tokens: string[]): void {
    const s = this.getSet();
    for (const t of tokens) s.delete(t);
    this.writeSet(s);
  }
  toggle(token: string, force?: boolean): boolean {
    const s = this.getSet();
    const next = force === undefined ? !s.has(token) : Boolean(force);
    if (next) s.add(token);
    else s.delete(token);
    this.writeSet(s);
    return next;
  }
  contains(token: string): boolean {
    return this.getSet().has(token);
  }
}

class FakeStyle {
  private map = new Map<string, string>();
  public left = "";
  public width = "";
  public display = "";
  setProperty(name: string, val: string): void {
    this.map.set(name, val);
  }
  getPropertyValue(name: string): string {
    return this.map.get(name) ?? "";
  }
}

function matchesSingleSelector(el: FakeElement, selector: string): boolean {
  let rem = selector.trim();
  if (!rem) return false;

  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rem);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1]!.toUpperCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }

  while (rem.length > 0) {
    if (rem.startsWith(".")) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rem);
      if (!m) return false;
      if (!el.classList.contains(m[1]!)) return false;
      rem = rem.slice(m[0].length);
    } else if (rem.startsWith("#")) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rem);
      if (!m) return false;
      if (el.getAttribute("id") !== m[1]) return false;
      rem = rem.slice(m[0].length);
    } else if (rem.startsWith("[")) {
      const m = /^\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/.exec(rem);
      if (!m) return false;
      const attrName = m[1]!;
      const expected = m[2];
      if (!el.hasAttribute(attrName)) return false;
      if (expected !== undefined && el.getAttribute(attrName) !== expected) return false;
      rem = rem.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelectorList(el: FakeElement, selectorList: string): boolean {
  return selectorList
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((fullSel) => {
      const parts = fullSel.split(/\s+/).filter(Boolean);
      if (parts.length === 0) return false;
      if (!matchesSingleSelector(el, parts[parts.length - 1]!)) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        const ancSel = parts[i]!;
        while (cur && !matchesSingleSelector(cur, ancSel)) {
          cur = cur.parentElement;
        }
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
}

function parseAttributes(attrText: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)')?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrText)) !== null) {
    const name = m[1]!;
    const val = m[2] ?? m[3] ?? "";
    out.push([name, val]);
  }
  return out;
}

class FakeElement {
  public tagName: string;
  public children: FakeElement[] = [];
  public parentElement: FakeElement | null = null;
  public classList: FakeClassList;
  public style = new FakeStyle();
  public dataset: Record<string, string>;
  public scrollTop = 0;
  public scrollLeft = 0;
  public value = "";
  public open = false;
  public isContentEditable = false;
  public rect = { left: 0, top: 0, width: 800, height: 64 };
  public pointerCapturedIds: number[] = [];

  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: unknown) => void>>();
  private _innerHTML = "";
  private _textContent = "";

  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.classList = new FakeClassList(this);
    this.dataset = new Proxy<Record<string, string>>(
      {},
      {
        get: (_, prop: string) => this.attrs.get(`data-${toKebab(prop)}`),
        set: (_, prop: string, val: string) => {
          this.attrs.set(`data-${toKebab(prop)}`, String(val));
          return true;
        },
        deleteProperty: (_, prop: string) => {
          this.attrs.delete(`data-${toKebab(prop)}`);
          return true;
        },
      }
    );
  }

  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  set id(val: string) {
    this.setAttribute("id", val);
  }

  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(val: boolean) {
    if (val) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(val: boolean) {
    if (val) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }

  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(val: string) {
    this.setAttribute("class", val);
  }

  get textContent(): string {
    return this._textContent;
  }
  set textContent(val: string) {
    this._textContent = String(val ?? "");
  }

  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(html: string) {
    const doc = (globalThis as { document?: { activeElement?: FakeElement | null; body?: FakeElement } }).document;
    const prevActive = doc?.activeElement ?? null;
    const activeWasInside = Boolean(prevActive && prevActive !== this && this.contains(prevActive));

    this._innerHTML = html;
    this.children = [];
    const stack: FakeElement[] = [this];
    const tokenRe = /<(\/)?([a-zA-Z0-9_-]+)([^>]*)>/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(html)) !== null) {
      const isClose = Boolean(m[1]);
      const tag = m[2]!;
      const rest = m[3] ?? "";
      const selfClosing = rest.trimEnd().endsWith("/") || tag === "input";
      if (isClose) {
        if (stack.length > 1) stack.pop();
      } else {
        const child = new FakeElement(tag);
        const attrBody = selfClosing ? rest.replace(/\/\s*$/, "") : rest;
        for (const [k, v] of parseAttributes(attrBody)) {
          child.setAttribute(k, v);
        }
        const parent = stack[stack.length - 1]!;
        child.parentElement = parent;
        parent.children.push(child);
        if (!selfClosing) {
          stack.push(child);
        }
      }
    }

    // Mimic real browser DOM: replacing innerHTML detaches focused children and drops focus to document.body
    if (activeWasInside && doc && doc.body) {
      doc.activeElement = doc.body;
    }
  }

  contains(other: FakeElement | null): boolean {
    let cur: FakeElement | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  focus(_opts?: { preventScroll?: boolean }): void {
    const doc = (globalThis as { document?: { activeElement?: FakeElement | null } }).document;
    if (doc) {
      doc.activeElement = this;
    }
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "contenteditable" && value === "true") {
      this.isContentEditable = true;
    }
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  showModal(): void {
    this.open = true;
    this.setAttribute("open", "");
  }

  close(): void {
    this.open = false;
    this.removeAttribute("open");
  }

  getBoundingClientRect() {
    return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height };
  }

  setPointerCapture(pointerId: number): void {
    this.pointerCapturedIds.push(pointerId);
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
      target: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...ev,
    };
    for (const fn of this.listeners.get(type) ?? []) {
      fn(eventObj);
    }
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (matchesSelectorList(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (matchesSelectorList(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSelectorList(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

interface EnvInstallResult {
  docListeners: Map<string, Array<(ev: unknown) => void>>;
  winListeners: Map<string, Array<(ev: unknown) => void>>;
  observerDisconnections: { count: number };
  cancelledRafIds: number[];
  restore: () => void;
  setInnerWidth: (w: number) => void;
  setCoarsePointer: (coarse: boolean) => void;
  dispatchDocumentKeyDown: (ev: Record<string, unknown>) => void;
  flushRafs: () => void;
}

function installFakeBrowserEnv(opts?: { innerWidth?: number; coarsePointer?: boolean }): EnvInstallResult {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origDocument = g.document;
  const origResizeObserver = g.ResizeObserver;
  const origGetComputedStyle = g.getComputedStyle;
  const origHtmlDialog = g.HTMLDialogElement;

  let innerWidth = opts?.innerWidth ?? 1280;
  let coarsePointer = opts?.coarsePointer ?? false;

  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const observerDisconnections = { count: 0 };
  const cancelledRafIds: number[] = [];
  const pendingRafs = new Map<number, (t: number) => void>();
  let nextRafId = 1;
  let nextTimerId = 1;
  const storage = new Map<string, string>();
  const bodyEl = new FakeElement("body");

  const fakeDoc = {
    body: bodyEl,
    activeElement: bodyEl as FakeElement | null,
    documentElement: new FakeElement("html"),
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    querySelector(selector: string) {
      return bodyEl.querySelector(selector);
    },
    querySelectorAll(selector: string) {
      return bodyEl.querySelectorAll(selector);
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = docListeners.get(type);
      if (!list) return;
      docListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
  };

  class FakeHTMLDialogElement extends FakeElement {}
  Object.defineProperty(FakeHTMLDialogElement.prototype, "closedBy", {
    value: "any",
    configurable: true,
  });

  class FakeResizeObserver {
    observe(): void {}
    disconnect(): void {
      observerDisconnections.count += 1;
    }
  }

  const fakeWindow: Record<string, unknown> = {
    get innerWidth() {
      return innerWidth;
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    matchMedia: (query: string) => ({
      matches:
        (query.includes("pointer: coarse") && coarsePointer) ||
        (query.includes("max-width: 639px") && innerWidth < 640),
      media: query,
    }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    requestAnimationFrame(fn: (t: number) => void) {
      const id = nextRafId++;
      pendingRafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id: number) {
      cancelledRafIds.push(id);
      pendingRafs.delete(id);
    },
    setTimeout: (_fn: () => void, _ms?: number) => nextTimerId++,
    clearTimeout: (_id: number) => {},
  };

  g.window = fakeWindow;
  g.document = fakeDoc;
  g.ResizeObserver = FakeResizeObserver;
  g.HTMLDialogElement = FakeHTMLDialogElement;
  g.getComputedStyle = (el: FakeElement) => ({
    getPropertyValue: (prop: string) => el.style.getPropertyValue(prop),
    paddingLeft: "12px",
    paddingRight: "12px",
  });

  return {
    docListeners,
    winListeners,
    observerDisconnections,
    cancelledRafIds,
    setInnerWidth: (w: number) => {
      innerWidth = w;
    },
    setCoarsePointer: (coarse: boolean) => {
      coarsePointer = coarse;
    },
    dispatchDocumentKeyDown: (ev: Record<string, unknown>) => {
      let defaultPrevented = false;
      const fullEv = {
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => {
          defaultPrevented = true;
        },
        stopPropagation: () => {},
        ...ev,
      };
      for (const fn of docListeners.get("keydown") ?? []) {
        fn(fullEv);
      }
      void defaultPrevented;
    },
    flushRafs: () => {
      const entries = Array.from(pendingRafs.entries());
      pendingRafs.clear();
      for (const [, fn] of entries) fn(0);
    },
    restore: () => {
      g.window = origWindow;
      g.document = origDocument;
      g.ResizeObserver = origResizeObserver;
      g.getComputedStyle = origGetComputedStyle;
      g.HTMLDialogElement = origHtmlDialog;
    },
  };
}

function makeTestEvent(
  index: number,
  overrides: Partial<NormalizedEvent> = {}
): NormalizedEvent {
  return {
    id: `ev-${index}`,
    ts: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    epoch: 1_700_000_000_000 + index * 1000,
    ide: "antigravity",
    projectId: "agent-studio",
    sessionId: "sess-1",
    agentId: "root",
    kind: "tool_start",
    summary: `Action ${index}`,
    ...overrides,
  };
}

// ============================================================================
// Transpiled Module Loaders (shared across runtime behavioral tests)
// ============================================================================

const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
const webIcons = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils/icons.ts", (s) => {
  if (s === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${s} in web/src/utils/icons.ts`);
});
const webTimelineModel = loadTranspiledTsModule<{
  buildTimelineModel(
    events: NormalizedEvent[],
    opts: { axis: TimelineAxisMode; compressGaps: boolean; agents?: AgentNodeSnapshot[] }
  ): TimelineModel;
  buildRoleGroupedLanes: (...args: unknown[]) => unknown;
  MIN_ZOOM_SPAN: number;
}>("web/src/state/timelineModel.ts", (s) => {
  if (s === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${s} in web/src/state/timelineModel.ts`);
});
const webExecSteps = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/executionSteps.ts",
  (s) => {
    if (s === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${s} in web/src/state/executionSteps.ts`);
  }
);
const webExecStepsCard = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/components/ExecutionStepsCard.ts",
  (s) => {
    if (s === "../state/executionSteps.js") return webExecSteps;
    if (s === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${s} in web/src/components/ExecutionStepsCard.ts`);
  }
);
const webDrawerMod = loadTranspiledTsModule<{
  TimelineSwimlaneDrawer: new (
    root: unknown,
    cb: Record<string, (...args: unknown[]) => void>
  ) => {
    setOpen(open: boolean): void;
    isOpen(): boolean;
    resetSession(): void;
    render(input: {
      model: TimelineModel;
      filterResult: TimelineFilterResult;
      axis: TimelineAxisMode;
      compressGaps: boolean;
      kindFilter: TimelineKindFilter;
      searchQuery: string;
      cursorIndex: number;
      liveTail: boolean;
      highlightedEventId: string | null;
      labelMap: Map<string, string>;
    }): void;
    updateGuidesOnly(
      model: TimelineModel,
      cursorIndex: number,
      liveTail: boolean,
      highlightedEventId: string | null
    ): void;
    dispose(): void;
  };
}>("web/src/components/TimelineSwimlaneDrawer.ts", (s) => {
  if (s === "../state/timelineModel.js") return webTimelineModel;
  if (s === "../utils.js") return webUtils;
  throw new Error(`Unexpected import ${s} in web/src/components/TimelineSwimlaneDrawer.ts`);
});
const webScrubberMod = loadTranspiledTsModule<{
  TimelineScrubber: new (
    root: unknown,
    cb: { onCursorChange: (...args: unknown[]) => void }
  ) => {
    updateSnapshotState(input: {
      sessionId: string;
      events: NormalizedEvent[];
      agents?: AgentNodeSnapshot[];
      eventWindow?: SessionEventWindow;
      labelMap?: Map<string, string>;
    }): void;
    seek(index: number, pinLive: boolean, opts?: Record<string, unknown>): void;
    snapLive(): void;
    getState(): {
      cursor: number;
      liveTail: boolean;
      cursorEventId: string | null;
      highlightedEventId: string | null;
      dragging: boolean;
    };
    dispose(): void;
  };
}>("web/src/components/TimelineScrubber.ts", (s) => {
  if (s === "../state/timelineModel.js") return webTimelineModel;
  if (s === "../utils.js") return webUtils;
  if (s === "../utils/icons.js") return webIcons;
  if (s === "./TimelineSwimlaneDrawer.js") return webDrawerMod;
  throw new Error(`Unexpected import ${s} in web/src/components/TimelineScrubber.ts`);
});

let envCleanup: (() => void) | null = null;
afterEach(() => {
  if (envCleanup) {
    envCleanup();
    envCleanup = null;
  }
});

describe("Enhanced multi-agent timeline UI & responsive contracts (S1-147)", () => {
  it("LiveStudio eliminates duplicate buildSnapshot calls and coalesces drags with rAF", () => {
    const src = readWebFile("web/src/views/LiveStudio.ts");
    assert.ok(src.includes("createSnapshotMemoizer"), "uses createSnapshotMemoizer");
    assert.ok(!src.includes("buildSnapshot("), "does not call raw buildSnapshot directly");
    assert.ok(src.includes("requestAnimationFrame"), "coalesces scrub rendering via rAF");
    assert.ok(src.includes("cancelAnimationFrame"), "cleans up pending rAF on dispose/reset");
    assert.ok(src.includes("setHighlightedEvent("), "wires passive crosshair highlighting");
    assert.ok(src.includes("scrubToEvent("), "wires explicit scrubToEvent seeking");
  });

  it("TimelineScrubber enforces scoped keyboard, ResizeObserver cleanup, and narrow embed/cover mini-pill defaults", () => {
    const src = readWebFile("web/src/components/TimelineScrubber.ts");
    assert.ok(src.includes("ResizeObserver"), "observes .timeline-deck height dynamically");
    assert.ok(src.includes("--timeline-deck-h"), "writes --timeline-deck-h CSS variable");
    assert.ok(src.includes("resizeObserver.disconnect()"), "disconnects ResizeObserver on dispose");
    assert.ok(src.includes("dialog[open]"), "ignores keyboard shortcuts when a modal dialog is open");
    assert.ok(src.includes("[hidden]"), "ignores keyboard shortcuts when hidden");
    assert.ok(src.includes("[data-tl-track-wrap]"), "allows slider keyboard navigation on track");
    assert.ok(src.includes('role="slider"'), "exposes slider ARIA role");
    assert.ok(src.includes("aria-valuetext"), "exposes descriptive aria-valuetext");
    assert.ok(src.includes('aria-live="polite"'), "exposes polite live status announcer");
    assert.ok(
      src.includes("winW < 640") && src.includes("hostW < 560"),
      "defaults to collapsed mini-pill on Cover (<640px) and narrow embed/MCP (<560px)"
    );
  });

  it("TimelineSwimlaneDrawer implements resizer bounds, minimap zoom, and guide-only fast path", () => {
    const src = readWebFile("web/src/components/TimelineSwimlaneDrawer.ts");
    assert.ok(src.includes("MIN_DRAWER_HEIGHT = 150") && src.includes("MAX_DRAWER_HEIGHT = 420"));
    assert.ok(src.includes('role="separator"'), "resizer uses separator role");
    assert.ok(src.includes("MIN_ZOOM_SPAN"), "enforces 1x..20x zoom bounds");
    assert.ok(src.includes("updateGuidesOnly("), "updates playhead & passive crosshair without lane DOM rebuild");
    assert.ok(src.includes('role="region"') && src.includes('tabindex="0"'), "swimlanes body supports keyboard horizontal scroll");
  });

  it("PayloadInspector caches event bodies with 120-entry LRU bound, stale-request guard, and unavailable sentinel", () => {
    const src = readWebFile("web/src/components/PayloadInspector.ts");
    assert.ok(src.includes("MAX_INSPECTOR_BODY_CACHE = 120"));
    assert.ok(src.includes("hydrationSeq"), "drops stale async fetchEventBody responses");
    assert.ok(src.includes("unavailable: true"), "caches negative sentinel on 404/eviction");
    assert.ok(src.includes("data-insp-scrub-here"), "exposes Scrub to here button in inspector");
  });

  it("Bidirectional Scrub-to-here actions are wired across Feed, BehindResponseDrawer, and TopologySvg", () => {
    const feedSrc = readWebFile("web/src/components/ActivityFeed.ts");
    const behindSrc = readWebFile("web/src/components/BehindResponseDrawer.ts");
    const topoSrc = readWebFile("web/src/components/TopologySvg.ts");

    assert.ok(feedSrc.includes("onScrubToEvent") && feedSrc.includes("data-scrub-ev"));
    assert.ok(behindSrc.includes("onScrubToEvent") && behindSrc.includes("data-behind-scrub"));
    assert.ok(topoSrc.includes("opts?: { scrub?: boolean }") && topoSrc.includes("e.shiftKey"));
  });

  it("CSS implements dynamic --timeline-deck-h, Fold 7 3-tier, forced-colors, reduced-motion, and Light Mode parity", () => {
    const studioCss = readWebFile("web/src/styles/studio.css");
    const responsiveCss = readWebFile("web/src/styles/responsive.css");
    const lightCss = readWebFile("web/src/styles/mcp-app-theme.css");

    assert.ok(studioCss.includes("var(--timeline-deck-h"), "studio workspace clears dynamic timeline deck height");
    assert.ok(studioCss.includes("--lane-gap: 8px"), "defines --lane-gap CSS variable");
    assert.ok(studioCss.includes("@media (prefers-reduced-motion: reduce)"));
    assert.ok(responsiveCss.includes("@media (horizontal-viewport-segments: 2)"));
    assert.ok(
      responsiveCss.includes("min(64dvh, calc(100dvh - var(--cover-nav-h, 60px) - var(--timeline-deck-h, 120px)") &&
        responsiveCss.includes("min(62dvh, calc(100dvh - var(--timeline-deck-h, 96px)"),
      "cover and narrow embed/mcp-app swimlane drawer bound max-height with top clearance"
    );
    assert.ok(responsiveCss.includes("min-height: 44px") && responsiveCss.includes(".lane-pin::after"));
    assert.ok(responsiveCss.includes(".lane-role-toggle") && responsiveCss.includes("[data-tl-group-role]"));
    assert.ok(responsiveCss.includes("--rail-w: 134px"), "raises coarse narrow --rail-w to 134px");
    assert.ok(studioCss.includes(".lane-role-btn") && studioCss.includes("overflow: hidden"));
    assert.ok(
      responsiveCss.includes(".lane-row.is-role-group.is-expanded .lane-role-toggle") &&
        responsiveCss.includes("color: HighlightText"),
      "forced-colors expanded role toggle uses Highlight fill/text without resting outline"
    );
    assert.ok(responsiveCss.includes(".timeline-deck") && responsiveCss.includes("@media (forced-colors: active)"));
    assert.ok(lightCss.includes(':root[data-theme="light"] .swimlane-drawer'));
    assert.ok(lightCss.includes(':root[data-theme="light"] .lane-role-toggle'));
    assert.ok(lightCss.includes(':root[data-theme="light"] .lane-role-count'));
    assert.ok(lightCss.includes("border: 1px solid var(--border)"), "light-mode .lane-role-count defines 1px border");
    assert.ok(lightCss.includes(':root[data-theme="light"] .tl-notice-banner'));
    assert.ok(lightCss.includes(':root[data-theme="light"] .scrub-to-btn'));
    assert.ok(lightCss.includes(':root[data-theme="light"] .tl-btn.play'));
  });

  // ==========================================================================
  // Runtime Behavioral Tests
  // ==========================================================================

  it("TimelineScrubber enforces 0-event button disable state, scoped keydown guards, eviction persistence, drag-stop play sync, and dispose cleanup", () => {
    const env = installFakeBrowserEnv({ innerWidth: 1280 });
    envCleanup = env.restore;

    const root = new FakeElement("section");
    const cursorUpdates: Array<{ idx: number; liveTail: boolean }> = [];
    const scrubber = new webScrubberMod.TimelineScrubber(root, {
      onCursorChange: (idx, liveTail) => {
        cursorUpdates.push({ idx: idx as number, liveTail: Boolean(liveTail) });
      },
    });

    // 1) 0-event button disable state
    const homeBtn = root.querySelector('[data-tl="home"]')!;
    const prevBtn = root.querySelector('[data-tl="prev"]')!;
    const nextBtn = root.querySelector('[data-tl="next"]')!;
    const playBtn = root.querySelector('[data-tl="play"]')!;
    const liveBtn = root.querySelector('.compact-bar [data-tl="live"]')!;
    assert.equal(homeBtn.disabled, true);
    assert.equal(prevBtn.disabled, true);
    assert.equal(nextBtn.disabled, true);
    assert.equal(playBtn.disabled, true);
    assert.equal(liveBtn.disabled, true);

    // Load 4 events -> buttons become enabled
    const evs = [0, 1, 2, 3].map((i) => makeTestEvent(i));
    scrubber.updateSnapshotState({ sessionId: "sess-1", events: evs });
    assert.equal(homeBtn.disabled, false);
    assert.equal(playBtn.disabled, false);
    assert.equal(liveBtn.disabled, false);
    assert.equal(scrubber.getState().cursor, 3);

    // 2) onKeyDown guards: ignore button, input, [role="region"][tabindex], [role="option"], contenteditable
    const regionEl = new FakeElement("div");
    regionEl.setAttribute("role", "region");
    regionEl.setAttribute("tabindex", "0");
    const innerSpan = new FakeElement("span");
    regionEl.appendChild(innerSpan);
    env.dispatchDocumentKeyDown({ key: "ArrowLeft", code: "ArrowLeft", target: innerSpan });
    assert.equal(scrubber.getState().cursor, 3, "ignores ArrowLeft inside [role=region][tabindex]");

    const optEl = new FakeElement("div");
    optEl.setAttribute("role", "option");
    env.dispatchDocumentKeyDown({ key: "ArrowLeft", code: "ArrowLeft", target: optEl });
    assert.equal(scrubber.getState().cursor, 3, "ignores ArrowLeft inside [role=option]");

    const ceEl = new FakeElement("div");
    ceEl.isContentEditable = true;
    env.dispatchDocumentKeyDown({ key: " ", code: "Space", target: ceEl });
    assert.equal(playBtn.classList.contains("playing"), false, "ignores Space inside contentEditable");

    const inputEl = new FakeElement("input");
    env.dispatchDocumentKeyDown({ key: "ArrowLeft", code: "ArrowLeft", target: inputEl });
    assert.equal(scrubber.getState().cursor, 3, "ignores ArrowLeft inside input");

    // Slider [data-tl-track-wrap] SHOULD handle ArrowLeft
    const trackWrap = root.querySelector("[data-tl-track-wrap]")!;
    env.dispatchDocumentKeyDown({ key: "ArrowLeft", code: "ArrowLeft", target: trackWrap });
    assert.equal(scrubber.getState().cursor, 2, "steps backward on slider ArrowLeft");

    // 3) pointerdown while playing stops play and syncs Play button UI
    playBtn.dispatchEvent({ type: "click" });
    assert.equal(playBtn.classList.contains("playing"), true);
    assert.equal(playBtn.getAttribute("aria-label"), "Pause playback");

    trackWrap.dispatchEvent({ type: "pointerdown", pointerId: 1, clientX: 200 });
    assert.equal(playBtn.classList.contains("playing"), false, "pointerdown stops playback and syncs UI");
    assert.equal(playBtn.getAttribute("aria-label"), "Play playback");
    trackWrap.dispatchEvent({ type: "pointerup", pointerId: 1 });
    assert.equal(playBtn.classList.contains("playing"), false);

    // 4) Eviction banner persists across subsequent non-evicting SSE ticks until Dismiss or LIVE
    scrubber.seek(1, false);
    const evsShifted = [2, 3, 4].map((i) => makeTestEvent(i));
    scrubber.updateSnapshotState({
      sessionId: "sess-1",
      events: evsShifted,
      eventWindow: { cap: 2000, retainedCount: 3, evictedCount: 2, oldestEventId: "ev-2" },
    });
    const noticeBanner = root.querySelector("[data-tl-notice]")!;
    const noticeText = root.querySelector("[data-tl-notice-text]")!;
    assert.equal(noticeBanner.hidden, false, "eviction notice appears when paused anchor shifts");
    assert.ok(noticeText.textContent.length > 0);

    // Next SSE tick has NO additional eviction for the retained window
    const evsTick2 = [2, 3, 4, 5].map((i) => makeTestEvent(i));
    scrubber.updateSnapshotState({
      sessionId: "sess-1",
      events: evsTick2,
      eventWindow: { cap: 2000, retainedCount: 4, evictedCount: 2, oldestEventId: "ev-2" },
    });
    assert.equal(noticeBanner.hidden, false, "eviction notice persists across non-evicting SSE ticks");

    // Dismiss hides it
    root.querySelector("[data-tl-dismiss-notice]")!.dispatchEvent({ type: "click" });
    assert.equal(noticeBanner.hidden, true, "Dismiss hides eviction notice");

    // 5) dispose() cleans listeners, ResizeObserver, and cancels pending announce rAF
    assert.equal(env.docListeners.get("keydown")?.length, 1);
    assert.equal(env.winListeners.get("resize")?.length, 2);
    scrubber.dispose();
    assert.equal(env.docListeners.get("keydown")?.length ?? 0, 0, "removes keydown listener");
    assert.equal(env.winListeners.get("resize")?.length ?? 0, 0, "removes resize listeners");
    assert.equal(env.observerDisconnections.count, 1, "disconnects ResizeObserver");
    assert.ok(env.cancelledRafIds.length >= 1, "cancels pending announce rAF on dispose");
  });

  it("TimelineSwimlaneDrawer runs updateGuidesOnly fast path, clamps 1x..20x zoom, clamps right-edge point spans, and adapts coarse arc geometry", () => {
    const env = installFakeBrowserEnv({ innerWidth: 1280, coarsePointer: true });
    envCleanup = env.restore;

    const root = new FakeElement("div");
    const drawer = new webDrawerMod.TimelineSwimlaneDrawer(root, {
      onSeekIndex: () => {},
      onAxisChange: () => {},
      onCompressGapsChange: () => {},
      onJumpTarget: () => {},
      onFilterChange: () => {},
      onSearchCycle: () => {},
      onHide: () => {},
    });
    drawer.setOpen(true);

    const evs = [
      makeTestEvent(0, { agentId: "root", kind: "thinking_start", epoch: 1000 }),
      makeTestEvent(1, {
        agentId: "root",
        targetAgentId: "worker-1",
        kind: "subagent_spawn",
        epoch: 2000,
      }),
      makeTestEvent(2, { agentId: "worker-1", kind: "tool_start", epoch: 3000 }),
      makeTestEvent(3, { agentId: "worker-1", kind: "subagent_done", epoch: 3000 }),
    ];
    const model = webTimelineModel.buildTimelineModel(evs, {
      axis: "index",
      compressGaps: true,
    });
    const filterResult: TimelineFilterResult = {
      active: false,
      matchedSet: new Set<number>(),
      orderedMatches: [],
    };

    drawer.render({
      model,
      filterResult,
      axis: "index",
      compressGaps: true,
      kindFilter: "all",
      searchQuery: "",
      cursorIndex: 3,
      liveTail: true,
      highlightedEventId: null,
      labelMap: new Map(),
    });

    const swimlanesBody = root.querySelector("[data-tl-swimlanes]")!;
    const initialHtml = swimlanesBody.innerHTML;

    // 1) Coarse-pointer SVG handoff arc uses 48px stride (y1=22, y2=70)
    assert.ok(initialHtml.includes('viewBox="0 0 1000 96"'), "coarse SVG height uses 48px stride");
    assert.ok(initialHtml.includes(" 22 ") && initialHtml.includes(" 70,"), "coarse arc centers at 22 and 70");

    // 2) Right-edge point span (index 3 at posNorm=1.0 -> left <= 98.80% so left+width <= 100%)
    const spanLeftMatches = Array.from(initialHtml.matchAll(/class="lane-span[^"]*"[^>]*style="left:([\d.]+)%;width:([\d.]+)%"/g));
    assert.ok(spanLeftMatches.length > 0);
    for (const m of spanLeftMatches) {
      const l = Number.parseFloat(m[1]!);
      const w = Number.parseFloat(m[2]!);
      assert.ok(l + w <= 100.01, `span left(${l})+width(${w}) <= 100`);
    }

    // 3) updateGuidesOnly fast path updates playhead & passive line WITHOUT rebuilding lane DOM
    const playheadBefore = swimlanesBody.querySelector("[data-tl-playhead-line]")!;
    drawer.updateGuidesOnly(model, 1, false, "ev-2");
    assert.equal(swimlanesBody.innerHTML, initialHtml, "updateGuidesOnly does not rebuild innerHTML");
    assert.equal(playheadBefore.classList.contains("history"), true);
    const passiveLine = swimlanesBody.querySelector("[data-tl-passive-line]")!;
    assert.equal(passiveLine.hidden, false);

    // 4) Zoom clamping 1x..20x via zoom-in/zoom-out buttons
    const zoomInBtn = root.querySelector('[data-tl-zoom="in"]')!;
    const zoomOutBtn = root.querySelector('[data-tl-zoom="out"]')!;
    const zoomLabel = root.querySelector("[data-tl-zoom-label]")!;

    for (let i = 0; i < 15; i++) {
      zoomInBtn.dispatchEvent({ type: "click" });
    }
    assert.equal(zoomLabel.textContent, "20.0×", "zoom clamps at 20.0× max");

    for (let i = 0; i < 15; i++) {
      zoomOutBtn.dispatchEvent({ type: "click" });
    }
    assert.equal(zoomLabel.textContent, "1.0×", "zoom clamps at 1.0× min");

    // 5) Cover (<640px) bottom-sheet mode disables resizer ArrowUp/ArrowDown mutation
    env.setInnerWidth(390);
    drawer.render({
      model,
      filterResult,
      axis: "index",
      compressGaps: true,
      kindFilter: "all",
      searchQuery: "",
      cursorIndex: 3,
      liveTail: true,
      highlightedEventId: null,
      labelMap: new Map(),
    });
    const resizer = root.querySelector("[data-tl-resizer]")!;
    assert.equal(resizer.getAttribute("role"), null, "bottom-sheet mode strips interactive separator role");
    const heightBefore = root.style.getPropertyValue("--drawer-h");
    resizer.dispatchEvent({ type: "keydown", key: "ArrowUp" });
    assert.equal(root.style.getPropertyValue("--drawer-h"), heightBefore, "bottom-sheet skips ArrowUp height mutation");

    drawer.dispose();
  });

  it("TimelineSwimlaneDrawer By Role toggle persists to localStorage, collapses multi-instance lanes, and expands/collapses member sub-lanes (S1-149)", () => {
    const env = installFakeBrowserEnv({ innerWidth: 1280 });
    envCleanup = env.restore;

    const root = new FakeElement("div");
    const drawer = new webDrawerMod.TimelineSwimlaneDrawer(root, {
      onSeekIndex: () => {},
      onAxisChange: () => {},
      onCompressGapsChange: () => {},
      onJumpTarget: () => {},
      onFilterChange: () => {},
      onSearchCycle: () => {},
      onHide: () => {},
    });
    drawer.setOpen(true);

    const agents: AgentNodeSnapshot[] = [
      {
        id: "root",
        label: "Coordinator",
        ide: "antigravity",
        status: "WORKING",
        toolCalls: 0,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "frontend-engineer-1",
        label: "Frontend Engineer #1",
        parentAgentId: "root",
        ide: "antigravity",
        status: "WORKING",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "frontend-engineer-2",
        label: "Frontend Engineer #2",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "ag-opaque-deadbeef",
        label: "Frontend Engineer #3",
        role: "frontend-engineer",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
      {
        id: "qa-validator-1",
        label: "QA Validator",
        parentAgentId: "root",
        ide: "antigravity",
        status: "DONE",
        toolCalls: 1,
        messagesSent: 0,
        messagesReceived: 0,
      },
    ];

    const evs = [
      makeTestEvent(0, { agentId: "root", kind: "thinking_start", epoch: 1000 }),
      makeTestEvent(1, {
        agentId: "root",
        targetAgentId: "frontend-engineer-1",
        kind: "subagent_spawn",
        epoch: 2000,
      }),
      makeTestEvent(2, {
        agentId: "frontend-engineer-1",
        parentAgentId: "root",
        kind: "tool_start",
        epoch: 3000,
      }),
      makeTestEvent(3, {
        agentId: "root",
        targetAgentId: "frontend-engineer-2",
        kind: "subagent_spawn",
        epoch: 4000,
      }),
      makeTestEvent(4, {
        agentId: "frontend-engineer-2",
        parentAgentId: "root",
        kind: "subagent_done",
        epoch: 5000,
      }),
      makeTestEvent(5, {
        agentId: "ag-opaque-deadbeef",
        parentAgentId: "root",
        kind: "tool_end",
        epoch: 5500,
        summary: "Opaque FE error",
        payload: { isError: true },
      }),
      makeTestEvent(6, {
        agentId: "root",
        targetAgentId: "qa-validator-1",
        kind: "subagent_spawn",
        epoch: 6000,
      }),
    ];

    const model = webTimelineModel.buildTimelineModel(evs, {
      axis: "index",
      compressGaps: true,
      agents,
    });
    const filterResult: TimelineFilterResult = {
      active: false,
      matchedSet: new Set<number>(),
      orderedMatches: [],
    };
    const renderInput = {
      model,
      filterResult,
      axis: "index" as TimelineAxisMode,
      compressGaps: true,
      kindFilter: "all" as TimelineKindFilter,
      searchQuery: "",
      cursorIndex: 6,
      liveTail: true,
      highlightedEventId: null,
      labelMap: new Map<string, string>(),
    };

    drawer.render(renderInput);

    const byRoleBtn = root.querySelector("[data-tl-group-role]")!;
    const swimlanesBody = root.querySelector("[data-tl-swimlanes]")!;
    assert.equal(byRoleBtn.getAttribute("aria-pressed"), "false");
    assert.equal(swimlanesBody.querySelectorAll(".lane-row").length, 5, "flat mode shows all 5 lanes");

    // Toggle By Role ON -> persists to localStorage and collapses 3 frontend instances into 1 role row
    byRoleBtn.dispatchEvent({ type: "click" });
    assert.equal(byRoleBtn.getAttribute("aria-pressed"), "true");
    assert.equal(
      (
        globalThis as unknown as {
          window: { localStorage: { getItem(k: string): string | null } };
        }
      ).window.localStorage.getItem("agent-studio:timeline-group-role:v1"),
      "true"
    );

    const groupedRows = swimlanesBody.querySelectorAll(".lane-row");
    assert.equal(groupedRows.length, 3, "collapsed role mode shows root + frontend group + qa singleton");
    assert.equal(swimlanesBody.querySelectorAll(".lane-row.is-role-group").length, 1);
    assert.equal(swimlanesBody.querySelectorAll(".lane-role-count").length, 1);
    assert.ok(swimlanesBody.innerHTML.includes("×3"), "shows ×3 instance pill");
    const roleBtn = swimlanesBody.querySelector(".lane-role-btn")!;
    assert.equal(roleBtn.getAttribute("aria-label"), "Toggle Frontend Engineer track (3 instances)");
    // Collapsed role-group span/pin tooltips fall back to member lane label ("Frontend Engineer #3")
    assert.ok(
      swimlanesBody.innerHTML.includes("Frontend Engineer #3 · BLOCKED"),
      "collapsed role-group span title uses member lane label fallback"
    );
    assert.ok(
      swimlanesBody.innerHTML.includes('aria-label="Frontend Engineer #3 error:'),
      "collapsed role-group pin aria-label uses member lane label fallback"
    );
    assert.equal(
      swimlanesBody.querySelectorAll("[data-tl-role-toggle]").length,
      1,
      "single-instance roles do not emit redundant expand chevron"
    );
    assert.ok(swimlanesBody.innerHTML.includes('viewBox="0 0 1000 96"'), "SVG height matches 3 collapsed rows");

    // Filter/search .is-dim assertions in grouped mode (matching only event index 5)
    drawer.render({
      ...renderInput,
      kindFilter: "error",
      filterResult: {
        active: true,
        matchedSet: new Set([5]),
        orderedMatches: [5],
      },
    });
    const allSpans = swimlanesBody.querySelectorAll(".lane-span");
    const allPins = swimlanesBody.querySelectorAll(".lane-pin");
    assert.ok(allSpans.some((el) => el.classList.contains("is-dim")), "dims non-matching spans in grouped mode");
    assert.ok(allSpans.some((el) => !el.classList.contains("is-dim")), "keeps matching span un-dimmed in grouped mode");
    assert.ok(allPins.some((el) => el.classList.contains("is-dim")), "dims non-matching pins in grouped mode");
    assert.equal(
      allPins.filter((el) => !el.classList.contains("is-dim")).length,
      1,
      "keeps matching error pin un-dimmed in grouped mode"
    );
    drawer.render(renderInput);

    // Keyboard focus restoration on role disclosure toggle AND lane collapse toggle
    const fakeDoc = (globalThis as unknown as { document: { activeElement: unknown } }).document;
    const roleToggle = swimlanesBody.querySelector('[data-tl-role-toggle="frontend-engineer"]')! as unknown as FakeElement;
    assert.equal(roleToggle.getAttribute("aria-expanded"), "false");
    roleToggle.focus();
    assert.equal(fakeDoc.activeElement, roleToggle);
    swimlanesBody.dispatchEvent({ type: "click", target: roleToggle });

    const expandedToggle = swimlanesBody.querySelector('[data-tl-role-toggle="frontend-engineer"]')! as unknown as FakeElement;
    assert.notEqual(expandedToggle, roleToggle, "innerHTML rebuild produced a new toggle button");
    assert.equal(fakeDoc.activeElement, expandedToggle, "restores focus onto re-rendered role toggle button");
    assert.equal(expandedToggle.getAttribute("aria-expanded"), "true");
    assert.equal(swimlanesBody.querySelectorAll(".lane-row").length, 6);
    assert.equal(swimlanesBody.querySelectorAll(".lane-row.is-role-member").length, 3);
    assert.ok(swimlanesBody.innerHTML.includes('viewBox="0 0 1000 192"'), "SVG height matches 6 expanded rows");

    // Focus restoration on [data-toggle-lane] collapse toggle
    const groupLaneBtn = swimlanesBody.querySelector('[data-toggle-lane="role:frontend-engineer"]')! as unknown as FakeElement;
    groupLaneBtn.focus();
    swimlanesBody.dispatchEvent({ type: "click", target: groupLaneBtn });
    const reRenderedLaneBtn = swimlanesBody.querySelector('[data-toggle-lane="role:frontend-engineer"]')! as unknown as FakeElement;
    assert.notEqual(reRenderedLaneBtn, groupLaneBtn);
    assert.equal(fakeDoc.activeElement, reRenderedLaneBtn, "restores focus onto re-rendered lane toggle button");
    assert.equal(reRenderedLaneBtn.getAttribute("aria-expanded"), "false");

    // resetSession clears expandedRoleKeys while keeping By Role preference
    drawer.resetSession();
    drawer.render(renderInput);
    assert.equal(swimlanesBody.querySelectorAll(".lane-row").length, 3);
    assert.equal(swimlanesBody.querySelectorAll(".lane-row.is-role-member").length, 0);

    // New drawer instance restores By Role state from localStorage
    const root2 = new FakeElement("div");
    const drawer2 = new webDrawerMod.TimelineSwimlaneDrawer(root2, {
      onSeekIndex: () => {},
      onAxisChange: () => {},
      onCompressGapsChange: () => {},
      onJumpTarget: () => {},
      onFilterChange: () => {},
      onSearchCycle: () => {},
      onHide: () => {},
    });
    assert.equal(root2.querySelector("[data-tl-group-role]")!.getAttribute("aria-pressed"), "true");

    // Throwing localStorage fallback (SecurityError on getItem/setItem)
    const winObj = (globalThis as unknown as { window: { localStorage: unknown } }).window;
    const origStorage = winObj.localStorage;
    winObj.localStorage = {
      getItem: () => {
        throw new Error("SecurityError: storage disabled");
      },
      setItem: () => {
        throw new Error("SecurityError: storage disabled");
      },
      removeItem: () => {
        throw new Error("SecurityError: storage disabled");
      },
    };
    try {
      const root3 = new FakeElement("div");
      const drawer3 = new webDrawerMod.TimelineSwimlaneDrawer(root3, {
        onSeekIndex: () => {},
        onAxisChange: () => {},
        onCompressGapsChange: () => {},
        onJumpTarget: () => {},
        onFilterChange: () => {},
        onSearchCycle: () => {},
        onHide: () => {},
      });
      drawer3.setOpen(true);
      drawer3.render(renderInput);
      const btn3 = root3.querySelector("[data-tl-group-role]")!;
      assert.equal(btn3.getAttribute("aria-pressed"), "false");
      btn3.dispatchEvent({ type: "click" });
      assert.equal(btn3.getAttribute("aria-pressed"), "true");
      assert.equal(root3.querySelectorAll("[data-tl-swimlanes] .lane-row").length, 3);
      drawer3.dispose();
    } finally {
      winObj.localStorage = origStorage;
    }

    drawer2.dispose();
    drawer.dispose();
  });

  it("PayloadInspector enforces 120-entry LRU eviction + hit refresh, 404 negative sentinel, stale hydrationSeq rejection, and renderInline scrub-button sync", async () => {
    const env = installFakeBrowserEnv({ innerWidth: 1280 });
    envCleanup = env.restore;

    const fetchCalls: Array<{ sessionId: string; eventId: string }> = [];
    let nextFetchResolver: ((res: { ok: boolean; body?: string }) => void) | null = null;
    let fetchBehavior: "ok" | "404" | "deferred" = "ok";

    const mockApi = {
      fetchEventBody: async (opts: { sessionId: string; eventId: string }) => {
        fetchCalls.push({ sessionId: opts.sessionId, eventId: opts.eventId });
        if (fetchBehavior === "404") {
          return { ok: false, error: "Not found" };
        }
        if (fetchBehavior === "deferred") {
          return new Promise<{ ok: boolean; body?: string }>((resolve) => {
            nextFetchResolver = resolve;
          });
        }
        return { ok: true, body: `Hydrated body for ${opts.eventId}` };
      },
    };

    const webInspectorMod = loadTranspiledTsModule<{
      PayloadInspector: new (
        container: unknown,
        cb?: { onScrubToEvent?: (ev: NormalizedEvent) => void }
      ) => {
        renderEvent(ev: NormalizedEvent, opts?: { openSheet?: boolean }): void;
        setCursorEventId(eventId: string | null): void;
        resetSession(): void;
        dispose(): void;
      };
    }>("web/src/components/PayloadInspector.ts", (s) => {
      if (s === "../api.js") return mockApi;
      if (s === "../state/executionSteps.js") return webExecSteps;
      if (s === "./ExecutionStepsCard.js") return webExecStepsCard;
      if (s === "../utils/icons.js") return webIcons;
      if (s === "../utils.js") return webUtils;
      throw new Error(`Unexpected import ${s} in web/src/components/PayloadInspector.ts`);
    });

    const container = new FakeElement("div");
    const inspector = new webInspectorMod.PayloadInspector(container, {
      onScrubToEvent: () => {},
    });

    // 1) renderInline() fast-path syncs "Scrub to here" button visibility across event switches
    const evA = makeTestEvent(1, { id: "ev-a", summary: "First" });
    const evB = makeTestEvent(2, { id: "ev-b", summary: "Second" });
    inspector.setCursorEventId("ev-a");
    inspector.renderEvent(evA);
    assert.equal(
      container.querySelector("[data-insp-scrub-here]")!.hidden,
      true,
      "hides Scrub to here when inspecting current cursor event"
    );
    inspector.renderEvent(evB);
    assert.equal(
      container.querySelector("[data-insp-scrub-here]")!.hidden,
      false,
      "fast-path renderInline shows Scrub to here when switching to non-cursor event"
    );
    inspector.renderEvent(evA);
    assert.equal(
      container.querySelector("[data-insp-scrub-here]")!.hidden,
      true,
      "fast-path renderInline hides Scrub to here when switching back to cursor event"
    );

    // 2) 404 negative sentinel prevents retry loop
    fetchCalls.length = 0;
    fetchBehavior = "404";
    const ev404 = makeTestEvent(3, { id: "ev-404", bodyTruncated: true, summary: "Old thought" });
    inspector.renderEvent(ev404);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 1);
    assert.ok(
      container.querySelector(".insp-inline-body")!.innerHTML.includes("is-unavailable"),
      "shows unavailable sentinel banner"
    );
    inspector.renderEvent(ev404);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 1, "does not retry after 404 negative sentinel");

    // 3) 120-entry LRU eviction + hit refresh
    fetchCalls.length = 0;
    fetchBehavior = "ok";
    inspector.resetSession();
    for (let i = 0; i < 120; i++) {
      inspector.renderEvent(
        makeTestEvent(i, { id: `lru-${i}`, sessionId: "sess-lru", bodyTruncated: true })
      );
      await new Promise((r) => setTimeout(r, 0));
    }
    assert.equal(fetchCalls.length, 120);

    // Read hit on lru-0 refreshes it so lru-1 becomes oldest
    inspector.renderEvent(
      makeTestEvent(0, { id: "lru-0", sessionId: "sess-lru", bodyTruncated: true })
    );
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 120, "lru-0 hit comes from cache");

    // Insert lru-120 -> evicts lru-1, keeps lru-0
    inspector.renderEvent(
      makeTestEvent(120, { id: "lru-120", sessionId: "sess-lru", bodyTruncated: true })
    );
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 121);

    inspector.renderEvent(
      makeTestEvent(0, { id: "lru-0", sessionId: "sess-lru", bodyTruncated: true })
    );
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 121, "lru-0 survived eviction due to hit refresh");

    inspector.renderEvent(
      makeTestEvent(1, { id: "lru-1", sessionId: "sess-lru", bodyTruncated: true })
    );
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 122, "lru-1 was evicted and re-fetched");

    // 4) Stale hydrationSeq rejection across session switch
    fetchCalls.length = 0;
    fetchBehavior = "deferred";
    const staleEv = makeTestEvent(1, {
      id: "ev-stale",
      sessionId: "sess-old",
      bodyTruncated: true,
    });
    inspector.renderEvent(staleEv);
    const oldResolver = nextFetchResolver!;
    assert.ok(oldResolver);

    // Switch session before old fetch resolves -> bumps hydrationSeq
    fetchBehavior = "ok";
    const freshEv = makeTestEvent(2, {
      id: "ev-fresh",
      sessionId: "sess-new",
      bodyTruncated: true,
    });
    inspector.renderEvent(freshEv);
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(
      container.querySelector(".insp-inline-body")!.innerHTML.includes("Hydrated body for ev-fresh")
    );

    // Now resolve the stale fetch; must NOT overwrite current session UI
    oldResolver({ ok: true, body: "STALE BODY SHOULD BE DROPPED" });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(
      container.querySelector(".insp-inline-body")!.innerHTML.includes("STALE BODY SHOULD BE DROPPED"),
      false
    );

    inspector.dispose();
  });
});
