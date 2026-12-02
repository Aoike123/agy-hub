# 动态分工调度与诊断规范

## 1. 常用诊断与统计

- 环境与引擎健康诊断：调用 `delegate_doctor`（支持 `refresh=true` 强制刷新上游引擎版本检测）。
- 运行与并发用量统计：调用 `delegate_stats`（可按 `backend`、`gateway`、`source` 与 `limit` 过滤）。

## 2. 按职责规则派单流程

1. 对照 `rules/AGENTS.md` 中的受管职责分工表，先确认当前任务是否必须留在主控执行（例如 UI 布局、视觉样式、浏览器实机验收严禁委派外部引擎）。
2. 适合交由子代理执行的任务，调用 `invoke_subagent(TypeName="self", Model="flash_lite")` 启动后台执行。
3. 后台调用 `agy-hub` MCP 的 `delegate` 或 `delegate_start`：
   - 传入 `responsibility_id` 自动继承动态配置的权限、引擎偏好与保护范围；
   - 可同时传入 `backend` 与 `model` 精准命中目标并发槽位；
   - Prompt 保持指针式描述（目标 + 约束 + 边界文件 + 验收命令），不贴大段源码。
4. 耗时较长任务使用 `delegate_start` 后，通过 `run_command` 运行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>` 零轮询阻塞等待。
5. 续改/修复失败测试时，必须带回上次返回的 `SESSION_ID` 原地续跑以复用上下文缓存。
