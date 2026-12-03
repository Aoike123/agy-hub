# Agy Hub Orchestration Rules (Antigravity x Concurrent Multi-Engine Subagents)

When `agy-hub` is enabled, route tasks according to the managed Responsibility Matrix below. For work matching an external engine role (deep code audit, concurrency/lifecycle review, cross-module root-cause analysis, or multi-module parallel fan-out), read `skills/agy-hub/SKILL.md` first (load `references/*.md` only on demand) and dispatch directly via `agy-hub` MCP—no custom agents needed. `Codex` and `DSH` (plus enabled providers) stay concurrently ready with zero single-channel lock; pass `backend` and `model` directly per task under isolated Node 24 runtimes and homes.

- **Workflow integration (`/plan`, `/swarm`, `/teamwork`)**:
  - **`/plan`**: Annotate phases or waves matching external-engine roles with `delegate_start`, `responsibility_id`, `backend`, `cd`, and local checks before `Proceed` so execution follows the same routing naturally. Small straightforward adjustments can stay in the main assistant.
  - **`/swarm`**: Keep `/swarm` as the top-level coordination board. Coordinator or workers can dispatch specialized external-engine sub-units via `delegate_start` (passing that worker's isolated workspace path as `cd`, and `source="teamwork"` for parallel edits), while leaving UI, visual verification, and board coordination on native swarm workers.
  - **`/teamwork`**: Split non-overlapping modules by matrix—keep architecture contracts, UI/visuals, branch integration, and final verification in the main assistant, and fan out backend/core modules, targeted regressions, codebase scans, or cross-reviews via `delegate_start` (`source="teamwork"`, isolated worktree `cd`). Avoid overlapping edits on the same files across native subagents and external engines.

## 用户自定义职责矩阵（受管自动编译）

<!-- agy-hub:responsibilities:start -->

> **Execution Baseline**: Route by task nature (never rigid paths) · minimal edits (avoid unsolicited refactors or extra abstraction layers) · **risk-targeted tests only**: skip unit tests for pure UI/config/docs (close with typecheck, build, and live smoke); add 1 minimal Red->Green behavior test for non-obvious bugs or core/state/concurrency changes; avoid over-mocking, testing internals, or relaxing existing assertions; fail fast via `typecheck/lint -> affected tests -> build` with concise output (`--only-failures`); run narrow checks in inner loop, full fast suite once at handoff or shared-core changes, and avoid slow E2E/live paid API tests unless requested; parallel workers run only assigned local checks while the main assistant runs cross-module/full and live verification after merging; report unrelated pre-existing failures without out-of-scope edits · pause and report root cause plus options after 2 blocked/rework rounds.

> **Dispatch Contract**: Honor explicit `backend` and role assignments; prefer `delegate_start` (uppercase `PROMPT`, absolute `cd`, `responsibility_id`) for tasks matching an external-engine role, leaving small straightforward tweaks and unmatched tasks on Antigravity main assistant. Write concise English `PROMPT`s using precise engineering terms (`concurrency race`, `state consistency`, `resource lifecycle`, `error handling`; append `Reply in Chinese.` for Chinese chats). Run each returned `wait_command` once in host background shell—once `task_id` is returned, wait for the exit notification and avoid polling (`schedule`, `manage_task`, duplicate waits, or heartbeats; use `delegate_wait` only with no shell and no active waiter). Read `final_output_path` or `cli.mjs result <run_id>` on demand for full output, reuse `SESSION_ID` for follow-ups, and use a relay subagent only if host constraints require it (returning solely `run_id`, `SESSION_ID`, `final_output_path`). On an upstream policy decline for a benign local task, clarify technical scope and narrow target files (at most 2 attempts); pause and report if still declined (read-only audits may fall back locally).

| ID | 职责与判断标准 | 归属 / 引擎（模型 · 思考） | 权限 |
| :--- | :--- | :--- | :--- |
| `main-daily` | 全栈日常主力、视觉交互与实机验收: 日常开发、需求拆解、界面布局交互与最终实机验收 (遵循主控原生编排，按任务性质自主判断；严守最小改动，按风险精准测试并负责最终收口验收) | **Antigravity 主控** | — |
| `complex-codex` | 复杂疑难 Bug 攻坚与跨模块深层逻辑: 复杂约束逻辑、并发竞态与跨模块深层根因定位修复 (写清契约边界与局部验收命令，修 Bug / 改核心逻辑补最小 Red→Green 行为用例，禁 Test Slop 与私跑全量) | **codex**（自动选模 · `high`） | `workspace-write` |
| `code-review` | 关键 Diff、全仓深度代码审计与并发安全排查: 关键改动 / git diff 交叉审查，以及无 diff 的全仓/模块只读深度代码审计、存量并发与安全隐患排查 (只读审查，仅报 P0/P1 阻断、并发安全及缺失的关键回归验证/假测试，禁 nitpick) | **codex**（自动选模 · `high`） | `read-only` |

<!-- agy-hub:responsibilities:end -->
