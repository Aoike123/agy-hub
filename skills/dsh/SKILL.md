---
name: dsh
description: >-
  Invoke Minimal DeepSeek Harness (DSH headless CLI) directly via agy-hub MCP using configured
  OpenAI-compatible or Anthropic-compatible gateways.
---

# `/dsh` — 直调精简版 DSH Headless 与自定义网关

当用户输入 `/dsh <任务描述>` 时：

1. 使用 `invoke_subagent(TypeName="self", Model="flash_lite")` 在后台调用 `agy-hub` MCP，固定传 **`backend="dsh"`**、**`source="dsh"`**（如有指定网关则传 `gateway="<gateway_id>"`），并附带看板入口 `[Agy Hub](sidecar://agy-hub/agy-hub/)`。
2. **适用网关协议**：精简版 DSH（`@deepseek-ai/dsh` + `@deepseek-ai/dsh-headless`）通吃 `openai-completions`、`openai-responses` 与 `anthropic-messages` 三类协议（无 Web UI 重依赖，单次无头跑完即退）。
3. **沙箱与续改**：
   - 排查/Review/源码调研传 `sandbox="read-only"`；
   - 编码/修复/重构传 `sandbox="workspace-write"`；
   - 追问或返工必须传入上次返回的 `SESSION_ID`。
4. **零轮询等待**：长任务优先 `delegate_start` + `run_command` 运行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>`。
