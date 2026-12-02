import type { Lang, RunStatus, UsageTotals } from './types.js';

export function normalizeLang(raw: unknown): Lang {
  const s = String(raw || '').trim().toLowerCase();
  return s.startsWith('zh') ? 'zh' : 'en';
}

export function localeFor(lang: Lang): string {
  return lang === 'zh' ? 'zh-CN' : 'en';
}

export function detectDefaultLang(navLang: string, storedLang: string): Lang {
  if (storedLang) return normalizeLang(storedLang);
  return normalizeLang(navLang);
}

const DICT = {
  en: {
    brand: 'Agy Hub',
    tabLive: 'Live',
    tabRoles: 'Roles',
    tabStats: 'Stats',
    quotaTitle: 'Codex Models',
    quotaAutoTag: 'Auto',
    partialCost: 'Estimates include only models with known prices.',
    quotaTimeLeft: (days: number, hours: number, minutes: number) => days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`,
    resetInFull: (d: string) => `Resets in ${d}`,
    usedPct: (p: string) => `${p} used`,
    cycleSpent: (c: string) => `Spent ${c}`,
    weeklyEstValue: (v: string) => `Full ≈ ${v}`,
    deltaTip: (prev: string) => `Change vs previous cycle (${prev})`,
    moreModels: (n: number) => `${n} more models`,
    accountUsage: 'Account usage',
    localRuns: 'Plugin calls',
    weeklyLimit: 'Weekly limit',
    shortLimit: '5-hour limit',
    noLimit: 'No limit reported',
    noQuota: 'No quota snapshot in local sessions yet.',
    quotaLoading: 'Reading local sessions…',
    quotaFailed: 'Could not refresh account usage.',
    quotaAsOf: 'Last reported',
    credits: 'Credits',
    unlimited: 'Unlimited',
    used: 'Used',
    remaining: 'left',
    resetIn: 'Resets in',
    resetPassed: 'Reset time passed',
    spend: 'Est. cost',
    capacity: 'Full quota value',
    vsLast: 'vs. previous',
    vsPeak: 'vs. peak',
    cycleTitle: 'Cycle valuations',
    monthRange: 'This month',
    quarterRange: '3 months',
    allRange: 'All',
    peakValue: 'Peak',
    currentValue: 'Current',
    capacityTotal: 'Total',
    cycleQuotaUsedTotal: 'Used / Total',
    currentLeft: 'Cycle left',
    pastUnused: 'Past unused',
    cycleInMonth: (c: number, early = 0) => `${c} ${c === 1 ? 'reset' : 'resets'} this month${early > 0 ? ` · ${early} early` : ''}`,
    cycleInMonths: (c: number, m: number, early = 0) => `${c} ${c === 1 ? 'reset' : 'resets'} in ${m}m${early > 0 ? ` · ${early} early` : ''}`,
    cycleAllResets: (c: number, early = 0) => `${c} ${c === 1 ? 'reset' : 'resets'} total${early > 0 ? ` · ${early} early` : ''}`,
    cycleEarlyMark: 'Early reset',
    cycleManualReset: 'Manual reset',
    resetCardBadge: (n: number) => `Reset card ×${n}`,
    resetCardTip: (title: string, expires: string) => (expires ? `${title} · Expires ${expires}` : title),
    cycleSummaryTip: (tot: string, avg: string) => `Total full value ${tot} · Avg ${avg}/cycle`,
    cycleQuotaTip: (cycles: number, total: string, used: string) => `${cycles} ${cycles === 1 ? 'cycle' : 'cycles'} (${total} total) · ${used} used`,
    cycleQuotaTipCur: (rem: string) => `${rem} left this cycle`,
    cycleQuotaTipPast: (unused: string, closed: number, util: string) => `${unused} unused across ${closed} past ${closed === 1 ? 'cycle' : 'cycles'} (${util} used)`,
    cycleQuotaNoPastTip: 'No ended cycles yet',
    cycleLegShrink: 'Shrunk vs now',
    cycleLegGrow: 'Grown vs now',
    cycleDrillBack: 'Back',
    cycleDrillTitle: (date: string) => `${date} segments`,
    cycleDrillAvg: (v: string) => `Avg ${v}`,
    cycleDrillBase: (v: string) => `Base ${v}`,
    cycleDrillSurge: (x: string) => `${x}× faster`,
    cycleDrillConc: (peak: number, _p90?: number) => (peak <= 1 ? '1 chat at a time' : `Up to ${peak} chats at once`),
    cycleDrillExternal: 'Other device · 0 local calls',
    cycleDrillGap: 'With idle gap',
    cycleDrillOneSample: '1 snapshot',
    cycleDrillLowSample: 'Early sample',
    cycleDrillNoSegs: 'No segment data yet',
    cycleDrillUsed: (p: string) => `${p} quota`,
    cycleDrillClickHint: 'Click bar for segments',
    noCycles: 'No weekly cycles in this period.',
    tokenHero: 'Tokens excluding cache reads',
    exclCache: 'Excluding cache reads',
    convsCount: (n: string) => `${n} sessions`,
    sessionCount: 'Sessions',
    inputUsage: 'Input',
    outputUsage: 'Output',
    cacheReads: 'Cache read',
    weekShare: 'Weekly quota',
    localSynced: 'Local sync',
    liveSynced: 'Live sync',
    heatTitle: 'Activity',
    am: 'AM',
    pm: 'PM',
    activeHours: (n: number) => `Active ${n}h today`,
    activeToday: (a: boolean) => (a ? 'Active today' : 'No activity today'),
    activeDaysOf: (a: number, n: number) => `Active ${a} / ${n} days`,
    activeDaysInWeeks: (a: number, w: number) => `Active ${a} days in ${w}w`,
    hourTip: (h1: string, h2: string, tok: string, c: string) => `Today ${h1}:00–${h2}:00 · ${tok} tokens · ${c} calls`,
    dayTip: (d: string, tok: string, c: string) => `${d} · ${tok} tokens · ${c} calls`,
    activeDays: 'Active days',
    less: 'Less',
    more: 'More',
    weekdaysShort: 'Sun Mon Tue Wed Thu Fri Sat',
    unknownCost: 'Estimate unavailable for this usage',
    modelCatalog: 'Available models',
    weekShareTip: 'Observed weekly quota increases in this period',
    cycleSpendTip: 'Local usage at standard model API prices, in USD',
    callsLabel: 'Calls',
    windowTag: (w: string) => `Window · ${w}`,
    tabSettings: 'Settings',
    refresh: 'Refresh',
    langAria: 'Language',
    doctorOk: 'Ready',
    doctorErr: 'Issue',
    doctorLoading: 'Checking…',
    issuesCount: (n: number) => (n === 1 ? '1 issue' : `${n} issues`),
    modeWindows: 'Windows',
    modePosix: 'POSIX',
    cliMissing: 'CLI not found',
    authOk: 'Authenticated',
    authErr: 'Not logged in',
    modelDefault: 'CLI default',
    quickModel: 'Model',
    quickEffort: 'Effort',
    quickLock: 'Lock',
    quickLockHint: 'Lock model and effort to override automatic Agent selection on next call',
    customOption: 'Custom',
    switchedShort: 'Switched',
    switchedNextCall: 'Switched — takes effect on next Codex call',
    runningBanner: (n: number) => `${n} running`,
    scopeConversation: 'This chat',
    scopeWorkspace: 'Workspace',
    scopeAll: 'All',
    filterAll: 'All',
    sourceCodex: 'Direct',
    sourceTeamwork: 'Teamwork',
    onlyErrors: 'Failed',
    searchPh: 'Search sessions, files, ID…',
    viewAllScope: 'View all sessions',
    activeScopeLabel: 'Scope',
    windowToday: 'Today',
    window7d: '7d',
    window30d: '30d',
    windowAll: 'All time',
    usageTitle: 'Overview',
    callsUnit: 'calls',
    statTotal: 'Calls',
    statSuccessRate: 'Success rate',
    statOkErr: 'Failed / Cancelled',
    statAvg: 'Avg duration',
    statTotalTokens: 'Tokens',
    statCacheHit: 'Cache hits',
    distSource: 'By source',
    distEffort: 'By reasoning effort',
    distModel: 'By model',
    noStats: 'No runs in this window.',
    defaultsTitle: 'Defaults & Locks',
    guardTitle: 'Path Guard Hook',
    guardDesc: 'Blocks Antigravity from editing listed directories directly so changes go through Codex.',
    guardPh: 'Add directory (e.g. src/core)…',
    guardAdd: 'Add',
    guardRemove: 'Remove',
    guardEmpty: 'No protected directories configured (all paths allowed).',
    diagnosticsTitle: 'Environment Diagnostics',
    diagRuntime: 'Runtime',
    diagCli: 'Codex CLI',
    diagCliPath: 'CLI path',
    diagAuth: 'Account',
    diagModel: 'Default model',
    diagEffort: 'Reasoning effort',
    diagSandbox: 'Default sandbox',
    diagTimeout: 'Timeout',
    diagDataDir: 'Data directory',
    lockModelLbl: 'Lock model',
    lockEffortLbl: 'Lock reasoning effort',
    delegationPrefLbl: 'Codex delegation preference',
    delegationConservative: 'Conservative',
    delegationBalanced: 'Balanced',
    delegationAggressive: 'Aggressive',
    delegationDescConservative: 'Syncs to rules/AGENTS.md: delegate only on explicit /codex, hard debugging, core refactors, or requested reviews; Antigravity owns UI craft.',
    delegationDescBalanced: 'Syncs to rules/AGENTS.md: route by capability (not file count)—backend/API/state logic, deep repo research, debugging, reviews & tests to Codex; Antigravity owns all UI layout, CSS & visual QA.',
    delegationDescAggressive: 'Syncs to rules/AGENTS.md: delegate almost all backend logic, deep repo research, bug fixes, refactors & tests to Codex; Antigravity owns UI layout, styling & QA.',
    sandboxWarn: 'Full access disables sandbox protection. Use only in isolated environments.',
    timeoutCustom: 'Custom (s)',
    recheckBtn: 'Re-check',
    copyFixCmd: 'Copy cmd',
    ctrlApply: 'Apply',
    ctrlHook: 'Path guard',
    hookOn: 'On',
    hookOff: 'Off',
    saving: 'Saving…',
    saved: 'Saved',
    sessions: 'Sessions',
    sessionsEmpty: 'No Codex sessions yet.',
    sessionsEmptyHint: 'Run /codex or delegate in /teamwork to inspect live execution here.',
    sessionsFilteredEmpty: 'No sessions match the current filters.',
    tryCommand: 'Copy example',
    showMoreTurns: (n: number) => `Show ${n} more turns`,
    turnsCount: (n: number) => `${n} turns`,
    turnLabel: (n: number) => `Turn ${n}`,
    backSessionsLabel: 'Back to sessions',
    fullView: 'Full',
    exitFullView: 'Split',
    jumpToLatest: 'Jump to latest',
    thinkingLive: 'Thinking…',
    runningCmdLive: 'Running',
    stopRun: 'Stop',
    confirmStop: 'Confirm stop?',
    cancelStop: 'Keep',
    stopping: 'Stopping…',
    sessionLabel: 'Session',
    dirLabel: 'Dir',
    copySid: 'Copy ID',
    copyCmd: 'Copy',
    copied: 'Copied',
    promptLabel: 'Prompt',
    expandPrompt: 'Expand',
    collapsePrompt: 'Collapse',
    responseLabel: 'Codex',
    thinkingLabel: 'Reasoning',
    planLabel: 'Plan',
    editedFilesLabel: 'Edited files',
    exitLabel: (code: number) => `exit ${code}`,
    cmdSucceeded: 'Succeeded',
    cmdFailed: 'Failed',
    cmdNoOutput: 'No command output.',
    filesChanged: (n: number) => (n === 1 ? '1 file changed' : `${n} files changed`),
    noChanges: 'No file changes',
    review: 'Diff',
    continueBtn: 'Continue',
    reviewCodeBtn: 'Code Review',
    retryBtn: 'Retry',
    composerPhResume: 'Direct message to Codex…',
    composerBusy: 'Codex is replying — messages you send now are queued and sent when this turn ends',
    composerPhReview: 'Add review focus (optional)…',
    composerPhRetry: 'Add retry notes (optional)…',
    followupUseDefault: 'Use original',
    followupModelDefault: 'Default model',
    followupEffortDefault: 'Default',
    followupModelLabel: 'Model',
    followupEffortLabel: 'Effort',
    followupSandboxLabel: 'Sandbox',
    followupLockOverride: 'Global lock will override',
    sendBtn: 'Send',
    queueBtn: 'Queue',
    queuedLabel: 'Queued',
    queueRemove: 'Remove queued message',
    queuedNote: 'Queued — will send when this turn ends',
    queueRestored: 'Turn did not finish normally — queued message moved back to the input',
    sendHint: 'Enter to send · Shift+Enter for newline',
    sendingBtn: 'Sending…',
    followupSent: 'Sent to Codex — streaming live',
    followupFailed: 'Could not start the Codex run.',
    drawerTitle: (n: number) => `Changed files (${n})`,
    drawerHeadNote: 'Showing live workspace diff vs HEAD',
    drawerNoRepo: 'Workspace missing or not a Git repo — showing recorded path snapshot.',
    drawerFilterPh: 'Filter paths…',
    copyAllPaths: 'Copy paths',
    close: 'Close',
    loadingDiff: 'Loading diff…',
    emptyDiff: 'No textual diff available.',
    truncatedNotice: 'Diff truncated for display.',
    binaryFile: 'binary',
    selectRun: 'Select a session to inspect its live interaction stream.',
    loadingDetail: 'Loading interaction stream…',
    noEvents: 'No events recorded for this run.',
    fatalLoad: 'Failed to load Agy Hub panel',
    updatedAt: (ts: string) => `Updated ${ts}`,
    justNow: 'just now',
    minsAgo: (n: number) => `${n}m ago`,
    hoursAgo: (n: number) => `${n}h ago`,
    daysAgo: (n: number) => `${n}d ago`,
    updateAvailable: (latest: string, current: string) => `v${latest} available · current v${current}`,
    updateNow: 'Update now',
    updatingTo: (v: string) => `Updating to v${v}…`,
    updatingBtn: 'Updating…',
    updateStageDownloading: (v: string, detail: string) => (detail ? `Downloading v${v} · ${detail}` : `Downloading v${v}…`),
    updateStageVerifying: 'Verifying SHA-256…',
    updateStageExtracting: 'Extracting package…',
    updateStageInstalling: (done: number, total: number) => (total > 0 ? `Installing files (${done}/${total})…` : 'Installing files…'),
    updateReloading: (v: string) => `Updated to v${v}, reloading…`,
    updateRestartNeeded: (v: string) => `Updated to v${v} — reload or restart`,
    updateReloadBtn: 'Reload',
    updateFailed: (msg: string) => (msg ? `Update failed: ${msg}` : 'Update failed'),
    updateRetry: 'Retry',
    copyUpdateCmd: 'Copy cmd',
    viewRelease: 'Release',
    dismissUpdate: 'Dismiss this update',
    quotaPausedBanner: (resetAt: string) => `Codex quota exhausted — delegation auto-paused (resets ~${resetAt})`,
    quotaPausedResume: 'Resume now',
    quotaPausedResuming: 'Resuming…',
    quotaPausedBadge: 'Paused',
    wakeAuto: 'Auto-wake',
    wakeAutoTip: (model: string) => model
      ? `Automatically send one minimal probe on ${model} when the weekly quota resets to 100% unactivated so the 7-day countdown starts immediately`
      : 'Automatically send one minimal probe when the weekly quota resets to 100% unactivated so the 7-day countdown starts immediately',
    wakeAutoOnMeta: (ts: string) => `Last woke ${ts}`,
    wakeBusy: 'Waking…',
    wakeFail: (msg: string) => (msg ? `Auto-wake failed: ${msg}` : 'Auto-wake failed'),
    agyActiveChat: 'Active Antigravity chat',
    agyCurrentBadge: 'Current',
    agyCurrentProjectBadge: 'Current workspace',
    agySubagentBadge: 'Subagent',
    agyUnlinkedGroup: 'Standalone / Legacy Runs',
    agyUnlinkedProject: 'Other projects',
    agyConvFallback: (shortId: string) => `Antigravity chat ${shortId}`,
    agyGroupSessions: (n: number) => (n === 1 ? '1 session' : `${n} sessions`),
    agyConvEmptyTitle: (title: string) => `No subagent sessions in “${title}” yet`,
    agyConvChipLabel: 'Antigravity',
    // Roles / Responsibilities
    rolesTitle: 'Responsibility Matrix',
    rolesSubtitle: 'Define which tasks Antigravity handles natively vs. subagent CLI delegation. Saves compile directly into rules/AGENTS.md & sync Path Guard.',
    rolesPresetBalanced: 'Balanced',
    rolesPresetMaxOffload: 'Max Offload',
    rolesPresetConservative: 'Conservative',
    rolesPresetDualEngine: 'Dual Engine',
    rolesGlobalDelegationModel: 'Subagent delegation model',
    rolesGlobalWaitMode: 'Async wakeup mode',
    rolesWaitCliExit: 'Zero-poll CLI wait (Recommended)',
    rolesWaitMcpBlocking: 'Blocking MCP delegate_wait',
    rolesFallbackOwner: 'Unmatched tasks',
    rolesOwnerAgy: 'Antigravity Native',
    rolesOwnerSubagent: 'Subagent CLI',
    rolesAddRule: 'Add rule',
    rolesPreviewToggle: 'Compiled AGENTS.md',
    rolesPreviewHide: 'Hide preview',
    rolesRuleName: 'Rule name',
    rolesRuleDesc: 'Task match pattern',
    rolesRuleGlobs: 'Path globs (comma-separated)',
    rolesRuleOwner: 'Owner',
    rolesRuleBackend: 'Backend',
    rolesRuleGateway: 'Gateway',
    rolesRuleModel: 'Model',
    rolesRuleSandbox: 'Sandbox',
    rolesRuleEffort: 'Effort',
    rolesRuleStrictGuard: 'Strict Path Guard',
    rolesRuleStrictGuardHint: 'Blocks Antigravity direct writes in matched globs (delegates only)',
    rolesRuleNotes: 'Notes / guidance',
    rolesRuleEnabled: 'Enabled',
    rolesSaveRule: 'Save rule',
    rolesEditRule: 'Edit',
    rolesDeleteRule: 'Delete',
    rolesMoveUp: 'Up',
    rolesMoveDown: 'Down',
    rolesBackendAuto: 'Auto (Follow gateway/rule)',
    rolesGatewayDefault: 'Default gateway',
    rolesCompatWarn: 'Warning: Codex CLI requires Responses or Native OAuth; openai-completions / anthropic-messages require Minimal DSH CLI.',
    rolesSavedNote: 'Responsibilities saved & synced to rules/AGENTS.md',
    // Gateways
    gatewaysTitle: 'API Gateways & Auth',
    gatewaysSubtitle: 'Universal gateways for OpenAI Responses, OpenAI Completions, Anthropic Messages, and Native Codex OAuth. Secrets stay in 0o600 secrets.json.',
    gatewayAddBtn: 'Add gateway',
    gatewayTestBtn: 'Test',
    gatewayTestingBtn: 'Testing…',
    gatewayDefaultBtn: 'Set default',
    gatewayDefaultBadge: 'Default',
    gatewayEditBtn: 'Edit',
    gatewayDeleteBtn: 'Delete',
    gatewayNameLbl: 'Display name',
    gatewayIdLbl: 'Gateway ID',
    gatewayProtocolLbl: 'Protocol',
    gatewayBaseUrlLbl: 'Base URL',
    gatewayAuthTypeLbl: 'Auth type',
    gatewaySecretLbl: 'API Key / Token (leave blank to keep existing)',
    gatewayDefaultModelLbl: 'Default model',
    gatewayModelsLbl: 'Models (comma-separated)',
    gatewayPreferredBackendLbl: 'Preferred CLI',
    gatewaySaveBtn: 'Save gateway',
    gatewayTestOk: (ms: number, count: number) => `Connected (${ms}ms · ${count} models)`,
    gatewayTestErr: (msg: string) => `Failed: ${msg}`,
    // Runtimes / Upstream Watcher
    runtimesTitle: 'Dual CLI Engines & Upstream Sync',
    runtimesSubtitle: 'Lightweight plugin delivery: CLIs are pulled directly from upstream npm without backup bloat. Minimal DSH enforces --omit=optional headless mode.',
    runtimesRegistryLbl: 'npm registry',
    runtimesCheckBtn: 'Check upstream',
    runtimesCheckingBtn: 'Checking…',
    runtimesUpgradeAllBtn: 'Upgrade all engines',
    runtimesInstalledLbl: 'Installed',
    runtimesUpstreamLbl: 'Upstream latest',
    runtimesSourceManaged: 'Managed',
    runtimesSourceSystem: 'System',
    runtimesSourceMissing: 'Not installed',
    runtimesUpToDate: 'Up to date',
    runtimesUpdateAvail: 'Update available',
    runtimesInstallBtn: 'Pull from upstream',
    runtimesUpgradeBtn: 'Upgrade (no backup)',
    runtimesSwitchManagedBtn: 'Manage via Hub',
    runtimesRemoveBtn: 'Remove',
    runtimesBackendUpdateBanner: (summary: string) => `Upstream CLI update available: ${summary}`,
    // Direct Composer & Multi-Engine Badges
    directBtn: 'New Direct Run',
    directTitle: 'Zero-Traffic Direct Subagent Run',
    directSubtitle: 'Bypasses Antigravity model tokens completely and spawns Codex or Minimal DSH CLI straight from Sidecar.',
    directPromptPh: 'Describe task directly for CLI subagent…',
    directCdPh: 'Workspace path…',
    directLaunchBtn: 'Launch directly',
    directLaunchingBtn: 'Launching…',
    directSentNote: 'Direct subagent started — streaming live',
    sourceDelegate: 'MCP Delegate',
    sourceDsh: 'DSH',
    sourceDirect: 'Direct UI',
    distBackend: 'By engine',
    distGateway: 'By gateway',
  },
  zh: {
    brand: 'Agy Hub',
    tabLive: '会话',
    tabRoles: '职责',
    tabStats: '统计',
    quotaTitle: 'Codex 模型',
    quotaAutoTag: '自动刷新',
    partialCost: '估值仅计入已知单价的模型。',
    quotaTimeLeft: (days: number, hours: number, minutes: number) => days ? `${days}天${hours}小时` : hours ? `${hours}小时${minutes}分` : `${minutes}分`,
    resetInFull: (d: string) => `${d}后重置`,
    usedPct: (p: string) => `已用 ${p}`,
    cycleSpent: (c: string) => `本周期已花 ${c}`,
    weeklyEstValue: (v: string) => `满额约 ${v}`,
    deltaTip: (prev: string) => `较上一周期估值（${prev}）变化`,
    moreModels: (n: number) => `其他 ${n} 个模型`,
    accountUsage: '账户用量',
    localRuns: '插件调用',
    weeklyLimit: '每周限额',
    shortLimit: '5 小时限额',
    noLimit: '暂无此限额记录',
    noQuota: '本地会话中暂无额度快照。',
    quotaLoading: '正在读取本地会话…',
    quotaFailed: '账户用量刷新失败。',
    quotaAsOf: '最近记录',
    credits: '积分余额',
    unlimited: '不限额',
    used: '已用',
    remaining: '剩余',
    resetIn: '距重置',
    resetPassed: '已过重置时间',
    spend: '估算费用',
    capacity: '满额估值',
    vsLast: '较上周期',
    vsPeak: '较峰值',
    cycleTitle: '历史周期估值',
    monthRange: '本月',
    quarterRange: '三个月',
    allRange: '全部',
    peakValue: '峰值',
    currentValue: '当前',
    capacityTotal: '总可用',
    cycleQuotaUsedTotal: '已用 / 总可用',
    currentLeft: '本周期剩余',
    pastUnused: '往期未用',
    cycleInMonth: (c: number, early = 0) => (early > 0 ? `本月刷新 ${c} 次 · 提前 ${early} 次` : `本月刷新 ${c} 次`),
    cycleInMonths: (c: number, m: number, early = 0) => (early > 0 ? `近 ${m} 个月刷新 ${c} 次 · 提前 ${early} 次` : `近 ${m} 个月刷新 ${c} 次`),
    cycleAllResets: (c: number, early = 0) => (early > 0 ? `累计刷新 ${c} 次 · 提前 ${early} 次` : `累计刷新 ${c} 次`),
    cycleEarlyMark: '提前刷新',
    cycleManualReset: '主动重置',
    resetCardBadge: (n: number) => `重置卡 ×${n}`,
    resetCardTip: (title: string, expires: string) => (expires ? `${title} · 有效期至 ${expires}` : title),
    cycleSummaryTip: (tot: string, avg: string) => `累计满额估值 ${tot} · 均值 ${avg}/期`,
    cycleQuotaTip: (cycles: number, total: string, used: string) => `${cycles} 个周期共可用 ${total} · 累计已用 ${used}`,
    cycleQuotaTipCur: (rem: string) => `本周期剩余 ${rem}`,
    cycleQuotaTipPast: (unused: string, closed: number, util: string) => `往期未用 ${unused}（已结束 ${closed} 期利用率 ${util}）`,
    cycleQuotaNoPastTip: '暂无已结束周期',
    cycleLegShrink: '较当前缩水',
    cycleLegGrow: '较当前增长',
    cycleDrillBack: '返回',
    cycleDrillTitle: (date: string) => `${date} 分段`,
    cycleDrillAvg: (v: string) => `均 ${v}`,
    cycleDrillBase: (v: string) => `基准 ${v}`,
    cycleDrillSurge: (x: string) => `${x}×加速`,
    cycleDrillConc: (peak: number, _p90?: number) => (peak <= 1 ? '单对话运行' : `最多同时 ${peak} 个对话`),
    cycleDrillExternal: '其他设备消耗 · 本机无调用',
    cycleDrillGap: '跨空闲时段',
    cycleDrillOneSample: '仅 1 次记录',
    cycleDrillLowSample: '样本较少',
    cycleDrillNoSegs: '暂无分段记录',
    cycleDrillUsed: (p: string) => `扣 ${p} 额度`,
    cycleDrillClickHint: '点击柱子查看分段',
    noCycles: '所选时段暂无周额度记录。',
    tokenHero: 'Token 总量（不含缓存读取）',
    exclCache: '不含缓存读取',
    convsCount: (n: string) => `${n} 个对话`,
    sessionCount: '会话数',
    inputUsage: '输入',
    outputUsage: '输出',
    cacheReads: '缓存读取',
    weekShare: '周额度',
    localSynced: '本地同步',
    liveSynced: '实时同步',
    heatTitle: '活跃度',
    am: '上午',
    pm: '下午',
    activeHours: (n: number) => `今日活跃 ${n} 小时`,
    activeToday: (a: boolean) => (a ? '今日活跃' : '今日暂无活动'),
    activeDaysOf: (a: number, n: number) => `近 ${n} 天活跃 ${a} 天`,
    activeDaysInWeeks: (a: number, w: number) => `近 ${w} 周活跃 ${a} 天`,
    hourTip: (h1: string, h2: string, tok: string, c: string) => `今日 ${h1}:00–${h2}:00 · ${tok} tokens · ${c} 次调用`,
    dayTip: (d: string, tok: string, c: string) => `${d} · ${tok} tokens · ${c} 次调用`,
    activeDays: '活跃天数',
    less: '少',
    more: '多',
    weekdaysShort: '日 一 二 三 四 五 六',
    unknownCost: '此用量暂无可用估值',
    modelCatalog: '可用模型',
    weekShareTip: '所选时段内记录到的周额度用量增幅',
    cycleSpendTip: '以模型标准 API 单价估算的本地用量，单位为美元',
    callsLabel: '调用',
    windowTag: (w: string) => `统计窗口 · ${w}`,
    tabSettings: '配置',
    refresh: '刷新',
    langAria: '语言',
    doctorOk: '就绪',
    doctorErr: '异常',
    doctorLoading: '检测中…',
    issuesCount: (n: number) => `${n} 项异常`,
    modeWindows: 'Windows 原生',
    modePosix: 'POSIX',
    cliMissing: '未找到 CLI',
    authOk: '已鉴权',
    authErr: '未登录',
    modelDefault: 'CLI 默认',
    quickModel: '模型',
    quickEffort: '思考',
    quickLock: '锁定',
    quickLockHint: '锁定后覆盖 Agent 自动选择的模型与思考强度',
    customOption: '自定义',
    switchedShort: '已切换',
    switchedNextCall: '已切换，下一次 Codex 调用生效',
    runningBanner: (n: number) => `${n} 个运行中`,
    scopeConversation: '本对话',
    scopeWorkspace: '本项目',
    scopeAll: '全部',
    filterAll: '全部',
    sourceCodex: '直接调用',
    sourceTeamwork: '团队协作',
    onlyErrors: '仅失败',
    searchPh: '搜索会话、文件、ID…',
    viewAllScope: '查看全部会话',
    activeScopeLabel: '统计范围',
    windowToday: '今天',
    window7d: '7 天',
    window30d: '30 天',
    windowAll: '全部',
    usageTitle: '用量概览',
    callsUnit: '次调用',
    statTotal: '调用次数',
    statSuccessRate: '成功率',
    statOkErr: '失败 / 取消',
    statAvg: '平均耗时',
    statTotalTokens: 'Token 用量',
    statCacheHit: '缓存命中',
    distSource: '按来源',
    distEffort: '按推理强度',
    distModel: '按模型',
    noStats: '当前时间窗口内暂无调用记录。',
    defaultsTitle: '默认参数与锁定',
    guardTitle: '路径门禁（Path Guard）',
    guardDesc: '开启后禁止 Antigravity 直接手改以下目录，强制经由 Codex 修改。',
    guardPh: '添加目录，如 src/core…',
    guardAdd: '添加',
    guardRemove: '移除',
    guardEmpty: '未配置受保护目录（当前放行所有路径）。',
    diagnosticsTitle: '环境自检与诊断',
    diagRuntime: '运行模式',
    diagCli: 'Codex CLI',
    diagCliPath: 'CLI 路径',
    diagAuth: '账号鉴权',
    diagModel: '默认模型',
    diagEffort: '推理深度',
    diagSandbox: '默认沙箱',
    diagTimeout: '单次超时',
    diagDataDir: '数据目录',
    lockModelLbl: '锁定默认模型',
    lockEffortLbl: '锁定推理深度',
    delegationPrefLbl: 'Codex 委派倾向',
    delegationConservative: '保守',
    delegationBalanced: '均衡',
    delegationAggressive: '积极',
    delegationDescConservative: '自动同步 rules/AGENTS.md：仅显式 /codex、疑难排查、底层重构或深度审查时委派 Codex，前端 UI 布局与视觉样式由 Antigravity 自行完成。',
    delegationDescBalanced: '自动同步 rules/AGENTS.md：按能力而非文件数分工——后端/API/状态机/深研/排障/审查与测试优先委派 Codex；所有前端 UI 布局、组件与 CSS 视觉样式由 Antigravity 亲自负责。',
    delegationDescAggressive: '自动同步 rules/AGENTS.md：绝大多数后端逻辑、深研、排障、重构与测试优先委派 Codex；前端 UI 布局与视觉样式由 Antigravity 负责。',
    sandboxWarn: '完全访问将绕过沙箱保护，仅建议在隔离环境使用。',
    timeoutCustom: '自定义(秒)',
    recheckBtn: '重新检测',
    copyFixCmd: '复制命令',
    ctrlApply: '应用',
    ctrlHook: '启用路径门禁',
    hookOn: '开启',
    hookOff: '关闭',
    saving: '保存中…',
    saved: '已保存',
    sessions: '会话列表',
    sessionsEmpty: '暂无 Codex 调用记录。',
    sessionsEmptyHint: '在对话执行 /codex 或通过 /teamwork 委派任务后，将在此实时显示。',
    sessionsFilteredEmpty: '当前筛选条件下没有匹配会话。',
    tryCommand: '复制示例',
    showMoreTurns: (n: number) => `展开其余 ${n} 轮`,
    turnsCount: (n: number) => `${n} 轮`,
    turnLabel: (n: number) => `第 ${n} 轮`,
    backSessionsLabel: '返回会话列表',
    fullView: '全屏',
    exitFullView: '分栏',
    jumpToLatest: '跳到最新',
    thinkingLive: '思考中…',
    runningCmdLive: '正在执行',
    stopRun: '停止',
    confirmStop: '确认停止？',
    cancelStop: '取消',
    stopping: '停止中…',
    sessionLabel: '会话',
    dirLabel: '目录',
    copySid: '复制 ID',
    copyCmd: '复制',
    copied: '已复制',
    promptLabel: '提示词',
    expandPrompt: '展开全部',
    collapsePrompt: '收起',
    responseLabel: 'Codex 回复',
    thinkingLabel: '思考过程',
    planLabel: '执行计划',
    editedFilesLabel: '修改文件',
    exitLabel: (code: number) => `退出码 ${code}`,
    cmdSucceeded: '成功',
    cmdFailed: '失败',
    cmdNoOutput: '无命令输出。',
    filesChanged: (n: number) => `${n} 个文件已变更`,
    noChanges: '无文件变更',
    review: '查看 Diff',
    continueBtn: '续修',
    reviewCodeBtn: '审查',
    retryBtn: '重试',
    composerPhResume: '直接向 Codex 继续对话…',
    composerBusy: 'Codex 正在回复中，现在发送的消息会排队，在本轮结束后自动发送',
    composerPhReview: '补充审查重点（可选）…',
    composerPhRetry: '补充重试说明（可选）…',
    followupUseDefault: '沿用原运行',
    followupModelDefault: '默认模型',
    followupEffortDefault: '默认',
    followupModelLabel: '模型',
    followupEffortLabel: '思考',
    followupSandboxLabel: '权限',
    followupLockOverride: '已锁定全局模型/思考强度，将覆盖此处选择',
    sendBtn: '发送',
    queueBtn: '排队',
    queuedLabel: '待发送',
    queueRemove: '移除排队消息',
    queuedNote: '已加入队列，本轮结束后自动发送',
    queueRestored: '本轮未正常结束，排队消息已放回输入框',
    sendHint: 'Enter 发送 · Shift+Enter 换行',
    sendingBtn: '发送中…',
    followupSent: '已发送给 Codex，正在实时响应',
    followupFailed: '无法启动 Codex 运行。',
    drawerTitle: (n: number) => `变更文件（${n}）`,
    drawerHeadNote: '显示工作区当前相对 HEAD 的差异',
    drawerNoRepo: '工作目录不存在或非 Git 仓库，仅展示当时记录的路径快照。',
    drawerFilterPh: '筛选文件路径…',
    copyAllPaths: '复制路径',
    close: '关闭',
    loadingDiff: '正在加载 Diff…',
    emptyDiff: '暂无文本差异内容。',
    truncatedNotice: '内容过长，已截断显示。',
    binaryFile: '二进制',
    selectRun: '请选择一条会话记录以查看实时交互流。',
    loadingDetail: '正在加载交互流…',
    noEvents: '该次运行暂无事件记录。',
    fatalLoad: 'Agy Hub 面板加载失败',
    updatedAt: (ts: string) => `更新于 ${ts}`,
    justNow: '刚刚',
    minsAgo: (n: number) => `${n} 分钟前`,
    hoursAgo: (n: number) => `${n} 小时前`,
    daysAgo: (n: number) => `${n} 天前`,
    updateAvailable: (latest: string, current: string) => `新版本 v${latest} · 当前 v${current}`,
    updateNow: '立即更新',
    updatingTo: (v: string) => `正在更新至 v${v}…`,
    updatingBtn: '更新中…',
    updateStageDownloading: (v: string, detail: string) => (detail ? `正在下载 v${v} · ${detail}` : `正在下载 v${v}…`),
    updateStageVerifying: '正在校验 SHA-256…',
    updateStageExtracting: '正在解压更新包…',
    updateStageInstalling: (done: number, total: number) => (total > 0 ? `正在写入文件 (${done}/${total})…` : '正在写入文件…'),
    updateReloading: (v: string) => `已更新至 v${v}，正在刷新…`,
    updateRestartNeeded: (v: string) => `已更新至 v${v}，重启面板生效`,
    updateReloadBtn: '刷新面板',
    updateFailed: (msg: string) => (msg ? `更新失败：${msg}` : '更新失败'),
    updateRetry: '重试',
    copyUpdateCmd: '复制命令',
    viewRelease: '发布页',
    dismissUpdate: '忽略此版本更新提醒',
    quotaPausedBanner: (resetAt: string) => `Codex 额度已耗尽，委派已自动暂停，预计 ${resetAt} 恢复`,
    quotaPausedResume: '立即恢复',
    quotaPausedResuming: '恢复中…',
    quotaPausedBadge: '已暂停',
    wakeAuto: '自动唤醒',
    wakeAutoTip: (model: string) => model
      ? `周额度重置为 100% 未激活状态时，自动使用 ${model} 发送极简探测以立刻激活新周期倒计时`
      : '周额度重置为 100% 未激活状态时，自动发送极简探测以立刻激活新周期倒计时',
    wakeAutoOnMeta: (ts: string) => `上次唤醒 ${ts}`,
    wakeBusy: '唤醒中…',
    wakeFail: (msg: string) => (msg ? `自动唤醒失败：${msg}` : '自动唤醒失败'),
    agyActiveChat: '当前反重力对话',
    agyCurrentBadge: '当前对话',
    agyCurrentProjectBadge: '当前项目',
    agySubagentBadge: '子智能体',
    agyUnlinkedGroup: '未关联反重力对话',
    agyUnlinkedProject: '未归属项目',
    agyConvFallback: (shortId: string) => `反重力对话 ${shortId}`,
    agyGroupSessions: (n: number) => `${n} 个会话`,
    agyConvEmptyTitle: (title: string) => `反重力对话「${title}」暂无子代理会话`,
    agyConvChipLabel: '反重力对话',
    // Roles / Responsibilities
    rolesTitle: '职责编排矩阵',
    rolesSubtitle: '自由配置哪些任务由反重力主控完成、哪些委派给 CLI 子代理；保存后自动编译写入 rules/AGENTS.md 并同步路径门禁。',
    rolesPresetBalanced: '均衡模式',
    rolesPresetMaxOffload: '极致省流',
    rolesPresetConservative: '保守模式',
    rolesPresetDualEngine: '双引擎分治',
    rolesGlobalDelegationModel: '子代理调度模型',
    rolesGlobalWaitMode: '异步唤醒方式',
    rolesWaitCliExit: '零轮询 CLI 等待（推荐）',
    rolesWaitMcpBlocking: '阻塞式 MCP wait',
    rolesFallbackOwner: '未匹配任务默认归属',
    rolesOwnerAgy: '反重力原生',
    rolesOwnerSubagent: 'CLI 子代理',
    rolesAddRule: '新增职责规则',
    rolesPreviewToggle: '预览 AGENTS.md',
    rolesPreviewHide: '收起预览',
    rolesRuleName: '规则名称',
    rolesRuleDesc: '任务匹配描述',
    rolesRuleGlobs: '路径匹配 Glob（逗号分隔）',
    rolesRuleOwner: '责任方',
    rolesRuleBackend: '执行引擎',
    rolesRuleGateway: '绑定网关',
    rolesRuleModel: '指定模型',
    rolesRuleSandbox: '沙箱策略',
    rolesRuleEffort: '推理强度',
    rolesRuleStrictGuard: '严格路径门禁',
    rolesRuleStrictGuardHint: '命中此 Glob 时禁止反重力直接手改文件，必须走子代理',
    rolesRuleNotes: '附加约束说明',
    rolesRuleEnabled: '启用',
    rolesSaveRule: '保存规则',
    rolesEditRule: '编辑',
    rolesDeleteRule: '删除',
    rolesMoveUp: '上移',
    rolesMoveDown: '下移',
    rolesBackendAuto: '自动（随网关/规则）',
    rolesGatewayDefault: '默认网关',
    rolesCompatWarn: '提示：Codex CLI 仅支持 Responses 或 Native OAuth；openai-completions 与 anthropic-messages 需使用精简 DSH CLI。',
    rolesSavedNote: '职责配置已保存并同步至 rules/AGENTS.md',
    // Gateways
    gatewaysTitle: 'API 网关与鉴权',
    gatewaysSubtitle: '统一管理 OpenAI Responses / OpenAI Completions / Anthropic Messages 与 Codex Native OAuth；密钥以 0o600 单独存储并隔离 HOME。',
    gatewayAddBtn: '新增网关',
    gatewayTestBtn: '连通测试',
    gatewayTestingBtn: '测试中…',
    gatewayDefaultBtn: '设为默认',
    gatewayDefaultBadge: '默认',
    gatewayEditBtn: '编辑',
    gatewayDeleteBtn: '删除',
    gatewayNameLbl: '网关名称',
    gatewayIdLbl: '网关 ID',
    gatewayProtocolLbl: '协议类型',
    gatewayBaseUrlLbl: 'Base URL',
    gatewayAuthTypeLbl: '鉴权方式',
    gatewaySecretLbl: 'API Key / Token（留空则保留原密钥）',
    gatewayDefaultModelLbl: '默认模型',
    gatewayModelsLbl: '模型列表（逗号分隔）',
    gatewayPreferredBackendLbl: '优先引擎',
    gatewaySaveBtn: '保存网关',
    gatewayTestOk: (ms: number, count: number) => `连通成功（${ms}ms · ${count} 个模型）`,
    gatewayTestErr: (msg: string) => `测试失败：${msg}`,
    // Runtimes / Upstream Watcher
    runtimesTitle: '双 CLI 引擎与上游更新',
    runtimesSubtitle: '发布包零内置 CLI：按需直接从上游拉取且不留备份；精简 DSH 强制 --omit=optional 纯 headless 安装。',
    runtimesRegistryLbl: 'npm 源',
    runtimesCheckBtn: '检查上游更新',
    runtimesCheckingBtn: '检测中…',
    runtimesUpgradeAllBtn: '一键升级引擎',
    runtimesInstalledLbl: '当前版本',
    runtimesUpstreamLbl: '上游最新',
    runtimesSourceManaged: '插件托管',
    runtimesSourceSystem: '系统环境',
    runtimesSourceMissing: '未安装',
    runtimesUpToDate: '已最新',
    runtimesUpdateAvail: '有上游新版',
    runtimesInstallBtn: '上游拉取安装',
    runtimesUpgradeBtn: '上游升级（无备份）',
    runtimesSwitchManagedBtn: '转为托管版',
    runtimesRemoveBtn: '移除托管版',
    runtimesBackendUpdateBanner: (summary: string) => `检测到上游 CLI 新版本：${summary}`,
    // Direct Composer & Multi-Engine Badges
    directBtn: '直连派活',
    directTitle: '零反重力流量直连子代理',
    directSubtitle: '不经过反重力主模型与 Token 消耗，直接由侧边栏启动 Codex 或精简 DSH CLI 会话。',
    directPromptPh: '直接向 CLI 子代理下达任务指令…',
    directCdPh: '工作目录路径…',
    directLaunchBtn: '直连启动',
    directLaunchingBtn: '启动中…',
    directSentNote: '直连任务已启动 — 正在实时回传事件流',
    sourceDelegate: 'MCP 委派',
    sourceDsh: 'DSH 执行',
    sourceDirect: 'UI 直连',
    distBackend: '按引擎',
    distGateway: '按网关',
  },
} as const;

export type Translator = (key: keyof typeof DICT.en, ...args: unknown[]) => string;

export function createTranslator(lang: Lang): Translator {
  const table = DICT[lang] || DICT.en;
  return (key, ...args) => {
    const entry = (table[key] ?? DICT.en[key]) as unknown;
    if (typeof entry === 'function') {
      return (entry as (...fnArgs: unknown[]) => string)(...args);
    }
    return String(entry ?? key);
  };
}

export function fmtDuration(ms: number, lang: Lang = 'en'): string {
  const safe = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (lang === 'zh') {
    if (safe === 0) return '0 秒';
    if (safe < 1000) return '<1 秒';
    const totalSec = Math.round(safe / 1000);
    if (totalSec < 60) return `${totalSec} 秒`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分`;
  }
  if (safe === 0) return '0s';
  if (safe < 1000) return '<1s';
  const totalSec = Math.round(safe / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function fmtMode(mode: string, lang: Lang): string {
  const norm = String(mode || '').trim().toLowerCase();
  if (norm === 'posix') return 'POSIX';
  if (norm === 'windows') return lang === 'zh' ? 'Windows 原生' : 'Windows';
  return mode || (lang === 'zh' ? 'Windows 原生' : 'Windows');
}

export function fmtSandbox(sandbox: string, lang: Lang): string {
  const norm = String(sandbox || '').trim().toLowerCase();
  if (lang === 'zh') {
    if (norm === 'read-only') return '只读模式';
    if (norm === 'workspace-write') return '可写工作区';
    if (norm === 'danger-full-access') return '完全访问';
  } else {
    if (norm === 'read-only') return 'Read-only';
    if (norm === 'workspace-write') return 'Workspace write';
    if (norm === 'danger-full-access') return 'Full access';
  }
  return sandbox || '';
}

export function fmtEffort(effort: string, lang: Lang): string {
  const norm = String(effort ?? '').trim().toLowerCase();
  if (lang === 'zh') {
    if (norm === '' || norm === 'auto') return '自动';
    if (norm === 'none') return '关闭';
    if (norm === 'minimal') return '极简';
    if (norm === 'low') return '低';
    if (norm === 'medium') return '中';
    if (norm === 'high') return '高';
    if (norm === 'xhigh') return '极高';
    if (norm === 'max') return '极限';
    if (norm === 'ultra') return '旗舰';
  } else {
    if (norm === '' || norm === 'auto') return 'Auto';
    if (norm === 'none') return 'None';
    if (norm === 'minimal') return 'Minimal';
    if (norm === 'low') return 'Low';
    if (norm === 'medium') return 'Medium';
    if (norm === 'high') return 'High';
    if (norm === 'xhigh') return 'Extra High';
    if (norm === 'max') return 'Max';
    if (norm === 'ultra') return 'Ultra';
  }
  return effort;
}

export function fmtEffortMeta(effort: string, lang: Lang): string {
  const label = fmtEffort(effort, lang);
  if (!label) return '';
  return lang === 'zh' ? `思考：${label}` : `${label} effort`;
}

export function fmtRunStatus(status: RunStatus, lang: Lang): string {
  if (lang === 'zh') {
    if (status === 'running') return '运行中';
    if (status === 'error') return '失败';
    if (status === 'timeout') return '超时';
    if (status === 'cancelled') return '已取消';
    return '已完成';
  }
  if (status === 'running') return 'Running';
  if (status === 'error') return 'Error';
  if (status === 'timeout') return 'Timed out';
  if (status === 'cancelled') return 'Cancelled';
  return 'Completed';
}

export function fmtAuthStatus(statusText: string, authenticated: boolean, lang: Lang): string {
  const raw = String(statusText || '').trim();
  if (lang === 'zh') {
    if (/logged in using chatgpt/i.test(raw)) return '已登录（ChatGPT）';
    if (/logged in using api\s*key/i.test(raw)) return '已登录（API Key）';
    if (/(?:^|\n)\s*logged in\s*(?:$|\n)/i.test(raw)) return '已登录';
    if (/not\s+logged\s+in|unauthenticated|login\s+required|logged\s+out/i.test(raw)) return '未登录';
    if (/timed out/i.test(raw)) return '鉴权检测超时';
    if (/not found/i.test(raw)) return '未找到 CLI';
    if (!raw || /^warning:/i.test(raw)) return authenticated ? '已鉴权' : '未登录';
    return raw;
  }
  if (/logged in using chatgpt/i.test(raw)) return 'Logged in (ChatGPT)';
  if (/logged in using api\s*key/i.test(raw)) return 'Logged in (API Key)';
  if (/not\s+logged\s+in|unauthenticated|login\s+required|logged\s+out/i.test(raw)) return 'Not logged in';
  if (/timed out/i.test(raw)) return 'Auth check timed out';
  if (/not found/i.test(raw)) return 'CLI not found';
  if (!raw || /^warning:/i.test(raw)) return authenticated ? 'Authenticated' : 'Not logged in';
  return raw;
}

export function fmtDoctorIssue(issue: string, lang: Lang): string {
  const raw = String(issue || '').trim();
  if (!raw) return '';
  if (/not authenticated|not\s+logged\s+in|unauthenticated/i.test(raw)) {
    return lang === 'zh'
      ? 'Codex CLI 尚未登录，请在终端执行 codex login 完成鉴权。'
      : 'Codex CLI is not logged in. Run codex login to sign in.';
  }
  if (/cli not found|not found.*--version/i.test(raw)) {
    return lang === 'zh'
      ? '未检测到 Codex CLI，请先安装 @openai/codex。'
      : 'Codex CLI not found. Install @openai/codex.';
  }
  return raw;
}

export function middleEllipsis(value: string, maxLen = 34): string {
  const s = String(value || '');
  if (s.length <= maxLen) return s;
  const sep = s.includes('\\') ? '\\' : '/';
  const parts = s.split(/[\\/]/).filter(Boolean);
  if (parts.length >= 3) {
    const tail = parts.slice(-2).join(sep);
    const head = s.startsWith('/') ? `/${parts[0]}` : parts[0];
    const candidate = `${head}${sep}…${sep}${tail}`;
    if (candidate.length <= maxLen + 4) return candidate;
  }
  const keepEnd = Math.max(10, Math.floor(maxLen * 0.58));
  const keepStart = Math.max(6, maxLen - keepEnd - 1);
  return `${s.slice(0, keepStart)}…${s.slice(-keepEnd)}`;
}

export function fmtTimeout(seconds: number | undefined, lang: Lang): string {
  const s = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : 600;
  return lang === 'zh' ? `${s} 秒` : `${s}s`;
}

export function fmtCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtUsageTotalsLine(usage: UsageTotals | null | undefined, lang: Lang): string {
  if (!usage) return '';
  const input = usage.input_tokens || 0;
  const cached = usage.cached_input_tokens || 0;
  const output = usage.output_tokens || 0;
  const reasoning = usage.reasoning_output_tokens || 0;
  if (input === 0 && cached === 0 && output === 0 && reasoning === 0) return '';
  const cachePct = input > 0 ? Math.round((cached / input) * 100) : 0;
  const parts: string[] = [];
  if (lang === 'zh') {
    parts.push(`输入 ${fmtCompactTokens(input)}`);
    if (cached > 0) parts.push(`缓存 ${fmtCompactTokens(cached)} (${cachePct}%)`);
    parts.push(`输出 ${fmtCompactTokens(output)}`);
    if (reasoning > 0) parts.push(`推理 ${fmtCompactTokens(reasoning)}`);
  } else {
    parts.push(`${fmtCompactTokens(input)} in`);
    if (cached > 0) parts.push(`${fmtCompactTokens(cached)} cached (${cachePct}%)`);
    parts.push(`${fmtCompactTokens(output)} out`);
    if (reasoning > 0) parts.push(`${fmtCompactTokens(reasoning)} reasoning`);
  }
  return parts.join(' · ');
}

export function fmtTurnTokenUsage(rawText: string, lang: Lang): string {
  const raw = String(rawText || '');
  const getNum = (key: string): number | null => {
    const m = new RegExp(`\\b${key}\\s*=\\s*(\\d+)`, 'i').exec(raw);
    return m ? Number(m[1]) : null;
  };
  const input = getNum('input');
  const cached = getNum('cached');
  const output = getNum('output');
  const reasoning = getNum('reasoning');
  if (input === null && output === null) return '';

  return fmtUsageTotalsLine(
    {
      input_tokens: input ?? 0,
      cached_input_tokens: cached ?? 0,
      output_tokens: output ?? 0,
      reasoning_output_tokens: reasoning ?? 0,
    },
    lang
  );
}

export function shortSessionId(sid: string): string {
  const s = String(sid || '').trim();
  if (!s) return '';
  return s.length > 10 ? s.slice(0, 8) : s;
}

export function fmtClockTime(iso: string, lang: Lang): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleTimeString(localeFor(lang), {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

export function fmtRelativeTime(iso: string, t: Translator): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return t('justNow');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t('minsAgo', mins);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('hoursAgo', hours);
  const days = Math.floor(hours / 24);
  return t('daysAgo', days);
}

function escAttr(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function liveDurSpan(
  run: { status?: string; timestamp?: string; duration_ms?: number } | undefined,
  offsetMs = 0,
  lang: Lang = 'en'
): string {
  if (run && run.status === 'running' && run.timestamp) {
    const safeOffset = Number.isFinite(offsetMs) && offsetMs > 0 ? Math.round(offsetMs) : 0;
    return `<span class="num live-dur" data-live-start="${escAttr(run.timestamp)}" data-live-offset="${safeOffset}"></span>`;
  }
  const base = liveDurationMs(run);
  const safeOffset = Number.isFinite(offsetMs) && offsetMs > 0 ? offsetMs : 0;
  return `<span class="num">${escAttr(fmtDuration(base + safeOffset, lang))}</span>`;
}

export function liveDurationMs(
  run: { status?: string; timestamp?: string; duration_ms?: number } | undefined,
  nowMs = Date.now()
): number {
  if (!run) return 0;
  if (run.status === 'running') {
    const started = Date.parse(run.timestamp || '');
    if (Number.isFinite(started)) return Math.max(0, nowMs - started);
  }
  return typeof run.duration_ms === 'number' && Number.isFinite(run.duration_ms) && run.duration_ms > 0
    ? run.duration_ms
    : 0;
}

export function fmtSourceName(source: string, lang: Lang): string {
  const s = String(source || '').trim().toLowerCase();
  if (s === 'delegate') return DICT[lang].sourceDelegate;
  if (s === 'dsh') return DICT[lang].sourceDsh;
  if (s === 'direct') return DICT[lang].sourceDirect;
  if (s === 'codex') return DICT[lang].sourceCodex;
  if (s === 'teamwork') return DICT[lang].sourceTeamwork;
  return source || DICT[lang].sourceDelegate;
}

export function fmtEffortBreakdown(effort: string, lang: Lang): string {
  const label = fmtEffort(effort, lang);
  return lang === 'zh' ? `推理：${label}` : `Effort: ${label}`;
}

export function fmtWorkedBlockLabel(durationMs: number, stepCount: number, lang: Lang): string {
  const safe = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (lang === 'zh') {
    if (safe === 0) return `执行步骤（${stepCount} 步）`;
    return `思考与执行 · ${fmtDuration(safe, 'zh')}（${stepCount} 步）`;
  }
  if (safe === 0) return `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`;
  return `Worked for ${fmtDuration(safe, 'en')} (${stepCount})`;
}
