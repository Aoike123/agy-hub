# Codex 与 DSH 双引擎完整能力矩阵与内置浏览器规范

> 设计总则：**通用操作面（共享 UI 发送栏 / 全局配置 / 职责规则编辑器、宿主 MCP 调用入参、对话流内联卡片语言）必须跨引擎完全一致；引擎专属诊断与账号/模式信息则在观测域（`delegate_doctor`、引擎页、统计页）如实保留区分。**

---

## 一、基础执行与沙箱

| 能力项 | Codex 现状 | DSH 现状 | 统一目标 / 待补齐项 |
| :--- | :--- | :--- | :--- |
| 命令执行与流式输出 | 解析 `command_execution` 为 `command` / `command_output` | 解析 `pwsh` / `bash` / `terminal_send` | ✅ 已拉齐 |
| 文件读取 / 搜索 / 编辑 | `command_execution` + `file_change` | `read` / `glob` / `grep` / `edit` / `write` | ✅ 已拉齐 |
| 三档通用沙箱权限 | `read-only` / `workspace-write` / `danger-full-access` | `read-only` / `workspace-write` / `danger-full-access` | ✅ 已拉齐 |
| 计划 / 待办步骤 | `todo_list` | `todo_write` / 计划工具 | ✅ 已拉齐 |
| 代码改动计数与 Diff 审查卡 | 通用后端 git diff 计算 | 通用后端 git diff 计算 | ✅ 已拉齐 |

---

## 二、多模态与图片能力

| 能力项 | Codex 现状 | DSH 现状 | 统一目标 / 待补齐项 |
| :--- | :--- | :--- | :--- |
| 提示词附图上传 / 粘贴 | 支持传入本地图片路径 | 按网关视觉模型清单支持传入 | ✅ 已拉齐（发送框统一 `+` 入口与删除按钮） |
| 读图 / 生图内联展示与 Lightbox | 解析 `image_view`、`image_generation` | 解析 `read_image`、附件引用 | ✅ 通用缩略图与 Lightbox 已拉齐 |
| MCP 截图自动入流与清理展示 | ✅ 已补齐 `mcp_tool_call` base64 图片写入运行临时目录入流 | ✅ 通过 `dsh-stream-tap` 提取 `imageHostPath` | ✅ 已拉齐（不永久囤积历史截图；临时图被清理后前端温和展示 `.media-img-cleaned`「图片已清理」占位，零裂图） |

---

## 三、浏览器与网页能力

| 能力项 | Codex 现状 | DSH 现状 | 统一目标 / 待补齐项 |
| :--- | :--- | :--- | :--- |
| 原生隔离无头 Chrome MCP | ✅ 可写沙箱通过 `-c mcp_servers.chrome.*` 自动接入（只读禁用） | ✅ 可写沙箱默认开启 `chrome-devtools-mcp`（只读禁用） | ✅ 已拉齐（共享 `src/backends/chrome-mcp.ts`，支持 `AGY_HUB_BROWSER_URL` 接入托管 Chrome 或回退独立 `--headless --isolated`） |
| 浏览器动作流事件解析 | ✅ 全量 `mcp_tool_call`（`Browse` / `Screenshot` / `Snapshot page` / `Browser · <action>`）已入流 | ✅ 格式化为 `Browse <url>`、`Screenshot`、`Snapshot page`、`Browser · <action>` | ✅ 已拉齐 |
| 联网搜索 / 网页抓取 | ✅ 已解析原生 `web_search` 事件入流 | ✅ 支持 `web_fetch` 与官方 Key 下的 `web_search` | ✅ 已拉齐 |
| 对话流「全宽迷你浏览器卡」+ 档位 2 内置浏览器 | ✅ 统一接入 `browser-card` + `browser-pane` | ✅ 统一接入 `browser-card` + `browser-pane` | ✅ **已按第 7 章落地（双引擎共用）** |

---

## 四、嵌套子代理能力

| 能力项 | Codex 现状 | DSH 现状 | 统一目标 / 待补齐项 |
| :--- | :--- | :--- | :--- |
| 底层子代理派生与协同 | ✅ CLI 原生支持 `collab_tool_call` | ✅ 支持 `subagent` / `subagent_fork` | ✅ 底层均具备 |
| 子代理事件归一化 | ✅ `codex.ts` 已解析 `collab_tool_call` 映射到 `agent_id`、`parent_agent_id`、`agent_title` | ✅ `dsh-stream-tap.ts` 上报 `agent_id` / `parent_agent_id`、`dsh.ts` 传递 `agent_title` | ✅ 已拉齐 |
| 对话流「内联子代理任务卡片」 | ✅ 统一渲染 `subagent-card` | ✅ 统一渲染 `subagent-card` | ✅ **已按第 8 章落地（双引擎共用）**：已移除底部 `subagent-tree`，收敛为时间线内联可折叠任务卡 |

---

## 五、会话与通用控制面

| 能力项 | Codex 现状 | DSH 现状 | 统一目标 / 待补齐项 |
| :--- | :--- | :--- | :--- |
| 会话续接（Resume）与运行中队列追问 | 支持 `SESSION_ID` 续接 | 支持 `SESSION_ID` 续接 | ✅ 已拉齐 |
| 按模型动态思考强度 | 随模型目录动态返回 | 随模型能力动态返回 | ✅ 已拉齐 |
| 共享 UI 操作面（发送栏 / 配置 / 规则编辑） | 通用参数 | 已清理浏览器开关/审批/Chrome路径/工具面总表 | ✅ 已净化完毕 |
| 宿主 MCP 调用契约（`delegate` / `delegate_start`） | 16 项跨引擎通用参数 | 16 项跨引擎通用参数 | ✅ 已移除 5 个单引擎入参 |
| 宿主 MCP 诊断出口（`delegate_doctor`） | 完整诊断信息 | ✅ 已恢复 `defaults` 完整字段透出 | ✅ 已修复（控制面统一，观测域保留完整引擎细节） |

---

## 六、引擎专属管理与观测域（按原则保留区分）

| 能力项 | 归属引擎 | 呈现位置 | 结论 |
| :--- | :--- | :--- | :--- |
| 多账号 OAuth 切换、配额窗口、断线休眠唤醒 | 仅 Codex | 「引擎页」Codex 卡片、「统计页」配额面板、`delegate_doctor` | ✅ 留在引擎/观测域，不污染通用操作面 |
| 自定义网关（OpenAI / Anthropic / 官方搜索）、API Key、会话模式（标准/精简/PTC） | 仅 DSH | 「引擎页」DSH 卡片、`delegate_doctor` | ✅ 留在引擎/观测域，不污染通用操作面 |

---

## 七、档位 2 内置浏览器模式 & 反重力式 AI 操作逻辑规范

> 参考并对齐 Google Antigravity App（`v2.30.0+`）官方内置浏览器交互范式（`docs/browser.md`、`docs/side-panel.md`、`docs/subagents.md`），由 Agy Hub 提供跨引擎统一的原生实现（不依赖宿主专用 API，兼容插件态与未来独立桌面态）。

### 7.1 统一托管浏览器内核（双引擎共用底座）
- **集中托管生命周期（`src/core/browser-session.ts`）**：不再让 Codex / DSH 各自黑盒拉起孤立 Chrome 进程，而是由 Agy Hub 按需懒启动托管无头 Chrome 实例，通过 `--browserUrl` / DevTools WebSocket 同时接入 Codex 与 DSH 的 `chrome-devtools-mcp`。
- **独立持久用户目录（Isolated Persistent Profile）**：维护独立于用户日常系统 Chrome 的持久 Profile（保存站内登录会话 Cookie，跨任务/重启复用且互不污染）。
- **干净退出与零残留**：会话或运行结束且无活动连接时自动回收托管浏览器进程，确保无 `--headless` / `--isolated` 僵尸进程残留。

### 7.2 AI 自动触发与沙箱边界（零手动开关）
- **按意图自动决定**：静态文档检索优先走直接文本读取；当任务涉及**实时网页渲染、表单填写与点击交互、响应式视口检查、视觉截图验收、Console/Network 报错排查或已登录页核验**时，Agent 在可写模式下自动启用内置浏览器能力（无需用户每次手动点开关或输入命令前缀）。
- **只读保护**：`read-only` 沙箱一律禁用带页面写操控与脚本求值的浏览器工具，确保安全边界。

### 7.3 双层视图联动（对话流卡片 + 完整交互视口）
1. **对话流内 · 全宽迷你浏览器视口卡**：
   - 全宽对齐正文列；运行中顶部呈现 2px 微光加载进度条；
   - 居中网址胶囊支持一键复制，右侧配状态指示、`放大看大图（Lightbox）` 与 `收起/展开画面` 按钮；
   - 视口展示当前实时帧（通过 CDP `Page.startScreencast` 推送压缩帧，并持久留存关键帧供历史回看），底部悬浮轻磨砂联动条（显示当前步骤 + 耗时 + `‹ n/m ›` 切帧）；
   - 下方带折叠「浏览轨迹」，点击带图步骤可直接跳转对应画面帧；纯操作未截图时自动折叠为双行紧凑态，不留空黑框。
2. **展开 / 侧边交互浏览器视口（档位 2 手动交互）**：
   - 提供**后退、前进、刷新、地址栏导航、截图附入对话、在外部浏览器打开**完整工具栏；
   - 基于同一条 CDP 连接转发页面鼠标（点击、移动、滚轮、拖拽）与键盘输入（`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`），不受网站 `X-Frame-Options` / CSP 限制，可渲染任意站内/外站及 `localhost` 页面。

### 7.4 动态代理光标与步骤状态胶囊（Live Cursor & Status Pill）
- 当 Agent 正在控制某个标签页时，视口顶部指示该 Tab 正由 Agent 驱动（页面加载时带微动画指示器）。
- 在实时视口叠加一层轻量化 **Live Cursor + 状态胶囊**：点击/输入/滚动时展示平滑移动的代理光标，旁挂简短状态胶囊（显示当前具体动作，模型规划下一动作时显示 `Thinking…`）。

### 7.5 零焦点窃取 & 并发 Tab 隔离
- **不抢用户输入焦点**：后台浏览器打开网页、加载或点击时，绝不夺取用户正在对话输入框打字或其他页签上的键盘焦点；用户在页面滚动或点击也不会意外中断只读观察。
- **后台 Tab 隔离与前台保护**：多任务/多个子代理并行操作网页时，每个任务独占自己的 Tab/Target，彼此无法读取、导航或关闭其他任务或用户手动打开的页签；若用户当前正在前台浏览某个页面，新建 Agent Tab 默认在后台打开而不跳走当前视野。

### 7.6 一键「停止并接管（Stop）」& 登录/验证暂停交接（Sign-in Handoff）
- **红色 Stop 一键接管**：Agent 操作期间卡片与交互视口始终常驻显眼的 **Stop / 接管** 按钮，点击后立刻中止该任务的后续浏览器动作并切换为人工接管态（`Browser: you took over`）；停止主运行同样级联停止其关联浏览器控制权。
- **登录 / OAuth / 2FA / CAPTCHA 人工交接闭环**：
  1. 当 Agent 遇到登录墙、OAuth/SSO、双因素认证（2FA）、Passkey、人机验证（CAPTCHA）或支付界面时，Agent **停止自动操作**，保持该内置浏览器页面停留在当前页并明确请求用户接手完成验证；
  2. 用户直接在 Agy Hub 内置浏览器视口中输入账号密码或完成验证（得益于隔离持久 Profile，后续可保持登录态）；
  3. 用户在对话中回复继续后，Agent 重新接回该已认证 Tab，失效旧页面引用并从断点继续执行。

### 7.7 常驻安全护栏（Always-on Guardrails）
- **严禁越权代操作**：严禁 Agent 自动输入账号密码、支付信息或尝试求解/绕过 CAPTCHA；遇到登录与支付页面从截图与状态摘要中屏蔽敏感凭据。
- **网络日志脱敏**：向模型或前端暴露控制台与网络诊断时，自动剥离 `Cookie`、`Authorization` 请求头及 OAuth/JWT Token。
- **下载与执行防护**：屏蔽危险可执行与脚本后缀下载（`.exe`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.sh`, `.dll`, `.so`, `.dylib`, `.html`, `.svg`, `.xml`, `.wasm` 等）。
- **端口与内网边界保护**：`localhost` / `127.0.0.1` / `[::1]` 按端口隔离权限；禁止外站页面重定向至未授权内网 IP、Link-Local 或云元数据地址；禁止 Agent 控制页触发浏览器全屏锁定或指针锁定（Pointer Lock）。

---

## 八、内联子代理卡片规范 & 分阶段实施路线图

### 8.1 内联子代理任务卡片规范（双引擎共用）
- **彻底移除旧版底部 `subagent-tree`（`tool-timeline` 已移除）**：对话流底部只保留「改动文件 + Diff 审查」卡。
- **按时间线内联折叠**：主代理派发子代理时，在对话流当前位置渲染紧凑的子代理任务卡（多路并发时自然成组叠放）：
  - 顶栏展示子代理**任务标题 / 角色摘要**（非截断随机 ID）与「子代理」徽标；运行中右侧实时刷新当前正在执行的步骤，完成后收敛为 `✓ N 步 · 耗时`；
  - 默认折叠，点开卡片查看该子代理独立的缩进时间线与最终结论摘要，不再把几十条子步骤混进主代理「思考与执行」流里。

### 8.2 两阶段实施路线图与交付状态
1. ✅ **Phase 1 · 底座收口 + 双引擎基础能力与新卡片落地**
   - ✅ 恢复 `src/mcp/server.ts` 中 `delegate_doctor` 完整 `defaults` 诊断字段透出（保留 16 项统一入参净化）。
   - ✅ 补齐已清理图片温和提示：不永久复制历史截图避免会话体积膨胀，临时截图被清理后前端展示温和的「图片已清理」占位（零破图/裂图）。
   - ✅ 补齐 Codex 原生能力与事件流：可写默认接入托管无头 `chrome-devtools-mcp`（只读禁用），在 `src/backends/codex.ts` 补齐 `mcp_tool_call`（含无图动作格式化与 base64 图片写入临时隔离目录入流）、`web_search` 与 `collab_tool_call` 子代理事件归一化。
   - ✅ 落地双引擎共用的「全宽迷你浏览器卡片（`browser-card`）」与「内联子代理任务卡片（`subagent-card`）」，移除旧版底部 `subagent-tree`。
2. ✅ **Phase 2 · 档位 2 完整内置浏览器引擎**
   - ✅ 实现 `src/core/browser-session.ts`（`BrowserSessionManager`）+ `src/core/browser-guardrails.ts`：统一托管 `--headless=new --window-size=1280,800` Chrome 内核、独立持久 `<dataDir>/browser-profile`、并发独立前景窗隔离（`newWindow: true, background: false`）与进程安全回收（`closeAll()`）。
   - ✅ 接入 CDP `Page.startScreencast` 实时推流通道、SSE `/api/browser/stream`、Live Cursor + 状态胶囊叠加与关键帧留存。
   - ✅ 打通内置浏览器交互视口工具栏（前进/后退/刷新/地址栏/截图入流/外链打开）与 CDP `Input.dispatchMouseEvent` / `dispatchKeyEvent` 键鼠转发（Sidecar 路由透传 `'human'` 操作者）、一键红色 **Stop 接管**（级联取消运行并锁定代理变更）、`sign_in_handoff` / `payment_blocked` / `blocked_ssrf` / `blocked_download` 及凭据脱敏护栏；同步打通 `chrome-mcp.ts` 与 `codex.ts` / `dsh.ts` 对 `AGY_HUB_BROWSER_URL` 的接入能力（独立无 Sidecar 上下文的 MCP 运行按设计回退 `--headless --isolated`；跨进程共享 Sidecar `browserUrl` 自动透传可作为后续增强按需扩展）。
