import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import {
  findProjectRootFromDir,
  inspectWorkspaceSetup,
  resolveProject,
} from "../../board/index.js";
import {
  executeUninstall,
  planUninstall,
  type BoardUninstallHandling,
  type UninstallPlan,
  type UninstallPlanItem,
  type UninstallResult,
  type UninstallScope,
} from "../../compiler/uninstall.js";

export interface UninstallCommandResult {
  ok: boolean;
  dryRun: boolean;
  aborted?: boolean;
  plan: UninstallPlan;
  result?: UninstallResult;
}

export interface RunUninstallOptions {
  isTty?: boolean;
  promptConfirm?: (plan: UninstallPlan) => Promise<boolean>;
  setExitCode?: boolean;
  homeDir?: string;
  vscodeUserDir?: string;
  copilotHomeDir?: string;
}

interface ParsedUninstallArgs {
  projectRef?: string;
  scope?: UninstallScope;
  global: boolean;
  dryRun: boolean;
  yes: boolean;
  keepBoard: boolean;
  deleteBoard: boolean;
  preserveModified: boolean;
  json: boolean;
  quiet: boolean;
}

function parseUninstallArgs(args: string[]): ParsedUninstallArgs {
  let projectRef: string | undefined;
  let scope: UninstallScope | undefined;
  let global = false;
  let dryRun = false;
  let yes = false;
  let keepBoard = false;
  let deleteBoard = false;
  let preserveModified = false;
  let json = false;
  let quiet = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token) continue;
    if (token === "--global") {
      global = true;
    } else if (token === "--dry-run") {
      dryRun = true;
    } else if (token === "--yes" || token === "-y") {
      yes = true;
    } else if (token === "--keep-board") {
      keepBoard = true;
    } else if (token === "--delete-board") {
      deleteBoard = true;
    } else if (token === "--preserve-modified") {
      preserveModified = true;
    } else if (token === "--json") {
      json = true;
    } else if (token === "--quiet") {
      quiet = true;
    } else if (token === "--project" && args[i + 1]) {
      projectRef = args[++i];
    } else if (token.startsWith("--project=")) {
      projectRef = token.slice("--project=".length);
    } else if (token === "--scope" && args[i + 1]) {
      const raw = args[++i]!.trim().toLowerCase();
      if (raw !== "workspace" && raw !== "global" && raw !== "both") {
        throw new Error(
          `Invalid --scope "${raw}". Expected workspace, global, or both.`,
        );
      }
      scope = raw;
    } else if (token.startsWith("--scope=")) {
      const raw = token.slice("--scope=".length).trim().toLowerCase();
      if (raw !== "workspace" && raw !== "global" && raw !== "both") {
        throw new Error(
          `Invalid --scope "${raw}". Expected workspace, global, or both.`,
        );
      }
      scope = raw;
    }
  }

  return {
    projectRef,
    scope,
    global,
    dryRun,
    yes,
    keepBoard,
    deleteBoard,
    preserveModified,
    json,
    quiet,
  };
}

function resolveEffectiveScope(parsed: ParsedUninstallArgs): UninstallScope {
  if (parsed.scope) {
    if (parsed.global && parsed.scope === "workspace") {
      return "both";
    }
    return parsed.scope;
  }
  if (parsed.global) {
    if (parsed.projectRef) return "both";
    const status = inspectWorkspaceSetup(process.cwd());
    return status.state === "unconfigured" ? "global" : "both";
  }
  return "workspace";
}

function resolveTargetProjectRoot(projectRef?: string): string {
  if (projectRef) {
    const direct = path.resolve(projectRef);
    if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
      return direct;
    }
    return resolveProject(projectRef, undefined, {
      allowDefaultFallback: false,
      requireBoard: false,
    }).root;
  }
  return findProjectRootFromDir(process.cwd()) ?? path.resolve(process.cwd());
}

function formatItemLine(item: UninstallPlanItem): string {
  const tags: string[] = [];
  if (item.scope === "global") tags.push("global");
  if (item.ide && item.ide !== "global") tags.push(item.ide);
  if (item.userModified) tags.push("USER MODIFIED");
  if (item.preExistingAtInstall) tags.push("pre-existing");
  const tagStr = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
  const detailStr = item.detail ? ` — ${item.detail}` : "";
  return `  - ${item.path}${tagStr}: ${item.reason}${detailStr}`;
}

export function formatUninstallPlanText(plan: UninstallPlan): string {
  const lines: string[] = [
    `Agent Studio Uninstall Plan (scope=${plan.scope})`,
    ...(plan.projectRoot ? [`  Workspace: ${plan.projectRoot}`] : []),
    `  Project:   ${plan.projectId ?? "none"} (${plan.hasInstallManifest ? "manifest-tracked" : "pre-manifest legacy"})`,
    `  Plan Hash: ${plan.planHash.slice(0, 12)}`,
    `  Summary:   delete=${plan.summary.deleteCount}, unmerge/restore=${plan.summary.unmergeCount + plan.summary.restoreCount}, unregister=${plan.summary.unregisterCount}, rmdir=${plan.summary.rmdirCount}, preserve=${plan.summary.preserveCount}, manualReview=${plan.summary.manualReviewCount}`,
  ];

  const groups: Array<{ title: string; items: UninstallPlanItem[] }> = [
    {
      title: "Delete",
      items: plan.items.filter((i) => i.kind === "delete"),
    },
    {
      title: "Unmerge / Restore",
      items: plan.items.filter(
        (i) => i.kind === "unmerge" || i.kind === "restore",
      ),
    },
    {
      title: "Unregister",
      items: plan.items.filter((i) => i.kind === "unregister"),
    },
    {
      title: "Remove Empty Directories",
      items: plan.items.filter((i) => i.kind === "rmdir"),
    },
    {
      title: "Preserve Untouched",
      items: plan.items.filter((i) => i.kind === "preserve"),
    },
    {
      title: "Manual Review / Warnings",
      items: plan.items.filter((i) => i.kind === "manual-review"),
    },
  ];

  for (const group of groups) {
    if (group.items.length === 0) continue;
    lines.push("", `${group.title} (${group.items.length}):`);
    for (const item of group.items) {
      lines.push(formatItemLine(item));
    }
  }

  if (plan.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const w of plan.warnings) {
      lines.push(`  ! ${w}`);
    }
  }

  return lines.join("\n") + "\n";
}

function formatUninstallResultText(result: UninstallResult): string {
  const lines: string[] = [
    `[agent-studio] Uninstall ${result.ok ? "complete" : "completed with errors"}:`,
    `  Deleted:      ${result.deleted.length}`,
    `  Unmerged:     ${result.unmerged.length}`,
    `  Restored:     ${result.restored.length}`,
    `  Unregistered: ${result.unregistered.length}`,
    `  Removed Dirs: ${result.removedDirs.length}`,
    `  Preserved:    ${result.preserved.length}`,
    `  ManualReview: ${result.manualReview.length}`,
  ];
  if (result.failed.length > 0) {
    lines.push("  Failures:");
    for (const f of result.failed) {
      lines.push(`    - ${f.path}: ${f.error}`);
    }
  }
  return lines.join("\n") + "\n";
}

async function promptInteractiveConfirm(): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question("Proceed with uninstall? [y/N]: ");
    const norm = answer.trim().toLowerCase();
    return norm === "y" || norm === "yes";
  } finally {
    rl.close();
  }
}

export async function runUninstall(
  args: string[],
  options: RunUninstallOptions = {},
): Promise<UninstallCommandResult> {
  const parsed = parseUninstallArgs(args);
  if (parsed.keepBoard && parsed.deleteBoard) {
    throw new Error("Cannot pass both --keep-board and --delete-board.");
  }

  const scope = resolveEffectiveScope(parsed);
  const boardHandling: BoardUninstallHandling = parsed.keepBoard
    ? "keep"
    : parsed.deleteBoard
      ? "delete"
      : "auto";
  const projectRoot =
    scope === "global" ? undefined : resolveTargetProjectRoot(parsed.projectRef);

  const planOpts = {
    projectRoot,
    scope,
    boardHandling,
    preserveModified: parsed.preserveModified,
    homeDir: options.homeDir,
    vscodeUserDir: options.vscodeUserDir,
    copilotHomeDir: options.copilotHomeDir,
  };

  const plan = planUninstall(planOpts);

  if (parsed.dryRun) {
    if (!parsed.quiet) {
      if (parsed.json) {
        process.stdout.write(
          JSON.stringify({ ok: true, dryRun: true, plan }, null, 2) + "\n",
        );
      } else {
        process.stdout.write(formatUninstallPlanText(plan));
      }
    }
    return { ok: true, dryRun: true, plan };
  }

  if (!parsed.yes) {
    const isInteractive =
      options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!isInteractive) {
      if (!parsed.quiet) {
        if (parsed.json) {
          process.stdout.write(
            JSON.stringify(
              {
                ok: false,
                errorCode: "CONFIRMATION_REQUIRED",
                message:
                  "Non-interactive uninstall requires --yes (or pass --dry-run to preview).",
                plan,
              },
              null,
              2,
            ) + "\n",
          );
        } else {
          process.stdout.write(formatUninstallPlanText(plan));
          process.stderr.write(
            "Refusing to execute uninstall in non-interactive mode without --yes. Pass --yes to execute or --dry-run to preview.\n",
          );
        }
      }
      if (options.setExitCode !== false) {
        process.exitCode = 1;
      }
      return { ok: false, dryRun: false, aborted: true, plan };
    }

    if (!parsed.quiet) {
      process.stdout.write(formatUninstallPlanText(plan));
    }
    const confirmed = options.promptConfirm
      ? await options.promptConfirm(plan)
      : await promptInteractiveConfirm();
    if (!confirmed) {
      if (!parsed.quiet) {
        if (parsed.json) {
          process.stdout.write(
            JSON.stringify({ ok: true, dryRun: false, aborted: true, plan }, null, 2) +
              "\n",
          );
        } else {
          process.stdout.write("Uninstall canceled.\n");
        }
      }
      return { ok: true, dryRun: false, aborted: true, plan };
    }
  }

  const result = await executeUninstall({
    ...planOpts,
    expectedPlanHash: plan.planHash,
    confirm: true,
  });

  if (!parsed.quiet) {
    if (parsed.json) {
      process.stdout.write(
        JSON.stringify({ ok: result.ok, dryRun: false, result }, null, 2) + "\n",
      );
    } else {
      process.stdout.write(formatUninstallResultText(result));
    }
  }

  if (!result.ok && options.setExitCode !== false) {
    process.exitCode = 1;
  }

  return { ok: result.ok, dryRun: false, plan, result };
}
