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
    tabLive: 'Sessions',
    tabEngines: 'Engines',
    tabConfig: 'Config',
    tabStats: 'Stats',
    tabRoles: 'Config',
    tabSettings: 'Config',
    quotaTitle: 'Codex Account Limits',
    quotaTitleShort: 'Account Limits',
    quotaAutoTag: 'Auto',
    partialCost: 'Estimates include only models with known prices.',
    quotaTimeLeft: (days: number, hours: number, minutes: number) => days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`,
    resetInFull: (d: string) => `Resets in ${d}`,
    usedPct: (p: string) => `${p} used`,
    cycleSpent: (c: string) => `Spent ${c}`,
    weeklyEstValue: (v: string) => `Full ≈ ${v}`,
    deltaTip: (prev: string) => `Change vs previous cycle (${prev})`,
    moreModels: (n: number) => `${n} more models`,
    accountUsage: 'Codex Account Usage',
    accountUsageShort: 'Account Usage',
    localRuns: 'Hub Dispatch Usage',
    weeklyLimit: 'Weekly limit',
    shortLimit: '5-hour limit',
    noLimit: 'No limit reported',
    noQuota: 'No Codex quota record yet.',
    quotaLoading: 'Loading Codex account status…',
    quotaFailed: 'Could not refresh Codex account status.',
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
    cycleTitle: 'Codex Cycle History',
    cycleTitleShort: 'Cycle History',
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
    localSynced: 'Local',
    liveSynced: 'Synced',
    heatTitle: 'Activity',
    am: 'AM',
    pm: 'PM',
    activeHours: (n: number) => `Active ${n}h today`,
    activeToday: (a: boolean) => (a ? 'Active today' : 'No activity today'),
    activeDaysOf: (a: number, n: number) => `Active ${a} / ${n} days`,
    activeDaysInWeeks: (a: number, w: number) => `Active ${a} days in ${w}w`,
    hourTip: (h1: string, h2: string, tok: string, c: string) => `Today ${h1}:00–${h2}:00 · ${tok} tokens · ${c} calls`,
    dayTip: (d: string, tok: string, c: string) => `${d} · ${tok} tokens · ${c} calls`,
    hourVolTip: (h1: string, h2: string, tok: string) => `Today ${h1}:00–${h2}:00 · ${tok} tokens`,
    dayVolTip: (d: string, tok: string) => `${d} · ${tok} tokens`,
    activeDays: 'Active days',
    less: 'Less',
    more: 'More',
    weekdaysShort: 'Sun Mon Tue Wed Thu Fri Sat',
    unknownCost: 'Estimate unavailable for this usage',
    modelCatalog: 'Available models',
    weekShareTip: 'Observed weekly quota increases in this period',
    cycleSpendTip: 'Usage valued at standard model API prices, in USD',
    callsLabel: 'Calls',
    windowTag: (w: string) => `Window · ${w}`,
    refresh: 'Refresh',
    langAria: 'Language',
    doctorOk: 'Ready',
    doctorErr: 'Needs attention',
    doctorLoading: 'Checking…',
    issuesCount: (n: number) => (n === 1 ? '1 notice' : `${n} notices`),
    modeWindows: 'Windows',
    modePosix: 'POSIX',
    cliMissing: 'Not installed',
    authOk: 'Signed in',
    authErr: 'Not signed in',
    modelDefault: 'Auto',
    quickModel: 'Model',
    quickEffort: 'Depth',
    customOption: 'Custom',
    switchedShort: 'Updated',
    switchedNextCall: 'Updated — takes effect on next run',
    runningBanner: (n: number) => `${n} running`,
    concRunningCount: (n: number) => `${n} running`,
    concIdle: 'Ready',
    scopeConversation: 'This chat',
    scopeWorkspace: 'Workspace',
    scopeAll: 'All',
    filterAll: 'All',
    sourceDelegate: 'Auto Route',
    sourceDsh: 'DSH',
    sourceCodex: 'Codex',
    sourceDirect: 'Manual',
    sourceTeamwork: 'Multi-branch',
    onlyErrors: 'Issues only',
    searchPh: 'Search sessions or files…',
    viewAllScope: 'View all sessions',
    activeScopeLabel: 'Scope',
    windowToday: 'Today',
    window7d: '7d',
    window30d: '30d',
    windowAll: 'All time',
    usageTitle: 'Overview',
    callsUnit: 'runs',
    statTotal: 'Total runs',
    statSuccessRate: 'Success rate',
    statOkErr: 'Errors / Stopped',
    statAvg: 'Avg duration',
    statTotalTokens: 'Total tokens',
    statCacheHit: 'Cache hit',
    distBackend: 'By Engine',
    distGateway: 'By DSH Provider / Channel',
    distModel: 'By Model',
    distEffort: 'By Thinking Depth',
    distSource: 'By Scenario',
    distResp: 'By Rule',
    volByEngine: 'Engine Volume',
    statsEngineAll: 'All Engines',
    statsEngineCodex: 'Codex',
    statsEngineDsh: 'DSH',
    statsCodexTitle: 'Codex Usage',
    statsDshTitle: 'DSH Usage',
    statsSwitchEngineHint: 'Click engine to inspect',
    volByModel: 'Model Volume',
    volInput: 'Input',
    volOutput: 'Output',
    volCache: 'Cache read',
    noStats: 'No runs recorded in this window.',
    codexQuotaSectionTitle: 'Codex Account Quota',
    paramPriorityTitle: 'Execution Settings',
    paramPriorityLbl: 'Parameter Priority',
    paramPriorityPanel: 'Config First',
    paramPriorityRole: 'Rule First',
    paramPriorityCall: 'Per-Chat First',
    paramPriorityDescPanel: 'Config settings below take effect directly even if rules or chat prompts specify another depth.',
    paramPriorityDescRole: 'Matched scheduling rule settings override general Config defaults unless overridden per chat.',
    paramPriorityDescCall: 'Choices made for an individual chat or prompt take priority over rules and Config defaults.',
    unifiedSandboxDesc: 'Applies uniformly to all engines and rules; Read Only blocks edits globally while read-only review rules stay read-only.',
    guardTitle: 'Write Protection',
    guardDesc: 'Prevents the main assistant from directly editing listed folders so changes stay routed cleanly.',
    guardPh: 'Add folder name…',
    guardAdd: 'Add',
    guardRemove: 'Remove',
    guardEmpty: 'No protected folders set yet.',
    diagnosticsTitle: 'Health Check',
    diagRuntime: 'Platform',
    diagAuth: 'Account',
    diagModel: 'Default model',
    diagEffort: 'Thinking depth',
    diagSandbox: 'Unified Code Permission (All Engines)',
    diagTimeout: 'Idle timeout',
    autoUpdateEnginesLbl: 'Auto-update engines',
    sandboxWarn: 'Full access disables write restrictions. Use only when intended.',
    timeoutCustom: 'Custom seconds (0 = none)',
    recheckBtn: 'Re-check',
    ctrlApply: 'Apply',
    ctrlHook: 'Write protection',
    hookOn: 'On',
    hookOff: 'Off',
    saving: 'Saving…',
    saved: 'Saved',
    sessions: 'Sessions',
    sessionsEmpty: 'No sessions yet.',
    sessionsEmptyHint: 'Tasks started automatically or via New Session will stream live here.',
    sessionsFilteredEmpty: 'No sessions match current filters.',
    showMoreTurns: (n: number) => `Show ${n} more turns`,
    turnsCount: (n: number) => `${n} turns`,
    totalDuration: 'Total duration',
    turnLabel: (n: number) => `Turn ${n}`,
    backSessionsLabel: 'Back',
    jumpToLatest: 'Jump to latest',
    thinkingLive: 'Thinking…',
    runningCmdLive: 'Running',
    stopRun: 'Stop',
    confirmStop: 'Confirm stop?',
    cancelStop: 'Keep',
    stopping: 'Stopping…',
    sessionLabel: 'Session',
    dirLabel: 'Folder',
    copySid: 'Copy ID',
    copyCmd: 'Copy',
    copied: 'Copied',
    promptLabel: 'Task',
    expandPrompt: 'Expand',
    collapsePrompt: 'Collapse',
    responseLabel: 'Assistant',
    thinkingLabel: 'Reasoning',
    thinkingStreaming: 'Thinking…',
    toolCatCmd: 'Cmd',
    toolCatRead: 'Read',
    toolCatSearch: 'Search',
    toolCatEdit: 'Edit',
    toolCatTool: 'Tool',
    toolRunning: 'Running',
    toolGroupSummary: (total: number, breakdown: string) =>
      `${total} ${total === 1 ? 'tool' : 'tools'}${breakdown ? ` · ${breakdown}` : ''}`,
    toolGroupFailed: (n: number) => `${n} failed`,
    toolGroupRunning: (active: string, done: number, total: number) => `Running ${active} (${done}/${total})`,
    planLabel: 'Plan',
    editedFilesLabel: 'Changed files',
    exitLabel: (code: number) => `exit ${code}`,
    cmdSucceeded: 'Done',
    cmdFailed: 'Failed',
    cmdNoOutput: 'No output.',
    filesChanged: (n: number) => (n === 1 ? '1 file changed' : `${n} files changed`),
    noChanges: 'No file changes',
    review: 'Diff',
    continueBtn: 'Continue',
    reviewCodeBtn: 'Review',
    retryBtn: 'Retry',
    composerPhResume: 'Continue this session…',
    composerBusy: 'Engine is responding — new messages will queue until this turn finishes',
    composerPhReview: 'Add review focus (optional)…',
    composerPhRetry: 'Add retry notes (optional)…',
    followupUseDefault: 'Keep current',
    followupModelDefault: 'Auto model',
    followupEffortDefault: 'Default',
    followupModelLabel: 'Model',
    followupEffortLabel: 'Depth',
    followupSandboxLabel: 'Permission',
    followupLockOverride: 'Config Priority may override per Config settings',
    sendBtn: 'Send',
    queueBtn: 'Queue',
    queuedLabel: 'Queued',
    queueRemove: 'Remove queued message',
    queuedNote: 'Queued — sends automatically after this turn',
    queueRestored: 'Previous turn did not finish normally — message restored',
    sendHint: 'Enter to send · Shift+Enter for newline',
    sendingBtn: 'Sending…',
    followupSent: 'Sent — streaming live',
    followupFailed: 'Could not start session.',
    drawerTitle: (n: number) => `Changed files (${n})`,
    drawerHeadNote: 'Showing current changes',
    drawerNoRepo: 'Showing recorded file list.',
    drawerFilterPh: 'Filter files…',
    copyAllPaths: 'Copy list',
    close: 'Close',
    loadingDiff: 'Loading diff…',
    emptyDiff: 'No textual changes.',
    truncatedNotice: 'Truncated for display.',
    binaryFile: 'binary',
    selectRun: 'Select a session to view details.',
    loadingDetail: 'Loading session…',
    noEvents: 'No events recorded yet.',
    fatalLoad: 'Panel failed to load',
    updatedAt: (ts: string) => `Updated ${ts}`,
    justNow: 'just now',
    minsAgo: (n: number) => `${n}m ago`,
    hoursAgo: (n: number) => `${n}h ago`,
    daysAgo: (n: number) => `${n}d ago`,
    updateAvailable: (latest: string, current: string) => `v${latest} available · current v${current}`,
    updateNow: 'Update',
    updatingTo: (v: string) => `Updating to v${v}…`,
    updatingBtn: 'Updating…',
    updateStageDownloading: (v: string, detail: string) => (detail ? `Downloading v${v} · ${detail}` : `Downloading v${v}…`),
    updateStageVerifying: 'Verifying…',
    updateStageExtracting: 'Extracting…',
    updateStageInstalling: (done: number, total: number) => (total > 0 ? `Updating files (${done}/${total})…` : 'Updating files…'),
    updateReloading: (v: string) => `Updated to v${v}, refreshing…`,
    updateRestartNeeded: (v: string) => `Updated to v${v} — reload panel`,
    updateReloadBtn: 'Reload',
    updateFailed: (msg: string) => (msg ? `Update failed: ${msg}` : 'Update failed'),
    updateRetry: 'Retry',
    viewRelease: 'Notes',
    dismissUpdate: 'Dismiss',
    engineUpdateBanner: (summary: string) => `Engine update available: ${summary}`,
    engineUpdateAllBtn: 'Update engines',
    quotaPausedBanner: (resetAt: string) => `Codex account quota reached — paused until ~${resetAt}`,
    quotaPausedResume: 'Resume',
    quotaPausedResuming: 'Resuming…',
    quotaPausedBadge: 'Paused',
    wakeAuto: 'Auto-wake',
    wakeAutoTip: (model: string) => model
      ? `Automatically send a tiny check on ${model} when weekly quota resets`
      : 'Automatically send a tiny check when weekly quota resets',
    wakeAutoOnMeta: (ts: string) => `Last woke ${ts}`,
    wakeBusy: 'Waking…',
    wakeFail: (msg: string) => (msg ? `Wake failed: ${msg}` : 'Wake failed'),
    agyActiveChat: 'Current chat',
    agyCurrentBadge: 'Current',
    agyCurrentProjectBadge: 'Current project',
    agySubagentBadge: 'Session',
    agyUnlinkedGroup: 'Other sessions',
    agyUnlinkedProject: 'Other projects',
    agyConvFallback: (shortId: string) => `Chat ${shortId}`,
    agyGroupSessions: (n: number) => (n === 1 ? '1 session' : `${n} sessions`),
    agyConvEmptyTitle: (title: string) => `No sessions in “${title}” yet`,
    agyConvChipLabel: 'Chat',
    // Config / Dispatch Prompt Rules
    rolesTitle: 'When to Use Which Engine',
    rolesSubtitle: 'Build natural-language routing blocks from top to bottom. Matched tasks dispatch automatically.',
    lcWhenKw: 'When',
    lcWhenEnd: '',
    lcRouteKw: 'Route to',
    lcEffortKw: 'Depth',
    lcSandboxKw: 'Permission',
    lcNotesKw: 'Note',
    lcSceneLabel: 'When this happens',
    lcSceneDescLabel: 'Details',
    lcTargetLabel: 'Handled by',
    lcAutoAnyEngine: 'Auto match available engine',
    laneRoleTitle: 'Task Routing',
    lanePresetSelect: 'Apply template…',
    laneAgyTitle: 'Main Assistant',
    laneCodexTitle: 'Codex',
    laneDshTitle: 'DSH',
    laneAutoTitle: 'Auto Engine',
    laneAddBtn: '+ Add',
    laneAddPh: 'Describe task, press Enter…',
    laneEmptyHint: 'Drop or add tasks here',
    laneMoveAria: 'Switch executor or model',
    laneMoreModels: 'More models',
    laneAutoModelShort: 'Auto model',
    cfgSystemSummary: 'Environment',
    usagePriorityLbl: 'Burn priority',
    usagePriorityMatrix: 'By Role',
    usagePriorityAgy: 'Antigravity',
    usagePriorityCodex: 'Codex',
    usagePriorityDsh: 'DSH',
    usagePriorityDescMatrix: 'Follow the scenario assignments below.',
    usagePriorityDescAgy: 'Prioritize main assistant quota (ideal when main quota is ample or near reset).',
    usagePriorityDescCodex: 'Prioritize Codex quota across tasks without restricting by task type (ideal when Codex quota is ample or reset cards are active).',
    usagePriorityDescDsh: 'Prioritize DSH gateway quota across tasks without restricting by task type (saves main & Codex quota).',
    laneAgyKeepOne: 'Main Assistant must keep at least one enabled task.',
    usagePriorityResetHint: 'Reset card',
    rolesPresetFlagship: 'Focused Strike',
    rolesPresetFlagshipDesc: 'Main writes most code; engines handle hard bugs, reviews & repo scans (unmatched: main)',
    rolesPresetBalanced: 'Parallel Pipeline',
    rolesPresetBalancedDesc: 'Main defines contracts & merges; engines implement modules in parallel (unmatched: main)',
    rolesPresetBudget: 'Coordinator Lite',
    rolesPresetBudgetDesc: 'Main handles decisions, visual direction & verification; engines read & build (unmatched: engine)',
    rolesPresetMainDsh: 'Focused Strike',
    rolesPresetMainDshDesc: 'Main writes most code; engines handle hard bugs, reviews & repo scans',
    respFallbackOrderLbl: 'Primary order',
    respFallbackCodex: 'Codex',
    respFallbackSub: 'Substitute',
    respFallbackDescCodex: 'Codex runs first in fallback groups; switches to substitute automatically when disabled or out of quota.',
    respFallbackDescSub: 'Substitutes (Kimi / M4) run first in fallback groups while Codex stands by.',
    respFallbackDescMixed: 'Mixed primary order across fallback groups; click either side to align.',
    respAutoSubLbl: 'Auto-fallback when engine is off or out of quota',
    respLiveCodexQuota: 'Codex quota reached',
    respLiveCodexOff: 'Codex disabled',
    respLiveDshOff: 'DSH disabled',
    respRankPrimary: 'Primary',
    respRankStandby: (n: number) => `Fallback #${n}`,
    respRankPromoted: 'Active fallback',
    respPromoteBtn: 'Make primary',
    respPromotedToast: (name: string) => `Set "${name}" as primary`,
    respStateEngineOff: 'Engine off',
    respStateQuotaPaused: 'Quota reached',
    respGroupHard: 'Hard',
    respGroupReview: 'Review',
    respGroupStyle: 'Style',
    respGroupUiReview: 'UI Review',
    respGroupVisual: 'Visual',
    rolesRuleExclusiveGroup: 'Fallback group (optional)',
    rolesRuleExclusiveGroupPh: 'e.g. hard, review; falls back in priority order',
    rolesRuleExclusiveGroupInvalid: 'Fallback group may contain only letters, digits, ., _, and -.',
    rolesPresetConservative: 'Main-First',
    rolesPresetConservativeDesc: 'Main assistant handles almost everything; Codex only for hard cases',
    rolesPresetMaxOffload: 'Max Offload',
    rolesPresetDualEngine: 'Dual Engine',
    rolesGlobalDelegationModel: 'Coordinator',
    rolesGlobalWaitMode: 'Completion notification',
    rolesWaitCliExit: 'Notify on finish (Recommended)',
    rolesWaitMcpBlocking: 'Wait inline',
    rolesFallbackOwner: 'Unmatched tasks',
    rolesOwnerAgy: 'Main Assistant',
    rolesOwnerSubagent: 'Concurrent Engine',
    rolesAddRule: '+ Add block',
    rolesRuleName: 'Scene title',
    rolesRuleDesc: 'When this applies',
    rolesRuleDescPh: 'When to route here, e.g. non-UI logic, APIs, state & data handling',
    rolesRuleGlobs: 'Matching folders / files',
    rolesRuleOwner: 'Handled by',
    rolesRuleBackend: 'Engine',
    rolesRuleGateway: 'Provider channel',
    rolesRuleModel: 'Model',
    rolesRuleSandbox: 'Code permission',
    rolesRuleSandboxCodex: 'Codex sandbox',
    rolesRuleSandboxDsh: 'DSH permission mode',
    rolesRuleEffort: 'Thinking depth',
    respMigrationTitle: (from: string, to: string, count: number) => `Moved ${from} → ${to} · ${count} option${count === 1 ? '' : 's'} need review`,
    respMigrationModel: (fromModel: string) => `Model "${fromModel}" isn't available on the target engine and was reset to default (pick a model above if needed).`,
    respMigrationEffort: (fromEffort: string, suggested: string) => `Thinking depth "${fromEffort}" isn't supported here — suggested: ${suggested}.`,
    respMigrationSandbox: (fromSandbox: string) => `Main Assistant does not use subagent permission "${fromSandbox}"; saving will reset it.`,
    respMigrationNeedRepick: 'Pick new model',
    respMigrationToast: 'Moved as draft — review highlighted options and click Save',
    respMigrationApplySuggested: 'Apply suggestion',
    respMigrationRevert: 'Cancel move',
    respEffortUnsupportedHint: (current: string, suggested: string) => `"${current}" isn't supported by this engine/model. Suggested: ${suggested}`,
    respEffortFixBtn: (suggested: string) => `Switch to ${suggested}`,
    respEffortAutoAdjusted: (effort: string) => `Saved (unsupported thinking depth adjusted to ${effort})`,
    rolesRuleReadOnly: 'Read-only review (no code edits)',
    rolesRuleRoute: 'Engine / Model',
    rolesRuleStrictGuard: 'Protect matched folders',
    rolesRuleStrictGuardHint: 'Block direct main-assistant edits inside these folders',
    rolesRuleNotes: 'Extra guidance',
    rolesRuleNotesPh: 'Extra guidance, e.g. P0/P1 blocking issues only',
    rolesRuleEnabled: 'Enabled',
    rolesSaveRule: 'Save',
    rolesEditRule: 'Edit',
    rolesDeleteRule: 'Delete',
    rolesMoveUp: 'Up',
    rolesMoveDown: 'Down',
    rolesBackendAuto: 'Auto match by model',
    rolesGatewayDefault: 'Auto by model',
    rolesCompatWarn: 'Note: Codex supports Responses / native account; DSH handles OpenAI & Anthropic providers.',
    rolesSavedNote: 'Routing rules saved and applied.',
    laneQuickAddConfirm: 'Add',
    laneReadOnlyShort: 'Read-only',
    laneFullAccessShort: 'Full Access',
    // Engines & Nested DSH Providers
    enginesTitle: 'Available Engines',
    enginesSubtitle: 'Enabled engines run concurrently. Manage providers inside DSH below.',
    enginesCheckUpdatesBtn: 'Check updates',
    enginesCheckingBtn: 'Checking…',
    enginesUpToDate: 'Up to date',
    enginesUpdateBtn: 'Update',
    enginesUpdatingBtn: 'Updating',
    enginesInstallBtn: 'Install',
    enginesInstallingBtn: 'Installing',
    enginesMissing: 'Not installed',
    enginesRemovingBtn: 'Remove',
    engineStageCleaning: 'Preparing workspace…',
    engineStageInstalling: 'Downloading & installing…',
    engineStageVerifying: 'Verifying runtime…',
    engineStageDone: 'Ready',
    engineUpdatedDone: 'Updated',
    engineBannerUpdating: 'Updating engines…',
    engineBannerUpdated: 'Engines updated',
    codexAccountSignedIn: 'Signed in (isolated)',
    codexAccountSignedOut: 'Not signed in',
    codexLoginBtn: 'Sign in',
    codexDeviceLoginBtn: 'Device code',
    codexSwitchAccountBtn: 'Switch',
    codexImportLoginBtn: 'Import local',
    codexImportingBtn: 'Importing…',
    codexImportedOk: 'Local Codex login imported.',
    codexLoginPending: 'Waiting for Codex sign-in…',
    codexLoginOpenUrl: 'Open sign-in page',
    codexLoginDeviceHint: 'One-time code:',
    codexLoginDone: 'Codex signed in.',
    codexLoginCancel: 'Cancel',
    codexPoolTitle: 'Accounts',
    codexAddAccountBtn: '+ Account',
    codexImportJsonBtn: 'Import JSON',
    codexImportJsonPh: 'Paste auth.json contents here…',
    codexImportJsonLabelPh: 'Account label (optional)',
    codexImportJsonSubmit: 'Import',
    codexRefreshQuotaBtn: 'Refresh',
    codexStrategyLbl: 'Rotation',
    codexStrategySeq: 'Sequential',
    codexStrategyRemaining: 'Most left',
    codexStrategyExpiring: 'Expiring soon',
    codexStrategySeqDesc: 'Consumes enabled accounts in drag order, switching on exhaustion or cooldown.',
    codexStrategyRemainingDesc: 'Prefers the healthy account with the highest remaining quota percentage.',
    codexStrategyExpiringDesc: 'Prioritizes healthy accounts whose weekly quota resets soonest to avoid wasted allowance.',
    codexAcctHealthy: 'Healthy',
    codexAcctCooldown: (time: string) => `Cooldown until ${time}`,
    codexAcctExhausted: 'Exhausted',
    codexAcctDisabled: 'Disabled',
    codexAcctUnlimited: 'Unlimited',
    codexAcctClearCooldown: 'Clear cooldown',
    codexAcctMoveUp: 'Move up',
    codexAcctMoveDown: 'Move down',
    codexAcctDelete: 'Delete account',
    codexAcct5h: '5h',
    codexAcctWeekly: 'Weekly',
    codexAcctEmpty: 'No Codex accounts added yet. Sign in, import local login, or paste auth.json.',
    codexAcctImportedOk: 'Codex account imported.',
    codexAcctDeletedOk: 'Codex account deleted.',
    codexAcctQuotaRefreshed: 'Codex account quotas refreshed.',
    codexAcctNoQuota: 'Quota not synced yet',
    scopeBindBtnAria: 'Scope preset & priority binding',
    scopeTplAria: 'Responsibility scheme',
    scopePriorityAria: 'Preferred engine',
    scopeInheritLabel: 'Inherit',
    scopeInheritFrom: (parent: string) => `Inherit (${parent})`,
    scopeInheritTipTpl: (source: string, name: string) => `Inheriting from ${source}: ${name} (click to override)`,
    scopeInheritTipPriority: (source: string, name: string) => `Inheriting from ${source}: ${name} (click to override)`,
    scopeBoundTipTpl: (name: string) => `Overridden scheme: ${name}`,
    scopeBoundTipPriority: (name: string) => `Overridden priority: ${name}`,
    scopeGlobalLabel: 'Global',
    scopeWorkspaceLabel: 'Project',
    scopeSessionLabel: 'Session',
    scopeTplSection: 'Responsibility scheme',
    scopePrioritySection: 'Preferred engine',
    scopeCodexAcctSection: 'Codex account',
    scopeAutoPool: 'Auto pool (inherit)',
    scopeRestoreInherit: (parent: string) => `Restore inherit (${parent})`,
    scopeCurrentWorkspaceFallback: 'Current workspace',
    scopeMissingTpl: 'Missing template',
    respGlobalActivePrefix: 'Global:',
    respGlobalBadge: 'Global',
    respDraftDirtyBadge: 'Unsaved edits',
    respPendingGlobalBadge: 'Pending global apply',
    respApplyGlobalBtn: 'Apply to global',
    respAppliedGlobalBtn: 'Applied globally',
    respSaveSchemeBtn: 'Save scheme',
    respRevertDraftBtn: 'Revert',
    respAppliedGlobalToast: 'Applied to global and synced AGENTS.md.',
    respSchemeSavedOnlyToast: 'Scheme saved (global active routing unchanged).',
    respDraftRevertedToast: 'Reverted unsaved draft edits.',
    respGlobalSummary: (scheme: string, priority: string) => `Global: ${scheme} · ${priority}`,
    issueFixInstallDsh: 'Install DSH',
    issueFixInstallCodex: 'Install Codex',
    issueFixLoginCodex: 'Sign in Codex',
    issueFixImportCodex: 'Import local',
    issueGotoEngines: 'Open Engines',
    laneDefaultModel: 'Default model (auto)',
    laneTemplatesBtn: 'Templates',
    schemeAddBtn: '+ New',
    schemeSaveCurrentBtn: 'Save as scheme',
    schemeUnsavedPill: 'Custom',
    schemeNamePh: 'Scheme name (e.g. Daily Full-Stack)…',
    schemeSaveConfirm: 'Save',
    schemeDeleteAria: 'Delete scheme',
    schemeRenameAria: 'Rename scheme',
    schemeRenameBtn: 'Rename',
    schemeCustomDesc: (n: number) => `Custom scheme · ${n} rules (edit freely, then save or apply globally)`,
    schemeUnsavedDesc: 'Modified from preset — save as a scheme to keep across switches.',
    schemeSavedToast: 'Scheme saved.',
    schemeDeletedToast: 'Scheme deleted.',
    schemeDuplicateName: 'A scheme with this name already exists.',
    statsCodexSignInHint: 'Sign in to Codex in the Engines tab to view isolated subscription quota and cycle history.',
    codexModelsLbl: 'Ready models',
    dshProvidersTitle: 'Providers',
    dshAddProviderBtn: '+ Add',
    dshSessionModeLbl: 'Session mode',
    dshModeCompact: 'Compact',
    dshModeStandard: 'Standard',
    dshModePtc: 'PTC',
    dshModeCompactDesc: 'Fast, low-token coding (files, search, shell); skips subagents, web, and skills.',
    dshModeStandardDesc: 'Full DSH headless toolbox: enables subagents, workflows, Todo, web tools, and Skills.',
    dshModePtcDesc: 'Programmatic Tool Calling: exposes run_code to batch and aggregate tool calls in code.',
    dshNoProviders: 'No providers configured yet. Add one to enable models for DSH.',
    dshProviderEditTitle: 'Edit Provider (DSH)',
    dshProviderAddTitle: 'Add Provider (DSH)',
    dshProviderBackLabel: 'Back to Engines',
    dshProviderOwnerNote: 'Nested under DSH — saved providers immediately supply Engine-Model slots for concurrent tasks.',
    dshStep1Title: 'Protocol & Template',
    dshStep2Title: 'Connection (Auto-fetches by protocol)',
    dshStep3Title: 'Select Open Models',
    dshProtocolLbl: 'Protocol',
    dshTplDeepSeek: 'DeepSeek',
    dshTplAnthropic: 'Anthropic',
    dshTplOpenAi: 'OpenAI Compat',
    dshTplCustom: 'Custom',
    dshProvNameLbl: 'Provider name',
    dshProvUrlLbl: 'Endpoint URL',
    dshProvKeyLbl: 'API Key (stored locally)',
    dshProbeBtn: 'Refresh models',
    dshProbingBtn: 'Fetching…',
    dshProbeOk: (ms: number, n: number) => `Synced by protocol · ${n} models · ${ms} ms`,
    dshProbeFail: (err: string) => `Fetch failed: ${err}`,
    dshAutoDiscoverHint: 'Enter endpoint URL and API key above — models load automatically via protocol.',
    dshSelectAllBtn: 'Select all',
    dshClearModelsBtn: 'Clear',
    dshManualSummary: 'Models not listed? Add manually',
    dshManualModelPh: 'Add model name manually…',
    dshManualModelBtn: '+ Add',
    dshSaveProviderBtn: 'Save & Enable',
    dshSavingBtn: 'Saving…',
    dshSelectedCount: (n: number) => `${n} models selected`,
    gatewayTestBtn: 'Test',
    gatewayTestingBtn: 'Testing…',
    gatewayEditBtn: 'Edit',
    gatewayDeleteBtn: 'Delete',
    // New Session
    directBtn: '+ New Session',
    directTitle: 'New Session',
    directHeroTitle: 'What would you like to delegate?',
    directSubtitle: 'Start a standalone task on any ready Engine-Model.',
    directModelAuto: 'Auto match',
    directWorkspaceLabel: 'Workspace',
    directNoWorkspace: 'No host workspace detected. Enter a project folder to continue.',
    directPromptPh: 'Describe what you want done…',
    directCdPh: 'Project folder…',
    directLaunchBtn: 'Start Session',
    directLaunchingBtn: 'Starting…',
    directSentNote: 'Session started.',
  },
  zh: {
    brand: 'Agy Hub',
    tabLive: '会话',
    tabEngines: '引擎',
    tabConfig: '配置',
    tabStats: '统计',
    tabRoles: '配置',
    tabSettings: '配置',
    quotaTitle: 'Codex 账号额度',
    quotaTitleShort: '账号额度',
    quotaAutoTag: '自动刷新',
    partialCost: '估值仅计入已知单价的模型。',
    quotaTimeLeft: (days: number, hours: number, minutes: number) => days ? `${days}天${hours}小时` : hours ? `${hours}小时${minutes}分` : `${minutes}分`,
    resetInFull: (d: string) => `${d}后重置`,
    usedPct: (p: string) => `已用 ${p}`,
    cycleSpent: (c: string) => `本周期已花 ${c}`,
    weeklyEstValue: (v: string) => `满额约 ${v}`,
    deltaTip: (prev: string) => `较上一周期（${prev}）变化`,
    moreModels: (n: number) => `其他 ${n} 个模型`,
    accountUsage: 'Codex 账号用量',
    accountUsageShort: '账号用量',
    localRuns: 'Agy Hub 调度统计',
    weeklyLimit: '每周限额',
    shortLimit: '5 小时限额',
    noLimit: '暂无此限额记录',
    noQuota: '暂无 Codex 账号额度记录。',
    quotaLoading: '正在读取 Codex 账号状态…',
    quotaFailed: 'Codex 账号额度刷新失败。',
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
    cycleTitle: 'Codex 历史周期',
    cycleTitleShort: '历史周期',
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
    cycleSummaryTip: (tot: string, avg: string) => `累计满额 ${tot} · 均值 ${avg}/期`,
    cycleQuotaTip: (cycles: number, total: string, used: string) => `${cycles} 个周期共可用 ${total} · 已用 ${used}`,
    cycleQuotaTipCur: (rem: string) => `本周期剩余 ${rem}`,
    cycleQuotaTipPast: (unused: string, closed: number, util: string) => `往期未用 ${unused}（已结束 ${closed} 期利用率 ${util}）`,
    cycleQuotaNoPastTip: '暂无已结束周期',
    cycleLegShrink: '较当前减少',
    cycleLegGrow: '较当前增长',
    cycleDrillBack: '返回',
    cycleDrillTitle: (date: string) => `${date} 分段`,
    cycleDrillAvg: (v: string) => `均 ${v}`,
    cycleDrillBase: (v: string) => `基准 ${v}`,
    cycleDrillSurge: (x: string) => `${x}×加速`,
    cycleDrillConc: (peak: number, _p90?: number) => (peak <= 1 ? '单任务运行' : `最多同时 ${peak} 个任务`),
    cycleDrillExternal: '其他设备消耗 · 本机无记录',
    cycleDrillGap: '跨空闲时段',
    cycleDrillOneSample: '仅 1 次记录',
    cycleDrillLowSample: '样本较少',
    cycleDrillNoSegs: '暂无分段记录',
    cycleDrillUsed: (p: string) => `用 ${p} 额度`,
    cycleDrillClickHint: '点击柱子查看分段',
    noCycles: '所选时段暂无周额度记录。',
    tokenHero: 'Token 总量（不含缓存读取）',
    exclCache: '不含缓存读取',
    convsCount: (n: string) => `${n} 个对话`,
    sessionCount: '会话数',
    inputUsage: '输入',
    outputUsage: '输出',
    cacheReads: '缓存读取',
    weekShare: '周额度占比',
    localSynced: '本地统计',
    liveSynced: '已同步',
    heatTitle: '活跃度',
    am: '上午',
    pm: '下午',
    activeHours: (n: number) => `今日活跃 ${n} 小时`,
    activeToday: (a: boolean) => (a ? '今日活跃' : '今日暂无活动'),
    activeDaysOf: (a: number, n: number) => `近 ${n} 天活跃 ${a} 天`,
    activeDaysInWeeks: (a: number, w: number) => `近 ${w} 周活跃 ${a} 天`,
    hourTip: (h1: string, h2: string, tok: string, c: string) => `今日 ${h1}:00–${h2}:00 · ${tok} · ${c} 次`,
    dayTip: (d: string, tok: string, c: string) => `${d} · ${tok} · ${c} 次`,
    hourVolTip: (h1: string, h2: string, tok: string) => `今日 ${h1}:00–${h2}:00 · ${tok}`,
    dayVolTip: (d: string, tok: string) => `${d} · ${tok}`,
    activeDays: '活跃天数',
    less: '少',
    more: '多',
    weekdaysShort: '日 一 二 三 四 五 六',
    unknownCost: '此用量暂无可用估值',
    modelCatalog: '可用模型',
    weekShareTip: '所选时段内的周额度使用增幅',
    cycleSpendTip: '按模型公开单价估算，单位美元',
    callsLabel: '次数',
    windowTag: (w: string) => `统计窗口 · ${w}`,
    refresh: '刷新',
    langAria: '语言',
    doctorOk: '就绪',
    doctorErr: '需处理',
    doctorLoading: '检测中…',
    issuesCount: (n: number) => `${n} 项提醒`,
    modeWindows: 'Windows',
    modePosix: 'POSIX',
    cliMissing: '未安装',
    authOk: '已就绪',
    authErr: '未登录',
    modelDefault: '自动',
    quickModel: '模型',
    quickEffort: '思考',
    customOption: '自定义',
    switchedShort: '已更新',
    switchedNextCall: '已保存，将在下次任务生效',
    runningBanner: (n: number) => `${n} 个运行中`,
    concRunningCount: (n: number) => `${n} 运行中`,
    concIdle: '就绪',
    scopeConversation: '本对话',
    scopeWorkspace: '本项目',
    scopeAll: '全部',
    filterAll: '全部',
    sourceDelegate: '自动分工',
    sourceDsh: 'DSH',
    sourceCodex: 'Codex',
    sourceDirect: '手动发起',
    sourceTeamwork: '多分支协作',
    onlyErrors: '仅异常',
    searchPh: '搜索会话或文件…',
    viewAllScope: '查看全部会话',
    activeScopeLabel: '统计范围',
    windowToday: '今日',
    window7d: '近 7 天',
    window30d: '近 30 天',
    windowAll: '全部',
    usageTitle: '总览',
    callsUnit: '次任务',
    statTotal: '总任务数',
    statSuccessRate: '成功率',
    statOkErr: '异常 / 已停止',
    statAvg: '平均耗时',
    statTotalTokens: 'Token 总量',
    statCacheHit: '缓存命中',
    distBackend: '按引擎',
    distGateway: '按 DSH 服务商 / 通道',
    distModel: '按模型',
    distEffort: '按思考深度',
    distSource: '按使用场景',
    distResp: '按分工规则',
    volByEngine: '各引擎用量',
    statsEngineAll: '全部引擎',
    statsEngineCodex: 'Codex',
    statsEngineDsh: 'DSH',
    statsCodexTitle: 'Codex 用量',
    statsDshTitle: 'DSH 用量',
    statsSwitchEngineHint: '点击引擎查看详情',
    volByModel: '各模型用量',
    volInput: '输入',
    volOutput: '输出',
    volCache: '缓存读取',
    noStats: '当前范围与时段内暂无运行记录。',
    codexQuotaSectionTitle: 'Codex 独立账号额度',
    paramPriorityTitle: '全局执行设置',
    paramPriorityLbl: '生效优先级',
    paramPriorityPanel: '配置优先',
    paramPriorityRole: '规则优先',
    paramPriorityCall: '单次对话优先',
    paramPriorityDescPanel: '下方配置的思考深度与权限会直接生效，即使分工规则或对话请求写了别的值也会被此处覆盖。',
    paramPriorityDescRole: '命中某条分工规则时优先用该规则的参数，其次采用下方全局配置。',
    paramPriorityDescCall: '单次新建或追问对话中指定的参数最优先，未指定时再按规则或配置兜底。',
    unifiedSandboxDesc: '统一作用于所有引擎与分工场景；「仅查看」会全局禁止改代码，只读审查规则仍保持只读。',
    guardTitle: '防误改保护',
    guardDesc: '开启后禁止主助手直接手改受保护目录，统一交由引擎按规则处理。',
    guardPh: '输入目录名，如 core…',
    guardAdd: '添加',
    guardRemove: '移除',
    guardEmpty: '暂未添加受保护目录。',
    diagnosticsTitle: '环境健康检查',
    diagRuntime: '运行平台',
    diagAuth: '账号状态',
    diagModel: '默认模型',
    diagEffort: '默认思考深度',
    diagSandbox: '统一代码权限（全部引擎）',
    diagTimeout: '无输出超时',
    autoUpdateEnginesLbl: '自动检查并更新引擎',
    sandboxWarn: '完全权限会关闭写入保护，请仅在可信隔离环境使用。',
    timeoutCustom: '自定义秒数（0 为不限）',
    recheckBtn: '重新检查',
    ctrlApply: '应用',
    ctrlHook: '启用防误改保护',
    hookOn: '开启',
    hookOff: '关闭',
    saving: '保存中…',
    saved: '已保存',
    sessions: '会话列表',
    sessionsEmpty: '暂无并发会话记录。',
    sessionsEmptyHint: '主助手自动调度或点击「新建会话」后，可在这里实时查看进展并随时停止阻断。',
    sessionsFilteredEmpty: '当前筛选下没有匹配的会话。',
    showMoreTurns: (n: number) => `展开其余 ${n} 轮`,
    turnsCount: (n: number) => `${n} 轮`,
    totalDuration: '总时长',
    turnLabel: (n: number) => `第 ${n} 轮`,
    backSessionsLabel: '返回',
    jumpToLatest: '回到底部',
    thinkingLive: '思考中…',
    runningCmdLive: '执行中',
    stopRun: '停止',
    confirmStop: '确认停止？',
    cancelStop: '继续运行',
    stopping: '正在停止…',
    sessionLabel: '会话',
    dirLabel: '目录',
    copySid: '复制编号',
    copyCmd: '复制',
    copied: '已复制',
    promptLabel: '任务要求',
    expandPrompt: '展开',
    collapsePrompt: '收起',
    responseLabel: '引擎回复',
    thinkingLabel: '思考过程',
    thinkingStreaming: '正在思考…',
    toolCatCmd: '命令',
    toolCatRead: '读取',
    toolCatSearch: '搜索',
    toolCatEdit: '修改',
    toolCatTool: '工具',
    toolRunning: '执行中',
    toolGroupSummary: (total: number, breakdown: string) =>
      `执行了 ${total} 个工具${breakdown ? ` · ${breakdown}` : ''}`,
    toolGroupFailed: (n: number) => `${n} 项失败`,
    toolGroupRunning: (active: string, done: number, total: number) => `正在执行: ${active} (${done}/${total})`,
    planLabel: '执行步骤',
    editedFilesLabel: '改动文件',
    exitLabel: (code: number) => `退出码 ${code}`,
    cmdSucceeded: '完成',
    cmdFailed: '失败',
    cmdNoOutput: '无输出。',
    filesChanged: (n: number) => `改动 ${n} 个文件`,
    noChanges: '无文件改动',
    review: '看改动',
    continueBtn: '继续追问',
    reviewCodeBtn: '发起审查',
    retryBtn: '重试',
    composerPhResume: '输入补充说明，继续当前会话…',
    composerBusy: '引擎正在处理中，新消息将排队等待本轮完成后自动发出',
    composerPhReview: '填写想重点检查的地方（可选）…',
    composerPhRetry: '说明需要怎么重试或修正（可选）…',
    followupUseDefault: '沿用本次设置',
    followupModelDefault: '自动模型',
    followupEffortDefault: '默认',
    followupModelLabel: '模型',
    followupEffortLabel: '思考',
    followupSandboxLabel: '权限',
    followupLockOverride: '当前为「配置优先」，全局设置将覆盖单次选项',
    sendBtn: '发送',
    queueBtn: '排队',
    queuedLabel: '排队中',
    queueRemove: '移除排队',
    queuedNote: '已加入队列，本轮完成后自动发出',
    queueRestored: '上一轮未正常完成，消息已放回输入框',
    sendHint: 'Enter 发送 · Shift+Enter 换行',
    sendingBtn: '发送中…',
    followupSent: '已发送，正在实时处理',
    followupFailed: '无法启动本次会话。',
    drawerTitle: (n: number) => `改动文件（${n}）`,
    drawerHeadNote: '显示当前工作区相对基准版本的差异',
    drawerNoRepo: '展示当时记录的改动文件列表。',
    drawerFilterPh: '筛选文件名…',
    copyAllPaths: '复制清单',
    close: '关闭',
    loadingDiff: '加载改动详情…',
    emptyDiff: '暂无文本差异。',
    truncatedNotice: '内容过长，已截断显示。',
    binaryFile: '二进制文件',
    selectRun: '点击任意一条会话进入详情。',
    loadingDetail: '加载会话详情…',
    noEvents: '暂无记录。',
    fatalLoad: '面板加载失败',
    updatedAt: (ts: string) => `更新于 ${ts}`,
    justNow: '刚刚',
    minsAgo: (n: number) => `${n} 分钟前`,
    hoursAgo: (n: number) => `${n} 小时前`,
    daysAgo: (n: number) => `${n} 天前`,
    updateAvailable: (latest: string, current: string) => `发现新版 v${latest} · 当前 v${current}`,
    updateNow: '立即更新',
    updatingTo: (v: string) => `正在更新到 v${v}…`,
    updatingBtn: '更新中…',
    updateStageDownloading: (v: string, detail: string) => (detail ? `下载 v${v} · ${detail}` : `下载 v${v}…`),
    updateStageVerifying: '正在校验…',
    updateStageExtracting: '正在解压…',
    updateStageInstalling: (done: number, total: number) => (total > 0 ? `正在写入 (${done}/${total})…` : '正在写入…'),
    updateReloading: (v: string) => `已更新到 v${v}，正在刷新…`,
    updateRestartNeeded: (v: string) => `已更新到 v${v}，刷新后生效`,
    updateReloadBtn: '刷新',
    updateFailed: (msg: string) => (msg ? `更新失败：${msg}` : '更新失败'),
    updateRetry: '重试',
    viewRelease: '更新说明',
    dismissUpdate: '忽略提醒',
    engineUpdateBanner: (summary: string) => `检测到引擎新版本：${summary}`,
    engineUpdateAllBtn: '更新引擎',
    quotaPausedBanner: (resetAt: string) => `Codex 账号额度已用尽，已自动暂停，预计 ${resetAt} 恢复`,
    quotaPausedResume: '立即恢复',
    quotaPausedResuming: '恢复中…',
    quotaPausedBadge: '已暂停',
    wakeAuto: '重置自动唤醒',
    wakeAutoTip: (model: string) => model
      ? `当 Codex 周额度重置满额时，自动用 ${model} 发送极简探测以激活倒计时`
      : '当 Codex 周额度重置满额时，自动发送极简探测以激活倒计时',
    wakeAutoOnMeta: (ts: string) => `上次唤醒 ${ts}`,
    wakeBusy: '唤醒中…',
    wakeFail: (msg: string) => (msg ? `唤醒失败：${msg}` : '唤醒失败'),
    agyActiveChat: '当前主对话',
    agyCurrentBadge: '当前对话',
    agyCurrentProjectBadge: '当前项目',
    agySubagentBadge: '子任务',
    agyUnlinkedGroup: '其他对话',
    agyUnlinkedProject: '其他项目',
    agyConvFallback: (shortId: string) => `对话 ${shortId}`,
    agyGroupSessions: (n: number) => `${n} 条会话`,
    agyConvEmptyTitle: (title: string) => `「${title}」暂无子任务会话`,
    agyConvChipLabel: '对话',
    // Config / Dispatch Prompt Rules
    rolesTitle: '什么时候用谁（拼装调度规则）',
    rolesSubtitle: '像搭积木一样用自然语言拼装调度策略，按从上到下顺序自动生效。',
    lcWhenKw: '当遇到',
    lcWhenEnd: '时',
    lcRouteKw: '交给',
    lcEffortKw: '思考',
    lcSandboxKw: '权限',
    lcNotesKw: '要求',
    lcSceneLabel: '当遇到什么场景',
    lcSceneDescLabel: '补充触发说明',
    lcTargetLabel: '交给谁处理',
    lcAutoAnyEngine: '自动匹配可用引擎',
    laneRoleTitle: '分工配置',
    lanePresetSelect: '套用模板…',
    laneAgyTitle: '主助手',
    laneCodexTitle: 'Codex',
    laneDshTitle: 'DSH',
    laneAutoTitle: '自动调度',
    laneAddBtn: '+ 添加',
    laneAddPh: '输入任务场景，回车添加…',
    laneEmptyHint: '暂无归属场景，点击添加或拖入',
    laneMoveAria: '切换归属引擎或模型',
    laneMoreModels: '更多模型',
    laneAutoModelShort: '自动选模',
    cfgSystemSummary: '环境状态',
    usagePriorityLbl: '算力消耗优先级',
    usagePriorityMatrix: '按分工',
    usagePriorityAgy: '主助手',
    usagePriorityCodex: 'Codex',
    usagePriorityDsh: 'DSH',
    usagePriorityDescMatrix: '严格按下方场景分组与指定模型路由。',
    usagePriorityDescAgy: '优先消耗主助手额度（适合主控额度充裕或临近重置时优先使用）。',
    usagePriorityDescCodex: '优先消耗 Codex 额度，不按任务类型额外限制（适合 Codex 额度充裕或重置卡期间）。',
    usagePriorityDescDsh: '优先消耗 DSH 网关额度，不按任务类型额外限制（保护主控与 Codex 额度）。',
    laneAgyKeepOne: '主助手必须保留至少一条已启用场景，不能全部删除或停用。',
    usagePriorityResetHint: '重置卡',
    rolesPresetFlagship: '精兵攻坚',
    rolesPresetFlagshipDesc: '主控写大部分代码，引擎只接攻坚、终审与大仓阅读（未匹配：主控）',
    rolesPresetBalanced: '并行流水线',
    rolesPresetBalancedDesc: '主控定契约、分发与合流，多引擎并行实现（未匹配：主控）',
    rolesPresetBudget: '主控轻载',
    rolesPresetBudgetDesc: '主控只做决策、视觉定调与验收，阅读与实现全部委派（未匹配：引擎）',
    rolesPresetMainDsh: '精兵攻坚',
    rolesPresetMainDshDesc: '主控写大部分代码，引擎只接攻坚、终审与大仓阅读',
    respFallbackOrderLbl: '首选顺位',
    respFallbackCodex: 'Codex',
    respFallbackSub: '替补',
    respFallbackDescCodex: '降级组内优先走 Codex，引擎关闭或额度用尽时自动按顺位切到替补。',
    respFallbackDescSub: '降级组内优先走替补（Kimi / M4），Codex 作为备选待命。',
    respFallbackDescMixed: '各降级组当前首选不一致，点击任意一侧可一键对齐顺位。',
    respAutoSubLbl: '引擎关闭或额度用尽时自动降级',
    respLiveCodexQuota: 'Codex 额度用尽',
    respLiveCodexOff: 'Codex 已关闭',
    respLiveDshOff: 'DSH 已关闭',
    respRankPrimary: '首选',
    respRankStandby: (n: number) => `备选 #${n}`,
    respRankPromoted: '替补生效',
    respPromoteBtn: '设首选',
    respPromotedToast: (name: string) => `已将「${name}」设为本组首选`,
    respStateEngineOff: '引擎已关',
    respStateQuotaPaused: '额度用尽',
    respGroupHard: '攻坚',
    respGroupReview: '审查',
    respGroupStyle: '样式',
    respGroupUiReview: '界面审',
    respGroupVisual: '盲审',
    rolesRuleExclusiveGroup: '降级组（可选）',
    rolesRuleExclusiveGroupPh: '如 hard、review；同组按顺位自动降级',
    rolesRuleExclusiveGroupInvalid: '降级组仅支持字母、数字、点、下划线和短横线',
    rolesPresetConservative: '轻度辅助',
    rolesPresetConservativeDesc: '主控几乎全包，仅极端疑难与关键 Review 找 Codex',
    rolesPresetMaxOffload: '优先交由引擎',
    rolesPresetDualEngine: '双引擎分工',
    rolesGlobalDelegationModel: '调度方式',
    rolesGlobalWaitMode: '完成通知方式',
    rolesWaitCliExit: '完成后通知（推荐）',
    rolesWaitMcpBlocking: '原地等待结果',
    rolesFallbackOwner: '未命中规则时默认',
    rolesOwnerAgy: '主助手亲自做',
    rolesOwnerSubagent: '自动调度并发引擎',
    rolesAddRule: '+ 添加积木',
    rolesRuleName: '场景标题',
    rolesRuleDesc: '触发说明',
    rolesRuleDescPh: '何时命中该场景，如：所有非界面视觉相关的功能逻辑、接口与数据处理',
    rolesRuleGlobs: '关联目录或文件（可选）',
    rolesRuleOwner: '交给谁处理',
    rolesRuleBackend: '选用引擎',
    rolesRuleGateway: '指定服务商（可选）',
    rolesRuleModel: '指定模型（可选）',
    rolesRuleSandbox: '代码权限',
    rolesRuleSandboxCodex: 'Codex 沙箱权限',
    rolesRuleSandboxDsh: 'DSH 权限模式',
    rolesRuleEffort: '思考深度',
    respMigrationTitle: (from: string, to: string, count: number) => `从 ${from} 迁移到 ${to} · 有 ${count} 项需确认调整`,
    respMigrationModel: (fromModel: string) => `原模型「${fromModel}」不适用于目标引擎，已切回默认（可在上方重新指定模型）。`,
    respMigrationEffort: (fromEffort: string, suggested: string) => `原思考深度「${fromEffort}」不被目标引擎/模型支持，建议改为 ${suggested}。`,
    respMigrationSandbox: (fromSandbox: string) => `主助手不使用子代理权限「${fromSandbox}」，保存后将重置。`,
    respMigrationNeedRepick: '待重选',
    respMigrationToast: '已移入目标分组（草稿），请确认高亮项后点击保存',
    respMigrationApplySuggested: '一键适配建议',
    respMigrationRevert: '撤销迁移',
    respEffortUnsupportedHint: (current: string, suggested: string) => `当前引擎/模型不支持「${current}」，建议改为 ${suggested}`,
    respEffortFixBtn: (suggested: string) => `改为 ${suggested}`,
    respEffortAutoAdjusted: (effort: string) => `已保存（不支持的思考深度已自动调整为 ${effort}）`,
    rolesRuleReadOnly: '仅只读审查（不修改代码）',
    rolesRuleRoute: '归属引擎 / 模型',
    rolesRuleStrictGuard: '同时启用防误改保护',
    rolesRuleStrictGuardHint: '禁止主助手直接编辑命中的目录',
    rolesRuleNotes: '补充要求（可选）',
    rolesRuleNotesPh: '补充要求，如：仅报 P0/P1 阻断缺陷，禁 nitpick',
    rolesRuleEnabled: '启用',
    rolesSaveRule: '保存',
    rolesEditRule: '编辑',
    rolesDeleteRule: '删除',
    rolesMoveUp: '上移',
    rolesMoveDown: '下移',
    rolesBackendAuto: '按模型自动匹配',
    rolesGatewayDefault: '按模型自动匹配',
    rolesCompatWarn: '提示：Codex 仅配对原生账号或 Responses 通道；OpenAI 兼容与 Anthropic 通道归 DSH 调度。',
    rolesSavedNote: '调度规则已保存并生效。',
    laneQuickAddConfirm: '添加',
    laneReadOnlyShort: '只读',
    laneFullAccessShort: '完全权限',
    // Engines & Nested DSH Providers
    enginesTitle: '可用引擎',
    enginesSubtitle: '已启用的引擎默认同时在线，按需在 DSH 下添加模型服务商即可并发调度。',
    enginesCheckUpdatesBtn: '检查更新',
    enginesCheckingBtn: '检查中…',
    enginesUpToDate: '已最新',
    enginesUpdateBtn: '更新',
    enginesUpdatingBtn: '更新中',
    enginesInstallBtn: '自动安装',
    enginesInstallingBtn: '安装中',
    enginesMissing: '未安装',
    enginesRemovingBtn: '卸载',
    engineStageCleaning: '准备隔离环境…',
    engineStageInstalling: '正在下载安装…',
    engineStageVerifying: '正在校验运行环境…',
    engineStageDone: '已就绪',
    engineUpdatedDone: '更新完成',
    engineBannerUpdating: '正在后台更新引擎…',
    engineBannerUpdated: '引擎更新完成',
    codexAccountSignedIn: '插件独立账号 · 已登录',
    codexAccountSignedOut: '插件独立账号 · 未登录',
    codexLoginBtn: '登录账号',
    codexDeviceLoginBtn: '设备码',
    codexSwitchAccountBtn: '切换账号',
    codexImportLoginBtn: '导入本机',
    codexImportingBtn: '导入中…',
    codexImportedOk: '已将本机 Codex 登录导入当前插件。',
    codexLoginPending: '正在等待 Codex 登录完成…',
    codexLoginOpenUrl: '打开登录页',
    codexLoginDeviceHint: '浏览器验证设备码：',
    codexLoginDone: 'Codex 独立账号登录成功。',
    codexLoginCancel: '取消',
    codexPoolTitle: '账号池',
    codexAddAccountBtn: '+ 添加账号',
    codexImportJsonBtn: '导入 JSON',
    codexImportJsonPh: '粘贴 auth.json 内容…',
    codexImportJsonLabelPh: '账号备注名（可选）',
    codexImportJsonSubmit: '导入',
    codexRefreshQuotaBtn: '刷新额度',
    codexStrategyLbl: '调度策略',
    codexStrategySeq: '顺位消耗',
    codexStrategyRemaining: '余量优先',
    codexStrategyExpiring: '临期优先',
    codexStrategySeqDesc: '按下方拖拽顺位依次消耗，耗尽或冷却后自动切换下一账号。',
    codexStrategyRemainingDesc: '每次新任务优先调度剩余额度比例最高的健康账号。',
    codexStrategyExpiringDesc: '优先消耗周限额度最快重置的健康账号，减少周期余量过期浪费。',
    codexAcctHealthy: '健康',
    codexAcctCooldown: (time: string) => `冷却至 ${time}`,
    codexAcctExhausted: '已耗尽',
    codexAcctDisabled: '已停用',
    codexAcctUnlimited: '无限额度',
    codexAcctClearCooldown: '解除冷却',
    codexAcctMoveUp: '上移',
    codexAcctMoveDown: '下移',
    codexAcctDelete: '删除账号',
    codexAcct5h: '5h',
    codexAcctWeekly: '周限',
    codexAcctEmpty: '尚未添加 Codex 账号，请登录、导入本机登录或粘贴 auth.json。',
    codexAcctImportedOk: 'Codex 账号已导入账号池。',
    codexAcctDeletedOk: '已删除 Codex 账号。',
    codexAcctQuotaRefreshed: '已刷新各账号额度。',
    codexAcctNoQuota: '暂未同步额度',
    scopeBindBtnAria: '配置作用域方案与优先引擎',
    scopeTplAria: '分工方案',
    scopePriorityAria: '优先引擎',
    scopeInheritLabel: '继承',
    scopeInheritFrom: (parent: string) => `继承 (${parent})`,
    scopeInheritTipTpl: (source: string, name: string) => `继承自${source}：${name}（点击单独覆盖）`,
    scopeInheritTipPriority: (source: string, name: string) => `继承自${source}：${name}（点击单独覆盖）`,
    scopeBoundTipTpl: (name: string) => `已单独覆盖方案：${name}`,
    scopeBoundTipPriority: (name: string) => `已单独覆盖优先引擎：${name}`,
    scopeGlobalLabel: '全局',
    scopeWorkspaceLabel: '项目',
    scopeSessionLabel: '会话',
    scopeTplSection: '分工方案',
    scopePrioritySection: '优先使用引擎',
    scopeCodexAcctSection: 'Codex 账号',
    scopeAutoPool: '自动轮换 / 继承',
    scopeRestoreInherit: (parent: string) => `恢复继承 (${parent})`,
    scopeCurrentWorkspaceFallback: '当前工作区',
    scopeMissingTpl: '模板已删除',
    respGlobalActivePrefix: '当前全局：',
    respGlobalBadge: '当前全局生效',
    respDraftDirtyBadge: '有未保存修改',
    respPendingGlobalBadge: '待应用到全局',
    respApplyGlobalBtn: '应用到全局',
    respAppliedGlobalBtn: '已应用到全局',
    respSaveSchemeBtn: '保存方案',
    respRevertDraftBtn: '还原',
    respAppliedGlobalToast: '已应用到全局并同步 AGENTS.md。',
    respSchemeSavedOnlyToast: '已保存方案（未改动全局生效配置）。',
    respDraftRevertedToast: '已还原未保存的草稿改动。',
    respGlobalSummary: (scheme: string, priority: string) => `当前全局：${scheme} · ${priority}`,
    issueFixInstallDsh: '立即安装 DSH',
    issueFixInstallCodex: '立即安装 Codex',
    issueFixLoginCodex: '登录 Codex',
    issueFixImportCodex: '导入本机',
    issueGotoEngines: '前往引擎页',
    laneDefaultModel: '默认模型（自动）',
    laneTemplatesBtn: '套用模板',
    schemeAddBtn: '+ 新增方案',
    schemeSaveCurrentBtn: '存为方案',
    schemeUnsavedPill: '未保存',
    schemeNamePh: '输入方案名称，如「日常全栈」…',
    schemeSaveConfirm: '保存',
    schemeDeleteAria: '删除方案',
    schemeRenameAria: '重命名方案',
    schemeRenameBtn: '重命名',
    schemeCustomDesc: (n: number) => `自定义方案 · ${n} 条规则（可先配置，再保存或应用到全局）`,
    schemeUnsavedDesc: '已调整当前规则，可存为自定义方案以免切换时丢失。',
    schemeSavedToast: '已保存为新方案。',
    schemeDeletedToast: '已删除方案。',
    schemeDuplicateName: '已存在同名方案。',
    statsCodexSignInHint: '插件独立 Codex 账号尚未登录，登录后即可实时同步订阅额度与历史周期。',
    codexModelsLbl: '已就绪模型',
    dshProvidersTitle: '服务商',
    dshAddProviderBtn: '+ 添加',
    dshSessionModeLbl: '会话模式',
    dshModeCompact: '精简',
    dshModeStandard: '标准',
    dshModePtc: 'PTC',
    dshModeCompactDesc: '精简无头：读写、搜索与终端，启动快省 Token（不含子代理、联网与 Skill）。',
    dshModeStandardDesc: '对齐官方标准模式：开启子代理、工作流、Todo、联网与 Skill（新会话生效）。',
    dshModePtcDesc: '对齐官方 PTC 模式：通过 run_code 编排批量工具调用与筛选聚合（新会话生效）。',
    dshNoProviders: '还没有添加服务商，点击右上角添加。',
    dshProviderEditTitle: '编辑服务商（DSH）',
    dshProviderAddTitle: '添加服务商（DSH）',
    dshProviderBackLabel: '返回引擎',
    dshProviderOwnerNote: '归属引擎：DSH · 保存后其中的已选模型将立即加入多引擎并发调度池',
    dshStep1Title: '选择协议与快捷模板',
    dshStep2Title: '填写连接（按协议自动拉取模型）',
    dshStep3Title: '勾选要开放的模型',
    dshProtocolLbl: '接入协议',
    dshTplDeepSeek: 'DeepSeek',
    dshTplAnthropic: 'Anthropic',
    dshTplOpenAi: 'OpenAI 兼容',
    dshTplCustom: '自定义',
    dshProvNameLbl: '服务商名称',
    dshProvUrlLbl: '接口地址',
    dshProvKeyLbl: '访问密钥（仅存本机）',
    dshProbeBtn: '重新拉取',
    dshProbingBtn: '拉取中…',
    dshProbeOk: (ms: number, n: number) => `已按协议同步 ${n} 个模型 · ${ms} ms`,
    dshProbeFail: (err: string) => `拉取失败：${err}`,
    dshAutoDiscoverHint: '填写接口地址和访问密钥后，将自动按所选协议拉取可用模型。',
    dshSelectAllBtn: '全选',
    dshClearModelsBtn: '清空',
    dshManualSummary: '接口未返回模型列表？手动补充',
    dshManualModelPh: '手动输入模型名，如 deepseek-chat…',
    dshManualModelBtn: '+ 添加',
    dshSaveProviderBtn: '保存并启用',
    dshSavingBtn: '保存中…',
    dshSelectedCount: (n: number) => `已选 ${n} 个模型`,
    gatewayTestBtn: '测活',
    gatewayTestingBtn: '测活中…',
    gatewayEditBtn: '编辑',
    gatewayDeleteBtn: '删除',
    // New Session
    directBtn: '+ 新建会话',
    directTitle: '新建会话',
    directHeroTitle: '想交办什么任务？',
    directSubtitle: '选择已就绪的模型与思考深度，直接发起独立对话。',
    directModelAuto: '自动匹配',
    directWorkspaceLabel: '工作区',
    directNoWorkspace: '未检测到宿主工作区，请填写目标项目目录。',
    directPromptPh: '输入你想交办的任务内容（Enter 发送，Shift+Enter 换行）…',
    directCdPh: '目标项目目录…',
    directLaunchBtn: '发送',
    directLaunchingBtn: '启动中…',
    directSentNote: '会话已启动，正在实时处理',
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
  if (norm === 'windows') return lang === 'zh' ? 'Windows' : 'Windows';
  return mode || 'Windows';
}

export function fmtSandbox(sandbox: string, lang: Lang): string {
  const norm = String(sandbox || '').trim().toLowerCase();
  if (lang === 'zh') {
    if (norm === 'read-only') return '仅查看';
    if (norm === 'workspace-write') return '可修改代码';
    if (norm === 'danger-full-access') return '完全权限';
  } else {
    if (norm === 'read-only') return 'Read Only';
    if (norm === 'workspace-write') return 'Code Write';
    if (norm === 'danger-full-access') return 'Full Access';
  }
  return sandbox || '';
}

export function fmtEffort(effort: string, lang: Lang): string {
  const norm = String(effort ?? '').trim().toLowerCase();
  if (norm === '' || norm === 'auto') return lang === 'zh' ? '跟随默认' : 'Default';
  if (norm === 'none') return lang === 'zh' ? '关闭 (None)' : 'Off';
  if (norm === 'minimal') return 'Minimal';
  if (norm === 'low') return 'Low';
  if (norm === 'medium') return 'Medium';
  if (norm === 'high') return 'High';
  if (norm === 'xhigh') return 'XHigh';
  if (norm === 'max') return 'Max';
  if (norm === 'ultra') return 'Ultra';
  return effort;
}

export function fmtEffortMeta(effort: string, lang: Lang): string {
  const label = fmtEffort(effort, lang);
  if (!label) return '';
  return lang === 'zh' ? `思考：${label}` : `Depth: ${label}`;
}

export function fmtRunStatus(status: RunStatus, lang: Lang): string {
  if (lang === 'zh') {
    if (status === 'running') return '运行中';
    if (status === 'error') return '失败';
    if (status === 'timeout') return '超时';
    if (status === 'cancelled') return '已停止';
    return '已完成';
  }
  if (status === 'running') return 'Running';
  if (status === 'error') return 'Failed';
  if (status === 'timeout') return 'Timed out';
  if (status === 'cancelled') return 'Stopped';
  return 'Done';
}

export function fmtAuthStatus(statusText: string, authenticated: boolean, lang: Lang): string {
  const raw = String(statusText || '').trim();
  const isNotLoggedOrErr = /not\s+logged\s+in|unauthenticated|login\s+required|logged\s+out|error loading configuration|CODEX_HOME points to|does not exist/i.test(raw);
  if (lang === 'zh') {
    if (/logged in using chatgpt/i.test(raw)) return '已登录（ChatGPT）';
    if (/logged in using api\s*key/i.test(raw)) return '已配置密钥';
    if (/(?:^|\n)\s*logged in\s*(?:$|\n)/i.test(raw)) return '已登录';
    if (isNotLoggedOrErr) return '未登录';
    if (/timed out/i.test(raw)) return '状态检查超时';
    if (/not found/i.test(raw)) return '尚未安装';
    if (!raw || /^warning:/i.test(raw)) return authenticated ? '已就绪' : '未登录';
    return raw;
  }
  if (/logged in using chatgpt/i.test(raw)) return 'Signed in (ChatGPT)';
  if (/logged in using api\s*key/i.test(raw)) return 'API Key ready';
  if (isNotLoggedOrErr) return 'Not signed in';
  if (/timed out/i.test(raw)) return 'Check timed out';
  if (/not found/i.test(raw)) return 'Not installed';
  if (!raw || /^warning:/i.test(raw)) return authenticated ? 'Ready' : 'Not signed in';
  return raw;
}

export function fmtDoctorIssue(issue: string, lang: Lang): string {
  const raw = String(issue || '').trim();
  if (!raw) return '';
  if (/not authenticated|not\s+logged\s+in|unauthenticated|not logged in/i.test(raw)) {
    return lang === 'zh'
      ? 'Codex 尚未登录，请前往「引擎」页点击导入本机登录，或使用 DSH 接入服务商。'
      : 'Codex is not signed in. Import your local login in Engines, or add a DSH provider.';
  }
  if (/no cli backend installed/i.test(raw)) {
    return lang === 'zh'
      ? '尚未安装执行引擎，请前往「引擎」页一键安装 DSH 或 Codex。'
      : 'No engine installed yet. Open Engines to install DSH or Codex.';
  }
  if (/dsh cli not installed|minimal dsh cli/i.test(raw)) {
    return lang === 'zh'
      ? 'DSH 引擎尚未安装，可在「引擎」页一键安装后接入第三方模型服务商。'
      : 'DSH engine is not installed yet. Install it from the Engines tab.';
  }
  if (/codex cli not installed/i.test(raw)) {
    return lang === 'zh'
      ? 'Codex 引擎尚未安装，可在「引擎」页一键安装。'
      : 'Codex engine is not installed yet. Install it from the Engines tab.';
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
  if (seconds === 0) return lang === 'zh' ? '不限' : 'None';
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
  return lang === 'zh' ? `思考：${label}` : `Depth: ${label}`;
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
