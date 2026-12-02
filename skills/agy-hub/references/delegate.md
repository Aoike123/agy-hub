# 动态分工调度与诊断规范

## 1. 常用诊断与统计

- 环境与引擎健康诊断：调用 `delegate_doctor`（支持 `refresh=true` 强制刷新上游引擎版本检测）。
- 运行与并发用量统计：调用 `delegate_stats`（可按 `backend`、`gateway`、`source` 与 `limit` 过滤）。

## 2. 按职责规则派单流程

1. 对照 `rules/AGENTS.md` 中的受管职责分工表，先确认当前任务是否必须留在主控执行（例如 UI 布局、视觉样式、浏览器实机验收严禁委派外部引擎）。
2. 适合交由子代理执行的任务，调用 `invoke_subagent(TypeName="self", Model="flash_lite")` 启动后台执行。
3. 后台调用 `agy-hub` MCP 的 `delegate` 或 `delegate_start`：
   - 每个并行任务都须在本次工具调用中填写大写 `PROMPT` 和绝对目录 `cd`。父任务消息和 `title` 不会作为子进程的提示词；
   - 传入 `responsibility_id` 自动继承动态配置的权限、引擎偏好与保护范围；
   - 可同时传入 `backend` 与 `model` 精准命中目标并发槽位；
   - Prompt 保持指针式描述（目标 + 契约不变量 + 边界文件 + **局部验收命令**），不贴大段源码；
   - **测试写/跑边界**：验收命令应精确到单文件/受影响用例与静态检查（优先精简/仅失败输出防灌爆上下文）；仅在修非显而易见的 Bug 或改动核心逻辑时要求补最小行为回归用例；禁止子代理私自触发全量慢测/E2E、越界修无关历史红灯或放宽既有断言凑绿。
4. 耗时较长任务使用 `delegate_start` 后，通过 `run_command` 运行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>` 零轮询阻塞等待。
   若 CLI 返回退出码 124 且状态为 `running`，表示本次等待已到时限。保留同一 `run_id` 继续等待，避免重复派单。
5. 续改/修复失败用例时，必须带回上次返回的 `SESSION_ID` 原地续跑以复用上下文缓存；跨模块收口与全量快速测试留待主控统一执行。

## 3. 报错排查与容错

- 若子进程报告 `No prompt provided via stdin.`，先核对该次调用的 `PROMPT` 以及 `delegate_doctor` 的 `running_mcp_version` 与 `disk_plugin_version`。缺少版本字段表示连接可能仍在使用旧版 MCP。待进行中的任务结束，重新加载 Antigravity 的 Agy Hub MCP 连接后再派单。

- 若 `delegate` / `delegate_start` / `wait` 返回 `retryable: true` 与 `recovery_hint`，必须按提示修正入参（如 `PROMPT`/`cd`/开放模型名）、缩小范围或重用 `SESSION_ID` 重试；
- 若出现通道/版本/额度报错，先调用 `delegate_doctor` 检查就绪引擎、运行版本差异与开放模型池后再决定切流或汇报阻塞，禁止静默吞错。
