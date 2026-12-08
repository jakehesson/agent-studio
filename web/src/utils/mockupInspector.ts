import type { MockupElementContext } from "../types.js";

export interface MockupInspectorOptions {
  iframe: HTMLIFrameElement | null;
  onSelect: (ctx: MockupElementContext) => void;
  onCancel: () => void;
  onError?: (message: string) => void;
}

export interface MockupInspectorHandle {
  setIframe(iframe: HTMLIFrameElement | null): void;
  setActive(active: boolean): void;
  reattach(): void;
  destroy(): void;
}

const MAX_SELECTOR_LEN = 200;
const MAX_TAG_LEN = 32;
const MAX_TEXT_PREVIEW_LEN = 160;
const MAX_COORD_ABS = 100_000;
const MAX_DIM = 100_000;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

function sanitizeCssIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
}

function clampCoord(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(-MAX_COORD_ABS, Math.min(MAX_COORD_ABS, Math.round(val)));
}

function clampDimension(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(MAX_DIM, Math.round(val)));
}

export function sanitizePinnedElementContext(
  raw: unknown
): MockupElementContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  const rawTag = typeof rec.tag === "string" ? rec.tag.toLowerCase() : "";
  const cleanTag = rawTag.replace(/[^a-z0-9-]/g, "").slice(0, MAX_TAG_LEN) || "div";

  const rawSelector = typeof rec.selector === "string" ? rec.selector : "";
  const cleanSelector =
    rawSelector
      .replace(CONTROL_CHARS_RE, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_SELECTOR_LEN) || cleanTag;

  const rawPreview = typeof rec.textPreview === "string" ? rec.textPreview : "";
  const cleanPreview = rawPreview
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT_PREVIEW_LEN);

  let rect: MockupElementContext["rect"] | undefined;
  if (rec.rect && typeof rec.rect === "object" && !Array.isArray(rec.rect)) {
    const r = rec.rect as Record<string, unknown>;
    const x = clampCoord(r.x);
    const y = clampCoord(r.y);
    const width = clampDimension(r.width);
    const height = clampDimension(r.height);
    if (x !== null && y !== null && width !== null && height !== null) {
      rect = { x, y, width, height };
    }
  }

  return {
    selector: cleanSelector,
    tag: cleanTag,
    ...(cleanPreview ? { textPreview: cleanPreview } : {}),
    ...(rect ? { rect } : {}),
  };
}

export function extractElementContext(el: Element): MockupElementContext {
  const tag = (el.tagName || "div")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, MAX_TAG_LEN) || "div";
  let selector = tag;
  const rawId = el.getAttribute("id")?.trim();
  if (rawId) {
    const cleanId = sanitizeCssIdent(rawId);
    if (cleanId) selector += `#${cleanId}`;
  }
  const classList = Array.from(el.classList ?? [])
    .map((c) => sanitizeCssIdent(c))
    .filter((c) => c.length > 0 && !c.startsWith("as-pin-"))
    .slice(0, 2);
  if (classList.length > 0) {
    selector += `.${classList.join(".")}`;
  }

  const rawText =
    (el as HTMLElement).innerText ||
    el.textContent ||
    el.getAttribute("aria-label") ||
    el.getAttribute("alt") ||
    el.getAttribute("title") ||
    "";
  const collapsed = rawText.replace(/\s+/g, " ").trim();
  const textPreview =
    collapsed.length > 48 ? `${collapsed.slice(0, 47).trimEnd()}…` : collapsed;

  const r = el.getBoundingClientRect();
  return {
    selector: selector.slice(0, MAX_SELECTOR_LEN),
    tag,
    ...(textPreview ? { textPreview: textPreview.slice(0, MAX_TEXT_PREVIEW_LEN) } : {}),
    rect: {
      x: clampCoord(r.left) ?? 0,
      y: clampCoord(r.top) ?? 0,
      width: clampDimension(r.width) ?? 0,
      height: clampDimension(r.height) ?? 0,
    },
  };
}

export function createMockupInspector(options: MockupInspectorOptions): MockupInspectorHandle {
  let iframe: HTMLIFrameElement | null = options.iframe;
  let active = false;
  let destroyed = false;

  const postPinState = (targetIframe: HTMLIFrameElement | null, nextActive: boolean): void => {
    if (!targetIframe?.contentWindow) return;
    try {
      // Host -> opaque sandbox ("null" origin) requires targetOrigin: "*" per HTML spec.
      targetIframe.contentWindow.postMessage(
        { type: "as:mockup:pinSetActive", active: nextActive },
        "*"
      );
    } catch {
      if (nextActive) {
        options.onError?.("Unable to communicate with sandboxed preview.");
      }
    }
  };

  const onHostKeyDown = (e: KeyboardEvent): void => {
    if (!active || destroyed) return;
    if (e.key === "Escape") {
      e.preventDefault();
      options.onCancel();
    }
  };

  const onWindowMessage = (event: MessageEvent): void => {
    if (destroyed || !iframe || !iframe.contentWindow) return;
    if (event.source !== iframe.contentWindow || event.origin !== "null") return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const rec = data as Record<string, unknown>;

    if (rec.type === "as:mockup:ready") {
      if (active) {
        postPinState(iframe, true);
      }
      return;
    }

    if (rec.type === "as:mockup:pinSelect") {
      if (!active) return;
      const ctx = sanitizePinnedElementContext(rec.context);
      if (ctx) {
        options.onSelect(ctx);
      }
      return;
    }

    if (rec.type === "as:mockup:pinCancel") {
      if (!active) return;
      options.onCancel();
    }
  };

  const onIframeLoad = (): void => {
    if (active && !destroyed) {
      postPinState(iframe, true);
    }
  };

  if (iframe) {
    iframe.addEventListener("load", onIframeLoad);
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("keydown", onHostKeyDown, true);
    window.addEventListener("message", onWindowMessage);
  }

  return {
    setIframe(nextIframe: HTMLIFrameElement | null): void {
      if (iframe === nextIframe) return;
      if (iframe && active) {
        postPinState(iframe, false);
      }
      if (iframe) {
        iframe.removeEventListener("load", onIframeLoad);
      }
      iframe = nextIframe;
      if (iframe) {
        iframe.addEventListener("load", onIframeLoad);
      }
      if (active && !destroyed) {
        postPinState(iframe, true);
      }
    },
    setActive(next: boolean): void {
      if (destroyed) return;
      active = next;
      postPinState(iframe, active);
    },
    reattach(): void {
      if (active && !destroyed) {
        postPinState(iframe, true);
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (active) {
        postPinState(iframe, false);
      }
      active = false;
      if (iframe) {
        iframe.removeEventListener("load", onIframeLoad);
        iframe = null;
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("keydown", onHostKeyDown, true);
        window.removeEventListener("message", onWindowMessage);
      }
    },
  };
}
