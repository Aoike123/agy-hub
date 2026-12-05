import { isDshImageModel } from './model-pool.js';
import { resolveOfficialDeepSeekSearch } from './gateways.js';
import type { ApprovalPolicy, BackendId, DshSessionMode, SandboxMode } from './types.js';

export interface ToolSurfaceOptions {
  backend?: BackendId;
  dataDir: string;
  gatewayId: string;
  model: string;
  sessionMode?: DshSessionMode;
  sandbox?: SandboxMode;
  hasOfficialSearch?: boolean;
  browserEnabled?: boolean;
  subagentEnabled?: boolean;
  approvalPolicy?: ApprovalPolicy;
}

export interface ToolDescription {
  tool: string;
  category: string;
  status:
    | 'available'
    | 'disabled_by_mode'
    | 'disabled_by_policy'
    | 'blocked_by_sandbox'
    | 'needs_credential'
    | 'unsupported_model';
  reason: string;
}

export const DSH_TOOL_CATALOG = {
  goal: ['create_goal', 'get_goal', 'update_goal'],
  filesystem: ['edit', 'glob', 'grep', 'read', 'read_image', 'working_directory', 'write'],
  shell: ['pwsh'],
  jobs: ['job_kill', 'job_list', 'job_output'],
  subagent: ['list_agents', 'send_message', 'subagent', 'subagent_fork', 'wait_agent'],
  skill: ['skill'],
  planning: ['todo_write'],
  web: ['web_fetch', 'web_search'],
  workflow: ['workflow'],
} as const;

// chrome-devtools-mcp 0.12.0 stdio tools. Prefixed with mcp__chrome__ by engines.
export const CHROME_MCP_TOOLS = [
  'new_page', 'close_page', 'list_pages', 'select_page', 'navigate_page', 'wait_for',
  'click', 'drag', 'fill', 'fill_form', 'handle_dialog', 'hover', 'press_key', 'upload_file',
  'evaluate_script', 'take_screenshot', 'take_snapshot', 'get_console_message', 'list_console_messages',
] as const;

export function describeToolSurface(opts: ToolSurfaceOptions): ToolDescription[] {
  const rows: ToolDescription[] = [];
  function add(tool: string, category: string, status: ToolDescription['status'], reason: string) {
    rows.push({ tool, category, status, reason });
  }
  const readOnly = opts.sandbox === 'read-only';
  const subagentEnabled = opts.subagentEnabled ?? true;
  const browserEnabled = opts.browserEnabled ?? true;

  if (opts.backend === 'codex') {
    add('exec_command', 'shell', 'available', 'Codex shell commands follow the configured sandbox.');
    add('apply_patch', 'filesystem', readOnly ? 'blocked_by_sandbox' : 'available',
      readOnly ? 'Read-only sandbox prevents file changes.' : 'Codex can edit writable files.');
    add('multi_agent', 'subagent', subagentEnabled ? 'available' : 'disabled_by_policy',
      subagentEnabled
        ? 'Codex built-in multi-agent delegation is enabled.'
        : 'Disabled via -c features.multi_agent=false and -c features.multi_agent_v2=false.');
    add('browser_use', 'browser', 'disabled_by_policy',
      'Built-in Codex browser_use/in_app_browser features are disabled; managed Chrome MCP is projected instead.');
    for (const name of CHROME_MCP_TOOLS) {
      add(
        `mcp__chrome__${name}`,
        'browser',
        readOnly ? 'blocked_by_sandbox' : browserEnabled ? 'available' : 'disabled_by_policy',
        readOnly
          ? 'Chrome MCP requires host file access and is disabled in read-only mode.'
          : browserEnabled
            ? 'Managed Chrome DevTools MCP tool with initialize instructions projection.'
            : 'Disabled by browser policy (enable via browser_policy=always or call browser=true).',
      );
    }
    return rows;
  }

  const mode = opts.sessionMode ?? 'standard';
  const supportsImages = isDshImageModel(opts.dataDir, opts.gatewayId, opts.model);
  const hasOfficialSearch = opts.hasOfficialSearch ?? Boolean(resolveOfficialDeepSeekSearch(opts.dataDir));
  const via = mode === 'ptc' ? 'Available through the run_code SDK.' : 'Registered as a native DSH tool.';

  for (const [category, tools] of Object.entries(DSH_TOOL_CATALOG)) {
    for (const tool of tools) {
      if (tool === 'web_search' && hasOfficialSearch) {
        add(tool, category, 'available', via);
      } else if (mode === 'compact' && category !== 'filesystem' && category !== 'shell') {
        add(tool, category, 'disabled_by_mode', 'Compact mode disables this plugin.');
      } else if (category === 'subagent' && !subagentEnabled) {
        add(tool, category, 'disabled_by_policy', 'Disabled by subagent policy (Cordis subagent plugins disabled).');
      } else if (mode === 'ptc' && tool === 'workflow') {
        add(tool, category, 'disabled_by_mode', 'PTC mode disables the workflow plugin.');
      } else if (tool === 'web_search') {
        add(tool, category, 'needs_credential', 'Requires an enabled DeepSeek official gateway with a search key.');
      } else if (tool === 'read_image' && !supportsImages) {
        add(tool, category, 'unsupported_model', 'The selected model has no declared image input.');
      } else if ((tool === 'write' || tool === 'edit') && readOnly) {
        add(tool, category, 'blocked_by_sandbox', 'Read-only sandbox prevents file changes.');
      } else if (tool === 'pwsh') {
        const scope = `Shell commands use ${opts.sandbox ?? 'workspace-write'} permissions.`;
        const escalation = opts.approvalPolicy === 'ask' ? ' sandbox_permissions escalation requires per-command approval.' : '';
        add(tool, category, 'available', `${via} ${scope}${escalation}`);
      } else {
        add(tool, category, 'available', via);
      }
    }
  }
  if (mode === 'ptc') add('run_code', 'execution', 'available', 'Direct entry point for the PTC tool SDK.');
  for (const name of CHROME_MCP_TOOLS) {
    const status: ToolDescription['status'] = readOnly
      ? 'blocked_by_sandbox'
      : !browserEnabled
        ? 'disabled_by_policy'
        : name === 'take_screenshot' && !supportsImages
          ? 'unsupported_model'
          : 'available';
    const reason = readOnly
      ? 'Chrome MCP requires host file access and is disabled in read-only mode.'
      : !browserEnabled
        ? 'Disabled by browser policy (enable via browser_policy=always or call browser=true).'
        : name === 'take_screenshot' && !supportsImages
          ? 'Filtered from tools/list by chrome-mcp-gate because the selected model lacks image input.'
          : mode === 'ptc'
            ? 'Chrome DevTools MCP tool available through the run_code SDK.'
            : 'Registered by the Chrome DevTools MCP server.';
    add(`mcp__chrome__${name}`, 'browser', status, reason);
  }
  return rows;
}
