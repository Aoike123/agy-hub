import { posix, win32 } from 'node:path';
import { loadRuntimeConfig } from '../core/config.js';
import { resolveDataDir } from '../core/paths.js';
import { collectStrictGuardPatterns } from '../core/responsibilities.js';
import { normalizeScopeWorkspacePath, resolveEffectiveScope } from '../core/scopes.js';

const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

const PATH_ARG_KEYS = ['Path', 'path', 'TargetFile', 'targetFile', 'file_path', 'filePath'];

function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  let pattern = glob.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  // If simple directory name without glob wildcards or slash, match any path containing that directory segment
  if (!/[*?[\]]/.test(pattern)) {
    const escaped = pattern.replace(/[.+^${}()|]/g, '\\$&');
    return new RegExp(`(?:^|/)${escaped}(?:/|$)`, caseInsensitive ? 'i' : '');
  }
  let re = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re, caseInsensitive ? 'i' : '');
}

export function normalizeRelativePath(
  targetPath: string,
  cwd = '',
  workspacePaths: string[] = [],
): string {
  const cleaned = normalizeScopeWorkspacePath(targetPath);
  if (!cleaned) return '';
  const roots = [cwd, ...workspacePaths].map(normalizeScopeWorkspacePath).filter(Boolean);
  const isWin = process.platform === 'win32';
  const comparable = isWin ? cleaned.toLowerCase() : cleaned;
  for (const root of roots) {
    const prefix = root.endsWith('/') ? root : root + '/';
    if (comparable.startsWith(isWin ? prefix.toLowerCase() : prefix)) {
      return cleaned.slice(prefix.length).replace(/^\/+/, '');
    }
  }
  return cleaned.replace(/^[A-Za-z]:\//, '').replace(/^\/+/, '');
}

export function matchGuardedPattern(
  targetPath: string,
  patterns: string[],
  options: { cwd?: string; workspacePaths?: string[]; caseInsensitive?: boolean } = {},
): string | null {
  if (!patterns.length || !targetPath.trim()) return null;
  const rel = normalizeRelativePath(targetPath, options.cwd || '', options.workspacePaths || []);
  if (!rel) return null;
  const ignoreCase = options.caseInsensitive ?? (process.platform === 'win32');
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (globToRegExp(pattern, ignoreCase).test(rel)) {
      return pattern;
    }
  }
  return null;
}

export function evaluateHookPayload(
  payload: Record<string, unknown>,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv; patterns?: string[]; caseInsensitive?: boolean } = {},
): { decision: 'allow' } | { decision: 'deny'; reason: string } {
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    return { decision: 'allow' };
  }
  const tc = toolCall as Record<string, unknown>;
  const toolName = String(tc.name || '').trim().toLowerCase();
  if (toolName && !EDIT_TOOL_NAMES.has(toolName)) {
    return { decision: 'allow' };
  }
  const args = tc.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { decision: 'allow' };
  }
  const argsRec = args as Record<string, unknown>;
  let targetPath = '';
  for (const key of PATH_ARG_KEYS) {
    if (typeof argsRec[key] === 'string' && String(argsRec[key]).trim()) {
      targetPath = String(argsRec[key]).trim();
      break;
    }
  }
  if (!targetPath) return { decision: 'allow' };

  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const cfg = loadRuntimeConfig({ dataDir, env, includeToml: false });
  const cwd = String(payload.cwd || '');
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.map(String) : [];
  const target = normalizeScopeWorkspacePath(targetPath);
  const base = normalizeScopeWorkspacePath(cwd || workspacePaths[0] || '');
  // Hooks can carry drive paths, WSL mounts and file URLs on either host OS.
  const location = win32.isAbsolute(target) ? target : base;
  const path = /^(?:[a-z]:\/|\/\/)/i.test(location) ? win32 : posix;
  const absTarget = path.isAbsolute(target) ? path.normalize(target) : base ? path.resolve(base, target) : '';
  const patterns = options.patterns ?? collectStrictGuardPatterns(dataDir, cfg.guard_dirs, resolveEffectiveScope({
    dataDir, conversationId: String(payload.conversationId || ''), cd: absTarget ? path.dirname(absTarget) : cwd,
    workspacePaths: absTarget ? [] : workspacePaths,
  }).responsibilities);

  const matched = matchGuardedPattern(absTarget || targetPath, patterns, {
    cwd, workspacePaths,
    caseInsensitive: options.caseInsensitive,
  });
  if (!matched) return { decision: 'allow' };

  return {
    decision: 'deny',
    reason: `路径 "${targetPath}" 命中职责面板严格门禁规则 "${matched}"。请通过 \`agy-hub\` MCP 的 \`delegate\` / \`delegate_start\` 委派对应子代理修改，或在 Agy Hub 面板 Roles 中取消该职责的严格门禁 / 关闭 \`agy-hub-path-guard\`。`,
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer | string) => {
      chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c);
    });
    process.stdin.once('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', () => resolvePromise(''));
  });
}

export async function main(): Promise<number> {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
    return 0;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
    return 0;
  }
  const decision = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? evaluateHookPayload(payload as Record<string, unknown>)
    : { decision: 'allow' as const };
  process.stdout.write(JSON.stringify(decision) + '\n');
  return 0;
}
