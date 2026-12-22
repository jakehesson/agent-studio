import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import {
  BUILTIN_MOCKUP_SCALE_OPTIONS,
  BUILTIN_MOCKUP_VIEWPORT_PRESETS,
  DEFAULT_SELECTED_VIEWPORT_IDS,
  ProjectMockupViewportsSchema,
  canonicalizeViewportPresetId,
  resolveProjectMockupViewports,
} from "../../src/schema/mockup-viewports.js";
import { parseTeamYaml, serializeTeamYaml } from "../../src/schema/team.js";

function loadWebMockupViewports(): Record<string, (...args: unknown[]) => unknown> {
  const absPath = path.join(process.cwd(), "web/src/utils/mockupViewports.ts");
  const source = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, () => ({}));
  return mod.exports;
}

describe("mockup viewports schema & team.yaml persistence", () => {
  it("provides a healthy built-in catalog across mobile, foldable, tablet, handheld, and desktop", () => {
    assert.ok(BUILTIN_MOCKUP_VIEWPORT_PRESETS.length >= 22);
    const categories = new Set(BUILTIN_MOCKUP_VIEWPORT_PRESETS.map((p) => p.category));
    assert.equal(categories.has("mobile"), true);
    assert.equal(categories.has("foldable"), true);
    assert.equal(categories.has("tablet"), true);
    assert.equal(categories.has("handheld"), true);
    assert.equal(categories.has("desktop"), true);
    assert.ok(BUILTIN_MOCKUP_VIEWPORT_PRESETS.some((p) => p.id === "steam-deck"));
    assert.equal(BUILTIN_MOCKUP_SCALE_OPTIONS.includes("fit"), true);
    assert.equal(BUILTIN_MOCKUP_SCALE_OPTIONS.includes(1), true);
  });

  it("canonicalizes legacy preset aliases and resolves project defaults cleanly", () => {
    assert.equal(canonicalizeViewportPresetId("cover"), "z-fold-7-cover");
    assert.equal(canonicalizeViewportPresetId("open"), "z-fold-7-open");
    assert.equal(canonicalizeViewportPresetId("desktop"), "desktop-fluid");

    const resolved = resolveProjectMockupViewports({
      selected: ["cover", "open", "desktop-1440", "kiosk-1080"],
      defaultPreset: "open",
      defaultScale: 0.75,
      customPresets: [
        {
          id: "kiosk-1080",
          label: "Kiosk 1080p",
          category: "custom",
          width: 1080,
          height: 1920,
        },
      ],
    });

    assert.deepEqual(resolved.selected, [
      "z-fold-7-cover",
      "z-fold-7-open",
      "desktop-1440",
      "kiosk-1080",
    ]);
    assert.equal(resolved.defaultPreset, "z-fold-7-open");
    assert.equal(resolved.defaultScale, 0.75);
    assert.equal(resolved.source, "team-yaml");
    assert.ok(resolved.presets.some((p) => p.id === "kiosk-1080"));
  });

  it("falls back to 1080p desktop when no viewports are configured or selected", () => {
    const resolved = resolveProjectMockupViewports(undefined);
    assert.deepEqual(resolved.selected, ["desktop-1920"]);
    assert.deepEqual(resolved.selected, [...DEFAULT_SELECTED_VIEWPORT_IDS]);
    assert.equal(resolved.defaultPreset, "desktop-1920");
    assert.equal(resolved.defaultScale, "fit");
    assert.equal(resolved.source, "default");
  });

  it("round-trips project.mockupViewports cleanly through team.yaml", () => {
    const parsed = parseTeamYaml(`
schemaVersion: 1
project:
  id: demo-app
  title: Demo App
  mockupsDirs:
    - docs/mockups
  mockupViewports:
    selected:
      - iphone-16-pro
      - z-fold-7-open
      - desktop-1440
    defaultPreset: iphone-16-pro
    defaultScale: 0.85
    customPresets:
      - id: pos-terminal
        label: POS Terminal
        category: custom
        width: 1024
        height: 600
roster:
  - id: orchestrator
    name: Orchestrator
    roleType: orchestrator
    boardRole: orchestrator
    promptFile: agents/orchestrator.md
`);
    assert.equal(parsed.project.mockupViewports?.defaultPreset, "iphone-16-pro");
    assert.equal(parsed.project.mockupViewports?.defaultScale, 0.85);
    assert.equal(parsed.project.mockupViewports?.customPresets?.[0]?.id, "pos-terminal");

    const yamlOut = serializeTeamYaml(parsed);
    const reparsed = parseTeamYaml(yamlOut);
    assert.deepEqual(reparsed.project.mockupViewports, parsed.project.mockupViewports);
  });

  it("rejects out-of-range scales and invalid widths", () => {
    assert.throws(() =>
      ProjectMockupViewportsSchema.parse({ defaultScale: 5 })
    );
    assert.throws(() =>
      ProjectMockupViewportsSchema.parse({
        customPresets: [{ id: "tiny", label: "Tiny", width: 50 }],
      })
    );
  });
});

describe("web mockupViewports scale & rotation helpers", () => {
  const webVp = loadWebMockupViewports();

  it("computes Fit (contain) vs Fit W (width) accurately for fixed-dimension devices", () => {
    const computeEffectiveScale = webVp.computeEffectiveScale as (params: {
      preset: Record<string, unknown>;
      rotated: boolean;
      scale: "fit" | "fit-width" | number;
      stageWidth: number;
      stageHeight: number;
    }) => {
      effectiveScale: number;
      isFit: boolean;
      scaledWidthPx: number | null;
      scaledHeightPx: number | null;
    };

    // Wide 1920x1080 constrained by width (availW = 960, availH = 648 -> ratioW = 0.5, ratioH = 0.6)
    const desktopFit = computeEffectiveScale({
      preset: {
        id: "desktop-1920",
        label: "Full HD 1080p",
        category: "desktop",
        width: 1920,
        height: 1080,
      },
      rotated: false,
      scale: "fit",
      stageWidth: 988,
      stageHeight: 700,
    });
    assert.equal(desktopFit.isFit, true);
    assert.equal(desktopFit.effectiveScale, 0.5);
    assert.equal(desktopFit.scaledWidthPx, 960);
    assert.equal(desktopFit.scaledHeightPx, 540);

    // Tall phone (400x1000) in a 652px-tall stage: "fit" scales to 0.6 (height-constrained),
    // while "fit-width" stays at 1.0 (width-constrained)
    const phoneContain = computeEffectiveScale({
      preset: {
        id: "tall-phone",
        label: "Tall Phone",
        category: "mobile",
        width: 400,
        height: 1000,
      },
      rotated: false,
      scale: "fit",
      stageWidth: 800,
      stageHeight: 652, // availH = 600 -> 600 / 1000 = 0.6
    });
    assert.equal(phoneContain.effectiveScale, 0.6);
    assert.equal(phoneContain.scaledWidthPx, 240);
    assert.equal(phoneContain.scaledHeightPx, 600);

    const phoneFitW = computeEffectiveScale({
      preset: {
        id: "tall-phone",
        label: "Tall Phone",
        category: "mobile",
        width: 400,
        height: 1000,
      },
      rotated: false,
      scale: "fit-width",
      stageWidth: 800,
      stageHeight: 652,
    });
    assert.equal(phoneFitW.effectiveScale, 1);
    assert.equal(phoneFitW.scaledWidthPx, 400);
    assert.equal(phoneFitW.scaledHeightPx, 1000);
  });

  it("applies custom numeric scaling and portrait/landscape rotation", () => {
    const computeEffectiveScale = webVp.computeEffectiveScale as (params: {
      preset: Record<string, unknown>;
      rotated: boolean;
      scale: "fit" | number;
      stageWidth: number;
      stageHeight: number;
    }) => {
      effectiveScale: number;
      width: number | "100%";
      height: number | "100%";
      scaledWidthPx: number | null;
      scaledHeightPx: number | null;
    };

    const res = computeEffectiveScale({
      preset: {
        id: "iphone-16-pro",
        label: "iPhone 16 Pro",
        category: "mobile",
        width: 402,
        height: 874,
        rotatable: true,
      },
      rotated: true,
      scale: 0.75,
      stageWidth: 1000,
      stageHeight: 800,
    });

    assert.equal(res.width, 874);
    assert.equal(res.height, 402);
    assert.equal(res.effectiveScale, 0.75);
    assert.equal(res.scaledWidthPx, Math.round(874 * 0.75));
    assert.equal(res.scaledHeightPx, Math.round(402 * 0.75));
  });
});
