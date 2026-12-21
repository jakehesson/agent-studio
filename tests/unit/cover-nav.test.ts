import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type { CoverPane, PrimaryView } from "../../web/src/types.js";

interface CoverTabSpec {
  id: CoverPane;
  label: string;
  subtitle: string;
  icon: string;
  tier1Slot: "primary" | "overflow";
}

interface CoverNavState {
  activePane: CoverPane;
  overflowActive: boolean;
  overflowActiveLabel: string | null;
  moreAriaLabel: string;
  items: Array<CoverTabSpec & { visibleInTier1: boolean; visibleInTier2: boolean; active: boolean }>;
  overflowItems: Array<CoverTabSpec & { active: boolean }>;
}

interface CoverNavModule {
  COVER_TABS: readonly CoverTabSpec[];
  COVER_PRIMARY_PANES: readonly CoverPane[];
  COVER_OVERFLOW_PANES: readonly CoverPane[];
  parseHideMockupsParam(raw: string | null | undefined): boolean;
  normalizeCoverPane(raw: CoverPane | string, hideMockups: boolean): CoverPane;
  coverPaneToPrimaryView(pane: CoverPane, hideMockups: boolean): PrimaryView;
  getVisibleCoverOverflowItems(hideMockups: boolean): CoverTabSpec[];
  isCoverOverflowPane(pane: CoverPane, hideMockups?: boolean): boolean;
  computeCoverNavState(activePane: CoverPane, hideMockups: boolean): CoverNavState;
}

const REPO_ROOT = path.resolve(process.cwd());

function loadCoverNavModule(): CoverNavModule {
  const absPath = path.join(REPO_ROOT, "web/src/state/coverNav.ts");
  const source = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Partial<CoverNavModule> };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, (specifier: string) => {
    throw new Error(`Unexpected runtime import "${specifier}" in coverNav.ts`);
  });
  return mod.exports as CoverNavModule;
}

const coverNav = loadCoverNavModule();

describe("coverNav state & partitioning (S1-178)", () => {
  it("partitions Tier 1 into 4 primary routes (+1 More = 5 slots) and 3 overflow routes", () => {
    assert.deepEqual(coverNav.COVER_PRIMARY_PANES, ["studio", "feed", "board", "usage"]);
    assert.deepEqual(coverNav.COVER_OVERFLOW_PANES, ["team", "mockups", "doctor"]);
    assert.equal(coverNav.COVER_TABS.length, 7);
  });

  it("filters Mockups from overflow items when hideMockups is true", () => {
    const full = coverNav.getVisibleCoverOverflowItems(false).map((i) => i.id);
    const hidden = coverNav.getVisibleCoverOverflowItems(true).map((i) => i.id);
    assert.deepEqual(full, ["team", "mockups", "doctor"]);
    assert.deepEqual(hidden, ["team", "doctor"]);
  });

  it("normalizes cover panes and maps feed -> studio PrimaryView", () => {
    assert.equal(coverNav.normalizeCoverPane("mockups", false), "mockups");
    assert.equal(coverNav.normalizeCoverPane("mockups", true), "studio");
    assert.equal(coverNav.normalizeCoverPane("unknown", false), "studio");
    assert.equal(coverNav.coverPaneToPrimaryView("feed", false), "studio");
    assert.equal(coverNav.coverPaneToPrimaryView("team", false), "team");
    assert.equal(coverNav.coverPaneToPrimaryView("mockups", true), "studio");
  });

  it("clears More overflow state on primary panes (Studio/Feed/Board/Usage)", () => {
    for (const pane of ["studio", "feed", "board", "usage"] as const) {
      const state = coverNav.computeCoverNavState(pane, false);
      assert.equal(state.activePane, pane);
      assert.equal(state.overflowActive, false);
      assert.equal(state.overflowActiveLabel, null);
      assert.equal(state.moreAriaLabel, "More views");
      assert.equal(state.overflowItems.some((item) => item.active), false);
      assert.equal(state.items.filter((item) => item.active).map((i) => i.id).join(","), pane);
    }
  });

  it("sets More overflow indicator & ARIA label when Team/Mockups/Doctor is active", () => {
    const teamState = coverNav.computeCoverNavState("team", false);
    assert.equal(teamState.overflowActive, true);
    assert.equal(teamState.overflowActiveLabel, "Team");
    assert.equal(teamState.moreAriaLabel, "More views, current view: Team");
    assert.equal(teamState.overflowItems.find((i) => i.id === "team")?.active, true);

    const mockupsState = coverNav.computeCoverNavState("mockups", false);
    assert.equal(mockupsState.overflowActive, true);
    assert.equal(mockupsState.overflowActiveLabel, "Mockups");
    assert.equal(mockupsState.moreAriaLabel, "More views, current view: Mockups");

    const doctorState = coverNav.computeCoverNavState("doctor", true);
    assert.equal(doctorState.overflowActive, true);
    assert.equal(doctorState.overflowActiveLabel, "Doctor");
    assert.equal(doctorState.moreAriaLabel, "More views, current view: Doctor");
    assert.equal(doctorState.overflowItems.length, 2);
  });

  it("parses ?hideMockups=1 and ?hideMockups=true query param safely", () => {
    assert.equal(coverNav.parseHideMockupsParam("1"), true);
    assert.equal(coverNav.parseHideMockupsParam("true"), true);
    assert.equal(coverNav.parseHideMockupsParam(" TRUE "), true);
    assert.equal(coverNav.parseHideMockupsParam("0"), false);
    assert.equal(coverNav.parseHideMockupsParam(null), false);
  });

  it("keeps Tier 1 at 4 primary tabs (+1 More) and Tier 2 at 6 tabs when hideMockups=true", () => {
    const state = coverNav.computeCoverNavState("mockups", true);
    assert.equal(state.activePane, "studio");
    assert.equal(state.overflowActive, false);
    assert.equal(state.items.filter((i) => i.visibleInTier1).length, 4);
    assert.equal(state.items.filter((i) => i.visibleInTier2).length, 6);
  });
});
