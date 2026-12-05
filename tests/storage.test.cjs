const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('sensitive gateway headers are masked in doctor and round-trip through a masked edit', async t => {
  const { loadGatewaysStore, maskGateway, maskSecretValue, redactSecrets, saveGatewayProfile } = await import('../dist/core/gateways.js');
  const { runDoctor } = await import('../dist/core/doctor.js');
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, env: { AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' } };
  const sensitive = { Authorization: 'Bearer fixture-value', 'Proxy-Authorization': 'proxy-password',
    'X-Api-Key': 'api-password', 'Api-Key': 'provider-password', 'X-Auth-Token': 'auth-password',
    'x-access-token': 'access-password', Cookie: 'sid=fixture-cookie', 'X-Client-Secret': 's3',
    'X-Service-Credential': 'credential-password' };
  const extra_headers = { ...sensitive, 'X-Tenant': 'public-tenant' };
  const expected = Object.fromEntries(Object.entries(sensitive).map(([key, val]) => [key, maskSecretValue(val)]));
  expected['X-Tenant'] = 'public-tenant';
  const input = { id: 'headers', base_url: 'https://headers.invalid', extra_headers };
  const { gateway } = saveGatewayProfile(dataDir, input);
  const stored = () => loadGatewaysStore(dataDir).gateways.find(g => g.id === input.id);
  assert.deepEqual(maskGateway(stored(), {}).extra_headers, expected);
  assert.deepEqual(gateway.extra_headers, expected);
  updateRuntimeConfig({ default_gateway_id: input.id }, options);
  const report = await runDoctor({ ...options, skipAuthProbe: true });
  assert.deepEqual(report.active_gateway.extra_headers, expected);
  assert.equal(redactSecrets(Object.values(extra_headers).join('|'), dataDir), Object.values(expected).join('|'));
  saveGatewayProfile(dataDir, { ...gateway, extra_headers: { ...gateway.extra_headers, Cookie: 'new-cookie' } });
  assert.deepEqual(stored().extra_headers, { ...extra_headers, Cookie: 'new-cookie' });
});

test('gateway key rotation keeps each loaded endpoint paired with its own secret', async t => {
  const { deleteGatewayProfile, loadGatewaysStore, resolveGatewaySecret, saveGatewayProfile } = await import('../dist/core/gateways.js');
  const dataDir = fixture(t);
  saveGatewayProfile(dataDir, { id: 'rotate', base_url: 'https://old.invalid', api_key: 'old-fixture-key' });
  const loaded = () => loadGatewaysStore(dataDir).gateways.find(g => g.id === 'rotate');
  const before = loaded();
  saveGatewayProfile(dataDir, { ...before, base_url: 'https://new.invalid', api_key: 'new-fixture-key' });
  const after = loaded();
  assert.notEqual(before.secret_ref, after.secret_ref);
  assert.match(after.secret_ref, /^gw:rotate:[0-9a-f]+$/);
  assert.deepEqual([before.base_url, resolveGatewaySecret(dataDir, before)], ['https://old.invalid', 'old-fixture-key']);
  assert.deepEqual([after.base_url, resolveGatewaySecret(dataDir, after)], ['https://new.invalid', 'new-fixture-key']);
  const shared = saveGatewayProfile(dataDir, { id: 'peer', base_url: after.base_url, secret_ref: after.secret_ref }).gateway;
  deleteGatewayProfile(dataDir, 'rotate');
  const recreated = saveGatewayProfile(dataDir, { id: 'rotate', base_url: 'https://another.invalid' }).gateway;
  assert.equal(resolveGatewaySecret(dataDir, recreated), '');
  assert.equal(resolveGatewaySecret(dataDir, shared), 'new-fixture-key');
});

test('case-only gateway ID collisions are rejected on save and on Windows home lookup', async t => {
  const { saveGatewayProfile } = await import('../dist/core/gateways.js');
  const { getIsolatedHomeDir } = await import('../dist/core/paths.js');
  const dataDir = fixture(t);
  const profile = { id: 'MyGateway', base_url: 'https://case.invalid' };
  saveGatewayProfile(dataDir, profile);
  assert.throws(() => saveGatewayProfile(dataDir, { ...profile, id: 'mygateway' }), /case|colli/i);
  if (process.platform === 'win32') {
    assert.throws(() => getIsolatedHomeDir(dataDir, 'codex', 'mygateway'), /case|colli/i);
    mkdirSync(getIsolatedHomeDir(dataDir, 'dsh', 'Retired'), { recursive: true });
    assert.throws(() => getIsolatedHomeDir(dataDir, 'dsh', 'retired'), /case|colli/i);
  }
});

test('credentialed gateway probes reject redirects and explain the failure', async t => {
  const { probeGatewayEndpoint } = await import('../dist/core/gateways.js');
  const dataDir = fixture(t);
  for (const protocol of ['openai-responses', 'anthropic-messages']) {
    let request;
    const result = await probeGatewayEndpoint(dataDir, { base_url: 'https://probe.invalid', protocol, api_key: 'probe-key' }, {
      fetchFn: async (_url, init) => {
        request = init;
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      },
    });
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers[protocol === 'openai-responses' ? 'Authorization' : 'x-api-key'],
      protocol === 'openai-responses' ? 'Bearer probe-key' : 'probe-key');
    assert.equal(result.ok, false);
    assert.match(result.error, /redirect/i);
  }
});

test('tar extraction rejects malformed octal sizes and truncated entry data or padding', async t => {
  const { gzipSync } = require('node:zlib');
  const { extractTarGzToDir } = await import('../dist/core/runtimes.js');
  const dataDir = fixture(t);
  for (const [sizeField, available] of [['1x', 512], ['-1', 0], ['2', 1], ['1', 1]]) {
    const tar = Buffer.alloc(512 + available);
    tar.write('entry');
    tar.write(sizeField, 124);
    assert.throws(() => extractTarGzToDir(gzipSync(tar), dataDir), /size|truncat|bounds|padding/i);
    assert.equal(existsSync(join(dataDir, 'entry')), false);
  }
  const padded = Buffer.alloc(1024);
  padded.write('entry');
  padded.write('00000000001', 124);
  padded.write('x', 512);
  extractTarGzToDir(gzipSync(padded), dataDir);
  assert.equal(readFileSync(join(dataDir, 'entry'), 'utf8'), 'x');
});

function writeRuntimeFixture(runtimeDir, version) {
  const pkg = join(runtimeDir, 'node_modules', '@openai', 'codex');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version, bin: 'cli.cjs' }));
  writeFileSync(join(pkg, 'cli.cjs'), '');
}

test('concurrent runtime installs preserve the newer published version when the older one finishes last', async t => {
  const { installOrUpgradeBackend, readManagedPackageVersion } = await import('../dist/core/runtimes.js');
  const dataDir = fixture(t);
  let releaseOlder;
  const holdOlder = new Promise(resolve => { releaseOlder = resolve; });
  const install = (version, verified) => installOrUpgradeBackend('codex', {
    dataDir, pluginRoot: dataDir, registries: ['https://fixture.invalid'],
    runCommand: async (_command, args, { cwd }) => {
      if (args.includes('install')) writeRuntimeFixture(cwd, version);
      else await verified;
      return { exitCode: 0, stdout: version, stderr: '' };
    },
  });
  const older = install('1.9.0', holdOlder);
  const newer = await install('1.10.0');
  releaseOlder();
  const last = await older;
  assert.equal(newer.ok, true, newer.error);
  assert.equal(last.ok, true, last.error);
  assert.equal(readManagedPackageVersion(dataDir, 'codex', '@openai/codex'), '1.10.0');
  assert.equal(last.installed_version, '1.10.0');
  assert.equal(last.packages[0].installed_version, '1.10.0');
});

test('runtime resolution recovers an interrupted swap and removal retires leftover backups', async t => {
  const { resolveBackendBinary, removeManagedBackend, readManagedPackageVersion } = await import('../dist/core/runtimes.js');
  const dataDir = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, env: {} };
  const backup = join(dataDir, 'runtimes', '.old-codex-1700000000000-abcd');
  writeRuntimeFixture(backup, '1.10.0');
  assert.equal(resolveBackendBinary('codex', options).source, 'managed');
  assert.equal(readManagedPackageVersion(dataDir, 'codex', '@openai/codex'), '1.10.0');
  assert.equal(existsSync(backup), false);
  writeRuntimeFixture(backup, '1.9.0');
  assert.equal(removeManagedBackend('codex', options), true);
  assert.equal(resolveBackendBinary('codex', options).found, false);
});

for (const [file, flag, panelValue] of [
  ['config.json', 'copied_config', { default_model: 'panel-model' }],
  ['responsibilities.json', 'created_responsibilities', { preset: 'conservative', rules: [] }],
]) {
  test('migration respects a concurrent panel save holding the lock on ' + file, async t => {
    const { migrateFromLegacyAgyCodex } = await import('../dist/core/migration.js');
    const targetDataDir = fixture(t);
    const legacyDataDir = join(targetDataDir, 'legacy');
    mkdirSync(legacyDataDir);
    writeFileSync(join(legacyDataDir, 'config.json'), JSON.stringify({ default_model: 'legacy' }));
    const target = join(targetDataDir, file);
    const panel = spawn(process.execPath, ['--input-type=module', '-e', `
      import { existsSync, readdirSync } from 'node:fs';
      import { withFileLock, atomicWriteJson } from './dist/core/fs-atomic.js';
      const [target, value] = process.argv.slice(1);
      withFileLock(target, () => {
        process.send('locked');
        const deadline = Date.now() + 5000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(target) && readdirSync(target + '.lock.d').length === 1) {
          if (Date.now() > deadline) throw new Error('Migration never reached the panel file');
          Atomics.wait(wait, 0, 0, 5);
        }
        atomicWriteJson(target, JSON.parse(value));
      });
    `, target, JSON.stringify(panelValue)], { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    t.after(() => panel.kill());
    const exited = once(panel, 'exit');
    await Promise.race([once(panel, 'message'), exited.then(() => { throw new Error('Panel exited before locking'); })]);
    const report = migrateFromLegacyAgyCodex({ targetDataDir, legacyDataDir, pluginRoot: targetDataDir, env: {} });
    assert.equal((await exited)[0], 0);
    assert.equal(report[flag], false);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), panelValue);
  });
}

test('the DSH browser defaults on and retains file and environment overrides across config updates', async t => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, includeToml: false, env: {} };
  const enabled = () => loadRuntimeConfig(options).dsh_browser_enabled;
  assert.equal(enabled(), true);
  options.env.AGY_HUB_DSH_BROWSER_ENABLED = 'false';
  assert.equal(enabled(), false);
  updateRuntimeConfig({ timeout_seconds: 90 }, options);
  delete options.env.AGY_HUB_DSH_BROWSER_ENABLED;
  assert.equal(enabled(), true);
  updateRuntimeConfig({ dsh_browser_enabled: false }, options);
  options.env.AGY_HUB_DSH_BROWSER_ENABLED = 'true';
  assert.equal(enabled(), false);
});

test('overlapping config patches retain both changes', async (t) => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dir = fixture(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    import { updateRuntimeConfig } from './dist/core/config.js';
    const dataDir = process.argv[1];
    const signal = join(dataDir, 'start');
    process.send('ready');
    while (!existsSync(signal)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    updateRuntimeConfig({ timeout_seconds: 99 }, { dataDir, pluginRoot: dataDir, env: {} });
  `, dir], { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  await Promise.race([once(child, 'message'), exited.then(() => { throw new Error('worker exited before ready'); })]);
  let signalled = false;
  updateRuntimeConfig({
    get default_model() {
      if (!signalled) {
        signalled = true;
        writeFileSync(join(dir, 'start'), '');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
      return 'fixture-model';
    },
  }, { dataDir: dir, pluginRoot: dir, env: {} });
  assert.equal((await exited)[0], 0);
  const config = loadRuntimeConfig({ dataDir: dir, includeToml: false, env: {} });
  assert.equal(config.default_model, 'fixture-model');
  assert.equal(config.timeout_seconds, 99);
});

test('a live JSONL writer keeps its lock and a dead writer releases it on recovery', async (t) => {
  const { appendJsonlRecord, withFileLock } = await import('../dist/core/fs-atomic.js');
  const target = join(fixture(t), 'history.jsonl');
  withFileLock(target, () => {
    assert.throws(() => appendJsonlRecord(target, { interrupted: true }, 100), /Timed out/);
  });
  const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { withFileLock } from './dist/core/fs-atomic.js';
    withFileLock(process.argv[1], () => process.exit(7));
  `, target], { cwd: join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(stopped.status, 7, stopped.stderr);
  appendJsonlRecord(target, { recovered: true }, 1000);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { recovered: true });
});

test('parallel workers append each history record exactly once', async (t) => {
  const target = join(fixture(t), 'history.jsonl');
  const workers = Array.from({ length: 8 }, () => spawn(process.execPath, ['--input-type=module', '-e', `
    import { appendJsonlRecord } from './dist/core/fs-atomic.js';
    for (let i = 0; i < 12; i++) appendJsonlRecord(process.argv[1], { pid: process.pid, i });
  `, target], { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }));
  const exits = await Promise.all(workers.map(worker => once(worker, 'exit')));
  assert.ok(exits.every(([code]) => code === 0));
  const records = readFileSync(target, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 96);
  assert.equal(new Set(records.map(record => record.pid + ':' + record.i)).size, 96);
});

test('history keeps append order for same-second turns and sorts mixed timestamp precision', async (t) => {
  const { buildSessionTree, computeStats, readHistoryRuns } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const ids = ['turn-z', 'turn-a', 'turn-b'];
  const records = ids.map((run_id, i) => ({
    run_id, session_id: 'fixture-session', event: 'run.finished',
    timestamp: i < 2 ? '2025-01-01T00:00:00Z' : '2025-01-01T00:00:00.500Z',
  }));
  writeFileSync(join(dir, 'history.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
  const runs = readHistoryRuns(dir);
  const [session] = buildSessionTree(runs);
  assert.deepEqual(session.runs.map(turn => turn.run_id), ids);
  assert.equal(session.latest_run_id, 'turn-b');
  assert.deepEqual(computeStats(runs).recent_runs.map(turn => turn.run_id), ids.slice().reverse());
});

test('media distinguishes upload and display formats, checks byte limits and resolves cited files', async t => {
  const { readAllowedImageAsDataUrl, saveUploadedImage, MAX_UPLOAD_IMAGE_BYTES, validateAttachmentImagePaths,
    extractLocalMarkdownImagePaths } = await import('../dist/core/media.js');
  const dir = fixture(t);
  const cd = join(dir, 'work');
  const outside = join(dir, 'outside');
  mkdirSync(cd);
  mkdirSync(outside);
  for (const [ext, mime, hex, upload] of [
    ['jpg', 'image/jpeg', 'ffd8ff', true], ['gif', 'image/gif', '474946383961', true],
    ['webp', 'image/webp', '524946460000000057454250', true], ['bmp', 'image/bmp', '424d', false],
    ['ico', 'image/x-icon', '00000100', false], ['svg', 'image/svg+xml', '3c7376672f3e', false],
  ]) {
    const path = join(cd, 'image.' + ext);
    const data = Buffer.from(hex, 'hex');
    writeFileSync(path, data);
    const result = readAllowedImageAsDataUrl({ dataDir: dir, runCd: cd, rawSrc: path });
    assert.equal(result.mime, mime);
    assert.equal(result.data_url, 'data:' + mime + ';base64,' + data.toString('base64'));
    assert.equal(saveUploadedImage(dir, { base64: data.toString('base64') }).ok, upload);
    assert.equal(validateAttachmentImagePaths(dir, cd, [path]).ok, upload);
  }
  const svgPath = join(cd, 'image.svg');
  for (const invalid of [Buffer.from([0xff, ...Buffer.from('<svg/>')]), Buffer.from('<svg/>\0'), Buffer.alloc(0)]) {
    writeFileSync(svgPath, invalid);
    assert.equal(readAllowedImageAsDataUrl({ dataDir: dir, runCd: cd, rawSrc: svgPath }).error, 'unsupported_media_type');
  }
  const bytes = Buffer.alloc(MAX_UPLOAD_IMAGE_BYTES, 0);
  bytes.write('GIF89a');
  assert.equal(saveUploadedImage(dir, { dataUrl: 'data:image/gif;base64,' + bytes.toString('base64') }).bytes, bytes.length);
  const external = join(outside, 'extra.gif');
  writeFileSync(external, Buffer.concat([bytes, Buffer.from([0])]));
  const lookup = { dataDir: dir, runCd: cd, rawSrc: external, events: [{ kind: 'command', images: [{ path: external }] }] };
  assert.equal(readAllowedImageAsDataUrl(lookup).error, 'image_too_large');
  writeFileSync(external, 'GIF89a');
  assert.equal(readAllowedImageAsDataUrl(lookup).mime, 'image/gif');
  await t.test('a directory link cannot authorize an external image', t => {
    try {
      require('node:fs').symlinkSync(outside, join(cd, 'linked'), 'junction');
    } catch (err) {
      if (err.code !== 'EPERM' || process.platform !== 'win32') throw err;
      // Restricted Windows hosts can still exercise the authorization decision.
      const fs = require('node:fs');
      const realpath = fs.realpathSync;
      const mock = t.mock.method(fs, 'realpathSync', path =>
        path === join(cd, 'linked', 'extra.gif') ? external : realpath(path));
      const { syncBuiltinESMExports } = require('node:module');
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    assert.equal(readAllowedImageAsDataUrl({ dataDir: dir, runCd: cd, rawSrc: 'linked/extra.gif' }).error, 'path_not_allowed');
    const events = [{ kind: 'message', text: '![](linked/extra.gif)' }];
    for (const rawSrc of ['linked/extra.gif', external]) {
      assert.equal(readAllowedImageAsDataUrl({ ...lookup, rawSrc, events }).error, 'path_not_allowed');
    }
    const linkedAbs = join(cd, 'linked', 'extra.gif');
    assert.equal(readAllowedImageAsDataUrl({
      ...lookup, rawSrc: linkedAbs, events: [{ kind: 'command', images: [{ path: linkedAbs }] }],
    }).error, 'path_not_allowed');
  });
  assert.deepEqual(extractLocalMarkdownImagePaths(
    '![](<a b.png>) ![](sub/a(1).png "title") ![](https://host/img.jpg) ![](data:image/png;base64,xxx)'
  ), ['a b.png', 'sub/a(1).png']);
});

test('remote image references are rejected before touching the filesystem', async t => {
  const fs = require('node:fs');
  const { syncBuiltinESMExports } = require('node:module');
  const { resolveAllowedImagePath, extractLocalMarkdownImagePaths } = await import('../dist/core/media.js');
  const touched = [];
  const mocks = ['realpathSync', 'statSync'].map(name => t.mock.method(fs, name, path => {
    touched.push(path);
    throw new Error('unexpected filesystem access');
  }));
  syncBuiltinESMExports();
  try {
    for (const rawSrc of [String.raw`\\server\share\a.png`, '//server/share/a.png', 'file://server/share/a.png', 'file:////server/share/a.png']) {
      assert.equal(resolveAllowedImagePath({ dataDir: '.', runCd: '.', rawSrc }).error, 'path_not_allowed');
      assert.deepEqual(extractLocalMarkdownImagePaths('![](' + rawSrc + ')'), []);
    }
    assert.deepEqual(touched, []);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('image references round-trip through prompt and tool history alongside legacy events', async t => {
  const { RunStreamRecorder, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'images' });
  const prompt = { path: 'original.png', name: 'original.png', source: 'prompt' };
  const tool = { path: 'preview.png', source: 'tool', width: 2, height: 3, mime: 'image/png', bytes: 40 };
  try {
    recorder.start({ prompt: 'inspect', cd: dir, images: [prompt] });
    recorder.emitEvent({ kind: 'command_output', images: [tool], tool: 'read_image', agent_id: 'child', parent_agent_id: 'root' });
    recorder.emitEvent({ kind: 'message', images: [] });
    recorder.emitEvent({ kind: 'message', text: 'legacy' });
  } finally {
    recorder.close();
  }
  const events = readRunEvents(dir, 'images');
  assert.deepEqual(events.map(ev => ev.images), [[prompt], [tool], undefined, undefined]);
  assert.deepEqual([events[1].tool, events[1].agent_id, events[1].parent_agent_id], ['read_image', 'child', 'root']);
  assert.ok(events.slice(2).every(ev => !Object.hasOwn(ev, 'images')));
});

test('finalization publishes the exact Markdown before terminal history, including on retry', async (t) => {
  const { RunStreamRecorder, readHistoryRuns } = await import('../dist/core/history.js');
  const { getRunFinalOutputPath } = await import('../dist/core/paths.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'artifact' });
  try {
    recorder.start({ prompt: 'fixture', cd: dir, source: 'delegate', backend: 'codex', gatewayId: 'fixture',
      protocol: 'native-oauth', mode: 'posix', model: '', reasoningEffort: '', sandbox: 'read-only', responseMode: 'full' });
    const path = getRunFinalOutputPath(dir, recorder.runId);
    const output = '  保留空白\r\n\r\n```js\r\n' + 'a'.repeat(64000) + '\r\n```\n\n';
    const result = { status: 'completed', finalOutput: output, summary: 'preview' };
    mkdirSync(path);
    assert.throws(() => recorder.finish(result));
    assert.equal(readHistoryRuns(dir)[0].status, 'running');
    rmSync(path, { recursive: true });
    recorder.finish(result);
    assert.equal(path, join(dir, 'runs', 'artifact.final.md'));
    assert.deepEqual(readFileSync(path), Buffer.from(output));
    const [record] = readHistoryRuns(dir);
    assert.equal(record.response_mode, 'full');
    assert.equal(record.status, 'completed');
    assert.equal(record.summary, output);
    assert.throws(() => getRunFinalOutputPath(dir, '../outside'), /Invalid run_id/);
  } finally {
    recorder.close();
  }
});

test('old terminal runs restore saved summaries or assistant messages and empty failures', async (t) => {
  const { ensureRunFinalOutput } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const archived = { run_id: 'archived', status: 'completed', summary: '\n  Archived Ω\r\n\n' };
  const saved = ensureRunFinalOutput(dir, archived);
  assert.equal(readFileSync(saved, 'utf8'), archived.summary);
  ensureRunFinalOutput(dir, { ...archived, summary: 'stale description' });
  assert.equal(readFileSync(saved, 'utf8'), archived.summary);

  const events = [
    { kind: 'message', text: 'Progress', is_final_message: false },
    { kind: 'command_output', text: 'Tool result' },
    { kind: 'message', text: '  最终答复\n\n', is_final_message: true },
  ];
  writeFileSync(join(dir, 'runs', 'streamed.jsonl'), events.map(event => JSON.stringify(event)).join('\n'));
  const partial = ensureRunFinalOutput(dir, { run_id: 'streamed', status: 'timeout', summary: '' });
  assert.equal(readFileSync(partial, 'utf8'), '  最终答复\n\n');
  const empty = ensureRunFinalOutput(dir, { run_id: 'failed', status: 'error', summary: '' });
  assert.equal(readFileSync(empty).length, 0);
  assert.throws(() => ensureRunFinalOutput(dir, { run_id: 'live', status: 'running', summary: '' }), /finishes/);
  assert.equal(existsSync(join(dir, 'runs', 'live.final.md')), false);
});

test('applyLiveness recovers the duration of a worker that stopped between events', async (t) => {
  const { applyLiveness } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
  const finished = new Date(start + 12_345).toISOString();
  const run = { event: 'run.started', run_id: 'interrupted', status: 'running',
    timestamp: new Date(start).toISOString(), finished_at: '', duration_ms: 0, events_file: 'runs/interrupted.jsonl' };
  mkdirSync(join(dir, 'runs'));
  writeFileSync(join(dir, run.events_file), [
    JSON.stringify({ ts: run.timestamp, kind: 'prompt' }),
    JSON.stringify({ ts: finished, kind: 'message' }),
    '{"ts":',
  ].join('\n'));
  const [result] = applyLiveness([run], dir, 60);
  assert.equal(result.status, 'error');
  assert.equal(result.duration_ms, 12_345);
  assert.equal(result.finished_at, finished);

  const eventsPath = join(dir, run.events_file);
  writeFileSync(eventsPath, '{"kind":"status"}\n');
  const modified = new Date(start + 8_000);
  utimesSync(eventsPath, modified, modified);
  assert.equal(applyLiveness([run], dir, 60)[0].duration_ms, 8_000);
});

test('engine usage priority overrides routine Antigravity rules symmetrically', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  for (const [backend, other, label] of [['codex', 'dsh', 'Codex'], ['dsh', 'codex', 'DSH']]) {
    const block = compileAgentsRoutingBlock({ ...buildPresetConfig('balanced'), usage_priority: backend });
    const callout = block.split('\n').find(line => line.startsWith('> **Usage Priority Override: ' + label + '**.'));
    assert.ok(callout, backend);
    assert.match(callout, /across routine `antigravity` rules/);
    assert.ok(callout.includes('via `delegate_start` with `backend="' + backend + '"`'));
    assert.ok(callout.includes('`sandbox="read-only"`'));
    assert.ok(callout.includes('Explicit `backend="' + other + '"`/gateway/model calls remain honored'));
    assert.doesNotMatch(block, /backend\/core implementation|pure UI visual layout|leave only pure UI\/visual work/);
    assert.match(block, /leave unmatched tasks on Antigravity main assistant/);
  }
});

test('engine priority survives validation and preset changes without a matching rule', async t => {
  const { applyResponsibilityPreset, buildPresetConfig, compileAgentsRoutingBlock, saveResponsibilities,
    validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const base = buildPresetConfig();
  for (const [priority, label] of [['dsh', 'DSH'], ['codex', 'Codex']]) {
    const config = { ...base, usage_priority: priority, rules: base.rules.filter(r => r.backend !== priority) };
    const validated = validateResponsibilityConfig(config, { strict: true });
    assert.equal(validated.usage_priority, priority);
    assert.equal(validateResponsibilityConfig(config).usage_priority, priority);
    const override = 'Usage Priority Override: ' + label;
    assert.ok(compileAgentsRoutingBlock(validated).includes(override));
    assert.ok(!compileAgentsRoutingBlock(validated, { [priority + 'Available']: false }).includes(override));
    saveResponsibilities(dir, dir, config);
    assert.equal(applyResponsibilityPreset(dir, dir, 'balanced').usage_priority, priority);
  }
});

test('DSH priority selects enabled group members with their pinned routes intact', async () => {
  const { buildPresetConfig, resolveEffectiveRules, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'dsh' }, {
    dshGateways: [{ id: 'pinned', models: ['kimi-k3.1-pro', 'minimax-m4'] }],
  });
  const original = structuredClone(config.rules);
  const result = resolveEffectiveRules(config, { codexAvailable: true });
  assert.deepEqual(result.prioritySelected, ['hard-fix-kimi', 'code-review-m4']);
  assert.deepEqual(result.substituted, []);
  assert.deepEqual(result.rerouted, []);
  assert.deepEqual(result.rules.filter(r => r.enabled && r.exclusive_group),
    original.filter(r => r.backend === 'dsh' && r.exclusive_group));
  assert.deepEqual(config.rules, original);
  assert.doesNotMatch(compileAgentsRoutingBlock(config), /↪ 替补/);
});

test('Codex priority reroutes standalone roles and group winners without a Codex candidate to Auto-Auto', async () => {
  const { buildPresetConfig, resolveEffectiveRules } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  config.rules.find(r => r.id === 'code-review').enabled = false;
  const research = config.rules.find(r => r.id === 'research-dsh');
  Object.assign(research, { gateway_id: 'research', path_globs: ['src/**'], strict_guard: true });
  const original = structuredClone(config.rules);
  const result = resolveEffectiveRules(config, { codexAvailable: true });
  assert.deepEqual(result.rerouted.sort(), ['code-review-m4', 'research-dsh']);
  for (const id of result.rerouted) {
    assert.deepEqual(result.rules.find(r => r.id === id), {
      ...original.find(r => r.id === id), backend: 'codex', gateway_id: '', model: '', reasoning_effort: '', sandbox: 'read-only',
    });
  }
  assert.deepEqual(resolveEffectiveRules(config, { codexAvailable: true, dshAvailable: false }).rerouted, [research.id]);
  assert.deepEqual(config.rules, original);
});

test('Antigravity dispatch keeps routine work local and describes explicit external handoffs', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const block = compileAgentsRoutingBlock(buildPresetConfig('flagship', { usage_priority: 'antigravity' }));
  const contract = block.split('\n').find(line => line.startsWith('> **Dispatch Contract**'));
  assert.match(contract, /routine work directly in (?:the )?Antigravity main assistant/i);
  assert.match(contract, /delegate_start.*explicit.*engine\/gateway\/model/i);
  assert.match(contract, /leave unmatched tasks on Antigravity main assistant/);
  assert.doesNotMatch(contract, /MUST be dispatched/);
});

test('migration retries when the legacy data arrives after a prior empty check', async (t) => {
  const { migrateFromLegacyAgyCodex } = await import('../dist/core/migration.js');
  const dir = fixture(t);
  const dataDir = join(dir, 'new');
  const legacyDir = join(dir, 'old');
  const opts = { targetDataDir: dataDir, legacyDataDir: legacyDir, pluginRoot: dir, env: {} };
  assert.equal(migrateFromLegacyAgyCodex(opts).migrated, false);
  mkdirSync(legacyDir);
  writeFileSync(join(legacyDir, 'history.jsonl'), '{"run_id":"legacy"}\n');
  assert.equal(migrateFromLegacyAgyCodex(opts).copied_history, true);
  assert.equal(readFileSync(join(dataDir, 'history.jsonl'), 'utf8'), '{"run_id":"legacy"}\n');
  assert.equal(migrateFromLegacyAgyCodex(opts).already_migrated, true);
});

test('exclusive groups are validated in stored rules and custom templates by priority', async () => {
  const { buildPresetConfig, validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig();
  const main = { ...config.rules[0], exclusive_group: 'hard' };
  const first = { ...config.rules[1], id: 'first', exclusive_group: 'hard', priority: 15 };
  const later = { ...first, id: 'later', priority: 30 };
  const rules = [main, later, first];
  const template = { id: 'custom-hard', name: 'Hard', rules };
  for (const input of [{ ...config, rules }, { ...config, rules: [main], custom_templates: [template] }]) {
    const normalized = validateResponsibilityConfig(input);
    assert.deepEqual(validateResponsibilityConfig(input, { strict: true }), normalized);
    const result = normalized.custom_templates?.[0].rules ?? normalized.rules;
    assert.deepEqual(result.map(r => [r.id, r.enabled]), [[main.id, true], ['first', true], ['later', true]]);
    assert.equal(Object.hasOwn(result[0], 'exclusive_group'), false);
  }
  assert.throws(() => validateResponsibilityConfig({ ...config, rules: [main, { ...first, exclusive_group: '../x' }] }), /exclusive_group/);
  for (const value of [undefined, false, null, 0]) {
    assert.equal(validateResponsibilityConfig({ ...config, auto_substitute: value }).auto_substitute, value !== false);
  }
});

test('effective rules substitute the highest priority alternative and preserve stored rules', async () => {
  const { buildPresetConfig, resolveEffectiveRules, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  const hard = config.rules.find(r => r.id === 'hard-fix-kimi');
  config.rules.unshift({ ...hard, id: 'later', priority: 99 });
  config.rules = config.rules.filter(r => r.id !== 'code-review-m4');
  const original = structuredClone(config.rules);
  const off = { codexAvailable: false };
  const effective = resolveEffectiveRules(config, off);
  assert.deepEqual(effective.substituted, ['hard-fix-kimi']);
  assert.deepEqual(effective.prioritySelected, []);
  assert.deepEqual(effective.rerouted, []);
  assert.deepEqual(effective.rules.find(r => r.id === 'research-dsh'), original.find(r => r.id === 'research-dsh'));
  assert.deepEqual(effective.rules.filter(r => r.enabled).map(r => r.id), ['main-daily', 'hard-fix-kimi', 'research-dsh']);
  assert.deepEqual(config.rules, original);
  const paused = resolveEffectiveRules({ ...config, auto_substitute: false }, off);
  assert.deepEqual(paused.substituted, []);
  assert.deepEqual(paused.rules.filter(r => r.enabled).map(r => r.id), ['main-daily', 'research-dsh']);
  const online = resolveEffectiveRules(config, { codexAvailable: true });
  assert.deepEqual(online.substituted, []);
  assert.deepEqual(online.rules.filter(r => r.enabled).map(r => r.id), ['main-daily', 'hard-fix', 'code-review', 'research-dsh']);
  const block = compileAgentsRoutingBlock(config, off);
  assert.match(block, /> \*\*Codex 暂不可用\*\*（引擎已停用）/);
  assert.match(block, /\| `hard-fix-kimi` .* ↪ 替补 \|/);
  assert.doesNotMatch(block, /Usage Priority Override|\| `hard-fix`|\| `code-review`/);
  const normal = compileAgentsRoutingBlock(config);
  assert.match(normal, /Usage Priority Override: Codex/);
  assert.doesNotMatch(normal, /\| `hard-fix-kimi`|\| `later`/);
  assert.doesNotMatch(normal, /替补|Codex 暂不可用/);
  assert.equal(compileAgentsRoutingBlock(config, 'legacy-dir'), normal);
});

test('a DSH-first chain promotes available Codex in priority order and skips disabled candidates', async () => {
  const { buildPresetConfig, resolveEffectiveRules, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'dsh' });
  const [, codex, dsh] = config.rules;
  config.rules = [codex, { ...codex, id: 'tied' }, { ...dsh, priority: 10 }, { ...codex, id: 'disabled', priority: 5, enabled: false }];
  const off = { codexAvailable: true, dshAvailable: false };
  const result = resolveEffectiveRules(config, off);
  assert.deepEqual(result.rules.filter(r => r.enabled).map(r => r.id), [codex.id]);
  assert.deepEqual(result.substituted, [codex.id]);
  const block = compileAgentsRoutingBlock(config, off);
  assert.match(block, /DSH 暂不可用/);
  assert.doesNotMatch(block, /Usage Priority Override: DSH/);
});

test('a sole Codex rule still reports its pause when substitution is off', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  config.auto_substitute = false;
  config.rules = [{ ...config.rules[1], exclusive_group: undefined }];
  const block = compileAgentsRoutingBlock(config, { codexAvailable: false });
  assert.match(block, /Codex 暂不可用.*未配置可用替补的 Codex 规则暂停派发/);
  assert.doesNotMatch(block, /Usage Priority Override: Codex|\| `hard-fix`/);
});

test('auto rules pinned to codex-native depend on Codex availability', async () => {
  const { buildPresetConfig, isRuleEngineAvailable } = await import('../dist/core/responsibilities.js');
  for (const backend of ['auto', '']) {
    const rule = { ...buildPresetConfig().rules[1], backend, gateway_id: 'codex-native' };
    assert.equal(isRuleEngineAvailable(rule, { codexAvailable: false, dshAvailable: true }), false);
    assert.equal(isRuleEngineAvailable(rule, { codexAvailable: true, dshAvailable: false }), true);
  }
});

test('Codex quota pause preserves available DSH and main priority without a fallback rule', async () => {
  const { buildPresetConfig, compileQuotaPolicy } = await import('../dist/core/responsibilities.js');
  const base = buildPresetConfig();
  const config = { ...base, rules: base.rules.slice(0, 2), usage_priority: 'dsh', auto_substitute: false };
  const guard = { resets_at: Date.now() + 60_000 };
  assert.match(compileQuotaPolicy(config, guard, true), /Usage Priority Override: DSH/);
  assert.doesNotMatch(compileQuotaPolicy(config, guard, false), /Usage Priority Override: DSH/);
  assert.match(compileQuotaPolicy({ ...config, usage_priority: 'antigravity' }, guard, false),
    /Usage Priority Override: Antigravity Main Assistant/);
});

test('quota pause stays in the routing rules across saves, presets and startup, then restores the latest rules', async (t) => {
  const { readQuotaGuard, resumeQuotaGuard, syncQuotaGuard, writeQuotaGuard } = await import('../dist/core/quota-guard.js');
  const {
    applyResponsibilityPreset, buildPresetConfig, compileAgentsRoutingBlock, saveResponsibilities,
    isCodexAvailable, syncStoredRoutingPolicy, RESPONSIBILITIES_START_MARKER, RESPONSIBILITIES_END_MARKER,
  } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const rules = join(dir, 'rules', 'AGENTS.md');
  const initial = 'custom header\n' + RESPONSIBILITIES_START_MARKER + '\n\n' + RESPONSIBILITIES_END_MARKER + '\n';
  mkdirSync(join(dir, 'rules'));
  writeFileSync(rules, initial);
  assert.equal(isCodexAvailable(dir), true);
  const guard = syncQuotaGuard(dir, dir, { primary: { used_percent: 100, resets_at: Date.now() + 60_000 } });
  assert.equal(guard.policy_applied, true);
  assert.equal(isCodexAvailable(dir), false);
  const pausedText = readFileSync(rules, 'utf8');
  assert.ok(pausedText.includes('预计 ' + new Date(guard.resets_at).toLocaleString() + ' 重置'));
  assert.match(pausedText, / ↪ 替补/);
  saveResponsibilities(dir, dir, buildPresetConfig('flagship'));
  assert.equal(readFileSync(rules, 'utf8'), pausedText);
  const { quotaRoutingBlock } = await import('../dist/core/quota-state.js');
  const config = buildPresetConfig('flagship');
  for (const inactive of [{ ...config, auto_substitute: false }, { ...config, rules: config.rules.filter(r => !(r.exclusive_group && r.backend === 'dsh')) }]) {
    saveResponsibilities(dir, dir, inactive);
    if (inactive.auto_substitute === false) {
      assert.equal(applyResponsibilityPreset(dir, dir, 'budget').auto_substitute, false);
    }
    assert.equal(readFileSync(rules, 'utf8'), initial.replace('\n\n', '\n\n' + quotaRoutingBlock(guard) + '\n\n'));
  }
  const preset = applyResponsibilityPreset(dir, dir, 'balanced');
  const balancedText = initial.replace('\n\n', '\n\n' + compileAgentsRoutingBlock(preset, { codexAvailable: false, quotaGuard: guard }) + '\n\n');
  assert.equal(readFileSync(rules, 'utf8'), balancedText);
  writeFileSync(rules, initial);
  writeQuotaGuard(dir, { ...guard, policy_applied: false });
  assert.equal(syncStoredRoutingPolicy(dir, dir), true);
  assert.equal(readFileSync(rules, 'utf8'), balancedText);
  assert.equal(readQuotaGuard(dir).policy_applied, true);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ engine_enabled: { dsh: false } }));
  assert.equal(syncStoredRoutingPolicy(dir, dir), true);
  assert.ok(readFileSync(rules, 'utf8').includes(quotaRoutingBlock(guard)));
  assert.equal(resumeQuotaGuard(dir, dir), true);
  assert.ok(readFileSync(rules, 'utf8').includes(compileAgentsRoutingBlock(preset, { dshAvailable: false })));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ engine_enabled: { codex: false } }));
  assert.equal(isCodexAvailable(dir), false);
  assert.equal(syncStoredRoutingPolicy(dir, dir), true);
  assert.ok(readFileSync(rules, 'utf8').includes(compileAgentsRoutingBlock(preset, { codexAvailable: false })));
});

test('custom responsibility templates persist across saves, edits, and preset switches', async (t) => {
  const { applyResponsibilityPreset, buildPresetConfig, loadResponsibilities, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const base = buildPresetConfig('flagship');
  const customTpl = {
    id: 'tpl-daily',
    name: 'Daily Full-Stack',
    usage_priority: base.usage_priority,
    fallback_owner: base.fallback_owner,
    rules: base.rules.map((r) => ({ ...r, path_globs: [...r.path_globs] })),
  };
  const saved = saveResponsibilities(dir, dir, {
    ...base,
    preset: 'custom',
    active_template_id: 'tpl-daily',
    custom_templates: [customTpl],
  });
  assert.equal(saved.active_template_id, 'tpl-daily');
  assert.equal(saved.custom_templates.length, 1);

  const editedRules = [
    ...saved.rules,
    {
      id: 'extra-dsh',
      name: 'Extra DSH task',
      enabled: true,
      priority: 99,
      match_description: 'Extra DSH task',
      path_globs: [],
      owner: 'subagent',
      backend: 'dsh',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: '',
      strict_guard: false,
      notes: '',
    },
  ];
  const synced = saveResponsibilities(dir, dir, { ...saved, rules: editedRules });
  assert.equal(synced.active_template_id, 'tpl-daily');
  assert.equal(synced.custom_templates[0].rules.some((r) => r.id === 'extra-dsh'), true);

  const switched = applyResponsibilityPreset(dir, dir, 'balanced');
  assert.equal(switched.preset, 'balanced');
  assert.equal(switched.active_template_id, undefined);
  assert.equal(switched.custom_templates.length, 1);
  assert.equal(loadResponsibilities(dir).custom_templates[0].rules.some((r) => r.id === 'extra-dsh'), true);
});

test('auto-substitute toggle preserves the latest stored rules and template edits', async t => {
  const { applyResponsibilityPreset, loadResponsibilities, saveCustomTemplates, setAutoSubstitute } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const latest = applyResponsibilityPreset(dir, dir, 'budget');
  const edited = saveCustomTemplates(dir, [{ id: 'draft', name: 'Draft', rules: latest.rules.slice(0, 1) }]);
  const saved = setAutoSubstitute(dir, dir, false);
  assert.deepEqual(saved, { ...edited, auto_substitute: false, updated_at: saved.updated_at });
  assert.deepEqual(loadResponsibilities(dir), saved);
});

test('global apply preserves template changes made after the client snapshot', async (t) => {
  const { buildPresetConfig, loadResponsibilities, saveCustomTemplates, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const base = buildPresetConfig('balanced');
  const active = { id: 'active', name: 'Original', rules: base.rules };
  const snapshot = saveResponsibilities(dir, dir, { ...base, custom_templates: [active], active_template_id: active.id });
  const added = { id: 'added', name: 'Added elsewhere', rules: base.rules };
  const concurrent = saveCustomTemplates(dir, [{ ...active, name: 'Renamed elsewhere', rules: added.rules.slice(0, 1), updated_at: '2026-01-01' }, added]);
  const toggled = saveResponsibilities(dir, dir, { ...snapshot, preserve_templates: true, auto_substitute: false });
  assert.equal(toggled.auto_substitute, false);
  assert.deepEqual(toggled.custom_templates, concurrent.custom_templates);
  const edit = { ...snapshot, preserve_templates: true, usage_priority: 'codex', fallback_owner: 'subagent', rules: buildPresetConfig('flagship').rules };
  const applied = saveResponsibilities(dir, dir, edit);
  assert.deepEqual(applied.custom_templates, [
    { ...concurrent.custom_templates[0], usage_priority: edit.usage_priority, fallback_owner: edit.fallback_owner, rules: edit.rules, updated_at: applied.updated_at },
    concurrent.custom_templates[1],
  ]);

  saveCustomTemplates(dir, [added]);
  saveResponsibilities(dir, dir, edit);
  const saved = loadResponsibilities(dir);
  assert.deepEqual(saved.custom_templates, [concurrent.custom_templates[1]]);
  assert.equal(saved.active_template_id, undefined);
  assert.equal(saved.preset, 'custom');
});

test('global save and preset roll back when the managed routing markers are missing', async (t) => {
  const { applyResponsibilityPreset, buildPresetConfig, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const path = join(dir, 'responsibilities.json');
  const agents = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(join(dir, 'rules'));
  const unmanaged = '# User rules\n';
  writeFileSync(agents, unmanaged);
  const previous = JSON.stringify(buildPresetConfig('flagship')) + '\r\n';
  const error = { message: 'Failed to sync rules/AGENTS.md: managed responsibilities markers missing or invalid.' };
  for (const original of [null, previous]) {
    if (original !== null) writeFileSync(path, original);
    for (const apply of [
      () => saveResponsibilities(dir, dir, buildPresetConfig('budget')),
      () => applyResponsibilityPreset(dir, dir, 'balanced'),
    ]) {
      assert.throws(apply, error);
      assert.equal(existsSync(path) ? readFileSync(path, 'utf8') : null, original);
      assert.equal(readFileSync(agents, 'utf8'), unmanaged);
    }
  }
});

const minute = 60_000;
const week = 10080 * minute;

function weeklySnapshot(observedAt, resetsAt, usedPercent) {
  return {
    observed_at: observedAt,
    observation: {
      weekly: { window_minutes: 10080, used_percent: usedPercent, resets_at: resetsAt },
      five_hour: null, plan_type: 'prolite', credits: null,
    },
    reset_credits: null,
  };
}

function writeQuotaRollout(home, file, sessionId, samples) {
  const timestamp = new Date(samples[0].time).toISOString();
  const records = [
    { timestamp, type: 'session_meta', payload: { id: sessionId } },
    { timestamp, type: 'turn_context', payload: { model: 'gpt-6.2-astra' } },
    ...samples.map(({ time, resetsAt, usedPercent, inputTokens }) => ({
      timestamp: new Date(time).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: inputTokens } },
        rate_limits: { secondary: { window_minutes: 10080, used_percent: usedPercent, resets_at: resetsAt / 1000 } },
      },
    })),
  ];
  writeFileSync(join(home, 'sessions', file), records.map(row => JSON.stringify(row)).join('\n') + '\n');
}

async function quotaFixture(t) {
  const { readCodexQuota } = await import('../dist/core/codex-quota.js');
  const dataDir = fixture(t);
  const home = join(dataDir, 'homes', 'codex');
  mkdirSync(join(home, 'sessions'), { recursive: true });
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
  });
  return { dataDir, home, read: (now, liveSnapshot = null) => readCodexQuota(now, { dataDir, liveSnapshot }) };
}

test('codex quota merges host sessions for the same account, isolates different accounts, and resets on switch', async (t) => {
  const { readCodexQuota } = await import('../dist/core/codex-quota.js');
  const prevCodexHome = process.env.CODEX_HOME;
  const prevDisableScan = process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN;
  delete process.env.CODEX_HOME;
  delete process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevDisableScan === undefined) delete process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN;
    else process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN = prevDisableScan;
  });

  const root = fixture(t);
  const dataDir = join(root, 'data');
  const pluginCodex = join(dataDir, 'homes', 'codex');
  const hostCodex = join(root, 'host-codex');
  mkdirSync(join(pluginCodex, 'sessions'), { recursive: true });
  mkdirSync(join(hostCodex, 'sessions'), { recursive: true });

  writeFileSync(join(pluginCodex, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-shared' } }));
  writeFileSync(join(hostCodex, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-shared' } }));
  const resetsAt = Date.parse('2026-12-09T00:00:00.000Z');
  const pluginSample = { time: Date.parse('2026-12-02T10:00:00Z'), resetsAt, usedPercent: 4, inputTokens: 2_000_000 };
  writeQuotaRollout(pluginCodex, 'p1.jsonl', 'sess-plugin', [pluginSample]);
  writeQuotaRollout(hostCodex, 'h1.jsonl', 'sess-host', [
    { time: Date.parse('2026-12-02T11:00:00Z'), resetsAt, usedPercent: 8, inputTokens: 2_000_000 },
  ]);
  // Duplicate session ID across both dirs must only count once
  writeQuotaRollout(hostCodex, 'dup.jsonl', 'sess-plugin', [pluginSample]);

  const now = Date.parse('2026-12-03T01:00:00.000Z');
  const merged = await readCodexQuota(now, { dataDir, skipLive: true, hostCodexHome: hostCodex });
  assert.equal(merged.cycles.length, 1);
  assert.equal(merged.cycles[0].spend_usd, 32);
  assert.equal(merged.cycles[0].capacity_usd, 400);

  // Switching plugin to a different account clears stale ledger rollouts and excludes host sessions
  writeFileSync(join(pluginCodex, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-other' } }));
  const isolated = await readCodexQuota(now, { dataDir, skipLive: true, hostCodexHome: hostCodex });
  assert.equal(isolated.cycles.length, 1);
  assert.equal(isolated.cycles[0].spend_usd, 16);
  assert.equal(isolated.cycles[0].capacity_usd, 400);
});

test('codex quota routes interleaved stale rollouts and live snapshots to the closed week', async (t) => {
  const { home, read } = await quotaFixture(t);
  const midnight = new Date(2026, 11, 3).getTime();
  const oldEnd = midnight - 10 * minute;
  const newEnd = oldEnd + week;
  writeQuotaRollout(home, 'old.jsonl', 'old', [
    { time: oldEnd - minute, resetsAt: oldEnd, usedPercent: 90, inputTokens: 1_000_000 },
    { time: midnight + minute, resetsAt: oldEnd, usedPercent: 94, inputTokens: 3_000_000 },
  ]);
  writeQuotaRollout(home, 'new.jsonl', 'new', [
    { time: midnight, resetsAt: newEnd, usedPercent: 3, inputTokens: 1_000_000 },
  ]);
  const current = weeklySnapshot(midnight + 2 * minute, newEnd, 7);
  current.observation.five_hour = { window_minutes: 300, used_percent: 1, resets_at: midnight + 300 * minute };
  await read(current.observed_at, current);
  const stale = weeklySnapshot(midnight + 3 * minute, oldEnd, 96);
  const q = await read(stale.observed_at, stale);
  assert.deepEqual(q.cycles.map(c => [c.resets_at, c.ended_at, c.reset_reason, c.used_percent, c.spend_usd]), [
    [oldEnd, oldEnd, 'scheduled', 96, 24],
    [newEnd, null, null, 7, 8],
  ]);
  assert.equal(q.overview.today.weekly_percent, 7);
  assert.equal(q.weekly.resets_at, newEnd);
  assert.equal(q.weekly.used_percent, 7);
  assert.equal(q.five_hour.resets_at, current.observation.five_hour.resets_at);
});

test('codex quota ignores a zero dip that rebounds at the same reset within two minutes', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  const end = start + week;
  for (const [offset, resetsAt, used] of [[0, end, 20], [minute, end, 0], [1.5 * minute, start, 90]]) {
    await read(start + offset, weeklySnapshot(start + offset, resetsAt, used));
  }
  const q = await read(start + 2 * minute, weeklySnapshot(start + 2 * minute, end, 21));
  assert.deepEqual(q.cycles.map(c => [c.used_percent, c.reset_reason]), [[21, null]]);
  assert.equal(q.overview.today.weekly_percent, 21);
});

test('codex quota absorbs a rolling zero window when usage is first observed well after activation', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  const activated = start + 30 * minute;
  const observed = activated + 45 * minute;
  await read(start, weeklySnapshot(start, start + week, 0));
  const q = await read(observed, weeklySnapshot(observed, activated + week, 4));
  assert.deepEqual(q.cycles.map(c => [c.start_at, c.resets_at, c.used_percent, c.reset_reason]), [
    [start, activated + week, 4, null],
  ]);
});

test('codex quota preserves spend below three percent and compares against the last valued week', async (t) => {
  const { home, read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  writeQuotaRollout(home, 'valuation.jsonl', 'valuation', [
    { time: start - 2 * week, resetsAt: start - week, usedPercent: 4, inputTokens: 1_000_000 },
    { time: start - week, resetsAt: start, usedPercent: 1, inputTokens: 2_000_000 },
    { time: start, resetsAt: start + week, usedPercent: 2, inputTokens: 5_000_000 },
  ]);
  const early = (await read(start)).weekly;
  assert.deepEqual([early.spend_usd, early.capacity_usd, early.previous_change_pct], [24, null, null]);
  const q = await read(start + minute, weeklySnapshot(start + minute, start + week, 3));
  assert.deepEqual(q.cycles.map(c => [c.spend_usd, c.capacity_usd, c.previous_change_pct]), [
    [8, 200, null], [8, null, null], [24, 800, 300],
  ]);
});

test('codex quota migrates legacy snapshots and clears the ledger when the account changes', async (t) => {
  const { dataDir, home, read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  const legacy = weeklySnapshot(start, start + week, 37);
  const path = join(dataDir, 'quota-snapshots.json');
  writeFileSync(path, JSON.stringify([legacy]));
  const auth = join(home, 'auth.json');
  writeFileSync(auth, JSON.stringify({ account_id: 'first' }));
  assert.equal((await read(start)).weekly.used_percent, 37);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 2, account_id: 'first', snapshots: [legacy] });
  writeFileSync(auth, JSON.stringify({ account_id: 'second' }));
  assert.equal((await read(start)).weekly, null);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 2, account_id: 'second', snapshots: [] });
});

test('codex quota keeps weekly resets_at aligned with active cycle despite 1s reset drift', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-03T07:38:03.000Z');
  const end = start + week;
  await read(start, weeklySnapshot(start, end, 0));
  await read(start + 30_000, weeklySnapshot(start + 30_000, end + 1000, 0));
  const q = await read(start + 60_000, weeklySnapshot(start + 60_000, end, 3));
  assert.equal(q.cycles.length, 1);
  assert.equal(q.weekly.start_at, q.cycles.at(-1).start_at);
  assert.equal(q.weekly.resets_at, q.cycles.at(-1).resets_at);
});

test('codex quota hides five_hour when current plan omits it despite historical 5h records', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-01T10:00:00.000Z');
  const oldSnap = weeklySnapshot(start, start + week, 10);
  oldSnap.observation.five_hour = { window_minutes: 300, used_percent: 100, resets_at: start + 300 * minute };
  await read(start, oldSnap);
  const currentSnap = weeklySnapshot(start + 2 * 24 * 60 * minute, start + week, 25);
  const q = await read(currentSnap.observed_at, currentSnap);
  assert.equal(q.five_hour, null);
  assert.equal(q.weekly.used_percent, 25);
});

test('compileAgentsRoutingBlock avoids duplicate name: name cells and preserves distinct trigger descriptions', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const cfg = buildPresetConfig('flagship');
  cfg.rules.push(
    {
      id: 'same-desc',
      name: '非视觉逻辑实现',
      enabled: true,
      priority: 40,
      match_description: '非视觉逻辑实现',
      path_globs: [],
      owner: 'subagent',
      backend: 'codex',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '局部检查',
    },
    {
      id: 'distinct-desc',
      name: '非视觉逻辑',
      enabled: true,
      priority: 50,
      match_description: '所有非界面视觉的功能代码与数据处理',
      path_globs: [],
      owner: 'subagent',
      backend: 'codex',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '',
    },
  );
  const compiled = compileAgentsRoutingBlock(cfg);
  assert.ok(compiled.includes('| `same-desc` | 非视觉逻辑实现 (局部检查) |'));
  assert.ok(!compiled.includes('非视觉逻辑实现: 非视觉逻辑实现'));
  assert.ok(compiled.includes('| `distinct-desc` | 非视觉逻辑: 所有非界面视觉的功能代码与数据处理 |'));
  assert.match(compiled, /MUST be dispatched via `delegate_start`/);
  assert.match(compiled, /STOP immediately and report the blocker to the user—NEVER silently fall back to local edits/);
});

test('builtin presets pick docs writer by benchmark order', async () => {
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const pick = (models) => buildPresetConfig('balanced', {}, { codexModels: [], dshGateways: [{ id: 'gw', models }] }).rules.find(r => r.id === 'docs-dsh');
  assert.equal(pick(['glm-5.3-flash', 'step-5']).model, 'glm-5.3-flash');
  assert.equal(pick(['kimi-k3.1-pro', 'step-5']).model, 'step-5');
  assert.equal(buildPresetConfig('budget').rules.some(r => r.id === 'docs-dsh'), true);
  assert.equal(buildPresetConfig('flagship').rules.some(r => r.id === 'docs-dsh'), false);
});
