# Codex 引擎调度规范

1. **适用能力**：OpenAI Codex CLI 在插件独立目录隔离运行，支持 ChatGPT 原生账号（或用户手动从本机导入的登录态）以及 Responses 兼容通道，适合复杂算法、深水区并发竞态与异构 Code Review。
2. **调用参数**：
   - 传入 `backend="codex"`、`source="codex"`、目标 `model`（如 `gpt-5.4`）、`conversation_id` 与简短 `title`；
   - 仅读分析 / 审查使用 `sandbox="read-only"`，落地改动使用 `sandbox="workspace-write"`；
   - 返工必传上次的 `SESSION_ID`。
3. **额度与切换**：当 Codex 原生额度触发保护熔断时，只读审查或后续任务可直接改派 `backend="dsh"` 并发分流，无需阻塞整体研发进度。
4. **诊断与等待**：健康检查调 `delegate_doctor`，统计调 `delegate_stats(backend="codex")`，长任务使用 `delegate_start` + `cli.mjs wait <run_id>` 零轮询唤醒。
