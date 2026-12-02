import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { resolveAntigravityConversations } from '../dist/antigravity.js';
import {
  checkForUpdate,
  compareSemver,
  detectInstallMode,
  extractZipEntries,
  installReleaseUpdate,
  isAllowedUpdateUrl,
  parseGithubRelease,
  parseManifestRelease,
  parseSemver,
  parseSha256Sums,
  readUpdateMeta,
  sanitizeReleaseUrl,
} from '../dist/updater.js';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries, { symlinkMode = false, corruptCrc = false } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, rawVal] of entries) {
    const raw = Buffer.isBuffer(rawVal) ? rawVal : Buffer.from(String(rawVal), 'utf8');
    const comp = deflateRawSync(raw);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = corruptCrc ? (crc32(raw) ^ 0xdeadbeef) >>> 0 : crc32(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(symlinkMode ? (0o120777 << 16) >>> 0 : (0o100644 << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeTempDir(prefix) {
  const dir = join(tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeReleaseFiles(version) {
  return [
    ['agy-hub/plugin.json', JSON.stringify({ name: 'agy-hub', version }, null, 2)],
    ['agy-hub/mcp_config.json', JSON.stringify({ mcpServers: { 'agy-hub': { env: { FOO: '1' } } } }, null, 2)],
    ['agy-hub/hooks.json', JSON.stringify({ 'agy-hub-path-guard': { enabled: false, PreToolUse: [] } }, null, 2)],
    ['agy-hub/backends.manifest.json', JSON.stringify({ schema_version: 1, backends: {} })],
    ['agy-hub/package.json', JSON.stringify({ name: 'agy-hub', version, type: 'module' })],
    ['agy-hub/bin/run-node.cjs', '// run-node\n'],
    ['agy-hub/dist/mcp/server.mjs', `// server ${version}\n`],
    ['agy-hub/dist/cli.mjs', `// cli ${version}\n`],
    ['agy-hub/dist/hooks/guard-paths.mjs', `// hook ${version}\n`],
    ['agy-hub/sidecars/agy-hub/sidecar.json', '{"display_name":"Agy Hub"}\n'],
    ['agy-hub/sidecars/agy-hub/package.json', JSON.stringify({ name: 'agy-hub-panel', version })],
    ['agy-hub/sidecars/agy-hub/dist/main.mjs', `// main ${version}\n`],
    ['agy-hub/sidecars/agy-hub/dist/web/app.js', `// app ${version}\n`],
    ['agy-hub/sidecars/agy-hub/web/index.html', '<!doctype html>'],
    ['agy-hub/sidecars/agy-hub/web/styles.css', 'body{}'],
  ];
}

test('updater semver, URL allowlist, release parsing, and SHA256SUMS parsing', () => {
  assert.equal(parseSemver('v1.2.3-beta.1')?.raw, '1.2.3-beta.1');
  assert.equal(compareSemver('0.9.0', '0.8.0'), 1);
  assert.equal(compareSemver('0.8.0', '0.8.0'), 0);
  assert.equal(compareSemver('0.8.0-rc.1', '0.8.0'), -1);

  assert.equal(isAllowedUpdateUrl('https://api.github.com/repos/Aoike123/agy-hub/releases/latest'), true);
  assert.equal(isAllowedUpdateUrl('https://github.com/Aoike123/agy-hub/releases/download/v1.0.0/agy-hub-v1.0.0.zip'), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/some-asset'), true);
  assert.equal(isAllowedUpdateUrl('https://github.com/evil/agy-hub/releases'), false);
  assert.equal(isAllowedUpdateUrl('http://github.com/Aoike123/agy-hub'), false);
  assert.equal(sanitizeReleaseUrl('https://evil.example/x'), 'https://github.com/Aoike123/agy-hub/releases/latest');

  const rel = parseGithubRelease({
    tag_name: 'v1.0.0',
    html_url: 'https://github.com/Aoike123/agy-hub/releases/tag/v1.0.0',
    published_at: '2026-12-01T00:00:00Z',
    body: '## Highlights\n- Added update prompts',
  });
  assert.equal(rel?.latest_version, '1.0.0');
  assert.equal(rel?.notes_summary, 'Highlights');

  const mf = parseManifestRelease({ version: '1.0.1' });
  assert.equal(mf?.latest_version, '1.0.1');
  assert.match(mf?.release_url || '', /Aoike123\/agy-hub\/releases\/tag\/v1\.0\.1/);

  const hex = 'a'.repeat(64);
  const sums = parseSha256Sums(`${hex}  agy-hub-v1.0.0.zip\n`);
  assert.equal(sums.get('agy-hub-v1.0.0.zip'), hex);
});

test('checkForUpdate caches for 6h, falls back to manifest, and respects disabled', async () => {
  const dir = makeTempDir('agy-upd-check');
  try {
    const cachePath = join(dir, 'update-cache.json');
    let calls = 0;
    const now = Date.parse('2026-12-01T10:00:00Z');
    const first = await checkForUpdate({
      updateCachePath: cachePath,
      currentVersion: '0.9.0',
      now,
      fetchJson: async (url) => {
        calls += 1;
        if (url.includes('/releases/latest')) throw new Error('HTTP 404');
        return { name: 'agy-hub', version: '1.0.0' };
      },
    });
    assert.equal(calls, 2);
    assert.equal(first.latest_version, '1.0.0');
    assert.equal(first.update_available, true);
    assert.equal(first.source, 'github_manifest');

    const cached = await checkForUpdate({
      updateCachePath: cachePath,
      currentVersion: '0.9.0',
      now: now + 60_000,
      fetchJson: async () => {
        throw new Error('Should not fetch while fresh');
      },
    });
    assert.equal(cached.latest_version, '1.0.0');
    assert.equal(cached.stale, false);

    const disabled = await checkForUpdate({
      updateCachePath: cachePath,
      currentVersion: '0.9.0',
      now: now + 7 * 3600 * 1000,
      disabled: true,
    });
    assert.equal(disabled.disabled, true);
    assert.equal(readUpdateMeta(cachePath, '1.0.0', now + 60_000).update_available, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractZipEntries validates traversal, symlinks, and CRC-32', () => {
  assert.throws(() => extractZipEntries(buildZip([['agy-hub/../evil.txt', 'x']])), /traversal/i);
  assert.throws(() => extractZipEntries(buildZip([['other/plugin.json', '{}']])), /root prefix/i);
  assert.throws(() => extractZipEntries(buildZip([['agy-hub/link', 'x']], { symlinkMode: true })), /Symlink/i);
  assert.throws(() => extractZipEntries(buildZip([['agy-hub/a.txt', 'hello']], { corruptCrc: true })), /CRC-32/i);
});

test('installReleaseUpdate verifies SHA-256, preserves hooks, cleans obsolete files, and rolls back on error', async () => {
  const dir = makeTempDir('agy-upd-install');
  try {
    const pluginRoot = join(dir, 'plugin');
    const dataDir = join(dir, 'data');
    mkdirSync(join(pluginRoot, 'sidecars', 'agy-hub', 'dist', 'web'), { recursive: true });
    mkdirSync(join(pluginRoot, 'sidecars', 'agy-hub', 'web'), { recursive: true });
    mkdirSync(join(pluginRoot, 'dist', 'mcp'), { recursive: true });
    mkdirSync(join(pluginRoot, 'scripts'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'agy-hub', version: '0.9.0' }), 'utf8');
    writeFileSync(join(pluginRoot, 'sidecars', 'agy-hub', 'dist', 'main.mjs'), '// old\n', 'utf8');
    writeFileSync(join(pluginRoot, 'sidecars', 'agy-hub', 'dist', 'obsolete.mjs'), '// stale\n', 'utf8');
    writeFileSync(
      join(pluginRoot, 'hooks.json'),
      JSON.stringify({ 'agy-hub-path-guard': { enabled: true, PreToolUse: [] } }),
      'utf8'
    );
    writeFileSync(
      join(pluginRoot, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'agy-hub': { env: { AGY_CODEX_WSL: '1' } } } }),
      'utf8'
    );

    assert.equal(detectInstallMode(pluginRoot).can_self_update, true);

    const zipBuf = buildZip(makeReleaseFiles('1.0.0'));
    const zipHash = createHash('sha256').update(zipBuf).digest('hex');
    const sumsText = `${zipHash}  agy-hub-v1.0.0.zip\n`;

    const stages = [];
    const res = await installReleaseUpdate({
      rootDir: pluginRoot,
      dataDir,
      updateCachePath: join(dataDir, 'update-cache.json'),
      currentVersion: '0.9.0',
      targetVersion: '1.0.0',
      fetchBuffer: async (url) => {
        if (url.endsWith('SHA256SUMS.txt')) return Buffer.from(sumsText, 'utf8');
        if (url.endsWith('agy-hub-v1.0.0.zip')) return zipBuf;
        throw new Error(`Unexpected URL: ${url}`);
      },
      onProgress: (p) => stages.push(p.stage),
    });

    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.version, '1.0.0');
    assert.equal(existsSync(join(pluginRoot, 'sidecars', 'agy-hub', 'dist', 'obsolete.mjs')), false);
    assert.ok(stages.includes('verifying') && stages.includes('installing') && stages.includes('restarting'));

    const hooksAfter = JSON.parse(readFileSync(join(pluginRoot, 'hooks.json'), 'utf8'));
    assert.equal(hooksAfter['agy-hub-path-guard'].enabled, true);
    const mcpAfter = JSON.parse(readFileSync(join(pluginRoot, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcpAfter.mcpServers['agy-hub'].env, { FOO: '1' });

    // Verify rollback restores plugin.json and existing files when write fails mid-flight
    const zipBuf2 = buildZip(makeReleaseFiles('1.0.1'));
    const zipHash2 = createHash('sha256').update(zipBuf2).digest('hex');
    await assert.rejects(
      () =>
        installReleaseUpdate({
          rootDir: pluginRoot,
          dataDir,
          updateCachePath: join(dataDir, 'update-cache.json'),
          currentVersion: '1.0.0',
          targetVersion: '1.0.1',
          fetchBuffer: async (url) => (
            url.endsWith('SHA256SUMS.txt')
              ? Buffer.from(`${zipHash2}  agy-hub-v1.0.1.zip\n`, 'utf8')
              : zipBuf2
          ),
          writeFile: async (dest, data, seq) => {
            if (seq === 3) throw new Error('disk full');
            writeFileSync(dest, data);
          },
        }),
      /disk full/
    );
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.0.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveAntigravityConversations resolves local JSON, parent chains, and SDK metadata in isolation', async () => {
  const dir = makeTempDir('agy-conv-resolve');
  try {
    writeFileSync(
      join(dir, 'conversations.json'),
      JSON.stringify({
        'conv-root': { title: 'Upgrade Agy Hub Panel', project_name: 'agy-hub' },
        'conv-sub': { title: 'Backend worker', parent_conversation_id: 'conv-root' },
      }),
      'utf8'
    );

    const resolved = await resolveAntigravityConversations(['conv-sub', 'conv-sdk'], {
      dataDir: dir,
      env: { AGY_HUB_DATA_DIR: dir },
      getMetadata: async (cid) => (
        cid === 'conv-sdk' ? { title: 'SDK Chat Title', projectName: 'demo-proj' } : null
      ),
    });

    assert.equal(resolved['conv-sub'].root_conversation_id, 'conv-root');
    assert.equal(resolved['conv-sub'].is_subagent, true);
    assert.equal(resolved['conv-sub'].project_name, 'agy-hub');
    assert.equal(resolved['conv-root'].title, 'Upgrade Agy Hub Panel');
    assert.equal(resolved['conv-sdk'].title, 'SDK Chat Title');
    assert.equal(resolved['conv-sdk'].project_name, 'demo-proj');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
