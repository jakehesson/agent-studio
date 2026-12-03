import fs from "node:fs/promises";
import path from "node:path";
import { resolveProject } from "../../board/index.js";
import {
  CONTEXT_POOL_INVALIDATE_MODES,
  poolGet,
  poolInvalidate,
  poolList,
  poolPack,
  poolPrune,
  poolPut,
  poolStats,
  type ContextPoolInvalidateMode,
} from "../../context-pool/index.js";
import {
  CONTEXT_POOL_ENTRY_KINDS,
  ContextPoolEntryKindSchema,
  type ContextPoolEntryKind,
} from "../../schema/context-pool.js";

interface ParsedFlags {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgv(argv: string[]): ParsedFlags {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eqIdx = raw.indexOf("=");
      let key: string;
      let value: string | boolean;
      if (eqIdx >= 0) {
        key = raw.slice(0, eqIdx);
        value = raw.slice(eqIdx + 1);
      } else {
        key = raw;
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i++;
        } else {
          value = true;
        }
      }
      const existing = flags[key];
      if (existing === undefined) {
        flags[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(String(value));
      } else {
        flags[key] = [String(existing), String(value)];
      }
    } else if (token === "-h") {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function flagStr(
  flags: ParsedFlags["flags"],
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const v = flags[name];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length > 0) return v[v.length - 1];
  }
  return undefined;
}

function flagBool(flags: ParsedFlags["flags"], ...names: string[]): boolean {
  for (const name of names) {
    const v = flags[name];
    if (v === true || v === "true" || v === "1") return true;
  }
  return false;
}

function flagList(
  flags: ParsedFlags["flags"],
  ...names: string[]
): string[] | undefined {
  const out: string[] = [];
  for (const name of names) {
    const v = flags[name];
    if (typeof v === "string") {
      out.push(...v.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (Array.isArray(v)) {
      for (const entry of v) {
        out.push(...entry.split(",").map((s) => s.trim()).filter(Boolean));
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function flagInt(
  flags: ParsedFlags["flags"],
  ...names: string[]
): number | undefined {
  const raw = flagStr(flags, ...names);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new Error(`Invalid integer value "${raw}".`);
  }
  return parsed;
}

function printContextPoolHelp(): void {
  process.stdout.write(
    [
      "Usage: agent-studio context-pool <subcommand> [options]",
      "",
      "Subcommands:",
      "  stats [--project <id|dir>] [--json]",
      "  list [--kind <k>] [--tags a,b] [--sprint S1] [--item S1-106] [--prefix src/] [--include-stale] [--limit 50] [--project <id|dir>] [--json]",
      "  get <key> [--project <id|dir>] [--json]",
      "  put --key <k> --kind <kind> --title <t> (--summary <s> | --summary-file <path>) [--files a,b] [--tags x,y] [--sprint S1] [--item S1-106] [--ttl <sec>] [--source-tokens <n>] [--project <id|dir>] [--json]",
      "  pack [--keys k1,k2] [--kinds k1,k2] [--tags a,b] [--sprint S1] [--item S1-106] [--prefix src/] [--max-tokens 4096] [--no-track-hit] [--project <id|dir>] [--json]",
      "  invalidate (<key> | --mode key|path|sprint|item|stale|all [--key k] [--prefix p] [--sprint s] [--item id]) [--project <id|dir>] [--json]",
      "  prune [--project <id|dir>] [--json]",
      "",
      `Kinds: ${CONTEXT_POOL_ENTRY_KINDS.join(", ")}`,
      "",
    ].join("\n"),
  );
}

export async function runContextPoolCli(args: string[]): Promise<void> {
  const { positionals, flags } = parseArgv(args);
  const op = positionals[0];

  if (!op || op === "help" || flagBool(flags, "help")) {
    printContextPoolHelp();
    return;
  }

  const project = resolveProject(flagStr(flags, "project"), undefined, {
    allowDefaultFallback: false,
    requireBoard: false,
  });
  const asJson = flagBool(flags, "json");

  switch (op) {
    case "stats": {
      const res = await poolStats(project.root, project.id);
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        const hitPct = Math.round(res.hitRate * 100);
        process.stdout.write(
          [
            `Context Pool (${res.projectId}) — ${res.poolPath}`,
            `Entries: ${res.counts.fresh} fresh, ${res.counts.stale} stale, ${res.counts.expired} expired (${res.counts.total}/${res.maxEntries} total)`,
            `Stats: puts=${res.stats.puts} hits=${res.stats.hits} misses=${res.stats.misses} hitRate=${hitPct}% invalidations=${res.stats.staleInvalidations} packBuilds=${res.stats.packBuilds} savedTokens=${res.stats.estimatedTokensSaved}`,
            "",
          ].join("\n"),
        );
      }
      return;
    }

    case "list": {
      const rawKind = flagStr(flags, "kind");
      const kind = rawKind
        ? ContextPoolEntryKindSchema.parse(rawKind)
        : undefined;
      const rawKinds = flagList(flags, "kinds");
      const kinds = rawKinds?.map((k) => ContextPoolEntryKindSchema.parse(k));
      const res = await poolList(project.root, project.id, {
        kind,
        kinds,
        tags: flagList(flags, "tags"),
        sprint: flagStr(flags, "sprint"),
        itemId: flagStr(flags, "item", "itemId"),
        pathPrefix: flagStr(flags, "prefix", "path-prefix", "pathPrefix"),
        includeStale: flagBool(flags, "include-stale", "includeStale"),
        limit: flagInt(flags, "limit") ?? 50,
      });
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else if (res.entries.length === 0) {
        process.stdout.write("No matching context pool entries.\n");
      } else {
        const lines = res.entries.map(
          (e) =>
            `[${e.freshness}] (${e.kind}) ${e.key} — ${e.title} (${e.tokenEstimate} tok, hits=${e.hitCount})`,
        );
        process.stdout.write(lines.join("\n") + "\n");
      }
      return;
    }

    case "get": {
      const key = positionals[1] ?? flagStr(flags, "key");
      if (!key) {
        throw new Error(
          "Usage: agent-studio context-pool get <key> [--project <id|dir>] [--json]",
        );
      }
      const res = await poolGet(project.root, project.id, key);
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else if (!res.hit || !res.entry) {
        process.stdout.write(
          `MISS (${res.status}): ${key}${res.reason ? ` — ${res.reason}` : ""}\n`,
        );
      } else {
        process.stdout.write(
          [
            `HIT [${res.entry.kind}] ${res.entry.key} — ${res.entry.title}`,
            `Tokens: ${res.entry.tokenEstimate} (saved/hit: ${res.savedTokensPerHit ?? 0})`,
            "",
            res.entry.summary,
            "",
          ].join("\n"),
        );
      }
      return;
    }

    case "put": {
      const key = flagStr(flags, "key") ?? positionals[1];
      const rawKind = flagStr(flags, "kind");
      const title = flagStr(flags, "title");
      const summaryFile = flagStr(flags, "summary-file", "summaryFile");
      let summary = flagStr(flags, "summary");
      if (summaryFile) {
        summary = await fs.readFile(path.resolve(process.cwd(), summaryFile), "utf8");
      }
      if (!key || !rawKind || !title || !summary) {
        throw new Error(
          "Usage: agent-studio context-pool put --key <k> --kind <kind> --title <t> (--summary <s> | --summary-file <path>)",
        );
      }
      const kind = ContextPoolEntryKindSchema.parse(rawKind);
      const res = await poolPut(project.root, project.id, {
        key,
        kind,
        title,
        summary,
        files: flagList(flags, "files"),
        tags: flagList(flags, "tags"),
        sprint: flagStr(flags, "sprint"),
        itemId: flagStr(flags, "item", "itemId"),
        ttlSeconds: flagInt(flags, "ttl", "ttl-seconds", "ttlSeconds"),
        sourceTokensEstimate: flagInt(
          flags,
          "source-tokens",
          "sourceTokens",
          "sourceTokensEstimate",
        ),
        createdBy: {
          agentId: flagStr(flags, "actor", "agent-id", "agentId") ?? "cli",
          ...(flagStr(flags, "role") ? { role: flagStr(flags, "role") } : {}),
        },
      });
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        process.stdout.write(
          `${res.replaced ? "Updated" : "Stored"} ${res.entry.key} (${res.entry.kind}, ${res.entry.tokenEstimate} tok, files=${res.entry.files.length})\n`,
        );
      }
      return;
    }

    case "pack": {
      const rawKinds = flagList(flags, "kinds", "kind");
      const kinds: ContextPoolEntryKind[] | undefined = rawKinds?.map((k) =>
        ContextPoolEntryKindSchema.parse(k),
      );
      const noTrackHit = flagBool(flags, "no-track-hit", "noTrackHit");
      const rawTrackHit = flags["track-hit"] ?? flags.trackHit;
      const trackHit = noTrackHit
        ? false
        : rawTrackHit === "false" || rawTrackHit === "0" || rawTrackHit === false
          ? false
          : true;

      const rawTagMatch = flagStr(flags, "tag-match", "tagMatch");
      const tagMatch =
        rawTagMatch === "all" || rawTagMatch === "any" ? rawTagMatch : undefined;

      const res = await poolPack(project.root, project.id, {
        keys: flagList(flags, "keys"),
        kinds,
        tags: flagList(flags, "tags"),
        tagMatch,
        sprint: flagStr(flags, "sprint"),
        itemId: flagStr(flags, "item", "itemId"),
        pathPrefix: flagStr(flags, "prefix", "path-prefix", "pathPrefix"),
        maxTokens: flagInt(flags, "max-tokens", "maxTokens"),
        trackHit,
      });
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        process.stdout.write(res.packMarkdown + "\n");
      }
      return;
    }

    case "invalidate": {
      const positionalKey = positionals[1];
      const flagKey = flagStr(flags, "key");
      const key = flagKey ?? positionalKey;
      const rawMode = flagStr(flags, "mode");
      const mode: ContextPoolInvalidateMode = rawMode
        ? (CONTEXT_POOL_INVALIDATE_MODES.includes(
            rawMode as ContextPoolInvalidateMode,
          )
            ? (rawMode as ContextPoolInvalidateMode)
            : (() => {
                throw new Error(
                  `Invalid mode "${rawMode}". Expected one of: ${CONTEXT_POOL_INVALIDATE_MODES.join(", ")}.`,
                );
              })())
        : key
          ? "key"
          : (() => {
              throw new Error(
                "Usage: agent-studio context-pool invalidate (<key> | --mode key|path|sprint|item|stale|all [...])",
              );
            })();

      const res = await poolInvalidate(project.root, project.id, {
        mode,
        key,
        pathPrefix: flagStr(flags, "prefix", "path-prefix", "pathPrefix"),
        sprint: flagStr(flags, "sprint"),
        itemId: flagStr(flags, "item", "itemId"),
      });
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Invalidated ${res.removedCount} entries (mode=${res.mode}, remaining=${res.remainingCount})\n`,
        );
      }
      return;
    }

    case "prune": {
      const res = await poolPrune(project.root, project.id);
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Pruned ${res.removedCount} stale/expired entries (remaining=${res.remainingCount})\n`,
        );
      }
      return;
    }

    default:
      throw new Error(`Unknown context-pool subcommand: ${op}`);
  }
}
