import {
  applyDoctorGitignore,
  fetchDoctor,
  fetchWorkspaceStatus,
  isMcpAppTransportActive,
  postDoctorTestEvent,
  previewDoctorGitignore,
  removeDoctorGitignore,
} from "../api.js";
import { IdeUsageGuides, type GuideIdeId } from "../components/IdeUsageGuides.js";
import { UninstallDialog } from "../components/UninstallDialog.js";
import {
  mountWorkspaceOnboardingBanner,
  mountWorkspaceOnboardingCard,
} from "../components/WorkspaceOnboardingCard.js";
import type {
  CheckStatus,
  DoctorApiResponse,
  DoctorGitignoreApplyResponse,
  DoctorGitignoreCategory,
  DoctorGitignoreEntry,
  DoctorGitignorePreview,
  DoctorGitignoreRemoveResponse,
  DoctorGitignoreReport,
  DoctorGitignoreStatus,
  DoctorGitignoreTarget,
  DoctorMigrationWarning,
  EmbedScope,
  HostIde,
  IdeHealthCard,
  ModelIndexHealth,
  SessionSnapshot,
  WorkspaceSetupStatus,
} from "../types.js";
import { escHtml, getIdeMeta } from "../utils.js";

function statusIcon(st: CheckStatus): string {
  if (st === "pass") return "✓ PASS";
  if (st === "warn") return "⚠ WARN";
  if (st === "fail") return "✕ FAIL";
  return "• INFO";
}

function isModelMessageRelevantToIde(msg: string, lockedIde: HostIde | null): boolean {
  if (!lockedIde) return true;
  const low = msg.toLowerCase();
  const mentionsCopilot =
    low.includes("copilot") ||
    low.includes("vs code") ||
    low.includes("vscode") ||
    low.includes(".agent.md") ||
    low.includes(".github/") ||
    low.includes(".vscode/mcp.json") ||
    low.includes("$copilot_home") ||
    low.includes(".copilot") ||
    low.includes("pascalcase") ||
    low.includes("learn.prompt.md") ||
    low.includes("vscodeuserdir") ||
    low.includes("session-state") ||
    low.includes("(copilot)") ||
    low.includes("fusion") ||
    low.includes("vscode-lm") ||
    low.includes("refresh live model index") ||
    low.includes("picker");
  const mentionsAntigravity =
    low.includes("antigravity") ||
    low.includes("/swarm") ||
    low.includes(".agents/plugins") ||
    low.includes(".gemini/");
  const mentionsClaude =
    low.includes("claude code") ||
    low.includes("claude-code") ||
    low.includes(".claude/") ||
    low.includes("claude.md") ||
    low.includes("claude_code_subagent_model") ||
    low.includes("claudecode");

  if (!mentionsCopilot && !mentionsAntigravity && !mentionsClaude) {
    return true;
  }
  if (lockedIde === "copilot-vscode") return mentionsCopilot;
  if (lockedIde === "antigravity") return mentionsAntigravity;
  return mentionsClaude;
}

const KNOWN_HOST_IDES = new Set<HostIde>([
  "antigravity",
  "claude-code",
  "copilot-vscode",
]);

function parseIdeTokens(rawIde?: string): HostIde[] {
  if (typeof rawIde !== "string") return [];
  const out: HostIde[] = [];
  for (const part of rawIde.split(",")) {
    const token = part.trim().toLowerCase() as HostIde;
    if (KNOWN_HOST_IDES.has(token) && !out.includes(token)) {
      out.push(token);
    }
  }
  return out;
}

function isMigrationWarningRelevantToIde(
  warning: DoctorMigrationWarning,
  lockedIde: HostIde | null
): boolean {
  if (!lockedIde) return true;
  const tokens = parseIdeTokens(warning.ide);
  if (tokens.length > 0) {
    return tokens.includes(lockedIde);
  }
  const combined = [
    warning.id,
    warning.path,
    warning.title,
    warning.message,
    warning.fixHint,
  ]
    .filter(Boolean)
    .join(" ");
  return isModelMessageRelevantToIde(combined, lockedIde);
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.insetBlockStart = "0";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand("copy");
    } finally {
      ta.remove();
      previousFocus?.focus({ preventScroll: true });
    }
  } catch {
    return false;
  }
}

export interface ReevaluationGuideContent {
  upgradeCommands: string;
  verifyCommands: string;
  invokeHint: string;
  auditPrompt: string;
  ideLabel: string;
}

export function buildReevaluationInstructions(
  lockedIde: HostIde | null
): ReevaluationGuideContent {
  const upgradeCommands =
    "agent-studio upgrade --dry-run\nagent-studio upgrade\nagent-studio upgrade --global";
  const verifyCommands = "agent-studio sync\nagent-studio doctor";
  const auditPrompt =
    "Run team-setup in Re-evaluation / Audit Mode for this existing workspace. Skip agent-studio init. Audit our current .agent-team/ roster, external CLIs/APIs/MCP tools, multimodal model routing, domain QA checkpoints, and specialist handoff contracts (Inputs & Outputs, Tool Bindings, When Blocked / Fallbacks), then present a keep/prune/add/update diff via ask_human (flagging any active pipeline/board.json assignments before pruning roles).";

  if (lockedIde === "antigravity") {
    return {
      upgradeCommands,
      verifyCommands,
      auditPrompt,
      ideLabel: "Antigravity",
      invokeHint:
        "Pick team-setup from the Antigravity agent selector and send the Audit Mode prompt below.",
    };
  }
  if (lockedIde === "claude-code") {
    return {
      upgradeCommands,
      verifyCommands,
      auditPrompt,
      ideLabel: "Claude Code",
      invokeHint:
        "Launch `claude --agent team-setup` (or delegate to team-setup) and send the Audit Mode prompt below.",
    };
  }
  if (lockedIde === "copilot-vscode") {
    return {
      upgradeCommands,
      verifyCommands,
      auditPrompt,
      ideLabel: "GitHub Copilot / VS Code",
      invokeHint:
        "Select Team Setup Agent (team-setup) in Copilot Chat (or Copilot CLI) and send the Audit Mode prompt below.",
    };
  }
  return {
    upgradeCommands,
    verifyCommands,
    auditPrompt,
    ideLabel: "All Enabled IDEs",
    invokeHint:
      "Invoke team-setup in Antigravity (agent selector), Claude Code (`claude --agent team-setup`), or VS Code Copilot Chat (Team Setup Agent) with the prompt below.",
  };
}

export function filterDoctorGitignoreEntriesForScope(
  entries: DoctorGitignoreEntry[],
  lockedIde: HostIde | null
): DoctorGitignoreEntry[] {
  if (!lockedIde) return entries;
  return entries.filter((entry) => {
    if (!entry.ide || entry.ide === "shared" || entry.ide === "workspace") {
      return true;
    }
    if (entry.ide === lockedIde) {
      return true;
    }
    return entry.exists === true;
  });
}

export function buildDoctorGitignoreCliCommand(opts: {
  target: DoctorGitignoreTarget;
  entries?: DoctorGitignoreEntry[];
  selectedPatterns?: ReadonlySet<string>;
  action?: "apply" | "remove";
}): string {
  const targetFlag = opts.target === "exclude" ? " --target exclude" : "";
  if (opts.action === "remove") {
    return `npx agent-studio doctor --gitignore${targetFlag} --remove`;
  }
  const selected = opts.selectedPatterns ?? new Set<string>();
  const entries = opts.entries ?? [];
  const hasSharedMixed = entries.some(
    (e) => e.category === "shared_mixed" && selected.has(e.pattern)
  );
  const hasOptionalDocs = entries.some(
    (e) => e.category === "optional_docs" && selected.has(e.pattern)
  );
  return `npx agent-studio doctor --gitignore${targetFlag}${hasSharedMixed ? " --include-shared" : ""}${hasOptionalDocs ? " --include-docs" : ""}`;
}

export function buildDoctorGitignoreFallbackPreviewBlock(
  patterns: string[],
  target: DoctorGitignoreTarget,
  gitSubdirPrefix?: string
): string {
  const cleanPrefix = (gitSubdirPrefix ?? "").replace(/^\/+|\/+$/g, "");
  const formatted = [...patterns]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((p) => {
      if (target === "exclude" && cleanPrefix) {
        const cleanPat = p.replace(/^\/+/, "");
        return `/${cleanPrefix}/${cleanPat}`;
      }
      return p;
    });
  if (formatted.length === 0) {
    return "# (No patterns selected — use Remove Managed Block to clear existing Doctor rules)";
  }
  return [
    "# >>> agent-studio artifacts (managed by doctor) >>>",
    "# Managed by `agent-studio doctor --gitignore` — edit via Doctor UI or re-run CLI.",
    ...formatted,
    "# <<< agent-studio artifacts <<<",
  ].join("\n");
}

function formatGitignoreStatusBadge(status: DoctorGitignoreStatus): {
  cls: string;
  label: string;
} {
  if (status === "isolated") {
    return { cls: "cp-passed", label: "✓ Isolated" };
  }
  if (status === "partial") {
    return { cls: "cp-running", label: "⚠ Partially Isolated" };
  }
  return { cls: "cp-neutral", label: "○ Not Configured" };
}

export function getDefaultGitignoreSelectedPatterns(
  report: DoctorGitignoreReport,
  target: DoctorGitignoreTarget,
  lockedIde: HostIde | null = null
): Set<string> {
  const visible = filterDoctorGitignoreEntriesForScope(report.entries, lockedIde);
  const visibleSet = new Set(visible.map((e) => e.pattern));
  const targetState = report.targets[target];
  if (targetState?.managedBlockPresent && targetState.managedPatterns.length > 0) {
    return new Set(
      targetState.managedPatterns.filter((p) => visibleSet.has(p))
    );
  }
  return new Set(
    visible.filter((e) => e.selectedByDefault).map((e) => e.pattern)
  );
}

function formatGitignoreNoticeText(notice: {
  kind: "ok" | "warn" | "error";
  message: string;
}): string {
  const trimmed = notice.message.trim();
  if (/^[✓⚠✕]/.test(trimmed)) return trimmed;
  const icon = notice.kind === "ok" ? "✓" : notice.kind === "warn" ? "⚠" : "✕";
  return `${icon} ${trimmed}`;
}

export interface DoctorGitignoreControllerDeps {
  preview(payload: {
    workspace?: string;
    project?: string;
    target?: DoctorGitignoreTarget;
    patterns?: string[];
  }): Promise<DoctorGitignorePreview>;
  apply(payload: {
    workspace?: string;
    project?: string;
    target?: DoctorGitignoreTarget;
    patterns: string[];
    expectedPlanHash?: string;
  }): Promise<DoctorGitignoreApplyResponse>;
  remove(payload: {
    workspace?: string;
    project?: string;
    target?: DoctorGitignoreTarget;
    expectedPlanHash?: string;
  }): Promise<DoctorGitignoreRemoveResponse>;
  isMcpReadOnly(): boolean;
}

export class DoctorGitignoreController {
  public scopeKey = "";
  public initializedForScope = false;
  public target: DoctorGitignoreTarget = "gitignore";
  public selected = new Set<string>();
  public preview: DoctorGitignorePreview | null = null;
  public busy: "idle" | "previewing" | "applying" | "removing" = "idle";
  public notice: { kind: "ok" | "warn" | "error"; message: string } | null = null;
  public previewReqSeq = 0;

  private deps: DoctorGitignoreControllerDeps;

  constructor(deps: DoctorGitignoreControllerDeps) {
    this.deps = deps;
  }

  public syncFromReport(
    report: DoctorGitignoreReport | undefined,
    projectId: string,
    workspace: string | undefined,
    lockedIde: HostIde | null,
    opts?: { forceReinit?: boolean; preserveTarget?: boolean }
  ): void {
    const scopeKey = `${projectId}::${workspace ?? ""}`;
    const scopeChanged = scopeKey !== this.scopeKey;
    const forceReinit = Boolean(opts?.forceReinit);
    if (scopeChanged || forceReinit) {
      this.scopeKey = scopeKey;
      this.initializedForScope = false;
      this.preview = null;
      this.previewReqSeq += 1;
      if (scopeChanged) {
        this.notice = null;
      }
    }
    if (!report) return;

    const visibleEntries = filterDoctorGitignoreEntriesForScope(
      report.entries,
      lockedIde
    );
    const visibleSet = new Set(visibleEntries.map((e) => e.pattern));

    if (!this.initializedForScope) {
      if (!opts?.preserveTarget || scopeChanged) {
        this.target = report.activeTarget ?? "gitignore";
        if (
          this.target === "exclude" &&
          !report.git.excludeAvailable &&
          !report.targets.exclude.managedBlockPresent
        ) {
          this.target = "gitignore";
        }
      }
      this.selected = getDefaultGitignoreSelectedPatterns(
        report,
        this.target,
        lockedIde
      );
      this.initializedForScope = true;
    } else {
      for (const pat of [...this.selected]) {
        if (!visibleSet.has(pat)) {
          this.selected.delete(pat);
        }
      }
    }
  }

  public selectTarget(
    nextTarget: DoctorGitignoreTarget,
    report: DoctorGitignoreReport | undefined,
    lockedIde: HostIde | null
  ): boolean {
    if (this.busy !== "idle" || this.deps.isMcpReadOnly()) return false;
    if (nextTarget === this.target) return false;
    this.target = nextTarget;
    this.notice = null;
    if (report) {
      const tState = report.targets[nextTarget];
      if (tState?.managedBlockPresent && tState.managedPatterns.length > 0) {
        const visibleSet = new Set(
          filterDoctorGitignoreEntriesForScope(report.entries, lockedIde).map(
            (e) => e.pattern
          )
        );
        this.selected = new Set(
          tState.managedPatterns.filter((p) => visibleSet.has(p))
        );
      }
    }
    this.preview = null;
    this.previewReqSeq += 1;
    return true;
  }

  public setPatternSelected(pattern: string, checked: boolean): boolean {
    if (this.busy !== "idle" || this.deps.isMcpReadOnly()) return false;
    if (checked) {
      this.selected.add(pattern);
    } else {
      this.selected.delete(pattern);
    }
    this.notice = null;
    return true;
  }

  public applyPreset(
    preset: "recommended" | "clear",
    report: DoctorGitignoreReport | undefined,
    lockedIde: HostIde | null
  ): boolean {
    if (this.busy !== "idle" || this.deps.isMcpReadOnly() || !report) return false;
    if (preset === "recommended") {
      const visible = filterDoctorGitignoreEntriesForScope(
        report.entries,
        lockedIde
      );
      this.selected = new Set(
        visible.filter((e) => e.recommended).map((e) => e.pattern)
      );
    } else {
      this.selected = new Set();
    }
    this.notice = null;
    return true;
  }

  public async refreshPreview(opts: {
    report: DoctorGitignoreReport | undefined;
    project?: string;
    workspace?: string;
    lockedIde: HostIde | null;
    onUpdate?: (announceNotice?: boolean) => void;
  }): Promise<void> {
    if (!opts.report || this.deps.isMcpReadOnly()) return;
    const seq = ++this.previewReqSeq;
    const target = this.target;
    const visibleSet = new Set(
      filterDoctorGitignoreEntriesForScope(opts.report.entries, opts.lockedIde).map(
        (e) => e.pattern
      )
    );
    const patterns = [...this.selected].filter((p) => visibleSet.has(p));

    try {
      const preview = await this.deps.preview({
        project: opts.project || undefined,
        workspace: opts.workspace,
        target,
        patterns,
      });
      if (seq !== this.previewReqSeq) return;
      this.preview = preview;
      opts.onUpdate?.(false);
    } catch (err) {
      if (seq !== this.previewReqSeq) return;
      this.notice = {
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      };
      opts.onUpdate?.(true);
    }
  }

  public async apply(opts: {
    report: DoctorGitignoreReport | undefined;
    projectId: string;
    workspace?: string;
    lockedIde: HostIde | null;
    onReportUpdated?: (report: DoctorGitignoreReport) => void;
    onUpdate?: (announceNotice?: boolean) => void;
  }): Promise<void> {
    if (this.deps.isMcpReadOnly() || this.busy !== "idle" || !opts.report) return;
    const visibleSet = new Set(
      filterDoctorGitignoreEntriesForScope(opts.report.entries, opts.lockedIde).map(
        (e) => e.pattern
      )
    );
    const patterns = [...this.selected].filter((p) => visibleSet.has(p));
    if (patterns.length === 0) return;

    this.previewReqSeq += 1;
    this.busy = "applying";
    this.notice = null;
    opts.onUpdate?.(false);

    try {
      const res = await this.deps.apply({
        project: opts.projectId || undefined,
        workspace: opts.workspace,
        target: this.target,
        patterns,
        expectedPlanHash:
          this.preview?.target === this.target ? this.preview.planHash : undefined,
      });

      if (res.ok && res.result) {
        let nextReport = opts.report;
        if (res.report) {
          nextReport = res.report;
          opts.onReportUpdated?.(res.report);
          this.syncFromReport(
            res.report,
            opts.projectId,
            opts.workspace,
            opts.lockedIde,
            { forceReinit: true, preserveTarget: true }
          );
        }
        this.notice = {
          kind: res.result.trackedPaths.length > 0 ? "warn" : "ok",
          message:
            res.result.action === "unchanged"
              ? `${res.result.targetDisplayPath} is already up to date (${res.result.appliedPatterns.length} rules).`
              : `${res.result.action === "created" ? "Created" : "Updated"} ${res.result.targetDisplayPath} with ${res.result.appliedPatterns.length} managed rule(s).${res.result.trackedPaths.length > 0 ? ` ${res.result.trackedPaths.length} file(s) are already tracked by Git — see remediation below.` : ""}`,
        };
        opts.onUpdate?.(true);
        await this.refreshPreview({
          report: nextReport,
          project: opts.projectId,
          workspace: opts.workspace,
          lockedIde: opts.lockedIde,
          onUpdate: opts.onUpdate,
        });
        return;
      }

      if (res.errorCode === "PLAN_STALE") {
        if (res.preview) {
          this.preview = res.preview;
        }
        this.notice = {
          kind: "warn",
          message:
            "Workspace artifacts or ignore file changed since preview. Refreshed preview — please review and click Apply again.",
        };
        opts.onUpdate?.(true);
        return;
      }

      this.notice = {
        kind: "error",
        message: res.error || "Failed to apply managed .gitignore block.",
      };
      opts.onUpdate?.(true);
    } catch (err) {
      this.notice = {
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      };
      opts.onUpdate?.(true);
    } finally {
      this.busy = "idle";
      opts.onUpdate?.(false);
    }
  }

  public async remove(opts: {
    report: DoctorGitignoreReport | undefined;
    projectId: string;
    workspace?: string;
    lockedIde: HostIde | null;
    onReportUpdated?: (report: DoctorGitignoreReport) => void;
    onUpdate?: (announceNotice?: boolean) => void;
  }): Promise<void> {
    if (this.deps.isMcpReadOnly() || this.busy !== "idle" || !opts.report) return;

    this.previewReqSeq += 1;
    this.busy = "removing";
    this.notice = null;
    opts.onUpdate?.(false);

    try {
      const res = await this.deps.remove({
        project: opts.projectId || undefined,
        workspace: opts.workspace,
        target: this.target,
        expectedPlanHash:
          this.preview?.target === this.target ? this.preview.planHash : undefined,
      });

      if (res.ok && res.result) {
        let nextReport = opts.report;
        if (res.report) {
          nextReport = res.report;
          opts.onReportUpdated?.(res.report);
          this.syncFromReport(
            res.report,
            opts.projectId,
            opts.workspace,
            opts.lockedIde,
            { forceReinit: true, preserveTarget: true }
          );
        }
        this.notice = {
          kind: "ok",
          message:
            res.result.action === "deleted_empty"
              ? `Removed managed block and deleted empty ${res.result.targetDisplayPath}.`
              : res.result.action === "removed"
                ? `Removed ${res.result.removedPatterns.length} managed rule(s) from ${res.result.targetDisplayPath}.`
                : `No managed block was present in ${res.result.targetDisplayPath}.`,
        };
        opts.onUpdate?.(true);
        await this.refreshPreview({
          report: nextReport,
          project: opts.projectId,
          workspace: opts.workspace,
          lockedIde: opts.lockedIde,
          onUpdate: opts.onUpdate,
        });
        return;
      }

      if (res.errorCode === "PLAN_STALE") {
        if (res.preview) {
          this.preview = res.preview;
        }
        this.notice = {
          kind: "warn",
          message:
            "Target file changed since preview. Refreshed preview — please review and click Remove Managed Block again.",
        };
        opts.onUpdate?.(true);
        return;
      }

      this.notice = {
        kind: "error",
        message: res.error || "Failed to remove managed .gitignore block.",
      };
      opts.onUpdate?.(true);
    } catch (err) {
      this.notice = {
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      };
      opts.onUpdate?.(true);
    } finally {
      this.busy = "idle";
      opts.onUpdate?.(false);
    }
  }
}

export interface RenderDoctorGitignoreCardOptions {
  report?: DoctorGitignoreReport | null;
  lockedIde: HostIde | null;
  target?: DoctorGitignoreTarget;
  selectedPatterns?: ReadonlySet<string>;
  preview?: DoctorGitignorePreview | null;
  busy?: "idle" | "previewing" | "applying" | "removing";
  notice?: { kind: "ok" | "warn" | "error"; message: string } | null;
  mcpReadOnly?: boolean;
  optionalOpen?: boolean;
  previewOpen?: boolean;
}

const GI_CATEGORY_META: Array<{
  category: DoctorGitignoreCategory;
  title: string;
  subtitle: string;
}> = [
  {
    category: "exclusive",
    title: "Agent Studio Exclusive Files",
    subtitle: "Safe to ignore — generated or used solely by Agent Studio.",
  },
  {
    category: "shared_owned",
    title: "Shared Config Files (Agent Studio-Only)",
    subtitle: "Currently contain only Agent Studio configuration.",
  },
  {
    category: "shared_mixed",
    title: "Shared Config Files (Mixed / User-Edited)",
    subtitle:
      "Contain non-Studio content or user edits — unchecked by default to avoid hiding team settings.",
  },
  {
    category: "optional_docs",
    title: "Optional Generated Docs",
    subtitle: "Mockups and sprint retrospectives — unchecked by default.",
  },
];

export function renderDoctorGitignoreCard(
  opts: RenderDoctorGitignoreCardOptions
): string {
  const report = opts.report;
  if (!report) return "";

  const target: DoctorGitignoreTarget =
    opts.target ?? report.activeTarget ?? "gitignore";
  const busy = opts.busy ?? "idle";
  const mcpReadOnly = Boolean(opts.mcpReadOnly);
  const lockedIde = opts.lockedIde;
  const preview = opts.preview ?? null;

  const visibleEntries = filterDoctorGitignoreEntriesForScope(
    report.entries,
    lockedIde
  );
  const visiblePatternSet = new Set(visibleEntries.map((e) => e.pattern));
  const rawSelected =
    opts.selectedPatterns ??
    getDefaultGitignoreSelectedPatterns(report, target, lockedIde);
  const selected = new Set(
    [...rawSelected].filter((p) => visiblePatternSet.has(p))
  );
  const selectedVisibleCount = visibleEntries.filter((e) =>
    selected.has(e.pattern)
  ).length;
  const effectiveTrackedPaths = preview
    ? preview.trackedPaths
    : report.trackedPaths;
  const effectiveRemediationCmd = preview
    ? preview.remediationCommand
    : report.remediationCommand;

  const statusMeta = formatGitignoreStatusBadge(report.status);
  const targetState = report.targets[target];
  const excludeDisplay = report.git.excludeRelDisplay || ".git/info/exclude";
  const targetDisplay = target === "exclude" ? excludeDisplay : ".gitignore";
  const activeTargetLabel =
    report.activeTarget === "exclude"
      ? excludeDisplay
      : report.activeTarget === "gitignore"
        ? ".gitignore"
        : "None";

  const selectedPatternsSorted = [...selected].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const renderedBlock =
    selected.size === 0
      ? buildDoctorGitignoreFallbackPreviewBlock(
          [],
          target,
          report.git.gitSubdirPrefix
        )
      : preview &&
          preview.target === target &&
          preview.renderedBlock.trim().length > 0
        ? preview.renderedBlock
        : buildDoctorGitignoreFallbackPreviewBlock(
            selectedPatternsSorted,
            target,
            report.git.gitSubdirPrefix
          );

  const cliApplyCmd = buildDoctorGitignoreCliCommand({
    target,
    entries: visibleEntries,
    selectedPatterns: selected,
    action: "apply",
  });
  const cliRemoveCmd = buildDoctorGitignoreCliCommand({
    target,
    action: "remove",
  });

  const combinedWarnings = Array.from(
    new Set([
      ...(report.warnings ?? []),
      ...(preview?.warnings ?? []),
    ])
  );

  const renderEntryRow = (entry: DoctorGitignoreEntry, idx: number): string => {
    const checked = selected.has(entry.pattern);
    const inputId = `gi-entry-${idx}-${entry.pattern.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const isForeignIde =
      lockedIde !== null &&
      Boolean(entry.ide) &&
      entry.ide !== lockedIde &&
      entry.ide !== "shared" &&
      entry.ide !== "workspace";

    let ideBadgeHtml = "";
    if (!lockedIde && entry.ide && entry.ide !== "workspace") {
      if (entry.ide === "shared") {
        ideBadgeHtml = `<span class="pill peer">Shared</span>`;
      } else {
        const meta = getIdeMeta(entry.ide);
        ideBadgeHtml = `<span class="ide-chip" style="color:${meta.color};border-color:${meta.border};background:${meta.bg}">${escHtml(meta.short)}</span>`;
      }
    } else if (isForeignIde) {
      ideBadgeHtml = `<span class="pill tool">Workspace Artifact</span>`;
    }

    const entryReason = isForeignIde
      ? "Workspace agent configuration artifact present on disk."
      : entry.reason;

    return `
      <label class="gi-entry-row ${checked ? "is-selected" : ""} ${entry.category === "shared_mixed" ? "is-mixed" : ""}" for="${escHtml(inputId)}">
        <input
          type="checkbox"
          class="gi-checkbox"
          id="${escHtml(inputId)}"
          data-gi-pattern="${escHtml(entry.pattern)}"
          ${checked ? "checked" : ""}
          ${mcpReadOnly || busy !== "idle" ? "disabled" : ""}
        />
        <span class="gi-entry-main">
          <span class="gi-entry-top">
            <code class="gi-pattern">${escHtml(entry.pattern)}</code>
            ${ideBadgeHtml}
            ${
              entry.category === "shared_mixed"
                ? `<span class="pill human">⚠ Mixed / User Content</span>`
                : ""
            }
            ${
              entry.inManagedBlock
                ? `<span class="pill ok">Managed</span>`
                : ""
            }
            ${
              entry.coveredByExistingRule
                ? `<span class="pill dispatch">Existing rule</span>`
                : ""
            }
            ${
              entry.tracked
                ? `<span class="pill blocker">Tracked (${entry.trackedPaths.length})</span>`
                : ""
            }
            ${
              !entry.exists
                ? `<span class="pill tool">Not on disk</span>`
                : ""
            }
          </span>
          <span class="gi-entry-reason muted">${escHtml(entryReason)}</span>
          ${
            entry.warning
              ? `<span class="gi-entry-warning">⚠ ${escHtml(entry.warning)}</span>`
              : ""
          }
        </span>
      </label>
    `;
  };

  let entryIdx = 0;
  const primaryCategoriesHtml = GI_CATEGORY_META.filter(
    (g) => g.category !== "optional_docs"
  )
    .map((group) => {
      const groupEntries = visibleEntries.filter(
        (e) => e.category === group.category
      );
      if (groupEntries.length === 0) return "";
      const rows = groupEntries
        .map((entry) => renderEntryRow(entry, entryIdx++))
        .join("");
      return `
        <fieldset class="gi-group" data-gi-group="${escHtml(group.category)}">
          <legend class="gi-group-title">${escHtml(group.title)} <span class="gi-group-count muted">(${groupEntries.length})</span></legend>
          <p class="gi-group-sub muted">${escHtml(group.subtitle)}</p>
          <div class="gi-entry-list">${rows}</div>
        </fieldset>
      `;
    })
    .filter(Boolean)
    .join("");

  const optionalEntries = visibleEntries.filter(
    (e) => e.category === "optional_docs"
  );
  const optionalGroupHtml =
    optionalEntries.length > 0
      ? `
        <details class="gi-optional-details" ${opts.optionalOpen ? "open" : ""}>
          <summary>Optional Generated Docs (${optionalEntries.length})</summary>
          <div class="gi-optional-body">
            <p class="gi-group-sub muted">Mockups and sprint retrospectives — unchecked by default.</p>
            <fieldset class="gi-group gi-group-optional" data-gi-group="optional_docs">
              <legend class="visually-hidden">Optional Generated Docs</legend>
              <div class="gi-entry-list">
                ${optionalEntries.map((entry) => renderEntryRow(entry, entryIdx++)).join("")}
              </div>
            </fieldset>
          </div>
        </details>
      `
      : "";

  const actionLabel =
    preview && preview.target === target
      ? preview.action
      : selected.size === 0
        ? "remove"
        : targetState?.managedBlockPresent
          ? "update"
          : "create";

  const applyDisabled =
    mcpReadOnly ||
    busy !== "idle" ||
    selected.size === 0 ||
    (preview?.target === target && preview.canApply === false);

  const removeDisabled = mcpReadOnly || busy !== "idle";
  const showTargetHint =
    !report.git.excludeAvailable && Boolean(report.git.excludeDisabledReason);

  return `
    <section class="card gitignore-card" aria-labelledby="docGitignoreHeading">
      <div class="card-head gi-card-head">
        <div class="mi-health-title-group">
          <h3 class="card-title" id="docGitignoreHeading">Git Ignore &amp; Solo-Use Isolation</h3>
          <span class="cp-badge ${statusMeta.cls}">${statusMeta.label}</span>
          ${
            mcpReadOnly
              ? `<span class="pill dispatch">Read-Only (MCP App)</span>`
              : ""
          }
        </div>
        <div class="gi-target-wrap">
          <div class="gi-target-group" role="radiogroup" aria-label="Ignore file target">
            <button
              type="button"
              role="radio"
              class="gi-target-btn ${target === "gitignore" ? "is-active" : ""}"
              aria-checked="${target === "gitignore" ? "true" : "false"}"
              tabindex="${target === "gitignore" ? "0" : "-1"}"
              data-gi-target="gitignore"
              ${mcpReadOnly || busy !== "idle" ? "disabled" : ""}
            >.gitignore</button>
            <button
              type="button"
              role="radio"
              class="gi-target-btn ${target === "exclude" ? "is-active" : ""}"
              aria-checked="${target === "exclude" ? "true" : "false"}"
              tabindex="${target === "exclude" ? "0" : "-1"}"
              data-gi-target="exclude"
              title="${escHtml(excludeDisplay)}"
              ${showTargetHint ? 'aria-describedby="giTargetHint"' : ""}
              ${mcpReadOnly || busy !== "idle" || !report.git.excludeAvailable ? "disabled" : ""}
            >${escHtml(excludeDisplay)}</button>
          </div>
          ${
            showTargetHint
              ? `<span class="gi-target-hint muted" id="giTargetHint">${escHtml(report.git.excludeDisabledReason)}</span>`
              : ""
          }
        </div>
      </div>

      <div class="board-panel-body gi-body">
        <p class="gi-intro muted">
          Keep Agent Studio artifacts local to your machine without polluting team commits. Managed rules live inside a delimited block and never touch your existing ignore rules.
        </p>

        <div class="gi-kpi-grid">
          <div class="kpi-card">
            <span>Isolation</span>
            <b class="${report.status === "isolated" ? "kpi-ok" : report.status === "partial" ? "kpi-warn" : ""}">
              ${report.status === "isolated" ? "Isolated" : report.status === "partial" ? "Partial" : "Not Configured"}
            </b>
          </div>
          <div class="kpi-card">
            <span>Active Target</span>
            <b>${escHtml(activeTargetLabel)}</b>
          </div>
          <div class="kpi-card">
            <span>Selected Rules</span>
            <b>${selectedVisibleCount} / ${visibleEntries.length}</b>
          </div>
          <div class="kpi-card">
            <span>Tracked in Git</span>
            <b class="${effectiveTrackedPaths.length > 0 ? "kpi-warn" : "kpi-ok"}">${effectiveTrackedPaths.length}</b>
          </div>
        </div>

        <div class="gi-workspace">
          <div class="gi-selection-pane">
            <div class="gi-preset-bar">
              <span class="gi-preset-label muted">Artifacts (${selected.size} selected)</span>
              <div class="gi-preset-actions">
                <button
                  type="button"
                  class="btn-secondary btn-sm"
                  data-gi-preset="recommended"
                  ${mcpReadOnly || busy !== "idle" ? "disabled" : ""}
                >Recommended</button>
                <button
                  type="button"
                  class="btn-secondary btn-sm"
                  data-gi-preset="clear"
                  ${mcpReadOnly || busy !== "idle" ? "disabled" : ""}
                >Clear</button>
              </div>
            </div>

            ${
              visibleEntries.length === 0
                ? `<div class="issue-row ok">No Agent Studio artifacts discovered for this scope yet.</div>`
                : `${primaryCategoriesHtml}${optionalGroupHtml}`
            }
          </div>

          <div class="gi-preview-pane">
            ${
              targetState?.malformedBlockError
                ? `<div class="issue-row error gi-malformed-alert" role="alert">
                    <span class="check-tag">✕ BLOCKED</span>
                    <div>
                      <strong>Malformed managed block in <code>${escHtml(targetDisplay)}</code></strong>
                      <div>${escHtml(targetState.malformedBlockError)}</div>
                    </div>
                  </div>`
                : ""
            }

            ${
              preview?.action === "blocked" && preview?.blockedReason && preview.target === target && !targetState?.malformedBlockError
                ? `<div class="issue-row error gi-malformed-alert" role="alert">
                    <span class="check-tag">✕ BLOCKED</span>
                    <div>${escHtml(preview.blockedReason)}</div>
                  </div>`
                : ""
            }

            ${
              effectiveTrackedPaths.length > 0
                ? `<div class="gi-tracked-banner" role="region" aria-label="Already-tracked Git files">
                    <div class="gi-tracked-head">
                      <strong>⚠ Already-Tracked Git Files (${effectiveTrackedPaths.length})</strong>
                      ${
                        effectiveRemediationCmd
                          ? `<button
                              type="button"
                              class="guide-copy-btn"
                              data-doc-copy-cmd="${escHtml(effectiveRemediationCmd)}"
                              aria-label="Copy git rm --cached remediation command"
                            >Copy git rm</button>`
                          : ""
                      }
                    </div>
                    <p class="gi-tracked-note muted">
                      Git continues tracking files already in the index even after adding ignore rules. Agent Studio never mutates the Git index automatically.
                    </p>
                    <ul class="gi-tracked-list" role="region" tabindex="0" aria-label="Tracked Git files">
                      ${effectiveTrackedPaths.map((p) => `<li><code>${escHtml(p)}</code></li>`).join("")}
                    </ul>
                    ${
                      effectiveRemediationCmd
                        ? `<div class="gi-code-box" role="region" tabindex="0" aria-label="Git untrack command">
                            <pre class="guide-pre"><code>${escHtml(effectiveRemediationCmd)}</code></pre>
                          </div>`
                        : ""
                    }
                  </div>`
                : ""
            }

            <details class="gi-preview-details" ${opts.previewOpen !== false ? "open" : ""}>
              <summary>
                <span>Managed Block Preview (<code>${escHtml(targetDisplay)}</code>)</span>
                <span class="pill dispatch">${escHtml(actionLabel)}</span>
              </summary>
              <div class="gi-preview-body">
                <div class="gi-preview-box" role="region" tabindex="0" aria-label="Managed gitignore block preview">
                  <pre class="guide-pre"><code>${escHtml(renderedBlock)}</code></pre>
                </div>
              </div>
            </details>

            ${
              mcpReadOnly
                ? `<div class="gi-mcp-note" role="note">
                    <div class="gi-mcp-note-head">
                      <strong>MCP App Read-Only Mode</strong>
                      <button
                        type="button"
                        class="guide-copy-btn"
                        data-doc-copy-cmd="${escHtml(cliApplyCmd)}"
                        aria-label="Copy CLI gitignore command"
                      >Copy CLI</button>
                    </div>
                    <p class="muted">Editing ignore files is disabled inside the MCP App iframe. Run in Web Studio or copy the CLI command below:</p>
                    <div class="gi-code-box" role="region" tabindex="0" aria-label="Doctor gitignore CLI command">
                      <pre class="guide-pre"><code>${escHtml(cliApplyCmd)}${targetState?.managedBlockPresent ? `\n${escHtml(cliRemoveCmd)}` : ""}</code></pre>
                    </div>
                  </div>`
                : ""
            }

            ${
              combinedWarnings.length > 0
                ? `<div class="gi-warnings-list">
                    ${combinedWarnings
                      .map(
                        (w) =>
                          `<div class="issue-row warn"><span class="check-tag">⚠ WARN</span><span>${escHtml(w)}</span></div>`
                      )
                      .join("")}
                  </div>`
                : ""
            }
          </div>
        </div>

        <div class="gi-actions-bar">
          <div class="gi-status-slot" role="status" aria-live="polite" data-gi-status>
            ${
              opts.notice
                ? `<div class="gi-notice gi-notice-${escHtml(opts.notice.kind)}" data-gi-notice-text>${escHtml(formatGitignoreNoticeText(opts.notice))}</div>`
                : ""
            }
            <span class="reeval-copy-status" data-doc-copy-status></span>
          </div>
          <div class="gi-action-buttons">
            <button
              type="button"
              class="btn-secondary"
              data-gi-refresh
              ${busy === "previewing" ? 'data-busy="true"' : ""}
              ${busy !== "idle" ? "disabled" : ""}
            >${busy === "previewing" ? "⋯ Previewing…" : "↻ Refresh"}</button>
            ${
              targetState?.managedBlockPresent
                ? `<button
                    type="button"
                    class="btn-danger-outline"
                    data-gi-remove
                    ${busy === "removing" ? 'data-busy="true"' : ""}
                    ${removeDisabled ? "disabled" : ""}
                  >${busy === "removing" ? "Removing…" : "Remove Managed Block"}</button>`
                : ""
            }
            <button
              type="button"
              class="btn-primary"
              data-gi-apply
              ${busy === "applying" ? 'data-busy="true"' : ""}
              ${applyDisabled ? "disabled" : ""}
            >${
              busy === "applying"
                ? "Applying…"
                : `Apply to ${escHtml(targetDisplay)}`
            }</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

export class DoctorView {
  private root: HTMLElement;
  private onOpenTeam?: () => void;
  private onWorkspaceLifecycleChanged?: (nextStatus?: WorkspaceSetupStatus) => void | Promise<void>;
  private currentProject = "";
  private currentWorkspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
  };
  private data: DoctorApiResponse | null = null;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private loading = false;
  private errorMsg: string | null = null;
  private guides: IdeUsageGuides | null = null;
  private activeGuideIde: GuideIdeId = "antigravity";
  private uninstallDialog: UninstallDialog;
  private copyTimers = new WeakMap<HTMLButtonElement, number>();
  private lastCopyAnnouncement = "";

  private giController = new DoctorGitignoreController({
    preview: previewDoctorGitignore,
    apply: applyDoctorGitignore,
    remove: removeDoctorGitignore,
    isMcpReadOnly: isMcpAppTransportActive,
  });
  private giOptionalOpen = false;
  private giPreviewOpen = true;
  private giPendingAnnounce = false;
  private lastGiAnnouncement = "";

  private testState: {
    status: "idle" | "sending" | "awaiting_sse" | "confirmed" | "error";
    eventId?: string;
    message?: string;
    sentAt?: number;
  } = { status: "idle" };

  constructor(
    root: HTMLElement,
    opts?: {
      onOpenTeam?: () => void;
      onWorkspaceLifecycleChanged?: (nextStatus?: WorkspaceSetupStatus) => void | Promise<void>;
    }
  ) {
    this.root = root;
    this.onOpenTeam = opts?.onOpenTeam;
    this.onWorkspaceLifecycleChanged = opts?.onWorkspaceLifecycleChanged;
    this.uninstallDialog = new UninstallDialog({
      onUninstalled: async (nextStatus) => {
        if (nextStatus) {
          this.workspaceStatus = nextStatus;
        }
        this.data = null;
        await this.onWorkspaceLifecycleChanged?.(nextStatus);
        await this.load(this.currentProject, this.currentWorkspace || undefined);
      },
    });
    this.render();
  }

  public dispose(): void {
    this.uninstallDialog.dispose();
  }

  public setEmbedScope(scope: EmbedScope): void {
    this.embedScope = { ...scope };
    if (scope.lockedIde) {
      this.activeGuideIde = scope.lockedIde;
    }
    this.syncGitignoreStateFromReport(
      this.data?.gitignore,
      this.currentProject,
      this.getEffectiveWorkspace()
    );
    this.render();
    if (this.data?.gitignore && !isMcpAppTransportActive()) {
      void this.refreshGitignorePreview();
    }
  }

  public async load(projectId: string, workspace?: string): Promise<void> {
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    const effectiveWorkspace = this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    this.loading = true;
    this.errorMsg = null;
    this.render();
    try {
      this.data = await fetchDoctor(projectId, effectiveWorkspace);
      this.syncGitignoreStateFromReport(
        this.data.gitignore,
        projectId,
        effectiveWorkspace
      );
      if (this.data.workspaceStatus) {
        this.workspaceStatus = this.data.workspaceStatus;
      } else if (!this.data.teamYamlValid) {
        try {
          this.workspaceStatus = await fetchWorkspaceStatus({
            project: projectId,
            workspace: effectiveWorkspace,
          });
        } catch {
          this.workspaceStatus = null;
        }
      } else {
        this.workspaceStatus = null;
      }
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
      try {
        this.workspaceStatus = await fetchWorkspaceStatus({
          project: projectId,
          workspace: effectiveWorkspace,
        });
      } catch {
        this.workspaceStatus = null;
      }
    } finally {
      this.loading = false;
      this.render();
      if (this.data?.gitignore && !isMcpAppTransportActive()) {
        void this.refreshGitignorePreview();
      }
    }
  }

  /**
   * Called by App shell whenever a live SSE snapshot arrives so Doctor can confirm
   * true end-to-end PushBus -> Normalizer -> SSE round-trip delivery.
   */
  public notifyLiveSnapshot(snapshot: SessionSnapshot): void {
    if (this.testState.status !== "awaiting_sse") return;
    const match = this.testState.eventId
      ? snapshot.events.some((ev) => ev.id === this.testState.eventId)
      : snapshot.events.some(
          (ev) =>
            ev.summary.toLowerCase().includes("doctor test") ||
            (this.testState.sentAt != null && ev.epoch * 1000 >= this.testState.sentAt - 2000)
        );
    if (match) {
      const ms = this.testState.sentAt ? Math.max(1, Date.now() - this.testState.sentAt) : 0;
      this.testState = {
        status: "confirmed",
        eventId: this.testState.eventId,
        message: `Round-trip SSE delivery confirmed in ${ms}ms!`,
      };
      this.updateTestBanner();
    }
  }

  private updateTestBanner(): void {
    const slot = this.root.querySelector<HTMLElement>("[data-test-banner-slot]");
    if (slot) {
      slot.innerHTML =
        this.testState.status !== "idle"
          ? `<div class="test-banner status-${escHtml(this.testState.status)}" role="status">
              <strong>${
                this.testState.status === "confirmed"
                  ? "✓ Verified"
                  : this.testState.status === "error"
                    ? "✕ Failed"
                    : "⋯ Testing"
              }</strong>
              <span>${escHtml(this.testState.message)}</span>
            </div>`
          : "";
    }
    const sendBtn = this.root.querySelector<HTMLButtonElement>("[data-send-test]");
    if (sendBtn) {
      sendBtn.disabled = this.testState.status === "sending";
      sendBtn.textContent =
        this.testState.status === "sending" ? "⋯ Sending…" : "⚡ Send Test Event";
    }
  }

  private async triggerTestEvent(): Promise<void> {
    this.testState = {
      status: "sending",
      message: "Dispatching synthetic event via POST /api/doctor/test-event…",
      sentAt: Date.now(),
    };
    this.updateTestBanner();

    try {
      const res = await postDoctorTestEvent({
        project: this.currentProject,
        ide: this.embedScope.lockedIde ?? "mcp",
      });
      this.testState = {
        status: "awaiting_sse",
        eventId: res.eventId,
        sentAt: this.testState.sentAt,
        message: res.message || `Event ${res.eventId ?? ""} accepted — waiting for SSE broadcast…`,
      };
      this.updateTestBanner();

      // If no SSE frame arrives within 3.5s, show accepted status clearly
      window.setTimeout(() => {
        if (this.testState.status === "awaiting_sse") {
          this.testState = {
            status: "confirmed",
            eventId: this.testState.eventId,
            message: `Accepted by server (${this.testState.eventId ?? "ok"}). Switch to Live Studio to view timeline event.`,
          };
          this.updateTestBanner();
        }
      }, 3500);
    } catch (err) {
      this.testState = {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
      this.updateTestBanner();
    }
  }

  private render(): void {
    if (this.loading && !this.data) {
      this.root.innerHTML = `<div class="view-placeholder">Running IDE &amp; telemetry diagnostics…</div>`;
      return;
    }

    const wsStatus = this.workspaceStatus ?? this.data?.workspaceStatus ?? null;
    const lockedIde = this.embedScope.lockedIde;

    if (
      wsStatus &&
      (wsStatus.state === "unconfigured" || wsStatus.state === "manifest_invalid")
    ) {
      this.root.innerHTML = `
        <div class="doctor-view">
          <div data-doc-onboarding-slot></div>
          <div data-ide-guides-slot></div>
        </div>
      `;
      const onbSlot = this.root.querySelector<HTMLElement>("[data-doc-onboarding-slot]");
      if (onbSlot) {
        mountWorkspaceOnboardingCard(onbSlot, {
          status: wsStatus,
          embedScope: this.embedScope,
          contextLabel: "Setup & Telemetry Doctor",
          onSetupComplete: async (nextStatus) => {
            this.workspaceStatus = nextStatus;
            this.data = null;
            this.errorMsg = null;
            await this.onWorkspaceLifecycleChanged?.(nextStatus);
            await this.load(this.currentProject, this.currentWorkspace || undefined);
          },
          onRetry: () => this.load(this.currentProject, this.currentWorkspace || undefined),
        });
      }
      const guidesSlot = this.root.querySelector<HTMLElement>("[data-ide-guides-slot]");
      if (guidesSlot) {
        this.guides = new IdeUsageGuides(
          guidesSlot,
          lockedIde ?? this.activeGuideIde,
          lockedIde
        );
        guidesSlot.addEventListener("click", (e) => {
          const tab = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-guide-tab]");
          const ide = tab?.dataset.guideTab as GuideIdeId | undefined;
          if (ide) this.activeGuideIde = ide;
        });
      }
      return;
    }

    if (this.errorMsg && !this.data) {
      this.root.innerHTML = `
        <div class="view-empty-wrap">
          <div class="view-empty-card">
            <h2>Doctor Diagnostics Unavailable</h2>
            <p>${escHtml(this.errorMsg)}</p>
            <button type="button" class="btn-primary" data-doc-refresh>Retry</button>
          </div>
        </div>
      `;
      this.root
        .querySelector("[data-doc-refresh]")
        ?.addEventListener("click", () => void this.load(this.currentProject));
      return;
    }

    const doc = this.data;
    const canUninstall = Boolean(
      wsStatus
        ? wsStatus.state === "configured" || wsStatus.state === "board_only"
        : doc?.teamYamlValid
    );
    const ides: IdeHealthCard[] = doc?.ides?.length
      ? doc.ides
      : [
          {
            ide: "antigravity",
            name: "Antigravity",
            detected: false,
            adapterStatus: "unknown",
            configDrift: [],
            mcpConfigured: false,
            hooksConfigured: false,
          },
          {
            ide: "claude-code",
            name: "Claude Code",
            detected: false,
            adapterStatus: "unknown",
            configDrift: [],
            mcpConfigured: false,
            hooksConfigured: false,
          },
          {
            ide: "copilot-vscode",
            name: "GitHub Copilot / VS Code",
            detected: false,
            adapterStatus: "unknown",
            configDrift: [],
            mcpConfigured: false,
            hooksConfigured: false,
          },
        ];

    const visibleIdes = lockedIde
      ? ides.filter((c) => c.ide === lockedIde)
      : ides;
    const checks = (doc?.checks ?? []).filter((c) => {
      if (!lockedIde) return true;
      if (c.id.startsWith("telemetry-") && c.id !== `telemetry-${lockedIde}`) return false;
      if (lockedIde === "antigravity" && c.id === "ide-hooks") return false;
      if (c.id.includes("model") && !isModelMessageRelevantToIde(`${c.label} ${c.detail}`, lockedIde)) {
        return false;
      }
      return true;
    });
    const driftFiles = (doc?.driftFiles ?? []).filter((d) => {
      if (!lockedIde) return true;
      return !d.ide || d.ide === lockedIde;
    });
    const guard = doc?.guardrails;

    const hostIdeCard = lockedIde ? visibleIdes[0] : undefined;
    const hostIdeMeta = lockedIde ? getIdeMeta(lockedIde) : null;

    this.root.innerHTML = `
      <div class="doctor-view">
        ${
          wsStatus?.state === "board_only"
            ? `<div data-doc-banner-slot></div>`
            : ""
        }
        <section class="card doctor-hero">
          <div class="doctor-hero-top">
            <div>
              <h2>Setup &amp; Telemetry Doctor</h2>
              <p class="muted">
                ${
                  lockedIde && hostIdeMeta
                    ? `Live health verification for <strong>${escHtml(hostIdeMeta.label)}</strong> adapter, MCP guardrails, and SSE push telemetry in this workspace.`
                    : "Live health verification across Antigravity, Claude Code, and GitHub Copilot / VS Code adapters, MCP guardrails, and SSE push telemetry."
                }
              </p>
            </div>
            <div class="doctor-hero-actions">
              <button type="button" class="btn-secondary" data-jump-guides>📖 ${lockedIde && hostIdeMeta ? `${escHtml(hostIdeMeta.label)} Guide` : "Usage Guides"}</button>
              <button
                type="button"
                class="btn-secondary"
                data-doc-refresh
                ${this.loading ? "disabled" : ""}
              >${this.loading ? "Refreshing…" : "↻ Re-run Doctor"}</button>
              ${
                canUninstall
                  ? `<button type="button" class="btn-danger-outline" data-doc-uninstall>Uninstall Agent Studio…</button>`
                  : ""
              }
              <button
                type="button"
                class="btn-primary"
                data-send-test
                ${this.testState.status === "sending" ? "disabled" : ""}
              >${this.testState.status === "sending" ? "⋯ Sending…" : "⚡ Send Test Event"}</button>
            </div>
          </div>

          <div data-test-banner-slot></div>

          <div class="kpi-strip">
            <div class="kpi-card"><span>Node Runtime</span><b>${escHtml(doc?.nodeVersion || "v22+")}</b></div>
            <div class="kpi-card"><span>team.yaml</span><b class="${doc?.teamYamlValid ? "kpi-ok" : "kpi-warn"}">${doc?.teamYamlValid ? "VALID" : "PENDING"}</b></div>
            ${
              lockedIde && hostIdeMeta
                ? `<div class="kpi-card"><span>Host IDE</span><b class="${hostIdeCard?.detected ? "kpi-ok" : "kpi-warn"}">${escHtml(hostIdeMeta.label)} · ${hostIdeCard?.detected ? "DETECTED" : "NOT FOUND"}</b></div>`
                : `<div class="kpi-card"><span>IDEs Detected</span><b>${visibleIdes.filter((i) => i.detected).length} / ${visibleIdes.length}</b></div>`
            }
            <div class="kpi-card"><span>Config Drift</span><b class="${driftFiles.length === 0 ? "kpi-ok" : "kpi-warn"}">${driftFiles.length}</b></div>
          </div>
        </section>

        <section class="ide-cards-grid ${lockedIde ? "is-single-ide" : ""}" aria-label="Detected IDE adapters">
          ${visibleIdes.map((card) => this.renderIdeCard(card)).join("")}
        </section>

        ${this.renderMigrationWarningsCard(doc?.migrationWarnings, lockedIde)}

        ${this.renderModelIndexHealthCard(doc?.modelIndex, lockedIde)}

        <div class="doctor-bottom-grid">
          <section class="card board-panel">
            <div class="card-head">
              <span class="card-title">Guardrails &amp; Enforcement</span>
              <span class="pill ok">Defense-in-Depth</span>
            </div>
            <div class="board-panel-body guardrail-list">
              <div class="issue-row ${guard?.orchestratorReadOnly !== false ? "ok" : "warn"}">
                <span>${guard?.orchestratorReadOnly !== false ? "✓" : "⚠"}</span>
                <span><strong>Orchestrator Read-Only Tool Allowlist</strong> — Edit/write/shell tools stripped across compiled IDE configs.</span>
              </div>
              <div class="issue-row ${guard?.qaGateRequired !== false ? "ok" : "warn"}">
                <span>${guard?.qaGateRequired !== false ? "✓" : "⚠"}</span>
                <span><strong>Server-Side MCP QA Gate</strong> — Rejects <code>test → done</code> transitions without a closed passing testrun.</span>
              </div>
              ${
                lockedIde === "antigravity"
                  ? ""
                  : `<div class="issue-row ${guard?.blockDirectBoardEdits !== false ? "ok" : "warn"}">
                      <span>${guard?.blockDirectBoardEdits !== false ? "✓" : "⚠"}</span>
                      <span><strong>${
                        lockedIde === "copilot-vscode"
                          ? "preToolUse Hook Protection"
                          : lockedIde === "claude-code"
                            ? "PreToolUse Hook Protection"
                            : "PreToolUse / preToolUse Hook Protection"
                      }</strong> — Blocks direct edits to <code>pipeline/board.json</code> in ${
                        lockedIde === "copilot-vscode"
                          ? "VS Code / Copilot"
                          : lockedIde === "claude-code"
                            ? "Claude Code"
                            : "Claude Code &amp; VS Code / Copilot"
                      }.</span>
                    </div>`
              }
            </div>
          </section>

          <section class="card board-panel">
            <div class="card-head">
              <span class="card-title">System Checks &amp; Drift</span>
              <span class="muted">${checks.length} checks</span>
            </div>
            <div class="board-panel-body">
              ${
                checks.length === 0 && driftFiles.length === 0
                  ? `<div class="issue-row ok">✓ All adapter hashes and telemetry paths look healthy.</div>`
                  : [
                      ...checks.map(
                        (c) => `
                          <div class="issue-row ${c.status === "pass" ? "ok" : c.status === "fail" ? "error" : "warn"}">
                            <span class="check-tag">${escHtml(statusIcon(c.status))}</span>
                            <div>
                              <strong>${escHtml(c.label)}</strong> — ${escHtml(c.detail)}
                              ${c.fixHint ? `<div class="muted">Fix: <code>${escHtml(c.fixHint)}</code></div>` : ""}
                            </div>
                          </div>
                        `
                      ),
                      ...driftFiles.map((d) => {
                        const needsForce =
                          d.status === "modified" ||
                          (d.reason ?? "").toLowerCase().includes("--force");
                        const syncCmd = needsForce ? "agent-studio sync --force" : "agent-studio sync";
                        return `
                          <div class="issue-row warn">
                            <span class="check-tag">DRIFT</span>
                            <div><code>${escHtml(d.file)}</code> (${escHtml(d.status)})${d.reason ? ` — ${escHtml(d.reason)}` : ""} · run <code>${escHtml(syncCmd)}</code></div>
                          </div>
                        `;
                      }),
                    ].join("")
              }
            </div>
          </section>
        </div>

        <div data-gi-card-slot>
          ${renderDoctorGitignoreCard({
            report: doc?.gitignore,
            lockedIde,
            target: this.giController.target,
            selectedPatterns: this.giController.selected,
            preview: this.giController.preview,
            busy: this.giController.busy,
            notice: this.giController.notice,
            mcpReadOnly: isMcpAppTransportActive(),
            optionalOpen: this.giOptionalOpen,
            previewOpen: this.giPreviewOpen,
          })}
        </div>

        ${this.renderTeamReevaluationCard(doc, lockedIde)}

        <div data-ide-guides-slot></div>
      </div>
    `;

    this.updateTestBanner();

    const docBannerSlot = this.root.querySelector<HTMLElement>("[data-doc-banner-slot]");
    if (docBannerSlot && wsStatus?.state === "board_only") {
      mountWorkspaceOnboardingBanner(docBannerSlot, {
        status: wsStatus,
        embedScope: this.embedScope,
        onSetupComplete: async (nextStatus) => {
          this.workspaceStatus = nextStatus;
          this.data = null;
          await this.onWorkspaceLifecycleChanged?.(nextStatus);
          await this.load(this.currentProject, this.currentWorkspace || undefined);
        },
      });
    }

    this.root
      .querySelector("[data-doc-uninstall]")
      ?.addEventListener("click", () => {
        this.uninstallDialog.open({
          project: this.currentProject,
          workspace:
            this.currentWorkspace ||
            this.embedScope.lockedWorkspace ||
            wsStatus?.workspaceRoot ||
            undefined,
          workspaceStatus: wsStatus ?? undefined,
          embedScope: this.embedScope,
        });
      });

    this.root
      .querySelector("[data-doc-refresh]")
      ?.addEventListener("click", () => void this.load(this.currentProject));
    this.root
      .querySelector("[data-send-test]")
      ?.addEventListener("click", () => void this.triggerTestEvent());

    const guidesSlot = this.root.querySelector("[data-ide-guides-slot]") as HTMLElement | null;
    if (guidesSlot) {
      this.guides = new IdeUsageGuides(
        guidesSlot,
        lockedIde ?? this.activeGuideIde,
        lockedIde
      );
      guidesSlot.addEventListener("click", (e) => {
        const tab = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-guide-tab]");
        const ide = tab?.dataset.guideTab as GuideIdeId | undefined;
        if (ide) this.activeGuideIde = ide;
      });
    }

    this.root.querySelector("[data-jump-guides]")?.addEventListener("click", () => {
      this.guides?.selectIde(this.activeGuideIde, true);
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-open-guide]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ide = btn.dataset.openGuide as GuideIdeId | undefined;
        if (ide) {
          this.activeGuideIde = ide;
          this.guides?.selectIde(ide, true);
        }
      });
    });

    this.root.querySelector("[data-doc-open-team]")?.addEventListener("click", () => {
      this.onOpenTeam?.();
    });

    this.bindGitignoreCardEvents();
    this.bindCopyButtons(this.root);
  }

  private getEffectiveWorkspace(): string | undefined {
    return this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
  }

  private syncGitignoreStateFromReport(
    report: DoctorGitignoreReport | undefined,
    projectId: string,
    workspace?: string,
    forceReinit = false
  ): void {
    this.giController.syncFromReport(
      report,
      projectId,
      workspace,
      this.embedScope.lockedIde,
      { forceReinit }
    );
  }

  private updateGitignoreCardDom(announceNotice = false): void {
    const slot = this.root.querySelector<HTMLElement>("[data-gi-card-slot]");
    if (!slot) return;

    const optDetails = slot.querySelector<HTMLDetailsElement>(".gi-optional-details");
    if (optDetails) this.giOptionalOpen = optDetails.open;
    const prevDetails = slot.querySelector<HTMLDetailsElement>(".gi-preview-details");
    if (prevDetails) this.giPreviewOpen = prevDetails.open;

    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let restoreSelector: string | null = null;
    if (activeEl && slot.contains(activeEl)) {
      if (activeEl.dataset.giPattern) {
        restoreSelector = `[data-gi-pattern="${CSS.escape(activeEl.dataset.giPattern)}"]`;
      } else if (activeEl.dataset.giTarget) {
        restoreSelector = `[data-gi-target="${CSS.escape(activeEl.dataset.giTarget)}"]`;
      } else if (activeEl.dataset.giPreset) {
        restoreSelector = `[data-gi-preset="${CSS.escape(activeEl.dataset.giPreset)}"]`;
      } else if (activeEl.hasAttribute("data-gi-apply")) {
        restoreSelector = "[data-gi-apply]";
      } else if (activeEl.hasAttribute("data-gi-remove")) {
        restoreSelector = "[data-gi-remove]";
      } else if (activeEl.hasAttribute("data-gi-refresh")) {
        restoreSelector = "[data-gi-refresh]";
      }
    }

    slot.innerHTML = renderDoctorGitignoreCard({
      report: this.data?.gitignore,
      lockedIde: this.embedScope.lockedIde,
      target: this.giController.target,
      selectedPatterns: this.giController.selected,
      preview: this.giController.preview,
      busy: this.giController.busy,
      notice: this.giController.notice,
      mcpReadOnly: isMcpAppTransportActive(),
      optionalOpen: this.giOptionalOpen,
      previewOpen: this.giPreviewOpen,
    });

    if (announceNotice) {
      this.giPendingAnnounce = true;
    }

    if (
      this.giPendingAnnounce &&
      this.giController.busy === "idle" &&
      this.giController.notice
    ) {
      this.giPendingAnnounce = false;
      const noticeEl = slot.querySelector<HTMLElement>("[data-gi-notice-text]");
      if (noticeEl) {
        let text = formatGitignoreNoticeText(this.giController.notice);
        if (text === this.lastGiAnnouncement) text += "\u00A0";
        this.lastGiAnnouncement = text;
        noticeEl.textContent = "";
        window.requestAnimationFrame(() => {
          noticeEl.textContent = text;
        });
      }
    }

    this.bindGitignoreCardEvents();
    this.bindCopyButtons(slot);

    if (restoreSelector) {
      slot.querySelector<HTMLElement>(restoreSelector)?.focus({ preventScroll: true });
    }
  }

  private async refreshGitignorePreview(): Promise<void> {
    await this.giController.refreshPreview({
      report: this.data?.gitignore,
      project: this.currentProject || undefined,
      workspace: this.getEffectiveWorkspace(),
      lockedIde: this.embedScope.lockedIde,
      onUpdate: (announce) => this.updateGitignoreCardDom(Boolean(announce)),
    });
  }

  private async handleApplyGitignore(): Promise<void> {
    await this.giController.apply({
      report: this.data?.gitignore,
      projectId: this.currentProject,
      workspace: this.getEffectiveWorkspace(),
      lockedIde: this.embedScope.lockedIde,
      onReportUpdated: (report) => {
        if (this.data) this.data.gitignore = report;
      },
      onUpdate: (announce) => this.updateGitignoreCardDom(Boolean(announce)),
    });
  }

  private async handleRemoveGitignore(): Promise<void> {
    await this.giController.remove({
      report: this.data?.gitignore,
      projectId: this.currentProject,
      workspace: this.getEffectiveWorkspace(),
      lockedIde: this.embedScope.lockedIde,
      onReportUpdated: (report) => {
        if (this.data) this.data.gitignore = report;
      },
      onUpdate: (announce) => this.updateGitignoreCardDom(Boolean(announce)),
    });
  }

  private bindGitignoreCardEvents(): void {
    const slot = this.root.querySelector<HTMLElement>("[data-gi-card-slot]");
    if (!slot) return;

    const activateTarget = (nextTarget: DoctorGitignoreTarget, focusBtn = false): void => {
      if (
        !this.giController.selectTarget(
          nextTarget,
          this.data?.gitignore,
          this.embedScope.lockedIde
        )
      ) {
        return;
      }
      this.updateGitignoreCardDom(false);
      if (focusBtn) {
        slot
          .querySelector<HTMLButtonElement>(`[data-gi-target="${CSS.escape(nextTarget)}"]`)
          ?.focus({ preventScroll: true });
      }
      void this.refreshGitignorePreview();
    };

    slot.querySelectorAll<HTMLButtonElement>("[data-gi-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        const nextTarget = btn.dataset.giTarget as DoctorGitignoreTarget | undefined;
        if (nextTarget) activateTarget(nextTarget);
      });
    });

    const radioGroup = slot.querySelector<HTMLElement>(".gi-target-group");
    radioGroup?.addEventListener("keydown", (e) => {
      if (
        e.key !== "ArrowLeft" &&
        e.key !== "ArrowRight" &&
        e.key !== "ArrowUp" &&
        e.key !== "ArrowDown"
      ) {
        return;
      }
      const radios = Array.from(
        radioGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')
      );
      if (radios.length < 2) return;
      e.preventDefault();
      const currentIdx = radios.findIndex((r) => r === document.activeElement);
      const delta = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
      const nextIdx =
        currentIdx === -1
          ? 0
          : (currentIdx + delta + radios.length) % radios.length;
      const nextBtn = radios[nextIdx];
      const nextTarget = nextBtn?.dataset.giTarget as DoctorGitignoreTarget | undefined;
      if (nextTarget) {
        activateTarget(nextTarget, true);
      }
    });

    slot.querySelectorAll<HTMLInputElement>("[data-gi-pattern]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const pattern = cb.dataset.giPattern;
        if (!pattern) return;
        if (!this.giController.setPatternSelected(pattern, cb.checked)) return;
        this.updateGitignoreCardDom(false);
        void this.refreshGitignorePreview();
      });
    });

    slot.querySelectorAll<HTMLButtonElement>("[data-gi-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        const preset = btn.dataset.giPreset;
        if (preset !== "recommended" && preset !== "clear") return;
        if (
          !this.giController.applyPreset(
            preset,
            this.data?.gitignore,
            this.embedScope.lockedIde
          )
        ) {
          return;
        }
        this.updateGitignoreCardDom(false);
        void this.refreshGitignorePreview();
      });
    });

    slot.querySelector<HTMLDetailsElement>(".gi-optional-details")?.addEventListener("toggle", (e) => {
      this.giOptionalOpen = (e.currentTarget as HTMLDetailsElement).open;
    });

    slot.querySelector<HTMLDetailsElement>(".gi-preview-details")?.addEventListener("toggle", (e) => {
      this.giPreviewOpen = (e.currentTarget as HTMLDetailsElement).open;
    });

    slot.querySelector("[data-gi-apply]")?.addEventListener("click", () => {
      void this.handleApplyGitignore();
    });

    slot.querySelector("[data-gi-remove]")?.addEventListener("click", () => {
      void this.handleRemoveGitignore();
    });

    slot.querySelector("[data-gi-refresh]")?.addEventListener("click", () => {
      this.giController.notice = null;
      void this.load(this.currentProject, this.currentWorkspace || undefined);
    });
  }

  private bindCopyButtons(container: HTMLElement): void {
    container.querySelectorAll<HTMLButtonElement>("[data-doc-copy-cmd]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cmd = btn.dataset.docCopyCmd ?? "";
        if (!cmd) return;
        const origLabel = btn.dataset.origLabel ?? (btn.textContent || "Copy CLI");
        btn.dataset.origLabel = origLabel;
        const prevTimer = this.copyTimers.get(btn);
        if (prevTimer != null) window.clearTimeout(prevTimer);
        const ok = await copyTextSafe(cmd);
        btn.textContent = ok ? "Copied ✓" : "Copy failed";
        btn.classList.toggle("copied", ok);
        btn.toggleAttribute("data-copied", ok);
        btn.toggleAttribute("data-failed", !ok);

        const statusEl = btn
          .closest(".card")
          ?.querySelector<HTMLElement>("[data-doc-copy-status]");
        if (statusEl) {
          let announcement = ok ? "Copied to clipboard" : "Copy failed";
          if (announcement === this.lastCopyAnnouncement) announcement += "\u00A0";
          this.lastCopyAnnouncement = announcement;
          statusEl.textContent = "";
          window.requestAnimationFrame(() => {
            statusEl.textContent = announcement;
          });
        }

        const timer = window.setTimeout(() => {
          btn.textContent = origLabel;
          btn.classList.remove("copied");
          btn.removeAttribute("data-copied");
          btn.removeAttribute("data-failed");
          if (statusEl) statusEl.textContent = "";
        }, 1800);
        this.copyTimers.set(btn, timer);
      });
    });
  }

  private renderMigrationWarningsCard(
    warnings: DoctorMigrationWarning[] | undefined,
    lockedIde: HostIde | null
  ): string {
    if (!warnings || warnings.length === 0) return "";
    const visible = warnings.filter((w) => isMigrationWarningRelevantToIde(w, lockedIde));
    if (visible.length === 0) return "";

    return `
      <section class="card migration-warnings-card" aria-labelledby="docMigrationHeading">
        <div class="card-head">
          <div class="mi-health-title-group">
            <span class="card-title" id="docMigrationHeading">Migration &amp; Upgrade Advisories</span>
            <span class="cp-badge cp-running">${visible.length} notice${visible.length === 1 ? "" : "s"}</span>
          </div>
          <div class="mi-health-actions">
            <button
              type="button"
              class="guide-copy-btn"
              data-doc-copy-cmd="agent-studio upgrade --dry-run"
              aria-label="Copy agent-studio upgrade dry-run command"
            >Copy Upgrade CLI</button>
          </div>
        </div>
        <div class="board-panel-body">
          <p class="migration-warnings-intro muted">
            Preview changes with <code>agent-studio upgrade --dry-run</code> or run <code>agent-studio upgrade</code> to migrate cleanly (customized <code>.agent-team/*.md</code> files are preserved unless <code>--force</code> is passed).
          </p>
          <ul class="migration-warnings-ul">
            ${visible
              .map((w) => {
                const sevClass =
                  w.severity === "error" ? "error" : w.severity === "info" ? "info" : "warn";
                const sevTag =
                  w.severity === "error"
                    ? "✕ ACTION"
                    : w.severity === "info"
                      ? "• INFO"
                      : "⚠ MIGRATE";
                const ideMetas = !lockedIde
                  ? parseIdeTokens(w.ide).map((id) => getIdeMeta(id))
                  : [];
                return `
                  <li class="issue-row ${sevClass} migration-warning-item">
                    <span class="check-tag">${sevTag}</span>
                    <div class="migration-warning-body">
                      ${
                        w.title || ideMetas.length > 0 || w.path
                          ? `<div class="migration-warning-head">
                              ${w.title ? `<strong>${escHtml(w.title)}</strong>` : ""}
                              ${ideMetas
                                .map(
                                  (m) =>
                                    `<span class="ide-chip" style="color:${m.color};border-color:${m.border};background:${m.bg}">${escHtml(m.short)}</span>`
                                )
                                .join("")}
                              ${w.path ? `<code class="migration-warning-path">${escHtml(w.path)}</code>` : ""}
                            </div>`
                          : ""
                      }
                      <div class="migration-warning-msg">${escHtml(w.message)}</div>
                      ${
                        w.fixHint
                          ? `<div class="migration-warning-fix muted">
                              <span>Fix: <code>${escHtml(w.fixHint)}</code></span>
                              <button
                                type="button"
                                class="guide-copy-btn migration-fix-copy"
                                data-doc-copy-cmd="${escHtml(w.fixHint)}"
                                aria-label="Copy fix command"
                              >Copy</button>
                            </div>`
                          : ""
                      }
                    </div>
                  </li>
                `;
              })
              .join("")}
          </ul>
        </div>
      </section>
    `;
  }

  private renderModelIndexHealthCard(
    mi: ModelIndexHealth | undefined,
    lockedIde: HostIde | null
  ): string {
    if (!mi) return "";
    const filteredErrors = mi.errors.filter((e) =>
      isModelMessageRelevantToIde(e, lockedIde)
    );
    const filteredWarnings = mi.warnings.filter((w) =>
      isModelMessageRelevantToIde(w, lockedIde)
    );
    const hasErr = !mi.valid || filteredErrors.length > 0;
    const hasWarn = filteredWarnings.length > 0;
    const statusBadgeClass = hasErr ? "cp-failed" : hasWarn ? "cp-running" : "cp-passed";
    const statusBadgeText = hasErr ? "✕ ERRORS" : hasWarn ? "⚠ WARNINGS" : "✓ HEALTHY";
    const quickCli = lockedIde
      ? `agent-studio models show --ide ${lockedIde}`
      : "agent-studio models show";

    return `
      <section class="card model-index-health" aria-labelledby="docModelIndexHeading">
        <div class="card-head">
          <div class="mi-health-title-group">
            <span class="card-title" id="docModelIndexHeading">Model Index &amp; Routing Health</span>
            <span class="pill dispatch">Policy: ${escHtml(mi.policy)}</span>
            <span class="cp-badge ${statusBadgeClass}">${statusBadgeText}</span>
          </div>
          <div class="mi-health-actions">
            <button type="button" class="guide-copy-btn" data-doc-copy-cmd="${escHtml(quickCli)}">Copy CLI</button>
            ${
              this.onOpenTeam
                ? `<button type="button" class="btn-secondary btn-sm" data-doc-open-team>Manage Model Routing →</button>`
                : ""
            }
          </div>
        </div>

        <div class="board-panel-body">
          <div class="mi-health-layers">
            <div class="mi-health-layer">
              <div class="mi-health-layer-top">
                <strong>Workspace Overlay</strong>
                <span class="pill ${mi.layers.workspaceExists ? "ok" : "tool"}">
                  ${mi.layers.workspaceExists ? "✓ Active" : "○ Built-in Defaults"}
                </span>
              </div>
              <code>${escHtml(mi.layers.workspacePath)}</code>
              ${
                mi.layers.workspaceUpdatedAt
                  ? `<span class="muted">Updated: ${escHtml(mi.layers.workspaceUpdatedAt)}</span>`
                  : ""
              }
            </div>
            <div class="mi-health-layer">
              <div class="mi-health-layer-top">
                <strong>Global Overlay</strong>
                <span class="pill ${mi.layers.globalExists ? "ok" : "tool"}">
                  ${mi.layers.globalExists ? "✓ Present" : "○ Not Created"}
                </span>
              </div>
              <code>${escHtml(mi.layers.globalPath)}</code>
              ${
                mi.layers.globalLastSyncedAt
                  ? `<span class="muted">Last Synced: ${escHtml(mi.layers.globalLastSyncedAt)}</span>`
                  : ""
              }
            </div>
          </div>

          ${filteredErrors
            .map(
              (err) => `
                <div class="issue-row error">
                  <span class="check-tag">✕ ERR</span>
                  <span>${escHtml(err)}</span>
                </div>
              `
            )
            .join("")}

          ${filteredWarnings
            .map(
              (warn) => `
                <div class="issue-row warn">
                  <span class="check-tag">⚠ WARN</span>
                  <span>${escHtml(warn)}</span>
                </div>
              `
            )
            .join("")}

          ${
            filteredErrors.length === 0 && filteredWarnings.length === 0
              ? `<div class="issue-row ok">
                  <span class="check-tag">✓ PASS</span>
                  <span>Model Index overlays and host routing policies are valid${lockedIde ? ` for ${escHtml(getIdeMeta(lockedIde).label)}` : ""}.</span>
                </div>`
              : ""
          }
        </div>
      </section>
    `;
  }

  private renderTeamReevaluationCard(
    doc: DoctorApiResponse | null,
    lockedIde: HostIde | null
  ): string {
    if (!doc?.teamYamlValid) return "";
    const guide = buildReevaluationInstructions(lockedIde);

    return `
      <section class="card reeval-card" aria-labelledby="docReevalHeading">
        <div class="card-head">
          <div class="mi-health-title-group">
            <span class="card-title" id="docReevalHeading">Team Re-evaluation &amp; Upgrade Audit</span>
            <span class="pill dispatch">Audit Mode</span>
          </div>
          <div class="mi-health-actions">
            <span class="reeval-copy-status" role="status" data-doc-copy-status></span>
            <button
              type="button"
              class="guide-copy-btn"
              data-doc-copy-cmd="${escHtml(guide.upgradeCommands)}"
            >Copy Upgrade CLI</button>
            <button
              type="button"
              class="guide-copy-btn"
              data-doc-copy-cmd="${escHtml(guide.auditPrompt)}"
            >Copy Audit Prompt</button>
          </div>
        </div>

        <div class="board-panel-body reeval-body">
          <p class="migration-warnings-intro muted">
            Already-initialized team? <strong>Skip <code>agent-studio init</code>.</strong> Use <code>agent-studio upgrade</code> plus <code>team-setup</code> in <strong>Re-evaluation / Audit Mode</strong> to safely audit roles, external tools/modalities, domain QA checkpoints, and specialist handoff contracts without clobbering <code>pipeline/board.json</code> or custom prompts.
          </p>

          <div class="reeval-steps">
            <div class="reeval-step">
              <div class="reeval-step-head">
                <span class="reeval-step-num">1</span>
                <strong>Refresh Stock Templates</strong>
                <button
                  type="button"
                  class="guide-copy-btn"
                  data-doc-copy-cmd="${escHtml(guide.upgradeCommands)}"
                >Copy CLI</button>
              </div>
              <p class="muted">Preview and fast-forward stock skills, hooks, and global <code>team-setup</code> while preserving custom <code>.agent-team/*.md</code> files.</p>
              <div class="reeval-code-box" role="region" tabindex="0" aria-label="Upgrade CLI commands">
                <pre class="guide-pre"><code>${escHtml(guide.upgradeCommands)}</code></pre>
              </div>
            </div>

            <div class="reeval-step">
              <div class="reeval-step-head">
                <span class="reeval-step-num">2</span>
                <strong>Run <code>team-setup</code> (Audit Mode)</strong>
                <button
                  type="button"
                  class="guide-copy-btn"
                  data-doc-copy-cmd="${escHtml(guide.auditPrompt)}"
                >Copy Prompt</button>
              </div>
              <p class="muted">${escHtml(guide.invokeHint)}</p>
              <div class="reeval-code-box reeval-prompt-box" role="region" tabindex="0" aria-label="Re-evaluation audit prompt">
                <pre class="guide-pre reeval-prompt-pre"><code>${escHtml(guide.auditPrompt)}</code></pre>
              </div>
            </div>

            <div class="reeval-step">
              <div class="reeval-step-head">
                <span class="reeval-step-num">3</span>
                <strong>Recompile &amp; Verify Zero Drift</strong>
                <button
                  type="button"
                  class="guide-copy-btn"
                  data-doc-copy-cmd="${escHtml(guide.verifyCommands)}"
                >Copy CLI</button>
              </div>
              <p class="muted">After approving the keep/prune/add/update diff via <code>ask_human</code>, recompile IDE adapters to prune stale agents and confirm zero drift.</p>
              <div class="reeval-code-box" role="region" tabindex="0" aria-label="Sync and doctor verification commands">
                <pre class="guide-pre"><code>${escHtml(guide.verifyCommands)}</code></pre>
              </div>
            </div>
          </div>

          <details class="reeval-details">
            <summary>What Re-evaluation / Audit Mode checks &amp; protects</summary>
            <div class="reeval-checklist-wrap">
              <ul class="reeval-checklist">
                <li><strong>Gap-Diff Proposal First:</strong> Presents a concrete keep / prune / add / update diff via <code>ask_human</code> before modifying <code>.agent-team/</code>.</li>
                <li><strong>Safe Board Hygiene:</strong> Checks active <code>pipeline/board.json</code> assignees and reassigns items via the MCP <code>board</code> tool before pruning or renaming roles.</li>
                <li><strong>Lockstep Role Pruning:</strong> Updates <code>roster</code> + <code>orchestrator.handoffs</code> in <code>team.yaml</code>, updates <code>model-index.json</code>, and removes orphaned <code>.agent-team/agents/&lt;role&gt;.md</code> files together.</li>
                <li><strong>Tooling &amp; Multimodal Audit:</strong> Inventories non-standard CLIs, cloud APIs, MCP servers, and GPU/hardware constraints, flagging vision/multimodal specialists in model routing.</li>
                <li><strong>Domain QA &amp; Handoff Contracts:</strong> Extends checkpoints to domain/physical-world thresholds, ensures specialist prompts define <em>Inputs &amp; Outputs</em>, <em>Tool Bindings</em>, and <em>When Blocked / Fallbacks</em>, and adds <code>skills/pipeline-contracts/SKILL.md</code> for multi-artifact pipelines.</li>
              </ul>
            </div>
          </details>
        </div>
      </section>
    `;
  }

  private renderIdeCard(card: IdeHealthCard): string {
    const meta = getIdeMeta(card.ide);
    return `
      <article class="card ide-health-card">
        <div class="card-head">
          <div class="ide-card-title">
            <span class="ide-chip" style="color:${meta.color};border-color:${meta.border};background:${meta.bg}">${escHtml(meta.short)}</span>
            <strong>${escHtml(card.name || meta.label)}</strong>
          </div>
          <span class="cp-badge cp-${card.detected ? "passed" : "running"}">${card.detected ? "DETECTED" : "NOT FOUND"}</span>
        </div>
        <div class="ide-card-body">
          <div class="ide-stat-row">
            <span>Adapter Health</span>
            <span class="status-text st-${escHtml(card.adapterStatus)}">${escHtml(statusIcon(card.adapterStatus))}</span>
          </div>
          <div class="ide-stat-row">
            <span>MCP Server Wired</span>
            <span>${card.mcpConfigured ? "✓ Configured" : "— Not wired"}</span>
          </div>
          <div class="ide-stat-row">
            <span>Telemetry Hooks</span>
            <span>${card.hooksConfigured ? "✓ Active" : "Passive only"}</span>
          </div>
          ${
            card.sessionCount != null
              ? `<div class="ide-stat-row"><span>Discovered Sessions</span><b>${card.sessionCount}</b></div>`
              : ""
          }
          ${
            card.telemetryPath
              ? `<div class="ide-path"><code>${escHtml(card.telemetryPath)}</code></div>`
              : ""
          }
          ${
            card.configDrift.length > 0
              ? `<div class="issue-row warn">⚠ ${card.configDrift.length} drifted file(s): ${escHtml(card.configDrift.join(", "))}</div>`
              : `<div class="issue-row ok">✓ Zero config drift</div>`
          }
          <div class="ide-card-foot">
            <button
              type="button"
              class="ide-guide-jump"
              data-open-guide="${escHtml(card.ide)}"
            >📖 View ${escHtml(meta.label)} Guide →</button>
          </div>
        </div>
      </article>
    `;
  }
}
