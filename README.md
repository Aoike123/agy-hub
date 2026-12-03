<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Agy Hub Logo">
</p>

<h1 align="center">Agy Hub</h1>

<p align="center">
  <strong>纯 TypeScript · 零运行时依赖 · 面向 Antigravity 2.0 的双引擎并发子代理枢纽</strong>
</p>

<p align="center">
  <a href="docs/README_EN.md">English</a> ·
  <a href="docs/WORKFLOWS.md">工作流与分工指南</a> ·
  <a href="docs/REFERENCE.md">CLI / MCP 与配置参考</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/Aoike123/agy-hub/releases">Releases</a>
</p>

---

## 核心定位

**Agy Hub (`agy-hub`)** 不代理、不劫持 Antigravity 的主对话流量——主控继续原汁原味使用自身模型、界面交互与实时浏览器工具；当任务涉及复杂疑难 Bug 攻坚、并发竞态定位、跨模块后端实现或全仓深度审计时，主控按职责矩阵通过 `agy-hub` MCP 与零轮询 CLI，将子任务精准委派给并发就绪的 **Codex CLI** 与 **精简无头 DSH CLI**。

```mermaid
flowchart LR
  User["用户 · Antigravity 主控 (/plan · /swarm · /teamwork)"]
  Rules["rules/AGENTS.md 职责矩阵 + skills/agy-hub + Path Guard"]
  MCP["agy-hub MCP Server & CLI (Node >= 20 · 零运行时依赖)"]
  UI["Sidecar 四页签仪表盘 (会话 · 引擎 · 配置 · 统计)"]
  Codex["Codex CLI (OAuth · 本机导入 · Responses)"]
  DSH["精简无头 DSH CLI (OpenAI 兼容 · Anthropic · Responses)"]
  Store["隔离环境 & 状态存储 (0o600 secrets.json · 独立 HOME · 历史账本)"]

  User -->|"按分工语义路由"| Rules
  Rules -->|"delegate_start / 单次 wait_command"| MCP
  User -->|"侧边栏直连派活 · 零主模型消耗"| UI
  UI -->|"共享核心执行器与实时状态"| MCP
  MCP -->|"并发调度 (零单通道锁)"| Codex
  MCP -->|"并发调度 (按网关隔离)"| DSH
  MCP <-->|"JSONL + final.md + 脱敏日志"| Store
```

---

## 核心特性

### 1. 纯 TypeScript 架构与零闪窗宿主适配
- **零外部运行时依赖**：100% 纯 TypeScript (`Node >= 20` ESM)，无 Python、无 `uv`、无第三方 npm 运行时包，构建产物可直接打包为轻量离线插件 ZIP。
- **标准 Node 自动定位**：即使在 Electron 宿主环境内执行，`bin/run-node.cjs` 与 `wait_command` 也会自动定位本机标准 `Node.js` 运行后台等待与无头引擎，避免 Electron 进程阻塞。
- **Windows 原生无闪窗**：子进程拉起 CLI 与 Git 检视全程隐藏控制台窗口，保持独立可写工作区与只读沙箱策略稳定生效。

### 2. 双引擎并发与通用多协议网关
- **Codex CLI (`@openai/codex`)**：运行于插件隔离目录 `homes/codex`，原生支持 ChatGPT OAuth 登录、设备码认证、一键导入宿主机已有登录态，以及 `openai-responses` 通道。
- **精简无头 DSH CLI (`@deepseek-ai/dsh`)**：采用纯无头 `headless` 形态（安装阶段排除 `web` / `desktop` 重型界面依赖），通过多网关同时挂载多个服务商与模型（DeepSeek、Anthropic、OpenAI 兼容等），支持 `openai-completions`、`openai-responses` 与 `anthropic-messages` 协议。
- **零单通道并发锁**：`Codex` 与 `DSH`（及其下不同服务商网关）可同时并发执行，互不阻塞；每次执行按 `backend` 与 `gateway_id` 构建独立 `isolated_homes`，密钥以 `0o600` 权限独立存储在 `secrets.json` 中并对日志自动脱敏。
- **暂存校验式升级与失败回滚**：引擎安装与更新先在暂存目录校验版本探针后再原子切换；失败时自动保留现有可用版本。

### 3. 四页签双语 Sidecar 仪表盘

| 页签 | 核心能力 |
| :--- | :--- |
| **会话（Sessions）** | **新建会话统一输入框**：自动绑定宿主当前工作区，可在侧边栏直接向 Codex / DSH 派活，彻底零主模型 Token 消耗；支持按对话 / 项目 / 全部范围与来源（自动分工 / DSH / Codex / 多分支协作）过滤；**详情页追问**自动联动当前运行思考深度；右侧**文件审查抽屉**支持展示 Git 变更并按文件还原。 |
| **引擎（Engines）** | 独立开关并监控 `Codex` 与 `DSH` 运行时状态；支持一键安装、上游 `npm dist-tags` / GitHub Release 检查更新与卸载；管理 Codex 插件独立账号（登录 / 设备码 / 切号 / 导入本机）及 DSH 多服务商网关与连通性测活。 |
| **配置（Config）** | **分工方案切换器**：内置 **4 套开箱方案**（`双旗舰异构 flagship`、`多引擎并发流水线 balanced`、`保额度卸载 budget`、`主控 + DSH 互补 main-dsh`）并支持自定义方案新增、编辑、切换与删改；配置**算力消耗优先级**（按分工 / 主助手 / Codex / DSH）、**参数优先级**（配置优先 / 规则优先 / 对话优先）、单次**无输出空闲超时**（`10–3600` 秒或 `0` 禁用）与**防误改路径门禁**，保存时实时编译 `rules/AGENTS.md`。 |
| **统计（Stats）** | **Codex 账号额度总览**：实时展示 5 小时限额与周限额进度、重置倒计时与刷新周期重置卡，开启**重置自动唤醒**；同账号自动合并插件隔离目录与宿主机 `~/.codex/sessions` 消费账本并按 `session_id` 去重，不同账号严格隔离；提供历史周期估值热力图、Tokens 与活跃度分布，并在周额度触顶时自动保护性暂停外部 Codex 委派（重置后自动恢复）。 |

### 4. Antigravity 工作流自然绑定
- **`/plan` 计划阶段绑定**：编写实施计划时，为命中外部引擎职责的波次标注 `delegate_start`、`responsibility_id`、`backend`、`cd` 与局部验证命令，点击 `Proceed` 后顺滑交由对应引擎执行；小型直接调整自然留在主控。
- **`/swarm` 原生协同共存**：保留 `/swarm` 作为顶层协作看板，协调者或 worker 可随时将重型后端修复、并发排查或交叉审查经由 `delegate_start` 交给 `agy-hub`（使用 worker 各自隔离工作区作为 `cd`），UI、视觉验证与板内协调继续留在原生 Swarm。
- **`/teamwork` 多分支 Worktree 并发**：按职责矩阵拆出互不重叠的模块，传入独立 Git worktree 绝对路径与 `source="teamwork"` 并发改码；worker 仅执行局部类型检查与受影响单测，由主控合流后统一跑完整回归与实机验收。
- 详细分工原则、Prompt 模板与测试边界规范请参阅 [工作流与分工实战指南](docs/WORKFLOWS.md)。

### 5. 零轮询调度与中性容错机制
- **单次后台等待**：主控调用 `delegate_start` 后仅在宿主后台执行一次返回的 `wait_command`，凭 `task_id` 被动等待退出通知；绝不额外发起 `schedule` 定时轮询或重复 `wait`。
- **完整原文回读**：默认等待结束返回紧凑 JSON 收据，完整报告直接读取 `final_output_path` 或运行 `cli.mjs result <run_id>`，追问或返工复用同一 `SESSION_ID`。
- **中性策略与有界澄清**：若良性本地工程任务遭上游策略过滤器误拦，允许补充技术范围与收敛目标文件（最多 2 次尝试）；仍被拦截则暂停并向用户汇报，只读审计类任务可回退至主控本地完成。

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

安装器会自动完成：
1. 下载纯 JS 轻量发布包并部署至 `~/.gemini/config/plugins/agy-hub`；
2. 若检测到旧版 `~/.gemini/config/plugins/agy-codex` 与历史数据，自动执行一次性幂等迁移并补全账本与快照；
3. 按需从上游 npm 拉取 `Codex CLI` 与 `精简无头 DSH CLI`（尊重本机 npm 镜像源配置）。

---

## 三步快速上手

1. **初始化引擎**：打开 Antigravity 侧边栏 **Agy Hub -> 引擎**，安装所需 CLI；使用 Codex 时点击 **登录账号** 或 **导入本机**，使用第三方大模型时在 **DSH -> 服务商** 中添加 API 网关。
2. **选择分工方案**：切换至 **配置** 页签，从 4 套内置分工方案中任选其一（默认 `双旗舰异构`），按需开启**重置自动唤醒**或修改无输出超时，系统会自动编译生效 `rules/AGENTS.md`。
3. **开始协同研发**：正常在主对话中使用 `/plan`、`/swarm`、`/teamwork` 或直接提出复杂任务；也可切回 **会话** 页签底部输入框直接向 Codex / DSH 发起独立会话。

---

## MCP 工具、CLI 与 Hook 速查

| 入口 | 名称 / 子命令 | 用途 |
| :--- | :--- | :--- |
| **MCP 工具** | `delegate_start` / `delegate` / `delegate_wait` | 后台启动任务（配合 `wait_command`）、同步执行短任务、无 Shell 环境阻塞等待 |
| **MCP 工具** | `delegate_doctor` / `delegate_stats` | 实时诊断双 CLI 就绪度与可用模型目录；统计耗时、来源与失败分布 |
| **CLI 命令** | `cli.mjs wait \| result \| worker \| migrate \| runtime \| doctor \| --version` | 零轮询等待、导出完整 `.final.md` 原文、运行时安装升级与健康自检 |
| **Hook 钩子** | `agy-hub-path-guard` | 可选编辑前路径门禁（仓库默认 `enabled: false`，可在 **配置** 页签联动 `strict_guard`） |

完整参数 Schema、环境变量列表、数据目录布局与故障排查请查看 [CLI / MCP 与配置参考手册](docs/REFERENCE.md)。

---

## 本地开发与构建

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run build:release
```

- `npm run typecheck`：并行检查核心 (`tsconfig.json`)、Sidecar 后端 (`sidecars/agy-hub/tsconfig.json`)、Sidecar 前端 (`sidecars/agy-hub/tsconfig.web.json`) 与构建脚本 (`scripts/tsconfig.json`)。
- `npm test`：自动编译完整构建产物后运行全量 Node 原生测试套件。
- `npm run build:release`：执行发布级完整性与零依赖哨兵校验，生成 `release/agy-hub.zip`、`release/agy-hub-v<version>.zip` 与 `release/SHA256SUMS.txt`。

## 开源许可

[MIT License](LICENSE) — Copyright (c) 2026 Aoike123
