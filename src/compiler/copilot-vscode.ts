import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  resolveRoleModel,
  type ResolvedRoleModel,
} from "../models/resolve.js";
import {
  DEFAULT_MODEL_INDEX,
  type ModelIndex,
} from "../schema/model-index.js";
import {
  isHandoffRole,
  resolveCopilotHarness,
  type CopilotHarness,
  type TeamManifest,
} from "../schema/team.js";
import {
  buildCopilotHandoffs,
  mapCapabilitiesToCopilotVsCode,
  resolveEffectiveCapabilities,
} from "./capabilities.js";
import {
  buildPortableHookCommand,
  buildPortableMcpSpec,
} from "./launcher.js";
import { resolveManagedMcpCompanions } from "./mcp-companions.js";
import {
  type CopilotHookRule,
  type ExpectedFile,
  wrapGeneratedMarkdown,
} from "./merge.js";
import {
  buildSkillExpectedFiles,
  loadManifestSkills,
  readRolePrompt,
  renderAssignedSkillsSection,
  renderSharedTeamRules,
  resolveRoleSkillIds,
  serializeFrontmatter,
} from "./shared.js";

export const COPILOT_HOOK_EVENTS_CANONICAL = [
  "sessionStart",
  "userPromptSubmitted",
  "preCompact",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "agentStop",
  "sessionEnd",
] as const;

export const LEGACY_COPILOT_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "PreToolUse",
  "PostToolUse",
  "SubagentStart",
  "SubagentStop",
  "Stop",
] as const;

export const COPILOT_HOOK_EVENTS = COPILOT_HOOK_EVENTS_CANONICAL;

export function buildCopilotHooksMap(
  harness: CopilotHarness = "copilot",
): Record<string, CopilotHookRule[]> {
  const events =
    harness === "legacy-local"
      ? LEGACY_COPILOT_HOOK_EVENTS
      : COPILOT_HOOK_EVENTS_CANONICAL;
  const hooks: Record<string, CopilotHookRule[]> = {};
  for (const eventName of events) {
    hooks[eventName] = [
      {
        type: "command",
        command: buildPortableHookCommand("copilot-vscode", eventName),
        timeoutSec: 5,
      },
    ];
  }
  return hooks;
}

export function buildCopilotHooksConfig(
  harness: CopilotHarness = "copilot",
): Record<string, unknown> {
  const hooks = buildCopilotHooksMap(harness);
  if (harness === "legacy-local") {
    return {
      version: 1,
      managedBy: "agent-studio",
      hooks,
    };
  }
  return {
    version: 1,
    hooks,
  };
}

const DEFAULT_LEARN_DESCRIPTION =
  "Capture durable session learnings (user corrections, bug root causes, invariants, repeated workflows) into AGENTS.md, .agent-team/ agents, or quickref skills and re-sync IDEs.";

const DEFAULT_RETRO_DESCRIPTION =
  "Analyze session telemetry vs workspace baseline, diagnose token/routing/churn/handoff bottlenecks, propose approved improvements to .agent-team/ configs and quickrefs, and persist compact retrospective learnings.";

const DEFAULT_HANDOFF_DESCRIPTION =
  "Inspect pending context handoffs or splits on the Agile Board, pack prefix-first continuation briefs via board handoff_pack and context_pool, and dispatch fresh workers respecting per-IDE nesting and native compact rules.";

function extractFrontmatterDescription(frontmatter?: string): string | undefined {
  if (!frontmatter || !frontmatter.trim()) return undefined;
  try {
    const parsed = parseYaml(frontmatter);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).description === "string"
    ) {
      const desc = (
        (parsed as Record<string, unknown>).description as string
      ).trim();
      return desc.length > 0 ? desc : undefined;
    }
  } catch {
    // Fall back to default description when frontmatter YAML is invalid.
  }
  return undefined;
}

function renderCopilotSkillPrompt(
  body: string,
  frontmatter: string | undefined,
  fallbackDescription: string,
): string {
  const description =
    extractFrontmatterDescription(frontmatter) ?? fallbackDescription;
  const promptFm = serializeFrontmatter({
    description,
    agent: "agent",
  });
  return wrapGeneratedMarkdown(body, promptFm);
}

/**
 * Renders the SHA-256-wrapped VS Code Copilot prompt file (`learn.prompt.md`)
 * with `description` and `agent: "agent"` frontmatter from the `learn` skill.
 */
export function renderCopilotLearnPrompt(
  body: string,
  frontmatter?: string,
): string {
  return renderCopilotSkillPrompt(body, frontmatter, DEFAULT_LEARN_DESCRIPTION);
}

/**
 * Renders the SHA-256-wrapped VS Code Copilot prompt file (`retro.prompt.md`)
 * with `description` and `agent: "agent"` frontmatter from the `session-retrospective` skill.
 */
export function renderCopilotRetroPrompt(
  body: string,
  frontmatter?: string,
): string {
  return renderCopilotSkillPrompt(body, frontmatter, DEFAULT_RETRO_DESCRIPTION);
}

/**
 * Renders the SHA-256-wrapped VS Code Copilot prompt file (`handoff.prompt.md`)
 * with `description` and `agent: "agent"` frontmatter from the `handoff` skill.
 */
export function renderCopilotHandoffPrompt(
  body: string,
  frontmatter?: string,
): string {
  return renderCopilotSkillPrompt(
    body,
    frontmatter,
    DEFAULT_HANDOFF_DESCRIPTION,
  );
}

export function compileCopilotVsCode(
  projectRoot: string,
  manifest: TeamManifest,
  modelIndex: ModelIndex = DEFAULT_MODEL_INDEX,
): ExpectedFile[] {
  const root = path.resolve(projectRoot);
  const harness = resolveCopilotHarness(manifest);
  const files: ExpectedFile[] = [];
  const loadedSkills = loadManifestSkills(root, manifest);
  const skillsById = new Map(loadedSkills.map((s) => [s.id, s]));

  const resolvedByRoleId = new Map<string, ResolvedRoleModel>();
  for (const role of manifest.roster) {
    resolvedByRoleId.set(
      role.id,
      resolveRoleModel(manifest, role, "copilot-vscode", modelIndex),
    );
  }
  const includeHandoffModels = Boolean(
    manifest.workflow.modelRouting?.copilotHandoffModels,
  );

  for (const role of manifest.roster) {
    const effectiveCaps = resolveEffectiveCapabilities(
      role,
      manifest.workflow.enforcement,
    );
    const tools = mapCapabilitiesToCopilotVsCode(effectiveCaps, { harness });
    const resolvedModel = resolvedByRoleId.get(role.id)!;

    const fmObj: Record<string, unknown> = {
      name: role.name,
      description: role.description ?? `${role.name} (${role.boardRole})`,
      ...(!resolvedModel.omit && resolvedModel.frontmatterModel !== undefined
        ? { model: resolvedModel.frontmatterModel }
        : {}),
      ...(!resolvedModel.omit && resolvedModel.copilotPolicy
        ? { "model-policy": resolvedModel.copilotPolicy }
        : {}),
      tools,
      ...(harness === "copilot"
        ? {
            "user-invocable":
              role.userInvocable ??
              (role.roleType === "orchestrator" ||
                role.roleType === "setup" ||
                isHandoffRole(role)),
            "disable-model-invocation": role.disableModelInvocation ?? false,
          }
        : {}),
    };
    if (harness === "legacy-local") {
      const handoffs = buildCopilotHandoffs(role, manifest.roster, {
        includeModels: includeHandoffModels,
        resolvedByRoleId,
      });
      if (handoffs.length > 0) {
        fmObj.handoffs = handoffs;
      }
    }

    const basePromptBody = readRolePrompt(root, role);
    const assignedSkillIds = resolveRoleSkillIds(role, manifest);
    const promptBody =
      assignedSkillIds !== null
        ? `${basePromptBody.trimEnd()}\n\n${renderAssignedSkillsSection(assignedSkillIds, skillsById)}`
        : basePromptBody;
    files.push({
      relPath: `.github/agents/${role.id}.agent.md`,
      ide: "copilot-vscode",
      kind: "generated",
      content: wrapGeneratedMarkdown(promptBody, serializeFrontmatter(fmObj)),
    });
  }

  for (const skill of loadedSkills) {
    files.push(
      ...buildSkillExpectedFiles(skill, ".github/skills", "copilot-vscode"),
    );
    if (harness === "legacy-local" && skill.id === "learn") {
      files.push({
        relPath: ".github/prompts/learn.prompt.md",
        ide: "copilot-vscode",
        kind: "generated",
        content: renderCopilotLearnPrompt(skill.body, skill.frontmatter),
      });
    }
    if (harness === "legacy-local" && skill.id === "session-retrospective") {
      files.push({
        relPath: ".github/prompts/retro.prompt.md",
        ide: "copilot-vscode",
        kind: "generated",
        content: renderCopilotRetroPrompt(skill.body, skill.frontmatter),
      });
    }
    if (harness === "legacy-local" && skill.id === "handoff") {
      files.push({
        relPath: ".github/prompts/handoff.prompt.md",
        ide: "copilot-vscode",
        kind: "generated",
        content: renderCopilotHandoffPrompt(skill.body, skill.frontmatter),
      });
    }
  }

  files.push({
    relPath: ".github/copilot-instructions.md",
    ide: "copilot-vscode",
    kind: "managed-markdown",
    blockContent: renderSharedTeamRules(manifest, modelIndex),
  });

  const companions = resolveManagedMcpCompanions(
    manifest,
    harness === "copilot",
  );

  if (harness === "legacy-local") {
    files.push({
      relPath: ".vscode/mcp.json",
      ide: "copilot-vscode",
      kind: "json-merge",
      patch: {
        servers: {
          "agent-studio": {
            type: "stdio",
            ...buildPortableMcpSpec(),
          },
          ...companions.addLegacyServers,
        },
        ...(Object.keys(companions.removeLegacyServerCandidates).length > 0
          ? { removeServersIfMatch: companions.removeLegacyServerCandidates }
          : {}),
      },
    });
  } else {
    files.push({
      relPath: ".mcp.json",
      ide: "copilot-vscode",
      kind: "json-merge",
      patch: {
        mcpServers: {
          "agent-studio": {
            type: "stdio",
            ...buildPortableMcpSpec(),
            tools: ["*"],
          },
          ...companions.addMcpServers,
        },
        ...(Object.keys(companions.removeMcpServerCandidates).length > 0
          ? { removeMcpServersIfMatch: companions.removeMcpServerCandidates }
          : {}),
      },
    });
  }

  files.push({
    relPath: ".github/hooks/agent-studio.json",
    ide: "copilot-vscode",
    kind: "json-merge",
    patch:
      harness === "legacy-local"
        ? {
            topLevelDefaults: {
              version: 1,
              managedBy: "agent-studio",
            },
            pruneManagedHookEvents: COPILOT_HOOK_EVENTS_CANONICAL,
            hooks: buildCopilotHooksMap("legacy-local"),
          }
        : {
            topLevelDefaults: {
              version: 1,
            },
            removeTopLevelIfEqual: {
              managedBy: "agent-studio",
            },
            pruneManagedHookEvents: LEGACY_COPILOT_HOOK_EVENTS,
            hooks: buildCopilotHooksMap("copilot"),
          },
  });

  return files;
}
