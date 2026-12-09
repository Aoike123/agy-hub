export type BackendId = 'codex' | 'dsh';
export type BackendSelection = BackendId | 'auto' | '';

export type GatewayProtocol =
  | 'native-oauth'
  | 'openai-responses'
  | 'openai-completions'
  | 'anthropic-messages';

export type GatewayAuthType = 'native' | 'secret' | 'env';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ReasoningEffort = '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ReasoningSummary = 'auto' | 'concise' | 'detailed' | 'none';
export type WaitMode = 'native_wait' | 'mcp_wait';
export type DelegationModel = 'flash_lite' | 'flash' | 'inherit';
export type UsagePriority = 'matrix' | 'antigravity' | 'codex' | 'dsh';
export type PromptLang = 'zh' | 'en';
export type ExecutionBaselinePreset = 'lean' | 'risk_tested' | 'custom';

export interface ExecutionBaselineConfig {
  enabled: boolean;
  preset: ExecutionBaselinePreset;
  custom_text?: string;
}

export type ResponsibilityPreset =
  | 'flagship'
  | 'balanced'
  | 'budget'
  | 'main-dsh'
  | 'ultra-dsh'
  | 'conservative'
  | 'max-offload'
  | 'dual-engine'
  | 'custom';
export type ResponsibilityOwner = 'antigravity' | 'subagent';
export type RunStatus = 'running' | 'completed' | 'error' | 'timeout' | 'cancelled';
export type ResponseMode = 'summary' | 'full';
export type HostMode = 'windows' | 'posix';
export type DshSessionMode = 'compact' | 'standard' | 'ptc';
export type BrowserPolicy = 'on_demand' | 'always' | 'off';
export type SubagentPolicy = 'auto' | 'always' | 'off';
export type WorktreePolicy = 'auto' | 'always' | 'off';
export type ApprovalPolicy = 'never' | 'ask';
export type McpAutoApproveMode = 'safe' | 'readonly' | 'off';
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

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
export const SANDBOX_MODES: readonly SandboxMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
] as const;
export const REASONING_EFFORT_VALUES: readonly ReasoningEffort[] = [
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

export interface GatewayProfile {
  order?: number;
  max_concurrency?: number;
  quota_url?: string;
  quota_token_ref?: string;
  last_quota?: DshMemberQuotaSummary | null;
  cooldown_until?: number | null;
  cooldown_reason?: string;
  auth_invalid_at?: string;
  auth_invalid_reason?: string;
  deepseek_official?: boolean;
  peak_2x_window?: 'auto' | 'deepseek' | 'none';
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
  created_at?: string;
  updated_at?: string;
}

export interface MaskedGatewayProfile extends Omit<GatewayProfile, 'quota_token_ref'> {
  has_quota_token?: boolean;
  quota_token_masked?: string;
  has_secret: boolean;
  secret_masked: string;
}

export interface GatewaysStore {
  schema_version: 1;
  default_gateway_id: string;
  gateways: GatewayProfile[];
  updated_at: string;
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
  reasoning_effort: ReasoningEffort;
  strict_guard: boolean;
  notes: string;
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
  schema_version: 1;
  auto_substitute?: boolean;
  preset: ResponsibilityPreset;
  active_template_id?: string;
  custom_templates?: CustomResponsibilityTemplate[];
  preset_overrides?: Partial<Record<'flagship' | 'balanced' | 'budget', ResponsibilityRule[]>>;
  usage_priority?: UsagePriority;
  execution_baseline?: ExecutionBaselineConfig;
  default_delegation_model: DelegationModel;
  default_wait_mode: WaitMode;
  fallback_owner: ResponsibilityOwner;
  rules: ResponsibilityRule[];
  updated_at: string;
}

export type ParamPriority = 'panel' | 'role' | 'call';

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

export interface ResolvedScope {
  source: ScopeType | 'global';
  template_source: ScopeType | 'global';
  template_id: string;
  template_name: string;
  usage_priority_source: ScopeType | 'global';
  usage_priority: UsagePriority;
  codex_account_source: ScopeType | 'global';
  codex_account_id: string;
  matched_workspace_key: string;
  responsibilities: ResponsibilityConfig;
  has_override: boolean;
  missing_template?: boolean;
}

export interface ModelParamConfig {
  reasoning_effort?: ReasoningEffort;
  override_caller?: boolean;
}

export interface RuntimeConfig {
  browser_policy: BrowserPolicy;
  subagent_policy: SubagentPolicy;
  worktree_policy: WorktreePolicy;
  dsh_browser_enabled: boolean;
  dsh_approval_policy?: ApprovalPolicy;
  browser_path?: string;
  schema_version: 2;
  default_backend: BackendSelection;
  default_gateway_id: string;
  default_model: string;
  default_reasoning_effort: ReasoningEffort;
  default_sandbox: SandboxMode;
  timeout_seconds: number;
  lock_model: boolean;
  lock_reasoning_effort: boolean;
  reasoning_summary: ReasoningSummary;
  delegation_model: DelegationModel;
  wait_mode: WaitMode;
  guard_dirs: string[];
  param_priority: ParamPriority;
  auto_update_engines: boolean;
  sandbox_network_access: boolean;
  codex_network_access: boolean;
  mcp_auto_approve: McpAutoApproveMode;
  engine_enabled: Record<BackendId, boolean>;
  dsh_session_mode: DshSessionMode;
  model_params: Record<string, ModelParamConfig>;
  dsh_model_efforts?: Record<string, string[]>;
  dsh_image_models?: string[];
  prompt_lang?: PromptLang;
  updated_at: string;
}

export interface ConfigPatch {
  browser_policy?: BrowserPolicy;
  subagent_policy?: SubagentPolicy;
  worktree_policy?: WorktreePolicy;
  dsh_browser_enabled?: boolean;
  dsh_approval_policy?: ApprovalPolicy;
  browser_path?: string;
  default_backend?: BackendSelection;
  default_gateway_id?: string;
  default_model?: string;
  default_reasoning_effort?: ReasoningEffort;
  reasoning_effort?: ReasoningEffort;
  default_sandbox?: SandboxMode;
  timeout_seconds?: number;
  lock_model?: boolean;
  lock_reasoning_effort?: boolean;
  reasoning_summary?: ReasoningSummary;
  delegation_model?: DelegationModel;
  wait_mode?: WaitMode;
  guard_dirs?: string[];
  hook_enabled?: boolean;
  param_priority?: ParamPriority;
  auto_update_engines?: boolean;
  sandbox_network_access?: boolean;
  codex_network_access?: boolean;
  mcp_auto_approve?: McpAutoApproveMode;
  engine_enabled?: Partial<Record<BackendId, boolean>>;
  dsh_session_mode?: DshSessionMode;
  model_params?: Record<string, ModelParamConfig | null>;
  dsh_model_efforts?: Record<string, string[] | null> | null;
  dsh_image_models?: string[] | null;
  prompt_lang?: PromptLang;
}

export interface UsageTotals {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export type StreamEventKind =
  | 'prompt'
  | 'step'
  | 'command'
  | 'command_output'
  | 'message'
  | 'reconnect'
  | 'warning'
  | 'error'
  | 'status'
  | string;

export interface StreamImageRef {
  path: string;
  name?: string;
  mime?: string;
  width?: number;
  height?: number;
  bytes?: number;
  source?: 'prompt' | 'tool' | 'generated';
}

export interface StreamEvent {
  images?: StreamImageRef[];
  approval_id?: string;
  tool?: string;
  agent_id?: string;
  parent_agent_id?: string;
  agent_title?: string;
  browser_session_id?: string;
  seq: number;
  ts: string;
  kind: StreamEventKind;
  phase_id: string;
  duration_ms: number;
  title: string;
  text: string;
  command: string;
  exit_code: number | null;
  raw_type: string;
  is_final_message?: boolean;
}

export type CodexAccountStrategy = 'sequential' | 'most_remaining' | 'expiring_soon';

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

export interface CodexAccountsStore {
  schema_version: 1;
  strategy: CodexAccountStrategy;
  active_account_id: string;
  accounts: CodexAccountEntry[];
  session_bindings: Record<string, string>;
  updated_at: string;
}

export type DshPoolStrategy = 'sequential' | 'least_busy' | 'round_robin' | 'most_remaining' | 'off_peak';

export interface DshMemberQuotaWindow {
  status: string;
  used_percent: number;
  remaining_percent: number;
  resets_at: number;
}

export interface DshMemberQuotaSummary {
  provider_kind: 'opencode-go' | 'deepseek-official' | 'custom' | 'generic';
  windows?: Array<{ label: string; used_percent: number; remaining_percent: number; resets_at?: number | null }>;
  summary_text?: string;
  fetched_at: string;
  error?: string;
  rolling?: DshMemberQuotaWindow | null;
  weekly?: DshMemberQuotaWindow | null;
  monthly?: DshMemberQuotaWindow | null;
  is_peak_2x?: boolean;
  is_available?: boolean;
  balances?: Array<{ currency: string; total_balance: string; granted_balance: string; topped_up_balance: string }>;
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

export interface DshPoolSessionBinding {
  member_id: string;
  gateway_id: string;
  model: string;
  updated_at: string;
}

export interface DshPoolEntry {
  id: string;
  name: string;
  model_alias: string;
  strategy: DshPoolStrategy | 'inherit';
  enabled: boolean;
  members: DshPoolMember[];
  rr_cursor: number;
  session_bindings: Record<string, DshPoolSessionBinding>;
  created_at: string;
  updated_at: string;
}

export interface DshPoolsStore {
  default_strategy?: DshPoolStrategy;
  implicit_runtime?: Record<string, Pick<DshPoolEntry, 'rr_cursor' | 'session_bindings'>>;
  schema_version: 1;
  pools: DshPoolEntry[];
  updated_at: string;
}

export interface UnifiedDshModel extends DshPoolEntry {
  gateway_id: string;
  is_pool: boolean;
  is_explicit: boolean;
  effective_strategy: DshPoolStrategy;
  members: Array<DshPoolMember & { gateway_name: string }>;
}

export interface HistoryRecord {
  dsh_pool_id?: string;
  dsh_pool_member_id?: string;
  codex_account_id?: string;
  account_switched?: boolean;
  previous_session_id?: string;
  schema_version: number;
  event: string;
  run_id: string;
  timestamp: string;
  finished_at: string;
  duration_ms: number;
  status: RunStatus;
  response_mode?: ResponseMode;
  source: string;
  backend: BackendId;
  gateway_id: string;
  protocol: GatewayProtocol;
  dsh_session_mode?: DshSessionMode;
  responsibility_id?: string;
  title: string;
  title_source?: string;
  prompt_preview: string;
  cd: string;
  conversation_id: string;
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
  error: string;
  events_file: string;
  usage?: UsageTotals | null;
}

export interface DirectRequest {
  image?: string[];
  browser?: boolean;
  subagent?: boolean;
  approval_policy?: ApprovalPolicy;
  codex_account_id?: string;
  run_id: string;
  prompt: string;
  cd: string;
  backend?: BackendSelection;
  gateway_id?: string;
  dsh_session_mode?: DshSessionMode;
  responsibility_id?: string;
  session_id: string;
  model: string;
  reasoning_effort: string;
  sandbox: string;
  source: string;
  conversation_id: string;
  title: string;
}

export interface ModelCatalogEntry {
  slug: string;
  display_name: string;
  description?: string;
  default_reasoning_level?: string;
  supported_reasoning_levels: string[];
}

export interface BackendManifestEntry {
  display_name: string;
  install_kind: 'npm';
  package: string;
  extra_packages: string[];
  profile?: string;
  exclude_profiles?: string[];
  npm_install_flags: string[];
  dist_tag: string;
  upstream_check: {
    kind: 'npm-dist-tags';
    packages: string[];
    github_repo?: string;
  };
  bin_name: string;
  supported_protocols: GatewayProtocol[];
}

export interface BackendsManifest {
  schema_version: 1;
  backends: Record<BackendId, BackendManifestEntry>;
}

export type RuntimeSource = 'env' | 'managed' | 'host' | 'missing';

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
  source: RuntimeSource;
  bin: string;
  entry_script?: string;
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

export interface QuotaGuard {
  schema_version: 1;
  paused: true;
  reason: 'quota_exhausted';
  window: 'primary' | 'secondary' | 'unknown';
  resets_at: number;
  paused_at: string;
  source: 'sidecar' | 'mcp';
  policy_applied: boolean;
}

export interface BackendDoctorInfo {
  id: BackendId;
  display_name: string;
  enabled?: boolean;
  found: boolean;
  source: RuntimeSource;
  bin: string;
  version: string;
  latest_version: string | null;
  update_available: boolean;
  authenticated: boolean;
  auth_text: string;
  supported_protocols: GatewayProtocol[];
}

export interface WindowsWorkspaceAclCheckResult {
  supported: boolean;
  ok: boolean;
  path: string;
  missing_write_owner?: boolean;
  missing_write_dac?: boolean;
  detail?: string;
  repair_script_path?: string;
}

export interface DoctorReport {
  dsh_pools: DshPoolEntry[];
  dsh_unified_models: UnifiedDshModel[];
  ok: boolean;
  checked_at: string;
  latency_ms: number;
  mode: HostMode;
  backends: Record<BackendId, BackendDoctorInfo>;
  codex_cli: { found: boolean; bin: string; version: string };
  dsh_cli: { found: boolean; bin: string; version: string };
  auth: { authenticated: boolean; status_text: string };
  active_gateway: MaskedGatewayProfile | null;
  gateways_count: number;
  responsibilities_count: number;
  defaults: {
    backend: BackendSelection;
    gateway_id: string;
    model: string;
    reasoning_effort: string;
    sandbox: SandboxMode;
    timeout_seconds: number;
    lock_model: boolean;
    lock_reasoning_effort: boolean;
    delegation_model: DelegationModel;
    wait_mode: WaitMode;
    param_priority?: ParamPriority;
    auto_update_engines?: boolean;
    sandbox_network_access: boolean;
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
    model_params?: Record<string, ModelParamConfig>;
    prompt_lang?: PromptLang;
  };
  hook: {
    name: string;
    enabled: boolean;
    config_path: string;
    guard_dirs: string[];
  };
  data_dir: string;
  quota_guard: QuotaGuard | null;
  models_catalog: ModelCatalogEntry[];
  windows_sandbox?: WindowsWorkspaceAclCheckResult;
  issues: string[];
}

export type RuntimeProgressMap = Record<BackendId, RuntimeInstallProgress>;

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
