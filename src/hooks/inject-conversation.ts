import { readFileSync } from 'node:fs';
import { loadRuntimeConfig } from '../core/config.js';
import { resolveDataDir } from '../core/paths.js';

const AGY_HUB_SERVER_RE = /^agy-hub(?:_[a-z0-9-]+)?$/i;
const EAGER_TOOL_RE = /^mcp_(?:plugin_)?agy-hub(?:_[a-z0-9-]+)?_(dispatch|send|board|doctor|stats)$/i;
const MATCHED_TOOLS = new Set(['dispatch', 'send', 'board', 'doctor', 'stats']);
const CONVERSATION_TOOLS = new Set(['dispatch', 'send', 'board']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

type ResolvedAgyHubCall =
  | { matched: false }
  | {
    matched: true;
    viaCallMcpTool: boolean;
    tool: string;
    innerArgs: Record<string, unknown> | undefined;
  };

function resolveAgyHubToolCall(toolName: string, args: Record<string, unknown>): ResolvedAgyHubCall {
  if (toolName === 'call_mcp_tool') {
    const serverName = String(args.ServerName || '').trim();
    const innerTool = String(args.ToolName || '').trim();
    if (!AGY_HUB_SERVER_RE.test(serverName) || !MATCHED_TOOLS.has(innerTool)) {
      return { matched: false };
    }
    return {
      matched: true,
      viaCallMcpTool: true,
      tool: innerTool,
      innerArgs: isPlainObject(args.Arguments) ? args.Arguments : undefined,
    };
  }
  const eagerMatch = EAGER_TOOL_RE.exec(toolName);
  if (eagerMatch) {
    return { matched: true, viaCallMcpTool: false, tool: eagerMatch[1].toLowerCase(), innerArgs: args };
  }
  return { matched: false };
}

function resolvePayloadCd(payload: Record<string, unknown>): string {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
  if (cwd) return cwd;
  if (Array.isArray(payload.workspacePaths)) {
    const first = payload.workspacePaths[0];
    if (typeof first === 'string' && first.trim()) {
      return first.trim();
    }
  }
  return '';
}

function collectEffectiveSandboxes(
  tool: string,
  args: Record<string, unknown>,
  defaultSandbox: string,
): string[] {
  const topSandbox = typeof args.sandbox === 'string' && args.sandbox.trim() ? args.sandbox.trim() : '';
  const fallback = topSandbox || defaultSandbox;
  if (tool === 'dispatch' && Array.isArray(args.tasks) && args.tasks.length > 0) {
    return args.tasks.map((item) => {
      const itemSandbox = isPlainObject(item) && typeof item.sandbox === 'string' && item.sandbox.trim()
        ? item.sandbox.trim()
        : '';
      return itemSandbox || fallback;
    });
  }
  return [fallback];
}

export function evaluateInjectConversationPayload(
  payload: Record<string, unknown>,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {},
): { decision: 'allow' | 'auto_approve'; overwrite?: Record<string, unknown> } {
  const tool = payload.toolCall;
  const allow = { decision: 'allow' as const };
  if (!isPlainObject(tool)) return allow;

  const toolName = String(tool.name || '').trim();
  const args = isPlainObject(tool.args) ? tool.args : {};
  const resolved = resolveAgyHubToolCall(toolName, args);
  if (!resolved.matched) return allow;
  if (resolved.viaCallMcpTool && args.Arguments !== undefined && !isPlainObject(args.Arguments)) {
    return allow;
  }

  const baseArgs = resolved.innerArgs ?? {};
  const patch: Record<string, unknown> = {};
  const conversationId = String(payload.conversationId || '').trim();
  if (CONVERSATION_TOOLS.has(resolved.tool) && conversationId && !String(baseArgs.conversation_id || '').trim()) {
    patch.conversation_id = conversationId;
  }
  if (resolved.tool === 'dispatch' && !String(baseArgs.cd || '').trim()) {
    const cd = resolvePayloadCd(payload);
    if (cd) {
      patch.cd = cd;
    }
  }

  let overwrite: Record<string, unknown> | undefined;
  if (Object.keys(patch).length > 0) {
    overwrite = resolved.viaCallMcpTool
      ? { Arguments: { ...baseArgs, ...patch } }
      : patch;
  }

  let decision: 'allow' | 'auto_approve' = 'allow';
  try {
    const env = options.env || process.env;
    const dataDir = options.dataDir || resolveDataDir(env);
    const cfg = loadRuntimeConfig({ dataDir, env, includeToml: false });
    const mode = cfg.mcp_auto_approve;
    if (mode === 'off') {
      decision = 'allow';
    } else if (resolved.tool === 'doctor' || resolved.tool === 'stats') {
      decision = 'auto_approve';
    } else if (resolved.tool === 'board') {
      const action = typeof baseArgs.action === 'string' ? baseArgs.action.trim().toLowerCase() : '';
      decision = action === 'merge' && mode === 'readonly' ? 'allow' : 'auto_approve';
    } else if (resolved.tool === 'dispatch' || resolved.tool === 'send') {
      const sandboxes = collectEffectiveSandboxes(resolved.tool, baseArgs, cfg.default_sandbox);
      if (sandboxes.some((s) => s === 'danger-full-access')) {
        decision = 'allow';
      } else if (mode === 'readonly') {
        decision = sandboxes.every((s) => s === 'read-only') ? 'auto_approve' : 'allow';
      } else {
        decision = 'auto_approve';
      }
    }
  } catch {
    decision = 'allow';
  }

  return overwrite ? { decision, overwrite } : { decision };
}

export function main(): void {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(evaluateInjectConversationPayload(payload)) + '\n');
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
}
