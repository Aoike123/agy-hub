<p align="center">
  <img src="../assets/logo.svg" width="84" height="84" alt="Agy Hub Logo">
</p>

<h1 align="center">Agy Hub</h1>

<p align="center">
  <strong>Keep Antigravity focused on your UI and workflow while smoothly delegating hard bugs, parallel modules, and code reviews to Codex and DeepSeek-compatible engines</strong>
</p>

<p align="center">
  <a href="../README.md">中文文档</a> ·
  <a href="WORKFLOWS.md">Workflows & Tips</a> ·
  <a href="../CHANGELOG.md">Changelog</a> ·
  <a href="REFERENCE.md">Advanced & Developer Reference</a> ·
  <a href="https://github.com/Aoike123/agy-hub/releases">Releases</a>
</p>

---

## What It Solves for You

When working in Antigravity 2.0, keeping every heavy task inside a single main chat burns quota quickly:

- **Spend every quota where it shines**: Antigravity stays completely native for daily conversation, UI craft, and live browser checks, while complex backend debugging, concurrency issues, deep repo audits, and second-opinion reviews route naturally along your chosen rules.
- **True multi-engine concurrency**: Run **OpenAI Codex** and **DSH** (DeepSeek, Claude, or any OpenAI-compatible provider) side by side with zero single-channel queueing.
- **Direct sidebar dispatch (zero main-model tokens)**: Message Codex or DSH straight from the sidebar composer whenever you want quick isolated help without spending your main Antigravity quota.
- **Live Codex quota tracker & safeguard**: Watch your 5-hour and weekly Codex limits, reset countdowns, and cycle trends at a glance—complete with automatic wake-on-reset and protective pause when your weekly limit fills up.

---

## How It Works at a Glance

```mermaid
flowchart LR
  User["You in Antigravity (Normal chat · /plan · /swarm · /teamwork)"]
  Sidecar["Agy Hub Sidebar Composer (Zero main-model tokens)"]
  Hub["Agy Hub Smart Router (Follows your active scheme)"]
  Codex["OpenAI Codex (Hard bugs · Concurrency · Code reviews)"]
  DSH["DSH Provider Pool (DeepSeek · Claude · Compatible APIs)"]

  User -->|"Heavy logic · Read-only audit · Parallel work"| Hub
  Sidecar -->|"Standalone task or quick follow-up"| Hub
  Hub -->|"Isolated execution"| Codex
  Hub -->|"Concurrent per provider"| DSH
```

---

## 1-Minute Install

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.sh | bash
```

> **Good to know**:
> - Only requires `Node.js >= 20` on your machine (no Python or extra runtime setup needed).
> - Existing `agy-codex` users keep their history and quota records automatically via one-time migration.
> - You can install or update Codex and DSH with a single click directly inside the Agy Hub sidebar.

---

## Quick Start in 3 Steps

1. **Connect your engines**: Open **Agy Hub -> Engines** in the Antigravity sidebar to install Codex (sign in directly or import your existing host login) and/or add your third-party API providers under DSH.
2. **Choose a scheme**: Open **Config**, pick one of the 3 built-in schemes (default: `Focused Strike`), and your routing rules and priority-order fallback chains compile automatically.
3. **Start building**: Ask normally or use `/plan`, `/swarm`, and `/teamwork` as usual—or dispatch standalone tasks directly from the bottom composer in the **Sessions** tab.

---

## Four Sidebar Tabs at a Glance

| Tab | What You Can Do |
| :--- | :--- |
| **Sessions** | Send tasks straight to Codex or DSH bound to your current workspace with image paste/drag/upload (up to 8 images); expand tool folds to inspect inline read/generated image thumbnails & Markdown images with global lightbox preview; get automatic writable-mode managed browser live view & takeover, an elevated dock directly above the composer input grouping default-collapsed concurrent async subagents right above the aligned changed-files diff row, and interactive approval cards when needed; inspect and restore any file individually. |
| **Engines** | Install, update, or remove Codex and DSH; sign in, switch accounts, or import host login for Codex; configure and test multiple DSH API providers concurrently (with DeepSeek Official Search & dynamic vision capability detection). |
| **Config** | Switch between 3 built-in schemes or save custom schemes with priority-order auto-fallback chains; shift burn priority and fallback order; tune idle timeout and directory edit guards. |
| **Stats** | Monitor Codex 5-hour and weekly limits, cycle reset cards, activity heatmaps, and **Auto-wake on reset**; track dispatch latency, success rate, and usage across engines and providers. |

---

## Built-in Schemes Cheat Sheet

| Scheme | Who Owns What | Best For |
| :--- | :--- | :--- |
| **Focused Strike** (Default) | Main writes most code; Codex handles hard bugs & final reviews (with Kimi/M4 fallback); DSH handles repo scans | Daily development and continuous solo iteration with strong second opinions. |
| **Parallel Pipeline** | Main defines contracts & merges; Codex handles core & reviews; DSH runs routine, longform & repo scans; Chinese docs/copy go to GLM-5.3-Flash (falls back to step-5 / Kimi) | Multi-module delivery where concurrent streams run in parallel. |
| **Coordinator Lite** | Main handles decisions, visual direction & verification; engines handle coding, hard fixes & scans; Chinese docs/copy go to GLM-5.3-Flash (falls back to step-5 / Kimi) | Long sessions, large repos, or saving main assistant quota. |

Hard-fix and review groups support priority-order auto-fallback: if an engine is disabled or Codex quota is exhausted, the next enabled candidate in the group automatically steps in.

---

## Everyday FAQ

<details>
<summary><strong>1. Will installing Agy Hub hijack or slow down my normal Antigravity chats?</strong></summary>

No. Normal UI work, quick edits, and everyday questions stay 100% native in Antigravity. Agy Hub only steps in when a task matches a rule you enabled or when you message Codex/DSH from the sidebar.

</details>

<details>
<summary><strong>2. Are my API keys and Codex accounts kept private and isolated?</strong></summary>

Yes. API keys are stored separately with strict local permissions and automatically redacted from logs. Each engine and provider gateway runs in its own isolated home directory, and switching Codex accounts cleanly isolates cycle tracking.

</details>

<details>
<summary><strong>3. Will upgrading from <code>agy-codex</code> erase my previous history?</strong></summary>

No. Agy Hub automatically migrates your past runs and cycle snapshots from `agy-codex` on setup and first launch.

</details>

<details>
<summary><strong>4. Will long code reviews or large refactors time out midway?</strong></summary>

The timeout tracks idle silence (no streaming output or progress), not total wall time—so active thinking keeps the task alive. For unusually quiet long tasks, you can raise the timeout or disable it in **Config**.

</details>

---

## Further Reading & License

- **Workflows & Tips**: See [WORKFLOWS.md](WORKFLOWS.md) for practical guidance on choosing schemes, pairing with `/plan`, `/swarm`, and `/teamwork`, and natural prompting tips.
- **Release History**: See [CHANGELOG.md](../CHANGELOG.md) for everything shipped across releases.
- **Advanced & Developer Reference**: See [REFERENCE.md](REFERENCE.md) for full MCP tool schemas, CLI subcommands, environment variables, and local build commands.
- **License**: [MIT License](../LICENSE) — Copyright (c) 2026 Aoike123
