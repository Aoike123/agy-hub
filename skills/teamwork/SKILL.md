---
name: teamwork
description: >-
  Coordinate multi-engine /teamwork orchestration with Agy Hub: route tasks by the user's
  Responsibility Matrix across Antigravity, Minimal DSH, and Codex with git worktree isolation.
---

# `/teamwork` × Agy Hub 多引擎协同 SOP

1. **按职责矩阵路由**：拆解任务前先遵循 `rules/AGENTS.md` 中的受管职责矩阵。前端 UI 布局、视觉样式与浏览器实机验收留在 Antigravity；命中外部子代理规则的后端逻辑、跨文件重构、测试补齐、代码研究与异构 Review，通过 `invoke_subagent(TypeName="self", Model="flash_lite")` 后台调用 `agy-hub` MCP。
2. **Git Worktree `cd` 隔离**：并行分支开发时，每次 `delegate` / `delegate_start` 必须传入当前分支专属 git worktree 绝对路径作为 `cd`，设置 `source="teamwork"` 与对应 `responsibility_id`。
3. **指针式派单与零轮询等待**：Prompt 只写目标、契约不变量、允许/禁止修改文件与验收命令；长任务调用 `delegate_start` 后用 `run_command` 执行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>` 等待完成。
4. **返工闭环**：验收失败时传入原 `SESSION_ID` 与具体失败日志原地续改，最后核对 `changed_files` 并独立跑测收口。
