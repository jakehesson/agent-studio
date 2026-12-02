import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

interface KonamiModuleExports {
  KONAMI_SEQUENCE: readonly string[];
  advanceKonamiIndex(
    currentIndex: number,
    rawKey: string
  ): { nextIndex: number; matched: boolean };
  isEditableKeyboardTarget(
    target: unknown,
    activeEl?: unknown
  ): boolean;
  createKonamiListener(
    onTrigger: () => void,
    win?: {
      addEventListener: (type: string, listener: (ev: any) => void) => void;
      removeEventListener: (type: string, listener: (ev: any) => void) => void;
      document?: { activeElement?: unknown } | null;
    }
  ): () => void;
}

const REPO_ROOT = path.resolve(process.cwd());

function loadTranspiledTsModule<T>(relPath: string): T {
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
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, (specifier: string) => {
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  });
  return mod.exports as T;
}

const konami = loadTranspiledTsModule<KonamiModuleExports>("web/src/utils/konami.ts");

function createMockWindow(activeElement: unknown = null) {
  const listeners = new Map<string, Set<(ev: any) => void>>();
  return {
    document: { activeElement },
    addEventListener(type: string, listener: (ev: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: (ev: any) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchKeyDown(ev: Record<string, unknown>) {
      for (const fn of listeners.get("keydown") ?? []) {
        fn(ev);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe("Konami Code detector & focus guard", () => {
  it("matches full classic sequence and supports case-insensitive B/A", () => {
    const keys = [
      "ArrowUp",
      "ArrowUp",
      "ArrowDown",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "ArrowLeft",
      "ArrowRight",
      "B",
      "A",
    ];
    let idx = 0;
    let matchedCount = 0;
    for (const k of keys) {
      const res = konami.advanceKonamiIndex(idx, k);
      idx = res.nextIndex;
      if (res.matched) matchedCount += 1;
    }
    assert.equal(matchedCount, 1);
    assert.equal(idx, 0);
  });

  it("recovers sliding suffix on repeated leading ArrowUp presses (Up Up Up Down...)", () => {
    const keys = [
      "ArrowUp",
      "ArrowUp",
      "ArrowUp",
      "ArrowDown",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "ArrowLeft",
      "ArrowRight",
      "b",
      "a",
    ];
    let idx = 0;
    const trace: number[] = [];
    let matched = false;
    for (const k of keys) {
      const res = konami.advanceKonamiIndex(idx, k);
      idx = res.nextIndex;
      trace.push(idx);
      if (res.matched) matched = true;
    }
    assert.equal(trace[0], 1);
    assert.equal(trace[1], 2);
    assert.equal(trace[2], 2); // 3rd ArrowUp keeps suffix ["arrowup", "arrowup"]
    assert.equal(trace[3], 3); // ArrowDown immediately continues sequence
    assert.equal(matched, true);
    assert.equal(idx, 0);
  });

  it("resets on mismatch and handles out-of-range indices safely", () => {
    assert.deepEqual(konami.advanceKonamiIndex(4, "Escape"), {
      nextIndex: 0,
      matched: false,
    });
    assert.deepEqual(konami.advanceKonamiIndex(5, "ArrowUp"), {
      nextIndex: 1,
      matched: false,
    });
    assert.deepEqual(konami.advanceKonamiIndex(-3, "ArrowUp"), {
      nextIndex: 1,
      matched: false,
    });
    assert.deepEqual(konami.advanceKonamiIndex(99, "ArrowUp"), {
      nextIndex: 1,
      matched: false,
    });
  });

  it("identifies editable targets (INPUT, TEXTAREA, SELECT, contenteditable, role=textbox)", () => {
    assert.equal(konami.isEditableKeyboardTarget(null, null), false);
    assert.equal(
      konami.isEditableKeyboardTarget({ tagName: "DIV" } as unknown as EventTarget, null),
      false
    );
    assert.equal(
      konami.isEditableKeyboardTarget({ tagName: "input" } as unknown as EventTarget, null),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget({ tagName: "TEXTAREA" } as unknown as EventTarget, null),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget({ tagName: "SELECT" } as unknown as EventTarget, null),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget(
        { tagName: "DIV", isContentEditable: true } as unknown as EventTarget,
        null
      ),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget(
        {
          tagName: "DIV",
          getAttribute: (name: string) => (name === "contenteditable" ? "true" : null),
        } as unknown as EventTarget,
        null
      ),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget(
        {
          tagName: "DIV",
          getAttribute: (name: string) => (name === "role" ? "textbox" : null),
        } as unknown as EventTarget,
        null
      ),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget(
        {
          tagName: "SPAN",
          closest: (sel: string) => (sel.includes("textbox") ? {} : null),
        } as unknown as EventTarget,
        null
      ),
      true
    );
    assert.equal(
      konami.isEditableKeyboardTarget(
        { tagName: "BODY" },
        { tagName: "INPUT" }
      ),
      true
    );
  });

  it("createKonamiListener triggers toggles, ignores modifier chords, blocks editable targets, and disposes cleanly", () => {
    const win = createMockWindow();
    let triggers = 0;
    const dispose = konami.createKonamiListener(() => {
      triggers += 1;
    }, win);

    assert.equal(win.listenerCount("keydown"), 1);

    const seq = [
      "ArrowUp",
      "ArrowUp",
      "ArrowDown",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "ArrowLeft",
      "ArrowRight",
      "b",
      "a",
    ];

    // Modifier keys should be ignored mid-sequence
    win.dispatchKeyDown({ key: "ArrowUp" });
    win.dispatchKeyDown({ key: "ArrowUp" });
    win.dispatchKeyDown({ key: "x", ctrlKey: true });
    win.dispatchKeyDown({ key: "z", metaKey: true });
    win.dispatchKeyDown({ key: "ArrowLeft", altKey: true });
    for (const k of seq.slice(2)) {
      win.dispatchKeyDown({ key: k });
    }
    assert.equal(triggers, 1);

    // Editable target clears partial progress and never triggers
    win.dispatchKeyDown({ key: "ArrowUp" });
    win.dispatchKeyDown({ key: "ArrowUp" });
    win.dispatchKeyDown({
      key: "ArrowDown",
      target: { tagName: "INPUT" },
    });
    for (const k of seq.slice(3)) {
      win.dispatchKeyDown({ key: k });
    }
    assert.equal(triggers, 1);

    // Second complete sequence toggles again
    for (const k of seq) {
      win.dispatchKeyDown({ key: k });
    }
    assert.equal(triggers, 2);

    dispose();
    assert.equal(win.listenerCount("keydown"), 0);
  });
});
