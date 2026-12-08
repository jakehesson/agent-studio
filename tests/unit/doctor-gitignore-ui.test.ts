import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import type {
  DoctorApiResponse,
  DoctorGitignoreApplyResponse,
  DoctorGitignoreEntry,
  DoctorGitignorePreview,
  DoctorGitignoreRemoveResponse,
  DoctorGitignoreReport,
  DoctorGitignoreTarget,
  HostIde,
} from "../../web/src/types.js";

interface WebApiExports {
  setMcpAppTransport(client: unknown): void;
  fetchDoctor(project?: string, workspace?: string): Promise<DoctorApiResponse>;
  previewDoctorGitignore(payload: {
    workspace?: string;
    project?: string;
    target?: DoctorGitignoreTarget;
    patterns?: string[];
    includeDocs?: boolean;
    includeShared?: boolean;
  }): Promise<DoctorGitignorePreview>;
  applyDoctorGitignore(payload: {
    workspace?: string;
    project?: string;
    target?: DoctorGitignoreTarget;
    patterns: string[];
    expectedPlanHash?: string;
  }): Promise<DoctorGitignoreApplyResponse>;
  removeDoctorGitignore(payload: {
    workspace?: string;
    project?: string;
    target?: DoctorGitignoreTarget;
    expectedPlanHash?: string;
  }): Promise<DoctorGitignoreRemoveResponse>;
}

interface DoctorGitignoreControllerInstance {
  scopeKey: string;
  initializedForScope: boolean;
  target: DoctorGitignoreTarget;
  selected: Set<string>;
  preview: DoctorGitignorePreview | null;
  busy: "idle" | "previewing" | "applying" | "removing";
  notice: { kind: "ok" | "warn" | "error"; message: string } | null;
  previewReqSeq: number;
  syncFromReport(
    report: DoctorGitignoreReport | undefined,
    projectId: string,
    workspace: string | undefined,
    lockedIde: HostIde | null,
    opts?: { forceReinit?: boolean; preserveTarget?: boolean }
  ): void;
  selectTarget(
    nextTarget: DoctorGitignoreTarget,
    report: DoctorGitignoreReport | undefined,
    lockedIde: HostIde | null
  ): boolean;
  setPatternSelected(pattern: string, checked: boolean): boolean;
  applyPreset(
    preset: "recommended" | "clear",
    report: DoctorGitignoreReport | undefined,
    lockedIde: HostIde | null
  ): boolean;
  refreshPreview(opts: {
    report: DoctorGitignoreReport | undefined;
    project?: string;
    workspace?: string;
    lockedIde: HostIde | null;
    onUpdate?: (announceNotice?: boolean) => void;
  }): Promise<void>;
  apply(opts: {
    report: DoctorGitignoreReport | undefined;
    projectId: string;
    workspace?: string;
    lockedIde: HostIde | null;
    onReportUpdated?: (report: DoctorGitignoreReport) => void;
    onUpdate?: (announceNotice?: boolean) => void;
  }): Promise<void>;
  remove(opts: {
    report: DoctorGitignoreReport | undefined;
    projectId: string;
    workspace?: string;
    lockedIde: HostIde | null;
    onReportUpdated?: (report: DoctorGitignoreReport) => void;
    onUpdate?: (announceNotice?: boolean) => void;
  }): Promise<void>;
}

interface WebDoctorExports {
  filterDoctorGitignoreEntriesForScope(
    entries: DoctorGitignoreEntry[],
    lockedIde: HostIde | null
  ): DoctorGitignoreEntry[];
  getDefaultGitignoreSelectedPatterns(
    report: DoctorGitignoreReport,
    target: DoctorGitignoreTarget,
    lockedIde?: HostIde | null
  ): Set<string>;
  buildDoctorGitignoreCliCommand(opts: {
    target: DoctorGitignoreTarget;
    entries?: DoctorGitignoreEntry[];
    selectedPatterns?: ReadonlySet<string>;
    action?: "apply" | "remove";
  }): string;
  renderDoctorGitignoreCard(opts: {
    report?: DoctorGitignoreReport | null;
    lockedIde: HostIde | null;
    target?: DoctorGitignoreTarget;
    selectedPatterns?: ReadonlySet<string>;
    preview?: DoctorGitignorePreview | null;
    busy?: "idle" | "previewing" | "applying" | "removing";
    notice?: { kind: "ok" | "warn" | "error"; message: string } | null;
    mcpReadOnly?: boolean;
    optionalOpen?: boolean;
    previewOpen?: boolean;
  }): string;
  DoctorGitignoreController: new (deps: {
    preview: WebApiExports["previewDoctorGitignore"];
    apply: WebApiExports["applyDoctorGitignore"];
    remove: WebApiExports["removeDoctorGitignore"];
    isMcpReadOnly: () => boolean;
  }) => DoctorGitignoreControllerInstance;
}

const REPO_ROOT = path.resolve(process.cwd());

function loadTranspiledTsModule<T>(
  relPath: string,
  resolveImport?: (specifier: string) => unknown
): T {
  const absPath = path.join(REPO_ROOT, relPath);
  const source = fs.readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Partial<T> };
  const requireStub = (specifier: string) => {
    if (resolveImport) return resolveImport(specifier);
    throw new Error(`Unexpected runtime import "${specifier}" in ${relPath}`);
  };
  const fn = new Function("exports", "module", "require", outputText);
  fn(mod.exports, mod, requireStub);
  return mod.exports as T;
}

const webUtils = loadTranspiledTsModule<Record<string, unknown>>("web/src/utils.ts");
const webSnapshot = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/snapshot.ts",
  (s) => {
    if (s === "../utils.js") return webUtils;
    throw new Error(`Unexpected import ${s}`);
  }
);
const webModelIndex = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/state/modelIndex.ts"
);
const webFeedbackUrl = loadTranspiledTsModule<Record<string, unknown>>(
  "web/src/utils/feedbackUrl.ts"
);
const webApi = loadTranspiledTsModule<WebApiExports>("web/src/api.ts", (s) => {
  if (s === "./state/snapshot.js") return webSnapshot;
  if (s === "./state/modelIndex.js") return webModelIndex;
  if (s === "./utils.js") return webUtils;
  if (s === "./utils/feedbackUrl.js") return webFeedbackUrl;
  throw new Error(`Unexpected import ${s}`);
});

const webDoctor = loadTranspiledTsModule<WebDoctorExports>(
  "web/src/views/Doctor.ts",
  (s) => {
    if (s === "../api.js") return webApi;
    if (s === "../utils.js") return webUtils;
    if (s === "../components/IdeUsageGuides.js") return { IdeUsageGuides: class {} };
    if (s === "../components/UninstallDialog.js") return { UninstallDialog: class {} };
    if (s === "../components/WorkspaceOnboardingCard.js") {
      return {
        mountWorkspaceOnboardingBanner: () => {},
        mountWorkspaceOnboardingCard: () => {},
      };
    }
    throw new Error(`Unexpected import ${s}`);
  }
);

function makeSampleReport(
  overrides: Partial<DoctorGitignoreReport> = {}
): DoctorGitignoreReport {
  const entries: DoctorGitignoreEntry[] = [
    {
      pattern: ".agent-team/",
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: true,
      isDirectory: true,
      ide: "workspace",
      reason: "Canonical Agent Studio team manifest and prompts.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
    {
      pattern: ".agents/plugins/agent-studio-team/",
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: true,
      isDirectory: true,
      ide: "antigravity",
      reason: "Compiled Antigravity plugin artifacts.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
    {
      pattern: ".claude/agents/",
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: false,
      isDirectory: true,
      ide: "claude-code",
      reason: "Compiled Claude Code subagent definitions.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
    {
      pattern: ".github/agents/",
      category: "exclusive",
      recommended: true,
      selectedByDefault: true,
      exists: true,
      isDirectory: true,
      ide: "copilot-vscode",
      reason: "Compiled Copilot / VS Code custom agents.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
    {
      pattern: ".mcp.json",
      category: "shared_owned",
      recommended: true,
      selectedByDefault: true,
      exists: true,
      isDirectory: false,
      ide: "shared",
      reason: "Contains only Agent Studio MCP server configuration.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
    {
      pattern: "CLAUDE.md",
      category: "shared_mixed",
      recommended: false,
      selectedByDefault: false,
      exists: true,
      isDirectory: false,
      ide: "claude-code",
      reason: "Contains both Agent Studio section and custom user rules.",
      warning: "Ignoring CLAUDE.md will hide user-authored project instructions from teammates.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
    {
      pattern: "docs/mockups/",
      category: "optional_docs",
      recommended: false,
      selectedByDefault: false,
      exists: true,
      isDirectory: true,
      ide: "workspace",
      reason: "Optional UI/UX mockups and feedback directory.",
      inManagedBlock: false,
      coveredByExistingRule: false,
      tracked: false,
      trackedPaths: [],
    },
  ];

  return {
    projectRoot: "d:/Work/sample-repo",
    status: "not_configured",
    activeTarget: null,
    git: {
      gitAvailable: true,
      isGitRepo: true,
      gitTopLevel: "d:/Work/sample-repo",
      gitSubdirPrefix: "",
      excludeAvailable: true,
      excludeRelDisplay: ".git/info/exclude",
    },
    targets: {
      gitignore: {
        target: "gitignore",
        exists: false,
        managedBlockPresent: false,
        managedPatterns: [],
      },
      exclude: {
        target: "exclude",
        exists: true,
        managedBlockPresent: false,
        managedPatterns: [],
      },
    },
    entries,
    trackedPaths: [],
    hasTrackedFiles: false,
    remediationCommand: null,
    warnings: [],
    ...overrides,
  };
}

describe("Doctor Gitignore UI & API (S1-125)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    webApi.setMcpAppTransport(null);
    globalThis.fetch = originalFetch;
  });

  it("renders isolated, partial, and not_configured states with default selection & optional_docs collapsed", () => {
    const notConfiguredHtml = webDoctor.renderDoctorGitignoreCard({
      report: makeSampleReport({ status: "not_configured" }),
      lockedIde: null,
    });
    assert.match(notConfiguredHtml, /○ Not Configured/);
    assert.match(notConfiguredHtml, /Apply to \.gitignore/);
    assert.doesNotMatch(notConfiguredHtml, /data-gi-remove/);

    // shared_mixed (CLAUDE.md) and optional_docs (docs/mockups/) are unchecked by default
    assert.match(
      notConfiguredHtml,
      /data-gi-pattern="\.agent-team\/"\s+checked/
    );
    assert.match(
      notConfiguredHtml,
      /data-gi-pattern="\.mcp\.json"\s+checked/
    );
    assert.doesNotMatch(
      notConfiguredHtml,
      /data-gi-pattern="CLAUDE\.md"\s+checked/
    );
    assert.match(notConfiguredHtml, /⚠ Mixed \/ User Content/);
    assert.match(notConfiguredHtml, /Ignoring CLAUDE\.md will hide user-authored/);
    assert.match(notConfiguredHtml, /<details class="gi-optional-details" >/);
    assert.doesNotMatch(
      notConfiguredHtml,
      /data-gi-pattern="docs\/mockups\/"\s+checked/
    );

    const partialHtml = webDoctor.renderDoctorGitignoreCard({
      report: makeSampleReport({
        status: "partial",
        activeTarget: "gitignore",
        targets: {
          gitignore: {
            target: "gitignore",
            exists: true,
            managedBlockPresent: true,
            managedPatterns: [".agent-team/"],
          },
          exclude: {
            target: "exclude",
            exists: true,
            managedBlockPresent: false,
            managedPatterns: [],
          },
        },
      }),
      lockedIde: null,
    });
    assert.match(partialHtml, /⚠ Partially Isolated/);
    assert.match(partialHtml, /data-gi-remove/);

    const isolatedHtml = webDoctor.renderDoctorGitignoreCard({
      report: makeSampleReport({
        status: "isolated",
        activeTarget: "exclude",
        targets: {
          gitignore: {
            target: "gitignore",
            exists: false,
            managedBlockPresent: false,
            managedPatterns: [],
          },
          exclude: {
            target: "exclude",
            exists: true,
            managedBlockPresent: true,
            managedPatterns: [".agent-team/", ".mcp.json"],
          },
        },
      }),
      lockedIde: null,
    });
    assert.match(isolatedHtml, /✓ Isolated/);
    assert.match(isolatedHtml, /Apply to \.git\/info\/exclude/);
    assert.match(isolatedHtml, /data-gi-remove/);
  });

  it("renders tracked-file callout with copyable git rm --cached command and non-git exclude disabled state", () => {
    const cmd = 'git rm -r --cached -- ".agent-team/" ".mcp.json"';
    const html = webDoctor.renderDoctorGitignoreCard({
      report: makeSampleReport({
        git: {
          gitAvailable: true,
          isGitRepo: false,
          excludeAvailable: false,
          excludeDisabledReason: "Not inside a Git repository (.git/info/exclude unavailable).",
          excludeRelDisplay: ".git/info/exclude",
        },
        trackedPaths: [".agent-team/team.yaml", ".mcp.json"],
        hasTrackedFiles: true,
        remediationCommand: cmd,
      }),
      lockedIde: null,
    });

    assert.match(html, /Already-Tracked Git Files \(2\)/);
    assert.match(html, /Agent Studio never mutates the Git index automatically/);
    assert.match(html, /<ul class="gi-tracked-list" role="region" tabindex="0" aria-label="Tracked Git files">/);
    assert.match(html, /data-doc-copy-cmd="git rm -r --cached -- &quot;\.agent-team\/&quot; &quot;\.mcp\.json&quot;"/);
    assert.match(
      html,
      /data-gi-target="exclude"[\s\S]*aria-describedby="giTargetHint"[\s\S]*disabled/
    );
    assert.match(html, /id="giTargetHint"[^>]*>Not inside a Git repository/);
  });

  it("enforces MCP App read-only mode with disabled mutations and copyable CLI commands", () => {
    const html = webDoctor.renderDoctorGitignoreCard({
      report: makeSampleReport({
        activeTarget: "exclude",
        targets: {
          gitignore: {
            target: "gitignore",
            exists: false,
            managedBlockPresent: false,
            managedPatterns: [],
          },
          exclude: {
            target: "exclude",
            exists: true,
            managedBlockPresent: true,
            managedPatterns: [".agent-team/", "CLAUDE.md"],
          },
        },
      }),
      lockedIde: null,
      mcpReadOnly: true,
    });

    assert.match(html, /Read-Only \(MCP App\)/);
    assert.match(html, /MCP App Read-Only Mode/);
    assert.match(html, /data-gi-apply\s+disabled/);
    assert.match(html, /data-gi-remove\s+disabled/);
    assert.match(html, /data-gi-preset="recommended"\s+disabled/);
    assert.match(
      html,
      /npx agent-studio doctor --gitignore --target exclude --include-shared/
    );
    assert.match(
      html,
      /npx agent-studio doctor --gitignore --target exclude --remove/
    );
  });

  it("enforces embed=1 IDE scoping without cross-IDE label leakage while keeping on-disk foreign artifacts selectable", () => {
    const report = makeSampleReport();
    const scoped = webDoctor.filterDoctorGitignoreEntriesForScope(
      report.entries,
      "antigravity"
    );

    // Non-existent .claude/agents/ is hidden in Antigravity embed=1
    assert.equal(
      scoped.some((e) => e.pattern === ".claude/agents/"),
      false
    );
    // Existing on-disk .github/agents/ and CLAUDE.md remain selectable so solo git status clears
    assert.equal(
      scoped.some((e) => e.pattern === ".github/agents/"),
      true
    );
    assert.equal(
      scoped.some((e) => e.pattern === "CLAUDE.md"),
      true
    );

    // Scoped default selection excludes non-existent .claude/agents/
    const defaultScoped = webDoctor.getDefaultGitignoreSelectedPatterns(
      report,
      "gitignore",
      "antigravity"
    );
    assert.equal(defaultScoped.has(".claude/agents/"), false);
    assert.equal(defaultScoped.has(".github/agents/"), true);

    const html = webDoctor.renderDoctorGitignoreCard({
      report,
      lockedIde: "antigravity",
    });

    assert.match(html, /Workspace Artifact/);
    assert.match(html, /Workspace agent configuration artifact present on disk\./);
    assert.doesNotMatch(html, />CC</);
    assert.doesNotMatch(html, />COPILOT</);
    assert.doesNotMatch(html, />AGY</);
    assert.doesNotMatch(html, /Claude Code/);
    assert.doesNotMatch(html, /GitHub Copilot/);
    assert.doesNotMatch(html, /Compiled Copilot/);
    assert.doesNotMatch(html, /\.claude\/agents\//);
    // Selected Rules KPI matches Artifacts (N selected) header count (4 visible selected out of 6 visible)
    assert.match(html, /<span>Selected Rules<\/span>\s*<b>4 \/ 6<\/b>/);
    assert.match(html, /Artifacts \(4 selected\)/);
  });

  it("uses semantic h3/fieldset/legend, roving radiogroup tabindex, non-color notice icons, and empty-selection preview", () => {
    const html = webDoctor.renderDoctorGitignoreCard({
      report: makeSampleReport(),
      lockedIde: null,
      selectedPatterns: new Set(),
      preview: {
        ok: true,
        target: "gitignore",
        targetDisplayPath: ".gitignore",
        canApply: false,
        action: "remove",
        planHash: "c".repeat(64),
        entries: [],
        selectedPatterns: [],
        managedBlockPresent: false,
        currentBlockPatterns: [],
        renderedBlock: "",
        trackedPaths: [],
        remediationCommand: null,
        warnings: [],
      },
      notice: { kind: "warn", message: "Refreshed preview after concurrent edit." },
    });

    assert.match(html, /<h3 class="card-title" id="docGitignoreHeading">/);
    assert.match(html, /<fieldset class="gi-group" data-gi-group="exclusive">/);
    assert.match(html, /<legend class="gi-group-title">Agent Studio Exclusive Files/);
    assert.match(html, /tabindex="0"\s+data-gi-target="gitignore"/);
    assert.match(html, /tabindex="-1"\s+data-gi-target="exclude"/);
    assert.match(html, /No patterns selected — use Remove Managed Block/);
    assert.doesNotMatch(html, /gi-malformed-alert/);
    assert.match(html, /⚠ Refreshed preview after concurrent edit\./);
  });

  it("escapes untrusted path names, warnings, and commands to prevent XSS", () => {
    const xssPayload = 'evil"><img src=x onerror=alert(1)>';
    const report = makeSampleReport({
      entries: [
        {
          pattern: xssPayload,
          category: "exclusive",
          recommended: true,
          selectedByDefault: true,
          exists: true,
          isDirectory: false,
          ide: "workspace",
          reason: `Reason <script>alert(1)</script>`,
          warning: `Warn <svg onload=alert(1)>`,
          inManagedBlock: false,
          coveredByExistingRule: false,
          tracked: true,
          trackedPaths: [xssPayload],
        },
      ],
      trackedPaths: [xssPayload],
      hasTrackedFiles: true,
      remediationCommand: `git rm --cached -- "${xssPayload}"`,
      warnings: [`Global <script>alert(2)</script>`],
    });

    const html = webDoctor.renderDoctorGitignoreCard({
      report,
      lockedIde: null,
    });

    assert.doesNotMatch(html, /<img src=x/);
    assert.doesNotMatch(html, /<script>alert/);
    assert.doesNotMatch(html, /<svg onload/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it("handles fetchDoctor gitignore hydration, preview, apply/remove 200 & 409 PLAN_STALE, and MCP write guards", async () => {
    const sampleReport = makeSampleReport();
    const samplePreview: DoctorGitignorePreview = {
      ok: true,
      target: "gitignore",
      targetDisplayPath: ".gitignore",
      canApply: true,
      action: "create",
      planHash: "a".repeat(64),
      entries: sampleReport.entries,
      selectedPatterns: [".agent-team/", ".mcp.json"],
      managedBlockPresent: false,
      currentBlockPatterns: [],
      renderedBlock: "# >>> agent-studio artifacts (managed by doctor) >>>\n.agent-team/\n.mcp.json\n# <<< agent-studio artifacts <<<",
      trackedPaths: [],
      remediationCommand: null,
      warnings: [],
    };

    // 1. fetchDoctor passes through doctor.gitignore (nested + canonical shape) & rejects malformed git/targets arrays
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          nodeVersion: "v22.0.0",
          adapters: [],
          doctor: {
            ok: true,
            projectId: "demo",
            manifestValid: true,
            ides: {},
            adapters: {},
            drift: { ok: true, checkedCount: 0, entries: [] },
            mcpStatus: { ok: true, configs: {} },
            hooksStatus: { ok: true, configs: {} },
            gitignore: sampleReport,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const docRes = await webApi.fetchDoctor("demo", "/tmp/demo");
    assert.ok(docRes.gitignore);
    assert.equal(docRes.gitignore.status, "not_configured");

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          ides: [],
          checks: [],
          gitignore: sampleReport,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;
    const canonicalDoc = await webApi.fetchDoctor("demo", "/tmp/demo");
    assert.ok(canonicalDoc.gitignore);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          ides: [],
          checks: [],
          gitignore: { entries: [], git: [], targets: [] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;
    const badDoc = await webApi.fetchDoctor("demo", "/tmp/demo");
    assert.equal(badDoc.gitignore, undefined);

    // 2. previewDoctorGitignore 200 + 400/403 error propagation
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, preview: samplePreview }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const prev = await webApi.previewDoctorGitignore({
      workspace: "/tmp/demo",
      target: "gitignore",
      patterns: [".agent-team/", ".mcp.json"],
    });
    assert.equal(prev.planHash, "a".repeat(64));

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: "Forbidden origin" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(
      () => webApi.previewDoctorGitignore({ target: "gitignore" }),
      /Forbidden origin/
    );

    // 2b. applyDoctorGitignore 200 happy path
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            ok: true,
            target: "gitignore",
            targetDisplayPath: ".gitignore",
            action: "created",
            changed: true,
            appliedPatterns: [".agent-team/", ".mcp.json"],
            trackedPaths: [],
            remediationCommand: null,
            warnings: [],
          },
          report: sampleReport,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;
    const okApply = await webApi.applyDoctorGitignore({
      workspace: "/tmp/demo",
      target: "gitignore",
      patterns: [".agent-team/", ".mcp.json"],
      expectedPlanHash: "a".repeat(64),
    });
    assert.equal(okApply.ok, true);
    assert.equal(okApply.result?.action, "created");

    // 3. applyDoctorGitignore 409 PLAN_STALE returns refreshed preview cleanly
    const refreshedPreview: DoctorGitignorePreview = {
      ...samplePreview,
      planHash: "b".repeat(64),
    };
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          errorCode: "PLAN_STALE",
          error: "Plan stale",
          preview: refreshedPreview,
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const staleApply = await webApi.applyDoctorGitignore({
      workspace: "/tmp/demo",
      target: "gitignore",
      patterns: [".agent-team/"],
      expectedPlanHash: "a".repeat(64),
    });
    assert.equal(staleApply.ok, false);
    assert.equal(staleApply.errorCode, "PLAN_STALE");
    assert.equal(staleApply.preview?.planHash, "b".repeat(64));

    // 4. removeDoctorGitignore 200 & 409 PLAN_STALE
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          errorCode: "PLAN_STALE",
          error: "Remove stale",
          preview: refreshedPreview,
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;
    const staleRemove = await webApi.removeDoctorGitignore({
      workspace: "/tmp/demo",
      target: "gitignore",
      expectedPlanHash: "a".repeat(64),
    });
    assert.equal(staleRemove.ok, false);
    assert.equal(staleRemove.errorCode, "PLAN_STALE");
    assert.equal(staleRemove.preview?.planHash, "b".repeat(64));

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            ok: true,
            target: "gitignore",
            targetDisplayPath: ".gitignore",
            action: "removed",
            changed: true,
            removedPatterns: [".agent-team/"],
            warnings: [],
          },
          report: sampleReport,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const rem = await webApi.removeDoctorGitignore({
      workspace: "/tmp/demo",
      target: "gitignore",
      expectedPlanHash: "b".repeat(64),
    });
    assert.equal(rem.ok, true);
    assert.equal(rem.result?.action, "removed");

    // 5. MCP App transport guards mutations
    webApi.setMcpAppTransport({
      callServerTool: async () => ({ content: [] }),
    });
    await assert.rejects(
      () => webApi.previewDoctorGitignore({ target: "gitignore" }),
      /MCP|Web Studio|CLI/i
    );
    const mcpApply = await webApi.applyDoctorGitignore({
      target: "gitignore",
      patterns: [".agent-team/"],
    });
    assert.equal(mcpApply.ok, false);
    assert.match(mcpApply.error ?? "", /MCP App mode/);
    const mcpRemove = await webApi.removeDoctorGitignore({ target: "gitignore" });
    assert.equal(mcpRemove.ok, false);
    assert.match(mcpRemove.error ?? "", /MCP App mode/);
  });

  it("handles out-of-order preview cancellation, 409 PLAN_STALE selection preservation, and exclude target preservation", async () => {
    let report = makeSampleReport({
      activeTarget: "gitignore",
      targets: {
        gitignore: {
          target: "gitignore",
          exists: true,
          managedBlockPresent: true,
          managedPatterns: [".agent-team/"],
        },
        exclude: {
          target: "exclude",
          exists: true,
          managedBlockPresent: false,
          managedPatterns: [],
        },
      },
    });

    let resolveFirstPreview!: (p: DoctorGitignorePreview) => void;
    let previewCall = 0;
    const busyStatesDuringApply: string[] = [];

    const controller = new webDoctor.DoctorGitignoreController({
      preview: async (payload) => {
        previewCall += 1;
        if (previewCall === 1) {
          return await new Promise<DoctorGitignorePreview>((resolve) => {
            resolveFirstPreview = resolve;
          });
        }
        return {
          ok: true,
          target: payload.target ?? "gitignore",
          targetDisplayPath: payload.target === "exclude" ? ".git/info/exclude" : ".gitignore",
          canApply: true,
          action: "create",
          planHash: `hash-${previewCall}`.padEnd(64, "0"),
          entries: report.entries,
          selectedPatterns: payload.patterns ?? [],
          managedBlockPresent: false,
          currentBlockPatterns: [],
          renderedBlock: "# block",
          trackedPaths: [],
          remediationCommand: null,
          warnings: [],
        };
      },
      apply: async (payload) => {
        if (payload.expectedPlanHash?.startsWith("hash-2")) {
          return {
            ok: false,
            errorCode: "PLAN_STALE",
            error: "Stale plan",
            preview: {
              ok: true,
              target: payload.target ?? "exclude",
              targetDisplayPath: ".git/info/exclude",
              canApply: true,
              action: "create",
              planHash: "f".repeat(64),
              entries: report.entries,
              selectedPatterns: payload.patterns,
              managedBlockPresent: false,
              currentBlockPatterns: [],
              renderedBlock: "# refreshed",
              trackedPaths: [],
              remediationCommand: null,
              warnings: [],
            },
          };
        }
        const updatedReport = makeSampleReport({
          status: "isolated",
          activeTarget: "gitignore", // Even if gitignore also has a block, controller must preserve user's selected exclude target
          targets: {
            gitignore: report.targets.gitignore,
            exclude: {
              target: "exclude",
              exists: true,
              managedBlockPresent: true,
              managedPatterns: payload.patterns,
            },
          },
        });
        return {
          ok: true,
          result: {
            ok: true,
            target: payload.target ?? "exclude",
            targetDisplayPath: ".git/info/exclude",
            action: "created",
            changed: true,
            appliedPatterns: payload.patterns,
            trackedPaths: [],
            remediationCommand: null,
            warnings: [],
          },
          report: updatedReport,
        };
      },
      remove: async () => ({
        ok: true,
        result: {
          ok: true,
          target: "exclude",
          targetDisplayPath: ".git/info/exclude",
          action: "removed",
          changed: true,
          removedPatterns: [".agent-team/"],
          warnings: [],
        },
        report: makeSampleReport({
          status: "partial",
          activeTarget: "gitignore",
        }),
      }),
      isMcpReadOnly: () => false,
    });

    controller.syncFromReport(report, "demo", "/tmp/demo", "antigravity");
    // Out-of-order preview race: start preview #1, then switch to exclude + preview #2, then resolve #1 late
    const p1 = controller.refreshPreview({
      report,
      project: "demo",
      workspace: "/tmp/demo",
      lockedIde: "antigravity",
    });
    assert.equal(controller.selectTarget("exclude", report, "antigravity"), true);
    controller.setPatternSelected("docs/mockups/", true);
    await controller.refreshPreview({
      report,
      project: "demo",
      workspace: "/tmp/demo",
      lockedIde: "antigravity",
    });
    assert.equal(controller.preview?.target, "exclude");
    assert.ok(controller.preview?.planHash.startsWith("hash-2"));

    // Resolve stale #1 late — must NOT clobber #2
    resolveFirstPreview({
      ok: true,
      target: "gitignore",
      targetDisplayPath: ".gitignore",
      canApply: true,
      action: "update",
      planHash: "stale-1".padEnd(64, "0"),
      entries: report.entries,
      selectedPatterns: [".agent-team/"],
      managedBlockPresent: true,
      currentBlockPatterns: [".agent-team/"],
      renderedBlock: "# stale",
      trackedPaths: [],
      remediationCommand: null,
      warnings: [],
    });
    await p1;
    assert.equal(controller.preview?.target, "exclude");
    assert.ok(controller.preview?.planHash.startsWith("hash-2"));

    // 409 PLAN_STALE preserves user selection (including docs/mockups/) and updates planHash
    await controller.apply({
      report,
      projectId: "demo",
      workspace: "/tmp/demo",
      lockedIde: "antigravity",
    });
    assert.equal(controller.notice?.kind, "warn");
    assert.equal(controller.selected.has("docs/mockups/"), true);
    assert.equal(controller.preview?.planHash, "f".repeat(64));
    assert.equal(controller.busy, "idle");

    // Successful apply on exclude locks busy until post-apply preview finishes and preserves exclude target
    await controller.apply({
      report,
      projectId: "demo",
      workspace: "/tmp/demo",
      lockedIde: "antigravity",
      onReportUpdated: (next) => {
        report = next;
      },
      onUpdate: () => {
        busyStatesDuringApply.push(controller.busy);
      },
    });
    assert.equal(controller.target, "exclude");
    assert.equal(controller.busy, "idle");
    assert.equal(controller.notice?.kind, "ok");
    // Busy stayed "applying" throughout post-mutation preview and only unlocked in finally
    assert.equal(busyStatesDuringApply.slice(0, -1).every((b) => b === "applying"), true);
    assert.equal(busyStatesDuringApply[busyStatesDuringApply.length - 1], "idle");

    // Remove on exclude also preserves exclude target even when report.activeTarget falls back to "gitignore"
    await controller.remove({
      report,
      projectId: "demo",
      workspace: "/tmp/demo",
      lockedIde: "antigravity",
      onReportUpdated: (next) => {
        report = next;
      },
    });
    assert.equal(controller.target, "exclude");
    assert.equal(controller.busy, "idle");
    assert.equal(controller.notice?.kind, "ok");
  });
});
