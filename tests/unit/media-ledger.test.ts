import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDeterministicMediaId } from "../../src/telemetry/media.js";
import {
  buildLightboxSlides,
  deriveMediaLedger,
  getBubbleMediaSuppressedPaths,
  groupBubbleMediaCards,
  groupBubbleMediaChips,
  isTallImageDimensions,
  normalizeClientMediaPathKey,
} from "../../web/src/state/mediaLedger.js";
import type { MediaRef, NormalizedEvent } from "../../web/src/types.js";

function makeEvent(
  overrides: Partial<NormalizedEvent> & { id: string; epoch: number }
): NormalizedEvent {
  return {
    ts: new Date(overrides.epoch * 1000).toISOString(),
    ide: "antigravity",
    sessionId: "sess-media-1",
    workspacePath: "D:/Work/Repo",
    agentId: "ux",
    agentLabel: "UX Designer",
    kind: "tool_start",
    summary: "",
    ...overrides,
  };
}

function makeRef(overrides: Partial<MediaRef> & { id: string; rawPath: string }): MediaRef {
  const parts = overrides.rawPath.replace(/\\/g, "/").split("/");
  return {
    label: parts[parts.length - 1] || "image.png",
    action: "created",
    source: "tool_result",
    status: "ready",
    ...overrides,
  };
}

describe("mediaLedger create-once dedup & examine lineage", () => {
  it("renders created image once and attaches Examine lineage jump chips across 3 reads", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-ux-tool",
        epoch: 100,
        agentId: "ux",
        agentLabel: "UX Designer",
        kind: "tool_end",
        toolName: "generate_image",
        toolCallId: "tc-gen-1",
        mediaRefs: [
          makeRef({
            id: "m_hero111122223333",
            rawPath: "docs/assets/hero.png",
            normalizedPath: "d:/work/repo/docs/assets/hero.png",
            action: "created",
            toolName: "generate_image",
            toolCallId: "tc-gen-1",
          }),
        ],
      }),
      makeEvent({
        id: "msg-ux-1",
        epoch: 101,
        agentId: "ux",
        agentLabel: "UX Designer",
        kind: "message",
        summary: "Created hero.png",
      }),
      makeEvent({
        id: "ev-fe-read",
        epoch: 110,
        agentId: "fe",
        agentLabel: "Frontend Eng.",
        kind: "tool_end",
        toolName: "read_file",
        toolCallId: "tc-read-fe",
        mediaRefs: [
          makeRef({
            id: "m_hero111122223333",
            rawPath: "docs/assets/hero.png",
            normalizedPath: "d:/work/repo/docs/assets/hero.png",
            action: "examined",
            source: "tool_args",
            toolName: "read_file",
            toolCallId: "tc-read-fe",
          }),
        ],
      }),
      makeEvent({
        id: "msg-fe-1",
        epoch: 111,
        agentId: "fe",
        agentLabel: "Frontend Eng.",
        kind: "message",
        summary: "Checked layout proportions",
      }),
      makeEvent({
        id: "ev-qa-read",
        epoch: 120,
        agentId: "qa",
        agentLabel: "QA Validator",
        kind: "tool_end",
        toolName: "view_file",
        toolCallId: "tc-read-qa",
        mediaRefs: [
          makeRef({
            id: "m_hero111122223333",
            rawPath: "docs/assets/hero.png",
            normalizedPath: "d:/work/repo/docs/assets/hero.png",
            action: "examined",
            source: "tool_args",
            toolName: "view_file",
            toolCallId: "tc-read-qa",
          }),
        ],
      }),
      makeEvent({
        id: "msg-qa-1",
        epoch: 121,
        agentId: "qa",
        agentLabel: "QA Validator",
        kind: "message",
        summary: "Checked contrast",
      }),
      makeEvent({
        id: "ev-root-read",
        epoch: 130,
        agentId: "root",
        agentLabel: "Coordinator",
        kind: "tool_end",
        toolName: "read_file",
        toolCallId: "tc-read-root",
        mediaRefs: [
          makeRef({
            id: "m_hero111122223333",
            rawPath: "docs/assets/hero.png",
            normalizedPath: "d:/work/repo/docs/assets/hero.png",
            action: "examined",
            source: "tool_args",
            toolName: "read_file",
            toolCallId: "tc-read-root",
          }),
        ],
      }),
      makeEvent({
        id: "msg-root-1",
        epoch: 131,
        agentId: "root",
        agentLabel: "Coordinator",
        kind: "assistant_turn_end",
        summary: "Verified hero.png",
      }),
    ];

    const ledger = deriveMediaLedger(events, { workspacePath: "D:/Work/Repo" });
    assert.equal(ledger.createdCount, 1);
    assert.equal(ledger.examinedCount, 3);
    assert.equal(ledger.preexistingCount, 0);
    assert.equal(ledger.duplicatesPrevented, 3);

    const hero = ledger.assetsById.get("m_hero111122223333");
    assert.ok(hero);
    assert.equal(hero.origin, "created");
    assert.equal(hero.ownerEventId, "msg-ux-1");
    assert.equal(hero.examinedBy.length, 3);
    assert.deepEqual(
      hero.examinedBy.map((e) => e.eventId),
      ["msg-fe-1", "msg-qa-1", "msg-root-1"]
    );

    const uxPlan = ledger.byBubbleEventId.get("msg-ux-1");
    assert.equal(uxPlan?.cards.length, 1);
    assert.equal(uxPlan?.chips.length, 0);

    for (const examMsgId of ["msg-fe-1", "msg-qa-1", "msg-root-1"]) {
      const plan = ledger.byBubbleEventId.get(examMsgId);
      assert.equal(plan?.cards.length, 0);
      assert.equal(plan?.chips.length, 1);
      assert.equal(plan?.chips[0]?.kind, "examined");
      assert.equal(plan?.chips[0]?.targetEventId, "msg-ux-1");
    }
  });

  it("keeps pre-existing repo images chip-only and promotes them when overwritten in place", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-qa-pre",
        epoch: 200,
        agentId: "qa",
        agentLabel: "QA Validator",
        kind: "tool_end",
        toolName: "read_file",
        toolCallId: "tc-pre-1",
        mediaRefs: [
          makeRef({
            id: "m_logo000011112222",
            rawPath: "docs/legacy-logo.png",
            normalizedPath: "d:/work/repo/docs/legacy-logo.png",
            action: "examined",
            source: "tool_args",
          }),
        ],
      }),
      makeEvent({
        id: "msg-qa-pre",
        epoch: 201,
        agentId: "qa",
        agentLabel: "QA Validator",
        kind: "message",
        summary: "Inspected legacy logo",
      }),
    ];

    const preLedger = deriveMediaLedger(events, { workspacePath: "D:/Work/Repo" });
    assert.equal(preLedger.createdCount, 0);
    assert.equal(preLedger.preexistingCount, 1);
    assert.equal(preLedger.duplicatesPrevented, 0);
    const preBubble = preLedger.byBubbleEventId.get("msg-qa-pre");
    assert.equal(preBubble?.cards.length, 0);
    assert.equal(preBubble?.chips.length, 1);
    assert.equal(preBubble?.chips[0]?.kind, "preexisting");

    // Now overwrite legacy-logo.png at Turn 2
    const promotedEvents: NormalizedEvent[] = [
      ...events,
      makeEvent({
        id: "ev-ux-overwrite-pre",
        epoch: 210,
        agentId: "ux",
        agentLabel: "UX Designer",
        kind: "tool_end",
        toolName: "edit_image",
        toolCallId: "tc-edit-pre",
        mediaRefs: [
          makeRef({
            id: "m_logo000011112222",
            rawPath: "docs/legacy-logo.png",
            normalizedPath: "d:/work/repo/docs/legacy-logo.png",
            action: "edited",
            toolName: "edit_image",
          }),
        ],
      }),
      makeEvent({
        id: "msg-ux-overwrite-pre",
        epoch: 211,
        agentId: "ux",
        agentLabel: "UX Designer",
        kind: "message",
        summary: "Updated legacy logo in place",
      }),
    ];

    const promoted = deriveMediaLedger(promotedEvents, {
      workspacePath: "D:/Work/Repo",
    });
    assert.equal(promoted.createdCount, 1);
    assert.equal(promoted.preexistingCount, 0);
    const logo = promoted.assetsById.get("m_logo000011112222");
    assert.ok(logo);
    assert.equal(logo.origin, "created");
    assert.equal(logo.ownerEventId, "msg-ux-overwrite-pre");
    assert.equal(logo.revision, 2);
    assert.equal(logo.priorExaminations?.length, 0);
    assert.equal(
      promoted.byBubbleEventId.get("msg-ux-overwrite-pre")?.cards.length,
      1
    );
  });

  it("handles same-path overwrite of a created image by bumping revision and emitting an updated chip", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-c1",
        epoch: 300,
        toolName: "generate_image",
        kind: "tool_end",
        mediaRefs: [
          makeRef({
            id: "m_card111122223333",
            rawPath: "docs/card.png",
            normalizedPath: "d:/work/repo/docs/card.png",
            action: "created",
          }),
        ],
      }),
      makeEvent({
        id: "msg-c1",
        epoch: 301,
        kind: "message",
        summary: "Initial card",
      }),
      makeEvent({
        id: "ev-c2",
        epoch: 320,
        toolName: "edit_image",
        kind: "tool_end",
        mediaRefs: [
          makeRef({
            id: "m_card111122223333",
            rawPath: "docs/card.png",
            normalizedPath: "d:/work/repo/docs/card.png",
            action: "edited",
            toolName: "edit_image",
          }),
        ],
      }),
      makeEvent({
        id: "msg-c2",
        epoch: 321,
        kind: "message",
        summary: "Refined card in place",
      }),
    ];

    const ledger = deriveMediaLedger(events, { workspacePath: "D:/Work/Repo" });
    assert.equal(ledger.createdCount, 1);
    assert.equal(ledger.duplicatesPrevented, 1);

    const card = ledger.assetsById.get("m_card111122223333");
    assert.ok(card);
    assert.equal(card.revision, 2);
    assert.equal(card.versionTag, "320-r2");
    assert.equal(card.ownerEventId, "msg-c1");
    assert.equal(card.revisions.length, 2);

    const secondBubble = ledger.byBubbleEventId.get("msg-c2");
    assert.equal(secondBubble?.cards.length, 0);
    assert.equal(secondBubble?.chips.length, 1);
    assert.equal(secondBubble?.chips[0]?.kind, "updated");
    assert.equal(secondBubble?.chips[0]?.rev, 2);
    assert.equal(secondBubble?.chips[0]?.targetEventId, "msg-c1");
  });

  it("links derivative edit_image assets via derivedFrom without duplicating source", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-v1",
        epoch: 400,
        kind: "tool_end",
        toolName: "generate_image",
        mediaRefs: [
          makeRef({
            id: "m_v100000000000001",
            rawPath: "D:\\Work\\Repo\\docs\\hero.png",
            normalizedPath: "d:/work/repo/docs/hero.png",
            action: "created",
          }),
        ],
      }),
      makeEvent({ id: "msg-v1", epoch: 401, kind: "message", summary: "v1" }),
      makeEvent({
        id: "ev-v2",
        epoch: 410,
        kind: "tool_end",
        toolName: "edit_image",
        mediaRefs: [
          makeRef({
            id: "m_v200000000000002",
            rawPath: "docs/hero-v2.png",
            normalizedPath: "d:/work/repo/docs/hero-v2.png",
            action: "edited",
            toolName: "edit_image",
            sourcePaths: ["docs/hero.png"],
          }),
          makeRef({
            id: "m_v100000000000001",
            rawPath: "docs/hero.png",
            normalizedPath: "d:/work/repo/docs/hero.png",
            action: "referenced",
            source: "tool_args",
            toolName: "edit_image",
          }),
        ],
      }),
      makeEvent({ id: "msg-v2", epoch: 411, kind: "message", summary: "v2" }),
    ];

    const ledger = deriveMediaLedger(events, { workspacePath: "D:/Work/Repo" });
    assert.equal(ledger.createdCount, 2);
    const v1 = ledger.assetsById.get("m_v100000000000001");
    const v2 = ledger.assetsById.get("m_v200000000000002");
    assert.ok(v1 && v2);
    assert.equal(v2.derivedFromMediaId, "m_v100000000000001");
    assert.equal(v2.derivedFromLabel, "hero.png");
    assert.equal(v1.derivatives.length, 1);
    assert.equal(v1.derivatives[0]?.eventId, "msg-v2");

    // Redundant referenced chip suppressed on msg-v2 because card already shows From hero.png
    const bubbleV2 = ledger.byBubbleEventId.get("msg-v2");
    assert.equal(bubbleV2?.cards.length, 1);
    assert.equal(bubbleV2?.chips.length, 0);

    // Lightbox slide for v2 carries derivedFromOwnerEventId pointing to msg-v1
    const v2Slides = buildLightboxSlides(ledger, { bubbleEventId: "msg-v2" });
    assert.equal(v2Slides.length, 1);
    assert.equal(v2Slides[0]?.derivedFromMediaId, "m_v100000000000001");
    assert.equal(v2Slides[0]?.derivedFromOwnerEventId, "msg-v1");
  });

  it("groups 4+ created images into 3 visible tiles + overflow and collapses 3+ examined chips", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-batch",
        epoch: 500,
        kind: "tool_end",
        toolName: "generate_image",
        mediaRefs: [
          makeRef({ id: "m_b1", rawPath: "a.png", action: "created" }),
          makeRef({ id: "m_b2", rawPath: "b.png", action: "created" }),
          makeRef({ id: "m_b3", rawPath: "c.png", action: "created" }),
          makeRef({ id: "m_b4", rawPath: "d.png", action: "created" }),
        ],
      }),
      makeEvent({ id: "msg-batch", epoch: 501, kind: "message", summary: "4 imgs" }),
      makeEvent({
        id: "ev-read-batch",
        epoch: 510,
        agentId: "fe",
        agentLabel: "Frontend Eng.",
        kind: "tool_end",
        toolName: "read_file",
        mediaRefs: [
          makeRef({ id: "m_b1", rawPath: "a.png", action: "examined" }),
          makeRef({ id: "m_b2", rawPath: "b.png", action: "examined" }),
          makeRef({ id: "m_b3", rawPath: "c.png", action: "examined" }),
        ],
      }),
      makeEvent({
        id: "msg-read-batch",
        epoch: 511,
        agentId: "fe",
        agentLabel: "Frontend Eng.",
        kind: "message",
        summary: "Reviewed 3",
      }),
    ];

    const ledger = deriveMediaLedger(events);
    const batchPlan = ledger.byBubbleEventId.get("msg-batch");
    assert.ok(batchPlan);
    const batch = groupBubbleMediaCards(batchPlan.cards);
    assert.equal(batch.mode, "gallery");
    assert.equal(batch.visibleCards.length, 3);
    assert.equal(batch.overflowCards.length, 1);
    assert.equal(batch.overflowCount, 1);

    const readPlan = ledger.byBubbleEventId.get("msg-read-batch");
    assert.ok(readPlan);
    const chipGroups = groupBubbleMediaChips(readPlan.chips);
    assert.equal(chipGroups.groupedExaminedChips.length, 3);
    assert.equal(chipGroups.inlineChips.length, 0);

    const slides = buildLightboxSlides(ledger, { bubbleEventId: "msg-batch" });
    assert.equal(slides.length, 4);
  });

  it("correlates pending tool_start to ready tool_end and converts failed tool_end to error", () => {
    // 1. In-flight pending skeleton
    const pendingOnly = deriveMediaLedger([
      makeEvent({
        id: "ev-start",
        epoch: 600,
        kind: "tool_start",
        toolName: "generate_image",
        toolCallId: "tc-pend-1",
        mediaRefs: [
          makeRef({
            id: "p_0000111122223333",
            rawPath: "splash",
            label: "splash",
            status: "pending",
            action: "created",
            source: "tool_args",
            sourcePaths: ["docs/ref.png"],
            toolCallId: "tc-pend-1",
          }),
        ],
      }),
    ]);

    const draftPending = pendingOnly.pendingByAgentId.get("ux");
    assert.equal(draftPending?.length, 1);
    assert.equal(draftPending?.[0]?.status, "pending");
    assert.equal(pendingOnly.createdCount, 0);

    // 2. Successful tool_end + message resolves skeleton
    const resolved = deriveMediaLedger([
      makeEvent({
        id: "ev-start",
        epoch: 600,
        kind: "tool_start",
        toolName: "generate_image",
        toolCallId: "tc-pend-1",
        mediaRefs: [
          makeRef({
            id: "p_0000111122223333",
            rawPath: "splash",
            label: "splash",
            status: "pending",
            action: "created",
            source: "tool_args",
            toolCallId: "tc-pend-1",
          }),
        ],
      }),
      makeEvent({
        id: "ev-end",
        epoch: 605,
        kind: "tool_end",
        toolName: "generate_image",
        toolCallId: "tc-pend-1",
        mediaRefs: [
          makeRef({
            id: "m_splash1122334455",
            rawPath: "docs/splash.png",
            normalizedPath: "d:/work/repo/docs/splash.png",
            status: "ready",
            action: "created",
            toolCallId: "tc-pend-1",
          }),
        ],
      }),
      makeEvent({ id: "msg-done", epoch: 606, kind: "message", summary: "Ready" }),
    ]);

    assert.equal(resolved.pendingByAgentId.size, 0);
    assert.equal(resolved.createdCount, 1);
    assert.equal(
      resolved.byBubbleEventId.get("msg-done")?.cards[0]?.mediaId,
      "m_splash1122334455"
    );

    // 3. Failed tool_end without mediaRefs marks pending entry as error (no stuck shimmer)
    const errored = deriveMediaLedger([
      makeEvent({
        id: "ev-err-start",
        epoch: 700,
        kind: "tool_start",
        toolName: "generate_image",
        toolCallId: "tc-err-1",
        mediaRefs: [
          makeRef({
            id: "p_err111122223333",
            rawPath: "broken",
            label: "broken",
            status: "pending",
            action: "created",
            toolCallId: "tc-err-1",
          }),
        ],
      }),
      makeEvent({
        id: "ev-err-end",
        epoch: 702,
        kind: "tool_end",
        toolName: "generate_image",
        toolCallId: "tc-err-1",
        payload: { isError: true, error: "Quota exceeded" },
      }),
    ]);

    const errDraft = errored.pendingByAgentId.get("ux");
    assert.equal(errDraft?.length, 1);
    assert.equal(errDraft?.[0]?.status, "error");
  });

  it("dedups tool_start + tool_end and repeated reads within the same turn", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "ev-c",
        epoch: 800,
        kind: "tool_end",
        mediaRefs: [makeRef({ id: "m_one", rawPath: "one.png", action: "created" })],
      }),
      makeEvent({ id: "msg-c", epoch: 801, kind: "message", summary: "created" }),
      makeEvent({
        id: "ev-r1-start",
        epoch: 810,
        agentId: "fe",
        kind: "tool_start",
        toolName: "read_file",
        toolCallId: "tc-r1",
        mediaRefs: [
          makeRef({
            id: "m_one",
            rawPath: "one.png",
            action: "examined",
            toolCallId: "tc-r1",
          }),
        ],
      }),
      makeEvent({
        id: "ev-r1-end",
        epoch: 811,
        agentId: "fe",
        kind: "tool_end",
        toolName: "read_file",
        toolCallId: "tc-r1",
        mediaRefs: [
          makeRef({
            id: "m_one",
            rawPath: "one.png",
            action: "examined",
            toolCallId: "tc-r1",
          }),
        ],
      }),
      makeEvent({
        id: "ev-r2-end",
        epoch: 812,
        agentId: "fe",
        kind: "tool_end",
        toolName: "read_file",
        toolCallId: "tc-r2",
        mediaRefs: [
          makeRef({
            id: "m_one",
            rawPath: "one.png",
            action: "examined",
            toolCallId: "tc-r2",
          }),
        ],
      }),
      makeEvent({
        id: "msg-r",
        epoch: 813,
        agentId: "fe",
        kind: "message",
        summary: "checked twice",
      }),
    ];

    const ledger = deriveMediaLedger(events);
    assert.equal(ledger.examinedCount, 1);
    assert.equal(ledger.duplicatesPrevented, 1);
    assert.equal(ledger.byBubbleEventId.get("msg-r")?.chips.length, 1);
    assert.equal(ledger.assetsById.get("m_one")?.examinedBy.length, 1);
    assert.equal(ledger.byEventId.get("ev-r1-end")?.[0]?.targetEventId, "msg-c");
  });

  it("provides path normalization, attachment suppression, tall check, and image tool classification", () => {
    assert.equal(
      normalizeClientMediaPathKey("file:///D:/Work/Repo/docs/../docs/Hero.PNG"),
      "d:/work/repo/docs/hero.png"
    );
    assert.equal(
      normalizeClientMediaPathKey("docs/hero.png", "D:\\Work\\Repo"),
      "d:/work/repo/docs/hero.png"
    );
    assert.equal(normalizeClientMediaPathKey("https://example.com/a.png"), null);

    assert.equal(isTallImageDimensions(390, 1420), true);
    assert.equal(isTallImageDimensions(1280, 720), false);

    const suppressed = getBubbleMediaSuppressedPaths(
      {
        cards: [
          {
            mediaId: "m_1",
            rawPath: "docs/hero.png",
            label: "hero.png",
            origin: "created",
            status: "ready",
            ownerEventId: "m1",
            revision: 1,
            versionTag: "1-r1",
            examinedBy: [],
            revisions: [],
            derivatives: [],
          },
        ],
        chips: [],
      },
      "D:/Work/Repo"
    );
    assert.equal(suppressed.has("d:/work/repo/docs/hero.png"), true);
    assert.equal(suppressed.has("hero.png"), true);
  });

  it("dedups messageAttachmentsByEventId against telemetry mediaRefs and anchors subagent_done turns", () => {
    const events: NormalizedEvent[] = [
      makeEvent({
        id: "user-1",
        epoch: 900,
        agentId: "ext:human",
        agentLabel: "User",
        kind: "user_input",
        summary: "Inspect these two images",
      }),
      makeEvent({
        id: "sub-tool-1",
        epoch: 910,
        agentId: "sub-ux",
        agentLabel: "UX Designer",
        kind: "tool_end",
        toolName: "generate_image",
        mediaRefs: [
          makeRef({
            id: "m_subgen1111222233",
            rawPath: "docs/sub.png",
            normalizedPath: "d:/work/repo/docs/sub.png",
            action: "created",
          }),
        ],
      }),
      makeEvent({
        id: "sub-done-1",
        epoch: 915,
        agentId: "sub-ux",
        agentLabel: "UX Designer",
        kind: "subagent_done",
        summary: "Finished docs/sub.png",
      }),
    ];

    const attachments = new Map([
      [
        "user-1",
        [
          { kind: "image" as const, label: "ref-attach.png", path: "docs/ref-attach.png" },
          { kind: "file" as const, label: "notes.md", path: "docs/notes.md" },
        ],
      ],
    ]);

    const ledger = deriveMediaLedger(events, {
      workspacePath: "D:/Work/Repo",
      messageAttachmentsByEventId: attachments,
    });

    assert.equal(ledger.preexistingCount, 1);
    assert.equal(ledger.createdCount, 1);
    assert.equal(ledger.byBubbleEventId.get("user-1")?.chips[0]?.kind, "preexisting");
    assert.equal(ledger.byBubbleEventId.get("user-1")?.chips[0]?.label, "ref-attach.png");
    assert.equal(ledger.byBubbleEventId.get("sub-done-1")?.cards[0]?.label, "sub.png");
  });

  it("matches server createDeterministicMediaId byte-for-byte for synthetic attachments and deduplicates with telemetry refs", () => {
    const ws = "D:/Work/Repo";
    const sessionId = "sess-hash-parity";
    const attPath = "docs/attach-parity.png";
    const canonKey = normalizeClientMediaPathKey(attPath, ws)!;
    const expectedServerId = createDeterministicMediaId(sessionId, canonKey);

    const events: NormalizedEvent[] = [
      makeEvent({
        id: "user-att-1",
        sessionId,
        workspacePath: ws,
        epoch: 1000,
        agentId: "ext:human",
        agentLabel: "User",
        kind: "user_input",
        summary: "Attach reference",
      }),
      makeEvent({
        id: "ux-read-same",
        sessionId,
        workspacePath: ws,
        epoch: 1005,
        agentId: "ux",
        agentLabel: "UX Designer",
        kind: "tool_end",
        toolName: "read_file",
        mediaRefs: [
          makeRef({
            id: expectedServerId,
            rawPath: attPath,
            normalizedPath: canonKey,
            action: "examined",
          }),
        ],
      }),
      makeEvent({
        id: "msg-ux-same",
        sessionId,
        workspacePath: ws,
        epoch: 1006,
        agentId: "ux",
        agentLabel: "UX Designer",
        kind: "message",
        summary: "Reviewed attach-parity.png",
      }),
    ];

    const ledger = deriveMediaLedger(events, {
      workspacePath: ws,
      messageAttachmentsByEventId: new Map([
        [
          "user-att-1",
          [{ kind: "image" as const, label: "attach-parity.png", path: attPath }],
        ],
      ]),
    });

    const userChip = ledger.byBubbleEventId.get("user-att-1")?.chips[0];
    assert.ok(userChip);
    assert.equal(userChip.mediaId, expectedServerId);

    const uxChip = ledger.byBubbleEventId.get("msg-ux-same")?.chips[0];
    assert.ok(uxChip);
    assert.equal(uxChip.mediaId, expectedServerId);
    assert.equal(ledger.preexistingCount, 1);

    // Also consults mediaIdByPathKey when telemetry ref already exists under a created asset ID
    const createdId = "m_customtelemetry01";
    const followUpEvents: NormalizedEvent[] = [
      makeEvent({
        id: "ev-created-first",
        sessionId,
        workspacePath: ws,
        epoch: 1100,
        agentId: "ux",
        kind: "tool_end",
        toolName: "generate_image",
        mediaRefs: [
          makeRef({
            id: createdId,
            rawPath: "docs/created-first.png",
            normalizedPath: "d:/work/repo/docs/created-first.png",
            action: "created",
          }),
        ],
      }),
      makeEvent({
        id: "msg-created-first",
        sessionId,
        workspacePath: ws,
        epoch: 1101,
        agentId: "ux",
        kind: "message",
        summary: "Created image",
      }),
      makeEvent({
        id: "user-reattach",
        sessionId,
        workspacePath: ws,
        epoch: 1110,
        agentId: "ext:human",
        kind: "user_input",
        summary: "Re-attached same path",
      }),
    ];
    const dedupLedger = deriveMediaLedger(followUpEvents, {
      workspacePath: ws,
      messageAttachmentsByEventId: new Map([
        [
          "user-reattach",
          [
            {
              kind: "image" as const,
              label: "created-first.png",
              path: "docs/created-first.png",
            },
          ],
        ],
      ]),
    });
    assert.equal(dedupLedger.createdCount, 1);
    assert.equal(dedupLedger.preexistingCount, 0);
    const reattachChip = dedupLedger.byBubbleEventId.get("user-reattach")?.chips[0];
    assert.equal(reattachChip?.kind, "examined");
    assert.equal(reattachChip?.mediaId, createdId);
    assert.equal(reattachChip?.targetEventId, "msg-created-first");
  });

  it("guards tool_end pending correlation to creation/edit actions for [referenced, created] and error [referenced]-only", () => {
    // 1. tool_end carries [referenced, created] -> referenced does NOT pop pendingByToolCallId
    const editResolved = deriveMediaLedger(
      [
        makeEvent({
          id: "ev-ref-src",
          epoch: 1200,
          kind: "tool_end",
          toolName: "generate_image",
          mediaRefs: [
            makeRef({
              id: "m_src000011112222",
              rawPath: "docs/src.png",
              normalizedPath: "d:/work/repo/docs/src.png",
              action: "created",
            }),
          ],
        }),
        makeEvent({ id: "msg-src", epoch: 1201, kind: "message", summary: "src" }),
        makeEvent({
          id: "ev-edit-start",
          epoch: 1210,
          kind: "tool_start",
          toolName: "edit_image",
          toolCallId: "tc-edit-ref",
          mediaRefs: [
            makeRef({
              id: "p_editpend11223344",
              rawPath: "edited",
              label: "edited",
              status: "pending",
              action: "edited",
              source: "tool_args",
              sourcePaths: ["docs/src.png"],
              toolCallId: "tc-edit-ref",
            }),
          ],
        }),
        makeEvent({
          id: "ev-edit-end",
          epoch: 1215,
          kind: "tool_end",
          toolName: "edit_image",
          toolCallId: "tc-edit-ref",
          mediaRefs: [
            makeRef({
              id: "m_src000011112222",
              rawPath: "docs/src.png",
              normalizedPath: "d:/work/repo/docs/src.png",
              action: "referenced",
              source: "tool_args",
              toolCallId: "tc-edit-ref",
            }),
            makeRef({
              id: "m_editout11223344",
              rawPath: "docs/edited.png",
              normalizedPath: "d:/work/repo/docs/edited.png",
              action: "edited",
              source: "tool_result",
              sourcePaths: ["docs/src.png"],
              toolCallId: "tc-edit-ref",
            }),
          ],
        }),
        makeEvent({ id: "msg-edited", epoch: 1216, kind: "message", summary: "Edited" }),
      ],
      { workspacePath: "D:/Work/Repo" }
    );

    assert.equal(editResolved.pendingByAgentId.size, 0);
    const editedCards = editResolved.byBubbleEventId.get("msg-edited")?.cards ?? [];
    assert.equal(editedCards.length, 1);
    assert.equal(editedCards[0]?.mediaId, "m_editout11223344");
    assert.equal(editedCards[0]?.derivedFromMediaId, "m_src000011112222");

    // 2. Error tool_end with only [referenced] marks pending creation skeleton as error (not replaced by input)
    const editFailed = deriveMediaLedger(
      [
        makeEvent({
          id: "ev-fail-start",
          epoch: 1300,
          kind: "tool_start",
          toolName: "edit_image",
          toolCallId: "tc-edit-fail",
          mediaRefs: [
            makeRef({
              id: "p_editfail11223344",
              rawPath: "edited-fail",
              label: "edited-fail",
              status: "pending",
              action: "edited",
              source: "tool_args",
              toolCallId: "tc-edit-fail",
            }),
          ],
        }),
        makeEvent({
          id: "ev-fail-end",
          epoch: 1305,
          kind: "tool_end",
          toolName: "edit_image",
          toolCallId: "tc-edit-fail",
          payload: { isError: true, error: "Edit failed" },
          mediaRefs: [
            makeRef({
              id: "m_inputonly112233",
              rawPath: "docs/input.png",
              normalizedPath: "d:/work/repo/docs/input.png",
              action: "referenced",
              source: "tool_args",
              toolCallId: "tc-edit-fail",
            }),
          ],
        }),
      ],
      { workspacePath: "D:/Work/Repo" }
    );

    const errDrafts = editFailed.pendingByAgentId.get("ux") ?? [];
    assert.equal(errDrafts.length, 1);
    assert.equal(errDrafts[0]?.mediaId, "p_editfail11223344");
    assert.equal(errDrafts[0]?.status, "error");
  });
});
