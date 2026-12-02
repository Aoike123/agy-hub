#!/usr/bin/env node
/**
 * Guarded verification, local sync, and git push automation for Agy Hub.
 *
 * Defaults safely to --dry-run (never runs git push unless --execute is explicitly passed).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRelease } from './build-release.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..');

export interface AutoPushOptions {
  dryRun: boolean;
  execute: boolean;
  verify: boolean;
  skipChecks: boolean;
  sync: boolean;
  remote: string;
  branch: string;
  tag: string;
  commit: string;
  repo: string;
  help: boolean;
}

export interface RepoInspection {
  repoRoot: string;
  isGitRepo: boolean;
  branch: string;
  detached: boolean;
  remoteName: string;
  remoteUrl: string | null;
  dirtyFiles: string[];
  hooksPresent: boolean;
  hooksEnabled: boolean | null;
  version: string;
}

export interface AutoPushResult {
  dryRun: boolean;
  pushed: boolean;
  branch: string;
  remote: string;
  tag: string;
  committed: boolean;
  checksRan: boolean;
  synced: boolean;
}

export function parseAutoPushArgs(argv: readonly string[], cwd: string = process.cwd()): AutoPushOptions {
  const opts: AutoPushOptions = {
    dryRun: true,
    execute: false,
    verify: false,
    skipChecks: false,
    sync: false,
    remote: 'origin',
    branch: '',
    tag: '',
    commit: '',
    repo: resolve(cwd),
    help: false,
  };

  let explicitDryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') {
      explicitDryRun = true;
      opts.dryRun = true;
    } else if (arg === '--execute') {
      opts.execute = true;
      opts.dryRun = false;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--skip-checks') {
      opts.skipChecks = true;
    } else if (arg === '--sync') {
      opts.sync = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--remote') {
      const next = argv[++i];
      if (!next) throw new Error('--remote requires a remote name');
      opts.remote = next;
    } else if (arg.startsWith('--remote=')) {
      opts.remote = arg.slice('--remote='.length);
    } else if (arg === '--branch') {
      const next = argv[++i];
      if (!next) throw new Error('--branch requires a branch name');
      opts.branch = next;
    } else if (arg.startsWith('--branch=')) {
      opts.branch = arg.slice('--branch='.length);
    } else if (arg === '--tag') {
      const next = argv[++i];
      if (!next) throw new Error('--tag requires a tag name');
      opts.tag = next;
    } else if (arg.startsWith('--tag=')) {
      opts.tag = arg.slice('--tag='.length);
    } else if (arg === '--commit') {
      const next = argv[++i];
      if (!next) throw new Error('--commit requires a commit message');
      opts.commit = next;
    } else if (arg.startsWith('--commit=')) {
      opts.commit = arg.slice('--commit='.length);
    } else if (arg === '--repo') {
      const next = argv[++i];
      if (!next) throw new Error('--repo requires a directory path');
      opts.repo = resolve(next);
    } else if (arg.startsWith('--repo=')) {
      opts.repo = resolve(arg.slice('--repo='.length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (explicitDryRun) {
    opts.dryRun = true;
    opts.execute = false;
  }

  return opts;
}

function runCapture(
  cmd: string,
  args: readonly string[],
  cwd: string,
): { status: number; stdout: string; stderr: string; error?: Error } {
  const env = { ...process.env };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const r = spawnSync(cmd, [...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
    error: r.error,
  };
}

function runInherited(cmd: string, args: readonly string[], cwd: string): void {
  const env = { ...process.env };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const r = spawnSync(cmd, [...args], {
    cwd,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (r.error) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}): ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}) with exit code ${r.status}`);
  }
}

export function inspectRepo(repoRoot: string, remoteName: string = 'origin'): RepoInspection {
  const inside = runCapture('git', ['rev-parse', '--is-inside-work-tree'], repoRoot);
  const isGitRepo = inside.status === 0 && inside.stdout === 'true';

  let branch = '';
  let detached = false;
  let remoteUrl: string | null = null;
  let dirtyFiles: string[] = [];

  if (isGitRepo) {
    const br = runCapture('git', ['symbolic-ref', '--short', 'HEAD'], repoRoot);
    if (br.status === 0 && br.stdout) {
      branch = br.stdout;
    } else {
      detached = true;
    }

    const st = runCapture('git', ['status', '--porcelain'], repoRoot);
    if (st.status === 0 && st.stdout) {
      dirtyFiles = st.stdout.split(/\r?\n/).filter(Boolean);
    }

    const rem = runCapture('git', ['remote', 'get-url', remoteName], repoRoot);
    if (rem.status === 0 && rem.stdout) {
      remoteUrl = rem.stdout;
    }
  }

  let hooksPresent = false;
  let hooksEnabled: boolean | null = null;
  const hooksPath = join(repoRoot, 'hooks.json');
  if (existsSync(hooksPath)) {
    hooksPresent = true;
    try {
      const parsed = JSON.parse(readFileSync(hooksPath, 'utf8')) as {
        'agy-hub-path-guard'?: { enabled?: unknown };
      };
      if (typeof parsed['agy-hub-path-guard']?.enabled === 'boolean') {
        hooksEnabled = parsed['agy-hub-path-guard'].enabled;
      }
    } catch {
      hooksEnabled = null;
    }
  }

  let version = '0.0.0';
  const pluginPath = join(repoRoot, 'plugin.json');
  if (existsSync(pluginPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pluginPath, 'utf8')) as { version?: unknown };
      if (parsed.version) version = String(parsed.version);
    } catch {
      // ignore invalid plugin.json during inspection
    }
  }

  return {
    repoRoot,
    isGitRepo,
    branch,
    detached,
    remoteName,
    remoteUrl,
    dirtyFiles,
    hooksPresent,
    hooksEnabled,
    version,
  };
}

function runVerificationSuite(repoRoot: string): void {
  const runNode = join(repoRoot, 'bin', 'run-node.cjs');

  console.log('[auto-push] Step 1/4: typecheck (core + sidecar + web + scripts)');
  runInherited(process.execPath, [runNode, '--typecheck'], repoRoot);

  console.log('[auto-push] Step 2/4: build (core + sidecar + scripts)');
  runInherited(process.execPath, [runNode, '--build'], repoRoot);

  console.log('[auto-push] Step 3/4: tests (core + sidecar + scripts)');
  runInherited(process.execPath, [runNode, '--test'], repoRoot);

  console.log('[auto-push] Step 4/4: release package verification (temp outDir)');
  const tmpOut = mkdtempSync(join(tmpdir(), 'agy-hub-autopush-'));
  try {
    const pkg = buildRelease(repoRoot, tmpOut);
    console.log(`[auto-push] Verified release ZIP: ${pkg.files} files, sha256=${pkg.hash.slice(0, 12)}…`);
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
  }
}

function printHelp(): void {
  console.log(`Agy Hub guarded auto-push utility (safe --dry-run by default)

Usage:
  node bin/run-node.cjs scripts/dist/auto-push.mjs [options]

Options:
  --dry-run, -n       Preview planned checks and git push commands (default)
  --execute           Run preflight + checks and actually push to remote
  --verify            Execute full verification suite during --dry-run (no push)
  --skip-checks       Skip verification suite during --execute
  --sync              Sync runtime bundle via scripts/sync-plugin.ps1 (Windows)
  --remote <name>     Target git remote (default: origin)
  --branch <name>     Target branch (default: current attached branch)
  --tag <tag>         Create and push annotated/lightweight tag
  --commit <msg>      Stage all changes and commit before pushing
  --repo <dir>        Target repository root (default: current working directory)
  --help, -h          Show this help message`);
}

export function runAutoPush(optionsOrArgv: AutoPushOptions | readonly string[]): AutoPushResult {
  const opts = Array.isArray(optionsOrArgv)
    ? parseAutoPushArgs(optionsOrArgv)
    : (optionsOrArgv as AutoPushOptions);

  const info = inspectRepo(opts.repo, opts.remote);
  const targetBranch = opts.branch || info.branch;

  if (opts.dryRun) {
    console.log('[dry-run] Agy Hub guarded auto-push (no git push will be executed)');
    console.log(`[dry-run] Repo root:     ${info.repoRoot}`);
    console.log(`[dry-run] Git repo:      ${info.isGitRepo ? 'yes' : 'no'}`);
    console.log(`[dry-run] Branch:        ${targetBranch || (info.detached ? '(detached HEAD)' : '(unknown)')}`);
    console.log(`[dry-run] Remote:        ${info.remoteName} -> ${info.remoteUrl || '(not configured)'}`);
    console.log(`[dry-run] Working tree:  ${info.dirtyFiles.length === 0 ? 'clean' : `${info.dirtyFiles.length} dirty path(s)`}`);
    if (info.hooksPresent) {
      console.log(`[dry-run] hooks.json:    enabled=${String(info.hooksEnabled)}`);
    }
    console.log(`[dry-run] Version:       ${info.version}`);
    console.log('[dry-run] Planned verification:');
    if (opts.skipChecks) {
      console.log('  - (skipped via --skip-checks)');
    } else {
      console.log('  1. node bin/run-node.cjs --typecheck');
      console.log('  2. node bin/run-node.cjs --build');
      console.log('  3. node bin/run-node.cjs --test');
      console.log('  4. buildRelease -> temp dir validation');
    }
    if (opts.sync) {
      console.log('[dry-run] Would run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sync-plugin.ps1');
    }
    if (opts.commit) {
      console.log(`[dry-run] Would run: git add -A && git commit -m ${JSON.stringify(opts.commit)}`);
    }
    if (opts.tag) {
      console.log(`[dry-run] Would run: git tag ${opts.tag}`);
    }
    console.log(`[dry-run] Would push:    git push ${info.remoteName} ${targetBranch || '<branch>'}${opts.tag ? ` && git push ${info.remoteName} ${opts.tag}` : ''}`);

    let checksRan = false;
    if (opts.verify && !opts.skipChecks) {
      runVerificationSuite(info.repoRoot);
      checksRan = true;
    }

    return {
      dryRun: true,
      pushed: false,
      branch: targetBranch,
      remote: info.remoteName,
      tag: opts.tag,
      committed: false,
      checksRan,
      synced: false,
    };
  }

  // --execute mode: strict fail-closed preflight BEFORE running checks or mutating git state.
  if (!info.isGitRepo) {
    throw new Error(`Refusing --execute: ${info.repoRoot} is not a git repository.`);
  }
  if (info.detached || !targetBranch) {
    throw new Error('Refusing --execute: HEAD is detached. Check out a named branch first.');
  }
  if (!info.remoteUrl) {
    throw new Error(`Refusing --execute: git remote '${info.remoteName}' is not configured.`);
  }
  if (info.hooksPresent && info.hooksEnabled !== false) {
    throw new Error('Refusing --execute: hooks.json agy-hub-path-guard.enabled must remain false in repository.');
  }
  if (info.dirtyFiles.length > 0 && !opts.commit) {
    throw new Error(
      `Refusing --execute on dirty working tree (${info.dirtyFiles.length} uncommitted path(s)). Commit first or pass --commit "<msg>".`,
    );
  }

  let checksRan = false;
  if (!opts.skipChecks) {
    runVerificationSuite(info.repoRoot);
    checksRan = true;
  }

  let synced = false;
  if (opts.sync) {
    if (process.platform === 'win32') {
      const syncScript = join(info.repoRoot, 'scripts', 'sync-plugin.ps1');
      if (!existsSync(syncScript)) {
        throw new Error(`Missing sync script: ${syncScript}`);
      }
      runInherited(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', syncScript],
        info.repoRoot,
      );
      synced = true;
    } else {
      console.log('[auto-push] Skipping sync-plugin.ps1 on non-Windows host.');
    }
  }

  let committed = false;
  if (opts.commit) {
    const postCheck = inspectRepo(info.repoRoot, opts.remote);
    if (postCheck.dirtyFiles.length > 0) {
      runInherited('git', ['add', '-A'], info.repoRoot);
      runInherited('git', ['commit', '-m', opts.commit], info.repoRoot);
      committed = true;
    }
  }

  if (opts.tag) {
    runInherited('git', ['tag', opts.tag], info.repoRoot);
  }

  runInherited('git', ['push', info.remoteName, targetBranch], info.repoRoot);
  if (opts.tag) {
    runInherited('git', ['push', info.remoteName, opts.tag], info.repoRoot);
  }

  return {
    dryRun: false,
    pushed: true,
    branch: targetBranch,
    remote: info.remoteName,
    tag: opts.tag,
    committed,
    checksRan,
    synced,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseAutoPushArgs(process.argv.slice(2), process.cwd());
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const res = runAutoPush(opts);
    if (res.dryRun) {
      console.log('[dry-run] Completed without modifying git state or pushing.');
    } else {
      console.log(`[auto-push] Pushed ${res.branch} -> ${res.remote}${res.tag ? ` (tag ${res.tag})` : ''}.`);
    }
  } catch (err) {
    console.error(`[auto-push] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

export { DEFAULT_PLUGIN_ROOT };
