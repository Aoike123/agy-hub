# DSH Engine & Multi-Provider Dispatch Guidelines

1. **Capabilities**: DSH runs in minimal headless mode under the managed Node 24 runtime (or host Node.js >= 20), serving DeepSeek, Anthropic, and OpenAI-compatible providers configured under `Engines -> DSH -> Providers`.
2. **Gateway, model & vision notes**:
   - Pass `backend="dsh"` to `dispatch` to use the default gateway and model; to target a specific model, check `doctor`'s `models_catalog` and pass `model` (plus `gateway` if targeting a non-default provider).
   - When passing `image` attachments on `backend="dsh"`, use a vision-capable model exposed on the target gateway (`dshImageError` lists the gateway's supported vision models on mismatch).
   - `sandbox="read-only"` disables browser automation and enforces read-only inspection; `sandbox="workspace-write"` enables implementation and local checks.
3. **Steering & follow-ups**: Use `send(name, message)` to steer or resume a DSH worker by name (the original `dsh_session_mode` is preserved automatically). Follow `SKILL.md` for wave waiting and error recovery.
