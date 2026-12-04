import { readFileSync } from 'node:fs';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function evaluateInjectConversationPayload(payload: Record<string, unknown>) {
  const conversationId = String(payload.conversationId || '').trim();
  const tool = payload.toolCall;
  const allow = { decision: 'allow' as const };
  if (!conversationId || !isPlainObject(tool)) return allow;
  const toolName = String(tool.name || '');
  const args = isPlainObject(tool.args) ? tool.args : {};
  if (toolName === 'call_mcp_tool'
      && String(args.ServerName || '').toLowerCase().includes('agy-hub')
      && ['delegate', 'delegate_start'].includes(String(args.ToolName || ''))
      && isPlainObject(args.Arguments) && !String(args.Arguments.conversation_id || '').trim()) {
    return { ...allow, overwrite: { Arguments: { ...args.Arguments, conversation_id: conversationId } } };
  }
  if ((toolName === 'delegate' || toolName === 'delegate_start' || /^mcp_.*agy-hub.*_(delegate|delegate_start)$/i.test(toolName))
      && !String(args.conversation_id || '').trim()) {
    return { ...allow, overwrite: { conversation_id: conversationId } };
  }
  return allow;
}

export function main(): void {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(evaluateInjectConversationPayload(payload)) + '\n');
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
}
