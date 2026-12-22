import { z } from "zod";
import { SafeSlugSchema } from "./primitives.js";

export const ViewportCategorySchema = z.enum([
  "mobile",
  "foldable",
  "tablet",
  "handheld",
  "desktop",
  "custom",
]);
export type ViewportCategory = z.infer<typeof ViewportCategorySchema>;

export const ViewportWidthSchema = z.union([
  z.literal("100%"),
  z.number().int().min(200).max(7680),
]);
export type ViewportWidth = z.infer<typeof ViewportWidthSchema>;

export const ViewportHeightSchema = z.union([
  z.literal("100%"),
  z.number().int().min(200).max(4320),
]);
export type ViewportHeight = z.infer<typeof ViewportHeightSchema>;

export const MockupViewportPresetSchema = z.object({
  id: SafeSlugSchema,
  label: z.string().trim().min(1).max(80),
  shortLabel: z.string().trim().min(1).max(24).optional(),
  category: ViewportCategorySchema.default("custom"),
  width: ViewportWidthSchema,
  height: ViewportHeightSchema.optional(),
  foldCrease: z.boolean().optional(),
  devicePixelRatio: z.number().min(1).max(4).optional(),
  rotatable: z.boolean().optional(),
});
export type MockupViewportPreset = z.infer<typeof MockupViewportPresetSchema>;

export const MockupViewportScaleSchema = z.union([
  z.literal("fit"),
  z.literal("fit-width"),
  z.number().min(0.1).max(3),
]);
export type MockupViewportScale = z.infer<typeof MockupViewportScaleSchema>;

export const ProjectMockupViewportsSchema = z
  .object({
    selected: z.array(SafeSlugSchema).max(24).optional(),
    defaultPreset: SafeSlugSchema.optional(),
    defaultScale: MockupViewportScaleSchema.optional(),
    customPresets: z.array(MockupViewportPresetSchema).max(24).optional(),
  })
  .passthrough();
export type ProjectMockupViewports = z.infer<typeof ProjectMockupViewportsSchema>;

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

export function canonicalizeViewportPresetId(id: string): string {
  const clean = id.trim();
  return LEGACY_VIEWPORT_ALIASES[clean] ?? clean;
}

export interface ResolvedProjectMockupViewports {
  selected: string[];
  defaultPreset: string;
  defaultScale: MockupViewportScale;
  customPresets: MockupViewportPreset[];
  presets: MockupViewportPreset[];
  scaleOptions: MockupViewportScale[];
  source: "team-yaml" | "default";
}

export function resolveProjectMockupViewports(
  config?: ProjectMockupViewports | null,
  source: "team-yaml" | "default" = config ? "team-yaml" : "default",
): ResolvedProjectMockupViewports {
  const customPresets = (config?.customPresets ?? []).map((p) => ({
    ...p,
    category: p.category ?? "custom",
    shortLabel:
      p.shortLabel ??
      (p.width === "100%" ? "100%" : `${p.width}px`),
  }));

  const byId = new Map<string, MockupViewportPreset>();
  for (const preset of BUILTIN_MOCKUP_VIEWPORT_PRESETS) {
    byId.set(preset.id, preset);
  }
  for (const preset of customPresets) {
    byId.set(preset.id, preset);
  }

  const rawSelected =
    config?.selected && config.selected.length > 0
      ? config.selected
      : [...DEFAULT_SELECTED_VIEWPORT_IDS];

  const selected: string[] = [];
  const seen = new Set<string>();
  for (const rawId of rawSelected) {
    const id = canonicalizeViewportPresetId(rawId);
    if (!seen.has(id) && byId.has(id)) {
      seen.add(id);
      selected.push(id);
    }
  }
  if (selected.length === 0) {
    selected.push(...DEFAULT_SELECTED_VIEWPORT_IDS);
  }

  const rawDefault = config?.defaultPreset
    ? canonicalizeViewportPresetId(config.defaultPreset)
    : selected[0] ?? "desktop-1920";
  const defaultPreset = byId.has(rawDefault)
    ? rawDefault
    : selected[0] ?? "desktop-1920";

  const defaultScale: MockupViewportScale =
    config?.defaultScale ?? "fit";

  return {
    selected,
    defaultPreset,
    defaultScale,
    customPresets,
    presets: [...byId.values()],
    scaleOptions: [...BUILTIN_MOCKUP_SCALE_OPTIONS],
    source,
  };
}
