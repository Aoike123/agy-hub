import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { codexAuthSecrets } from '../core/codex-accounts.js';
import { atomicWriteText, readJsonSafe } from '../core/fs-atomic.js';
import { extractLocalMarkdownImagePaths } from '../core/media.js';
import { shortenPath, streamImageRef } from './base.js';
import { getBackendHomeDir, getCodexAccountsHomesDir, getIsolatedHomeDir, resolveCodexHome } from '../core/paths.js';
import type { GatewayProtocol } from '../core/types.js';
import type {
  AdapterExecutionInput,
  AdapterStreamState,
  BackendAdapter,
  CanonicalEvent,
  ParsedLineOutput,
  PreparedIsolation,
} from './base.js';

const RECONNECTING_RE = /^Reconnecting\.\.\.\s+\d+\/\d+/;

// Codex exec emits this startup notice as an item of type "error", even on successful turns.
export function isCodexFeatureWarning(message: string): boolean {
  return /^Under-development features enabled: [\w-]+(?:,\s*[\w-]+)*\.\s+Under-development features are incomplete and may behave unpredictably\.(?:\s|$)/.test(message);
}

function tomlEscape(val: string): string {
  return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatFileChanges(item: Record<string, unknown>): string {
  const changes = item.changes;
  if (!Array.isArray(changes)) return '';
  return changes
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return '';
      const rec = entry as Record<string, unknown>;
      const kind = String(rec.kind || 'update').trim();
      const path = String(rec.path || '').trim();
      return path ? `${kind} ${path}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

function formatTodoList(item: Record<string, unknown>): string {
  const items = item.items;
  if (!Array.isArray(items)) return '';
  return items
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return '';
      const rec = entry as Record<string, unknown>;
      const mark = rec.completed ? 'x' : ' ';
      const text = String(rec.text || '').trim();
      return text ? `[${mark}] ${text}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

function mcpImagePaths(value: unknown, paths: Set<string>, depth = 0): void {
  if (depth > 16) return;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || /^(?:data:|https?:|\/\/)/i.test(text)) return;
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        mcpImagePaths(JSON.parse(text), paths, depth + 1);
        return;
      } catch { /* Tool text is not always JSON. */ }
    }
    const markdown = extractLocalMarkdownImagePaths(text);
    const candidates = markdown.length ? markdown : text.split(/\r?\n/).map(line =>
      line.trim().replace(/^(?:[-*]\s+|(?:image (?:saved|written) to|saved (?:to|at)|(?:image )?path:)\s*)/i, '')
        .replace(/^<path>(.*?)<\/path>$/i, '$1').replace(/^["'\x60](.*)["'\x60]$/, '$1'));
    for (const path of candidates) {
      if (!/^(?:data:|https?:|\/\/)/i.test(path) && !/[\r\n<>]/.test(path)
        && /\.(?:png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(path)) paths.add(path);
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'data') mcpImagePaths(child, paths, depth + 1);
    }
  }
}

function codexImageEvent(item: Record<string, unknown>, completed: boolean): CanonicalEvent | undefined {
  const kind = completed ? 'command_output' : 'command';
  if (item.type === 'image_view' || item.type === 'image_generation') {
    const generated = item.type === 'image_generation';
    const path = generated ? item.saved_path : item.path;
    const command = generated ? 'image_generation' : 'view_image';
    const hasPath = typeof path === 'string' && !!path.trim();
    return {
      kind, title: generated ? 'Generated image' : 'Read image',
      command: hasPath ? command + ' ' + shortenPath(path) : command,
      ...(generated && typeof item.revised_prompt === 'string' ? { text: item.revised_prompt } : {}),
      ...(hasPath ? { images: [streamImageRef(path, generated ? 'generated' : 'tool')] } : {}),
    };
  }
  if (item.type === 'mcp_tool_call') {
    const paths = new Set<string>();
    mcpImagePaths(item.arguments, paths);
    mcpImagePaths(item.result, paths);
    if (paths.size) {
      const command = String(item.tool || 'mcp_tool_call');
      return { kind, title: 'Read image', command, images: [...paths].map(path => streamImageRef(path, 'tool')) };
    }
  }
}

export const codexAdapter: BackendAdapter = {
  id: 'codex',
  supportedProtocols: new Set<GatewayProtocol>(['native-oauth', 'openai-responses']),

  prepareIsolation({ dataDir, gateway, secret, model, baseEnv, codexHomeOverride }): PreparedIsolation {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    const secrets: string[] = [];

    if (gateway.protocol === 'native-oauth') {
      const managedHome = codexHomeOverride || resolveCodexHome(baseEnv, dataDir);
      const accountPath = relative(getCodexAccountsHomesDir(dataDir), managedHome);
      const poolHome = accountPath !== '' && accountPath !== '..' && !accountPath.startsWith('..' + sep) && !isAbsolute(accountPath);
      mkdirSync(managedHome, { recursive: true });
      env.CODEX_HOME = managedHome;
      try {
        secrets.push(...codexAuthSecrets(readJsonSafe(join(managedHome, 'auth.json'))));
      } catch { /* Codex can also authenticate without a readable auth.json. */ }
      return {
        env,
        isolatedHomeDir: managedHome,
        // Standalone Codex can select no Windows sandbox in a fresh plugin home.
        // An existing or user-supplied home retains its own sandbox preferences.
        preferWindowsMxc: process.platform === 'win32'
          && (poolHome || relative(getBackendHomeDir(dataDir, 'codex'), managedHome) === '')
          && !existsSync(join(managedHome, 'config.toml')),
        secrets,
      };
    }

    const isolatedHomeDir = getIsolatedHomeDir(dataDir, 'codex', gateway.id);
    mkdirSync(isolatedHomeDir, { recursive: true });

    const lines = [
      '# Auto-generated by Agy Hub — isolated per-gateway Codex config',
      'model_provider = "agy_gateway"',
    ];
    if (model) {
      lines.push(`model = "${tomlEscape(model)}"`);
    }
    lines.push(
      '',
      '[model_providers.agy_gateway]',
      `name = "${tomlEscape(gateway.name || gateway.id)}"`,
      `base_url = "${tomlEscape(gateway.base_url)}"`,
      'wire_api = "responses"',
      'env_key = "AGY_HUB_API_KEY"',
    );
    const headerEntries = Object.entries(gateway.extra_headers || {});
    if (headerEntries.length > 0) {
      lines.push('');
      lines.push('[model_providers.agy_gateway.http_headers]');
      for (const [k, v] of headerEntries) {
        lines.push(`"${tomlEscape(k)}" = "${tomlEscape(v)}"`);
      }
    }

    atomicWriteText(join(isolatedHomeDir, 'config.toml'), lines.join('\n') + '\n', 0o600);
    env.CODEX_HOME = isolatedHomeDir;
    if (secret) {
      env.AGY_HUB_API_KEY = secret;
      secrets.push(secret);
    }

    return {
      env,
      isolatedHomeDir,
      preferWindowsMxc: process.platform === 'win32',
      secrets,
    };
  },

  buildCommand(input: AdapterExecutionInput, prepared: PreparedIsolation): { args: string[]; stdinText: string } {
    const args: string[] = ['exec'];
    if (input.yolo) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('--sandbox', input.sandbox, '-c', 'approval_policy="never"');
      if (prepared.preferWindowsMxc && input.sandbox !== 'danger-full-access') {
        args.push('-c', 'features.prefer_mxc=true');
      }
    }
    if (input.reasoningSummary && input.reasoningSummary !== 'none') {
      args.push('-c', `model_reasoning_summary="${input.reasoningSummary}"`);
    }
    args.push('--cd', input.cd);
    if (input.skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    args.push('--json');
    if (input.model) {
      args.push('--model', input.model);
    }
    if (input.reasoningEffort) {
      args.push('-c', `model_reasoning_effort="${input.reasoningEffort}"`);
    }
    if (input.sessionId) args.push('resume');
    for (const img of input.image) {
      args.push('--image', img);
    }
    if (input.sessionId) {
      args.push(input.sessionId);
    }
    args.push('-');

    return { args, stdinText: input.prompt };
  },

  parseStreamLine(line: string, state: AdapterStreamState): ParsedLineOutput {
    const out: ParsedLineOutput = { events: [], errors: [], finalMessages: [] };
    const trimmed = line.trim();
    if (!trimmed) return out;

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
      payload = parsed as Record<string, unknown>;
    } catch {
      return out;
    }

    const eventType = String(payload.type || '').trim();
    if (eventType === 'thread.started' && typeof payload.thread_id === 'string' && payload.thread_id.trim()) {
      out.sessionId = payload.thread_id.trim();
      return out;
    }

    if (eventType === 'turn.started') {
      out.events.push({ kind: 'status', title: 'Turn started', raw_type: eventType, advance_phase: true });
      return out;
    }

    if (eventType === 'turn.completed') {
      out.completed = true;
      if (payload.usage && typeof payload.usage === 'object') {
        const u = payload.usage as Record<string, unknown>;
        out.usage = {
          input_tokens: Number(u.input_tokens || 0),
          cached_input_tokens: Number(u.cached_input_tokens || 0),
          output_tokens: Number(u.output_tokens || 0),
          reasoning_output_tokens: Number(u.reasoning_output_tokens || 0),
        };
      }
      return out;
    }

    if (eventType === 'error') {
      const msg = String(payload.message || '').trim();
      if (msg) {
        if (RECONNECTING_RE.test(msg)) {
          out.events.push({ kind: 'reconnect', title: 'Reconnecting', text: msg, raw_type: eventType });
        } else {
          out.errors.push(msg);
          out.events.push({ kind: 'error', title: 'Error', text: msg, raw_type: eventType });
        }
      }
      return out;
    }

    if (eventType === 'turn.failed') {
      const errObj = payload.error as Record<string, unknown> | undefined;
      const msg = String(errObj?.message || payload.message || 'Turn failed').trim();
      out.errors.push(msg);
      out.events.push({ kind: 'error', title: 'Turn failed', text: msg, raw_type: eventType });
      return out;
    }

    const item = payload.item;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return out;
    const itemObj = item as Record<string, unknown>;
    const itemType = String(itemObj.type || '').trim();
    const itemId = String(itemObj.id || '').trim();

    if (eventType === 'item.started') {
      if (itemId) state.itemStartTimes.set(itemId, performance.now());
      const image = codexImageEvent(itemObj, false);
      if (image) out.events.push({ ...image, raw_type: eventType + ':' + itemType });
      if (itemType === 'command_execution') {
        const cmd = String(itemObj.command || '').trim();
        if (cmd) {
          out.events.push({
            kind: 'command',
            title: 'Command',
            command: cmd,
            raw_type: 'item.started:command_execution',
          });
        }
      }
      return out;
    }

    if (eventType === 'item.updated') {
      if (itemType === 'reasoning') {
        const text = String(itemObj.text || '').trim();
        if (text) {
          out.events.push({
            kind: 'step',
            title: 'Reasoning',
            text,
            raw_type: 'item.updated',
          });
        }
      } else if (itemType === 'agent_message') {
        const text = String(itemObj.text || '');
        if (text.trim()) {
          out.events.push({
            kind: 'step',
            title: 'Drafting response',
            text,
            raw_type: 'item.updated',
          });
        }
      }
      return out;
    }

    if (eventType === 'item.completed') {
      const startMono = itemId ? state.itemStartTimes.get(itemId) : undefined;
      if (itemId) state.itemStartTimes.delete(itemId);
      const durationMs = startMono !== undefined ? Math.max(0, Math.round(performance.now() - startMono)) : 0;

      const image = codexImageEvent(itemObj, true);
      if (image) {
        out.events.push({ ...image, duration_ms: durationMs, raw_type: eventType + ':' + itemType });
      } else if (itemType === 'agent_message') {
        const text = String(itemObj.text || '');
        const isAnswer = itemObj.phase !== 'commentary';
        if (itemObj.phase === 'final_answer') out.finalOutput = text;
        if (text) {
          if (isAnswer) out.finalMessages.push(text);
          out.events.push({
            kind: 'message',
            title: 'Assistant',
            text,
            duration_ms: durationMs,
            raw_type: 'item.completed:agent_message',
            is_final_message: isAnswer,
          });
        }
      } else if (itemType === 'reasoning') {
        const text = String(itemObj.text || '').trim();
        if (text) {
          out.events.push({
            kind: 'step',
            title: 'Reasoning',
            text,
            duration_ms: durationMs,
            raw_type: 'item.completed:reasoning',
          });
        }
      } else if (itemType === 'command_execution') {
        const cmd = String(itemObj.command || '').trim();
        const agg = String(itemObj.aggregated_output || '');
        const exitCode = typeof itemObj.exit_code === 'number' ? itemObj.exit_code : null;
        out.events.push({
          kind: 'command_output',
          title: 'Command output',
          command: cmd,
          text: agg,
          exit_code: exitCode,
          duration_ms: durationMs,
          raw_type: 'item.completed:command_execution',
        });
      } else if (itemType === 'file_change') {
        const text = formatFileChanges(itemObj);
        if (text) {
          out.events.push({
            kind: 'step',
            title: 'File changes',
            text,
            duration_ms: durationMs,
            raw_type: 'item.completed:file_change',
          });
        }
      } else if (itemType === 'todo_list') {
        const text = formatTodoList(itemObj);
        if (text) {
          out.events.push({
            kind: 'step',
            title: 'Todo list',
            text,
            duration_ms: durationMs,
            raw_type: 'item.completed:todo_list',
          });
        }
      } else if (itemType === 'error') {
        const msg = String(itemObj.message || '').trim();
        if (msg) {
          const warning = isCodexFeatureWarning(msg);
          out.events.push({
            kind: warning ? 'warning' : 'error',
            title: warning ? 'Codex warning' : 'Item error',
            text: msg,
            duration_ms: durationMs,
            raw_type: 'item.completed:error',
          });
        }
      }
    }

    return out;
  },
};
