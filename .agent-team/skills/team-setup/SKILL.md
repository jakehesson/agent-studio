---
name: team-setup
description: Onboard or upgrade any brownfield, greenfield, or multi-tool pipeline repository for IDE-agnostic multi-agent orchestration (Antigravity, Claude Code, GitHub Copilot / VS Code) using agent-studio.
---

# Agent Studio Team Setup Skill

## Purpose
Guides the `team-setup` AI agent (or human developer) through safe, deterministic multi-IDE onboarding for brownfield codebases, greenfield projects, and domain-specific multi-tool pipelines (3D/photogrammetry, IoT, media, data/ML).

## Golden Rules
1. **Canonical Source:** Edit ONLY `.agent-team/team.yaml`, `.agent-team/model-index.json`, `.agent-team/agents/*.md`, and `.agent-team/skills/*/SKILL.md`.
2. **Never Hand-Edit Compiled Outputs:** Always run `agent-studio sync` to regenerate IDE adapters cleanly.
3. **Preserve Existing Work:** `init` never clobbers an existing `pipeline/board.json`, and `sync` uses managed Markdown blocks and key-scoped JSON merges.
4. **Verify Health:** Finish every setup or config change with `agent-studio doctor` and `agent-studio sync --check`.

## Onboarding Mode, Tool/Modality Audit & Architecture Research
1. **Select Mode (Step 1b):**
   - **Brownfield (5+ source files):** Survey entry points, module boundaries, state stores, concurrency/locking primitives, and trust boundaries (delegate 5+ file surveys to a read-only `research` subagent); classify topology, lockstep rules, forbidden imports, and failure modes.
   - **Greenfield (empty or < 5 source files):** Skip the codebase survey and collect target architecture, inputs, outputs, invariants, and domain stack directly during the `ask_human` interview.
2. **Audit External Tooling, Runtime & Modalities (Step 1d):** Before proposing a roster, inventory non-standard CLIs (e.g., Blender, FFmpeg, Meshroom/COLMAP), cloud REST APIs, MCP servers, local hardware constraints (e.g., GPU/VRAM), and required model modalities (multimodal vision QA vs. code generation vs. orchestration). Bind every specialist to explicit, verifiable tools.
3. **Equip `code-reviewer` (Step 4b):** Populate `.agent-team/skills/architecture-review/SKILL.md` (clearing the `PENDING DEEP RESEARCH` / `<!-- architecture-research: pending -->` marker) and customize `.agent-team/agents/code-reviewer.md` with repo-specific review checks before running `agent-studio sync`.
4. **Brownfield Upgrades:** When upgrading an existing repo without `--force`, add `code-reviewer` to `team.yaml` (`roster` + `orchestrator.handoffs`) and `model-index.json`, ensure `skills/code-review` and `skills/architecture-review` exist, and run `agent-studio sync`.

## Evidence-Gated Role Sizing, Contracts & Domain QA Gates
1. **Prune & Staff by Evidence:** Start from the core control plane (`orchestrator`, `code-reviewer`, `qa-validator`). Add specialists only for a distinct **tool boundary**, **model modality**, or **verification boundary**. Prune irrelevant default web roles (`ux-designer`, `frontend-engineer`, `backend-engineer`) and replace them with domain-native specialists.
2. **Multimodal Routing:** Flag any specialist requiring vision/multimodal inspection in `.agent-team/model-index.json` and per-role `modelTier` / role overrides so it never falls back to a text-only tier.
3. **Domain QA Checkpoints:** Extend `workflow.checkpoints` (`CP0`, `CP1`, etc.) beyond unit tests/linters to enforce domain and physical-world thresholds (e.g., metric scale tolerance, asset file-size caps, scene-graph-to-YAML entity parity).
4. **Specialist Handoff Contracts & HITL Playbooks (Step 4c):** Every specialist prompt in `.agent-team/agents/*.md` must define:
   - **Inputs & Outputs:** Exact filenames, formats, schemas, and units/coordinate systems.
   - **Tool Bindings:** Authorized CLIs, cloud APIs, and MCP servers.
   - **When Blocked / Fallbacks:** Concrete fallbacks and explicit `ask_human` pause conditions instead of fabricating geometry, measurements, or missing data.
5. **Shared Pipeline Contracts:** For multi-artifact pipelines, author `.agent-team/skills/pipeline-contracts/SKILL.md`, register `"skills/pipeline-contracts"` in `.agent-team/team.yaml`, and reference it from `orchestrator` and `qa-validator`.

## Quick Commands
> **CLI Fallback:** If `agent-studio` is not yet on `PATH`, the VS Code/Antigravity extension auto-shims it into `~/.agent-studio/bin` (or run `node ~/.agent-studio/bin/studio-cli.mjs ...`).
- Global bootstrap (`team-setup` in all IDEs): `agent-studio init --global`
- Project bootstrap: `agent-studio init --ides antigravity,claude-code,copilot-vscode --non-interactive`
- Safely upgrade stock templates & configs: `agent-studio upgrade`
- Inspect/update model routing: `agent-studio models show` / `agent-studio models set-policy prefer-fallback --sync`
- Recompile after `.agent-team/` edits: `agent-studio sync`
- CI / QA drift check: `agent-studio sync --check`
- Diagnostics: `agent-studio doctor`
- Launch Web Studio: `agent-studio serve --open`
