import type { BoardItem, BoardState } from "../schema/board.js";
import {
  isBoardColumnGroup,
  type BoardColumnEntry,
  type BoardColumnPreset,
  type BoardLeafColumn,
  type TeamManifest,
} from "../schema/team.js";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return value;
}

function cloneEntry(entry: BoardColumnEntry): BoardColumnEntry {
  if (isBoardColumnGroup(entry)) {
    return {
      ...entry,
      children: entry.children.map((leaf) => ({
        ...leaf,
        states: [...leaf.states],
      })),
    };
  }
  return {
    ...entry,
    states: [...entry.states],
  };
}

function clonePreset(preset: BoardColumnPreset): BoardColumnPreset {
  return {
    ...preset,
    columns: preset.columns.map(cloneEntry),
  };
}

/**
 * Immutable built-in visual board column presets.
 * Built-in IDs ("grouped", "classic") are never shadowed by custom presets.
 */
export const BUILTIN_BOARD_COLUMN_PRESETS: readonly BoardColumnPreset[] =
  deepFreeze<BoardColumnPreset[]>([
    {
      id: "grouped",
      label: "Grouped",
      description:
        "Backlog & Ready grouped together, In Progress (Plan / Dev / Test), and Done.",
      showBacklogByDefault: true,
      columns: [
        {
          id: "backlog",
          label: "Backlog",
          dot: "backlog",
          states: ["backlog", "ready"],
        },
        {
          id: "in-progress",
          label: "In Progress",
          children: [
            {
              id: "plan",
              label: "Plan",
              dot: "design",
              states: ["design"],
            },
            {
              id: "dev",
              label: "Dev",
              dot: "dev",
              states: ["dev"],
            },
            {
              id: "test",
              label: "Test",
              dot: "test",
              states: ["test"],
            },
          ],
        },
        {
          id: "done",
          label: "Done",
          dot: "done",
          states: ["done"],
        },
      ],
    },
    {
      id: "classic",
      label: "Classic 7-Col",
      description: "All 7 canonical engine states as individual columns.",
      showBacklogByDefault: false,
      columns: [
        { id: "backlog", label: "Backlog", dot: "backlog", states: ["backlog"] },
        { id: "ready", label: "Ready", dot: "ready", states: ["ready"] },
        { id: "design", label: "Design", dot: "design", states: ["design"] },
        { id: "dev", label: "Dev", dot: "dev", states: ["dev"] },
        { id: "test", label: "Test", dot: "test", states: ["test"] },
        { id: "blocked", label: "Blocked", dot: "blocked", states: ["blocked"] },
        { id: "done", label: "Done", dot: "done", states: ["done"] },
      ],
    },
  ]);

/** Flatten a 1-level grouped or flat column preset into leaf columns in display order. */
export function flattenPresetLeaves(
  preset: BoardColumnPreset,
): BoardLeafColumn[] {
  const leaves: BoardLeafColumn[] = [];
  for (const entry of preset.columns) {
    if (isBoardColumnGroup(entry)) {
      leaves.push(...entry.children);
    } else {
      leaves.push(entry);
    }
  }
  return leaves;
}

const BUILTIN_PRESET_IDS = new Set(
  BUILTIN_BOARD_COLUMN_PRESETS.map((p) => p.id.toLowerCase()),
);
const warnedShadowPresetIds = new Set<string>();

/**
 * Resolve available column presets: immutable built-ins ("grouped", "classic") first,
 * followed by any custom presets with distinct IDs from `.agent-team/team.yaml`.
 */
export function resolveBoardColumnPresets(
  manifest?: TeamManifest | null,
): BoardColumnPreset[] {
  const out = BUILTIN_BOARD_COLUMN_PRESETS.map(clonePreset);
  const seen = new Set(out.map((p) => p.id.trim().toLowerCase()));

  const customPresets = manifest?.workflow.boardColumns?.presets ?? [];
  for (const custom of customPresets) {
    const normId = custom.id.trim().toLowerCase();
    if (!normId || seen.has(normId)) {
      if (
        normId &&
        BUILTIN_PRESET_IDS.has(normId) &&
        !warnedShadowPresetIds.has(normId)
      ) {
        warnedShadowPresetIds.add(normId);
        console.warn(
          `[board-columns] Custom preset "${custom.id}" cannot shadow built-in preset "${normId}"; ignoring.`,
        );
      }
      continue;
    }
    seen.add(normId);
    out.push(clonePreset(custom));
  }

  return out;
}

/** Resolve the default column preset ID for a team manifest (defaults to "grouped"). */
export function resolveDefaultColumnPresetId(
  manifest?: TeamManifest | null,
): string {
  const presets = resolveBoardColumnPresets(manifest);
  const requested = manifest?.workflow.boardColumns?.defaultPreset?.trim();
  if (requested) {
    const exact = presets.find((p) => p.id === requested);
    if (exact) return exact.id;
    const ci = presets.find(
      (p) => p.id.toLowerCase() === requested.toLowerCase(),
    );
    if (ci) return ci.id;
  }
  return "grouped";
}

/**
 * Map a board item to a leaf column ID within the active preset.
 * Guarantees zero vanished items even when `blocked` or other states are unmapped.
 */
export function resolveItemColumnId(
  item: Pick<BoardItem, "state" | "blocked_from">,
  preset: BoardColumnPreset,
): string {
  const leaves = flattenPresetLeaves(preset);
  if (leaves.length === 0) {
    return "backlog";
  }

  const stateToLeafId = new Map<BoardState, string>();
  for (const leaf of leaves) {
    for (const state of leaf.states) {
      if (!stateToLeafId.has(state)) {
        stateToLeafId.set(state, leaf.id);
      }
    }
  }

  if (item.state !== "blocked") {
    const direct = stateToLeafId.get(item.state);
    if (direct) {
      return direct;
    }
  } else {
    const blockedCol = stateToLeafId.get("blocked");
    if (blockedCol) {
      return blockedCol;
    }
    if (item.blocked_from && item.blocked_from !== "blocked") {
      const fromCol = stateToLeafId.get(item.blocked_from);
      if (fromCol) {
        return fromCol;
      }
    }
    return (
      stateToLeafId.get("ready") ??
      stateToLeafId.get("dev") ??
      stateToLeafId.get("backlog") ??
      leaves[0]!.id
    );
  }

  return item.state === "done"
    ? leaves[leaves.length - 1]!.id
    : leaves[0]!.id;
}
