---
name: agy-hub
description: >-
  Multi-engine subagent orchestration hub: dispatch Codex and Minimal DSH workers
  concurrently in isolated worktrees, steer or resume via send, coordinate via board,
  and run zero-poll wave waits via agy-hub MCP.
---

# Agy Hub — Concurrent Multi-Engine Orchestration Guide

`agy-hub` keeps `Codex` and `DSH` (along with enabled provider gateways) concurrently ready in isolated plugin homes under a managed Node 24 runtime (minimum host requirement: Node.js >= 20). Dispatch tasks directly via **`responsibility_id`** or **`backend` + `model`** while the Responsibility Matrix, worktree isolation, and path guards enforce scope boundaries.

## Tools & CLI Reference

| Tool / Command | Purpose | Key Notes |
| :--- | :--- | :--- |
| `dispatch` | Dispatch a single task or parallel wave (`tasks=[...]`) | Auto-isolates concurrent writes in Git worktrees; `cd` and `conversation_id` auto-inject when omitted. Pass `from: ["worker"]` to attach upstream diffs for review. Returns a single aggregate `wait_command`. |
| `wait_command` (`cli.mjs wait --wave <wave_id> --receipt`) | Register one background wave wait | Run once in the host shell; exits on completion with a structured JSON `--receipt` (`changed_files`, scope check, output paths). |
| `send` | Steer mid-run or resume a finished worker | Target by worker `name` and `message` to adjust direction or request follow-up rework in the same session context. |
| `board` | Inspect, coordinate, and land wave outputs | Actions: `status`, `read`, `post`, `stop`, `merge` (apply isolated worktree diff cleanly to main repo), `discard` (remove worktree). |
| `doctor` / `stats` | Diagnostics and usage analytics | `doctor` checks `models_catalog`, gateways, `quota_guard`, and MCP/plugin version parity; `stats` queries counts and recent failures. |
| `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs result <run_id>` | Export full final output on demand | Prints the complete `.final.md` file (also readable directly via `final_output_path`). |

## Quick Routing Table

| Scenario | Preferred Parameters & Flow | Reference |
| :--- | :--- | :--- |
| Dynamic role routing / diagnostics / stats | Pass `responsibility_id`; run `doctor` for model discovery or troubleshooting | Read `references/delegate.md` |
| OpenAI / Anthropic-compatible third-party models | Pass `backend="dsh"` (omit `model` for default, or pick from `doctor`) | Read `references/dsh.md` |
| Codex native OAuth, deep debugging, or audit | Pass `backend="codex"` and target `model` | Read `references/codex.md` |
| Parallel waves, worktrees, steering & board merges | Batch via `dispatch(tasks=[...])`, coordinate via `send` / `board`, and review via `from` | Read `references/teamwork.md` |

## Core Dispatch & Recovery Discipline

1. **Role routing & natural-language tasks**: Follow the active mode in `rules/AGENTS.md` (and any `[Agy Hub Scope Override]`). Pass `responsibility_id` to inherit configured engine, model, effort, sandbox, `verify_mode`, and `workspace` defaults, or honor explicit user `backend`/`model` overrides. Write task instructions directly in the conversation's language (no forced English translation), specifying goal, allowed paths, and an explicit local `verify` command or `verify="none"` (default `verification_policy="minimal"` avoids unsolicited defensive unit tests unless requested or on `risk_test` roles; nesting depth is capped by `max_nesting_depth`).
2. **Batch dispatch & zero-poll waiting**: Call `dispatch` (or `dispatch(tasks=[...])` for parallel units) and run the single returned `wait_command` once in background. Wait for its exit notification—never poll with timers or duplicate waits.
3. **Steering, board & merge**: Use `send(name, message)` to steer active workers or rework finished ones. Use `board` (`status`/`read`/`post`/`stop`) to inspect or coordinate, pass `from: ["worker"]` to forward diffs to downstream reviewers, and run `board(action="merge" | "discard")` before host-side integration checks.
4. **Failure handling**: On upstream policy declines for benign local tasks, clarify technical scope and narrow target files (at most 2 attempts); stop and report if still declined (read-only audits may fall back locally). On blocking errors (`stale_mcp`, quota pause, auth/config/backend failure), STOP and report to the user—never silently fall back to local edits without approval.
