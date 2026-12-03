<p align="center">
  <img src="../assets/logo.svg" width="84" height="84" alt="Agy Hub Logo">
</p>

<h1 align="center">Agy Hub</h1>

<p align="center">
  <strong>100% Pure TypeScript · Zero Runtime Dependencies · Concurrent Dual-Engine Subagent Hub for Antigravity 2.0</strong>
</p>

<p align="center">
  <a href="../README.md">中文文档</a> ·
  <a href="WORKFLOWS.md">Workflows & Role Guide</a> ·
  <a href="REFERENCE.md">CLI / MCP & Config Reference</a> ·
  <a href="../CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/Aoike123/agy-hub/releases">Releases</a>
</p>

---

## Overview

**Agy Hub (`agy-hub`)** keeps Antigravity's main model, UI interactions, and browser workflows completely native. Whenever work calls for deep root-cause debugging, concurrency race analysis, cross-module backend engineering, or read-only full-repo audits, the main assistant delegates cleanly along a configurable Responsibility Matrix to concurrent **Codex CLI** and **Minimal Headless DSH CLI** workers via MCP and zero-poll CLI primitives.

```mermaid
flowchart LR
  User["User · Antigravity Main (/plan · /swarm · /teamwork)"]
  Rules["rules/AGENTS.md Responsibility Matrix + skills/agy-hub + Path Guard"]
  MCP["agy-hub MCP Server & CLI (Node >= 20 · Zero Dependencies)"]
  UI["4-Tab Sidecar Dashboard (Sessions · Engines · Config · Stats)"]
  Codex["Codex CLI (OAuth · Host Import · Responses)"]
  DSH["Minimal Headless DSH CLI (OpenAI-Compatible · Anthropic · Responses)"]
  Store["Isolated Homes & State (0o600 secrets.json · History · Runs)"]

  User -->|"Route by role & task nature"| Rules
  Rules -->|"delegate_start / single wait_command"| MCP
  User -->|"Direct sidebar composer · Zero main tokens"| UI
  UI -->|"Shared runner & live progress"| MCP
  MCP -->|"Concurrent scheduling (no lock)"| Codex
  MCP -->|"Concurrent scheduling (per gateway)"| DSH
  MCP <-->|"JSONL + final.md + redaction"| Store
```

---

## Key Capabilities

### 1. Pure TypeScript & Host-Safe Process Execution
- **Zero external runtime dependencies**: 100% pure TypeScript targeting `Node >= 20` ESM — no Python, no `uv`, and zero runtime npm `dependencies`, packaged into a lightweight direct-install ZIP.
- **Standard Node resolution inside Electron hosts**: `bin/run-node.cjs` and `wait_command` automatically resolve a standard system `Node.js >= 20` binary even when invoked from an Electron process.
- **Windowless Windows execution**: Child CLI calls and Git review commands run cleanly without console window flashing across `read-only` and `workspace-write` sandboxes.

### 2. Concurrent Dual Engines & Universal Gateways
- **Codex CLI (`@openai/codex`)**: Runs in isolated home `homes/codex`, supporting native ChatGPT OAuth login, device code auth, one-click host session import, and `openai-responses` gateways.
- **Minimal Headless DSH CLI (`@deepseek-ai/dsh`)**: Installed with headless-only dependencies (excluding heavy `web` / `desktop` profiles) and mounts multiple providers simultaneously across `openai-completions`, `openai-responses`, and `anthropic-messages`.
- **Zero single-channel lock**: `Codex` and `DSH` gateways run concurrently in per-gateway `isolated_homes`, keeping secrets in `0o600` `secrets.json` with automatic log redaction.
- **Staged upgrades with rollback**: Engine installations and upgrades validate the staged binary version probe before switching atomically, preserving the working installation on failure.

### 3. Bilingual Four-Tab Sidecar Dashboard

| Tab | Highlights |
| :--- | :--- |
| **Sessions** | **Unified New-Session Composer**: Auto-binds to the active workspace so you can dispatch directly to Codex or DSH from the sidebar without spending main-assistant tokens; filters by conversation / project / all and source (`Auto Route`, `DSH`, `Codex`, `Multi-branch`); **follow-up composer** tracks active run reasoning effort unless locked; **Git File Review Drawer** previews diffs and restores files per change. |
| **Engines** | Toggle `Codex` and `DSH` independently, inspect upstream npm `dist-tags` & GitHub Releases, trigger atomic installs/upgrades/removals, manage isolated Codex auth (login / device / switch / import host login), and configure DSH multi-provider gateways with live health tests. |
| **Config** | **Scheme Switcher**: Ships with **4 built-in schemes** (`Dual-Frontier flagship`, `Parallel Pipeline balanced`, `Quota Offload budget`, `Main + DSH Assist main-dsh`) plus custom schemes; configures **burn priority** (`By Role`, `Antigravity`, `Codex`, `DSH`), **parameter priority** (`Config First`, `Rule First`, `Per-Chat First`), **idle output timeout** (`10–3600s` or `0` to disable), and optional **Path Guard** rules with live `rules/AGENTS.md` compilation. |
| **Stats** | **Codex Account Limits**: Tracks 5-hour and weekly quota windows, reset countdowns, reset cards, and **auto-wake on reset**; merges matching-account host `~/.codex/sessions` with `session_id` deduplication while isolating distinct accounts; visualizes cycle valuation heatmaps, token breakdowns, and automatically pauses Codex routing at cap until reset. |

### 4. Natural Antigravity Workflow Integration
- **`/plan` binding**: Annotate phases or waves matching external-engine roles with `delegate_start`, `responsibility_id`, `backend`, `cd`, and local checks before `Proceed` so execution naturally follows the same route, while small straightforward edits stay on the main assistant.
- **`/swarm` coexistence**: Keep `/swarm` as the primary collaboration board; coordinators or workers can dispatch heavy backend fixes or deep audits via `delegate_start` using the worker's isolated workspace as `cd`, while keeping UI and coordination on native workers.
- **`/teamwork` parallel worktrees**: Split non-overlapping modules by matrix with `source="teamwork"` and isolated Git worktree `cd` paths; workers run narrow local checks while the main assistant handles merging, full fast tests, and live checks.
- See [Workflows & Role Guide](WORKFLOWS.md) for templates, prompt patterns, and test boundaries.

### 5. Zero-Poll Orchestration & Neutral Recovery
- **Single background waiter**: Call `delegate_start`, execute the returned `wait_command` once in background, and await exit notification without polling via `schedule` or `manage_task`.
- **Complete output retrieval**: Receive compact JSON receipts on completion and read `final_output_path` (or `cli.mjs result <run_id>`) on demand; pass `SESSION_ID` to continue in context.
- **Bounded scope clarification**: When a benign local engineering task hits an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); pause and report if still declined (read-only audits may fall back locally).

---

## Quick Install

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.sh | bash
```

The installer deploys the pure-JS plugin to `~/.gemini/config/plugins/agy-hub`, performs idempotent one-time migration from legacy `agy-codex` installations when detected, and fetches managed CLIs on demand while respecting your configured npm registry.

---

## Quick Start in 3 Steps

1. **Ready Your Engines**: Open **Agy Hub -> Engines** in the Antigravity side pane, install **Codex** (sign in or import host login) and/or **DSH** (add third-party API providers and test connectivity).
2. **Pick a Scheme**: Switch to **Config**, pick one of the 4 built-in schemes (default: `Dual-Frontier`), optionally enable **Auto-wake on reset** or tune idle timeout, and let `rules/AGENTS.md` compile automatically.
3. **Collaborate**: Use `/plan`, `/swarm`, `/teamwork`, or normal chat in Antigravity—or dispatch standalone CLI runs straight from the **Sessions** composer.

---

## MCP Tools, CLI & Hook Summary

| Surface | Name / Subcommand | Purpose |
| :--- | :--- | :--- |
| **MCP Tools** | `delegate_start` / `delegate` / `delegate_wait` | Background start + `wait_command`, synchronous run, or shell-free blocking wait |
| **MCP Tools** | `delegate_doctor` / `delegate_stats` | Readiness, exposed `models_catalog`, gateways diagnostics, and invocation stats |
| **CLI** | `cli.mjs wait \| result \| worker \| migrate \| runtime \| doctor \| --version` | Zero-poll waiting, full `.final.md` output export, runtime installs/upgrades, and health JSON |
| **Hook** | `agy-hub-path-guard` | Optional pre-edit directory guard (`enabled: false` by default, synced from `strict_guard` rules) |

Full schemas, environment variables, data directory layout, and troubleshooting live in [CLI / MCP & Config Reference](REFERENCE.md).

---

## Development & Release Build

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run build:release
```

## License

[MIT License](../LICENSE) — Copyright (c) 2026 Aoike123
