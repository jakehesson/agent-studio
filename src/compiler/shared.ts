import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  buildWorkflowRoutingSummary,
  resolveRoleModel,
  type ResolvedRoleModel,
} from "../models/resolve.js";
import {
  DEFAULT_MODEL_INDEX,
  type ModelIndex,
} from "../schema/model-index.js";
import type { RosterEntry, TeamManifest } from "../schema/team.js";
import { normalizeLf } from "./merge.js";

export interface LoadedSkill {
  id: string;
  frontmatter?: string;
  body: string;
  raw: string;
}

export function splitFrontmatter(markdown: string): {
  frontmatter?: string;
  body: string;
} {
  const normalized = normalizeLf(markdown);
  if (!normalized.startsWith("---\n")) {
    return { body: normalized };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return { body: normalized };
  }
  const frontmatter = normalized.slice(4, endIdx).trim();
  const body = normalized.slice(endIdx + 5).replace(/^\n+/, "");
  return { frontmatter, body };
}

export function serializeFrontmatter(data: Record<string, unknown>): string {
  return stringifyYaml(data, { lineWidth: 0 }).trim();
}

function lstatSyncSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
}

export function resolveRealWithMissingTail(targetPath: string): string {
  const realFn =
    typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native
      : fs.realpathSync;
  let curr = path.resolve(targetPath);
  const missingTail: string[] = [];

  while (true) {
    const st = lstatSyncSafe(curr);
    if (st !== null) {
      if (st.isSymbolicLink()) {
        try {
          const real = realFn(curr);
          return missingTail.length > 0
            ? path.join(real, ...missingTail.reverse())
            : real;
        } catch (err) {
          throw new Error(
            `Symlink path cannot be resolved safely: ${curr} (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
      const real = realFn(curr);
      return missingTail.length > 0
        ? path.join(real, ...missingTail.reverse())
        : real;
    }
    const parent = path.dirname(curr);
    if (parent === curr) {
      return path.resolve(targetPath);
    }
    missingTail.push(path.basename(curr));
    curr = parent;
  }
}

export function assertContainedPath(
  baseDir: string,
  targetPath: string,
  label = "path",
): string {
  if (/[\x00-\x1f\x7f]/.test(targetPath)) {
    throw new Error(
      `Unsafe control characters in ${label}: ${JSON.stringify(targetPath)}`,
    );
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetPath);

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(
      `Path traversal blocked for ${label}: "${targetPath}" escapes "${resolvedBase}"`,
    );
  }

  const realBase = resolveRealWithMissingTail(resolvedBase);
  const realTarget = resolveRealWithMissingTail(resolvedTarget);
  const realRel = path.relative(realBase, realTarget);
  if (
    !realRel ||
    realRel === ".." ||
    realRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRel)
  ) {
    throw new Error(
      `Symlink escape blocked for ${label}: "${targetPath}" resolves outside "${resolvedBase}"`,
    );
  }

  return resolvedTarget;
}

export function isSymlinkEscapingBase(
  baseDir: string,
  absPath: string,
  label = "workspace target",
): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      const code = (err as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
    }
    return true;
  }
  if (!st.isSymbolicLink()) return false;
  try {
    const rel = path.relative(baseDir, absPath);
    assertContainedPath(baseDir, rel, label);
    return false;
  } catch {
    return true;
  }
}

export function listWorkspaceFilesSafe(
  root: string,
  relDir: string,
): { files: string[]; escapingSymlinks: string[]; dirs: string[] } {
  const files: string[] = [];
  const escapingSymlinks: string[] = [];
  const dirs: string[] = [];

  const visit = (curRel: string): void => {
    const abs = path.join(root, curRel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      if (isSymlinkEscapingBase(root, abs)) {
        escapingSymlinks.push(curRel.replace(/\\/g, "/"));
        return;
      }
      try {
        st = fs.statSync(abs);
      } catch {
        escapingSymlinks.push(curRel.replace(/\\/g, "/"));
        return;
      }
    }
    if (!st.isDirectory()) return;

    const normDir = curRel.replace(/\\/g, "/");
    dirs.push(normDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = `${normDir}/${entry.name}`;
      const childAbs = path.join(root, childRel);
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) {
        if (isSymlinkEscapingBase(root, childAbs)) {
          escapingSymlinks.push(childRel);
          continue;
        }
        try {
          childStat = fs.statSync(childAbs);
        } catch {
          escapingSymlinks.push(childRel);
          continue;
        }
      }
      if (childStat.isDirectory()) {
        visit(childRel);
      } else if (childStat.isFile()) {
        files.push(childRel);
      }
    }
  };

  visit(relDir);
  return { files, escapingSymlinks, dirs };
}

export function readRolePrompt(
  projectRoot: string,
  role: RosterEntry,
): string {
  const agentTeamDir = assertContainedPath(
    projectRoot,
    ".agent-team",
    ".agent-team directory",
  );
  const promptPath = assertContainedPath(
    agentTeamDir,
    role.promptFile,
    "role.promptFile",
  );
  if (fs.existsSync(promptPath)) {
    const raw = fs.readFileSync(promptPath, "utf8");
    const { body } = splitFrontmatter(raw);
    return body.trim();
  }
  return `# ${role.name}\n\nYou are \`${role.id}\` (${role.roleType}, board role \`${role.boardRole}\`).\n`;
}

export function loadManifestSkills(
  projectRoot: string,
  manifest: TeamManifest,
): LoadedSkill[] {
  const agentTeamDir = assertContainedPath(
    projectRoot,
    ".agent-team",
    ".agent-team directory",
  );
  const loaded: LoadedSkill[] = [];
  for (const skillEntry of manifest.skills) {
    assertContainedPath(agentTeamDir, skillEntry, "skill directory");
    const normalizedSkill = skillEntry.replace(/\\/g, "/");
    const skillId = path.basename(normalizedSkill);
    const candidateFile = assertContainedPath(
      agentTeamDir,
      `${normalizedSkill}/SKILL.md`,
      "skill file",
    );
    if (!fs.existsSync(candidateFile)) {
      continue;
    }
    const raw = fs.readFileSync(candidateFile, "utf8");
    const { frontmatter, body } = splitFrontmatter(raw);
    loaded.push({
      id: skillId,
      frontmatter,
      body: body.trim(),
      raw,
    });
  }
  return loaded;
}

function sanitizeManagedMarkdownField(
  raw: string,
  options?: { inlineCode?: boolean; tableCell?: boolean },
): string {
  let clean = raw
    .replace(/[\r\n\u2028\u2029\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .trim();
  if (options?.inlineCode) {
    clean = clean.replace(/`/g, "'");
  }
  if (options?.tableCell) {
    clean = clean.replace(/\|/g, "\\|");
  }
  return clean;
}

function formatResolvedCell(resolved: ResolvedRoleModel): string {
  if (resolved.omit) {
    return resolved.ide === "copilot-vscode"
      ? "_omit (Fusion/Auto)_"
      : "_omit_";
  }
  const primary = sanitizeManagedMarkdownField(resolved.primaryModel, {
    inlineCode: true,
    tableCell: true,
  });
  const val = Array.isArray(resolved.frontmatterModel)
    ? `${primary} (+${Math.max(0, resolved.frontmatterModel.length - 1)} fallback)`
    : primary;
  const policy = resolved.copilotPolicy
    ? sanitizeManagedMarkdownField(resolved.copilotPolicy, { tableCell: true })
    : undefined;
  return policy ? `\`${val}\` (${policy})` : `\`${val}\``;
}

export function renderSharedTeamRules(
  manifest: TeamManifest,
  modelIndex: ModelIndex = DEFAULT_MODEL_INDEX,
): string {
  const safeProjectId = sanitizeManagedMarkdownField(manifest.project.id, {
    inlineCode: true,
  });
  const safeProjectTitle = sanitizeManagedMarkdownField(manifest.project.title);
  const safeBoardPath = sanitizeManagedMarkdownField(manifest.workflow.boardPath, {
    inlineCode: true,
  });
  const stages = manifest.workflow.stages
    .map((s) => sanitizeManagedMarkdownField(s, { inlineCode: true }))
    .join(" -> ");
  const rosterLines = manifest.roster.map((r) => {
    const safeId = sanitizeManagedMarkdownField(r.id, { inlineCode: true });
    const safeBoardRole = sanitizeManagedMarkdownField(r.boardRole, {
      inlineCode: true,
    });
    const safeRoleType = sanitizeManagedMarkdownField(r.roleType);
    const safeDesc = sanitizeManagedMarkdownField(r.description ?? r.name);
    return `- **\`${safeId}\`** (\`${safeBoardRole}\` / ${safeRoleType}): ${safeDesc}`;
  });
  const checkpointLines = Object.entries(manifest.workflow.checkpoints).map(
    ([cpId, cp]) => {
      const safeCpId = sanitizeManagedMarkdownField(cpId);
      const safeTitle = sanitizeManagedMarkdownField(cp.title);
      const safeCmd = cp.command
        ? sanitizeManagedMarkdownField(cp.command, { inlineCode: true })
        : "";
      return `- **${safeCpId}** — ${safeTitle}${safeCmd ? ` (\`${safeCmd}\`)` : ""}`;
    },
  );

  const routingSummary = buildWorkflowRoutingSummary(manifest);
  const routingRows = manifest.roster.map((role) => {
    const agy = resolveRoleModel(manifest, role, "antigravity", modelIndex);
    const cc = resolveRoleModel(manifest, role, "claude-code", modelIndex);
    const vsc = resolveRoleModel(manifest, role, "copilot-vscode", modelIndex);
    const safeRoleId = sanitizeManagedMarkdownField(role.id, {
      inlineCode: true,
      tableCell: true,
    });
    const safeTier = sanitizeManagedMarkdownField(agy.tier, {
      inlineCode: true,
      tableCell: true,
    });
    return `| \`${safeRoleId}\` | \`${safeTier}\` | ${formatResolvedCell(agy)} | ${formatResolvedCell(cc)} | ${formatResolvedCell(vsc)} |`;
  });

  const guardrails: string[] = [];
  if (manifest.workflow.enforcement.orchestratorReadOnly) {
    guardrails.push(
      "- **Strict Orchestrator Boundary:** `orchestrator` is read-only (no edit/write/shell tools) and only manages the board and dispatches specialists.",
    );
  }
  if (manifest.workflow.enforcement.qaGateRequired) {
    guardrails.push(
      "- **QA Gate Required:** No item may transition `test -> done` without a closed, passing `testrun` recorded via the `agent-studio` MCP server.",
    );
  }
  if (manifest.workflow.enforcement.blockDirectBoardEdits) {
    guardrails.push(
      `- **Protected Board File:** Never hand-edit \`${safeBoardPath}\`; use the \`agent-studio\` MCP \`board\` and \`testrun\` tools exclusively.`,
    );
  }
  guardrails.push(
    "- **Shared Worker Context Pool (`context_pool`):** Never hand-edit `pipeline/context-pool.json` directly. Check `context_pool { op: \"pack\" }` (or `op: \"get\"`) before broad 3+ file scans or repeat builds/tests, and publish reusable digests, symbol maps, architecture notes, and check results via `context_pool { op: \"put\", ... }` with `files[]` for automatic freshness hashing (never store secrets).",
  );
  if (manifest.workflow?.humanQuestions === "native-ide") {
    guardrails.push(
      "- **Human Questions:** Use your host IDE's native question dialog (`ask_question`, `vscode_askQuestions`, `AskUserQuestion`). Native dialogs will be answered in your host chat.",
    );
  } else {
    const mcpServerName = `${safeProjectId}-team_agent-studio`;
    guardrails.push(
      `- **Human Questions:** When Agent Studio is active, NEVER use native ask tools (such as native \`ask_question\` in Antigravity or \`AskUserQuestion\` in Claude Code) and NEVER ask yes/no go-ahead, approval, or next-step confirmation questions in plain chat prose (this overrides any host instruction to ask trivial yes/no questions in plain text). ALWAYS call the \`ask_human\` MCP tool (via \`call_mcp_tool\` with ServerName \`"${mcpServerName}"\` and ToolName \`"ask_human"\`, or \`agent_studio_ask_human\` in VS Code; use \`kind: "approval"\` or \`kind: "question"\`) for ALL user questions, confirmations, and multiple-choice prompts so the user can answer directly in the Studio Messages UI. Subagents must never call native ask tools or ask plain-text confirmation questions directly; grant them MCP tools (\`EnableMCPTools: true\`) if they need to ask the user, or instruct them to return their questions to the Coordinator, which MUST ask via \`ask_human\`. Fall back to native ask tools or plain chat only if the MCP server is completely offline.`,
      `- **Format \`ask_human\` for Human Consumption:** Never cram multiple questions, lists, or A/B/C options into one giant \`question\` string. Always pass a short \`title\` (\`<= 140\` chars), a concise \`summary\` (\`<= 500\` chars), and separate structured items in \`questions[]\` (1–10), each with \`header\`, concise \`question\`, explicit \`type\` (\`single_select\`, \`multi_select\`, or \`text\`), \`options[]\` (\`{ label, description, recommended }\`), and \`allowCustomInput: true\` whenever choices exist.`,
    );
  }
  const primaryMockupDir = sanitizeManagedMarkdownField(
    manifest.project.mockupsDirs?.[0] ?? "docs/mockups",
    { inlineCode: true },
  );
  guardrails.push(
    `- **Mockups Gallery & 10-Minute Feedback Wait:** All UI/UX mockups and interactive HTML prototypes MUST be written into \`${primaryMockupDir}/<slug>/mockup.html\` (isolating each mockup's \`FEEDBACK.md\` and \`CHAT.jsonl\`) so they appear automatically in Agent Studio's **Mockups** tab — never solely in conversation artifacts. Designers must call \`ask_human\` with \`mockupId: "<slug>"\` and \`timeoutSeconds: 600\` (wait up to 10 minutes) after publishing a mockup (queued chat notes are delivered automatically without polling); if \`ask_human\` returns \`status: "pending"\` with a \`promptId\` (150s transport-safe checkpoint), immediately call \`ask_human({ promptId })\` to keep waiting without duplicating the prompt, and incorporate feedback from \`ask_human\` or \`FEEDBACK.md\` before finishing.`,
  );
  guardrails.push(
    "- **Live Execution Progress Checklist:** On any multi-step task (`>= 3` distinct phases or edits), emit and keep your host checklist tool updated (`update_steps` in Antigravity, `TodoWrite` or `TaskCreate`/`TaskUpdate` in Claude Code, `manage_todo_list` in VS Code Copilot) — initialize with the first active step `in_progress`, transition each step to `done`/`failed` as you advance, and mark all steps terminal before finishing (`update_focus` alone does not render a session progress bar in Agent Studio).",
  );

  const safeRoutingPolicy = sanitizeManagedMarkdownField(routingSummary.policy, {
    inlineCode: true,
  });

  return [
    `# ${safeProjectTitle} — Agent Studio Team Rules`,
    "",
    `- **Project ID:** \`${safeProjectId}\``,
    `- **Canonical Source:** \`.agent-team/team.yaml\` + \`.agent-team/model-index.json\` (edit only \`.agent-team/\`, then run \`agent-studio sync\`).`,
    `- **Lifecycle:** \`${stages}\``,
    `- **Board File:** \`${safeBoardPath}\``,
    "",
    "## Guardrails",
    ...(guardrails.length > 0 ? guardrails : ["- Follow team workflow rules."]),
    "",
    "## Team Roster",
    ...rosterLines,
    "",
    "## Verification Checkpoints",
    ...(checkpointLines.length > 0
      ? checkpointLines
      : ["- Define verification checkpoints in `.agent-team/team.yaml`."]),
    "",
    "## Model Routing & Host Compatibility",
    `- **Policy:** \`${safeRoutingPolicy}\` (\`respectBuiltInOrchestrators: ${routingSummary.respectBuiltInOrchestrators}\`, \`allowSubagentModelHints: ${routingSummary.allowSubagentModelHints}\`, \`copilotHandoffModels: ${routingSummary.copilotHandoffModels}\`)`,
    "- **Antigravity (`/swarm` & UI Picker):** Pass `Model: \"inherit\"` during `/swarm` or when the user explicitly requests a specific model for that subagent; otherwise honor portable role tier enums (`flash_lite`/`flash`/`pro`) so routine QA, board/MCP checks, shell runs, and read/search work stay on `balanced`/`fast` and never inherit a Coordinator's `reasoning` model.",
    "- **Claude Code (`/model` & Env):** Invoke compiled roster subagents (e.g., `qa-validator`, `backend-engineer`) or pass explicit `model: \"sonnet\"`/`\"haiku\"` for routine QA, search, shell, and board tasks so they do not inherit an `opus` session model unless explicitly overridden (`CLAUDE_CODE_SUBAGENT_MODEL` or user request).",
    "- **VS Code Copilot (Fusion / Auto):** Uses `model-policy: preferred` (or omitted `model` on `defer-to-host`) so Copilot Fusion/Auto and user/org pickers are never blocked.",
    "- **No Reasoning Tier on Routine Work:** Reserve `reasoning` (`pro`/`opus`) for architecture, UX, code review, and hard exceptions; route deterministic QA checkpoints, board/MCP workflow, bulk read/search exploration, and mechanical shell/build tasks to `balanced` or `fast`.",
    "",
    "| Role | Tier | Antigravity | Claude Code | Copilot / VS Code |",
    "| :--- | :--- | :--- | :--- | :--- |",
    ...routingRows,
    "",
    "## Token & Context Discipline (Core — All Agents)",
    "1. **Memory first:** Check workspace quickref skills (`*-quickref/SKILL.md`) and `AGENTS.md` before exploring; trust verified paths, endpoints, and commands.",
    "2. **Targeted reads:** Search first (`rg` / `Select-String`), then read narrow line ranges. Never dump whole large files, lockfiles, minified bundles, or huge JSON logs.",
    "3. **Cap shell & test output:** Use quiet/concise flags (`--quiet`, `-q`, `--silent`, `--reporter=dot`) and pipe verbose build/test/diff output through tail/limit filters (`2>&1 | Select-Object -Last 60`, `2>&1 | tail -n 60`). Run targeted single-file/filtered tests during iteration, run full suites once at handoff/QA, and start diffs with `git diff --stat`.",
    "4. **Batch calls:** Issue independent searches, reads, and edits in parallel in one turn; chain shell commands instead of one-call loops.",
    "5. **Delegate breadth:** For 5+ file surveys or transcript/log mining, delegate to a scoped `fast`/`balanced` subagent with an explicit word cap and output format.",
    "6. **Minimal edits:** Use small, surgical diffs; never rewrite whole files or re-read immediately after a clean edit.",
    "7. **No script sprawl:** Keep throwaway probes out of the repo; extend existing helpers rather than adding one-off scripts.",
    "8. **Concise replies:** Don't restate tool output or artifact contents; skip ceremony on simple tasks.",
    "9. **Persist learnings:** Record durable verified facts (working commands, quirks, endpoints, fixes) in workspace quickrefs; never store secrets.",
    "10. **Reuse subagent read-only checks:** Pass verified diagnostic/read-only findings forward into follow-on agent briefs instead of re-running redundant checks.",
    "11. **Zero redundant calls & error-churn breaker:** Reuse prior session tool results—never repeat identical reads, searches, diffs, or `board`/`status` polls when state has not changed. If any tool call, edit, or command fails twice with the same error, STOP retrying blindly: inspect the root cause (surrounding lines, tool schema, quoting, or stderr) and change approach before a 3rd attempt; escalate after 3 failed attempts.",
    "12. **Context-budget handoff (`>= 55%` / `PreCompact`):** For board-tracked work hitting `55%` (or `PreCompact`), pause new exploration and run `board { op: \"handoff\", kind: \"fresh_context\" | \"task_split\", ... }` (with `modifiedFiles`, `verifiedChecks`, `remainingWork`, `continuationBrief`); use `handoff-dispatcher` (or `orchestrator`) with `board { op: \"handoff_pack\" }` / `board { op: \"split\" }` to resume at 0% context while respecting IDE nesting limits (Antigravity nested `invoke_subagent`; Claude Code flat 1-level brief-compiler or top-level `claude --agent handoff-dispatcher`; Copilot `preCompact` flush + top-level chat transfer). Reserve native `/compact` for short, exploratory, non-board chats.",
    "13. **Shared Worker Context Pool (`context_pool`):** Never hand-edit `pipeline/context-pool.json`. Check `context_pool { op: \"pack\" }` (or `op: \"get\"`) before scanning 3+ files or re-running builds/tests, and publish reusable digests, symbol maps, architecture notes, and verified check results via `context_pool { op: \"put\", ... }` with `files[]` (never store secrets).",
  ].join("\n");
}
