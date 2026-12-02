import {
  fetchWorkspaceStatus,
  initWorkspace,
  normalizeWorkspaceSetupStatus,
} from "../api.js";
import type {
  EmbedScope,
  HostIde,
  WorkspaceSetupStatus,
} from "../types.js";
import { copyTextSafe, escHtml, getIdeMeta } from "../utils.js";

const ALL_HOST_IDES: HostIde[] = ["antigravity", "claude-code", "copilot-vscode"];

export interface WorkspaceOnboardingCardOptions {
  status: WorkspaceSetupStatus;
  embedScope: EmbedScope;
  contextLabel?: string;
  onSetupComplete?: (nextStatus: WorkspaceSetupStatus) => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
  onDismissBanner?: () => void;
  onOpenSetupDetails?: () => void;
}

function getTargetIdes(
  status: WorkspaceSetupStatus,
  embedScope: EmbedScope,
  selectedIdes?: Set<HostIde>
): HostIde[] {
  if (embedScope.embedMode && embedScope.lockedIde) {
    return [embedScope.lockedIde];
  }
  if (selectedIdes && selectedIdes.size > 0) {
    return ALL_HOST_IDES.filter((ide) => selectedIdes.has(ide));
  }
  if (status.recommendedIdes.length > 0) {
    return status.recommendedIdes;
  }
  if (status.targets.length > 0) {
    return status.targets;
  }
  return [...ALL_HOST_IDES];
}

export function buildInitCliCommand(
  status: WorkspaceSetupStatus,
  embedScope: EmbedScope,
  selectedIdes: HostIde[]
): string {
  const effectiveWs =
    (embedScope.lockedWorkspace || status.workspaceRoot || "").trim();
  const ideList =
    embedScope.embedMode && embedScope.lockedIde
      ? [embedScope.lockedIde]
      : selectedIdes;
  const parts = ["npx agent-studio init"];
  if (
    ideList.length > 0 &&
    (ideList.length < ALL_HOST_IDES.length || Boolean(embedScope.lockedIde))
  ) {
    parts.push(`--ides ${ideList.join(",")}`);
  }
  if (status.state === "manifest_invalid") {
    parts.push("--force");
  }
  if (effectiveWs && !embedScope.embedMode) {
    parts.push(`--project "${effectiveWs}"`);
  }
  return parts.join(" ");
}

function getPreviewArtifacts(
  status: WorkspaceSetupStatus,
  ides: HostIde[],
  embedScope: EmbedScope
): Array<{ path: string; note: string }> {
  const items: Array<{ path: string; note: string }> = [
    {
      path: ".agent-team/team.yaml",
      note:
        status.state === "manifest_invalid"
          ? "Repairs canonical team manifest & workflow rules"
          : "Canonical team roster, workflow stages & checkpoints",
    },
    {
      path: ".agent-team/agents/*.md & skills/*",
      note: "Role prompts and portable team skills",
    },
    {
      path: status.boardPath || "pipeline/board.json",
      note: status.hasBoardFile
        ? "Existing Agile Board preserved untouched"
        : "Initialized Agile Board for sprint & QA gate tracking",
    },
  ];

  const scopedIdes =
    embedScope.embedMode && embedScope.lockedIde
      ? [embedScope.lockedIde]
      : ides;

  if (scopedIdes.includes("antigravity")) {
    items.push({
      path: ".agents/plugins/<project>-team/",
      note: "Antigravity plugin, MCP config, rules & agent prompts",
    });
  }
  if (scopedIdes.includes("claude-code")) {
    items.push({
      path: ".claude/ & .mcp.json",
      note: "Claude Code agents, skills, PreToolUse hooks & MCP merge",
    });
  }
  if (scopedIdes.includes("copilot-vscode")) {
    items.push({
      path: ".github/ & .mcp.json",
      note: "VS Code Copilot agents, skills, hooks & MCP merge",
    });
  }
  return items;
}

function stateBadgeMeta(state: WorkspaceSetupStatus["state"]): {
  label: string;
  cls: string;
  heading: string;
  summary: string;
} {
  if (state === "manifest_invalid") {
    return {
      label: "MANIFEST INVALID",
      cls: "cp-failed",
      heading: "Team Manifest Needs Repair",
      summary:
        "Found .agent-team/team.yaml, but it could not be parsed cleanly. Fix the YAML syntax or re-initialize the workspace.",
    };
  }
  if (state === "board_only") {
    return {
      label: "BOARD ONLY",
      cls: "cp-running",
      heading: "Agile Board Found — Team Setup Incomplete",
      summary:
        "An Agile Board exists in this workspace, but .agent-team/team.yaml is missing. Setting up Agent Studio will preserve your existing board.",
    };
  }
  return {
    label: "UNCONFIGURED",
    cls: "cp-running",
    heading: "Workspace Not Set Up for Agent Studio",
    summary:
      "Initialize .agent-team/ and native IDE adapters in this workspace to unlock the Agile Board, Agent Team routing, and telemetry diagnostics.",
  };
}

function requestExtensionWorkspaceInit(
  workspace: string | undefined,
  ides: HostIde[],
  force: boolean
): Promise<{
  ok: boolean;
  status?: WorkspaceSetupStatus;
  message?: string;
  timedOut?: boolean;
}> {
  const requestId = `init-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timer);
    };
    const settle = (res: {
      ok: boolean;
      status?: WorkspaceSetupStatus;
      message?: string;
      timedOut?: boolean;
    }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onMessage = (event: MessageEvent) => {
      if (window.parent === window || event.source !== window.parent) return;
      const data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const rec = data as Record<string, unknown>;
      if (rec.type !== "agentStudio:initWorkspaceResult") return;
      const recId = typeof rec.requestId === "string" ? rec.requestId : "";
      if (recId && recId !== requestId) return;
      const nextStatus = normalizeWorkspaceSetupStatus(rec.status);
      const msg =
        typeof rec.message === "string" && rec.message.trim()
          ? rec.message.trim()
          : typeof rec.error === "string" && rec.error.trim()
            ? rec.error.trim()
            : undefined;
      settle({
        ok: Boolean(rec.ok),
        status: nextStatus,
        message: msg,
      });
    };
    const timer = window.setTimeout(() => {
      settle({
        ok: false,
        timedOut: true,
        message:
          "Timed out waiting for IDE extension setup result. Run the CLI command above or retry.",
      });
    }, 30000);

    window.addEventListener("message", onMessage);
    window.parent.postMessage(
      {
        type: "agentStudio:initWorkspace",
        requestId,
        workspace,
        ides,
        force,
      },
      "*"
    );
  });
}

async function runSetupAction(
  opts: WorkspaceOnboardingCardOptions,
  ides: HostIde[],
  setFeedback: (msg: { kind: "ok" | "err" | "info"; text: string } | null) => void,
  setBusy: (busy: boolean) => void
): Promise<void> {
  const effectiveWs =
    (opts.embedScope.lockedWorkspace || opts.status.workspaceRoot || "").trim() ||
    undefined;
  const force = opts.status.state === "manifest_invalid";

  setBusy(true);
  setFeedback({ kind: "info", text: "Initializing Agent Studio in workspace…" });
  try {
    const res = await initWorkspace({
      workspace: effectiveWs,
      ides,
      force: force ? true : undefined,
    });
    if (
      opts.embedScope.embedMode &&
      typeof window !== "undefined" &&
      window.parent !== window
    ) {
      window.parent.postMessage(
        {
          type: "agentStudio:workspaceChanged",
          workspace: effectiveWs,
          status: res.status,
        },
        "*"
      );
    }
    setFeedback({ kind: "ok", text: "Workspace initialized! Refreshing view…" });
    await opts.onSetupComplete?.(res.status);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const looksLikeNetwork =
      err instanceof TypeError ||
      /failed to fetch|networkerror|load failed/i.test(errMsg);
    if (
      looksLikeNetwork &&
      opts.embedScope.embedMode &&
      typeof window !== "undefined" &&
      window.parent !== window
    ) {
      setFeedback({
        kind: "info",
        text: "Requested workspace initialization via IDE extension…",
      });
      const bridgeRes = await requestExtensionWorkspaceInit(effectiveWs, ides, force);
      if (bridgeRes.ok) {
        let nextStatus = bridgeRes.status;
        if (!nextStatus) {
          try {
            nextStatus = await fetchWorkspaceStatus({ workspace: effectiveWs });
          } catch {
            nextStatus = {
              ...opts.status,
              state: "configured",
              configured: true,
              boardAvailable: true,
              hasAgentTeamDir: true,
              hasTeamYaml: true,
              teamYamlValid: true,
              hasBoardFile: true,
              targets: ides,
            };
          }
        }
        setFeedback({
          kind: "ok",
          text: bridgeRes.message || "Workspace initialized! Refreshing view…",
        });
        await opts.onSetupComplete?.(nextStatus);
      } else {
        setFeedback({
          kind: "err",
          text:
            bridgeRes.message ||
            "Workspace initialization failed in IDE extension.",
        });
      }
    } else {
      setFeedback({ kind: "err", text: errMsg });
    }
  } finally {
    setBusy(false);
  }
}

/**
 * Renders and binds the full three-tier responsive onboarding card into `container`.
 */
export function mountWorkspaceOnboardingCard(
  container: HTMLElement,
  opts: WorkspaceOnboardingCardOptions
): void {
  const { status, embedScope } = opts;
  const initialIdes = getTargetIdes(status, embedScope);
  const selectedIdes = new Set<HostIde>(initialIdes);
  const meta = stateBadgeMeta(status.state);
  const effectiveWorkspace =
    (embedScope.lockedWorkspace || status.workspaceRoot || "").trim();
  const isMcpApp = Boolean(embedScope.mcpAppMode);
  const isLockedIde = Boolean(embedScope.embedMode && embedScope.lockedIde);
  const lockedMeta = embedScope.lockedIde ? getIdeMeta(embedScope.lockedIde) : null;

  let busy = false;
  let feedback: { kind: "ok" | "err" | "info"; text: string } | null = null;

  const paint = (restoreFocusSelector?: string): void => {
    const activeIdes = getTargetIdes(status, embedScope, selectedIdes);
    const cliCmd = buildInitCliCommand(status, embedScope, activeIdes);
    const artifacts = getPreviewArtifacts(status, activeIdes, embedScope);
    const actionLabel =
      status.state === "manifest_invalid"
        ? "Repair & Set Up Workspace"
        : "Set Up Workspace";

    container.innerHTML = `
      <div class="woc-wrap">
        <section class="card workspace-onboarding-card" aria-labelledby="wocHeading">
          <div class="woc-head">
            <div class="woc-title-group">
              <span class="cp-badge ${meta.cls}">${escHtml(meta.label)}</span>
              <h2 id="wocHeading">${escHtml(meta.heading)}</h2>
            </div>
            ${
              opts.contextLabel
                ? `<span class="pill dispatch">${escHtml(opts.contextLabel)}</span>`
                : ""
            }
          </div>

          <div class="woc-grid">
            <div class="woc-col-primary">
              <p class="woc-summary">${escHtml(status.friendlyMessage || meta.summary)}</p>

              ${
                effectiveWorkspace
                  ? `<div class="woc-path-row">
                      <span class="woc-label">Workspace</span>
                      <code class="woc-path">${escHtml(effectiveWorkspace)}</code>
                    </div>`
                  : ""
              }

              ${
                status.state === "manifest_invalid" && status.teamYamlError
                  ? `<div class="woc-error-detail" role="alert">
                      <strong>YAML Parse Error</strong>
                      <pre class="woc-error-pre" role="region" tabindex="0" aria-label="Manifest parse error">${escHtml(status.teamYamlError)}</pre>
                    </div>`
                  : ""
              }

              ${
                isLockedIde && lockedMeta
                  ? `<div class="woc-scoped-ide">
                      <span class="woc-label">Host IDE</span>
                      <span class="ide-chip" style="color:${lockedMeta.color};border-color:${lockedMeta.border};background:${lockedMeta.bg}">${escHtml(lockedMeta.label)}</span>
                    </div>`
                  : `<fieldset class="woc-ide-fieldset">
                      <legend class="woc-label">Target IDEs to Configure</legend>
                      <div class="woc-ide-selector">
                        ${ALL_HOST_IDES.map((ide) => {
                          const m = getIdeMeta(ide);
                          const checked = selectedIdes.has(ide);
                          return `
                            <label class="woc-ide-toggle ${checked ? "is-selected" : ""}">
                              <input
                                type="checkbox"
                                value="${escHtml(ide)}"
                                data-woc-ide="${escHtml(ide)}"
                                ${checked ? "checked" : ""}
                                ${busy || isMcpApp ? "disabled" : ""}
                              />
                              <span>${escHtml(m.label)}</span>
                            </label>
                          `;
                        }).join("")}
                      </div>
                    </fieldset>`
              }

              <div class="woc-cli-box">
                <div class="woc-cli-head">
                  <span class="woc-label">${isMcpApp ? "Terminal Setup Command" : "CLI Equivalent"}</span>
                  <button
                    type="button"
                    class="guide-copy-btn"
                    data-woc-copy
                    aria-label="Copy setup command"
                  >Copy CLI</button>
                </div>
                <div class="code-scroll woc-cli-scroll" role="region" tabindex="0" aria-label="Setup command">
                  <code>${escHtml(cliCmd)}</code>
                </div>
              </div>

              ${
                isMcpApp
                  ? `<div class="woc-mcp-note" role="note">
                      <strong>MCP App Guidance:</strong> Ask the <code>team-setup</code> agent in chat to onboard this workspace, or copy and run the CLI command above in your terminal.
                    </div>`
                  : ""
              }

              ${
                feedback
                  ? `<div class="woc-feedback is-${escHtml(feedback.kind)}" role="${feedback.kind === "err" ? "alert" : "status"}">${escHtml(feedback.text)}</div>`
                  : ""
              }

              <div class="woc-actions">
                ${
                  !isMcpApp
                    ? `<button
                        type="button"
                        class="btn-primary woc-primary-btn"
                        data-woc-init
                        ${busy ? "disabled" : ""}
                      >${busy ? "Setting Up…" : `✦ ${actionLabel}`}</button>`
                    : ""
                }
                ${
                  opts.onRetry
                    ? `<button
                        type="button"
                        class="btn-secondary"
                        data-woc-retry
                        ${busy ? "disabled" : ""}
                      >↻ Re-check Status</button>`
                    : ""
                }
              </div>
            </div>

            <div class="woc-col-preview">
              <h3 class="woc-preview-title">What Will Be Created &amp; Guardrails</h3>
              <ul class="woc-artifact-list">
                ${artifacts
                  .map(
                    (a) => `
                      <li class="woc-artifact-item">
                        <code>${escHtml(a.path)}</code>
                        <span class="muted">${escHtml(a.note)}</span>
                      </li>
                    `
                  )
                  .join("")}
              </ul>
              <div class="woc-guardrail-note">
                <strong>Safe Merge Guarantee:</strong> Existing <code>AGENTS.md</code>, custom prompts/skills, and existing <code>.mcp.json</code> / hook entries are preserved untouched.
              </div>
            </div>
          </div>
        </section>
      </div>
    `;

    container.querySelectorAll<HTMLInputElement>("[data-woc-ide]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const ide = cb.dataset.wocIde as HostIde | undefined;
        if (!ide) return;
        if (cb.checked) {
          selectedIdes.add(ide);
        } else if (selectedIdes.size > 1) {
          selectedIdes.delete(ide);
        } else {
          cb.checked = true;
          return;
        }
        paint(`[data-woc-ide="${ide}"]`);
      });
    });

    const copyBtn = container.querySelector<HTMLButtonElement>("[data-woc-copy]");
    copyBtn?.addEventListener("click", async () => {
      const ok = await copyTextSafe(cliCmd);
      copyBtn.textContent = ok ? "Copied ✓" : "Copy failed";
      copyBtn.classList.toggle("copied", ok);
      window.setTimeout(() => {
        copyBtn.textContent = "Copy CLI";
        copyBtn.classList.remove("copied");
      }, 1600);
    });

    container.querySelector<HTMLButtonElement>("[data-woc-init]")?.addEventListener("click", () => {
      if (busy) return;
      void runSetupAction(
        opts,
        activeIdes,
        (nextFb) => {
          feedback = nextFb;
          paint();
        },
        (nextBusy) => {
          busy = nextBusy;
          paint();
        }
      );
    });

    container.querySelector<HTMLButtonElement>("[data-woc-retry]")?.addEventListener("click", () => {
      void opts.onRetry?.();
    });

    if (restoreFocusSelector) {
      container
        .querySelector<HTMLElement>(restoreFocusSelector)
        ?.focus({ preventScroll: true });
    }
  };

  paint();
}

/**
 * Renders and binds a compact dismissible contextual onboarding banner (used in LiveStudioView).
 */
export function mountWorkspaceOnboardingBanner(
  container: HTMLElement,
  opts: WorkspaceOnboardingCardOptions
): void {
  const { status, embedScope } = opts;
  const activeIdes = getTargetIdes(status, embedScope);
  const cliCmd = buildInitCliCommand(status, embedScope, activeIdes);
  const isMcpApp = Boolean(embedScope.mcpAppMode);
  const meta = stateBadgeMeta(status.state);

  let busy = false;
  let feedback: { kind: "ok" | "err" | "info"; text: string } | null = null;

  const paint = (): void => {
    container.innerHTML = `
      <div class="workspace-onboarding-banner" role="region" aria-label="Workspace setup notice">
        <div class="wob-copy">
          <div class="wob-title-row">
            <span class="cp-badge ${meta.cls}">${escHtml(meta.label)}</span>
            <strong>${escHtml(meta.heading)}</strong>
          </div>
          <p class="wob-desc">
            ${escHtml(status.friendlyMessage || meta.summary)}
            ${
              isMcpApp
                ? ` Run <code>${escHtml(cliCmd)}</code> or ask <code>team-setup</code>.`
                : ""
            }
          </p>
          ${
            feedback
              ? `<div class="wob-feedback is-${escHtml(feedback.kind)}" role="${feedback.kind === "err" ? "alert" : "status"}">${escHtml(feedback.text)}</div>`
              : ""
          }
        </div>
        <div class="wob-actions">
          ${
            !isMcpApp
              ? `<button type="button" class="btn-primary-sm" data-wob-init ${busy ? "disabled" : ""}>${
                  busy ? "Setting Up…" : "✦ Set Up Workspace"
                }</button>`
              : `<button type="button" class="btn-secondary btn-sm" data-wob-copy>Copy CLI</button>`
          }
          ${
            opts.onOpenSetupDetails
              ? `<button type="button" class="btn-secondary btn-sm" data-wob-details>Setup Details</button>`
              : ""
          }
          ${
            opts.onDismissBanner
              ? `<button type="button" class="btn-ghost-sm" data-wob-dismiss aria-label="Dismiss workspace setup banner">Dismiss</button>`
              : ""
          }
        </div>
      </div>
    `;

    container.querySelector("[data-wob-init]")?.addEventListener("click", () => {
      if (busy) return;
      void runSetupAction(
        opts,
        activeIdes,
        (nextFb) => {
          feedback = nextFb;
          paint();
        },
        (nextBusy) => {
          busy = nextBusy;
          paint();
        }
      );
    });

    const copyBtn = container.querySelector<HTMLButtonElement>("[data-wob-copy]");
    copyBtn?.addEventListener("click", async () => {
      const ok = await copyTextSafe(cliCmd);
      copyBtn.textContent = ok ? "Copied ✓" : "Copy failed";
      window.setTimeout(() => {
        copyBtn.textContent = "Copy CLI";
      }, 1500);
    });

    container.querySelector("[data-wob-details]")?.addEventListener("click", () => {
      opts.onOpenSetupDetails?.();
    });

    container.querySelector("[data-wob-dismiss]")?.addEventListener("click", () => {
      opts.onDismissBanner?.();
    });
  };

  paint();
}
