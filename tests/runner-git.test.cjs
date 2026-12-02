const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('run file review in a repository subdirectory keeps names and distinguishes restored files from deletions', async t => {
  const { captureGitSnapshot, diffGitSnapshots, runFiles } = await import('../dist/core/git.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-'));
  t.after(() => {
    const makeWritable = (target) => {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        const full = path.join(target, entry.name);
        if (entry.isDirectory()) makeWritable(full);
        else fs.chmodSync(full, 0o666);
      }
    };
    if (fs.existsSync(root)) makeWritable(root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { windowsHide: true });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  const cd = path.join(root, 'nested');
  fs.mkdirSync(cd);
  const tracked = path.join(cd, 'tracked.txt');
  fs.writeFileSync(tracked, 'original\n');
  git('add', '--', 'nested/tracked.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  fs.writeFileSync(tracked, 'edited\n');
  git('config', 'status.relativePaths', 'false');
  const before = await captureGitSnapshot(cd);
  fs.writeFileSync(tracked, 'original\n');
  fs.writeFileSync(path.join(cd, 'new file.txt'), 'new\n');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside\n');
  const after = await captureGitSnapshot(cd);
  const changed_files = diffGitSnapshots(before, after, cd);
  assert.deepEqual(changed_files.sort(), ['?? new file.txt', 'M tracked.txt']);
  const review = await runFiles({ cd, changed_files });
  assert.equal(review.ok, true);
  assert.deepEqual(review.files.map(({ added, deleted }) => [added, deleted]), [[1, 0], [0, 0]]);
});
