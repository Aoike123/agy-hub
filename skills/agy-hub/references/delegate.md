# Dynamic Role Dispatch & Diagnostics

## 1. Diagnostics & Statistics

- **Health & model discovery**: Call `delegate_doctor` (`refresh=true` forces an upstream engine version check) to inspect `models_catalog`, active gateways, `quota_guard`, and `running_mcp_version` vs `disk_plugin_version`.
- **Usage & failure audit**: Call `delegate_stats` (filterable by `backend`, `gateway`, `source`, and `limit`).

## 2. Parameter & Output Notes

- Every `delegate` / `delegate_start` call requires uppercase `PROMPT` and an existing absolute `cd`; parent messages and `title` are not forwarded to the worker.
- `response_mode` defaults to `summary` (1500-char inline preview); pass `response_mode="full"` when needed, or read the complete output from `final_output_path` / `cli.mjs result <run_id>`.
- If a worker reports `No prompt provided via stdin.`, verify `PROMPT` is non-empty and check `delegate_doctor` for `stale_mcp` (`running_mcp_version` !== `disk_plugin_version`), reloading the MCP connection after active runs finish.
