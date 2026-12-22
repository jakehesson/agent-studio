import type {
  MockupViewportPreset,
  MockupViewportScale,
  ResolvedProjectMockupViewports,
  ViewportCategory,
} from "../types.js";

export const BUILTIN_MOCKUP_VIEWPORT_PRESETS: readonly MockupViewportPreset[] = [
  // Foldables
  {
    id: "z-fold-7-cover",
    label: "Galaxy Z Fold 7 · Cover",
    shortLabel: "390px Cover",
    category: "foldable",
    width: 390,
    height: 844,
    devicePixelRatio: 3,
    rotatable: true,
  },
  {
    id: "z-fold-7-open",
    label: "Galaxy Z Fold 7 · Open",
    shortLabel: "780px Open",
    category: "foldable",
    width: 780,
    height: 840,
    foldCrease: true,
    devicePixelRatio: 3,
    rotatable: true,
  },
  {
    id: "pixel-9-pro-fold-open",
    label: "Pixel 9 Pro Fold · Open",
    shortLabel: "840px Fold",
    category: "foldable",
    width: 840,
    height: 840,
    foldCrease: true,
    devicePixelRatio: 2.6,
    rotatable: true,
  },
  {
    id: "z-flip-6",
    label: "Galaxy Z Flip 6",
    shortLabel: "412px Flip",
    category: "foldable",
    width: 412,
    height: 915,
    devicePixelRatio: 2.6,
    rotatable: true,
  },

  // Mobile
  {
    id: "iphone-se",
    label: "iPhone SE",
    shortLabel: "375px SE",
    category: "mobile",
    width: 375,
    height: 667,
    devicePixelRatio: 2,
    rotatable: true,
  },
  {
    id: "iphone-16-pro",
    label: "iPhone 16 Pro",
    shortLabel: "402px iPhone",
    category: "mobile",
    width: 402,
    height: 874,
    devicePixelRatio: 3,
    rotatable: true,
  },
  {
    id: "iphone-16-pro-max",
    label: "iPhone 16 Pro Max",
    shortLabel: "440px Max",
    category: "mobile",
    width: 440,
    height: 956,
    devicePixelRatio: 3,
    rotatable: true,
  },
  {
    id: "pixel-9",
    label: "Google Pixel 9",
    shortLabel: "412px Pixel",
    category: "mobile",
    width: 412,
    height: 915,
    devicePixelRatio: 2.6,
    rotatable: true,
  },
  {
    id: "galaxy-s25-ultra",
    label: "Galaxy S25 Ultra",
    shortLabel: "412px S25U",
    category: "mobile",
    width: 412,
    height: 892,
    devicePixelRatio: 3.5,
    rotatable: true,
  },

  // Tablets
  {
    id: "ipad-mini",
    label: "iPad Mini",
    shortLabel: "744px Mini",
    category: "tablet",
    width: 744,
    height: 1133,
    devicePixelRatio: 2,
    rotatable: true,
  },
  {
    id: "ipad-air",
    label: "iPad Air 11\"",
    shortLabel: "820px iPad",
    category: "tablet",
    width: 820,
    height: 1180,
    devicePixelRatio: 2,
    rotatable: true,
  },
  {
    id: "ipad-pro-13",
    label: "iPad Pro 13\"",
    shortLabel: "1032px Pro",
    category: "tablet",
    width: 1032,
    height: 1376,
    devicePixelRatio: 2,
    rotatable: true,
  },

  // Handhelds (logical CSS viewports accounting for OS display scaling)
  {
    id: "steam-deck",
    label: "Steam Deck / OLED",
    shortLabel: "1280px Deck",
    category: "handheld",
    width: 1280,
    height: 800,
    devicePixelRatio: 1,
    rotatable: false,
  },
  {
    id: "rog-ally",
    label: "ROG Ally / X (150% OS)",
    shortLabel: "1280px Ally",
    category: "handheld",
    width: 1280,
    height: 720,
    devicePixelRatio: 1.5,
    rotatable: false,
  },
  {
    id: "rog-ally-1080p",
    label: "ROG Ally / X (100% 1080p)",
    shortLabel: "1920px Ally",
    category: "handheld",
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    rotatable: false,
  },
  {
    id: "legion-go",
    label: "Legion Go (200% OS)",
    shortLabel: "1280px Go",
    category: "handheld",
    width: 1280,
    height: 800,
    devicePixelRatio: 2,
    rotatable: false,
  },
  {
    id: "legion-go-150",
    label: "Legion Go (150% OS)",
    shortLabel: "1707px Go",
    category: "handheld",
    width: 1707,
    height: 1067,
    devicePixelRatio: 1.5,
    rotatable: false,
  },
  {
    id: "switch-handheld",
    label: "Nintendo Switch (720p)",
    shortLabel: "1280px Switch",
    category: "handheld",
    width: 1280,
    height: 720,
    devicePixelRatio: 1,
    rotatable: false,
  },
  {
    id: "switch-2-handheld",
    label: "Nintendo Switch 2 (1080p)",
    shortLabel: "1920px Sw2",
    category: "handheld",
    width: 1920,
    height: 1080,
    devicePixelRatio: 1.5,
    rotatable: false,
  },
  {
    id: "ps-portal",
    label: "PlayStation Portal",
    shortLabel: "1920px Portal",
    category: "handheld",
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    rotatable: false,
  },

  // Desktop
  {
    id: "desktop-fluid",
    label: "Responsive (100%)",
    shortLabel: "100%",
    category: "desktop",
    width: "100%",
    height: "100%",
    devicePixelRatio: 1,
    rotatable: false,
  },
  {
    id: "desktop-1024",
    label: "Compact Desktop",
    shortLabel: "1024px",
    category: "desktop",
    width: 1024,
    height: 768,
    devicePixelRatio: 1,
    rotatable: false,
  },
  {
    id: "desktop-1280",
    label: "Laptop 13\"",
    shortLabel: "1280px",
    category: "desktop",
    width: 1280,
    height: 800,
    devicePixelRatio: 2,
    rotatable: false,
  },
  {
    id: "desktop-1440",
    label: "Desktop 1440p",
    shortLabel: "1440px",
    category: "desktop",
    width: 1440,
    height: 900,
    devicePixelRatio: 2,
    rotatable: false,
  },
  {
    id: "desktop-1920",
    label: "Full HD 1080p",
    shortLabel: "1920px",
    category: "desktop",
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    rotatable: false,
  },
  {
    id: "desktop-2560",
    label: "Ultrawide QHD",
    shortLabel: "2560px",
    category: "desktop",
    width: 2560,
    height: 1440,
    devicePixelRatio: 1,
    rotatable: false,
  },
];

export const BUILTIN_MOCKUP_SCALE_OPTIONS: readonly MockupViewportScale[] = [
  "fit",
  "fit-width",
  0.25,
  0.5,
  0.75,
  1,
  1.25,
  1.5,
  2,
];

export const DEFAULT_SELECTED_VIEWPORT_IDS: readonly string[] = [
  "desktop-1920",
];

export const LEGACY_VIEWPORT_ALIASES: Record<string, string> = {
  cover: "z-fold-7-cover",
  open: "z-fold-7-open",
  desktop: "desktop-fluid",
};

export const VIEWPORT_CATEGORY_LABELS: Record<ViewportCategory | "all", string> = {
  all: "All",
  foldable: "Foldable",
  mobile: "Mobile",
  tablet: "Tablet",
  handheld: "Handheld",
  desktop: "Desktop",
  custom: "Custom",
};

export function canonicalizeViewportPresetId(id: string): string {
  const clean = id.trim();
  return LEGACY_VIEWPORT_ALIASES[clean] ?? clean;
}

export function clampScaleValue(raw: number): number {
  if (!Number.isFinite(raw)) return 1;
  return Math.max(0.1, Math.min(3, Math.round(raw * 100) / 100));
}

export function normalizeScaleOption(raw: unknown): MockupViewportScale {
  if (raw === "fit" || raw === "fit-width") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return clampScaleValue(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "fit" || trimmed === "fit-width") return trimmed;
    const pct = trimmed.endsWith("%")
      ? Number.parseFloat(trimmed.slice(0, -1)) / 100
      : Number.parseFloat(trimmed);
    if (Number.isFinite(pct) && pct > 0) {
      return clampScaleValue(pct > 3 ? pct / 100 : pct);
    }
  }
  return "fit";
}

export function createDefaultViewportConfig(): ResolvedProjectMockupViewports {
  return {
    selected: [...DEFAULT_SELECTED_VIEWPORT_IDS],
    defaultPreset: "desktop-1920",
    defaultScale: "fit",
    customPresets: [],
    presets: [...BUILTIN_MOCKUP_VIEWPORT_PRESETS],
    scaleOptions: [...BUILTIN_MOCKUP_SCALE_OPTIONS],
    source: "default",
  };
}

export function mergeViewportConfig(
  input?: Partial<ResolvedProjectMockupViewports> | null,
  source: "team-yaml" | "default" | "local" = "default",
): ResolvedProjectMockupViewports {
  if (!input) return createDefaultViewportConfig();
  const customPresets = Array.isArray(input.customPresets)
    ? input.customPresets.map((p) => ({
        ...p,
        category: p.category ?? "custom",
        shortLabel:
          p.shortLabel || (p.width === "100%" ? "100%" : `${p.width}px`),
      }))
    : [];

  const byId = new Map<string, MockupViewportPreset>();
  for (const p of BUILTIN_MOCKUP_VIEWPORT_PRESETS) {
    byId.set(p.id, p);
  }
  if (Array.isArray(input.presets)) {
    for (const p of input.presets) {
      if (p && typeof p.id === "string" && p.id.trim()) {
        byId.set(p.id, {
          ...p,
          shortLabel:
            p.shortLabel || (p.width === "100%" ? "100%" : `${p.width}px`),
        });
      }
    }
  }
  for (const p of customPresets) {
    byId.set(p.id, p);
  }

  const rawSelected =
    Array.isArray(input.selected) && input.selected.length > 0
      ? input.selected
      : [...DEFAULT_SELECTED_VIEWPORT_IDS];

  const selected: string[] = [];
  const seen = new Set<string>();
  for (const rawId of rawSelected) {
    const id = canonicalizeViewportPresetId(String(rawId));
    if (!seen.has(id) && byId.has(id)) {
      seen.add(id);
      selected.push(id);
    }
  }
  if (selected.length === 0) {
    selected.push(...DEFAULT_SELECTED_VIEWPORT_IDS);
  }

  const rawDefault = input.defaultPreset
    ? canonicalizeViewportPresetId(input.defaultPreset)
    : selected[0] ?? "desktop-1920";
  const defaultPreset = byId.has(rawDefault)
    ? rawDefault
    : selected[0] ?? "desktop-1920";

  const defaultScale = normalizeScaleOption(input.defaultScale ?? "fit");

  return {
    selected,
    defaultPreset,
    defaultScale,
    customPresets,
    presets: [...byId.values()],
    scaleOptions:
      Array.isArray(input.scaleOptions) && input.scaleOptions.length > 0
        ? input.scaleOptions.map(normalizeScaleOption)
        : [...BUILTIN_MOCKUP_SCALE_OPTIONS],
    source: input.source ?? source,
  };
}

export function getEffectiveDimensions(
  preset: MockupViewportPreset,
  rotated: boolean,
): {
  width: number | "100%";
  height: number | "100%";
  isFluidWidth: boolean;
  isFluidHeight: boolean;
  canRotate: boolean;
} {
  const canRotate =
    typeof preset.width === "number" &&
    typeof preset.height === "number" &&
    preset.width !== preset.height &&
    preset.rotatable !== false;
  if (canRotate && rotated && typeof preset.width === "number" && typeof preset.height === "number") {
    return {
      width: preset.height,
      height: preset.width,
      isFluidWidth: false,
      isFluidHeight: false,
      canRotate: true,
    };
  }
  const h = preset.height ?? "100%";
  return {
    width: preset.width,
    height: h,
    isFluidWidth: preset.width === "100%",
    isFluidHeight: h === "100%",
    canRotate,
  };
}

export interface ComputedViewportScale {
  effectiveScale: number;
  isFit: boolean;
  width: number | "100%";
  height: number | "100%";
  scaledWidthPx: number | null;
  scaledHeightPx: number | null;
}

export function computeEffectiveScale(params: {
  preset: MockupViewportPreset;
  rotated: boolean;
  scale: MockupViewportScale;
  stageWidth: number;
  stageHeight: number;
}): ComputedViewportScale {
  const dims = getEffectiveDimensions(params.preset, params.rotated);
  const availW = Math.max(200, params.stageWidth - 28);
  const availH = Math.max(200, params.stageHeight - 52);

  if (params.scale === "fit" || params.scale === "fit-width") {
    if (typeof dims.width === "number") {
      const ratioW = availW / dims.width;
      const ratioH =
        params.scale === "fit" && typeof dims.height === "number"
          ? availH / dims.height
          : 1;
      const fitScale = Math.min(1, ratioW, ratioH);
      const effectiveScale = clampScaleValue(Math.max(0.15, fitScale));
      return {
        effectiveScale,
        isFit: true,
        width: dims.width,
        height: dims.height,
        scaledWidthPx: Math.round(dims.width * effectiveScale),
        scaledHeightPx:
          typeof dims.height === "number"
            ? Math.round(dims.height * effectiveScale)
            : null,
      };
    }
    return {
      effectiveScale: 1,
      isFit: true,
      width: "100%",
      height: dims.height,
      scaledWidthPx: null,
      scaledHeightPx:
        typeof dims.height === "number" ? Math.round(dims.height) : null,
    };
  }

  const effectiveScale = clampScaleValue(params.scale);
  return {
    effectiveScale,
    isFit: false,
    width: dims.width,
    height: dims.height,
    scaledWidthPx:
      typeof dims.width === "number"
        ? Math.round(dims.width * effectiveScale)
        : null,
    scaledHeightPx:
      typeof dims.height === "number"
        ? Math.round(dims.height * effectiveScale)
        : null,
  };
}

export function formatScaleLabel(
  scale: MockupViewportScale,
  effectiveScale: number,
): string {
  const pct = Math.round(effectiveScale * 100);
  if (scale === "fit") return `Fit · ${pct}%`;
  if (scale === "fit-width") return `Fit W · ${pct}%`;
  return `${pct}%`;
}

export function formatViewportReadout(
  preset: MockupViewportPreset,
  rotated: boolean,
  scale: MockupViewportScale,
  effectiveScale: number,
): string {
  const dims = getEffectiveDimensions(preset, rotated);
  const dimPart =
    typeof dims.width === "number"
      ? typeof dims.height === "number"
        ? `${dims.width}×${dims.height}px`
        : `${dims.width}px`
      : "100%";
  const dprPart =
    preset.devicePixelRatio && preset.devicePixelRatio !== 1
      ? ` @${preset.devicePixelRatio}x`
      : "";
  const orientPart = rotated && dims.canRotate ? " (Landscape)" : "";
  const pct = Math.round(effectiveScale * 100);
  const scalePart =
    scale === "fit"
      ? pct < 100
        ? ` · Fit ${pct}%`
        : " · Fit"
      : scale === "fit-width"
        ? pct < 100
          ? ` · Fit W ${pct}%`
          : " · Fit W"
        : ` · ${pct}%`;
  return `${dimPart}${dprPart} · ${preset.label}${orientPart}${scalePart}`;
}

export function formatViewportChatTag(
  preset: MockupViewportPreset,
  rotated: boolean,
  scale: MockupViewportScale,
  effectiveScale: number,
): string {
  const dims = getEffectiveDimensions(preset, rotated);
  const short = preset.shortLabel || preset.label;
  const dimPart =
    typeof dims.width === "number"
      ? rotated && dims.canRotate && typeof dims.height === "number"
        ? `${dims.width}×${dims.height}`
        : short
      : short;
  const pct = Math.round(effectiveScale * 100);
  return pct !== 100 || scale !== "fit" ? `${dimPart} @ ${pct}%` : dimPart;
}

export function slugifyViewportId(label: string): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || `custom-${Date.now().toString(36)}`;
}

const LOCAL_STORAGE_PREFIX = "agent-studio:mockup-viewports:v1:";

export function loadLocalViewportConfig(
  projectKey: string,
): ResolvedProjectMockupViewports | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(`${LOCAL_STORAGE_PREFIX}${projectKey || "default"}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ResolvedProjectMockupViewports>;
    return mergeViewportConfig(parsed, "local");
  } catch {
    return null;
  }
}

export function saveLocalViewportConfig(
  projectKey: string,
  config: Partial<ResolvedProjectMockupViewports> | null,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = `${LOCAL_STORAGE_PREFIX}${projectKey || "default"}`;
    if (!config) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(
      key,
      JSON.stringify({
        selected: config.selected,
        defaultPreset: config.defaultPreset,
        defaultScale: config.defaultScale,
        customPresets: config.customPresets,
      }),
    );
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}
