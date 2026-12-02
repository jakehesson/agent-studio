import * as vscode from "vscode";
import {
  buildScopedBoardQueryString,
  isSessionWaitingForHuman,
} from "./scoping";
import type { ServerManager } from "./serverManager";

export interface StatusBarSessionItem {
  sessionId: string;
  title?: string;
  status?: string;
  ide?: string;
  waitingOn?: string | null;
  pendingQuestionCount?: number;
  waitingSummary?: string;
}

interface SessionsApiResponse {
  sessions?: StatusBarSessionItem[];
}

interface BoardApiResponse {
  board?: {
    active_sprint?: string;
    items?: Array<{ type?: string; state?: string }>;
  };
}

function sanitizeInlineMarkdown(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
}

export interface StatusBarPresentation {
  text: string;
  isWarning: boolean;
  tooltipLines: string[];
  waitingCount: number;
  activeCount: number;
}

export function buildStatusBarPresentation(input: {
  sessions: StatusBarSessionItem[];
  openItemsCount: number;
  openBugsCount: number;
  sprint: string;
  hostIdeName: string;
  workspaceLabel: string;
  mode: string;
  port: number;
}): StatusBarPresentation {
  const {
    sessions,
    openItemsCount,
    openBugsCount,
    sprint,
    hostIdeName,
    workspaceLabel,
    mode,
    port,
  } = input;

  const waitingSessions = sessions.filter(isSessionWaitingForHuman);
  const waitingCount = waitingSessions.length;
  const active = sessions.filter(
    (s) =>
      ["THINKING", "WORKING", "WAITING", "BLOCKED"].includes(
        (s.status ?? "").toUpperCase(),
      ) || isSessionWaitingForHuman(s),
  );

  let text: string;
  if (waitingCount > 0) {
    text =
      active.length > 0
        ? `$(question) ${waitingCount} waiting · ${active.length} active`
        : `$(question) ${waitingCount} waiting · :${port}`;
  } else if (active.length > 0) {
    text = `$(pulse) Agent Studio: ${active.length} active`;
  } else {
    text = `$(radio-tower) Agent Studio :${port}`;
  }

  const waitingLines =
    waitingCount > 0
      ? [
          `- Waiting for input: **${waitingCount}**`,
          ...waitingSessions.slice(0, 5).map((s) => {
            const label = sanitizeInlineMarkdown(
              s.title || s.sessionId.slice(0, 8),
            );
            const summary =
              typeof s.waitingSummary === "string" && s.waitingSummary.trim()
                ? ` — ${sanitizeInlineMarkdown(s.waitingSummary)}`
                : "";
            return `  - \`${label}\`${summary}`;
          }),
          ...(waitingCount > 5 ? [`  - _…and ${waitingCount - 5} more_`] : []),
        ]
      : [];

  const tooltipLines = [
    `**Agent Studio** (\`${hostIdeName}\` · \`${workspaceLabel}\` · \`${mode}\` on \`:${port}\`)`,
    "",
    ...waitingLines,
    `- Active sessions: **${active.length}** (${sessions.length} in this IDE & workspace)`,
    `- Sprint \`${sprint}\`: **${openItemsCount}** open item(s), **${openBugsCount}** open bug(s)`,
    "",
    `_Click to open Agent Studio_`,
  ];

  return {
    text,
    isWarning: waitingCount > 0,
    tooltipLines,
    waitingCount,
    activeCount: active.length,
  };
}

export function buildUnconfiguredStatusBarPresentation(input: {
  hostIdeName: string;
  workspaceLabel: string;
  hasWorkspace?: boolean;
}): StatusBarPresentation {
  const { hostIdeName, workspaceLabel, hasWorkspace = workspaceLabel !== "No workspace" } = input;
  const detailLine = hasWorkspace
    ? `Workspace ${workspaceLabel} is not yet set up for Agent Studio. Click to onboard or open Studio.`
    : "No workspace folder is currently open. Open a folder to set up Agent Studio.";
  return {
    text: "$(sparkle) Agent Studio (Setup)",
    isWarning: false,
    tooltipLines: [
      `**Agent Studio** (\`${hostIdeName}\` · \`${workspaceLabel}\`)`,
      "",
      detailLine,
    ],
    waitingCount: 0,
    activeCount: 0,
  };
}

export interface WaitingAlertItem {
  key: string;
  sessionId: string;
  waitingOn: string;
  message: string;
}

export function buildWaitingAlertKey(session: StatusBarSessionItem): string {
  const waitingOn = (session.waitingOn ?? "waiting").trim().toLowerCase();
  const summary = (session.waitingSummary ?? "").trim().slice(0, 120);
  return `${session.sessionId}::${waitingOn}::${summary}`;
}

/**
 * Computes deduplicated pending-input/approval alerts for newly waiting sessions
 * and prunes previously notified keys whose sessions are no longer waiting so
 * subsequent approvals in the same session alert again cleanly.
 */
export function collectNewWaitingAlerts(
  sessions: StatusBarSessionItem[],
  seenKeys: Set<string>,
): WaitingAlertItem[] {
  const waitingSessions = sessions.filter(isSessionWaitingForHuman);
  const activeKeys = new Set<string>();
  const fresh: WaitingAlertItem[] = [];

  for (const s of waitingSessions) {
    const key = buildWaitingAlertKey(s);
    activeKeys.add(key);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const sessionLabel = sanitizeInlineMarkdown(
      s.title || s.sessionId.slice(0, 8),
    );
    const summary =
      typeof s.waitingSummary === "string" && s.waitingSummary.trim()
        ? sanitizeInlineMarkdown(s.waitingSummary)
        : "";
    const isApproval = (s.waitingOn ?? "").toLowerCase() === "tool_approval";
    const headline = isApproval
      ? `Agent Studio: "${sessionLabel}" has a pending approval in native Chat`
      : `Agent Studio: "${sessionLabel}" is waiting for your input`;
    const message = summary ? `${headline} — ${summary}` : headline;

    fresh.push({
      key,
      sessionId: s.sessionId,
      waitingOn: s.waitingOn ?? "user",
      message,
    });
  }

  for (const prevKey of [...seenKeys]) {
    if (!activeKeys.has(prevKey)) {
      seenKeys.delete(prevKey);
    }
  }

  return fresh;
}

export class StatusBarManager implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private pollTimer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly notifiedWaitingKeys = new Set<string>();

  constructor(private readonly serverManager: ServerManager) {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100,
    );
    this.item.command = "agentStudio.openStudio";
    this.item.text = "$(radio-tower) Agent Studio";
    this.item.tooltip = "Open Agent Studio";
    this.item.show();

    this.disposables.push(
      this.serverManager.onStatusChanged(() => {
        void this.poll();
      }),
    );
    if (this.serverManager.onWorkspaceChanged) {
      this.disposables.push(
        this.serverManager.onWorkspaceChanged(() => {
          void this.poll();
        }),
      );
    }

    this.pollTimer = setInterval(() => {
      void this.poll();
    }, 8000);
    void this.poll();
  }

  public async poll(): Promise<void> {
    const status = this.serverManager.getStatus();
    const healthy = await this.serverManager.checkHealth(
      status.online ? status.localBaseUrl : this.serverManager.getLocalBaseUrl(),
      1200,
    );

    if (!healthy && !status.online) {
      this.item.text = "$(warning) Agent Studio (offline)";
      this.item.backgroundColor = undefined;
      this.item.tooltip = new vscode.MarkdownString(
        `**Agent Studio** is offline on port \`${status.port}\`.\n\nClick to start and open the Studio.`,
      );
      return;
    }

    const projectId = this.serverManager.detectWorkspaceProjectId();
    const hostIdeName = this.serverManager.getHostIdeDisplayName();
    const workspaceLabel = this.serverManager.getWorkspaceLabel();
    const workspaceRoot = this.serverManager.getNormalizedWorkspaceRoot?.();
    const workspaceStatus = this.serverManager.fetchWorkspaceStatus
      ? await this.serverManager.fetchWorkspaceStatus()
      : undefined;

    const isConfigured = workspaceStatus
      ? workspaceStatus.configured
      : Boolean(projectId);
    const isBoardAvailable = workspaceStatus
      ? workspaceStatus.boardAvailable
      : Boolean(projectId);

    if (!isConfigured) {
      const hasWorkspace = workspaceStatus
        ? Boolean(workspaceStatus.workspaceRoot)
        : workspaceLabel !== "No workspace";
      const setupPresentation = buildUnconfiguredStatusBarPresentation({
        hostIdeName,
        workspaceLabel,
        hasWorkspace,
      });
      this.item.text = setupPresentation.text;
      this.item.backgroundColor = undefined;
      this.item.tooltip = new vscode.MarkdownString(
        setupPresentation.tooltipLines.join("\n"),
      );
      return;
    }

    const effectiveProjectId =
      projectId ?? workspaceStatus?.projectId ?? undefined;
    const boardQuery = isBoardAvailable
      ? (this.serverManager.buildScopedBoardQuery?.(effectiveProjectId) ??
        buildScopedBoardQueryString({
          projectId: effectiveProjectId,
          workspaceRoot,
        }))
      : null;

    const sessionsQuery = this.serverManager.buildScopedSessionsQuery(25);
    const [sessionsData, boardData] = await Promise.all([
      this.serverManager.fetchJson<SessionsApiResponse>(
        `/api/sessions${sessionsQuery}`,
      ),
      boardQuery
        ? this.serverManager.fetchJson<BoardApiResponse>(
            `/api/board${boardQuery}`,
          )
        : Promise.resolve(null),
    ]);

    const sessions = sessionsData?.sessions ?? [];
    const items = boardData?.board?.items ?? [];
    const openItems = items.filter((i) => i.state !== "done");
    const openBugs = openItems.filter((i) => i.type === "bug");
    const sprint = boardData?.board?.active_sprint ?? "—";

    const presentation = buildStatusBarPresentation({
      sessions,
      openItemsCount: openItems.length,
      openBugsCount: openBugs.length,
      sprint,
      hostIdeName,
      workspaceLabel,
      mode: status.mode,
      port: status.port,
    });

    this.item.text = presentation.text;
    this.item.backgroundColor = presentation.isWarning
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    this.item.tooltip = new vscode.MarkdownString(
      presentation.tooltipLines.join("\n"),
    );

    const notifyEnabled =
      vscode.workspace
        ?.getConfiguration?.("agentStudio")
        ?.get<boolean>("notifyOnPendingApproval", true) ?? true;
    const freshAlerts = collectNewWaitingAlerts(
      sessions,
      this.notifiedWaitingKeys,
    );
    if (notifyEnabled && freshAlerts.length > 0) {
      const alert = freshAlerts[0]!;
      void vscode.window
        .showWarningMessage(
          alert.message,
          "Open Native Chat",
          "Open Studio",
        )
        .then((choice) => {
          if (choice === "Open Native Chat") {
            void vscode.commands.executeCommand("agentStudio.focusNativeChat");
          } else if (choice === "Open Studio") {
            void vscode.commands.executeCommand("agentStudio.openStudio", {
              sessionId: alert.sessionId,
              openWaiting: true,
            });
          }
        });
    }
  }

  public dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.item.dispose();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
