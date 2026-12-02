# Agy Hub 协作规则（Antigravity × 多引擎并发子代理）

启用 `agy-hub` 时，按下方受管职责分工决定任务归属，**默认保持 Antigravity 主控原生运行**：

- **零自定义 Agent**：不定义 `agents/*.md` 或 `define_subagent`，直接通过内置 `self` 子智能体或主 Agent 调用 `agy-hub` MCP（`delegate` / `delegate_start` / `delegate_wait`）。
- **并发 `引擎 - 模型` 调度**：`Codex` 与 `DSH`（及 DSH 下级已启用的模型服务商）同时在线并发，无单一激活通道限制；按任务需要直接传入 `backend` 与 `model` 即可，引擎依赖插件内置 Node 24 与独立目录隔离运行。
- **渐进式单入口 Skill**：仅通过统一 `agy-hub` Skill 获取策略总览，需要特定细节时再按需读取 `skills/agy-hub/references/*.md`。
- **省流强制纪律**：
  1. 后台委派子代理必须传 `invoke_subagent(TypeName="self", Model="flash_lite")`（或 `flash`），禁止用旗舰模型空转传话；
  2. 预计 > 90s 的任务调用 `delegate_start` 获取 `run_id` 后，在子代理内通过 `run_command` 后台执行 `node ${PLUGIN_ROOT}/bin/run-node.cjs ${PLUGIN_ROOT}/dist/cli.mjs wait <run_id>`，由进程退出一次性唤醒（0 轮询、0 token 等待；无终端环境降级使用 `delegate_wait`）；
  3. **指针式派单**：只传文件路径、符号名、契约不变量与验收命令，禁止粘贴整段源码；默认 `response_mode="summary"`；返工必带 `SESSION_ID`。

## 用户自定义职责矩阵（受管自动编译）

<!-- agy-hub:responsibilities:start -->

preset=`balanced` · 委派子代理=`flash_lite` · 等待=`native_wait` · 兜底=`antigravity`

| ID | 职责与触发场景 | 路径范围 | 归属 / 引擎 / 网关 | 沙箱 / 思考 |
| :--- | :--- | :--- | :--- | :--- |
| `frontend-ui` | 前端 UI 布局与视觉样式: 页面布局、组件结构、HTML/CSS 视觉样式、界面打磨与浏览器实机验收 (严禁委派外部子代理) | **/*.css, **/*.scss, **/web/views/** | **Antigravity 主控** | — |
| `backend-core` | 后端逻辑 / API / 复杂状态机与重构: 后端接口、核心逻辑、并发控制、解析器、数据库迁移与跨文件重构 (写明契约不变量与验收命令) | backend/**, server/**, api/**, migrations/** | **auto** | `workspace-write` / `high` 🔒 |
| `debug-and-tests` | 疑难 Bug 闭环与测试补齐: 跨文件根因定位、测试-修复闭环与边界测试编写 (返工复用 SESSION_ID) | — | **auto** | `workspace-write` / `high` |
| `code-review` | 异构深度 Code Review: 关键改动 / git diff 并发、边界与回归风险交叉审查 (只读审查) | — | **auto** | `read-only` / `high` |

<!-- agy-hub:responsibilities:end -->
