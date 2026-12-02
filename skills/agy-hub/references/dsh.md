# DSH 引擎与多服务商模型调度规范

1. **适用能力**：DSH 以精简无头模式依托内置 Node 24 运行，原生承载侧栏「DSH 引擎 -> 内置服务商接入」中配置的 DeepSeek、Anthropic 及 OpenAI 兼容服务商与开放模型。
2. **调用参数**：
   - 指定 `backend="dsh"` 与 `model="<目标开放模型>"`，底座会从已启用的 DSH 服务商并发池中自动匹配支持该模型的通道（也可按需显式传 `gateway`）。
   - 若用户已在侧栏为该模型设置了思考深度，底座会自动传入 DSH 生效。
3. **权限与续改**：
   - 源码调研 / 风险排查 / 只读 Code Review 传 `sandbox="read-only"`；
   - 编码 / 修复 / 局部验收闭环传 `sandbox="workspace-write"`；
   - 追问与返工传入 `SESSION_ID`。
4. **零轮询等待**：长任务通过 `delegate_start` + `node <PLUGIN_ROOT>/bin/run-node.cjs <PLUGIN_ROOT>/dist/cli.mjs wait <run_id>` 等待完成。
