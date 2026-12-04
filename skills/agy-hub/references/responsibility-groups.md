# Agy Hub 职责矩阵与降级配置组指南（AI 配置参考）

本文档面向负责帮用户设计、调整或排障 Agy Hub 分工策略的 AI 助手，说明 **降级组（`exclusive_group`）**、**四档算力模式（`usage_priority`）** 与 **异常自动降级（`auto_substitute`）** 的数据结构、生效规则与配置 SOP。

---

## 一、三层正交路由模型（核心心智）

Agy Hub 将职责配置拆成彼此正交的三层——任何改动都**不会破坏或篡改其他层的用户设置**：

1. **底层静态分工与组内顺位（`rules[]` + `exclusive_group` + `priority`）**
   - `antigravity` 规则：归属主助手直接处理（不参与外部引擎降级组）。
   - **降级组规则（同一 `exclusive_group` 下的多条 `subagent` 规则）**：同一场景按 `priority` **升序**排级（`#1 首选 → #2 备选 → #3 备选`）。每组顺位完全独立，互不干扰。
   - **独立职责规则（无 `exclusive_group` 的 `subagent` 规则）**：固定由单一设定引擎处理。
2. **顶层无损算力模式（`usage_priority`：`matrix` | `antigravity` | `codex` | `dsh`）**
   - 仅在编译与派发层（`resolveEffectiveRules()` / `compileAgentsRoutingBlock()`）生效，**绝不修改存储的 `rules` 或拖拽顺位**。切回 `matrix`（按分工）立即无损复原。
   - 若目标全力引擎（`codex` 或 `dsh`）当前关闭或触发配额暂停，有效算力模式自动临时回退为 `matrix`，待恢复后自动生效。
3. **异常兜底开关（`auto_substitute`：`true` | `false`）**
   - 当某组应生效的首选规则因引擎关闭或配额耗尽不可用时：`true` 自动顺延激活组内下一条可用备选（编译表标注 `↪ 替补`）；`false` 则阻断并报错，等待人工干预。

---

## 二、四档 `usage_priority` 实际生效对照表

| `usage_priority` | 降级组内生效规则（同一 `exclusive_group`） | 无配对独立规则（无 `exclusive_group`） | `AGENTS.md` 派发纪律与主助手语义 |
| :--- | :--- | :--- | :--- |
| **`matrix`（按分工）** | 严格按每组拖出的 `#1 → #2` 顺位选首条可用项（保留其指定模型/思考） | 原样按自身引擎、网关、模型、思考生效 | 命中矩阵规则必须通过 `delegate_start` 派发 |
| **`codex`（全力 Codex）** | 优先激活组内 **`backend="codex"`** 条目（保留其专配模型与思考，如 `gpt-6.2-astra`、`gpt-6.2-sol`）；若该组无可用 Codex 成员，则选中正常赢家并无损改道 Codex | 若非 `codex`，在生效层无损改道为 **`codex`（自动选模 · 思考默认）**，严格保留原 `sandbox`（如 `read-only`）、`path_globs` 与 `match_description` | 日常开发也优先走 `delegate_start(backend="codex")`，主控仅做决策、验收与显式指派放行 |
| **`dsh`（全力 DSH）** | 优先激活组内 **`backend="dsh"`** 条目（保留其专配模型与思考，如 `kimi-k3.1-pro`、`minimax-m4`）；若该组无可用 DSH 成员，则选中正常赢家并无损改道 DSH | 若非 `dsh`，在生效层无损改道为 **`dsh`（自动选模 · 思考默认）**，严格保留原 `sandbox`、`path_globs` 与 `match_description` | 日常开发也优先走 `delegate_start(backend="dsh")`，彻底保护主控与 Codex 额度 |
| **`antigravity`（全力主助手）** | 保留矩阵信息供参考，不强制拆派 | 不强制拆派 | 常规开发直接在主助手完成；仅用户显式要求特定引擎/网关/模型时才调用 `delegate_start` |

> **关键不变量**：跨引擎改道统一走 **自动-自动**（`gateway_id: ""`, `model: ""`, `reasoning_effort: ""`），防止把另一端独有的网关、模型名或思考档位（如 Codex 的 `ultra` 或 DSH 的 `max`）误传过去导致启动失败；而 `sandbox`（特别是审查/调研的 `read-only`）严格继承原规则。

---

## 三、配置文件与硬约束（禁止越过校验）

- **全局配置**：`<AGY_HUB_DATA_DIR>/responsibilities.json`（含全局 `rules`、`usage_priority`、`auto_substitute` 及 `custom_templates[]`）。
- **项目/会话作用域覆写**：`<AGY_HUB_DATA_DIR>/scopes.json`（按 `Session > Workspace > Global` 正交覆盖 `template_id` 与 `usage_priority`）。
- **受管规则注入区**：插件内 `rules/AGENTS.md` 中的 `<!-- agy-hub:responsibilities:start -->` 到 `end` 区间由核心程序自动编译覆盖，**禁止 AI 直接手改该区间文本**（手改会在下次保存或唤醒时被同步覆盖）。

### 字段与校验铁律
1. **`antigravity` 规则**：
   - 至少保留 **1 条 `enabled: true`** 的主助手规则（否则保存会被拒绝）。
   - `exclusive_group` 必须为空（主助手不加入降级组）；`sandbox` 固定 `'workspace-write'`、`reasoning_effort` 固定 `''`。
2. **`exclusive_group` 命名规范**：
   - 仅允许字母、数字、点、下划线和短横线（正则 `^[A-Za-z0-9._-]{1,128}$`），禁止 `.`、`..`、路径分隔符及 Windows 保留设备名（`CON`、`NUL`、`COM1` 等）。
3. **同组 `priority` 与安全边界**：
   - 同组内的 `priority` **尽量连续且互斥**（例如 `20`、`21`），组内调整顺位只需互换这两条规则的 `priority`，不要打乱其他组的基准区间（如主助手 `10`、攻坚 `20/21`、审查 `30/31`、独立调研 `40`）。
   - **同组内所有成员的 `sandbox` 必须按场景一致**：只读审查/审计组内，无论是 Codex 首选还是 DSH 备选，都必须全部设为 `'read-only'`，防止降级切换时意外放开写权限！
4. **运行分派对齐**：
   - 调用 `delegate_start(..., responsibility_id="hard-fix")` 时，若当前因「全力 DSH」或「Codex 配额暂停」而改由同组备选 `hard-fix-kimi` 接管，`runner.ts` 会自动将分派路由切换到当前生效的同组赢家，无需调用方手动改传 ID。

---

## 四、AI 协助用户配置的标准作业流（SOP）

当用户要求“帮我配一套分工方案 / 建一个降级组 / 优化多引擎协同”时，按以下 4 步执行：

1. **先查就绪模型（必做）**
   - 调用 `delegate_doctor` 查看当前真实可用的 Codex 模型、DSH 网关及已发现模型（以及各模型支持的 `reasoning_effort` 档位），**不要凭记忆捏造网关 ID 或模型名**。
2. **按场景拆分组，再配异构成员**
   - **主助手（1 条起步）**：负责需求拆解、契约边界、界面交互或统筹收口。
   - **高复杂度/高风险场景 → 配 2~3 级降级组**：让两款互补模型互为备选（例如攻坚组 `#1 Codex gpt-6.2-astra (max)` + `#2 DSH kimi-k3.1-pro (high)`；终审组 `#1 Codex gpt-6.2-sol (max, read-only)` + `#2 DSH minimax-m4 (max, read-only)`）。
   - **单引擎擅长或轻量常态任务 → 独立职责**：如常规实现或大仓只读调研（不加 `exclusive_group`），必要时一键切顶部「全力某引擎」即可统一改道。
3. **统一同步与持久化（禁止手拼受管 AGENTS.md）**
   - 修改已有方案或保存自定义模板时：
     - 通过 Sidecar API（`/api/responsibilities/save` 保存并应用全局、`/api/responsibilities/templates/save` 仅保存模板、`/api/scopes/bind` 绑定项目/会话作用域），或
     - 在仓库内开发调试时调用核心模块 `validateResponsibilityConfig` -> `saveResponsibilities` / `saveCustomTemplates`。
   - 若通过文件编辑或脚本更新配置，务必校验通过并触发 `syncStoredRoutingPolicy()`，确保 `rules/AGENTS.md` 与 `responsibilities.json` 一致。
4. **自检闭环**
   - 检查：是否保留至少 1 条启用主助手；各降级组内部是否同 `sandbox`（只读组全只读）；每个成员的模型与 `reasoning_effort` 是否在 `delegate_doctor` 就绪清单内；同一 `exclusive_group` 内无重复模型充当无意义备选。

---

## 五、最小标准 JSON 示例

```json
{
  "schema_version": 1,
  "preset": "custom",
  "usage_priority": "matrix",
  "auto_substitute": true,
  "fallback_owner": "antigravity",
  "rules": [
    {
      "id": "main-daily",
      "name": "主控协调与实机验收",
      "owner": "antigravity",
      "backend": "",
      "gateway_id": "",
      "model": "",
      "reasoning_effort": "",
      "sandbox": "workspace-write",
      "priority": 10,
      "enabled": true,
      "match_description": "需求拆解、契约定义、界面视觉与最终实机验收",
      "path_globs": [],
      "strict_guard": false,
      "notes": ""
    },
    {
      "id": "hard-fix",
      "name": "疑难攻坚与深层根因",
      "exclusive_group": "hard",
      "owner": "subagent",
      "backend": "codex",
      "gateway_id": "",
      "model": "gpt-6.2-astra",
      "reasoning_effort": "high",
      "sandbox": "workspace-write",
      "priority": 20,
      "enabled": true,
      "match_description": "并发竞态、复杂状态机与跨模块深层根因定位修复",
      "path_globs": [],
      "strict_guard": false,
      "notes": ""
    },
    {
      "id": "hard-fix-kimi",
      "name": "疑难攻坚与深层根因",
      "exclusive_group": "hard",
      "owner": "subagent",
      "backend": "dsh",
      "gateway_id": "",
      "model": "kimi-k3.1-pro",
      "reasoning_effort": "high",
      "sandbox": "workspace-write",
      "priority": 21,
      "enabled": true,
      "match_description": "并发竞态、复杂状态机与跨模块深层根因定位修复",
      "path_globs": [],
      "strict_guard": false,
      "notes": ""
    },
    {
      "id": "research-dsh",
      "name": "大仓只读调研",
      "owner": "subagent",
      "backend": "dsh",
      "gateway_id": "",
      "model": "deepseek-v4.1-flash",
      "reasoning_effort": "high",
      "sandbox": "read-only",
      "priority": 40,
      "enabled": true,
      "match_description": "跨模块只读扫库、调用链追踪与日志梳理",
      "path_globs": [],
      "strict_guard": false,
      "notes": ""
    }
  ]
}
```
