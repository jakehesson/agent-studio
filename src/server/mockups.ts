import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listProjects } from "../board/registry.js";
import { withFileLock } from "../models/store.js";
import {
  deriveMockupSlug,
  type MockupAgentActivity,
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
const STUB_READ_BYTES = 2048;
export const MOCKUP_STUB_COMMENT = "<!-- agent-studio:stub -->";
const MOCKUP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class MockupStubError extends Error {
  readonly statusCode: 400 | 403;

  constructor(message: string, statusCode: 400 | 403 = 400) {
    super(message);
    this.name = "MockupStubError";
    this.statusCode = statusCode;
  }
}

export async function detectMockupStub(filePath: string): Promise<boolean> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const buf = Buffer.allocUnsafe(STUB_READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, STUB_READ_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.toString("utf8", 0, bytesRead);
    return (
      head.includes(MOCKUP_STUB_COMMENT) ||
      /data-agent-studio-stub\s*=\s*["']true["']/i.test(head)
    );
  } catch {
    return false;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

export interface MockupEntry {
  id: string;
  slug: string;
  project: string;
  project_name: string;
  rel_path: string;
  file_path: string;
  abs_dir: string;
  scan_root?: string;
  is_stub?: boolean;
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
  is_stub?: boolean;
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
  activity?: MockupAgentActivity | null;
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
          is_stub: await detectMockupStub(absFile),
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
    activity?: MockupAgentActivity | null;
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

  const isStub = await detectMockupStub(entry.file_path);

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
    is_stub: isStub,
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
  if (options?.activity !== undefined) {
    hydrated.activity = options.activity;
  }
  return hydrated;
}

export async function discoverMockups(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
  workspace?: string;
  project?: string;
  ide?: string;
  selectedId?: string;
  activePrompts?: PendingHumanPrompt[];
  getActivity?: (mockupId: string, ide?: string) => MockupAgentActivity | null;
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
  const rawFiltered =
    pf && pf.toUpperCase() !== "ALL"
      ? allItems.filter(
          (m) =>
            m.project.toLowerCase() === pf.toLowerCase() ||
            m.project_name.toLowerCase() === pf.toLowerCase(),
        )
      : allItems;
  const filtered = options?.getActivity
    ? rawFiltered.map((m) => ({
        ...m,
        activity: options.getActivity!(m.id, options.ide) ?? null,
      }))
    : rawFiltered;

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
      ...(options?.getActivity
        ? { activity: options.getActivity(selectedEntry.id, options.ide) ?? null }
        : {}),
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

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildMockupStubHtml(opts: {
  slug: string;
  title?: string;
  summary?: string;
}): string {
  const displayTitle = opts.title?.trim() || opts.slug;
  const escapedTitle = escapeHtml(displayTitle);
  const escapedSlug = escapeHtml(opts.slug);
  const summaryText = opts.summary?.trim();
  const summaryBlock = summaryText
    ? `\n        <p class="stub-summary">${escapeHtml(summaryText)}</p>`
    : "";

  return `${MOCKUP_STUB_COMMENT}
<!doctype html>
<html lang="en" data-agent-studio-stub="true">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${escapedTitle} — Drafting Stub</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8fafc;
        --card: #ffffff;
        --border: rgba(15, 23, 42, 0.12);
        --text: #0f172a;
        --muted: #475569;
        --accent: #0284c7;
        --accent-soft: rgba(2, 132, 199, 0.12);
        --skeleton: rgba(148, 163, 184, 0.22);
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b1120;
          --card: #111827;
          --border: rgba(148, 163, 184, 0.18);
          --text: #f1f5f9;
          --muted: #94a3b8;
          --accent: #38bdf8;
          --accent-soft: rgba(56, 189, 248, 0.14);
          --skeleton: rgba(148, 163, 184, 0.16);
        }
      }
      * {
        box-sizing: border-box;
      }
      html, body {
        margin: 0;
        min-height: 100dvh;
        background: var(--bg);
        color: var(--text);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        line-height: 1.5;
      }
      .stub-shell {
        min-height: 100dvh;
        display: grid;
        place-items: center;
        padding: clamp(1rem, 4vw, 2.5rem);
      }
      .stub-card {
        width: min(640px, 100%);
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 16px;
        padding: clamp(1.25rem, 3vw, 2rem);
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
      }
      .stub-badge {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.25rem 0.7rem;
        border-radius: 999px;
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--accent);
        background: var(--accent-soft);
      }
      .stub-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: var(--accent);
        animation: stubPulse 1.6s ease-in-out infinite;
      }
      h1 {
        margin: 0.85rem 0 0.35rem;
        font-size: clamp(1.25rem, 2.5vw, 1.6rem);
        line-height: 1.25;
      }
      .stub-meta {
        margin: 0;
        font-size: 0.85rem;
        color: var(--muted);
      }
      .stub-summary {
        margin: 0.9rem 0 0;
        color: var(--text);
        font-size: 0.95rem;
      }
      .stub-hint {
        margin: 1rem 0 1.25rem;
        font-size: 0.9rem;
        color: var(--muted);
      }
      .stub-wireframe {
        display: grid;
        gap: 0.65rem;
      }
      .stub-bar {
        height: 14px;
        border-radius: 8px;
        background: var(--skeleton);
      }
      .stub-bar.wide { width: 100%; height: 42px; }
      .stub-bar.med { width: 72%; }
      .stub-bar.short { width: 46%; }
      @keyframes stubPulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.85); }
      }
      @media (prefers-reduced-motion: reduce) {
        .stub-dot {
          animation: none;
        }
      }
    </style>
  </head>
  <body>
    <main class="stub-shell">
      <section class="stub-card" aria-live="polite">
        <span class="stub-badge">
          <span class="stub-dot" aria-hidden="true"></span>
          Drafting initial mockup…
        </span>
        <h1>${escapedTitle}</h1>
        <p class="stub-meta">Slug: <code>${escapedSlug}</code></p>${summaryBlock}
        <p class="stub-hint">
          Drafting initial mockup… Stay in Mockup Chat for live updates.
        </p>
        <div class="stub-wireframe" aria-hidden="true">
          <div class="stub-bar wide"></div>
          <div class="stub-bar med"></div>
          <div class="stub-bar short"></div>
        </div>
      </section>
    </main>
  </body>
</html>
`;
}

export async function createMockupStub(
  workspaceRoot: string,
  opts: {
    slug: string;
    title?: string;
    summary?: string;
    mockupsDirs?: string[];
  },
): Promise<{
  created: boolean;
  filePath: string;
  relPath: string;
  slug: string;
  isStub: boolean;
}> {
  const rawSlug = String(opts.slug ?? "").trim();
  if (!rawSlug) {
    throw new MockupStubError("Mockup slug must not be empty", 400);
  }
  if (
    rawSlug.includes("\u0000") ||
    rawSlug.includes("..") ||
    rawSlug.includes("/") ||
    rawSlug.includes("\\") ||
    /^[A-Za-z]:/.test(rawSlug) ||
    path.isAbsolute(rawSlug)
  ) {
    throw new MockupStubError("Forbidden mockup slug path characters", 403);
  }
  const slug = rawSlug.toLowerCase().replace(/\s+/g, "-").replace(/-+/g, "-");
  if (!MOCKUP_SLUG_RE.test(slug)) {
    throw new MockupStubError(
      "Invalid mockup slug: must match ^[a-z0-9][a-z0-9_-]{0,63}$",
      400,
    );
  }

  const wsRoot = path.resolve(workspaceRoot);
  if (
    !wsRoot ||
    wsRoot === path.parse(wsRoot).root ||
    wsRoot.toLowerCase() === path.resolve(os.homedir()).toLowerCase()
  ) {
    throw new MockupStubError("Unsafe workspace root for mockup stub", 403);
  }

  let primaryDirConfig = opts.mockupsDirs?.[0]?.trim();
  if (!primaryDirConfig) {
    try {
      const teamYamlRaw = await fs.readFile(
        path.join(wsRoot, ".agent-team", "team.yaml"),
        "utf8",
      );
      const manifest = parseTeamYaml(teamYamlRaw);
      primaryDirConfig = manifest.project.mockupsDirs?.[0]?.trim();
    } catch {
      // fallback to default docs/mockups
    }
  }
  const relOrPrimary = primaryDirConfig || "docs/mockups";
  if (relOrPrimary.includes("\u0000") || relOrPrimary.split(/[\\/]/).includes("..")) {
    throw new MockupStubError("Forbidden primary mockups directory", 403);
  }

  const primaryMockupsDir = path.resolve(wsRoot, relOrPrimary);
  if (!pathMatchesRoot(primaryMockupsDir, wsRoot)) {
    throw new MockupStubError(
      "Configured mockups directory escapes workspace root",
      403,
    );
  }

  const targetDir = path.resolve(primaryMockupsDir, slug);
  const targetFile = path.resolve(targetDir, "mockup.html");
  const relFromPrimary = path.relative(primaryMockupsDir, targetFile);
  if (
    !relFromPrimary ||
    relFromPrimary.startsWith("..") ||
    path.isAbsolute(relFromPrimary) ||
    !pathMatchesRoot(targetDir, primaryMockupsDir)
  ) {
    throw new MockupStubError("Mockup stub target escapes primary mockups dir", 403);
  }

  const relPath = path.relative(wsRoot, targetFile).replace(/\\/g, "/");

  // Ensure existing path segments inside workspace are not symlinks
  const realWsRoot = await fs.realpath(wsRoot).catch(() => wsRoot);
  try {
    const primaryLstat = await fs.lstat(primaryMockupsDir);
    if (primaryLstat.isSymbolicLink() || !primaryLstat.isDirectory()) {
      throw new MockupStubError("Primary mockups directory must not be a symlink", 403);
    }
    const realPrimary = await fs.realpath(primaryMockupsDir);
    if (!pathMatchesRoot(realPrimary, realWsRoot)) {
      throw new MockupStubError("Primary mockups directory escapes workspace", 403);
    }
  } catch (err) {
    if (err instanceof MockupStubError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  try {
    const dirLstat = await fs.lstat(targetDir);
    if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
      throw new MockupStubError("Mockup directory must not be a symlink", 403);
    }
  } catch (err) {
    if (err instanceof MockupStubError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  try {
    const fileLstat = await fs.lstat(targetFile);
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
      throw new MockupStubError("Mockup target must be a regular file", 403);
    }
    const realPrimary = await fs.realpath(primaryMockupsDir);
    const realFile = await fs.realpath(targetFile);
    if (!pathMatchesRoot(realFile, realPrimary)) {
      throw new MockupStubError("Mockup file escapes primary mockups directory", 403);
    }
    const isStub = await detectMockupStub(targetFile);
    return {
      created: false,
      filePath: targetFile,
      relPath,
      slug,
      isStub,
    };
  } catch (err) {
    if (err instanceof MockupStubError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  // Walk up from targetDir to nearest existing ancestor and verify realpath stays inside workspace
  let probeDir = targetDir;
  while (true) {
    try {
      const ancLstat = await fs.lstat(probeDir);
      if (ancLstat.isSymbolicLink() || !ancLstat.isDirectory()) {
        throw new MockupStubError("Mockup ancestor directory must not be a symlink", 403);
      }
      const realAnc = await fs.realpath(probeDir);
      if (!pathMatchesRoot(realAnc, realWsRoot)) {
        throw new MockupStubError("Mockup ancestor directory escapes workspace root", 403);
      }
      break;
    } catch (err) {
      if (err instanceof MockupStubError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      const parent = path.dirname(probeDir);
      if (parent === probeDir || !pathMatchesRoot(parent, wsRoot)) {
        throw new MockupStubError("Mockup ancestor directory escapes workspace root", 403);
      }
      probeDir = parent;
    }
  }

  await fs.mkdir(targetDir, { recursive: true });
  const realPrimaryAfter = await fs.realpath(primaryMockupsDir);
  const realTargetDirAfter = await fs.realpath(targetDir);
  if (
    !pathMatchesRoot(realPrimaryAfter, realWsRoot) ||
    !pathMatchesRoot(realTargetDirAfter, realPrimaryAfter)
  ) {
    throw new MockupStubError("Mockup directory escapes primary mockups directory", 403);
  }

  const html = buildMockupStubHtml({
    slug,
    title: opts.title,
    summary: opts.summary,
  });

  try {
    await fs.writeFile(targetFile, html, { encoding: "utf8", flag: "wx" });
    return {
      created: true,
      filePath: targetFile,
      relPath,
      slug,
      isStub: true,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      const isStub = await detectMockupStub(targetFile);
      return {
        created: false,
        filePath: targetFile,
        relPath,
        slug,
        isStub,
      };
    }
    throw err;
  }
}

export async function listConfiguredMockupWatchDirs(options?: {
  extraMockupDirs?: string[];
  workspaceRoots?: string[];
}): Promise<string[]> {
  const dirs: string[] = [];
  const seen = new Set<string>();

  const pushExistingDir = async (candidate: string): Promise<void> => {
    const resolved = path.resolve(candidate);
    const key = normalizeWsPath(resolved);
    if (seen.has(key)) return;
    try {
      const st = await fs.stat(resolved);
      if (st.isDirectory() && (await isSafeScanRoot(resolved))) {
        seen.add(key);
        dirs.push(resolved);
      }
    } catch {
      // ignore missing
    }
  };

  const pushRootAndMockupDirs = async (
    rootDir: string,
    teamPath?: string,
  ): Promise<void> => {
    if (!(await isSafeScanRoot(rootDir))) return;
    const mockDirs = await readManifestMockupDirs(rootDir, teamPath);
    const effective =
      mockDirs.length > 0
        ? mockDirs
        : [path.resolve(rootDir, "docs", "mockups")];
    for (const d of effective) {
      await pushExistingDir(d);
      // Also watch existing immediate parent (e.g. docs/) or root so creating docs/mockups/slug triggers
      const parent = path.dirname(d);
      if (pathMatchesRoot(parent, rootDir)) {
        await pushExistingDir(parent);
      }
    }
    await pushExistingDir(rootDir);
  };

  for (const d of options?.extraMockupDirs ?? []) {
    await pushExistingDir(d);
    try {
      const children = await fs.readdir(path.resolve(d), { withFileTypes: true });
      for (const ch of children) {
        if (ch.isDirectory() && !ch.name.startsWith(".") && !SKIP_DIRS.has(ch.name.toLowerCase())) {
          await pushExistingDir(path.join(d, ch.name));
        }
      }
    } catch {
      // ignore
    }
  }
  for (const proj of listProjects()) {
    await pushRootAndMockupDirs(proj.root, proj.teamPath);
  }
  for (const ws of options?.workspaceRoots ?? []) {
    await pushRootAndMockupDirs(ws);
  }
  return dirs;
}
