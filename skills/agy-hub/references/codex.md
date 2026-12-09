# Codex Engine Dispatch Guidelines

1. **Capabilities & isolation**: OpenAI Codex CLI runs in an isolated plugin home (`homes/codex` or managed multi-account homes), supporting ChatGPT native OAuth (`codex-native`) and Responses-compatible channels. Ideal for complex cross-module debugging, concurrency analysis, and deep code review.
2. **Codex-specific parameters & follow-ups**:
   - Dispatch with `backend="codex"`, `source="codex"`, target `model` (check `doctor` `models_catalog`), and an optional short `title` (`<=40` chars); `conversation_id` and `cd` are auto-injected by the `PreToolUse` hook when omitted.
   - Use `sandbox="read-only"` for inspection/review and `sandbox="workspace-write"` for edits.
   - Use `send(name, message)` to steer a running Codex worker or continue/rework a finished worker in its existing session context.
3. **Usage & health checks**: Inspect Codex readiness and accounts with `doctor`, and check Codex history with `stats(backend="codex")`. Follow `SKILL.md` for wave waiting and quota/blocker handling.
