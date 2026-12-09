export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type RunStatus = 'running' | 'completed' | 'error' | 'timeout' | 'cancelled';
export type BackendId = 'codex' | 'dsh';
export type BackendSelection = BackendId | 'auto' | '';
export type GatewayProtocol = 'native-oauth' | 'openai-responses' | 'openai-completions' | 'anthropic-messages';
export type GatewayAuthType = 'native' | 'secret' | 'env';
export type DelegationModel = 'flash_lite' | 'flash' | 'inherit';
export type WaitMode = 'native_wait' | 'mcp_wait';
export type UsagePriority = 'matrix' | 'antigravity' | 'codex' | 'dsh';
export type ExecutionBaselinePreset = 'lean' | 'risk_tested' | 'custom';
export interface ExecutionBaselineConfig {
  enabled: boolean;
  preset: ExecutionBaselinePreset;
  custom_text?: string;
}
export type BuiltinPresetId = 'flagship' | 'balanced' | 'budget';
export type ResponsibilityPreset =
  | BuiltinPresetId
  | 'main-dsh'
  | 'ultra-dsh'
  | 'conservative'
  | 'max-offload'
  | 'dual-engine'
  | 'custom';
export type ResponsibilityOwner = 'antigravity' | 'subagent';
export type CallSource = 'delegate' | 'codex' | 'dsh' | 'direct' | 'teamwork' | string;
export type HostMode = 'windows' | 'posix' | string;
export type Lang = 'en' | 'zh';
export type SourceFilter = '' | 'delegate' | 'codex' | 'dsh' | 'teamwork' | 'direct';
export type ScopeFilter = 'conversation' | 'workspace' | 'all';
export type StatsWindow = 'today' | '7d' | '30d' | 'all';
export type StatsEngineFilter = 'all' | 'codex' | 'dsh';
export type SwimlaneId = 'antigravity' | 'codex' | 'dsh' | 'auto';
export type MobilePane = 'master' | 'detail';
export type ActiveTab = 'live' | 'engines' | 'config' | 'stats';
export type DetailMode = 'run' | 'new-session' | 'dsh-provider' | 'dsh-pool';
export type ParamPriority = 'panel' | 'role' | 'call';
export type ProviderTemplateId = 'deepseek' | 'anthropic' | 'openai-compat' | 'custom';
export type ApprovalPolicy = 'never' | 'ask';
export type McpAutoApproveMode = 'safe' | 'readonly' | 'off';
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
export type FollowupAction = 'resume' | 'review' | 'retry';
export type DelegationPreference = 'conservative' | 'balanced' | 'aggressive';
export type DshSessionMode = 'compact' | 'standard' | 'ptc';
export type BrowserPolicy = 'on_demand' | 'always' | 'off';
export type SubagentPolicy = 'auto' | 'always' | 'off';
export type WorktreePolicy = 'auto' | 'always' | 'off';
export type ContextEngineKey = 'antigravity' | 'codex' | 'dsh';

export interface StreamImageRef {
  path: string;
  name?: string;
  mime?: string;
  width?: number;
  height?: number;
  bytes?: number;
  source?: 'prompt' | 'tool' | 'generated';
}

export interface ComposerImageAttachment {
  id: string;
  path: string;
  name: string;
  mime: string;
  bytes: number;
  previewUrl: string;
  uploading?: boolean;
  error?: string;
}

export type BrowserSessionMode = 'agent' | 'human_takeover' | 'paused_handoff';

export interface BrowserCursorState {
  x: number;
  y: number;
  action: 'move' | 'click' | 'type' | 'scroll' | 'thinking';
  label: string;
  thinking?: boolean;
  ts: string;
}

export interface BrowserStreamFrame {
  data_base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
  ts: string;
}

export interface BrowserTabSnapshot {
  session_id: string;
  run_id?: string;
  target_id: string;
  url: string;
  title: string;
  mode: BrowserSessionMode;
  handoff_reason?: string;
  loading?: boolean;
  cursor?: BrowserCursorState;
  latest_frame?: BrowserStreamFrame;
  updated_at: string;
}

export interface BrowserInputPayload {
  type: 'mouseMove' | 'mouseDown' | 'mouseUp' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'char';
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  key?: string;
  code?: string;
  text?: string;
  modifiers?: number;
}

export interface BrowserNavigatePayload {
  action: 'goto' | 'back' | 'forward' | 'reload';
  url?: string;
}

export interface LightboxItem {
  src: string;
  alt: string;
  path?: string;
  meta?: string;
}

export interface LightboxState {
  items: LightboxItem[];
  index: number;
}

export interface PendingApproval {
  id: string;
  run_id: string;
  session_id: string;
  tool_name: string;
  call_id?: string;
  reason?: string;
  reason_code?: string;
  command?: string;
  created_at: string;
  expires_at?: string;
}

export interface ToolSurfaceItem {
  tool: string;
  category: string;
  status: 'available' | 'disabled_by_mode' | 'disabled_by_policy' | 'blocked_by_sandbox' | 'needs_credential' | 'unsupported_model';
  reason: string;
}

export interface ContextBudgetSegment {
  id: 'rules' | 'mcp_tools' | 'native_tools' | 'subagent_tools' | 'browser_tools' | 'browser_instructions';
  tokens: number;
  chars?: number;
  count?: number;
  projection?: 'always_on' | 'on_demand' | 'mcp_initialize' | 'native_cli' | 'cordis_patch';
}

export interface ContextBudgetOnDemandItem {
  name: string;
  chars: number;
  tokens: number;
}

export interface EngineContextBudget {
  engine: ContextEngineKey;
  injected_tokens: number;
  injected_chars: number;
  tool_surface_tokens?: number;
  exposed_tools_count: number;
  total_tools_count: number;
  stdin_injected_tokens: number;
  browser_enabled: boolean;
  subagent_enabled: boolean;
  model?: string;
  gateway_id?: string;
  mode?: string;
  projection_label: string;
  segments: ContextBudgetSegment[];
  on_demand_items?: ContextBudgetOnDemandItem[];
  tools?: ToolSurfaceItem[];
}

export interface ContextBudgetReport {
  generated_at: string;
  sandbox: SandboxMode;
  browser_policy: BrowserPolicy;
  subagent_policy: SubagentPolicy;
  antigravity: EngineContextBudget;
  codex: EngineContextBudget;
  dsh: EngineContextBudget;
}

export const LANGS: readonly Lang[] = ['en', 'zh'] as const;
export const ACTIVE_TABS: readonly ActiveTab[] = ['live', 'engines', 'config', 'stats'] as const;
export const SCOPE_FILTERS: readonly ScopeFilter[] = ['conversation', 'workspace', 'all'] as const;
export const STATS_WINDOWS: readonly StatsWindow[] = ['today', '7d', '30d', 'all'] as const;
export const BACKEND_IDS: readonly BackendId[] = ['dsh', 'codex'] as const;
export const DSH_SESSION_MODES: readonly DshSessionMode[] = ['compact', 'standard', 'ptc'] as const;
export const BROWSER_POLICIES: readonly BrowserPolicy[] = ['on_demand', 'always', 'off'] as const;
export const SUBAGENT_POLICIES: readonly SubagentPolicy[] = ['auto', 'always', 'off'] as const;
export const WORKTREE_POLICIES: readonly WorktreePolicy[] = ['auto', 'always', 'off'] as const;
export const MCP_AUTO_APPROVE_MODES: readonly McpAutoApproveMode[] = ['safe', 'readonly', 'off'] as const;
export const GATEWAY_PROTOCOLS: readonly GatewayProtocol[] = [
  'native-oauth',
  'openai-responses',
  'openai-completions',
  'anthropic-messages',
] as const;
export const DELEGATION_PREFERENCES: readonly DelegationPreference[] = [
  'conservative',
  'balanced',
  'aggressive',
] as const;
export const SANDBOX_MODES: readonly SandboxMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
] as const;
export const REASONING_EFFORT_VALUES = [
  '',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;
export type ReasoningEffort = typeof REASONING_EFFORT_VALUES[number];
export const TIMEOUT_PRESETS: readonly number[] = [300, 600, 1200, 0] as const;

export interface QuotaSegment {
  start_at: number;
  end_at: number;
  used_delta: number;
  cost_usd: number;
  calls: number;
  cost_partial: boolean;
  implied_weekly_usd: number | null;
  burn_ratio: number | null;
  kind: 'normal' | 'surge' | 'slow' | 'external' | 'unvalued';
  is_gap: boolean;
  one_sample: boolean;
  low_confidence: boolean;
  peak_concurrency: number;
  p90_concurrency: number;
  top_model: string | null;
}

export interface QuotaResetCredit {
  id: string;
  reset_type: string;
  status: string;
  title: string;
  description: string | null;
  granted_at: number | null;
  expires_at: number | null;
  redeemed_at: number | null;
}

export interface QuotaResetCredits {
  available_count: number;
  credits: QuotaResetCredit[];
}

export interface HourlyActivity {
  hour: number;
  tokens: number;
  calls: number;
}

export interface DailyActivity {
  date: string;
  tokens: number;
  calls: number;
}

export interface CycleDrillState {
  cycleKey: string;
  ox: string;
  activeIdx: number;
}

export interface QuotaCycle {
  cost_partial: boolean;
  start_at: number;
  resets_at: number;
  ended_at?: number | null;
  cycle_duration_ms?: number;
  early_reset?: boolean;
  reset_reason?: 'scheduled' | 'manual' | 'early' | null;
  used_percent: number;
  spend_usd: number | null;
  capacity_usd: number | null;
  previous_change_pct: number | null;
  peak_change_pct: number | null;
  segment_baseline_usd?: number | null;
  segments?: QuotaSegment[];
}

export interface QuotaLimit extends QuotaCycle {
  window_minutes: number;
  remaining_percent: number;
  reset_in_seconds: number;
}

export interface QuotaOverview extends UsageTotals {
  cost_partial: boolean;
  total_tokens: number;
  sessions: number;
  calls: number;
  spend_usd: number | null;
  weekly_percent: number | null;
}

export interface ActivityDay {
  date: string;
  tokens: number;
  calls: number;
  level: number;
}

export interface CodexAccountQuotaWindow {
  used_percent: number;
  remaining_percent: number;
  resets_at: number;
  window_minutes: number;
}

export interface CodexAccountQuotaSummary {
  observed_at: number | null;
  plan_type: string | null;
  unlimited?: boolean;
  has_credits?: boolean;
  five_hour: CodexAccountQuotaWindow | null;
  weekly: CodexAccountQuotaWindow | null;
}

export type CodexAccountStrategy = 'sequential' | 'most_remaining' | 'expiring_soon';

export interface CodexAccountEntry {
  id: string;
  account_id: string;
  email: string;
  label: string;
  plan_type: string | null;
  enabled: boolean;
  order: number;
  cooldown_until: number | null;
  cooldown_reason: string;
  last_quota: CodexAccountQuotaSummary | null;
  created_at: string;
  updated_at: string;
  last_used_at?: string;
}

export interface CodexAccountsPayload {
  ok: boolean;
  strategy: CodexAccountStrategy;
  active_account_id: string;
  accounts: CodexAccountEntry[];
  host_codex_login_available?: boolean;
  quota_guard?: QuotaGuardState | null;
  account?: CodexAccountEntry;
  error?: string;
  message?: string;
}

export type ScopeType = 'workspace' | 'session';

export interface ScopeBinding {
  template_id?: string;
  usage_priority?: UsagePriority;
  codex_account_id?: string;
  label?: string;
  updated_at: string;
}

export interface ScopesStore {
  schema_version: 1;
  workspaces: Record<string, ScopeBinding>;
  sessions: Record<string, ScopeBinding>;
  updated_at: string;
}

export interface ScopeTemplateOption {
  id: string;
  name: string;
  kind: 'builtin' | 'custom';
  description?: string;
  usage_priority?: UsagePriority;
  supported_priorities?: UsagePriority[];
}

export interface ScopesPayload {
  ok: boolean;
  scopes: ScopesStore;
  templates?: ScopeTemplateOption[];
  error?: string;
  message?: string;
}

export interface ScopePopoverState {
  kind: 'template' | 'priority';
  scopeType: ScopeType;
  key: string;
  title: string;
  anchorId: string;
  workspaceKey?: string;
}

export interface CodexQuota {
  account_id?: string;
  logged_in?: boolean;
  observed_at: number | null;
  plan_type: string | null;
  credits: { balance: string | null; unlimited: boolean; has_credits: boolean } | null;
  reset_credits?: QuotaResetCredits | null;
  live_synced?: boolean;
  weekly: QuotaLimit | null;
  five_hour: QuotaLimit | null;
  cycles: QuotaCycle[];
  overview: Record<'today' | '7d' | '30d' | 'all', QuotaOverview>;
  heatmap: { weeks: (ActivityDay | null)[][]; active_days: number };
  hourly_today?: HourlyActivity[];
  daily?: DailyActivity[];
  models_catalog: ModelCatalogEntry[];
}

export interface UsageTotals {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export interface DoctorCliInfo {
  found: boolean;
  bin: string;
  version: string;
}

export interface DoctorAuthInfo {
  authenticated: boolean;
  status_text: string;
}

export interface DoctorDefaultsInfo {
  backend?: BackendSelection;
  gateway_id?: string;
  model: string;
  reasoning_effort: string;
  sandbox: string;
  timeout_seconds: number;
  delegation_preference?: DelegationPreference;
  delegation_model?: DelegationModel;
  wait_mode?: WaitMode;
  lock_model?: boolean;
  lock_reasoning_effort?: boolean;
  param_priority?: ParamPriority;
  auto_update_engines?: boolean;
  sandbox_network_access?: boolean;
  codex_network_access?: boolean;
  mcp_auto_approve?: McpAutoApproveMode;
  engine_enabled?: Record<BackendId, boolean>;
  dsh_session_mode?: DshSessionMode;
  browser_policy?: BrowserPolicy;
  subagent_policy?: SubagentPolicy;
  worktree_policy?: WorktreePolicy;
  dsh_browser_enabled?: boolean;
  dsh_approval_policy?: ApprovalPolicy;
  browser_path?: string;
  prompt_lang?: Lang;
}

export interface DoctorHookInfo {
  name: string;
  enabled: boolean;
  config_path: string;
  guard_dirs?: string[];
}

export interface ModelCatalogEntry {
  slug: string;
  display_name: string;
  description?: string;
  default_reasoning_level?: string;
  supported_reasoning_levels: string[];
}

export interface QuotaGuardState {
  schema_version?: number;
  paused: boolean;
  reason?: string;
  window: string;
  resets_at: number;
  paused_at: string;
  source: string;
  policy_applied?: boolean;
}

export interface MaskedGatewayProfile {
  peak_2x_window?: 'auto' | 'deepseek' | 'none';
  deepseek_official?: boolean;
  id: string;
  name: string;
  protocol: GatewayProtocol;
  base_url: string;
  auth_type: GatewayAuthType;
  secret_ref: string;
  default_model: string;
  models: string[];
  extra_headers: Record<string, string>;
  preferred_backend: BackendSelection;
  enabled: boolean;
  has_secret: boolean;
  secret_masked: string;
  /** v2 unified provider pool fields. */
  order?: number;
  max_concurrency?: number;
  quota_url?: string;
  has_quota_token?: boolean;
  quota_token_masked?: string;
  last_quota?: DshMemberQuotaSummary | null;
  cooldown_until?: number | null;
  cooldown_reason?: string;
  auth_invalid_at?: string;
  auth_invalid_reason?: string;
}

export interface ResponsibilityRule {
  browser?: boolean;
  subagent?: boolean;
  approval_policy?: ApprovalPolicy;
  id: string;
  exclusive_group?: string;
  name: string;
  enabled: boolean;
  priority: number;
  match_description: string;
  path_globs: string[];
  owner: ResponsibilityOwner;
  backend: BackendSelection;
  gateway_id: string;
  model: string;
  sandbox: SandboxMode;
  reasoning_effort: string;
  strict_guard: boolean;
  notes: string;
}

export interface RuleMigrationIssue {
  kind: 'model' | 'effort' | 'sandbox';
  fromLabel: string;
  suggestedValue?: string;
  suggestedLabel?: string;
}

export interface RuleMigrationNotice {
  fromLane: SwimlaneId;
  toLane: SwimlaneId;
  originalRule: ResponsibilityRule;
  issues: RuleMigrationIssue[];
}

export interface CustomResponsibilityTemplate {
  id: string;
  name: string;
  description?: string;
  usage_priority?: UsagePriority;
  fallback_owner?: ResponsibilityOwner;
  rules: ResponsibilityRule[];
  created_at?: string;
  updated_at?: string;
}

export interface ResponsibilityConfig {
  schema_version: number;
  auto_substitute?: boolean;
  preset: ResponsibilityPreset;
  active_template_id?: string;
  custom_templates?: CustomResponsibilityTemplate[];
  usage_priority?: UsagePriority;
  execution_baseline?: ExecutionBaselineConfig;
  default_delegation_model: DelegationModel;
  default_wait_mode: WaitMode;
  fallback_owner: ResponsibilityOwner;
  rules: ResponsibilityRule[];
  updated_at: string;
}

export interface PackageVersionStatus {
  name: string;
  installed_version: string | null;
  latest_version: string | null;
  update_available: boolean;
  error?: string;
}

export interface RuntimeBackendInfo {
  id: BackendId;
  display_name: string;
  found: boolean;
  source: 'env' | 'managed' | 'host' | 'missing';
  bin: string;
  installed_version: string | null;
  latest_version: string | null;
  update_available: boolean;
  packages: PackageVersionStatus[];
  supported_protocols: GatewayProtocol[];
  checked_at: string | null;
  release_url?: string | null;
  error?: string | null;
}

export interface RuntimeInstallProgress {
  active: boolean;
  backend: BackendId | 'all' | null;
  stage: 'idle' | 'cleaning' | 'installing' | 'verifying' | 'done' | 'error';
  message: string;
  pct: number;
  error?: string;
  updated_at: number;
}

export interface BackendDoctorInfo {
  enabled?: boolean;
  id: BackendId;
  display_name: string;
  found: boolean;
  source: 'env' | 'managed' | 'host' | 'missing';
  bin: string;
  version: string;
  latest_version: string | null;
  update_available: boolean;
  authenticated: boolean;
  auth_text: string;
  supported_protocols: GatewayProtocol[];
}

export interface DoctorReport {
  models_catalog?: ModelCatalogEntry[];
  ok: boolean;
  checked_at: string;
  latency_ms: number;
  mode: HostMode;
  backends?: Record<BackendId, BackendDoctorInfo>;
  codex_cli: DoctorCliInfo;
  dsh_cli?: DoctorCliInfo;
  auth: DoctorAuthInfo;
  active_gateway?: MaskedGatewayProfile | null;
  gateways_count?: number;
  responsibilities_count?: number;
  defaults: DoctorDefaultsInfo;
  hook: DoctorHookInfo;
  data_dir: string;
  issues: string[];
  quota_guard?: QuotaGuardState | null;
  windows_sandbox?: {
    supported: boolean;
    ok: boolean;
    path: string;
    detail?: string;
    repair_script_path?: string;
  };
}

export interface RuntimeConfig {
  schema_version: number;
  default_backend?: BackendSelection;
  default_gateway_id?: string;
  default_model: string;
  default_reasoning_effort: string;
  default_sandbox: string;
  timeout_seconds: number;
  updated_at: string;
  delegation_preference?: DelegationPreference;
  delegation_model?: DelegationModel;
  wait_mode?: WaitMode;
  hook_enabled?: boolean;
  lock_model?: boolean;
  lock_reasoning_effort?: boolean;
  guard_dirs?: string[];
  param_priority?: ParamPriority;
  auto_update_engines?: boolean;
  sandbox_network_access?: boolean;
  codex_network_access?: boolean;
  mcp_auto_approve?: McpAutoApproveMode;
  engine_enabled?: Partial<Record<BackendId, boolean>>;
  dsh_session_mode?: DshSessionMode;
  browser_policy?: BrowserPolicy;
  subagent_policy?: SubagentPolicy;
  worktree_policy?: WorktreePolicy;
  dsh_browser_enabled?: boolean;
  dsh_approval_policy?: ApprovalPolicy;
  browser_path?: string;
  prompt_lang?: Lang;
}

export interface ConfigPatch {
  default_backend?: BackendSelection;
  default_gateway_id?: string;
  delegation_preference?: DelegationPreference;
  delegation_model?: DelegationModel;
  wait_mode?: WaitMode;
  reasoning_effort?: string;
  default_reasoning_effort?: string;
  default_model?: string;
  default_sandbox?: string;
  timeout_seconds?: number;
  hook_enabled?: boolean;
  lock_model?: boolean;
  lock_reasoning_effort?: boolean;
  guard_dirs?: string[];
  param_priority?: ParamPriority;
  auto_update_engines?: boolean;
  sandbox_network_access?: boolean;
  codex_network_access?: boolean;
  mcp_auto_approve?: McpAutoApproveMode;
  engine_enabled?: Partial<Record<BackendId, boolean>>;
  dsh_session_mode?: DshSessionMode;
  browser_policy?: BrowserPolicy;
  subagent_policy?: SubagentPolicy;
  worktree_policy?: WorktreePolicy;
  dsh_browser_enabled?: boolean;
  dsh_approval_policy?: ApprovalPolicy;
  browser_path?: string;
  prompt_lang?: Lang;
}

export interface EngineModelSlot {
  key: string;
  backend: BackendId;
  gateway_id: string;
  gateway_name: string;
  protocol: GatewayProtocol;
  model: string;
  reasoning_effort: string;
  override_caller: boolean;
  enabled: boolean;
  is_pool?: boolean;
  pool_id?: string;
  pool_member_count?: number;
  pool_strategy?: DshPoolStrategy;
}

export interface CodexLoginStatus {
  active: boolean;
  mode: 'browser' | 'device' | 'api_key' | null;
  status: 'idle' | 'pending' | 'done' | 'error';
  url: string;
  code: string;
  message: string;
  error?: string;
  updated_at: number;
}

export interface EnginesOverviewPayload {
  ok: boolean;
  checked_at: string;
  registry: string;
  backends: Record<BackendId, RuntimeBackendInfo>;
  progress?: RuntimeInstallProgress & { progress_by_backend?: Partial<Record<BackendId, RuntimeInstallProgress>> };
  progress_by_backend?: Partial<Record<BackendId, RuntimeInstallProgress>>;
  codex_login?: CodexLoginStatus;
  codex_accounts?: CodexAccountEntry[];
  codex_accounts_strategy?: CodexAccountStrategy;
  codex_active_account_id?: string;
  gateways: MaskedGatewayProfile[];
  engine_models: EngineModelSlot[];
  running_counts: {
    total: number;
    by_engine: Record<BackendId, number>;
    by_gateway: Record<string, number>;
    by_model: Record<string, number>;
  };
  host_codex_login_available: boolean;
  auto_update_engines: boolean;
  sandbox_network_access?: boolean;
  codex_network_access?: boolean;
  engine_enabled: Record<BackendId, boolean>;
  dsh_session_mode?: DshSessionMode;
  dsh_image_models?: Record<string, string[]>;
  dsh_pools?: DshPoolEntry[];
  dsh_pool_occupancy?: DshPoolOccupancy;
  dsh_gateway_occupancy?: DshGatewayOccupancy;
  dsh_unified_models?: UnifiedDshModel[];
  dsh_pool_strategy?: DshPoolStrategy;
  dsh_pool_is_peak_2x?: boolean;
}

export type DshPoolStrategy = 'sequential' | 'least_busy' | 'round_robin' | 'most_remaining' | 'off_peak';

export const DSH_POOL_STRATEGIES: readonly DshPoolStrategy[] = [
  'sequential',
  'least_busy',
  'round_robin',
  'most_remaining',
  'off_peak',
] as const;

export interface DshMemberQuotaWindow {
  status: string;
  used_percent: number;
  remaining_percent: number;
  resets_at: number;
}

export interface DshMemberQuotaBalance {
  currency: string;
  total_balance: string;
  granted_balance: string;
  topped_up_balance: string;
}

/** v2 generic window reported by a custom `quota_url` endpoint. */
export interface DshMemberQuotaCustomWindow {
  label: string;
  used_percent: number;
  remaining_percent: number;
  resets_at?: number | null;
}

export interface DshMemberQuotaSummary {
  provider_kind: 'opencode-go' | 'deepseek-official' | 'custom' | 'generic';
  fetched_at: string;
  error?: string;
  rolling?: DshMemberQuotaWindow | null;
  weekly?: DshMemberQuotaWindow | null;
  monthly?: DshMemberQuotaWindow | null;
  windows?: DshMemberQuotaCustomWindow[];
  summary_text?: string;
  is_peak_2x?: boolean;
  is_available?: boolean;
  balances?: DshMemberQuotaBalance[];
}

export interface DshPoolMember {
  id: string;
  gateway_id: string;
  model: string;
  label?: string;
  enabled: boolean;
  order: number;
  max_concurrency: number;
  cooldown_until: number | null;
  cooldown_reason: string;
  auth_invalid_at?: string;
  auth_invalid_reason?: string;
  last_used_at?: string;
  last_quota?: DshMemberQuotaSummary | null;
}

export interface DshPoolEntry {
  id: string;
  name: string;
  model_alias: string;
  strategy: DshPoolStrategy | 'inherit';
  enabled: boolean;
  members: DshPoolMember[];
  rr_cursor: number;
  created_at: string;
  updated_at: string;
}

/**
 * v2 unified model: an auto-merged group of providers exposing the same model alias,
 * or an explicit model mapping created by the user. `gateway_id` is `pool:<id>` for
 * explicit pools and the single provider id for auto-merged single-provider models.
 */
export interface UnifiedDshModel extends DshPoolEntry {
  gateway_id: string;
  is_pool: boolean;
  is_explicit: boolean;
  effective_strategy: DshPoolStrategy;
  members: Array<DshPoolMember & { gateway_name: string }>;
}

/** Live `in_flight` counts keyed by pool id then member id. */
export type DshPoolOccupancy = Record<string, Record<string, number>>;

/** Live `in_flight` counts keyed by gateway id. */
export type DshGatewayOccupancy = Record<string, number>;

export interface DshPoolDraftMember {
  id?: string;
  gateway_id: string;
  model: string;
  label?: string;
  enabled: boolean;
  max_concurrency: number;
}

export interface DshPoolDraft {
  isNew: boolean;
  id: string;
  name: string;
  model_alias: string;
  strategy: DshPoolStrategy | 'inherit';
  enabled: boolean;
  /** True when the draft edits an existing explicit mapping (drives the Delete button). */
  isExplicit?: boolean;
  members: DshPoolDraftMember[];
}

export interface DshProviderDraft {
  isNew: boolean;
  id?: string;
  template: ProviderTemplateId;
  name: string;
  protocol: GatewayProtocol;
  base_url: string;
  auth_type?: GatewayAuthType;
  secret_ref?: string;
  extra_headers?: Record<string, string>;
  api_key: string;
  secret_masked?: string;
  has_secret?: boolean;
  discovered_models: string[];
  selected_models: string[];
  model_search?: string;
  manual_model_input: string;
  enabled: boolean;
  deepseek_official?: boolean;
  max_concurrency?: number;
  quota_url?: string;
  quota_token: string;
  has_quota_token?: boolean;
  quota_token_masked?: string;
  clear_quota_token?: boolean;
  probe_busy: boolean;
  probe_ok: boolean | null;
  probe_latency_ms: number | null;
  probe_error: string;
}

export interface HistoryRecord {
  schema_version: number;
  event: string;
  run_id: string;
  timestamp: string;
  finished_at: string;
  duration_ms: number;
  status: RunStatus;
  source: CallSource;
  backend?: BackendId;
  gateway_id?: string;
  protocol?: GatewayProtocol;
  dsh_session_mode?: DshSessionMode;
  responsibility_id?: string;
  title: string;
  prompt_preview: string;
  cd: string;
  conversation_id?: string;
  session_id: string;
  parent_session_id: string;
  is_continuation: boolean;
  mode: string;
  model: string;
  reasoning_effort: string;
  sandbox: string;
  changed_files: string[];
  changed_files_count: number;
  summary: string;
  summary_preview?: string;
  summary_truncated?: boolean;
  error: string;
  events_file: string;
  usage?: UsageTotals | null;
}

export interface StreamEvent {
  seq: number;
  ts: string;
  kind: string;
  phase_id?: string;
  duration_ms?: number;
  title?: string;
  text?: string;
  command?: string;
  exit_code?: number | null;
  raw_type?: string;
  images?: StreamImageRef[];
  tool?: string;
  agent_id?: string;
  parent_agent_id?: string;
  agent_title?: string;
  browser_session_id?: string;
  approval_id?: string;
  [key: string]: unknown;
}

export interface WorkedBlock {
  id: string;
  phase_id: string;
  label: string;
  duration_ms: number;
  start_seq: number;
  end_seq: number;
  event_count: number;
  events: StreamEvent[];
}

export interface SessionTurnNode {
  run_id: string;
  timestamp: string;
  finished_at: string;
  duration_ms: number;
  status: RunStatus;
  source: CallSource;
  backend?: BackendId;
  gateway_id?: string;
  protocol?: GatewayProtocol;
  dsh_session_mode?: DshSessionMode;
  responsibility_id?: string;
  title: string;
  prompt_preview: string;
  cd?: string;
  conversation_id?: string;
  session_id: string;
  parent_session_id: string;
  is_continuation: boolean;
  mode: string;
  model: string;
  reasoning_effort: string;
  sandbox: string;
  changed_files: string[];
  changed_files_count: number;
  summary: string;
  summary_preview?: string;
  summary_truncated?: boolean;
  error: string;
  events_file: string;
  usage?: UsageTotals | null;
}

export interface SessionTreeNode {
  session_key: string;
  session_id: string;
  title: string;
  source: CallSource;
  backend?: BackendId;
  gateway_id?: string;
  status: RunStatus;
  latest_timestamp: string;
  total_duration_ms: number;
  turn_count: number;
  latest_run_id: string;
  changed_files_count: number;
  cd?: string;
  conversation_ids?: string[];
  usage_totals?: UsageTotals | null;
  runs: SessionTurnNode[];
}

export interface StatsRecentRun {
  run_id: string;
  timestamp: string;
  duration_ms: number;
  source: CallSource;
  backend?: BackendId;
  gateway_id?: string;
  status: RunStatus;
  session_id: string;
  changed_files: string[];
  changed_files_count: number;
  title: string;
}

export interface StatsSummary {
  total_calls: number;
  by_source: {
    codex: number;
    teamwork: number;
    [key: string]: number;
  };
  by_backend?: Record<string, number>;
  by_gateway?: Record<string, number>;
  by_responsibility?: Record<string, number>;
  success_count: number;
  error_count: number;
  cancelled_count?: number;
  avg_duration_ms: number;
  usage_totals?: UsageTotals;
  cache_hit_rate?: number;
  by_effort?: Record<string, number>;
  by_model?: Record<string, number>;
  tokens_by_backend?: Record<string, number>;
  tokens_by_model?: Record<string, number>;
  daily_tokens?: Array<{ date: string; tokens: number; calls: number }>;
  hourly_tokens_today?: Array<{ hour: number; tokens: number; calls: number }>;
  recent_runs: StatsRecentRun[];
}

export interface AntigravityConversationInfo {
  conversation_id: string;
  title: string;
  parent_conversation_id: string;
  root_conversation_id: string;
  project_name: string;
  is_subagent: boolean;
}

export interface RunsApiResponse {
  sessions: SessionTreeNode[];
  stats: StatsSummary;
  data_dir: string;
  active_count?: number;
  pending_approvals?: PendingApproval[];
  conversations?: Record<string, AntigravityConversationInfo>;
  version?: string;
  unchanged?: boolean;
}

export type UpdateUiState = 'idle' | 'installing' | 'reloading' | 'restart-needed' | 'error';

export interface UpdateStatusResponse {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string;
  published_at: string | null;
  notes_summary: string | null;
  checked_at: string | null;
  source: string | null;
  stale: boolean;
  install_mode?: string;
  can_self_update?: boolean;
  disabled?: boolean;
  error?: string;
  message?: string;
}

export interface UpdateProgressResponse {
  active: boolean;
  stage: string;
  version?: string | null;
  loaded?: number;
  total?: number | null;
  files_done?: number;
  files_total?: number;
  pct: number | null;
  error?: string;
  updated_at?: number;
}

export interface UpdateInstallResponse {
  ok: boolean;
  updated?: boolean;
  previous_version?: string;
  version?: string;
  restarting?: boolean;
  install_mode?: string;
  can_self_update?: boolean;
  error?: string;
  message?: string;
}

export interface RunDetailResponse {
  ok: boolean;
  run?: HistoryRecord;
  events: StreamEvent[];
  next_seq: number;
  events_rev?: number;
  reset?: boolean;
  worked_blocks: WorkedBlock[];
  worked_blocks_omitted?: boolean;
  pending_approvals?: PendingApproval[];
  error?: string;
  message?: string;
}

export interface ConfigApiResponse {
  ok: boolean;
  config?: RuntimeConfig;
  doctor?: DoctorReport;
  error?: string;
  message?: string;
}

export interface RunFileEntry {
  status: string;
  path: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

export interface RunFilesResponse {
  ok: boolean;
  cd?: string;
  files?: RunFileEntry[];
  note?: string;
  error?: string;
  message?: string;
}

export interface RunDiffResponse {
  ok: boolean;
  file?: string;
  status?: string;
  diff?: string;
  truncated?: boolean;
  untracked?: boolean;
  error?: string;
  message?: string;
}

export interface CancelRunResponse {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  message?: string;
}

export interface FollowupResponse {
  ok: boolean;
  started: boolean;
  run_id: string;
  delivered: boolean;
  message_text: string;
  error?: string;
  message?: string;
}

export interface CachedRunDetail {
  run?: HistoryRecord;
  events: StreamEvent[];
  seenSeqs: Set<number>;
  nextSeq: number;
  eventsRev?: number;
  workedBlocks: WorkedBlock[];
  workedSig: string;
  error?: string;
  syncNotice?: 'retrying';
}

export interface CachedRunFiles {
  loading: boolean;
  ok: boolean;
  cd?: string;
  files: RunFileEntry[];
  note?: string;
  error?: string;
  message?: string;
}

export interface CachedFileDiff {
  loading: boolean;
  ok: boolean;
  diff: string;
  truncated: boolean;
  untracked: boolean;
  error?: string;
}

export interface QueuedFollowup {
  sessionKey: string;
  runId: string;
  note: string;
  model: string;
  effort: string;
  sandbox?: string;
  images?: ComposerImageAttachment[];
  browser?: boolean;
  approval_policy?: ApprovalPolicy;
  queuedAt: string;
}

export interface RoleEditExecutorDraft {
  id: string;
  enabled: boolean;
  backend: BackendSelection;
  gateway_id: string;
  model: string;
  reasoning_effort: string;
}

export interface RoleEditDraft {
  unitKey: string;
  isNew: boolean;
  originalRuleIds: string[];
  exclusiveGroup: string;
  owner: 'antigravity' | 'subagent';
  name: string;
  match_description: string;
  notes: string;
  sandbox: SandboxMode;
  browser?: boolean;
  subagent?: boolean;
  path_globs: string[];
  executors: RoleEditExecutorDraft[];
}

export interface AppState {
  lang: Lang;
  activeTab: ActiveTab;
  doctor: DoctorReport | null;
  doctorLoading: boolean;
  doctorError: string;
  sessions: SessionTreeNode[];
  stats: StatsSummary | null;
  tabStats: StatsSummary | null;
  quota: CodexQuota | null;
  quotaFailed: boolean;
  quotaResuming: boolean;
  cycleRange: '1m' | '3m' | 'all';
  cycleDrill: CycleDrillState | null;
  tabStatsLoading: boolean;
  statsWindow: StatsWindow;
  statsEngine: StatsEngineFilter;
  dataDir: string;
  runsVersion: string;
  activeCount: number;
  conversationId: string;
  conversations: Record<string, AntigravityConversationInfo>;
  workspaceUris: string[];
  scopeFilter: ScopeFilter;
  scopeManual: boolean;
  sourceFilter: SourceFilter;
  onlyErrors: boolean;
  searchQuery: string;
  imeComposing: boolean;
  selectedRunId: string;
  stickToBottom: boolean;
  hasNewBelow: boolean;
  fullView: boolean;
  mobilePane: MobilePane;
  detailMode: DetailMode;
  reviewDrawerOpen: boolean;
  reviewFilter: string;
  collapsedSessions: Set<string>;
  collapsedConvGroups: Set<string>;
  collapsedProjectGroups: Set<string>;
  expandedShowAllSessions: Set<string>;
  expandedPrompts: Set<string>;
  openKeys: Set<string>;
  closedKeys: Set<string>;
  reasoningVisibleCounts?: Map<string, number | 'all'>;
  reasoningUnfollowedKeys?: Set<string>;
  streamDisplayLengths?: Map<string, number>;
  detailCache: Map<string, CachedRunDetail>;
  filesCache: Map<string, CachedRunFiles>;
  diffCache: Map<string, CachedFileDiff>;
  expandedDiffFiles: Set<string>;
  configSaving: boolean;
  configNoteKey: '' | 'saving' | 'saved' | 'switchedNextCall';
  configNoteRaw: string;
  configNoteErr: boolean;
  quickMenu: '' | 'model' | 'effort' | 'followup-model' | 'followup-effort' | 'followup-sandbox' | 'direct-model' | 'direct-effort' | 'direct-sandbox' | 'direct-workspace';
  settingsTimeoutCustomOpen: boolean;
  settingsTimeoutDraft: string | null;
  guardDirDraft: string;
  cancelConfirmRunId: string;
  cancellingRunId: string;
  followupAction: FollowupAction;
  followupDraft: string;
  followupModel: string;
  followupEffort: string;
  followupSandbox: string;
  followupImages?: ComposerImageAttachment[];
  followupBrowser?: boolean;
  followupApprovalPolicy?: ApprovalPolicy;
  followupSending: boolean;
  followupNote: string;
  followupNoteErr: boolean;
  followupQueue: QueuedFollowup[];
  copiedKey: string;
  updateInfo: UpdateStatusResponse | null;
  updateState: UpdateUiState;
  updateError: string;
  updatingVersion: string;
  updatePreviousVersion: string;
  updateProgress: UpdateProgressResponse | null;
  dismissedUpdateVersion: string;
  responsibilities: ResponsibilityConfig | null;
  respBuiltinPresets: Partial<Record<BuiltinPresetId, ResponsibilityRule[]>>;
  respDshModelEfforts?: Record<string, readonly string[]>;
  respCodexAvailable?: boolean;
  respDshAvailable?: boolean;
  respCodexUnavailableReason?: '' | 'quota' | 'disabled';
  respViewingKey: string;
  respDraftRulesByKey: Record<string, ResponsibilityRule[]>;
  respDraftPriorityByKey: Record<string, UsagePriority>;
  respPreview: string;
  respPreviewOpen: boolean;
  respBaselineDraft?: string;
  respBaselinePresets?: Record<'lean' | 'risk_tested', Record<Lang, string>>;
  respSaving: boolean;
  respNote: string;
  respNoteErr: boolean;
  respEditingRule: ResponsibilityRule | null;
  respEditingRole?: RoleEditDraft | null;
  respIsNewRule: boolean;
  respMigration: RuleMigrationNotice | null;
  respQuickAddLane: SwimlaneId | null;
  respQuickAddTarget: string;
  respTemplateCreating: boolean;
  respTemplateRenamingId: string;
  respSchemeNameDraft?: string;
  openHubMenu: string;
  gateways: MaskedGatewayProfile[];
  defaultGatewayId: string;
  gatewayEditing: (Partial<MaskedGatewayProfile> & { api_key?: string; isNew?: boolean }) | null;
  gatewayNote: string;
  gatewayNoteErr: boolean;
  gatewayTestingId: string;
  gatewayTestResult: { gateway_id: string; ok: boolean; latency_ms: number; models: string[]; error: string } | null;
  runtimes: Record<BackendId, RuntimeBackendInfo> | null;
  runtimesRegistry: string;
  runtimesProgress: RuntimeInstallProgress | null;
  runtimesProgressByBackend: Partial<Record<BackendId, RuntimeInstallProgress>>;
  runtimesDonePhaseByBackend?: Partial<Record<BackendId, 'done' | 'leaving'>>;
  runtimesChecking: boolean;
  runtimesNote: string;
  runtimesNoteErr: boolean;
  enginesOverview: EnginesOverviewPayload | null;
  enginesLoading: boolean;
  enginesNote: string;
  enginesNoteErr: boolean;
  codexImporting: boolean;
  codexLogin: CodexLoginStatus | null;
  codexAccounts?: CodexAccountEntry[];
  codexAccountsStrategy?: CodexAccountStrategy;
  codexActiveAccountId?: string;
  codexAccountsRefreshing?: boolean;
  codexAccountsBusyId?: string;
  codexAddMenuOpen?: boolean;
  codexImportJsonOpen?: boolean;
  codexImportJsonText?: string;
  codexImportJsonLabel?: string;
  selectedQuotaAccountId?: string;
  scopes?: ScopesStore | null;
  scopeTemplates?: ScopeTemplateOption[];
  scopePopover?: ScopePopoverState | null;
  scopeSavingKey?: string;
  stripIssuesOpen: boolean;
  dshProviderDraft: DshProviderDraft | null;
  dshPools: DshPoolEntry[];
  dshPoolOccupancy: DshPoolOccupancy;
  dshGatewayOccupancy: DshGatewayOccupancy;
  dshUnifiedModels: UnifiedDshModel[];
  dshPoolStrategy: DshPoolStrategy;
  dshPoolIsPeak2x: boolean;
  dshPoolDraft: DshPoolDraft | null;
  dshPoolQuotaRefreshing: boolean;
  dshPoolNote: string;
  dshPoolNoteErr: boolean;
  directComposerOpen: boolean;
  directPrompt: string;
  directCd: string;
  directBackend: BackendSelection;
  directGatewayId: string;
  directModel: string;
  directEffort: string;
  directSandbox: SandboxMode | '';
  directImages?: ComposerImageAttachment[];
  directBrowser?: boolean;
  directApprovalPolicy?: ApprovalPolicy;
  directSending: boolean;
  directNote: string;
  directNoteErr: boolean;
  lightbox?: LightboxState;
  browserCardFrames?: Record<string, number>;
  browserCardCollapsed?: Set<string>;
  browserSessions?: Record<string, BrowserTabSnapshot>;
  browserInteractiveKeys?: Set<string>;
  browserUrlDrafts?: Record<string, string>;
  pendingApprovals?: PendingApproval[];
  approvalsDecidingIds?: Set<string>;
  toolSurfaceOpen?: boolean;
  toolSurfaceLoading?: boolean;
  toolSurfaceItems?: ToolSurfaceItem[];
  toolSurfaceKey?: string;
  contextBudget?: ContextBudgetReport | null;
  contextBudgetLoading?: boolean;
  contextBudgetSandbox?: SandboxMode;
  contextBudgetExpanded?: 'none' | ContextEngineKey;
  browserPathDraft?: string;
  wakeState: CodexWakePayload | null;
  wakeToggleBusy: boolean;
  wakeNotice: string;
}

export interface CodexWakePayload {
  auto: boolean;
  pending: boolean;
  latched: boolean;
  in_flight: boolean;
  model: { id: string; display_name: string } | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_model: string | null;
  last_model_name: string | null;
  last_error: string | null;
}
