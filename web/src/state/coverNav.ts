import type { CoverPane, PrimaryView } from "../types.js";
import type { IconName } from "../utils/icons.js";

export interface CoverTabSpec {
  id: CoverPane;
  label: string;
  subtitle: string;
  icon: IconName;
  tier1Slot: "primary" | "overflow";
}

export const COVER_TABS: readonly CoverTabSpec[] = [
  {
    id: "studio",
    label: "Studio",
    subtitle: "Live topology & agent state",
    icon: "studio",
    tier1Slot: "primary",
  },
  {
    id: "feed",
    label: "Feed",
    subtitle: "Message stream & prompts",
    icon: "feed",
    tier1Slot: "primary",
  },
  {
    id: "board",
    label: "Board",
    subtitle: "Agile kanban, bugs & QA",
    icon: "board",
    tier1Slot: "primary",
  },
  {
    id: "usage",
    label: "Usage",
    subtitle: "Tokens, cost & retrospectives",
    icon: "usage",
    tier1Slot: "primary",
  },
  {
    id: "team",
    label: "Team",
    subtitle: "Roster, definitions & routing",
    icon: "team",
    tier1Slot: "overflow",
  },
  {
    id: "mockups",
    label: "Mockups",
    subtitle: "HTML prototypes & feedback",
    icon: "mockups",
    tier1Slot: "overflow",
  },
  {
    id: "doctor",
    label: "Doctor",
    subtitle: "Workspace health & setup",
    icon: "doctor",
    tier1Slot: "overflow",
  },
] as const;

export const COVER_PRIMARY_PANES: readonly CoverPane[] = COVER_TABS
  .filter((t) => t.tier1Slot === "primary")
  .map((t) => t.id);

export const COVER_OVERFLOW_PANES: readonly CoverPane[] = COVER_TABS
  .filter((t) => t.tier1Slot === "overflow")
  .map((t) => t.id);

export function parseHideMockupsParam(raw: string | null | undefined): boolean {
  const norm = String(raw ?? "").trim().toLowerCase();
  return norm === "1" || norm === "true";
}

export function normalizeCoverPane(raw: CoverPane | string, hideMockups: boolean): CoverPane {
  const low = String(raw).toLowerCase();
  if (low === "feed") return "feed";
  if (low === "board") return "board";
  if (low === "usage") return "usage";
  if (low === "team") return "team";
  if (low === "doctor") return "doctor";
  if (low === "mockups" && !hideMockups) return "mockups";
  return "studio";
}

export function coverPaneToPrimaryView(pane: CoverPane, hideMockups: boolean): PrimaryView {
  const norm = normalizeCoverPane(pane, hideMockups);
  return norm === "feed" ? "studio" : norm;
}

export function getVisibleCoverOverflowItems(hideMockups: boolean): CoverTabSpec[] {
  return COVER_TABS.filter(
    (t) => t.tier1Slot === "overflow" && !(hideMockups && t.id === "mockups")
  );
}

export function isCoverOverflowPane(pane: CoverPane, hideMockups = false): boolean {
  const norm = normalizeCoverPane(pane, hideMockups);
  return norm === "team" || norm === "mockups" || norm === "doctor";
}

export interface CoverNavItemState extends CoverTabSpec {
  visibleInTier1: boolean;
  visibleInTier2: boolean;
  active: boolean;
}

export interface CoverNavState {
  activePane: CoverPane;
  overflowActive: boolean;
  overflowActiveLabel: string | null;
  moreAriaLabel: string;
  items: CoverNavItemState[];
  overflowItems: Array<CoverTabSpec & { active: boolean }>;
}

export function computeCoverNavState(
  activePane: CoverPane,
  hideMockups: boolean
): CoverNavState {
  const normalized = normalizeCoverPane(activePane, hideMockups);
  const overflowItems = getVisibleCoverOverflowItems(hideMockups).map((t) => ({
    ...t,
    active: t.id === normalized,
  }));
  const activeOverflow = overflowItems.find((t) => t.active) ?? null;
  const overflowActive = activeOverflow !== null;
  const overflowActiveLabel = activeOverflow?.label ?? null;
  const moreAriaLabel = overflowActiveLabel
    ? `More views, current view: ${overflowActiveLabel}`
    : "More views";

  const items: CoverNavItemState[] = COVER_TABS.map((t) => {
    const hiddenByMockupFlag = hideMockups && t.id === "mockups";
    return {
      ...t,
      visibleInTier1: t.tier1Slot === "primary",
      visibleInTier2: !hiddenByMockupFlag,
      active: t.id === normalized,
    };
  });

  return {
    activePane: normalized,
    overflowActive,
    overflowActiveLabel,
    moreAriaLabel,
    items,
    overflowItems,
  };
}
