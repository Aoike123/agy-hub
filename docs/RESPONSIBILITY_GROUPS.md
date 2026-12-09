# Agy Hub 职责矩阵与降级组开发指南

> 面向仓库开发与配置协助：说明 **宿主无关角色矩阵（`owner: "host" | "worker"`、`verify_mode`、`workspace`）**、**第一公民职责单元（`exclusive_group` 降级组 / 独立职责）**、**四档无损算力模式（`usage_priority`）**、**独立叠加附加规范（`user_guidelines`）** 与 **异常自动降级（`auto_substitute`）** 的结构约束与配置流程。

## 1. 四层正交模型（Config v3 / Responsibilities v2）

| 层级 | 配置字段 | 语义 |
| :--- | :--- | :--- |
| **底层分工与顺位** | `rules[]`、`exclusive_group`、`priority`、`verify_mode`、`workspace` | 同 `exclusive_group` 规则按 `priority` 升序排级（`1 → 2 → 3`）；拖拽职责主行整体互换区间顺位，拖拽子行仅调整组内顺位；每条规则可设 `verify_mode`（`inherit` / `none` / `local_check` / `risk_test`）与 `workspace`（`auto` / `inherit` / `worktree`）。 |
| **顶层无损算力模式** | `usage_priority`（`matrix` / `host` / `codex` / `dsh`） | 仅在 `resolveEffectiveRules()` / `AGENTS.md` 编译与 `runner.ts` 生效层覆写，**绝不改写已存储规则顺序**；目标引擎不可用时自动退回 `matrix`。 |
| **异常兜底开关** | `auto_substitute`（`true` / `false`） | 组内首选因引擎关闭或配额耗尽不可用时，是否自动顺延下一可用备选（`↪ 替补`）。 |
| **叠加验证与附加规范** | `verification_policy` + `user_guidelines` | `config.json` v3 的 `verification_policy`（`minimal` / `risk_tested` / `off`）独立控制验证纪律，下方无损叠加 `responsibilities.json` 的 `user_guidelines`（`{ enabled, text }`）。 |

## 2. 四档 `usage_priority` 生效规则

| 模式 | 降级组内成员 | 无配对独立规则 | `AGENTS.md` 派发语义 |
| :--- | :--- | :--- | :--- |
| `matrix`（按分工） | 按拖动 `1 → 2` 选首条可用项 | 按自身配置生效 | 命中外部职责直接调用 `dispatch` |
| `codex`（全力 Codex） | 命中组内 `codex` 专属模型；无 Codex 成员则赢家改道 Codex（自动-自动） | 无损改道 `codex`（自动选模 · 默认思考，保留 `sandbox`） | 常规开发也优先 `dispatch(backend="codex")` |
| `dsh`（全力 DSH） | 命中组内 `dsh` 专属模型；无 DSH 成员则赢家改道 DSH（自动-自动） | 无损改道 `dsh`（自动选模 · 默认思考，保留 `sandbox`） | 常规开发也优先 `dispatch(backend="dsh")` |
| `host`（当前宿主优先） | 保留矩阵供参考 | 不强制外派 | 常规任务留当前宿主，仅显式指定引擎/模型时调用 `dispatch` |

## 3. 硬约束与校验铁律

- **当前宿主保底**：至少保留 1 条 `enabled: true` 的 `host` 规则；`host` 规则不可加入 `exclusive_group`。
- **`exclusive_group` 命名**：匹配 `^[A-Za-z0-9._-]{1,128}$`，禁止 `.`、`..`、路径分隔符及 Windows 保留设备名。
- **权限一致性**：同一降级组内（尤其是只读审查）成员应保持一致的 `sandbox`（全 `read-only` 或全可写），防止降级切换放宽写权限。
- **跨引擎自动-自动**：非配对规则跨引擎改道时核心自动清空 `gateway_id`、`model`、`reasoning_effort`，避免带入对方引擎不兼容字段。
- **禁止手改 `rules/AGENTS.md` 受管区块**：保存或模板变更一律经 `saveResponsibilities` / `saveCustomTemplates` / Sidecar `/api/responsibilities/*` 统一编译同步。

## 4. 配置标准作业流（SOP） & 最小骨架

1. 先查就绪清单：确认可用 Codex 模型、DSH 网关与各模型 `reasoning_effort`（通过 `doctor` 或 `/api/doctor`）。
2. 按职责拆单元：主宿主 1 条 + 关键场景配 2~3 级异构降级组（同 `exclusive_group`、相邻 `priority`）+ 轻量场景独立规则。
3. 保存校验并触发同步（`validateResponsibilityConfig` -> `saveResponsibilities`），确认各组权限与主宿主保底通过。

```json
{
  "schema_version": 2, "preset": "custom", "usage_priority": "matrix", "auto_substitute": true,
  "user_guidelines": { "enabled": false, "text": "" },
  "rules": [
    { "id": "main-daily", "name": "全栈日常主力与实机验收", "owner": "host", "priority": 10, "enabled": true, "sandbox": "workspace-write" },
    { "id": "hard-fix", "name": "疑难攻坚与深层根因", "exclusive_group": "hard", "owner": "worker", "backend": "codex", "model": "gpt-6.2-astra", "reasoning_effort": "max", "verify_mode": "risk_test", "priority": 20, "enabled": true, "sandbox": "workspace-write" },
    { "id": "hard-fix-kimi", "name": "疑难攻坚与深层根因", "exclusive_group": "hard", "owner": "worker", "backend": "dsh", "model": "kimi-k3.1-pro", "reasoning_effort": "high", "verify_mode": "risk_test", "priority": 21, "enabled": true, "sandbox": "workspace-write" },
    { "id": "research-dsh", "name": "大仓只读调研", "owner": "worker", "backend": "dsh", "model": "deepseek-v4.1-flash", "reasoning_effort": "max", "priority": 40, "enabled": true, "sandbox": "read-only" }
  ]
}
```
