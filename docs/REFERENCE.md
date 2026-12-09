# Agy Hub 进阶配置与开发者参考手册

<p>
  <a href="../README.md">← 返回首页</a> ·
  <a href="README_EN.md">English README</a> ·
  <a href="WORKFLOWS.md">实用玩法</a> ·
  <a href="RESPONSIBILITY_GROUPS.md">职责配置组指南</a>
</p>

> **读者说明**：如果你只是日常使用 Agy Hub，直接通过侧边栏「配置」和「引擎」页面可视化操作即可；本页主要面向需要深度定制环境变量、排障或参与本地开发构建的进阶用户与开发者（对应 **`v2.1.0`**）。

---

## 一、MCP 工具参考（`agy-hub_mcp`）

配置文件：[mcp_config.json](../mcp_config.json)（Server 键名为 `mcp`，运行时自动拼接为 `agy-hub_mcp`），默认启用 `AGY_HUB_DEFAULT_SANDBOX=workspace-write`、`AGY_HUB_TIMEOUT_SECONDS=600`。统一提供 5 个工具：`dispatch`、`send`、`board`、`doctor`、`stats`。

### 1. `dispatch`

立即派发单个任务或一次批量并行波次（`tasks: [...]`）。多条并发写任务会自动隔离到独立 Git worktree 中执行（自动同步脏工作区并链接 `node_modules` / `.venv` / `venv` 等依赖目录），并返回 1 条聚合 `wait_command` 供宿主后台等待。

| 参数 | 类型 | 必填 | 可选值 / 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | `string` | 单任务时必填 | 非空 | 任务指令（可直接使用当前对话语言撰写，无需强制翻译成英文）。 |
| `tasks` | `array` | 批量时必填 | 1–16 项任务对象数组 | 并发波次列表；每项必填 `prompt`，支持 `name`、`from`、`responsibility_id`、`backend`、`gateway`、`model`、`reasoning_effort`、`sandbox`、`verify`、`allowed_paths`、`workspace`、`response_mode`、`timeout_seconds`、`title`、`return_all_messages`、`browser`、`subagent`、`image`。 |
| `name` | `string` | 否 | `^[a-z0-9][a-z0-9_-]{0,31}$` | 单任务时的 worker 名称（保留字 `all` / `host` 不可用）。 |
| `wave_id` | `string` | 否 | — | 可选将新任务追加到已有波次。 |
| `goal` / `contract` | `string` | 否 | — | 波次共享目标与契约说明（自动注入所有 worker 上下文）。 |
| `context_files` | `string[]` | 否 | 工作区内相对/绝对路径 | 随波次上下文附带的共享参考文件（总计上限 16 KiB，越界路径会被拦截）。 |
| `cd` | `string` | 否 | 已存在目录绝对路径 | 目标仓库或工作区根目录；省略时由 `PreToolUse` Hook 自动注入当前宿主工作区路径。 |
| `workspace` | `string` | 否 | `"auto"`（默认）\| `"inherit"` \| `"worktree"` | 工作区隔离策略；`"auto"` 在同批 ≥2 条可写任务时自动创建独立 worktree。 |
| `backend` | `string` | 否 | `""` \| `"auto"` \| `"codex"` \| `"dsh"` | 指定执行引擎；省略则按职责矩阵或优先级匹配。 |
| `responsibility_id` | `string` | 否 | 职责规则 `id` | 继承对应职责的引擎、网关、模型、权限、思考深度与路径约束。 |
| `gateway` | `string` | 否 | `gateways.json` 中的网关 `id` | 指定 DSH / Responses 网关。 |
| `model` | `string` | 否 | 模型标识 | 可选覆盖模型。 |
| `reasoning_effort` | `string` | 否 | `none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` \| `ultra` | 覆盖推理深度。 |
| `verify` | `string` | 否 | `"none"` 或单条局部检查命令 | 控制 worker 验证指令（`"none"` 不跑验证直接交付；省略时按规则 `verify_mode` 与全局/作用域 `verification_policy` 决定）。 |
| `sandbox` | `string` | 否 | `read-only` \| `workspace-write` \| `danger-full-access` | 沙箱写入权限。 |
| `from` | `string[]` | 否 | 上游 worker 名或 `#seq` | 下游审查/接力任务传入上游 worker 名（如 `["worker-a"]`）或白板序号（`"#2"`），自动附带其隔离 worktree diff 或帖子内容。 |
| `allowed_paths` | `string[]` | 否 | 路径或通配符列表 | 限定允许改动的路径范围，结束后并在 `--receipt` 与 `board(merge)` 中校验越界文件。 |
| `response_mode` | `string` | 否 | `"summary"`（默认）\| `"full"` | 决定结果与回执内联摘要长度；完整答案始终保存在 `final_output_path`。 |
| `timeout_seconds` | `number` | 否 | `0` 或 `10–3600`（默认 `600`） | **无输出空闲超时**（流式输出持续不断连）；设 `0` 表示禁用超时。 |
| `source` | `string` | 否 | `"delegate"` \| `"dsh"` \| `"codex"` \| `"teamwork"` | 调用来源标签，供 Sidecar 面板筛选与统计分类。 |
| `conversation_id` | `string` | 否 | — | 宿主主对话 ID（省略时由 Hook 自动注入），用于在侧边栏「本对话」视图聚合分组。 |
| `title` | `string` | 否 | 最长 40 字符 | 短任务标题。 |
| `return_all_messages` | `boolean` | 否 | `false` | 是否随结果返回完整中间消息列表。 |
| `browser` | `boolean` | 否 | `false` | 在 `on_demand` 模式下为任务启用浏览器自动化。 |
| `subagent` | `boolean` | 否 | — | 覆盖底层引擎子代理工具开关。 |
| `image` | `string[]` | 否 | — | 附带本地图片路径数组。 |

> **Stdio MCP 自动热更新守护壳（`server.mjs` + `worker.mjs`）**：`dist/mcp/server.mjs` 作为轻量常驻守护进程维持宿主 stdio 长连接，并在后台拉起真实 MCP Worker（`dist/mcp/worker.mjs`）；当检测到磁盘 `plugin.json` 版本更新时，自动排空在途请求、重启新版 Worker 并重放 `initialize` / `notifications/initialized` 状态，同时向宿主发送标准 `notifications/tools/list_changed` 通知，实现升级后零 `stale_mcp` 无感热切换（仅在直接运行未托管 Worker 或热切换异常回退时才触发 `stale_mcp` 保护）。

### 2. `send`

按 worker 名称向**运行中**或**已结束**的子代理发送消息，用于中途纠偏（DSH 在线 steer）或完成后返工追问（自动复用原会话上下文，若原会话 ID 缺失则带摘要连续性重建）：

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `name` | `string` | 是 | 目标 worker 名称（与 `dispatch` 中的 `name` 一致）。 |
| `message` | `string` | 是 | 要发送的纠偏指令、补充约束或返工要求。 |
| `wave_id` | `string` | 否 | 目标波次 ID（省略时按 `conversation_id` / `cd` / `name` 解析）。 |
| `conversation_id` | `string` | 否 | 主对话 ID（省略时由 Hook 自动注入）。 |
| `cd` | `string` | 否 | 辅助解析波次的工作区路径。 |
| `sandbox` | `string` | 否 | 可选覆盖后续执行的沙箱级别（`read-only` / `workspace-write` / `danger-full-access`）。 |
| `from` | `string[]` | 否 | 可选附带上游 worker 名或 `#seq` 输出/diff。 |
| `response_mode` | `string` | 否 | `"summary"` 或 `"full"`。 |
| `timeout_seconds` | `number` | 否 | `0` 或 `10–3600`。 |

### 3. `board`

管理波次协作白板与隔离 worktree 生命周期：

| 参数 | 类型 | 必填 | 可选值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `action` | `string` | 是 | `status` \| `read` \| `post` \| `stop` \| `merge` \| `discard` | 查询进度、读白板、发协作帖、止损中止、干净合入主仓库或丢弃 worktree。 |
| `wave_id` | `string` | 否 | — | 目标波次 ID（省略时按当前上下文解析）。 |
| `name` | `string` | 视 action 而定 | — | 目标 worker 名称（`stop` / `merge` / `discard` 时用于定位具体 worker；`stop` 可省略或传 `"all"`）。 |
| `message` | `string` | `post` 时必填 | — | 发布到白板的共享契约或协作说明。 |
| `since` / `limit` | `number` | 否 | — | `read` 时按序号增量拉取（`since`）或限制返回条数（`limit`，1–200）。 |
| `force` | `boolean` | 否 | `false` | `merge` 时若存在 `allowed_paths` 越界改动默认拦截；显式传 `true` 可强制合流。 |
| `conversation_id` / `cd` | `string` | 否 | — | 主对话 ID / 工作区路径（`conversation_id` 省略时由 Hook 自动注入）。 |

> **`merge` 安全合流**：`board(action="merge")` 会先执行 `git apply --check --binary` 预检；若存在冲突则直接返回 `merge_conflict` 并保持主仓库与 worktree 原封不动，仅在干净合入后才清理对应 worktree。

### 4. `doctor` & `stats`

- `doctor`：`{ refresh?: boolean }` — 检查双 CLI 就绪度、可用模型目录 (`models_catalog`)、已启用网关、运行中 MCP 版本与磁盘插件版本一致性；`refresh=true` 强制向 npm/GitHub 拉取最新版本检查。
- `stats`：`{ limit?: number (1–500, 默认 20), source?: string, backend?: "codex" | "dsh", gateway?: string }` — 查询统计摘要与近期失败记录。

---

## 二、CLI 命令参考（`dist/cli.mjs`）

通过 `node bin/run-node.cjs dist/cli.mjs <command>` 调用（即使在 Electron 宿主中也会自动选取标准 `Node.js >= 20`）：

| 子命令 | 用法与参数 | 说明与退出码 |
| :--- | :--- | :--- |
| `wait` | `wait <run_id> \| --wave <wave_id> [--timeout s] [--poll-ms 250] [--full \| --receipt] [--data-dir path]` | 阻塞等待单任务或整波次（`--wave`）结束并输出 JSON；`--receipt` 返回精简结构化回执（含各 worker 状态、`changed_files`、越界文件校验、输出路径与恢复提示）。退出码：`0` 全部成功、`1` 存在失败、`124` 等待超时（带 `wait_timed_out: true`）。 |
| `result` | `result <run_id> [--data-dir path]` | 无损输出对应 `.final.md` 完整原文（兼容历史任务与旧版记录迁移恢复）。 |
| `worker` | `worker`（内部使用，通过 `stdin` 接收 JSON 请求） | 独立后台工作进程入口，负责构建隔离 HOME 并执行对应后端。 |
| `runtime` | `runtime <status\|install\|upgrade\|upgrade-all\|remove> [codex\|dsh\|all] [--json]` | 检查、安装、更新或卸载受管 CLI 运行时（暂存校验、失败自动保留原版）。 |
| `doctor` | `doctor [--refresh]` | 在命令行直接输出完整诊断 JSON，诊断正常返回 `0`，存在问题返回 `1`。 |
| `--version` / `-v` | `--version` | 读取并打印当前 `plugin.json` 版本号。 |

---

## 三、配置架构 v3、策略优先级与环境变量

### 1. 四层配置体系（Config v3）

- **基础设施配置（`config.json` v3）**：仅保留运行时基础设施、超时间隔与协同策略（`schema_version: 3`、`verification_policy`、`max_nesting_depth`、`worktree_policy`、`subagent_policy`、`browser_policy`、`sandbox_network_access` 等）。
- **验证纪律（`verification_policy`）**：支持 `minimal`（默认，对齐 `/swarm` 轻量策略：只跑指定局部检查，不额外堆砌防御性单测或全仓测试）、`risk_tested`（高风险改动允许按风险补 1 条最小行为用例）与 `off`（不注入额外验证纪律）。可被单条规则 `verify_mode`（`inherit` / `none` / `local_check` / `risk_test`）及派单参数 `dispatch.verify` 逐级细化。
- **嵌套护栏（`max_nesting_depth`）**：限制全局允许的最大嵌套深度的默认上限（`0–3`，默认 `1`），可通过环境变量 `AGY_HUB_MAX_DEPTH` 覆写。
- **叠加规范与作用域覆盖（`user_guidelines` & `scopes.json` v2）**：全局自定义附加规范 `user_guidelines`（`{ enabled, text }`，独立叠加于 `verification_policy` 下方）；`scopes.json` v2 支持工作区与会话级覆写 `template_id`、`usage_priority`、`verification_policy`、`worktree_policy` 与 `extra_guidelines`。

### 2. 环境变量参考

| 变量 | 用途 |
| :--- | :--- |
| `AGY_HUB_DATA_DIR` / `PLUGIN_DATA` / `ANTIGRAVITY_APP_DATA_DIR` | 覆盖插件数据存储根目录（默认 `~/.gemini/antigravity/plugin_data/agy-hub`，会自动排除不支持的 `sidecar_data` 路径）。 |
| `AGY_HUB_PLUGIN_ROOT` | 显式指定插件安装根目录。 |
| `AGY_HUB_NODE_BIN` | 显式指定本机标准 `Node.js >= 20` 可执行文件路径（跳过自动探测）。 |
| `AGY_HUB_CODEX_BIN` / `CODEX_BIN` | 覆盖受管 Codex CLI 可执行文件路径。 |
| `AGY_HUB_DSH_BIN` / `DSH_BIN` | 覆盖受管 DSH CLI 可执行文件路径。 |
| `CODEX_HOME` / `DSH_HOME` | 覆盖默认的隔离引擎主目录 (`homes/codex`、`homes/dsh`)。 |
| `AGY_HUB_DEFAULT_BACKEND` | 默认引擎后备值 (`auto` / `codex` / `dsh`)。 |
| `AGY_HUB_DEFAULT_GATEWAY` | 默认网关 ID 后备值。 |
| `AGY_HUB_DEFAULT_MODEL` | 默认模型后备值。 |
| `AGY_HUB_DEFAULT_SANDBOX` | 默认沙箱权限（`mcp_config.json` 中默认设 `workspace-write`）。 |
| `AGY_HUB_VERIFICATION_POLICY` | 全局验证纪律后备值（`minimal` 默认 / `risk_tested` / `off`）。 |
| `AGY_HUB_MAX_DEPTH` | 覆盖全局最大子代理嵌套深度上限（`0–3`，默认 `1`）。 |
| `AGY_HUB_WORKTREE_POLICY` | 全局 Git Worktree 并发隔离策略（`config.json` 中对应 `worktree_policy`，可选 `auto`（默认，同波次 ≥2 条可写任务自动隔离）\| `always`（所有可写任务均自动隔离）\| `off`（仅显式 `workspace: "worktree"` 时隔离））。 |
| `AGY_HUB_TIMEOUT_SECONDS` | 无输出空闲超时后备秒数（`mcp_config.json` 中默认设 `600`）。 |
| `AGY_HUB_REASONING_SUMMARY` | 推理摘要级别（`auto` / `concise` / `detailed` / `none`，默认 `detailed`）。 |
| `AGY_HUB_GUARD_DIRS` | 逗号分隔的默认防误改保护目录（默认 `backend,server,api,migrations`）。 |
| `AGY_HUB_AUTO_UPDATE_ENGINES` | 是否自动检查并更新 CLI 运行时（默认 `true`）。 |
| `AGY_HUB_SANDBOX_NETWORK_ACCESS` | 全引擎 `workspace-write` 沙箱下是否允许联网，同时作用于 Codex 与 DSH 联网工具（默认 `true`）。 |
| `AGY_HUB_MCP_AUTO_APPROVE` | 默认模式（Request Review / Auto）下 `PreToolUse` Hook 自动放行 `agy-hub_mcp` 工具调用的策略（`safe` 默认 / `readonly` / `off`：`doctor`/`stats` 及非 `merge` 的 `board` 操作在非 `off` 时放行；`board(action="merge")` 仅在 `safe` 下放行；`dispatch`/`send` 检查顶层及 `tasks[]` 的 `sandbox`，含 `danger-full-access` 时始终人工确认）。 |
| `AGY_HUB_DSH_RETRY_BASE_MS` | DSH 瞬态重试基础退避毫秒数（默认 `1500`）。 |
| `AGY_HUB_DSH_RETRY_MAX_DELAY_MS` | DSH 重试单次退避上限毫秒数（默认 `15000`）。 |
| `AGY_HUB_WAIT_DEADLOCK_LIMIT` | DSH 子代理 `wait_agent` 死锁熔断连续无进展次数阈值。 |
| `AGY_HUB_WAIT_DEADLOCK_MS` | DSH 子代理 `wait_agent` 死锁熔断无进展等待时长阈值（毫秒）。 |

---

## 四、数据目录布局与安全边界

插件数据默认存放于 `~/.gemini/antigravity/plugin_data/agy-hub/`：

```text
~/.gemini/antigravity/plugin_data/agy-hub/
├── config.json                 # 全局基础设施配置与协同策略（v3）
├── gateways.json               # DSH / Codex 网关配置与模型列表
├── secrets.json                # API 密钥存储（权限 0o600，绝不输出到日志）
├── responsibilities.json       # 宿主无关职责矩阵、user_guidelines 与自定义方案（v2）
├── scopes.json                 # 工作区/会话级策略覆写与额外规范（v2）
├── history.jsonl               # 历史任务索引（文件锁安全写入与恢复）
├── runs/
│   ├── <run_id>.jsonl          # 单次运行完整事件流
│   └── <run_id>.final.md       # 完整无截断的最终交付报告
├── waves/                      # 并行波次元数据与白板状态
├── worktrees/                  # 并发写自动隔离的 Git worktree 与 meta.json
├── active/ & pending/          # 活跃与排队中的任务锁及等待状态
├── runtimes/                   # 受管 Codex CLI 与精简无头 DSH CLI
├── homes/                      # 引擎认证态（如 Codex OAuth 凭据与 config.toml）
└── isolated_homes/             # 按 <backend>/<gateway_id> 隔离的运行时 HOME
```

- **路径门禁钩子（`agy-hub-path-guard`）**：仓库内置 [hooks.json](../hooks.json) 默认关闭 (`"enabled": false`)；在面板 **配置** 中开启或为职责规则启用「防误改保护」时，会自动同步更新，拦截主控对受保护目录执行 `edit_file` / `write_file` 等直接编辑操作。

---

## 五、常见问题排查（FAQ）

<details>
<summary><strong>1. 插件热更新或极少数情况下出现 <code>stale_mcp</code> 怎么办？</strong></summary>

`v2.0.0` 起 `dist/mcp/server.mjs` 已作为 Stdio MCP 自动热更新守护壳运行，插件磁盘版本升级后会自动排空请求并无缝切换至新版 `dist/mcp/worker.mjs`（同时发出 `notifications/tools/list_changed`），正常无需手动重启。若因直接启动 Worker 或异常回退仍触发 `stale_mcp`，等手头活跃子任务结束后，在 Antigravity MCP 管理中重载 `agy-hub` 连接或重启宿主即可恢复。

</details>

<details>
<summary><strong>2. 提示找不到标准 Node.js (>= 20) 或在 Electron 环境下报错怎么办？</strong></summary>

`bin/run-node.cjs` 会依次探测 `AGY_HUB_NODE_BIN`、`process.execPath`、`PATH`、`NVM`、`fnm` 与系统默认安装目录；确保系统已安装标准 Node.js `>= 20`，或通过环境变量 `AGY_HUB_NODE_BIN` 显式指向 `node.exe` / `node`。

</details>

<details>
<summary><strong>3. 长耗时代码审计或深度重构中途触发超时怎么办？</strong></summary>

当前超时的判定口径为**连续无输出空闲超时**（只要子引擎有流式思考或输出就会自动保活）。对于极少见的长静默任务，可在 **配置 -> 单次超时** 将其调高至 `1200` / `1800` 秒，或在单次调用传入 `timeout_seconds: 0` 禁用超时。

</details>

<details>
<summary><strong>4. 为什么 Codex 统计数据合并了宿主机 <code>~/.codex</code> 但切号后清零？</strong></summary>

Agy Hub 通过解析登录账号 `account_id` 判定身份：当插件独立账号与宿主机 `~/.codex` 属于**同一账号**时，会自动合并 `~/.codex/sessions` 并按 `session_id` 去重，确保消费额度统计完整；当检测到**切换账号**时，则会严格隔离跨账号数据并重置本地周期账本以防串号。

</details>

---

## 六、本地开发与打包发布

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run build:release
```

- `npm run typecheck`：检查核心 (`tsconfig.json`)、Sidecar 后端 (`sidecars/agy-hub/tsconfig.json`)、Sidecar 前端 (`sidecars/agy-hub/tsconfig.web.json`) 与构建脚本 (`scripts/tsconfig.json`)。
- `npm test`：重新编译构建产物后运行全量 Node 原生测试套件。
- `npm run build:release`：校验插件清单与零依赖哨兵（含确认 `hooks.json` 默认关闭及无冗余运行时文件），打包生成 `release/agy-hub.zip`、`release/agy-hub-v<version>.zip` 与 `release/SHA256SUMS.txt`。
