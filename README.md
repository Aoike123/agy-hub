<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Agy Hub Logo">
</p>

<h1 align="center">Agy Hub</h1>

<p align="center">
  <strong>纯 TypeScript · 零运行时依赖 · 面向 Antigravity 2.0 的双引擎通用网关子代理枢纽</strong>
</p>

<p align="center">
  <a href="docs/README_EN.md">English Documentation</a> ·
  <a href="https://github.com/Aoike123/agy-hub/releases">Releases</a>
</p>

---

## 核心定位

**Agy Hub (`agy-hub`)** 不代理、不劫持 Antigravity 的主对话流量——反重力继续原汁原味使用自身主模型与工具链；当遇到需要深度代码检索、复杂后端实现、长链路排障或交叉代码审查的任务时，按用户自定义职责表通过 MCP 工具与零轮询 CLI 精确委派给独立子代理。

- **100% 纯 TypeScript / Node >= 20 ESM**：零 Python、零 `uv`、零第三方运行时依赖，直接基于 Node 内置 API 与 Antigravity Sidecar 运行。
- **零浪费反重力流量调度**：
  - 主控直接调用 `delegate_start`，每个 run 仅在宿主后台执行一次返回的 `wait_command`。收到 `task_id` 后等待退出通知，禁止用 `schedule`、`manage_task`、重复 wait 或心跳轮询。
  - 默认等待至终态，输出短 JSON 收据。完整答复可从 `final_output_path` 或 `node bin/run-node.cjs dist/cli.mjs result <run_id>` 读取，旧记录也可用该命令。只有宿主限制需要代传时才使用轻量代理，代理只回传 `run_id`、`SESSION_ID`、`final_output_path`。
  - **Sidecar 直连派活（Direct Composer）**：支持在侧边栏直接向子代理发任务，彻底绕过反重力主模型 Token 消耗。
- **职责管理面板（`Roles` 标签页）**：
  - 自由增删、排序与开关每一条职责规则（内置 4 套预设：`balanced`、`max-offload`、`conservative`、`dual-engine`）。
  - 为每条规则绑定责任方（`Antigravity 原生` vs `CLI 子代理`）、引擎（`auto` / `codex` / `dsh`）、网关、模型、沙箱级别、推理强度与严格路径门禁。
  - 每次保存实时编译精简路由表写入 `rules/AGENTS.md`，并自动同步路径门禁（`agy-hub-path-guard`）。
- **通用多协议 API 网关**：
  - 原生支持 `native-oauth`（Codex Auth）、`openai-responses`、`openai-completions` 与 `anthropic-messages`。
  - 密钥以 `0o600` 权限单独存放于 `secrets.json`，每次执行为子进程构建隔离 `HOME` 并做日志脱敏。
- **双 CLI 引擎与上游直拉自动更新（无备份）**：
  - **Codex CLI** (`@openai/codex`)
  - **精简版 DSH CLI** (`@deepseek-ai/dsh` + `@deepseek-ai/dsh-headless`，安装强制 `--omit=optional`，仅保留纯 `headless` 命令行核心，零 `web`/`desktop` UI 依赖)
  - 插件 Release 包零内置 CLI 二进制；安装或点击升级时直接从上游 npm（尊重镜像源）直拉覆盖，**不做备份**，并自动对比插件版本与双 CLI 上游 `dist-tags` 新版。

---

## 快速安装

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.sh | bash
```

安装脚本会自动：
1. 下载纯 JS 轻量包并部署至 `~/.gemini/config/plugins/agy-hub`；
2. 若检测到旧版 `~/.gemini/config/plugins/agy-codex` 与 `~/.gemini/antigravity/plugin_data/agy-codex`，自动清理旧安装并执行一次性幂等数据迁移；
3. 按需从上游 npm 拉取精简版 DSH CLI 与 Codex CLI。

---

## MCP 工具与 CLI 命令

- MCP 服务名：`agy-hub`
  - `delegate` — 同步/汇总委派执行
  - `delegate_start` — 提交任务，保留返回的 `run_id` 和 `wait_command`
  - `delegate_wait` — 无终端且该 run 尚无后台 waiter 时的阻塞等待
  - `delegate_doctor` — 双 CLI、网关与路径门禁全量自检
  - `delegate_stats` — 按来源、引擎、网关统计调用耗时与 Token
- 钩子：`agy-hub-path-guard`（仓库默认 `enabled: false`，可在面板开关并同步 `strict_guard` Glob）
- 调度规则保留明确指定的 `backend` 和职责。供应商策略拒绝时停止并报告原因，禁止重试、改写提示规避或换引擎。可恢复的技术故障依据 `recovery_hint` 在原路由处理。
- 内置 Skill 为 `agy-hub`，含派单、DSH、Codex 和多工作树协作参考。

---

## 本地开发与构建

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run build:release
```

## 开源许可

[MIT License](LICENSE) — Copyright (c) 2026 Aoike123
