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
      description: 'Concise task prompt (required).',
    },
    cd: {
      type: 'string',
      minLength: 1,
      description: 'Absolute workspace/worktree path (required).',
    },
    backend: {
      type: 'string',
      enum: ['', 'auto', 'codex', 'dsh'],
      description: 'Engine override (auto|codex|dsh).',
    },
    gateway: { type: 'string', description: 'Gateway ID.' },
    responsibility_id: { type: 'string', description: 'Role rule ID.' },
    sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
    SESSION_ID: { type: 'string', description: 'Resume previous session.' },
    model: { type: 'string', description: 'Model slug override.' },
    reasoning_effort: {
      type: 'string',
      enum: ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    response_mode: {
      type: 'string',
      enum: ['summary', 'full'],
      description: 'summary (default) or full.',
    },
    timeout_seconds: { type: 'number', minimum: 0, maximum: 3600, description: 'Idle timeout sec (0=off).' },
    source: { type: 'string', description: 'Origin tag (delegate|teamwork).' },
    conversation_id: { type: 'string' },
    title: { type: 'string', description: 'Short title (<=40 chars).' },
    return_all_messages: { type: 'boolean' },
    image: { type: 'array', items: { type: 'string' }, description: 'Image paths.' },
    browser: { type: 'boolean', description: 'Enable Chrome MCP (on_demand).' },
    subagent: { type: 'boolean', description: 'Override engine subagent tools.' },
  },
  required: ['PROMPT', 'cd'],
};

const DELEGATE_SYNC_SCHEMA = {
  ...DELEGATE_INPUT_SCHEMA,
  properties: Object.fromEntries(
    Object.entries(DELEGATE_INPUT_SCHEMA.properties).map(([k, v]) => {
      const { description: _omit, ...rest } = v as Record<string, unknown>;
      return [k, rest];
    }),
  ),
};

const DELEGATE_WAIT_SCHEMA = {
  type: 'object',
  properties: {
    run_id: { type: 'string', minLength: 1 },
    wait_seconds: { type: 'number', minimum: 1, maximum: 1800, description: 'Default 120.' },
    response_mode: { type: 'string', enum: ['summary', 'full'] },
  },
  required: ['run_id'],
};

const DELEGATE_DOCTOR_SCHEMA = {
  type: 'object',
  properties: {
    refresh: { type: 'boolean' },
  },
};

const DELEGATE_STATS_SCHEMA = {
  type: 'object',
  properties: {
    limit: { type: 'number', minimum: 1, maximum: 500 },
    source: { type: 'string' },
    backend: { type: 'string', enum: ['codex', 'dsh'] },
    gateway: { type: 'string' },
  },
};

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'run',
    title: 'Run task',
    description: 'Run a synchronous Codex/DSH task (same params as start).',
    inputSchema: DELEGATE_SYNC_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'start',
    title: 'Start background task',
    description: 'Start background Codex/DSH run; run returned wait_command once in background and read final_output_path.',
    inputSchema: DELEGATE_INPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'wait',
    title: 'Wait for run',
    description: 'Blocking wait for run_id when host shell cannot run wait_command.',
    inputSchema: DELEGATE_WAIT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'doctor',
    title: 'Check engines & models',
    description: 'Check engine readiness, models, gateways, and versions.',
    inputSchema: DELEGATE_DOCTOR_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'stats',
    title: 'Query run stats',
    description: 'Query run stats and recent failures.',
    inputSchema: DELEGATE_STATS_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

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
          recovery_hint: 'Pass the exact non-empty `run_id` returned by `start` and retry.',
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

  // Preserve silent legacy aliases for in-flight conversations and external callers.
  server.registerToolAlias('delegate', 'run');
  server.registerToolAlias('delegate_start', 'start');
  server.registerToolAlias('delegate_wait', 'wait');
  server.registerToolAlias('delegate_doctor', 'doctor');
  server.registerToolAlias('delegate_stats', 'stats');

  return server;
}

export async function main(): Promise<void> {
  const server = createAgyHubMcpServer();
  await server.listen();
}
