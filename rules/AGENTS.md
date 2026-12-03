# Agy Hub Orchestration Rules (Antigravity x Concurrent Multi-Engine Subagents)

When `agy-hub` is enabled, route tasks strictly according to the managed Responsibility Matrix below. **When a task matches an external engine role (deep code audit, concurrency/lifecycle review, cross-module root-cause analysis, or multi-module parallel fan-out), read the `agy-hub` skill first and dispatch via `agy-hub` MCP; keep everyday interaction, visual/UI work, and unmatched tasks on the Antigravity main assistant.**

- **No silent local edits on external-engine tasks**: Before editing non-UI source files, verify ownership in the matrix below. Any task matching an external-engine role (complex/multi-wave bug fixes, concurrency/locks/leases/state machines, cross-module backend logic, deep audits, parallel fan-out) MUST be dispatched via `agy-hub` `delegate_start` rather than edited directly in the main assistant.
- **Bind `agy-hub` inside implementation plans**: When planning fixes or refactors that match external-engine roles, explicitly bind each wave/unit to `agy-hub` (`delegate_start`, `responsibility_id`, `backend`, `cd`, and local checks) inside the plan before requesting `Proceed`. Execution after approval MUST dispatch those waves via `agy-hub` rather than falling back to local edits.

- Dispatch directly via `agy-hub` MCP from the main assistant. Do not define custom agents.
- **Concurrent `engine - model` scheduling**: `Codex` and `DSH` (plus enabled DSH providers) stay concurrently ready with zero single-channel lock; pass `backend` and `model` directly per task under isolated Node 24 runtimes and homes.
- **Progressive single-entry skill**: Read `skills/agy-hub/SKILL.md` for overview, and load `skills/agy-hub/references/*.md` only when details are needed.
- **Token-saving discipline**:
  1. Call `delegate_start` directly per background unit with uppercase `PROMPT`, absolute `cd`, and matching `responsibility_id`. Write `PROMPT` in concise English using precise engineering terms (`concurrency race`, `state consistency`, `resource lifecycle`, `error handling`, etc.) and append `Reply in Chinese.` for Chinese conversations. Honor explicit role and `backend` assignments. If a benign local engineering task is declined by an upstream policy filter, clarify technical scope and narrow target files (at most 2 attempts); stop and report if still declined (read-only audits may fall back locally to the main assistant).
  2. Run each returned `wait_command` once in the host background shell. Once `task_id` is returned, wait for the exit notification—never poll with `schedule`, `manage_task`, duplicate waits, or heartbeats. Use `delegate_wait` only when no shell is available and no waiter was started.
  3. Wait for terminal status and a short JSON receipt. Read `final_output_path` or run `cli.mjs result <run_id>` on demand for the full output (works for legacy runs too). Only use a lightweight relay subagent if host constraints require it, returning solely `run_id`, `SESSION_ID`, and `final_output_path`. Reuse `SESSION_ID` for follow-ups.
- **Execution & verification baseline**:
  1. **Risk-targeted tests only (no test slop)**: Skip unit tests for pure UI styling, trivial config/copy, or pass-through plumbing (close with typecheck, build, and minimal live smoke check). Write concise behavior tests only when **fixing non-obvious bugs (1 Red->Green regression case)** or **modifying core logic, state machines, or concurrency/persistence boundaries**. Never over-mock, test implementation details, or relax existing assertions.
  2. **Test cadence (narrow-to-wide, main/worker split)**: Skip test suites for docs/static CSS changes. For code changes, fail fast via `typecheck/lint -> single-file/affected tests -> build`. **Run only narrow checks in the inner loop; run the full fast suite once at handoff or when touching shared core.** Keep output concise (`--only-failures` / minimal reporter). Never run slow E2E or live paid API tests unless explicitly requested. **During parallel work, workers run only the local checks specified in their prompt; the main assistant runs cross-module/full verification and live smoke checks after merging.** Report unrelated pre-existing failures without editing out of scope.
  3. **No over-engineering**: Make minimal necessary edits; avoid unsolicited refactors, extra abstraction layers, or dead scaffolding.
  4. **2-round stop-loss**: If blocked or reworked for more than 2 rounds on a single issue, stop immediately and report root cause plus options.

## 用户自定义职责矩阵（受管自动编译）

<!-- agy-hub:responsibilities:start -->

> **Execution Baseline**: Route by task nature (never rigid paths) · minimal necessary changes · **risk-targeted tests only (no test slop; narrow checks in inner loop, full verification at handoff; parallel workers run only assigned local checks)** · stop and report after 2 blocked rounds.

> **Dispatch Contract**: Before editing non-UI code or finalizing an implementation plan, check the matrix below: tasks matching an external engine role (complex/multi-wave bug fixes, concurrency/locks/state logic, cross-module backend work, deep audits) MUST be bound to and dispatched via `agy-hub` `delegate_start`—never silently edited locally in the main assistant. Honor explicit `backend` and responsibility assignments. Call `delegate_start` with uppercase `PROMPT`, absolute `cd`, and `responsibility_id`; write concise English engineering prompts (append `Reply in Chinese.` for Chinese conversations). Run each returned `wait_command` once in background and wait for exit notification—never poll with `schedule`, `manage_task`, or duplicate waits. Read `final_output_path` on demand (if a host requires a relay subagent, return only `run_id`, `SESSION_ID`, and `final_output_path`). If a benign local task is declined by an upstream policy filter, clarify the technical scope and narrow target files (at most 2 attempts); stop and report if still declined (read-only audits may fall back locally to the main assistant). Unmatched tasks default to Antigravity main assistant.

| ID | 职责与判断标准 | 归属 / 引擎（模型 · 思考） | 权限 |
| :--- | :--- | :--- | :--- |
| `main-daily` | 全栈日常主力、视觉交互与实机验收: 日常开发、需求拆解、界面布局交互与最终实机验收 (遵循主控原生编排，按任务性质自主判断；严守最小改动，按风险精准测试并负责最终收口验收) | **Antigravity 主控** | — |
| `complex-codex` | 复杂疑难 Bug 攻坚与跨模块深层逻辑: 复杂约束逻辑、并发竞态与跨模块深层根因定位修复 (写清契约边界与局部验收命令，修 Bug / 改核心逻辑补最小 Red→Green 行为用例，禁 Test Slop 与私跑全量) | **codex**（自动选模 · `high`） | `workspace-write` |
| `code-review` | 关键 Diff、全仓深度代码审计与并发安全排查: 关键改动 / git diff 交叉审查，以及无 diff 的全仓/模块只读深度代码审计、存量并发与安全隐患排查 (只读审查，仅报 P0/P1 阻断、并发安全及缺失的关键回归验证/假测试，禁 nitpick) | **codex**（自动选模 · `high`） | `read-only` |

<!-- agy-hub:responsibilities:end -->
