---
name: agy-hub
description: >-
  Multi-engine subagent orchestration hub for Antigravity: schedule Codex and Minimal DSH
  concurrently by engine + model, enforce dynamic Responsibility Matrix rules, and run
  zero-poll background tasks via agy-hub MCP.
---

# Agy Hub — Concurrent Multi-Engine Orchestration Guide

`agy-hub` keeps `Codex` and `DSH` (along with enabled provider gateways) concurrently ready in isolated plugin homes under a managed Node 24 runtime (minimum host requirement: Node.js >= 20). The main assistant dispatches by **`responsibility_id`** or **`backend` + `model`** while the dynamic Responsibility Matrix and path guards enforce scope boundaries.

## Tools & CLI Reference

| Tool / Command | Purpose | Key Constraints |
| :--- | :--- | :--- |
| `delegate_start` | Start a background worker directly from main assistant | Requires uppercase `PROMPT` and absolute `cd` (pass `browser: true` for browser verification under `on_demand`). Save returned `run_id` and `wait_command`. |
| `wait_command` | Register a single background shell wait | Run verbatim in host shell once; exits with a short JSON receipt upon completion. |
| `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs result <run_id>` | Export full final response on demand | Works for both new and legacy runs; `final_output_path` can also be read directly. |
| `delegate` | Synchronous short-task execution | Same parameters as `delegate_start`; if a matched `responsibility_id` pins `model` or `reasoning_effort`, that rule takes precedence over caller overrides. |
| `delegate_wait` | Blocking MCP wait without a shell | Use only if no host shell is available and no waiter was started for the run. |
| `delegate_doctor` | **Inspect ready models & diagnose environment** | Check `models_catalog`, enabled gateways, `running_mcp_version`, and `disk_plugin_version`. |
| `delegate_stats` | Inspect run counts, engine/model/gateway stats, and failures | Supports filtering by `backend`, `gateway`, `source`, and `limit`. |

## Quick Routing Table

| Scenario | Preferred Parameters & Flow | Reference |
| :--- | :--- | :--- |
| Dynamic role routing / diagnostics / stats | Pass `responsibility_id`; run `delegate_doctor` for open-model discovery or troubleshooting | Read `references/delegate.md` |
| OpenAI / Anthropic-compatible third-party models | Pass `backend="dsh"` (omit `model` for default, or pick from `delegate_doctor`) | Read `references/dsh.md` |
| Codex native subscription, deep algorithms, or cross-review | Pass `backend="codex"` and target `model` | Read `references/codex.md` |
| `/plan`, `/swarm`, or `/teamwork` workflows | Annotate external-engine waves in plans; pass isolated workspace/worktree `cd` and `source="teamwork"` for parallel edits | Read `references/teamwork.md` |

## Core Dispatch & Recovery Discipline

1. **Role routing & parameter precedence**: Honor explicit user `backend`, `model`, and responsibility assignments, and use `responsibility_id` to inherit configured engine, model, effort, and sandbox defaults (a rule's pinned `model`/`reasoning_effort` overrides caller overrides; `conversation_id` is auto-injected by the `PreToolUse` hook when omitted). Follow the active mode in `rules/AGENTS.md` (and any `[Agy Hub Scope Override]` system injection).
2. **Direct dispatch & zero-poll waiting**: Call `delegate_start` once per unit, then run the returned `wait_command` once in background. Once `task_id` is returned, wait for the exit notification—avoid polling with `schedule`, `manage_task`, duplicate waits, or heartbeats. Use a relay subagent only if host constraints require it, returning solely `run_id`, `SESSION_ID`, and `final_output_path`.
3. **Concise English pointer prompts & local checks**: Write `PROMPT` in concise English using precise technical terms for the task scope (append `Reply in Chinese.` for Chinese conversations). Include only goal, contract invariants, allowed/forbidden paths, and **local verification commands** (affected tests + typecheck; leave full suites and E2E to the main assistant). Pass `SESSION_ID` for follow-ups.
4. **Failure handling**: If a benign local engineering task is declined by an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); stop and report if still declined (read-only audits may fall back locally to the main assistant). On any non-retryable or blocking MCP/engine failure (`stale_mcp`, quota pause, auth/config/backend errors), STOP immediately and report the blocker to the user—never silently fall back to local edits without explicit user approval. For recoverable parameter errors, follow `retryable` and `recovery_hint` on the same route.
