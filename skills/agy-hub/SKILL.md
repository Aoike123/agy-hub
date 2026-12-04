---
name: agy-hub
description: >-
  Multi-engine subagent orchestration hub for Antigravity: schedule Codex and Minimal DSH
  concurrently by engine + model, enforce dynamic Responsibility Matrix rules, and run
  zero-poll background tasks via agy-hub MCP.
---

# Agy Hub — Concurrent Multi-Engine Orchestration Guide

`agy-hub` keeps `Codex` and `DSH` (along with enabled provider models) concurrently ready in isolated plugin homes under standard Node.js (>= 20). The main assistant dispatches by **`backend` + `model`** while the dynamic Responsibility Matrix and path guards enforce scope boundaries.

## Tools & CLI Reference

| Tool / Command | Purpose | Key Constraints |
| :--- | :--- | :--- |
| `delegate_start` | Start a background worker directly from main assistant | Requires uppercase `PROMPT` and absolute `cd`. Save returned `run_id` and `wait_command`. |
| `wait_command` | Register a single background shell wait | Run verbatim in host shell once; exits with a short JSON receipt upon completion. |
| `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs result <run_id>` | Export full final response on demand | Works for both new and legacy runs; `final_output_path` can also be read directly. |
| `delegate` | Synchronous short-task execution | Same parameters as `delegate_start`; explicit model/effort overrides are enforced by core. |
| `delegate_wait` | Blocking MCP wait without a shell | Use only if no host shell is available and no waiter was started for the run. |
| `delegate_doctor` | **Inspect ready models & diagnose environment** | Check open models under enabled gateways before auto-selecting models or debugging failures. |
| `delegate_stats` | Inspect run counts, engine/model/gateway stats, and failures | Supports filtering by `backend`, `gateway`, `source`, and `limit`. |

## Quick Routing Table

| Scenario | Preferred Parameters & Flow | Reference |
| :--- | :--- | :--- |
| Dynamic role routing / diagnostics / stats | Pass `responsibility_id`; run `delegate_doctor` for open-model discovery or troubleshooting | Read `references/delegate.md` |
| Configure or audit fallback groups & all-in modes | Design `exclusive_group` rank chains, `usage_priority` (`matrix`/`antigravity`/`codex`/`dsh`), or `responsibilities.json` | Read `references/responsibility-groups.md` |
| OpenAI / Anthropic-compatible third-party models | Pass `backend="dsh"` (omit `model` for default, or pick from `delegate_doctor`) | Read `references/dsh.md` |
| Codex native subscription, deep algorithms, or cross-review | Pass `backend="codex"` and target `model` | Read `references/codex.md` |
| `/plan`, `/swarm`, or `/teamwork` workflows | Annotate external-engine waves in plans; pass isolated workspace/worktree `cd` and `source="teamwork"` for parallel edits | Read `references/teamwork.md` |

## Core Dispatch & Recovery Discipline

1. **Natural role routing & workflow binding**: Respect user-specified `backend`, `model`, and responsibility assignments, and use `responsibility_id` to inherit engine, model, and permission defaults. When work matches an external-engine role, you MUST dispatch it via `delegate_start`—never silently edit locally in the main assistant. Annotate those waves in `/plan` before Proceed, and coordinate isolated workspaces cleanly under `/swarm` or `/teamwork`, while leaving small straightforward tweaks, UI work, and unmatched tasks on the main assistant.
2. **Direct dispatch & zero-poll waiting**: Call `delegate_start` once per unit, then run the returned `wait_command` once in background. Wait for the exit notification—avoid polling with `schedule`, `manage_task`, duplicate waits, or heartbeats. Use a relay subagent only if host constraints require it, returning solely `run_id`, `SESSION_ID`, and `final_output_path`.
3. **Concise English pointer prompts & local checks**: Write `PROMPT` in concise English using precise engineering terms (`concurrency race`, `state consistency`, `resource lifecycle`, `error handling`) and append `Reply in Chinese.` for Chinese conversations. Include only goal, contract invariants, allowed/forbidden paths, and **local verification commands** (single-file/affected tests + typecheck; no full suites or E2E in workers). Pass `SESSION_ID` for follow-ups.
4. **Failure handling**: If a benign local engineering task is declined by an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); stop and report if still declined (read-only audits may fall back locally to the main assistant). On any non-retryable or blocking MCP/engine failure (`stale_mcp`, quota pause, auth/config/backend errors), STOP immediately and report the blocker to the user—never silently fall back to local edits in the main assistant without explicit user approval. For recoverable parameter errors, follow `retryable` and `recovery_hint` on the same route.
