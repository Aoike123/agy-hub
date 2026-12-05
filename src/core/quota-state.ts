import { join } from 'node:path';
import { readJsonSafe } from './fs-atomic.js';
import type { PromptLang, QuotaGuard } from './types.js';

export function quotaGuardPath(dataDir: string): string {
  return join(dataDir, 'quota-guard.json');
}

export function readQuotaGuard(dataDir: string, now = Date.now()): QuotaGuard | null {
  const guard = readJsonSafe<QuotaGuard>(quotaGuardPath(dataDir));
  if (!guard || guard.paused !== true) return null;
  if (!Number.isSafeInteger(guard.resets_at) || guard.resets_at <= now) return null;
  return guard;
}

export function quotaRoutingBlock(guard: QuotaGuard, lang: PromptLang = 'zh'): string {
  const local = new Date(guard.resets_at).toLocaleString();
  if (lang === 'en') {
    return `> **Codex subscription quota exhausted** (resets ~${local}). The \`codex-native\` gateway is paused. Preserve explicit backend and role assignments, and report affected tasks to the user. Dispatch remaining tasks per the active matrix (check \`delegate_doctor\` for details). Changing an explicit route requires user approval.`;
  }
  return `> **Codex 订阅额度暂已耗尽**（预计 ${local} 重置）。\`codex-native\` 网关已暂停。保留已指定的后端与职责，并向用户报告受影响的任务。其他任务按已有职责分工派发，职责详情可查 \`delegate_doctor\`。更改已指定的路由需用户明确同意。`;
}
