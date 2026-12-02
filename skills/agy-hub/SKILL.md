---
name: agy-hub
description: >-
  Multi-engine subagent orchestration hub for Antigravity: schedule Codex and Minimal DSH
  concurrently by engine + model, enforce dynamic Responsibility Matrix rules, and run
  zero-poll background tasks via agy-hub MCP.
---

# Agy Hub — 多引擎并发调度与动态分工指南

`agy-hub` 让 `Codex` 与 `DSH`（及其下级挂载的多服务商模型）在插件独立目录与内置 Node 24 下并发就绪。主助手可按 **`backend` + `model`** 自然调度任务，同时由动态职责分工与防误改保护把控边界。

## 快速调度决策

| 场景 | 首选参数与做法 | 参考细则 |
| :--- | :--- | :--- |
| 常规按动态分工调度 / 健康诊断 / 统计 | 传入 `responsibility_id`（或 `delegate_doctor` / `delegate_stats`） | 按需读取 `references/delegate.md` |
| 需要 OpenAI / Anthropic 兼容第三方服务商模型 | 传 `backend="dsh"` 与目标 `model` | 按需读取 `references/dsh.md` |
| 需要 Codex 原生订阅或深度算法 / 交叉审查 | 传 `backend="codex"` 与目标 `model` | 按需读取 `references/codex.md` |
| 多分支 / Git Worktree 并行协同交付 | 按分工拆分并行，传独立 `cd` 与 `source="teamwork"` | 按需读取 `references/teamwork.md` |

## 通用省流与并发铁律

1. **按 `引擎 - 模型` 自然并发**：不要假设存在“单一激活网关”；直接传入本次任务所需的 `backend` 与 `model`（例如 `backend="dsh", model="deepseek-reasoner"` 与 `backend="codex", model="gpt-5.4"` 可同时并发执行）。
2. **后台零轮询委派**：
   - 使用 `invoke_subagent(TypeName="self", Model="flash_lite")` 拉起轻量后台子代理执行派单与等待，并附带看板入口 `[Agy Hub](sidecar://agy-hub/agy-hub/)`。
   - 长任务先调 `delegate_start` 获取 `run_id`，再在后台运行 `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>`，等待退出一次性唤醒。
3. **指针式输入与局部验收**：仅写目标、契约不变量、允许/禁止路径与**局部验收命令**（单文件/受影响用例 + 类型检查，禁止子代理私跑全量或 E2E）；返工或续改必传上次返回的 `SESSION_ID`。
4. **尊重动态分工与参数覆写**：若用户已在侧栏为某个 `引擎 - 模型` 设置了思考深度，底座会自动按面板设置生效。
