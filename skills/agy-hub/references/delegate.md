# Dynamic Role Dispatch & Diagnostics

## 1. Diagnostics & Statistics

- **Health & model discovery**: Call `doctor` (`refresh=true` forces an upstream engine version check) to inspect `models_catalog`, active gateways, `quota_guard`, and `running_mcp_version` vs `disk_plugin_version`.
- **Usage & failure audit**: Call `stats` (filterable by `backend`, `gateway`, `source`, and `limit`).

## 2. Dispatch & Output Notes

- `dispatch` supports both single-task parameters and parallel batches (`tasks: [...]`). Missing `cd` (host workspace) and `conversation_id` are auto-injected by the `PreToolUse` hook when omitted.
- Write task descriptions directly in the conversation's language with clear goals, allowed paths (`allowed_paths`), and `verify` (`"none"` or an explicit narrow check command; when omitted, workers inherit the matched rule `verify_mode` and scope/global `verification_policy`: `minimal` skips defensive unit tests unless `risk_tested` or `risk_test` applies); parent chat history is not forwarded automatically.
- Rules may also configure `workspace` (`"auto"` / `"inherit"` / `"worktree"`) alongside `verification_policy` and global `max_nesting_depth` (`0..3`, default `1`) to prevent unbounded nested subagents.
- `response_mode` defaults to `summary`; pass `response_mode="full"` when needed, or inspect the complete output via `final_output_path` / `cli.mjs result <run_id>`.
- Running the returned `wait_command` (`cli.mjs wait --wave <wave_id> --receipt`) outputs a structured `--receipt` with per-worker status, `changed_files`, scope check results, and error hints.
- If `doctor` or `dispatch` reports `stale_mcp` (`running_mcp_version` !== `disk_plugin_version`), wait for active waves to finish and reload the MCP connection.
