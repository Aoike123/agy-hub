# Agy Hub 职责矩阵与降级组开发指南

> 面向仓库开发与配置协助：说明 **第一公民职责单元（`exclusive_group` 降级组 / 独立职责）**、**四档无损算力模式（`usage_priority`）** 与 **异常自动降级（`auto_substitute`）** 的结构约束与配置流程。

## 1. 三层正交模型

| 层级 | 配置字段 | 语义 |
| :--- | :--- | :--- |
| **底层分工与顺位** | `rules[]`、`exclusive_group`、`priority` | 同 `exclusive_group` 规则按 `priority` 升序排级（`1 → 2 → 3`）；拖拽职责主行整体互换区间顺位，拖拽子行仅调整组内顺位。 |
| **顶层无损算力模式** | `usage_priority`（`matrix` / `antigravity` / `codex` / `dsh`） | 仅在 `resolveEffectiveRules()` / `AGENTS.md` 编译与 `runner.ts` 生效层覆写，**绝不改写已存储规则顺序**；目标引擎不可用时自动退回 `matrix`。 |
| **异常兜底开关** | `auto_substitute`（`true` / `false`） | 组内首选因引擎关闭或配额耗尽不可用时，是否自动顺延下一可用备选（`↪ 替补`）。 |

## 2. 四档 `usage_priority` 生效规则

| 模式 | 降级组内成员 | 无配对独立规则 | `AGENTS.md` 派发语义 |
| :--- | :--- | :--- | :--- |
| `matrix`（按分工） | 按拖动 `1 → 2` 选首条可用项 | 按自身配置生效 | 命中外部职责须走 `delegate_start` |
| `codex`（全力 Codex） | 命中组内 `codex` 专属模型；无 Codex 成员则赢家改道 Codex（自动-自动） | 无损改道 `codex`（自动选模 · 默认思考，保留 `sandbox`） | 常规开发也优先 `delegate_start(backend="codex")` |
| `dsh`（全力 DSH） | 命中组内 `dsh` 专属模型；无 DSH 成员则赢家改道 DSH（自动-自动） | 无损改道 `dsh`（自动选模 · 默认思考，保留 `sandbox`） | 常规开发也优先 `delegate_start(backend="dsh")` |
| `antigravity`（全力主助手） | 保留矩阵供参考 | 不强制外派 | 常规任务留主助手，仅显式指定引擎/模型时外派 |

## 3. 硬约束与校验铁律

- **主助手保底**：至少保留 1 条 `enabled: true` 的 `antigravity` 规则；`antigravity` 规则不可加入 `exclusive_group`。
- **`exclusive_group` 命名**：匹配 `^[A-Za-z0-9._-]{1,128}$`，禁止 `.`、`..`、路径分隔符及 Windows 保留设备名。
- **权限一致性**：同一降级组内（尤其是只读审查）成员应保持一致的 `sandbox`（全 `read-only` 或全可写），防止降级切换放宽写权限。
- **跨引擎自动-自动**：非配对规则跨引擎改道时核心自动清空 `gateway_id`、`model`、`reasoning_effort`，避免带入对方引擎不兼容字段。
- **禁止手改 `rules/AGENTS.md` 受管区块**：保存或模板变更一律经 `saveResponsibilities` / `saveCustomTemplates` / Sidecar `/api/responsibilities/*` 统一编译同步。

## 4. 配置标准作业流（SOP） & 最小骨架

1. 先查就绪清单：确认可用 Codex 模型、DSH 网关与各模型 `reasoning_effort`（通过 `delegate_doctor` 或 `/api/doctor`）。
2. 按职责拆单元：主助手 1 条 + 关键场景配 2~3 级异构降级组（同 `exclusive_group`、相邻 `priority`）+ 轻量场景独立规则。
3. 保存校验并触发同步（`validateResponsibilityConfig` -> `saveResponsibilities`），确认各组权限与主助手保底通过。

```json
{
  "schema_version": 1, "preset": "custom", "usage_priority": "matrix", "auto_substitute": true,
  "rules": [
    { "id": "main-daily", "name": "全栈日常主力与实机验收", "owner": "antigravity", "priority": 10, "enabled": true, "sandbox": "workspace-write" },
    { "id": "hard-fix", "name": "疑难攻坚与深层根因", "exclusive_group": "hard", "owner": "subagent", "backend": "codex", "model": "gpt-6.2-astra", "reasoning_effort": "max", "priority": 20, "enabled": true, "sandbox": "workspace-write" },
    { "id": "hard-fix-kimi", "name": "疑难攻坚与深层根因", "exclusive_group": "hard", "owner": "subagent", "backend": "dsh", "model": "kimi-k3.1-pro", "reasoning_effort": "high", "priority": 21, "enabled": true, "sandbox": "workspace-write" },
    { "id": "research-dsh", "name": "大仓只读调研", "owner": "subagent", "backend": "dsh", "model": "deepseek-v4.1-flash", "reasoning_effort": "high", "priority": 40, "enabled": true, "sandbox": "read-only" }
  ]
}
```
