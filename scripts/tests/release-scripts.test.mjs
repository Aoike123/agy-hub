import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import {
  buildRelease,
  TOP_DIR,
} from '../dist/build-release.mjs';
import {
  parseAutoPushArgs,
  runAutoPush,
} from '../dist/auto-push.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const AUTO_PUSH_MJS = join(ROOT, 'scripts', 'dist', 'auto-push.mjs');

function parseZipEntries(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'Missing PKZIP EOCD signature');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const map = new Map();
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, 'Invalid central directory signature');
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, `Invalid local header for ${name}`);
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compBuf = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? compBuf : inflateRawSync(compBuf);
    assert.equal(data.length, uncompSize, `Size mismatch for ${name}`);
    map.set(name, data);
  }
  return map;
}

function runGit(args, cwd) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stdout}\n${r.stderr}`);
  return (r.stdout || '').trim();
}

function createTempRepoWithBareRemote(baseDir, { dirty = false, detached = false, addRemote = true } = {}) {
  const bareDir = join(baseDir, 'remote.git');
  const workDir = join(baseDir, 'repo');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  runGit(['init', '--bare', bareDir], baseDir);
  runGit(['init', '-b', 'main'], workDir);
  runGit(['config', 'user.email', 'test@example.com'], workDir);
  runGit(['config', 'user.name', 'Test User'], workDir);

  writeFileSync(join(workDir, 'README.md'), '# temp repo\n', 'utf8');
  writeFileSync(
    join(workDir, 'hooks.json'),
    JSON.stringify({ 'agy-hub-path-guard': { enabled: false } }, null, 2),
    'utf8',
  );
  writeFileSync(
    join(workDir, 'plugin.json'),
    JSON.stringify({ name: 'agy-hub', version: '1.0.0' }, null, 2),
    'utf8',
  );
  runGit(['add', '-A'], workDir);
  runGit(['commit', '-m', 'init'], workDir);

  if (addRemote) {
    runGit(['remote', 'add', 'origin', bareDir], workDir);
  }
  if (detached) {
    runGit(['checkout', '--detach', 'HEAD'], workDir);
  }
  if (dirty) {
    writeFileSync(join(workDir, 'dirty.txt'), 'uncommitted change\n', 'utf8');
  }
  return { bareDir, workDir };
}

test('buildRelease packages exact runtime allowlist and valid SHA256SUMS.txt', () => {
  const tmpOut = mkdtempSync(join(tmpdir(), 'agy-hub-rel-'));
  try {
    const res = buildRelease(ROOT, tmpOut);
    assert.ok(existsSync(res.genericPath));
    assert.ok(existsSync(res.versionedPath));
    assert.ok(existsSync(res.sumsPath));

    const zipBuf = readFileSync(res.genericPath);
    const versionedBuf = readFileSync(res.versionedPath);
    assert.equal(Buffer.compare(zipBuf, versionedBuf), 0);

    const actualSha = createHash('sha256').update(zipBuf).digest('hex');
    assert.equal(actualSha, res.hash);
    const sums = readFileSync(res.sumsPath, 'utf8');
    assert.ok(sums.includes(`${actualSha}  agy-hub.zip`));
    assert.ok(sums.includes(`${actualSha}  agy-hub-v${res.version}.zip`));

    const entries = parseZipEntries(zipBuf);
    const required = [
      `${TOP_DIR}/plugin.json`,
      `${TOP_DIR}/mcp_config.json`,
      `${TOP_DIR}/hooks.json`,
      `${TOP_DIR}/backends.manifest.json`,
      `${TOP_DIR}/package.json`,
      `${TOP_DIR}/README.md`,
      `${TOP_DIR}/LICENSE`,
      `${TOP_DIR}/docs/README_EN.md`,
      `${TOP_DIR}/bin/run-node.cjs`,
      `${TOP_DIR}/assets/logo.svg`,
      `${TOP_DIR}/rules/AGENTS.md`,
      `${TOP_DIR}/skills/delegate/SKILL.md`,
      `${TOP_DIR}/skills/dsh/SKILL.md`,
      `${TOP_DIR}/skills/codex/SKILL.md`,
      `${TOP_DIR}/skills/teamwork/SKILL.md`,
      `${TOP_DIR}/dist/mcp/server.mjs`,
      `${TOP_DIR}/dist/cli.mjs`,
      `${TOP_DIR}/dist/hooks/guard-paths.mjs`,
      `${TOP_DIR}/scripts/sync-plugin.ps1`,
      `${TOP_DIR}/scripts/install.ps1`,
      `${TOP_DIR}/scripts/install.sh`,
      `${TOP_DIR}/scripts/dist/build-release.mjs`,
      `${TOP_DIR}/scripts/dist/auto-push.mjs`,
      `${TOP_DIR}/sidecars/agy-hub/sidecar.json`,
      `${TOP_DIR}/sidecars/agy-hub/package.json`,
      `${TOP_DIR}/sidecars/agy-hub/dist/main.mjs`,
      `${TOP_DIR}/sidecars/agy-hub/dist/web/app.js`,
      `${TOP_DIR}/sidecars/agy-hub/dist/web/views/controls.js`,
      `${TOP_DIR}/sidecars/agy-hub/web/index.html`,
      `${TOP_DIR}/sidecars/agy-hub/web/styles.css`,
    ];
    for (const rel of required) {
      assert.ok(entries.has(rel), `Missing required ZIP entry: ${rel}`);
    }

    for (const key of entries.keys()) {
      assert.equal(
        /(^|\/)(\.venv|\.git|tests|\.pytest_cache|__pycache__|node_modules|agents|runtimes)(\/|$)/.test(key),
        false,
        `Forbidden dev, bundled CLI, or custom agent dir in ZIP: ${key}`,
      );
      assert.equal(
        key.endsWith('.py') || key.endsWith('.ts'),
        false,
        `Forbidden Python or raw TS source file in ZIP: ${key}`,
      );
      assert.equal(
        key.startsWith(`${TOP_DIR}/scripts/src/`) ||
          key === `${TOP_DIR}/scripts/tsconfig.json` ||
          key === `${TOP_DIR}/scripts/build-scripts.mjs` ||
          key === `${TOP_DIR}/scripts/run-tests.mjs`,
        false,
        `Forbidden scripts dev file in ZIP: ${key}`,
      );
      assert.equal(
        key.startsWith(`${TOP_DIR}/sidecars/agy-hub/src/`) ||
          key.startsWith(`${TOP_DIR}/sidecars/agy-hub/scripts/`),
        false,
        `Forbidden sidecar dev file in ZIP: ${key}`,
      );
    }

    const hooksInsideZip = JSON.parse(entries.get(`${TOP_DIR}/hooks.json`).toString('utf8'));
    assert.equal(hooksInsideZip['agy-hub-path-guard'].enabled, false);
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('buildRelease supports options object signature and fails closed on invalid manifest/sentinel', () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'agy-hub-rel-err-'));
  try {
    const fakeRoot = join(tmpBase, 'root');
    const out1 = join(tmpBase, 'out1');
    mkdirSync(fakeRoot, { recursive: true });
    for (const rel of [
      'plugin.json',
      'mcp_config.json',
      'hooks.json',
      'backends.manifest.json',
      'package.json',
      'bin/run-node.cjs',
      'dist',
      'sidecars/agy-hub/sidecar.json',
      'sidecars/agy-hub/package.json',
      'sidecars/agy-hub/dist',
      'sidecars/agy-hub/web/index.html',
      'sidecars/agy-hub/web/styles.css',
    ]) {
      const src = join(ROOT, rel);
      const dst = join(fakeRoot, rel);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true });
    }

    const resObj = buildRelease({ rootDir: fakeRoot, outDir: out1 });
    assert.ok(existsSync(resObj.genericPath));

    // Enabled hooks.json must fail closed
    writeFileSync(
      join(fakeRoot, 'hooks.json'),
      JSON.stringify({ 'agy-hub-path-guard': { enabled: true } }),
      'utf8',
    );
    assert.throws(() => buildRelease(fakeRoot, join(tmpBase, 'out2')), /enabled must be false/);

    // Missing dist/main.mjs must fail closed
    writeFileSync(
      join(fakeRoot, 'hooks.json'),
      JSON.stringify({ 'agy-hub-path-guard': { enabled: false } }),
      'utf8',
    );
    rmSync(join(fakeRoot, 'sidecars', 'agy-hub', 'dist', 'main.mjs'));
    assert.throws(() => buildRelease(fakeRoot, join(tmpBase, 'out3')), /Missing or empty/);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('auto-push defaults to --dry-run and never pushes to remote', () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'agy-codex-ap-dry-'));
  try {
    const { bareDir, workDir } = createTempRepoWithBareRemote(tmpBase, { dirty: true });
    const env = { ...process.env };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';

    const r = spawnSync(process.execPath, [AUTO_PUSH_MJS], {
      cwd: workDir,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 0, `auto-push default dry-run failed: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[dry-run\]/);
    const remoteRefs = runGit(['ls-remote', bareDir], tmpBase);
    assert.equal(remoteRefs, '', 'Dry-run must never push refs to bare remote');
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('auto-push --execute fails closed on dirty tree, detached HEAD, missing remote, and enabled hooks.json', () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'agy-codex-ap-fail-'));
  try {
    const dirtyRepo = createTempRepoWithBareRemote(join(tmpBase, 'dirty'), { dirty: true });
    assert.throws(
      () => runAutoPush(parseAutoPushArgs(['--execute', '--skip-checks'], dirtyRepo.workDir)),
      /dirty working tree/,
    );
    assert.equal(runGit(['ls-remote', dirtyRepo.bareDir], tmpBase), '');

    const detachedRepo = createTempRepoWithBareRemote(join(tmpBase, 'detached'), { detached: true });
    assert.throws(
      () => runAutoPush(parseAutoPushArgs(['--execute', '--skip-checks'], detachedRepo.workDir)),
      /detached/,
    );

    const noRemoteRepo = createTempRepoWithBareRemote(join(tmpBase, 'noremote'), { addRemote: false });
    assert.throws(
      () => runAutoPush(parseAutoPushArgs(['--execute', '--skip-checks'], noRemoteRepo.workDir)),
      /remote 'origin' is not configured/,
    );

    const enabledHookRepo = createTempRepoWithBareRemote(join(tmpBase, 'hook'));
    writeFileSync(
      join(enabledHookRepo.workDir, 'hooks.json'),
      JSON.stringify({ 'agy-hub-path-guard': { enabled: true } }),
      'utf8',
    );
    runGit(['add', 'hooks.json'], enabledHookRepo.workDir);
    runGit(['commit', '-m', 'enable hook'], enabledHookRepo.workDir);
    assert.throws(
      () => runAutoPush(parseAutoPushArgs(['--execute', '--skip-checks'], enabledHookRepo.workDir)),
      /hooks\.json/,
    );
    assert.equal(runGit(['ls-remote', enabledHookRepo.bareDir], tmpBase), '');
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('auto-push --execute --skip-checks pushes clean repo + optional commit/tag to isolated bare remote', () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'agy-codex-ap-ok-'));
  try {
    const { bareDir, workDir } = createTempRepoWithBareRemote(tmpBase, { dirty: true });
    const res = runAutoPush(
      parseAutoPushArgs(
        ['--execute', '--skip-checks', '--commit', 'chore: release prep', '--tag', 'v0.8.0-test'],
        workDir,
      ),
    );
    assert.equal(res.dryRun, false);
    assert.equal(res.pushed, true);
    assert.equal(res.committed, true);
    assert.equal(res.tag, 'v0.8.0-test');

    const remoteRefs = runGit(['ls-remote', bareDir], tmpBase);
    assert.match(remoteRefs, /refs\/heads\/main/);
    assert.match(remoteRefs, /refs\/tags\/v0\.8\.0-test/);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});
