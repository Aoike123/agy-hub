# 更新日志（Changelog）

本文件记录 **Agy Hub (`agy-hub`)** 自全面升级重构 (`v1.0.0`) 以来的主要版本演进。

---

## [v2.1.0] - 2026-12-09

- **子代理深嵌套护栏与扁平协作（`src/core/nesting.ts`）**：新增全局最大嵌套深度配置 `max_nesting_depth`（`0–3`，默认 `1`）与环境变量 `AGY_HUB_MAX_DEPTH` / `AGY_HUB_DEPTH` 全链路透传；在 MCP、编排器、Runner、Worktree、波次白板与 DSH 后端统一拦阻超深递归派发，保障子代理平级协作。
- **轻量验证纪律体系（`src/core/verification-policy.ts`）**：新增全局验证纪律 `verification_policy`（`minimal` 默认对齐 `/swarm` 轻量策略，不顺手堆砌防御性单测 / `risk_tested` / `off`，支持 `AGY_HUB_VERIFICATION_POLICY`），支持单条规则 `verify_mode`（`inherit` / `none` / `local_check` / `risk_test`）及派单入参 `dispatch.verify` 逐级覆写。
- **Config v3 破坏性重构与旧契约清理**：全面升级至四层严格配置契约——`config.json` v3、`responsibilities.json` v2（宿主无关归属 `host` / `worker` 与独立叠加规范 `user_guidelines`）、`scopes.json` v2（支持工作区/会话级覆写 `verification_policy`、`worktree_policy` 与 `extra_guidelines`）；彻底删除 `src/core/migration.ts` 及所有 v1/v2 兼容别名（`agy-codex` 迁移、`dsh_browser_enabled`、`codex_network_access`、`execution_baseline`、`antigravity`/`subagent` 归属及旧预设别名、`agyCodex.*` 本地存储回退）。
- **侧边栏配置面板与任务树适配**：新增 `sidecars/agy-hub/web/views/guidelines-section.ts` 管理叠加研发规范编辑与预览；更新配置页策略控制、规则验证档位、协作树展示及侧边栏接口全面对接 Config v3。

## [v2.0.0] - 2026-12-09

- **宿主无关 5 工具面协作协议（`dispatch / send / board / doctor / stats`）**：全面收敛工具接口并移除旧别名死代码，支持聚合 `wait --wave --receipt` 批量等待与结构化回执，以及波次白板 `#seq` / `from` diff 跨角色精准传递。
- **内置自动 Git Worktree 并发隔离**：支持 `worktree_policy` / `AGY_HUB_WORKTREE_POLICY`（`auto` | `always` | `off`）、主区脏改动自动同步、Windows Junction 依赖安全解链、`allowed_paths` 越界门禁拦截、冲突预检 `board(merge / discard)` 与过期工作树自动回收。
- **Stdio MCP 自动热更新守护壳**：新增 `dist/mcp/server.mjs` 守护壳与 `dist/mcp/worker.mjs` 执行进程分离架构，监听 `plugin.json` 变更自动排空切换并发送标准 `notifications/tools/list_changed`，升级后零 `stale_mcp` 无感热切换。
- **v2.0.0 幂等配置适配升级与规则减负**：新增 `adaptConfigsForV2` 自动清理废弃配置键并刷新旧内置规则备注，100% 保留全部自定义模板（`custom_templates`）与执行基线（`execution_baseline`）；同步精简 `AGENTS.md`、`SKILL.md` 与 `hooks.json`。
- **侧边栏界面细节修复**：修复自定义方案胶囊操作位悬停防抖动与降级组模型/号池标签紧凑包裹布局。

## [v1.10.0] - 2026-12-09

- **动态配置化与 5 角色 MECE 路由重构**：移除代码内硬编码模型排行与思考档位映射，引入 `preset_overrides` 动态覆盖；收敛 5 角色 MECE 预设消除并发歧义，DSH 服务商池默认策略调整为 `least_busy`，并自动清理历史失效配置键与 `auto_substitute` 异常。
- **全引擎控制面统一与多引擎对等诊断**：新增全引擎「工作区沙箱允许联网」（`sandbox_network_access`，同步控制 Codex 与 DSH 联网工具，兼容旧键 `codex_network_access`）；`doctor` 与环境状态改为按引擎独立诊断，任一引擎就绪不再误报另一引擎未登录红框。
- **Windows 沙箱 NTFS ACL 预检与一键可逆修复**：新增 `src/core/windows-sandbox.ts` 只读检测工作区 `WRITE_DAC | WRITE_OWNER` 权限、`dsh.ts` 运行时 `Win32 5` 根因提示、`GET /api/doctor?workspace=...`、`POST /api/windows-acl/repair` 及面板一键修复入口。
- **DSH 子代理死锁双层防护**：`teamwork` 模式下 `subagent_policy: "auto"` 默认关闭内置子代理，并在 `runner.ts` 新增运行时 `wait_agent` 死循环熔断机制（`AGY_HUB_WAIT_DEADLOCK_LIMIT` / `AGY_HUB_WAIT_DEADLOCK_MS`）。
- **额度自动探测、刷新联动与高峰 2x 动态计费**：未填自定义用量地址时自动拼接探测 `new-api`（`/api/usage/token/`）与 `/v1/credits`（兼容裸根地址与 Bearer 鉴权）；服务商测活与全局刷新同步触发 DSH 额度刷新；`peak_2x_window` 持久化并恢复 OpenCode Go、DeepSeek 官方、WorkBuddy 等高峰 2x 标识。
- **侧边栏界面对齐与交互体验优化**：修复顶部可用引擎栏对齐、思考区横向滚动条、排队中提示对齐与未保存方案内联保存/删除；Codex 账号池样式与折叠添加栏对齐 DSH 并始终保留刷新额度入口；会话列表停止按钮阻止误跳详情并统一改为单击直停；运行中发送与停止按钮改为不换行的纯图标圆钮。

## [v1.9.1] - 2026-12-09

- **严格隔离未暴露模型与 `/v1/models` 发现缓存**：`exposedGatewayModels` 与 `acquireDshPoolMember` 仅采用服务商显式勾选模型及默认模型，模型选择器不再泄露其他规则残留的已下架模型或已删除池。
- **完善 `workbuddy-manager` 额度查询与错误诊断**：兼容 `/v1/credits` 与 `/api/usage/token/` 的 `Credits` 余额解析，不限额密钥查询 `/v1/usage` 时自动同源补拉 `/v1/credits`，并保留脱敏后的 `err.cause` 异常原因。
- **修复模型选择下拉框与界面对齐/交互**：模型选择器按 Codex、DSH 模型池与各服务商顺序分组并修正横向布局与层级遮挡；对齐引擎页模型标签与服务商编辑页搜索框外框；美化执行基线等文本域并增加实时字数统计；恢复选中自定义分工方案的重命名与删除操作。
- **重构统计首页（全部引擎）**：精简 Codex 专属周期与底层上下文细节至对应引擎子页，聚焦跨引擎调度 KPI、引擎/模型/职责排行、热力图与跨引擎额度速览。

## [v1.9.0] - 2026-12-08

- **DSH 统一服务商池、异名模型关联与 8 次退避重试**：将服务商与号池合二为一展示（对齐 Codex 风格），支持服务商级顺序 `order`、全局并发上限 `max_concurrency`、同名模型自动合池与异名模型自由关联、`session_bindings` 会话粘性锁定、副作用前自动切池与最多 8 次封顶指数退避重试，以及文件锁内稀疏更新 `patchGatewayProfile`。
- **多协议自定义用量查询与独立只读令牌（`quota_url` / `quota_token`）**：原生适配 OpenCode Go、DeepSeek 官方、`ithtelab/workbuddy-manager`（`/v1/usage`、`/api/accounts/credits-snapshot`、`/api/stats`，过滤禁用/删除账号）与 `new-api`（`/api/usage/token/`）；支持独立加密存储只读管理令牌 `quota_token` 及跨源白名单请求头隔离。
- **DSH 运行中实时插话（`POST /api/runs/steer`）**：新增 `steer.ts` 与 `dsh-stream-tap` 收件箱支持运行中不中断注入指令（含 `read-only` 初始化期守卫）；前端运行中 DSH 排队项右侧提供纯图标实时插入小箭头与双击/并发防重派保护。
- **DSH 缓存命中率统计口径与前后端展示修复**：将 DSH 未含缓存的 `inputTokens` 与历史旧记录按总输入归一化（兼容 OpenAI `prompt_tokens` 口径不重复叠加），同步修复详情栏、统计页与 `cache_hit_rate` 超 100% 及总 Token 偏小问题。
- **流式稳定性与侧边栏交互打磨**：包含运行中详情轮询超时防误阻断与 SSE 连接池上限保护、DSH 模型模糊搜索、自定义分工方案重命名/持久化及胶囊悬浮展开、多行工具折叠锚定防跳底与底部留白、IME `Escape` 防误丢草稿，以及运行中工具旋转加载圈与子代理/通用图标区分。

## [v1.8.5] - 2026-12-08

- **MCP 服务与工具命名精简及注解补全**：`mcp_config.json` 服务键名由 `agy-hub` 调整为 `mcp`（运行时缩短为 `agy-hub_mcp`），对外暴露工具精简为 `run` / `start` / `wait` / `doctor` / `stats` 并补齐 `readOnlyHint` 等标准 MCP Tool Annotations；`tools/call` 静默兼容旧版 `delegate*` 别名以平滑过渡，同步更新 `AGENTS.md` 规则、技能说明与参考文档。
- **默认模式 MCP 智能免弹窗（`mcp_auto_approve`）**：新增 `mcp_auto_approve` 配置项（支持 `safe` 默认 / `readonly` / `off` 及环境变量 `AGY_HUB_MCP_AUTO_APPROVE`）与侧边栏设置分段开关（附一键复制 `mcp(agy-hub_mcp/*)` 规则）；在 Antigravity 默认审阅模式下，`PreToolUse` Hook 严格校验 `agy-hub_mcp` 归属与生效沙箱后自动返回 `auto_approve`，仅 `danger-full-access` 继续弹出人工确认。
- **思考流式输出四层顺滑优化**：将 DSH 流式采样的刷盘阈值由 `100ms / 160字` 降至 `32ms / 48字`；侧边栏服务端新增 `GET /api/runs/stream` SSE 事件推送（`fs.watch` + Windows 定时兜底与背压保护）；前端引入 `StreamSmoother` 60fps 自适应字符节奏控制（支持就地更新 `.reasoning-plain` 文本节点、首屏不重放历史与 UTF-16 代理对安全），并在 `dom.ts` 对带 `data-seg-sig` 与容器节点短路 `isEqualNode`，消除长思考流式输出卡顿与跳帧。

## [v1.8.4] - 2026-12-07

- **Codex 工作区沙箱联网开关**：新增 `codex_network_access` 配置项（默认 `true`，支持环境变量 `AGY_HUB_CODEX_NETWORK_ACCESS`）及面板开关，仅在非 `yolo` 的 `workspace-write` 模式下透传 `-c sandbox_workspace_write.network_access=true|false`，保持文件系统写入隔离与 `read-only` / `yolo` 语义不变。
- **运行收尾幂等修复**：收敛运行取消、完成与异常分支中的 browser bridge、patch watcher 与审批状态释放逻辑为幂等清理，避免重复释放或遗漏。

## [v1.8.3] - 2026-12-06

- **更新检测及时性与多入口联动优化**：将手动刷新强制更新检测冷却由 60 秒缩短至 8 秒，引擎页「检查更新」按钮同步触发插件本体更新检测；本地更新缓存 TTL 从 6 小时缩短至 1 小时，强制刷新请求附带 `Cache-Control: no-cache` 且不再误复用非强制在途请求，解决新版本刚发布后难以及时拉取更新的问题。

## [v1.8.2] - 2026-12-06

- **长思考增量分段与 DOM 节点复用**：新增 `reasoning-segments.ts`，对长思考按自然空行、无空行标题、超长单换行块（`1200` 字）、超长单行（`2400` 字，避开 UTF-16 代理对拆断）及代码围栏（`4000` 字平衡拆分）进行增量分段，配合 64 条前缀稳定 LRU 缓存、`O(1)` 标题/摘录快路径与 `dom.ts` `data-seg-key` + `data-seg-sig` 短路复用，消除长思考流式输出卡顿与分段失真。
- **长思考输出跟随与双向懒加载**：折叠态思考块延迟至展开时渲染；展开态默认仅渲染尾部窗口（最多 16 段 / 12k 字符）并在顶部提供「加载更早思考 / 展开全部」；`.work-sub-body.is-live-scroll` 补齐流式输出自动滚底跟随、用户主动上滑暂停并显示「跟随最新思考」悬浮按钮，以及上滑到顶自动懒加载并锚定滚动位置。
- **手动刷新状态与更新检测修复**：修正手动刷新时的并发计数与 `Promise.allSettled` 收口，避免并发刷新提前结束加载态，并在更新检测成功后再记录手动强刷冷却时间。

## [v1.8.1] - 2026-12-06

- **主助手模式 `AGENTS.md` 彻底精简**：`usage_priority: "antigravity"` 下不再编译输出外部引擎分工矩阵表、不可用引擎降级横幅与「路由铁律 / 工作流联动 / 故障边界」条款，仅保留 1 行模式说明、可用引擎及可选规则 ID 与执行基线（中文提示词体量降低 65%–73%，同时保留显式 `responsibility_id` 派发能力）。
- **配置页休眠态反馈与实时草稿预览**：切到「主助手」模式时，外部子代理规则与降级组自动降噪并显示「已休眠 · 仅显式调用」角标；新增 `POST /api/responsibilities/preview`，在切换算力模式、预设、模板或编辑草稿时实时渲染未应用的 `AGENTS.md` 预览。
- **常驻 MCP 工具 Schema 压缩**：精简 `MCP_TOOL_DEFINITIONS` 字段描述并为同步 `delegate` 派生去描述 Schema（保留全部 5 个工具、18 个参数键名、枚举与边界校验约束），常驻 MCP Schema 体量由 `1,974 tok` 降至 `927 tok`（`-53%`）。

## [v1.8.0] - 2026-12-06

- **动态双语 `AGENTS.md` 编译、执行基线与预览面板**：`compileAgentsRoutingBlock` 全面随语言与状态编译（`full` 与作用域 `delta` 模式均保留强制路由约束与路径边界守卫），内置角色双语自动跟随面板语言切换且不污染自定义内容；配置页新增多预设执行基线（`精炼` / `风险导向` / `自定义` 与开关，含受管标记注入校验与并发保存序列号保护）及 `AGENTS.md` 实时字符/Token 估算预览；同步精简 `SKILL.md` 与 `references/*.md` 重复文案并移除过期模型特判。
- **浏览器与内置子代理引擎原生投射（零 `stdinText` 拼接）**：新增全局 `browser_policy`（`on_demand` 默认 / `always` / `off`）、`subagent_policy`（`auto` 默认 / `always` / `off`）、角色级覆写开关及 `delegate` / `delegate_start` 可选 `browser` / `subagent` 布尔入参；通过 `chrome-mcp-gate` 拦截 MCP `initialize` 响应注入平台与视觉能力指令，按 `AGY_HUB_CHROME_DISABLED_TOOLS` 过滤非视觉模型的 `take_screenshot` 并隔离并发读工具审批；移除 `dsh.ts` 与 `codex.ts` 的提示词尾部拼接，DSH 通过 `SUBAGENT_PLUGIN_IDS` 独立开关内置子代理，Codex 通过 `-c features.<key>=false` 原生关闭内置浏览器与多代理（兼容新旧版 CLI）。
- **独立数据统计面板三引擎上下文计量与暴露面可视化**：新增 `computeContextBudget` 与 `GET /api/context-budget`，在侧边栏「数据统计」（`tab-stats`）集中展示 `Antigravity`（常驻规则 + MCP Schema 与按需 Skill/Reference 对比）、`Codex` 与 `DSH` 的桥接注入量、完整工具面占比条及可展开明细（支持「可写 / 只读」视角切换，不占用「引擎」页）；同步升级配置面板策略开关、角色编辑器覆盖开关及 `areRulesEqual` 脏状态比对。
- **全仓 O(n²)、磁盘残留清理与空闲能耗优化**：`chrome-mcp-gate` 增加空队列零解析透传与审批目录 `existsSync` 短路，`handleTrackedResponse` 收缩未决集合并放宽间隔至 `100ms`；`buildSessionTree` 增加根会话记忆化与时间戳解析缓存，DSH 网关模型去重改用 `Set`；`cleanupStaleDataDir` 新增孤立 `approvals/<runId>` 与过期 DSH `.patch.yml` 自动清理；`context-budget` 启用 `mtimeMs:size` + 策略环境变量指纹缓存与无分配 `charCodeAt` Token 估算，UI 新增同沙箱并发请求合并、未变化预览跳过失效及空闲 30 秒轮询静默。

## [v1.7.3] - 2026-12-06

- **端到端 `item.delta` 增量流与防爆读盘**：DSH 解析、事件 `.jsonl` 落盘、`/api/runs/detail?after=...&lite=1` 游标轮询与 Webview 合并全链路从 `O(N²)` 改为每次 `O(Δ)`；引入 4 MiB 分块 UTF-8 读取、32 MiB 单行截断、`eventCache`（32 条 / 32 MiB）LRU 预算与尾窗 liveness 探测，修复并发长任务日志暴涨拖死面板及超 512 MiB 字符串上限问题。
- **乱序游标重置与跨分片凭证脱敏**：晚到低 `seq` 事件按全文件乱序计数推进 `events_rev` 并下发 `reset: true`（LRU 淘汰后仍保持单调），`warning` 与审批事件不再打断草稿连续性；`runner.ts` 执行期快照凭证并按前缀暂存实现跨 `item.delta` 脱敏，终稿或去重完成时丢弃被取代前缀，过程消息（`is_final_message: false`）保留推理缓冲。
- **面板与核心全仓性能治理**：`history.jsonl` 改为 4 MiB 增量尾读与 4096 字内嵌摘要（`getRunDetail()` 与 `wait --full` 按需从 `.final.md` 回填）；`runtime-updater` / `doctor` 增加并发 `inFlight` 去重（含 `PATH || Path` 与二进制覆盖键）、失效联动与带文件锁的同毫秒高版本 semver 合并防覆盖；`codex-accounts` / `scopes` 稳态改无锁读、`git.ts` 改异步 `lstat` 并发池、DSH `seenMessageIds` 改存 SHA-256、Screencast 降频至 JPEG 70 / 1280×800 / `everyNthFrame: 2`（保持逐请求 DNS 防 SSRF 重绑定）；`usage-ledger.json` 增加 5 分钟节流，并在源文件消失、正常关闭及自更新重启前加锁按 `lastTime`/`mtimeMs` 合并落盘（跨账号防误覆写）；Webview 补 `Promise.race` 硬超时、>4096 字流式纯文本渲染、LRU 缓存上限、列表态懒加载与 `/api/runs` 稳定 ETag。
- **周期分层自动清理与历史同步**：新增 `cleanup.ts`，sidecar 启动 15 秒后及每 6 小时防重入执行（支持 `AGY_HUB_DISABLE_AUTO_CLEANUP=1` 关闭）；14 天或 `runs/` 超 512 MiB 时优先清理 `.jsonl` 事件流并保留 `.final.md`/`.result.json` 与 `history.jsonl`（至少保留 20 条及所有在跑/待决任务），满 90 天或容量兜底时彻底删除并加 `withFileLock` 原子同步清理 `history.jsonl` 与超 90 天孤立历史记录；通过原子写入的 `agy-hub-owner.json` 活跃 PID 与 `listActiveProfileDirs()` 跨 sidecar 保护移交与人工接管中的浏览器 profile。
- **macOS CI 路径兼容**：修复自更新回滚用例在 macOS `/var` → `/private/var` 软链接下的路径比对失配。

## [v1.7.2] - 2026-12-05

- **浏览器审批工具调用层阻塞等待**：新增 stdio MCP 门控代理 `chrome-mcp-gate`，在存在待决浏览器审批时挂起 `tools/call` 直到用户点击允许或拒绝，避免底层 10 秒导航超时先返回错误导致模型继续绕过；批准后若原调用先超时或报错则自动补发一次 `navigate_page` / `new_page` 并在结果前标注用户已放行，拒绝时返回 `isError` 并要求模型不要用替代脚本绕过或重复探测。
- **无限期挂起等待与防重复弹窗**：Codex 配置 `mcp_servers.chrome.tool_timeout_sec=86400`、DSH 配置 `toolCallTimeoutMs=86400000`；浏览器审批传 `timeoutMs=0` 取消自动过期拒绝并持久化审批结果供网关消费；按标签页记录 `deniedScopes` 避免拒绝对话后重复弹窗，`runner.ts` 在待审批期间保活空闲超时并在运行结束时清理审批文件。
- **审批等待 UI 更新**：移除审批卡片与浏览器审批条的 2px 倒计时进度条与「剩余 N 秒」文案，改为实时递增的「已等待 X秒 / X分Y秒」，并将提示语更新为「AI 已暂停等待你的决定」。

## [v1.7.1] - 2026-12-05

- **托管浏览器按沙箱策略分流与停止询问审批**：`runner.ts` 与 `/api/browser/ensure` 透传任务生效的 `sandbox` 权限模式；`danger-full-access`（完全权限）下直接放行并关闭 CDP `Fetch` 拦截，与 Chrome MCP 行为完全一致；`workspace-write`（可修改代码）下不再静默返回 `ERR_BLOCKED_BY_CLIENT`，命中 `file://`、`localhost`/`127.0.0.1`、私网/内网 DNS、支付页或危险附件下载时暂停请求并弹出人工确认，支持并发合并、批准后按回环端口/文件目录/源复用作用域、标签关闭自动中止审批与续跑切换权限动态启停拦截；页面内非文档 `data:`/`blob:` 子资源直接放行，避免破坏 WebGL/Worker 场景。
- **浏览器审批流内原生交互**：审批条内嵌于吸顶浏览器卡片（等待确认呼吸点与流光提示、画面暂停磨砂提示、倒计时进度条、中文化原因与权限提示、提交中反馈），去除突兀黄色审核框，通用审批卡片与登录接管横幅统一为流式中性风格。

## [v1.7.0] - 2026-12-05

- **模型能力分层矩阵与思考档位升级**：依据 15 款模型能力基准重排内置分工，加固 Astra/Sol/DeepSeek/Kimi 协作防反问与防幻觉备注；「并行流水线」与「主控轻载」新增「中文文档与文案」规则（`glm-5.3-flash` → `step-5` → `kimi-k3.1-pro`，`high`）；DSH 路由补 `step-5` 兜底，大仓调研升至 `max`、0→1 大段实现升至 `xhigh`；统一 server 与面板 `CURATED_MODEL_RANK`（将 `glm-5.4` 与 `mimo` 降入折叠区）并补全 `glm-5.3-flash` / `step-5` 五档思考支持列表。
- **浏览器会话托管并发加固**：人工接管登录需真实交互后方可继续、并发续跑仅首个可接管保留标签、自动附加页面先守卫再恢复、CDP 竞态附加仅留单一守卫会话；清理 `about:blank` 空白帧并支持弹窗继承开窗流、完善关闭超时兜底与 Node 20 WebSocket 回退、导航守卫逐个校验 DNS 地址；本地桥接拒绝超大请求体，SSE 慢消费合并帧并设缓冲上限。
- **Codex 账号池与唤醒隔离**：鉴权失效账号在重新导入凭据前跳过选中，引入凭据代次防止过期失败误伤新凭据；唤醒状态与 `CODEX_HOME` 按账号隔离；OAuth 失败及时释放补丁并保留 run ID；诊断输出统一脱敏。
- **自更新与运行时安装安全**：自更新拒绝越界 junction、支持中断安装恢复与回滚锁重试、并发自更新不可降级、sidecar 引导支持自修复 `main.js`；运行时 tar 解包校验偏移与截断、并发安装保留较新版本、中断切换可恢复。
- **网关与配置一致性**：拒绝大小写冲突的网关 ID、带凭据探测拒绝重定向、敏感请求头掩码与密钥轮换配对、迁移遵守文件锁、原子文件操作在 `EPERM`/`EBUSY` 下重试、审批决定解析容错、拒绝未知或停用的显式职责、子进程错误可正常结束运行并完善 Windows 批处理参数转义。

## [v1.6.3] - 2026-12-05

- **流内轮次锚点相对固定浏览器视口**：将活跃浏览器卡片移至 `#region-detail-stream` 内、当轮用户提问气泡正下方与所有思考/工具区块上方的独立锚点 `.stream-browser-anchor`（多轮会话只保留唯一活跃视口），保证后续思考与工具日志都在视口下方生长而不挤走视口；运行中与接管态施加流内 `position: sticky; top: 0` 相对固定（含顶衬防圆角穿帮遮罩、手动折叠保留 `32px` 紧凑吸顶状态条、运行结束自动解除吸顶随流滚走），并新增仅首次/展开触发的 `alignedBrowserAnchorKey` 一次性中偏上轻对齐，既能顺流回看历史又不抢用户滚轮。
- **零留白贴合光标画布**：在 `browser-pane.ts` 新增紧贴实时帧尺寸收缩的 `.browser-live-surface[data-browser-canvas]` 包裹层并约束 `max-height: min(42vh, 360px)`，使 AI 光标定位、点击波纹及人工黑盒鼠标透传按真实画面坐标系 `1:1` 精确映射。

## [v1.6.2] - 2026-12-05

- **实时 AI 鼠标可视化与无侵入 CDP 采集**：`BrowserSessionManager` 通过 `Runtime.addBinding('__agyHubCursor')` 与捕获阶段监听器无侵入采集 `click` / `move` / `type` / `scroll` 坐标、视口缩放及目标短标签（零 DOM 注入、零截图/快照污染），具备 `600ms` 点击保护窗与 `2.2s` 闲置自动回归思考状态机；前端采用 `patchBrowserCursor` 原位更新，提供 `0.22s` 平滑滑行、点击扩散波纹环及 `点击 <目标>` / `输入 <目标>` / `滚动页面` 本地化胶囊。
- **活跃浏览器视口自动居中偏上定位**：当对话流存在未折叠的运行中浏览器卡片时，`.detail-stream.has-live-browser` 预留底部缓冲并自动平滑滚动将其放到中偏上视野；用户滚轮/触摸/拖拽滚动立即让位，重新展开或点击「回到底部」即刻恢复聚焦。

## [v1.6.1] - 2026-12-05

- **浏览器并发实例隔离与空闲进程零残留**：`/api/browser/ensure` 按 `runId` 隔离自有 Chrome 实例与临时 profile，创建受管页后清理未纳管启动页 `about:blank` 并在 `targetInfoChanged` 时接管导航页，彻底消除并发串页、黑屏挂页与 `detached frame` 报错；`closeRunSessions(runId)` 在空闲时自动关闭 Chrome 并删除临时 profile。
- **关闭即收回、全流单画面互斥与 Webview 兜底**：无 `liveSession` 时立即收回 `.browser-card`，截图缩略图统一收归默认折叠的 `work-cmd` 内，跨思考块全局仅最后一个浏览器块渲染实时视口；`about:blank` 阶段抑制全黑 JPEG 改显脉冲等待占位；补齐 SSE 断连后的 `fetch` 轮询兜底与完成态即刻清理。
- **交互视口与职责矩阵样式对齐**：统一 `32px/34px` 浏览器顶栏与工具条尺寸、SVG 刷新图标与短状态标签（`等待验证` / `人工接管`），画布改用 `object-fit: contain`；移除职责矩阵子行冗余 `↑/↓` 移动按钮并固定 `22px` 悬停操作槽，消除行尾徽章与开关跳动。

## [v1.6.0] - 2026-12-05

- **Codex / DSH 浏览器 MCP 与档位 2 跨进程实时托管桥接**：`chrome-mcp.ts` 优先直连预装 `runtimes/chrome-mcp` 并加锁按需安装（消除并发 `npx` 缓存竞态），Codex 自动注入 `default_tools_approval_mode="approve"` 与 `startup_timeout_sec=30`；Sidecar 新增受 32 位 hex Token 保护的 `/api/browser/ensure` 与 `/api/browser/release` 本地桥接端点并发布 `<dataDir>/browser-bridge.json`，打通 `runner.ts`、`cli.ts`、`BrowserSessionManager` 对 `closeRunSessions(runId)`、loopback 首跳授权与 MCP 新建页的全生命周期追踪。
- **子代理真实事件归一化与跨阶段异步聚合**：Codex `collab_tool_call` 为空接收列表兜底稳定 `agent_id` 并补齐 `exit_code` 与终态 `ended` 事件；DSH 将 `subagent_start` 真实 UUID 关联回填父 `subagent` 工具调用去重；前端在 Turn/会话级按 `agent_id` 跨阶段全局配对命令与输出，避免切碎父工具组或虚增父耗时。
- **详情流 Quiet Editorial 统一重构与输入框上方抬升托盘（`#region-detail-dock`）**：浏览器动作回归原生 `.work-cmd` / `.work-tool-group` 搭配按需轻量 `browser-card` 视口（去除伪 macOS 圆点、单图 `1/1` 与重复步骤抽屉），工具读图缩略图收进 `<details class="work-cmd">` 折叠内并移除思考外重复图片条，思考行跨 `Drafting response` 自动合并去重；将异步子代理列表（`.subagent-list`，默认关闭）与对齐后的无框细线 Diff 行（`.turn-changes-card`）共同移出正文滚动流，作为高一层级的圆角抬升托盘固定于底栏输入框正上方。

## [v1.5.1] - 2026-12-05

- **修复预设规则属性顺序差异导致「待应用到全局」常驻**：`buildBuiltinPresetsMap` 统一经 `normalizeResponsibilityRule` 规范化输出，前端 `areRulesEqual` 改为与键序无关的逐字段结构比对（保留规则与 `path_globs` 顺序校验），应用到全局后状态即时同步为已应用。
- **精简算力模式与会话胶囊文案**：移除中英文 `全力 ` / `All-in ` 前缀（改为 `主助手` / `Codex` / `DSH` 及命中徽标 `⚡ Codex` / `⚡ DSH`），解决会话顶部胶囊文字截断问题。

## [v1.5.0] - 2026-12-05

- **职责一等公民扁平列表与双级拖拽排序**：移除冗余「主助手 / 独立职责」分区标题与盒中盒嵌套，合并顶部自动降级开关至算力模式卡片底部分隔线下方；支持职责单元全局拖拽（`reorderRoleUnits`）与降级组内成员拖拽分级（`reorderRuleInGroup`）。
- **统一「编辑职责」卡片与禁止子行展开**：重构编辑流为职责级 `RoleEditDraft`，点击职责主标题统一编辑名称、触发说明、补充要求、权限边界及内联执行引擎降级链（复用 `.lane-grip` 把手支持卡内拖拽、移除原始 `降级组` 文本框），保存自动同步组内全员并维护 `exclusive_group`；降级子行不再独立展开。
- **精细视觉层级与对齐收敛**：一级职责采用定制 `14×14px` 左侧圆角勾选框与模型同款极简 `· 只读` 微字，子行采用与顶部齐平 `11px` 右缘的 `24×14px` 标准开关，以整行亮起 / 暗下直接表达激活与待命状态（去除静态「备选 / 待命」文案）。
- **全力引擎无损自动改道（Auto-Auto）与配置组开发文档**：`全力 Codex` / `全力 DSH` 模式下优先命中组内对应引擎，对无替补的独立子代理规则在编译层无损改道至目标引擎（自动选模、默认思考、保留原权限）且不可用时按原分组降级；将职责配置组配置指南沉淀至开发文档 [RESPONSIBILITY_GROUPS.md](docs/RESPONSIBILITY_GROUPS.md)（不暴露为 runtime skill）。

## [v1.4.0] - 2026-12-04

- **跨引擎统一控制面与能力矩阵**：净化共享 UI（发送栏、配置、规则编辑）与宿主 MCP 16 项通用调用入参（移除单引擎参数同时完整保留 `delegate_doctor` 与引擎/统计观测域），建立并维护 [ENGINE_CAPABILITY_MATRIX.md](docs/ENGINE_CAPABILITY_MATRIX.md)。
- **Codex / DSH 双引擎浏览器与子代理能力拉齐**：抽离共享 `chrome-devtools-mcp` 启动模块（可写沙箱默认自动接入、只读禁用并支持 `AGY_HUB_BROWSER_URL` 接入托管 Chrome），补齐 Codex `-c mcp_servers.chrome.*` 注入、`mcp_tool_call`（含无图动作格式化与 base64 截图临时落盘入流）、`web_search` 与 `collab_tool_call` 子代理事件归一化及 DSH `agent_title` 透传。
- **内联子代理任务卡片与全宽迷你浏览器卡片**：移除旧版底部 `tool-timeline` 与 `subagent-tree`，落地双引擎共用的时间线内联折叠子代理卡片与全宽 `16:10` 迷你浏览器卡片；不永久囤积历史截图，修复 `/api/media/image` `404`（`not_found`）回落至温和的「图片已清理」占位（零裂图、零裁剪）。
- **档位 2 托管无头内置浏览器、CDP 直播与一键接管交接**：新增 `BrowserSessionManager`（托管 `--headless=new --window-size=1280,800` Chrome、独立持久 `browser-profile`、并发前景窗 `Page.startScreencast` 推流与退出零残留回收）、`/api/browser/*` 与 SSE 实时画面流、白描边动态代理光标与磨砂脉冲三点「思考中…」胶囊、极简磨砂「停止并接管」按钮、人工键鼠/工具栏控制（透传 `'human'` 身份）、OAuth 登录交接以及 SSRF/支付/危险下载/凭据脱敏常驻安全护栏。

## [v1.3.0] - 2026-12-04

- **会话内图片展示、输入与灯箱全链路**：支持在 Direct 与 Follow-up 输入框粘贴、拖拽、选择上传图片（单条最多 8 张、单张上限 10 MB，追问队列持久化自动剥离 base64 并按 8 图分批出队）；支持在思考与执行块内外（`.tool-image-strip` 与折叠态 `.worked-media-strip`）展示读图/生图双层缩略图；Markdown 渲染支持远程 `https://`、`data:image/*` 与受工作区/媒体目录/历史引用约束的安全本地代理读图（前置阻断 Windows UNC 与远端 `file://` 并防止历史 symlink 越界），并提供全局灯箱预览（左右切换、`Esc` 关闭、一键复制路径）；补齐 Codex `resume --image` 转发、DSH 附件与 `read_image` 解析，以及网关 `/models` 动态识图能力缓存（`image_models`）与非识图模型提示。
- **DSH 原生 Chrome MCP 浏览器与逐条命令人工审批**：支持在全局、分工规则或单次会话运行中按需开启隔离的 `chrome-devtools-mcp@0.12.0` 浏览器控制（`read-only` 沙箱下强制禁用写宿主文件的 Chrome MCP，受控 `cwd` 与纯净 `npx-cli.js` 环境变量防止工作区劫持，并在退出/超时/中断时清理进程树）；新增基于文件 IPC 的 `@deepseek-ai/dsh-user-approval` 逐条命令人工审批桥接（默认 `never` 保无人值守，可选 `ask`，支持对象化 `displayReason` 提取、完整命令留存、可写根目录自签校验、多笔重叠审批独立保活与 `/api/approvals` 实时审批卡片）；同步补充 DSH 工具面总表（`/api/tool-surface`）、DeepSeek 官方联网搜索勾选及嵌套子代理树。
- **三套内置分工预设、顺位降级链与模型体验重构**：将内置分工预设重构为「精兵攻坚 / 并行流水线 / 主控轻载」，支持互斥组顺位降级与自动替补、解耦引擎优先级；全端统一返回按钮与图标为 SVG 及胶囊样式；合入 DSH 全思考档位表（含 `xhigh` / `max`）与统计页模型排序及低效模型折叠。
- **Windows 无黑框后台 Worker 启动**：新增 [spawn-worker.ts](src/core/spawn-worker.ts) 隐藏控制台启动中继（`windowsHide: true` 且保持可继承隐藏控制台），彻底解决 Windows / Electron（`Antigravity.exe` `ELECTRON_RUN_AS_NODE=1`）环境下启动运行时弹出 `conhost.exe` 黑框及 `0xC0000142` 异常退出的问题。

## [v1.2.6] - 2026-12-04

- **统一按钮主题与布局对齐**：在 `styles.css` 抽离主题自适应 `--btn-*` 变量统一全端胶囊与按钮对比度；将「+ 新增方案」移至方案胶囊列表末尾（`.scheme-add-pill`）并移除重复的内置存为方案按钮；修正会话页当前对话/项目条左侧多余占位、`h2` 垂直居中以及双胶囊右侧对齐。
- **扁平化配置页全局状态栏**：去掉 `.resp-apply-bar` 厚重外框，改为上下极细分隔线通栏与弱化已同步文本，并确保操作按钮换行后保持右对齐。
- **统一列表关闭/删除图标样式与展示方式**：抽离 `.row-del-btn`（`22px × 22px` 中性圆形图标，仅直指时红显），在引擎服务商（`.dsh-prov-item`）、Codex 账号（`.codex-acct-item`）与职责规则行（`.lane-item`）统一默认收起不占宽、悬停/聚焦时展开显示，并隐藏不可删规则的冗余禁用图标，同步统一编辑/新建弹窗关闭按钮尺寸。

## [v1.2.5] - 2026-12-04

- **提升双胶囊按钮在深色主题下的对比度**：优化 `styles.css` 中 `.scope-bind-btn` 继承态（`.is-inherited`）与覆盖态（`.is-bound`）的边框、底色与文字前景混色对比度，并补充悬停高亮态，解决纯黑背景下双胶囊发暗看不清的问题。

## [v1.2.4] - 2026-12-04

- **会话/项目行双胶囊作用域控制（分工方案 + 优先引擎正交继承）**：在 `scopes.ts` 与 `run-tree.ts` 将分工方案（`template_id`）与优先引擎（`usage_priority`）拆分为两条正交三层继承链（`本对话 → 本项目 → 全局`），去掉胶囊下拉小箭头并统一 `--sans` / `12px` / `500` 字体样式（虚线浅灰表示继承、实线高亮+引擎色点表示覆盖）；严格保留 `hasEnabledRuleForPriority` 分组规则守卫，切换方案或读取生效上下文时自动校验与安全回退不兼容的优先级，仅覆盖优先引擎也触发单次 Hook 注入与恢复。
- **「分工配置」升级为纯配置工作台与显式应用**：在 `responsibilities.ts` 与 `app.ts` 拆分正在查看/编辑的本地草稿与当前全局生效路由（切方案、增删改/开关/拖拽规则及切换算力优先级均不再立即改写全局与 `AGENTS.md`）；新增 `POST /api/responsibilities/templates/save` 独立保存自定义方案，以方案胶囊绿点/黄点与统一胶囊风格状态动作条展示「当前全局状态」，并提供「还原」「保存方案 / 存为方案」与显式「应用到全局」。
- **并发快照合并与同步失败回滚保护**：在核心 `saveResponsibilities` 与 `applyResponsibilityPreset` 的同一文件锁内支持 `preserve_templates` 合并，防止跨窗口/并发操作覆盖模板改动或复活已删除方案；若 `rules/AGENTS.md` 同步失败或受管标记无效则自动回滚 `responsibilities.json` 并报错，确保配置与规则文件严格一致。

## [v1.2.3] - 2026-12-04

- **修复更新进度条回退并移除原始计数后缀**：在 `runtimes.ts` 与 `updater.ts` 维护单调递增 `maxPct`（多源回退重装与无 `Content-Length` 流式下载不再回跳百分比），在前端 `applyRuntimeProgressPayload` 与 `pollUpdateProgressOnce` 增加 `updated_at` 防乱序与 `Math.max` 单调保护；移除 `正在下载安装…` 旁令人困惑的 `(2)` / `(8)` 原始请求次数。
- **消除更新完成瞬间按钮闪现并完善丝滑动画**：完成态调用 `triggerRuntimeDoneCelebration` 乐观同步版本并停留 `1400ms` 展示绿色完成反馈后平滑收起，彻底消除等待刷新期间重新闪现「更新」按钮或提示条的问题；引擎页轮询改为原位 DOM 局部更新进度条（`patchEnginesProgressInPlace`），顶部更新横幅增加 `max-height` / `opacity` 丝滑入场与退场过渡。
- **胶囊化更新按钮与绿色圆圈打勾动画**：将顶部横幅更新按钮及引擎页安装/更新按钮统一改造为与方案切换一致的描边圆角胶囊样式，新增 `OK_CHECK_SVG` 绿色圆圈弹入与对勾描边动画。

## [v1.2.2] - 2026-12-04

- **修复引擎更新命中旧缓存导致进度条走完不升级（Codex / DSH 共用）**：将 `installOrUpgradeBackend` 的 npm 参数从 `--prefer-offline` 改为 `--prefer-online` 以强制向源站校验 `@latest`；新增预期版本（`runtime-update-cache.json` / `targetVersion`）校验与滞后源回退机制，重试前完整清理暂存目录中的 `node_modules`、`package.json` 与 `package-lock.json`，若所有源仍低于预期版本则返回失败并保留原运行时目录。
- **消除「引擎」页重复更新进度条并修正非引擎页横幅交互**：处于「引擎」页时隐藏顶部全局引擎更新提示与进度条（保留各引擎卡片内进度条与插件自更新提示）；在「会话 / 配置 / 统计」页点击横幅上的「更新引擎」留在当前页以顶部进度条原位展示进度，仅点击引擎横幅非按钮区域时跳转至「引擎」页。

## [v1.2.1] - 2026-12-04

- **DSH 服务商密钥自动迁移与探活修复**：在 `gateways.ts` 为旧版 `secret_ref === id` 条目增加幂等、崩溃安全且无锁重入死锁的自动迁移（统一迁移至 `gw:<id>` 并清理无引用旧键），在 `probeGatewayEndpoint` 查库解析已存密钥与 `extra_headers`；前端草稿完整保留 `auth_type`、`secret_ref`、`extra_headers` 及 `openai-responses` 协议，解决编辑页「重新拉取」报错与无新密钥保存丢失密钥的问题。
- **恢复外部引擎调度强阻断纪律**：在动态编译路由模板、规则与技能文档以及 `stale_mcp` 恢复指引中明确匹配外部引擎职责的任务须通过 `delegate_start` 派发，遇到 `stale_mcp`、配额耗尽或鉴权/配置故障等不可重试阻断须立即停机上报，禁止静默本地回退（物理门禁保持默认关闭）。
- **修复配置页方案切换画面跳变**：将 `.pane`、`.detail-stream`、`.drawer-list`、`.drill-body` 改为 `overflow-y: scroll` 配合透明滚动条槽位消除 Chromium 6px 横向抖动；固定 `.scheme-desc-row` 高度、统一 `.scheme-pill` 字重，并移除内置预设点击时的置灰重绘闪烁。

## [v1.2.0] - 2026-12-04

- **Codex 多账号池与自动热切换**：支持通过浏览器登录、设备码、本机迁移或粘贴 `auth.json` 导入多套隔离 `CODEX_HOME`（按 JWT `account_id`/`email` 去重与老目录兼容迁移）；支持「顺位消耗 / 余量优先 / 临期优先」三种调度策略、同 `SESSION_ID` 粘滞绑定、全池耗尽才触发 `quota-guard` 熔断，以及运行期遇限额标冷却并采用策略 B 换号新开线程续跑；引擎页采用对齐 `.dsh-nested` 的拖拽排序账号列表，统计页复用多行胶囊展示各账号额度与切换。
- **项目级与会话级作用域配置隔离（`Session > Workspace > Global`）**：通过 `dataDir/scopes.json` 实现零侵入的职责模板挂载；`PreInvocation` 按配置哈希增量注入或恢复全局矩阵，`PreToolUse` 自动补齐漏传的 `conversation_id` 与 `runner.ts` 路由对齐；会话页项目/对话分组头及 0 记录上下文条右侧新增轻量 Popover 一键挂载预设或恢复继承。
- **独立 Worker 进程执行与引擎优先级强覆写**：`delegate_start` 改为与 CLI 共用 `cli.mjs worker` 独立后台子进程运行，彻底消除 MCP 短连接/进程生命周期导致的 `Run did not report completion (worker may have exited)` 报错并补充 liveness 耗时恢复；对称强化 `usage_priority`（`codex` / `dsh`）对常规职责矩阵的优先级覆写。

## [v1.1.30] - 2026-12-03

- **修复单栏会话列表点击返回后永久高亮**：在 `run-tree.ts` 将 `.session-row` 的 `is-active` 状态限定为详情视图（`state.mobilePane === 'detail'`），避免鼠标点击进入会话并返回列表后持续保留蓝色选中高亮，同时在 `styles.css` 补充 `.session-row:focus-visible` 区分纯键盘焦点反馈。

## [v1.1.29] - 2026-12-03

- **详情流原生胶囊化与通透排印**：参照 Antigravity 原生对话风格，回复正文与思考过程回归无边框通透排印，收敛警告/报错提示条与行内代码胶囊；顶部信息区与标题文字左缘精准对齐并构建三级视觉梯度，底部输入框重塑为一体式大圆角胶囊与圆形发送图标。
- **无按钮点击展开输入气泡与每轮改动卡**：移除输入气泡外置展开按钮，改为点击胶囊展开、点击外部/失焦/按 Esc 自动收回；改动统计条迁入每轮回复末尾（`.turn-changes-card`），支持内联展开文件与增删行数并直达 Diff 抽屉。
- **滚动条预留槽位防跳变**：收窄全局滚动条至 `6px` 并为 `.detail-stream` 及各纵向滚动容器统一启用 `scrollbar-gutter: stable`，消除展开/收回内容跨过滚动阈值时的横向抖动跳变。

## [v1.1.28] - 2026-12-03

- **详情流平滑折叠动画与气泡/告警重塑**：启用 `interpolate-size: allow-keywords` + `::details-content` 平滑开关过渡（附老内核 WAAPI 降级）及长提示词高度渐隐展开动画；移除多余「引擎回复」字样，重塑输入/输出圆角气泡与左 accent 图标化警告/报错 Callout 及失败胶囊标签。
- **详情页标题去重与顶栏对齐**：移除 `.detail-intro` 内重复的 `<h1 class="detail-title">`，由顶栏 `.detail-bar-title` 作为唯一主标题并补充完整悬停提示；同步微调返回箭头光学左对齐、状态指示防挤压、元信息中点分隔与信息胶囊 `26px` 等高对齐。
- **全插件统一字体族与七级字阶**：在 `:root` 建立 `--sans` / `--mono` 与七级语义字号变量（`--fs-hero` / `--fs-title` / `--fs-body` / `--fs-ui` / `--fs-sub` / `--fs-micro` / `--fs-chart`），全仓 231 处样式统一迁移、消除零碎小数像素字号，并使「思考与执行」与回复正文保持同等字阶（`14px / 22px`）。

## [v1.1.27] - 2026-12-03

- **隐藏当前套餐不含的 5 小时限额**：修复 `codex-quota.ts` 在 Pro Lite 等无 5h 限额套餐上误复活历史过期 5h 窗口（显示 `已用 100% / 已过重置时间`）的问题，按最新非滞后观测门控输出。
- **自动化态单开自动收回与改动文件可折叠**：整条会话内同时仅自动展开当前运行中的 1 个「思考与执行」与 1 个活跃工具组，完成后或正文回复出现时自动收回；无论单文件还是多文件「改动文件」均改为默认收起的可折叠分组并精简为尾段路径，子工具行合并双图标槽位消除视觉杂乱。
- **详情页五级字体阶梯放大理顺**：按会话标题（`16px`）→ 回复正文（`14.5px`）→ 提示词与思考主线（`13.5px`，活跃态平滑缩放）→ 折叠摘要与工具行（`12.5px`）→ 元信息与输出（`12px` / `11.5px`）重整全流字号与明暗层级。

## [v1.1.26] - 2026-12-03

- **进行中思考标题平滑缩放动画**：统一进行中与已完成思考标题的字号（`12px`）与字重（`400`），改为 GPU `transform: scale(1.06)` 放大强调并补充入场 `@starting-style` 缓入与 `280ms` 结束回落过渡，消除 Windows 下切换瞬间的字体与行高跳变。
- **工具调用列表重构与 Windows 壳层清理**：`formatCommandLabel()` 自动剥离 `cmd.exe /d /s /c`、`powershell -Command`、`bash -lc` 等外壳前缀并保留完整复制命令；以 12px 分类小图标替代重复「命令」胶囊，成功态收敛为静音淡绿对勾，复制按钮改为悬停浮现并优化父子层级对比。
- **会话卡片停止按钮严格居中**：将停止/确认按钮独立至 `.session-row` 右侧垂直居中容器，并将 `STOP_SVG` 调整为 `12×12` 偶数对称网格，解决按钮偏上与内部方块偏 1px 的问题。

## [v1.1.25] - 2026-12-03

- **修复当前周期 1 秒时间戳漂移导致「本周期剩余」显示 `—`**：在 `codex-quota.ts` 的 `limit()` 中固定对齐当前活跃周期的 `resets_at`，并在统计页 `findCurrentCycleKey()` 中补充 `start_at` 匹配与 `120s` 漂移容差，彻底解决周重置时间 1 秒抖动导致本周期未被识别、剩余额度错归入「往期未用」的问题。

## [v1.1.24] - 2026-12-03

- **修复 Codex 周期刷新分裂与数据虚增**：`splitCycles()` 增加 `resets_at` 单调性保护与历史周期回溯归属，彻底解决多并发会话跨刷新边界上报滞后旧周期导致 1 次刷新裂出多个假周期、已用/往期未用与今日周耗虚增、以及最新限额被滞后快照回滚的问题；同步加固同 `resets_at` 短暂跌落反弹检测与未激活 `0%` 滚动窗口吸收。
- **周额度早期估值防抖与快照账号隔离**：周周期 `used_percent < 3%` 时保留实际支出并暂缓生成 `capacity_usd` 与环比波动，消除刚刷新时 1% 整数粒度引起的估值剧烈跳变与历史柱误标红；`quota-snapshots.json` 升级为带 `account_id` 的 v2 账本并与实时查询缓存同步按账号隔离。

## [v1.1.23] - 2026-12-03

- **拉正思考粗细对比并优化全流字体层级**：已完成思考降为 `400` 柔白、进行中思考保持 `500` 亮银光泽与微间距跳动省略号，解决 Windows 灰度渲染下活跃行偏细偏暗的问题，并梳理顶栏 / 回复正文 / 思考 / 工具 / 元信息五级字号阶梯。
- **工具组与命令行无边框美化**：去掉 `.work-tool-group` 与 `.work-cmd` 的外框和灰底，改为悬停泛柔底的无边框平铺行，展开子项与命令输出用细左竖线缩进，并轻量化状态标签。

## [v1.1.22] - 2026-12-03

- **聚焦最底部活跃思考小标题并加入跳动三点省略号与已完成句号**：取消外层「思考与执行」汇总栏光效，仅对运行中且尚未开始正文回复的最底部思考小标题（含 Codex 阶段里程碑与流式思考）启用金属光泽与错峰跳动三点省略号，已思考完成的小标题统一以英文句号结尾。
- **移除常驻底部「思考中…」方框卡片**：将其简化为无边框冷启动文字兜底，仅在刚发送任务且尚无任何思考/工具/回复事件时显示，有进展后立即隐藏。

## [v1.1.21] - 2026-12-03

- **修复运行态文字流光遮挡并优化为光泽扫光**：修正 `.shimmer-text` 位移溢出导致文字发虚或整段消失的问题，补充底层底色兜底并改用五段金属/玻璃光泽渐变匀速扫过，避免频闪与遮挡。
- **去掉思考条目多余圈圈图标**：思考完成后仅保留干净文字（及可展开箭头），不再显示左侧星芒/旋转圆圈图标，进行中的里程碑与流式思考统一采用文字光泽提示。
- **顶部「会话」Tab 光泽对齐当前作用域**：改按当前选中的范围（本对话 / 本项目 / 全部）判断运行中会话，本对话无进行中任务时顶部「会话」保持静止。

## [v1.1.20] - 2026-12-03

- **分工规则支持对应引擎 3 档权限并打通执行透传**：将规则编辑区的单一「仅只读」勾选框改为按引擎展示真实权限档位（Codex 沙箱权限 / DSH 权限模式：`仅查看` / `可修改代码` / `完全权限`），并修复 `runner.ts` 正确继承规则级权限配置。
- **编辑器与跨引擎迁移体验优化**：将「触发说明」统一为单行输入框；跨引擎拖拽触发迁移草稿时增加整卡琥珀色边框、模型栏「待重选」徽章、自动滚动定位与 Toast 提示。
- **会话顶栏精简与流光对比度提升**：移除顶部「会话」大标签上的 `(N)` 数量角标，并拉高暗色主题下运行态文字流光（Text Shimmer）的对比度。

## [v1.1.19] - 2026-12-03

- **分工编辑器真实思考深度与跨引擎迁移提醒**：思考深度选项改为按目标引擎与模型真实能力动态生成（Codex 按模型目录读取，DSH 展示 `none`–`max`，主助手自动隐藏）；跨引擎拖拽或切换归属遇到不兼容模型、思考深度或仅只读限制时，先以草稿态在目标分组展开提示并支持一键适配建议或撤销还原。
- **运行态文字流光动效（Text Shimmer）**：当有会话在后台工作时，为顶部「会话」Tab、运行中会话标题、详情顶栏以及会话内流式思考、运行中工具标题与底部状态提示统一开启柔和文字扫光，替代原闪烁圆点与脉冲环，并兼容系统的减弱动态效果设置。

## [v1.1.18] - 2026-12-03

- **分工编辑器补回「触发说明」并修复覆盖问题**：编辑规则时可直接查看和修改「触发说明」，保存不再将其静默覆盖为场景标题；同步消除 `rules/AGENTS.md` 中标题与说明相同时的重复拼接。
- **DSH 会话模式切换（精简 / 标准 / PTC）**：在引擎页与配置层新增 DSH 会话模式开关，续聊自动锁定原会话模式并适配对应工具映射。

## [v1.1.17] - 2026-12-03

- **实时流式思考与草稿预览**：新增 DSH 无头流式输出监听机制，并补全 Codex 流式增量事件支持，边思考、边作答实时呈现。
- **DSH 工具可读化映射与并发配对**：将查找、读写、改码、命令行与待办工具展示为紧凑清晰的操作行并按调用号精准匹配结果；同时优化历史记录里旧格式工具展示。
- **思考主线优先与工具分组折叠**：仅自动展开运行中的最新一步思考并附带滚动限高，历史思考自动收起，同一阶段连续 2 个以上工具自动折叠为分组摘要，不再淹没思考主线。

## [v1.1.16] - 2026-12-03

- **DSH 思考强度与旧锁定清理**：修复 DSH 引擎思考强度声明对齐，清理配置中残留的隐藏全局锁定选项。

## [v1.1.15] - 2026-12-03

- **插件更新不再打断当前会话**：移除 MCP 空闲自动退出机制，磁盘升级插件后保持当前连接不断开，避免中途失联；同时给出清晰的手动重载或重启提示。
- **面向用户的全新文档体系**：重写中英文首页（`README.md` / `docs/README_EN.md`）与实用玩法指南（`docs/WORKFLOWS.md`），清理过期旧版截图并将技术细节收口至 `docs/REFERENCE.md`。

## [v1.1.14] - 2026-12-03

- **工作流自然协同**：正式接入 `/plan`、`/swarm` 与 `/teamwork` 常用工作流配合；调整调度规则措辞为中性自然口径并完成规则精简瘦身。
- **无输出超时对齐**：统一 Codex 与 DSH 的流式输出保活机制（支持将单次超时设为不限时长），对齐 DSH 报错事件去重与详情页展示。
- **详情页思考深度联动**：修复思考深度下拉框联动异常，未锁定全局选项时自动随当前历史轮次切换。
- **更稳的后台等待与澄清机制**：统一通过本机标准 Node 处理后台任务通知，消除重复错误横幅；良性本地任务遭上游策略误拦时支持最多 2 次技术范围澄清与只读本地回退。

## [v1.1.13] - 2026-12-03

- **Codex 账号统计合并与隔离**：登录同一账号时自动合并宿主机本机 Codex 历史会话并去重统计；切换不同账号时严格隔离并重置周期账本。
- **四页签顶部视觉统一**：统一「会话」「引擎」「配置」「统计」四个页面的顶部间距与标题栏风格。

## [v1.1.12] - 2026-12-03

- **新建会话统一输入框**：重构「会话」空白页交互，在底部停靠统一输入框并自动绑定当前工作区，可在侧边栏直接零主模型消耗派活。
- **分工方案切换器**：将下拉模板升级为完整的方案切换器，支持新建、切换、重命名与删除个人自定义方案，并精简配置页冗余权限控件。

## [v1.1.11] - 2026-12-03

- **Windows 沙箱与多任务稳定性**：修复 Windows 只读委派行为、六路并发审计状态保持、重叠配置保存及详情页铺满显示问题。
- **文件审查体验提升**：消除误报警告横幅，修复子目录内变更文件审查与单文件一键还原。

## [v1.1.10] - 2026-12-03

- **自更新与额度保护闭环**：修复引擎自更新时误覆盖本地分工规则的问题，确保周额度触顶暂停与重置恢复期间规则始终一致。

## [v1.1.9] - 2026-12-03

- **配置交互优化**：保存提示改用悬浮反馈弹框，并为不可用规则或引擎补充原因说明气泡。

## [v1.1.8] - 2026-12-03

- **锁定选项与异常提示增强**：支持单条规则级模型/思考强度锁定、算力消耗优先级防空回退，以及更清晰的错误恢复指引。

## [v1.1.7] - 2026-12-02

- **编辑器模型过滤**：编辑分工规则时，模型下拉列表仅展示当前所选引擎可用且兼容的模型。

## [v1.1.6] - 2026-12-02

- **项目筛选对齐**：对齐「本项目」会话列表过滤逻辑，精简分工列表行排版。

## [v1.1.5] - 2026-12-02

- **轻量 DSH 性能优化**：精简无头启动上下文并缓存环境探测，显著提升响应速度。

## [v1.1.4] - 2026-12-02

- **DSH 新版本兼容**：打通新版 DSH 输出事件流并加固本机 Node 启动兼容性。

## [v1.1.3] - 2026-12-02

- **新增「主控 + DSH 互补」方案**：重整配置交互细节，在无 Codex 环境下也能顺畅开启多引擎并行。

## [v1.1.2] - 2026-12-02

- **消除 Windows 闪窗**：隐藏子进程后台与 Git 命令黑框并重构预设分工规则。

## [v1.1.1] - 2026-12-02

- **引擎安装体验改善**：优化后台异步安装进度显示、Codex 账号登录态与隔离配置目录同步。

## [v1.1.0] - 2026-12-02

- **多引擎架构升级**：正式从单引擎演进为 **Agy Hub** 多引擎架构，引入轻量 DSH、多服务商网关与全新四页签侧边栏仪表盘。

## [v1.0.2] - 2026-12-02

- **历史周期估值修正**：修复空周期导致的历史同比缩水误判问题。

## [v1.0.1] - 2026-12-02

- **Codex 重置自动唤醒**：新增周额度刷新自动唤醒开关，并修复空周期刷新与语言统计细节。

## [v1.0.0] - 2026-12-02

- **纯 Node 架构重构**：彻底摆脱 Python 等外部运行时依赖，支持从旧版 `agy-codex` 无损迁移全部历史会话与周期统计。
