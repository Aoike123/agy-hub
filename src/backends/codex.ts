import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { codexAuthSecrets } from '../core/codex-accounts.js';
import { atomicWriteText, readJsonSafe } from '../core/fs-atomic.js';
import { ALLOWED_UPLOAD_MIMES, extractLocalMarkdownImagePaths, sniffImageMime } from '../core/media.js';
import { shortenPath, streamImageRef } from './base.js';
import { resolveChromeMcpLaunchSpec } from './chrome-mcp.js';
import { getBackendHomeDir, getCodexAccountsHomesDir, getIsolatedHomeDir, resolveCodexHome } from '../core/paths.js';
import type { GatewayProtocol } from '../core/types.js';
import type {
  AdapterExecutionInput,
  AdapterStreamState,
  BackendAdapter,
  CanonicalEvent,
  ParsedLineOutput,
  PreparedIsolation,
  StreamImageRef,
} from './base.js';

interface CodexIsolation extends PreparedIsolation {
  chromeMcp?: ReturnType<typeof resolveChromeMcpLaunchSpec>;
  gatewayProvider?: { baseUrl: string; headerEnv: Record<string, string> };
}

const RECONNECTING_RE = /^Reconnecting\.\.\.\s+\d+\/\d+/;
const gatewayShellExclusions = ['AGY_HUB_API_KEY', 'AGY_HUB_GW_HDR_*'];
const terminalAgentStates = new Set(['completed', 'failed', 'errored', 'interrupted', 'shutdown', 'not_found', 'closed', 'cancelled']);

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
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function captureMcpImage(home: string, data: string): StreamImageRef | undefined {
  const encoded = data.replace(/\s/g, '');
  if (!/^[a-z\d+/]+={0,2}$/i.test(encoded) || encoded.length % 4 === 1
    || (encoded.endsWith('=') && encoded.length % 4 !== 0)) return;
  const bytes = Buffer.from(encoded, 'base64');
  const mime = sniffImageMime(bytes);
  if (!mime || !ALLOWED_UPLOAD_MIMES.some(allowed => allowed === mime)) return;
  const ext = mime === 'image/jpeg' ? 'jpg' : mime.slice('image/'.length);
  const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '.' + ext;
  try {
    const dir = join(realpathSync(home), 'captured');
    mkdirSync(dir, { recursive: true });
    if (relative(dir, realpathSync(dir))) return;
    const path = join(dir, name);
    try {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(path).isFile()) return;
    }
    return { ...streamImageRef(path, 'tool'), mime, bytes: bytes.length };
  } catch {
    // An unavailable capture directory must not interrupt the event stream.
    return;
  }
}

function mcpCallLabel(item: Record<string, unknown>) {
  const name = stringField(item.tool) || 'mcp_tool_call';
  const server = stringField(item.server);
  const prefix = 'mcp__chrome__';
  if (server !== 'chrome' && !name.startsWith(prefix)) {
    const tool = server ? server + ':' + name : name;
    return { tool, title: 'MCP', command: tool };
  }
  const action = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  const tool = prefix + action;
  let args = item.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { /* Some tools send plain text arguments. */ }
  }
  const url = stringField(record(args).url);
  if (url && (action === 'navigate_page' || action === 'new_page')) {
    return { tool, title: 'Browse', command: 'Browse ' + url };
  }
  if (action === 'take_screenshot') return { tool, title: 'Screenshot', command: 'Screenshot' };
  if (action === 'take_snapshot') return { tool, title: 'Snapshot page', command: 'Snapshot page' };
  return { tool, title: 'Browser', command: 'Browser · ' + action.replaceAll('_', ' ') };
}

function mcpCallEvent(item: Record<string, unknown>, completed: boolean, home?: string): CanonicalEvent {
  const paths = new Set<string>();
  mcpImagePaths(item.arguments, paths);
  mcpImagePaths(item.result, paths);
  const images = new Map([...paths].map(path => [path, streamImageRef(path, 'tool')]));
  const result = record(item.result);
  const output: string[] = [];
  if (completed && Array.isArray(result.content)) {
    for (const entry of result.content) {
      const block = record(entry);
      if (block.type === 'text' && typeof block.text === 'string') output.push(block.text);
      if (home && block.type === 'image' && typeof block.data === 'string') {
        const image = captureMcpImage(home, block.data);
        if (image) images.set(image.path, image);
      }
    }
  }
  const error = stringField(record(item.error).message) || stringField(item.error);
  if (error) output.push(error);
  const failed = item.error || result.isError || item.status === 'failed';
  return {
    kind: completed ? 'command_output' : 'command',
    ...mcpCallLabel(item),
    ...(completed ? { text: output.join('\n'), exit_code: failed ? 1 : 0 } : {}),
    ...(images.size ? { images: [...images.values()] } : {}),
    ...(typeof item.browser_session_id === 'string' ? { browser_session_id: item.browser_session_id } : {}),
  };
}

function codexToolEvents(item: Record<string, unknown>, completed: boolean, home?: string): CanonicalEvent[] {
  const kind = completed ? 'command_output' : 'command';
  if (item.type === 'mcp_tool_call') return [mcpCallEvent(item, completed, home)];
  if (item.type === 'web_search') {
    const query = stringField(item.query) || stringField(record(item.action).query);
    return [{ kind, title: 'Search', tool: 'web_search', command: query ? 'Search ' + query : 'Search' }];
  }
  if (item.type === 'collab_tool_call') {
    const command = stringField(item.tool) || 'subagent';
    const parent = stringField(item.sender_thread_id) || stringField(item.parent_agent_id);
    const states = record(item.agents_states);
    const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids.map(stringField) : [];
    const ids = new Set([...receivers, ...Object.keys(states), stringField(item.agent_id)].filter(Boolean));
    const wait = command === 'wait' || command === 'wait_agent';
    const agentTitle = (stringField(item.agent_title) || stringField(item.prompt) || (wait ? 'Subagent' : command)).slice(0, 48).trimEnd();
    if (!ids.size) ids.add('codex-subagent-' + (stringField(item.id) || '1'));
    const events: CanonicalEvent[] = [];
    for (const id of ids) {
      const agent = { agent_id: id, ...(parent ? { parent_agent_id: parent } : {}) };
      const state = record(states[id]);
      const message = stringField(state.message);
      events.push({
        kind, title: 'Subagent', tool: 'subagent', command, agent_title: agentTitle, ...agent,
        ...(completed ? { exit_code: item.status === 'failed' ? 1 : 0 } : {}),
        ...(completed && message ? { text: message } : {}),
      });
      const status = stringField(state.status);
      if (completed && (wait || command === 'close_agent' || terminalAgentStates.has(status))) {
        events.push({ kind: 'status', title: 'Subagent ' + id + ' ended', ...agent, text: message || status });
      }
    }
    return events;
  }
  const image = codexImageEvent(item, completed);
  return image ? [image] : [];
}

export const codexAdapter: BackendAdapter = {
  id: 'codex',
  supportedProtocols: new Set<GatewayProtocol>(['native-oauth', 'openai-responses']),

  prepareIsolation({ dataDir, gateway, secret, model, baseEnv, codexHomeOverride, browser, subagent, browserPath, sandbox, runId }): CodexIsolation {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    const secrets: string[] = [];
    const isolatedHomeDir = gateway.protocol === 'native-oauth'
      ? codexHomeOverride || resolveCodexHome(baseEnv, dataDir)
      : getIsolatedHomeDir(dataDir, 'codex', gateway.id);
    mkdirSync(isolatedHomeDir, { recursive: true });
    env.CODEX_HOME = isolatedHomeDir;
    const chromeMcp = browser === true && sandbox !== 'read-only'
      ? resolveChromeMcpLaunchSpec({
        dataDir,
        isolatedHomeDir,
        env,
        browserPath,
        browserUrl: env.AGY_HUB_BROWSER_URL?.trim(),
        runId,
        injectInstructions: true,
        visionCapable: true,
      }) : null;
    const isolation = {
      isolatedHomeDir,
      env,
      secrets,
      chromeMcp,
      browserEnabled: chromeMcp !== null,
      subagentEnabled: subagent !== false,
    };

    if (gateway.protocol === 'native-oauth') {
      const accountPath = relative(getCodexAccountsHomesDir(dataDir), isolatedHomeDir);
      const poolHome = accountPath !== '' && accountPath !== '..' && !accountPath.startsWith('..' + sep) && !isAbsolute(accountPath);
      try {
        secrets.push(...codexAuthSecrets(readJsonSafe(join(isolatedHomeDir, 'auth.json'))));
      } catch { /* Codex can also authenticate without a readable auth.json. */ }
      return {
        ...isolation,
        // Standalone Codex can select no Windows sandbox in a fresh plugin home.
        // An existing or user-supplied home retains its own sandbox preferences.
        preferWindowsMxc: process.platform === 'win32'
          && (poolHome || relative(getBackendHomeDir(dataDir, 'codex'), isolatedHomeDir) === '')
          && !existsSync(join(isolatedHomeDir, 'config.toml')),
      };
    }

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
      '',
      '[shell_environment_policy]',
      `exclude = ["${gatewayShellExclusions.join('", "')}"]`,
    );
    const headerEnv = Object.fromEntries(Object.entries(gateway.extra_headers ?? {}).map(([header, value], index) => {
      const variable = 'AGY_HUB_GW_HDR_' + index;
      env[variable] = value;
      secrets.push(value);
      return [header, variable];
    }));
    atomicWriteText(join(isolatedHomeDir, 'config.toml'), lines.join('\n') + '\n', 0o600);
    if (secret) {
      env.AGY_HUB_API_KEY = secret;
      secrets.push(secret);
    } else delete env.AGY_HUB_API_KEY;

    return {
      ...isolation,
      gatewayProvider: { baseUrl: gateway.base_url, headerEnv },
      preferWindowsMxc: process.platform === 'win32',
    };
  },

  buildCommand(input: AdapterExecutionInput, prepared: CodexIsolation): { args: string[]; stdinText: string } {
    const args: string[] = [
      'exec',
      '-c', 'features.browser_use=false',
      '-c', 'features.browser_use_external=false',
      '-c', 'features.in_app_browser=false',
    ];
    if (prepared.subagentEnabled === false) {
      args.push(
        '-c', 'features.multi_agent=false',
        '-c', 'features.multi_agent_v2=false',
      );
    }
    let stdinText = input.prompt;
    if (prepared.gatewayProvider) {
      // Runs share the sessions directory. Bind the URL and the header names to this process's keys.
      const { baseUrl, headerEnv } = prepared.gatewayProvider;
      const headers = Object.entries(headerEnv).map(([header, variable]) => JSON.stringify(header) + ' = ' + JSON.stringify(variable));
      args.push('-c', 'model_providers.agy_gateway.base_url=' + JSON.stringify(baseUrl),
        '-c', 'model_providers.agy_gateway.env_http_headers={ ' + headers.join(', ') + ' }',
        '-c', 'shell_environment_policy.exclude=' + JSON.stringify(gatewayShellExclusions));
    }
    const chrome = prepared.chromeMcp;
    if (chrome && prepared.browserEnabled && input.sandbox !== 'read-only') {
      const envEntries = Object.entries(chrome.env).map(([key, value]) => JSON.stringify(key) + ' = ' + JSON.stringify(value));
      args.push('-c', 'mcp_servers.chrome.command=' + JSON.stringify(chrome.command),
        '-c', 'mcp_servers.chrome.args=' + JSON.stringify(chrome.args),
        '-c', 'mcp_servers.chrome.env={ ' + envEntries.join(', ') + ' }',
        '-c', 'mcp_servers.chrome.default_tools_approval_mode="approve"',
        '-c', 'mcp_servers.chrome.startup_timeout_sec=30',
        '-c', 'mcp_servers.chrome.tool_timeout_sec=86400',
        '-c', 'mcp_servers.chrome.required=true');
    }
    if (input.yolo) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('--sandbox', input.sandbox, '-c', 'approval_policy="never"');
      if (input.sandbox === 'workspace-write') {
        args.push('-c', `sandbox_workspace_write.network_access=${input.networkAccess === false ? 'false' : 'true'}`);
      }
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

    return { args, stdinText };
  },

  parseStreamLine(line: string, state: AdapterStreamState, isolatedHomeDir?: string): ParsedLineOutput {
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
      for (const event of codexToolEvents(itemObj, false, isolatedHomeDir)) {
        out.events.push({ ...event, raw_type: eventType + ':' + itemType });
      }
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

      for (const event of codexToolEvents(itemObj, true, isolatedHomeDir)) {
        out.events.push({ ...event, duration_ms: durationMs, raw_type: eventType + ':' + itemType });
      }
      if (itemType === 'agent_message') {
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
