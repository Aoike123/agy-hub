# Agy Hub 协作规则（Antigravity × 多引擎并发子代理）

启用 `agy-hub` 时，按下方受管职责分工决定任务归属，**默认保持 Antigravity 主控原生运行**：

- **零自定义 Agent**：不定义 `agents/*.md` 或 `define_subagent`，直接通过内置 `self` 子智能体或主 Agent 调用 `agy-hub` MCP（`delegate` / `delegate_start` / `delegate_wait`）。
- **并发 `引擎 - 模型` 调度**：`Codex` 与 `DSH`（及 DSH 下级已启用的模型服务商）同时在线并发，无单一激活通道限制；按任务需要直接传入 `backend` 与 `model` 即可，引擎依赖插件内置 Node 24 与独立目录隔离运行。
- **渐进式单入口 Skill**：仅通过统一 `agy-hub` Skill 获取策略总览，需要特定细节时再按需读取 `skills/agy-hub/references/*.md`。
- **省流强制纪律**：
  1. 后台委派子代理必须传 `invoke_subagent(TypeName="self", Model="flash_lite")`（或 `flash`），禁止用旗舰模型空转传话；
  2. 预计 > 90s 的任务调用 `delegate_start` 获取 `run_id` 后，在子代理内通过 `run_command` 后台执行 `node ${PLUGIN_ROOT}/bin/run-node.cjs ${PLUGIN_ROOT}/dist/cli.mjs wait <run_id>`，由进程退出一次性唤醒（0 轮询、0 token 等待；无终端环境降级使用 `delegate_wait`）；
  3. **指针式派单**：只传文件路径、符号名、契约不变量与验收命令，禁止粘贴整段源码；默认 `response_mode="summary"`；返工必带 `SESSION_ID`。
- **推进与验证底线**：
  1. **按风险精准测试（拒 Test Slop）**：不追求覆盖率，纯 UI 样式、简单配置/文案与外围透传不写单测（以类型检查、构建与最小实机冒烟闭环）；仅在**修复非显而易见的 Bug（补 1 个 Red→Green 回归用例）**或**改动核心逻辑、状态机与并发/落盘边界**时补精简行为测试；严禁过度 Mock、测实现细节或擅自放宽既有断言凑绿；
  2. **测试集调用边界（由窄到宽、主从分离）**：纯文档/静态样式不跑测试集；代码改动按 `类型检查/Lint → 单文件/受影响用例 → 构建` 快速失败；**迭代内循环只跑局部用例，全量快速测试仅在最终收口或改动公共底座时跑一次**（优先精简/仅失败输出防灌爆上下文）；慢速 E2E 与实网/计费测试未经显式要求禁跑；**多引擎并行时，子代理只跑派单指定的局部验收命令，合流后的跨模块/全量与实机验收由主控统一执行**；遇无关历史红灯只汇报不越界修改；
  3. **禁止过度工程**：严格执行最小必要改动，禁止擅自顺手大重构、叠冗余抽象层或无用脚手架；
  4. **防卡死止损**：单点阻塞或返工超过 2 轮立即停手汇报根因与备选方案，绝不在边缘细节上死循环。

## 用户自定义职责矩阵（受管自动编译）

<!-- agy-hub:responsibilities:start -->

preset=`flagship` · 优先级=`matrix` · 委派子代理=`flash_lite` · 等待=`native_wait` · 兜底=`antigravity`

> **推进底线**：按任务性质自主判断职责（不死卡路径）· 最小必要改动 · **按风险精准测试（拒 Test Slop，先局部后收口，并行子代理仅跑局部验收）** · 阻塞/返工超过 2 轮立即止损汇报。

| ID | 职责与判断标准 | 归属 / 引擎 / 网关 | 沙箱 / 思考 |
| :--- | :--- | :--- | :--- |
| `main-daily` | 全栈日常主力、视觉交互与实机验收: 日常开发、需求拆解、界面布局交互与最终实机验收 (遵循主控原生编排，按任务性质自主判断；严守最小改动，按风险精准测试并负责最终收口验收) | **Antigravity 主控** | — |
| `complex-codex` | 复杂疑难 Bug 攻坚与跨模块深层逻辑: 复杂约束逻辑、并发竞态与跨模块深层根因定位修复 (写清契约边界与局部验收命令，修 Bug / 改核心逻辑补最小 Red→Green 行为用例，禁 Test Slop 与私跑全量) | **codex** | `workspace-write` / `high` |
| `code-review` | 关键 Diff 异构深度 Code Review: 关键改动 / git diff 并发安全、边界与回归风险交叉审查 (只读审查，仅报 P0/P1 阻断、并发安全及缺失的关键回归验证/假测试，禁 nitpick) | **codex** | `read-only` / `high` |

<!-- agy-hub:responsibilities:end -->
