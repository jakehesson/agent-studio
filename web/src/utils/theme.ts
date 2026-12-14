export type StudioTheme = "dark" | "light";
export type StudioAccent = "emerald" | "cobalt";

export const THEME_STORAGE_KEY = "agent-studio-theme";

type ThemeListener = (theme: StudioTheme) => void;
const listeners = new Set<ThemeListener>();
let storageListenerBound = false;

export function readStoredTheme(): StudioTheme | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

export function writeStoredTheme(theme: StudioTheme): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors inside sandboxed iframes / MCP App webviews
  }
}

export function getTheme(): StudioTheme {
  if (typeof document !== "undefined") {
    const attr = document.documentElement?.getAttribute?.("data-theme");
    if (attr === "light" || attr === "dark") return attr;
  }
  return readStoredTheme() ?? "dark";
}

function notifyThemeListeners(theme: StudioTheme): void {
  for (const fn of listeners) {
    try {
      fn(theme);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function applyTheme(theme: StudioTheme, persist = false): StudioTheme {
  const prev = getTheme();
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.setAttribute("data-theme", theme);
    if (!document.documentElement.getAttribute("data-accent")) {
      document.documentElement.setAttribute("data-accent", "emerald");
    }
  }
  if (persist) {
    writeStoredTheme(theme);
  }
  if (prev !== theme) {
    notifyThemeListeners(theme);
  }
  return theme;
}

export function initTheme(opts?: {
  defaultTheme?: StudioTheme;
  respectExistingDomTheme?: boolean;
}): StudioTheme {
  const defaultTheme = opts?.defaultTheme ?? "dark";
  const domAttr =
    typeof document !== "undefined"
      ? document.documentElement?.getAttribute?.("data-theme")
      : null;
  const stored = readStoredTheme();

  let resolved: StudioTheme;
  if (opts?.respectExistingDomTheme && (domAttr === "light" || domAttr === "dark")) {
    resolved = stored ?? domAttr;
  } else {
    resolved = stored ?? (domAttr === "light" ? "light" : defaultTheme);
  }

  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.setAttribute("data-theme", resolved);
    if (!document.documentElement.getAttribute("data-accent")) {
      document.documentElement.setAttribute("data-accent", "emerald");
    }
  }

  if (
    !storageListenerBound &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    storageListenerBound = true;
    window.addEventListener("storage", (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      if (event.newValue === "light" || event.newValue === "dark") {
        applyTheme(event.newValue, false);
      }
    });
  }

  return resolved;
}

export function toggleTheme(): StudioTheme {
  const next: StudioTheme = getTheme() === "dark" ? "light" : "dark";
  return applyTheme(next, true);
}

export function onThemeChange(listener: ThemeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
