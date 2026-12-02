/**
 * Konami Code sequence detector & editable-target focus guard.
 * Pure and structurally typed so it runs in both DOM and Node test contexts.
 */

export const KONAMI_SEQUENCE = [
  "arrowup",
  "arrowup",
  "arrowdown",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "arrowleft",
  "arrowright",
  "b",
  "a",
] as const;

export interface KonamiAdvanceResult {
  nextIndex: number;
  matched: boolean;
}

interface EditableLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export interface KonamiWindowLike {
  addEventListener: (type: string, listener: (ev: any) => void) => void;
  removeEventListener: (type: string, listener: (ev: any) => void) => void;
  document?: { activeElement?: Element | null } | null;
}

export interface KonamiKeyEventLike {
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: EventTarget | null;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const EDITABLE_ANCESTOR_SELECTOR =
  "[contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], [role='textbox']";

function isNodeEditable(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as EditableLike;

  if (typeof el.tagName === "string" && EDITABLE_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }

  if (el.isContentEditable === true) {
    return true;
  }

  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") {
      return true;
    }
    if (el.getAttribute("role") === "textbox") {
      return true;
    }
  }

  if (typeof el.closest === "function") {
    if (el.closest(EDITABLE_ANCESTOR_SELECTOR)) {
      return true;
    }
  }

  return false;
}

/**
 * Returns true when keyboard events originate inside an editable input,
 * textarea, select, contenteditable region, or ARIA textbox.
 */
export function isEditableKeyboardTarget(
  target: EventTarget | null,
  activeEl?: Element | null
): boolean {
  return isNodeEditable(target) || isNodeEditable(activeEl);
}

/**
 * Advances the Konami sequence matcher with sliding-suffix recovery on mismatch
 * (e.g., Up Up Up Down keeps progress at index 2 before Down).
 */
export function advanceKonamiIndex(
  currentIndex: number,
  rawKey: string
): KonamiAdvanceResult {
  const key = String(rawKey ?? "").toLowerCase();
  const safeIndex =
    Number.isInteger(currentIndex) &&
    currentIndex >= 0 &&
    currentIndex < KONAMI_SEQUENCE.length
      ? currentIndex
      : 0;

  if (key === KONAMI_SEQUENCE[safeIndex]) {
    const next = safeIndex + 1;
    if (next === KONAMI_SEQUENCE.length) {
      return { nextIndex: 0, matched: true };
    }
    return { nextIndex: next, matched: false };
  }

  // Sliding-suffix recovery: find longest prefix of KONAMI_SEQUENCE
  // matching the suffix of [...matchedPrefix, key].
  const history: string[] = [...KONAMI_SEQUENCE.slice(0, safeIndex), key];
  const maxPrefix = Math.min(history.length, KONAMI_SEQUENCE.length - 1);
  for (let len = maxPrefix; len >= 1; len--) {
    let matches = true;
    const offset = history.length - len;
    for (let i = 0; i < len; i++) {
      if (KONAMI_SEQUENCE[i] !== history[offset + i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return { nextIndex: len, matched: false };
    }
  }

  return { nextIndex: 0, matched: false };
}

/**
 * Attaches a global Konami keyboard listener to `win` (default `window`),
 * ignoring modified chords (Ctrl/Meta/Alt) and editable keyboard targets.
 */
export function createKonamiListener(
  onTrigger: () => void,
  win?: KonamiWindowLike
): () => void {
  const targetWin: KonamiWindowLike | undefined =
    win ?? (typeof window !== "undefined" ? (window as unknown as KonamiWindowLike) : undefined);
  if (!targetWin) {
    return () => {};
  }

  let index = 0;

  const onKeyDown = (ev: KonamiKeyEventLike): void => {
    if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const activeEl = targetWin.document?.activeElement ?? null;
    if (isEditableKeyboardTarget(ev.target ?? null, activeEl)) {
      index = 0;
      return;
    }
    if (typeof ev.key !== "string" || !ev.key) return;
    const res = advanceKonamiIndex(index, ev.key);
    index = res.nextIndex;
    if (res.matched) {
      onTrigger();
    }
  };

  targetWin.addEventListener("keydown", onKeyDown);
  return () => {
    targetWin.removeEventListener("keydown", onKeyDown);
  };
}
