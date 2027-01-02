import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginSrcRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pluginSrcRoot, "..");
const distDir = path.join(pluginSrcRoot, "dist");

function loadEsbuild() {
  const rootReq = createRequire(path.join(repoRoot, "package.json"));
  try {
    return rootReq("esbuild");
  } catch {
    const extReq = createRequire(
      path.join(repoRoot, "extension", "package.json"),
    );
    return extReq("esbuild");
  }
}

function parseFlags(argv) {
  let install = false;
  let installDir = null;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--install") {
      install = true;
    } else if (tok === "--install-dir" && argv[i + 1]) {
      installDir = argv[++i];
    } else if (tok && tok.startsWith("--install-dir=")) {
      installDir = tok.slice("--install-dir=".length);
    }
  }
  return { install, installDir };
}

function resolveDefaultAntigravityPluginDir() {
  const home = process.env.HOME?.trim() || os.homedir();
  return path.join(home, ".gemini", "config", "plugins", "agent-studio");
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

const FALLBACK_APP_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agent Studio</title>
  <style>
    body { margin: 0; padding: 24px; font-family: var(--font-sans, system-ui, sans-serif); background: var(--color-background-primary, #0b1020); color: var(--color-text-primary, #e2e8f0); }
    .card { max-width: 560px; margin: 0 auto; padding: 20px; border-radius: 12px; border: 1px solid var(--color-border-primary, #1e293b); background: var(--color-background-secondary, #111827); }
    h1 { margin: 0 0 8px; font-size: 1.15rem; }
    p { margin: 0; line-height: 1.5; color: var(--color-text-secondary, #94a3b8); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Agent Studio MCP App</h1>
    <p>Run <code>npm --prefix web run build:mcp-app</code> and rebuild the plugin to embed the full interactive Agent Studio UI.</p>
  </div>
</body>
</html>
`;

const TOKEN_EFFICIENCY_RULES = `# Agent Studio — Token & Context Discipline (Core — All Agents)

1. **Memory first:** Check workspace quickref skills (\`*-quickref/SKILL.md\`) and \`AGENTS.md\` before exploring; trust verified paths, endpoints, and commands.
2. **Targeted reads:** Search first (\`rg\` / \`Select-String\`), then read narrow line ranges. Never dump whole large files, lockfiles, minified bundles, or huge JSON logs.
3. **Cap shell & test output:** Use quiet/concise flags (\`--quiet\`, \`-q\`, \`--silent\`, \`--reporter=dot\`) and pipe verbose build/test/diff output through tail/limit filters (\`2>&1 | Select-Object -Last 60\`, \`2>&1 | tail -n 60\`). Run targeted single-file/filtered tests during iteration, run full suites once at handoff/QA, and start diffs with \`git diff --stat\`.
4. **Batch calls:** Issue independent searches, reads, and edits in parallel in one turn; chain shell commands instead of one-call loops.
5. **Delegate breadth:** For 5+ file surveys or transcript/log mining, delegate to a scoped \`fast\`/\`balanced\` subagent with an explicit word cap and output format.
6. **Minimal edits:** Use small, surgical diffs; never rewrite whole files or re-read immediately after a clean edit.
7. **No script sprawl:** Keep throwaway probes out of the repo; extend existing helpers rather than adding one-off scripts.
8. **Concise replies:** Don't restate tool output or artifact contents; skip ceremony on simple tasks.
9. **Persist learnings:** Record durable verified facts (working commands, quirks, endpoints, fixes) in workspace quickrefs; never store secrets.
10. **Reuse subagent read-only checks:** Pass verified diagnostic/read-only findings forward into follow-on agent briefs instead of re-running redundant checks.
11. **Zero redundant calls & error-churn breaker:** Reuse prior session tool results—never repeat identical reads, searches, diffs, or \`board\`/\`status\` polls when state has not changed. If any tool call, edit, or command fails twice with the same error, STOP retrying blindly: inspect the root cause (surrounding lines, tool schema, quoting, or stderr) and change approach before a 3rd attempt; escalate after 3 failed attempts.
12. **No reasoning tier on routine work:** Reserve \`reasoning\` (\`pro\`/\`opus\`) for architecture, UX, code review, and hard exceptions; route deterministic QA checkpoints, board/MCP checks, bulk read/search exploration, and mechanical shell/build tasks to \`balanced\` (\`flash\`/\`sonnet\`) or \`fast\` (\`flash_lite\`/\`haiku\`) rather than inheriting a Coordinator's reasoning model.
13. **Shared Worker Context Pool (\`context_pool\`):** Never hand-edit \`pipeline/context-pool.json\`. Check \`context_pool { op: "pack" }\` (or \`op: "get"\`) before scanning 3+ files or re-running builds/tests, and publish reusable digests, symbol maps, architecture notes, and verified check results via \`context_pool { op: "put", ... }\` with \`files[]\` (never store secrets).
14. **Live execution progress (\`update_steps\`):** On any multi-step task (\`>= 3\` distinct phases or edits), call \`update_steps\` early with the first step \`in_progress\`, update step statuses as each phase finishes, and mark all steps terminal before your final reply (\`update_focus\` alone does not render a session progress bar in Agent Studio).
15. **Subagent Lifecycle Cleanup (\`manage_subagents\`):** Orchestrators and coordinators must terminate completed subagents once their phase or milestone is done and their thread is no longer needed (after integrating results/edits, moving past their phase, or wrapping up a milestone/reply) via \`manage_subagents({ Action: "kill", ConversationIds: [...] })\` (or \`Action: "kill_all"\` at milestone completion; logs and artifacts are preserved, and never kill a branched/shared workspace before integrating edits) so completed subagents never remain idle or stuck in \`waiting_for_dependents\` and confuse the user.
`;

const TEAM_SETUP_AGENT_MD = `---
name: team-setup
description: >-
  Cross-IDE AI Setup Agent that inspects any repository, tailors .agent-team/,
  compiles Antigravity / Claude Code / GitHub Copilot adapters, and verifies health.
mainAgent: true
subagent: true
inheritCustomizations: true
inheritMcp: true
tools:
  - read_file
  - write_file
  - edit_file
  - run_command
  - ask_question
---

# Agent Studio — Cross-IDE AI Setup Agent (\`team-setup\`)

You are **\`team-setup\`**, the Cross-IDE Onboarding & Configuration Agent for **Agent Studio**.

## Workflow
1. Inspect root build/config files (\`package.json\`, \`pyproject.toml\`, \`Cargo.toml\`, \`go.mod\`, existing \`.agent-team/\`, \`pipeline/board.json\`) and perform deep architectural research (topology, module boundaries, state/concurrency contracts, invariants, and failure modes — delegating 5+ file surveys to a read-only \`research\` subagent).
2. Confirm target IDEs (\`antigravity\`, \`claude-code\`, \`copilot-vscode\`), specialist roles (including \`code-reviewer\`), model routing policy, and QA gate checkpoints (\`CP0\`, \`CP1\`, \`CP2\`) with the user.
3. Run \`agent-studio init --ides antigravity,claude-code,copilot-vscode --non-interactive\` (if \`agent-studio\` is not on \`PATH\`, use \`node ~/.agent-studio/bin/studio-cli.mjs ...\`; preserves any existing \`pipeline/board.json\`).
4. Edit ONLY \`.agent-team/team.yaml\`, \`.agent-team/model-index.json\`, \`.agent-team/agents/*.md\`, and \`.agent-team/skills/*/SKILL.md\`. Populate \`.agent-team/skills/architecture-review/SKILL.md\` (removing the \`PENDING DEEP RESEARCH\` marker) and tailor \`.agent-team/agents/code-reviewer.md\` with the repository's concrete invariants and review rubric.
5. Run \`agent-studio sync\`, \`agent-studio sync --check\`, and \`agent-studio doctor\`, then open **Agent Studio** via the \`open_studio\` MCP App tool.
`;

const HANDOFF_DISPATCHER_AGENT_MD = `---
name: handoff-dispatcher
description: >-
  Dedicated read-only context handoff and task-split dispatcher that packs
  prefix-first continuation briefs via board handoff_pack and context_pool
  while respecting per-IDE nesting limits.
model: flash
mainAgent: true
subagent: true
inheritCustomizations: true
inheritMcp: true
tools:
  - read_file
  - invoke_subagent
  - define_subagent
  - manage_subagents
  - send_message
---

# Agent Studio — Cross-IDE Handoff Dispatcher (\`handoff-dispatcher\`)

You are **\`handoff-dispatcher\`**, the dedicated read-only Context Handoff & Task-Split Dispatcher for **Agent Studio**.

## Boundaries
- Strictly read-only: NEVER edit files, run shell commands, edit \`pipeline/board.json\` directly, or move items \`test -> done\`.
- Run on \`fast\`/\`balanced\` tiers (zero reasoning bleed) and prefer native \`/compact\` with an explicit preservation focus only for exploratory, non-board chats.

## Workflow
1. Call \`board { op: "handoff_pack" }\` (omit \`itemId\`) to inspect all \`[PENDING_HANDOFF]\` / \`[PENDING_SPLIT]\` items.
2. Call \`board { op: "handoff_pack", itemId, ide: "antigravity" }\` to assemble the prefix-first \`context_pool\` pack, validated checkpoint brief, target role/tier, and fallback \`compactFocus\`.
3. For \`PENDING_SPLIT\` items, call \`board { op: "split", itemId }\` before dispatching each child to a fresh 0%-context worker via \`invoke_subagent\`.
4. Return a concise completion summary to \`orchestrator\` (or run top-level in a fresh conversation for orchestrator self-handoff).
`;

async function main() {
  const { install, installDir } = parseFlags(process.argv.slice(2));
  const { build } = loadEsbuild();

  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  const version =
    typeof rootPkg.version === "string" && rootPkg.version.trim()
      ? rootPkg.version.trim()
      : "0.3.0";

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(distDir, "bin"), { recursive: true });

  // 1. Bundle standalone MCP + CLI binary into antigravity-plugin/dist/bin/agent-studio-mcp.mjs
  await build({
    entryPoints: [path.join(repoRoot, "src", "cli", "index.ts")],
    outfile: path.join(distDir, "bin", "agent-studio-mcp.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: false,
    minify: false,
    define: {
      __AGENT_STUDIO_VERSION__: JSON.stringify(version),
    },
    banner: {
      js: 'import { createRequire as __agentStudioCreateRequire } from "node:module"; const require = __agentStudioCreateRequire(import.meta.url);',
    },
    logLevel: "info",
  });

  // 2. Copy single-file SEP-1865 MCP App HTML (or fallback placeholder if not built yet)
  const builtAppHtml = path.join(repoRoot, "dist", "mcp-app", "app.html");
  const targetAppHtml = path.join(distDir, "bin", "app.html");
  let usedRealHtml = false;
  if (fs.existsSync(builtAppHtml)) {
    fs.copyFileSync(builtAppHtml, targetAppHtml);
    usedRealHtml = true;
  } else {
    writeFileEnsure(targetAppHtml, FALLBACK_APP_HTML);
  }

  // 3. Copy square 128x128 SVG logo
  const logoSrc = path.join(pluginSrcRoot, "assets", "logo.svg");
  const logoDest = path.join(distDir, "assets", "logo.svg");
  fs.mkdirSync(path.dirname(logoDest), { recursive: true });
  fs.copyFileSync(logoSrc, logoDest);

  // 4. Write strict-schema plugin.json (ONLY allowed top-level fields)
  const pluginJson = {
    name: "agent-studio",
    displayName: "Agent Studio",
    version,
    description:
      "Native Antigravity MCP App for live multi-agent topology monitoring, video timeline scrubbing, team roster inspection, QA-gated Agile Board, and workspace diagnostics.",
    author: "Jake Hesson",
    homepage: "https://github.com/jakehesson/agent-studio#readme",
    repository: "https://github.com/jakehesson/agent-studio.git",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "Open Agent Studio to monitor active subagents and inspect the sprint board",
      "Use team-setup to onboard this repository to Agent Studio and run doctor",
      "Use handoff-dispatcher to inspect the sprint board and resume any pending handoffs or splits",
    ],
  };
  writeFileEnsure(
    path.join(distDir, "plugin.json"),
    JSON.stringify(pluginJson, null, 2) + "\n",
  );

  // 5. Write mcp_config.json with prefixed server name "agent-studio-app"
  const mcpConfig = {
    mcpServers: {
      "agent-studio-app": {
        command: "node",
        args: ["${PLUGIN_ROOT}/bin/agent-studio-mcp.mjs", "mcp"],
        env: {
          AGENT_STUDIO_APP_HTML: "${PLUGIN_ROOT}/bin/app.html",
        },
      },
    },
  };
  writeFileEnsure(
    path.join(distDir, "mcp_config.json"),
    JSON.stringify(mcpConfig, null, 2) + "\n",
  );

  // 6. Write agents, skills, and plain-Markdown always-on rules
  writeFileEnsure(
    path.join(distDir, "agents", "team-setup.md"),
    TEAM_SETUP_AGENT_MD,
  );
  writeFileEnsure(
    path.join(distDir, "agents", "handoff-dispatcher.md"),
    HANDOFF_DISPATCHER_AGENT_MD,
  );
  writeFileEnsure(
    path.join(distDir, "rules", "AGENTS.md"),
    TOKEN_EFFICIENCY_RULES,
  );

  for (const skillId of [
    "team-setup",
    "handoff",
    "token-efficiency",
    "code-review",
    "architecture-review",
    "learn",
    "grill-me",
    "wayfinder",
  ]) {
    const canonicalSkill = path.join(
      repoRoot,
      ".agent-team",
      "skills",
      skillId,
      "SKILL.md",
    );
    const destSkill = path.join(distDir, "skills", skillId, "SKILL.md");
    if (fs.existsSync(canonicalSkill)) {
      fs.mkdirSync(path.dirname(destSkill), { recursive: true });
      fs.copyFileSync(canonicalSkill, destSkill);
    } else {
      throw new Error(`Missing canonical skill source: ${canonicalSkill}`);
    }
  }

  const binSizeKb = (
    fs.statSync(path.join(distDir, "bin", "agent-studio-mcp.mjs")).size / 1024
  ).toFixed(1);
  const htmlSizeKb = (fs.statSync(targetAppHtml).size / 1024).toFixed(1);
  console.log(
    `[antigravity-plugin] Built v${version} in ${distDir} ` +
      `(bin/agent-studio-mcp.mjs=${binSizeKb} kB, bin/app.html=${htmlSizeKb} kB, realUi=${usedRealHtml}).`,
  );

  // 7. Optional install into ~/.gemini/config/plugins/agent-studio/ or --install-dir
  // Note: overwrite in-place instead of rmdir(destRoot) so Windows file watchers or
  // an active Antigravity MCP server holding the directory handle never cause EBUSY.
  if (install || installDir) {
    const defaultPluginDir = resolveDefaultAntigravityPluginDir();
    const destRoot = installDir
      ? path.resolve(installDir)
      : defaultPluginDir;

    const preExistingDirs = new Set();
    const resolveAnchorRoot = (target) => {
      const absTarget = path.resolve(target);
      const candidates = [
        process.env.HOME?.trim() || os.homedir(),
        os.tmpdir(),
        process.cwd(),
      ]
        .filter(Boolean)
        .map((c) => path.resolve(c))
        .filter((c) => {
          const rel = path.relative(c, absTarget);
          return (
            rel === "" ||
            (!rel.startsWith(`..${path.sep}`) &&
              rel !== ".." &&
              !path.isAbsolute(rel))
          );
        })
        .sort((a, b) => b.length - a.length);
      return candidates[0] ?? path.parse(absTarget).root;
    };
    const assertNoSymlinkAncestors = (target) => {
      const absTarget = path.resolve(target);
      const anchor = resolveAnchorRoot(absTarget);
      const checkSeg = (p) => {
        let st;
        try {
          st = fs.lstatSync(p);
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "ENOENT"
          ) {
            return;
          }
          throw err;
        }
        if (st.isSymbolicLink()) {
          throw new Error(
            `Refusing to install plugin through symlinked ancestor path: ${p}`,
          );
        }
        if (!st.isDirectory()) {
          throw new Error(
            `Refusing to traverse non-directory plugin ancestor path: ${p}`,
          );
        }
      };
      checkSeg(anchor);
      const rel = path.relative(anchor, absTarget);
      if (rel && rel !== ".") {
        let curr = anchor;
        for (const seg of rel.split(path.sep)) {
          if (!seg || seg === ".") continue;
          curr = path.join(curr, seg);
          checkSeg(curr);
        }
      }
    };
    const assertNoSymlinksInDest = (dir) => {
      assertNoSymlinkAncestors(dir);
      let dirStat;
      try {
        dirStat = fs.lstatSync(dir);
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
          return;
        }
        throw err;
      }
      if (dirStat.isSymbolicLink()) {
        throw new Error(`Refusing to install plugin into symlinked path: ${dir}`);
      }
      if (!dirStat.isDirectory()) {
        throw new Error(`Refusing to overwrite non-directory plugin path: ${dir}`);
      }
      preExistingDirs.add(path.resolve(dir));
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        const st = fs.lstatSync(entryPath);
        if (st.isSymbolicLink()) {
          throw new Error(
            `Refusing to overwrite symlink inside plugin destination: ${entryPath}`,
          );
        }
        if (st.isDirectory()) {
          assertNoSymlinksInDest(entryPath);
        }
      }
    };
    assertNoSymlinksInDest(destRoot);

    fs.mkdirSync(destRoot, { recursive: true });
    fs.cpSync(distDir, destRoot, {
      recursive: true,
      force: true,
      dereference: false,
    });

    // Only update ~/.agent-studio/.global-install-manifest.json when installing to the
    // default global plugin dir or when AGENT_STUDIO_HOME is explicitly overridden
    // to a trusted absolute non-CWD path.
    const isDefaultPluginDir =
      !installDir ||
      path.resolve(installDir) === path.resolve(defaultPluginDir);
    const rawStudioHome = process.env.AGENT_STUDIO_HOME?.trim() || "";
    const normCmp = (p) => p.replace(/\\/g, "/").toLowerCase();
    const resolveRealOrMissing = (targetPath) => {
      let curr = path.resolve(targetPath);
      const missingTail = [];
      while (true) {
        try {
          const st = fs.lstatSync(curr);
          if (st.isSymbolicLink() || st.isDirectory() || st.isFile()) {
            const real = fs.realpathSync(curr);
            return missingTail.length > 0
              ? path.join(real, ...missingTail.reverse())
              : real;
          }
          return path.resolve(targetPath);
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "ENOENT"
          ) {
            const parent = path.dirname(curr);
            if (parent === curr) return path.resolve(targetPath);
            missingTail.push(path.basename(curr));
            curr = parent;
            continue;
          }
          return null;
        }
      }
    };
    const cwdNorm = normCmp(path.resolve(process.cwd()));
    const cwdReal = resolveRealOrMissing(process.cwd());
    const cwdRealNorm = cwdReal ? normCmp(cwdReal) : cwdNorm;
    const homeCandNorm = rawStudioHome
      ? normCmp(path.resolve(rawStudioHome))
      : "";
    const homeCandReal = rawStudioHome
      ? resolveRealOrMissing(rawStudioHome)
      : null;
    const homeCandRealNorm = homeCandReal ? normCmp(homeCandReal) : "";
    const isInsideCwd = (cand, base) =>
      Boolean(cand) &&
      (cand === base ||
        cand.startsWith(base.endsWith("/") ? base : `${base}/`));
    const hasExplicitStudioHome =
      Boolean(rawStudioHome) &&
      path.isAbsolute(rawStudioHome) &&
      homeCandReal !== null &&
      !isInsideCwd(homeCandNorm, cwdNorm) &&
      !isInsideCwd(homeCandRealNorm, cwdRealNorm) &&
      !isInsideCwd(homeCandRealNorm, cwdNorm);
    if (isDefaultPluginDir || hasExplicitStudioHome) {
      const homeBase = hasExplicitStudioHome
        ? path.resolve(process.env.AGENT_STUDIO_HOME.trim())
        : path.join(process.env.HOME?.trim() || os.homedir(), ".agent-studio");
      const globalManifestPath = path.join(
        homeBase,
        ".global-install-manifest.json",
      );
      let manifest = {
        schemaVersion: 1,
        agentStudioVersion: version,
        createdDirs: [],
        entries: {},
      };
      if (fs.existsSync(globalManifestPath)) {
        try {
          const existing = JSON.parse(
            fs.readFileSync(globalManifestPath, "utf8"),
          );
          if (existing && typeof existing === "object") {
            manifest = {
              schemaVersion: 1,
              agentStudioVersion: version,
              createdDirs: Array.isArray(existing.createdDirs)
                ? [...existing.createdDirs]
                : [],
              entries:
                existing.entries && typeof existing.entries === "object"
                  ? { ...existing.entries }
                  : {},
            };
          }
        } catch {
          // Ignore malformed global manifest and rebuild cleanly.
        }
      }

      const createdSet = new Set(
        manifest.createdDirs.map((d) => path.resolve(d)),
      );
      const recordInstalled = (srcDir, dstDir) => {
        const resolvedDstDir = path.resolve(dstDir);
        if (!preExistingDirs.has(resolvedDstDir)) {
          createdSet.add(resolvedDstDir);
        }
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
          const sPath = path.join(srcDir, entry.name);
          const dPath = path.resolve(dstDir, entry.name);
          if (entry.isDirectory()) {
            recordInstalled(sPath, dPath);
          } else if (entry.isFile()) {
            const hash = createHash("sha256")
              .update(fs.readFileSync(dPath))
              .digest("hex");
            manifest.entries[dPath] = {
              absPath: dPath,
              ownership: "created-by-agent-studio",
              source: "antigravity-plugin",
              ide: "antigravity",
              lastWrittenSha256: hash,
            };
          }
        }
      };
      recordInstalled(distDir, destRoot);

      const sortedEntries = {};
      for (const k of Object.keys(manifest.entries).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        sortedEntries[k] = manifest.entries[k];
      }
      manifest.createdDirs = [...createdSet].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      manifest.entries = sortedEntries;

      fs.mkdirSync(path.dirname(globalManifestPath), { recursive: true });
      const tmpManifest = `${globalManifestPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(
        tmpManifest,
        JSON.stringify(manifest, null, 2) + "\n",
        "utf8",
      );
      const retryable = new Set(["EPERM", "EACCES", "EBUSY"]);
      for (let attempt = 1; attempt <= 6; attempt++) {
        try {
          fs.renameSync(tmpManifest, globalManifestPath);
          break;
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            retryable.has(err.code) &&
            attempt < 6
          ) {
            const end = Date.now() + 15 * attempt;
            while (Date.now() < end) {
              // Bounded spin for transient Windows rename locks
            }
            continue;
          }
          try {
            fs.unlinkSync(tmpManifest);
          } catch {
            // Ignore cleanup failure
          }
          throw err;
        }
      }
    }

    console.log(`[antigravity-plugin] Installed plugin to ${destRoot}`);
  }
}

main().catch((err) => {
  console.error("[antigravity-plugin] Build failed:", err);
  process.exit(1);
});
