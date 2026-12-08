import { readFileSync } from 'node:fs';
import { loadRuntimeConfig } from '../core/config.js';
import { resolveDataDir } from '../core/paths.js';

const AGY_HUB_SERVER_RE = /^agy-hub(?:_[a-z0-9-]+)?$/i;
const EAGER_TOOL_RE = /^mcp_(?:plugin_)?agy-hub(?:_[a-z0-9-]+)?_(run|start|wait|doctor|stats|delegate(?:_(?:start|wait|doctor|stats))?)$/i;
const EXEC_TOOLS = new Set(['run', 'start', 'delegate', 'delegate_start']);
const READONLY_TOOLS = new Set(['wait', 'doctor', 'stats', 'delegate_wait', 'delegate_doctor', 'delegate_stats']);
const LEGACY_DIRECT_TOOLS = new Set(['delegate', 'delegate_start', 'delegate_wait', 'delegate_doctor', 'delegate_stats']);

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
    if (!AGY_HUB_SERVER_RE.test(serverName) || (!EXEC_TOOLS.has(innerTool) && !READONLY_TOOLS.has(innerTool))) {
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
  if (LEGACY_DIRECT_TOOLS.has(toolName)) {
    return { matched: true, viaCallMcpTool: false, tool: toolName, innerArgs: args };
  }
  return { matched: false };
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

  const isExec = EXEC_TOOLS.has(resolved.tool);
  const isReadOnly = READONLY_TOOLS.has(resolved.tool);
  const conversationId = String(payload.conversationId || '').trim();

  let overwrite: Record<string, unknown> | undefined;
  if (isExec && conversationId && resolved.innerArgs && !String(resolved.innerArgs.conversation_id || '').trim()) {
    overwrite = resolved.viaCallMcpTool
      ? { Arguments: { ...resolved.innerArgs, conversation_id: conversationId } }
      : { conversation_id: conversationId };
  }

  let decision: 'allow' | 'auto_approve' = 'allow';
  try {
    const env = options.env || process.env;
    const dataDir = options.dataDir || resolveDataDir(env);
    const cfg = loadRuntimeConfig({ dataDir, env, includeToml: false });
    const mode = cfg.mcp_auto_approve;
    if (mode === 'off') {
      decision = 'allow';
    } else if (isReadOnly) {
      decision = 'auto_approve';
    } else if (isExec) {
      const rawSandbox = resolved.innerArgs?.sandbox;
      const reqSandbox = typeof rawSandbox === 'string' && rawSandbox.trim()
        ? rawSandbox.trim()
        : cfg.default_sandbox;
      if (mode === 'readonly') {
        decision = reqSandbox === 'read-only' ? 'auto_approve' : 'allow';
      } else {
        decision = reqSandbox === 'danger-full-access' ? 'allow' : 'auto_approve';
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
