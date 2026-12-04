import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { resolveModernNodeAndNpm } from '../core/runtimes.js';

export function resolveChromeMcpLaunchSpec(options: {
  dataDir: string;
  isolatedHomeDir: string;
  env: NodeJS.ProcessEnv;
  browserPath?: string;
  browserUrl?: string;
}): { command: string; args: string[]; env: Record<string, string> } | null {
  const { dataDir, isolatedHomeDir, env, browserPath, browserUrl } = options;
  const node = process.versions.electron ? resolveModernNodeAndNpm(undefined, dataDir).nodeBin : process.execPath;
  if (!isAbsolute(node) || !existsSync(node) || (process.versions.electron && node === process.execPath)) return null;
  const nodeDir = dirname(node);
  const npx = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(dataDir, 'runtimes', '_npm', 'package', 'bin', 'npx-cli.js'),
    ...(process.platform === 'linux' ? ['/usr/share/nodejs/npm/bin/npx-cli.js'] : []),
  ].find(candidate => isAbsolute(candidate) && existsSync(candidate));
  if (!npx) return null;

  const cwd = realpathSync(isolatedHomeDir);
  const systemDirs = process.platform === 'win32'
    ? [join(process.env.SystemRoot!, 'System32')] : ['/usr/bin', '/bin'];
  const sanitizedEnv: Record<string, string> = {
    PATH: [nodeDir, ...systemDirs].join(delimiter), NODE_OPTIONS: '', NODE_PATH: '', INIT_CWD: cwd,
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
  return {
    command: node,
    args: [npx, '-y', 'chrome-devtools-mcp@0.12.0',
      ...(browserUrl ? ['--browserUrl', browserUrl] : ['--headless', '--isolated']),
      '--no-category-emulation', '--no-category-performance', '--no-category-network',
      ...(browserPath ? ['--executablePath', browserPath] : [])],
    env: sanitizedEnv,
  };
}
