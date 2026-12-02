import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctor } from '../core/doctor.js';
import { computeStats } from '../core/history.js';
import { migrateFromLegacyAgyCodex } from '../core/migration.js';
import { resolveDataDir, resolvePluginRoot } from '../core/paths.js';
import {
  executeRun,
  startRunBackground,
  waitForRun,
  type ExecuteRequest,
} from '../core/runner.js';
import type { ReasoningEffort, ResponseMode, SandboxMode } from '../core/types.js';
import { StdioMcpServer } from './protocol.js';

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(resolvePluginRoot(), 'plugin.json'), 'utf8')) as { version?: string };
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

const DELEGATE_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    PROMPT: { type: 'string', description: 'Concise pointer-style task prompt with file paths, contracts, and checks.' },
    cd: { type: 'string', description: 'Absolute path to target workspace or git worktree.' },
    backend: { type: 'string', enum: ['', 'auto', 'codex', 'dsh'], description: 'Engine override: auto | dsh | codex.' },
    gateway: { type: 'string', description: 'Optional gateway ID from gateways.json.' },
    responsibility_id: { type: 'string', description: 'Optional responsibility rule ID to inherit backend/gateway/sandbox/effort.' },
    sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Sandbox permission.' },
    SESSION_ID: { type: 'string', description: 'Optional previous SESSION_ID to resume and reuse context cache.' },
    model: { type: 'string', description: 'Optional model slug override.' },
    reasoning_effort: {
      type: 'string',
      enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      description: 'Optional reasoning effort.',
    },
    response_mode: {
      type: 'string',
      enum: ['summary', 'full'],
      description: 'Return mode: summary (<=1500 chars default) or full.',
    },
    timeout_seconds: { type: 'number', description: 'Optional execution timeout in seconds.' },
    source: { type: 'string', description: 'Origin tag: delegate | dsh | codex | teamwork.' },
    conversation_id: { type: 'string', description: 'Antigravity conversation ID for dashboard grouping.' },
    title: { type: 'string', description: 'Short task title (<=40 chars).' },
    skip_git_repo_check: { type: 'boolean', description: 'Allow running outside git repos (default true).' },
    return_all_messages: { type: 'boolean', description: 'Include full intermediate message array.' },
    yolo: { type: 'boolean', description: 'Bypass sandbox approvals (isolated envs only).' },
    image: { type: 'array', items: { type: 'string' }, description: 'Optional image paths.' },
  },
  required: ['PROMPT', 'cd'],
};

function toExecuteRequest(args: Record<string, unknown>): ExecuteRequest {
  return {
    prompt: String(args.PROMPT ?? ''),
    cd: String(args.cd ?? ''),
    backend: typeof args.backend === 'string' ? args.backend : undefined,
    gateway: typeof args.gateway === 'string' ? args.gateway : undefined,
    responsibility_id: typeof args.responsibility_id === 'string' ? args.responsibility_id : undefined,
    sandbox: typeof args.sandbox === 'string' ? (args.sandbox as SandboxMode) : null,
    session_id: typeof args.SESSION_ID === 'string' ? args.SESSION_ID : '',
    skip_git_repo_check: args.skip_git_repo_check === undefined ? true : Boolean(args.skip_git_repo_check),
    return_all_messages: Boolean(args.return_all_messages),
    response_mode: args.response_mode === 'full' ? 'full' : ('summary' as ResponseMode),
    image: Array.isArray(args.image) ? args.image.map(String) : [],
    model: typeof args.model === 'string' ? args.model : '',
    reasoning_effort: typeof args.reasoning_effort === 'string' ? (args.reasoning_effort as ReasoningEffort) : null,
    timeout_seconds: typeof args.timeout_seconds === 'number' ? args.timeout_seconds : null,
    yolo: Boolean(args.yolo),
    source: typeof args.source === 'string' ? args.source : 'delegate',
    conversation_id: typeof args.conversation_id === 'string' ? args.conversation_id : '',
    title: typeof args.title === 'string' ? args.title : '',
  };
}

export function createAgyHubMcpServer(options?: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream }): StdioMcpServer {
  const server = new StdioMcpServer({
    name: 'agy-hub',
    version: readPackageVersion(),
    stdin: options?.stdin,
    stdout: options?.stdout,
  });

  server.registerTool(
    {
      name: 'delegate',
      description: 'Run a subagent task on Codex or Minimal DSH with gateway isolation and git changed_files reporting.',
      inputSchema: DELEGATE_INPUT_SCHEMA,
    },
    async (args) => (await executeRun(toExecuteRequest(args))) as unknown as Record<string, unknown>,
  );

  server.registerTool(
    {
      name: 'delegate_start',
      description: 'Start a background subagent run immediately and return run_id (prefer `cli.mjs wait <run_id>` or `delegate_wait`).',
      inputSchema: DELEGATE_INPUT_SCHEMA,
    },
    async (args) => (await startRunBackground(toExecuteRequest(args))) as unknown as Record<string, unknown>,
  );

  server.registerTool(
    {
      name: 'delegate_wait',
      description: 'Fallback waiter for an async run_id; returns final result or a 1-line progress summary.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: { type: 'string', description: 'Run ID from delegate_start.' },
          wait_seconds: { type: 'number', description: 'Max wait seconds (default 120).' },
          response_mode: { type: 'string', enum: ['summary', 'full'] },
        },
        required: ['run_id'],
      },
    },
    async (args) => {
      const runId = String(args.run_id ?? '');
      const waitSeconds = typeof args.wait_seconds === 'number' ? args.wait_seconds : 120;
      const responseMode = args.response_mode === 'full' ? 'full' : 'summary';
      return (await waitForRun(runId, waitSeconds, { responseMode })) as unknown as Record<string, unknown>;
    },
  );

  server.registerTool(
    {
      name: 'delegate_doctor',
      description: 'Run <2s diagnostics across Codex + Minimal DSH, upstream updates, gateways, responsibilities, and hooks.',
      inputSchema: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: 'Force refresh upstream version check.' },
        },
      },
    },
    async (args) => (await runDoctor({ forceRefresh: Boolean(args.refresh) })) as unknown as Record<string, unknown>,
  );

  server.registerTool(
    {
      name: 'delegate_stats',
      description: 'Inspect invocation audit stats by source, backend, gateway, and responsibility.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max recent runs (default 20).' },
          source: { type: 'string', description: 'Filter by source.' },
          backend: { type: 'string', description: 'Filter by backend (codex | dsh).' },
          gateway: { type: 'string', description: 'Filter by gateway_id.' },
        },
      },
    },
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
  try {
    migrateFromLegacyAgyCodex();
  } catch (err) {
    process.stderr.write(`[agy-hub] migration warning: ${(err as Error).message}\n`);
  }
  const server = createAgyHubMcpServer();
  await server.listen();
}
