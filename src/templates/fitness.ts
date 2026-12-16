import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertContainedPath,
  isSymlinkEscapingBase,
} from "../compiler/shared.js";
import type {
  AppMapSkillId,
  FitnessFunctionsConfig,
  FitnessLinterId,
  FitnessMode,
} from "../schema/methodology.js";
import type { RepoStack } from "./detect.js";

export type FitnessEcosystem =
  | "node"
  | "python"
  | "java"
  | "dotnet"
  | "rust"
  | "go"
  | "generic";

export type RecommendedFitnessLinterId = Exclude<
  FitnessLinterId,
  "auto" | "none" | "custom"
>;

export interface FitnessRecommendation {
  linter: RecommendedFitnessLinterId;
  label: string;
  ecosystem: FitnessEcosystem;
  installed: boolean;
  configPresent: boolean;
  configFiles: string[];
  recommendedMode: FitnessMode;
  recommendedCommand: string;
  installHint: string;
  reason: string;
}

export interface ConfiguredFitnessStatus {
  mode: FitnessMode;
  linter: FitnessLinterId;
  resolvedLinter: FitnessLinterId;
  installed: boolean;
  configPresent: boolean;
  baselinePresent: boolean;
}

export interface FitnessDetectionReport {
  stack: FitnessEcosystem;
  recommendations: FitnessRecommendation[];
  configured?: ConfiguredFitnessStatus;
}

export interface AppMapDetectionOptions {
  configPath?: string;
  goldTracesDir?: string;
  homeDir?: string;
  requiredSkills?: readonly AppMapSkillId[];
}

export interface AppMapDetectionReport {
  configPresent: boolean;
  configPath: string;
  goldTracesPresent: boolean;
  goldTracesDir: string;
  skillsInstalled: AppMapSkillId[];
  missingSkills: AppMapSkillId[];
  skillLocations: Record<string, string[]>;
}

const MAX_MANIFEST_BYTES = 256 * 1024;

const IGNORED_DEPTH1_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "target",
  "bin",
  "obj",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
]);

const DEFAULT_APPMAP_SKILLS: readonly AppMapSkillId[] = [
  "appmap-review",
  "appmap-analyze",
  "appmap-diagram",
];

function isSafeWorkspaceFile(root: string, relPath: string): boolean {
  try {
    const abs = assertContainedPath(root, relPath, "fitness check");
    if (isSymlinkEscapingBase(root, abs)) return false;
    const st = fs.statSync(abs);
    return st.isFile();
  } catch {
    return false;
  }
}

function isSafeWorkspaceDir(root: string, relPath: string): boolean {
  try {
    const abs = assertContainedPath(root, relPath, "fitness dir check");
    if (isSymlinkEscapingBase(root, abs)) return false;
    const st = fs.statSync(abs);
    return st.isDirectory();
  } catch {
    return false;
  }
}

function readSafeText(root: string, relPath: string): string | null {
  try {
    const abs = assertContainedPath(root, relPath, "fitness manifest");
    if (isSymlinkEscapingBase(root, abs)) return null;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (st.size > MAX_MANIFEST_BYTES) {
      const fd = fs.openSync(abs, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_MANIFEST_BYTES);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_MANIFEST_BYTES, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    }
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

function readSafeJsonObject(
  root: string,
  relPath: string,
): Record<string, unknown> | null {
  const raw = readSafeText(root, relPath);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function listDepth1FilesAndDirs(root: string): {
  rootFiles: string[];
  depth1Dirs: string[];
  depth1Files: string[];
} {
  const rootFiles: string[] = [];
  const depth1Dirs: string[] = [];
  const depth1Files: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { rootFiles, depth1Dirs, depth1Files };
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      rootFiles.push(entry.name);
      continue;
    }
    if (
      entry.isDirectory() &&
      !entry.name.startsWith(".") &&
      !IGNORED_DEPTH1_DIRS.has(entry.name)
    ) {
      depth1Dirs.push(entry.name);
      const subAbs = path.join(root, entry.name);
      try {
        const subEntries = fs.readdirSync(subAbs, { withFileTypes: true });
        for (const sub of subEntries) {
          if (sub.isSymbolicLink() || !sub.isFile()) continue;
          depth1Files.push(`${entry.name}/${sub.name}`);
        }
      } catch {
        // Ignore unreadable subdirectory
      }
    }
  }

  rootFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  depth1Dirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  depth1Files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { rootFiles, depth1Dirs, depth1Files };
}

function collectNodeDeps(pkg: Record<string, unknown> | null): Set<string> {
  const deps = new Set<string>();
  if (!pkg) return deps;
  for (const sectionName of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const section = pkg[sectionName];
    if (section && typeof section === "object" && !Array.isArray(section)) {
      for (const name of Object.keys(section as Record<string, unknown>)) {
        deps.add(name.toLowerCase());
      }
    }
  }
  return deps;
}

function detectNodeFitness(root: string): FitnessRecommendation[] {
  const pkg = readSafeJsonObject(root, "package.json");
  if (!pkg) return [];
  const deps = collectNodeDeps(pkg);

  const depcruiseConfigs = [
    ".dependency-cruiser.js",
    ".dependency-cruiser.cjs",
    ".dependency-cruiser.mjs",
    ".dependency-cruiser.json",
  ].filter((f) => isSafeWorkspaceFile(root, f));
  const depcruiseInstalled = deps.has("dependency-cruiser");
  const depcruiseConfigured = depcruiseConfigs.length > 0;

  const eslintConfigs = [
    "eslint.config.js",
    "eslint.config.mjs",
    "eslint.config.cjs",
    "eslint.config.ts",
    ".eslintrc",
    ".eslintrc.js",
    ".eslintrc.cjs",
    ".eslintrc.json",
    ".eslintrc.yml",
    ".eslintrc.yaml",
  ].filter((f) => isSafeWorkspaceFile(root, f));
  if (pkg.eslintConfig && typeof pkg.eslintConfig === "object") {
    eslintConfigs.push("package.json#eslintConfig");
  }
  const boundariesInstalled = deps.has("eslint-plugin-boundaries");
  const hasEslint = deps.has("eslint") || eslintConfigs.length > 0;

  const recs: FitnessRecommendation[] = [
    {
      linter: "dependency-cruiser",
      label: "dependency-cruiser",
      ecosystem: "node",
      installed: depcruiseInstalled,
      configPresent: depcruiseConfigured,
      configFiles: depcruiseConfigs,
      recommendedMode:
        depcruiseInstalled && depcruiseConfigured ? "error" : "warn",
      recommendedCommand: depcruiseConfigs[0]
        ? `npx depcruise src --config ${depcruiseConfigs[0]}`
        : "npx depcruise src --config .dependency-cruiser.js",
      installHint: "npm install -D dependency-cruiser",
      reason: depcruiseConfigured
        ? "Detected existing dependency-cruiser config for module-layer dependency checks."
        : "Recommended default boundary linter for Node/TypeScript layer rules; start in 'warn' mode with a baseline file for legacy repos.",
    },
  ];

  if (boundariesInstalled || hasEslint) {
    recs.push({
      linter: "eslint-plugin-boundaries",
      label: "eslint-plugin-boundaries",
      ecosystem: "node",
      installed: boundariesInstalled,
      configPresent: boundariesInstalled && eslintConfigs.length > 0,
      configFiles: eslintConfigs,
      recommendedMode: "warn",
      recommendedCommand: "npx eslint .",
      installHint: "npm install -D eslint-plugin-boundaries",
      reason: boundariesInstalled
        ? "Detected eslint-plugin-boundaries in project dependencies."
        : "ESLint is configured; eslint-plugin-boundaries can enforce layer imports inside existing lint runs.",
    });
  }

  return recs;
}

function detectPythonFitness(root: string): FitnessRecommendation[] {
  const pyproject = readSafeText(root, "pyproject.toml");
  const setupCfg = readSafeText(root, "setup.cfg");
  const reqTxt = readSafeText(root, "requirements.txt");
  const reqDevTxt = readSafeText(root, "requirements-dev.txt");
  const importLinterCfg = isSafeWorkspaceFile(root, ".importlinter");

  if (!pyproject && !setupCfg && !reqTxt && !reqDevTxt && !importLinterCfg) {
    return [];
  }

  const combined = [
    pyproject ?? "",
    setupCfg ?? "",
    reqTxt ?? "",
    reqDevTxt ?? "",
  ]
    .join("\n")
    .toLowerCase();
  const installed = /\bimport[-_]linter\b/.test(combined);
  const configFiles: string[] = [];
  if (importLinterCfg) configFiles.push(".importlinter");
  if (pyproject && /\[tool\.importlinter\b/i.test(pyproject)) {
    configFiles.push("pyproject.toml");
  }
  if (setupCfg && /\[importlinter\b/i.test(setupCfg)) {
    configFiles.push("setup.cfg");
  }
  const configPresent = configFiles.length > 0;

  return [
    {
      linter: "import-linter",
      label: "import-linter",
      ecosystem: "python",
      installed,
      configPresent,
      configFiles,
      recommendedMode: installed && configPresent ? "error" : "warn",
      recommendedCommand: "lint-imports",
      installHint: "pip install import-linter",
      reason: configPresent
        ? "Detected import-linter configuration for Python architectural contracts."
        : "Recommended static boundary linter for Python packages (layers & forbidden imports).",
    },
  ];
}

function detectJavaFitness(root: string): FitnessRecommendation[] {
  const pom = readSafeText(root, "pom.xml");
  const gradle = readSafeText(root, "build.gradle");
  const gradleKts = readSafeText(root, "build.gradle.kts");

  if (!pom && !gradle && !gradleKts) return [];

  const combined = [pom ?? "", gradle ?? "", gradleKts ?? ""].join("\n");
  const installed = /com\.tngtech\.archunit|archunit/i.test(combined);
  const configFiles: string[] = [];
  if (isSafeWorkspaceFile(root, "archunit.properties")) {
    configFiles.push("archunit.properties");
  }
  if (isSafeWorkspaceFile(root, "src/test/resources/archunit.properties")) {
    configFiles.push("src/test/resources/archunit.properties");
  }
  if (installed) {
    if (pom && /archunit/i.test(pom)) configFiles.push("pom.xml");
    if (gradle && /archunit/i.test(gradle)) configFiles.push("build.gradle");
    if (gradleKts && /archunit/i.test(gradleKts)) {
      configFiles.push("build.gradle.kts");
    }
  }
  const configPresent = configFiles.length > 0;

  return [
    {
      linter: "archunit",
      label: "ArchUnit",
      ecosystem: "java",
      installed,
      configPresent,
      configFiles,
      recommendedMode: installed && configPresent ? "error" : "warn",
      recommendedCommand: pom
        ? "mvn test -Dtest=*ArchitectureTest"
        : "./gradlew test --tests *ArchitectureTest",
      installHint: "Add com.tngtech.archunit:archunit-junit5 test dependency",
      reason: installed
        ? "Detected ArchUnit test dependency in JVM build manifest."
        : "Recommended JVM architecture boundary verifier via JUnit tests.",
    },
  ];
}

function detectDotnetFitness(
  root: string,
  rootFiles: string[],
  depth1Files: string[],
): FitnessRecommendation[] {
  const slnFiles = [...rootFiles, ...depth1Files].filter((f) =>
    f.toLowerCase().endsWith(".sln"),
  );
  const csprojFiles = [...rootFiles, ...depth1Files].filter((f) =>
    f.toLowerCase().endsWith(".csproj"),
  );
  if (slnFiles.length === 0 && csprojFiles.length === 0) return [];

  const inspectedFiles: string[] = [...csprojFiles];
  if (isSafeWorkspaceFile(root, "Directory.Packages.props")) {
    inspectedFiles.push("Directory.Packages.props");
  }

  const configFiles: string[] = [];
  for (const rel of inspectedFiles) {
    const text = readSafeText(root, rel);
    if (text && /NetArchTest/i.test(text)) {
      configFiles.push(rel);
    }
  }
  const installed = configFiles.length > 0;

  return [
    {
      linter: "netarchtest",
      label: "NetArchTest",
      ecosystem: "dotnet",
      installed,
      configPresent: installed,
      configFiles,
      recommendedMode: installed ? "error" : "warn",
      recommendedCommand: "dotnet test --filter Category=Architecture",
      installHint: "dotnet add package NetArchTest.Rules",
      reason: installed
        ? "Detected NetArchTest package reference in .NET project manifest."
        : "Recommended .NET assembly dependency and layer-rule verifier.",
    },
  ];
}

export function detectFitnessEcosystem(
  projectRoot: string,
  stackHint?: RepoStack,
): FitnessEcosystem {
  const root = path.resolve(projectRoot);
  if (isSafeWorkspaceFile(root, "package.json")) return "node";
  if (
    isSafeWorkspaceFile(root, "pyproject.toml") ||
    isSafeWorkspaceFile(root, "setup.cfg") ||
    isSafeWorkspaceFile(root, "requirements.txt") ||
    isSafeWorkspaceFile(root, ".importlinter")
  ) {
    return "python";
  }
  if (
    isSafeWorkspaceFile(root, "pom.xml") ||
    isSafeWorkspaceFile(root, "build.gradle") ||
    isSafeWorkspaceFile(root, "build.gradle.kts")
  ) {
    return "java";
  }
  const { rootFiles, depth1Files } = listDepth1FilesAndDirs(root);
  const hasDotnet = [...rootFiles, ...depth1Files].some((f) => {
    const lower = f.toLowerCase();
    return lower.endsWith(".sln") || lower.endsWith(".csproj");
  });
  if (hasDotnet) return "dotnet";
  if (stackHint && stackHint !== "generic") return stackHint;
  if (isSafeWorkspaceFile(root, "Cargo.toml")) return "rust";
  if (isSafeWorkspaceFile(root, "go.mod")) return "go";
  return "generic";
}

/**
 * Bounded, symlink-safe detection of stack-native static architecture boundary linters.
 * Inspects root manifests and depth-1 entries only (zero unbounded recursion).
 */
export function detectFitnessRecommendations(
  projectRoot: string,
  _stackHint?: RepoStack,
): FitnessRecommendation[] {
  const root = path.resolve(projectRoot);
  const { rootFiles, depth1Files } = listDepth1FilesAndDirs(root);
  return [
    ...detectNodeFitness(root),
    ...detectPythonFitness(root),
    ...detectJavaFitness(root),
    ...detectDotnetFitness(root, rootFiles, depth1Files),
  ];
}

export interface EvaluateFitnessOptions {
  archLayersCount?: number;
}

export function evaluateFitnessStatus(
  projectRoot: string,
  config?: FitnessFunctionsConfig,
  stackHint?: RepoStack,
  options?: EvaluateFitnessOptions,
): FitnessDetectionReport {
  const root = path.resolve(projectRoot);
  const stack = detectFitnessEcosystem(root, stackHint);
  const recommendations = detectFitnessRecommendations(root, stackHint);

  if (!config) {
    return { stack, recommendations };
  }

  let resolvedLinter: FitnessLinterId = config.linter;
  if (resolvedLinter === "auto") {
    const stackRecs = recommendations.filter((r) => r.ecosystem === stack);
    const primary =
      stackRecs.find((r) => r.installed && r.configPresent) ??
      stackRecs.find((r) => r.installed) ??
      stackRecs[0] ??
      recommendations.find((r) => r.installed && r.configPresent) ??
      recommendations.find((r) => r.installed) ??
      recommendations[0];
    resolvedLinter = primary ? primary.linter : "none";
  }

  const matchedRec = recommendations.find((r) => r.linter === resolvedLinter);
  const installed =
    resolvedLinter === "none"
      ? false
      : resolvedLinter === "builtin-ts"
        ? true
        : resolvedLinter === "custom"
          ? Boolean(config.command && config.command.trim().length > 0)
          : Boolean(matchedRec?.installed);
  const configPresent =
    resolvedLinter === "none"
      ? false
      : resolvedLinter === "builtin-ts"
        ? options?.archLayersCount !== undefined
          ? options.archLayersCount > 0
          : true
        : resolvedLinter === "custom"
          ? Boolean(config.command && config.command.trim().length > 0)
          : Boolean(matchedRec?.configPresent);
  const baselinePresent = config.baselineFile
    ? isSafeWorkspaceFile(root, config.baselineFile)
    : false;

  return {
    stack,
    recommendations,
    configured: {
      mode: config.mode,
      linter: config.linter,
      resolvedLinter,
      installed,
      configPresent,
      baselinePresent,
    },
  };
}

function resolveOptionalHomeDir(explicitHome?: string): string | null {
  const candidate =
    explicitHome ??
    process.env.HOME ??
    process.env.USERPROFILE ??
    (() => {
      try {
        return os.homedir();
      } catch {
        return "";
      }
    })();
  if (!candidate || !candidate.trim()) return null;
  try {
    const resolved = path.resolve(candidate);
    const st = fs.statSync(resolved);
    return st.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function isNonEscapingSkillFile(baseRoot: string, relFile: string): boolean {
  try {
    const abs = assertContainedPath(baseRoot, relFile, "appmap skill");
    if (isSymlinkEscapingBase(baseRoot, abs)) return false;
    const st = fs.statSync(abs);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Bounded, symlink-safe detection of AppMap runtime config, gold traces, and
 * installed AppMap skills across workspace and user home directories.
 */
export function detectAppMapAvailability(
  projectRoot: string,
  options?: AppMapDetectionOptions,
): AppMapDetectionReport {
  const root = path.resolve(projectRoot);
  const configPath = options?.configPath ?? "appmap.yml";
  const goldTracesDir = options?.goldTracesDir ?? "gold_traces";
  const requiredSkills = options?.requiredSkills ?? DEFAULT_APPMAP_SKILLS;

  const configPresent = isSafeWorkspaceFile(root, configPath);

  let goldTracesPresent = false;
  const manifestRel = `${goldTracesDir.replace(/\/+$/, "")}/manifest.yaml`;
  if (isSafeWorkspaceFile(root, manifestRel)) {
    goldTracesPresent = true;
  } else if (isSafeWorkspaceDir(root, goldTracesDir)) {
    try {
      const absGold = assertContainedPath(root, goldTracesDir, "gold_traces");
      const entries = fs.readdirSync(absGold, { withFileTypes: true });
      goldTracesPresent = entries.some(
        (e) =>
          !e.isSymbolicLink() &&
          (e.isFile() || e.isDirectory()) &&
          !e.name.startsWith("."),
      );
    } catch {
      goldTracesPresent = false;
    }
  }

  const workspaceSkillDirs = [
    ".agents/skills",
    ".claude/skills",
    ".github/skills",
    ".agent-team/skills",
  ];
  const homeDir = resolveOptionalHomeDir(options?.homeDir);
  const homeSkillDirs = homeDir
    ? [
        path.join(homeDir, ".agents", "skills"),
        path.join(homeDir, ".claude", "skills"),
        path.join(homeDir, ".copilot", "skills"),
      ]
    : [];

  const skillsInstalled: AppMapSkillId[] = [];
  const missingSkills: AppMapSkillId[] = [];
  const skillLocations: Record<string, string[]> = {};

  for (const skillId of requiredSkills) {
    const locations: string[] = [];

    for (const wsBase of workspaceSkillDirs) {
      const relSkill = `${wsBase}/${skillId}/SKILL.md`;
      if (isNonEscapingSkillFile(root, relSkill)) {
        locations.push(relSkill);
      }
    }

    if (homeDir) {
      for (const homeBase of homeSkillDirs) {
        const relFromHome = path.relative(
          homeDir,
          path.join(homeBase, skillId, "SKILL.md"),
        );
        if (isNonEscapingSkillFile(homeDir, relFromHome)) {
          const normalized = relFromHome.replace(/\\/g, "/");
          locations.push(`~/${normalized}`);
        }
      }
    }

    if (locations.length > 0) {
      skillsInstalled.push(skillId);
      skillLocations[skillId] = locations;
    } else {
      missingSkills.push(skillId);
    }
  }

  return {
    configPresent,
    configPath,
    goldTracesPresent,
    goldTracesDir,
    skillsInstalled,
    missingSkills,
    skillLocations,
  };
}
