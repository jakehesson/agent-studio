export interface UninstallPlanItemJson {
  kind:
    | "delete"
    | "unmerge"
    | "restore"
    | "preserve"
    | "unregister"
    | "rmdir"
    | "manual-review";
  scope: "workspace" | "global";
  path: string;
  absPath?: string;
  category?: string;
  ide?: string;
  reason: string;
  detail?: string;
  userModified?: boolean;
  preExistingAtInstall?: boolean;
}

export interface UninstallPlanJson {
  ok: boolean;
  scope: "workspace" | "global" | "both";
  projectRoot?: string;
  projectId: string | null;
  hasInstallManifest: boolean;
  workspaceConfigured: boolean;
  planHash?: string;
  summary: {
    deleteCount: number;
    unmergeCount: number;
    restoreCount: number;
    preserveCount: number;
    unregisterCount: number;
    rmdirCount: number;
    manualReviewCount: number;
  };
  items: UninstallPlanItemJson[];
  warnings: string[];
}

export interface UninstallResultJson {
  ok: boolean;
  plan?: UninstallPlanJson;
  deleted: string[];
  unmerged: string[];
  restored: string[];
  preserved: string[];
  unregistered: string[];
  removedDirs?: string[];
  manualReview: string[];
  failed: Array<{ path: string; error: string }>;
}

export function parseCliJsonOutput<T>(rawStdout: string): T | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function formatPlanItems(items: UninstallPlanItemJson[]): string {
  if (items.length === 0) {
    return "_None._";
  }
  return items
    .map((item) => {
      const tags: string[] = [];
      if (item.kind === "rmdir") tags.push("empty dir");
      if (item.kind === "restore") tags.push("restore backup");
      if (item.userModified) tags.push("USER MODIFIED");
      if (item.preExistingAtInstall) tags.push("pre-existing");
      const tagSuffix = tags.length > 0 ? ` _(${tags.join(", ")})_` : "";
      const detailSuffix = item.detail ? ` — ${item.detail}` : "";
      return `- \`${item.path}\`${tagSuffix}: ${item.reason}${detailSuffix}`;
    })
    .join("\n");
}

export function formatUninstallPreviewMarkdown(
  plan: UninstallPlanJson,
  opts: {
    workspaceLabel: string;
    workspaceRoot: string;
    hostIdeName: string;
  },
): string {
  const deleteItems = plan.items.filter(
    (i) => i.kind === "delete" || i.kind === "rmdir",
  );
  const unmergeRestoreItems = plan.items.filter(
    (i) => i.kind === "unmerge" || i.kind === "restore",
  );
  const unregisterItems = plan.items.filter((i) => i.kind === "unregister");
  const preserveItems = plan.items.filter((i) => i.kind === "preserve");
  const manualReviewItems = plan.items.filter(
    (i) => i.kind === "manual-review",
  );

  const warningsLines =
    plan.warnings.length > 0
      ? plan.warnings.map((w) => `- **Warning:** ${w}`).join("\n")
      : "";

  const manualSectionBody = [
    manualReviewItems.length > 0 ? formatPlanItems(manualReviewItems) : "",
    warningsLines,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    "# Agent Studio Uninstall Preview",
    "",
    `- **Workspace:** ${opts.workspaceLabel} (\`${plan.projectRoot ?? opts.workspaceRoot}\`)`,
    `- **Host IDE:** ${opts.hostIdeName}`,
    `- **Project ID:** \`${plan.projectId ?? "—"}\``,
    `- **Scope:** \`${plan.scope}\``,
    `- **Provenance:** ${plan.hasInstallManifest ? "Install manifest present" : "Legacy fallback inspection"}`,
    ...(plan.planHash ? [`- **Plan Hash:** \`${plan.planHash}\``] : []),
    "",
    "## Summary",
    "",
    `- **Delete:** ${plan.summary.deleteCount} file(s) (${plan.summary.rmdirCount} empty dir(s))`,
    `- **Unmerge / Restore:** ${plan.summary.unmergeCount + plan.summary.restoreCount} file(s)`,
    `- **Unregister:** ${plan.summary.unregisterCount} entry`,
    `- **Preserve Untouched:** ${plan.summary.preserveCount} pre-existing artifact(s)`,
    `- **Manual Review:** ${plan.summary.manualReviewCount} item(s)`,
    "",
    `## Delete (${deleteItems.length})`,
    "",
    formatPlanItems(deleteItems),
    "",
    `## Unmerge / Restore (${unmergeRestoreItems.length})`,
    "",
    formatPlanItems(unmergeRestoreItems),
    "",
    `## Unregister (${unregisterItems.length})`,
    "",
    formatPlanItems(unregisterItems),
    "",
    `## Preserve Untouched (${preserveItems.length})`,
    "",
    formatPlanItems(preserveItems),
    "",
    `## Manual Review / Warnings (${manualReviewItems.length + plan.warnings.length})`,
    "",
    manualSectionBody || "_None._",
    "",
  ].join("\n");
}
