# Codex Engine Dispatch Guidelines

1. **Capabilities**: OpenAI Codex CLI runs in an isolated plugin home (`homes/codex`), supporting ChatGPT native OAuth (or user-imported host login) and Responses-compatible channels. Ideal for complex algorithms, concurrency race analysis, and heterogeneous code review.
2. **Parameters**:
   - Pass `backend="codex"`, `source="codex"`, target `model` (e.g., `gpt-6.2-astra`), `conversation_id`, and a short `title`;
   - Write `PROMPT` in concise English using precise engineering terms (`concurrency race`, `state consistency`, `resource lifecycle`, `error handling`, plus `Reply in Chinese.` for Chinese conversations);
   - Use `sandbox="read-only"` for inspection/review and `sandbox="workspace-write"` for edits;
   - Always pass `SESSION_ID` for follow-ups/rework.
3. **Quota & Policy**: When Codex execution is blocked (`stale_mcp`, quota pause, or auth/config errors), STOP and report the blocker to the user while keeping explicit engine/role assignments—never silently fall back to local edits without explicit user approval. If a benign local engineering task is declined by an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); pause and report if still declined (read-only tasks may fall back locally to the main assistant).
4. **Diagnostics & Waiting**: Check health with `delegate_doctor` and usage with `delegate_stats(backend="codex")`. Call `delegate_start` from the main assistant and run `wait_command` once in background.
