---
name: Bug report
about: Report a bug to help us improve Agy Hub
title: "[BUG] "
labels: bug
assignees: Aoike123

---

## Bug Description / Bug 描述
A clear and concise description of the bug.
清晰简洁的错误描述。

## Environment / 运行环境
- **OS**: e.g., Windows 11 / macOS 15 / Ubuntu 24.04 ...
- **Agy Hub Version**: e.g., `v1.0.0` (run `node bin/run-node.cjs dist/cli.mjs --version`)
- **Node.js Version**: run `node bin/run-node.cjs -v`
- **Backend CLI Version (Codex / Minimal DSH)**: output from Sidecar `Runtimes` / `Settings` or `doctor`
- **Gateway Protocol**: e.g., `native-oauth` / `openai-responses` / `openai-completions` / `anthropic-messages`

## Steps to Reproduce / 复现步骤
1.
2.
3.

## Logs / 错误日志
If the `error` field is returned, please paste it here (remember to redact any API keys).
如有 `error` 字段返回，请粘贴在这里（注意脱敏 API Key）。
```json

```

## MCP Tool / Request Parameters / 调用参数
If the bug relates to calling `delegate` / `delegate_start` / Sidecar direct actions, paste sanitized parameters:
```json
{
  "prompt": "",
  "cd": "",
  "backend": "auto",
  "gateway": "",
  "sandbox": "read-only",
  "session_id": ""
}
```

## Additional Context / 其他信息
Additional background information regarding this issue, such as screenshots or related details.
关于该问题的其他背景信息，例如 Sidecar 截图或上下文说明。
