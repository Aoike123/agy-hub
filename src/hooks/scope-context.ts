import { readFileSync } from 'node:fs';
import { atomicWriteJson, readJsonSafe, withFileLock } from '../core/fs-atomic.js';
import { getScopeInjectCachePath, resolveDataDir } from '../core/paths.js';
import { compileScopedInjectionMessage, resolveEffectiveScope } from '../core/scopes.js';

type Cache = Record<string, { hash: string; updated_at: number }>;
const restored = '[Agy Hub Scope Restored] Scoped override cleared; follow global rules/AGENTS.md Responsibility Matrix.';

export function evaluateScopeContextPayload(payload: Record<string, unknown>, opts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {}) {
  const dataDir = opts.dataDir || resolveDataDir(opts.env);
  const conversationId = String(payload.conversationId || '').trim();
  const resolved = resolveEffectiveScope({
    dataDir, conversationId, cd: String(payload.cwd || ''),
    workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths.map(String) : [],
  });
  const message = resolved.has_override ? compileScopedInjectionMessage(resolved, dataDir) : null;
  const inject = (text: string) => ({ injectSteps: [{ systemMessage: { systemMessage: text } }], terminationBehavior: '' });
  if (!conversationId) return message ? inject(message.text) : {};
  const path = getScopeInjectCachePath(dataDir);
  return withFileLock(path, () => {
    const cache = readJsonSafe<Cache>(path) ?? {};
    const previous = Object.hasOwn(cache, conversationId) ? cache[conversationId] : undefined;
    if (!previous && !message) return {};
    const hash = message?.hash ?? '__global__';
    const recent = Object.entries(cache).filter(([id]) => id !== conversationId)
      .sort(([, a], [, b]) => a.updated_at - b.updated_at).slice(-499);
    recent.push([conversationId, { hash, updated_at: Date.now() }]);
    atomicWriteJson(path, Object.fromEntries(recent));
    return previous?.hash === hash ? {} : inject(message?.text ?? restored);
  });
}

export function main(): void {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(evaluateScopeContextPayload(payload)) + '\n');
  } catch {
    process.stdout.write('{}\n');
  }
}
