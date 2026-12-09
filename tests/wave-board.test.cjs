const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

function tempDir(t, prefix = 'agy-wave-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'src.txt'), 'base\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('validateWorkerName rejects invalid/reserved names and case-insensitive collisions', async () => {
  const { validateWorkerName } = await import('../dist/core/wave-board.js');
  assert.equal(validateWorkerName('api-dev').ok, true);
  assert.equal(validateWorkerName('worker_1').ok, true);
  assert.equal(validateWorkerName('').ok, false);
  assert.equal(validateWorkerName('-bad').ok, false);
  assert.equal(validateWorkerName('bad name').ok, false);
  assert.equal(validateWorkerName('all').ok, false);
  assert.equal(validateWorkerName('HOST').ok, false);
  assert.equal(validateWorkerName('Api-Dev', ['api-dev']).ok, false);
  assert.equal(validateWorkerName('ui-dev', ['api-dev']).ok, true);
});

test('createWave, resolveWaveId, and latest.json LRU cap at 200 entries', async t => {
  const { createWave, readWave, resolveWaveId, updateWave } = await import('../dist/core/wave-board.js');
  const dataDir = tempDir(t);
  const wsA = tempDir(t, 'agy-ws-a-');
  const wsB = tempDir(t, 'agy-ws-b-');

  for (let i = 0; i < 205; i += 1) {
    createWave(dataDir, {
      wave_id: `wave-lru-${String(i).padStart(3, '0')}`,
      conversation_id: `conv-${i}`,
      base_cd: wsA,
      workers: {
        [`w${i}`]: {
          name: `w${i}`, latest_run_id: `run-${i}`, run_ids: [`run-${i}`],
          session_id: '', workspace: 'inherit', effective_cd: wsA,
          worktree_status: 'none', last_status: 'running',
        },
      },
    });
  }

  const latest = JSON.parse(readFileSync(join(dataDir, 'waves', 'latest.json'), 'utf8'));
  assert.equal(Object.keys(latest.by_conversation).length, 200);
  assert.equal(latest.by_conversation['conv-0'], undefined);
  assert.equal(latest.by_conversation['conv-204'], 'wave-lru-204');
  assert.equal(latest.latest, 'wave-lru-204');

  const wB = createWave(dataDir, {
    conversation_id: 'conv-b',
    base_cd: wsB,
    workers: {
      reviewer: {
        name: 'reviewer', latest_run_id: 'run-b', run_ids: ['run-b'],
        session_id: '', workspace: 'inherit', effective_cd: wsB,
        worktree_status: 'none', last_status: 'running',
      },
    },
  });
  updateWave(dataDir, wB.wave_id, (w) => { w.goal = 'Review wave'; });
  assert.equal(readWave(dataDir, wB.wave_id).goal, 'Review wave');
  assert.equal(resolveWaveId(dataDir, { conversation_id: 'conv-b' }), wB.wave_id);
  assert.equal(resolveWaveId(dataDir, { cd: wsB }), wB.wave_id);
  assert.equal(resolveWaveId(dataDir, { worker_name: 'Reviewer' }), wB.wave_id);
  assert.equal(resolveWaveId(dataDir, { worker_name: 'w0' }), 'wave-lru-000');
});

test('appendBoardPost, readBoardPosts, and syncWaveFromRuns sync terminal runs idempotently', async t => {
  const { appendBoardPost, createWave, readBoardPosts, readWave, syncWaveFromRuns } = await import('../dist/core/wave-board.js');
  const { createWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = tempDir(t);
  const repoDir = tempDir(t, 'agy-repo-');
  initGitRepo(repoDir);

  const wt = await createWorkerWorktree({ dataDir, repoCd: repoDir, waveId: 'wave-sync-1', workerName: 'impl' });
  assert.equal(wt.ok, true);
  writeFileSync(join(wt.handle.worktree_path, 'src.txt'), 'updated\n', 'utf8');
  writeFileSync(join(wt.handle.worktree_path, 'outside.txt'), 'leak\n', 'utf8');

  createWave(dataDir, {
    wave_id: 'wave-sync-1',
    base_cd: repoDir,
    workers: {
      impl: {
        name: 'impl',
        latest_run_id: 'run-impl-1',
        run_ids: ['run-impl-1'],
        session_id: '',
        workspace: 'worktree',
        effective_cd: wt.handle.worktree_path,
        worktree: wt.handle,
        worktree_status: 'active',
        allowed_paths: ['src.txt'],
        last_status: 'running',
      },
    },
  });

  const p1 = appendBoardPost(dataDir, 'wave-sync-1', { author: 'host', kind: 'brief', to: 'impl', text: 'go' });
  assert.equal(p1.seq, 1);

  mkdirSync(join(dataDir, 'runs'), { recursive: true });
  writeFileSync(join(dataDir, 'runs', 'run-impl-1.final.md'), 'Implemented changes cleanly.', 'utf8');
  writeFileSync(join(dataDir, 'history.jsonl'), JSON.stringify({
    schema_version: 1,
    event: 'run.finished',
    run_id: 'run-impl-1',
    timestamp: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    duration_ms: 420,
    status: 'completed',
    source: 'delegate',
    backend: 'dsh',
    gateway_id: 'chat',
    protocol: 'openai-completions',
    title: 'impl',
    prompt_preview: 'go',
    cd: wt.handle.worktree_path,
    conversation_id: '',
    session_id: 'sess-impl-1',
    parent_session_id: '',
    is_continuation: false,
    mode: 'exec',
    model: 'deepseek-v4',
    reasoning_effort: '',
    sandbox: 'workspace-write',
    changed_files: [],
    changed_files_count: 0,
    summary: 'short',
    error: '',
    events_file: 'runs/run-impl-1.jsonl',
  }) + '\n', 'utf8');

  const synced = await syncWaveFromRuns(dataDir, 'wave-sync-1');
  const w = synced.workers.impl;
  assert.equal(w.last_status, 'completed');
  assert.equal(w.session_id, 'sess-impl-1');
  assert.equal(w.last_summary, 'Implemented changes cleanly.');
  assert.ok(w.last_changed_files.some((f) => f.endsWith('src.txt')));
  assert.ok(w.last_scope_violations.some((f) => f.endsWith('outside.txt')));
  assert.equal(w.last_done_seq, 2);

  // Repeating syncWaveFromRuns must not append duplicate board posts.
  await syncWaveFromRuns(dataDir, 'wave-sync-1');
  const posts = readBoardPosts(dataDir, 'wave-sync-1');
  assert.equal(posts.length, 2);
  assert.equal(posts[1].kind, 'done');
  assert.equal(readBoardPosts(dataDir, 'wave-sync-1', { since: 1 }).length, 1);
  assert.equal(readWave(dataDir, 'wave-sync-1').head_seq, 2);
});

test('buildWorkerPromptPack returns bare prompt verbatim and caps context/fromRefs when packed', async t => {
  const { appendBoardPost, buildWorkerPromptPack, createWave, formatWaveSummaryBudget } = await import('../dist/core/wave-board.js');
  const { createWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = tempDir(t);
  const parentDir = tempDir(t, 'agy-pack-');
  const repoDir = join(parentDir, 'repo');
  mkdirSync(repoDir);
  initGitRepo(repoDir);
  writeFileSync(join(parentDir, 'secret.txt'), 'DO_NOT_LEAK', 'utf8');
  writeFileSync(join(repoDir, 'spec.md'), 'Spec body: ' + 'A'.repeat(20_000), 'utf8');

  const bareWave = createWave(dataDir, {
    wave_id: 'wave-bare',
    base_cd: repoDir,
    workers: {
      solo: {
        name: 'solo', latest_run_id: 'r0', run_ids: ['r0'], session_id: '',
        workspace: 'inherit', effective_cd: repoDir, worktree_status: 'none', last_status: 'running',
      },
    },
  });
  const verbatim = await buildWorkerPromptPack({
    dataDir,
    wave: bareWave,
    worker: bareWave.workers.solo,
    taskPrompt: 'Do one simple thing.',
  });
  assert.equal(verbatim, 'Do one simple thing.');

  const wt = await createWorkerWorktree({ dataDir, repoCd: repoDir, waveId: 'wave-packed', workerName: 'dev' });
  assert.equal(wt.ok, true);
  writeFileSync(join(wt.handle.worktree_path, 'big.txt'), 'B'.repeat(20_000) + '\n', 'utf8');

  const packedWave = createWave(dataDir, {
    wave_id: 'wave-packed',
    base_cd: repoDir,
    goal: 'Build and review',
    contract: 'Keep API clean',
    context_files: ['../secret.txt', 'spec.md'],
    workers: {
      dev: {
        name: 'dev', latest_run_id: 'r1', run_ids: ['r1'], session_id: '',
        workspace: 'worktree', effective_cd: wt.handle.worktree_path, worktree: wt.handle,
        worktree_status: 'active', last_status: 'completed', last_summary: 'Dev done.',
      },
      rev: {
        name: 'rev', latest_run_id: 'r2', run_ids: ['r2'], session_id: '',
        workspace: 'inherit', effective_cd: repoDir, worktree_status: 'none',
        allowed_paths: ['spec.md'], last_status: 'running', last_summary: 'Prior rev notes.',
      },
    },
  });
  appendBoardPost(dataDir, 'wave-packed', { author: 'host', kind: 'note', text: 'Contract frozen' });

  const packed = await buildWorkerPromptPack({
    dataDir,
    wave: packedWave,
    worker: packedWave.workers.rev,
    taskPrompt: 'Review dev changes.',
    fromRefs: ['#1', 'dev'],
    sessionResetFallback: true,
  });

  assert.match(packed, /## Wave Context/);
  assert.match(packed, /## Context Files/);
  assert.match(packed, /outside workspace root/);
  assert.ok(!packed.includes('DO_NOT_LEAK'));
  assert.match(packed, /## Referenced Outputs/);
  assert.match(packed, /Contract frozen/);
  assert.match(packed, /## Previous Turn Continuity/);
  assert.match(packed, /Prior rev notes\./);
  assert.match(packed, /## Task\nReview dev changes\./);
  assert.ok(Buffer.byteLength(packed, 'utf8') < 45 * 1024);

  assert.equal(formatWaveSummaryBudget(1), 1500);
  assert.equal(formatWaveSummaryBudget(2), 650);
  assert.equal(formatWaveSummaryBudget(4), 650);
  assert.equal(formatWaveSummaryBudget(5), 400);
});

test('cleanupStaleDataDir protects active waves and removes stale waves and abandoned worktrees', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const { createWave } = await import('../dist/core/wave-board.js');
  const { createWorkerWorktree } = await import('../dist/core/worktree.js');
  const dataDir = tempDir(t);
  const repoDir = tempDir(t, 'agy-cleanup-wt-');
  initGitRepo(repoDir);

  const liveWt = await createWorkerWorktree({ dataDir, repoCd: repoDir, waveId: 'wave-live', workerName: 'w1' });
  const staleWt = await createWorkerWorktree({ dataDir, repoCd: repoDir, waveId: 'wave-stale', workerName: 'w2' });
  assert.equal(liveWt.ok && staleWt.ok, true);

  mkdirSync(join(dataDir, 'active'), { recursive: true });
  writeFileSync(join(dataDir, 'active', 'run-live.json'), JSON.stringify({ run_id: 'run-live', pid: process.pid }));
  mkdirSync(join(dataDir, 'pending'), { recursive: true });

  createWave(dataDir, {
    wave_id: 'wave-live',
    base_cd: repoDir,
    workers: {
      w1: {
        name: 'w1', latest_run_id: 'run-live', run_ids: ['run-live'], session_id: '',
        workspace: 'worktree', effective_cd: liveWt.handle.worktree_path, worktree: liveWt.handle,
        worktree_status: 'active', last_status: 'running',
      },
    },
  });
  createWave(dataDir, {
    wave_id: 'wave-stale',
    base_cd: repoDir,
    workers: {
      w2: {
        name: 'w2', latest_run_id: 'run-old', run_ids: ['run-old'], session_id: '',
        workspace: 'worktree', effective_cd: staleWt.handle.worktree_path, worktree: staleWt.handle,
        worktree_status: 'active', last_status: 'completed',
      },
    },
  });

  const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60_000);
  const oldWaveJson = JSON.parse(readFileSync(join(dataDir, 'waves', 'wave-stale', 'wave.json'), 'utf8'));
  oldWaveJson.updated_at = oldDate.toISOString();
  writeFileSync(join(dataDir, 'waves', 'wave-stale', 'wave.json'), JSON.stringify(oldWaveJson));
  const staleMeta = JSON.parse(readFileSync(staleWt.handle.meta_path, 'utf8'));
  staleMeta.created_at = oldDate.toISOString();
  writeFileSync(staleWt.handle.meta_path, JSON.stringify(staleMeta));
  utimesSync(liveWt.handle.meta_path, oldDate, oldDate);

  const res = await cleanupStaleDataDir(dataDir, { now: Date.now() });
  assert.equal(res.removedWaves, 1);
  assert.equal(res.removedWorktrees, 1);
  assert.equal(existsSync(join(dataDir, 'waves', 'wave-live')), true);
  assert.equal(existsSync(liveWt.handle.worktree_path), true);
  assert.equal(existsSync(join(dataDir, 'waves', 'wave-stale')), false);
  assert.equal(existsSync(staleWt.handle.worktree_path), false);
});
