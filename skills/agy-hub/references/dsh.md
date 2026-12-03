# DSH 引擎与多服务商模型调度规范

1. **适用能力**：DSH 以精简无头模式依托本机标准 Node.js（>= 20）运行，原生承载侧栏「DSH 引擎 -> 内置服务商接入」中配置的 DeepSeek、Anthropic 及 OpenAI 兼容服务商与开放模型。
2. **调用参数**：
   - 指定 `backend="dsh"` 即可走默认网关与默认模型；若规则标注「自动选模」或需挑选特定开放模型，可先调 `delegate_doctor` 查看 `models_catalog` 中用户已勾选开放的模型再传入 `model`（也可按需显式传 `gateway`）。
   - 若用户已在分工规则中写定模型或思考深度，底座会自动按面板配置执行。
3. **权限与续改**：
   - 源码调研 / 风险排查 / 只读 Code Review 传 `sandbox="read-only"`；
   - 编码 / 修复 / 局部验收闭环传 `sandbox="workspace-write"`；
   - 追问与返工传入 `SESSION_ID`。
4. **等待与错误处理**：主控调用 `delegate_start`，后台执行一次 `wait_command`，收到 `task_id` 后等待宿主退出通知。供应商因策略拒绝时停止，不重试、不改派。保留明确指定的引擎与职责。
