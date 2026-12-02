import {
  WorkspaceNotConfiguredError,
  type WorkspaceSetupStatus,
} from "../../board/index.js";
import type { IdeTarget } from "../../schema/team.js";

export interface FormatWorkspaceGuardOptions {
  command: string;
  json?: boolean;
  ide?: IdeTarget;
}

export interface FormattedWorkspaceGuardError {
  text: string;
  jsonPayload: {
    ok: false;
    errorCode: string;
    command: string;
    message: string;
    status: WorkspaceSetupStatus;
    nextSteps: string[];
  };
}

function describeWhy(err: WorkspaceNotConfiguredError): string {
  const { status, code } = err;
  if (code === "UNKNOWN_PROJECT") {
    return err.message;
  }
  switch (status.state) {
    case "unconfigured":
      return "Missing .agent-team/team.yaml and pipeline/board.json.";
    case "board_only":
      return "Found a board file, but .agent-team/team.yaml is missing.";
    case "manifest_invalid":
      return status.teamYamlError
        ? `.agent-team/team.yaml failed validation: ${status.teamYamlError}`
        : ".agent-team/team.yaml failed YAML/schema validation.";
    case "configured":
      if (!status.hasBoardFile) {
        return `Found .agent-team/team.yaml, but board file is missing at ${status.boardPath}.`;
      }
      return err.message;
  }
}

export function formatWorkspaceGuardError(
  err: WorkspaceNotConfiguredError,
  opts: FormatWorkspaceGuardOptions,
): FormattedWorkspaceGuardError {
  const initCmd = opts.ide
    ? `npx agent-studio init --ides ${opts.ide}`
    : err.status.initCommand;
  const nextSteps =
    err.status.nextSteps.length > 0
      ? err.status.nextSteps.map((step) =>
          opts.ide && step.includes(err.status.initCommand)
            ? step.replace(err.status.initCommand, initCmd)
            : step,
        )
      : [`Run "${initCmd}" inside this workspace.`, `Verify setup with "npx agent-studio doctor".`];

  const headline =
    err.code === "MANIFEST_INVALID"
      ? "Invalid Team Manifest"
      : err.code === "BOARD_MISSING"
        ? "Agile Board Missing"
        : err.code === "UNKNOWN_PROJECT"
          ? "Unknown Project"
          : "Workspace Not Set Up";

  const title = `Agent Studio (${opts.command}) — ${headline}`;
  const divider = "=".repeat(Math.min(72, Math.max(40, title.length)));
  const lines = [
    divider,
    title,
    divider,
    `What:  ${err.status.friendlyMessage}`,
    `Why:   ${describeWhy(err)}`,
    "Next:",
    ...nextSteps.map((step, idx) => `  ${idx + 1}. ${step}`),
    divider,
  ];

  return {
    text: lines.join("\n"),
    jsonPayload: {
      ok: false,
      errorCode: err.code,
      command: opts.command,
      message: err.status.friendlyMessage,
      status: err.status,
      nextSteps,
    },
  };
}

export function emitWorkspaceGuardError(
  err: WorkspaceNotConfiguredError,
  opts: FormatWorkspaceGuardOptions,
): void {
  const formatted = formatWorkspaceGuardError(err, opts);
  if (opts.json) {
    process.stdout.write(JSON.stringify(formatted.jsonPayload, null, 2) + "\n");
  } else {
    process.stderr.write(formatted.text + "\n");
  }
  process.exitCode = 1;
}
