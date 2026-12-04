# DSH Engine & Multi-Provider Dispatch Guidelines

1. **Capabilities**: DSH runs in minimal headless mode under standard Node.js (>= 20), serving DeepSeek, Anthropic, and OpenAI-compatible providers configured under `Engines -> DSH -> Providers`.
2. **Parameters**:
   - Pass `backend="dsh"` to use the default gateway and model; when auto-selecting or targeting a specific model, check enabled models in `delegate_doctor`'s `models_catalog` and pass `model` (plus `gateway` if needed).
   - Model and reasoning effort pinned in Responsibility Matrix rules are applied automatically.
   - Write `PROMPT` in concise English engineering style (append `Reply in Chinese.` for Chinese conversations).
3. **Permissions & Follow-ups**:
   - `sandbox="read-only"` for codebase scanning, risk inspection, and read-only code review;
   - `sandbox="workspace-write"` for implementation, fixes, and local verification;
   - Pass `SESSION_ID` for follow-ups and rework.
4. **Waiting & Error Handling**: Call `delegate_start`, run `wait_command` once in background, and wait for the exit notification. On any non-retryable or blocking MCP/engine failure (`stale_mcp`, quota/rate-limit block, auth/config errors), STOP and report the blocker to the user—never silently fall back to local edits without explicit user approval. If a benign local engineering task is declined by an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); pause and report if still declined (read-only tasks may fall back locally to the main assistant). Honor explicit engine and role assignments.
