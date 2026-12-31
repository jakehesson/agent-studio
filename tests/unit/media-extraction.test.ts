import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runHookEmit } from "../../src/cli/commands/hook-emit.js";
import {
  IMAGE_MEDIA_EXTS,
  IMAGE_MIME_BY_EXT,
  MediaRefSchema,
  NormalizedEventSchema,
} from "../../src/schema/telemetry.js";
import { AntigravityAdapter } from "../../src/telemetry/adapters/antigravity.js";
import { ClaudeCodeAdapter } from "../../src/telemetry/adapters/claude-code.js";
import { CopilotVSCodeAdapter } from "../../src/telemetry/adapters/copilot-vscode.js";
import {
  classifyMediaTool,
  createDeterministicMediaId,
  createPendingMediaId,
  extractMediaRefsFromEnvelopeText,
  extractMediaRefsFromToolCall,
  extractMediaRefsFromToolResult,
  mergeMediaRefs,
  normalizeMediaPath,
} from "../../src/telemetry/media.js";
import { buildSessionSnapshot } from "../../src/telemetry/normalizer.js";
import { PushBus } from "../../src/telemetry/push-bus.js";
import {
  canonicalDedupToolName,
  computeToolSignature,
  summarizeToolCall,
  type EnrichedEvent,
} from "../../src/telemetry/types.js";

describe("Story A — Media Schema, Extraction, Normalization & Cross-IDE Adapters (S1-199)", () => {
  let tmpDir: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "av-media-extract-"));
    origHome = process.env.AGENT_STUDIO_HOME;
    process.env.AGENT_STUDIO_HOME = path.join(tmpDir, "studio-home");
  });

  afterEach(async () => {
    if (origHome === undefined) {
      delete process.env.AGENT_STUDIO_HOME;
    } else {
      process.env.AGENT_STUDIO_HOME = origHome;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. Layer 0 schema constants & MediaRefSchema / NormalizedEventSchema compatibility", () => {
    assert.deepEqual(
      [...IMAGE_MEDIA_EXTS],
      [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".ico"],
    );
    for (const ext of IMAGE_MEDIA_EXTS) {
      assert.ok(IMAGE_MIME_BY_EXT[ext], `Missing MIME mapping for ${ext}`);
    }

    const parsedRef = MediaRefSchema.parse({
      id: "m_0123456789abcdef",
      rawPath: "assets/hero.png",
      normalizedPath: "d:/repo/assets/hero.png",
      label: "hero.png",
      action: "created",
      source: "tool_args",
    });
    assert.equal(parsedRef.status, "ready");

    const evWithMedia = NormalizedEventSchema.parse({
      id: "ev-1",
      ts: "2026-12-31T00:00:00.000Z",
      ide: "antigravity",
      sessionId: "sess-1",
      agentId: "root",
      kind: "tool_start",
      summary: "Generated hero.png",
      mediaRefs: [parsedRef],
    });
    assert.equal(evWithMedia.mediaRefs?.length, 1);

    const legacyEv = NormalizedEventSchema.parse({
      id: "ev-2",
      ts: "2026-12-31T00:00:01.000Z",
      ide: "claude-code",
      sessionId: "sess-1",
      agentId: "root",
      kind: "tool_end",
      summary: "Completed Read",
    });
    assert.equal(legacyEv.mediaRefs, undefined);
  });

  it("2. normalizeMediaPath handles Windows/POSIX/file:// URIs, relative joins, case rules, and rejects non-images/schemes", () => {
    const winA = normalizeMediaPath(`"D:\\Work\\Repo\\assets\\..\\docs\\Hero.PNG?v=2#top"`);
    assert.deepEqual(winA, {
      canonicalKey: "d:/work/repo/docs/hero.png",
      normalizedPath: "D:/Work/Repo/docs/Hero.PNG",
      isAbsolute: true,
    });

    const fileWin = normalizeMediaPath("file:///D:/Work/Repo/sub%20dir/banner.webp#frag");
    assert.deepEqual(fileWin, {
      canonicalKey: "d:/work/repo/sub dir/banner.webp",
      normalizedPath: "D:/Work/Repo/sub dir/banner.webp",
      isAbsolute: true,
    });

    const posixUpper = normalizeMediaPath("/Users/Alice/Art/Hero.PNG");
    const posixLower = normalizeMediaPath("/Users/Alice/Art/hero.png");
    assert.ok(posixUpper && posixLower);
    assert.equal(posixUpper.canonicalKey, "/Users/Alice/Art/Hero.PNG");
    assert.notEqual(posixUpper.canonicalKey, posixLower.canonicalKey);

    const relWithWs = normalizeMediaPath("./assets/logo.svg", "D:\\Projects\\App\\");
    assert.deepEqual(relWithWs, {
      canonicalKey: "d:/projects/app/assets/logo.svg",
      normalizedPath: "D:/Projects/App/assets/logo.svg",
      isAbsolute: true,
    });

    const relNoWs = normalizeMediaPath("Assets/Icon.ICO");
    assert.deepEqual(relNoWs, {
      canonicalKey: "assets/icon.ico",
      normalizedPath: "Assets/Icon.ICO",
      isAbsolute: false,
    });

    // Rejects external schemes, malformed %, null bytes, and non-image extensions
    assert.equal(normalizeMediaPath("https://example.com/hero.png"), null);
    assert.equal(normalizeMediaPath("http://localhost:3000/a.png"), null);
    assert.equal(normalizeMediaPath("data:image/png;base64,AAAA.png"), null);
    assert.equal(normalizeMediaPath("javascript:alert(1)//a.png"), null);
    assert.equal(normalizeMediaPath("file:///D:/bad%ZZpath/a.png"), null);
    assert.equal(normalizeMediaPath("D:/bad\u0000/a.png"), null);
    assert.equal(normalizeMediaPath("D:/Work/src/index.ts"), null);
    assert.equal(normalizeMediaPath("D:/Work/docs/spec.pdf"), null);

    const id1 = createDeterministicMediaId("sess-1", winA!.canonicalKey);
    const id2 = createDeterministicMediaId("sess-1", winA!.canonicalKey);
    assert.match(id1, /^m_[a-f0-9]{16}$/);
    assert.equal(id1, id2);

    const pid = createPendingMediaId("sess-1", "tc-1", "hero-banner");
    assert.match(pid, /^p_[a-f0-9]{16}$/);
  });

  it("3. classifyMediaTool, canonicalDedupToolName, computeToolSignature, and summarizeToolCall handle media & write_to_file tools", () => {
    assert.equal(classifyMediaTool("write_to_file"), "create");
    assert.equal(classifyMediaTool("generate_image"), "create");
    assert.equal(classifyMediaTool("edit_image"), "edit");
    assert.equal(classifyMediaTool("save_image"), "create");
    assert.equal(classifyMediaTool("browser_take_screenshot"), "create");
    assert.equal(classifyMediaTool("read_file"), "examine");
    assert.equal(
      classifyMediaTool("str_replace_editor", { command: "view" }),
      "examine",
    );
    assert.equal(
      classifyMediaTool("str_replace_editor", { command: "create" }),
      "create",
    );
    assert.equal(
      classifyMediaTool("call_mcp_tool", {
        ServerName: "ideogram-local",
        ToolName: "generate_image",
        Arguments: { ImageName: "hero" },
      }),
      "create",
    );
    assert.equal(classifyMediaTool("mcp__ideogram-local__edit_image"), "edit");
    assert.equal(classifyMediaTool("run_command"), "none");

    assert.equal(canonicalDedupToolName("write_to_file"), "fs_edit");
    assert.equal(canonicalDedupToolName("save_image"), "fs_edit");
    assert.equal(canonicalDedupToolName("generate_image"), "media_gen");
    assert.equal(canonicalDedupToolName("edit_image"), "media_gen");
    assert.equal(canonicalDedupToolName("browser_take_screenshot"), "media_gen");

    assert.equal(
      computeToolSignature("generate_image", { ImageName: "hero-banner" }),
      "media:generate:hero-banner",
    );
    assert.equal(
      computeToolSignature(
        "call_mcp_tool",
        {
          ServerName: "ideogram-local",
          ToolName: "edit_image",
          Arguments: { output_path: "D:/repo/assets/hero-v2.png" },
        },
        { workspaceRoot: "D:/repo" },
      ),
      "media:edit:assets/hero-v2.png",
    );
    assert.equal(
      computeToolSignature(
        "browser_take_screenshot",
        { filename: "D:/repo/tmp/shot.png" },
        { workspaceRoot: "D:/repo" },
      ),
      "media:capture:tmp/shot.png",
    );
    assert.ok(
      computeToolSignature(
        "write_to_file",
        { TargetFile: "D:/repo/assets/diagram.svg", CodeContent: "<svg/>" },
        { workspaceRoot: "D:/repo" },
      )?.startsWith("write:assets/diagram.svg#"),
    );

    assert.equal(
      summarizeToolCall("generate_image", { ImageName: "hero-banner" }),
      "Generated hero-banner",
    );
    assert.equal(
      summarizeToolCall("call_mcp_tool", {
        ServerName: "ideogram-local",
        ToolName: "edit_image",
        Arguments: { output_path: "D:/repo/assets/hero-v2.png" },
      }),
      "Edited image hero-v2.png",
    );
    assert.equal(
      summarizeToolCall("browser_take_screenshot", { filename: "fold7.png" }),
      "Captured fold7.png",
    );
    assert.equal(
      summarizeToolCall("write_to_file", { TargetFile: "D:/repo/diagram.svg" }),
      "Wrote diagram.svg",
    );
  });

  it("4. extractMediaRefsFromToolCall classifies generate_image ImagePaths as referenced (never created) and ImageName as pending", () => {
    const refs = extractMediaRefsFromToolCall({
      sessionId: "sess-1",
      toolName: "call_mcp_tool",
      toolCallId: "tc-gen-1",
      workspacePath: "D:/Work/Repo",
      status: "pending",
      args: {
        ServerName: "ideogram-local",
        ToolName: "generate_image",
        Arguments: JSON.stringify({
          Prompt: "Hero illustration",
          ImageName: "hero-v2",
          ImagePaths: ["D:/Work/Repo/assets/ref-style.png", "assets/palette.webp"],
        }),
      },
    });

    const refEntries = refs.filter((r) => r.action === "referenced");
    const createdEntries = refs.filter((r) => r.action === "created");
    assert.equal(refEntries.length, 2);
    assert.equal(refEntries[0]?.label, "ref-style.png");
    assert.equal(refEntries[0]?.status, "ready");
    assert.equal(refEntries[1]?.normalizedPath, "D:/Work/Repo/assets/palette.webp");

    assert.equal(createdEntries.length, 1);
    assert.ok(createdEntries[0]!.id.startsWith("p_"));
    assert.equal(createdEntries[0]!.status, "pending");
    assert.equal(createdEntries[0]!.label, "hero-v2");
    assert.deepEqual(createdEntries[0]!.sourcePaths, [
      "D:/Work/Repo/assets/ref-style.png",
      "D:/Work/Repo/assets/palette.webp",
    ]);

    // Non-image write_to_file produces zero mediaRefs
    const tsWriteRefs = extractMediaRefsFromToolCall({
      sessionId: "sess-1",
      toolName: "write_to_file",
      toolCallId: "tc-ts-1",
      args: { TargetFile: "D:/Work/Repo/src/index.ts" },
    });
    assert.equal(tsWriteRefs.length, 0);

    // SVG write_to_file emits created mediaRef
    const svgWriteRefs = extractMediaRefsFromToolCall({
      sessionId: "sess-1",
      toolName: "write_to_file",
      toolCallId: "tc-svg-1",
      args: { TargetFile: "D:/Work/Repo/docs/flow.svg" },
    });
    assert.equal(svgWriteRefs.length, 1);
    assert.equal(svgWriteRefs[0]?.action, "created");
    assert.equal(svgWriteRefs[0]?.mimeType, "image/svg+xml");
  });

  it("5. extractMediaRefsFromToolResult parses JSON/text paths, excludes image_gen inputs, and preserves sourcePaths", () => {
    const refs = extractMediaRefsFromToolResult({
      sessionId: "sess-1",
      toolName: "mcp__ideogram-local__generate_image",
      toolCallId: "tc-gen-1",
      workspacePath: "D:/Work/Repo",
      sourcePaths: ["D:/Work/Repo/assets/ref-style.png"],
      resultObj: {
        savedPath: "D:/Work/Repo/assets/hero-v2.png",
        images: ["D:/Work/Repo/assets/ref-style.png", "D:/Work/Repo/assets/hero-v2-alt.png"],
      },
      resultText:
        'Using reference "D:/Work/Repo/assets/ref-style.png", generated file:///D:/Work/Repo/assets/hero-v2.png',
    });

    assert.equal(refs.length, 2);
    assert.ok(refs.every((r) => r.action === "created"));
    assert.ok(refs.every((r) => r.status === "ready"));
    assert.ok(!refs.some((r) => r.label === "ref-style.png"));
    assert.deepEqual(refs[0]?.sourcePaths, ["D:/Work/Repo/assets/ref-style.png"]);
  });

  it("6. mergeMediaRefs & buildSessionSnapshot merge hook + passive mediaRefs without clobbering", () => {
    const pendingRef = extractMediaRefsFromToolCall({
      sessionId: "sess-m",
      toolName: "generate_image",
      toolCallId: "tc-1",
      args: {
        output_path: "D:/Work/Repo/assets/out.png",
        ImagePaths: ["D:/Work/Repo/assets/a.png"],
      },
      status: "pending",
    });
    const readyRef = extractMediaRefsFromToolResult({
      sessionId: "sess-m",
      toolName: "generate_image",
      toolCallId: "tc-1",
      sourcePaths: ["D:/Work/Repo/assets/b.png"],
      resultObj: { outputPath: "D:/Work/Repo/assets/out.png" },
    });

    const merged = mergeMediaRefs(pendingRef, readyRef);
    const out = merged.find((r) => r.action === "created");
    assert.ok(out);
    assert.equal(out.status, "ready");
    assert.deepEqual(out.sourcePaths, [
      "D:/Work/Repo/assets/a.png",
      "D:/Work/Repo/assets/b.png",
    ]);

    const hookEvent: EnrichedEvent = {
      id: "ev-hook",
      ts: "2026-12-31T01:00:00.000Z",
      epoch: 1798678800,
      ide: "claude-code",
      channel: "hook",
      sessionId: "sess-m",
      agentId: "root",
      kind: "tool_end",
      toolName: "generate_image",
      toolCallId: "tc-1",
      summary: "Completed Generated out.png",
      mediaRefs: pendingRef,
      payload: { fromHook: true },
    };
    const passiveEvent: EnrichedEvent = {
      id: "ev-passive",
      ts: "2026-12-31T01:00:01.000Z",
      epoch: 1798678801,
      ide: "claude-code",
      channel: "passive",
      sessionId: "sess-m",
      agentId: "root",
      kind: "tool_end",
      toolName: "generate_image",
      toolCallId: "tc-1",
      summary: "Completed Generated out.png",
      mediaRefs: readyRef,
      payload: { fromPassive: true },
    };

    const snap = buildSessionSnapshot([hookEvent, passiveEvent], {
      sessionId: "sess-m",
      ide: "claude-code",
      nowEpochSec: 1798678805,
    });
    assert.equal(snap.events.length, 1);
    const mergedEv = snap.events[0]!;
    assert.equal(mergedEv.mediaRefs?.length, 2);
    assert.equal(
      mergedEv.mediaRefs?.find((r) => r.action === "created")?.status,
      "ready",
    );
    assert.equal(
      mergedEv.mediaRefs?.find((r) => r.action === "referenced")?.label,
      "a.png",
    );
  });

  it("7. AntigravityAdapter extracts long (>220 char) paths before 200-char arg & 400-char outputPreview truncation", async () => {
    const brainDir = path.join(tmpDir, "brain");
    const cid = "bbbbbbbb-1111-2222-3333-444444444444";
    const tpath = path.join(
      brainDir,
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.mkdir(path.dirname(tpath), { recursive: true });

    const deepSeg = "nested-directory-segment-".repeat(8);
    const longSvgPath = `D:/Work/Projects/VeryLongWorkspace/${deepSeg}/assets/architecture-diagram-final.svg`;
    assert.ok(longSvgPath.length > 220);
    const longGenOutPath = `D:/Work/Projects/VeryLongWorkspace/${deepSeg}/renders/hero-preview-render.png`;
    assert.ok(longGenOutPath.length > 220);
    const refImgPath = `D:/Work/Projects/VeryLongWorkspace/refs/style-guide.png`;
    const paddedResultText = `${"Generated image metadata padding. ".repeat(15)} Saved image to "${longGenOutPath}"`;
    assert.ok(paddedResultText.indexOf(longGenOutPath) > 400);

    const rows = [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-31T02:00:00Z",
        content:
          'Active Workspaces:\n- D:/Work/Projects/VeryLongWorkspace\n<attachment filepath="D:/Work/Projects/VeryLongWorkspace/inputs/sketch.png">sketch.png</attachment>\nBuild the hero card.',
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-31T02:00:01Z",
        tool_calls: [
          {
            name: "write_to_file",
            args: {
              TargetFile: JSON.stringify(longSvgPath),
              CodeContent: "<svg xmlns='http://www.w3.org/2000/svg'/>",
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: "ideogram-local",
              ToolName: "generate_image",
              Arguments: JSON.stringify({
                ImageName: "hero-preview",
                ImagePaths: [refImgPath],
                Prompt: "Hero banner",
              }),
            },
          },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-31T02:00:02Z",
        content: "File written successfully.",
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-31T02:00:03Z",
        content: paddedResultText,
      },
    ];
    await fs.writeFile(
      tpath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new AntigravityAdapter({ brainDir });
    const discovered = await adapter.discoverSessions();
    assert.equal(discovered.length, 1);
    const events = await adapter.parseSession(discovered[0]!);

    const userEv = events.find((e) => e.kind === "user_input");
    assert.equal(userEv?.mediaRefs?.[0]?.action, "attached");
    assert.equal(userEv?.mediaRefs?.[0]?.label, "sketch.png");

    const svgStart = events.find(
      (e) => e.kind === "tool_start" && e.toolName === "write_to_file",
    );
    assert.equal(svgStart?.mediaRefs?.[0]?.rawPath, longSvgPath);
    assert.equal(svgStart?.mediaRefs?.[0]?.normalizedPath, longSvgPath);

    const genStart = events.find(
      (e) => e.kind === "tool_start" && e.toolName === "call_mcp_tool",
    );
    assert.ok(genStart?.mediaRefs?.some((r) => r.action === "referenced" && r.rawPath === refImgPath));
    assert.ok(genStart?.mediaRefs?.some((r) => r.action === "created" && r.status === "pending"));

    const genEnd = events.find(
      (e) => e.kind === "tool_end" && e.toolName === "call_mcp_tool",
    );
    const createdEnd = genEnd?.mediaRefs?.find((r) => r.action === "created");
    assert.ok(createdEnd);
    assert.equal(createdEnd.rawPath, longGenOutPath);
    assert.equal(createdEnd.status, "ready");
    assert.deepEqual(createdEnd.sourcePaths, [refImgPath]);
  });

  it("8. ClaudeCodeAdapter extracts mediaRefs before 300-char result preview truncation", async () => {
    const claudeDir = path.join(tmpDir, "claude");
    const projDir = path.join(claudeDir, "projects", "demo-proj");
    await fs.mkdir(projDir, { recursive: true });
    const sid = "claude-media-1";
    const jsonlPath = path.join(projDir, `${sid}.jsonl`);

    const outImg = "D:/Work/Demo/assets/claude-generated-hero.png";
    const refImg = "D:/Work/Demo/assets/input-wireframe.png";
    const longResult = `${"Model output details ".repeat(20)} Saved to ${outImg}`;
    assert.ok(longResult.indexOf(outImg) > 300);

    const rows = [
      {
        type: "user",
        uuid: "u-1",
        timestamp: "2026-12-31T03:00:00Z",
        cwd: "D:/Work/Demo",
        message: {
          role: "user",
          content: '<attachment filepath="D:/Work/Demo/refs/brief.png">brief.png</attachment>\nCreate hero',
        },
      },
      {
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-12-31T03:00:01Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-gen-1",
              name: "mcp__ideogram-local__generate_image",
              input: {
                ImageName: "hero",
                ImagePaths: [refImg],
              },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "u-2",
        timestamp: "2026-12-31T03:00:02Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-gen-1",
              content: longResult,
            },
          ],
        },
      },
    ];
    await fs.writeFile(
      jsonlPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new ClaudeCodeAdapter({
      projectsDir: path.join(claudeDir, "projects"),
    });
    const sessions = await adapter.discoverSessions();
    assert.equal(sessions.length, 1);
    const events = await adapter.parseSession(sessions[0]!);

    const userEv = events.find((e) => e.kind === "user_input");
    assert.equal(userEv?.mediaRefs?.[0]?.action, "attached");
    assert.equal(userEv?.mediaRefs?.[0]?.label, "brief.png");

    const startEv = events.find((e) => e.kind === "tool_start");
    assert.ok(startEv?.mediaRefs?.some((r) => r.action === "referenced" && r.label === "input-wireframe.png"));
    assert.ok(startEv?.mediaRefs?.some((r) => r.action === "created" && r.status === "pending"));

    const endEv = events.find((e) => e.kind === "tool_end");
    const created = endEv?.mediaRefs?.find((r) => r.action === "created");
    assert.ok(created);
    assert.equal(created.rawPath, outImg);
    assert.deepEqual(created.sourcePaths, [refImg]);
  });

  it("9. CopilotVSCodeAdapter extracts mediaRefs from tool args and structured completion results", async () => {
    const copilotHomeDir = path.join(tmpDir, "copilot-home");
    const storageDir = path.join(tmpDir, "copilot-storage");
    const sessionDir = path.join(copilotHomeDir, "session-state", "copilot-media-1");
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.mkdir(storageDir, { recursive: true });
    const eventsPath = path.join(sessionDir, "events.jsonl");

    const outImg = "D:/Work/Demo/renders/copilot-banner.png";
    const refImg = "D:/Work/Demo/refs/palette.png";
    const rows = [
      {
        type: "session.start",
        timestamp: "2026-12-31T04:00:00Z",
        data: { sessionId: "copilot-media-1", context: { cwd: "D:/Work/Demo" } },
      },
      {
        type: "tool.execution_start",
        timestamp: "2026-12-31T04:00:01Z",
        data: {
          toolCallId: "cp-call-1",
          toolName: "edit_image",
          arguments: {
            image_path: refImg,
            ImageName: "copilot-banner",
          },
        },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-12-31T04:00:02Z",
        data: {
          toolCallId: "cp-call-1",
          toolName: "edit_image",
          success: true,
          result: {
            outputPath: outImg,
          },
        },
      },
    ];
    await fs.writeFile(
      eventsPath,
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const adapter = new CopilotVSCodeAdapter({ storageDir, copilotHomeDir });
    const sessions = await adapter.discoverSessions();
    assert.equal(sessions.length, 1);
    const events = await adapter.parseSession(sessions[0]!);

    const startEv = events.find((e) => e.kind === "tool_start");
    assert.ok(startEv?.mediaRefs?.some((r) => r.action === "referenced" && r.label === "palette.png"));
    assert.ok(startEv?.mediaRefs?.some((r) => r.action === "edited" && r.status === "pending"));

    const endEv = events.find((e) => e.kind === "tool_end");
    const edited = endEv?.mediaRefs?.find((r) => r.action === "edited");
    assert.ok(edited);
    assert.equal(edited.rawPath, outImg);
    assert.deepEqual(edited.sourcePaths, [refImg]);
  });

  it("10. hook-emit.ts enforces write_to_file guardrail and attaches mediaRefs on PreToolUse & PostToolUse", async () => {
    const ws = path.join(tmpDir, "ws-hook");
    await fs.mkdir(path.join(ws, ".agent-team"), { recursive: true });
    await fs.writeFile(
      path.join(ws, ".agent-team", "team.yaml"),
      `schemaVersion: 1\nproject:\n  id: demo-proj\n  name: Demo\nworkflow:\n  orchestratorReadOnly: true\nroles:\n  - id: orchestrator\n    kind: orchestrator\n`,
      "utf8",
    );

    // 1. write_to_file denied for orchestrator
    const denyRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--no-http", "--cwd", ws],
      {
        stdinText: JSON.stringify({
          session_id: "hook-s1",
          hook_event_name: "PreToolUse",
          agent_role: "orchestrator",
          tool_name: "write_to_file",
          tool_use_id: "ht-deny",
          tool_input: { TargetFile: path.join(ws, "docs", "diagram.svg") },
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    assert.equal(denyRes.denied, true);

    // 2. PreToolUse generate_image emits pending created + ready referenced
    const preRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PreToolUse", "--no-http", "--cwd", ws],
      {
        stdinText: JSON.stringify({
          session_id: "hook-s1",
          hook_event_name: "PreToolUse",
          tool_name: "generate_image",
          tool_use_id: "ht-gen-1",
          tool_input: {
            ImageName: "hero-shot",
            ImagePaths: ["refs/mood.png"],
          },
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    assert.equal(preRes.denied, false);
    assert.ok(preRes.event?.mediaRefs?.some((r) => r.action === "referenced" && r.label === "mood.png"));
    assert.ok(preRes.event?.mediaRefs?.some((r) => r.action === "created" && r.status === "pending" && r.id.startsWith("p_")));

    // 3. PostToolUse generate_image resolves ready m_... ref with sourcePaths and drops stale p_... placeholder
    const outPath = path.join(ws, "assets", "hero-shot.png");
    const postRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUse", "--no-http", "--cwd", ws],
      {
        stdinText: JSON.stringify({
          session_id: "hook-s1",
          hook_event_name: "PostToolUse",
          tool_name: "generate_image",
          tool_use_id: "ht-gen-1",
          tool_input: {
            ImageName: "hero-shot",
            ImagePaths: ["refs/mood.png"],
          },
          tool_response: {
            savedPath: outPath,
          },
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    assert.equal(postRes.denied, false);
    const created = postRes.event?.mediaRefs?.find((r) => r.action === "created");
    assert.ok(created);
    assert.ok(created.id.startsWith("m_"));
    assert.equal(created.status, "ready");
    assert.equal(created.sourcePaths?.length, 1);
    assert.ok(!postRes.event?.mediaRefs?.some((r) => r.id.startsWith("p_")));
  });

  it("11. extractMediaRefsFromEnvelopeText extracts <attachment> image paths", () => {
    const refs = extractMediaRefsFromEnvelopeText({
      sessionId: "sess-env",
      workspacePath: "D:/Work/Demo",
      text: '<attachments><attachment filepath="docs/mockups/shot.png">shot.png</attachment><attachment filepath="src/app.ts">app.ts</attachment></attachments>\nCheck this mockup',
    });
    assert.equal(refs.length, 1);
    assert.equal(refs[0]?.action, "attached");
    assert.equal(refs[0]?.normalizedPath, "D:/Work/Demo/docs/mockups/shot.png");
  });

  it("12. PushBus.pollFiles & coerceToEnrichedEvent preserve validated mediaRefs from polled .agent-studio/telemetry.jsonl", async () => {
    const ws = path.join(tmpDir, "ws-poll");
    await fs.mkdir(path.join(ws, ".agent-studio"), { recursive: true });
    const outPath = path.join(ws, "renders", "polled-hero.png");

    const emitRes = await runHookEmit(
      ["--ide", "claude-code", "--event", "PostToolUse", "--no-http", "--cwd", ws],
      {
        stdinText: JSON.stringify({
          session_id: "hook-poll-s1",
          hook_event_name: "PostToolUse",
          tool_name: "generate_image",
          tool_use_id: "ht-poll-1",
          tool_input: {
            ImageName: "polled-hero",
            ImagePaths: ["refs/mood.png"],
          },
          tool_response: {
            savedPath: outPath,
          },
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    assert.equal(emitRes.deliveredVia, "file");

    const bus = new PushBus({
      extraWorkspaces: [ws],
      includeGlobalTelemetryFile: false,
    });
    const polled = await bus.pollFiles();
    assert.equal(polled.accepted, 1);

    const sessionEvents = bus.getSessionEvents("hook-poll-s1");
    assert.equal(sessionEvents.length, 1);
    const created = sessionEvents[0]?.mediaRefs?.find((r) => r.action === "created");
    const referenced = sessionEvents[0]?.mediaRefs?.find((r) => r.action === "referenced");
    assert.ok(created);
    assert.ok(created.id.startsWith("m_"));
    assert.equal(created.label, "polled-hero.png");
    assert.equal(created.status, "ready");
    assert.ok(referenced);
    assert.equal(referenced.label, "mood.png");
  });
});
