import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listProjects } from "../board/registry.js";
import { withFileLock } from "../models/store.js";
import {
  deriveMockupSlug,
  type MockupChatMessage,
} from "../schema/mockup-chat.js";
import { parseTeamYaml } from "../schema/team.js";
import type { PendingHumanPrompt } from "../schema/telemetry.js";
import { pathMatchesRoot } from "../telemetry/adapters/project-match.js";
import { normalizeWsPath } from "../telemetry/types.js";
import {
  DEFAULT_CHAT_LIMIT,
  MOCKUP_CHAT_LOCK_TARGET,
  readMockupChatSummary,
  type MockupChatSummary,
} from "./mockup-chat.js";

export { deriveMockupSlug };

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-test",
  "__pycache__",
  ".venv",
  "venv",
  "bin",
  "obj",
  "build",
]);

const RENDER_ASSET_EXTS = [".css", ".js", ".mjs", ".svg"];

export interface MockupEntry {
  id: string;
  slug: string;
  project: string;
  project_name: string;
  rel_path: string;
  file_path: string;
  abs_dir: string;
  scan_root?: string;
}

export interface HydratedMockup {
  id: string;
  slug: string;
  url: string;
  project: string;
  project_name: string;
  name: string;
  rel_path: string;
  abs_dir: string;
  mtime: number;
  size: number;
  has_feedback: boolean;
  feedback_mtime: number;
  has_theme_json: boolean;
  theme_meta: Record<string, unknown> | null;
  feedback?: string;
  has_chat: boolean;
  chat_mtime: number;
  chat_count: number;
  unread_count: number;
  last_agent_id?: string;
  last_session_id?: string;
  active_prompt?: PendingHumanPrompt | null;
  chat_messages?: MockupChatMessage[];
}

export interface MockupDiscoveryResult {
  mockups: HydratedMockup[];
  projects: Array<{ id: string; name: string; count: number }>;
  selected: HydratedMockup | null;
  server_time: string;
}

function slugifyProject(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

function prettifyMockupName(
  relPath: string,
  themeMeta: Record<string, unknown> | null,
): string {
  if (themeMeta && typeof themeMeta.name === "string" && themeMeta.name.trim()) {
    return themeMeta.name.trim();
  }
  const parts = relPath.split("/").filter(Boolean);
  const file = parts[parts.length - 1] ?? relPath;
  const base = file.replace(/\.html$/i, "");
  if (base.toLowerCase() === "mockup" && parts.length >= 2) {
    return parts[parts.length - 2]!;
  }
  return base;
}

function isMockupHtmlFile(
  fname: string,
  relParts: string[],
  isExplicitDir: boolean,
): boolean {
  const low = fname.toLowerCase();
  if (!low.endsWith(".html")) return false;
  if (low.startsWith("mockup") || low.startsWith("design-mockup")) return true;
  if (isExplicitDir && relParts.length === 0) return true;
  const lastDir = (relParts[relParts.length - 1] ?? "").toLowerCase();
  if (lastDir === "mockups") return true;
  const parentDir = (relParts[relParts.length - 2] ?? "").toLowerCase();
  if (parentDir === "themes") return true;
  return false;
}

async function isSafeScanRoot(dirPath: string): Promise<boolean> {
  try {
    const rp = path.resolve(dirPath);
    const st = await fs.stat(rp);
    if (!st.isDirectory()) return false;
    if (rp === path.parse(rp).root) return false;
    if (rp.toLowerCase() === path.resolve(os.homedir()).toLowerCase()) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getEntryMtimeMsSync(entry: MockupEntry): number {
  try {
    return fsSync.statSync(entry.file_path).mtimeMs;
  } catch {
    return 0;
  }
}

function disambiguateMockupCandidates(
  candidates: MockupEntry[],
  preferredProjectId?: string,
): MockupEntry | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const projLower = preferredProjectId?.trim().toLowerCase();
  let pool = candidates;
  if (projLower && projLower !== "all") {
    const projMatches = candidates.filter(
      (e) =>
        e.project.toLowerCase() === projLower ||
        e.project_name.toLowerCase() === projLower,
    );
    if (projMatches.length === 1) return projMatches[0]!;
    if (projMatches.length > 1) pool = projMatches;
  }

  return [...pool].sort((a, b) => {
    const mtDiff = getEntryMtimeMsSync(b) - getEntryMtimeMsSync(a);
    if (mtDiff !== 0) return mtDiff;
    return a.id.localeCompare(b.id);
  })[0]!;
}

export function resolveMockupTarget(
  target: string,
  entries: MockupEntry[],
  scope?: { projectId?: string; workspacePath?: string },
): MockupEntry | null {
  const rawTarget = target.trim();
  if (!rawTarget || entries.length === 0) return null;

  let pool = entries;
  const ws = scope?.workspacePath?.trim();
  if (ws) {
    pool = entries.filter((e) => pathMatchesRoot(e.abs_dir, ws));
    if (pool.length === 0) return null;
  }

  const preferredProj = scope?.projectId?.trim();

  // 1. Exact ID
  const exactId = pool.filter((e) => e.id === rawTarget);
  if (exactId.length > 0) {
    return disambiguateMockupCandidates(exactId, preferredProj);
  }
  const lowerTarget = rawTarget.toLowerCase();
  const ciId = pool.filter((e) => e.id.toLowerCase() === lowerTarget);
  if (ciId.length > 0) {
    return disambiguateMockupCandidates(ciId, preferredProj);
  }

  // 2. Relative Path
  const norm = rawTarget.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const normStripped = norm.replace(/^docs\/mockups\//i, "");
  const normLower = norm.toLowerCase();
  const normStrippedLower = normStripped.toLowerCase();
  const relMatches = pool.filter((e) => {
    const relLow = e.rel_path.toLowerCase();
    const idLow = e.id.toLowerCase();
    return (
      relLow === normLower ||
      relLow === normStrippedLower ||
      idLow.endsWith("/" + normLower) ||
      idLow.endsWith("/" + normStrippedLower)
    );
  });
  if (relMatches.length > 0) {
    return disambiguateMockupCandidates(relMatches, preferredProj);
  }

  // 3. Slug Match
  const slugMatches = pool.filter((e) => {
    const slug = (e.slug || deriveMockupSlug(e.rel_path)).toLowerCase();
    return slug === lowerTarget;
  });
  if (slugMatches.length > 0) {
    return disambiguateMockupCandidates(slugMatches, preferredProj);
  }

  return null;
}

async function walkMockups(
  rootDir: string,
  projectId: string,
  projectName: string,
  isExplicit: boolean,
  seenFiles: Set<string>,
  usedIds: Set<string>,
  out: MockupEntry[],
): Promise<void> {
  const maxDepth = 4;

  const visit = async (curDir: string, relParts: string[]): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(curDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (
          relParts.length < maxDepth &&
          !ent.name.startsWith(".") &&
          !SKIP_DIRS.has(ent.name.toLowerCase())
        ) {
          await visit(path.join(curDir, ent.name), [...relParts, ent.name]);
        }
      } else if (ent.isFile()) {
        if (!isMockupHtmlFile(ent.name, relParts, isExplicit)) continue;
        const absFile = path.resolve(curDir, ent.name);
        const fkey = normalizeWsPath(absFile);
        if (seenFiles.has(fkey)) continue;
        seenFiles.add(fkey);

        const relPosix = [...relParts, ent.name].join("/");
        let mid = `${projectId}/${relPosix}`;
        let suffix = 2;
        while (usedIds.has(mid)) {
          mid = `${projectId}-${suffix}/${relPosix}`;
          suffix += 1;
        }
        usedIds.add(mid);

        out.push({
          id: mid,
          slug: deriveMockupSlug(relPosix),
          project: projectId,
          project_name: projectName,
          rel_path: relPosix,
          file_path: absFile,
          abs_dir: path.dirname(absFile),
          scan_root: rootDir,
        });
      }
    }
  };

  await visit(rootDir, []);
}

async function readManifestMockupDirs(
  rootDir: string,
  teamPath = ".agent-team/team.yaml",
): Promise<string[]> {
  try {
    const teamYamlPath = path.join(rootDir, teamPath);
    const raw = await fs.readFile(teamYamlPath, "utf8");
    const manifest = parseTeamYaml(raw);
    return (manifest.project.mockupsDirs ?? []).map((relMockDir) =>
      path.resolve(rootDir, relMockDir),
    );
  } catch {
    return [];
  }
}

export async function scanMockupEntries(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
  workspace?: string;
}): Promise<MockupEntry[]> {
  const candidates: Array<{
    root: string;
    projectId: string;
    projectName: string;
    isExplicit: boolean;
  }> = [];
  const seenRoots = new Set<string>();

  const addCandidate = async (
    dir: string,
    projectId: string,
    projectName: string,
    isExplicit: boolean,
  ): Promise<void> => {
    if (!(await isSafeScanRoot(dir))) return;
    const rp = path.resolve(dir);
    const key = normalizeWsPath(rp);
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    candidates.push({
      root: rp,
      projectId: slugifyProject(projectId),
      projectName: projectName.trim() || path.basename(rp),
      isExplicit,
    });
  };

  const wsFilterRaw = options?.workspace?.trim();
  if (wsFilterRaw) {
    const wsRoot = path.resolve(wsFilterRaw);
    if (!(await isSafeScanRoot(wsRoot))) {
      return [];
    }

    for (const d of options?.extraMockupDirs ?? []) {
      const resolvedDir = path.resolve(d);
      if (pathMatchesRoot(resolvedDir, wsRoot)) {
        await addCandidate(
          resolvedDir,
          path.basename(resolvedDir),
          path.basename(resolvedDir),
          true,
        );
      }
    }

    let matchedProjectForWs: { id: string; title: string } | undefined;
    for (const proj of listProjects()) {
      const projInWs = pathMatchesRoot(proj.root, wsRoot);
      const wsInProj = pathMatchesRoot(wsRoot, proj.root);
      if (!projInWs && !wsInProj) continue;
      if (wsInProj && !matchedProjectForWs) {
        matchedProjectForWs = { id: proj.id, title: proj.title };
      }

      const mockDirs = await readManifestMockupDirs(proj.root, proj.teamPath);
      for (const resolvedMockDir of mockDirs) {
        if (
          pathMatchesRoot(resolvedMockDir, wsRoot) &&
          pathMatchesRoot(resolvedMockDir, proj.root)
        ) {
          await addCandidate(resolvedMockDir, proj.id, proj.title, true);
        }
      }
      if (projInWs) {
        await addCandidate(proj.root, proj.id, proj.title, false);
      }
    }

    const wsMockDirs = await readManifestMockupDirs(wsRoot);
    const wsProjId = matchedProjectForWs?.id ?? path.basename(wsRoot);
    const wsProjName = matchedProjectForWs?.title ?? path.basename(wsRoot);
    for (const resolvedMockDir of wsMockDirs) {
      if (pathMatchesRoot(resolvedMockDir, wsRoot)) {
        await addCandidate(resolvedMockDir, wsProjId, wsProjName, true);
      }
    }
    await addCandidate(wsRoot, wsProjId, wsProjName, false);

    for (const ws of options?.workspaceRoots ?? []) {
      const resolvedWs = path.resolve(ws);
      if (pathMatchesRoot(resolvedWs, wsRoot)) {
        await addCandidate(
          resolvedWs,
          path.basename(resolvedWs),
          path.basename(resolvedWs),
          false,
        );
      }
    }
  } else {
    for (const d of options?.extraMockupDirs ?? []) {
      await addCandidate(d, path.basename(d), path.basename(d), true);
    }

    for (const proj of listProjects()) {
      const mockDirs = await readManifestMockupDirs(proj.root, proj.teamPath);
      for (const resolvedMockDir of mockDirs) {
        await addCandidate(resolvedMockDir, proj.id, proj.title, true);
      }
      await addCandidate(proj.root, proj.id, proj.title, false);
    }

    for (const ws of options?.workspaceRoots ?? []) {
      await addCandidate(ws, path.basename(ws), path.basename(ws), false);
    }
  }

  const out: MockupEntry[] = [];
  const seenFiles = new Set<string>();
  const usedIds = new Set<string>();

  for (const c of candidates) {
    await walkMockups(
      c.root,
      c.projectId,
      c.projectName,
      c.isExplicit,
      seenFiles,
      usedIds,
      out,
    );
  }

  if (wsFilterRaw) {
    const wsRoot = path.resolve(wsFilterRaw);
    return out.filter((e) => pathMatchesRoot(e.abs_dir, wsRoot));
  }

  return out;
}

export async function hydrateMockup(
  entry: MockupEntry,
  includeFeedback = false,
  options?: {
    includeChat?: boolean;
    chatLimit?: number;
    activePrompt?: PendingHumanPrompt | null;
  },
): Promise<HydratedMockup | null> {
  let st;
  try {
    st = await fs.stat(entry.file_path);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  let mtime = st.mtimeMs / 1000;
  try {
    const siblings = await fs.readdir(entry.abs_dir, { withFileTypes: true });
    for (const sib of siblings) {
      const lower = sib.name.toLowerCase();
      if (
        sib.isFile() &&
        RENDER_ASSET_EXTS.some((ext) => lower.endsWith(ext))
      ) {
        const sst = await fs
          .stat(path.join(entry.abs_dir, sib.name))
          .catch(() => null);
        if (sst) mtime = Math.max(mtime, sst.mtimeMs / 1000);
      }
    }
  } catch {
    // ignore
  }

  const fbPath = path.join(entry.abs_dir, "FEEDBACK.md");
  let hasFeedback = false;
  let feedbackMtime = 0;
  let feedbackText: string | undefined;
  try {
    const fbst = await fs.lstat(fbPath);
    if (!fbst.isSymbolicLink() && fbst.isFile()) {
      hasFeedback = true;
      feedbackMtime = fbst.mtimeMs / 1000;
      if (includeFeedback) {
        feedbackText = await fs.readFile(fbPath, "utf8");
      }
    }
  } catch {
    if (includeFeedback) feedbackText = "";
  }

  let hasThemeJson = false;
  let themeMeta: Record<string, unknown> | null = null;
  try {
    const tjPath = path.join(entry.abs_dir, "theme.json");
    const tjst = await fs.lstat(tjPath);
    if (!tjst.isSymbolicLink() && tjst.isFile()) {
      const rawTj = await fs.readFile(tjPath, "utf8");
      hasThemeJson = true;
      if (rawTj.length <= 65536) {
        const parsed: unknown = JSON.parse(rawTj);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          themeMeta = parsed as Record<string, unknown>;
        }
      }
    }
  } catch {
    // no theme.json
  }

  const slug = entry.slug || deriveMockupSlug(entry.rel_path);
  const includeChatMessages = options?.includeChat ?? includeFeedback;
  let chatSummary: MockupChatSummary = {
    messages: [],
    totalCount: 0,
    unreadCount: 0,
    hasChat: false,
    chatMtimeSec: 0,
  };
  try {
    chatSummary = await readMockupChatSummary(
      {
        id: entry.id,
        slug,
        abs_dir: entry.abs_dir,
        scan_root: entry.scan_root,
      },
      { limit: options?.chatLimit ?? DEFAULT_CHAT_LIMIT },
    );
  } catch {
    // Graceful fallback if chat file is unreadable/symlinked during listing
  }

  const hydrated: HydratedMockup = {
    id: entry.id,
    slug,
    url: `/api/mockup?id=${encodeURIComponent(entry.id)}`,
    project: entry.project,
    project_name: entry.project_name,
    name: prettifyMockupName(entry.rel_path, themeMeta),
    rel_path: entry.rel_path,
    abs_dir: entry.abs_dir,
    mtime,
    size: st.size,
    has_feedback: hasFeedback,
    feedback_mtime: feedbackMtime,
    has_theme_json: hasThemeJson,
    theme_meta: themeMeta,
    has_chat: chatSummary.hasChat,
    chat_mtime: chatSummary.chatMtimeSec,
    chat_count: chatSummary.totalCount,
    unread_count: chatSummary.unreadCount,
    ...(chatSummary.lastAgentId
      ? { last_agent_id: chatSummary.lastAgentId }
      : {}),
    ...(chatSummary.lastSessionId
      ? { last_session_id: chatSummary.lastSessionId }
      : {}),
  };
  if (includeFeedback) {
    hydrated.feedback = feedbackText ?? "";
  }
  if (includeChatMessages) {
    hydrated.chat_messages = chatSummary.messages;
    hydrated.active_prompt = options?.activePrompt ?? null;
  }
  return hydrated;
}

export async function discoverMockups(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
  workspace?: string;
  project?: string;
  selectedId?: string;
  activePrompts?: PendingHumanPrompt[];
}): Promise<MockupDiscoveryResult> {
  const entries = await scanMockupEntries({
    extraMockupDirs: options?.extraMockupDirs,
    workspaceRoots: options?.workspaceRoots,
    workspace: options?.workspace,
  });
  const allItems: HydratedMockup[] = [];
  const entryById = new Map<string, MockupEntry>();

  for (const e of entries) {
    const h = await hydrateMockup(e, false);
    if (h) {
      allItems.push(h);
      entryById.set(h.id, e);
    }
  }

  allItems.sort(
    (a, b) =>
      b.mtime - a.mtime ||
      a.project_name.localeCompare(b.project_name) ||
      a.rel_path.localeCompare(b.rel_path),
  );

  const projMap = new Map<string, { id: string; name: string; count: number }>();
  for (const m of allItems) {
    const existing = projMap.get(m.project);
    if (existing) {
      existing.count += 1;
    } else {
      projMap.set(m.project, { id: m.project, name: m.project_name, count: 1 });
    }
  }
  const projects = [...projMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  const pf = options?.project?.trim();
  const filtered =
    pf && pf.toUpperCase() !== "ALL"
      ? allItems.filter(
          (m) =>
            m.project.toLowerCase() === pf.toLowerCase() ||
            m.project_name.toLowerCase() === pf.toLowerCase(),
        )
      : allItems;

  let selectedEntry: MockupEntry | null = null;
  const selId = options?.selectedId?.trim();
  if (selId) {
    const resolved = resolveMockupTarget(selId, entries, {
      projectId: pf,
      workspacePath: options?.workspace,
    });
    if (resolved && entryById.has(resolved.id)) {
      selectedEntry = resolved;
    }
  }
  if (!selectedEntry && filtered[0]) {
    selectedEntry = entryById.get(filtered[0].id) ?? null;
  }

  let selected: HydratedMockup | null = null;
  if (selectedEntry) {
    const activePrompt =
      options?.activePrompts?.find(
        (p) =>
          p.status === "pending" &&
          ((p.mockupId &&
            p.mockupId.toLowerCase() === selectedEntry!.id.toLowerCase()) ||
            (p.mockupSlug &&
              p.mockupSlug.toLowerCase() === selectedEntry!.slug.toLowerCase())),
      ) ?? null;
    selected = await hydrateMockup(selectedEntry, true, {
      includeChat: true,
      activePrompt,
    });
  }

  return {
    mockups: filtered,
    projects,
    selected,
    server_time: new Date().toTimeString().slice(0, 8),
  };
}

export async function resolveMockupAsset(
  absDir: string,
  relAsset: string,
): Promise<{ status: 200 | 403 | 404; filePath?: string }> {
  const raw = String(relAsset || "")
    .trim()
    .replace(/\\/g, "/");
  if (
    !raw ||
    raw.includes("\u0000") ||
    raw.startsWith("/") ||
    /^[A-Za-z]:/.test(raw)
  ) {
    return { status: 403 };
  }
  const parts = raw.split("/");
  if (parts.some((p) => p === ".." || p === "")) {
    return { status: 403 };
  }

  const base = path.resolve(absDir);
  const target = path.resolve(base, raw);
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { status: 403 };
  }

  try {
    const st = await fs.lstat(target);
    if (st.isSymbolicLink()) return { status: 403 };
    if (!st.isFile()) return { status: 404 };
    const realBase = await fs.realpath(base);
    const realTarget = await fs.realpath(target);
    if (!pathMatchesRoot(realTarget, realBase)) {
      return { status: 403 };
    }
    return { status: 200, filePath: target };
  } catch {
    return { status: 404 };
  }
}

export async function appendMockupFeedback(
  absDir: string,
  input: { note: string; view?: string },
): Promise<{ path: string; feedback: string }> {
  const note = input.note.trim();
  if (!note) {
    throw new Error("Feedback note must not be empty");
  }
  const view =
    (input.view ?? "default").replace(/[\r\n]+/g, " ").trim() || "default";
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const fbPath = path.join(absDir, "FEEDBACK.md");
  const block = `\n## ${ts} (${view})\n\n${note}\n`;
  const feedback = await withFileLock(
    path.join(absDir, MOCKUP_CHAT_LOCK_TARGET),
    async () => {
      await fs.appendFile(fbPath, block, "utf8");
      return fs.readFile(fbPath, "utf8");
    },
  );
  return { path: fbPath, feedback };
}
