# Dynamic Role Dispatch & Diagnostics

## 1. Diagnostics & Statistics

- Health & available models: call `delegate_doctor` (`refresh=true` forces an upstream engine version check).
- Run & concurrency usage: call `delegate_stats` (filterable by `backend`, `gateway`, `source`, and `limit`).

## 2. Role-Based Dispatch Flow

1. Check the managed Responsibility Matrix in `rules/AGENTS.md` to decide which units fit the main assistant (e.g., UI layout, visual styling, live browser verification, and small straightforward tweaks) versus external engines (e.g., multi-wave bug fixes, backend/concurrency/state logic, cross-module audits). When using `/plan`, note `delegate_start` + `responsibility_id` on external-engine waves before Proceed so the execution phase routes them naturally.
2. Call `delegate_start` directly from the main assistant honoring explicit `backend` and role assignments. Report routing conflicts if any; use a lightweight relay subagent only when host limits require it.
3. Populate `agy-hub` tool arguments:
   - Every parallel call must include uppercase `PROMPT` and absolute `cd`. Parent messages and `title` are not passed to the worker.
   - Pass `responsibility_id` to inherit configured permissions, engine preference, and path guards.
   - Pass `backend` and `model` explicitly when targeting a specific concurrent slot.
   - Write `PROMPT` in concise English pointer style (goal + contract invariants + file boundaries + **local verification commands**; append `Reply in Chinese.` for Chinese conversations); avoid pasting full source files.
   - **Test scope boundary**: Specify narrow checks (affected files + typecheck, minimal failure output). Request 1 minimal behavior regression test only for non-obvious bug fixes or core logic changes. Workers should avoid running full slow suites/E2E, fix unrelated pre-existing failures, or weaken assertions.
4. Run the returned `wait_command` verbatim once via `run_command` in background. Receiving `task_id` confirms the wait is registered—wait for the exit notification without polling (`schedule`, `manage_task`, or duplicate waits). Use `delegate_wait` only when no shell is available and no waiter exists.
5. Waiters exit on completion with a short JSON receipt. Relay agents (if used) return only `run_id`, `SESSION_ID`, and `final_output_path`. Read `final_output_path` or run `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs result <run_id>` for full output. Reuse `SESSION_ID` for follow-ups, then run cross-module verification in the main assistant.

## 3. Error Handling & Recovery

- If a worker reports `No prompt provided via stdin.`, check `PROMPT` and inspect `running_mcp_version` vs `disk_plugin_version` via `delegate_doctor`. Reload the Antigravity MCP connection after active runs finish if the connection is stale.
- If a benign local engineering task is declined by an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); stop and report if still declined (read-only analysis may fall back locally to the main assistant).
- On any non-retryable or blocking MCP/engine failure (`stale_mcp`, quota pause, auth/config/backend errors), STOP immediately and report the blocker to the user—never silently fall back to local edits in the main assistant without explicit user approval. For recoverable parameter or config errors, use `retryable` and `recovery_hint` to verify `PROMPT`, `cd`, and exposed models on the original route, or run `delegate_doctor` to diagnose channel/version/quota state. Keep explicit engine/role assignments unless the user asks to change them.
