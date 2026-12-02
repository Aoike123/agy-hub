<p align="center">
  <img src="../assets/logo.svg" width="84" height="84" alt="Agy Hub Logo">
</p>

<h1 align="center">Agy Hub</h1>

<p align="center">
  <strong>100% Pure TypeScript · Zero Runtime Dependencies · Dual-Engine Subagent Hub for Antigravity 2.0</strong>
</p>

<p align="center">
  <a href="../README.md">中文文档</a> ·
  <a href="https://github.com/Aoike123/agy-hub/releases">Releases</a>
</p>

---

## Overview

**Agy Hub (`agy-hub`)** keeps Antigravity's main model traffic completely native while orchestrating specialized subagent runs across **Codex CLI** and **Minimal Headless DSH CLI** through any OpenAI-compatible, Anthropic-compatible, or native OAuth gateway.

- **Pure TypeScript / Node >= 20 ESM**: Zero Python, zero `uv`, zero runtime `dependencies`.
- **Zero-Waste Antigravity Orchestration**:
  - `node bin/run-node.cjs dist/cli.mjs wait <run_id>` process-exit native wakeup (zero polling waste), or `invoke_subagent(TypeName="self", Model="flash_lite")`.
  - Concise compiled `rules/AGENTS.md` routing table & `response_mode="summary"` (`<= 1500` chars).
  - **Sidecar Direct Composer**: Dispatch CLI tasks straight from the dashboard with zero Antigravity token usage.
- **Responsibility Matrix (`Roles` Tab)**:
  - Custom rules CRUD, priority ordering, 4 presets (`balanced`, `max-offload`, `conservative`, `dual-engine`), per-rule owner/backend/gateway/model/sandbox/reasoning/strict_guard binding, instant `AGENTS.md` compilation, and Path Guard glob sync.
- **Universal Gateways & Isolated Homes**:
  - Supports `native-oauth`, `openai-responses`, `openai-completions`, and `anthropic-messages` with `0o600` `secrets.json`, isolated per-gateway `HOME`, and automatic secret redaction.
- **Dual CLI Engines & Upstream Direct Sync (No Backup)**:
  - Lightweight plugin ZIP (no bundled CLIs); detects upstream GitHub releases & npm `dist-tags` (respecting custom registries) for both `@openai/codex` and Minimal DSH (`@deepseek-ai/dsh` + `@deepseek-ai/dsh-headless` installed with `--omit=optional`, headless only).

## Quick Install

- **Windows (PowerShell)**: `irm https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.ps1 | iex`
- **macOS / Linux**: `curl -fsSL https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.sh | bash`

Automatically migrates data from legacy `~/.gemini/antigravity/plugin_data/agy-codex` -> `agy-hub` cleanly.

## License

[MIT License](../LICENSE) — Copyright (c) 2026 Aoike123
