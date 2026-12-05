import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface SubprocessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutBuf: Buffer;
  stderrBuf: Buffer;
  timedOut: boolean;
  errorCode: string;
}

export interface SubprocessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  stdinText?: string;
}

export function decodeProcessOutput(buf: Buffer | string | null | undefined): string {
  if (buf === null || buf === undefined) return '';
  if (typeof buf === 'string') return buf.replace(/^\uFEFF/, '').replace(/\0/g, '');
  if (!buf.length) return '';

  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '').replace(/\0/g, '');
  }

  if (buf.includes(0)) {
    const evenLen = buf.length % 2 === 1 ? buf.length - 1 : buf.length;
    const decoded = buf.subarray(0, evenLen).toString('utf16le').replace(/^\uFEFF/, '').replace(/\0/g, '');
    if (decoded.trim()) return decoded;
    return buf.toString('utf8').replace(/\0/g, '');
  }

  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      if (result.error || result.status !== 0) process.kill(pid, 'SIGKILL');
    } catch {
      // The process may already have exited.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

// A descendant can inherit stdout/stderr after the process we launched exits.
// Give buffered writes time to drain, then send EOF so readline emits its final line.
export function drainAfterExit(child: ChildProcess, onExit: () => void): void {
  let drainTimer: NodeJS.Timeout | undefined;
  child.once('exit', () => {
    onExit();
    drainTimer = setTimeout(() => {
      for (const output of [child.stdout, child.stderr]) {
        if (output && !output.destroyed) {
          output.push(null);
          output.destroy();
        }
      }
    }, 500);
    drainTimer.unref();
  });
  child.once('close', () => clearTimeout(drainTimer));
}

function quoteBatchArgument(arg: string): string {
  if (arg && !/[\s",;=()%!^&<>|]/.test(arg)) return arg;
  // Paired quotes keep cmd metacharacters inside the argument. Double adjacent
  // backslashes for batch shims that forward their arguments to a native program.
  const quoted = arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1');
  // cmd expands %variables% even inside quotes, but does not expand the result again.
  return '"' + quoted.replaceAll('%', '%AGY_HUB_LITERAL_PERCENT%') + '"';
}

export function runSubprocess(
  command: string,
  args: string[],
  options: SubprocessOptions = {},
): Promise<SubprocessResult> {
  return new Promise((resolvePromise) => {
    const timeoutMs = Math.max(100, options.timeoutMs ?? 5000);
    const maxBytes = options.maxStdoutBytes ?? 8 * 1024 * 1024;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;
    let errorCode = '';
    let settled = false;

    const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    const spawnCmd = isBatch ? (options.env?.ComSpec || process.env.ComSpec || 'cmd.exe') : command;
    const spawnArgs = isBatch
      ? ['/d', '/v:off', '/s', '/c', '"' + [command, ...args].map(quoteBatchArgument).join(' ') + '"']
      : args;
    const env = options.env ?? process.env;

    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd: options.cwd,
        env: isBatch ? { ...env, AGY_HUB_LITERAL_PERCENT: '%' } : env,
        windowsHide: true,
        windowsVerbatimArguments: isBatch,
        detached: process.platform !== 'win32',
        stdio: [options.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code || 'SPAWN_ERROR';
      resolvePromise({
        exitCode: null,
        stdout: '',
        stderr: (err as Error).message,
        stdoutBuf: Buffer.alloc(0),
        stderrBuf: Buffer.from((err as Error).message, 'utf8'),
        timedOut: false,
        errorCode: code,
      });
      return;
    }

    const finalize = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(stdoutChunks);
      const stderrBuf = Buffer.concat(stderrChunks);
      resolvePromise({
        exitCode,
        stdout: decodeProcessOutput(stdoutBuf),
        stderr: decodeProcessOutput(stderrBuf),
        stdoutBuf,
        stderrBuf,
        timedOut,
        errorCode,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      setTimeout(() => finalize(null), 150).unref();
    }, timeoutMs);
    drainAfterExit(child, () => clearTimeout(timer));

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen < maxBytes) {
        const take = chunk.subarray(0, Math.max(0, maxBytes - stdoutLen));
        stdoutChunks.push(take);
        stdoutLen += take.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen < maxBytes) {
        const take = chunk.subarray(0, Math.max(0, maxBytes - stderrLen));
        stderrChunks.push(take);
        stderrLen += take.length;
      }
    });

    child.once('error', (err) => {
      errorCode = (err as NodeJS.ErrnoException)?.code || 'SPAWN_ERROR';
      finalize(null);
    });

    child.once('close', (code) => {
      finalize(code);
    });

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // ignore broken pipe on fast-failing child
      });
      child.stdin.end(options.stdinText, 'utf8');
    }
  });
}

export function isExecutableFile(candidate: string): boolean {
  try {
    return Boolean(candidate) && existsSync(candidate);
  } catch {
    return false;
  }
}
