import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctor } from '../core/doctor.js';
import { computeStats } from '../core/history.js';
import { handleBoard, handleDispatch, handleSend } from '../core/orchestrator.js';
import { resolveDataDir, resolvePluginRoot } from '../core/paths.js';
import { StdioMcpServer, type McpToolDefinition } from './protocol.js';

function readPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(resolvePluginRoot(), 'plugin.json'), 'utf8')) as { version?: string };
    return pkg.version;
  } catch {
    return undefined;
  }
}

const TASK_ITEM_PROPERTIES = {
  name: { type: 'string' },
  prompt: { type: 'string', minLength: 1 },
  from: { type: 'array', items: { type: 'string' } },
  responsibility_id: { type: 'string' },
  backend: { type: 'string', enum: ['', 'auto', 'codex', 'dsh'] },
  gateway: { type: 'string' },
  model: { type: 'string' },
  reasoning_effort: { type: 'string', enum: ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
  allowed_paths: { type: 'array', items: { type: 'string' } },
  workspace: { type: 'string', enum: ['auto', 'inherit', 'worktree'] },
  verify: { type: 'string' },
  response_mode: { type: 'string', enum: ['summary', 'full'] },
  timeout_seconds: { type: 'number', minimum: 0, maximum: 3600 },
  title: { type: 'string' },
  return_all_messages: { type: 'boolean' },
  image: { type: 'array', items: { type: 'string' } },
  browser: { type: 'boolean' },
  subagent: { type: 'boolean' },
} as const;

const DISPATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...TASK_ITEM_PROPERTIES,
    tasks: {
      type: 'array',
      minItems: 1,
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: TASK_ITEM_PROPERTIES,
        required: ['prompt'],
      },
    },
    wave_id: { type: 'string' },
    goal: { type: 'string' },
    contract: { type: 'string' },
    context_files: { type: 'array', items: { type: 'string' } },
    cd: { type: 'string' },
    conversation_id: { type: 'string' },
    source: { type: 'string' },
  },
};

const SEND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1 },
    message: { type: 'string', minLength: 1 },
    wave_id: { type: 'string' },
    conversation_id: { type: 'string' },
    cd: { type: 'string' },
    sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
    from: { type: 'array', items: { type: 'string' } },
    response_mode: { type: 'string', enum: ['summary', 'full'] },
    timeout_seconds: { type: 'number', minimum: 0, maximum: 3600 },
  },
  required: ['name', 'message'],
};

const BOARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['status', 'read', 'post', 'stop', 'merge', 'discard'] },
    wave_id: { type: 'string' },
    conversation_id: { type: 'string' },
    cd: { type: 'string' },
    name: { type: 'string' },
    message: { type: 'string' },
    since: { type: 'number' },
    limit: { type: 'number', minimum: 1, maximum: 200 },
    force: { type: 'boolean' },
  },
  required: ['action'],
};

const DOCTOR_SCHEMA = {
  type: 'object',
  properties: { refresh: { type: 'boolean' } },
};

const STATS_SCHEMA = {
  type: 'object',
  properties: {
    limit: { type: 'number', minimum: 1, maximum: 500 },
    source: { type: 'string' },
    backend: { type: 'string', enum: ['codex', 'dsh'] },
    gateway: { type: 'string' },
  },
};

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'dispatch',
    title: 'Dispatch tasks',
    description: 'Run task (prompt) or wave (tasks[]) on Codex/DSH with worktrees and wait_command.',
    inputSchema: DISPATCH_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'send',
    title: 'Send to worker',
    description: 'Steer running DSH worker or resume worker.',
    inputSchema: SEND_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'board',
    title: 'Wave board',
    description: 'Wave board & worktrees (status, read, post, stop, merge, discard).',
    inputSchema: BOARD_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'doctor',
    title: 'Doctor',
    description: 'Check engines, models, gateways, versions.',
    inputSchema: DOCTOR_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'stats',
    title: 'Stats',
    description: 'Query run stats and failures.',
    inputSchema: STATS_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const MUTATING_BOARD_ACTIONS = new Set(['stop', 'merge', 'discard', 'post']);

function rejectUnknownKeys(args: Record<string, unknown>, allowed: Record<string, unknown>): Record<string, unknown> | null {
  const unknownKey = Object.keys(args).find((key) => !Object.hasOwn(allowed, key));
  if (!unknownKey) return null;
  return {
    success: false,
    status: 'error',
    error_code: 'invalid_arguments',
    retryable: true,
    error: `Invalid arguments: unknown parameter "${unknownKey}".`,
    recovery_hint: 'Remove unknown parameters and retry (see tool inputSchema).',
  };
}

function checkStaleMcp(bootVersion: string): Record<string, unknown> | null {
  const diskVersion = readPackageVersion();
  if (diskVersion && diskVersion !== bootVersion) {
    return {
      success: false,
      status: 'error',
      error_code: 'stale_mcp',
      retryable: false,
      error: `Running MCP v${bootVersion} differs from installed v${diskVersion}.`,
      recovery_hint: 'Wait for active runs to finish, then reload the Agy Hub MCP connection before starting new tasks. Stop and report this blocker to the user; do not fall back to local edits without explicit user approval.',
    };
  }
  return null;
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

  server.registerTool(MCP_TOOL_DEFINITIONS[0], async (args) => {
    const unknown = rejectUnknownKeys(args, DISPATCH_SCHEMA.properties);
    if (unknown) return unknown;
    if (Array.isArray(args.tasks)) {
      for (const item of args.tasks) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const itemUnknown = rejectUnknownKeys(item as Record<string, unknown>, TASK_ITEM_PROPERTIES);
          if (itemUnknown) return itemUnknown;
        }
      }
    }
    const cd = typeof args.cd === 'string' ? args.cd.trim() : '';
    const hasPrompt = typeof args.prompt === 'string' && args.prompt.trim().length > 0;
    const hasTasks = Array.isArray(args.tasks) && args.tasks.length > 0;
    if (!cd || (!hasPrompt && !hasTasks)) {
      return {
        success: false, status: 'error', error_code: 'invalid_arguments', retryable: true,
        error: 'Invalid arguments: "cd" and either "prompt" or non-empty "tasks" are required.',
        recovery_hint: 'Pass valid "cd" and either "prompt" or "tasks" and retry.',
      };
    }
    return checkStaleMcp(bootVersion) ?? await handleDispatch(args);
  });

  server.registerTool(MCP_TOOL_DEFINITIONS[1], async (args) => {
    const unknown = rejectUnknownKeys(args, SEND_SCHEMA.properties);
    if (unknown) return unknown;
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!name || !message) {
      return {
        success: false, status: 'error', error_code: 'invalid_arguments', retryable: true,
        error: 'Invalid arguments: "name" and non-empty "message" are required.',
      };
    }
    return checkStaleMcp(bootVersion) ?? await handleSend(args);
  });

  server.registerTool(MCP_TOOL_DEFINITIONS[2], async (args) => {
    const unknown = rejectUnknownKeys(args, BOARD_SCHEMA.properties);
    if (unknown) return unknown;
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (MUTATING_BOARD_ACTIONS.has(action)) {
      const stale = checkStaleMcp(bootVersion);
      if (stale) return stale;
    }
    return await handleBoard(args);
  });

  server.registerTool(MCP_TOOL_DEFINITIONS[3], async (args) => {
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
  });

  server.registerTool(MCP_TOOL_DEFINITIONS[4], async (args) => {
    const dataDir = resolveDataDir();
    return computeStats(dataDir, {
      limit: args.limit,
      source: args.source,
      backend: args.backend,
      gateway: args.gateway,
    }) as unknown as Record<string, unknown>;
  });

  return server;
}

export async function main(): Promise<void> {
  const server = createAgyHubMcpServer();
  await server.listen();
}
