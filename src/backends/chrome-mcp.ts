import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../core/fs-atomic.js';
import { resolveModernNodeAndNpm } from '../core/runtimes.js';

const chromePackage = 'chrome-devtools-mcp@0.12.0';

export function buildChromeMcpInstructions(options?: {
  platform?: NodeJS.Platform;
  visionCapable?: boolean;
}): string {
  const platform = options?.platform ?? process.platform;
  const base = platform === 'win32'
    ? 'Use mcp__chrome__* tools for browser navigation, DOM inspection, and page evaluation. Do not launch chrome/msedge/chromium/playwright via shell (Windows sandbox blocks browser binaries).'
    : 'Use mcp__chrome__* tools for browser navigation, DOM inspection, and page evaluation instead of launching local browser binaries via shell.';
  const visionNote = options?.visionCapable === false
    ? 'This model lacks image input: take_screenshot is disabled; use take_snapshot, evaluate_script, and list_console_messages instead.'
    : 'Prefer take_snapshot or evaluate_script for DOM checks; use take_screenshot only when visual verification is needed.';
  return `${base} ${visionNote}`;
}

function installedChromeEntry(prefix: string): string | undefined {
  const entry = join(prefix, 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'index.js');
  return existsSync(entry) && !existsSync(join(prefix, '.install-incomplete')) ? entry : undefined;
}

export async function ensureChromeMcpInstalled(dataDir: string, pluginRoot: string, env: NodeJS.ProcessEnv): Promise<void> {
  const prefix = join(dataDir, 'runtimes', 'chrome-mcp');
  if (installedChromeEntry(prefix) || env.AGY_HUB_DISABLE_AUTO_PULL === '1') return;
  try {
    withFileLock(join(dataDir, 'runtimes', 'chrome-mcp.lock'), () => {
      if (installedChromeEntry(prefix)) return;
      const { nodeBin, npmCli, isElectron } = resolveModernNodeAndNpm(pluginRoot, dataDir);
      if (!npmCli) return;
      mkdirSync(prefix, { recursive: true });
      const installEnv = { ...env, ...chromeEnv(nodeBin, prefix, env) };
      if (isElectron) installEnv.ELECTRON_RUN_AS_NODE = '1';
      else delete installEnv.ELECTRON_RUN_AS_NODE;
      // npm can unpack index.js before its dependencies, including on a failed install.
      const incomplete = join(prefix, '.install-incomplete');
      writeFileSync(incomplete, '');
      execFileSync(nodeBin, [npmCli, 'install', '--prefix', prefix, '--ignore-scripts', '--no-audit',
        '--no-fund', '--prefer-offline', '--fetch-retries=0', chromePackage], {
        cwd: prefix, env: installEnv, windowsHide: true, stdio: 'ignore', timeout: 30_000,
      });
      unlinkSync(incomplete);
    }, 35_000);
  } catch { /* The pinned npx launcher remains available offline. */ }
}

function chromeEnv(node: string, cwd: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const systemDirs = process.platform === 'win32'
    ? [join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
  const sanitizedEnv: Record<string, string> = {
    PATH: [dirname(node), ...systemDirs].join(delimiter), NODE_OPTIONS: '', NODE_PATH: '', INIT_CWD: cwd,
    npm_config_prefix: cwd, npm_config_cache: join(cwd, 'npm-cache'),
    npm_config_userconfig: join(cwd, '.npmrc'), npm_config_globalconfig: join(cwd, 'global.npmrc'),
  };
  // Override inherited lifecycle and preload settings, including differently cased keys on Windows.
  for (const key of Object.keys(env)) {
    if (/^npm_/i.test(key)) sanitizedEnv[key] = sanitizedEnv[key.toLowerCase()] ?? '';
    else if (['PATH', 'NODE_OPTIONS', 'NODE_PATH', 'INIT_CWD'].includes(key.toUpperCase())) {
      sanitizedEnv[key] = sanitizedEnv[key.toUpperCase()];
    }
  }
  return sanitizedEnv;
}

export function resolveChromeMcpLaunchSpec(options: {
  dataDir: string;
  isolatedHomeDir: string;
  env: NodeJS.ProcessEnv;
  browserPath?: string;
  browserUrl?: string;
  runId?: string;
  visionCapable?: boolean;
  injectInstructions?: boolean;
  disabledTools?: string[];
}): { command: string; args: string[]; env: Record<string, string> } | null {
  const { dataDir, isolatedHomeDir, env, browserPath, browserUrl, runId } = options;
  const node = process.versions.electron ? resolveModernNodeAndNpm(undefined, dataDir).nodeBin : process.execPath;
  if (!isAbsolute(node) || !existsSync(node) || (process.versions.electron && node === process.execPath)) return null;
  const nodeDir = dirname(node);
  const preinstalledEntry = installedChromeEntry(join(dataDir, 'runtimes', 'chrome-mcp'));
  let launcher: string[];
  if (preinstalledEntry) {
    launcher = [preinstalledEntry];
  } else {
    const npx = [
      join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
      join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
      join(dataDir, 'runtimes', '_npm', 'package', 'bin', 'npx-cli.js'),
      ...(process.platform === 'linux' ? ['/usr/share/nodejs/npm/bin/npx-cli.js'] : []),
    ].find(candidate => isAbsolute(candidate) && existsSync(candidate));
    if (!npx) return null;
    launcher = [npx, '-y', chromePackage];
  }
  const mcpArgs = [...launcher,
    ...(browserUrl ? ['--browserUrl', browserUrl] : ['--headless', '--isolated']),
    '--no-category-emulation', '--no-category-performance', '--no-category-network',
    ...(!browserUrl && browserPath ? ['--executablePath', browserPath] : [])];
  const baseEnv = chromeEnv(node, realpathSync(isolatedHomeDir), env);
  const disabledTools = [...new Set([
    ...(options.disabledTools ?? []),
    ...(options.visionCapable === false ? ['take_screenshot'] : []),
  ].map(name => String(name || '').trim()).filter(Boolean))];
  const injectInstructions = Boolean(options.injectInstructions);
  const hasRunId = Boolean(runId?.trim());
  if (hasRunId || injectInstructions || disabledTools.length > 0) {
    const gateScriptPath = fileURLToPath(new URL('./chrome-mcp-gate.js', import.meta.url));
    const gateEnv: Record<string, string> = { ...baseEnv };
    if (hasRunId) {
      gateEnv.AGY_HUB_DATA_DIR = dataDir;
      gateEnv.AGY_HUB_RUN_ID = runId!.trim();
    }
    if (injectInstructions) {
      gateEnv.AGY_HUB_CHROME_INSTRUCTIONS = buildChromeMcpInstructions({ visionCapable: options.visionCapable });
    }
    if (disabledTools.length > 0) {
      gateEnv.AGY_HUB_CHROME_DISABLED_TOOLS = disabledTools.join(',');
    }
    return {
      command: node,
      args: [gateScriptPath, node, ...mcpArgs],
      env: gateEnv,
    };
  }
  return {
    command: node,
    args: mcpArgs,
    env: baseEnv,
  };
}
