import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { approvalDirForRun, approvalTimeoutMs, assertApprovalId, isWritableApprovalDir, readApprovalDecision } from '../core/approvals.js';
import { atomicWriteText } from '../core/fs-atomic.js';
import { redactSecrets } from '../core/gateways.js';
import type { ApprovalOutcome, PendingApproval } from '../core/types.js';

export const name = 'agy-hub-approval-bridge';
export const inject = ['sandboxPolicy'];

interface ApprovalRequest {
  agent: { id?: string; session?: { id: string } };
  toolName: string;
  callId?: string;
  arguments?: string | Record<string, unknown>;
  reason?: string;
  displayReason?: string | Record<string, unknown>;
  signal?: AbortSignal;
}

interface CallEvent {
  type: string;
  data?: { callId?: string; subCallId?: string; arguments?: ApprovalRequest['arguments'];
    args?: ApprovalRequest['arguments']; message?: { toolCallId?: string } };
}

interface BridgeContext {
  sandboxPolicy?: { resolve(request: { session?: { id: string } }): {
    mode: string; workspaceRoot: string; additionalWritableRoots?: string[];
  } };
  on(event: 'session/event', listener: (session: { id: string }, event: CallEvent) => void): unknown;
  on(event: 'approval/request', listener: (req: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>): unknown;
}

function approvalReason(req: ApprovalRequest): string | undefined {
  const display = req.displayReason;
  if (typeof display === 'string') return display.trim() || req.reason;
  if (display) {
    for (const field of ['title', 'summary', 'message', 'reason', 'text', 'en']) {
      const value = display[field];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return req.reason;
}

function commandFromArgs(args: ApprovalRequest['arguments']): string | undefined {
  let input: unknown = args;
  if (typeof args === 'string') {
    try { input = JSON.parse(args); }
    catch { input = args; }
  }
  if (typeof input === 'string') return input.trim() ? input : undefined;
  if (!input || typeof input !== 'object') return;
  for (const key of ['command', 'cmd', 'script']) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
}

const shellTools = new Set(['pwsh', 'powershell', 'bash', 'sh', 'cmd', 'exec', 'run_command', 'shell']);

function waitForDecision(dir: string, id: string, expires: number, signal?: AbortSignal): Promise<ApprovalOutcome> {
  return new Promise(resolve => {
    let watcher: FSWatcher | undefined;
    let poll: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;
    const cancel = () => finish('cancelled');
    function finish(outcome: ApprovalOutcome) {
      watcher?.close();
      clearInterval(poll);
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(outcome);
    }
    const check = () => {
      try {
        if (signal?.aborted) return cancel();
        if (Date.now() >= expires) return finish('rejected');
        const outcome = readApprovalDecision(join(dir, id + '.decision.json'));
        if (outcome) finish(outcome);
      } catch {
        finish('unavailable');
      }
    };
    try {
      watcher = watch(dir, (_event, file) => {
        if (!file || file === id + '.decision.json') check();
      });
      watcher.on('error', () => finish('unavailable'));
      poll = setInterval(check, 250);
      timer = setTimeout(() => finish('rejected'), Math.max(0, expires - Date.now()));
      signal?.addEventListener('abort', cancel, { once: true });
      check(); // A decision or abort can arrive before the watcher is installed.
    } catch {
      finish('unavailable');
    }
  });
}

export function installApprovalBridge(ctx: BridgeContext, env: NodeJS.ProcessEnv, writeLine: (line: string) => void): void {
  const configuredDir = env.AGY_HUB_APPROVAL_DIR;
  const runId = env.AGY_HUB_RUN_ID;
  const calls = new Map<string, { command?: string; args: ApprovalRequest['arguments'] }>();
  const key = (session: string, id: string) => JSON.stringify([session, id]);
  ctx.on('session/event', (session, event) => {
    const data = event?.data;
    if (!session?.id || !data) return;
    if (event.type === 'tool/ptc-dispatch-end' || event.type === 'tool/result') {
      const id = data.subCallId ?? data.message?.toolCallId ?? data.callId;
      if (id) calls.delete(key(session.id, id));
    } else if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/call') {
      const ptc = event.type === 'tool/ptc-dispatch-start';
      const id = ptc ? data.subCallId : data.callId;
      const args = ptc ? data.args : data.arguments;
      if (id) calls.set(key(session.id, id), { command: commandFromArgs(args), args });
    }
  });

  ctx.on('approval/request', async (req, next) => {
    let requestFile: string | undefined;
    let decisionFile: string | undefined;
    try {
      if (!configuredDir || !runId) return await next();
      const dataDir = env.AGY_HUB_DATA_DIR || dirname(dirname(configuredDir));
      const dir = approvalDirForRun(dataDir, runId);
      if (!isAbsolute(configuredDir) || dir !== normalize(configuredDir)) return 'unavailable';
      if (req.signal?.aborted) return 'cancelled';
      const id = assertApprovalId(randomUUID());
      const now = Date.now();
      const expires = now + approvalTimeoutMs(env);
      const sessionId = req.agent?.session?.id ?? req.agent?.id;
      if (!sessionId || !req.toolName) return 'unavailable';
      const policy = ctx.sandboxPolicy?.resolve({ session: req.agent.session });
      if (policy?.mode === 'workspace-write' || env.DSH_PERMISSION_MODE === 'workspace-write') {
        const roots = [process.cwd(), tmpdir(), env.TEMP, env.TMP, '/tmp', policy?.workspaceRoot,
          ...(policy?.additionalWritableRoots ?? [])];
        if (isWritableApprovalDir(dir, roots)) return 'unavailable';
      }
      const call = req.callId ? calls.get(key(sessionId, req.callId)) : undefined;
      const executable = commandFromArgs(req.arguments) ?? call?.command;
      if (!executable && shellTools.has(req.toolName.trim().toLowerCase())) return 'unavailable';
      const args = req.arguments ?? call?.args;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const redact = (s?: string) => s && redactSecrets(s, dataDir, [env.AGY_HUB_API_KEY ?? '', env.AGY_HUB_DEEPSEEK_SEARCH_KEY ?? '']);
      const reason = redact(approvalReason(req));
      const command = redact(executable ?? (typeof args === 'string' ? args : JSON.stringify(args)));
      const request: PendingApproval = {
        id, run_id: runId, session_id: sessionId, tool_name: req.toolName, call_id: req.callId,
        reason, command, created_at: new Date(now).toISOString(), expires_at: new Date(expires).toISOString(),
      };
      requestFile = join(dir, id + '.request.json');
      decisionFile = join(dir, id + '.decision.json');
      atomicWriteText(requestFile, JSON.stringify(request) + '\n', 0o600);
      const identity = { approval_id: id, tool: req.toolName };
      writeLine(JSON.stringify({ type: 'approval_requested', ...identity, call_id: req.callId,
        reason, command, expires_at: request.expires_at }) + '\n');
      const outcome = await waitForDecision(dir, id, expires, req.signal);
      writeLine(JSON.stringify({ type: 'approval_decided', ...identity, outcome }) + '\n');
      return outcome;
    } catch {
      return 'unavailable';
    } finally {
      for (const file of [requestFile, decisionFile]) {
        if (file) try { rmSync(file, { force: true }); } catch { /* Runner also cleans up at exit. */ }
      }
    }
  });
}

export function apply(ctx: BridgeContext): void {
  installApprovalBridge(ctx, process.env, line => process.stdout.write(line));
}
