import { resolve } from 'node:path';

/** A standalone shell command for the same installation and data directory as the MCP server. */
export function buildWaitCommand(runId: string, dataDir: string, pluginRoot: string): string {
  const windows = process.platform === 'win32';
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  const args = [process.execPath, resolve(pluginRoot, 'dist', 'cli.mjs'), 'wait', runId,
    '--data-dir', resolve(dataDir), '--receipt'];
  const command = (windows ? '& ' : '') + args.map(quote).join(' ');
  if (!process.versions.electron) return command;
  // Desktop hosts can run this module under Electron with no standalone Node installation.
  if (!windows) return 'ELECTRON_RUN_AS_NODE=1 ' + command;
  return `& { $previous = $env:ELECTRON_RUN_AS_NODE; try { $env:ELECTRON_RUN_AS_NODE = '1'; ${command} } finally { $env:ELECTRON_RUN_AS_NODE = $previous } }`;
}
