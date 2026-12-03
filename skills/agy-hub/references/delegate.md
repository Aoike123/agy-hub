# 动态分工调度与诊断规范

## 1. 常用诊断与统计

- 环境与引擎健康诊断：调用 `delegate_doctor`（支持 `refresh=true` 强制刷新上游引擎版本检测）。
- 运行与并发用量统计：调用 `delegate_stats`（可按 `backend`、`gateway`、`source` 与 `limit` 过滤）。

## 2. 按职责规则派单流程

1. 对照 `rules/AGENTS.md` 中的受管职责分工表，先确认当前任务是否必须留在主控执行（例如 UI 布局、视觉样式、浏览器实机验收严禁委派外部引擎）。
2. 主控根据明确指定的 `backend` 和职责调用 `delegate_start`。存在路由冲突时报告冲突；只有宿主限制需要代传时才安排轻量代理。
3. 填写 Agy Hub 工具参数：
   - 每个并行任务都须在本次工具调用中填写大写 `PROMPT` 和绝对目录 `cd`。父任务消息和 `title` 不会作为子进程的提示词；
   - 传入 `responsibility_id` 自动继承动态配置的权限、引擎偏好与保护范围；
   - 可同时传入 `backend` 与 `model` 精准命中目标并发槽位；
   - Prompt 保持指针式描述（目标 + 契约不变量 + 边界文件 + **局部验收命令**），不贴大段源码；
   - **测试写/跑边界**：验收命令应精确到单文件/受影响用例与静态检查（优先精简/仅失败输出防灌爆上下文）；仅在修非显而易见的 Bug 或改动核心逻辑时要求补最小行为回归用例；禁止子代理私自触发全量慢测/E2E、越界修无关历史红灯或放宽既有断言凑绿。
4. 每个 run 在宿主后台通过 `run_command` 原样执行一次返回的 `wait_command`。获得 `task_id` 即表示宿主已接管等待，等退出通知即可。禁止 `schedule`、`manage_task`、重复 wait 或心跳。没有终端且本 run 尚未登记 waiter 时，才走 `delegate_wait`。
5. 默认 waiter 等到终态并输出短 JSON 收据。若用了代传代理，它只回传 `run_id`、`SESSION_ID`、`final_output_path`。主控需要完整答复时读取文件或运行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs result <run_id>`，旧记录也可通过此命令读取。后续修复在原会话使用 `SESSION_ID`，由主控完成跨模块验证。

## 3. 报错排查与容错

- 若子进程报告 `No prompt provided via stdin.`，先核对该次调用的 `PROMPT` 以及 `delegate_doctor` 的 `running_mcp_version` 与 `disk_plugin_version`。缺少版本字段表示连接可能仍在使用旧版 MCP。待进行中的任务结束，重新加载 Antigravity 的 Agy Hub MCP 连接后再派单。

- 外部策略拒绝是终态。报告原因，不重试、不改写提示规避、不改派其他引擎。
- 对可恢复的参数或配置错误，使用 `retryable` 和 `recovery_hint` 在原路由核对 `PROMPT`、`cd` 和开放模型。通道、版本或额度故障可使用 `delegate_doctor` 诊断。保持明确指定的引擎与职责，需要更换时由用户决定。
