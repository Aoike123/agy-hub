import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALLOWED_REASONING_EFFORTS, ALLOWED_SANDBOXES } from '../../../dist/core/config.js';
import { atomicWriteText } from '../../../dist/core/fs-atomic.js';
import { listUnifiedDshModels, parseDshPoolId, toDshPoolGatewayId } from '../../../dist/core/dsh-pools.js';
import { makeRunId, readHistoryRuns, readHistorySnapshot, readPendingRun, readRunEvents } from '../../../dist/core/history.js';
import { validateAttachmentImagePaths } from '../../../dist/core/media.js';
import { assertSafeRunId } from '../../../dist/core/paths.js';
import { cancelRun, prepareRunSetup } from '../../../dist/core/runner.js';
import { resolveModernNodeAndNpm } from '../../../dist/core/runtimes.js';
import { spawnDetachedWorker } from '../../../dist/core/spawn-worker.js';
import type { DirectRequest as CoreDirectRequest, HistoryRecord, ReasoningEffort, SandboxMode } from '../../../dist/core/types.js';

export { cancelRun, readPendingRun };

export function readRunsWithPending(dataDir: string): HistoryRecord[] {
  return readRunsSnapshot(dataDir).runs;
}

export function readRunsSnapshot(dataDir: string) {
  const dir = join(dataDir, 'pending');
  const pending = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => readPendingRun(dataDir, name.slice(0, -5)))
    : [];
  const snapshot = readHistorySnapshot(dataDir);
  if (!pending.length) return snapshot;
  const runs = snapshot.runs;
  const recorded = new Set(runs.map((run) => run.run_id));
  for (const run of pending) {
    if (run && !recorded.has(run.run_id)) runs.push(run);
  }
  return snapshot;
}

type DirectRequest = CoreDirectRequest & { browser_session_id?: string; browser_source_run_id?: string };
export type DirectLauncher = (request: DirectRequest, pluginRoot: string, dataDir: string) => Promise<void>;

const launchDirect: DirectLauncher = async (request, pluginRoot, dataDir) => {
  const cliPath = join(pluginRoot, 'dist', 'cli.mjs');
  const resolvedNode = resolveModernNodeAndNpm(pluginRoot, dataDir);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_PLUGIN_ROOT: pluginRoot,
  };
  if (resolvedNode.isElectron) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }
  const child = spawnDetachedWorker(resolvedNode.nodeBin, cliPath, pluginRoot, childEnv);

  await new Promise<void>((resolvePromise, rejectPromise) => {
    child.once('error', rejectPromise);
    child.stdin.once('error', rejectPromise);
    child.once('spawn', () => {
      child.stdin.end(JSON.stringify(request), 'utf8', (err?: Error | null) => {
        if (err) rejectPromise(err);
        else resolvePromise();
      });
    });
    child.once('exit', (code, signal) => {
      try {
        const pending = readPendingRun(dataDir, request.run_id);
        if (!pending) return;
        const path = join(dataDir, 'pending', request.run_id + '.json');
        if (readHistoryRuns(dataDir).some((r) => r.run_id === request.run_id)) {
          rmSync(path, { force: true });
        } else {
          atomicWriteText(
            path,
            JSON.stringify({
              ...pending,
              status: 'error',
              finished_at: new Date().toISOString(),
              error: `Agy Hub worker exited before recording the run (${code ?? signal}).`,
            }),
          );
        }
      } catch (err) {
        console.error('Failed to finalize Agy Hub worker startup:', err);
      }
    });
  }).finally(() => child.unref());
};

function validateCommonDirectFields(body: Record<string, unknown>) {
  let model = '';
  if (body.model !== undefined && body.model !== null) {
    if (typeof body.model !== 'string') {
      return { ok: false as const, error: 'invalid_model', message: 'Model must be a string.' };
    }
    model = body.model.trim();
    if (model !== '' && !/^[A-Za-z0-9._:/-]{1,128}$/.test(model)) {
      return { ok: false as const, error: 'invalid_model', message: 'Invalid model identifier.' };
    }
  }

  let effort = '';
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== null) {
    if (typeof body.reasoning_effort !== 'string') {
      return { ok: false as const, error: 'invalid_effort', message: 'Reasoning effort must be a string.' };
    }
    effort = body.reasoning_effort.trim().toLowerCase();
    if (effort !== '' && !ALLOWED_REASONING_EFFORTS.has(effort)) {
      return { ok: false as const, error: 'invalid_effort', message: 'Unsupported reasoning_effort.' };
    }
  }

  let sandbox = '';
  if (body.sandbox !== undefined && body.sandbox !== null) {
    if (typeof body.sandbox !== 'string') {
      return { ok: false as const, error: 'invalid_sandbox', message: 'Unsupported sandbox.' };
    }
    sandbox = body.sandbox.trim();
    if (sandbox !== '' && !ALLOWED_SANDBOXES.has(sandbox)) {
      return { ok: false as const, error: 'invalid_sandbox', message: 'Unsupported sandbox.' };
    }
  }

  const backend = typeof body.backend === 'string' ? body.backend.trim().toLowerCase() : '';
  if (backend && backend !== 'auto' && backend !== 'codex' && backend !== 'dsh') {
    return { ok: false as const, error: 'invalid_backend', message: 'Unsupported backend.' };
  }

  const gateway_id = typeof body.gateway_id === 'string' ? body.gateway_id.trim() : '';
  const { browser, approval_policy } = body;
  if (browser !== undefined && typeof browser !== 'boolean') {
    return { ok: false as const, error: 'invalid_browser', message: 'Browser must be a boolean.' };
  }
  if (approval_policy !== undefined && approval_policy !== 'never' && approval_policy !== 'ask') {
    return { ok: false as const, error: 'invalid_approval_policy', message: 'Approval policy must be never or ask.' };
  }

  return { ok: true, model, effort, sandbox, backend, gateway_id, browser, approval_policy } as const;
}

export async function startDirectRun(
  pluginRoot: string,
  dataDir: string,
  body: Record<string, unknown>,
  launcher: DirectLauncher = launchDirect,
) {
  const cd = typeof body.cd === 'string' ? body.cd.trim() : '';
  const images = validateAttachmentImagePaths(dataDir, cd, body.images);
  if (!images.ok) return images;
  const prompt = (typeof body.prompt === 'string' && body.prompt.trim())
    || (images.paths.length ? (body.lang === 'zh' ? '请查看附上的图片。' : 'Please inspect the attached images.') : '');
  if (!prompt) {
    return { ok: false, error: 'missing_prompt', message: 'Prompt cannot be empty.' } as const;
  }
  if (!cd) {
    return { ok: false, error: 'missing_cd', message: 'Workspace directory (cd) is required.' } as const;
  }

  const fields = validateCommonDirectFields(body);
  if (!fields.ok) return fields;

  const request: DirectRequest = {
    run_id: makeRunId(),
    prompt,
    cd,
    browser: fields.browser,
    approval_policy: fields.approval_policy,
    ...(images.paths.length ? { image: images.paths } : {}),
    backend: (fields.backend || 'auto') as DirectRequest['backend'],
    gateway_id: fields.gateway_id,
    responsibility_id: typeof body.responsibility_id === 'string' ? body.responsibility_id.trim() : '',
    session_id: typeof body.session_id === 'string' ? body.session_id.trim() : '',
    sandbox: fields.sandbox,
    source: 'direct',
    model: fields.model,
    reasoning_effort: fields.effort,
    conversation_id: typeof body.conversation_id === 'string' ? body.conversation_id.trim() : '',
    title: typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '',
  };

  return dispatchDirectRun(request, pluginRoot, dataDir, launcher);
}

async function dispatchDirectRun(request: DirectRequest, pluginRoot: string, dataDir: string, launcher: DirectLauncher) {
  const { run_id, prompt } = request;
  let setup: ReturnType<typeof prepareRunSetup> | undefined;
  try {
    setup = prepareRunSetup({
      ...request,
      gateway: request.gateway_id,
      dsh_session_mode: request.dsh_session_mode || null,
      sandbox: request.sandbox as SandboxMode || null,
      reasoning_effort: request.reasoning_effort as ReasoningEffort || null,
    }, { pluginRoot, dataDir });
  } catch {
    // The worker records setup failures in history under the returned run ID.
  }
  const pending: HistoryRecord = {
    schema_version: 2,
    event: 'pending',
    status: 'running',
    timestamp: new Date().toISOString(),
    finished_at: '',
    duration_ms: 0,
    run_id,
    cd: request.cd,
    conversation_id: request.conversation_id,
    source: request.source,
    backend: setup?.backend || (request.backend === 'dsh' ? 'dsh' : 'codex'),
    gateway_id: setup?.dshPool
      ? toDshPoolGatewayId(setup.dshPool.id)
      : (setup?.gateway.id || request.gateway_id || ''),
    protocol: setup?.gateway.protocol || (request.backend === 'dsh' ? 'openai-completions' : 'native-oauth'),
    ...(setup?.effectiveDshSessionMode
      ? { dsh_session_mode: setup.effectiveDshSessionMode }
      : (request.dsh_session_mode ? { dsh_session_mode: request.dsh_session_mode } : {})),
    responsibility_id: request.responsibility_id || undefined,
    title: request.title || prompt.slice(0, 60),
    model: setup?.effectiveModel ?? request.model,
    reasoning_effort: setup?.effectiveEffort ?? request.reasoning_effort,
    sandbox: setup?.reportedSandbox ?? request.sandbox,
    mode: process.platform === 'win32' ? 'windows' : 'posix',
    session_id: request.session_id,
    parent_session_id: request.session_id,
    is_continuation: Boolean(request.session_id),
    prompt_preview: prompt.slice(0, 240),
    events_file: 'runs/' + run_id + '.jsonl',
    summary: '',
    error: '',
    changed_files_count: 0,
    changed_files: [],
  };

  const dir = join(dataDir, 'pending');
  const path = join(dir, run_id + '.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(pending), { encoding: 'utf8', flag: 'wx' });
  try {
    if (existsSync(join(dataDir, pending.events_file))) throw new Error('Duplicate run_id: ' + run_id);
    await launcher(request, pluginRoot, dataDir);
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  }

  return { ok: true, started: true, delivered: true, run_id, message_text: prompt } as const;
}

export async function followup(
  pluginRoot: string,
  dataDir: string,
  run: HistoryRecord,
  body: Record<string, unknown>,
  launcher: DirectLauncher = launchDirect,
) {
  const action = body.action;
  if (action !== 'resume' && action !== 'review' && action !== 'retry') {
    return { ok: false, error: 'invalid_action', message: 'Unknown follow-up action.' } as const;
  }
  if (action !== 'retry' && !run.session_id) {
    return { ok: false, error: 'no_session', message: 'Run has no SESSION_ID.' } as const;
  }
  if (!run.cd?.trim()) {
    return { ok: false, error: 'missing_cd', message: 'Run has no workspace directory.' } as const;
  }

  const fields = validateCommonDirectFields(body);
  if (!fields.ok) return fields;

  const zh = body.lang === 'zh';
  const instructions = zh
    ? {
        resume: '请继续上一次子代理任务。',
        review: '请在原会话中审查本次运行的代码变更，报告发现的问题。',
        retry: '请重试上一次子代理任务。',
      }
    : {
        resume: 'Continue the previous subagent task.',
        review: 'Review the code changes from this run in the original session and report any findings.',
        retry: 'Retry the previous subagent task.',
      };

  const note = [body.note, body.prompt].find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  let prompt = instructions[action];
  let rawImages = body.images;
  if (action === 'retry') {
    const original = readRunEvents(dataDir, run.run_id).find(event => event.kind === 'prompt');
    prompt = original?.text || run.prompt_preview || prompt;
    if (rawImages === undefined || (Array.isArray(rawImages) && !rawImages.length)) {
      rawImages = original?.images?.map(image => image.path);
    }
  }
  const images = validateAttachmentImagePaths(dataDir, run.cd, rawImages);
  if (!images.ok) return images;
  if (note) prompt = action === 'resume' ? note : prompt + '\n\n' + note;

  const effectiveBackend = (fields.backend || run.backend || 'auto') as DirectRequest['backend'];
  const effectiveGateway = fields.gateway_id
    || (run.dsh_pool_id ? toDshPoolGatewayId(run.dsh_pool_id) : (run.gateway_id || ''));
  const effectivePoolId = parseDshPoolId(effectiveGateway);
  const effectivePool = effectivePoolId
    ? listUnifiedDshModels(dataDir).find(pool => (
      pool.id === effectivePoolId && pool.enabled && pool.members.some(m => m.enabled)
    ))
    : undefined;
  const effectiveModel = fields.model || (effectivePoolId
    ? (effectivePool?.model_alias || effectivePool?.members.find(m => m.enabled)?.model || run.model || '')
    : (run.model || ''));
  const request: DirectRequest = {
    run_id: makeRunId(),
    prompt,
    cd: run.cd,
    browser: fields.browser,
    ...(typeof body.browser_session_id === 'string' && body.browser_session_id.trim()
      ? { browser_session_id: body.browser_session_id.trim(), browser_source_run_id: run.run_id } : {}),
    approval_policy: fields.approval_policy,
    ...(images.paths.length ? { image: images.paths } : {}),
    backend: effectiveBackend,
    gateway_id: effectiveGateway,
    ...(action !== 'retry' && effectiveBackend === 'dsh' && run.dsh_session_mode
      ? { dsh_session_mode: run.dsh_session_mode }
      : {}),
    responsibility_id: run.responsibility_id || '',
    session_id: action === 'retry' ? '' : run.session_id,
    sandbox: action === 'review' ? 'read-only' : fields.sandbox || run.sandbox || '',
    source: run.source || 'direct',
    model: effectiveModel,
    reasoning_effort: fields.effort || run.reasoning_effort || '',
    conversation_id: run.conversation_id || '',
    title: run.title,
  };

  return dispatchDirectRun(request, pluginRoot, dataDir, launcher);
}
