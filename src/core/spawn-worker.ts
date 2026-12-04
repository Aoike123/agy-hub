import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const launcherPath = fileURLToPath(import.meta.url);

// libuv's Windows job allows silent breakaway. A detached relay skips assignment
// to the caller's kill-on-close job and survives its exit. DETACHED_PROCESS
// leaves that relay without a console (Win32 ignores CREATE_NO_WINDOW here).
// Keep the relay alive for its worker. With pipe/ignore stdio and no detach
// flag, libuv's uv_spawn sets CREATE_NO_WINDOW for the worker. Its console
// is invisible and ordinary console children can inherit it. The backend and
// Git spawn paths also request CREATE_NO_WINDOW for their own direct children.
if (process.argv[1] === launcherPath) {
  const worker = spawn(process.execPath, process.argv.slice(2), {
    detached: false,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  // A failed worker may close its input early. Drain the upstream pipe and
  // report the worker's exit status to the caller's pending-run finalizer.
  worker.stdin.on('error', () => process.stdin.resume());
  worker.once('error', () => { process.exitCode = 1; });
  worker.once('close', code => { process.exitCode = code ?? 1; });
  process.stdin.pipe(worker.stdin);
}

export function spawnDetachedWorker(
  nodeBin: string,
  cliPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
) {
  const args = platform === 'win32'
    ? [launcherPath, cliPath, 'worker']
    : [cliPath, 'worker'];
  return spawnImpl(nodeBin, args, {
    cwd, env, detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
}
