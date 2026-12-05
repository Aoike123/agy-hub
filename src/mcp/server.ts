import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctor } from '../core/doctor.js';
import { computeStats } from '../core/history.js';
import { resolveDataDir, resolvePluginRoot } from '../core/paths.js';
import {
  executeRun,
  startRunBackground,
  waitForRun,
  type ExecuteRequest,
} from '../core/runner.js';
import type { ReasoningEffort, ResponseMode, SandboxMode } from '../core/types.js';
import { StdioMcpServer, type McpToolHandler } from './protocol.js';

const VALID_BACKENDS = new Set(['', 'auto', 'codex', 'dsh']);
const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const VALID_EFFORTS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_RESPONSE_MODES = new Set(['summary', 'full']);

function readPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(resolvePluginRoot(), 'plugin.json'), 'utf8')) as { version?: string };
    return pkg.version;
  } catch {
    return undefined;
  }
}

const DELEGATE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    PROMPT: {
      type: 'string',
      minLength: 1,
      description: 'Required non-empty concise pointer-style task prompt with file paths, contracts, and local verification commands.',
    },
    cd: {
      type: 'string',
      minLength: 1,
      description: 'Required non-empty absolute path to an existing workspace or git worktree directory.',
    },
    backend: {
      type: 'string',
      enum: ['', 'auto', 'codex', 'dsh'],
      description: 'Optional engine override: auto | dsh | codex. Omit to follow Responsibility Matrix / priority.',
    },
    gateway: { type: 'string', description: 'Optional gateway ID from gateways.json.' },
    responsibility_id: { type: 'string', description: 'Optional responsibility rule ID to inherit backend/gateway/sandbox/effort.' },
    sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Sandbox permission.' },
    SESSION_ID: { type: 'string', description: 'Optional previous SESSION_ID to resume and reuse context cache.' },
    model: {
      type: 'string',
      description: 'Optional model slug override. Omit to use the rule/gateway default model; call delegate_doctor to list user-exposed models when choosing freely. Overridden if the matched responsibility rule specifies a model.',
    },
    reasoning_effort: {
      type: 'string',
      enum: ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      description: 'Optional reasoning effort override. Omit to inherit from matching responsibility rule or panel default. Overridden if the matched responsibility rule specifies an effort.',
    },
    response_mode: {
      type: 'string',
      enum: ['summary', 'full'],
      description: 'Inline reply length for this run and its waiters: summary (1500 character preview, default) or full. final_output_path contains the complete answer after completion.',
    },
    timeout_seconds: { type: 'number', minimum: 0, maximum: 3600, description: 'Optional idle timeout in seconds with no output (10-3600, or 0 to disable).' },
    source: { type: 'string', description: 'Origin tag: delegate | dsh | codex | teamwork.' },
    conversation_id: { type: 'string', description: 'Antigravity conversation ID for dashboard grouping.' },
    title: { type: 'string', description: 'Short task title (<=40 chars).' },
    return_all_messages: { type: 'boolean', description: 'Include full intermediate message array.' },
    image: { type: 'array', items: { type: 'string' }, description: 'Optional image paths.' },
    browser: { type: 'boolean', description: 'Optional: enable managed Chrome MCP tools for writable browser verification when browser policy is on_demand.' },
    subagent: { type: 'boolean', description: 'Optional: enable or disable engine built-in subagent tools (overrides auto/rule default unless policy is off).' },
  },
  required: ['PROMPT', 'cd'],
};

const DELEGATE_WAIT_SCHEMA = {
  type: 'object',
  properties: {
    run_id: { type: 'string', minLength: 1, description: 'Run ID from delegate_start.' },
    wait_seconds: { type: 'number', minimum: 1, maximum: 1800, description: 'Max wait seconds (default 120).' },
    response_mode: { type: 'string', enum: ['summary', 'full'] },
  },
  required: ['run_id'],
};

const DELEGATE_DOCTOR_SCHEMA = {
  type: 'object',
  properties: {
    refresh: { type: 'boolean', description: 'Force refresh upstream version check.' },
  },
};

const DELEGATE_STATS_SCHEMA = {
  type: 'object',
  properties: {
    limit: { type: 'number', minimum: 1, maximum: 500, description: 'Max recent runs (default 20).' },
    source: { type: 'string', description: 'Filter by source.' },
    backend: { type: 'string', enum: ['codex', 'dsh'], description: 'Filter by backend (codex | dsh).' },
    gateway: { type: 'string', description: 'Filter by gateway_id.' },
  },
};

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'delegate',
    description: 'Run a synchronous subagent task on Codex or DSH. Required: PROMPT, cd. Optional: responsibility_id, backend, gateway, model, reasoning_effort, sandbox, response_mode, SESSION_ID, timeout_seconds, source, title, image, browser, subagent.',
    inputSchema: DELEGATE_INPUT_SCHEMA,
  },
  {
    name: 'delegate_start',
    description: 'Start a background subagent run on Codex or DSH. Required: PROMPT, cd. Optional: responsibility_id, backend, gateway, model, reasoning_effort, sandbox, response_mode, SESSION_ID, timeout_seconds, source, title, image, browser, subagent. Execute returned wait_command once in host background and read final_output_path on completion.',
    inputSchema: DELEGATE_INPUT_SCHEMA,
  },
  {
    name: 'delegate_wait',
    description: 'Wait on an existing run when the host cannot execute its wait_command. A running response keeps the same run_id. Inline output inherits the response_mode set at start.',
    inputSchema: DELEGATE_WAIT_SCHEMA,
  },
  {
    name: 'delegate_doctor',
    description: 'Inspect engine readiness, exposed models, enabled gateways, and installed versions when configuring or diagnosing routing.',
    inputSchema: DELEGATE_DOCTOR_SCHEMA,
  },
  {
    name: 'delegate_stats',
    description: 'Inspect invocation audit stats and recent failures. Optional filters: limit (1-500), source, backend (codex|dsh), gateway.',
    inputSchema: DELEGATE_STATS_SCHEMA,
  },
] as const;

function parseAndValidateDelegateArgs(
  args: Record<string, unknown>,
): { ok: true; request: ExecuteRequest } | { ok: false; error: string } {
  const unknownKey = Object.keys(args).find(key => !Object.hasOwn(DELEGATE_INPUT_SCHEMA.properties, key));
  if (unknownKey !== undefined) {
    return { ok: false, error: `Invalid arguments: unknown parameter "${unknownKey}".` };
  }
  const rawPrompt = args.PROMPT;
  if (typeof rawPrompt !== 'string' || !rawPrompt.trim()) {
    return { ok: false, error: 'Invalid arguments: "PROMPT" is required and must be a non-empty string.' };
  }

  const rawCd = args.cd;
  if (typeof rawCd !== 'string' || !rawCd.trim()) {
    return { ok: false, error: 'Invalid arguments: "cd" is required and must be a non-empty directory path.' };
  }

  let backend: string | undefined;
  if (args.backend !== undefined) {
    if (typeof args.backend !== 'string' || !VALID_BACKENDS.has(args.backend)) {
      return { ok: false, error: 'Invalid arguments: "backend" must be one of "", "auto", "codex", "dsh".' };
    }
    backend = args.backend;
  }

  let sandbox: SandboxMode | null = null;
  if (args.sandbox !== undefined && args.sandbox !== null && args.sandbox !== '') {
    if (typeof args.sandbox !== 'string' || !VALID_SANDBOXES.has(args.sandbox)) {
      return { ok: false, error: 'Invalid arguments: "sandbox" must be "read-only", "workspace-write", or "danger-full-access".' };
    }
    sandbox = args.sandbox as SandboxMode;
  }

  let reasoningEffort: ReasoningEffort | null = null;
  if (args.reasoning_effort !== undefined && args.reasoning_effort !== null) {
    if (typeof args.reasoning_effort !== 'string' || !VALID_EFFORTS.has(args.reasoning_effort)) {
      return { ok: false, error: 'Invalid arguments: "reasoning_effort" must be one of none, minimal, low, medium, high, xhigh, max, ultra.' };
    }
    reasoningEffort = args.reasoning_effort as ReasoningEffort;
  }

  let responseMode: ResponseMode = 'summary';
  if (args.response_mode !== undefined && args.response_mode !== null && args.response_mode !== '') {
    if (typeof args.response_mode !== 'string' || !VALID_RESPONSE_MODES.has(args.response_mode)) {
      return { ok: false, error: 'Invalid arguments: "response_mode" must be "summary" or "full".' };
    }
    responseMode = args.response_mode as ResponseMode;
  }

  let timeoutSeconds: number | null = null;
  if (args.timeout_seconds !== undefined && args.timeout_seconds !== null) {
    const ts = args.timeout_seconds;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || (ts !== 0 && (ts < 10 || ts > 3600))) {
      return { ok: false, error: 'Invalid arguments: "timeout_seconds" must be 0 (unlimited) or a finite number between 10 and 3600.' };
    }
    timeoutSeconds = ts;
  }

  let image: string[] = [];
  if (args.image !== undefined && args.image !== null) {
    if (!Array.isArray(args.image) || args.image.some((item) => typeof item !== 'string')) {
      return { ok: false, error: 'Invalid arguments: "image" must be an array of string paths.' };
    }
    image = args.image;
  }

  if (args.return_all_messages !== undefined && typeof args.return_all_messages !== 'boolean') {
    return { ok: false, error: 'Invalid arguments: "return_all_messages" must be a boolean.' };
  }
  if (args.browser !== undefined && typeof args.browser !== 'boolean') {
    return { ok: false, error: 'Invalid arguments: "browser" must be a boolean.' };
  }
  if (args.subagent !== undefined && typeof args.subagent !== 'boolean') {
    return { ok: false, error: 'Invalid arguments: "subagent" must be a boolean.' };
  }
  return {
    ok: true,
    request: {
      prompt: rawPrompt,
      cd: rawCd.trim(),
      backend,
      gateway: typeof args.gateway === 'string' ? args.gateway : undefined,
      responsibility_id: typeof args.responsibility_id === 'string' ? args.responsibility_id : undefined,
      sandbox,
      session_id: typeof args.SESSION_ID === 'string' ? args.SESSION_ID : '',
      skip_git_repo_check: true,
      return_all_messages: args.return_all_messages === true,
      response_mode: responseMode,
      image,
      ...(args.browser !== undefined ? { browser: args.browser } : {}),
      ...(args.subagent !== undefined ? { subagent: args.subagent } : {}),
      model: typeof args.model === 'string' ? args.model : '',
      reasoning_effort: reasoningEffort,
      timeout_seconds: timeoutSeconds,
      yolo: false,
      source: typeof args.source === 'string' ? args.source : 'delegate',
      conversation_id: typeof args.conversation_id === 'string' ? args.conversation_id : '',
      title: typeof args.title === 'string' ? Array.from(args.title.trim().split(/[\r\n]/, 1)[0]).slice(0, 40).join('') : '',
    },
  };
}

export function createAgyHubMcpServer(options?: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  onIdleAfterCall?: () => void;
}): StdioMcpServer {
  const bootVersion = readPackageVersion() ?? '1.0.0';
  const server = new StdioMcpServer({
    name: 'agy-hub',
    version: bootVersion,
    stdin: options?.stdin,
    stdout: options?.stdout,
    onIdleAfterCall: options?.onIdleAfterCall,
  });

  function delegateHandler(background: boolean): McpToolHandler {
    return async (args, signal) => {
      const parsed = parseAndValidateDelegateArgs(args);
      if (!parsed.ok) {
        return {
          success: false,
          status: 'error',
          error_code: 'invalid_arguments',
          retryable: true,
          error: parsed.error,
          recovery_hint: `Fix the tool arguments and retry: pass non-empty "PROMPT" and valid existing "cd" directory (see tool inputSchema).`,
        };
      }
      const diskVersion = readPackageVersion();
      if (diskVersion && diskVersion !== bootVersion) {
        return {
          success: false, status: 'error', error_code: 'stale_mcp', retryable: false,
          error: `Running MCP v${bootVersion} differs from installed v${diskVersion}.`,
          recovery_hint: 'Wait for active runs to finish, then reload the Agy Hub MCP connection before starting new tasks. Stop and report this blocker to the user; do not fall back to local edits without explicit user approval.',
        };
      }
      const result = background ? await startRunBackground(parsed.request) : await executeRun(parsed.request, { signal });
      return result as unknown as Record<string, unknown>;
    };
  }

  server.registerTool(MCP_TOOL_DEFINITIONS[0], delegateHandler(false));

  server.registerTool(MCP_TOOL_DEFINITIONS[1], delegateHandler(true));

  server.registerTool(
    MCP_TOOL_DEFINITIONS[2],
    async (args, signal) => {
      const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
      if (!runId) {
        return {
          success: false,
          status: 'error',
          error_code: 'invalid_arguments',
          retryable: true,
          error: 'Invalid arguments: "run_id" is required and must be a non-empty string.',
          recovery_hint: 'Pass the exact non-empty `run_id` returned by `delegate_start` and retry.',
        };
      }
      const waitSeconds = args.wait_seconds ?? 120;
      const responseMode = args.response_mode;
      if (typeof waitSeconds !== 'number' || !Number.isFinite(waitSeconds) || waitSeconds < 1 || waitSeconds > 1800 ||
          (responseMode !== undefined && responseMode !== 'summary' && responseMode !== 'full')) {
        return { success: false, status: 'error', error_code: 'invalid_arguments',
          error: 'Use wait_seconds between 1 and 1800 and response_mode of summary or full.' };
      }
      return (await waitForRun(runId, waitSeconds, { responseMode, signal })) as unknown as Record<string, unknown>;
    },
  );

  server.registerTool(
    MCP_TOOL_DEFINITIONS[3],
    async (args) => {
      const report = await runDoctor({ forceRefresh: Boolean(args.refresh) });
      const diskVersion = readPackageVersion();
      const issues = [...(report.issues || [])];
      if (diskVersion && diskVersion !== bootVersion) {
        issues.push(`Running MCP server (v${bootVersion}) differs from installed plugin (v${diskVersion}); reload the Agy Hub MCP connection or restart Antigravity to load the updated version.`);
      }
      return {
        ...report,
        issues,
        running_mcp_version: bootVersion,
        disk_plugin_version: diskVersion,
      } as unknown as Record<string, unknown>;
    },
  );

  server.registerTool(
    MCP_TOOL_DEFINITIONS[4],
    async (args) => {
      const dataDir = resolveDataDir();
      return computeStats(dataDir, {
        limit: args.limit,
        source: args.source,
        backend: args.backend,
        gateway: args.gateway,
      }) as unknown as Record<string, unknown>;
    },
  );

  return server;
}

export async function main(): Promise<void> {
  const server = createAgyHubMcpServer();
  await server.listen();
}
