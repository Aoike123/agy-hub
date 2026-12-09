export const DEFAULT_MAX_NESTING_DEPTH = 1;
export const HARD_MAX_NESTING_DEPTH = 3;

export interface NestingDepthCheck {
  ok: boolean;
  depth: number;
  maxDepth: number;
  error?: string;
  recovery_hint?: string;
}

/** Parse current `AGY_HUB_DEPTH` from process environment as a non-negative integer. */
export function parseNestingDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGY_HUB_DEPTH?.trim() ?? '';
  if (!/^\d+$/.test(raw)) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/** Resolve maximum allowed nesting depth (`AGY_HUB_MAX_DEPTH` env overrides configured default, capped at 3). */
export function resolveMaxNestingDepth(
  env: NodeJS.ProcessEnv = process.env,
  configuredMaxDepth?: number,
): number {
  const raw = env.AGY_HUB_MAX_DEPTH?.trim() ?? '';
  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return Math.min(parsed, HARD_MAX_NESTING_DEPTH);
    }
  }
  if (typeof configuredMaxDepth === 'number' && Number.isSafeInteger(configuredMaxDepth) && configuredMaxDepth >= 0) {
    return Math.min(configuredMaxDepth, HARD_MAX_NESTING_DEPTH);
  }
  return DEFAULT_MAX_NESTING_DEPTH;
}

/** Verify whether dispatching another child worker is permitted at the current nesting depth. */
export function checkNestingDepth(
  env: NodeJS.ProcessEnv = process.env,
  configuredMaxDepth?: number,
): NestingDepthCheck {
  const depth = parseNestingDepth(env);
  const maxDepth = resolveMaxNestingDepth(env, configuredMaxDepth);
  if (depth < maxDepth) {
    return { ok: true, depth, maxDepth };
  }
  return {
    ok: false,
    depth,
    maxDepth,
    error: `Subagent nesting depth limit reached (current AGY_HUB_DEPTH=${depth}, max=${maxDepth}). Nested worker dispatch is blocked to prevent recursive subagent chains.`,
    recovery_hint: 'Complete the assigned scope directly within this worker instead of dispatching further agy-hub subagents. Only raise AGY_HUB_MAX_DEPTH explicitly if multi-level orchestration is intended.',
  };
}

/** Propagate incremented nesting depth and parent run ID to a backend child process environment. */
export function applyChildNestingEnv(
  targetEnv: NodeJS.ProcessEnv,
  parentEnv: NodeJS.ProcessEnv = process.env,
  runId?: string,
): void {
  targetEnv.AGY_HUB_DEPTH = String(parseNestingDepth(parentEnv) + 1);
  if (runId?.trim()) {
    targetEnv.AGY_HUB_PARENT_RUN_ID = runId.trim();
  }
}
