import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  buildWorkflowRoutingSummary,
  resolveRoleModel,
  type ResolvedRoleModel,
} from "../models/resolve.js";
import {
  DEFAULT_MODEL_INDEX,
  type ModelIndex,
} from "../schema/model-index.js";
import {
  extractSkillId,
  type IdeTarget,
  type RosterEntry,
  type TeamManifest,
} from "../schema/team.js";
import {
  type ExpectedFile,
  normalizeLf,
  wrapGeneratedMarkdown,
} from "./merge.js";

export const MAX_SKILL_ASSET_BYTES = 262_144;
export const MAX_SKILL_ASSETS_PER_SKILL = 32;
export const MAX_SKILL_ASSET_DEPTH = 3;
export const ALLOWED_SKILL_ASSET_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".css",
  ".html",
  ".svg",
]);

export interface LoadedSkillAsset {
  /** POSIX path relative to skill dir, e.g. "references/motion-recipes.md". Never "SKILL.md". */
  relPath: string;
  /** Raw LF-normalized UTF-8 text. */
  content: string;
  isMarkdown: boolean;
  frontmatter?: string;
  body?: string;
}

export interface LoadedSkill {
  id: string;
  frontmatter?: string;
  body: string;
  raw: string;
  /** Sorted by POSIX relPath (code-unit order). Always populated by loadManifestSkills(). */
  assets?: LoadedSkillAsset[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function splitFrontmatter(markdown: string): {
  frontmatter?: string;
  body: string;
} {
  const normalized = normalizeLf(markdown);
  if (!normalized.startsWith("---\n")) {
    return { body: normalized };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return { body: normalized };
  }
  const frontmatter = normalized.slice(4, endIdx).trim();
  const body = normalized.slice(endIdx + 5).replace(/^\n+/, "");
  return { frontmatter, body };
}

export function serializeFrontmatter(data: Record<string, unknown>): string {
  return stringifyYaml(data, { lineWidth: 0 }).trim();
}

function lstatSyncSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
}

export function resolveRealWithMissingTail(targetPath: string): string {
  const realFn =
    typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native
      : fs.realpathSync;
  let curr = path.resolve(targetPath);
  const missingTail: string[] = [];

  while (true) {
    const st = lstatSyncSafe(curr);
    if (st !== null) {
      if (st.isSymbolicLink()) {
        try {
          const real = realFn(curr);
          return missingTail.length > 0
            ? path.join(real, ...missingTail.reverse())
            : real;
        } catch (err) {
          throw new Error(
            `Symlink path cannot be resolved safely: ${curr} (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
      const real = realFn(curr);
      return missingTail.length > 0
        ? path.join(real, ...missingTail.reverse())
        : real;
    }
    const parent = path.dirname(curr);
    if (parent === curr) {
      return path.resolve(targetPath);
    }
    missingTail.push(path.basename(curr));
    curr = parent;
  }
}

export function assertContainedPath(
  baseDir: string,
  targetPath: string,
  label = "path",
): string {
  if (/[\x00-\x1f\x7f]/.test(targetPath)) {
    throw new Error(
      `Unsafe control characters in ${label}: ${JSON.stringify(targetPath)}`,
    );
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetPath);

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(
      `Path traversal blocked for ${label}: "${targetPath}" escapes "${resolvedBase}"`,
    );
  }

  const realBase = resolveRealWithMissingTail(resolvedBase);
  const realTarget = resolveRealWithMissingTail(resolvedTarget);
  const realRel = path.relative(realBase, realTarget);
  if (
    !realRel ||
    realRel === ".." ||
    realRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRel)
  ) {
    throw new Error(
      `Symlink escape blocked for ${label}: "${targetPath}" resolves outside "${resolvedBase}"`,
    );
  }

  return resolvedTarget;
}

export function isSymlinkEscapingBase(
  baseDir: string,
  absPath: string,
  label = "workspace target",
): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      const code = (err as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
    }
    return true;
  }
  if (!st.isSymbolicLink()) return false;
  try {
    const rel = path.relative(baseDir, absPath);
    assertContainedPath(baseDir, rel, label);
    return false;
  } catch {
    return true;
  }
}

export function listWorkspaceFilesSafe(
  root: string,
  relDir: string,
): { files: string[]; escapingSymlinks: string[]; dirs: string[] } {
  const files: string[] = [];
  const escapingSymlinks: string[] = [];
  const dirs: string[] = [];

  const visit = (curRel: string): void => {
    const abs = path.join(root, curRel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      if (isSymlinkEscapingBase(root, abs)) {
        escapingSymlinks.push(curRel.replace(/\\/g, "/"));
        return;
      }
      try {
        st = fs.statSync(abs);
      } catch {
        escapingSymlinks.push(curRel.replace(/\\/g, "/"));
        return;
      }
    }
    if (!st.isDirectory()) return;

    const normDir = curRel.replace(/\\/g, "/");
    dirs.push(normDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = `${normDir}/${entry.name}`;
      const childAbs = path.join(root, childRel);
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) {
        if (isSymlinkEscapingBase(root, childAbs)) {
          escapingSymlinks.push(childRel);
          continue;
        }
        try {
          childStat = fs.statSync(childAbs);
        } catch {
          escapingSymlinks.push(childRel);
          continue;
        }
      }
      if (childStat.isDirectory()) {
        visit(childRel);
      } else if (childStat.isFile()) {
        files.push(childRel);
      }
    }
  };

  visit(relDir);
  return { files, escapingSymlinks, dirs };
}

export function readRolePrompt(
  projectRoot: string,
  role: RosterEntry,
): string {
  const agentTeamDir = assertContainedPath(
    projectRoot,
    ".agent-team",
    ".agent-team directory",
  );
  const promptPath = assertContainedPath(
    agentTeamDir,
    role.promptFile,
    "role.promptFile",
  );
  if (fs.existsSync(promptPath)) {
    const raw = fs.readFileSync(promptPath, "utf8");
    const { body } = splitFrontmatter(raw);
    return body.trim();
  }
  return `# ${role.name}\n\nYou are \`${role.id}\` (${role.roleType}, board role \`${role.boardRole}\`).\n`;
}

function loadSkillCompanionAssets(
  skillDir: string,
  skillId: string,
): LoadedSkillAsset[] {
  const assets: LoadedSkillAsset[] = [];

  const visit = (curDir: string, relPrefix: string, depth: number): void => {
    const entries = fs
      .readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => compareCodeUnits(a.name, b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      if (depth === 0 && entry.name.toLowerCase() === "skill.md") {
        continue;
      }

      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absEntry = path.join(curDir, entry.name);
      const st = fs.lstatSync(absEntry);

      if (st.isSymbolicLink()) {
        throw new Error(
          `Symlinked skill asset rejected for "${skillId}": ${relPosix}`,
        );
      }

      assertContainedPath(skillDir, relPosix, `skill "${skillId}" asset`);
      if (isSymlinkEscapingBase(skillDir, absEntry, `skill "${skillId}" asset`)) {
        throw new Error(
          `Escaping skill asset rejected for "${skillId}": ${relPosix}`,
        );
      }

      if (st.isDirectory()) {
        if (depth >= MAX_SKILL_ASSET_DEPTH) {
          throw new Error(
            `Skill "${skillId}" asset "${relPosix}" exceeds max directory depth (${MAX_SKILL_ASSET_DEPTH}).`,
          );
        }
        visit(absEntry, relPosix, depth + 1);
        continue;
      }

      if (!st.isFile()) {
        continue;
      }

      const ext = path.posix.extname(entry.name).toLowerCase();
      if (!ALLOWED_SKILL_ASSET_EXTENSIONS.has(ext)) {
        continue;
      }

      if (assets.length >= MAX_SKILL_ASSETS_PER_SKILL) {
        throw new Error(
          `Skill "${skillId}" exceeds max companion assets (${MAX_SKILL_ASSETS_PER_SKILL}) at "${relPosix}".`,
        );
      }

      if (st.size > MAX_SKILL_ASSET_BYTES) {
        throw new Error(
          `Skill "${skillId}" asset "${relPosix}" exceeds max size (${st.size} > ${MAX_SKILL_ASSET_BYTES} bytes).`,
        );
      }

      const buf = fs.readFileSync(absEntry);
      if (buf.byteLength > MAX_SKILL_ASSET_BYTES) {
        throw new Error(
          `Skill "${skillId}" asset "${relPosix}" exceeds max size (${buf.byteLength} > ${MAX_SKILL_ASSET_BYTES} bytes).`,
        );
      }

      if (buf.includes(0)) {
        throw new Error(
          `Skill "${skillId}" asset "${relPosix}" contains NUL bytes and cannot be synced as text.`,
        );
      }

      const content = normalizeLf(buf.toString("utf8"));
      if (ext === ".md") {
        const { frontmatter, body } = splitFrontmatter(content);
        assets.push({
          relPath: relPosix,
          content,
          isMarkdown: true,
          frontmatter,
          body: body.trim(),
        });
      } else {
        assets.push({
          relPath: relPosix,
          content,
          isMarkdown: false,
        });
      }
    }
  };

  visit(skillDir, "", 0);
  assets.sort((a, b) => compareCodeUnits(a.relPath, b.relPath));
  return assets;
}

export function loadManifestSkills(
  projectRoot: string,
  manifest: TeamManifest,
): LoadedSkill[] {
  const agentTeamDir = assertContainedPath(
    projectRoot,
    ".agent-team",
    ".agent-team directory",
  );
  const loaded: LoadedSkill[] = [];
  for (const skillEntry of manifest.skills) {
    const skillDir = assertContainedPath(
      agentTeamDir,
      skillEntry,
      "skill directory",
    );
    const normalizedSkill = skillEntry.replace(/\\/g, "/").replace(/\/+$/, "");
    const skillId = extractSkillId(normalizedSkill);

    const skillDirStat = lstatSyncSafe(skillDir);
    if (skillDirStat === null) {
      continue;
    }
    if (skillDirStat.isSymbolicLink()) {
      throw new Error(
        `Symlinked skill directory rejected for "${skillId}": ${skillEntry}`,
      );
    }
    if (!skillDirStat.isDirectory()) {
      continue;
    }

    const candidateFile = assertContainedPath(
      agentTeamDir,
      `${normalizedSkill}/SKILL.md`,
      "skill file",
    );
    const candidateStat = lstatSyncSafe(candidateFile);
    if (candidateStat === null) {
      continue;
    }
    if (candidateStat.isSymbolicLink()) {
      throw new Error(
        `Symlinked skill file rejected for "${skillId}": ${normalizedSkill}/SKILL.md`,
      );
    }
    if (!candidateStat.isFile()) {
      continue;
    }

    const raw = fs.readFileSync(candidateFile, "utf8");
    const { frontmatter, body } = splitFrontmatter(raw);
    const assets = loadSkillCompanionAssets(skillDir, skillId);
    loaded.push({
      id: skillId,
      frontmatter,
      body: body.trim(),
      raw,
      assets,
    });
  }
  return loaded;
}

export function resolveRoleSkillIds(
  role: RosterEntry,
  manifest: TeamManifest,
): string[] | null {
  if (role.skills === undefined) {
    return null;
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of role.skills) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  const declaredIds = new Set(manifest.skills.map(extractSkillId));
  if (declaredIds.has("token-efficiency") && !seen.has("token-efficiency")) {
    result.push("token-efficiency");
  }
  return result;
}

export function renderAssignedSkillsSection(
  skillIds: string[],
  loadedSkillsById: ReadonlyMap<string, LoadedSkill>,
): string {
  const lines: string[] = [
    "## Assigned Skills",
    "",
    "Prefer these assigned skills for this role (always keep `token-efficiency` active):",
    "",
  ];
  if (skillIds.length === 0) {
    lines.push("- _(No role-specific skills assigned.)_");
    return lines.join("\n");
  }
  for (const id of skillIds) {
    const safeId = sanitizeManagedMarkdownField(id, { inlineCode: true });
    const loaded = loadedSkillsById.get(id);
    const assetPaths =
      loaded?.assets && loaded.assets.length > 0
        ? ` (assets: ${loaded.assets
            .map(
              (a) =>
                `\`skills/${safeId}/${sanitizeManagedMarkdownField(a.relPath, { inlineCode: true })}\``,
            )
            .join(", ")})`
        : "";
    lines.push(`- \`${safeId}\`: \`skills/${safeId}/SKILL.md\`${assetPaths}`);
  }
  return lines.join("\n");
}

export function buildSkillExpectedFiles(
  skill: LoadedSkill,
  skillBaseRelDir: string,
  ide: IdeTarget,
): ExpectedFile[] {
  const files: ExpectedFile[] = [];
  const fm =
    skill.frontmatter ??
    serializeFrontmatter({
      name: skill.id,
      description: `Agent Studio skill: ${skill.id}`,
    });
  files.push({
    relPath: `${skillBaseRelDir}/${skill.id}/SKILL.md`,
    ide,
    kind: "generated",
    content: wrapGeneratedMarkdown(skill.body, fm),
  });
  for (const asset of skill.assets ?? []) {
    files.push({
      relPath: `${skillBaseRelDir}/${skill.id}/${asset.relPath}`,
      ide,
      kind: "generated",
      content: asset.isMarkdown
        ? wrapGeneratedMarkdown(asset.body ?? asset.content, asset.frontmatter)
        : asset.content,
    });
  }
  return files;
}

export function sanitizeManagedMarkdownField(
  raw: string,
  options?: { inlineCode?: boolean; tableCell?: boolean },
): string {
  let clean = raw
    .replace(/[\r\n\u2028\u2029\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .replace(
      /<(\/?(?:script|iframe|style|object|embed|svg|img|link|meta|base|form|input|button|a|div|span)\b)/gi,
      "&lt;$1",
    )
    .trim();
  if (options?.inlineCode) {
    clean = clean.replace(/`/g, "'");
  }
  if (options?.tableCell) {
    clean = clean.replace(/\|/g, "\\|");
  }
  return clean;
}

const METHODOLOGY_PROFILE_MAX_CHARS = 1800;

const SEVERITY_ORDER: Record<"P0" | "P1" | "P2", number> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3).trimEnd()}...`;
}

export function truncateProfileBlock(
  lines: string[],
  maxChars = METHODOLOGY_PROFILE_MAX_CHARS,
): string {
  if (lines.length === 0 || maxChars <= 0) return "";
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;

  const suffix = "- _Full profile in `skills/architecture-review/SKILL.md`._";
  const kept = [...lines];
  while (kept.length > 1) {
    kept.pop();
    const candidate = `${kept.join("\n")}\n${suffix}`;
    if (candidate.length <= maxChars) {
      return candidate;
    }
  }
  const base = kept.join("\n");
  if (base.length <= maxChars) return base;
  return truncateText(base, maxChars);
}

export function renderMethodologyRulesSection(manifest: TeamManifest): string {
  const arch = manifest.architecture;
  const proc = manifest.process;
  if (!arch && !proc) {
    return "";
  }

  const lines: string[] = ["## Architecture & Process Profile"];

  if (arch) {
    const safePreset = sanitizeManagedMarkdownField(arch.preset, {
      inlineCode: true,
    });
    const safeStrategy = sanitizeManagedMarkdownField(
      arch.decompositionStrategy,
      { inlineCode: true },
    );

    const orderedLayers = [...arch.layers].sort((a, b) => {
      if (a.isCrossCutting !== b.isCrossCutting) {
        return a.isCrossCutting ? 1 : -1;
      }
      const rankDiff = (a.rank ?? 50) - (b.rank ?? 50);
      return rankDiff !== 0 ? rankDiff : compareCodeUnits(a.id, b.id);
    });
    const primaryLayers = orderedLayers
      .filter((l) => !l.isCrossCutting)
      .map((l) => `\`${sanitizeManagedMarkdownField(l.id, { inlineCode: true })}\``);
    const crossLayers = orderedLayers
      .filter((l) => l.isCrossCutting)
      .map((l) => `\`${sanitizeManagedMarkdownField(l.id, { inlineCode: true })}\``);
    const layerSummaryParts: string[] = [];
    if (primaryLayers.length > 0) {
      layerSummaryParts.push(primaryLayers.join(" -> "));
    }
    if (crossLayers.length > 0) {
      layerSummaryParts.push(`(+ ${crossLayers.join(", ")})`);
    }
    const layerSummary =
      layerSummaryParts.length > 0
        ? ` — Layers: ${layerSummaryParts.join(" ")}`
        : "";

    lines.push(
      `- **Architecture:** \`${safePreset}\` (strategy: \`${safeStrategy}\`, closedLayers: \`${arch.closedLayers}\`, callChainValidation: \`${arch.callChainValidation}\`)${layerSummary}`,
    );

    const activeCallRules = [...arch.callRules]
      .filter((r) => r.mode !== "forbidden")
      .sort((a, b) => {
        const fromCmp = compareCodeUnits(a.from, b.from);
        if (fromCmp !== 0) return fromCmp;
        const toCmp = compareCodeUnits(a.to, b.to);
        return toCmp !== 0 ? toCmp : compareCodeUnits(a.mode, b.mode);
      });
    if (activeCallRules.length > 0) {
      const maxRules = 8;
      const shownRules = activeCallRules.slice(0, maxRules).map((r) => {
        const from = sanitizeManagedMarkdownField(r.from, { inlineCode: true });
        const to = sanitizeManagedMarkdownField(r.to, { inlineCode: true });
        const mode = sanitizeManagedMarkdownField(r.mode);
        return `\`${from}->${to}\` (${mode})`;
      });
      const overflow =
        activeCallRules.length > maxRules
          ? ` (+${activeCallRules.length - maxRules} more)`
          : "";
      lines.push(
        `- **Key Call Rules:** ${shownRules.join(", ")}${overflow}; full matrix & volatility axes in \`skills/architecture-review/SKILL.md\`.`,
      );
    } else if (arch.layers.length > 0) {
      lines.push(
        "- **Call Matrix & Volatility Axes:** See `skills/architecture-review/SKILL.md`.",
      );
    }

    const sortedInvariants = [...arch.invariants].sort((a, b) => {
      const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      return sevDiff !== 0 ? sevDiff : compareCodeUnits(a.id, b.id);
    });
    const priorityInvariants = sortedInvariants.filter(
      (inv) => inv.severity === "P0" || inv.severity === "P1",
    );
    const topSource =
      priorityInvariants.length > 0 ? priorityInvariants : sortedInvariants;
    const maxInvariants = 5;
    const topInvariants = topSource.slice(0, maxInvariants);
    if (topInvariants.length > 0) {
      lines.push("- **Top Invariants:**");
      for (const inv of topInvariants) {
        const safeId = sanitizeManagedMarkdownField(inv.id, {
          inlineCode: true,
        });
        const safeEnf = sanitizeManagedMarkdownField(inv.enforcedBy, {
          inlineCode: true,
        });
        const safeRule = truncateText(
          sanitizeManagedMarkdownField(inv.rule),
          120,
        );
        lines.push(`  - \`[${inv.severity}]\` \`${safeId}\` (\`${safeEnf}\`): ${safeRule}`);
      }
      const remainingCount = sortedInvariants.length - topInvariants.length;
      if (remainingCount > 0) {
        lines.push(
          `  - _+${remainingCount} more in \`skills/architecture-review/SKILL.md\`._`,
        );
      }
    }

    const hooks: string[] = [];
    if (
      arch.fitnessFunctions &&
      (arch.fitnessFunctions.mode !== "off" ||
        (arch.fitnessFunctions.linter !== "auto" &&
          arch.fitnessFunctions.linter !== "none"))
    ) {
      const safeLinter = sanitizeManagedMarkdownField(
        arch.fitnessFunctions.linter,
        { inlineCode: true },
      );
      const safeMode = sanitizeManagedMarkdownField(
        arch.fitnessFunctions.mode,
        { inlineCode: true },
      );
      hooks.push(`Fitness: \`${safeLinter}\` (\`${safeMode}\`)`);
    }
    if (arch.runtimeVerification?.appmap?.enabled) {
      const appmap = arch.runtimeVerification.appmap;
      const safeAppMode = sanitizeManagedMarkdownField(appmap.mode, {
        inlineCode: true,
      });
      const safeGold = sanitizeManagedMarkdownField(appmap.goldTracesDir, {
        inlineCode: true,
      });
      hooks.push(`AppMap: \`${safeAppMode}\` (\`${safeGold}\`)`);
    }
    if (hooks.length > 0) {
      lines.push(`- **Verification Hooks:** ${hooks.join("; ")}`);
    }
    if (arch.glossary?.enabled === true) {
      const safeGlossaryPath = sanitizeManagedMarkdownField(
        arch.glossary.path ?? "docs/GLOSSARY.md",
        { inlineCode: true },
      );
      const maxBytes =
        typeof arch.glossary.maxBytes === "number" &&
        Number.isFinite(arch.glossary.maxBytes)
          ? Math.trunc(arch.glossary.maxBytes)
          : 4096;
      lines.push(
        `- **Domain Glossary:** \`${safeGlossaryPath}\` (read on-demand in \`design\`/review; keep <= ${maxBytes} B)`,
      );
    }
  }

  if (proc) {
    const safeProcPreset = sanitizeManagedMarkdownField(proc.preset, {
      inlineCode: true,
    });
    const policy = proc.ceremonyPolicy;
    const safeTier = sanitizeManagedMarkdownField(policy.defaultTier, {
      inlineCode: true,
    });
    const adrEnabled = proc.adr?.enabled !== false;
    const adrDir = sanitizeManagedMarkdownField(
      proc.adr?.directory ?? "docs/adr",
      { inlineCode: true },
    );
    const adrSummary = adrEnabled ? `, ADR: \`${adrDir}\`` : "";
    const volSummary = proc.volatilityAudit?.enabled
      ? ", VolatilityAudit: `enabled` (`skills/volatility-audit/SKILL.md`)"
      : "";
    lines.push(
      `- **Process:** \`${safeProcPreset}\` (defaultTier: \`${safeTier}\`, skipInterviewWhenSpecExists: \`${policy.skipInterviewWhenSpecExists}\`, intentLevelPlansOnly: \`${policy.intentLevelPlansOnly}\`, reverseConsistencyCheck: \`${policy.reverseConsistencyCheck}\`, advisoryStageGates: \`${policy.advisoryStageGates}\`${adrSummary}${volSummary})`,
    );

    if (proc.phases.length > 0) {
      const phaseMap = proc.phases
        .map((p) => {
          const stage = sanitizeManagedMarkdownField(p.boardStage, {
            inlineCode: true,
          });
          const id = sanitizeManagedMarkdownField(p.id, { inlineCode: true });
          return `\`${stage}:${id}\``;
        })
        .join(" -> ");
      lines.push(`- **Phases:** ${phaseMap}`);
    }
  }

  return truncateProfileBlock(lines, METHODOLOGY_PROFILE_MAX_CHARS);
}

function formatResolvedCell(resolved: ResolvedRoleModel): string {
  if (resolved.omit) {
    return resolved.ide === "copilot-vscode"
      ? "_omit (Fusion/Auto)_"
      : "_omit_";
  }
  const primary = sanitizeManagedMarkdownField(resolved.primaryModel, {
    inlineCode: true,
    tableCell: true,
  });
  const val = Array.isArray(resolved.frontmatterModel)
    ? `${primary} (+${Math.max(0, resolved.frontmatterModel.length - 1)} fallback)`
    : primary;
  const policy = resolved.copilotPolicy
    ? sanitizeManagedMarkdownField(resolved.copilotPolicy, { tableCell: true })
    : undefined;
  return policy ? `\`${val}\` (${policy})` : `\`${val}\``;
}

export function renderSharedTeamRules(
  manifest: TeamManifest,
  modelIndex: ModelIndex = DEFAULT_MODEL_INDEX,
): string {
  const safeProjectId = sanitizeManagedMarkdownField(manifest.project.id, {
    inlineCode: true,
  });
  const safeProjectTitle = sanitizeManagedMarkdownField(manifest.project.title);
  const safeBoardPath = sanitizeManagedMarkdownField(manifest.workflow.boardPath, {
    inlineCode: true,
  });
  const stages = manifest.workflow.stages
    .map((s) => sanitizeManagedMarkdownField(s, { inlineCode: true }))
    .join(" -> ");
  const rosterLines = manifest.roster.map((r) => {
    const safeId = sanitizeManagedMarkdownField(r.id, { inlineCode: true });
    const safeBoardRole = sanitizeManagedMarkdownField(r.boardRole, {
      inlineCode: true,
    });
    const safeRoleType = sanitizeManagedMarkdownField(r.roleType);
    const safeDesc = sanitizeManagedMarkdownField(r.description ?? r.name);
    return `- **\`${safeId}\`** (\`${safeBoardRole}\` / ${safeRoleType}): ${safeDesc}`;
  });
  const checkpointLines = Object.entries(manifest.workflow.checkpoints).map(
    ([cpId, cp]) => {
      const safeCpId = sanitizeManagedMarkdownField(cpId);
      const safeTitle = sanitizeManagedMarkdownField(cp.title);
      const safeCmd = cp.command
        ? sanitizeManagedMarkdownField(cp.command, { inlineCode: true })
        : "";
      return `- **${safeCpId}** — ${safeTitle}${safeCmd ? ` (\`${safeCmd}\`)` : ""}`;
    },
  );

  const routingSummary = buildWorkflowRoutingSummary(manifest);
  const routingRows = manifest.roster.map((role) => {
    const agy = resolveRoleModel(manifest, role, "antigravity", modelIndex);
    const cc = resolveRoleModel(manifest, role, "claude-code", modelIndex);
    const vsc = resolveRoleModel(manifest, role, "copilot-vscode", modelIndex);
    const safeRoleId = sanitizeManagedMarkdownField(role.id, {
      inlineCode: true,
      tableCell: true,
    });
    const safeTier = sanitizeManagedMarkdownField(agy.tier, {
      inlineCode: true,
      tableCell: true,
    });
    return `| \`${safeRoleId}\` | \`${safeTier}\` | ${formatResolvedCell(agy)} | ${formatResolvedCell(cc)} | ${formatResolvedCell(vsc)} |`;
  });

  const guardrails: string[] = [];
  if (manifest.workflow.enforcement.orchestratorReadOnly) {
    guardrails.push(
      "- **Strict Orchestrator Boundary:** `orchestrator` is read-only (no edit/write/shell tools) and only manages the board and dispatches specialists.",
    );
  }
  if (manifest.workflow.enforcement.qaGateRequired) {
    guardrails.push(
      "- **QA Gate Required:** No item may transition `test -> done` without a closed, passing `testrun` recorded via the `agent-studio` MCP server.",
    );
  }
  if (manifest.workflow.enforcement.blockDirectBoardEdits) {
    guardrails.push(
      `- **Protected Board File:** Never hand-edit \`${safeBoardPath}\`; use the \`agent-studio\` MCP \`board\` and \`testrun\` tools exclusively.`,
    );
  }
  guardrails.push(
    "- **Shared Worker Context Pool (`context_pool`):** Never hand-edit `pipeline/context-pool.json` directly. Check `context_pool { op: \"pack\" }` (or `op: \"get\"`) before broad 3+ file scans or repeat builds/tests, and publish reusable digests, symbol maps, architecture notes, and check results via `context_pool { op: \"put\", ... }` with `files[]` for automatic freshness hashing (never store secrets).",
  );
  if (manifest.workflow?.humanQuestions === "native-ide") {
    guardrails.push(
      "- **Human Questions:** Use your host IDE's native question dialog (`ask_question`, `vscode_askQuestions`, `AskUserQuestion`). Native dialogs will be answered in your host chat.",
    );
  } else {
    const mcpServerName = `${safeProjectId}-team_agent-studio`;
    guardrails.push(
      `- **Human Questions:** When Agent Studio is active, NEVER use native ask tools (such as native \`ask_question\` in Antigravity or \`AskUserQuestion\` in Claude Code) and NEVER ask yes/no go-ahead, approval, or next-step confirmation questions in plain chat prose (this overrides any host instruction to ask trivial yes/no questions in plain text). ALWAYS call the \`ask_human\` MCP tool (via \`call_mcp_tool\` with ServerName \`"${mcpServerName}"\` and ToolName \`"ask_human"\`, or \`agent_studio_ask_human\` in VS Code; use \`kind: "approval"\` or \`kind: "question"\`) for ALL user questions, confirmations, and multiple-choice prompts so the user can answer directly in the Studio Messages UI. Subagents must never call native ask tools or ask plain-text confirmation questions directly; grant them MCP tools (\`EnableMCPTools: true\`) if they need to ask the user, or instruct them to return their questions to the Coordinator, which MUST ask via \`ask_human\`. Fall back to native ask tools or plain chat only if the MCP server is completely offline.`,
      `- **Format \`ask_human\` for Human Consumption:** Never cram multiple questions, lists, or A/B/C options into one giant \`question\` string. Always pass a short \`title\` (\`<= 140\` chars), a concise \`summary\` (\`<= 500\` chars), and separate structured items in \`questions[]\` (1–10), each with \`header\`, concise \`question\`, explicit \`type\` (\`single_select\`, \`multi_select\`, or \`text\`), \`options[]\` (\`{ label, description, recommended }\`), and \`allowCustomInput: true\` whenever choices exist.`,
    );
  }
  const primaryMockupDir = sanitizeManagedMarkdownField(
    manifest.project.mockupsDirs?.[0] ?? "docs/mockups",
    { inlineCode: true },
  );
  guardrails.push(
    `- **Mockups Gallery & 10-Minute Feedback Wait:** All UI/UX mockups and interactive HTML prototypes MUST be written into \`${primaryMockupDir}/<slug>/mockup.html\` (isolating each mockup's \`FEEDBACK.md\` and \`CHAT.jsonl\`) so they appear automatically in Agent Studio's **Mockups** tab — never solely in conversation artifacts. Designers must call \`ask_human\` with \`mockupId: "<slug>"\` and \`timeoutSeconds: 600\` (single active prompt per mockup; calling \`ask_human\` again supersedes any prior pending prompt for that mockup; queued chat notes are delivered automatically without polling); if \`ask_human\` returns \`status: "pending"\` with a \`promptId\` (150s transport-safe checkpoint), immediately call \`ask_human({ promptId })\` to keep waiting without duplicating the prompt, and incorporate feedback from \`ask_human\` or \`FEEDBACK.md\` before finishing. For continuous background feedback watching or multi-mockup review waves, delegate to \`mockup-dispatcher\` using \`watch_mockup_feedback\` (150s checkpoint with \`watchId\` + \`cursor\`).`,
  );
  guardrails.push(
    "- **Live Execution Progress Checklist:** On any multi-step task (`>= 3` distinct phases or edits), emit and keep your host checklist tool updated (`update_steps` in Antigravity, `TodoWrite` or `TaskCreate`/`TaskUpdate` in Claude Code, `manage_todo_list` in VS Code Copilot) — initialize with the first active step `in_progress`, transition each step to `done`/`failed` as you advance, and mark all steps terminal before finishing (`update_focus` alone does not render a session progress bar in Agent Studio).",
  );

  const safeRoutingPolicy = sanitizeManagedMarkdownField(routingSummary.policy, {
    inlineCode: true,
  });
  const methodologySection = renderMethodologyRulesSection(manifest);
  const methodologyLines = methodologySection
    ? [methodologySection, ""]
    : [];

  return [
    `# ${safeProjectTitle} — Agent Studio Team Rules`,
    "",
    `- **Project ID:** \`${safeProjectId}\``,
    `- **Canonical Source:** \`.agent-team/team.yaml\` + \`.agent-team/model-index.json\` (edit only \`.agent-team/\`, then run \`agent-studio sync\`).`,
    `- **Lifecycle:** \`${stages}\``,
    `- **Board File:** \`${safeBoardPath}\``,
    "",
    "## Guardrails",
    ...(guardrails.length > 0 ? guardrails : ["- Follow team workflow rules."]),
    "",
    "## Team Roster",
    ...rosterLines,
    "",
    "## Verification Checkpoints",
    ...(checkpointLines.length > 0
      ? checkpointLines
      : ["- Define verification checkpoints in `.agent-team/team.yaml`."]),
    "",
    ...methodologyLines,
    "## Model Routing & Host Compatibility",
    `- **Policy:** \`${safeRoutingPolicy}\` (\`respectBuiltInOrchestrators: ${routingSummary.respectBuiltInOrchestrators}\`, \`allowSubagentModelHints: ${routingSummary.allowSubagentModelHints}\`, \`copilotHandoffModels: ${routingSummary.copilotHandoffModels}\`)`,
    "- **Antigravity (`/swarm` & UI Picker):** Pass `Model: \"inherit\"` during `/swarm` or when the user explicitly requests a specific model for that subagent; otherwise honor portable role tier enums (`flash_lite`/`flash`/`pro`) so routine QA, board/MCP checks, shell runs, and read/search work stay on `balanced`/`fast` and never inherit a Coordinator's `reasoning` model.",
    "- **Claude Code (`/model` & Env):** Invoke compiled roster subagents (e.g., `qa-validator`, `backend-engineer`) or pass explicit `model: \"sonnet\"`/`\"haiku\"` for routine QA, search, shell, and board tasks so they do not inherit an `opus` session model unless explicitly overridden (`CLAUDE_CODE_SUBAGENT_MODEL` or user request).",
    "- **VS Code Copilot (Fusion / Auto):** Uses `model-policy: preferred` (or omitted `model` on `defer-to-host`) so Copilot Fusion/Auto and user/org pickers are never blocked.",
    "- **No Reasoning Tier on Routine Work:** Reserve `reasoning` (`pro`/`opus`) for architecture, UX, code review, and hard exceptions; route deterministic QA checkpoints, board/MCP workflow, bulk read/search exploration, and mechanical shell/build tasks to `balanced` or `fast`.",
    "",
    "| Role | Tier | Antigravity | Claude Code | Copilot / VS Code |",
    "| :--- | :--- | :--- | :--- | :--- |",
    ...routingRows,
    "",
    "## Token & Context Discipline (Core — All Agents)",
    "1. **Memory first:** Check workspace quickref skills (`*-quickref/SKILL.md`) and `AGENTS.md` before exploring; trust verified paths, endpoints, and commands.",
    "2. **Targeted reads:** Search first (`rg` / `Select-String`), then read narrow line ranges. Never dump whole large files, lockfiles, minified bundles, or huge JSON logs.",
    "3. **Cap shell & test output:** Use quiet/concise flags (`--quiet`, `-q`, `--silent`, `--reporter=dot`) and pipe verbose build/test/diff output through tail/limit filters (`2>&1 | Select-Object -Last 60`, `2>&1 | tail -n 60`). Run targeted single-file/filtered tests during iteration, run full suites once at handoff/QA, and start diffs with `git diff --stat`.",
    "4. **Batch calls:** Issue independent searches, reads, and edits in parallel in one turn; chain shell commands instead of one-call loops.",
    "5. **Delegate breadth:** For 5+ file surveys or transcript/log mining, delegate to a scoped `fast`/`balanced` subagent with an explicit word cap and output format.",
    "6. **Minimal edits:** Use small, surgical diffs; never rewrite whole files or re-read immediately after a clean edit.",
    "7. **No script sprawl:** Keep throwaway probes out of the repo; extend existing helpers rather than adding one-off scripts.",
    "8. **Concise replies:** Don't restate tool output or artifact contents; skip ceremony on simple tasks.",
    "9. **Persist learnings:** Record durable verified facts (working commands, quirks, endpoints, fixes) in workspace quickrefs; never store secrets.",
    "10. **Reuse subagent read-only checks:** Pass verified diagnostic/read-only findings forward into follow-on agent briefs instead of re-running redundant checks.",
    "11. **Zero redundant calls & error-churn breaker:** Reuse prior session tool results—never repeat identical reads, searches, diffs, or `board`/`status` polls when state has not changed. If any tool call, edit, or command fails twice with the same error, STOP retrying blindly: inspect the root cause (surrounding lines, tool schema, quoting, or stderr) and change approach before a 3rd attempt; escalate after 3 failed attempts.",
    "12. **Context-budget handoff (`>= 55%` / `PreCompact`):** For board-tracked work hitting `55%` (or `PreCompact`), pause new exploration and run `board { op: \"handoff\", kind: \"fresh_context\" | \"task_split\", ... }` (with `modifiedFiles`, `verifiedChecks`, `remainingWork`, `continuationBrief`); use `handoff-dispatcher` (or `orchestrator`) with `board { op: \"handoff_pack\" }` / `board { op: \"split\" }` to resume at 0% context while respecting IDE nesting limits (Antigravity nested `invoke_subagent`; Claude Code flat 1-level brief-compiler or top-level `claude --agent handoff-dispatcher`; Copilot `preCompact` flush + top-level chat transfer). Reserve native `/compact` for short, exploratory, non-board chats.",
    "13. **Shared Worker Context Pool (`context_pool`):** Never hand-edit `pipeline/context-pool.json`. Check `context_pool { op: \"pack\" }` (or `op: \"get\"`) before scanning 3+ files or re-running builds/tests, and publish reusable digests, symbol maps, architecture notes, and verified check results via `context_pool { op: \"put\", ... }` with `files[]` (never store secrets).",
    "14. **Simplicity first & surgical changes:** Follow the reuse ladder (skip unrequested scope -> reuse existing codebase helpers -> stdlib/platform -> existing deps). Keep diffs strictly scoped to the task without speculative abstractions or drive-by refactors (skip ceremony on `trivial` fixes), and never strip accessibility or test coverage.",
    "15. **Subagent Lifecycle Cleanup (`manage_subagents`):** Orchestrators and coordinators must terminate completed subagents once their phase or milestone is done and their thread is no longer needed (after integrating results/edits, moving past their phase, or wrapping up a milestone/reply) via `manage_subagents({ Action: \"kill\", ConversationIds: [...] })` (or `Action: \"kill_all\"` at milestone completion; logs and artifacts are preserved, and never kill a branched/shared workspace before integrating edits) so completed subagents never remain idle or stuck in `waiting_for_dependents` and confuse the user.",
  ].join("\n");
}
