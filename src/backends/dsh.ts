import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteText } from '../core/fs-atomic.js';
import { getIsolatedHomeDir } from '../core/paths.js';
import type { DshSessionMode, GatewayProtocol } from '../core/types.js';
import { shortenPath, streamImageRef } from './base.js';
import type {
  AdapterExecutionInput,
  AdapterStreamState,
  BackendAdapter,
  ParsedLineOutput,
  PreparedIsolation,
} from './base.js';

interface ActiveDshCall {
  toolKey: string;
  imagePath?: string;
  title: string;
  command: string;
  startMono: number;
  ignoreResult?: boolean;
}

interface DshStreamTracker {
  reasoningBuffer: string;
  textBuffer: string;
  activeCalls: Map<string, ActiveDshCall>;
}

const dshTrackers = new WeakMap<AdapterStreamState, DshStreamTracker>();

function getTracker(state: AdapterStreamState): DshStreamTracker {
  let tracker = dshTrackers.get(state);
  if (!tracker) {
    tracker = {
      reasoningBuffer: '',
      textBuffer: '',
      activeCalls: new Map<string, ActiveDshCall>(),
    };
    dshTrackers.set(state, tracker);
  }
  return tracker;
}

function parseInputObject(rawInput: unknown): Record<string, unknown> | null {
  if (!rawInput) return null;
  if (typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function strField(obj: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!obj) return '';
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractPatchTargets(patchText: string): string {
  const files: string[] = [];
  const re = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(patchText)) !== null) {
    const short = shortenPath(match[1]);
    if (short && !files.includes(short)) files.push(short);
    if (files.length >= 4) break;
  }
  return files.join(', ');
}

function formatDshToolCall(
  toolName: string,
  toolKey: string,
  payload: Record<string, unknown>,
): { kind: 'command' | 'step'; title: string; command: string; text?: string; ignoreResult?: boolean; imagePath?: string } {
  const inputObj = parseInputObject(payload.input);
  const directCmd = typeof payload.command === 'string' ? payload.command.trim() : '';

  if (toolKey === 'pwsh' || toolKey === 'bash' || toolKey === 'powershell' || toolKey === 'sh' || toolKey === 'terminal_send') {
    const cmd = directCmd || strField(inputObj, ['command', 'cmd', 'script', 'input']);
    return { kind: 'command', title: 'Command', command: cmd || toolName };
  }

  if (toolKey === 'read' || toolKey === 'read_image') {
    const path = strField(inputObj, ['file_path', 'path', 'file', 'target_file']);
    const target = shortenPath(path);
    if (toolKey === 'read_image') {
      return { kind: 'command', title: 'Read image', command: ('read_image ' + target).trim(), imagePath: path };
    }
    const offset = typeof inputObj?.offset === 'number' ? inputObj.offset : null;
    const limit = typeof inputObj?.limit === 'number' ? inputObj.limit : null;
    let range = '';
    if (offset !== null && limit !== null) range = `:${offset}-${offset + Math.max(0, limit - 1)}`;
    else if (offset !== null) range = `:${offset}+`;
    return {
      kind: 'command',
      title: 'Read',
      command: target ? `read ${target}${range}` : 'read',
    };
  }

  if (toolKey === 'write') {
    const target = shortenPath(strField(inputObj, ['file_path', 'path', 'file', 'target_file']));
    return {
      kind: 'command',
      title: 'Write',
      command: target ? `write ${target}` : 'write',
    };
  }

  if (toolKey === 'edit' || toolKey === 'str_replace_editor') {
    const target = shortenPath(strField(inputObj, ['file_path', 'path', 'file', 'target_file']));
    return {
      kind: 'command',
      title: 'Edit',
      command: target ? `edit ${target}` : 'edit',
    };
  }

  if (toolKey === 'apply_patch') {
    const patchBody = strField(inputObj, ['patch', 'input', 'diff']);
    const targets = patchBody ? extractPatchTargets(patchBody) : '';
    return {
      kind: 'command',
      title: 'Edit',
      command: targets ? `apply_patch ${targets}` : 'apply_patch',
    };
  }

  if (toolKey === 'glob') {
    const pattern = strField(inputObj, ['pattern', 'glob']);
    const dir = shortenPath(strField(inputObj, ['path', 'dir', 'cwd']));
    const cmd = `glob ${pattern || '*'}${dir ? ` in ${dir}` : ''}`;
    return { kind: 'command', title: 'Search', command: cmd };
  }

  if (toolKey === 'grep') {
    const pattern = strField(inputObj, ['pattern', 'query', 'regex']);
    const dir = shortenPath(strField(inputObj, ['path', 'dir', 'glob']));
    const cmd = `grep ${pattern || ''}${dir ? ` in ${dir}` : ''}`.trim();
    return { kind: 'command', title: 'Search', command: cmd };
  }

  if (toolKey === 'working_directory') {
    return { kind: 'command', title: 'Workspace', command: 'working_directory' };
  }

  if (toolKey === 'todo_write') {
    const todos = inputObj?.todos;
    if (Array.isArray(todos)) {
      const formatted = todos
        .map((item) => {
          if (!item || typeof item !== 'object') return '';
          const rec = item as Record<string, unknown>;
          const status = String(rec.status || '').toLowerCase();
          const done = status === 'completed' || status === 'done' || rec.completed === true;
          const content = String(rec.content ?? rec.text ?? rec.title ?? '').trim();
          return content ? `[${done ? 'x' : ' '}] ${content}` : '';
        })
        .filter(Boolean)
        .join('\n');
      if (formatted) {
        return { kind: 'step', title: 'Todo list', command: 'todo_write', text: formatted, ignoreResult: true };
      }
    }
  }

  if (toolKey === 'run_code') {
    const desc = strField(inputObj, ['description', 'desc']);
    const clippedDesc = desc.length > 120 ? `${desc.slice(0, 120)}…` : desc;
    return {
      kind: 'command',
      title: 'PTC',
      command: clippedDesc ? `run_code: ${clippedDesc}` : 'run_code',
    };
  }

  if (toolKey === 'subagent' || toolKey === 'subagent_fork') {
    const target = strField(inputObj, ['agent_preset', 'name', 'task', 'prompt', 'description']);
    const clipped = target.length > 120 ? `${target.slice(0, 120)}…` : target;
    return {
      kind: 'command',
      title: 'Subagent',
      command: clipped ? `${toolKey} ${clipped}` : toolKey,
    };
  }

  if (toolKey === 'web_search' || toolKey === 'web_fetch') {
    const target = strField(inputObj, ['query', 'url', 'q']);
    const clipped = target.length > 120 ? `${target.slice(0, 120)}…` : target;
    return {
      kind: 'command',
      title: 'Web',
      command: clipped ? `${toolKey} ${clipped}` : toolKey,
    };
  }

  if (toolKey === 'skill') {
    const name = strField(inputObj, ['name', 'skill', 'id']);
    return {
      kind: 'command',
      title: 'Skill',
      command: name ? `skill ${name}` : 'skill',
    };
  }

  if (toolKey === 'workflow') {
    const desc = strField(inputObj, ['description', 'name', 'task']);
    const clipped = desc.length > 120 ? `${desc.slice(0, 120)}…` : desc;
    return {
      kind: 'command',
      title: 'Workflow',
      command: clipped ? `workflow ${clipped}` : 'workflow',
    };
  }

  const summaryArg = directCmd || strField(inputObj, [
    'command', 'query', 'url', 'pattern', 'file_path', 'path', 'description', 'name', 'id',
  ]);
  const clipped = summaryArg.length > 120 ? `${summaryArg.slice(0, 120)}…` : summaryArg;
  return {
    kind: 'command',
    title: toolName,
    command: clipped ? `${toolName} ${clipped}` : toolName,
  };
}

function readImageResult(text: string, fallback?: string) {
  const path = /<path>([\s\S]*?)<\/path>/i.exec(text)?.[1].trim() || fallback;
  if (!path) return;
  const image = streamImageRef(path, 'tool');
  const content = /<content>([\s\S]*?)<\/content>/i.exec(text)?.[1] || '';
  const dimensions = /(\d+)\s*[x×]\s*(\d+)/i.exec(content);
  const bytes = /(\d+)\s+bytes\b/i.exec(content);
  const mime = /\bimage\/[\w.+-]+/i.exec(content);
  if (dimensions) {
    image.width = Number(dimensions[1]);
    image.height = Number(dimensions[2]);
  }
  if (bytes) image.bytes = Number(bytes[1]);
  if (mime) image.mime = mime[0].toLowerCase();
  return image;
}

function yamlQuote(val: string): string {
  return JSON.stringify(String(val ?? ''));
}

function mapDshReasoningEffort(effort: string | undefined): string {
  const normalized = String(effort ?? '').trim().toLowerCase();
  if (!normalized) return '';
  if (normalized === 'none') return 'off';
  if (normalized === 'ultra') return 'max';
  return normalized;
}

function mapProtocolToDshApi(protocol: GatewayProtocol): string {
  if (protocol === 'anthropic-messages') return 'anthropic-messages';
  if (protocol === 'openai-responses') return 'openai-responses';
  return 'openai-completions';
}

const HEADLESS_ALWAYS_DISABLED_PLUGIN_IDS = [
  'session-title-llm',
  'session-telemetry-otel',
  'llm-deepseek',
  'llm-deepseek-account',
  'plugin-package-inventory-deepseek',
  'session-log-deepseek',
  'plan-mode',
  'command-feedback',
  'command-compact',
  'user-questions',
  'remote-access',
  'typert-gateway',
  'typert-loader',
] as const;

const COMPACT_ONLY_DISABLED_PLUGIN_IDS = [
  'tool-agent-team',
  'agent-team',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'subagent-spawn-in-process',
  'subagent-fork-in-process',
  'subagent',
  'tool-workflow',
  'workflow-ptc',
  'ptc-runtime',
  'tool-goal',
  'goal',
  'goal-round-driver',
  'command-goal',
  'tool-web',
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  'tool-skill',
  'skill',
  'skill-filesystem',
  'tool-todo',
  'tool-jobs',
  'mcp-resources',
] as const;

const PTC_ONLY_DISABLED_PLUGIN_IDS = [
  'workflow-ptc',
  'tool-workflow',
] as const;

function cleanupLegacyBrokenConfig(isolatedHomeDir: string): void {
  try {
    const legacySettings = join(isolatedHomeDir, 'settings.yaml');
    if (existsSync(legacySettings)) {
      const content = readFileSync(legacySettings, 'utf8');
      if (content.startsWith('# Auto-generated by Agy Hub')) {
        rmSync(legacySettings, { force: true });
      }
    }
  } catch {
    // best-effort cleanup
  }
  try {
    const legacyPatch = join(isolatedHomeDir, 'profiles', 'headless', 'cordis.patch.yml');
    if (existsSync(legacyPatch)) {
      const content = readFileSync(legacyPatch, 'utf8');
      if (content.includes('llm-custom-provider')) {
        rmSync(legacyPatch, { force: true });
      }
    }
  } catch {
    // best-effort cleanup
  }
}

export const dshAdapter: BackendAdapter = {
  id: 'dsh',
  supportedProtocols: new Set<GatewayProtocol>([
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
  ]),

  prepareIsolation({ dataDir, gateway, secret, model, reasoningEffort, sandbox, dshSessionMode, baseEnv }): PreparedIsolation {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    const secrets: string[] = [];
    const sessionMode: DshSessionMode = dshSessionMode === 'standard' || dshSessionMode === 'ptc'
      ? dshSessionMode
      : 'compact';

    const isolatedHomeDir = getIsolatedHomeDir(dataDir, 'dsh', gateway.id);
    mkdirSync(isolatedHomeDir, { recursive: true });
    cleanupLegacyBrokenConfig(isolatedHomeDir);

    const dshApi = mapProtocolToDshApi(gateway.protocol);
    const effectiveModel = (model || gateway.default_model || 'deepseek-chat').trim();
    const declaredModels: string[] = [];
    for (const candidate of [effectiveModel, ...(gateway.models || [])]) {
      const trimmed = String(candidate || '').trim();
      if (trimmed && !declaredModels.includes(trimmed)) {
        declaredModels.push(trimmed);
      }
    }

    const dshEffort = mapDshReasoningEffort(reasoningEffort);
    const headerEntries = Object.entries(gateway.extra_headers || {}).filter(([k]) => k.trim().length > 0);
    const tapUrl = new URL('./dsh-stream-tap.js', import.meta.url);
    const hasTap = existsSync(fileURLToPath(tapUrl));
    const disabledIds: string[] = [
      ...HEADLESS_ALWAYS_DISABLED_PLUGIN_IDS,
      ...(sessionMode === 'compact' ? COMPACT_ONLY_DISABLED_PLUGIN_IDS : []),
      ...(sessionMode === 'ptc' ? PTC_ONLY_DISABLED_PLUGIN_IDS : []),
    ];
    const executorPinLines: string[] = sessionMode === 'ptc'
      ? [
          '- id: tool-executor-native',
          '  disabled: true',
          '- id: tool-executor-ptc',
          '  disabled: false',
          '- id: ptc-runtime',
          '  disabled: false',
        ]
      : [
          '- id: tool-executor-native',
          '  disabled: false',
          '- id: tool-executor-ptc',
          '  disabled: true',
        ];
    const patchLines: string[] = [
      `# Auto-generated by Agy Hub — Cordis overlay patch for DSH Headless (${sessionMode})`,
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      `      ${yamlQuote(gateway.id)}:`,
      `        displayName: ${yamlQuote(gateway.name || gateway.id)}`,
      `        api: ${yamlQuote(dshApi)}`,
      `        baseURL: ${yamlQuote(gateway.base_url)}`,
      ...(secret ? ['        apiKeyEnv: "AGY_HUB_API_KEY"'] : []),
      ...(headerEntries.length > 0
        ? [
            '        headers:',
            ...headerEntries.map(([k, v]) => `          ${yamlQuote(k)}: ${yamlQuote(v)}`),
          ]
        : []),
      '        models:',
      ...declaredModels.flatMap((m) => [
        `          - id: ${yamlQuote(m)}`,
        '            input: [text, image]',
        '            reasoningEfforts:',
        '              off: null',
        '              minimal: "minimal"',
        '              low: "low"',
        '              medium: "medium"',
        '              high: "high"',
        '              xhigh: "xhigh"',
        '              max: "max"',
      ]),
      '- id: agent-default-model',
      '  config:',
      `    provider: ${yamlQuote(gateway.id)}`,
      `    model: ${yamlQuote(effectiveModel)}`,
      ...(dshEffort ? [`    reasoningEffort: ${yamlQuote(dshEffort)}`] : []),
      ...(sessionMode === 'compact'
        ? [
            '- id: tool-result-pruner',
            '  config:',
            '    thresholdChars: 6000',
            '    headChars: 3000',
            '    tailChars: 1000',
            '- id: spill-policy',
            '  config:',
            '    maxInlineTokens: 8000',
          ]
        : []),
      ...disabledIds.flatMap((id) => [`- id: ${id}`, '  disabled: true']),
      ...executorPinLines,
      ...(hasTap
        ? [
            '- insert:',
            '    - id: agy-hub-stream-tap',
            `      name: ${yamlQuote(tapUrl.href)}`,
          ]
        : []),
    ];

    const patchFilePath = join(isolatedHomeDir, `agy-hub-${randomUUID()}.patch.yml`);
    atomicWriteText(patchFilePath, patchLines.join('\n') + '\n', 0o600);

    env.DSH_HOME = isolatedHomeDir;
    env.DSH_PERMISSION_MODE = sandbox;
    env.DSH_TELEMETRY_DISABLED = '1';
    delete env.DSH_PROFILE;
    delete env.DSH_REASONING_EFFORT;

    if (secret) {
      env.AGY_HUB_API_KEY = secret;
      secrets.push(secret);
    }

    return {
      env,
      isolatedHomeDir,
      patchFilePath,
      secrets,
    };
  },

  buildCommand(input: AdapterExecutionInput, prepared: PreparedIsolation): { args: string[]; stdinText: string } {
    const args: string[] = ['--profile', 'headless'];
    if (prepared.patchFilePath) {
      args.push('--patch', prepared.patchFilePath);
    }
    args.push(
      '--json',
      '--permission-mode',
      input.sandbox,
      '--approval-policy',
      'never',
    );
    if (input.sessionId) {
      args.push('--session-id', input.sessionId);
    }
    args.push('-');

    let stdinText = input.prompt;
    if (input.image.length) {
      stdinText += '\n\n[Attached image files — call `read_image` on these paths before answering:]\n'
        + input.image.map(path => '- ' + path).join('\n');
    }
    return { args, stdinText };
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

    const sid = payload.sessionId ?? payload.session_id ?? payload.thread_id;
    if (typeof sid === 'string' && sid.trim()) {
      out.sessionId = sid.trim();
    }

    if (payload.usage && typeof payload.usage === 'object') {
      const u = payload.usage as Record<string, unknown>;
      out.usage = {
        input_tokens: Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? 0),
        cached_input_tokens: Number(u.cacheReadTokens ?? u.cached_input_tokens ?? u.prompt_cache_hit_tokens ?? 0),
        output_tokens: Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? 0),
        reasoning_output_tokens: Number(u.reasoningTokens ?? u.reasoning_output_tokens ?? u.reasoning_tokens ?? 0),
      };
    }

    const tracker = getTracker(state);
    const evType = String(payload.type ?? payload.event ?? '').trim().toLowerCase();
    const rawText = String(payload.text ?? payload.content ?? payload.message ?? payload.output ?? '');
    const textVal = rawText.trim();

    if (evType === 'stream_reset') {
      tracker.reasoningBuffer = '';
      tracker.textBuffer = '';
      return out;
    }

    if (evType === 'thinking_delta') {
      if (rawText) {
        tracker.reasoningBuffer += rawText;
        if (tracker.reasoningBuffer.trim()) {
          out.events.push({
            kind: 'step',
            title: 'Reasoning',
            text: tracker.reasoningBuffer,
            raw_type: 'item.updated',
          });
        }
      }
      return out;
    }

    if (evType === 'text_delta') {
      if (rawText) {
        tracker.textBuffer += rawText;
        if (tracker.textBuffer.trim()) {
          out.events.push({
            kind: 'step',
            title: 'Drafting response',
            text: tracker.textBuffer,
            raw_type: 'item.updated',
          });
        }
      }
      return out;
    }

    if (evType === 'session' || evType === 'session.started' || evType === 'init') {
      out.events.push({ kind: 'status', title: 'DSH session started', raw_type: evType, advance_phase: true });
      return out;
    }

    if (evType === 'status') {
      const phase = String(payload.phase ?? '').trim().toLowerCase();
      if (phase === 'turn_start' || phase === 'step_start') {
        tracker.reasoningBuffer = '';
        tracker.textBuffer = '';
      }
      if (phase === 'turn_end' && payload.reason && typeof payload.reason === 'object') {
        const reasonObj = payload.reason as Record<string, unknown>;
        if (String(reasonObj.kind || '').toLowerCase() === 'error') {
          const errObj = reasonObj.error && typeof reasonObj.error === 'object'
            ? (reasonObj.error as Record<string, unknown>)
            : null;
          const errMsg = String(errObj?.message || reasonObj.message || 'DSH turn failed').trim();
          out.errors.push(errMsg);
          out.events.push({ kind: 'error', title: 'Error', text: errMsg, raw_type: 'turn_end' });
          return out;
        }
      }
      if (phase === 'turn_start') {
        out.events.push({ kind: 'status', title: 'DSH turn started', raw_type: phase, advance_phase: true });
      }
      return out;
    }

    if (evType === 'thinking' || evType === 'reasoning' || evType === 'thought') {
      tracker.reasoningBuffer = '';
      if (textVal) {
        out.events.push({ kind: 'step', title: 'Reasoning', text: textVal, raw_type: evType });
      }
      return out;
    }

    if (evType === 'text') {
      tracker.textBuffer = '';
      if (textVal) {
        state.seenMessageIds.add(`dsh-text:${textVal}`);
        out.events.push({
          kind: 'message',
          title: 'Assistant',
          text: rawText,
          raw_type: evType,
          is_final_message: false,
        });
      }
      return out;
    }

    if (evType === 'tool_call' || evType === 'command' || evType === 'tool.started') {
      tracker.reasoningBuffer = '';
      tracker.textBuffer = '';
      const callId = String(payload.callId ?? payload.id ?? payload.call_id ?? '');
      const toolName = String(payload.tool || payload.name || 'Tool').trim();
      const toolKey = toolName.toLowerCase();
      const mapped = formatDshToolCall(toolName, toolKey, payload);
      const nowMono = performance.now();
      if (callId) {
        state.itemStartTimes.set(callId, nowMono);
        tracker.activeCalls.set(callId, {
          toolKey,
          imagePath: mapped.imagePath,
          title: mapped.title,
          command: mapped.command,
          startMono: nowMono,
          ignoreResult: mapped.ignoreResult,
        });
      }
      if (mapped.kind === 'step') {
        out.events.push({
          kind: 'step',
          title: mapped.title,
          text: mapped.text || '',
          raw_type: evType,
        });
      } else {
        out.events.push({
          kind: 'command',
          title: mapped.title,
          command: mapped.command || textVal,
          ...(mapped.imagePath ? { images: [streamImageRef(mapped.imagePath, 'tool')] } : {}),
          raw_type: evType,
        });
      }
      return out;
    }

    if (evType === 'tool_result' || evType === 'command_output' || evType === 'tool.completed') {
      const callId = String(payload.callId ?? payload.id ?? payload.call_id ?? '');
      const activeCall = callId ? tracker.activeCalls.get(callId) : undefined;
      if (callId) tracker.activeCalls.delete(callId);
      const startMono = activeCall?.startMono ?? (callId ? state.itemStartTimes.get(callId) : undefined);
      if (callId) state.itemStartTimes.delete(callId);
      const durationMs = startMono !== undefined ? Math.max(0, Math.round(performance.now() - startMono)) : 0;
      const errDetail = payload.error && typeof payload.error === 'object'
        ? String((payload.error as Record<string, unknown>).message ?? JSON.stringify(payload.error))
        : String(payload.error ?? '');
      const resultText = String(payload.result ?? payload.output ?? payload.text ?? '') || errDetail;
      const exitCode = typeof payload.exit_code === 'number'
        ? payload.exit_code
        : (String(payload.status || '').toLowerCase() === 'error' ? 1 : 0);
      if (activeCall?.ignoreResult && exitCode === 0) {
        return out;
      }
      const toolKey = activeCall?.toolKey ?? String(payload.tool || payload.name || '').toLowerCase();
      const image = toolKey === 'read_image' && exitCode === 0 ? readImageResult(resultText, activeCall?.imagePath) : undefined;
      out.events.push({
        kind: 'command_output',
        ...(image ? { images: [image] } : {}),
        title: activeCall?.title || String(payload.tool || 'Tool output'),
        command: activeCall?.command || String(payload.command || payload.tool || ''),
        text: resultText,
        exit_code: exitCode,
        duration_ms: durationMs,
        raw_type: evType,
      });
      return out;
    }

    if (evType === 'warning') {
      if (textVal) {
        out.events.push({ kind: 'warning', title: 'DSH warning', text: textVal, raw_type: evType });
      }
      return out;
    }

    if (evType === 'error' || evType === 'failed') {
      const errMsg = String(
        (payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>).message : payload.error)
        ?? textVal,
      ).trim() || 'DSH execution error';
      out.errors.push(errMsg);
      out.events.push({ kind: 'error', title: 'Error', text: errMsg, raw_type: evType });
      return out;
    }

    if (evType === 'final' || evType === 'assistant' || evType === 'message' || evType === 'result' || evType === 'turn.completed') {
      tracker.reasoningBuffer = '';
      tracker.textBuffer = '';
      out.completed = evType === 'final' || evType === 'result' || evType === 'turn.completed';
      if ((evType === 'final' || evType === 'result') && textVal) out.finalOutput = rawText;
      if (payload.reason && typeof payload.reason === 'object') {
        const reasonObj = payload.reason as Record<string, unknown>;
        if (String(reasonObj.kind || '').toLowerCase() === 'error') {
          const errObj = reasonObj.error && typeof reasonObj.error === 'object'
            ? (reasonObj.error as Record<string, unknown>)
            : null;
          const errMsg = String(errObj?.message || reasonObj.message || 'DSH execution error').trim();
          out.errors.push(errMsg);
          out.events.push({ kind: 'error', title: 'Error', text: errMsg, raw_type: evType });
        }
      }
      if (textVal) {
        out.finalMessages.push(rawText);
        if (!state.seenMessageIds.has(`dsh-text:${textVal}`)) {
          out.events.push({
            kind: 'message',
            title: 'Assistant',
            text: rawText,
            raw_type: evType,
            is_final_message: true,
          });
        }
      }
      return out;
    }

    if (textVal && !evType) {
      out.finalMessages.push(rawText);
      out.events.push({
        kind: 'message',
        title: 'Assistant',
        text: rawText,
        raw_type: 'message',
        is_final_message: true,
      });
    }

    return out;
  },
};
