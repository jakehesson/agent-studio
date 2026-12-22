import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MockupControlsConfigSchema } from "../../src/schema/mockup-controls.js";
import { readMockupControls, writeMockupControls } from "../../src/server/mockups.js";

describe("mockup controls schema & controls.json persistence", () => {
  it("validates segmented, select, toggle, range, hints, and badge controls", () => {
    const parsed = MockupControlsConfigSchema.parse({
      schemaVersion: 1,
      title: "Quick Access Redesign",
      hints: ["Keys: Q/E tabs · M mute"],
      badge: { label: "Architecture Gate", tone: "warn" },
      controls: [
        {
          id: "layout",
          label: "Layout",
          type: "segmented",
          options: [
            { value: "compact", label: "Layout A: Compact Blade" },
            { value: "split", label: "Layout B: Split Dock" },
          ],
          default: "compact",
          attr: "data-layout",
        },
        {
          id: "theme",
          label: "Theme",
          type: "select",
          options: [
            { value: "silver", label: "Authentic 2005 Silver" },
            { value: "oled", label: "Dark OLED" },
          ],
          default: "silver",
        },
        {
          id: "audit-hud",
          label: "Audit HUD",
          type: "toggle",
          default: false,
        },
        {
          id: "battery",
          label: "Battery",
          type: "range",
          min: 0,
          max: 100,
          step: 5,
          unit: "%",
          default: 88,
          cssVar: "--battery-pct",
        },
      ],
    });

    assert.equal(parsed.controls.length, 4);
    assert.equal(parsed.badge?.tone, "warn");
  });

  it("rejects duplicate control ids, invalid defaults, and bad range bounds", () => {
    assert.throws(() =>
      MockupControlsConfigSchema.parse({
        controls: [
          { id: "dup", label: "A", type: "toggle", default: false },
          { id: "dup", label: "B", type: "toggle", default: true },
        ],
      })
    );
    assert.throws(() =>
      MockupControlsConfigSchema.parse({
        controls: [
          {
            id: "layout",
            label: "Layout",
            type: "segmented",
            options: [
              { value: "a", label: "A" },
              { value: "b", label: "B" },
            ],
            default: "missing",
          },
        ],
      })
    );
    assert.throws(() =>
      MockupControlsConfigSchema.parse({
        controls: [
          {
            id: "pct",
            label: "Pct",
            type: "range",
            min: 50,
            max: 10,
            default: 20,
          },
        ],
      })
    );
  });

  it("writes, reads, and clears controls.json atomically inside mockup directory", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "as-mockup-ctrl-"));
    try {
      assert.equal(await readMockupControls(tmpDir), null);

      const cfg = MockupControlsConfigSchema.parse({
        controls: [
          {
            id: "dock",
            label: "Dock",
            type: "segmented",
            options: [
              { value: "left", label: "Left" },
              { value: "right", label: "Right" },
            ],
            default: "right",
          },
          {
            id: "hud",
            label: "Audit HUD",
            type: "toggle",
            default: true,
          },
        ],
      });

      const writeRes = await writeMockupControls(tmpDir, cfg);
      assert.equal(writeRes.cleared, false);

      const loaded = await readMockupControls(tmpDir);
      assert.deepEqual(loaded, cfg);

      const clearRes = await writeMockupControls(tmpDir, null);
      assert.equal(clearRes.cleared, true);
      assert.equal(await readMockupControls(tmpDir), null);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
