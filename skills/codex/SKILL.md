---
name: codex
description: >-
  Invoke OpenAI Codex CLI directly via agy-hub MCP (ChatGPT OAuth or openai-responses gateways)
  for debugging, code review, algorithmic implementation, or diagnostics.
---

# `/codex` — 直调 OpenAI Codex CLI

当用户输入 `/codex <任务描述>` 时：

- `/codex doctor` → 直接调用 `delegate_doctor`。
- `/codex stats` → 直接调用 `delegate_stats(backend="codex")`。
- 常规 `/codex <任务描述>`：
  1. 使用 `invoke_subagent(TypeName="self", Model="flash_lite")` 在后台调用 `agy-hub` MCP，传 **`backend="codex"`**、**`source="codex"`**、当前 `conversation_id` 与简短 `title`；
  2. 仅支持 `native-oauth`（ChatGPT 订阅）或 `openai-responses` 网关；若用户默认网关为 `openai-completions`，请提醒改用 `/dsh` 或切换 `codex-native`；
  3. 只读分析/Review 用 `sandbox="read-only"`，落地改动用 `sandbox="workspace-write"`，返工必带 `SESSION_ID`；
  4. 长任务使用 `delegate_start` + `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>` 零轮询唤醒，并附带 `[Agy Hub](sidecar://agy-hub/agy-hub/)`。
