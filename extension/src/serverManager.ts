import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { isTrustedAgentStudioHomePath, resolveTrustedAgentStudioHome } from "./cliShim";
import {
  buildScopedBoardQueryString,
  buildScopedSessionsQueryString,
  buildScopedViewUrl,
  detectHostIdeFromAppName,
  getHostIdeDisplayName,
  normalizeWorkspacePath,
  type HostIde,
  type StudioView,
} from "./scoping";

export type { HostIde };

export type ServerMode = "external" | "managed" | "offline";

export interface ServerConfig {
  port: number;
  host: string;
  autoStart: boolean;
  externalUrl: string;
  mcpAutoRegister: boolean;
  inheritGithubToken?: boolean;
}

export interface RuntimeServerTokenRecord {
  service: "agent-studio";
  version: string;
  pid: number;
  port: number;
  host: string;
  token: string;
  startedAt: string;
}

const MAX_RUNTIME_TOKEN_FILE_BYTES = 16 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_CHILD_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PATHEXT",
  "USERNAME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "COLORTERM",
  "ELECTRON_RUN_AS_NODE",
]);

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      LOOPBACK_HOSTS.has(host) ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

export function isLocalDaemonStale(params: {
  healthVersion?: string;
  extensionVersion?: string;
  daemonStartedAt?: string;
  bundledCliMtimeMs?: number;
}): { stale: boolean; reason?: string } {
  const healthVersion = params.healthVersion?.trim();
  const extensionVersion = params.extensionVersion?.trim();
  if (healthVersion && extensionVersion && healthVersion !== extensionVersion) {
    return { stale: true, reason: "version-mismatch" };
  }
  if (
    params.daemonStartedAt &&
    typeof params.bundledCliMtimeMs === "number" &&
    Number.isFinite(params.bundledCliMtimeMs)
  ) {
    const startedMs = Date.parse(params.daemonStartedAt);
    if (
      Number.isFinite(startedMs) &&
      startedMs + 1000 < params.bundledCliMtimeMs
    ) {
      return { stale: true, reason: "bundle-newer" };
    }
  }
  return { stale: false };
}

export function validateExternalUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return { ok: true, url: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Invalid externalUrl: ${trimmed}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "externalUrl must not contain embedded credentials." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "externalUrl must not contain query or hash fragments." };
  }
  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  if (protocol === "https:") {
    return { ok: true, url: trimmed };
  }
  if (protocol === "http:" && LOOPBACK_HOSTS.has(hostname)) {
    return { ok: true, url: trimmed };
  }
  return {
    ok: false,
    reason: `Blocked unsafe externalUrl scheme/host (${protocol}//${hostname}); only https: or loopback http: is allowed.`,
  };
}

export function validateBindHost(
  raw: string,
): { ok: true; host: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, host: "127.0.0.1" };
  }
  if (trimmed.length > 253 || /\s/.test(trimmed) || trimmed.includes("..")) {
    return { ok: false, reason: `Invalid bind host: ${trimmed}` };
  }
  if (!/^(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9._:-]+)$/.test(trimmed)) {
    return { ok: false, reason: `Invalid bind host characters: ${trimmed}` };
  }
  return { ok: true, host: trimmed };
}

export function computeHealthProofHex(token: string, challenge: string): string {
  return crypto
    .createHmac("sha256", token)
    .update(`agent-studio-health:${challenge}`)
    .digest("hex");
}

export function verifyHealthProof(
  token: string,
  challenge: string,
  proof: string,
): boolean {
  if (!token || !challenge || typeof proof !== "string" || !proof) {
    return false;
  }
  const expected = computeHealthProofHex(token, challenge);
  const actualBuf = Buffer.from(proof, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  return (
    actualBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(actualBuf, expectedBuf)
  );
}

export function buildSafeChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  opts?: {
    isElectron?: boolean;
    inheritGithubToken?: boolean;
    authToken?: string;
    workspaceRoot?: string;
  },
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (typeof val !== "string") continue;
    const upper = key.toUpperCase();
    if (upper === "GITHUB_TOKEN" || upper === "GH_TOKEN") {
      if (opts?.inheritGithubToken === true) {
        out[upper] = val;
      }
      continue;
    }
    if (upper === "AGENT_STUDIO_TOKEN") {
      continue;
    }
    if (upper === "AGENT_STUDIO_HOME") {
      if (isTrustedAgentStudioHomePath(val, opts?.workspaceRoot)) {
        out.AGENT_STUDIO_HOME = val;
      }
      continue;
    }
    if (
      ALLOWED_CHILD_ENV_KEYS.has(upper) ||
      upper.startsWith("LC_") ||
      upper.startsWith("AGENT_STUDIO_")
    ) {
      out[upper === "PATH" ? "PATH" : key] = val;
    }
  }
  if (opts?.isElectron) {
    out.ELECTRON_RUN_AS_NODE = "1";
  }
  if (opts?.authToken) {
    out.AGENT_STUDIO_TOKEN = opts.authToken;
  }
  return out;
}

export function readRuntimeServerTokenRecord(
  port: number,
  workspaceRoot?: string,
): RuntimeServerTokenRecord | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const homeDir = resolveTrustedAgentStudioHome(undefined, workspaceRoot);
  const runDir = path.join(homeDir, "run");
  const tokenPath = path.join(runDir, `server-${port}.json`);
  try {
    for (const dir of [homeDir, runDir]) {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return null;
      }
    }
    const st = fs.lstatSync(tokenPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RUNTIME_TOKEN_FILE_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      rec.service !== "agent-studio" ||
      rec.port !== port ||
      typeof rec.pid !== "number" ||
      !Number.isInteger(rec.pid) ||
      rec.pid <= 0 ||
      typeof rec.token !== "string" ||
      rec.token.trim().length === 0 ||
      /\s/.test(rec.token) ||
      typeof rec.host !== "string" ||
      typeof rec.version !== "string" ||
      typeof rec.startedAt !== "string"
    ) {
      return null;
    }
    return {
      service: "agent-studio",
      version: rec.version,
      pid: rec.pid,
      port: rec.port,
      host: rec.host,
      token: rec.token,
      startedAt: rec.startedAt,
    };
  } catch {
    return null;
  }
}

export interface ServerStatus {
  mode: ServerMode;
  online: boolean;
  localBaseUrl: string;
  browserBaseUrl: string;
  port: number;
}

export interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type WorkspaceSetupState =
  | "configured"
  | "board_only"
  | "manifest_invalid"
  | "unconfigured";

export interface ExtensionWorkspaceStatus {
  state: WorkspaceSetupState;
  configured: boolean;
  boardAvailable: boolean;
  workspaceRoot?: string;
  matchedRoot?: string | null;
  hasAgentTeamDir: boolean;
  hasTeamYaml: boolean;
  teamYamlValid?: boolean;
  teamYamlError?: string;
  hasBoardFile: boolean;
  projectId: string | null;
  projectTitle: string | null;
  friendlyMessage: string;
}

function readTeamYamlMetadata(teamYamlPath: string): {
  valid: boolean;
  projectId: string | null;
  projectTitle: string | null;
  configuredBoardPath: string | null;
  error?: string;
} {
  try {
    const text = fs.readFileSync(teamYamlPath, "utf8");
    if (!text.trim()) {
      return {
        valid: false,
        projectId: null,
        projectTitle: null,
        configuredBoardPath: null,
        error: "team.yaml is empty.",
      };
    }
    const idMatch = text.match(
      /^project:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+id:\s*["']?([a-zA-Z0-9._-]+)["']?/m,
    );
    const titleMatch = text.match(
      /^project:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+title:\s*["']?([^\r\n"']+)["']?/m,
    );
    const boardPathMatch = text.match(
      /^workflow:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+boardPath:\s*["']?([^\r\n"'#]+)["']?/m,
    );
    const projectId = idMatch?.[1]?.trim() ?? null;
    const projectTitle = titleMatch?.[1]?.trim() ?? null;
    const configuredBoardPath = boardPathMatch?.[1]?.trim() || null;
    if (!projectId) {
      return {
        valid: false,
        projectId: null,
        projectTitle,
        configuredBoardPath,
        error: "Missing or invalid project.id in team.yaml.",
      };
    }
    return {
      valid: true,
      projectId,
      projectTitle,
      configuredBoardPath,
    };
  } catch (err) {
    return {
      valid: false,
      projectId: null,
      projectTitle: null,
      configuredBoardPath: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveConfiguredBoardPath(
  workspaceRoot: string,
  configuredBoardPath: string | null,
): string {
  const defaultBoardPath = path.join(workspaceRoot, "pipeline", "board.json");
  if (!configuredBoardPath) {
    return defaultBoardPath;
  }
  const absRoot = path.resolve(workspaceRoot);
  const candidate = path.resolve(absRoot, configuredBoardPath);
  const rel = path.relative(absRoot, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return defaultBoardPath;
  }
  return candidate;
}

function readBoardProjectId(boardPath: string): string | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(boardPath, "utf8"),
    ) as Record<string, unknown>;
    return typeof parsed.project === "string" && parsed.project.trim()
      ? parsed.project.trim()
      : null;
  } catch {
    return null;
  }
}

/**
 * Fast local filesystem inspection of workspace Agent Studio setup state.
 * Used for offline fallback and pre-CLI command guards.
 */
export function inspectLocalWorkspaceConfigured(
  workspaceRoot: string | undefined,
): ExtensionWorkspaceStatus {
  const normRoot = normalizeWorkspacePath(workspaceRoot);
  if (!workspaceRoot || !normRoot) {
    return {
      state: "unconfigured",
      configured: false,
      boardAvailable: false,
      workspaceRoot: undefined,
      matchedRoot: null,
      hasAgentTeamDir: false,
      hasTeamYaml: false,
      hasBoardFile: false,
      projectId: null,
      projectTitle: null,
      friendlyMessage: "No workspace folder is currently open.",
    };
  }

  const label = path.basename(workspaceRoot) || normRoot;
  const agentTeamDir = path.join(workspaceRoot, ".agent-team");
  const teamYamlPath = path.join(agentTeamDir, "team.yaml");

  const hasAgentTeamDir = fs.existsSync(agentTeamDir);
  const hasTeamYaml = fs.existsSync(teamYamlPath);

  if (hasTeamYaml) {
    const meta = readTeamYamlMetadata(teamYamlPath);
    const boardPath = resolveConfiguredBoardPath(
      workspaceRoot,
      meta.configuredBoardPath,
    );
    const hasBoardFile = fs.existsSync(boardPath);
    const boardProjectId = hasBoardFile ? readBoardProjectId(boardPath) : null;
    if (!meta.valid) {
      return {
        state: "manifest_invalid",
        configured: false,
        boardAvailable: hasBoardFile,
        workspaceRoot: normRoot,
        matchedRoot: normRoot,
        hasAgentTeamDir,
        hasTeamYaml: true,
        teamYamlValid: false,
        teamYamlError: meta.error,
        hasBoardFile,
        projectId: meta.projectId ?? boardProjectId,
        projectTitle: meta.projectTitle,
        friendlyMessage: `Workspace '${label}' has an invalid .agent-team/team.yaml manifest.`,
      };
    }
    return {
      state: "configured",
      configured: true,
      boardAvailable: hasBoardFile,
      workspaceRoot: normRoot,
      matchedRoot: normRoot,
      hasAgentTeamDir,
      hasTeamYaml: true,
      teamYamlValid: true,
      hasBoardFile,
      projectId: meta.projectId ?? boardProjectId,
      projectTitle: meta.projectTitle,
      friendlyMessage: `Workspace '${label}' is configured for Agent Studio.`,
    };
  }

  const defaultBoardPath = path.join(workspaceRoot, "pipeline", "board.json");
  const hasBoardFile = fs.existsSync(defaultBoardPath);
  if (hasBoardFile) {
    const boardProjectId = readBoardProjectId(defaultBoardPath);
    return {
      state: "board_only",
      configured: false,
      boardAvailable: true,
      workspaceRoot: normRoot,
      matchedRoot: normRoot,
      hasAgentTeamDir,
      hasTeamYaml: false,
      hasBoardFile: true,
      projectId: boardProjectId,
      projectTitle: null,
      friendlyMessage: `Workspace '${label}' has pipeline/board.json but .agent-team/team.yaml is not yet set up.`,
    };
  }

  return {
    state: "unconfigured",
    configured: false,
    boardAvailable: false,
    workspaceRoot: normRoot,
    matchedRoot: null,
    hasAgentTeamDir,
    hasTeamYaml: false,
    hasBoardFile: false,
    projectId: null,
    projectTitle: null,
    friendlyMessage: `Workspace '${label}' is not yet set up for Agent Studio.`,
  };
}

export class ServerManager implements vscode.Disposable {
  private child: ChildProcess | null = null;
  private mode: ServerMode = "offline";
  private startingPromise: Promise<ServerStatus> | null = null;
  private managedAuthToken: string | undefined;
  private activeAuthToken: string | undefined;
  private externalAuthToken: string | undefined;
  private warnedInvalidHost: string | undefined;
  private warnedInvalidExternalUrl: string | undefined;
  private promptedExternalAuth = false;
  private lastHealthInfo:
    | { baseUrl: string; version?: string; verifiedAt: number }
    | undefined;
  private readonly onStatusChangedEmitter = new vscode.EventEmitter<ServerStatus>();
  public readonly onStatusChanged = this.onStatusChangedEmitter.event;
  private readonly onWorkspaceChangedEmitter = new vscode.EventEmitter<void>();
  public readonly onWorkspaceChanged = this.onWorkspaceChangedEmitter.event;

  public notifyWorkspaceChanged(): void {
    this.onWorkspaceChangedEmitter.fire();
  }

  constructor(
    private readonly extensionPath: string,
    private readonly output: vscode.OutputChannel,
    private readonly secrets?: vscode.SecretStorage,
    private readonly extensionVersionOverride?: string,
  ) {}

  public isWorkspaceTrusted(): boolean {
    return vscode.workspace?.isTrusted !== false;
  }

  public getConfig(): ServerConfig {
    const cfg = vscode.workspace.getConfiguration("agentStudio");
    const rawPort = cfg.get<number>("port", 8767);
    const port =
      typeof rawPort === "number" &&
      Number.isFinite(rawPort) &&
      rawPort >= 1 &&
      rawPort <= 65535
        ? Math.floor(rawPort)
        : 8767;
    const rawHost = cfg.get<string>("host", "127.0.0.1") || "127.0.0.1";
    const hostCheck = validateBindHost(rawHost);
    const host = hostCheck.ok ? hostCheck.host : "127.0.0.1";
    if (!hostCheck.ok && this.warnedInvalidHost !== rawHost) {
      this.warnedInvalidHost = rawHost;
      this.output.appendLine(`[server] ${hostCheck.reason}; falling back to 127.0.0.1.`);
    }
    const autoStart = cfg.get<boolean>("autoStart", true);
    const rawExternalUrl = cfg.get<string>("externalUrl", "") || "";
    const externalCheck = validateExternalUrl(rawExternalUrl);
    const externalUrl = externalCheck.ok ? externalCheck.url : "";
    if (!externalCheck.ok && this.warnedInvalidExternalUrl !== rawExternalUrl) {
      this.warnedInvalidExternalUrl = rawExternalUrl;
      this.output.appendLine(`[server] ${externalCheck.reason}`);
    }
    const mcpAutoRegister = cfg.get<boolean>("mcpAutoRegister", true);
    const inheritGithubToken = cfg.get<boolean>("inheritGithubToken", false) === true;
    return {
      port,
      host,
      autoStart,
      externalUrl,
      mcpAutoRegister,
      inheritGithubToken,
    };
  }

  public getStudioCliPath(): string {
    return path.join(this.extensionPath, "dist", "studio-cli.mjs");
  }

  public getConfiguredExternalUrl(): string {
    return this.getConfig().externalUrl;
  }

  public getExtensionVersion(): string | undefined {
    if (this.extensionVersionOverride?.trim()) {
      return this.extensionVersionOverride.trim();
    }
    try {
      const pkgPath = path.join(this.extensionPath, "package.json");
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        version?: unknown;
      };
      return typeof parsed.version === "string" && parsed.version.trim()
        ? parsed.version.trim()
        : undefined;
    } catch {
      return undefined;
    }
  }

  private getBundledCliMtimeMs(): number | undefined {
    try {
      const st = fs.statSync(this.getStudioCliPath());
      return st.isFile() && Number.isFinite(st.mtimeMs) ? st.mtimeMs : undefined;
    } catch {
      return undefined;
    }
  }

  public getWebDir(): string {
    return path.join(this.extensionPath, "dist", "web");
  }

  public getNodeCommand(opts?: {
    authToken?: string;
  }): { command: string; env: NodeJS.ProcessEnv } {
    const cfg = this.getConfig();
    const isElectron = Boolean(
      (process.versions as Record<string, string | undefined>).electron,
    );
    const env = buildSafeChildEnv(process.env, {
      isElectron,
      inheritGithubToken: cfg.inheritGithubToken === true,
      authToken: opts?.authToken,
      workspaceRoot: this.getPrimaryWorkspaceRoot(),
    });

    if (process.execPath && path.isAbsolute(process.execPath) && fs.existsSync(process.execPath)) {
      return {
        command: process.execPath,
        env,
      };
    }

    const binName = process.platform === "win32" ? "node.exe" : "node";
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      const trimmed = dir.trim();
      if (!trimmed || !path.isAbsolute(trimmed)) continue;
      const candidate = path.join(trimmed, binName);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { command: candidate, env: buildSafeChildEnv(process.env, {
            isElectron: false,
            inheritGithubToken: cfg.inheritGithubToken === true,
            authToken: opts?.authToken,
            workspaceRoot: this.getPrimaryWorkspaceRoot(),
          }) };
        }
      } catch {
        // ignore invalid PATH entries
      }
    }

    throw new Error("Unable to locate an absolute Node.js/Electron executable.");
  }

  public getAuthToken(): string | undefined {
    if (this.mode === "external" && this.externalAuthToken) {
      return this.externalAuthToken;
    }
    if (this.activeAuthToken) {
      return this.activeAuthToken;
    }
    if (this.managedAuthToken) {
      return this.managedAuthToken;
    }
    const cfg = this.getConfig();
    return readRuntimeServerTokenRecord(
      cfg.port,
      this.getPrimaryWorkspaceRoot(),
    )?.token;
  }

  public getAuthHeaders(): Record<string, string> {
    const token = this.getAuthToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  public async setExternalAuthToken(token: string | undefined): Promise<void> {
    const clean = token?.trim() || undefined;
    this.externalAuthToken = clean;
    this.promptedExternalAuth = false;
    if (this.secrets) {
      if (clean) {
        await this.secrets.store("agentStudio.externalToken", clean);
      } else {
        await this.secrets.delete("agentStudio.externalToken");
      }
    }
  }

  private async getExternalAuthToken(): Promise<string | undefined> {
    if (this.externalAuthToken) {
      return this.externalAuthToken;
    }
    if (this.secrets) {
      try {
        const stored = await this.secrets.get("agentStudio.externalToken");
        const clean = stored?.trim() || undefined;
        if (clean) {
          this.externalAuthToken = clean;
          return clean;
        }
      } catch {
        // ignore secret storage errors
      }
    }
    return undefined;
  }

  private promptExternalTokenOnce(): void {
    if (this.promptedExternalAuth) return;
    this.promptedExternalAuth = true;
    void vscode.window
      .showWarningMessage(
        "Agent Studio externalUrl requires an access token.",
        "Set External Token",
      )
      .then((choice) => {
        if (choice === "Set External Token") {
          void vscode.commands.executeCommand("agentStudio.setExternalToken");
        }
      });
  }

  private getAuthHeadersForBase(baseUrl: string): Record<string, string> {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const cfg = this.getConfig();
    const localBase = this.getLocalBaseUrl();
    if (cfg.externalUrl && cleanBase === cfg.externalUrl && cleanBase !== localBase) {
      return this.externalAuthToken
        ? { Authorization: `Bearer ${this.externalAuthToken}` }
        : {};
    }
    const localToken =
      this.activeAuthToken ??
      this.managedAuthToken ??
      readRuntimeServerTokenRecord(cfg.port, this.getPrimaryWorkspaceRoot())?.token;
    return localToken ? { Authorization: `Bearer ${localToken}` } : {};
  }

  public getLocalBaseUrl(): string {
    const { port } = this.getConfig();
    return `http://127.0.0.1:${port}`;
  }

  public getBrowserBaseUrl(): string {
    const { externalUrl } = this.getConfig();
    return externalUrl || this.getLocalBaseUrl();
  }

  public getStatus(): ServerStatus {
    const { port } = this.getConfig();
    return {
      mode: this.mode,
      online: this.mode !== "offline",
      localBaseUrl: this.getLocalBaseUrl(),
      browserBaseUrl: this.getBrowserBaseUrl(),
      port,
    };
  }

  public getPrimaryWorkspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  public getNormalizedWorkspaceRoot(): string | undefined {
    return normalizeWorkspacePath(this.getPrimaryWorkspaceRoot());
  }

  public getWorkspaceLabel(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder?.name) return folder.name;
    const root = this.getPrimaryWorkspaceRoot();
    return root ? path.basename(root) : "No workspace";
  }

  public detectHostIde(): HostIde {
    return detectHostIdeFromAppName(vscode.env.appName);
  }

  public getHostIdeDisplayName(): string {
    return getHostIdeDisplayName(this.detectHostIde());
  }

  public buildScopedSessionsQuery(limit?: number): string {
    return buildScopedSessionsQueryString({
      hostIde: this.detectHostIde(),
      workspaceRoot: this.getNormalizedWorkspaceRoot(),
      projectId: this.detectWorkspaceProjectId(),
      limit,
    });
  }

  public buildScopedBoardQuery(projectIdOverride?: string): string | null {
    return buildScopedBoardQueryString({
      projectId: projectIdOverride ?? this.detectWorkspaceProjectId(),
      workspaceRoot: this.getNormalizedWorkspaceRoot(),
    });
  }

  public async fetchWorkspaceStatus(): Promise<ExtensionWorkspaceStatus> {
    const rawRoot = this.getPrimaryWorkspaceRoot();
    const normRoot = this.getNormalizedWorkspaceRoot();
    const localFallback = inspectLocalWorkspaceConfigured(rawRoot);
    if (!normRoot || !this.getStatus().online) {
      return localFallback;
    }

    const res = await this.fetchJson<
      | { ok?: boolean; status?: ExtensionWorkspaceStatus }
      | ExtensionWorkspaceStatus
    >(`/api/workspace/status?workspace=${encodeURIComponent(normRoot)}`, 1500);
    if (!res || typeof res !== "object") {
      return localFallback;
    }

    const candidate =
      "status" in res && res.status && typeof res.status === "object"
        ? res.status
        : (res as ExtensionWorkspaceStatus);
    if (
      typeof candidate.configured === "boolean" &&
      typeof candidate.state === "string"
    ) {
      return {
        ...localFallback,
        ...candidate,
      };
    }
    return localFallback;
  }

  public detectWorkspaceProjectId(): string | undefined {
    const root = this.getPrimaryWorkspaceRoot();
    if (!root) return undefined;

    // 1. Check .agent-team/team.yaml (`project:\n  id: <slug>`)
    const teamYamlPath = path.join(root, ".agent-team", "team.yaml");
    if (fs.existsSync(teamYamlPath)) {
      try {
        const text = fs.readFileSync(teamYamlPath, "utf8");
        const match = text.match(
          /^project:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+id:\s*["']?([a-zA-Z0-9._-]+)["']?/m,
        );
        if (match?.[1]) return match[1].trim();
      } catch {
        // ignore read error
      }
    }

    // 2. Check legacy project.json
    const projectJsonPath = path.join(root, "project.json");
    if (fs.existsSync(projectJsonPath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(projectJsonPath, "utf8"),
        ) as Record<string, unknown>;
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          return parsed.name.trim();
        }
      } catch {
        // ignore
      }
    }

    // 3. Check pipeline/board.json
    const boardPath = path.join(root, "pipeline", "board.json");
    if (fs.existsSync(boardPath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(boardPath, "utf8"),
        ) as Record<string, unknown>;
        if (typeof parsed.project === "string" && parsed.project.trim()) {
          return parsed.project.trim();
        }
      } catch {
        // ignore
      }
    }

    return undefined;
  }

  public buildViewUrl(
    baseUrl: string,
    view?: StudioView,
    projectId?: string,
    opts?: {
      embed?: boolean;
      sessionId?: string;
    },
  ): string {
    const resolvedProject = projectId ?? this.detectWorkspaceProjectId();
    return buildScopedViewUrl({
      baseUrl,
      view,
      projectId: resolvedProject,
      sessionId: opts?.sessionId,
      embed: opts?.embed,
      hostIde: this.detectHostIde(),
      workspaceRoot: this.getNormalizedWorkspaceRoot(),
    });
  }

  public async checkHealth(
    baseUrl = this.getLocalBaseUrl(),
    timeoutMs = 1200,
  ): Promise<boolean> {
    this.lastHealthInfo = undefined;
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const urlCheck = validateExternalUrl(cleanBase);
    if (!urlCheck.ok) {
      return false;
    }
    const cfg = this.getConfig();
    const localBase = this.getLocalBaseUrl();
    const isExternal = Boolean(
      cfg.externalUrl && cleanBase === cfg.externalUrl && cleanBase !== localBase,
    );

    let token: string | undefined;
    if (isExternal) {
      token = await this.getExternalAuthToken();
      if (!token) {
        this.promptExternalTokenOnce();
        return false;
      }
    } else {
      let port = cfg.port;
      try {
        const parsed = new URL(cleanBase);
        if (parsed.port) {
          const parsedPort = Number.parseInt(parsed.port, 10);
          if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
            port = parsedPort;
          }
        }
      } catch {
        return false;
      }
      const runtimeRec = readRuntimeServerTokenRecord(
        port,
        this.getPrimaryWorkspaceRoot(),
      );
      token = runtimeRec?.token ?? (this.child ? this.managedAuthToken : undefined);
      if (!token) {
        return false;
      }
    }

    const challenge = crypto.randomBytes(32).toString("hex");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${cleanBase}/api/health`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Studio-Challenge": challenge,
        },
        signal: controller.signal,
      });
      if (isExternal && res.status === 401) {
        this.promptExternalTokenOnce();
        return false;
      }
      if (!res.ok) {
        return false;
      }
      const body = (await res.json()) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") {
        return false;
      }
      if (body.service !== "agent-studio" || body.authVerified !== true) {
        if (isExternal && body.authRequired === true) {
          this.promptExternalTokenOnce();
        }
        return false;
      }
      if (!isExternal) {
        if (
          typeof body.proof !== "string" ||
          !verifyHealthProof(token, challenge, body.proof)
        ) {
          return false;
        }
        this.activeAuthToken = token;
      } else {
        if (
          typeof body.proof === "string" &&
          !verifyHealthProof(token, challenge, body.proof)
        ) {
          return false;
        }
        this.externalAuthToken = token;
        this.activeAuthToken = token;
      }
      this.lastHealthInfo = {
        baseUrl: cleanBase,
        version:
          typeof body.version === "string" && body.version.trim()
            ? body.version.trim()
            : undefined,
        verifiedAt: Date.now(),
      };
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private getCandidateBases(): string[] {
    const local = this.getLocalBaseUrl();
    const ext = this.getConfig().externalUrl;
    if (this.mode === "external" && ext && ext !== local) {
      return [ext, local];
    }
    return ext && ext !== local ? [local, ext] : [local];
  }

  public async fetchJson<T>(
    endpointPath: string,
    timeoutMs = 2500,
  ): Promise<T | null> {
    const bases = this.getCandidateBases();

    for (const base of bases) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}${endpointPath}`, {
          headers: this.getAuthHeadersForBase(base),
          signal: controller.signal,
        });
        if (res.ok) {
          return (await res.json()) as T;
        }
      } catch {
        // try next base
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  public async postJson<T>(
    endpointPath: string,
    body: unknown,
    timeoutMs = 4000,
  ): Promise<T | null> {
    const bases = this.getCandidateBases();

    for (const base of bases) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}${endpointPath}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.getAuthHeadersForBase(base),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (res.ok) {
          return (await res.json()) as T;
        }
      } catch {
        // try next base
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  public async ensureRunning(forceStart = false): Promise<ServerStatus> {
    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.startingPromise = this.ensureRunningInternal(forceStart).finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  public async shutdownLocalDaemon(
    baseUrl: string,
    port: number,
  ): Promise<boolean> {
    if (!this.isWorkspaceTrusted()) {
      return false;
    }
    const cleanBase = baseUrl.replace(/\/+$/, "");
    if (!isLoopbackUrl(cleanBase)) {
      return false;
    }

    const record = readRuntimeServerTokenRecord(
      port,
      this.getPrimaryWorkspaceRoot(),
    );
    if (!record) {
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    let responseStatus: number | null = null;
    try {
      const res = await fetch(`${cleanBase}/api/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${record.token}`,
        },
        signal: controller.signal,
      });
      responseStatus = res.status;
    } catch {
      responseStatus = null;
    } finally {
      clearTimeout(timer);
    }

    if (responseStatus === 401 || responseStatus === 403) {
      return false;
    }

    if (responseStatus === 404) {
      if (
        !Number.isInteger(record.pid) ||
        record.pid <= 0 ||
        record.pid === process.pid
      ) {
        return false;
      }
      const healthVerified = await this.checkHealth(cleanBase, 1000);
      if (!healthVerified || this.activeAuthToken !== record.token) {
        return false;
      }
      try {
        process.kill(record.pid, "SIGTERM");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ESRCH") {
          return false;
        }
      }
    }

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const stillAlive = await this.checkHealth(cleanBase, 400);
      if (!stillAlive) {
        this.activeAuthToken = undefined;
        this.lastHealthInfo = undefined;
        return true;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    const stopped = !(await this.checkHealth(cleanBase, 400));
    if (stopped) {
      this.activeAuthToken = undefined;
      this.lastHealthInfo = undefined;
    }
    return stopped;
  }

  private async ensureRunningInternal(forceStart: boolean): Promise<ServerStatus> {
    if (!this.isWorkspaceTrusted()) {
      this.setMode("offline");
      this.output.appendLine(
        "[server] Workspace is untrusted; skipping server auto-start and attachment.",
      );
      return this.getStatus();
    }

    const cfg = this.getConfig();
    const localBase = this.getLocalBaseUrl();

    // 1. Probe local port first so we NEVER collide with an existing daemon
    if (await this.checkHealth(localBase, 1200)) {
      if (!this.child) {
        const runtimeRecord = readRuntimeServerTokenRecord(
          cfg.port,
          this.getPrimaryWorkspaceRoot(),
        );
        const staleness = isLocalDaemonStale({
          healthVersion: this.lastHealthInfo?.version,
          extensionVersion: this.getExtensionVersion(),
          daemonStartedAt: runtimeRecord?.startedAt,
          bundledCliMtimeMs: this.getBundledCliMtimeMs(),
        });
        if (staleness.stale && this.isWorkspaceTrusted() && cfg.autoStart) {
          this.output.appendLine(
            `[server] Detected stale local daemon (${staleness.reason}); replacing with current extension bundle...`,
          );
          const stopped = await this.shutdownLocalDaemon(localBase, cfg.port);
          if (stopped) {
            return this.spawnManagedServer();
          }
          this.output.appendLine(
            `[server] Failed to stop stale local daemon on port ${cfg.port}; attaching to existing daemon instead.`,
          );
        }
        this.setMode("external");
        this.output.appendLine(
          `[server] Attached to existing Agent Studio daemon at ${localBase}`,
        );
      } else {
        this.setMode("managed");
      }
      return this.getStatus();
    }

    // 2. If user configured an externalUrl (e.g. Tailscale remote host) and it's healthy, attach
    if (cfg.externalUrl && (await this.checkHealth(cfg.externalUrl, 1200))) {
      this.setMode("external");
      this.output.appendLine(
        `[server] Attached to external Agent Studio server at ${cfg.externalUrl}`,
      );
      return this.getStatus();
    }

    // 3. Respect autoStart unless explicitly triggered by a command
    if (!cfg.autoStart && !forceStart) {
      this.setMode("offline");
      return this.getStatus();
    }

    // 4. Spawn bundled studio-cli.mjs serve
    return this.spawnManagedServer();
  }

  private async spawnManagedServer(): Promise<ServerStatus> {
    if (!this.isWorkspaceTrusted()) {
      this.setMode("offline");
      this.output.appendLine(
        "[server] Workspace is untrusted; refusing to spawn managed server.",
      );
      return this.getStatus();
    }

    const cfg = this.getConfig();
    const cliPath = this.getStudioCliPath();
    const webDir = this.getWebDir();

    if (!fs.existsSync(cliPath)) {
      this.output.appendLine(`[server] Missing bundled CLI at ${cliPath}`);
      this.setMode("offline");
      return this.getStatus();
    }

    this.stopManagedChild();

    const managedToken = crypto.randomBytes(32).toString("base64url");
    this.managedAuthToken = managedToken;
    this.activeAuthToken = managedToken;

    const { command, env } = this.getNodeCommand({ authToken: managedToken });
    const args = [
      cliPath,
      "serve",
      "--host",
      cfg.host,
      "--port",
      String(cfg.port),
      "--web-dir",
      webDir,
    ];

    this.output.appendLine(
      `[server] Starting managed Agent Studio server: ${command} ${args.join(" ")}`,
    );

    const cwd = this.getPrimaryWorkspaceRoot() ?? this.extensionPath;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.output.append(chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.output.append(chunk.toString("utf8"));
    });
    child.on("exit", (code, signal) => {
      this.output.appendLine(
        `[server] Managed server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      if (this.child === child) {
        this.child = null;
        this.managedAuthToken = undefined;
        this.activeAuthToken = undefined;
        this.setMode("offline");
      }
    });
    child.on("error", (err) => {
      this.output.appendLine(`[server] Failed to spawn server: ${err.message}`);
      if (this.child === child) {
        this.child = null;
        this.managedAuthToken = undefined;
        this.activeAuthToken = undefined;
        this.setMode("offline");
      }
    });

    const localBase = this.getLocalBaseUrl();
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (this.child !== child) {
        break;
      }
      if (await this.checkHealth(localBase, 800)) {
        this.setMode("managed");
        this.output.appendLine(`[server] Managed server ready at ${localBase}`);
        return this.getStatus();
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    this.output.appendLine(
      `[server] Timed out waiting for managed server at ${localBase}`,
    );
    this.setMode("offline");
    return this.getStatus();
  }

  public async restart(): Promise<ServerStatus> {
    if (!this.isWorkspaceTrusted()) {
      this.setMode("offline");
      this.output.appendLine(
        "[server] Workspace is untrusted; refusing to restart managed server.",
      );
      return this.getStatus();
    }

    const cfg = this.getConfig();
    const configuredExternalUrl = this.getConfiguredExternalUrl();
    if (configuredExternalUrl) {
      this.output.appendLine(
        "[server] External URL configured; re-checking health instead of restarting remote server.",
      );
      const healthy = await this.checkHealth(configuredExternalUrl, 1200);
      this.setMode(healthy ? "external" : "offline");
      return this.getStatus();
    }

    const localBase = this.getLocalBaseUrl();
    if (
      !this.child &&
      (this.mode === "external" || (await this.checkHealth(localBase, 1200)))
    ) {
      this.output.appendLine(
        `[server] Restarting attached local Agent Studio daemon on port ${cfg.port}...`,
      );
      const stopped = await this.shutdownLocalDaemon(localBase, cfg.port);
      if (!stopped && (await this.checkHealth(localBase, 800))) {
        this.output.appendLine(
          `[server] Failed to stop attached local daemon on port ${cfg.port}; keeping existing attachment.`,
        );
        this.setMode("external");
        return this.getStatus();
      }
      return this.spawnManagedServer();
    }

    this.stopManagedChild();
    return this.spawnManagedServer();
  }

  public async runCli(
    args: string[],
    cwdOrOptions?: string | { cwd?: string; stdinText?: string },
  ): Promise<CliRunResult> {
    if (!this.isWorkspaceTrusted()) {
      throw new Error("Workspace is not trusted; refusing to execute Agent Studio CLI.");
    }
    const cliPath = this.getStudioCliPath();
    if (!fs.existsSync(cliPath)) {
      throw new Error(`Bundled Agent Studio CLI not found at ${cliPath}`);
    }
    const { command, env } = this.getNodeCommand();
    const opts =
      typeof cwdOrOptions === "string" ? { cwd: cwdOrOptions } : cwdOrOptions;
    const workdir = opts?.cwd ?? this.getPrimaryWorkspaceRoot() ?? process.cwd();
    const hasStdin = opts?.stdinText !== undefined;
    this.output.appendLine(
      `[cli] Running: agent-studio ${args.join(" ")} (cwd=${workdir})`,
    );

    return new Promise<CliRunResult>((resolve, reject) => {
      const child = spawn(command, [cliPath, ...args], {
        cwd: workdir,
        env,
        stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      if (hasStdin && child.stdin) {
        child.stdin.end(opts!.stdinText, "utf8");
      }

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdout += text;
        this.output.append(text);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        this.output.append(text);
      });
      child.on("error", (err) => reject(err));
      child.on("close", (code) => {
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }

  private setMode(next: ServerMode): void {
    const changed = this.mode !== next;
    this.mode = next;
    if (changed) {
      this.onStatusChangedEmitter.fire(this.getStatus());
    }
  }

  private stopManagedChild(): void {
    if (!this.child) return;
    const proc = this.child;
    this.child = null;
    this.managedAuthToken = undefined;
    this.activeAuthToken = undefined;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore if already exited
    }
    this.setMode("offline");
  }

  public dispose(): void {
    this.stopManagedChild();
    this.onStatusChangedEmitter.dispose();
    this.onWorkspaceChangedEmitter.dispose();
  }
}
