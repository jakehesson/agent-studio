import { COMPANION_CATALOG, type TeamManifest } from "../schema/team.js";

export interface ResolvedManagedMcpCompanions {
  addMcpServers: Record<string, Record<string, unknown>>;
  addLegacyServers: Record<string, Record<string, unknown>>;
  removeMcpServerCandidates: Record<string, unknown[]>;
  removeLegacyServerCandidates: Record<string, unknown[]>;
}

function dedupeCandidates(candidates: unknown[]): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const cand of candidates) {
    const key = JSON.stringify(cand);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cand);
    }
  }
  return out;
}

/**
 * Resolves Agent-Studio-managed MCP companion server entries and candidate
 * removable shapes purely from Layer 0 (`COMPANION_CATALOG`) and Layer 2
 * (`manifest.architecture.companions`).
 *
 * Guarantees zero `_managedBy` schema pollution in `.mcp.json` / `.vscode/mcp.json`
 * and 0 bytes emitted when all MCP companions are disabled or omitted.
 */
export function resolveManagedMcpCompanions(
  manifest?: Pick<TeamManifest, "architecture"> | null,
  includeCopilotTools = false,
): ResolvedManagedMcpCompanions {
  const addMcpServers: Record<string, Record<string, unknown>> = {};
  const addLegacyServers: Record<string, Record<string, unknown>> = {};
  const removeMcpServerCandidates: Record<string, unknown[]> = {};
  const removeLegacyServerCandidates: Record<string, unknown[]> = {};

  const configured = manifest?.architecture?.companions;

  for (const entry of COMPANION_CATALOG) {
    if (entry.kind !== "mcp") continue;

    const serverKey = entry.mcpServerKey ?? entry.id;
    const cfg = configured?.[entry.id];
    const defaultCommand = entry.defaultCommand ?? entry.id;
    const defaultArgs = [...(entry.defaultArgs ?? [])];

    if (cfg?.enabled === true) {
      const command = cfg.command ?? defaultCommand;
      const args = cfg.args ? [...cfg.args] : [...defaultArgs];
      addMcpServers[serverKey] = {
        type: "stdio",
        command,
        args,
        ...(includeCopilotTools ? { tools: ["*"] } : {}),
      };
      addLegacyServers[serverKey] = {
        type: "stdio",
        command,
        args,
      };
      continue;
    }

    const defaultBase: Record<string, unknown> = {
      type: "stdio",
      command: defaultCommand,
      args: defaultArgs,
    };
    const defaultWithTools: Record<string, unknown> = {
      ...defaultBase,
      tools: ["*"],
    };

    const mcpCandidates: unknown[] = [defaultBase, defaultWithTools];
    const legacyCandidates: unknown[] = [defaultBase];

    if (cfg?.command !== undefined || cfg?.args !== undefined) {
      const customBase: Record<string, unknown> = {
        type: "stdio",
        command: cfg.command ?? defaultCommand,
        args: cfg.args ? [...cfg.args] : [...defaultArgs],
      };
      const customWithTools: Record<string, unknown> = {
        ...customBase,
        tools: ["*"],
      };
      mcpCandidates.push(customBase, customWithTools);
      legacyCandidates.push(customBase);
    }

    removeMcpServerCandidates[serverKey] = dedupeCandidates(mcpCandidates);
    removeLegacyServerCandidates[serverKey] = dedupeCandidates(legacyCandidates);
  }

  return {
    addMcpServers,
    addLegacyServers,
    removeMcpServerCandidates,
    removeLegacyServerCandidates,
  };
}

/**
 * Returns default Agent-Studio-managed candidate shapes for all catalog MCP
 * companions so `uninstall` can surgically unmerge them without touching
 * custom user-authored servers of the same name.
 */
export function getAllCatalogMcpRemoveCandidates(): {
  removeMcpServerCandidates: Record<string, unknown[]>;
  removeLegacyServerCandidates: Record<string, unknown[]>;
} {
  const resolved = resolveManagedMcpCompanions(null, false);
  return {
    removeMcpServerCandidates: resolved.removeMcpServerCandidates,
    removeLegacyServerCandidates: resolved.removeLegacyServerCandidates,
  };
}
