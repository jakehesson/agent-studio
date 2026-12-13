const VSCODE_WEBVIEW_ORIGIN_RE = /^vscode-webview:\/\/[a-z0-9._-]+$/i;
const VSCODE_CDN_WEBVIEW_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.vscode-cdn\.net$/i;
const MAX_PENDING_MESSAGES = 32;

let pinnedParentOrigin: string | null = null;
const pendingQueue: unknown[] = [];

function parseUrlOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function isValidWebviewParentOrigin(
  origin: string | null | undefined
): origin is string {
  return (
    typeof origin === "string" &&
    (VSCODE_WEBVIEW_ORIGIN_RE.test(origin) ||
      VSCODE_CDN_WEBVIEW_ORIGIN_RE.test(origin))
  );
}

function isSameOriginParent(origin: string | null | undefined): boolean {
  if (typeof window === "undefined" || !origin || origin === "null") return false;
  const selfOrigin = window.location?.origin;
  return Boolean(selfOrigin && selfOrigin !== "null" && origin === selfOrigin);
}

export function getExpectedParentOrigin(): string | null {
  if (pinnedParentOrigin) return pinnedParentOrigin;
  if (typeof window === "undefined" || !window.parent || window.parent === window) {
    return null;
  }

  try {
    const search = window.location?.search ?? "";
    if (search) {
      const sp = new URLSearchParams(search);
      const rawParent = sp.get("parentOrigin")?.trim();
      if (rawParent) {
        const candidate = parseUrlOrigin(rawParent) ?? rawParent;
        if (isValidWebviewParentOrigin(candidate)) {
          pinnedParentOrigin = candidate;
          return pinnedParentOrigin;
        }
      }
    }
  } catch {
    // Ignore malformed location.search
  }

  if (typeof document !== "undefined" && document.referrer) {
    const refOrigin = parseUrlOrigin(document.referrer);
    if (isValidWebviewParentOrigin(refOrigin) || isSameOriginParent(refOrigin)) {
      pinnedParentOrigin = refOrigin!;
      return pinnedParentOrigin;
    }
  }

  return null;
}

function flushPendingQueue(): void {
  if (
    !pinnedParentOrigin ||
    typeof window === "undefined" ||
    !window.parent ||
    window.parent === window
  ) {
    return;
  }
  while (pendingQueue.length > 0) {
    const msg = pendingQueue.shift();
    try {
      window.parent.postMessage(msg, pinnedParentOrigin);
    } catch {
      // Ignore detached parent frame errors
    }
  }
}

export function isTrustedHostParentEvent(event: MessageEvent): boolean {
  if (typeof window === "undefined" || !window.parent || window.parent === window) {
    return false;
  }
  if (event.source !== window.parent) {
    return false;
  }

  const expected = getExpectedParentOrigin();
  if (expected) {
    return event.origin === expected;
  }

  if (!isValidWebviewParentOrigin(event.origin)) {
    return false;
  }

  const data = event.data as Record<string, unknown> | null | undefined;
  const msgType = data && typeof data === "object" && !Array.isArray(data) ? data.type : undefined;
  if (typeof msgType === "string" && /^agentStudio[:.]/.test(msgType)) {
    pinnedParentOrigin = event.origin;
    flushPendingQueue();
  }
  return true;
}

export function postToHostParent(message: unknown): boolean {
  if (typeof window === "undefined" || !window.parent || window.parent === window) {
    return false;
  }

  const targetOrigin = getExpectedParentOrigin();
  if (targetOrigin) {
    window.parent.postMessage(message, targetOrigin);
    return true;
  }

  // Queue non-sensitive messages until expectedParentOrigin is pinned by referrer or parent handshake;
  // never use wildcard targetOrigin.
  const isAuthReq =
    Boolean(message) &&
    typeof message === "object" &&
    !Array.isArray(message) &&
    (message as Record<string, unknown>).type === "agentStudio:authRequest";
  const alreadyQueuedAuthReq =
    isAuthReq &&
    pendingQueue.some(
      (m) =>
        Boolean(m) &&
        typeof m === "object" &&
        (m as Record<string, unknown>).type === "agentStudio:authRequest"
    );
  if (!alreadyQueuedAuthReq && pendingQueue.length < MAX_PENDING_MESSAGES) {
    pendingQueue.push(message);
  }
  return false;
}

export function resetHostBridgeForTest(): void {
  pinnedParentOrigin = null;
  pendingQueue.length = 0;
}
