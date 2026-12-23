import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readGlobalInstallManifestSync,
  sha256FileBytes,
  writeGlobalInstallManifestSync,
  type GlobalInstallManifest,
} from "../schema/install-manifest.js";
import type { CopilotHarness, IdeTarget } from "../schema/team.js";
import { resolveAgentStudioVersion } from "../schema/upgrade-state.js";
import {
  renderHandoffDispatcherPrompt,
  renderTeamSetupPrompt,
} from "../templates/prompts.js";
import { getDefaultSkills } from "../templates/skills.js";
import {
  mapCapabilitiesToAntigravity,
  mapCapabilitiesToClaudeCode,
  mapCapabilitiesToCopilotVsCode,
} from "./capabilities.js";
import {
  renderCopilotHandoffPrompt,
  renderCopilotLearnPrompt,
  renderCopilotRetroPrompt,
} from "./copilot-vscode.js";
import {
  extractGeneratedHash,
  verifyGeneratedMarkdownHash,
  wrapGeneratedMarkdown,
} from "./merge.js";
import { serializeFrontmatter, splitFrontmatter } from "./shared.js";

export interface GlobalInstallOptions {
  ides?: IdeTarget[];
  homeDir?: string;
  vscodeUserDir?: string;
  copilotHomeDir?: string;
  harness?: CopilotHarness;
}

export interface GlobalInstallResult {
  homeDir: string;
  copilotHomeDir: string;
  targets: IdeTarget[];
  installedFiles: string[];
  cleanedLegacy: string[];
  warnings: string[];
}

export function resolveEffectiveHomeDir(explicitHome?: string): {
  homeDir: string;
  isOverridden: boolean;
} {
  if (explicitHome?.trim()) {
    return { homeDir: path.resolve(explicitHome.trim()), isOverridden: true };
  }
  const envHome = process.env.HOME?.trim();
  if (envHome) {
    return { homeDir: path.resolve(envHome), isOverridden: true };
  }
  const studioHome = process.env.AGENT_STUDIO_HOME?.trim();
  if (studioHome) {
    const resolved = path.resolve(studioHome);
    const base = path.basename(resolved);
    const derived =
      base === ".agent-studio" ? path.dirname(resolved) : resolved;
    return { homeDir: derived, isOverridden: true };
  }
  return { homeDir: os.homedir(), isOverridden: false };
}

export function resolveVsCodeUserDir(
  homeDir: string,
  isOverridden: boolean,
  explicitVsCodeUserDir?: string,
): string {
  if (explicitVsCodeUserDir?.trim()) {
    return path.resolve(explicitVsCodeUserDir.trim());
  }
  const envDir = process.env.VSCODE_USER_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  if (process.platform === "win32") {
    if (!isOverridden && process.env.APPDATA?.trim()) {
      return path.join(process.env.APPDATA.trim(), "Code", "User");
    }
    return path.join(homeDir, "AppData", "Roaming", "Code", "User");
  }
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Code", "User");
  }
  return path.join(homeDir, ".config", "Code", "User");
}

export function resolveCopilotHomeDir(
  homeDir: string,
  explicitCopilotHome?: string,
): string {
  if (explicitCopilotHome?.trim()) {
    return path.resolve(explicitCopilotHome.trim());
  }
  const envDir = process.env.COPILOT_HOME?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(homeDir, ".copilot");
}

export interface IdePresenceInfo {
  ide: IdeTarget;
  installed: boolean;
  detectedPaths: string[];
  telemetryDir: string;
  telemetryDirExists: boolean;
}

export function getTelemetryPaths(
  homeDir: string,
  isOverridden: boolean,
): Record<IdeTarget, string> {
  const agyBrain =
    process.env.ANTIGRAVITY_BRAIN_DIR?.trim() ||
    path.join(homeDir, ".gemini", "antigravity", "brain");
  const claudeProjects =
    process.env.CLAUDE_PROJECTS_DIR?.trim() ||
    path.join(homeDir, ".claude", "projects");
  const vscodeUserDir = resolveVsCodeUserDir(homeDir, isOverridden);
  const vscodeStorage =
    process.env.VSCODE_STORAGE_DIR?.trim() ||
    path.join(vscodeUserDir, "workspaceStorage");

  return {
    antigravity: path.resolve(agyBrain),
    "claude-code": path.resolve(claudeProjects),
    "copilot-vscode": path.resolve(vscodeStorage),
  };
}

export function detectInstalledIdes(options?: {
  homeDir?: string;
}): Record<IdeTarget, IdePresenceInfo> {
  const { homeDir, isOverridden } = resolveEffectiveHomeDir(options?.homeDir);
  const telemetryPaths = getTelemetryPaths(homeDir, isOverridden);
  const vscodeUserDir = resolveVsCodeUserDir(homeDir, isOverridden);
  const copilotHomeDir = resolveCopilotHomeDir(homeDir);

  const agyCandidates = [
    path.join(homeDir, ".gemini", "antigravity"),
    path.join(homeDir, ".gemini", "config", "plugins"),
    telemetryPaths.antigravity,
  ];
  const agyDetected = agyCandidates.filter((p) => fs.existsSync(p));

  const claudeCandidates = [
    path.join(homeDir, ".claude"),
    telemetryPaths["claude-code"],
  ];
  const claudeDetected = claudeCandidates.filter((p) => fs.existsSync(p));

  const vscodeCandidates = [
    copilotHomeDir,
    vscodeUserDir,
    telemetryPaths["copilot-vscode"],
  ];
  const vscodeDetected = vscodeCandidates.filter((p) => fs.existsSync(p));

  return {
    antigravity: {
      ide: "antigravity",
      installed: agyDetected.length > 0,
      detectedPaths: agyDetected,
      telemetryDir: telemetryPaths.antigravity,
      telemetryDirExists: fs.existsSync(telemetryPaths.antigravity),
    },
    "claude-code": {
      ide: "claude-code",
      installed: claudeDetected.length > 0,
      detectedPaths: claudeDetected,
      telemetryDir: telemetryPaths["claude-code"],
      telemetryDirExists: fs.existsSync(telemetryPaths["claude-code"]),
    },
    "copilot-vscode": {
      ide: "copilot-vscode",
      installed: vscodeDetected.length > 0,
      detectedPaths: vscodeDetected,
      telemetryDir: telemetryPaths["copilot-vscode"],
      telemetryDirExists:
        fs.existsSync(telemetryPaths["copilot-vscode"]) ||
        fs.existsSync(path.join(copilotHomeDir, "session-state")),
    },
  };
}

function lstatSyncOrNull(targetPath: string): fs.Stats | null {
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

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return (
    rel === "" ||
    (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
  );
}

function assertNoSymlinksUnderRoot(
  targetPath: string,
  rootDir: string,
  options?: { expectFile?: boolean },
): void {
  const absTarget = path.resolve(targetPath);
  const absRoot = path.resolve(rootDir);
  const dirsToCheck: string[] = [];

  if (isWithinDir(absTarget, absRoot)) {
    dirsToCheck.push(absRoot);
    const parentRel = path.relative(absRoot, path.dirname(absTarget));
    if (parentRel && parentRel !== ".") {
      let curr = absRoot;
      for (const seg of parentRel.split(path.sep)) {
        if (!seg || seg === ".") continue;
        curr = path.join(curr, seg);
        dirsToCheck.push(curr);
      }
    }
  } else {
    dirsToCheck.push(path.dirname(absTarget));
  }

  for (const dir of dirsToCheck) {
    const st = lstatSyncOrNull(dir);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing to traverse symlinked directory in global install: ${dir}`,
      );
    }
    if (!st.isDirectory()) {
      throw new Error(
        `Refusing to traverse non-directory path in global install: ${dir}`,
      );
    }
  }

  const leafSt = lstatSyncOrNull(absTarget);
  if (leafSt) {
    if (leafSt.isSymbolicLink()) {
      throw new Error(
        `Refusing to access symlinked destination in global install: ${absTarget}`,
      );
    }
    if (options?.expectFile && !leafSt.isFile()) {
      throw new Error(
        `Refusing to access non-file destination in global install: ${absTarget}`,
      );
    }
  }
}

function trackNewParentDirs(dirPath: string, stopAtDir: string, createdDirs: Set<string>): void {
  let curr = path.resolve(dirPath);
  const stop = path.resolve(stopAtDir);
  while (curr !== stop && curr !== path.dirname(curr)) {
    if (!fs.existsSync(curr)) {
      createdDirs.add(curr);
    }
    curr = path.dirname(curr);
  }
}

function writeFileEnsureDir(
  filePath: string,
  content: string,
  tracker?: {
    homeDir: string;
    targetRoot?: string;
    manifest: GlobalInstallManifest;
    createdDirs: Set<string>;
    ide: IdeTarget;
  },
): string {
  const absPath = path.resolve(filePath);
  const checkRoot = tracker
    ? tracker.targetRoot && !isWithinDir(absPath, tracker.homeDir)
      ? tracker.targetRoot
      : tracker.homeDir
    : path.dirname(absPath);
  assertNoSymlinksUnderRoot(absPath, checkRoot, { expectFile: true });
  if (tracker) {
    trackNewParentDirs(path.dirname(absPath), checkRoot, tracker.createdDirs);
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  assertNoSymlinksUnderRoot(absPath, checkRoot, { expectFile: true });
  fs.writeFileSync(absPath, content, "utf8");
  if (tracker) {
    tracker.manifest.entries[absPath] = {
      absPath,
      ownership: "created-by-agent-studio",
      source: "global-setup",
      ide: tracker.ide,
      lastWrittenSha256: sha256FileBytes(Buffer.from(content, "utf8")),
    };
  }
  return absPath;
}

function extractSkillParts(
  defaultSkills: ReturnType<typeof getDefaultSkills>,
  id: string,
  fallbackFrontmatter: Record<string, unknown>,
  fallbackBody: string,
): { frontmatter: string; body: string } {
  const skill = defaultSkills.find((s) => s.id === id);
  if (skill) {
    const parts = splitFrontmatter(skill.content);
    return {
      frontmatter: parts.frontmatter ?? serializeFrontmatter(fallbackFrontmatter),
      body: parts.body,
    };
  }
  return {
    frontmatter: serializeFrontmatter(fallbackFrontmatter),
    body: fallbackBody,
  };
}

export function installGlobalSetupAgent(
  options?: GlobalInstallOptions,
): GlobalInstallResult {
  const { homeDir, isOverridden } = resolveEffectiveHomeDir(options?.homeDir);
  const copilotHomeDir = resolveCopilotHomeDir(
    homeDir,
    options?.copilotHomeDir,
  );
  const harness: CopilotHarness = options?.harness ?? "copilot";
  const targets: IdeTarget[] =
    options?.ides && options.ides.length > 0
      ? options.ides
      : ["antigravity", "claude-code", "copilot-vscode"];

  const installedFiles: string[] = [];
  const cleanedLegacy: string[] = [];
  const warnings: string[] = [];

  let existingGlobalManifest: GlobalInstallManifest | null = null;
  try {
    existingGlobalManifest = readGlobalInstallManifestSync(options?.homeDir);
  } catch {
    existingGlobalManifest = null;
  }
  const globalManifest: GlobalInstallManifest = existingGlobalManifest
    ? {
        schemaVersion: 1,
        agentStudioVersion: resolveAgentStudioVersion(),
        createdDirs: [...existingGlobalManifest.createdDirs],
        entries: { ...existingGlobalManifest.entries },
      }
    : {
        schemaVersion: 1,
        agentStudioVersion: resolveAgentStudioVersion(),
        createdDirs: [],
        entries: {},
      };
  const createdDirs = new Set<string>(globalManifest.createdDirs);
  const writeTracked = (
    filePath: string,
    content: string,
    ide: IdeTarget,
    targetRoot?: string,
  ): string =>
    writeFileEnsureDir(filePath, content, {
      homeDir,
      targetRoot,
      manifest: globalManifest,
      createdDirs,
      ide,
    });
  const setupPrompt = renderTeamSetupPrompt();
  const handoffPrompt = renderHandoffDispatcherPrompt();
  const defaultSkills = getDefaultSkills();
  const skillParts = extractSkillParts(
    defaultSkills,
    "team-setup",
    {
      name: "team-setup",
      description: "Onboard any repository to Agent Studio.",
    },
    "# Team Setup Skill\n",
  );
  const handoffParts = extractSkillParts(
    defaultSkills,
    "handoff",
    {
      name: "handoff",
      description:
        "Checkpoint context-budget handoffs, inspect pending handoff/split queues via board handoff_pack, and dispatch fresh-context workers via handoff-dispatcher.",
      "argument-hint": "[optional itemId or queue]",
    },
    "# Context Handoff & Dispatcher Playbook (`/handoff`)\n",
  );
  const learnParts = extractSkillParts(
    defaultSkills,
    "learn",
    {
      name: "learn",
      description:
        "Capture durable session learnings (user corrections, bug root causes, invariants, repeated workflows) into AGENTS.md, .agent-team/ agents, or quickref skills and re-sync IDEs.",
      "argument-hint": "[optional focus]",
      "disable-model-invocation": true,
    },
    "# Session Learning & Knowledge Capture (`/learn`)\n",
  );
  const grillMeParts = extractSkillParts(
    defaultSkills,
    "grill-me",
    {
      name: "grill-me",
      description:
        "Relentlessly interview the user about every branch of a plan, architecture, or design until reaching shared understanding, routing all questions through Agent Studio's ask_human override.",
      "argument-hint": "[topic, plan, or design to interrogate]",
    },
    "# Plan & Design Interrogation (`/grill-me`)\n",
  );
  const wayfinderParts = extractSkillParts(
    defaultSkills,
    "wayfinder",
    {
      name: "wayfinder",
      description:
        "Opt-in multi-session discovery map for large, ambiguous initiatives (fog of war) — tracks decisions, research, prototypes, and grilling frontiers locally via docs/discovery/ and context_pool until ready for architecture-spec.",
      "argument-hint": "[loose idea or docs/discovery/<slug>-map.md]",
      "disable-model-invocation": true,
    },
    "# Wayfinder — Multi-Session Discovery Map (`/wayfinder`)\n",
  );
  const retroParts = extractSkillParts(
    defaultSkills,
    "session-retrospective",
    {
      name: "session-retrospective",
      description:
        "Analyze session telemetry vs workspace baseline, diagnose token/routing/churn/handoff bottlenecks, propose approved improvements to .agent-team/ configs and quickrefs, and persist compact retrospective learnings.",
      "argument-hint": "[optional sessionId or focus]",
    },
    "# Session Retrospective (`/session-retrospective`)\n",
  );

  const setupCapabilities = [
    "read",
    "search",
    "edit",
    "shell",
    "ask_user",
  ] as const;
  const handoffCapabilities = [
    "read",
    "search",
    "delegate",
    "mcp_board",
    "mcp_context_pool",
  ] as const;

  if (targets.includes("antigravity")) {
    const pluginRoot = path.join(
      homeDir,
      ".gemini",
      "config",
      "plugins",
      "agent-studio",
    );
    const agyTools = mapCapabilitiesToAntigravity([...setupCapabilities]);
    const agyHandoffTools = mapCapabilitiesToAntigravity(
      [...handoffCapabilities],
      { readOnly: true },
    );

    const pluginJson = {
      name: "agent-studio",
      displayName: "Agent Studio Global Bootstrapper",
      version: "1.0.0",
      description:
        "Global cross-project Agent Studio onboarding (team-setup) and read-only handoff dispatcher (handoff-dispatcher) agents and skills.",
      suggestedPrompts: [
        "Use team-setup to onboard this repository to Agent Studio",
        "Use handoff-dispatcher to inspect and resume pending board handoffs or splits",
      ],
    };

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "plugin.json"),
        JSON.stringify(pluginJson, null, 2) + "\n",
        "antigravity",
      ),
    );

    const agyFm = serializeFrontmatter({
      name: "team-setup",
      description:
        "Cross-IDE AI Setup Agent that inspects any repository, tailors .agent-team/, compiles IDE adapters, and verifies health.",
      model: "inherit",
      mainAgent: true,
      subagent: true,
      inheritCustomizations: true,
      inheritMcp: agyTools.inheritMcp,
      tools: agyTools.tools,
    });
    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "agents", "team-setup.md"),
        wrapGeneratedMarkdown(setupPrompt, agyFm),
        "antigravity",
      ),
    );

    const agyHandoffFm = serializeFrontmatter({
      name: "handoff-dispatcher",
      description:
        "Dedicated read-only context handoff and task-split dispatcher that packs prefix-first continuation briefs via board handoff_pack and context_pool.",
      model: "flash",
      mainAgent: true,
      subagent: true,
      inheritCustomizations: true,
      inheritMcp: agyHandoffTools.inheritMcp,
      tools: agyHandoffTools.tools,
    });
    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "agents", "handoff-dispatcher.md"),
        wrapGeneratedMarkdown(handoffPrompt, agyHandoffFm),
        "antigravity",
      ),
    );

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "skills", "team-setup", "SKILL.md"),
        wrapGeneratedMarkdown(skillParts.body, skillParts.frontmatter),
        "antigravity",
      ),
    );

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "skills", "handoff", "SKILL.md"),
        wrapGeneratedMarkdown(handoffParts.body, handoffParts.frontmatter),
        "antigravity",
      ),
    );

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "skills", "learn", "SKILL.md"),
        wrapGeneratedMarkdown(learnParts.body, learnParts.frontmatter),
        "antigravity",
      ),
    );

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "skills", "grill-me", "SKILL.md"),
        wrapGeneratedMarkdown(grillMeParts.body, grillMeParts.frontmatter),
        "antigravity",
      ),
    );

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "skills", "wayfinder", "SKILL.md"),
        wrapGeneratedMarkdown(wayfinderParts.body, wayfinderParts.frontmatter),
        "antigravity",
      ),
    );

    installedFiles.push(
      writeTracked(
        path.join(pluginRoot, "skills", "session-retrospective", "SKILL.md"),
        wrapGeneratedMarkdown(retroParts.body, retroParts.frontmatter),
        "antigravity",
      ),
    );
  }

  if (targets.includes("claude-code")) {
    const claudeDir = path.join(homeDir, ".claude");
    const ccTools = mapCapabilitiesToClaudeCode([...setupCapabilities]);
    const ccHandoffTools = mapCapabilitiesToClaudeCode([...handoffCapabilities]);
    const ccFm = serializeFrontmatter({
      name: "team-setup",
      description:
        "Cross-IDE AI Setup Agent that inspects any repository, tailors .agent-team/, compiles IDE adapters, and verifies health.",
      model: "inherit",
      tools: ccTools,
    });
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "agents", "team-setup.md"),
        wrapGeneratedMarkdown(setupPrompt, ccFm),
        "claude-code",
      ),
    );
    const ccHandoffFm = serializeFrontmatter({
      name: "handoff-dispatcher",
      description:
        "Dedicated read-only context handoff and task-split dispatcher for top-level resume (claude --agent handoff-dispatcher) or subagent brief/split compilation.",
      model: "sonnet",
      tools: ccHandoffTools,
    });
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "agents", "handoff-dispatcher.md"),
        wrapGeneratedMarkdown(handoffPrompt, ccHandoffFm),
        "claude-code",
      ),
    );
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "skills", "team-setup", "SKILL.md"),
        wrapGeneratedMarkdown(skillParts.body, skillParts.frontmatter),
        "claude-code",
      ),
    );
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "skills", "handoff", "SKILL.md"),
        wrapGeneratedMarkdown(handoffParts.body, handoffParts.frontmatter),
        "claude-code",
      ),
    );
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "skills", "learn", "SKILL.md"),
        wrapGeneratedMarkdown(learnParts.body, learnParts.frontmatter),
        "claude-code",
      ),
    );
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "skills", "grill-me", "SKILL.md"),
        wrapGeneratedMarkdown(grillMeParts.body, grillMeParts.frontmatter),
        "claude-code",
      ),
    );
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "skills", "wayfinder", "SKILL.md"),
        wrapGeneratedMarkdown(wayfinderParts.body, wayfinderParts.frontmatter),
        "claude-code",
      ),
    );
    installedFiles.push(
      writeTracked(
        path.join(claudeDir, "skills", "session-retrospective", "SKILL.md"),
        wrapGeneratedMarkdown(retroParts.body, retroParts.frontmatter),
        "claude-code",
      ),
    );
  }

  if (targets.includes("copilot-vscode")) {
    const vscodeUserDir = resolveVsCodeUserDir(
      homeDir,
      isOverridden,
      options?.vscodeUserDir,
    );
    const promptsDir = path.join(vscodeUserDir, "prompts");

    if (harness === "legacy-local") {
      const copilotTools = mapCapabilitiesToCopilotVsCode([...setupCapabilities], {
        harness: "legacy-local",
      });
      const copilotHandoffTools = mapCapabilitiesToCopilotVsCode(
        [...handoffCapabilities],
        { harness: "legacy-local" },
      );
      const copilotFm = serializeFrontmatter({
        name: "Team Setup Agent",
        description:
          "Cross-IDE AI Setup Agent that inspects any repository, tailors .agent-team/, compiles IDE adapters, and verifies health.",
        tools: copilotTools,
      });
      installedFiles.push(
        writeTracked(
          path.join(promptsDir, "team-setup.agent.md"),
          wrapGeneratedMarkdown(setupPrompt, copilotFm),
          "copilot-vscode",
          vscodeUserDir,
        ),
      );
      const copilotHandoffFm = serializeFrontmatter({
        name: "Handoff Dispatcher",
        description:
          "Dedicated read-only context handoff and task-split dispatcher that packs prefix-first continuation briefs via board handoff_pack and context_pool.",
        tools: copilotHandoffTools,
      });
      installedFiles.push(
        writeTracked(
          path.join(promptsDir, "handoff-dispatcher.agent.md"),
          wrapGeneratedMarkdown(handoffPrompt, copilotHandoffFm),
          "copilot-vscode",
          vscodeUserDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(promptsDir, "team-setup.instructions.md"),
          wrapGeneratedMarkdown(
            skillParts.body,
            serializeFrontmatter({
              name: "team-setup",
              description:
                "Global Agent Studio team onboarding workflow and CLI rules.",
            }),
          ),
          "copilot-vscode",
          vscodeUserDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(promptsDir, "handoff.prompt.md"),
          renderCopilotHandoffPrompt(handoffParts.body, handoffParts.frontmatter),
          "copilot-vscode",
          vscodeUserDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(promptsDir, "learn.prompt.md"),
          renderCopilotLearnPrompt(learnParts.body, learnParts.frontmatter),
          "copilot-vscode",
          vscodeUserDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(promptsDir, "retro.prompt.md"),
          renderCopilotRetroPrompt(retroParts.body, retroParts.frontmatter),
          "copilot-vscode",
          vscodeUserDir,
        ),
      );
    } else {
      const copilotTools = mapCapabilitiesToCopilotVsCode([...setupCapabilities], {
        harness: "copilot",
      });
      const copilotHandoffTools = mapCapabilitiesToCopilotVsCode(
        [...handoffCapabilities],
        { harness: "copilot" },
      );
      const copilotFm = serializeFrontmatter({
        name: "Team Setup Agent",
        description:
          "Cross-IDE AI Setup Agent that inspects any repository, tailors .agent-team/, compiles IDE adapters, and verifies health.",
        tools: copilotTools,
        "user-invocable": true,
        "disable-model-invocation": false,
      });
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "agents", "team-setup.agent.md"),
          wrapGeneratedMarkdown(setupPrompt, copilotFm),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      const copilotHandoffFm = serializeFrontmatter({
        name: "Handoff Dispatcher",
        description:
          "Dedicated read-only context handoff and task-split dispatcher that packs prefix-first continuation briefs via board handoff_pack and context_pool.",
        tools: copilotHandoffTools,
        "user-invocable": true,
        "disable-model-invocation": false,
      });
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "agents", "handoff-dispatcher.agent.md"),
          wrapGeneratedMarkdown(handoffPrompt, copilotHandoffFm),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(
            copilotHomeDir,
            "instructions",
            "team-setup.instructions.md",
          ),
          wrapGeneratedMarkdown(
            skillParts.body,
            serializeFrontmatter({
              name: "team-setup",
              description:
                "Global Agent Studio team onboarding workflow and CLI rules.",
            }),
          ),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "skills", "team-setup", "SKILL.md"),
          wrapGeneratedMarkdown(skillParts.body, skillParts.frontmatter),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "skills", "handoff", "SKILL.md"),
          wrapGeneratedMarkdown(handoffParts.body, handoffParts.frontmatter),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "skills", "learn", "SKILL.md"),
          wrapGeneratedMarkdown(learnParts.body, learnParts.frontmatter),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "skills", "grill-me", "SKILL.md"),
          wrapGeneratedMarkdown(grillMeParts.body, grillMeParts.frontmatter),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(copilotHomeDir, "skills", "wayfinder", "SKILL.md"),
          wrapGeneratedMarkdown(wayfinderParts.body, wayfinderParts.frontmatter),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );
      installedFiles.push(
        writeTracked(
          path.join(
            copilotHomeDir,
            "skills",
            "session-retrospective",
            "SKILL.md",
          ),
          wrapGeneratedMarkdown(retroParts.body, retroParts.frontmatter),
          "copilot-vscode",
          copilotHomeDir,
        ),
      );

      const legacyCleanupRoot = isWithinDir(promptsDir, homeDir)
        ? homeDir
        : vscodeUserDir;
      for (const legacyName of [
        "team-setup.agent.md",
        "team-setup.instructions.md",
        "handoff-dispatcher.agent.md",
        "handoff.prompt.md",
        "learn.prompt.md",
        "retro.prompt.md",
      ]) {
        const legacyPath = path.join(promptsDir, legacyName);
        try {
          assertNoSymlinksUnderRoot(legacyPath, legacyCleanupRoot, {
            expectFile: true,
          });
        } catch (err) {
          warnings.push(
            `Legacy global Copilot file ${legacyPath} failed symlink safety check (${err instanceof Error ? err.message : String(err)}); preserving untouched.`,
          );
          continue;
        }
        if (!lstatSyncOrNull(legacyPath)) continue;
        const raw = fs.readFileSync(legacyPath, "utf8");
        if (
          extractGeneratedHash(raw) !== null &&
          verifyGeneratedMarkdownHash(raw) === true
        ) {
          assertNoSymlinksUnderRoot(legacyPath, legacyCleanupRoot, {
            expectFile: true,
          });
          fs.unlinkSync(legacyPath);
          delete globalManifest.entries[path.resolve(legacyPath)];
          cleanedLegacy.push(legacyPath);
        } else {
          warnings.push(
            `Legacy global Copilot file ${legacyPath} was manually modified or lacks an Agent Studio SHA-256 marker; preserving untouched.`,
          );
        }
      }
    }
  }

  globalManifest.createdDirs = [...createdDirs];
  writeGlobalInstallManifestSync(globalManifest, options?.homeDir);

  return {
    homeDir,
    copilotHomeDir,
    targets,
    installedFiles,
    cleanedLegacy,
    warnings,
  };
}
