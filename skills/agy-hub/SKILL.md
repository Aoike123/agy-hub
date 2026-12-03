---
name: agy-hub
description: >-
  Multi-engine subagent orchestration hub for Antigravity: schedule Codex and Minimal DSH
  concurrently by engine + model, enforce dynamic Responsibility Matrix rules, and run
  zero-poll background tasks via agy-hub MCP.
---

# Agy Hub — 多引擎并发调度与动态分工指南

`agy-hub` 让 `Codex` 与 `DSH`（及其下级挂载的多服务商模型）在插件独立目录与本机标准 Node.js（>= 20）下并发就绪。主助手可按 **`backend` + `model`** 自然调度任务，同时由动态职责分工与防误改保护把控边界。

## 配套工具一览（按需调用，参数详见各工具 Schema）

| 工具 / 命令 | 适用场景与核心职责 | 关键约束与注意事项 |
| :--- | :--- | :--- |
| `delegate_start` | 主控直接启动后台任务 | 必填大写 `PROMPT` 和绝对目录 `cd`。保留返回的 `run_id` 和 `wait_command`。 |
| `wait_command` | 主控在宿主后台登记一次等待 | 按返回值原样执行，等待进程到终态后输出短 JSON 收据。 |
| `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs result <run_id>` | 按需导出完整最终答复 | 适用于新旧记录；有 `final_output_path` 时也可直接读取。 |
| `delegate` | 短任务同步直调 | 入参与 `delegate_start` 一致；明确写定的模型与思考深度由底座兜底生效 |
| `delegate_wait` | 无终端环境的阻塞等待 | 仅在本 run 没有后台 waiter 时使用。 |
| `delegate_doctor` | **查询可用/开放模型池 & 诊断运行环境** | 在「自动选模」需挑开放模型、或运行报故障需排查时调用；只返回已启用通道开放的模型 |
| `delegate_stats` | 检索历史运行统计、模型/通道分布与异常归档 | 支持按 `backend`、`gateway`、`source` 与 `limit` 过滤 |

## 快速调度决策

| 场景 | 首选参数与做法 | 参考细则 |
| :--- | :--- | :--- |
| 常规按动态分工调度 / 诊断 / 统计 | 传入 `responsibility_id`；自由选模或排障先调 `delegate_doctor` | 按需读取 `references/delegate.md` |
| 需要 OpenAI / Anthropic 兼容第三方服务商模型 | 传 `backend="dsh"`（`model` 留空走默认，或传 `delegate_doctor` 开放池内模型） | 按需读取 `references/dsh.md` |
| 需要 Codex 原生订阅或深度算法 / 交叉审查 | 传 `backend="codex"` 与目标 `model` | 按需读取 `references/codex.md` |
| 多分支 / Git Worktree 并行协同交付 | 按分工拆分并行，传独立 `cd` 与 `source="teamwork"` | 按需读取 `references/teamwork.md` |

## 通用省流与容错铁律

1. **确定路由**：保留用户明确指定的 `backend`、模型和职责。可用 `responsibility_id` 继承该职责的引擎、模型和权限。遇到冲突应报告，不擅自改派。
2. **主控派单与等待**：每个工作单元直接调用一次 `delegate_start`，再在宿主后台运行一次返回的 `wait_command`。获得 `task_id` 后等待宿主退出通知；禁止使用 `schedule`、`manage_task`、重复 wait 或心跳轮询。只有宿主能力受限需要代传时才使用轻量代理，代理只回传 `run_id`、`SESSION_ID`、`final_output_path`，不复述报告。主控按需读取完整原文。
3. **指针式输入与局部验收**：仅写目标、契约不变量、允许/禁止路径与**局部验收命令**（单文件/受影响用例 + 类型检查，禁止子代理私跑全量或 E2E）；返工或续改必传上次返回的 `SESSION_ID`。
4. **故障恢复**：外部引擎或供应商因策略拒绝时，停止并报告拒绝原因，禁止重试、改写提示规避或更换引擎。其他可恢复故障依据 `retryable` 和 `recovery_hint` 在原路由修正后再试。额度或配置阻塞时说明所选引擎的状态。
