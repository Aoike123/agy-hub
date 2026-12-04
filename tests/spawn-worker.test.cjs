const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');

for (const platform of ['win32', 'linux']) {
  test(`${platform} worker launch options`, async () => {
    const { spawnDetachedWorker } = await import('../dist/core/spawn-worker.js');
    const node = platform === 'win32' ? 'C:\\Program Files\\node.exe' : '/usr/bin/node';
    const cli = 'plugin with spaces/dist/cli.mjs';
    const env = { AGY_HUB_DATA_DIR: 'data' };
    const calls = [];
    const spawn = (...args) => { calls.push(args); return 'child'; };
    assert.equal(spawnDetachedWorker(node, cli, 'plugin', env, platform, spawn), 'child');
    const [[command, args, options]] = calls;
    assert.equal(command, node);
    assert.deepEqual(options, {
      cwd: 'plugin', env, detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    if (platform === 'linux') {
      assert.deepEqual(args, [cli, 'worker']);
      return;
    }

    assert.deepEqual(args, [require.resolve('../dist/core/spawn-worker.js'), cli, 'worker']);
  });
}

test('the worker consumes its payload and runs after the launching host exits', async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'agy worker '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const cli = path.join(dir, 'cli.mjs');
  fs.writeFileSync(cli, `
    import { execFileSync } from 'node:child_process';
    import { existsSync, renameSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const deadline = Date.now() + 15000;
    while (!existsSync('host-exited') && Date.now() < deadline) await delay(25);
    if (existsSync('host-exited') && process.argv[2] === 'worker') {
      if (process.platform === 'win32') {
        const output = execFileSync(process.execPath, ['backend.cjs', process.ppid, process.pid], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
        writeFileSync('visibility', output);
      }
      writeFileSync('received.tmp', Buffer.concat(chunks));
      renameSync('received.tmp', 'received');
    }
  `);
  // Include several pipe buffers of UTF-8, and release the worker only after
  // execFileSync has reaped the original host and Windows has closed its job.
  const payload = JSON.stringify({ prompt: '检查窗口'.repeat(20000) });
  const helper = pathToFileURL(require.resolve('../dist/core/spawn-worker.js')).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    const { spawnDetachedWorker } = await import(process.argv[1]);
    const child = spawnDetachedWorker(process.execPath, process.argv[2], process.cwd(), process.env);
    child.stdin.end(readFileSync(0), () => child.unref());
  `, helper, cli], { cwd: dir, input: payload, windowsHide: true, timeout: 10000 });
  if (process.platform === 'win32') {
    // Model DSH invoking a shell with default window flags. The shell checks
    // its own console and each live ancestor, including the detached relay.
    fs.writeFileSync(path.join(dir, 'backend.cjs'), `
      const { execFileSync } = require('node:child_process');
      const command = require('node:fs').readFileSync('probe.txt', 'utf8');
      process.stdout.write(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        env: { ...process.env, PROBE_PIDS: [...process.argv.slice(2), process.pid].join(',') },
      }));
    `);
    const probe = `
      $ErrorActionPreference = 'Stop'
      Add-Type -Name ConsoleProbe -Namespace Win32 -MemberDefinition @'
[DllImport("kernel32", SetLastError=true)] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32")] public static extern bool FreeConsole();
[DllImport("kernel32")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32")] public static extern bool IsWindowVisible(IntPtr window);
'@
      [Win32.ConsoleProbe]::IsWindowVisible([Win32.ConsoleProbe]::GetConsoleWindow())
      [void][Win32.ConsoleProbe]::FreeConsole()
      foreach ($target in $env:PROBE_PIDS.Split(',')) {
        if ([Win32.ConsoleProbe]::AttachConsole($target)) {
          [Win32.ConsoleProbe]::IsWindowVisible([Win32.ConsoleProbe]::GetConsoleWindow())
          [void][Win32.ConsoleProbe]::FreeConsole()
        } else {
          [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'probe.txt'), probe);
  }
  fs.writeFileSync(path.join(dir, 'host-exited'), '');
  const received = path.join(dir, 'received');
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(received) && Date.now() < deadline) await delay(25);
  assert.equal(fs.readFileSync(received, 'utf8'), payload);
  if (process.platform === 'win32') {
    const result = fs.readFileSync(path.join(dir, 'visibility'), 'utf8');
    // Shell, relay (ERROR_INVALID_HANDLE = no console), worker, backend.
    assert.deepEqual(result.trim().split(/\s+/), ['False', '6', 'False', 'False']);
  }
});
