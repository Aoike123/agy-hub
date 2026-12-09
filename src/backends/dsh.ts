import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteText } from '../core/fs-atomic.js';
import { approvalDirForRun } from '../core/approvals.js';
import { steerDirForRun } from '../core/steer.js';
import { formatDshWindowsAclHint, isDshWindowsAclError } from '../core/windows-sandbox.js';
import { resolveOfficialDeepSeekSearch } from '../core/gateways.js';
import { dshImageModels, KNOWN_DSH_IMAGE_MODELS } from '../core/model-pool.js';
import { getIsolatedHomeDir } from '../core/paths.js';
import type { DshSessionMode, GatewayProtocol, StreamEvent } from '../core/types.js';
import { shortenPath, streamImageRef } from './base.js';
import { resolveChromeMcpLaunchSpec } from './chrome-mcp.js';
import type {
  AdapterExecutionInput,
  AdapterStreamState,
  BackendAdapter,
  ParsedLineOutput,
  PreparedIsolation,
  StreamImageRef,
} from './base.js';

interface ActiveDshCall {
  tool?: string;
  spawn?: { title: string; parentId?: string; agentId?: string };
  imagePath?: string;
  title: string;
  command: string;
  startMono: number;
  ignoreResult?: boolean;
}

interface DshStreamTracker {
  rootId?: string;
  aclHintEmitted?: boolean;
  reasoningStarted: boolean;
  reasoningPendingWs: string;
  textStarted: boolean;
  textPendingWs: string;
  activeCalls: Map<string, ActiveDshCall>;
  agentTitles: Map<string, string>;
  rootMedia: Map<string, { tool?: string; images: StreamImageRef[] }>;
}

const dshTrackers = new WeakMap<AdapterStreamState, DshStreamTracker>();

function getTracker(state: AdapterStreamState): DshStreamTracker {
  let tracker = dshTrackers.get(state);
  if (!tracker) {
    tracker = {
      aclHintEmitted: false,
      reasoningStarted: false,
      reasoningPendingWs: '',
      textStarted: false,
      textPendingWs: '',
      activeCalls: new Map<string, ActiveDshCall>(),
      agentTitles: new Map(),
      rootMedia: new Map(),
    };
    dshTrackers.set(state, tracker);
  }
  return tracker;
}

function emitWindowsAclHint(tracker: DshStreamTracker, out: ParsedLineOutput, text: string): void {
  if (tracker.aclHintEmitted || !isDshWindowsAclError(text)) return;
  tracker.aclHintEmitted = true;
  out.events.push({ kind: 'warning', title: 'Windows sandbox ACL',
    text: formatDshWindowsAclHint('', 'zh'), raw_type: 'windows_acl_hint' });
}

function resetReasoning(tracker: DshStreamTracker): void {
  tracker.reasoningStarted = false;
  tracker.reasoningPendingWs = '';
}

function resetText(tracker: DshStreamTracker): void {
  tracker.textStarted = false;
  tracker.textPendingWs = '';
}

function messageId(text: string): string {
  return `dsh-text:${createHash('sha256').update(text).digest('hex')}`;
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

function subagentTitle(input: Record<string, unknown> | null): string {
  const line = strField(input, ['description', 'title', 'prompt', 'task']).split(/[\r\n]/, 1)[0].trim();
  if (line.length <= 48) return line;
  let prefix = '';
  for (const { segment } of new Intl.Segmenter().segment(line)) {
    if (prefix.length + segment.length > 47) break;
    prefix += segment;
  }
  return prefix.trimEnd() + '…';
}

function trackSubagentStart(tracker: DshStreamTracker, agentId: string, parentId: string | undefined, payload: Record<string, unknown>) {
  if (tracker.agentTitles.has(agentId)) return;
  const directTitle = subagentTitle(payload) || subagentTitle(parseInputObject(payload.input));
  // The lifecycle tap may announce a session ID before the spawn returns its agent ID.
  const id = payload.callId ?? payload.call_id;
  const calls = id == null ? tracker.activeCalls.values()
    : [tracker.activeCalls.get(JSON.stringify([parentId === tracker.rootId ? null : parentId, String(id)]))];
  const pending = Array.from(calls, call => call?.spawn).filter(spawn =>
    spawn && !spawn.agentId && (!parentId || !spawn.parentId || spawn.parentId === parentId));
  const spawn = pending.length === 1 ? pending[0] : undefined;
  const title = spawn?.title || directTitle;
  if (spawn) {
    spawn.agentId = agentId;
    spawn.title ||= directTitle;
  }
  if (title) tracker.agentTitles.set(agentId, title);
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
): { kind: 'command' | 'step'; title: string; command: string; text?: string; ignoreResult?: boolean; imagePath?: string; spawnTitle?: string } {
  const inputObj = parseInputObject(payload.input);
  const directCmd = typeof payload.command === 'string' ? payload.command.trim() : '';

  if (toolKey.startsWith('mcp__chrome__')) {
    const action = toolKey.slice('mcp__chrome__'.length);
    const url = strField(inputObj, ['url']);
    if ((action === 'navigate_page' || action === 'new_page') && url) {
      return { kind: 'command', title: 'Browse', command: `Browse ${url}` };
    }
    if (action === 'take_screenshot') {
      const imagePath = strField(inputObj, ['filePath']);
      const target = shortenPath(imagePath) || strField(inputObj, ['uid']);
      return { kind: 'command', title: 'Screenshot', command: target ? `Screenshot ${target}` : 'Screenshot', imagePath };
    }
    if (action === 'take_snapshot') return { kind: 'command', title: 'Snapshot page', command: 'Snapshot page' };
    return { kind: 'command', title: 'Browser', command: `Browser · ${action.replaceAll('_', ' ')}` };
  }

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
      spawnTitle: subagentTitle(inputObj),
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

function tapImages(raw: unknown): StreamImageRef[] {
  if (!Array.isArray(raw)) return [];
  const images: StreamImageRef[] = [];
  for (const item of raw) {
    if (typeof item?.path !== 'string' || !item.path.trim()) continue;
    const image = streamImageRef(item.path, 'tool');
    if (typeof item.mime_type === 'string') image.mime = item.mime_type;
    images.push(image);
  }
  return images;
}

function mergeImages(...groups: StreamImageRef[][]): StreamImageRef[] {
  const images = new Map<string, StreamImageRef>();
  for (const group of groups) {
    for (const image of group) {
      const path = normalize(image.path);
      const key = process.platform === 'win32' ? path.toLowerCase() : path;
      images.set(key, { ...images.get(key), ...image });
    }
  }
  return [...images.values()];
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

function chromeStdio(
  dataDir: string,
  isolatedHomeDir: string,
  env: NodeJS.ProcessEnv,
  browserPath?: string,
  runId?: string,
  visionCapable?: boolean,
) {
  const chrome = resolveChromeMcpLaunchSpec({
    dataDir,
    isolatedHomeDir,
    env,
    browserPath,
    browserUrl: env.AGY_HUB_BROWSER_URL?.trim(),
    runId,
    injectInstructions: true,
    visionCapable,
  });
  if (!chrome) {
    throw new Error('Chrome MCP requires a managed Node.js runtime with npm installed.');
  }
  return [
    '- insert:',
    '    - id: mcp-chrome',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: chrome',
    '        transport: stdio',
    '        cwd: ' + yamlQuote(realpathSync(isolatedHomeDir)),
    '        command: ' + yamlQuote(chrome.command),
    '        args: ' + JSON.stringify(chrome.args),
    '        env: ' + JSON.stringify(chrome.env),
    '        toolCallTimeoutMs: 86400000',
    '        failOnStartupError: true',
  ];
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
  'tool-agent-team',
  'agent-team',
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

export const SUBAGENT_PLUGIN_IDS = [
  'tool-agent-team',
  'agent-team',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'subagent-spawn-in-process',
  'subagent-fork-in-process',
  'subagent',
] as const;

const COMPACT_ONLY_DISABLED_PLUGIN_IDS = [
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

const NETWORK_DISABLED_PLUGIN_IDS = [
  'tool-web',
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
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

interface DshIsolation extends PreparedIsolation {
  imageCapable: boolean;
  imageModels: string[];
}

type AgentFields = Pick<StreamEvent, 'agent_id' | 'parent_agent_id' | 'agent_title'>;

export const dshAdapter = {
  id: 'dsh',
  supportedProtocols: new Set<GatewayProtocol>([
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
  ]),

  prepareIsolation({ dataDir, gateway, secret, model, reasoningEffort, sandbox, dshSessionMode, baseEnv,
    browser, subagent, browserPath, approvalPolicy, runId, networkAccess }: Parameters<BackendAdapter['prepareIsolation']>[0]): DshIsolation {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    const secrets: string[] = [];
    const sessionMode: DshSessionMode = dshSessionMode ?? 'standard';
    const search = resolveOfficialDeepSeekSearch(dataDir, baseEnv, { gateway, secret });
    const effectiveSearch = sandbox !== 'danger-full-access' && networkAccess === false ? null : search;
    delete env.AGY_HUB_DEEPSEEK_SEARCH_KEY;
    delete env.AGY_HUB_APPROVAL_DIR;
    delete env.AGY_HUB_STEER_DIR;
    delete env.AGY_HUB_RUN_ID;
    if (runId) {
      env.AGY_HUB_STEER_DIR = steerDirForRun(dataDir, runId);
      env.AGY_HUB_RUN_ID = runId;
    }
    if (approvalPolicy === 'ask' && runId) {
      env.AGY_HUB_DATA_DIR = resolve(dataDir);
      env.AGY_HUB_APPROVAL_DIR = approvalDirForRun(dataDir, runId);
    }
    if (effectiveSearch) {
      env.AGY_HUB_DEEPSEEK_SEARCH_KEY = effectiveSearch.key;
      secrets.push(effectiveSearch.key);
    }

    const isolatedHomeDir = getIsolatedHomeDir(dataDir, 'dsh', gateway.id);
    mkdirSync(isolatedHomeDir, { recursive: true });
    cleanupLegacyBrokenConfig(isolatedHomeDir);

    const dshApi = mapProtocolToDshApi(gateway.protocol);
    const effectiveModel = (model || gateway.default_model || 'deepseek-chat').trim();
    const declaredModels: string[] = [];
    const seenModels = new Set<string>();
    for (const candidate of [effectiveModel, ...(gateway.models || [])]) {
      const trimmed = String(candidate || '').trim();
      if (trimmed && !seenModels.has(trimmed)) {
        seenModels.add(trimmed);
        declaredModels.push(trimmed);
      }
    }

    const dshEffort = mapDshReasoningEffort(reasoningEffort);
    const imageModels = dshImageModels(dataDir, gateway.id);
    const imageCapable = imageModels.has(effectiveModel.toLowerCase());
    const subagentEnabled = sessionMode !== 'compact' && subagent !== false;
    const headerEntries = Object.entries(gateway.extra_headers || {}).filter(([k]) => k.trim().length > 0);
    const tapUrl = new URL('./dsh-stream-tap.js', import.meta.url);
    const hasTap = existsSync(fileURLToPath(tapUrl));
    const disabledIds: string[] = [...new Set([
      ...HEADLESS_ALWAYS_DISABLED_PLUGIN_IDS,
      ...(!subagentEnabled ? SUBAGENT_PLUGIN_IDS : []),
      ...(effectiveSearch === null ? NETWORK_DISABLED_PLUGIN_IDS : []),
      ...(sessionMode === 'compact' ? COMPACT_ONLY_DISABLED_PLUGIN_IDS.filter(
        id => !effectiveSearch || !['tool-web', 'web', 'web-search-deepseek'].includes(id),
      ) : []),
      ...(sessionMode === 'ptc' ? PTC_ONLY_DISABLED_PLUGIN_IDS : []),
    ])];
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
        ...(imageModels.has(m.toLowerCase()) ? ['            input: ["text", "image"]'] : []),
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
      ...(effectiveSearch ? [
        '- id: web-search-deepseek',
        '  config:',
        '    apiKeyEnv: "AGY_HUB_DEEPSEEK_SEARCH_KEY"',
        `    baseURL: ${yamlQuote(effectiveSearch.baseURL)}`,
      ] : []),
      ...(browser === true && sandbox !== 'read-only'
        ? chromeStdio(dataDir, isolatedHomeDir, env, browserPath, runId, imageCapable)
        : []),
      ...(env.AGY_HUB_APPROVAL_DIR ? [
        '- insert:',
        '    - id: agy-hub-approval-bridge',
        `      name: ${yamlQuote(new URL('./dsh-approval-bridge.js', import.meta.url).href)}`,
      ] : []),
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
      browserEnabled: browser === true && sandbox !== 'read-only',
      subagentEnabled,
      imageCapable,
      imageModels: [...imageModels],
    };
  },

  buildCommand(input: AdapterExecutionInput, prepared: PreparedIsolation & Partial<Pick<DshIsolation, 'imageCapable' | 'imageModels'>>): { args: string[]; stdinText: string } {
    const args: string[] = ['--profile', 'headless'];
    if (prepared.patchFilePath) {
      args.push('--patch', prepared.patchFilePath);
    }
    args.push(
      '--json',
      '--permission-mode',
      input.sandbox,
      '--approval-policy',
      input.approvalPolicy ?? 'never',
    );
    if (input.sessionId) {
      args.push('--session-id', input.sessionId);
    }
    args.push('-');

    let stdinText = input.prompt;
    if (input.image?.length) {
      if (!prepared.imageCapable) throw new Error(dshImageError(input.model || input.gateway.default_model, prepared.imageModels));
      stdinText += '\n\n[Attached image files — call `read_image` on these paths before answering:]\n'
        + input.image.map(path => '- ' + path).join('\n');
    }
    if (prepared.browserEnabled) {
      if (input.cd) {
        const rel = relative(realpathSync(input.cd), realpathSync(prepared.isolatedHomeDir));
        if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
          throw new Error('Chrome MCP requires its managed home to be outside the workspace.');
        }
      }
    }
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

    const sid = payload.sessionId ?? payload.session_id ?? payload.thread_id;
    if (typeof sid === 'string' && sid.trim()) {
      out.sessionId = sid.trim();
    }

    if (payload.usage && typeof payload.usage === 'object') {
      const u = payload.usage as Record<string, unknown>;
      const rawInput = Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? 0);
      const cacheRead = Number(u.cacheReadTokens ?? u.cached_input_tokens ?? u.prompt_cache_hit_tokens ?? 0);
      const cacheWrite = Number(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? 0);
      const output = Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? 0);
      const totalTokens = Number(u.totalTokens ?? u.total_tokens ?? 0);
      const inputWithCache = rawInput + cacheRead + cacheWrite;
      const totalIncludesCache = totalTokens > 0 && rawInput + output < totalTokens
        && Math.abs(inputWithCache + output - totalTokens) <= Math.max(2, Math.round(totalTokens * 0.01));
      const hasSeparateCacheCounters = u.inputTokens !== undefined
        && (u.cacheReadTokens !== undefined || u.cacheWriteTokens !== undefined) && totalTokens === 0;
      out.usage = {
        input_tokens: totalIncludesCache || cacheRead > rawInput || hasSeparateCacheCounters ? inputWithCache : rawInput,
        cached_input_tokens: cacheRead,
        output_tokens: output,
        reasoning_output_tokens: Number(u.reasoningTokens ?? u.reasoning_output_tokens ?? u.reasoning_tokens ?? 0),
      };
    }

    const tracker = getTracker(state);
    const evType = String(payload.type ?? payload.event ?? '').trim().toLowerCase();
    if (evType === 'approval_requested' || evType === 'approval_decided') {
      const approvalId = strField(payload, ['approval_id']);
      if (/^[A-Za-z0-9_-]{8,80}$/.test(approvalId)) {
        out.events.push({ kind: evType, approval_id: approvalId, tool: strField(payload, ['tool']),
          command: typeof payload.command === 'string' ? payload.command : undefined, text: strField(payload, ['reason', 'outcome']),
          title: evType === 'approval_requested' ? 'Command approval requested' : 'Command approval decided',
          raw_type: evType });
      }
      return out;
    }
    const childEvent = evType.startsWith('subagent_');
    const agent: AgentFields = {};
    if (childEvent) {
      delete out.sessionId;
      if (typeof payload.agent_id === 'string') agent.agent_id = payload.agent_id;
      if (typeof payload.parent_agent_id === 'string') agent.parent_agent_id = payload.parent_agent_id;
      if (agent.agent_id) {
        if (evType === 'subagent_start') trackSubagentStart(tracker, agent.agent_id, agent.parent_agent_id, payload);
        const title = tracker.agentTitles.get(agent.agent_id);
        if (title) agent.agent_title = title;
      }
    } else if (out.sessionId) {
      tracker.rootId = out.sessionId;
    }
    if (evType === 'subagent_start' || evType === 'subagent_end') {
      out.events.push({ kind: 'status', title: `Subagent ${agent.agent_id ?? ''} ${evType === 'subagent_start' ? 'started' : 'ended'}`,
        ...agent, raw_type: evType });
      return out;
    }
    const id = String(payload.callId ?? payload.id ?? payload.call_id ?? '');
    const callId = id && JSON.stringify([agent.agent_id ?? null, id]);
    if (payload.stream_tap === 'tool_media') {
      const images = tapImages(payload.images);
      if (callId && images.length) {
        const previous = tracker.rootMedia.get(callId);
        tracker.rootMedia.set(callId, {
          tool: strField(payload, ['tool_name']) || previous?.tool,
          images: mergeImages(previous?.images ?? [], images),
        });
      }
      return out;
    }
    const tool = strField(payload, ['tool', 'name']) || undefined;
    const rawText = String(payload.text ?? payload.content ?? payload.message ?? payload.output ?? '');

    if (evType === 'stream_reset') {
      resetReasoning(tracker);
      resetText(tracker);
      return out;
    }

    if (evType === 'thinking_delta' || evType === 'text_delta') {
      if (!rawText) return out;
      const reasoning = evType === 'thinking_delta';
      const started = reasoning ? 'reasoningStarted' : 'textStarted';
      const pendingWs = reasoning ? 'reasoningPendingWs' : 'textPendingWs';
      const first = !tracker[started];
      let text = rawText;
      if (first) {
        tracker[pendingWs] += rawText;
        // All earlier pending chunks were whitespace. Only inspect the new chunk.
        if (!rawText.trim()) return out;
        tracker[started] = true;
        text = tracker[pendingWs];
        tracker[pendingWs] = '';
      }
      out.events.push({ kind: 'step', title: reasoning ? 'Reasoning' : 'Drafting response', text,
        raw_type: first ? 'item.updated' : 'item.delta' });
      return out;
    }

    const textVal = rawText.trim();
    if (evType === 'steer_injected') {
      out.events.push({ kind: 'status', title: 'User message injected', text: textVal, raw_type: evType });
      return out;
    }
    if (evType === 'session' || evType === 'session.started' || evType === 'init') {
      out.events.push({ kind: 'status', title: 'DSH session started', raw_type: evType, advance_phase: true });
      return out;
    }

    if (evType === 'status') {
      const phase = String(payload.phase ?? '').trim().toLowerCase();
      if (phase === 'turn_end') tracker.rootMedia.clear();
      if (phase === 'turn_start' || phase === 'step_start') {
        resetReasoning(tracker);
        resetText(tracker);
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
      resetReasoning(tracker);
      if (textVal) {
        out.events.push({ kind: 'step', title: 'Reasoning', text: textVal, raw_type: evType });
      }
      return out;
    }

    if (evType === 'text') {
      resetText(tracker);
      if (textVal) {
        state.seenMessageIds.add(messageId(textVal));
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

    if (evType === 'tool_call' || evType === 'command' || evType === 'tool.started' || evType === 'subagent_tool_call') {
      if (!childEvent) {
        resetReasoning(tracker);
        resetText(tracker);
      }
      const mapped = formatDshToolCall(tool || 'Tool', tool?.toLowerCase() || '', payload);
      const title = agent.agent_id ? `Subagent ${agent.agent_id} · ${mapped.title}` : mapped.title;
      const nowMono = performance.now();
      if (callId) {
        state.itemStartTimes.set(callId, nowMono);
        tracker.activeCalls.set(callId, {
          tool,
          spawn: mapped.spawnTitle === undefined ? undefined : { title: mapped.spawnTitle, parentId: agent.agent_id ?? tracker.rootId },
          title,
          imagePath: mapped.imagePath,
          command: mapped.command,
          startMono: nowMono,
          ignoreResult: mapped.ignoreResult,
        });
      }
      if (mapped.kind === 'step' && !childEvent) {
        out.events.push({
          kind: 'step',
          title,
          tool, ...agent,
          text: mapped.text || '',
          raw_type: evType,
        });
      } else {
        out.events.push({
          kind: 'command',
          title,
          tool, ...agent,
          command: mapped.command || textVal,
          ...(mapped.imagePath && tool?.toLowerCase() === 'read_image' ? { images: [streamImageRef(mapped.imagePath, 'tool')] } : {}),
          raw_type: evType,
        });
      }
      return out;
    }

    if (evType === 'tool_result' || evType === 'command_output' || evType === 'tool.completed' || evType === 'subagent_tool_result') {
      const media = tracker.rootMedia.get(callId);
      tracker.rootMedia.delete(callId);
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
      if (!childEvent && activeCall?.ignoreResult && exitCode === 0 && !media) {
        return out;
      }
      const resultTool = tool ?? activeCall?.tool ?? media?.tool;
      emitWindowsAclHint(tracker, out, resultText);
      if (exitCode === 0 && (resultTool === 'subagent' || resultTool === 'subagent_fork')) {
        const child = activeCall?.spawn?.agentId || /^started subagent\s+(\S+)/i.exec(resultText.trim())?.[1];
        if (child) {
          const title = activeCall?.spawn?.title || tracker.agentTitles.get(child);
          if (title) tracker.agentTitles.set(child, title);
          if (!childEvent) {
            agent.agent_id = child;
            agent.parent_agent_id = tracker.rootId;
            if (title) agent.agent_title = title;
          }
        }
      }
      const toolKey = (activeCall?.tool ?? resultTool)?.toLowerCase();
      let image: StreamImageRef | undefined;
      if (exitCode === 0 && toolKey === 'read_image') {
        image = readImageResult(resultText, activeCall?.imagePath);
      } else if (exitCode === 0 && toolKey === 'mcp__chrome__take_screenshot' && activeCall?.imagePath) {
        const path = activeCall.imagePath;
        image = streamImageRef(isolatedHomeDir ? resolve(isolatedHomeDir, path) : path, 'tool');
      }
      const images = mergeImages(media?.images ?? [], tapImages(payload.images), image ? [image] : []);
      out.events.push({
        kind: 'command_output',
        tool: resultTool, ...agent,
        ...(images.length ? { images } : {}),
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
      emitWindowsAclHint(tracker, out, errMsg);
      out.events.push({ kind: 'error', title: 'Error', text: errMsg, raw_type: evType });
      return out;
    }

    if (evType === 'final' || evType === 'assistant' || evType === 'message' || evType === 'result' || evType === 'turn.completed') {
      resetReasoning(tracker);
      resetText(tracker);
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
        if (!state.seenMessageIds.has(messageId(textVal))) {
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
} satisfies BackendAdapter;

export function dshImageError(model: string, supportedModels?: Iterable<string>): string {
  const candidates = [...new Set([...(supportedModels ?? KNOWN_DSH_IMAGE_MODELS)].map(m => m.trim()).filter(Boolean))];
  const list = candidates.length > 0 ? candidates.join(', ') : KNOWN_DSH_IMAGE_MODELS.join(', ');
  return `DSH model "${model || 'deepseek-chat'}" does not support image input. Supported vision models: ${list}.`;
}
