import fs from "node:fs";
import path from "node:path";
import { resolveEffectiveModelIndex } from "../models/store.js";
import type { ModelIndex } from "../schema/model-index.js";
import {
  parseTeamYaml,
  type IdeTarget,
  type TeamManifest,
} from "../schema/team.js";
import { compileAntigravity } from "./antigravity.js";
import { compileClaudeCode } from "./claude-code.js";
import { compileCopilotVsCode } from "./copilot-vscode.js";
import { coalesceExpectedFiles, type ExpectedFile } from "./merge.js";
import { assertContainedPath } from "./shared.js";

export interface CompileOptions {
  ides?: IdeTarget[];
  manifest?: TeamManifest;
  /** Opt-in to include Layer 1 (~/.agent-studio/model-index.json). Default false for CI determinism. */
  useGlobalIndex?: boolean;
  /** Optional explicit pre-resolved ModelIndex override. */
  modelIndex?: ModelIndex;
  /** Overwrite user-modified or unmarked compiled files when true. */
  force?: boolean;
  /** Run surgical legacy artifact cleanup (default true when harness === "copilot"). */
  cleanLegacy?: boolean;
}

export interface SkippedModifiedEntry {
  path: string;
  ide: IdeTarget;
  reason: string;
}

export interface CompileResult {
  projectRoot: string;
  projectId: string;
  targets: IdeTarget[];
  written: string[];
  merged: string[];
  unchanged: string[];
  skippedModified: SkippedModifiedEntry[];
  cleanedLegacy: string[];
  cleanedStale?: string[];
  warnings: string[];
  totalFiles: number;
}

export function loadTeamManifest(projectRoot: string): TeamManifest {
  const root = path.resolve(projectRoot);
  const teamYamlPath = assertContainedPath(
    root,
    ".agent-team/team.yaml",
    "team.yaml",
  );
  if (!fs.existsSync(teamYamlPath)) {
    throw new Error(
      `Missing canonical team manifest: ${teamYamlPath}. Run "agent-studio init" first.`,
    );
  }
  const raw = fs.readFileSync(teamYamlPath, "utf8");
  return parseTeamYaml(raw);
}

export function planCompiledFiles(
  projectRoot: string,
  options?: CompileOptions,
): {
  manifest: TeamManifest;
  targets: IdeTarget[];
  files: ExpectedFile[];
  modelIndex: ModelIndex;
} {
  const root = path.resolve(projectRoot);
  const manifest = options?.manifest ?? loadTeamManifest(root);
  const modelIndex =
    options?.modelIndex ??
    resolveEffectiveModelIndex({
      projectRoot: root,
      useGlobal: options?.useGlobalIndex === true,
    });
  const targets: IdeTarget[] =
    options?.ides && options.ides.length > 0 ? options.ides : manifest.targets;

  const files: ExpectedFile[] = [];

  if (targets.includes("antigravity")) {
    files.push(...compileAntigravity(root, manifest, modelIndex));
  }
  if (targets.includes("claude-code")) {
    files.push(...compileClaudeCode(root, manifest, modelIndex));
  }
  if (targets.includes("copilot-vscode")) {
    files.push(...compileCopilotVsCode(root, manifest, modelIndex));
  }

  return {
    manifest,
    targets,
    files: coalesceExpectedFiles(files),
    modelIndex,
  };
}
