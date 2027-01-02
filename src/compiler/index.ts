import fs from "node:fs";
import path from "node:path";
import {
  assertSafeRelativeKey,
  readInstallManifestSync,
  sha256FileBytes,
  writeInstallManifestSync,
} from "../schema/install-manifest.js";
import {
  resolveCopilotHarness,
  type IdeTarget,
} from "../schema/team.js";
import { getAntigravityPluginRelDir } from "./antigravity.js";
import {
  computeDrift,
  extractGeneratedHash,
  extractManagedMarkdownBlock,
  mergeJsonKeyScoped,
  mergeManagedMarkdownBlock,
  normalizeLf,
  verifyGeneratedMarkdownHash,
  type DriftReport,
} from "./merge.js";
import {
  planCompiledFiles,
  type CompileOptions,
  type CompileResult,
  type SkippedModifiedEntry,
} from "./plan.js";
import {
  backupPreExistingFileSync,
  collectNewParentDirsSync,
  loadOrInitInstallManifest,
} from "./provenance.js";
import {
  assertContainedPath,
  listWorkspaceFilesSafe,
} from "./shared.js";

function getTargetSkillDirRel(ide: IdeTarget, projectId: string): string {
  switch (ide) {
    case "antigravity":
      return `${getAntigravityPluginRelDir(projectId)}/skills`;
    case "claude-code":
      return ".claude/skills";
    case "copilot-vscode":
      return ".github/skills";
  }
}

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

type PathWalkResult =
  | { status: "file"; absPath: string }
  | { status: "dir"; absPath: string }
  | { status: "enoent" }
  | { status: "symlink"; segmentRel: string }
  | { status: "other" };

/**
 * Walks every path segment relative to `baseAbs` via `fs.lstatSync` so any
 * intermediate symlinked directory or symlinked leaf is rejected before reading,
 * unlinking, or pruning directories.
 */
function inspectNoSymlinkSegments(
  baseAbs: string,
  relPosix: string,
  expectedKind: "file" | "dir",
): PathWalkResult {
  const segments = relPosix.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return { status: "other" };

  let cur = baseAbs;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      ) {
        return { status: "enoent" };
      }
      return { status: "other" };
    }
    if (st.isSymbolicLink()) {
      return {
        status: "symlink",
        segmentRel: segments.slice(0, i + 1).join("/"),
      };
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) return { status: "other" };
    } else if (expectedKind === "file") {
      return st.isFile() ? { status: "file", absPath: cur } : { status: "other" };
    } else {
      return st.isDirectory() ? { status: "dir", absPath: cur } : { status: "other" };
    }
  }
  return { status: "other" };
}

/**
 * Compares `lastWrittenSha256` against both raw disk bytes and LF-normalized
 * UTF-8 bytes so Windows `core.autocrlf=true` CRLF checkouts are not falsely
 * flagged as manually modified.
 */
function matchesLastWrittenSha256(
  bytes: Buffer | null,
  recordedSha: string | undefined,
): boolean {
  if (!bytes || !recordedSha) return false;
  if (sha256FileBytes(bytes) === recordedSha) return true;
  const lfNormalized = bytes.toString("utf8").replace(/\r\n/g, "\n");
  return sha256FileBytes(Buffer.from(lfNormalized, "utf8")) === recordedSha;
}

function isStaleSkillFileUnmodified(
  absPath: string,
  relPath: string,
  lastWrittenSha256: string | undefined,
): boolean {
  if (relPath.endsWith(".md")) {
    const raw = fs.readFileSync(absPath, "utf8");
    return (
      extractGeneratedHash(raw) !== null &&
      verifyGeneratedMarkdownHash(raw) === true
    );
  }
  const bytes = fs.readFileSync(absPath);
  return matchesLastWrittenSha256(bytes, lastWrittenSha256);
}

function cleanupLegacyCopilotArtifacts(
  root: string,
  cleanedLegacy: string[],
  warnings: string[],
): void {
  const vscodeMcpPath = assertContainedPath(
    root,
    ".vscode/mcp.json",
    "legacy cleanup",
  );
  if (fs.existsSync(vscodeMcpPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(vscodeMcpPath, "utf8"));
      if (isPlainJsonObject(parsed) && isPlainJsonObject(parsed.servers)) {
        const servers = parsed.servers;
        if (Object.prototype.hasOwnProperty.call(servers, "agent-studio")) {
          delete servers["agent-studio"];
          if (Object.keys(servers).length === 0) {
            delete parsed.servers;
          }
          if (Object.keys(parsed).length === 0) {
            fs.unlinkSync(vscodeMcpPath);
          } else {
            fs.writeFileSync(
              vscodeMcpPath,
              JSON.stringify(parsed, null, 2) + "\n",
              "utf8",
            );
          }
          cleanedLegacy.push(".vscode/mcp.json");
        }
      }
    } catch {
      warnings.push(
        "[.vscode/mcp.json] Legacy VS Code MCP file is malformed JSON; preserving untouched.",
      );
    }
  }

  for (const legacyPromptRel of [
    ".github/prompts/learn.prompt.md",
    ".github/prompts/handoff.prompt.md",
  ]) {
    const legacyPromptPath = assertContainedPath(
      root,
      legacyPromptRel,
      "legacy cleanup",
    );
    if (fs.existsSync(legacyPromptPath)) {
      const raw = fs.readFileSync(legacyPromptPath, "utf8");
      if (
        extractGeneratedHash(raw) !== null &&
        verifyGeneratedMarkdownHash(raw) === true
      ) {
        fs.unlinkSync(legacyPromptPath);
        cleanedLegacy.push(legacyPromptRel);
      } else {
        warnings.push(
          `[${legacyPromptRel}] Legacy Copilot prompt file was manually modified or lacks an Agent Studio SHA-256 marker; preserving untouched.`,
        );
      }
    }
  }
}

export function compileTeam(
  projectRoot: string,
  options?: CompileOptions,
): CompileResult {
  const root = path.resolve(projectRoot);
  const { manifest, targets, files } = planCompiledFiles(root, options);
  const force = options?.force === true;

  const { manifest: installManifest, preExistingDirs } =
    loadOrInitInstallManifest({
      projectRoot: root,
      projectId: manifest.project.id,
      boardRelPath: manifest.workflow.boardPath,
      filterPriorGeneratedOnBackfill: true,
    });
  const createdDirs = new Set<string>(installManifest.createdDirs);
  const preExistingSet = new Set<string>(installManifest.preExistingAiArtifacts);

  const written: string[] = [];
  const merged: string[] = [];
  const unchanged: string[] = [];
  const skippedModified: SkippedModifiedEntry[] = [];
  const cleanedLegacy: string[] = [];
  const cleanedStale: string[] = [];
  const warnings: string[] = [];

  for (const expected of files) {
    const absPath = assertContainedPath(
      root,
      expected.relPath,
      "compiled output",
    );
    const normRel = assertSafeRelativeKey(expected.relPath);
    const exists = fs.existsSync(absPath);
    const existingBytes = exists ? fs.readFileSync(absPath) : null;
    const existingRaw = existingBytes ? normalizeLf(existingBytes.toString("utf8")) : null;
    const existingEntry = installManifest.entries[normRel];

    let nextContent: string;
    let isMergeKind = false;

    if (expected.kind === "generated") {
      nextContent = normalizeLf(expected.content);
      if (exists && existingRaw !== null && existingRaw !== nextContent && !force) {
        if (normRel.endsWith(".md")) {
          const hasMarker = extractGeneratedHash(existingRaw) !== null;
          const validHash = hasMarker && verifyGeneratedMarkdownHash(existingRaw);
          if (!validHash) {
            const reason = hasMarker
              ? "Generated Markdown file was manually modified (SHA-256 marker mismatch); skipping overwrite (pass --force to replace)."
              : "Existing Markdown file lacks Agent Studio SHA-256 marker; skipping overwrite (pass --force to replace).";
            skippedModified.push({ path: normRel, ide: expected.ide, reason });
            warnings.push(`[${normRel}] ${reason}`);
            if (!existingEntry && !hasMarker && existingBytes) {
              installManifest.entries[normRel] = {
                relPath: normRel,
                ownership: "preserved-preexisting",
                source: "compiler",
                ide: expected.ide,
                preExistingSha256: sha256FileBytes(existingBytes),
              };
            }
            continue;
          }
        } else if (normRel.endsWith(".json")) {
          let validJsonObject = false;
          try {
            const parsed: unknown = JSON.parse(existingRaw);
            validJsonObject = isPlainJsonObject(parsed);
          } catch {
            validJsonObject = false;
          }
          if (!validJsonObject) {
            const reason =
              "Existing JSON file is malformed/unparseable; skipping overwrite (pass --force to replace).";
            skippedModified.push({ path: normRel, ide: expected.ide, reason });
            warnings.push(`[${normRel}] ${reason}`);
            if (!existingEntry && existingBytes) {
              installManifest.entries[normRel] = {
                relPath: normRel,
                ownership: "preserved-preexisting",
                source: "compiler",
                ide: expected.ide,
                preExistingSha256: sha256FileBytes(existingBytes),
              };
            }
            continue;
          }
        } else {
          const recordedSha = existingEntry?.lastWrittenSha256;
          if (!matchesLastWrittenSha256(existingBytes, recordedSha)) {
            const reason = recordedSha
              ? "Generated skill asset was manually modified (SHA-256 mismatch); skipping overwrite (pass --force to replace)."
              : "Existing file lacks an Agent Studio install-manifest SHA-256 record; skipping overwrite (pass --force to replace).";
            skippedModified.push({ path: normRel, ide: expected.ide, reason });
            warnings.push(`[${normRel}] ${reason}`);
            if (!existingEntry && existingBytes) {
              installManifest.entries[normRel] = {
                relPath: normRel,
                ownership: "preserved-preexisting",
                source: "compiler",
                ide: expected.ide,
                preExistingSha256: sha256FileBytes(existingBytes),
              };
            }
            continue;
          }
        }
      }
    } else if (expected.kind === "managed-markdown") {
      isMergeKind = true;
      if (!force && exists && existingRaw !== null) {
        const actualBlock = extractManagedMarkdownBlock(existingRaw);
        if (actualBlock !== null && !verifyGeneratedMarkdownHash(actualBlock)) {
          const reason =
            "Managed <!-- agent-studio:begin/end --> block was manually modified; skipping overwrite (pass --force to replace).";
          skippedModified.push({ path: normRel, ide: expected.ide, reason });
          warnings.push(`[${normRel}] ${reason}`);
          continue;
        }
      }
      nextContent = normalizeLf(
        mergeManagedMarkdownBlock(existingRaw, expected.blockContent),
      );
    } else {
      isMergeKind = true;
      let existingJson: Record<string, unknown> | null = null;
      if (existingRaw && existingRaw.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(existingRaw);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Cannot non-destructively merge ${normRel}: invalid JSON (${msg})`,
          );
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(
            `Cannot non-destructively merge ${normRel}: expected a JSON object at root.`,
          );
        }
        existingJson = parsed as Record<string, unknown>;
      }
      const mergedObj = mergeJsonKeyScoped(existingJson, expected.patch);
      nextContent = JSON.stringify(mergedObj, null, 2) + "\n";
    }

    const nextBytes = Buffer.from(nextContent, "utf8");
    const nextSha = sha256FileBytes(nextBytes);

    if (existingRaw === nextContent) {
      unchanged.push(normRel);
      if (!existingEntry) {
        installManifest.entries[normRel] = {
          relPath: normRel,
          ownership:
            isMergeKind && preExistingSet.has(normRel)
              ? "merged-into-existing"
              : "created-by-agent-studio",
          source: "compiler",
          ide: expected.ide,
          lastWrittenSha256: nextSha,
        };
      }
      continue;
    }

    if (!exists) {
      collectNewParentDirsSync(root, normRel, createdDirs, preExistingDirs);
    }
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, nextContent, "utf8");

    if (isMergeKind && exists) {
      merged.push(normRel);
      const ownership =
        existingEntry?.ownership ??
        (preExistingSet.has(normRel) || (existingBytes && existingBytes.length > 0)
          ? "merged-into-existing"
          : "created-by-agent-studio");
      installManifest.entries[normRel] = {
        relPath: normRel,
        ownership,
        source: "compiler",
        ide: expected.ide,
        ...(existingEntry?.preExistingSha256
          ? { preExistingSha256: existingEntry.preExistingSha256 }
          : ownership === "merged-into-existing" && existingBytes
            ? { preExistingSha256: sha256FileBytes(existingBytes) }
            : {}),
        lastWrittenSha256: nextSha,
      };
    } else {
      written.push(normRel);
      let ownership:
        | "created-by-agent-studio"
        | "forced-over-preexisting" =
        existingEntry?.ownership === "forced-over-preexisting"
          ? "forced-over-preexisting"
          : "created-by-agent-studio";
      let preExistingSha256 = existingEntry?.preExistingSha256;
      let backupRelPath = existingEntry?.backupRelPath;

      if (exists && existingBytes && force && ownership !== "forced-over-preexisting") {
        const lacksGeneratedMarker =
          normRel.endsWith(".md") &&
          extractGeneratedHash(existingRaw ?? "") === null;
        const wasPreExisting =
          preExistingSet.has(normRel) ||
          existingEntry?.ownership === "preserved-preexisting" ||
          lacksGeneratedMarker;
        if (wasPreExisting) {
          const backup = backupPreExistingFileSync(root, existingBytes);
          ownership = "forced-over-preexisting";
          preExistingSha256 = backup.preExistingSha256;
          backupRelPath = backup.backupRelPath ?? backupRelPath;
        }
      }

      installManifest.entries[normRel] = {
        relPath: normRel,
        ownership,
        source: "compiler",
        ide: expected.ide,
        ...(preExistingSha256 ? { preExistingSha256 } : {}),
        lastWrittenSha256: nextSha,
        ...(backupRelPath ? { backupRelPath } : {}),
      };
    }
  }

  if (
    targets.includes("copilot-vscode") &&
    resolveCopilotHarness(manifest) === "copilot" &&
    options?.cleanLegacy !== false
  ) {
    cleanupLegacyCopilotArtifacts(root, cleanedLegacy, warnings);
    for (const cleanedPath of cleanedLegacy) {
      delete installManifest.entries[assertSafeRelativeKey(cleanedPath)];
    }
  }

  const expectedRelSet = new Set(
    files.map((f) => assertSafeRelativeKey(f.relPath)),
  );
  const activeTargetSet = new Set<IdeTarget>(targets);

  for (const [entryKey, entry] of Object.entries(installManifest.entries)) {
    if (
      entry.source !== "compiler" ||
      entry.ownership !== "created-by-agent-studio" ||
      !entry.ide ||
      !activeTargetSet.has(entry.ide)
    ) {
      continue;
    }
    const skillsDirRel = getTargetSkillDirRel(entry.ide, manifest.project.id);
    const normRel = assertSafeRelativeKey(entry.relPath);
    if (!normRel.startsWith(`${skillsDirRel}/`) || expectedRelSet.has(normRel)) {
      continue;
    }

    let skillsDirAbs: string;
    let absPath: string;
    const relFromSkillsDir = normRel.slice(skillsDirRel.length + 1);
    const walk = inspectNoSymlinkSegments(root, normRel, "file");
    if (walk.status === "enoent") {
      delete installManifest.entries[entryKey];
      continue;
    }
    if (walk.status === "symlink") {
      warnings.push(
        `[${normRel}] Stale skill path traverses or is a symlink (${walk.segmentRel}); preserving untouched.`,
      );
      continue;
    }
    if (walk.status !== "file") {
      continue;
    }

    try {
      skillsDirAbs = assertContainedPath(root, skillsDirRel, "stale skill dir");
      absPath = assertContainedPath(
        skillsDirAbs,
        relFromSkillsDir,
        "stale skill cleanup",
      );
    } catch {
      warnings.push(
        `[${normRel}] Skipping stale skill cleanup: path containment check failed.`,
      );
      continue;
    }

    if (!force && !isStaleSkillFileUnmodified(absPath, normRel, entry.lastWrittenSha256)) {
      warnings.push(
        normRel.endsWith(".md")
          ? `[${normRel}] Stale skill Markdown file was manually modified or lacks an Agent Studio SHA-256 marker; preserving untouched (pass --force to remove).`
          : `[${normRel}] Stale skill asset was manually modified; preserving untouched (pass --force to remove).`,
      );
      continue;
    }

    fs.unlinkSync(absPath);
    cleanedStale.push(normRel);
    delete installManifest.entries[entryKey];

    let dirRel = path.posix.dirname(normRel);
    while (dirRel.startsWith(`${skillsDirRel}/`)) {
      const dirRelFromSkills = dirRel.slice(skillsDirRel.length + 1);
      let dirAbs: string;
      try {
        dirAbs = assertContainedPath(
          skillsDirAbs,
          dirRelFromSkills,
          "stale skill parent dir",
        );
      } catch {
        break;
      }
      const dirWalk = inspectNoSymlinkSegments(root, dirRel, "dir");
      if (dirWalk.status !== "dir") {
        break;
      }
      if (fs.readdirSync(dirAbs).length > 0) {
        break;
      }
      fs.rmdirSync(dirAbs);
      createdDirs.delete(dirRel);
      dirRel = path.posix.dirname(dirRel);
    }
  }

  installManifest.createdDirs = [...createdDirs];
  writeInstallManifestSync(root, installManifest);

  return {
    projectRoot: root,
    projectId: manifest.project.id,
    targets,
    written,
    merged,
    unchanged,
    skippedModified,
    cleanedLegacy,
    cleanedStale,
    warnings,
    totalFiles: files.length,
  };
}

export function checkTeamDrift(
  projectRoot: string,
  options?: CompileOptions,
): DriftReport {
  const root = path.resolve(projectRoot);
  const { manifest, targets, files } = planCompiledFiles(root, options);
  const report = computeDrift(root, files);

  const expectedRelSet = new Set(
    files.map((f) => f.relPath.replace(/\\/g, "/")),
  );
  const reportedKeys = new Set(
    report.entries.map((e) => `${e.ide}:${e.path}`),
  );
  const activeTargetSet = new Set<IdeTarget>(targets);

  let installManifest: ReturnType<typeof readInstallManifestSync> = null;
  try {
    installManifest = readInstallManifestSync(root);
  } catch {
    installManifest = null;
  }

  if (installManifest) {
    for (const entry of Object.values(installManifest.entries)) {
      if (
        entry.source !== "compiler" ||
        entry.ownership !== "created-by-agent-studio" ||
        !entry.ide ||
        !activeTargetSet.has(entry.ide)
      ) {
        continue;
      }
      const skillsDirRel = getTargetSkillDirRel(entry.ide, manifest.project.id);
      let normRel: string;
      try {
        normRel = assertSafeRelativeKey(entry.relPath);
      } catch {
        continue;
      }
      if (
        !normRel.startsWith(`${skillsDirRel}/`) ||
        expectedRelSet.has(normRel)
      ) {
        continue;
      }
      const walk = inspectNoSymlinkSegments(root, normRel, "file");
      if (walk.status !== "file") {
        continue;
      }
      const relFromSkillsDir = normRel.slice(skillsDirRel.length + 1);
      try {
        const skillsDirAbs = assertContainedPath(
          root,
          skillsDirRel,
          "stale drift dir",
        );
        assertContainedPath(skillsDirAbs, relFromSkillsDir, "stale drift check");
      } catch {
        continue;
      }
      const key = `${entry.ide}:${normRel}`;
      if (!reportedKeys.has(key)) {
        reportedKeys.add(key);
        const unmodified = isStaleSkillFileUnmodified(
          walk.absPath,
          normRel,
          entry.lastWrittenSha256,
        );
        report.entries.push({
          path: normRel,
          ide: entry.ide,
          status: unmodified ? "out-of-date" : "modified",
          reason: unmodified
            ? "Stale compiled skill file is no longer declared in .agent-team/; run sync to clean up."
            : "Stale compiled skill file was manually modified and is preserved by sync; remove manually or run sync --force.",
        });
      }
    }
  }

  for (const ide of targets) {
    const skillsDirRel = getTargetSkillDirRel(ide, manifest.project.id);
    let skillsDirAbs: string;
    try {
      skillsDirAbs = assertContainedPath(root, skillsDirRel, "stale drift dir");
    } catch {
      continue;
    }
    if (inspectNoSymlinkSegments(root, skillsDirRel, "dir").status !== "dir") {
      continue;
    }
    const { files: diskFiles } = listWorkspaceFilesSafe(root, skillsDirRel);
    for (const relFile of diskFiles) {
      if (
        !relFile.endsWith(".md") ||
        !relFile.startsWith(`${skillsDirRel}/`) ||
        expectedRelSet.has(relFile)
      ) {
        continue;
      }
      const key = `${ide}:${relFile}`;
      if (reportedKeys.has(key)) continue;
      const walk = inspectNoSymlinkSegments(root, relFile, "file");
      if (walk.status !== "file") continue;
      const relFromSkillsDir = relFile.slice(skillsDirRel.length + 1);
      try {
        assertContainedPath(skillsDirAbs, relFromSkillsDir, "stale drift check");
      } catch {
        continue;
      }
      try {
        const raw = fs.readFileSync(walk.absPath, "utf8");
        if (
          extractGeneratedHash(raw) !== null &&
          verifyGeneratedMarkdownHash(raw) === true
        ) {
          reportedKeys.add(key);
          report.entries.push({
            path: relFile,
            ide,
            status: "out-of-date",
            reason:
              "Stale compiled skill Markdown file is no longer declared in .agent-team/; run sync to clean up.",
          });
        }
      } catch {
        continue;
      }
    }
  }

  report.ok = report.entries.length === 0;
  return report;
}

export * from "./merge.js";
export * from "./plan.js";
export * from "./shared.js";
export * from "./capabilities.js";
export * from "./antigravity.js";
export * from "./claude-code.js";
export * from "./copilot-vscode.js";
export * from "./global-install.js";
export * from "./launcher.js";
export * from "./provenance.js";
export * from "./uninstall.js";
export * from "./gitignore.js";
export * from "./mcp-companions.js";
