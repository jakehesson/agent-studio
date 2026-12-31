import {
  describeSessionMediaError,
  fetchSessionMediaBlobUrl,
  getCachedSessionMediaResult,
  invalidateSessionMediaEntry,
  type SessionMediaResult,
} from "../api.js";
import type {
  MediaAssetEntry,
  MediaLedger,
  MediaLightboxSlideData,
} from "../state/mediaLedger.js";
import { buildLightboxSlides, toLightboxSlideData } from "../state/mediaLedger.js";
import { copyTextSafe, fmtClock } from "../utils.js";

export interface MediaLightboxSessionContext {
  sessionId?: string;
  ide?: string;
  project?: string;
  workspace?: string;
}

export interface MediaLightboxOptions {
  container?: HTMLElement;
  getSessionContext?: () => MediaLightboxSessionContext;
  onJumpToMessage?: (eventId: string, mediaId: string) => void;
  resolveMediaUrl?: (slide: MediaLightboxSlideData) => Promise<SessionMediaResult>;
  onClose?: () => void;
}

let nextLightboxSeq = 0;

function isSafeRenderedImageUrl(url: string | undefined): url is string {
  if (!url) return false;
  return (
    url.startsWith("blob:") ||
    /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(url)
  );
}

function formatSlideStatus(slide: MediaLightboxSlideData): string {
  if (slide.status === "pending") return "Generating…";
  if (slide.status === "error") return "Preview unavailable";
  if (slide.origin === "preexisting") return "Pre-existing (chip only)";
  if (slide.revision > 1) return `Updated · rev ${slide.revision}`;
  return "Initial creation";
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export class MediaLightbox {
  private dialog: HTMLDialogElement;
  private getSessionContext: () => MediaLightboxSessionContext;
  private onJumpToMessage?: (eventId: string, mediaId: string) => void;
  private resolveMediaUrl?: (slide: MediaLightboxSlideData) => Promise<SessionMediaResult>;
  private onClose?: () => void;

  private titleEl: HTMLHeadingElement;
  private counterEl: HTMLSpanElement;
  private zoomBtn: HTMLButtonElement;
  private closeBtn: HTMLButtonElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private stageWrapEl: HTMLDivElement;
  private stageEl: HTMLDivElement;
  private pathEl: HTMLElement;
  private copyPathBtn: HTMLButtonElement;
  private creatorEl: HTMLElement;
  private toolEl: HTMLElement;
  private dimsEl: HTMLElement;
  private revisionEl: HTMLElement;
  private statusEl: HTMLElement;
  private derivedRowEl: HTMLDivElement;
  private derivedBtn: HTMLButtonElement;
  private jumpBtn: HTMLButtonElement;
  private examWrapEl: HTMLDivElement;
  private examChipsEl: HTMLDivElement;
  private liveEl: HTMLDivElement;

  private slides: MediaLightboxSlideData[] = [];
  private activeIdx = 0;
  private zoomed = false;
  private renderSeq = 0;
  private copyResetTimer: number | null = null;
  private lastInvokerEl: HTMLElement | null = null;
  private lastInvokerMediaId: string | null = null;
  private lastInvokerBubbleEventId: string | null = null;
  private skipCloseFocusRestore = false;
  private touchStartX: number | null = null;
  private touchStartY: number | null = null;

  constructor(opts: MediaLightboxOptions = {}) {
    this.getSessionContext = opts.getSessionContext ?? (() => ({}));
    this.onJumpToMessage = opts.onJumpToMessage;
    this.resolveMediaUrl = opts.resolveMediaUrl;
    this.onClose = opts.onClose;

    const seq = ++nextLightboxSeq;
    const titleId = `mediaLightboxTitle-${seq}`;

    const dlg = document.createElement("dialog");
    dlg.className = "media-lightbox-dialog lightbox";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", titleId);
    this.dialog = dlg;

    // Header
    const head = createEl("div", "lb-head");
    const titleGroup = createEl("div", "lb-title-group");
    this.titleEl = createEl("h1", "lb-title", "Image preview");
    this.titleEl.id = titleId;
    this.counterEl = createEl("span", "lb-counter", "1 / 1");
    titleGroup.append(this.titleEl, this.counterEl);

    const headActions = createEl("div", "lb-head-actions");
    this.zoomBtn = createEl("button", "mini-btn", "100% zoom");
    this.zoomBtn.type = "button";
    this.zoomBtn.setAttribute("aria-pressed", "false");
    this.zoomBtn.setAttribute("data-lb-zoom", "true");

    this.closeBtn = createEl("button", "mini-btn lightbox-close", "Close");
    this.closeBtn.type = "button";
    this.closeBtn.setAttribute("aria-label", "Close image preview");
    this.closeBtn.setAttribute("data-lb-close", "true");
    headActions.append(this.zoomBtn, this.closeBtn);
    head.append(titleGroup, headActions);

    // Body
    const body = createEl("div", "lb-body");
    this.stageWrapEl = createEl("div", "lb-stage-wrap");

    this.prevBtn = createEl("button", "lb-nav-btn lb-nav-prev", "‹");
    this.prevBtn.type = "button";
    this.prevBtn.setAttribute("aria-label", "Previous image");
    this.prevBtn.setAttribute("data-lb-prev", "true");

    this.stageEl = createEl("div", "lb-stage");

    this.nextBtn = createEl("button", "lb-nav-btn lb-nav-next", "›");
    this.nextBtn.type = "button";
    this.nextBtn.setAttribute("aria-label", "Next image");
    this.nextBtn.setAttribute("data-lb-next", "true");

    this.stageWrapEl.append(this.prevBtn, this.stageEl, this.nextBtn);

    // Metadata rail
    const metaAside = createEl("aside", "lb-meta");
    metaAside.setAttribute("aria-label", "Image metadata");

    const dl = createEl("dl", "lb-dl");

    const dtPath = createEl("dt", undefined, "Path");
    const ddPathWrap = createEl("dd", "lb-path-dd");
    this.pathEl = createEl("span", "lb-path-text", "");
    this.copyPathBtn = createEl("button", "mini-btn lb-copy-btn", "Copy path");
    this.copyPathBtn.type = "button";
    this.copyPathBtn.setAttribute("data-lb-copy-path", "true");
    ddPathWrap.append(this.pathEl, this.copyPathBtn);

    const dtCreator = createEl("dt", undefined, "Creator");
    this.creatorEl = createEl("dd", undefined, "—");

    const dtTool = createEl("dt", undefined, "Tool");
    this.toolEl = createEl("dd", undefined, "—");

    const dtDims = createEl("dt", undefined, "Dimensions");
    this.dimsEl = createEl("dd", undefined, "—");

    const dtRev = createEl("dt", undefined, "Revision");
    this.revisionEl = createEl("dd", undefined, "rev 1");

    const dtStatus = createEl("dt", undefined, "Status");
    this.statusEl = createEl("dd", undefined, "Initial creation");

    dl.append(
      dtPath,
      ddPathWrap,
      dtCreator,
      this.creatorEl,
      dtTool,
      this.toolEl,
      dtDims,
      this.dimsEl,
      dtRev,
      this.revisionEl,
      dtStatus,
      this.statusEl
    );

    this.derivedRowEl = createEl("div", "lb-derived-row");
    this.derivedRowEl.hidden = true;
    this.derivedBtn = createEl("button", "derived-link");
    this.derivedBtn.type = "button";
    this.derivedRowEl.append(this.derivedBtn);

    this.jumpBtn = createEl("button", "lb-cta", "↑ Jump to creation message");
    this.jumpBtn.type = "button";
    this.jumpBtn.setAttribute("data-lb-jump-origin", "true");

    this.examWrapEl = createEl("div", "lb-exam-list");
    this.examWrapEl.hidden = true;
    const examTitle = createEl("span", "lb-exam-title", "Examined by (deduped)");
    this.examChipsEl = createEl("div", "lineage-chips");
    this.examWrapEl.append(examTitle, this.examChipsEl);

    const kbdHints = createEl("div", "lb-kbd-hints");
    const stepSpan = createEl("span");
    const kbdLeft = createEl("kbd", undefined, "←");
    const kbdRight = createEl("kbd", undefined, "→");
    stepSpan.append(kbdLeft, " ", kbdRight, " step");
    const escSpan = createEl("span");
    const kbdEsc = createEl("kbd", undefined, "Esc");
    escSpan.append(kbdEsc, " close");
    kbdHints.append(stepSpan, escSpan);

    metaAside.append(
      dl,
      this.derivedRowEl,
      this.jumpBtn,
      this.examWrapEl,
      kbdHints
    );
    body.append(this.stageWrapEl, metaAside);

    this.liveEl = createEl("div", "sr-only");
    this.liveEl.setAttribute("aria-live", "polite");
    this.liveEl.setAttribute("aria-atomic", "true");

    dlg.append(head, body, this.liveEl);

    const parent = opts.container ?? document.body;
    parent.appendChild(dlg);

    this.bindEvents();
  }

  private bindEvents(): void {
    this.closeBtn.addEventListener("click", () => this.close());
    this.prevBtn.addEventListener("click", () => this.step(-1));
    this.nextBtn.addEventListener("click", () => this.step(1));
    this.zoomBtn.addEventListener("click", () => this.toggleZoom());

    this.copyPathBtn.addEventListener("click", () => {
      const slide = this.slides[this.activeIdx];
      if (!slide?.rawPath) return;
      void copyTextSafe(slide.rawPath).then((ok) => {
        if (!ok) {
          this.copyPathBtn.removeAttribute("data-copied");
          this.copyPathBtn.textContent = "Copy failed";
          this.announce("Failed to copy path");
        } else {
          this.copyPathBtn.setAttribute("data-copied", "true");
          this.copyPathBtn.textContent = "Copied!";
          this.announce(`Copied path ${slide.rawPath}`);
        }
        if (this.copyResetTimer !== null) {
          window.clearTimeout(this.copyResetTimer);
        }
        this.copyResetTimer = window.setTimeout(() => {
          this.copyPathBtn.removeAttribute("data-copied");
          this.copyPathBtn.textContent = "Copy path";
          this.copyResetTimer = null;
        }, 1600);
      });
    });

    this.jumpBtn.addEventListener("click", () => {
      const slide = this.slides[this.activeIdx];
      if (!slide?.ownerEventId) return;
      this.jumpToTarget(slide.ownerEventId, slide.mediaId);
    });

    this.derivedBtn.addEventListener("click", () => {
      const slide = this.slides[this.activeIdx];
      if (!slide?.derivedFromMediaId) return;
      const sourceIdx = this.slides.findIndex(
        (s) => s.mediaId === slide.derivedFromMediaId
      );
      if (sourceIdx >= 0) {
        this.activeIdx = sourceIdx;
        this.renderActiveSlide();
        return;
      }
      const targetEventId = slide.derivedFromOwnerEventId ?? slide.ownerEventId;
      if (targetEventId) {
        this.jumpToTarget(targetEventId, slide.derivedFromMediaId);
      }
    });

    this.dialog.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.step(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        this.step(1);
      }
    });

    // Touch swipe stepping (horizontal swipe when at Fit view)
    this.stageWrapEl.addEventListener(
      "touchstart",
      (e) => {
        if (this.zoomed || e.touches.length !== 1) {
          this.touchStartX = null;
          this.touchStartY = null;
          return;
        }
        this.touchStartX = e.touches[0]!.clientX;
        this.touchStartY = e.touches[0]!.clientY;
      },
      { passive: true }
    );

    this.stageWrapEl.addEventListener(
      "touchend",
      (e) => {
        if (
          this.zoomed ||
          this.touchStartX === null ||
          this.touchStartY === null ||
          e.changedTouches.length === 0
        ) {
          this.touchStartX = null;
          this.touchStartY = null;
          return;
        }
        const dx = e.changedTouches[0]!.clientX - this.touchStartX;
        const dy = e.changedTouches[0]!.clientY - this.touchStartY;
        this.touchStartX = null;
        this.touchStartY = null;
        if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          this.step(dx < 0 ? 1 : -1);
        }
      },
      { passive: true }
    );

    // Safari / non-closedby light-dismiss fallback (pointerdown + pointerup outside rect)
    if (
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent): boolean => {
        const r = this.dialog.getBoundingClientRect();
        return (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        );
      };
      this.dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = e.target === this.dialog && isOutside(e);
      });
      this.dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && e.target === this.dialog && isOutside(e)) {
          this.close();
        }
        pressedOutside = false;
      });
    }

    this.dialog.addEventListener("close", () => {
      this.dialog.returnValue = "";
      this.renderSeq += 1;
      const invoker = this.lastInvokerEl;
      const mediaId = this.lastInvokerMediaId;
      const bubbleEventId = this.lastInvokerBubbleEventId;
      const skipRestore = this.skipCloseFocusRestore;
      this.lastInvokerEl = null;
      this.lastInvokerMediaId = null;
      this.lastInvokerBubbleEventId = null;
      this.skipCloseFocusRestore = false;

      if (!skipRestore) {
        if (invoker && invoker.isConnected) {
          invoker.focus();
        } else {
          const scope = this.dialog.parentElement ?? document;
          const escAttr = (v: string) =>
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(v)
              : v.replace(/["\\]/g, "\\$&");
          let target: HTMLElement | null = null;
          if (mediaId && bubbleEventId) {
            target = scope.querySelector<HTMLElement>(
              `[data-open-lightbox="${escAttr(mediaId)}"][data-bubble-ev-id="${escAttr(bubbleEventId)}"]`
            );
          }
          if (!target && mediaId) {
            target = scope.querySelector<HTMLElement>(
              `[data-open-lightbox="${escAttr(mediaId)}"]`
            );
          }
          if (!target) {
            target =
              document.querySelector<HTMLElement>('[data-feed-filter="messages"]') ??
              document.querySelector<HTMLElement>(".sms-body");
          }
          target?.focus();
        }
      }
      this.onClose?.();
    });
  }

  private announce(msg: string): void {
    this.liveEl.textContent = "";
    window.requestAnimationFrame(() => {
      this.liveEl.textContent = msg;
    });
  }

  private jumpToTarget(eventId: string, mediaId: string): void {
    if (this.dialog.open) {
      this.skipCloseFocusRestore = true;
      this.dialog.close();
    }
    this.onJumpToMessage?.(eventId, mediaId);
  }

  private setZoom(next: boolean): void {
    this.zoomed = next;
    this.stageEl.classList.toggle("is-zoomed", next);
    this.zoomBtn.setAttribute("aria-pressed", String(next));
    this.zoomBtn.textContent = next ? "Fit view" : "100% zoom";
  }

  private toggleZoom(): void {
    this.setZoom(!this.zoomed);
    this.announce(this.zoomed ? "Zoomed to 100%" : "Fit to view");
  }

  public isOpen(): boolean {
    return this.dialog.open;
  }

  public open(
    slides: ReadonlyArray<MediaLightboxSlideData>,
    initialMediaIdOrIndex: string | number = 0
  ): void {
    if (!slides || slides.length === 0) return;
    this.slides = [...slides];

    if (typeof initialMediaIdOrIndex === "number") {
      this.activeIdx = Math.max(
        0,
        Math.min(this.slides.length - 1, Math.floor(initialMediaIdOrIndex))
      );
    } else {
      const idx = this.slides.findIndex((s) => s.mediaId === initialMediaIdOrIndex);
      this.activeIdx = idx >= 0 ? idx : 0;
    }

    this.skipCloseFocusRestore = false;
    this.lastInvokerEl =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const activeForInvoker = this.slides[this.activeIdx];
    this.lastInvokerMediaId =
      this.lastInvokerEl?.getAttribute("data-open-lightbox") ||
      activeForInvoker?.mediaId ||
      null;
    this.lastInvokerBubbleEventId =
      this.lastInvokerEl?.getAttribute("data-bubble-ev-id") ||
      activeForInvoker?.ownerEventId ||
      null;

    if (!this.dialog.isConnected) {
      document.body.appendChild(this.dialog);
    }

    this.renderActiveSlide();

    if (!this.dialog.open) {
      this.dialog.showModal();
      this.closeBtn.focus();
    }

    const active = this.slides[this.activeIdx];
    if (active) {
      this.announce(`Opened Lightbox preview for ${active.label}`);
    }
  }

  public openAsset(
    ledger: MediaLedger,
    mediaId: string,
    bubbleEventId?: string
  ): void {
    const slides = buildLightboxSlides(ledger, bubbleEventId ? { bubbleEventId } : undefined);
    const hasTarget = slides.some((s) => s.mediaId === mediaId);
    if (hasTarget) {
      this.open(slides, mediaId);
      return;
    }
    const fallbackAsset: MediaAssetEntry | undefined = ledger.assetsById.get(mediaId);
    if (fallbackAsset) {
      const allSlides = buildLightboxSlides(ledger);
      if (allSlides.some((s) => s.mediaId === mediaId)) {
        this.open(allSlides, mediaId);
      } else {
        this.open([toLightboxSlideData(fallbackAsset, ledger)], 0);
      }
    }
  }

  public step(delta: number): void {
    if (this.slides.length < 2) return;
    this.activeIdx =
      (this.activeIdx + delta + this.slides.length) % this.slides.length;
    this.renderActiveSlide();
    const active = this.slides[this.activeIdx];
    if (active) {
      this.announce(`Image ${this.activeIdx + 1} of ${this.slides.length}: ${active.label}`);
    }
  }

  public close(): void {
    if (this.dialog.open) {
      this.dialog.close();
    }
  }

  public destroy(): void {
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
    if (this.dialog.open) {
      this.dialog.close();
    }
    this.dialog.remove();
  }

  private renderStageLoading(label: string): void {
    this.stageEl.replaceChildren();
    const box = createEl("div", "media-skeleton lb-stage-skeleton");
    box.setAttribute("role", "status");
    box.setAttribute("aria-live", "polite");
    const stage = createEl("div", "skeleton-stage");
    const title = createEl("span", "skeleton-label", `Loading ${label}…`);
    const sub = createEl("span", "skeleton-sub", "Fetching local session media");
    stage.append(title, sub);
    box.append(stage);
    this.stageEl.append(box);
  }

  private renderStageFallback(slide: MediaLightboxSlideData, reason: string): void {
    this.stageEl.replaceChildren();
    const wrap = createEl("div", "media-fallback lb-stage-fallback");
    const body = createEl("div", "fallback-body");
    const title = createEl("span", "fallback-title", slide.label || slide.rawPath);
    const desc = createEl("span", "fallback-desc", reason);
    body.append(title, desc);

    const copyBtn = createEl("button", "mini-btn", "Copy path");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => {
      void copyTextSafe(slide.rawPath).then((ok) => {
        if (!ok) {
          copyBtn.removeAttribute("data-copied");
          copyBtn.textContent = "Copy failed";
          this.announce("Failed to copy path");
        } else {
          copyBtn.setAttribute("data-copied", "true");
          copyBtn.textContent = "Copied!";
          this.announce(`Copied path ${slide.rawPath}`);
        }
        window.setTimeout(() => {
          copyBtn.removeAttribute("data-copied");
          copyBtn.textContent = "Copy path";
        }, 1600);
      });
    });

    wrap.append(body, copyBtn);
    this.stageEl.append(wrap);
  }

  private renderStageImage(slide: MediaLightboxSlideData, url: string): void {
    if (!isSafeRenderedImageUrl(url)) {
      this.renderStageFallback(slide, "Unsupported or invalid image");
      return;
    }
    this.stageEl.replaceChildren();
    const img = document.createElement("img");
    img.className = "lb-img";
    img.alt = slide.label;
    img.decoding = "async";
    img.src = url;

    img.addEventListener("load", () => {
      if (this.slides[this.activeIdx]?.mediaId !== slide.mediaId) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        this.dimsEl.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
      }
    });

    img.addEventListener("error", () => {
      if (this.slides[this.activeIdx]?.mediaId !== slide.mediaId) return;
      img.removeAttribute("src");
      const sessionId = this.getSessionContext().sessionId?.trim();
      if (!this.resolveMediaUrl && sessionId) {
        invalidateSessionMediaEntry({
          sessionId,
          mediaId: slide.mediaId,
          versionTag: slide.versionTag,
          code: "MEDIA_INVALID_TYPE",
        });
      }
      this.renderStageFallback(slide, "Unsupported or invalid image");
    });

    this.stageEl.append(img);
  }

  private renderActiveSlide(): void {
    const slide = this.slides[this.activeIdx];
    if (!slide) return;

    const seq = ++this.renderSeq;
    this.setZoom(false);

    this.titleEl.textContent = slide.label;
    this.counterEl.textContent = `${this.activeIdx + 1} / ${this.slides.length}`;

    this.pathEl.textContent = slide.rawPath;
    this.copyPathBtn.removeAttribute("data-copied");
    this.copyPathBtn.textContent = "Copy path";

    this.creatorEl.textContent = slide.creatorLabel || "Agent";
    this.toolEl.textContent = slide.toolName || "—";
    this.dimsEl.textContent = "—";

    const timePart = slide.createdTs ? ` · ${fmtClock(slide.createdTs)}` : "";
    this.revisionEl.textContent = `rev ${slide.revision}${timePart}`;
    this.statusEl.textContent = formatSlideStatus(slide);

    if (slide.derivedFromMediaId) {
      this.derivedRowEl.hidden = false;
      this.derivedBtn.textContent = `From ${slide.derivedFromLabel || "source"} ↑`;
    } else {
      this.derivedRowEl.hidden = true;
      this.derivedBtn.textContent = "";
    }

    this.jumpBtn.hidden = !slide.ownerEventId || slide.ownerEventId.startsWith("draft:");
    this.jumpBtn.textContent =
      slide.origin === "preexisting"
        ? "↑ Jump to referencing message"
        : "↑ Jump to creation message";

    this.examChipsEl.replaceChildren();
    if (slide.examinedBy && slide.examinedBy.length > 0) {
      this.examWrapEl.hidden = false;
      for (const link of slide.examinedBy) {
        const btn = createEl("button", "lineage-jump", `${link.agentLabel} ↓`);
        btn.type = "button";
        btn.setAttribute("data-jump-target", link.eventId);
        btn.addEventListener("click", () => {
          this.jumpToTarget(link.eventId, slide.mediaId);
        });
        this.examChipsEl.append(btn);
      }
    } else {
      this.examWrapEl.hidden = true;
    }

    const multi = this.slides.length > 1;
    this.prevBtn.hidden = !multi;
    this.nextBtn.hidden = !multi;

    if (slide.status === "pending") {
      this.renderStageLoading(slide.label);
      return;
    }

    if (slide.status === "error") {
      this.renderStageFallback(slide, "Image generation or read failed");
      return;
    }

    const ctx = this.getSessionContext();
    const sessionId = ctx.sessionId?.trim() ?? "";

    if (!this.resolveMediaUrl && sessionId) {
      const cached = getCachedSessionMediaResult({
        sessionId,
        mediaId: slide.mediaId,
        versionTag: slide.versionTag,
      });
      if (cached) {
        if (cached.ok && cached.url) {
          this.renderStageImage(slide, cached.url);
        } else {
          this.renderStageFallback(
            slide,
            describeSessionMediaError(cached.code, cached.error)
          );
        }
        return;
      }
    }

    this.renderStageLoading(slide.label);

    const resolver = this.resolveMediaUrl
      ? this.resolveMediaUrl(slide)
      : sessionId
        ? fetchSessionMediaBlobUrl({
            sessionId,
            mediaId: slide.mediaId,
            versionTag: slide.versionTag,
            ide: ctx.ide,
            project: ctx.project,
            workspace: ctx.workspace,
          })
        : Promise.resolve<SessionMediaResult>({
            ok: false,
            code: "MEDIA_BAD_REQUEST",
            error: "No active session",
          });

    void resolver.then((res) => {
      if (seq !== this.renderSeq || !this.dialog.open) return;
      if (res.ok && res.url) {
        this.renderStageImage(slide, res.url);
      } else {
        this.renderStageFallback(
          slide,
          describeSessionMediaError(res.code, res.error)
        );
      }
    });
  }
}
