import {
  fetchModelIndex,
  fetchTeam,
  fetchWorkspaceStatus,
  patchModelIndex,
  patchTeamRouting,
} from "../api.js";
import { ModelIndexDialog } from "../components/ModelIndexDialog.js";
import { mountWorkspaceOnboardingCard } from "../components/WorkspaceOnboardingCard.js";
import {
  buildDefaultModelIndex,
  synthesizeModelIndexViewFromTeam,
} from "../state/modelIndex.js";
import type {
  EmbedScope,
  HostIde,
  IdeModelOverride,
  ModelIndexView,
  ModelRoutingPolicy,
  ModelTier,
  ResolvedIdeModel,
  RoleModelRouting,
  TeamDefinitionEntry,
  TeamDetailsResponse,
  TeamRosterEntry,
  TeamSkillEntry,
  TeamSourceIde,
  WorkflowModelRouting,
  WorkspaceSetupStatus,
} from "../types.js";
import { TeamMethodologyPanel } from "./TeamMethodologyPanel.js";
import { copyTextSafe, escHtml, getIdeMeta } from "../utils.js";
import { renderIcon } from "../utils/icons.js";

type TeamWorkspaceTab = "roster" | "explorer" | "routing" | "methodology";
type RosterFilter = "all" | "reasoning" | "balanced" | "fast" | "orch-qa";
type SourceFilter =
  | "all"
  | "project-custom"
  | "global"
  | "core"
  | "workspace"
  | TeamSourceIde;
type CatalogTab = "definitions" | "skills";
type DefinitionScope = "project" | "global";
type SkillOrigin = "core" | "workspace";

interface DefinitionClassification {
  isRoster: boolean;
  scope: DefinitionScope;
  isProjectCustom: boolean;
}

const ALL_HOST_IDES: HostIde[] = ["antigravity", "claude-code", "copilot-vscode"];

const IDE_SOURCE_FILTERS: Array<{ id: TeamSourceIde; label: string }> = [
  { id: "canonical", label: "Canonical" },
  { id: "antigravity", label: "Antigravity" },
  { id: "claude-code", label: "Claude Code" },
  { id: "copilot-vscode", label: "VS Code" },
];

const CORE_SKILL_IDS = new Set([
  "agile-board-workflow",
  "architecture-review",
  "architecture-spec",
  "code-review",
  "model-routing",
  "platform-validation",
  "qa-validation",
  "release-management",
  "session-retrospective",
  "team-setup",
  "token-efficiency",
  "ux-review",
]);

function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function getDefinitionKey(def: TeamDefinitionEntry): string {
  return `${def.source_ide}::${def.id}::${def.source_path}`;
}

function getSkillKey(skill: TeamSkillEntry): string {
  return `${skill.source_ide}::${skill.id}::${skill.source_path}`;
}

function getDefinitionScope(
  def: TeamDefinitionEntry,
  team: TeamDetailsResponse
): DefinitionScope {
  if (def.source_ide === "canonical") return "project";
  const normPath = normalizePosixPath(def.source_path || "");
  if (!normPath) return "project";

  if (
    normPath.includes("/.gemini/antigravity/agents/") ||
    normPath.includes("/.gemini/config/plugins/") ||
    normPath.includes("/.copilot/")
  ) {
    return "global";
  }

  const normRoot = team.project.root ? normalizePosixPath(team.project.root) : "";
  if (normRoot) {
    if (normPath === normRoot || normPath.startsWith(`${normRoot}/`)) {
      return "project";
    }
    if (
      normPath.includes("/.agents/agents/") ||
      normPath.includes("/.agents/plugins/") ||
      normPath.includes("/.github/agents/") ||
      normPath.includes("/.agent-team/agents/")
    ) {
      return "project";
    }
    return "global";
  }

  if (
    /^([a-z]:)?\/(users|home)\/[^/]+\/\.claude\/agents\//.test(normPath) ||
    normPath.startsWith("/root/.claude/agents/") ||
    /^([a-z]:)?\/(users|home)\/[^/]+\/\.copilot\//.test(normPath) ||
    normPath.startsWith("/root/.copilot/")
  ) {
    return "global";
  }
  return "project";
}

function classifyDefinition(
  def: TeamDefinitionEntry,
  team: TeamDetailsResponse,
  rosterIds: Set<string>
): DefinitionClassification {
  const projectId = team.project.id?.toLowerCase() ?? "";
  let isRoster = Boolean(def.roleType || def.boardRole) || rosterIds.has(def.id);
  if (!isRoster && projectId) {
    for (const rid of rosterIds) {
      if (def.id === `${projectId}-${rid}`) {
        isRoster = true;
        break;
      }
    }
  }
  const scope = getDefinitionScope(def, team);
  return {
    isRoster,
    scope,
    isProjectCustom: !isRoster && scope === "project",
  };
}

function classifySkillOrigin(skill: TeamSkillEntry): SkillOrigin {
  const cleanId = skill.id.toLowerCase();
  if (CORE_SKILL_IDS.has(cleanId)) return "core";
  const normPath = normalizePosixPath(skill.source_path || "");
  for (const coreId of CORE_SKILL_IDS) {
    if (normPath.includes(`/skills/${coreId}/`)) return "core";
  }
  return "workspace";
}

function extractSkillTriggers(skill: TeamSkillEntry): string {
  const desc = (skill.description || "").trim();
  const useWhenMatch = desc.match(/(?:use\s+when|trigger\s+on|triggers?:)\s+(.+)/i);
  if (useWhenMatch?.[1]) {
    return useWhenMatch[1].trim();
  }
  if (desc) return desc;
  const firstBodyLine = (skill.preview || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("---") && !l.startsWith("#") && !l.startsWith("name:"));
  return firstBodyLine || "Loaded on demand when matching agent task context.";
}

function sourceIdeBadgeClass(source: TeamSourceIde): string {
  if (source === "canonical") return "is-canonical";
  return `is-${source}`;
}

function sourceIdeLabel(source: TeamSourceIde, short = false): string {
  if (source === "canonical") return "Canonical";
  const meta = getIdeMeta(source);
  return short ? meta.short : meta.label;
}

function policySummaryLabel(policy: ModelRoutingPolicy): string {
  if (policy === "defer-to-host") return "Defer to Host Picker";
  if (policy === "pinned") return "Pinned Exact Models";
  return "Prefer Fallback";
}

function getPolicyOptionLabel(
  policy: ModelRoutingPolicy,
  lockedIde: HostIde | null
): string {
  if (policy === "prefer-fallback") return "Prefer Fallback (Recommended)";
  if (policy === "pinned") return "Pinned Exact Models";
  if (lockedIde === "antigravity") return "Defer to Host Picker (/swarm · UI picker)";
  if (lockedIde === "copilot-vscode") return "Defer to Host Picker (Copilot Fusion / Auto)";
  if (lockedIde === "claude-code") return "Defer to Host Picker (/model · env)";
  return "Defer to Host Picker (/swarm · Fusion · /model)";
}

function getPolicyDescription(
  policy: ModelRoutingPolicy,
  lockedIde: HostIde | null
): string {
  if (lockedIde === "antigravity") {
    if (policy === "prefer-fallback") {
      return "Emits portable Antigravity tier enums (flash_lite/flash/pro) — compatible with /swarm and the UI model picker.";
    }
    if (policy === "defer-to-host") {
      return "Emits model: inherit so Antigravity /swarm and user UI model selection govern every role.";
    }
    return "Emits pinned Antigravity model IDs directly into compiled agent frontmatter.";
  }
  if (lockedIde === "copilot-vscode") {
    if (policy === "prefer-fallback") {
      return "Emits ordered Copilot runtime model ID fallback arrays with model-policy: preferred — preserves Copilot Fusion / Auto overrides.";
    }
    if (policy === "defer-to-host") {
      return "Omits model and model-policy completely so Copilot Fusion / Auto (and Auto discounts) govern selection.";
    }
    return "Emits explicit Copilot runtime model IDs with model-policy: required (bypasses Copilot Fusion / Auto overrides).";
  }
  if (lockedIde === "claude-code") {
    if (policy === "prefer-fallback") {
      return "Emits portable Claude Code family aliases (haiku/sonnet/opus) — yields to CLAUDE_CODE_SUBAGENT_MODEL and /model.";
    }
    if (policy === "defer-to-host") {
      return "Emits model: inherit so CLAUDE_CODE_SUBAGENT_MODEL and session /model govern every role.";
    }
    return "Emits pinned concrete Claude model IDs into .claude/agents/<role>.md frontmatter.";
  }
  if (policy === "prefer-fallback") {
    return "Emits portable tier enums (flash_lite/flash/pro), family aliases (haiku/sonnet/opus), and Copilot model-policy: preferred runtime ID arrays — compatible with /swarm, Copilot Fusion, and /model.";
  }
  if (policy === "defer-to-host") {
    return "Emits model: inherit for Antigravity & Claude Code and omits model/model-policy in VS Code Copilot so /swarm, Copilot Fusion/Auto (10% Auto discount), and /model always govern selection.";
  }
  return "Emits explicit concrete model IDs and sets Copilot model-policy: required (bypasses Copilot Fusion / Auto overrides).";
}

function getRespectOrchestratorLabel(lockedIde: HostIde | null): string {
  if (lockedIde === "antigravity") return "Respect Built-in Orchestrators (/swarm)";
  if (lockedIde === "copilot-vscode") return "Respect Built-in Orchestrators (Copilot Fusion)";
  if (lockedIde === "claude-code") return "Respect Built-in Orchestrators (/model)";
  return "Respect Built-in Orchestrators (/swarm · Fusion)";
}

function getHostCueBadgeText(lockedIde: HostIde | null): string {
  if (lockedIde === "antigravity") return "Host /swarm";
  if (lockedIde === "copilot-vscode") return "Host Fusion / Auto";
  if (lockedIde === "claude-code") return "Host /model";
  return "Host /swarm · Auto";
}

function defaultTierForRole(roleType: string, roleId: string): ModelTier {
  const id = roleId.toLowerCase();
  const rt = roleType.toLowerCase();
  if (rt === "orchestrator" || id === "orchestrator") return "balanced";
  if (rt === "qa" || id === "qa-validator") return "balanced";
  if (
    id === "architect" ||
    id === "ux-designer" ||
    id === "code-reviewer" ||
    rt === "design" ||
    rt === "ux" ||
    rt === "review"
  ) {
    return "reasoning";
  }
  return "balanced";
}

function formatSelectionPriority(priority?: readonly string[]): string {
  const list = priority && priority.length > 0 ? priority : ["accuracy", "cost", "speed"];
  return list
    .map((p) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : ""))
    .filter(Boolean)
    .join(" → ");
}

function parseOverrideObject(raw: IdeModelOverride | undefined): {
  mode: "tier" | "custom" | "omit";
  primary: string;
  fallbackText: string;
  copilotPolicy: "" | "preferred" | "required";
} {
  if (!raw) {
    return { mode: "tier", primary: "", fallbackText: "", copilotPolicy: "" };
  }
  if (typeof raw === "string") {
    return { mode: "custom", primary: raw, fallbackText: "", copilotPolicy: "" };
  }
  if (Array.isArray(raw)) {
    return {
      mode: "custom",
      primary: raw[0] ?? "",
      fallbackText: raw.join(", "),
      copilotPolicy: "",
    };
  }
  if (raw.omit) {
    return {
      mode: "omit",
      primary: raw.primary ?? "",
      fallbackText: (raw.fallback ?? []).join(", "),
      copilotPolicy: raw.copilotPolicy ?? "",
    };
  }
  return {
    mode: "custom",
    primary: raw.primary ?? "",
    fallbackText: (raw.fallback ?? []).join(", "),
    copilotPolicy: raw.copilotPolicy ?? "",
  };
}

export class TeamView {
  private root: HTMLElement;
  private onWorkspaceConfigured?: (status: WorkspaceSetupStatus) => void | Promise<void>;
  private currentProject = "";
  private currentWorkspace = "";
  private embedScope: EmbedScope = {
    embedMode: false,
    lockedIde: null,
    lockedWorkspace: "",
  };
  private data: TeamDetailsResponse | null = null;
  private workspaceStatus: WorkspaceSetupStatus | null = null;
  private modelIndex: ModelIndexView | null = null;
  private loading = false;
  private loadSeq = 0;
  private savingRouting = false;
  private syncOnSave = true;
  private routingStatus: {
    kind: "ok" | "error" | "info";
    text: string;
    retryFn?: () => void;
  } | null = null;
  private errorMsg: string | null = null;

  // Cycle 3 Rev 2 calm 3-tab workspace state
  private activeTab: TeamWorkspaceTab = "roster";
  private showGuides = false;
  private expandedTips = new Set<string>();
  private rosterFilter: RosterFilter = "all";
  private rosterSearch = "";
  private selectedRoleId = "";
  private catalogTab: CatalogTab = "definitions";
  private sourceFilter: SourceFilter = "all";
  private explorerSearch = "";
  private selectedDefKey = "";
  private selectedSkillKey = "";

  private copyAnnounceToggle = false;
  private copyTimers = new WeakMap<HTMLButtonElement, number>();
  private lastPayloadKey = "";
  private pendingRender = false;
  private onRootFocusOut: () => void;

  private dialog: HTMLDialogElement;
  private modelIndexDialog: ModelIndexDialog;
  private methodologyPanel: TeamMethodologyPanel;
  private modalCopyText = "";
  private modalCopyLabel = "Copy Prompt";

  constructor(
    root: HTMLElement,
    opts?: { onWorkspaceConfigured?: (status: WorkspaceSetupStatus) => void | Promise<void> }
  ) {
    this.root = root;
    this.onWorkspaceConfigured = opts?.onWorkspaceConfigured;

    const dlg = document.createElement("dialog");
    dlg.className = "team-detail-dialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "teamDialogTitle");
    dlg.innerHTML = `
      <div class="insp-sheet-shell">
        <div class="sheet-handle" aria-hidden="true"></div>
        <div class="insp-sheet-head">
          <div class="insp-title-row" data-td-title>
            <h1 class="insp-title mi-dialog-h1" id="teamDialogTitle">Agent Details</h1>
          </div>
          <div class="insp-head-actions">
            <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-td-copy>${renderIcon("copy", { size: 13 })} <span>Copy Prompt</span></button>
            <button type="button" class="insp-icon-btn" data-td-close aria-label="Close details">${renderIcon("close", { size: 16 })}</button>
          </div>
        </div>
        <div class="insp-sheet-body" data-td-body></div>
        <div class="visually-hidden" role="status" aria-live="polite" data-td-live-announcer></div>
      </div>
    `;
    document.body.appendChild(dlg);
    this.dialog = dlg;

    // Safari light-dismiss fallback requiring pointerdown + pointerup outside dialog box
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent): boolean => {
        const r = dlg.getBoundingClientRect();
        return (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        );
      };
      dlg.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e)) dlg.close();
        pressedOutside = false;
      });
    }

    dlg.addEventListener("close", () => {
      dlg.returnValue = "";
    });

    dlg.querySelector("[data-td-close]")?.addEventListener("click", () => dlg.close());
    const copyBtn = dlg.querySelector<HTMLButtonElement>("[data-td-copy]");
    copyBtn?.addEventListener("click", async () => {
      if (!this.modalCopyText || !copyBtn) return;
      await this.triggerCopyButton(copyBtn, this.modalCopyText, this.modalCopyLabel, true);
    });

    this.modelIndexDialog = new ModelIndexDialog({
      onUpdated: (updatedView) => {
        this.modelIndex = updatedView;
        void this.load(this.currentProject, this.currentWorkspace || undefined);
      },
    });

    this.methodologyPanel = new TeamMethodologyPanel({
      onSaved: async () => {
        await this.load(this.currentProject, this.currentWorkspace || undefined);
      },
    });

    this.onRootFocusOut = () => {
      if (!this.pendingRender) return;
      queueMicrotask(() => {
        if (this.pendingRender && !this.isFormControlFocused()) {
          this.pendingRender = false;
          this.render();
        }
      });
    };
    this.root.addEventListener?.("focusout", this.onRootFocusOut);

    this.render();
  }

  private isFormControlFocused(): boolean {
    if (this.activeTab === "methodology" && this.methodologyPanel.isFormControlFocused()) {
      return true;
    }
    if (typeof document === "undefined") return false;
    const active = document.activeElement as { tagName?: string } | null;
    if (!active || typeof this.root.contains !== "function" || !this.root.contains(active as Node)) {
      return false;
    }
    const tag = typeof active.tagName === "string" ? active.tagName.toUpperCase() : "";
    return tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA";
  }

  public dispose(): void {
    this.root.removeEventListener?.("focusout", this.onRootFocusOut);
    if (this.dialog.open) this.dialog.close();
    this.dialog.remove();
    this.modelIndexDialog.dispose();
    this.methodologyPanel.dispose();
  }

  public setEmbedScope(scope: EmbedScope): void {
    const unchanged =
      this.embedScope.embedMode === scope.embedMode &&
      this.embedScope.lockedIde === scope.lockedIde &&
      this.embedScope.lockedWorkspace === scope.lockedWorkspace &&
      Boolean(this.embedScope.mcpAppMode) === Boolean(scope.mcpAppMode);
    if (unchanged) return;
    this.embedScope = { ...scope };
    if (
      scope.lockedIde &&
      this.sourceFilter !== "all" &&
      this.sourceFilter !== "project-custom" &&
      this.sourceFilter !== "global" &&
      this.sourceFilter !== "core" &&
      this.sourceFilter !== "workspace" &&
      this.sourceFilter !== "canonical" &&
      this.sourceFilter !== scope.lockedIde
    ) {
      this.sourceFilter = "all";
    }
    this.modelIndexDialog.updateContext({
      embedScope: this.embedScope,
    });
    if (this.isFormControlFocused()) {
      this.pendingRender = true;
      return;
    }
    this.render();
  }

  public async load(
    projectId: string,
    workspace?: string,
    restoreFocusSelector?: string
  ): Promise<void> {
    const seq = ++this.loadSeq;
    const nextWorkspace = workspace !== undefined ? workspace : this.currentWorkspace;
    const scopeChanged =
      projectId !== this.currentProject || nextWorkspace !== this.currentWorkspace;
    this.currentProject = projectId;
    if (workspace !== undefined) this.currentWorkspace = workspace;
    if (scopeChanged) {
      this.lastPayloadKey = "";
    }
    const effectiveWorkspace =
      this.currentWorkspace || this.embedScope.lockedWorkspace || undefined;
    const isBackgroundReload = !scopeChanged && this.data !== null;
    this.loading = true;
    this.errorMsg = null;
    if (!isBackgroundReload) {
      this.render();
    }

    try {
      const [teamRes, miRes] = await Promise.allSettled([
        fetchTeam({
          project: projectId,
          workspace: effectiveWorkspace,
        }),
        fetchModelIndex({
          project: projectId,
          workspace: effectiveWorkspace,
          ide: this.embedScope.lockedIde,
        }),
      ]);

      if (seq !== this.loadSeq) return;

      if (teamRes.status === "fulfilled") {
        this.data = teamRes.value;
        if (teamRes.value.workspaceStatus) {
          this.workspaceStatus = teamRes.value.workspaceStatus;
        } else if (!teamRes.value.hasManifest) {
          try {
            const wsStatus = await fetchWorkspaceStatus({
              project: projectId,
              workspace: effectiveWorkspace,
            });
            if (seq !== this.loadSeq) return;
            this.workspaceStatus = wsStatus;
          } catch {
            if (seq !== this.loadSeq) return;
            this.workspaceStatus = null;
          }
        } else {
          this.workspaceStatus = null;
        }
        if (miRes.status === "fulfilled") {
          this.modelIndex = miRes.value;
        } else {
          this.modelIndex = synthesizeModelIndexViewFromTeam(teamRes.value);
        }
        this.modelIndexDialog.updateContext({
          view: this.modelIndex,
          projectId: this.currentProject,
          workspace: effectiveWorkspace ?? "",
          embedScope: this.embedScope,
        });
        this.methodologyPanel.setContext({
          projectId: this.currentProject,
          workspace: effectiveWorkspace ?? "",
          team: teamRes.value,
          embedScope: this.embedScope,
          showGuides: this.showGuides,
        });
        if (this.activeTab === "methodology") {
          void this.methodologyPanel.load();
        }
      } else {
        throw teamRes.reason;
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorMsg = err instanceof Error ? err.message : String(err);
      try {
        const wsStatus = await fetchWorkspaceStatus({
          project: projectId,
          workspace: effectiveWorkspace,
        });
        if (seq !== this.loadSeq) return;
        this.workspaceStatus = wsStatus;
      } catch {
        if (seq !== this.loadSeq) return;
        this.workspaceStatus = null;
      }
    } finally {
      if (seq !== this.loadSeq) return;
      this.loading = false;
      let nextKey = "";
      try {
        nextKey = JSON.stringify({
          data: this.data,
          mi: this.modelIndex,
          ws: this.workspaceStatus,
          err: this.errorMsg,
        });
      } catch {
        nextKey = `${Date.now()}`;
      }
      if (isBackgroundReload && nextKey === this.lastPayloadKey && !restoreFocusSelector) {
        return;
      }
      this.lastPayloadKey = nextKey;
      if (!restoreFocusSelector && this.isFormControlFocused()) {
        this.pendingRender = true;
        return;
      }
      this.render(restoreFocusSelector);
    }
  }

  private isCoverViewport(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 639px)").matches
    );
  }

  private isTipVisible(tipKey: string): boolean {
    return this.showGuides || this.expandedTips.has(tipKey);
  }

  private announceLive(message: string, inDialog = false): void {
    const slot = inDialog
      ? this.dialog.querySelector<HTMLElement>("[data-td-live-announcer]")
      : this.root.querySelector<HTMLElement>("[data-team-live-announcer]");
    if (!slot) return;
    this.copyAnnounceToggle = !this.copyAnnounceToggle;
    slot.textContent = `${message}${this.copyAnnounceToggle ? "\u00A0" : ""}`;
  }

  private async triggerCopyButton(
    btn: HTMLButtonElement,
    text: string,
    defaultLabel: string,
    inDialog = false
  ): Promise<void> {
    const ok = await copyTextSafe(text);
    const prevTimer = this.copyTimers.get(btn);
    if (prevTimer !== undefined) window.clearTimeout(prevTimer);

    btn.dataset.copied = ok ? "true" : "false";
    btn.classList.toggle("btn-copied", ok);
    btn.innerHTML = `${renderIcon(ok ? "check" : "alert", { size: 13 })} <span>${ok ? "Copied" : "Failed"}</span>`;
    this.announceLive(ok ? "Copied to clipboard" : "Copy failed", inDialog);

    const timer = window.setTimeout(() => {
      delete btn.dataset.copied;
      btn.classList.remove("btn-copied");
      btn.innerHTML = `${renderIcon("copy", { size: 13 })} <span>${escHtml(defaultLabel)}</span>`;
      this.copyTimers.delete(btn);
    }, 1500);
    this.copyTimers.set(btn, timer);
  }

  private getEffectiveWorkflowRouting(team: TeamDetailsResponse): WorkflowModelRouting {
    if (this.modelIndex?.routing) {
      return {
        policy: this.modelIndex.routing.policy,
        respectBuiltInOrchestrators: this.modelIndex.routing.respectBuiltInOrchestrators,
        allowSubagentModelHints: this.modelIndex.routing.allowSubagentModelHints,
        copilotHandoffModels: this.modelIndex.routing.copilotHandoffModels,
        selectionPriority:
          this.modelIndex.routing.selectionPriority ??
          this.modelIndex.effective.selectionPriority ??
          ["accuracy", "cost", "speed"],
        idePolicies: this.modelIndex.routing.idePolicies,
      };
    }
    return (
      team.modelRouting ?? {
        policy: "prefer-fallback",
        respectBuiltInOrchestrators: true,
        allowSubagentModelHints: true,
        copilotHandoffModels: false,
        selectionPriority: ["accuracy", "cost", "speed"],
      }
    );
  }

  private getVisibleHostIdes(team: TeamDetailsResponse): HostIde[] {
    if (this.embedScope.lockedIde) {
      return [this.embedScope.lockedIde];
    }
    const enabled = team.targets.filter((t): t is HostIde =>
      ALL_HOST_IDES.includes(t as HostIde)
    );
    return enabled.length > 0 ? enabled : ALL_HOST_IDES;
  }

  private getResolvedRoleRouting(roleId: string): RoleModelRouting | undefined {
    const roles = this.modelIndex?.routing.resolvedRoles as
      | Record<string, RoleModelRouting>
      | Array<RoleModelRouting & { roleId?: string }>
      | undefined;
    if (!roles) return undefined;
    if (Array.isArray(roles)) {
      return roles.find((entry) => entry && (entry.id === roleId || entry.roleId === roleId));
    }
    return roles[roleId];
  }

  private normalizeResolvedIdeEntry(
    raw: unknown,
    fallbackTier: ModelTier,
    fallbackPolicy: ModelRoutingPolicy
  ): ResolvedIdeModel | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const omitted = Boolean(r.omitted ?? r.omit);
    const fallbackArr = Array.isArray(r.fallback)
      ? r.fallback.map((v) => String(v ?? "").trim()).filter(Boolean)
      : Array.isArray(r.fallbackModels)
        ? r.fallbackModels.map((v) => String(v ?? "").trim()).filter(Boolean)
        : [];
    const candidate = r.model ?? r.frontmatterModel ?? r.primaryModel ?? r.primary ?? r.label;
    let model: string | string[] = "";
    if (!omitted) {
      if (Array.isArray(candidate)) {
        const cleaned = candidate.map((v) => String(v ?? "").trim()).filter(Boolean);
        model = cleaned.length > 0 ? cleaned : fallbackArr[0] || "auto";
      } else if (typeof candidate === "string" && candidate.trim()) {
        model = candidate.trim();
      } else if (typeof r.primaryModel === "string" && r.primaryModel.trim()) {
        model = r.primaryModel.trim();
      } else {
        model = fallbackArr[0] || "auto";
      }
    }
    return {
      model,
      fallback: fallbackArr,
      copilotPolicy:
        r.copilotPolicy === "preferred" || r.copilotPolicy === "required"
          ? r.copilotPolicy
          : undefined,
      omitted,
      tier:
        r.tier === "fast" || r.tier === "balanced" || r.tier === "reasoning"
          ? r.tier
          : fallbackTier,
      policy:
        r.policy === "prefer-fallback" || r.policy === "defer-to-host" || r.policy === "pinned"
          ? r.policy
          : fallbackPolicy,
      source: typeof r.source === "string" && r.source.trim() ? r.source : "index",
    };
  }

  private resolvePreviewForRoleIde(
    role: TeamRosterEntry,
    ide: HostIde,
    team: TeamDetailsResponse
  ): ResolvedIdeModel {
    const wf = this.getEffectiveWorkflowRouting(team);
    const effIndex = this.modelIndex?.effective ?? buildDefaultModelIndex();
    const rec = effIndex.roleRecommendations[role.id];
    const tier =
      role.modelTier ?? rec?.tier ?? defaultTierForRole(role.roleType, role.id);
    const policy =
      role.modelPolicy ?? wf.idePolicies?.[ide] ?? wf.policy ?? "prefer-fallback";

    const resolvedRole = this.getResolvedRoleRouting(role.id);
    const fromModelIndex = this.normalizeResolvedIdeEntry(
      resolvedRole?.resolved?.[ide],
      tier,
      policy
    );
    if (fromModelIndex) return fromModelIndex;

    const fromRoster = this.normalizeResolvedIdeEntry(
      role.resolvedModels?.[ide],
      tier,
      policy
    );
    if (fromRoster) return fromRoster;

    const binding = effIndex.ides[ide].tiers[tier];
    const override = role.models?.[ide];

    if (override && typeof override === "object" && !Array.isArray(override) && override.omit) {
      return {
        model: "",
        fallback: [],
        omitted: true,
        tier,
        policy,
        source: "override",
      };
    }

    if (policy === "defer-to-host") {
      if (ide === "copilot-vscode" && binding.omitOnDefer !== false) {
        return {
          model: "",
          fallback: [],
          omitted: true,
          tier,
          policy,
          source: "defer",
        };
      }
      return {
        model: "inherit",
        fallback: ["inherit"],
        tier,
        policy,
        source: "defer",
      };
    }

    if (override) {
      if (typeof override === "string") {
        return {
          model: override,
          fallback: [override],
          copilotPolicy:
            ide === "copilot-vscode"
              ? policy === "pinned"
                ? "required"
                : "preferred"
              : undefined,
          tier,
          policy,
          source: "override",
        };
      }
      if (Array.isArray(override)) {
        return {
          model: override,
          fallback: override,
          copilotPolicy:
            ide === "copilot-vscode"
              ? policy === "pinned"
                ? "required"
                : "preferred"
              : undefined,
          tier,
          policy,
          source: "override",
        };
      }
      const primary = override.primary ?? binding.primary;
      const fb = override.fallback?.length ? override.fallback : [primary];
      return {
        model: ide === "copilot-vscode" && fb.length > 1 ? fb : primary,
        fallback: fb,
        copilotPolicy:
          ide === "copilot-vscode"
            ? override.copilotPolicy ?? (policy === "pinned" ? "required" : "preferred")
            : undefined,
        tier,
        policy,
        source: "override",
      };
    }

    if (ide === "copilot-vscode") {
      const fb = binding.fallback.length > 0 ? binding.fallback : [binding.primary];
      return {
        model: policy === "pinned" ? binding.primary : fb,
        fallback: fb,
        copilotPolicy: policy === "pinned" ? "required" : "preferred",
        tier,
        policy,
        source: "index",
      };
    }

    return {
      model: binding.primary,
      fallback: binding.fallback,
      tier,
      policy,
      source: "index",
    };
  }

  private formatResolvedModelCell(
    ide: HostIde,
    res: ResolvedIdeModel,
    respectHost: boolean
  ): { modelText: string; cue: string; omitted: boolean } {
    if (res.omitted) {
      return {
        modelText: "Omitted (Host Auto)",
        cue: ide === "copilot-vscode" ? "Copilot Fusion / Auto" : "Host Picker",
        omitted: true,
      };
    }
    const rawPrimary = Array.isArray(res.model) ? res.model[0] : res.model;
    const primary =
      typeof rawPrimary === "string" && rawPrimary.trim()
        ? rawPrimary.trim()
        : res.fallback?.[0]?.trim() || "auto";
    const extraCount = Array.isArray(res.model) ? Math.max(0, res.model.length - 1) : 0;
    const modelText = extraCount > 0 ? `${primary} (+${extraCount})` : primary;

    let cue = "";
    if (ide === "copilot-vscode") {
      cue = res.copilotPolicy === "required" ? "Required (bypasses Fusion)" : "Preferred · Fusion OK";
    } else if (ide === "antigravity") {
      cue = respectHost ? "/swarm compatible" : "Subagent hint";
    } else if (ide === "claude-code") {
      cue = "/model overrideable";
    }

    return { modelText, cue, omitted: false };
  }

  private getRoleEffectiveTier(role: TeamRosterEntry): {
    activeTier: ModelTier;
    recTier: ModelTier;
    explicitTier: ModelTier | "";
    rationale: string;
  } {
    const effIndex = this.modelIndex?.effective ?? buildDefaultModelIndex();
    const rec = effIndex.roleRecommendations[role.id];
    const resolvedRole = this.getResolvedRoleRouting(role.id);
    const recTier = rec?.tier ?? defaultTierForRole(role.roleType, role.id);
    const explicitTier = role.modelTier ?? resolvedRole?.modelTier ?? "";
    const activeTier = explicitTier || recTier;
    const rationale =
      rec?.rationale ||
      `${role.name} uses the ${recTier} tier by default based on ${role.roleType} workload complexity.`;
    return { activeTier, recTier, explicitTier, rationale };
  }

  private openDetailModal(
    titleHtml: string,
    bodyHtml: string,
    copyText: string,
    showCopy = true,
    copyLabel = "Copy Prompt"
  ): void {
    this.modalCopyText = copyText;
    this.modalCopyLabel = copyLabel;
    const titleEl = this.dialog.querySelector("[data-td-title]");
    const bodyEl = this.dialog.querySelector("[data-td-body]");
    const copyBtn = this.dialog.querySelector<HTMLButtonElement>("[data-td-copy]");
    if (titleEl) titleEl.innerHTML = titleHtml;
    if (bodyEl) bodyEl.innerHTML = bodyHtml;
    if (copyBtn) {
      copyBtn.hidden = !showCopy;
      delete copyBtn.dataset.copied;
      copyBtn.classList.remove("btn-copied");
      copyBtn.innerHTML = `${renderIcon("copy", { size: 13 })} <span>${escHtml(copyLabel)}</span>`;
    }
    if (!this.dialog.open) {
      this.dialog.showModal();
    }
  }

  private openRosterCoverSheet(entry: TeamRosterEntry, team: TeamDetailsResponse): void {
    const { activeTier } = this.getRoleEffectiveTier(entry);
    const titleHtml = `
      <h1 class="insp-title mi-dialog-h1" id="teamDialogTitle">${escHtml(entry.name)}</h1>
      <span class="team-tier-tag tier-${activeTier}">${escHtml(activeTier)}</span>
    `;
    const bodyHtml = this.renderRoleWorkbench(entry, team, { inSheet: true });
    this.openDetailModal(titleHtml, bodyHtml, entry.preview || "", true, "Copy Prompt");
    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-td-body]");
    if (bodyEl) this.bindWorkbenchEvents(bodyEl, team, entry, true);
  }

  private openRoleOverrideModal(entry: TeamRosterEntry, team: TeamDetailsResponse): void {
    const visibleIdes = this.getVisibleHostIdes(team);
    const isMcp = Boolean(this.embedScope.mcpAppMode);
    const effIndex = this.modelIndex?.effective ?? buildDefaultModelIndex();
    const rec = effIndex.roleRecommendations[entry.id];
    const resolvedRole = this.getResolvedRoleRouting(entry.id);
    const currentTier =
      entry.modelTier ??
      resolvedRole?.modelTier ??
      rec?.tier ??
      defaultTierForRole(entry.roleType, entry.id);

    const titleHtml = `
      <h1 class="insp-title mi-dialog-h1" id="teamDialogTitle">Model Overrides: ${escHtml(entry.name)}</h1>
      <span class="team-tier-tag tier-${currentTier}">${escHtml(currentTier)}</span>
    `;

    const cliCmd = `agent-studio models set-role ${entry.id} --tier ${currentTier} --ide ${visibleIdes[0] ?? "antigravity"} --model inherit --sync`;

    const ideSectionsHtml = visibleIdes
      .map((ide) => {
        const meta = getIdeMeta(ide);
        const existingOverride = resolvedRole?.models?.[ide] ?? entry.models?.[ide];
        const parsed = parseOverrideObject(existingOverride);
        const catalog = effIndex.ides[ide].catalog;
        const datalistId = `role-dl-${entry.id}-${ide}`;
        const modeName = `overrideMode-${ide}`;

        return `
          <fieldset class="ro-ide-fieldset" data-ro-ide="${escHtml(ide)}">
            <legend>
              <span class="team-ide-badge is-${escHtml(ide)}">${escHtml(meta.label)}</span>
              <span class="muted">(${escHtml(effIndex.ides[ide].mode)})</span>
            </legend>

            <div class="ro-mode-row">
              <label class="mi-radio-label">
                <input type="radio" name="${escHtml(modeName)}" value="tier" ${parsed.mode === "tier" ? "checked" : ""} ${isMcp ? "disabled" : ""} />
                <span>Use Tier Default</span>
              </label>
              <label class="mi-radio-label">
                <input type="radio" name="${escHtml(modeName)}" value="custom" ${parsed.mode === "custom" ? "checked" : ""} ${isMcp ? "disabled" : ""} />
                <span>Custom Model / Fallbacks</span>
              </label>
              <label class="mi-radio-label">
                <input type="radio" name="${escHtml(modeName)}" value="omit" ${parsed.mode === "omit" ? "checked" : ""} ${isMcp ? "disabled" : ""} />
                <span>Omit Frontmatter</span>
              </label>
            </div>

            <div class="ro-custom-fields" ${parsed.mode !== "custom" ? "hidden" : ""}>
              <div class="mi-field">
                <label for="ro-primary-${escHtml(ide)}">Primary Model ID</label>
                <input
                  type="text"
                  id="ro-primary-${escHtml(ide)}"
                  list="${escHtml(datalistId)}"
                  class="feedback-input"
                  data-ro-primary="${escHtml(ide)}"
                  value="${escHtml(parsed.primary)}"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  ${isMcp ? "disabled" : ""}
                />
                <datalist id="${escHtml(datalistId)}">
                  ${catalog.map((c) => `<option value="${escHtml(c.id)}">${escHtml(c.label)}</option>`).join("")}
                </datalist>
              </div>
              <div class="mi-field">
                <label for="ro-fb-${escHtml(ide)}">Fallback Array (comma-separated, optional)</label>
                <input
                  type="text"
                  id="ro-fb-${escHtml(ide)}"
                  class="feedback-input"
                  data-ro-fallback="${escHtml(ide)}"
                  value="${escHtml(parsed.fallbackText)}"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  ${isMcp ? "disabled" : ""}
                />
              </div>
              ${
                ide === "copilot-vscode"
                  ? `
                    <div class="mi-field">
                      <label for="ro-copol-${escHtml(ide)}">Copilot model-policy</label>
                      <select id="ro-copol-${escHtml(ide)}" class="ctx-select mi-select" data-ro-copilot-policy ${isMcp ? "disabled" : ""}>
                        <option value="" ${parsed.copilotPolicy === "" ? "selected" : ""}>Inherit from role/workflow policy</option>
                        <option value="preferred" ${parsed.copilotPolicy === "preferred" ? "selected" : ""}>preferred (Fusion / Auto compatible)</option>
                        <option value="required" ${parsed.copilotPolicy === "required" ? "selected" : ""}>required (strict pin, bypasses Fusion)</option>
                      </select>
                    </div>
                  `
                  : ""
              }
            </div>
          </fieldset>
        `;
      })
      .join("");

    const bodyHtml = `
      <div class="insp-meta">
        <span><b>Role ID:</b> <code>${escHtml(entry.id)}</code></span>
        ${rec?.rationale ? `<span><b>Recommendation:</b> ${escHtml(rec.rationale)}</span>` : ""}
      </div>

      ${
        isMcp
          ? `
            <div class="mi-mcp-banner" role="note">
              <div class="mi-mcp-copy">
                <strong>Read-Only MCP App Mode</strong>
                <span class="muted">Apply per-role overrides via CLI:</span>
              </div>
              <div class="mi-cli-row">
                <div class="team-code-scroll cp-cmd-scroll" role="region" tabindex="0" aria-label="Role override CLI command"><code>${escHtml(cliCmd)}</code></div>
                <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-ro-copy-cli="${escHtml(cliCmd)}">${renderIcon("copy", { size: 13 })} <span>Copy CLI</span></button>
              </div>
            </div>
          `
          : ""
      }

      <form class="ro-form" data-ro-form>
        ${ideSectionsHtml}
        <div class="ro-status" role="status" aria-live="polite" data-ro-status></div>
        ${
          !isMcp
            ? `<div class="ro-actions">
                <button type="button" class="as-btn as-btn--sm" data-ro-cancel>Cancel</button>
                <button type="submit" class="as-btn as-btn--primary as-btn--sm" data-ro-save>Save Role Overrides</button>
              </div>`
            : ""
        }
      </form>
    `;

    this.openDetailModal(titleHtml, bodyHtml, cliCmd, false);

    const bodyEl = this.dialog.querySelector<HTMLElement>("[data-td-body]");
    if (!bodyEl) return;

    bodyEl.querySelector<HTMLButtonElement>("[data-ro-cancel]")?.addEventListener("click", () => {
      this.dialog.close();
    });

    bodyEl.querySelector<HTMLButtonElement>("[data-ro-copy-cli]")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      await this.triggerCopyButton(btn, cliCmd, "Copy CLI", true);
    });

    visibleIdes.forEach((ide) => {
      const fs = bodyEl.querySelector<HTMLElement>(`[data-ro-ide="${ide}"]`);
      const customWrap = fs?.querySelector<HTMLElement>(".ro-custom-fields");
      fs?.querySelectorAll<HTMLInputElement>(`input[name="overrideMode-${ide}"]`).forEach((radio) => {
        radio.addEventListener("change", () => {
          if (customWrap) {
            customWrap.hidden = radio.value !== "custom";
          }
        });
      });
    });

    bodyEl.querySelector<HTMLFormElement>("[data-ro-form]")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const saveBtn = bodyEl.querySelector<HTMLButtonElement>("[data-ro-save]");
      const statusSlot = bodyEl.querySelector<HTMLElement>("[data-ro-status]");
      const modelsPatch: Partial<Record<HostIde, IdeModelOverride | null>> = {};

      for (const ide of visibleIdes) {
        const fs = bodyEl.querySelector<HTMLElement>(`[data-ro-ide="${ide}"]`);
        const checked = fs?.querySelector<HTMLInputElement>(
          `input[name="overrideMode-${ide}"]:checked`
        )?.value;
        if (checked === "tier") {
          modelsPatch[ide] = null;
        } else if (checked === "omit") {
          modelsPatch[ide] = { omit: true };
        } else if (checked === "custom") {
          const primary =
            fs?.querySelector<HTMLInputElement>(`[data-ro-primary="${ide}"]`)?.value.trim() ?? "";
          const fbRaw =
            fs?.querySelector<HTMLInputElement>(`[data-ro-fallback="${ide}"]`)?.value ?? "";
          const fbList = fbRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const copol =
            ide === "copilot-vscode"
              ? (fs?.querySelector<HTMLSelectElement>("[data-ro-copilot-policy]")?.value as
                  | ""
                  | "preferred"
                  | "required")
              : "";

          if (!primary && fbList.length === 0) {
            if (statusSlot) {
              statusSlot.innerHTML = `<div class="issue-row error">Enter a primary model ID or fallback list for ${escHtml(getIdeMeta(ide).label)}.</div>`;
            }
            fs?.querySelector<HTMLInputElement>(`[data-ro-primary="${ide}"]`)?.focus();
            return;
          }

          if (copol) {
            modelsPatch[ide] = {
              primary: primary || fbList[0],
              ...(fbList.length > 0 ? { fallback: fbList } : {}),
              copilotPolicy: copol,
            };
          } else if (fbList.length > 1) {
            modelsPatch[ide] = fbList;
          } else {
            modelsPatch[ide] = primary || fbList[0];
          }
        }
      }

      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = "Saving…";
      }
      if (statusSlot) {
        statusSlot.innerHTML = `<div class="issue-row">Saving role overrides…</div>`;
      }
      try {
        await patchTeamRouting({
          project: this.currentProject || undefined,
          workspace: this.currentWorkspace || this.embedScope.lockedWorkspace || undefined,
          sync: this.syncOnSave,
          role: {
            id: entry.id,
            models: modelsPatch,
          },
        });
        this.routingStatus = {
          kind: "ok",
          text: this.syncOnSave
            ? `Saved ${entry.name} model overrides & synced IDE files.`
            : `Saved ${entry.name} model overrides to team.yaml.`,
        };
        this.dialog.close();
        await this.load(this.currentProject, this.currentWorkspace || undefined);
      } catch (err) {
        if (statusSlot) {
          statusSlot.innerHTML = `<div class="issue-row error">${escHtml(err instanceof Error ? err.message : String(err))}</div>`;
        }
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = "Save Role Overrides";
        }
      }
    });
  }

  private openPromptTextModal(
    title: string,
    subtitle: string,
    content: string,
    copyLabel = "Copy Prompt"
  ): void {
    const titleHtml = `<h1 class="insp-title mi-dialog-h1" id="teamDialogTitle">${escHtml(title)}</h1>`;
    const bodyHtml = `
      <div class="team-detail-meta-line"><code>${escHtml(subtitle)}</code></div>
      <div class="team-prompt-pre-wrap" role="region" tabindex="0" aria-label="${escHtml(title)} preview">
        <pre class="team-prompt-pre"><code>${escHtml(content || "(empty)")}</code></pre>
      </div>
    `;
    this.openDetailModal(titleHtml, bodyHtml, content || "", true, copyLabel);
  }

  private openSkillDetail(skill: TeamSkillEntry): void {
    const origin = classifySkillOrigin(skill);
    const triggers = extractSkillTriggers(skill);
    const titleHtml = `
      <h1 class="insp-title mi-dialog-h1" id="teamDialogTitle">${escHtml(skill.name || skill.id)}</h1>
      <span class="as-tag ${origin === "workspace" ? "as-tag--accent" : "as-tag--wait"}">${origin === "core" ? "Core Skill" : "Workspace Skill"}</span>
      <span class="team-ide-badge ${sourceIdeBadgeClass(skill.source_ide)}">${escHtml(sourceIdeLabel(skill.source_ide))}</span>
    `;
    const bodyHtml = `
      <div class="team-detail-meta-line">
        <code>${escHtml(skill.source_path)}</code>
        <span>~${skill.est_tokens} tokens</span>
      </div>
      ${skill.description ? `<p class="team-detail-desc">${escHtml(skill.description)}</p>` : ""}
      <section class="team-detail-section is-sunken">
        <div class="team-detail-section-head"><h3>When This Skill Activates</h3></div>
        <div class="team-detail-desc">${escHtml(triggers)}</div>
      </section>
      <section class="team-detail-section is-sunken">
        <div class="team-detail-section-head"><h3>SKILL.md Preview</h3></div>
        <div class="team-prompt-pre-wrap" role="region" tabindex="0" aria-label="Skill instructions preview">
          <pre class="team-prompt-pre"><code>${escHtml(skill.preview || "(empty skill)")}</code></pre>
        </div>
      </section>
    `;
    this.openDetailModal(titleHtml, bodyHtml, skill.preview || "", true, "Copy SKILL.md");
  }

  private openDefinitionDetail(def: TeamDefinitionEntry): void {
    const rosterIds = new Set((this.data?.roster ?? []).map((r) => r.id));
    const info = this.data ? classifyDefinition(def, this.data, rosterIds) : null;
    const tools = def.tools ?? [];
    const caps = def.capabilities ?? [];
    const titleHtml = `
      <h1 class="insp-title mi-dialog-h1" id="teamDialogTitle">${escHtml(def.name || def.id)}</h1>
      <span class="team-ide-badge ${sourceIdeBadgeClass(def.source_ide)}">${escHtml(sourceIdeLabel(def.source_ide))}</span>
      ${
        info?.isProjectCustom
          ? `<span class="as-tag as-tag--accent">Project Custom</span>`
          : info?.scope === "global"
            ? `<span class="as-tag as-tag--work">Global</span>`
            : ""
      }
    `;
    const bodyHtml = `
      <div class="team-detail-meta-line">
        <code>${escHtml(def.source_path)}</code>
        <span>~${def.est_tokens} tokens</span>
      </div>
      ${def.description ? `<p class="team-detail-desc">${escHtml(def.description)}</p>` : ""}
      <section class="team-detail-section is-sunken">
        <div class="team-kv-grid">
          <span class="team-kv-label">Model Setting</span>
          <code class="mono">${escHtml(def.model || "inherited")}</code>
          <span class="team-kv-label">Board Role</span>
          <span>${escHtml(def.boardRole || def.roleType || "specialist")}</span>
          <span class="team-kv-label">Tool Allowlist</span>
          <div class="team-tag-wrap">
            ${
              tools.length > 0
                ? tools.map((t) => `<span class="as-tag">${escHtml(t)}</span>`).join("")
                : caps.length > 0
                  ? caps.map((c) => `<span class="as-tag">${escHtml(c)}</span>`).join("")
                  : `<span class="muted">Inherited / default tools</span>`
            }
          </div>
        </div>
      </section>
      <section class="team-detail-section is-sunken">
        <div class="team-detail-section-head"><h3>Compiled Prompt &amp; Frontmatter</h3></div>
        <div class="team-prompt-pre-wrap" role="region" tabindex="0" aria-label="Agent definition preview">
          <pre class="team-prompt-pre"><code>${escHtml(def.preview || "(empty definition)")}</code></pre>
        </div>
      </section>
    `;
    this.openDetailModal(titleHtml, bodyHtml, def.preview || "", true, "Copy Prompt");
  }

  private async mutateRouting(
    payload: Parameters<typeof patchTeamRouting>[0],
    successText: string,
    restoreFocusSelector?: string
  ): Promise<void> {
    if (this.savingRouting) return;
    this.savingRouting = true;
    this.routingStatus = { kind: "info", text: "Saving model routing & syncing adapters…" };
    this.render(restoreFocusSelector);
    try {
      await patchTeamRouting({
        project: this.currentProject || undefined,
        workspace: this.currentWorkspace || this.embedScope.lockedWorkspace || undefined,
        sync: this.syncOnSave,
        ...payload,
      });
      this.routingStatus = { kind: "ok", text: successText };
      await this.load(
        this.currentProject,
        this.currentWorkspace || undefined,
        restoreFocusSelector
      );
    } catch (err) {
      this.routingStatus = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
        retryFn: () => void this.mutateRouting(payload, successText, restoreFocusSelector),
      };
    } finally {
      this.savingRouting = false;
      this.render(restoreFocusSelector);
    }
  }

  private async adoptGlobalCatalog(team: TeamDetailsResponse): Promise<void> {
    if (this.savingRouting || !this.modelIndex) return;
    this.savingRouting = true;
    this.routingStatus = {
      kind: "info",
      text: "Adopting global catalog into .agent-team/model-index.json…",
    };
    this.render();
    try {
      const visibleIdes = this.getVisibleHostIdes(team);
      const idesPatch: Record<string, unknown> = {};
      for (const ide of visibleIdes) {
        const cfg = this.modelIndex.effective.ides[ide];
        idesPatch[ide] = {
          tiers: cfg.tiers,
          catalog: cfg.catalog.filter((c) => c.source !== "built-in"),
        };
      }
      await patchModelIndex({
        scope: "workspace",
        project: this.currentProject || undefined,
        workspace: this.currentWorkspace || this.embedScope.lockedWorkspace || undefined,
        sync: this.syncOnSave,
        create: true,
        patch: {
          schemaVersion: 1,
          updatedBy: "user",
          ides: idesPatch,
        },
      });
      this.routingStatus = {
        kind: "ok",
        text: this.syncOnSave
          ? "Adopted global catalog into .agent-team/model-index.json & synced IDEs."
          : "Adopted global catalog into .agent-team/model-index.json.",
      };
      await this.load(this.currentProject, this.currentWorkspace || undefined);
    } catch (err) {
      this.routingStatus = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
        retryFn: () => void this.adoptGlobalCatalog(team),
      };
    } finally {
      this.savingRouting = false;
      this.render();
    }
  }

  private renderOnboardingView(wsStatus: WorkspaceSetupStatus): void {
    this.root.innerHTML = `
      <div class="team-shell">
        <div class="team-onboarding-scroll">
          <div class="view-empty-wrap" data-team-onboarding-slot></div>
        </div>
      </div>
    `;
    const slot = this.root.querySelector<HTMLElement>("[data-team-onboarding-slot]");
    if (!slot) return;
    mountWorkspaceOnboardingCard(slot, {
      status: wsStatus,
      embedScope: this.embedScope,
      contextLabel: "Agent Team",
      onSetupComplete: async (nextStatus) => {
        this.workspaceStatus = nextStatus;
        this.data = null;
        this.errorMsg = null;
        await this.onWorkspaceConfigured?.(nextStatus);
        await this.load(this.currentProject, this.currentWorkspace || undefined);
      },
      onRetry: () => this.load(this.currentProject, this.currentWorkspace || undefined),
    });
  }

  private render(restoreFocusSelector?: string): void {
    this.pendingRender = false;
    const prevMasterScroll =
      this.root.querySelector<HTMLElement>(".team-md-list-scroll")?.scrollTop ?? 0;
    const prevDetailScroll =
      this.root.querySelector<HTMLElement>(".team-md-detail")?.scrollTop ?? 0;
    const prevSettingsScroll =
      this.root.querySelector<HTMLElement>(".team-settings-scroll")?.scrollTop ?? 0;

    if (this.loading && !this.data) {
      this.root.innerHTML = `<div class="view-placeholder">Loading Agent Team manifest &amp; IDE definitions…</div>`;
      return;
    }

    if (this.workspaceStatus && !this.workspaceStatus.configured) {
      this.renderOnboardingView(this.workspaceStatus);
      return;
    }

    if (this.errorMsg && !this.data) {
      this.root.innerHTML = `
        <div class="team-shell">
          <div class="team-onboarding-scroll">
            <div class="view-empty-wrap">
              <div class="view-empty-card">
                <h2>Agent Team Details Unavailable</h2>
                <p>${escHtml(this.errorMsg)}</p>
                <p class="muted">Run <code>npx agent-studio init</code> to create <code>.agent-team/team.yaml</code> and compile native IDE adapters.</p>
                <button type="button" class="as-btn as-btn--primary" data-team-refresh>Retry</button>
              </div>
            </div>
          </div>
        </div>
      `;
      this.root
        .querySelector("[data-team-refresh]")
        ?.addEventListener("click", () => void this.load(this.currentProject));
      return;
    }

    const team = this.data;
    if (!team) {
      this.root.innerHTML = `<div class="view-placeholder">No team data loaded.</div>`;
      return;
    }

    const lockedIde = this.embedScope.lockedIde;
    const isMcp = Boolean(this.embedScope.mcpAppMode);

    const scopedSkills = lockedIde
      ? team.skills.filter((s) => s.source_ide === "canonical" || s.source_ide === lockedIde)
      : team.skills;
    const scopedDefs = lockedIde
      ? team.definitions.filter((d) => d.source_ide === "canonical" || d.source_ide === lockedIde)
      : team.definitions;

    const rosterIds = new Set(team.roster.map((r) => r.id));
    const defClassifications = new Map<TeamDefinitionEntry, DefinitionClassification>();
    let projectCustomCount = 0;
    let globalCount = 0;
    for (const d of scopedDefs) {
      const info = classifyDefinition(d, team, rosterIds);
      defClassifications.set(d, info);
      if (info.isProjectCustom) projectCustomCount += 1;
      if (info.scope === "global") globalCount += 1;
    }

    const activeTabId =
      this.activeTab === "roster"
        ? "teamTabRoster"
        : this.activeTab === "explorer"
          ? "teamTabExplorer"
          : this.activeTab === "routing"
            ? "teamTabRouting"
            : "teamTabMethodology";

    let panelHtml = "";
    let filteredDefs: TeamDefinitionEntry[] = [];
    let filteredSkills: TeamSkillEntry[] = [];

    if (this.activeTab === "roster") {
      panelHtml = this.renderRosterTab(team, projectCustomCount);
    } else if (this.activeTab === "explorer") {
      const res = this.renderExplorerTab(
        team,
        scopedDefs,
        scopedSkills,
        defClassifications,
        projectCustomCount,
        globalCount
      );
      panelHtml = res.html;
      filteredDefs = res.filteredDefs;
      filteredSkills = res.filteredSkills;
    } else if (this.activeTab === "routing") {
      panelHtml = this.renderRoutingTab(team);
    } else {
      panelHtml = `<div class="pa-panel-host" data-team-methodology-host></div>`;
    }

    this.root.innerHTML = `
      <div class="team-shell">
        <header class="team-header">
          <div class="team-header-top">
            <div class="team-title-group">
              <h2>Agent Team</h2>
              <span
                class="team-sync-status ${team.hasManifest ? "" : "is-discovered"}"
                title="${escHtml(team.project.root || ".agent-team/team.yaml")}"
              >
                <span class="team-sync-dot" aria-hidden="true"></span>
                <span>${team.hasManifest ? "Synced · .agent-team/" : "Discovered only"}</span>
              </span>
            </div>

            <div class="team-header-actions">
              <button
                type="button"
                class="as-guide-toggle"
                data-team-guides-toggle
                aria-pressed="${this.showGuides ? "true" : "false"}"
              >
                ${renderIcon("help", { size: 14 })}
                <span>Guide Notes</span>
              </button>
              <button type="button" class="as-btn as-btn--sm" data-mr-open-index>
                ${renderIcon("sliders", { size: 14 })}
                <span>${isMcp ? "Model Index" : "Edit Model Index"}</span>
              </button>
              <button
                type="button"
                class="as-btn as-btn--ghost as-btn--sm"
                data-team-refresh
                aria-label="Refresh team manifest"
                ${this.loading ? "disabled" : ""}
              >
                ${renderIcon("refresh", { size: 14 })}
              </button>
            </div>
          </div>

          <div class="team-underline-tabs" role="tablist" aria-label="Agent Team workspace sections">
            <button
              type="button"
              role="tab"
              class="team-u-tab"
              id="teamTabRoster"
              data-team-tab="roster"
              aria-selected="${this.activeTab === "roster" ? "true" : "false"}"
              tabindex="${this.activeTab === "roster" ? "0" : "-1"}"
            >
              <span>Team Roster</span>
              <span class="team-tab-count">(${team.roster.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              class="team-u-tab"
              id="teamTabExplorer"
              data-team-tab="explorer"
              aria-selected="${this.activeTab === "explorer" ? "true" : "false"}"
              tabindex="${this.activeTab === "explorer" ? "0" : "-1"}"
            >
              <span>Prompts &amp; Skills</span>
              <span class="team-tab-count">(${scopedDefs.length + scopedSkills.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              class="team-u-tab"
              id="teamTabRouting"
              data-team-tab="routing"
              aria-selected="${this.activeTab === "routing" ? "true" : "false"}"
              tabindex="${this.activeTab === "routing" ? "0" : "-1"}"
            >
              <span>Routing &amp; Guardrails</span>
            </button>
            <button
              type="button"
              role="tab"
              class="team-u-tab"
              id="teamTabMethodology"
              data-team-tab="methodology"
              aria-selected="${this.activeTab === "methodology" ? "true" : "false"}"
              tabindex="${this.activeTab === "methodology" ? "0" : "-1"}"
            >
              <span>Process &amp; Architecture</span>
            </button>
          </div>
        </header>

        ${
          this.routingStatus
            ? `<div
                class="team-status-toast ${this.routingStatus.kind === "error" ? "is-error" : this.routingStatus.kind === "info" ? "is-info" : ""}"
                role="status"
                aria-live="polite"
                data-mr-status
              >
                <span class="team-status-toast-msg">
                  ${renderIcon(
                    this.routingStatus.kind === "error"
                      ? "warning"
                      : this.routingStatus.kind === "ok"
                        ? "check"
                        : "info",
                    { size: 14 }
                  )}
                  <span>${escHtml(this.routingStatus.text)}</span>
                </span>
                <span class="team-status-toast-actions">
                  ${
                    this.routingStatus.retryFn
                      ? `<button type="button" class="as-btn as-btn--sm" data-mr-retry>Retry</button>`
                      : ""
                  }
                  <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-team-dismiss-toast>Dismiss</button>
                </span>
              </div>`
            : `<div class="visually-hidden" role="status" aria-live="polite" data-mr-status></div>`
        }

        <div class="team-panel-area" role="tabpanel" aria-labelledby="${activeTabId}">
          ${panelHtml}
        </div>
        <div class="visually-hidden" role="status" aria-live="polite" data-team-live-announcer></div>
      </div>
    `;

    this.bindInteractions(team, scopedDefs, scopedSkills, filteredDefs, filteredSkills);

    if (this.activeTab === "methodology") {
      const host = this.root.querySelector<HTMLElement>("[data-team-methodology-host]");
      if (host) {
        this.methodologyPanel.setContext({
          projectId: this.currentProject,
          workspace: this.currentWorkspace || this.embedScope.lockedWorkspace || "",
          team,
          embedScope: this.embedScope,
          showGuides: this.showGuides,
        });
        this.methodologyPanel.mount(host);
      }
    }

    const nextMaster = this.root.querySelector<HTMLElement>(".team-md-list-scroll");
    if (nextMaster && prevMasterScroll > 0) nextMaster.scrollTop = prevMasterScroll;
    const nextDetail = this.root.querySelector<HTMLElement>(".team-md-detail");
    if (nextDetail && prevDetailScroll > 0) nextDetail.scrollTop = prevDetailScroll;
    const nextSettings = this.root.querySelector<HTMLElement>(".team-settings-scroll");
    if (nextSettings && prevSettingsScroll > 0) nextSettings.scrollTop = prevSettingsScroll;

    if (restoreFocusSelector) {
      this.root.querySelector<HTMLElement>(restoreFocusSelector)?.focus();
    }
  }

  private renderRosterTab(team: TeamDetailsResponse, projectCustomCount: number): string {
    const wf = this.getEffectiveWorkflowRouting(team);
    const lockedIde = this.embedScope.lockedIde;
    const visibleIdes = this.getVisibleHostIdes(team);
    const humanQuestionsMode = team.workflow?.humanQuestions ?? "studio-mcp";
    const rq = this.rosterSearch.trim().toLowerCase();

    const hasFastRole = team.roster.some(
      (r) => this.getRoleEffectiveTier(r).activeTier === "fast"
    );

    const filtered = team.roster.filter((r) => {
      const { activeTier } = this.getRoleEffectiveTier(r);
      if (
        this.rosterFilter === "reasoning" ||
        this.rosterFilter === "balanced" ||
        this.rosterFilter === "fast"
      ) {
        if (activeTier !== this.rosterFilter) return false;
      } else if (this.rosterFilter === "orch-qa") {
        const rt = r.roleType.toLowerCase();
        if (rt !== "orchestrator" && rt !== "qa" && rt !== "setup" && r.boardRole !== "ops") {
          return false;
        }
      }
      if (!rq) return true;
      return `${r.name} ${r.id} ${r.boardRole} ${r.roleType} ${r.description} ${r.capabilities.join(" ")}`
        .toLowerCase()
        .includes(rq);
    });

    const activeRole =
      filtered.find((r) => r.id === this.selectedRoleId) ||
      filtered[0] ||
      team.roster[0] ||
      null;
    if (activeRole) this.selectedRoleId = activeRole.id;

    const filterChips: Array<{ id: RosterFilter; label: string }> = [
      { id: "all", label: `All (${team.roster.length})` },
      { id: "reasoning", label: "Reasoning" },
      { id: "balanced", label: "Balanced" },
      ...(hasFastRole ? [{ id: "fast" as RosterFilter, label: "Fast" }] : []),
      { id: "orch-qa", label: "Orch / QA / Ops" },
    ];

    return `
      <div class="team-summary-strip">
        <div class="team-summary-facts">
          <span>Policy: <strong>${escHtml(policySummaryLabel(wf.policy))}</strong></span>
          <span class="team-dot-sep" aria-hidden="true">·</span>
          <span>Questions: <strong>${humanQuestionsMode === "studio-mcp" ? "Studio Direct" : "Native IDE"}</strong></span>
          <span class="team-dot-sep" aria-hidden="true">·</span>
          <span>Smart Zone: <strong>&le; 45%</strong></span>
        </div>
        <div class="team-summary-actions">
          ${
            projectCustomCount > 0
              ? `<button type="button" class="as-btn as-btn--ghost as-btn--sm" data-jump-project-custom>+${projectCustomCount} Custom Agent &rarr;</button>`
              : ""
          }
          <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-jump-routing>Routing Settings &rarr;</button>
        </div>
      </div>

      <div class="team-guide-banner-wrap" ${this.isTipVisible("roster") ? "" : "hidden"}>
        <div class="as-guide-callout" ${this.isTipVisible("roster") ? "" : "hidden"}>
          <strong>How Roster Routing Works:</strong> Select any teammate to adjust their <b>Model Tier</b> (<code>Reasoning</code> for high-leverage design/review, <code>Balanced</code> for coding/QA), inspect resolved IDE models, or view their prompt.
        </div>
      </div>

      <div class="team-md-workspace">
        <div class="team-md-master">
          <div class="team-md-master-controls">
            <div class="team-search-box">
              ${renderIcon("search", { size: 14 })}
              <input
                type="search"
                class="team-search-input"
                id="rosterSearchInput"
                placeholder="Find role, capability, or ID…"
                value="${escHtml(this.rosterSearch)}"
                aria-label="Filter team roster"
              />
              ${
                this.rosterSearch
                  ? `<button type="button" class="team-search-clear" data-roster-search-clear aria-label="Clear roster search">${renderIcon("close", { size: 13 })}</button>`
                  : ""
              }
            </div>
            <div class="team-filter-strip" role="group" aria-label="Filter roster">
              ${filterChips
                .map(
                  (f) => `
                    <button
                      type="button"
                      class="team-f-chip"
                      data-roster-filter="${f.id}"
                      aria-pressed="${this.rosterFilter === f.id ? "true" : "false"}"
                    >${escHtml(f.label)}</button>
                  `
                )
                .join("")}
            </div>
          </div>

          <div class="team-md-list-scroll" role="listbox" aria-label="Canonical team roster">
            ${
              team.roster.length === 0
                ? `<div class="team-detail-section"><p class="team-detail-desc">No canonical roster entries found in <code>.agent-team/team.yaml</code>. Run <code>agent-studio init</code> to scaffold the blueprint.</p></div>`
                : filtered.length === 0
                  ? `<div class="team-detail-section">
                      <p class="team-detail-desc">No roles match that filter.</p>
                      <button type="button" class="as-btn as-btn--sm" data-reset-roster-filters>Show All Roles</button>
                    </div>`
                  : filtered
                      .map((r) => {
                        const { activeTier } = this.getRoleEffectiveTier(r);
                        const selected = Boolean(activeRole && activeRole.id === r.id);
                        const previewModel = lockedIde
                          ? `${getIdeMeta(lockedIde).short}: ${this.formatResolvedModelCell(lockedIde, this.resolvePreviewForRoleIde(r, lockedIde, team), wf.respectBuiltInOrchestrators).modelText}`
                          : visibleIdes
                              .map(
                                (ide) =>
                                  this.formatResolvedModelCell(
                                    ide,
                                    this.resolvePreviewForRoleIde(r, ide, team),
                                    wf.respectBuiltInOrchestrators
                                  ).modelText
                              )
                              .join(" · ");

                        return `
                          <button
                            type="button"
                            class="team-list-row"
                            data-select-role="${escHtml(r.id)}"
                            aria-pressed="${selected ? "true" : "false"}"
                          >
                            <div class="team-list-row-top">
                              <span class="team-list-row-name">${escHtml(r.name)}</span>
                              <span class="team-tier-tag tier-${activeTier}">${escHtml(activeTier)}</span>
                            </div>
                            <div class="team-list-row-sub">
                              <span class="team-list-row-model">${escHtml(previewModel)}</span>
                              <span class="team-list-row-role">${escHtml(r.boardRole)}</span>
                            </div>
                          </button>
                        `;
                      })
                      .join("")
            }
          </div>
        </div>

        <div class="team-md-detail" aria-live="polite">
          ${
            activeRole
              ? this.renderRoleWorkbench(activeRole, team)
              : `<div class="team-detail-section"><p class="team-detail-desc">Select a teammate to inspect their routing, handoffs, and prompt.</p></div>`
          }
        </div>
      </div>
    `;
  }

  private renderRoleWorkbench(
    role: TeamRosterEntry,
    team: TeamDetailsResponse,
    opts?: { inSheet?: boolean }
  ): string {
    const wf = this.getEffectiveWorkflowRouting(team);
    const { activeTier, recTier, explicitTier, rationale } = this.getRoleEffectiveTier(role);
    const resolvedRole = this.getResolvedRoleRouting(role.id);
    const rolePolicyOverride = role.modelPolicy ?? resolvedRole?.modelPolicy;
    const isMcp = Boolean(this.embedScope.mcpAppMode);
    const lockedIde = this.embedScope.lockedIde;
    const visibleIdes = this.getVisibleHostIdes(team);
    const policySelectId = opts?.inSheet ? `wbPolicySel-sheet-${role.id}` : `wbPolicySel-${role.id}`;
    const effIndex = this.modelIndex?.effective ?? buildDefaultModelIndex();
    const rec = effIndex.roleRecommendations[role.id];

    const hostCueTags: string[] = [];
    if (role.roleType.toLowerCase() === "orchestrator" || rec?.deferToHostOrchestrator) {
      hostCueTags.push(getHostCueBadgeText(lockedIde));
    }
    if (rec?.multimodalPreferred) {
      hostCueTags.push("Multimodal");
    }

    return `
      <div class="team-detail-card-head">
        <div class="team-detail-title-col">
          <div class="team-detail-title-row">
            ${opts?.inSheet ? "" : `<h3>${escHtml(role.name)}</h3>`}
            <span class="as-tag">${escHtml(role.roleType)}</span>
            <span class="as-tag as-tag--accent">board: ${escHtml(role.boardRole)}</span>
            ${hostCueTags.map((tag) => `<span class="as-tag as-tag--wait">${escHtml(tag)}</span>`).join("")}
          </div>
          <div class="team-detail-meta-line">
            <code>${escHtml(role.source_path || role.promptFile)}</code>
            <span>· ~${role.est_tokens} prompt tokens</span>
          </div>
        </div>
        <div class="team-detail-actions">
          <button
            type="button"
            class="as-btn as-btn--sm"
            data-roster-override="${escHtml(role.id)}"
          >${isMcp ? "Inspect Overrides…" : "Customize Per-IDE…"}</button>
          <button
            type="button"
            class="as-btn as-btn--primary as-btn--sm"
            data-open-role-prompt="${escHtml(role.id)}"
          >Open Prompt &rarr;</button>
        </div>
      </div>

      <p class="team-detail-desc">${escHtml(role.description || "Specialist role")}</p>

      <section class="team-detail-section" aria-label="Model assignment">
        <div class="team-detail-section-head">
          <div class="team-detail-section-title-wrap">
            <h4>Model Tier &amp; IDE Resolution</h4>
          </div>
          <div class="as-toggletip-wrap">
            <button
              type="button"
              class="as-toggletip-btn team-toggletip-btn"
              data-tip-toggle="role-tier"
              aria-expanded="${this.isTipVisible("role-tier") ? "true" : "false"}"
              data-tip="Change this role's tier or override per-IDE models."
              aria-label="Explain role tier"
            >${renderIcon("help", { size: 13 })}</button>
          </div>
        </div>

        <div class="as-guide-callout" ${this.isTipVisible("role-tier") ? "" : "hidden"}>
          <strong>Why ${escHtml(activeTier)}?</strong> ${escHtml(rationale)}
        </div>

        ${
          isMcp
            ? `<div class="team-code-scroll" role="region" tabindex="0" aria-label="Role tier CLI command"><code>agent-studio models set-role ${escHtml(role.id)} --tier ${escHtml(activeTier)}</code></div>`
            : `<div class="team-wb-model-controls">
                <div>
                  <span class="team-ctrl-label">Model Tier</span>
                  <div class="team-seg-control" role="group" aria-label="Model tier for ${escHtml(role.name)}">
                    ${(
                      [
                        { id: "", label: `Default (${recTier})` },
                        { id: "fast", label: "Fast" },
                        { id: "balanced", label: "Balanced" },
                        { id: "reasoning", label: "Reasoning" },
                      ] as Array<{ id: "" | ModelTier; label: string }>
                    )
                      .map(
                        (opt) => `
                          <button
                            type="button"
                            class="team-seg-btn"
                            data-wb-tier="${opt.id}"
                            data-role-id="${escHtml(role.id)}"
                            aria-pressed="${explicitTier === opt.id ? "true" : "false"}"
                            ${this.savingRouting ? "disabled" : ""}
                          >${escHtml(opt.label)}</button>
                        `
                      )
                      .join("")}
                  </div>
                </div>
                <div>
                  <label for="${escHtml(policySelectId)}" class="team-ctrl-label">Role Policy</label>
                  <select
                    id="${escHtml(policySelectId)}"
                    class="ctx-select"
                    data-role-policy="${escHtml(role.id)}"
                    ${this.savingRouting ? "disabled" : ""}
                  >
                    <option value="" ${!rolePolicyOverride ? "selected" : ""}>Inherit (${escHtml(policySummaryLabel(wf.policy))})</option>
                    <option value="prefer-fallback" ${rolePolicyOverride === "prefer-fallback" ? "selected" : ""}>Prefer Fallback</option>
                    <option value="defer-to-host" ${rolePolicyOverride === "defer-to-host" ? "selected" : ""}>Defer to Host</option>
                    <option value="pinned" ${rolePolicyOverride === "pinned" ? "selected" : ""}>Pinned</option>
                  </select>
                </div>
              </div>`
        }

        <div class="clean-table-wrap" role="region" tabindex="0" aria-label="Resolved host models for ${escHtml(role.name)}">
          <table class="clean-table">
            <thead>
              <tr>
                <th scope="col">IDE Target</th>
                <th scope="col">Resolved Model</th>
                <th scope="col">Host Behavior</th>
              </tr>
            </thead>
            <tbody>
              ${visibleIdes
                .map((ide) => {
                  const res = this.resolvePreviewForRoleIde(role, ide, team);
                  const cell = this.formatResolvedModelCell(
                    ide,
                    res,
                    wf.respectBuiltInOrchestrators
                  );
                  return `
                    <tr>
                      <th scope="row">
                        <span class="team-ide-badge is-${escHtml(ide)}">${escHtml(getIdeMeta(ide).label)}</span>
                      </th>
                      <td class="team-resolved-model-cell ${cell.omitted ? "is-omitted" : ""}">${escHtml(cell.modelText)}</td>
                      <td class="muted">${escHtml(cell.cue)}</td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      </section>

      <section class="team-detail-section" aria-label="Capabilities and handoffs">
        <div class="team-kv-grid">
          <span class="team-kv-label">Capabilities</span>
          <div class="team-tag-wrap">
            ${
              role.capabilities.length > 0
                ? role.capabilities.map((c) => `<span class="as-tag">${escHtml(c)}</span>`).join("")
                : `<span class="muted">Default capabilities</span>`
            }
          </div>
          <span class="team-kv-label">Handoffs</span>
          <div class="team-tag-wrap">
            ${
              role.handoffs.length > 0
                ? role.handoffs
                    .map(
                      (h) =>
                        `<button type="button" class="team-handoff-btn" data-jump-role="${escHtml(h)}">&rarr; ${escHtml(h)}</button>`
                    )
                    .join("")
                : `<span class="muted">Terminal / standalone role</span>`
            }
          </div>
        </div>
      </section>

      <section class="team-detail-section" aria-label="Canonical prompt preview">
        <div class="team-detail-section-head">
          <h4>Canonical Prompt Preview</h4>
          <button
            type="button"
            class="as-btn as-btn--ghost as-btn--sm"
            data-copy-role-prompt="${escHtml(role.id)}"
          >${renderIcon("copy", { size: 13 })} <span>Copy Prompt</span></button>
        </div>
        <div class="team-prompt-pre-wrap" role="region" tabindex="0" aria-label="Prompt content">
          <pre class="team-prompt-pre"><code>${escHtml(role.preview || "(empty prompt)")}</code></pre>
        </div>
      </section>
    `;
  }

  private renderExplorerTab(
    _team: TeamDetailsResponse,
    scopedDefs: TeamDefinitionEntry[],
    scopedSkills: TeamSkillEntry[],
    defClassifications: Map<TeamDefinitionEntry, DefinitionClassification>,
    projectCustomCount: number,
    globalCount: number
  ): {
    html: string;
    filteredDefs: TeamDefinitionEntry[];
    filteredSkills: TeamSkillEntry[];
  } {
    const lockedIde = this.embedScope.lockedIde;
    const visibleIdeFilters = lockedIde
      ? IDE_SOURCE_FILTERS.filter((f) => f.id === "canonical" || f.id === lockedIde)
      : IDE_SOURCE_FILTERS;

    const chips: Array<{ id: SourceFilter; label: string }> =
      this.catalogTab === "definitions"
        ? [
            { id: "all", label: `All (${scopedDefs.length})` },
            { id: "project-custom", label: `Project / Custom (${projectCustomCount})` },
            ...(globalCount > 0
              ? [{ id: "global" as SourceFilter, label: `Global (${globalCount})` }]
              : []),
            ...visibleIdeFilters.map((f) => ({ id: f.id as SourceFilter, label: f.label })),
          ]
        : [
            { id: "all", label: `All (${scopedSkills.length})` },
            { id: "core", label: "Core Skills" },
            { id: "workspace", label: "Workspace Skills" },
            ...visibleIdeFilters.map((f) => ({ id: f.id as SourceFilter, label: f.label })),
          ];

    if (!chips.some((c) => c.id === this.sourceFilter)) {
      this.sourceFilter = "all";
    }

    const q = this.explorerSearch.trim().toLowerCase();

    const filteredDefs = scopedDefs.filter((d) => {
      const info = defClassifications.get(d);
      if (this.sourceFilter === "project-custom" && !info?.isProjectCustom) return false;
      else if (this.sourceFilter === "global" && info?.scope !== "global") return false;
      else if (
        this.sourceFilter !== "all" &&
        this.sourceFilter !== "project-custom" &&
        this.sourceFilter !== "global" &&
        d.source_ide !== this.sourceFilter
      ) {
        return false;
      }
      if (!q) return true;
      return `${d.id} ${d.name} ${d.description} ${d.source_path}`.toLowerCase().includes(q);
    });

    const filteredSkills = scopedSkills.filter((s) => {
      const origin = classifySkillOrigin(s);
      if (this.sourceFilter === "core" && origin !== "core") return false;
      else if (this.sourceFilter === "workspace" && origin !== "workspace") return false;
      else if (
        this.sourceFilter !== "all" &&
        this.sourceFilter !== "core" &&
        this.sourceFilter !== "workspace" &&
        s.source_ide !== this.sourceFilter
      ) {
        return false;
      }
      if (!q) return true;
      return `${s.id} ${s.name} ${s.description} ${s.source_path}`.toLowerCase().includes(q);
    });

    const activeDef =
      filteredDefs.find((d) => getDefinitionKey(d) === this.selectedDefKey) ||
      filteredDefs[0] ||
      null;
    if (activeDef) this.selectedDefKey = getDefinitionKey(activeDef);

    const activeSkill =
      filteredSkills.find((s) => getSkillKey(s) === this.selectedSkillKey) ||
      filteredSkills[0] ||
      null;
    if (activeSkill) this.selectedSkillKey = getSkillKey(activeSkill);

    const emptyDefMsg =
      this.sourceFilter === "project-custom"
        ? "No project-specific custom (non-roster) agents found in .agents/agents/, .claude/agents/, or .github/agents/."
        : this.sourceFilter === "global"
          ? "No global agent definitions found in ~/.gemini/, ~/.claude/agents/, or ~/.copilot/."
          : "No definitions match your filter.";

    const html = `
      <div class="team-summary-strip">
        <div class="team-seg-control" role="group" aria-label="Explorer mode">
          <button
            type="button"
            class="team-seg-btn"
            data-catalog-tab="definitions"
            aria-pressed="${this.catalogTab === "definitions" ? "true" : "false"}"
          >Agent Definitions (${scopedDefs.length})</button>
          <button
            type="button"
            class="team-seg-btn"
            data-catalog-tab="skills"
            aria-pressed="${this.catalogTab === "skills" ? "true" : "false"}"
          >Skills Browser (${scopedSkills.length})</button>
        </div>
        <span class="muted">Inspect compiled IDE frontmatter, tool allowlists, or skill triggers</span>
      </div>

      <div class="team-guide-banner-wrap" ${this.isTipVisible("explorer") ? "" : "hidden"}>
        <div class="as-guide-callout" ${this.isTipVisible("explorer") ? "" : "hidden"}>
          <strong>Compiled Definitions &amp; Skills:</strong> Browse canonical <code>.agent-team/</code> prompts alongside compiled IDE adapters and <code>SKILL.md</code> triggers.
        </div>
      </div>

      <div class="team-md-workspace">
        <div class="team-md-master">
          <div class="team-md-master-controls">
            <div class="team-search-box">
              ${renderIcon("search", { size: 14 })}
              <input
                type="search"
                class="team-search-input"
                id="explorerSearchInput"
                placeholder="Filter ${this.catalogTab === "definitions" ? "agents or paths…" : "skills or triggers…"}"
                value="${escHtml(this.explorerSearch)}"
                aria-label="Filter prompts and skills"
              />
              ${
                this.explorerSearch
                  ? `<button type="button" class="team-search-clear" data-explorer-search-clear aria-label="Clear filter">${renderIcon("close", { size: 13 })}</button>`
                  : ""
              }
            </div>
            <div class="team-filter-strip" role="group" aria-label="Filter by source IDE or scope">
              ${chips
                .map(
                  (c) => `
                    <button
                      type="button"
                      class="team-f-chip"
                      data-source-filter="${escHtml(c.id)}"
                      aria-pressed="${this.sourceFilter === c.id ? "true" : "false"}"
                    >${escHtml(c.label)}</button>
                  `
                )
                .join("")}
            </div>
          </div>

          <div
            class="team-md-list-scroll"
            role="listbox"
            aria-label="${this.catalogTab === "definitions" ? "Agent definitions" : "Skills"}"
          >
            ${
              this.catalogTab === "definitions"
                ? filteredDefs.length === 0
                  ? `<div class="team-detail-section">
                      <p class="team-detail-desc">${escHtml(emptyDefMsg)}</p>
                      <button type="button" class="as-btn as-btn--sm" data-reset-explorer-filters>Reset Filters</button>
                    </div>`
                  : filteredDefs
                      .map((d, idx) => {
                        const info = defClassifications.get(d);
                        const sel = Boolean(activeDef && getDefinitionKey(activeDef) === getDefinitionKey(d));
                        const scopeTag = info?.isProjectCustom
                          ? "Custom"
                          : info?.scope === "global"
                            ? "Global"
                            : "Roster";
                        return `
                          <button
                            type="button"
                            class="team-list-row"
                            data-def-idx="${idx}"
                            aria-pressed="${sel ? "true" : "false"}"
                          >
                            <div class="team-list-row-top">
                              <span class="team-list-row-name">${escHtml(d.name || d.id)}</span>
                              <span class="team-ide-badge ${sourceIdeBadgeClass(d.source_ide)}">${escHtml(sourceIdeLabel(d.source_ide, true))}</span>
                            </div>
                            <div class="team-list-row-sub">
                              <span class="team-list-row-model">${escHtml(d.source_path)}</span>
                              <span class="team-list-row-role">${escHtml(scopeTag)}</span>
                            </div>
                          </button>
                        `;
                      })
                      .join("")
                : filteredSkills.length === 0
                  ? `<div class="team-detail-section">
                      <p class="team-detail-desc">No skills match your filter.</p>
                      <button type="button" class="as-btn as-btn--sm" data-reset-explorer-filters>Reset Filters</button>
                    </div>`
                  : filteredSkills
                      .map((s, idx) => {
                        const origin = classifySkillOrigin(s);
                        const sel = Boolean(activeSkill && getSkillKey(activeSkill) === getSkillKey(s));
                        return `
                          <button
                            type="button"
                            class="team-list-row"
                            data-skill-idx="${idx}"
                            aria-pressed="${sel ? "true" : "false"}"
                          >
                            <div class="team-list-row-top">
                              <span class="team-list-row-name">${escHtml(s.name || s.id)}</span>
                              <span class="as-tag ${origin === "workspace" ? "as-tag--accent" : "as-tag--wait"}">${origin === "core" ? "Core" : "Workspace"}</span>
                            </div>
                            <div class="team-list-row-sub">
                              <span class="team-list-row-model">${escHtml(s.source_path)}</span>
                              <span class="team-list-row-role">${escHtml(sourceIdeLabel(s.source_ide, true))}</span>
                            </div>
                          </button>
                        `;
                      })
                      .join("")
            }
          </div>
        </div>

        <div class="team-md-detail" aria-live="polite">
          ${
            this.catalogTab === "definitions"
              ? this.renderDefDetailPane(activeDef, defClassifications)
              : this.renderSkillDetailPane(activeSkill)
          }
        </div>
      </div>
    `;

    return { html, filteredDefs, filteredSkills };
  }

  private renderDefDetailPane(
    def: TeamDefinitionEntry | null,
    defClassifications: Map<TeamDefinitionEntry, DefinitionClassification>
  ): string {
    if (!def) {
      return `<div class="team-detail-section"><p class="team-detail-desc">Select an agent definition on the left.</p></div>`;
    }
    const info = defClassifications.get(def);
    const tools = def.tools ?? [];
    const caps = def.capabilities ?? [];
    const handoffs = def.handoffs ?? [];

    return `
      <div class="team-detail-card-head">
        <div class="team-detail-title-col">
          <div class="team-detail-title-row">
            <h3>${escHtml(def.name || def.id)}</h3>
            <span class="team-ide-badge ${sourceIdeBadgeClass(def.source_ide)}">${escHtml(sourceIdeLabel(def.source_ide))}</span>
            ${
              info?.isProjectCustom
                ? `<span class="as-tag as-tag--accent">Project Custom</span>`
                : info?.scope === "global"
                  ? `<span class="as-tag as-tag--work">Global</span>`
                  : `<span class="as-tag">Team Roster</span>`
            }
          </div>
          <div class="team-detail-meta-line">
            <code>${escHtml(def.source_path)}</code>
            <button
              type="button"
              class="as-btn as-btn--ghost as-btn--sm"
              data-copy-inline="${escHtml(def.source_path)}"
              data-copy-lbl="Copy Path"
            >${renderIcon("copy", { size: 13 })} <span>Copy Path</span></button>
          </div>
        </div>
        <button
          type="button"
          class="as-btn as-btn--sm"
          data-copy-inline="${escHtml(def.preview || "")}"
          data-copy-lbl="Copy Prompt"
        >${renderIcon("copy", { size: 13 })} <span>Copy Prompt</span></button>
      </div>

      ${def.description ? `<p class="team-detail-desc">${escHtml(def.description)}</p>` : ""}

      <section class="team-detail-section">
        <div class="team-kv-grid">
          <span class="team-kv-label">Model Setting</span>
          <code class="mono">${escHtml(def.model || "inherited")}</code>
          <span class="team-kv-label">Board Role</span>
          <span>${escHtml(def.boardRole || def.roleType || "specialist")} &middot; ~${def.est_tokens} prompt tokens</span>
          <span class="team-kv-label">Tool Allowlist</span>
          <div class="team-tag-wrap">
            ${
              tools.length > 0
                ? tools.map((t) => `<span class="as-tag">${escHtml(t)}</span>`).join("")
                : caps.length > 0
                  ? caps.map((c) => `<span class="as-tag">${escHtml(c)}</span>`).join("")
                  : `<span class="muted">Inherited / default tools</span>`
            }
          </div>
          ${
            handoffs.length > 0
              ? `<span class="team-kv-label">Handoffs</span>
                 <div class="team-tag-wrap">
                   ${handoffs
                     .map(
                       (h) =>
                         `<button type="button" class="team-handoff-btn" data-jump-role="${escHtml(h)}">&rarr; ${escHtml(h)}</button>`
                     )
                     .join("")}
                 </div>`
              : ""
          }
        </div>
      </section>

      <section class="team-detail-section">
        <div class="team-detail-section-head">
          <h4>Compiled Prompt &amp; Frontmatter</h4>
        </div>
        <div class="team-prompt-pre-wrap" role="region" tabindex="0" aria-label="Compiled definition preview">
          <pre class="team-prompt-pre"><code>${escHtml(def.preview || "(empty definition)")}</code></pre>
        </div>
      </section>
    `;
  }

  private renderSkillDetailPane(skill: TeamSkillEntry | null): string {
    if (!skill) {
      return `<div class="team-detail-section"><p class="team-detail-desc">Select a skill on the left.</p></div>`;
    }
    const origin = classifySkillOrigin(skill);
    const triggers = extractSkillTriggers(skill);

    return `
      <div class="team-detail-card-head">
        <div class="team-detail-title-col">
          <div class="team-detail-title-row">
            <h3>${escHtml(skill.name || skill.id)}</h3>
            <span class="as-tag ${origin === "workspace" ? "as-tag--accent" : "as-tag--wait"}">${origin === "core" ? "Core Skill" : "Workspace Skill"}</span>
            <span class="team-ide-badge ${sourceIdeBadgeClass(skill.source_ide)}">${escHtml(sourceIdeLabel(skill.source_ide))}</span>
          </div>
          <div class="team-detail-meta-line">
            <code>${escHtml(skill.source_path)}</code>
            <button
              type="button"
              class="as-btn as-btn--ghost as-btn--sm"
              data-copy-inline="${escHtml(skill.source_path)}"
              data-copy-lbl="Copy Path"
            >${renderIcon("copy", { size: 13 })} <span>Copy Path</span></button>
          </div>
        </div>
        <button
          type="button"
          class="as-btn as-btn--sm"
          data-copy-inline="${escHtml(skill.preview || "")}"
          data-copy-lbl="Copy SKILL.md"
        >${renderIcon("copy", { size: 13 })} <span>Copy SKILL.md</span></button>
      </div>

      ${skill.description ? `<p class="team-detail-desc">${escHtml(skill.description)}</p>` : ""}

      <section class="team-detail-section">
        <div class="team-detail-section-head">
          <h4>When This Skill Activates</h4>
        </div>
        <div class="team-detail-desc">${escHtml(triggers)}</div>
      </section>

      <section class="team-detail-section">
        <div class="team-detail-section-head">
          <h4>SKILL.md Preview (~${skill.est_tokens} tokens)</h4>
        </div>
        <div class="team-prompt-pre-wrap" role="region" tabindex="0" aria-label="Skill instructions preview">
          <pre class="team-prompt-pre"><code>${escHtml(skill.preview || "(empty skill)")}</code></pre>
        </div>
      </section>
    `;
  }

  private renderRoutingTab(team: TeamDetailsResponse): string {
    const wf = this.getEffectiveWorkflowRouting(team);
    const isMcp = Boolean(this.embedScope.mcpAppMode);
    const lockedIde = this.embedScope.lockedIde;
    const layers = this.modelIndex?.layers;
    const summary = team.modelIndexSummary;

    const hasWorkspace = Boolean(layers?.workspaceExists ?? summary?.hasWorkspaceOverlay);
    const hasGlobal = Boolean(layers?.globalExists ?? summary?.hasGlobalOverlay);
    const globalDiffers = Boolean(
      layers?.globalDiffersFromWorkspace ?? summary?.globalDiffersFromWorkspace
    );

    const sourceBadgeText = hasWorkspace
      ? "Workspace Overlay"
      : hasGlobal
        ? "Global Overlay"
        : "Built-in Defaults";
    const sourceTagClass = hasWorkspace ? "as-tag--live" : hasGlobal ? "as-tag--accent" : "";

    const policyDesc = getPolicyDescription(wf.policy, lockedIde);
    const respectLabel = getRespectOrchestratorLabel(lockedIde);
    const priorityLabel = formatSelectionPriority(
      wf.selectionPriority ?? this.modelIndex?.effective.selectionPriority
    );
    const humanQuestionsMode = team.workflow?.humanQuestions ?? "studio-mcp";
    const cliPolicyCmd = `agent-studio models set-policy ${wf.policy} --respect-host ${wf.respectBuiltInOrchestrators ? "true" : "false"} --sync`;
    const cliQuestionsCmd = `agent-studio models set-questions ${humanQuestionsMode === "studio-mcp" ? "native-ide" : "studio-mcp"} --sync`;

    const enf = team.workflow.enforcement;
    const checkpoints = Object.entries(team.workflow.checkpoints ?? {});

    return `
      <div class="team-settings-scroll">
        <section
          class="team-detail-section"
          aria-labelledby="modelRoutingHeading"
          aria-busy="${this.savingRouting ? "true" : "false"}"
        >
          <div class="team-detail-section-head">
            <div class="team-detail-section-title-wrap">
              <h3 id="modelRoutingHeading">Model Routing &amp; Host Compatibility</h3>
              <span class="as-tag ${sourceTagClass}">${escHtml(sourceBadgeText)}</span>
              <span class="as-tag" title="Deterministic candidate ranking order">${escHtml(priorityLabel)}</span>
              <div class="as-toggletip-wrap">
                <button
                  type="button"
                  class="as-toggletip-btn team-toggletip-btn"
                  data-tip-toggle="mr-policy"
                  aria-expanded="${this.isTipVisible("mr-policy") ? "true" : "false"}"
                  data-tip="Controls how roles pick models across IDEs."
                  aria-label="Explain routing policy"
                >${renderIcon("help", { size: 13 })}</button>
              </div>
            </div>
            <div class="team-detail-actions">
              ${
                globalDiffers && !isMcp
                  ? `<button type="button" class="as-btn as-btn--sm" data-mr-adopt ${this.savingRouting ? "disabled" : ""}>Adopt Global Catalog</button>`
                  : ""
              }
              <button type="button" class="as-btn as-btn--primary as-btn--sm" data-mr-open-index>
                ${isMcp ? "Inspect Model Index" : "Inspect / Edit Model Index"}
              </button>
            </div>
          </div>

          <div class="as-guide-callout" ${this.isTipVisible("mr-policy") ? "" : "hidden"}>
            <strong>Choosing a policy:</strong> <b>Prefer Fallback</b> keeps reasoning roles sharp while still honoring IDE pickers; <b>Defer to Host</b> hands model selection to your live session; <b>Pinned</b> enforces exact IDs.
          </div>

          ${
            isMcp
              ? `<div class="team-detail-section is-sunken">
                  <div class="team-tag-wrap">
                    <span class="as-tag as-tag--wait">Policy: ${escHtml(wf.policy)}</span>
                    <span class="as-tag ${wf.respectBuiltInOrchestrators ? "as-tag--live" : ""}">${escHtml(respectLabel)}</span>
                    <span class="as-tag ${humanQuestionsMode === "studio-mcp" ? "as-tag--live" : ""}">Questions: ${humanQuestionsMode === "studio-mcp" ? "Studio Direct (ask_human)" : "Native IDE"}</span>
                  </div>
                  <div class="mi-cli-row">
                    <div class="team-code-scroll cp-cmd-scroll" role="region" tabindex="0" aria-label="Set model routing policy CLI command"><code>${escHtml(cliPolicyCmd)}</code></div>
                    <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-copy-inline="${escHtml(cliPolicyCmd)}" data-copy-lbl="Copy CLI">${renderIcon("copy", { size: 13 })} <span>Copy CLI</span></button>
                  </div>
                  <div class="mi-cli-row">
                    <div class="team-code-scroll cp-cmd-scroll" role="region" tabindex="0" aria-label="Set human questions mode CLI command"><code>${escHtml(cliQuestionsCmd)}</code></div>
                    <button type="button" class="as-btn as-btn--ghost as-btn--sm" data-copy-inline="${escHtml(cliQuestionsCmd)}" data-copy-lbl="Copy CLI">${renderIcon("copy", { size: 13 })} <span>Copy CLI</span></button>
                  </div>
                </div>`
              : `<div class="team-settings-grid-2">
                  <div>
                    <label for="mrPolicySelect" class="team-ctrl-label">Default Routing Policy</label>
                    <select id="mrPolicySelect" class="ctx-select mr-select" data-mr-policy ${this.savingRouting ? "disabled" : ""}>
                      <option value="prefer-fallback" ${wf.policy === "prefer-fallback" ? "selected" : ""}>${escHtml(getPolicyOptionLabel("prefer-fallback", lockedIde))}</option>
                      <option value="defer-to-host" ${wf.policy === "defer-to-host" ? "selected" : ""}>${escHtml(getPolicyOptionLabel("defer-to-host", lockedIde))}</option>
                      <option value="pinned" ${wf.policy === "pinned" ? "selected" : ""}>${escHtml(getPolicyOptionLabel("pinned", lockedIde))}</option>
                    </select>
                  </div>

                  <div>
                    <span class="team-ctrl-label">Human Questions Mode</span>
                    <div class="team-seg-control is-full" role="group" aria-label="Human Questions Mode">
                      <button
                        type="button"
                        class="team-seg-btn"
                        data-action="set-human-questions"
                        data-mode="studio-mcp"
                        aria-pressed="${humanQuestionsMode === "studio-mcp" ? "true" : "false"}"
                        ${this.savingRouting ? "disabled" : ""}
                      >Studio Direct (ask_human)</button>
                      <button
                        type="button"
                        class="team-seg-btn"
                        data-action="set-human-questions"
                        data-mode="native-ide"
                        aria-pressed="${humanQuestionsMode === "native-ide" ? "true" : "false"}"
                        ${this.savingRouting ? "disabled" : ""}
                      >Native IDE</button>
                    </div>
                  </div>
                </div>

                <div class="team-check-row">
                  <label class="team-check-label">
                    <input type="checkbox" data-mr-respect-host ${wf.respectBuiltInOrchestrators ? "checked" : ""} ${this.savingRouting ? "disabled" : ""} />
                    <span>${escHtml(respectLabel)}</span>
                  </label>
                  <label class="team-check-label">
                    <input type="checkbox" data-mr-sync-toggle ${this.syncOnSave ? "checked" : ""} ${this.savingRouting ? "disabled" : ""} />
                    <span>Sync IDE adapters on save</span>
                  </label>
                </div>`
          }

          <p class="team-policy-desc">${escHtml(policyDesc)}</p>
        </section>

        <div class="team-settings-grid-2">
          <section class="team-detail-section" aria-label="Workflow stages and guardrails">
            <div class="team-detail-section-head">
              <h4>Workflow Stages &amp; Guardrails</h4>
              <span class="muted mono">${escHtml(team.workflow.boardPath || "pipeline/board.json")}</span>
            </div>
            <div class="team-stage-pipeline" aria-label="Workflow lifecycle stages">
              ${team.workflow.stages
                .map(
                  (st, idx) => `
                    ${idx > 0 ? `<span class="muted" aria-hidden="true">${renderIcon("chevronRight", { size: 13 })}</span>` : ""}
                    <span class="team-stage-node ${st === "test" || st === "done" ? "is-gate" : ""}">${escHtml(st)}</span>
                  `
                )
                .join("")}
            </div>
            <ul class="team-rule-list">
              <li>
                <span class="team-rule-icon ${enf.orchestratorReadOnly ? "is-ok" : "is-muted"}">${renderIcon(enf.orchestratorReadOnly ? "check" : "info", { size: 14 })}</span>
                <span>Orchestrator stays read-only (dispatches specialists)</span>
              </li>
              <li>
                <span class="team-rule-icon ${enf.qaGateRequired ? "is-ok" : "is-muted"}">${renderIcon(enf.qaGateRequired ? "check" : "info", { size: 14 })}</span>
                <span>QA gate testrun required before <code>test &rarr; done</code></span>
              </li>
              <li>
                <span class="team-rule-icon ${enf.blockDirectBoardEdits ? "is-ok" : "is-muted"}">${renderIcon(enf.blockDirectBoardEdits ? "check" : "info", { size: 14 })}</span>
                <span>Direct edits to <code>${escHtml(team.workflow.boardPath || "pipeline/board.json")}</code> blocked</span>
              </li>
            </ul>
          </section>

          <section class="team-detail-section" aria-label="Context Smart-Zone thresholds">
            <div class="team-detail-section-head">
              <h4>Context Smart-Zone Thresholds</h4>
              <div class="as-toggletip-wrap">
                <button
                  type="button"
                  class="as-toggletip-btn team-toggletip-btn"
                  data-tip-toggle="sz-help"
                  aria-expanded="${this.isTipVisible("sz-help") ? "true" : "false"}"
                  data-tip="Optimal window thresholds before context drift."
                  aria-label="Explain context thresholds"
                >${renderIcon("help", { size: 13 })}</button>
              </div>
            </div>
            <div class="team-sz-bar" aria-label="45% smart zone, 55% handoff, 70% compact">
              <div class="team-sz-seg-smart"></div>
              <div class="team-sz-seg-handoff"></div>
              <div class="team-sz-seg-drift"></div>
              <div class="team-sz-seg-compact"></div>
            </div>
            <ul class="team-rule-list">
              <li><span class="as-tag as-tag--live">&le; 45%</span> <span><strong>Smart Zone:</strong> Peak reasoning &amp; accuracy band</span></li>
              <li><span class="as-tag as-tag--work">55%</span> <span><strong>Handoff Advisory:</strong> Pause scans &amp; hand off cleanly</span></li>
              <li><span class="as-tag as-tag--err">70%+</span> <span><strong>Compact Threshold:</strong> Summarize history before drift</span></li>
            </ul>
            <div class="as-guide-callout" ${this.isTipVisible("sz-help") ? "" : "hidden"}>
              Keeping specialists below 45% context utilization avoids stale recall and wasted retries.
            </div>
          </section>
        </div>

        <section class="team-detail-section" aria-label="Verification checkpoints">
          <div class="team-detail-section-head">
            <h4>Verification Checkpoints</h4>
            <span class="muted">Required commands before closing sprint items</span>
          </div>
          ${
            checkpoints.length === 0
              ? `<p class="team-detail-desc muted">No verification checkpoints defined in <code>.agent-team/team.yaml</code>.</p>`
              : `<div class="team-settings-grid-2">
                  ${checkpoints
                    .map(([cpId, cp]) => {
                      const passText =
                        cp.pass && cp.pass.length > 0
                          ? cp.pass.join(" ")
                          : "Exit code 0 with zero errors.";
                      return `
                        <article class="team-detail-section is-sunken">
                          <div class="team-detail-section-head">
                            <div class="team-detail-section-title-wrap">
                              <span class="as-tag as-tag--wait">${escHtml(cpId)}</span>
                              <strong>${escHtml(cp.title)}</strong>
                            </div>
                            ${
                              cp.command
                                ? `<button
                                    type="button"
                                    class="as-btn as-btn--ghost as-btn--sm"
                                    data-copy-cp="${escHtml(cpId)}"
                                  >${renderIcon("copy", { size: 13 })} <span>Copy</span></button>`
                                : ""
                            }
                          </div>
                          ${
                            cp.command
                              ? `<div class="team-code-scroll" role="region" tabindex="0" aria-label="${escHtml(cpId)} command"><code>${escHtml(cp.command)}</code></div>`
                              : ""
                          }
                          <div class="muted">${escHtml(passText)}</div>
                        </article>
                      `;
                    })
                    .join("")}
                </div>`
          }
        </section>
      </div>
    `;
  }

  private bindWorkbenchEvents(
    container: HTMLElement,
    team: TeamDetailsResponse,
    role: TeamRosterEntry,
    inSheet = false
  ): void {
    const lockedIde = this.embedScope.lockedIde;
    const rosterIds = new Set(team.roster.map((r) => r.id));

    container.querySelectorAll<HTMLButtonElement>("[data-tip-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.tipToggle;
        if (!key) return;
        if (this.expandedTips.has(key)) this.expandedTips.delete(key);
        else this.expandedTips.add(key);
        this.render();
        if (inSheet && this.dialog.open) {
          this.openRosterCoverSheet(role, team);
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>("[data-wb-tier]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const roleId = btn.dataset.roleId || role.id;
        const val = btn.dataset.wbTier ? (btn.dataset.wbTier as ModelTier) : null;
        void this.mutateRouting(
          { role: { id: roleId, modelTier: val } },
          val
            ? `Set ${roleId} modelTier to "${val}".`
            : `Reset ${roleId} modelTier to Model Index default.`,
          inSheet ? undefined : `[data-wb-tier="${btn.dataset.wbTier}"]`
        ).then(() => {
          if (inSheet && this.dialog.open) {
            const updated = this.data?.roster.find((r) => r.id === roleId);
            if (updated && this.data) this.openRosterCoverSheet(updated, this.data);
          }
        });
      });
    });

    container.querySelectorAll<HTMLSelectElement>("[data-role-policy]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const roleId = sel.dataset.rolePolicy || role.id;
        const val = sel.value ? (sel.value as ModelRoutingPolicy) : null;
        void this.mutateRouting(
          { role: { id: roleId, modelPolicy: val } },
          val
            ? `Set ${roleId} modelPolicy to "${val}".`
            : `Inherited ${roleId} policy from workflow default.`,
          inSheet ? undefined : `[data-role-policy="${roleId}"]`
        ).then(() => {
          if (inSheet && this.dialog.open) {
            const updated = this.data?.roster.find((r) => r.id === roleId);
            if (updated && this.data) this.openRosterCoverSheet(updated, this.data);
          }
        });
      });
    });

    container.querySelector<HTMLButtonElement>("[data-roster-override]")?.addEventListener("click", () => {
      this.openRoleOverrideModal(role, team);
    });

    container.querySelector<HTMLButtonElement>("[data-open-role-prompt]")?.addEventListener("click", () => {
      if (this.dialog.open) this.dialog.close();
      const scopedDefs = lockedIde
        ? team.definitions.filter((d) => d.source_ide === "canonical" || d.source_ide === lockedIde)
        : team.definitions;
      const matchDef =
        scopedDefs.find((d) => d.id === role.id && d.source_ide === "canonical") ||
        scopedDefs.find((d) => d.id === role.id || d.id.endsWith(`-${role.id}`));
      if (matchDef && !inSheet) {
        this.activeTab = "explorer";
        this.catalogTab = "definitions";
        this.sourceFilter = "all";
        this.explorerSearch = "";
        this.selectedDefKey = getDefinitionKey(matchDef);
        this.render('[data-team-tab="explorer"]');
      } else {
        this.openPromptTextModal(
          role.name,
          role.source_path || role.promptFile,
          role.preview || "(empty prompt)",
          "Copy Prompt"
        );
      }
    });

    container.querySelectorAll<HTMLButtonElement>("[data-jump-role]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.dataset.jumpRole;
        if (!targetId || !rosterIds.has(targetId)) return;
        this.activeTab = "roster";
        this.rosterFilter = "all";
        this.rosterSearch = "";
        this.selectedRoleId = targetId;
        this.render(`[data-select-role="${targetId}"]`);
        if (inSheet && this.dialog.open) {
          const target = team.roster.find((r) => r.id === targetId);
          if (target) this.openRosterCoverSheet(target, team);
        }
      });
    });

    container.querySelector<HTMLButtonElement>("[data-copy-role-prompt]")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      await this.triggerCopyButton(btn, role.preview || "", "Copy Prompt", inSheet);
    });
  }

  private bindInteractions(
    team: TeamDetailsResponse,
    scopedDefs: TeamDefinitionEntry[],
    scopedSkills: TeamSkillEntry[],
    filteredDefs: TeamDefinitionEntry[],
    filteredSkills: TeamSkillEntry[]
  ): void {
    this.root
      .querySelector("[data-team-refresh]")
      ?.addEventListener("click", () => void this.load(this.currentProject));

    this.root.querySelector("[data-team-guides-toggle]")?.addEventListener("click", () => {
      this.showGuides = !this.showGuides;
      this.render("[data-team-guides-toggle]");
    });

    this.root.querySelector("[data-team-dismiss-toast]")?.addEventListener("click", () => {
      this.routingStatus = null;
      this.render();
    });

    this.root.querySelector("[data-mr-retry]")?.addEventListener("click", () => {
      this.routingStatus?.retryFn?.();
    });

    this.root.querySelector("[data-mr-open-index]")?.addEventListener("click", () => {
      const view = this.modelIndex ?? synthesizeModelIndexViewFromTeam(team);
      this.modelIndexDialog.open({
        view,
        projectId: this.currentProject,
        workspace: this.currentWorkspace || this.embedScope.lockedWorkspace || "",
        embedScope: this.embedScope,
        initialTab: this.embedScope.lockedIde ?? undefined,
      });
    });

    // Top 3 Workspace Tabs + ArrowLeft/ArrowRight/Home/End keyboard switching
    const tabButtons = Array.from(
      this.root.querySelectorAll<HTMLButtonElement>("[data-team-tab]")
    );
    tabButtons.forEach((btn, idx) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.teamTab as TeamWorkspaceTab | undefined;
        if (next && next !== this.activeTab) {
          this.activeTab = next;
          this.render(`[data-team-tab="${next}"]`);
          if (next === "methodology") {
            void this.methodologyPanel.load();
          }
          this.root
            .querySelector<HTMLElement>(`[data-team-tab="${next}"]`)
            ?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      });
      btn.addEventListener("keydown", (e) => {
        let targetIdx = -1;
        if (e.key === "ArrowRight") targetIdx = (idx + 1) % tabButtons.length;
        else if (e.key === "ArrowLeft") targetIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
        else if (e.key === "Home") targetIdx = 0;
        else if (e.key === "End") targetIdx = tabButtons.length - 1;
        if (targetIdx >= 0) {
          e.preventDefault();
          const next = tabButtons[targetIdx]?.dataset.teamTab as TeamWorkspaceTab | undefined;
          if (next) {
            this.activeTab = next;
            this.render(`[data-team-tab="${next}"]`);
            if (next === "methodology") {
              void this.methodologyPanel.load();
            }
            this.root
              .querySelector<HTMLElement>(`[data-team-tab="${next}"]`)
              ?.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        }
      });
    });

    // Global inline copy buttons (CP0/CP1, Def/Skill path & prompt, MCP CLI)
    this.root.querySelectorAll<HTMLButtonElement>("[data-copy-cp]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cpId = btn.dataset.copyCp;
        const cmd = cpId ? team.workflow.checkpoints[cpId]?.command : undefined;
        if (!cmd) return;
        await this.triggerCopyButton(btn, cmd, "Copy");
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>("[data-copy-inline]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.dataset.copyInline ?? "";
        const label = btn.dataset.copyLbl || "Copy";
        await this.triggerCopyButton(btn, text, label);
      });
    });

    // Tab 1: Roster interactions
    if (this.activeTab === "roster") {
      this.root.querySelector("[data-jump-routing]")?.addEventListener("click", () => {
        this.activeTab = "routing";
        this.render('[data-team-tab="routing"]');
      });

      this.root.querySelector("[data-jump-project-custom]")?.addEventListener("click", () => {
        this.activeTab = "explorer";
        this.catalogTab = "definitions";
        this.sourceFilter = "project-custom";
        this.render('[data-source-filter="project-custom"]');
      });

      const rosterSearchEl = this.root.querySelector<HTMLInputElement>("#rosterSearchInput");
      rosterSearchEl?.addEventListener("input", () => {
        const pos = rosterSearchEl.selectionStart ?? rosterSearchEl.value.length;
        this.rosterSearch = rosterSearchEl.value;
        this.render();
        const next = this.root.querySelector<HTMLInputElement>("#rosterSearchInput");
        if (next) {
          next.focus();
          next.setSelectionRange(pos, pos);
        }
      });

      this.root.querySelector("[data-roster-search-clear]")?.addEventListener("click", () => {
        this.rosterSearch = "";
        this.render("#rosterSearchInput");
      });

      this.root.querySelector("[data-reset-roster-filters]")?.addEventListener("click", () => {
        this.rosterFilter = "all";
        this.rosterSearch = "";
        this.render('[data-roster-filter="all"]');
      });

      this.root.querySelectorAll<HTMLButtonElement>("[data-roster-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const rf = btn.dataset.rosterFilter as RosterFilter | undefined;
          if (rf && rf !== this.rosterFilter) {
            this.rosterFilter = rf;
            this.render(`[data-roster-filter="${rf}"]`);
            this.root
              .querySelector<HTMLElement>(`[data-roster-filter="${rf}"]`)
              ?.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        });
      });

      const rosterById = new Map(team.roster.map((r) => [r.id, r]));
      this.root.querySelectorAll<HTMLButtonElement>("[data-select-role]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const roleId = btn.dataset.selectRole;
          if (!roleId) return;
          const role = rosterById.get(roleId);
          this.selectedRoleId = roleId;
          if (this.isCoverViewport() && role) {
            this.render();
            this.openRosterCoverSheet(role, team);
          } else {
            this.render(`[data-select-role="${roleId}"]`);
          }
        });
      });

      const activeRole = rosterById.get(this.selectedRoleId) ?? team.roster[0];
      const detailPane = this.root.querySelector<HTMLElement>(".team-md-detail");
      if (activeRole && detailPane) {
        this.bindWorkbenchEvents(detailPane, team, activeRole, false);
      }
    }

    // Tab 2: Prompts & Skills Explorer interactions
    if (this.activeTab === "explorer") {
      this.root.querySelectorAll<HTMLButtonElement>("[data-catalog-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tab = btn.dataset.catalogTab as CatalogTab | undefined;
          if (tab && tab !== this.catalogTab) {
            this.catalogTab = tab;
            this.sourceFilter = "all";
            this.render(`[data-catalog-tab="${tab}"]`);
          }
        });
      });

      const expSearchEl = this.root.querySelector<HTMLInputElement>("#explorerSearchInput");
      expSearchEl?.addEventListener("input", () => {
        const pos = expSearchEl.selectionStart ?? expSearchEl.value.length;
        this.explorerSearch = expSearchEl.value;
        this.render();
        const next = this.root.querySelector<HTMLInputElement>("#explorerSearchInput");
        if (next) {
          next.focus();
          next.setSelectionRange(pos, pos);
        }
      });

      this.root.querySelector("[data-explorer-search-clear]")?.addEventListener("click", () => {
        this.explorerSearch = "";
        this.render("#explorerSearchInput");
      });

      this.root.querySelector("[data-reset-explorer-filters]")?.addEventListener("click", () => {
        this.sourceFilter = "all";
        this.explorerSearch = "";
        this.render('[data-source-filter="all"]');
      });

      this.root.querySelectorAll<HTMLButtonElement>("[data-source-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const src = btn.dataset.sourceFilter as SourceFilter | undefined;
          if (src && src !== this.sourceFilter) {
            this.sourceFilter = src;
            this.render(`[data-source-filter="${src}"]`);
            this.root
              .querySelector<HTMLElement>(`[data-source-filter="${src}"]`)
              ?.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        });
      });

      this.root.querySelectorAll<HTMLButtonElement>("[data-def-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.defIdx);
          const def = filteredDefs[idx] ?? scopedDefs[idx];
          if (!def) return;
          this.selectedDefKey = getDefinitionKey(def);
          if (this.isCoverViewport()) {
            this.render();
            this.openDefinitionDetail(def);
          } else {
            this.render(`[data-def-idx="${idx}"]`);
          }
        });
      });

      this.root.querySelectorAll<HTMLButtonElement>("[data-skill-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.skillIdx);
          const skill = filteredSkills[idx] ?? scopedSkills[idx];
          if (!skill) return;
          this.selectedSkillKey = getSkillKey(skill);
          if (this.isCoverViewport()) {
            this.render();
            this.openSkillDetail(skill);
          } else {
            this.render(`[data-skill-idx="${idx}"]`);
          }
        });
      });

      // Handoff links inside Definition detail pane
      const rosterIds = new Set(team.roster.map((r) => r.id));
      this.root.querySelectorAll<HTMLButtonElement>("[data-jump-role]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const targetId = btn.dataset.jumpRole;
          if (!targetId || !rosterIds.has(targetId)) return;
          this.activeTab = "roster";
          this.rosterFilter = "all";
          this.rosterSearch = "";
          this.selectedRoleId = targetId;
          this.render(`[data-select-role="${targetId}"]`);
        });
      });
    }

    // Tab 3: Routing & Guardrails interactions
    if (this.activeTab === "routing") {
      this.root.querySelectorAll<HTMLButtonElement>("[data-tip-toggle]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const key = btn.dataset.tipToggle;
          if (!key) return;
          if (this.expandedTips.has(key)) this.expandedTips.delete(key);
          else this.expandedTips.add(key);
          this.render(`[data-tip-toggle="${key}"]`);
        });
      });

      this.root.querySelector<HTMLSelectElement>("[data-mr-policy]")?.addEventListener("change", (ev) => {
        const policy = (ev.target as HTMLSelectElement).value as ModelRoutingPolicy;
        void this.mutateRouting(
          { workflow: { policy } },
          `Updated default routing policy to "${policy}".`,
          "[data-mr-policy]"
        );
      });

      this.root
        .querySelector<HTMLInputElement>("[data-mr-respect-host]")
        ?.addEventListener("change", (ev) => {
          const checked = (ev.target as HTMLInputElement).checked;
          const label = getRespectOrchestratorLabel(this.embedScope.lockedIde);
          void this.mutateRouting(
            { workflow: { respectBuiltInOrchestrators: checked } },
            checked ? `Enabled ${label}.` : `Disabled ${label}.`,
            "[data-mr-respect-host]"
          );
        });

      this.root
        .querySelectorAll<HTMLButtonElement>("[data-action='set-human-questions']")
        .forEach((btn) => {
          btn.addEventListener("click", () => {
            const mode = btn.dataset.mode as "studio-mcp" | "native-ide";
            if (!mode) return;
            void this.mutateRouting(
              { workflow: { humanQuestions: mode } },
              `Set human questions mode to "${mode === "studio-mcp" ? "Studio Direct (ask_human)" : "Native IDE"}".`,
              `[data-action='set-human-questions'][data-mode='${mode}']`
            );
          });
        });

      this.root
        .querySelector<HTMLInputElement>("[data-mr-sync-toggle]")
        ?.addEventListener("change", (ev) => {
          this.syncOnSave = (ev.target as HTMLInputElement).checked;
        });

      this.root.querySelector("[data-mr-adopt]")?.addEventListener("click", () => {
        void this.adoptGlobalCatalog(team);
      });
    }
  }
}
