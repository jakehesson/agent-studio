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

const STYLE_EL_ID = "as-pin-inspector-style";
const HOVER_ATTR = "data-as-pin-hover";
const ACTIVE_ATTR = "data-as-pin-active";

function sanitizeCssIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
}

export function extractElementContext(el: Element): MockupElementContext {
  const tag = (el.tagName || "div").toLowerCase().slice(0, 32);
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
    selector: selector.slice(0, 256),
    tag,
    ...(textPreview ? { textPreview } : {}),
    rect: {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.max(0, Math.round(r.width)),
      height: Math.max(0, Math.round(r.height)),
    },
  };
}

export function createMockupInspector(options: MockupInspectorOptions): MockupInspectorHandle {
  let iframe: HTMLIFrameElement | null = options.iframe;
  let active = false;
  let destroyed = false;
  let attachedDoc: Document | null = null;
  let hoveredEl: Element | null = null;

  const clearHover = (): void => {
    if (hoveredEl) {
      try {
        hoveredEl.removeAttribute(HOVER_ATTR);
      } catch {
        // Ignore detached document errors
      }
      hoveredEl = null;
    }
  };

  const detachDoc = (): void => {
    clearHover();
    if (!attachedDoc) return;
    try {
      attachedDoc.removeEventListener("pointermove", onDocPointerMove, true);
      attachedDoc.removeEventListener("click", onDocClick, true);
      attachedDoc.removeEventListener("keydown", onDocKeyDown, true);
      attachedDoc.documentElement?.removeAttribute(ACTIVE_ATTR);
      attachedDoc.getElementById(STYLE_EL_ID)?.remove();
    } catch {
      // Ignore cross-origin or detached iframe cleanup errors
    }
    attachedDoc = null;
  };

  const onHostKeyDown = (e: KeyboardEvent): void => {
    if (!active || destroyed) return;
    if (e.key === "Escape") {
      e.preventDefault();
      options.onCancel();
    }
  };

  const onDocKeyDown = (e: KeyboardEvent): void => {
    if (!active || destroyed) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      options.onCancel();
    }
  };

  const onDocPointerMove = (e: PointerEvent): void => {
    if (!active || destroyed || !attachedDoc) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target === attachedDoc.documentElement || target === attachedDoc.body) {
      clearHover();
      return;
    }
    if (target !== hoveredEl) {
      clearHover();
      hoveredEl = target;
      try {
        hoveredEl.setAttribute(HOVER_ATTR, "1");
      } catch {
        // Ignore
      }
    }
  };

  const onDocClick = (e: MouseEvent): void => {
    if (!active || destroyed) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const ctx = extractElementContext(target);
    clearHover();
    options.onSelect(ctx);
  };

  const attachDoc = (): void => {
    detachDoc();
    if (!active || destroyed || !iframe) return;
    try {
      const doc = iframe.contentDocument;
      if (!doc || !doc.documentElement) {
        options.onError?.("Preview document is not ready yet.");
        return;
      }
      if (!doc.getElementById(STYLE_EL_ID)) {
        const style = doc.createElement("style");
        style.id = STYLE_EL_ID;
        style.textContent = `
          html[${ACTIVE_ATTR}="1"], html[${ACTIVE_ATTR}="1"] * { cursor: crosshair !important; }
          [${HOVER_ATTR}="1"] {
            outline: 2px solid #06b6d4 !important;
            outline-offset: 2px !important;
            background-color: rgba(6, 182, 212, 0.08) !important;
          }
        `;
        (doc.head || doc.documentElement).appendChild(style);
      }
      doc.documentElement.setAttribute(ACTIVE_ATTR, "1");
      doc.addEventListener("pointermove", onDocPointerMove, true);
      doc.addEventListener("click", onDocClick, true);
      doc.addEventListener("keydown", onDocKeyDown, true);
      attachedDoc = doc;
    } catch {
      options.onError?.("Unable to inspect this preview (origin or sandbox blocked).");
      options.onCancel();
    }
  };

  const onIframeLoad = (): void => {
    if (active && !destroyed) {
      attachDoc();
    }
  };

  if (iframe) {
    iframe.addEventListener("load", onIframeLoad);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", onHostKeyDown, true);
  }

  return {
    setIframe(nextIframe: HTMLIFrameElement | null): void {
      if (iframe === nextIframe) return;
      detachDoc();
      if (iframe) {
        iframe.removeEventListener("load", onIframeLoad);
      }
      iframe = nextIframe;
      if (iframe) {
        iframe.addEventListener("load", onIframeLoad);
      }
      if (active && !destroyed) {
        attachDoc();
      }
    },
    setActive(next: boolean): void {
      if (destroyed) return;
      active = next;
      if (active) {
        attachDoc();
      } else {
        detachDoc();
      }
    },
    reattach(): void {
      if (active && !destroyed) {
        attachDoc();
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      active = false;
      detachDoc();
      if (iframe) {
        iframe.removeEventListener("load", onIframeLoad);
        iframe = null;
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onHostKeyDown, true);
      }
    },
  };
}
