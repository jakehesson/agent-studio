import { escHtml } from "../utils.js";
import { createKonamiListener } from "../utils/konami.js";

const KONAMI_QUIPS = [
  "Cheat code accepted: +30k context window lives! (Nice try — the server-side QA Gate still checks CP0 & CP1 before test → done 😉)",
  "Retro Swarm Overclock active! All subagents boosted to 100% morale. Zero tokens were harmed in this celebration.",
  "1986 called: your orchestrator is still read-only, PreToolUse hooks are still armed, and the board lock is still atomic.",
  "Achievement Unlocked: 'Muscle Memory From Another Era'. Press Esc or click Dismiss anytime to keep shipping.",
];

const CONFETTI_COLORS = [
  "#22d3ee",
  "#a855f7",
  "#38bdf8",
  "#10b981",
  "#f59e0b",
  "#f43f5e",
];

/**
 * Non-blocking Konami Code easter egg ("Retro Swarm Overclock") mounted on `.app-shell`.
 * Respects `prefers-reduced-motion`, ignores editable inputs, and cleans up on `dispose()`.
 */
export class KonamiEasterEgg {
  private shellEl: HTMLElement;
  private active = false;
  private quipIdx = 0;
  private soundEnabled = true;

  private confettiLayer: HTMLDivElement;
  private hudEl: HTMLElement;
  private quipEl: HTMLElement;
  private soundBtn: HTMLButtonElement;
  private chipBtn: HTMLButtonElement | null = null;

  private unlistenKonami: () => void;
  private onEscKeyDown: (e: KeyboardEvent) => void;
  private audioCtx: AudioContext | null = null;

  constructor(shellEl: HTMLElement) {
    this.shellEl = shellEl;
    if (!this.shellEl.dataset.konami) {
      this.shellEl.dataset.konami = "off";
    }

    const statusWrap = this.shellEl.querySelector<HTMLElement>(".ctx-status-wrap");
    if (statusWrap) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "retro-chip-btn";
      chip.hidden = true;
      chip.title = "Retro Swarm Overclock active — click to turn off";
      chip.setAttribute("aria-label", "Turn off Retro Swarm Overclock mode");
      chip.textContent = "🕹 Retro ON ×";
      chip.addEventListener("click", () => this.setActive(false));
      statusWrap.prepend(chip);
      this.chipBtn = chip;
    }

    this.confettiLayer = document.createElement("div");
    this.confettiLayer.className = "konami-confetti-layer";
    this.confettiLayer.setAttribute("aria-hidden", "true");

    this.hudEl = document.createElement("aside");
    this.hudEl.className = "konami-hud";
    this.hudEl.hidden = true;
    this.hudEl.setAttribute("role", "region");
    this.hudEl.setAttribute("aria-label", "Secret arcade mode status");
    this.hudEl.innerHTML = `
      <div class="konami-hud-top">
        <span class="konami-hud-badge">▲▲▼▼◀▶◀▶ B A · +30 CONTEXT LIVES</span>
        <button type="button" class="btn-secondary btn-sm" data-konami-dismiss aria-label="Dismiss secret mode banner">Dismiss</button>
      </div>
      <p class="konami-quip" data-konami-quip role="status" aria-live="polite">${escHtml(KONAMI_QUIPS[0] ?? "")}</p>
      <div class="konami-hud-actions">
        <button type="button" class="btn-secondary btn-sm" data-konami-next>🎲 Next Quip</button>
        <button type="button" class="btn-secondary btn-sm" data-konami-sound aria-pressed="true">🔊 Chime: On</button>
        <button type="button" class="btn-primary btn-sm" data-konami-off>Turn Off Retro Mode</button>
      </div>
    `;

    this.shellEl.appendChild(this.confettiLayer);
    this.shellEl.appendChild(this.hudEl);

    this.quipEl = this.hudEl.querySelector("[data-konami-quip]") as HTMLElement;
    this.soundBtn = this.hudEl.querySelector("[data-konami-sound]") as HTMLButtonElement;

    this.hudEl.querySelector("[data-konami-dismiss]")?.addEventListener("click", () => {
      this.hudEl.hidden = true;
    });
    this.hudEl.querySelector("[data-konami-off]")?.addEventListener("click", () => {
      this.setActive(false);
    });
    this.hudEl.querySelector("[data-konami-next]")?.addEventListener("click", () => {
      this.quipIdx = (this.quipIdx + 1) % KONAMI_QUIPS.length;
      this.quipEl.textContent = KONAMI_QUIPS[this.quipIdx] ?? KONAMI_QUIPS[0] ?? "";
    });
    this.soundBtn.addEventListener("click", () => {
      this.soundEnabled = !this.soundEnabled;
      this.soundBtn.setAttribute("aria-pressed", this.soundEnabled ? "true" : "false");
      this.soundBtn.textContent = this.soundEnabled ? "🔊 Chime: On" : "🔇 Chime: Off";
      if (this.soundEnabled) {
        this.playRetroChime();
      }
    });

    this.unlistenKonami = createKonamiListener(() => this.toggle());

    this.onEscKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        this.active &&
        !this.hudEl.hidden &&
        !document.querySelector("dialog[open]")
      ) {
        this.hudEl.hidden = true;
      }
    };
    window.addEventListener("keydown", this.onEscKeyDown);
  }

  public isActive(): boolean {
    return this.active;
  }

  public toggle(): void {
    this.setActive(!this.active);
  }

  public setActive(next: boolean): void {
    this.active = next;
    this.shellEl.dataset.konami = next ? "on" : "off";
    if (this.chipBtn) {
      this.chipBtn.hidden = !next;
    }
    this.hudEl.hidden = !next;

    if (next) {
      this.quipEl.textContent =
        KONAMI_QUIPS[this.quipIdx % KONAMI_QUIPS.length] ?? KONAMI_QUIPS[0] ?? "";
      this.spawnConfetti();
      this.playRetroChime();
    } else {
      this.confettiLayer.innerHTML = "";
    }
  }

  public dispose(): void {
    this.unlistenKonami();
    window.removeEventListener("keydown", this.onEscKeyDown);
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {
        // Ignore AudioContext close errors
      }
      this.audioCtx = null;
    }
    this.chipBtn?.remove();
    this.confettiLayer.remove();
    this.hudEl.remove();
    delete this.shellEl.dataset.konami;
  }

  private prefersReducedMotion(): boolean {
    try {
      return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    } catch {
      return false;
    }
  }

  private spawnConfetti(): void {
    this.confettiLayer.innerHTML = "";
    if (this.prefersReducedMotion()) return;

    for (let i = 0; i < 24; i++) {
      const px = document.createElement("span");
      px.className = "konami-px";
      const angle = (Math.PI * 2 * i) / 24 + Math.random() * 0.25;
      const dist = 70 + Math.random() * 140;
      px.style.setProperty("--tx", `${Math.cos(angle) * dist}px`);
      px.style.setProperty("--ty", `${Math.sin(angle) * dist - 40}px`);
      px.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length] ?? "#22d3ee";
      this.confettiLayer.appendChild(px);
    }
  }

  private playRetroChime(): void {
    if (!this.soundEnabled || this.prefersReducedMotion()) return;
    try {
      const win = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const Ctx = win.AudioContext ?? win.webkitAudioContext;
      if (!Ctx) return;
      if (!this.audioCtx) {
        this.audioCtx = new Ctx();
      }
      const ctx = this.audioCtx;
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      const notes = [523.25, 659.25, 783.99, 1046.5];
      const now = ctx.currentTime;
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.setValueAtTime(freq, now + i * 0.065);
        gain.gain.setValueAtTime(0.035, now + i * 0.065);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.065 + 0.14);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.065);
        osc.stop(now + i * 0.065 + 0.15);
      });
    } catch {
      // Audio blocked or unsupported — degrade silently
    }
  }
}
