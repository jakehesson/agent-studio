import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "../compiler/merge.js";
import { assertContainedPath } from "../compiler/shared.js";
import {
  backupPreExistingFileSync,
  collectNewParentDirsSync,
  loadOrInitInstallManifest,
  snapshotPreExistingAiArtifacts,
} from "../compiler/provenance.js";
import { createWorkspaceDefaultModelIndex } from "../models/defaults.js";
import {
  assertSafeRelativeKey,
  sha256FileBytes,
  writeInstallManifestSync,
  type InstallManifest,
} from "../schema/install-manifest.js";
import {
  TeamManifestSchema,
  getArchitecturePreset,
  getProcessPreset,
  serializeTeamYaml,
  type ArchitecturePresetId,
  type ArchitectureProfile,
  type IdeTarget,
  type ProcessPresetId,
  type ProcessProfile,
  type RigorTier,
  type TeamManifest,
} from "../schema/team.js";
import {
  normalizeUpgradeStateKey,
  resolveAgentStudioVersion,
  serializeUpgradeState,
  type ManagedFileRecord,
} from "../schema/upgrade-state.js";
import { detectRepoStack, type DetectedRepoInfo } from "./detect.js";
import {
  parseSkillPackIds,
  resolveSkillPackSkills,
  type SkillPackId,
} from "./presets.js";
import {
  renderArchitectPrompt,
  renderBackendEngineerPrompt,
  renderCodeReviewerPrompt,
  renderFrontendEngineerPrompt,
  renderHandoffDispatcherPrompt,
  renderOrchestratorPrompt,
  renderQaValidatorPrompt,
  renderTeamSetupPrompt,
  renderUxDesignerPrompt,
} from "./prompts.js";
import { getDefaultSkills } from "./skills.js";

export interface BuildManifestOptions {
  projectId?: string;
  projectTitle?: string;
  description?: string;
  targets?: IdeTarget[];
  boardPath?: string;
  archPreset?: ArchitecturePresetId;
  processPreset?: ProcessPresetId;
  rigorTier?: RigorTier;
  skillPacks?: SkillPackId[];
}

export interface ScaffoldTeamOptions extends BuildManifestOptions {
  force?: boolean;
}

export interface ScaffoldTeamResult {
  manifest: TeamManifest;
  detected: DetectedRepoInfo;
  created: string[];
  skipped: string[];
}

export function buildDefaultTeamManifest(
  projectRoot: string,
  options?: BuildManifestOptions,
): { manifest: TeamManifest; detected: DetectedRepoInfo } {
  const detected = detectRepoStack(projectRoot);
  const targets: IdeTarget[] =
    options?.targets && options.targets.length > 0
      ? options.targets
      : ["antigravity", "claude-code", "copilot-vscode"];

  const architecture: ArchitectureProfile | undefined = options?.archPreset
    ? (JSON.parse(
        JSON.stringify(getArchitecturePreset(options.archPreset).profile),
      ) as ArchitectureProfile)
    : undefined;

  let processProfile: ProcessProfile | undefined;
  if (options?.processPreset || options?.rigorTier) {
    const presetId: ProcessPresetId = options.processPreset ?? "agile-scrum";
    processProfile = JSON.parse(
      JSON.stringify(getProcessPreset(presetId).profile),
    ) as ProcessProfile;
    if (options.rigorTier) {
      processProfile.ceremonyPolicy.defaultTier = options.rigorTier;
    }
  }

  const defaultSkills: string[] = [
    "skills/agile-board-workflow",
    "skills/architecture-spec",
    "skills/ux-review",
    "skills/code-review",
    "skills/architecture-review",
    "skills/qa-validation",
    "skills/token-efficiency",
    "skills/model-routing",
    "skills/team-setup",
    "skills/handoff",
    "skills/learn",
    "skills/grill-me",
    "skills/wayfinder",
    "skills/session-retrospective",
  ];
  const adrEnabled = processProfile?.adr?.enabled !== false;
  if (adrEnabled) {
    defaultSkills.splice(2, 0, "skills/adr");
  }
  if (processProfile?.volatilityAudit?.enabled) {
    defaultSkills.push("skills/volatility-audit");
  }
  const normalizedSkillPacks =
    options?.skillPacks && options.skillPacks.length > 0
      ? parseSkillPackIds(options.skillPacks)
      : [];
  if (normalizedSkillPacks.length > 0) {
    for (const packSkill of resolveSkillPackSkills(normalizedSkillPacks)) {
      if (!defaultSkills.includes(packSkill.relDir)) {
        defaultSkills.push(packSkill.relDir);
      }
    }
  }

  const manifest = TeamManifestSchema.parse({
    schemaVersion: 1,
    project: {
      id: options?.projectId ?? detected.projectId,
      title: options?.projectTitle ?? detected.projectTitle,
      description: options?.description ?? detected.description,
      mockupsDirs: detected.mockupsDirs,
    },
    targets,
    workflow: {
      boardPath: options?.boardPath ?? "pipeline/board.json",
      stages: ["ready", "design", "dev", "test", "done"],
      enforcement: {
        orchestratorReadOnly: true,
        qaGateRequired: true,
        blockDirectBoardEdits: true,
      },
      humanQuestions: "studio-mcp",
      suites: detected.suites,
      checkpoints: detected.checkpoints,
      modelRouting: {
        policy: "prefer-fallback",
        respectBuiltInOrchestrators: true,
        allowSubagentModelHints: true,
        copilotHandoffModels: false,
      },
    },
    roster: [
      {
        id: "orchestrator",
        name: "Team Orchestrator",
        roleType: "orchestrator",
        boardRole: "orchestrator",
        promptFile: "agents/orchestrator.md",
        modelTier: "balanced",
        description:
          "Strict manager and dispatcher overseeing ready -> design -> dev -> test -> done and enforcing the QA gate via agent-studio MCP.",
        capabilities: ["read", "search", "delegate", "ask_user", "mcp_board"],
        handoffs: [
          "handoff-dispatcher",
          "architect",
          "ux-designer",
          "backend-engineer",
          "frontend-engineer",
          "code-reviewer",
          "qa-validator",
        ],
      },
      {
        id: "handoff-dispatcher",
        name: "Handoff Dispatcher",
        roleType: "specialist",
        boardRole: "handoff",
        promptFile: "agents/handoff-dispatcher.md",
        modelTier: "balanced",
        userInvocable: true,
        description:
          "Dedicated read-only context handoff and task-split dispatcher that packs prefix-first continuation briefs via board handoff_pack and context_pool while respecting per-IDE nesting limits.",
        capabilities: [
          "read",
          "search",
          "delegate",
          "mcp_board",
          "mcp_context_pool",
        ],
        handoffs: [
          "architect",
          "ux-designer",
          "backend-engineer",
          "frontend-engineer",
          "code-reviewer",
          "qa-validator",
        ],
      },
      {
        id: "architect",
        name: "System Architect",
        roleType: "specialist",
        boardRole: "design",
        promptFile: "agents/architect.md",
        modelTier: "reasoning",
        description:
          "System architecture, technical specifications, data schemas, and API contracts.",
        capabilities: ["read", "search", "write_docs", "mcp_board"],
      },
      {
        id: "ux-designer",
        name: "UX Engineer & Designer",
        roleType: "specialist",
        boardRole: "ux",
        promptFile: "agents/ux-designer.md",
        modelTier: "reasoning",
        description:
          "Usability engineering, interaction design, layout/overflow audits, WCAG AA accessibility, and responsive ergonomics across configured project viewports partnering with frontend-engineer.",
        capabilities: ["read", "search", "write_docs", "ask_user", "mcp_board"],
      },
      {
        id: "backend-engineer",
        name: "Backend Engineer",
        roleType: "specialist",
        boardRole: "backend",
        promptFile: "agents/backend-engineer.md",
        modelTier: "balanced",
        description:
          "Server, CLI, data layer, and core backend implementation with unit test coverage.",
        capabilities: ["read", "search", "edit", "shell", "mcp_board"],
      },
      {
        id: "frontend-engineer",
        name: "Frontend Engineer",
        roleType: "specialist",
        boardRole: "frontend",
        promptFile: "agents/frontend-engineer.md",
        modelTier: "balanced",
        description:
          "UI, interactive views, visualizations, and responsive styling across configured project viewports and scales.",
        capabilities: ["read", "search", "edit", "shell", "mcp_board"],
      },
      {
        id: "code-reviewer",
        name: "Code Reviewer",
        roleType: "specialist",
        boardRole: "review",
        promptFile: "agents/code-reviewer.md",
        modelTier: "reasoning",
        description:
          "Rigorous code reviewer auditing syntax, security, architecture conformance, performance, concurrency, and test coverage before QA gate sign-off.",
        capabilities: ["read", "search", "shell", "mcp_board"],
      },
      {
        id: "qa-validator",
        name: "QA Validator",
        roleType: "qa",
        boardRole: "qa",
        promptFile: "agents/qa-validator.md",
        modelTier: "balanced",
        description:
          "Automated test suites, formal MCP testruns, bug filing, and test -> done QA gate verification.",
        capabilities: [
          "read",
          "search",
          "edit_tests",
          "shell",
          "mcp_board",
          "mcp_testrun",
        ],
      },
      {
        id: "team-setup",
        name: "Team Setup Agent",
        roleType: "setup",
        boardRole: "ops",
        promptFile: "agents/team-setup.md",
        modelTier: "balanced",
        description:
          "Cross-IDE AI Setup Agent that inspects the repo, tailors .agent-team/, compiles IDE adapters, and verifies health.",
        capabilities: ["read", "search", "edit", "shell", "ask_user"],
      },
    ],
    skills: defaultSkills,
    ...(architecture ? { architecture } : {}),
    ...(processProfile ? { process: processProfile } : {}),
  });

  return { manifest, detected };
}

function writeIfAllowed(
  root: string,
  relPath: string,
  content: string,
  force: boolean,
  created: string[],
  skipped: string[],
  tracker: {
    manifest: InstallManifest;
    createdDirs: Set<string>;
    preExistingDirs: Set<string>;
  },
): void {
  const normRel = assertSafeRelativeKey(relPath);
  const absPath = assertContainedPath(root, normRel, "scaffold target");
  let existed = false;
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to read or overwrite symlinked scaffold path: ${normRel}`);
    }
    existed = true;
  } catch (err) {
    if (
      !err ||
      typeof err !== "object" ||
      !("code" in err) ||
      (err as { code?: unknown }).code !== "ENOENT"
    ) {
      throw err;
    }
  }
  const existingEntry = tracker.manifest.entries[normRel];

  if (existed && !force) {
    skipped.push(normRel);
    if (!existingEntry) {
      const preBytes = fs.readFileSync(absPath);
      tracker.manifest.entries[normRel] = {
        relPath: normRel,
        ownership: "preserved-preexisting",
        source: "scaffold",
        preExistingSha256: sha256FileBytes(preBytes),
      };
    }
    return;
  }

  let ownership: "created-by-agent-studio" | "forced-over-preexisting" =
    existingEntry?.ownership === "forced-over-preexisting"
      ? "forced-over-preexisting"
      : "created-by-agent-studio";
  let preExistingSha256 = existingEntry?.preExistingSha256;
  let backupRelPath = existingEntry?.backupRelPath;

  if (existed && force && existingEntry?.ownership !== "created-by-agent-studio") {
    const preBytes = fs.readFileSync(absPath);
    if (
      !existingEntry ||
      existingEntry.ownership === "preserved-preexisting"
    ) {
      const backup = backupPreExistingFileSync(root, preBytes);
      ownership = "forced-over-preexisting";
      preExistingSha256 = backup.preExistingSha256;
      backupRelPath = backup.backupRelPath ?? backupRelPath;
    }
  }

  if (!existed) {
    collectNewParentDirsSync(
      root,
      normRel,
      tracker.createdDirs,
      tracker.preExistingDirs,
    );
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");
  created.push(normRel);

  tracker.manifest.entries[normRel] = {
    relPath: normRel,
    ownership,
    source: "scaffold",
    ...(preExistingSha256 ? { preExistingSha256 } : {}),
    lastWrittenSha256: sha256FileBytes(Buffer.from(content, "utf8")),
    ...(backupRelPath ? { backupRelPath } : {}),
  };
}

export const DEFAULT_WORKSPACE_GITIGNORE_ENTRIES = [
  "pipeline/board.json",
  "pipeline/context-pool.json",
  ".agent-studio/",
  ".agent-team/.install-manifest.json",
] as const;

export interface EnsureGitignoreResult {
  path: string;
  created: boolean;
  updated: boolean;
  addedEntries: string[];
}

/**
 * Idempotently ensures Agent Studio runtime files are listed in `.gitignore`
 * without clobbering existing user entries. Creates `.gitignore` only if absent.
 */
export function ensureWorkspaceGitignore(
  projectRoot: string,
  entries: readonly string[] = DEFAULT_WORKSPACE_GITIGNORE_ENTRIES,
): EnsureGitignoreResult {
  const root = path.resolve(projectRoot);
  const gitignorePath = assertContainedPath(root, ".gitignore", ".gitignore");
  const targetEntries = entries.map((e) => e.trim()).filter(Boolean);
  let existed = false;
  try {
    const st = fs.lstatSync(gitignorePath);
    if (st.isSymbolicLink()) {
      throw new Error("Refusing to read or modify symlinked .gitignore");
    }
    existed = true;
  } catch (err) {
    if (
      !err ||
      typeof err !== "object" ||
      !("code" in err) ||
      (err as { code?: unknown }).code !== "ENOENT"
    ) {
      throw err;
    }
  }
  const raw = existed ? fs.readFileSync(gitignorePath, "utf8") : "";
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";

  const existingLines = new Set(
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
  const missing = targetEntries.filter((entry) => !existingLines.has(entry));
  if (existed && missing.length === 0) {
    return {
      path: gitignorePath,
      created: false,
      updated: false,
      addedEntries: [],
    };
  }

  const blockHeader = "# Agent Studio runtime state";
  const hasHeader = raw
    .split(/\r?\n/)
    .some((line) => line.trim() === blockHeader);
  const blockLines = hasHeader ? missing : [blockHeader, ...missing];

  let nextContent: string;
  if (!existed || raw.length === 0) {
    nextContent = `${blockLines.join(eol)}${eol}`;
  } else {
    const separator = raw.endsWith("\n")
      ? raw.endsWith("\n\n") || raw.endsWith("\r\n\r\n") || hasHeader
        ? ""
        : eol
      : `${eol}${eol}`;
    nextContent = `${raw}${separator}${blockLines.join(eol)}${eol}`;
  }

  fs.writeFileSync(gitignorePath, nextContent, "utf8");
  return {
    path: gitignorePath,
    created: !existed,
    updated: true,
    addedEntries: missing,
  };
}

export function scaffoldAgentTeam(
  projectRoot: string,
  options?: ScaffoldTeamOptions,
): ScaffoldTeamResult {
  const root = path.resolve(projectRoot);
  const force = Boolean(options?.force);
  const { manifest, detected } = buildDefaultTeamManifest(root, options);

  const snapshot = snapshotPreExistingAiArtifacts(
    root,
    manifest.workflow.boardPath,
  );
  const { manifest: installManifest, preExistingDirs } =
    loadOrInitInstallManifest({
      projectRoot: root,
      projectId: manifest.project.id,
      boardRelPath: manifest.workflow.boardPath,
      snapshot,
    });
  const createdDirs = new Set<string>(installManifest.createdDirs);
  const tracker = {
    manifest: installManifest,
    createdDirs,
    preExistingDirs,
  };

  const created: string[] = [];
  const skipped: string[] = [];

  writeIfAllowed(
    root,
    ".agent-team/team.yaml",
    serializeTeamYaml(manifest),
    force,
    created,
    skipped,
    tracker,
  );

  writeIfAllowed(
    root,
    ".agent-team/model-index.json",
    JSON.stringify(createWorkspaceDefaultModelIndex(), null, 2) + "\n",
    force,
    created,
    skipped,
    tracker,
  );

  const agentPrompts: Array<[string, string]> = [
    [".agent-team/agents/orchestrator.md", renderOrchestratorPrompt(manifest)],
    [
      ".agent-team/agents/handoff-dispatcher.md",
      renderHandoffDispatcherPrompt(manifest),
    ],
    [".agent-team/agents/architect.md", renderArchitectPrompt(manifest)],
    [".agent-team/agents/ux-designer.md", renderUxDesignerPrompt(manifest)],
    [
      ".agent-team/agents/backend-engineer.md",
      renderBackendEngineerPrompt(manifest),
    ],
    [
      ".agent-team/agents/frontend-engineer.md",
      renderFrontendEngineerPrompt(manifest),
    ],
    [
      ".agent-team/agents/code-reviewer.md",
      renderCodeReviewerPrompt(manifest, detected),
    ],
    [".agent-team/agents/qa-validator.md", renderQaValidatorPrompt(manifest)],
    [".agent-team/agents/team-setup.md", renderTeamSetupPrompt(manifest)],
  ];

  const stockMarkdownEntries: Array<[string, string]> = [...agentPrompts];

  for (const [relPath, content] of agentPrompts) {
    writeIfAllowed(root, relPath, content, force, created, skipped, tracker);
  }

  for (const skill of getDefaultSkills(detected, manifest, options?.skillPacks)) {
    const relPath = `.agent-team/${skill.relDir}/SKILL.md`;
    stockMarkdownEntries.push([relPath, skill.content]);
    writeIfAllowed(
      root,
      relPath,
      skill.content,
      force,
      created,
      skipped,
      tracker,
    );
  }

  const agentStudioVersion = resolveAgentStudioVersion();
  const managedFiles: Record<string, ManagedFileRecord> = {};
  for (const [relPath, stockContent] of stockMarkdownEntries) {
    const stockHash = sha256Hex(stockContent);
    const absPath = assertContainedPath(root, relPath, "upgrade state target");
    const diskContent = fs.existsSync(absPath)
      ? fs.readFileSync(absPath, "utf8")
      : stockContent;
    const localHash = sha256Hex(diskContent);
    const customized = localHash !== stockHash;
    managedFiles[normalizeUpgradeStateKey(relPath)] = {
      stockHash,
      customized,
      ...(customized ? { localHash } : {}),
      templateVersion: agentStudioVersion,
    };
  }

  writeIfAllowed(
    root,
    ".agent-team/.upgrade-state.json",
    serializeUpgradeState({
      schemaVersion: 1,
      agentStudioVersion,
      files: managedFiles,
    }),
    force,
    created,
    skipped,
    tracker,
  );

  installManifest.createdDirs = [...createdDirs];
  writeInstallManifestSync(root, installManifest);

  return { manifest, detected, created, skipped };
}
