# UX & Responsive Specification: Mockups Addressable Session Chat & Galaxy Z Fold 7 Layout

- **Item:** `S1-112`
- **Author:** UX Engineer & Designer (`ux-designer`)
- **Write Scope Reference:** `docs/specs/mockup-session-chat-ux.md`
- **Target Frontend Files (`web/`):**
  - `web/src/views/Mockups.ts` (3-pane shell, stage controls, SSE/snapshot ingestion, deep-linking, iframe element pin & auto-reload orchestration)
  - `web/src/components/MockupSessionChat.ts` *(recommended modular sub-controller)* — header, target selector, chronological timeline, inline `QuestionCard` mounting, hybrid send & `@mention` composer
  - `web/src/utils/mockupInspector.ts` *(recommended helper)* — same-origin iframe hover/click highlight & sanitized element descriptor extraction
  - `web/src/utils/panelResizer.ts` — add `"mockups-chat"` (`invertDelta: true` or 3-pane mutual clamping helper parallel to `StudioWorkspaceResizerOptions`)
  - `web/src/app.ts` — URL deep-link sync (`?tab=mockups&mockup=<id>&session=<sid>` / `?view=mockups`), snapshot & reply-bridge wiring to `MockupsView`
  - `web/src/styles/views.css`, `web/src/styles/responsive.css`, `web/src/styles/mcp-app-theme.css`
- **Standards Applied:** Galaxy Z Fold 7 Three-Tier Responsive Architecture, WCAG 2.1 AA / Forced Colors, and **Modern Web Guidance** (`ime-safe-enter-submit`, `form-fields-automatically-fit-contents`, `dialog`, `viewport-aware-dropdowns`).

---

## 1. Host Integration, Deep-Linking & Scoping Invariants

### 1.1 Navigation & SEP-1865 MCP App Compatibility
- `PRIMARY_TABS` (`web/src/components/ContextBar.ts`) and `COVER_TABS` (`web/src/app.ts`) remain unchanged (`6` desktop tabs, `7` cover tabs).
- `hideMockups: true` in SEP-1865 MCP App (`web/src/mcp-app-entry.ts`) keeps `[data-view="mockups"]` and `[data-cover-target="mockups"]` hidden via `[data-hide-mockups="1"]`.
- `MockupsView` stays active in **standalone Web Studio** and **embedded IDE extension (`embed=1`)**.

### 1.2 Addressable Deep-Linking (`?tab=mockups&mockup=<id>&session=<sid>`)
- **`app.ts` (`restoreFromUrl`):** Accept both `sp.get("tab")` and `sp.get("view")` (`tab=mockups` aliases to `activeView = "mockups"`). Read `mockup` (`selectedMockupId`) and `session` (`pinnedSessionId`) and pass both into `mockupsView.load(selectedProject, selectedMockupId, lockedWorkspace, pinnedSessionId)`.
- **`app.ts` (`syncUrlState`):** When `activeView === "mockups"`, persist `view=mockups` (or `tab=mockups`), `project`, `workspace`, `ide`, `mockup` (active mockup ID), and `session` (bound mockup session ID).
- **Copy Link Action:** Copies a canonical shareable URL (`?tab=mockups&mockup=<id>&session=<sid>`).
  - In **standalone mode**, build from `window.location.origin + window.location.pathname` (preserving `project` when set).
  - In **`embed=1` mode**, omit cross-IDE/cross-project selectors; include `embed=1` + `workspace` + `ide` (or if inside a `vscode-webview://` opaque origin, construct a safe relative `?tab=mockups&mockup=<id>&session=<sid>` or server-origin URL when `window.location.origin.startsWith("http")`).

### 1.3 Strict `embed=1` Scoping
- Propagate `EmbedScope` (`embedMode`, `lockedIde`, `lockedWorkspace`, `mcpAppMode`) into `MockupsView` (parallel to `LiveStudioView` / `UsageView`).
- **Session/Agent Target Selector in `.msc-header`:**
  - When `embedMode === true`, filter available sessions strictly to `session.ide === lockedIde` and matching `lockedWorkspace` / `selectedProject`. **Never** display sessions from other IDEs or workspaces, and **never** expose cross-project/cross-IDE switchers.
  - Display a subtle read-only scope pill (`Scoped to <IDE>`) inside the target picker header.
  - In standalone mode (`!embedMode`), list matching workspace/project sessions first, followed by other active sessions and configured team roles (`@ux-designer`, `@frontend-engineer`, `@architect`).

### 1.4 Live Snapshot & Revision Sync
- `AgentStudioApp.handleIncomingSnapshot` and session-list updates push live `{ snapshot, sessions, agents, pendingPrompts }` into `MockupsView` whenever `MockupsView` is mounted (and on tab activation), plus provide `ReplyCapabilities`, `onReplyToHost`, `onCancelPrompt`, and `onFocusNativeChat`.
- **Mockup Auto-Reload Sync:** On SSE state events or periodic lightweight `fetchMockups` revalidation while `activeView === "mockups"`, compare `active.mtimeMs` against the last rendered iframe `mtimeMs`:
  - If `autoReload === true` and `!pinMode`: reload `<iframe class="mockup-frame">` with `?t=<mtimeMs>`, best-effort preserve `contentWindow.scrollX/Y` across `load`, and flash the `"Updated just now"` status pill for 3s (`aria-live="polite"`).
  - If `autoReload === false`: do **not** reload mid-review; switch the revision indicator to a clickable `"New revision · Reload"` pill (`data-mockup-reload-update`).

---

## 2. UX State Model & Smart Hybrid Send

### 2.1 Mockup Session Address & Target Binding
- **Slug derivation:** Derive `<slug>` from `active.relPath` folder name when using `<mockupsDir>/<slug>/mockup.html` (e.g. `docs/mockups/checkout-v2/mockup.html` -> `#mockup/checkout-v2`), or file stem otherwise.
- **Auto-binding priority (`resolveTarget`):**
  1. Explicit URL `?session=<sid>` (if valid within current `EmbedScope`) or user-selected target from `.msc-target-btn`.
  2. Active `PendingHumanPrompt` in `pendingPrompts` whose `title`, `summary`, or `agentId` references `<slug>` or `active.relPath` (or matches `ux-designer` while a mockup prompt is pending).
  3. Most recent active session in current `project` / `workspace` (`WORKING` / `THINKING` / `WAITING`), prioritizing `@ux-designer` or `@frontend-engineer`.
  4. Fallback target: `FEEDBACK.md only` (local durable thread queue).

### 2.2 Live Status States (Header Status Pill)
Never convey status by color alone; always render icon/dot + short label:

| State | Condition | Pill Class | Label |
| :--- | :--- | :--- | :--- |
| `waiting` | Matching active `PendingHumanPrompt` (`status === "pending"`) | `.msc-status.is-waiting` | `Waiting for your reply` |
| `iterating` | Bound agent/session status is `WORKING` or `THINKING` | `.msc-status.is-working` | `Agent iterating…` |
| `queued` | No live blocking prompt; feedback saved locally or agent `IDLE`/`DONE` | `.msc-status.is-queued` | `Queued for next turn` |
| `offline` | SSE disconnected (`connection === "offline"`) | `.msc-status.is-offline` | `Offline · saves to FEEDBACK.md` |

### 2.3 Smart Hybrid Send Routing
When the user submits from `.msc-composer`:
1. **Format message payload** with optional context metadata header/chips:
   - `[Viewport: 390px Cover]` (if viewport chip attached)
   - `[Element: button.cta-primary "Save"]` (for each pinned element chip)
2. **Route delivery cleanly without silent drops:**
   - **Path A — Direct `ask_human` Prompt Answer:** If a matching `PendingHumanPrompt` with `directReply === true` has a single free-text question (or user confirms sending as prompt reply via the composer's `"Answering prompt"` pill), call `onReplyToHost({ ..., directReply: true, promptId, text })` **and** mirror a concise copy to `POST /api/feedback` (optional/when context chips exist). Delivery badge: **`Answered prompt`**.
     - *Guardrail:* If the pending prompt requires structured `single_select` / `multi_select` choices, focus/scroll to the inline `QuestionCard` for structured selection while still letting the composer send supplementary notes to `FEEDBACK.md` / IDE chat.
   - **Path B — Live IDE Host Reply Bridge (`embed=1` or MCP `canSendMessage`):** If bound to a live agent/session with no blocking single-text prompt, dispatch via `onReplyToHost({ sessionId, agentId, text, blockingToolCall: false })` **and** persist to `POST /api/feedback` so `FEEDBACK.md` retains the visual context record. Delivery badge: **`Sent to @<agent>`**.
   - **Path C — Persistent Mockup Thread (`FEEDBACK.md` Queue):** When standalone browser has no live reply bridge or target is `FEEDBACK.md only`, persist via `POST /api/feedback` (`{ id: active.id, note: formattedNote, view: preset }`). Delivery badge: **`Queued in FEEDBACK.md`**.
3. **Failure & Optimistic State:** Show inline error banner inside `.msc-composer` (`role="alert"`) with preserved textarea draft and a `Retry` button if network POST fails; never clear the user's draft on error.

### 2.4 Legacy `FEEDBACK.md` Parsing & Chronological Timeline
- Parse `active.feedback` headings (`## <ISO> (<view>)`) and legacy `- [<view>] ...` bullets into structured timeline items rather than rendering raw `<pre class="feedback-log">`.
- Extract inline `[Element: ...]` and `[Target: @...]` tags into clean metadata pills on the bubble.
- Merge chronologically with live session `message`, `user_input`, and `assistant_turn_end` events matching the bound session/mockup, plus **pinned/inline `QuestionCard`s** (rendered via `new QuestionCard(slot, { ..., compact: true, showHeader: true })`) directly in the stream.
- Provide a collapsed `<details class="msc-raw-feedback"><summary>View raw FEEDBACK.md</summary><pre>...</pre></details>` footer disclosure only when `active.feedback` exists, preserving full transparency without clutter.

---

## 3. Exact DOM Structure & Component Specification

### 3.1 Root `.mockups-view` Shell

```html
<div
  class="mockups-view"
  data-cover-pane="canvas"
  data-gallery-collapsed="false"
  data-pin-mode="false"
>
  <!-- Global polite live region for pin, copy link, auto-reload & send announcements -->
  <div class="sr-only" aria-live="polite" aria-atomic="true" data-mockups-live></div>

  <!-- Tier 1 (<640px) Segmented Top Bar: hidden >= 640px -->
  <div class="mockups-cover-tabs" role="tablist" aria-label="Mockups workspace panes">
    <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-canvas"
      data-mockups-cover-tab="canvas" aria-selected="true" aria-controls="mk-pane-canvas">
      Canvas
    </button>
    <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-chat"
      data-mockups-cover-tab="chat" aria-selected="false" aria-controls="mk-pane-chat">
      <span>Chat</span>
      <span class="msc-tab-badge is-urgent" data-msc-unread-badge hidden>1</span>
    </button>
    <button type="button" role="tab" class="cover-subtab-btn" id="mk-tab-gallery"
      data-mockups-cover-tab="gallery" aria-selected="false" aria-controls="mk-pane-gallery">
      <span>Gallery</span>
      <span class="msc-tab-badge" data-mk-gallery-count>4</span>
    </button>
  </div>

  <!-- PANE 1: Mockup Gallery Sidebar (Desktop >= 1021px pane + Cover "Gallery" tab) -->
  <aside class="card mockups-sidebar" id="mk-pane-gallery" aria-label="Mockup gallery">
    <div class="card-head">
      <span class="card-title">Mockups (4)</span>
      <div class="mockups-sidebar-actions">
        <button type="button" class="btn-secondary btn-sm" data-mockups-retry
          aria-label="Refresh mockups gallery">↻</button>
        <button type="button" class="btn-secondary btn-sm mockups-collapse-btn"
          data-mockups-toggle-gallery aria-expanded="true"
          aria-label="Collapse gallery sidebar" title="Collapse gallery">⟨</button>
      </div>
    </div>
    <div class="mockup-list" role="listbox" aria-label="Project mockups">
      <!-- .mockup-item buttons with title, project pill, and pending prompt/feedback dot -->
    </div>
  </aside>

  <div class="panel-resizer" data-resizer="mockups-sidebar">
    <span class="panel-resizer-pill" aria-hidden="true"></span>
  </div>

  <!-- PANE 2: Mockup Canvas Stage (Desktop center / Fold Open LEFT / Cover "Canvas") -->
  <section class="card mockups-stage" id="mk-pane-canvas" aria-label="Mockup preview stage">
    <div class="mockups-stage-inner">
      <header class="card-head mockups-stage-head">
        <div class="mockups-stage-title-wrap">
          <!-- Shown at 640-1020px OR when desktop gallery sidebar is collapsed -->
          <button type="button" class="btn-secondary btn-sm mockups-gallery-trigger"
            data-mockups-gallery-trigger aria-haspopup="dialog">
            <span aria-hidden="true">◫</span>
            <span>Gallery (4)</span>
          </button>
          <h2 class="card-title mockups-stage-title" data-mockup-title>checkout-v2</h2>
          <button type="button" class="msc-rev-pill is-auto" data-mockup-autoreload-toggle
            aria-pressed="true" title="Toggle auto-reload on file change">
            <span class="msc-rev-dot" aria-hidden="true"></span>
            <span data-mockup-rev-label>Auto-reload</span>
          </button>
        </div>

        <div class="mockups-stage-controls">
          <div class="preset-bar" role="group" aria-label="Viewport size presets">
            <button type="button" class="preset-btn" data-preset="cover" aria-pressed="false">
              <span class="preset-lbl-full">Fold Cover (390px)</span>
              <span class="preset-lbl-short">390px</span>
            </button>
            <button type="button" class="preset-btn" data-preset="open" aria-pressed="false">
              <span class="preset-lbl-full">Fold Open (780px)</span>
              <span class="preset-lbl-short">780px</span>
            </button>
            <button type="button" class="preset-btn active" data-preset="desktop" aria-pressed="true">
              <span class="preset-lbl-full">Desktop (100%)</span>
              <span class="preset-lbl-short">100%</span>
            </button>
          </div>

          <div class="mockups-stage-actions">
            <button type="button" class="btn-secondary btn-sm mockups-pin-btn"
              data-mockup-pin-btn aria-pressed="false"
              title="Click an element in preview to pin to chat">
              <span aria-hidden="true">⌖</span>
              <span class="stage-action-label">Pin</span>
            </button>
            <button type="button" class="btn-secondary btn-sm mockups-reload-btn"
              data-mockup-reload aria-label="Reload mockup preview" title="Reload preview">
              ↻
            </button>
            <a class="btn-secondary btn-sm mockups-raw-link" data-mockup-open-raw
              href="/api/mockup?id=..." target="_blank" rel="noopener noreferrer"
              aria-label="Open raw mockup in new tab" title="Open raw HTML">↗</a>
          </div>
        </div>
      </header>

      <!-- Active Pin Mode Banner -->
      <div class="mockups-pin-banner" role="status" hidden data-mockup-pin-banner>
        <span>Click any element inside the preview to attach it to your message.</span>
        <button type="button" class="btn-secondary btn-sm" data-mockup-pin-cancel>Cancel (Esc)</button>
      </div>

      <div class="iframe-stage" role="region" tabindex="0"
        aria-label="Sandboxed HTML mockup preview">
        <iframe class="mockup-frame" sandbox="allow-scripts allow-same-origin"
          title="..." src="..."></iframe>
      </div>
    </div>
  </section>

  <div class="panel-resizer" data-resizer="mockups-chat">
    <span class="panel-resizer-pill" aria-hidden="true"></span>
  </div>

  <!-- PANE 3: Addressable Session Chat (Desktop right / Fold Open RIGHT / Cover "Chat") -->
  <aside class="card mockups-chat-pane" id="mk-pane-chat" aria-label="Mockup session chat">
    <div class="msc-shell">
      <!-- 3.2 Session Header -->
      <header class="card-head msc-header">
        <div class="msc-header-top">
          <div class="msc-address-group">
            <span class="msc-address-pill" data-msc-address>#mockup/checkout-v2</span>
            <button type="button" class="btn-secondary btn-sm msc-copy-btn"
              data-msc-copy-link aria-label="Copy addressable mockup session link">
              Copy Link
            </button>
          </div>
          <span class="msc-status is-waiting" data-msc-status>
            <span class="msc-status-dot" aria-hidden="true"></span>
            <span data-msc-status-text>Waiting for your reply</span>
          </span>
        </div>

        <div class="msc-target-row">
          <span class="msc-target-label">To:</span>
          <button type="button" class="msc-target-btn" data-msc-target-trigger
            aria-expanded="false" aria-controls="msc-target-popover">
            <span class="msc-target-dot" aria-hidden="true"></span>
            <span class="msc-target-name" data-msc-target-label>@ux-designer · live</span>
            <span aria-hidden="true">▾</span>
          </button>
        </div>
      </header>

      <!-- 3.3 Chronological Conversation Stream + Inline QuestionCards -->
      <div class="msc-stream" role="log" aria-live="polite"
        aria-label="Mockup feedback conversation" data-msc-stream>
        <!-- Empty state when no entries and no pending prompts -->
        <div class="msc-empty" data-msc-empty>
          <p class="msc-empty-title">Start iterating on <code>checkout-v2</code></p>
          <p class="muted">Pin an element from the preview or attach a viewport tag, then message <strong>@ux-designer</strong> or queue notes in <code>FEEDBACK.md</code>.</p>
        </div>

        <!-- Inline ask_human QuestionCards slot (rendered via QuestionCard class) -->
        <div class="msc-prompts-slot" data-msc-prompts-slot></div>

        <!-- Chronological bubbles (FEEDBACK.md cards + live session events) -->
        <div class="msc-messages-list" data-msc-messages></div>

        <details class="msc-raw-feedback" data-msc-raw-details>
          <summary>View raw FEEDBACK.md</summary>
          <pre class="feedback-log" data-msc-raw-pre></pre>
        </details>
      </div>

      <!-- 3.4 Quick-Iteration Composer -->
      <form class="msc-composer" data-msc-composer novalidate>
        <div class="msc-composer-error" role="alert" hidden data-msc-error></div>

        <!-- Attached Context Chips -->
        <div class="msc-chips-row" data-msc-chips hidden>
          <!-- Viewport chip & pinned element chips -->
        </div>

        <!-- @agent Mention Popover Listbox (positioned above textarea) -->
        <div class="msc-mention-menu" role="listbox" id="msc-mention-listbox"
          aria-label="Mention agent target" hidden data-msc-mention-menu></div>

        <div class="msc-input-wrap" data-replicated-value="">
          <label class="visually-hidden" for="mscComposerInput">
            Send feedback or answer mockup prompt
          </label>
          <textarea
            id="mscComposerInput"
            class="msc-textarea"
            data-msc-input
            rows="2"
            placeholder="Message @ux-designer or leave critique (type @ to target)…"
          ></textarea>
        </div>

        <div class="msc-composer-bar">
          <div class="msc-composer-tools">
            <button type="button" class="btn-secondary btn-sm msc-toolbar-btn"
              data-msc-attach-viewport aria-pressed="true"
              title="Attach current viewport preset tag">
              [100% Desktop]
            </button>
            <button type="button" class="btn-secondary btn-sm msc-toolbar-btn"
              data-msc-pin-toggle aria-pressed="false"
              title="Click element in preview to pin">
              ⌖ Pin Element
            </button>
          </div>
          <div class="msc-composer-submit">
            <span class="kbd-hint">Enter send · Shift+Enter newline · @ mention</span>
            <button type="submit" class="btn-primary msc-send-btn" data-msc-submit>
              Send
            </button>
          </div>
        </div>
      </form>
    </div>
  </aside>
</div>
```

### 3.2 Message Bubble & Context Chip Markup

```html
<!-- Message Bubble -->
<article class="msc-msg is-human" data-msg-id="...">
  <header class="msc-msg-head">
    <span class="msc-msg-author">You</span>
    <span class="pill ok msc-delivery-badge">Answered prompt</span>
    <!-- or .pill.peer "Sent to @ux-designer" / .pill.human "Queued in FEEDBACK.md" -->
    <time class="msc-msg-time" datetime="2026-12-03T04:15:00Z">2m ago</time>
  </header>
  <div class="msc-msg-context">
    <span class="msc-ctx-tag">390px Cover</span>
    <code class="msc-ctx-tag is-element">button.cta-primary "Save"</code>
  </div>
  <p class="msc-msg-body">Increase tap target padding to 44px on Cover.</p>
</article>

<!-- Removable Composer Context Chip -->
<span class="msc-chip is-element" data-chip-id="el-1">
  <span class="msc-chip-label"><code>button.cta-primary</code> "Save"</span>
  <button type="button" class="msc-chip-remove" data-remove-chip="el-1"
    aria-label="Remove pinned element button.cta-primary">×</button>
</span>
```

### 3.3 Target Selector & Gallery Dialogs (Native `<dialog>`)
- **Cover (`< 640px`) Target Selector:** Native `<dialog class="bottom-sheet-dialog msc-target-sheet" closedby="any" aria-labelledby="msc-target-sheet-title">` (reusing `.bottom-sheet-dialog` from `base.css:784`), with a level-1 `<h1>` title, `autofocus` on the close or active target option, and `env(safe-area-inset-bottom)` padding.
- **Desktop / Unfolded (`>= 640px`) Target Picker:** Native `[popover="auto"]` anchored panel (`@supports (position-area: block-end)` -> `position-area: block-end span-inline-end; position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;`, with `@supports not` fixed/tethered fallback per `viewport-aware-dropdowns`). Never apply `role="menu"` unless full arrow-key menu contract is implemented; use a clean listbox/button list with `aria-pressed` / `aria-selected`.
- **Unfolded (`640px - 1020px`) & Collapsed-Sidebar Gallery Picker:** Native `<dialog class="mockups-gallery-dialog" closedby="any" aria-labelledby="mk-gallery-dlg-title">` listing all project mockups with live pending-prompt badges and active highlight.
  - **Mandatory modal scroll containment:** Apply `overscroll-behavior: contain` on `dialog:modal` and `overflow: hidden; overscroll-behavior: contain;` on `dialog::backdrop` (`dialog` guidance); **never** set `overflow: hidden` on `html`/`body` or unconditional `display` on closed `dialog` (scope with `dialog[open]`).

### 3.4 Composer Interaction Mechanics (`Modern Web Guidance`)
1. **Auto-Growing Textarea (`form-fields-automatically-fit-contents`):**
   - Apply `field-sizing: content; width: 100%; height: auto; min-block-size: 2.5lh; max-block-size: 8lh;` on `.msc-textarea`.
   - For browsers lacking `field-sizing`, keep `<div class="msc-input-wrap" data-replicated-value="">` and sync `wrap.dataset.replicatedValue = textarea.value` on `input` only when `!CSS.supports("field-sizing", "content")`, paired with `@supports not (field-sizing: content)` CSS Grid pseudo-element mirroring (`grid-area: 1 / 1`).
2. **IME-Safe Enter-to-Submit (`ime-safe-enter-submit`):**
   ```ts
   textarea.addEventListener("keydown", (event) => {
     if (mentionMenuOpen) return; // Enter/Tab handled by @mention listbox first
     if (event.key === "Enter" && !event.shiftKey) {
       event.preventDefault();
       if (event.isComposing || event.keyCode === 229) return;
       form.requestSubmit();
     }
   });
   ```
   Always retain the explicit `<button type="submit">` (`Send`).
3. **Same-Origin Iframe Pin Mode (`mockupInspector.ts`):**
   - Attach capture `pointermove`, `click`, and `keydown` listeners to `iframe.contentDocument` wrapped in `try/catch`; re-attach on `iframe.load` if `pinMode` is active.
   - Ignore `click` default behavior (`e.preventDefault(); e.stopPropagation();`) so interactive buttons inside the mockup don't mutate the mockup state while pinning.
   - Sanitize extracted descriptor: `tag` (lowercase), `#id` (if valid CSS ident), up to 2 classes (excluding transient utility prefixes or truncated to 32 chars), and sanitized `textSnippet` (max 32 chars, collapsed whitespace, always rendered with `escHtml`).
   - Pressing `Escape` in either the host window or `iframe.contentDocument` cancels `pinMode` and returns focus to `[data-mockup-pin-btn]`.
   - On `< 640px` Cover screen, clicking an element automatically exits `pinMode`, attaches the chip, switches `data-cover-pane="chat"`, focuses `.msc-textarea`, and announces `"Pinned <selector> to Chat"` via `[data-mockups-live]`.

---

## 4. Three-Tier Galaxy Z Fold 7 + Desktop Responsive CSS Specification

> **Container Query Safety Invariant:** `.card` in `web/src/styles/base.css:668` defines `container: pane / inline-size;`. Do **not** override `container` directly on `.card.mockups-stage` or `.card.mockups-chat-pane`—place `container: mockups-stage / inline-size;` on `.mockups-stage-inner` and `container: mockups-chat / inline-size;` on `.msc-shell` so `.card`'s `pane` container queries (including `QuestionCard` internals) continue functioning cleanly!

### 4.1 Tier 3 — Desktop (`>= 1021px`, `web/src/styles/views.css`)
- **3-Pane Resizable Studio Layout:**
  ```css
  .mockups-view {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns:
      minmax(180px, var(--mockups-sidebar, 240px))
      12px
      minmax(320px, 1fr)
      12px
      minmax(300px, var(--mockups-chat, 380px));
    gap: 0;
    padding: 12px max(16px, env(safe-area-inset-right, 0px)) 16px
      max(16px, env(safe-area-inset-left, 0px));
  }

  .mockups-view[data-gallery-collapsed="true"] {
    grid-template-columns: 0px 0px minmax(320px, 1fr) 12px minmax(300px, var(--mockups-chat, 380px));
  }

  .mockups-view[data-gallery-collapsed="true"] .mockups-sidebar,
  .mockups-view[data-gallery-collapsed="true"] [data-resizer="mockups-sidebar"] {
    display: none;
  }

  .mockups-gallery-trigger {
    display: none;
  }

  .mockups-view[data-gallery-collapsed="true"] .mockups-gallery-trigger {
    display: inline-flex;
  }

  .mockups-cover-tabs {
    display: none;
  }

  .mockups-sidebar,
  .mockups-stage,
  .mockups-chat-pane {
    min-height: 0;
    min-width: 0;
  }

  .mockups-stage-inner,
  .msc-shell {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    min-width: 0;
  }

  .mockups-stage-inner {
    container: mockups-stage / inline-size;
  }

  .msc-shell {
    container: mockups-chat / inline-size;
  }
  ```
- **Stage & Chat Flex Containment:**
  - `.iframe-stage`: `flex: 1; min-height: 200px; overflow: auto;` (scrollable `role="region" tabindex="0"` container for `780px` / `100%` previews when wider than container).
  - `.msc-stream`: `flex: 1; min-height: 0; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px;`
  - `.msc-composer`: `flex-shrink: 0; border-top: 1px solid var(--border); padding: 10px 12px; background: #0a0f1a;`
- **Container Queries (`views.css` / `responsive.css`):**
  ```css
  .preset-lbl-short { display: none; }

  @container mockups-stage (inline-size < 560px) {
    .preset-lbl-full { display: none; }
    .preset-lbl-short { display: inline; }
    .stage-action-label { display: none; }
  }

  @container mockups-chat (inline-size < 360px) {
    .msc-header-top { flex-wrap: wrap; }
    .msc-composer-bar { flex-wrap: wrap; gap: 6px; }
    .msc-composer-submit { width: 100%; justify-content: flex-end; }
  }
  ```

### 4.2 Tier 2 — Galaxy Z Fold 7 Open / Unfolded (`640px – 1020px`, `web/src/styles/responsive.css`)
- **2-Column `1fr 1fr` Side-by-Side Split (Canvas Left + Session Chat Right):**
  - Hide `.mockups-sidebar` and both `[data-resizer="mockups-sidebar"]` / `[data-resizer="mockups-chat"]` so Canvas + Chat never cramp into 3 narrow columns.
  - Reveal `.mockups-gallery-trigger` (`display: inline-flex;`) in `.mockups-stage-head` so switching mockups opens `dialog.mockups-gallery-dialog`.
  - Clear `.cover-bottom-nav` cleanly inside `100dvh`:
    ```css
    @media (max-width: 1020px) and (min-width: 640px) {
      .mockups-sidebar,
      [data-resizer="mockups-sidebar"],
      [data-resizer="mockups-chat"] {
        display: none !important;
      }

      .mockups-gallery-trigger {
        display: inline-flex;
      }

      .mockups-view,
      .mockups-view[data-gallery-collapsed="true"] {
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        gap: 12px;
        padding: 10px max(12px, env(safe-area-inset-right, 0px))
          calc(var(--cover-nav-h) + 12px + env(safe-area-inset-bottom, 0px))
          max(12px, env(safe-area-inset-left, 0px));
      }
    }
    ```
- **Physical Hinge / Crease Alignment (`@media (horizontal-viewport-segments: 2)`):**
  - Matches `.studio-workspace` & `.board-split` (`responsive.css:391-405`), mapping Display Segment 0 -> `.mockups-stage` and Display Segment 1 -> `.mockups-chat-pane`:
    ```css
    @media (horizontal-viewport-segments: 2) {
      .mockups-view,
      .mockups-view[data-gallery-collapsed="true"] {
        grid-template-columns: env(viewport-segment-width 0 0) env(viewport-segment-width 1 0);
        gap: max(12px, calc(env(viewport-segment-left 1 0) - env(viewport-segment-right 0 0)));
        padding-inline: 0;
        padding-bottom: calc(var(--cover-nav-h) + 12px + env(safe-area-inset-bottom, 0px));
      }
    }
    ```

### 4.3 Tier 1 — Galaxy Z Fold 7 Closed / Cover Screen (`< 640px`, `web/src/styles/responsive.css`)
- **Single-Screen `100dvh` Segmented Layout (Replaces Legacy Vertical Stack at `responsive.css:973-995`):**
  ```css
  @media (max-width: 639px) {
    .mockups-view,
    .mockups-view[data-gallery-collapsed="true"] {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      overflow: hidden;
      gap: 8px;
      padding: 8px max(10px, env(safe-area-inset-right, 0px))
        calc(var(--cover-nav-h) + 8px + env(safe-area-inset-bottom, 0px))
        max(10px, env(safe-area-inset-left, 0px));
    }

    .mockups-cover-tabs {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 4px;
      flex-shrink: 0;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 3px;
    }

    /* Hide inactive cover panes cleanly; active pane fills remaining 100dvh height */
    .mockups-view[data-cover-pane="canvas"] .mockups-sidebar,
    .mockups-view[data-cover-pane="canvas"] .mockups-chat-pane,
    .mockups-view[data-cover-pane="chat"] .mockups-sidebar,
    .mockups-view[data-cover-pane="chat"] .mockups-stage,
    .mockups-view[data-cover-pane="gallery"] .mockups-stage,
    .mockups-view[data-cover-pane="gallery"] .mockups-chat-pane {
      display: none;
    }

    .mockups-sidebar,
    .mockups-stage,
    .mockups-chat-pane {
      flex: 1;
      min-height: 0;
      max-height: none;
    }

    .mockups-gallery-trigger,
    [data-resizer="mockups-sidebar"],
    [data-resizer="mockups-chat"] {
      display: none !important;
    }

    .iframe-stage {
      flex: 1;
      min-height: 0;
      height: auto;
      padding: 8px;
    }

    .mockup-frame {
      min-height: 100%;
    }

    .preset-bar {
      width: 100%;
    }

    .msc-composer {
      padding-bottom: max(10px, env(safe-area-inset-bottom, 0px));
    }
  }
  ```
- **Safe Keyboard & Focus Scrolling:** Ensure `html` retains `scroll-padding-bottom` (`responsive.css:110-112`) and `.msc-stream` auto-scrolls newly added bubbles into view without clipping behind `.msc-composer` or `.cover-bottom-nav`.
- **Auto-Default Preset Hint:** When viewport `< 640px` and user hasn't manually changed preset in this session, optionally keep current preset or default `"cover"` (`390px`)? Keeping user's choice (`desktop` `100%` fits 360–412px cleanly, while `780px` scrolls inside `.iframe-stage`) avoids unexpected width jumps—let `.iframe-stage` horizontally scroll `780px` smoothly inside its `role="region" tabindex="0"` box.

---

## 5. Accessibility, Touch Targets, Light Theme & Forced Colors

### 5.1 WCAG 2.1 AA Semantics & Keyboard Navigation
- **Segmented Tabs (`.mockups-cover-tabs`):** `role="tablist"`, tabs with `role="tab"`, `aria-selected`, `aria-controls`; support `ArrowLeft` / `ArrowRight` / `Home` / `End` roving focus across `Canvas` / `Chat` / `Gallery`.
- **Unread / Urgent Prompt Badge:** On Cover screen, `.msc-tab-badge` inside the `Chat` tab displays the count of pending `ask_human` prompts + unread updates; include `<span class="sr-only"> pending replies</span>` so screen readers announce meaning, not a bare number.
- **Conversation Log:** `.msc-stream` uses `role="log" aria-live="polite" aria-label="Mockup feedback conversation"`. Do **not** replace DOM nodes unnecessarily during SSE ticks—reconcile incremental bubbles & keep mounted `QuestionCard` instances keyed by `prompt.id` (matching `ActivityFeed.reconcileInlineSmsPrompts`) so active radio/textarea focus and draft state are preserved!
- **Pin Mode Keyboard Contract:** `Escape` exits Pin Mode cleanly from either host window or `iframe.contentDocument` and restores focus to `[data-mockup-pin-btn]`.
- **`@mention` Menu Contract:** `aria-autocomplete="list"`, `aria-controls="msc-mention-listbox"`, `aria-activedescendant` tracking active option, `ArrowUp`/`ArrowDown` navigation, `Enter`/`Tab` selection, `Escape` dismissal.
- **Contrast:** Keep all badges/pills (`--muted` `#8b9bb8` on `#0e131f` = ~6.7:1; `#6ee7b7` on `rgba(16,185,129,0.14)` >= 7:1) at `>= 4.5:1` text contrast.

### 5.2 Coarse-Pointer Touch Targets (`@media (pointer: coarse)`)
Place all selectors at the **bottom** of `web/src/styles/responsive.css` (honoring the cascade invariant at `responsive.css:1-2`):
- `min-block-size: 44px; min-inline-size: 44px;` on:
  - `.mockup-item`, `.mockups-sidebar-actions button`, `.mockups-gallery-trigger`, `.msc-rev-pill`, `.preset-btn`, `.mockups-stage-actions button`, `.mockups-stage-actions a`
  - `.msc-copy-btn`, `.msc-target-btn`, `.msc-chip-remove`, `.msc-toolbar-btn`, `.msc-send-btn`, `.msc-mention-option`
  - `dialog.mockups-gallery-dialog button`, `dialog.msc-target-sheet button`
- `min-block-size: 44px; min-inline-size: 0;` on `.mockups-cover-tabs .cover-subtab-btn` and `.msc-target-option` (full-width list rows).
- `font-size: max(1rem, 1em);` on `.msc-textarea` (prevents iOS/Android viewport zoom on focus).
- Hide `.kbd-hint` on `<= 1020px` and `@media (pointer: coarse)`.

### 5.3 Light Theme (`:root[data-theme="light"]` in `web/src/styles/mcp-app-theme.css`)
Add explicit `:root[data-theme="light"]` rules for:
- `.iframe-stage` (`background: #e2e8f0; border-top: 1px solid var(--border);`)
- `.mockup-frame` (`background: #ffffff; border-color: var(--border-strong);`)
- `.mockup-item.active` (`background: #dbeafe; border-color: #0284c7; color: #0f172a;`)
- `.preset-bar` / `.preset-btn.active` (`background: var(--panel-2);` / `#ffffff` with `#0f172a` text + subtle border)
- `.mockups-chat-pane`, `.msc-composer`, `.msc-textarea`, `.msc-msg`, `.msc-msg.is-human`, `.msc-msg.is-agent`, `.msc-address-pill`, `.msc-chip`, `.msc-target-btn`, `.msc-mention-menu`, `dialog.mockups-gallery-dialog`, `dialog.msc-target-sheet` — using `var(--panel)`, `var(--panel-2)`, `var(--text)`, `var(--border-strong)`, and `#0369a1` / `#047857` accents for `>= 4.5:1` contrast.

### 5.4 Forced Colors & Reduced Motion
- `@media (forced-colors: active)`:
  - `border: 1px solid CanvasText; background: Canvas; color: CanvasText;` on `.mockups-sidebar`, `.mockups-stage`, `.mockups-chat-pane`, `.mockup-item`, `.preset-bar`, `.msc-msg`, `.msc-composer`, `.msc-chip`, `.msc-address-pill`, `.msc-target-btn`, `.msc-mention-menu`, `dialog.mockups-gallery-dialog`, `dialog.msc-target-sheet`.
  - `outline: 2px solid Highlight; outline-offset: -2px;` on `.mockup-item.active`, `.preset-btn.active`, `.mockups-cover-tabs .cover-subtab-btn[aria-selected="true"]`, `[aria-pressed="true"]`.
  - `outline: 2px solid Highlight; outline-offset: 2px;` on all `:focus-visible` controls.
- `@media (prefers-reduced-motion: reduce)`:
  - Disable `.mockup-frame` width transition (`transition: none`), disable `.msc-status-dot` / `.msc-rev-dot` pulse animations.

---

## 6. Implementation & Post-Dev Verification Checklist

1. [ ] **Desktop (`>= 1021px`):** 3-pane workspace (`Gallery` collapsible/resizable | `Canvas` | `Session Chat` resizable) renders with zero clipped headers or trapped scroll areas; `@container mockups-stage` and `@container mockups-chat` collapse labels gracefully when dragged narrow.
2. [ ] **Fold Open (`640px – 1020px` & `horizontal-viewport-segments: 2`):** Strictly 2 columns (`1fr 1fr` Canvas left | Chat right), Gallery accessible via header trigger `<dialog>`, hinge gap respected without overflow, and bottom padding clears `.cover-bottom-nav`.
3. [ ] **Fold Cover (`< 640px`):** Single-screen `100dvh` segmented switcher (`Canvas | Chat [badge] | Gallery`) with zero vertical stacking overflow, native `<dialog class="bottom-sheet-dialog" closedby="any">` target picker, `env(safe-area-inset-bottom)` clearance, and `44px` coarse-pointer tap targets.
4. [ ] **Addressable Chat & Hybrid Send:** Deep-link `?tab=mockups&mockup=<id>&session=<sid>` opens exact mockup + bound session; `Copy Link` works; inline `QuestionCard`s stay interactive across SSE ticks; `FEEDBACK.md` entries render as readable message cards with delivery badges.
5. [ ] **Quick-Iteration Tools:** Auto-growing IME-safe composer (`Shift+Enter` newline, `Enter` send), `@agent` autocomplete, toggleable viewport chip, and same-origin iframe **Pin Element** mode (`Escape` exits cleanly) all verified.
6. [ ] **Scoping & Accessibility:** `embed=1` hides cross-IDE/cross-workspace targets; `app.html` keeps Mockups hidden; WCAG AA contrast in dark + `[data-theme="light"]` and `@media (forced-colors: active)` verified.
