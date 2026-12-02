import fs from "node:fs";
import path from "node:path";
import {
  MAX_INSTALL_BACKUP_BYTES,
  assertSafeRelativeKey,
  createEmptyInstallManifest,
  getInstallBackupsDir,
  readInstallManifestSync,
  sha256FileBytes,
  type InstallManifest,
} from "../schema/install-manifest.js";
import { resolveAgentStudioVersion } from "../schema/upgrade-state.js";
import { extractGeneratedHash, verifyGeneratedMarkdownHash } from "./merge.js";
import { assertContainedPath } from "./shared.js";

export interface PreInstallSnapshot {
  projectRoot: string;
  preExistingFiles: string[];
  preExistingDirs: Set<string>;
  boardCreatedByAgentStudio: boolean;
}

const KNOWN_AI_ROOT_FILES = [
  "CLAUDE.md",
  "AGENTS.md",
  "GEMINI.md",
  ".mcp.json",
  ".vscode/mcp.json",
  ".github/copilot-instructions.md",
];

const KNOWN_AI_DIRS = [
  ".github/agents",
  ".github/skills",
  ".github/prompts",
  ".github/instructions",
  ".github/hooks",
  ".claude",
  ".agents",
  ".agent-team",
  ".agent-studio",
];

const KNOWN_AI_PARENT_DIRS = [
  ".vscode",
  ".github",
  ".claude",
  ".agents",
  ".agent-team",
  ".agent-studio",
  "pipeline",
];

function isContainedSymlinkTarget(projectRoot: string, absPath: string): boolean {
  try {
    assertContainedPath(projectRoot, path.relative(projectRoot, absPath), "snapshot path");
    return true;
  } catch {
    return false;
  }
}

function walkKnownAiDir(
  projectRoot: string,
  relDir: string,
  filesOut: Set<string>,
  dirsOut: Set<string>,
): void {
  const absDir = path.join(projectRoot, relDir);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absDir);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    if (!isContainedSymlinkTarget(projectRoot, absDir)) return;
    try {
      st = fs.statSync(absDir);
    } catch {
      return;
    }
  }
  if (!st.isDirectory()) return;

  const normDir = assertSafeRelativeKey(relDir);
  dirsOut.add(normDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const childRel = `${normDir}/${entry.name}`;
    const childAbs = path.join(projectRoot, childRel);
    let childStat: fs.Stats;
    try {
      childStat = fs.lstatSync(childAbs);
    } catch {
      continue;
    }
    if (childStat.isSymbolicLink()) {
      if (!isContainedSymlinkTarget(projectRoot, childAbs)) continue;
      try {
        childStat = fs.statSync(childAbs);
      } catch {
        continue;
      }
    }
    if (childStat.isDirectory()) {
      walkKnownAiDir(projectRoot, childRel, filesOut, dirsOut);
    } else if (childStat.isFile()) {
      filesOut.add(assertSafeRelativeKey(childRel));
    }
  }
}

/**
 * Captures a bounded snapshot of pre-existing AI artifacts and directories
 * inside `projectRoot` before Agent Studio writes any scaffolded or compiled files.
 */
export function snapshotPreExistingAiArtifacts(
  projectRoot: string,
  boardRelPath = "pipeline/board.json",
): PreInstallSnapshot {
  const root = path.resolve(projectRoot);
  const files = new Set<string>();
  const preExistingDirs = new Set<string>();

  const normBoardRel = assertSafeRelativeKey(boardRelPath);
  const rootFilesToCheck = [
    ...KNOWN_AI_ROOT_FILES,
    normBoardRel,
    "pipeline/board.json",
  ];

  for (const rel of rootFilesToCheck) {
    const abs = path.join(root, rel);
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() && !isContainedSymlinkTarget(root, abs)) {
        continue;
      }
      if (st.isFile() || (st.isSymbolicLink() && fs.statSync(abs).isFile())) {
        files.add(assertSafeRelativeKey(rel));
      }
    } catch {
      // File absent
    }
  }

  for (const parentRel of [
    ...KNOWN_AI_PARENT_DIRS,
    path.posix.dirname(normBoardRel),
  ]) {
    if (!parentRel || parentRel === ".") continue;
    const abs = path.join(root, parentRel);
    try {
      const st = fs.lstatSync(abs);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        preExistingDirs.add(assertSafeRelativeKey(parentRel));
      }
    } catch {
      // Directory absent
    }
  }

  for (const dirRel of KNOWN_AI_DIRS) {
    walkKnownAiDir(root, dirRel, files, preExistingDirs);
  }

  const boardAbsPath = path.resolve(root, normBoardRel);
  const boardCreatedByAgentStudio = !fs.existsSync(boardAbsPath);

  return {
    projectRoot: root,
    preExistingFiles: [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    preExistingDirs,
    boardCreatedByAgentStudio,
  };
}

/**
 * Records directory segments under `projectRoot` that do not yet exist
 * before creating a file at `relFilePath`.
 */
export function collectNewParentDirsSync(
  projectRoot: string,
  relFilePath: string,
  createdDirs: Set<string>,
  preExistingDirs?: Set<string>,
): void {
  const norm = assertSafeRelativeKey(relFilePath);
  let curr = path.posix.dirname(norm);
  while (curr && curr !== ".") {
    if (!preExistingDirs?.has(curr)) {
      const abs = path.join(projectRoot, curr);
      if (!fs.existsSync(abs)) {
        createdDirs.add(curr);
      }
    }
    const parent = path.posix.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
}

export function backupPreExistingFileSync(
  projectRoot: string,
  rawBytes: Buffer,
): { preExistingSha256: string; backupRelPath?: string } {
  const preExistingSha256 = sha256FileBytes(rawBytes);
  if (rawBytes.length <= MAX_INSTALL_BACKUP_BYTES) {
    const backupRelPath = preExistingSha256;
    const backupsDir = getInstallBackupsDir(projectRoot);
    const backupAbs = path.join(backupsDir, backupRelPath);
    if (!fs.existsSync(backupAbs)) {
      fs.mkdirSync(backupsDir, { recursive: true });
      fs.writeFileSync(backupAbs, rawBytes);
    }
    return { preExistingSha256, backupRelPath };
  }
  return { preExistingSha256 };
}

function isLikelyPriorGeneratedFile(projectRoot: string, relPath: string): boolean {
  if (relPath.startsWith(".agent-team/")) return true;
  if (!relPath.endsWith(".md")) return false;
  try {
    const raw = fs.readFileSync(path.join(projectRoot, relPath), "utf8");
    return extractGeneratedHash(raw) !== null && verifyGeneratedMarkdownHash(raw);
  } catch {
    return false;
  }
}

export function loadOrInitInstallManifest(params: {
  projectRoot: string;
  projectId: string;
  boardRelPath: string;
  snapshot?: PreInstallSnapshot;
  filterPriorGeneratedOnBackfill?: boolean;
}): {
  manifest: InstallManifest;
  preExistingDirs: Set<string>;
  existedOnDisk: boolean;
} {
  let existing: InstallManifest | null = null;
  try {
    existing = readInstallManifestSync(params.projectRoot);
  } catch {
    existing = null;
  }

  if (existing) {
    existing.agentStudioVersion = resolveAgentStudioVersion();
    existing.projectId = params.projectId;
    return {
      manifest: existing,
      preExistingDirs: new Set<string>(),
      existedOnDisk: true,
    };
  }

  const snapshot =
    params.snapshot ??
    snapshotPreExistingAiArtifacts(params.projectRoot, params.boardRelPath);

  const preExistingAiArtifacts = params.filterPriorGeneratedOnBackfill
    ? snapshot.preExistingFiles.filter(
        (rel) => !isLikelyPriorGeneratedFile(params.projectRoot, rel),
      )
    : snapshot.preExistingFiles;

  const manifest = createEmptyInstallManifest({
    projectId: params.projectId,
    boardCreatedByAgentStudio: snapshot.boardCreatedByAgentStudio,
    preExistingAiArtifacts,
    createdDirs: [],
  });

  return {
    manifest,
    preExistingDirs: snapshot.preExistingDirs,
    existedOnDisk: false,
  };
}
