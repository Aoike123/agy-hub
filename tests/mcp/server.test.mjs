import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

function writeFakeDshShim(binDir) {
  const scriptJs = join(binDir, 'fake-dsh.mjs');
  writeFileSync(
    scriptJs,
    `
    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('1.2.3');
      process.exit(0);
    }
    const secret = 'sk-leak-check-9999';
    const longBody = 'RESULT:' + 'x'.repeat(2400) + ' ' + secret;
    console.log(JSON.stringify({ type: 'session.started', session_id: 'dsh-sess-1' }));
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'message', role: 'assistant', text: longBody, is_final: true }));
      console.log(JSON.stringify({ type: 'usage', input_tokens: 12, output_tokens: 34 }));
    }, 120);
    `,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmd = join(binDir, 'dsh.cmd');
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(binDir, 'dsh');
  writeFileSync(sh, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, 'utf8');
  chmodSync(sh, 0o755);
  return sh;
}

class RpcClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          res(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`RPC timeout for ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolveReq(msg);
        },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
}

test('MCP server exposes 5 tools, truncates summaries, redacts secrets, and cli wait wakes on finish', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFakeDshShim(binDir);

  const env = {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    PATH: `${binDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`,
  };
  const proc = spawn(process.execPath, [join(REPO_ROOT, 'dist', 'mcp', 'server.mjs')], {
    cwd: REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => { try { proc.kill(); } catch {} });

  const rpc = new RpcClient(proc);
  const init = await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(init.result.serverInfo.name, 'agy-hub');

  const listed = await rpc.request('tools/list', {});
  const names = listed.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['delegate', 'delegate_doctor', 'delegate_start', 'delegate_stats', 'delegate_wait']);

  // Seed secret-bearing gateway directly
  const { saveGatewayProfile } = await import('../../dist/core/gateways.js');
  saveGatewayProfile(dataDir, {
    id: 'test-dsh',
    name: 'Test DSH',
    protocol: 'openai-completions',
    base_url: 'https://api.example.com/v1',
    auth_type: 'secret',
    secret_ref: 'test-dsh',
    default_model: 'deepseek-chat',
    models: ['deepseek-chat'],
    preferred_backend: 'dsh',
    enabled: true,
    api_key: 'sk-leak-check-9999',
    set_default: true,
  });

  const syncCall = await rpc.request('tools/call', {
    name: 'delegate',
    arguments: { prompt: 'Run test', cd: root, backend: 'dsh', gateway: 'test-dsh', response_mode: 'summary' },
  });
  const syncBody = JSON.parse(syncCall.result.content[0].text);
  assert.equal(syncBody.success, true, syncBody.error || JSON.stringify(syncBody));
  assert.equal(syncBody.backend, 'dsh');
  assert.equal(syncBody.truncated, true);
  assert.ok(syncBody.agent_messages.includes('[truncated'));
  assert.equal(syncBody.agent_messages.includes('sk-leak-check-9999'), false, 'Secrets must be redacted');

  // Async start + zero-poll cli.mjs wait
  const asyncStart = await rpc.request('tools/call', {
    name: 'delegate_start',
    arguments: { prompt: 'Async run', cd: root, backend: 'dsh', gateway: 'test-dsh' },
  });
  const startBody = JSON.parse(asyncStart.result.content[0].text);
  assert.equal(startBody.success, true);
  assert.ok(startBody.run_id);

  const waitRes = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'dist', 'cli.mjs'), 'wait', startBody.run_id, '--timeout', '15'],
    { cwd: REPO_ROOT, env, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(waitRes.status, 0);
  const waitPayload = JSON.parse(waitRes.stdout);
  assert.equal(waitPayload.status, 'completed');
  assert.equal(waitPayload.run_id, startBody.run_id);
});
