import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctor } from './core/doctor.js';
import { migrateFromLegacyAgyCodex } from './core/migration.js';
import { getPendingDirPath, resolveDataDir, resolvePluginRoot } from './core/paths.js';
import { executeRun, waitForRun } from './core/runner.js';
import { checkAllRuntimesStatus } from './core/runtime-updater.js';
import { installOrUpgradeBackend, removeManagedBackend } from './core/runtimes.js';
import { ALLOWED_REASONING_EFFORTS, ALLOWED_SANDBOXES } from './core/config.js';
import { BACKEND_IDS, type BackendId, type ReasoningEffort, type SandboxMode } from './core/types.js';

function readStdinUtf8(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer | string) => {
      chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c);
    });
    process.stdin.once('error', rejectPromise);
    process.stdin.once('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
  });
}

function parseArgs(argv: string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

async function cmdWait(rest: string[]): Promise<number> {
  const { flags, positionals } = parseArgs(rest);
  const runId = positionals[0];
  if (!runId) {
    process.stderr.write('Usage: agyhub wait <run_id> [--timeout 1800] [--poll-ms 250] [--full]\n');
    return 1;
  }
  const timeoutSec = Number(flags.timeout ?? 1800);
  const pollMs = Number(flags['poll-ms'] ?? 250);
  const responseMode = flags.full ? 'full' : 'summary';
  const result = await waitForRun(runId, Number.isFinite(timeoutSec) ? timeoutSec : 1800, {
    responseMode,
    pollIntervalMs: Number.isFinite(pollMs) ? pollMs : 250,
  });
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status === 'running') return 124;
  return result.success ? 0 : 1;
}

async function cmdWorker(): Promise<number> {
  const raw = await readStdinUtf8();
  const request = JSON.parse(raw) as Record<string, unknown>;
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Expected JSON object on stdin');
  }
  for (const key of ['run_id', 'prompt', 'cd']) {
    if (typeof request[key] !== 'string' || !String(request[key]).trim()) {
      throw new Error(`Expected non-empty string for ${key}`);
    }
  }
  const effort = typeof request.reasoning_effort === 'string' && request.reasoning_effort.trim()
    ? request.reasoning_effort.trim().toLowerCase()
    : undefined;
  const sandbox = typeof request.sandbox === 'string' && request.sandbox.trim()
    ? request.sandbox.trim()
    : undefined;
  if (effort && !ALLOWED_REASONING_EFFORTS.has(effort)) throw new Error('Invalid reasoning_effort');
  if (sandbox && !ALLOWED_SANDBOXES.has(sandbox)) throw new Error('Invalid sandbox');

  const dataDir = resolveDataDir();
  const result = await executeRun({
    run_id: String(request.run_id),
    prompt: String(request.prompt),
    cd: String(request.cd),
    backend: typeof request.backend === 'string' ? request.backend : undefined,
    gateway: typeof request.gateway_id === 'string' ? request.gateway_id : undefined,
    responsibility_id: typeof request.responsibility_id === 'string' ? request.responsibility_id : undefined,
    session_id: typeof request.session_id === 'string' ? request.session_id : '',
    model: typeof request.model === 'string' ? request.model : '',
    reasoning_effort: (effort as ReasoningEffort) || null,
    sandbox: (sandbox as SandboxMode) || null,
    source: typeof request.source === 'string' && request.source ? request.source : 'direct',
    conversation_id: typeof request.conversation_id === 'string' ? request.conversation_id : '',
    title: typeof request.title === 'string' ? request.title : '',
    response_mode: 'full',
  }, { dataDir });

  rmSync(join(getPendingDirPath(dataDir), `${result.run_id}.json`), { force: true });
  return result.success ? 0 : 1;
}

async function cmdRuntime(rest: string[]): Promise<number> {
  const { flags, positionals } = parseArgs(rest);
  const sub = positionals[0] || 'list';
  const target = positionals[1] as BackendId | 'all' | undefined;
  const dataDir = resolveDataDir();
  const pluginRoot = resolvePluginRoot();

  if (sub === 'list' || sub === 'check') {
    const status = await checkAllRuntimesStatus({
      dataDir,
      pluginRoot,
      force: sub === 'check' || Boolean(flags.refresh),
    });
    process.stdout.write(JSON.stringify(status, null, 2) + '\n');
    return 0;
  }

  if (sub === 'install' || sub === 'upgrade') {
    const targets: BackendId[] = !target || target === 'all'
      ? [...BACKEND_IDS]
      : [target];
    for (const b of targets) {
      if (!BACKEND_IDS.includes(b)) {
        process.stderr.write(`Unknown backend: ${b}\n`);
        return 1;
      }
    }
    const results = [];
    for (const b of targets) {
      const res = await installOrUpgradeBackend(b, {
        dataDir,
        pluginRoot,
        onProgress: (p) => {
          if (!flags.json) {
            process.stderr.write(`[${b}] ${p.stage}: ${p.message}\n`);
          }
        },
      });
      results.push(res);
      if (!res.ok) {
        process.stdout.write(JSON.stringify({ ok: false, results }, null, 2) + '\n');
        return 1;
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, results }, null, 2) + '\n');
    return 0;
  }

  if (sub === 'upgrade-all') {
    return cmdRuntime(['upgrade', 'all', ...rest.slice(1)]);
  }

  if (sub === 'remove') {
    if (!target || !BACKEND_IDS.includes(target as BackendId)) {
      process.stderr.write('Usage: agyhub runtime remove <codex|dsh>\n');
      return 1;
    }
    const removed = removeManagedBackend(target as BackendId, { dataDir });
    process.stdout.write(JSON.stringify({ ok: true, backend: target, removed }) + '\n');
    return 0;
  }

  process.stderr.write(`Unknown runtime subcommand: ${sub}\n`);
  return 1;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === 'wait') {
    return cmdWait(rest);
  }
  if (cmd === 'worker') {
    return cmdWorker();
  }
  if (cmd === 'migrate') {
    const report = migrateFromLegacyAgyCodex();
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return 0;
  }
  if (cmd === 'runtime') {
    return cmdRuntime(rest);
  }
  if (cmd === 'doctor') {
    const { flags } = parseArgs(rest);
    const report = await runDoctor({ forceRefresh: Boolean(flags.refresh) });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return report.ok ? 0 : 1;
  }
  if (cmd === '--version' || cmd === '-v') {
    try {
      const pkg = JSON.parse(readFileSync(join(resolvePluginRoot(), 'plugin.json'), 'utf8')) as { version?: string };
      process.stdout.write((pkg.version || '1.0.0') + '\n');
    } catch {
      process.stdout.write('1.0.0\n');
    }
    return 0;
  }

  process.stderr.write('Usage: cli.mjs <wait|worker|migrate|runtime|doctor|--version>\n');
  return 1;
}
