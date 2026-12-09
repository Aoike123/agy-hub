const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    const makeWritable = (target) => {
      if (!fs.existsSync(target)) return;
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        const full = path.join(target, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) makeWritable(full);
        else fs.chmodSync(full, 0o666);
      }
    };
    makeWritable(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

function initGitRepo(t, { commitInitial = true } = {}) {
  const repo = makeTempDir(t, 'agy-wt-repo-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  if (commitInitial) {
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.venv/\n');
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core', 'app.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
    git('add', '--', '.gitignore', 'src/core/app.ts', 'README.md');
    git('commit', '-qm', 'initial');
  }
  return { repo, git };
}

test('paths exports getWavesDirPath and getWorktreesDirPath', async () => {
  const { getWavesDirPath, getWorktreesDirPath } = await import('../dist/core/paths.js');
  const base = path.resolve('/tmp/agy-hub-data');
  assert.equal(getWavesDirPath(base), path.join(base, 'waves'));
  assert.equal(getWorktreesDirPath(base), path.join(base, 'worktrees'));
});

test('createWorkerWorktree falls back on non-git dir and unborn HEAD', async (t) => {
  const { createWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = makeTempDir(t, 'agy-wt-data-');
  const nonGitDir = makeTempDir(t, 'agy-wt-nongit-');

  const resNonGit = await createWorkerWorktree({
    dataDir,
    repoCd: nonGitDir,
    waveId: 'wave-1',
    workerName: 'worker-a',
  });
  assert.equal(resNonGit.ok, false);
  assert.ok(resNonGit.fallbackReason.length > 0);

  const { repo: unbornRepo } = initGitRepo(t, { commitInitial: false });
  const resUnborn = await createWorkerWorktree({
    dataDir,
    repoCd: unbornRepo,
    waveId: 'wave-1',
    workerName: 'worker-a',
  });
  assert.equal(resUnborn.ok, false);
  assert.ok(resUnborn.fallbackReason.length > 0);
});

test('createWorkerWorktree syncs dirty tracked and untracked files without mutating main HEAD', async (t) => {
  const { createWorkerWorktree, removeWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = makeTempDir(t, 'agy-wt-data-');
  const { repo, git } = initGitRepo(t);
  const mainHeadBefore = git('rev-parse', 'HEAD').trim();

  // Dirty tracked modification + untracked regular file + oversized untracked file (>10MiB)
  fs.writeFileSync(path.join(repo, 'src', 'core', 'app.ts'), 'export const v = 2;\n');
  fs.writeFileSync(path.join(repo, 'src', 'core', 'extra.ts'), 'export const extra = true;\n');
  fs.writeFileSync(path.join(repo, 'ignored-large.bin'), Buffer.alloc(10 * 1024 * 1024 + 1, 0x41));

  const created = await createWorkerWorktree({
    dataDir,
    repoCd: repo,
    waveId: 'wave-dirty',
    workerName: 'dev-1',
  });
  assert.equal(created.ok, true);
  const { handle } = created;

  assert.equal(git('rev-parse', 'HEAD').trim(), mainHeadBefore);
  assert.notEqual(handle.base_commit, mainHeadBefore);
  assert.equal(
    fs.readFileSync(path.join(handle.worktree_path, 'src', 'core', 'app.ts'), 'utf8'),
    'export const v = 2;\n',
  );
  assert.equal(
    fs.readFileSync(path.join(handle.worktree_path, 'src', 'core', 'extra.ts'), 'utf8'),
    'export const extra = true;\n',
  );
  assert.equal(fs.existsSync(path.join(handle.worktree_path, 'ignored-large.bin')), false);
  assert.equal(fs.existsSync(handle.meta_path), true);

  await removeWorkerWorktree(handle);
});

test('junction linking preserves main node_modules sentinel across discard and merge', async (t) => {
  const {
    createWorkerWorktree,
    getWorktreeChanges,
    mergeWorkerWorktree,
    removeWorkerWorktree,
  } = await import('../dist/core/worktree.js');
  const dataDir = makeTempDir(t, 'agy-wt-data-');
  const { repo } = initGitRepo(t);

  const nmDir = path.join(repo, 'node_modules');
  fs.mkdirSync(path.join(nmDir, 'pkg'), { recursive: true });
  const sentinelPath = path.join(nmDir, 'sentinel.txt');
  fs.writeFileSync(sentinelPath, 'keep-me\n');

  // Empty non-ignored venv dir exercises the non-ignored exclude pathspec in stageWorktreeChanges
  const venvDir = path.join(repo, 'venv');
  fs.mkdirSync(venvDir, { recursive: true });

  // 1. Discard path
  const c1 = await createWorkerWorktree({
    dataDir,
    repoCd: repo,
    waveId: 'wave-junc-1',
    workerName: 'w1',
  });
  assert.equal(c1.ok, true);
  assert.deepEqual(c1.handle.linked_deps, ['node_modules', 'venv']);
  const linkedPath1 = path.join(c1.handle.worktree_path, 'node_modules');
  assert.equal(fs.lstatSync(linkedPath1).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(linkedPath1, 'sentinel.txt'), 'utf8'), 'keep-me\n');

  await removeWorkerWorktree(c1.handle);
  assert.equal(fs.existsSync(c1.handle.worktree_path), false);
  assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'keep-me\n');
  assert.equal(fs.existsSync(venvDir), true);

  // 2. Merge path (and ensure node_modules is excluded from changes/merge)
  const c2 = await createWorkerWorktree({
    dataDir,
    repoCd: repo,
    waveId: 'wave-junc-2',
    workerName: 'w2',
  });
  assert.equal(c2.ok, true);
  fs.writeFileSync(path.join(c2.handle.worktree_path, 'src', 'core', 'app.ts'), 'export const v = 99;\n');

  const changes = await getWorktreeChanges(c2.handle);
  assert.deepEqual(changes.changed_files, ['M src/core/app.ts']);

  const merged = await mergeWorkerWorktree(c2.handle);
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.merged_files, ['M src/core/app.ts']);
  assert.equal(fs.existsSync(c2.handle.worktree_path), false);
  assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'keep-me\n');
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'core', 'app.ts'), 'utf8'), 'export const v = 99;\n');
});

test('getWorktreeChanges reports isolated M/A/D diff and respects maxDiffBytes truncation', async (t) => {
  const { createWorkerWorktree, getWorktreeChanges, removeWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = makeTempDir(t, 'agy-wt-data-');
  const { repo } = initGitRepo(t);

  const created = await createWorkerWorktree({
    dataDir,
    repoCd: repo,
    waveId: 'wave-diff',
    workerName: 'worker-diff',
  });
  assert.equal(created.ok, true);
  const { handle } = created;

  fs.writeFileSync(path.join(handle.worktree_path, 'src', 'core', 'app.ts'), 'export const v = 42;\n' + 'x'.repeat(500) + '\n');
  fs.writeFileSync(path.join(handle.worktree_path, 'src', 'core', 'added.ts'), 'export const added = 1;\n');
  fs.unlinkSync(path.join(handle.worktree_path, 'README.md'));

  // Main repo remains untouched
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'core', 'app.ts'), 'utf8'), 'export const v = 1;\n');
  assert.equal(fs.existsSync(path.join(repo, 'src', 'core', 'added.ts')), false);
  assert.equal(fs.existsSync(path.join(repo, 'README.md')), true);

  const full = await getWorktreeChanges(handle);
  assert.deepEqual(full.changed_files.sort(), [
    'A src/core/added.ts',
    'D README.md',
    'M src/core/app.ts',
  ]);
  assert.equal(full.truncated, false);
  assert.match(full.diff, /export const v = 42;/);

  const capped = await getWorktreeChanges(handle, 120);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.diff) <= 120);

  await removeWorkerWorktree(handle);
});

test('checkScopeViolations handles prefixes, exact files, globs, normalization, and win32 case', async () => {
  const { checkScopeViolations } = await import('../dist/core/worktree.js');

  assert.deepEqual(checkScopeViolations(['M src/anything.ts']), []);
  assert.deepEqual(checkScopeViolations(['M src/anything.ts'], []), []);

  const changed = [
    'M ./src/core/worktree.ts',
    'A src/core/sub/helper.ts',
    'M src/core-extra/other.ts',
    'A tests/worktree.test.cjs',
    'D docs/guide.md',
    '... (+2 more)',
  ];

  const violations = checkScopeViolations(changed, [
    './src/core/',
    'tests/*.test.cjs',
    'docs/?.md',
  ]);
  assert.deepEqual(violations, ['M src/core-extra/other.ts', 'D docs/guide.md']);

  assert.deepEqual(
    checkScopeViolations(['M src/core/sub/deep/file.ts', 'M src/other.ts'], ['src/**/*.ts']),
    [],
  );

  if (process.platform === 'win32') {
    assert.deepEqual(
      checkScopeViolations(['M SRC/Core/Worktree.ts'], ['src/core/worktree.ts']),
      [],
    );
  }
});

test('mergeWorkerWorktree applies changes cleanly and rejects conflicts without mutating main repo', async (t) => {
  const { createWorkerWorktree, mergeWorkerWorktree, removeWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = makeTempDir(t, 'agy-wt-data-');
  const { repo } = initGitRepo(t);

  // Empty diff merge cleans up worktree
  const emptyRes = await createWorkerWorktree({
    dataDir,
    repoCd: repo,
    waveId: 'wave-merge-empty',
    workerName: 'empty',
  });
  assert.equal(emptyRes.ok, true);
  const emptyMerge = await mergeWorkerWorktree(emptyRes.handle);
  assert.deepEqual(emptyMerge, { ok: true, merged_files: [] });
  assert.equal(fs.existsSync(emptyRes.handle.worktree_path), false);
  assert.equal(fs.existsSync(emptyRes.handle.meta_path), false);

  // Conflict rejection
  const c1 = await createWorkerWorktree({
    dataDir,
    repoCd: repo,
    waveId: 'wave-conflict',
    workerName: 'w1',
  });
  assert.equal(c1.ok, true);

  fs.writeFileSync(path.join(c1.handle.worktree_path, 'src', 'core', 'app.ts'), 'export const v = 100;\n');
  fs.writeFileSync(path.join(c1.handle.worktree_path, 'src', 'core', 'new-file.ts'), 'export const n = 1;\n');

  // Main repo diverges on the same line
  fs.writeFileSync(path.join(repo, 'src', 'core', 'app.ts'), 'export const v = 200;\n');

  const conflictRes = await mergeWorkerWorktree(c1.handle);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.error_code, 'merge_conflict');
  assert.ok(conflictRes.conflicts.includes('M src/core/app.ts'));

  // Main repo must remain unmutated, patch file cleaned, worktree preserved
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'core', 'app.ts'), 'utf8'), 'export const v = 200;\n');
  assert.equal(fs.existsSync(path.join(repo, 'src', 'core', 'new-file.ts')), false);
  assert.equal(fs.existsSync(`${c1.handle.meta_path}.patch`), false);
  assert.equal(fs.existsSync(c1.handle.worktree_path), true);

  await removeWorkerWorktree(c1.handle);
});

test('cleanupStaleWorktrees removes stale unprotected waves and preserves protected or fresh waves', async (t) => {
  const { cleanupStaleWorktrees, createWorkerWorktree, removeWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = makeTempDir(t, 'agy-wt-data-');
  const { repo } = initGitRepo(t);

  const nmDir = path.join(repo, 'node_modules');
  fs.mkdirSync(nmDir, { recursive: true });
  const sentinelPath = path.join(nmDir, 'sentinel.txt');
  fs.writeFileSync(sentinelPath, 'intact\n');

  const stale = await createWorkerWorktree({ dataDir, repoCd: repo, waveId: 'wave-stale', workerName: 'w1' });
  const protectedWt = await createWorkerWorktree({ dataDir, repoCd: repo, waveId: 'wave-protected', workerName: 'w1' });
  const fresh = await createWorkerWorktree({ dataDir, repoCd: repo, waveId: 'wave-fresh', workerName: 'w1' });
  assert.equal(stale.ok && protectedWt.ok && fresh.ok, true);

  const oldIso = new Date(Date.now() - 120_000).toISOString();
  for (const h of [stale.handle, protectedWt.handle]) {
    const meta = JSON.parse(fs.readFileSync(h.meta_path, 'utf8'));
    meta.created_at = oldIso;
    fs.writeFileSync(h.meta_path, JSON.stringify(meta, null, 2));
  }

  const removed = await cleanupStaleWorktrees(dataDir, new Set(['wave-protected']), Date.now() - 60_000);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(stale.handle.worktree_path), false);
  assert.equal(fs.existsSync(stale.handle.meta_path), false);
  assert.equal(fs.existsSync(protectedWt.handle.worktree_path), true);
  assert.equal(fs.existsSync(fresh.handle.worktree_path), true);
  assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'intact\n');

  await removeWorkerWorktree(protectedWt.handle);
  await removeWorkerWorktree(fresh.handle);
});
