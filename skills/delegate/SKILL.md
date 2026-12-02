---
name: delegate
description: >-
  Delegate coding, debugging, research, or code review tasks via the agy-hub MCP server
  using the user's configured Responsibility Matrix, gateways, and Codex / Minimal DSH engines.
---

# `/delegate` — 按职责矩阵调度外部子代理（省流闭环）

## 快速路由

- `/delegate doctor` → 直接调用 `agy-hub` MCP 的 `delegate_doctor` 返回健康诊断（含 Codex / Minimal DSH 双引擎、上游更新与活跃网关状态）。
- `/delegate stats` → 直接调用 `agy-hub` MCP 的 `delegate_stats` 返回按引擎、网关与职责聚合的统计数据。
- `/delegate <任务描述>` → 按下方省流执行流程派单。

## 省流执行流程

1. **后台委派防阻塞**：使用 `invoke_subagent(TypeName="self", Model="flash_lite")` 拉起轻量后台子代理执行派单与等待，并附带看板入口 `[Agy Hub](sidecar://agy-hub/agy-hub/)`。
2. **指针式 Prompt**：
   - 仅传「目标」「契约不变量」「允许/禁止修改路径」「验收命令」，不贴源码全文；
   - 若匹配职责矩阵中的某条规则，传入 `responsibility_id` 自动继承其 `backend`、`gateway`、`model`、`sandbox` 与 `reasoning_effort`；
   - 续改/返工必须传入上次返回的 `SESSION_ID`。
3. **零轮询唤醒**：
   - 耗时 > 90s 的任务先调 `delegate_start`，随后在子代理内通过 `run_command` 运行：
     `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>`
   - 等待期间零轮询、零 token 消耗，结束时一次性返回压缩摘要与 `changed_files`。
4. **验收收口**：核对 `changed_files` 未越界并确认验收命令通过后向用户汇报。
