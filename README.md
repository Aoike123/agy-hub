<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Agy Hub Logo">
</p>

<h1 align="center">Agy Hub</h1>

<p align="center">
  <strong>让 Antigravity 主助手专注交互与视觉，把复杂疑难、长链排障与代码审查流畅分给 Codex 和 DeepSeek 等模型并行完成</strong>
</p>

<p align="center">
  <a href="docs/README_EN.md">English</a> ·
  <a href="docs/WORKFLOWS.md">实用玩法</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="docs/REFERENCE.md">进阶与开发者参考</a> ·
  <a href="https://github.com/Aoike123/agy-hub/releases">Releases</a>
</p>

---

## 它能帮你解决什么问题

使用 Antigravity 2.0 日常开发时，很多时候并不想所有活都挤在主模型一个对话里消耗额度：

- **把额度花在刀刃上**：Antigravity 原生主对话、界面布局与浏览器预览保持不变；真正费上下文或偏硬核的后端排障、并发定位、代码审查与大仓库检索，按你的分工方案自动分给更合适的模型。
- **双引擎并发，不再互相排队**：同时接入 **OpenAI Codex** 与 **DSH**（可挂 DeepSeek、Claude 或任意 OpenAI 兼容服务商），不同任务与不同服务商之间互不阻塞、独立运行。
- **侧边栏直连派活，零主对话消耗**：不想打扰主对话时，直接在侧边栏「会话」页底部输入框向 Codex 或 DSH 发任务，完全不花 Antigravity 主模型额度。
- **Codex 额度看板与自动保护**：随时查看 5 小时限额与本周剩余额度、历史周期消费走势，支持周额度刷新后自动唤醒；周额度用满时自动保护性暂停委派，重置后自动恢复。

---

## 一图看懂怎么协作

```mermaid
flowchart LR
  User["你在 Antigravity 对话或用 /plan /swarm /teamwork"]
  Sidecar["Agy Hub 侧边栏直连派活 (不花主模型额度)"]
  Hub["Agy Hub 智能分工中心 (按你的配置自动路由)"]
  Codex["OpenAI Codex (疑难攻关 · 并发分析 · 代码审查)"]
  DSH["DSH 多服务商池 (DeepSeek · Claude · 兼容模型)"]

  User -->|"复杂逻辑 · 只读审查 · 并行模块"| Hub
  Sidecar -->|"随时单独提问或追问"| Hub
  Hub -->|"独立隔离运行"| Codex
  Hub -->|"多渠道并发运行"| DSH
```

---

## 1 分钟安装

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.sh | bash
```

> **安装说明**：
> - 仅需本机已安装 `Node.js >= 20`，无需配置 Python 或其他额外运行环境。
> - 如果你之前用过旧版 `agy-codex`，安装器会自动把历史记录和配置无损迁移过来，放心覆盖即可。
> - 安装完成后，直接在侧边栏面板即可一键下载或更新所需的 Codex / DSH 运行环境。

---

## 3 步快速上手

1. **连上你的引擎**：打开 Antigravity 侧边栏 **Agy Hub -> 引擎**，安装需要使用的引擎。使用 Codex 可直接网页登录或一键「导入本机」已有登录；使用第三方 API 可在 DSH 下添加服务商与密钥。
2. **选一套分工方案**：切换到 **配置** 页签，从 3 套内置方案里挑选最合手的一套（默认推荐「精兵攻坚」），面板会自动帮你生成好分工规则与按顺位自动降级链。
3. **正常对话或随时旁路派活**：回到主对话继续用平时习惯的方式提问，或配合 `/plan`、`/swarm`、`/teamwork` 协作；也可以随时切到侧边栏 **会话** 页底部直接给助手单独派活、追问和查看改动。

---

## 侧边栏 4 个页面一眼看懂

| 页面 | 你能在这里做什么 |
| :--- | :--- |
| **会话** | 像聊天一样直接向 Codex / DSH 发起新任务或追问（支持粘贴、拖拽或选择图片输入，单条最多 8 张）；工具折叠内按需展开查看读图/生图缩略图并支持全局灯箱预览；可写模式下自动接入双引擎内置托管浏览器与实时接管视口，在输入框正上方独立托盘内统一收口默认折叠的并发异步子代理列表与改动文件（Diff），支持一键对比与单文件还原。 |
| **引擎** | 一键安装、检查更新或卸载 Codex 与 DSH；管理 Codex 账号登录、设备码登录、切号或导入本机账号；在 DSH 下同时挂载多个第三方服务商（支持 DeepSeek 官方联网搜索与识图能力识别）并一键测试连通性。 |
| **配置** | 切换或新建自己的分工方案与组内按顺位自动降级链；随时调节「算力消耗优先级」；设置长任务超时时间与「防误改保护目录」。 |
| **统计** | 查看 Codex 5 小时限额与本周剩余额度、重置倒计时与历史周期热力图；开启「重置自动唤醒」；查看各来源、模型和网关的调用耗时与成功率。 |

---

## 3 套内置分工方案怎么选

| 方案名称 | 谁负责什么 | 适合什么情况 |
| :--- | :--- | :--- |
| **精兵攻坚**（默认） | 主助手写大部分代码，Codex 攻疑难 Bug 与终审（支持自动降级到 Kimi / M4），DSH 做大仓只读调研 | 日常开发、中小需求、单人连续迭代，既保主助手手感又兼顾深度把关。 |
| **并行流水线** | 主助手定契约、分发与合流，Codex 攻核心与审查，DSH 并行写模块、大段新建与扫库，中文文档/文案交 GLM-5.3-Flash（缺失时顺延 step-5 / Kimi） | 模块多、交付量大，需要多引擎同时推进以提升并发速度。 |
| **主控轻载** | 主助手只做决策、视觉定调与验收，常规/大段实现、攻坚与调研全部交给引擎，中文文档/文案交 GLM-5.3-Flash（缺失时顺延 step-5 / Kimi） | 主控额度紧张、长会话或超大仓库，需要最大化保护主控上下文。 |

各方案的攻坚与审查组默认开启按顺位自动降级：当 Codex 停用或额度用尽时，会自动切换至同组备选引擎（Kimi / M4）继续接力，也可在「配置」页一键调整首选顺位。

---

## 常见疑问

<details>
<summary><strong>1. 装上之后会影响 Antigravity 主助手平时的对话吗？</strong></summary>

不会。Agy Hub 不会拦截或替换你的主对话模型。只有遇到命中你开启的分工场景，或你主动在侧边栏发任务时，才会由对应引擎独立接手处理；平时写页面、小改配置和日常聊天依然原汁原味走主助手。

</details>

<details>
<summary><strong>2. API 密钥和 Codex 账号登录安全吗？不同账号会不会串？</strong></summary>

放心。Agy Hub 会将密钥独立加密级权限保存在本地配置中，日志里会自动脱敏隐藏密钥，绝不会随任务记录泄露；同时每次运行都会为不同引擎和网关准备彼此隔离的运行环境。Codex 切号时会自动识别账号身份并隔离周期统计，同一账号则会安全合并本机历史消费。

</details>

<details>
<summary><strong>3. 我是旧版 <code>agy-codex</code> 用户，升级会丢记录吗？</strong></summary>

不会。安装完成后插件会自动迁移旧版数据目录里的历史会话和消费账本，你可以直接在「会话」和「统计」里看到以前的记录。

</details>

<details>
<summary><strong>4. 跑一个特别大的重构或全仓代码审计，会中途超时断掉吗？</strong></summary>

不会因为总耗时稍长就误杀。超时检测是按「连续没有输出思考/进展的空闲时间」计算的，只要引擎还在工作就会自动保持活跃；如果偶尔遇到极长静默任务，也可以在「配置 -> 单次超时」里把时间调长或改为不限时长。

</details>

---

## 更多文档与开源许可

- **实用玩法**：查看 [工作流与分工实战指南](docs/WORKFLOWS.md)，了解怎么选优先级、怎么自然搭配 `/plan` `/swarm` `/teamwork`，以及日常开口技巧。
- **版本记录**：查看 [更新日志](CHANGELOG.md)，了解每个版本的新增能力与体验改善。
- **进阶参考**：面向高阶配置定制与插件开发者，参阅 [进阶配置与开发者参考](docs/REFERENCE.md)（含全部 MCP / CLI 参数、环境变量及本地开发打包命令）。
- **开源许可**：[MIT License](LICENSE) — Copyright (c) 2026 Aoike123
