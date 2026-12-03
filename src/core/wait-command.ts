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
