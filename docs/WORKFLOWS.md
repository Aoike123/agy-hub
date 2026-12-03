# Agy Hub 工作流与分工实战指南

<p>
  <a href="../README.md">← 返回首页</a> ·
  <a href="README_EN.md">English README</a> ·
  <a href="REFERENCE.md">CLI / MCP 与配置参考手册</a>
</p>

本指南介绍如何根据项目场景选择合适的分工方案，并在 Antigravity 的 **`/plan`**、**`/swarm`**、**`/teamwork`** 工作流及 Sidecar 面板中顺畅协同多引擎执行。

---

## 一、四套内置分工方案选型

在 Sidecar 面板 **配置（Config）-> 分工配置** 中，Agy Hub 内置了四套即选即用方案；任何手动增删或调整都会自动保留并在保存时实时编译写入 `rules/AGENTS.md`。

| 方案 ID | 面板名称 | 内置规则与默认归属 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **`flagship`**（默认） | **双旗舰异构** | `main-daily`（主控）<br>`complex-codex`（Codex · `workspace-write` · `high`）<br>`code-review`（Codex · `read-only` · `high`） | 日常全栈与 UI 由主控推进，复杂疑难 Bug、并发竞态与深度审查交给 Codex。 |
| **`balanced`** | **多引擎并发流水线** | `main-daily`（主控）<br>`core-codex`（Codex · `workspace-write` · `high`）<br>`parallel-dsh`（DSH · `workspace-write` · `high`）<br>`research-offload`（DSH · `read-only` · `medium`） | 多模块并行开发：主控定契约并合流，Codex 攻核心与审查，DSH 并行写模块与扫库。 |
| **`budget`** | **保额度卸载** | `frontend-ui`（主控）<br>`backend-dsh`（DSH · `workspace-write` · `high`）<br>`research-offload`（DSH · `read-only` · `medium`）<br>`code-review`（Codex · `read-only` · `high`） | 保护主模型与 Codex 周额度：常规业务与扫库走 DSH 第三方池，Codex 专盯关键 Review。 |
| **`main-dsh`** | **主控 + DSH 互补** | `main-core`（主控）<br>`review-dsh`（DSH · `read-only` · `high`）<br>`parallel-dsh`（DSH · `workspace-write` · `high`）<br>`research-offload`（DSH · `read-only` · `medium`） | 无 Codex 或 Codex 额度暂停期：主控包办核心攻坚与视觉，DSH 承担异构复核与扫库卸载。 |

> **自定义方案与算力消耗优先级**：
> - 方案切换器支持 **新增、切换、重命名、删除** 个人自定义方案，切换预置套餐时也不会覆盖已保存的自定义方案。
> - **算力消耗优先级（按分工 / 主助手 / Codex / DSH）** 可根据各引擎当前额度动态切换倾向；若切往某个当前没有已启用场景的分组，面板会安全回退为「按分工」。
> - 当 Codex 周额度达到 100% 触顶暂停时，系统会自动把规则切换到额度暂停状态并在重置后自动恢复你最近保存的规则。

---

## 二、常用工作流绑定实战

### 1. `/plan`：计划期绑定执行路由

当任务复杂度较高、需要先审阅 `implementation_plan.md` 再点击 `Proceed` 时：

1. **计划标注**：对命中外部引擎职责的波次或步骤，直接在计划中写明建议路由（例如：`delegate_start` + `responsibility_id="complex-codex"` + 目标 `cd` + 局部验收命令），避免审批通过后执行阶段无意识退回主控手动逐文件改动。
2. **自然分流**：UI 布局交互、简单文案/配置微调以及合流收口，自然留在 Antigravity 主控执行。
3. **审批即执行**：点击 `Proceed` 后，执行阶段按计划标注逐波调用 `delegate_start` 并发推进，主控专心负责协调、合流验证与交付验收。

---

### 2. `/swarm`：与原生 Swarm 协作共存

启用 `/swarm` 时，Agy Hub 不替代原生协作看板，而是作为底层并发专业算力池与之共存：

- **保持顶层看板结构**：UI 调整、浏览器实机检查与任务板内协同继续由原生 Swarm worker 负责。
- **按需外派专业单元**：协调者或持有隔离工作区（`share` / `branch`）的 worker，遇到复杂并发定位、算法重构或只读深度审计时，可直接调用 `delegate_start` 并传入**该 worker 自身工作区的绝对路径**作为 `cd`。
- **防文件碰撞**：多个并行改码单元（无论原生 worker 还是外部引擎）不要同时修改同一批文件；外部并行改码建议显式标记 `source="teamwork"` 便于在面板中追踪筛选。

---

### 3. `/teamwork`：多模块 Git Worktree 并行流水线

当一个大型需求可以拆分为互不重叠的子模块同时推进时，建议采用标准 Worktree 流水线：

```mermaid
sequenceDiagram
  participant Main as "Antigravity 主控"
  participant WT1 as "Worktree A (DSH / parallel-dsh)"
  participant WT2 as "Worktree B (Codex / core-codex)"
  participant CR as "Read-only Audit (code-review)"

  Main->>Main: "定清架构契约、接口签名与文件边界"
  par "并发派单 (source=teamwork)"
    Main->>WT1: "delegate_start(cd=wt_a, PROMPT + 局部单测)"
    Main->>WT2: "delegate_start(cd=wt_b, PROMPT + 局部单测)"
  end
  WT1-->>Main: "wait_command 退出通知 (JSON 收据)"
  WT2-->>Main: "wait_command 退出通知 (JSON 收据)"
  Main->>Main: "核对 changed_files 并合流分支"
  Main->>CR: "delegate_start(sandbox=read-only, diff 交叉审查)"
  CR-->>Main: "仅回传 P0/P1 与缺失验证风险"
  Main->>Main: "主控统一跑全量快测、构建与实机验收"
```

**关键操作要点**：
- 为每个并行改码 worker 分配独立 Git worktree 绝对路径作为 `cd`，传入 `source="teamwork"` 与匹配的 `responsibility_id`。
- **Test Scope Isolation**：Worktree 只隔离文件目录，**不隔离本机端口或共享状态**。因此并发 worker 只能运行 prompt 中指定的局部 `typecheck` 和单文件/受影响测试，禁止启动占用端口的服务或跑完整慢速 E2E。
- 合流后统一由主控执行一次构建、完整快速测试和实机冒烟。

---

## 三、高效 Prompt 写法与测试边界

### 1. 精炼英文工程 Prompt 结构

推荐主控给外部引擎下发任务时使用精炼英文工程术语描述技术细节（中文对话末尾附加 `Reply in Chinese.`），只提供**目标、契约不变量、允许/禁止路径、局部验收命令**，避免把大段源码直接塞入 Prompt：

```text
Fix lock-order inversion in session lease renewal without changing public exports.

Scope & invariants:
- Edit only: src/core/session-lease.ts, tests/session-lease.test.cjs
- Preserve acquire -> state -> renew lock ordering and cancel timers before release.
- Add 1 minimal Red->Green regression test covering concurrent renew + release.

Local checks (run only these):
- npm run typecheck
- node --test tests/session-lease.test.cjs

Reply in Chinese.
```

### 2. 风险导向测试与中性容错规则

- **精简测试原则（拒绝 Test Slop）**：纯 UI 样式或静态文案调整跳过单元测试；修非显而易见的 Bug 或核心状态/并发边界改动时，补 **1 条最小 Red->Green 行为用例**；不放宽已有断言，不越界修改无关历史失败。
- **零轮询等待规范**：每次 `delegate_start` 后仅在后台执行一次返回的 `wait_command`，凭 `task_id` 等退出通知，绝不使用 `schedule` 或重复 `wait` 轮询；返工追问始终携带原 `SESSION_ID` 复用上下文缓存。
- **2 轮止损与上游误拦澄清**：同一子任务连续阻塞或返工超过 2 轮即暂停并向用户汇报原因与可选方案；若良性本地工程任务意外命中上游策略过滤，可收窄目标文件并补充纯技术范围澄清（最多 2 次），仍被拦截则暂停汇报（只读审计可回退主控本地完成）。

---

## 四、Sidecar 面板直连派活日常用法

- **直接新建会话（零主模型消耗）**：切至 **会话 -> + 新建会话**，输入框会自动绑定当前宿主工作区；选中目标引擎、模型、思考深度与单次权限即可直接向 `Codex` 或 `DSH` 发任务。
- **详情页追问联动**：在任务详情底部输入框直接追问后续修改；未锁定思考深度时，选择器会自动随当前历史轮次同步切换。
- **变更文件审查与按文件还原**：点击详情底部操作栏右侧 **文件审查** 抽屉，可查看本轮改动文件状态与 Diff，并对误改文件一键单独还原。
