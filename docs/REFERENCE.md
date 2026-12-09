# Agy Hub 进阶配置与开发者参考手册

<p>
  <a href="../README.md">← 返回首页</a> ·
  <a href="README_EN.md">English README</a> ·
  <a href="WORKFLOWS.md">实用玩法</a> ·
  <a href="RESPONSIBILITY_GROUPS.md">职责配置组指南</a>
</p>

> **读者说明**：如果你只是日常使用 Agy Hub，直接通过侧边栏「配置」和「引擎」页面可视化操作即可；本页主要面向需要深度定制环境变量、排障或参与本地开发构建的进阶用户与开发者（对应 **`v1.10.0`**）。

---

## 一、MCP 工具参考（`agy-hub_mcp`）

配置文件：[mcp_config.json](../mcp_config.json)（Server 键名为 `mcp`，运行时自动拼接为 `agy-hub_mcp`），默认启用 `AGY_HUB_DEFAULT_SANDBOX=workspace-write`、`AGY_HUB_TIMEOUT_SECONDS=600`。

### 1. `start` 与 `run`（兼容旧别名 `delegate_start` / `delegate`）

- `start`：立即写入 pending 记录并在后台拉起独立 worker，返回 `run_id`、`wait_command` 与状态摘要；适合所有中长任务与并行调度。
- `run`：同步阻塞直至任务结束；适合极短的本地检查。

| 参数 | 类型 | 必填 | 可选值 / 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `PROMPT` | `string` | 是 | 非空 | 任务指令（推荐精炼英文工程描述，中文对话附 `Reply in Chinese.`）。 |
| `cd` | `string` | 是 | 已存在目录绝对路径 | 目标工作区或独立 Git worktree 根目录。 |
| `backend` | `string` | 否 | `""` \| `"auto"` \| `"codex"` \| `"dsh"` | 指定执行引擎；省略则按职责矩阵或优先级匹配。 |
| `responsibility_id` | `string` | 否 | 职责规则 `id` | 继承对应职责的引擎、网关、模型、权限、思考深度与路径约束。 |
| `gateway` | `string` | 否 | `gateways.json` 中的网关 `id` | 指定 DSH / Responses 网关。 |
| `model` | `string` | 否 | 模型标识 | 可选覆盖模型；若命中的职责规则已绑定模型，以规则为准。 |
| `reasoning_effort` | `string` | 否 | `none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` \| `ultra` | 覆盖推理深度（受 `param_priority` 策略控制）。 |
| `sandbox` | `string` | 否 | `read-only` \| `workspace-write` \| `danger-full-access` | 沙箱写入权限。 |
| `SESSION_ID` | `string` | 否 | — | 传入历史 `SESSION_ID` 复用上下文继续返工或追问。 |
| `response_mode` | `string` | 否 | `"summary"`（默认，约 1500 字符）\| `"full"` | 决定结果与 waiter 内联返回长度；完整答案始终保存在 `final_output_path`。 |
| `timeout_seconds` | `number` | 否 | `0` 或 `10–3600`（默认 `600`） | **无输出空闲超时**（流式输出持续不断连）；设 `0` 表示禁用超时。 |
| `source` | `string` | 否 | `"delegate"` \| `"dsh"` \| `"codex"` \| `"teamwork"` | 调用来源标签，供 Sidecar 面板筛选与统计分类。 |
| `conversation_id` | `string` | 否 | — | Antigravity 主对话 ID，用于在侧边栏「本对话」视图聚合分组。 |
| `title` | `string` | 否 | 最长 40 字符 | 短任务标题。 |
| `skip_git_repo_check` | `boolean` | 否 | `true` | 是否允许在非 Git 仓库目录运行。 |
| `return_all_messages` | `boolean` | 否 | `false` | 是否随结果返回完整中间消息列表。 |
| `yolo` | `boolean` | 否 | `false` | 在隔离环境中跳过交互式沙箱审批。 |
| `image` | `string[]` | 否 | — | 附带本地图片路径数组。 |

> **MCP 版本热感知保护 (`stale_mcp`)**：当磁盘已更新插件版本而当前常驻 MCP 进程仍为旧版本时，`run` / `start` 会拒绝启动新任务并返回 `error_code: "stale_mcp"`；等待当前活跃任务完成后，在 Antigravity 中重载 `agy-hub_mcp` 连接或重启 Antigravity 即可加载新版本。

### 2. `wait`（兼容旧别名 `delegate_wait`）

仅用于**无宿主终端且尚未启动 `wait_command`** 的场景：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `run_id` | `string` | 是 | — | `start` 返回的 `run_id`。 |
| `wait_seconds` | `number` | 否 | `120`（范围 `1–1800`） | 最长阻塞等待秒数；若超时未完成则返回当前 `running` 状态与相同 `run_id`。 |
| `response_mode` | `string` | 否 | 继承启动设置 | 可覆盖为 `"summary"` 或 `"full"`。 |

### 3. `doctor` & `stats`（兼容旧别名 `delegate_doctor` / `delegate_stats`）

- `doctor`：`{ refresh?: boolean }` — 检查双 CLI 就绪度、可用模型目录 (`models_catalog`)、已启用网关、运行中 MCP 版本与磁盘插件版本一致性；`refresh=true` 强制向 npm/GitHub 拉取最新版本检查。
- `stats`：`{ limit?: number (1–500, 默认 20), source?: string, backend?: "codex" | "dsh", gateway?: string }` — 查询统计摘要与近期失败记录。

---

## 二、CLI 命令参考（`dist/cli.mjs`）

通过 `node bin/run-node.cjs dist/cli.mjs <command>` 调用（即使在 Electron 宿主中也会自动选取标准 `Node.js >= 20`）：

| 子命令 | 用法与参数 | 说明与退出码 |
| :--- | :--- | :--- |
| `wait` | `wait <run_id> [--timeout s] [--poll-ms 250] [--full \| --receipt] [--data-dir path]` | 阻塞等待任务结束并输出 JSON；`0` 成功、`1` 任务失败、`124` 等待超时（JSON 带 `wait_timed_out: true`）。 |
| `result` | `result <run_id> [--data-dir path]` | 无损输出对应 `.final.md` 完整原文（兼容历史任务与旧版记录迁移恢复）。 |
| `worker` | `worker`（内部使用，通过 `stdin` 接收 JSON 请求） | 独立后台工作进程入口，负责构建隔离 HOME 并执行对应后端。 |
| `migrate` | `migrate` | 手动触发一次从旧版 `agy-codex` 到 `agy-hub` 的幂等迁移。 |
| `runtime` | `runtime <status\|install\|upgrade\|upgrade-all\|remove> [codex\|dsh\|all] [--json]` | 检查、安装、更新或卸载受管 CLI 运行时（暂存校验、失败自动保留原版）。 |
| `doctor` | `doctor [--refresh]` | 在命令行直接输出完整诊断 JSON，诊断正常返回 `0`，存在问题返回 `1`。 |
| `--version` / `-v` | `--version` | 读取并打印当前 `plugin.json` 版本号。 |

---

## 三、配置优先级与环境变量全表

### 1. 参数优先级 (`param_priority`)

在 **配置 -> 执行设置 -> 参数优先级** 中可选三种解析模式：
- **`panel`（配置优先，默认）**：面板全局锁定的默认模型 / 思考深度直接生效。
- **`role`（规则优先）**：命中的职责矩阵规则配置优先于面板全局默认值。
- **`call`（对话优先）**：单次会话或工具调用参数（`model` / `reasoning_effort`）优先于规则与全局配置。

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
| `AGY_HUB_DEFAULT_REASONING_EFFORT` | 默认思考深度后备值（若未设定且 `config.toml` 有值则兼容读取）。 |
| `AGY_HUB_DEFAULT_SANDBOX` | 默认沙箱权限（`mcp_config.json` 中默认设 `workspace-write`）。 |
| `AGY_HUB_TIMEOUT_SECONDS` | 无输出空闲超时后备秒数（`mcp_config.json` 中默认设 `600`）。 |
| `AGY_HUB_REASONING_SUMMARY` | 推理摘要级别（`auto` / `concise` / `detailed` / `none`，默认 `detailed`）。 |
| `AGY_HUB_GUARD_DIRS` | 逗号分隔的默认防误改保护目录（默认 `backend,server,api,migrations`）。 |
| `AGY_HUB_PARAM_PRIORITY` | 参数优先级后备值（`panel` / `role` / `call`）。 |
| `AGY_HUB_LOCK_MODEL` / `AGY_HUB_LOCK_EFFORT` | 是否默认锁定全局模型或思考深度。 |
| `AGY_HUB_AUTO_UPDATE_ENGINES` | 是否自动检查并更新 CLI 运行时（默认 `true`）。 |
| `AGY_HUB_SANDBOX_NETWORK_ACCESS` | 全引擎 `workspace-write` 沙箱下是否允许联网，同时作用于 Codex 与 DSH 联网工具（默认 `true`，向下兼容旧环境变量 `AGY_HUB_CODEX_NETWORK_ACCESS`）。 |
| `AGY_HUB_MCP_AUTO_APPROVE` | 默认模式（Request Review / Auto）下 `PreToolUse` Hook 自动放行 `agy-hub_mcp` 工具调用的策略（`safe` 默认 / `readonly` / `off`；`danger-full-access` 始终保持人工确认）。 |
| `AGY_HUB_DSH_RETRY_BASE_MS` | DSH 瞬态重试基础退避毫秒数（默认 `1500`）。 |
| `AGY_HUB_DSH_RETRY_MAX_DELAY_MS` | DSH 重试单次退避上限毫秒数（默认 `15000`）。 |
| `AGY_HUB_WAIT_DEADLOCK_LIMIT` | DSH 子代理 `wait_agent` 死锁熔断连续无进展次数阈值。 |
| `AGY_HUB_WAIT_DEADLOCK_MS` | DSH 子代理 `wait_agent` 死锁熔断无进展等待时长阈值（毫秒）。 |

---

## 四、数据目录布局与安全边界

插件数据默认存放于 `~/.gemini/antigravity/plugin_data/agy-hub/`：

```text
~/.gemini/antigravity/plugin_data/agy-hub/
├── config.json                 # 全局执行配置、超时间隔与面板开关
├── gateways.json               # DSH / Codex 网关配置与模型列表
├── secrets.json                # API 密钥存储（权限 0o600，绝不输出到日志）
├── responsibilities.json       # 分工规则、自定义方案与优先级配置（兼容保守/双引擎等旧预设名映射）
├── history.jsonl               # 历史任务索引（文件锁安全写入与恢复）
├── runs/
│   ├── <run_id>.jsonl          # 单次运行完整事件流
│   └── <run_id>.final.md       # 完整无截断的最终交付报告
├── active/ & pending/          # 活跃与排队中的任务锁及等待状态
├── runtimes/                   # 受管 Codex CLI 与精简无头 DSH CLI
├── homes/                      # 引擎认证态（如 Codex OAuth 凭据与 config.toml）
└── isolated_homes/             # 按 <backend>/<gateway_id> 隔离的运行时 HOME
```

- **路径门禁钩子（`agy-hub-path-guard`）**：仓库内置 [hooks.json](../hooks.json) 默认关闭 (`"enabled": false`)；在面板 **配置** 中开启或为职责规则启用「防误改保护」时，会自动同步更新，拦截主控对受保护目录执行 `edit_file` / `write_file` 等直接编辑操作。

---

## 五、常见问题排查（FAQ）

<details>
<summary><strong>1. 调用 start 提示 <code>stale_mcp</code>（运行版本与磁盘版本不一致）怎么办？</strong></summary>

说明插件刚更新但当前 Antigravity 宿主里的 MCP 进程还是旧版。等手头活跃子任务结束后，在 Antigravity MCP 管理中重载 `agy-hub` 连接，或直接重启 Antigravity 即可恢复。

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

<details>
<summary><strong>5. 如何从旧版 <code>agy-codex</code> 迁移历史记录与设置？</strong></summary>

安装脚本和首次启动会自动检测 `~/.gemini/antigravity/plugin_data/agy-codex` 并执行一次性幂等迁移；若历史目录是在迁移后才手动拷入，重新打开插件或执行 `node bin/run-node.cjs dist/cli.mjs migrate` 会自动补全。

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
