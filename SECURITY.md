# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 0.42.x  | :white_check_mark: |
| 0.41.x  | :white_check_mark: |
| 0.40.x  | :white_check_mark: |
| 0.39.x  | :white_check_mark: |
| 0.38.x  | :white_check_mark: |
| 0.37.x  | :white_check_mark: |
| 0.36.x  | :white_check_mark: |
| 0.35.x  | :white_check_mark: |
| 0.34.x  | :white_check_mark: |
| 0.33.x  | :white_check_mark: |
| 0.32.x  | :white_check_mark: |
| 0.31.x  | :white_check_mark: |
| 0.30.x  | :white_check_mark: |
| 0.29.x  | :white_check_mark: |
| 0.28.x  | :white_check_mark: |
| 0.27.x  | :white_check_mark: |
| 0.26.x  | :white_check_mark: |
| 0.25.x  | :white_check_mark: |
| 0.24.x  | :white_check_mark: |
| 0.23.x  | :white_check_mark: |
| 0.22.x  | :white_check_mark: |
| 0.21.x  | :white_check_mark: |
| 0.20.x  | :white_check_mark: |
| 0.19.x  | :white_check_mark: |
| 0.18.x  | :white_check_mark: |
| 0.17.x  | :white_check_mark: |
| 0.16.x  | :white_check_mark: |
| 0.15.x  | :white_check_mark: |
| 0.14.x  | :white_check_mark: |
| 0.13.x  | :white_check_mark: |
| 0.12.x  | :white_check_mark: |
| 0.11.x  | :white_check_mark: |
| 0.10.x  | :white_check_mark: |
| 0.9.x   | :white_check_mark: |
| 0.8.x   | :white_check_mark: |
| < 0.8.0 | :x:                |

## Data & Privacy Model

Agent Studio runs **100% locally** on your machine (or over an explicitly configured private tunnel/LAN):
- Session transcripts, hooks, Shared Worker Context Pool state, and Agile Board state (`pipeline/board.json`, `pipeline/context-pool.json`, `~/.agent-studio/`) are read and stored locally and are **never** transmitted to external servers.
- Compiled IDE MCP configurations (`.mcp.json`, `.vscode/mcp.json`, `.agents/plugins/*/mcp_config.json`) invoke `@jakehesson/agent-studio` over local stdio using the hardened portable launcher (`~/.agent-studio/bin/studio-cli.mjs` or trusted `PATH` companion JS/binary without `cwd/node_modules/.bin` or `cmd.exe`), or the bundled native Antigravity plugin binary (`${PLUGIN_ROOT}/bin/agent-studio-mcp.mjs`).
- When exposing `agent-studio serve` over a LAN or private overlay network (such as Tailscale), bind to `127.0.0.1` unless remote access over an authenticated tunnel is intentionally configured.

## Hardened Security Architecture (v0.29+)

Agent Studio enforces defense-in-depth across five trust boundaries:

1. **HTTP/SSE Authentication & Anti-CSRF (`:8767`)**
   - Every `/api/*` endpoint (including `GET /api/stream`, `POST /api/ingest`, `/api/workspace/*`, `/api/doctor/*`, `/api/mockups/*`, and `/api/feedback/*`) requires `Authorization: Bearer <token>` verified via `crypto.timingSafeEqual` (`401` otherwise). Unauthenticated `GET /api/health` returns only minimal liveness metadata (`{ ok, service, version, authRequired }`).
   - On startup, the daemon generates a 256-bit CSPRNG token and writes `~/.agent-studio/run/server-<port>.json` atomically with `0600` permissions (and Windows `icacls` user-only ACLs), refusing symlinks. Local clients (`ServerManager`, `hook-emit`) verify daemon identity via an HMAC-SHA256 `X-Studio-Challenge` health proof to block port-squatting.
   - Wildcard `Access-Control-Allow-Origin: *` is eliminated from API/SSE routes; strict `Host`, `Origin`, `Sec-Fetch-Site`, `Content-Security-Policy` (`frame-ancestors 'self' vscode-webview:`), `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` headers are enforced on all Studio responses.
   - Browser sessions (`serve --open`) bootstrap via `#token=` fragment into tab-scoped `sessionStorage` and immediately strip the fragment; embedded extension panels receive the token from the trusted extension host via exact-origin `postMessage` (zero cookies).

2. **Isolated Mockup Sandbox (`sandbox="allow-scripts"`)**
   - Workspace mockup previews are served under short-lived HMAC capability URLs (`/api/mockup-p/<capToken>/<id>`) with `Content-Security-Policy: sandbox allow-scripts; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'` and `<iframe sandbox="allow-scripts">` (never `allow-same-origin`).
   - Interactive element pinning and scroll persistence operate across an exact-origin `postMessage` bridge (`as-mockup-bridge`), while static asset serving enforces `lstat` symlink refusal, `10 MiB` caps, and a safe asset extension allowlist (blocking `FEEDBACK.md`, `CHAT.jsonl`, `.md`, `.yaml`, `.env*`).

3. **VS Code / Antigravity Extension & Workspace Trust**
   - `extension/package.json` declares `untrustedWorkspaces: "limited"` and `"scope": "application"` on `agentStudio.host` and `agentStudio.externalUrl`, preventing cloned `.vscode/settings.json` files from redirecting traffic or opening `0.0.0.0` listeners in untrusted folders.
   - Server spawns use a minimal explicit environment allowlist (withholding `GITHUB_TOKEN`, `GH_TOKEN`, and cloud/LLM API keys unless explicitly opted in), CSPRNG `crypto.randomBytes` webview nonces, pinned `frame-src`, exact-origin `postMessage`, sidebar command allowlisting, and `fs.realpathSync` file-link containment.

4. **Portable Launcher, Containment & Telemetry/Pool Hygiene**
   - `src/compiler/launcher.ts` and `extension/src/cliShim.ts` remove `cwd/node_modules/.bin` precedence, reject relative or CWD-contained `AGENT_STUDIO_HOME`, never invoke `cmd.exe /d /s /c` or bare `node` in `.cmd` shims, and pin installation diagnostics to `@jakehesson/agent-studio`.
   - Workspace paths (`isProtectedWorkspaceRoot`, `assertContainedPath`, `workflow.boardPath`, `project.mockupsDirs`, `board report`, `init`, `uninstall`, `gitignore`) enforce symlink refusal and root containment; `global-install` / `antigravity-plugin` refuse symlinked destinations.
   - Telemetry adapters, `EventBodyStore`, and `CONTEXT_POOL_SECRET_RULES` redact credentials/tokens/DB URIs/JWTs/PEM blocks, reject `__proto__`/`constructor`/`prototype` prototype-pollution keys (including `merge.ts` config merges and VS Code delta JSONL reconstruction), use `O(n)` ReDoS-safe parsing, and bound file/body/SSE stream sizes.

5. **Prompt-Injection Framing, SEP-1865 MCP App & Cooperative `PreToolUse` Guardrail**
   - Workspace-sourced text returned to LLM agents (Context Pool `packMarkdown`, retrospectives, `CHAT.jsonl`/`FEEDBACK.md`, `ask_human`) is wrapped in `<untrusted_workspace_data>` framing with closing-tag escaping, and `renderSharedTeamRules` neutralizes `<!-- agent-studio:begin/end -->` delimiter and newline injections from `team.yaml`.
   - The SEP-1865 MCP App (`ui://agent-studio/app.html`) enforces `_meta.ui.csp` (`connectDomains: []`, `resourceDomains: []`, `frameDomains: []`) and per-session CSPRNG `_appToken` validation on mutating `app_*` tools.
   - `agent-studio hook-emit` (`PreToolUse`) blocks agent calls to `app_*` MCP tools and tightens shell-write/symlink/subdirectory-CWD detection for `pipeline/board.json` and `pipeline/context-pool.json`. Note that `PreToolUse` is a **cooperative workflow guardrail** for well-behaved IDE agents, not an OS-level security sandbox.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately via GitHub Security Advisories:
- **GitHub Security Advisories:** https://github.com/jakehesson/agent-studio/security/advisories/new

Please include:
- A clear description of the vulnerability and potential impact
- Steps to reproduce or a minimal proof of concept
- Affected version(s) and host OS / IDE environment

You can expect an acknowledgment within 72 hours and coordinated disclosure once a fix is ready.
