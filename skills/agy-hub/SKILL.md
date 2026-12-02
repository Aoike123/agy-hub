---
name: agy-hub
description: >-
  Multi-engine subagent orchestration hub for Antigravity: schedule Codex and Minimal DSH
  concurrently by engine + model, enforce dynamic Responsibility Matrix rules, and run
  zero-poll background tasks via agy-hub MCP.
---

# Agy Hub — 多引擎并发调度与动态分工指南

`agy-hub` 让 `Codex` 与 `DSH`（及其下级挂载的多服务商模型）在插件独立目录与内置 Node 24 下并发就绪。主助手可按 **`backend` + `model`** 自然调度任务，同时由动态职责分工与防误改保护把控边界。

## 配套工具一览（按需调用，参数详见各工具 Schema）

| 工具 / 命令 | 适用场景与核心职责 | 关键约束与注意事项 |
| :--- | :--- | :--- |
| `delegate_start` | **首选后台异步派单**（立即返回 `run_id`） | 必传大写 `PROMPT`（目标/契约/局部验收）与 `cd`；优先传 `responsibility_id`；长任务配合下方 `cli.mjs wait` |
| `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>` | **零轮询等待退出唤醒**（在 `flash_lite` 子代理终端运行） | 进程退出即返回最终结果，禁止循环轮询状态 |
| `delegate` | 短任务同步直调 | 入参与 `delegate_start` 一致；明确写定的模型与思考深度由底座兜底生效 |
| `delegate_wait` | 无终端或超时兜底查询 `run_id` 状态 | 优先用 `cli.mjs wait <run_id>`，仅无终端环境降级使用 |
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

1. **按 `引擎 - 模型` 自然并发**：不要假设存在“单一激活网关”；直接传入本次任务所需的 `backend` 与 `model`（或直接传 `responsibility_id` 继承）。
2. **后台零轮询委派**：
   - 使用 `invoke_subagent(TypeName="self", Model="flash_lite")` 拉起轻量后台子代理执行派单与等待，并附带看板入口 `[Agy Hub](sidecar://agy-hub/agy-hub/)`。
   - 长任务先调 `delegate_start` 获取 `run_id`，再在后台运行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>`，等待退出一次性唤醒。
3. **指针式输入与局部验收**：仅写目标、契约不变量、允许/禁止路径与**局部验收命令**（单文件/受影响用例 + 类型检查，禁止子代理私跑全量或 E2E）；返工或续改必传上次返回的 `SESSION_ID`。
4. **参数锁定与故障恢复**：规则内写定的模型与思考深度由底座强制执行（仅「自动选模 / 跟随默认」可自由传入）；若调用返回 `retryable: true` 与 `recovery_hint`，先按提示修正参数或调 `delegate_doctor` 排查并重试，**禁止静默忽略报错直接放弃**。
