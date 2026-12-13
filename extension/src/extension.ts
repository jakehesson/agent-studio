import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import {
  registerAskHumanTool,
  type LanguageModelToolApiLike,
} from "./askHumanTool";
import { registerTerminalPath, syncCliShims } from "./cliShim";
import { registerMcpProvider } from "./mcpProvider";
import { ModelSyncManager, type LanguageModelApiLike } from "./modelSync";
import {
  inspectLocalWorkspaceConfigured,
  ServerManager,
} from "./serverManager";
import { StatusBarManager } from "./statusBar";
import {
  formatUninstallPreviewMarkdown,
  parseCliJsonOutput,
  type UninstallPlanJson,
  type UninstallResultJson,
} from "./uninstallPreview";
import {
  appendLoopbackAuthFragment,
  handleFocusNativeChat,
  StudioPanel,
  StudioSidebarProvider,
  type StudioPanelOpenOptions,
  type StudioViewName,
} from "./webviewProvider";

let serverManager: ServerManager | undefined;

async function guardWorkspaceConfigured(
  manager: ServerManager,
  workspaceRoot: string,
): Promise<boolean> {
  const localStatus = inspectLocalWorkspaceConfigured(workspaceRoot);
  if (localStatus.configured) {
    return true;
  }
  const choice = await vscode.window.showWarningMessage(
    `Workspace '${manager.getWorkspaceLabel()}' is not yet set up for Agent Studio.`,
    "Onboard Workspace",
  );
  if (choice === "Onboard Workspace") {
    await vscode.commands.executeCommand("agentStudio.initWorkspace");
  }
  return false;
}

async function requireTrustedWorkspace(
  manager: ServerManager,
  actionLabel: string,
): Promise<boolean> {
  if (manager.isWorkspaceTrusted()) {
    return true;
  }
  const choice = await vscode.window.showWarningMessage(
    `Agent Studio cannot ${actionLabel} in an untrusted workspace.`,
    "Manage Workspace Trust",
  );
  if (choice === "Manage Workspace Trust") {
    await vscode.commands.executeCommand("workbench.trust.manage");
  }
  return false;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Agent Studio");
  context.subscriptions.push(output);

  const manager = new ServerManager(context.extensionPath, output, context.secrets);
  serverManager = manager;
  context.subscriptions.push(manager);

  const syncShimsIfTrusted = () => {
    if (!manager.isWorkspaceTrusted()) {
      output.appendLine("[cli-shim] Workspace is untrusted; skipping CLI shim sync.");
      return;
    }
    const shimResult = syncCliShims({
      sourceCliPath: manager.getStudioCliPath(),
      workspaceRoot: manager.getPrimaryWorkspaceRoot(),
    });
    if (!shimResult.ok) {
      output.appendLine(
        `[cli-shim] Warning: failed to sync CLI shims in ${shimResult.binDir}: ${shimResult.error ?? "unknown error"}`,
      );
    } else {
      registerTerminalPath(context.environmentVariableCollection, shimResult.binDir);
      if (shimResult.written.length > 0) {
        output.appendLine(
          `[cli-shim] Synced ${shimResult.written.length} CLI shim file(s) to ${shimResult.binDir}`,
        );
      }
    }
  };

  syncShimsIfTrusted();

  const sidebarProvider = new StudioSidebarProvider(manager);
  context.subscriptions.push(
    sidebarProvider,
    vscode.window.registerWebviewViewProvider(
      StudioSidebarProvider.viewType,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  const statusBar = new StatusBarManager(manager);
  context.subscriptions.push(statusBar);

  let mcpDisposable: vscode.Disposable | undefined;
  const ensureMcpRegisteredIfTrusted = () => {
    if (mcpDisposable || !manager.isWorkspaceTrusted()) {
      return;
    }
    mcpDisposable = registerMcpProvider(manager, output);
    context.subscriptions.push(mcpDisposable);
  };
  ensureMcpRegisteredIfTrusted();

  const lmApi = (
    vscode as unknown as {
      lm?: LanguageModelApiLike & LanguageModelToolApiLike;
    }
  ).lm;
  const modelSync = new ModelSyncManager(manager, output, lmApi);
  context.subscriptions.push(modelSync);

  const askHumanDisposable = registerAskHumanTool(manager, output, lmApi);
  context.subscriptions.push(askHumanDisposable);

  const openView = async (
    view: StudioViewName,
    opts?: string | StudioPanelOpenOptions,
  ): Promise<void> => {
    await StudioPanel.createOrShow(manager, view, opts);
    void sidebarProvider.refresh();
    void statusBar.poll();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("agentStudio.openStudio", (arg?: unknown) => {
      if (typeof arg === "string" && arg.trim()) {
        return openView("studio", { sessionId: arg.trim() });
      }
      if (arg && typeof arg === "object" && !Array.isArray(arg)) {
        const raw = arg as Record<string, unknown>;
        const sessionId =
          typeof raw.sessionId === "string" && raw.sessionId.trim()
            ? raw.sessionId.trim()
            : undefined;
        const openWaiting = raw.openWaiting === true ? true : undefined;
        return openView("studio", { sessionId, openWaiting });
      }
      return openView("studio");
    }),
    vscode.commands.registerCommand("agentStudio.openUsage", () =>
      openView("usage"),
    ),
    vscode.commands.registerCommand("agentStudio.openBoard", () =>
      openView("board"),
    ),
    vscode.commands.registerCommand("agentStudio.openTeam", () =>
      openView("team"),
    ),
    vscode.commands.registerCommand("agentStudio.openDoctor", () =>
      openView("doctor"),
    ),
    vscode.commands.registerCommand("agentStudio.openInBrowser", async () => {
      if (!(await requireTrustedWorkspace(manager, "start or open the Studio server in a browser"))) {
        return;
      }
      await manager.ensureRunning(true);
      const rawUrl = manager.buildViewUrl(manager.getBrowserBaseUrl(), "studio");
      const url = appendLoopbackAuthFragment(
        rawUrl,
        manager.getAuthToken(),
        manager.isWorkspaceTrusted(),
      );
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }),
    vscode.commands.registerCommand("agentStudio.focusNativeChat", async () => {
      const res = await handleFocusNativeChat(
        { requestId: `cmd-${Date.now()}` },
        {
          getCommands: async (filterInternal) =>
            await vscode.commands.getCommands(filterInternal),
          executeCommand: async (command, ...args) =>
            await vscode.commands.executeCommand(command, ...args),
        },
      );
      if (!res.ok) {
        void vscode.window.showWarningMessage(res.message);
      }
    }),
    vscode.commands.registerCommand("agentStudio.initWorkspace", async (arg?: unknown) => {
      if (!(await requireTrustedWorkspace(manager, "onboard or modify workspace configuration"))) {
        return false;
      }
      const workspaceRoot = manager.getPrimaryWorkspaceRoot();
      if (!workspaceRoot) {
        void vscode.window.showWarningMessage(
          "Open a workspace folder before onboarding with Agent Studio.",
        );
        return false;
      }

      const hostIde = manager.detectHostIde();
      const hostIdeName = manager.getHostIdeDisplayName();
      const workspaceLabel = manager.getWorkspaceLabel();
      const initOpts =
        arg && typeof arg === "object" && !Array.isArray(arg)
          ? (arg as { force?: boolean; repair?: boolean; confirmedOverwrite?: boolean })
          : undefined;
      const workspaceStatus = await manager.fetchWorkspaceStatus();
      const isManifestInvalid = workspaceStatus.state === "manifest_invalid";
      let useForce = initOpts?.force === true;

      if (isManifestInvalid && !initOpts?.repair) {
        const repairChoice = await vscode.window.showWarningMessage(
          `Workspace '${workspaceLabel}' has an invalid .agent-team/team.yaml manifest. Overwrite and repair it for ${hostIdeName}?`,
          { modal: true },
          "Repair Workspace",
        );
        if (repairChoice !== "Repair Workspace") {
          return false;
        }
        useForce = true;
      } else if (isManifestInvalid && initOpts?.repair) {
        useForce = true;
      } else if (
        useForce &&
        !initOpts?.confirmedOverwrite &&
        fs.existsSync(path.join(workspaceRoot, ".agent-team", "team.yaml"))
      ) {
        const overwriteChoice = await vscode.window.showWarningMessage(
          `Workspace '${workspaceLabel}' already has .agent-team/team.yaml. Overwrite existing Agent Studio configuration for ${hostIdeName}?`,
          { modal: true },
          "Overwrite",
        );
        if (overwriteChoice !== "Overwrite") {
          return false;
        }
      }

      output.show(true);
      let ok = false;
      try {
        const initArgs = [
          "init",
          "--project",
          workspaceRoot,
          "--ides",
          hostIde,
          "--non-interactive",
          ...(useForce ? ["--force"] : []),
        ];
        const res = await manager.runCli(initArgs, workspaceRoot);
        if (res.code === 0) {
          ok = true;
          manager.notifyWorkspaceChanged();
          void sidebarProvider.refresh();
          void statusBar.poll();
          const action = await vscode.window.showInformationMessage(
            `Agent Studio onboarded workspace '${workspaceLabel}' for ${hostIdeName}.`,
            "Open Setup & Doctor",
          );
          if (action === "Open Setup & Doctor") {
            await openView("doctor");
          }
        } else {
          void vscode.window.showErrorMessage(
            `Agent Studio init exited with code ${res.code}. See the Agent Studio output channel.`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Agent Studio init failed: ${msg}`);
      }
      void sidebarProvider.refresh();
      void statusBar.poll();
      return ok;
    }),
    vscode.commands.registerCommand("agentStudio.syncWorkspace", async () => {
      if (!(await requireTrustedWorkspace(manager, "sync IDE adapters"))) {
        return;
      }
      const workspaceRoot = manager.getPrimaryWorkspaceRoot();
      if (!workspaceRoot) {
        void vscode.window.showWarningMessage(
          "Open a workspace folder before syncing IDE adapters.",
        );
        return;
      }
      if (!(await guardWorkspaceConfigured(manager, workspaceRoot))) {
        return;
      }
      output.show(true);
      try {
        const res = await manager.runCli(
          ["sync", "--project", workspaceRoot],
          workspaceRoot,
        );
        if (res.code === 0) {
          void vscode.window.showInformationMessage(
            "Agent Studio synced IDE adapters successfully.",
          );
        } else {
          void vscode.window.showErrorMessage(
            `Agent Studio sync failed (exit ${res.code}). Check Output Channel.`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Agent Studio sync failed: ${msg}`);
      }
      void sidebarProvider.refresh();
      void statusBar.poll();
    }),
    vscode.commands.registerCommand("agentStudio.runDoctor", async () => {
      if (!(await requireTrustedWorkspace(manager, "run Doctor checks"))) {
        return;
      }
      const workspaceRoot = manager.getPrimaryWorkspaceRoot();
      if (!workspaceRoot) {
        void vscode.window.showWarningMessage(
          "Open a workspace folder before running Doctor.",
        );
        return;
      }
      if (!(await guardWorkspaceConfigured(manager, workspaceRoot))) {
        return;
      }
      output.show(true);
      try {
        const res = await manager.runCli(
          ["doctor", "--project", workspaceRoot],
          workspaceRoot,
        );
        if (res.code === 0) {
          const action = await vscode.window.showInformationMessage(
            "Agent Studio Doctor passed with zero drift.",
            "Open Doctor View",
          );
          if (action === "Open Doctor View") {
            await openView("doctor");
          }
        } else {
          const action = await vscode.window.showWarningMessage(
            "Agent Studio Doctor found configuration or drift issues.",
            "Open Doctor View",
          );
          if (action === "Open Doctor View") {
            await openView("doctor");
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Agent Studio doctor failed: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("agentStudio.uninstallWorkspace", async () => {
      if (!(await requireTrustedWorkspace(manager, "uninstall Agent Studio from this workspace"))) {
        return;
      }
      const workspaceRoot = manager.getPrimaryWorkspaceRoot();
      if (!workspaceRoot) {
        void vscode.window.showWarningMessage(
          "Open a workspace folder before uninstalling Agent Studio.",
        );
        return;
      }

      const workspaceLabel = manager.getWorkspaceLabel();
      const localStatus = inspectLocalWorkspaceConfigured(workspaceRoot);
      if (localStatus.state === "unconfigured" && !localStatus.hasAgentTeamDir) {
        void vscode.window.showInformationMessage(
          `Agent Studio is not configured in workspace '${workspaceLabel}'.`,
        );
        return;
      }

      let plan: UninstallPlanJson | null = null;
      try {
        const dryRunRes = await manager.runCli(
          ["uninstall", "--dry-run", "--json", "--project", workspaceRoot],
          workspaceRoot,
        );
        plan = parseCliJsonOutput<UninstallPlanJson>(dryRunRes.stdout);
        if (!plan) {
          output.show(true);
          void vscode.window.showErrorMessage(
            `Agent Studio uninstall preview failed (exit ${dryRunRes.code}). Check Output Channel.`,
          );
          return;
        }
        if (!plan.ok) {
          const msg =
            (plan as unknown as { message?: string }).message ??
            `Agent Studio is not configured in workspace '${workspaceLabel}'.`;
          void vscode.window.showInformationMessage(msg);
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(
          `Agent Studio uninstall preview failed: ${msg}`,
        );
        return;
      }

      const previewMarkdown = formatUninstallPreviewMarkdown(plan, {
        workspaceLabel,
        workspaceRoot,
        hostIdeName: manager.getHostIdeDisplayName(),
      });
      const previewDoc = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: previewMarkdown,
      });
      await vscode.window.showTextDocument(previewDoc, {
        viewColumn: vscode.ViewColumn.One,
        preview: true,
        preserveFocus: false,
      });

      const unmergeRestoreCount =
        plan.summary.unmergeCount + plan.summary.restoreCount;
      const confirmChoice = await vscode.window.showWarningMessage(
        `Uninstall Agent Studio from '${workspaceLabel}'?`,
        {
          modal: true,
          detail: [
            `Delete: ${plan.summary.deleteCount} file(s)`,
            `Unmerge / Restore: ${unmergeRestoreCount} file(s)`,
            `Unregister: ${plan.summary.unregisterCount} project entry`,
            `Preserve Untouched: ${plan.summary.preserveCount} pre-existing artifact(s)`,
            ...(plan.summary.manualReviewCount > 0
              ? [`Manual Review: ${plan.summary.manualReviewCount} item(s)`]
              : []),
            "",
            'Review the "Agent Studio Uninstall Preview" tab before confirming.',
          ].join("\n"),
        },
        "Confirm Uninstall",
      );
      if (confirmChoice !== "Confirm Uninstall") {
        return;
      }

      output.show(true);
      try {
        const execRes = await manager.runCli(
          ["uninstall", "--yes", "--json", "--project", workspaceRoot],
          workspaceRoot,
        );
        const result = parseCliJsonOutput<UninstallResultJson>(execRes.stdout);
        manager.notifyWorkspaceChanged();
        void sidebarProvider.refresh();
        void statusBar.poll();
        void StudioPanel.currentPanel?.refresh();

        if (execRes.code !== 0 || !result || !result.ok) {
          void vscode.window.showErrorMessage(
            `Agent Studio uninstall failed (exit ${execRes.code}). Check the Agent Studio Output Channel.`,
          );
          return;
        }

        const deletedCount = result.deleted.length;
        const unmergedCount = result.unmerged.length + result.restored.length;
        const preservedCount = result.preserved.length;
        if (result.failed.length > 0) {
          void vscode.window.showWarningMessage(
            `Agent Studio uninstalled with ${result.failed.length} failed item(s): ${deletedCount} deleted, ${unmergedCount} unmerged/restored, ${preservedCount} preserved untouched.`,
          );
        } else {
          void vscode.window.showInformationMessage(
            `Agent Studio uninstalled from '${workspaceLabel}': ${deletedCount} deleted, ${unmergedCount} unmerged/restored, ${preservedCount} preserved untouched.`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(
          `Agent Studio uninstall failed: ${msg}`,
        );
      }
    }),
    vscode.commands.registerCommand("agentStudio.restartServer", async () => {
      if (!(await requireTrustedWorkspace(manager, "start or restart the Studio server"))) {
        return;
      }
      const status = await manager.restart();
      void sidebarProvider.refresh();
      void statusBar.poll();
      void StudioPanel.currentPanel?.pushLiveAuthToken();
      if (status.online) {
        void vscode.window.showInformationMessage(
          `Agent Studio server ready (${status.mode}) at ${status.localBaseUrl}`,
        );
      } else {
        void vscode.window.showErrorMessage(
          "Agent Studio server failed to start. Check the Agent Studio Output Channel.",
        );
      }
    }),
    vscode.commands.registerCommand("agentStudio.refreshModelIndex", async () => {
      if (!(await requireTrustedWorkspace(manager, "refresh the Model Index"))) {
        return;
      }
      const result = await modelSync.syncNow({
        reason: "manual",
        allowCliFallback: true,
      });
      if (result.ok && !result.skipped) {
        void vscode.window.showInformationMessage(
          `Agent Studio refreshed ${result.count} live ${manager.getHostIdeDisplayName()} model(s) into global Model Index (${result.transport ?? "http"}).`,
        );
      } else if (result.skipped) {
        void vscode.window.showInformationMessage(
          `Agent Studio: live Language Model API (${result.reason ?? "unavailable"}) did not expose models on ${manager.getHostIdeDisplayName()}; using built-in/workspace Model Index.`,
        );
      } else {
        void vscode.window.showWarningMessage(
          `Agent Studio could not refresh live Model Index: ${result.reason ?? "unknown error"}`,
        );
      }
    }),
    vscode.commands.registerCommand("agentStudio.setExternalToken", async () => {
      const entered = await vscode.window.showInputBox({
        prompt: "Enter the Studio access token for agentStudio.externalUrl (leave empty to clear)",
        password: true,
        ignoreFocusOut: true,
      });
      if (entered === undefined) {
        return;
      }
      const trimmed = entered.trim();
      await manager.setExternalAuthToken(trimmed || undefined);
      if (trimmed) {
        void vscode.window.showInformationMessage(
          "Agent Studio external access token saved to SecretStorage.",
        );
        if (manager.isWorkspaceTrusted()) {
          await manager.ensureRunning(false);
          void sidebarProvider.refresh();
          void statusBar.poll();
          void StudioPanel.currentPanel?.pushLiveAuthToken();
        }
      } else {
        void vscode.window.showInformationMessage(
          "Agent Studio external access token cleared.",
        );
        if (manager.isWorkspaceTrusted()) {
          void StudioPanel.currentPanel?.pushLiveAuthToken();
        }
      }
    }),
    vscode.commands.registerCommand("agentStudio.copyAccessToken", async () => {
      if (!(await requireTrustedWorkspace(manager, "copy the Studio access token"))) {
        return;
      }
      let token = manager.getAuthToken();
      if (!token) {
        await manager.ensureRunning(false);
        token = manager.getAuthToken();
      }
      if (!token) {
        void vscode.window.showWarningMessage(
          "Agent Studio access token is not available (server offline or no token configured).",
        );
        return;
      }
      await vscode.env.clipboard.writeText(token);
      void vscode.window.showInformationMessage(
        "Agent Studio access token copied to clipboard.",
      );
    }),
  );

  if (typeof vscode.workspace.onDidGrantWorkspaceTrust === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        output.appendLine(
          "[trust] Workspace trust granted; activating CLI shims, MCP provider, and Studio server.",
        );
        syncShimsIfTrusted();
        ensureMcpRegisteredIfTrusted();
        manager.notifyWorkspaceChanged();
        void manager.ensureRunning(false).then(() => {
          void sidebarProvider.refresh();
          void statusBar.poll();
          void modelSync.syncNow({ reason: "startup" });
        });
      }),
    );
  }

  // Non-blocking startup probe / auto-start (only in trusted workspaces)
  if (manager.isWorkspaceTrusted()) {
    void manager.ensureRunning(false).then(() => {
      void sidebarProvider.refresh();
      void statusBar.poll();
      void modelSync.syncNow({ reason: "startup" });
    });
  } else {
    output.appendLine(
      "[trust] Workspace is currently untrusted; server auto-start, MCP auto-registration, and CLI shim sync are disabled until trusted.",
    );
  }
}

export function deactivate(): void {
  serverManager?.dispose();
  serverManager = undefined;
}
