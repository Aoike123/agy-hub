# Codex Engine Dispatch Guidelines

1. **Capabilities & isolation**: OpenAI Codex CLI runs in an isolated plugin home (`homes/codex` or managed multi-account homes), supporting ChatGPT native OAuth (`codex-native`) and Responses-compatible channels. Ideal for complex algorithms, concurrency analysis, and deep code review.
2. **Codex-specific parameters**:
   - Pass `backend="codex"`, `source="codex"`, target `model` (check `delegate_doctor` `models_catalog`), and an optional short `title` (`<=40` chars); `conversation_id` is auto-injected by the `PreToolUse` hook when omitted.
   - Use `sandbox="read-only"` for inspection/review and `sandbox="workspace-write"` for edits.
   - Pass `SESSION_ID` for follow-ups/rework to reuse context cache.
3. **Usage & health checks**: Inspect Codex readiness and accounts with `delegate_doctor`, and check Codex run history with `delegate_stats(backend="codex")`. Follow `SKILL.md` for waiting, prompt style, and quota/blocker handling.
