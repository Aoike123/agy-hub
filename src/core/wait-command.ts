import { resolve } from 'node:path';
import { resolveStandardNodeBin } from './runtimes.js';

/** A standalone shell command for the same installation and data directory as the MCP server. */
export function buildWaitCommand(runId: string, dataDir: string, pluginRoot: string): string {
  const windows = process.platform === 'win32';
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  const nodeBin = resolveStandardNodeBin(pluginRoot) || (!process.versions.electron ? process.execPath : 'node');
  const args = [nodeBin, resolve(pluginRoot, 'dist', 'cli.mjs'), 'wait', runId,
    '--data-dir', resolve(dataDir), '--receipt'];
  return (windows ? '& ' : '') + args.map(quote).join(' ');
}

/** A standalone shell command to wait for an entire wave to settle and print a structured receipt. */
export function buildWaveWaitCommand(
  waveId: string,
  dataDir: string,
  pluginRoot: string,
  opts?: { mode?: 'all' | 'any' },
): string {
  const windows = process.platform === 'win32';
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  const nodeBin = resolveStandardNodeBin(pluginRoot) || (!process.versions.electron ? process.execPath : 'node');
  const args = [nodeBin, resolve(pluginRoot, 'dist', 'cli.mjs'), 'wait', '--wave', waveId];
  if (opts?.mode === 'any') args.push('--mode', 'any');
  args.push('--data-dir', resolve(dataDir), '--receipt');
  return (windows ? '& ' : '') + args.map(quote).join(' ');
}
