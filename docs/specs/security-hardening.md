# Security Audit & Remediation Architecture Specification (`S1-126`)

- **Status:** Design Specification (`S1-126` -> Implementation `S1-127`, `S1-128`, `S1-129`)
- **Scope:** Local HTTP/SSE server, Web Studio & Mockup Preview, VS Code / Antigravity Extension & Webviews, Stdio MCP Server & SEP-1865 MCP App, Telemetry Adapters & Shared Context Pool, Portable Launcher & Hooks (`PreToolUse`).
- **Companion Docs:** [SECURITY.md](../../SECURITY.md), [IDE_EXTENSION.md](../IDE_EXTENSION.md), [ANTIGRAVITY_APP_PLUGIN.md](../ANTIGRAVITY_APP_PLUGIN.md), [TELEMETRY_SPEC.md](../TELEMETRY_SPEC.md)

---

## 1. Executive Summary & Threat Model

Agent Studio operates across five distinct trust boundaries on a developer workstation and optional private tailnet/LAN:

| Trust Boundary | Untrusted Inputs | Trusted Assets / Capabilities Protected |
| :--- | :--- | :--- |
| **B1. Localhost & LAN Network (`:8767`)** | Arbitrary browser tabs (CSRF / DNS rebinding / `Origin: null`), local unprivileged processes or port squatters on `:8767`, and LAN/tailnet peers when `--host 0.0.0.0` is enabled. | Workspace source/transcripts, `GITHUB_TOKEN`/`GH_TOKEN`, filesystem write endpoints (`/api/workspace/*`, `/api/doctor/gitignore/*`, `/api/model-index`, `/api/team/routing`, `/api/mockups/*`, `/api/feedback/github-issue`). |
| **B2. Untrusted Workspaces & Files** | Malicious repositories cloned locally containing `.vscode/settings.json`, `node_modules/.bin/agent-studio*`, `.agent-team/team.yaml`, `docs/mockups/*.html`, symlinks, oversized `.jsonl` transcripts, `CHAT.jsonl`, `FEEDBACK.md`, `docs/retrospectives/*.md`, and `pipeline/context-pool.json`. | Developer RCE, credential theft, arbitrary file read/write outside project roots, prototype pollution, ReDoS/OOM, and indirect prompt injection into active coding agents. |
| **B3. Extension Host & `StudioPanel` Webview** | Inner iframe DOM (`http://127.0.0.1:8767/?embed=1`), nested mockup iframes, sidebar webview messages, and workspace-scoped settings (`agentStudio.*`). | `vscode.commands.executeCommand`, `vscode.env.openExternal`, `handleOpenFileMessage`, `initWorkspace`, and spawned server process environment (`process.env`). |
| **B4. Stdio MCP Server & SEP-1865 MCP App** | Agent tool calls (`tools/call`), workspace arguments, and `app.html` widget messages (`PostMessageTransport`). | Pending `ask_human` approvals (`app_answer_prompt`/`app_cancel_prompt`), `context_pool` invalidation, workspace `board`/`mockups` file writes, and network egress from the MCP App iframe. |
| **B5. Cooperative `PreToolUse` Guardrail** | Agent shell commands and file-edit tool parameters sent to `agent-studio hook-emit`. | **Cooperative policy guardrail only** (keeps well-behaved agents from hand-editing `pipeline/board.json` or calling native ask dialogs). **Not** an OS sandbox against adversarial local code execution. |

### Hard Architectural Invariants (Must Not Regress)

1. **IDE Extension (`embed=1`) & Webviews:** Seamless operation inside VS Code and Antigravity (`vscode-webview:` outer host -> `StudioPanel` iframe), external-daemon coexistence on `:8767` via `ServerManager`, and `hook-emit` `< 200ms` ingestion with synchronous `.jsonl` fail-open. Zero reliance on third-party cookies inside `vscode-webview:` iframes.
2. **Mockup Element Pinning & Live Drafting:** Interactive element pinning (`Mockups.ts` + `mockupInspector.ts`), viewport presets (`390px` / `780px` / `100%`), scroll position persistence across reloads, relative `./styles.css` / `./app.js` / `./logo.svg` assets, and `400ms` debounced live reload must continue working without `allow-same-origin`.
3. **Standalone Browser & Mobile / Galaxy Z Fold 7 Access:** Preserve `agent-studio serve --open` ergonomics, authenticated `--host 0.0.0.0` LAN/Tailscale access, Light/Dark modes, and the three-tier Galaxy Z Fold 7 responsive layout.
4. **SEP-1865 Antigravity MCP App:** Preserve zero-server `PostMessageTransport` JSON-RPC bridge (`"*"` `targetOrigin` required by `@modelcontextprotocol/ext-apps` opaque sandbox hosts) and `hideMockups: true`.

---

## 2. Unified Findings Registry (`SEC-01` .. `SEC-18`)

### P0 — Critical

| ID | Title & Anchors | Exploit / Failure Mechanism | Target Item |
| :--- | :--- | :--- | :--- |
| **`SEC-01`** | **Same-Origin Mockup Sandbox Escape & Missing `frame-ancestors`**<br>`web/src/views/Mockups.ts:764,777,1252`, `src/server/http-server.ts:397-411,1918-1952,4867-4915` | `<iframe class="mockup-frame" sandbox="allow-scripts allow-same-origin">` executes untrusted workspace HTML on the Studio `:8767` origin. Scripts can strip `sandbox`, call local mutating APIs (`/api/workspace/uninstall`, `/api/doctor/gitignore/apply`, `/api/feedback/github-issue`), read `sessionStorage`, or spoof `window.parent.parent` (`StudioPanel`) messages. External sites can also frame `:8767/?embed=1` (`event.source === window.parent` passes `app.ts:777`, `api.ts:3033`) because `frame-ancestors` is absent. | `S1-127`, `S1-128` |
| **`SEC-02`** | **Unauthenticated Localhost/LAN HTTP & SSE Server + Wildcard CORS**<br>`src/server/http-server.ts:391,438-506,2080-2085,2470-2804,3258-3920,4918-5215`, `web/src/api.ts:254-309,3457-3520` | `sendJson` (`391`), `/api/stream` (`2737`), and `OPTIONS` (`2081`) emit `Access-Control-Allow-Origin: *` with zero token auth across 45 route branches. Any web page can read transcripts/board/pool or mutate `/api/ingest`, `/api/context-pool/*`, `/api/model-index*`, `/api/team/routing`, `/api/feedback*`, `/api/doctor/test-event`. `checkPromptOrigin` (`466-499`) allows missing `Origin` and any loopback port. | `S1-127`, `S1-128`, `S1-129` |
| **`SEC-03`** | **Prototype Pollution in VS Code Delta JSONL Reconstruction**<br>`src/telemetry/adapters/copilot-vscode.ts:975-1065` | `setAtPath` and `spliceAtPath` apply `row.k` key paths from untrusted delta `.jsonl` files directly to plain objects without blocking `__proto__`, `constructor`, or `prototype`, allowing `Object.prototype` pollution during telemetry discovery. | `S1-127` |

### P1 — High

| ID | Title & Anchors | Exploit / Failure Mechanism | Target Item |
| :--- | :--- | :--- | :--- |
| **`SEC-04`** | **Unchecked `POST /api/feedback/github-issue`, `GET` Mutation & Missing Body/Rate Caps**<br>`src/server/http-server.ts:2080-2085,4007,4918-5097`, `src/server/feedback.ts:473,659-766` | `POST /api/feedback/github-issue` lacks `checkPromptOrigin` and rate limiting, enabling cross-origin tabs to file issues via `GITHUB_TOKEN`/`GH_TOKEN`/`gh`. `GET /api/mockups/chat?markRead=1` (`4007`) mutates `CHAT.jsonl` on `GET`. `POST /api/feedback` (`4918-5071`) lacks Zod validation and allows 512 KB notes bypassing the 32 KB `MockupChatMessageSchema` limit. | `S1-127` |
| **`SEC-05`** | **Arbitrary Filesystem Scope via `?workspace=`/`?project=` & Weak Root Guard**<br>`src/server/http-server.ts:586-691`, `src/server/mockups.ts:163-176,4904-4911` | `resolveModelProjectContext` (`586-628`) and `resolveWorkspaceTargetRoot` (`630-665`) accept arbitrary directories via `path.resolve()`. `isProtectedWorkspaceRoot` (`675-691`) only rejects `/` and `os.homedir()`, leaving `~/.ssh`, `/etc`, `C:\Windows`, and unrelated repos readable/writable. `/api/mockup/` `parentPrefix` (`4904-4911`) serves any non-symlink file inside `entry.abs_dir` (including `FEEDBACK.md`, `CHAT.jsonl`). | `S1-127` |
| **`SEC-06`** | **Uncontained `team.yaml` `mockupsDirs` / `boardPath`, Registry Paths & `board report` Traversal**<br>`src/server/mockups.ts:335-349,451-457`, `src/board/registry.ts:327-377`, `src/schema/team.ts:110,196`, `src/mcp/server.ts:1663-1667`, `src/board/engine.ts:1154-1158` | Default `scanMockupEntries` (`451-457`) skips `pathMatchesRoot(resolvedMockDir, proj.root)` on `team.yaml` `mockupsDirs`. `workflow.boardPath` and `registerProject` bypass `assertContainedPath`/`assertSafeRelativeKey`. `board({ op: "report", sprint, writeFile: true })` interpolates unvalidated `sprint` into `path.join(root, 'docs', 'sprints', '${sp}-review.md')`. | `S1-127` |
| **`SEC-07`** | **Extension Missing Workspace Trust, Unscoped Settings, Port Squatting & Env Leakage**<br>`extension/package.json:125-156`, `extension/src/serverManager.ts:281-285,305-310,477-493,581-635`, `extension/src/extension.ts:136` | Missing `capabilities.untrustedWorkspaces` and `"scope": "application"` allows malicious `.vscode/settings.json` to override `agentStudio.externalUrl` (trusted in `StudioPanel` `expectedOrigin` + `openExternal`), `host: "0.0.0.0"`, or `port`. `checkHealth` (`477-493`) trusts any HTTP 200 on `/api/doctor` (port squatting). Spawned CLI inherits full `process.env` (`GITHUB_TOKEN`, cloud keys). | `S1-129` |
| **`SEC-08`** | **Webview CSP Gaps, Weak Nonces, Wildcard `postMessage` & Unallowlisted Sidebar Commands**<br>`extension/src/webviewProvider.ts:359-367,594,1055-1086`, `web/src/app.ts:1039,1110`, `web/src/api.ts:3049,3266`, `web/src/components/{ActivityFeed,BehindResponseDrawer,CommReaderModal,UninstallDialog,WorkspaceOnboardingCard}.ts` | `getNonce()` uses `Math.random()`. `StudioPanel` `frame-src` permits `http://127.0.0.1:* http://localhost:* https:;`. Embedded web components call `window.parent.postMessage(..., "*")` instead of exact `expectedParentOrigin`. `StudioSidebarProvider` calls `vscode.commands.executeCommand(msg.command, ...)` with no command allowlist. | `S1-128`, `S1-129` |
| **`SEC-09`** | **Workspace Binary Hijack in Launcher/Shim & Unscoped Package Drift**<br>`src/compiler/launcher.ts:10,15-26`, `extension/src/cliShim.ts:101`, `package.json:2`, `SECURITY.md:35`, `docs/guides/ANTIGRAVITY.md:45`, `web/src/components/IdeUsageGuides.ts:114` | `buildLauncherBody` (`21-22`) executes `cwd/node_modules/.bin/agent-studio(.cmd)` before `PATH` (untrusted workspace RCE), trusts `AGENT_STUDIO_HOME` blindly, and launches `.cmd`/`.bat` via `cmd.exe /d /s /c`. `cliShim.ts` writes bare `node` in `agent-studio.cmd` (Windows CWD `node.exe` hijack). Docs/UI still reference unscoped `agent-studio` instead of `@jakehesson/agent-studio`. | `S1-128`, `S1-129` |
| **`SEC-10`** | **Unredacted Secrets in Telemetry Adapters, `EventBodyStore` & Context Pool Scanner Gaps**<br>`src/telemetry/adapters/{antigravity,claude-code,copilot-vscode}.ts`, `src/telemetry/body-store.ts`, `src/server/http-server.ts:2696`, `src/mcp/server.ts:2654`, `src/schema/context-pool.ts:249-322`, `src/context-pool/engine.ts:255` | Full tool args (`claude-code.ts:1164`), `inlineBody`/`fullBody`, and `outputPreview` lack secret redaction before reaching `EventBodyStore`, `/api/state`, `/api/stream`, `/api/event-body`, and `app_get_event_body`. `CONTEXT_POOL_SECRET_RULES` omits DB/JDBC/Redis URIs, AWS secret access keys, JWTs, `.env` assignments, PGP blocks, and encoded forms, and skips `sprint`/`itemId`/`createdBy` + `files[]` contents. | `S1-127` |
| **`SEC-11`** | **Polynomial ReDoS & Unbounded/Symlink-Following File & Stream Reads**<br>`antigravity.ts:192,396-398,569,626,715,732`, `claude-code.ts:167,228,289,307,323`, `copilot-vscode.ts:1293,3025`, `push-bus.ts:1839,1856`, `insights.ts:1933`, `context-pool/{freshness.ts:72,160,store.ts:102}`, `mockups.ts:488+`, `mockup-chat.ts:255`, `http-server.ts:536-573,2470-2482,2732-2763` | `activeBlockRe` (`antigravity.ts:396-398`) exhibits quadratic/polynomial backtracking on whole-file reads. Unbounded `fs.readFile`/`Buffer.alloc` and `fs.stat` follow symlinks and risk OOM across adapters, `freshness.ts`, `store.ts`, `mockup-chat.ts`, `insights.ts`, and `hydrateMockup`. `readJsonBody` does not destroy oversized streams; `/api/stream` has no client cap; `/api/sessions?limit=` is unclamped. | `S1-127` |
| **`SEC-12`** | **Indirect Prompt Injection & Managed-Block Delimiter Injection**<br>`src/context-pool/pack.ts:117-154`, `src/mcp/server.ts:2037-2041,3534-3593`, `src/compiler/shared.ts:304-406`, `src/compiler/merge.ts:126-148,636-669` | `packMarkdown`, `docs/retrospectives/*.md` `summaryLine`, `CHAT.jsonl`/`FEEDBACK.md` notes, and `ask_human` payloads enter MCP tool outputs unframed. `renderSharedTeamRules` interpolates raw `team.yaml` fields without escaping `<!-- agent-studio:end -->` or newlines. | `S1-127`, `S1-129` |
| **`SEC-13`** | **Unenforced App-Only MCP Tools (`app_*`) & SEP-1865 MCP App Hardening**<br>`src/mcp/server.ts:188-193,990-1026,2263-2287,2295-2358,4588-4640,4803-4834` | `dispatchToolCall` executes `app_answer_prompt`, `app_cancel_prompt`, `app_invalidate_context_pool`, and `app_send_test_event` over standard `tools/call` without verifying UI-originated capability, allowing self-approval if a client ignores `_meta.ui.visibility`. `MCP_RESOURCES` omits explicit `_meta.ui.csp`. `readMcpAppHtml` reads `AGENT_STUDIO_APP_HTML` before size checks. `open_studio(createStub: true)` omits workspace containment validation. | `S1-127`, `S1-128`, `S1-129` |
| **`SEC-14`** | **Web DOM XSS & Unvalidated Preview Links**<br>`web/src/mcp-app-entry.ts:115`, `web/src/views/Doctor.ts:1185`, `web/src/views/Mockups.ts:79-83,1252,1265` | `mcp-app-entry.ts` injects raw `err.message` into `mountEl.innerHTML`. `Doctor.ts` renders unescaped `targetDisplay` (`excludeRelDisplay` from `.git/info/exclude`) in the Apply button. `Mockups.ts` assigns `active.url` to `href`/`src` without scheme/prefix allowlist validation. | `S1-128` |

### P2 — Medium / Hardening

| ID | Title & Anchors | Exploit / Failure Mechanism | Target Item |
| :--- | :--- | :--- | :--- |
| **`SEC-15`** | **`PreToolUse` Shell Heuristic & Subdir CWD Bypasses**<br>`src/cli/commands/hook-emit.ts:575-635,1059,1082,1339` | `looksLikeShellFileWrite` misses no-space redirects (`>board.json`), `.exe` runtime variants (`node.exe`/`powershell.exe`), `ln`/`patch`/`curl -o`/`bash -c`, variable/glob expansion, and symlinks (`matchesRelPath` lacks `realpath`). Subdirectory `cwd` shifts `boardPath`. `AGENT_STUDIO_PORT` is interpolated unvalidated into URLs. | `S1-129` |
| **`SEC-16`** | **Extension File Bridge Symlink Traversal & `initWorkspace` Modal Check**<br>`extension/src/fileLinkBridge.ts:132-163`, `extension/src/webviewProvider.ts:526` | `isPathContainedInRoots` uses `path.resolve` without `fs.realpathSync`, allowing symlink escape out of workspace roots. `StudioPanel` forwards `agentStudio:initWorkspace` `force: true` without interactive host confirmation when a manifest already parses. | `S1-129` |
| **`SEC-17`** | **Uncontained Workspace Probing & `init`/`uninstall`/`gitignore`/`serve` Hygiene**<br>`src/board/registry.ts:423-480`, `src/templates/manifest.ts:236-286`, `src/cli/commands/init.ts:163`, `src/compiler/uninstall.ts:1185-1206,1721`, `src/compiler/gitignore.ts:564-575`, `src/cli/commands/serve.ts:86-98`, `src/mcp/server.ts:2229,2321,2862` | `resolveProject` probes arbitrary directory paths via `ref`; `writeIfAllowed` & `uninstall` lack symlink containment; `init` lacks `isProtectedWorkspaceRoot`; `gitignore.ts` fallback `--git-common-dir` lacks containment; `serve.ts` opens URLs via `cmd /c start` on Windows. | `S1-127`, `S1-129` |
| **`SEC-18`** | **Missing Static Security Headers (`CSP`, `nosniff`, `Referrer-Policy`)**<br>`src/server/http-server.ts:397-411,1954-1982` | Static Web Studio assets (`dist/web/`), API JSON, and fallback HTML omit `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and Web Studio `Content-Security-Policy`. | `S1-127` |

---

## 3. Complete HTTP/SSE Route Security Policy Matrix

Every route in `src/server/http-server.ts` enforces baseline hardening: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, **no `Access-Control-Allow-Origin: *`**, strict Host-header DNS-rebinding validation, `Sec-Fetch-Site` check (`cross-site` rejected on all API/SSE routes), and `readJsonBody` socket destruction on overflow (`> maxBytes` emits `413` with `Connection: close` and calls `req.destroy()` in response finish callback).

| Route Group | Auth (`Authorization: Bearer`) | Origin / CORS Policy | Body Cap / Query Clamp | Workspace Containment | Rate / Client Caps & Response Headers |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`OPTIONS *`** | None (CORS preflight only) | `checkRequestOrigin(req, boundHost)` strict allowlist (loopback exact Host/Origin, validated non-loopback `Host`, or `vscode-webview://[id]`); deny `Origin: null` & wildcard `*`. | `0` bytes | N/A | `204` echoing exact allowed `Origin` + `Vary: Origin`, `Access-Control-Allow-Headers: Content-Type, Authorization, X-Studio-Challenge`, `204` or `403` otherwise. |
| **`GET /api/health`** | **Dual-tier:** Unauthenticated returns minimal `{ ok, service: "agent-studio", version, authRequired: true }` ONLY. Authenticated returns `sseClients`, `matchingSseClients`, `hasActiveUi`, `activePromptCount`, `authVerified: true`, and optional HMAC `proof` for `X-Studio-Challenge`. | Strict Origin check (no `ACAO: *`). | `?workspace=` only processed when authenticated. | `?workspace=` checked against `!isProtectedWorkspaceRoot`. | Minimal public liveness leak-free; prevents port squatting via HMAC challenge proof. |
| **`POST /api/auth/verify`** | **Required** (`Bearer <token>`, `crypto.timingSafeEqual`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `4 KB` | N/A | Rate limit failed auth attempts (`20/min` sliding window per remote IP -> `429`). Returns `{ ok: true }`. |
| **`GET /api/stream`** (SSE) | **Required** (`Bearer` via `fetch()` stream — or 30s single-use `?ticket=` if Decision 2B chosen) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | Query filters validated | `?workspace=` / `?project=` authorized against `resolveAuthorizedWorkspaceRoot`. | `MAX_SSE_CLIENTS = 32` global (`429` above cap), `Content-Type: text/event-stream`, no `ACAO: *`, `frame-ancestors 'self' vscode-webview:`. |
| **`POST /api/ingest`** | **Required** (`Bearer` read by `hook-emit.ts` / MCP from `server-<port>.json`) | Strict Origin (CLI/Node callers without `Origin` allowed ONLY with valid Bearer token). | `512 KB` (`req.destroy()` on overflow) | Event `workspacePath` normalized; redacted before storage. | `202` JSON; secrets redacted before `aggregator.ingest()`. |
| **`GET /api/prompts`, `POST /api/prompts`, `GET/POST /api/prompts/:id{,/answer,/cancel}`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` + raw path traversal guard (`..`, `%2f`, `%5c`) | Create `64 KB`, Answer `64 KB`, Cancel `8 KB` | `workspace` validated against authorized workspace roots + `!isProtectedWorkspaceRoot`. | Prompt `GET ?waitMs=` clamped (`0..30000` ms). |
| **`GET /api/{sessions,state,telemetry/breakdown,usage/insights,usage/retrospective,retrospectives,event-body,projects,board,team,model-index,context-pool,doctor,feedback/status}`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `?limit=` clamped (`1..500`), `?window=` enum | `?workspace=`/`?project=` MUST pass `resolveAuthorizedWorkspaceRoot` (`403` otherwise). | Secrets redacted in telemetry/event-body; retrospective summaries untrusted-framed. |
| **`GET /api/workspace/status`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | Query string only | Target path MUST pass `!isProtectedWorkspaceRoot` & symlink check; returns setup booleans only. | Safe onboarding discovery for newly opened VS Code folders without exposing arbitrary file contents. |
| **`POST /api/workspace/{init,uninstall/preview,uninstall}`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `32 KB` Zod schema | `init`: `!isProtectedWorkspaceRoot` + existing real dir. `uninstall*`: authorized/registered workspace + `planHash` required. | Symlink refusal on writes/deletes. |
| **`PUT/PATCH /api/model-index`, `POST /api/model-index/discover`, `PATCH /api/team/routing`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `512 KB` (`model-index`), `64 KB` (`routing`) Zod | Workspace scope MUST pass `resolveAuthorizedWorkspaceRoot`. | Serialized via `withTeamYamlLock`; triggers safe compile only within authorized root. |
| **`POST /api/context-pool/{pack,invalidate}`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `64 KB` (`pack`), `16 KB` (`invalidate`) Zod | Scope MUST pass `resolveAuthorizedWorkspaceRoot`. | `maxTokens` clamped `256..65536`. |
| **`GET /api/mockups`, `GET /api/mockups/chat`, `POST /api/mockups/chat{,/read}`, `POST /api/mockups/stub`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `32 KB` (`chat`/`read`/`stub`) Zod | Authorized workspace; **remove `?markRead=1` side effect from `GET /api/mockups/chat`**. | Returns signed per-mockup capability URLs (`/api/mockup-p/<capToken>/<id>`); caps `FEEDBACK.md`/`CHAT.jsonl` reads (`1 MiB`). |
| **`GET /api/mockup-p/:capToken/*`** (and deprecated `GET /api/mockup*` requiring `?cap=` or Bearer) | **Scoped HMAC Capability Token (`<capToken>`)** bound to single `mockupId` + TTL (15m) | `GET` only; `Access-Control-Allow-Origin: *` ONLY on static read-only sibling assets (`.css`/`.js`/`.mjs`/fonts) so opaque-origin ES modules work. | Read cap `10 MiB` per file | `lstat` symlink refusal + `realpath` inside `entry.abs_dir` + strict safe asset extension allowlist (excludes `.md`, `.jsonl`, `.yaml`, `.env*`). | **HTML response headers:** `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src <origin> 'unsafe-inline'; style-src <origin> 'unsafe-inline'; img-src <origin> data: blob:; font-src <origin> data:; media-src <origin> data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri <origin>; frame-ancestors 'self' vscode-webview:`. |
| **`POST /api/feedback`, `POST /api/feedback/github-issue`, `POST /api/doctor/test-event`, `POST /api/doctor/gitignore/{preview,apply,remove}`** | **Required** (`Bearer`) | Strict Origin + `Sec-Fetch-Site !== "cross-site"` | `64 KB` (`feedback` Zod max note 32 KB), `32 KB` (`github-issue`, `gitignore*`, `test-event`) | `feedback`: authorized mockup; `gitignore*`: authorized workspace + planHash. | Rate limit `POST /api/feedback/github-issue` (`5 / 10 min`) and `POST /api/feedback` (`30 / min`) -> `429`. |
| **`GET /*`** (Static Web Studio `dist/web/` + SPA fallback) | None (static UI shell & login gate; contains zero workspace data) | Same-origin / `vscode-webview:` | N/A | Contained within `webDir` (`lstat` symlink refusal). | `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self' vscode-webview:; object-src 'none'; base-uri 'self'; form-action 'self'`. |

---

## 4. Core Architecture Designs

### 4.1 Studio Auth & Local/LAN/Extension/Hook-Emit Flow

#### Runtime Discovery & Token File (`~/.agent-studio/run/server-<port>.json`)

On `handle.listen(port, host)`, `createStudioServer` generates a 256-bit CSPRNG token (`crypto.randomBytes(32).toString("base64url")`) unless `options.authToken` or validated `process.env.AGENT_STUDIO_TOKEN` (`>= 32` non-whitespace chars) is supplied, and exposes `handle.authToken` on `StudioServerHandle`.

- **Path:** `path.join(resolveAgentStudioHome(), "run", "server-" + actualPort + ".json")`
- **Schema (`ServerRuntimeRecord`):**
  ```json
  {
    "service": "agent-studio",
    "version": "0.29.0",
    "pid": 41820,
    "port": 8767,
    "host": "127.0.0.1",
    "token": "<base64url-43-chars>",
    "startedAt": "2026-12-08T01:30:00.000Z"
  }
  ```
- **Permissions:** Parent `run/` dir created with `mode: 0o700`; token file written atomically via temp file + `rename` with `mode: 0o600`. On Windows (`process.platform === "win32"`), execute best-effort `icacls <file> /inheritance:r /grant:r "<USER>:F"` via `execFileSync("icacls", ...)` (no shell).
- **Cleanup:** On `handle.close()`, remove `server-<port>.json` ONLY if parsed `{ pid, token }` matches `process.pid` and `myToken` (prevents deleting a newer daemon's file).

#### Anti-Port-Squatting Health & Challenge Verification (`ServerManager.checkHealth`)

1. Unauthenticated `GET /api/health` returns ONLY `{ ok: true, service: "agent-studio", version, authRequired: true }`.
2. When `ServerManager.checkHealth(baseUrl, timeoutMs)` inspects local `:8767`:
   - Reads `~/.agent-studio/run/server-<port>.json` synchronously. If missing/unreadable/corrupt on local `:8767`, local attachment fails (`return false`) and `ServerManager` proceeds to spawn or fall back rather than trusting an unverified listener!
   - Sends `GET /api/health` with `Authorization: Bearer <token>` and `X-Studio-Challenge: <32-byte-hex-nonce>`.
   - Server computes `proof = hmacSha256Hex(serverToken, "agent-studio-health:" + challenge)` and returns `{ ..., authVerified: true, proof }`.
   - `ServerManager` verifies `res.ok`, `body.service === "agent-studio"`, `body.authVerified === true`, and `crypto.timingSafeEqual(Buffer.from(body.proof), Buffer.from(expectedHmac))`.
3. For `externalUrl` (remote Tailscale HTTPS host, validated `https:` or loopback `http:` only): `ServerManager` uses a token stored in `vscode.ExtensionContext.secrets` (`agentStudio.externalToken`, prompt command when 401/required) and verifies `body.service === "agent-studio"` + `body.authVerified === true`.

#### Zero-Cookie Browser, Mobile & `StudioPanel` Bootstrap

Because Chromium blocks third-party/non-HTTPS cookies inside `vscode-webview:` iframes (`http://127.0.0.1:8767/?embed=1`), Studio **never uses cookies** for auth:

```
[1] CLI `serve --open`
    └─► Launches http://127.0.0.1:8767/#token=<T> (fragment never hits HTTP logs/Referer)
    └─► web/src/main.ts reads #token=<T>, saves in sessionStorage["agentStudio:authToken"],
        immediately strips hash via history.replaceState(null, "", pathname + search).

[2] Standalone / LAN / Galaxy Z Fold 7 (`--host 0.0.0.0`)
    └─► Terminal prints URL + token (and one-line `#token=...` link when `--host` != loopback).
    └─► If sessionStorage has no token, Web Studio renders a responsive Unlock Studio card
        that validates pasted token against `POST /api/auth/verify` before connecting SSE.

[3] VS Code / Antigravity `StudioPanel` (`vscode-webview:` parent -> `embed=1` iframe)
    └─► Outer webview receives `token` in extension-rendered nonce script ONLY in trusted workspaces.
    └─► Inner iframe (`?embed=1`) does NOT receive token in URL query or HTML attributes.
    └─► On load (or `agentStudio:authRequest`), outer webview verifies `expectedOrigin` and sends:
        frame.contentWindow.postMessage({ type: "agentStudio:authToken", token }, expectedOrigin).
    └─► Inner app validates `event.source === window.parent` (protected by `frame-ancestors 'self' vscode-webview:`),
        stores token in memory + tab-scoped `sessionStorage`, then boots API/SSE.
```

#### SSE `/api/stream` Authentication (Decision 2 Comparison)

- **Recommended (`fetch()` `ReadableStream` SSE):** Replace `new EventSource(url)` in `StudioStreamClient` (`web/src/api.ts:3468`) with `fetch(url, { headers: { Authorization: "Bearer " + token }, signal })`, streaming UTF-8 chunks via `res.body.getReader()` + `TextDecoder("utf-8")` and dispatching `event:`/`data:` frames on `\n\n`. Zero tokens/tickets appear in URLs, and `res.status === 401` immediately triggers the Unlock Studio re-auth state (impossible with `EventSource.onerror`).
- **Alternative (`POST /api/stream-ticket`):** Client calls `POST /api/stream-ticket` with `Authorization: Bearer` to mint a 30s single-use 128-bit CSPRNG ticket, then opens `new EventSource("/api/stream?ticket=" + ticket)`.

#### `hook-emit` `< 200ms` Auth Flow

- `hook-emit.ts` resolves `port` strictly (`1..65535` integer; invalid values fall back to `8767`), reads `~/.agent-studio/run/server-${port}.json` synchronously (`fs.readFileSync`, `< 0.5ms`), and attaches `Authorization: Bearer <token>` on `GET /api/health` and `POST /api/ingest`.
- Preserves the `150ms` `AbortSignal.timeout` and automatic `.jsonl` fallback whenever the file is absent or HTTP returns non-2xx.

---

### 4.2 Isolated Mockup Preview & Pin-Mode Protocol

#### Option Comparison

| Criterion | **Option A (Recommended): Same-Host Opaque CSP Sandbox + Injected Bridge** | **Option B: Ephemeral Secondary Loopback Server (`127.0.0.1:<ephemeral>`)** |
| :--- | :--- | :--- |
| **Mechanism** | `<iframe sandbox="allow-scripts">` (NO `allow-same-origin`) + HTTP `CSP: sandbox allow-scripts; connect-src 'none'; form-action 'none'` + `/api/mockup-p/<capToken>/<id>` + tiny injected `postMessage` helper. | Secondary HTTP listener on `127.0.0.1:<random>` serving only static mockups with zero Studio tokens/APIs + `postMessage` bridge. |
| **VS Code `StudioPanel` `frame-src`** | **Zero change** (`expectedOrigin` only). | Must whitelist secondary port & forward via `asExternalUri`. |
| **LAN / Tailscale / Galaxy Z Fold 7 (`--host 0.0.0.0`)** | **Works out of the box** over the single forwarded Studio port `:8767`. | **Breaks** for remote LAN/Tailscale/mobile unless a second port/proxy is exposed. |
| **"Open in new tab" (`↗`)** | **Secure:** HTTP `CSP: sandbox allow-scripts` forces even a top-level tab into an opaque `null` origin (`sessionStorage` inaccessible, `connect-src 'none'`). | Opens preview port in new tab; safe from Studio origin, still requires token if `--host 0.0.0.0`. |
| **Relative `./styles.css`, `./app.js`, `./logo.svg`** | **Works cleanly:** Although origin is opaque `null`, document base URL is `/api/mockup-p/<capToken>/<project>/<slug>/mockup.html`, so `./styles.css` resolves cleanly! Classic `<link>`/`<script>` load `no-cors`; `<script type="module">` works with `ACAO: *` strictly on read-only static mockup assets. | Works natively without opaque-origin CORS quirks; mockup `localStorage`/`fetch` remain usable on preview port. |

#### Exact Option A Contract (Preserving Pin Mode, Presets, Scroll & Live Reload)

1. **Path-Scoped Scoped Preview URL (`/api/mockup-p/<capToken>/<entry.id>`):**
   - `discoverMockups()` mints a short-lived (15 min, refreshed on `/api/mockups` poll) HMAC-SHA256 token `capToken = expHex + "." + hmacSha256(serverSecret, "mockup:" + entry.id + ":" + expHex)`.
   - `HydratedMockup.url` emits `/api/mockup-p/${capToken}/${encodeSegments(entry.id)}`, preserving directory hierarchy so relative `./styles.css`, `./app.js`, and `./img.svg` resolve directly to `/api/mockup-p/${capToken}/${dir}/${asset}`.
   - `capToken` is **never** accepted as a Studio API Bearer token and authorizes ONLY `entry.file_path` plus allowlisted non-symlink static assets inside `entry.abs_dir` (`.css`, `.js`, `.mjs`, `.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.ico`, `.woff`, `.woff2`, `.json` — explicitly blocking `FEEDBACK.md`, `CHAT.jsonl`, `*.md`, `*.jsonl`, `*.yaml`, `*.yml`, `*.env*`).
   - `Mockups.ts` validates `active.url` starts with `/api/mockup-p/` (or `/api/mockup`) before assigning `iframe.src` or `rawLink.href`.
2. **Iframe Sandbox & CSP:**
   - `Mockups.ts:777`: `<iframe class="mockup-frame" sandbox="allow-scripts" title="Mockup preview" src="about:blank">`.
   - HTTP server sets `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src <previewOrigin> 'unsafe-inline'; style-src <previewOrigin> 'unsafe-inline'; img-src <previewOrigin> data: blob:; font-src <previewOrigin> data:; media-src <previewOrigin> data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri <previewOrigin>; frame-ancestors 'self' vscode-webview:` (where `<previewOrigin>` is derived from the validated `Host` header, because `'self'` matches nothing inside an opaque `null` origin!).
3. **Server-Injected Pin & Scroll `postMessage` Helper:**
   - When serving mockup HTML, server appends `<script id="as-mockup-bridge">...</script>` (before `</body>` or at end of document) configured with exact `TARGET_ORIGIN` (the Studio origin serving the request — note even inside `StudioPanel`, `Mockups.ts` is `http://127.0.0.1:8767`, so `window.parent` from the mockup iframe is ALWAYS `TARGET_ORIGIN`!).
   - **Host <-> Mockup Protocol** (all messages verified via `event.source === iframeEl.contentWindow` in `Mockups.ts` and `event.source === window.parent && event.origin === TARGET_ORIGIN` inside bridge):
     - Mockup -> Host: `{ type: "as:mockup:ready" }`
     - Mockup -> Host: `{ type: "as:mockup:scroll", x: number, y: number }` (throttled ~100ms via rAF so `Mockups.ts` always caches `lastScrollPos` before any 400ms live reload without touching `contentWindow.scrollX`!).
     - Host -> Mockup: `{ type: "as:mockup:scrollTo", x: number, y: number }` (sent immediately when `as:mockup:ready` arrives after reload).
     - Host -> Mockup: `{ type: "as:mockup:pinSetActive", active: boolean }`
     - Mockup -> Host: `{ type: "as:mockup:pinSelect", context: { selector, tag, textPreview?, rect } }` (validated & clamped in `mockupInspector.ts` + escaped before DOM render).
     - Mockup -> Host: `{ type: "as:mockup:pinCancel" }` (on `Escape`).
   - `createMockupInspector` (`web/src/utils/mockupInspector.ts`) is refactored from `iframe.contentDocument` DOM access to this `postMessage` bridge, preserving hover outline (`#06b6d4`), `Esc` cancel, scroll persistence, `390px`/`780px`/`100%` presets, and `400ms` debounced reloads with zero `allow-same-origin`.

---

### 4.3 Workspace Path Containment & Registry Allowlist

1. **Hardened `isProtectedWorkspaceRoot(targetPath)`** (shared across `http-server.ts`, `mockups.ts`, `init.ts`, `registry.ts`):
   - Resolve symlinks via `realpathSync` on target (or deepest existing ancestor + remaining path components) and normalize case on Windows/macOS.
   - Block:
     - Filesystem roots (`/`, `C:\`, UNC roots `\\server\share`)
     - `os.homedir()`, `HOME`, `USERPROFILE`, and any **parent/ancestor** of `os.homedir()` (`/Users`, `/home`, `C:\Users`)
     - Sensitive home subtrees: `.ssh`, `.gnupg`, `.aws`, `.azure`, `.config`, `.kube`, `.docker`, `.npm`, `.gemini`, `.claude`, `.vscode`, `.agent-studio`
     - System trees: `/bin`, `/sbin`, `/usr`, `/etc`, `/var`, `/lib`, `/lib64`, `/opt`, `/boot`, `/dev`, `/proc`, `/sys`, `/run`, `/System`, `/Library`, `/Applications`, `/private/etc`, `/private/var`, `C:\Windows`, `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData`, `%APPDATA%`, `%LOCALAPPDATA%` (note: allow `os.tmpdir()` ONLY when explicitly registered via `extraWorkspaces` or `options.allowTempWorkspaces` for test harnesses).
2. **Endpoint Workspace Authorization (`resolveAuthorizedWorkspaceRoot`):**
   - Authorizes a resolved non-protected directory ONLY if its `realpath` equals (or is contained within) a root in:
     1. Registered projects in `listProjects()`, OR
     2. Server `options.extraWorkspaces` / initial launch workspace (if configured), OR
     3. An existing initialized Agent Studio workspace (`.agent-team/team.yaml` or `pipeline/board.json` verified via non-symlink `lstat`) — unless running in strict `embed=1` scoped mode where `options.lockedWorkspace` / query scope constrains operations to that workspace.
   - `GET /api/workspace/status?workspace=<dir>` allows any non-protected real directory and returns setup booleans only; `POST /api/workspace/init` (authenticated!) initializes a non-protected directory and registers it so all subsequent endpoints work seamlessly for new repos.
3. **Manifest, Board, Mockups, Gitignore & Uninstall Containment:**
   - `src/schema/team.ts`: Validate `workflow.boardPath` and every `project.mockupsDirs[]` item with `assertSafeRelativePath` (reject leading `/`, drive letters `C:`, `\0`, and `..` segments).
   - `src/board/registry.ts`: Enforce `assertContainedPath(root, teamPath)` and `assertContainedPath(root, boardPath)` with `realpathSync` in `registerProject` and `hydrateResolvedProject`; disallow `resolveProject` probing arbitrary files outside valid Agent Studio workspaces (`manifest` or `pipeline/board.json`).
   - `src/board/engine.ts` (`boardReport`): Validate `sprint` against `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, enforce containment inside `<root>/docs/sprints`, and refuse symlinks (`lstat`).
   - `src/server/mockups.ts`: Enforce `pathMatchesRoot(realpath(resolvedMockDir), realpath(proj.root))` in ALL `scanMockupEntries` branches (including default `!workspace` branch), `lstat` symlink refusal on `entry.file_path`, and `10 MiB` HTML/asset + `1 MiB` `FEEDBACK.md` read caps.
   - `src/compiler/gitignore.ts`: Verify fallback `git rev-parse --git-common-dir` resolves inside `repoRoot` (or `.git` worktree root) and is not a symlink before writing `info/exclude`.
   - `src/compiler/uninstall.ts` & `src/templates/manifest.ts`: Verify `install-manifest` `absPath` and `writeIfAllowed` paths resolve strictly inside `workspaceRoot` (workspace scope) or `~/.agent-studio`/IDE global config roots (global scope) with `lstat` symlink refusal.

---

### 4.4 Supply-Chain & Launcher Pinning (`launcher.ts`, `cliShim.ts`, `extension/`, `antigravity-plugin/`, docs)

1. **`src/compiler/launcher.ts` Hardening:**
   - **Remove** `cwd/node_modules/.bin/agent-studio(.cmd)` lookup (`21-22`) completely so untrusted workspaces cannot shadow global/extension binaries.
   - **Validate `AGENT_STUDIO_HOME`:** Reject relative paths and any path contained inside `process.cwd()` (`p.isAbsolute(h)` check + non-CWD containment, falling back to `path.join(o.homedir(), '.agent-studio')`).
   - **Eliminate `cmd.exe /d /s /c`:** On Windows, for global `.cmd` shims on `PATH`, locate the companion JS entrypoint (`studio-cli.mjs` or `node_modules/@jakehesson/agent-studio/dist/cli/index.js` next to the `.cmd`) and invoke `spawnSync(process.execPath, [jsEntry, ...args], { stdio: 'inherit' })` directly; only invoke `.exe` binaries directly without a shell.
   - **Pin Scoped Package:** Update error messages and fallback text in `launcher.ts:10`, `SECURITY.md:35`, `docs/guides/ANTIGRAVITY.md:45`, and `web/src/components/IdeUsageGuides.ts:114` to reference `@jakehesson/agent-studio` and accurate portable-launcher / bundled-plugin paths (replacing stale `npx -y agent-studio mcp`).
2. **`extension/src/cliShim.ts` Hardening:**
   - Stop emitting bare `node` inside `~/.agent-studio/bin/agent-studio.cmd` (vulnerable to Windows CWD `node.exe` hijack). Resolve a validated absolute Node executable path (or emit `set ELECTRON_RUN_AS_NODE=1` + `"${process.execPath}"` when running under Electron/VS Code/Antigravity) and quote it safely.
3. **`extension/package.json`, `serverManager.ts` & `webviewProvider.ts` Hardening:**
   - Add `"capabilities": { "untrustedWorkspaces": { "supported": "limited", "description": "Restricted in untrusted workspaces: server auto-start, MCP auto-registration, and workspace settings are disabled." } }` to `extension/package.json`.
   - Add `"scope": "application"` (and/or `"restricted": true` on `port`/`autoStart`/`mcpAutoRegister`) on `agentStudio.host` and `agentStudio.externalUrl` so `.vscode/settings.json` in cloned repos can never configure `0.0.0.0` or hijack `externalUrl`.
   - Gate `ServerManager.ensureRunning`, MCP provider registration, and sidebar write actions on `vscode.workspace.isTrusted` (plus validate `externalUrl` scheme is `https:` or loopback `http:`, and `host` is loopback or valid interface address).
   - **Spawn Env Hygiene (`ServerManager.getNodeCommand`):** Build a minimal explicit env allowlist (`PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`, `LANG`, `LC_*`, `TERM`, `ELECTRON_RUN_AS_NODE`, `AGENT_STUDIO_*`) instead of `{ ...process.env }`, withholding cloud/VCS tokens (`GITHUB_TOKEN`, `GH_TOKEN`, `AWS_*`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `NPM_TOKEN`) unless an opt-in `application`-scoped setting (`agentStudio.inheritGithubToken`, default `false`) is enabled (`gh` CLI & browser prefill fallback in `feedback.ts` continue to work).
   - **CSPRNG Nonces, Tight `frame-src` & Sidebar Command Allowlist:** Replace `Math.random()` in `getNonce()` (`webviewProvider.ts:359`) with `crypto.randomBytes(18).toString("base64url")`. Restrict `StudioPanel` CSP `frame-src` strictly to `${escapeHtml(expectedOrigin)};` (never wildcard `http://127.0.0.1:* http://localhost:* https:;`). Enforce a strict `Set` allowlist of `agentStudio.*` commands in `StudioSidebarProvider.onDidReceiveMessage` (`agentStudio.openStudio`, `openUsage`, `openBoard`, `openTeam`, `openDoctor`, `openInBrowser`, `initWorkspace`, `doctor`, `uninstallWorkspace`, `restartServer`, `refreshModelIndex`, `focusNativeChat`).

---

### 4.5 Web/MCP App XSS, Telemetry Hygiene, Context Pool & Prompt-Injection Framing

1. **Web DOM XSS & `postMessage` Origin Pinning (`S1-128`):**
   - `web/src/mcp-app-entry.ts:115`: Wrap error message in `escHtml(...)` (or use `textContent`).
   - `web/src/views/Doctor.ts:1185`: Escape `targetDisplay` with `escHtml(targetDisplay)`.
   - `web/src/views/Mockups.ts`: Enforce strict `/api/mockup-p/` (or `/api/mockup`) URL validation in `buildIframeSrc` and `rawLinkEl.href`.
   - Replace `window.parent.postMessage(..., "*")` in `web/src/app.ts`, `web/src/api.ts`, and `web/src/components/{ActivityFeed,BehindResponseDrawer,CommReaderModal,UninstallDialog,WorkspaceOnboardingCard}.ts` with a shared `postToHostParent(msg)` helper (`web/src/utils/hostBridge.ts`) that targets `expectedParentOrigin` (validated `vscode-webview://...` extracted from `document.referrer` / query handshake — rejecting non-`vscode-webview:` `parentOrigin`!) while preserving `"*"` ONLY inside `@modelcontextprotocol/ext-apps` SEP-1865 `PostMessageTransport`.
2. **Telemetry Secret Redaction, ReDoS & Bounded `lstat` Reads (`S1-127`):**
   - Create `src/telemetry/redact.ts` exporting `redactSecrets(text: string): string` & `redactJsonValue(val: unknown): unknown`, reusing/expanding secret rules (Bearer/Basic auth, `ghp_`/`github_pat_`, `sk-`, `AIza`, `AKIA`/`ASIA` + AWS secret key, Slack/Stripe/npm, JWTs, DB/JDBC/Redis/AMQP URIs with passwords, `.env` `SECRET`/`PASSWORD`/`TOKEN`/`API_KEY` assignments, PEM/PGP blocks).
   - Apply `redactSecrets` / `redactJsonValue` in `EventBodyStore.set()` (`body-store.ts`), `antigravity.ts`, `claude-code.ts` (`1164` full tool args + `outputPreview`), and `copilot-vscode.ts`.
   - Fix `copilot-vscode.ts:975-1065` `setAtPath` & `spliceAtPath`: reject any segment equal to `"__proto__"`, `"constructor"`, or `"prototype"` (`FORBIDDEN_PROTO_KEYS`) and skip non-own inherited lookups (`Object.hasOwn`).
   - Fix `antigravity.ts:396-398` `activeBlockRe` ReDoS: replace nested regex repetition with deterministic line-by-line scan after `Active Workspaces?:`.
   - Enforce `fs.lstat` (refuse symlinks) + `MAX_TRANSCRIPT_BYTES` (e.g., `32 MiB` cap / tail window) across `antigravity.ts`, `claude-code.ts`, `copilot-vscode.ts`, `push-bus.ts`, `insights.ts`, `mockup-chat.ts` (`2 MiB`), `context-pool/store.ts`, and streaming `fs.createReadStream` hashing in `context-pool/freshness.ts` (capped at `16 MiB` per tracked file).
3. **Context Pool Secret Scanner & Indirect Prompt-Injection Framing (`S1-127`, `S1-129`):**
   - Expand `CONTEXT_POOL_SECRET_RULES` (`src/schema/context-pool.ts:249-322`) to include DB/JDBC/AMQP/Redis URIs with credentials, AWS secret access keys, JWTs (`eyJ...`), `.env` secret assignments, PGP headers, and URL/base64-decoded credential passes; scan `sprint`, `itemId`, `createdBy`, and bounded `files[]` file contents in `context-pool/engine.ts` (`poolPut`).
   - Wrap untrusted workspace strings returned to LLM agents in `<untrusted_workspace_data source="...">...</untrusted_workspace_data>` (escaping any literal `</untrusted_workspace_data>` closing tag!) across:
     - `src/context-pool/pack.ts` (`packMarkdown`)
     - `src/mcp/server.ts` (`retrospectives` `summaryLine`, `CHAT.jsonl` / `FEEDBACK.md` notes, and `ask_human` free-text/reply strings)
   - Sanitize `team.yaml` interpolated strings (`project.title`, `project.id`, `workflow.boardPath`, `roster[].name`/`description`, `checkpoints[].title`/`command`) in `src/compiler/shared.ts` & `src/compiler/merge.ts` by stripping/escaping `<!-- agent-studio:start/end -->` markers and normalizing control newlines.
4. **SEP-1865 MCP App & Stdio `app_*` Guardrails (`S1-127`, `S1-128`, `S1-129`):**
   - `src/mcp/server.ts`:
     - Add `_meta.ui.csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }` to `MCP_RESOURCES` and `resources/read`.
     - Check `fs.lstat` + `MAX_MCP_APP_HTML_BYTES` (`10 MiB`) BEFORE `fs.readFile` in `readMcpAppHtml()`, and require `AGENT_STUDIO_APP_HTML` (if set) to be a regular non-symlink `.html` file.
     - Mint a per-session CSPRNG `appToken` on `resources/read("ui://agent-studio/app.html")`, inject `<meta name="as-app-token" content="...">` into served HTML, and enforce `args._appToken === sessionAppToken` (plus `uiResourceServed === true`) in `handleJsonRpcMessage` before executing mutating `app_*` tools (`app_answer_prompt`, `app_cancel_prompt`, `app_invalidate_context_pool`, `app_send_test_event`) — updating `web/src/api.ts` (`S1-128`) to read the meta tag and pass `_appToken`, and `hook-emit.ts` (`S1-129`) `PreToolUse` to deny any agent invoking `mcp__*agent-studio*__app_*`.
     - Enforce `!isProtectedWorkspaceRoot` & `options.cwd`/registered project containment in `executeOpenStudioTool(createStub: true)` and authenticate internal HTTP requests to `:8767` using the runtime server token.
5. **Hardening `hook-emit.ts` & Extension File Link / Force Checks (`S1-129`):**
   - `hook-emit.ts`: Validate `port` (`1..65535`); add `realpathSync` in `matchesRelPath` and resolve workspace root upward from `cwd` to locate `.agent-team/team.yaml` even from subdirectories; expand `looksLikeShellFileWrite` for no-space redirects (`(^|[\s;&|()])\d*>{1,2}`), `.exe` interpreters, `ln`/`patch`/`curl -o`/`wget -O`, `bash|sh|zsh -c`, and variable/glob references to `board.json` / `context-pool.json`.
   - `extension/src/fileLinkBridge.ts`: Apply `fs.realpathSync` to both `targetFsPath` and `allowedRoots` inside `isPathContainedInRoots` (refuse dangling/escaped symlinks).
   - `extension/src/webviewProvider.ts`: When `agentStudio:initWorkspace` arrives with `force: true` and `.agent-team/team.yaml` exists, force a modal confirmation inside the trusted extension host (`showWarningMessage(..., { modal: true })`) before running overwrite init.

---

## 5. Human Approval Decision Points (Structured for `ask_human`)

1. **Decision 1 — Isolated Mockup Preview Architecture (`SEC-01`)**
   - **Recommended (`Option A`): Same-Host Opaque-Origin CSP Sandbox + Injected Pin/Scroll Bridge** (`sandbox="allow-scripts"` without `allow-same-origin`, `CSP: sandbox allow-scripts; connect-src 'none'`, path-scoped `/api/mockup-p/<capToken>/<id>`).
     - *Pros:* Works seamlessly over single-port LAN/Tailscale (`--host 0.0.0.0`, Galaxy Z Fold 7), VS Code `StudioPanel` `frame-src`, and "Open in new tab (`↗`)".
     - *Cons:* Mockup `<script type="module">` needs `ACAO: *` on static mockup assets (due to opaque `null` origin), and mockup `localStorage`/`fetch` are disabled by design.
   - **Alternative (`Option B`): Dedicated Ephemeral Secondary Preview Port (`127.0.0.1:<ephemeral>`)**
     - *Pros:* Native origin separation without opaque-origin ES module CORS quirks or disabled mockup `localStorage`.
     - *Cons:* Breaks LAN/Tailscale/mobile unless a second port is forwarded, weakens `StudioPanel` `frame-src`, and doubles server lifecycle complexity.

2. **Decision 2 — SSE `/api/stream` Authentication Transport (`SEC-02`)**
   - **Recommended (`Option A`): `fetch()` `ReadableStream` SSE with `Authorization: Bearer` Header** (replaces `EventSource` in `StudioStreamClient`).
     - *Pros:* Zero tokens/tickets in URLs, zero extra round-trips, and explicit `401` detection to prompt re-auth.
     - *Cons:* Adds ~50 lines of standard SSE frame-parsing + `AbortController` handling in `web/src/api.ts`.
   - **Alternative (`Option B`): Single-Use 30s Stream Ticket (`POST /api/stream-ticket` -> `EventSource("/api/stream?ticket=...")`)**
     - *Pros:* Keeps native browser `EventSource` with minimal frontend diff.
     - *Cons:* Opaque ticket briefly appears in query strings and adds 1 extra `POST` per connect/reconnect.

3. **Decision 3 — Localhost vs LAN Authentication Scope (`SEC-02`, `SEC-07`)**
   - **Recommended (`Option A`): Mandatory Bearer Auth Everywhere (Loopback + LAN)** with auto `#token=` bootstrap on `serve --open`, `postMessage` handoff inside `StudioPanel`, and responsive Unlock Studio modal for manual/mobile tabs.
     - *Pros:* Closes local cross-origin/malware CSRF and port-squatting completely while keeping `--open` and IDE extension zero-friction.
     - *Cons:* Manually opened `http://127.0.0.1:8767` browser tabs (without `--open`) require pasting the terminal token once per session.
   - **Alternative (`Option B`): Require Auth Only on `--host 0.0.0.0` and Mutating Routes (`127.0.0.1` Read GETs Exempt)**
     - *Pros:* Manual `http://127.0.0.1:8767` browser tabs open without entering a token.
     - *Cons:* Leaves local session transcripts, env leakage, and workspace files readable by any local process or localhost edge case.

4. **Decision 4 — Untrusted Workspace Restrictions & Portable Launcher Policy (`SEC-07`, `SEC-09`)**
   - **Recommended (`Option A`): Full VS Code Workspace Trust (`untrustedWorkspaces: limited`) + Remove `cwd/node_modules/.bin` Launcher Precedence** (`application`-scoped `host`/`externalUrl`, no `cmd.exe`, pin `@jakehesson/agent-studio`).
     - *Pros:* Eliminates untrusted-repo RCE on folder open (`settings.json` / `node_modules/.bin`) with zero impact on global/extension installs.
     - *Cons:* Repos relying solely on workspace-local `node_modules/.bin/agent-studio` must use the extension shim or global `@jakehesson/agent-studio`; untrusted folders require Trust approval first.
   - **Alternative (`Option B`): Keep `cwd/node_modules/.bin` Behind Opt-In Env Var (`AGENT_STUDIO_ALLOW_LOCAL_BIN=1`)**
     - *Pros:* Allows opt-in workspace-local CLI resolution when explicitly configured.
     - *Cons:* Weakens defense-in-depth if `AGENT_STUDIO_ALLOW_LOCAL_BIN=1` is exported globally.

---

## 6. Phase 2 Implementation & Verification Blueprint

The three implementation items own **strictly disjoint file sets** (zero overlapping source or test files) and communicate strictly via the wire/storage contracts defined in Sections 3–4. Recommended merge order if sequential: `S1-127` -> (`S1-128` || `S1-129`), though all three compile and pass their module typechecks independently.

### `S1-127` — Backend, Telemetry, Context Pool, Board & MCP Hardening

- **Exclusive Owned Files:**
  - `src/server/runtime-token.ts` *(new shared runtime token file, HMAC health proof & verification helper)*
  - `src/server/http-server.ts`, `src/server/mockups.ts`, `src/server/mockup-chat.ts`, `src/server/feedback.ts`, `src/server/index.ts`
  - `src/cli/commands/serve.ts`
  - `src/telemetry/redact.ts` *(new shared secret redactor)*, `src/telemetry/body-store.ts`, `src/telemetry/index.ts`, `src/telemetry/insights.ts`, `src/telemetry/push-bus.ts`, `src/telemetry/adapters/{antigravity,claude-code,copilot-vscode}.ts`
  - `src/schema/{context-pool,team}.ts`
  - `src/context-pool/{engine,freshness,pack,store}.ts`
  - `src/board/{engine,registry}.ts`
  - `src/mcp/server.ts`
  - Backend tests: `tests/unit/{board-lock-and-gate,chat-and-prompts,context-pool,event-body,feedback,mcp-stdio,mockup-activity,mockup-chat,schema,server,telemetry,usage-boundary,usage-breakdown,usage-insights,usage-report,usage-snapshot}.test.ts` (plus new `tests/unit/security-backend.test.ts`).
- **Key Acceptance Criteria:**
  1. Unauthenticated API/SSE requests fail `401` (`GET /api/health` unauthenticated omits counts/prompts); `OPTIONS`/responses never emit `ACAO: *`; `X-Studio-Challenge` produces valid HMAC proof.
  2. `/api/mockup-p/<capToken>/<id>` enforces `CSP: sandbox allow-scripts; connect-src 'none'; form-action 'none'`, injects the `as-mockup-bridge` helper, refuses symlinks & non-asset extensions, and `GET /api/mockups/chat` no longer mutates on GET.
  3. `reconstructVSCodeDeltaJsonl` blocks `__proto__`/`constructor`/`prototype`; `antigravity.ts` `activeBlockRe` executes in `O(n)` with no backtracking; `EventBodyStore` and all adapters redact secrets; `lstat` + byte caps hold across adapters, pool, and mockups.
  4. `CONTEXT_POOL_SECRET_RULES` catches DB URIs, AWS secret keys, JWTs, `.env` secrets, PGP blocks, and scans metadata + `files[]`; `packMarkdown` and MCP `retrospectives`/`ask_human`/`CHAT.jsonl` wrap untrusted strings in `<untrusted_workspace_data>`.
  5. `app_*` mutating tools fail without valid `resources/read` session `_appToken`; `MCP_RESOURCES` sets `_meta.ui.csp`; `board report`, `boardPath`, `mockupsDirs`, `registerProject`, and `isProtectedWorkspaceRoot` enforce containment.

### `S1-128` — Frontend Web Studio, Mockup Bridge & MCP App XSS Hardening

- **Exclusive Owned Files:**
  - `web/src/utils/hostBridge.ts` *(new exact-origin parent `postMessage` helper)*
  - `web/src/api.ts`, `web/src/app.ts`, `web/src/main.ts`, `web/src/mcp-app-entry.ts`, `web/src/types.ts`
  - `web/src/views/{Doctor,Mockups}.ts`, `web/src/utils/mockupInspector.ts`
  - `web/src/components/{ActivityFeed,BehindResponseDrawer,CommReaderModal,IdeUsageGuides,UninstallDialog,WorkspaceOnboardingCard}.ts`
  - `web/src/styles/views.css` *(Unlock Studio token modal styling)*
  - Frontend tests: `tests/unit/{doctor-gitignore-ui,konami,panel-resizer,web-chat-prompts,web-execution-steps,web-mockup-chat,web-sms-stream,web-usage-dashboard,web-working-drafts}.test.ts` (plus new `tests/unit/security-web.test.ts`).
- **Key Acceptance Criteria:**
  1. Web Studio strips `/#token=` via `history.replaceState` into `sessionStorage`, receives `agentStudio:authToken` via `postMessage` in `embed=1`, renders responsive **Unlock Studio** modal when unauthenticated (tested at Fold Cover `390px`, Fold Open `780px`, Desktop), and sends `Authorization: Bearer` on all `fetch` + `StudioStreamClient` SSE requests.
  2. `Mockups.ts` removes `allow-same-origin` (`sandbox="allow-scripts"`), validates `active.url`, and routes Pin Mode + scroll persistence + `400ms` reload preservation cleanly through the `postMessage` bridge in `mockupInspector.ts`.
  3. Zero wildcard `parent.postMessage(..., "*")` outside `@modelcontextprotocol/ext-apps` SEP-1865 `PostMessageTransport`; `mcp-app-entry.ts` attaches `_appToken` from `<meta name="as-app-token">` in `api.ts`; `mcp-app-entry.ts:115` and `Doctor.ts:1185` escape HTML; `IdeUsageGuides.ts` references `@jakehesson/agent-studio`.

### `S1-129` — Extension, Compiler, Portable Launcher, Hook & Docs Hardening

- **Exclusive Owned Files:**
  - `extension/package.json`, `extension/src/{cliShim,extension,fileLinkBridge,serverManager,webviewProvider}.ts`
  - `src/compiler/{gitignore,launcher,merge,shared,uninstall}.ts`
  - `src/templates/manifest.ts`
  - `src/cli/commands/{hook-emit,init}.ts`
  - `antigravity-plugin/**` *(verify/pin docs & manifest)*
  - `SECURITY.md`, `docs/guides/ANTIGRAVITY.md`
  - Extension/Compiler/Hook tests: `tests/unit/{antigravity-plugin,compiler,compiler-context-pool,contract-parity,doctor-gitignore,extension,extension-ask-human,extension-ask-human-mockup,templates-retrospective,uninstall-pathway,upgrade,workspace-status-and-guard}.test.ts` (plus new `tests/unit/security-extension-launcher.test.ts`).
- **Key Acceptance Criteria:**
  1. `extension/package.json` declares `untrustedWorkspaces: "limited"` and `"scope": "application"` on `host`/`externalUrl`; `ServerManager` validates `externalUrl`, checks HMAC health proof using `server-<port>.json`, filters sensitive env vars on spawn, and skips auto-start in untrusted workspaces.
  2. `webviewProvider.ts` uses `crypto.randomBytes` nonces, narrows `frame-src` to `expectedOrigin`, handshakes auth token over `postMessage`, allowlists `StudioSidebarProvider` commands, and confirms `force: true` `initWorkspace`. `fileLinkBridge.ts` checks `realpathSync`.
  3. `launcher.ts` & `cliShim.ts` remove `cwd/node_modules/.bin`, `cmd.exe`, and bare `node`; `shared.ts` / `merge.ts` escape `<!-- agent-studio:* -->` delimiters; `init`/`gitignore`/`uninstall`/`manifest` enforce containment & `lstat`.
  4. `hook-emit.ts` validates `AGENT_STUDIO_PORT`, loads `server-<port>.json` synchronously (`< 1ms`) with Bearer header (`150ms` timeout + `.jsonl` fail-open), denies `app_*` MCP tool invocations in `PreToolUse`, and tightens shell-write/symlink/cwd heuristics.
  5. `SECURITY.md`, `docs/guides/ANTIGRAVITY.md`, and `npx agent-studio sync --check` reflect `@jakehesson/agent-studio` and accurate launcher specs.

### Verification Checkpoints (`CP0`, `CP1`, `CP2`)

- **CP0:** `npm run check && npm --prefix extension run check && npm test`
- **CP1:** `npm --prefix web run check && npm --prefix web run build`
- **CP2:** `node dist/cli/index.js sync --check` + `node antigravity-plugin/scripts/build-plugin.mjs` + targeted security unit tests (`security-backend.test.ts`, `security-web.test.ts`, `security-extension-launcher.test.ts`).
